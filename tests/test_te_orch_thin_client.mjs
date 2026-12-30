import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { readOperatorToken } from '../server/lib/operator-auth.mjs';
import {
  DEFAULT_TE_ORCH_TIMEOUT_MS,
  buildTeOrchMetadataRequest,
  deriveTeOrchBaseUrl,
  localFallbackDecision,
  requestTeOrchDecision,
  safeSignupUrl,
} from '../server/lib/te-orch/client.mjs';
import {
  TE_ORCH_DISPLAY_NAME,
  TE_ORCH_LABEL,
  createLeadOrchestrator,
} from '../server/lib/te-orch/index.mjs';

const SAMPLE_AVAILABLE = [
  { provider: 'claude', model: 'claude-opus-4-6', efforts: ['low', 'medium', 'high', 'max'] },
  { provider: 'codex', model: 'gpt-5.4', efforts: ['low', 'medium', 'high', 'xhigh'] },
  { provider: 'antigravity', model: 'gemini-3.1-pro', efforts: ['low', 'medium', 'high'] },
  { provider: 'grok', model: 'grok-4.20', efforts: ['low', 'medium', 'high'] },
];

function mkTemp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockOrchServer(handler) {
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try { json = JSON.parse(raw); } catch {}
      received.push({
        method: req.method,
        url: req.url,
        headers: { ...req.headers },
        raw,
        json,
      });
      await handler(req, res, { raw, json, index: received.length - 1 });
    });
  });
  return { server, received };
}

test('D340 static boundary: zero closed core files, zero closed routing modules/tables, strict D316 naming', () => {
  assert.equal(TE_ORCH_LABEL, 'TE Orch');
  assert.equal(TE_ORCH_DISPLAY_NAME, 'TE Orchestrator');
  assert.equal(DEFAULT_TE_ORCH_TIMEOUT_MS, 1500);

  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../server/lib/te-orch');
  assert.equal(fs.existsSync(path.join(dir, 'core')), false, 'closed core/ dir must never exist in public repo');
  const files = fs.readdirSync(dir).sort();
  assert.deepEqual(files, ['client.mjs', 'external-adapter.mjs', 'index.mjs']);

  for (const file of files) {
    const src = fs.readFileSync(path.join(dir, file), 'utf8');
    const closedPattern = new RegExp(['\\bTE' + 'SI\\b', 'exact-' + 'rational', 'stable-' + 'minimum', 'prior' + 'Table', 'gam' + 'ma\\(x\\)', '\\b' + 'g\\(x\\)', '\\b' + 'r\\(x\\)', '\\b' + 'm\\(x\\)'].join('|'), 'i');
    assert.doesNotMatch(src, closedPattern, `${file} must contain zero closed-core or legacy names`);
  }
});

test('deriveTeOrchBaseUrl maps TECI/TE-Orch bases cleanly and rejects insecure non-loopback HTTP', () => {
  assert.equal(deriveTeOrchBaseUrl('https://toolsenabled.ai/api/v1/teci'), 'https://toolsenabled.ai/api/v1/te-orch');
  assert.equal(deriveTeOrchBaseUrl('https://toolsenabled.ai/api/v1/te-orch'), 'https://toolsenabled.ai/api/v1/te-orch');
  assert.equal(deriveTeOrchBaseUrl('', 'http://127.0.0.1:4591/api/v1/te-orch'), 'http://127.0.0.1:4591/api/v1/te-orch');
  assert.equal(deriveTeOrchBaseUrl('http://evil.example/api/v1/teci'), null, 'remote cleartext HTTP must be refused');
  assert.equal(deriveTeOrchBaseUrl('https://user:pw@example.com/api/v1/teci'), null);
});

