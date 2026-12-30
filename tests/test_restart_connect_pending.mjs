// A hub restart while a lead on a Connect-paired computer is mid-turn queues "continue once". At startup the
// hub has not read its Connect inventory yet, so that computer is not known. Not known is not a removed
// permission: the continuation must wait with a visible line and run once when the computer is known and
// still permitted. A real removal is still skipped with the existing wording, and a computer that never
// comes back keeps the request waiting without a busy loop. Local and SSH store computers are unchanged.
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { healthyResources } from './fixture-resources.mjs';
import { lifoCleanup, afterLifo, rmDirResilient } from './helpers/cleanup.mjs';

const PAIR = 'pair-44444444444444444444444444444444';
const NAME = 'WORKSTATION-LIN';
const FOLDER = '/srv/dev/Work';
const PROMPT = 'Refactor the fixture parser and report back';
const REMOVED = 'Workspace permission for this computer was removed.';
const WAITING = `Waiting for ${NAME} to reconnect.`;

async function fakeBroker() {
  const tokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-restart-pair-broker-'));
  const tokenFile = path.join(tokenDir, 'bridge.token');
  const token = 'restart-pair-broker-token-0123456789';
  fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  const device = {
    pairId: PAIR, name: NAME, state: 'connected', allowWorkers: true, workAllowed: true,
    folder: FOLDER, platform: 'linux', arch: 'x64',
    cliCapabilities: { claude: true, codex: true, grok: true, gemini: true },
    resources: { cpuCount: 8, cpuBusyPercent: 5, totalMemBytes: 32e9, availMemBytes: 24e9, freeDiskBytes: 150e9 },
  };
  const submits = [];
  const contracts = new Map();
  const held = new Set();
  const streams = new Set();
  let statusGate = null;
  let holdSubmits = false;
  let statusCalls = 0;
  let seq = 0;
  const send = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      if ((req.headers.authorization || '') !== `Bearer ${token}`) return send(res, 401, { error: 'unauthorized' });
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      const { op, pairId, params = {} } = body;
      if (req.url === '/v1/device/events') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write('\n');
        streams.add(res);
        return;
      }
      if (req.url !== '/v1/device/call') return send(res, 404, { error: 'unsupported' });
      if (op === 'mcp.frame' || op === 'mcp.close') return send(res, 200, { ok: true, value: {} });
      if (op === 'status') {
        statusCalls += 1;
        if (statusGate) {
          held.add(res);
          await statusGate.promise;
          held.delete(res);
        }
        return send(res, 200, { ok: true, value: { computers: [{ ...device }] } });
      }
      if (op === 'probe') {
        if (pairId !== PAIR) return send(res, 404, { ok: false, error: 'device_not_found' });
        return send(res, 200, { ok: true, value: { ...device, available: device.state === 'connected' } });
      }
      if (op === 'work' && params.method === 'submit') {
        const contract = params.args?.contract || {};
        submits.push({ pairId, objective: String(contract.objective || ''), provider: contract.provider });
        const contractId = `fc_restart_pair_${++seq}`;
        contracts.set(contractId, {
          contractId, revision: 1, status: holdSubmits ? 'in_progress' : 'completed', failure: null,
          reportedOutcome: { items: holdSubmits ? [] : [{ text: `PAIR_OK submit=${seq}` }] },
          checkedOutcome: { status: holdSubmits ? 'unknown' : 'verified' },
        });
        return send(res, 200, { ok: true, value: { disposition: 'submitted', contract: { contractId, status: 'in_progress', revision: 1 } } });
      }
      if (op === 'work' && params.method === 'inspect') {
        const rec = contracts.get(params.args?.contractId);
        if (!rec) return send(res, 404, { ok: false, error: 'FLEET_V5_CONTRACT_NOT_FOUND' });
        rec.revision += 1;
        return send(res, 200, { ok: true, value: rec });
      }
      if (op === 'work' && params.method === 'cancel') {
        const rec = contracts.get(params.args?.contractId);
        if (rec) rec.status = 'cancelled';
        return send(res, 200, { ok: true, value: { contractId: params.args?.contractId, status: 'cancelled' } });
      }
      return send(res, 404, { error: 'unsupported' });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    config: { brokerUrl: `http://127.0.0.1:${server.address().port}`, tokenFile, localName: 'LOCAL-LAPTOP' },
    submits,
    get statusCalls() { return statusCalls; },
    holdSubmits(value) { holdSubmits = value; },
    holdStatus() {
      let release;
      const promise = new Promise((resolve) => { release = resolve; });
      statusGate = { promise, release };
    },
    releaseStatus() { const gate = statusGate; statusGate = null; gate?.release(); },
    setState(state) { device.state = state; },
    // Simulates the remote CLI finishing (or the contract being stopped on the computer) while the hub is away.
    finishContract(contractId, status = 'completed') {
      const rec = contracts.get(contractId);
      if (!rec) throw new Error(`no fixture contract ${contractId}`);
      rec.status = status;
      rec.reportedOutcome = { items: status === 'completed' ? [{ text: `PAIR_OK ${contractId}` }] : [] };
      rec.checkedOutcome = { status: status === 'completed' ? 'verified' : 'unknown' };
    },
    async close() {
      this.releaseStatus();
      for (const r of streams) { try { r.end(); } catch {} }
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      rmDirResilient(tokenDir);
    },
  };
}


