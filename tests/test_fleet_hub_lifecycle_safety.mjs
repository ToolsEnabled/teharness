// Safety rules of the independent Fleet hub lifecycle that need no real hub: when a hub counts as
// idle (so a release switch may replace it), how a hub record is verified on platforms with and
// without a process identity, what a pending upgrade costs per check, and the operator's
// `teharness fleet-hub` control. A fake Fleet CLI answers `hub status` from planted files and a
// planted hub.json names a live sleeper process; no real hub, worker or live state is touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createFleetHubBridge, fleetHubIsIdle } from '../server/lib/fleet-hub-bridge.mjs';
import { hubProcessState, liveHubBlocksStart, readProcessStartIdentity } from '../server/lib/fleet-hub-supervisor.mjs';
import { runFleetHubCommand } from '../server/lib/fleet-hub-command.mjs';
import { servingFleetEntry } from '../server/lib/bundled-connectors.mjs';
import { afterLifo, rmDirResilient } from './helpers/cleanup.mjs';

const FAKE = `const fs = require('fs'); const path = require('path');
const a = process.argv.slice(2);
const sr = a[a.indexOf('--state-root') + 1];
const stateDir = path.dirname(sr);
const hubFile = path.join(sr, 'workers', 'openshell-tree', 'teaa', 'hub.json');
const log = (s) => fs.appendFileSync(path.join(stateDir, 'probe-calls.log'), s + '\\n');
log(a.slice(0, 2).join(' '));
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(stateDir, f), 'utf8')); } catch { return d; } };
if (a[0] === 'hub' && a[1] === 'status') {
  const mode = read('probe-status.json', {});
  if (mode.fail) process.exit(1);
  let rec; try { rec = JSON.parse(fs.readFileSync(hubFile, 'utf8')); } catch { process.exit(1); }
  console.log(JSON.stringify({ hub: { pid: rec.pid, treeKey: 'teaa' },
    orchestratorCounts: { total: mode.attached || 0, attached: mode.attached || 0, detached: 0, oneShotAttached: 0 },
    workers: read('probe-workers.json', []) }));
  process.exit(0);
}
if (a[0] === 'hub' && a[1] === 'stop') {
  let rec; try { rec = JSON.parse(fs.readFileSync(hubFile, 'utf8')); } catch { process.exit(1); }
  log('STOP-ACCEPTED pid ' + rec.pid);
  try { process.kill(rec.pid, 'SIGKILL'); } catch {}
  fs.rmSync(hubFile, { force: true });
  console.log('{}'); process.exit(0);
}
if (a[0] === 'hub' && a[1] === 'run') { console.error('probe: no real hub'); process.exit(9); }
console.log('{}'); process.exit(0);
`;

function startTicks(pid) {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
}

function makeRuntime(base, name) {
  const dir = path.join(base, name);
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: `0.0.0-${name}` }));
  fs.writeFileSync(path.join(dir, 'bin', 'fleetV6.js'), FAKE);
  return path.join(dir, 'bin', 'fleetV6.js');
}

