import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { createGuestWorkTransport, runWorkerMcpMux } from '../server/vendor/fleet/connected-computer/guest-connected-work.mjs';
import { healthyResources } from './fixture-resources.mjs';

const PAIR_ID = 'pair-44444444444444444444444444444444';
const REMOTE_FOLDER = 'C:\\Work\\IsoProject';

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
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
      cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
      return dir;
    },
  };
}

async function until(probe, { timeoutMs = 15000, intervalMs = 50, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const v = await probe();
      if (v) return v;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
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

function makeBroker(control) {
  return http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch {}
      if (control.delayMs) await sleep(control.delayMs);
      res.setHeader('content-type', 'application/json');
      if (body.op === 'probe') {
        if (control.state !== 'connected') {
          res.end(JSON.stringify({ ok: false, error: 'device_offline' }));
          return;
        }
        res.end(JSON.stringify({
          ok: true,
          value: {
            platform: 'win32',
            arch: 'x64',
            cliCapabilities: { claude: true, codex: true },
            resources: { totalMemBytes: 32e9, availMemBytes: 24e9, cpuCount: 16, cpuBusyPercent: 2.0, load1m: 0.2, freeDiskBytes: 200e9 },
          },
        }));
        return;
      }
      if (control.emptyCatalog) {
        res.end(JSON.stringify({ ok: true, value: { computers: [] } }));
        return;
      }
      res.end(JSON.stringify({
        ok: true,
        value: {
          computers: [{
            pairId: PAIR_ID,
            computerId: 'device-win-iso',
            name: 'WORK-WIN-ISO',
            platform: 'win32',
            state: control.state || 'connected',
            allowWorkers: true,
            workAllowed: control.state === 'connected',
            folder: REMOTE_FOLDER,
            clis: ['claude', 'codex'],
          }],
        },
      }));
    });
  });
}

// ---------------------------------------------------------------------------
// 1. Reverse-MCP mux removes hidden 4h wall-clock drop & renews configured lifetime on activity
// ---------------------------------------------------------------------------
test('runWorkerMcpMux has no hidden wall-clock cap by default and renews configured maxLifetimeMs on active MCP traffic', async () => {
  let pushFrame = null;
  let endStream = null;
  const fakeTransport = {
    async request() { return { ok: true }; },
    async subscribeEvents({ onFrame, signal }) {
      pushFrame = onFrame;
      return {
        done: new Promise((resolve) => {
          endStream = resolve;
          signal.addEventListener('abort', () => resolve(), { once: true });
        }),
      };
    },
  };

  // Case A: Configured maxLifetimeMs (120ms) renews on activity so active long turns survive past 200ms!
  let closedDone = false;
  const h = await runWorkerMcpMux({
    transport: fakeTransport,
    pairId: PAIR_ID,
    runId: 'wrun_activity_renew_1',
    serverCatalog: {},
    instanceRoot: null,
    idleMs: 2000,
    noOpenTimeoutMs: 2000,
    maxLifetimeMs: 120,
  });
  h.done.then(() => { closedDone = true; });
  pushFrame({ t: 'mcp.open', runId: 'wrun_activity_renew_1', channelId: 'ch1', server: 'knowledge' });
  for (let i = 0; i < 4; i += 1) {
    await sleep(55);
    assert.equal(closedDone, false, `active mux must stay alive past tick ${i}`);
    pushFrame({ t: 'mcp.frame', runId: 'wrun_activity_renew_1', channelId: 'ch1', line: '{}' });
  }
  h.close();
  await h.done;
  assert.equal(closedDone, true);

  // Case B: Default maxLifetimeMs (0) never arms a fixed wall-clock kill timer; closes cleanly on stream end.
  let closedDefault = false;
  const hDefault = await runWorkerMcpMux({
    transport: fakeTransport,
    pairId: PAIR_ID,
    runId: 'wrun_unlimited_1',
    serverCatalog: {},
    instanceRoot: null,
    idleMs: 2000,
    noOpenTimeoutMs: 2000,
  });
  hDefault.done.then(() => { closedDefault = true; });
  pushFrame({ t: 'mcp.open', runId: 'wrun_unlimited_1', channelId: 'ch2', server: 'knowledge' });
  await sleep(120);
  assert.equal(closedDefault, false, 'default unlimited mux stays open while remote stream is active');
  endStream();
  await hDefault.done;
  assert.equal(closedDefault, true);
});

