// The Fleet hub runs on its own lifecycle (server/lib/fleet-hub-supervisor.mjs): a TEHarness
// restart or release switch must leave the hub, its running workers and its contract queue alive,
// as standalone Fleet hubs always did. These tests start real bundled Fleet hubs in private state.
import test from 'node:test';
import { afterLifo, rmDirResilient } from './helpers/cleanup.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createFleetHubBridge, isHubStatusIdle } from '../server/lib/fleet-hub-bridge.mjs';
import {
  buildSupervisorLaunch,
  hubSpecHash,
  resolveHubLifecycle,
  checkSameProcessAlive,
  readProcessStartIdentity,
  runtimeDigest,
  sameProcessAlive,
  stageFleetRuntime,
  systemdScopePlan,
} from '../server/lib/fleet-hub-supervisor.mjs';
import { fleetWorkflowGuidance } from '../server/lib/parallelism.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLED_RUNTIME = path.join(ROOT, 'server', 'vendor', 'fleet', 'runtime');
// Test hubs keep their computer-ledger rows out of the shared per-user ledger live hubs read.
const TEST_LEDGER = fs.mkdtempSync(path.join(os.tmpdir(), 'th-ledger-'));
fs.chmodSync(TEST_LEDGER, 0o700);
process.env.TOOLSENABLED_COMPUTER_LEDGER_DIR = TEST_LEDGER;
process.on('exit', () => { try { fs.rmSync(TEST_LEDGER, { recursive: true, force: true }); } catch {} });
// Session isolation works on every platform; the systemd scope has its own test below.
const SESSION_ENV = { ...process.env, TEHARNESS_FLEET_HUB_SYSTEMD: '0' };

function tempDir(t, prefix) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  fs.chmodSync(dir, 0o700);
  afterLifo(t, () => rmDirResilient(dir));
  return dir;
}

function releaseRuntime(base, name) {
  const dest = path.join(base, name, 'runtime');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(BUNDLED_RUNTIME, dest, { recursive: true });
  return path.join(dest, 'bin', 'fleetV6.js');
}

function hubRecord(stateDir) {
  try {
    const rec = JSON.parse(fs.readFileSync(path.join(stateDir, 'fleet', 'workers', 'openshell-tree', 'teaa', 'hub.json'), 'utf8'));
    return { pid: rec.pid, startTime: rec.startTime, entry: rec.entry, since: rec.since };
  } catch { return null; }
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

function hubStatus(fleetCli, stateDir) {
  const res = spawnSync(process.execPath, [fleetCli, 'hub', 'status', '--state-root', path.join(stateDir, 'fleet'),
    '--actor', 'codex', '--tree-key', 'teaa'], { encoding: 'utf8', timeout: 20000 });
  if (res.status !== 0) return null;
  try { return JSON.parse(res.stdout.trim().split('\n').pop()); } catch { return null; }
}

function recordedRuntime(stateDir) {
  return JSON.parse(fs.readFileSync(path.join(stateDir, 'fleet', 'host-mode.json'), 'utf8')).installRoot;
}

function bridge(stateDir, fleetCli, extra = {}) {
  return createFleetHubBridge({ stateDir, enabled: true, fleetCli, connectConfig: {}, hubLifecycle: 'independent', env: SESSION_ENV, ...extra });
}

// Whatever a test leaves running is stopped through Fleet itself.
function stopHubAfter(t, stateDir, fleetCli) {
  afterLifo(t, async () => {
    const rec = hubRecord(stateDir);
    if (!rec || !alive(rec.pid)) return;
    const cli = rec.entry && fs.existsSync(rec.entry) ? rec.entry : fleetCli;
    spawnSync(process.execPath, [cli, 'hub', 'stop', '--state-root', path.join(stateDir, 'fleet'), '--actor', 'codex', '--tree-key', 'teaa'],
      { encoding: 'utf8', timeout: 60000 });
    for (let i = 0; i < 100 && alive(rec.pid); i++) await new Promise((r) => setTimeout(r, 100));
  });
}

async function waitFor(fn, ms = 20000, step = 100) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) return value;
    await new Promise((r) => setTimeout(r, step));
  }
}

