import assert from 'node:assert/strict';
import { spawn as spawnChild } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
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
const chatMessages = (lead) => (lead?.messages || []).slice(1); // Skip spawn greeting card at index 0.

async function hubWith(t, spawn, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-steer-order-'));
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
    // A final Knowledge write can arrive during traversal. Async retries rescan the directory.
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const { url } = await hub.listen();
  return { url, dir };
}

function attachFakeCodex(proc, { threadId = 'codex-thr-1', turnId = 'codex-turn-1', onSteer } = {}) {
  proc.threadId = threadId;
  proc.turnId = turnId;
  proc.steers = [];
  proc.on('line', (msg) => {
    if (msg.method === 'initialize') {
      proc.say({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'fake-codex' } });
    } else if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
      proc.say({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: threadId } } });
    } else if (msg.method === 'turn/start') {
      proc.turnStarted = msg;
      proc.say({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } });
      proc.say({ jsonrpc: '2.0', method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress', items: [] } } });
    } else if (msg.method === 'turn/steer') {
      proc.steers.push(msg);
      if (onSteer) onSteer(msg, proc);
      else proc.say({ jsonrpc: '2.0', id: msg.id, result: { turnId } });
    }
  });
}

const stripAnsi = (s) => String(s || '').replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g, '');

function runNodeAsync(args, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const child = spawnChild(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`Timed out after ${timeoutMs}ms: ${stderr}`));
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', (c) => { stdout += String(c); });
    child.stderr.on('data', (c) => { stderr += String(c); });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ status: code, stdout, stderr }); });
  });
}

