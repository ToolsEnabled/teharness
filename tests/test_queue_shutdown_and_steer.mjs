import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { createCliDriver } from '../server/lib/engine-drivers.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { healthyResources } from './fixture-resources.mjs';

const workspace = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function fakeProcess() {
  const proc = new EventEmitter();
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.exitCode = null;
  proc.killed = false;
  proc.lines = [];
  let rest = '';
  proc.stdin.on('data', (chunk) => {
    rest += String(chunk);
    let i;
    while ((i = rest.indexOf('\n')) >= 0) {
      const line = rest.slice(0, i);
      rest = rest.slice(i + 1);
      if (line.trim()) {
        const msg = JSON.parse(line);
        proc.lines.push(msg);
        proc.emit('line', msg);
      }
    }
  });
  proc.say = (obj) => proc.stdout.write(`${JSON.stringify(obj)}\n`);
  proc.kill = () => {
    if (proc.exitCode === null) {
      proc.exitCode = 0;
      proc.killed = true;
      proc.emit('close', 0);
    }
    return true;
  };
  return proc;
}

async function poll(check, seconds = 6) {
  const expires = performance.now() + seconds * 1000;
  while (performance.now() < expires) {
    const value = await check();
    if (value) return value;
    await sleep(10);
  }
  assert.fail('Timed out waiting for condition');
}

async function call(base, route, body, expected = 200) {
  const response = await fetch(base + route, body === undefined ? undefined : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await response.json();
  assert.ok((Array.isArray(expected) ? expected : [expected]).includes(response.status),
    `${route}: got ${response.status} ${JSON.stringify(data).slice(0, 250)}`);
  return data;
}

test('shutdown race: a child CLI failing with interrupted during hub close still reconciles and auto-resumes instead of dropping the turn', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-shutdown-race-'));
  let hub1 = null;
  let hub2 = null;
  t.after(async () => {
    try { await hub2?.close(); } catch {}
    try { await hub1?.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });

  let firstProc;
  hub1 = createHarnessServer({
    port: 0, stateDir: dir, execMode: 'live-cli', readResources: healthyResources,
    localLlmUrl: 'http://127.0.0.1:1', detectCliOnPath: () => ({ installed: true }),
    spawnImpl: () => {
      firstProc = fakeProcess();
      return firstProc;
    },
  });
  const { url: url1 } = await hub1.listen();
  const leadId = (await call(url1, '/api/leads', { name: 'Agy race', provider: 'antigravity', mode: 'ACT', workspace }, 201)).lead.id;
  await call(url1, `/api/leads/${leadId}/message`, { text: 'Original important task', mode: 'ACT' });
  await poll(() => firstProc?.lines.length);
  firstProc.say({ event: 'init', conversation_id: 'agy-conv-1', init: { model: 'gemini-4-neon' } });
  await poll(async () => {
    const st = await call(url1, '/api/state');
    return st.leads.find((l) => l.id === leadId)?.cliSessionId === 'agy-conv-1';
  });

  // Simulate systemd SIGTERM killing agy at the exact instant hub.close() begins.
  const closingPromise = hub1.close();
  firstProc.say({ event: 'result', result: { status: 'ERROR', response: '', error: 'interrupted', finished_reason: 'error' } });
  firstProc.exitCode = 1;
  firstProc.emit('close', 1);
  await closingPromise;

  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'harness-state.json'), 'utf8'));
  const savedLead = saved.leads.find((l) => l.id === leadId);
  assert.equal(savedLead.queue.length, 1, 'interrupted turn must stay queued to resume once');
  assert.equal(savedLead.queue[0].text, 'Original important task');
  assert.equal(savedLead.queue[0].attempt, 1);
  const hist = JSON.parse(fs.readFileSync(path.join(dir, 'lead-history', `${leadId}.json`), 'utf8'));
  const lastAssistant = (hist.messages || hist).findLast((m) => m.role === 'assistant');
  assert.equal(lastAssistant.turnStatus, 'interrupted-by-restart');
  assert.doesNotMatch(lastAssistant.text, /Live CLI \(Antigravity\) failed/);

  // Restart hub and verify the original task resumes automatically.
  let resumedProc;
  hub2 = createHarnessServer({
    port: 0, stateDir: dir, execMode: 'live-cli', readResources: healthyResources,
    localLlmUrl: 'http://127.0.0.1:1', detectCliOnPath: () => ({ installed: true }),
    spawnImpl: () => {
      resumedProc = fakeProcess();
      return resumedProc;
    },
  });
  const { url: url2 } = await hub2.listen();
  await poll(() => resumedProc?.lines.length);
  assert.match(JSON.stringify(resumedProc.lines[0]), /Original important task/);
  resumedProc.say({ event: 'init', conversation_id: 'agy-conv-1', init: { model: 'gemini-4-neon' } });
  resumedProc.say({ event: 'result', result: { status: 'SUCCESS', response: 'COMPLETED_AFTER_RESTART' } });
  await poll(async () => {
    const st = await call(url2, '/api/state');
    const l = st.leads.find((row) => row.id === leadId);
    return l?.status === 'ready' && l.messages.at(-1)?.text === 'COMPLETED_AFTER_RESTART';
  });
});

