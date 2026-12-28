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
import { reconcileRestart, trimWorkerHistory } from '../server/lib/restart-recovery.mjs';
import { createWorkerRestartVerifier } from '../server/lib/worker-restart-verifier.mjs';
import { readOperatorToken } from '../server/lib/operator-auth.mjs';
import { matchesStateFile, readHarnessState } from './fixture-state-path.mjs';

const GiB = 1024 ** 3;

function makeTempDir(prefix) {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function removeTempDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

async function until(probe, { timeoutMs = 15_000, intervalMs = 25, label = 'condition' } = {}) {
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

function extractClaudeStdinPrompt(rawStdin) {
  const lines = String(rawStdin || '').split('\n').filter(Boolean);
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      const content = parsed?.message?.content;
      if (typeof content === 'string') return content;
      if (Array.isArray(content)) {
        return content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('\n');
      }
    } catch {}
  }
  return String(rawStdin || '');
}

function getResumeArg(args) {
  const idx = Array.isArray(args) ? args.indexOf('--resume') : -1;
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null;
}

test('Finding 1: post-restart steer preserves an unexecuted user prompt as handoff context even when an earlier lead.cliSession exists', async (t) => {
  const dir = makeTempDir('th-b2-f1-');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });

  let localCpu = 12;
  let holdCurrentTurn = false;
  const observedTurns = [];
  const sessionZero = '00000000-0000-4000-8000-000000000001';

  const makeHub = () => createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    tesiProfile: null,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', healthy: true }),
    readResources: () => ({
      availableBytes: 24 * GiB,
      totalBytes: 48 * GiB,
      load1m: localCpu > 60 ? 30.0 : 0.6,
      cores: 16,
      cpuBusyPercent: localCpu,
    }),
    spawnImpl: (_cmd, args) => {
      const proc = Object.assign(new EventEmitter(), {
        pid: Math.floor(20_000 + Math.random() * 40_000),
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null,
        signalCode: null,
        kill() {
          if (this.exitCode !== null) return true;
          this.exitCode = 0;
          setImmediate(() => {
            this.emit('exit', 0, null);
            this.emit('close', 0, null);
          });
          return true;
        },
      });
      let rawIn = '';
      proc.stdin.on('data', (chunk) => {
        rawIn += chunk.toString('utf8');
        if (!rawIn.includes('\n')) return;
        const prompt = extractClaudeStdinPrompt(rawIn);
        const resumed = getResumeArg(args);
        const turnIndex = observedTurns.length;
        observedTurns.push({ turnIndex, resumed, args: [...args], prompt });
        if (holdCurrentTurn) return;
        proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionZero })}\n`);
        proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: sessionZero, result: `REPLY_${turnIndex}` })}\n`);
        proc.exitCode = 0;
        setImmediate(() => {
          proc.emit('exit', 0, null);
          proc.emit('close', 0, null);
        });
      });
      return proc;
    },
  });

  let hub = makeHub();
  let { url } = await hub.listen();
  t.after(async () => {
    try { await hub?.close(); } catch {}
    removeTempDir(dir);
  });

  await fetch(`${url}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ maxCpuPercent: 60 }),
  });

  const lead = (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Session Handoff Lead', provider: 'claude', workspace: workDir }),
  })).json()).lead;

  // Turn 0 completes and establishes lead.cliSession.threadId = sessionZero.
  const r0 = await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'INITIAL_TURN_0_PROMPT', mode: 'ACT' }),
  });
  assert.equal(r0.status, 200);
  const after0 = await until(async () => {
    const l = (await (await fetch(`${url}/api/leads/${lead.id}`)).json()).lead;
    return l?.status === 'ready' && l?.cliSession?.threadId === sessionZero ? l : null;
  }, { label: 'Turn 0 completion' });
  assert.equal(after0.cliSession.threadId, sessionZero);

  // Turn 1 starts, and the hub closes before the CLI commits Prompt 1 into sessionZero.
  holdCurrentTurn = true;
  const r1 = await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'CRITICAL_PROMPT_1_NEVER_SEEN', mode: 'ACT' }),
  });
  assert.equal(r1.status, 200);
  await until(() => observedTurns.length === 2, { label: 'Turn 1 spawn before restart' });

  await hub.close();
  hub = null;

  // Boot hub #2 at 90% local CPU so recoveredItem stays queued, then send Prompt 2 with default busyAction='steer'.
  localCpu = 90;
  holdCurrentTurn = false;
  hub = makeHub();
  ({ url } = await hub.listen());

  const r2 = await (await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'FOLLOWUP_PROMPT_2', busyAction: 'steer', mode: 'ACT' }),
  })).json();
  assert.equal(r2.delivery, 'steered');

  const finalLead = await until(async () => {
    const l = (await (await fetch(`${url}/api/leads/${lead.id}`)).json()).lead;
    return observedTurns.length >= 3 && l?.status === 'ready' ? l : null;
  }, { label: 'Steered Turn 2 completion' });

  const turn2 = observedTurns[2];
  assert.equal(turn2.resumed, sessionZero, 'Turn 2 should continue the established CLI session');
  assert.ok(
    turn2.prompt.includes('CRITICAL_PROMPT_1_NEVER_SEEN'),
    `Turn 2 must include superseded Prompt 1 in handoff context; got prompt: ${turn2.prompt}`,
  );
  assert.ok(turn2.prompt.includes('FOLLOWUP_PROMPT_2'));
  assert.equal(finalLead.queue.count, 0);
});

test('Finding 2: sending multiple prompts to an offline Connect lead keeps all prompts visible in the queue and executes them in FIFO order', async (t) => {
  const dir = makeTempDir('th-b2-f2-');
  const tokenFile = path.join(dir, 'connect.token');
  fs.writeFileSync(tokenFile, 'f2-token\n', { mode: 0o600 });
  const peerPair = 'pair-' + '2'.repeat(32);

  let peerOnline = true;
  const executedPrompts = [];
  const contracts = new Map();

  const broker = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      const body = raw ? JSON.parse(raw) : {};
      if (body.op === 'probe') {
        if (!peerOnline) {
          res.end(JSON.stringify({ ok: false, error: 'device_offline' }));
          return;
        }
        res.end(JSON.stringify({
          ok: true,
          value: {
            platform: 'linux',
            arch: 'x64',
            cliCapabilities: { claude: true },
            resources: {
              cpuCount: 8,
              cpuBusyPercent: 10,
              totalMemBytes: 16 * GiB,
              availMemBytes: 12 * GiB,
              freeDiskBytes: 100 * GiB,
            },
          },
        }));
        return;
      }
      res.end(JSON.stringify({
        ok: true,
        value: {
          computers: [{
            pairId: peerPair,
            computerId: 'device-offline-fifo',
            name: 'Remote-Workstation',
            state: peerOnline ? 'connected' : 'offline',
            status: peerOnline ? 'online' : 'offline',
            folder: '/home/user/Work',
            platform: 'linux',
            allowWorkers: true,
            workAllowed: true,
            clis: ['claude'],
          }],
        },
      }));
    });
  });
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));

  const directTransport = {
    async call(_pairId, method, args = {}) {
      if (method === 'submit') {
        const objective = String(args.contract?.objective || '');
        const latest = objective.includes('PROMPT_TWO_SECOND')
          ? 'PROMPT_TWO_SECOND'
          : (objective.includes('PROMPT_ONE_FIRST') ? 'PROMPT_ONE_FIRST' : objective.trim());
        executedPrompts.push(latest);
        const cid = `fc_f2_${executedPrompts.length}`;
        const rec = {
          contractId: cid,
          status: 'completed',
          revision: 1,
          sessionId: 'conv-f2-1',
          reportedOutcome: { items: [{ text: `ACK:${latest}` }] },
        };
        contracts.set(cid, rec);
        return rec;
      }
      if (method === 'inspect') {
        return contracts.get(args.contractId) || { contractId: args.contractId, status: 'completed', revision: 1 };
      }
      return { ok: true };
    },
  };

  const hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    tesiProfile: null,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    remoteKnowledgePolicy: 'notice',
    remoteProbeIntervalMs: 80,
    resourceCheckIntervalMs: 40,
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', healthy: true }),
    readResources: () => ({
      availableBytes: 16 * GiB,
      totalBytes: 32 * GiB,
      load1m: 0.4,
      cores: 8,
      cpuBusyPercent: 10,
    }),
    directConnectWorkTransport: directTransport,
    connectConfig: {
      workspaceId: 'ws-f2',
      workspaceIds: ['ws-f2'],
      brokerUrl: `http://127.0.0.1:${broker.address().port}/`,
      tokenFile,
    },
  });
  const { url } = await hub.listen();
  t.after(async () => {
    try { await hub.close(); } catch {}
    broker.closeAllConnections?.();
    await new Promise((resolve) => broker.close(resolve));
    removeTempDir(dir);
  });

  await fetch(`${url}/api/computers/resources?refresh=1`);
  await fetch(`${url}/api/workspaces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'upsert',
      id: 'ws-f2',
      name: 'Offline Queue Workspace',
      path: dir,
      computerId: 'local',
      computers: [
        { computerId: 'local', allowWorkers: true },
        { computerId: peerPair, allowWorkers: true },
      ],
      folders: [
        { computerId: 'local', path: dir },
        { computerId: peerPair, path: '/home/user/Work' },
      ],
    }),
  });

  const lead = (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Offline Connect Lead',
      provider: 'claude',
      workspaceId: 'ws-f2',
      computerId: peerPair,
      workspace: '/home/user/Work',
    }),
  })).json()).lead;

  // Take the Connect computer offline and confirm a fresh probe observes offline (draining any earlier inflight refresh).
  peerOnline = false;
  await until(async () => {
    const resData = await (await fetch(`${url}/api/computers/resources?refresh=1`)).json();
    const dev = (resData.devices || []).find((d) => d.id === peerPair || d.pairId === peerPair);
    const byId = resData.resourcesById?.[peerPair];
    return Boolean(
      (dev && (dev.online === false || dev.status === 'offline' || dev.state === 'offline' || dev.ok === false))
      || (byId && (byId.online === false || byId.status === 'offline' || byId.ok === false))
    );
  }, { label: 'hub observes Connect computer offline' });

  const res1 = await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'PROMPT_ONE_FIRST', busyAction: 'steer', mode: 'ACT' }),
  });
  const body1 = await res1.json();

  const res2 = await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'PROMPT_TWO_SECOND', busyAction: 'steer', mode: 'ACT' }),
  });
  const body2 = await res2.json();

  assert.equal(res1.status, 202);
  assert.equal(body1.queued, true);
  assert.equal(res2.status, 202, `Expected second offline prompt to queue with 202, got ${res2.status}: ${JSON.stringify(body2)}`);
  assert.equal(body2.queued, true);

  const offlineState = await (await fetch(`${url}/api/state`)).json();
  const offlineLead = offlineState.leads.find((l) => l.id === lead.id);
  assert.equal(offlineLead.queue.count, 2);
  assert.deepEqual(
    offlineLead.queue.previews.map((p) => p.preview),
    ['PROMPT_ONE_FIRST', 'PROMPT_TWO_SECOND'],
  );

  // Bring the peer back online and confirm strict FIFO execution order.
  peerOnline = true;
  await fetch(`${url}/api/computers/resources?refresh=1`);
  await until(() => executedPrompts.length === 2, { label: 'both queued offline prompts executed' });
  assert.deepEqual(executedPrompts, ['PROMPT_ONE_FIRST', 'PROMPT_TWO_SECOND']);
});

test('Finding 3: multi-restart Connect lead recovery preserves and finds the original contractId across early restart without duplicate submit', async (t) => {
  const dir = makeTempDir('th-b2-f3-');
  const tokenFile = path.join(dir, 'connect.token');
  fs.writeFileSync(tokenFile, 'f3-token\n', { mode: 0o600 });
  const peerPair = 'pair-' + '3'.repeat(32);

  let holdProbeCalls = false;
  let leadIdForHold = '';
  let heldProbeResponses = [];
  let probeCallSeenWhileHeld = false;
  const submittedContracts = [];
  const contracts = new Map();

  const releaseHeldProbes = () => {
    for (const fn of heldProbeResponses.splice(0)) fn();
  };

  const broker = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      const body = raw ? JSON.parse(raw) : {};
      const leadIsWorkingOnDisk = holdProbeCalls
        && (() => {
          try { return readHarnessState(dir)?.leads?.find((l) => l.id === leadIdForHold)?.status === 'working'; } catch { return false; }
        })();
      if (req.url === '/v1/device/call' && body.op === 'status') {
        const sendStatus = () => {
          res.end(JSON.stringify({
            ok: true,
            value: {
              computers: [{
                pairId: peerPair,
                computerId: 'device-multi-restart',
                name: 'Connect-Peer-3',
                state: 'connected',
                folder: '/home/user/Work',
                platform: 'win32',
                allowWorkers: true,
                workAllowed: true,
                clis: ['agy'],
              }],
            },
          }));
        };
        if (leadIsWorkingOnDisk) {
          probeCallSeenWhileHeld = true;
          heldProbeResponses.push(sendStatus);
          return;
        }
        sendStatus();
        return;
      }
      if (req.url === '/v1/device/call' && body.op === 'probe') {
        const sendProbe = () => {
          res.end(JSON.stringify({
            ok: true,
            value: {
              platform: 'win32',
              arch: 'x64',
              cliCapabilities: { gemini: true },
              resources: {
                cpuCount: 8,
                cpuBusyPercent: 10,
                totalMemBytes: 16 * GiB,
                availMemBytes: 12 * GiB,
                freeDiskBytes: 100 * GiB,
              },
            },
          }));
        };
        if (leadIsWorkingOnDisk) {
          probeCallSeenWhileHeld = true;
          heldProbeResponses.push(sendProbe);
          return;
        }
        sendProbe();
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));

  const directTransport = {
    async call(_pairId, method, args = {}) {
      if (method === 'submit') {
        const cid = `fc_f3_${submittedContracts.length + 1}`;
        const isDuplicate = submittedContracts.length >= 1;
        const rec = {
          contractId: cid,
          status: isDuplicate ? 'completed' : 'in_progress',
          revision: 1,
          reportedOutcome: { items: isDuplicate ? [{ text: 'DUPLICATE_SECOND_SUBMIT' }] : [] },
        };
        submittedContracts.push({ cid, contract: structuredClone(args.contract || {}) });
        contracts.set(cid, rec);
        return rec;
      }
      if (method === 'inspect') {
        return contracts.get(args.contractId) || { contractId: args.contractId, status: 'failed', revision: 1 };
      }
      if (method === 'cancel') {
        const rec = contracts.get(args.contractId);
        if (rec) rec.status = 'cancelled';
        return { cancelled: true };
      }
      return { ok: true };
    },
  };

  const makeHub = () => createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    tesiProfile: null,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    remoteKnowledgePolicy: 'notice',
    resourceCheckIntervalMs: 30,
    shutdownStepTimeoutMs: 250,
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'agy', healthy: true }),
    readResources: () => ({
      availableBytes: 16 * GiB,
      totalBytes: 32 * GiB,
      load1m: 0.4,
      cores: 8,
      cpuBusyPercent: 10,
    }),
    directConnectWorkTransport: directTransport,
    connectConfig: {
      workspaceId: 'ws-f3',
      workspaceIds: ['ws-f3'],
      brokerUrl: `http://127.0.0.1:${broker.address().port}/`,
      tokenFile,
    },
  });

  let hub = makeHub();
  let { url } = await hub.listen();
  t.after(async () => {
    releaseHeldProbes();
    try { await hub?.close(); } catch {}
    broker.closeAllConnections?.();
    await new Promise((resolve) => broker.close(resolve));
    removeTempDir(dir);
  });

  await fetch(`${url}/api/computers/resources?refresh=1`);
  await fetch(`${url}/api/workspaces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'upsert',
      id: 'ws-f3',
      name: 'Multi Restart Connect',
      path: dir,
      computerId: 'local',
      computers: [
        { computerId: 'local', allowWorkers: true },
        { computerId: peerPair, allowWorkers: true },
      ],
      folders: [
        { computerId: 'local', path: dir },
        { computerId: peerPair, path: '/home/user/Work' },
      ],
    }),
  });

  const lead = (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Connect Multi Restart Lead',
      provider: 'antigravity',
      workspaceId: 'ws-f3',
      computerId: peerPair,
      workspace: '/home/user/Work',
    }),
  })).json()).lead;

  leadIdForHold = lead.id;

  // Hub #1 submits contract fc_f3_1 and restarts while fc_f3_1 is still running on the peer.
  const startRes = await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'RUN_ONCE_ON_CONNECT_PEER', mode: 'ACT' }),
  });
  assert.equal(startRes.status, 200);
  await until(() => submittedContracts.length === 1, { label: 'Hub #1 Connect submit' });

  await hub.close();
  hub = null;

  // Hub #2 starts recovering the turn, enters runLiveCliTurn, and restarts during connectComputerProviders
  // before reaching the Connect contract submission/reattach section.
  holdProbeCalls = true;
  probeCallSeenWhileHeld = false;
  hub = makeHub();
  ({ url } = await hub.listen());
  await until(() => probeCallSeenWhileHeld, { label: 'Hub #2 recovery turn working & suspended in connectComputerProviders' });

  const closeHub2 = hub.close();
  releaseHeldProbes();
  await closeHub2;
  hub = null;

  // Pad worker history > 8 rows on disk (including 3 newer restart rows) and run trimWorkerHistory.
  const midDisk = readHarnessState(dir);
  const midLead = midDisk.leads.find((l) => l.id === lead.id);
  assert.ok(midLead);
  const fillerWorkers = Array.from({ length: 9 }, (_, i) => ({
    id: `w_fill_${i}`,
    name: `Filler ${i}`,
    placement: 'local',
    computerId: 'local',
    status: i < 3 ? 'interrupted' : 'done',
    ...(i < 3 ? { interruptionReason: 'interrupted-by-restart' } : {}),
  }));
  const [latestRecoveryWorker, ...olderWorkers] = midLead.workers;
  midLead.workers = [latestRecoveryWorker, ...fillerWorkers, ...olderWorkers];
  trimWorkerHistory(midLead);
  assert.ok(
    midLead.workers.some((w) => w.contractId === 'fc_f3_1'),
    `Expected contractId holder fc_f3_1 to survive trimWorkerHistory, got ${JSON.stringify(midLead.workers.map((w) => ({ id: w.id, contractId: w.contractId, placement: w.placement })))}`,
  );

  // Hub #3 boots normally and must reattach to fc_f3_1 instead of submitting a duplicate contract.
  holdProbeCalls = false;
  const liveRec = contracts.get('fc_f3_1');
  liveRec.status = 'completed';
  liveRec.revision = 2;
  liveRec.reportedOutcome = { items: [{ text: 'SINGLE_REMOTE_EXECUTION_RESULT' }] };

  hub = makeHub();
  ({ url } = await hub.listen());

  const finalLead = await until(async () => {
    const l = (await (await fetch(`${url}/api/leads/${lead.id}`)).json()).lead;
    return l?.status === 'ready' && (l?.queue?.count || 0) === 0 ? l : null;
  }, { label: 'Hub #3 recovery turn settled' });

  assert.equal(submittedContracts.length, 1, `Expected exactly 1 remote contract submission across 3 hub boots, got ${submittedContracts.length}`);
  assert.ok(finalLead.messages.some((m) => String(m.text || '').includes('SINGLE_REMOTE_EXECUTION_RESULT')));
});

test('Finding 4: failed in-progress Connect turn does not advance lastMessageCount and skip unseen cross-seat messages', async (t) => {
  const dir = makeTempDir('th-b2-f4-');
  const tokenFile = path.join(dir, 'connect.token');
  fs.writeFileSync(tokenFile, 'f4-token\n', { mode: 0o600 });
  const peerPair = 'pair-' + '4'.repeat(32);

  let activeSeat = 'seat-alpha';
  let failNextSubmitAfterProgress = false;
  const submitted = [];
  const contracts = new Map();

  const broker = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      const body = raw ? JSON.parse(raw) : {};
      if (req.url === '/v1/device/call' && body.op === 'status') {
        res.end(JSON.stringify({
          ok: true,
          value: {
            computers: [{
              pairId: peerPair,
              computerId: 'device-seat-delta',
              name: 'Seat-Aware-Peer',
              state: 'connected',
              folder: '/home/user/Work',
              platform: 'linux',
              allowWorkers: true,
              workAllowed: true,
              clis: ['agy'],
            }],
          },
        }));
        return;
      }
      if (req.url === '/v1/device/call' && body.op === 'probe') {
        res.end(JSON.stringify({
          ok: true,
          value: {
            platform: 'linux',
            arch: 'x64',
            cliCapabilities: { gemini: true },
            providerSeats: { gemini: activeSeat },
            resources: {
              cpuCount: 8,
              cpuBusyPercent: 8,
              totalMemBytes: 16 * GiB,
              availMemBytes: 12 * GiB,
              freeDiskBytes: 100 * GiB,
            },
          },
        }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));

  const directTransport = {
    async call(_pairId, method, args = {}) {
      if (method === 'submit') {
        const contract = structuredClone(args.contract || {});
        const cid = `fc_f4_${submitted.length + 1}`;
        const seat = activeSeat;
        const tid = contract.session?.threadId || `conv-${seat}`;
        submitted.push({ cid, seat, contract });
        if (failNextSubmitAfterProgress) {
          failNextSubmitAfterProgress = false;
          contracts.set(cid, {
            contractId: cid,
            status: 'in_progress',
            revision: 1,
            inspectCount: 0,
            execution: {
              seatKey: seat,
              sessionId: tid,
              progress: { sessionId: tid, seatKey: seat, textTail: 'starting...' },
            },
          });
          return { contractId: cid, status: 'in_progress', revision: 1 };
        }
        const okRec = {
          contractId: cid,
          status: 'completed',
          revision: 2,
          sessionId: tid,
          execution: { sessionId: tid, seatKey: seat },
          reportedOutcome: { items: [{ text: `OK_${seat}_${submitted.length}` }] },
        };
        contracts.set(cid, okRec);
        return okRec;
      }
      if (method === 'inspect') {
        const rec = contracts.get(args.contractId);
        if (!rec) return { contractId: args.contractId, status: 'failed', revision: 1 };
        if (rec.status === 'in_progress') {
          rec.inspectCount = (rec.inspectCount || 0) + 1;
          if (rec.inspectCount === 1) {
            return {
              contractId: rec.contractId,
              status: 'in_progress',
              revision: 2,
              execution: rec.execution,
            };
          }
          rec.status = 'failed';
          return {
            contractId: rec.contractId,
            status: 'failed',
            revision: 3,
            execution: rec.execution,
            failure: { code: 'UPSTREAM_ERROR', message: 'Upstream request failed mid-turn' },
          };
        }
        return rec;
      }
      return { ok: true };
    },
  };

  const hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    tesiProfile: null,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    remoteKnowledgePolicy: 'notice',
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'agy', healthy: true }),
    readResources: () => ({
      availableBytes: 16 * GiB,
      totalBytes: 32 * GiB,
      load1m: 0.4,
      cores: 8,
      cpuBusyPercent: 8,
    }),
    directConnectWorkTransport: directTransport,
    connectConfig: {
      workspaceId: 'ws-f4',
      workspaceIds: ['ws-f4'],
      brokerUrl: `http://127.0.0.1:${broker.address().port}/`,
      tokenFile,
    },
  });
  const { url } = await hub.listen();
  t.after(async () => {
    try { await hub.close(); } catch {}
    broker.closeAllConnections?.();
    await new Promise((resolve) => broker.close(resolve));
    removeTempDir(dir);
  });

  await fetch(`${url}/api/computers/resources?refresh=1`);
  await fetch(`${url}/api/workspaces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'upsert',
      id: 'ws-f4',
      name: 'Connect Seat Delta',
      path: dir,
      computerId: 'local',
      computers: [
        { computerId: 'local', allowWorkers: true },
        { computerId: peerPair, allowWorkers: true },
      ],
      folders: [
        { computerId: 'local', path: dir },
        { computerId: peerPair, path: '/home/user/Work' },
      ],
    }),
  });

  const lead = (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Seat Delta Lead',
      provider: 'antigravity',
      workspaceId: 'ws-f4',
      computerId: peerPair,
      workspace: '/home/user/Work',
    }),
  })).json()).lead;

  const waitReady = () => until(async () => {
    const l = (await (await fetch(`${url}/api/leads/${lead.id}`)).json()).lead;
    return l?.status === 'ready' ? l : null;
  }, { label: 'lead ready' });

  // Turn 0 on seat-alpha establishes conv-seat-alpha (lastMessageCount = 2).
  await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'ALPHA_TURN_0', mode: 'ACT' }),
  });
  await waitReady();

  // Turn 1 on seat-beta runs SECRET_BETA_CONTEXT_999.
  activeSeat = 'seat-beta';
  await fetch(`${url}/api/computers/resources?refresh=1`);
  await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'SECRET_BETA_CONTEXT_999', mode: 'ACT' }),
  });
  await waitReady();

  // Turn 2 rotates back to seat-alpha, reports progress.sessionId='conv-seat-alpha', and then fails.
  activeSeat = 'seat-alpha';
  failNextSubmitAfterProgress = true;
  await fetch(`${url}/api/computers/resources?refresh=1`);
  await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'FAILED_TURN_2_REQUEST', mode: 'ACT' }),
  });
  await waitReady();
  assert.match(submitted[2].contract.objective, /SECRET_BETA_CONTEXT_999/);

  // Turn 3 on seat-alpha resumes conv-seat-alpha and MUST still receive the unseen beta turn + failed Turn 2 context.
  await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'TURN_3_AFTER_FAILURE', mode: 'ACT' }),
  });
  await waitReady();

  assert.equal(submitted[3].contract.session?.threadId, 'conv-seat-alpha');
  assert.match(
    submitted[3].contract.objective,
    /SECRET_BETA_CONTEXT_999/,
    `Expected Turn 3 on conv-seat-alpha to still carry unseen seat-beta context; got: ${submitted[3].contract.objective}`,
  );
  assert.match(submitted[3].contract.objective, /FAILED_TURN_2_REQUEST/);

  // Turn 4 on seat-alpha after Turn 3 succeeded must NOT repeat SECRET_BETA_CONTEXT_999 a second time.
  await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'TURN_4_CLEAN_DELTA', mode: 'ACT' }),
  });
  await waitReady();
  assert.doesNotMatch(submitted[4].contract.objective, /SECRET_BETA_CONTEXT_999/);
});

test('Finding 6: reconcileRestart does not re-queue a turn behind an already-persisted forcedSteer that superseded it', async () => {
  const tStart = '2026-12-16T15:00:00.000Z';
  const tSteer = '2026-12-16T15:00:02.000Z';
  const state = {
    execMode: 'live-cli',
    resumeOnRestart: true,
    board: [],
    restartEvents: [],
    leads: [{
      id: 'lead-f6',
      name: 'In-Flight Steer Lead',
      provider: 'claude',
      status: 'working',
      cliSession: {
        computerId: 'local',
        provider: 'claude',
        accountId: null,
        cwd: '/tmp/work',
        threadId: 'sess-prior-0',
      },
      messages: [
        { id: 'm_u0', role: 'user', text: 'EARLIER_TURN_0', at: '2026-12-16T14:59:00.000Z' },
        { id: 'm_a0', role: 'assistant', text: 'EARLIER_REPLY_0', at: '2026-12-16T14:59:05.000Z', streaming: false },
        { id: 'm_u1', role: 'user', text: 'OLD_PRE_STEER_PROMPT', at: tStart },
        { id: 'm_1', role: 'assistant', text: '', at: tStart, streaming: true },
      ],
      inflight: {
        id: 'q_old',
        userId: 'm_u1',
        assistantId: 'm_1',
        prompt: 'OLD_PRE_STEER_PROMPT',
        execMode: 'live-cli',
        attempt: 0,
        at: tStart,
        startedAt: tStart,
        opts: { mode: 'ACT' },
      },
      queue: [{
        id: 'q_steer',
        text: 'NEWER_STEER_PROMPT',
        at: tSteer,
        execMode: 'live-cli',
        forcedSteer: true,
        opts: { mode: 'ACT', forcedSteer: true },
      }],
      workers: [],
    }],
  };

  reconcileRestart(state, 'live-cli');
  const lead = state.leads[0];

  assert.equal(lead.status, 'ready');
  assert.equal(lead.inflight, undefined);
  assert.deepEqual(
    lead.queue.map((q) => ({ id: q.id, text: q.text, resumeFromMessageId: q.resumeFromMessageId ?? null })),
    [{ id: 'q_steer', text: 'NEWER_STEER_PROMPT', resumeFromMessageId: null }],
  );
  const msg1 = lead.messages.find((m) => m.id === 'm_1');
  assert.match(msg1.text, /Superseded by newer steer\./);
  assert.ok(
    typeof lead.pendingHandoffContext === 'string' && lead.pendingHandoffContext.includes('OLD_PRE_STEER_PROMPT'),
    `Expected pendingHandoffContext to preserve uncommitted OLD_PRE_STEER_PROMPT; got: ${lead.pendingHandoffContext}`,
  );
});

test('Finding 7: resumeWorker honors explicit accountId pins and explicit cross-computer SSH computerId pins without spilling onto Connect peers', async (t) => {
  const dir = makeTempDir('th-b2-f7-');
  const workDir = path.join(dir, 'work');
  const acctDir = path.join(dir, 'claude-pinned-profile');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(acctDir, { recursive: true });
  const tokenFile = path.join(dir, 'connect.token');
  fs.writeFileSync(tokenFile, 'f7-token\n', { mode: 0o600 });
  const peerPair = 'pair-' + '7'.repeat(32);

  let localCpu = 88;
  let sshCpu = 88;
  let peerCpu = 88;
  const connectWorkerSubmits = [];
  const localWorkerSpawns = [];

  const broker = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      const body = raw ? JSON.parse(raw) : {};
      if (req.url === '/v1/device/call' && body.op === 'status') {
        res.end(JSON.stringify({
          ok: true,
          value: {
            computers: [{
              pairId: peerPair,
              computerId: 'device-spill-peer',
              name: 'Connect-Spill-Peer',
              state: 'connected',
              folder: '/home/user/Work',
              platform: 'linux',
              allowWorkers: true,
              workAllowed: true,
              clis: ['claude'],
            }],
          },
        }));
        return;
      }
      if (req.url === '/v1/device/call' && body.op === 'probe') {
        res.end(JSON.stringify({
          ok: true,
          value: {
            platform: 'linux',
            arch: 'x64',
            cliCapabilities: { claude: true },
            resources: {
              cpuCount: 8,
              cpuBusyPercent: peerCpu,
              totalMemBytes: 16 * GiB,
              availMemBytes: 12 * GiB,
              freeDiskBytes: 100 * GiB,
            },
          },
        }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));

  const directTransport = {
    async call(_pairId, method, args = {}) {
      if (method === 'submit') {
        const cid = `fc_f7_${connectWorkerSubmits.length + 1}`;
        connectWorkerSubmits.push({ cid, contract: structuredClone(args.contract || {}) });
        return {
          contractId: cid,
          status: 'completed',
          revision: 1,
          reportedOutcome: { items: [{ text: 'RAN_ON_CONNECT_PEER' }] },
        };
      }
      if (method === 'inspect') {
        return {
          contractId: args.contractId,
          status: 'completed',
          revision: 1,
          reportedOutcome: { items: [{ text: 'RAN_ON_CONNECT_PEER' }] },
        };
      }
      return { ok: true };
    },
  };

  const hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    tesiProfile: null,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    remoteKnowledgePolicy: 'notice',
    resourceCheckIntervalMs: 50,
    remoteProbeIntervalMs: 60_000,
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', healthy: true }),
    readResources: (cid) => ({
      availableBytes: 16 * GiB,
      totalBytes: 32 * GiB,
      load1m: (cid && cid !== 'local' ? sshCpu : localCpu) > 60 ? 28.0 : 0.5,
      cores: 8,
      cpuBusyPercent: cid && cid !== 'local' ? sshCpu : localCpu,
    }),
    runImpl: async (_cmd, args) => {
      const joined = args.join(' ');
      if (joined.includes('TEHARNESS_PROBE')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            reachable: true,
            platform: 'linux',
            home: '/srv/ssh1',
            folderExists: true,
            cores: 8,
            load1m: sshCpu > 60 ? 28.0 : 0.5,
            cpuBusyPercent: sshCpu,
            totalBytes: 32 * GiB,
            availableBytes: 16 * GiB,
            clis: { claude: '/usr/bin/claude' },
          }) + '\n',
          stderr: '',
        };
      }
      return { exitCode: 0, stdout: `${Math.round(sshCpu)} 17179869184 34359738368 8 0.50\n`, stderr: '' };
    },
    spawnImpl: (cmd, args, opts) => {
      const proc = Object.assign(new EventEmitter(), {
        pid: Math.floor(30_000 + Math.random() * 40_000),
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null,
        signalCode: null,
        kill() {
          this.exitCode = 0;
          setImmediate(() => {
            this.emit('exit', 0, null);
            this.emit('close', 0, null);
          });
          return true;
        },
      });
      if (String(cmd || '').includes('ssh')) {
        setImmediate(() => {
          proc.stdout.write(JSON.stringify({
            ok: true,
            platform: 'linux',
            home: '/srv/ssh1',
            folderExists: true,
            cores: 8,
            load1m: sshCpu > 60 ? 28.0 : 0.5,
            cpuBusyPercent: sshCpu,
            totalBytes: 32 * GiB,
            availableBytes: 16 * GiB,
            clis: { claude: true },
          }) + '\n');
          proc.exitCode = 0;
          proc.emit('exit', 0, null);
          proc.emit('close', 0, null);
        });
        return proc;
      }
      localWorkerSpawns.push({ configDir: opts?.env?.CLAUDE_CONFIG_DIR || null, args: [...args] });
      proc.stdin.once('data', () => {
        proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-f7' })}\n`);
        proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sess-f7', result: 'LOCAL_PINNED_ACCOUNT_OK' })}\n`);
        proc.exitCode = 0;
        setImmediate(() => {
          proc.emit('exit', 0, null);
          proc.emit('close', 0, null);
        });
      });
      return proc;
    },
    directConnectWorkTransport: directTransport,
    connectConfig: {
      workspaceId: 'ws-f7',
      workspaceIds: ['ws-f7'],
      brokerUrl: `http://127.0.0.1:${broker.address().port}/`,
      tokenFile,
    },
  });
  const { url } = await hub.listen();
  t.after(async () => {
    try { await hub.close(); } catch {}
    broker.closeAllConnections?.();
    await new Promise((resolve) => broker.close(resolve));
    removeTempDir(dir);
  });

  // Register explicit TELogins account 'acc-pinned-1' on local and an SSH remote host 'ssh-1'.
  const addAcc = await fetch(`${url}/api/telogins`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'add',
      id: 'acc-pinned-1',
      provider: 'claude',
      label: 'Pinned Claude Account',
      computerId: 'local',
      profileDir: acctDir,
    }),
  });
  assert.equal(addAcc.status, 200);

  const sshUpsert = hub.computersStore.upsert({
    name: 'Pinned-SSH-1',
    sshTarget: 'worker@127.0.0.1',
    allowWorkers: true,
  });
  assert.equal(sshUpsert.ok, true);
  const sshId = sshUpsert.computer.id;
  hub.computersStore.probe = async () => ({
    ok: true,
    probe: {
      reachable: true,
      at: new Date().toISOString(),
      platform: 'linux',
      home: '/srv/ssh1',
      folderExists: true,
      cores: 8,
      load1m: sshCpu > 60 ? 28.0 : 0.5,
      cpuBusyPercent: sshCpu,
      totalBytes: 32 * GiB,
      availableBytes: 16 * GiB,
      clis: { claude: true },
    },
  });
  await fetch(`${url}/api/computers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'probe', id: sshId }),
  });

  await fetch(`${url}/api/computers/resources?refresh=1`);
  await fetch(`${url}/api/workspaces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'upsert',
      id: 'ws-f7',
      name: 'Pinned Worker Workspace',
      path: workDir,
      computerId: 'local',
      computers: [
        { computerId: 'local', allowWorkers: true },
        { computerId: sshId, allowWorkers: true },
        { computerId: peerPair, allowWorkers: true },
      ],
      folders: [
        { computerId: 'local', path: workDir },
        { computerId: sshId, path: '/srv/ssh1' },
        { computerId: peerPair, path: '/home/user/Work' },
      ],
    }),
  });
  await fetch(`${url}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ maxCpuPercent: 60, fleetMode: 'standard', automaticComputeManagement: true }),
  });

  const lead = (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Pin Preservation Lead',
      provider: 'claude',
      workspaceId: 'ws-f7',
      computerId: 'local',
      workspace: workDir,
    }),
  })).json()).lead;

  // 1) Park an explicitly account-pinned worker on local (88% CPU) and an explicitly SSH-targeted worker on sshId (88% CPU).
  const wAccRes = await fetch(`${url}/api/leads/${lead.id}/workers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      objective: 'Run on pinned TELogins account only',
      provider: 'claude',
      accountId: 'acc-pinned-1',
      computerId: 'local',
    }),
  });
  assert.equal(wAccRes.status, 202);
  const wAccId = (await wAccRes.json()).worker.id;

  const wSshRes = await fetch(`${url}/api/leads/${lead.id}/workers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      objective: 'Run on explicit SSH computer only',
      provider: 'claude',
      computerId: sshId,
      folder: '/srv/ssh1',
    }),
  });
  assert.equal(wSshRes.status, 202);
  const wSshId = (await wSshRes.json()).worker.id;

  // 2) Now make the Connect peer idle (10% CPU) while local and sshId remain at 88% CPU, and let resource sweeps run.
  peerCpu = 10;
  await fetch(`${url}/api/computers/resources?refresh=1`);
  await sleep(220);

  assert.equal(
    connectWorkerSubmits.length,
    0,
    `Neither explicit accountId-pinned nor explicit SSH-pinned workers may spill onto Connect peer; got ${JSON.stringify(connectWorkerSubmits)}`,
  );

  const midLead = (await (await fetch(`${url}/api/leads/${lead.id}`)).json()).lead;
  const midAcc = midLead.workers.find((w) => w.id === wAccId);
  const midSsh = midLead.workers.find((w) => w.id === wSshId);
  assert.equal(midAcc.status, 'waiting-for-resources');
  assert.equal(midAcc.computerId, 'local');
  assert.equal(midSsh.status, 'waiting-for-resources');
  assert.equal(midSsh.computerId, sshId);

  // 3) Lower local CPU to 15% and verify the account-pinned worker executes locally on acc-pinned-1's profileDir.
  localCpu = 15;
  await until(async () => {
    const l = (await (await fetch(`${url}/api/leads/${lead.id}`)).json()).lead;
    const w = l?.workers?.find((row) => row.id === wAccId);
    return w?.status === 'done' ? w : null;
  }, { label: 'account-pinned worker completion on local' });
  assert.ok(localWorkerSpawns.some((s) => s.configDir === acctDir));
  assert.equal(connectWorkerSubmits.length, 0);
});

test('Finding 11: workerRestartVerifier does not report unrecoveredWorkers when retryWorker supersedes and trims the old worker on the final pass', async () => {
  const fillers = Array.from({ length: 8 }, (_, idx) => ({
    id: `w_done_${idx}`,
    name: `Completed Worker ${idx}`,
    placement: 'connect',
    computerId: 'pair-peer',
    status: 'done',
  }));
  const oldWorker = {
    id: 'w_old',
    name: 'Interrupted Connect Worker',
    placement: 'connect',
    computerId: 'pair-peer',
    status: 'interrupted',
    interruptionReason: 'interrupted-by-restart',
    restartDispatch: { pending: true, execMode: 'live-cli', body: { objective: 'Recover me' } },
  };
  const lead = {
    id: 'lead-f11',
    workers: [...fillers, oldWorker],
  };
  const liveConnectHandles = new Map();

  const verifier = createWorkerRestartVerifier({
    getState: () => ({ execMode: 'live-cli', leads: [lead] }),
    inspectLocalWorker: () => ({ active: false, pid: null }),
    inspectConnectWorker: (id) => liveConnectHandles.get(id) || null,
    maxVerifyAttempts: 1,
    retryWorker: async (targetLead, w) => {
      const replacement = {
        id: 'w_new',
        name: 'Replacement Connect Worker',
        placement: 'connect',
        computerId: 'pair-peer',
        contractId: 'fc_recovered_1',
        status: 'running',
      };
      liveConnectHandles.set('w_new', { workerId: 'w_new', contractId: 'fc_recovered_1', cancelled: false });
      w.restartDispatch.pending = false;
      delete w.restartDispatch;
      w.supersededBy = 'w_new';
      w.connectRecoveredBy = 'w_new';
      targetLead.workers.unshift(replacement);
      // Force eviction of w_old from bounded history (e.g. >8 rows + restart cap or direct trim).
      const idx = targetLead.workers.indexOf(w);
      if (idx >= 0) targetLead.workers.splice(idx, 1);
    },
  });

  const report = await verifier.verifyAfterRestart({ trigger: 'hub-restart' });
  assert.equal(report.unrecoveredWorkers.length, 0, `Expected 0 unrecoveredWorkers, got ${JSON.stringify(report.unrecoveredWorkers)}`);
  assert.equal(report.status, 'verified');
  assert.equal(report.verifiedWorkers.length, 1);
});

test('Finding 12: TE Orch rollover and computer/account switches clear lead.connectSessions so a rolled-over Connect turn starts a fresh session', async (t) => {
  const dir = makeTempDir('th-b2-f12-');
  const tokenFile = path.join(dir, 'connect.token');
  fs.writeFileSync(tokenFile, 'f12-token\n', { mode: 0o600 });
  const peerPair = 'pair-' + 'c'.repeat(32);

  let orchMode = 'start';
  const submitted = [];
  const contracts = new Map();

  const orchServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const json = raw ? JSON.parse(raw) : {};
      res.writeHead(200, { 'content-type': 'application/json' });
      if (orchMode === 'rollover') {
        res.end(JSON.stringify({
          ok: true,
          provider: json.session?.currentProvider || 'antigravity',
          model: json.session?.currentModel || 'gemini-3.1-pro',
          effort: json.session?.currentEffort || 'high',
          freshSession: true,
          reasonCode: 'rotated_context_pressure',
        }));
        return;
      }
      res.end(JSON.stringify({
        ok: true,
        provider: 'antigravity',
        model: 'gemini-3.1-pro',
        effort: 'high',
        freshSession: json.operation === 'start',
        reasonCode: 'kept_current',
      }));
    });
  });
  await new Promise((resolve) => orchServer.listen(0, '127.0.0.1', resolve));

  const broker = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      const body = raw ? JSON.parse(raw) : {};
      if (req.url === '/v1/device/call' && body.op === 'status') {
        res.end(JSON.stringify({
          ok: true,
          value: {
            computers: [{
              pairId: peerPair,
              computerId: 'device-orch-rollover',
              name: 'Orch-Connect-Peer',
              state: 'connected',
              folder: '/home/user/Work',
              platform: 'linux',
              allowWorkers: true,
              workAllowed: true,
              clis: ['agy'],
            }],
          },
        }));
        return;
      }
      if (req.url === '/v1/device/call' && body.op === 'probe') {
        res.end(JSON.stringify({
          ok: true,
          value: {
            platform: 'linux',
            arch: 'x64',
            cliCapabilities: { gemini: true },
            providerSeats: { gemini: 'seat-alpha' },
            resources: {
              cpuCount: 8,
              cpuBusyPercent: 10,
              totalMemBytes: 16 * GiB,
              availMemBytes: 12 * GiB,
              freeDiskBytes: 100 * GiB,
            },
          },
        }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));

  let convSeq = 0;
  const directTransport = {
    async call(_pairId, method, args = {}) {
      if (method === 'submit') {
        const contract = structuredClone(args.contract || {});
        submitted.push(contract);
        const cid = `fc_f12_${submitted.length}`;
        const tid = contract.session?.threadId || `conv-rollover-${++convSeq}`;
        const rec = {
          contractId: cid,
          status: 'completed',
          revision: 1,
          sessionId: tid,
          execution: { sessionId: tid, seatKey: 'seat-alpha' },
          reportedOutcome: { items: [{ text: `REPLY_${tid}` }] },
        };
        contracts.set(cid, rec);
        return rec;
      }
      if (method === 'inspect') {
        return contracts.get(args.contractId) || { contractId: args.contractId, status: 'completed', revision: 1 };
      }
      return { ok: true };
    },
  };

  const customTeOrch = {
    enabled: true,
    buildStateTe() {
      return {
        label: 'ToolsEnabled',
        choices: [{
          id: 'orch',
          label: 'TE Orch',
          displayName: 'TE Orchestrator',
          available: true,
          unavailableReason: null,
          efforts: ['auto', 'low', 'medium', 'high', 'max', 'ultra'],
          defaultEffort: 'auto',
        }],
      };
    },
    async start(_computerId, { effort = 'auto' } = {}) {
      return {
        ok: true,
        route: { provider: 'antigravity', model: 'gemini-3.1-pro', effort: 'high' },
        te: { kind: 'orch', effort, rotations: 0, session: { turns: 0, chars: 0, errorCount: 0, consecutiveErrors: 0 } },
        source: 'hosted',
        reason: 'initial_pick',
      };
    },
    async beforeTurn() {
      return orchMode === 'rollover'
        ? { action: 'rollover', source: 'hosted', reason: 'rotated_context_pressure' }
        : { action: 'stay', source: 'hosted', reason: 'kept_current' };
    },
    onTurnSuccess() {},
    onTurnFailure() {},
    afterTurn() {},
    async onLimit() { return { action: 'wait', reason: 'none' }; },
    async onStall() { return 'inspect'; },
  };

  const hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    tesiProfile: null,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    remoteKnowledgePolicy: 'notice',
    teOrch: customTeOrch,
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'agy', healthy: true }),
    readResources: () => ({
      availableBytes: 16 * GiB,
      totalBytes: 32 * GiB,
      load1m: 0.4,
      cores: 8,
      cpuBusyPercent: 10,
    }),
    directConnectWorkTransport: directTransport,
    connectConfig: {
      workspaceId: 'ws-f12',
      workspaceIds: ['ws-f12'],
      brokerUrl: `http://127.0.0.1:${broker.address().port}/`,
      tokenFile,
    },
  });
  const { url } = await hub.listen();
  const operatorToken = readOperatorToken(dir);
  t.after(async () => {
    try { await hub.close(); } catch {}
    broker.closeAllConnections?.();
    orchServer.closeAllConnections?.();
    await new Promise((resolve) => broker.close(resolve));
    await new Promise((resolve) => orchServer.close(resolve));
    removeTempDir(dir);
  });

  const api = async (method, p, body) => {
    const r = await fetch(`${url}${p}`, {
      method,
      headers: {
        'content-type': 'application/json',
        origin: url,
        authorization: `Bearer ${operatorToken}`,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, json: await r.json() };
  };

  await api('GET', '/api/computers/resources?refresh=1');
  await api('POST', '/api/workspaces', {
    action: 'upsert',
    id: 'ws-f12',
    name: 'TE Orch Rollover Workspace',
    path: dir,
    computerId: 'local',
    computers: [
      { computerId: 'local', allowWorkers: true },
      { computerId: peerPair, allowWorkers: true },
    ],
    folders: [
      { computerId: 'local', path: dir },
      { computerId: peerPair, path: '/home/user/Work' },
    ],
  });

  const created = await api('POST', '/api/leads', {
    name: 'TE Orch Connect Lead',
    provider: 'te',
    model: 'orch',
    workspaceId: 'ws-f12',
    computerId: peerPair,
    workspace: '/home/user/Work',
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const leadId = created.json.lead.id;

  const waitReady = () => until(async () => {
    const res = await api('GET', `/api/leads/${leadId}`);
    return res.json.lead?.status === 'ready' ? res.json.lead : null;
  }, { label: 'TE Orch Connect lead ready' });

  // Turn 1 establishes conv-rollover-1 on seat-alpha in lead.connectSessions.
  orchMode = 'stay';
  await api('POST', `/api/leads/${leadId}/message`, { text: 'TURN_1_BEFORE_ROLLOVER', mode: 'ACT' });
  const after1 = await waitReady();
  assert.equal(after1.threadId, 'conv-rollover-1');

  // Turn 2 triggers TE Orch rollover: must NOT resume conv-rollover-1 from lead.connectSessions.
  orchMode = 'rollover';
  await api('POST', `/api/leads/${leadId}/message`, { text: 'TURN_2_AFTER_ROLLOVER', mode: 'ACT' });
  const after2 = await waitReady();

  assert.equal(
    submitted[1].session,
    undefined,
    `Expected rolled-over Connect turn to start a fresh session (no session.threadId), got ${JSON.stringify(submitted[1].session)}`,
  );
  assert.equal(after2.threadId, 'conv-rollover-2');
  assert.match(submitted[1].objective, /TURN_1_BEFORE_ROLLOVER/);
});

test('Finding 15a: steering after 2+ collapsed empty hub restarts rewrites "Queued to continue once. (×2)" to "Superseded by newer steer."', async (t) => {
  const dir = makeTempDir('th-b2-f15a-');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });

  let localCpu = 12;
  let holdSpawn = true;

  const makeHub = () => createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    tesiProfile: null,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', healthy: true }),
    readResources: () => ({
      availableBytes: localCpu > 60 ? GiB : 16 * GiB,
      totalBytes: 32 * GiB,
      load1m: localCpu > 60 ? 28.0 : 0.4,
      cores: 8,
      cpuBusyPercent: localCpu,
    }),
    spawnImpl: () => {
      const proc = Object.assign(new EventEmitter(), {
        pid: Math.floor(20_000 + Math.random() * 40_000),
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null,
        signalCode: null,
        kill() {
          this.exitCode = 0;
          setImmediate(() => {
            this.emit('exit', 0, null);
            this.emit('close', 0, null);
          });
          return true;
        },
      });
      proc.stdin.once('data', () => {
        if (holdSpawn) return;
        proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-15a' })}\n`);
        proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sess-15a', result: 'STEER_15A_DONE' })}\n`);
        proc.exitCode = 0;
        setImmediate(() => {
          proc.emit('exit', 0, null);
          proc.emit('close', 0, null);
        });
      });
      return proc;
    },
  });

  let hub = makeHub();
  let { url } = await hub.listen();
  t.after(async () => {
    try { await hub?.close(); } catch {}
    removeTempDir(dir);
  });

  await fetch(`${url}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ maxCpuPercent: 60 }),
  });
  const lead = (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Collapsed Restart Lead', provider: 'claude', workspace: workDir }),
  })).json()).lead;

  await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'EMPTY_TURN_INTERRUPTED_TWICE', mode: 'ACT' }),
  });

  // Restart #1
  await hub.close();
  hub = makeHub();
  ({ url } = await hub.listen());
  await until(async () => {
    const l = (await (await fetch(`${url}/api/leads/${lead.id}`)).json()).lead;
    return l?.status === 'working';
  }, { label: 'recovery turn running on restart #1' });

  // Restart #2 (produces collapsed "(×2)" notice; boot at 90% CPU so recovery stays queued)
  await hub.close();
  localCpu = 90;
  holdSpawn = false;
  hub = makeHub();
  ({ url } = await hub.listen());

  const beforeSteer = (await (await fetch(`${url}/api/leads/${lead.id}`)).json()).lead;
  const collapsedBubble = beforeSteer.messages.find((m) => m.role === 'assistant' && /\(×2\)/.test(m.text || ''));
  assert.ok(collapsedBubble, `Expected collapsed (×2) restart bubble, got ${JSON.stringify(beforeSteer.messages)}`);
  assert.match(collapsedBubble.text, /Queued to continue once\. \(×2\)/);

  const steerRes = await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'STEER_OVER_COLLAPSED_RECOVERY', busyAction: 'steer', mode: 'ACT' }),
  });
  assert.equal(steerRes.status, 200);

  const afterSteer = await until(async () => {
    const l = (await (await fetch(`${url}/api/leads/${lead.id}`)).json()).lead;
    return l?.status === 'ready' ? l : null;
  }, { label: 'steer after collapsed restart complete' });

  const updatedBubble = afterSteer.messages.find((m) => m.id === collapsedBubble.id);
  assert.ok(updatedBubble);
  assert.doesNotMatch(updatedBubble.text, /Queued to continue once\./);
  assert.match(updatedBubble.text, /Superseded by newer steer\./);
});

test('Finding 15b: shutdown publishRestartEvents falls back to store.saveSync on transient async flush error and never appends turn_lost_on_restart when state.json cannot be saved', async (t) => {
  const dir = makeTempDir('th-b2-f15b-');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const stateFile = path.join(dir, 'harness-state.json');

  const makeHub = () => createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    tesiProfile: null,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', healthy: true }),
    readResources: () => ({
      availableBytes: 16 * GiB,
      totalBytes: 32 * GiB,
      load1m: 0.4,
      cores: 8,
      cpuBusyPercent: 10,
    }),
    spawnImpl: () => {
      const proc = Object.assign(new EventEmitter(), {
        pid: Math.floor(20_000 + Math.random() * 40_000),
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null,
        signalCode: null,
        kill() {
          this.exitCode = 0;
          setImmediate(() => {
            this.emit('exit', 0, null);
            this.emit('close', 0, null);
          });
          return true;
        },
      });
      return proc;
    },
  });

  let hub = makeHub();
  let { url } = await hub.listen();
  const realRenameSync = fs.renameSync;
  const realFspOpen = fs.promises.open;
  t.after(async () => {
    fs.renameSync = realRenameSync;
    fs.promises.open = realFspOpen;
    try { await hub?.close(); } catch {}
    removeTempDir(dir);
  });

  const lead = (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Shutdown Store Guard Lead', provider: 'claude', workspace: workDir }),
  })).json()).lead;

  const r1 = await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'ACTIVE_TURN_DURING_DEGRADED_CLOSE', mode: 'ACT' }),
  });
  assert.equal(r1.status, 200);

  // Part A: Permanent state-file failure during close -> must NOT write turn_lost_on_restart against unreconciled state.json.
  fs.renameSync = (from, to) => {
    if (matchesStateFile(to, stateFile)) {
      throw Object.assign(new Error('Simulated state rename failure'), { code: 'EIO' });
    }
    return realRenameSync(from, to);
  };
  fs.promises.open = async (target, flags, mode) => {
    if (String(target).includes('harness-state.json.tmp.')) {
      throw Object.assign(new Error('Simulated async state open failure'), { code: 'EIO' });
    }
    return realFspOpen(target, flags, mode);
  };

  await assert.rejects(() => hub.close());
  hub = null;
  fs.renameSync = realRenameSync;
  fs.promises.open = realFspOpen;

  const eventsAfterFailedClose = fs.existsSync(path.join(dir, 'events.jsonl'))
    ? fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
  assert.equal(
    eventsAfterFailedClose.filter((e) => e.type === 'turn_lost_on_restart' && e.leadId === lead.id).length,
    0,
    'turn_lost_on_restart must never be appended when reconciled state.json failed to persist',
  );

  // Part B: Next hub boots, reconciles once, starts another turn, and on shutdown experiences a transient
  // initial saveSync failure + async store.flush() failure where store.saveSync(state) fallback succeeds.
  hub = makeHub();
  ({ url } = await hub.listen());
  await fetch(`${url}/api/leads/${lead.id}/interrupt`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  const r2 = await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'ACTIVE_TURN_TRANSIENT_ASYNC_FLUSH_FAIL', mode: 'ACT' }),
  });
  assert.equal(r2.status, 200);

  let failedFirstSync = false;
  fs.renameSync = (from, to) => {
    if (!failedFirstSync && matchesStateFile(to, stateFile)) {
      failedFirstSync = true;
      throw Object.assign(new Error('Transient first sync rename failure'), { code: 'EIO' });
    }
    return realRenameSync(from, to);
  };
  fs.promises.open = async (target, flags, mode) => {
    if (String(target).includes('harness-state.json.tmp.')) {
      throw Object.assign(new Error('Transient async flush open failure'), { code: 'EIO' });
    }
    return realFspOpen(target, flags, mode);
  };

  await hub.close();
  hub = null;
  fs.renameSync = realRenameSync;
  fs.promises.open = realFspOpen;

  const persisted = readHarnessState(dir).leads.find((l) => l.id === lead.id);
  assert.equal(persisted.status, 'ready');
  assert.equal(persisted.inflight, undefined);
  const finalEvents = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(finalEvents.filter((e) => e.type === 'turn_lost_on_restart' && e.leadId === lead.id).length, 2);
});
