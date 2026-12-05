import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { selectAutoWorkerComputer, selectAutoLeadComputer } from '../server/lib/auto-worker-placement.mjs';
import { buildComputersRegistryObject } from '../server/lib/fleet-hub-bridge.mjs';
import { measureLocalCpuBusyPercent } from '../server/lib/connected-computers.mjs';
import { createResourceGuard } from '../server/lib/resource-admission.mjs';
import { createComputersStore } from '../server/lib/computers.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { PROBE_SENTINEL } from '../server/lib/remote-shell.mjs';
import { RUN_OUTCOME } from '../server/lib/safety-guard.mjs';
import { allConnectedComputers } from '../web/workspaces.js';
import { preferredLaunchComputerId } from '../web/launch-capacity.js';

const GiB = 1024 ** 3;

test('selectAutoWorkerComputer spills away from admission-blocked local (load or CPU limit) to idle Connect or SSH computer', () => {
  const now = Date.now();
  const winPair = 'pair-' + 'a'.repeat(32);
  const lead = { id: 'lead-1', workspaceId: 'ws-biz', computerId: 'local', workspace: '/work' };
  const fleetDevices = [
    { computerId: 'dev-laptop', transport: 'local', label: 'Dev-Laptop', platform: 'linux', allowWorkers: true, policyAllowWorkers: true, deviceWorkAllowed: true, status: 'connected' },
    { computerId: 'device-joy', connectedPairId: winPair, label: 'Win-Workstation', platform: 'win32', folder: 'C:\\Users\\user\\Work', allowWorkers: true, policyAllowWorkers: true, deviceWorkAllowed: true, status: 'connected', transport: 'ToolsEnabled Connect', clis: ['claude', 'codex', 'grok'] },
  ];
  const sshComputers = [
    {
      id: 'desktop-ssh',
      name: 'Desktop-Linux',
      sshTarget: 'desktop-linux',
      allowWorkers: true,
      workAllowed: true,
      reachable: true,
      status: 'online',
      vendors: ['claude', 'codex', 'grok', 'antigravity'],
      probe: {
        reachable: true,
        home: '/home/user',
        clis: { claude: true, codex: true, grok: true, agy: true },
        resources: { availableBytes: 24 * GiB, totalBytes: 32 * GiB, load1m: 1.2, cores: 8, cpuBusyPercent: 25 },
      },
    },
  ];
  // Local has lower raw CPU (19.5%) than Desktop (25%) and Win-Workstation (30%),
  // but local is blocked by system load (load1m >= 24).
  const resourcesSnapshot = {
    devices: [
      { id: 'local', name: 'Dev-Laptop', platform: 'linux', resources: { cpuCount: 16, cpuBusyPercent: 19.5, totalMemBytes: 48 * GiB, availMemBytes: 24 * GiB, measuredAtMs: now } },
      { id: winPair, name: 'Win-Workstation', platform: 'win32', clis: ['claude', 'codex', 'grok'], resources: { cpuCount: 16, cpuBusyPercent: 30, totalMemBytes: 40 * GiB, availMemBytes: 30 * GiB, measuredAtMs: now } },
    ],
  };

  const baseArgs = {
    lead,
    fleetMode: 'normal',
    isFleetModeActive: true,
    localComputerId: 'dev-laptop',
    localPlatform: 'linux',
    localAllowWorkers: true,
    localFolder: '/work',
    resourcesSnapshot,
    fleetDevices,
    sshComputers,
    sshFolderForComputer: () => '/home/user/Work',
    isConnectWorkComputerEligible: (c) => Boolean(c && c.allowWorkers !== false && c.status !== 'offline'),
    connectWorkerComputerAllowed: (_l, c) => ({ allowed: true, reason: null, folder: c.folder }),
    connectWorkerProviders: () => new Set(['claude', 'codex', 'grok']),
    workerPlacementAllowed: () => true,
    nowMs: now,
  };

  // 1. Local blocked by load -> spills to Desktop-Linux (SSH, 25% < 30% Win-Workstation) for ordinary work
  const spilledSsh = selectAutoWorkerComputer({
    ...baseArgs,
    objective: 'Run verification task',
    checkAdmission: (cid) => cid === 'local'
      ? { ok: false, code: 'load', message: 'Waiting for system load on This computer to fall below 24 (1-minute average: 29.16)' }
      : { ok: true },
  });
  assert.equal(spilledSsh.computerId, 'desktop-ssh');
  assert.equal(spilledSsh.sshComp?.id, 'desktop-ssh');
  assert.equal(spilledSsh.folder, '/home/user/Work');
  assert.equal(spilledSsh.candidates.find((c) => c.computerId === 'local')?.admissionOk, false);
  assert.equal(spilledSsh.candidates.find((c) => c.computerId === 'local')?.admissionCode, 'load');

  // 2. Local AND Desktop blocked -> spills to idle Win-Workstation (Connect)
  const spilledJoy = selectAutoWorkerComputer({
    ...baseArgs,
    objective: 'Run verification task',
    checkAdmission: (cid) => (cid === 'local' || cid === 'desktop-ssh')
      ? { ok: false, code: 'cpu', message: 'Waiting for CPU usage' }
      : { ok: true },
  });
  assert.equal(spilledJoy.computerId, winPair);
  assert.equal(spilledJoy.connectComp?.label, 'Win-Workstation');

  // 3. Explicit provider=antigravity spills off blocked local to SSH host that has agy
  const spilledAgy = selectAutoWorkerComputer({
    ...baseArgs,
    objective: 'Run antigravity task',
    requestedProvider: 'antigravity',
    checkAdmission: (cid) => cid === 'local' ? { ok: false, code: 'cpu', message: 'CPU limited' } : { ok: true },
  });
  assert.equal(spilledAgy.computerId, 'desktop-ssh');
  assert.equal(spilledAgy.candidates.find((c) => c.computerId === winPair)?.reason, 'PROVIDER_UNAVAILABLE');
});

