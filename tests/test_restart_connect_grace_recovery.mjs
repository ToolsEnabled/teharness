// Regression suite for B4: hub restart Connect-peer reconnect grace and interrupted worker recovery.
// Proves that:
//   1. A paired Connect computer reporting transient reconnect states (disconnected/reconnecting,
//      or transient workAllowed=false during startup grace) is NEVER falsely aborted with
//      "Workspace permission for this computer was removed." and continues once on reconnect.
//   2. A Connect delegated worker running across hub restart waits through transient peer
//      disconnect/reconnect instead of being marked interrupted, then reattaches and harvests completion.
//   3. A scoped (folderScope='restricted') workspace with a Windows Connect path survives hub
//      restart reconnect grace without a false permission-removed skip.
//   4. A genuinely removed workspace permission (allowWorkers: false) still skips with the exact wording.
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { lifoCleanup, rmDirResilient } from './helpers/cleanup.mjs';

const PAIR = 'pair-77777777777777777777777777777777';
const NAME = 'WORKSTATION-GRACE';
const FOLDER_LIN = '/srv/dev/Work';
const FOLDER_WIN = 'C:\\Work\\ProjectGrace';
const PROMPT = 'Verify workspace health and summarize next steps';
const REMOVED = 'Workspace permission for this computer was removed.';
const WAITING = `Waiting for ${NAME} to reconnect.`;

async function fakeConnectBroker({ folder = FOLDER_LIN, platform = 'linux' } = {}) {
  const tokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-grace-broker-'));
  const tokenFile = path.join(tokenDir, 'bridge.token');
  const token = 'grace-broker-token-0123456789abcdef';
  fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  const device = {
    pairId: PAIR,
    name: NAME,
    state: 'connected',
    allowWorkers: true,
    workAllowed: true,
    folder,
    platform,
    arch: 'x64',
    cliCapabilities: { claude: true, codex: true, grok: true, gemini: true },
    resources: { cpuCount: 8, cpuBusyPercent: 8, totalMemBytes: 32e9, availMemBytes: 24e9, freeDiskBytes: 150e9 },
  };
  const submits = [];
  const contracts = new Map();
  const streams = new Set();
  let holdSubmits = false;
  let seq = 0;

  const send = (res, code, body) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if ((req.headers.authorization || '') !== `Bearer ${token}`) return send(res, 401, { error: 'unauthorized' });
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      const { op, pairId, params = {} } = body;
      if (req.url === '/v1/device/events') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write('\n');
        streams.add(res);
        return;
      }
      if (req.url !== '/v1/device/call') return send(res, 404, { error: 'unsupported' });
      if (op === 'mcp.frame' || op === 'mcp.close') return send(res, 200, { ok: true, value: {} });
      if (op === 'status') {
        return send(res, 200, { ok: true, value: { computers: [{ ...device }] } });
      }
      if (op === 'probe') {
        if (pairId !== PAIR) return send(res, 404, { ok: false, error: 'device_not_found' });
        return send(res, 200, { ok: true, value: { ...device, available: device.state === 'connected' } });
      }
      if (op === 'work') {
        // Simulate real Connect transport refusing work RPCs while peer is disconnected/reconnecting.
        if (device.state !== 'connected') {
          return send(res, 503, { ok: false, error: 'peer_disconnected', message: 'Connect peer is not online.' });
        }
        if (params.method === 'submit') {
          const contract = params.args?.contract || {};
          submits.push({ pairId, objective: String(contract.objective || ''), provider: contract.provider });
          const contractId = `fc_grace_${++seq}`;
          contracts.set(contractId, {
            contractId,
            revision: 1,
            status: holdSubmits ? 'in_progress' : 'completed',
            failure: null,
            reportedOutcome: { items: holdSubmits ? [] : [{ text: `GRACE_OK submit=${seq}` }] },
            checkedOutcome: { status: holdSubmits ? 'unknown' : 'verified' },
          });
          return send(res, 200, {
            ok: true,
            value: {
              ok: true,
              contractId,
              contract: contracts.get(contractId),
              revision: 1,
              status: contracts.get(contractId).status,
            },
          });
        }
        if (params.method === 'inspect') {
          const rec = contracts.get(params.args?.contractId);
          if (!rec) return send(res, 200, { ok: true, value: { ok: false, error: 'not_found' } });
          return send(res, 200, { ok: true, value: { ok: true, contract: { ...rec } } });
        }
        if (params.method === 'cancel') {
          const rec = contracts.get(params.args?.contractId);
          if (rec) rec.status = 'cancelled';
          return send(res, 200, { ok: true, value: { ok: true } });
        }
      }
      return send(res, 200, { ok: true, value: {} });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    config: { brokerUrl: `http://127.0.0.1:${port}`, tokenFile, workspaceId: 'ws-grace' },
    submits,
    contracts,
    setDevice(patch) { Object.assign(device, patch); },
    holdSubmits(v) { holdSubmits = Boolean(v); },
    setContractStatus(contractId, status, text = `RECOVERED_OK ${contractId}`) {
      const rec = contracts.get(contractId);
      if (!rec) return;
      rec.status = status;
      rec.revision = (rec.revision || 1) + 1;
      rec.reportedOutcome = { items: status === 'completed' ? [{ text }] : [] };
      rec.checkedOutcome = { status: status === 'completed' ? 'verified' : 'unknown' };
    },
    async close() {
      for (const r of streams) { try { r.end(); } catch {} }
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      rmDirResilient(tokenDir);
    },
  };
}

