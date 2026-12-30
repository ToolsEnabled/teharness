// Regression suite for #605: FRA cross-OS capacity spillover + workspace-member default root remapping.
// Reproduces BOTH exact live bottlenecks from #604:
//   1. Prose referencing POSIX workspace paths (/home/user/Work, /home/user/PeerWork) triggered
//      posix-prose-path -> noCrossOsCapacitySpill=true, blocking spillover to idle Windows Connect peers
//      even when all Linux hosts were CPU-saturated.
//   2. A worker on a remote Linux lead (lead.workspace='/home/user/PeerWork') carrying local's default
//      root folder ('/home/user/Work') failed folder matching against Windows peer ('C:\Users\user\Work')
//      because spill logic only stripped lead.workspace instead of any authorized workspace member root.
// Also verifies hard Linux-only system constraints (/etc/systemd + systemctl) NEVER spill to Windows,
// and explicit unauthorized non-root folders are NEVER silently remapped.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';

import { selectAutoWorkerComputer } from '../server/lib/auto-worker-placement.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { lifoCleanup, rmDirResilient } from './helpers/cleanup.mjs';

const PAIR_WIN = 'pair-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const PAIR_LIN = 'pair-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const LOCAL_ROOT = '/home/user/Work';
const PEER_LIN_ROOT = '/home/user/PeerWork';
const PEER_WIN_ROOT = 'C:\\Users\\user\\Work';

function makePlacementInputs({ localBusy = true, linBusy = true, winBusy = false, objective = '', workspaceRebaseRoots = [LOCAL_ROOT, PEER_LIN_ROOT, PEER_WIN_ROOT] } = {}) {
  const winPeer = {
    computerId: 'device-win-01',
    connectedPairId: PAIR_WIN,
    label: 'Workstation-Win',
    platform: 'win32',
    folder: PEER_WIN_ROOT,
    allowWorkers: true,
    policyAllowWorkers: true,
    deviceWorkAllowed: true,
    status: 'connected',
    clis: ['claude', 'codex', 'agy'],
  };
  const linPeer = {
    computerId: 'device-lin-02',
    connectedPairId: PAIR_LIN,
    label: 'Workstation-Lin',
    platform: 'linux',
    folder: PEER_LIN_ROOT,
    allowWorkers: true,
    policyAllowWorkers: true,
    deviceWorkAllowed: true,
    status: 'connected',
    clis: ['claude', 'codex', 'agy'],
  };
  const resourcesSnapshot = {
    devices: [
      {
        id: 'local',
        name: 'Hub-Linux',
        platform: 'linux',
        status: 'connected',
        transport: 'local',
        allowWorkers: true,
        workAllowed: true,
        resources: { cpuCount: 16, cpuBusyPercent: localBusy ? 95.6 : 15, totalMemBytes: 32e9, availMemBytes: 20e9, freeDiskBytes: 100e9 },
      },
      {
        id: PAIR_LIN,
        name: 'Workstation-Lin',
        platform: 'linux',
        status: 'connected',
        transport: 'ToolsEnabled Connect',
        allowWorkers: true,
        workAllowed: true,
        folder: PEER_LIN_ROOT,
        clis: ['claude', 'codex', 'agy'],
        resources: { cpuCount: 16, cpuBusyPercent: linBusy ? 84.2 : 18, totalMemBytes: 32e9, availMemBytes: 20e9, freeDiskBytes: 100e9 },
      },
      {
        id: PAIR_WIN,
        name: 'Workstation-Win',
        platform: 'win32',
        status: 'connected',
        transport: 'ToolsEnabled Connect',
        allowWorkers: true,
        workAllowed: true,
        folder: PEER_WIN_ROOT,
        clis: ['claude', 'codex', 'agy'],
        resources: { cpuCount: 16, cpuBusyPercent: winBusy ? 92 : 14.5, totalMemBytes: 32e9, availMemBytes: 24e9, freeDiskBytes: 150e9 },
      },
    ],
  };

  return {
    automaticComputeManagement: true,
    lead: { id: 'lead-1', workspaceId: 'ws-biz', workspace: LOCAL_ROOT },
    objective,
    effort: 'high',
    fleetMode: 'off',
    isFleetModeActive: false,
    ignoreFleetOff: true,
    requestedProvider: 'codex',
    localComputerId: 'hub-linux',
    localPlatform: 'linux',
    localAllowWorkers: true,
    localFolder: LOCAL_ROOT,
    workspaceRebaseRoots,
    resourcesSnapshot,
    fleetDevices: [winPeer, linPeer],
    checkAdmission: (cid) => {
      if (cid === 'local' && localBusy) return { ok: false, code: 'cpu', message: 'CPU at 95.6%' };
      if ((cid === PAIR_LIN || cid === 'device-lin-02') && linBusy) return { ok: false, code: 'cpu', message: 'CPU at 84.2%' };
      if ((cid === PAIR_WIN || cid === 'device-win-01') && winBusy) return { ok: false, code: 'cpu', message: 'CPU at 92.0%' };
      return { ok: true };
    },
    isConnectWorkComputerEligible: (c) => Boolean(c && c.allowWorkers !== false && c.status === 'connected'),
    connectWorkerComputerAllowed: (_lead, comp) => ({ allowed: true, folder: comp.folder }),
    connectWorkerProviders: (comp) => new Set(comp.clis || ['codex', 'claude']),
    workerPlacementAllowed: () => true,
  };
}