// A lead mid-turn: its Fleet MCP proxy (`serve --attach`) holds an attachment to the hub.
async function attachLead(t, fleetCli, stateDir) {
  const proc = spawn(process.execPath, [fleetCli, 'serve', '--attach', '--state-root', path.join(stateDir, 'fleet'),
    '--owner-context', path.join(stateDir, 'fleet-owner.json'), '--actor', 'claude', '--tree-key', 'teaa',
    '--result-view', 'lead', '--tool-names', 'underscore'], {
    env: { ...process.env, TOOLSENABLED_COMPUTERS_CONFIG: path.join(stateDir, 'fleet-computers.json') },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  proc.stdout.on('data', (d) => { out += d; });
  proc.stderr.on('data', () => {});
  proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'parity-test', version: '1' } } })}\n`);
  afterLifo(t, () => { try { proc.kill('SIGKILL'); } catch {} });
  const attached = await waitFor(() => (hubStatus(fleetCli, stateDir)?.orchestratorCounts?.attached || 0) > 0, 30000, 300);
  return { proc, attached, output: () => out };
}

test('lifecycle defaults: independent for real runs, child only for test harnesses or by explicit choice', () => {
  assert.equal(resolveHubLifecycle(undefined, {}), 'independent');
  assert.equal(resolveHubLifecycle(undefined, { NODE_TEST_CONTEXT: 'child-v8' }), 'child');
  assert.equal(resolveHubLifecycle(undefined, { TEHARNESS_FLEET_HUB_LIFECYCLE: 'child' }), 'child');
  assert.equal(resolveHubLifecycle('independent', { NODE_TEST_CONTEXT: 'child-v8' }), 'independent');
});

test('systemd scope plan keeps the service\'s hidden bus away from the hub', () => {
  const sockets = new Set(['/tmp/th-xdg-run/bus']);
  const plan = systemdScopePlan({
    env: { PATH: '/usr/bin', XDG_RUNTIME_DIR: '/tmp/th-xdg-run', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent/teharness-svc-bus',
      TEHARNESS_FLEET_HUB_SCOPE_PROPERTIES: 'MemoryHigh=12G bad;prop MemoryMax=16G' },
    platform: 'linux',
    exists: (p) => p === '/usr/bin/systemd-run',
    socketCheck: (p) => sockets.has(p),
  });
  assert.equal(plan.busAddress, 'unix:path=/tmp/th-xdg-run/bus', 'systemd-run alone gets the real user bus');
  assert.deepEqual(plan.restoreEnv, { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent/teharness-svc-bus' }, 'the hub gets the original value back');
  assert.deepEqual(plan.properties, ['MemoryHigh=12G', 'MemoryMax=16G']);
  const launch = buildSupervisorLaunch({ nodePath: '/n', specFile: '/s.json', scope: plan, unit: 'u1', supervisorScript: '/sup.mjs' });
  assert.equal(launch.command, '/usr/bin/systemd-run');
  assert.deepEqual(launch.args.slice(0, 5), ['--user', '--scope', '--quiet', '--collect', '--unit=u1']);
  assert.deepEqual(launch.args.slice(-5), ['--', '/n', '/sup.mjs', '--spec', '/s.json']);
  assert.equal(launch.isolation, 'systemd-scope');
  assert.equal(launch.envOverrides.DBUS_SESSION_BUS_ADDRESS, 'unix:path=/tmp/th-xdg-run/bus');

  assert.equal(systemdScopePlan({ env: { PATH: '/usr/bin', XDG_RUNTIME_DIR: '/r' }, platform: 'darwin' }), null);
  assert.equal(systemdScopePlan({ env: { PATH: '/usr/bin', XDG_RUNTIME_DIR: '/r', TEHARNESS_FLEET_HUB_SYSTEMD: '0' }, platform: 'linux', exists: () => true, socketCheck: () => true }), null);
  const session = buildSupervisorLaunch({ nodePath: '/n', specFile: '/s.json', scope: null, supervisorScript: '/sup.mjs' });
  assert.deepEqual([session.command, ...session.args], ['/n', '/sup.mjs', '--spec', '/s.json']);
  assert.equal(session.isolation, 'session');
});

test('hub launch identity changes with the runtime and the hub environment, not with unrelated env', (t) => {
  const releases = tempDir(t, 'th-spec-');
  const cli = releaseRuntime(releases, 'r1');
  const base = { nodePath: process.execPath, fleetCli: cli, args: ['hub', 'run'], cwd: releases, env: { PATH: '/bin', FLEET_X: '1', INVOCATION_ID: 'a' } };
  const h1 = hubSpecHash(base);
  assert.equal(hubSpecHash({ ...base, env: { ...base.env, INVOCATION_ID: 'b' } }), h1, 'per-start service noise is ignored');
  assert.notEqual(hubSpecHash({ ...base, env: { ...base.env, FLEET_X: '2' } }), h1, 'hub environment counts');
  const pkg = path.join(path.dirname(path.dirname(cli)), 'package.json');
  const meta = JSON.parse(fs.readFileSync(pkg, 'utf8'));
  fs.writeFileSync(pkg, JSON.stringify({ ...meta, version: `${meta.version}-next` }));
  assert.notEqual(hubSpecHash(base), h1, 'an in-place runtime upgrade at the same path counts');
});

test('Max-Ship guidance tells leads to write and submit every independent contract immediately without Fleet internals; non-MCP keeps worker guidance', () => {
  const ship = fleetWorkflowGuidance({ level: 'max', maxAgents: null, widthMode: 'ultrafast', fleetMcpEnabled: true });
  assert.match(ship, /Contract-First Mode \(Fleet is ON\)/);
  assert.match(ship, /split and submit every independently deliverable contract or graph part immediately/);
  assert.match(ship, /do not hold contracts back, ration them, or ask before submitting/i);
  assert.match(ship, /Doctor oversight/);
  assert.doesNotMatch(ship, /waiting_capacity|widthMode|not required to use up to the max/);
  const noMcp = fleetWorkflowGuidance({ level: 'max', widthMode: 'ultrafast', fleetMcpEnabled: false });
  assert.doesNotMatch(noMcp, /Contract-First Mode|fleet_contract_submit/, 'no Fleet-contract advice when the Fleet MCP is not attached');
  assert.match(noMcp, /delegate every independently deliverable part now/);
  const std = fleetWorkflowGuidance({ level: 'normal', maxAgents: null, widthMode: 'auto' });
  assert.match(std, /not required to use up to the max/);
  assert.doesNotMatch(std, /Do not hold contracts back/);
});

test('a TEHarness restart leaves the Fleet hub running and the next start attaches to the same hub', { timeout: 180000 }, async (t) => {
  const stateDir = tempDir(t, 'th-indep-state-');
  const releases = tempDir(t, 'th-indep-rel-');
  const cli = releaseRuntime(releases, 'r1');
  stopHubAfter(t, stateDir, cli);

  const first = bridge(stateDir, cli);
  assert.equal(await first.ensureStarted(), true);
  const before = hubRecord(stateDir);
  assert.ok(before && alive(before.pid), 'hub started');
  assert.equal(first.getQuickSummary().hubLifecycle, 'independent');
  assert.equal(first.getQuickSummary().hubIsolation, 'session');
  assert.notEqual(before.pid, process.pid);

  await first.stop(); // TEHarness shutdown
  assert.ok(alive(before.pid), 'hub process survives TEHarness shutdown');
  // A hub answers only callers running its own runtime entry: the staged copy, not the release file.
  assert.equal(hubStatus(cli, stateDir), null, "the release file is not the hub's runtime");
  const status = hubStatus(before.entry, stateDir);
  assert.equal(status?.hub?.pid, before.pid, 'the same hub still answers');

  const second = bridge(stateDir, cli);
  afterLifo(t, () => second.stop().catch(() => {}));
  assert.equal(await second.ensureStarted(), true);
  const after = hubRecord(stateDir);
  assert.equal(after.pid, before.pid, 'the restarted TEHarness attached; no second hub');
  assert.equal(after.since, before.since, 'hub never restarted');
  assert.equal(second.getQuickSummary().running, true);
  assert.equal(second.getQuickSummary().hubPid, before.pid);
  assert.equal(second.getQuickSummary().pendingHubUpgrade, null, 'same runtime: nothing to replace');

  // Admin calls work through the attached hub.
  const options = await second.callTool('fleet.contract.options', { detail: false }, { timeoutSec: 60 });
  assert.ok(options && !options.rawStderr, `admin call answered: ${JSON.stringify(options).slice(0, 300)}`);

  assert.equal(await second.stopHub(), true, 'explicit stop goes through Fleet');
  const stopDeadline = Date.now() + 5000;
  while (Date.now() < stopDeadline && alive(before.pid)) await new Promise((r) => setTimeout(r, 50));
  assert.equal(alive(before.pid), false);
});

test('after a release switch the old hub keeps serving its leads and is replaced only once idle', { timeout: 240000 }, async (t) => {
  const stateDir = tempDir(t, 'th-indep-up-');
  const releases = tempDir(t, 'th-indep-uprel-');
  const oldCli = releaseRuntime(releases, 'r1');
  const newCli = releaseRuntime(releases, 'r2');
  // The next release ships different runtime bytes (identical bytes would be the same runtime).
  const newPkg = path.join(path.dirname(path.dirname(newCli)), 'package.json');
  const newMeta = JSON.parse(fs.readFileSync(newPkg, 'utf8'));
  fs.writeFileSync(newPkg, JSON.stringify({ ...newMeta, version: `${newMeta.version}-r2` }));
  stopHubAfter(t, stateDir, oldCli);

  const first = bridge(stateDir, oldCli);
  assert.equal(await first.ensureStarted(), true);
  const oldHub = hubRecord(stateDir);
  await first.stop();

  // A lead turn is in progress on the old hub.
  // Lead connections run the hub's own runtime entry, as the TEHarness lead catalog configures them.
  const lead = await attachLead(t, oldHub.entry, stateDir);
  assert.ok(lead.attached, `lead proxy attached: ${lead.output().slice(0, 400)}`);

  const upgraded = bridge(stateDir, newCli, { hubUpgradeCheckMs: 0 });
  afterLifo(t, () => upgraded.stop().catch(() => {}));
  assert.equal(await upgraded.ensureStarted(), true);
  assert.equal(hubRecord(stateDir).pid, oldHub.pid, 'busy hub is not replaced');
  assert.match(upgraded.getQuickSummary().pendingHubUpgrade, /runtime/);
  assert.equal(recordedRuntime(stateDir), path.dirname(path.dirname(oldHub.entry)), 'no rebind under a live hub');
  const cat = upgraded.ensureLeadMcpCatalog({ leadId: 'lead-x', provider: 'claude', cwd: stateDir, mode: 'ACT', fleetEnabled: true });
  const fleetServer = JSON.parse(fs.readFileSync(cat.catalogPath, 'utf8')).mcpServers.fleet;
  assert.equal(fleetServer.args[0], oldHub.entry, 'new lead turns connect through the runtime the hub admits');

  // The turn ends; the next check finds the hub idle and moves it to the new release.
  lead.proc.stdin.end();
  lead.proc.kill('SIGTERM');
  await waitFor(() => (hubStatus(oldHub.entry, stateDir)?.orchestratorCounts?.attached || 0) === 0, 30000, 300);
  assert.equal(await upgraded.ensureStarted(), true);
  const newHub = await waitFor(() => { const r = hubRecord(stateDir); return r && r.pid !== oldHub.pid && alive(r.pid) ? r : null; }, 60000, 300);
  assert.ok(newHub, 'idle hub replaced');
  assert.equal(alive(oldHub.pid), false, 'old hub stopped through Fleet');
  // The hub runs from a verified content-addressed copy of the new release's runtime.
  const staged = path.dirname(path.dirname(newHub.entry));
  assert.ok(staged.startsWith(path.join(stateDir, 'fleet-runtimes') + path.sep), `staged copy: ${newHub.entry}`);
  assert.equal(runtimeDigest(staged), runtimeDigest(path.dirname(path.dirname(newCli))), 'same bytes as the new release');
  assert.notEqual(path.dirname(path.dirname(oldHub.entry)), staged);
  assert.equal(recordedRuntime(stateDir), staged, 'rebound to the new runtime');
  assert.equal(upgraded.getQuickSummary().pendingHubUpgrade, null);
  const cat2 = upgraded.ensureLeadMcpCatalog({ leadId: 'lead-x', provider: 'claude', cwd: stateDir, mode: 'ACT', fleetEnabled: true });
  assert.equal(JSON.parse(fs.readFileSync(cat2.catalogPath, 'utf8')).mcpServers.fleet.args[0], newHub.entry);
});

test('an independent hub that exits before it is ready is reported, not claimed as started', { timeout: 120000 }, async (t) => {
  const stateDir = tempDir(t, 'th-indep-fail-');
  const releases = tempDir(t, 'th-indep-failrel-');
  const cli = releaseRuntime(releases, 'r1');
  stopHubAfter(t, stateDir, cli);
  const first = bridge(stateDir, cli);
  assert.equal(await first.ensureStarted(), true);
  await first.stopHub();
  await first.stop();

  const broken = path.join(releases, 'broken', 'runtime', 'bin', 'fleetV6.js');
  fs.mkdirSync(path.dirname(broken), { recursive: true });
  fs.writeFileSync(broken, `const a = process.argv.slice(2);
