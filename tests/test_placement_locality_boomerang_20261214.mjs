import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import fleetPlacement from '../server/vendor/fleet/runtime/src/lib/fleet-placement.js';
import {
  LOCALITY_PENALTY_OS_MISMATCH,
  LOCALITY_PENALTY_UNMIRRORED,
  classifyTaskLocality,
  computeLocalityPenalty,
  createBoomerangPressureTracker,
  selectAutoLeadComputer,
  selectAutoWorkerComputer,
} from '../server/lib/auto-worker-placement.mjs';
import {
  probeConnectedComputerResources,
  sanitizeRuntimeCapabilities,
} from '../server/lib/connected-computers.mjs';
import { execConnectBrokerCommand } from '../server/lib/workstation-exec.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';

const { choosePlacement, demandOf } = fleetPlacement;

const WIN_PAIR = 'pair-' + 'a1'.repeat(16);
const WIN_DEV = 'device-' + 'a1'.repeat(12);
const LIN_PAIR = 'pair-' + 'b2'.repeat(16);
const LIN_DEV = 'device-' + 'b2'.repeat(12);

test('1. classifyTaskLocality & computeLocalityPenalty distinguish POSIX/repo-bound work, warm mirrors, and Linux VM peers', () => {
  const descriptors = [
    { computerId: 'local', fleetId: 'local', folder: '/home/user/Work', platform: 'linux' },
    { computerId: WIN_PAIR, fleetId: WIN_DEV, folder: 'C:\\Users\\user\\Work', platform: 'win32' },
    { computerId: LIN_PAIR, fleetId: LIN_DEV, folder: '/home/user/Work', platform: 'linux' },
  ];

  // POSIX + repo-bound task referencing Linux repo subfolder + bwrap/systemd
  const posixLoc = classifyTaskLocality({
    folder: '/home/user/Work/my-service',
    objective: 'Run bwrap sandbox checks and ./scripts/verify.sh in /home/user/Work/my-service',
    mirrorRepo: { enabled: true, repository: 'acme/private-mirror', verified: { private: true } },
    localComputerId: 'local',
    localPlatform: 'linux',
    descriptors,
  });
  assert.equal(posixLoc.homeComputerId, 'local');
  assert.equal(posixLoc.repoBound, true);
  assert.equal(posixLoc.posixRequired, true);
  assert.equal(posixLoc.mirrorConfigured, true);

  // Local Linux host: 0 penalty
  assert.equal(computeLocalityPenalty({ id: 'local', platform: 'linux' }, posixLoc).penalty, 0);

  // Bare unmirrored Windows peer: +60 (OS mismatch) + +35 (no mirror) = +95
  const bareWin = computeLocalityPenalty(
    { id: WIN_PAIR, platform: 'win32', linuxRuntimeReady: false, mirrorReady: false },
    posixLoc,
  );
  assert.equal(bareWin.penalty, LOCALITY_PENALTY_OS_MISMATCH + LOCALITY_PENALTY_UNMIRRORED);
  assert.ok(bareWin.reasons.includes('POSIX_RUNTIME_MISSING'));
  assert.ok(bareWin.reasons.includes('MIRROR_NOT_READY'));

  // Windows peer WITH WSL2 Linux Runtime VM AND warm mirror: 0 penalty!
  const vmMirroredWin = computeLocalityPenalty(
    { id: WIN_PAIR, platform: 'win32', capabilities: { linuxRuntime: 'wsl2', linuxRuntimeReady: true, mirrorWorktrees: true }, mirrorReady: true },
    posixLoc,
  );
  assert.equal(vmMirroredWin.penalty, 0);

  // OS-agnostic research task: 0 penalty on bare Windows!
  const agnosticLoc = classifyTaskLocality({
    objective: 'Summarize release notes and draft changelog text',
    localComputerId: 'local',
    localPlatform: 'linux',
    descriptors,
  });
  assert.equal(agnosticLoc.posixRequired, false);
  assert.equal(agnosticLoc.repoBound, false);
  assert.equal(computeLocalityPenalty({ id: WIN_PAIR, platform: 'win32', mirrorReady: false }, agnosticLoc).penalty, 0);
});

