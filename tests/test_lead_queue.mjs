import { localFetch } from './fixture-http.mjs';
import { readHarnessState } from './fixture-state-path.mjs';
import { healthyResources } from './fixture-resources.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test, { after } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createSerializedStore } from '../server/lib/store.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';

const temporaryStates = [];
after(async () => {
  // A reopened hub can still use an earlier hub's directory as its workspace.
  for (const dir of temporaryStates) {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function tempState() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-queue-'));
  temporaryStates.push(dir);
  return dir;
}

// Queue routing ranks the subscriptions discovered by TELogins. Model execution
// is still provided by openHub's fake process.
function installFixtureClis(t, bins) {
  const binDir = tempState();
  const previousPath = process.env.PATH;
  for (const bin of bins) {
    if (process.platform === 'win32') {
      fs.writeFileSync(path.join(binDir, bin + '.cmd'), `@echo off\r\n"${process.execPath}" %*\r\n`);
    } else {
      fs.writeFileSync(path.join(binDir, bin), '#!/bin/sh\necho 1.0.0\n', { mode: 0o755 });
    }
  }
  process.env.PATH = [binDir, previousPath].filter(Boolean).join(path.delimiter);
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  });
}

async function waitFor(read, ready, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  do {
    const value = await read();
    if (ready(value)) return value;
    await delay(15);
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${label}`);
}

async function openHub(t, { stateDir, execMode = 'live-cli', customCommand } = {}) {
  const turns = [];
  let instance;
  let closed = false;
  const close = async () => {
    if (!instance || closed) return;
    closed = true;
    await instance.close();
  };
  t.after(close);
  stateDir ??= tempState();
  instance = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    execMode,
    readResources: healthyResources,
    probeVersionsOnStart: false,
    detectCliOnPath: (bin) => ({ bin, installed: true, location: `/fixture/${bin}` }),
    spawnImpl: (cmd, args, options) => {
      if (customCommand && cmd === process.execPath) {
        assert.equal(args[0], customCommand);
        return spawn(cmd, args, options);
      }
      assert.equal(cmd, 'claude');
      const proc = new EventEmitter();
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.exitCode = null;
      proc.kill = () => {
        if (proc.exitCode === null) {
          proc.exitCode = 0;
          proc.emit('close', 0);
        }
      };
      const say = (value) => proc.stdout.write(`${JSON.stringify(value)}\n`);
      proc.stdin.on('data', (chunk) => {
        const { message } = JSON.parse(chunk.toString());
        turns.push({
          prompt: message.content[0].text,
          proc,
          trace() {
            say({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'Working on the fixture' } } });
            say({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'fixture-tool', name: 'Bash', input: { command: 'check fixture' } }] } });
          },
          finish: (ok = true) => say({ type: 'result', is_error: !ok, result: ok ? 'Fixture answer' : 'Fixture failed' }),
          limit: () => {
            const resetsAt = Math.floor(Date.now() / 1000) + 3600;
            const text = "You've hit your 5-hour limit · resets in 1h";
            say({
              type: 'assistant', error: 'rate_limit', isApiErrorMessage: true, apiErrorStatus: 429,
              quotaLimits: { status: 'rejected', resetsAt, rateLimitType: 'five_hour', overageStatus: 'rejected' },
              message: { model: '<synthetic>', content: [{ type: 'text', text }] },
            });
            say({ type: 'result', is_error: false, result: text });
          },
        });
      });
      return proc;
    },
  });
  const { url } = await instance.listen();
  async function api(route, method = 'GET', body) {
    const response = await localFetch(url + route, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  const state = async () => (await api('/api/state')).body;
  const lead = async (id) => (await state()).leads.find((item) => item.id === id);
  return {
    instance, turns, close, api, state, lead,
    disk: () => readHarnessState(path.dirname(instance.stateFile)),
    create: async (body = {}) => {
      const res = await api('/api/leads', 'POST', {
        name: 'Queue fixture', provider: 'claude', workspace: stateDir, mode: 'READ', ...body,
      });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      return res.body.lead;
    },
    send: (id, text, opts = {}) => api(`/api/leads/${id}/message`, 'POST', { text, ...opts }),
    list: async (id) => (await api(`/api/leads/${id}/queue`)).body.items,
    nextTurn: (index) => waitFor(() => turns[index], Boolean, `provider turn ${index + 1}`),
    ready: (id) => waitFor(() => lead(id), (value) => value.status === 'ready' && value.queue.count === 0, 'idle lead'),
  };
}

function messagesOf(lead, role) {
  return lead.messages.filter((msg) => msg.role === role);
}

function turnReplies(lead) {
  return messagesOf(lead, 'assistant').filter(({ workerId }) => workerId);
}

test('a queued custom command waits for the interrupted process to exit', { skip: process.platform === 'win32' }, async t => {
  const stateDir = tempState();
  const script = path.join(stateDir, 'custom.cjs');
  const hub = await openHub(t, { stateDir, customCommand: script });
  fs.writeFileSync(script, `
    const fs = require('node:fs');
    if (process.argv[2] === 'first command') {
      process.on('SIGTERM', () => setTimeout(() => process.exit(0), 600));
      fs.writeFileSync('first-pid', String(process.pid));
      setInterval(() => {}, 2000);
    } else {
      let alive = true;
      try { process.kill(Number(fs.readFileSync('first-pid')), 0); }
      catch (err) { if (err.code !== 'ESRCH') throw err; alive = false; }
      console.log(alive ? 'overlapping' : 'previous process exited');
    }
  `);
  const registered = await hub.api('/api/telogins', 'POST', { action: 'add_custom_provider',
    id: 'custom-close-test', label: 'Local fixture', kind: 'custom-cli', command: process.execPath,
    argsTemplate: [script, '{prompt}'], enabled: true });
  assert.equal(registered.status, 200);
  const { id } = await hub.create({ provider: 'custom', customProviderId: 'custom-close-test' });
  assert.equal((await hub.send(id, 'first command')).status, 200);
  await waitFor(() => fs.existsSync(path.join(stateDir, 'first-pid')), Boolean, 'first child ready');
  assert.equal((await hub.send(id, 'second command')).status, 202);
  assert.equal((await hub.api('/api/leads/' + id + '/interrupt', 'POST', { reason: 'Stop' })).status, 200);
  const done = await hub.ready(id);
  assert.equal(turnReplies(done)[0].turnStatus, 'interrupted');
  assert.equal(turnReplies(done)[1].text.trim(), 'previous process exited');
});

test('busy message posts persist a bounded summary and dispatch exactly one turn at a time in FIFO order', async (t) => {
  const hub = await openHub(t);
  const { id } = await hub.create();
  assert.deepEqual((await hub.lead(id)).queue, { count: 0, previews: [] });
  assert.equal((await hub.send(id, 'first')).status, 200);
  const first = await hub.nextTurn(0);
  const prompts = Array.from({ length: 5 }, (_, index) => `follow-up ${index + 1} ${'long '.repeat(50)}end`);
  const acknowledged = [];
  for (const [index, prompt] of prompts.entries()) {
    const res = await hub.send(id, prompt, { mode: 'READ' });
    assert.equal(res.status, 202);
    assert.equal(res.body.queued, true);
    assert.equal(res.body.position, index + 1);
    acknowledged.push(res.body.queueId);
  }
  const active = await hub.lead(id);
  assert.equal(active.status, 'working');
  assert.equal(active.queue.count, 5);
  assert.deepEqual(active.queue.previews.map(({ id }) => id), acknowledged.slice(0, 3));
  assert.equal(active.queue.lastId, acknowledged.at(-1));
  assert.ok(active.queue.previews.every(({ preview }) => preview.length === 80 && preview.endsWith('…')));
  assert.equal(JSON.stringify(active).includes(prompts[0]), false);
  assert.deepEqual(messagesOf(active, 'user').map(({ text }) => text), ['first']);
  assert.equal(messagesOf(active, 'assistant').filter(({ streaming }) => streaming).length, 1);
  assert.deepEqual((await hub.list(id)).map(({ text }) => text), prompts);
  assert.deepEqual(hub.disk().leads.find((item) => item.id === id).queue.map(({ id }) => id), acknowledged);
  assert.equal(hub.turns.length, 1);

  first.finish();
  for (const [index, prompt] of prompts.entries()) {
    const turn = await hub.nextTurn(index + 1);
    assert.equal(turn.prompt, prompt);
    assert.equal(hub.turns[index].proc.exitCode, 0);
    assert.equal(hub.turns.length, index + 2);
    turn.finish();
  }
  const done = await hub.ready(id);
  assert.deepEqual(messagesOf(done, 'user').map(({ queueId }) => queueId), [undefined, ...acknowledged]);
  assert.equal(messagesOf(done, 'assistant').filter(({ streaming }) => streaming).length, 0);
  assert.equal(await hub.list(id).then((items) => items.length), 0);
  await hub.close();
});

test('pending items support edit, reorder, deletion and clear, with a failed save rolling back', async (t) => {
  const hub = await openHub(t);
  await hub.create({ name: 'Spare lead' });
  const { id } = await hub.create();
  await hub.send(id, 'active');
  const active = await hub.nextTurn(0);
  const route = `/api/leads/${id}/queue`;
  const save = hub.instance.store.saveSync;
  hub.instance.store.saveSync = () => false;
  assert.equal((await hub.send(id, 'discard failed request')).status, 503);
  assert.deepEqual(await hub.list(id), []);
  hub.instance.store.saveSync = save;
  await hub.send(id, 'remove this');
  await hub.send(id, 'keep this second');
  await hub.send(id, 'edit this');
  const [removed, second, edited] = await hub.list(id);

  assert.equal((await hub.api(`${route}/${edited.id}`, 'PATCH', null)).status, 400);
  assert.equal((await hub.api(`${route}/${edited.id}`, 'PATCH', { position: 4 })).status, 400);
  assert.equal((await hub.api(`${route}/${edited.id}`, 'PATCH', { text: ' ' })).status, 400);
  assert.equal((await hub.api(`${route}/${edited.id}`, 'PATCH', { text: '  edited first ', position: 1 })).status, 200);
  assert.equal((await hub.api(`${route}/${removed.id}`, 'DELETE')).status, 200);
  assert.equal((await hub.api(`${route}/${removed.id}`, 'DELETE')).status, 404);
  assert.equal((await hub.api(`/api/leads/${id}`, 'DELETE')).status, 409);
  assert.equal((await hub.api('/api/settings', 'POST', { resetDemo: true })).status, 409);
  const expected = [{ ...edited, text: 'edited first' }, second];
  assert.deepEqual(await hub.list(id), expected);
  assert.deepEqual(hub.disk().leads.find((item) => item.id === id).queue
    .map(({ id, text, opts, at }) => ({ id, text, opts, at })), expected);

  active.finish();
  const first = await hub.nextTurn(1);
  assert.equal(first.prompt, 'edited first');
  const cleared = await hub.api(`${route}/clear`, 'POST');
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.removed, 1);
  assert.deepEqual(cleared.body.queue, { count: 0, previews: [] });
  assert.equal((await hub.api(`${route}/clear`, 'POST')).body.removed, 0);
  first.finish();
  const done = await hub.ready(id);
  assert.deepEqual(messagesOf(done, 'user').map(({ text }) => text), ['active', 'edited first']);
  assert.equal(hub.turns.length, 2);
  await hub.close();
});

test('broadcast starts ready leads and queues busy leads once each', async (t) => {
  const hub = await openHub(t);
  const { id: busy } = await hub.create({ name: 'Busy' });
  const { id: ready } = await hub.create({ name: 'Ready' });
  await hub.send(busy, 'original');
  const original = await hub.nextTurn(0);
  const save = hub.instance.store.saveSync;
  hub.instance.store.saveSync = () => false;
  const refused = await hub.api('/api/broadcast', 'POST', { leadIds: [busy, ready], text: 'uncommitted batch' });
  hub.instance.store.saveSync = save;
  assert.equal(refused.status, 503);
  assert.deepEqual(await hub.list(busy), []);
  assert.deepEqual(messagesOf(await hub.lead(ready), 'user'), []);
  assert.equal(hub.turns.length, 1);
  const batch = await hub.api('/api/broadcast', 'POST', { leadIds: [busy, ready, busy], text: 'fan out' });
  assert.equal(batch.status, 202);
  assert.deepEqual(batch.body.leadIds, [busy, ready]);
  assert.equal(batch.body.queued, true);
  assert.equal(batch.body.position, 1);
  const [queued] = await hub.list(busy);
  assert.deepEqual(batch.body.queuedItems, [{ leadId: busy, queueId: queued.id, queued: true, position: 1 }]);
  assert.deepEqual(await hub.list(ready), []);
  const readyTurn = await hub.nextTurn(1);
  assert.equal(readyTurn.prompt, 'fan out');
  readyTurn.finish();
  assert.deepEqual(messagesOf(await hub.ready(ready), 'user').map(({ text }) => text), ['fan out']);
  original.finish();
  const busyTurn = await hub.nextTurn(2);
  assert.equal(busyTurn.prompt, 'fan out');
  busyTurn.finish();
  assert.deepEqual(messagesOf(await hub.ready(busy), 'user').map(({ queueId }) => queueId), [undefined, queued.id]);

  const allReady = await hub.api('/api/broadcast', 'POST', { leadIds: [busy, ready], text: 'all ready' });
  assert.equal(allReady.status, 200);
  assert.equal(Object.hasOwn(allReady.body, 'queued'), false);
  (await hub.nextTurn(3)).finish();
  (await hub.nextTurn(4)).finish();
  await hub.ready(busy);
  await hub.ready(ready);
  await hub.close();
});

test('a lost send reply and concurrent retries admit exactly one provider turn', async t => {
  const hub = await openHub(t);
  const { id } = await hub.create();
  const endpoint = `/api/leads/${id}/message`;
  const body = { text: 'retry this message', requestId: 'lost-reply' };
  // Drop the accepted reply at the caller. It has no receipt to use other than its own ID.
  await hub.api(endpoint, 'POST', body);
  const first = await hub.nextTurn(0);
  const retries = await Promise.all([hub.api(endpoint, 'POST', body), hub.api(endpoint, 'POST', body)]);
  assert.equal((await hub.list(id)).length, 0, 'retry admitted additional provider work');
  assert.ok(retries.every(reply => reply.status === 200 && reply.body.replayed));
  assert.equal(retries[0].body.userMsg.id, messagesOf(await hub.lead(id), 'user')[0].id);
  first.finish();
  assert.deepEqual(messagesOf(await hub.ready(id), 'user').map(m => m.text), [body.text]);
  assert.equal(hub.turns.length, 1);
});

test('lost acknowledgements replay the original active message and FIFO tickets across recovery', async (t) => {
  const hub = await openHub(t);
  const { id: busy } = await hub.create({ name: 'Busy' });
  const { id: idle } = await hub.create({ name: 'Idle' });
  const direct = (target, text, requestId) => [`/api/leads/${target}/message`, 'POST', { text, requestId }];
  const active = direct(busy, 'active message', 'active-id');
  const queued = direct(busy, 'queued message', 'queued-id');
  const batch = ['/api/broadcast', 'POST', { text: 'mixed broadcast', leadIds: [busy, idle], requestId: 'batch-id' }];
  const activeAck = await hub.api(...active);
  const queueAck = await hub.api(...queued);
  assert.equal(activeAck.status, 200);
  assert.equal(queueAck.status, 202);

  const save = hub.instance.store.saveSync;
  hub.instance.store.saveSync = () => false;
  try {
    assert.equal((await hub.api(...batch)).status, 503);
    assert.equal((await hub.state()).board.some(item => item.text.includes('mixed broadcast')), false);
    assert.deepEqual((await hub.list(busy)).map(item => item.id), [queueAck.body.queueId]);
    assert.equal(messagesOf(await hub.lead(idle), 'user').length, 0);
    assert.equal(Object.hasOwn(hub.disk().messageReceipts, 'batch-id'), false);
  } finally {
    hub.instance.store.saveSync = save;
  }

  const batchAck = await hub.api(...batch);
  assert.equal(batchAck.status, 202);
  assert.deepEqual(batchAck.body.leadIds, [busy, idle]);
  assert.equal(batchAck.body.queuedItems[0].position, 2);
  const stateDir = tempState();
  fs.writeFileSync(path.join(stateDir, path.basename(hub.instance.stateFile)), JSON.stringify(hub.disk()), { mode: 0o600 });
  await hub.close();

  async function replay(server) {
    const [a, q, b] = await Promise.all([active, queued, batch].map(args => server.api(...args)));
    assert.deepEqual([a.status, q.status, b.status], [200, 202, 202]);
    assert.ok([a, q, b].every(res => res.body.replayed));
    assert.equal(a.body.userMsg.id, activeAck.body.userMsg.id);
    assert.equal(a.body.assistantMsg.id, activeAck.body.assistantMsg.id);
    assert.equal(q.body.queueId, queueAck.body.queueId);
    assert.equal(q.body.position, 1);
    assert.deepEqual(b.body.queuedItems, batchAck.body.queuedItems);
    assert.deepEqual(b.body.leadIds, batchAck.body.leadIds);
    assert.equal(Object.hasOwn(b.body.state, 'messageReceipts'), false);
  }
  const recovered = await openHub(t, { stateDir });
  await replay(recovered);
  assert.equal((await recovered.api(...direct(busy, 'edited text', 'active-id'))).status, 409);
  assert.equal((await recovered.api(...direct(busy, '', 'active-id'))).status, 409);
  assert.equal((await recovered.api('/api/broadcast', 'POST', { ...batch[2], text: ' ' })).status, 409);
  assert.equal((await recovered.api(...direct(idle, 'active message', 'active-id'))).status, 409);
  for (let i = 0; i < 4; i++) (await recovered.nextTurn(i)).finish();
  const settled = await recovered.ready(busy);
  const settledIdle = await recovered.ready(idle);
  const userMessages = messagesOf(settled, 'user');
  assert.deepEqual(userMessages.map(m => m.text), ['active message', 'queued message', 'mixed broadcast']);
  assert.equal(userMessages[0].id, activeAck.body.userMsg.id);
  assert.deepEqual(userMessages.slice(1).map(m => m.queueId), [queueAck.body.queueId, batchAck.body.queuedItems[0].queueId]);
  assert.equal(settled.messages.filter(m => m.resumedFromMessageId === activeAck.body.assistantMsg.id).length, 1);
  assert.deepEqual(messagesOf(settledIdle, 'user').map(m => m.text), ['mixed broadcast']);
  assert.equal((await recovered.state()).board.filter(item => item.tag === 'BROADCAST' && item.text.includes('mixed broadcast')).length, 1);
  await recovered.close();

  const reopened = await openHub(t, { stateDir });
  await replay(reopened);
  assert.equal(reopened.turns.length, 0);
  assert.deepEqual(messagesOf(await reopened.ready(busy), 'user'), userMessages);
  assert.deepEqual(messagesOf(await reopened.ready(idle), 'user'), messagesOf(settledIdle, 'user'));
  await reopened.close();
});

test('retry replays an accepted FIFO ticket after cancellation and removal of its lead', async t => {
  const stateDir = tempState();
  const hub = await openHub(t, { stateDir });
  await hub.create({ name: 'Spare lead' });
  const { id } = await hub.create();
  const endpoint = `/api/leads/${id}`;
  await hub.send(id, 'held active turn');
  const active = await hub.nextTurn(0);
  const body = { text: 'cancelled queued request', requestId: 'cancelled-id' };
  const retry = server => server.api(endpoint + '/message', 'POST', body);
  const original = await retry(hub);
  assert.equal(original.status, 202);
  async function originalTicket(server) {
    const response = await retry(server);
    assert.equal(response.status, 202);
    assert.deepEqual(response.body, { ...original.body, replayed: true });
  }
  await originalTicket(hub);
  assert.equal((await hub.api(endpoint + '/queue/' + original.body.queueId, 'DELETE')).status, 200);
  await originalTicket(hub);
  assert.deepEqual(await hub.list(id), []);
  active.finish();
  assert.deepEqual(messagesOf(await hub.ready(id), 'user').map(m => m.text), ['held active turn']);
  assert.equal((await hub.api(endpoint, 'DELETE')).status, 200);
  await originalTicket(hub);
  assert.equal((await hub.api(endpoint + '/message', 'POST', { ...body, text: 'edited' })).status, 409);
  await hub.close();
  const reopened = await openHub(t, { stateDir });
  await originalTicket(reopened);
  assert.equal((await reopened.api(endpoint + '/message', 'POST', { ...body, requestId: 'new' })).status, 404);
  assert.equal((await reopened.api(endpoint)).status, 404);
  assert.equal(reopened.turns.length, 0);
  await reopened.close();
});

test('a Board receipt survives restart and conflicts with a different note or a chat turn', async t => {
  const stateDir = tempState();
  const hub = await openHub(t, { stateDir });
  const note = { requestId: 'board-retry', text: 'Private release test', kind: 'note' };
  const submit = (server, body = note) => server.api('/api/board', 'POST', body);
  const save = hub.instance.store.saveSync;
  hub.instance.store.saveSync = () => false;
  try {
    assert.equal((await submit(hub)).status, 503);
    assert.equal((await hub.state()).board.some(entry => entry.text === note.text), false);
  } finally {
    hub.instance.store.saveSync = save;
  }
  const first = await submit(hub);
  assert.equal(first.status, 201);
  assert.equal(hub.disk().board[0].id, first.body.entry.id);
  assert.equal(hub.disk().messageReceipts[note.requestId].accepted.entry.id, first.body.entry.id);
  await hub.close();
  const recovered = await openHub(t, { stateDir });
  const again = await submit(recovered);
  assert.equal(again.status, 200);
  assert.ok(again.body.replayed);
  assert.deepEqual(again.body.entry, first.body.entry);
  assert.equal(again.body.state.board.filter(entry => entry.text === note.text).length, 1);
  assert.equal((await submit(recovered, { ...note, kind: 'decision' })).status, 409);
  assert.equal((await submit(recovered, { ...note, text: '' })).status, 409);
  assert.equal((await recovered.send(again.body.state.activeLeadId, note.text, { requestId: note.requestId })).status, 409);
  assert.equal((await submit(recovered, { ...note, requestId: 'fresh-note' })).status, 201);
  assert.equal((await recovered.state()).board.filter(entry => entry.text === note.text).length, 2);
  await recovered.close();
});

test('targeted Stop follows a submitted prompt across queue admission and leaves other turns running', async t => {
  const hub = await openHub(t);
  const { id } = await hub.create();
  const other = await hub.create({ name: 'Other recipient' });
  const stop = (leadId, guard) => hub.api(`/api/leads/${leadId}/interrupt`, 'POST', guard);
  const peer = await hub.send(id, 'Peer turn', { requestId: 'peer-turn' });
  const first = await hub.nextTurn(0);
  const queued = await hub.send(id, 'My earlier send', { requestId: 'pending-send' });
  await hub.send(id, 'Another follow-up', { requestId: 'second-follow-up' });
  assert.equal(queued.status, 202);
  assert.equal((await stop(other.id, { submittedRequestId: 'peer-turn' })).body.stopResult, 'not_accepted');
  assert.equal((await stop(id, { submittedRequestId: 'unaccepted' })).body.stopResult, 'not_accepted');
  assert.equal((await stop(id, { submittedRequestId: 'pending-send' })).body.stopResult, 'removed_from_queue');
  assert.deepEqual((await hub.list(id)).map(item => item.text), ['Another follow-up']);
  assert.equal((await hub.lead(id)).status, 'working');
  first.finish();
  const promoted = await hub.nextTurn(1);
  assert.equal(promoted.prompt, 'Another follow-up');
  assert.equal((await stop(id, { assistantMessageId: peer.body.assistantMsg.id })).body.stopResult, 'already_finished');
  assert.equal((await stop(id, { submittedRequestId: 'pending-send' })).body.stopResult, 'already_finished');
  assert.ok((await stop(id, { submittedRequestId: 'second-follow-up' })).body.interrupted);
  await hub.ready(id);
});

test('a targeted Stop sent to the original recipient stops the active automatically routed turn', async t => {
  installFixtureClis(t, ['claude', 'codex']);
  const hub = await openHub(t);
  await hub.api('/api/settings', 'POST', { autoManageLeads: true });
  assert.equal(hub.instance.teloginsStore.applyMutation({ action: 'reorder', order: ['acc-claude-local'] }).ok, true);
  const target = await hub.create({ provider: 'claude', accountId: 'acc-claude-local' });
  const { id } = await hub.create({ provider: 'codex' });
  const accepted = await hub.send(id, 'hold the routed turn', { allowAutoRoute: true, requestId: 'routed-request' });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.autoRoutedFrom, id);
  assert.equal(accepted.body.leadId, target.id);
  await hub.nextTurn(0);
  const stop = await hub.api(`/api/leads/${id}/interrupt`, 'POST', { submittedRequestId: 'routed-request' });
  assert.equal(stop.body.lead.id, accepted.body.leadId);
  assert.equal(stop.body.interrupted, true);
  assert.equal(stop.body.lead.messages.find(message => message.id === accepted.body.assistantMsg.id).turnStatus, 'interrupted');
});

test('live failure and interrupt each release one follow-up, and late events cannot close it', async (t) => {
  const hub = await openHub(t);
  const { id } = await hub.create();
  await hub.send(id, 'fail');
  const failed = await hub.nextTurn(0);
  await hub.send(id, 'interrupt');
  await hub.send(id, 'after interrupt');
  failed.finish(false);
  const interrupted = await hub.nextTurn(1);
  assert.equal(interrupted.prompt, 'interrupt');
  const realNow = Date.now;
  t.mock.method(Date, 'now', () => realNow() + 901_000);
  interrupted.trace();
  const diagnosis = await hub.api('/api/doctor/diagnose', 'POST');
  assert.equal(diagnosis.status, 200);
  assert.equal(diagnosis.body.doctor.checks.activeRunsCount, 1);
  assert.ok(!diagnosis.body.doctor.checks.stalledLeads.includes(id));
  const working = turnReplies(await hub.lead(id)).at(-1);
  assert.match(working.thinking, /Working on the fixture/);
  assert.ok(working.toolEvents.some((entry) => entry.id === 'fixture-tool' && entry.status === 'running'));
  let stopping = false;
  interrupted.proc.kill = () => { stopping = true; };
  const stopRequest = hub.api(`/api/leads/${id}/interrupt`, 'POST', { reason: 'Fixture stop' });
  await waitFor(() => stopping, Boolean, 'CLI cancellation request');
  assert.equal(hub.turns.length, 2);
  assert.equal((await hub.lead(id)).queue.count, 1);
  interrupted.proc.exitCode = 0;
  interrupted.proc.emit('close', 0);
  const stop = await stopRequest;
  assert.equal(stop.body.interrupted, true);
  const next = await hub.nextTurn(2);
  assert.equal(next.prompt, 'after interrupt');
  interrupted.finish();
  assert.equal((await hub.lead(id)).status, 'working');
  next.finish();
  const lead = await hub.ready(id);
  const replies = turnReplies(lead);
  assert.ok(replies.every(({ streaming }) => !streaming));
  assert.match(replies[0].text, /Fixture failed/);
  assert.match(replies[1].text, /Fixture stop/);
  assert.equal(replies[1].turnStatus, 'interrupted');
  assert.ok(replies[1].toolEvents.some((entry) => entry.id === 'fixture-tool' && entry.status === 'error'));
  assert.ok(replies.every((reply) => (reply.toolEvents || []).every(({ status }) => status !== 'running')));
  assert.match(replies[2].text, /Fixture answer/);
  await hub.close();
});

test('a quota-parked turn holds its pinned follow-up on the same lead without a second CLI launch', async (t) => {
  const hub = await openHub(t);
  for (const vendor of ['codex', 'antigravity', 'grok']) {
    const result = hub.instance.teloginsStore.applyMutation({ action: 'toggle', id: `acc-${vendor}-local`, enabled: false });
    assert.equal(result.ok, true);
  }
  const { id } = await hub.create({ accountId: 'acc-claude-local' });
  await hub.send(id, 'reach quota');
  const active = await hub.nextTurn(0);
  const queued = await hub.send(id, 'follow-up on quota');
  assert.equal(queued.status, 202);
  active.limit();
  const lead = await waitFor(() => hub.lead(id), (value) => value.parkedTurns?.length === 1, 'parked turn');
  assert.equal(hub.turns.length, 1);
  assert.equal(lead.queue.count, 2);
  assert.equal(turnReplies(lead).at(-1).turnStatus, 'waiting-for-reset');
  assert.equal(turnReplies(lead).at(-1).contract.limitReached, true);
  assert.deepEqual((await hub.list(id)).map(({ text }) => text), ['reach quota', 'follow-up on quota']);
  assert.equal((await hub.list(id))[1].id, queued.body.queueId);
  const removed = await hub.api(`/api/leads/${id}/queue/clear`, 'POST');
  assert.equal(removed.body.removed, 2);
  const done = await hub.ready(id);
  assert.equal(turnReplies(done).at(-1).turnStatus, 'interrupted');
  assert.equal(hub.turns.length, 1);
  await hub.close();
});

test('retrying Stop for a quota-parked send preserves its queued sibling and original receipt', async t => {
  const hub = await openHub(t);
  for (const vendor of ['codex', 'antigravity', 'grok']) {
    assert.equal(hub.instance.teloginsStore.applyMutation({ action: 'toggle', id: `acc-${vendor}-local`, enabled: false }).ok, true);
  }
  const { id } = await hub.create({ accountId: 'acc-claude-local' });
  const requestId = 'parked-stop-receipt';
  const first = await hub.send(id, 'message that will wait', { requestId });
  const active = await hub.nextTurn(0);
  const sibling = await hub.send(id, 'sibling that stays');
  active.limit();
  const waiting = await waitFor(() => hub.lead(id), lead => lead.parkedTurns?.length, 'parked receipt');
  const replyId = waiting.parkedTurns[0].replyId;
  assert.equal(replyId, first.body.assistantMsg.id);
  const stop = guard => hub.api(`/api/leads/${id}/interrupt`, 'POST', guard);
  assert.equal((await stop({ assistantMessageId: 'different-reply' })).body.stopResult, 'already_finished');
  const stopped = await stop({ submittedRequestId: requestId, reason: 'Stop this waiting turn' });
  assert.equal(stopped.status, 200);
  assert.equal(stopped.body.interrupted, true);
  assert.equal(stopped.body.lead.messages.find(message => message.id === replyId).turnStatus, 'interrupted');
  assert.deepEqual(stopped.body.lead.queue.previews.map(item => item.id), [sibling.body.queueId]);
  assert.equal((await stop({ assistantMessageId: replyId })).body.stopResult, 'already_finished');
  const replay = await hub.send(id, 'message that will wait', { requestId });
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.assistantMsg.id, replyId);
});

test('the live turn timeout releases and runs the pending follow-up', async (t) => {
  const hub = await openHub(t);
  const { id } = await hub.create();
  assert.equal((await hub.api('/api/settings', 'POST', { turnTimeoutSec: 15 })).status, 200);
  await hub.send(id, 'exceed timeout');
  const first = await hub.nextTurn(0);
  assert.equal((await hub.send(id, 'after timeout')).status, 202);
  const afterTimeout = await waitFor(() => hub.turns[1], Boolean, 'follow-up after timeout', 20000);
  assert.equal(first.proc.exitCode, 0);
  assert.equal(afterTimeout.prompt, 'after timeout');
  afterTimeout.finish();
  const replies = turnReplies(await hub.ready(id));
  assert.match(replies[0].text, /Stopped at the 15-second turn limit/);
  assert.equal(replies[0].turnStatus, 'stopped: turn time limit');
  assert.equal(replies[0].timeLimit.limitSec, 15);
  assert.equal(replies[0].timeLimit.continuations, 0);
  assert.equal(replies[1].text, 'Fixture answer');
  await hub.close();
});

test('restart retries an interrupted queued turn once ahead of pending work', async (t) => {
  const stateDir = tempState();
  const crashStateDir = tempState();
  const hub = await openHub(t, { stateDir });
  const { id } = await hub.create();
  await hub.send(id, 'started');
  const active = await hub.nextTurn(0);
  const admitted = (await hub.send(id, 'admitted before restart')).body;
  const pending = (await hub.send(id, 'still pending')).body;
  active.finish();
  await hub.nextTurn(1);
  const retained = hub.disk();
  const beforeCrash = retained.leads.find((item) => item.id === id);
  assert.deepEqual(beforeCrash.queue.map(({ id }) => id), [pending.queueId]);
  assert.equal(messagesOf(beforeCrash, 'user').at(-1).queueId, admitted.queueId);
  assert.equal(messagesOf(beforeCrash, 'assistant').at(-1).streaming, true);
  const retainedStateFile = path.join(crashStateDir, path.basename(hub.instance.stateFile));
  fs.writeFileSync(retainedStateFile, JSON.stringify(retained), { mode: 0o600 });

  await hub.close();
  const shutDown = hub.disk().leads.find((item) => item.id === id);
  assert.equal(shutDown.pendingTurns, undefined);
  assert.deepEqual(shutDown.queue.map(({ id }) => id), [admitted.queueId, pending.queueId]);
  const recovered = await openHub(t, { stateDir: crashStateDir });
  const resumed = await recovered.nextTurn(0);
  assert.match(resumed.prompt, /Check the current state of the folder first/);
  assert.ok(resumed.prompt.endsWith('admitted before restart'));
  assert.equal(recovered.turns.length, 1);
  resumed.finish();
  const next = await recovered.nextTurn(1);
  assert.equal(next.prompt, 'still pending');
  next.finish();
  const done = await recovered.ready(id);
  assert.deepEqual(messagesOf(done, 'user').map(({ queueId }) => queueId), [undefined, admitted.queueId, pending.queueId]);
  const recoveredReply = turnReplies(done)[1];
  assert.match(recoveredReply.text, /restart/i);
  assert.equal(recoveredReply.turnStatus, 'interrupted-by-restart');
  assert.equal(done.workers.find(({ id }) => id === recoveredReply.workerId).status, 'interrupted');
  assert.equal(turnReplies(done).filter(({ resumedFromMessageId }) => resumedFromMessageId === recoveredReply.id).length, 1);
  assert.equal(recovered.turns.length, 2);
  await recovered.close();

  const reopened = await openHub(t, { stateDir: crashStateDir });
  assert.deepEqual(await reopened.list(id), []);
  assert.deepEqual(messagesOf(await reopened.ready(id), 'user'), messagesOf(done, 'user'));
  assert.equal(reopened.turns.length, 0);
  await reopened.close();
});

test('provisional recovery queues migrate into the same FIFO without duplicating chat', async (t) => {
  const provisioned = await openHub(t);
  const { id } = await provisioned.create();
  await provisioned.close();
  const state = provisioned.disk();
  const lead = state.leads.find((item) => item.id === id);
  const at = new Date().toISOString();
  state.resumeOnRestart = false;
  lead.messages.push(
    { id: 'legacy-user', role: 'user', at, text: 'old pending item' },
    { id: 'legacy-reply', role: 'assistant', at, text: '', turnStatus: 'queued', streaming: false },
  );
  lead.pendingTurns = [{
    id: 'legacy-pending', prompt: 'old pending item', userId: 'legacy-user',
    queuedAssistantId: 'legacy-reply', execMode: 'live-cli', opts: { mode: 'READ' },
  }];
  lead.queue = [{ id: 'q_new', text: 'new pending item', at, opts: { mode: 'READ' } }];
  const dir = tempState();
  fs.writeFileSync(path.join(dir, path.basename(provisioned.instance.stateFile)), JSON.stringify(state), { mode: 0o600 });
  const recovered = await openHub(t, { stateDir: dir });
  const first = await recovered.nextTurn(0);
  assert.equal(first.prompt, 'old pending item');
  assert.equal(recovered.disk().leads.find((item) => item.id === id).pendingTurns, undefined);
  assert.deepEqual((await recovered.list(id)).map(({ id }) => id), ['q_new']);
  first.finish();
  const next = await recovered.nextTurn(1);
  assert.equal(next.prompt, 'new pending item');
  next.finish();
  const finished = await recovered.ready(id);
  assert.deepEqual(messagesOf(finished, 'user').map(({ text }) => text), ['old pending item', 'new pending item']);
  assert.equal(finished.messages.find((item) => item.id === 'legacy-reply').text, 'Fixture answer');
  await recovered.close();
});

test('plain sends keep their FIFO while explicit auto-routing uses the S1 global priority', async (t) => {
  installFixtureClis(t, ['agy', 'codex', 'grok', 'claude']);
  const hub = await openHub(t, { execMode: 'preview' });
  await hub.api('/api/settings', 'POST', { autoManageLeads: true });
  assert.equal(hub.instance.teloginsStore.applyMutation({
    action: 'reorder', order: ['acc-grok-local', 'acc-codex-local', 'acc-antigravity-local'],
  }).ok, true);
  const { id: preferred } = await hub.create({ provider: 'grok', accountId: 'acc-grok-local', workspace: '~/workspace/teharness' });
  const { id: addressed } = await hub.create({ provider: 'antigravity', accountId: 'acc-antigravity-local', workspace: '~/workspace/teharness' });
  const { id: pinned } = await hub.create({ accountId: 'acc-claude-local', workspace: '~/workspace/teharness' });

  // Hold the preview completion timers until both busy-lead checks are done.
  // HTTP latency may exceed the normal 280 ms preview window.
  const completePreviews = [];
  const scheduleTimeout = globalThis.setTimeout;
  const previewTimers = t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    if (ms !== 280) return scheduleTimeout(callback, ms, ...args);
    completePreviews.push(() => callback(...args));
    // The hub still gets a native timer handle it can clear during cleanup.
    const handle = scheduleTimeout(() => {}, 0);
    clearTimeout(handle);
    return handle;
  });

  const first = await hub.send(pinned, 'plain first');
  assert.equal(first.body.leadId, pinned);
  assert.equal(first.body.autoRouted, false);
  const second = await hub.send(pinned, 'plain second');
  assert.equal(second.status, 202);
  assert.equal(second.body.leadId, pinned);
  assert.equal(second.body.autoRouted, false);

  const route = (id, text) => hub.send(id, text, { allowAutoRoute: true });
  const best = await route(pinned, 'use highest priority ready lead even when addressed lead is busy');
  assert.equal(best.body.leadId, preferred);
  assert.equal(best.body.autoRouted, true);
  assert.equal(best.body.autoRoutedFrom, pinned);
  assert.match(best.body.autoRouteReason, /highest-priority healthy lead/);
  const next = await route(addressed, 'skip busy higher priority lead even when addressed lead is usable');
  assert.equal(next.body.leadId, 'lead-dag');
  assert.equal(next.body.autoRoutedFrom, addressed);
  assert.equal(completePreviews.length, 3, 'held completions for pinned, preferred and lead-dag');
  previewTimers.mock.restore();
  for (const complete of completePreviews) complete();

  const matched = messagesOf(await hub.ready('lead-dag'), 'assistant').at(-1);
  assert.equal(matched.autoRouteReason, next.body.autoRouteReason);
  assert.deepEqual(messagesOf(await hub.ready(pinned), 'user').map(({ text }) => text), ['plain first', 'plain second']);

  await hub.ready(preferred);
  const isolated = await hub.create({ accountId: 'acc-claude-local' });
  const global = await route(isolated.id, 'explicitly allow global routing across workspaces');
  assert.equal(global.body.leadId, preferred);
  assert.equal(global.body.autoRoutedFrom, isolated.id);
  await hub.ready(preferred);

  assert.equal((await hub.send('lead-ui', 'direct send to an illustrative busy lead')).body.leadId, 'lead-ui');
  await hub.ready('lead-ui');
  assert.equal((await route(isolated.id, 'the exercised demo lead can now be selected')).body.leadId, 'lead-ui');
  await hub.ready('lead-ui');
  await hub.close();
});

test('a buffered snapshot cannot overwrite a newer synchronous queue commit', async (t) => {
  const store = createSerializedStore({ stateDir: tempState() });
  store.enqueueSave({ queue: ['old'] });
  store.enqueueSave({ queue: ['also old'] });
  assert.equal(store.saveSync({ queue: ['committed'] }), true);
  await store.flush();
  const read = () => JSON.parse(fs.readFileSync(store.stateFile, 'utf8')).queue;
  assert.deepEqual(read(), ['committed']);
  await store.enqueueSave({ queue: ['later'] });
  await store.flush();
  assert.deepEqual(read(), ['later']);
});
