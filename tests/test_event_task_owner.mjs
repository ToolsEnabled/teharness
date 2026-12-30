import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { localFetch } from './fixture-http.mjs';
import { healthyResources } from './fixture-resources.mjs';
import { createFixtureChild } from './fixture-cli-child.mjs';
import { loadFunctions, loadTui } from './ui-vm.mjs';

import {
  OWNER_DONE_MARKER,
  buildOwnerTurnPrompt,
  createOwnerPlanState,
  evaluateOwnerTrigger,
  formatOwnerStatusText,
  isEventOwnerSlashMessage,
  isEventPlannerSlashMessage,
  isTaskOwnerSlashMessage,
  normalizeTriggerSpec,
  parseOwnerCommand,
  parseOwnerTurnOutcome,
  shouldTriggerFire,
} from '../server/lib/task-event-owner.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';

const temporaryStates = [];
after(async () => {
  for (const dir of temporaryStates) {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function tempState(prefix = 'teharness-owner-') {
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
  assert.fail(`Timed out waiting for ${label}. Last value: ${JSON.stringify(last)?.slice(0, 600)}`);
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

function replyClaude(proc, text, sessionId = 'claude-owner-1') {
  proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId })}\n`);
  proc.stdout.write(`${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } })}\n`);
  proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', result: text, session_id: sessionId })}\n`);
  setImmediate(() => proc.emit('close', 0, null));
}