test('FRA spill unit 1: multi-root POSIX workspace prose (/home/user/Work + /home/user/PeerWork) spills to idle Windows Connect peer', () => {
  const res = selectAutoWorkerComputer(makePlacementInputs({
    localBusy: true,
    linBusy: true,
    winBusy: false,
    objective: `Audit auth changes in ${LOCAL_ROOT}/repo/login.mjs and compare against ${PEER_LIN_ROOT}/shared/policy.mjs`,
  }));
  assert.equal(res.computerId, PAIR_WIN, `expected idle Windows peer, got ${res.computerId} (${res.decision?.reason})`);
  assert.equal(res.folder, PEER_WIN_ROOT);
});

test('FRA spill unit 2: un-rebased home-directory prose prefers open Linux first, then spills cross-OS to idle Windows when Linux is saturated', () => {
  const proseObjective = 'Read /home/user/scratch/triage-notes.md and summarize the failing test matrix';

  // While Linux peer has free capacity, matching OS is still preferred first.
  const openLinux = selectAutoWorkerComputer(makePlacementInputs({
    localBusy: true,
    linBusy: false,
    winBusy: false,
    objective: proseObjective,
    workspaceRebaseRoots: [],
  }));
  assert.equal(openLinux.computerId, PAIR_LIN, 'open Linux peer remains preferred while Linux has capacity');

  // When ALL Linux hosts are CPU-saturated, FRA cross-OS prose spillover routes to idle Windows peer.
  const saturatedLinux = selectAutoWorkerComputer(makePlacementInputs({
    localBusy: true,
    linBusy: true,
    winBusy: false,
    objective: proseObjective,
    workspaceRebaseRoots: [],
  }));
  assert.equal(saturatedLinux.computerId, PAIR_WIN, `expected cross-OS spillover to Windows when all Linux hosts are saturated, got ${saturatedLinux.computerId}`);
});

test('FRA spill unit 3: genuine Linux system constraints & host-bound prose are NEVER spilled to Windows', () => {
  for (const objective of [
    'Inspect /etc/systemd/system/worker.service and run systemctl status worker.service',
    'Run systemctl --user status teharness.service and journalctl -n 20',
    'You ARE running directly on Hub-Linux right now; execute local bash and pinned ssh cluster commands directly',
  ]) {
    const res = selectAutoWorkerComputer(makePlacementInputs({
      localBusy: true,
      linBusy: true,
      winBusy: false,
      objective,
    }));
    assert.notEqual(res.computerId, PAIR_WIN, `hard Linux/host-bound constraint must NEVER spill to win32: ${objective}`);
  }
});

