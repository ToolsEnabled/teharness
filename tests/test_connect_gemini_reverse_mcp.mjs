import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { createConnectHub } from '../server/lib/connect-hub.mjs';
import {
  createGuestWorkTransport,
  KNOWLEDGE_UNAVAILABLE_CODE,
} from '../server/vendor/fleet/connected-computer/guest-connected-work.mjs';

const PAIR = 'pair-33333333333333333333333333333333';
const FOLDER = 'C:\\Work';

function mkTemp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeBroker(control) {
  const computersNow = () => [{
    pairId: PAIR,
    computerId: 'device-win-d297',
    name: 'WIN-D297',
    platform: 'win32',
    state: 'connected',
    allowWorkers: true,
    workAllowed: true,
    folder: FOLDER,
    clis: control.clis || ['codex', 'agy'],
  }];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch {}
      res.setHeader('content-type', 'application/json');
      if (body.op === 'probe') {
        control.probeCount = (control.probeCount || 0) + 1;
        if (control.failProbe) {
          res.statusCode = 502;
          res.end(JSON.stringify({ ok: false, error: 'probe_failed' }));
          return;
        }
        res.end(JSON.stringify({
          ok: true,
          value: {
            platform: 'win32',
            arch: 'x64',
            cliCapabilities: { codex: true, gemini: true },
            ...(control.reverseMcpCapabilities !== undefined ? { reverseMcpCapabilities: control.reverseMcpCapabilities } : {}),
            resources: { totalMemBytes: 32e9, availMemBytes: 24e9, cpuCount: 16, cpuBusyPercent: 3.0, load1m: 0.2, freeDiskBytes: 200e9 },
          },
        }));
        return;
      }
      res.end(JSON.stringify({ ok: true, value: { computers: computersNow() } }));
    });
  });
  return server;
}

function makeTransport() {
  const submits = [];
  let seq = 0;
  return {
    submits,
    async call(pairId, method, args = {}, options = {}) {
      if (method === 'submit') {
        const id = `fc_d297_${++seq}`;
        submits.push({
          pairId,
          id,
          provider: args.contract?.provider || null,
          knowledge: Boolean(options.workerMcpCatalog),
          remoteMcpCapabilities: options.remoteMcpCapabilities || null,
        });
        return { contractId: id, status: 'in_progress', revision: 1, execution: { status: 'running' } };
      }
      if (method === 'inspect') {
        return {
          contractId: args.contractId,
          status: 'completed',
          revision: 2,
          execution: { status: 'succeeded', lastProgressText: 'D297_DONE' },
          result: { summary: 'D297_DONE' },
        };
      }
      if (method === 'cancel') return { contractId: args.contractId, status: 'cancelled', revision: 3 };
      return { ok: true };
    },
  };
}