// A planted hub: hub.json names a live sleeper started by `oldCli`; Fleet's host record names that runtime.
async function plantedHub(t, { workers = [], status = {}, since = new Date().toISOString(), startTime } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'th-safety-'));
  fs.chmodSync(base, 0o700);
  afterLifo(t, () => rmDirResilient(base));
  const stateDir = path.join(base, 'state');
  const oldCli = makeRuntime(base, 'r-old');
  const newCli = makeRuntime(base, 'r-new');
  const treeDir = path.join(stateDir, 'fleet', 'workers', 'openshell-tree', 'teaa');
  fs.mkdirSync(treeDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(stateDir, 'fleet', 'host-mode.json'), JSON.stringify({ installRoot: path.dirname(path.dirname(oldCli)), nodePath: process.execPath }), { mode: 0o600 });
  fs.writeFileSync(path.join(stateDir, 'fleet-owner.json'), '{}', { mode: 0o600 });
  fs.writeFileSync(path.join(stateDir, 'probe-workers.json'), JSON.stringify(workers));
  fs.writeFileSync(path.join(stateDir, 'probe-status.json'), JSON.stringify(status));
  const sleeper = spawn(process.execPath, ['-e', 'setInterval(()=>{},1e9)'], { stdio: 'ignore' });
  afterLifo(t, () => { try { sleeper.kill('SIGKILL'); } catch {} });
  await new Promise((r) => setTimeout(r, 200));
  fs.writeFileSync(path.join(treeDir, 'hub.json'), JSON.stringify({ v: 1, pid: sleeper.pid,
    startTime: startTime === undefined ? startTicks(sleeper.pid) : startTime, since, entry: oldCli, treeKey: 'teaa', routingComputerId: null }), { mode: 0o600 });
  const calls = () => (fs.existsSync(path.join(stateDir, 'probe-calls.log')) ? fs.readFileSync(path.join(stateDir, 'probe-calls.log'), 'utf8') : '');
  const clearCalls = () => fs.rmSync(path.join(stateDir, 'probe-calls.log'), { force: true });
  return { base, stateDir, oldCli, newCli, sleeper, calls, clearCalls };
}

function bridgeFor(h, extra = {}) {
  return createFleetHubBridge({ stateDir: h.stateDir, enabled: true, fleetCli: h.newCli, connectConfig: {}, hubLifecycle: 'independent',
    hubUpgradeCheckMs: 0, env: { ...process.env, TEHARNESS_FLEET_HUB_SYSTEMD: '0' }, ...extra });
}

test('idle mirrors Fleet\'s own active-worker rule: starting or a running turn is busy even without a local pid', () => {
  const none = { workers: [], orchestratorCounts: { attached: 0, oneShotAttached: 0 } };
  assert.equal(fleetHubIsIdle(none), true);
  const w = (fields) => ({ ...none, workers: [{ nodeId: 'n1', state: 'paused', turn: 'idle', pid: null, backgroundProcesses: 0, ...fields }] });
  assert.equal(fleetHubIsIdle(w({})), true, 'a paused worker with no turn or process is at rest');
  for (const state of ['stopped', 'failed', 'removed', 'cancelled', 'abandoned']) assert.equal(fleetHubIsIdle(w({ state })), true, state);
  assert.equal(fleetHubIsIdle(w({ state: 'starting' })), false, 'starting, no pid yet');
  assert.equal(fleetHubIsIdle(w({ state: 'resuming', turn: 'running' })), false, 'turn running, no pid');
  assert.equal(fleetHubIsIdle(w({ state: 'running' })), false);
  assert.equal(fleetHubIsIdle(w({ state: 'waiting' })), false, 'a state this release does not know keeps the hub');
  assert.equal(fleetHubIsIdle(w({ state: undefined })), false);
  assert.equal(fleetHubIsIdle(w({ pid: 123 })), false);
  assert.equal(fleetHubIsIdle(w({ backgroundProcesses: 2 })), false);
  assert.equal(fleetHubIsIdle({ ...none, orchestratorCounts: { attached: 2, oneShotAttached: 1 } }), false, 'a lead is attached');
  assert.equal(fleetHubIsIdle({ ...none, orchestratorCounts: { attached: 1, oneShotAttached: 1 } }), true, 'TEHarness one-shot calls do not count');
  assert.equal(fleetHubIsIdle({ workers: [] }), false, 'no orchestrator counts: unknown, not idle');
  assert.equal(fleetHubIsIdle({ workers: 'x', orchestratorCounts: { attached: 0 } }), false);
  assert.equal(fleetHubIsIdle(null), false);
  assert.equal(fleetHubIsIdle({ ok: false }), false);
});