function hubOptions(stateDir, broker, extra = {}) {
  return {
    port: 0,
    host: '127.0.0.1',
    stateDir,
    localLlmUrl: 'http://127.0.0.1:1',
    execMode: 'live-cli',
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    connectConfig: broker.config,
    ...extra,
  };
}

async function api(url, endpoint, body, method = body === undefined ? 'GET' : 'POST') {
  const res = await fetch(url + endpoint, {
    method,
    headers: { 'content-type': 'application/json', origin: url },
    signal: AbortSignal.timeout(15_000),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, json: await res.json() };
}

async function until(probe, what, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await probe();
    if (found) return found;
    await sleep(40);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

const leadOf = async (url, id) => (await api(url, `/api/leads/${id}`)).json.lead;
const stateFile = (dir) => path.join(dir, 'harness-state.json');
const readSaved = (dir) => JSON.parse(fs.readFileSync(stateFile(dir), 'utf8'));
const head = (lead) => lead?.queue?.previews?.[0] || null;
const queued = (lead) => lead?.queue?.count || 0;
const removedNotice = (lead) => (lead?.messages || []).some((m) => typeof m.text === 'string' && m.text.includes(REMOVED));

async function createInterruptedConnectLead(t, { folder = FOLDER_LIN, platform = 'linux', restricted = false } = {}) {
  const defer = lifoCleanup(t);
  const broker = await fakeConnectBroker({ folder, platform });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-grace-state-'));
  defer(async () => {
    await broker.close();
    rmDirResilient(dir);
  });

  const first = createHarnessServer(hubOptions(dir, broker));
  let leadId;
  try {
    const { url } = await first.listen();
    assert.equal((await api(url, '/api/settings', { fleetMode: 'off' })).status, 200);
    const ws = await api(url, '/api/workspaces', {
      action: 'upsert',
      id: 'ws-grace',
      name: 'Grace Workstation',
      computerId: PAIR,
      computers: [{ computerId: PAIR, allowWorkers: true }],
      folders: [{ computerId: PAIR, path: folder }],
      ...(restricted ? { folderScope: 'restricted' } : {}),
      isolationMode: 'standard',
      knowledgeMode: 'host',
      isolatedVault: false,
    });
    assert.equal(ws.status, 200, JSON.stringify(ws.json).slice(0, 300));
    const created = await api(url, '/api/leads', {
      name: 'Grace Connect Lead',
      workspaceId: 'ws-grace',
      computerId: PAIR,
      workspace: folder,
      provider: 'claude',
    });
    assert.equal(created.status, 201, JSON.stringify(created.json).slice(0, 300));
    leadId = created.json.lead.id;

    broker.holdSubmits(true);
    const sent = await api(url, `/api/leads/${leadId}/message`, { text: PROMPT });
    assert.equal(sent.status, 200, JSON.stringify(sent.json).slice(0, 300));
    await until(() => broker.submits.length === 1, 'initial remote lead submit');
  } finally {
    await first.close();
  }
  broker.holdSubmits(false);
  return { broker, dir, leadId, defer };
}

test('B4: transient Connect reconnecting/disconnected state at hub restart holds turn without false permission-removed and runs once on reconnect', { timeout: 90_000 }, async (t) => {
  const { broker, dir, leadId, defer } = await createInterruptedConnectLead(t);
  // Simulate peer mid-reconnect with transient workAllowed=false at hub boot.
  broker.setDevice({ state: 'reconnecting', workAllowed: false });

  const hub = createHarnessServer(hubOptions(dir, broker, { resourceCheckIntervalMs: 50, remoteProbeIntervalMs: 250 }));
  defer(() => hub.close());
  const { url } = await hub.listen();

  const waiting = await until(async () => {
    const lead = await leadOf(url, leadId);
    if (removedNotice(lead)) return { dropped: lead };
    return head(lead)?.statusLine === WAITING ? { lead } : null;
  }, 'waiting line during reconnecting state');
  assert.equal(waiting.dropped, undefined, 'reconnecting peer must NEVER be dropped as permission removed');
  assert.equal(broker.submits.length, 1, 'no submit while peer is reconnecting');

  // Peer transitions through disconnected before completing reconnect.
  broker.setDevice({ state: 'disconnected', workAllowed: false });
  await sleep(250);
  const stillWaiting = await leadOf(url, leadId);
  assert.equal(removedNotice(stillWaiting), false, 'disconnected peer must NOT trigger permission removed');
  assert.equal(queued(stillWaiting), 1, 'queued continuation remains preserved');

  // Peer reconnects and advertises workAllowed=true -> continuation follows the still-running
  // remote contract (no duplicate submit!) and completes cleanly when that contract finishes.
  broker.setDevice({ state: 'connected', workAllowed: true });
  await until(async () => {
    const lead = await leadOf(url, leadId);
    return (lead.workers || []).some((w) => (w.logs || []).some((line) => line.includes('Reattached to fc_grace_1')))
      || broker.submits.length >= 2
      ? lead : null;
  }, 'continuation to reattach after peer reconnect');
  broker.setContractStatus('fc_grace_1', 'completed', 'REATTACHED_GRACE_OK');
  const done = await until(async () => {
    const lead = await leadOf(url, leadId);
    return lead.status === 'ready' && queued(lead) === 0 ? lead : null;
  }, 'continuation completion after peer reconnect');
  assert.equal(removedNotice(done), false);
  assert.equal(broker.submits.length, 1, 'reattached to existing contract instead of duplicating work');
  assert.ok(done.messages.some((m) => m.role === 'assistant' && String(m.text || '').includes('REATTACHED_GRACE_OK')),
    'recovered remote contract output reached the lead');
});

test('B4: direct Connect worker survives hub restart while peer is transiently disconnected, then reattaches and harvests done result instead of interrupted', { timeout: 90_000 }, async (t) => {
  const defer = lifoCleanup(t);
  const broker = await fakeConnectBroker();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-grace-worker-state-'));
  defer(async () => {
    await broker.close();
    rmDirResilient(dir);
  });

  let leadId;
  let workerId;
  let contractId;

  const first = createHarnessServer(hubOptions(dir, broker));
  try {
    const { url } = await first.listen();
    const ws = await api(url, '/api/workspaces', {
      action: 'upsert',
      id: 'ws-grace',
      name: 'Grace Worker WS',
      computerId: PAIR,
      computers: [{ computerId: PAIR, allowWorkers: true }],
      folders: [{ computerId: PAIR, path: FOLDER_LIN }],
      isolationMode: 'standard',
      knowledgeMode: 'host',
      isolatedVault: false,
    });
    assert.equal(ws.status, 200);
    const created = await api(url, '/api/leads', {
      name: 'Worker Parent Lead',
      workspaceId: 'ws-grace',
      computerId: PAIR,
      workspace: FOLDER_LIN,
      provider: 'claude',
    });
    assert.equal(created.status, 201);
    leadId = created.json.lead.id;

    broker.holdSubmits(true);
    const dispatched = await api(url, `/api/leads/${leadId}/dispatch-worker`, {
      objective: 'Run long remote verification across hub restart',
      computerId: PAIR,
      provider: 'claude',
      folder: FOLDER_LIN,
      mode: 'READ',
    });
    assert.ok([200, 201, 202].includes(dispatched.status), JSON.stringify(dispatched.json).slice(0, 300));
    workerId = dispatched.json.worker?.id;
    assert.ok(workerId, 'dispatched Connect worker id');
    await until(() => broker.submits.length === 1, 'Connect worker submit');
    contractId = [...broker.contracts.keys()][0];
    assert.ok(contractId, 'contract id recorded');

    // Wait until persisted state records the running Connect worker contractId.
    await until(() => {
      const saved = readSaved(dir).leads.find((l) => l.id === leadId);
      const w = (saved?.workers || []).find((row) => row.id === workerId);
      return w?.contractId === contractId && w.status === 'running';
    }, 'persisted running Connect worker');
  } finally {
    await first.close();
  }

  // Peer is transiently disconnected when hub 2 comes up.
  broker.setDevice({ state: 'disconnected', workAllowed: false });
  const second = createHarnessServer(hubOptions(dir, broker, { resourceCheckIntervalMs: 50 }));
  defer(() => second.close());
  const { url: url2 } = await second.listen();

  // Verify the Connect worker is NOT falsely marked interrupted during disconnected grace.
  await sleep(450);
  const midLead = await leadOf(url2, leadId);
  const midWorker = (midLead.workers || []).find((w) => w.id === workerId);
  assert.ok(midWorker, 'worker still present after restart');
  assert.notEqual(midWorker.status, 'interrupted', 'Connect worker must stay reattaching while peer is disconnected');

  // Contract finishes on remote computer and peer comes back online -> hub reattaches & harvests result.
  broker.setContractStatus(contractId, 'completed', 'REMOTE_WORKER_HARVESTED_OK');
  broker.setDevice({ state: 'connected', workAllowed: true });

  const recovered = await until(async () => {
    const lead = await leadOf(url2, leadId);
    const w = (lead.workers || []).find((row) => row.id === workerId);
    return w && w.status !== 'running' ? w : null;
  }, 'Connect worker completion harvest after peer reconnect');

  assert.equal(recovered.status, 'completed', `expected completed worker after reconnect, got ${recovered.status}: ${recovered.error || ''}`);
  assert.equal(broker.submits.length, 1, 'remote worker was reattached/harvested, NOT duplicated');
});

test('B4: restricted scoped workspace with Windows Connect path survives hub restart reconnect without false permission-removed', { timeout: 90_000 }, async (t) => {
  const { broker, dir, leadId, defer } = await createInterruptedConnectLead(t, {
    folder: FOLDER_WIN,
    platform: 'win32',
    restricted: true,
  });
  broker.setContractStatus('fc_grace_1', 'cancelled');
  broker.setDevice({ state: 'connecting', workAllowed: false });

  const hub = createHarnessServer(hubOptions(dir, broker, { resourceCheckIntervalMs: 50, remoteProbeIntervalMs: 250 }));
  defer(() => hub.close());
  const { url } = await hub.listen();

  await until(async () => {
    const lead = await leadOf(url, leadId);
    if (removedNotice(lead)) throw new Error('Scoped Windows Connect lead falsely aborted with permission-removed');
    return head(lead)?.statusLine === WAITING;
  }, 'scoped Windows lead waiting during connecting state');

  broker.setDevice({ state: 'connected', workAllowed: true });
  const done = await until(async () => {
    const lead = await leadOf(url, leadId);
    return broker.submits.length >= 2 && lead.status === 'ready' && queued(lead) === 0 ? lead : null;
  }, 'scoped Windows lead continuation completion');

  assert.equal(removedNotice(done), false);
  assert.equal(broker.submits.length, 2);
});

test('B4: genuinely removed workspace permission for a paired Connect computer still skips cleanly', { timeout: 90_000 }, async (t) => {
  const { broker, dir, leadId, defer } = await createInterruptedConnectLead(t);
  const saved = readSaved(dir);
  const ws = saved.workspaces.find((w) => w.id === 'ws-grace');
  ws.computers = ws.computers.map((m) => (m.computerId === PAIR ? { ...m, allowWorkers: false } : m));
  if (Array.isArray(ws.allowedWorkerComputers)) ws.allowedWorkerComputers = ws.allowedWorkerComputers.filter((id) => id !== PAIR);
  fs.writeFileSync(stateFile(dir), JSON.stringify(saved));
  fs.rmSync(stateFile(dir) + '.bak', { force: true });

  const hub = createHarnessServer(hubOptions(dir, broker, { resourceCheckIntervalMs: 50 }));
  defer(() => hub.close());
  const { url } = await hub.listen();

  const skipped = await until(async () => {
    const lead = await leadOf(url, leadId);
    return removedNotice(lead) ? lead : null;
  }, 'genuine permission-removed skip notice');

  assert.equal(queued(skipped), 0);
  assert.equal(broker.submits.length, 1, 'revoked computer never re-executes saved turn');
});
