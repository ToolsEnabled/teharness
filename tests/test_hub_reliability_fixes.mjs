import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { createHarnessServer } from '../server/teharness-server.mjs';

const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url));
const realNow = Date.now.bind(Date);
const HEALTHY_LOCAL_RESOURCES = () => ({
  availableBytes: 8 * 1024 ** 3,
  totalBytes: 16 * 1024 ** 3,
  load1m: 0.2,
  cores: 8,
  cpuBusyPercent: 10,
});

function mkTempDir(prefix = 'teharness-hub-rel-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createCleanup(t) {
  const stack = [];
  t.after(async () => {
    for (let i = stack.length - 1; i >= 0; i -= 1) {
      await stack[i]();
    }
  });
  return (fn) => { stack.push(fn); };
}

async function poll(fn, { timeoutMs = 8000, intervalMs = 25, label = 'condition' } = {}) {
  const deadline = realNow() + timeoutMs;
  while (realNow() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function makeFakeCodexSpawner(handlerForLaunch) {
  const launches = [];
  const spawnImpl = () => {
    const index = launches.length;
    const proc = Object.assign(new EventEmitter(), {
      pid: 70000 + index,
      killed: false,
      exitCode: null,
      signalCode: null,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill() {
        if (proc.exitCode !== null) return false;
        proc.killed = true;
        proc.exitCode = 0;
        proc.emit('exit', 0);
        proc.emit('close', 0);
        return true;
      },
    });
    const send = (packet) => {
      if (proc.exitCode === null) proc.stdout.write(`${JSON.stringify(packet)}\n`);
    };
    const notify = (method, params) => send({ jsonrpc: '2.0', method, params });
    const calls = [];
    const cfg = handlerForLaunch ? (handlerForLaunch(index, { proc, send, notify, calls }) || {}) : {};
    const entry = {
      index,
      proc,
      send,
      notify,
      calls,
      threadId: null,
      turnId: null,
      prompt: '',
      say: (text) => notify('item/agentMessage/delta', { delta: text }),
      finish: (text = 'Done.') => {
        notify('item/completed', { item: { id: `msg-${index}`, type: 'agentMessage', text } });
        notify('turn/completed', { turn: { id: entry.turnId || `turn-${index}`, status: 'completed' } });
      },
      failTurn: (message = '') => {
        notify('turn/completed', {
          turn: { id: entry.turnId || `turn-${index}`, status: 'failed', ...(message ? { error: { message } } : {}) },
        });
      },
    };
    launches.push(entry);

    let buf = '';
    proc.stdin.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        calls.push(msg);
        if (msg.id === undefined) continue;
        if (cfg.onRequest && cfg.onRequest(msg, entry) === true) continue;
        if (msg.method === 'initialize') {
          if (cfg.hangInitialize) continue;
          send({ id: msg.id, result: { userAgent: 'fake-codex' } });
        } else if (msg.method === 'thread/start') {
          entry.threadId = cfg.threadId || `thread-${index + 1}`;
          send({ id: msg.id, result: { thread: { id: entry.threadId } } });
        } else if (msg.method === 'thread/resume') {
          const err = typeof cfg.resumeError === 'function' ? cfg.resumeError(msg) : cfg.resumeError;
          if (err) {
            send({ id: msg.id, error: err });
          } else {
            entry.threadId = cfg.resumeId || msg.params.threadId;
            send({ id: msg.id, result: { thread: { id: entry.threadId } } });
          }
        } else if (msg.method === 'turn/start') {
          entry.turnId = `turn-${index + 1}`;
          entry.prompt = msg.params?.input?.[0]?.text || '';
          send({ id: msg.id, result: { turn: { id: entry.turnId } } });
          notify('turn/started', { threadId: entry.threadId || msg.params.threadId, turn: { id: entry.turnId } });
          if (cfg.autoFinish) setImmediate(() => entry.finish(cfg.autoFinish));
        } else if (msg.method === 'turn/steer') {
          const steerErr = typeof cfg.steerError === 'function' ? cfg.steerError(msg) : cfg.steerError;
          if (steerErr) send({ id: msg.id, error: steerErr });
          else send({ id: msg.id, result: { turnId: entry.turnId } });
        } else {
          send({ id: msg.id, result: {} });
        }
      }
    });
    return proc;
  };
  return { spawnImpl, launches };
}