test('shutdown race (worker): a delegated worker failing with interrupted during hub close is not marked failed and still recovers on restart', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-worker-shutdown-'));
  let hub1 = null;
  let hub2 = null;
  t.after(async () => {
    try { await hub2?.close(); } catch {}
    try { await hub1?.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const procs = [];
  hub1 = createHarnessServer({
    port: 0, stateDir: dir, execMode: 'live-cli', readResources: healthyResources,
    localLlmUrl: 'http://127.0.0.1:1', detectCliOnPath: () => ({ installed: true }),
    spawnImpl: () => {
      const p = fakeProcess();
      procs.push(p);
      return p;
    },
  });
  const { url: url1 } = await hub1.listen();
  const leadId = (await call(url1, '/api/leads', { name: 'Worker race', provider: 'claude', mode: 'ACT', workspace }, 201)).lead.id;
  await call(url1, `/api/leads/${leadId}/message`, { text: 'Start delegated work', mode: 'ACT' });
  await poll(() => procs[0]?.lines.length);
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'lead-s1' });

  const started = await call(url1, `/api/leads/${leadId}/workers`, {
    task: 'Delegated work surviving SIGTERM',
    provider: 'antigravity',
    folder: workspace,
  }, 201);
  const workerId = started.worker.id;
  await poll(() => procs[1]?.lines.length);
  procs[0].say({ type: 'result', subtype: 'success', result: 'Delegated and waiting' });
  await poll(async () => (await call(url1, '/api/state')).leads.find((l) => l.id === leadId)?.status === 'ready');

  // Simulate systemd SIGTERM hitting the delegated worker CLI during hub.close().
  const closingPromise = hub1.close();
  procs[1].say({ event: 'result', result: { status: 'ERROR', response: '', error: 'interrupted', finished_reason: 'error' } });
  procs[1].exitCode = 1;
  procs[1].emit('close', 1);
  await closingPromise;

  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'harness-state.json'), 'utf8'));
  const savedWorker = saved.leads.find((l) => l.id === leadId).workers.find((w) => w.id === workerId);
  assert.notEqual(savedWorker.status, 'failed', 'worker interrupted during hub close must not be marked failed');
  assert.equal(savedWorker.restartDispatch?.pending, true, 'worker interrupted during hub close must remain pending restart recovery');
});

test('releasing a CLI slot on Lead A immediately drains a queued message on Lead B without waiting for the resource sweep timer', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-slot-wake-'));
  let hub = null;
  t.after(async () => {
    try { await hub?.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const procs = [];
  hub = createHarnessServer({
    port: 0, stateDir: dir, execMode: 'live-cli', readResources: healthyResources,
    resourceCheckIntervalMs: 60_000,
    localLlmUrl: 'http://127.0.0.1:1', detectCliOnPath: () => ({ installed: true }),
    spawnImpl: () => {
      const p = fakeProcess();
      procs.push(p);
      return p;
    },
  });
  const { url } = await hub.listen();
  await call(url, '/api/settings', { maxConcurrentClis: 1 });

  const leadA = (await call(url, '/api/leads', { name: 'Lead A', provider: 'claude', mode: 'ACT', workspace }, 201)).lead.id;
  const leadB = (await call(url, '/api/leads', { name: 'Lead B', provider: 'claude', mode: 'ACT', workspace }, 201)).lead.id;

  await call(url, `/api/leads/${leadA}/message`, { text: 'Work A', mode: 'ACT' });
  await poll(() => procs[0]?.lines.length);
  procs[0].say({ type: 'system', subtype: 'init', session_id: 's-a' });

  const queuedB = await call(url, `/api/leads/${leadB}/message`, { text: 'Work B', mode: 'ACT' }, 202);
  assert.equal(queuedB.queued, true);
  assert.match(queuedB.statusLine || '', /CLI slot/i);
  assert.equal(procs.length, 1);

  const t0 = performance.now();
  procs[0].say({ type: 'result', subtype: 'success', result: 'DONE_A' });

  // Lead B must start immediately on slot release, well below the 60s sweep interval.
  await poll(() => procs[1]?.lines.length, 2);
  const wakeMs = performance.now() - t0;
  assert.ok(wakeMs < 2000, `Expected immediate cross-lead slot wakeup, took ${wakeMs.toFixed(0)}ms`);
  procs[1].say({ type: 'system', subtype: 'init', session_id: 's-b' });
  procs[1].say({ type: 'result', subtype: 'success', result: 'DONE_B' });
  await poll(async () => {
    const st = await call(url, '/api/state');
    return st.leads.find((l) => l.id === leadB)?.status === 'ready';
  });
});

test('Antigravity --print-timeout honors unlimited (0s) and configured turnTimeoutSec', () => {
  const unlimited = createCliDriver('antigravity', { cwd: workspace, mode: 'ACT', printTimeoutSec: 0 });
  const idx0 = unlimited.launchSpec.args.indexOf('--print-timeout');
  assert.ok(idx0 >= 0);
  assert.equal(unlimited.launchSpec.args[idx0 + 1], '0s');

  const finite = createCliDriver('antigravity', { cwd: workspace, mode: 'ACT', printTimeoutSec: 7200 });
  const idx1 = finite.launchSpec.args.indexOf('--print-timeout');
  assert.equal(finite.launchSpec.args[idx1 + 1], '7200s');

  const fallback = createCliDriver('antigravity', { cwd: workspace, mode: 'ACT' });
  const idx2 = fallback.launchSpec.args.indexOf('--print-timeout');
  assert.equal(fallback.launchSpec.args[idx2 + 1], '3600s');
});

test('Web GUI sends busyAction: "steer" on main and side chat submits', () => {
  const appJs = fs.readFileSync(path.join(workspace, 'web/app.js'), 'utf8');
  const matches = appJs.match(/busyAction:\s*'steer'/g) || [];
  assert.ok(matches.length >= 2, `Expected busyAction: 'steer' for main and side chat in web/app.js, found ${matches.length}`);
  assert.match(appJs, /receipt\.delivery === 'steered'/);
});
