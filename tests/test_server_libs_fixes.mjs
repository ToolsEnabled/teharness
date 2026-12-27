import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import {
  buildComputersRegistryObject,
  createFleetHubBridge,
  createRateLimitedHubLogger,
} from '../server/lib/fleet-hub-bridge.mjs';
import {
  createDoctorEngine,
  resolveAllDoctorModelTiers,
} from '../server/lib/doctor-engine.mjs';
import {
  prepareRuntimeOverlayStatic,
  resetRuntimeOverlayCaches,
  resolveRuntimeOverlayTurnAsync,
} from '../server/lib/runtime-overlay.mjs';
import { createLocalTeloginsStore } from '../server/lib/telogins-local.mjs';
import {
  PASSKEY_CTAPHID_SCRIPT_PATH,
  detectExternalLocalFidoRelay,
} from '../server/lib/passkey-sharing.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const fleetRegistry = require(path.join(
  ROOT_DIR,
  'server/vendor/fleet/runtime/src/lib/fleet-computer-registry.js',
));

function makeTempDir(t, prefix = 'teharness-srvlibs-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---------------------------------------------------------------------------
// 1. passkey-ctaphid.py: clean exit on SIGTERM / SIGINT / EOF (0 SIGABRT)
// ---------------------------------------------------------------------------

async function runPasskeyShutdownCase({ args, env = {}, mode }) {
  const child = spawn('python3', [PASSKEY_CTAPHID_SCRIPT_PATH, ...args], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
  let stderr = '';
  let sawStdout = false;
  child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
  child.stdout.on('data', () => { sawStdout = true; });

  const deadline = Date.now() + 800;
  while (!sawStdout && Date.now() < deadline && child.exitCode === null) {
    await new Promise((r) => setTimeout(r, 30));
  }
  await new Promise((r) => setTimeout(r, 80));

  const exited = new Promise((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }));
  });

  if (mode === 'SIGTERM' || mode === 'SIGINT') {
    child.kill(mode);
  } else {
    child.stdin.end();
  }

  const res = await Promise.race([
    exited,
    new Promise((_, reject) => setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`passkey-ctaphid.py (${args.join(' ')}) did not exit cleanly on ${mode}`));
    }, 5000)),
  ]);
  return { ...res, stderr };
}

test('passkey-ctaphid.py exits cleanly (code 0, no SIGABRT) on SIGTERM, SIGINT, and EOF in stdio-server and uhid-stdio modes', async (t) => {
  const dir = makeTempDir(t, 'th-passkey-exit-');
  const statusPath = path.join(dir, 'status.json');
  const cases = [
    { args: ['--stdio-server'], env: { TEHARNESS_PASSKEY_MOCK_SERVER: '1' }, mode: 'SIGTERM' },
    { args: ['--stdio-server'], env: { TEHARNESS_PASSKEY_MOCK_SERVER: '1' }, mode: 'SIGINT' },
    { args: ['--stdio-server'], env: { TEHARNESS_PASSKEY_MOCK_SERVER: '1' }, mode: 'EOF' },
    { args: ['--uhid-stdio', '--status-path', statusPath], env: { XDG_RUNTIME_DIR: dir }, mode: 'SIGTERM' },
    { args: ['--uhid-stdio', '--status-path', statusPath], env: { XDG_RUNTIME_DIR: dir }, mode: 'SIGINT' },
    { args: ['--uhid-stdio', '--status-path', statusPath], env: { XDG_RUNTIME_DIR: dir }, mode: 'EOF' },
  ];

  for (const c of cases) {
    const res = await runPasskeyShutdownCase(c);
    assert.equal(res.signal, null, `${c.args[0]} ${c.mode} terminated by signal ${res.signal}: ${res.stderr}`);
    assert.equal(res.code, 0, `${c.args[0]} ${c.mode} exited ${res.code}: ${res.stderr}`);
    assert.doesNotMatch(res.stderr, /Fatal Python error|Aborted|Traceback/i, `${c.args[0]} ${c.mode} stderr had fatal error: ${res.stderr}`);
  }
});

// ---------------------------------------------------------------------------
// 2. fleet-hub-bridge.mjs: registry invariants, getDetailedStatus caching, logger throttling
// ---------------------------------------------------------------------------