test('Codex native steer inserts user message at the bottom below agent output and continues below without duplicating pre-steer text', async (t) => {
  const procs = [];
  const { url } = await hubWith(t, () => {
    const p = fakeProcess();
    attachFakeCodex(p);
    procs.push(p);
    return p;
  });

  const id = (await call(url, '/api/leads', { name: 'Codex steer order', provider: 'codex', mode: 'ACT', workspace }, 201)).lead.id;
  const first = await call(url, `/api/leads/${id}/message`, { text: 'Inspect the repository', mode: 'ACT' });
  await poll(() => procs[0]?.turnStarted);

  // Pre-steer agent commentary + tool call.
  procs[0].say({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'msg_1', delta: 'Scanning repo files...' } });
  procs[0].say({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'msg_1', type: 'agentMessage', phase: 'commentary', text: 'Scanning repo files...' } } });
  procs[0].say({ jsonrpc: '2.0', method: 'item/started', params: { item: { id: 'cmd_1', type: 'commandExecution', command: 'ls -la' } } });
  procs[0].say({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'cmd_1', type: 'commandExecution', status: 'completed', aggregatedOutput: 'auth.js' } } });

  await poll(async () => {
    const l = await getLead(url, id);
    return l.messages.at(-1)?.text === 'Scanning repo files...' && l.messages.at(-1)?.toolEvents?.length === 1;
  });

  // Send native steer while busy.
  const receipt = await call(url, `/api/leads/${id}/message`, {
    busyAction: 'steer',
    text: 'Focus only on auth.js',
    requestId: 'codex-steer-bottom-1',
    expectedReplyId: first.assistantMsg.id,
  });
  assert.equal(receipt.delivery, 'steered');
  assert.ok(receipt.assistantMsg?.id && receipt.assistantMsg.id !== first.assistantMsg.id, 'split creates a new continuation assistant message');

  // Verify live transcript order BEFORE the turn completes: [U1, A1 (frozen), U2 (steered), A2 (streaming)].
  const mid = await getLead(url, id);
  const midSummary = chatMessages(mid).map((m) => ({
    role: m.role,
    text: m.text,
    streaming: Boolean(m.streaming),
    steering: m.steering || null,
    turnStatus: m.turnStatus || null,
  }));
  assert.deepEqual(midSummary, [
    { role: 'user', text: 'Inspect the repository', streaming: false, steering: null, turnStatus: null },
    { role: 'assistant', text: 'Scanning repo files...', streaming: false, steering: null, turnStatus: 'steered' },
    { role: 'user', text: 'Focus only on auth.js', streaming: false, steering: 'steered', turnStatus: null },
    { role: 'assistant', text: '', streaming: true, steering: null, turnStatus: null },
  ]);

  // Post-steer agent tool + final answer.
  procs[0].say({ jsonrpc: '2.0', method: 'item/started', params: { item: { id: 'cmd_2', type: 'commandExecution', command: 'cat auth.js' } } });
  procs[0].say({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'cmd_2', type: 'commandExecution', status: 'completed', aggregatedOutput: 'export const ok = true;' } } });
  procs[0].say({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'msg_2', delta: 'Checked auth.js and verified exports.' } });
  procs[0].say({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'msg_2', type: 'agentMessage', phase: 'final_answer', text: 'Checked auth.js and verified exports.' } } });
  procs[0].say({
    jsonrpc: '2.0',
    method: 'turn/completed',
    params: {
      threadId: 'codex-thr-1',
      turn: {
        id: 'codex-turn-1',
        status: 'completed',
        items: [
          { id: 'msg_1', type: 'agentMessage', phase: 'final_answer', text: 'Scanning repo files...' },
          { id: 'msg_2', type: 'agentMessage', phase: 'final_answer', text: 'Checked auth.js and verified exports.' },
        ],
      },
    },
  });

  const done = await poll(async () => {
    const l = await getLead(url, id);
    return l.status === 'ready' && l;
  });

  const msgs = chatMessages(done);
  assert.deepEqual(
    msgs.map((m) => [m.role, m.text, m.steering || null]),
    [
      ['user', 'Inspect the repository', null],
      ['assistant', 'Scanning repo files...', null],
      ['user', 'Focus only on auth.js', 'steered'],
      ['assistant', 'Checked auth.js and verified exports.', null],
    ],
  );
  assert.equal(msgs[1].toolEvents.length, 1);
  assert.equal(msgs[1].toolEvents[0].status, 'done');
  assert.equal(msgs[3].toolEvents.length, 1);
  assert.equal(msgs[3].toolEvents[0].status, 'done');
  assert.ok(msgs[3].contract, 'concluding continuation message carries the contract receipt');
  assert.equal(msgs[1].contract, undefined, 'pre-steer segment has no premature contract receipt');

  // Verify TUI snapshot renders messages in exact top-to-bottom order.
  const snap = await runNodeAsync(
    [path.join(workspace, 'tui/teharness-tui.mjs'), '--url', url, '--snapshot-ansi', '--cols', '120', '--rows', '44'],
    15_000,
  );
  assert.equal(snap.status, 0, snap.stderr);
  const plain = stripAnsi(snap.stdout);
  const posInit = plain.indexOf('Inspect the repository');
  const posPre = plain.indexOf('Scanning repo files...');
  const posSteer = plain.indexOf('Focus only on auth.js');
  const posPost = plain.indexOf('Checked auth.js and verified exports.');
  assert.ok(posInit >= 0 && posPre > posInit && posSteer > posPre && posPost > posSteer,
    `Expected TUI order init < pre < steer < post, got ${JSON.stringify({ posInit, posPre, posSteer, posPost })}`);
});