test('2. choosePlacement honors localityPenalties, allows linuxRuntimeReady peers for Linux demand, and preserves D354 atCapacity spillover', () => {
  const nowMs = 1_800_000_500_000;
  const makeRes = (busy, cores = 12, availGiB = 20) => ({
    measuredAtMs: nowMs,
    maxAgeMs: 60_000,
    cpu: { busyPercent: busy, logicalProcessors: cores },
    memory: { physicalAvailableBytes: availGiB * 1024 ** 3, physicalTotalBytes: 32 * 1024 ** 3 },
  });

  // (a) Without localityPenalties, raw least-busy Windows peer wins (backward compatibility)
  const rawChoice = choosePlacement({
    computers: [
      { computerId: 'hub', enrolled: true, reachable: true, qualified: true, platform: 'linux', resources: makeRes(45, 16) },
      { computerId: WIN_DEV, enrolled: true, reachable: true, qualified: true, platform: 'win32', resources: makeRes(5, 12) },
    ],
    localComputerId: 'hub',
    demand: demandOf({ objective: 'Verify summary' }),
    nowMs,
  });
  assert.equal(rawChoice.computerId, WIN_DEV);
  assert.equal(rawChoice.code, 'LOWEST_CPU_BUSY_PERCENT');

  // (b) With localityPenalties (+95 on bare Windows), Linux hub (45%) beats bare Windows (5 + 95 = 100)
  const localPreferred = choosePlacement({
    computers: [
      { computerId: 'hub', enrolled: true, reachable: true, qualified: true, platform: 'linux', resources: makeRes(45, 16) },
      { computerId: WIN_DEV, enrolled: true, reachable: true, qualified: true, platform: 'win32', resources: makeRes(5, 12) },
    ],
    localComputerId: 'hub',
    demand: demandOf({ objective: 'Verify summary' }),
    localityPenalties: { [WIN_DEV]: 95 },
    nowMs,
  });
  assert.equal(localPreferred.computerId, 'hub');
  assert.equal(localPreferred.code, 'LOCALITY_AFFINITY_PREFERRED');
  assert.equal(localPreferred.considered.find((c) => c.computerId === WIN_DEV)?.localityPenalty, 95);

  // (c) Windows peer advertising linuxRuntimeReady satisfies Linux compatiblePlatforms and wins when penalty is 0!
  const linuxDemand = Object.freeze({ ...demandOf({ objective: 'Run bash tests' }), compatiblePlatforms: Object.freeze(['linux']) });
  const winVmWins = choosePlacement({
    computers: [
      { computerId: 'hub', enrolled: true, reachable: true, qualified: true, platform: 'linux', resources: makeRes(75, 16) },
      { computerId: WIN_DEV, enrolled: true, reachable: true, qualified: true, platform: 'win32', linuxRuntimeReady: true, capabilities: { linuxRuntime: 'wsl2' }, resources: makeRes(4, 12) },
    ],
    localComputerId: 'hub',
    demand: linuxDemand,
    localityPenalties: { [WIN_DEV]: 0 },
    nowMs,
  });
  assert.equal(winVmWins.computerId, WIN_DEV);
  assert.equal(winVmWins.considered.find((c) => c.computerId === WIN_DEV)?.linuxRuntimeReady, true);

  // (d) D354 invariant: when Linux hub is AT_CAPACITY, queued work STILL spills to idle Windows peer instead of dropping!
  const spilled = choosePlacement({
    computers: [
      { computerId: 'hub', enrolled: true, reachable: true, qualified: true, platform: 'linux', resources: makeRes(95, 16), agents: { running: 4, capacity: 4 } },
      { computerId: WIN_DEV, enrolled: true, reachable: true, qualified: true, platform: 'win32', resources: makeRes(5, 12) },
    ],
    localComputerId: 'hub',
    demand: demandOf({ objective: 'Check docs' }),
    localityPenalties: { [WIN_DEV]: 35 },
    nowMs,
  });
  assert.equal(spilled.computerId, WIN_DEV);
  assert.deepEqual(spilled.spilledFrom, ['hub']);
});

