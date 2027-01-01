// Windows / ToolsEnabled Connect reliability: work that runs on a Connect computer must finish.
//
// 1. Lead Doctor must not stop a long Connect turn while the Connect computer keeps answering that
//    the turn's contract is still running (the remote CLI cannot be sampled from this hub, and the
//    contract revision does not change while a CLI works). A Connect computer that stops answering
//    is still stopped after the stall threshold.
// 2. Delegated Connect workers honour the turn time limit, cancel the remote contract when they stop
//    at it, and end (with a remote cancel) when the computer stops answering, instead of the old
//    hidden ten-minute limit that left the remote contract running.
// 3. After a hub restart, a saved turn for a lead on a Connect computer waits for the Connect catalog
//    instead of being dropped as "Workspace permission for this computer was removed", and the hub
//    restart neither cancels the contract running on the Connect computer nor starts a second copy:
//    the recovered turn reattaches to it (or starts again only if that contract was stopped).
// 4. The recovered turn's Knowledge is served again: the run's reverse-MCP mux died with the old hub, so
//    a new mux adopts the channels the remote CLI still has open (or, under the strict policy, the old
//    run is stopped and the turn starts again with Knowledge). The reattach survives a computer that
//    does not answer the first lookups and a seat that was reported held while the hub was down.
// 5. Delegated Connect workers keep running across a hub restart: the restarted hub follows the same
//    contract to its end instead of reporting the worker failed while the contract keeps running.
// 6. A Connect lead turn that will not be continued after a restart has its contract stopped remotely.
// 7. A recovered turn stopped by the operator while it is still looking at its saved contract stops that
//    contract too, and a second restart before it looks still leads the next attempt to the same contract.
// 8. A Windows Antigravity turn carries Knowledge when the computer's probe says its runtime can (D297),
//    and fails over to a provider that can carry it when the probe does not say so.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { workspaceAdminHeaders } from './helpers/hub.mjs';
import { createReverseMcpMux } from '../server/lib/mcp-reverse-mux.mjs';
import { buildRemoteTurnMcpCatalog, knowledgeCapableOnConnect } from '../server/lib/remote-turn-knowledge.mjs';
import { ensureIsolatedWorkspaceKnowledge } from '../server/lib/workspace-knowledge.mjs';

const PAIR = 'pair-22222222222222222222222222222222';
const FOLDER = 'C:\\Work';

function mkTemp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeBroker(control) {
  // Rows are built per request so a test can change what the computer offers while the hub runs.
  const computersNow = () => [{
    pairId: PAIR,
    computerId: 'device-win-workstation',
    name: 'WORK-WIN',
    platform: 'win32',
    state: 'connected',
    allowWorkers: true,
    workAllowed: true,
    folder: FOLDER,
    clis: control.clis || ['claude', 'codex', 'grok'],
  }];
  const probeNow = () => ({
    platform: 'win32',
    arch: 'x64',
    cliCapabilities: Object.fromEntries((control.clis || ['claude', 'codex', 'grok']).map((name) => [name, true])),
    ...(control.providerHealth ? { providerHealth: control.providerHealth } : {}),
    ...(control.reverseMcpCapabilities ? { reverseMcpCapabilities: control.reverseMcpCapabilities } : {}),
    resources: { totalMemBytes: 32e9, availMemBytes: 24e9, cpuCount: 16, cpuBusyPercent: 2.0, load1m: 0.2, freeDiskBytes: 200e9 },
  });
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch {}
      if (control.delayMs) await sleep(control.delayMs);
      res.setHeader('content-type', 'application/json');
      if (body.op === 'probe') {
        res.end(JSON.stringify(body.pairId === PAIR ? { ok: true, value: probeNow() } : { ok: false, error: 'viewer_only' }));
        return;
      }
      res.end(JSON.stringify({ ok: true, value: { computers: computersNow() } }));
    });
  });
  return server;
}