test('Codex mid-item split, in-flight tool completion on pre-steer segment, and consecutive second steer preserve exact order', async (t) => {
  const procs = [];
  const { url } = await hubWith(t, () => {
    const p = fakeProcess();
    attachFakeCodex(p);
    procs.push(p);
    return p;
  });

  const id = (await call(url, '/api/leads', { name: 'Codex multi-steer', provider: 'codex', mode: 'ACT', workspace }, 201)).lead.id;
  const first = await call(url, `/api/leads/${id}/message`, { text: 'Start task A', mode: 'ACT' });
  await poll(() => procs[0]?.turnStarted);

  // Mid-stream delta + still-running tool call.
  procs[0].say({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'msg_1', delta: 'Part A working' } });
  procs[0].say({ jsonrpc: '2.0', method: 'item/started', params: { item: { id: 'cmd_inflight', type: 'commandExecution', command: 'sleep 1' } } });
  await poll(async () => (await getLead(url, id)).messages.at(-1)?.toolEvents?.length === 1);

  // First steer.
  const r1 = await call(url, `/api/leads/${id}/message`, {
    busyAction: 'steer',
    text: 'Pivot to B',
    requestId: 'multi-1',
    expectedReplyId: first.assistantMsg.id,
  });
  assert.equal(r1.delivery, 'steered');

  // Pre-steer tool completes and pre-steer item/completed arrives with identical text (must NOT duplicate into A2).
  procs[0].say({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'cmd_inflight', type: 'commandExecution', status: 'completed', aggregatedOutput: 'ok' } } });
  procs[0].say({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'msg_1', type: 'agentMessage', phase: 'commentary', text: 'Part A working' } } });
  // Post-steer message B.
  procs[0].say({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'msg_2', delta: 'Working on B...' } });

  await poll(async () => {
    const l = await getLead(url, id);
    const msgs = chatMessages(l);
    return msgs[1]?.toolEvents?.[0]?.status === 'done' && msgs.at(-1)?.text === 'Working on B...';
  });

  // Second steer (deliberately using original first.assistantMsg.id to prove split-turn reply matching prevents race-queueing).
  const r2 = await call(url, `/api/leads/${id}/message`, {
    busyAction: 'steer',
    text: 'Actually do C',
    requestId: 'multi-2',
    expectedReplyId: first.assistantMsg.id,
  });
  assert.equal(r2.delivery, 'steered');

  procs[0].say({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'msg_3', delta: 'Finished C.' } });
  procs[0].say({
    jsonrpc: '2.0',
    method: 'turn/completed',
    params: {
      threadId: 'codex-thr-1',
      turn: {
        id: 'codex-turn-1',
        status: 'completed',
        items: [
          { id: 'msg_1', type: 'agentMessage', phase: 'commentary', text: 'Part A working' },
          { id: 'msg_2', type: 'agentMessage', phase: 'commentary', text: 'Working on B...' },
          { id: 'msg_3', type: 'agentMessage', phase: 'final_answer', text: 'Finished C.' },
        ],
      },
    },
  });

  const done = await poll(async () => {
    const l = await getLead(url, id);
    return l.status === 'ready' && l;
  });

  const msgs = chatMessages(done);
  assert.deepEqual(
    msgs.map((m) => [m.role, m.text, m.steering || null]),
    [
      ['user', 'Start task A', null],
      ['assistant', 'Part A working', null],
      ['user', 'Pivot to B', 'steered'],
      ['assistant', 'Working on B...', null],
      ['user', 'Actually do C', 'steered'],
      ['assistant', 'Finished C.', null],
    ],
  );
  assert.equal(msgs[1].toolEvents[0].status, 'done');
});

test('Codex steer after thinking-only splits cleanly and strips leading separator newlines in continuation thinking', async (t) => {
  const procs = [];
  const { url } = await hubWith(t, () => {
    const p = fakeProcess();
    attachFakeCodex(p);
    procs.push(p);
    return p;
  });

  const id = (await call(url, '/api/leads', { name: 'Codex thinking steer', provider: 'codex', mode: 'ACT', workspace }, 201)).lead.id;
  await call(url, `/api/leads/${id}/message`, { text: 'Deep question', mode: 'ACT' });
  await poll(() => procs[0]?.turnStarted);

  procs[0].say({ jsonrpc: '2.0', method: 'item/reasoning/summaryTextDelta', params: { itemId: 'r_1', delta: 'Analyzing architecture' } });
  await poll(async () => (await getLead(url, id)).messages.at(-1)?.thinking === 'Analyzing architecture');

  const receipt = await call(url, `/api/leads/${id}/message`, {
    busyAction: 'steer',
    text: 'Keep it brief',
    requestId: 'think-steer-1',
  });
  assert.equal(receipt.delivery, 'steered');

  const mid = chatMessages(await getLead(url, id));
  assert.equal(mid.length, 4);
  assert.equal(mid[1].turnStatus, 'steered');
  assert.equal(mid[1].statusLine, 'Steered — continuing below');
  assert.equal(mid[2].text, 'Keep it brief');
  assert.equal(mid[3].streaming, true);

  // Subsequent reasoning summary part adds '\n\n' from driver; continuation thinking must not start with blank lines.
  procs[0].say({ jsonrpc: '2.0', method: 'item/reasoning/summaryPartAdded', params: { itemId: 'r_2' } });
  procs[0].say({ jsonrpc: '2.0', method: 'item/reasoning/summaryTextDelta', params: { itemId: 'r_2', delta: 'Short answer' } });
  procs[0].say({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'm_2', delta: '42' } });
  procs[0].say({
    jsonrpc: '2.0',
    method: 'turn/completed',
    params: { threadId: 'codex-thr-1', turn: { id: 'codex-turn-1', status: 'completed', items: [{ id: 'm_2', type: 'agentMessage', phase: 'final_answer', text: '42' }] } },
  });

  const done = await poll(async () => {
    const l = await getLead(url, id);
    return l.status === 'ready' && l;
  });
  const msgs = chatMessages(done);
  assert.equal(msgs[1].thinking, 'Analyzing architecture');
  assert.equal(msgs[3].thinking, 'Short answer');
  assert.equal(msgs[3].text, '42');
});