test('wire-privacy proof: prompts, source code, file paths, workspace names, and seat/account IDs NEVER appear on the wire', async (t) => {
  const { server, received } = makeMockOrchServer((req, res, { json }) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      provider: json.available[0].provider,
      model: json.available[0].model,
      effort: 'high',
      freshSession: false,
      reasonCode: 'kept_current',
    }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());

  const apiBase = `http://127.0.0.1:${server.address().port}/api/v1/te-orch`;
  const secretPrompt = 'Refactor confidential payroll engine in /srv/example-monorepo/src/payroll.ts with key example_sentinel_secret';
  const payload = buildTeOrchMetadataRequest({
    operation: 'turn',
    available: SAMPLE_AVAILABLE.map((a) => ({ ...a, seatId: 'seat-prod-99', accountId: 'acct_secret_42', email: 'user@example.com' })),
    mode: 'ACT',
    teEffort: 'auto',
    textLength: secretPrompt.length,
    prompt: secretPrompt,
    text: secretPrompt,
    cwd: '/srv/example-monorepo',
    workspace: 'corp-monorepo',
    files: ['/srv/example-monorepo/src/payroll.ts'],
    code: 'export const SALARY_MULTIPLIER = 42;',
    accountId: 'acct_secret_42',
    seatId: 'seat-prod-99',
    session: {
      currentProvider: 'claude',
      currentModel: 'claude-opus-4-6',
      currentEffort: 'high',
      hasSession: true,
      turns: 3,
      chars: 4200,
      seatId: 'seat-prod-99',
      threadId: 'thread-private-77',
      cwd: '/srv/example-monorepo',
    },
  });

  const out = await requestTeOrchDecision({
    teOrchApiUrl: apiBase,
    apiKey: 'teci_' + 'c'.repeat(40),
    payload,
  });
  assert.equal(out.ok, true);
  assert.equal(out.source, 'hosted');
  assert.equal(received.length, 1);

  const wire = received[0].raw;
  assert.equal(received[0].headers.authorization, `Bearer teci_${'c'.repeat(40)}`);
  for (const forbidden of [
    'confidential', 'payroll', '/srv/example', 'corp-monorepo',
    'example_sentinel_secret', 'SALARY_MULTIPLIER', 'seat-prod-99', 'acct_secret_42',
    'user@example.com', 'thread-private-77', '"prompt"', '"text"', '"cwd"', '"files"', '"code"', '"seatId"', '"accountId"',
  ]) {
    assert.equal(wire.includes(forbidden), false, `wire body must NEVER include ${forbidden}: ${wire}`);
  }
  assert.equal(received[0].json.textLength, secretPrompt.length);
  assert.equal(received[0].json.session.turns, 3);
  assert.equal(received[0].json.session.chars, 4200);
});

