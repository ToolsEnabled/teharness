import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { selectAutoWorkerComputer, isAutoComputerSelection } from '../server/lib/auto-worker-placement.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';

test('selectAutoWorkerComputer uses bundled Fleet choosePlacement to pick idle Windows workstation over busy local and never picks viewer-only', () => {
  const now = Date.now();
  const winPair = 'pair-' + 'a'.repeat(32);
  const linuxPair = 'pair-' + 'b'.repeat(32);
  const surfacePair = 'pair-' + 'c'.repeat(32);

  assert.equal(isAutoComputerSelection(undefined), true);
  assert.equal(isAutoComputerSelection(''), true);
  assert.equal(isAutoComputerSelection('auto'), true);
  assert.equal(isAutoComputerSelection('local'), false);
  assert.equal(isAutoComputerSelection(winPair), false);

  const lead = { id: 'lead-1', workspaceId: 'ws-business', computerId: 'local', workspace: '/work' };
  const fleetDevices = [
    { computerId: 'work-laptop', transport: 'local', label: 'Work-Laptop', platform: 'linux', allowWorkers: true, policyAllowWorkers: true, deviceWorkAllowed: true, status: 'connected' },
    { computerId: 'device-win', connectedPairId: winPair, label: 'Workstation-Win', platform: 'win32', folder: 'C:\\work\\win', allowWorkers: true, policyAllowWorkers: true, deviceWorkAllowed: true, status: 'connected', transport: 'FRA / ToolsEnabled Connect', clis: ['claude', 'codex', 'grok'] },
    { computerId: 'device-desk', connectedPairId: linuxPair, label: 'Workstation-Linux', platform: 'linux', folder: '/work/linux', allowWorkers: true, policyAllowWorkers: true, deviceWorkAllowed: true, status: 'connected', transport: 'FRA / ToolsEnabled Connect', clis: ['claude', 'codex', 'grok', 'agy'] },
    { computerId: 'device-surf', connectedPairId: surfacePair, label: 'Viewer-Tablet', platform: 'linux', folder: '/work/viewer', allowWorkers: false, policyAllowWorkers: false, deviceWorkAllowed: false, status: 'connected', transport: 'FRA / ToolsEnabled Connect' },
  ];
  const resourcesSnapshot = {
    devices: [
      { id: 'local', name: 'Work-Laptop', platform: 'linux', resources: { cpuCount: 16, cpuBusyPercent: 65, totalMemBytes: 50e9, availMemBytes: 24e9, measuredAtMs: now } },
      { id: winPair, name: 'Workstation-Win', platform: 'win32', clis: ['claude', 'codex', 'grok'], resources: { cpuCount: 16, cpuBusyPercent: 0.7, totalMemBytes: 40e9, availMemBytes: 20e9, measuredAtMs: now } },
      { id: linuxPair, name: 'Workstation-Linux', platform: 'linux', clis: ['claude', 'codex', 'grok', 'agy'], resources: { cpuCount: 8, cpuBusyPercent: 18.5, totalMemBytes: 33e9, availMemBytes: 21e9, measuredAtMs: now } },
      { id: surfacePair, name: 'Viewer-Tablet', platform: 'linux', allowWorkers: false, workAllowed: false, resources: { cpuCount: 8, cpuBusyPercent: 0.1, totalMemBytes: 16e9, availMemBytes: 12e9, measuredAtMs: now } },
    ],
  };

  const baseArgs = {
    lead,
    fleetMode: 'normal',
    isFleetModeActive: true,
    localComputerId: 'work-laptop',
    localPlatform: 'linux',
    localAllowWorkers: true,
    localFolder: '/work',
    resourcesSnapshot,
    fleetDevices,
    isConnectWorkComputerEligible: (c) => Boolean(c && c.allowWorkers !== false && c.policyAllowWorkers !== false && c.deviceWorkAllowed !== false && c.status !== 'offline'),
    connectWorkerComputerAllowed: (_l, c) => c.allowWorkers === false
      ? { allowed: false, reason: 'viewer_only', folder: null }
      : { allowed: true, reason: null, folder: c.folder },
    connectWorkerProviders: (c) => new Set(['claude', 'codex', 'grok', ...(c?.clis?.includes('agy') ? ['antigravity'] : [])]),
    workerPlacementAllowed: () => true,
    nowMs: now,
  };

  // 1. Ordinary work picks Workstation-Win (0.7% CPU busy vs 18.5% desktop vs 65% local); viewer-only excluded even at 0.1% CPU
  const ordinary = selectAutoWorkerComputer({ ...baseArgs, objective: 'Run independent verification task' });
  assert.equal(ordinary.computerId, winPair);
  assert.equal(ordinary.connectComp?.label, 'Workstation-Win');
  assert.equal(ordinary.decision.code, 'LOWEST_CPU_BUSY_PERCENT');
  const surfRow = ordinary.candidates.find((c) => c.computerId === surfacePair);
  assert.equal(surfRow?.eligible, false);
  assert.equal(surfRow?.reason, 'WORKERS_DISABLED');

  // 2. Heavy effort picks Workstation-Win by MOST_IDLE_PROCESSORS (15.89 idle cores > 6.52 desktop > 5.6 local)
  const heavy = selectAutoWorkerComputer({ ...baseArgs, objective: 'Run heavy benchmark suite', effort: 'high' });
  assert.equal(heavy.computerId, winPair);
  assert.equal(heavy.decision.code, 'MOST_IDLE_PROCESSORS');

  // 3. Explicit provider=antigravity skips Workstation-Win (no agy advertised yet) and picks Workstation-Linux (has agy, 18.5% < 65%)
  const agy = selectAutoWorkerComputer({ ...baseArgs, objective: 'Inspect repo with Antigravity', requestedProvider: 'antigravity' });
  assert.equal(agy.computerId, linuxPair);
  assert.equal(agy.connectComp?.label, 'Workstation-Linux');
  assert.equal(agy.candidates.find((c) => c.computerId === winPair)?.reason, 'PROVIDER_UNAVAILABLE');

  // 4. Fleet Off stays local unless ignoreFleetOff preview is requested
  const off = selectAutoWorkerComputer({ ...baseArgs, fleetMode: 'off', isFleetModeActive: false, objective: 'Run task' });
  assert.equal(off.computerId, 'local');
  assert.equal(off.connectComp, null);
  assert.equal(off.decision.code, 'LOCAL_ONLY_NO_ELIGIBLE_PEERS');

  const previewOff = selectAutoWorkerComputer({ ...baseArgs, fleetMode: 'off', isFleetModeActive: false, ignoreFleetOff: true, objective: 'Run task' });
  assert.equal(previewOff.computerId, winPair);
});