test('3. Boomerang pressure tracker + selectAutoLeadComputer stops piling Linux leads onto bare Windows while immediately routing to Linux-VM+mirrored Windows', () => {
  const tracker = createBoomerangPressureTracker({ windowMs: 60_000 });
  const ends = [];
  // Simulate 9 remote peers boomeranging workstation-exec calls onto local
  for (let i = 1; i <= 9; i++) {
    ends.push(tracker.beginExec({ fromComputerId: `pair-remote-${i}`, targetComputerId: 'local', kind: 'workstation_exec', nowMs: 1_000_000 }));
  }
  const snap = tracker.snapshot(1_000_500);
  assert.equal(snap.local.activeCalls, 9);
  assert.equal(snap.local.activePeerCount, 9);
  assert.ok(snap.local.effectiveSlotPressure >= 9);
  assert.ok(snap.local.cpuPenalty >= 30);

  // (a) Linux repo lead: bare Windows (0% CPU, 12 cores, no mirror, no Linux VM) loses to Linux peer (30% CPU, 16 cores)
  const bareWinLead = selectAutoLeadComputer({
    mode: 'auto',
    primaryComputerId: 'local',
    folder: '/home/user/Work/linux-repo',
    objective: 'Run pytest and bwrap checks in /home/user/Work/linux-repo',
    boomerangPressure: snap,
    localComputerId: 'local',
    localPlatform: 'linux',
    candidates: [
      { id: 'local', platform: 'linux', cpuPercent: 60, cores: 16, activeSlots: 3, workingLeads: 3, folder: '/home/user/Work', allowed: true, reachable: true, supportsProvider: true, admission: { ok: true } },
      { id: LIN_PAIR, platform: 'linux', cpuPercent: 25, cores: 16, activeSlots: 1, workingLeads: 1, folder: '/home/user/Work', mirrorReady: true, allowed: true, reachable: true, supportsProvider: true, admission: { ok: true } },
      { id: WIN_PAIR, platform: 'win32', cpuPercent: 1, cores: 12, activeSlots: 0, workingLeads: 0, folder: 'C:\\Users\\user\\Work', mirrorReady: false, linuxRuntimeReady: false, allowed: true, reachable: true, supportsProvider: true, admission: { ok: true } },
    ],
  });
  // Because local has boomerang pressure (+45 CPU, +13 slots) AND bare Windows has +95 locality penalty, Linux peer wins!
  assert.equal(bareWinLead.computerId, LIN_PAIR);

  // (b) Once Windows advertises WSL2 Linux Runtime VM + warm mirror, idle Windows immediately wins with executionEnv='linux-vm'!
  const vmWinLead = selectAutoLeadComputer({
    mode: 'auto',
    primaryComputerId: 'local',
    folder: '/home/user/Work/linux-repo',
    objective: 'Run pytest and bwrap checks in /home/user/Work/linux-repo',
    boomerangPressure: snap,
    localComputerId: 'local',
    localPlatform: 'linux',
    candidates: [
      { id: 'local', platform: 'linux', cpuPercent: 60, cores: 16, activeSlots: 3, workingLeads: 3, folder: '/home/user/Work', allowed: true, reachable: true, supportsProvider: true, admission: { ok: true } },
      { id: LIN_PAIR, platform: 'linux', cpuPercent: 50, cores: 8, activeSlots: 2, workingLeads: 2, folder: '/home/user/Work', mirrorReady: true, allowed: true, reachable: true, supportsProvider: true, admission: { ok: true } },
      { id: WIN_PAIR, platform: 'win32', cpuPercent: 2, cores: 16, activeSlots: 0, workingLeads: 0, folder: 'C:\\Users\\user\\Work', mirrorReady: true, capabilities: { linuxRuntime: 'wsl2', linuxRuntimeReady: true, mirrorWorktrees: true }, allowed: true, reachable: true, supportsProvider: true, admission: { ok: true } },
    ],
  });
  assert.equal(vmWinLead.computerId, WIN_PAIR);
  assert.equal(vmWinLead.executionEnv, 'linux-vm');
  assert.equal(vmWinLead.localityPenalty, 0);

  // (c) D405: microvm-luks2 stays strictly local even under heavy boomerang pressure
  const mvmLead = selectAutoLeadComputer({
    mode: 'auto',
    primaryComputerId: 'local',
    workspaceIsolationMode: 'microvm-luks2',
    boomerangPressure: snap,
    candidates: [
      { id: 'local', platform: 'linux', cpuPercent: 90, cores: 8, activeSlots: 4, workingLeads: 4, allowed: true, reachable: true, supportsProvider: true, admission: { ok: true } },
      { id: WIN_PAIR, platform: 'win32', cpuPercent: 1, cores: 16, activeSlots: 0, workingLeads: 0, mirrorReady: true, linuxRuntimeReady: true, allowed: true, reachable: true, supportsProvider: true, admission: { ok: true } },
    ],
  });
  assert.equal(mvmLead.computerId, 'local');
  assert.equal(mvmLead.reason, 'MICROVM_CONTAINED_LOCAL_ONLY');

  // Cleanup active handles and confirm activeCalls drops to 0
  for (const end of ends) end();
  assert.equal(tracker.snapshot(1_001_000).local.activeCalls, 0);
});

