import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { getGitDiffs } from '../server/lib/git-worktree.mjs';
import { createSerializedStore } from '../server/lib/store.mjs';
import { createLocalTeloginsStore } from '../server/lib/telogins-local.mjs';
import { readHarnessState } from './fixture-state-path.mjs';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-message-save-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function post(url, route, payload) {
  return fetch(url + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
}

function recipients(state, text) {
  return state.leads.flatMap(lead => lead.messages.filter(m => m.role === 'user' && m.text === text).map(() => lead.id)).sort();
}

test('an unavailable state file or a failing validator never starts a replacement workspace', t => {
  const dir = tempDir(t);
  const store = createSerializedStore({ stateDir: dir });
  const existing = { history: ['preserved'] };
  const noFallback = () => assert.fail('unexpected replacement state');
  assert.deepEqual(store.load(() => existing).state, existing);
  assert.equal(store.saveSync(existing), true);
  const read = fs.readFileSync;
  const unavailable = Object.assign(new Error('temporary read denial'), { code: 'EACCES' });
  const denial = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === store.stateFile) throw unavailable;
    return read(file, ...args);
  });
  assert.throws(() => store.load(noFallback), unavailable);
  denial.mock.restore();
  assert.deepEqual(store.load(noFallback).state, existing);
  assert.throws(() => store.load(noFallback, () => { throw new Error('validator failed'); }), /validator failed/);
  assert.deepEqual(fs.readdirSync(dir), ['harness-state.json']);
});

test('an optional UTF-8 BOM preserves workspace history and local settings', t => {
  const stateDir = tempDir(t);
  const store = createSerializedStore({ stateDir });
  const history = { history: ['編集\ufeff済み'] };
  fs.writeFileSync(store.stateFile, '\ufeff' + JSON.stringify(history));
  assert.deepEqual(store.load(() => assert.fail('valid workspace was replaced')).state, history);
  assert.deepEqual(fs.readdirSync(stateDir), ['harness-state.json']);
  const file = path.join(stateDir, 'telogins-local.json');
  // The account settings file is private (0600), as TEHarness writes it; a file other users can read is
  // refused (tests/test_telogins_private_file.mjs).
  fs.writeFileSync(file, '\ufeff' + JSON.stringify({ teciApiEnabled: true, apiUrl: 'http://127.0.0.1:0' }), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  const settings = createLocalTeloginsStore({ stateDir });
  assert.equal(settings.isTeciApiEnabled(), true);
  assert.equal(settings.applyMutation({ action: 'set_teci_api', enabled: false }).ok, true);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).teciApiEnabled, false);
});

test('corrupt-state recovery requires a complete private backup of the original bytes', t => {
  const dir = tempDir(t);
  const store = createSerializedStore({ stateDir: dir });
  const original = Buffer.concat([Buffer.from('{"message":"'), Buffer.from([0xff]), Buffer.from('"}')]);
  fs.writeFileSync(store.stateFile, original);
  const failedSync = t.mock.method(fs, 'fsyncSync', () => { throw Object.assign(new Error('backup disk full'), { code: 'ENOSPC' }); });
  assert.throws(() => store.load(() => assert.fail('unexpected replacement state')), { code: 'ENOSPC' });
  failedSync.mock.restore();
  assert.deepEqual(fs.readFileSync(store.stateFile), original);
  assert.deepEqual(fs.readdirSync(dir), ['harness-state.json']);
  const fallback = { history: [] };
  const recovered = store.load(() => fallback);
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.state, fallback);
  assert.deepEqual(fs.readFileSync(recovered.backupPath), original);
  if (process.platform !== 'win32') assert.equal(fs.statSync(recovered.backupPath).mode & 0o777, 0o600);
  assert.equal(store.saveSync(fallback), true);
  assert.deepEqual(store.load(() => assert.fail()).state, fallback);
  assert.deepEqual(fs.readFileSync(recovered.backupPath), original);
  for (const bad of ['{"unfinished":', '[]']) {
    fs.writeFileSync(store.stateFile, bad);
    const result = store.load(() => fallback, value => Array.isArray(value.history));
    assert.equal(result.recovered, true);
    assert.equal(fs.readFileSync(result.backupPath, 'utf8'), bad);
  }
});

