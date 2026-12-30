import test from 'node:test';
import { afterLifo, rmDirResilient } from './helpers/cleanup.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHarnessServer } from '../server/teharness-server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const metricsFile = path.join(ROOT, '.gates', 'store-perf-metrics.json');

const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const historyHash = messages => hash(messages.map(({ id, role, text }) => ({ id, role, text })));
const post = (url, route, body) => fetch(url + route, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

function writeMetrics(metrics) {
  fs.mkdirSync(path.dirname(metricsFile), { recursive: true });
  fs.writeFileSync(metricsFile, JSON.stringify(metrics, null, 2) + '\n');
}

test('split history migration retains a 4 MB C3 workspace and keeps state and mutation I/O bounded', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-store-budget-'));
  afterLifo(t, () => rmDirResilient(dir));
  const options = { host: '127.0.0.1', port: 0, stateDir: dir, execMode: 'preview',
    probeVersionsOnStart: false, localLlmUrl: 'http://127.0.0.1:0', teciApiUrl: 'http://127.0.0.1:0' };

  const seedHub = createHarnessServer(options);
  const seedUrl = (await seedHub.listen()).url;
  const legacy = await (await fetch(seedUrl + '/api/state')).json();
  await seedHub.close();

  const text = 'history-payload-'.padEnd(1700, 'x');
  const template = legacy.leads[0];
  legacy.leads = Array.from({ length: 12 }, (_, leadIndex) => ({
    ...structuredClone(template),
    id: `legacy-${leadIndex}`,
    name: `Legacy lead ${leadIndex}`,
    status: 'ready',
    workers: [],
    queue: [],
    messages: Array.from({ length: 210 }, (_, messageIndex) => ({
      id: `m-${leadIndex}-${messageIndex}`,
      role: messageIndex % 2 ? 'assistant' : 'user',
      at: '2026-12-02T00:00:00.000Z',
      text: `${leadIndex}:${messageIndex}:${text}`,
      streaming: false,
    })),
  }));
  legacy.activeLeadId = legacy.leads[0].id;
  legacy.sideLeadIds = [legacy.leads[1].id];
  delete legacy.historyFormat;
  delete legacy.serverTime;
  delete legacy.snapshotVersion;
  const expected = new Map(legacy.leads.map(lead => [lead.id, historyHash(lead.messages)]));
  const stateFile = path.join(dir, 'harness-state.json');
  fs.rmSync(path.join(dir, 'lead-history'), { recursive: true, force: true });
  const legacyBytes = Buffer.byteLength(JSON.stringify(legacy));
  assert.ok(legacyBytes >= 4_000_000, `legacy fixture must be ~4 MB, got ${legacyBytes}`);
  fs.writeFileSync(stateFile, JSON.stringify(legacy), { mode: 0o600 });

  const hub = createHarnessServer(options);
  // A failed assertion must not leave the hub holding the test process open.
  afterLifo(t, () => hub.close().catch(() => {}));
  const url = (await hub.listen()).url;
  const stateResponse = await fetch(url + '/api/state');
  const stateBody = await stateResponse.text();
  const statePayloadBytes = Buffer.byteLength(stateBody);
  const publicState = JSON.parse(stateBody);
  assert.ok(statePayloadBytes < 450_000, `state payload was ${statePayloadBytes} bytes`);
  assert.equal(publicState.leads.find(lead => lead.id === legacy.activeLeadId).messages.length, 40);
  assert.equal(publicState.leads.find(lead => lead.id === 'legacy-2').messages.length, 8);
  for (const lead of legacy.leads) {
    const full = await (await fetch(`${url}/api/leads/${lead.id}/messages?limit=500`)).json();
    assert.equal(full.total, lead.messages.length);
    assert.equal(historyHash(full.messages), expected.get(lead.id));
  }

  // The first persisted startup normalization performs the migration: histories
  // first, then a compact primary whose prior monolith remains in .bak.
  await hub.store.flush();
  const compact = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(compact.historyFormat, 'split-v1');
  assert.ok(compact.leads.every(lead => !Object.hasOwn(lead, 'messages')));
  assert.equal(JSON.parse(fs.readFileSync(stateFile + '.bak', 'utf8')).leads[0].messages.length, 210);
  for (const lead of legacy.leads) {
    const file = path.join(dir, 'lead-history', `${lead.id}.json`);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }

  const writesBefore = hub.store.getHealth().writeCount;
  let syncWriteBytes = 0;
  const writeFileSync = fs.writeFileSync;
  const spy = t.mock.method(fs, 'writeFileSync', (file, data, ...args) => {
    const name = typeof file === 'string' ? file : '';
    if (name.startsWith(dir + path.sep)) syncWriteBytes += Buffer.byteLength(data);
    return writeFileSync(file, data, ...args);
  });
  // Send the burst together so the coalescing window, not host scheduling of
  // 25 sequential round trips, decides how many primary writes occur.
  const responses = await Promise.all(Array.from({ length: 25 }, (_, index) => post(url, '/api/telogins', {
    action: 'set_teci_api', enabled: index % 2 === 0, url: 'http://127.0.0.1:0',
  })));
  for (const response of responses) assert.equal(response.status, 200);
  await hub.store.flush();
  spy.mock.restore();
  const primaryWrites = hub.store.getHealth().writeCount - writesBefore;
  const writeBytesFor25TeloginsMutations = syncWriteBytes + (primaryWrites * fs.statSync(stateFile).size);
  assert.ok(primaryWrites <= 3, `rapid non-commit updates coalesced to at most 3 primary writes (got ${primaryWrites})`);
  assert.ok(writeBytesFor25TeloginsMutations < 600_000,
    `25 telogins mutations wrote at most ${writeBytesFor25TeloginsMutations} bytes`);
  await hub.close();

  const restarted = createHarnessServer(options);
  afterLifo(t, () => restarted.close().catch(() => {}));
  const restartedUrl = (await restarted.listen()).url;
  for (const lead of legacy.leads) {
    const full = await (await fetch(`${restartedUrl}/api/leads/${lead.id}/messages?limit=500`)).json();
    assert.equal(historyHash(full.messages), expected.get(lead.id), `${lead.id} retained all history across restart`);
  }
  await restarted.close();

  writeMetrics({ statePayloadBytes, writeBytesFor25TeloginsMutations });
});