// Shared per-test LIFO cleanup stack: hubs close before their broker and state folder go away.
const cleanups = lifoCleanup;

function hubOptions(stateDir, broker, extra = {}) {
  return {
    port: 0, host: '127.0.0.1', stateDir, localLlmUrl: 'http://127.0.0.1:1',
    execMode: 'live-cli', enableFleetHub: false, disableExternalPasskeyRelay: true,
    connectConfig: broker.config, ...extra,
  };
}

async function api(url, endpoint, body, method = body === undefined ? 'GET' : 'POST') {
  const res = await fetch(url + endpoint, {
    method, headers: { 'content-type': 'application/json', origin: url },
    signal: AbortSignal.timeout(15_000),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, json: await res.json() };
}

async function until(probe, what, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await probe();
    if (found) return found;
    await sleep(40);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

const leadOf = async (url, id) => (await api(url, `/api/leads/${id}`)).json.lead;
const stateFile = (dir) => path.join(dir, 'harness-state.json');
const readSaved = (dir) => JSON.parse(fs.readFileSync(stateFile(dir), 'utf8'));
const head = (lead) => lead?.queue?.previews?.[0] || null; // client view of the queue: { count, previews }
const queued = (lead) => lead?.queue?.count || 0;
const removedNotice = (lead) => (lead?.messages || []).some((m) => typeof m.text === 'string' && m.text.includes(REMOVED));
const reconnectLine = (lead) => (lead?.messages || []).some((m) => typeof m.text === 'string' && m.text.includes('to reconnect.'));

// First hub: a lead on the paired computer is mid-turn when the hub shuts down, so restart recovery
// detaches the live remote Connect contract cleanly and queues its request as "continue once" (attempt 0,
// preserving retry budget across planned hub hot-swaps) at the head of the queue.
async function interruptedPairLead(t) {
  const defer = cleanups(t);
  const broker = await fakeBroker();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-restart-pair-state-'));
  defer(async () => {
    await broker.close();
    rmDirResilient(dir);
  });
  const first = createHarnessServer(hubOptions(dir, broker));
  let leadId;
  try {
    const { url } = await first.listen();
    assert.equal((await api(url, '/api/settings', { fleetMode: 'off' })).status, 200);
    const ws = await api(url, '/api/workspaces', {
      action: 'upsert', id: 'ws-pair', name: 'Pair Workstation', computerId: PAIR,
      computers: [{ computerId: PAIR, allowWorkers: true }], isolationMode: 'standard', knowledgeMode: 'host',
      isolatedVault: false,
    });
    assert.equal(ws.status, 200, JSON.stringify(ws.json).slice(0, 300));
    const created = await api(url, '/api/leads', { name: 'Pair lead', workspaceId: 'ws-pair', computerId: PAIR, provider: 'claude' });
    assert.equal(created.status, 201, JSON.stringify(created.json).slice(0, 300));
    leadId = created.json.lead.id;
    assert.equal(created.json.lead.computerId, PAIR);
    broker.holdSubmits(true);
    const sent = await api(url, `/api/leads/${leadId}/message`, { text: PROMPT });
    assert.equal(sent.status, 200, JSON.stringify(sent.json).slice(0, 300));
    await until(() => broker.submits.length === 1, 'the first remote submit');
  } finally {
    await first.close();
  }
  broker.holdSubmits(false);
  const saved = readSaved(dir).leads.find((l) => l.id === leadId);
  assert.equal(saved.computerId, PAIR);
  assert.equal(saved.computerName, NAME);
  assert.equal(saved.queue?.length, 1, 'restart recovery queued the interrupted request');
  assert.equal(saved.queue[0].text, PROMPT);
  assert.equal(saved.queue[0].attempt, 0);
  assert.equal(removedNotice(saved), false);
  return { broker, dir, leadId, defer };
}

test('a paired computer not known at startup keeps "continue once" waiting, then continues once when it is reconciled', { timeout: 120_000 }, async (t) => {
  const { broker, dir, leadId, defer } = await interruptedPairLead(t);
  broker.holdStatus(); // The Connect inventory has not answered yet when the restarted hub starts draining.
  const hub = createHarnessServer(hubOptions(dir, broker, { resourceCheckIntervalMs: 50 }));
  defer(() => hub.close());
  const { url } = await hub.listen();
  const waiting = await until(async () => {
    const lead = await leadOf(url, leadId);
    if (removedNotice(lead)) return { dropped: lead };
    return head(lead)?.statusLine === WAITING ? { lead } : null;
  }, 'the waiting line or the drop');
  assert.equal(waiting.dropped, undefined, 'the saved request was dropped as if permission had been removed');
  assert.equal(queued(waiting.lead), 1);
  assert.equal(head(waiting.lead).preview, PROMPT);
  assert.equal(broker.submits.length, 1, 'nothing ran while the computer was not known');
  const state = (await api(url, '/api/state')).json;
  assert.ok(state.launchStatus.waits.some((w) => w.leadId === leadId && w.reason === WAITING), 'the wait is shown to the user');

  broker.releaseStatus(); // The inventory read completes and lists the computer, still permitted.
  // The interrupted turn's contract kept running on the computer through the restart (the hub detaches from it
  // instead of cancelling it), so the continuation follows that same contract instead of submitting a duplicate.
  await until(async () => {
    const lead = await leadOf(url, leadId);
    return (lead.workers || []).some((w) => (w.logs || []).some((line) => line.includes('Reattached to fc_restart_pair_1'))) ? lead : null;
  }, 'the continuation to follow the saved contract');
  assert.equal(broker.submits.length, 1, 'the continuation followed the saved contract instead of submitting again');
  broker.finishContract('fc_restart_pair_1');
  const done = await until(async () => {
    const lead = await leadOf(url, leadId);
    return lead.status === 'ready' && !queued(lead) ? lead : null;
  }, 'the continuation to finish');
  await sleep(400);
  assert.equal(broker.submits.length, 1, 'the continuation ran exactly once, on the same contract');
  assert.ok(done.messages.some((m) => m.role === 'assistant' && String(m.text || '').includes('PAIR_OK fc_restart_pair_1')),
    'the saved contract\'s answer reached the lead');
  assert.equal(removedNotice(done), false);
});

test('a paired computer not known at startup whose saved contract was stopped meanwhile continues once with the original request', { timeout: 120_000 }, async (t) => {
  const { broker, dir, leadId, defer } = await interruptedPairLead(t);
  broker.finishContract('fc_restart_pair_1', 'cancelled'); // Stopped on the computer while the hub was down.
  broker.holdStatus();
  const hub = createHarnessServer(hubOptions(dir, broker, { resourceCheckIntervalMs: 50 }));
  defer(() => hub.close());
  const { url } = await hub.listen();
  const waiting = await until(async () => {
    const lead = await leadOf(url, leadId);
    if (removedNotice(lead)) return { dropped: lead };
    return head(lead)?.statusLine === WAITING ? { lead } : null;
  }, 'the waiting line or the drop');
  assert.equal(waiting.dropped, undefined, 'the saved request was dropped as if permission had been removed');
  assert.equal(broker.submits.length, 1, 'nothing ran while the computer was not known');
  broker.releaseStatus();
  const done = await until(async () => {
    const lead = await leadOf(url, leadId);
    return broker.submits.length >= 2 && lead.status === 'ready' && !queued(lead) ? lead : null;
  }, 'the continuation to run');
  await sleep(400);
  assert.equal(broker.submits.length, 2, 'the continuation ran exactly once');
  assert.equal(broker.submits[1].pairId, PAIR);
  assert.ok(broker.submits[1].objective.includes(PROMPT), 'the continuation carries the original request');
  assert.equal(removedNotice(done), false);
});

test('a paired computer whose workspace permission was really removed is still skipped with the existing wording', { timeout: 120_000 }, async (t) => {
  const { broker, dir, leadId, defer } = await interruptedPairLead(t);
  const saved = readSaved(dir);
  const ws = saved.workspaces.find((w) => w.id === 'ws-pair');
  ws.computers = ws.computers.map((member) => (member.computerId === PAIR ? { ...member, allowWorkers: false } : member));
  if (Array.isArray(ws.allowedWorkerComputers)) ws.allowedWorkerComputers = ws.allowedWorkerComputers.filter((id) => id !== PAIR);
  fs.writeFileSync(stateFile(dir), JSON.stringify(saved));
  fs.rmSync(stateFile(dir) + '.bak', { force: true });
  broker.holdStatus();
  const hub = createHarnessServer(hubOptions(dir, broker, { resourceCheckIntervalMs: 50 }));
  defer(() => hub.close());
  const { url } = await hub.listen();
  const lead = await until(async () => {
    const row = await leadOf(url, leadId);
    return removedNotice(row) ? row : null;
  }, 'the removal notice');
  assert.equal(queued(lead), 0);
  assert.equal(reconnectLine(lead), false);
  broker.releaseStatus();
  await sleep(300);
  assert.equal(broker.submits.length, 1, 'a removed permission never runs the request');
});

test('a paired computer that never comes back keeps the request waiting without a busy loop', { timeout: 120_000 }, async (t) => {
  const { broker, dir, leadId, defer } = await interruptedPairLead(t);
  broker.setState('offline'); // The inventory answers, but the computer stays offline.
  const hub = createHarnessServer(hubOptions(dir, broker, { resourceCheckIntervalMs: 25 }));
  defer(() => hub.close());
  const { url } = await hub.listen();
  await until(async () => {
    const lead = await leadOf(url, leadId);
    if (removedNotice(lead)) throw new Error('the saved request was dropped as if permission had been removed');
    return broker.statusCalls >= 1 && head(lead)?.statusLine === WAITING;
  }, 'the waiting line after the inventory read');
  await sleep(300);
  let saves = 0;
  const saveSync = hub.store.saveSync.bind(hub.store);
  hub.store.saveSync = (...args) => { saves += 1; return saveSync(...args); };
  const statusBefore = broker.statusCalls;
  await sleep(1200); // About 48 resource sweeps, each draining this lead's queue.
  hub.store.saveSync = saveSync;
  assert.ok(saves <= 2, `waiting re-checks must not rewrite state on every sweep (saw ${saves} saves)`);
  assert.ok(broker.statusCalls - statusBefore <= 1, 'waiting adds no inventory polling of its own');
  const lead = await leadOf(url, leadId);
  assert.equal(queued(lead), 1);
  assert.equal(head(lead).statusLine, WAITING);
  assert.equal(removedNotice(lead), false);
  assert.equal(broker.submits.length, 1, 'nothing ran on an offline computer');
  await hub.close();
  const kept = readSaved(dir).leads.find((l) => l.id === leadId);
  assert.equal(kept.queue.length, 1, 'the request is still saved after the hub stops');
  assert.equal(kept.queue[0].text, PROMPT);
  assert.equal(kept.queue[0].statusLine, WAITING);
});

// An inert CLI process: it accepts the prompt and never answers, so nothing external ever runs.
function inertSpawn(spawns) {
  return (command, args) => {
    spawns.push([command, ...(args || [])].join(' ').slice(0, 200));
    const proc = new EventEmitter();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.stdin = new PassThrough();
    proc.exitCode = null;
    proc.pid = undefined;
    proc.kill = () => {
      if (proc.exitCode !== null) return true;
      proc.exitCode = 0;
      setImmediate(() => { proc.emit('exit', 0, null); proc.emit('close', 0, null); });
      return true;
    };
    return proc;
  };
}

const routeOf = (lead) => Object.fromEntries(['provider', 'computerId', 'workspaceId', 'workspace', 'accountId', 'customProviderId']
  .map((field) => [field, lead[field] ?? null]));

function rewriteSaved(dir, edit) {
  const saved = readSaved(dir);
  edit(saved);
  fs.writeFileSync(stateFile(dir), JSON.stringify(saved));
  fs.rmSync(stateFile(dir) + '.bak', { force: true });
}

test('a worker result queued at startup for a lead on a paired computer waits for the computer instead of being dropped', { timeout: 120_000 }, async (t) => {
  const { broker, dir, leadId, defer } = await interruptedPairLead(t);
  rewriteSaved(dir, (saved) => {
    const lead = saved.leads.find((l) => l.id === leadId);
    lead.queue = []; // Only the worker result is pending in this case.
    lead.workers = [{
      id: 'w_pairres1', parentLeadId: leadId, parentRoute: routeOf(lead), dispatchSource: 'lead',
      name: 'connect-res1', role: `Connect Worker (${NAME})`, placement: 'connect', transport: 'ToolsEnabled Connect',
      provider: 'claude', computerId: PAIR, computerName: NAME, folder: FOLDER, mode: 'ACT',
      objective: 'Count the fixture files', status: 'running', output: 'WORKER_PARTIAL_OUTPUT', error: null,
      logs: ['[connect] fixture'], checks: [], startedAt: new Date(Date.now() - 60_000).toISOString(),
    }, ...(lead.workers || [])];
  });
  broker.holdStatus();
  const hub = createHarnessServer(hubOptions(dir, broker, { resourceCheckIntervalMs: 50 }));
  defer(() => hub.close());
  const { url } = await hub.listen();
  const waiting = await until(async () => {
    const lead = await leadOf(url, leadId);
    if (removedNotice(lead)) return { dropped: lead };
    return head(lead)?.statusLine === WAITING ? { lead } : null;
  }, 'the waiting worker result or the drop');
  assert.equal(waiting.dropped, undefined, 'the worker result turn was dropped as if permission had been removed');
  assert.ok(waiting.lead.messages.some((m) => typeof m.text === 'string' && m.text.includes('WORKER_PARTIAL_OUTPUT')),
    'the worker result is visible while it waits');
  assert.equal(broker.submits.length, 1);
  broker.releaseStatus();
  await until(async () => {
    const lead = await leadOf(url, leadId);
    return broker.submits.length >= 2 && lead.status === 'ready' && !queued(lead);
  }, 'the lead to take the worker result');
  await sleep(400);
  assert.equal(broker.submits.length, 2, 'the worker result was handed to the lead exactly once');
  assert.ok(broker.submits[1].objective.includes('w_pairres1'));
});

test('a pending worker dispatch of a lead on a paired computer stays pending until the computer is known', { timeout: 120_000 }, async (t) => {
  const { broker, dir, leadId, defer } = await interruptedPairLead(t);
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'th-restart-pair-folder-'));
  defer(() => rmDirResilient(folder));
  const objective = 'Summarize the fixture folder';
  rewriteSaved(dir, (saved) => {
    const ws = saved.workspaces.find((w) => w.id === 'ws-pair');
    ws.computers = [...ws.computers.filter((m) => m.computerId !== 'local'), { computerId: 'local', allowWorkers: true }];
    if (Array.isArray(ws.allowedWorkerComputers) && !ws.allowedWorkerComputers.includes('local')) ws.allowedWorkerComputers.push('local');
    const lead = saved.leads.find((l) => l.id === leadId);
    lead.queue = []; // Only the worker dispatch is pending in this case.
    lead.workers = [{
      id: 'w_pairlocal1', parentLeadId: leadId, dispatchSource: 'operator', name: 'worker-local-pl1', role: 'Local CLI Worker',
      placement: 'local', provider: 'claude', computerId: 'local', computerName: 'This computer', folder, mode: 'READ',
      objective, status: 'running', output: 'partial worker text', error: null, logs: ['[dispatch] fixture'], checks: [],
      restartDispatch: {
        workspaceId: 'ws-pair',
        body: { title: 'Fixture worker', objective, provider: 'claude', computerId: 'local', folder, mode: 'READ', touchedFiles: [] },
        execMode: 'live-cli', externalApi: false, autoPlaced: false, requestedAccountId: null, attempt: 0,
        startedAt: new Date(Date.now() - 60_000).toISOString(), pending: false,
      },
    }, ...(lead.workers || [])];
  });
  const spawns = [];
  broker.holdStatus();
  const hub = createHarnessServer(hubOptions(dir, broker, {
    resourceCheckIntervalMs: 50, readResources: healthyResources,
    detectCliOnPath: () => ({ installed: true }), spawnImpl: inertSpawn(spawns),
  }));
  defer(() => hub.close());
  const { url } = await hub.listen();
  // The fixture lead ran with Fleet off; local workers need a Fleet mode to be admitted.
  assert.equal((await api(url, '/api/settings', { fleetMode: 'normal' })).status, 200);
  await sleep(800); // Many resource sweeps run while the paired computer is not known.
  const held = (await leadOf(url, leadId)).workers.find((w) => w.id === 'w_pairlocal1');
  assert.doesNotMatch(String(held.statusLine || ''), /Could not continue the saved dispatch/,
    'the saved dispatch was given up as if permission had been removed');
  // The saved dispatch is internal state: the public worker status does not carry it, the saved state does.
  await hub.store.flush();
  const heldSaved = readSaved(dir).leads.find((l) => l.id === leadId).workers.find((w) => w.id === 'w_pairlocal1');
  assert.equal(heldSaved.restartDispatch?.pending, true, 'the saved dispatch stays pending');
  assert.equal(spawns.length, 0, 'nothing started while the lead computer was not known');
  broker.releaseStatus();
  const resumed = await until(async () => {
    const lead = await leadOf(url, leadId);
    return lead.workers.find((w) => w.resumedFromWorkerId === 'w_pairlocal1') || null;
  }, 'the saved dispatch to continue').catch(async (err) => {
    const lead = await leadOf(url, leadId);
    err.message += ` ${JSON.stringify(lead.workers.map(({ id, status, statusLine, error, restartDispatch, logs, resumedFromWorkerId }) =>
      ({ id, status, statusLine, error, pending: restartDispatch?.pending, logs, resumedFromWorkerId })))} spawns=${spawns.length}`;
    throw err;
  });
  await sleep(400);
  assert.equal(resumed.computerId, 'local');
  assert.equal(spawns.length, 1, 'the saved dispatch continued exactly once');
});


