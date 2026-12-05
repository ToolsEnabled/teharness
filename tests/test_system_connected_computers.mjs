import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import test from 'node:test';

import { allConnectedComputers, formatComputerResourcesSummary } from '../web/workspaces.js';
import { launchCapacity, formatLaunchLoad, formatLaunchPercent, launchLimitEffect, launchClisEffect, launchFallbackEffect } from '../web/launch-capacity.js';
import { createHarnessServer } from '../server/teharness-server.mjs';

const require = createRequire(import.meta.url);

const execFileAsync = promisify(execFile);
const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url));
const TUI_SCRIPT = path.join(ROOT_DIR, 'tui', 'teharness-tui.mjs');
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

test('launch capacity binds readings and wait routes to the selection and counts each cap independently', () => {
  const selected = { workspaceId: 'alpha', computerId: 'pair-remote' };
  const sameWorkspace = { workspaceId: 'alpha', computerId: 'local' };
  const sameComputer = { workspaceId: 'beta', computerId: 'pair-remote' };
  const state = {
    maxCpuPercent: 100,
    maxLoadPerCore: 1.5,
    workspaces: [
      { id: 'alpha', name: 'Alpha', allowedWorkerComputers: ['pair-remote', 'local'] },
      { id: 'beta', name: 'Beta', allowedWorkerComputers: ['pair-remote'] },
    ],
    launchOverrides: [
      { workspaceId: 'alpha', limits: { maxCpuPercent: 80, maxConcurrentClis: 2 } },
      { computerId: 'pair-remote', limits: { maxCpuPercent: 70, maxConcurrentClis: 3 } },
      { ...selected, limits: { maxLoadPerCore: 2.4, maxConcurrentClis: 1 } },
    ],
    launchStatus: {
      used: 3, limit: 8,
      computers: [
        { id: 'pair-remote', name: 'Remote', route: 'Connect', cpuPercent: 74, loadPerCore: 1.1, admission: {
          '': { ok: false, code: 'cpu', message: 'Waiting for CPU usage on Remote to reach 70% or lower (currently 74%)' },
          alpha: { ok: false, code: 'cpu', message: 'Waiting for CPU usage on Remote to reach 70% or lower (currently 74%)' },
          beta: { ok: true },
        } },
        { id: 'local', name: 'Local', route: 'Local', cpuPercent: 20, admission: { '': { ok: true }, alpha: { ok: true } } },
      ],
      slots: [selected, sameWorkspace, sameComputer],
      waits: [
        { ...selected, name: 'Build', reason: 'CPU limit' },
        { ...sameComputer, name: 'Tests', reason: 'Slot limit' },
        { workspaceId: 'alpha', name: 'Auto', reason: 'Waiting for placement' },
      ],
    },
  };
  const pair = launchCapacity(state, selected);
  assert.equal(pair.computer.cpuPercent, 74);
  assert.deepEqual(pair.cpu, { value: 70, source: 'Computer' });
  assert.deepEqual(pair.load, { value: 2.4, source: 'Workspace + computer' });
  assert.deepEqual(pair.caps.map(({ used, limit }) => [used, limit]), [[3, 8], [2, 2], [2, 3], [1, 1]]);
  assert.deepEqual(pair.waits.map(({ name, workspaceName, computerName }) => [name, workspaceName, computerName]),
    [['Build', 'Alpha', 'Remote']]);
  const workspace = launchCapacity(state, { workspaceId: 'alpha' });
  assert.equal(workspace.used, 2);
  assert.deepEqual(workspace.computers.map(({ id, used, waiting }) => [id, used, waiting]),
    [['pair-remote', 1, 1], ['local', 1, 0]]);
  assert.equal(workspace.waits.at(-1).computerName, 'Placement pending');
  assert.equal(launchCapacity(state, { workspaceId: 'beta', computerId: 'local' }).computer, undefined);

  // Each target reads the hub's own admission verdict for the selected workspace, with the limits that apply to it.
  const [remote, local] = workspace.computers;
  assert.deepEqual([remote.state, remote.cpuLimit, remote.loadLimit, remote.slotCap], ['waiting', 70, 2.4, { used: 1, limit: 1 }]);
  assert.match(remote.reason, /reach 70% or lower \(currently 74%\)/);
  assert.deepEqual([local.state, local.reason, local.cpuLimit, local.slotCap], ['ready', '', 80, { used: 2, limit: 2 }]);
  assert.equal(workspace.summary.text, '1 of 2 computers can take a launch now in Alpha.');
  assert.equal(launchCapacity(state, { workspaceId: 'beta' }).summary.text, 'Remote can take a launch now in Beta.');
  assert.equal(pair.summary.text, 'Remote cannot take a launch now in Alpha.');
  const offline = structuredClone(state);
  offline.launchStatus.computers[1].status = 'offline';
  assert.deepEqual(launchCapacity(offline, {}).computers.map(({ state: s }) => s), ['waiting', 'offline']);
  assert.equal(launchCapacity(offline, {}).summary.text, 'No computer can take a launch now.');
  const older = structuredClone(state);
  for (const comp of older.launchStatus.computers) delete comp.admission;
  assert.equal(launchCapacity(older, {}).summary.text, 'This hub does not report launch readiness yet.');

  assert.equal(formatLaunchPercent(61.734694), '61.7%');
  assert.equal(formatLaunchPercent(null), 'Unavailable');
  assert.equal(formatLaunchLoad(0.5700001), '0.57');
});