async function fakeMultiPeerBroker({ linCpu = 88, winCpu = 12 } = {}) {
  const tokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-fra-spill-broker-'));
  const tokenFile = path.join(tokenDir, 'bridge.token');
  const token = 'fra-spill-broker-token-0123456789';
  fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });

  const devices = [
    {
      pairId: PAIR_LIN,
      name: 'Workstation-Lin',
      state: 'connected',
      allowWorkers: true,
      workAllowed: true,
      folder: PEER_LIN_ROOT,
      platform: 'linux',
      arch: 'x64',
      cliCapabilities: { claude: true, codex: true, grok: true, gemini: true },
      reverseMcpCapabilities: { claude: true, codex: true, grok: true, gemini: true },
      resources: { cpuCount: 16, cpuBusyPercent: linCpu, totalMemBytes: 32e9, availMemBytes: 20e9, freeDiskBytes: 150e9 },
    },
    {
      pairId: PAIR_WIN,
      name: 'Workstation-Win',
      state: 'connected',
      allowWorkers: true,
      workAllowed: true,
      folder: PEER_WIN_ROOT,
      platform: 'win32',
      arch: 'x64',
      cliCapabilities: { claude: true, codex: true, grok: true, gemini: true },
      reverseMcpCapabilities: { claude: true, codex: true, grok: true, gemini: true },
      resources: { cpuCount: 16, cpuBusyPercent: winCpu, totalMemBytes: 32e9, availMemBytes: 24e9, freeDiskBytes: 180e9 },
    },
  ];
  const submits = [];
  const contracts = new Map();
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
      if (req.url === '/v1/device/events') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write('\n');
        return;
      }
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      const { op, pairId, params = {} } = body;
      if (op === 'mcp.frame' || op === 'mcp.close') return send(res, 200, { ok: true, value: {} });
      if (op === 'status') return send(res, 200, { ok: true, value: { computers: devices.map((d) => ({ ...d })) } });
      if (op === 'probe') {
        const d = devices.find((row) => row.pairId === pairId);
        if (!d) return send(res, 404, { ok: false, error: 'device_not_found' });
        return send(res, 200, { ok: true, value: { ...d, available: true } });
      }
      if (op === 'work' && params.method === 'submit') {
        const contract = params.args?.contract || {};
        const cid = `fc_spill_${++seq}`;
        submits.push({
          pairId,
          provider: contract.provider,
          folder: contract.scope?.folder || '',
          objective: String(contract.objective || ''),
        });
        const rec = {
          contractId: cid,
          revision: 1,
          status: 'completed',
          failure: null,
          reportedOutcome: { items: [{ text: `SPILL_OK ${pairId}` }] },
          checkedOutcome: { status: 'verified' },
        };
        contracts.set(cid, rec);
        return send(res, 200, { ok: true, value: { ok: true, contractId: cid, contract: rec, revision: 1, status: 'completed' } });
      }
      if (op === 'work' && params.method === 'inspect') {
        const rec = contracts.get(params.args?.contractId);
        return send(res, 200, { ok: true, value: rec ? { ok: true, contract: rec } : { ok: false, error: 'not_found' } });
      }
      return send(res, 200, { ok: true, value: {} });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    config: { brokerUrl: `http://127.0.0.1:${port}`, tokenFile, workspaceId: 'ws-biz', workspaceIds: ['ws-biz'] },
    submits,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      rmDirResilient(tokenDir);
    },
  };
}