test('retrying after lead deletion returns the original admission without recreating a lead', async t => {
  const instance = createHarnessServer({ host: '127.0.0.1', port: 0, stateDir: tempDir(t), execMode: 'preview',
    localLlmUrl: 'http://127.0.0.1:0', teciApiUrl: 'http://127.0.0.1:0' });
  const { url } = await instance.listen();
  try {
    const { lead } = await (await post(url, '/api/leads', { name: 'Ephemeral QA lead', provider: 'claude' })).json();
    const endpoint = '/api/leads/' + lead.id + '/message';
    const intent = { text: 'original before removal', requestId: 'removed-recipient' };
    const first = await (await post(url, endpoint, intent)).json();
    assert.ok(first.userMsg?.id);
    assert.equal((await fetch(url + '/api/leads/' + lead.id, { method: 'DELETE' })).status, 200);
    const retry = await post(url, endpoint, intent);
    assert.equal(retry.status, 200);
    const receipt = await retry.json();
    assert.equal(receipt.replayed, true);
    assert.equal(receipt.leadId, lead.id);
    assert.equal(receipt.userMsg.id, first.userMsg.id);
    assert.equal(receipt.assistantMsg.id, first.assistantMsg.id);
    assert.equal((await post(url, endpoint, { ...intent, text: 'different' })).status, 409);
    assert.equal((await post(url, endpoint, { ...intent, requestId: 'fresh-request' })).status, 404);
    assert.equal((await post(url, endpoint, { text: intent.text })).status, 404);
    const state = await (await fetch(url + '/api/state')).json();
    assert.ok(!state.leads.some(item => item.id === lead.id));
    assert.deepEqual(recipients(state, intent.text), []);
  } finally {
    await instance.close();
  }
});

test('Windows snapshots survive overlapping readers and a newer durable save', { skip: process.platform !== 'win32' }, async t => {
  const store = createSerializedStore({ stateDir: tempDir(t) });
  assert.equal(store.saveSync({ revision: 1 }), true);
  const reader = fs.openSync(store.stateFile, 'r');
  const saved = store.enqueueSave({ revision: 2 });
  setTimeout(() => fs.closeSync(reader), 40);
  await saved;
  const read = () => JSON.parse(fs.readFileSync(store.stateFile, 'utf8')).revision;
  assert.equal(read(), 2);

  const held = fs.openSync(store.stateFile, 'r');
  const earlier = store.enqueueSave({ revision: 3 });
  await new Promise(resolve => setTimeout(resolve, 40));
  fs.closeSync(held);
  assert.equal(store.saveSync({ revision: 4 }), true);
  await earlier;
  assert.equal(read(), 4);
});