test('selectAutoLeadComputer keeps admitted primary by default, spills when CPU/load-limited, and picks least busy in auto mode', () => {
  const candidates = [
    { id: 'local', isPrimary: true, allowed: true, reachable: true, supportsProvider: true, admission: { ok: true }, cpuPercent: 45, cores: 16, activeSlots: 6 },
    { id: 'pair-joy', isPrimary: false, allowed: true, reachable: true, supportsProvider: true, admission: { ok: true }, cpuPercent: 1.2, cores: 16, activeSlots: 0 },
  ];
  assert.equal(selectAutoLeadComputer({ candidates, primaryComputerId: 'local', mode: 'spill-when-limited' }).computerId, 'local');
  assert.equal(selectAutoLeadComputer({ candidates, primaryComputerId: 'local', mode: 'auto' }).computerId, 'pair-joy');

  const blocked = [
    { ...candidates[0], admission: { ok: false, code: 'cpu', message: 'CPU limited' } },
    candidates[1],
  ];
  const res = selectAutoLeadComputer({ candidates: blocked, primaryComputerId: 'local', mode: 'spill-when-limited' });
  assert.equal(res.computerId, 'pair-joy');
  assert.equal(res.spilled, true);
  assert.equal(res.reason, 'SPILLED_FROM_PRIMARY:cpu');
});