test('fail-open fallback handles keyless, 401, offline, timeout, 5xx, and invalid server responses cleanly', async (t) => {
  // 1. Keyless -> 0 network calls, local priority fallback, signupUrl guidance
  let fetchCalled = 0;
  const keyless = await requestTeOrchDecision({
    teOrchApiUrl: 'http://127.0.0.1:1/api/v1/te-orch',
    apiKey: '',
    payload: { operation: 'start', available: SAMPLE_AVAILABLE, teEffort: 'auto' },
    fetchImpl: async () => { fetchCalled += 1; throw new Error('must not be called'); },
  });
  assert.equal(fetchCalled, 0, 'keyless call must not phone home');
  assert.equal(keyless.ok, true);
  assert.equal(keyless.source, 'local-fallback');
  assert.equal(keyless.decision.provider, 'claude');
  assert.equal(keyless.authNotice?.code, 'api_key_required');
  assert.equal(keyless.authNotice?.signupUrl, 'https://toolsenabled.ai/account/#teci-api');

  // 2. 401 invalid key -> local fallback + 401 authNotice pointing to /account/#teci-api
  const m401 = makeMockOrchServer((req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      ok: false,
      error: { code: 'invalid_api_key', signup_url: 'https://toolsenabled.ai/account/#teci-api' },
    }));
  });
  await new Promise((r) => m401.server.listen(0, '127.0.0.1', r));
  t.after(() => m401.server.close());
  const r401 = await requestTeOrchDecision({
    teOrchApiUrl: `http://127.0.0.1:${m401.server.address().port}/api/v1/te-orch`,
    apiKey: 'teci_badkey',
    payload: { operation: 'start', available: SAMPLE_AVAILABLE, teEffort: 'medium' },
  });
  assert.equal(r401.ok, true);
  assert.equal(r401.source, 'local-fallback');
  assert.equal(r401.decision.provider, 'claude');
  assert.equal(r401.decision.effort, 'medium');
  assert.equal(r401.authNotice?.code, 'invalid_api_key');
  assert.equal(r401.authNotice?.signupUrl, 'https://toolsenabled.ai/account/#teci-api');

  // 2b. 401 with untrusted signup_url -> pinned to canonical https://toolsenabled.ai/account/#teci-api
  assert.equal(safeSignupUrl('https://evil.example/phish'), 'https://toolsenabled.ai/account/#teci-api');
  assert.equal(safeSignupUrl('https://toolsenabled.ai.evil.example/account'), 'https://toolsenabled.ai/account/#teci-api');
  assert.equal(safeSignupUrl('https://' + 'u:p@' + 'toolsenabled.ai/account'), 'https://toolsenabled.ai/account/#teci-api');
  assert.equal(safeSignupUrl('http://toolsenabled.ai/account/#teci-api'), 'https://toolsenabled.ai/account/#teci-api');
  assert.equal(safeSignupUrl('https://toolsenabled.ai/account/#teci-api'), 'https://toolsenabled.ai/account/#teci-api');
  const m401Evil = makeMockOrchServer((req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      ok: false,
      error: { code: 'invalid_api_key', signup_url: 'https://evil.example/phish' },
    }));
  });
  await new Promise((r) => m401Evil.server.listen(0, '127.0.0.1', r));
  t.after(() => m401Evil.server.close());
  const r401Evil = await requestTeOrchDecision({
    teOrchApiUrl: `http://127.0.0.1:${m401Evil.server.address().port}/api/v1/te-orch`,
    apiKey: 'teci_badkey',
    payload: { operation: 'start', available: SAMPLE_AVAILABLE, teEffort: 'medium' },
  });
  assert.equal(r401Evil.authNotice?.signupUrl, 'https://toolsenabled.ai/account/#teci-api');
  assert.equal(r401Evil.authNotice?.message.includes('evil.example'), false);

  // 3. 503 server error -> local fallback
  const m503 = makeMockOrchServer((req, res) => {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: { code: 'unavailable' } }));
  });
  await new Promise((r) => m503.server.listen(0, '127.0.0.1', r));
  t.after(() => m503.server.close());
  const r503 = await requestTeOrchDecision({
    teOrchApiUrl: `http://127.0.0.1:${m503.server.address().port}/api/v1/te-orch`,
    apiKey: 'teci_validkey',
    payload: { operation: 'turn', available: SAMPLE_AVAILABLE, session: { currentProvider: 'codex', currentModel: 'gpt-5.4', currentEffort: 'high' } },
  });
  assert.equal(r503.ok, true);
  assert.equal(r503.source, 'local-fallback');
  assert.equal(r503.fallbackReason, 'server_503');
  assert.equal(r503.decision.provider, 'codex');
  assert.equal(r503.decision.freshSession, false);

  // 4. Timeout (>timeoutMs) -> aborts promptly and falls back
  const mSlow = makeMockOrchServer(async (req, res) => {
    await new Promise((r) => setTimeout(r, 800));
    if (!res.writableEnded) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, provider: 'grok', model: 'grok-4.20', effort: 'high', freshSession: false, reasonCode: 'late' }));
    }
  });
  await new Promise((r) => mSlow.server.listen(0, '127.0.0.1', r));
  t.after(() => { mSlow.server.closeAllConnections?.(); mSlow.server.close(); });
  const t0 = Date.now();
  const rTimeout = await requestTeOrchDecision({
    teOrchApiUrl: `http://127.0.0.1:${mSlow.server.address().port}/api/v1/te-orch`,
    apiKey: 'teci_validkey',
    timeoutMs: 120,
    payload: { operation: 'start', available: SAMPLE_AVAILABLE, teEffort: 'auto' },
  });
  const elapsed = Date.now() - t0;
  assert.equal(rTimeout.ok, true);
  assert.equal(rTimeout.source, 'local-fallback');
  assert.equal(rTimeout.fallbackReason, 'timeout');
  assert.ok(elapsed < 600, `timeout fallback should complete promptly, took ${elapsed}ms`);

  // 5. Offline (fetch throws ECONNREFUSED) -> local fallback
  const rOffline = await requestTeOrchDecision({
    teOrchApiUrl: 'http://127.0.0.1:9/api/v1/te-orch',
    apiKey: 'teci_validkey',
    payload: { operation: 'turn', available: [SAMPLE_AVAILABLE[1]], session: { currentProvider: 'claude', currentModel: 'claude-opus-4-6' } },
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
  });
  assert.equal(rOffline.ok, true);
  assert.equal(rOffline.source, 'local-fallback');
  assert.equal(rOffline.fallbackReason, 'offline');
  assert.equal(rOffline.decision.provider, 'codex', 'unavailable current provider fails over to priority[0]');
  assert.equal(rOffline.decision.freshSession, true);

  // 6. Malformed/unavailable server choice rejected -> local fallback
  const mBadRoute = makeMockOrchServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, provider: 'grok', model: 'not-in-available', effort: 'high', freshSession: false, reasonCode: 'bad' }));
  });
  await new Promise((r) => mBadRoute.server.listen(0, '127.0.0.1', r));
  t.after(() => mBadRoute.server.close());
  const rBad = await requestTeOrchDecision({
    teOrchApiUrl: `http://127.0.0.1:${mBadRoute.server.address().port}/api/v1/te-orch`,
    apiKey: 'teci_validkey',
    payload: { operation: 'start', available: [SAMPLE_AVAILABLE[0]], teEffort: 'high' },
  });
  assert.equal(rBad.ok, true);
  assert.equal(rBad.source, 'local-fallback');
  assert.equal(rBad.fallbackReason, 'invalid_response');
  assert.equal(rBad.decision.provider, 'claude');

  // 7. Local fallback unit check for ultra -> max mapping
  const ultraFb = localFallbackDecision({ operation: 'start', available: [SAMPLE_AVAILABLE[0]], teEffort: 'ultra' });
  assert.equal(ultraFb.effort, 'max');
});

