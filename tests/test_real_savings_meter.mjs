import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { healthyResources } from './fixture-resources.mjs';
import { readHarnessState } from './fixture-state-path.mjs';

const execFileAsync = promisify(execFile);
const CLI_BIN = fileURLToPath(new URL('../bin/teharness.mjs', import.meta.url));

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('stopping a pending placement closes its HTTP request and preserves the stopped receipt', { timeout: 15000 }, async t => {
  const dir = makeTempDir('teharness-placement-stop-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let began, closed, response;
  const received = new Promise(resolve => { began = resolve; });
  const disconnected = new Promise(resolve => { closed = resolve; });
  const mock = http.createServer((req, res) => {
    if (req.url.endsWith('/place-worker')) {
      req.resume();
      response = res;
      res.once('close', closed);
      began();
    } else res.end(JSON.stringify({ ok: true, status: 'ready' }));
  });
  await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve));
  const hub = createHarnessServer({ host: '127.0.0.1', port: 0, stateDir: dir, execMode: 'preview',
    apiUrl: `http://127.0.0.1:${mock.address().port}/api/v1/teci`, teciApiEnabled: true,
    localLlmUrl: 'http://127.0.0.1:0', probeVersionsOnStart: false });
  try {
    const { url } = await hub.listen();
    const base = '/api/leads/lead-api';
    const submit = await jsonReq(url, base + '/dispatch-worker', 'POST', { kind: 'teci-api',
      title: 'Check JSON receipt schema', objective: 'Verify the receipt schema fields are valid JSON.', mode: 'READ' });
    assert.equal(submit.status, 201);
    const id = submit.json.worker.id;
    await received;
    const stop = await jsonReq(url, base + '/workers/' + id + '/stop', 'POST', { reason: 'Stop placement' });
    assert.equal(stop.status, 200);
    assert.equal(stop.json.worker.status, 'stopped');
    let timer;
    const wasClosed = await Promise.race([disconnected.then(() => true),
      new Promise(resolve => { timer = setTimeout(() => resolve(false), 1000); })]);
    clearTimeout(timer);
    response.end(JSON.stringify({ ok: true, offload: true, decision: 'offload', task_class: 'verify-draft' }));
    if (!wasClosed) await new Promise(resolve => setTimeout(resolve, 100));
    const state = (await jsonReq(url, '/api/state')).json;
    const worker = state.leads.find(l => l.id === 'lead-api').workers.find(w => w.id === id);
    assert.equal(worker.status, 'stopped');
    assert.equal(worker.receipt.stopped, true);
    assert.equal(worker.error, 'Stop placement');
    assert.equal(wasClosed, true);
    await hub.store.flush();
    const disk = JSON.parse(fs.readFileSync(hub.stateFile, 'utf8'));
    assert.equal(disk.leads.find(l => l.id === 'lead-api').workers.find(w => w.id === id).receipt.stopped, true);
  } finally {
    mock.closeAllConnections();
    await Promise.all([hub.close(), new Promise(resolve => mock.close(resolve))]);
  }
});

async function jsonReq(baseUrl, pathname, method = 'GET', body = null) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}

async function spawnLead(baseUrl, body) {
  const res = await jsonReq(baseUrl, '/api/leads', 'POST', body);
  assert.equal(res.status, 201, `spawn lead failed (${res.status}): ${res.text}`);
  assert.ok(res.json?.lead?.id, `spawn lead missing id: ${res.text}`);
  return res.json.lead;
}

async function waitForLeadReady(baseUrl, leadId, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await jsonReq(baseUrl, `/api/leads/${leadId}`);
    const lead = res.json?.lead;
    const last = lead?.messages?.[lead.messages.length - 1];
    if (lead && lead.status === 'ready' && last && last.role === 'assistant' && !last.streaming) {
      return lead;
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`Timed out waiting for lead ${leadId} to settle`);
}