test('capacity shows one row per paired device and accounts for slots on legacy routes', () => {
  const computer = (id, route, name = 'Desktop') => ({ id, name, route,
    admission: { '': { ok: true }, work: { ok: true } } });
  const state = {
    workspaces: [{ id: 'work', allowedWorkerComputers: ['local', 'pair-first', 'desk-ssh'] }],
    launchOverrides: [{ computerId: 'pair-first', limits: { maxConcurrentClis: 2 } }],
    launchStatus: {
      used: 8, limit: 10,
      computers: [
        computer('local', 'Local', 'Hub'), computer('desk-ssh', 'SSH'),
        computer('device-first', 'Connect'), computer('pair-first', 'Connect'),
        computer('pair-second', 'Connect'), computer('legacy', 'SSH', 'Legacy'), computer('pair-viewer', 'Connect'),
      ],
      slots: ['local', 'desk-ssh', 'desk-ssh', 'device-first', 'pair-first', 'pair-first', 'legacy', 'pair-second']
        .map((computerId, index) => ({ computerId, workspaceId: index === 6 ? 'elsewhere' : 'work' })),
      waits: [{ computerId: 'device-first', name: 'Compile' }, { computerId: 'legacy', name: 'Lint' }],
    },
  };
  const connected = [
    { id: 'pair-first', ids: ['pair-first', 'device-first'], name: 'Desktop' },
    { id: 'pair-second', ids: ['pair-second'], name: 'Desktop' },
    { id: 'pair-viewer', name: 'Viewer', viewerOnly: true },
  ];
  const hub = launchCapacity(state, {}, connected);
  assert.deepEqual(hub.computers.map(row => [row.id, row.used, row.waiting]),
    [['local', 1, 0], ['pair-first', 3, 1], ['pair-second', 1, 0]]);
  assert.equal(new Set(hub.computers.map(row => row.name)).size, 3);
  assert.equal(hub.used, 8);
  assert.deepEqual(hub.additionalUsage, ['3 running via SSH']);
  const ws = launchCapacity(state, { workspaceId: 'work' }, connected);
  assert.deepEqual(ws.computers.map(row => row.name), ['Hub', 'Desktop']);
  assert.deepEqual(ws.additionalUsage, ['2 running via SSH', '1 running on other routes']);
  assert.equal(ws.used, 7);
  const first = launchCapacity(state, { computerId: 'pair-first' }, connected);
  assert.equal(first.used, 3);
  assert.deepEqual(first.caps.map(cap => cap.used), [8, 2]);
  assert.deepEqual(first.waits.map(wait => wait.name), ['Compile']);
  assert.deepEqual(first.additionalUsage, []);
});

test('older scheduler IDs use the workspace membership ID for launch limits in either direction', () => {
  const connected = [{ id: 'pair-desk', ids: ['pair-desk', 'device-desk'], name: 'Desk' }];
  for (const [route, member] of [['device-desk', 'pair-desk'], ['pair-desk', 'device-desk']]) {
    const state = {
      workspaces: [{ id: 'build', allowedWorkerComputers: [member] }],
      launchOverrides: [
        { computerId: member, limits: { maxCpuPercent: 70, maxConcurrentClis: 4 } },
        { computerId: route, limits: { maxCpuPercent: 90, maxConcurrentClis: 5 } },
      ],
      launchStatus: {
        used: 3, limit: 10,
        computers: [{ id: route, route: 'Connect', admission: { build: { ok: true } } }],
        slots: [member, route, route].map(computerId => ({computerId, workspaceId: 'build'})),
      },
    };
    const capacity = launchCapacity(state, { workspaceId: 'build', computerId: route }, connected);
    assert.deepEqual(capacity.computers.map(row => row.id), [member]);
    assert.equal(capacity.computer.id, member);
    assert.equal(capacity.used, 3);
    assert.equal(capacity.summary.ready, 1);
    assert.equal(capacity.cpu.value, 70);
    assert.deepEqual(capacity.caps.map(cap => [cap.used, cap.limit]), [[3, 10], [1, 4]]);
  }
});

test('two pairings claiming one device alias retain distinct rows and leave ambiguous jobs unassigned', () => {
  const pairIds = ['pair-one', 'pair-two'];
  const fleetComputers = pairIds.map(connectedPairId => ({
    computerId: 'device-shared', connectedPairId, label: 'Build', allowWorkers: true,
  }));
  const connected = allConnectedComputers({ fleetComputers });
  assert.deepEqual(connected.map(row => row.id).sort(), ['local', ...pairIds]);
  for (const row of connected) assert.ok(!row.ids.includes('device-shared'));
  const state = { launchStatus: {
    used: 3, limit: 10,
    computers: [...pairIds, 'device-shared'].map(id => ({ id, route: 'Connect', name: 'Build' })),
    slots: [...pairIds, 'device-shared'].map(computerId => ({ computerId })),
  } };
  const hub = launchCapacity(state, {}, connected);
  assert.deepEqual(hub.computers.map(row => [row.id, row.used]), pairIds.map(id => [id, 1]));
  assert.deepEqual(hub.additionalUsage, ['1 running on other routes']);
});

