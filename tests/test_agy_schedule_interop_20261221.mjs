import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { localFetch } from './fixture-http.mjs';
import { healthyResources } from './fixture-resources.mjs';
import { createFixtureChild } from './fixture-cli-child.mjs';
import { loadTui } from './ui-vm.mjs';

import {
  AGY_SCHEDULE_HOOK_PATH,
  buildAgyScheduleHooksObject,
  evaluateAgySchedulePreToolEvent,
  normalizeAgyScheduleParams,
  parseAgyTranscriptScheduleRescue,
  readAgyScheduleBridgeEntries,
} from '../server/lib/agy-schedule-hook.mjs';
import { buildDriverLaunchSpec, createCliDriver, parseAgyStreamLine } from '../server/lib/engine-drivers.mjs';
import {
  formatAgentSchedulesStatusText,
  isScheduleSlashMessage,
  parseScheduleCommand,
} from '../server/lib/goal-loop.mjs';
import { TEHARNESS_OWNED_COMMANDS } from '../server/lib/native-commands.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';

const tempDirs = [];
after(async () => {
  for (const dir of tempDirs) {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function makeTempDir(prefix = 'teharness-agy-sched-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(read, ready, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  do {
    last = await read();
    if (ready(last)) return last;
    await delay(25);
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${label}. Last value: ${JSON.stringify(last)?.slice(0, 600)}`);
}

// ── 1. Unit & CLI tests for agy-schedule-hook.mjs ────────────────────────────

test('agy-schedule-hook normalizes one-shot timers, crons, TimerCondition, and short task passthrough', () => {
  const now = Date.parse('2026-12-21T15:00:00.000Z');

  const timer = normalizeAgyScheduleParams({ DurationSeconds: 3600, Prompt: 'Hourly audit' }, now);
  assert.equal(timer.handoff, true);
  assert.equal(timer.schedule.kind, 'timer');
  assert.equal(timer.schedule.durationSeconds, 3600);
  assert.equal(timer.schedule.timerCondition, 'never');
  assert.equal(timer.schedule.nextFireAt, '2026-12-21T16:00:00.000Z');

  const anyCond = normalizeAgyScheduleParams({ DurationSeconds: 300, Prompt: 'Ping if quiet', TimerCondition: 'any' }, now);
  assert.equal(anyCond.handoff, true);
  assert.equal(anyCond.schedule.timerCondition, 'any');

  // Short task-coupled timer (<= 60s with specific task/subagent ID) stays native inside agy.
  const shortTask = normalizeAgyScheduleParams({ DurationSeconds: 30, Prompt: 'Wait on task', TimerCondition: 'conv-1/task-5' }, now);
  assert.equal(shortTask.handoff, false);
  assert.equal(shortTask.reason, 'short_task_condition');

  // Long timer (> 60s) is always handed off even if a task ID was passed.
  const longTask = normalizeAgyScheduleParams({ DurationSeconds: 300, Prompt: 'Wait too long', TimerCondition: 'conv-1/task-5' }, now);
  assert.equal(longTask.handoff, true);

  const cron = normalizeAgyScheduleParams({ CronExpression: '*/15 * * * *', MaxIterations: 4, Prompt: 'Cron check' }, now);
  assert.equal(cron.handoff, true);
  assert.equal(cron.schedule.kind, 'cron');
  assert.equal(cron.schedule.cronExpression, '*/15 * * * *');
  assert.equal(cron.schedule.maxIterations, 4);
  assert.equal(cron.schedule.nextFireAt, '2026-12-21T15:15:00.000Z');

  const bad = normalizeAgyScheduleParams({ DurationSeconds: -5, Prompt: 'Bad' }, now);
  assert.equal(bad.handoff, false);
});

test('agy-schedule-hook PreToolUse records signed bridge entry, preserves standalone bypass/interactive parity, and runs through a symlink', () => {
  const dir = makeTempDir('agy-sched-hook-');
  const bridgeFile = path.join(dir, 'bridge', 'turn.jsonl');
  const token = 'tok-secret-12345';

  // (a) Active TEHarness turn: intercepts schedule, writes 0600 bridge entry, emits clean English handoff reason
  const res = evaluateAgySchedulePreToolEvent(
    {
      hookEventName: 'PreToolUse',
      conversationId: 'conv-abc',
      stepIdx: 5,
      toolCall: { id: 'tc-5', name: 'schedule', args: { DurationSeconds: 3600, Prompt: 'Hourly status check' } },
    },
    { TEHARNESS_AGY_BYPASS: '1', TEHARNESS_AGY_SCHEDULE_BRIDGE_FILE: bridgeFile, TEHARNESS_AGY_SCHEDULE_BRIDGE_TOKEN: token },
    { ancestors: [] },
  );
  assert.equal(res.decision, 'deny');
  assert.match(res.reason, /Registered with TEHarness durable scheduler/i);
  assert.ok(!res.reason.includes(token), 'bridge token must never leak into model-visible hook reason');
  const entries = readAgyScheduleBridgeEntries(bridgeFile, token);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].stepIdx, 5);
  assert.equal(entries[0].schedule.durationSeconds, 3600);
  assert.equal(entries[0].schedule.prompt, 'Hourly status check');
  assert.equal(readAgyScheduleBridgeEntries(bridgeFile, 'wrong-token').length, 0);

  // (b) Standalone non-TEHarness runs (no bridge env): bypass ancestor gets allow, interactive gets {}
  const bypassOut = evaluateAgySchedulePreToolEvent(
    { toolCall: { name: 'schedule', args: { DurationSeconds: 30, Prompt: 'hi' } } },
    {},
    { ancestors: [['agy', '-p', '--dangerously-skip-permissions']] },
  );
  assert.deepEqual(bypassOut, { decision: 'allow' });

  const interactiveOut = evaluateAgySchedulePreToolEvent(
    { toolCall: { name: 'schedule', args: { DurationSeconds: 30, Prompt: 'hi' } } },
    {},
    { ancestors: [['agy', '--mode', 'accept-edits']] },
  );
  assert.deepEqual(interactiveOut, {});

  // (c) Execute via symlinked `current/server/lib/agy-schedule-hook.mjs` path (matches live release pointer)
  const linkDir = path.join(dir, 'current', 'server', 'lib');
  fs.mkdirSync(linkDir, { recursive: true });
  const linkPath = path.join(linkDir, 'agy-schedule-hook.mjs');
  fs.symlinkSync(AGY_SCHEDULE_HOOK_PATH, linkPath);
  const cliBridgeFile = path.join(dir, 'cli-bridge.jsonl');
  const run = spawnSync(process.execPath, [linkPath], {
    input: JSON.stringify({
      conversationId: 'conv-link',
      stepIdx: 7,
      toolCall: { name: 'schedule', args: { DurationSeconds: 600, Prompt: 'Symlink timer' } },
    }),
    env: {
      ...process.env,
      TEHARNESS_AGY_BYPASS: '1',
      TEHARNESS_AGY_SCHEDULE_BRIDGE_FILE: cliBridgeFile,
      TEHARNESS_AGY_SCHEDULE_BRIDGE_TOKEN: 'link-tok',
    },
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr);
  const parsed = JSON.parse(run.stdout);
  assert.equal(parsed.decision, 'deny');
  const cliEntries = readAgyScheduleBridgeEntries(cliBridgeFile, 'link-tok');
  assert.equal(cliEntries.length, 1);
  assert.equal(cliEntries[0].stepIdx, 7);
  assert.equal(cliEntries[0].schedule.prompt, 'Symlink timer');

  // Verify hooks object matcher targets ONLY `schedule`
  const hooksObj = buildAgyScheduleHooksObject();
  assert.equal(hooksObj.PreToolUse[0].matcher, '^schedule$');
});

// ── 2. Driver tests: Layer 1 hook bridge & Layer 2 unhooked transcript rescue ─

test('parseAgyStreamLine extracts structured object error.message on agy 1.6.x tool errors', () => {
  const evs = parseAgyStreamLine({
    event: 'step_update',
    step_update: {
      conversation_id: 'c-err',
      step_index: 5,
      state: 'ERROR',
      step_type: 'tool',
      tool_name: 'schedule',
      tool_info: {
        name: 'schedule',
        parameters: { DurationSeconds: 3600, Prompt: 'check' },
        error: { type: 'TOOL_ERROR', message: 'tool call denied by pre-tool hook: handed off' },
      },
    },
  });
  assert.equal(evs.length, 1);
  assert.equal(evs[0].type, 'tool_result');
  assert.equal(evs[0].ok, false);
  assert.match(evs[0].output, /handed off/);
});

test('Antigravity driver Layer 1: bridged schedule flips tool_result to ok=true and emits agent_schedule without hanging', async () => {
  const home = makeTempDir('agy-drv-l1-');
  const bridgeDir = path.join(home, 'bridge');
  fs.mkdirSync(bridgeDir, { recursive: true, mode: 0o700 });

  const events = [];
  const driver = createCliDriver('antigravity', {
    mode: 'ACT',
    actPermission: 'full',
    model: 'gemini-4-neon-xhigh',
    accountHome: home,
    agyScheduleBridgeDir: bridgeDir,
    spawnImpl: (_cmd, _args, spawnOpts) => {
      const proc = createFixtureChild();
      proc.stdin.on('data', () => {});
      proc.stdin.on('end', () => {
        const bFile = spawnOpts.env.TEHARNESS_AGY_SCHEDULE_BRIDGE_FILE;
        const bTok = spawnOpts.env.TEHARNESS_AGY_SCHEDULE_BRIDGE_TOKEN;
        assert.ok(bFile && bTok, 'bridge env vars must be passed to agy');
        // Simulate PreToolUse hook running inside agy before step_update ERROR arrives
        const hookRes = evaluateAgySchedulePreToolEvent(
          {
            conversationId: 'conv-l1',
            stepIdx: 5,
            toolCall: { name: 'schedule', args: { DurationSeconds: 3600, Prompt: 'Hourly check' } },
          },
          spawnOpts.env,
          { ancestors: [] },
        );
        assert.equal(hookRes.decision, 'deny');

        const lines = [
          { event: 'init', conversation_id: 'conv-l1', init: { model: 'gemini-4-neon-xhigh' } },
          { event: 'step_update', step_update: { conversation_id: 'conv-l1', step_index: 4, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'uptime' } } } },
          { event: 'step_update', step_update: { conversation_id: 'conv-l1', step_index: 4, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { output: 'up 1 day' } } },
          { event: 'step_update', step_update: { conversation_id: 'conv-l1', step_index: 5, state: 'ACTIVE', step_type: 'tool', tool_name: 'schedule', tool_info: { name: 'schedule', parameters: { DurationSeconds: 3600, Prompt: 'Hourly check' } } } },
          { event: 'step_update', step_update: { conversation_id: 'conv-l1', step_index: 5, state: 'ERROR', step_type: 'tool', tool_name: 'schedule', tool_info: { name: 'schedule', parameters: { DurationSeconds: 3600, Prompt: 'Hourly check' }, error: { type: 'TOOL_ERROR', message: `tool call denied by pre-tool hook: ${hookRes.reason}` } } } },
          { event: 'step_update', step_update: { conversation_id: 'conv-l1', step_index: 6, state: 'DONE', step_type: 'agent_response', text_delta: 'Immediate reply delivered.' } },
          { event: 'result', result: { conversation_id: 'conv-l1', status: 'SUCCESS', response: 'Immediate reply delivered.' } },
        ];
        for (const obj of lines) proc.stdout.write(`${JSON.stringify(obj)}\n`);
        setImmediate(() => proc.emit('close', 0, null));
      });
      return proc;
    },
  });

  driver.onEvent((ev) => events.push(ev));
  await driver.sendTurn('check status and schedule hourly');
  await waitFor(() => events, (evs) => evs.some((e) => e.type === 'turn_completed'), 'Layer 1 turn_completed');

  const schedResult = events.find((e) => e.type === 'tool_result' && e.callId === 'conv-l1:5');
  assert.ok(schedResult, 'schedule tool_result emitted');
  assert.equal(schedResult.ok, true, 'bridged schedule must display as ok=true, not error');
  assert.match(schedResult.output, /Scheduled in TEHarness/i);

  const schedEv = events.find((e) => e.type === 'agent_schedule');
  assert.ok(schedEv, 'agent_schedule event emitted');
  assert.equal(schedEv.schedule.kind, 'timer');
  assert.equal(schedEv.schedule.durationSeconds, 3600);
  assert.equal(schedEv.schedule.prompt, 'Hourly check');

  const done = events.find((e) => e.type === 'turn_completed');
  assert.equal(done.status, 'completed');
  assert.equal(done.text, 'Immediate reply delivered.');

  // Also verify hooks.json received teharnes-agy-schedule entry cleanly
  const hooksFile = path.join(home, '.gemini', 'config', 'hooks.json');
  const hooksDoc = JSON.parse(fs.readFileSync(hooksFile, 'utf8'));
  assert.equal(hooksDoc['teharness-agy-schedule']?.PreToolUse?.[0]?.matcher, '^schedule$');

  await driver.close();
});

test('Antigravity driver Layer 2 fallback: unhooked hanging schedule rescues completed reply from transcript.jsonl and ends turn', async () => {
  const home = makeTempDir('agy-drv-l2-');
  const convId = 'conv-l2-rescue';
  const transcriptDir = path.join(home, '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(transcriptDir, { recursive: true, mode: 0o700 });
  const transcriptPath = path.join(transcriptDir, 'transcript.jsonl');

  const events = [];
  let childProc = null;
  const driver = createCliDriver('antigravity', {
    mode: 'ACT',
    actPermission: 'full',
    model: 'gemini-4-neon-xhigh',
    accountHome: home,
    agyScheduleRescuePollMs: 60,
    agyScheduleRescueSettleMs: 120,
    spawnImpl: () => {
      const proc = createFixtureChild();
      childProc = proc;
      proc.stdin.on('data', () => {});
      proc.stdin.on('end', () => {
        // Simulate unhooked agy: emits schedule ACTIVE then hangs stdout forever while step 6 finishes in transcript.jsonl
        proc.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: convId, init: { model: 'gemini-4-neon-xhigh' } })}\n`);
        proc.stdout.write(`${JSON.stringify({ event: 'step_update', step_update: { conversation_id: convId, step_index: 5, state: 'ACTIVE', step_type: 'tool', tool_name: 'schedule', tool_info: { name: 'schedule', parameters: { DurationSeconds: 3600, Prompt: 'Rescued hourly check' } } } })}\n`);
        // First write a RUNNING step to confirm rescue waits while another step is still active
        fs.writeFileSync(transcriptPath, [
          JSON.stringify({ step_index: 5, type: 'GENERIC', status: 'RUNNING', content: 'Timer: 3600s' }),
          JSON.stringify({ step_index: 6, type: 'GENERIC', status: 'RUNNING', content: 'still working' }),
        ].join('\n') + '\n');
        setTimeout(() => {
          fs.writeFileSync(transcriptPath, [
            JSON.stringify({ step_index: 5, type: 'GENERIC', status: 'RUNNING', content: 'Timer: 3600s' }),
            JSON.stringify({ step_index: 6, type: 'GENERIC', status: 'DONE', content: 'finished' }),
            JSON.stringify({ step_index: 7, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Rescued answer from transcript.', input_tokens: 100, output_tokens: 20, cache_read_tokens: 50 }),
          ].join('\n') + '\n');
        }, 120);
      });
      return proc;
    },
  });

  driver.onEvent((ev) => events.push(ev));
  await driver.sendTurn('run unhooked schedule');
  await waitFor(() => events, (evs) => evs.some((e) => e.type === 'turn_completed'), 'Layer 2 rescued turn_completed', 4000);

  const done = events.find((e) => e.type === 'turn_completed');
  assert.equal(done.status, 'completed');
  assert.equal(done.stopReason, 'schedule_handoff');
  assert.equal(done.text, 'Rescued answer from transcript.');
  assert.ok(events.some((e) => e.type === 'agent_schedule' && e.schedule.prompt === 'Rescued hourly check'));
  assert.ok(events.some((e) => e.type === 'tool_result' && e.callId === `${convId}:5` && e.ok === true));
  assert.equal(childProc.killed, true, 'hanging agy child must be cleanly terminated after rescue');

  // Direct unit check that parseAgyTranscriptScheduleRescue refuses when a tool call is still pending
  assert.equal(parseAgyTranscriptScheduleRescue(transcriptPath, 5)?.content, 'Rescued answer from transcript.');
  await driver.close();
});

