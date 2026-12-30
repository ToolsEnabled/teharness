import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { createCliProcessJournal } from '../server/lib/cli-process-journal.mjs';
import { createGuestWorkTransport, detachedMuxProcessMatches, parseDarwinPsOutput } from '../server/vendor/fleet/connected-computer/guest-connected-work.mjs';
import { afterLifo, lifoCleanup, rmDirResilient } from './helpers/cleanup.mjs';

function pidExists(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

test('afterLifo runs registered cleanups strictly LIFO across helpers and rmDirResilient clears nested trees', async (t) => {
  const order = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-lifo-test-'));
  fs.mkdirSync(path.join(dir, 'nested', 'connect-mux'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'nested', 'connect-mux', 'report.json'), '{"ok":true}\n');

  await t.test('inner LIFO ordering', (st) => {
    const helperA = (ctx) => afterLifo(ctx, () => {
      order.push('rmDir');
      rmDirResilient(dir);
    });
    const helperB = (ctx) => lifoCleanup(ctx)(async () => {
      await sleep(10);
      order.push('closeServer');
    });
    helperA(st);
    helperB(st);
    afterLifo(st, () => { order.push('stopChild'); });
  });

  assert.deepEqual(order, ['stopChild', 'closeServer', 'rmDir']);
  assert.equal(fs.existsSync(dir), false);
  // Idempotent on already-removed directory.
  assert.doesNotThrow(() => rmDirResilient(dir));
});

test('POST /api/telogins deduplicates unchanged add/upsert calls (0 events/broadcasts) while real edits persist', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-telogins-dedup-'));
  afterLifo(t, () => rmDirResilient(dir));
  const hub = createHarnessServer({
    port: 0,
    host: '127.0.0.1',
    stateDir: dir,
    localLlmUrl: 'http://127.0.0.1:1',
    execMode: 'preview',
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    probeVersionsOnStart: false,
  });
  afterLifo(t, () => hub.close());
  const { url } = await hub.listen();

  // Connect an SSE listener to count `event: state` broadcasts.
  const ac = new AbortController();
  let stateBroadcasts = 0;
  const sseRes = await fetch(`${url}/api/events`, { signal: ac.signal });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  let sseBuf = '';
  const pump = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        sseBuf += decoder.decode(value, { stream: true });
        const parts = sseBuf.split('\n\n');
        sseBuf = parts.pop() || '';
        for (const frame of parts) {
          if (frame.includes('event: state')) stateBroadcasts += 1;
        }
      }
    } catch {}
  })();
  afterLifo(t, async () => {
    ac.abort();
    await pump.catch(() => {});
  });
  const waitUntil = async (fn, msg, ms = 3000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (fn()) return;
      await sleep(20);
    }
    throw new Error(`Timed out waiting for ${msg}`);
  };
  await waitUntil(() => stateBroadcasts >= 1, 'initial SSE state event');
  await sleep(150);

  const postTelogins = async (body) => {
    const res = await fetch(`${url}/api/telogins`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: url },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };

  const readTeloginsEvents = () => {
    const evPath = path.join(dir, 'events.jsonl');
    if (!fs.existsSync(evPath)) return [];
    return fs.readFileSync(evPath, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((ev) => ev.type === 'telogins_mutated');
  };

  const payload = {
    action: 'add',
    id: 'acc-dedup-claude',
    provider: 'claude',
    label: 'Dedup Fixture Claude',
    enabled: true,
    quotaRemainingPct: 95,
    note: 'Periodic sync fixture',
  };

  // First add must persist, append 1 event, and broadcast.
  const broadcastsBeforeFirst = stateBroadcasts;
  const first = await postTelogins(payload);
  assert.equal(first.status, 200);
  assert.equal(first.json.ok, true);
  assert.equal(first.json.unchanged, undefined);
  await waitUntil(() => stateBroadcasts > broadcastsBeforeFirst, 'first add state broadcast');
  await sleep(100);
  const eventsAfterFirst = readTeloginsEvents().length;
  const broadcastsAfterFirst = stateBroadcasts;
  assert.equal(eventsAfterFirst, 1);

  // Repeat identical adds 10x -> 0 additional events, 0 additional broadcasts!
  for (let i = 0; i < 10; i += 1) {
    const repeat = await postTelogins(payload);
    assert.equal(repeat.status, 200);
    assert.equal(repeat.json.ok, true);
    assert.equal(repeat.json.unchanged, true);
  }
  await sleep(100);
  assert.equal(readTeloginsEvents().length, eventsAfterFirst, 'unchanged adds must append 0 telogins_mutated events');
  assert.equal(stateBroadcasts, broadcastsAfterFirst, 'unchanged adds must emit 0 state broadcasts');

  // Real edit must persist, append 1 new event, and broadcast!
  const edited = await postTelogins({ ...payload, label: 'Dedup Fixture Updated', quotaRemainingPct: 72 });
  assert.equal(edited.status, 200);
  assert.equal(edited.json.ok, true);
  assert.equal(edited.json.unchanged, undefined);
  await sleep(80);
  assert.equal(readTeloginsEvents().length, eventsAfterFirst + 1, 'real mutation must append telogins_mutated event');
  assert.ok(stateBroadcasts > broadcastsAfterFirst, 'real mutation must broadcast updated state');
  const acct = edited.json.telogins.accounts.find((a) => a.id === 'acc-dedup-claude');
  assert.equal(acct?.label, 'Dedup Fixture Updated');
  assert.equal(acct?.quotaRemainingPct, 72);

  // Rotating an API key to a distinct secret sharing the same masked prefix/suffix
  // via add/upsert must NEVER be misclassified as unchanged: true.
  const eventsBeforeKey = readTeloginsEvents().length;
  const keyV1 = await postTelogins({
    action: 'upsert',
    id: 'acc-teci-api',
    provider: 'teci',
    label: 'TECI API',
    enabled: true,
    apiKey: 'teci_sameprefix_AAAA1111_samesuffix',
  });
  assert.equal(keyV1.status, 200);
  assert.equal(keyV1.json.ok, true);
  assert.equal(keyV1.json.unchanged, undefined, 'initial TECI apiKey upsert must persist');
  const keyV2 = await postTelogins({
    action: 'upsert',
    id: 'acc-teci-api',
    provider: 'teci',
    label: 'TECI API',
    enabled: true,
    apiKey: 'teci_sameprefix_BBBB2222_samesuffix',
  });
  assert.equal(keyV2.status, 200);
  assert.equal(keyV2.json.ok, true);
  assert.equal(keyV2.json.unchanged, undefined, 'rotated TECI apiKey with same masked prefix/suffix must never be deduplicated');
  await waitUntil(() => readTeloginsEvents().length === eventsBeforeKey + 2, 'both apiKey writes to append telogins_mutated events');
  assert.equal(readTeloginsEvents().length, eventsBeforeKey + 2, 'both apiKey writes must append telogins_mutated events');
});

