/**
 * test_teconnect_worker_placement_parity_20261207.mjs
 *
 * Comprehensive deterministic unit & E2E tests for TEConnect worker placement,
 * peer deduplication (`pair-` / `device-` / `dev-`), provider parity (`antigravity` /
 * `claude` / `codex` / `grok` / custom CLIs + provider hold failover), cross-platform
 * folder rebasing (Linux <-> macOS <-> Windows), probe clock-skew & cache freshness,
 * in-place queue CPU spillover (`teharness:D354`), viewer-only exclusion (`allowWorkers: false`),
 * remote Connect worker `workstations` MCP reach + idempotent bridge retry (`teharness:D359`),
 * `workstationRoster` SSH+Connect deduplication, `teharness:D405` MicroVM containment,
 * and `teharness:D414` unrestricted `/goal` + zero overlay inside native `agy` `/goal`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHarnessServer } from '../server/teharness-server.mjs';
import {
  RESOURCE_MAX_AGE_MS,
  isMicroVmWorkspace,
  selectAutoLeadComputer,
  selectAutoWorkerComputer,
  toFleetResources,
} from '../server/lib/auto-worker-placement.mjs';
import {
  agyGoalDelivery,
  isProviderGoalLimitRejection,
  parseGoalCommand,
} from '../server/lib/goal-loop.mjs';

const PAIR_WIN = 'pair-11112222333344445555666677778888';
const DEV_WIN = 'device-aaaa1111bbbb2222cccc3333';
const PAIR_MAC = 'pair-22223333444455556666777788889999';
const DEV_MAC = 'device-dddd4444eeee5555ffff6666';
const PAIR_LIN = 'pair-33334444555566667777888899990000';
const DEV_LIN = 'dev-7777888899990000aaaabbbb';
const PAIR_VIEWER = 'pair-99998888777766665555444433332222';
const DEV_VIEWER = 'device-000099998888777766665555';

const WIN_DIR = 'C:\\Users\\alice\\Work';
const MAC_DIR = '/Users/alice/Work';
const LIN_DIR = '/srv/alice/Work';

function rmSafe(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

test('1. Unit: toFleetResources clamps positive remote clock skew, guards null/zero measuredAtMs, and floors short peer maxAgeMs', () => {
  const nowMs = 1_800_000_000_000;

  // Remote Windows NTP clock +4.5s ahead of hub must NOT produce negative ageMs (AGE_UNKNOWN)
  const skewed = toFleetResources({
    cpuCount: 16,
    cpuBusyPercent: 4.2,
    totalMemBytes: 32 * 1024 ** 3,
    availMemBytes: 20 * 1024 ** 3,
    measuredAtMs: nowMs + 4500,
    maxAgeMs: 10_000, // short 10s peer sampler maxAgeMs must floor to RESOURCE_MAX_AGE_MS
  }, nowMs);
  assert.equal(skewed.measuredAtMs, nowMs);
  assert.equal(skewed.maxAgeMs, RESOURCE_MAX_AGE_MS);
  assert.equal(skewed.cpu.busyPercent, 4.2);
  assert.equal(skewed.cpu.logicalProcessors, 16);

  // Null or 0 measuredAtMs must fall back to nowMs instead of 0 (epoch STALE_AGE_EXCEEDS_MAX)
  const nullTs = toFleetResources({
    cores: '8',
    load1m: 2.0,
    totalBytes: 16 * 1024 ** 3,
    availableBytes: 12 * 1024 ** 3,
    measuredAtMs: null,
  }, nowMs);
  assert.equal(nullTs.measuredAtMs, nowMs);
  assert.equal(nullTs.cpu.logicalProcessors, 8);
  assert.equal(nullTs.cpu.busyPercent, 25);
});

test('2. Unit: selectAutoWorkerComputer deduplicates split pair-*/device-*/dev-* rows, merges resourcesById, and supports all providers', () => {
  const nowMs = 1_800_000_100_000;
  const sharedWinRes = {
    cpuCount: 16,
    cpuBusyPercent: 3.1,
    totalMemBytes: 32 * 1024 ** 3,
    availMemBytes: 22 * 1024 ** 3,
    measuredAtMs: nowMs + 1500, // positive clock skew
    maxAgeMs: 10_000,           // 10s sampler tag probed 13s ago in cache
    platform: 'win32',
    clis: ['agy', 'grok'],
  };
  const evalNow = nowMs + 13_000; // 13s into 15s hub cache window (> 10s raw maxAgeMs!)

  // fleetDevices only knows device-* without clis; snapshotDevices has pair-* and dev-*; resourcesById links pair-* & device-*
  const res = selectAutoWorkerComputer({
    lead: { id: 'lead-1', workspaceId: 'ws-1', workspace: LIN_DIR },
    objective: `Audit ${LIN_DIR}/packages/core and report test coverage`,
    requestedProvider: 'agy', // alias for antigravity
    localComputerId: 'hub-linux',
    localPlatform: 'linux',
    localFolder: LIN_DIR,
    workspaceRebaseRoots: [LIN_DIR, WIN_DIR, MAC_DIR],
    nowMs: evalNow,
    fleetDevices: [
      {
        computerId: DEV_WIN,
        connectedPairId: null, // missing connectedPairId in stale row!
        label: 'Workstation-Win',
        platform: 'win32',
        folder: WIN_DIR,
        allowWorkers: true,
        policyAllowWorkers: true,
        deviceWorkAllowed: true,
        status: 'connected',
      },
      {
        computerId: DEV_VIEWER,
        connectedPairId: PAIR_VIEWER,
        label: 'Viewer-Tablet',
        platform: 'linux',
        folder: LIN_DIR,
        allowWorkers: false,
        policyAllowWorkers: false,
        deviceWorkAllowed: false,
        status: 'connected',
      },
    ],
    resourcesSnapshot: {
      devices: [
        {
          id: 'local',
          name: 'Hub-Linux',
          transport: 'local',
          platform: 'linux',
          resources: {
            cpuCount: 8,
            cpuBusyPercent: 88,
            totalMemBytes: 32 * 1024 ** 3,
            availMemBytes: 16 * 1024 ** 3,
            measuredAtMs: evalNow,
          },
        },
        {
          id: PAIR_WIN,
          name: 'Workstation-Win',
          transport: 'ToolsEnabled Connect',
          workAllowed: true,
          folder: WIN_DIR,
          platform: 'win32',
          // resources intentionally omitted on device row to prove fallback to resourcesById!
        },
        {
          id: DEV_LIN,
          connectedPairId: PAIR_LIN,
          name: 'Build-Linux',
          transport: 'ToolsEnabled Connect',
          workAllowed: true,
          folder: LIN_DIR,
          platform: 'linux',
          cliCapabilities: { gemini: true, claude: true },
          resources: {
            cpuCount: 8,
            cpuBusyPercent: 42,
            totalMemBytes: 32 * 1024 ** 3,
            availMemBytes: 20 * 1024 ** 3,
            measuredAtMs: evalNow,
          },
        },
      ],
      resourcesById: {
        [PAIR_WIN]: sharedWinRes,
        [DEV_WIN]: sharedWinRes,
      },
    },
    checkAdmission: (cid) => (cid === 'local' ? { ok: false, code: 'cpu', message: 'CPU > 60%' } : { ok: true }),
    isConnectWorkComputerEligible: (c) => Boolean(c && c.allowWorkers !== false && c.deviceWorkAllowed !== false),
    connectWorkerComputerAllowed: (_lead, c) => (
      c.allowWorkers === false
        ? { allowed: false, reason: 'viewer_only', folder: null }
        : { allowed: true, folder: c.folder }
    ),
  });

  // Zero split duplicate rows: local + Workstation-Win + Viewer-Tablet + Build-Linux = 4 candidates
  assert.equal(res.candidates.length, 4, JSON.stringify(res.candidates));
  assert.equal(res.computerId, PAIR_WIN);
  assert.equal(res.folder, WIN_DIR);
  assert.equal(res.connectComp?.computerId, DEV_WIN);
  assert.equal(res.connectComp?.connectedPairId, PAIR_WIN);
  const viewerCand = res.candidates.find((c) => c.computerId === PAIR_VIEWER);
  assert.equal(viewerCand?.eligible, false);
  assert.equal(viewerCand?.reason, 'WORKERS_DISABLED');
});