test('launch limit effects say what a typed limit would do with the current readings, using hub precedence', () => {
  const state = {
    maxCpuPercent: 60,
    maxLoadPerCore: 1.5,
    workspaces: [
      { id: 'alpha', name: 'Alpha', allowedWorkerComputers: ['pair-x', 'pair-y'] },
      { id: 'beta', name: 'Beta', allowedWorkerComputers: ['pair-y'] },
    ],
    launchOverrides: [{ computerId: 'pair-y', limits: { maxCpuPercent: 90, maxLoadPerCore: 3 } }],
    launchStatus: {
      used: 2, limit: 8, slots: [{ computerId: 'pair-x' }, { computerId: 'pair-y' }],
      computers: [
        { id: 'pair-x', name: 'X', cpuPercent: 57.9, loadPerCore: 0.6, admission: { '': { ok: true } } },
        { id: 'pair-y', name: 'Y', cpuPercent: 80, loadPerCore: 1.6, admission: { '': { ok: true } } },
        { id: 'pair-z', name: 'Z', status: 'offline', cpuPercent: null, loadPerCore: null, admission: {} },
      ],
    },
  };
  const hub = launchCapacity(state, {});
  // A hub default reaches only computers without a narrower limit for that field; offline computers are left out.
  assert.deepEqual(launchLimitEffect(hub, {}, 'maxCpuPercent', 50), { text: 'At 50%, X (57.9%) would wait.', warn: true });
  assert.deepEqual(launchLimitEffect(hub, {}, 'maxCpuPercent', 60), { text: 'X is at 57.9%, under 60%.', warn: false });
  assert.deepEqual(launchLimitEffect(hub, {}, 'maxCpuPercent', 100), { text: '100% turns the CPU check off.', warn: false });
  for (const bad of [0, 101, 2.5, NaN]) assert.deepEqual(launchLimitEffect(hub, {}, 'maxCpuPercent', bad), { text: '', warn: false });
  // Load waits at or above the limit, as admission does.
  assert.deepEqual(launchLimitEffect(hub, {}, 'maxLoadPerCore', 0.6), { text: 'At 0.6 per CPU, X (0.6) would wait.', warn: true });
  assert.equal(launchLimitEffect(hub, {}, 'maxLoadPerCore', 0.7).text, 'X is at 0.6, under 0.7 per CPU.');
  // A computer limit reaches its own computer; a workspace limit stops at a computer that has its own.
  const y = launchCapacity(state, { computerId: 'pair-y' });
  assert.deepEqual(launchLimitEffect(y, { computerId: 'pair-y' }, 'maxCpuPercent', 70), { text: 'At 70%, Y (80%) would wait.', warn: true });
  const alpha = launchCapacity(state, { workspaceId: 'alpha' });
  assert.equal(launchLimitEffect(alpha, { workspaceId: 'alpha' }, 'maxCpuPercent', 70).text, 'X is at 57.9%, under 70%.');
  const beta = launchCapacity(state, { workspaceId: 'beta' });
  assert.deepEqual(launchLimitEffect(beta, { workspaceId: 'beta' }, 'maxCpuPercent', 10), { text: 'A narrower limit already applies to Y.', warn: false });
  const plain = launchCapacity({ ...state, launchOverrides: [] }, {});
  assert.equal(launchLimitEffect(plain, {}, 'maxCpuPercent', 95).text, 'All 2 computers are under 95%. Busiest: Y at 80%.');
  assert.deepEqual(launchLimitEffect(plain, {}, 'maxCpuPercent', 10),
    { text: 'At 10%, X (57.9%) and Y (80%) would wait.', warn: true });

  assert.deepEqual(launchClisEffect({ used: 2, hubLimit: 8, scoped: false }, 8), { text: '2 running across the hub; 6 more can start.', warn: false });
  assert.deepEqual(launchClisEffect({ used: 2, hubLimit: 8, scoped: true }, 2),
    { text: '2 running here. New launches wait until fewer than 2 are running; running CLIs keep going.', warn: true });
  assert.equal(launchClisEffect({ used: 1, hubLimit: 8, scoped: true }, 1).text,
    '1 running here. New launches wait until none are running; running CLIs keep going.');
  assert.equal(launchClisEffect({ used: 2, hubLimit: 8, scoped: true }, null).text, '2 running here. No extra cap; the hub cap of 8 applies.');
  assert.equal(launchFallbackEffect(600).text, 'After a computer is unreachable for 10 minutes, its running workers restart once on another allowed computer.');
  assert.match(launchFallbackEffect(20).text, /^After a computer is unreachable for 35 seconds, .* 35 seconds is the minimum\.$/);
  assert.equal(launchFallbackEffect(0).text, '');
});