async function startFakeConnectBroker({
  devices,
  onSubmit,
  onInspect,
  onCancel,
} = {}) {
  const tokenDir = mkTempDir('teharness-broker-');
  const tokenFile = path.join(tokenDir, 'bridge.token');
  const token = 'test-broker-secret-token-0001';
  fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });

  const calls = [];
  const contracts = new Map();
  const openStreams = new Set();
  let seq = 0;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const auth = req.headers.authorization || '';
      if (auth !== `Bearer ${token}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
        return;
      }
      const respond = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      const { op, pairId, params = {} } = body;
      if (req.url === '/v1/device/events') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write('\n');
        openStreams.add(res);
        return;
      }
      if (req.url === '/v1/device/call' && (op === 'mcp.frame' || op === 'mcp.close')) {
        return respond(200, { ok: true, value: {} });
      }
      if (req.url === '/v1/device/call') {
        if (op === 'status') {
          return respond(200, { ok: true, value: { computers: Object.values(devices || {}) } });
        }
        if (op === 'probe') {
          const dev = devices?.[pairId];
          if (!dev) return respond(404, { ok: false, error: 'device_not_found' });
          return respond(200, { ok: true, value: { ...dev, available: dev.state !== 'offline' } });
        }
        if (op === 'work') {
          calls.push({ pairId, method: params.method, args: params.args });
          if (params.method === 'submit') {
            if (onSubmit) {
              const handled = onSubmit(params, { respond, contracts, nextId: () => `ct_${++seq}` });
              if (handled === true) return;
            }
            const cid = `ct_${++seq}`;
            const rec = {
              contractId: cid,
              status: 'completed',
              revision: 2,
              reportedOutcome: { items: [{ text: 'CONNECT_OK' }] },
              checkedOutcome: { status: 'verified', summary: 'CONNECT_OK' },
            };
            contracts.set(cid, rec);
            return respond(200, { ok: true, value: { disposition: 'submitted', contract: { contractId: cid, status: 'in_progress', revision: 1 } } });
          }
          if (params.method === 'inspect') {
            if (onInspect) {
              const handled = onInspect(params, { respond, contracts });
              if (handled === true) return;
            }
            const rec = contracts.get(params.args?.contractId);
            return respond(200, { ok: true, value: rec || { status: 'in_progress', revision: 1 } });
          }
          if (params.method === 'cancel') {
            if (onCancel) onCancel(params);
            const rec = contracts.get(params.args?.contractId);
            if (rec) rec.status = 'cancelled';
            return respond(200, { ok: true, value: { cancelled: true } });
          }
        }
      }
      return respond(404, { ok: false, error: 'not_found' });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    brokerUrl: `http://127.0.0.1:${port}`,
    tokenFile,
    calls,
    contracts,
    async close() {
      for (const s of openStreams) { try { s.end(); } catch {} }
      try { server.closeAllConnections?.(); } catch {}
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(tokenDir, { recursive: true, force: true });
    },
  };
}

test('1. finishClose exits quickly with open keep-alive HTTP socket and live SSE client', async (t) => {
  const defer = createCleanup(t);
  const dir = mkTempDir('teharness-close-fast-');
  defer(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harness = createHarnessServer({
    stateDir: dir,
    host: '127.0.0.1',
    port: 0,
    execMode: 'preview',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    localLlmUrl: 'http://127.0.0.1:1',
    shutdownHttpGraceMs: 120,
    shutdownStepTimeoutMs: 250,
  });
  const { url } = await harness.listen();
  const parsed = new URL(url);

  const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 4 });
  defer(() => keepAliveAgent.destroy());
  await new Promise((resolve, reject) => {
    const req = http.request({ hostname: parsed.hostname, port: parsed.port, path: '/api/health', agent: keepAliveAgent }, (res) => {
      res.resume();
      res.on('end', resolve);
    });
    req.on('error', reject);
    req.end();
  });

  let sseConnected = false;
  const sseReq = http.get({ hostname: parsed.hostname, port: parsed.port, path: '/api/events' }, (res) => {
    sseConnected = res.statusCode === 200;
    res.on('data', () => {});
  });
  sseReq.on('error', () => {});
  defer(() => { try { sseReq.destroy(); } catch {} });
  await poll(() => sseConnected, { label: 'SSE stream open' });

  const startedAt = realNow();
  await harness.close();
  const elapsedMs = realNow() - startedAt;
  assert.ok(elapsedMs < 3000, `Expected fast bounded close (<3000ms), took ${elapsedMs}ms`);
  const saved = JSON.parse(fs.readFileSync(harness.stateFile, 'utf8'));
  assert.ok(Array.isArray(saved.leads), 'State file persisted cleanly before shutdown');
});