// ---------------------------------------------------------------------------
// 2. Hub restart restores reverse-MCP Knowledge mux on exact saved mcpRunId (and cancels blind contract if restore fails under strict!)
// ---------------------------------------------------------------------------
test('Connect worker reattach restores reverse-MCP Knowledge mux on saved mcpRunId and refuses blind reattach under strict policy', { timeout: 60000 }, async (t) => {
  const bag = makeBag(t);
  const stateDir = bag.tempDir('th-mux-reattach-');
  const localWorkDir = bag.tempDir('th-mux-local-');
  const control = { state: 'connected', emptyCatalog: false, delayMs: 0 };
  const broker = makeBroker(control);
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  bag.add(() => new Promise((resolve) => { broker.closeAllConnections?.(); broker.close(() => resolve()); }));
  const brokerUrl = `http://127.0.0.1:${broker.address().port}`;
  const tokenFile = path.join(stateDir, 'broker-token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'mux-test-token' }), { mode: 0o600 });
  const connectConfig = { brokerUrl, tokenFile, localName: 'test-host' };

  const contracts = new Map();
  const submits = [];
  const cancels = [];
  const muxRestores = [];
  let failNextMuxRestore = false;
  let seq = 0;

  const transport = {
    async ensureWorkerMcpMux(pairId, opts = {}) {
      muxRestores.push({ pairId, runId: opts.runId, hasKnowledge: Boolean(opts.workerMcpCatalog?.knowledge) });
      if (failNextMuxRestore) {
        failNextMuxRestore = false;
        return { ok: false, reason: 'simulated_mux_restore_failure' };
      }
      return { ok: true, runId: opts.runId, mcpServers: Object.keys(opts.workerMcpCatalog || {}) };
    },
    async call(pairId, method, args = {}, opts = {}) {
      if (method === 'submit') {
        const id = `ctr_mux_${++seq}`;
        contracts.set(id, { contractId: id, status: 'in_progress', revision: 1, mcpRunId: opts.mcpRunId || null });
        submits.push({ pairId, contractId: id, mcpRunId: opts.mcpRunId || null });
        return { contractId: id, status: 'in_progress', revision: 1 };
      }
      if (method === 'inspect') {
        const c = contracts.get(args.contractId);
        if (!c) return { ok: false, error: 'not_found' };
        return c.status === 'completed'
          ? { contractId: c.contractId, status: 'completed', revision: c.revision, reportedOutcome: { items: [{ text: c.summary }] } }
          : { contractId: c.contractId, status: c.status, revision: c.revision };
      }
      if (method === 'cancel') {
        cancels.push({ pairId, contractId: args.contractId, reason: args.reason });
        const c = contracts.get(args.contractId);
        if (c) c.status = 'cancelled';
        return { ok: true, status: 'cancelled' };
      }
      throw new Error(`Unexpected method ${method}`);
    },
  };

  let hub1 = null;
  let hub2 = null;
  let hub3 = null;
  bag.add(async () => {
    try { await hub3?.close(); } catch {}
    try { await hub2?.close(); } catch {}
    try { await hub1?.close(); } catch {}
  });

  hub1 = createHarnessServer({
    stateDir, port: 0, execMode: 'live-cli', enableFleetHub: false,
    readResources: healthyResources, localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: () => ({ installed: false }),
    connectConfig, directConnectWorkTransport: transport,
    workerVerifyIntervalMs: 80, workerVerifyMaxAttempts: 6,
  });
  const { url: url1 } = await hub1.listen();
  await apiJson(url1, '/api/computers');
  const { data: st1 } = await apiJson(url1, '/api/state');
  const wsId = st1.workspaces[0].id;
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
  const { data: leadRes } = await apiJson(url1, '/api/leads', { provider: 'claude', name: 'MuxLead', workspaceId: wsId, workspace: localWorkDir }, 201);
  const leadId = leadRes.lead.id;
  const { data: wRes } = await apiJson(url1, `/api/leads/${leadId}/workers`, {
    computerId: PAIR_ID, folder: REMOTE_FOLDER, provider: 'claude', mode: 'READ', objective: 'Keep Knowledge across restart',
  }, 201);

  await until(() => submits.length === 1, { label: 'initial submit with mcpRunId' });
  const firstRunId = submits[0].mcpRunId;
  const firstContractId = submits[0].contractId;
  assert.match(String(firstRunId || ''), /^wrun_/, 'initial Connect submit persisted an explicit mcpRunId');

  await until(async () => {
    const { data } = await apiJson(url1, '/api/state');
    const w = data.leads.find((l) => l.id === leadId)?.workers.find((r) => r.id === wRes.worker.id);
    return w?.contractId === firstContractId && w?.mcpRunId === firstRunId;
  }, { label: 'contractId + mcpRunId saved on worker' });

  await hub1.close();
  hub1 = null;

  // Restart #1: mux restore SUCCEEDS -> reattaches to EXACT same contractId & restores mux on EXACT same mcpRunId!
  hub2 = createHarnessServer({
    stateDir, port: 0, execMode: 'live-cli', enableFleetHub: false,
    readResources: healthyResources, localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: () => ({ installed: false }),
    connectConfig, directConnectWorkTransport: transport,
    workerVerifyIntervalMs: 80, workerVerifyMaxAttempts: 6,
  });
  const { url: url2 } = await hub2.listen();

  await until(() => muxRestores.length >= 1, { label: 'reverse-MCP Knowledge mux restored on restart' });
  assert.equal(muxRestores[0].runId, firstRunId, 'mux restored with exact original mcpRunId');
  assert.equal(muxRestores[0].hasKnowledge, true, 'restored mux carries workspace Knowledge catalog');
  assert.equal(submits.length, 1, 'no duplicate submit when mux restore succeeded');

  await hub2.close();
  hub2 = null;

  // Restart #2: mux restore FAILS under strict policy -> must NOT run blind: cancels old contract & submits fresh with Knowledge!
  failNextMuxRestore = true;
  hub3 = createHarnessServer({
    stateDir, port: 0, execMode: 'live-cli', enableFleetHub: false,
    readResources: healthyResources, localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: () => ({ installed: false }),
    connectConfig, directConnectWorkTransport: transport,
    workerVerifyIntervalMs: 80, workerVerifyMaxAttempts: 6,
  });
  const { url: url3 } = await hub3.listen();

  await until(() => cancels.length >= 1 && submits.length === 2, { label: 'strict policy cancels blind contract and submits fresh' });
  assert.equal(cancels[0].contractId, firstContractId, 'old blind remote contract cancelled cleanly');
  assert.match(String(submits[1].mcpRunId || ''), /^wrun_/, 'fresh replacement contract launched with new Knowledge mux runId');
  assert.notEqual(submits[1].mcpRunId, firstRunId);
  const { data: st3 } = await apiJson(url3, '/api/state');
  assert.ok(st3.leads.find((l) => l.id === leadId)?.workers.some((w) => w.contractId === submits[1].contractId));
});

// ---------------------------------------------------------------------------
// 3. computers/REVIEW.md MAJOR: routed resume/amend/answer binds to CONTRACT workspace Knowledge, never caller's!
// ---------------------------------------------------------------------------
test('routed resume/amend/answer strictly attaches the originating contract workspace Knowledge (never caller workspace)', async (t) => {
  const bag = makeBag(t);
  const stateDir = bag.tempDir('th-iso-scope-');
  const tokenFile = path.join(stateDir, 'bridge.token');
  fs.writeFileSync(tokenFile, 'iso-token\n', { mode: 0o600 });

  // Seed two workspaces in harness-state.json: ws-alpha (isolated) and ws-beta (host)
  fs.writeFileSync(path.join(stateDir, 'harness-state.json'), JSON.stringify({
    workspaces: [
      { id: 'ws-alpha', name: 'Alpha Isolated', knowledgeMode: 'isolated' },
      { id: 'ws-beta', name: 'Beta Host', knowledgeMode: 'host' },
    ],
  }, null, 2), { mode: 0o600 });

  const calls = [];
  const broker = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/v1/device/events') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write('\n');
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      calls.push(body);
      res.setHeader('content-type', 'application/json');
      if (body.op === 'work' && body.params?.method === 'submit') {
        res.end(JSON.stringify({ ok: true, value: { contractId: 'fc_alpha_001', status: 'in_progress' } }));
        return;
      }
      res.end(JSON.stringify({ ok: true, value: { contractId: body.params?.args?.contractId || 'fc_alpha_001', status: 'in_progress' } }));
    });
  });
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  bag.add(() => new Promise((resolve) => { broker.closeAllConnections?.(); broker.close(() => resolve()); }));
  const brokerUrl = `http://127.0.0.1:${broker.address().port}`;

  const savedWsEnv = process.env.TEHARNESS_WORKSPACE_ID;
  const savedTesiWsEnv = process.env.TESI_WORKSPACE_ID;
  bag.add(() => {
    if (savedWsEnv === undefined) delete process.env.TEHARNESS_WORKSPACE_ID;
    else process.env.TEHARNESS_WORKSPACE_ID = savedWsEnv;
    if (savedTesiWsEnv === undefined) delete process.env.TESI_WORKSPACE_ID;
    else process.env.TESI_WORKSPACE_ID = savedTesiWsEnv;
  });

  // Intercept spawned detached mux to inspect the exact catalogFile scope passed to it!
  const spawnedScopes = [];
  const fakeSpawn = (_cmd, args) => {
    const idx = args.indexOf('--catalog-file');
    if (idx >= 0 && args[idx + 1] && fs.existsSync(args[idx + 1])) {
      const cat = JSON.parse(fs.readFileSync(args[idx + 1], 'utf8'));
      spawnedScopes.push(cat);
      fs.rmSync(path.dirname(args[idx + 1]), { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
    const fakeChild = {
      exitCode: null,
      signalCode: null,
      stdout: {
        on(ev, fn) { if (ev === 'data') queueMicrotask(() => fn(Buffer.from('{"ready":true}\n'))); },
        removeListener() {},
        destroy() {},
      },
      once() {},
      removeListener() {},
      unref() {},
      kill() {},
    };
    return fakeChild;
  };

  const transport = createGuestWorkTransport({
    brokerUrl,
    tokenFile,
    stateDir,
    spaceId: '',
    spawnImpl: fakeSpawn,
  });

  // 1) Submit contract from ws-alpha (isolated)
  process.env.TEHARNESS_WORKSPACE_ID = 'ws-alpha';
  delete process.env.TESI_WORKSPACE_ID;
  const sub = await transport.call(PAIR_ID, 'submit', { idempotencyKey: 'k-alpha-1', contract: { objective: 'alpha work' } }, { detachedWorkerMux: true });
  assert.equal(sub.contractId, 'fc_alpha_001');
  assert.equal(spawnedScopes.length, 1);
  assert.equal(spawnedScopes[0].scope.workspaceId, 'ws-alpha');
  assert.equal(spawnedScopes[0].scope.ownerKnowledgeAllowed, false);

  // 2) Now caller env switches to ws-beta (host)! Routed resume, amend, and answer MUST STILL bind to ws-alpha!
  process.env.TEHARNESS_WORKSPACE_ID = 'ws-beta';
  for (const method of ['resume', 'amend', 'answer']) {
    await transport.call(PAIR_ID, method, { contractId: 'fc_alpha_001' }, { detachedWorkerMux: true });
  }
  assert.equal(spawnedScopes.length, 4);
  for (let i = 1; i <= 3; i += 1) {
    assert.equal(spawnedScopes[i].scope.workspaceId, 'ws-alpha', `continuation call #${i} must keep contract workspace ws-alpha, never caller ws-beta`);
    assert.equal(spawnedScopes[i].scope.ownerKnowledgeAllowed, false, `continuation call #${i} must keep isolated ownerKnowledgeAllowed=false`);
  }

  // 3) Routed resume for an unrecorded contractId fails closed under strict policy (never leaks caller ws-beta Knowledge!)
  await assert.rejects(
    () => transport.call(PAIR_ID, 'resume', { contractId: 'fc_unknown_999' }, { detachedWorkerMux: true }),
    (err) => err?.code === 'KNOWLEDGE_UNAVAILABLE' && /contract_knowledge_scope_unknown/.test(String(err.message)),
    'unrecorded contractId refuses fail-closed instead of attaching caller Knowledge',
  );
});

// ---------------------------------------------------------------------------
// 4. D321: paired-computer queued continuation holds visibly until reconnect instead of falsely dropping
// ---------------------------------------------------------------------------
test('D321: queued continuation on paired Connect computer waits for reconnect instead of false permission-removed skip', { timeout: 60000 }, async (t) => {
  const bag = makeBag(t);
  const stateDir = bag.tempDir('th-d321-hold-');
  const localWorkDir = bag.tempDir('th-d321-local-');
  const control = { state: 'connected', emptyCatalog: false, delayMs: 0 };
  const broker = makeBroker(control);
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  bag.add(() => new Promise((resolve) => { broker.closeAllConnections?.(); broker.close(() => resolve()); }));
  const brokerUrl = `http://127.0.0.1:${broker.address().port}`;
  const tokenFile = path.join(stateDir, 'broker-token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'd321-token' }), { mode: 0o600 });
  const connectConfig = { brokerUrl, tokenFile, localName: 'test-host' };

  const submits = [];
  const transport = {
    async call(pairId, method, args = {}) {
      if (method === 'submit') {
        const id = `ctr_d321_${submits.length + 1}`;
        submits.push({ pairId, contractId: id });
        return { contractId: id, status: 'in_progress', revision: 1 };
      }
      if (method === 'inspect') {
        return { contractId: args.contractId, status: 'completed', revision: 2, reportedOutcome: { items: [{ text: 'd321-recovered-ok' }] } };
      }
      return { ok: true };
    },
  };

  let hub1 = null;
  let hub2 = null;
  bag.add(async () => {
    try { await hub2?.close(); } catch {}
    try { await hub1?.close(); } catch {}
  });

  // Seed lead attached to PAIR_ID in workspace, then close and plant a queued continuation
  hub1 = createHarnessServer({
    stateDir, port: 0, execMode: 'live-cli', enableFleetHub: false,
    readResources: healthyResources, localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: () => ({ installed: false }),
    connectConfig, directConnectWorkTransport: transport,
  });
  const { url: url1 } = await hub1.listen();
  await apiJson(url1, '/api/computers');
  const { data: st1 } = await apiJson(url1, '/api/state');
  const wsId = st1.workspaces[0].id;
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
    provider: 'claude', name: 'D321Lead', workspaceId: wsId, computerId: PAIR_ID, workspace: REMOTE_FOLDER,
  }, 201);
  const leadId = leadRes.lead.id;
  await hub1.close();
  hub1 = null;

  // Plant a queued continuation turn while broker is temporarily returning offline/empty at startup!
  const persisted = JSON.parse(fs.readFileSync(path.join(stateDir, 'harness-state.json'), 'utf8'));
  const targetLead = persisted.leads.find((l) => l.id === leadId);
  targetLead.queue = [{
    id: 'q_d321_1',
    userId: 'm_u_d321_1',
    text: 'Continue after restart',
    at: new Date().toISOString(),
    attempt: 1,
    execMode: 'live-cli',
    route: { provider: 'claude', computerId: PAIR_ID, workspaceId: wsId, workspace: REMOTE_FOLDER, accountId: null, customProviderId: null },
  }];
  targetLead.messages = [...(targetLead.messages || []), { id: 'm_u_d321_1', role: 'user', text: 'Continue after restart', at: new Date().toISOString() }];
  fs.writeFileSync(path.join(stateDir, 'harness-state.json'), JSON.stringify(persisted, null, 2), { mode: 0o600 });

  // Simulate peer offline on hub startup!
  control.state = 'offline';
  hub2 = createHarnessServer({
    stateDir, port: 0, execMode: 'live-cli', enableFleetHub: false,
    readResources: healthyResources, localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: () => ({ installed: false }),
    connectConfig, directConnectWorkTransport: transport,
  });
  const { url: url2 } = await hub2.listen();

  // Turn MUST be held visibly ("Waiting for ... to reconnect."), NOT dropped with "Workspace permission for this computer was removed."!
  const heldLead = await until(async () => {
    const { data } = await apiJson(url2, '/api/state');
    const l = data.leads.find((x) => x.id === leadId);
    return l?.queue?.count === 1 && /Waiting for .* to reconnect\./.test(String(l.queue.previews?.[0]?.statusLine || '')) ? l : null;
  }, { label: 'D321 queued continuation visibly held while peer offline' });
  assert.equal(heldLead.messages.some((m) => String(m.text || '').includes('Workspace permission for this computer was removed')), false);

  // Now the peer reconnects! Refresh computers and verify the held continuation automatically drains & completes!
  control.state = 'connected';
  await apiJson(url2, '/api/computers/resources?refresh=1');
  await until(async () => {
    const { data } = await apiJson(url2, '/api/state');
    const l = data.leads.find((x) => x.id === leadId);
    return submits.length >= 1 && l?.queue?.count === 0 && l?.messages.some((m) => String(m.text || '').includes('d321-recovered-ok'));
  }, { label: 'D321 held continuation drains and completes once peer reconnects' });
});