test('connected computer list shows the local hub and paired devices with resources and workspace roles', () => {
  const merged = allConnectedComputers({
    localComputerId: 'dev-laptop',
    localTelemetry: {
      hostRamTotalGiB: 48,
      hostRamUsedGiB: 20,
      hostCpuCount: 16,
      hostLoad1m: 1.25,
    },
    configured: [
      {
        id: 'local',
        name: 'This computer',
        local: true,
        status: 'online',
        reachable: true,
        clis: ['agy', 'claude', 'codex', 'grok'],
      },
      {
        id: 'build-linux-01',
        name: 'Build-Linux-01',
        sshTarget: 'build-linux',
        status: 'online',
        reachable: true,
        clis: ['claude', 'codex'],
        probe: {
          reachable: true,
          resources: {
            availableBytes: 24 * (1024 ** 3),
            totalBytes: 32 * (1024 ** 3),
            cores: 8,
            load1m: 1.5,
          },
        },
      },
      {
        id: 'offline-ssh',
        name: 'Archive-Server',
        sshTarget: 'archive-host',
        status: 'offline',
        reachable: false,
        probe: { reachable: false, error: 'Connection refused' },
      },
    ],
    fleetComputers: [
      {
        computerId: 'dev-laptop',
        connectedPairId: null,
        label: 'DevLaptop',
        platform: 'linux',
        folder: '/home/user/Work',
        allowWorkers: true,
        transport: 'local',
      },
      {
        computerId: 'device-aaa',
        connectedPairId: 'pair-build01',
        label: 'Build-Linux-01',
        platform: 'linux',
        folder: '/home/user/builds',
        allowWorkers: true,
        transport: 'FRA / ToolsEnabled Connect',
      },
      {
        computerId: 'device-win',
        connectedPairId: 'pair-win01',
        label: 'WORKSTATION-WIN',
        platform: 'win32',
        folder: 'C:\\Users\\user\\Work',
        allowWorkers: true,
        transport: 'FRA / ToolsEnabled Connect',
      },
      {
        computerId: 'device-view',
        connectedPairId: 'pair-tablet01',
        label: 'Tablet-Viewer',
        platform: 'linux',
        folder: '/home/user/view',
        allowWorkers: false,
        transport: 'FRA / ToolsEnabled Connect',
      },
    ],
    connectDevices: [
      { id: 'local', name: 'DevLaptop', status: 'connected', transport: 'local', workAllowed: true },
      { id: 'pair-build01', name: 'Build-Linux-01', status: 'connected', transport: 'ToolsEnabled Connect', workAllowed: true },
      { id: 'pair-win01', name: 'WORKSTATION-WIN', status: 'connected', transport: 'ToolsEnabled Connect', workAllowed: true },
      { id: 'pair-tablet01', name: 'Tablet-Viewer', status: 'connected', transport: 'ToolsEnabled Connect', workAllowed: false },
      { id: 'pair-archive', name: 'Archive-Server', status: 'offline', workAllowed: true },
      { id: 'pair-paused01', name: 'MacBook-Air', status: 'paused', transport: 'ToolsEnabled Connect', workAllowed: false },
    ],
    resourcesById: {
      local: { freeDiskBytes: 250 * (1024 ** 3) },
      'pair-build01': { cores: 8, cpuCount: 8 },
      'pair-win01': {
        totalMemBytes: 38 * (1024 ** 3),
        availMemBytes: 19 * (1024 ** 3),
        cpuCount: 16,
        cpuBusyPercent: 12.4,
        freeDiskBytes: 590 * (1024 ** 3),
        clis: ['claude', 'grok'],
      },
      'pair-tablet01': {
        probeRestricted: true,
        resourceNote: 'Viewer-only (no worker probe)',
      },
    },
    workspaces: [
      {
        id: 'ws-main',
        name: 'Personal',
        computerId: 'local',
        computers: [
          { computerId: 'local', allowWorkers: true },
          { computerId: 'build-linux-01', allowWorkers: true },
          { computerId: 'pair-build01', allowWorkers: true },
          { computerId: 'pair-win01', allowWorkers: true },
          { computerId: 'pair-tablet01', allowWorkers: false },
        ],
      },
      {
        id: 'ws-client',
        name: 'ClientOps',
        computerId: 'local',
        computers: [
          { computerId: 'local', allowWorkers: true },
          { computerId: 'pair-win01', allowWorkers: false },
          { computerId: 'pair-tablet01', allowWorkers: false },
        ],
      },
      {
        id: 'ws-build',
        name: 'BuildLab',
        computerId: 'pair-build01',
        computers: [
          { computerId: 'build-linux-01', allowWorkers: true },
          { computerId: 'pair-build01', allowWorkers: true },
          { computerId: 'pair-tablet01', allowWorkers: false },
        ],
      },
    ],
  });

  // Exactly 6 unique computers (local + Build-Linux-01 deduplicated across SSH/Fleet/Connect + 4 others).
  assert.deepEqual(
    merged.map((c) => c.name),
    ['DevLaptop', 'Build-Linux-01', 'WORKSTATION-WIN', 'Tablet-Viewer', 'MacBook-Air', 'Archive-Server']
  );

  // Local machine upgraded from generic "This computer" to real label, merges localTelemetry + disk probe + workspace roles.
  assert.equal(merged[0].local, true);
  assert.equal(merged[0].online, true);
  assert.equal(merged[0].platformLabel, 'Linux');
  assert.equal(merged[0].transportLabel, 'Local');
  assert.equal(merged[0].roleLabel, 'This computer');
  assert.deepEqual(merged[0].clis, ['agy', 'claude', 'codex', 'grok']);
  assert.equal(merged[0].resources?.cpuCount, 16);
  assert.equal(merged[0].resources?.freeDiskBytes, 250 * (1024 ** 3));
  assert.deepEqual(
    merged[0].workspaceRoles.map((w) => [w.workspaceName, w.role]),
    [['Personal', 'Primary'], ['ClientOps', 'Primary']]
  );

  // The paired identity supplies the row, resources, folder and workspace roles.
  assert.equal(merged[1].transportLabel, 'Connect');
  assert.equal(merged[1].roleLabel, 'Leads + Workers');
  assert.equal(merged[1].online, true);
  assert.equal(merged[1].resources?.cores, 8);
  assert.equal(merged[1].resources?.cpuCount, 8);
  assert.equal(merged[1].folder, '/home/user/builds');
  assert.deepEqual(
    merged[1].workspaceRoles.map((w) => [w.workspaceName, w.role]),
    [['Personal', 'Leads+Work'], ['BuildLab', 'Primary']]
  );

  // Windows workstation is full work-ready (Leads + Workers), shows live resources + CLIs, AND reflects per-workspace roles (Leads+Work vs Viewer).
  assert.equal(merged[2].platformLabel, 'Windows');
  assert.equal(merged[2].transportLabel, 'Connect');
  assert.equal(merged[2].allowLeads, true);
  assert.equal(merged[2].allowWorkers, true);
  assert.equal(merged[2].viewerOnly, false);
  assert.equal(merged[2].roleLabel, 'Leads + Workers');
  assert.deepEqual(merged[2].clis, ['claude', 'grok']);
  assert.match(formatComputerResourcesSummary(merged[2].resources), /19\.0\/38\.0 GiB free · 16 cores \(12%\) · 590G disk free/);
  assert.match(formatComputerResourcesSummary(merged[2].resources, { compact: true }), /19\.0\/38G · 16c \(12%\) · 590G disk/);
  assert.deepEqual(
    merged[2].workspaceRoles.map((w) => [w.workspaceName, w.role, w.viewerOnly]),
    [['Personal', 'Leads+Work', false], ['ClientOps', 'Viewer', true]]
  );

  // Viewer-only device is clearly marked viewerOnly across all attached workspaces and carries honest probe note.
  assert.equal(merged[3].viewerOnly, true);
  assert.equal(merged[3].allowWorkers, false);
  assert.equal(merged[3].roleLabel, 'Viewer only');
  assert.equal(formatComputerResourcesSummary(merged[3].resources), 'Viewer-only (no worker probe)');
  assert.deepEqual(
    merged[3].workspaceRoles.map((w) => [w.workspaceName, w.role]),
    [['Personal', 'Viewer'], ['ClientOps', 'Viewer'], ['BuildLab', 'Viewer']]
  );

  // Paused and offline machines retain exact status, carry honest resource note, are NEVER mislabeled Viewer only, and sort at the end.
  assert.equal(merged[4].status, 'paused');
  assert.equal(merged[4].online, false);
  assert.equal(merged[4].viewerOnly, false);
  assert.equal(formatComputerResourcesSummary(merged[4].resources), 'Paused');
  assert.equal(merged[5].status, 'offline');
  assert.equal(merged[5].online, false);
  assert.equal(merged[5].viewerOnly, false);
  assert.equal(formatComputerResourcesSummary(merged[5].resources), 'Offline');
});

test('identically named pairings stay distinct while saved SSH profiles stay out of the computer list', () => {
  const devices = ['pair-first', 'pair-second'].map(id => ({id, name: 'Desktop', status: 'connected', workAllowed: true}));
  const configured = [{id: 'desktop-ssh', name: 'Desktop', sshTarget: 'desktop'}];
  const rows = allConnectedComputers({configured, connectDevices: devices});
  assert.deepEqual(rows.map(row => row.id).sort(), ['local', 'pair-first', 'pair-second']);
});