test('cliProcesses.stopAll cleans up graceful and SIGTERM-ignoring tracked children before resolving', { skip: process.platform === 'win32' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-cli-stopall-'));
  afterLifo(t, () => rmDirResilient(dir));
  const journal = createCliProcessJournal(dir);

  const polite = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000);'], {
    detached: true,
    stdio: 'ignore',
  });
  const stubborn = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], {
    detached: true,
    stdio: 'ignore',
  });
  afterLifo(t, () => {
    for (const c of [polite, stubborn]) {
      if (c.pid && pidExists(c.pid)) {
        try { process.kill(-c.pid, 'SIGKILL'); } catch {}
        try { process.kill(c.pid, 'SIGKILL'); } catch {}
      }
    }
  });

  journal.track(polite, 'run-polite');
  journal.track(stubborn, 'run-stubborn');
  assert.ok(journal.getLivePids().includes(polite.pid));
  assert.ok(journal.getLivePids().includes(stubborn.pid));

  const results = await journal.stopAll({ graceMs: 180 });
  assert.equal(results.length, 2);
  assert.ok(results.every((r) => r.stopped), `expected all tracked children stopped: ${JSON.stringify(results)}`);
  assert.equal(pidExists(polite.pid), false, 'polite child must be dead before stopAll resolves');
  assert.equal(pidExists(stubborn.pid), false, 'SIGTERM-ignoring child must be SIGKILLed before stopAll resolves');
  assert.deepEqual(journal.getLivePids(), []);
});