function startMockTeciServer() {
  const state = {
    mode: 'ok', // 'ok' | 'fallback' | 'error503' | 'escalate'
    completeUsage: { prompt_tokens: 400, completion_tokens: 100, total_tokens: 500 },
    placeUsage: { prompt_tokens: 800, completion_tokens: 200, total_tokens: 1000 },
    calls: [],
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
      state.calls.push({ method: req.method, path: url.pathname, auth: req.headers.authorization || null, body });

      res.setHeader('content-type', 'application/json');

      if (req.method === 'GET' && url.pathname === '/api/v1/teci/health') {
        res.statusCode = 200;
        res.end(JSON.stringify({
          ok: true,
          status: 'ready',
          backend_mode: 'live_private_teci',
          live_backend_available: true,
        }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/v1/teci/complete') {
        if (state.mode === 'error503') {
          res.statusCode = 503;
          res.end(JSON.stringify({
            ok: false,
            fallback: false,
            error: { code: 'backend_unavailable', message: 'Mock backend busy' },
          }));
          return;
        }
        if (state.mode === 'escalate') {
          res.statusCode = 422;
          res.end(JSON.stringify({
            ok: false,
            escalate_frontier: true,
            fail_closed: true,
            markers: ['deploy'],
            error: { code: 'escalate_frontier', message: 'High-stakes request escalated.' },
          }));
          return;
        }
        res.statusCode = 200;
        res.end(JSON.stringify({
          ok: true,
          model: 'teci-1',
          tier: 'free-research-preview',
          price_usd: 0,
          backend_mode: 'live_private_teci',
          fallback: false,
          output: 'Mock hosted TECI completion output.',
          finish_reason: 'stop',
          usage: state.completeUsage,
        }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/v1/teci/place-worker') {
        if (state.mode === 'error503') {
          res.statusCode = 503;
          res.end(JSON.stringify({ ok: false, error: { code: 'backend_unavailable', message: 'Mock 503' } }));
          return;
        }
        if (state.mode === 'fallback') {
          res.statusCode = 200;
          res.end(JSON.stringify({
            ok: true,
            backend_mode: 'bounded_fallback',
            fallback: true,
            fallback_reason: 'backend_busy',
            decision: 'offload_teci',
            offload: true,
            fail_closed: false,
            preview_output: null,
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          }));
          return;
        }
        const previewAnswer = body.contract?.objective === 'What is 19 + 23?'
          ? '19 + 23 is 42.' : 'Mock hosted TECI place-worker verified answer.';
        res.statusCode = 200;
        res.end(JSON.stringify({
          ok: true,
          model: 'teci-1',
          tier: 'free-research-preview',
          price_usd: 0,
          backend_mode: 'live_private_teci',
          fallback: false,
          decision: 'offload_teci',
          offload: true,
          fail_closed: false,
          task_class: 'verify-draft',
          preview_output: body?.include_preview_completion ? previewAnswer : null,
          usage: state.placeUsage,
        }));
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: 'not_found' }));
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}/api/v1/teci`,
        state,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

test('fresh hub starts with honest zero savings metrics and preview turns never fake real dollars', async () => {
  const dir = makeTempDir('teharness-real-zero-');
  const hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    execMode: 'preview',
    localLlmUrl: 'http://127.0.0.1:9',
  });
  try {
    const { url } = await hub.listen();
    const st1 = await jsonReq(url, '/api/state');
    assert.equal(st1.status, 200);
    const m = st1.json.offloadPolicy.metrics;
    assert.equal(m.measured, true);
    assert.equal(m.totalContracts, 0);
    assert.equal(m.offloadedContracts, 0);
    assert.equal(m.frontierContracts, 0);
    assert.equal(m.offloadPct, 0);
    assert.equal(m.dollarsSavedToday, 0);
    assert.equal(m.frontierTokensSavedK, 0);
    assert.equal(m.frontierTokensSavedM, 0);
    assert.equal(m.quotaMultiplierX, 1);
    assert.equal(m.liveTeciCalls, 0);
    assert.equal(m.liveTeciHits, 0);
    assert.equal(m.fallbackCalls, 0);
    assert.equal(m.kvSpeedupX, null);
    assert.equal(m.avgTreeSavingsX, null);
    assert.equal(st1.json.savings.savedUsd, 0);
    for (const tc of st1.json.offloadPolicy.taskClasses) {
      assert.equal(tc.n, 0, `expected taskClass ${tc.id} n === 0`);
    }
    for (const lead of st1.json.leads) {
      assert.equal(lead.offloadPct, 0, `expected lead ${lead.id} offloadPct === 0`);
      assert.equal(lead.tokensSavedK, 0, `expected lead ${lead.id} tokensSavedK === 0`);
    }

    // Run a simulated preview turn -> must NOT inflate real savings meter.
    const msgRes = await jsonReq(url, '/api/leads/lead-api/message', 'POST', {
      text: 'Verify JSON schema syntax for a compact payload.',
      mode: 'READ',
    });
    assert.equal(msgRes.status, 200);
    await waitForLeadReady(url, 'lead-api');

    const st2 = await jsonReq(url, '/api/state');
    assert.equal(st2.json.offloadPolicy.metrics.dollarsSavedToday, 0);
    assert.equal(st2.json.offloadPolicy.metrics.totalContracts, 0);
    assert.equal(st2.json.offloadPolicy.metrics.offloadedContracts, 0);
    assert.equal(st2.json.offloadPolicy.metrics.frontierTokensSavedK, 0);
  } finally {
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

for (const previewTurns of [0, 1, 5]) {
  test(`migrates the legacy demo after ${previewTurns} C3 Preview turns without fabricating measured usage`, async (t) => {
    const dir = makeTempDir('teharness-real-migrate-');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const options = {
      host: '127.0.0.1', port: 0, stateDir: dir, execMode: 'preview',
      localLlmUrl: 'http://127.0.0.1:9', apiUrl: 'http://127.0.0.1:9', readResources: healthyResources,
    };
    await createHarnessServer(options).close();
    const statePath = path.join(dir, 'harness-state.json');
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));

    // The installed C3 preview writer adds one contract per finished turn.
    const previewReplies = Array.from({ length: previewTurns }, (_, index) => ({
      id: `preview-reply-${index + 1}`, role: 'assistant', text: 'Preview result',
    }));
    const previewLead = {
      id: 'fixture-preview', name: 'Preview history', provider: 'codex', status: 'ready', workers: [],
      totalTurns: previewTurns, offloadedTurns: 0, offloadPct: 48, tokensSavedK: 420,
      messages: previewReplies,
    };
    const liveLead = {
      id: 'fixture-live', name: 'Separate live history', provider: 'codex', status: 'ready', workers: [],
      totalTurns: 1, offloadedTurns: 0, offloadPct: 0, tokensUsed: 21, cliTokensIn: 15, cliTokensOut: 6,
      messages: [{ id: 'live-reply', role: 'assistant', text: 'Retained live result', usage: { inputTokens: 15, outputTokens: 6 } }],
    };
    Object.assign(raw, {
      activeLeadId: previewLead.id, sideLeadIds: [], leads: [previewLead, liveLead],
      savings: { savedUsd: 18.42, cliTokensIn: 15, cliTokensOut: 6 },
    });
    raw.offloadPolicy.apiPricePerMillionUsd = 0.05;
    raw.offloadPolicy.taskClasses[0].n = 407;
    raw.offloadPolicy.metrics = {
      totalContracts: 1269 + previewTurns,
      offloadedContracts: 532,
      frontierContracts: 737 + previewTurns,
      offloadPct: 41.9,
      frontierTokensSavedM: 14.8,
      dollarsSavedToday: 18.42,
      quotaMultiplierX: 1.72,
      kvSpeedupX: 28.6,
      avgTreeSavingsX: 1.82,
    };
    fs.writeFileSync(statePath, JSON.stringify(raw));
    if (previewTurns) {
      const events = previewReplies.map(reply => JSON.stringify({
        at: new Date().toISOString(), type: 'lead_turn_finished', leadId: previewLead.id,
        turnId: reply.id, status: 'finished', execMode: 'preview',
      }));
      fs.writeFileSync(path.join(dir, 'events.jsonl'), events.join('\n') + '\n');
    }

    function checkState(state) {
      const m = state.offloadPolicy.metrics;
      assert.equal(m.measured, true);
      for (const key of ['totalContracts', 'offloadedContracts', 'frontierContracts', 'offloadPct',
        'dollarsSavedToday', 'frontierTokensSavedK', 'frontierTokensSavedM']) {
        assert.equal(m[key], 0, key);
      }
      assert.equal(m.quotaMultiplierX, 1);
      assert.equal(m.kvSpeedupX, null);
      assert.equal(state.offloadPolicy.apiPricePerMillionUsd, 0);
      assert.equal(state.offloadPolicy.taskClasses[0].n, 0);
      assert.equal(state.leads[0].totalTurns, 0);
      assert.equal(state.leads[0].offloadPct, 0);
      assert.equal(state.leads[0].tokensSavedK, 0);
      assert.equal(state.leads[0].messages.length, previewTurns);
      assert.equal(state.leads[1].totalTurns, 1);
      assert.deepEqual(state.leads[1].messages[0].usage, liveLead.messages[0].usage);
      assert.equal(state.savings.cliTokensIn, 15);
      assert.equal(state.savings.cliTokensOut, 6);
    }

    const hub = createHarnessServer(options);
    try {
      const { url } = await hub.listen();
      const initial = await jsonReq(url, '/api/state');
      assert.equal(initial.status, 200);
      checkState(initial.json);
      const saved = await jsonReq(url, '/api/settings', 'POST', { uiTheme: 'light' });
      assert.equal(saved.status, 200);
      checkState(readHarnessState(dir));
    } finally {
      await hub.close();
    }
  });
}

test('measures retained C3 offload totals without discarding rollback fields after a settings save', async (t) => {
  const dir = makeTempDir('teharness-c3-metrics-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const options = {
    host: '127.0.0.1', port: 0, stateDir: dir, execMode: 'preview',
    localLlmUrl: 'http://127.0.0.1:9', apiUrl: 'http://127.0.0.1:9', readResources: healthyResources,
  };
  await createHarnessServer(options).close();
  const statePath = path.join(dir, 'harness-state.json');
  const seed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  // The zero-initialized collector from 20261202T032756Z produced these
  // counters and the two confirmed hosted receipts. C3 retained them.
  const retained = {
    totalTurns: 16, totalContracts: 16, offloadedContracts: 2, localContracts: 14,
    frontierContracts: 14, failClosedContracts: 5, offloadPct: 12.5,
    cliTokensIn: 124466, cliTokensOut: 1017580, cliTokensCached: 131470140,
    apiTokensIn: 74, apiTokensOut: 32, savedTokensK: 0.106, avgApiLatencyMs: 7513, lastApiLatencyMs: 7594,
  };
  const receipts = [7431, 7594].map((apiLatencyMs, index) => ({
    id: `fixture-receipt-${index + 1}`, offloaded: true, tokensIn: 37, tokensOut: 16, apiLatencyMs, savedTokensK: 0.053,
  }));
  const messages = receipts.map((contract, index) => ({
    id: `fixture-reply-${index + 1}`, role: 'assistant', text: 'Retained hosted result', contract,
  }));
  Object.assign(seed, {
    activeLeadId: 'fixture-lead', sideLeadIds: [],
    leads: [{ id: 'fixture-lead', name: 'Retained history', provider: 'codex', status: 'ready', messages, workers: [] }],
  });
  seed.offloadPolicy.metrics = retained;
  seed.offloadPolicy.taskClasses[0].n = 16;
  fs.writeFileSync(statePath, JSON.stringify(seed));

  function checkMetrics(state) {
    const metrics = state.offloadPolicy.metrics;
    for (const [field, value] of Object.entries(retained)) assert.equal(metrics[field], value, field);
    assert.equal(metrics.measured, true);
    assert.equal(metrics.frontierTokensTotal, 1142046);
    assert.equal(metrics.teciTokensIn, 74);
    assert.equal(metrics.teciTokensOut, 32);
    assert.equal(metrics.frontierTokensSavedK, 0.106);
    assert.equal(metrics.frontierTokensSavedM, 0.000106);
    assert.equal(state.offloadPolicy.taskClasses[0].n, 16);
    assert.deepEqual(state.leads[0].messages.map(message => message.contract), receipts);
  }

  for (const restart of [false, true]) {
    const hub = createHarnessServer(options);
    try {
      const { url } = await hub.listen();
      checkMetrics((await jsonReq(url, '/api/state')).json);
      if (!restart) {
        const saved = await jsonReq(url, '/api/settings', 'POST', { uiTheme: 'light' });
        assert.equal(saved.status, 200);
        checkMetrics((await jsonReq(url, '/api/state')).json);
        checkMetrics(readHarnessState(dir));
      }
    } finally {
      await hub.close();
    }
  }
});

test('real frontier turn, keyless hosted TECI hits (/complete, /place-worker, dispatch-worker), fallback $0, and UTC rollover', async () => {
  const dir = makeTempDir('teharness-real-live-');
  const mock = await startMockTeciServer();
  const hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    execMode: 'live-cli',
    readResources: healthyResources,
    apiUrl: mock.url,
    teciApiEnabled: true,
    localLlmUrl: 'http://127.0.0.1:9',
  });
  try {
    const { url } = await hub.listen();

    // Fresh live-cli hub starts clean with 0 leads; spawn our explicit leads.
    const teciLeadSpawned = await spawnLead(url, { name: 'TECI Live Lead', provider: 'teci', mode: 'READ' });
    const apiLeadSpawned = await spawnLead(url, { name: 'Frontier API Lead', provider: 'antigravity', mode: 'READ' });
    const teciLeadId = teciLeadSpawned.id;
    const apiLeadId = apiLeadSpawned.id;

    // 1. Probe keyless hosted preview health -> reports 'free-tier' without needing any API key!
    const probe = await hub.apiClient.probeRemoteHealth();
    assert.equal(probe.reachable, true);
    assert.equal(hub.apiClient.getApiStatus(), 'free-tier');

    // 2. Frontier CLI turn -> $0.00 saved, 0% offloaded, frontierContracts === 1, frontierTokensTotal === 2000.
    hub.recordRealOffloadOutcome({
      offloaded: false,
      fallback: false,
      cliUsage: { inputTokens: 1500, outputTokens: 500, totalTokens: 2000 },
      taskClass: 'multi-file',
    });
    let st = await jsonReq(url, '/api/state');
    let m = st.json.offloadPolicy.metrics;
    assert.equal(m.totalContracts, 1);
    assert.equal(m.frontierContracts, 1);
    assert.equal(m.offloadedContracts, 0);
    assert.equal(m.offloadPct, 0);
    assert.equal(m.dollarsSavedToday, 0);
    assert.equal(m.frontierTokensTotal, 2000);
    assert.equal(m.quotaMultiplierX, 1);

    // 3. Real hosted TECI /complete turn on teci lead (500 tokens @ $9/M = $0.0045, keyless!).
    const rComplete = await jsonReq(url, `/api/leads/${teciLeadId}/message`, 'POST', {
      text: 'Summarize what 2 + 2 equals in JSON.',
      mode: 'READ',
    });
    assert.equal(rComplete.status, 200);
    const teciLead = await waitForLeadReady(url, teciLeadId);
    const lastTeciMsg = teciLead.messages[teciLead.messages.length - 1];
    assert.match(lastTeciMsg.text, /Mock hosted TECI completion output/);
    assert.equal(teciLead.offloadPct, 100);
    assert.equal(teciLead.tokensSavedK, 0.5);

    st = await jsonReq(url, '/api/state');
    m = st.json.offloadPolicy.metrics;
    assert.equal(m.totalContracts, 2);
    assert.equal(m.offloadedContracts, 1);
    assert.equal(m.offloadPct, 50);
    assert.equal(m.liveTeciCalls, 1);
    assert.equal(m.liveTeciHits, 1);
    assert.equal(m.fallbackCalls, 0);
    assert.equal(m.teciTokensIn, 400);
    assert.equal(m.teciTokensOut, 100);
    assert.equal(m.frontierTokensSavedK, 0.5);
    // Default flagship frontier basket ($8/M in, $35/M out, TECI = $0 free):
    // Frontier turn: 1500*$8/M + 500*$35/M = $0.0295 spent; TECI hit: 400*$8/M + 100*$35/M = $0.0067 saved.
    assert.equal(m.dollarsSavedToday, 0.0067);
    assert.equal(m.quotaMultiplierX, 1.23); // (0.0295 + 0.0067) / 0.0295

    // Verify keyless call sent NO Authorization header.
    const completeCall = mock.state.calls.find((c) => c.path === '/api/v1/teci/complete');
    assert.ok(completeCall);
    assert.equal(completeCall.auth, null);

    // 4. Real hosted TECI dispatch-worker (kind: 'teci') -> hits /place-worker (1000 tokens -> +$0.0090 = $0.0135).
    const dwRes = await jsonReq(url, `/api/leads/${apiLeadId}/dispatch-worker`, 'POST', {
      kind: 'teci',
      title: 'Check JSON receipt schema',
      objective: 'Verify the receipt schema fields are valid JSON.',
      mode: 'READ',
    });
    assert.equal(dwRes.status, 201);
    assert.equal(dwRes.json.worker.status, 'done');
    assert.equal(dwRes.json.worker.placement, 'teci');
    assert.equal(dwRes.json.worker.receipt.savedTokensK, 1);

    st = await jsonReq(url, '/api/state');
    m = st.json.offloadPolicy.metrics;
    assert.equal(m.totalContracts, 3);
    assert.equal(m.offloadedContracts, 2);
    assert.equal(m.liveTeciHits, 2);
    assert.equal(m.teciTokensIn, 1200);
    assert.equal(m.teciTokensOut, 300);
    assert.equal(m.frontierTokensSavedK, 1.5);
    // Antigravity/Neon ($2.50/M in, $15/M out): 800*$2.50/M + 200*$15/M = +$0.0050 -> $0.0117 total.
    assert.equal(m.dollarsSavedToday, 0.0117);
    assert.equal(m.quotaMultiplierX, 1.4); // (0.0295 + 0.0117) / 0.0295

    // 5. Real checkable live-turn offload on frontier lead -> hits /place-worker directly (+1000 tok -> $0.0225).
    const saver = await jsonReq(url, '/api/tx', 'POST', { preset: 'saver' });
    assert.equal(saver.json.activationLayer.preset, 'saver');
    const rOffload = await jsonReq(url, `/api/leads/${apiLeadId}/message`, 'POST', {
      text: 'Could you please add 19 and 23? Return only the number.',
      mode: 'READ',
    });
    assert.equal(rOffload.status, 200);
    const apiLead = await waitForLeadReady(url, apiLeadId);
    assert.equal(apiLead.messages.at(-1).text, '42');

    st = await jsonReq(url, '/api/state');
    m = st.json.offloadPolicy.metrics;
    assert.equal(m.totalContracts, 4);
    assert.equal(m.offloadedContracts, 3);
    assert.equal(m.offloadPct, 75);
    assert.equal(m.liveTeciHits, 3);
    assert.equal(m.frontierTokensSavedK, 2.5);
    assert.equal(m.dollarsSavedToday, 0.0167);

    // 6. Fallback & 503 error -> MUST add $0.00 and 0 saved tokens while incrementing fallbackCalls!
    mock.state.mode = 'fallback';
    const dwFb = await jsonReq(url, `/api/leads/${apiLeadId}/dispatch-worker`, 'POST', {
      kind: 'teci',
      title: 'Fallback check',
      objective: 'Verify fallback behavior when backend is busy.',
      mode: 'READ',
    });
    assert.equal(dwFb.status, 201);
    assert.equal(dwFb.json.worker.status, 'failed');

    mock.state.mode = 'error503';
    // TECI never answers twice in a row in one conversation (anti-loop rule), so the
    // 503 check uses a fresh TECI conversation.
    const teci503LeadId = (await spawnLead(url, { name: 'TECI 503 Lead', provider: 'teci', mode: 'READ' })).id;
    const r503 = await jsonReq(url, `/api/leads/${teci503LeadId}/message`, 'POST', {
      text: 'Check 503 handling.',
      mode: 'READ',
    });
    assert.equal(r503.status, 200);
    await waitForLeadReady(url, teci503LeadId);

    st = await jsonReq(url, '/api/state');
    m = st.json.offloadPolicy.metrics;
    assert.equal(m.fallbackCalls, 2);
    assert.equal(m.liveTeciHits, 3);
    assert.equal(m.offloadedContracts, 3);
    assert.equal(m.frontierTokensSavedK, 2.5);
    assert.equal(m.dollarsSavedToday, 0.0167);

    // 7. UTC daily rollover resets dollarsSavedToday cleanly on a new UTC date.
    const nextDayMs = Date.now() + 2 * 24 * 3600 * 1000;
    const rolled = hub.ensureRealMetrics(nextDayMs);
    assert.equal(rolled.dollarsSavedToday, 0);
    assert.equal(rolled.dayKey, new Date(nextDayMs).toISOString().slice(0, 10));
  } finally {
    await hub.close();
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('real measured savings counters & multi-lead aggregation persist identically across server restarts', async () => {
  const dir = makeTempDir('teharness-real-restart-');
  const mock = await startMockTeciServer();
  let snapshotBeforeRestart = null;
  let leadsBeforeRestart = null;
  let savingsBeforeRestart = null;
  let apiLeadId = null;
  let dagLeadId = null;
  let teciLeadId = null;

  try {
    // --- Boot 1: accumulate real multi-lead frontier + hosted TECI + fallback metrics ---
    const hub1 = createHarnessServer({
      host: '127.0.0.1',
      port: 0,
      stateDir: dir,
      execMode: 'live-cli',
      readResources: healthyResources,
      apiUrl: mock.url,
      teciApiEnabled: true,
      localLlmUrl: 'http://127.0.0.1:9',
      probeVersionsOnStart: false,
    });
    try {
      const { url } = await hub1.listen();
      apiLeadId = (await spawnLead(url, { name: 'Lead A', provider: 'antigravity', mode: 'READ' })).id;
      dagLeadId = (await spawnLead(url, { name: 'Lead B', provider: 'codex', mode: 'READ' })).id;
      teciLeadId = (await spawnLead(url, { name: 'Lead C', provider: 'teci', mode: 'READ' })).id;

      // Lead A: 1 frontier turn (2000 tok) + 1 hosted TECI dispatch-worker (1000 tok)
      hub1.recordRealOffloadOutcome({
        offloaded: false,
        fallback: false,
        cliUsage: { inputTokens: 1500, outputTokens: 500, totalTokens: 2000 },
        taskClass: 'multi-file',
      });
      const dw1 = await jsonReq(url, `/api/leads/${apiLeadId}/dispatch-worker`, 'POST', {
        kind: 'teci',
        title: 'Multi-lead offload worker A',
        objective: 'Validate schema fields cleanly.',
        mode: 'READ',
      });
      assert.equal(dw1.status, 201);

      // Lead B: 1 checkable live-turn offload (1000 tok)
      const msgB = await jsonReq(url, `/api/leads/${dagLeadId}/message`, 'POST', {
        text: 'Verify whether 29 is prime and return JSON.',
        mode: 'READ',
      });
      assert.equal(msgB.status, 200);
      await waitForLeadReady(url, dagLeadId);

      // Lead C: 1 hosted TECI /complete hit (500 tok) + 1 fallback (503 -> $0.00)
      const msgC1 = await jsonReq(url, `/api/leads/${teciLeadId}/message`, 'POST', {
        text: 'Compute 11 * 13 in JSON.',
        mode: 'READ',
      });
      assert.equal(msgC1.status, 200);
      await waitForLeadReady(url, teciLeadId);

      mock.state.mode = 'error503';
      // A fresh TECI conversation: TECI never answers twice in a row in one conversation (anti-loop rule).
      const teci503LeadId = (await spawnLead(url, { name: 'Lead C 503', provider: 'teci', mode: 'READ' })).id;
      const msgC2 = await jsonReq(url, `/api/leads/${teci503LeadId}/message`, 'POST', {
        text: 'Trigger 503 fallback.',
        mode: 'READ',
      });
      assert.equal(msgC2.status, 200);
      await waitForLeadReady(url, teci503LeadId);
      mock.state.mode = 'ok';

      const stBefore = await jsonReq(url, '/api/state');
      snapshotBeforeRestart = structuredClone(stBefore.json.offloadPolicy.metrics);
      savingsBeforeRestart = structuredClone(stBefore.json.savings);
      leadsBeforeRestart = Object.fromEntries(
        [apiLeadId, dagLeadId, teciLeadId].map((id) => {
          const l = stBefore.json.leads.find((x) => x.id === id);
          return [id, {
            totalTurns: l.totalTurns,
            offloadedTurns: l.offloadedTurns,
            offloadPct: l.offloadPct,
            tokensSavedK: l.tokensSavedK,
            tokensUsed: l.tokensUsed,
          }];
        })
      );

      assert.equal(snapshotBeforeRestart.measured, true);
      assert.equal(snapshotBeforeRestart.totalContracts, 4);
      assert.equal(snapshotBeforeRestart.offloadedContracts, 3);
      assert.equal(snapshotBeforeRestart.frontierContracts, 1);
      assert.equal(snapshotBeforeRestart.liveTeciHits, 3);
      assert.equal(snapshotBeforeRestart.fallbackCalls, 1);
      assert.equal(snapshotBeforeRestart.teciTokensIn, 2000);
      assert.equal(snapshotBeforeRestart.teciTokensOut, 500);
      assert.equal(snapshotBeforeRestart.frontierTokensTotal, 2000);
      // Lead A (Neon: +$0.0050) + Lead B (Codex Sol $5/$20: +$0.0080) + Lead C (Default flagship $8/$35: +$0.0067) = $0.0197
      assert.equal(snapshotBeforeRestart.dollarsSavedToday, 0.0197);
      assert.equal(snapshotBeforeRestart.offloadPct, 75);
      assert.equal(snapshotBeforeRestart.quotaMultiplierX, 1.67);
    } finally {
      await hub1.close();
    }

    // --- Boot 2: fresh server instance on the exact same stateDir ---
    const hub2 = createHarnessServer({
      host: '127.0.0.1',
      port: 0,
      stateDir: dir,
      execMode: 'live-cli',
      readResources: healthyResources,
      apiUrl: mock.url,
      teciApiEnabled: true,
      localLlmUrl: 'http://127.0.0.1:9',
      probeVersionsOnStart: false,
    });
    try {
      const { url } = await hub2.listen();
      const stAfter = await jsonReq(url, '/api/state');
      assert.equal(stAfter.status, 200);

      // Every single real metric & dayKey MUST survive restart 100% identically.
      assert.deepEqual(stAfter.json.offloadPolicy.metrics, snapshotBeforeRestart);
      assert.deepEqual(stAfter.json.savings, savingsBeforeRestart);

      for (const [id, expectedLead] of Object.entries(leadsBeforeRestart)) {
        const reloaded = stAfter.json.leads.find((x) => x.id === id);
        assert.ok(reloaded, `lead ${id} missing after restart`);
        assert.deepEqual({
          totalTurns: reloaded.totalTurns,
          offloadedTurns: reloaded.offloadedTurns,
          offloadPct: reloaded.offloadPct,
          tokensSavedK: reloaded.tokensSavedK,
          tokensUsed: reloaded.tokensUsed,
        }, expectedLead, `lead ${id} counters drifted on restart`);
      }

      // Accumulate one more real hosted TECI hit after restart -> builds cleanly on persisted totals.
      // Lead C's last answer came from TECI, so this hit uses a fresh TECI conversation (anti-loop rule).
      const teciAfterLeadId = (await spawnLead(url, { name: 'Lead C after restart', provider: 'teci', mode: 'READ' })).id;
      const msgAfter = await jsonReq(url, `/api/leads/${teciAfterLeadId}/message`, 'POST', {
        text: 'Compute 14 * 15 in JSON.',
        mode: 'READ',
      });
      assert.equal(msgAfter.status, 200);
      await waitForLeadReady(url, teciAfterLeadId);

      const stNext = await jsonReq(url, '/api/state');
      const m2 = stNext.json.offloadPolicy.metrics;
      assert.equal(m2.totalContracts, 5);
      assert.equal(m2.offloadedContracts, 4);
      assert.equal(m2.liveTeciHits, 4);
      assert.equal(m2.teciTokensIn, 2400);
      assert.equal(m2.teciTokensOut, 600);
      assert.equal(m2.dollarsSavedToday, 0.0264);
    } finally {
      await hub2.close();
    }
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('live-cli missing CLI binary and non-zero CLI exit return plain-English errors with zero stack traces and zero phantom savings', async () => {
  const dir = makeTempDir('teharness-real-cli-err-');
  const prevPath = process.env.PATH;
  try {
    // 1. Missing built-in CLI on PATH (empty PATH)
    process.env.PATH = '';
    const hub = createHarnessServer({
      host: '127.0.0.1',
      port: 0,
      stateDir: dir,
      execMode: 'live-cli',
      readResources: healthyResources,
      detectCliOnPath: (bin) => ({ bin, installed: bin !== 'agy' }),
      teciApiEnabled: false,
      localLlmUrl: 'http://127.0.0.1:9',
      probeVersionsOnStart: false,
    });
    try {
      const { url } = await hub.listen();
      const missingLead = await spawnLead(url, { name: 'Missing Binary Lead', provider: 'antigravity', mode: 'READ' });
      const missingRes = await jsonReq(url, `/api/leads/${missingLead.id}/message`, 'POST', {
        text: 'Run local check on missing binary.',
        mode: 'READ',
      });
      assert.equal(missingRes.status, 200);
      const leadMissing = await waitForLeadReady(url, missingLead.id);
      const lastMissing = leadMissing.messages[leadMissing.messages.length - 1];
      assert.equal(lastMissing.turnFailed, true);
      assert.equal(lastMissing.errorCode, 'cli_not_found');
      assert.match(lastMissing.text, /not installed on `PATH`|not found/i);
      assert.doesNotMatch(lastMissing.text, /\n\s+at\s+/);

      // Zero phantom contracts or savings recorded when CLI is missing.
      const st1 = await jsonReq(url, '/api/state');
      assert.equal(st1.json.offloadPolicy.metrics.totalContracts, 0);
      assert.equal(st1.json.offloadPolicy.metrics.frontierContracts, 0);
      assert.equal(st1.json.offloadPolicy.metrics.dollarsSavedToday, 0);

      // 2. Non-zero CLI exit via custom CLI provider using Node (restore PATH for spawning process.execPath)
      process.env.PATH = prevPath;
      const addCp = await jsonReq(url, '/api/telogins', 'POST', {
        action: 'add_custom_provider',
        kind: 'custom-cli',
        label: 'Failing Test CLI',
        command: process.execPath,
        argsTemplate: ['-e', 'console.error("simulated non-zero exit"); process.exit(2)'],
        model: 'test-cli',
      });
      assert.equal(addCp.status, 200, `add_custom_provider failed: ${addCp.text}`);
      const cpId = addCp.json?.result?.provider?.id || addCp.json?.provider?.id || addCp.json?.telogins?.customProviders?.[0]?.id;
      assert.ok(cpId, `missing custom provider id: ${addCp.text}`);

      const spawnRes = await jsonReq(url, '/api/leads', 'POST', {
        name: 'Failing CLI Lead',
        provider: 'custom',
        customProviderId: cpId,
        mode: 'READ',
      });
      assert.equal(spawnRes.status, 201, `spawn custom lead failed: ${spawnRes.text}`);
      const failLeadId = spawnRes.json.lead.id;

      const nzRes = await jsonReq(url, `/api/leads/${failLeadId}/message`, 'POST', {
        text: 'Trigger non-zero custom CLI exit.',
        mode: 'READ',
      });
      assert.equal(nzRes.status, 200);
      const leadNz = await waitForLeadReady(url, failLeadId);
      const lastNz = leadNz.messages[leadNz.messages.length - 1];
      assert.equal(lastNz.turnFailed, true);
      assert.equal(lastNz.errorCode, 'cli_nonzero_exit');
      assert.match(lastNz.text, /failed/i);
      assert.doesNotMatch(lastNz.text, /\n\s+at\s+/);

      // Still zero phantom contracts or dollars saved after non-zero exit!
      const st2 = await jsonReq(url, '/api/state');
      assert.equal(st2.json.offloadPolicy.metrics.totalContracts, 0);
      assert.equal(st2.json.offloadPolicy.metrics.dollarsSavedToday, 0);
    } finally {
      await hub.close();
    }
  } finally {
    process.env.PATH = prevPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fresh --live hub starts clean with 0 leads/workers, restarts without corrupt quarantine, and teharness run auto-spawns a lead', async () => {
  const dir = makeTempDir('teharness-test-clean-');
  const mock = await startMockTeciServer();
  try {
    // 1. Fresh live-cli hub MUST start with zero fake demo leads, zero fake running workers, and zero board notes.
    const hub1 = createHarnessServer({
      host: '127.0.0.1',
      port: 0,
      stateDir: dir,
      execMode: 'live-cli',
      readResources: healthyResources,
      apiUrl: mock.url,
      teciApiEnabled: true,
      localLlmUrl: 'http://127.0.0.1:9',
      probeVersionsOnStart: false,
    });
    try {
      const { url } = await hub1.listen();
      const st1 = await jsonReq(url, '/api/state');
      assert.equal(st1.status, 200);
      assert.equal(st1.json.execMode, 'live-cli');
      assert.deepEqual(st1.json.leads, []);
      assert.equal(st1.json.activeLeadId, null);
      assert.deepEqual(st1.json.sideLeadIds, []);
      assert.deepEqual(st1.json.board, []);
      assert.equal(st1.json.workspaces.length, 1);
      assert.equal(st1.json.workspaces[0].id, st1.json.defaultWorkspaceId);
      assert.equal(st1.json.workspaces[0].name, 'Personal');
      const runningWorkers = st1.json.leads.flatMap((l) => (l.workers || []).filter((w) => w.status === 'running'));
      assert.equal(runningWorkers.length, 0);
      assert.equal(st1.json.offloadPolicy.metrics.dollarsSavedToday, 0);
      assert.equal(st1.json.offloadPolicy.metrics.offloadPct, 0);
      assert.equal(st1.json.offloadPolicy.metrics.quotaMultiplierX, 1);
      assert.equal(st1.json.savings.savedUsd, 0);

      // Broadcast on a 0-lead hub returns a clean 400 error instead of broadcasting to 0 leads.
      const bc = await jsonReq(url, '/api/broadcast', 'POST', { text: 'Hello?' });
      assert.equal(bc.status, 400);
      assert.equal(bc.json.error, 'no_leads');
    } finally {
      await hub1.close();
    }

    // 2. Restarting that empty --live hub MUST reload cleanly with 0 leads and ZERO .corrupt-* quarantine files!
    const hub2 = createHarnessServer({
      host: '127.0.0.1',
      port: 0,
      stateDir: dir,
      execMode: 'live-cli',
      readResources: healthyResources,
      apiUrl: mock.url,
      teciApiEnabled: true,
      localLlmUrl: 'http://127.0.0.1:9',
      probeVersionsOnStart: false,
    });
    try {
      const { url } = await hub2.listen();
      const st2 = await jsonReq(url, '/api/state');
      assert.equal(st2.status, 200);
      assert.equal(st2.json.execMode, 'live-cli');
      assert.deepEqual(st2.json.leads, []);
      assert.equal(st2.json.activeLeadId, null);

      const stateFiles = fs.readdirSync(dir);
      const corruptFiles = stateFiles.filter((name) => name.includes('.corrupt-'));
      assert.deepEqual(corruptFiles, [], `unexpected corrupt quarantine files on empty live restart: ${corruptFiles.join(', ')}`);

      // Explicit --lead against an empty hub reports lead_not_found cleanly.
      await assert.rejects(
        () => execFileAsync(process.execPath, [CLI_BIN, 'run', 'Check missing lead', '--url', url, '--lead', 'nonexistent', '--json', '--timeout', '15']),
        (err) => {
          const parsed = JSON.parse(String(err.stdout || '{}'));
          assert.equal(parsed.ok, false);
          assert.equal(parsed.error, 'lead_not_found');
          assert.match(parsed.message, /No leads exist/i);
          return true;
        }
      );

      // 3. `teharness run` (without --lead) auto-spawns a fresh CLI Run lead cleanly on an empty --live hub!
      const { stdout } = await execFileAsync(
        process.execPath,
        [CLI_BIN, 'run', 'Summarize what 3 + 4 equals in JSON.', '--url', url, '--provider', 'teci', '--mode', 'ask', '--json', '--timeout', '15']
      );
      const result = JSON.parse(stdout);
      assert.equal(result.ok, true);
      assert.ok(result.leadId, 'expected auto-spawned leadId');
      assert.equal(result.provider, 'teci');
      assert.match(result.text, /Mock hosted TECI completion output/);

      const st3 = await jsonReq(url, '/api/state');
      assert.equal(st3.json.leads.length, 1);
      assert.equal(st3.json.activeLeadId, result.leadId);
      assert.equal(st3.json.leads[0].name, 'CLI Run');
    } finally {
      await hub2.close();
    }
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