test('Settings is durable on acknowledgement and refuses an unwritable change as a whole', async t => {
  const instance = createHarnessServer({ host: '127.0.0.1', port: 0, stateDir: tempDir(t), execMode: 'preview',
    localLlmUrl: 'http://127.0.0.1:0', teciApiUrl: 'http://127.0.0.1:0' });
  const url = (await instance.listen()).url;
  try {
    await instance.store.flush();
    const set = changes => post(url, '/api/settings', changes);
    const state = () => fetch(url + '/api/state').then(r => r.json());
    const file = instance.stateFile, backup = file + '.test-backup';
    assert.equal((await set({ turnTimeoutSec: 670, actPermission: 'ask' })).status, 200);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).turnTimeoutSec, 670);
    assert.equal((await post(url, '/api/telogins', { action: 'set_teci_api', enabled: true, url: 'http://127.0.0.1:0' })).status, 200);
    await instance.store.flush();
    const before = await state();
    const other = before.leads.find(l => l.id !== before.activeLeadId);
    const select = () => fetch(url + '/api/leads/' + other.id + '/select', {
      method: 'POST', headers: { 'x-teharness-selection-id': 'a'.repeat(32) },
    });
    fs.renameSync(file, backup);
    fs.mkdirSync(file);
    try {
      const denied = await set({ turnTimeoutSec: 999, actPermission: 'full', offloadPolicy: 'local-only',
        autoManageLeads: !before.autoManageLeads, activeLeadId: other.id });
      assert.equal(denied.status, 503);
      assert.equal((await select()).status, 503);
      const after = await state();
      assert.equal(after.selectionReceipt, before.selectionReceipt);
      for (const key of ['turnTimeoutSec', 'actPermission', 'autoManageLeads', 'activeLeadId', 'teciApiEnabled', 'board']) {
        assert.deepEqual(after[key], before[key], key);
      }
      assert.equal(after.offloadPolicy.mode, before.offloadPolicy.mode);
      assert.equal(after.leads.find(l => l.id === other.id).unread, other.unread);
    } finally {
      fs.rmdirSync(file);
      fs.renameSync(backup, file);
    }
    assert.equal((await set({ turnTimeoutSec: 999 })).status, 200);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).turnTimeoutSec, 999);
    assert.equal((await select()).status, 200);
    assert.equal((await state()).selectionReceipt, 'a'.repeat(32));
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).activeLeadId, other.id);
  } finally {
    await instance.close();
  }
});

test('a replayed navigation respects independent main and side choices and a restarted hub', async t => {
  const options = { host: '127.0.0.1', port: 0, stateDir: tempDir(t), execMode: 'preview',
    localLlmUrl: 'http://127.0.0.1:0', apiUrl: 'http://127.0.0.1:0', probeVersionsOnStart: false };
  let instance = createHarnessServer(options);
  let { url } = await instance.listen();
  try {
    const snapshot = await fetch(url + '/api/state').then(r => r.json());
    const [first, second, third] = snapshot.leads.map(l => l.id);
    const { instance: epoch, sequence } = snapshot.snapshotVersion;
    const headers = { 'content-type': 'application/json', 'x-teharness-selection-recovery': '1',
      'x-teharness-selection-order': [epoch, sequence, 'a'.repeat(32), 1].join(':') };
    const settings = changes => fetch(url + '/api/settings', { method: 'POST', headers, body: JSON.stringify(changes) }).then(r => r.json());
    // Existing frontends select leads without ordering metadata. This later
    // main selection leaves an unrelated pending side pin valid.
    const peer = await post(url, '/api/leads/' + second + '/select', {});
    assert.equal((await peer.json()).state.activeLeadId, second);
    const pinned = await settings({ sideLeadIds: [third] });
    assert.equal(pinned.state.activeLeadId, second);
    assert.deepEqual(pinned.state.sideLeadIds, [third]);
    const staleSwap = await settings({ activeLeadId: third, sideLeadIds: [first] });
    assert.equal(staleSwap.superseded, true);
    const mixed = await settings({ activeLeadId: first, sideLeadIds: [], turnTimeoutSec: 670 });
    assert.equal(mixed.state.activeLeadId, second);
    assert.deepEqual(mixed.state.sideLeadIds, [third]);
    assert.equal(mixed.state.turnTimeoutSec, 670);
    await instance.close();
    instance = createHarnessServer(options);
    url = (await instance.listen()).url;
    const retired = await settings({ activeLeadId: first, sideLeadIds: [] });
    assert.equal(retired.superseded, true);
    assert.equal(retired.state.activeLeadId, second);
    assert.deepEqual(retired.state.sideLeadIds, [third]);
    assert.equal((await post(url, '/api/settings', { activeLeadId: first, sideLeadIds: [] })).status, 200);
  } finally {
    await instance.close();
  }
});

