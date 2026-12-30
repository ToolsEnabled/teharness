// A lead's run token must have one value everywhere: in every tool server of a turn, in the turn itself and after a
// hub restart. Two random mints in one turn used to leave the first tool server with a dead token (HTTP 403,
// "requires an active Work lead token" / "requires the current local Work lead token").
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createOperatorGate, leadRunToken, OPERATOR_TOKEN_FILE, workerRunToken } from '../server/lib/operator-auth.mjs';
import { RUN_TOKEN_HEADER, RUN_TOKEN_PATTERN } from '../server/lib/worker-delegation.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempDir = (t, name) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('run tokens are stable per lead, workspace and mode, and never cross between them', (t) => {
  const stateDir = tempDir(t, 'th-run-token-');
  const lead = { id: 'lead-a', workspaceId: 'ws-1' };
  const first = createOperatorGate({ stateDir });
  const act = first.runTokenFor(lead, 'ACT');
  const read = first.runTokenFor(lead, 'READ');
  const worker = first.workerTokenFor(lead, 'w_1');
  first.close();
  const second = createOperatorGate({ stateDir });
  t.after(() => second.close());

  assert.equal(second.runTokenFor(lead, 'ACT'), act, 'a hub restart keeps the token');
  assert.equal(second.runTokenFor(lead, 'READ'), read);
  assert.equal(second.workerTokenFor(lead, 'w_1'), worker);
  for (const token of [act, read, worker]) assert.match(token, RUN_TOKEN_PATTERN);

  const others = [read, worker, second.workerTokenFor(lead, 'w_2'), second.runTokenFor({ ...lead, id: 'lead-b' }, 'ACT'),
    second.runTokenFor({ ...lead, workspaceId: 'ws-2' }, 'ACT')];
  assert.equal(new Set([act, ...others]).size, others.length + 1, 'every scope has its own token');

  assert.equal(second.runTokenMode(act, lead), 'ACT');
  assert.equal(second.runTokenMode(read, lead), 'READ');
  assert.equal(second.runTokenMode(worker, lead), null, 'a worker token is not a lead token');
  assert.equal(second.runTokenMode(act, { ...lead, id: 'lead-b' }), null);
  assert.equal(second.runTokenMode(act, { ...lead, workspaceId: 'ws-2' }), null, 'a moved lead gets a new token');
  for (const bad of [undefined, null, '', 'thrun_x', `${act}x`, [act]]) assert.equal(second.runTokenMode(bad, lead), null);

  // The parts of a scope cannot be shifted into each other.
  const op = `thop_${'A'.repeat(43)}`;
  assert.notEqual(leadRunToken(op, { leadId: 'b', workspaceId: 'a:' }), leadRunToken(op, { leadId: ':b', workspaceId: 'a' }));
  assert.notEqual(workerRunToken(op, { leadId: 'a', workerId: 'b' }), leadRunToken(op, { leadId: 'a', workspaceId: 'b' }));
  assert.notEqual(leadRunToken(op, { leadId: 'a' }), leadRunToken(`thop_${'B'.repeat(43)}`, { leadId: 'a' }));
});

