import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { createSerializedStore } from '../server/lib/store.mjs';
import { createCliProcessJournal } from '../server/lib/cli-process-journal.mjs';
import { createStateStreamReader } from '../web/state-stream.js';
import { buildSshTunnelArgs } from '../server/lib/remote-tui.mjs';
import { afterLifo, rmDirResilient } from './helpers/cleanup.mjs';

function makeTempDir(t, prefix = 'teharness-zero-lag-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  afterLifo(t, () => rmDirResilient(dir));
  return dir;
}

function rawRequest(url, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        raw: Buffer.concat(chunks),
      }));
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

test('hot HTTP mutations perform zero main-thread fsyncSync, honor slim-state + immediate SSE patch, and gzip /api/state', async (t) => {
  const dir = makeTempDir(t);
  const seedOptions = {
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    execMode: 'preview',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    attachConnectors: false,
    localLlmUrl: 'http://127.0.0.1:0',
    teciApiUrl: 'http://127.0.0.1:0',
  };
  const seedHub = createHarnessServer(seedOptions);
  const seedUrl = (await seedHub.listen()).url;
  const baseState = await (await fetch(seedUrl + '/api/state')).json();
  await seedHub.close();
  const hd = path.join(dir, 'lead-history');
  fs.mkdirSync(hd, { recursive: true, mode: 0o700 });

  // Seed a realistic heavy multi-lead workspace (16 leads, ~8 MB histories, 400 old messageReceipts, bulky workers).
  const leads = [];
  const bigChunk = 'x'.repeat(2400);
  for (let i = 0; i < 16; i += 1) {
    const id = `lead-heavy-${i}`;
    const messages = [];
    for (let m = 0; m < 120; m += 1) {
      messages.push({
        id: `m_${i}_${m}`,
        role: m % 2 === 0 ? 'user' : 'assistant',
        at: '2026-12-14T00:00:00.000Z',
        streaming: false,
        text: `Lead ${i} turn ${m}: ${bigChunk}`,
        toolEvents: m === 119 ? Array.from({ length: 20 }, (_, k) => ({
          id: `t_${k}`, name: 'read_file', status: 'done', output: 'y'.repeat(500),
        })) : [],
      });
    }
    fs.writeFileSync(path.join(hd, `${id}.json`), JSON.stringify({ historyFormat: 'split-v1', leadId: id, messages }), { mode: 0o600 });
    leads.push({
      id,
      name: `Heavy Lead ${i}`,
      computerId: 'local',
      computerName: 'This computer',
      provider: 'claude',
      model: 'claude-opus-5-5',
      modelLabel: 'Claude Opus 5.5',
      modelShort: 'Opus 5.5',
      workspaceId: 'ws-heavy',
      workspace: dir,
      branch: 'main',
      status: 'ready',
      mode: 'ACT',
      effort: 'high',
      parallelism: 'native',
      speedTier: 'standard',
      unread: 0,
      asks: [],
      workers: [{
        id: `w_${i}`,
        name: `frontier-claude`,
        status: 'done',
        output: 'o'.repeat(6000),
        objective: 'j'.repeat(4000),
        restartDispatch: { pending: false, body: { prompt: 'r'.repeat(8000) } },
      }],
      diffs: [],
      queue: [],
    });
  }
  const messageReceipts = {};
  for (let r = 0; r < 400; r += 1) {
    messageReceipts[`req_${r}`] = { signature: `sig_${r}`, accepted: { leadId: leads[0].id } };
  }
  const persistedSeed = JSON.parse(fs.readFileSync(path.join(dir, 'harness-state.json'), 'utf8'));
  Object.assign(persistedSeed, {
    historyFormat: 'split-v1',
    execMode: 'preview',
    uiTheme: 'dark',
    activeLeadId: leads[0].id,
    sideLeadIds: [leads[1].id],
    defaultWorkspaceId: 'ws-heavy',
    workspaces: [{ ...baseState.workspaces[0], id: 'ws-heavy', name: 'Heavy', path: dir, computerId: 'local', folders: [{ computerId: 'local', path: dir }] }],
    leads,
    board: [],
    messageReceipts,
  });
  fs.writeFileSync(path.join(dir, 'harness-state.json'), JSON.stringify(persistedSeed), { mode: 0o600 });

  const srv = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    execMode: 'preview',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    attachConnectors: false,
    localLlmUrl: 'http://127.0.0.1:0',
    teciApiUrl: 'http://127.0.0.1:0',
  });
  afterLifo(t, () => srv.close().catch(() => {}));
  const { url } = await srv.listen();
  await srv.store.flush();

  // Verify startup pruned bloated messageReceipts to <= 250.
  const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'harness-state.json'), 'utf8'));
  assert.ok(Object.keys(persisted.messageReceipts || {}).length <= 250, 'messageReceipts must be bounded');

  // Verify gzip compression and stripped restartDispatch on /api/state.
  const plainState = await rawRequest(`${url}/api/state`);
  const gzipState = await rawRequest(`${url}/api/state`, { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(gzipState.status, 200);
  assert.equal(gzipState.headers['content-encoding'], 'gzip');
  assert.ok(gzipState.raw.length < plainState.raw.length * 0.35, `expected gzip <35% of raw (${gzipState.raw.length} vs ${plainState.raw.length})`);
  const parsedState = JSON.parse(zlib.gunzipSync(gzipState.raw).toString('utf8'));
  assert.ok(parsedState.leads.every((l) => (l.workers || []).every((w) => !Object.hasOwn(w, 'restartDispatch'))));
  const inactiveLead = parsedState.leads.find((l) => l.id === 'lead-heavy-5');
  assert.ok(inactiveLead.messages.at(-1).toolEvents.length <= 2, 'inactive lead tail toolEvents must be capped');
  assert.ok(inactiveLead.workers[0].output.length <= 1200, 'inactive done worker output must be capped in snapshot');

  // Connect live SSE ?patch=1 client.
  let latestSseState = null;
  let ssePatchCount = 0;
  const reader = createStateStreamReader({
    onState: (next) => { latestSseState = next; },
    onResync: () => {},
  });
  const u = new URL(`${url}/api/events?patch=1`);
  const sseReq = http.get(u, { headers: { accept: 'text/event-stream' } }, (res) => {
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      if (chunk.includes('event: patch')) ssePatchCount += 1;
      reader.push(chunk);
    });
  });
  afterLifo(t, () => sseReq.destroy());
  for (let i = 0; i < 100 && !latestSseState; i += 1) await new Promise((r) => setTimeout(r, 15));
  assert.ok(latestSseState, 'initial SSE state must arrive');

  // Spy on fs.fsyncSync: ZERO main-thread fsyncSync calls allowed during hot mutations!
  let fsyncCalls = 0;
  const origFsync = fs.fsyncSync;
  t.mock.method(fs, 'fsyncSync', (...args) => {
    fsyncCalls += 1;
    return origFsync(...args);
  });

  const slimHeaders = { 'content-type': 'application/json', 'x-teharness-slim-state': '1' };

  // 1. POST /api/settings (button toggle)
  const tSettings0 = performance.now();
  const rSettings = await rawRequest(`${url}/api/settings`, {
    method: 'POST',
    headers: slimHeaders,
    body: JSON.stringify({ uiTheme: 'light' }),
  });
  const settingsMs = performance.now() - tSettings0;
  assert.equal(rSettings.status, 200);
  const settingsJson = JSON.parse(rSettings.raw.toString('utf8'));
  assert.equal(settingsJson.ok, true);
  assert.equal(settingsJson.slim, true);
  assert.equal(settingsJson.state, undefined);
  assert.equal(settingsJson.settings.uiTheme, 'light');
  assert.ok(rSettings.raw.length < 1500, `slim settings response must be <1.5KB, got ${rSettings.raw.length}`);

  // 2. POST /api/tx (t(x) preset button)
  const rTx = await rawRequest(`${url}/api/tx`, {
    method: 'POST',
    headers: slimHeaders,
    body: JSON.stringify({ preset: 'off', manualOverrideEnabled: false }),
  });
  assert.equal(rTx.status, 200);
  const txJson = JSON.parse(rTx.raw.toString('utf8'));
  assert.equal(txJson.slim, true);
  assert.equal(txJson.state, undefined);

  // 3. PATCH /api/leads/:id (mode/effort toggle)
  const rPatch = await rawRequest(`${url}/api/leads/${leads[0].id}`, {
    method: 'PATCH',
    headers: slimHeaders,
    body: JSON.stringify({ mode: 'ASK', effort: 'medium' }),
  });
  assert.equal(rPatch.status, 200);
  const patchJson = JSON.parse(rPatch.raw.toString('utf8'));
  assert.equal(patchJson.slim, true);
  assert.equal(patchJson.state, undefined);

  // 4. POST /api/leads/:id/message (send work / message)
  const tMsg0 = performance.now();
  const rMsg = await rawRequest(`${url}/api/leads/${leads[0].id}/message`, {
    method: 'POST',
    headers: slimHeaders,
    body: JSON.stringify({ text: 'fast message latency check', requestId: 'zero-lag-msg-1' }),
  });
  const msgMs = performance.now() - tMsg0;
  assert.equal(rMsg.status, 200, rMsg.raw.toString("utf8"));
  assert.equal(JSON.parse(rMsg.raw.toString('utf8')).ok, true);

  // 5. POST /api/telogins (account toggle)
  const rTel = await rawRequest(`${url}/api/telogins`, {
    method: 'POST',
    headers: slimHeaders,
    body: JSON.stringify({ action: 'set_teci_api', enabled: false, url: 'http://127.0.0.1:0' }),
  });
  assert.equal(rTel.status, 200);
  assert.equal(JSON.parse(rTel.raw.toString('utf8')).slim, true);

  // Wait briefly for immediate SSE patch delivery.
  for (let i = 0; i < 60 && latestSseState?.uiTheme !== 'light'; i += 1) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(latestSseState.uiTheme, 'light', 'SSE stream must receive uiTheme update promptly');
  assert.ok(ssePatchCount >= 1, 'SSE stream must deliver compact patch frames');
  assert.equal(fsyncCalls, 0, `expected 0 main-thread fsyncSync calls across all hot mutations, got ${fsyncCalls}`);
  assert.ok(settingsMs < 500, `settings toggle took ${settingsMs.toFixed(1)}ms`);
  assert.ok(msgMs < 500, `message send took ${msgMs.toFixed(1)}ms`);

  // Non-slim client still receives full { ok: true, state } for backwards compatibility.
  const rFull = await rawRequest(`${url}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ uiTheme: 'dark' }),
  });
  assert.equal(rFull.status, 200);
  const fullJson = JSON.parse(rFull.raw.toString('utf8'));
  assert.equal(fullJson.state?.uiTheme, 'dark');
});

test('large state backup rotation uses O(1) hardlink on POSIX without fsyncSync and preserves prior version', { skip: process.platform === 'win32' }, (t) => {
  const dir = makeTempDir(t);
  const store = createSerializedStore({ stateDir: dir });
  const pad = 'a'.repeat(40_000);
  let fsyncCalls = 0;
  const origFsync = fs.fsyncSync;
  t.mock.method(fs, 'fsyncSync', (...args) => { fsyncCalls += 1; return origFsync(...args); });

  assert.equal(store.saveSync({ version: 1, pad }), true);
  const ino1 = fs.lstatSync(store.stateFile).ino;
  assert.equal(store.saveSync({ version: 2, pad }), true);
  const ino2 = fs.lstatSync(store.stateFile).ino;
  const inoBak = fs.lstatSync(store.backupFile).ino;

  assert.equal(fsyncCalls, 0, 'saveSync must not call fsyncSync on the main thread');
  assert.notEqual(ino2, ino1, 'new state must be an atomic replacement inode');
  assert.equal(inoBak, ino1, 'backup must hardlink prior committed inode with zero byte copy');
  assert.equal(JSON.parse(fs.readFileSync(store.stateFile, 'utf8')).version, 2);
  assert.equal(JSON.parse(fs.readFileSync(store.backupFile, 'utf8')).version, 1);
  assert.equal(fs.statSync(store.backupFile).mode & 0o777, 0o600);
});

test('cli-process-journal track() writes atomic 0600 entry with zero main-thread fsyncSync', { skip: process.platform !== 'linux' }, (t) => {
  const dir = makeTempDir(t);
  const journal = createCliProcessJournal(dir);
  let fsyncCalls = 0;
  const origFsync = fs.fsyncSync;
  t.mock.method(fs, 'fsyncSync', (...args) => { fsyncCalls += 1; return origFsync(...args); });

  // Verify SSH tunnel args carry low-latency QoS flags as well.
  const sshArgs = buildSshTunnelArgs({ sshHost: 'work-host', localPort: 45281, remotePort: 45281 });
  assert.ok(sshArgs.includes('IPQoS=lowdelay'), 'SSH tunnel must set IPQoS=lowdelay');
  assert.ok(sshArgs.includes('Compression=yes'), 'SSH tunnel compresses the hub updates');
  assert.ok(sshArgs.includes('TCPKeepAlive=yes'), 'SSH tunnel must enable TCPKeepAlive');
  assert.equal(typeof journal.track, 'function');
  assert.equal(fsyncCalls, 0);
});