test('background snapshots cannot replace a later durable admission', async t => {
  const store = createSerializedStore({ stateDir: tempDir(t) });
  const read = () => JSON.parse(fs.readFileSync(store.stateFile, 'utf8'));
  for (let revision = 1; revision <= 6; revision++) {
    store.enqueueSave({ revision: 'old in-flight write' });
    store.enqueueSave({ revision: 'old coalesced write' });
    assert.equal(store.saveSync({ revision }), true);
    await store.flush();
    assert.deepEqual(read(), { revision });
  }
  await store.enqueueSave({ revision: 'after admission' });
  assert.deepEqual(read(), { revision: 'after admission' });
});

test('unwritable storage refuses a board note and the whole send before starting any recipient', async t => {
  const dir = tempDir(t);
  const instance = createHarnessServer({ host: '127.0.0.1', port: 0, stateDir: dir, execMode: 'preview' });
  const url = (await instance.listen()).url;
  try {
    await instance.store.flush();
    const initial = await fetch(url + '/api/state').then(r => r.json());
    const ids = initial.leads.slice(0, 2).map(l => l.id);
    const file = instance.stateFile;
    const backup = file + '.test-backup';
    // A directory at the output path makes atomic replacement fail for root and on Windows.
    fs.renameSync(file, backup);
    fs.mkdirSync(file);
    try {
      const direct = await post(url, '/api/leads/' + ids[0] + '/message', { text: 'refused direct' });
      const group = await post(url, '/api/broadcast', { requestId: 'after-storage-repair', text: 'refused group', leadIds: ids });
      assert.equal(direct.status, 503);
      assert.equal(group.status, 503);
      const note = await post(url, '/api/board', { requestId: 'repaired-board-write', text: 'refused note' });
      assert.equal(note.status, 503);
      assert.equal((await note.json()).error, 'board_note_not_saved');
      const workspace = initial.workspaces[0];
      const workspaceEdit = await fetch(url + '/api/workspaces/' + workspace.id, {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Refused rename' }),
      });
      assert.equal(workspaceEdit.status, 503);
      assert.equal((await workspaceEdit.json()).error, 'workspace_not_saved');
      const state = await fetch(url + '/api/state').then(r => r.json());
      assert.deepEqual(state.workspaces, initial.workspaces);
      assert.equal(state.board.some(b => b.text === 'refused note'), false);
      assert.deepEqual(recipients(state, 'refused direct'), []);
      assert.deepEqual(recipients(state, 'refused group'), []);
      assert.equal(state.board.some(b => b.text.includes('refused group')), false);
      for (const id of ids) {
        const previous = initial.leads.find(l => l.id === id);
        const current = state.leads.find(l => l.id === id);
        assert.deepEqual(current.workers.map(w => w.id), previous.workers.map(w => w.id));
        assert.equal(current.status, previous.status);
      }
    } finally {
      fs.rmdirSync(file);
      fs.renameSync(backup, file);
    }
    const repaired = await post(url, '/api/broadcast', { requestId: 'after-storage-repair', text: 'refused group', leadIds: ids });
    assert.equal(repaired.status, 200);
    assert.equal((await repaired.json()).replayed, undefined);
    const persisted = readHarnessState(dir);
    assert.deepEqual(recipients(persisted, 'refused group'), ids.slice().sort());
    const note = await post(url, '/api/board', { requestId: 'repaired-board-write', text: 'refused note' });
    const accepted = (await note.json()).entry;
    assert.equal(note.status, 201);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).board.filter(b => b.text === 'refused note'), [accepted]);
  } finally {
    await instance.close();
  }
});

