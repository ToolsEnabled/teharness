import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { localFetch } from './fixture-http.mjs';
import { healthyResources } from './fixture-resources.mjs';
import { createFixtureChild } from './fixture-cli-child.mjs';
import { loadFunctions, loadTui } from './ui-vm.mjs';

import {
  buildSchedulerTurnPrompt,
  formatSchedulerStatusText,
  isSchedulerSlashMessage,
  parseDurationCompound,
  parseSchedulerCommand,
  parseSchedulerOutcome,
  parseWakeSpec,
  SCHEDULER_DONE_MARKER,
} from '../server/lib/goal-loop.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';

const temporaryStates = [];
after(async () => {
  for (const dir of temporaryStates) {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function tempState(prefix = 'teharness-scheduler-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryStates.push(dir);
  return dir;
}

async function waitFor(read, ready, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  do {
    last = await read();
    if (ready(last)) return last;
    await delay(20);
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${label}. Last value: ${JSON.stringify(last)?.slice(0, 500)}`);
}

function createScriptedSpawner(handler) {
  const launches = [];
  const spawnImpl = (cmd, args, options) => {
    const proc = createFixtureChild();
    const record = { cmd, args: [...args], env: options?.env || {}, inputs: [] };
    launches.push(record);
    let buf = '';
    proc.stdin.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const raw = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!raw) continue;
        let msg;
        try { msg = JSON.parse(raw); } catch { msg = raw; }
        record.inputs.push(msg);
        handler({ cmd, args: record.args, proc, msg, record, launches });
      }
    });
    return proc;
  };
  return { spawnImpl, launches };
}

function replyClaude(proc, text, sessionId = 'claude-sched-1') {
  proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId })}\n`);
  proc.stdout.write(`${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } })}\n`);
  proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', result: text, session_id: sessionId })}\n`);
  setImmediate(() => proc.emit('close', 0, null));
}

async function openSchedulerHub(t, {
  stateDir,
  execMode = 'live-cli',
  spawnImpl,
  minSchedulerWakeMs = 40,
  minSchedulerDurationMs = 50,
  schedulerFallbackWakeMs = 120,
  schedulerSweepIntervalMs = 80,
} = {}) {
  stateDir ??= tempState();
  const srv = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    execMode,
    minSchedulerWakeMs,
    minSchedulerDurationMs,
    schedulerFallbackWakeMs,
    schedulerSweepIntervalMs,
    readResources: healthyResources,
    probeVersionsOnStart: false,
    detectCliOnPath: (bin) => ({ bin, installed: true, location: `/fixture/${bin}` }),
    spawnImpl,
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await srv.close();
  };
  t.after(close);
  const { url: base } = await srv.listen();
  const req = async (p, method = 'GET', body = null) => {
    const r = await localFetch(`${base}${p}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await r.json().catch(() => ({}));
    return { status: r.status, data };
  };
  return { srv, base, stateDir, req, close };
}

async function spawnClaudeLead(req, name = 'sched-lead') {
  const res = await req('/api/leads', 'POST', { name, provider: 'claude', model: 'claude-opus-5-5', mode: 'ACT' });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  return res.data.lead;
}

// ── 1. Parser & prompt unit tests ────────────────────────────────────────────

test('isSchedulerSlashMessage and parseSchedulerCommand handle /scheduler, /sheduler, optional #m and #t', () => {
  assert.equal(isSchedulerSlashMessage('/scheduler watch HPCC'), true);
  assert.equal(isSchedulerSlashMessage('/sheduler 60m 10t watch HPCC'), true);
  assert.equal(isSchedulerSlashMessage('/scheduler'), true);
  assert.equal(isSchedulerSlashMessage('/loop 5m hi'), false);

  assert.deepEqual(parseSchedulerCommand('/scheduler'), { ok: true, action: 'status' });
  assert.deepEqual(parseSchedulerCommand('/sheduler status'), { ok: true, action: 'status' });
  assert.deepEqual(parseSchedulerCommand('/scheduler pause'), { ok: true, action: 'pause' });
  assert.deepEqual(parseSchedulerCommand('/scheduler wake'), { ok: true, action: 'wake' });
  assert.deepEqual(parseSchedulerCommand('/scheduler now'), { ok: true, action: 'wake' });
  assert.deepEqual(parseSchedulerCommand('/scheduler stop'), { ok: true, action: 'stop' });
  assert.deepEqual(parseSchedulerCommand('/scheduler edit Track new job'), { ok: true, action: 'edit', objective: 'Track new job' });

  // No limits unless explicitly provided
  const noLim = parseSchedulerCommand('/scheduler Monitor 32712368 until Grand Fusion finishes');
  assert.equal(noLim.ok, true);
  assert.equal(noLim.action, 'start');
  assert.equal(noLim.maxDurationMs, null);
  assert.equal(noLim.maxTurns, null);
  assert.equal(noLim.objective, 'Monitor 32712368 until Grand Fusion finishes');

  // Optional #m only (max time)
  const mOnly = parseSchedulerCommand('/scheduler 4h Watch overnight run');
  assert.equal(mOnly.ok, true);
  assert.equal(mOnly.maxDurationMs, 4 * 3_600_000);
  assert.equal(mOnly.maxTurns, null);
  assert.equal(mOnly.objective, 'Watch overnight run');

  // Optional #t only (max turns)
  const tOnly = parseSchedulerCommand('/scheduler 12t Watch overnight run');
  assert.equal(tOnly.ok, true);
  assert.equal(tOnly.maxDurationMs, null);
  assert.equal(tOnly.maxTurns, 12);
  assert.equal(tOnly.objective, 'Watch overnight run');

  // Both #m and #t in either order, with or without #, plus bare "60 10"
  for (const raw of [
    '/scheduler 60m 10t Finish suite',
    '/sheduler #60m #10t Finish suite',
    '/scheduler 10t 60m Finish suite',
    '/scheduler 60 10 Finish suite',
    '/scheduler --max-time 1h --turns 10 Finish suite',
    '/scheduler -m 60 -t 10 Finish suite',
    '/scheduler 1h 10 Finish suite',
  ]) {
    const p = parseSchedulerCommand(raw);
    assert.equal(p.ok, true, raw);
    assert.equal(p.maxDurationMs, 60 * 60_000, raw);
    assert.equal(p.maxTurns, 10, raw);
    assert.equal(p.objective, 'Finish suite', raw);
  }

  // Plain English starting with a single bare number must NOT be swallowed as a limit
  const english = parseSchedulerCommand('/scheduler 3 jobs are queued on HPCC');
  assert.equal(english.ok, true);
  assert.equal(english.maxDurationMs, null);
  assert.equal(english.maxTurns, null);
  assert.equal(english.objective, '3 jobs are queued on HPCC');

  // Resume with optional #m / #t overrides
  const res1 = parseSchedulerCommand('/scheduler resume 2h 5t');
  assert.deepEqual(res1, { ok: true, action: 'resume', maxDurationMs: 2 * 3_600_000, maxTurns: 5 });
  assert.equal(parseSchedulerCommand('/scheduler 0t bad').ok, false);
  assert.equal(parseSchedulerCommand('/scheduler 1s too short', { minDurationMs: 10_000 }).ok, false);
});

test('parseWakeSpec and parseSchedulerOutcome parse wake directives and ignore code blocks', () => {
  const baseMs = Date.parse('2026-12-04T18:00:00.000Z');
  assert.equal(parseDurationCompound('1h30m'), 90 * 60_000);

  const wRel = parseWakeSpec('in 20m', baseMs);
  assert.equal(wRel.ok, true);
  assert.equal(wRel.wakeAtIso, '2026-12-04T18:20:00.000Z');

  const wIso = parseWakeSpec('2026-12-04T19:15:00Z', baseMs);
  assert.equal(wIso.ok, true);
  assert.equal(wIso.wakeAtIso, '2026-12-04T19:15:00.000Z');

  const wClk = parseWakeSpec('at 18:45 UTC', baseMs);
  assert.equal(wClk.ok, true);
  assert.equal(wClk.wakeAtIso, '2026-12-04T18:45:00.000Z');

  // Fenced/inline code examples must NEVER trigger completion or wake
  const codeOnly = 'Example:\n```html\n<!-- SCHEDULER_DONE -->\n<!-- SCHEDULER_WAKE: 5m -->\n```\nStill working without marker.';
  const outNone = parseSchedulerOutcome(codeOnly, baseMs);
  assert.equal(outNone.outcome, null);

  // Real wake marker stripped cleanly
  const outWake = parseSchedulerOutcome('Submitted 32712368.\n<!-- SCHEDULER_WAKE: 15m | check HPCC phase 1 -->', baseMs);
  assert.equal(outWake.outcome, 'wake');
  assert.equal(outWake.wakeAtIso, '2026-12-04T18:15:00.000Z');
  assert.equal(outWake.reason, 'check HPCC phase 1');
  assert.equal(outWake.cleanedText, 'Submitted 32712368.');

  // Bracket shorthand also accepted
  const outBracket = parseSchedulerOutcome('Waiting on build.\n[TEHarness wake: 10m | verify CI]', baseMs);
  assert.equal(outBracket.outcome, 'wake');
  assert.equal(outBracket.reason, 'verify CI');
  assert.equal(outBracket.cleanedText, 'Waiting on build.');

  // Done & Blocked markers
  const outDone = parseSchedulerOutcome(`All verified.\n${SCHEDULER_DONE_MARKER}`, baseMs);
  assert.equal(outDone.outcome, 'done');
  assert.equal(outDone.cleanedText, 'All verified.');

  const outBlocked = parseSchedulerOutcome('Need passkey.\n<!-- SCHEDULER_BLOCKED: awaiting hardware touch -->', baseMs);
  assert.equal(outBlocked.outcome, 'blocked');
  assert.equal(outBlocked.reason, 'awaiting hardware touch');

  // Prompt framing includes wake requirement & status formatting
  const pInit = buildSchedulerTurnPrompt({ objective: 'Finish A/B', maxTurns: null, maxDurationMs: null, deadlineAt: null }, 1, { nowMs: baseMs });
  assert.match(pInit, /SCHEDULER_WAKE/);
  assert.match(pInit, /Limits: none/);
  const pDemand = buildSchedulerTurnPrompt({ objective: 'Finish A/B', maxTurns: 5, maxDurationMs: null, deadlineAt: null }, 1, { isDemand: true, nowMs: baseMs });
  assert.match(pDemand, /WITHOUT scheduling a wake-up time/);
  assert.match(formatSchedulerStatusText({ status: 'active', objective: 'Finish A/B', turnsCompleted: 1, maxTurns: null, maxDurationMs: null, nextWakeAt: '2026-12-04T18:15:00.000Z' }, baseMs), /no time limit/);
});

// ── 2. End-to-end Hub integration tests ──────────────────────────────────────

test('/scheduler demands a wake-up time when an agent stops without one, then wakes reliably and finishes', async (t) => {
  let turnCall = 0;
  const seenPrompts = [];
  const { spawnImpl } = createScriptedSpawner(({ proc, msg }) => {
    if (msg?.type !== 'user') return;
    turnCall += 1;
    const rawContent = msg?.message?.content;
    const textContent = typeof rawContent === 'string'
      ? rawContent
      : Array.isArray(rawContent)
        ? rawContent.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('\n')
        : JSON.stringify(rawContent || '');
    seenPrompts.push(textContent);
    if (turnCall === 1) {
      // Turn 1: agent forgets to schedule a wake-up time!
      replyClaude(proc, 'Launched the job and stopped without setting a wake time.');
    } else if (turnCall === 2) {
      // Demand follow-up: agent schedules a wake-up time!
      replyClaude(proc, 'Scheduled wake.\n<!-- SCHEDULER_WAKE: 120ms | check training result -->');
    } else {
      // Woken Turn 2: agent completes task!
      replyClaude(proc, `Training verified and archived.\n${SCHEDULER_DONE_MARKER}`);
    }
  });

  const hub = await openSchedulerHub(t, { spawnImpl });
  const lead = await spawnClaudeLead(hub.req, 'demand-lead');

  const start = await hub.req(`/api/leads/${lead.id}/message`, 'POST', { text: '/scheduler Complete HPCC suite' });
  assert.equal(start.status, 200);
  assert.equal(start.data.scheduler.status, 'active');
  assert.equal(start.data.scheduler.maxTurns, null);
  assert.equal(start.data.scheduler.maxDurationMs, null);

  await waitFor(
    async () => (await hub.req(`/api/leads/${lead.id}/scheduler`)).data.scheduler,
    (s) => s?.status === 'completed',
    'scheduler demand -> wake -> completed',
    8000,
  );

  assert.equal(turnCall, 3, 'expected initial turn + demand turn + woken turn');
  assert.match(seenPrompts[1], /WITHOUT scheduling a wake-up time/, 'hub demanded wake-up time');
  assert.match(seenPrompts[2], /Scheduled check note: check training result/, 'hub woke with scheduled note');
  const finalSched = (await hub.req(`/api/leads/${lead.id}/scheduler`)).data.scheduler;
  assert.equal(finalSched.turnsCompleted, 2, 'demand turn did not double-count work turns');
});

test('/scheduler falls back to safety-net wake if a stubborn agent omits wake markers repeatedly', async (t) => {
  let turnCall = 0;
  const { spawnImpl } = createScriptedSpawner(({ proc, msg }) => {
    if (msg?.type !== 'user') return;
    turnCall += 1;
    if (turnCall <= 3) {
      // Turn 1 + 2 demand nudges all omit wake marker!
      replyClaude(proc, `Still working (call ${turnCall}) with no marker.`);
    } else {
      // Safety-net fallback wake brought the thread back!
      replyClaude(proc, `Recovered on fallback wake and finished.\n${SCHEDULER_DONE_MARKER}`);
    }
  });

  const hub = await openSchedulerHub(t, { spawnImpl, schedulerFallbackWakeMs: 120 });
  const lead = await spawnClaudeLead(hub.req, 'fallback-lead');
  const start = await hub.req(`/api/leads/${lead.id}/scheduler`, 'POST', { command: '/scheduler Keep going' });
  assert.equal(start.status, 200);

  await waitFor(
    async () => (await hub.req(`/api/leads/${lead.id}/scheduler`)).data.scheduler,
    (s) => s?.status === 'completed',
    'fallback wake recovery',
    8000,
  );
  assert.equal(turnCall, 4, 'initial + 2 demands + fallback wake');
});

test('/scheduler enforces optional #t max turns and #m max time cleanly', async (t) => {
  let turnCall = 0;
  const { spawnImpl } = createScriptedSpawner(({ proc, msg }) => {
    if (msg?.type !== 'user') return;
    turnCall += 1;
    replyClaude(proc, `Pass ${turnCall} done.\n<!-- SCHEDULER_WAKE: 80ms | next pass -->`);
  });

  const hub = await openSchedulerHub(t, { spawnImpl });
  const lead1 = await spawnClaudeLead(hub.req, 'max-turns-lead');
  const r1 = await hub.req(`/api/leads/${lead1.id}/scheduler`, 'POST', { command: '/scheduler 2t Two turn job' });
  assert.equal(r1.status, 200);
  assert.equal(r1.data.scheduler.maxTurns, 2);
  assert.equal(r1.data.scheduler.maxDurationMs, null);

  const s1 = await waitFor(
    async () => (await hub.req(`/api/leads/${lead1.id}/scheduler`)).data.scheduler,
    (s) => s?.status === 'limit_reached',
    'maxTurns reached',
    6000,
  );
  assert.equal(s1.turnsCompleted, 2);
  assert.match(s1.lastNote, /Reached max turns \(2\/2\)/);

  // Now test #m max time cap
  const lead2 = await spawnClaudeLead(hub.req, 'max-time-lead');
  const r2 = await hub.req(`/api/leads/${lead2.id}/scheduler`, 'POST', { action: 'start', maxDurationMs: 220, objective: 'Time capped job' });
  assert.equal(r2.status, 200);
  assert.equal(r2.data.scheduler.maxTurns, null);
  assert.equal(r2.data.scheduler.maxDurationMs, 220);

  const s2 = await waitFor(
    async () => (await hub.req(`/api/leads/${lead2.id}/scheduler`)).data.scheduler,
    (s) => s?.status === 'limit_reached',
    'maxDurationMs reached',
    6000,
  );
  assert.match(s2.lastNote, /Reached max time limit/);
});

test('/scheduler survives a full hub restart and reliably wakes overdue threads on boot', async (t) => {
  const stateDir = tempState('teharness-scheduler-restart-');
  let phase = 1;
  const { spawnImpl } = createScriptedSpawner(({ proc, msg }) => {
    if (msg?.type !== 'user') return;
    if (phase === 1) {
      replyClaude(proc, 'Turn 1 running.\n<!-- SCHEDULER_WAKE: 250ms | resume after restart -->', 'claude-persist-1');
    } else {
      replyClaude(proc, `Woke cleanly after hub restart and finished!\n${SCHEDULER_DONE_MARKER}`, 'claude-persist-1');
    }
  });

  const hub1 = await openSchedulerHub(t, { stateDir, spawnImpl });
  const lead = await spawnClaudeLead(hub1.req, 'restart-lead');

  // Exercise /sheduler typo alias too
  const start = await hub1.req(`/api/leads/${lead.id}/message`, 'POST', { text: '/sheduler Survive restart' });
  assert.equal(start.status, 200);

  // Wait until Turn 1 has scheduled nextWakeAt
  await waitFor(
    async () => (await hub1.req(`/api/leads/${lead.id}/scheduler`)).data.scheduler,
    (s) => s?.status === 'active' && Boolean(s?.nextWakeAt) && s.turnsCompleted === 1,
    'turn 1 wake scheduled before shutdown',
    6000,
  );

  // Shut down Hub 1 completely and wait past nextWakeAt so wake becomes overdue while down
  await hub1.close();
  phase = 2;
  await delay(320);

  // Boot Hub 2 on the exact same stateDir — recoverOnListen MUST restore and fire overdue wake!
  const hub2 = await openSchedulerHub(t, { stateDir, spawnImpl });
  const finalSched = await waitFor(
    async () => (await hub2.req(`/api/leads/${lead.id}/scheduler`)).data.scheduler,
    (s) => s?.status === 'completed',
    'overdue wake fired after hub restart',
    8000,
  );
  assert.equal(finalSched.turnsCompleted, 2);
});

test('/scheduler supports pause, edit, wake, resume, stop and renders in TUI + Web UI', async (t) => {
  let calls = 0;
  const { spawnImpl } = createScriptedSpawner(({ proc, msg }) => {
    if (msg?.type !== 'user') return;
    calls += 1;
    replyClaude(proc, `Turn ${calls}.\n<!-- SCHEDULER_WAKE: 10m | wait -->`);
  });

  const hub = await openSchedulerHub(t, { spawnImpl });
  const lead = await spawnClaudeLead(hub.req, 'ctrl-lead');

  await hub.req(`/api/leads/${lead.id}/scheduler`, 'POST', { command: '/scheduler Initial task' });
  await waitFor(
    async () => (await hub.req(`/api/leads/${lead.id}/scheduler`)).data.scheduler,
    (s) => s?.turnsCompleted === 1 && Boolean(s?.nextWakeAt),
    'turn 1 scheduled',
  );

  const editRes = await hub.req(`/api/leads/${lead.id}/scheduler`, 'POST', { command: '/scheduler edit Updated task' });
  assert.equal(editRes.status, 200);
  assert.equal(editRes.data.scheduler.objective, 'Updated task');

  const pauseRes = await hub.req(`/api/leads/${lead.id}/scheduler`, 'POST', { command: '/scheduler pause' });
  assert.equal(pauseRes.status, 200);
  assert.equal(pauseRes.data.scheduler.status, 'paused');

  const wakeRes = await hub.req(`/api/leads/${lead.id}/scheduler`, 'POST', { command: '/scheduler wake' });
  assert.equal(wakeRes.status, 200);
  await waitFor(
    async () => (await hub.req(`/api/leads/${lead.id}/scheduler`)).data.scheduler,
    (s) => s?.turnsCompleted === 2,
    'manual wake executed',
  );

  // Forked child must NOT inherit parent's active scheduler
  const forkRes = await hub.req(`/api/leads/${lead.id}/fork`, 'POST', { name: 'Forked Child' });
  assert.equal(forkRes.status, 201);
  assert.equal(forkRes.data.lead.scheduler ?? null, null, 'forked child must not inherit parent scheduler');

  const stopRes = await hub.req(`/api/leads/${lead.id}/scheduler`, 'POST', { command: '/scheduler stop' });
  assert.equal(stopRes.status, 200);
  assert.equal(stopRes.data.scheduler, null);

  // Verify TUI slash command registration & banner rendering
  const tuiSrc = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../tui/teharness-tui.mjs'), 'utf8');
  assert.match(tuiSrc, /cmd:\s*'\/scheduler'/);
  assert.match(tuiSrc, /SCHEDULER /);
  const tuiMod = loadTui();
  assert.ok(tuiMod, 'TUI module loads cleanly in VM');

  // Verify Web UI slash command + pill rendering
  const webSrc = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../web/app.js'), 'utf8');
  assert.match(webSrc, /cmd:\s*'\/scheduler'/);
  assert.match(webSrc, /data-gl-kind="scheduler"/);
  assert.match(webSrc, /data-scheduler-action/);
  const { renderChatGoalLoop } = loadFunctions('web/app.js', ['renderChatGoalLoop'], {
    $: () => null,
    renderCache: {},
    esc: (s) => String(s ?? ''),
    formatGoalLoopClock: () => '10:30',
  });
  assert.equal(typeof renderChatGoalLoop, 'function');
});
