import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSerializedStore } from '../server/lib/store.mjs';

function fixture(t) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-saves-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  return createSerializedStore({ stateDir });
}

const live = { deferSerialization: true };
test('a burst of live updates serializes each history once and restores every event', async t => {
  const store = fixture(t);
  let visits = 0;
  const messages = [{ toJSON() { visits++; return { text: 'start' }; } }];
  const logs = [];
  const state = { leads: [{ id: 'lead-a', messages, workers: [{ id: 'w_a', logs }] }] };
  const pending = [];
  for (let i = 0; i < 50; i++) {
    messages.push({ text: String(i) });
    logs.push({ line: i });
    pending.push(store.enqueueSave(state, live));
  }
  await Promise.all([store.flush(), ...pending]);
  assert.equal(visits, 1);
  const [lead] = store.load().state.leads;
  assert.deepEqual(lead.messages, [{ text: 'start' }, ...messages.slice(1)]);
  assert.deepEqual(lead.workers[0].logs, logs);
});

test('ordinary snapshots are immutable and a sync save supersedes queued live work', async t => {
  const store = fixture(t);
  const state = { revision: 1 };
  store.enqueueSave(state, live);
  state.revision = 2;
  store.enqueueSave(state);
  state.revision = 3;
  await store.flush();
  assert.equal(store.load().state.revision, 2);
  const saved = store.enqueueSave(state, live);
  assert.equal(store.saveSync({ revision: 4 }), true);
  await Promise.all([saved, store.flush()]);
  assert.equal(store.load().state.revision, 4);
});

test('invalid live state surfaces at the flush barrier and preserves the last commit', async t => {
  const store = fixture(t);
  assert.equal(store.saveSync({ revision: 1 }), true);
  store.enqueueSave({ revision: 2n }, live);
  await store.flush();
  assert.equal(store.getHealth().healthy, false);
  assert.equal(store.load().state.revision, 1);
  store.enqueueSave({ revision: 3 }, live);
  await store.flush();
  assert.equal(store.getHealth().healthy, true);
  assert.equal(store.load().state.revision, 3);
});

const historyState = text => ({ revision: text, leads: [{ id: 'lead-a', messages: [{ text }], workers: [] }] });
test('a durable save while preparing history cannot be replaced by an older write', async t => {
  const store = fixture(t);
  let admitted = false;
  const chmod = fs.promises.chmod;
  t.mock.method(fs.promises, 'chmod', async (file, ...args) => {
    if (!admitted && String(file).includes('lead-a.json.tmp.')) admitted = store.saveSync(historyState('newer'));
    return chmod(file, ...args);
  });
  await store.enqueueSave(historyState('older'));
  await store.flush();
  assert.equal(admitted, true);
  assert.deepEqual(store.readLeadHistory('lead-a').messages, [{ text: 'newer' }]);
});

test('private synchronous commits avoid redundant metadata writes', { skip: process.platform === 'win32' }, t => {
  const store = fixture(t);
  const mask = process.umask(0o077);
  try {
    const modeChanges = t.mock.method(fs, 'chmodSync');
    const files = t.mock.method(fs, 'renameSync');
    assert.equal(store.saveSync(historyState('first')), true);
    assert.equal(store.saveSync(historyState('second')), true);
    const installed = new Set(files.mock.calls.map(call => call.arguments[1]));
    assert.ok(installed.has(store.stateFile) && installed.has(store.backupFile));
    assert.ok([...installed].some(file => file.endsWith('lead-a.json')));
    for (const file of installed) assert.equal(fs.statSync(file).mode & 0o7777, 0o600);
    assert.equal(modeChanges.mock.callCount(), 0);
  } finally { process.umask(mask); }
});

for (const options of [{}, live]) {
  test('direct archive saves supersede only their own queued history, deferred=' + !!options.deferSerialization, async t => {
    const store = fixture(t);
    const state = historyState('queued');
    state.leads.push({ id: 'lead-b', messages: [{ text: 'also queued' }] });
    const pending = store.enqueueSave(state, options);
    assert.equal(store.saveLeadHistorySync(historyState('archived').leads[0]), true);
    await pending;
    await store.flush();
    assert.deepEqual(store.readLeadHistory('lead-a').messages, [{ text: 'archived' }]);
    assert.deepEqual(store.readLeadHistory('lead-b').messages, [{ text: 'also queued' }]);
    assert.equal(JSON.parse(fs.readFileSync(store.stateFile)).revision, 'queued');
    await store.enqueueSave(historyState('reopened'), options);
    await store.flush();
    assert.deepEqual(store.readLeadHistory('lead-a').messages, [{ text: 'reopened' }]);
  });
}
