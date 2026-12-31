#!/usr/bin/env node
/**
 * Regressions for the 2026-12-20 three-guard failure recovery incident (fetch failed on post-boot
 * local-model replay, no automatic restart, and Doctor never launching):
 *   Guard 1: Local/custom model transport retries ride out transient connection errors (ECONNREFUSED,
 *            network unreachable, pre-output stream disconnects) with status & activity heartbeats.
 *   Guard 2: If in-turn retries exhaust on a transient failure, the hub queues a bounded deferred
 *            restart continuation; and active /goal leads resume cleanly even after interposed turns.
 *   Guard 3: Doctor immediately detects unrecovered failed leads (LEAD_TURN_FAILED), deterministically
 *            restarts recoverable leads within a strict cap, and launches Doctor escalation once per
 *            unhealed failure episode.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';

delete process.env.TEHARNESS_MCP_CONFIG;

const ROOT = path.resolve(process.env.TEH_ROOT || path.join(import.meta.dirname, '..'));
const { runTesoloApiTurn } = await import(path.join(ROOT, 'server/lib/tesolo-api-turn.mjs'));
const { formatTransportError, isRetryableTransportError } = await import(path.join(ROOT, 'server/lib/tesolo-loop-helpers.mjs'));
const { LOCAL_TRANSPORT_RETRY_DELAYS_MS, CUSTOM_API_TRANSPORT_RETRY_DELAYS_MS } = await import(path.join(ROOT, 'server/lib/tesolo-constants.mjs'));
const {
  isTransientTurnFailure,
  findUnrecoveredFailedLead,
} = await import(path.join(ROOT, 'server/lib/failed-turn-recovery.mjs'));
const { createDoctorEngine } = await import(path.join(ROOT, 'server/lib/doctor-engine.mjs'));
const { createHarnessServer } = await import(path.join(ROOT, 'server/teharness-server.mjs'));
const { healthyResources } = await import(path.join(ROOT, 'tests/fixture-resources.mjs'));

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teh-3guard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function until(probe, ms = 10_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const found = await probe();
    if (found) return found;
    await sleep(25);
  }
  throw new Error('Timed out waiting for fixture condition');
}

function sseBody(chunks) {
  return chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
}

function makeConnRefusedError() {
  return Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:19100'), { code: 'ECONNREFUSED' }),
  });
}

async function openHub(t, dir, extra = {}) {
  const srv = createHarnessServer({
    port: 0,
    host: '127.0.0.1',
    stateDir: path.join(dir, 'state'),
    defaultWorkspace: dir,
    execMode: 'live-cli',
    quiet: true,
    readResources: healthyResources,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: () => ({ installed: true }),
    resourceCheckIntervalMs: 50,
    ...extra,
  });
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await srv.close(); } };
  t.after(close);
  const { url } = await srv.listen();
  const api = async (urlPath, body, method = body ? 'POST' : 'GET') => {
    const res = await fetch(`${url}${urlPath}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };
  return { srv, url, api, close };
}

async function addLocalProvider(hub, { id = 'local-fixture', baseUrl }) {
  const added = await hub.api('/api/telogins', {
    action: 'add_custom_provider',
    id,
    kind: 'api-key',
    label: 'Fixture Local',
    preset: 'local',
    protocol: 'openai',
    baseUrl,
    model: 'fixture-model',
  });
  assert.ok(added.status < 300, JSON.stringify(added.json));
  return id;
}

async function createCustomLead(hub, { name = 'LocalLead', customProviderId = 'local-fixture', workspace }) {
  const created = await hub.api('/api/leads', {
    name,
    provider: 'custom',
    customProviderId,
    model: 'fixture-model',
    mode: 'ACT',
    ...(workspace ? { workspace } : {}),
  });
  assert.ok(created.status < 300, JSON.stringify(created.json));
  return created.json.lead.id;
}

test('Guard 1: local-model transport retry rides out multi-attempt ECONNREFUSED and reports status + activity', async (t) => {
  const dir = tempDir(t);
  assert.ok(LOCAL_TRANSPORT_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0) >= 60_000, 'Local transport retry budget must cover >= 60s boot/tunnel startup');
  assert.ok(CUSTOM_API_TRANSPORT_RETRY_DELAYS_MS.length >= 5);
  assert.equal(isRetryableTransportError(makeConnRefusedError()), true);
  assert.equal(formatTransportError(makeConnRefusedError()), 'fetch failed (ECONNREFUSED)');
  assert.equal(formatTransportError(new TypeError('fetch failed')), 'fetch failed');

  let calls = 0;
  let activities = 0;
  const statuses = [];
  const server = http.createServer((req, res) => {
    calls += 1;
    if (calls <= 4) { req.socket.destroy(); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(sseBody([
      { choices: [{ delta: { content: 'Recovered after tunnel came up.' }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { server.close(r); server.closeAllConnections(); server.unref(); }));

  const res = await runTesoloApiTurn({
    protocol: 'openai',
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    model: 'fixture-model',
    prompt: 'Continue work',
    cwd: dir,
    toolsEnabled: false,
    transportRetryDelaysMs: [10, 10, 10, 10, 10],
    onActivity: () => { activities += 1; },
    onStatus: (s) => statuses.push(s),
  });

  assert.equal(res.ok, true, res.error);
  assert.equal(res.text, 'Recovered after tunnel came up.');
  assert.equal(calls, 5);
  assert.ok(activities >= 4, `Expected >=4 activity ticks during retries, got ${activities}`);
  assert.ok(statuses.some((s) => /ECONN(RESET|REFUSED)/.test(s) && /retrying/i.test(s)), `Expected retry status with ECONNRESET/ECONNREFUSED, got: ${JSON.stringify(statuses)}`);

  // Exhausted retries against a closed port report the canonical fetch-failed shape.
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const closedPort = probe.address().port;
  await new Promise((r) => probe.close(r));
  const failed = await runTesoloApiTurn({
    protocol: 'openai',
    baseUrl: `http://127.0.0.1:${closedPort}`,
    model: 'fixture-model',
    prompt: 'Continue work',
    cwd: dir,
    toolsEnabled: false,
    transportRetryDelaysMs: [5, 5],
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.transientError, true);
  assert.equal(failed.errorCauseCode, 'ECONNREFUSED');
  assert.equal(failed.error, 'fetch failed (ECONNREFUSED)');
});

test('Guard 1: transport retry sleep cancels immediately on abort and retries pre-output stream disconnect', async (t) => {
  const dir = tempDir(t);
  const ctrl = new AbortController();
  let calls = 0;
  const t0 = Date.now();
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const closedPort = probe.address().port;
  await new Promise((r) => probe.close(r));
  setTimeout(() => ctrl.abort(), 30);
  const abortedRes = await runTesoloApiTurn({
    protocol: 'openai',
    baseUrl: `http://127.0.0.1:${closedPort}`,
    model: 'fixture-model',
    prompt: 'Abort me',
    cwd: dir,
    toolsEnabled: false,
    signal: ctrl.signal,
    transportRetryDelaysMs: [15_000],
  });
  assert.equal(abortedRes.ok, false);
  assert.ok(Date.now() - t0 < 1500, 'Abort must cancel transport retry backoff immediately');

  let streamCalls = 0;
  const server = http.createServer((req, res) => {
    streamCalls += 1;
    if (streamCalls === 1) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
      setTimeout(() => res.socket.destroy(), 10);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(sseBody([
      { choices: [{ delta: { content: 'Recovered after stream reset.' }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { server.close(r); server.closeAllConnections(); server.unref(); }));
  const streamRes = await runTesoloApiTurn({
    protocol: 'openai',
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    model: 'fixture-model',
    prompt: 'Stream disconnect test',
    cwd: dir,
    toolsEnabled: false,
    transportRetryDelaysMs: [10, 10],
  });
  assert.equal(streamRes.ok, true, streamRes.error);
  assert.equal(streamRes.text, 'Recovered after stream reset.');
  assert.equal(streamCalls, 2);
});

test('Guard 2A: hub automatically restarts a lead turn after Guard 1 exhausts transient fetch failures, and skips permanent errors', async (t) => {
  const dir = tempDir(t);
  assert.equal(isTransientTurnFailure({ errorCode: 'custom_api_failed', fallbackNote: 'fetch failed (ECONNREFUSED)', transientError: true }), true);
  assert.equal(isTransientTurnFailure({ errorCode: 'custom_api_failed', fallbackNote: 'HTTP 401: invalid_api_key', transientError: false }), false);
  assert.equal(isTransientTurnFailure({ errorCode: 'instance_detached', fallbackNote: 'This GPU is disconnected.', transientError: false }), false);
  assert.equal(isTransientTurnFailure({ errorCode: 'custom_api_failed', fallbackNote: 'fetch failed', refused: true }), false);

  let chatCount = 0;
  const fetchImpl = async (url) => {
    if (!String(url).endsWith('/chat/completions')) {
      return new Response(JSON.stringify({ ok: false }), { status: 404, headers: { 'content-type': 'application/json' } });
    }
    chatCount += 1;
    // Turn 1: initial + 1 Guard 1 retry = 2 chat calls fail -> Guard 2 auto-restarts -> chat call 3 succeeds!
    if (chatCount <= 2) throw makeConnRefusedError();
    return new Response(sseBody([
      { choices: [{ delta: { content: 'Succeeded after Guard 2 auto-restart.' }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const hub = await openHub(t, dir, {
    fetchImpl,
    transportRetryDelaysMs: [5],
    transientTurnRetryDelaysMs: [60, 120],
  });
  const cpId = await addLocalProvider(hub, { baseUrl: 'http://127.0.0.1:19100/v1' });
  const leadId = await createCustomLead(hub, { customProviderId: cpId, workspace: dir });

  const sent = await hub.api(`/api/leads/${leadId}/message`, { text: 'Run task after boot', mode: 'ACT' });
  assert.ok(sent.status < 300, JSON.stringify(sent.json));

  const recovered = await until(async () => {
    const st = await hub.api('/api/state');
    const lead = (st.json.leads || []).find((l) => l.id === leadId);
    const okMsg = (lead?.messages || []).find((m) => m.role === 'assistant' && !m.streaming && m.turnFailed === false && /Succeeded after Guard 2/.test(m.text || ''));
    return okMsg ? { lead, okMsg } : null;
  }, 8_000);

  const failedMsg = (recovered.lead.messages || []).find((m) => m.role === 'assistant' && m.turnFailed === true);
  assert.ok(failedMsg, 'Initial exhausted turn should be recorded before automatic restart');
  assert.ok(failedMsg.autoRetryScheduled, 'Failed turn should record autoRetryScheduled receipt');
  assert.equal(recovered.okMsg.resumedFromMessageId, failedMsg.id, 'Auto-restarted turn should link back via resumedFromMessageId');
  assert.equal(recovered.lead.messages.filter((m) => m.role === 'user').length, 1, 'Auto-restart must not duplicate user message');
  assert.equal(chatCount, 3);
});

test('Guard 2B: active harness /goal resumes cleanly after an interposed non-goal user message instead of stranding', async (t) => {
  const dir = tempDir(t);
  let releaseTurn1;
  const turn1Started = new Promise((r) => { releaseTurn1 = r; });
  let allowTurn1Finish;
  const turn1Gate = new Promise((r) => { allowTurn1Finish = r; });
  let chatStep = 0;

  const gatedFetch = async (url, init) => {
    if (!String(url).endsWith('/chat/completions')) {
      return new Response(JSON.stringify({ ok: false }), { status: 404, headers: { 'content-type': 'application/json' } });
    }
    chatStep += 1;
    const req = JSON.parse(init.body);
    const lastContent = String(req.messages?.at(-1)?.content || '');
    if (chatStep === 1) {
      releaseTurn1();
      await new Promise((resolve) => {
        const done = () => resolve();
        turn1Gate.then(done);
        init?.signal?.addEventListener("abort", done, { once: true });
      });
      if (init?.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      return new Response(sseBody([
        { choices: [{ delta: { content: 'Step 1 done.' }, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ]), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    if (/Relayed owner update/.test(lastContent)) {
      return new Response(sseBody([
        { choices: [{ delta: { content: 'Got the relayed owner update.' }, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ]), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    return new Response(sseBody([
      { choices: [{ delta: { content: 'Completed after interposed message.\n<!-- GOAL_ACHIEVED -->' }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const hub = await openHub(t, dir, { fetchImpl: gatedFetch, transportRetryDelaysMs: [5] });
  const cpId = await addLocalProvider(hub, { baseUrl: 'http://127.0.0.1:19100/v1' });
  const leadId = await createCustomLead(hub, { customProviderId: cpId, workspace: dir });

  const g = await hub.api(`/api/leads/${leadId}/goal`, { command: '/goal --harness Keep pushing until done' });
  assert.ok(g.status < 300, JSON.stringify(g.json));
  await turn1Started;

  // Steer with a normal (non-goalTurn) relayed message while goal turn 1 is running:
  // turn 1 is cancelled (so it never schedules turn 2), then the relayed message runs alone.
  // Without Guard 2B, lead.goal stays status="active" yet stranded forever.
  const rel = await hub.api(`/api/leads/${leadId}/message`, { text: 'Relayed owner update: shift work off host', mode: 'ACT' });
  assert.ok(rel.status < 300, JSON.stringify(rel.json));
  allowTurn1Finish();

  const achieved = await until(async () => {
    const st = await hub.api('/api/state');
    const lead = (st.json.leads || []).find((l) => l.id === leadId);
    return lead?.goal?.status === 'achieved' ? lead : null;
  }, 8_000);
  assert.equal(achieved.goal.status, 'achieved');
  assert.ok(chatStep >= 3, `Expected goal continuation after interposed message (chatStep=${chatStep})`);
});

test('Guard 3A & 3B: Doctor detects LEAD_TURN_FAILED and deterministically restarts recoverable failed leads', async () => {
  const nowIso = new Date().toISOString();
  const lead = {
    id: 'lead-failed-1',
    name: 'LocalLead',
    provider: 'custom',
    customProviderId: 'local-fixture',
    model: 'local-model',
    status: 'ready',
    queue: [],
    workers: [],
    asks: [],
    messages: [
      { id: 'u1', role: 'user', text: 'Continue work', at: nowIso },
      {
        id: 'a1',
        role: 'assistant',
        streaming: false,
        turnFailed: true,
        errorCode: 'custom_api_failed',
        transientError: true,
        resumedFromMessageId: 'a0',
        text: '**Local Model (Fixture) failed:** fetch failed (ECONNREFUSED)',
        at: nowIso,
        completedAt: nowIso,
      },
    ],
  };

  const info = findUnrecoveredFailedLead(lead, { hasLiveRun: false });
  assert.ok(info);
  assert.equal(info.alert, 'LEAD_TURN_FAILED:lead-failed-1@custom_api_failed');
  assert.equal(info.recoverable, true);

  const state = {
    execMode: 'live-cli',
    doctorPolicy: { enabled: true, autoHeal: true, autoEscalate: false, autoEscalateOnLeadFailure: true, watchdogIntervalMs: 120_000 },
    leads: [lead],
  };
  let recoveredCalls = 0;
  let escalations = 0;
  const teloginsStore = {
    getPublicSnapshot: () => ({
      accounts: [{ provider: 'claude', enabled: true, health: 'healthy' }],
      detectedClis: { claude: { installed: true, healthy: true } },
    }),
  };
  const store = { getHealth: () => ({ healthy: true }) };

  const engine = createDoctorEngine({
    getState: () => state,
    teloginsStore,
    store,
    apiClient: { telemetry: {} },
    getActiveRuns: () => new Map(),
    recoverFailedLead: async (f) => {
      recoveredCalls += 1;
      assert.equal(f.leadId, 'lead-failed-1');
      lead.messages[1].doctorRecoveredAt = new Date().toISOString();
      lead.queue.push({ id: 'q_doc_1', text: 'Continue work', resumeFromMessageId: f.messageId });
      return { ok: true, recovered: true };
    },
    runDoctorAgent: async () => {
      escalations += 1;
      return { ok: true, mode: 'live-cli', text: 'Escalated' };
    },
  });

  const snap = await engine.runDiagnostics({ trigger: 'lead-failure', forceJournal: true });
  assert.equal(recoveredCalls, 1, 'Doctor autoHeal must deterministically restart the recoverable failed lead');
  assert.equal(escalations, 0, 'Once deterministically recovered, escalation is not needed');
  assert.equal(snap.stats.totalRemediations, 1);
  assert.equal(snap.activeAlerts.some((a) => a.startsWith('LEAD_TURN_FAILED:')), false, 'Alert clears once lead is queued to restart');
});

test('Guard 3C: unhealed lead failure immediately wakes and launches Doctor escalation ONCE (deduplicated) end-to-end', async (t) => {
  const dir = tempDir(t);
  const doctorCalls = [];

  const fetchImpl = async (url) => {
    if (!String(url).endsWith('/chat/completions')) {
      return new Response(JSON.stringify({ ok: false }), { status: 404, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: 'internal server crash' }), {
      status: 500,
      headers: { 'content-type': 'application/json' },
    });
  };

  const hub = await openHub(t, dir, {
    fetchImpl,
    transportRetryDelaysMs: [5],
    transientTurnRetryDelaysMs: [20],
    doctorRunAgent: async ({ route, reason, alerts, prompt }) => {
      doctorCalls.push({ route, reason, alerts, prompt });
      return { ok: true, mode: 'live-cli', text: 'Root cause: local endpoint returned HTTP 500 internal server crash.' };
    },
  });

  await hub.api('/api/doctor/policy', { enabled: true, autoHeal: true, autoEscalate: false, autoEscalateOnLeadFailure: true, watchdogIntervalMs: 120_000 });
  const cpId = await addLocalProvider(hub, { baseUrl: 'http://127.0.0.1:19100/v1' });
  const leadId = await createCustomLead(hub, { name: 'FailingLead', customProviderId: cpId, workspace: dir });

  const sent = await hub.api(`/api/leads/${leadId}/message`, { text: 'Trigger unrecoverable 500', mode: 'ACT' });
  assert.ok(sent.status < 300, JSON.stringify(sent.json));

  const docSnap = await until(async () => {
    const d = await hub.api('/api/doctor');
    const doc = d.json.doctor || {};
    const hasAlert = (doc.activeAlerts || []).some((a) => a === `LEAD_TURN_FAILED:${leadId}@custom_api_failed`);
    const woke = (doc.stats?.totalWakes || 0) >= 1;
    return hasAlert && woke ? doc : null;
  }, 8_000);

  assert.ok(docSnap.activeAlerts.includes(`LEAD_TURN_FAILED:${leadId}@custom_api_failed`), JSON.stringify(docSnap.activeAlerts));
  assert.ok((docSnap.checks?.failedLeads || []).some((f) => f.leadId === leadId && f.errorCode === 'custom_api_failed'));
  assert.ok(docSnap.stats.totalWakes >= 1, 'Doctor must wake on unrecovered lead failure');
  assert.match(String(docSnap.lastWakeReason || ''), /FailingLead.*custom_api_failed/);

  const wakesBefore = docSnap.stats.totalWakes;
  const escCallsBefore = doctorCalls.length;
  await hub.api('/api/doctor/diagnose', {});
  const docAfter = (await hub.api('/api/doctor')).json.doctor;
  assert.equal(docAfter.stats.totalWakes, wakesBefore, 'Same failed message must not re-trigger Doctor wake');
  assert.equal(doctorCalls.length, escCallsBefore, 'Same failed message must not re-escalate Doctor');
});

test('Guard 3C (direct engine): Doctor launches escalation agent when a ready CLI route exists and posts board note', async () => {
  const nowIso = new Date().toISOString();
  const state = {
    execMode: 'live-cli',
    doctorPolicy: { enabled: true, autoHeal: true, autoEscalate: false, autoEscalateOnLeadFailure: true, watchdogIntervalMs: 120_000 },
    leads: [{
      id: 'lead-unhealed',
      name: 'LocalLead',
      provider: 'custom',
      model: 'local-fixture-1',
      status: 'ready',
      queue: [],
      workers: [],
      asks: [],
      messages: [
        { id: 'u1', role: 'user', text: 'Run check', at: nowIso },
        {
          id: 'a_fail',
          role: 'assistant',
          streaming: false,
          turnFailed: true,
          errorCode: 'custom_api_failed',
          transientError: true,
          doctorRecoveryAttempts: 2,
          text: '**Local Model (Fixture Local Model) failed:** fetch failed (ECONNREFUSED)',
          at: nowIso,
          completedAt: nowIso,
        },
      ],
    }],
  };

  const escalations = [];
  const boardNotes = [];
  const teloginsStore = {
    getPublicSnapshot: () => ({
      accounts: [{ provider: 'claude', enabled: true, health: 'healthy' }],
      detectedClis: { claude: { installed: true, healthy: true } },
    }),
  };
  const store = { getHealth: () => ({ healthy: true }) };
  const engine = createDoctorEngine({
    getState: () => state,
    teloginsStore,
    store,
    apiClient: { telemetry: {} },
    getActiveRuns: () => new Map(),
    recoverFailedLead: async () => ({ ok: false, skipped: true }),
    runDoctorAgent: async (req) => {
      escalations.push(req);
      return { ok: true, mode: 'live-cli', text: 'Diagnosed: local endpoint down after recovery cap exhausted.' };
    },
    onBoardNote: (note) => boardNotes.push(note),
  });

  const snap1 = await engine.runDiagnostics({ trigger: 'lead-failure', forceJournal: true });
  assert.equal(escalations.length, 1, 'Doctor escalation agent MUST launch once when failure is unhealed');
  assert.equal(snap1.stats.totalWakes, 1);
  assert.equal(snap1.stats.totalEscalations, 1);
  assert.match(escalations[0].prompt, /LEAD_TURN_FAILED:lead-unhealed@custom_api_failed/);
  assert.match(escalations[0].prompt, /Failed lead detail: LocalLead/);
  assert.ok(boardNotes.some((n) => n.tag === 'DOCTOR' && /LocalLead/.test(n.text)), 'Doctor must post escalation note to board');

  const snap2 = await engine.runDiagnostics({ trigger: 'watchdog', forceJournal: false });
  assert.equal(escalations.length, 1, 'Escalation must be deduplicated per leadId:messageId');
  assert.equal(snap2.stats.totalEscalations, 1);
});
