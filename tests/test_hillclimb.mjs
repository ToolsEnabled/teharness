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
  DEFAULT_HILLCLIMB_OBJECTIVE,
  HILLCLIMB_CANCELLED_MARKER,
  HILLCLIMB_DONE_MARKER,
  MAX_HILLCLIMB_DELAY_MS,
  MAX_HILLCLIMB_DURATION_MS,
  MAX_HILLCLIMB_TURNS_LIMIT,
  MIN_HILLCLIMB_DURATION_MS,
  buildHillclimbTurnPrompt,
  computeHillclimbElapsedMs,
  formatHillclimbStatusText,
  hillclimbFloorsSatisfied,
  isHillclimbSlashMessage,
  parseHillclimbCommand,
  parseHillclimbOutcome,
} from '../server/lib/goal-loop.mjs';
import { TEHARNESS_OWNED_COMMANDS } from '../server/lib/native-commands.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';

const temporaryStates = [];
after(async () => {
  for (const dir of temporaryStates) {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function tempState(prefix = 'teharness-hillclimb-') {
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

function extractUserText(msg) {
  const rawContent = msg?.message?.content;
  if (typeof rawContent === 'string') return rawContent;
  if (Array.isArray(rawContent)) {
    return rawContent.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('\n');
  }
  return JSON.stringify(rawContent || '');
}

function replyClaude(proc, text, sessionId = 'claude-hc-1') {
  proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId })}\n`);
  proc.stdout.write(`${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } })}\n`);
  proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', result: text, session_id: sessionId })}\n`);
  setImmediate(() => proc.emit('close', 0, null));
}