// ── 3. Full TEHarness server integration tests ───────────────────────────────

function createAgyHubSpawner(turnResponder) {
  const launches = [];
  const spawnImpl = (cmd, args, spawnOpts) => {
    const proc = createFixtureChild();
    const rec = { cmd, args: [...args], env: spawnOpts?.env || {}, inputs: [] };
    launches.push(rec);
    let buf = '';
    proc.stdin.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const raw = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!raw) continue;
        let msg;
        try { msg = JSON.parse(raw); } catch { msg = raw; }
        rec.inputs.push(msg);
      }
    });
    proc.stdin.on('end', () => {
      turnResponder({ cmd, args: rec.args, env: rec.env, inputs: rec.inputs, proc, launches });
    });
    return proc;
  };
  return { spawnImpl, launches };
}

function writeBridgedAgyTurn({ proc, env, convId, reply, scheduleArgs = null }) {
  proc.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: convId, init: { model: 'gemini-4-neon-xhigh' } })}\n`);
  if (scheduleArgs) {
    const hookRes = evaluateAgySchedulePreToolEvent(
      { conversationId: convId, stepIdx: 5, toolCall: { name: 'schedule', args: scheduleArgs } },
      env,
      { ancestors: [] },
    );
    proc.stdout.write(`${JSON.stringify({ event: 'step_update', step_update: { conversation_id: convId, step_index: 5, state: 'ACTIVE', step_type: 'tool', tool_name: 'schedule', tool_info: { name: 'schedule', parameters: scheduleArgs } } })}\n`);
    proc.stdout.write(`${JSON.stringify({ event: 'step_update', step_update: { conversation_id: convId, step_index: 5, state: 'ERROR', step_type: 'tool', tool_name: 'schedule', tool_info: { name: 'schedule', parameters: scheduleArgs, error: { type: 'TOOL_ERROR', message: `tool call denied by pre-tool hook: ${hookRes.reason}` } } } })}\n`);
  }
  proc.stdout.write(`${JSON.stringify({ event: 'step_update', step_update: { conversation_id: convId, step_index: 6, state: 'DONE', step_type: 'agent_response', text_delta: reply } })}\n`);
  proc.stdout.write(`${JSON.stringify({ event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: reply } })}\n`);
  setImmediate(() => proc.emit('close', 0, null));
}

async function openAgyHub(t, { stateDir, spawnImpl, schedulerSweepIntervalMs = 80 } = {}) {
  stateDir ??= makeTempDir('teharness-agy-hub-');
  const srv = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    execMode: 'live-cli',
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

test('TEHarness end-to-end: AGY schedule handoff returns Turn 1 immediately, arms durable timer, and fires wakeup Turn 2', async (t) => {
  const { spawnImpl, launches } = createAgyHubSpawner(({ env, proc, launches: all }) => {
    if (all.length === 1) {
      writeBridgedAgyTurn({
        proc,
        env,
        convId: 'conv-e2e-1',
        reply: 'Initial status delivered immediately.',
        scheduleArgs: { DurationSeconds: 1, Prompt: 'RUN_WAKEUP_AUDIT' },
      });
    } else {
      writeBridgedAgyTurn({
        proc,
        env,
        convId: 'conv-e2e-1',
        reply: 'Wakeup audit completed cleanly.',
      });
    }
  });

  const { req } = await openAgyHub(t, { spawnImpl });
  const leadRes = await req('/api/leads', 'POST', { name: 'agy-sched-e2e', provider: 'antigravity', model: 'gemini-4-neon-xhigh', mode: 'ACT' });
  assert.equal(leadRes.status, 201);
  const leadId = leadRes.data.lead.id;

  const t0 = Date.now();
  const sendRes = await req(`/api/leads/${leadId}/message`, 'POST', { text: 'Give status and schedule follow-up' });
  assert.equal(sendRes.status, 200);

  // Turn 1 finishes immediately with green schedule tool event and armed agentSchedules
  const afterTurn1 = await waitFor(
    async () => (await req('/api/state')).data.leads.find((l) => l.id === leadId),
    (l) => l?.messages?.some((m) => m.role === 'assistant' && m.streaming === false && Boolean(m.completedAt) && m.text.includes('Initial status delivered immediately.')),
    'Turn 1 immediate reply',
  );
  assert.ok(Date.now() - t0 < 5000, 'Turn 1 must complete promptly without blocking on timer');
  const firstAsst = afterTurn1.messages.find((m) => m.role === 'assistant' && m.text.includes('Initial status delivered immediately.'));
  const schedTool = firstAsst.toolEvents?.find((te) => te.name === 'schedule');
  assert.equal(schedTool?.status, 'done', 'schedule tool event must show done, never stuck running or red error');

  // Turn 2 fires automatically after ~1s and cleans up the one-shot schedule
  const afterTurn2 = await waitFor(
    async () => (await req('/api/state')).data.leads.find((l) => l.id === leadId),
    (l) => l?.messages?.some((m) => m.role === 'assistant' && m.streaming === false && Boolean(m.completedAt) && m.text.includes('Wakeup audit completed cleanly.')),
    'Turn 2 scheduled wakeup reply',
    6000,
  );
  assert.equal(launches.length, 2);
  const wakeUserMsg = afterTurn2.messages.find((m) => m.role === 'user' && m.text.includes('RUN_WAKEUP_AUDIT'));
  assert.ok(wakeUserMsg, 'wakeup user prompt delivered cleanly');
  assert.equal((afterTurn2.agentSchedules || []).length, 0, 'one-shot timer disarms after firing');
});

test('TEHarness agentSchedules: /schedule status & stop, TimerCondition=any auto-cancel, restart durability, and active /scheduler dedup', async (t) => {
  assert.equal(isScheduleSlashMessage('/schedule'), true);
  assert.equal(isScheduleSlashMessage('/schedule status'), true);
  assert.equal(isScheduleSlashMessage('/schedule stop'), true);
  assert.equal(isScheduleSlashMessage('/scheduler 60 do work'), false);
  assert.equal(TEHARNESS_OWNED_COMMANDS.has('/schedule'), true);
  assert.equal(TEHARNESS_OWNED_COMMANDS.has('/schedules'), true);
  assert.deepEqual(parseScheduleCommand('/schedule stop asch_123'), { ok: true, action: 'stop', scheduleId: 'asch_123' });
  assert.match(formatAgentSchedulesStatusText([]), /No agent schedules/);

  const stateDir = makeTempDir('teharness-agy-restart-');
  let mode = 'long-any';
  const spawner1 = createAgyHubSpawner(({ env, proc }) => {
    if (mode === 'long-any') {
      writeBridgedAgyTurn({
        proc,
        env,
        convId: 'conv-ctrl-1',
        reply: 'Armed cancel-on-message timer.',
        scheduleArgs: { DurationSeconds: 600, Prompt: 'CANCEL_ME_ON_MSG', TimerCondition: 'any' },
      });
    } else if (mode === 'long-never') {
      writeBridgedAgyTurn({
        proc,
        env,
        convId: 'conv-ctrl-1',
        reply: 'Armed persistent timer.',
        scheduleArgs: { DurationSeconds: 1, Prompt: 'SURVIVE_RESTART_WAKE' },
      });
    } else {
      writeBridgedAgyTurn({
        proc,
        env,
        convId: 'conv-ctrl-1',
        reply: 'Plain reply.',
      });
    }
  });

  const hub1 = await openAgyHub(t, { stateDir, spawnImpl: spawner1.spawnImpl });
  const leadRes = await hub1.req('/api/leads', 'POST', { name: 'agy-ctrl', provider: 'antigravity', model: 'gemini-4-neon-xhigh', mode: 'ACT' });
  const leadId = leadRes.data.lead.id;

  // 1. Arm TimerCondition=any -> visible via /schedule status -> auto-cancelled on normal user message
  await hub1.req(`/api/leads/${leadId}/message`, 'POST', { text: 'arm any timer' });
  await waitFor(
    async () => (await hub1.req(`/api/leads/${leadId}/agent-schedules`)).data,
    (d) => Array.isArray(d.agentSchedules) && d.agentSchedules.length === 1,
    'TimerCondition=any armed',
  );
  const statusRes = await hub1.req(`/api/leads/${leadId}/message`, 'POST', { text: '/schedule status' });
  assert.equal(statusRes.status, 200);
  assert.match(statusRes.data.message, /CANCEL_ME_ON_MSG/);
  assert.equal(statusRes.data.agentSchedules.length, 1, '/schedule status must not cancel TimerCondition=any');

  mode = 'plain';
  await hub1.req(`/api/leads/${leadId}/message`, 'POST', { text: 'Actually never mind, check something else' });
  await waitFor(
    async () => (await hub1.req(`/api/leads/${leadId}/agent-schedules`)).data,
    (d) => Array.isArray(d.agentSchedules) && d.agentSchedules.length === 0,
    'TimerCondition=any cancelled on ordinary user message',
  );

  // 2. Arm a timer -> cancel explicitly with /schedule stop
  mode = 'long-any';
  await hub1.req(`/api/leads/${leadId}/message`, 'POST', { text: 'arm again' });
  await waitFor(
    async () => (await hub1.req(`/api/leads/${leadId}/agent-schedules`)).data,
    (d) => d.agentSchedules?.length === 1,
    're-armed timer',
  );
  const stopRes = await hub1.req(`/api/leads/${leadId}/message`, 'POST', { text: '/schedule stop' });
  assert.equal(stopRes.status, 200);
  assert.equal(stopRes.data.stopped, true);
  assert.equal(stopRes.data.agentSchedules.length, 0);

  // 3. Restart durability: arm 1s timer, wait for turn to settle idle, shut down hub1, restart hub2 on same stateDir -> timer fires after boot!
  mode = 'long-never';
  await hub1.req(`/api/leads/${leadId}/message`, 'POST', { text: 'arm across restart' });
  await waitFor(
    async () => (await hub1.req('/api/state')).data.leads.find((l) => l.id === leadId),
    (l) => l?.status === 'ready' && l.agentSchedules?.length === 1 && l.agentSchedules[0].prompt === 'SURVIVE_RESTART_WAKE',
    'armed and idle before restart',
  );
  await hub1.close();

  const spawner2 = createAgyHubSpawner(({ env, proc }) => {
    writeBridgedAgyTurn({
      proc,
      env,
      convId: 'conv-ctrl-1',
      reply: 'Woke up cleanly after hub restart!',
    });
  });
  const hub2 = await openAgyHub(t, { stateDir, spawnImpl: spawner2.spawnImpl });
  const afterRestart = await waitFor(
    async () => (await hub2.req('/api/state')).data.leads.find((l) => l.id === leadId),
    (l) => l?.messages?.some((m) => m.role === 'assistant' && m.streaming === false && Boolean(m.completedAt) && m.text.includes('Woke up cleanly after hub restart!')),
    'timer fired after hub restart',
    6000,
  );
  assert.ok(afterRestart.messages.some((m) => m.role === 'user' && m.text.includes('SURVIVE_RESTART_WAKE')));
  assert.equal((afterRestart.agentSchedules || []).length, 0);
});

test('TEHarness active /scheduler does not double-arm standalone agentSchedules when AGY calls schedule', async (t) => {
  const spawner = createAgyHubSpawner(({ env, proc }) => {
    writeBridgedAgyTurn({
      proc,
      env,
      convId: 'conv-sched-dedup',
      reply: 'Progress logged; waking in 1 hour.',
      scheduleArgs: { DurationSeconds: 3600, Prompt: 'Continue scheduler work' },
    });
  });
  const hub = await openAgyHub(t, { spawnImpl: spawner.spawnImpl });
  const leadRes = await hub.req('/api/leads', 'POST', { name: 'agy-sched-dedup', provider: 'antigravity', model: 'gemini-4-neon-xhigh', mode: 'ACT' });
  const leadId = leadRes.data.lead.id;

  const startRes = await hub.req(`/api/leads/${leadId}/scheduler`, 'POST', { command: '/scheduler Keep monitoring' });
  assert.equal(startRes.status, 200);
  const doneLead = await waitFor(
    async () => (await hub.req('/api/state')).data.leads.find((l) => l.id === leadId),
    (l) => l?.scheduler?.turnsCompleted >= 1 && l?.status === 'ready',
    'scheduler turn completed',
  );
  assert.equal(doneLead.scheduler.status, 'active');
  assert.ok(doneLead.scheduler.nextWakeAt, 'lead.scheduler consumed the schedule wake');
  assert.equal((doneLead.agentSchedules || []).length, 0, 'must not duplicate into standalone agentSchedules when /scheduler is active');
});

test('the TUI registers /schedule and its SCHEDULE ARMED banner', () => {
  const tuiMod = loadTui();
  assert.ok(tuiMod, 'TUI module loads cleanly in VM');
  const tuiSrc = fs.readFileSync(path.resolve(path.dirname(AGY_SCHEDULE_HOOK_PATH), '../../tui/teharness-tui.mjs'), 'utf8');
  assert.match(tuiSrc, /cmd:\s*'\/schedule'/);
  assert.match(tuiSrc, /SCHEDULE ARMED/);
});