test('3. Unit: symmetric cross-OS rebasing (Windows <-> macOS <-> Linux), provider hold exclusion, and D405 MicroVM fail-closed confinement', () => {
  const nowMs = 1_800_000_200_000;
  const basePeers = [
    {
      computerId: DEV_WIN,
      connectedPairId: PAIR_WIN,
      label: 'Workstation-Win',
      platform: 'win32',
      folder: WIN_DIR,
      allowWorkers: true,
      policyAllowWorkers: true,
      deviceWorkAllowed: true,
      status: 'connected',
      clis: ['grok', 'agy'],
      resources: { cpuCount: 16, cpuBusyPercent: 4, totalMemBytes: 32 * 1024 ** 3, availMemBytes: 24 * 1024 ** 3, measuredAtMs: nowMs },
    },
    {
      computerId: DEV_MAC,
      connectedPairId: PAIR_MAC,
      label: 'Workstation-Mac',
      platform: 'darwin',
      folder: MAC_DIR,
      allowWorkers: true,
      policyAllowWorkers: true,
      deviceWorkAllowed: true,
      status: 'connected',
      clis: ['claude', 'codex', 'agy', 'grok'],
      resources: { cpuCount: 12, cpuBusyPercent: 12, totalMemBytes: 32 * 1024 ** 3, availMemBytes: 24 * 1024 ** 3, measuredAtMs: nowMs },
    },
  ];
  const snapshot = {
    devices: [
      {
        id: 'local',
        name: 'Hub-Linux',
        transport: 'local',
        platform: 'linux',
        resources: { cpuCount: 8, cpuBusyPercent: 85, totalMemBytes: 32 * 1024 ** 3, availMemBytes: 18 * 1024 ** 3, measuredAtMs: nowMs },
      },
    ],
    resourcesById: {},
  };

  // (a) Windows lead mentioning C:\Users\alice\Work\src\main.ts can place on macOS when grok is held on Windows!
  const heldOnWin = selectAutoWorkerComputer({
    lead: { id: 'lead-win', workspaceId: 'ws-cross', workspace: WIN_DIR },
    objective: `Refactor ${WIN_DIR}\\src\\main.ts and run portable node checks`,
    requestedProvider: 'grok',
    localFolder: LIN_DIR,
    workspaceRebaseRoots: [WIN_DIR, MAC_DIR, LIN_DIR],
    fleetDevices: basePeers,
    resourcesSnapshot: snapshot,
    nowMs,
    isConnectWorkComputerEligible: () => true,
    connectWorkerComputerAllowed: (_l, c) => ({ allowed: true, folder: c.folder }),
    isConnectProviderHeld: (peer, prov) => peer.connectedPairId === PAIR_WIN && prov === 'grok',
  });
  assert.equal(heldOnWin.computerId, PAIR_MAC);
  assert.equal(heldOnWin.folder, MAC_DIR);
  assert.equal(heldOnWin.candidates.find((c) => c.computerId === PAIR_WIN)?.reason, 'PROVIDER_ON_HOLD');

  // (b) macOS lead mentioning /Users/alice/Work/app/index.js places onto idle Windows peer when unheld!
  const macToWin = selectAutoWorkerComputer({
    lead: { id: 'lead-mac', workspaceId: 'ws-cross', workspace: MAC_DIR },
    objective: `Inspect ${MAC_DIR}/app/index.js and verify exports`,
    requestedProvider: 'antigravity',
    localFolder: LIN_DIR,
    workspaceRebaseRoots: [WIN_DIR, MAC_DIR, LIN_DIR],
    fleetDevices: basePeers,
    resourcesSnapshot: snapshot,
    nowMs,
    isConnectWorkComputerEligible: () => true,
    connectWorkerComputerAllowed: (_l, c) => ({ allowed: true, folder: c.folder }),
  });
  assert.equal(macToWin.computerId, PAIR_WIN);
  assert.equal(macToWin.folder, WIN_DIR);

  // (c) D405: microvm-luks2 workspace strictly stays local even when local is at capacity and peers are idle
  assert.equal(isMicroVmWorkspace({ isolationMode: 'microvm-luks2' }), true);
  assert.equal(isMicroVmWorkspace({ isolationMode: 'standard' }), false);
  const mvmWorker = selectAutoWorkerComputer({
    lead: { id: 'lead-mvm', workspaceId: 'ws-mvm', workspace: LIN_DIR },
    objective: 'Run check',
    workspaceIsolationMode: 'microvm-luks2',
    localFolder: LIN_DIR,
    fleetDevices: basePeers,
    resourcesSnapshot: snapshot,
    nowMs,
    checkAdmission: () => ({ ok: false, code: 'cpu', message: '95%' }),
    isConnectWorkComputerEligible: () => true,
    connectWorkerComputerAllowed: (_l, c) => ({ allowed: true, folder: c.folder }),
  });
  assert.equal(mvmWorker.computerId, 'local');
  assert.equal(mvmWorker.connectComp, null);
  assert.equal(mvmWorker.decision.code, 'MICROVM_CONTAINED_LOCAL_ONLY');
  assert.ok(mvmWorker.candidates.filter((c) => c.computerId !== 'local').every((c) => c.eligible === false && c.reason === 'MICROVM_LOCAL_ONLY'));

  const mvmLead = selectAutoLeadComputer({
    candidates: [
      { id: 'local', allowed: true, reachable: true, supportsProvider: true, admission: { ok: false, code: 'cpu' }, cpuPercent: 96, cores: 8 },
      { id: PAIR_WIN, allowed: true, reachable: true, supportsProvider: true, admission: { ok: true }, cpuPercent: 2, cores: 16 },
    ],
    primaryComputerId: 'local',
    mode: 'auto',
    workspaceIsolationMode: 'microvm-luks2',
  });
  assert.equal(mvmLead.computerId, 'local');
  assert.equal(mvmLead.spilled, false);
  assert.equal(mvmLead.reason, 'MICROVM_CONTAINED_LOCAL_ONLY');
});

