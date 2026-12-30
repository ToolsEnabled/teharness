import { healthyResources } from './fixture-resources.mjs';
import assert from 'node:assert/strict';
import childProcess, { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { buildDriverLaunchSpec } from '../server/lib/engine-drivers.mjs';
import { BUNDLED_FLEET_CLI } from '../server/lib/fleet-hub-bridge.mjs';
import { DELEGATION_ENV, RUN_TOKEN_HEADER, RUN_TOKEN_PATTERN } from '../server/lib/worker-delegation.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { knowledgeMissNotice } from '../server/vendor/fleet/connected-computer/guest-connected-work.mjs';
import { installFakeProc, processes } from './fake-proc.mjs';

const execFileAsync = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/teharness.mjs', import.meta.url));

async function until(check) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(20);
  }
  assert.fail('Expected fixture event before timeout');
}

async function fixture(t, { journal = false, connectRows, remoteKnowledgePolicy } = {}) {
  const nativeJournal = journal && process.platform === 'linux';
  const restoreProc = nativeJournal ? installFakeProc() : null;
  const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-delegation-')));
  const stateDir = path.join(folder, 'state');
  const accountHome = path.join(folder, 'fixture-account');
  fs.mkdirSync(accountHome);
  const tokenFile = path.join(folder, 'connect.token');
  if (connectRows) fs.writeFileSync(tokenFile, 'fixture-connect-token', { mode: 0o600 });
  // The hub's detached Knowledge mux is a separate process: it needs a real broker for its reverse-MCP event stream
  // and frame acknowledgements. Work calls from the hub itself still go through fetchImpl below.
  const directSubmits = [];
  let brokerUrl = 'http://127.0.0.1:1';
  if (connectRows) {
    const streams = new Set();
    const broker = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (req.headers.authorization !== 'Bearer fixture-connect-token') { res.writeHead(401); res.end('{}'); return; }
        if (req.url === '/v1/device/events') {
          res.writeHead(200, { 'content-type': 'application/x-ndjson' });
          res.write('\n');
          streams.add(res);
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, value: {} }));
      });
    });
    await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
    brokerUrl = `http://127.0.0.1:${broker.address().port}`;
    t.after(() => new Promise((resolve) => {
      for (const res of streams) { try { res.end(); } catch {} }
      broker.closeAllConnections?.();
      broker.close(() => resolve());
    }));
  }
  const attempts = [];
  const identity = (pid, parent) => ({ parent, startTime: String(pid), group: pid, session: pid, command: process.execPath });
  if (nativeJournal) processes.set(process.pid, identity(process.pid, process.ppid));
  let hub;
  let url;
  t.after(async () => {
    await hub?.close();
    if (nativeJournal) processes.delete(process.pid);
    restoreProc?.();
    await fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const spawnImpl = (program, args, { env, cwd }) => {
    if (program === process.execPath) return execFile(program, args, { env, cwd });
    assert.equal(path.basename(program).replace(/\.exe$/i, ''), 'claude');
    const proc = nativeJournal
      ? spawn(process.execPath, ['-e', `
          process.stdin.setEncoding('utf8');
          process.stdin.on('data', (data) => process.send(data));
          process.on('message', (event) => process.stdout.write(JSON.stringify(event) + '\\n'));
        `], { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] })
      : new EventEmitter();
    if (!nativeJournal) {
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.exitCode = null;
      proc.kill = () => {
        if (proc.exitCode !== null) return;
        proc.exitCode = 0;
        queueMicrotask(() => proc.emit('exit', 0, null));
      };
    }
    const id = `fixture-thread-${attempts.length + 1}`;
    const emit = (payload) => nativeJournal
      ? proc.send(payload) : proc.stdout.write(JSON.stringify(payload) + '\n');
    const attempt = {
      env, args, cwd,
      delta(text) {
        emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
      },
      finish(output = 'Fixture acknowledgment', failed = false) {
        emit({ type: 'result', is_error: failed, result: output, usage: { input_tokens: 2, output_tokens: 3 } });
      },
    };
    attempts.push(attempt);
    const consume = (data) => {
      attempt.prompt = JSON.parse(String(data)).message.content[0].text;
      emit({ type: 'system', subtype: 'init', session_id: id });
    };
    if (nativeJournal) {
      processes.set(proc.pid, identity(proc.pid, process.pid));
      proc.on('exit', () => processes.delete(proc.pid));
      proc.on('message', consume);
    } else proc.stdin.on('data', consume);
    return proc;
  };

  const start = async () => {
    hub = createHarnessServer({
      host: '127.0.0.1', port: 0, stateDir, execMode: 'live-cli',
      readResources: healthyResources,
      localLlmUrl: 'http://127.0.0.1:1',
      subscriptionResumeIntervalMs: 40,
      detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude' }),
      spawnImpl,
      ...(connectRows ? {
        enableFleetHub: true,
        attachConnectors: false,
        connectConfig: { brokerUrl, tokenFile, localName: 'fixture-hub' },
        ...(remoteKnowledgePolicy ? { remoteKnowledgePolicy } : {}),
        fetchImpl: async (url, options) => {
          if (new URL(url).pathname !== '/v1/device/call') return Response.json({}, { status: 404 });
          const { op, params } = JSON.parse(options.body);
          if (op === 'work' && params?.method === 'submit') directSubmits.push(params);
          return Response.json({ ok: true, value: op === 'status' ? { computers: connectRows } : healthyResources() });
        },
      } : {}),
    });
    ({ url } = await hub.listen());
  };
  const close = async () => {
    await hub.close();
    hub = null;
  };
  const request = async (pathname, body, headers = {}) => {
    const response = await fetch(url + pathname, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };
  const addLead = async (extra = {}) => {
    const response = await request('/api/leads', {
      name: 'Fixture lead', provider: 'claude', workspace: folder, mode: 'ACT', ...extra,
    });
    assert.equal(response.status, 201, JSON.stringify(response.data));
    return response.data.lead.id;
  };
  const chat = async (id, prompt, extra = {}) => {
    const sent = await request(`/api/leads/${id}/message`, { text: prompt, ...extra });
    assert.equal(sent.status, 200, JSON.stringify(sent.data));
    return sent.data.assistantMsg.id;
  };
  const command = (id, suffix = '', body, token, headers = {}) =>
    request(`/api/leads/${id}/worker-command${suffix}`, body, { ...(token ? { [RUN_TOKEN_HEADER]: token } : {}), ...headers });
  const getLead = async (id) => (await request('/api/state')).data.leads.find((lead) => lead.id === id);
  const attemptFor = (text) => until(() => attempts.find((attempt) => attempt.prompt?.includes(text)));
  await start();
  const account = await request('/api/telogins', {
    action: 'update', id: 'acc-claude-local', enabled: true, profileDir: accountHome,
  });
  assert.equal(account.status, 200, JSON.stringify(account.data));
  return { start, close, request, addLead, chat, getLead, command, attemptFor, attempts, stateDir, folder, accountHome, directSubmits };
}

function runCli(attempt, ...args) {
  return execFileAsync(process.execPath, [cli, 'worker', ...args], {
    cwd: attempt.cwd,
    env: attempt.env,
    timeout: attempt.cliTimeout ?? 7500,
  });
}

function results(lead) {
  return lead.messages.filter((message) => message.kind === 'worker-result');
}

test('the worker CLI dispatches authorized Connect targets and reads both terminal outcomes by worker ID', async (t) => {
  const home = 'C:\\Users\\user\\Work Folder';
  const peer = (name, letter, extra) => ({
    name, pairId: `pair-${letter.repeat(32)}`, computerId: `device-${letter}`,
    folder: home, platform: 'win32', state: 'connected', allowWorkers: true, workAllowed: true, ...extra,
  });
  const target = peer('Workstation', 'a');
  const viewer = peer('Viewer', 'b', { allowWorkers: false, workAllowed: false });
  const ungranted = peer('Other workspace', 'c');
  const offline = peer('Offline', 'd', { state: 'offline' });
  const contracts = new Map();
  const originalSpawn = childProcess.spawn;

  // Substitute job receipts at the Fleet subprocess boundary. The actual Fleet
  // review still runs before the bridge reaches submission.
  const fleetSpawn = t.mock.method(childProcess, 'spawn', (program, args, options) => {
    const tool = args.at(-2);
    if (args[0] !== BUNDLED_FLEET_CLI || args[1] !== 'call'
      || !['fleet.contract.submit', 'fleet.contract.inspect'].includes(tool)) {
      return originalSpawn(program, args, options);
    }
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.exitCode = null;
    let input = '';
    proc.stdin.on('data', (chunk) => { input += chunk; });
    proc.stdin.on('end', () => {
      const payload = JSON.parse(input);
      let outcome;
      if (tool === 'fleet.contract.submit') {
        const contractId = `fc_fixture_${contracts.size + 1}`;
        outcome = { contractId, status: 'in_progress' };
        contracts.set(contractId, { payload, outcome });
      } else {
        outcome = { contract: contracts.get(payload.contractId).outcome };
      }
      proc.stdout.end(JSON.stringify(outcome) + '\n');
      proc.exitCode = 0;
      proc.emit('close', 0);
    });
    return proc;
  });
  syncBuiltinESMExports();
  t.after(() => { fleetSpawn.mock.restore(); syncBuiltinESMExports(); });

  // Explicit notice opt-out: the fixture peer answers the direct submit without a contract, so the hub falls back to
  // the Fleet-hub route, which carries no Knowledge. Strict (the default) refuses that; see the next test.
  const f = await fixture(t, { connectRows: [target, viewer, ungranted, offline], remoteKnowledgePolicy: 'notice' });
  const fleet = await f.request('/api/fleet');
  assert.equal(fleet.status, 200, JSON.stringify(fleet.data));
  assert.equal(fleet.data.fleet.running, true);
  const workspaceId = 'ws-connect-workers';
  const workspace = await f.request('/api/workspaces', {
    action: 'upsert', id: workspaceId, name: 'Connect fixture', path: f.folder, computerId: 'local',
    computers: ['local', target.pairId, viewer.pairId, offline.pairId].map((computerId) => ({ computerId, allowWorkers: true })),
  });
  assert.equal(workspace.status, 200, JSON.stringify(workspace.data));
  // Older clients still send the removed per-lead and per-turn limits: the request succeeds and they limit nothing.
  assert.equal((await f.request('/api/settings', {
    fleetMode: 'normal', actPermission: 'ask', maxWorkersPerLead: 1, maxWorkersPerTurn: 2,
  })).status, 200);
  const id = await f.addLead({ workspaceId, mode: 'READ' });
  const other = await f.addLead();
  const replyId = await f.chat(id, 'Keep the Connect worker parent open', { mode: 'ACT' });
  const parent = await f.attemptFor('Keep the Connect worker parent open');
  parent.cliTimeout = 20_000;
  const token = parent.env.TEHARNESS_RUN_TOKEN;
  const jsonCommand = async (...args) => JSON.parse((await runCli(parent, ...args)).stdout);
  const dispatch = (computerId, extra = {}) => f.command(id, '', { task: 'Inspect fixture files', computerId, ...extra }, token);

  assert.equal((await dispatch(target.pairId)).data.error, 'worker_approval_unavailable');
  assert.equal((await f.request('/api/settings', { actPermission: 'accept-edits' })).status, 200);
  assert.match((await runCli(parent, '--help')).stdout, /--computer <id>/);
  await assert.rejects(runCli(parent, 'start', '--task', 'Fixture', '--computer'), /Invalid or repeated/);
  await assert.rejects(runCli(parent, 'start', '--task', 'Fixture', '--computer', target.pairId, '--computer', 'local'), /Invalid or repeated/);
  assert.equal((await f.command(other, '', { task: 'Refuse', computerId: target.pairId }, token)).status, 403);
  assert.equal((await dispatch('invalid/target')).data.error, 'invalid_worker_computer');
  assert.equal((await dispatch('unknown')).data.error, 'computer_not_found');
  assert.equal((await dispatch(viewer.pairId)).data.error, 'worker_computer_not_allowed');
  assert.equal((await dispatch(ungranted.pairId)).data.error, 'worker_computer_not_allowed');
  assert.equal((await dispatch(offline.pairId)).data.error, 'computer_unreachable');
  assert.equal((await dispatch(target.pairId, { folder: 'C:\\Outside' })).data.error, 'worker_computer_not_allowed');
  assert.equal((await dispatch(target.pairId, { kind: 'teci-api' })).data.error, 'invalid_worker_kind');
  assert.equal((await dispatch(target.pairId, { provider: 'ollama' })).data.error, 'unsupported_worker_provider');
  assert.equal(contracts.size, 0);

  const waited = runCli(parent, 'start', '--task', 'Inspect the Connect fixture', '--computer', target.pairId,
    '--provider', 'codex', '--model', 'gpt-6.2-sol', '--effort', 'high', '--folder', home, '--wait');
  void waited.catch(() => {});
  const first = await until(async () => {
    const started = contracts.values().next().value;
    if (started) return started;
    const { data } = await f.command(id, '', undefined, token);
    const failure = data.workers?.find((worker) => worker.status === 'failed');
    if (failure) {
      const terminal = await f.command(id, `/${failure.id}/result`, undefined, token);
      assert.fail(terminal.data.worker.error);
    }
    return false;
  });
  assert.equal(first.payload.contract.computerId, target.computerId);
  assert.equal(first.payload.contract.scope.folder, home);
  assert.match(first.payload.contract.scope.prompt, /Keep changes scoped/);
  // The direct submit carried the workspace's Knowledge over reverse-MCP; the Fleet-hub fallback could not and says so.
  assert.equal(f.directSubmits.length >= 1, true);
  assert.deepEqual(f.directSubmits[0].mcpServers.filter((s) => s !== 'tevault'), ['knowledge', 'computer']);
  assert.match(f.directSubmits[0].mcpRunId, /^wrun_/);
  assert.equal(f.directSubmits[0].args.contract.objective.includes('KNOWLEDGE NOT ATTACHED'), false);
  assert.equal(first.payload.contract.objective, knowledgeMissNotice('fleet_hub_route_carries_no_knowledge') + 'Inspect the Connect fixture');
  assert.equal(first.payload.contract.provider, 'codex');
  assert.equal(first.payload.contract.model, 'gpt-6.2-sol');
  assert.equal(first.payload.contract.vendorEffort, 'high');
  assert.equal(JSON.stringify(first.payload).includes(token), false);
  const { workers: [running] } = await jsonCommand('status');
  assert.equal(running.status, 'running');
  assert.equal(running.computerId, target.pairId);
  {
    const current = (await f.getLead(id)).workers.find(w => w.id === running.id);
    assert.equal(current.status, 'running');
    const start = Date.parse(current.runStartedAt);
    assert.ok(start > 0 && start <= Date.now(), 'current worker exposes its start to the GUI');
  }
  assert.equal(running.parentReplyId, replyId);
  assert.equal(running.dispatchSource, 'lead');
  assert.equal((await jsonCommand('status', running.id)).worker.status, 'running');
  assert.equal((await f.command(id, `/${running.id}/result`, undefined, token)).status, 409);
  assert.equal((await f.command(other, `/${running.id}/result`, undefined, token)).status, 403);
  // No per-lead limit: a second Connect worker starts while the first is still running
  // (the removed maxWorkersPerLead=1 sent above used to refuse it with worker_lead_limit).
  const concurrent = await dispatch(target.pairId, { task: 'Inspect the Connect fixture concurrently' });
  assert.equal(concurrent.status, 201, JSON.stringify(concurrent.data));
  const second = await until(() => contracts.get('fc_fixture_2'));
  assert.equal(second.payload.contract.objective, knowledgeMissNotice('fleet_hub_route_carries_no_knowledge') + 'Inspect the Connect fixture concurrently');
  assert.equal(contracts.size, 2);
  assert.equal((await jsonCommand('status', running.id)).worker.status, 'running');
  Object.assign(second.outcome, { status: 'completed', checkedOutcome: { status: 'verified', summary: 'Concurrent remote result' } });
  await until(async () => (await jsonCommand('status', concurrent.data.worker.id)).worker.status === 'done');
  Object.assign(first.outcome, { status: 'completed', checkedOutcome: { status: 'verified', summary: 'Checked remote result' } });
  const [receipt, result] = (await waited).stdout.trim().split('\n').map(JSON.parse);
  assert.equal(receipt.worker.id, running.id);
  assert.equal(result.worker.status, 'done');
  assert.equal(result.worker.output, 'Checked remote result');
  assert.deepEqual(await jsonCommand('result', running.id), result);
  const archive = JSON.parse(fs.readFileSync(path.join(f.stateDir, 'worker-results', id, `${running.id}.json`), 'utf8'));
  assert.equal(archive.output, result.worker.output);
  assert.equal(archive.computerId, target.pairId);
  const stopFinished = await f.request(`/api/leads/${id}/workers/${running.id}/stop`, {});
  assert.equal(stopFinished.data.stopped, false);
  assert.deepEqual(await jsonCommand('result', running.id), result);

  const failed = runCli(parent, 'start', '--task', 'Inspect the second fixture', '--computer', target.computerId, '--wait');
  const failure = assert.rejects(failed, (err) => {
    assert.equal(err.code, 1);
    const [accepted, terminal] = err.stdout.trim().split('\n').map(JSON.parse);
    assert.equal(terminal.worker.id, accepted.worker.id);
    assert.equal(terminal.worker.status, 'failed');
    assert.equal(terminal.worker.error, 'Fixture remote failure');
    return true;
  });
  const third = await until(() => contracts.get('fc_fixture_3'));
  assert.equal(third.payload.contract.scope.folder, home);
  assert.equal(third.payload.contract.provider, 'claude');
  Object.assign(third.outcome, { status: 'failed', failure: { message: 'Fixture remote failure' } });
  await failure;
  // No per-turn limit: this turn admitted three workers although the removed maxWorkersPerTurn=2 was sent.
  const parentReply = (await f.getLead(id)).messages.find((message) => message.id === replyId);
  assert.equal(parentReply.delegatedWorkersStarted, 3);
  assert.equal(f.attempts.length, 1);
  assert.equal((await f.getLead(id)).pendingWorkerResults.length, 3);
  parent.finish();
  // Each result is its own follow-up turn, oldest first: the concurrent worker finished before the first one.
  (await f.attemptFor(`(${concurrent.data.worker.id}) finished`)).finish();
  const followup = await f.attemptFor(`(${running.id}) finished`);
  assert.equal((await f.command(id, `/${running.id}/result`, undefined, token)).status, 403);
  await assert.rejects(runCli(parent, 'status', running.id), /requires the current local Work lead token/);
  followup.finish();
});

test('strict default: a Connect worker never falls back to the Knowledge-less Fleet-hub route', async (t) => {
  const home = 'C:\\Users\\user\\Work Folder';
  const target = {
    name: 'Workstation', pairId: `pair-${'a'.repeat(32)}`, computerId: 'device-a',
    folder: home, platform: 'win32', state: 'connected', allowWorkers: true, workAllowed: true,
  };
  const fleetSubmits = [];
  const originalSpawn = childProcess.spawn;
  const fleetSpawn = t.mock.method(childProcess, 'spawn', (program, args, options) => {
    if (args[0] === BUNDLED_FLEET_CLI && args[1] === 'call' && args.at(-2) === 'fleet.contract.submit') fleetSubmits.push(args);
    return originalSpawn(program, args, options);
  });
  syncBuiltinESMExports();
  t.after(() => { fleetSpawn.mock.restore(); syncBuiltinESMExports(); });

  const f = await fixture(t, { connectRows: [target] });
  const workspaceId = 'ws-connect-strict';
  assert.equal((await f.request('/api/workspaces', {
    action: 'upsert', id: workspaceId, name: 'Connect strict', path: f.folder, computerId: 'local',
    computers: ['local', target.pairId].map((computerId) => ({ computerId, allowWorkers: true })),
  })).status, 200);
  assert.equal((await f.request('/api/settings', {
    fleetMode: 'normal', actPermission: 'accept-edits', maxWorkersPerLead: 1, maxWorkersPerTurn: 2,
  })).status, 200);
  const id = await f.addLead({ workspaceId, mode: 'READ' });
  await f.chat(id, 'Keep the strict Connect parent open', { mode: 'ACT' });
  const parent = await f.attemptFor('Keep the strict Connect parent open');
  const token = parent.env.TEHARNESS_RUN_TOKEN;
  const started = await f.command(id, '', { task: 'Inspect strictly', computerId: target.pairId, folder: home, provider: 'codex' }, token);
  assert.equal(started.status < 300, true, JSON.stringify(started.data));
  const failed = await until(async () => {
    const { data } = await f.command(id, '', undefined, token);
    return data.workers?.find((worker) => worker.status === 'failed') || false;
  });
  const terminal = await f.command(id, `/${failed.id}/result`, undefined, token);
  assert.match(terminal.data.worker.error, /KNOWLEDGE_UNAVAILABLE: .*fleet_hub_route_carries_no_knowledge/);
  // Knowledge was attached on the direct route; the refusal is only for the blind fallback.
  assert.deepEqual(f.directSubmits[0]?.mcpServers?.filter((s) => s !== 'tevault'), ['knowledge', 'computer']);
  assert.equal(fleetSubmits.length, 0);
});

test('a fake Work CLI starts a worker through the actual CLI, reads its full result, and receives one follow-up', async (t) => {
  const f = await fixture(t, { journal: true });
  const id = await f.addLead({ accountId: 'acc-claude-local' });
  const other = await f.addLead();
  const replyId = await f.chat(id, 'Fixture owner asks the lead');
  const parent = await f.attemptFor('Fixture owner asks the lead');
  const token = parent.env.TEHARNESS_RUN_TOKEN;
  assert.equal(RUN_TOKEN_PATTERN.test(token), true);
  assert.equal(parent.env.TEHARNESS_LEAD_ID, id);
  assert.match(parent.prompt, /teharness worker start --task/);
  assert.match(parent.prompt, /teharness worker result <id>/);
  assert.equal(parent.prompt.includes(token), false);

  assert.equal((await f.command(other, '', undefined, token)).status, 403);
  assert.equal((await f.command(id)).status, 403);
  assert.equal((await f.command(id, '', undefined, token, { origin: parent.env.TEHARNESS_HUB_URL })).status, 403);
  assert.equal((await f.request('/api/state', undefined, { [RUN_TOKEN_HEADER]: token })).status, 403);
  assert.equal((await f.request('/api/settings', { fleetMode: 'off' }, { authorization: `Bearer ${token}` })).status, 403);
  assert.equal((await f.request(`/api/leads/${id}/dispatch-worker`, { objective: 'Denied' }, { [RUN_TOKEN_HEADER]: token })).status, 403);
  assert.equal((await f.command(id, '', { task: 'Denied', computerId: 'somewhere' }, token)).status, 404);
  assert.equal((await f.command(id, '', { task: token }, token)).status, 400);

  const delegatedFolder = path.join(f.folder, 'nested folder');
  fs.mkdirSync(delegatedFolder);
  const started = runCli(parent, 'start', '--task', 'Fixture delegated objective',
    '--provider', 'claude', '--model', 'claude-sonnet-5-5', '--effort', 'medium', '--folder', './nested folder', '--wait');
  void started.catch(() => {});
  const worker = await f.attemptFor('Fixture delegated objective');
  assert.equal(DELEGATION_ENV.some((key) => key in worker.env), false);
  assert.equal(worker.env.CLAUDE_CONFIG_DIR, f.accountHome);
  assert.equal(worker.cwd, delegatedFolder);

  const listed = JSON.parse((await runCli(parent, 'status')).stdout).workers;
  assert.equal(listed.length, 1);
  const [row] = listed;
  {
    const current = (await f.getLead(id)).workers.find(w => w.id === row.id);
    assert.equal(current.status, 'running');
    const start = Date.parse(current.runStartedAt);
    assert.ok(start > 0 && start <= Date.now(), 'current worker exposes its start to the GUI');
  }
  assert.equal(row.parentLeadId, id);
  assert.equal(row.parentReplyId, replyId);
  assert.equal(row.dispatchSource, 'lead');
  assert.equal(row.status, 'running');
  assert.equal(row.effort, 'medium');
  assert.equal((await f.command(id, `/${row.id}/result`, undefined, token)).status, 409);
  assert.equal((await f.command(other, `/${row.id}/result`, undefined, token)).status, 403);

  if (process.platform === 'linux') {
    const journal = path.join(f.stateDir, 'running-clis');
    const records = fs.readdirSync(journal).map((name) => fs.readFileSync(path.join(journal, name), 'utf8'));
    assert.equal(records.length, 2);
    assert.ok(records.some((record) => JSON.parse(record).runId === row.id));
    assert.ok(records.every((record) => !record.includes(token)));
  }


  const queued = await f.request(`/api/leads/${id}/message`, { text: `Fixture queued work ${token}` });
  assert.equal(queued.status, 202);
  const output = `Checked fixture output ${'x'.repeat(1800)} END OF FULL RESULT`;
  worker.finish(output);
  const [accepted, terminal] = (await started).stdout.trim().split('\n').map(JSON.parse);
  assert.equal(accepted.worker.id, row.id);
  assert.equal(terminal.worker.output, output);
  assert.deepEqual(JSON.parse((await runCli(parent, 'result', row.id)).stdout), terminal);
  assert.equal(JSON.parse((await runCli(parent, 'status', row.id)).stdout).worker.status, 'done');
  assert.equal((await f.getLead(id)).pendingWorkerResults.length, 1);
  assert.equal(results(await f.getLead(id)).length, 0);
  assert.equal(f.attempts.length, 2);
  const saved = await until(() => {
    const disk = JSON.parse(fs.readFileSync(path.join(f.stateDir, 'harness-state.json'), 'utf8'));
    const stateLead = disk.leads.find((row) => row.id === id);
    return stateLead.queue.length === 2 && stateLead;
  });
  assert.equal(saved.pendingWorkerResults, undefined);
  assert.deepEqual(saved.queue.map(({ id }) => id), [queued.data.queueId, `worker_result_${row.id}`]);
  assert.equal(JSON.stringify(saved.queue).includes(token), false);

  parent.delta(`Fixture echoed concatenated capability: abc${token.slice(0, 20)}`);
  parent.delta(`${token.slice(20)}xyz`);
  const live = await f.getLead(id);
  assert.equal(live.messages.find((m) => m.id === replyId).text.includes(token), false);
  parent.finish(`Fixture echoed concatenated capability: abc${token}xyz`);
  const queuedAttempt = await f.attemptFor('Fixture queued work');
  assert.equal(queuedAttempt.prompt.includes(token), false);
  assert.equal(results(await f.getLead(id)).length, 0);
  queuedAttempt.finish('Queued work done');
  const followup = await f.attemptFor(`(${row.id}) finished`);
  const lead = await f.getLead(id);
  assert.equal(results(lead).length, 1);
  assert.equal(results(lead)[0].id, `worker_result_${row.id}`);
  assert.equal(results(lead)[0].role, 'system');
  assert.equal(results(lead)[0].workerResult.workerId, row.id);
  assert.equal(lead.messages.find((msg) => msg.text === 'Fixture owner asks the lead').role, 'user');
  assert.match(followup.prompt, /Checked fixture output.*…/);
  assert.match(followup.prompt, new RegExp(`teharness worker result ${row.id}`));
  assert.doesNotMatch(followup.prompt, /END OF FULL RESULT/);
  // A lead keeps one token, so a tool server it started earlier is never left with a dead one. What ends with the
  // turn is the right to use it: refused as soon as no turn of this lead is running.
  assert.equal(followup.env.TEHARNESS_RUN_TOKEN, token);
  assert.equal((await f.request(`/api/leads/${id}/workers/${row.id}/result`)).data.worker.output, output);
  followup.finish();
  await until(async () => (await f.getLead(id)).status === 'ready');
  assert.equal((await f.command(id, '', undefined, token)).status, 403);
  await f.close();
  for (const file of [path.join(f.stateDir, 'harness-state.json'), path.join(f.stateDir, 'events.jsonl'),
    path.join(f.stateDir, 'worker-results', id, `${row.id}.json`)]) {
    assert.equal(fs.readFileSync(file, 'utf8').includes(token), false, path.basename(file));
  }
});

// Owner, 2026-12-05: delegated workers have no count limit per lead or per turn in any Fleet mode.
// The old defaults were 3 concurrent workers per lead and 6 workers per turn; each case below starts
// ten workers at once in one turn, which both old limits refused.
const UNCAPPED_WORKERS = 10;
const REMOVED_LIMIT_KEYS = ['maxWorkersPerLead', 'maxWorkersPerTurn'];

for (const fleetMode of ['normal', 'max']) {
  test(`a ${fleetMode === 'max' ? 'Max-Ship' : 'Standard'} lead turn runs ${UNCAPPED_WORKERS} workers at once, and saved or sent per-lead/per-turn limits are dropped`, async (t) => {
    const f = await fixture(t);
    const fresh = (await f.request('/api/settings')).data.settings;
    for (const key of REMOVED_LIMIT_KEYS) assert.equal(Object.hasOwn(fresh, key), false, key);

    // Older clients still send the removed keys, even with values the old validation refused:
    // the request succeeds, the rest of it applies, and no limit is stored.
    const legacy = await f.request('/api/settings', {
      fleetMode, maxConcurrentClis: 64, maxWorkersPerLead: 1, maxWorkersPerTurn: -1,
    });
    assert.equal(legacy.status, 200, JSON.stringify(legacy.data));
    // Validation of the settings that still exist stays atomic.
    assert.equal((await f.request('/api/settings', { fleetMode: 'off', maxConcurrentClis: 0 })).status, 400);
    const applied = (await f.request('/api/settings')).data.settings;
    assert.equal(applied.fleetMode, fleetMode);
    assert.equal(applied.maxConcurrentClis, 64);
    for (const key of REMOVED_LIMIT_KEYS) assert.equal(Object.hasOwn(applied, key), false, key);

    // A hub saved before the removal still carries the keys: it loads and drops them.
    await f.close();
    const stateFile = path.join(f.stateDir, 'harness-state.json');
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    fs.writeFileSync(stateFile, JSON.stringify({ ...saved, maxWorkersPerLead: 1, maxWorkersPerTurn: 1 }));
    await f.start();
    const reloaded = (await f.request('/api/settings')).data.settings;
    assert.equal(reloaded.fleetMode, fleetMode);
    const snapshot = (await f.request('/api/state')).data;
    for (const key of REMOVED_LIMIT_KEYS) {
      assert.equal(Object.hasOwn(reloaded, key), false, key);
      assert.equal(Object.hasOwn(snapshot, key), false, key);
    }

    const id = await f.addLead();
    const replyId = await f.chat(id, `Keep the ${fleetMode} parent lead busy`);
    const parent = await f.attemptFor(`Keep the ${fleetMode} parent lead busy`);
    const label = `Uncapped ${fleetMode} fixture`;
    const startWorker = (number) => f.command(id, '', { task: `${label} ${number}` }, parent.env.TEHARNESS_RUN_TOKEN);
    const admitted = await Promise.all(Array.from({ length: UNCAPPED_WORKERS }, (_, index) => startWorker(index + 1)));
    assert.deepEqual(admitted.map((r) => r.status), Array(UNCAPPED_WORKERS).fill(201),
      JSON.stringify(admitted.find((r) => r.status !== 201)?.data));
    for (const row of admitted) {
      assert.equal(row.data.worker.folder, f.folder);
      assert.equal(row.data.worker.provider, 'claude');
    }
    await until(() => f.attempts.filter((a) => a.prompt?.includes(label)).length === UNCAPPED_WORKERS);
    const busy = await f.getLead(id);
    // Delegated rows only (the lead's own frontier row is listed beside them).
    const delegatedRunning = busy.workers.filter((w) => w.dispatchSource === 'lead' && w.status === 'running');
    assert.equal(delegatedRunning.length, UNCAPPED_WORKERS,
      JSON.stringify(busy.workers.map((w) => [w.id, w.status, w.dispatchSource, w.placement])));
    assert.equal(busy.messages.find((m) => m.id === replyId).delegatedWorkersStarted, UNCAPPED_WORKERS);

    for (const attempt of f.attempts.filter((a) => a.prompt?.includes(label))) attempt.finish();
    await until(async () => (await f.getLead(id)).pendingWorkerResults?.length === UNCAPPED_WORKERS);
    // The same turn keeps admitting work after that.
    const late = await startWorker(UNCAPPED_WORKERS + 1);
    assert.equal(late.status, 201, JSON.stringify(late.data));
    (await f.attemptFor(`${label} ${UNCAPPED_WORKERS + 1}`)).finish();
    await until(async () => (await f.getLead(id)).pendingWorkerResults?.length === UNCAPPED_WORKERS + 1);
    const lead = await f.getLead(id);
    assert.equal(lead.messages.find((m) => m.id === replyId).delegatedWorkersStarted, UNCAPPED_WORKERS + 1);
    assert.equal(results(lead).length, 0);

    await f.close();
    const rewritten = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    for (const key of REMOVED_LIMIT_KEYS) assert.equal(Object.hasOwn(rewritten, key), false, key);
  });
}

test('Fleet Off still admits no delegated worker and Native still admits one', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request('/api/settings', { fleetMode: 'native', maxConcurrentClis: 64 })).status, 200);
  const id = await f.addLead();
  await f.chat(id, 'Keep the Native parent lead busy');
  const parent = await f.attemptFor('Keep the Native parent lead busy');
  const startWorker = (task) => f.command(id, '', { task }, parent.env.TEHARNESS_RUN_TOKEN);
  const first = await startWorker('Native fixture one');
  assert.equal(first.status, 201, JSON.stringify(first.data));
  const firstAttempt = await f.attemptFor('Native fixture one');
  const second = await startWorker('Native fixture two');
  assert.deepEqual([second.status, second.data.error], [429, 'parallelism_limit']);
  firstAttempt.finish();
  await until(async () => (await f.getLead(id)).pendingWorkerResults?.length === 1);

  assert.equal((await f.request('/api/settings', { fleetMode: 'off' })).status, 200);
  const refused = await startWorker('Fleet Off fixture');
  assert.deepEqual([refused.status, refused.data.error], [429, 'parallelism_limit']);
  assert.equal(f.attempts.some((a) => a.prompt?.includes('Fleet Off fixture')), false);
  assert.equal(f.attempts.some((a) => a.prompt?.includes('Native fixture two')), false);
});

