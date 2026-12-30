import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { createWorkerRestartVerifier, isWorkerAliveState } from '../server/lib/worker-restart-verifier.mjs';
import { healthyResources } from './fixture-resources.mjs';

const PAIR_ID = 'pair-33333333333333333333333333333333';
const REMOTE_FOLDER = 'C:\\Work\\ProjectA';

function makeCleanupBag(t) {
  const steps = [];
  t.after(async () => {
    for (const fn of [...steps].reverse()) {
      try { await fn(); } catch {}
    }
  });
  return {
    add(fn) { steps.push(fn); },
    tempDir(prefix) {
      const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
      steps.push(() => fs.rmSync(dir, { recursive: true, force: true }));
      return dir;
    },
  };
}

async function until(probe, { timeoutMs = 20000, intervalMs = 50, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}

async function diagnoseWhenReady(url) {
  return until(async () => {
    const res = await apiJson(url, '/api/doctor/diagnose', {}, null);
    if (res.status === 409) return null;
    assert.equal(res.status, 200, `/api/doctor/diagnose -> ${res.status}: ${JSON.stringify(res.data).slice(0, 400)}`);
    return res.data;
  }, { timeoutMs: 25000, intervalMs: 120, label: 'POST /api/doctor/diagnose (waiting for watchdog if busy)' });
}

async function apiJson(url, endpoint, body = undefined, expectedStatus = 200) {
  const res = await fetch(url + endpoint, body === undefined ? {} : {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (expectedStatus !== null) {
    assert.equal(res.status, expectedStatus, `${endpoint} -> ${res.status}: ${JSON.stringify(data).slice(0, 400)}`);
  }
  return { status: res.status, data };
}

function makeWaitingFleetContract(workDir, label = 'recover') {
  return {
    objective: `Create ${label}.txt in the workspace folder.`,
    productEffort: 'auto',
    scope: { mode: 'folder', access: 'read-write', folder: workDir, prompt: 'Only touch the scope folder.' },
    catalog: [{
      id: `task-${label}`,
      version: '1',
      kind: 'atom',
      role: 'task',
      text: `Create ${label}.txt containing ok.`,
      semantics: {
        kind: 'task',
        completion: { done: `${label}.txt exists`, checks: [{ id: 'exists', description: 'file exists', command: `test -f ${label}.txt` }] },
        intention: [],
      },
    }],
    compose: [{ use: `task-${label}` }],
  };
}

function plantFullFleetBudget(stateDir) {
  const budgetDir = path.join(stateDir, 'fleet.budget');
  fs.mkdirSync(budgetDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(budgetDir, 'hub-budget-policy.json'), JSON.stringify({ mode: 'auto', maxAgents: 1 }), { mode: 0o600 });
  fs.writeFileSync(path.join(budgetDir, 'hub-budget-claims.json'), JSON.stringify([{ key: 'test-planted-claim', count: 1 }]), { mode: 0o600 });
}

function makeFakeClaudeSpawn(turns, { finish = false } = {}) {
  return (command, args) => {
    assert.equal(command, 'claude');
    const proc = new EventEmitter();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.stdin = new PassThrough();
    proc.exitCode = null;
    proc.signalCode = null;
    proc.kill = () => {
      if (proc.exitCode !== null) return true;
      proc.killed = true;
      proc.exitCode = 0;
      queueMicrotask(() => proc.emit('close', 0, null));
      return true;
    };
    proc.stdin.on('data', (data) => {
      const text = JSON.parse(String(data)).message.content[0].text;
      turns.push({ text, args });
      const frames = [
        { type: 'system', subtype: 'init', session_id: 'sess-local-recover' },
        { type: 'assistant', message: { content: [{ type: 'text', text: 'working on recovery fixture' }] } },
        ...(finish ? [{ type: 'result', is_error: false, result: 'local worker finished ok' }] : []),
      ];
      for (const frame of frames) proc.stdout.write(JSON.stringify(frame) + '\n');
      if (finish) {
        proc.exitCode = 0;
        queueMicrotask(() => proc.emit('close', 0, null));
      }
    });
    return proc;
  };
}

function makeMockConnectBroker(control) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch {}
      if (control.delayMs) await sleep(control.delayMs);
      res.setHeader('content-type', 'application/json');
      if (body.op === 'probe') {
        res.end(JSON.stringify({
          ok: true,
          value: {
            platform: 'win32',
            arch: 'x64',
            cliCapabilities: { claude: true, codex: true },
            resources: { totalMemBytes: 32e9, availMemBytes: 24e9, cpuCount: 16, cpuBusyPercent: 3.0, load1m: 0.2, freeDiskBytes: 200e9 },
          },
        }));
        return;
      }
      res.end(JSON.stringify({
        ok: true,
        value: {
          computers: [{
            pairId: PAIR_ID,
            computerId: 'device-win-worker',
            name: 'WORK-WIN',
            platform: 'win32',
            state: 'connected',
            allowWorkers: true,
            workAllowed: true,
            folder: REMOTE_FOLDER,
            clis: ['claude', 'codex'],
          }],
        },
      }));
    });
  });
  return server;
}

