import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import { scrubEnvForSubscriptionCli } from '../server/lib/safety-guard.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { readOperatorToken, ensureWorkspaceAdminToken, WORKSPACE_ADMIN_TOKEN_HEADER } from '../server/lib/operator-auth.mjs';
import { launchCapacity } from '../web/launch-capacity.js';

const require = createRequire(import.meta.url);

function mkTemp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeBroker({ computers, probeByPair = {}, onMutation }) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch {}
      if (req.method === 'POST') onMutation?.({ path: url.pathname, body });
      res.setHeader('content-type', 'application/json');
      if (url.pathname === '/v1/device/call' && body.op === 'status') {
        res.end(JSON.stringify({ ok: true, value: { computers } }));
        return;
      }
      if (url.pathname === '/v1/device/call' && body.op === 'probe') {
        const probe = probeByPair[body.pairId];
        res.end(JSON.stringify(probe ? { ok: true, value: probe } : { ok: false, error: 'viewer_only' }));
        return;
      }
      res.end(JSON.stringify({ ok: true, value: { computers } }));
    });
  });
  return server;
}

test('1. scrubEnvForSubscriptionCli strips Connect broker credentials so spawned CLIs cannot touch the live broker', () => {
  const scrubbed = scrubEnvForSubscriptionCli({
    PATH: '/usr/bin',
    HOME: '/tmp/home',
    TEHARNESS_HUB_URL: 'http://127.0.0.1:45289',
    TEHARNESS_CONNECT_BROKER_URL: 'http://127.0.0.1:45156/',
    TEHARNESS_CONNECT_TOKEN_FILE: '/tmp/fake/bridge.token',
    TEHARNESS_CONNECT_WORKSPACE_ID: 'ws-live',
    TEHARNESS_CONNECT_WORKSPACE_IDS: 'ws-live,ws-two',
  });
  assert.equal(scrubbed.PATH, '/usr/bin');
  assert.equal(scrubbed.TEHARNESS_CONNECT_BROKER_URL, undefined);
  assert.equal(scrubbed.TEHARNESS_CONNECT_TOKEN_FILE, undefined);
  assert.equal(scrubbed.TEHARNESS_CONNECT_WORKSPACE_ID, undefined);
  assert.equal(scrubbed.TEHARNESS_CONNECT_WORKSPACE_IDS, undefined);
  assert.equal(scrubbed.TEHARNESS_HUB_URL, undefined);
});