test('failed, stopped and successful results survive restart, including an archive saved before state', async (t) => {
  const f = await fixture(t);
  const id = await f.addLead();
  await f.chat(id, 'Persist the busy parent');
  const parent = await f.attemptFor('Persist the busy parent');
  const outputIds = {};
  for (const status of ['failed', 'stopped', 'done']) {
    const response = await f.command(id, '', { task: `Restart objective ${status}` }, parent.env.TEHARNESS_RUN_TOKEN);
    assert.equal(response.status, 201);
    const worker = await f.attemptFor(`Restart objective ${status}`);
    const workerId = response.data.worker.id;
    outputIds[status] = workerId;
    if (status === 'stopped') {
      assert.equal((await f.request(`/api/leads/${id}/workers/${workerId}/stop`, {})).data.stopped, true);
    } else {
      worker.finish(`Fixture terminal ${status}`, status === 'failed');
    }
    await until(async () => (await f.getLead(id)).pendingWorkerResults?.some((entry) => entry.workerId === workerId));
  }
  assert.equal(results(await f.getLead(id)).length, 0);
  await f.close();
  const stateFile = path.join(f.stateDir, 'harness-state.json');
  const disk = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const lead = disk.leads.find((row) => row.id === id);
  // Simulate crash where `done` archive was saved before harness-state.json recorded it in the coalesced batch.
  lead.queue = lead.queue.flatMap((entry) => {
    if (entry.opts?.workerResult?.workerId === outputIds.done && (!entry.opts?.workerResults || entry.opts.workerResults.length <= 1)) return [];
    if (Array.isArray(entry.opts?.workerResults) && entry.opts.workerResults.some((w) => w?.workerId === outputIds.done)) {
      const kept = entry.opts.workerResults.filter((w) => w?.workerId !== outputIds.done);
      if (!kept.length) return [];
      return [{
        ...entry,
        opts: {
          ...entry.opts,
          workerResult: kept[0],
          workerResults: kept,
          workerResultIds: kept.map((w) => w.workerId),
        },
      }];
    }
    return [entry];
  });
  lead.workers.find((row) => row.id === outputIds.done).status = 'running';
  fs.writeFileSync(stateFile, JSON.stringify(disk));

  await f.start();
  const retriedParent = await until(() => f.attempts.find((attempt) => attempt !== parent && attempt.prompt?.includes('Persist the busy parent')));
  assert.equal(results(await f.getLead(id)).length, 0);
  retriedParent.finish('Retried parent done');
  // SAB-FLT-01: All 3 terminal results (failed, stopped, + archive-recovered done) coalesce into ONE batch wake turn.
  const batchTurn = await f.attemptFor(`(${outputIds.done}) finished`);
  for (const [status, workerId] of Object.entries(outputIds)) {
    assert.match(batchTurn.prompt, new RegExp(`\\(${workerId}\\) ${status === 'done' ? 'finished' : status}`));
    assert.equal((await f.request(`/api/leads/${id}/workers/${workerId}/result`)).data.worker.status, status);
  }
  const delivered = results(await f.getLead(id));
  assert.equal(delivered.length, 1);
  for (const workerId of Object.values(outputIds)) {
    assert.ok(delivered[0].workerResultIds?.includes(workerId), `coalesced batch message must track ${workerId}`);
  }
  batchTurn.finish();
  await until(async () => (await f.getLead(id)).status === 'ready');
  const before = f.attempts.length;
  await f.close();
  await f.start();
  const restored = await f.getLead(id);
  assert.equal(results(restored).length, 1);
  assert.equal(restored.pendingWorkerResults.length, 0);
  assert.equal(f.attempts.length, before);
});