test('buildComputersRegistryObject strips stale local aliases, enforces Fleet V6 descriptors, and passes real normalizeRegistry', (t) => {
  const dir = makeTempDir(t, 'th-fleet-reg-');
  const tokenFile = path.join(dir, 'token');
  fs.writeFileSync(tokenFile, 'placeholder-token\n', { mode: 0o600 });
  const peerA = 'pair-' + '1'.repeat(32);
  const peerB = 'pair-' + '2'.repeat(32);

  const reg = buildComputersRegistryObject({
    localComputerId: 'workstation-primary',
    localComputerAliases: ['old-local-name', 'workstation-primary'],
    fleetStateRoot: path.join(dir, 'fleet'),
    brokerUrl: 'http://127.0.0.1:49999',
    tokenFile,
    strictDescriptors: true,
    existingComputers: [
      { computerId: 'old-local-name', label: 'Old Local Label', platform: 'linux', enrolled: true },
      { computerId: 'orphan-unroutable', label: 'Broken Static', platform: 'linux', enrolled: true },
      { computerId: 'peer-missing-links', connectedPairId: peerA, platform: 'win32', enrolled: true },
    ],
    connectRows: [
      { pairId: peerB, name: 'Remote Workstation', platform: 'linux', allowWorkers: true },
    ],
  });

  const ids = reg.computers.map((c) => c.computerId);
  assert.ok(ids.includes('workstation-primary'));
  assert.ok(!ids.includes('old-local-name'), 'former-local alias row must be stripped even with label/platform/enrolled');
  assert.ok(!ids.includes('orphan-unroutable'), 'unroutable enrolled row without probe/dispatch must be stripped in strict mode');
  const repairedA = reg.computers.find((c) => c.connectedPairId === peerA);
  assert.ok(repairedA?.probe && repairedA?.dispatch, 'existing pair row must have probe and dispatch repaired');
  const peerBEntry = reg.computers.find((c) => c.connectedPairId === peerB);
  assert.ok(peerBEntry?.probe && peerBEntry?.dispatch);

  // Must pass real Fleet V6 registry validator without throwing FLEET_COMPUTERS_CONFIG_INVALID
  const normalized = fleetRegistry.normalizeRegistry(reg);
  assert.equal(normalized.localComputerId, 'workstation-primary');
  assert.equal(normalized.computers.length, 3);

  // Without brokerUrl, an incomplete connectedPairId row under strictDescriptors degrades to allowWorkers:false
  const degraded = buildComputersRegistryObject({
    localComputerId: 'workstation-primary',
    fleetStateRoot: path.join(dir, 'fleet'),
    strictDescriptors: true,
    existingComputers: [
      { computerId: 'peer-no-broker', connectedPairId: peerA, platform: 'linux', enrolled: true },
    ],
  });
  const normDegraded = fleetRegistry.normalizeRegistry(degraded);
  const degradedPeer = normDegraded.computers.find((c) => c.computerId === 'peer-no-broker');
  assert.equal(degradedPeer.allowWorkers, false);
});

