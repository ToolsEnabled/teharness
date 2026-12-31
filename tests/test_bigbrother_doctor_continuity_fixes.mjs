import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { workspaceAdminHeaders } from './helpers/hub.mjs';
import { createWorkerRestartVerifier } from '../server/lib/worker-restart-verifier.mjs';
import {
  reconcileRestart,
  MAX_RAPID_RECOVERY_ATTEMPTS,
  MAX_TOTAL_RECOVERY_ATTEMPTS,
} from '../server/lib/restart-recovery.mjs';
import {
  createGuestWorkTransport,
  runWorkerMcpMux,
} from '../server/vendor/fleet/connected-computer/guest-connected-work.mjs';
import { healthyResources } from './fixture-resources.mjs';

const PAIR_WIN = 'pair-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const REMOTE_WIN_FOLDER = 'C:\\Work\\ProjectBB';

function makeBag(t) {
  const cleanups = [];
  t.after(async () => {
    for (const fn of [...cleanups].reverse()) {
      try { await fn(); } catch {}
    }
  });
  return {
    add(fn) { cleanups.push(fn); },
    tempDir(prefix) {
      const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
      cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
      return dir;
    },
  };
}

async function until(probe, { timeoutMs = 15_000, intervalMs = 40, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await probe();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}

async function apiJson(url, endpoint, body = undefined, { method = undefined, expectedStatus = 200, stateDir = undefined } = {}) {
  const res = await fetch(url + endpoint, {
    method: method || (body === undefined ? 'GET' : 'POST'),
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(stateDir ? workspaceAdminHeaders(stateDir) : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (expectedStatus !== null) {
    assert.equal(res.status, expectedStatus, `${endpoint} -> ${res.status}: ${JSON.stringify(data).slice(0, 400)}`);
  }
  return { status: res.status, data };
}

function startMockConnectBroker(bag, { pairId = PAIR_WIN, label = 'WIN-BOX', folder = REMOTE_WIN_FOLDER } = {}) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/v1/device/events') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write('\n');
        return;
      }
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch {}
      res.setHeader('content-type', 'application/json');
      if (body.op === 'probe') {
        res.end(JSON.stringify({
          ok: true,
          value: {
            platform: 'win32',
            arch: 'x64',
            cliCapabilities: { claude: true, codex: true },
            resources: { totalMemBytes: 32e9, availMemBytes: 24e9, cpuCount: 16, cpuBusyPercent: 4.0, load1m: 0.2, freeDiskBytes: 200e9 },
          },
        }));
        return;
      }
      res.end(JSON.stringify({
        ok: true,
        value: {
          computers: [{
            pairId,
            computerId: 'device-win-bb',
            name: label,
            platform: 'win32',
            state: 'connected',
            allowWorkers: true,
            workAllowed: true,
            folder,
            clis: ['claude', 'codex'],
          }],
        },
      }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      bag.add(() => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }));
      resolve({ url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

// ---------------------------------------------------------------------------
// 1A + 1B: worker-restart-verifier recognizes Connect lead turns & supersedes
// ---------------------------------------------------------------------------
test('Fix 1A & 1B: verifier recognizes active Connect lead runs and never alerts on superseded/orphan-stopped Connect lead rows', async () => {
  const st = {
    execMode: 'live-cli',
    leads: [{
      id: 'lead-connect-1',
      status: 'working',
      inflight: { workerId: 'w_live_lead' },
      messages: [],
      queue: [],
      workers: [
        // Superseded via reattachedBy -> w_live_lead
        {
          id: 'w_old_reattached',
          name: 'frontier-claude',
          placement: 'connect',
          status: 'interrupted',
          contractId: 'fc_lead_live_1',
          connectRoute: { kind: 'lead', direct: true, pairId: PAIR_WIN },
          reattachedBy: 'w_live_lead',
          interruptionReason: 'interrupted-by-restart',
        },
        // Superseded via connectRecoveredBy -> w_done_lead
        {
          id: 'w_old_recovered',
          name: 'frontier-claude',
          placement: 'connect',
          status: 'interrupted',
          contractId: 'fc_lead_done_0',
          connectRoute: { kind: 'lead', direct: true, pairId: PAIR_WIN },
          connectRecoveredBy: 'w_done_lead',
          interruptionReason: 'interrupted-by-restart',
        },
        // Explicitly stopped orphan from an earlier restart
        {
          id: 'w_old_orphan_stopped',
          name: 'frontier-claude',
          placement: 'connect',
          status: 'interrupted',
          contractId: 'fc_lead_orphan_0',
          connectRoute: { kind: 'lead', direct: true, pairId: PAIR_WIN },
          connectOrphanStoppedAt: '2026-12-06T00:00:00.000Z',
          interruptionReason: 'interrupted-by-restart',
        },
        // Historical idle interrupted Connect lead row with no pending recovery
        {
          id: 'w_old_idle_hist',
          name: 'frontier-claude',
          placement: 'connect',
          status: 'interrupted',
          contractId: 'fc_lead_hist_0',
          connectRoute: { kind: 'lead', direct: true, pairId: PAIR_WIN },
          interruptionReason: 'interrupted-by-restart',
        },
        // Live running Connect lead turn
        {
          id: 'w_live_lead',
          name: 'frontier-claude',
          placement: 'connect',
          status: 'running',
          contractId: 'fc_lead_live_1',
          connectRoute: { kind: 'lead', direct: true, pairId: PAIR_WIN },
        },
        // Done predecessor
        {
          id: 'w_done_lead',
          name: 'frontier-claude',
          placement: 'connect',
          status: 'done',
          contractId: 'fc_lead_done_0',
          connectRoute: { kind: 'lead', direct: true, pairId: PAIR_WIN },
        },
      ],
    }],
  };

  const verifier = createWorkerRestartVerifier({
    getState: () => st,
    inspectConnectWorker: (id) => (id === 'w_live_lead' ? { cancelled: false, contractId: 'fc_lead_live_1', kind: 'lead' } : null),
    verifyIntervalMs: 10,
    maxVerifyAttempts: 2,
  });

  // Auto-collected pass skips historical/superseded/stopped Connect lead rows and verifies w_live_lead cleanly
  const report = await verifier.verifyAfterRestart({ trigger: 'doctor-remediation', includeFleet: false });
  assert.equal(report.status, 'verified', JSON.stringify(report));
  assert.equal(report.unrecoveredWorkers.length, 0);
  assert.equal(report.verifiedWorkers.some((w) => w.workerId === 'w_live_lead' && w.phase === 'live-connect'), true);

  // Explicit workerIds referencing old superseded/stopped rows ALSO resolve cleanly via reattachedBy/connectRecoveredBy
  const explicitReport = await verifier.verifyAfterRestart({
    trigger: 'hub-restart',
    workerIds: ['w_old_reattached', 'w_old_recovered', 'w_old_orphan_stopped'],
    includeFleet: false,
  });
  assert.equal(explicitReport.status, 'verified', JSON.stringify(explicitReport));
  assert.equal(explicitReport.unrecoveredWorkers.length, 0);

  // Truly missing poller on a non-active running Connect worker MUST still fail with connect_poller_missing
  st.leads[0].workers.push({
    id: 'w_truly_missing',
    name: 'connect-missing',
    placement: 'connect',
    status: 'running',
    contractId: 'fc_orphan_running',
  });
  const missingReport = await verifier.verifyAfterRestart({ trigger: 'doctor-remediation', includeFleet: false });
  assert.equal(missingReport.status, 'degraded');
  assert.equal(missingReport.unrecoveredWorkers.some((w) => w.workerId === 'w_truly_missing' && w.reason === 'connect_poller_missing'), true);
});

// ---------------------------------------------------------------------------
// 1A + 1D end-to-end: live Connect lead survives 5 planned hub hot-swaps & zero connect_poller_missing
// ---------------------------------------------------------------------------
test('Fix 1A & 1D: live Connect lead turn verifies clean in Doctor (no connect_poller_missing) and survives 5 planned hot-swaps without hitting retry cap', { timeout: 60_000 }, async (t) => {
  const bag = makeBag(t);
  const stateDir = bag.tempDir('th-bb-connect-lead-');
  const localDir = bag.tempDir('th-bb-local-');
  const broker = await startMockConnectBroker(bag);
  const tokenFile = path.join(stateDir, 'broker-token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'bb-lead-tok' }), { mode: 0o600 });

  const contracts = new Map();
  let submitCount = 0;
  let cancelCount = 0;
  const transport = {
    async call(pairId, method, args = {}) {
      if (method === 'submit') {
        submitCount += 1;
        const id = `fc_persist_${submitCount}`;
        contracts.set(id, { contractId: id, pairId, status: 'in_progress', revision: 1, summary: '' });
        return { contractId: id, status: 'in_progress', revision: 1 };
      }
      if (method === 'inspect') {
        const rec = contracts.get(args.contractId);
        if (!rec) return { ok: false, error: 'not_found' };
        return rec.status === 'completed'
          ? { contractId: rec.contractId, status: 'completed', revision: rec.revision, reportedOutcome: { items: [{ text: rec.summary }] } }
          : { contractId: rec.contractId, status: rec.status, revision: rec.revision };
      }
      if (method === 'cancel') {
        cancelCount += 1;
        const rec = contracts.get(args.contractId);
        if (rec) rec.status = 'cancelled';
        return { ok: true, status: 'cancelled' };
      }
      return { ok: true };
    },
  };

  let hub = null;
  const startHub = async () => {
    hub = createHarnessServer({
      stateDir,
      port: 0,
      execMode: 'live-cli',
      enableFleetHub: false,
      readResources: healthyResources,
      localLlmUrl: 'http://127.0.0.1:1',
      detectCliOnPath: () => ({ installed: false }),
      connectConfig: { brokerUrl: broker.url, tokenFile, localName: 'test-hub' },
      directConnectWorkTransport: transport,
      remoteKnowledgePolicy: 'notice',
      workerVerifyIntervalMs: 40,
      workerVerifyMaxAttempts: 3,
    });
    const { url } = await hub.listen();
    return url;
  };
  bag.add(async () => { try { await hub?.close(); } catch {} });

  let url = await startHub();
  await apiJson(url, '/api/computers');
  const { data: st0 } = await apiJson(url, '/api/state');
  const wsId = st0.workspaces[0].id;
  await apiJson(url, `/api/workspaces/${wsId}`, {
    computers: [
      { computerId: 'local', folder: localDir, allowWorkers: true },
      { computerId: PAIR_WIN, folder: REMOTE_WIN_FOLDER, allowWorkers: true },
    ],
  }, { method: 'PATCH', stateDir });

  const { data: leadRes } = await apiJson(url, '/api/leads', {
    name: 'Connect Lead BB',
    provider: 'claude',
    computerId: PAIR_WIN,
    workspaceId: wsId,
    workspace: REMOTE_WIN_FOLDER,
    mode: 'READ',
  }, { expectedStatus: 201 });
  const leadId = leadRes.lead.id;

  await apiJson(url, `/api/leads/${leadId}/message`, { text: 'Long running remote analysis', mode: 'READ' }, { expectedStatus: 200 });
  await until(() => submitCount === 1, { label: 'initial Connect lead submit' });

  // Verify live Doctor reports zero connect_poller_missing while Connect lead turn is running (Fix 1A)
  const { data: verifyRes } = await apiJson(url, '/api/doctor/verify-workers', {});
  assert.equal(verifyRes.ok, true, JSON.stringify(verifyRes.report));
  assert.equal(verifyRes.report.unrecoveredWorkers.length, 0);

  // Perform 5 consecutive planned hub hot-swaps (> MAX_RAPID_RECOVERY_ATTEMPTS = 3!)
  for (let swap = 1; swap <= 5; swap += 1) {
    await hub.close();
    hub = null;
    url = await startHub();
    await until(async () => {
      const { data } = await apiJson(url, '/api/state');
      const l = data.leads.find((x) => x.id === leadId);
      return l?.status === 'working' && l.workers.some((w) => w.status === 'running' && w.contractId === 'fc_persist_1');
    }, { label: `reattached after planned hot-swap #${swap}` });
    const { data: postSwapVerify } = await apiJson(url, '/api/doctor/verify-workers', {});
    assert.equal(postSwapVerify.ok, true, `swap #${swap} verify failed: ${JSON.stringify(postSwapVerify.report)}`);
    assert.equal(postSwapVerify.report.unrecoveredWorkers.length, 0);
  }

  assert.equal(submitCount, 1, 'same remote contract must be reattached across all 5 swaps without duplicate submit');
  assert.equal(cancelCount, 0, 'remote contract must never be cancelled during planned hot-swaps');

  // Complete the remote contract and confirm lead harvests final answer cleanly
  const rec = contracts.get('fc_persist_1');
  rec.status = 'completed';
  rec.revision += 1;
  rec.summary = 'REMOTE_LEAD_SURVIVED_5_SWAPS';
  await until(async () => {
    const { data } = await apiJson(url, '/api/state');
    const l = data.leads.find((x) => x.id === leadId);
    return l?.status === 'ready' && l.messages.some((m) => m.role === 'assistant' && m.text?.includes('REMOTE_LEAD_SURVIVED_5_SWAPS'));
  }, { label: 'Connect lead harvested completion after 5 swaps' });
});

test('Fix 1D unit: rapid local crash turns apply bounded backoff instead of stopping, while detached Connect turns reattach immediately without burning attempts', () => {
  const localState = {
    execMode: 'live-cli',
    resumeOnRestart: true,
    leads: [{
      id: 'lead-local-crash',
      name: 'Local Crash',
      provider: 'claude',
      status: 'working',
      inflight: {
        id: 't1',
        prompt: 'Do local work',
        assistantId: 'm1',
        workerId: 'w_local_1',
        execMode: 'live-cli',
        attempt: MAX_RAPID_RECOVERY_ATTEMPTS,
        totalAttempts: MAX_RAPID_RECOVERY_ATTEMPTS,
        startedAt: new Date().toISOString(),
      },
      messages: [{ id: 'm1', role: 'assistant', streaming: true, text: '' }],
      workers: [{ id: 'w_local_1', status: 'running', placement: 'local' }],
      queue: [],
    }],
  };
  reconcileRestart(localState, 'live-cli');
  assert.equal(localState.leads[0].queue.length, 1);
  assert.equal(localState.leads[0].stoppedByRestart, undefined);
  assert.ok(Number(localState.leads[0].queue[0].notBeforeMs) > Date.now(), 'rapid crash uses bounded cooldown');
  assert.doesNotMatch(localState.leads[0].messages[0].text, /Automatic retry has ended/);
  assert.match(localState.leads[0].messages[0].text, /Queued to continue after a \d+s cooldown/);

  // Graceful detached Connect lead turn (even at totalAttempts >= MAX_TOTAL_RECOVERY_ATTEMPTS) MUST still queue reattach without burning attempts
  const connectState = {
    execMode: 'live-cli',
    resumeOnRestart: true,
    leads: [{
      id: 'lead-connect-detach',
      name: 'Connect Detach',
      provider: 'claude',
      status: 'working',
      inflight: {
        id: 't2',
        prompt: 'Do remote work',
        assistantId: 'm2',
        workerId: 'w_conn_1',
        execMode: 'live-cli',
        attempt: MAX_RAPID_RECOVERY_ATTEMPTS,
        totalAttempts: MAX_TOTAL_RECOVERY_ATTEMPTS,
        startedAt: new Date().toISOString(),
      },
      messages: [{ id: 'm2', role: 'assistant', streaming: true, text: '' }],
      workers: [{
        id: 'w_conn_1',
        status: 'interrupted',
        placement: 'connect',
        contractId: 'fc_detached_ok',
        connectRoute: { kind: 'lead', direct: true, pairId: PAIR_WIN },
        connectDetachedAt: new Date().toISOString(),
      }],
      queue: [],
    }],
  };
  reconcileRestart(connectState, 'live-cli');
  assert.equal(connectState.leads[0].queue.length, 1);
  assert.equal(connectState.leads[0].queue[0].attempt, MAX_RAPID_RECOVERY_ATTEMPTS);
  assert.equal(connectState.leads[0].queue[0].totalAttempts, MAX_TOTAL_RECOVERY_ATTEMPTS);
  assert.doesNotMatch(connectState.leads[0].messages[0].text, /Automatic retry has ended/);
});

// ---------------------------------------------------------------------------
// 1C: subscribeEvents survives transient EOF / BodyTimeoutError and stops cleanly on abort or terminal 404/mux.close
// ---------------------------------------------------------------------------
test('Fix 1C: subscribeEvents reconnects across transient stream drops & BodyTimeoutError, and exits cleanly on abort/mux.close/404', async (t) => {
  const bag = makeBag(t);
  const dir = bag.tempDir('th-bb-sse-');
  const tokenFile = path.join(dir, 'tok');
  fs.writeFileSync(tokenFile, 'sse-test-token\n', { mode: 0o600 });

  // Part A: Real HTTP server drops stream #1 cleanly after 1 frame, delivers frame #2 on reconnect stream #2, then mux.close ends immediately.
  let streamCount = 0;
  const openStreams = new Set();
  const broker = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/v1/device/events') {
        streamCount += 1;
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        openStreams.add(res);
        res.on('close', () => openStreams.delete(res));
        if (streamCount === 1) {
          res.write(`${JSON.stringify({ t: 'ping', seq: 1 })}\n`);
          setTimeout(() => res.end(), 25);
        } else if (streamCount === 2) {
          res.write(`${JSON.stringify({ t: 'ping', seq: 2 })}\n`);
          setTimeout(() => {
            res.write(`${JSON.stringify({ t: 'mux.close', reason: 'done_by_peer' })}\n`);
          }, 30);
        } else {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'run_closed' }));
        }
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, value: {} }));
    });
  });
  await new Promise((r) => broker.listen(0, '127.0.0.1', r));
  bag.add(() => new Promise((r) => {
    for (const s of openStreams) { try { s.end(); } catch {} }
    broker.closeAllConnections?.();
    broker.close(() => r());
  }));

  const transport = createGuestWorkTransport({
    brokerUrl: `http://127.0.0.1:${broker.address().port}`,
    tokenFile,
    spaceId: '',
  });
  const seen = [];
  const ac = new AbortController();
  const sub = await transport.subscribeEvents({
    pairId: PAIR_WIN,
    runId: 'wrun_reconnect_http_1',
    signal: ac.signal,
    reconnectInitialDelayMs: 20,
    reconnectMaxDelayMs: 60,
    onFrame: (frame) => {
      seen.push(frame);
      if (frame.t === 'mux.close') ac.abort();
    },
  });
  await sub.done;
  assert.equal(streamCount, 2, 'should have reconnected once after transient stream EOF');
  assert.deepEqual(seen.map((f) => f.seq ?? f.t), [1, 2, 'mux.close']);

  // Part B: Custom fetchImpl throwing BodyTimeoutError mid-stream reconnects cleanly; 404 stops without spinning!
  let fetchCalls = 0;
  const mockTransport = createGuestWorkTransport({
    brokerUrl: 'http://127.0.0.1:9',
    tokenFile,
    spaceId: '',
    fetchImpl: async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        return {
          ok: true,
          status: 200,
          body: (async function* () {
            yield Buffer.from(`${JSON.stringify({ t: 'ping', seq: 10 })}\n`);
            const err = new TypeError('terminated');
            err.cause = { code: 'UND_ERR_BODY_TIMEOUT' };
            throw err;
          })(),
        };
      }
      if (fetchCalls === 2) {
        return {
          ok: true,
          status: 200,
          body: (async function* () {
            yield Buffer.from(`${JSON.stringify({ t: 'ping', seq: 11 })}\n`);
          })(),
        };
      }
      return {
        ok: false,
        status: 404,
        async json() { return { error: 'run_closed' }; },
      };
    },
  });
  const seenFetch = [];
  const sub2 = await mockTransport.subscribeEvents({
    pairId: PAIR_WIN,
    runId: 'wrun_reconnect_timeout_2',
    reconnectInitialDelayMs: 15,
    reconnectMaxDelayMs: 30,
    onFrame: (f) => seenFetch.push(f.seq),
  });
  await sub2.done;
  assert.deepEqual(seenFetch, [10, 11], 'must survive BodyTimeoutError and deliver post-reconnect frames');
  assert.equal(fetchCalls, 3, 'must stop immediately on terminal 404 run_closed without spinning');

  // Part C: runWorkerMcpMux stops cleanly on mux.close frame
  const muxRes = await runWorkerMcpMux({
    transport: {
      async request() { return { ok: true }; },
      async subscribeEvents({ onFrame, signal }) {
        setTimeout(() => onFrame({ t: 'mux.close', runId: 'wrun_mux_close_3', reason: 'peer_finished' }), 20);
        return {
          done: new Promise((resolve) => {
            signal.addEventListener('abort', () => resolve(), { once: true });
          }),
        };
      },
    },
    pairId: PAIR_WIN,
    runId: 'wrun_mux_close_3',
    serverCatalog: {},
    instanceRoot: null,
    idleMs: 5000,
    noOpenTimeoutMs: 5000,
  });
  await muxRes.done;
  assert.equal(muxRes.report().stopReason, 'peer_finished');
});