test('subscription waits have no per-turn limit and every parked worker resumes together', async (t) => {
  const f = await fixture(t);
  // The removed limits are ignored: they used to refuse the third start and hold the second until the first ended.
  assert.equal((await f.request('/api/settings', { fleetMode: 'normal', maxWorkersPerLead: 1, maxWorkersPerTurn: 2 })).status, 200);
  const id = await f.addLead();
  const replyId = await f.chat(id, 'Hold the lead through quota recovery');
  const parent = await f.attemptFor('Hold the lead through quota recovery');
  assert.equal((await f.request('/api/telogins', {
    action: 'update', id: 'acc-claude-local', catalog: { status: 'limited', resetAt: new Date(Date.now() + 3600_000).toISOString() },
  })).status, 200);
  const start = (task) => f.command(id, '', { task }, parent.env.TEHARNESS_RUN_TOKEN);
  const names = ['Parked fixture first', 'Parked fixture second', 'Parked fixture third'];
  const parked = [];
  for (const name of names) parked.push(await start(name));
  for (const response of parked) {
    assert.equal(response.status, 202, JSON.stringify(response.data));
    assert.equal(response.data.worker.status, 'waiting-for-reset');
  }
  assert.equal(f.attempts.length, 1);
  assert.equal(results(await f.getLead(id)).length, 0);
  const secondHome = path.join(f.folder, 'second-fixture-account');
  fs.mkdirSync(secondHome);
  assert.equal((await f.request('/api/telogins', {
    action: 'add', id: 'fixture-second', label: 'Fixture second', provider: 'claude', profileDir: secondHome,
  })).status, 200);
  // All three resume while none has finished.
  const resumed = [];
  for (const name of names) resumed.push(await f.attemptFor(name));
  for (const attempt of resumed) assert.equal(attempt.env.CLAUDE_CONFIG_DIR, secondHome);
  for (const response of parked) {
    const row = await f.command(id, `/${response.data.worker.id}`, undefined, parent.env.TEHARNESS_RUN_TOKEN);
    assert.equal(row.data.worker.status, 'running');
  }
  resumed.forEach((attempt, index) => attempt.finish(`Recovered worker ${index + 1}`));
  const lead = await until(async () => {
    const current = await f.getLead(id);
    return current.pendingWorkerResults?.length === names.length && current;
  });
  assert.equal(lead.messages.find((message) => message.id === replyId).delegatedWorkersStarted, names.length);
});