test('a release switch never replaces a hub with a worker Fleet counts active, even one with no pid', { skip: process.platform !== 'linux' && 'reads /proc start ticks' }, async (t) => {
  const cases = [
    ['no workers', [], true],
    ['paused worker at rest', [{ nodeId: 'n1', state: 'paused', turn: 'idle', pid: null, backgroundProcesses: 0 }], true],
    ['local pid, turn running', [{ nodeId: 'n1', state: 'running', turn: 'running', pid: process.pid, backgroundProcesses: 0 }], false],
    ['starting, no pid yet', [{ nodeId: 'n1', state: 'starting', turn: 'idle', pid: null, backgroundProcesses: 0 }], false],
    ['turn running, state not running, no pid', [{ nodeId: 'n1', state: 'resuming', turn: 'running', pid: null, backgroundProcesses: 0 }], false],
    ['unknown state', [{ nodeId: 'n1', state: 'waiting', turn: 'idle', pid: null, backgroundProcesses: 0 }], false],
  ];
  for (const [label, workers, expectStop] of cases) {
    const h = await plantedHub(t, { workers });
    const b = bridgeFor(h);
    await b.ensureStarted().catch(() => {}); // after a stop the fake runtime cannot start a hub
    await b.stop();
    assert.equal(/STOP-ACCEPTED/.test(h.calls()), expectStop, `${label}: ${h.calls().replace(/\n/g, ' | ')}`);
    if (!expectStop) assert.match(b.getQuickSummary().pendingHubUpgrade || '', /runtime/, `${label}: upgrade stays pending`);
  }
});

test('process identity: Fleet\'s own start identity where the platform has one, never a bare pid', () => {
  assert.equal(hubProcessState(process.pid, 'abc', { readStart: () => 'abc' }), 'same');
  assert.equal(hubProcessState(process.pid, 'abc', { readStart: () => 'win32:123' }), 'different', 'a reused pid');
  assert.equal(hubProcessState(process.pid, 'abc', { readStart: () => null }), 'dead');
  assert.equal(hubProcessState(process.pid, 'abc', { readStart: () => undefined }), 'unverifiable', 'a failed Windows lookup');
  assert.equal(hubProcessState(process.pid, null, { readStart: () => 'abc' }), 'unverifiable', 'no recorded identity');
  assert.equal(hubProcessState(2 ** 30, 'abc', { readStart: () => 'abc' }), 'dead');
  assert.equal(readProcessStartIdentity(process.pid, { platform: 'darwin' }), undefined, 'macOS has no identity source here');
  if (process.platform === 'linux') {
    assert.equal(readProcessStartIdentity(process.pid, { platform: 'linux' }), startTicks(process.pid), 'same form Fleet records in hub.json');
    assert.equal(hubProcessState(process.pid, startTicks(process.pid)), 'same');
  }
  // The supervisor's "another starter won" check.
  const live = { pid: process.pid, startTime: 'abc' };
  assert.equal(liveHubBlocksStart(live, null, { readStart: () => 'abc' }), true, 'verified live hub');
  assert.equal(liveHubBlocksStart(live, { pid: process.pid, startTime: 'abc' }, { readStart: () => 'abc' }), true, 'a verified hub is never stale');
  assert.equal(liveHubBlocksStart(live, null, { readStart: () => undefined }), true, 'unverifiable and not found stale: leave it');
  assert.equal(liveHubBlocksStart(live, { pid: process.pid, startTime: 'abc' }, { readStart: () => undefined }), false, 'the record the bridge found stale');
  assert.equal(liveHubBlocksStart(live, { pid: process.pid, startTime: 'other' }, { readStart: () => undefined }), true, 'a different record');
  assert.equal(liveHubBlocksStart(live, null, { readStart: () => 'xyz' }), false, 'pid reused by another process');
});