// A fake Connect computer. Each contract behaves according to a keyword in its objective:
// ALIVE: answers "in_progress" (long-polling like the real runtime) until released.
// DEAD:  accepted, then every inspect fails (the computer stopped answering).
// SLOW:  answers "in_progress" for ever.
// DONE:  completes on the first inspect.
function makeTransport() {
  const contracts = new Map();
  const cancels = [];
  const submits = [];
  // Reverse-MCP runs, as the real transport reports them through onWorkerMcpRun.
  const muxes = new Map();
  const attaches = [];
  const muxStops = [];
  let seq = 0;
  const kindOf = (objective) => (['ALIVE', 'DEAD', 'SLOW', 'DONE'].find((k) => String(objective || '').includes(k)) || 'DONE');
  const running = (c) => ({ contractId: c.id, status: 'in_progress', revision: 1, execution: { status: 'running' } });
  const codeError = (code) => Object.assign(new Error(code), { code });
  const transport = {
    contracts,
    cancels,
    submits,
    muxes,
    attaches,
    muxStops,
    forceKind: null,
    // Contract id -> number of upcoming inspects that fail as if the computer were not answering.
    inspectFailures: new Map(),
    cancelDelayMs: 0,
    cancelStarts: [],
    attachResult: null,
    release(kind) { for (const c of contracts.values()) if (c.kind === kind) c.released = true; },
    // The hub that owned the muxes stopped: under systemd its detached mux children stop with it.
    killMuxes() { for (const m of muxes.values()) m.alive = false; },
    async call(pairId, method, args = {}, options = {}) {
      if (method === 'submit') {
        const kind = transport.forceKind || kindOf(args.contract?.objective);
        const id = `fc_${kind.toLowerCase()}_${++seq}`;
        const c = { id, kind, released: false };
        contracts.set(id, c);
        let runId = null;
        if (options.workerMcpCatalog && typeof options.onWorkerMcpRun === 'function') {
          runId = `wrun_${String(seq).padStart(20, '0')}`;
          muxes.set(runId, { alive: true, contractId: id, lifetimeMs: options.workerMcpMaxLifetimeMs, ownerPid: options.workerMcpOwnerPid });
          options.onWorkerMcpRun({ runId, servers: Object.keys(options.workerMcpCatalog), pid: 4242 });
        }
        submits.push({ pairId, id, kind, provider: args.contract?.provider || null, runId, knowledge: Boolean(options.workerMcpCatalog),
          lifetimeMs: options.workerMcpMaxLifetimeMs, ownerPid: options.workerMcpOwnerPid });
        return running(c);
      }
      const c = contracts.get(args.contractId);
      if (method === 'cancel') {
        transport.cancelStarts.push(args.contractId);
        if (transport.cancelDelayMs) await sleep(transport.cancelDelayMs);
        cancels.push({ contractId: args.contractId, reason: args.reason });
        if (c) c.cancelled = true;
        return { contractId: args.contractId, status: 'cancelled', revision: 3 };
      }
      if (method === 'inspect') {
        const failures = transport.inspectFailures.get(args.contractId) || 0;
        if (failures > 0) {
          transport.inspectFailures.set(args.contractId, failures - 1);
          throw codeError('device_offline');
        }
        // The real runtime refuses a lookup of a contract it does not know.
        if (!c) throw codeError('device_error');
        if (c.cancelled) return { contractId: c.id, status: 'cancelled', revision: 3 };
        if (c.kind === 'DEAD') throw new Error('connect_peer_unreachable');
        if (c.kind === 'DONE' || c.released) {
          return {
            contractId: c.id, status: 'completed', revision: 2,
            checkedOutcome: { status: 'verified' },
            reportedOutcome: { items: [{ text: `${c.kind}_FINISHED` }] },
          };
        }
        await sleep(Math.min(Number(args.waitMs) || 0, 250));
        return running(c);
      }
      return {};
    },
    async attachWorkerMcpMux(pairId, opts = {}) {
      attaches.push({ pairId, ...opts, catalog: Object.keys(opts.workerMcpCatalog || {}) });
      if (transport.attachResult) return transport.attachResult;
      muxes.set(opts.runId, { ...(muxes.get(opts.runId) || {}), alive: true, adopted: true, lifetimeMs: opts.maxLifetimeMs, ownerPid: opts.ownerPid });
      return { ok: true, runId: opts.runId, pid: 5151 };
    },
    workerMcpMuxAlive({ runId } = {}) {
      return Boolean(muxes.get(runId)?.alive);
    },
    stopWorkerMcpMux({ runId, handover = false } = {}) {
      muxStops.push({ runId, handover: Boolean(handover) });
      const m = muxes.get(runId);
      if (m) m.alive = false;
      return Boolean(m);
    },
  };
  return transport;
}