test('Read leads get no delegation capability and local vendor launch specs do not inherit a parent token', async (t) => {
  const f = await fixture(t);
  const id = await f.addLead({ mode: 'READ' });
  await f.chat(id, 'Inspect the Read fixture', { mode: 'READ' });
  const parent = await f.attemptFor('Inspect the Read fixture');
  assert.equal(DELEGATION_ENV.some((key) => key in parent.env), false);
  assert.doesNotMatch(parent.prompt, /teharness worker/);
  parent.finish();
  const injected = Object.fromEntries(DELEGATION_ENV.map((key) => [key, `fixture-${key}`]));
  for (const provider of ['codex', 'claude', 'grok', 'antigravity']) {
    const local = buildDriverLaunchSpec(provider, { cwd: f.folder, delegationEnv: injected });
    assert.equal(DELEGATION_ENV.every((key) => local.env[key] === injected[key]), true, provider);
    const ordinary = buildDriverLaunchSpec(provider, { cwd: f.folder, env: injected });
    assert.equal(DELEGATION_ENV.some((key) => key in ordinary.env), false, provider);
    const remote = buildDriverLaunchSpec(provider, {
      cwd: '/fixture', env: injected, delegationEnv: injected, remote: { sshTarget: 'fixture-host' },
    });
    for (const key of DELEGATION_ENV) {
      assert.equal(key in remote.env, false, provider);
      assert.equal(remote.remote.remoteCommand.includes(injected[key]), false, provider);
      assert.ok(remote.remote.remoteCommand.includes(`-u ${key}`), provider);
    }
  }
});