test('detached Connect reverse-MCP mux writes exit report once and waitForDetachedMuxesStopped waits for clean exit', { skip: process.platform === 'win32' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-mux-stop-wait-'));
  afterLifo(t, () => rmDirResilient(dir));
  const reportDir = path.join(dir, 'connect-mux');
  fs.mkdirSync(reportDir, { recursive: true, mode: 0o700 });
  const tokenFile = path.join(dir, 'bridge.token');
  const token = 'mux-stop-wait-token-0123456789';
  fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });

  const streams = new Set();
  const broker = http.createServer((req, res) => {
    if (req.url === '/v1/device/events') {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.write('\n');
      streams.add(res);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, value: {} }));
  });
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  afterLifo(t, async () => {
    for (const s of streams) { try { s.end(); } catch {} }
    broker.closeAllConnections?.();
    await new Promise((resolve) => broker.close(resolve));
  });

  const transport = createGuestWorkTransport({
    brokerUrl: `http://127.0.0.1:${broker.address().port}`,
    tokenFile,
    spaceId: '',
  });
  const pairId = 'pair-77777777777777777777777777777777';
  const runId = 'wrun_1234567890abcdef1234';
  const attached = await transport.attachWorkerMcpMux(pairId, {
    runId,
    workerMcpCatalog: { dummy: { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] } },
    workerMcpScope: { workspaceId: 'ws-mux-test', ownerKnowledgeAllowed: false },
    maxLifetimeMs: 60_000,
    ownerPid: process.pid,
    reportDir,
  });
  assert.equal(attached.ok, true);
  assert.ok(Number.isSafeInteger(attached.pid) && attached.pid > 0);
  afterLifo(t, () => {
    if (pidExists(attached.pid)) {
      try { process.kill(attached.pid, 'SIGKILL'); } catch {}
    }
  });

  assert.equal(transport.stopWorkerMcpMux({ runId, pid: attached.pid }), true);
  const exitedCleanly = await transport.waitForDetachedMuxesStopped({ timeoutMs: 4000 });
  assert.equal(exitedCleanly, true, 'waitForDetachedMuxesStopped must resolve true after mux exits');
  assert.equal(pidExists(attached.pid), false, 'detached mux PID must be dead before waitForDetachedMuxesStopped resolves');

  const reportFile = path.join(reportDir, `${runId}-adopted.json`);
  assert.equal(fs.existsSync(reportFile), true, 'mux exit report should exist in connect-mux');
  const parsed = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  assert.equal(parsed.exit, 'stopped', 'writeReport must stay write-once and preserve "stopped" rather than overwriting with "ended"');
});