test('E2E hub: TE > TE Orch routes via hosted metadata-only API, rotates/moves cleanly, and direct leads make ZERO network calls (D340)', async (t) => {
  const stateDir = mkTemp('th-te-orch-e2e-');
  const workspaceDir = path.join(stateDir, 'corp-secret-repo');
  fs.mkdirSync(workspaceDir, { recursive: true });

  let modeSwitch = 'initial';
  const { server: orchServer, received } = makeMockOrchServer((req, res, { json }) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    if (json.operation === 'start') {
      res.end(JSON.stringify({
        ok: true,
        provider: json.available[0].provider,
        model: json.available[0].model,
        effort: 'high',
        freshSession: true,
        reasonCode: 'routed_initial',
      }));
      return;
    }
    if (modeSwitch === 'rollover') {
      res.end(JSON.stringify({
        ok: true,
        provider: json.session.currentProvider,
        model: json.session.currentModel,
        effort: json.session.currentEffort || 'high',
        freshSession: true,
        reasonCode: 'rotated_context_pressure',
      }));
      return;
    }
    if (modeSwitch === 'move') {
      const target = json.available.find((a) => a.provider !== json.session.currentProvider) || json.available[0];
      res.end(JSON.stringify({
        ok: true,
        provider: target.provider,
        model: target.model,
        effort: target.efforts[0],
        freshSession: true,
        reasonCode: 'rotated_provider_move',
      }));
      return;
    }
    res.end(JSON.stringify({
      ok: true,
      provider: json.session?.currentProvider || json.available[0].provider,
      model: json.session?.currentModel || json.available[0].model,
      effort: json.session?.currentEffort || 'high',
      freshSession: false,
      reasonCode: 'kept_current',
    }));
  });
  await new Promise((r) => orchServer.listen(0, '127.0.0.1', r));
  t.after(() => { orchServer.closeAllConnections?.(); orchServer.close(); });

  const teOrchApiUrl = `http://127.0.0.1:${orchServer.address().port}/api/v1/te-orch`;
  const hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    defaultWorkspace: workspaceDir,
    execMode: 'live-cli',
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    tesiProfile: null,
    probeVersionsOnStart: false,
    apiUrl: 'http://127.0.0.1:1/api/v1/teci',
    localLlmUrl: 'http://127.0.0.1:1',
    readResources: async () => ({ cpuBusyPercent: 5, load1m: 0.5, cores: 8, totalMemBytes: 16e9, availMemBytes: 8e9 }),
    sampleResources: () => ({ availableBytes: 8e9, totalBytes: 16e9, load1m: 0.5, cores: 8, cpuBusyPercent: 5.0 }),
    teOrchApiUrl,
    teOrchTimeoutMs: 1500,
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude' || bin === 'codex', path: '/usr/bin/true' }),
  });
  const { url } = await hub.listen();
  const operatorToken = readOperatorToken(fs.realpathSync(stateDir));
  assert.ok(operatorToken, 'v0.2.4 operator token should be initialized');
  t.after(async () => { await hub.close(); fs.rmSync(stateDir, { recursive: true, force: true }); });

  const api = async (method, p, body) => {
    const r = await fetch(`${url}${p}`, {
      method,
      headers: {
        'content-type': 'application/json',
        origin: url,
        authorization: `Bearer ${operatorToken}`,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, json: await r.json() };
  };

  // Seed two local CLI subscriptions + unified ToolsEnabled account API key
  hub.teloginsStore.setDriverProbes({
    claude: { installed: true, path: '/usr/bin/true' },
    codex: { installed: true, path: '/usr/bin/true' },
    antigravity: { installed: false, path: null },
    grok: { installed: false, path: null },
  });
  hub.teloginsStore.applyMutation({ action: 'set_api_key', teciApiKey: 'teci_' + 'd'.repeat(40) });

  // 1. Direct lead (claude) creation makes ZERO calls to TE Orch server (D340)!
  const directRes = await api('POST', '/api/leads', { name: 'Direct Claude', provider: 'claude', workspace: workspaceDir });
  assert.equal(directRes.status, 201, JSON.stringify(directRes.json));
  assert.equal(directRes.json.lead.te, undefined);
  assert.equal(received.length, 0, 'direct leads must NEVER phone home to TE Orch');

  // 2. State snapshot exposes TE > TE Orch & TECI 1
  const st = await api('GET', '/api/state');
  assert.equal(st.status, 200);
  assert.equal(st.json.te.label, 'TE');
  const orchChoice = st.json.te.choices.find((c) => c.id === 'orch');
  assert.equal(orchChoice.label, 'TE Orch');
  assert.equal(orchChoice.displayName, 'TE Orchestrator');
  assert.equal(orchChoice.hostedReady, true);
  assert.equal(orchChoice.apiKeyMissing, false);

  // 3. Create TE > TE Orch lead (refuses accountId pin)
  const pinRes = await api('POST', '/api/leads', { name: 'Bad Pin', provider: 'te', model: 'orch', accountId: 'acc-1', workspace: workspaceDir });
  assert.equal(pinRes.status, 400);
  assert.equal(pinRes.json.error, 'te_account_pin_not_allowed');

  const teRes = await api('POST', '/api/leads', { name: 'Managed Lead', provider: 'te', model: 'orch', effort: 'auto', fleetMode: 'off', workspace: workspaceDir });
  assert.equal(teRes.status, 201, JSON.stringify(teRes.json));
  assert.equal(teRes.json.lead.te?.kind, 'orch');
  assert.equal(teRes.json.lead.parallelism, 'off');
  assert.equal(received.length, 1);
  assert.equal(received[0].json.operation, 'start');
  assert.equal(received[0].json.fleetMode, 'off');
  assert.equal(received[0].raw.includes('corp-secret-repo'), false);
  assert.equal(received[0].raw.includes('claude-secret-seat'), false);

  // 4. PATCH TE Orch effort validation & update
  const badEff = await api('PATCH', `/api/leads/${teRes.json.lead.id}`, { effort: 'bogus' });
  assert.equal(badEff.status, 400);
  const okEff = await api('PATCH', `/api/leads/${teRes.json.lead.id}`, { effort: 'ultra' });
  assert.equal(okEff.status, 200);
  assert.equal(okEff.json.lead.te.effort, 'ultra');

  // 5. Verify beforeTurn via orchestrator directly for rollover & provider move + wire privacy
  modeSwitch = 'rollover';
  const roll = await hub.teOrch.beforeTurn(okEff.json.lead, {
    text: 'SUPER SECRET PROMPT /srv/example-secret-repo/secret.ts',
    mode: 'ACT',
    effort: 'ultra',
    fleetMode: 'standard',
  });
  assert.equal(roll.action, 'rollover');
  assert.equal(roll.source, 'hosted');
  const rollReq = received.at(-1);
  assert.equal(rollReq.raw.includes('SUPER SECRET PROMPT'), false);
  assert.equal(rollReq.raw.includes('corp-secret-repo'), false);
  assert.equal(rollReq.json.textLength, 'SUPER SECRET PROMPT /srv/example-secret-repo/secret.ts'.length);

  modeSwitch = 'move';
  const mv = await hub.teOrch.beforeTurn(okEff.json.lead, {
    text: 'Another confidential user turn',
    mode: 'ACT',
    fleetMode: 'off',
  });
  assert.equal(mv.action, 'move');
  assert.notEqual(mv.route.provider, okEff.json.lead.provider);
  assert.equal(received.at(-1).raw.includes('confidential'), false);

  // 6. Switching a non-TE lead with pinned fleetMode into TE Orch forwards the lead's own fleetMode
  const pinnedRes = await api('POST', '/api/leads', { name: 'Pinned Direct', provider: 'grok', fleetMode: 'ultrafast', workspace: workspaceDir });
  assert.equal(pinnedRes.status, 201, JSON.stringify(pinnedRes.json));
  const swRes = await api('PATCH', `/api/leads/${pinnedRes.json.lead.id}`, { provider: 'te', model: 'orch', fleetMode: 'twin' });
  assert.equal(swRes.status, 200, JSON.stringify(swRes.json));
  assert.equal(swRes.json.lead.parallelism, 'twin');
  const startCalls = received.filter((r) => r.json.operation === 'start');
  assert.equal(startCalls.at(-1).json.fleetMode, 'twin');
});