async function openHub(stateDir, broker, transport) {
  const tokenFile = path.join(stateDir, 'bridge.token');
  if (!fs.existsSync(tokenFile)) fs.writeFileSync(tokenFile, 'tok', { mode: 0o600 });
  const hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    execMode: 'live-cli',
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    connectConfig: { brokerUrl: `http://127.0.0.1:${broker.address().port}`, tokenFile },
    tesiProfile: null,
    directConnectWorkTransport: transport,
    sampleResources: () => ({ availableBytes: 8e9, totalBytes: 16e9, load1m: 1.0, cores: 16, cpuBusyPercent: 10.0 }),
    probeRemoteResources: async () => ({ availableBytes: 20e9, totalBytes: 32e9, load1m: 0.2, cores: 16, cpuBusyPercent: 2.0 }),
  });
  const { url } = await hub.listen();
  const send = async (method, p, body) => {
    const r = await fetch(`${url}${p}`, {
      method,
      headers: { 'content-type': 'application/json', origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: r.status, json: await r.json() };
  };
  return { hub, url, get: (p) => send('GET', p), post: (p, b) => send('POST', p, b) };
}

async function waitFor(fn, timeoutMs, label) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const val = await fn();
    if (val) return val;
    await sleep(40);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function setupWinWorkspace(api, { refreshResources = false } = {}) {
  const settings = await api.post('/api/settings', { fleetMode: 'normal', automaticComputeManagement: true });
  assert.equal(settings.status, 200, JSON.stringify(settings.json).slice(0, 300));
  if (refreshResources) {
    assert.equal((await api.get('/api/computers/resources?refresh=1')).status, 200);
  } else {
    // Discover connected computers via /api/connected-computers WITHOUT probing resources first
    await waitFor(async () => {
      const r = await api.get('/api/connected-computers');
      return (r.json?.devices || []).find((d) => d.id === PAIR) || null;
    }, 10_000, 'connected Windows computer discovery');
  }
  const ws = await api.post('/api/workspaces', {
    action: 'upsert',
    id: 'ws-win-d297',
    name: 'Win D297',
    computerId: PAIR,
    path: FOLDER,
    computers: [{ computerId: PAIR, allowWorkers: true }],
    folders: [{ computerId: PAIR, path: FOLDER }],
    knowledgeMode: 'isolated',
  });
  assert.equal(ws.status, 200, JSON.stringify(ws.json).slice(0, 300));
}

async function runAntigravityTurn(api, transport, name) {
  const created = await api.post('/api/leads', {
    name,
    provider: 'antigravity',
    workspaceId: 'ws-win-d297',
    computerId: PAIR,
    workspace: FOLDER,
    pinComputer: true,
  });
  assert.equal(created.status, 201, JSON.stringify(created.json).slice(0, 400));
  const leadId = created.json.lead.id;
  const before = transport.submits.length;
  assert.equal((await api.post(`/api/leads/${leadId}/message`, { text: 'DONE: check reverse MCP', mode: 'work' })).status, 200);
  await waitFor(async () => {
    const lead = (await api.get(`/api/leads/${leadId}`)).json?.lead;
    const msgs = (await api.get(`/api/leads/${leadId}/messages?limit=20`)).json?.messages || [];
    const asst = [...msgs].reverse().find((m) => m.role === 'assistant');
    return lead && lead.status !== 'working' && /D297_DONE/.test(asst?.text || '') ? lead : null;
  }, 30_000, `${name} completion`);
  return transport.submits[before];
}

test('cold-start Windows Antigravity lead probes reverseMcpCapabilities without prior /api/computers/resources refresh, and downgrade clears cache immediately', { timeout: 60_000 }, async () => {
  const stateDir = mkTemp('th-d297-cold-');
  const control = { clis: ['codex', 'agy'], reverseMcpCapabilities: { gemini: true }, probeCount: 0 };
  const broker = makeBroker(control);
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  const transport = makeTransport();
  let api = null;
  try {
    api = await openHub(stateDir, broker, transport);
    // Deliberately DO NOT call /api/computers/resources?refresh=1 before the first turn.
    await setupWinWorkspace(api, { refreshResources: false });
    const submit = await runAntigravityTurn(api, transport, 'Cold-start Win Antigravity');
    assert.ok(control.probeCount >= 1, 'hub must probe fresh reverseMcpCapabilities on cold Windows Antigravity turn');
    assert.ok(['gemini', 'antigravity'].includes(submit.provider), JSON.stringify(submit));
    assert.equal(submit.knowledge, true);
    assert.deepEqual(submit.remoteMcpCapabilities, { gemini: true });

    // Downgrade runtime (no reverseMcpCapabilities) + refresh resources: stale { gemini: true } MUST clear immediately!
    delete control.reverseMcpCapabilities;
    assert.equal((await api.get('/api/computers/resources?refresh=1')).status, 200);
    const afterDowngrade = await runAntigravityTurn(api, transport, 'Downgraded Win Antigravity');
    assert.equal(afterDowngrade.provider, 'codex', `downgraded Windows runtime must fail over immediately: ${JSON.stringify(afterDowngrade)}`);
    assert.equal(afterDowngrade.knowledge, true);
    assert.equal(afterDowngrade.remoteMcpCapabilities, null);
  } finally {
    if (api) await api.hub.close().catch(() => {});
    broker.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('failed cold probe on Windows Antigravity never infers reverseMcpCapabilities and fails over with Knowledge', { timeout: 60_000 }, async () => {
  const stateDir = mkTemp('th-d297-failprobe-');
  const control = { clis: ['codex', 'agy'], failProbe: true, probeCount: 0 };
  const broker = makeBroker(control);
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  const transport = makeTransport();
  let api = null;
  try {
    api = await openHub(stateDir, broker, transport);
    await setupWinWorkspace(api, { refreshResources: false });
    const submit = await runAntigravityTurn(api, transport, 'Unreachable probe Win Antigravity');
    // Under teharness-fleet-routing:D13 & D341 neutral alphabetical fallback (when Alt+A has no accounts),
    // failed probe fails over to 'claude' (first non-antigravity in ['antigravity', 'claude', 'codex', 'grok']).
    assert.equal(submit.provider, 'claude', JSON.stringify(submit));
    assert.equal(submit.knowledge, true);
    assert.equal(submit.remoteMcpCapabilities, null);
  } finally {
    if (api) await api.hub.close().catch(() => {});
    broker.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('connectHub.devices() projects literal reverseMcpCapabilities and drops invalid values', async () => {
  const stateDir = mkTemp('th-d297-hubproj-');
  try {
    const probesByPair = {
      'pair-good': { name: 'Win2127', allowWork: true, platform: 'win32', clis: ['agy', 'codex'], reverseMcpCapabilities: { gemini: true, ignored: 'yes', bad: false } },
      'pair-old': { name: 'Win2125', allowWork: true, platform: 'win32', clis: ['agy', 'codex'] },
    };
    const fakeHost = {
      self: { relayUrl: 'wss://relay.example/v1/rendezvous' },
      async start() {},
      async stop() {},
      async refreshPeers() {},
      peers: () => [
        { relayPairId: 'pair-good', peerDeviceId: 'dev-1', state: 'connected' },
        { relayPairId: 'pair-old', peerDeviceId: 'dev-2', state: 'connected' },
      ],
      async probe(id) { return probesByPair[id]; },
    };
    fs.writeFileSync(path.join(stateDir, 'device.json'), JSON.stringify({
      pairId: 'pair-11111111111111111111111111111111',
      deviceId: 'dev-111111111111111111111111',
      deviceToken: 'dt_' + 'a'.repeat(44),
      accountId: 'acc',
    }), { mode: 0o600 });
    const hub = createConnectHub({
      stateDir,
      getConnectConfig: () => ({ enabled: true, mode: 'managed' }),
      hostFactory: () => fakeHost,
    });
    await hub.sync();
    const devs = await hub.devices();
    const good = devs.find((d) => d.id === 'pair-good');
    const old = devs.find((d) => d.id === 'pair-old');
    assert.deepEqual(good?.reverseMcpCapabilities, { gemini: true });
    assert.equal(old?.reverseMcpCapabilities, undefined);
    await hub.stop();
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('guest-connected-work enforces win32_gemini_mcp_unsupported unless remoteMcpCapabilities.gemini === true', async () => {
  const stateDir = mkTemp('th-d297-guest-');
  const regFile = path.join(stateDir, 'registry.json');
  const tokenFile = path.join(stateDir, 'token');
  fs.writeFileSync(tokenFile, 'test-token\n', { mode: 0o600 });
  fs.writeFileSync(regFile, JSON.stringify({
    computers: [{ connectedPairId: PAIR, platform: 'win32', name: 'WIN-D297' }],
  }));
  const sent = [];
  const broker = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch {}
      sent.push({ url: req.url, body });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, value: { contractId: 'fc_guest_1', status: 'in_progress' } }));
    });
  });
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  try {
    const brokerUrl = `http://127.0.0.1:${broker.address().port}`;
    const transport = createGuestWorkTransport({
      brokerUrl,
      tokenFile,
      registryFile: regFile,
      knowledgePolicy: 'strict',
    });
    const contract = { provider: 'gemini', objective: 'test', scope: { folder: FOLDER, access: 'read-write' } };

    // Without remoteMcpCapabilities: strictly refused BEFORE hitting broker
    await assert.rejects(
      () => transport.call(PAIR, 'submit', { idempotencyKey: 'k1', contract }, {
        workerMcpCatalog: { tesi_toolkits: { command: process.execPath, args: [] } },
      }),
      (err) => err?.code === KNOWLEDGE_UNAVAILABLE_CODE && /win32_gemini_mcp_unsupported/.test(err.message),
    );
    assert.equal(sent.length, 0, 'strict refusal must not contact broker');

    // With remoteMcpCapabilities: { gemini: false }: still strictly refused
    await assert.rejects(
      () => transport.call(PAIR, 'submit', { idempotencyKey: 'k2', contract }, {
        remoteMcpCapabilities: { gemini: false },
        workerMcpCatalog: { tesi_toolkits: { command: process.execPath, args: [] } },
      }),
      (err) => err?.code === KNOWLEDGE_UNAVAILABLE_CODE && /win32_gemini_mcp_unsupported/.test(err.message),
    );
    assert.equal(sent.length, 0);

    // With remoteMcpCapabilities: { gemini: true } and pre-attached mcpRunId: passes win32 guard!
    const okRes = await transport.call(PAIR, 'submit', { idempotencyKey: 'k3', contract, mcpRunId: 'wrun_explicit_1' }, {
      remoteMcpCapabilities: { gemini: true },
    });
    assert.equal(okRes.contractId, 'fc_guest_1');
    assert.equal(sent.length, 1);
  } finally {
    broker.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Windows Antigravity delegated worker carries Knowledge when probed capable, and substitutes codex when not', { timeout: 60_000 }, async () => {
  const stateDir = mkTemp('th-d297-worker-');
  const control = { clis: ['codex', 'agy'], probeCount: 0 };
  const broker = makeBroker(control);
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  const transport = makeTransport();
  let api = null;
  try {
    api = await openHub(stateDir, broker, transport);
    await setupWinWorkspace(api, { refreshResources: true });
    const created = await api.post('/api/leads', {
      name: 'Worker host lead',
      provider: 'codex',
      workspaceId: 'ws-win-d297',
      computerId: PAIR,
      workspace: FOLDER,
      pinComputer: true,
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const leadId = created.json.lead.id;

    // 1. Without reverseMcpCapabilities: Antigravity worker substitutes codex with Knowledge.
    const beforeOld = transport.submits.length;
    const dispOld = await api.post(`/api/leads/${leadId}/dispatch-worker`, {
      computerId: PAIR,
      provider: 'antigravity',
      mode: 'READ',
      objective: 'DONE: older runtime worker',
    });
    assert.equal(dispOld.status, 201, JSON.stringify(dispOld.json));
    await waitFor(() => transport.submits.length > beforeOld, 15_000, 'older worker submit');
    assert.equal(transport.submits[beforeOld].provider, 'codex', JSON.stringify(transport.submits[beforeOld]));
    assert.equal(transport.submits[beforeOld].knowledge, true);

    // 2. With reverseMcpCapabilities: { gemini: true }: Antigravity worker runs on Antigravity/Gemini with Knowledge!
    control.reverseMcpCapabilities = { gemini: true };
    const beforeNew = transport.submits.length;
    const dispNew = await api.post(`/api/leads/${leadId}/dispatch-worker`, {
      computerId: PAIR,
      provider: 'antigravity',
      mode: 'READ',
      objective: 'DONE: capable runtime worker',
    });
    assert.equal(dispNew.status, 201, JSON.stringify(dispNew.json));
    await waitFor(() => transport.submits.length > beforeNew, 15_000, 'capable worker submit');
    assert.ok(['gemini', 'antigravity'].includes(transport.submits[beforeNew].provider), JSON.stringify(transport.submits[beforeNew]));
    assert.equal(transport.submits[beforeNew].knowledge, true);
    assert.deepEqual(transport.submits[beforeNew].remoteMcpCapabilities, { gemini: true });
  } finally {
    if (api) await api.hub.close().catch(() => {});
    broker.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