test('restarted hub stops priorWorker detached reverse-MCP mux when saved Connect contract was cancelled', { skip: process.platform === 'win32' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-cancelled-mux-stop-'));
  afterLifo(t, () => rmDirResilient(dir));
  const reportDir = path.join(dir, 'connect-mux');
  fs.mkdirSync(reportDir, { recursive: true, mode: 0o700 });
  const tokenFile = path.join(dir, 'bridge.token');
  const token = 'cancelled-mux-token-0123456789';
  fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });

  const pairId = 'pair-88888888888888888888888888888888';
  const device = {
    pairId, name: 'WORKSTATION-CANCEL', state: 'connected', allowWorkers: true, workAllowed: true,
    folder: '/srv/dev/Work', platform: 'linux', arch: 'x64',
    cliCapabilities: { claude: true, codex: true, grok: true, gemini: true },
    resources: { cpuCount: 8, cpuBusyPercent: 5, totalMemBytes: 32e9, availMemBytes: 24e9, freeDiskBytes: 150e9 },
  };
  let seq = 0;
  const contracts = new Map();
  const streams = new Set();
  const send = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  const broker = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if ((req.headers.authorization || '') !== `Bearer ${token}`) return send(res, 401, { error: 'unauthorized' });
      if (req.url === '/v1/device/events') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write('\n');
        streams.add(res);
        return;
      }
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      const { op, params = {} } = body;
      if (op === 'mcp.frame' || op === 'mcp.close') return send(res, 200, { ok: true, value: {} });
      if (op === 'status') return send(res, 200, { ok: true, value: { computers: [{ ...device }] } });
      if (op === 'probe') return send(res, 200, { ok: true, value: { ...device, available: true } });
      if (op === 'work' && params.method === 'submit') {
        const contractId = `fc_cancel_mux_${++seq}`;
        contracts.set(contractId, {
          contractId, revision: 1, status: seq === 1 ? 'in_progress' : 'completed', failure: null,
          reportedOutcome: { items: seq === 1 ? [] : [{ text: `OK ${contractId}` }] },
          checkedOutcome: { status: seq === 1 ? 'unknown' : 'verified' },
        });
        return send(res, 200, { ok: true, value: { disposition: 'submitted', contract: { contractId, status: 'in_progress', revision: 1 } } });
      }
      if (op === 'work' && params.method === 'inspect') {
        const rec = contracts.get(params.args?.contractId);
        if (!rec) return send(res, 404, { ok: false, error: 'FLEET_V5_CONTRACT_NOT_FOUND' });
        rec.revision += 1;
        return send(res, 200, { ok: true, value: rec });
      }
      return send(res, 404, { error: 'unsupported' });
    });
  });
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  afterLifo(t, async () => {
    for (const s of streams) { try { s.end(); } catch {} }
    broker.closeAllConnections?.();
    await new Promise((resolve) => broker.close(resolve));
  });

  const brokerUrl = `http://127.0.0.1:${broker.address().port}`;
  const transport = createGuestWorkTransport({ brokerUrl, tokenFile, spaceId: '' });
  const priorRunId = 'wrun_abcdef1234567890abcd';
  const priorMux = await transport.attachWorkerMcpMux(pairId, {
    runId: priorRunId,
    workerMcpCatalog: { dummy: { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] } },
    workerMcpScope: { workspaceId: 'ws-cancel-mux', ownerKnowledgeAllowed: false },
    maxLifetimeMs: 60_000,
    ownerPid: process.pid,
    reportDir,
  });
  assert.equal(priorMux.ok, true);
  assert.ok(pidExists(priorMux.pid));
  afterLifo(t, () => {
    if (pidExists(priorMux.pid)) { try { process.kill(priorMux.pid, 'SIGKILL'); } catch {} }
  });

  // First hub creates an interrupted Connect lead turn pointing at fc_cancel_mux_1 + priorMux.
  const connectConfig = { brokerUrl, tokenFile, localName: 'LOCAL-FIXTURE' };
  const hubOpts = {
    port: 0, host: '127.0.0.1', stateDir: dir, localLlmUrl: 'http://127.0.0.1:1',
    execMode: 'live-cli', enableFleetHub: false, disableExternalPasskeyRelay: true,
    probeVersionsOnStart: false, connectConfig, remoteKnowledgePolicy: 'notice',
  };
  const first = createHarnessServer(hubOpts);
  let leadId;
  try {
    const { url } = await first.listen();
    await fetch(`${url}/api/settings`, { method: 'POST', headers: { 'content-type': 'application/json', origin: url }, body: JSON.stringify({ fleetMode: 'off' }) });
    await fetch(`${url}/api/workspaces`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: url },
      body: JSON.stringify({ action: 'upsert', id: 'ws-cancel-mux', name: 'Cancel Mux', computerId: pairId, computers: [{ computerId: pairId, allowWorkers: true }], isolationMode: 'standard', knowledgeMode: 'host', isolatedVault: false }),
    });
    const created = await (await fetch(`${url}/api/leads`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: url },
      body: JSON.stringify({ name: 'Cancel Mux Lead', workspaceId: 'ws-cancel-mux', computerId: pairId, provider: 'claude' }),
    })).json();
    leadId = created.lead.id;
    await fetch(`${url}/api/leads/${leadId}/message`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: url },
      body: JSON.stringify({ text: 'Run fixture check' }),
    });
    for (let i = 0; i < 150; i += 1) {
      if (seq >= 1) {
        const snap = await (await fetch(`${url}/api/leads/${leadId}`)).json();
        if ((snap.lead?.workers || []).some((w) => w.contractId === 'fc_cancel_mux_1')) break;
      }
      await sleep(30);
    }
    assert.equal(seq, 1);
  } finally {
    await first.close();
  }

  // Inject priorMux's runId/pid onto the saved interrupted worker and cancel contract #1 while hub is down.
  const statePath = path.join(dir, 'harness-state.json');
  const savedState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const savedLead = savedState.leads.find((l) => l.id === leadId);
  const savedWorker = (savedLead.workers || []).find((w) => w.contractId === 'fc_cancel_mux_1');
  assert.ok(savedWorker, 'saved interrupted Connect worker must exist');
  savedWorker.mcpRunId = priorRunId;
  savedWorker.mcpMuxPid = priorMux.pid;
  fs.writeFileSync(statePath, JSON.stringify(savedState, null, 2));
  contracts.get('fc_cancel_mux_1').status = 'cancelled';

  // Second hub starts, sees fc_cancel_mux_1 is cancelled, must stop priorMux and run contract #2 cleanly.
  const second = createHarnessServer({ ...hubOpts, resourceCheckIntervalMs: 50 });
  afterLifo(t, () => second.close());
  const { url: url2 } = await second.listen();
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const snap = await (await fetch(`${url2}/api/leads/${leadId}`)).json();
    if (seq >= 2 && snap.lead?.status === 'ready') break;
    await sleep(40);
  }
  assert.ok(seq >= 2, 'continuation should submit contract #2 after cancelled contract #1');
  // Wait briefly for OS exit of priorMux (stopped by stopConnectRunKnowledge(priorWorker)).
  const exitDeadline = Date.now() + 4000;
  while (Date.now() < exitDeadline && pidExists(priorMux.pid)) await sleep(30);
  assert.equal(pidExists(priorMux.pid), false, 'priorWorker detached mux MUST be stopped when saved contract is cancelled');
});