test('Codex rejected steer (-32602 turn ended) cleanly merges split back and submits steer as next turn below', async (t) => {
  const procs = [];
  const { url } = await hubWith(t, () => {
    const p = fakeProcess();
    attachFakeCodex(p, {
      turnId: `turn-${procs.length + 1}`,
      onSteer(msg, proc) {
        // Codex rejects turn/steer (-32602) right as the active turn emits its final text and completes.
        proc.say({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'No matching active turn' } });
        setTimeout(() => {
          proc.say({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'm_end', delta: 'Finished turn 1.' } });
          proc.say({
            jsonrpc: '2.0',
            method: 'turn/completed',
            params: {
              threadId: proc.threadId,
              turn: {
                id: proc.turnId,
                status: 'completed',
                items: [
                  { id: 'm_1', type: 'agentMessage', phase: 'commentary', text: 'Pre-steer output' },
                  { id: 'm_end', type: 'agentMessage', phase: 'final_answer', text: 'Finished turn 1.' },
                ],
              },
            },
          });
        }, 20);
      },
    });
    procs.push(p);
    return p;
  });

  const id = (await call(url, '/api/leads', { name: 'Codex reject merge', provider: 'codex', mode: 'ACT', workspace }, 201)).lead.id;
  await call(url, `/api/leads/${id}/message`, { text: 'Turn 1', mode: 'ACT' });
  await poll(() => procs[0]?.turnStarted);
  procs[0].say({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'm_1', delta: 'Pre-steer output' } });
  await poll(async () => (await getLead(url, id)).messages.at(-1)?.text === 'Pre-steer output');

  const res = await call(url, `/api/leads/${id}/message`, {
    busyAction: 'steer',
    text: 'Turn 2 follow-up',
    requestId: 'reject-merge-1',
  }, [200, 202]);
  assert.equal(res.queued, true);

  await poll(() => procs[1]?.turnStarted);
  procs[1].say({
    jsonrpc: '2.0',
    method: 'turn/completed',
    params: {
      threadId: procs[1].threadId,
      turn: {
        id: procs[1].turnId,
        status: 'completed',
        items: [{ id: 'm_2', type: 'agentMessage', phase: 'final_answer', text: 'Turn 2 answer.' }],
      },
    },
  });

  const done = await poll(async () => {
    const l = await getLead(url, id);
    return l.status === 'ready' && chatMessages(l).length >= 4 && l;
  });
  const msgs = chatMessages(done);
  assert.deepEqual(
    msgs.map((m) => m.role),
    ['user', 'assistant', 'user', 'assistant'],
  );
  assert.equal(msgs[0].text, 'Turn 1');
  assert.equal(msgs[1].text, 'Finished turn 1.');
  assert.equal(msgs[2].text, 'Turn 2 follow-up');
  assert.equal(msgs[3].text, 'Turn 2 answer.');
});