test('an unverifiable hub record: attached when Fleet answers for it, left alone while young, replaced once stale', { skip: process.platform !== 'linux' && 'reads /proc start ticks' }, async (t) => {
  const unverifiable = () => undefined; // as on macOS or after a failed Windows identity lookup
  {
    // Busy, so the attach is not followed by an idle replacement.
    const h = await plantedHub(t, { startTime: null, workers: [{ nodeId: 'n1', state: 'running', turn: 'running', pid: null, backgroundProcesses: 0 }] });
    const b = bridgeFor(h, { fleetCli: h.oldCli, processStartIdentity: unverifiable });
    assert.equal(await b.ensureStarted(), true);
    assert.equal(b.getQuickSummary().hubPid, h.sleeper.pid, 'Fleet\'s status answer identifies the hub');
    assert.doesNotMatch(h.calls(), /hub run/);
    await b.stop();
  }
  {
    const h = await plantedHub(t, { status: { fail: true }, startTime: null });
    const b = bridgeFor(h, { fleetCli: h.oldCli, processStartIdentity: unverifiable });
    await assert.rejects(b.ensureStarted(), /does not answer status; it was left running/);
    assert.doesNotMatch(h.calls(), /hub run|hub stop/, 'a young record is never replaced');
    await b.stop();
  }
  {
    // As Fleet records it on macOS: no start identity.
    const h = await plantedHub(t, { status: { fail: true }, startTime: null, since: new Date(Date.now() - 10 * 60_000).toISOString() });
    const b = bridgeFor(h, { fleetCli: h.oldCli, processStartIdentity: unverifiable });
    await assert.rejects(b.ensureStarted(), /Fleet hub exited \(9\) before it was ready/);
    assert.match(h.calls(), /hub run/, 'a stale record no longer blocks a start');
    const spec = JSON.parse(fs.readFileSync(path.join(h.stateDir, 'fleet-hub-supervisor-spec.json'), 'utf8'));
    assert.equal(spec.staleRecord.pid, h.sleeper.pid, 'the supervisor is told exactly which record is stale');
    assert.ok(fs.existsSync(`/proc/${h.sleeper.pid}`), 'the unrelated process at that pid is never signalled');
    await b.stop();
  }
  {
    // On Linux the identity is always checked: a verified hub that stops answering is left running.
    const h = await plantedHub(t, { status: { fail: true }, since: new Date(Date.now() - 10 * 60_000).toISOString() });
    const b = bridgeFor(h, { fleetCli: h.oldCli });
    await assert.rejects(b.ensureStarted(), /does not answer status; it was left running/);
    assert.doesNotMatch(h.calls(), /hub run|hub stop/);
    await b.stop();
  }
});

test('a pending upgrade on a busy hub costs one status call per check, nothing else', { skip: process.platform !== 'linux' && 'reads /proc start ticks' }, async (t) => {
  const h = await plantedHub(t, { workers: [{ nodeId: 'n1', state: 'running', turn: 'running', pid: null, backgroundProcesses: 0 }] });
  const b = bridgeFor(h, { hubUpgradeCheckMs: 1000 });
  afterLifo(t, () => b.stop());
  assert.equal(await b.ensureStarted(), true);
  assert.match(b.getQuickSummary().pendingHubUpgrade || '', /runtime/);
  h.clearCalls();
  await new Promise((r) => setTimeout(r, 4300));
  const lines = h.calls().split('\n').filter(Boolean);
  assert.ok(lines.length >= 2 && lines.length <= 5, `about one call per second: ${lines.join(' | ')}`);
  assert.ok(lines.every((l) => l === 'hub status'), `only status calls: ${lines.join(' | ')}`);
  assert.doesNotMatch(h.calls(), /STOP-ACCEPTED/);
});

test('teharness fleet-hub: status reads, stop goes through Fleet and leaves a busy hub unless forced', { skip: process.platform !== 'linux' && 'reads /proc start ticks' }, async (t) => {
  const h = await plantedHub(t, { workers: [{ nodeId: 'n1', state: 'starting', turn: 'idle', pid: null, backgroundProcesses: 0 }] });
  const out = [];
  const run = (args) => runFleetHubCommand(args, { stateDir: h.stateDir, out: (l) => out.push(l) });
  assert.equal(await run(['status', '--json']), 0);
  const st = JSON.parse(out.pop());
  assert.equal(st.running, true);
  assert.equal(st.pid, h.sleeper.pid);
  assert.equal(st.idle, false);
  assert.equal(st.activeWorkers, 1);
  assert.equal(JSON.stringify(st).includes('token'), false);
  assert.equal(await run(['stop']), 3, 'busy hub left running');
  assert.doesNotMatch(h.calls(), /STOP-ACCEPTED/);
  assert.equal(await run(['stop', '--force', '--json']), 0);
  assert.match(h.calls(), /STOP-ACCEPTED/);
  assert.equal(JSON.parse(out.pop()).stopped, true);
  assert.equal(await run(['status']), 0);
  assert.match(out.pop(), /No Fleet hub is serving/);
  await assert.rejects(run(['restart']), /Usage: teharness fleet-hub/);
});