async function launch(dir) {
  const cli = fileURLToPath(new URL('../bin/teharness.mjs', import.meta.url));
  const child = spawn(process.execPath, [cli, 'serve', '--port', '0'], {
    // Persistence is under test here, not operator sign-in (tests/test_operator_auth.mjs covers `serve`): the
    // documented transition override keeps these raw fetches working on a new state folder.
    // XDG_STATE_HOME inside the test folder: the hub's per-user registry entry must not land in the real state.
    env: { ...process.env, PATH: path.dirname(process.execPath), TEHARNESS_STATE_DIR: dir,
      XDG_STATE_HOME: path.join(dir, 'xdg-state'),
      TEHARNESS_OPERATOR_AUTH: 'transition',
      TECI_API_URL: 'http://127.0.0.1:0', TECI_LOCAL_URL: 'http://127.0.0.1:0' },
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const exited = once(child, 'exit');
  const timeout = setTimeout(() => child.kill('SIGKILL'), 60000);
  child.stderr.resume();
  try {
    for await (const chunk of child.stdout) {
      output += chunk.toString();
      const match = /TEHarness GUI:\s*(http:\/\/127\.0\.0\.1:\d+)/.exec(output);
      if (match) return { child, exited, url: match[1] };
    }
    throw new Error('preview hub exited before announcing its address');
  } finally {
    clearTimeout(timeout);
  }
}

test('board note creation survives abrupt process exit on its response headers', async t => {
  const dir = tempDir(t);
  const expected = [];
  for (let i = 0; i < 3; i++) {
    const { child, exited, url } = await launch(dir);
    try {
      const existing = await fetch(url + '/api/board').then(r => r.json());
      assert.deepEqual(existing.entries.filter(b => b.author === 'QA').map(b => b.text), expected);
      const text = 'accepted board note ' + i;
      const response = await post(url, '/api/board', { author: 'QA', text });
      child.kill('SIGKILL');
      assert.equal(response.status, 201);
      expected.unshift(text);
    } finally {
      child.kill('SIGKILL');
      await exited;
    }
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'harness-state.json'), 'utf8'));
    assert.deepEqual(saved.board.filter(b => b.author === 'QA').map(b => b.text), expected);
  }
});