test('no launch path mints its own lead or worker run token, and worker reattach never enters the lead branch', () => {
  const source = fs.readFileSync(path.join(ROOT, 'server', 'teharness-server.mjs'), 'utf8');
  const allowed = /^(?:null|leadToken|operatorGate\.(?:runTokenFor|workerTokenFor)\(.*\))[;,]?$/;
  const assigned = [...source.matchAll(/\.(workerRunToken|workerReachToken)\s*(\|\|=|\?\?=|=)(?!=)\s*([^\n]+)/g)];
  assert.ok(assigned.length >= 8, `found only ${assigned.length} assignments`);
  for (const [line, , , value] of assigned) assert.match(value.trim(), allowed, `not the lead's own token: ${line}`);
  assert.doesNotMatch(source, /(?:workerRunToken|workerReachToken|reachToken)[^\n]*randomBytes/, 'no random run/reach token mint');
  const named = [...source.matchAll(/const leadToken = ([^\n]+)/g)].map((m) => m[1]);
  assert.ok(named.length >= 2);
  for (const value of named) assert.match(value, /^operatorGate\.runTokenFor\(lead, 'ACT'\);$/);

  // Every restoreConnectRunKnowledge call site must declare actorKind explicitly so a delegated worker can never
  // fall through into the lead-token branch.
  const restoreCalls = [...source.matchAll(/(?<!function\s)restoreConnectRunKnowledge\(\{([\s\S]*?)\}\)/g)];
  assert.ok(restoreCalls.length >= 7, `expected >= 7 restoreConnectRunKnowledge calls, found ${restoreCalls.length}`);
  for (const [, argsBody] of restoreCalls) {
    assert.match(argsBody, /actorKind:\s*'(?:worker|lead)'/, `missing explicit actorKind in restoreConnectRunKnowledge call: ${argsBody.trim()}`);
  }
  const reattachFn = source.slice(source.indexOf('async function reattachConnectWorker('), source.indexOf('async function reattachPendingConnectWorker('));
  const pendingFn = source.slice(source.indexOf('async function reattachPendingConnectWorker('), source.indexOf('async function resumeWorker('));
  for (const [name, fnBody] of [['reattachConnectWorker', reattachFn], ['reattachPendingConnectWorker', pendingFn]]) {
    const setIdx = fnBody.indexOf('activeConnectWorkers.set(');
    const restoreIdx = fnBody.indexOf('restoreConnectRunKnowledge(');
    assert.ok(setIdx > 0 && restoreIdx > setIdx, `${name} must register activeConnectWorkers before restoreConnectRunKnowledge`);
  }
});

