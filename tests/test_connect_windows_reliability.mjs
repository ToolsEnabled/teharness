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
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { createHarnessServer } from '../server/teharness-server.mjs';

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
  let seq = 0;
  const kindOf = (objective) => (['ALIVE', 'DEAD', 'SLOW', 'DONE'].find((k) => String(objective || '').includes(k)) || 'DONE');
  const running = (c) => ({ contractId: c.id, status: 'in_progress', revision: 1, execution: { status: 'running' } });
  const transport = {
    contracts,
    cancels,
    submits,
    forceKind: null,
    release(kind) { for (const c of contracts.values()) if (c.kind === kind) c.released = true; },
    async call(pairId, method, args = {}) {
      if (method === 'submit') {
        const kind = transport.forceKind || kindOf(args.contract?.objective);
        const id = `fc_${kind.toLowerCase()}_${++seq}`;
        const c = { id, kind, released: false };
        contracts.set(id, c);
        submits.push({ pairId, id, kind, provider: args.contract?.provider || null });
        return running(c);
      }
      const c = contracts.get(args.contractId);
      if (method === 'cancel') {
        cancels.push({ contractId: args.contractId, reason: args.reason });
        if (c) c.cancelled = true;
        return { contractId: args.contractId, status: 'cancelled', revision: 3 };
      }
      if (method === 'inspect') {
        if (!c) throw new Error('FLEET_V5_CONTRACT_NOT_FOUND');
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
  };
  return transport;
}

async function openHub(stateDir, broker, transport) {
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
  });
  const { url } = await hub.listen();
  const send = async (method, p, body) => {
    const r = await fetch(`${url}${p}`, {
      method,
      headers: { 'content-type': 'application/json', origin: url },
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
      return /Lead Doctor stopped this turn/.test(v.text) ? v : null;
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
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('delegated Connect workers stop at the turn limit with a remote cancel and end when the computer stops answering', { timeout: 180_000 }, async () => {
  const stateDir = mkTemp('th-win-worker-');
  const control = { delayMs: 0 };
  const broker = makeBroker(control);
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  const transport = makeTransport();
  let api = null;
  try {
    api = await openHub(stateDir, broker, transport);
    await setupWindowsWorkspace(api);
    const limits = await api.post('/api/settings', { turnTimeoutSec: 15, remoteFallbackSec: 1 });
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
    const slowWorker = await dispatch('SLOW: delegated build');
    const workerRow = async (id) => ((await api.get(`/api/leads/${lead}`)).json.lead.workers || []).find((w) => w.id === id);

    // Lost contact: ended after REMOTE_LEASE_MS + 5 s (remoteFallbackSec is 1 s), with a remote cancel.
    const dead = await waitFor(async () => {
      const w = await workerRow(deadWorker);
      return w && !['running', 'queued', 'starting'].includes(w.status) ? w : null;
    }, 90_000, 'the unreachable worker to end');
    assert.equal(dead.status, 'failed');
    assert.match(String(dead.error || ''), /did not answer/);
    assert.ok(Date.now() - startedAt < 58_000, 'lost contact must end the worker before any turn limit');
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
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('with Lead Doctor off and an Unlimited turn limit, a Connect turn still ends when its computer stops answering', { timeout: 120_000 }, async () => {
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
    }, 90_000, 'the unreachable turn to end');
    assert.match(ended.assistant.text, /did not answer/);
    assert.doesNotMatch(ended.text, /Lead Doctor stopped/);
    assert.ok(Date.now() - startedAt < 80_000);
    assert.ok(transport.cancels.some((c) => c.contractId.startsWith('fc_dead')), 'the unreachable contract must be cancelled');
  } finally {
    if (api) await api.hub.close().catch(() => {});
    broker.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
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
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

async function restartScenario({ whileDown }) {
  const stateDir = mkTemp('th-win-restart-');
  const control = { delayMs: 0 };
  const broker = makeBroker(control);
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  const transport = makeTransport();
  let first = null;
  let second = null;
  try {
    first = await openHub(stateDir, broker, transport);
    await setupWindowsWorkspace(first);
    const lead = await createLead(first, 'Restarted Windows lead');
    assert.equal((await first.post(`/api/leads/${lead}/message`, { text: 'ALIVE: long first attempt', mode: 'work' })).status, 200);
    await waitFor(() => transport.submits.length >= 1, 30_000, 'the first contract');
    const original = transport.submits[0].id;
    await sleep(500);
    await first.hub.close();
    first = null;
    const cancelsAtShutdown = transport.cancels.filter((c) => c.contractId === original).length;
    whileDown(transport, original);

    // The restarted hub learns about the Connect computer only after a slow broker answer.
    control.delayMs = 2500;
    second = await openHub(stateDir, broker, transport);
    const resumed = await waitFor(async () => {
      const v = await leadView(second, lead);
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
    fs.rmSync(stateDir, { recursive: true, force: true });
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
