#!/usr/bin/env node
// A power loss in the middle of a save can leave a lead history full of zero bytes. One such file must never
// stop the hub for every lead: the bytes are kept under a new name, the previous copy is restored when it is
// valid, and otherwise the lead starts again with a notice. Each history write keeps that previous copy.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { localFetch } from './fixture-http.mjs';
import { createSerializedStore } from '../server/lib/store.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';

function tempDir(t, prefix = 'teharness-power-loss-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const message = (id, text) => ({ id, role: 'user', at: '2026-12-16T00:00:00.000Z', text, streaming: false });

// Saves one lead with split history twice, so the history folder holds the newest file and its kept copy.
function seed(dir, firstMessages, secondMessages) {
  const store = createSerializedStore({ stateDir: dir, stateFilename: 'state.json' });
  const lead = { id: 'lead-power', name: 'Power', status: 'ready', workers: [], queue: [] };
  assert.equal(store.saveSync({ leads: [{ ...lead, messages: firstMessages }] }), true);
  assert.equal(store.saveSync({ leads: [{ ...lead, messages: secondMessages }] }), true);
  return path.join(dir, 'lead-history', 'lead-power.json');
}

const zeroFill = (file) => fs.writeFileSync(file, Buffer.alloc(fs.statSync(file).size));
const setAsideFiles = (file) => fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith(`${path.basename(file)}.corrupt-`));

test('each history write keeps the previous copy beside the new one', (t) => {
  const dir = tempDir(t);
  const file = seed(dir, [message('m1', 'first')], [message('m1', 'first'), message('m2', 'second')]);
  const kept = JSON.parse(fs.readFileSync(`${file}.prev`, 'utf8'));
  assert.deepEqual(kept.messages.map((m) => m.id), ['m1']);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).messages.map((m) => m.id), ['m1', 'm2']);
  assert.equal(fs.statSync(`${file}.prev`).mode & 0o777, 0o600);
});

test('a zero-filled history is set aside and the previous copy is restored with a notice', (t) => {
  const dir = tempDir(t);
  const file = seed(dir, [message('m1', 'first')], [message('m1', 'first'), message('m2', 'second')]);
  const size = fs.statSync(file).size;
  zeroFill(file);
  const store = createSerializedStore({ stateDir: dir, stateFilename: 'state.json' });
  const loaded = store.load();
  const lead = loaded.state.leads.find((l) => l.id === 'lead-power');
  assert.deepEqual(lead.messages.slice(0, 1).map((m) => m.id), ['m1']);
  const notice = lead.messages.at(-1);
  assert.equal(notice.role, 'system');
  assert.equal(notice.kind, 'history_recovered');
  assert.match(notice.text, /previous saved copy was restored/);
  const aside = setAsideFiles(file);
  assert.equal(aside.length, 1);
  assert.deepEqual(fs.readFileSync(path.join(path.dirname(file), aside[0])), Buffer.alloc(size), 'the damaged bytes are kept, not deleted');
  assert.equal(store.getHealth().historyRecoveries.at(-1).restoredFromPrevious, true);
  // The next save writes a fresh, valid history for the lead.
  assert.equal(store.saveSync(loaded.state), true);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).messages.at(-1).kind, 'history_recovered');
});

test('without a usable previous copy the lead starts again with a notice and the hub still loads', (t) => {
  const dir = tempDir(t);
  const file = seed(dir, [message('m1', 'first')], [message('m1', 'first'), message('m2', 'second')]);
  zeroFill(file);
  zeroFill(`${file}.prev`);
  const loaded = createSerializedStore({ stateDir: dir, stateFilename: 'state.json' }).load();
  const lead = loaded.state.leads.find((l) => l.id === 'lead-power');
  assert.equal(lead.messages.length, 1);
  assert.match(lead.messages[0].text, /no earlier copy was available/);
  assert.equal(setAsideFiles(file).length, 1);
  assert.equal(fs.statSync(`${file}.prev`).size > 0, true, 'the kept copy is left in place');
});

test('a real hub starts on state whose lead history was zero-filled by a power loss', async (t) => {
  const dir = tempDir(t, 'teharness-power-loss-hub-');
  const options = { port: 0, stateDir: dir, execMode: 'preview', probeVersionsOnStart: false,
    localLlmUrl: 'http://127.0.0.1:9', teciApiUrl: 'http://127.0.0.1:9' };
  const first = createHarnessServer(options);
  const { url } = await first.listen();
  const created = await (await localFetch(`${url}/api/leads`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Power loss lead', provider: 'claude' }),
  })).json();
  await first.close();
  const file = path.join(dir, 'lead-history', `${created.lead.id}.json`);
  assert.ok(fs.existsSync(file));
  zeroFill(file);
  try { zeroFill(`${file}.prev`); } catch {}
  const second = createHarnessServer(options);
  const { url: url2 } = await second.listen();
  try {
    const state = await (await localFetch(`${url2}/api/state`)).json();
    const lead = state.leads.find((l) => l.id === created.lead.id);
    assert.ok(lead, 'the lead is still listed');
    assert.ok((lead.messages || []).some((m) => m.kind === 'history_recovered'));
  } finally {
    await second.close();
  }
});