async function openHillclimbHub(t, {
  stateDir,
  execMode = 'live-cli',
  spawnImpl,
  minHillclimbDurationMs = 40,
  schedulerSweepIntervalMs = 80,
} = {}) {
  stateDir ??= tempState();
  const srv = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    execMode,
    minHillclimbDurationMs,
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

async function spawnClaudeLead(req, name = 'hc-lead', extra = {}) {
  const res = await req('/api/leads', 'POST', { name, provider: 'claude', model: 'claude-opus-5-5', mode: 'ACT', ...extra });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  return res.data.lead;
}

// ── (a) Parser, floor & marker unit tests ────────────────────────────────────

test('constants, native-commands ownership, isHillclimbSlashMessage, and parseHillclimbCommand cover all #m #t #d combinations', () => {
  assert.equal(MIN_HILLCLIMB_DURATION_MS, 10_000);
  assert.equal(MAX_HILLCLIMB_DURATION_MS, 365 * 24 * 60 * 60 * 1000);
  assert.equal(MAX_HILLCLIMB_TURNS_LIMIT, 100_000);
  assert.equal(MAX_HILLCLIMB_DELAY_MS, 30 * 24 * 60 * 60 * 1000);
  assert.equal(HILLCLIMB_DONE_MARKER, '<!-- HILLCLIMB_DONE -->');
  assert.equal(HILLCLIMB_CANCELLED_MARKER, '<!-- HILLCLIMB_CANCELLED -->');
  assert.equal(TEHARNESS_OWNED_COMMANDS.has('/hillclimb'), true);
  assert.equal(TEHARNESS_OWNED_COMMANDS.has('/hillcimb'), true);

  assert.equal(isHillclimbSlashMessage('/hillclimb'), true);
  assert.equal(isHillclimbSlashMessage('/hillcimb 30m 10t Improve latency'), true);
  assert.equal(isHillclimbSlashMessage('/HILLCLIMB status'), true);
  assert.equal(isHillclimbSlashMessage('/hillclimber foo'), false);
  assert.equal(isHillclimbSlashMessage('/goal foo'), false);

  // Subcommands
  for (const sub of ['status', 'list']) {
    assert.deepEqual(parseHillclimbCommand(`/hillclimb ${sub}`), { ok: true, action: 'status' });
  }
  for (const sub of ['stop', 'clear', 'cancel', 'off']) {
    assert.deepEqual(parseHillclimbCommand(`/hillclimb ${sub}`), { ok: true, action: 'stop' });
  }
  assert.deepEqual(parseHillclimbCommand('/hillclimb pause'), { ok: true, action: 'pause' });
  assert.deepEqual(parseHillclimbCommand('/hillclimb wake'), { ok: true, action: 'wake' });
  assert.deepEqual(parseHillclimbCommand('/hillclimb now'), { ok: true, action: 'wake' });
  // No objective length cap: a 32,148-character objective (the size /goal refused on 2026-12-07) is accepted.
  const longObjective = 'Improve the paper. '.repeat(1692).slice(0, 32148).trim();
  assert.ok(longObjective.length > 32000);
  const longStart = parseHillclimbCommand(`/hillclimb 30m 10t ${longObjective}`);
  assert.equal(longStart.ok, true);
  assert.equal(longStart.objective, longObjective);
  const longEdit = parseHillclimbCommand(`/hillclimb edit ${longObjective}`);
  assert.deepEqual(longEdit, { ok: true, action: 'edit', objective: longObjective });

  assert.deepEqual(parseHillclimbCommand('/hillclimb edit Tighten p99 latency'), {
    ok: true,
    action: 'edit',
    objective: 'Tighten p99 latency',
  });
  assert.equal(parseHillclimbCommand('/hillclimb edit').ok, false);

  // Bare /hillclimb: default objective when inactive, status when active
  const bareStart = parseHillclimbCommand('/hillclimb', { hasActiveHillclimb: false });
  assert.deepEqual(bareStart, {
    ok: true,
    action: 'start',
    objective: DEFAULT_HILLCLIMB_OBJECTIVE,
    usedDefaultObjective: true,
    minDurationMs: null,
    minDurationLabel: null,
    minTurns: null,
    delayMs: 0,
    delayLabel: null,
  });
  assert.deepEqual(parseHillclimbCommand('/hillcimb', { hasActiveHillclimb: true }), {
    ok: true,
    action: 'status',
  });

  // Flexible #m #t #d combinations & orderings
  const p1 = parseHillclimbCommand('/hillclimb 30m 10t 30s Optimize throughput');
  assert.equal(p1.ok, true);
  assert.equal(p1.minDurationMs, 30 * 60_000);
  assert.equal(p1.minTurns, 10);
  assert.equal(p1.delayMs, 30_000);
  assert.equal(p1.objective, 'Optimize throughput');

  const p2 = parseHillclimbCommand('/hillclimb 30 10 2 Optimize throughput');
  assert.equal(p2.ok, true);
  assert.equal(p2.minDurationMs, 30 * 60_000);
  assert.equal(p2.minTurns, 10);
  assert.equal(p2.delayMs, 2 * 60_000);
  assert.equal(p2.objective, 'Optimize throughput');

  const p2Zero = parseHillclimbCommand('/hillclimb 30 10 0 Optimize throughput');
  assert.equal(p2Zero.ok, true);
  assert.equal(p2Zero.minDurationMs, 30 * 60_000);
  assert.equal(p2Zero.minTurns, 10);
  assert.equal(p2Zero.delayMs, 0);
  assert.equal(p2Zero.objective, 'Optimize throughput');

  const pTwoBare = parseHillclimbCommand('/hillclimb 30 10 Optimize throughput');
  assert.equal(pTwoBare.ok, true);
  assert.equal(pTwoBare.minDurationMs, 30 * 60_000);
  assert.equal(pTwoBare.minTurns, 10);
  assert.equal(pTwoBare.delayMs, 0);
  assert.equal(pTwoBare.objective, 'Optimize throughput');

  const pOneBare = parseHillclimbCommand('/hillclimb 30 Optimize throughput');
  assert.equal(pOneBare.ok, true);
  assert.equal(pOneBare.minDurationMs, 30 * 60_000);
  assert.equal(pOneBare.minTurns, null);
  assert.equal(pOneBare.objective, 'Optimize throughput');

  const pMinPlusBareTurns = parseHillclimbCommand('/hillclimb 30m 10 Optimize throughput');
  assert.equal(pMinPlusBareTurns.ok, true);
  assert.equal(pMinPlusBareTurns.minDurationMs, 30 * 60_000);
  assert.equal(pMinPlusBareTurns.minTurns, 10);
  assert.equal(pMinPlusBareTurns.objective, 'Optimize throughput');

  const pTurnsOnly = parseHillclimbCommand('/hillclimb 10t Improve suite');
  assert.equal(pTurnsOnly.ok, true);
  assert.equal(pTurnsOnly.minDurationMs, null);
  assert.equal(pTurnsOnly.minTurns, 10);
  assert.equal(pTurnsOnly.delayMs, 0);
  assert.equal(pTurnsOnly.objective, 'Improve suite');

  const pMinOnly = parseHillclimbCommand('/hillclimb 45m Improve suite');
  assert.equal(pMinOnly.ok, true);
  assert.equal(pMinOnly.minDurationMs, 45 * 60_000);
  assert.equal(pMinOnly.minTurns, null);
  assert.equal(pMinOnly.delayMs, 0);

  // <num>d / #<num>d parsed as delay in seconds before parseDurationCompound
  const pShortD = parseHillclimbCommand('/hillclimb 30d Improve suite');
  assert.equal(pShortD.ok, true);
  assert.equal(pShortD.minDurationMs, null);
  assert.equal(pShortD.delayMs, 30_000);
  assert.equal(pShortD.objective, 'Improve suite');

  const pHashD = parseHillclimbCommand('/hillcimb #45m #8t #15d Improve suite');
  assert.equal(pHashD.ok, true);
  assert.equal(pHashD.minDurationMs, 45 * 60_000);
  assert.equal(pHashD.minTurns, 8);
  assert.equal(pHashD.delayMs, 15_000);
  assert.equal(pHashD.objective, 'Improve suite');

  const pFlagD = parseHillclimbCommand('/hillclimb -d 15s Improve suite');
  assert.equal(pFlagD.ok, true);
  assert.equal(pFlagD.delayMs, 15_000);
  assert.equal(pFlagD.objective, 'Improve suite');

  // 10t 20s -> turns + sub-minute delay; 10t 30m -> turns + minDuration; 10t 30m 15s -> all three
  const pTurnsSec = parseHillclimbCommand('/hillclimb 10t 20s Improve suite');
  assert.equal(pTurnsSec.ok, true);
  assert.equal(pTurnsSec.minTurns, 10);
  assert.equal(pTurnsSec.minDurationMs, null);
  assert.equal(pTurnsSec.delayMs, 20_000);

  const pTurnsMin = parseHillclimbCommand('/hillclimb 10t 30m Improve suite');
  assert.equal(pTurnsMin.ok, true);
  assert.equal(pTurnsMin.minTurns, 10);
  assert.equal(pTurnsMin.minDurationMs, 30 * 60_000);
  assert.equal(pTurnsMin.delayMs, 0);

  const pTurnsMinSec = parseHillclimbCommand('/hillclimb 10t 30m 15s Improve suite');
  assert.equal(pTurnsMinSec.ok, true);
  assert.equal(pTurnsMinSec.minTurns, 10);
  assert.equal(pTurnsMinSec.minDurationMs, 30 * 60_000);
  assert.equal(pTurnsMinSec.delayMs, 15_000);

  const pMinDelay = parseHillclimbCommand('/hillclimb 30m 30s Improve suite');
  assert.equal(pMinDelay.ok, true);
  assert.equal(pMinDelay.minDurationMs, 30 * 60_000);
  assert.equal(pMinDelay.minTurns, null);
  assert.equal(pMinDelay.delayMs, 30_000);

  const pExplicitFlags = parseHillclimbCommand('/hillclimb --delay 500ms --min-turns 6 --min-time 1h30m Improve suite');
  assert.equal(pExplicitFlags.ok, true);
  assert.equal(pExplicitFlags.minDurationMs, 90 * 60_000);
  assert.equal(pExplicitFlags.minTurns, 6);
  assert.equal(pExplicitFlags.delayMs, 500);

  const pKv = parseHillclimbCommand('/hillclimb wait=0 turns=4 min=20m Improve suite');
  assert.equal(pKv.ok, true);
  assert.equal(pKv.minDurationMs, 20 * 60_000);
  assert.equal(pKv.minTurns, 4);
  assert.equal(pKv.delayMs, 0);

  // Empty trailing objective with limits: start default when inactive, update_limits when active
  const pDefaultWithLimits = parseHillclimbCommand('/hillclimb 30m 5t 10d', { hasActiveHillclimb: false });
  assert.equal(pDefaultWithLimits.ok, true);
  assert.equal(pDefaultWithLimits.action, 'start');
  assert.equal(pDefaultWithLimits.usedDefaultObjective, true);
  assert.equal(pDefaultWithLimits.objective, DEFAULT_HILLCLIMB_OBJECTIVE);
  assert.equal(pDefaultWithLimits.minDurationMs, 30 * 60_000);
  assert.equal(pDefaultWithLimits.minTurns, 5);
  assert.equal(pDefaultWithLimits.delayMs, 10_000);

  const pUpdateLimits = parseHillclimbCommand('/hillclimb 45m 8t 12s', { hasActiveHillclimb: true });
  assert.deepEqual(pUpdateLimits, {
    ok: true,
    action: 'update_limits',
    minDurationMs: 45 * 60_000,
    minDurationLabel: '45m',
    minTurns: 8,
    delayMs: 12_000,
    delayLabel: '12s',
  });

  // Resume with optional #m #t #d
  assert.deepEqual(parseHillclimbCommand('/hillclimb resume'), {
    ok: true,
    action: 'resume',
    minDurationMs: null,
    minTurns: null,
    delayMs: null,
  });
  assert.deepEqual(parseHillclimbCommand('/hillclimb resume 20m 4t 15d'), {
    ok: true,
    action: 'resume',
    minDurationMs: 20 * 60_000,
    minTurns: 4,
    delayMs: 15_000,
  });
  assert.equal(parseHillclimbCommand('/hillclimb resume 20m trailing words').ok, false);
  assert.equal(parseHillclimbCommand('/hillclimb 0t Invalid').ok, false);
  assert.equal(parseHillclimbCommand('/hillclimb 2s Too short', { minDurationMs: 10_000 }).ok, false);
  assert.equal(parseHillclimbCommand('/hillclimb 80ms Fast unit test', { minDurationMs: 50 }).ok, true);
});

test('computeHillclimbElapsedMs, hillclimbFloorsSatisfied, and parseHillclimbOutcome enforce floors and mask code spans', () => {
  const t0 = Date.parse('2026-12-07T18:00:00.000Z');
  const hc = {
    status: 'active',
    objective: 'Improve benchmark score',
    startedAt: new Date(t0).toISOString(),
    lastResumedAt: new Date(t0 + 5000).toISOString(),
    elapsedBeforePauseMs: 3000,
    turnsCompleted: 2,
    minTurns: 3,
    minDurationMs: 10_000,
    minDurationLabel: '10s',
    delayMs: 2000,
    delayLabel: '2s',
  };
  // At t0 + 9000: 3000ms before pause + 4000ms active since resume = 7000ms (excludes 2000ms paused gap)
  assert.equal(computeHillclimbElapsedMs(hc, t0 + 9000), 7000);
  const f1 = hillclimbFloorsSatisfied(hc, t0 + 9000);
  assert.equal(f1.satisfied, false);
  assert.equal(f1.turnsMet, false);
  assert.equal(f1.timeMet, false);
  assert.equal(f1.remainingTurns, 1);
  assert.equal(f1.remainingMs, 3000);

  // While paused, elapsed does not advance
  const pausedHc = { ...hc, status: 'paused', elapsedBeforePauseMs: 7000, lastResumedAt: null };
  assert.equal(computeHillclimbElapsedMs(pausedHc, t0 + 60_000), 7000);

  // Once turns >= 3 and active elapsed >= 10_000, floors are satisfied
  const metHc = { ...hc, turnsCompleted: 3 };
  const f2 = hillclimbFloorsSatisfied(metHc, t0 + 13_000);
  assert.equal(f2.satisfied, true);
  assert.equal(f2.turnsMet, true);
  assert.equal(f2.timeMet, true);
  assert.equal(f2.remainingTurns, 0);
  assert.equal(f2.remainingMs, 0);

  // Marker parsing ignores fenced and inline code blocks
  const inCode = 'Never emit `<!-- HILLCLIMB_DONE -->` early:\n```html\n<!-- HILLCLIMB_COMPLETE -->\n<!-- HILLCLIMB_CANCELLED -->\n```\nContinuing next pass.';
  const resCode = parseHillclimbOutcome(inCode);
  assert.equal(resCode.outcome, null);
  assert.equal(resCode.cleanedText, inCode);

  const resDone = parseHillclimbOutcome(`All metrics converged.\n${HILLCLIMB_DONE_MARKER}`);
  assert.equal(resDone.outcome, 'done');
  assert.equal(resDone.cleanedText, 'All metrics converged.');

  const resCancel = parseHillclimbOutcome(`Stopping per request.\n${HILLCLIMB_CANCELLED_MARKER}`);
  assert.equal(resCancel.outcome, 'cancelled');
  assert.equal(resCancel.cleanedText, 'Stopping per request.');

  const resBlocked = parseHillclimbOutcome('Waiting on hardware token.\n<!-- HILLCLIMB_BLOCKED: missing hardware key -->');
  assert.equal(resBlocked.outcome, 'blocked');
  assert.equal(resBlocked.reason, 'missing hardware key');
  assert.equal(resBlocked.cleanedText, 'Waiting on hardware token.');

  const promptPremature = buildHillclimbTurnPrompt(hc, 3, { isContinuation: true, prematureDoneIgnored: true, nowMs: t0 + 9000 });
  assert.match(promptPremature, /emitted <!-- HILLCLIMB_DONE --> before the configured minimum hillclimb floors were satisfied/);
  assert.match(formatHillclimbStatusText(hc, t0 + 9000), /2\/3 min turns/);
});

// ── (b) Live HTTP hub test: minimum #t turns enforcement ─────────────────────

test('/hillclimb ignores premature <!-- HILLCLIMB_DONE --> until minTurns (#t) is met', async (t) => {
  let turnCall = 0;
  const seenPrompts = [];
  const { spawnImpl } = createScriptedSpawner(({ proc, msg }) => {
    if (msg?.type !== 'user') return;
    turnCall += 1;
    seenPrompts.push(extractUserText(msg));
    // Agent tries to finish on every single turn (1, 2, and 3)
    replyClaude(proc, `Pass ${turnCall} increment verified.\n${HILLCLIMB_DONE_MARKER}`);
  });

  const hub = await openHillclimbHub(t, { spawnImpl });
  const lead = await spawnClaudeLead(hub.req, 'min-turns-lead');

  const start = await hub.req(`/api/leads/${lead.id}/message`, 'POST', { text: '/hillclimb 3t Maximize parser throughput' });
  assert.equal(start.status, 200);
  assert.equal(start.data.hillclimb.status, 'active');
  assert.equal(start.data.hillclimb.minTurns, 3);
  assert.equal(start.data.hillclimb.minDurationMs, null);

  const finalHc = await waitFor(
    async () => (await hub.req(`/api/leads/${lead.id}/hillclimb`)).data.hillclimb,
    (h) => h?.status === 'completed',
    'hillclimb completed after 3 turns',
    8000,
  );

  assert.equal(turnCall, 3, 'must run all 3 minimum turns despite DONE marker on turns 1 & 2');
  assert.equal(finalHc.turnsCompleted, 3);
  assert.equal(finalHc.prematureDoneCount, 2);
  assert.match(seenPrompts[0], /\[TEHarness Hillclimb · Turn 1 \(min 3 turns\)\]/);
  assert.match(seenPrompts[1], /before the configured minimum hillclimb floors were satisfied/);
  assert.match(seenPrompts[2], /before the configured minimum hillclimb floors were satisfied/);

  // Verify DONE markers were stripped from assistant turn replies (excluding initial lead greeting)
  const stateSnap = (await hub.req('/api/state')).data;
  const pubLead = stateSnap.leads.find((l) => l.id === lead.id);
  const turnReplies = pubLead.messages.filter((m) => m.role === 'assistant' && m.hillclimbOutcome);
  assert.equal(turnReplies.length, 3);
  assert.deepEqual(
    turnReplies.map((m) => m.hillclimbOutcome),
    ['continuing_until_floors', 'continuing_until_floors', 'completed'],
  );
  for (const m of pubLead.messages.filter((msg) => msg.role === 'assistant')) {
    assert.equal(String(m.text || '').includes('HILLCLIMB_DONE'), false, `marker should be stripped: ${m.text}`);
  }
});

// ── (c) Minimum #m duration enforcement + paused-time exclusion ──────────────

test('/hillclimb enforces minimum #m active duration and excludes paused wall-clock duration', async (t) => {
  let turnCall = 0;
  const { spawnImpl } = createScriptedSpawner(({ proc, msg }) => {
    if (msg?.type !== 'user') return;
    turnCall += 1;
    replyClaude(proc, `Timed pass ${turnCall}.\n${HILLCLIMB_DONE_MARKER}`);
  });

  const hub = await openHillclimbHub(t, { spawnImpl, minHillclimbDurationMs: 40 });
  const lead = await spawnClaudeLead(hub.req, 'min-duration-lead');

  // Require 4500ms of ACTIVE unpaused hillclimb time, with 1500ms inter-turn delay so we can pause cleanly after turn 1 even under parallel test load
  const minDurMs = 4500;
  const startWallMs = Date.now();
  const start = await hub.req(`/api/leads/${lead.id}/hillclimb`, 'POST', {
    action: 'start',
    minDurationMs: minDurMs,
    delayMs: 1500,
    objective: 'Reduce memory allocations',
  });
  assert.equal(start.status, 200);

  // Wait for turn 1 to finish (active elapsed < 2600ms, so premature DONE is ignored and nextTurnAt is armed)
  const afterT1 = await waitFor(
    async () => (await hub.req(`/api/leads/${lead.id}/hillclimb`)).data.hillclimb,
    (h) => h?.turnsCompleted === 1 && Boolean(h?.nextTurnAt),
    'turn 1 finished and waiting on delay',
    6000,
  );
  assert.equal(afterT1.status, 'active');
  assert.equal(afterT1.prematureDoneCount, 1);

  // Pause immediately and sleep long enough that total wall-clock exceeds minDurMs while active elapsed stays < minDurMs
  const pauseRes = await hub.req(`/api/leads/${lead.id}/hillclimb`, 'POST', { command: '/hillclimb pause' });
  assert.equal(pauseRes.status, 200);
  assert.equal(pauseRes.data.hillclimb.status, 'paused');
  const activeBeforePause = pauseRes.data.hillclimb.elapsedBeforePauseMs;
  assert.ok(activeBeforePause < minDurMs - 600, `expected activeBeforePause < ${minDurMs - 600}ms, got ${activeBeforePause}ms`);

  const pauseSleepMs = Math.max(450, minDurMs + 250 - (Date.now() - startWallMs));
  await delay(pauseSleepMs);
  assert.ok(Date.now() - startWallMs > minDurMs, 'total wall-clock time has now exceeded minDurationMs');
  assert.equal(turnCall, 1, 'no turns may fire while paused');

  // Resume with a 250ms inter-turn delay: turn 2 runs immediately while active elapsed is STILL < minDurMs!
  const resumeRes = await hub.req(`/api/leads/${lead.id}/hillclimb`, 'POST', { command: '/hillclimb resume -d 250ms' });
  assert.equal(resumeRes.status, 200);

  const afterT2 = await waitFor(
    async () => (await hub.req(`/api/leads/${lead.id}/hillclimb`)).data.hillclimb,
    (h) => h?.turnsCompleted >= 2 && (Boolean(h?.nextTurnAt) || h?.status === 'completed'),
    'turn 2 evaluated after pause',
    6000,
  );
  assert.equal(afterT2.status, 'active', 'turn 2 DONE must still be rejected because paused time was excluded');
  assert.equal(afterT2.prematureDoneCount, 2);

  // Subsequent turn(s) run once active elapsed crosses minDurMs and complete cleanly!
  const completed = await waitFor(
    async () => (await hub.req(`/api/leads/${lead.id}/hillclimb`)).data.hillclimb,
    (h) => h?.status === 'completed',
    'completed once active elapsed >= minDurationMs',
    10_000,
  );
  assert.ok(completed.turnsCompleted >= 3);
  assert.ok(completed.elapsedBeforePauseMs >= minDurMs, `expected >=${minDurMs}ms active elapsed at completion, got ${completed.elapsedBeforePauseMs}`);
});

// ── (d) Inter-turn #d delay, /hillclimb wake, and deferredFire after busy turn ─

test('/hillclimb waits for #d delay, /hillclimb wake fires immediately, and deferredFire queues cleanly after busy turn', async (t) => {
  let hcTurn = 0;
  let manualTurnPending = null;
  const { spawnImpl } = createScriptedSpawner(({ proc, msg }) => {
    if (msg?.type !== 'user') return;
    const txt = extractUserText(msg);
    if (txt.includes('Manual operator inspection')) {
      manualTurnPending = () => replyClaude(proc, 'Manual check complete.');
      return;
    }
    hcTurn += 1;
    if (hcTurn < 3) {
      replyClaude(proc, `Hillclimb turn ${hcTurn} progress.`);
    } else {
      replyClaude(proc, `Hillclimb turn 3 final polish.\n${HILLCLIMB_DONE_MARKER}`);
    }
  });

  const hub = await openHillclimbHub(t, { spawnImpl });
  const lead = await spawnClaudeLead(hub.req, 'delay-wake-lead');

  // Start with 3t and a long 20s delay between turns
  const start = await hub.req(`/api/leads/${lead.id}/message`, 'POST', {
    text: '/hillclimb 3t 20d Refine vector kernel',
  });
  assert.equal(start.status, 200);
  assert.equal(start.data.hillclimb.delayMs, 20_000);

  await waitFor(
    async () => (await hub.req(`/api/leads/${lead.id}/hillclimb`)).data.hillclimb,
    (h) => h?.turnsCompleted === 1 && Boolean(h?.nextTurnAt),
    'turn 1 waiting on 20s delay',
  );
  await delay(80);
  assert.equal(hcTurn, 1, 'turn 2 must wait on delayMs');

  // /hillclimb wake fires turn 2 immediately without waiting 20s!
  const wake = await hub.req(`/api/leads/${lead.id}/hillclimb`, 'POST', { command: '/hillclimb wake' });
  assert.equal(wake.status, 200);

  await waitFor(
    async () => (await hub.req(`/api/leads/${lead.id}/hillclimb`)).data.hillclimb,
    (h) => h?.turnsCompleted === 2 && Boolean(h?.nextTurnAt),
    'turn 2 completed after immediate wake',
  );

  // Shorten delay to 450ms via update_limits, then occupy the lead with a busy manual turn when the 450ms timer fires
  const upd = await hub.req(`/api/leads/${lead.id}/hillclimb`, 'POST', { command: '/hillclimb -d 450ms' });
  assert.equal(upd.status, 200);
  assert.equal(upd.data.action, 'update_limits');
  assert.equal(upd.data.hillclimb.delayMs, 450);

  const manualPromise = hub.req(`/api/leads/${lead.id}/message`, 'POST', { text: 'Manual operator inspection' });
  await waitFor(() => Boolean(manualTurnPending), (ok) => ok, 'manual turn active');

  // Wait for the 90ms hillclimb timer to fire while the manual turn holds the lead busy -> sets deferredFire = true
  await waitFor(
    async () => (await hub.req(`/api/leads/${lead.id}/hillclimb`)).data.hillclimb,
    (h) => h?.deferredFire === true,
    'deferredFire set while lead busy',
    4000,
  );

  // Finish the manual turn -> deferredFire must immediately dispatch turn 3 and complete the hillclimb!
  manualTurnPending();
  await manualPromise;

  const doneHc = await waitFor(
    async () => (await hub.req(`/api/leads/${lead.id}/hillclimb`)).data.hillclimb,
    (h) => h?.status === 'completed',
    'deferredFire dispatched turn 3 after busy manual turn',
    8000,
  );
  assert.equal(doneHc.turnsCompleted, 3);
  assert.equal(hcTurn, 3);
});

// ── (e) Hub shutdown + restart recovery & /fork isolation ────────────────────

test('/hillclimb survives hub shutdown + restart via recoverOnListen and /fork isolates child leads', async (t) => {
  const stateDir = tempState('teharness-hillclimb-restart-');
  let phase = 1;
  const { spawnImpl } = createScriptedSpawner(({ proc, msg }) => {
    if (msg?.type !== 'user') return;
    if (phase === 1) {
      replyClaude(proc, 'Turn 1 before hub restart.', 'claude-hc-persist');
    } else {
      replyClaude(proc, `Turn 2 recovered after hub restart.\n${HILLCLIMB_DONE_MARKER}`, 'claude-hc-persist');
    }
  });

  const hub1 = await openHillclimbHub(t, { stateDir, spawnImpl });
  const lead = await spawnClaudeLead(hub1.req, 'restart-hc-lead');

  // Exercise /hillcimb typo alias as well
  const start = await hub1.req(`/api/leads/${lead.id}/message`, 'POST', {
    text: '/hillcimb 2t 220ms Harden recovery path',
  });
  assert.equal(start.status, 200);

  await waitFor(
    async () => (await hub1.req(`/api/leads/${lead.id}/hillclimb`)).data.hillclimb,
    (h) => h?.status === 'active' && h?.turnsCompleted === 1 && Boolean(h?.nextTurnAt),
    'turn 1 finished and timer persisted before shutdown',
    6000,
  );

  // Verify /fork does NOT inherit parent's active hillclimb
  const forkRes = await hub1.req(`/api/leads/${lead.id}/fork`, 'POST', { name: 'Forked Clean Branch' });
  assert.equal(forkRes.status, 201);
  assert.equal(forkRes.data.lead.hillclimb ?? null, null, 'forked child must not inherit parent hillclimb');

  // Shut down Hub 1 and wait past nextTurnAt
  await hub1.close();
  phase = 2;
  await delay(260);

  // Boot Hub 2 on same stateDir -> recoverOnListen must resume active hillclimb and complete turn 2
  const hub2 = await openHillclimbHub(t, { stateDir, spawnImpl });
  const finalHc = await waitFor(
    async () => (await hub2.req(`/api/leads/${lead.id}/hillclimb`)).data.hillclimb,
    (h) => h?.status === 'completed',
    'hillclimb resumed and completed after hub restart',
    8000,
  );
  assert.equal(finalHc.turnsCompleted, 2);

  // Double-check forked child remained clean across restart too
  const forkHc = (await hub2.req(`/api/leads/${forkRes.data.lead.id}/hillclimb`)).data.hillclimb;
  assert.equal(forkHc, null);
});

// ── (f) Twin non-duplication, /goal coordination, controls & TUI/Web UI ──────

test('/hillclimb avoids duplicate Twin cycles, coordinates cleanly with /goal, and renders in the TUI', async (t) => {
  let launchesCount = 0;
  const { spawnImpl } = createScriptedSpawner(({ proc, msg }) => {
    if (msg?.type !== 'user') return;
    launchesCount += 1;
    replyClaude(proc, `Twin-mode lead hillclimb pass ${launchesCount}.\n${HILLCLIMB_DONE_MARKER}`);
  });

  const hub = await openHillclimbHub(t, { spawnImpl });
  const twinLead = await spawnClaudeLead(hub.req, 'twin-hc-lead', { fleetMode: 'twin' });

  // Bare /hillclimb with no active hillclimb starts with DEFAULT_HILLCLIMB_OBJECTIVE
  const start = await hub.req(`/api/leads/${twinLead.id}/hillclimb`, 'POST', { command: '/hillclimb 2t -d 150ms' });
  assert.equal(start.status, 200);
  assert.equal(start.data.hillclimb.objective, DEFAULT_HILLCLIMB_OBJECTIVE);
  assert.equal(start.data.hillclimb.usedDefaultObjective, true);

  // Bare /hillclimb while active returns status instead of overwriting
  const statusCheck = await hub.req(`/api/leads/${twinLead.id}/hillclimb`, 'POST', { command: '/hillclimb' });
  assert.equal(statusCheck.status, 200);
  assert.equal(statusCheck.data.action, 'status');

  // Edit objective mid-hillclimb
  const editRes = await hub.req(`/api/leads/${twinLead.id}/hillclimb`, 'POST', { command: '/hillclimb edit Custom refined objective' });
  assert.equal(editRes.status, 200);
  assert.equal(editRes.data.hillclimb.objective, 'Custom refined objective');

  const doneHc = await waitFor(
    async () => (await hub.req(`/api/leads/${twinLead.id}/hillclimb`)).data.hillclimb,
    (h) => h?.status === 'completed',
    '2-turn hillclimb on twin-mode lead completed',
    8000,
  );
  assert.equal(doneHc.turnsCompleted, 2);
  assert.equal(launchesCount, 2, 'hillclimbRun must never spawn duplicate hidden Twin turns');

  // Stop clears lead.hillclimb
  const stopRes = await hub.req(`/api/leads/${twinLead.id}/hillclimb`, 'POST', { action: 'stop' });
  assert.equal(stopRes.status, 200);
  assert.equal(stopRes.data.hillclimb, null);

  // Mutual pause coordination between /hillclimb and /goal
  const coordLead = await spawnClaudeLead(hub.req, 'coord-lead');
  const hcStart = await hub.req(`/api/leads/${coordLead.id}/hillclimb`, 'POST', { command: '/hillclimb 3t -d 10s Climb A' });
  assert.equal(hcStart.status, 200);
  await waitFor(
    async () => (await hub.req(`/api/leads/${coordLead.id}/hillclimb`)).data.hillclimb,
    (h) => h?.turnsCompleted === 1 && Boolean(h?.nextTurnAt),
    'coord hillclimb waiting on delay',
  );
  // Starting /goal pauses the active /hillclimb cleanly
  const goalStart = await hub.req(`/api/leads/${coordLead.id}/goal`, 'POST', { command: '/goal 1t Finish single check' });
  assert.equal(goalStart.status, 200);
  const pausedByGoal = (await hub.req(`/api/leads/${coordLead.id}/hillclimb`)).data.hillclimb;
  assert.equal(pausedByGoal.status, 'paused');
  assert.equal(pausedByGoal.nextTurnAt, null);
  await waitFor(
    async () => (await hub.req(`/api/leads/${coordLead.id}/goal`)).data.goal,
    (g) => g?.status === 'limit_reached' || g?.status === 'achieved',
    'coord goal settled',
  );
  await hub.req(`/api/leads/${coordLead.id}/hillclimb`, 'POST', { action: 'stop' });

  // Verify TUI slash command registration, VM loading, and banner string
  const tuiSrc = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../tui/teharness-tui.mjs'), 'utf8');
  assert.match(tuiSrc, /cmd:\s*'\/hillclimb'/);
  assert.match(tuiSrc, /⛰ HILLCLIMB /);
  const tuiMod = loadTui();
  assert.ok(tuiMod, 'TUI module loads cleanly in VM');
});
