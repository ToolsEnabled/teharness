// Regression tests for Max-Ship admission, restart recovery, non-blocking review/amend,
// hub-mode computer-ledger admission, Twin/Standard non-escalation, and async guardian probes.
// Scratch state only, fake capabilities, zero network/provider calls.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNTIME = path.join(ROOT, 'server', 'vendor', 'fleet', 'runtime');
const SCRATCH = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'maxship-reg-')));
process.on('exit', () => fs.rmSync(SCRATCH, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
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
const requestFacts = lib('fleet-request-facts');
const { StateStore } = lib('state-store');
const { createFleetV5Contracts } = lib('fleet-v5-contracts');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const scratch = name => { const dir = path.join(SCRATCH, `${name}-${Math.random().toString(16).slice(2)}`); fs.mkdirSync(dir, { recursive: true }); return dir; };

const candidatesFor = () => ({
  candidates: lib('fleet-product-effort').LEVEL_NAMES.map(level => ({
    id: `fixture-${level}`,
    baseline: level === 'high',
    configuration: { computerId: 'local-test', provider: 'codex', model: 'fixture-model', productEffort: level, runtimeRevision: 'fixture@1', agentCount: 1 },
    supply: { currentlyEligible: true },
  })),
  observations: [],
  eligible: () => true,
  baselineCandidateId: 'fixture-high',
});

const MAX_FACTS = Object.freeze({ requestId: 'in_maxship_request', effortChoice: 'high-ultrafast', fleetLevel: 'max' });
const RUNNING = 4;
const twoMeasures = options => (options?.maxShip ? { used: RUNNING, limit: 8 } : { used: RUNNING, limit: RUNNING });

function service(t, { store, facts = () => null, capacityFn, admitFn, stateRoot = null, automaticModelSelection = false,
  capacityRetryMs = 30000, workspace = null }) {
  let controlRevision = 10;
  const prepared = [];
  const control = {
    async request(request) {
      if (request.action === 'read') return { revision: controlRevision, tasks: {}, asks: {} };
      if (request.action === 'job') { controlRevision += 1; return { revision: controlRevision, lane: { id: request.id, nodeId: request.nodeId, state: 'assigned', items: [] } }; }
      if (request.action === 'resume') { controlRevision += 1; return { revision: controlRevision, result: { action: 'resume-node', resumed: true, nodeId: request.nodeId, threadId: 'thread-' + request.nodeId } }; }
      if (request.action === 'job-add') { controlRevision += 1; return { revision: controlRevision, lane: { id: request.id, nodeId: 'node-' + request.id, state: 'assigned', items: (request.workItems || []).map((w, idx) => ({ n: idx + 2, text: w.text, requirements: w.requirements })) } }; }
      if (request.action === 'job-rule') { controlRevision += 1; return { revision: controlRevision }; }
      return { revision: controlRevision };
    },
  };
  const capabilities = {
    async authorizeWorkspace(folder) { return workspace && folder === workspace ? folder : null; },
    async candidates({ contract } = {}) { return candidatesFor(contract); },
    async apply({ configuration, contractId }) {
      const verdict = admitFn(contractId);
      if (!verdict.admit) {
        throw Object.assign(new Error('fixture: full'), {
          code: 'TREE_SLOT_LIMIT',
          details: {
            preparationAdmission: {
              schema: 'ai.toolsenabled/fleet-preparation-admission/v1',
              source: 'native-add-worker', contractId, parentNodeId: null, prepared: false,
              nodeId: null, jobCreated: false, reason: 'width', used: 4, limit: 4, retryable: true,
              capacity: { summary: 'fixture full', limitedBy: ['computer-memory'], used: 4, limit: 4 },
            },
          },
        });
      }
      prepared.push({ contractId, at: Date.now() });
      return { eligible: true, configuration, nodeId: 'node-' + contractId, prepared: true };
    },
  };
  const api = createFleetV5Contracts({
    store, control, capabilities, listWorkers: () => [],
    requestFacts: caller => facts(caller),
    capacity: async options => capacityFn(options || null),
    capacityRetryMs, automaticModelSelection,
    determinacy: { tmpdir: scratch('mutants') },
    ...(stateRoot ? { identity: { generation: 6, stateRoot, actor: 'local', treeKey: 'reg' } } : {}),
    now: () => new Date().toISOString(),
  });
  return { api, prepared };
}

const solo = n => ({
  objective: `Write result ${n}.`, scope: 'fixture workspace', definitionOfDone: `out-${n}.txt holds the result.`,
  checks: [{ id: 'result-exists', description: 'The result file exists.', command: `test -s out-${n}.txt` }],
  productEffort: 'high', resourceLimits: { maxAgents: 1 }, policy: { reliabilityTarget: 0.5 }, constraints: { maxAgents: 1 },
});

test('restart: queued Max-Ship contracts resume on Max-Ship headroom even when Standard is full', async t => {
  const store = new StateStore({ file: ':memory:' });
  t.after(() => { store.close(); requestFacts.resetScopes(); });
  const a = service(t, { store, facts: () => MAX_FACTS, capacityFn: () => ({ used: RUNNING, limit: RUNNING }), admitFn: () => ({ admit: false }) });
  await pause(150);
  const ids = [];
  for (let n = 1; n <= 3; n += 1) {
    const r = await a.api.submit({ contract: solo(n), idempotencyKey: `restart-${n}` }, {});
    assert.equal(r.disposition, 'waiting_capacity');
    ids.push(r.contract.contractId);
  }
  requestFacts.resetScopes();
  let admittedB = 0;
  const b = service(t, { store, capacityFn: twoMeasures, admitFn: () => (admittedB < 4 ? (admittedB += 1, { admit: true }) : { admit: false }) });
  for (let i = 0; i < 70 && b.prepared.length < 3; i += 1) await pause(100);
  const fresh = await b.api.submit({ contract: solo(9), idempotencyKey: 'restart-new' }, {});
  assert.equal(fresh.disposition, 'submitted');
  assert.deepEqual(b.prepared.slice(0, 3).map(p => p.contractId).sort(), [...ids].sort());
});

test('hub-mode Max-Ship job with productEffort drains on Max-Ship measure (both automatic=false and automatic=true)', async t => {
  for (const automatic of [false, true]) {
    const store = new StateStore({ file: ':memory:' });
    t.after(() => { store.close(); requestFacts.resetScopes(); });
    const stateRoot = scratch(`hub-max-${automatic}`);
    fs.mkdirSync(`${stateRoot}.budget`, { recursive: true });
    fs.writeFileSync(path.join(`${stateRoot}.budget`, 'hub-budget-policy.json'), JSON.stringify({ mode: 'max', customLimit: null, maxAgents: null }));
    const gate = { open: false };
    const f = service(t, { store, stateRoot, automaticModelSelection: automatic, capacityFn: twoMeasures, admitFn: () => ({ admit: gate.open }) });
    await pause(150);
    const r = await f.api.submit({ contract: solo(20), idempotencyKey: `hub-only-${automatic}` }, {});
    assert.equal(r.disposition, 'waiting_capacity');
    gate.open = true;
    for (let i = 0; i < 70 && !f.prepared.length; i += 1) await pause(100);
    assert.equal(f.prepared.length, 1, `hub-mode Max-Ship job started (automatic=${automatic})`);
  }
});

test('Twin, Off, Native, Normal and Extra are never Max-Ship; unlimited alias reads as Max-Ship', () => {
  for (const level of ['twin', 'off', 'native', 'normal', 'extra']) {
    assert.equal(requestFacts.isMaxShip({ requestId: 'in_x', effortChoice: 'high-normal', fleetLevel: level }, 'max'), false, `stamp ${level}`);
    assert.equal(requestFacts.isMaxShip(null, level), false, `hub ${level}`);
  }
  assert.equal(requestFacts.isMaxShip(null, 'unlimited'), true);
});

test('Max-Ship review() and amend() stay non-blocking without running the absence gate synchronously', async t => {
  const store = new StateStore({ file: ':memory:' });
  t.after(() => { store.close(); requestFacts.resetScopes(); });
  const workspace = scratch('review-ws');
  const shared = path.join(scratch('review-shared'), 'ready.txt');
  fs.writeFileSync(shared, 'ready\n');
  const stateRoot = scratch('review-hub');
  fs.mkdirSync(`${stateRoot}.budget`, { recursive: true });
  fs.writeFileSync(path.join(`${stateRoot}.budget`, 'hub-budget-policy.json'), JSON.stringify({ mode: 'max', customLimit: null, maxAgents: null }));
  const f = service(t, { store, stateRoot, workspace, facts: () => MAX_FACTS, capacityFn: () => ({ used: 0, limit: 8 }), admitFn: () => ({ admit: true }) });
  await pause(150);
  const contract = {
    objective: 'Prove the shared readiness file.', definitionOfDone: 'The readiness file is nonempty.',
    scope: { mode: 'folder', access: 'read-write', folder: workspace, prompt: 'Work only inside the workspace.' },
    checks: [{ id: 'ready-file', description: 'The readiness file is nonempty.', command: `sleep 2; test -s ${shared}`, timeoutSeconds: 30 }],
    resourceLimits: { maxAgents: 1 }, policy: { reliabilityTarget: 0.5 }, constraints: { maxAgents: 1 },
  };
  const r0 = Date.now();
  const view = await f.api.review({ contract });
  const reviewMs = Date.now() - r0;
  assert.ok(reviewMs < 2000, `Max-Ship review returned non-blocking (${reviewMs} ms)`);
  assert.equal(view.determinacy?.mode, 'feedback');
  assert.equal(view.determinacy?.status, 'pending');

  const s0 = Date.now();
  const sub = await f.api.submit({ contract, idempotencyKey: 'review-then-submit' }, {});
  const submitMs = Date.now() - s0;
  assert.equal(sub.disposition, 'submitted');
  assert.ok(submitMs < 2000, `Max-Ship submit returned non-blocking (${submitMs} ms)`);

  const a0 = Date.now();
  const amended = await f.api.amend({
    contractId: sub.contract.contractId,
    expectedRevision: sub.contract.revision,
    patch: { checks: [{ id: 'ready-file-2', description: 'Second slow check.', command: `sleep 2; test -s ${shared}`, timeoutSeconds: 30 }] },
  });
  const amendMs = Date.now() - a0;
  assert.equal(amended.disposition, 'amended');
  assert.ok(amendMs < 2000, `Max-Ship amend returned non-blocking (${amendMs} ms)`);
  assert.equal(amended.determinacy?.mode, 'feedback');
  assert.equal(amended.determinacy?.status, 'pending');
});

test('Twin and Normal stamped lead requests stay non-Max-Ship even when hub mode is max', async t => {
  const workspace = scratch('twin-ws');
  const shared = path.join(scratch('twin-shared'), 'ready.txt');
  fs.writeFileSync(shared, 'ready\n');
  const outcomes = {};
  for (const level of ['twin', 'normal']) {
    const store = new StateStore({ file: ':memory:' });
    t.after(() => { store.close(); requestFacts.resetScopes(); });
    const stateRoot = scratch(`twin-hub-${level}`);
    fs.mkdirSync(`${stateRoot}.budget`, { recursive: true });
    fs.writeFileSync(path.join(`${stateRoot}.budget`, 'hub-budget-policy.json'), JSON.stringify({ mode: 'max', customLimit: null, maxAgents: null }));
    const facts = Object.freeze({ requestId: `in_${level}_request`, effortChoice: 'high-normal', fleetLevel: level });
    const f = service(t, { store, stateRoot, workspace, facts: () => facts, capacityFn: () => ({ used: 0, limit: 8 }), admitFn: () => ({ admit: true }) });
    await pause(150);
    const contract = {
      objective: 'Prove the shared readiness file.', definitionOfDone: 'The readiness file is nonempty.',
      scope: { mode: 'folder', access: 'read-write', folder: workspace, prompt: 'Work only inside the workspace.' },
      checks: [{ id: 'ready-file', description: 'The readiness file is nonempty.', command: `test -s ${shared}`, timeoutSeconds: 30 }],
      resourceLimits: { maxAgents: 1 }, policy: { reliabilityTarget: 0.5 }, constraints: { maxAgents: 1 },
    };
    const rev = await f.api.review({ contract });
    assert.equal(rev.determinacy?.checks?.[0]?.status, 'failed', `${level} draft review still runs absence gate`);
    outcomes[level] = await f.api.submit({ contract, idempotencyKey: `twin-${level}` }, {})
      .then(r => r.disposition, e => e.code);
  }
  assert.deepEqual(outcomes, { twin: 'FLEET_V5_DETERMINACY_REFUSED', normal: 'FLEET_V5_DETERMINACY_REFUSED' });
});

test('hub-mode level Max-Ship jobs participate in computer-ledger admission (recent safety charge)', async t => {
  const { createOpenShellAgentHost } = lib('openshell-agent-host');
  const { createHubBudget } = lib('fleet-hub-budget');
  const ws = scratch('ledger-ws');
  const stateRoot = scratch('ledger-hub');
  const budget = createHubBudget(`${stateRoot}.budget`);
  budget.configure({ mode: 'max', maxAgents: null });
  const GiB = 1024 ** 3, MiB = 1024 ** 2;
  const host = createOpenShellAgentHost({
    mode: 'host',
    rootSessionId: 'root-session-reg',
    workspaceRoot: ws,
    hubBudget: budget,
    watchIntervalMs: 0,
    env: { ...process.env, TOOLSENABLED_RUNTIME_MODE: 'host', TOOLSENABLED_HOST_WORKERS: '1', TOOLSENABLED_COMPUTER_LEDGER_DIR: scratch('cledger') },
    root: { nodeId: 'root', state: 'running', turn: 'idle' },
    document: { nodes: [], fleetControl: { tasks: {} } },
    history: { append() {} },
    persist() {},
    nodeFolder: id => scratch(`nf-${id}`),
    launcher: { async start() { throw new Error('unused'); } },
    readComputerHeadroom: () => ({
      memoryAvailableBytes: 2048 * MiB + 4 * 384 * MiB + 64 * MiB,
      cpus: 8, busyProcessors: 1, busyProcessorsWithoutWait: 1, load1: 1,
      diskFreeBytes: 100 * GiB, swapTotalBytes: 0, swapFreeBytes: 0, swapUsedPercent: 0, memoryPressureAvg10: 0,
    }),
  });
  t.after(() => host.closeAll());
  // No request scope (hub-mode level Max-Ship): previewAdmission must return a computer-ledger decision, not null.
  const decision = host.previewAdmission('fc_hub_mode_level_job');
  assert.ok(decision && decision.admit === true, `expected computer-ledger decision for hub-mode Max-Ship, got ${JSON.stringify(decision)}`);
  assert.equal(decision.limit, 4);
});

test('requireHostWorkerNativeAsync runs per-launch probe asynchronously and fails closed on probe failure', async () => {
  const { requireHostWorkerNativeAsync } = lib('host-worker-prerequisite');
  let calls = 0;
  const ok = await requireHostWorkerNativeAsync({
    execFileImpl: (_cmd, _args, _opts, cb) => {
      calls += 1;
      setImmediate(() => cb(null, process.platform === 'win32'
        ? '{"available":true,"backend":"windows-job-object-v1"}\n'
        : '{"available":true,"backend":"linux-subreaper-pidfd-v2"}\n'));
    },
  });
  assert.equal(calls, 1);
  assert.ok(typeof ok.backend === 'string' && ok.backend.length > 0);
  await assert.rejects(
    requireHostWorkerNativeAsync({
      execFileImpl: (_cmd, _args, _opts, cb) => setImmediate(() => cb(null, '{"available":false}\n')),
    }),
    err => err && (err.code === 'LINUX_PROCESS_NATIVE_UNAVAILABLE' || err.code === 'WINDOWS_PROCESS_NATIVE_UNAVAILABLE') && err.retryable === false,
  );
});