test('accepted direct and broadcast IDs deduplicate concurrent retries and survive restart', async t => {
  const dir = tempDir(t);
  const hub = await launch(dir);
  let ids, originalUser, originalReply, broadcastStatus;
  const direct = { requestId: 'test-direct', text: 'retry same direct' };
  const broadcast = { requestId: 'test-broadcast', text: 'retry same broadcast' };
  try {
    const initial = await fetch(hub.url + '/api/state').then(r => r.json());
    ids = initial.leads.slice(0, 2).map(l => l.id);
    const endpoint = '/api/leads/' + ids[0] + '/message';
    const directReplies = await Promise.all([direct, direct].map(body => post(hub.url, endpoint, body).then(r => r.json())));
    assert.deepEqual(directReplies.map(r => Boolean(r.replayed)).sort(), [false, true]);
    originalUser = directReplies[0].userMsg.id;
    originalReply = directReplies[0].assistantMsg.id;
    assert.equal(directReplies[1].userMsg.id, originalUser);
    assert.equal(directReplies[1].assistantMsg.id, originalReply);
    broadcast.leadIds = ids;
    const response = await post(hub.url, '/api/broadcast', broadcast);
    hub.child.kill('SIGKILL');
    broadcastStatus = response.status;
    assert.ok([200, 202].includes(broadcastStatus));
  } finally {
    hub.child.kill('SIGKILL');
    await hub.exited;
  }
  const restarted = await launch(dir);
  try {
    const endpoint = '/api/leads/' + ids[0] + '/message';
    const replay = await post(restarted.url, endpoint, direct).then(r => r.json());
    assert.equal(replay.replayed, true);
    assert.deepEqual([replay.leadId, replay.userMsg.id, replay.assistantMsg.id], [ids[0], originalUser, originalReply]);
    const groupResponse = await post(restarted.url, '/api/broadcast', { ...broadcast, leadIds: [ids[1], ids[0], ids[0]] });
    assert.equal(groupResponse.status, broadcastStatus);
    const group = await groupResponse.json();
    assert.equal(group.replayed, true);
    assert.deepEqual(group.leadIds, ids);
    assert.equal(group.state.board.filter(b => b.text.includes(broadcast.text)).length, 1);
    assert.equal(Object.hasOwn(group.state, 'messageReceipts'), false);
    assert.equal((await post(restarted.url, endpoint, { ...direct, text: 'changed' })).status, 409);
    assert.equal((await post(restarted.url, '/api/broadcast', { ...broadcast, leadIds: [ids[0]] })).status, 409);
    assert.equal((await post(restarted.url, endpoint, { ...direct, requestId: {} })).status, 400);
    const repeat = await post(restarted.url, endpoint, { ...direct, requestId: 'new-send' });
    assert.ok([200, 202].includes(repeat.status));
    let final;
    for (let i = 0; i < 180; i++) {
      final = await fetch(restarted.url + '/api/state').then(r => r.json());
      if (recipients(final, direct.text).length === 2) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.deepEqual(recipients(final, direct.text), [ids[0], ids[0]]);
    assert.deepEqual(recipients(final, broadcast.text), ids.slice().sort());
  } finally {
    restarted.child.kill('SIGKILL');
    await restarted.exited;
  }
});

test('a retry keeps its actual recipient after automatic routing is switched off', async t => {
  const hub = await launch(tempDir(t));
  try {
    const state = await fetch(hub.url + '/api/state').then(r => r.json());
    const requested = state.leads.find(lead => lead.provider === 'antigravity').id;
    const unavailable = await post(hub.url, '/api/telogins', { action: 'toggle', id: 'acc-antigravity-local', enabled: false });
    assert.equal(unavailable.status, 200);
    const path = '/api/leads/' + requested + '/message';
    const body = { requestId: 'managed-retry', text: 'managed retry across route change', allowAutoRoute: true };
    assert.equal((await post(hub.url, '/api/settings', { autoManageLeads: true })).status, 200);
    const first = await post(hub.url, path, body).then(r => r.json());
    assert.notEqual(first.leadId, requested);
    assert.equal((await post(hub.url, '/api/settings', { autoManageLeads: false })).status, 200);
    const retry = await post(hub.url, path, body).then(r => r.json());
    assert.equal(retry.replayed, true);
    assert.equal(retry.leadId, first.leadId);
    const final = await fetch(hub.url + '/api/state').then(r => r.json());
    assert.deepEqual(recipients(final, body.text), [first.leadId]);
  } finally {
    hub.child.kill('SIGKILL');
    await hub.exited;
  }
});

test('broadcasting into a long manual Board preserves its existing history on restart', async t => {
  const dir = tempDir(t);
  const hub = await launch(dir);
  let expected;
  try {
    for (let i = 0; i < 38; i++) {
      const note = await post(hub.url, '/api/board', { author: 'QA', text: 'history note ' + i });
      assert.equal(note.status, 201);
      await note.json();
    }
    const prior = (await fetch(hub.url + '/api/board?limit=300').then(r => r.json())).entries;
    const { leads } = await fetch(hub.url + '/api/state').then(r => r.json());
    const response = await post(hub.url, '/api/broadcast', { text: 'history broadcast', leadIds: leads.slice(0, 2).map(l => l.id) });
    hub.child.kill('SIGKILL');
    assert.equal(response.status, 200);
    expected = prior;
  } finally {
    hub.child.kill('SIGKILL');
    await hub.exited;
  }
  const restored = await launch(dir);
  try {
    const { entries } = await fetch(restored.url + '/api/board?limit=300').then(r => r.json());
    assert.equal(entries[0].tag, 'BROADCAST');
    assert.match(entries[0].text, /history broadcast/);
    assert.deepEqual(entries.slice(1), expected);
  } finally {
    restored.child.kill('SIGKILL');
    await restored.exited;
  }
});

test('Board retries replay the same durable entry after restart and intentional repeats remain distinct', async t => {
  const dir = tempDir(t);
  const body = { requestId: 'board-ack-1', author: 'Team', provider: 'teci', kind: 'note', tag: 'NOTE', text: 'Private Board fixture' };
  const first = await launch(dir);
  try {
    const reply = await post(first.url, '/api/board', body);
    first.child.kill('SIGKILL');
    assert.equal(reply.status, 201);
  } finally {
    first.child.kill('SIGKILL');
    await first.exited;
  }
  const next = await launch(dir);
  try {
    const entries = async () => (await fetch(next.url + '/api/board').then(r => r.json())).entries.filter(e => e.text === body.text);
    const [accepted] = await entries();
    const responses = await Promise.all([post(next.url, '/api/board', body), post(next.url, '/api/board', body)]);
    for (const res of responses) {
      assert.equal(res.status, 200);
      const replay = await res.json();
      assert.equal(replay.replayed, true);
      assert.deepEqual(replay.entry, accepted);
      assert.ok(replay.state.board.some(e => e.id === accepted.id));
    }
    for (const change of [{ author: 'Other' }, { provider: 'other' }, { tag: 'RUN' }, { kind: 'sync' }, { text: 'Other note' }]) {
      assert.equal((await post(next.url, '/api/board', { ...body, ...change })).status, 409);
    }
    assert.equal((await post(next.url, '/api/leads/lead-api/message', body)).status, 409);
    assert.equal((await post(next.url, '/api/board', { ...body, requestId: {} })).status, 400);
    assert.equal((await entries()).length, 1);
    for (const id of ['new-note', undefined, undefined]) assert.equal((await post(next.url, '/api/board', { ...body, requestId: id })).status, 201);
    assert.equal(new Set((await entries()).map(e => e.id)).size, 4);
  } finally {
    next.child.kill('SIGKILL');
    await next.exited;
  }
});

test('Doctor and harness activity stay bounded while user and legacy Board notes keep their history', async t => {
  const dir = tempDir(t);
  const hub = await launch(dir);
  try {
    const entries = async () => (await fetch(hub.url + '/api/board?limit=300').then(r => r.json())).entries;
    const note = { requestId: 'before-board-rotation', author: 'teharness-doctor', tag: 'DOCTOR', text: 'Historical accepted note' };
    const original = (await (await post(hub.url, '/api/board', note)).json()).entry;
    const prior = await entries();
    for (let i = 0; i < 65; i++) {
      const wake = await post(hub.url, '/api/doctor/wake', { reason: 'Private history check', escalate: false });
      assert.equal(wake.status, 200);
      await wake.arrayBuffer();
      if (i < 35) {
        const mode = await post(hub.url, '/api/settings', { autoManageLeads: Boolean(i % 2) });
        assert.equal(mode.status, 200);
        await mode.arrayBuffer();
      }
    }
    const current = await entries();
    assert.equal(current.filter(entry => entry.generatedBy === 'doctor').length, 60);
    assert.equal(current.filter(entry => entry.generatedBy === 'harness').length, 30);
    assert.deepEqual(current.filter(entry => !entry.generatedBy), prior);
    const retry = await post(hub.url, '/api/board', note);
    assert.equal(retry.status, 200);
    assert.deepEqual((await retry.json()).entry, original);
    assert.deepEqual(await entries(), current);
  } finally {
    hub.child.kill('SIGKILL');
    await hub.exited;
  }
});

test('workspace edits and removal survive an exit immediately after their response headers', async t => {
  const dir = tempDir(t);
  const id = 'workspace-durability';
  const changes = [
    ['POST', '/api/workspaces', { action: 'upsert', id, name: 'First name', computerId: 'local', path: dir }, 'First name'],
    ['PATCH', '/api/workspaces/' + id, { name: 'Changed name' }, 'Changed name'],
    ['POST', '/api/workspaces', { action: 'remove', id }, undefined],
  ];
  for (const [method, route, body, expected] of changes) {
    const { child, exited, url } = await launch(dir);
    try {
      const response = await fetch(url + route, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      child.kill('SIGKILL');
      assert.equal(response.status, 200);
    } finally {
      child.kill('SIGKILL');
      await exited;
    }
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'harness-state.json'), 'utf8'));
    assert.equal(state.workspaces.find(ws => ws.id === id)?.name, expected);
  }
});