test('POST /api/leads spills to idle Win-Workstation when local is CPU/load-limited (even with Fleet Off) and supports computerId=auto', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'teharness-lead-spill-'));
  const winPair = 'pair-' + '7'.repeat(32);

  const broker = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      const body = raw ? JSON.parse(raw) : {};
      if (req.url === '/v1/device/call' && body.op === 'status') {
        res.end(JSON.stringify({
          ok: true,
          value: {
            computers: [
              { pairId: winPair, name: 'Win-Workstation', state: 'connected', folder: 'C:\\Users\\user\\Work', platform: 'win32', allowWorkers: true, workAllowed: true },
            ],
          },
        }));
        return;
      }
      if (req.url === '/v1/device/call' && body.op === 'probe') {
        res.end(JSON.stringify({
          ok: true,
          value: {
            platform: 'win32',
            arch: 'x64',
            cliCapabilities: { claude: true, codex: true, grok: true, gemini: false },
            resources: { cpuCount: 16, cpuBusyPercent: 0.4, totalMemBytes: 40 * GiB, availMemBytes: 31 * GiB, freeDiskBytes: 500 * GiB },
          },
        }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false }));
    });
  });
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));

  const tokenFile = join(dir, 'bridge.token');
  await writeFile(tokenFile, 'lead-spill-token', { mode: 0o600 });

  let localRes = { availableBytes: 24 * GiB, totalBytes: 48 * GiB, load1m: 4, cores: 16, cpuBusyPercent: 42 };
  const srv = createHarnessServer({
    port: 0,
    stateDir: dir,
    tesiProfile: null,
    execMode: 'preview',
    enableFleetHub: false,
    readResources: () => localRes,
    connectConfig: {
      workspaceId: 'ws-biz',
      workspaceIds: ['ws-biz'],
      brokerUrl: `http://127.0.0.1:${broker.address().port}/`,
      tokenFile,
    },
  });
  const { url } = await srv.listen();
  t.after(async () => {
    try { await srv.close(); } finally {
      broker.closeAllConnections?.();
      await new Promise((resolve) => broker.close(resolve));
      await rm(dir, { recursive: true, force: true });
    }
  });

  // Explicitly set Fleet Off and maxCpuPercent = 60
  await fetch(`${url}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ fleetMode: 'off', maxCpuPercent: 60 }),
  });

  await fetch(`${url}/api/workspaces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'upsert',
      id: 'ws-biz',
      name: 'Business',
      path: dir,
      computerId: 'local',
      folders: [
        { computerId: 'local', path: dir },
        { computerId: winPair, path: 'C:\\Users\\user\\Work' },
      ],
      computers: [
        { computerId: 'local', allowWorkers: true },
        { computerId: winPair, allowWorkers: true },
      ],
    }),
  });
  await fetch(`${url}/api/computers/resources?refresh=1`);

  // 1. automaticComputeManagement defaults to true: balances onto idle Win-Workstation (0.4% vs 42%) even with Fleet Off!
  const initSettings = await (await fetch(`${url}/api/settings`)).json();
  assert.equal(initSettings.automaticComputeManagement, true);
  const autoBalancedLead = await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Balanced Lead', provider: 'claude', workspaceId: 'ws-biz' }),
  })).json();
  assert.equal(autoBalancedLead.ok, true, JSON.stringify(autoBalancedLead));
  assert.equal(autoBalancedLead.lead.computerId, winPair);
  assert.equal(autoBalancedLead.lead.workspace, 'C:\\Users\\user\\Work');

  // 1b. With automaticComputeManagement turned off, omitted computerId stays on admitted local (42% < 60%)
  await fetch(`${url}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ automaticComputeManagement: false }),
  });
  const stayLocal = await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Local Lead', provider: 'claude', workspaceId: 'ws-biz' }),
  })).json();
  assert.equal(stayLocal.ok, true, JSON.stringify(stayLocal));
  assert.equal(stayLocal.lead.computerId, 'local');

  // 2. computerId='auto' still picks Win-Workstation (0.4% vs 42%) even with Fleet Off, with Windows folder
  const autoLead = await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Auto Lead', provider: 'claude', workspaceId: 'ws-biz', computerId: 'auto', workspace: dir }),
  })).json();
  assert.equal(autoLead.ok, true, JSON.stringify(autoLead));
  assert.equal(autoLead.lead.computerId, winPair);
  assert.equal(autoLead.lead.workspace, 'C:\\Users\\user\\Work');

  // 3. Local CPU-limited (75% > 60%) or load-limited (28 >= 24 at 19% CPU): omitted computerId spills to Win-Workstation!
  localRes = { availableBytes: 24 * GiB, totalBytes: 48 * GiB, load1m: 28, cores: 16, cpuBusyPercent: 19 };
  const spilledLead = await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Spilled Lead', provider: 'codex', workspaceId: 'ws-biz' }),
  })).json();
  assert.equal(spilledLead.ok, true, JSON.stringify(spilledLead));
  assert.equal(spilledLead.lead.computerId, winPair);
  assert.equal(spilledLead.lead.workspace, 'C:\\Users\\user\\Work');

  // Re-enable automaticComputeManagement and verify persistence
  const reEnabled = await (await fetch(`${url}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ automaticComputeManagement: true }),
  })).json();
  assert.equal(reEnabled.ok, true);
  assert.equal((await (await fetch(`${url}/api/settings`)).json()).automaticComputeManagement, true);
});