test('a local custom CLI inherits the same command and can delegate to a registered subscription', async (t) => {
  const f = await fixture(t);
  const script = path.join(f.folder, 'custom-fixture.mjs');
  fs.writeFileSync(script, `
    import { execFile, spawn } from 'node:child_process';
    const prompt = process.argv[2];
    if (!prompt.includes('teharness worker start')) process.exit(3);
    if (prompt.includes('<worker-result>')) {
      console.log('Custom CLI acknowledged the worker result.');
    } else {
      execFile(process.execPath, [${JSON.stringify(cli)}, 'worker', 'start', '--task', 'Custom fixture worker'],
        (error, stdout) => error ? process.exit(4) : process.stdout.write(stdout));
    }
  `);
  const configured = await f.request('/api/telogins', {
    action: 'add_custom_provider', id: 'custom-fixture', kind: 'custom-cli', label: 'Fixture custom CLI',
    command: process.execPath, argsTemplate: [script, '{prompt}'], model: 'fixture-model',
  });
  assert.equal(configured.status, 200, JSON.stringify(configured.data));
  const id = await f.addLead({ provider: 'custom', customProviderId: 'custom-fixture' });
  await f.chat(id, 'Custom fixture parent');
  const worker = await f.attemptFor('Custom fixture worker');
  worker.finish('Custom fixture output');
  const lead = await until(async () => {
    const current = await f.getLead(id);
    return current.messages.some((m) => m.text.includes('Custom CLI acknowledged the worker result.')) && current;
  });
  assert.equal(results(lead).length, 1);
  assert.equal(results(lead)[0].workerResult.summary, 'Custom fixture output');
});