test('closing the hub releases a timed-out Git probe in an acknowledged workspace', async t => {
  const dir = tempDir(t);
  let started = 0;
  let closed = 0;
  const hub = createHarnessServer({
    host: '127.0.0.1', port: 0, stateDir: dir, execMode: 'preview', probeVersionsOnStart: false,
    getGitDiffs(workspace, options) {
      return getGitDiffs(workspace, {
        ...options, timeoutMs: 50,
        spawnImpl(_command, _args, spawnOptions) {
          // Use a real process with the workspace as cwd. The request times out
          // normally while the operating system terminates the sleeping probe.
          const child = options.spawnImpl(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], spawnOptions);
          started++;
          child.once('close', () => closed++);
          return child;
        },
      });
    },
  });
  try {
    const { url } = await hub.listen();
    const response = await post(url, '/api/workspaces', { action: 'upsert', path: dir, computerId: 'local' });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).workspace.path, dir);
    assert.equal(started, 1);
  } finally {
    await hub.close();
  }
  assert.equal(closed, started);
});

test('simultaneous workspace upserts cannot create duplicate IDs or lose disjoint updates', async t => {
  const dir = tempDir(t);
  const instance = createHarnessServer({ host: '127.0.0.1', port: 0, stateDir: dir, execMode: 'preview' });
  const url = (await instance.listen()).url;
  try {
    const id = 'same-workspace';
    const base = { action: 'upsert', name: 'Shared room', id, computerId: 'local', path: dir };
    const replies = await Promise.all([
      post(url, '/api/workspaces', { ...base, defaultModel: 'custom-test-model' }),
      post(url, '/api/workspaces', { ...base, allowedWorkerComputers: [] }),
      post(url, '/api/board', { text: 'Concurrent Board note' }),
    ]);
    assert.deepEqual(replies.map(response => response.status), [200, 200, 201]);
    const disk = JSON.parse(fs.readFileSync(instance.stateFile, 'utf8'));
    const entries = disk.workspaces.filter(ws => ws.id === id);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].defaultModel, 'custom-test-model');
    assert.deepEqual(entries[0].allowedWorkerComputers, []);
    assert.equal(disk.board.filter(entry => entry.text === 'Concurrent Board note').length, 1);
  } finally {
    await instance.close();
  }
});

test('direct and broadcast HTTP success survive abrupt process exit on the response headers', async t => {
  const dir = tempDir(t);
  const expected = [];
  for (const group of [false, true, false, true]) {
    const { child, exited, url } = await launch(dir);
    try {
      const state = await fetch(url + '/api/state').then(r => r.json());
      assert.equal(state.execMode, 'preview');
      const ids = state.leads.slice(0, group ? 2 : 1).map(l => l.id);
      const text = 'accepted prompt ' + expected.length;
      const response = group
        ? await post(url, '/api/broadcast', { text, leadIds: [...ids, ids[0]] })
        : await post(url, '/api/leads/' + ids[0] + '/message', { text });
      child.kill('SIGKILL');
      assert.equal(response.status, 200);
      expected.push({ ids: ids.sort(), text, group });
    } finally {
      child.kill('SIGKILL');
      await exited;
    }
    const recovered = readHarnessState(dir);
    for (const item of expected) {
      assert.deepEqual(recipients(recovered, item.text), item.ids);
      if (item.group) assert.equal(recovered.board.filter(b => b.tag === 'BROADCAST' && b.text.includes(item.text)).length, 1);
    }
  }
});