test('TEHarness HTTP dispatch-worker and GET /api/fleet/placement auto-place onto idle Windows Connect workstation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'teharness-auto-place-'));
  const winPair = 'pair-' + '9'.repeat(32);
  const viewerPair = 'pair-' + '8'.repeat(32);

  const broker = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/device/call') {
        const body = raw ? JSON.parse(raw) : {};
        if (body.op === 'status') {
          res.end(JSON.stringify({
            ok: true,
            value: {
              computers: [
                { pairId: winPair, name: 'Workstation-Win', state: 'connected', folder: 'C:\\work\\win', platform: 'win32', allowWorkers: true, workAllowed: true },
                { pairId: viewerPair, name: 'Viewer-Tablet', state: 'connected', folder: '/work/viewer', platform: 'linux', allowWorkers: false, workAllowed: false },
              ],
            },
          }));
          return;
        }
        if (body.op === 'probe') {
          if (body.pairId === viewerPair) {
            res.statusCode = 403;
            res.end(JSON.stringify({ ok: false, error: 'viewer_only' }));
            return;
          }
          res.end(JSON.stringify({
            ok: true,
            value: {
              platform: 'win32',
              arch: 'x64',
              cliCapabilities: { claude: true, codex: true, grok: true, gemini: false },
              resources: { cpuCount: 16, cpuBusyPercent: 0.1, totalMemBytes: 40631656448, availMemBytes: 34000000000, freeDiskBytes: 600000000000 },
            },
          }));
          return;
        }
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false }));
    });
  });
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));

  const tokenFile = join(dir, 'bridge.token');
  await writeFile(tokenFile, 'auto-place-test-token', { mode: 0o600 });

  const srv = createHarnessServer({
    port: 0,
    stateDir: dir,
    readResources: () => ({
      load1m: 2, cores: 16, cpuCount: 16, cpuBusyPercent: 35,
      totalMemBytes: 32 * 1024 ** 3, availMemBytes: 24 * 1024 ** 3, freeDiskBytes: 200 * 1024 ** 3,
    }),
    tesiProfile: null,
    execMode: 'preview',
    enableFleetHub: false,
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

  await fetch(`${url}/api/fleet`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-teharness-fleet': '1' },
    body: JSON.stringify({ action: 'reconcile' }),
  });

  const wsRes = await fetch(`${url}/api/workspaces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'upsert',
      id: 'ws-biz',
      name: 'Business',
      path: dir,
      computerId: 'local',
      computers: [
        { computerId: 'local', allowWorkers: true },
        { computerId: winPair, allowWorkers: true },
        { computerId: viewerPair, allowWorkers: false },
      ],
    }),
  });
  assert.equal(wsRes.status, 200);

  const spawnRes = await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Biz Lead', provider: 'codex', workspaceId: 'ws-biz', workspace: dir, computerId: 'local' }),
  });
  assert.equal(spawnRes.status, 201);
  const { lead } = await spawnRes.json();

  // 1. Read-only GET /api/fleet/placement selects Workstation-Win (0.1% CPU busy, 16 cores) over local
  const placeRes = await fetch(`${url}/api/fleet/placement?workspaceId=ws-biz&objective=Run+verification&effort=high`);
  assert.equal(placeRes.status, 200);
  const placeBody = await placeRes.json();
  assert.equal(placeBody.ok, true);
  assert.equal(placeBody.chosenComputerId, winPair, JSON.stringify(placeBody));
  assert.equal(placeBody.chosenLabel, 'Workstation-Win');
  assert.equal(placeBody.transport, 'ToolsEnabled Connect');
  assert.ok(placeBody.candidates.some((c) => c.computerId === viewerPair && c.eligible === false && c.reason === 'WORKERS_DISABLED'));

  // 2. Dispatch worker with omitted computerId automatically places on Workstation-Win
  const autoDisp = await fetch(`${url}/api/leads/${lead.id}/dispatch-worker`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'codex', effort: 'high', objective: 'Run independent check' }),
  });
  assert.equal(autoDisp.status, 201);
  const autoBody = await autoDisp.json();
  assert.equal(autoBody.ok, true);
  assert.equal(autoBody.worker.computerId, winPair, JSON.stringify(autoBody.worker));
  assert.equal(autoBody.worker.computerName, 'Workstation-Win');
  assert.equal(autoBody.worker.folder, 'C:\\work\\win');
  assert.ok(autoBody.worker.placementDecision?.code);

  // 3. Explicit computerId='local' still stays local (never overridden)
  const localDisp = await fetch(`${url}/api/leads/${lead.id}/dispatch-worker`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ computerId: 'local', provider: 'codex', objective: 'Stay local explicitly' }),
  });
  assert.equal(localDisp.status, 201);
  const localBody = await localDisp.json();
  assert.equal(localBody.worker.computerId, 'local');
});