test('fleet-hub-bridge getDetailedStatus skips terminal contracts, coalesces concurrent calls, caches active inspections, and inspects in parallel', async (t) => {
  const dir = makeTempDir(t, 'th-fleet-status-');
  const fleetDir = path.join(dir, 'fleet');
  fs.mkdirSync(fleetDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(fleetDir, 'host-mode.json'), JSON.stringify({
    installRoot: path.join(dir, 'mock-runtime'),
    nodePath: process.execPath,
  }));
  fs.writeFileSync(path.join(dir, 'fleet-owner.json'), JSON.stringify({ owner: 'mock' }));

  const logFile = path.join(dir, 'cli-calls.jsonl');
  const activeDir = path.join(dir, 'active-slots');
  const peakFile = path.join(dir, 'peak.txt');
  fs.mkdirSync(activeDir, { recursive: true });
  fs.writeFileSync(peakFile, '0');

  const mockBinDir = path.join(dir, 'mock-runtime', 'bin');
  fs.mkdirSync(mockBinDir, { recursive: true });
  const mockCli = path.join(mockBinDir, 'fleetV6.js');
  fs.writeFileSync(mockCli, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const logFile = ${JSON.stringify(logFile)};
const activeDir = ${JSON.stringify(activeDir)};
const peakFile = ${JSON.stringify(peakFile)};

if (args[0] === 'hub' && args[1] === 'run') {
  console.log(JSON.stringify({ fleetHub: 1, ready: true, pid: process.pid }));
  const t = setInterval(() => {}, 1000);
  process.on('SIGTERM', () => { clearInterval(t); process.exit(0); });
  return;
}
if (args[0] === 'hub' && args[1] === 'status') {
  console.log(JSON.stringify({ running: true }));
  process.exit(0);
}
if (args[0] === 'call') {
  let stdin = '';
  process.stdin.on('data', (c) => { stdin += c.toString('utf8'); });
  process.stdin.on('end', () => {
    const tool = args[args.length - 2];
    const payload = stdin.trim() ? JSON.parse(stdin) : {};
    fs.appendFileSync(logFile, JSON.stringify({ tool, payload, at: Date.now() }) + '\\n');
    if (tool === 'fleet.contract.options') {
      console.log(JSON.stringify({ providers: ['codex', 'claude'], models: [] }));
      process.exit(0);
    }
    if (tool === 'fleet.contract.inspect') {
      const marker = path.join(activeDir, String(process.pid) + '-' + Math.random().toString(16).slice(2));
      fs.writeFileSync(marker, '1');
      const cur = fs.readdirSync(activeDir).length;
      const prev = Number(fs.readFileSync(peakFile, 'utf8').trim() || '0');
      if (cur > prev) fs.writeFileSync(peakFile, String(cur));
      setTimeout(() => {
        try { fs.unlinkSync(marker); } catch {}
        console.log(JSON.stringify({
          contract: {
            contractId: payload.contractId || 'cid-gen',
            status: 'running',
            revision: 1,
            updatedAt: '2026-12-04T20:00:00Z',
          },
        }));
        process.exit(0);
      }, 90);
      return;
    }
    if (tool === 'fleet.contract.cancel') {
      console.log(JSON.stringify({ ok: true, cancelled: true }));
      process.exit(0);
    }
    console.log(JSON.stringify({ ok: true }));
    process.exit(0);
  });
  return;
}
process.exit(0);
`, { mode: 0o700 });

  // Seed 4 terminal contracts + 4 active contracts
  fs.writeFileSync(path.join(dir, 'fleet-contracts-index.json'), JSON.stringify({
    contracts: [
      { contractId: 'c-done-1', idempotencyKey: 'k-done-1', status: 'completed' },
      { contractId: 'c-done-2', idempotencyKey: 'k-done-2', status: 'verified' },
      { contractId: 'c-done-3', idempotencyKey: 'k-done-3', status: 'failed' },
      { contractId: 'c-done-4', idempotencyKey: 'k-done-4', status: 'cancelled' },
      { contractId: 'c-act-1', idempotencyKey: 'k-act-1', status: 'running' },
      { contractId: 'c-act-2', idempotencyKey: 'k-act-2', status: 'queued' },
      { contractId: 'c-act-3', idempotencyKey: 'k-act-3', status: 'planning' },
      { contractId: 'c-act-4', idempotencyKey: 'k-act-4', status: 'reviewing' },
    ],
  }, null, 2));

  const bridge = createFleetHubBridge({
    stateDir: dir,
    workspaceDir: dir,
    enabled: true,
    fleetCli: mockCli,
  });
  t.after(() => bridge.stop().catch(() => {}));

  // 3 concurrent calls must coalesce into 1 options call + 4 active inspect calls (0 terminal)
  const [s1, s2, s3] = await Promise.all([
    bridge.getDetailedStatus({ includeOptions: true, refreshLiveContracts: true }),
    bridge.getDetailedStatus({ includeOptions: true, refreshLiveContracts: true }),
    bridge.getDetailedStatus({ includeOptions: true, refreshLiveContracts: true }),
  ]);
  assert.equal(s1.contracts.length, 8);
  assert.equal(s2.contracts.length, 8);
  assert.equal(s3.contracts.length, 8);

  const calls1 = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const optCalls1 = calls1.filter((c) => c.tool === 'fleet.contract.options');
  const inspCalls1 = calls1.filter((c) => c.tool === 'fleet.contract.inspect');
  assert.equal(optCalls1.length, 1, 'concurrent getDetailedStatus must coalesce options call');
  assert.deepEqual(
    inspCalls1.map((c) => c.payload.contractId).sort(),
    ['c-act-1', 'c-act-2', 'c-act-3', 'c-act-4'],
    'terminal contracts must be skipped and only active contracts inspected',
  );
  const peak = Number(fs.readFileSync(peakFile, 'utf8').trim());
  assert.ok(peak >= 2 && peak <= 4, `expected parallel active contract inspection (2..4), got peak=${peak}`);

  // Immediate repeat call within TTL must hit options & contract inspect caches (0 new calls)
  await bridge.getDetailedStatus({ includeOptions: true, refreshLiveContracts: true });
  const calls2 = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(calls2.length, calls1.length, 'cached options and active contracts must not re-spawn CLI within TTL');

  // Cancelling one active contract fetches current revision, cancels, and invalidates its inspect cache entry
  const cancelRes = await bridge.cancelContract({ contractId: 'c-act-1', reason: 'test' });
  assert.equal(cancelRes.ok, true);
  const callsAfterCancel = fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
  await bridge.getDetailedStatus({ includeOptions: true, refreshLiveContracts: true });
  const calls3 = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const newInspects = calls3.slice(callsAfterCancel.length).filter((c) => c.tool === 'fleet.contract.inspect');
  assert.deepEqual(newInspects.map((c) => c.payload.contractId), ['c-act-1']);
});

test('createRateLimitedHubLogger throttles repeated transient relay-unreachable lines and emits suppression summaries', (t) => {
  const dir = makeTempDir(t, 'th-hub-log-');
  const logFile = path.join(dir, 'fleet-hub.log');
  let now = 100_000;
  const logger = createRateLimitedHubLogger(logFile, { windowMs: 60_000, now: () => now });

  logger.writeLine('{"fleetHub":1,"ready":true}');
  const spam = '[Fleet] routed-events {"op":"relay-failed","code":"FLEET_V5_COMPUTER_UNREACHABLE","computerId":"device-peer-1"}';
  for (let i = 0; i < 10; i += 1) {
    logger.writeLine(spam);
    now += 1000;
  }
  // Advance past 60s window and log once more
  now += 65_000;
  logger.writeLine(spam);
  logger.writeLine(spam);
  logger.close();

  const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
  assert.equal(lines[0], '{"fleetHub":1,"ready":true}');
  assert.equal(lines.filter((l) => l === spam).length, 2, 'spam line should appear once per 60s window');
  assert.ok(lines.some((l) => /suppressed 9 repeated unreachable:relay-failed:device-peer-1/.test(l)));
  assert.ok(lines.some((l) => /suppressed 1 repeated unreachable:relay-failed:device-peer-1.*before shutdown/.test(l)));
});

// ---------------------------------------------------------------------------
// 3. doctor-engine.mjs: multi-account tier health + stall watchdog blind spots
// ---------------------------------------------------------------------------

test('resolveAllDoctorModelTiers prefers healthy non-fallback enabled accounts over rate-limited first accounts', () => {
  const tiers = resolveAllDoctorModelTiers({
    teloginsSnapshot: {
      detectedClis: {
        codex: { installed: true, healthy: true },
        claude: { installed: true, healthy: true },
      },
      accounts: [
        { id: 'c1', provider: 'codex', enabled: true, health: 'rate-limited', isLimited: true, computerId: 'local' },
        { id: 'c2', provider: 'codex', enabled: true, health: 'healthy', fallbackOnly: true, computerId: 'local' },
        { id: 'c3', provider: 'codex', enabled: true, health: 'healthy', computerId: 'local' },
        { id: 'k1', provider: 'claude', enabled: true, health: 'rate-limited', isLimited: true, computerId: 'local' },
        { id: 'k2', provider: 'claude', enabled: true, health: 'rate-limited', isLimited: true, computerId: 'local' },
      ],
    },
  });
  assert.equal(tiers.codex.accountHealth, 'healthy', 'healthy second codex account must override rate-limited first');
  assert.equal(tiers.claude.accountHealth, 'rate-limited', 'all limited accounts must still report rate-limited');

  const fallbackOnlyHealthy = resolveAllDoctorModelTiers({
    teloginsSnapshot: {
      detectedClis: { codex: { installed: true, healthy: true } },
      accounts: [
        { id: 'c1', provider: 'codex', enabled: true, health: 'rate-limited', isLimited: true, computerId: 'local' },
        { id: 'c2', provider: 'codex', enabled: true, health: 'healthy', fallbackOnly: true, computerId: 'local' },
      ],
    },
  });
  assert.equal(fallbackOnlyHealthy.codex.accountHealth, 'healthy', 'healthy fallback-only account is still healthy when primaries are limited');
});

test('doctor-engine catches pre-turn_accepted startup black holes and dead openTools while protecting active CPU and explicit wait tools', async () => {
  let now = 1_000_000;
  const cancelled = [];
  const activeRuns = new Map();
  const state = {
    execMode: 'live-cli',
    doctorPolicy: {
      enabled: true,
      autoHeal: true,
      resumeStalledLeads: true,
      stallThresholdSec: 300,
      providerWaitTimeoutSec: 1200,
      openToolTimeoutSec: 1800,
    },
    leads: [
      { id: 'lead-startup', provider: 'codex', messages: [] },
      {
        id: 'lead-hung-tool',
        provider: 'claude',
        messages: [{ role: 'assistant', toolEvents: [{ id: 'tc1', name: 'Bash', status: 'running' }] }],
      },
      {
        id: 'lead-busy-tool',
        provider: 'claude',
        messages: [{ role: 'assistant', toolEvents: [{ id: 'tc2', name: 'Bash', status: 'running' }] }],
      },
      {
        id: 'lead-wait-tool',
        provider: 'claude',
        messages: [{ role: 'assistant', toolEvents: [{ id: 'tc3', name: 'schedule', status: 'running', input: { DurationSeconds: 1800 } }] }],
      },
      {
        id: 'lead-mixed-tool',
        provider: 'claude',
        messages: [{
          role: 'assistant',
          toolEvents: [
            { id: 'tc4', name: 'schedule', status: 'running', input: { DurationSeconds: 1800 } },
            { id: 'tc5', name: 'run_command', status: 'running' },
          ],
        }],
      },
    ],
  };

  function makeRun(id, overrides) {
    const run = {
      driver: { id },
      provider: 'claude',
      startedAt: now,
      lastActivityAt: now,
      cancelled: false,
      settling: false,
      recovering: false,
      waitingForApproval: false,
      awaitingFirstOutput: false,
      providerWait: null,
      openTools: new Set(),
      refreshHeartbeat: async () => true,
      cancel: async (reason, opts) => {
        run.cancelled = true;
        cancelled.push({ id, reason, opts });
        activeRuns.delete(id);
        return { ok: true, resumed: Boolean(opts?.resume) };
      },
      ...overrides,
    };
    return run;
  }

  activeRuns.set('lead-startup', makeRun('lead-startup', { provider: 'codex', awaitingFirstOutput: true }));
  activeRuns.set('lead-hung-tool', makeRun('lead-hung-tool', { openTools: new Set(['tc1']) }));
  activeRuns.set('lead-busy-tool', makeRun('lead-busy-tool', {
    openTools: new Set(['tc2']),
    refreshHeartbeat: async () => false, // CPU actively moving
  }));
  activeRuns.set('lead-wait-tool', makeRun('lead-wait-tool', { openTools: new Set(['tc3']) }));
  activeRuns.set('lead-mixed-tool', makeRun('lead-mixed-tool', { openTools: new Set(['tc4', 'tc5']) }));

  const doctor = createDoctorEngine({
    getState: () => state,
    teloginsStore: {
      getPublicSnapshot: () => ({
        detectedClis: { codex: { installed: true, healthy: true }, claude: { installed: true, healthy: true } },
        accounts: [
          { id: 'a1', provider: 'codex', enabled: true, health: 'healthy' },
          { id: 'a2', provider: 'claude', enabled: true, health: 'healthy' },
        ],
      }),
    },
    store: { getHealth: () => ({ healthy: true }) },
    getActiveRuns: () => activeRuns,
    nowMsFn: () => now,
  });

  // At t = +900s (15 min): nobody should be killed yet; startup & tool waits must be visible in checks
  now += 900_000;
  const diag900 = await doctor.diagnose();
  assert.equal(cancelled.length, 0);
  const startWait = diag900.doctor.checks.waitingForProvider.find((w) => w.leadId === 'lead-startup');
  assert.ok(startWait && startWait.phase === 'starting' && startWait.elapsedSec === 900);
  const explicitWaitTelemetry = diag900.doctor.checks.activeToolWaits.find((w) => w.leadId === 'lead-wait-tool');
  assert.equal(explicitWaitTelemetry.isExplicitWait, true);
  assert.ok(explicitWaitTelemetry.ceilingSec >= 7200);
  const mixedTelemetry = diag900.doctor.checks.activeToolWaits.find((w) => w.leadId === 'lead-mixed-tool');
  assert.equal(mixedTelemetry.isExplicitWait, false, 'mixed explicit-wait + normal tool must stay bounded');

  // At t = +1200s (20 min): pre-turn_accepted startup black hole is caught and healed; open tools still protected
  now += 300_000;
  await doctor.diagnose();
  assert.deepEqual(cancelled.map((c) => c.id), ['lead-startup']);
  assert.match(cancelled[0].reason, /waiting for the CLI to start/);
  assert.equal(cancelled[0].opts.resume, true);

  // At t = +1800s (30 min): hung Bash & mixed-tool are caught; active-CPU tool and explicit schedule wait are NOT killed
  now += 600_000;
  await doctor.diagnose();
  const healedIds = cancelled.map((c) => c.id).sort();
  assert.deepEqual(healedIds, ['lead-hung-tool', 'lead-mixed-tool', 'lead-startup']);
  assert.match(cancelled.find((c) => c.id === 'lead-hung-tool').reason, /unresponsive tool call \(Bash\)/);
  assert.ok(activeRuns.has('lead-busy-tool'), 'CPU-active open tool must NOT be killed');
  assert.ok(activeRuns.has('lead-wait-tool'), 'explicit schedule wait tool must NOT be killed at 30 min');
});

// ---------------------------------------------------------------------------
// 4. runtime-overlay.mjs: coalescing, TTL cache, semaphore, last-good fallback
// ---------------------------------------------------------------------------

test('runtime-overlay coalesces identical calls, caches within TTL, bounds concurrency via semaphore, and falls back to last-good', async (t) => {
  resetRuntimeOverlayCaches();
  const dir = makeTempDir(t, 'th-overlay-fix-');
  const countFile = path.join(dir, 'calls.txt');
  const activeDir = path.join(dir, 'active');
  const peakFile = path.join(dir, 'peak.txt');
  const failFlag = path.join(dir, 'fail.flag');
  const cacheRel = 'last-good.json';
  const cacheAbs = path.join(dir, cacheRel);
  fs.mkdirSync(activeDir, { recursive: true });
  fs.writeFileSync(countFile, '');
  fs.writeFileSync(peakFile, '0');

  const hookScript = path.join(dir, 'hook.mjs');
  fs.writeFileSync(hookScript, `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const countFile = ${JSON.stringify(countFile)};
const activeDir = ${JSON.stringify(activeDir)};
const peakFile = ${JSON.stringify(peakFile)};
const failFlag = ${JSON.stringify(failFlag)};
const chunks = [];
for await (const ch of process.stdin) chunks.push(ch);
const ctx = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
fs.appendFileSync(countFile, (ctx.leadId || 'none') + '\\n');
if (fs.existsSync(failFlag)) {
  process.stderr.write('simulated overlay failure\\n');
  process.exit(1);
}
const marker = path.join(activeDir, process.pid + '-' + Math.random().toString(16).slice(2));
fs.writeFileSync(marker, '1');
const cur = fs.readdirSync(activeDir).length;
const prev = Number(fs.readFileSync(peakFile, 'utf8').trim() || '0');
if (cur > prev) fs.writeFileSync(peakFile, String(cur));
await new Promise((r) => setTimeout(r, 80));
try { fs.unlinkSync(marker); } catch {}
process.stdout.write(JSON.stringify({ promptPrefix: 'overlay-ok:' + (ctx.leadId || 'none') }));
`, { mode: 0o700 });

  const overlayPath = path.join(dir, 'runtime-overlay.json');
  fs.writeFileSync(overlayPath, JSON.stringify({
    name: 'test-overlay',
    beforeTurn: [{
      id: 'dyn',
      command: [process.execPath, hookScript],
      timeoutMs: 1500,
      ttlMs: 4000,
      maxConcurrency: 2,
      cacheFile: cacheRel,
    }],
  }));

  const prepared = prepareRuntimeOverlayStatic({
    stateDir: dir,
    explicitPath: overlayPath,
    context: { leadId: 'lead-same', provider: 'claude', mode: 'ACT', isolatedKnowledge: false },
  });
  assert.equal(prepared.active, true);

  // A. Coalescing + TTL cache on identical lead
  const [r1, r2, r3] = await Promise.all([
    resolveRuntimeOverlayTurnAsync(prepared, { leadId: 'lead-same', provider: 'claude', mode: 'ACT', workspacePath: dir }, { stateDir: dir }),
    resolveRuntimeOverlayTurnAsync(prepared, { leadId: 'lead-same', provider: 'claude', mode: 'ACT', workspacePath: dir }, { stateDir: dir }),
    resolveRuntimeOverlayTurnAsync(prepared, { leadId: 'lead-same', provider: 'claude', mode: 'ACT', workspacePath: dir }, { stateDir: dir }),
  ]);
  assert.equal(r1.promptPrefix, 'overlay-ok:lead-same');
  assert.equal(r2.promptPrefix, 'overlay-ok:lead-same');
  assert.equal(r3.promptPrefix, 'overlay-ok:lead-same');
  const r4 = await resolveRuntimeOverlayTurnAsync(prepared, { leadId: 'lead-same', provider: 'claude', mode: 'ACT', workspacePath: dir }, { stateDir: dir });
  assert.equal(r4.promptPrefix, 'overlay-ok:lead-same');
  const sameCalls = fs.readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(sameCalls.length, 1, 'identical concurrent + TTL calls must execute hook exactly once');

  // B. 8 distinct leads with maxConcurrency: 2 must never exceed 2 concurrent children and never time out
  const burst = await Promise.all(Array.from({ length: 8 }, (_, idx) => (
    resolveRuntimeOverlayTurnAsync(prepared, { leadId: `lead-burst-${idx}`, provider: 'claude', mode: 'ACT', workspacePath: dir }, { stateDir: dir })
  )));
  for (let i = 0; i < 8; i += 1) {
    assert.equal(burst[i].promptPrefix, `overlay-ok:lead-burst-${i}`);
    assert.equal(burst[i].errors.length, 0);
  }
  const peak = Number(fs.readFileSync(peakFile, 'utf8').trim());
  assert.ok(peak <= 2, `semaphore must cap concurrency at 2, observed peak=${peak}`);

  // C. Failing hook falls back cleanly to in-memory last-good even when disk cacheFile is removed
  fs.writeFileSync(failFlag, '1');
  fs.rmSync(cacheAbs, { force: true });
  const fallback = await resolveRuntimeOverlayTurnAsync(
    prepared,
    { leadId: 'lead-brand-new-after-fail', provider: 'claude', mode: 'ACT', workspacePath: dir },
    { stateDir: dir },
  );
  assert.ok(fallback.promptPrefix.includes('overlay-ok:'), 'in-memory last-good fallback must serve prior valid output');
  assert.ok(fallback.promptPrefix.includes('used last-good cached context'), 'stale fallback header must be included');
  assert.ok(fallback.errors.length >= 1, 'failed hook should record error alongside fallback');
});

// ---------------------------------------------------------------------------
// 5. telogins-local.mjs: health alignment + quota-weighted balancing + fallbackOnly/lastResort
// ---------------------------------------------------------------------------

test('telogins-local aligns persisted health with catalog.status/needsSignIn, balances by remaining quota, and reserves fallbackOnly/lastResort', (t) => {
  const dir = makeTempDir(t, 'th-telogins-fix-');
  const store = createLocalTeloginsStore({
    stateDir: dir,
    detectCliOnPath: () => ({ installed: true, path: '/usr/bin/codex', version: '1.0.0' }),
    probeVersionsOnStart: false,
  });

  // Disable auto-seeded default local codex account so only our 3 test accounts are active
  for (const existing of store.listCliAccounts('codex')) {
    store.applyMutation({ action: 'toggle', id: existing.id, enabled: false });
  }

  const rHigh = store.applyMutation({
    action: 'add',
    id: 'acc-codex-high',
    provider: 'codex',
    label: 'Primary High Quota',
    enabled: true,
    priority: 1,
    quotaRemainingPct: 80,
  });
  const rLow = store.applyMutation({
    action: 'add',
    id: 'acc-codex-low',
    provider: 'codex',
    label: 'Secondary Low Quota',
    enabled: true,
    priority: 2,
    quotaRemainingPct: 20,
  });
  const rFallback = store.applyMutation({
    action: 'add',
    id: 'acc-codex-fallback',
    provider: 'codex',
    label: 'Fallback Only Account',
    enabled: true,
    priority: 3,
    fallbackOnly: true,
    quotaRemainingPct: 100,
  });
  const rLastResort = store.applyMutation({
    action: 'add',
    id: 'acc-codex-lastresort',
    provider: 'codex',
    label: 'Last Resort Account',
    enabled: true,
    priority: 4,
    lastResort: true,
    quotaRemainingPct: 100,
  });
  assert.equal(rHigh.ok, true);
  assert.equal(rLow.ok, true);
  assert.equal(rFallback.ok, true);
  assert.equal(rLastResort.ok, true);

  // A. Health alignment: catalog.status === 'unavailable' persists health === 'unavailable' on disk
  const raw = JSON.parse(fs.readFileSync(store.filePath, 'utf8'));
  raw.accounts.push({
    id: 'acc-remote-unavail',
    provider: 'codex',
    authKind: 'local-cli',
    label: 'Remote Mirror Account',
    computerId: 'remote-peer-1',
    enabled: true,
    health: 'healthy',
    catalog: { status: 'unavailable', reason: 'quota_exhausted', checkedAt: new Date().toISOString(), models: [] },
  });
  fs.writeFileSync(store.filePath, JSON.stringify(raw, null, 2));

  const reloaded = createLocalTeloginsStore({
    stateDir: dir,
    detectCliOnPath: () => ({ installed: true, path: '/usr/bin/codex', version: '1.0.0' }),
    probeVersionsOnStart: false,
  });
  reloaded.recomputeHealth();
  const persistedAfter = JSON.parse(fs.readFileSync(reloaded.filePath, 'utf8'));
  const remoteDisk = persistedAfter.accounts.find((a) => a.id === 'acc-remote-unavail');
  const remoteSnap = reloaded.getPublicSnapshot().accounts.find((a) => a.id === 'acc-remote-unavail');
  assert.equal(remoteDisk.health, 'unavailable', 'persisted acc.health must match catalog.status=unavailable');
  assert.equal(remoteSnap.health, 'unavailable');

  // B. Quota-aware balanced selection favors 80% over 20% (~4:1) and NEVER picks fallbackOnly/lastResort while regulars are usable
  const counts = new Map();
  for (let i = 0; i < 10; i += 1) {
    const picked = reloaded.pickBalancedCliAccount('local', { providers: ['codex'], reserve: true });
    assert.ok(picked?.account, 'must pick a healthy codex account');
    assert.notEqual(picked.account.id, 'acc-codex-fallback', 'fallbackOnly must never be picked while regular accounts are usable');
    assert.notEqual(picked.account.id, 'acc-codex-lastresort', 'lastResort must never be picked while regular accounts are usable');
    counts.set(picked.account.id, (counts.get(picked.account.id) || 0) + 1);
  }
  assert.ok((counts.get('acc-codex-high') || 0) > (counts.get('acc-codex-low') || 0), 'higher remaining quota must receive more picks');
  assert.ok((counts.get('acc-codex-low') || 0) >= 1, 'lower remaining quota account should still receive proportional traffic');

  // C. subscriptionContinuation prefers higher remaining quota first, then fallbackOnly, then lastResort
  const contBestRegular = reloaded.subscriptionContinuation('local', {
    provider: 'codex',
    providers: ['codex'],
  });
  assert.equal(contBestRegular?.account?.id, 'acc-codex-high');

  const contFallback = reloaded.subscriptionContinuation('local', {
    provider: 'codex',
    providers: ['codex'],
    excludeIds: ['acc-codex-high', 'acc-codex-low'],
  });
  assert.equal(contFallback?.account?.id, 'acc-codex-fallback', 'fallbackOnly must be chosen before lastResort when all regular accounts are excluded');

  const contLastResort = reloaded.subscriptionContinuation('local', {
    provider: 'codex',
    providers: ['codex'],
    excludeIds: ['acc-codex-high', 'acc-codex-low', 'acc-codex-fallback'],
  });
  assert.equal(contLastResort?.account?.id, 'acc-codex-lastresort', 'lastResort must be used only as final fallback');

  // D. presentAvailableModels prefers regular high-quota account over fallbackOnly/lastResort
  const presented = reloaded.presentAvailableModels({ computerId: 'local' });
  const codexEntry = presented.find((x) => x.provider === 'codex');
  assert.ok(codexEntry, 'expected at least one codex model in presentAvailableModels');
  assert.equal(codexEntry.selectedSeatId, 'acc-codex-high');
  assert.equal(codexEntry.usingLastResort, false);
});

// ---------------------------------------------------------------------------
// 6. passkey-sharing.mjs: truthful external relay detection
// ---------------------------------------------------------------------------

test('detectExternalLocalFidoRelay truthfully returns null when connected:false and returns metadata when fresh & connected:true', (t) => {
  const dir = makeTempDir(t, 'th-relay-truth-');
  const relayFile = path.join(dir, 'peer-key-relay.json');

  fs.writeFileSync(relayFile, JSON.stringify({
    connected: false,
    device: 'Hardware Security Key',
    updatedEpochMs: Date.now(),
  }));
  assert.equal(detectExternalLocalFidoRelay({ XDG_RUNTIME_DIR: dir }), null);

  fs.writeFileSync(relayFile, JSON.stringify({
    connected: true,
    device: 'Hardware Security Key',
    updatedEpochMs: Date.now(),
  }));
  const detected = detectExternalLocalFidoRelay({ XDG_RUNTIME_DIR: dir });
  assert.ok(detected && detected.name === 'peer-key-relay' && detected.file === relayFile);
});