test('4. selectAutoWorkerComputer routes POSIX work onto Windows+WSL2+mirror as executionEnv=linux-vm and keeps bare Windows off POSIX repo work', () => {
  const nowMs = 1_800_000_800_000;
  const mirrorRepo = { enabled: true, repository: 'acme/private-mirror', verified: { private: true } };

  const runCase = (winCaps) => selectAutoWorkerComputer({
    lead: { id: 'lead-1', workspaceId: 'ws-1', workspace: '/home/user/Work' },
    objective: 'Run ./scripts/check.sh and verify bwrap isolation',
    requestedFolder: '/home/user/Work/core-service',
    localComputerId: 'hub-linux',
    localPlatform: 'linux',
    localFolder: '/home/user/Work',
    mirrorRepo,
    nowMs,
    fleetDevices: [
      {
        computerId: WIN_DEV,
        connectedPairId: WIN_PAIR,
        label: 'Workstation-Win',
        platform: 'win32',
        folder: 'C:\\Users\\user\\Work',
        status: 'connected',
        allowWorkers: true,
        policyAllowWorkers: true,
        deviceWorkAllowed: true,
        clis: ['claude', 'codex', 'agy', 'grok'],
        capabilities: winCaps,
      },
    ],
    resourcesSnapshot: {
      devices: [
        {
          id: 'local',
          name: 'Hub-Linux',
          transport: 'local',
          platform: 'linux',
          resources: { cpuCount: 16, cpuBusyPercent: 48, totalMemBytes: 32 * 1024 ** 3, availMemBytes: 18 * 1024 ** 3, measuredAtMs: nowMs },
        },
        {
          id: WIN_PAIR,
          connectedPairId: WIN_PAIR,
          computerId: WIN_DEV,
          name: 'Workstation-Win',
          transport: 'ToolsEnabled Connect',
          platform: 'win32',
          folder: 'C:\\Users\\user\\Work',
          status: 'connected',
          allowWorkers: true,
          workAllowed: true,
          capabilities: winCaps,
          resources: { cpuCount: 16, cpuBusyPercent: 3, totalMemBytes: 32 * 1024 ** 3, availMemBytes: 24 * 1024 ** 3, measuredAtMs: nowMs },
        },
      ],
      resourcesById: {},
    },
    isConnectWorkComputerEligible: () => true,
    connectWorkerComputerAllowed: (_l, c) => ({ allowed: true, folder: c.folder }),
  });

  // Bare Windows without Linux Runtime VM or mirror: hub Linux wins!
  const withoutVm = runCase({ linuxRuntime: 'none', linuxRuntimeReady: false, mirrorWorktrees: false });
  assert.equal(withoutVm.computerId, 'local');
  assert.equal(withoutVm.executionEnv, 'native');

  // Windows with WSL2 Linux Runtime VM + mirrorWorktrees: Windows wins with executionEnv='linux-vm'!
  const withVm = runCase({ linuxRuntime: 'wsl2', linuxRuntimeReady: true, mirrorWorktrees: true });
  assert.equal(withVm.computerId, WIN_PAIR);
  assert.equal(withVm.executionEnv, 'linux-vm');
  assert.equal(withVm.mirrorReady, true);
});

