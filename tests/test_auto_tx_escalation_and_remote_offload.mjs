import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createTeciApiClient } from '../server/lib/api-client.mjs';
import { classifyTaskPlacement, preflightContract } from '../server/lib/fx-contract.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { healthyResources } from './fixture-resources.mjs';

function makeLiveLayer(preset = 'auto') {
  return {
    preset,
    riskContext: 'standard',
    manualOverrideEnabled: false,
    units: [
      { id: 'act-fx-gate', kind: 'gate', provider: 'teci', a_u: 0.96, t_base: 0.25, t_wake: 0.25, state: 'AWAKE' },
      { id: 'act-local-codex', kind: 'local-cli', provider: 'codex', a_u: 0.58, t_base: 0.70, t_wake: 0.70, state: 'SLEEP' },
      { id: 'act-teci-api', kind: 'teci-api', provider: 'teci', a_u: 0.84, t_base: 0.54, t_wake: 0.54, state: 'AWAKE' },
    ],
  };
}

test('evaluateActivationLayer computes real local deltas for live local-cli and teci-api unit kinds', () => {
  const client = createTeciApiClient({ isTeciApiEnabled: () => true });
  const layer = makeLiveLayer('saver');
  client.evaluateActivationLayer(layer, {
    effort: 'high',
    providers: { codex: { quotaRemainingPct: 30 } },
  });
  const cdx = layer.units.find((u) => u.id === 'act-local-codex');
  const teci = layer.units.find((u) => u.id === 'act-teci-api');
  assert.equal(cdx.d_gamma, -0.02);
  assert.equal(cdx.d_quota, 0.08);
  assert.equal(cdx.d_preset, 0.14);
  assert.equal(cdx.t_wake, 0.9);
  assert.equal(teci.d_preset, -0.1);
  assert.equal(teci.t_wake, 0.44);
  assert.equal(teci.state, 'AWAKE');
});

test('escalate_frontier nudges local auto t(x) upward, transitions throttle tiers, relaxes on verified hits, and decays over idle time', () => {
  let fakeNow = Date.parse('2026-12-03T18:00:00Z');
  const client = createTeciApiClient({ isTeciApiEnabled: () => true, now: () => fakeNow });
  const layer = makeLiveLayer('auto');

  client.evaluateActivationLayer(layer, { effort: 'high', nowMs: fakeNow });
  assert.equal(client.getAutoTeciThrottleTier(layer, { nowMs: fakeNow }), 'full');
  const teci = layer.units.find((u) => u.id === 'act-teci-api');
  const cdx = layer.units.find((u) => u.id === 'act-local-codex');
  assert.equal(teci.t_wake, 0.54);

  // 3 escalations -> +0.09 (> 0.06 => strict-only)
  for (let i = 0; i < 3; i++) client.recordTeciEscalation(layer, { nowMs: fakeNow });
  client.evaluateActivationLayer(layer, { effort: 'high', nowMs: fakeNow });
  assert.equal(teci.d_escalate, 0.09);
  assert.equal(teci.t_wake, 0.63);
  assert.ok(cdx.d_escalate < 0, `expected frontier d_escalate < 0, got ${cdx.d_escalate}`);
  assert.equal(client.getAutoTeciThrottleTier(layer, { nowMs: fakeNow }), 'strict-only');

  // Verified TECI success relaxes by -0.02 -> 0.07
  client.recordTeciVerifiedSuccess(layer, { nowMs: fakeNow });
  client.evaluateActivationLayer(layer, { effort: 'high', nowMs: fakeNow });
  assert.equal(teci.d_escalate, 0.07);

  // Push to 0.18+ -> paused & SLEEP
  for (let i = 0; i < 5; i++) client.recordTeciEscalation(layer, { nowMs: fakeNow });
  client.evaluateActivationLayer(layer, { effort: 'high', nowMs: fakeNow });
  assert.ok(teci.d_escalate >= 0.18);
  assert.equal(teci.state, 'SLEEP');
  assert.equal(client.getAutoTeciThrottleTier(layer, { nowMs: fakeNow }), 'paused');

  // Idle decay over 60 min (-0.12) brings drift back below pause threshold and wakes TECI back up
  fakeNow += 60 * 60 * 1000;
  client.evaluateActivationLayer(layer, { effort: 'high', nowMs: fakeNow });
  assert.ok(teci.d_escalate <= 0.12);
  assert.equal(teci.state, 'AWAKE');

  // Saver preset ignores escalation drift
  const saverLayer = makeLiveLayer('saver');
  const ignored = client.recordTeciEscalation(saverLayer, { nowMs: fakeNow });
  assert.equal(ignored.applied, false);
});