for (const retry of [true, false]) {
  test(`delegated worker restart ${retry ? 'retries' : 'reports interruption'} once under its original ID`, async (t) => {
    const f = await fixture(t);
    const id = await f.addLead();
    const parentReplyId = await f.chat(id, 'Start one restartable delegated worker');
    const parent = await f.attemptFor('Start one restartable delegated worker');
    const task = 'Finish the delegated restart fixture';
    const accepted = await f.command(id, '', { task }, parent.env.TEHARNESS_RUN_TOKEN);
    assert.equal(accepted.status, 201);
    const { id: workerId } = accepted.data.worker;
    const original = await f.attemptFor(task);
    if (!retry) assert.equal((await f.request('/api/settings', { resumeOnRestart: false })).status, 200);
    original.delta('Partial worker evidence before shutdown');
    parent.finish('Parent acceptance complete');
    await until(async () => (await f.getLead(id)).status === 'ready');
    await f.close();
    const pathToState = path.join(f.stateDir, 'harness-state.json');
    const saved = JSON.parse(fs.readFileSync(pathToState, 'utf8')).leads.find((row) => row.id === id);
    assert.equal(saved.workers.find((worker) => worker.id === workerId).restartDispatch.pending, retry);
    assert.equal(JSON.stringify(saved).includes(parent.env.TEHARNESS_RUN_TOKEN), false);
    await f.start();

    if (retry) {
      const resumed = await until(() => f.attempts.find((a) => a !== original && a.prompt?.includes(task)));
      assert.match(resumed.prompt, /Check the current state of the folder first/);
      assert.equal(resumed.args[resumed.args.indexOf('--resume') + 1], 'fixture-thread-2');
      assert.equal(results(await f.getLead(id)).length, 0);
      resumed.finish('Checked delegated result after restart');
    }
    const notification = await f.attemptFor(`(${workerId}) ${retry ? 'finished' : 'failed'}`);
    const archived = await f.request(`/api/leads/${id}/workers/${workerId}/result`);
    assert.equal(archived.status, 200, JSON.stringify(archived.data));
    assert.equal(archived.data.worker.dispatchSource, 'lead');
    assert.equal(archived.data.worker.parentReplyId, parentReplyId);
    assert.equal(archived.data.worker.status, retry ? 'done' : 'failed');
    assert.match(notification.prompt, retry ? /Checked delegated result after restart/ : /The hub restarted/);
    notification.finish();
    await until(async () => (await f.getLead(id)).status === 'ready');
    await f.close();

    const events = fs.readFileSync(path.join(f.stateDir, 'events.jsonl'), 'utf8');
    assert.equal(events.includes(parent.env.TEHARNESS_RUN_TOKEN), false);
    const restarts = events.trim().split('\n').map(JSON.parse).filter((row) =>
      row.type === 'worker_lost_on_restart' && row.workerId === workerId);
    assert.equal(restarts.length, 1);
    assert.equal(restarts[0].willResume, retry);
    const before = f.attempts.length;
    await f.start();
    const restored = await f.getLead(id);
    assert.deepEqual(results(restored).map((message) => message.id), [`worker_result_${workerId}`]);
    assert.equal(restored.workers.filter((worker) => worker.id === workerId).length, 1);
    assert.equal(restored.queue.count, 0);
    assert.equal(f.attempts.length, before);
  });
}