test('Claude native steer (post-last-tool follow-up) inserts steer at bottom and continues below without duplicating pre-steer text', async (t) => {
  let proc;
  const { url } = await hubWith(t, () => {
    proc = fakeProcess();
    return proc;
  });

  const id = (await call(url, '/api/leads', { name: 'Claude steer order', provider: 'claude', mode: 'ACT', workspace }, 201)).lead.id;
  await call(url, `/api/leads/${id}/message`, { text: 'Write a story', mode: 'ACT' });
  await poll(() => proc?.lines.length);

  proc.say({ type: 'system', subtype: 'init', session_id: 'claude-s1' });
  proc.say({ type: 'assistant', message: { content: [{ type: 'text', text: 'Once upon a time.' }] } });
  await poll(async () => (await getLead(url, id)).messages.at(-1)?.text === 'Once upon a time.');

  const receipt = await call(url, `/api/leads/${id}/message`, {
    busyAction: 'steer',
    text: 'Add ending: FIN',
    requestId: 'claude-bottom-1',
  });
  assert.equal(receipt.delivery, 'steered');

  // Claude finishes first sub-turn and answers steer in follow-up sub-turn (claudeFollowUp path).
  proc.say({ type: 'result', subtype: 'success', result: 'Once upon a time.' });
  proc.say({ type: 'system', subtype: 'init', session_id: 'claude-s1' });
  proc.say({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Add ending: FIN' }] }, session_id: 'claude-s1', parent_tool_use_id: null, uuid: 'u' });
  proc.say({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'FIN' } } });
  proc.say({ type: 'result', subtype: 'success', result: 'FIN' });

  const done = await poll(async () => {
    const l = await getLead(url, id);
    return l.status === 'ready' && l;
  });
  assert.deepEqual(
    chatMessages(done).map((m) => [m.role, m.text, m.steering || null]),
    [
      ['user', 'Write a story', null],
      ['assistant', 'Once upon a time.', null],
      ['user', 'Add ending: FIN', 'steered'],
      ['assistant', 'FIN', null],
    ],
  );
});

test('Grok ACP _x.ai/interject native steer inserts steer at bottom and continues below', async (t) => {
  let proc;
  const { url } = await hubWith(t, () => {
    proc = fakeProcess();
    proc.on('line', (msg) => {
      if (msg.method === 'initialize') proc.say({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      else if (msg.method === 'session/new') proc.say({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'g-s1' } });
      else if (msg.method === 'session/prompt') proc.prompt = msg;
      else if (msg.method === '_x.ai/interject') proc.say({ jsonrpc: '2.0', id: msg.id, result: { result: { status: 'queued' } } });
    });
    return proc;
  });

  const id = (await call(url, '/api/leads', { name: 'Grok steer order', provider: 'grok', mode: 'ACT', workspace }, 201)).lead.id;
  await call(url, `/api/leads/${id}/message`, { text: 'Analyze logs', mode: 'ACT' });
  await poll(() => proc?.prompt);

  proc.say({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'g-s1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Reading access.log...' } } } });
  await poll(async () => (await getLead(url, id)).messages.at(-1)?.text === 'Reading access.log...');

  const receipt = await call(url, `/api/leads/${id}/message`, {
    busyAction: 'steer',
    text: 'Only check 500 errors',
    requestId: 'grok-bottom-1',
  });
  assert.equal(receipt.delivery, 'steered');

  proc.say({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'g-s1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Found 2 HTTP 500 entries.' } } } });
  proc.say({ jsonrpc: '2.0', id: proc.prompt.id, result: { stopReason: 'end_turn' } });

  const done = await poll(async () => {
    const l = await getLead(url, id);
    return l.status === 'ready' && l;
  });
  assert.deepEqual(
    chatMessages(done).map((m) => [m.role, m.text, m.steering || null]),
    [
      ['user', 'Analyze logs', null],
      ['assistant', 'Reading access.log...', null],
      ['user', 'Only check 500 errors', 'steered'],
      ['assistant', 'Found 2 HTTP 500 entries.', null],
    ],
  );
});