test('runResourceSweep fast re-probes a waiting remote SSH computer instead of waiting 2 minutes on a stale CPU spike', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'teharness-fast-reprobe-'));
  let remoteCpu = 78;
  let probeCount = 0;
  let launched = false;
  const runImpl = async () => {
    probeCount += 1;
    return {
      outcome: RUN_OUTCOME.SUCCESS,
      exitCode: 0,
      stdout: [
        PROBE_SENTINEL,
        'home=/srv/remote',
        'cli=claude',
        'folder=yes',
        `memAvailableKiB=${16 * 1024 * 1024}`,
        `memTotalKiB=${32 * 1024 * 1024}`,
        'load1m=1.0',
        'cores=8',
        `cpuBusyPercent=${remoteCpu}`,
        `end=${PROBE_SENTINEL}`,
      ].join('\n'),
      stderr: '',
    };
  };
  const spawnImpl = () => {
    launched = true;
    const proc = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null, killed: false,
      kill() { this.killed = true; this.exitCode = 0; queueMicrotask(() => { this.emit('exit', 0); this.emit('close', 0); }); },
    });
    return proc;
  };

  const srv = createHarnessServer({
    port: 0,
    stateDir: dir,
    tesiProfile: null,
    execMode: 'live-cli',
    enableFleetHub: false,
    sshCommand: 'fixture-ssh',
    detectCliOnPath: () => ({ installed: true }),
    readResources: () => ({ availableBytes: 20 * GiB, totalBytes: 32 * GiB, load1m: 1, cores: 8, cpuBusyPercent: 10 }),
    resourceCheckIntervalMs: 30,
    remoteProbeIntervalMs: 80, // fast in test; production caps waiting reprobe at 10s vs 120s background
    runImpl,
    spawnImpl,
  });
  const { url } = await srv.listen();
  t.after(async () => {
    await srv.close();
    await rm(dir, { recursive: true, force: true });
  });

  await fetch(`${url}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ maxCpuPercent: 60 }),
  });
  await fetch(`${url}/api/computers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'upsert', name: 'Desk', sshTarget: 'desk', probe: true }),
  });
  const { defaultWorkspaceId } = await (await fetch(`${url}/api/workspaces`)).json();
  await fetch(`${url}/api/workspaces/${defaultWorkspaceId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ computers: [{ computerId: 'local', allowWorkers: true }, { computerId: 'desk', allowWorkers: true }] }),
  });
  const spawned = await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Desk Lead', provider: 'claude', computerId: 'desk', folder: '/srv/remote' }),
  })).json();
  assert.equal(spawned.ok, true);

  // Send message while remote CPU is 78% > 60% -> queued waiting on CPU
  await fetch(`${url}/api/leads/${spawned.lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'hello' }),
  });
  const probesBefore = probeCount;
  // Drop remote CPU to 15% and verify fast re-probe unblocks the queued turn quickly
  remoteCpu = 15;
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && !launched) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(launched, true, 'Waiting remote lead should unblock after fast re-probe');
  assert.ok(probeCount > probesBefore, 'Fast re-probe should have probed the waiting remote host');
});

test('allConnectedComputers syncs live launchStatus CPU % and preferredLaunchComputerId avoids CPU-limited primary', () => {
  const winPair = 'pair-' + '5'.repeat(32);
  const merged = allConnectedComputers({
    configured: [{ id: 'local', name: 'Dev-Laptop', local: true, status: 'online', reachable: true }],
    connectDevices: [{ id: winPair, name: 'Win-Workstation', status: 'connected', transport: 'ToolsEnabled Connect', workAllowed: true, platform: 'win32' }],
    resourcesById: {
      local: { cpuCount: 16, cpuBusyPercent: 64, totalMemBytes: 48 * GiB, availMemBytes: 24 * GiB },
      [winPair]: { cpuCount: 16, cpuBusyPercent: 0, totalMemBytes: 40 * GiB, availMemBytes: 30 * GiB },
    },
    launchComputers: [
      { id: 'local', name: 'Dev-Laptop', cpuPercent: 41.2, loadPerCore: 0.45, cores: 16, admission: { '': { ok: false, code: 'load' }, ws1: { ok: false, code: 'load' } } },
      { id: winPair, name: 'Win-Workstation', cpuPercent: 5.3, loadPerCore: 0.05, cores: 16, admission: { '': { ok: true }, ws1: { ok: true } } },
    ],
  });
  assert.equal(merged.find((c) => c.local)?.resources?.cpuBusyPercent, 41.2);
  assert.equal(merged.find((c) => c.id === winPair)?.resources?.cpuBusyPercent, 5.3);

  const state = {
    launchStatus: {
      computers: [
        { id: 'local', status: 'online', cpuPercent: 72, admission: { ws1: { ok: false, code: 'cpu' } } },
        { id: 'ssh-desk', status: 'online', cpuPercent: 25, admission: { ws1: { ok: true } } },
        { id: winPair, status: 'connected', cpuPercent: 2.1, admission: { ws1: { ok: true } } },
      ],
    },
  };
  const choices = [{ id: 'local' }, { id: 'ssh-desk' }, { id: winPair }];
  assert.equal(preferredLaunchComputerId(state, 'ws1', choices, 'local'), winPair);
  state.launchStatus.computers[0].admission.ws1 = { ok: true };
  assert.equal(preferredLaunchComputerId(state, 'ws1', choices, 'local'), 'local');
  // With automaticComputeManagement ON, balance onto idle Win-Workstation (2.1%) even before local hits hard limit
  state.automaticComputeManagement = true;
  state.launchStatus.computers[0].cpuPercent = 42;
  state.launchStatus.slots = [{ computerId: 'local' }, { computerId: 'local' }];
  assert.equal(preferredLaunchComputerId(state, 'ws1', choices, 'local'), winPair);
});