test('detachedMuxProcessMatches verifies macOS (darwin) ps output and rejects zombies, mismatches, and exited processes', () => {
  const runId = 'wrun_darwin_abc123';
  assert.equal(
    parseDarwinPsOutput(`Ss   /usr/local/bin/node /app/guest-connected-work.mjs --worker-mcp-mux --pair pair-1 --run-id ${runId}`, runId),
    true,
    'active darwin reverse-MCP mux must match',
  );
  assert.equal(
    parseDarwinPsOutput(`Z+   /usr/local/bin/node /app/guest-connected-work.mjs --worker-mcp-mux --run-id ${runId}`, runId),
    false,
    'darwin zombie (Z+) must return false',
  );
  assert.equal(
    parseDarwinPsOutput(`S    /usr/local/bin/node /app/guest-connected-work.mjs --worker-mcp-mux --run-id ${runId}99`, runId),
    false,
    'prefix-only runId must not match',
  );
  assert.equal(
    parseDarwinPsOutput(`S    /usr/local/bin/node /app/guest-connected-work.mjs --run-id ${runId}`, runId),
    false,
    'command without --worker-mcp-mux must not match',
  );
  assert.equal(parseDarwinPsOutput('', runId), false, 'empty ps output must return false');

  const noopKill = () => {};
  assert.equal(
    detachedMuxProcessMatches(4242, runId, {
      platform: 'darwin',
      killCheck: noopKill,
      execPs: () => `S+ /opt/node /srv/guest-connected-work.mjs --worker-mcp-mux --run-id ${runId}\n`,
    }),
    true,
  );
  assert.equal(
    detachedMuxProcessMatches(4242, runId, {
      platform: 'darwin',
      killCheck: noopKill,
      execPs: () => `Z+ /opt/node /srv/guest-connected-work.mjs --worker-mcp-mux --run-id ${runId}\n`,
    }),
    false,
  );
  assert.equal(
    detachedMuxProcessMatches(4242, runId, {
      platform: 'darwin',
      killCheck: noopKill,
      execPs: () => `S /opt/node /srv/guest-connected-work.mjs --worker-mcp-mux --run-id wrun_other\n`,
    }),
    false,
  );
  assert.equal(
    detachedMuxProcessMatches(4242, runId, {
      platform: 'darwin',
      killCheck: noopKill,
      execPs: () => { const err = new Error('exited'); err.status = 1; throw err; },
    }),
    false,
    'ps exit status 1 (PID exited) must return false',
  );
  assert.equal(
    detachedMuxProcessMatches(4242, runId, {
      platform: 'darwin',
      killCheck: noopKill,
      execPs: () => { const err = new Error('ps missing'); err.code = 'ENOENT'; throw err; },
    }),
    null,
    'non-exit ps error must fail-safe to null',
  );
});
