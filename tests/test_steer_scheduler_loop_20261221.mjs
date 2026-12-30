#!/usr/bin/env node
/**
 * Generic regression tests for operator /scheduler and /loop busyAction handling:
 * - In steer mode (busyAction: 'steer' or omitted default), /scheduler and /loop
 *   (via both their dedicated endpoints and /api/leads/:id/message) MUST interrupt
 *   a busy lead immediately and NEVER land in lead.queue.
 * - Explicit busyAction: 'queue' (Alt+Q) MUST queue behind the running turn without
 *   interrupting it and drain once the running turn completes.
 * - Background timer wakes on a busy lead MUST defer without interrupting.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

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
    proc.killed = true;
    if (proc.exitCode === null) {
      proc.exitCode = 0;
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

async function hubWith(t, spawn, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-steer-sched-loop-'));
  const hub = createHarnessServer({
    port: 0,
    stateDir: dir,
    execMode: 'live-cli',
    readResources: healthyResources,
    probeVersionsOnStart: false,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: () => ({ installed: true }),
    spawnImpl: spawn,
    minLoopIntervalMs: 100,
    minSchedulerWakeMs: 40,
    minSchedulerDurationMs: 100,
    schedulerFallbackWakeMs: 120,
    schedulerSweepIntervalMs: 60,
    ...extra,
  });
  t.after(async () => {
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { url } = await hub.listen();
  return { url, dir };
}

async function call(base, route, body, expected = 200, method = undefined) {
  const response = await fetch(base + route, body === undefined ? undefined : {
    method: method || 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  assert.ok(
    (Array.isArray(expected) ? expected : [expected]).includes(response.status),
    `${route}: got ${response.status} ${JSON.stringify(data).slice(0, 300)}`,
  );
  return data;
}

const getLead = async (url, id) => (await call(url, '/api/state')).leads.find((lead) => lead.id === id);

test('1. /scheduler start, wake, and resume in steer mode interrupt busy turn immediately and never queue', async (t) => {
  const procs = [];
  const { url } = await hubWith(t, () => {
    const p = fakeProcess();
    procs.push(p);
    return p;
  });
  const id = (await call(url, '/api/leads', { name: 'Sched Steer', provider: 'antigravity', mode: 'ACT', workspace }, 201)).lead.id;

  await call(url, `/api/leads/${id}/message`, { text: 'Slow initial task', mode: 'ACT' });
  await poll(() => procs[0]?.lines.length);

  // /scheduler via /api/leads/:id/scheduler with explicit busyAction: 'steer'
  const startRes = await call(url, `/api/leads/${id}/scheduler`, {
    command: '/scheduler /goal /swarm finish deployment checklist',
    mode: 'ACT',
    busyAction: 'steer',
  }, 200);
  assert.equal(startRes.queued, undefined);
  assert.equal(startRes.delivery, 'steered');
  assert.equal(startRes.forced, true);
  assert.equal(procs[0].killed, true);
  await poll(() => procs[1]?.lines.length);
  assert.match(JSON.stringify(procs[1].lines[0]), /finish deployment checklist/);
  assert.equal((await getLead(url, id)).queue.count, 0);

  // /scheduler via /api/leads/:id/message with default (omitted) busyAction also steers immediately
  const msgRes = await call(url, `/api/leads/${id}/message`, {
    text: '/scheduler switch focus to release checks',
    mode: 'ACT',
  }, 200);
  assert.equal(msgRes.queued, undefined);
  assert.equal(msgRes.delivery, 'steered');
  assert.equal(msgRes.forced, true);
  assert.equal(procs[1].killed, true);
  await poll(() => procs[2]?.lines.length);
  assert.match(JSON.stringify(procs[2].lines[0]), /switch focus to release checks/);
  assert.equal((await getLead(url, id)).queue.count, 0);

  // /scheduler wake in steer mode also interrupts immediately
  const wakeRes = await call(url, `/api/leads/${id}/scheduler`, {
    command: '/scheduler wake',
    mode: 'ACT',
    busyAction: 'steer',
  }, 200);
  assert.equal(wakeRes.queued, undefined);
  assert.equal(wakeRes.delivery, 'steered');
  assert.equal(procs[2].killed, true);
  await poll(() => procs[3]?.lines.length);
  procs[3].say({ event: 'result', result: { status: 'SUCCESS', response: 'Done\n<!-- SCHEDULER_DONE -->' } });
  await poll(async () => (await getLead(url, id))?.status === 'ready');
});

test('2. /loop in steer mode interrupts busy turn immediately and never queues', async (t) => {
  const procs = [];
  const { url } = await hubWith(t, () => {
    const p = fakeProcess();
    procs.push(p);
    return p;
  });
  const id = (await call(url, '/api/leads', { name: 'Loop Steer', provider: 'antigravity', mode: 'ACT', workspace }, 201)).lead.id;

  await call(url, `/api/leads/${id}/message`, { text: 'Slow initial task', mode: 'ACT' });
  await poll(() => procs[0]?.lines.length);

  // /loop via /api/leads/:id/loop with busyAction: 'steer'
  const loopRes = await call(url, `/api/leads/${id}/loop`, {
    command: '/loop 10m 2t check build queue',
    mode: 'ACT',
    busyAction: 'steer',
  }, 200);
  assert.equal(loopRes.queued, undefined);
  assert.equal(loopRes.delivery, 'steered');
  assert.equal(loopRes.forced, true);
  assert.equal(procs[0].killed, true);
  await poll(() => procs[1]?.lines.length);
  assert.match(JSON.stringify(procs[1].lines[0]), /check build queue/);
  assert.equal((await getLead(url, id)).queue.count, 0);

  // /loop via /api/leads/:id/message with busyAction: 'steer'
  const loopMsgRes = await call(url, `/api/leads/${id}/message`, {
    text: '/loop 10m 2t check staging health',
    mode: 'ACT',
    busyAction: 'steer',
  }, 200);
  assert.equal(loopMsgRes.queued, undefined);
  assert.equal(loopMsgRes.delivery, 'steered');
  assert.equal(procs[1].killed, true);
  await poll(() => procs[2]?.lines.length);
  assert.match(JSON.stringify(procs[2].lines[0]), /check staging health/);
  procs[2].say({ event: 'result', result: { status: 'SUCCESS', response: 'Done\n<!-- LOOP_STOP -->' } });
  await poll(async () => (await getLead(url, id))?.status === 'ready');
});

test('3. Explicit busyAction: "queue" (Alt+Q) still queues /scheduler and /loop behind a running turn', async (t) => {
  const procs = [];
  const { url } = await hubWith(t, () => {
    const p = fakeProcess();
    procs.push(p);
    return p;
  });
  const id = (await call(url, '/api/leads', { name: 'Explicit Queue', provider: 'antigravity', mode: 'ACT', workspace }, 201)).lead.id;

  await call(url, `/api/leads/${id}/message`, { text: 'Running turn', mode: 'ACT' });
  await poll(() => procs[0]?.lines.length);

  const qSched = await call(url, `/api/leads/${id}/scheduler`, {
    command: '/scheduler queued after running turn',
    mode: 'ACT',
    busyAction: 'queue',
  }, 202);
  assert.equal(qSched.queued, true);
  assert.equal(procs[0].killed, false);

  const qLoop = await call(url, `/api/leads/${id}/loop`, {
    command: '/loop 10m 1t queued loop task',
    mode: 'ACT',
    busyAction: 'queue',
  }, 202);
  assert.equal(qLoop.queued, true);
  assert.equal(procs[0].killed, false);
  assert.equal((await getLead(url, id)).queue.count, 2);

  // Finish running turn and verify queued items drain in order
  procs[0].say({ event: 'result', result: { status: 'SUCCESS', response: 'Turn 0 done' } });
  await poll(() => procs[1]?.lines.length);
  assert.match(JSON.stringify(procs[1].lines[0]), /queued after running turn/);
  procs[1].say({ event: 'result', result: { status: 'SUCCESS', response: 'Sched done\n<!-- SCHEDULER_DONE -->' } });
  await poll(() => procs[2]?.lines.length);
  assert.match(JSON.stringify(procs[2].lines[0]), /queued loop task/);
  procs[2].say({ event: 'result', result: { status: 'SUCCESS', response: 'Loop done\n<!-- LOOP_STOP -->' } });
  await poll(async () => (await getLead(url, id))?.status === 'ready');
});

test('4. Automatic background scheduler wake defers without interrupting an active turn', async (t) => {
  const procs = [];
  const { url } = await hubWith(t, () => {
    const p = fakeProcess();
    procs.push(p);
    return p;
  });
  const id = (await call(url, '/api/leads', { name: 'Bg Wake Defer', provider: 'antigravity', mode: 'ACT', workspace }, 201)).lead.id;

  // Start scheduler and ask for a 500ms wake (plenty of headroom to start manual turn before timer fires)
  await call(url, `/api/leads/${id}/scheduler`, { command: '/scheduler monitor job', mode: 'ACT' }, 200);
  await poll(() => procs[0]?.lines.length);
  procs[0].say({ event: 'result', result: { status: 'SUCCESS', response: 'Waiting\n<!-- SCHEDULER_WAKE: 500ms | poll -->' } });
  await poll(async () => (await getLead(url, id))?.status === 'ready');

  // Start a manual turn before the 500ms background timer fires
  await call(url, `/api/leads/${id}/message`, { text: 'Manual work in progress', mode: 'ACT' }, 200);
  await poll(() => procs[1]?.lines.length);

  // Wait deterministically until the background timer fires while the manual turn is busy and marks deferredWake
  await poll(async () => (await call(url, `/api/leads/${id}/scheduler`)).scheduler?.deferredWake === true);
  assert.equal(procs[1].killed, false, 'background scheduler timer wake must not interrupt an active turn');
  assert.equal(procs.length, 2);

  // Completing the manual turn lets the deferred wake proceed cleanly
  procs[1].say({ event: 'result', result: { status: 'SUCCESS', response: 'Manual done' } });
  await poll(() => procs[2]?.lines.length);
  procs[2].say({ event: 'result', result: { status: 'SUCCESS', response: 'All done\n<!-- SCHEDULER_DONE -->' } });
  await poll(async () => (await getLead(url, id))?.status === 'ready');
});