test('2. createHarnessServer under node --test ignores ambient TEHARNESS_CONNECT_BROKER_URL and never mutates live broker', async () => {
  const tmpState = mkTemp('th-connect-iso-');
  const tokenFile = path.join(tmpState, 'bridge.token');
  fs.writeFileSync(tokenFile, 'test-secret-token', { mode: 0o600 });
  const hits = [];
  const broker = makeFakeBroker({
    computers: [
      { pairId: 'pair-11111111111111111111111111111111', computerId: 'device-live-desktop', name: 'Desktop-Host', platform: 'linux', state: 'connected', allowWorkers: true, workAllowed: true },
    ],
    onMutation: (ev) => hits.push(ev),
  });
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  const brokerUrl = `http://127.0.0.1:${broker.address().port}`;
  const prevUrl = process.env.TEHARNESS_CONNECT_BROKER_URL;
  const prevTok = process.env.TEHARNESS_CONNECT_TOKEN_FILE;
  process.env.TEHARNESS_CONNECT_BROKER_URL = brokerUrl;
  process.env.TEHARNESS_CONNECT_TOKEN_FILE = tokenFile;
  let hub = null;
  try {
    hub = createHarnessServer({
      host: '127.0.0.1',
      port: 0,
      stateDir: tmpState,
      execMode: 'preview',
      disableExternalPasskeyRelay: true,
      operatorAuth: 'required',
    });
    const { url } = await hub.listen();
    const res = await fetch(`${url}/api/computers`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json', origin: url,
        authorization: `Bearer ${readOperatorToken(fs.realpathSync(tmpState))}`,
        [WORKSPACE_ADMIN_TOKEN_HEADER]: ensureWorkspaceAdminToken(fs.realpathSync(tmpState)),
      },
      body: JSON.stringify({ action: 'set-allow-workers', id: 'pair-11111111111111111111111111111111', allowWorkers: false }),
    });
    assert.ok(res.status >= 200);
    assert.equal(hits.length, 0, `Test hub must NEVER hit ambient Connect broker; got ${JSON.stringify(hits)}`);
  } finally {
    if (prevUrl === undefined) delete process.env.TEHARNESS_CONNECT_BROKER_URL;
    else process.env.TEHARNESS_CONNECT_BROKER_URL = prevUrl;
    if (prevTok === undefined) delete process.env.TEHARNESS_CONNECT_TOKEN_FILE;
    else process.env.TEHARNESS_CONNECT_TOKEN_FILE = prevTok;
    if (hub) await hub.close().catch(() => {});
    broker.close();
    fs.rmSync(tmpState, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('3. fleet-hub-budget and contract routing never poison claims with MAX_SAFE_INTEGER and release paused routes on startup', () => {
  const root = mkTemp('th-budget-fix-');
  const { createHubBudget } = require('../server/vendor/fleet/runtime/src/lib/fleet-hub-budget.js');
  const { createContractRouter } = require('../server/vendor/fleet/runtime/src/lib/fleet-v5-contract-routing.js');
  try {
    const budget = createHubBudget(root);
    budget.configure({ mode: 'normal', customLimit: null, maxAgents: null, limits: { normal: null, extra: null, max: null } });

    fs.writeFileSync(
      path.join(root, 'hub-budget-claims.json'),
      JSON.stringify([{ key: 'routed:fc_legacy_paused', count: Number.MAX_SAFE_INTEGER }]),
      { mode: 0o600 }
    );

    const before = budget.preview();
    assert.ok(before.used < 1000, `Poisoned claim must be sanitized, got used=${before.used}`);

    const mem = new Map();
    const store = {
      memoryKeys: ({ namespace, prefix }) => [...mem.keys()]
        .filter((k) => k.startsWith(`${namespace}:${prefix}`))
        .map((k) => k.slice(namespace.length + 1)),
      getMemory: ({ namespace, key }) => mem.get(`${namespace}:${key}`) || null,
      setMemory: ({ namespace, key, value }) => {
        const entry = { value, revision: 1 };
        mem.set(`${namespace}:${key}`, entry);
        return { entry };
      },
    };
    const crypto = require('node:crypto');
    const prefix = `${crypto.createHash('sha256').update('test-tree').digest('hex').slice(0, 24)}-`;
    mem.set(`fleet.v5.contract-routes:${prefix}submission-paused`, {
      revision: 1,
      value: {
        schema: 1,
        contractId: 'fc_legacy_paused',
        computerId: 'device-remote-workstation',
        inputDigest: 'abc',
        phase: 'confirmed',
        pending: null,
        lastKnown: { contractId: 'fc_legacy_paused', revision: 2, status: 'paused' },
      },
    });
    mem.set(`fleet.v5.contract-routes:${prefix}submission-active`, {
      revision: 1,
      value: {
        schema: 1,
        contractId: 'fc_active_no_res',
        computerId: 'device-remote-workstation',
        inputDigest: 'def',
        phase: 'confirmed',
        pending: null,
        lastKnown: { contractId: 'fc_active_no_res', revision: 1, status: 'running' },
      },
    });

    createContractRouter({
      store,
      treeKey: 'test-tree',
      computerId: 'local-hub',
      local: { submit: async () => ({}), inspect: async () => ({}), options: async () => ({}) },
      transport: { list: async () => [], call: async () => ({}) },
      hubBudget: budget,
      placement: null,
    });

    const claimsAfter = JSON.parse(fs.readFileSync(path.join(root, 'hub-budget-claims.json'), 'utf8'));
    assert.equal(claimsAfter.some((c) => c.key === 'routed:fc_legacy_paused'), false, 'paused route durable claim must be released on startup');
    const activeClaim = claimsAfter.find((c) => c.key === 'routed:fc_active_no_res');
    assert.ok(activeClaim && activeClaim.count === 1, `active route without reservation must claim 1, got ${JSON.stringify(activeClaim)}`);
    assert.equal(claimsAfter.some((c) => c.count >= 1000000), false, 'no MAX_SAFE_INTEGER claim may ever be written');

    budget.release('routed:fc_active_no_res');
    budget.configure({ mode: 'native', customLimit: null, maxAgents: 1, limits: { normal: null, extra: null, max: null } });
    const admitted = budget.claim('connect:w_test', { nativeFallback: true });
    assert.equal(admitted.admit, true, `nativeFallback Connect worker must be admitted; got ${JSON.stringify(admitted)}`);
    budget.release('connect:w_test');
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('4. /api/fleet/placement works for remote-only workspaces and remote CPU-blocked spillover holds live slot on Connect host', async () => {
  const tmpState = mkTemp('th-remote-ws-');
  const pairWin = 'pair-22222222222222222222222222222222';
  const pairDesk = 'pair-33333333333333333333333333333333';
  const pairView = 'pair-44444444444444444444444444444444';

  const submittedDirect = [];
  let releaseWorker = null;
  const directConnectWorkTransport = {
    async call(pairId, method, args) {
      if (method === 'submit') {
        submittedDirect.push({ pairId, args });
        return { contractId: 'fc_direct_win_1', status: 'running', revision: 1 };
      }
      if (method === 'inspect') {
        if (!releaseWorker) {
          return { contractId: 'fc_direct_win_1', status: 'running', revision: 1 };
        }
        return {
          contractId: 'fc_direct_win_1',
          status: 'completed',
          revision: 2,
          summary: 'Executed on WORK-WIN',
          tasks: [{ id: 't1', status: 'completed', output: 'WORK_WIN_OK' }],
        };
      }
      if (method === 'cancel') return { contractId: 'fc_direct_win_1', status: 'cancelled' };
      return {};
    },
  };

  let hub = null;
  try {
    const tokenFile = path.join(tmpState, 'bridge.token');
    fs.writeFileSync(tokenFile, 'tok', { mode: 0o600 });
    const mockComputers = [
      {
        pairId: pairWin,
        computerId: 'device-win-workstation',
        name: 'WORK-WIN',
        platform: 'win32',
        state: 'connected',
        allowWorkers: true,
        workAllowed: true,
        folder: 'C:\\Work',
        clis: ['claude', 'codex', 'grok', 'agy'],
      },
      {
        pairId: pairDesk,
        computerId: 'device-linux-desktop',
        name: 'WORK-LINUX',
        platform: 'linux',
        state: 'connected',
        allowWorkers: true,
        workAllowed: true,
        folder: '/home/user/Work',
        clis: ['claude', 'codex', 'grok', 'agy'],
      },
      {
        pairId: pairView,
        computerId: 'device-view-tablet',
        name: 'VIEW-TABLET',
        platform: 'linux',
        state: 'connected',
        allowWorkers: false,
        workAllowed: false,
        folder: '',
        clis: [],
      },
    ];
    const probeByPair = {
      [pairWin]: {
        platform: 'win32',
        arch: 'x64',
        cliCapabilities: { claude: true, codex: true, grok: true, gemini: true },
        resources: { totalMemBytes: 32e9, availMemBytes: 24e9, cpuCount: 16, cpuBusyPercent: 2.0, load1m: 0.2, freeDiskBytes: 200e9 },
      },
      [pairDesk]: {
        platform: 'linux',
        arch: 'x64',
        cliCapabilities: { claude: true, codex: true, grok: true, gemini: true },
        resources: { totalMemBytes: 32e9, availMemBytes: 20e9, cpuCount: 8, cpuBusyPercent: 88.0, load1m: 6.8, freeDiskBytes: 200e9 },
      },
    };
    const broker = makeFakeBroker({ computers: mockComputers, probeByPair });
    await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
    const brokerUrl = `http://127.0.0.1:${broker.address().port}`;

    try {
      hub = createHarnessServer({
        host: '127.0.0.1',
        port: 0,
        stateDir: tmpState,
        execMode: 'live-cli',
        enableFleetHub: false,
        disableExternalPasskeyRelay: true,
        connectConfig: { brokerUrl, tokenFile },
        tesiProfile: null,
        operatorAuth: 'required',
        directConnectWorkTransport,
        sampleResources: () => ({ availableBytes: 8e9, totalBytes: 16e9, load1m: 1.0, cores: 16, cpuBusyPercent: 75.0 }),
        probeRemoteResources: async () => ({ availableBytes: 20e9, totalBytes: 32e9, load1m: 6.8, cores: 8, cpuBusyPercent: 88.0 }),
      });
      const { url } = await hub.listen();
      const authHeaders = {
        authorization: `Bearer ${readOperatorToken(fs.realpathSync(tmpState))}`,
        [WORKSPACE_ADMIN_TOKEN_HEADER]: ensureWorkspaceAdminToken(fs.realpathSync(tmpState)),
      };
      const post = async (p, body) => {
        const r = await fetch(`${url}${p}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: url, ...authHeaders },
          body: JSON.stringify(body),
        });
        return { status: r.status, json: await r.json() };
      };
      const get = async (p) => {
        const r = await fetch(`${url}${p}`, { headers: { origin: url, ...authHeaders } });
        return { status: r.status, json: await r.json() };
      };

      await post('/api/settings', { fleetMode: 'normal', automaticComputeManagement: true, maxCpuPercent: 60 });

      const probed = await get('/api/computers/resources?refresh=1');
      assert.equal(probed.status, 200);

      await post('/api/computers', { action: 'upsert', name: 'WORK-LINUX', sshTarget: 'work-linux.example' });

      const wsWin = await post('/api/workspaces', {
        action: 'upsert',
        id: 'ws-win-only',
        name: 'Windows Only',
        computerId: pairWin,
        path: 'C:\\Work',
        computers: [
          { computerId: pairWin, allowWorkers: true },
          { computerId: pairView, allowWorkers: false },
        ],
        folders: [{ computerId: pairWin, path: 'C:\\Work' }],
      });
      assert.equal(wsWin.status, 200, `ws-win-only upsert failed: ${JSON.stringify(wsWin.json)}`);
      const wsLin = await post('/api/workspaces', {
        action: 'upsert',
        id: 'ws-linux-only',
        name: 'Linux Only',
        computerId: pairDesk,
        path: '/home/user/Work',
        computers: [{ computerId: pairDesk, allowWorkers: true }],
        folders: [{ computerId: pairDesk, path: '/home/user/Work' }],
      });
      assert.equal(wsLin.status, 200, `ws-linux-only upsert failed: ${JSON.stringify(wsLin.json)}`);
      const wsSh = await post('/api/workspaces', {
        action: 'upsert',
        id: 'ws-shared',
        name: 'Shared Work',
        computerId: 'local',
        path: tmpState,
        computers: [
          { computerId: 'local', allowWorkers: true },
          { computerId: pairWin, allowWorkers: true },
          { computerId: pairDesk, allowWorkers: true },
          { computerId: 'work-linux', allowWorkers: true },
        ],
        folders: [
          { computerId: 'local', path: tmpState },
          { computerId: pairWin, path: 'C:\\Work' },
          { computerId: pairDesk, path: '/home/user/Work' },
        ],
      });
      assert.equal(wsSh.status, 200, `ws-shared upsert failed: ${JSON.stringify(wsSh.json)}`);

      const plcWin = await get('/api/fleet/placement?workspaceId=ws-win-only');
      assert.equal(plcWin.status, 200);
      assert.equal(plcWin.json.chosenComputerId, pairWin, `ws-win-only must choose ${pairWin}, got ${JSON.stringify(plcWin.json)}`);
      assert.equal(plcWin.json.folder, 'C:\\Work');

      const plcLinux = await get('/api/fleet/placement?workspaceId=ws-linux-only');
      assert.equal(plcLinux.status, 200);
      assert.equal(plcLinux.json.chosenComputerId, pairDesk, `ws-linux-only must choose ${pairDesk}, got ${JSON.stringify(plcLinux.json)}`);

      const stBefore = (await get('/api/state')).json;
      const launchIds = (stBefore.launchStatus?.computers || []).map((c) => c.id);
      assert.ok(launchIds.includes(pairWin), `launchStatus.computers must include ${pairWin}, got ${JSON.stringify(launchIds)}`);
      assert.ok(launchIds.includes(pairDesk), `launchStatus.computers must include ${pairDesk}, got ${JSON.stringify(launchIds)}`);

      const createdLead = await post('/api/leads', {
        name: 'Busy Linux Lead',
        provider: 'claude',
        workspaceId: 'ws-shared',
        computerId: 'work-linux',
        workspace: '/home/user/Work',
      });
      assert.equal(createdLead.status, 201);
      const leadId = createdLead.json.lead.id;

      const dispatched = await post(`/api/leads/${leadId}/dispatch-worker`, {
        objective: 'Check spillover to idle Windows workstation',
        computerId: 'work-linux',
        folder: '/home/user/Work',
        mode: 'READ',
      });
      assert.equal(dispatched.status, 201, `Expected spillover dispatch 201, got ${dispatched.status}: ${JSON.stringify(dispatched.json)}`);
      assert.equal(dispatched.json.worker.computerId, pairWin, 'Busy non-local host must spill to idle Connect workstation');
      assert.equal(dispatched.json.worker.folder, 'C:\\Work', 'Spilled worker must use target workstation folder');

      const stRunning = (await get('/api/state')).json;
      const winSlots = (stRunning.launchStatus?.slots || []).filter((s) => s.computerId === pairWin);
      assert.equal(winSlots.length, 1, `Expected 1 live slot on ${pairWin}, got ${JSON.stringify(stRunning.launchStatus?.slots)}`);

      releaseWorker = true;
      let released = false;
      for (let i = 0; i < 40; i += 1) {
        await new Promise((r) => setTimeout(r, 150));
        const stNow = (await get('/api/state')).json;
        const still = (stNow.launchStatus?.slots || []).filter((s) => s.computerId === pairWin);
        if (still.length === 0) {
          released = true;
          break;
        }
      }
      assert.equal(released, true, 'Connect worker slot must release when worker completes');
      assert.equal(submittedDirect.length, 1);
      assert.equal(submittedDirect[0].pairId, pairWin);
    } finally {
      if (hub) await hub.close().catch(() => {});
      broker.close();
    }
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('5. launchCapacity explains connected ToolsEnabled Connect viewer-only computers instead of hiding them', () => {
  const state = {
    maxCpuPercent: 60,
    maxLoadPerCore: 1.5,
    workspaces: [
      {
        id: 'ws-desk',
        name: 'Desktop',
        computerId: 'pair-desk',
        computers: [{ computerId: 'pair-desk', allowWorkers: true }],
        allowedWorkerComputers: ['pair-desk'],
      },
    ],
    computers: [{ id: 'local', name: 'Laptop', allowWorkers: true }],
    launchStatus: {
      used: 0,
      limit: 200,
      slots: [],
      waits: [],
      computers: [{ id: 'local', name: 'Laptop', route: 'Local', status: 'online', cpuPercent: 10, loadPerCore: 0.2, admission: { '': { ok: true } } }],
    },
  };
  const connected = [
    { id: 'local', ids: ['local'], name: 'Laptop', local: true, status: 'online', online: true, allowWorkers: true, viewerOnly: false },
    { id: 'pair-desk', ids: ['pair-desk'], name: 'Desktop-Host', local: false, status: 'online', online: true, allowWorkers: false, viewerOnly: true },
  ];
  const cap = launchCapacity(state, { workspaceId: 'ws-desk' }, connected);
  assert.match(cap.summary.text, /Desktop-Host is connected via ToolsEnabled Connect \(Viewer only/i);
});