test('measureLocalCpuBusyPercent reuses recent sample within 500ms instead of noisy short burst', async () => {
  const first = await measureLocalCpuBusyPercent();
  assert.equal(typeof first, 'number');
  assert.ok(first >= 0 && first <= 100);
  const t0 = Date.now();
  const second = await measureLocalCpuBusyPercent();
  const elapsed = Date.now() - t0;
  assert.equal(second, first);
  assert.ok(elapsed < 40, `Expected cached fast return within 500ms window, got ${elapsed}ms`);
});

test('createResourceGuard allowUnmeasured enforces CLI slot caps and CPU limits while tracking Connect slots', () => {
  let maxCpu = 100;
  const guard = createResourceGuard({
    measure: () => null,
    getMaxClis: () => 2,
    getMaxCpuPercent: () => maxCpu,
    getSlotLimits: () => [{ computerId: 'pair-win', limit: 1, label: 'Win-Workstation' }],
    displayName: () => 'Win-Workstation',
  });
  // Default fail-closed for unmeasured hosts
  assert.equal(guard.check({ computerId: 'pair-win' }).code, 'resources_unverified');
  // allowUnmeasured permits slot admission when CPU limit is off (100%) and still enforces slot cap
  const g1 = guard.admit({ computerId: 'pair-win', workspaceId: 'ws-1', kind: 'worker', allowUnmeasured: true });
  assert.equal(g1.ok, true);
  assert.equal(guard.slots().length, 1);
  assert.equal(guard.slots()[0].computerId, 'pair-win');
  const g2 = guard.admit({ computerId: 'pair-win', workspaceId: 'ws-1', kind: 'worker', allowUnmeasured: true });
  assert.equal(g2.ok, false);
  assert.equal(g2.code, 'capacity');
  g1.release();
  assert.equal(guard.slots().length, 0);
  // With CPU limit enabled (< 100%), allowUnmeasured STILL fails closed on cpu_unverified
  maxCpu = 60;
  const g3 = guard.admit({ computerId: 'pair-win', workspaceId: 'ws-1', kind: 'worker', allowUnmeasured: true });
  assert.equal(g3.ok, false);
  assert.equal(g3.code, 'cpu_unverified');
});

test('computersStore.isProbing reports in-flight probes so background sweeps do not supersede active dispatch probes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'teharness-isprobing-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let releaseProbe;
  const probeGate = new Promise((resolve) => { releaseProbe = resolve; });
  const store = createComputersStore({
    stateDir: dir,
    runImpl: async () => {
      await probeGate;
      return {
        outcome: RUN_OUTCOME.SUCCESS,
        exitCode: 0,
        stdout: `${PROBE_SENTINEL}\nhome=/srv/box\ncli=claude\nfolder=yes\nend=${PROBE_SENTINEL}\n`,
        stderr: '',
      };
    },
  });
  const saved = store.upsert({ name: 'ProbeBox', sshTarget: 'probe-box' });
  assert.equal(saved.ok, true);
  assert.equal(store.isProbing(saved.computer.id), false);
  const inflight = store.probe(saved.computer.id, { folder: '/srv/box' });
  assert.equal(store.isProbing(saved.computer.id), true);
  releaseProbe();
  const done = await inflight;
  assert.equal(done.ok, true);
  assert.equal(store.isProbing(saved.computer.id), false);
});

