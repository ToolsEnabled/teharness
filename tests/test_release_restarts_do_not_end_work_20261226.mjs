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

test('a crash still uses them up, and the lead is then marked as stopped', () => {
  const state = busy();
  reconcileRestart(state, 'live-cli', new Set());
  const [lead] = state.leads;
  assert.equal(lead.queue.length, 0);
  assert.match(lead.messages[1].text, /Automatic retry has ended/);
  assert.match(lead.stoppedByRestart.note, /Automatic retry has ended/);
});

test('a planned restart still counts for a run without progress, or cut right after its start', () => {
  for (const kind of [{ text: '' }, { ranMs: 2_000 }]) {
    const state = busy(kind);
    reconcileRestart(state, 'live-cli', new Set(), { planned: true });
    assert.equal(state.leads[0].queue.length, 0, JSON.stringify(kind));
    assert.ok(state.leads[0].stoppedByRestart);
  }
});

test('a worker gets the same rule', () => {
  const make = () => ({ execMode: 'live-cli', resumeOnRestart: true, leads: [{ id: 'l', name: 'L', status: 'ready', messages: [], queue: [],
    workers: [{ id: 'w1', status: 'running', placement: 'local', output: 'Found two causes.', logs: [], startedAt: ago(120_000),
      restartDispatch: { body: { task: 'x' }, execMode: 'live-cli', attempt: 1, totalAttempts: MAX_TOTAL_RECOVERY_ATTEMPTS, startedAt: ago(120_000) } }] }] });
  const planned = make(); reconcileRestart(planned, 'live-cli', new Set(), { planned: true });
  assert.equal(planned.leads[0].workers[0].restartDispatch.pending, true);
  assert.equal(planned.leads[0].workers[0].restartDispatch.totalAttempts, MAX_TOTAL_RECOVERY_ATTEMPTS);
  const crash = make(); reconcileRestart(crash, 'live-cli', new Set());
  assert.equal(crash.leads[0].workers[0].restartDispatch.pending, false);
});

test('a real hub: nine release restarts keep the work going, crashes end it, the next message clears "stopped"', async (t) => {
  const stateDir = makeTempDir('th-planned-state-'); const workDir = makeTempDir('th-planned-work-');
  const realNow = Date.now; let hub = null;
  t.after(async () => { Date.now = realNow; try { await hub?.close(); } catch {} fs.rmSync(stateDir, { recursive: true, force: true }); fs.rmSync(workDir, { recursive: true, force: true }); });
  const start = async (turns) => {
    hub = createHarnessServer({ stateDir, port: 0, execMode: 'live-cli', enableFleetHub: false, readResources: healthyResources, localLlmUrl: 'http://127.0.0.1:1',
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
    turns = []; url = await start(turns);
    if (!lead.queue.length) break;
    await until(() => turns.length === 1, { label: `run after crash ${i}` });
  }
  assert.equal(lead.queue.length, 0, 'crashes still end it');
  const shown = async () => (await apiJson(url, '/api/state')).data.leads.find((l) => l.id === id);
  assert.match((await shown()).stoppedByRestart.note, /Automatic retry has ended/);
  await apiJson(url, `/api/leads/${id}/message`, { text: 'Go on', mode: 'ACT' });
  await until(() => turns.length === 1, { label: 'run after the message' });
  assert.equal((await shown()).stoppedByRestart, undefined);
});

test('a planned restart clears a crash wait that is already queued', () => {
  const state = busy({ ranMs: 2_000, text: '' });
  const lead = state.leads[0];
  lead.status = 'ready';
  lead.inflight = null;
  lead.messages[1].streaming = false;
  lead.queue = [{ id: 'q1', text: 'Do it', attempt: 3, totalAttempts: 3, resumeFromMessageId: 'm1', notBeforeMs: Date.now() + 300_000 }];
  lead.workers = [{ id: 'w1', status: 'interrupted', restartDispatch: { body: { task: 'x' }, execMode: 'live-cli', attempt: 2, totalAttempts: 2, pending: true, notBeforeMs: Date.now() + 300_000 } }];
  reconcileRestart(state, 'live-cli', new Set(), { planned: true });
  assert.equal(lead.queue[0].notBeforeMs, undefined);
  assert.equal(lead.queue[0].attempt, 3);
  assert.equal(lead.workers[0].restartDispatch.notBeforeMs, undefined);
  assert.equal(lead.workers[0].restartDispatch.attempt, 2);
  assert.equal(lead.stoppedByRestart, undefined);
});

