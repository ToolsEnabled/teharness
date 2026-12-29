import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { MAX_TOTAL_RECOVERY_ATTEMPTS, reconcileRestart } from '../server/lib/restart-recovery.mjs';
import { healthyResources } from './fixture-resources.mjs';
import { readHarnessState } from './fixture-state-path.mjs';

function makeTempDir(prefix) {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

async function until(probe, { timeoutMs = 15000, intervalMs = 30, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await probe();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}

async function apiJson(url, endpoint, body = undefined, expectedStatus = 200) {
  const res = await fetch(url + endpoint, body === undefined ? {} : {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (expectedStatus !== null) {
    assert.equal(res.status, expectedStatus, `${endpoint} -> ${res.status}: ${JSON.stringify(data).slice(0, 400)}`);
  }
  return { status: res.status, data };
}

function makeFakeClaudeSpawn(turns, {
  finish = false,
  emitOutput = true,
  emitTool = false,
  sessionId = 'sess-midwork-1',
} = {}) {
  return (command, args) => {
    assert.equal(command, 'claude');
    const proc = new EventEmitter();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.stdin = new PassThrough();
    proc.exitCode = null;
    proc.signalCode = null;
    proc.kill = () => {
      if (proc.exitCode !== null) return true;
      proc.killed = true;
      proc.exitCode = 0;
      queueMicrotask(() => {
        proc.emit('exit', 0, null);
        proc.emit('close', 0, null);
      });
      return true;
    };
    proc.stdin.on('data', (data) => {
      const text = JSON.parse(String(data)).message.content[0].text;
      const resumed = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : null;
      turns.push({ text, resumed });
      const frames = [
        { type: 'system', subtype: 'init', session_id: resumed || sessionId },
      ];
      if (emitTool) {
        frames.push({
          type: 'assistant',
          message: {
            content: [{ type: 'tool_use', id: `tu_${turns.length}`, name: 'Bash', input: { command: 'echo ok' } }],
          },
        });
      }
      if (emitOutput) {
        frames.push({
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'working on task step 1' }] },
        });
      }
      if (finish) {
        frames.push({ type: 'result', is_error: false, result: 'turn finished cleanly' });
      }
      for (const frame of frames) proc.stdout.write(JSON.stringify(frame) + '\n');
      if (finish) {
        proc.exitCode = 0;
        queueMicrotask(() => {
          proc.emit('exit', 0, null);
          proc.emit('close', 0, null);
        });
      }
    });
    return proc;
  };
}

const ago = (ms) => new Date(Date.now() - ms).toISOString();
const busy = ({ total = MAX_TOTAL_RECOVERY_ATTEMPTS, ranMs = 120_000, text = 'Half of the tests pass.' } = {}) => ({
  execMode: 'live-cli', resumeOnRestart: true,
  leads: [{
    id: 'lead-1', name: 'Worker bee', provider: 'claude', status: 'working', queue: [], workers: [],
    messages: [{ id: 'u1', role: 'user', text: 'Do it' }, { id: 'm1', role: 'assistant', streaming: true, text }],
    inflight: { id: 't1', prompt: 'Do it', userId: 'u1', assistantId: 'm1', execMode: 'live-cli', attempt: 1, totalAttempts: total, startedAt: ago(ranMs), at: ago(ranMs) },
  }],
});

test('a planned restart never uses up the tries of a lead that is getting somewhere', () => {
  const state = busy();
  reconcileRestart(state, 'live-cli', new Set(), { planned: true });
  const [lead] = state.leads;
  assert.equal(lead.queue.length, 1);
  assert.equal(lead.queue[0].totalAttempts, MAX_TOTAL_RECOVERY_ATTEMPTS);
  assert.doesNotMatch(lead.messages[1].text, /Automatic retry has ended/);
  assert.equal(lead.stoppedByRestart, undefined);
});

test('an unplanned crash continues instead of marking the lead permanently stopped', () => {
  const state = busy();
  reconcileRestart(state, 'live-cli', new Set());
  const [lead] = state.leads;
  assert.equal(lead.queue.length, 1);
  assert.equal(lead.stoppedByRestart, undefined);
  assert.doesNotMatch(lead.messages[1].text, /Automatic retry has ended/);
});

test('a planned restart never burns attempts or stops work even before first output or within 30s', () => {
  for (const kind of [{ text: '' }, { ranMs: 2_000 }]) {
    const state = busy(kind);
    reconcileRestart(state, 'live-cli', new Set(), { planned: true });
    assert.equal(state.leads[0].queue.length, 1, JSON.stringify(kind));
    assert.equal(state.leads[0].queue[0].totalAttempts, MAX_TOTAL_RECOVERY_ATTEMPTS, JSON.stringify(kind));
    assert.equal(state.leads[0].queue[0].notBeforeMs, undefined, JSON.stringify(kind));
    assert.equal(state.leads[0].stoppedByRestart, undefined, JSON.stringify(kind));
  }
});

test('a worker gets the same permanent continuation rule across planned restarts and crashes', () => {
  const make = () => ({ execMode: 'live-cli', resumeOnRestart: true, leads: [{ id: 'l', name: 'L', status: 'ready', messages: [], queue: [],
    workers: [{ id: 'w1', status: 'running', placement: 'local', output: 'Found two causes.', logs: [], startedAt: ago(120_000),
      restartDispatch: { body: { task: 'x' }, execMode: 'live-cli', attempt: 1, totalAttempts: MAX_TOTAL_RECOVERY_ATTEMPTS, startedAt: ago(120_000) } }] }] });
  const planned = make(); reconcileRestart(planned, 'live-cli', new Set(), { planned: true });
  assert.equal(planned.leads[0].workers[0].restartDispatch.pending, true);
  assert.equal(planned.leads[0].workers[0].restartDispatch.totalAttempts, MAX_TOTAL_RECOVERY_ATTEMPTS);
  const crash = make(); reconcileRestart(crash, 'live-cli', new Set());
  assert.equal(crash.leads[0].workers[0].restartDispatch.pending, true);
  assert.equal(crash.leads[0].workers[0].restartDispatch.totalAttempts, MAX_TOTAL_RECOVERY_ATTEMPTS + 1);
});

test('a real hub: nine release restarts and repeated crashes all keep the work going without stopping', async (t) => {
  const stateDir = makeTempDir('th-planned-state-'); const workDir = makeTempDir('th-planned-work-');
  const realNow = Date.now; let hub = null;
  t.after(async () => { Date.now = realNow; try { await hub?.close(); } catch {} fs.rmSync(stateDir, { recursive: true, force: true }); fs.rmSync(workDir, { recursive: true, force: true }); });
  const start = async (turns) => {
    hub = createHarnessServer({ stateDir, port: 0, execMode: 'live-cli', enableFleetHub: false, readResources: healthyResources, localLlmUrl: 'http://127.0.0.1:1',
      restartBaseBackoffMs: 25, restartMaxBackoffMs: 60,
      detectCliOnPath: (bin) => ({ installed: bin === 'claude' }), spawnImpl: makeFakeClaudeSpawn(turns, { finish: false, emitOutput: true, sessionId: 'sess-planned' }) });
    return (await hub.listen()).url;
  };
  const stop = async (url, id, opts) => {
    await until(async () => (await apiJson(url, '/api/state')).data.leads.find((l) => l.id === id)?.messages.at(-1)?.text?.trim(), { label: 'some output' });
    const shift = 60_000; Date.now = () => realNow() + shift;   // the run has lasted a minute
    try { await hub.close(opts); } finally { Date.now = realNow; } hub = null;
    return readHarnessState(stateDir).leads.find((l) => l.id === id);
  };
  let turns = []; let url = await start(turns);
  const { data } = await apiJson(url, '/api/leads', { name: 'Long job', provider: 'claude', mode: 'ACT', workspace: workDir }, 201);
  const id = data.lead.id;
  await apiJson(url, `/api/leads/${id}/message`, { text: 'A long job', mode: 'ACT' });
  await until(() => turns.length === 1, { label: 'first run' });
  let lead;
  for (let i = 1; i <= 9; i += 1) {
    lead = await stop(url, id);
    assert.equal(lead.queue.length, 1, `restart ${i} keeps the work`); assert.equal(lead.stoppedByRestart, undefined);
    turns = []; url = await start(turns); await until(() => turns.length === 1, { label: `run after restart ${i}` });
  }
  for (let i = 1; i <= MAX_TOTAL_RECOVERY_ATTEMPTS + 1; i += 1) {
    lead = await stop(url, id, { crashed: true });
    assert.equal(lead.queue.length, 1, `crash ${i} keeps the work going`);
    assert.equal(lead.stoppedByRestart, undefined);
    turns = []; url = await start(turns);
    await until(() => turns.length === 1, { label: `run after crash ${i}` });
  }
  const shown = async () => (await apiJson(url, '/api/state')).data.leads.find((l) => l.id === id);
  assert.equal((await shown()).stoppedByRestart, undefined);
});