test('J1: Windows hot paths (getQuickSummary & ensureLeadMcpCatalog) perform 0 synchronous process-identity reads', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'th-j1-hotpath-'));
  afterLifo(t, () => rmDirResilient(base));
  const stateDir = path.join(base, 'state');
  const treeDir = path.join(stateDir, 'fleet', 'workers', 'openshell-tree', 'teaa');
  fs.mkdirSync(treeDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(stateDir, 'fleet-owner.json'), '{}', { mode: 0o600 });
  const fakeCli = path.join(base, 'rt', 'bin', 'fleetV6.js');
  fs.mkdirSync(path.dirname(fakeCli), { recursive: true });
  fs.writeFileSync(path.join(base, 'rt', 'package.json'), '{"version":"0"}');
  fs.writeFileSync(fakeCli, 'process.exit(1)\n');

  const sleeper = spawn(process.execPath, ['-e', 'setInterval(()=>{},1e9)'], { stdio: 'ignore' });
  afterLifo(t, () => { try { sleeper.kill('SIGKILL'); } catch {} });
  await new Promise((r) => setTimeout(r, 120));
  fs.writeFileSync(path.join(treeDir, 'hub.json'), JSON.stringify({
    v: 1, pid: sleeper.pid, startTime: 'win32:1', since: new Date().toISOString(), entry: fakeCli, treeKey: 'teaa',
  }), { mode: 0o600 });

  let reads = 0;
  const bridge = createFleetHubBridge({
    stateDir, enabled: false, fleetCli: fakeCli, connectConfig: {}, hubLifecycle: 'independent',
    env: { ...process.env, TEHARNESS_FLEET_HUB_SYSTEMD: '0' }, platform: 'win32',
    processStartIdentity: () => { reads += 1; return 'win32:1'; },
  });
  afterLifo(t, () => bridge.stop());

  for (let i = 0; i < 10; i += 1) bridge.getQuickSummary();
  assert.equal(reads, 0, 'getQuickSummary must perform 0 synchronous win32 identity reads');
  bridge.ensureLeadMcpCatalog({ leadId: 'lead-j1', provider: 'claude', cwd: base, mode: 'ACT', fleetEnabled: true });
  assert.equal(reads, 0, 'ensureLeadMcpCatalog must perform 0 synchronous win32 identity reads');

  // Explicit inspectHub verifies once, then caches the verdict across repeated inspectHub calls.
  await bridge.inspectHub();
  assert.equal(reads, 1, 'inspectHub should verify win32 identity once');
  await bridge.inspectHub();
  assert.equal(reads, 1, 'subsequent inspectHub must reuse cached (pid, startTime) verdict');
});

test('m1 & n1: in-flight bridge calls block idle replacement and servingFleetEntry rejects arbitrary paths', async (t) => {
  const idleStatus = { ok: true, workers: [], orchestratorCounts: { attached: 0, oneShotAttached: 0 } };
  assert.equal(fleetHubIsIdle(idleStatus), true);
  assert.equal(fleetHubIsIdle(idleStatus, { inFlightCalls: 1 }), false, 'm1: in-flight bridge call must keep hub busy');

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'th-n1-entry-'));
  afterLifo(t, () => rmDirResilient(base));
  const fleetRoot = path.join(base, 'fleet');
  const treeDir = path.join(fleetRoot, 'workers', 'openshell-tree', 'teaa');
  fs.mkdirSync(treeDir, { recursive: true, mode: 0o700 });
  const rogue = path.join(base, 'rogue', 'fleetV6.js');
  fs.mkdirSync(path.dirname(rogue), { recursive: true });
  fs.writeFileSync(rogue, '// rogue\n');
  const staged = path.join(base, 'fleet-runtimes', '0123456789abcdef01234567', 'runtime', 'bin', 'fleetV6.js');
  fs.mkdirSync(path.dirname(staged), { recursive: true });
  fs.writeFileSync(staged, '// staged\n');

  fs.writeFileSync(path.join(treeDir, 'hub.json'), JSON.stringify({ v: 1, pid: process.pid, entry: rogue, treeKey: 'teaa' }), { mode: 0o600 });
  assert.equal(servingFleetEntry(fleetRoot, 'teaa'), null, 'n1: arbitrary absolute fleetV6.js path must be rejected');

  fs.writeFileSync(path.join(treeDir, 'hub.json'), JSON.stringify({ v: 1, pid: process.pid, entry: staged, treeKey: 'teaa' }), { mode: 0o600 });
  assert.equal(servingFleetEntry(fleetRoot, 'teaa'), fs.realpathSync(staged), 'n1: valid staged runtime entry must be accepted');
});