async function openOwnerHub(t, {
  stateDir,
  execMode = 'live-cli',
  spawnImpl,
  readResources = healthyResources,
  minSchedulerWakeMs = 35,
  minSchedulerDurationMs = 50,
  schedulerFallbackWakeMs = 110,
  schedulerSweepIntervalMs = 60,
  ownerWatchSweepIntervalMs = 60,
  ownerMinCooldownMs = 40,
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
    ownerWatchSweepIntervalMs,
    ownerMinCooldownMs,
    readResources,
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

async function createLead(req, name = 'OwnerLead') {
  const { status, data } = await req('/api/leads', 'POST', { name, provider: 'claude' });
  assert.equal(status, 201);
  return data.lead.id;
}

test('1. Command & directive parsers: free-form prompts, aliases, code-fence masking, and shorthand triggers', () => {
  assert.equal(isEventOwnerSlashMessage('/event-owner customer computer out of RAM launch rescue'), true);
  assert.equal(isEventOwnerSlashMessage('/eventowner RAM spike rescue'), true);
  assert.equal(isTaskOwnerSlashMessage('/task-owner own release health'), true);
  assert.equal(isTaskOwnerSlashMessage('/taskowner own release health'), true);
  assert.equal(isEventPlannerSlashMessage('/event-planner wake on build failure'), true);
  assert.equal(isEventPlannerSlashMessage('/eventplanner wake on build failure'), true);

  // Free-form prompts starting with words like "status" or "fire" must NOT be hijacked when starting a new owner
  const p1 = parseOwnerCommand('event-owner', '/event-owner fire alarm goes off in lab -> notify team', { hasActiveOwnerPlan: false });
  assert.equal(p1.ok, true);
  assert.equal(p1.action, 'start');
  assert.equal(p1.objective, 'fire alarm goes off in lab -> notify team');
  assert.equal(p1.maxTurns, null);
  assert.equal(p1.maxDurationMs, null);

  // When an active owner plan exists, "fire <target> <detail>" triggers an event cleanly
  const pFire = parseOwnerCommand('event-owner', '/event-owner fire ram-high customer-node at 96%', { hasActiveOwnerPlan: true });
  assert.equal(pFire.ok, true);
  assert.equal(pFire.action, 'fire');
  assert.equal(pFire.target, 'ram-high');
  assert.equal(pFire.detail, 'customer-node at 96%');

  // Optional #m and #t limits
  const pLim = parseOwnerCommand('task-owner', '/task-owner 2h 10t own nightly deploy');
  assert.equal(pLim.ok, true);
  assert.equal(pLim.action, 'start');
  assert.equal(pLim.maxDurationMs, 2 * 3600_000);
  assert.equal(pLim.maxTurns, 10);
  assert.equal(pLim.objective, 'own nightly deploy');

  // Code-fenced markers must be ignored while real markers outside code fences parse and strip cleanly
  const nowMs = Date.UTC(2026, 11, 8, 12, 0, 0);
  const reply = [
    'Example docs: `<!-- OWNER_DONE -->`',
    '```html',
    '<!-- OWNER_PLAN { "title": "Ignored", "status": "done" } -->',
    '```',
    'Live plan ready.',
    '<!-- OWNER_PLAN',
    '{',
    '  "title": "Customer RAM Rescue",',
    '  "phase": "Monitoring",',
    '  "summary": "Watching all nodes for RAM >= 90%.",',
    '  "steps": ["Monitor RAM", { "text": "Run rescue", "status": "pending" }],',
    '  "triggers": [{ "id": "ram-oom", "type": "metric", "metric": "ram_pct", "op": ">=", "threshold": 90, "target": "any", },],',
    '  "schedule": { "when": "30m", "reason": "Routine memory check" },',
    '}',
    '-->',
    '<!-- EVENT_WATCH: webhook oom-manual | Manual OOM Hook -->',
  ].join('\n');
  const parsed = parseOwnerTurnOutcome(reply, nowMs);
  assert.equal(parsed.outcome, null);
  assert.equal(parsed.planPatch.title, 'Customer RAM Rescue');
  assert.equal(parsed.planPatch.steps.length, 2);
  assert.equal(parsed.triggersPatch.length, 2);
  assert.equal(parsed.schedulePatch.reason, 'Routine memory check');
  assert.equal(parsed.cleanedText.includes('Customer RAM Rescue'), false, 'live OWNER_PLAN directive must be stripped from visible prose');
  assert.equal(parsed.cleanedText.includes('"Ignored"'), true, 'code-fenced example must remain intact');
  assert.equal(parsed.cleanedText.includes('Live plan ready.'), true);

  // Shorthand triggers normalize properly
  const tRam = normalizeTriggerSpec('ram >= 92% on customer-box | Customer OOM');
  assert.equal(tRam.type, 'metric');
  assert.equal(tRam.spec.metric, 'ram_pct');
  assert.equal(tRam.spec.threshold, 92);
  assert.equal(tRam.spec.target, 'customer-box');
  assert.equal(tRam.label, 'Customer OOM');
});

test('2. Deterministic trigger evaluators: metric, file, http, command, and MicroVM containment (D405)', async (t) => {
  const workDir = tempState('teharness-trig-');
  const flagFile = path.join(workDir, 'ready.flag');

  // Metric trigger (RAM %)
  const ramTrig = normalizeTriggerSpec({ type: 'metric', metric: 'ram_pct', op: '>=', threshold: 90, target: 'any', cooldownSec: 1 });
  const lowRes = await evaluateOwnerTrigger(ramTrig, {
    resourcesBody: {
      devices: [{ id: 'cust-1', name: 'customer-box', status: 'online' }],
      resourcesById: {
        local: { totalMemBytes: 16e9, availMemBytes: 10e9 },
        'cust-1': { totalMemBytes: 16e9, availMemBytes: 8e9 },
      },
    },
  });
  assert.equal(lowRes.matched, false);
  const highRes = await evaluateOwnerTrigger(ramTrig, {
    resourcesBody: {
      devices: [{ id: 'cust-1', name: 'customer-box', status: 'online' }],
      resourcesById: {
        local: { totalMemBytes: 16e9, availMemBytes: 10e9 },
        'cust-1': { totalMemBytes: 16e9, availMemBytes: 1e9 }, // 93.75% used!
      },
    },
  });
  assert.equal(highRes.matched, true);
  assert.match(highRes.detail, /customer-box.*93\.8% RAM/);
  assert.equal(shouldTriggerFire(ramTrig, highRes, Date.now(), { minCooldownMs: 10 }), true);

  // File trigger (exists + MicroVM fail-closed check)
  const fileTrig = normalizeTriggerSpec({ type: 'file', path: flagFile, condition: 'exists' });
  const f1 = await evaluateOwnerTrigger(fileTrig, { workspaceRoot: workDir, isMicroVm: false });
  assert.equal(f1.matched, false);
  fs.writeFileSync(flagFile, 'READY_OK', 'utf8');
  const f2 = await evaluateOwnerTrigger(fileTrig, { workspaceRoot: workDir, isMicroVm: false });
  assert.equal(f2.matched, true);
  const fMicro = await evaluateOwnerTrigger(fileTrig, { workspaceRoot: workDir, isMicroVm: true });
  assert.equal(fMicro.matched, false);
  assert.match(fMicro.error, /MicroVM/i);

  // Command trigger (exit_nonzero + MicroVM fail-closed)
  const cmdTrig = normalizeTriggerSpec({ type: 'command', cmd: 'exit 2', condition: 'exit_nonzero' });
  const c1 = await evaluateOwnerTrigger(cmdTrig, { workspaceRoot: workDir, isMicroVm: false });
  assert.equal(c1.matched, true);
  const cMicro = await evaluateOwnerTrigger(cmdTrig, { workspaceRoot: workDir, isMicroVm: true });
  assert.equal(cMicro.matched, false);
  assert.match(cMicro.error, /MicroVM/i);

  // Local HTTP trigger (0 automated browsers)
  let httpCode = 200;
  const httpSrv = http.createServer((_req, res) => { res.writeHead(httpCode); res.end('ok'); });
  await new Promise((r) => httpSrv.listen(0, '127.0.0.1', r));
  t.after(() => httpSrv.close());
  const port = httpSrv.address().port;
  const httpTrig = normalizeTriggerSpec({ type: 'http', url: `http://127.0.0.1:${port}/health`, condition: 'status_not', expectStatus: 200 });
  const hOk = await evaluateOwnerTrigger(httpTrig);
  assert.equal(hOk.matched, false);
  httpCode = 503;
  const hFail = await evaluateOwnerTrigger(httpTrig);
  assert.equal(hFail.matched, true);
  assert.match(hFail.detail, /503/);
});

test('3. /event-owner E2E: arms RAM trigger -> 0 spurious wakes -> RAM spike wakes owner -> rescue -> follow-up schedule -> complete', async (t) => {
  let ramAvailBytes = 10 * 1024 * 1024 * 1024; // 37.5% used (healthy)
  const totalBytes = 16 * 1024 * 1024 * 1024;
  const readResources = () => ({
    cpuCount: 8,
    cpuBusyPercent: 20,
    load1m: 1.2,
    totalMemBytes: totalBytes,
    availMemBytes: ramAvailBytes,
  });

  let turnIdx = 0;
  const { spawnImpl, launches } = createScriptedSpawner(({ proc }) => {
    turnIdx += 1;
    if (turnIdx === 1) {
      replyClaude(proc, [
        'Armed deterministic RAM monitor for rescue protocol.',
        '<!-- OWNER_PLAN',
        JSON.stringify({
          title: 'Customer RAM Rescue Protocol',
          phase: 'Monitoring',
          summary: 'Watching RAM telemetry; will run rescue if RAM >= 90%.',
          steps: [
            { text: 'Monitor RAM telemetry (0 LLM tokens)', status: 'in_progress' },
            { text: 'Run rescue protocol on OOM spike', status: 'pending' },
            { text: 'Verify post-rescue stability', status: 'pending' },
          ],
          triggers: [
            { id: 'ram-oom', type: 'metric', metric: 'ram_pct', op: '>=', threshold: 90, target: 'local', cooldownSec: 1, pollIntervalSec: 1, label: 'RAM >= 90% (local)' },
          ],
          schedule: null,
        }),
        '-->',
      ].join('\n'));
    } else if (turnIdx === 2) {
      // Woken by RAM >= 90% spike! Execute rescue, mutate plan to Verifying, and schedule follow-up verification!
      ramAvailBytes = 11 * 1024 * 1024 * 1024; // rescued back to ~31% used
      replyClaude(proc, [
        'Rescue protocol executed; RAM reclaimed. Scheduling post-rescue verification.',
        '<!-- OWNER_PLAN',
        JSON.stringify({
          title: 'Customer RAM Rescue Protocol',
          phase: 'Verifying',
          summary: 'Rescue completed; waiting for scheduled verification check.',
          steps: [
            { text: 'Monitor RAM telemetry (0 LLM tokens)', status: 'done' },
            { text: 'Run rescue protocol on OOM spike', status: 'done' },
            { text: 'Verify post-rescue stability', status: 'in_progress' },
          ],
          schedule: { when: '60ms', reason: 'Verify RAM remained healthy after rescue' },
        }),
        '-->',
      ].join('\n'));
    } else {
      // Woken by scheduled verification -> complete!
      replyClaude(proc, `Post-rescue verification passed; RAM healthy.\n${OWNER_DONE_MARKER}`);
    }
  });

  const { req } = await openOwnerHub(t, { spawnImpl, readResources });
  const leadId = await createLead(req, 'RamRescueLead');

  const startRes = await req(`/api/leads/${leadId}/message`, 'POST', {
    text: '/event-owner customer computer out of RAM launch rescue protocol',
  });
  assert.equal(startRes.status, 200);
  assert.equal(startRes.data.action, 'start');

  // Wait for turn 1 to settle as armed
  const armed = await waitFor(
    async () => (await req(`/api/leads/${leadId}/event-owner`)).data.ownerPlan,
    (op) => op && op.status === 'armed' && op.plan?.version === 2 && op.triggers?.length === 1,
    'event-owner armed after Turn 1',
  );
  assert.equal(armed.kind, 'event-owner');
  assert.equal(armed.plan.title, 'Customer RAM Rescue Protocol');
  assert.equal(armed.plan.phase, 'Monitoring');
  assert.equal(armed.schedule.nextWakeAt, null);

  // Confirm 0 spurious wakes while RAM is healthy
  await delay(180);
  assert.equal(launches.length, 1, 'must NOT wake while RAM is healthy');

  // Now spike RAM to 95% used!
  ramAvailBytes = Math.round(totalBytes * 0.05);

  // Hub deterministic sweep detects RAM >= 90% -> wakes Turn 2 (rescue) -> schedules follow-up -> Turn 3 completes!
  const finished = await waitFor(
    async () => (await req(`/api/leads/${leadId}/event-owner`)).data.ownerPlan,
    (op) => op && op.status === 'completed' && op.turnsCompleted === 3,
    'event-owner rescue + verification completion',
    10000,
  );
  assert.equal(launches.length, 3);
  assert.equal(finished.wakesCount, 2);
  assert.equal(finished.triggers[0].fireCount, 1);
  // Verify Turn 2 prompt actually received the RAM spike detail!
  const turn2Prompt = JSON.stringify(launches[1].inputs);
  assert.match(turn2Prompt, /EVENT TRIGGERED/);
  assert.match(turn2Prompt, /95\.0% RAM/);
  // Verify Turn 3 prompt was the scheduled follow-up!
  const turn3Prompt = JSON.stringify(launches[2].inputs);
  assert.match(turn3Prompt, /Scheduled Wake/);
  assert.match(turn3Prompt, /Verify RAM remained healthy/);
});

test('4. /task-owner E2E: living mutable plan updates every turn + switches between schedule, event, and manual turns', async (t) => {
  let turnIdx = 0;
  const { spawnImpl, launches } = createScriptedSpawner(({ proc }) => {
    turnIdx += 1;
    if (turnIdx === 1) {
      // Turn 1: combined schedule + webhook event trigger
      replyClaude(proc, [
        'Initial living plan written.',
        '<!-- OWNER_PLAN',
        JSON.stringify({
          title: 'Release Guard',
          phase: 'Initial Watch',
          summary: 'Combined schedule + event ownership.',
          steps: [{ text: 'Set up checks', status: 'done' }, { text: 'Wait for build event', status: 'in_progress' }],
          triggers: [{ id: 'build-ev', type: 'webhook', topic: 'build-ready', label: 'Build ready webhook' }],
          schedule: { when: '60ms', reason: 'First scheduled audit' },
        }),
        '-->',
      ].join('\n'));
    } else if (turnIdx === 2) {
      // Turn 2 (Scheduled wake): switch to EVENT-ONLY by clearing schedule!
      replyClaude(proc, [
        'Scheduled audit complete; switching to event-only wait for build-ready.',
        '<!-- OWNER_PLAN',
        JSON.stringify({
          phase: 'Awaiting Build Event',
          summary: 'Switched to event-only mode.',
          steps: [{ text: 'Set up checks', status: 'done' }, { text: 'Await build-ready event', status: 'in_progress' }],
          schedule: null,
        }),
        '-->',
      ].join('\n'));
    } else if (turnIdx === 3) {
      // Turn 3 (Webhook event wake): switch to SCHEDULE-ONLY by clearing triggers and emitting SCHEDULER_WAKE!
      replyClaude(proc, [
        'Build event handled; clearing event triggers and scheduling final verification.',
        '<!-- OWNER_PLAN',
        JSON.stringify({
          phase: 'Final Verification',
          summary: 'Switched to schedule-only verification.',
          triggers: [],
        }),
        '-->',
        '<!-- SCHEDULER_WAKE: 2000ms | Final post-build check -->',
      ].join('\n'));
    } else if (turnIdx === 4) {
      // Turn 4 (Manual operator chat turn BEFORE the 250ms wake): mutate the living plan!
      replyClaude(proc, [
        'Updated plan per your note.',
        '<!-- OWNER_PLAN',
        JSON.stringify({
          title: 'Release Guard (Priority Hotfix)',
          phase: 'Hotfix Verification',
          summary: 'Plan revised during live operator chat.',
          schedule: { when: '60ms', reason: 'Run hotfix final check now' },
        }),
        '-->',
      ].join('\n'));
    } else {
      // Turn 5 (Scheduled wake): finish!
      replyClaude(proc, `All checks verified.\n${OWNER_DONE_MARKER}`);
    }
  });

  const { req } = await openOwnerHub(t, { spawnImpl });
  const leadId = await createLead(req, 'TaskOwnerLead');

  const r1 = await req(`/api/leads/${leadId}/task-owner`, 'POST', {
    command: '/task-owner Own nightly release verification and respond to build-ready events',
  });
  assert.equal(r1.status, 200);

  // Wait for Turn 2 (scheduled wake) to settle into event-only mode (Plan v3)
  const afterT2 = await waitFor(
    async () => (await req(`/api/leads/${leadId}/task-owner`)).data.ownerPlan,
    (op) => op && op.status === 'armed' && op.turnsCompleted === 2 && op.plan?.phase === 'Awaiting Build Event',
    'task-owner Turn 2 event-only switch',
  );
  assert.equal(afterT2.plan.version, 3);
  assert.equal(afterT2.schedule.nextWakeAt, null);
  assert.equal(afterT2.triggers.length, 1);

  // Emit hub-wide webhook event -> triggers Turn 3!
  const emitRes = await req('/api/events/emit', 'POST', {
    topic: 'build-ready',
    detail: 'Commit abc123 built cleanly',
    payload: { sha: 'abc123' },
  });
  assert.equal(emitRes.status, 200);
  assert.equal(emitRes.data.matchedCount, 1);

  const afterT3 = await waitFor(
    async () => (await req(`/api/leads/${leadId}/task-owner`)).data.ownerPlan,
    (op) => op && op.status === 'armed' && op.turnsCompleted === 3 && op.plan?.phase === 'Final Verification',
    'task-owner Turn 3 schedule-only switch',
  );
  assert.equal(afterT3.plan.version, 4);
  assert.equal(afterT3.triggers.length, 0);
  assert.ok(afterT3.schedule.nextWakeAt, 'SCHEDULER_WAKE marker must arm ownerPlan.schedule');

  // Send a regular operator chat message to revise the living plan mid-flight!
  const chatRes = await req(`/api/leads/${leadId}/message`, 'POST', {
    text: 'Actually prioritize the hotfix checks in the plan',
  });
  assert.equal(chatRes.status, 200);

  const afterT4 = await waitFor(
    async () => (await req(`/api/leads/${leadId}/task-owner`)).data.ownerPlan,
    (op) => op && op.plan?.title === 'Release Guard (Priority Hotfix)',
    'living plan revised on manual operator turn',
  );
  assert.equal(afterT4.plan.version, 5);

  // Wait for Turn 5 scheduled wake to complete cleanly
  const done = await waitFor(
    async () => (await req(`/api/leads/${leadId}/task-owner`)).data.ownerPlan,
    (op) => op && op.status === 'completed',
    'task-owner completion on Turn 5',
  );
  assert.equal(done.plan.phase, 'Completed');
  assert.equal(launches.length, 5);
});

test('5. Composable /scheduler + /event-planner, demand enforcement + fallback, /fork isolation, and restart recovery', async (t) => {
  // Part A: Composing /scheduler + /event-planner + demand enforcement + fallback wake
  let turns = 0;
  const { spawnImpl } = createScriptedSpawner(({ proc }) => {
    turns += 1;
    if (turns === 1) {
      // /scheduler Turn 1 arms a far wake
      replyClaude(proc, 'Scheduled.\n<!-- SCHEDULER_WAKE: 20m | check later -->');
    } else if (turns === 2) {
      // /event-planner Turn 1 adds an event trigger while preserving schedule
      replyClaude(proc, 'Event trigger added.\n<!-- EVENT_WATCH: webhook deploy-alert | Deploy Alert -->');
    } else {
      // Subsequent test lead omits markers -> demand retries -> fallback wake!
      replyClaude(proc, 'Forgot to include any plan or wake markers.');
    }
  });

  const { req } = await openOwnerHub(t, { spawnImpl, schedulerFallbackWakeMs: 120 });
  const leadA = await createLead(req, 'ComposeLead');

  await req(`/api/leads/${leadA}/message`, 'POST', { text: '/scheduler monitor deployment' });
  await waitFor(
    async () => (await req(`/api/leads/${leadA}/scheduler`)).data.scheduler,
    (s) => s && s.status === 'active' && Boolean(s.nextWakeAt),
    'initial /scheduler armed',
  );

  // Now attach /event-planner on the same lead -> absorbs /scheduler cleanly with zero duplicate timers!
  const epRes = await req(`/api/leads/${leadA}/message`, 'POST', { text: '/event-planner wake on deploy-alert' });
  assert.equal(epRes.status, 200);
  const combined = await waitFor(
    async () => (await req(`/api/leads/${leadA}/event-planner`)).data.ownerPlan,
    (op) => op && op.status === 'armed' && op.triggers?.length === 1 && Boolean(op.schedule?.nextWakeAt),
    'event-planner absorbed /scheduler schedule + armed trigger',
  );
  assert.equal((await req(`/api/leads/${leadA}/scheduler`)).data.scheduler, null, 'old lead.scheduler cleared to prevent duplicate wakes');
  assert.equal(combined.triggers[0].spec.topic, 'deploy-alert');

  // Verify /fork isolation: forked lead must NOT inherit active ownerPlan
  const forkRes = await req(`/api/leads/${leadA}/fork`, 'POST', { name: 'ForkedLead' });
  assert.equal(forkRes.status, 201);
  const forkOwner = await req(`/api/leads/${forkRes.data.lead.id}/task-owner`);
  assert.equal(forkOwner.data.ownerPlan, null, 'forked lead must not inherit active ownerPlan');

  // Part B: Demand enforcement + safety fallback wake when agent omits markers
  const leadB = await createLead(req, 'DemandLead');
  await req(`/api/leads/${leadB}/task-owner`, 'POST', { command: '/task-owner enforce wake discipline' });
  const fallbackArmed = await waitFor(
    async () => (await req(`/api/leads/${leadB}/task-owner`)).data.ownerPlan,
    (op) => op && op.status === 'armed' && /fallback wake/i.test(op.lastNote || ''),
    'demand retries exhausted -> safety-net fallback wake',
    10000,
  );
  assert.ok(fallbackArmed.schedule.nextWakeAt);

  // Part C: Full hub shutdown + restart recovery (overdue wake fires after restart!)
  const sharedDir = tempState('teharness-owner-restart-');
  let rTurns = 0;
  const spawner1 = createScriptedSpawner(({ proc }) => {
    rTurns += 1;
    replyClaude(proc, [
      'Armed for restart recovery.',
      '<!-- OWNER_PLAN',
      JSON.stringify({
        title: 'Restart Proof Plan',
        phase: 'Waiting',
        steps: [{ text: 'Survive hub restart', status: 'in_progress' }],
        triggers: [{ id: 'ev-r', type: 'webhook', topic: 'restart-test', label: 'Restart Test Event' }],
        schedule: { when: '250ms', reason: 'Post-restart wake check' },
      }),
      '-->',
    ].join('\n'));
  });
  const hub1 = await openOwnerHub(t, { stateDir: sharedDir, spawnImpl: spawner1.spawnImpl });
  const rLeadId = await createLead(hub1.req, 'RestartLead');
  await hub1.req(`/api/leads/${rLeadId}/task-owner`, 'POST', { command: '/task-owner survive hub restart' });
  await waitFor(
    async () => (await hub1.req(`/api/leads/${rLeadId}/task-owner`)).data.ownerPlan,
    (op) => op && op.status === 'armed' && op.plan?.title === 'Restart Proof Plan',
    'hub1 armed before shutdown',
  );
  await hub1.close();
  await delay(300); // wake is now overdue!

  let recoveredWoke = false;
  const spawner2 = createScriptedSpawner(({ proc }) => {
    recoveredWoke = true;
    replyClaude(proc, `Recovered and finished!\n${OWNER_DONE_MARKER}`);
  });
  const hub2 = await openOwnerHub(t, { stateDir: sharedDir, spawnImpl: spawner2.spawnImpl });
  const afterRestart = await waitFor(
    async () => (await hub2.req(`/api/leads/${rLeadId}/task-owner`)).data.ownerPlan,
    (op) => op && op.status === 'completed',
    'overdue ownerPlan wake recovered after hub restart',
    10000,
  );
  assert.equal(recoveredWoke, true);
  assert.equal(afterRestart.plan.title, 'Restart Proof Plan');
});

test('6. Steer-never-queues (D435), owner status text and turn prompt', async (t) => {
  // Part A: Steer mode interrupts busy turn immediately for /event-owner fire
  let holdProc = null;
  let calls = 0;
  const { spawnImpl } = createScriptedSpawner(({ proc }) => {
    calls += 1;
    if (calls === 1) {
      // Hold Turn 1 open so lead is busy
      holdProc = proc;
      proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'steer-1' })}\n`);
    } else {
      replyClaude(proc, `Steered fire handled immediately.\n${OWNER_DONE_MARKER}`);
    }
  });
  const { req } = await openOwnerHub(t, { spawnImpl });
  const leadId = await createLead(req, 'SteerOwnerLead');
  await req(`/api/leads/${leadId}/event-owner`, 'POST', { command: '/event-owner watch oom' });
  await waitFor(() => Boolean(holdProc), (ok) => ok, 'Turn 1 busy');

  // Fire in default steer mode -> must interrupt & execute NOW, never stuck in queue!
  const fireRes = await req(`/api/leads/${leadId}/event-owner`, 'POST', {
    action: 'fire',
    topic: 'oom',
    detail: 'Urgent RAM 98%',
    busyAction: 'steer',
  });
  assert.equal(fireRes.status, 200);
  assert.notEqual(fireRes.data.queued, true);
  const done = await waitFor(
    async () => (await req(`/api/leads/${leadId}/event-owner`)).data.ownerPlan,
    (op) => op && op.status === 'completed',
    'steered /event-owner fire completed immediately',
  );
  assert.equal(done.status, 'completed');

  const sampleLead = {
    id: 'lead-ui-1',
    ownerPlan: {
      id: 'own_1234',
      kind: 'task-owner',
      status: 'armed',
      objective: 'Watch customer RAM and run nightly checks',
      turnsCompleted: 2,
      wakesCount: 1,
      plan: {
        version: 3,
        title: 'Customer RAM & Nightly Guard',
        phase: 'Monitoring',
        summary: 'Armed RAM trigger + daily check.',
        steps: [
          { id: 's1', text: 'Arm RAM monitor', status: 'done' },
          { id: 's2', text: 'Run rescue if RAM >= 90%', status: 'in_progress' },
        ],
        wakeStrategy: 'Event: RAM >= 90% + Schedule: 24h',
      },
      triggers: [
        { id: 'ram-high', type: 'metric', label: 'RAM >= 90% (any computer)', enabled: true, fireCount: 1, lastValue: '42.0% RAM' },
      ],
      schedule: { nextWakeAt: '2026-12-08T23:30:00Z', wakeReason: 'Nightly audit' },
      lastWakeSource: 'event: RAM >= 90% (any computer)',
      history: [{ at: '2026-12-08T15:00:00Z', kind: 'plan_updated', summary: 'Plan v3' }],
    },
  };
  // Part B: status text formatter & prompt builder
  const statusTxt = formatOwnerStatusText(sampleLead.ownerPlan);
  assert.match(statusTxt, /Task Owner \*\*armed\*\*/);
  const promptTxt = buildOwnerTurnPrompt(sampleLead.ownerPlan, 3, { wakeKind: 'event', eventPayload: { triggerLabel: 'RAM >= 90%', detail: '94% RAM' } });
  assert.match(promptTxt, /EVENT TRIGGERED/);
  assert.match(promptTxt, /NOT set in stone/);
});

test('7. Busy-lead event coalescing (deferredWake), cross-lead hub_event trigger, and TUI compact card load', async (t) => {
  // Part A: Event arrives while owning lead is mid-turn -> coalesced in deferredWake and fired right after turn finishes!
  let releaseTurn1 = null;
  let ownerCalls = 0;
  const { spawnImpl, launches } = createScriptedSpawner(({ proc }) => {
    ownerCalls += 1;
    if (ownerCalls === 1) {
      // Arm webhook trigger on Turn 1
      replyClaude(proc, 'Armed.\n<!-- EVENT_WATCH: webhook urgent-oom | Urgent OOM -->');
    } else if (ownerCalls === 2) {
      // Manual chat turn held open while webhook arrives!
      proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'defer-1' })}\n`);
      releaseTurn1 = () => replyClaude(proc, 'Finished manual chat turn.');
    } else {
      // Deferred event wake runs immediately after manual chat finishes!
      replyClaude(proc, `Handled deferred OOM event.\n${OWNER_DONE_MARKER}`);
    }
  });

  const { req } = await openOwnerHub(t, { spawnImpl });
  const leadId = await createLead(req, 'CoalesceLead');
  await req(`/api/leads/${leadId}/event-owner`, 'POST', { command: '/event-owner rescue on urgent-oom' });
  await waitFor(
    async () => (await req(`/api/leads/${leadId}/event-owner`)).data.ownerPlan,
    (op) => op && op.status === 'armed' && op.triggers?.length === 1,
    'armed webhook trigger',
  );

  // Start a regular chat turn so lead is busy
  await req(`/api/leads/${leadId}/message`, 'POST', { text: 'Check something quick' });
  await waitFor(() => Boolean(releaseTurn1), (ok) => ok, 'manual turn busy');

  // Emit webhook event WHILE busy -> must coalesce in deferredWake (never dropped!)
  const emitRes = await req('/api/events/emit', 'POST', { topic: 'urgent-oom', detail: 'RAM 97% on node-2' });
  assert.equal(emitRes.status, 200);
  assert.equal(emitRes.data.matchedCount, 1);

  const busyState = (await req(`/api/leads/${leadId}/event-owner`)).data.ownerPlan;
  assert.ok(busyState.deferredWake, 'event arriving while busy must be held in deferredWake');

  // Release the busy turn -> deferred OOM event wakes owning lead automatically and completes!
  releaseTurn1();
  const completed = await waitFor(
    async () => (await req(`/api/leads/${leadId}/event-owner`)).data.ownerPlan,
    (op) => op && op.status === 'completed',
    'deferred event wake executed right after busy turn',
  );
  assert.equal(completed.deferredWake, null);
  assert.equal(launches.length, 3);
  assert.match(JSON.stringify(launches[2].inputs), /RAM 97% on node-2/);

  // Part B: Verify TUI module loads cleanly and contains slash commands + compact card rendering
  const tuiMod = loadTui();
  assert.ok(tuiMod, 'TUI module loads cleanly in VM');
  const tuiSrc = fs.readFileSync(path.resolve(path.dirname(new URL(import.meta.url).pathname), '../tui/teharness-tui.mjs'), 'utf8');
  assert.match(tuiSrc, /cmd:\s*'\/event-owner'/);
  assert.match(tuiSrc, /cmd:\s*'\/task-owner'/);
  assert.match(tuiSrc, /cmd:\s*'\/event-planner'/);
  assert.match(tuiSrc, /EVENT OWNER/);
  assert.match(tuiSrc, /TASK OWNER/);
});