test('4. Unit: D414 removes arbitrary 4000-char /goal cap and routes >4000-char or overlay/reach Antigravity /goal turns via agyGoalDelivery', () => {
  const longGoal = 'Verify cross-platform parity and tests. '.repeat(250); // ~10,000 chars (> 4000)
  const parsed = parseGoalCommand(`/goal ${longGoal}`);
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  assert.equal(parsed.action, 'set');
  assert.equal(parsed.objective.length, longGoal.trim().length);

  // Short standalone Antigravity goal keeps native /goal delivery
  const shortAgy = agyGoalDelivery({ slashLead: '/goal Ship the fix', trailingContext: '', objective: 'Ship the fix', turnNumber: 1 });
  assert.equal(shortAgy.kind, 'native');
  assert.equal(shortAgy.prompt, '/goal Ship the fix');

  // >4000-char or overlay/reach Antigravity goal switches to harness prompt without leading /goal
  const longAgy = agyGoalDelivery({ slashLead: `/goal ${longGoal}`, trailingContext: '', objective: longGoal, turnNumber: 1 });
  assert.equal(longAgy.kind, 'harness');
  assert.equal(longAgy.prompt.startsWith('/goal'), false);

  const reachAgy = agyGoalDelivery({ slashLead: '/goal Ship the fix', trailingContext: '[TEHarness on Hub-Linux · linux]', objective: 'Ship the fix', turnNumber: 1 });
  assert.equal(reachAgy.kind, 'harness');
  assert.equal(reachAgy.prompt.startsWith('/goal'), false);
  assert.match(reachAgy.prompt, /\[TEHarness on Hub-Linux/);
  assert.equal(isProviderGoalLimitRejection('Goal condition is limited to 4000 characters (got 10000)'), true);
});

test('5. E2E: in-place queued worker CPU spillover (preserving worker.id), remote Connect worker workstations MCP reach + idempotency + token revocation, and SSH+Connect roster deduplication', { timeout: 45_000 }, async (t) => {
  const tokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-parity-tok-'));
  const tokenFile = path.join(tokenDir, 'bridge.token');
  const token = 'parity-broker-token-20261207';
  fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });

  let winOnline = true; // Online during initial workspace enrollment, then taken offline before worker dispatch
  let localCpu = 95.0;
  let buildBoxCpu = 82.0;
  let holdRemoteWorkerFinish = true;
  const submits = [];
  const contracts = new Map();
  const openStreams = new Set();
  const muxChannels = new Map();
  let seq = 0;

  const brokerServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const send = (code, obj) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if ((req.headers.authorization || '') !== `Bearer ${token}`) return send(401, { error: 'unauthorized' });
      if (req.url === '/v1/device/events') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write('\n');
        openStreams.add(res);
        res.on('close', () => openStreams.delete(res));
        return;
      }
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      const { op, pairId, params = {} } = body;
      if (op === 'mcp.frame') {
        const ch = params.channelId;
        muxChannels.set(ch, [...(muxChannels.get(ch) || []), params.data]);
        return send(200, { ok: true, value: {} });
      }
      if (op === 'mcp.close') return send(200, { ok: true, value: {} });

      const winState = winOnline ? 'connected' : 'offline';
      const devices = [
        {
          pairId: PAIR_WIN,
          computerId: DEV_WIN,
          name: 'Workstation-Win',
          state: winState,
          allowWorkers: true,
          workAllowed: winOnline,
          folder: WIN_DIR,
          platform: 'win32',
          arch: 'x64',
          cliCapabilities: { claude: false, codex: false, grok: true, gemini: true },
          reverseMcpCapabilities: { gemini: true, grok: true },
          providerHealth: {
            grok: {
              reason: 'free_limit',
              class: 'quota',
              detail: 'Free Grok Build usage limit reached',
              until: new Date(Date.now() + 3600_000).toISOString(),
            },
          },
          resources: {
            cpuCount: 16,
            cpuBusyPercent: 3.5,
            totalMemBytes: 32 * 1024 ** 3,
            availMemBytes: 24 * 1024 ** 3,
            freeDiskBytes: 200 * 1024 ** 3,
            measuredAtMs: Date.now() + 2500, // +2.5s forward clock skew
            maxAgeMs: 10_000,
          },
        },
        {
          pairId: PAIR_LIN,
          computerId: DEV_LIN,
          name: 'Build-Box-Linux',
          state: 'connected',
          allowWorkers: true,
          workAllowed: true,
          folder: LIN_DIR,
          platform: 'linux',
          arch: 'x64',
          cliCapabilities: { claude: true, codex: true, grok: false, gemini: true },
          reverseMcpCapabilities: { gemini: true },
          resources: {
            cpuCount: 8,
            cpuBusyPercent: buildBoxCpu, // Initially 82% (> 70% cap), lowered to 20% for cross-peer workstation_run
            totalMemBytes: 32 * 1024 ** 3,
            availMemBytes: 20 * 1024 ** 3,
            freeDiskBytes: 150 * 1024 ** 3,
            measuredAtMs: Date.now(),
          },
        },
        {
          pairId: PAIR_VIEWER,
          computerId: DEV_VIEWER,
          name: 'Viewer-Surface',
          state: 'connected',
          allowWorkers: false,
          workAllowed: false,
          folder: LIN_DIR,
          platform: 'linux',
        },
      ];

      if (op === 'status') return send(200, { ok: true, value: { computers: devices } });
      if (op === 'probe') {
        const found = devices.find((d) => d.pairId === pairId);
        if (!found) return send(404, { ok: false, error: 'not_found' });
        if (!found.allowWorkers) return send(403, { ok: false, error: 'viewer_only' });
        return send(200, { ok: true, value: { ...found, available: found.state === 'connected' } });
      }
      if (op === 'work' && params.method === 'submit') {
        const contract = params.args?.contract || {};
        const cid = `fc_parity_${++seq}`;
        submits.push({ pairId, contract, args: params.args, mcpServers: params.mcpServers || [] });
        const holdThis = pairId === PAIR_WIN && holdRemoteWorkerFinish;
        const outText = pairId === PAIR_LIN ? 'BUILD_BOX_REACH_OK' : 'WIN_CONNECT_OK';
        const rec = {
          contractId: cid,
          revision: 1,
          status: holdThis ? 'running' : 'completed',
          execution: { status: holdThis ? 'running' : 'completed' },
          failure: null,
          reportedOutcome: holdThis ? null : { items: [{ text: outText }] },
          checkedOutcome: holdThis ? null : { status: 'verified' },
        };
        contracts.set(cid, rec);
        return send(200, { ok: true, value: { ok: true, contractId: cid, contract: rec, revision: 1, status: rec.status } });
      }
      if (op === 'work' && params.method === 'inspect') {
        const rec = contracts.get(params.args?.contractId);
        if (rec && !holdRemoteWorkerFinish && rec.status !== 'completed') {
          rec.status = 'completed';
          rec.execution = { status: 'completed' };
          rec.revision = 2;
          rec.reportedOutcome = { items: [{ text: 'WIN_CONNECT_OK' }] };
          rec.checkedOutcome = { status: 'verified' };
        }
        return send(200, { ok: true, value: rec ? { ok: true, contract: rec } : { ok: false, error: 'not_found' } });
      }
      return send(200, { ok: true, value: {} });
    });
  });
  await new Promise((resolve) => brokerServer.listen(0, '127.0.0.1', resolve));
  const brokerPort = brokerServer.address().port;

  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-parity-state-'));
  const localDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-parity-local-'));
  const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-parity-bin-'));
  for (const binName of ['claude', 'codex', 'grok', 'agy']) {
    const bp = path.join(fakeBinDir, binName);
    const script = binName === 'claude'
      ? '#!/bin/sh\nprintf \'{"type":"result","subtype":"success","is_error":false,"result":"HUB_REACH_EXEC_OK"}\\n\'\n'
      : '#!/bin/sh\necho ok\n';
    fs.writeFileSync(bp, script, { mode: 0o755 });
  }
  const origPath = process.env.PATH || '';
  process.env.PATH = `${fakeBinDir}:${origPath}`;

  const hub = createHarnessServer({
    port: 0,
    host: '127.0.0.1',
    stateDir,
    defaultWorkspace: localDir,
    localLlmUrl: 'http://127.0.0.1:1',
    execMode: 'live-cli',
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    remoteKnowledgePolicy: 'notice',
    connectConfig: {
      brokerUrl: `http://127.0.0.1:${brokerPort}`,
      tokenFile,
      localName: 'Hub-Linux',
      workspaceId: 'ws-parity',
      workspaceIds: ['ws-parity'],
    },
    resourceCheckIntervalMs: 60,
    readResources: () => ({
      cpuBusyPercent: localCpu,
      load1m: localCpu > 70 ? 18.0 : 1.0,
      cores: 8,
      totalBytes: 32 * 1024 ** 3,
      availableBytes: 20 * 1024 ** 3,
    }),
  });

  t.after(async () => {
    process.env.PATH = origPath;
    await hub.close();
    for (const s of openStreams) { try { s.end(); s.destroy?.(); } catch {} }
    brokerServer.closeAllConnections?.();
    await new Promise((resolve) => brokerServer.close(resolve));
    rmSafe(stateDir);
    rmSafe(localDir);
    rmSafe(fakeBinDir);
    rmSafe(tokenDir);
  });

  const { url } = await hub.listen();
  const api = async (ep, body, method = body === undefined ? 'GET' : 'POST') => {
    const res = await fetch(url + ep, {
      method,
      headers: { 'content-type': 'application/json', origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: await res.json() };
  };

  assert.equal((await api('/api/settings', {
    fleetMode: 'normal',
    automaticComputeManagement: true,
    maxCpuPercent: 70,
  })).status, 200);

  // Add an SSH computer with the SAME display name as Build-Box-Linux (PAIR_LIN) to verify workstationRoster deduplication!
  const addSsh = await api('/api/computers', {
    action: 'upsert',
    name: 'Build-Box-Linux',
    sshTarget: 'alice@127.0.0.1',
  });
  assert.ok([200, 201].includes(addSsh.status), JSON.stringify(addSsh.json));
  const sshId = addSsh.json.computer?.id || 'build-box-linux';

  assert.equal((await api('/api/computers/resources?refresh=1')).status, 200);

  const wsUpsert = await api('/api/workspaces', {
    action: 'upsert',
    id: 'ws-parity',
    name: 'Cross-Platform Parity',
    computerId: 'local',
    path: localDir,
    computers: [
      { computerId: 'local', allowWorkers: true },
      { computerId: sshId, allowWorkers: true },
      { computerId: PAIR_LIN, allowWorkers: true },
      { computerId: PAIR_WIN, allowWorkers: true },
      { computerId: PAIR_VIEWER, allowWorkers: false },
    ],
    folders: [
      { computerId: 'local', path: localDir },
      { computerId: sshId, path: LIN_DIR },
      { computerId: PAIR_LIN, path: LIN_DIR },
      { computerId: PAIR_WIN, path: WIN_DIR },
    ],
    isolationMode: 'standard',
    knowledgeMode: 'host',
  });
  assert.equal(wsUpsert.status, 200, JSON.stringify(wsUpsert.json).slice(0, 300));
  assert.ok(wsUpsert.json.workspace.allowedWorkerComputers.includes(PAIR_WIN), 'PAIR_WIN must be granted in workspace');
  assert.ok(!wsUpsert.json.workspace.allowedWorkerComputers.includes(PAIR_VIEWER), 'Viewer-only PAIR_VIEWER must never be granted');

  // Take Workstation-Win offline before worker dispatch so both fleetHubBridge and resources cache record it offline
  winOnline = false;
  assert.equal((await api('/api/computers/resources?refresh=1')).status, 200);

  // Create a Grok lead pinned on local; when local CPU is 95% and Build-Box-Linux is 82% (both > 70% cap)
  // and Workstation-Win is offline, worker queues in `waiting-for-resources` on local!
  const leadRes = await api('/api/leads', {
    name: 'Parity Lead',
    workspaceId: 'ws-parity',
    computerId: 'local',
    pinComputer: true,
    workspace: localDir,
    provider: 'grok',
  });
  assert.equal(leadRes.status, 201, JSON.stringify(leadRes.json).slice(0, 300));
  const leadId = leadRes.json.lead.id;

  const subDir = path.join(localDir, 'subpkg');
  fs.mkdirSync(subDir, { recursive: true });

  const queuedRes = await api(`/api/leads/${leadId}/workers`, {
    objective: `Verify portable module under ${localDir}/subpkg and check Hub-Linux status`,
    folder: subDir, // Linux subdirectory under workspace root — must rebase cleanly to WIN_DIR when spilling!
    mode: 'READ',
  });
  assert.equal(queuedRes.status, 202, JSON.stringify(queuedRes.json).slice(0, 300));
  const originalWorkerId = queuedRes.json.worker.id;
  assert.equal(queuedRes.json.worker.status, 'waiting-for-resources');
  assert.equal(queuedRes.json.worker.computerId, 'local');

  // Now bring Workstation-Win online (3.5% CPU, grok on free-limit hold, gemini healthy)!
  winOnline = true;
  assert.equal((await api('/api/computers/resources?refresh=1')).status, 200);

  // Wait for runResourceSweep to spill the queued worker IN PLACE onto Workstation-Win!
  const spillDeadline = Date.now() + 10_000;
  while (submits.length < 1 && Date.now() < spillDeadline) {
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(submits.length, 1, 'Expected queued worker to spill to Workstation-Win once online');

  // Verify the EXACT original worker ID was preserved in lead.workers (zero dropped worker ID!)
  const stAfterSpill = await api('/api/state');
  const liveLead = stAfterSpill.json.leads.find((l) => l.id === leadId);
  const spilledWorker = liveLead.workers.find((w) => w.id === originalWorkerId);
  assert.ok(spilledWorker, `Original queued worker ${originalWorkerId} must be preserved in-place on spillover`);
  assert.equal(spilledWorker.placement, 'connect');
  assert.equal(spilledWorker.computerId, PAIR_WIN);
  assert.equal(spilledWorker.folder, WIN_DIR, 'Linux workspace subpath must rebase to Windows workspace folder');
  // Provider hold failover: lead.provider was 'grok' (held on Workstation-Win), so unpinned worker failed over to 'antigravity'!
  assert.equal(spilledWorker.provider, 'antigravity');

  const winSubmit = submits[0];
  assert.equal(winSubmit.pairId, PAIR_WIN);
  assert.equal(winSubmit.contract.provider, 'gemini');
  assert.equal(winSubmit.contract.scope?.folder, WIN_DIR);
  assert.ok(winSubmit.mcpServers.includes('workstations'), `Expected workstations in mcpServers: ${JSON.stringify(winSubmit.mcpServers)}`);
  assert.match(winSubmit.contract.objective, /`workstations` MCP tools/, 'Remote Connect worker prompt must advertise workstations MCP tools');
  assert.match(winSubmit.contract.objective, /FRA \(ToolsEnabled Connect\) lets you read, edit, and run commands/i);
  // Verify SSH duplicate Build-Box-Linux was deduplicated into the single online Connect entry in the reach prompt!
  const buildBoxMentions = (winSubmit.contract.objective.match(/^- Build-Box-Linux /gm) || []).length;
  assert.equal(buildBoxMentions, 1, `Expected Build-Box-Linux once in roster (got ${buildBoxMentions}):\n${winSubmit.contract.objective}`);

  // Verify the remote Connect worker's detached reverse-MCP mux actually mounted `workstations` MCP
  // AND its scoped workerReachToken works even while parent lead has NO active turn!
  let mcpRunId = spilledWorker.mcpRunId || winSubmit.args?.mcpRunId || null;
  const streamDeadline = Date.now() + 5000;
  while ((!mcpRunId || openStreams.size === 0) && Date.now() < streamDeadline) {
    if (!mcpRunId) {
      const stPoll = await api('/api/state');
      const wPoll = stPoll.json.leads.find((l) => l.id === leadId)?.workers?.find((w) => w.id === originalWorkerId);
      mcpRunId = wPoll?.mcpRunId || null;
    }
    if (mcpRunId && openStreams.size > 0) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(mcpRunId && openStreams.size > 0, `Expected detached worker MCP mux stream (mcpRunId=${mcpRunId}, streams=${openStreams.size})`);
  const pushEvent = (payload) => {
    const line = `${JSON.stringify({ pairId: PAIR_WIN, event: 'mcp', runId: mcpRunId, ...payload })}\n`;
    for (const stream of openStreams) {
      try { stream.write(line); } catch {}
    }
  };
  pushEvent({ t: 'mcp.open', channelId: 'ch-ws-1', serverName: 'workstations' });
  pushEvent({
    t: 'mcp.frame',
    channelId: 'ch-ws-1',
    data: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'win-worker', version: '1.0' } } })}\n`,
  });
  pushEvent({
    t: 'mcp.frame',
    channelId: 'ch-ws-1',
    data: `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'workstations_list', arguments: {} } })}\n`,
  });
  const muxDeadline = Date.now() + 8000;
  while ((muxChannels.get('ch-ws-1') || []).join('').indexOf('"id":2') === -1 && Date.now() < muxDeadline) {
    await new Promise((r) => setTimeout(r, 40));
  }
  const rawMuxOut = (muxChannels.get('ch-ws-1') || []).join('');
  assert.ok(rawMuxOut.includes('"id":2'), `Expected workstations_list response over reverse-MCP mux, got: ${rawMuxOut}`);
  assert.match(rawMuxOut, /Hub-Linux/);
  assert.match(rawMuxOut, /Build-Box-Linux/);
  assert.doesNotMatch(rawMuxOut, /Viewer-Surface/, 'Viewer-only computer must never appear in workstations_list');

  // Lower Build-Box-Linux CPU to 20%, refresh resources, and invoke `workstation_run` on `Build-Box-Linux`
  // from the Windows Connect worker over reverse-MCP while the parent lead has ZERO active turn —
  // proving per-worker `workerReachToken` auth AND cross-peer Connect reach!
  buildBoxCpu = 20.0;
  assert.equal((await api('/api/computers/resources?refresh=1')).status, 200);
  pushEvent({
    t: 'mcp.frame',
    channelId: 'ch-ws-1',
    data: `${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'workstation_task', arguments: { computer: 'Build-Box-Linux', task: 'Run uname -a' } } })}\n`,
  });
  const runMuxDeadline = Date.now() + 8000;
  while ((muxChannels.get('ch-ws-1') || []).join('').indexOf('"id":3') === -1 && Date.now() < runMuxDeadline) {
    await new Promise((r) => setTimeout(r, 40));
  }
  const runMuxOut = (muxChannels.get('ch-ws-1') || []).join('');
  assert.ok(runMuxOut.includes('"id":3'), `Expected workstation_run response over reverse-MCP mux, got: ${runMuxOut}`);
  assert.doesNotMatch(runMuxOut, /No active turn matches this worker token|worker_command_forbidden/);
  assert.match(runMuxOut, /BUILD_BOX_REACH_OK/);

  // Let the spilled Connect worker complete and confirm its original workerId transitions cleanly to 'completed'
  holdRemoteWorkerFinish = false;
  const doneDeadline = Date.now() + 10_000;
  let finalResult = null;
  while (Date.now() < doneDeadline) {
    const stCheck = await api('/api/state');
    const wDone = stCheck.json.leads.find((l) => l.id === leadId)?.workers?.find((w) => w.id === originalWorkerId);
    if (wDone && (wDone.status === 'completed' || wDone.status === 'done')) {
      finalResult = wDone;
      break;
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  assert.ok(finalResult, `Spilled worker ${originalWorkerId} must reach terminal result under its original workerId`);
  assert.equal(finalResult.id, originalWorkerId);
  assert.equal(finalResult.status, 'completed');
  assert.match(String(finalResult.output || ''), /WIN_CONNECT_OK/);

  // Confirm detached worker MCP mux stream is torn down upon worker completion (revoking workerReachToken)
  const muxCloseDeadline = Date.now() + 4000;
  while (openStreams.size > 0 && Date.now() < muxCloseDeadline) {
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(openStreams.size, 0, 'Detached worker MCP mux stream must close when Connect worker finishes');
});

test('6. Unit/Integration: bin/workstations-mcp.mjs retries transient hub socket/timeout failures with idempotency header before succeeding', async (t) => {
  const mcpBin = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'workstations-mcp.mjs');
  const validToken = 'thrun_' + 'A'.repeat(43);
  let postAttempts = 0;
  const seenIdempotencyKeys = [];

  const fakeHub = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/api/leads/lead-retry/worker-command') {
        postAttempts += 1;
        seenIdempotencyKeys.push(req.headers['x-teharness-idempotency-key'] || '');
        if (postAttempts === 1) {
          // Simulate transient ECONNRESET on first attempt!
          req.socket.destroy();
          return;
        }
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, worker: { id: 'w_retry1', status: 'running' } }));
        return;
      }
      if (req.method === 'GET' && req.url === '/api/leads/lead-retry/worker-command/w_retry1') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, worker: { id: 'w_retry1', status: 'done' } }));
        return;
      }
      if (req.method === 'GET' && req.url?.startsWith('/api/leads/lead-retry/worker-command/w_retry1/result')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, worker: { id: 'w_retry1', status: 'done', output: 'RECOVERED_AFTER_RESET' } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((resolve) => fakeHub.listen(0, '127.0.0.1', resolve));
  const { port } = fakeHub.address();

  const child = spawn(process.execPath, [mcpBin], {
    env: {
      ...process.env,
      TEHARNESS_HUB_URL: `http://127.0.0.1:${port}`,
      TEHARNESS_LEAD_ID: 'lead-retry',
      TEHARNESS_RUN_TOKEN: validToken,
      TEHARNESS_REACH_ROSTER: JSON.stringify([
        { id: 'local', name: 'Hub-Linux', aliases: ['hub'], platform: 'linux', folder: '/srv/work', online: true, hub: true },
      ]),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => {
    try { child.kill(); } catch {}
    fakeHub.closeAllConnections?.();
    fakeHub.close();
  });

  const replies = new Map();
  let stdoutBuf = '';
  child.stdout.on('data', (chunk) => {
    stdoutBuf += String(chunk);
    const lines = stdoutBuf.split('\n');
    stdoutBuf = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      replies.set(msg.id, msg);
    }
  });

  child.stdin.write(`${JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'workstation_task', arguments: { computer: 'local', task: 'Run uname -a' } },
  })}\n`);

  const deadline = Date.now() + 8000;
  while (!replies.has(1) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 30));
  }
  const reply = replies.get(1);
  assert.ok(reply, 'Expected JSON-RPC reply from workstations-mcp.mjs');
  assert.equal(reply.result?.isError, false, JSON.stringify(reply));
  assert.match(reply.result?.content?.[0]?.text || '', /RECOVERED_AFTER_RESET/);
  assert.equal(postAttempts, 2, 'Expected transient ECONNRESET to retry cleanly');
  assert.ok(seenIdempotencyKeys[0].startsWith('reach_'));
  assert.equal(seenIdempotencyKeys[0], seenIdempotencyKeys[1], 'Retry must send identical idempotency key');
});