test('Codex pre-steer final_answer + post-steer final_answer and empty turn/completed items never duplicate pre-steer text', async (t) => {
  const procs = [];
  const { url } = await hubWith(t, () => {
    const p = fakeProcess();
    attachFakeCodex(p);
    procs.push(p);
    return p;
  });

  const id = (await call(url, '/api/leads', { name: 'Codex final-answer steer', provider: 'codex', mode: 'ACT', workspace }, 201)).lead.id;
  await call(url, `/api/leads/${id}/message`, { text: 'Summarize changes', mode: 'ACT' });
  await poll(() => procs[0]?.turnStarted);

  // Pre-steer final_answer item (triggers authoritative replaceAll in engine-drivers).
  procs[0].say({ jsonrpc: '2.0', method: 'item/started', params: { item: { id: 'fa_1', type: 'agentMessage', phase: 'final_answer', text: '' } } });
  procs[0].say({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'fa_1', delta: 'First final draft.' } });
  procs[0].say({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'fa_1', type: 'agentMessage', phase: 'final_answer', text: 'First final draft.' } } });
  await poll(async () => (await getLead(url, id)).messages.at(-1)?.text === 'First final draft.');

  const receipt = await call(url, `/api/leads/${id}/message`, {
    busyAction: 'steer',
    text: 'Add one-line takeaway',
    requestId: 'codex-fa-steer-1',
  });
  assert.equal(receipt.delivery, 'steered');

  // Post-steer final_answer item: driver emits authoritative codexAnswerText(all items) + codexAnswerItems.
  procs[0].say({ jsonrpc: '2.0', method: 'item/started', params: { item: { id: 'fa_2', type: 'agentMessage', phase: 'final_answer', text: '' } } });
  procs[0].say({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'fa_2', delta: 'Takeaway: all green.' } });
  procs[0].say({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'fa_2', type: 'agentMessage', phase: 'final_answer', text: 'Takeaway: all green.' } } });
  await poll(async () => (await getLead(url, id)).messages.at(-1)?.text === 'Takeaway: all green.');

  // Real Codex app-server often emits empty turn.items on turn/completed.
  procs[0].say({
    jsonrpc: '2.0',
    method: 'turn/completed',
    params: { threadId: 'codex-thr-1', turn: { id: 'codex-turn-1', status: 'completed', items: [] } },
  });

  const done = await poll(async () => {
    const l = await getLead(url, id);
    return l.status === 'ready' && l;
  });
  assert.deepEqual(
    chatMessages(done).map((m) => [m.role, m.text, m.steering || null]),
    [
      ['user', 'Summarize changes', null],
      ['assistant', 'First final draft.', null],
      ['user', 'Add one-line takeaway', 'steered'],
      ['assistant', 'Takeaway: all green.', null],
    ],
  );
});