test('2. Codex CODEX_THREAD_RESUME_REJECTED recovers onto a fresh thread even during watchdog recovery', async (t) => {
  const defer = createCleanup(t);
  const dir = mkTempDir('teharness-codex-resume-rec-');
  defer(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  let fakeNow = Date.now();
  const dateMock = t.mock.method(Date, 'now', () => fakeNow);

  const fake = makeFakeCodexSpawner((index) => {
    if (index === 0) return { threadId: 'thread-stale-1' };
    if (index === 1) return { resumeError: { code: -32602, message: 'no rollout found for thread id thread-stale-1' } };
    if (index === 2) return { threadId: 'thread-fresh-2' };
    return {};
  });

  const harness = createHarnessServer({
    stateDir: dir,
    host: '127.0.0.1',
    port: 0,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    localLlmUrl: 'http://127.0.0.1:1',
    readResources: HEALTHY_LOCAL_RESOURCES,
    readProcessTreeActivity: () => ({ cpuTicks: 7, identity: 'codex', hasLiveChildren: false }),
    spawnImpl: fake.spawnImpl,
    detectCliOnPath: (bin) => ({ installed: bin === 'codex' }),
  });
  defer(() => harness.close());
  defer(() => dateMock.mock.restore());
  const { url } = await harness.listen();
  const originHeaders = { 'content-type': 'application/json', origin: url };

  const created = await fetch(`${url}/api/leads`, {
    method: 'POST', headers: originHeaders,
    body: JSON.stringify({ name: 'Codex Recovery Lead', provider: 'codex', workspace: dir, mode: 'ACT' }),
  }).then((r) => r.json());
  const leadId = created.lead.id;

  await fetch(`${url}/api/leads/${leadId}/message`, {
    method: 'POST', headers: originHeaders,
    body: JSON.stringify({ text: 'Build feature alpha cleanly' }),
  });
  const first = await poll(() => fake.launches[0]?.turnId && fake.launches[0], { label: 'initial codex turn' });
  first.say('Started step 1.');
  await fetch(`${url}/api/doctor/diagnose`, { method: 'POST', headers: originHeaders, body: '{}' });

  // Advance clock past default 15-minute stallThresholdSec (900s) and invoke Doctor diagnose.
  fakeNow += 905_000;
  await fetch(`${url}/api/doctor/diagnose`, { method: 'POST', headers: originHeaders, body: '{}' });

  // Launch 1 receives thread/resume rejection (no rollout found); Launch 2 must open a fresh thread/start.
  const replacement = await poll(() => fake.launches[2]?.turnId && fake.launches[2], {
    label: `fresh replacement codex thread (launches=${fake.launches.length})`,
  });
  assert.ok(fake.launches[1].calls.some((c) => c.method === 'thread/resume' && c.params.threadId === 'thread-stale-1'));
  assert.ok(replacement.calls.some((c) => c.method === 'thread/start'), 'Must open a fresh Codex thread');
  assert.match(replacement.prompt, /Build feature alpha cleanly/);
  replacement.finish('Finished on fresh thread.');

  const lead = await poll(async () => {
    const st = await fetch(`${url}/api/state`).then((r) => r.json());
    const l = st.leads.find((x) => x.id === leadId);
    return l?.status === 'ready' ? l : null;
  }, { label: 'recovered lead ready' });

  assert.equal(lead.cliSession?.threadId, 'thread-fresh-2', 'Dead threadId must be replaced by fresh threadId');
  assert.ok(lead.workers[0].logs.includes('[live-cli] the saved conversation could not be resumed; continued in a new one'));
});

test('3. Failed worker without fallbackNote emits failed receipt (never completed ✓)', async (t) => {
  const defer = createCleanup(t);
  const dir = mkTempDir('teharness-failed-receipt-');
  defer(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const fake = makeFakeCodexSpawner(() => ({}));
  const harness = createHarnessServer({
    stateDir: dir,
    host: '127.0.0.1',
    port: 0,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    localLlmUrl: 'http://127.0.0.1:1',
    readResources: HEALTHY_LOCAL_RESOURCES,
    spawnImpl: fake.spawnImpl,
    detectCliOnPath: (bin) => ({ installed: bin === 'codex' }),
  });
  defer(() => harness.close());
  const { url } = await harness.listen();
  const originHeaders = { 'content-type': 'application/json', origin: url };

  const created = await fetch(`${url}/api/leads`, {
    method: 'POST', headers: originHeaders,
    body: JSON.stringify({ name: 'Fail Receipt Lead', provider: 'codex', workspace: dir, mode: 'ACT' }),
  }).then((r) => r.json());
  const leadId = created.lead.id;

  await fetch(`${url}/api/leads/${leadId}/message`, {
    method: 'POST', headers: originHeaders,
    body: JSON.stringify({ text: 'Run failing check' }),
  });
  const run = await poll(() => fake.launches[0]?.turnId && fake.launches[0], { label: 'codex launch' });
  run.failTurn('');

  const lead = await poll(async () => {
    const st = await fetch(`${url}/api/state`).then((r) => r.json());
    const l = st.leads.find((x) => x.id === leadId);
    return l?.status === 'ready' ? l : null;
  }, { label: 'failed turn settled' });

  const worker = lead.workers[0];
  assert.equal(worker.status, 'failed');
  assert.ok(!worker.checks.includes('verified ✓'), 'Failed worker must not have verified ✓ check');
  assert.ok(!worker.logs.some((line) => /completed in .*✓/.test(line)), `Failed worker must never log completed ✓: ${JSON.stringify(worker.logs)}`);
  assert.ok(worker.logs.some((line) => /failed in .*✗/.test(line)), `Expected failed receipt log, got: ${JSON.stringify(worker.logs)}`);
});

test('4. Connect READ turn falls back cleanly when legacy remote peer rejects access="read-only" with FLEET_V5_SCOPE_INVALID', async (t) => {
  const defer = createCleanup(t);
  const dir = mkTempDir('teharness-connect-ro-');
  defer(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const winPair = 'pair-11111111111111111111111111111111';
  const submitContracts = [];
  const broker = await startFakeConnectBroker({
    devices: {
      [winPair]: {
        pairId: winPair,
        name: 'WORKSTATION-WIN',
        state: 'connected',
        allowWorkers: true,
        workAllowed: true,
        folder: 'C:\\Users\\user\\Work',
        platform: 'win32',
        arch: 'x64',
        cliCapabilities: { claude: true, codex: true, grok: true, gemini: true },
        resources: { cpuCount: 16, cpuBusyPercent: 8, totalMemBytes: 32e9, availMemBytes: 24e9, freeDiskBytes: 200e9 },
      },
    },
    onSubmit(params, { respond, contracts, nextId }) {
      const c = params.args?.contract;
      submitContracts.push({ key: params.args?.idempotencyKey, access: c?.scope?.access, rules: c?.rules, prompt: c?.scope?.prompt });
      if (c?.scope?.access === 'read-only') {
        respond(400, {
          ok: false,
          code: 'FLEET_V5_SCOPE_INVALID',
          error: 'FLEET_V5_SCOPE_INVALID: scope must be descriptive text or the native {mode:"folder",access:"read-write",folder,prompt} shape.',
        });
        return true;
      }
      const cid = nextId();
      contracts.set(cid, {
        contractId: cid,
        status: 'completed',
        revision: 2,
        reportedOutcome: { items: [{ text: 'LEGACY_RO_FALLBACK_OK' }] },
        checkedOutcome: { status: 'verified', summary: 'LEGACY_RO_FALLBACK_OK' },
      });
      respond(200, { ok: true, value: { disposition: 'submitted', contract: { contractId: cid, status: 'in_progress', revision: 1 } } });
      return true;
    },
  });
  defer(() => broker.close());

  const harness = createHarnessServer({
    stateDir: dir,
    host: '127.0.0.1',
    port: 0,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    localLlmUrl: 'http://127.0.0.1:1',
    readResources: HEALTHY_LOCAL_RESOURCES,
    connectConfig: { brokerUrl: broker.brokerUrl, tokenFile: broker.tokenFile, localName: 'LOCAL-LAPTOP' },
  });
  defer(() => harness.close());
  const { url } = await harness.listen();
  const originHeaders = { 'content-type': 'application/json', origin: url };

  await fetch(`${url}/api/computers/resources?refresh=1`).then((r) => r.json());
  const wsRes = await fetch(`${url}/api/workspaces`, {
    method: 'POST', headers: originHeaders,
    body: JSON.stringify({
      action: 'upsert',
      id: 'ws-win-ro',
      name: 'WinRO',
      computerId: winPair,
      computers: [{ computerId: winPair, allowWorkers: true }],
      isolationMode: 'standard',
      knowledgeMode: 'host',
    }),
  });
  assert.equal(wsRes.status, 200);
  const spawnRes = await fetch(`${url}/api/leads`, {
    method: 'POST', headers: originHeaders,
    body: JSON.stringify({ name: 'ReadOnly Win', workspaceId: 'ws-win-ro', computerId: winPair, provider: 'claude', mode: 'READ' }),
  });
  assert.equal(spawnRes.status, 201);
  const spawned = await spawnRes.json();
  const leadId = spawned.lead.id;

  const msgRes = await fetch(`${url}/api/leads/${leadId}/message`, {
    method: 'POST', headers: originHeaders,
    body: JSON.stringify({ text: 'Inspect files read-only', mode: 'READ' }),
  });
  assert.equal(msgRes.status, 200);

  const lead = await poll(async () => {
    const st = await fetch(`${url}/api/state`).then((r) => r.json());
    const l = st.leads.find((x) => x.id === leadId);
    return l?.status === 'ready' && l.messages.length >= 2 ? l : null;
  }, { label: 'connect READ turn completed' });

  assert.equal(submitContracts.length, 2, 'Expected initial read-only attempt + 1 legacy fallback attempt');
  assert.equal(submitContracts[0].access, 'read-only');
  assert.equal(submitContracts[1].access, 'read-write');
  assert.ok(submitContracts[1].key.endsWith('-rw'), 'Retry must use distinct idempotencyKey');
  assert.ok(submitContracts[1].rules?.read_only, 'Fallback must preserve read_only rule');
  assert.match(submitContracts[1].prompt, /read-only/i, 'Fallback must preserve read-only prompt');
  assert.match(lead.messages.at(-1).text, /LEGACY_RO_FALLBACK_OK/);
});

test('5a. Dual SSH + Connect routes to one physical host unify with conservative CPU admission', async (t) => {
  const defer = createCleanup(t);
  const dir = mkTempDir('teharness-host-dedup-');
  defer(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const connPair = 'pair-33333333333333333333333333333333';
  const offlinePair = 'pair-44444444444444444444444444444444';
  const broker = await startFakeConnectBroker({
    devices: {
      [connPair]: {
        pairId: connPair,
        name: 'Build-Box-01',
        state: 'connected',
        allowWorkers: true,
        workAllowed: true,
        folder: '/srv/user/work',
        platform: 'linux',
        arch: 'x64',
        cliCapabilities: { claude: true, codex: true },
        resources: { cpuCount: 8, cpuBusyPercent: 88, load1m: 6.4, totalMemBytes: 32e9, availMemBytes: 12e9, freeDiskBytes: 100e9 },
      },
      [offlinePair]: {
        pairId: offlinePair,
        name: 'Offline-Box-02',
        state: 'offline',
        allowWorkers: true,
        workAllowed: true,
        folder: '/srv/user/work',
        platform: 'linux',
        arch: 'x64',
      },
    },
  });
  defer(() => broker.close());

  const harness = createHarnessServer({
    stateDir: dir,
    host: '127.0.0.1',
    port: 0,
    execMode: 'preview',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    localLlmUrl: 'http://127.0.0.1:1',
    readResources: HEALTHY_LOCAL_RESOURCES,
    connectConfig: { brokerUrl: broker.brokerUrl, tokenFile: broker.tokenFile, localName: 'LOCAL-LAPTOP' },
  });
  defer(() => harness.close());
  const { url } = await harness.listen();
  const originHeaders = { 'content-type': 'application/json', origin: url };

  const added1 = harness.computersStore.upsert({
    name: 'Build-Box-01',
    sshTarget: 'build-box',
    allowWorkers: true,
  });
  assert.equal(added1.ok, true);
  const added2 = harness.computersStore.upsert({
    name: 'Offline-Box-02',
    sshTarget: 'offline-box',
    allowWorkers: true,
  });
  assert.equal(added2.ok, true);

  const savedComputers = JSON.parse(fs.readFileSync(harness.computersStore.filePath, 'utf8'));
  const probeAt = new Date(Date.now() + 1000).toISOString();
  for (const c of savedComputers.computers || savedComputers) {
    if (c.id === added1.computer.id) {
      c.probe = {
        at: probeAt,
        reachable: true,
        resources: { availableBytes: 24e9, totalBytes: 32e9, load1m: 0.5, cores: 8, cpuBusyPercent: 18 },
      };
    } else if (c.id === added2.computer.id) {
      c.probe = {
        at: probeAt,
        reachable: true,
        resources: { availableBytes: 24e9, totalBytes: 32e9, load1m: 0.2, cores: 8, cpuBusyPercent: 10 },
      };
    }
  }
  fs.writeFileSync(harness.computersStore.filePath, JSON.stringify(savedComputers, null, 2));
  harness.computersStore.reload();

  await fetch(`${url}/api/computers/resources?refresh=1`).then((r) => r.json());
  await fetch(`${url}/api/settings`, {
    method: 'POST', headers: originHeaders,
    body: JSON.stringify({ maxCpuPercent: 75 }),
  });
  await fetch(`${url}/api/workspaces`, {
    method: 'POST', headers: originHeaders,
    body: JSON.stringify({
      action: 'upsert',
      id: 'ws-shared',
      name: 'SharedWS',
      computerId: connPair,
      computers: [
        { computerId: connPair, allowWorkers: true },
        { computerId: added1.computer.id, allowWorkers: true },
        { computerId: offlinePair, allowWorkers: true },
      ],
    }),
  });

  const st = await fetch(`${url}/api/state`).then((r) => r.json());
  const buildRows = st.launchStatus.computers.filter((c) => c.name === 'Build-Box-01');
  assert.equal(buildRows.length, 1, `Expected Build-Box-01 deduplicated to 1 row, got: ${JSON.stringify(buildRows)}`);
  assert.equal(buildRows[0].id, connPair);
  assert.ok(buildRows[0].aliases?.includes(added1.computer.id), 'Unified row records collapsed SSH alias');
  assert.equal(buildRows[0].cpuPercent, 88, 'Must report conservative max CPU (88% over stale 18%)');
  assert.equal(buildRows[0].admission[''].ok, false, 'CPU-blocked machine must stay blocked');
  assert.equal(buildRows[0].admission['ws-shared'].ok, false, 'Workspace admission must also block');

  const offlineConnRow = st.launchStatus.computers.find((c) => c.id === offlinePair);
  if (offlineConnRow) assert.equal(offlineConnRow.status, 'offline');

  await fetch(`${url}/api/workspaces`, {
    method: 'POST', headers: originHeaders,
    body: JSON.stringify({
      action: 'upsert',
      id: 'ws-ssh-only',
      name: 'SshOnlyWS',
      computerId: added1.computer.id,
      computers: [{ computerId: added1.computer.id, allowWorkers: true }],
    }),
  });
  const st2 = await fetch(`${url}/api/state`).then((r) => r.json());
  const sshRow = st2.launchStatus.computers.find((c) => c.id === added1.computer.id);
  assert.ok(sshRow, 'SSH-only workspace retains SSH route row');
  assert.equal(sshRow.cpuPercent, 88, 'SSH route must NOT bypass conservative 88% CPU reading');
  assert.equal(sshRow.admission['ws-ssh-only'].ok, false, 'SSH route must be CPU-blocked');
});

test('5b. lead.status stays synchronized with waiting-for-sign-in across turn finish, restart, and interrupt', async (t) => {
  const defer = createCleanup(t);
  const dir = mkTempDir('teharness-signin-status-');
  defer(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const fake = makeFakeCodexSpawner(() => ({
    autoFinish: 'Please log in first.\n[TEHarness sign-in: example.test]',
  }));

  const harness = createHarnessServer({
    stateDir: dir,
    host: '127.0.0.1',
    port: 0,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    localLlmUrl: 'http://127.0.0.1:1',
    readResources: HEALTHY_LOCAL_RESOURCES,
    signInBrowser: async () => ({ state: 'waiting', reason: 'login_required', site: 'example.test' }),
    spawnImpl: fake.spawnImpl,
    detectCliOnPath: (bin) => ({ installed: bin === 'codex' }),
  });
  defer(() => harness.close());
  const { url } = await harness.listen();
  const originHeaders = { 'content-type': 'application/json', origin: url };

  const created = await fetch(`${url}/api/leads`, {
    method: 'POST', headers: originHeaders,
    body: JSON.stringify({ name: 'SignIn Status Lead', provider: 'codex', workspace: dir, mode: 'ACT' }),
  }).then((r) => r.json());
  const leadId = created.lead.id;

  await fetch(`${url}/api/leads/${leadId}/message`, {
    method: 'POST', headers: originHeaders,
    body: JSON.stringify({ text: 'Check my account on example.test' }),
  });

  const waitingLead = await poll(async () => {
    const st = await fetch(`${url}/api/state`).then((r) => r.json());
    const l = st.leads.find((x) => x.id === leadId);
    const last = l?.messages?.[l.messages.length - 1];
    return last?.role === 'assistant' && last.streaming === false ? l : null;
  }, { label: 'sign-in blocker settled' });

  assert.equal(waitingLead.workers[0].status, 'waiting-for-sign-in');
  assert.equal(waitingLead.messages.at(-1).contract.status, 'waiting-for-sign-in');
  assert.equal(waitingLead.status, 'waiting-for-sign-in', 'lead.status must match waiting-for-sign-in');
  await harness.close();

  const disk = JSON.parse(fs.readFileSync(harness.stateFile, 'utf8'));
  disk.leads.find((x) => x.id === leadId).status = 'ready';
  fs.writeFileSync(harness.stateFile, JSON.stringify(disk));

  const reopened = createHarnessServer({
    stateDir: dir,
    host: '127.0.0.1',
    port: 0,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    localLlmUrl: 'http://127.0.0.1:1',
    readResources: HEALTHY_LOCAL_RESOURCES,
    signInBrowser: async () => ({ state: 'waiting', reason: 'login_required', site: 'example.test' }),
    spawnImpl: fake.spawnImpl,
    detectCliOnPath: (bin) => ({ installed: bin === 'codex' }),
  });
  defer(() => reopened.close());
  const { url: url2 } = await reopened.listen();
  const st2 = await fetch(`${url2}/api/state`).then((r) => r.json());
  assert.equal(st2.leads.find((x) => x.id === leadId).status, 'waiting-for-sign-in', 'Startup must reconcile waiting-for-sign-in lead status');

  await fetch(`${url2}/api/leads/${leadId}/interrupt`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: url2 }, body: '{}',
  });
  const st3 = await fetch(`${url2}/api/state`).then((r) => r.json());
  assert.equal(st3.leads.find((x) => x.id === leadId).status, 'ready');
});

test('6. Pre-turn_accepted CLI hang hits providerWaitTimeout instead of hanging forever', async (t) => {
  const defer = createCleanup(t);
  const dir = mkTempDir('teharness-pre-accept-wait-');
  defer(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  let fakeNow = Date.now();
  const dateMock = t.mock.method(Date, 'now', () => fakeNow);

  const fake = makeFakeCodexSpawner(() => ({ hangInitialize: true }));

  const harness = createHarnessServer({
    stateDir: dir,
    host: '127.0.0.1',
    port: 0,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    localLlmUrl: 'http://127.0.0.1:1',
    readResources: HEALTHY_LOCAL_RESOURCES,
    spawnImpl: fake.spawnImpl,
    detectCliOnPath: (bin) => ({ installed: bin === 'codex' }),
  });
  defer(() => harness.close());
  defer(() => dateMock.mock.restore());
  const { url } = await harness.listen();
  const originHeaders = { 'content-type': 'application/json', origin: url };

  await fetch(`${url}/api/doctor/policy`, {
    method: 'POST', headers: originHeaders,
    body: JSON.stringify({ providerWaitTimeoutSec: 300 }),
  });

  const created = await fetch(`${url}/api/leads`, {
    method: 'POST', headers: originHeaders,
    body: JSON.stringify({ name: 'Hung Startup Lead', provider: 'codex', workspace: dir, mode: 'ACT' }),
  }).then((r) => r.json());
  const leadId = created.lead.id;

  await fetch(`${url}/api/leads/${leadId}/message`, {
    method: 'POST', headers: originHeaders,
    body: JSON.stringify({ text: 'Hello startup hang' }),
  });
  await poll(() => fake.launches[0]?.calls.some((c) => c.method === 'initialize'), { label: 'codex initialize sent' });

  fakeNow += 120_000;
  const mid = await fetch(`${url}/api/doctor/diagnose`, { method: 'POST', headers: originHeaders, body: '{}' }).then((r) => r.json());
  assert.ok(mid.doctor.checks.waitingForProvider.some((w) => w.leadId === leadId), 'Pre-turn_accepted hang must be visible to Doctor');

  fakeNow += 200_000;
  await fetch(`${url}/api/doctor/diagnose`, { method: 'POST', headers: originHeaders, body: '{}' });

  const settled = await poll(async () => {
    const st = await fetch(`${url}/api/state`).then((r) => r.json());
    const l = st.leads.find((x) => x.id === leadId);
    return l?.status === 'ready' ? l : null;
  }, { label: 'pre-accept hang stopped by providerWaitTimeout' });

  assert.equal(fake.launches[0].proc.killed, true);
  assert.ok(settled.messages.at(-1).providerWaitTimeout, 'Message records providerWaitTimeout');
});

test('7. Repeated stderr noise cannot indefinitely reset lastActivityAt and stall watchdog still fires', async (t) => {
  const defer = createCleanup(t);
  const dir = mkTempDir('teharness-stderr-stall-');
  defer(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  let fakeNow = Date.now();
  const dateMock = t.mock.method(Date, 'now', () => fakeNow);

  const fake = makeFakeCodexSpawner(() => ({}));
  const harness = createHarnessServer({
    stateDir: dir,
    host: '127.0.0.1',
    port: 0,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    localLlmUrl: 'http://127.0.0.1:1',
    readResources: HEALTHY_LOCAL_RESOURCES,
    readProcessTreeActivity: () => ({ cpuTicks: 7, identity: 'codex', hasLiveChildren: false }),
    spawnImpl: fake.spawnImpl,
    detectCliOnPath: (bin) => ({ installed: bin === 'codex' }),
  });
  defer(() => harness.close());
  defer(() => dateMock.mock.restore());
  const { url } = await harness.listen();
  const originHeaders = { 'content-type': 'application/json', origin: url };

  await fetch(`${url}/api/doctor/policy`, {
    method: 'POST', headers: originHeaders,
    body: JSON.stringify({ resumeStalledLeads: false }),
  });

  const created = await fetch(`${url}/api/leads`, {
    method: 'POST', headers: originHeaders,
    body: JSON.stringify({ name: 'Stderr Noise Lead', provider: 'codex', workspace: dir, mode: 'ACT' }),
  }).then((r) => r.json());
  const leadId = created.lead.id;

  await fetch(`${url}/api/leads/${leadId}/message`, {
    method: 'POST', headers: originHeaders,
    body: JSON.stringify({ text: 'Run work' }),
  });
  const first = await poll(() => fake.launches[0]?.turnId && fake.launches[0], { label: 'codex turn started' });
  first.say('Initial output');
  await fetch(`${url}/api/doctor/diagnose`, { method: 'POST', headers: originHeaders, body: '{}' });

  fakeNow += 5000;
  first.proc.stderr.write('Warning: stderr noise tick 1\n');
  await new Promise((r) => setTimeout(r, 20));
  fakeNow += 860_000;
  first.proc.stderr.write('Warning: stderr noise tick 2\n');
  await new Promise((r) => setTimeout(r, 20));
  fakeNow += 60_000;
  await fetch(`${url}/api/doctor/diagnose`, { method: 'POST', headers: originHeaders, body: '{}' });

  const stopped = await poll(async () => {
    const st = await fetch(`${url}/api/state`).then((r) => r.json());
    const l = st.leads.find((x) => x.id === leadId);
    return l?.status === 'ready' ? l : null;
  }, { label: 'stderr-only lead stalled and stopped' });

  assert.equal(first.proc.killed, true, 'Repeated stderr chatter must not keep stalled CLI alive forever');
  assert.match(stopped.messages.at(-1).text, /Lead Doctor stopped this turn after .* without activity/);
});

test('8. connectRun exposes cancel to Doctor and stops silently stalled remote Connect turns', async (t) => {
  const defer = createCleanup(t);
  const dir = mkTempDir('teharness-connect-doctor-');
  defer(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  let clockOffsetMs = 0;
  const dateMock = t.mock.method(Date, 'now', () => realNow() + clockOffsetMs);

  const winPair = 'pair-55555555555555555555555555555555';
  const cancelledIds = [];
  let inspectCount = 0;
  const broker = await startFakeConnectBroker({
    devices: {
      [winPair]: {
        pairId: winPair,
        name: 'STALL-BOX',
        state: 'connected',
        allowWorkers: true,
        workAllowed: true,
        folder: 'C:\\Users\\user\\Work',
        platform: 'win32',
        arch: 'x64',
        cliCapabilities: { claude: true, codex: true },
        resources: { cpuCount: 8, cpuBusyPercent: 5, totalMemBytes: 32e9, availMemBytes: 24e9, freeDiskBytes: 100e9 },
      },
    },
    onSubmit(params, { respond, contracts, nextId }) {
      const cid = nextId();
      contracts.set(cid, { contractId: cid, status: 'in_progress', revision: 1 });
      respond(200, { ok: true, value: { disposition: 'submitted', contract: { contractId: cid, status: 'in_progress', revision: 1 } } });
      return true;
    },
    onInspect(params, { respond }) {
      inspectCount += 1;
      if (inspectCount > 1) {
        respond(504, { ok: false, error: 'peer_unreachable' });
        return true;
      }
      respond(200, { ok: true, value: { contractId: params.args?.contractId, status: 'in_progress', revision: 1 } });
      return true;
    },
    onCancel(params) {
      cancelledIds.push(params.args?.contractId);
    },
  });
  defer(() => broker.close());

  const harness = createHarnessServer({
    stateDir: dir,
    host: '127.0.0.1',
    port: 0,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    localLlmUrl: 'http://127.0.0.1:1',
    readResources: HEALTHY_LOCAL_RESOURCES,
    connectConfig: { brokerUrl: broker.brokerUrl, tokenFile: broker.tokenFile, localName: 'LOCAL-LAPTOP' },
  });
  defer(() => harness.close());
  defer(() => dateMock.mock.restore());
  const { url } = await harness.listen();
  const originHeaders = { 'content-type': 'application/json', origin: url };

  await fetch(`${url}/api/computers/resources?refresh=1`).then((r) => r.json());
  await fetch(`${url}/api/workspaces`, {
    method: 'POST', headers: originHeaders,
    body: JSON.stringify({
      action: 'upsert',
      id: 'ws-stall',
      name: 'StallWS',
      computerId: winPair,
      computers: [{ computerId: winPair, allowWorkers: true }],
    }),
  });
  const spawnRes = await fetch(`${url}/api/leads`, {
    method: 'POST', headers: originHeaders,
    body: JSON.stringify({ name: 'Connect Stall Lead', workspaceId: 'ws-stall', computerId: winPair, provider: 'claude', mode: 'ACT' }),
  });
  assert.equal(spawnRes.status, 201);
  const created = await spawnRes.json();
  const leadId = created.lead.id;

  await fetch(`${url}/api/leads/${leadId}/message`, {
    method: 'POST', headers: originHeaders,
    body: JSON.stringify({ text: 'Run stalled remote turn' }),
  });
  await poll(() => inspectCount >= 1, { label: 'connect turn accepted and polling' });
  await new Promise((r) => setTimeout(r, 50));

  await fetch(`${url}/api/doctor/policy`, {
    method: 'POST', headers: originHeaders,
    body: JSON.stringify({ autoHeal: false, stallThresholdSec: 300 }),
  });
  // Advance past Doctor stallThresholdSec (300s) & remoteAliveAt window (60s), while below remoteFallbackSec (600s)
  // so Doctor — not the Connect fallback timeout — detects and cancels the stalled remote turn.
  clockOffsetMs += 400_000;
  const diagDetect = await fetch(`${url}/api/doctor/diagnose`, { method: 'POST', headers: originHeaders, body: '{}' }).then((r) => r.json());
  assert.ok(diagDetect.doctor.checks.stalledLeads.includes(leadId), 'Doctor must detect stalled connectRun');
  await fetch(`${url}/api/doctor/policy`, {
    method: 'POST', headers: originHeaders,
    body: JSON.stringify({ autoHeal: true, resumeStalledLeads: false }),
  });
  await fetch(`${url}/api/doctor/diagnose`, { method: 'POST', headers: originHeaders, body: '{}' }).then((r) => r.json());

  const settled = await poll(async () => {
    const st = await fetch(`${url}/api/state`).then((r) => r.json());
    const l = st.leads.find((x) => x.id === leadId);
    return l?.status === 'ready' ? l : null;
  }, { label: 'stalled connect lead stopped' });

  assert.ok(cancelledIds.length >= 1, 'Doctor cancel must cancel the remote Connect contract');
  assert.equal(settled.status, 'ready');
});

test('9. Rejected user steer during route/placement change force-steers cleanly instead of dropping as refused', async (t) => {
  const defer = createCleanup(t);
  const dir = mkTempDir('teharness-steer-never-drop-');
  defer(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  let resolveSteerReject = null;
  const fake = makeFakeCodexSpawner((index) => {
    if (index === 0) {
      return {
        onRequest(msg, entry) {
          if (msg.method === 'turn/steer') {
            resolveSteerReject = () => entry.send({ id: msg.id, error: { code: -32602, message: 'turn already ended' } });
            return true;
          }
          return false;
        },
      };
    }
    return { autoFinish: 'Queued steer executed cleanly.' };
  });

  const harness = createHarnessServer({
    stateDir: dir,
    host: '127.0.0.1',
    port: 0,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    localLlmUrl: 'http://127.0.0.1:1',
    readResources: HEALTHY_LOCAL_RESOURCES,
    spawnImpl: fake.spawnImpl,
    detectCliOnPath: (bin) => ({ installed: bin === 'codex' }),
  });
  defer(() => harness.close());
  const { url } = await harness.listen();
  const originHeaders = { 'content-type': 'application/json', origin: url };

  const wsBDir = mkTempDir('teharness-ws-b-');
  defer(() => fs.rmSync(wsBDir, { recursive: true, force: true }));
  await fetch(`${url}/api/workspaces`, {
    method: 'POST', headers: originHeaders,
    body: JSON.stringify({
      action: 'upsert',
      id: 'ws-second',
      name: 'SecondWS',
      computerId: 'local',
      path: wsBDir,
      computers: [{ computerId: 'local', allowWorkers: true }],
    }),
  });

  const created = await fetch(`${url}/api/leads`, {
    method: 'POST', headers: originHeaders,
    body: JSON.stringify({ name: 'Steer Safe Lead', provider: 'codex', workspace: dir, mode: 'ACT' }),
  }).then((r) => r.json());
  const leadId = created.lead.id;

  const firstRes = await fetch(`${url}/api/leads/${leadId}/message`, {
    method: 'POST', headers: originHeaders,
    body: JSON.stringify({ text: 'First long task' }),
  }).then((r) => r.json());
  const first = await poll(() => fake.launches[0]?.turnId && fake.launches[0], { label: 'steerable codex turn' });

  const steerPromise = fetch(`${url}/api/leads/${leadId}/message`, {
    method: 'POST', headers: originHeaders,
    body: JSON.stringify({
      text: 'Important follow-up that must not be dropped',
      busyAction: 'steer',
      expectedReplyId: firstRes.assistantMsg.id,
    }),
  }).then((r) => r.json());

  await poll(() => typeof resolveSteerReject === 'function', { label: 'turn/steer in flight' });

  await fetch(`${url}/api/leads/${leadId}`, {
    method: 'PATCH', headers: originHeaders,
    body: JSON.stringify({ workspaceId: 'ws-second', workspace: wsBDir }),
  });
  resolveSteerReject();

  const steerBody = await steerPromise;
  assert.equal(steerBody.ok, true);
  assert.notEqual(steerBody.delivery, 'refused', 'Steer must never be dropped as refused');
  assert.equal(steerBody.delivery, 'steered', 'Rejected steer after placement change must force-steer cleanly instead of dropping or hiding in queue');

  first.finish('First done.');
  const second = await poll(() => fake.launches[1]?.turnId && fake.launches[1], { label: 'queued steer executed' });
  assert.match(second.prompt, /Important follow-up that must not be dropped/);
});

test('10. CLI entrypoint configures 2500ms probeLocalHealth timeout and process safety-net handlers', () => {
  const cliSrc = fs.readFileSync(path.join(ROOT_DIR, 'bin', 'teharness.mjs'), 'utf8');
  const srvSrc = fs.readFileSync(path.join(ROOT_DIR, 'server', 'teharness-server.mjs'), 'utf8');
  assert.match(cliSrc, /probeLocalHealth\(\{\s*timeoutMs:\s*2500\s*\}\)/);
  assert.match(cliSrc, /process\.on\('unhandledRejection'/);
  assert.match(cliSrc, /process\.on\('uncaughtException'/);
  assert.match(srvSrc, /process\.on\('unhandledRejection'/);
  assert.match(srvSrc, /process\.on\('uncaughtException'/);
});