// SSH store computers are judged from the hub's own computers store, which is loaded before startup.
async function storeLead(t, { allowWorkers }) {
  const defer = cleanups(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-restart-store-state-'));
  defer(() => rmDirResilient(dir));
  const spawns = [];
  const options = {
    port: 0, host: '127.0.0.1', stateDir: dir, localLlmUrl: 'http://127.0.0.1:1', execMode: 'live-cli',
    enableFleetHub: false, disableExternalPasskeyRelay: true, readResources: healthyResources,
    detectCliOnPath: () => ({ installed: true }),
    runImpl: async () => ({ outcome: 'error', exitCode: 255, stdout: '', stderr: 'fixture: no ssh' }),
    spawnImpl: inertSpawn(spawns),
  };
  const first = createHarnessServer(options);
  let leadId;
  let sshId;
  try {
    const { url } = await first.listen();
    const comp = await api(url, '/api/computers', { action: 'upsert', name: 'WORK-LINUX', sshTarget: 'work-linux.example' });
    assert.equal(comp.status, 200, JSON.stringify(comp.json).slice(0, 300));
    sshId = comp.json.computer.id;
    const ws = await api(url, '/api/workspaces', {
      action: 'upsert', id: 'ws-ssh', name: 'SSH Workstation', computerId: sshId,
      computers: [{ computerId: sshId, allowWorkers: true }], isolationMode: 'standard', knowledgeMode: 'host', isolatedVault: false,
    });
    assert.equal(ws.status, 200, JSON.stringify(ws.json).slice(0, 300));
    const created = await api(url, '/api/leads', { name: 'Store lead', provider: 'claude', mode: 'READ' });
    assert.equal(created.status, 201, JSON.stringify(created.json).slice(0, 300));
    leadId = created.json.lead.id;
  } finally {
    await first.close();
  }
  const saved = readSaved(dir);
  const lead = saved.leads.find((l) => l.id === leadId);
  Object.assign(lead, { workspaceId: 'ws-ssh', computerId: sshId, computerName: 'WORK-LINUX', workspace: '/srv/fixture/Work' });
  const route = Object.fromEntries(['provider', 'computerId', 'workspaceId', 'workspace', 'accountId', 'customProviderId']
    .map((field) => [field, lead[field] ?? null]));
  lead.queue = [{ id: 'q_store_fixture', text: PROMPT, at: new Date().toISOString(), attempt: 1, totalAttempts: 1,
    execMode: 'live-cli', route, opts: { mode: 'READ', model: lead.model } }];
  const ws = saved.workspaces.find((w) => w.id === 'ws-ssh');
  if (!allowWorkers) {
    ws.computers = ws.computers.map((member) => (member.computerId === sshId ? { ...member, allowWorkers: false } : member));
    if (Array.isArray(ws.allowedWorkerComputers)) ws.allowedWorkerComputers = ws.allowedWorkerComputers.filter((id) => id !== sshId);
  }
  fs.writeFileSync(stateFile(dir), JSON.stringify(saved));
  fs.rmSync(stateFile(dir) + '.bak', { force: true });
  const hub = createHarnessServer({ ...options, resourceCheckIntervalMs: 50 });
  defer(() => hub.close());
  const { url } = await hub.listen();
  return { url, leadId, spawns };
}

test('a store computer whose permission was removed is skipped with the existing wording, never held waiting', { timeout: 120_000 }, async (t) => {
  const { url, leadId } = await storeLead(t, { allowWorkers: false });
  const lead = await until(async () => {
    const row = await leadOf(url, leadId);
    return removedNotice(row) ? row : null;
  }, 'the removal notice');
  assert.equal(queued(lead), 0);
  assert.equal(reconnectLine(lead), false);
});

test('a permitted store computer goes on to admission and is never held waiting for a reconnect', { timeout: 120_000 }, async (t) => {
  const { url, leadId, spawns } = await storeLead(t, { allowWorkers: true });
  const lead = await until(async () => {
    const row = await leadOf(url, leadId);
    if (removedNotice(row)) throw new Error('a permitted store computer was skipped');
    return (head(row)?.statusLine || spawns.length || row?.status === 'working' || !queued(row)) ? row : null;
  }, 'admission of the store computer turn');
  assert.doesNotMatch(String(head(lead)?.statusLine || ''), /to reconnect\.$/, 'store computers never wait for a reconnect');
});