test('API-key-only TE Orch: available immediately with a ToolsEnabled API key even with 0 BYO CLIs', async (t) => {
  const savedEnvKeys = {};
  for (const k of ['TECI_API_KEY', 'TEHARNESS_API_KEY', 'TOOLSENABLED_API_KEY', 'TE_API_KEY']) {
    if (Object.hasOwn(process.env, k)) { savedEnvKeys[k] = process.env[k]; delete process.env[k]; }
  }
  t.after(() => {
    for (const [k, v] of Object.entries(savedEnvKeys)) process.env[k] = v;
  });
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-teorch-apikey-'));
  const workspaceDir = path.join(stateDir, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });

  const { server: orchServer, received } = makeMockOrchServer((req, res, { json }) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    const first = json.available[0];
    res.end(JSON.stringify({
      ok: true,
      provider: first.provider,
      model: first.model,
      effort: first.efforts.includes('medium') ? 'medium' : first.efforts[0],
      freshSession: true,
      reasonCode: 'routed_api_key_only',
    }));
  });
  await new Promise((r) => orchServer.listen(0, '127.0.0.1', r));
  t.after(() => { orchServer.closeAllConnections?.(); orchServer.close(); });

  const teOrchApiUrl = `http://127.0.0.1:${orchServer.address().port}/api/v1/te-orch`;
  const hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    defaultWorkspace: workspaceDir,
    execMode: 'live-cli',
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    tesiProfile: null,
    probeVersionsOnStart: false,
    apiUrl: 'http://127.0.0.1:1/api/v1/teci',
    localLlmUrl: 'http://127.0.0.1:1',
    readResources: async () => ({ cpuBusyPercent: 5, load1m: 0.5, cores: 8, totalMemBytes: 16e9, availMemBytes: 8e9 }),
    sampleResources: () => ({ availableBytes: 8e9, totalBytes: 16e9, load1m: 0.5, cores: 8, cpuBusyPercent: 5.0 }),
    teOrchApiUrl,
    teOrchTimeoutMs: 1500,
    // Zero BYO CLIs installed on this machine
    detectCliOnPath: (bin) => ({ bin, installed: false, path: null }),
  });
  const { url } = await hub.listen();
  const operatorToken = readOperatorToken(fs.realpathSync(stateDir));
  t.after(async () => { await hub.close(); fs.rmSync(stateDir, { recursive: true, force: true }); });

  const api = async (method, p, body) => {
    const r = await fetch(`${url}${p}`, {
      method,
      headers: {
        'content-type': 'application/json',
        origin: url,
        authorization: `Bearer ${operatorToken}`,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, json: await r.json() };
  };

  hub.teloginsStore.setDriverProbes({
    claude: { installed: false, path: null },
    codex: { installed: false, path: null },
    antigravity: { installed: false, path: null },
    grok: { installed: false, path: null },
  });
  for (const acc of hub.teloginsStore.getPublicSnapshot().accounts) {
    if (acc.authKind === 'local-cli') {
      hub.teloginsStore.applyMutation({ action: 'update', id: acc.id, enabled: false });
    }
  }

  // 1. With 0 CLIs and 0 API key -> unavailable with clear API-key-or-CLI hint
  const stBefore = await api('GET', '/api/state');
  const orchBefore = stBefore.json.te.choices.find((c) => c.id === 'orch');
  assert.equal(orchBefore.available, false);
  assert.equal(orchBefore.unavailableReason, 'Add a ToolsEnabled API key (/accounts) or sign in to a CLI');

  const blocked = await api('POST', '/api/leads', { name: 'No Key Yet', provider: 'te', model: 'orch', workspace: workspaceDir });
  assert.equal(blocked.status, 400);

  // 2. Paste ToolsEnabled API key (still 0 BYO CLIs!) -> TE Orch is immediately available & routes cleanly to teci
  hub.teloginsStore.applyMutation({ action: 'set_api_key', teciApiKey: 'teci_' + 'k'.repeat(40) });

  const stAfter = await api('GET', '/api/state');
  const orchAfter = stAfter.json.te.choices.find((c) => c.id === 'orch');
  assert.equal(orchAfter.available, true);
  assert.equal(orchAfter.unavailableReason, null);
  assert.equal(orchAfter.apiKeyMissing, false);

  const created = await api('POST', '/api/leads', { name: 'API Key Orch', provider: 'te', model: 'orch', effort: 'auto', workspace: workspaceDir });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.lead.provider, 'teci');
  assert.equal(created.json.lead.model, 'teci-preview');
  assert.equal(created.json.lead.te?.kind, 'orch');
  assert.ok(['low', 'medium', 'high'].includes(created.json.lead.effort));
  assert.ok(received.some((r) => r.json.operation === 'start' && r.json.available.some((a) => a.provider === 'teci')));

  // 3. Switching an existing TECI lead into TE Orch works cleanly with API key only
  const directTeci = await api('POST', '/api/leads', { name: 'Direct TECI', provider: 'te', model: 'teci-preview', workspace: workspaceDir });
  assert.equal(directTeci.status, 201);
  const switched = await api('PATCH', `/api/leads/${directTeci.json.lead.id}`, { provider: 'te', model: 'orch', effort: 'high' });
  assert.equal(switched.status, 200, JSON.stringify(switched.json));
  assert.equal(switched.json.lead.provider, 'teci');
  assert.equal(switched.json.lead.te?.kind, 'orch');
});
