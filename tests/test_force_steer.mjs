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

async function hubWith(t, spawn, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-force-steer-'));
  const hub = createHarnessServer({
    port: 0,
    stateDir: dir,
    execMode: 'live-cli',
    readResources: healthyResources,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: () => ({ installed: true }),
    spawnImpl: spawn,
    ...extra,
  });
  t.after(async () => {
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { url } = await hub.listen();
  return { url, dir };
}

async function call(base, route, body, expected = 200) {
  const response = await fetch(base + route, body === undefined ? undefined : {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  assert.ok(
    (Array.isArray(expected) ? expected : [expected]).includes(response.status),
    `${route}: got ${response.status} ${JSON.stringify(data).slice(0, 260)}`,
  );
  return data;
}

const getLead = async (url, id) => (await call(url, '/api/state')).leads.find((lead) => lead.id === id);

test('Antigravity force-steer preempts ahead of multiple Alt+Q queued items and preserves idempotent replay', async (t) => {
  const procs = [];
  const spawnArgs = [];
  const { url } = await hubWith(t, (_cmd, args) => {
    const p = fakeProcess();
    procs.push(p);
    spawnArgs.push(args);
    return p;
  });
  const id = (await call(url, '/api/leads', { name: 'Gemini force', provider: 'antigravity', mode: 'ACT', workspace }, 201)).lead.id;

  const first = await call(url, `/api/leads/${id}/message`, { text: 'Initial long job', mode: 'ACT' });
  await poll(() => procs[0]?.lines.length);
  procs[0].say({ event: 'init', conversation_id: 'agy-conv-42', init: { model: 'gemini-4-neon' } });
  await poll(async () => (await getLead(url, id))?.cliSessionId === 'agy-conv-42');

  // Queue two items explicitly with Alt+Q (busyAction: 'queue').
  const q1 = await call(url, `/api/leads/${id}/message`, { busyAction: 'queue', text: 'Queued first', requestId: 'q1' }, 202);
  const q2 = await call(url, `/api/leads/${id}/message`, { busyAction: 'queue', text: 'Queued second', requestId: 'q2' }, 202);
  assert.equal(q1.position, 1);
  assert.equal(q2.position, 2);
  assert.equal(procs.length, 1);

  // Send a steer (Enter -> busyAction: 'steer') with requestId.
  const steerBody = {
    busyAction: 'steer',
    text: 'Immediate course correction',
    requestId: 'force-steer-1',
    expectedReplyId: first.assistantMsg.id,
  };
  const receipt = await call(url, `/api/leads/${id}/message`, steerBody, 200);
  assert.equal(receipt.delivery, 'steered');
  assert.equal(receipt.forced, true);
  assert.equal(receipt.interruptedReplyId, first.assistantMsg.id);
  assert.equal(procs[0].killed, true);

  // Idempotent replay must return the same receipt without interrupting or spawning another process.
  const replay = await call(url, `/api/leads/${id}/message`, steerBody, 200);
  assert.equal(replay.replayed, true);
  assert.equal(replay.delivery, 'steered');
  assert.equal(replay.forced, true);
  assert.equal(replay.queueId, receipt.queueId);

  // Steer launches immediately on the SAME Antigravity conversation, ahead of q1 and q2.
  await poll(() => procs[1]?.lines.length);
  assert.equal(procs.length, 2, 'replay must not launch a duplicate turn');
  assert.ok(spawnArgs[1].includes('--conversation') && spawnArgs[1].includes('agy-conv-42'));
  assert.match(JSON.stringify(procs[1].lines[0]), /Immediate course correction/);
  procs[1].say({ event: 'init', conversation_id: 'agy-conv-42', init: { model: 'gemini-4-neon' } });
  procs[1].say({ event: 'result', result: { status: 'SUCCESS', response: 'STEER_DONE' } });

  // Then q1 and q2 run in their original FIFO order.
  await poll(() => procs[2]?.lines.length);
  assert.match(JSON.stringify(procs[2].lines[0]), /Queued first/);
  procs[2].say({ event: 'init', conversation_id: 'agy-conv-42', init: { model: 'gemini-4-neon' } });
  procs[2].say({ event: 'result', result: { status: 'SUCCESS', response: 'Q1_DONE' } });

  await poll(() => procs[3]?.lines.length);
  assert.match(JSON.stringify(procs[3].lines[0]), /Queued second/);
  procs[3].say({ event: 'init', conversation_id: 'agy-conv-42', init: { model: 'gemini-4-neon' } });
  procs[3].say({ event: 'result', result: { status: 'SUCCESS', response: 'Q2_DONE' } });

  const lead = await poll(async () => { const l = await getLead(url, id); return l.status === 'ready' && l; });
  assert.equal(lead.queue.count, 0);
  const steerUserMsg = lead.messages.find((m) => m.role === 'user' && m.text === 'Immediate course correction');
  assert.equal(steerUserMsg?.steering, 'steered');
});

test('Antigravity early force-steer before init injects prior context handoff cleanly', async (t) => {
  const procs = [];
  const { url } = await hubWith(t, () => {
    const p = fakeProcess();
    procs.push(p);
    return p;
  });
  const id = (await call(url, '/api/leads', { name: 'Early agy', provider: 'antigravity', mode: 'ACT', workspace }, 201)).lead.id;
  await call(url, `/api/leads/${id}/message`, { text: 'Original context alpha-7788', mode: 'ACT' });
  await poll(() => procs[0]?.lines.length);
  // Note: intentionally do NOT send init event before force-steering!

  const receipt = await call(url, `/api/leads/${id}/message`, { busyAction: 'steer', text: 'Switch to beta', requestId: 'early-1' }, 200);
  assert.equal(receipt.delivery, 'steered');
  assert.equal(receipt.forced, true);
  assert.equal(procs[0].killed, true);

  await poll(() => procs[1]?.lines.length);
  const sentPrompt = JSON.stringify(procs[1].lines[0]);
  assert.match(sentPrompt, /Switch to beta/);
  assert.match(sentPrompt, /alpha-7788/, 'early steer before init preserves prior user context via handoff');
  procs[1].say({ event: 'init', conversation_id: 'agy-early-2', init: { model: 'gemini-4-neon' } });
  procs[1].say({ event: 'result', result: { status: 'SUCCESS', response: 'BETA_OK' } });
  const lead = await poll(async () => { const l = await getLead(url, id); return l.status === 'ready' && l; });
  assert.equal(lead.messages.at(-1).text, 'BETA_OK');
});

test('Grok CLI rejecting _x.ai/interject with -32601 falls back to force-steer instead of queueing', async (t) => {
  const procs = [];
  const { url } = await hubWith(t, () => {
    const p = fakeProcess();
    procs.push(p);
    p.on('line', (msg) => {
      if (msg.method === 'initialize') p.say({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      else if (msg.method === 'session/new' || msg.method === 'session/load') {
        p.say({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'grok-s1' } });
      } else if (msg.method === '_x.ai/interject') {
        p.say({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
      }
    });
    return p;
  });
  const id = (await call(url, '/api/leads', { name: 'Old Grok', provider: 'grok', mode: 'ACT', workspace }, 201)).lead.id;
  await call(url, `/api/leads/${id}/message`, { text: 'Slow Grok turn', mode: 'ACT' });
  await poll(() => procs[0]?.lines.some((m) => m.method === 'session/prompt'));

  const receipt = await call(url, `/api/leads/${id}/message`, { busyAction: 'steer', text: 'Force Grok steer', requestId: 'grok-force' }, 200);
  assert.equal(receipt.delivery, 'steered');
  assert.equal(receipt.forced, true);
  assert.equal(procs[0].killed, true, 'old Grok without interject was interrupted for immediate steer');

  await poll(() => procs[1]?.lines.some((m) => m.method === 'session/prompt'));
  const secondPrompt = procs[1].lines.find((m) => m.method === 'session/prompt');
  assert.match(JSON.stringify(secondPrompt.params), /Force Grok steer/);
  procs[1].say({ jsonrpc: '2.0', id: secondPrompt.id, result: { stopReason: 'end_turn' } });
  const lead = await poll(async () => { const l = await getLead(url, id); return l.status === 'ready' && l; });
  assert.equal(lead.queue.count, 0);
});

test('single CLI slot: force-steer on Lead A reclaims the released slot ahead of queued Lead B', async (t) => {
  const procs = [];
  const { url } = await hubWith(t, () => {
    const p = fakeProcess();
    procs.push(p);
    return p;
  }, { resourceCheckIntervalMs: 60_000 });
  await call(url, '/api/settings', { maxConcurrentClis: 1 });

  const leadA = (await call(url, '/api/leads', { name: 'Lead A', provider: 'antigravity', mode: 'ACT', workspace }, 201)).lead.id;
  const leadB = (await call(url, '/api/leads', { name: 'Lead B', provider: 'antigravity', mode: 'ACT', workspace }, 201)).lead.id;

  await call(url, `/api/leads/${leadA}/message`, { text: 'Work A1', mode: 'ACT' });
  await poll(() => procs[0]?.lines.length);
  procs[0].say({ event: 'init', conversation_id: 'agy-a1', init: { model: 'gemini' } });
  await poll(async () => (await getLead(url, leadA))?.cliSessionId === 'agy-a1');

  const queuedB = await call(url, `/api/leads/${leadB}/message`, { text: 'Work B1', mode: 'ACT' }, 202);
  assert.equal(queuedB.queued, true);

  const steeredA = await call(url, `/api/leads/${leadA}/message`, { busyAction: 'steer', text: 'Steer A2', requestId: 'slot-a2' }, 200);
  assert.equal(steeredA.delivery, 'steered');
  assert.equal(steeredA.forced, true);

  // Proc 1 MUST be Lead A's steer, NOT Lead B!
  await poll(() => procs[1]?.lines.length);
  assert.match(JSON.stringify(procs[1].lines[0]), /Steer A2/);
  procs[1].say({ event: 'init', conversation_id: 'agy-a1', init: { model: 'gemini' } });
  procs[1].say({ event: 'result', result: { status: 'SUCCESS', response: 'A2_DONE' } });

  // Once Lead A finishes, Lead B immediately runs.
  await poll(() => procs[2]?.lines.length);
  assert.match(JSON.stringify(procs[2].lines[0]), /Work B1/);
  procs[2].say({ event: 'init', conversation_id: 'agy-b1', init: { model: 'gemini' } });
  procs[2].say({ event: 'result', result: { status: 'SUCCESS', response: 'B1_DONE' } });
  await poll(async () => (await getLead(url, leadB))?.status === 'ready');
});

test('force-steering an active /goal turn on Antigravity does not pause the goal', async (t) => {
  const procs = [];
  const { url } = await hubWith(t, () => {
    const p = fakeProcess();
    procs.push(p);
    return p;
  });
  const id = (await call(url, '/api/leads', { name: 'Goal Agy', provider: 'antigravity', mode: 'ACT', workspace }, 201)).lead.id;
  await call(url, `/api/leads/${id}/message`, { text: '/goal Finish the audit cleanly', mode: 'ACT' });
  await poll(() => procs[0]?.lines.length);
  procs[0].say({ event: 'init', conversation_id: 'agy-g1', init: { model: 'gemini' } });
  await poll(async () => (await getLead(url, id))?.cliSessionId === 'agy-g1');

  const steered = await call(url, `/api/leads/${id}/message`, { busyAction: 'steer', text: 'Also check edge case Z', requestId: 'goal-steer' }, 200);
  assert.equal(steered.delivery, 'steered');
  assert.equal(steered.forced, true);

  await poll(() => procs[1]?.lines.length);
  const goalState = await call(url, `/api/leads/${id}/goal`);
  assert.equal(goalState.goal?.status, 'active', 'steering must not pause an active /goal');
  procs[1].say({ event: 'init', conversation_id: 'agy-g1', init: { model: 'gemini' } });
  procs[1].say({ event: 'result', result: { status: 'SUCCESS', response: 'Checked Z' } });

  // The goal is not reached yet, so its next turn starts by itself.
  await poll(() => procs[2]?.lines.length);
  assert.match(JSON.stringify(procs[2].lines[0]), /Finish the audit cleanly/);
  assert.equal((await call(url, `/api/leads/${id}/goal`)).goal?.status, 'active');
  procs[2].say({ event: 'init', conversation_id: 'agy-g1', init: { model: 'gemini' } });
  procs[2].say({ event: 'result', result: { status: 'SUCCESS', response: 'The audit is finished.\n<!-- GOAL_ACHIEVED -->' } });
  await poll(async () => (await getLead(url, id))?.status === 'ready');
  assert.equal((await call(url, `/api/leads/${id}/goal`)).goal?.status, 'achieved');
});