function startHub(stateDir, onTurn) {
  let pid = 320000;
  return createHarnessServer({
    stateDir, port: 0, host: '127.0.0.1', execMode: 'live-cli', enableFleetHub: false, probeVersionsOnStart: false,
    disableExternalPasskeyRelay: true, operatorAuth: 'transition',
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', healthy: true }),
    readResources: () => ({ availableBytes: 12e9, totalBytes: 16e9, load1m: 0.1, cores: 8, cpuBusyPercent: 2 }),
    spawnImpl: (cmd, args, opts = {}) => {
      if (!/(?:^|[/\\])claude(?:\.exe)?$/i.test(String(cmd))) return spawn(cmd, args, opts);
      const proc = Object.assign(new EventEmitter(), {
        pid: pid += 1, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true,
      });
      let started = false;
      proc.stdin.on('data', () => {
        if (started) return;
        started = true;
        setImmediate(async () => {
          let text = 'RUN_TOKEN_TURN_DONE';
          try { await onTurn(opts.env || {}); } catch (err) { text = `RUN_TOKEN_TURN_FAILED ${err.message}`; }
          proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text })}\n`);
          proc.emit('exit', 0, null);
          proc.emit('close', 0, null);
        });
      });
      return proc;
    },
  });
}

test('a tool server started before a hub restart is still accepted, and a read-only token stays read-only', async (t) => {
  const stateDir = tempDir(t, 'th-run-token-hub-');
  const workDir = tempDir(t, 'th-run-token-work-');
  fs.writeFileSync(path.join(workDir, 'proof.txt'), 'RUN_TOKEN_PROOF\n');
  let turn = null;
  let workspaceId = null;
  const exec = async (url, leadId, token) => {
    const res = await fetch(`${url}/api/leads/${leadId}/workstation-exec`, {
      method: 'POST', headers: { [RUN_TOKEN_HEADER]: token, 'content-type': 'application/json' },
      body: JSON.stringify({ command: 'cat proof.txt', computerId: 'local' }),
    });
    return { status: res.status, body: await res.json() };
  };
  const command = async (url, leadId, token) => (await fetch(`${url}/api/leads/${leadId}/worker-command`,
    { headers: { [RUN_TOKEN_HEADER]: token } })).status;
  const send = async (url, leadId, text, mode) => {
    const headers = { 'content-type': 'application/json', origin: url };
    await fetch(`${url}/api/leads/${leadId}/message`, { method: 'POST', headers, body: JSON.stringify({ text, mode }) });
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      const { lead } = await (await fetch(`${url}/api/leads/${leadId}`, { headers })).json();
      const last = (lead?.messages || []).filter((m) => m.role === 'assistant').at(-1);
      if (lead?.status === 'ready' && turn && /RUN_TOKEN_TURN_/.test(last?.text || '')) return last.text;
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error('the turn did not finish');
  };

  const onTurn = async (env) => {
    const url = env.TEHARNESS_HUB_URL;
    const leadId = env.TEHARNESS_LEAD_ID;
    const readToken = leadRunToken(fs.readFileSync(path.join(stateDir, OPERATOR_TOKEN_FILE), 'utf8').trim(),
      { leadId, workspaceId, mode: 'READ' });
    const started = await fetch(`${url}/api/leads/${leadId}/worker-command`, {
      method: 'POST', headers: { [RUN_TOKEN_HEADER]: readToken, 'content-type': 'application/json' },
      body: JSON.stringify({ task: 'must not start', computerId: 'local' }),
    });
    turn = { token: env.TEHARNESS_RUN_TOKEN, exec: await exec(url, leadId, env.TEHARNESS_RUN_TOKEN),
      command: await command(url, leadId, env.TEHARNESS_RUN_TOKEN),
      readExec: await exec(url, leadId, readToken), readStart: { status: started.status, body: await started.json() } };
  };

  const one = startHub(stateDir, onTurn);
  const { url: urlOne } = await one.listen();
  const created = await (await fetch(`${urlOne}/api/leads`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: urlOne },
    body: JSON.stringify({ name: 'RunTokenLead', provider: 'claude', mode: 'ACT', workspace: workDir }),
  })).json();
  const leadId = created.lead.id;
  workspaceId = created.lead.workspaceId;
  assert.equal(await send(urlOne, leadId, 'First turn', 'ACT'), 'RUN_TOKEN_TURN_DONE');
  const before = turn;
  assert.equal(before.exec.status, 200, JSON.stringify(before.exec.body));
  assert.equal(before.command, 200);
  // A read-only token inside a work turn keeps read-only rights: nothing runs or starts on the lead's own computer.
  for (const refused of [before.readExec, before.readStart]) {
    assert.equal(refused.status, 403);
    assert.match(refused.body.message, /^In this turn .* only the other designated workstations/);
  }
  assert.equal(await command(urlOne, leadId, before.token), 403, 'delegation still ends with the turn');
  await one.close();
  assert.equal(fs.readFileSync(path.join(stateDir, 'harness-state.json'), 'utf8').includes(before.token), false,
    'the token is never written to the saved state');

  const two = startHub(stateDir, onTurn);
  const { url: urlTwo } = await two.listen();
  t.after(() => two.close());
  const survived = await exec(urlTwo, leadId, before.token);
  assert.equal(survived.status, 200, `a surviving tool server is refused after a restart: ${JSON.stringify(survived.body)}`);
  assert.equal(survived.body.exec?.stdout?.trim(), 'RUN_TOKEN_PROOF');

  turn = null;
  assert.equal(await send(urlTwo, leadId, 'Second turn', 'ACT'), 'RUN_TOKEN_TURN_DONE');
  assert.equal(turn.token, before.token, 'the next turn and the next hub use the same token');
  assert.equal(turn.exec.status, 200);
  assert.equal(turn.command, 200);
  assert.equal((await exec(urlTwo, leadId, `thrun_${'z'.repeat(43)}`)).status, 403, 'an unknown token is refused');
  assert.equal((await exec(urlTwo, 'lead-other', before.token)).status, 403, 'another lead is refused');
});

test('delegated Connect worker reattach gets workerTokenFor (never lead ACT token) even while a lead turn is live', async () => {
  const PAIR = 'pair-55555555555555555555555555555555';
  const REMOTE_NAME = 'WORK-REMOTE';
  const REMOTE_FOLDER = '/srv/dev/Work';
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-reattach-tok-state-'));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-reattach-tok-work-'));
  fs.writeFileSync(path.join(workDir, 'proof.txt'), 'LOCAL_LEAD_SECRET\n');
  const tokenFile = path.join(stateDir, 'bridge.token');
  fs.writeFileSync(tokenFile, 'reattach-broker-tok-0123456789\n', { mode: 0o600 });

  let releaseInspect = null;
  const inspectGate = new Promise((resolve) => { releaseInspect = resolve; });
  let holdInspect = false;
  const streams = new Set();
  const device = {
    pairId: PAIR,
    computerId: 'device-remote-reattach',
    name: REMOTE_NAME,
    state: 'connected',
    allowWorkers: true,
    workAllowed: true,
    folder: REMOTE_FOLDER,
    platform: 'linux',
    arch: 'x64',
    cliCapabilities: { claude: true, codex: true, grok: true, gemini: true },
    resources: { cpuCount: 8, cpuBusyPercent: 5, totalMemBytes: 32e9, availMemBytes: 24e9, freeDiskBytes: 150e9 },
  };
  const broker = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/device/events') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write('\n');
        streams.add(res);
        req.on('close', () => streams.delete(res));
        return;
      }
      if (body.op === 'status') {
        res.end(JSON.stringify({ ok: true, value: { computers: [{ ...device }] } }));
        return;
      }
      if (body.op === 'probe') {
        res.end(JSON.stringify({ ok: true, value: { ...device, available: true } }));
        return;
      }
      res.end(JSON.stringify({ ok: true, value: {} }));
    });
  });
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  const brokerUrl = `http://127.0.0.1:${broker.address().port}`;
  let hubOne = null;
  let hubTwo = null;
  let releaseLeadTurn = () => {};
  try {

  const contractState = {
    fc_reattach_pending_1: 'in_progress',
    fc_reattach_direct_2: 'in_progress',
  };
  const muxAttaches = [];
  const directConnectWorkTransport = {
    workerMcpMuxAlive: () => false,
    stopWorkerMcpMux: () => {},
    async attachWorkerMcpMux(pairId, opts = {}) {
      muxAttaches.push({
        pairId,
        runId: opts.runId,
        catalog: opts.workerMcpCatalog || {},
      });
      return { ok: true, pid: 99000 + muxAttaches.length };
    },
    async call(_pairId, method, args = {}) {
      if (method === 'inspect') {
        if (holdInspect) await inspectGate;
        const cid = args.contractId || (args.idempotencyKey === 'idem_reattach_direct_2' ? 'fc_reattach_direct_2' : 'fc_reattach_pending_1');
        const st = contractState[cid] || 'in_progress';
        if (st === 'completed') {
          return { contractId: cid, status: 'completed', revision: 2, summary: 'DONE', tasks: [{ id: 't1', status: 'completed', output: 'DONE' }] };
        }
        return { contractId: cid, status: 'in_progress', revision: 1 };
      }
      if (method === 'cancel') return { contractId: args.contractId, status: 'cancelled' };
      return {};
    },
  };

  // Hub 1: create lead and save initial state, then stop cleanly.
  hubOne = createHarnessServer({
    stateDir, port: 0, host: '127.0.0.1', execMode: 'live-cli', enableFleetHub: false, probeVersionsOnStart: false,
    disableExternalPasskeyRelay: true, operatorAuth: 'transition',
    connectConfig: { brokerUrl, tokenFile },
    directConnectWorkTransport,
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', healthy: true }),
    readResources: () => ({ availableBytes: 12e9, totalBytes: 16e9, load1m: 0.1, cores: 8, cpuBusyPercent: 2 }),
  });
  const { url: urlOne } = await hubOne.listen();
  const created = await (await fetch(`${urlOne}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: urlOne },
    body: JSON.stringify({ name: 'ConnectReattachLead', provider: 'claude', mode: 'ACT', workspace: workDir }),
  })).json();
  const leadId = created.lead.id;
  const workspaceId = created.lead.workspaceId;
  await hubOne.close();
  hubOne = null;

  // Seed two delegated Connect workers onto the saved lead:
  //   1. w_reattach_pending_1 -> startup recovery marks connectReattach.pending -> reattachPendingConnectWorker
  //   2. w_reattach_direct_2  -> interrupted with restartDispatch.pending      -> resumeWorker -> reattachConnectWorker
  const statePath = path.join(stateDir, 'harness-state.json');
  const savedState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const savedLead = savedState.leads.find((l) => l.id === leadId);
  assert.ok(savedLead, 'saved lead must exist in harness-state.json');
  const nowIso = new Date().toISOString();
  savedLead.workers = [
    {
      id: 'w_reattach_pending_1',
      name: 'reattach-pending-1',
      status: 'running',
      placement: 'connect',
      computerId: PAIR,
      computerName: REMOTE_NAME,
      provider: 'claude',
      mode: 'ACT',
      folder: REMOTE_FOLDER,
      objective: 'Pending restart worker',
      dispatchSource: 'lead',
      contractId: 'fc_reattach_pending_1',
      mcpRunId: 'wrun_reattach_pending_1',
      connectStartedAt: nowIso,
      connectRoute: { kind: 'worker', direct: true, pairId: PAIR },
      logs: [],
    },
    {
      id: 'w_reattach_direct_2',
      name: 'reattach-direct-2',
      status: 'interrupted',
      placement: 'connect',
      computerId: PAIR,
      computerName: REMOTE_NAME,
      provider: 'claude',
      mode: 'ACT',
      folder: REMOTE_FOLDER,
      objective: 'Restart-dispatch worker',
      dispatchSource: 'lead',
      contractId: 'fc_reattach_direct_2',
      mcpRunId: 'wrun_reattach_direct_2',
      connectStartedAt: nowIso,
      connectRoute: { kind: 'worker', direct: true, pairId: PAIR },
      restartDispatch: {
        pending: true,
        placement: 'connect',
        execMode: 'live-cli',
        pairId: PAIR,
        usedDirect: true,
        contractId: 'fc_reattach_direct_2',
        idempotencyKey: 'idem_reattach_direct_2',
        mcpRunId: 'wrun_reattach_direct_2',
        startedAt: nowIso,
      },
      logs: [],
    },
  ];
  fs.writeFileSync(statePath, JSON.stringify(savedState, null, 2));

  // Hub 2: hold direct inspect until a live READ lead turn is active in activeRuns, then let both delegated workers reattach.
  holdInspect = true;
  let markTurnLive = null;
  const turnLive = new Promise((resolve) => { markTurnLive = resolve; });
  const leadTurnHold = new Promise((resolve) => { releaseLeadTurn = resolve; });
  let fakePid = 330000;

  hubTwo = createHarnessServer({
    stateDir, port: 0, host: '127.0.0.1', execMode: 'live-cli', enableFleetHub: false, probeVersionsOnStart: false,
    disableExternalPasskeyRelay: true, operatorAuth: 'transition',
    connectConfig: { brokerUrl, tokenFile },
    directConnectWorkTransport,
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', healthy: true }),
    readResources: () => ({ availableBytes: 12e9, totalBytes: 16e9, load1m: 0.1, cores: 8, cpuBusyPercent: 2 }),
    spawnImpl: (cmd, args, opts = {}) => {
      if (!/(?:^|[/\\])claude(?:\.exe)?$/i.test(String(cmd))) return spawn(cmd, args, opts);
      const proc = Object.assign(new EventEmitter(), {
        pid: fakePid += 1, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true,
      });
      let started = false;
      proc.stdin.on('data', () => {
        if (started) return;
        started = true;
        markTurnLive(opts.env || {});
        void leadTurnHold.then(() => {
          proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'READ_TURN_DONE' })}\n`);
          proc.emit('exit', 0, null);
          proc.emit('close', 0, null);
        });
      });
      return proc;
    },
  });
  const { url: urlTwo } = await hubTwo.listen();

  // Start a live READ lead turn so activeRuns.get(leadId) holds an active run while both delegated workers reattach.
  const msgRes = await fetch(`${urlTwo}/api/leads/${leadId}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: urlTwo },
    body: JSON.stringify({ text: 'Check status read-only', mode: 'READ' }),
  });
  assert.ok([200, 202].includes(msgRes.status), `message failed: ${msgRes.status}`);
  await Promise.race([
    turnLive,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting for live READ lead turn')), 10_000)),
  ]);

  // Release direct inspect so reattachPendingConnectWorker and reattachConnectWorker both restore while the lead turn is live.
  holdInspect = false;
  releaseInspect();
  const waitMux = async (runId) => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const hit = muxAttaches.find((m) => m.runId === runId);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error(`timed out waiting for attachWorkerMcpMux(${runId}); seen=${muxAttaches.map((m) => m.runId).join(',')}`);
  };
  const pendingMux = await waitMux('wrun_reattach_pending_1');
  const directMux = await waitMux('wrun_reattach_direct_2');

  const opToken = fs.readFileSync(path.join(stateDir, OPERATOR_TOKEN_FILE), 'utf8').trim();
  const leadActToken = leadRunToken(opToken, { leadId, workspaceId, mode: 'ACT' });
  const leadReadToken = leadRunToken(opToken, { leadId, workspaceId, mode: 'READ' });

  const checks = [
    { label: 'reattachPendingConnectWorker', workerId: 'w_reattach_pending_1', mux: pendingMux },
    { label: 'reattachConnectWorker', workerId: 'w_reattach_direct_2', mux: directMux },
  ];
  for (const { label, workerId, mux } of checks) {
    assert.equal(mux.catalog['teharness-workers'], undefined, `${label}: delegated worker must never receive teharness-workers`);
    assert.ok(mux.catalog.workstations?.env?.TEHARNESS_RUN_TOKEN, `${label}: delegated worker should receive its reach MCP token`);
    const gotToken = mux.catalog.workstations.env.TEHARNESS_RUN_TOKEN;
    const expectedWorkerToken = workerRunToken(opToken, { leadId, workspaceId, workerId });
    assert.equal(gotToken, expectedWorkerToken, `${label}: delegated worker must get workerTokenFor(lead, workerId)`);
    assert.notEqual(gotToken, leadActToken, `${label}: delegated worker must never receive lead ACT token`);
    assert.notEqual(gotToken, leadReadToken, `${label}: delegated worker must never receive lead READ token`);

    // Delegated worker token is strictly reach-only from PAIR (kind=connect-worker): it cannot use auto placement
    // or spawn/exec on its own computer as a lead ACT token could.
    const startAuto = await fetch(`${urlTwo}/api/leads/${leadId}/worker-command`, {
      method: 'POST',
      headers: { [RUN_TOKEN_HEADER]: gotToken, 'content-type': 'application/json' },
      body: JSON.stringify({ task: 'must not auto-delegate', computerId: 'auto' }),
    });
    assert.equal(startAuto.status, 403, `${label}: worker token must be refused on auto worker-command`);

    const startSelf = await fetch(`${urlTwo}/api/leads/${leadId}/worker-command`, {
      method: 'POST',
      headers: { [RUN_TOKEN_HEADER]: gotToken, 'content-type': 'application/json' },
      body: JSON.stringify({ task: 'must not delegate on own computer', computerId: PAIR }),
    });
    assert.equal(startSelf.status, 403, `${label}: worker token must be refused on own-computer worker-command`);

    const selfExec = await fetch(`${urlTwo}/api/leads/${leadId}/workstation-exec`, {
      method: 'POST',
      headers: { [RUN_TOKEN_HEADER]: gotToken, 'content-type': 'application/json' },
      body: JSON.stringify({ command: 'echo must-not-run', computerId: PAIR }),
    });
    assert.equal(selfExec.status, 403, `${label}: worker reach token must be refused on own-computer workstation-exec`);
  }

  // The active READ lead turn must stay READ / reach-only (worker reattach must not overwrite workerRunToken or clear reachOnly).
  const readLocalExec = await fetch(`${urlTwo}/api/leads/${leadId}/workstation-exec`, {
    method: 'POST',
    headers: { [RUN_TOKEN_HEADER]: leadReadToken, 'content-type': 'application/json' },
    body: JSON.stringify({ command: 'cat proof.txt', computerId: 'local' }),
  });
  assert.equal(readLocalExec.status, 403, 'active READ turn must remain reach-only after delegated worker reattach');

  // Complete both remote contracts and verify worker reach tokens are revoked upon completion.
  contractState.fc_reattach_pending_1 = 'completed';
  contractState.fc_reattach_direct_2 = 'completed';
  const doneDeadline = Date.now() + 15_000;
  while (Date.now() < doneDeadline) {
    const { lead } = await (await fetch(`${urlTwo}/api/leads/${leadId}`, { headers: { origin: urlTwo } })).json();
    const w1 = (lead?.workers || []).find((w) => w.id === 'w_reattach_pending_1');
    const w2 = (lead?.workers || []).find((w) => w.id === 'w_reattach_direct_2');
    if (w1?.status === 'done' && w2?.status === 'done') break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const afterDone = await (await fetch(`${urlTwo}/api/leads/${leadId}`, { headers: { origin: urlTwo } })).json();
  assert.equal(afterDone.lead.workers.find((w) => w.id === 'w_reattach_pending_1')?.status, 'done');
  assert.equal(afterDone.lead.workers.find((w) => w.id === 'w_reattach_direct_2')?.status, 'done');
  for (const { label, mux } of checks) {
    const tok = mux.catalog.workstations.env.TEHARNESS_RUN_TOKEN;
    const postList = await fetch(`${urlTwo}/api/leads/${leadId}/worker-command`, {
      headers: { [RUN_TOKEN_HEADER]: tok },
    });
    assert.equal(postList.status, 403, `${label}: completed worker token must be revoked on worker-command`);
    const postExec = await fetch(`${urlTwo}/api/leads/${leadId}/workstation-exec`, {
      method: 'POST',
      headers: { [RUN_TOKEN_HEADER]: tok, 'content-type': 'application/json' },
      body: JSON.stringify({ command: 'cat proof.txt', computerId: 'local' }),
    });
    assert.equal(postExec.status, 403, `${label}: completed worker reach token must be revoked on workstation-exec`);
  }

  releaseLeadTurn();
  const readyDeadline = Date.now() + 10_000;
  while (Date.now() < readyDeadline) {
    const { lead } = await (await fetch(`${urlTwo}/api/leads/${leadId}`, { headers: { origin: urlTwo } })).json();
    if (lead?.status === 'ready') break;
    await new Promise((r) => setTimeout(r, 40));
  }
  } finally {
    releaseLeadTurn();
    releaseInspect();
    if (hubTwo) { await hubTwo.close(); hubTwo = null; }
    if (hubOne) { await hubOne.close(); hubOne = null; }
    for (const s of streams) { try { s.end(); } catch {} }
    broker.closeAllConnections?.();
    await new Promise((resolve) => broker.close(resolve));
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