// ---------------------------------------------------------------------------
// Fix 2: Persisted reach workers bypass native Fleet cap & parallelism_limit updates statusLine
// ---------------------------------------------------------------------------
test('Fix 2: persisted reach worker launches cleanly in native Fleet mode once CPU clears, and non-reach parallelism_limit updates stale statusLine', { timeout: 30_000 }, async (t) => {
  const bag = makeBag(t);
  const stateDir = bag.tempDir('th-bb-reach-cap-');
  const localDir = bag.tempDir('th-bb-reach-work-');

  let localCpuBusy = 95;
  const spawnedObjectives = [];
  const hub = createHarnessServer({
    stateDir,
    port: 0,
    execMode: 'live-cli',
    enableFleetHub: false,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: (bin) => ({ installed: bin === 'claude' }),
    readResources: () => ({
      availableBytes: 16 * 1024 ** 3,
      totalBytes: 32 * 1024 ** 3,
      load1m: localCpuBusy > 60 ? 28 : 1.0,
      cores: 16,
      cpuBusyPercent: localCpuBusy,
    }),
    spawnImpl: (_bin, _args) => {
      const proc = Object.assign(new EventEmitter(), {
        pid: 41000 + spawnedObjectives.length,
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: () => true,
      });
      proc.stdin.on('data', (chunk) => {
        spawnedObjectives.push(String(chunk));
        proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'REACH_WORKER_RAN_OK' })}\n`);
        setImmediate(() => { proc.emit('exit', 0); proc.emit('close', 0); });
      });
      return proc;
    },
  });
  const { url } = await hub.listen();
  bag.add(() => hub.close());

  // Dispatch a reach-routed worker while CPU is pegged -> parks as waiting-for-resources
  await apiJson(url, '/api/settings', { fleetMode: 'normal' });
  const { data: leadRes } = await apiJson(url, '/api/leads', {
    name: 'Reach Native Lead',
    provider: 'claude',
    workspace: localDir,
    mode: 'ACT',
  }, { expectedStatus: 201 });
  const leadId = leadRes.lead.id;

  const { data: wRes } = await apiJson(url, `/api/leads/${leadId}/workers`, {
    objective: 'Run pinned reach step on local hub',
    provider: 'claude',
    computerId: 'local',
    folder: localDir,
    mode: 'ACT',
    reachRouted: true,
    pinComputer: true,
  }, { expectedStatus: 202 });
  const reachWorkerId = wRes.worker.id;
  assert.equal(wRes.worker.status, 'waiting-for-resources');

  // Simulate legacy pre-012546Z persisted state (global fleetMode='off', lead.fleetMode='native',
  // worker.reachRouted=true while restartDispatch.body lacks reach/reachRouted/pinComputer)
  // AND simulate a busy Fleet budget claim so a non-reach worker hits parallelism_limit!
  await hub.close();
  const stateFile = path.join(stateDir, 'harness-state.json');
  const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  persisted.fleetMode = 'off';
  const persistedLead = persisted.leads.find((l) => l.id === leadId);
  persistedLead.fleetMode = 'native';
  const persistedReach = persistedLead.workers.find((w) => w.id === reachWorkerId);
  delete persistedReach.reach;
  delete persistedReach.pinComputer;
  persistedReach.reachRouted = true;
  delete persistedReach.restartDispatch.body.reach;
  delete persistedReach.restartDispatch.body.reachRouted;
  delete persistedReach.restartDispatch.body.pinComputer;

  // Also plant a normal non-reach waiting worker with a stale CPU statusLine that will hit native Fleet cap
  persistedLead.workers.push({
    id: 'w_normal_stale',
    parentLeadId: leadId,
    name: 'worker-local-stale',
    role: 'Worker',
    placement: 'local',
    provider: 'claude',
    computerId: 'local',
    computerName: 'This computer',
    folder: localDir,
    mode: 'ACT',
    objective: 'Normal non-reach worker blocked by native Fleet cap',
    status: 'waiting-for-resources',
    statusLine: 'Waiting for CPU usage on This computer to reach 60% or lower (currently 95%)',
    restartDispatch: {
      workspaceId: persistedLead.workspaceId,
      execMode: 'live-cli',
      externalApi: false,
      autoPlaced: false,
      pending: true,
      attempt: 0,
      startedAt: new Date().toISOString(),
      body: {
        objective: 'Normal non-reach worker blocked by native Fleet cap',
        provider: 'claude',
        computerId: 'local',
        folder: localDir,
        mode: 'ACT',
        pinComputer: true,
      },
    },
  });
  // Plant a 1/1 active Fleet budget claim so native cap blocks normal non-reach workers
  const budgetDir = path.join(stateDir, 'fleet.budget');
  fs.mkdirSync(budgetDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(budgetDir, 'hub-budget-policy.json'), JSON.stringify({ mode: 'off', maxAgents: 1 }), { mode: 0o600 });
  fs.writeFileSync(path.join(budgetDir, 'hub-budget-claims.json'), JSON.stringify([{ key: 'external-claim', count: 1 }]), { mode: 0o600 });
  fs.writeFileSync(stateFile, JSON.stringify(persisted, null, 2), { mode: 0o600 });

  // Drop CPU below 60% and restart hub
  localCpuBusy = 12;
  const hub2 = createHarnessServer({
    stateDir,
    port: 0,
    execMode: 'live-cli',
    enableFleetHub: false,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: (bin) => ({ installed: bin === 'claude' }),
    readResources: () => ({
      availableBytes: 16 * 1024 ** 3,
      totalBytes: 32 * 1024 ** 3,
      load1m: 1.0,
      cores: 16,
      cpuBusyPercent: localCpuBusy,
    }),
    spawnImpl: (_bin, _args) => {
      const proc = Object.assign(new EventEmitter(), {
        pid: 42000 + spawnedObjectives.length,
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: () => true,
      });
      proc.stdin.on('data', (chunk) => {
        spawnedObjectives.push(String(chunk));
        proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'REACH_WORKER_RAN_OK' })}\n`);
        setImmediate(() => { proc.emit('exit', 0); proc.emit('close', 0); });
      });
      return proc;
    },
  });
  const { url: url2 } = await hub2.listen();
  bag.add(() => hub2.close());

  // 1) Legacy persisted reach worker MUST launch and complete despite native Fleet 1/1 cap!
  await until(async () => {
    const { data } = await apiJson(url2, '/api/state');
    const l = data.leads.find((x) => x.id === leadId);
    return l?.workers.some((w) => (w.id === reachWorkerId || w.resumedFromWorkerId === reachWorkerId) && w.status === 'done');
  }, { label: 'persisted reach worker launched and finished' });

  // 2) Normal non-reach worker blocked by Fleet 1/1 cap MUST refresh its stale CPU statusLine to the Fleet slot message!
  await until(async () => {
    const { data } = await apiJson(url2, '/api/state');
    const l = data.leads.find((x) => x.id === leadId);
    const normalW = l?.workers.find((w) => w.id === 'w_normal_stale');
    return normalW && !/currently 95%/.test(normalW.statusLine || '') && /Fleet/i.test(normalW.statusLine || '');
  }, { label: 'stale CPU statusLine updated to Fleet slot wait message' });
});