test('READ self-contained analysis decouples benign release/deploy/token/auth words while keeping ACT and real secrets fail-closed', () => {
  const readDiff = 'Summarize this diff:\n--- a/release.mjs\n+++ b/release.mjs\n@@ -1,1 +1,2 @@\n+export const authHeader = "x-token";';
  const placedRead = classifyTaskPlacement(readDiff, {
    mode: 'READ',
    preset: 'auto',
    policyMode: 'teci-api',
    teciApiEnabled: true,
  });
  assert.equal(placedRead.failClosed, false);
  assert.equal(placedRead.eligibleForOffload, true);

  const placedAct = classifyTaskPlacement('Deploy this release to production', {
    mode: 'ACT',
    preset: 'saver',
    policyMode: 'teci-api',
    teciApiEnabled: true,
  });
  assert.equal(placedAct.failClosed, true);

  const pfSecret = preflightContract({
    mode: 'READ',
    objective: 'Validate JSON {"api_key": "abc", "password": "xyz"} against schema {"type":"object"}',
  });
  assert.equal(pfSecret.failClosed, true);
});

test('End-to-end: zero-telemetry payload audit, HTTP 422 escalate_frontier pushes auto t(x), and daily quota bar resets on UTC rollover', { timeout: 20000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-auto-tx-e2e-'));
  const capturedPayloads = [];
  let mockMode = 'escalate422';
  let hubOff = null;
  let hub = null;

  const mockApi = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/api/v1/teci/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, status: 'ready', backend_mode: 'live_private_teci' }));
        return;
      }
      if (req.url === '/api/v1/teci/place-worker') {
        const body = JSON.parse(raw || '{}');
        capturedPayloads.push(body);
        if (mockMode === 'escalate422') {
          res.writeHead(422, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, escalate_frontier: true, fail_closed: true, error: { code: 'escalate_frontier', message: 'Escalated by hosted verification' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          offload: true,
          model: 'teci-preview',
          task_class: 'verify-draft',
          preview_output: '2.1.0 < 2.1.10',
          usage: { prompt_tokens: 400, completion_tokens: 100, total_tokens: 500 },
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  try {
    await new Promise((resolve) => mockApi.listen(0, '127.0.0.1', resolve));
    const mockUrl = `http://127.0.0.1:${mockApi.address().port}/api/v1/teci`;

    // 1. TECI API OFF -> 0 outbound requests!
    hubOff = createHarnessServer({
      host: '127.0.0.1',
      port: 0,
      stateDir: path.join(dir, 'off'),
      execMode: 'live-cli',
      teciApiEnabled: false,
      apiUrl: mockUrl,
      localLlmUrl: 'http://127.0.0.1:9',
      probeVersionsOnStart: false,
      readResources: healthyResources,
    });
    const { url: offUrl } = await hubOff.listen();
    const offLead = await fetch(`${offUrl}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'OffLead', provider: 'codex', mode: 'READ' }),
    }).then((r) => r.json());
    assert.ok(offLead.lead?.id);
    assert.equal(capturedPayloads.length, 0, 'TECI API OFF must send 0 outbound bytes');
    await hubOff.close();
    hubOff = null;

    // 2. TECI API ON -> test escalation drift, zero-telemetry payload, and daily quota bar rollover
    hub = createHarnessServer({
      host: '127.0.0.1',
      port: 0,
      stateDir: path.join(dir, 'on'),
      execMode: 'live-cli',
      teciApiEnabled: true,
      apiUrl: mockUrl,
      localLlmUrl: 'http://127.0.0.1:9',
      probeVersionsOnStart: false,
      readResources: healthyResources,
    });
    const { url: baseUrl } = await hub.listen();

    await fetch(`${baseUrl}/api/tx`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ preset: 'auto' }),
    });

    const leadRes = await fetch(`${baseUrl}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'AutoTxLead', provider: 'codex', mode: 'READ' }),
    }).then((r) => r.json());
    const leadId = leadRes.lead.id;

    // Trigger HTTP 422 escalate_frontier
    mockMode = 'escalate422';
    const escRes = await fetch(`${baseUrl}/api/leads/${leadId}/dispatch-worker`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'teci', title: 'Hard task', objective: 'Compare semver 2.1.0 vs 2.1.10', mode: 'READ' }),
    }).then((r) => r.json());
    assert.equal(escRes.ok, true);

    let st = await fetch(`${baseUrl}/api/state`).then((r) => r.json());
    const teciUnit1 = st.activationLayer.units.find(
      (u) => (u.kind === 'teci-api' || u.kind === 'teci') && u.id !== 'act-teci-gate' && u.id !== 'act-fx-gate'
    );
    assert.equal(st.activationLayer.autoEscalateBias, 0.03);
    assert.equal(teciUnit1.d_escalate, 0.03);

    // Zero-telemetry payload audit: strictly ONLY the documented request keys (zero user/quota telemetry)
    assert.ok(capturedPayloads.length >= 1);
    for (const payload of capturedPayloads) {
      const allowedKeys = new Set(['contract', 'effort', 'include_preview_completion', 'max_tokens', 'mode', 'reasoning_nodes', 'schema']);
      for (const k of Object.keys(payload)) {
        assert.equal(allowedKeys.has(k), true, `unexpected telemetry key "${k}" in outbound payload: ${JSON.stringify(Object.keys(payload))}`);
      }
      const rawStr = JSON.stringify(payload);
      assert.ok(!rawStr.includes('quotaRemainingPct') && !rawStr.includes('d_escalate') && !rawStr.includes('autoEscalateBias'));
    }

    // Verified hit relaxes drift (-0.02 -> 0.01) & updates todayOffloadPct accurately
    mockMode = 'ok';
    await fetch(`${baseUrl}/api/leads/${leadId}/dispatch-worker`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'teci', title: 'Semver compare', objective: 'Compare semver 2.1.0 vs 2.1.10', mode: 'READ' }),
    });
    st = await fetch(`${baseUrl}/api/state`).then((r) => r.json());
    assert.equal(st.activationLayer.autoEscalateBias, 0.01);
    assert.equal(st.offloadPolicy.metrics.todayOffloadedContracts, 1);
    assert.equal(st.offloadPolicy.metrics.todayTotalContracts, 1);
    assert.equal(st.offloadPolicy.metrics.todayOffloadPct, 100);
    assert.equal(st.offloadPolicy.metrics.todayTeciTokens, 500);

    // Pre-turn assist records real assistCalls + tokens/dollars WITHOUT inflating lead.offloadedTurns
    const leadBeforeAssist = st.leads.find((l) => l.id === leadId);
    const turnsBeforeAssist = leadBeforeAssist.totalTurns;
    hub.recordRealOffloadOutcome({
      lead: leadBeforeAssist,
      offloaded: true,
      isAssist: true,
      teciUsage: { prompt_tokens: 300, completion_tokens: 100, total_tokens: 400 },
      taskClass: 'summarize',
      latencyMs: 90,
    });
    st = await fetch(`${baseUrl}/api/state`).then((r) => r.json());
    assert.equal(st.offloadPolicy.metrics.assistCalls, 1);
    assert.equal(st.offloadPolicy.metrics.todayAssistCalls, 1);
    assert.equal(st.offloadPolicy.metrics.todayTeciTokens, 900);
    assert.equal(st.leads.find((l) => l.id === leadId).totalTurns, turnsBeforeAssist);

    // UTC day rollover resets ALL daily quota-saved bar fields together (bar never shows yesterday!)
    const nextDayMs = Date.now() + 2 * 24 * 3600 * 1000;
    const rolled = hub.ensureRealMetrics(nextDayMs);
    assert.equal(rolled.dollarsSavedToday, 0);
    assert.equal(rolled.todayTotalContracts, 0);
    assert.equal(rolled.todayOffloadedContracts, 0);
    assert.equal(rolled.todayOffloadPct, 0);
    assert.equal(rolled.todayQuotaSavedPct, 0);
    assert.equal(rolled.todayQuotaMultiplierX, 1);
    assert.equal(rolled.todayTeciTokens, 0);
    assert.equal(rolled.todayAssistCalls, 0);
    assert.equal(rolled.offloadedContracts, 2);
    assert.equal(rolled.totalContracts, 2);

    // Explicit preset change resets autoEscalateBias to 0
    const txRes = await fetch(`${baseUrl}/api/tx`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ preset: 'saver' }),
    }).then((r) => r.json());
    assert.equal(txRes.activationLayer.autoEscalateBias, 0);
  } finally {
    if (hub) await hub.close();
    if (hubOff) await hubOff.close();
    mockApi.closeAllConnections?.();
    await new Promise((resolve) => mockApi.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Per-model frontier pricing (Opus/Astra/Neon, TECI = $0 free) and cost-weighted todayQuotaSavedPct match real subscription quota', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-quota-pricing-'));
  const hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    execMode: 'live-cli',
    teciApiEnabled: true,
    apiUrl: 'http://127.0.0.1:9/api/v1/teci',
    localLlmUrl: 'http://127.0.0.1:9',
    probeVersionsOnStart: false,
    readResources: healthyResources,
  });
  try {
    const { url } = await hub.listen();
    const opusLead = (await fetch(`${url}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Opus Lead', provider: 'claude', model: 'claude-opus-5-5', mode: 'READ' }),
    }).then((r) => r.json())).lead;

    // 100K input + 10K output + 1M cached on Opus ($15/$75/$1.50): $1.50 + $0.75 + $1.50 = $3.75 spent
    hub.recordRealOffloadOutcome({
      lead: opusLead,
      offloaded: false,
      cliUsage: { inputTokens: 100_000, outputTokens: 10_000, cachedTokens: 1_000_000, totalTokens: 110_000 },
      taskClass: 'multi-file',
    });
    // 50K input + 20K output offloaded to FREE TECI on Opus ($15/$75): $0.75 + $1.50 = $2.25 saved (NOT flat $9/M = $0.63!)
    hub.recordRealOffloadOutcome({
      lead: opusLead,
      offloaded: true,
      teciUsage: { prompt_tokens: 50_000, completion_tokens: 20_000, total_tokens: 70_000 },
      taskClass: 'summarize',
    });
    const st = await fetch(`${url}/api/state`).then((r) => r.json());
    const m = st.offloadPolicy.metrics;
    assert.equal(m.todayFrontierUsdSpent, 3.75);
    assert.equal(m.dollarsSavedToday, 2.25);
    // Cost-weighted quota saved %: 2.25 / (3.75 + 2.25) = 37.5% (NOT contract count 50%!)
    assert.equal(m.todayOffloadPct, 50);
    assert.equal(m.todayQuotaSavedPct, 37.5);
    assert.equal(m.todayQuotaMultiplierX, 1.6); // 6.00 / 3.75
  } finally {
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