test('a running delegated worker switches subscriptions with one result under the original ID', async (t) => {
  const f = await fixture(t);
  const id = await f.addLead();
  await f.chat(id, 'Delegate independently of the parent subscription');
  const parent = await f.attemptFor('Delegate independently of the parent subscription');
  const task = 'Inspect the delegated failover fixture';
  const start = await f.command(id, '', { task }, parent.env.TEHARNESS_RUN_TOKEN);
  assert.equal(start.status, 201);
  const workerId = start.data.worker.id;
  const first = await f.attemptFor(task);
  assert.equal(first.env.CLAUDE_CONFIG_DIR, f.accountHome);

  const secondHome = path.join(f.folder, 'fixture-backup-account');
  fs.mkdirSync(secondHome);
  const account = await f.request('/api/telogins', {
    action: 'add', provider: 'claude', id: 'fixture-backup', label: 'Fixture backup', profileDir: secondHome,
  });
  assert.equal(account.status, 200);
  first.delta('Retained inspection evidence');
  first.finish("You've hit your 5-hour limit · resets in 1h", true);
  const alternate = await until(() => f.attempts.find((a) => a !== first && a.prompt?.includes(task)));
  assert.equal(alternate.env.CLAUDE_CONFIG_DIR, secondHome);
  assert.match(alternate.prompt, /Retained inspection evidence/);
  alternate.finish('Checked output on backup subscription');
  const pending = await until(async () => {
    const lead = await f.getLead(id);
    return lead.pendingWorkerResults.length === 1 && lead;
  });
  assert.equal(pending.pendingWorkerResults[0].workerId, workerId);
  assert.equal(pending.workers.find((worker) => worker.id === workerId).failover.toAccountLabel, 'Fixture backup');
  assert.equal(results(pending).length, 0);
  parent.finish('Parent ready');
  const notice = await f.attemptFor(`(${workerId}) finished`);
  notice.finish();
  const done = await until(async () => {
    const lead = await f.getLead(id);
    return lead.status === 'ready' && lead;
  });
  assert.deepEqual(results(done).map((message) => message.id), [`worker_result_${workerId}`]);
});