test('Claude mid-turn steer between text_delta and assistant block echo does not duplicate pre-steer text', async (t) => {
  let proc;
  const { url } = await hubWith(t, () => {
    proc = fakeProcess();
    return proc;
  });

  const id = (await call(url, '/api/leads', { name: 'Claude mid-turn echo', provider: 'claude', mode: 'ACT', workspace }, 201)).lead.id;
  await call(url, `/api/leads/${id}/message`, { text: 'Inspect files', mode: 'ACT' });
  await poll(() => proc?.lines.length);

  proc.say({ type: 'system', subtype: 'init', session_id: 'claude-s2' });
  proc.say({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Let me check files.' } } });
  await poll(async () => (await getLead(url, id)).messages.at(-1)?.text === 'Let me check files.');

  const receipt = await call(url, `/api/leads/${id}/message`, {
    busyAction: 'steer',
    text: 'Check auth.js only',
    requestId: 'claude-mid-echo-1',
  });
  assert.equal(receipt.delivery, 'steered');

  // Claude finishes the pre-steer assistant message block (echoing the exact text) + tool_use right after steer.
  proc.say({ type: 'assistant', message: { content: [{ type: 'text', text: 'Let me check files.' }, { type: 'tool_use', id: 'tu_1', name: 'Read', input: { path: 'auth.js' } }] } });
  proc.say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }] } });
  proc.say({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Check auth.js only' }] }, session_id: 'claude-s2', parent_tool_use_id: null, uuid: 'u1' });
  proc.say({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Checked auth.js only.' } } });
  proc.say({ type: 'assistant', message: { content: [{ type: 'text', text: 'Checked auth.js only.' }] } });
  proc.say({ type: 'result', subtype: 'success', result: 'Checked auth.js only.' });

  const done = await poll(async () => {
    const l = await getLead(url, id);
    return l.status === 'ready' && l;
  });
  assert.deepEqual(
    chatMessages(done).map((m) => [m.role, m.text, m.steering || null]),
    [
      ['user', 'Inspect files', null],
      ['assistant', 'Let me check files.', null],
      ['user', 'Check auth.js only', 'steered'],
      ['assistant', 'Checked auth.js only.', null],
    ],
  );
});

test('Claude consecutive steers mid-followUp strip all committed prefixes cleanly without duplication or loss', async (t) => {
  let proc;
  const { url } = await hubWith(t, () => {
    proc = fakeProcess();
    return proc;
  });

  const id = (await call(url, '/api/leads', { name: 'Claude multi-followup', provider: 'claude', mode: 'ACT', workspace }, 201)).lead.id;
  await call(url, `/api/leads/${id}/message`, { text: 'Start story', mode: 'ACT' });
  await poll(() => proc?.lines.length);

  proc.say({ type: 'system', subtype: 'init', session_id: 'claude-s3' });
  proc.say({ type: 'assistant', message: { content: [{ type: 'text', text: 'Chapter 1.' }] } });
  await poll(async () => (await getLead(url, id)).messages.at(-1)?.text === 'Chapter 1.');

  // First steer -> enters followUp 1.
  const r1 = await call(url, `/api/leads/${id}/message`, { busyAction: 'steer', text: 'Write chapter 2', requestId: 'claude-mf-1' });
  assert.equal(r1.delivery, 'steered');

  proc.say({ type: 'result', subtype: 'success', result: 'Chapter 1.' });
  proc.say({ type: 'system', subtype: 'init', session_id: 'claude-s3' });
  proc.say({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Write chapter 2' }] }, session_id: 'claude-s3', parent_tool_use_id: null, uuid: 'u1' });
  proc.say({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Chapter 2.' } } });
  await poll(async () => (await getLead(url, id)).messages.at(-1)?.text === 'Chapter 2.');

  // Second steer WHILE followUp 1 is still streaming!
  const r2 = await call(url, `/api/leads/${id}/message`, { busyAction: 'steer', text: 'Finish with epilogue', requestId: 'claude-mf-2' });
  assert.equal(r2.delivery, 'steered');

  // FollowUp 1 finishes emitting a trailing delta and ends; followUp 2 answers steer 2.
  proc.say({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: ' Tail.' } } });
  proc.say({ type: 'result', subtype: 'success', result: 'Chapter 2. Tail.' });
  proc.say({ type: 'system', subtype: 'init', session_id: 'claude-s3' });
  proc.say({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Finish with epilogue' }] }, session_id: 'claude-s3', parent_tool_use_id: null, uuid: 'u2' });
  proc.say({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Epilogue.' } } });
  proc.say({ type: 'result', subtype: 'success', result: 'Epilogue.' });

  const done = await poll(async () => {
    const l = await getLead(url, id);
    return l.status === 'ready' && l;
  });
  assert.deepEqual(
    chatMessages(done).map((m) => [m.role, m.text, m.steering || null]),
    [
      ['user', 'Start story', null],
      ['assistant', 'Chapter 1.', null],
      ['user', 'Write chapter 2', 'steered'],
      ['assistant', 'Chapter 2.', null],
      ['user', 'Finish with epilogue', 'steered'],
      ['assistant', 'Tail.\n\nEpilogue.', null],
    ],
  );
});

test('Antigravity/Gemini force-steer parity preserves bottom-inserted user steer and continuation below', async (t) => {
  const procs = [];
  const { url } = await hubWith(t, () => {
    const p = fakeProcess();
    procs.push(p);
    return p;
  });

  const id = (await call(url, '/api/leads', { name: 'Gemini parity', provider: 'antigravity', mode: 'ACT', workspace }, 201)).lead.id;
  await call(url, `/api/leads/${id}/message`, { text: 'Initial Gemini task', mode: 'ACT' });
  await poll(() => procs[0]?.lines.length);
  procs[0].say({ event: 'init', conversation_id: 'agy-p1', init: { model: 'gemini-4-neon' } });
  procs[0].say({ event: 'step_update', step_update: { conversation_id: 'agy-p1', step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Gemini progress so far.' } });
  await poll(async () => (await getLead(url, id)).messages.at(-1)?.text === 'Gemini progress so far.');

  const receipt = await call(url, `/api/leads/${id}/message`, {
    busyAction: 'steer',
    text: 'Pivot Gemini task',
    requestId: 'agy-parity-1',
  });
  assert.equal(receipt.delivery, 'steered');
  assert.equal(receipt.forced, true);

  await poll(() => procs[1]?.lines.length);
  procs[1].say({ event: 'init', conversation_id: 'agy-p1', init: { model: 'gemini-4-neon' } });
  procs[1].say({ event: 'result', result: { status: 'SUCCESS', response: 'Gemini pivoted result.' } });

  const done = await poll(async () => {
    const l = await getLead(url, id);
    return l.status === 'ready' && l;
  });
  const msgs = chatMessages(done);
  assert.equal(msgs.length, 4);
  assert.equal(msgs[0].role, 'user');
  assert.equal(msgs[0].text, 'Initial Gemini task');
  assert.equal(msgs[1].role, 'assistant');
  assert.match(msgs[1].text, /Gemini progress so far\./);
  assert.equal(msgs[2].role, 'user');
  assert.equal(msgs[2].text, 'Pivot Gemini task');
  assert.equal(msgs[2].steering, 'steered');
  assert.equal(msgs[3].role, 'assistant');
  assert.equal(msgs[3].text, 'Gemini pivoted result.');
});

test('Web GUI renders steered Codex turn with user steer below pre-steer agent output and continuation below steer', {
  skip: !process.env.PLAYWRIGHT_PATH && 'Set PLAYWRIGHT_PATH to the existing Playwright module',
}, async (t) => {
  const procs = [];
  const { url } = await hubWith(t, () => {
    const p = fakeProcess();
    attachFakeCodex(p);
    procs.push(p);
    return p;
  });

  const id = (await call(url, '/api/leads', { name: 'Browser steer', provider: 'codex', mode: 'ACT', workspace }, 201)).lead.id;
  await call(url, `/api/leads/${id}/message`, { text: 'Initial browser prompt', mode: 'ACT' });
  await poll(() => procs[0]?.turnStarted);
  procs[0].say({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'b_1', delta: 'Pre-steer agent update.' } });
  await poll(async () => (await getLead(url, id)).messages.at(-1)?.text === 'Pre-steer agent update.');

  const { chromium } = createRequire(import.meta.url)(path.resolve(process.env.PLAYWRIGHT_PATH));
  const browser = await chromium.launch({
    executablePath: process.env.TEHARNESS_FEATURE_LOCK_CHROME || undefined,
    args: ['--password-store=basic'],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('#chat-transcript')?.innerText.includes('Pre-steer agent update.'));

    // Submit steer directly from the Web GUI composer.
    await page.fill('#main-input', 'Steer from browser');
    await page.press('#main-input', 'Enter');
    await page.waitForFunction(() => {
      const cards = [...document.querySelectorAll('#chat-transcript .msg-card')];
      return cards.length >= 5 && cards[3]?.innerText.includes('Steer from browser');
    });

    // Stream continuation below the steer message and complete the turn.
    procs[0].say({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'b_2', delta: 'Post-steer continuation reply.' } });
    procs[0].say({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: {
        threadId: 'codex-thr-1',
        turn: {
          id: 'codex-turn-1',
          status: 'completed',
          items: [
            { id: 'b_1', type: 'agentMessage', phase: 'commentary', text: 'Pre-steer agent update.' },
            { id: 'b_2', type: 'agentMessage', phase: 'final_answer', text: 'Post-steer continuation reply.' },
          ],
        },
      },
    });
    await poll(async () => (await getLead(url, id)).status === 'ready');

    const assertDomOrder = async () => {
      await page.waitForFunction(() => document.querySelector('#chat-transcript')?.innerText.includes('Post-steer continuation reply.'));
      const cards = await page.evaluate(() => [...document.querySelectorAll('#chat-transcript .msg-card')].slice(1).map((el) => ({
        isUser: el.classList.contains('is-user'),
        head: el.querySelector('.msg-head')?.innerText || '',
        body: el.querySelector('.msg-body')?.innerText || '',
      })));
      assert.equal(cards.length, 4);
      assert.equal(cards[0].isUser, true);
      assert.match(cards[0].body, /Initial browser prompt/);
      assert.equal(cards[1].isUser, false);
      assert.match(cards[1].body, /Pre-steer agent update\./);
      assert.equal(cards[2].isUser, true);
      assert.match(cards[2].head, /Steered/);
      assert.match(cards[2].body, /Steer from browser/);
      assert.equal(cards[3].isUser, false);
      assert.match(cards[3].body, /Post-steer continuation reply\./);
      assert.doesNotMatch(cards[3].body, /Pre-steer agent update\./);
    };
    await assertDomOrder();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await assertDomOrder();
  } finally {
    await browser.close();
  }
});