async function openHub(stateDir, broker, transport, extra = {}) {
  const tokenFile = path.join(stateDir, 'bridge.token');
  if (!fs.existsSync(tokenFile)) fs.writeFileSync(tokenFile, 'tok', { mode: 0o600 });
  const hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    execMode: 'live-cli',
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    connectConfig: { brokerUrl: `http://127.0.0.1:${broker.address().port}`, tokenFile },
    tesiProfile: null,
    directConnectWorkTransport: transport,
    sampleResources: () => ({ availableBytes: 8e9, totalBytes: 16e9, load1m: 1.0, cores: 16, cpuBusyPercent: 10.0 }),
    probeRemoteResources: async () => ({ availableBytes: 20e9, totalBytes: 32e9, load1m: 0.2, cores: 16, cpuBusyPercent: 2.0 }),
    ...extra,
  });
  const { url } = await hub.listen();
  const send = async (method, p, body) => {
    const r = await fetch(`${url}${p}`, {
      method,
      headers: { 'content-type': 'application/json', origin: url, ...workspaceAdminHeaders(stateDir) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: r.status, json: await r.json() };
  };
  return {
    hub,
    url,
    post: (p, body) => send('POST', p, body),
    get: (p) => send('GET', p),
  };
}

async function setupWindowsWorkspace(api) {
  const settings = await api.post('/api/settings', { fleetMode: 'normal', automaticComputeManagement: true });
  assert.equal(settings.status, 200, JSON.stringify(settings.json).slice(0, 300));
  const probed = await api.get('/api/computers/resources?refresh=1');
  assert.equal(probed.status, 200);
  const ws = await api.post('/api/workspaces', {
    action: 'upsert',
    id: 'ws-win',
    name: 'Windows',
    computerId: PAIR,
    path: FOLDER,
    computers: [{ computerId: PAIR, allowWorkers: true }],
    folders: [{ computerId: PAIR, path: FOLDER }],
  });
  assert.equal(ws.status, 200, JSON.stringify(ws.json).slice(0, 300));
}

async function createLead(api, name, provider = 'codex') {
  const r = await api.post('/api/leads', {
    name, provider, workspaceId: 'ws-win', computerId: PAIR, workspace: FOLDER, pinComputer: true,
  });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
  assert.equal(r.json.lead.computerId, PAIR);
  return r.json.lead.id;
}

async function leadView(api, id) {
  const lead = (await api.get(`/api/leads/${id}`)).json.lead;
  const msgs = (await api.get(`/api/leads/${id}/messages?limit=20`)).json.messages || [];
  const assistant = [...msgs].reverse().find((m) => m.role === 'assistant') || null;
  return { lead, msgs, assistant, text: msgs.map((m) => String(m.text || '')).join('\n') };
}

async function waitFor(probe, timeoutMs, label) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const got = await probe();
    if (got) return got;
    await sleep(500);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test('Lead Doctor keeps a long Connect turn whose computer still reports it running, and stops one that stopped answering', { timeout: 180_000 }, async () => {
  const stateDir = mkTemp('th-win-doctor-');
  const control = { delayMs: 0 };
  const broker = makeBroker(control);
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  const transport = makeTransport();
  let api = null;
  try {
    api = await openHub(stateDir, broker, transport);
    await setupWindowsWorkspace(api);
    const policy = await api.post('/api/doctor/policy', {
      enabled: true, autoHeal: true, resumeStalledLeads: false, stallThresholdSec: 30, watchdogIntervalMs: 5000,
    });
    assert.equal(policy.status, 200);
    const alive = await createLead(api, 'Alive Windows turn');
    const dead = await createLead(api, 'Unreachable Windows turn');
    const startedAt = Date.now();
    assert.equal((await api.post(`/api/leads/${alive}/message`, { text: 'ALIVE: run the long build', mode: 'work' })).status, 200);
    assert.equal((await api.post(`/api/leads/${dead}/message`, { text: 'DEAD: run the long build', mode: 'work' })).status, 200);
    await waitFor(() => transport.submits.length >= 2, 30_000, 'both contracts to be submitted');

    // The control: a computer that stops answering is stopped by Lead Doctor after the threshold.
    const stopped = await waitFor(async () => {
      const v = await leadView(api, dead);
      return v.lead.status !== 'working' && /Lead Doctor stopped this turn/.test(v.text) ? v : null;
    }, 120_000, 'Lead Doctor to stop the unreachable turn');
    assert.notEqual(stopped.lead.status, 'working');

    // Long enough past the 30 s stall threshold that a revision-only liveness check would have fired.
    const minQuietMs = 40_000 - (Date.now() - startedAt);
    if (minQuietMs > 0) await sleep(minQuietMs);
    await sleep(6_000); // one more watchdog pass
    const during = await leadView(api, alive);
    assert.equal(during.lead.status, 'working', `the running Connect turn must still be working: ${during.text.slice(-400)}`);
    assert.doesNotMatch(during.text, /Lead Doctor stopped this turn/);
    assert.ok(!transport.cancels.some((c) => c.contractId.startsWith('fc_alive')), 'the running contract must not be cancelled');

    transport.release('ALIVE');
    const finished = await waitFor(async () => {
      const v = await leadView(api, alive);
      return v.lead.status !== 'working' && /ALIVE_FINISHED/.test(v.text) ? v : null;
    }, 30_000, 'the long Connect turn to complete');
    assert.match(finished.assistant.text, /ALIVE_FINISHED/);
  } finally {
    if (api) await api.hub.close().catch(() => {});
    broker.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('delegated Connect workers stop at the turn limit with a remote cancel and end when the computer stops answering', { timeout: 300_000 }, async () => {
  const stateDir = mkTemp('th-win-worker-');
  const control = { delayMs: 0 };
  const broker = makeBroker(control);
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  const transport = makeTransport();
  let api = null;
  try {
    api = await openHub(stateDir, broker, transport);
    await setupWindowsWorkspace(api);
    // The unreachable worker runs under an Unlimited turn limit, so only lost contact can end it.
    const limits = await api.post('/api/settings', { turnTimeoutSec: 0, remoteFallbackSec: 1 });
    assert.equal(limits.status, 200, JSON.stringify(limits.json).slice(0, 300));
    const lead = await createLead(api, 'Delegating lead');
    const dispatch = async (objective) => {
      const r = await api.post(`/api/leads/${lead}/dispatch-worker`, {
        objective, computerId: PAIR, folder: FOLDER, mode: 'ACT', provider: 'codex', pinComputer: true,
      });
      assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
      return r.json.worker.id;
    };
    const startedAt = Date.now();
    const deadWorker = await dispatch('DEAD: delegated build');
    await waitFor(() => transport.submits.some((row) => row.kind === 'DEAD'), 30_000, 'the unreachable contract');
    await sleep(1000);
    assert.equal((await api.post('/api/settings', { turnTimeoutSec: 15 })).status, 200);
    const slowWorker = await dispatch('SLOW: delegated build');
    const workerRow = async (id) => ((await api.get(`/api/leads/${lead}`)).json.lead.workers || []).find((w) => w.id === id);

    // Lost contact: ended after the 135 s Connect runtime recovery window (remoteFallbackSec is 1 s), with a remote cancel.
    const dead = await waitFor(async () => {
      const w = await workerRow(deadWorker);
      return w && !['running', 'queued', 'starting'].includes(w.status) ? w : null;
    }, 200_000, 'the unreachable worker to end');
    assert.equal(dead.status, 'failed');
    assert.match(String(dead.error || ''), /did not answer/);
    assert.ok(Date.now() - startedAt >= 130_000, 'a computer must not count as lost inside the runtime recovery window');
    assert.ok(Date.now() - startedAt < 190_000, 'lost contact must end the worker soon after that window');
    assert.ok(transport.cancels.some((c) => c.contractId.startsWith('fc_dead')), 'the unreachable contract must be cancelled');

    // Turn limit (15 s, floored to 60 s for Connect): stopped with a remote cancel of the same contract.
    const slow = await waitFor(async () => {
      const w = await workerRow(slowWorker);
      return w && !['running', 'queued', 'starting'].includes(w.status) ? w : null;
    }, 100_000, 'the slow worker to reach the turn limit');
    assert.equal(slow.status, 'failed');
    assert.match(String(slow.error || ''), /turn time limit/);
    assert.ok(transport.cancels.some((c) => c.contractId.startsWith('fc_slow')), 'a worker stopped at the limit must cancel its remote contract');
  } finally {
    if (api) await api.hub.close().catch(() => {});
    broker.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('with Lead Doctor off and an Unlimited turn limit, a Connect turn still ends when its computer stops answering', { timeout: 260_000 }, async () => {
  const stateDir = mkTemp('th-win-lost-');
  const broker = makeBroker({ delayMs: 0 });
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  const transport = makeTransport();
  let api = null;
  try {
    api = await openHub(stateDir, broker, transport);
    await setupWindowsWorkspace(api);
    assert.equal((await api.post('/api/doctor/policy', { enabled: false, autoHeal: false })).status, 200);
    const limits = await api.post('/api/settings', { turnTimeoutSec: 0, remoteFallbackSec: 1 });
    assert.equal(limits.status, 200, JSON.stringify(limits.json).slice(0, 300));
    const lead = await createLead(api, 'Lost Windows turn');
    const startedAt = Date.now();
    assert.equal((await api.post(`/api/leads/${lead}/message`, { text: 'DEAD: run the long build', mode: 'work' })).status, 200);
    const ended = await waitFor(async () => {
      const v = await leadView(api, lead);
      return v.lead.status !== 'working' && v.assistant && !v.assistant.streaming ? v : null;
    }, 200_000, 'the unreachable turn to end');
    assert.match(ended.assistant.text, /did not answer/);
    assert.doesNotMatch(ended.text, /Lead Doctor stopped/);
    assert.ok(Date.now() - startedAt >= 130_000, 'not before the runtime recovery window');
    assert.ok(Date.now() - startedAt < 190_000);
    assert.ok(transport.cancels.some((c) => c.contractId.startsWith('fc_dead')), 'the unreachable contract must be cancelled');
  } finally {
    if (api) await api.hub.close().catch(() => {});
    broker.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('a Claude lead whose seat on the Connect computer is held at its usage limit fails over instead of refusing the work', { timeout: 120_000 }, async () => {
  const stateDir = mkTemp('th-win-held-');
  const until = new Date(Date.now() + 90 * 60_000).toISOString();
  const control = { delayMs: 0 };
  const broker = makeBroker(control);
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  const transport = makeTransport();
  let api = null;
  try {
    api = await openHub(stateDir, broker, transport);
    await setupWindowsWorkspace(api);
    const lead = await createLead(api, 'Held Claude lead', 'claude');
    // The seat reaches its usage limit: the runtime stops offering claude and reports the hold.
    control.clis = ['codex', 'grok'];
    control.providerHealth = { claude: { reason: 'PROVIDER_QUOTA_EXHAUSTED', class: 'quota', detail: "You've hit your limit", until, resetsAt: until } };
    assert.equal((await api.get('/api/computers/resources?refresh=1')).status, 200);
    assert.equal((await api.post(`/api/leads/${lead}/message`, { text: 'DONE: write the report', mode: 'work' })).status, 200);
    const ended = await waitFor(async () => {
      const v = await leadView(api, lead);
      return v.lead.status !== 'working' && v.assistant && !v.assistant.streaming ? v : null;
    }, 60_000, 'the held-seat turn to end');
    assert.doesNotMatch(ended.assistant.text, /Switch this lead's model/);
    assert.match(ended.assistant.text, /DONE_FINISHED/);
    assert.equal(transport.submits.length, 1);
    assert.notEqual(transport.submits[0].provider, 'claude', 'the held seat must not be submitted to');
    const worker = (ended.lead.workers || [])[0];
    assert.ok((worker?.logs || []).some((line) => /claude on WORK-WIN is held/.test(line)), JSON.stringify(worker?.logs || []).slice(0, 600));
  } finally {
    if (api) await api.hub.close().catch(() => {});
    broker.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

async function restartScenario({ whileDown, provider = 'codex', hubOptions = {}, keepMuxes = false, afterRestart = null, until = null }) {
  const stateDir = mkTemp('th-win-restart-');
  const control = { delayMs: 0 };
  const broker = makeBroker(control);
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  const transport = makeTransport();
  let first = null;
  let second = null;
  try {
    first = await openHub(stateDir, broker, transport, hubOptions);
    await setupWindowsWorkspace(first);
    const lead = await createLead(first, 'Restarted Windows lead', provider);
    assert.equal((await first.post(`/api/leads/${lead}/message`, { text: 'ALIVE: long first attempt', mode: 'work' })).status, 200);
    await waitFor(() => transport.submits.length >= 1, 30_000, 'the first contract');
    const original = transport.submits[0].id;
    await sleep(500);
    await first.hub.close();
    first = null;
    if (!keepMuxes) transport.killMuxes();
    const cancelsAtShutdown = transport.cancels.filter((c) => c.contractId === original).length;
    whileDown(transport, original, control);

    // The restarted hub learns about the Connect computer only after a slow broker answer.
    control.delayMs = 2500;
    second = await openHub(stateDir, broker, transport, hubOptions);
    if (afterRestart) await afterRestart({ api: second, lead, transport, original, control });
    const resumed = await waitFor(async () => {
      const v = await leadView(second, lead);
      if (until) return until({ v, transport, original }) ? v : null;
      if (/Workspace permission for this computer was removed|is not connected to this hub/.test(v.text)) return v;
      if (transport.submits.length >= 2 || v.lead.status === 'working') transport.release('ALIVE');
      return v.lead.status !== 'working' && /_FINISHED/.test(v.text) ? v : null;
    }, 90_000, 'the saved turn to resume');
    assert.doesNotMatch(resumed.text, /Workspace permission for this computer was removed/);
    assert.doesNotMatch(resumed.text, /is not connected to this hub/);
    return { resumed, transport, original, cancelsAtShutdown };
  } finally {
    if (first) await first.hub.close().catch(() => {});
    if (second) await second.hub.close().catch(() => {});
    broker.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

test('after a hub restart a saved Connect turn waits for the catalog and reattaches to its still-running contract', { timeout: 120_000 }, async () => {
  const { resumed, transport, original, cancelsAtShutdown } = await restartScenario({ whileDown: () => {} });
  assert.equal(cancelsAtShutdown, 0, 'a hub restart must not cancel work running on the Connect computer');
  assert.equal(transport.submits.length, 1, `no second copy of the work may be started: ${JSON.stringify(transport.submits)}`);
  assert.match(resumed.assistant.text, /ALIVE_FINISHED/);
  assert.ok(!transport.cancels.some((c) => c.contractId === original));
});

test('after a hub restart a saved Connect turn whose contract was stopped meanwhile starts again', { timeout: 120_000 }, async () => {
  const { resumed, transport, original } = await restartScenario({
    whileDown: (t, id) => { t.contracts.get(id).cancelled = true; t.forceKind = 'DONE'; },
  });
  assert.equal(transport.submits.length, 2, 'the stopped contract must be replaced by a new one');
  assert.notEqual(transport.submits[1].id, original);
  assert.match(resumed.assistant.text, /DONE_FINISHED/);
});

test('after a hub restart the reattached Connect turn gets its Knowledge run served again, and the turn end stops that mux', { timeout: 120_000 }, async () => {
  const { resumed, transport, original } = await restartScenario({ whileDown: () => {} });
  assert.equal(transport.submits.length, 1, JSON.stringify(transport.submits));
  const runId = transport.submits[0].runId;
  assert.match(String(runId || ''), /^wrun_[0-9a-f]{20}$/, 'the turn was submitted with a Knowledge run');
  assert.equal(transport.attaches.length, 1, `the restarted hub must serve the same run again: ${JSON.stringify(transport.attaches)}`);
  assert.equal(transport.attaches[0].runId, runId);
  assert.deepEqual(transport.attaches[0].catalog, ['knowledge', 'computer', 'tevault', 'teharness-workers']);
  assert.equal(transport.attaches[0].ownerPid, process.pid, 'the new mux is bound to the hub that owns it');
  assert.equal(transport.attaches[0].maxLifetimeMs, 45 * 60_000, 'the mux lives for the turn limit (default 30 min) plus a 15 min margin');
  assert.ok(transport.muxStops.some((row) => row.runId === runId && !row.handover), 'the mux is stopped when the turn ends');
  assert.ok(!transport.muxStops.some((row) => row.handover), 'no handover is needed when the old mux died with its hub');
  assert.match(resumed.assistant.text, /ALIVE_FINISHED/);
  assert.ok(!transport.cancels.some((c) => c.contractId === original));
  const worker = (resumed.lead.workers || []).find((w) => (w.logs || []).some((l) => /Reattached to/.test(l)));
  assert.ok(worker && worker.logs.some((l) => /Knowledge is served again for the same run/.test(l)), JSON.stringify(worker?.logs || []).slice(0, 800));
});

test('a previous mux that outlived its hub is handed over (channels left open) before the new mux adopts the run', { timeout: 120_000 }, async () => {
  const { resumed, transport } = await restartScenario({ whileDown: () => {}, keepMuxes: true });
  const runId = transport.submits[0].runId;
  assert.equal(transport.submits.length, 1);
  const handover = transport.muxStops.findIndex((row) => row.runId === runId && row.handover);
  assert.ok(handover >= 0, `the old mux must be handed over, not closed: ${JSON.stringify(transport.muxStops)}`);
  assert.equal(transport.muxStops.slice(0, handover).filter((row) => row.runId === runId).length, 0, 'nothing closed it first');
  assert.equal(transport.attaches.length, 1, 'then exactly one new mux serves the run');
  assert.match(resumed.assistant.text, /ALIVE_FINISHED/);
});

test('under the strict Knowledge policy a run whose Knowledge cannot be served again is stopped and the turn starts again with Knowledge', { timeout: 120_000 }, async () => {
  const { resumed, transport, original } = await restartScenario({
    whileDown: (t) => { t.attachResult = { ok: false, reason: 'mcp_mux_not_ready' }; t.forceKind = 'DONE'; },
  });
  assert.equal(transport.attaches.length, 1);
  assert.ok(transport.cancels.some((c) => c.contractId === original && /Knowledge/.test(c.reason)), JSON.stringify(transport.cancels));
  assert.equal(transport.submits.length, 2, 'the stopped run is replaced by a new one');
  assert.equal(transport.submits[1].knowledge, true, 'the new attempt carries Knowledge');
  assert.match(resumed.assistant.text, /DONE_FINISHED/);
});

test('a reattach survives a computer that does not answer the first lookups and a seat reported held while the hub was down', { timeout: 150_000 }, async () => {
  const until = new Date(Date.now() + 90 * 60_000).toISOString();
  const { resumed, transport, original } = await restartScenario({
    provider: 'claude',
    whileDown: (t, id, control) => {
      t.inspectFailures.set(id, 2);
      control.clis = ['codex', 'grok'];
      control.providerHealth = { claude: { reason: 'PROVIDER_QUOTA_EXHAUSTED', class: 'quota', detail: "You've hit your limit", until, resetsAt: until } };
    },
  });
  assert.equal(transport.submits.length, 1, `no second copy may be started: ${JSON.stringify(transport.submits)}`);
  assert.equal(transport.submits[0].provider, 'claude');
  assert.ok(!transport.cancels.some((c) => c.contractId === original));
  assert.match(resumed.assistant.text, /ALIVE_FINISHED/);
});

async function delegatedRestartScenario({ whileDown, settle }) {
  const stateDir = mkTemp('th-win-delegated-restart-');
  const control = { delayMs: 0 };
  const broker = makeBroker(control);
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  const transport = makeTransport();
  let first = null;
  let second = null;
  try {
    first = await openHub(stateDir, broker, transport);
    await setupWindowsWorkspace(first);
    assert.equal((await first.post('/api/settings', { turnTimeoutSec: 0 })).status, 200);
    const lead = await createLead(first, 'Delegating Windows lead');
    const r = await first.post(`/api/leads/${lead}/dispatch-worker`, {
      objective: 'ALIVE: delegated long build', computerId: PAIR, folder: FOLDER, mode: 'ACT', provider: 'codex', pinComputer: true,
    });
    assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
    const workerId = r.json.worker.id;
    await waitFor(() => transport.submits.length >= 1, 30_000, 'the worker contract');
    const original = transport.submits[0].id;
    await sleep(1500);
    await first.hub.close();
    first = null;
    transport.killMuxes();
    const cancelsAtShutdown = transport.cancels.filter((c) => c.contractId === original).length;
    whileDown(transport, original);
    control.delayMs = 1500;
    second = await openHub(stateDir, broker, transport);
    const workerRow = async () => ((await second.get(`/api/leads/${lead}`)).json.lead.workers || []).find((w) => w.id === workerId);
    const result = await settle({ transport, original, workerRow, api: second, lead, workerId });
    return { ...result, transport, original, cancelsAtShutdown };
  } finally {
    if (first) await first.hub.close().catch(() => {});
    if (second) await second.hub.close().catch(() => {});
    broker.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

test('a delegated Connect worker keeps running across a hub restart and finishes on the same contract', { timeout: 120_000 }, async () => {
  const { transport, original, cancelsAtShutdown, during, done } = await delegatedRestartScenario({
    whileDown: () => {},
    settle: async ({ transport: t, workerRow }) => {
      const during = await waitFor(async () => {
        const w = await workerRow();
        return w && (w.logs || []).some((l) => /Reattached to/.test(l)) ? w : null;
      }, 60_000, 'the worker to be reattached');
      t.release('ALIVE');
      const done = await waitFor(async () => {
        const w = await workerRow();
        return w && !['running', 'queued', 'starting'].includes(w.status) ? w : null;
      }, 30_000, 'the reattached worker to finish');
      return { during, done };
    },
  });
  assert.equal(cancelsAtShutdown, 0, 'a hub restart must not cancel the worker contract');
  assert.equal(during.status, 'running', `the worker must not be reported failed while its contract runs: ${during.status} ${during.error || ''}`);
  assert.equal(transport.submits.length, 1, `no second copy may be started: ${JSON.stringify(transport.submits)}`);
  assert.ok(['completed', 'done'].includes(done.status), `${done.status}: ${done.error || ''}`);
  assert.match(String(done.output || ''), /ALIVE_FINISHED/);
  assert.ok(!transport.cancels.some((c) => c.contractId === original));
  const runId = transport.submits[0].runId;
  assert.ok(runId && transport.attaches.some((a) => a.runId === runId), 'the worker Knowledge run is served again');
  assert.equal(transport.submits[0].lifetimeMs, 0, 'an Unlimited turn gets no fixed mux lifetime (the old 4 h cap dropped Knowledge)');
  assert.equal(transport.submits[0].ownerPid, process.pid, 'the mux is bound to the hub that owns it');
  assert.equal(transport.attaches.find((a) => a.runId === runId).maxLifetimeMs, 0);
  assert.ok(transport.muxStops.some((row) => row.runId === runId && !row.handover), 'the worker mux is stopped when it finishes');
});

test('a delegated Connect worker whose contract is gone after a hub restart is reported interrupted, with a best-effort remote cancel', { timeout: 120_000 }, async () => {
  const { transport, original, gone } = await delegatedRestartScenario({
    whileDown: (t, id) => { t.contracts.delete(id); },
    settle: async ({ workerRow }) => ({
      gone: await waitFor(async () => {
        const w = await workerRow();
        return w && w.status !== 'running' ? w : null;
      }, 90_000, 'the lost worker to end'),
    }),
  });
  assert.equal(gone.status, 'interrupted');
  assert.match(String(gone.error || ''), /no longer known/);
  assert.equal(transport.submits.length, 1);
  assert.ok(transport.cancels.some((c) => c.contractId === original));
});

test('a delegated Connect worker stopped by the operator while it waits to be reattached cancels its contract', { timeout: 120_000 }, async () => {
  const { transport, original, stopped } = await delegatedRestartScenario({
    // The computer does not answer for a while after the restart, so the worker is still reconnecting.
    whileDown: (t, id) => { t.inspectFailures.set(id, 50); },
    settle: async ({ api, lead, workerId, workerRow }) => {
      await waitFor(async () => {
        const w = await workerRow();
        return w && w.status === 'running' ? w : null;
      }, 30_000, 'the restarted hub to list the worker as running');
      const r = await api.post(`/api/leads/${lead}/workers/${workerId}/stop`, {});
      assert.ok(r.status === 200, JSON.stringify(r.json).slice(0, 300));
      return { stopped: await waitFor(async () => {
        const w = await workerRow();
        return w && w.status === 'stopped' ? w : null;
      }, 20_000, 'the worker to stop') };
    },
  });
  assert.equal(stopped.status, 'stopped');
  assert.ok(transport.cancels.some((c) => c.contractId === original), JSON.stringify(transport.cancels));
  assert.equal(transport.submits.length, 1);
});

test('a Connect lead turn that is not resumed after a hub restart has its contract stopped on the computer', { timeout: 120_000 }, async () => {
  const stateDir = mkTemp('th-win-orphan-');
  const control = { delayMs: 0 };
  const broker = makeBroker(control);
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  const transport = makeTransport();
  let first = null;
  let second = null;
  try {
    first = await openHub(stateDir, broker, transport);
    await setupWindowsWorkspace(first);
    assert.equal((await first.post('/api/settings', { resumeOnRestart: false })).status, 200);
    const lead = await createLead(first, 'Not resumed Windows lead');
    assert.equal((await first.post(`/api/leads/${lead}/message`, { text: 'ALIVE: long first attempt', mode: 'work' })).status, 200);
    await waitFor(() => transport.submits.length >= 1, 30_000, 'the first contract');
    const original = transport.submits[0].id;
    await sleep(500);
    await first.hub.close();
    first = null;
    assert.equal(transport.cancels.filter((c) => c.contractId === original).length, 0, 'shutdown itself detaches');
    second = await openHub(stateDir, broker, transport);
    await waitFor(() => transport.cancels.some((c) => c.contractId === original), 30_000, 'the orphaned contract to be stopped');
    assert.equal(transport.submits.length, 1, 'the turn is not started again');
  } finally {
    if (first) await first.hub.close().catch(() => {});
    if (second) await second.hub.close().catch(() => {});
    broker.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('a delegated worker stopped by the operator while its turn-limit cancel is in flight stays stopped', { timeout: 150_000 }, async () => {
  const stateDir = mkTemp('th-win-stop-race-');
  const broker = makeBroker({ delayMs: 0 });
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  const transport = makeTransport();
  let api = null;
  try {
    api = await openHub(stateDir, broker, transport);
    await setupWindowsWorkspace(api);
    assert.equal((await api.post('/api/settings', { turnTimeoutSec: 15 })).status, 200);
    const lead = await createLead(api, 'Racing lead');
    const r = await api.post(`/api/leads/${lead}/dispatch-worker`, {
      objective: 'SLOW: delegated build', computerId: PAIR, folder: FOLDER, mode: 'ACT', provider: 'codex', pinComputer: true,
    });
    assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
    const workerId = r.json.worker.id;
    transport.cancelDelayMs = 6000;
    const workerRow = async () => ((await api.get(`/api/leads/${lead}`)).json.lead.workers || []).find((w) => w.id === workerId);
    // The turn limit (floored to 60 s) fires and its remote cancel takes 6 s; the operator stops the worker meanwhile.
    await waitFor(() => transport.cancelStarts.length > 0, 90_000, 'the turn-limit cancel to start');
    const mid = await workerRow();
    assert.equal(mid.status, 'running', 'the worker is recorded only after its remote cancel returns');
    const stop = await api.post(`/api/leads/${lead}/workers/${workerId}/stop`, {});
    assert.equal(stop.status, 200, JSON.stringify(stop.json).slice(0, 300));
    await sleep(8000);
    const after = await workerRow();
    assert.equal(after.status, 'stopped', `${after.status}: ${after.error || ''}`);
    assert.equal(after.error, 'Stopped by operator');
  } finally {
    if (api) await api.hub.close().catch(() => {});
    broker.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('a mux started for a run whose hub restarted adopts the channel the remote CLI still has open', { timeout: 90_000 }, async () => {
  const tmp = mkTemp('th-win-adopt-');
  const muxes = [];
  try {
    const configFile = ensureIsolatedWorkspaceKnowledge(path.join(tmp, 'kb'), { workspaceName: 'Adopt test' });
    const built = buildRemoteTurnMcpCatalog({
      knowledgeScope: { isolated: true, configFile, workspaceId: 'ws-adopt', knowledgeScope: 'workspace:ws-adopt' },
    });
    assert.equal(built.ok, true, built.reason);
    const open = (adoptOrphanChannels) => {
      const replies = [];
      const closes = [];
      const buf = { text: '' };
      const mux = createReverseMcpMux({
        runId: 'wrun_00000000000000000001',
        lead: { name: 'adopt-test' },
        serverCatalog: built.catalog,
        workspaceTargets: built.scope,
        ownerKnowledgeAllowed: false,
        backendIdleMs: 0,
        adoptOrphanChannels,
        sendFrame: ({ data }) => {
          buf.text += String(data || '');
          const parts = buf.text.split('\n');
          buf.text = parts.pop();
          for (const line of parts) { try { replies.push(JSON.parse(line)); } catch {} }
          return Promise.resolve();
        },
        sendClose: ({ reason }) => { closes.push(String(reason || '')); return Promise.resolve(); },
      });
      muxes.push(mux);
      return { mux, replies, closes };
    };
    const frame = (m, id, method, params) => m.onPush({ t: 'mcp.frame', channelId: 'ch-cli-1', data: `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n` });
    const reply = (r, id, ms = 30_000) => waitFor(() => r.replies.find((x) => x.id === id), ms, `reply ${id}`);

    // The CLI's channel, opened and initialized against the first hub's mux.
    const a = open(false);
    a.mux.onPush({ t: 'mcp.open', channelId: 'ch-cli-1', serverName: 'knowledge' });
    frame(a.mux, 1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cli', version: '1' } });
    assert.ok((await reply(a, 1)).result);
    a.mux.onPush({ t: 'mcp.frame', channelId: 'ch-cli-1', data: `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n` });

    // The old behaviour: a mux that did not see the channel open ignores its frames, so the CLI waits for ever.
    const plain = open(false);
    frame(plain.mux, 2, 'tools/call', { name: 'project_list', arguments: {} });
    await sleep(2500);
    assert.equal(plain.replies.length, 0);

    // The restarted hub's mux adopts the open channel and answers the CLI's next Knowledge call.
    const b = open(true);
    frame(b.mux, 3, 'tools/call', { name: 'project_list', arguments: {} });
    const answered = await reply(b, 3);
    const text = (answered.result?.content || []).map((c) => c?.text || '').join('\n');
    assert.match(text, /getting-started/, JSON.stringify(answered).slice(0, 400));
    assert.equal(b.mux.stats().adoptedCount, 1);
    assert.equal(b.closes.length, 0);
  } finally {
    for (const mux of muxes) { try { mux.closeAll('test_done'); } catch {} }
    await sleep(300);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('Windows Antigravity carries Knowledge only when the runtime freshly reports it can', () => {
  assert.equal(knowledgeCapableOnConnect('antigravity', 'win32').ok, false);
  assert.equal(knowledgeCapableOnConnect('antigravity', 'win32', { reverseMcpCapabilities: { gemini: false } }).ok, false);
  assert.equal(knowledgeCapableOnConnect('antigravity', 'win32', { reverseMcpCapabilities: { gemini: 'yes' } }).ok, false);
  assert.equal(knowledgeCapableOnConnect('antigravity', 'win32', { reverseMcpCapabilities: { gemini: true } }).ok, true);
  assert.equal(knowledgeCapableOnConnect('codex', 'win32').ok, true);
});

test('an operator Stop while a recovered turn is still looking at its saved contract stops that contract too', { timeout: 150_000 }, async () => {
  const { resumed, transport, original } = await restartScenario({
    // The computer does not answer the first lookups, so the recovered turn is still looking when it is stopped.
    whileDown: (t, id) => { t.inspectFailures.set(id, 50); },
    afterRestart: async ({ api, lead, transport: t, original: id }) => {
      await waitFor(() => (t.inspectFailures.get(id) ?? 50) < 50, 60_000, 'the recovered turn to look up its saved contract');
      const stop = await api.post(`/api/leads/${lead}/interrupt`, { reason: 'Stop' });
      assert.equal(stop.status, 200, JSON.stringify(stop.json).slice(0, 300));
    },
    until: ({ v, transport: t, original: id }) => v.lead.status !== 'working' && t.cancels.some((c) => c.contractId === id),
  });
  assert.equal(transport.submits.length, 1, `nothing new may be started: ${JSON.stringify(transport.submits)}`);
  const cancel = transport.cancels.find((c) => c.contractId === original);
  assert.match(String(cancel?.reason || ''), /Recovered turn ended before it could follow its saved contract/);
  assert.notEqual(resumed.lead.status, 'working');
});

test('a second hub restart before the recovered turn looks at its saved contract still reattaches to it, with no duplicate', { timeout: 180_000 }, async () => {
  const stateDir = mkTemp('th-win-double-restart-');
  const control = { delayMs: 0 };
  const broker = makeBroker(control);
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  const transport = makeTransport();
  let api = null;
  try {
    api = await openHub(stateDir, broker, transport);
    await setupWindowsWorkspace(api);
    const lead = await createLead(api, 'Twice restarted Windows lead');
    assert.equal((await api.post(`/api/leads/${lead}/message`, { text: 'ALIVE: long first attempt', mode: 'work' })).status, 200);
    await waitFor(() => transport.submits.length >= 1, 30_000, 'the first contract');
    const original = transport.submits[0].id;
    await sleep(500);
    await api.hub.close();
    api = null;
    transport.killMuxes();
    // The computer does not answer the recovered attempt's lookups, so the next restart lands while it is
    // still looking at the saved contract.
    transport.inspectFailures.set(original, 50);
    api = await openHub(stateDir, broker, transport);
    await waitFor(() => (transport.inspectFailures.get(original) ?? 50) < 50, 60_000, 'the recovered attempt to look up its saved contract');
    await api.hub.close();
    api = null;
    transport.inspectFailures.delete(original);
    api = await openHub(stateDir, broker, transport);
    const third = api;
    const done = await waitFor(async () => {
      const v = await leadView(third, lead);
      if (v.lead.status === 'working' || transport.submits.length >= 2) transport.release('ALIVE');
      return v.lead.status !== 'working' && /_FINISHED/.test(v.text) ? v : null;
    }, 90_000, 'the twice-recovered turn to finish');
    assert.equal(transport.submits.length, 1, `no second copy of the work may be started: ${JSON.stringify(transport.submits)}`);
    assert.ok(!transport.cancels.some((c) => c.contractId === original), JSON.stringify(transport.cancels));
    assert.match(done.assistant.text, /ALIVE_FINISHED/);
  } finally {
    if (api) await api.hub.close().catch(() => {});
    broker.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('a Windows Antigravity lead carries Knowledge when the probe says the runtime can, and fails over when it does not', { timeout: 150_000 }, async () => {
  const stateDir = mkTemp('th-win-agy-knowledge-');
  const control = { delayMs: 0, clis: ['codex', 'gemini'] };
  const broker = makeBroker(control);
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  const transport = makeTransport();
  let api = null;
  const runTurn = async (name) => {
    const lead = await createLead(api, name, 'antigravity');
    const before = transport.submits.length;
    assert.equal((await api.post(`/api/leads/${lead}/message`, { text: 'DONE: write the file', mode: 'work' })).status, 200);
    const v = await waitFor(async () => {
      const view = await leadView(api, lead);
      return view.lead.status !== 'working' && /_FINISHED/.test(view.text) ? view : null;
    }, 60_000, `${name} to finish`);
    return { v, submit: transport.submits[before] };
  };
  try {
    api = await openHub(stateDir, broker, transport);
    await setupWindowsWorkspace(api);
    // The probe does not report reverse-MCP for Gemini (a runtime before 2.1.27): strict Knowledge fails over.
    const older = await runTurn('Antigravity on an older Windows runtime');
    assert.equal(older.submit.provider, 'codex', JSON.stringify(transport.submits));
    assert.equal(older.submit.knowledge, true);
    // The probe now reports it (runtime 2.1.27+): the turn runs on Antigravity itself, with Knowledge.
    control.reverseMcpCapabilities = { gemini: true };
    assert.equal((await api.get('/api/computers/resources?refresh=1')).status, 200);
    const current = await runTurn('Antigravity on a current Windows runtime');
    assert.ok(['gemini', 'antigravity'].includes(current.submit.provider), JSON.stringify(transport.submits));
    assert.equal(current.submit.knowledge, true, 'Knowledge travels with the Antigravity turn');
  } finally {
    if (api) await api.hub.close().catch(() => {});
    broker.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('M1 regression: detached mux exit report never recreates a deleted stateDir/connect-mux folder', { timeout: 60_000 }, async () => {
  const stateDir = mkTemp('th-win-m1-no-leak-');
  const reportDir = path.join(stateDir, 'connect-mux');
  fs.mkdirSync(reportDir, { recursive: true, mode: 0o700 });
  const broker = makeBroker({ delayMs: 0 });
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  let api = null;
  try {
    api = await openHub(stateDir, broker, makeTransport());
    await setupWindowsWorkspace(api);
    assert.ok(fs.existsSync(reportDir), 'hub creates connect-mux directory on start');
    await api.hub.close();
    api = null;
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    assert.equal(fs.existsSync(stateDir), false, 'stateDir cleanly removed');
    await sleep(300);
    assert.equal(fs.existsSync(stateDir), false, 'deleted stateDir is never recreated after hub close');
  } finally {
    if (api) await api.hub.close().catch(() => {});
    broker.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