if (a[0] === 'hub' && a[1] === 'run') { console.error('HOST_CONFIG_INVALID: planted'); process.exit(9); }
if (a[0] === 'rebind') { console.log('{}'); process.exit(0); }
process.exit(a[0] === 'hub' && a[1] === 'status' ? 1 : 0);
`);
  const b = bridge(stateDir, broken);
  await assert.rejects(b.ensureStarted(), /Fleet hub exited \(9\) before it was ready:.*HOST_CONFIG_INVALID: planted/);
});

// The production failure: teharness-svc.service has KillMode=mixed, so stopping it SIGKILLs every
// process left in its cgroup. A stand-in TEHarness runs as such a service here.
function systemdUserAvailable() {
  if (process.platform !== 'linux' || !process.env.XDG_RUNTIME_DIR) return false;
  const bus = path.join(process.env.XDG_RUNTIME_DIR, 'bus');
  try { if (!fs.statSync(bus).isSocket()) return false; } catch { return false; }
  const env = { ...process.env, DBUS_SESSION_BUS_ADDRESS: `unix:path=${bus}` };
  return spawnSync('systemctl', ['--user', 'is-system-running'], { env, encoding: 'utf8', timeout: 10000 }).status !== null
    && spawnSync('systemd-run', ['--version'], { encoding: 'utf8', timeout: 10000 }).status === 0;
}

async function runServiceScenario(t, lifecycle) {
  const stateDir = tempDir(t, `th-svc-${lifecycle}-`);
  const releases = tempDir(t, `th-svc-rel-${lifecycle}-`);
  const cli = releaseRuntime(releases, 'r1');
  stopHubAfter(t, stateDir, cli);
  const readyFile = path.join(stateDir, 'sim-ready.json');
  const sim = path.join(releases, 'sim.mjs');
  fs.writeFileSync(sim, `import fs from 'node:fs';