test('Fleet Native, Off, and Auto/Max deliver distinct prompts and subagent/hook boundaries', async (t) => {
  const f = await fixture(t);
  await f.request('/api/settings', { fleetMode: 'native' });
  const id = await f.addLead();
  await f.chat(id, 'Native fixture asks the lead');
  const parent = await f.attemptFor('Native fixture asks the lead');
  assert.match(parent.prompt, /Fleet is Native: run parallel work with your Agent tool \(Claude Code subagents/);
  assert.match(parent.prompt, /another vendor or another computer, one worker at a time\. To start one, run `teharness worker start --task/);
  assert.match(parent.prompt, /teharness worker result <id>/);
  assert.doesNotMatch(parent.prompt, /To delegate distinct Work tasks/);
  parent.finish();

  await f.request('/api/settings', { fleetMode: 'off' });
  const offId = await f.addLead();
  await f.chat(offId, 'Off fixture asks the lead');
  const offAttempt = await f.attemptFor('Off fixture asks the lead');
  assert.match(offAttempt.prompt, /Fleet is Off: NO subagents, NO TEHarness workers, and NO Fleet contracts/);
  assert.doesNotMatch(offAttempt.prompt, /teharness worker start/);
  offAttempt.finish();

  await f.request('/api/settings', { fleetMode: 'max' });
  const other = await f.addLead();
  await f.chat(other, 'Max fixture asks the lead');
  const max = await f.attemptFor('Max fixture asks the lead');
  assert.match(max.prompt, /Fleet is Max-Ship \(frenzy mode · f\(x\)-managed from live hardware headroom, f\(x\) signal: widthMode=ultrafast\)/);
  assert.match(max.prompt, /To delegate distinct Work tasks, run `teharness worker start --task/);
  assert.doesNotMatch(max.prompt, /Fleet is Native/);
  max.finish();
});
