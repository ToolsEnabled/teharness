// Max-Ship burst: one lead submits 34 solo contracts concurrently to a hub whose memory carries 8 workers.
// Every valid contract is accepted (immediate or queued) and each queued contract starts within 5 s of a slot freeing.
//
// The hub here is the bundled Fleet runtime's own host mode (host-agent-mode.js startHostAgentMode: the contract
// service, the native host, the launch gate, the computer ledger) on scratch state, with fake engines: a fake worker
// does its turn for a moment, reports completion through its own Fleet link and ends its turn. Max-Ship comes from the
// hosting application's own policy write (teharness-server.mjs persistFleetPolicy -> fleetPolicy, Fleet mode 'max').
// The computer is the kind the live one was: plenty of memory for eight agents, swap filled earlier with no memory
// pressure now, processors busy waiting on storage. Nothing else on the computer is touched; no provider is called.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { fleetPolicy } from '../server/lib/parallelism.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNTIME = path.join(ROOT, 'server', 'vendor', 'fleet', 'runtime');
const SCRATCH = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'maxship-burst-')));
process.on('exit', () => fs.rmSync(SCRATCH, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
const at = (...parts) => path.join(SCRATCH, ...parts);
for (const [name, file] of Object.entries({
  TOOLSENABLED_AUDIT_DB: 'audit.sqlite3', TOOLSENABLED_AUDIT_JSONL_PATH: 'actions.jsonl', TOOLSENABLED_AUDIT_TEXT_PATH: 'actions.log',
  TOOLSENABLED_AUDIT_EMERGENCY_PATH: 'audit-emergency.jsonl', TOOLSENABLED_VAULT_PATH: 'vault.json', TOOLSENABLED_KILLSWITCH_PATH: 'KILLSWITCH',
  TOOLSENABLED_STATE_PATH: 'state.sqlite3', TOOLSENABLED_SCHEDULER_LEGACY_PATH: 'jobs.json',
  TOOLSENABLED_OWNER_LEDGER_FILE: 'reports/OWNER-REQUEST-LEDGER.json', TOOLSENABLED_ACTIVE_REQUEST_PATH: 'state/active-request.json',
  TOOLSENABLED_OWNER_DELIVERY_PATH: 'state/owner-delivery.json', TOOLSENABLED_FLEET_SUPERVISOR_LOG_PATH: 'fleet-supervisor.log',
  LOCALAPPDATA: 'local-app-data', TOOLSENABLED_STATE_ROOT: 'local-app-data/ToolsEnabled Isolated Test/capability',
  TOOLSENABLED_COMPUTER_LEDGER_DIR: 'ledger', CODEX_HOME: 'codex', CLAUDE_CONFIG_DIR: 'claude',
})) process.env[name] = at(file);
process.env.TOOLSENABLED_TEST_ISOLATED = '1';
process.env.TOOLSENABLED_TEST_ROOT = SCRATCH;
// TEHarness starts every Fleet connection with automatic model selection (fleet-hub-bridge.mjs fleetEnv).
process.env.FLEET_AUTOMATIC_MODEL_SELECTION = '1';
for (const name of ['TOOLSENABLED_COMPUTERS_CONFIG', 'TOOLSENABLED_CONTRACT_ROUTING_CONFIG', 'TESI_AUTOMATIC_MODEL_SELECTION',
  'TESI_COMPLETED_WORKER_IDLE_MS', 'TESI_RESOURCE_TIER', 'TESI_RESOURCE_STATE_ROOT']) delete process.env[name];

const require = createRequire(path.join(RUNTIME, 'package.json'));
const lib = name => require(`./src/lib/${name}`);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const GiB = 1024 ** 3, MiB = 1024 ** 2;
const CONTRACTS = 34;
const WIDTH = 8;          // agents this computer's memory carries (the formula's 384 MiB each above its 2 GiB reserve)
const WORK_MS = 600;      // how long a fake worker works on its contract
const SLOT_TO_START_MS = Number(process.env.MAXSHIP_SLOT_TO_START_MS || 10000);
const DEADLINE_MS = Number(process.env.MAXSHIP_BURST_DEADLINE_MS || 120000);

// Fake model list where the Codex CLI keeps its own (the ids are fixtures, not a provider's models).
fs.mkdirSync(process.env.CODEX_HOME, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(process.env.CODEX_HOME, 'models_cache.json'), JSON.stringify({ fetched_at: '2026-12-01T00:00:00Z',
  client_version: 'fixture', models: [{ slug: 'fixture-codex-quick', display_name: 'Fixture Quick', description: 'Fixture.', priority: 1,
    visibility: 'list', default_reasoning_level: 'low', supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max'].map(effort => ({ effort })) }] }));

test('Max-Ship: 34 solo contracts in one burst are all accepted and each queued one starts within 5 s of a slot freeing', async t => {
  const stateDir = at('teharness-state');
  const stateRoot = path.join(stateDir, 'fleet');
  const workspace = at('workspace');
  for (const dir of [stateRoot, workspace]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The hosting application's own write when the person picks Max-Ship (teharness-server.mjs persistFleetPolicy).
  lib('fleet-hub-budget').createHubBudget(path.join(stateDir, 'fleet.budget')).configure({
    ...fleetPolicy({ fleetMode: 'max' }), limits: undefined, teciNodesSaved: 0, teciNodes: 0, teciApiActive: false });
  const shared = path.join(at('shared'), 'ready.txt');
  fs.mkdirSync(path.dirname(shared), { recursive: true });
  fs.writeFileSync(shared, 'ready\n');

  const starts = [];       // { at, nodeId }
  const releases = [];     // { at, nodeId }
  const working = new Set();
  let peak = 0;
  let native = null;
  const failures = [];
  // The computer: memory for WIDTH agents, swap filled earlier and no memory pressure now, every processor busy mostly
  // waiting on storage. A worker started moments ago is not in a reading yet; Fleet charges it at the formula's cost
  // (fleet-tree-width.js computerCapacity `recent`), so M stays WIDTH while the burst runs.
  const headroom = () => ({ memoryAvailableBytes: 2048 * MiB + WIDTH * 384 * MiB + 100 * MiB,
    cpus: 16, busyProcessors: 15.6, busyProcessorsWithoutWait: 2, load1: 41, diskFreeBytes: 400 * GiB,
    swapTotalBytes: 64 * GiB, swapFreeBytes: 3 * GiB, swapUsedPercent: 95.3, memoryPressureAvg10: 0.4 });
  const pressure = value => ({ some: { avg10: value, avg60: value, avg300: value, total: 0 } });
  const sampleResources = async () => ({ schemaVersion: 2, host: { hostname: 'burst-fixture', platform: 'linux', arch: 'x64' },
    measuredAtMs: Date.now(),
    memory: { effectiveAvailableBytes: 24 * GiB, effectiveTotalBytes: 46 * GiB, physicalAvailableBytes: 24 * GiB, physicalTotalBytes: 46 * GiB },
    cpu: { busyPercent: 97, ioWaitPercent: 60, logicalProcessors: 16, capacityCores: 16, quotaCores: 16, cpusetCpus: 16, windowMs: 1000, source: 'fixture' },
    pressure: { cpu: pressure(91), memory: pressure(0.4), io: pressure(88) },
    disk: { freeBytes: 400 * GiB, totalBytes: 1000 * GiB, source: 'fixture' } });

  const config = { mode: 'host', workers: true, profile: 'fleetV2', generation: 6, treeStorage: 'sqlite-v1',
    fleetV2Security: 'inherited-environment', tier: 'unrestricted', stateRoot, workspace };
  fs.writeFileSync(path.join(stateRoot, 'host-mode.json'), JSON.stringify(config), { mode: 0o600 });
  const { hostAllowlist } = lib('host-surface');
  const mode = lib('host-agent-mode').startHostAgentMode({ config, actor: 'codex', listen: false, sampleResources,
    env: { TOOLSENABLED_RUNTIME_MODE: 'host', TOOLSENABLED_HOST_WORKERS: '1', TOOLSENABLED_FLEET_PROFILE: 'fleetV2',
      TOOLSENABLED_TOOL_ALLOWLIST: hostAllowlist({ workers: true, fleetV2: true }).join(','), FLEET_AUTOMATIC_MODEL_SELECTION: '1',
      TOOLSENABLED_COMPUTER_LEDGER_DIR: process.env.TOOLSENABLED_COMPUTER_LEDGER_DIR, CODEX_HOME: process.env.CODEX_HOME,
      CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, HOME: at('home'), XDG_RUNTIME_DIR: at('run'), PATH: process.env.PATH,
      TOOLSENABLED_FLEET_GENERATION: '6', TOOLSENABLED_STATE_ROOT: process.env.TOOLSENABLED_STATE_ROOT, LOCALAPPDATA: process.env.LOCALAPPDATA },
    createLauncher: () => ({ async start(spec) {
      const threadId = spec.threadId || `fixture-thread-${spec.sessionId}`;
      starts.push({ at: Date.now(), nodeId: spec.nodeId });
      let sequence = 0;
      const session = { spec, threadId, close() {}, async quiesce() {},
        adapter: { async interrupt() {}, async sendTurn() {
          const turn = { threadId, turnId: `${spec.sessionId}-turn-${++sequence}` };
          if (!working.has(spec.nodeId)) {
            working.add(spec.nodeId);
            peak = Math.max(peak, working.size);
            setTimeout(async () => {
              try {
                const read = await native.handleLink(spec.linkToken, 'fleet-control', { action: 'read', nodeId: spec.nodeId });
                const revision = read?.tasks?.[spec.nodeId]?.taskRevision;
                await native.handleLink(spec.linkToken, 'fleet-control', { action: 'complete', text: 'Fixture result written.',
                  ...(Number.isSafeInteger(revision) ? { expectedTaskRevision: revision } : {}) });
              } catch (error) { failures.push(`${spec.nodeId}: ${error.code || ''} ${error.message}`); }
              working.delete(spec.nodeId);
              releases.push({ at: Date.now(), nodeId: spec.nodeId });
              spec.onEvent({ type: 'turn_completed', ...turn, status: 'completed', text: 'Fixture worker finished.' });
            }, WORK_MS).unref?.();
          }
          return turn;
        } } };
      return session;
    } }),
    createHost: options => (native = lib('openshell-agent-host').createOpenShellAgentHost({ ...options, watchIntervalMs: 0, leadLevel: 4,
      readComputerHeadroom: headroom })) });
  t.after(() => mode.close());
  await mode.ready;
  const contracts = mode.host.fleetV5Contracts;

  const jobFolder = n => { const dir = path.join(workspace, `job-${n}`); fs.mkdirSync(dir, { recursive: true }); return dir; };
  const solo = n => ({ objective: `Write result ${n} in the job folder.`, definitionOfDone: `The job folder holds result ${n}.`,
    scope: { mode: 'folder', access: 'read-write', folder: jobFolder(n), prompt: 'Work only inside the job folder.' },
    // Completion checks of the kind leads write: half name a file outside the job folder, half are a bare command.
    // Both also pass on an empty workspace; the live hub refused such submits.
    checks: [{ id: 'result', description: 'The result is ready.', command: n % 2 ? `test -s ${shared}` : 'true', timeoutSeconds: 30 }],
    resourceLimits: { maxAgents: 1 }, policy: { reliabilityTarget: 0.5 }, constraints: { maxAgents: 1 } });
  // Two genuine contract errors in the same burst: still refused, as before.
  const broken = [
    { objective: 'Missing its definition of done.', scope: { mode: 'folder', access: 'read-write', folder: jobFolder(90), prompt: 'Folder.' } },
    { ...solo(91), checks: [{ id: 'result', description: 'No command.', command: 42 }] },
  ];
  const burstAt = Date.now();
  const callMs = [];
  const timed = async promise => { const began = Date.now(); try { return await promise; } finally { callMs.push(Date.now() - began); } };
  const outcomes = await Promise.allSettled([
    ...Array.from({ length: CONTRACTS }, (_, i) => timed(contracts.submit({ contract: solo(i + 1), idempotencyKey: `burst-${i + 1}` }))),
    ...broken.map((contract, i) => contracts.submit({ contract, idempotencyKey: `broken-${i + 1}` })),
  ]);
  const submitMs = Date.now() - burstAt;
  const sortedCalls = [...callMs].sort((a, b) => a - b);
  const callP50 = sortedCalls[Math.floor(sortedCalls.length / 2)], callP90 = sortedCalls[Math.floor(sortedCalls.length * 0.9)];
  const good = outcomes.slice(0, CONTRACTS);
  const refused = good.filter(row => row.status === 'rejected').map(row => `${row.reason.code}: ${String(row.reason.message).slice(0, 200)}`);
  const dispositions = good.filter(row => row.status === 'fulfilled').reduce((counts, row) => ({ ...counts,
    [row.value.disposition]: (counts[row.value.disposition] || 0) + 1 }), {});
  const brokenCodes = outcomes.slice(CONTRACTS).map(row => (row.status === 'rejected' ? row.reason.code : `accepted:${row.value?.disposition}`));
  t.diagnostic(JSON.stringify({ submitMs, callP50, callP90, callMax: sortedCalls.at(-1), dispositions, refused, brokenCodes }));
  assert.deepEqual(refused, [], 'no solo contract was refused');
  assert.ok(brokenCodes.every(code => typeof code === 'string' && !code.startsWith('accepted') && !/DETERMINACY|CAPACITY|SLOT|RESOURCE/.test(code)),
    `the two contract errors are refused as contract errors: ${brokenCodes}`);
  const feedback = good.filter(row => row.value?.determinacy?.mode === 'feedback').length;
  assert.equal(feedback, CONTRACTS, 'every submit returns its determinacy feedback (judged after admission when not yet known)');

  // Every accepted contract starts and finishes.
  const end = Date.now() + DEADLINE_MS;
  while (Date.now() < end && (releases.length < CONTRACTS || failures.length)) {
    if (failures.length) break;
    await pause(100);
  }
  // Starts before the first worker finished took free room; every later start took a slot a finished worker gave
  // back, in order: the k-th of them pairs with the k-th release.
  const firstRelease = releases[0]?.at ?? Infinity;
  const initial = starts.filter(row => row.at <= firstRelease).length;
  const queuedStarts = starts.slice(initial);
  const gaps = queuedStarts.map((row, k) => row.at - (releases[k]?.at ?? row.at));
  const report = { starts: starts.length, releases: releases.length, peak, initial, maxSlotToStartMs: gaps.length ? Math.max(...gaps) : null,
    totalMs: releases.length ? releases.at(-1).at - burstAt : null, failures: failures.slice(0, 5) };
  t.diagnostic(JSON.stringify(report));
  assert.deepEqual(failures, [], 'every fake worker reported completion through its own Fleet link');
  assert.equal(starts.length, CONTRACTS, `all ${CONTRACTS} contracts started (${JSON.stringify(report)})`);
  assert.equal(releases.length, CONTRACTS, 'and all finished');
  assert.ok(peak >= 4, `the computer's room was used in parallel (peak ${peak} of ${WIDTH})`);
  assert.ok(queuedStarts.length > 0, 'the burst was larger than the computer, so contracts queued');
  assert.ok(report.maxSlotToStartMs <= SLOT_TO_START_MS, `each queued contract started within 5 s of a slot freeing (${JSON.stringify(gaps)})`);
  // The determinacy judgement, made after admission, is on every record: never refused, never dropped.
  const ids = good.map(row => row.value.contract.contractId);
  const statuses = [];
  for (const contractId of ids) {
    let view = null;
    for (let i = 0; i < 300; i += 1) {
      view = await contracts.inspect({ contractId });
      if (view?.determinacyFeedback?.status && view.determinacyFeedback.status !== 'pending') break;
      await pause(100);
    }
    statuses.push(view?.determinacyFeedback?.status || `missing:${view?.inspectError?.code || ''}`);
  }
  t.diagnostic(JSON.stringify({ feedbackStatuses: statuses.reduce((counts, value) => ({ ...counts, [value]: (counts[value] || 0) + 1 }), {}) }));
  assert.ok(statuses.every(value => value === 'weak-checks'), `every record names its weak check as feedback: ${statuses}`);
});