import { createFleetHubBridge } from ${JSON.stringify(path.join(ROOT, 'server', 'lib', 'fleet-hub-bridge.mjs'))};
const [stateDir, fleetCli, lifecycle, readyFile] = process.argv.slice(2);
const b = createFleetHubBridge({ stateDir, enabled: true, fleetCli, connectConfig: {}, hubLifecycle: lifecycle });
await b.ensureStarted();
fs.writeFileSync(readyFile, JSON.stringify(b.getQuickSummary()));
setInterval(() => {}, 1 << 30);
`);
  const bus = `unix:path=${path.join(process.env.XDG_RUNTIME_DIR, 'bus')}`;
  const unit = `th-parity-sim-${lifecycle}-${process.pid}-${Date.now().toString(36)}`;
  const env = { ...process.env, DBUS_SESSION_BUS_ADDRESS: bus };
  // Same cwd and hub-relevant environment as this process, so the restarted bridge below sees the
  // same launch identity (a different one would correctly be replaced once idle).
  const hubEnv = Object.keys(process.env).filter((k) => /^(TOOLSENABLED_|FLEET_|TELOGINS_|TEHARNESS_|PATH$|HOME$)/.test(k))
    .map((k) => `--setenv=${k}=${process.env[k]}`);
  const run = spawnSync('systemd-run', ['--user', '--quiet', '--collect', `--unit=${unit}`, '-p', 'KillMode=mixed',
    `--working-directory=${process.cwd()}`,
    '--setenv=DBUS_SESSION_BUS_ADDRESS=unix:path=/nonexistent/teharness-svc-bus',
    `--setenv=XDG_RUNTIME_DIR=${process.env.XDG_RUNTIME_DIR}`, ...hubEnv,
    process.execPath, sim, stateDir, cli, lifecycle, readyFile], { env, encoding: 'utf8', timeout: 30000 });
  assert.equal(run.status, 0, `service started: ${run.stderr}`);
  afterLifo(t, () => spawnSync('systemctl', ['--user', 'stop', unit], { env, timeout: 30000 }));
  const ready = await waitFor(() => { try { return JSON.parse(fs.readFileSync(readyFile, 'utf8')); } catch { return null; } }, 120000, 300);
  assert.ok(ready?.running, `stand-in TEHarness started its hub: ${JSON.stringify(ready)}`);
  const hub = hubRecord(stateDir);
  const serviceCgroup = fs.readFileSync(`/proc/${hub.pid}/cgroup`, 'utf8').trim();
  const stop = spawnSync('systemctl', ['--user', 'stop', unit], { env, encoding: 'utf8', timeout: 60000 });
  assert.equal(stop.status, 0, `service stopped: ${stop.stderr}`);
  await new Promise((r) => setTimeout(r, 1500));
  return { stateDir, cli, hub, ready, serviceCgroup, unit };
}

test('stopping a KillMode=mixed TEHarness service does not kill the independent hub (systemd scope)', { timeout: 300000, skip: !systemdUserAvailable() && 'no systemd user manager' }, async (t) => {
  const { stateDir, cli, hub, ready, serviceCgroup, unit } = await runServiceScenario(t, 'independent');
  assert.equal(ready.hubIsolation, 'systemd-scope');
  assert.match(serviceCgroup, /teharness-fleet-hub-[0-9a-f]{12}-[0-9a-z]+\.scope$/, 'hub lives in its own scope');
  assert.doesNotMatch(serviceCgroup, new RegExp(unit), 'not in the TEHarness service cgroup');
  assert.ok(alive(hub.pid), 'hub survived the service stop');
  assert.equal(hubStatus(hub.entry, stateDir)?.hub?.pid, hub.pid, 'and still answers');
  const environ = fs.readFileSync(`/proc/${hub.pid}/environ`, 'utf8').split('\0').find((kv) => kv.startsWith('DBUS_SESSION_BUS_ADDRESS='));
  assert.equal(environ, 'DBUS_SESSION_BUS_ADDRESS=unix:path=/nonexistent/teharness-svc-bus', 'hub keeps the service\'s hidden bus');

  // The restarted TEHarness attaches to it.
  const again = createFleetHubBridge({ stateDir, enabled: true, fleetCli: cli, connectConfig: {}, hubLifecycle: 'independent' });
  afterLifo(t, () => again.stop().catch(() => {}));
  assert.equal(await again.ensureStarted(), true);
  assert.equal(again.getQuickSummary().hubPid, hub.pid, 'attached to the surviving hub, no second hub');
  assert.equal(again.getQuickSummary().hubIsolation, 'systemd-scope');
  assert.equal(again.getQuickSummary().pendingHubUpgrade, null);
});

test('control: the legacy child hub dies with a KillMode=mixed TEHarness service', { timeout: 300000, skip: !systemdUserAvailable() && 'no systemd user manager' }, async (t) => {
  const { hub, unit, serviceCgroup } = await runServiceScenario(t, 'child');
  assert.match(serviceCgroup, new RegExp(`${unit}\\.service$`), 'child hub shares the service cgroup');
  assert.equal(alive(hub.pid), false, 'child hub was killed with the service');
});

test('M1: isHubStatusIdle rejects pidless starting/resuming workers and active/waiting contracts', () => {
  const clean = { ok: true, workers: [], orchestratorCounts: { attached: 1, oneShotAttached: 1 } };
  assert.equal(isHubStatusIdle(clean), true);
  assert.equal(isHubStatusIdle({ ...clean, workers: [{ nodeId: 'w1', state: 'idle', turn: 'idle', pid: null, backgroundProcesses: 0 }] }), true);

  // Workers in starting/resuming/pending or with turn:running before a local pid exists MUST keep the hub alive.
  assert.equal(isHubStatusIdle({ ...clean, workers: [{ nodeId: 'w1', state: 'starting', turn: 'idle', pid: null, backgroundProcesses: 0 }] }), false);
  assert.equal(isHubStatusIdle({ ...clean, workers: [{ nodeId: 'w2', state: 'resuming', turn: 'running', pid: null, backgroundProcesses: 0 }] }), false);
  assert.equal(isHubStatusIdle({ ...clean, workers: [{ nodeId: 'w3', state: 'idle', turn: 'running', pid: null, backgroundProcesses: 0 }] }), false);
  assert.equal(isHubStatusIdle({ ...clean, workers: [{ nodeId: 'w4', state: 'idle', turn: { status: 'running' }, pid: null, backgroundProcesses: 0 }] }), false);
  assert.equal(isHubStatusIdle({ ...clean, workers: [{ nodeId: 'w5', state: 'pending', turn: null, pid: null, backgroundProcesses: 0 }] }), false);

  // Active or waiting_capacity contracts reported via fleet.work MUST also block idle replacement.
  assert.equal(isHubStatusIdle(clean, { queueSummary: { waitingContractsCount: 1, slots: { active: 0 } } }), false);
  assert.equal(isHubStatusIdle(clean, { queueSummary: { waitingContractsCount: 0, queuedItemsCount: 1, slots: { active: 0 } } }), false);
  assert.equal(isHubStatusIdle(clean, { queueSummary: { waitingContractsCount: 0, slots: { active: 1 } } }), false);
  assert.equal(isHubStatusIdle(clean, { queueSummary: { waitingContractsCount: 0, placement: { routedActiveContractsCount: 1 } } }), false);
  assert.equal(isHubStatusIdle(clean, { contracts: [{ contractId: 'fc_1', status: 'waiting_capacity' }] }), false);
  assert.equal(isHubStatusIdle(clean, { queueSummary: { waitingContractsCount: 0, queuedItemsCount: 0, slots: { active: 0 } }, contracts: [{ contractId: 'fc_done', status: 'completed' }] }), true);
});

test('M3: strong process start identity detects recycled pids across platforms and unverifiable stale hub.json recovers', async (t) => {
  // Custom platform identity reader (mirrors win32/darwin vendored processStartIdentity).
  const match = checkSameProcessAlive(process.pid, 'win-start-12345', {
    platform: 'win32',
    readStartTime: () => 'win-start-12345',
  });
  assert.deepEqual(match, { alive: true, verified: true });

  const recycled = checkSameProcessAlive(process.pid, 'win-start-12345', {
    platform: 'win32',
    readStartTime: () => 'win-start-99999',
  });
  assert.deepEqual(recycled, { alive: false, verified: true });
  assert.equal(sameProcessAlive(process.pid, 'win-start-12345', { platform: 'win32', readStartTime: () => 'win-start-99999' }), false);

  // Missing startTime or unreadable platform identity marks verified=false so bridge treats unresponsive record as stale.
  const unverified = checkSameProcessAlive(process.pid, null, { platform: 'darwin', readStartTime: () => null });
  assert.deepEqual(unverified, { alive: true, verified: false });

  // Live bridge recovery test: plant a stale hub.json with a live sleeper pid and NO startTime (unverifiable),
  // confirm ensureStarted() treats it as stale and starts a real healthy independent hub instead of throwing.
  const stateDir = tempDir(t, 'th-stale-state-');
  const releases = tempDir(t, 'th-stale-rel-');
  const cli = releaseRuntime(releases, 'r1');
  stopHubAfter(t, stateDir, cli);
  // Initialize the Fleet state directory first, stop the hub cleanly, then plant an unverifiable stale hub.json
  // pointing at a live unrelated sleeper process (simulating PID reuse after an unclean exit/reboot).
  const b0 = bridge(stateDir, cli);
  afterLifo(t, () => b0.stop().catch(() => {}));
  assert.equal(await b0.ensureStarted(), true);
  await b0.stopHub();
  await b0.stop();

  const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { stdio: 'ignore' });
  afterLifo(t, () => { try { sleeper.kill('SIGKILL'); } catch {} });
  const staleHubFile = path.join(stateDir, 'fleet', 'workers', 'openshell-tree', 'teaa', 'hub.json');
  fs.mkdirSync(path.dirname(staleHubFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(staleHubFile, JSON.stringify({
    treeKey: 'teaa',
    pid: sleeper.pid,
    startTime: null,
    entry: cli,
    socketPath: path.join(stateDir, 'nonexistent.sock'),
  }), { mode: 0o600 });

  const b = bridge(stateDir, cli);
  afterLifo(t, () => b.stop().catch(() => {}));
  assert.equal(await b.ensureStarted(), true);
  const rec = hubRecord(stateDir);
  assert.ok(rec && rec.pid !== sleeper.pid, 'stale unverified hub.json replaced by a live hub');
  assert.equal(b.getQuickSummary().hubPid, rec.pid);
  await b.stopHub();
});

test('M2: a submitted waiting_capacity Fleet contract survives a TEHarness restart and blocks idle upgrade', { timeout: 240000 }, async (t) => {
  const stateDir = tempDir(t, 'th-contract-survive-');
  const releases = tempDir(t, 'th-contract-rel-');
  const workDir = tempDir(t, 'th-contract-work-');
  const cli1 = releaseRuntime(releases, 'r1');
  const cli2 = releaseRuntime(releases, 'r2');
  // Distinct runtime bytes so content-addressed staging treats r2 as a new release.
  const pkg2 = path.join(path.dirname(path.dirname(cli2)), 'package.json');
  const meta2 = JSON.parse(fs.readFileSync(pkg2, 'utf8'));
  fs.writeFileSync(pkg2, JSON.stringify({ ...meta2, version: `${meta2.version}-r2` }));
  stopHubAfter(t, stateDir, cli1);
  stopHubAfter(t, stateDir, cli2);

  // Fill the hub budget (maxAgents: 1, 1 planted claim) and disable real model spawns so the submitted
  // contract deterministically queues as waiting_capacity without launching any external provider CLI.
  const budgetDir = path.join(stateDir, 'fleet.budget');
  fs.mkdirSync(budgetDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(budgetDir, 'hub-budget-policy.json'), JSON.stringify({ mode: 'auto', maxAgents: 1 }), { mode: 0o600 });
  fs.writeFileSync(path.join(budgetDir, 'hub-budget-claims.json'), JSON.stringify([{ key: 'teharness-test-planted', count: 1 }]), { mode: 0o600 });
  const testEnv = {
    ...process.env,
    TEHARNESS_FLEET_HUB_SYSTEMD: '0',
    TOOLSENABLED_OPENSHELL_MODELS: 'teharness-test/no-such-model',
  };

  const b1 = createFleetHubBridge({ stateDir, enabled: true, fleetCli: cli1, connectConfig: {}, hubLifecycle: 'independent', env: testEnv });
  afterLifo(t, () => b1.stop().catch(() => {}));
  assert.equal(await b1.ensureStarted(), true);
  const hubBefore = hubRecord(stateDir);
  assert.ok(hubBefore?.pid);

  const contract = {
    objective: 'Create survive.txt in the workspace folder.',
    productEffort: 'auto',
    scope: { mode: 'folder', access: 'read-write', folder: workDir, prompt: 'Only touch the scope folder.' },
    catalog: [{
      id: 'write-survive',
      version: '1',
      kind: 'atom',
      role: 'task',
      text: 'Create survive.txt containing done.',
      semantics: {
        kind: 'task',
        completion: { done: 'survive.txt exists', checks: [{ id: 'exists', description: 'file exists', command: 'test -f survive.txt' }] },
        intention: [],
      },
    }],
    compose: [{ use: 'write-survive' }],
  };
  const sub = await b1.callTool('fleet.contract.submit', { idempotencyKey: 'm2-survive-1', contract }, { timeoutSec: 120 });
  const cObj = sub.data?.contract || sub.data;
  assert.ok(cObj?.contractId, `contract submitted: ${JSON.stringify(sub.data)}`);
  assert.equal(cObj.status, 'waiting_capacity', `contract queued as waiting_capacity: ${JSON.stringify(cObj)}`);

  // Simulate TEHarness restart onto a new release (r2): hub and queued contract MUST survive,
  // and M1 active-contract check MUST prevent idle upgrade while waiting_capacity is queued!
  await b1.stop();
  const b2 = createFleetHubBridge({ stateDir, enabled: true, fleetCli: cli2, connectConfig: {}, hubLifecycle: 'independent', hubUpgradeCheckMs: 500, env: testEnv });
  afterLifo(t, () => b2.stop().catch(() => {}));
  assert.equal(await b2.ensureStarted(), true);
  assert.equal(b2.getQuickSummary().hubPid, hubBefore.pid, 'surviving hub pid unchanged across restart');
  assert.ok(b2.getQuickSummary().pendingHubUpgrade, 'upgrade deferred while waiting_capacity contract is queued');

  const after = await b2.callTool('fleet.contract.inspect', { contractId: cObj.contractId }, { timeoutSec: 60 });
  const afterObj = after.data?.contract?.contractId ? after.data.contract : after.data;
  assert.equal(afterObj?.contractId, cObj.contractId, `same contract survives TEHarness restart: ${JSON.stringify(after)}`);
  assert.equal(afterObj?.status, 'waiting_capacity', 'queued contract status intact after restart');

  await b2.stopHub();
});

test('the independent hub runs from a verified content-addressed copy of the release runtime', (t) => {
  const base = tempDir(t, 'th-stage-');
  const cli = releaseRuntime(base, 'r1');
  const root = (c) => path.dirname(path.dirname(c));
  const stagingRoot = path.join(base, 'state', 'fleet-runtimes');
  const a = stageFleetRuntime({ fleetCli: cli, stagingRoot });
  assert.equal(stageFleetRuntime({ fleetCli: cli, stagingRoot }), a, 'same bytes, same copy: a restart attaches to the same hub');
  assert.notEqual(root(a), root(cli));
  assert.equal(runtimeDigest(root(a)), runtimeDigest(root(cli)));
  assert.equal(fs.statSync(stagingRoot).mode & 0o777, 0o700);
  // An in-place upgrade (same release path, new bytes) stages a new copy; the copy a hub runs is untouched.
  const hubFile = path.join(root(cli), 'src', 'lib', 'fleet-hub.js');
  fs.appendFileSync(hubFile, '\n// next version\n');
  const b = stageFleetRuntime({ fleetCli: cli, stagingRoot });
  assert.notEqual(b, a);
  assert.doesNotMatch(fs.readFileSync(path.join(root(a), 'src', 'lib', 'fleet-hub.js'), 'utf8'), /next version/);
  assert.match(fs.readFileSync(path.join(root(b), 'src', 'lib', 'fleet-hub.js'), 'utf8'), /next version/);
  // Old copies are pruned beyond the newest three, never one in use.
  const copies = [a, b];
  for (let i = 0; i < 3; i++) {
    fs.appendFileSync(hubFile, `\n// v${i}\n`);
    copies.push(stageFleetRuntime({ fleetCli: cli, stagingRoot, inUse: [path.dirname(root(a))] }));
  }
  assert.ok(fs.existsSync(a), 'in-use copy kept');
  assert.equal(fs.existsSync(b), false, 'unused old copy pruned');
  assert.ok(copies.slice(-3).every((c) => fs.existsSync(c)));
});