test('FRA spill E2E: CPU-saturated local + Linux peer spills POSIX-prose codex worker AND cross-computer local-root antigravity worker to idle Windows Connect peer', { timeout: 60_000 }, async (t) => {
  const defer = lifoCleanup(t);
  const broker = await fakeMultiPeerBroker({ linCpu: 88, winCpu: 12 });
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-fra-spill-state-'));
  const localDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-fra-spill-local-'));
  defer(async () => {
    await broker.close();
    rmDirResilient(stateDir);
    rmDirResilient(localDir);
  });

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
    connectConfig: broker.config,
    resourceCheckIntervalMs: 80,
    // Simulate saturated local Linux hub (96% CPU > 75% default cap)
    readResources: () => ({ cpuBusyPercent: 96.2, load1m: 18.0, cores: 16, totalBytes: 32e9, availableBytes: 18e9 }),
  });
  defer(() => hub.close());
  const { url } = await hub.listen();

  const api = async (ep, body, method = body === undefined ? 'GET' : 'POST') => {
    const res = await fetch(url + ep, {
      method,
      headers: { 'content-type': 'application/json', origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: await res.json() };
  };

  assert.equal((await api('/api/settings', { fleetMode: 'off', automaticComputeManagement: true, maxCpuPercent: 75 })).status, 200);
  // Seed Connect resources snapshot so both peers' CPU and CLIs are measured.
  assert.equal((await api('/api/computers/resources?refresh=1')).status, 200);

  const wsRes = await api('/api/workspaces', {
    action: 'upsert',
    id: 'ws-biz',
    name: 'Business Multi-OS',
    computerId: 'local',
    computers: [
      { computerId: 'local', allowWorkers: true },
      { computerId: PAIR_LIN, allowWorkers: true },
      { computerId: PAIR_WIN, allowWorkers: true },
    ],
    folders: [
      { computerId: 'local', path: localDir },
      { computerId: PAIR_LIN, path: PEER_LIN_ROOT },
      { computerId: PAIR_WIN, path: PEER_WIN_ROOT },
    ],
    isolationMode: 'standard',
    knowledgeMode: 'host',
    isolatedVault: false,
  });
  assert.equal(wsRes.status, 200, JSON.stringify(wsRes.json).slice(0, 300));

  // Sub-case A (live lead-09be9d): local lead with Fleet=off dispatches a codex worker whose prose
  // references POSIX workspace paths (/home/user/Work + /home/user/PeerWork) while local & Linux peer are CPU-blocked.
  const leadA = await api('/api/leads', {
    name: 'Local Lead POSIX Prose',
    workspaceId: 'ws-biz',
    computerId: 'local',
    workspace: localDir,
    provider: 'codex',
  });
  assert.equal(leadA.status, 201, JSON.stringify(leadA.json).slice(0, 300));
  const leadAId = leadA.json.lead.id;

  const wA = await api(`/api/leads/${leadAId}/dispatch-worker`, {
    objective: `Check auth routes under ${localDir}/src/auth.mjs and ${PEER_LIN_ROOT}/shared/schema.mjs`,
    provider: 'codex',
    computerId: 'local',
    folder: localDir,
    mode: 'READ',
  });
  const until = async (probe, label, timeoutMs = 10_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const v = await probe();
      if (v) return v;
      await sleep(30);
    }
    throw new Error(`Timed out waiting for ${label}`);
  };

  assert.ok([200, 201, 202].includes(wA.status), JSON.stringify(wA.json).slice(0, 300));
  assert.equal(wA.json.worker?.computerId, PAIR_WIN, `Sub-case A must spill POSIX-prose worker onto idle Windows peer, got ${JSON.stringify(wA.json.worker)}`);
  await until(() => broker.submits.length >= 1, 'Sub-case A Connect submit');
  assert.equal(broker.submits[0]?.pairId, PAIR_WIN);
  assert.equal(broker.submits[0]?.folder, PEER_WIN_ROOT);

  // Sub-case B (live lead-1205ee): remote Linux lead (lead.workspace=PEER_LIN_ROOT) dispatches an antigravity
  // worker carrying local's root folder (localDir !== lead.workspace) while local is CPU-blocked -> remaps to PEER_WIN_ROOT!
  const leadB = await api('/api/leads', {
    name: 'Linux Peer Lead Cross-Root',
    workspaceId: 'ws-biz',
    computerId: PAIR_LIN,
    workspace: PEER_LIN_ROOT,
    provider: 'antigravity',
  });
  assert.equal(leadB.status, 201, JSON.stringify(leadB.json).slice(0, 300));
  const leadBId = leadB.json.lead.id;

  const wB = await api(`/api/leads/${leadBId}/dispatch-worker`, {
    objective: 'Run cross-workstation verification on latest build artifacts',
    provider: 'antigravity',
    computerId: 'local',
    folder: localDir,
    mode: 'READ',
  });
  assert.ok([200, 201, 202].includes(wB.status), JSON.stringify(wB.json).slice(0, 300));
  assert.equal(wB.json.worker?.computerId, PAIR_WIN, `Sub-case B must strip local member root and spill onto idle Windows peer, got ${JSON.stringify(wB.json.worker)}`);
  await until(() => broker.submits.length >= 2, 'Sub-case B Connect submit');
  assert.equal(broker.submits[1]?.pairId, PAIR_WIN);
  assert.equal(broker.submits[1]?.folder, PEER_WIN_ROOT);

  // Sub-case B2: verify GET /api/fleet/placement with POSIX workspace prose chooses idle Windows peer
  const preview = await api(`/api/fleet/placement?workspaceId=ws-biz&provider=codex&ignoreFleetOff=1&objective=${encodeURIComponent(`Fix auth in ${localDir}/src/login.mjs and ${PEER_LIN_ROOT}/lib/policy.mjs`)}`);
  assert.equal(preview.status, 200);
  assert.equal(preview.json.chosenComputerId, PAIR_WIN, `placement preview must pick idle Windows peer, got ${JSON.stringify(preview.json)}`);

  // Sub-case C: explicit non-root / unauthorized folder path is NEVER silently remapped onto Windows peer,
  // while an authorized workspace member default root (localDir) remaps cleanly to PEER_WIN_ROOT.
  const badFolderPreview = await api(`/api/fleet/placement?workspaceId=ws-biz&provider=codex&ignoreFleetOff=1&folder=${encodeURIComponent('/tmp/unauthorized-outside-workspace')}`);
  assert.equal(badFolderPreview.status, 200);
  const badWinCand = (badFolderPreview.json.candidates || []).find((c) => c.computerId === PAIR_WIN);
  assert.ok(badWinCand, 'Windows peer candidate present');
  assert.notEqual(badWinCand.folder, PEER_WIN_ROOT, `unauthorized non-root folder must NOT be silently remapped to PEER_WIN_ROOT: ${JSON.stringify(badWinCand)}`);

  const memberRootPreview = await api(`/api/fleet/placement?workspaceId=ws-biz&provider=codex&ignoreFleetOff=1&folder=${encodeURIComponent(localDir)}`);
  assert.equal(memberRootPreview.status, 200);
  assert.equal(memberRootPreview.json.chosenComputerId, PAIR_WIN);
  assert.equal(memberRootPreview.json.folder, PEER_WIN_ROOT);
});