test('5. connected-computers probe propagates capabilities and execConnectBrokerCommand runs 0-token direct exec (failing closed on legacy peers)', async () => {
  const caps = sanitizeRuntimeCapabilities({ linuxRuntime: 'wsl2', mirrorWorktrees: true, directExec: true }, 'win32');
  assert.deepEqual(caps, {
    linuxRuntime: 'wsl2',
    linuxRuntimeReady: true,
    mirrorWorktrees: true,
    directExec: true,
  });

  const tmp = await mkdtemp(join(tmpdir(), 'th-caps-probe-'));
  try {
    const tokenFile = join(tmp, 'broker.token');
    await writeFile(tokenFile, 'test-token-123\n', { mode: 0o600 });
    const fakeFetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.op === 'status') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            value: {
              computers: [{
                pairId: WIN_PAIR,
                name: 'Workstation-Win',
                state: 'connected',
                allowWorkers: true,
                workAllowed: true,
                folder: 'C:\\Users\\user\\Work',
              }],
            },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          value: {
            computerId: WIN_DEV,
            platform: 'win32',
            arch: 'x64',
            cliCapabilities: { claude: true, gemini: true },
            capabilities: { linuxRuntime: 'wsl2', linuxRuntimeReady: true, mirrorWorktrees: true, directExec: true },
            resources: { cpuCount: 16, cpuBusyPercent: 4, totalMemBytes: 32 * 1024 ** 3, availMemBytes: 24 * 1024 ** 3, measuredAtMs: Date.now() },
          },
        }),
      };
    };
    const probed = await probeConnectedComputerResources({
      brokerUrl: 'http://127.0.0.1:45156/',
      tokenFile,
    }, { fetchImpl: fakeFetch });
    const winDev = probed.body.devices.find((d) => d.id === WIN_PAIR);
    assert.equal(winDev?.capabilities?.linuxRuntime, 'wsl2');
    assert.equal(winDev?.capabilities?.linuxRuntimeReady, true);
    assert.equal(winDev?.capabilities?.mirrorWorktrees, true);
    assert.equal(winDev?.capabilities?.directExec, true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }

  // execConnectBrokerCommand happy path (linux-vm)
  const okRes = await execConnectBrokerCommand({
    pairId: WIN_PAIR,
    command: 'uname -s',
    executionEnv: 'linux-vm',
    brokerCall: async (req) => {
      assert.equal(req.op, 'work');
      assert.equal(req.params.method, 'exec');
      assert.equal(req.params.args.executionEnv, 'linux-vm');
      return { ok: true, exitCode: 0, stdout: 'Linux\n', stderr: '', elapsedMs: 42, executionEnv: 'linux-vm', worktreeRunId: 'exec-123' };
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.exitCode, 0);
  assert.equal(okRes.stdout, 'Linux\n');
  assert.equal(okRes.transport, 'connect-linux-vm');
  assert.equal(okRes.llmTokens, 0);

  // Legacy Connect runtime rejecting unknown method 'exec' maps cleanly to direct_exec_unavailable
  const legacyRes = await execConnectBrokerCommand({
    pairId: WIN_PAIR,
    command: 'echo hi',
    brokerCall: async () => {
      const err = new Error('work_request_invalid');
      err.code = 'work_request_invalid';
      throw err;
    },
  });
  assert.equal(legacyRes.ok, false);
  assert.equal(legacyRes.error, 'direct_exec_unavailable');
  assert.equal(legacyRes.llmTokens, 0);
});

test('6. TEHarness HTTP /api/fleet/placement surfaces executionEnv, taskLocality, and boomerangPressure cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'th-place-http-'));
  const srv = createHarnessServer({
    stateDir: dir,
    port: 0,
    execMode: 'preview',
    tesiProfile: null,
    enableFleetHub: false,
  });
  const { url } = await srv.listen();
  try {
    const res = await fetch(
      `${url}/api/fleet/placement?preview=1&objective=${encodeURIComponent('Run bwrap and ./scripts/test.sh')}`,
    );
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.ok, true);
    assert.equal(data.executionEnv, 'native');
    assert.equal(typeof data.boomerangPressure?.local?.activeCalls, 'number');
    assert.equal(data.boomerangPressure.local.activeCalls, 0);
  } finally {
    await srv.close();
    await rm(dir, { recursive: true, force: true });
  }
});