test('buildComputersRegistryObject drops bare former-local rows without dispatch descriptors while keeping labeled static rows', () => {
  const winPair = 'pair-' + '8'.repeat(32);
  const reg = buildComputersRegistryObject({
    localComputerId: 'dev-laptop',
    fleetStateRoot: '/tmp/fleet',
    brokerUrl: 'http://127.0.0.1:45156/',
    tokenFile: '/tmp/bridge.token',
    existingComputers: [
      { computerId: 'dev-laptop' },
      { computerId: 'old-hostname-alias' }, // bare former-local row lacking probe/dispatch
      { computerId: 'static-host', label: 'Static' }, // explicit labeled static row preserved
    ],
    connectRows: [
      { pairId: winPair, name: 'Win-Workstation', platform: 'win32', folder: 'C:\\Users\\user\\Work', allowWorkers: true, workAllowed: true },
    ],
  });
  const ids = reg.computers.map((c) => c.computerId);
  assert.deepEqual(ids, ['dev-laptop', 'static-host', reg.computers.find((c) => c.connectedPairId === winPair).computerId]);
  assert.equal(ids.includes('old-hostname-alias'), false);
});

test('automaticComputeManagement places antigravity leads onto Connect peer with agy and permits Connect workers in native mode', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'teharness-agy-native-'));
  const winPair = 'pair-' + '9'.repeat(32);
  const broker = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      const body = raw ? JSON.parse(raw) : {};
      if (req.url === '/v1/device/call' && body.op === 'status') {
        res.end(JSON.stringify({
          ok: true,
          value: {
            computers: [
              { pairId: winPair, name: 'Win-Workstation', state: 'connected', folder: 'C:\\Users\\user\\Work', platform: 'win32', allowWorkers: true, workAllowed: true },
            ],
          },
        }));
        return;
      }
      if (req.url === '/v1/device/call' && body.op === 'probe') {
        res.end(JSON.stringify({
          ok: true,
          value: {
            platform: 'win32',
            arch: 'x64',
            cliCapabilities: { claude: true, codex: true, grok: true, gemini: true },
            resources: { cpuCount: 16, cpuBusyPercent: 0.5, totalMemBytes: 40 * GiB, availMemBytes: 31 * GiB, freeDiskBytes: 500 * GiB },
          },
        }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false }));
    });
  });
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  const tokenFile = join(dir, 'bridge.token');
  await writeFile(tokenFile, 'agy-native-token', { mode: 0o600 });

  const srv = createHarnessServer({
    port: 0,
    stateDir: dir,
    tesiProfile: null,
    execMode: 'preview',
    enableFleetHub: false,
    readResources: () => ({ availableBytes: 24 * GiB, totalBytes: 48 * GiB, load1m: 6, cores: 16, cpuBusyPercent: 45 }),
    connectConfig: {
      workspaceId: 'ws-biz',
      workspaceIds: ['ws-biz'],
      brokerUrl: `http://127.0.0.1:${broker.address().port}/`,
      tokenFile,
    },
  });
  const { url } = await srv.listen();
  t.after(async () => {
    try { await srv.close(); } finally {
      broker.closeAllConnections?.();
      await new Promise((resolve) => broker.close(resolve));
      await rm(dir, { recursive: true, force: true });
    }
  });

  await fetch(`${url}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ fleetMode: 'native', automaticComputeManagement: true }),
  });
  await fetch(`${url}/api/workspaces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'upsert',
      id: 'ws-biz',
      name: 'Business',
      path: dir,
      computerId: 'local',
      folders: [
        { computerId: 'local', path: dir },
        { computerId: winPair, path: 'C:\\Users\\user\\Work' },
      ],
      computers: [
        { computerId: 'local', allowWorkers: true },
        { computerId: winPair, allowWorkers: true },
      ],
    }),
  });
  await fetch(`${url}/api/computers/resources?refresh=1`);

  // Antigravity lead auto-places onto Win-Workstation (0.5% vs 45%) when agy is available on the peer!
  const agyLead = await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Agy Auto Lead', provider: 'antigravity', workspaceId: 'ws-biz', computerId: 'auto' }),
  })).json();
  assert.equal(agyLead.ok, true, JSON.stringify(agyLead));
  assert.equal(agyLead.lead.computerId, winPair);
  assert.equal(agyLead.lead.provider, 'antigravity');

  // Native mode allows Connect worker dispatch (auto-placing onto idle Win-Workstation), whereas Off refuses it!
  const localLead = await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Local Lead', provider: 'claude', workspaceId: 'ws-biz', computerId: 'local', workspace: dir }),
  })).json();
  assert.equal(localLead.ok, true);
  const nativeWorker = await fetch(`${url}/api/leads/${localLead.lead.id}/dispatch-worker`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ computerId: 'auto', provider: 'claude', objective: 'Run native cross-computer worker' }),
  });
  const nativeBody = await nativeWorker.json();
  assert.equal(nativeWorker.status, 201, JSON.stringify(nativeBody));
  assert.equal(nativeBody.worker.computerId, winPair);

  await fetch(`${url}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ fleetMode: 'off' }),
  });
  const offWorker = await fetch(`${url}/api/leads/${localLead.lead.id}/dispatch-worker`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ computerId: winPair, provider: 'claude', objective: 'Blocked when off' }),
  });
  assert.equal(offWorker.status, 429);
  assert.equal((await offWorker.json()).error, 'parallelism_limit');
});

test('bundled Fleet review accepts read-only folder scope and routing allows direct Connect leads in native/off mode', async () => {
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const { reviewContract } = req('../server/vendor/fleet/runtime/src/lib/fleet-v5-review.js');
  const readOnlyContract = {
    objective: 'Inspect folder',
    computerId: 'device-1',
    provider: 'gemini',
    scope: { mode: 'folder', access: 'read-only', folder: 'C:\\Users\\user\\Work', prompt: 'Read-only inspection.' },
    catalog: [{
      id: 't1', version: '1.0.0', kind: 'atom', role: 'task', text: 'Inspect folder.',
      semantics: {
        kind: 'task',
        completion: { done: 'Done.', checks: [{ id: 't1-ok', description: 'Check folder.', command: 'node -e "console.log(1)"', timeoutSeconds: 30 }] },
        intention: [{ about: 'format', intent: 'Return summary.' }],
      },
    }],
    compose: [{ use: 't1' }],
  };
  const rev = reviewContract(readOnlyContract);
  assert.ok(rev && Array.isArray(rev.openPoints), 'read-only folder scope should be accepted by reviewContract');

  const routingSrc = fs.readFileSync(new URL('../server/vendor/fleet/runtime/src/lib/fleet-v5-contract-routing.js', import.meta.url), 'utf8');
  assert.match(routingSrc, /isDirectHostDispatch[\s\S]{0,160}th-lead-[\s\S]{0,60}th-worker-/);
});

test('CPU-blocked local host spills Connect workers even when Fleet is Off, while non-blocked Fleet Off stays strictly local', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'teharness-worker-spill-off-'));
  const winPair = 'pair-' + 'a'.repeat(32);
  const broker = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      const body = raw ? JSON.parse(raw) : {};
      if (req.url === '/v1/device/call' && body.op === 'status') {
        res.end(JSON.stringify({
          ok: true,
          value: {
            computers: [
              { pairId: winPair, name: 'Win-Workstation', state: 'connected', folder: 'C:\\Users\\user\\Work', platform: 'win32', allowWorkers: true, workAllowed: true },
            ],
          },
        }));
        return;
      }
      if (req.url === '/v1/device/call' && body.op === 'probe') {
        res.end(JSON.stringify({
          ok: true,
          value: {
            platform: 'win32',
            arch: 'x64',
            cliCapabilities: { claude: true, codex: true, grok: true, gemini: false },
            resources: { cpuCount: 16, cpuBusyPercent: 0.6, totalMemBytes: 40 * GiB, availMemBytes: 31 * GiB, freeDiskBytes: 500 * GiB },
          },
        }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false }));
    });
  });
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  const tokenFile = join(dir, 'bridge.token');
  await writeFile(tokenFile, 'worker-spill-off-token', { mode: 0o600 });

  let localRes = { availableBytes: 24 * GiB, totalBytes: 48 * GiB, load1m: 4, cores: 16, cpuBusyPercent: 30 };
  const srv = createHarnessServer({
    port: 0,
    stateDir: dir,
    tesiProfile: null,
    execMode: 'preview',
    enableFleetHub: false,
    readResources: () => localRes,
    connectConfig: {
      workspaceId: 'ws-biz',
      workspaceIds: ['ws-biz'],
      brokerUrl: `http://127.0.0.1:${broker.address().port}/`,
      tokenFile,
    },
  });
  const { url } = await srv.listen();
  t.after(async () => {
    try { await srv.close(); } finally {
      broker.closeAllConnections?.();
      await new Promise((resolve) => broker.close(resolve));
      await rm(dir, { recursive: true, force: true });
    }
  });

  await fetch(`${url}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ fleetMode: 'off', automaticComputeManagement: true, maxCpuPercent: 60 }),
  });
  await fetch(`${url}/api/workspaces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'upsert',
      id: 'ws-biz',
      name: 'Business',
      path: dir,
      computerId: 'local',
      folders: [
        { computerId: 'local', path: dir },
        { computerId: winPair, path: 'C:\\Users\\user\\Work' },
      ],
      computers: [
        { computerId: 'local', allowWorkers: true },
        { computerId: winPair, allowWorkers: true },
      ],
    }),
  });

  const leadRes = await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Local Lead', provider: 'claude', workspaceId: 'ws-biz', computerId: 'local', workspace: dir }),
  })).json();
  assert.equal(leadRes.ok, true, JSON.stringify(leadRes));

  // 1. Local healthy (30% < 60%) + Fleet Off -> explicit Connect peer (even with spoofed reach: true) is refused 429, and auto stays local.
  const spoofed = await fetch(`${url}/api/leads/${leadRes.lead.id}/dispatch-worker`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ computerId: winPair, provider: 'claude', reach: true, objective: 'Must not bypass Fleet Off when local is healthy' }),
  });
  assert.equal(spoofed.status, 429);
  assert.equal((await spoofed.json()).error, 'parallelism_limit');

  const healthyAuto = await fetch(`${url}/api/leads/${leadRes.lead.id}/dispatch-worker`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ computerId: 'auto', provider: 'claude', objective: 'Stay local when healthy and Fleet Off' }),
  });
  const healthyBody = await healthyAuto.json();
  assert.notEqual(healthyBody?.worker?.computerId, winPair, 'healthy local + Fleet Off must stay local');

  // 2. Local CPU-pegged (95% > 60%) + Fleet Off + automaticComputeManagement: true -> spills cleanly onto idle Win-Workstation!
  localRes = { availableBytes: 24 * GiB, totalBytes: 48 * GiB, load1m: 18, cores: 16, cpuBusyPercent: 95 };
  const spillAuto = await fetch(`${url}/api/leads/${leadRes.lead.id}/dispatch-worker`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ computerId: 'auto', provider: 'claude', folder: dir, objective: 'Spill auto worker to idle peer when local CPU pegged' }),
  });
  const spillAutoBody = await spillAuto.json();
  assert.equal(spillAuto.status, 201, JSON.stringify(spillAutoBody));
  assert.equal(spillAutoBody.worker.computerId, winPair);

  const spillLocal = await fetch(`${url}/api/leads/${leadRes.lead.id}/dispatch-worker`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ computerId: 'local', provider: 'codex', folder: dir, objective: 'Spill local-targeted worker to idle peer when local CPU pegged' }),
  });
  const spillLocalBody = await spillLocal.json();
  assert.equal(spillLocal.status, 201, JSON.stringify(spillLocalBody));
  assert.equal(spillLocalBody.worker.computerId, winPair);

  // 3. Explicit pinComputer: true still refuses to spill away from local.
  const pinned = await fetch(`${url}/api/leads/${leadRes.lead.id}/dispatch-worker`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ computerId: 'local', pinComputer: true, provider: 'claude', objective: 'Stay pinned to local' }),
  });
  const pinnedBody = await pinned.json();
  assert.notEqual(pinnedBody?.worker?.computerId, winPair, 'pinComputer: true must not spill');

  // 4. automaticComputeManagement: false still refuses to spill when Fleet Off.
  await fetch(`${url}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ automaticComputeManagement: false }),
  });
  const noAuto = await fetch(`${url}/api/leads/${leadRes.lead.id}/dispatch-worker`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ computerId: 'local', provider: 'claude', objective: 'Do not spill when automaticComputeManagement is false' }),
  });
  const noAutoBody = await noAuto.json();
  assert.notEqual(noAutoBody?.worker?.computerId, winPair, 'automaticComputeManagement: false must not spill');
});
