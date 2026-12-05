// Max-Ship admission in the bundled Fleet runtime (standalone Fleet V5/V6 parity:
// dozens of contracts at once, with each queued contract starting as soon as a worker finishes).
// Each case below was reproduced on the unchanged release first and fails there. The same seams are checked for the
// other modes, which must behave exactly as before. Fleet-style tests: the real modules, scratch state only, no
// provider, no network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNTIME = path.join(ROOT, 'server', 'vendor', 'fleet', 'runtime');
const SCRATCH = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'maxship-admission-')));
process.on('exit', () => fs.rmSync(SCRATCH, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
// Scratch state only: every path Fleet's own isolated tests redirect, the computer ledger and agent homes.
for (const [name, file] of Object.entries({
  TOOLSENABLED_AUDIT_DB: 'audit.sqlite3', TOOLSENABLED_AUDIT_JSONL_PATH: 'actions.jsonl', TOOLSENABLED_AUDIT_TEXT_PATH: 'actions.log',
  TOOLSENABLED_AUDIT_EMERGENCY_PATH: 'audit-emergency.jsonl', TOOLSENABLED_VAULT_PATH: 'vault.json', TOOLSENABLED_KILLSWITCH_PATH: 'KILLSWITCH',
  TOOLSENABLED_STATE_PATH: 'state.sqlite3', TOOLSENABLED_SCHEDULER_LEGACY_PATH: 'jobs.json',
  TOOLSENABLED_OWNER_LEDGER_FILE: 'reports/OWNER-REQUEST-LEDGER.json', TOOLSENABLED_ACTIVE_REQUEST_PATH: 'state/active-request.json',
  TOOLSENABLED_OWNER_DELIVERY_PATH: 'state/owner-delivery.json', TOOLSENABLED_FLEET_SUPERVISOR_LOG_PATH: 'fleet-supervisor.log',
  LOCALAPPDATA: 'local-app-data', TOOLSENABLED_STATE_ROOT: 'local-app-data/ToolsEnabled Isolated Test/capability',
  TOOLSENABLED_COMPUTER_LEDGER_DIR: 'ledger', CODEX_HOME: 'codex', CLAUDE_CONFIG_DIR: 'claude',
})) process.env[name] = path.join(SCRATCH, file);
process.env.TOOLSENABLED_TEST_ISOLATED = '1';
process.env.TOOLSENABLED_TEST_ROOT = SCRATCH;
for (const name of ['TOOLSENABLED_COMPUTERS_CONFIG', 'TOOLSENABLED_CONTRACT_ROUTING_CONFIG', 'FLEET_AUTOMATIC_MODEL_SELECTION',
  'TESI_AUTOMATIC_MODEL_SELECTION', 'TESI_COMPLETED_WORKER_IDLE_MS']) delete process.env[name];

const require = createRequire(path.join(RUNTIME, 'package.json'));
const lib = name => require(`./src/lib/${name}`);
const width = lib('fleet-tree-width');
const admission = lib('customer-resource-admission');
const requestFacts = lib('fleet-request-facts');
const { StateStore } = lib('state-store');
const { createFleetV5Contracts } = lib('fleet-v5-contracts');
const functions = lib('role-functions');

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const scratch = name => { const dir = path.join(SCRATCH, `${name}-${Math.random().toString(16).slice(2)}`); fs.mkdirSync(dir, { recursive: true }); return dir; };

// A roomy 16-processor computer (the formula's default costs: 384 MiB, 0.125 processor, 256 MiB disk per worker).
const roomy = Object.freeze({ memoryAvailableBytes: 64 * GiB, cpus: 16, busyProcessors: 2, load1: 2, diskFreeBytes: 500 * GiB });
const MAX = { maxShip: true };

/* ---------------------------------------------------------------- G7: M ---- */

test('G7 swap filled earlier holds Max-Ship only while memory is under pressure now; other modes keep the swap hold', () => {
  const free = width.computerCapacity({ headroom: roomy, running: 5 }).capacity;
  assert.ok(free > 50, `a roomy computer carries many agents (${free})`);
  const swapped = { ...roomy, swapTotalBytes: 8 * GiB, swapFreeBytes: 0.4 * GiB, swapUsedPercent: 95, memoryPressureAvg10: 1.5 };
  const standard = width.computerCapacity({ headroom: swapped, running: 5 });
  assert.equal(standard.capacity, 5, 'Standard and Efficient-Fast: swap at 95% holds M at what runs');
  assert.ok(standard.limitedBy.includes('swap'));
  const max = width.computerCapacity({ headroom: swapped, running: 5, ...MAX });
  assert.equal(max.capacity, free, 'Max-Ship: old swap with no memory pressure leaves M as the real readings give it');
  assert.equal(width.computerCapacity({ headroom: { ...swapped, memoryPressureAvg10: 30 }, running: 5, ...MAX }).capacity, 5,
    'memory under pressure now: the swap hold applies to Max-Ship too');
  const blind = { ...swapped }; delete blind.memoryPressureAvg10;
  assert.equal(width.computerCapacity({ headroom: blind, running: 5, ...MAX }).capacity, 5, 'no pressure reading: the swap rule stays');
  // The tree width (spawn and resume slot bounds) follows the same rule.
  const tree = extra => width.measuredTreeWidth({ env: {}, setting: 128, ceiling: 128, occupied: 5, readHeadroom: () => swapped, ...extra }).width;
  assert.equal(tree({}), 5);
  assert.ok(tree(MAX) > 50, `Max-Ship tree width ${tree(MAX)}`);
});

test('G7 Max-Ship counts storage wait as idle and does not use the load average in its place', () => {
  const stalled = { ...roomy, busyProcessors: 15.5, busyProcessorsWithoutWait: 4, load1: 40 };
  assert.equal(width.computerCapacity({ headroom: stalled, running: 3 }).capacity, 3, 'other modes: storage wait is busy');
  assert.equal(width.computerCapacity({ headroom: stalled, running: 3, ...MAX }).capacity, 3 + Math.floor((16 - 0.5 - 4) / 0.125));
  const firstSecond = { memoryAvailableBytes: 64 * GiB, cpus: 16, load1: 40, diskFreeBytes: 500 * GiB };
  assert.equal(width.computerCapacity({ headroom: firstSecond, running: 3 }).capacity, 3, 'other modes: load average 40 on 16');
  const max = width.computerCapacity({ headroom: firstSecond, running: 3, ...MAX });
  assert.equal(max.capacity, 128, 'Max-Ship: no processor-time figure yet, the processor term is left out, not the load average');
  assert.equal(max.unreadable, undefined);
});

test('G7 an unreadable processor figure is left out for Max-Ship; unreadable memory or disk is still no room', () => {
  const noProcessor = { memoryAvailableBytes: 64 * GiB, diskFreeBytes: 500 * GiB };
  const standard = width.computerCapacity({ headroom: noProcessor, running: 4 });
  assert.equal(standard.capacity, 4);
  assert.deepEqual(standard.unreadable, ['processor']);
  assert.equal(width.computerCapacity({ headroom: noProcessor, running: 4, ...MAX }).capacity, 128);
  for (const [missing, headroom] of [['memory', { cpus: 16, busyProcessors: 2, diskFreeBytes: 500 * GiB }],
    ['disk', { memoryAvailableBytes: 64 * GiB, cpus: 16, busyProcessors: 2 }]]) {
    const result = width.computerCapacity({ headroom, running: 4, ...MAX });
    assert.equal(result.capacity, 4, `Max-Ship with no ${missing} reading`);
    assert.deepEqual(result.unreadable, [missing]);
  }
});

test('G7 the kernel readings behind it: storage wait from /proc/stat and memory pressure from /proc/pressure/memory', () => {
  const proc = scratch('proc');
  fs.writeFileSync(path.join(proc, 'stat'), 'cpu  100 0 50 800 200 0 0 0 0 0\ncpu0 50 0 25 400 100 0 0 0 0 0\ncpu1 50 0 25 400 100 0 0 0 0 0\n');
  fs.mkdirSync(path.join(proc, 'pressure'));
  fs.writeFileSync(path.join(proc, 'pressure', 'memory'), 'some avg10=3.25 avg60=1.00 avg300=0.50 total=123\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n');
  assert.deepEqual(width.linuxProcessorTimes({ procRoot: proc }), { idle: 800, total: 1150, count: 2 }, 'the ordinary reading keeps its shape');
  assert.deepEqual(width.linuxProcessorTimes({ procRoot: proc, wait: true }), { idle: 800, total: 1150, count: 2, iowait: 200 });
  assert.equal(width.hostProcessorTimes({ platform: 'linux', procRoot: proc }).iowait, 200, 'the host sampler reads it');
  const state = { previous: null, busy: null };
  const readings = [{ idle: 800, iowait: 200, total: 1150, count: 2 }, { idle: 900, iowait: 400, total: 1450, count: 2 }];
  width.busyProcessors({ nowMs: 0, read: () => readings[0], state, minWindowMs: 1000 });
  width.busyProcessors({ nowMs: 2000, read: () => readings[1], state, minWindowMs: 1000 });
  assert.ok(Math.abs(state.busy - 4 / 3) < 1e-9, 'storage wait stays busy in the ordinary figure');
  assert.equal(state.busyWithoutWait, 0, 'and is idle in the Max-Ship figure');
  assert.equal(width.readMemoryPressure({ platform: 'linux', procRoot: proc }), 3.25);
  const headroom = width.readHostHeadroom({ folder: SCRATCH, platform: 'linux', procRoot: proc, cgroupRoot: path.join(proc, 'none'),
    busy: () => 1.5, busyWithoutWait: () => 0.5, loadAverage: () => 9 });
  assert.equal(headroom.memoryPressureAvg10, 3.25);
  assert.equal(headroom.busyProcessorsWithoutWait, 0.5);
  assert.equal(headroom.busyProcessors, 1.5);
});

test('G7 Max-Ship compares busy processors with the processors they were measured over (a CPU quota)', () => {
  // A quota of 8 on a 16-processor computer: cpus follows the quota, the busy figure is machine-wide.
  const quota = { memoryAvailableBytes: 64 * GiB, cpus: 8, busyProcessors: 8.84, busyProcessorCount: 16, load1: 9, diskFreeBytes: 500 * GiB };
  const standard = width.computerCapacity({ headroom: quota, running: 3 });
  assert.equal(standard.capacity, 3, 'other modes: 8.84 busy of 8 reads as no free processor, as before');
  assert.ok(standard.limitedBy.includes('processor'));
  assert.equal(width.computerCapacity({ headroom: quota, running: 3, ...MAX }).capacity, 3 + Math.floor((16 - 0.5 - 8.84) / 0.125),
    'Max-Ship: the same 16 processors the busy figure was measured over');
  const state = { previous: null, busy: null };
  width.busyProcessors({ nowMs: 0, read: () => ({ idle: 800, total: 1000, count: 16 }), state, minWindowMs: 1000 });
  width.busyProcessors({ nowMs: 2000, read: () => ({ idle: 900, total: 1200, count: 16 }), state, minWindowMs: 1000 });
  assert.equal(state.count, 16, 'the sampler keeps the processor count of its figure');
  const headroom = width.readHostHeadroom({ folder: SCRATCH, platform: 'linux', procRoot: scratch('no-proc'), cgroupRoot: scratch('no-cgroup'),
    busy: () => 8.84, busyWithoutWait: () => 8, busyCount: () => 16, loadAverage: () => 9 });
  assert.equal(headroom.busyProcessorCount, 16);
});

function hostFixture(t, { readComputerHeadroom, onSlotReleased, slotBounds, hubMode = null } = {}) {
  const root = scratch('host');
  const ledger = scratch('host-ledger');
  const document = { v: 1, nodes: [], inbox: [], root: {}, counter: 0 };
  const sessions = [];
  const budgetRoot = scratch('host-budget');
  if (hubMode) fs.writeFileSync(path.join(budgetRoot, 'hub-budget-policy.json'), JSON.stringify({ mode: hubMode, customLimit: null, maxAgents: null }));
  const host = lib('openshell-agent-host').createOpenShellAgentHost({
    mode: 'host', fleetV2: true, fleetV2Security: 'inherited-environment',
    rootSessionId: 'lead', workspaceRoot: root, document, leadLevel: 4, watchIntervalMs: 0,
    ...(slotBounds ? { slotBounds } : {}), ...(readComputerHeadroom ? { readComputerHeadroom } : {}),
    ...(onSlotReleased ? { onSlotReleased } : {}),
    ...(hubMode ? { hubBudget: lib('fleet-hub-budget').createHubBudget(budgetRoot) } : {}),
    env: { TOOLSENABLED_RUNTIME_MODE: 'host', TOOLSENABLED_HOST_WORKERS: '1', TOOLSENABLED_COMPUTER_LEDGER_DIR: ledger,
      TOOLSENABLED_TOOL_ALLOWLIST: [...functions.FLEET_WORKER_FUNCTIONS, ...functions.FLEET_DELEGATION_FUNCTIONS].join(',') },
    launcher: { async start(spec) {
      const session = { spec, threadId: 'thread-' + Math.random().toString(16).slice(2), close() {}, async quiesce() {},
        adapter: { async sendTurn() { return { threadId: session.threadId, turnId: `turn-${spec.nodeId}` }; }, async interrupt() {} } };
      sessions.push(session);
      return session;
    } },
  });
  t.after(async () => { await host.closeAll(); });
  const start = (contractId, n) => host.spawn({ parentSessionId: 'lead', tier: 'codex', role: 'worker',
    brief: `Contract ${n}: produce the artifact.`, objectiveRef: contractId });
  return { host, document, start, sessions };
}

test('G7 through real host admission: Max-Ship work starts on a computer whose swap is old; Standard work waits as before', async t => {
  t.after(() => requestFacts.resetScopes());
  const swapped = () => ({ ...roomy, swapTotalBytes: 8 * GiB, swapFreeBytes: 0.5 * GiB, swapUsedPercent: 94, memoryPressureAvg10: 0.8 });
  const max = hostFixture(t, { readComputerHeadroom: swapped });
  for (let n = 1; n <= 4; n += 1) {
    requestFacts.rememberScope(`fc_max_${n}`, { requestId: 'in_maxship', effortChoice: 'high-ultrafast', fleetLevel: 'max' });
    await max.start(`fc_max_${n}`, n);
  }
  assert.equal(max.document.nodes.filter(node => node.state === 'running').length, 4, 'all four Max-Ship workers started');
  const standard = hostFixture(t, { readComputerHeadroom: swapped });
  requestFacts.rememberScope('fc_std_1', { requestId: 'in_standard', effortChoice: 'high-normal', fleetLevel: 'normal' });
  requestFacts.rememberScope('fc_std_2', { requestId: 'in_standard', effortChoice: 'high-normal', fleetLevel: 'normal' });
  await standard.start('fc_std_1', 1);
  await assert.rejects(standard.start('fc_std_2', 2), { code: 'TREE_SLOT_LIMIT' }, 'Standard keeps the swap hold');
});

test('G7 a job with no request facts follows the hub mode the hosting application saved', async t => {
  t.after(() => requestFacts.resetScopes());
  const swapped = () => ({ ...roomy, swapTotalBytes: 8 * GiB, swapFreeBytes: 0.5 * GiB, swapUsedPercent: 94, memoryPressureAvg10: 0.8 });
  const max = hostFixture(t, { readComputerHeadroom: swapped, hubMode: 'max' });
  await max.start('fc_remote_1', 1);
  await max.start('fc_remote_2', 2);
  await max.start('fc_remote_3', 3);
  assert.equal(max.document.nodes.length, 3);
  const standard = hostFixture(t, { readComputerHeadroom: swapped, hubMode: 'normal' });
  await standard.start('fc_remote_4', 4);
  await assert.rejects(standard.start('fc_remote_5', 5), { code: 'TREE_SLOT_LIMIT' });
});

/* ------------------------------------------------------- G6: launch gate ---- */

function sample({ busyPercent = 99, ioWait = 40, psi = { cpu: 95, memory: 1, io: 90 }, availableGiB = 24, totalGiB = 64, freeDiskGiB = 400,
  windowMs = 1000 } = {}) {
  const pressure = value => ({ some: { avg10: value, avg60: value, avg300: value, total: 0 } });
  return { schemaVersion: 2, host: { hostname: 'maxship-fixture', platform: 'linux', arch: 'x64' }, measuredAtMs: Date.now(),
    memory: { effectiveAvailableBytes: availableGiB * GiB, effectiveTotalBytes: totalGiB * GiB, physicalAvailableBytes: availableGiB * GiB, physicalTotalBytes: totalGiB * GiB },
    cpu: { busyPercent, ioWaitPercent: ioWait, logicalProcessors: 16, capacityCores: 16, quotaCores: 16, cpusetCpus: 16, windowMs, source: 'fixture' },
    pressure: { cpu: pressure(psi.cpu), memory: pressure(psi.memory), io: pressure(psi.io) },
    disk: { freeBytes: freeDiskGiB * GiB, totalBytes: 1000 * GiB, source: 'fixture' } };
}

test('G6 Max-Ship launches are held by memory and disk, not by processor busy or storage-wait pressure', () => {
  const decide = (self, extra = {}) => admission.capacityDecision({ self, ...extra });
  assert.equal(decide(sample()).waitReason, 'resource-pressure-cpu', 'other modes: 99% busy holds every launch');
  assert.equal(decide(sample(), MAX).admit, true, 'Max-Ship: processor busy and PSI cpu/io do not hold it');
  assert.equal(decide(sample({ psi: { cpu: 95, memory: 85, io: 90 } }), MAX).waitReason, 'resource-pressure-psi', 'memory pressure still holds it');
  assert.equal(decide(sample({ availableGiB: 3 }), MAX).waitReason, 'resource-pressure-memory', 'the memory floor still holds it');
  assert.equal(decide(sample({ freeDiskGiB: 10 }), MAX).waitReason, 'resource-pressure-disk', 'the disk floor still holds it');
  const warming = sample({ windowMs: 10 });
  assert.equal(decide(warming).waitReason, 'resource-measurement-unavailable');
  assert.equal(decide(warming, MAX).admit, true, 'a processor figure still warming up does not hold Max-Ship');
  const noMemory = sample(); delete noMemory.memory.effectiveAvailableBytes;
  assert.equal(decide(noMemory, MAX).waitReason, 'resource-measurement-unavailable', 'an unreadable memory figure still does');
  assert.equal(decide(sample({ busyPercent: 10, psi: { cpu: 1, memory: 1, io: 1 } })).admit, true, 'a quiet computer admits other modes as before');
});

test('G6 a Max-Ship launch takes its own queued reservation instead of waiting behind the oldest one', () => {
  const queue = admission.createDurableAdmissionQueue({ file: path.join(scratch('queue'), 'customer-resource-admission.jsonl') });
  try {
    queue.accept({ requestId: 'older', jobId: 'job-older' });
    queue.accept({ requestId: 'maxship', jobId: 'job-maxship' });
    const admit = () => ({ admit: true, waitReason: null, metrics: {} });
    assert.equal(queue.reserveNext({ requestId: 'maxship', evaluate: admit }).reason, 'queue-order', 'other modes wait their turn');
    const reserved = queue.reserveNext({ requestId: 'maxship', ownRow: true, evaluate: admit });
    assert.equal(reserved.disposition, 'reserved');
    assert.equal(reserved.row.requestId, 'maxship');
    assert.equal(queue.lookup('older').state, 'queued', 'the older launch stays queued, not dropped');
  } finally { queue.close(); }
});

test('G6 the native gate starts a Max-Ship worker on a busy computer while an older ordinary launch keeps waiting', async t => {
  const gate = admission.createNativeResourceGate({ queueFile: path.join(scratch('gate'), 'customer-resource-admission.jsonl'),
    sampleLocal: async () => sample(), intervalMs: 0, sleep: ms => pause(Math.min(ms, 50)) });
  const ordinary = new AbortController();
  t.after(async () => { ordinary.abort(); await gate.close(); });
  const ordinaryRun = gate.start({ requestId: 'ordinary-1', jobId: 'job-ordinary', signal: ordinary.signal }, async () => ({ started: 'ordinary' }))
    .then(value => ({ value }), error => ({ code: error.code }));
  await pause(150);
  const maxRun = gate.start({ requestId: 'maxship-1', jobId: 'job-maxship', maxShip: true }, async () => ({ started: 'maxship' }))
    .catch(error => ({ started: error.code }));
  const started = await Promise.race([maxRun, pause(3000).then(() => ({ started: 'timed out' }))]);
  assert.equal(started.started, 'maxship', 'Max-Ship started within 3 s on a 99%-busy computer, past the older queued launch');
  assert.equal(gate.status('ordinary-1').waitingReason, 'resource-pressure-cpu', 'the ordinary launch is still held by the processor');
  ordinary.abort();
  assert.equal((await ordinaryRun).code, 'RESOURCE_LAUNCH_CANCELLED', 'the ordinary launch was never started; it ends only by its cancel');
});

/* ------------------------------------------- G5, G10, G9b: contract service ---- */

// One configuration at each level, so whatever level the job resolves to has exactly one eligible configuration.
// Every job here resolves to level high, the configured baseline.
const candidatesFor = () => ({ candidates: require('./src/lib/fleet-product-effort').LEVEL_NAMES.map(level => ({ id: `fixture-${level}`,
  baseline: level === 'high',
  configuration: { computerId: 'local-test', provider: 'codex', model: 'fixture-model', productEffort: level, runtimeRevision: 'fixture@1', agentCount: 1 },
  supply: { currentlyEligible: true } })), observations: [], eligible: () => true, baselineCandidateId: 'fixture-high' });
const MAX_FACTS = Object.freeze({ requestId: 'in_maxship_request', effortChoice: 'high-ultrafast', fleetLevel: 'max' });
const STANDARD_FACTS = Object.freeze({ requestId: 'in_standard_request', effortChoice: 'high-normal', fleetLevel: 'normal' });
const FAST_FACTS = Object.freeze({ requestId: 'in_fast_request', effortChoice: 'high-fast', fleetLevel: 'extra' });
const TESI_FACTS = Object.freeze({ requestId: 'in_tesi_request', effortChoice: 'high-ultrafast' });
// The contract service runs one admission retry 50 ms after it starts (fleet-v5-contracts.js); let it pass first.
const settle = () => pause(150);
const computerFull = Object.freeze({ admit: false, reason: 'computer-full', used: 4, limit: 4,
  capacity: { summary: 'this computer is full', limitedBy: ['computer-memory'], used: 4, limit: 4 } });

function contractsFixture(t, { facts = () => null, slots = { used: 0, limit: 64 }, capacityRetryMs = 30000, preview = null,
  stateRoot = null, workspace = null, runChecks = null } = {}) {
  const store = new StateStore({ file: ':memory:' });
  t.after(() => { store.close(); requestFacts.resetScopes(); });
  let controlRevision = 10;
  const prepared = [];
  const route = { failing: false };
  const control = { async request(request) {
    if (request.action === 'read') return { revision: controlRevision, tasks: {}, asks: {} };
    if (request.action === 'job') { controlRevision += 1; return { revision: controlRevision, lane: { id: request.id, nodeId: request.nodeId, state: 'assigned', items: [] } }; }
    if (request.action === 'resume') { controlRevision += 1; return { revision: controlRevision, result: { action: 'resume-node', resumed: true, nodeId: request.nodeId, threadId: 'thread-' + request.nodeId } }; }
    return { revision: controlRevision };
  } };
  const capabilities = {
    async authorizeWorkspace(folder) { return workspace && folder === workspace ? folder : null; },
    async candidates({ contract } = {}) {
      if (route.failing) throw Object.assign(new Error('fixture: the account route is not answering'), { code: 'FIXTURE_ROUTE_UNAVAILABLE' });
      return candidatesFor(contract);
    },
    async apply({ configuration, contractId }) {
      if (slots.used >= slots.limit) throw Object.assign(new Error('fixture: the computer is full'), { code: 'TREE_SLOT_LIMIT', details: { preparationAdmission: {
        schema: 'ai.toolsenabled/fleet-preparation-admission/v1', source: 'native-add-worker', contractId, parentNodeId: null, prepared: false,
        nodeId: null, jobCreated: false, reason: 'width', used: slots.used, limit: slots.limit, retryable: true,
        capacity: { summary: 'fixture full', limitedBy: ['computer-memory'], used: slots.used, limit: slots.limit } } } });
      slots.used += 1;
      prepared.push(contractId);
      return { eligible: true, configuration, nodeId: 'node-' + contractId, prepared: true };
    },
  };
  const api = createFleetV5Contracts({ store, control, capabilities, listWorkers: () => [], requestFacts: caller => facts(caller),
    capacity: async () => ({ used: slots.used, limit: slots.limit }), capacityRetryMs,
    determinacy: { tmpdir: scratch('mutants'), ...(runChecks ? { runChecks } : {}) },
    ...(preview ? { admissionPreview: async record => preview(record) } : {}),
    ...(stateRoot ? { identity: { generation: 6, stateRoot, actor: 'local', treeKey: 'maxship' } } : {}),
    now: () => new Date().toISOString() });
  return { api, store, slots, prepared, route };
}

const solo = n => ({ objective: `Write result ${n}.`, scope: 'fixture workspace', definitionOfDone: `out-${n}.txt holds the result.`,
  checks: [{ id: 'result-exists', description: 'The result file exists.', command: `test -s out-${n}.txt` }],
  productEffort: 'high', resourceLimits: { maxAgents: 1 }, policy: { reliabilityTarget: 0.5 }, constraints: { maxAgents: 1 } });

function folderContract(workspace, command) {
  return { objective: 'Prove the shared readiness file.', definitionOfDone: 'The readiness file is nonempty.',
    scope: { mode: 'folder', access: 'read-write', folder: workspace, prompt: 'Work only inside the workspace.' },
    checks: [{ id: 'ready-file', description: 'The readiness file is nonempty.', command, timeoutSeconds: 30 }],
    productEffort: 'high', resourceLimits: { maxAgents: 1 }, policy: { reliabilityTarget: 0.5 }, constraints: { maxAgents: 1 } };
}

test('G5 the absence gate is feedback for Max-Ship: judged after admission, recorded on the record, never a refusal', async t => {
  const workspace = scratch('determinacy-ws');
  const shared = path.join(scratch('determinacy-shared'), 'ready.txt');
  fs.writeFileSync(shared, 'ready\n');
  // A completion check with an absolute path passes on an empty workspace too: the live hub refused these. This one
  // also takes two seconds, so judging it on the submit path (twice: empty, then omitted) costs at least four.
  const slow = `sleep 2; test -s ${shared}`;
  const max = contractsFixture(t, { facts: () => MAX_FACTS, workspace, slots: { used: 1, limit: 1 } });
  await settle();
  const began = Date.now();
  const waiting = await max.api.submit({ contract: folderContract(workspace, slow), idempotencyKey: 'max-absolute-check' }, {});
  const submitMs = Date.now() - began;
  assert.equal(waiting.disposition, 'waiting_capacity', JSON.stringify(waiting.contract?.operation || waiting));
  assert.ok(submitMs < 2000, `the Max-Ship submit did not wait for the check (${submitMs} ms)`);
  assert.equal(waiting.determinacy?.mode, 'feedback');
  assert.equal(waiting.determinacy.status, 'pending', 'judged after admission, off the submit path');
  assert.equal(waiting.contract.determinacyFeedback.status, 'pending', 'and said so on the record');
  // The judgement finishes in the background; the record takes it at its capacity retry.
  await pause(6500);
  max.slots.used = 0;
  assert.deepEqual((await max.api.admitWaiting()).admitted, [waiting.contract.contractId]);
  const record = await max.api.lookup({ contractId: waiting.contract.contractId });
  assert.equal(record.determinacyFeedback.status, 'weak-checks', JSON.stringify(record.determinacyFeedback));
  assert.deepEqual(record.determinacyFeedback.checks.map(row => row.id), ['ready-file']);
  assert.ok(record.determinacy.checks.some(row => row.id === 'ready-file' && row.status === 'failed'), 'the gate result stays visible');
  assert.deepEqual(max.prepared, [waiting.contract.contractId], 'the worker was prepared');
  // A judgement already made for the same digest is returned with the submit itself.
  const again = contractsFixture(t, { facts: () => MAX_FACTS, workspace });
  const fast = `test -s ${shared}`;
  const first = await again.api.submit({ contract: folderContract(workspace, fast), idempotencyKey: 'max-fast-1' }, {});
  assert.equal(first.disposition, 'submitted');
  for (let i = 0; i < 100; i += 1) {
    const view = await again.api.submit({ contract: { ...folderContract(workspace, fast), objective: 'Prove the shared readiness file.' },
      idempotencyKey: `max-fast-probe-${i}` }, {});
    if (view.determinacy?.status !== 'pending') { assert.equal(view.determinacy.status, 'weak-checks'); break; }
    assert.ok(i < 99, 'the judgement finished');
    await pause(100);
  }
  for (const [label, facts, key] of [['Standard', STANDARD_FACTS, 'standard'], ['Efficient-Fast', FAST_FACTS, 'fast'],
    ['a stamped request with no fleetLevel', TESI_FACTS, 'no-level']]) {
    const other = contractsFixture(t, { facts: () => facts, workspace });
    await assert.rejects(other.api.submit({ contract: folderContract(workspace, fast), idempotencyKey: `other-${key}` }, {}),
      { code: 'FLEET_V5_DETERMINACY_REFUSED' }, `${label} keeps the refusal`);
    assert.deepEqual(other.prepared, []);
  }
});

test('G5 Max-Ship judgements yield to admission: one at a time, and while work waits for a slot at most one a minute', async t => {
  const workspace = scratch('yield-ws');
  const runs = [];
  // Every check also passes on the empty and the omitted workspace (a weak check), quickly.
  const runChecks = async checks => { runs.push(Date.now()); await pause(30); return checks.map(check => ({ id: check.id, status: 'passed', exitCode: 0 })); };
  const max = contractsFixture(t, { facts: () => MAX_FACTS, workspace, slots: { used: 1, limit: 1 }, runChecks });
  await settle();
  const ids = [];
  for (let i = 0; i < 3; i += 1) {
    const waiting = await max.api.submit({ contract: folderContract(workspace, `test -s ready-${i}.txt`), idempotencyKey: `yield-${i}` }, {});
    assert.equal(waiting.disposition, 'waiting_capacity');
    assert.equal(waiting.determinacy.status, 'pending');
    ids.push(waiting.contract.contractId);
  }
  await pause(1500);
  assert.equal(runs.length, 2, 'while Max-Ship work waits for a slot: one judgement (its empty and omitted runs), not three');
  max.slots.limit = 8;
  assert.equal((await max.api.admitWaiting()).admitted.length, 3, 'admission never waited for a judgement');
  await pause(2000);
  assert.equal(runs.length, 6, 'with nothing waiting, the rest are judged at once');
  const judged = await max.api.lookup({ contractId: ids[0] });
  assert.equal(judged.determinacyFeedback.status, 'weak-checks', 'the judgement made while it waited went onto its record at admission');
});

test('G5 a job with no request facts follows the hub mode the hosting application saved', async t => {
  const workspace = scratch('determinacy-hub-ws');
  const shared = path.join(scratch('determinacy-hub-shared'), 'ready.txt');
  fs.writeFileSync(shared, 'ready\n');
  for (const [mode, expected] of [['max', 'submitted'], ['normal', 'refused'], [null, 'refused']]) {
    const stateRoot = scratch(`state-${mode}`);
    if (mode) {
      fs.mkdirSync(`${stateRoot}.budget`, { recursive: true });
      fs.writeFileSync(path.join(`${stateRoot}.budget`, 'hub-budget-policy.json'), JSON.stringify({ mode, customLimit: null, maxAgents: null }));
    }
    const f = contractsFixture(t, { workspace, stateRoot });
    const outcome = await f.api.submit({ contract: folderContract(workspace, `test -s ${shared}`), idempotencyKey: `hub-${mode}` }, {})
      .then(result => result.disposition, error => (error.code === 'FLEET_V5_DETERMINACY_REFUSED' ? 'refused' : error.code));
    assert.equal(outcome, expected, `hub mode ${mode}`);
  }
});

// The live sequence: the worker reports completion while its turn still runs, so the queue is retried while the
// computer is still full; the slot is given back only when the turn ends a moment later.
test('G10 a queued Max-Ship contract starts on the slot release itself; other modes keep the quiet period', async t => {
  const run = async (facts, key) => {
    const state = { preview: computerFull };
    const f = contractsFixture(t, { facts: () => facts, slots: { used: 4, limit: 4 }, preview: () => state.preview });
    await settle(); // the service's own start-up retry has run
    const waiting = await f.api.submit({ contract: solo(key), idempotencyKey: `queued-${key}` }, {});
    assert.equal(waiting.disposition, 'waiting_capacity');
    f.slots.used = 3;
    assert.deepEqual((await f.api.admitWaiting()).admitted, [], 'the mid-turn retry finds the computer full');
    state.preview = { admit: true };
    const started = Date.now();
    const second = await f.api.admitWaiting();
    return { second, id: waiting.contract.contractId, ms: Date.now() - started };
  };
  const max = await run(MAX_FACTS, 1);
  assert.deepEqual(max.second.admitted, [max.id], 'Max-Ship: admitted on the release');
  assert.ok(max.ms < 5000);
  for (const [label, facts, key] of [['Standard', STANDARD_FACTS, 2], ['Efficient-Fast', FAST_FACTS, 3]]) {
    const other = await run(facts, key);
    assert.deepEqual(other.second.admitted, [], `${label}: still inside the quiet period, as before`);
  }
});

test('G10 the periodic retry is a backstop of seconds for Max-Ship; other modes keep 30 seconds', async t => {
  const max = contractsFixture(t, { facts: () => MAX_FACTS, slots: { used: 2, limit: 2 } });
  const standard = contractsFixture(t, { facts: () => STANDARD_FACTS, slots: { used: 2, limit: 2 } });
  await settle();
  const maxWaiting = await max.api.submit({ contract: solo(4), idempotencyKey: 'queued-4' }, {});
  const standardWaiting = await standard.api.submit({ contract: solo(5), idempotencyKey: 'queued-5' }, {});
  assert.equal(maxWaiting.disposition, 'waiting_capacity');
  assert.equal(standardWaiting.disposition, 'waiting_capacity');
  await settle(); // every retry already armed has run while the computer was full
  max.slots.used = 1; // room appears with no event at all (a reading changed)
  standard.slots.used = 1;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !max.prepared.length) await pause(100);
  assert.deepEqual(max.prepared, [maxWaiting.contract.contractId], 'Max-Ship: the backstop admitted it within 5 s');
  assert.deepEqual(standard.prepared, [], 'Standard: its retry is still 30 s away');
});

test('G10 a failed Max-Ship retry backs off for seconds (at most 10 s); other modes keep doubling toward an hour', async t => {
  // Date.now drives the backoff; advance it past each retry time instead of waiting minutes.
  const realNow = Date.now;
  let offset = 0;
  Date.now = () => realNow() + offset;
  t.after(() => { Date.now = realNow; });
  const delays = async (facts, key) => {
    const f = contractsFixture(t, { facts: () => facts, slots: { used: 1, limit: 1 } });
    await settle();
    const waiting = await f.api.submit({ contract: solo(key), idempotencyKey: `backoff-${key}` }, {});
    assert.equal(waiting.disposition, 'waiting_capacity');
    f.route.failing = true; // room appears, but the account route fails every retry
    f.slots.used = 0;
    const seen = [];
    for (let failures = 1; failures <= 5; failures += 1) {
      await f.api.admitWaiting();
      const failure = f.api.waitingSummary().find(row => row.contractId === waiting.contract.contractId)?.lastRetryFailure;
      assert.equal(failure?.code, 'FIXTURE_ROUTE_UNAVAILABLE');
      assert.equal(failure.failures, failures, 'one attempt per retry time');
      const delayMs = Date.parse(failure.nextRetryAt) - Date.now();
      seen.push(delayMs);
      offset += delayMs + 50;
    }
    f.route.failing = false;
    await f.api.admitWaiting();
    assert.deepEqual(f.prepared, [waiting.contract.contractId], 'admitted once the route answers again');
    return seen;
  };
  const max = await delays(MAX_FACTS, 6);
  assert.ok(max.every(ms => ms <= 10000), `Max-Ship: every retry within 10 s (${max})`);
  assert.ok(max.at(-1) >= 9000, `Max-Ship: the backoff reaches its cap and stays there (${max})`);
  const standard = await delays(STANDARD_FACTS, 7);
  assert.ok(standard[0] >= 59000, `Standard: first backoff twice its 30 s retry, as before (${standard})`);
  assert.ok(standard.at(-1) >= 959000, `Standard: still doubling toward an hour, as before (${standard})`);
});

test('G9b a queued Max-Ship contract is not stopped by an earlier job that is full only by its own stricter measure', async t => {
  let previewFor = () => null;
  const facts = { current: STANDARD_FACTS };
  const f = contractsFixture(t, { facts: () => facts.current, slots: { used: 1, limit: 1 }, capacityRetryMs: 0, preview: record => previewFor(record) });
  await settle();
  const standard = await f.api.submit({ contract: solo(6), idempotencyKey: 'standard-head' }, {});
  await pause(5);
  facts.current = MAX_FACTS;
  const max = await f.api.submit({ contract: solo(7), idempotencyKey: 'maxship-behind' }, {});
  assert.equal(standard.disposition, 'waiting_capacity');
  assert.equal(max.disposition, 'waiting_capacity');
  f.slots.used = 0;
  // The Standard head is measured with the swap hold (computer full for it); the Max-Ship job behind it is not.
  previewFor = record => (record.fleetLevel === 'max' ? { admit: true }
    : { admit: false, reason: 'computer-full', used: 3, limit: 3, capacity: { summary: 'swap', limitedBy: ['computer-swap'], used: 3, limit: 3 } });
  assert.deepEqual((await f.api.admitWaiting()).admitted, [max.contract.contractId]);
  assert.deepEqual(f.prepared, [max.contract.contractId], 'the Standard job keeps its place in the queue');
  // A Max-Ship head held for a reason of its own (its request's number) lets the Max-Ship job behind it through;
  // a full computer still stops the round.
  const g = contractsFixture(t, { facts: () => MAX_FACTS, slots: { used: 1, limit: 1 }, capacityRetryMs: 0, preview: record => previewFor(record) });
  await settle();
  const head = await g.api.submit({ contract: solo(8), idempotencyKey: 'own-head' }, {});
  await pause(5);
  const behind = await g.api.submit({ contract: solo(9), idempotencyKey: 'behind-own-head' }, {});
  g.slots.used = 0;
  previewFor = record => (record.contractId === head.contract.contractId
    ? { admit: false, reason: 'placed', used: 1, limit: 1, capacity: { summary: 'placed elsewhere', limitedBy: ['placement'], used: 1, limit: 1 } }
    : { admit: true });
  assert.deepEqual((await g.api.admitWaiting()).admitted, [behind.contract.contractId]);
  previewFor = () => computerFull;
  assert.deepEqual((await g.api.admitWaiting()).admitted, [], 'a full computer still stops it');
});

test('restart: the saved job record gives back its Max-Ship stamp to admission', async t => {
  const f = contractsFixture(t, { facts: () => MAX_FACTS });
  const submitted = await f.api.submit({ contract: solo(10), idempotencyKey: 'restart-scope' }, {});
  requestFacts.resetScopes();
  createFleetV5Contracts({ store: f.store, control: { async request() { return { revision: 1 }; } },
    capabilities: { async candidates({ contract } = {}) { return candidatesFor(contract); }, async apply() { throw new Error('unused'); } },
    listWorkers: () => [] });
  const scope = requestFacts.scopeOf(submitted.contract.contractId);
  assert.equal(scope.fleetLevel, 'max');
  assert.equal(requestFacts.isMaxShip(scope), true);
  assert.equal(requestFacts.isMaxShip({ ...scope, fleetLevel: 'normal' }), false);
  assert.equal(requestFacts.isMaxShip({ requestId: 'in_tesi', effortChoice: 'high-ultrafast' }, 'max'), false, 'a level-less stamp is not Max-Ship');
  assert.equal(requestFacts.isMaxShip({ effortChoice: 'high' }, 'max'), true, 'no request stamp: the hub mode decides');
  assert.equal(requestFacts.isMaxShip(null, null), false);
});

/* ------------------------------------------------------ slot release signal ---- */

test('G10 the host says when a finished turn gives a slot back, so the queue is retried at once', async t => {
  const released = [];
  const f = hostFixture(t, { slotBounds: { maxChildren: 2, maxDepth: 3 }, onSlotReleased: nodeId => released.push(nodeId) });
  const worker = await f.start('fc_release_1', 1);
  const node = f.document.nodes.find(row => row.nodeId === worker.nodeId);
  const session = f.sessions.at(-1);
  f.document.fleetControl = { tasks: { [node.nodeId]: { status: 'completed' } } };
  for (let i = 0; i < 50 && node.turn !== 'running'; i += 1) await pause(10);
  assert.equal(node.turn, 'running');
  session.spec.onEvent({ type: 'turn_completed', threadId: session.threadId, turnId: `turn-${node.nodeId}`, status: 'completed', text: 'done' });
  for (let i = 0; i < 100 && !released.length; i += 1) await pause(10);
  assert.deepEqual(released, [node.nodeId]);
  assert.equal(f.host.slotUse().used, 0);
});