test('J2: watchLeadContract + pollWatchedContracts wakes lead exactly once when Fleet contract finishes', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'th-j2-wake-'));
  afterLifo(t, () => rmDirResilient(base));
  const stateDir = path.join(base, 'state');
  const treeDir = path.join(stateDir, 'fleet', 'workers', 'openshell-tree', 'teaa');
  fs.mkdirSync(treeDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(stateDir, 'fleet-owner.json'), '{}', { mode: 0o600 });
  const fakeCli = path.join(base, 'rt', 'bin', 'fleetV6.js');
  fs.mkdirSync(path.dirname(fakeCli), { recursive: true });
  fs.writeFileSync(path.join(base, 'rt', 'package.json'), '{"version":"0"}');
  fs.writeFileSync(fakeCli, `
const fs = require('fs');
const a = process.argv.slice(2);
if (a[0] === 'hub' && a[1] === 'status') {
  console.log(JSON.stringify({ ok: true, hub: { pid: process.pid, treeKey: 'teaa' }, workers: [], orchestratorCounts: { attached: 0, oneShotAttached: 0 } }));
  process.exit(0);
}
if (a[0] === 'call') {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  console.log(JSON.stringify({
    contract: {
      contractId: input.contractId || 'fc_j2_wake_1',
      status: 'completed',
      reportedOutcome: { items: [{ text: 'J2 contract finished cleanly' }] },
    },
  }));
  process.exit(0);
}
process.exit(0);
`);
  const sleeper = spawn(process.execPath, ['-e', 'setInterval(()=>{},1e9)'], { stdio: 'ignore' });
  afterLifo(t, () => { try { sleeper.kill('SIGKILL'); } catch {} });
  await new Promise((r) => setTimeout(r, 100));
  fs.writeFileSync(path.join(treeDir, 'hub.json'), JSON.stringify({
    v: 1, pid: sleeper.pid, startTime: readProcessStartIdentity(sleeper.pid) ?? undefined,
    since: new Date().toISOString(), entry: fakeCli, treeKey: 'teaa',
  }), { mode: 0o600 });

  const wakes = [];
  const bridge = createFleetHubBridge({
    stateDir, enabled: true, fleetCli: fakeCli, connectConfig: {}, hubLifecycle: 'independent',
    env: { ...process.env, TEHARNESS_FLEET_HUB_SYSTEMD: '0' },
    onContractCompleted: (ev) => wakes.push(ev),
  });
  afterLifo(t, () => bridge.stop());

  assert.equal(bridge.watchLeadContract({ leadId: 'lead-maxship', contractId: 'fc_j2_wake_1', title: 'Build parser' }), true);
  const first = await bridge.pollWatchedContracts();
  assert.equal(first.length, 1);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].leadId, 'lead-maxship');
  assert.equal(wakes[0].contractId, 'fc_j2_wake_1');
  assert.equal(wakes[0].status, 'completed');
  assert.match(wakes[0].summary, /J2 contract finished cleanly/);
  // Re-watching or re-polling the same completed contract must deduplicate.
  assert.equal(bridge.watchLeadContract({ leadId: 'lead-maxship', contractId: 'fc_j2_wake_1' }), false);
  assert.deepEqual(await bridge.pollWatchedContracts(), []);
  assert.equal(wakes.length, 1);
});