// ---------------------------------------------------------------------------
// Fix 3: Direct-Connect submit error is surfaced under strict Knowledge policy
//        instead of being masked behind fleet_hub_route_carries_no_knowledge
// ---------------------------------------------------------------------------
test('Fix 3: direct-Connect submit error surfaces directly under strict Knowledge policy instead of fleet_hub_route_carries_no_knowledge', { timeout: 30_000 }, async (t) => {
  const bag = makeBag(t);
  const stateDir = bag.tempDir('th-bb-direct-err-');
  const localDir = bag.tempDir('th-bb-direct-work-');
  const broker = await startMockConnectBroker(bag);
  const tokenFile = path.join(stateDir, 'broker-token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'bb-direct-err-tok' }), { mode: 0o600 });

  const failingTransport = {
    async call(_pairId, method) {
      if (method === 'submit') {
        const err = new Error('Simulated peer temporary disconnect during submit');
        err.code = 'device_offline';
        throw err;
      }
      return { ok: true };
    },
  };

  const hub = createHarnessServer({
    stateDir,
    port: 0,
    execMode: 'live-cli',
    enableFleetHub: true,
    readResources: healthyResources,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: () => ({ installed: false }),
    connectConfig: { brokerUrl: broker.url, tokenFile, localName: 'test-hub' },
    directConnectWorkTransport: failingTransport,
    // Default remoteKnowledgePolicy is strict
  });
  const { url } = await hub.listen();
  bag.add(() => hub.close());

  await apiJson(url, '/api/computers');
  await apiJson(url, '/api/settings', { fleetMode: 'max' });
  const { data: st0 } = await apiJson(url, '/api/state');
  const wsId = st0.workspaces[0].id;
  await apiJson(url, `/api/workspaces/${wsId}`, {
    computers: [
      { computerId: 'local', folder: localDir, allowWorkers: true },
      { computerId: PAIR_WIN, folder: REMOTE_WIN_FOLDER, allowWorkers: true },
    ],
  }, { method: 'PATCH', stateDir });

  const { data: leadRes } = await apiJson(url, '/api/leads', {
    name: 'Direct Err Lead',
    provider: 'claude',
    workspaceId: wsId,
    workspace: localDir,
    mode: 'ACT',
  }, { expectedStatus: 201 });
  const leadId = leadRes.lead.id;

  const { data: wRes } = await apiJson(url, `/api/leads/${leadId}/workers`, {
    computerId: PAIR_WIN,
    folder: REMOTE_WIN_FOLDER,
    provider: 'claude',
    mode: 'READ',
    objective: 'Check strict direct error surfacing',
  }, { expectedStatus: 201 });

  const failedW = await until(async () => {
    const { data } = await apiJson(url, '/api/state');
    const l = data.leads.find((x) => x.id === leadId);
    const w = l?.workers.find((r) => r.id === wRes.worker.id);
    return w?.status === 'failed' ? w : null;
  }, { label: 'Connect worker fails with real direct error' });

  assert.match(String(failedW.error || ''), /Simulated peer temporary disconnect during submit/);
  assert.doesNotMatch(String(failedW.error || ''), /fleet_hub_route_carries_no_knowledge/);
});