// ---------------------------------------------------------------------------
// 5. SAB-05 / SAB-C12 (U20/D350): startup empty Connect catalog + pairId/deviceId alias + automatic reconnect resume
// ---------------------------------------------------------------------------
test('SAB-05 / SAB-C12: hub restart holds queued Connect lead with pairId/deviceId alias while catalog is empty and auto-resumes when peer reconnects', { timeout: 60000 }, async (t) => {
  const bag = makeBag(t);
  const stateDir = bag.tempDir('th-sab05-grace-');
  const localWorkDir = bag.tempDir('th-sab05-local-');
  const winDeviceId = 'device-win-iso';
  const extraRemoteFolder = 'C:\\Work\\IsoExtraAlias';
  const control = { state: 'offline', emptyCatalog: true, delayMs: 0 };
  const broker = makeBroker(control);
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  bag.add(() => new Promise((resolve) => { broker.closeAllConnections?.(); broker.close(() => resolve()); }));
  const brokerUrl = `http://127.0.0.1:${broker.address().port}`;
  const tokenFile = path.join(stateDir, 'broker-token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'sab05-token' }), { mode: 0o600 });
  const connectConfig = { brokerUrl, tokenFile, localName: 'test-host' };

  const submits = [];
  const transport = {
    async call(pairId, method, args = {}) {
      if (method === 'submit') {
        const id = `ctr_sab05_${submits.length + 1}`;
        submits.push({ pairId, contractId: id });
        return { contractId: id, status: 'in_progress', revision: 1 };
      }
      if (method === 'inspect') {
        return { contractId: args.contractId, status: 'completed', revision: 2, reportedOutcome: { items: [{ text: 'sab05-auto-recovered-ok' }] } };
      }
      return { ok: true };
    },
  };

  const seededState = {
    version: 1,
    execMode: 'live-cli',
    resumeOnRestart: true,
    activeLeadId: 'lead-sab05',
    workspaces: [{
      id: 'ws-sab05',
      name: 'Sab05AliasWS',
      path: localWorkDir,
      computerId: winDeviceId,
      knowledgeMode: 'isolated',
      computers: [
        { computerId: 'local', allowWorkers: true },
        { computerId: winDeviceId, allowWorkers: true },
      ],
      folders: [
        { computerId: 'local', path: localWorkDir },
        { computerId: winDeviceId, path: REMOTE_FOLDER },
        { computerId: winDeviceId, path: extraRemoteFolder },
      ],
    }],
    leads: [{
      id: 'lead-sab05',
      name: 'Win Grace Alias Lead',
      provider: 'claude',
      model: 'claude-opus-4-6',
      mode: 'ACT',
      status: 'ready',
      workspaceId: 'ws-sab05',
      workspace: extraRemoteFolder,
      computerId: PAIR_ID,
      messages: [{ id: 'm_u_sab05_1', role: 'user', text: 'Continue after restart once peer reconnects', at: new Date().toISOString() }],
      workers: [],
      queue: [{
        id: 'q_sab05_1',
        userId: 'm_u_sab05_1',
        text: 'Continue after restart once peer reconnects',
        at: new Date().toISOString(),
        attempt: 1,
        execMode: 'live-cli',
        route: { provider: 'claude', computerId: PAIR_ID, workspaceId: 'ws-sab05', workspace: extraRemoteFolder, accountId: null, customProviderId: null },
      }],
    }],
  };
  fs.writeFileSync(path.join(stateDir, 'harness-state.json'), JSON.stringify(seededState, null, 2), { mode: 0o600 });

  const hub = createHarnessServer({
    stateDir, port: 0, execMode: 'live-cli', enableFleetHub: false,
    readResources: healthyResources, localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: () => ({ installed: false }),
    connectStartupGraceMs: 20_000,
    connectConfig, directConnectWorkTransport: transport,
  });
  bag.add(async () => { try { await hub.close(); } catch {} });
  const { url } = await hub.listen();

  // While broker returns emptyCatalog=true, turn MUST stay visibly queued (never falsely skipped as permission-removed!)
  const heldLead = await until(async () => {
    const { data } = await apiJson(url, '/api/state');
    const l = data.leads.find((x) => x.id === 'lead-sab05');
    return l?.queue?.count === 1 && /Waiting for .* to reconnect\./.test(String(l.queue.previews?.[0]?.statusLine || '')) ? l : null;
  }, { label: 'SAB-05 queued continuation held while Connect catalog is empty' });
  assert.equal(heldLead.messages.some((m) => String(m.text || '').includes('Workspace permission for this computer was removed')), false);

  // Stay offline for 800ms to confirm startup grace does not prematurely expire or skip
  await sleep(800);
  const stillHeld = (await apiJson(url, '/api/state')).data.leads.find((x) => x.id === 'lead-sab05');
  assert.equal(stillHeld?.queue?.count, 1);
  assert.equal(stillHeld.messages.some((m) => String(m.text || '').includes('Workspace permission for this computer was removed')), false);

  // Now bring Connect peer online WITHOUT manual refresh -> startup retry timer MUST automatically re-query & resume!
  control.emptyCatalog = false;
  control.state = 'connected';
  await until(async () => {
    const { data } = await apiJson(url, '/api/state');
    const l = data.leads.find((x) => x.id === 'lead-sab05');
    return submits.length >= 1 && l?.queue?.count === 0 && l?.messages.some((m) => String(m.text || '').includes('sab05-auto-recovered-ok'));
  }, { timeoutMs: 12000, label: 'SAB-05 auto-resume on peer reconnect via startup grace timer' });
});