function makeMockDirectConnectTransport() {
  const contracts = new Map();
  const submits = [];
  const cancels = [];
  let seq = 0;
  return {
    contracts,
    submits,
    cancels,
    completeContract(contractId, summaryText) {
      const c = contracts.get(contractId);
      if (!c) throw new Error(`Unknown contract ${contractId}`);
      c.status = 'completed';
      c.revision += 1;
      c.summary = summaryText;
    },
    async call(pairId, method, args = {}) {
      if (method === 'submit') {
        const id = `ctr_connect_${++seq}`;
        const rec = {
          contractId: id,
          idempotencyKey: args.idempotencyKey || '',
          pairId,
          status: 'in_progress',
          revision: 1,
          summary: '',
        };
        contracts.set(id, rec);
        submits.push({ pairId, contractId: id, objective: args.contract?.objective || '' });
        return { contractId: id, status: rec.status, revision: rec.revision };
      }
      if (method === 'inspect') {
        const rec = (args.contractId && contracts.get(args.contractId))
          || [...contracts.values()].find((c) => args.idempotencyKey && c.idempotencyKey === args.idempotencyKey);
        if (!rec) return { ok: false, error: 'not_found' };
        if (rec.status === 'completed') {
          return {
            contractId: rec.contractId,
            status: 'completed',
            revision: rec.revision,
            checkedOutcome: { status: 'verified', summary: rec.summary },
            reportedOutcome: { items: [{ text: rec.summary }] },
          };
        }
        return { contractId: rec.contractId, status: rec.status, revision: rec.revision };
      }
      if (method === 'cancel') {
        cancels.push({ pairId, contractId: args.contractId, reason: args.reason });
        const rec = contracts.get(args.contractId);
        if (rec) rec.status = 'cancelled';
        return { ok: true, status: 'cancelled' };
      }
      throw new Error(`Unexpected direct transport method: ${method}`);
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Pure unit tests for isWorkerAliveState & createWorkerRestartVerifier
// ---------------------------------------------------------------------------
test('worker-restart-verifier classifies live handles, follows continuations, retries pending, and alerts on unrecovered', async () => {
  const localAlive = isWorkerAliveState(
    { id: 'w1', status: 'running', placement: 'local' },
    { activeLocalWorker: { active: true, pid: 43210, cancelled: false } },
  );
  assert.equal(localAlive.alive, true);
  assert.equal(localAlive.phase, 'live-local');
  assert.equal(localAlive.pid, 43210);

  const missingHandle = isWorkerAliveState(
    { id: 'w2', status: 'running', placement: 'local' },
    { activeLocalWorker: { active: false, pid: null, cancelled: false } },
  );
  assert.equal(missingHandle.alive, false);
  assert.equal(missingHandle.phase, 'unrecovered');

  const connectAlive = isWorkerAliveState(
    { id: 'w3', status: 'running', placement: 'connect', contractId: 'ctr_live_1' },
    { activeConnectWorker: { cancelled: false, contractId: 'ctr_live_1' } },
  );
  assert.equal(connectAlive.alive, true);
  assert.equal(connectAlive.phase, 'live-connect');
  assert.equal(connectAlive.contractId, 'ctr_live_1');

  const state = {
    leads: [{
      id: 'lead-1',
      workers: [
        { id: 'w_old', name: 'worker-old', status: 'interrupted', placement: 'local' },
        { id: 'w_new', name: 'worker-new', status: 'running', placement: 'local', resumedFromWorkerId: 'w_old' },
        { id: 'w_retry', name: 'worker-retry', status: 'interrupted', placement: 'local', restartDispatch: { pending: true } },
        { id: 'w_dead', name: 'worker-dead', status: 'failed', placement: 'local', error: 'missing_cli_binary', recoveryTerminal: true },
      ],
    }],
  };
  let retryCalls = 0;
  const activeMap = new Map([['w_new', { active: true, pid: 7001, cancelled: false }]]);
  const alerts = [];

  const verifier = createWorkerRestartVerifier({
    getState: () => state,
    inspectLocalWorker: (id) => activeMap.get(id) || { active: false, pid: null, cancelled: false },
    retryWorker: async (_lead, worker) => {
      retryCalls += 1;
      if (worker.id === 'w_retry' && retryCalls >= 2) {
        worker.status = 'running';
        worker.restartDispatch.pending = false;
        activeMap.set('w_retry', { active: true, pid: 7002, cancelled: false });
      }
    },
    onAlert: (rep) => alerts.push(rep),
    verifyIntervalMs: 20,
    maxVerifyAttempts: 4,
  });

  const report = await verifier.verifyAfterRestart({
    trigger: 'unit-test',
    workerIds: ['w_old', 'w_retry', 'w_dead'],
    includeFleet: false,
  });

  assert.equal(report.status, 'degraded');
  assert.ok(retryCalls >= 2, `expected bounded retries, got ${retryCalls}`);
  assert.deepEqual(
    report.verifiedWorkers.map((w) => w.workerId).sort(),
    ['w_new', 'w_retry'],
    'old operator worker followed to w_new AND retried worker verified live',
  );
  assert.equal(report.unrecoveredWorkers.length, 1);
  assert.equal(report.unrecoveredWorkers[0].workerId, 'w_dead');
  assert.equal(alerts.length, 1, 'onAlert emitted for unrecovered worker');
});

// ---------------------------------------------------------------------------
// 2. TEHarness hub restart keeps independent Fleet hub + waiting contract alive & verified
// ---------------------------------------------------------------------------
test('TEHarness hub restart keeps independent Fleet hub + queued contract untouched and Doctor verifies recovery', { timeout: 180000 }, async (t) => {
  const bag = makeCleanupBag(t);
  const stateDir = bag.tempDir('th-doc-fleet-keep-');
  const workDir = bag.tempDir('th-doc-fleet-work-');
  const fleetEnv = {
    ...process.env,
    TEHARNESS_FLEET_HUB_SYSTEMD: '0',
    TOOLSENABLED_OPENSHELL_MODELS: 'teharness-test/no-such-model',
  };

  let hub1 = null;
  let hub2 = null;
  bag.add(async () => {
    try { await hub2?.fleetHubBridge?.stopHub(); } catch {}
    try { await hub1?.fleetHubBridge?.stopHub(); } catch {}
    try { await hub2?.close(); } catch {}
    try { await hub1?.close(); } catch {}
  });

  hub1 = createHarnessServer({
    stateDir,
    port: 0,
    execMode: 'preview',
    readResources: healthyResources,
    localLlmUrl: 'http://127.0.0.1:1',
    enableFleetHub: true,
    fleetHubLifecycle: 'independent',
    fleetHubEnv: fleetEnv,
    workerVerifyIntervalMs: 80,
    workerVerifyMaxAttempts: 4,
  });
  await hub1.listen();
  // Plant full budget AFTER hub1.listen() so Fleet deterministically queues waiting_capacity without spawning a CLI.
  plantFullFleetBudget(stateDir);
  assert.equal(await hub1.fleetHubBridge.ensureStarted(), true);
  const pidBefore = hub1.fleetHubBridge.getQuickSummary().hubPid;
  assert.ok(Number.isSafeInteger(pidBefore) && pidBefore > 0, 'independent Fleet hub started');

  const sub = await hub1.fleetHubBridge.submitContract({
    idempotencyKey: 'doc-keep-fleet-1',
    contract: makeWaitingFleetContract(workDir, 'keep'),
    timeoutSec: 120,
    allowOpenPoints: true,
  });
  const cObj = sub.data?.contract || sub.data;
  assert.ok(cObj?.contractId, `contract submitted: ${JSON.stringify(sub.data)}`);
  assert.equal(cObj.status, 'waiting_capacity', JSON.stringify(sub.data));

  await hub1.close();
  hub1 = null;

  hub2 = createHarnessServer({
    stateDir,
    port: 0,
    execMode: 'preview',
    readResources: healthyResources,
    localLlmUrl: 'http://127.0.0.1:1',
    enableFleetHub: true,
    fleetHubLifecycle: 'independent',
    fleetHubEnv: fleetEnv,
    workerVerifyIntervalMs: 80,
    workerVerifyMaxAttempts: 4,
  });
  const { url: url2 } = await hub2.listen();

  const { data: verifyRes } = await apiJson(url2, '/api/doctor/verify-workers', { trigger: 'test-post-hub-restart' });
  assert.equal(verifyRes.ok, true, JSON.stringify(verifyRes.report));
  assert.equal(verifyRes.report.status, 'verified');
  assert.equal(verifyRes.report.fleet?.ok, true);
  assert.equal(verifyRes.report.fleet?.hubPid, pidBefore, 'Fleet hub kept exact same PID (0 kills across TEHarness restart)');
  assert.ok(
    verifyRes.report.fleet.waitingContracts.some((c) => c.contractId === cObj.contractId),
    `queued contract verified on surviving Fleet hub: ${JSON.stringify(verifyRes.report.fleet)}`,
  );

  const { data: docRes } = await apiJson(url2, '/api/doctor');
  assert.equal(docRes.doctor.workerRecovery?.status, 'verified');
  assert.equal(docRes.doctor.activeAlerts.some((a) => a.startsWith('FLEET_') || a.startsWith('WORKER_RESTART_')), false);
});

// ---------------------------------------------------------------------------
// 3. Local worker restarts across TEHarness hub restart and is actively verified
// ---------------------------------------------------------------------------
test('local worker interrupted by hub restart automatically restarts and is actively verified by Doctor', { timeout: 60000 }, async (t) => {
  const bag = makeCleanupBag(t);
  const stateDir = bag.tempDir('th-doc-local-restart-');
  const workDir = bag.tempDir('th-doc-local-work-');
  const turns1 = [];
  const turns2 = [];
  let hub1 = null;
  let hub2 = null;
  bag.add(async () => {
    try { await hub2?.close(); } catch {}
    try { await hub1?.close(); } catch {}
  });

  hub1 = createHarnessServer({
    stateDir,
    port: 0,
    execMode: 'live-cli',
    enableFleetHub: false,
    readResources: healthyResources,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: (bin) => ({ installed: bin === 'claude' }),
    spawnImpl: makeFakeClaudeSpawn(turns1, { finish: false }),
    workerVerifyIntervalMs: 80,
    workerVerifyMaxAttempts: 5,
  });
  const { url: url1 } = await hub1.listen();
  const { data: created } = await apiJson(url1, '/api/leads', { provider: 'claude', name: 'RestartLead', workspace: workDir }, 201);
  const leadId = created.lead.id;
  const { data: dispatched } = await apiJson(url1, `/api/leads/${leadId}/workers`, {
    provider: 'claude',
    mode: 'READ',
    folder: workDir,
    objective: 'Inspect restart verification fixture',
  }, 201);
  const origWorkerId = dispatched.worker.id;
  await until(() => turns1.length >= 1, { label: 'hub1 local worker launch' });

  await hub1.close();
  hub1 = null;

  hub2 = createHarnessServer({
    stateDir,
    port: 0,
    execMode: 'live-cli',
    enableFleetHub: false,
    readResources: healthyResources,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: (bin) => ({ installed: bin === 'claude' }),
    spawnImpl: makeFakeClaudeSpawn(turns2, { finish: false }),
    workerVerifyIntervalMs: 80,
    workerVerifyMaxAttempts: 5,
  });
  const { url: url2 } = await hub2.listen();

  await until(() => turns2.length >= 1, { label: 'hub2 restarted local worker spawn' });
  const docSnap = await until(async () => {
    const { data } = await apiJson(url2, '/api/doctor');
    return data.doctor.workerRecovery?.status === 'verified' && data.doctor.workerRecovery.verifiedWorkers.length >= 1
      ? data.doctor
      : null;
  }, { label: 'active post-restart worker verification' });

  assert.equal(docSnap.workerRecovery.status, 'verified');
  assert.equal(docSnap.workerRecovery.unrecoveredWorkers.length, 0);
  const verified = docSnap.workerRecovery.verifiedWorkers.find((w) => w.phase === 'live-local');
  assert.ok(verified, `restarted worker actively verified live-local: ${JSON.stringify(docSnap.workerRecovery)}`);
  assert.notEqual(verified.workerId, origWorkerId, 'operator worker continued cleanly with new worker row');

  const { data: manualVerify } = await apiJson(url2, '/api/doctor/verify-workers', { trigger: 'manual-check', includeFleet: false });
  assert.equal(manualVerify.ok, true);
  assert.equal(manualVerify.report.status, 'verified');
});

// ---------------------------------------------------------------------------
// 4. Delegated Connect workers reattach to live contracts AND harvest completed contracts across hub restart
// ---------------------------------------------------------------------------
test('Connect workers reattach live remote contracts and harvest finished contracts across TEHarness hub restart', { timeout: 60000 }, async (t) => {
  const bag = makeCleanupBag(t);
  const stateDir = bag.tempDir('th-doc-connect-restart-');
  const localWorkDir = bag.tempDir('th-doc-connect-local-');
  const control = { delayMs: 0 };
  const broker = makeMockConnectBroker(control);
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  bag.add(() => new Promise((resolve) => {
    broker.closeAllConnections?.();
    broker.close(() => resolve());
  }));
  const brokerUrl = `http://127.0.0.1:${broker.address().port}`;
  const tokenFile = path.join(stateDir, 'broker-token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'test-connect-token' }), { mode: 0o600 });
  const connectConfig = { brokerUrl, tokenFile, localName: 'test-host' };
  const transport = makeMockDirectConnectTransport();

  let hub1 = null;
  let hub2 = null;
  bag.add(async () => {
    try { await hub2?.close(); } catch {}
    try { await hub1?.close(); } catch {}
  });

  hub1 = createHarnessServer({
    stateDir,
    port: 0,
    execMode: 'live-cli',
    enableFleetHub: false,
    readResources: healthyResources,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: () => ({ installed: false }),
    connectConfig,
    directConnectWorkTransport: transport,
    workerVerifyIntervalMs: 80,
    workerVerifyMaxAttempts: 6,
  });
  const { url: url1 } = await hub1.listen();

  await apiJson(url1, '/api/computers');
  const { data: state1 } = await apiJson(url1, '/api/state');
  const wsId = state1.workspaces[0].id;
  await fetch(`${url1}/api/workspaces/${wsId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      computers: [
        { computerId: 'local', folder: localWorkDir, allowWorkers: true },
        { computerId: PAIR_ID, folder: REMOTE_FOLDER, allowWorkers: true },
      ],
    }),
  });
  const { data: leadRes } = await apiJson(url1, '/api/leads', {
    provider: 'claude',
    name: 'ConnectLead',
    workspaceId: wsId,
    workspace: localWorkDir,
    parallelism: 'normal',
  }, 201);
  const leadId = leadRes.lead.id;

  const { data: wLiveRes } = await apiJson(url1, `/api/leads/${leadId}/workers`, {
    computerId: PAIR_ID,
    folder: REMOTE_FOLDER,
    provider: 'claude',
    mode: 'READ',
    objective: 'ALIVE-REATTACH remote task',
  }, 201);
  const { data: wHarvestRes } = await apiJson(url1, `/api/leads/${leadId}/workers`, {
    computerId: PAIR_ID,
    folder: REMOTE_FOLDER,
    provider: 'claude',
    mode: 'READ',
    objective: 'HARVEST-ON-RESTART remote task',
  }, 201);

  await until(() => transport.submits.length === 2, { label: 'two Connect submits accepted' });
  const liveSubmit = transport.submits.find((s) => s.objective.includes('ALIVE-REATTACH'));
  const harvestSubmit = transport.submits.find((s) => s.objective.includes('HARVEST-ON-RESTART'));
  assert.ok(liveSubmit && harvestSubmit);

  await until(async () => {
    const { data } = await apiJson(url1, '/api/state');
    const lead = data.leads.find((l) => l.id === leadId);
    const a = lead.workers.find((w) => w.id === wLiveRes.worker.id);
    const b = lead.workers.find((w) => w.id === wHarvestRes.worker.id);
    return a?.contractId === liveSubmit.contractId && b?.contractId === harvestSubmit.contractId;
  }, { label: 'contractIds persisted on both workers' });

  await hub1.close();
  hub1 = null;
  assert.equal(transport.cancels.length, 0, 'hub shutdown detaches Connect workers without cancelling remote contracts');

  transport.completeContract(harvestSubmit.contractId, 'harvested-while-hub-restarting');
  control.delayMs = 120;

  hub2 = createHarnessServer({
    stateDir,
    port: 0,
    execMode: 'live-cli',
    enableFleetHub: false,
    readResources: healthyResources,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: () => ({ installed: false }),
    connectConfig,
    directConnectWorkTransport: transport,
    workerVerifyIntervalMs: 100,
    workerVerifyMaxAttempts: 8,
  });
  const { url: url2 } = await hub2.listen();

  const recoveredState = await until(async () => {
    const { data: st } = await apiJson(url2, '/api/state');
    const lead = st.leads.find((l) => l.id === leadId);
    const a = lead.workers.find((w) => w.id === wLiveRes.worker.id);
    const b = lead.workers.find((w) => w.id === wHarvestRes.worker.id);
    if (a?.status === 'running' && b?.status === 'completed') return { a, b };
    return null;
  }, { label: 'Connect reattach + harvest after restart' });

  assert.equal(transport.submits.length, 2, 'ZERO duplicate remote contract submits across restart');
  assert.equal(recoveredState.a.contractId, liveSubmit.contractId, 'live Connect worker kept exact contractId');
  assert.ok(String(recoveredState.b.output || '').includes('harvested-while-hub-restarting'), 'completed contract output harvested cleanly');

  const docAfter = await until(async () => {
    const { data } = await apiJson(url2, '/api/doctor');
    return data.doctor.workerRecovery?.status === 'verified' ? data.doctor : null;
  }, { label: 'Doctor verifies Connect reattach + harvest' });
  assert.equal(docAfter.workerRecovery.unrecoveredWorkers.length, 0);
  const liveVerified = docAfter.workerRecovery.verifiedWorkers.find((w) => w.workerId === wLiveRes.worker.id);
  assert.ok(liveVerified && liveVerified.phase === 'live-connect' && liveVerified.contractId === liveSubmit.contractId);

  transport.completeContract(liveSubmit.contractId, 'reattached-completion-ok');
  const finishedA = await until(async () => {
    const { data: st } = await apiJson(url2, '/api/state');
    const lead = st.leads.find((l) => l.id === leadId);
    const a = lead.workers.find((w) => w.id === wLiveRes.worker.id);
    return a?.status === 'completed' ? a : null;
  }, { label: 'reattached Connect worker completes via live poller' });
  assert.ok(String(finishedA.output || '').includes('reattached-completion-ok'));
});

// ---------------------------------------------------------------------------
// 5. Forced Fleet hub crash (SIGKILL) -> supervisor auto-restarts + Doctor reconciles & verifies
// ---------------------------------------------------------------------------
test('SIGKILL on Fleet hub triggers supervisor auto-restart and Doctor reconciles surviving contract on new PID', { timeout: 180000 }, async (t) => {
  const bag = makeCleanupBag(t);
  const stateDir = bag.tempDir('th-doc-fleet-crash-');
  const workDir = bag.tempDir('th-doc-fleet-crash-work-');
  const fleetEnv = {
    ...process.env,
    TEHARNESS_FLEET_HUB_SYSTEMD: '0',
    TOOLSENABLED_OPENSHELL_MODELS: 'teharness-test/no-such-model',
  };

  const hub = createHarnessServer({
    stateDir,
    port: 0,
    execMode: 'preview',
    readResources: healthyResources,
    localLlmUrl: 'http://127.0.0.1:1',
    enableFleetHub: true,
    fleetHubLifecycle: 'independent',
    fleetHubEnv: fleetEnv,
    workerVerifyIntervalMs: 100,
    workerVerifyMaxAttempts: 5,
  });
  bag.add(async () => {
    try { await hub.fleetHubBridge?.stopHub(); } catch {}
    try { await hub.close(); } catch {}
  });
  const { url } = await hub.listen();
  plantFullFleetBudget(stateDir);
  assert.equal(await hub.fleetHubBridge.ensureStarted(), true);
  const pidBefore = hub.fleetHubBridge.getQuickSummary().hubPid;
  assert.ok(Number.isSafeInteger(pidBefore) && pidBefore > 0);

  const sub = await hub.fleetHubBridge.submitContract({
    idempotencyKey: 'doc-sigkill-fleet-1',
    contract: makeWaitingFleetContract(workDir, 'sigkill'),
    timeoutSec: 120,
    allowOpenPoints: true,
  });
  const cObj = sub.data?.contract || sub.data;
  assert.ok(cObj?.contractId);
  assert.equal(cObj.status, 'waiting_capacity', JSON.stringify(sub.data));

  process.kill(pidBefore, 'SIGKILL');

  const pidAfter = await until(() => {
    const summary = hub.fleetHubBridge.getQuickSummary();
    return summary.running && summary.hubPid && summary.hubPid !== pidBefore && summary.supervisorRestartCount >= 1
      ? summary.hubPid
      : null;
  }, { timeoutMs: 25000, intervalMs: 150, label: 'supervisor auto-restart of Fleet hub after SIGKILL' });

  assert.notEqual(pidAfter, pidBefore);
  assert.ok(hub.fleetHubBridge.getQuickSummary().supervisorRestartCount >= 1);

  const diag = await diagnoseWhenReady(url);
  assert.equal(diag.ok, true, JSON.stringify(diag));
  assert.equal(diag.doctor.activeAlerts.some((a) => a.startsWith('FLEET_HUB_DOWN:') || a.startsWith('FLEET_CONTRACT_UNRECOVERED:')), false);

  const lastRec = hub.fleetHubBridge.getLastRecoveryReport();
  assert.ok(lastRec && lastRec.ok === true, `Fleet recovery report healthy: ${JSON.stringify(lastRec)}`);
  assert.equal(lastRec.hubPid, pidAfter);
  assert.equal(lastRec.hubRestarted, true);
  assert.ok(
    lastRec.waitingContracts.some((c) => c.contractId === cObj.contractId),
    `contract survived SIGKILL and verified on new Fleet hub PID: ${JSON.stringify(lastRec)}`,
  );
});

// ---------------------------------------------------------------------------
// 6. Doctor-triggered POST /api/doctor/restart-fleet + explicit WORKER_RESTART_UNRECOVERED alert
// ---------------------------------------------------------------------------
test('Doctor POST /api/doctor/restart-fleet restarts Fleet hub cleanly AND surfaces WORKER_RESTART_UNRECOVERED on unrecoverable worker', { timeout: 180000 }, async (t) => {
  const bag = makeCleanupBag(t);
  const stateDir = bag.tempDir('th-doc-restart-fleet-');
  const workDir = bag.tempDir('th-doc-restart-fleet-work-');
  const fleetEnv = {
    ...process.env,
    TEHARNESS_FLEET_HUB_SYSTEMD: '0',
    TOOLSENABLED_OPENSHELL_MODELS: 'teharness-test/no-such-model',
  };

  const hubA = createHarnessServer({
    stateDir,
    port: 0,
    execMode: 'preview',
    readResources: healthyResources,
    localLlmUrl: 'http://127.0.0.1:1',
    enableFleetHub: true,
    fleetHubLifecycle: 'independent',
    fleetHubEnv: fleetEnv,
    workerVerifyIntervalMs: 80,
    workerVerifyMaxAttempts: 4,
  });
  bag.add(async () => {
    try { await hubA.fleetHubBridge?.stopHub(); } catch {}
    try { await hubA.close(); } catch {}
  });
  const { url: urlA } = await hubA.listen();
  plantFullFleetBudget(stateDir);
  assert.equal(await hubA.fleetHubBridge.ensureStarted(), true);
  const pidBefore = hubA.fleetHubBridge.getQuickSummary().hubPid;

  const sub = await hubA.fleetHubBridge.submitContract({
    idempotencyKey: 'doc-api-restart-fleet-1',
    contract: makeWaitingFleetContract(workDir, 'docrestart'),
    timeoutSec: 120,
    allowOpenPoints: true,
  });
  const cObj = sub.data?.contract || sub.data;
  assert.equal(cObj.status, 'waiting_capacity', JSON.stringify(sub.data));

  const { data: restartRes } = await apiJson(urlA, '/api/doctor/restart-fleet', { reason: 'doctor-maintenance-restart' });
  assert.equal(restartRes.ok, true, JSON.stringify(restartRes));
  assert.equal(restartRes.fleetRecovery.restarted, true);
  assert.notEqual(restartRes.fleetRecovery.hubPid, pidBefore);
  assert.ok(restartRes.fleetRecovery.waitingContracts.some((c) => c.contractId === cObj.contractId));
  assert.equal(restartRes.workerRecovery.status, 'verified');

  // Part B: Unrecoverable restarted worker surfaces explicit WORKER_RESTART_UNRECOVERED alert + audit + board
  const badStateDir = bag.tempDir('th-doc-unrecovered-');
  const badWorkDir = bag.tempDir('th-doc-unrecovered-work-');
  const hubSeed = createHarnessServer({
    stateDir: badStateDir,
    port: 0,
    execMode: 'live-cli',
    enableFleetHub: false,
    readResources: healthyResources,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: () => ({ installed: false }),
  });
  const { url: seedUrl } = await hubSeed.listen();
  const { data: leadCreated } = await apiJson(seedUrl, '/api/leads', { provider: 'claude', name: 'AlertLead', workspace: badWorkDir }, 201);
  await hubSeed.close();

  const stateFile = hubSeed.stateFile;
  const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const targetLead = persisted.leads.find((l) => l.id === leadCreated.lead.id);
  targetLead.workers.unshift({
    id: 'w_unrec_1',
    parentLeadId: targetLead.id,
    name: 'worker-vanished-host',
    placement: 'local',
    provider: 'claude',
    computerId: 'deleted-computer-xyz',
    computerName: 'Deleted Host',
    folder: '/tmp',
    mode: 'READ',
    objective: 'Impossible recovery fixture',
    status: 'running',
    logs: ['[dispatch] running before restart'],
    restartDispatch: {
      workspaceId: targetLead.workspaceId,
      body: { computerId: 'deleted-computer-xyz', provider: 'claude', mode: 'READ', objective: 'Impossible recovery fixture' },
      execMode: 'live-cli',
      externalApi: false,
      attempt: 0,
      startedAt: new Date().toISOString(),
      pending: false,
    },
  });
  fs.writeFileSync(stateFile, JSON.stringify(persisted, null, 2), { mode: 0o600 });

  const hubB = createHarnessServer({
    stateDir: badStateDir,
    port: 0,
    execMode: 'live-cli',
    enableFleetHub: false,
    readResources: healthyResources,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: () => ({ installed: false }),
    workerVerifyIntervalMs: 60,
    workerVerifyMaxAttempts: 2,
  });
  bag.add(() => hubB.close().catch(() => {}));
  const { url: urlB } = await hubB.listen();

  await until(async () => {
    const { data } = await apiJson(urlB, '/api/doctor');
    return data.doctor.workerRecovery?.status === 'degraded' && data.doctor.workerRecovery.unrecoveredWorkers.length >= 1;
  }, { label: 'degraded workerRecovery report' });

  const diagB = await diagnoseWhenReady(urlB);
  assert.equal(diagB.ok, true);
  assert.ok(
    diagB.doctor.activeAlerts.some((a) => a.startsWith('WORKER_RESTART_UNRECOVERED:w_unrec_1@')),
    `expected WORKER_RESTART_UNRECOVERED alert, got: ${JSON.stringify(diagB.doctor.activeAlerts)}`,
  );
  assert.ok(
    (diagB.state.board || []).some((entry) => entry.tag === 'ALERT' && String(entry.text || '').includes('w_unrec_1')),
    'board ALERT posted for unrecovered worker',
  );
  const eventsRaw = fs.readFileSync(path.join(badStateDir, 'events.jsonl'), 'utf8');
  const parsedEvents = eventsRaw.trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(
    parsedEvents.some((ev) => ev.type === 'worker_restart_unrecovered' && ev.unrecoveredWorkers?.some((w) => w.workerId === 'w_unrec_1')),
    'audit log recorded explicit worker_restart_unrecovered event',
  );
});