test('an offline paired computer remains offline with an online same-name SSH profile and no broker response', () => {
  const configured = [{id: 'build-ssh', name: 'Build', reachable: true, sshTarget: 'build'}];
  const fleetComputers = [{computerId: 'device-build', connectedPairId: 'pair-build', label: 'Build', status: 'offline'}];
  const rows = allConnectedComputers({configured, fleetComputers});
  assert.deepEqual(rows.map(({id, status}) => [id, status]), [['local', 'online'], ['pair-build', 'offline']]);
  assert.equal(configured[0].sshTarget, 'build');
});


test('allConnectedComputers works cleanly with default local-only input', () => {
  const merged = allConnectedComputers({});
  assert.equal(merged.length, 1);
  assert.equal(merged[0].local, true);
  assert.equal(merged[0].name, 'This computer');
  assert.equal(merged[0].online, true);
});

test('GET /api/computers/resources returns local metrics and per-peer Connect probe telemetry while handling viewer-only 403', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-comp-res-'));
  const stateDir = path.join(dir, 'state');
  const tokenFile = path.join(dir, 'connect.token');
  fs.writeFileSync(tokenFile, 'test-res-token-456\n', { mode: 0o600 });

  let probeCalls = 0;
  const broker = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      if (body.op === 'status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          value: {
            computers: [
              { pairId: 'pair-win99', name: 'Win-Workstation', state: 'connected', folder: 'C:\\Work', platform: 'win32', allowWorkers: true, workAllowed: true },
              { pairId: 'pair-view99', name: 'Tablet-Viewer', state: 'connected', folder: '/home/user/view', platform: 'linux', allowWorkers: false, workAllowed: false },
            ],
          },
        }));
        return;
      }
      if (body.op === 'probe') {
        probeCalls += 1;
        if (body.pairId === 'pair-win99') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            value: {
              ok: true,
              platform: 'win32',
              arch: 'x64',
              cliCapabilities: { claude: true, codex: false, grok: true, gemini: true },
              resources: {
                cpuCount: 16,
                cpuBusyPercent: probeCalls === 1 ? 8.51 : -1,
                totalMemBytes: 38 * (1024 ** 3),
                availMemBytes: 21 * (1024 ** 3),
                freeDiskBytes: 512 * (1024 ** 3),
              },
            },
          }));
          return;
        }
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'viewer_only' }));
        return;
      }
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'unsupported_op' }));
    });
  });

  let server;
  try {
    await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
    const brokerPort = broker.address().port;
    server = createHarnessServer({
      port: 0,
      stateDir,
      defaultWorkspace: dir,
      execMode: 'preview',
      disableDoctorMonitor: true,
      disableTeloginsWatch: true,
      connectConfig: {
        localName: 'Primary-Laptop',
        brokerUrl: `http://127.0.0.1:${brokerPort}`,
        tokenFile,
      },
    });
    const { url } = await server.listen();

    // Cross-origin request must be blocked.
    const badRes = await fetch(`${url}/api/computers/resources`, {
      headers: { origin: 'https://evil.example.org' },
    });
    assert.equal(badRes.status, 403);

    // Same-origin / loopback request returns local + probed Win peer + viewer-only peer note.
    const r1 = await fetch(`${url}/api/computers/resources`);
    assert.equal(r1.status, 200);
    const data1 = await r1.json();
    assert.equal(data1.ok, true);
    assert.ok(data1.resourcesById.local?.totalMemBytes > 0, 'local RAM probed');
    assert.ok(data1.resourcesById.local?.cpuCount > 0, 'local CPU probed');
    assert.equal(data1.resourcesById['pair-win99']?.cpuCount, 16);
    assert.equal(data1.resourcesById['pair-win99']?.cpuBusyPercent, 8.51);
    assert.equal(data1.resourcesById['pair-win99']?.freeDiskBytes, 512 * (1024 ** 3));
    assert.deepEqual(data1.resourcesById['pair-win99']?.clis, ['claude', 'grok', 'agy']);
    assert.equal(data1.resourcesById['pair-view99']?.probeRestricted, true);
    assert.match(data1.resourcesById['pair-view99']?.resourceNote || '', /Viewer-only/i);
    assert.equal(probeCalls, 1, 'viewer-only peer skipped probe without error');

    // Cached second call does not re-probe; ?refresh=1 forces re-probe.
    const r2 = await fetch(`${url}/api/computers/resources`);
    assert.equal(r2.status, 200);
    assert.equal(probeCalls, 1, 'cached within TTL');

    const r3 = await fetch(`${url}/api/computers/resources?refresh=1`);
    assert.equal(r3.status, 200);
    assert.equal(probeCalls, 2, 'refresh=1 bypasses cache');
    const refreshed = await r3.json();
    assert.equal(refreshed.resourcesById['pair-win99'].cpuBusyPercent, null, 'invalid CPU telemetry stays unknown');
  } finally {
    await server?.close?.();
    await new Promise((resolve) => broker.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TUI --view system renders all connected computers with live resources and per-workspace roles in dark and light themes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-sys-comp-'));
  const stateDir = path.join(dir, 'state');
  const tokenFile = path.join(dir, 'connect.token');
  fs.writeFileSync(tokenFile, 'test-connect-token-123\n', { mode: 0o600 });

  // Fake local Connect broker answering status + per-peer probe.
  const broker = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      if (body.op === 'probe') {
        if (body.pairId === 'pair-box1') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            value: {
              ok: true,
              platform: 'linux',
              cliCapabilities: { claude: true, gemini: true },
              resources: {
                cpuCount: 8,
                cpuBusyPercent: 22,
                totalMemBytes: 32 * (1024 ** 3),
                availMemBytes: 24 * (1024 ** 3),
                freeDiskBytes: 420 * (1024 ** 3),
              },
            },
          }));
          return;
        }
        if (body.pairId === 'pair-win1') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            value: {
              ok: true,
              platform: 'win32',
              cliCapabilities: { claude: true, grok: true },
              resources: {
                cpu: { logicalProcessors: 16, busyPercent: 6 },
                memory: { physicalTotalBytes: 38 * (1024 ** 3), physicalAvailableBytes: 19 * (1024 ** 3) },
                freeDiskBytes: 590 * (1024 ** 3),
              },
            },
          }));
          return;
        }
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'viewer_only' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        value: {
          computers: [
            { pairId: 'pair-box1', name: 'Linux-Workstation', state: 'connected', folder: '/home/user/work', platform: 'linux', allowWorkers: true, workAllowed: true },
            { pairId: 'pair-win1', name: 'Win-Workstation', state: 'connected', folder: 'C:\\Work', platform: 'win32', allowWorkers: true, workAllowed: true },
            { pairId: 'pair-tab1', name: 'Mobile-Viewer', state: 'connected', folder: '/home/user/view', platform: 'linux', allowWorkers: false, workAllowed: false },
          ],
        },
      }));
    });
  });

  let server;
  try {
    await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
    const brokerPort = broker.address().port;
    server = createHarnessServer({
      port: 0,
      stateDir,
      defaultWorkspace: dir,
      execMode: 'preview',
      disableDoctorMonitor: true,
      disableTeloginsWatch: true,
      connectConfig: {
        localName: 'Primary-Laptop',
        brokerUrl: `http://127.0.0.1:${brokerPort}`,
        tokenFile,
      },
    });
    const { url } = await server.listen();
    const origin = new URL(url).origin;

    // Configure two workspaces with distinct computer roles.
    const ws1 = await fetch(`${url}/api/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({
        action: 'upsert',
        id: 'ws-alpha',
        name: 'Alpha',
        computerId: 'local',
        computers: [
          { computerId: 'local', allowWorkers: true },
          { computerId: 'pair-box1', allowWorkers: true },
          { computerId: 'pair-win1', allowWorkers: true },
          { computerId: 'pair-tab1', allowWorkers: false },
        ],
      }),
    });
    assert.equal(ws1.status, 200);
    const ws2 = await fetch(`${url}/api/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({
        action: 'upsert',
        id: 'ws-beta',
        name: 'Beta',
        computerId: 'local',
        computers: [
          { computerId: 'local', allowWorkers: true },
          { computerId: 'pair-win1', allowWorkers: false },
          { computerId: 'pair-tab1', allowWorkers: false },
        ],
      }),
    });
    assert.equal(ws2.status, 200);

    for (const theme of ['dark', 'light']) {
      const { stdout } = await execFileAsync(
        process.execPath,
        // Tall enough for the Launch capacity and Doctor cards above this card.
        [TUI_SCRIPT, '--url', url, '--view', 'system', '--snapshot-ansi', '128x54', '--theme', theme],
        { timeout: 15000 }
      );
      const plain = stdout.replace(ANSI_RE, '');
      assert.match(plain, /CONNECTED COMPUTERS/, `${theme}: renders Connected Computers card`);
      assert.match(plain, /Primary-Laptop/, `${theme}: shows local computer name`);
      assert.match(plain, /Linux-Workstation/, `${theme}: shows connected Linux workstation`);
      assert.match(plain, /Win-Workstation/, `${theme}: shows connected Windows workstation`);
      assert.match(plain, /Mobile-Viewer/, `${theme}: shows viewer-only connected peer`);
      assert.match(plain, /19\.0\/38G · 16c \(6%\) · 590G disk/, `${theme}: shows live Windows peer resources`);
      assert.match(plain, /24\.0\/32G · 8c \(22%\) · 420G disk/, `${theme}: shows live Linux peer resources`);
      assert.match(plain, /Viewer-only \(no worker probe\)/, `${theme}: shows honest viewer-only note`);
      assert.match(plain, /Workspaces:.*Alpha: Primary · Beta: Primary/, `${theme}: shows local per-workspace roles`);
      assert.match(plain, /Workspaces:\s+Alpha: Leads\+Work · Beta: Viewer/, `${theme}: shows per-workspace role difference on Win-Workstation`);
      assert.match(plain, /4\/4 online/, `${theme}: shows accurate online summary`);
    }
  } finally {
    await server?.close?.();
    await new Promise((resolve) => broker.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GUI (Playwright): System page renders per-computer live resources and per-workspace roles, and Shift+ArrowDown walks/scrolls sidebar', async (t) => {
  let playwright = null;
  try { playwright = require(process.env.TEHARNESS_PLAYWRIGHT || 'playwright-core'); } catch {
    t.skip('Playwright not installed in node_modules');
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-gui-sys-'));
  const stateDir = path.join(dir, 'state');
  const tokenFile = path.join(dir, 'connect.token');
  fs.writeFileSync(tokenFile, 'test-gui-sys-token\n', { mode: 0o600 });

  let probeCount = 0;
  const broker = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      if (body.op === 'probe') {
        probeCount += 1;
        if (body.pairId === 'pair-win2') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            value: {
              ok: true,
              platform: 'win32',
              cliCapabilities: { claude: true, grok: true },
              resources: {
                cpu: { logicalProcessors: 16, busyPercent: 14 },
                memory: { physicalTotalBytes: 38 * (1024 ** 3), physicalAvailableBytes: 19 * (1024 ** 3) },
                freeDiskBytes: 590 * (1024 ** 3),
              },
            },
          }));
          return;
        }
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'viewer_only' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        value: {
          computers: [
            { pairId: 'pair-win2', name: 'Win-Workstation', state: 'connected', folder: 'C:\\Work', platform: 'win32', allowWorkers: true, workAllowed: true },
            { pairId: 'pair-tab2', name: 'Mobile-Viewer', state: 'connected', folder: '/home/user/view', platform: 'linux', allowWorkers: false, workAllowed: false },
          ],
        },
      }));
    });
  });

  let server;
  let browser;
  try {
    await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
    const brokerPort = broker.address().port;
    server = createHarnessServer({
      port: 0,
      stateDir,
      defaultWorkspace: dir,
      execMode: 'preview',
      disableDoctorMonitor: true,
      disableTeloginsWatch: true,
      connectConfig: {
        localName: 'Primary-Laptop',
        brokerUrl: `http://127.0.0.1:${brokerPort}`,
        tokenFile,
      },
    });
    const { url } = await server.listen();
    const origin = new URL(url).origin;

    for (const wsBody of [
      {
        action: 'upsert',
        id: 'ws-alpha',
        name: 'Alpha',
        computerId: 'local',
        computers: [
          { computerId: 'local', allowWorkers: true },
          { computerId: 'pair-win2', allowWorkers: true },
          { computerId: 'pair-tab2', allowWorkers: false },
        ],
      },
      {
        action: 'upsert',
        id: 'ws-beta',
        name: 'Beta',
        computerId: 'local',
        computers: [
          { computerId: 'local', allowWorkers: true },
          { computerId: 'pair-win2', allowWorkers: false },
          { computerId: 'pair-tab2', allowWorkers: false },
        ],
      },
    ]) {
      const r = await fetch(`${url}/api/workspaces`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify(wsBody),
      });
      assert.equal(r.status, 200);
    }

    browser = await playwright.chromium.launch({
      headless: true,
      executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome',
      args: ['--password-store=basic'],
    });
    const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    page.setDefaultTimeout(6000);
    await page.goto(url, { waitUntil: 'domcontentloaded' });

    // Switch to Doctor / System tab (Alt+5)
    await page.click('.tab-btn[data-view="doctor"]');
    assert.match(await page.locator('.tab-btn[data-view="doctor"]').innerText(), /System/);
    await page.waitForSelector('#system-launch-title');
    const launchPanel = await page.locator('.system-launch').innerText();
    assert.match(launchPanel, /0 \/ 8 hub CLI slots in use/);
    assert.match(launchPanel, /CPU limit off/);
    assert.match(launchPanel, /No launches waiting/);
    assert.match(await page.locator('.system-launch-summary').innerText(), /^(All 2 computers|1 of 2 computers|No computer) can take a launch now\.$/);
    assert.equal(await page.locator('.launch-target').count(), 2);
    await page.waitForFunction(() => {
      const txt = document.querySelector('#doctor-connected-computers .doc-computers-grid')?.textContent || '';
      return txt.includes('Win-Workstation') && txt.includes('590G disk free') && txt.includes('Mobile-Viewer');
    });

    await page.setViewportSize({ width: 390, height: 820 });
    await page.locator('#launch-workspace').selectOption('ws-alpha');
    assert.equal(await page.locator('#launch-computer option[value="pair-win2"]').count(), 1);
    assert.equal(await page.locator('#launch-computer option[value="pair-tab2"]').count(), 0);
    await page.getByRole('button', { name: /^Win-Workstation: / }).click();
    assert.equal(await page.locator('#launch-computer').inputValue(), 'pair-win2');
    await page.waitForFunction(() => /^Win-Workstation can(not)? take a launch now in Alpha\.$/.test(document.querySelector('.system-launch-summary')?.textContent || ''));
    assert.equal(await page.locator('.launch-target').count(), 1);
    for (const [scope, maxConcurrentClis] of [
      ['workspaceId=ws-alpha', 3],
      ['computerId=pair-win2', 2],
      ['workspaceId=ws-alpha&computerId=pair-win2', 1],
    ]) {
      const result = await fetch(url + '/api/launch-limits?' + scope, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify({ maxConcurrentClis }),
      });
      assert.equal(result.status, 200);
    }
    await page.waitForFunction(() => document.querySelectorAll('.system-launch-caps li').length === 3);
    const caps = await page.getByRole('list', { name: 'Applicable CLI slot limits' }).innerText();
    assert.match(caps, /Workspace\s+Alpha\s+0 \/ 3 slots/);
    assert.match(caps, /Computer\s+Win-Workstation\s+0 \/ 2 slots/);
    assert.match(caps, /Workspace \+ computer\s+Alpha \/ Win-Workstation\s+0 \/ 1 slots/);
    await page.getByRole('button', { name: 'Edit limits', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Launch limits' });
    assert.equal(await dialog.locator('#cli-limits-workspace').inputValue(), 'ws-alpha');
    assert.equal(await dialog.locator('#cli-limits-computer').inputValue(), 'pair-win2');
    await dialog.locator('input[name=maxCpuPercent]').fill('71');
    assert.match(await dialog.locator('#cli-limits-scope').innerText(), /^Applies to the Alpha workspace on Win-Workstation$/);
    assert.match(await dialog.locator('#cli-cpu-effect').innerText(), /^(Win-Workstation is at .+, under 71%\.|At 71%, Win-Workstation \()/);
    assert.match(await dialog.locator('#cli-clis-effect').innerText(), /^0 running here; 1 more can start\.$/);
    // Unsaved edits keep the scope: the picker refuses and goes back.
    await dialog.locator('#cli-limits-workspace').selectOption('');
    assert.equal(await dialog.locator('#cli-limits-status').innerText(), 'Save or cancel before changing scope.');
    assert.equal(await dialog.locator('#cli-limits-workspace').inputValue(), 'ws-alpha');
    await dialog.getByRole('button', { name: 'Save limits' }).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.querySelector('.system-launch')?.textContent.includes('71%'));
    assert.equal(await page.locator('.system-launch').evaluate(el => el.scrollWidth <= el.clientWidth), true);
    // A 1% pair limit makes the scheduler hold launches there; the target says so with the scheduler's reason.
    const strict = await fetch(url + '/api/launch-limits?workspaceId=ws-alpha&computerId=pair-win2', {
      method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ maxCpuPercent: 1 }),
    });
    assert.equal(strict.status, 200);
    await page.waitForFunction(() => document.querySelector('.launch-target')?.dataset.state === 'waiting');
    assert.match(await page.locator('.launch-target-reason').innerText(), /^Waiting for (CPU usage|a CPU usage reading) on Win-Workstation/);
    assert.match(await page.locator('.system-launch-summary').innerText(), /^Win-Workstation cannot take a launch now in Alpha\.$/);
    assert.equal(await page.locator('.system-launch').evaluate(el => el.scrollWidth <= el.clientWidth), true);
    await page.getByRole('button', { name: /^Win-Workstation: Waiting/ }).click();
    assert.equal(await page.locator('#launch-computer').inputValue(), '');
    await page.locator('#launch-workspace').selectOption('ws-beta');
    assert.equal(await page.locator('#launch-computer').inputValue(), '');
    assert.equal(await page.locator('#launch-computer option[value="pair-win2"]').count(), 0);
    // The dialog's pickers change the same selection as the section and reload the limits for it.
    await page.getByRole('button', { name: 'Edit limits', exact: true }).click();
    assert.equal(await dialog.locator('#cli-limits-workspace').inputValue(), 'ws-beta');
    await dialog.locator('#cli-limits-workspace').selectOption('');
    await page.waitForFunction(() => document.querySelector('#cli-limits-scope')?.textContent === 'Hub defaults for every workspace and computer'
      && !document.querySelector('#cli-limits input[name=maxCpuPercent]').disabled);
    assert.equal(await page.locator('#launch-workspace').inputValue(), '');
    assert.equal(await dialog.locator('#cli-limits-workspace').evaluate(el => el === document.activeElement), true);
    assert.match(await dialog.locator('#cli-clis-effect').innerText(), /^0 running across the hub; 8 more can start\.$/);
    assert.match(await dialog.locator('#cli-fallback-effect').innerText(), /^After a computer is unreachable for .+, its running workers restart once on another allowed computer\./);
    await dialog.locator('#cli-limits-close').click();
    await dialog.waitFor({ state: 'hidden' });
    await page.setViewportSize({ width: 1280, height: 820 });

    const cards = await page.evaluate(() => Array.from(document.querySelectorAll('#doctor-connected-computers .doc-comp-card')).map((el) => ({
      name: el.querySelector('.doc-role-title')?.textContent?.trim() || '',
      resources: el.querySelector('.doc-comp-res')?.textContent?.trim() || '',
      hasMeter: Boolean(el.querySelector('.doc-comp-meter')),
      wsPills: Array.from(el.querySelectorAll('.doc-comp-ws-pill')).map((p) => p.textContent.trim().replace(/\s+/g, ' ')),
    })));
    assert.equal(cards.length, 3, `expected 3 computer cards, got ${cards.length}`);

    const localCard = cards.find((c) => c.name === 'Primary-Laptop');
    assert.ok(localCard, 'local computer card present');
    assert.equal(localCard.hasMeter, true, 'local card renders RAM usage meter');
    assert.match(localCard.resources, /GiB free/);
    assert.ok(localCard.wsPills.some((p) => p.includes('Alpha') && p.includes('Primary')), 'local shows Alpha Primary');
    assert.ok(localCard.wsPills.some((p) => p.includes('Beta') && p.includes('Primary')), 'local shows Beta Primary');

    const winCard = cards.find((c) => c.name === 'Win-Workstation');
    assert.ok(winCard, 'Win-Workstation card present');
    assert.equal(winCard.hasMeter, true, 'Win-Workstation card renders RAM usage meter');
    assert.match(winCard.resources, /19\.0\/38\.0 GiB free · 16 cores \(14%\) · 590G disk free/);
    assert.ok(winCard.wsPills.some((p) => p.includes('Alpha') && p.includes('Leads + Workers')), 'Win shows Alpha Leads + Workers');
    assert.ok(winCard.wsPills.some((p) => p.includes('Beta') && p.includes('Viewer')), 'Win shows Beta Viewer');

    const viewerCard = cards.find((c) => c.name === 'Mobile-Viewer');
    assert.ok(viewerCard, 'Mobile-Viewer card present');
    assert.equal(viewerCard.hasMeter, false, 'viewer-only card omits RAM meter');
    assert.match(viewerCard.resources, /Viewer-only \(no worker probe\)/);
    assert.ok(viewerCard.wsPills.some((p) => p.includes('Alpha') && p.includes('Viewer')), 'Mobile-Viewer shows Alpha Viewer');

    // Clicking Refresh triggers ?refresh=1 re-probe
    const beforeRefresh = probeCount;
    await page.click('#btn-doctor-refresh-computers');
    await page.waitForFunction(() => true);
    await page.waitForTimeout(150);
    assert.ok(probeCount > beforeRefresh, 'Refresh button triggers live re-probe');

    // Verify Shift+ArrowDown walks leads in workspace-grouped rail order & scrolls hidden leads into view
    await page.click('.tab-btn[data-view="chat"]');
    const createdIds = [];
    for (let i = 1; i <= 12; i++) {
      const r = await fetch(`${url}/api/leads`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify({ name: `ScrollLead ${String(i).padStart(2, '0')}`, workspaceId: i % 2 === 0 ? 'ws-beta' : 'ws-alpha', provider: 'claude', mode: 'READ' }),
      });
      assert.equal(r.status, 201);
      createdIds.push((await r.json()).lead.id);
    }
    await page.setViewportSize({ width: 1280, height: 480 });
    await page.locator(`.lead-item[data-lead-id="${createdIds[11]}"]`).waitFor({ state: 'attached' });
    // Blur editable textarea and click top visible lead, then press Shift+ArrowDown across workspace groups
    const firstLeadId = await page.evaluate(() => document.querySelector('#leads-list .lead-item')?.dataset.leadId);
    await page.locator(`.lead-item[data-lead-id="${firstLeadId}"]`).click();
    await page.evaluate(() => { document.activeElement?.blur?.(); const el = document.querySelector('#leads-list'); if (el) el.scrollTop = 0; });
    const domOrder = await page.evaluate(() => Array.from(document.querySelectorAll('#leads-list .lead-item')).map((el) => el.dataset.leadId));
    const visited = [];
    for (let step = 0; step < domOrder.length - 1; step++) {
      await page.keyboard.press('Shift+ArrowDown');
      await page.waitForTimeout(25);
      const curId = await page.evaluate(() => document.querySelector('#leads-list .lead-item.active')?.dataset.leadId);
      visited.push(curId);
    }
    assert.deepEqual(visited, domOrder.slice(1), 'Shift+ArrowDown follows exact workspace-grouped visual rail order');
    const bottomCheck = await page.evaluate(() => {
      const list = document.querySelector('#leads-list');
      const active = list?.querySelector('.lead-item.active');
      const lr = list.getBoundingClientRect();
      const ar = active.getBoundingClientRect();
      return { scrollTop: list.scrollTop, visible: ar.top >= lr.top - 2 && ar.bottom <= lr.bottom + 2 };
    });
    assert.ok(bottomCheck.scrollTop > 0, 'Shift+ArrowDown scrolled hidden bottom leads into view');
    assert.equal(bottomCheck.visible, true, 'bottom active lead is visible inside sidebar');
  } finally {
    await browser?.close?.();
    await server?.close?.();
    await new Promise((resolve) => broker.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
