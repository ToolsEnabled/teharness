#!/usr/bin/env node
// test_api_client_hardening.mjs — Loopback verification for hosted TECI API client
// rate-limit cooldowns (429 Retry-After / retry_after_sec), structured 400/413/503/
// malformed-JSON/timeout fallbacks, and normalizeTeciBaseUrl() edge cases.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { createTeciApiClient, DEFAULT_LOCAL_LLM_URL, DEFAULT_TECI_API_URL, normalizeTeciBaseUrl, TECI_API_SIGNUP_URL, isHostedTeciUrl, requiresTeciApiKey } from '../server/lib/api-client.mjs';

function startMockTeciServer(t, handler) {
  const calls = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      calls.push({ method: req.method, url: req.url, rawBody });
      handler(req, res, rawBody, calls);
    });
  });
  srv.keepAliveTimeout = 30_000;
  srv.headersTimeout = 35_000;
  return new Promise((resolve, reject) => {
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      const baseUrl = `http://127.0.0.1:${port}/api/v1/teci`;
      t.after(() => new Promise((done) => {
        srv.closeIdleConnections?.();
        srv.closeAllConnections?.();
        srv.close(() => done());
      }));
      resolve({ srv, baseUrl, calls });
    });
  });
}

test('normalizeTeciBaseUrl handles trailing slashes, endpoint suffixes, and empty values cleanly', () => {
  assert.equal(normalizeTeciBaseUrl(), DEFAULT_TECI_API_URL);
  assert.equal(normalizeTeciBaseUrl(''), DEFAULT_TECI_API_URL);
  assert.equal(normalizeTeciBaseUrl('   '), DEFAULT_TECI_API_URL);
  assert.equal(normalizeTeciBaseUrl(null), DEFAULT_TECI_API_URL);
  assert.equal(normalizeTeciBaseUrl(undefined), DEFAULT_TECI_API_URL);
  assert.equal(normalizeTeciBaseUrl('///'), DEFAULT_TECI_API_URL);

  assert.equal(
    normalizeTeciBaseUrl('https://toolsenabled.ai/api/v1/teci///'),
    'https://toolsenabled.ai/api/v1/teci'
  );
  assert.equal(
    normalizeTeciBaseUrl('https://toolsenabled.ai/api/v1/teci/place-worker/'),
    'https://toolsenabled.ai/api/v1/teci'
  );
  assert.equal(
    normalizeTeciBaseUrl('https://toolsenabled.ai/api/v1/teci//complete///'),
    'https://toolsenabled.ai/api/v1/teci'
  );
  assert.equal(
    normalizeTeciBaseUrl('http://127.0.0.1:4591/api/v1/teci/HEALTH/'),
    'http://127.0.0.1:4591/api/v1/teci'
  );
});

test('HTTP 429 with Retry-After sets bounded cooldown, exposes rateLimitedUntil, and short-circuits calls without hammering server', async (t) => {
  let mode = '429-header';
  const mock = await startMockTeciServer(t, (_req, res) => {
    if (mode === '429-header') {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '12' });
      res.end(JSON.stringify({ ok: false, error: { code: 'rate_limited', message: 'Slow down' } }));
      return;
    }
    if (mode === '429-body-huge') {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, retry_after_sec: 999999 }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      model: 'teci-1',
      output: 'Recovered after cooldown',
      usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
    }));
  });

  let fakeNow = Date.parse('2026-12-02T12:00:00.000Z');
  const client = createTeciApiClient({
    getApiUrl: () => mock.baseUrl,
    localLlmUrl: 'http://127.0.0.1:9',
    isTeciApiEnabled: () => true,
    now: () => fakeNow,
  });

  assert.equal(client.getStatusDetail().rateLimitedUntil, null);

  // 1. First call receives HTTP 429 with Retry-After: 12
  const first = await client.complete({ prompt: 'check rate limit' });
  assert.equal(first.ok, false);
  assert.equal(first.fallback, true);
  assert.equal(first.remoteCalled, true);
  assert.equal(first.status, 429);
  assert.equal(first.httpStatus, 429);
  assert.equal(first.reason, 'rate_limited');
  assert.equal(first.retryAfterSec, 12);
  assert.equal(mock.calls.length, 1);

  const detail = client.getStatusDetail();
  assert.equal(detail.rateLimitedUntil, '2026-12-02T12:00:12.000Z');

  // 2. Subsequent complete() and placeWorker() calls during cooldown short-circuit without hitting server
  fakeNow += 4_000; // 8s remaining
  const second = await client.complete({ prompt: 'should short-circuit' });
  assert.equal(second.ok, false);
  assert.equal(second.fallback, true);
  assert.equal(second.remoteCalled, false);
  assert.equal(second.status, 429);
  assert.equal(second.reason, 'rate_limited');
  assert.equal(second.retryAfterSec, 8);
  assert.equal(mock.calls.length, 1, 'complete() must not hammer server during cooldown');

  const third = await client.placeWorker({ contract: { objective: 'should also short-circuit' } });
  assert.equal(third.ok, false);
  assert.equal(third.fallback, true);
  assert.equal(third.remoteCalled, false);
  assert.equal(third.status, 429);
  assert.equal(third.reason, 'rate_limited');
  assert.equal(third.retryAfterSec, 8);
  assert.equal(mock.calls.length, 1, 'placeWorker() must not hammer server during cooldown');

  // 3. Once cooldown expires, calls resume cleanly and clear rateLimitedUntil
  fakeNow += 9_000; // past 12s
  assert.equal(client.getStatusDetail().rateLimitedUntil, null);
  mode = 'ok';
  const recovered = await client.complete({ prompt: 'after cooldown' });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.fallback, false);
  assert.equal(recovered.status, 200);
  assert.equal(recovered.output, 'Recovered after cooldown');
  assert.equal(mock.calls.length, 2);
  assert.equal(client.getStatusDetail().rateLimitedUntil, null);

  // 4. Body retry_after_sec without header is parsed and bounded to <= 300s
  mode = '429-body-huge';
  const capped = await client.placeWorker({ contract: { objective: 'test cap' } });
  assert.equal(capped.ok, false);
  assert.equal(capped.fallback, true);
  assert.equal(capped.status, 429);
  assert.equal(capped.reason, 'rate_limited');
  assert.equal(capped.retryAfterSec, 300, 'excessive retry_after_sec must be bounded to 300s');
  assert.equal(mock.calls.length, 3);
});

test('HTTP 413, 400, 503, malformed JSON, and timeout return clean structured fallbacks with zero throws', async (t) => {
  let scenario = '413';
  const heldResponses = [];
  t.after(() => {
    for (const r of heldResponses) {
      try { r.destroy(); } catch {}
    }
  });

  const mock = await startMockTeciServer(t, (_req, res) => {
    if (scenario === '413') {
      res.writeHead(413, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { message: 'Payload exceeds preview cap' } }));
      return;
    }
    if (scenario === '400') {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { message: 'Invalid request body' } }));
      return;
    }
    if (scenario === '503') {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'backend_unavailable', message: 'Workers busy' } }));
      return;
    }
    if (scenario === 'malformed-200') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html>502 Bad Gateway</html>');
      return;
    }
    if (scenario === 'empty-200') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('');
      return;
    }
    if (scenario === 'stall-headers') {
      heldResponses.push(res);
      return; // never writes headers
    }
    if (scenario === 'stall-body') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"ok": true, "output": "partial');
      heldResponses.push(res);
      return; // stalls mid-body
    }
  });

  const client = createTeciApiClient({
    getApiUrl: () => mock.baseUrl,
    localLlmUrl: 'http://127.0.0.1:9',
    isTeciApiEnabled: () => true,
  });

  // 413 Payload Too Large (complete + placeWorker)
  scenario = '413';
  const r413c = await client.complete({ prompt: 'too big' });
  assert.equal(r413c.ok, false);
  assert.equal(r413c.fallback, true);
  assert.equal(r413c.status, 413);
  assert.equal(r413c.reason, 'payload_too_large');

  const r413p = await client.placeWorker({ contract: { objective: 'too big' } });
  assert.equal(r413p.ok, false);
  assert.equal(r413p.fallback, true);
  assert.equal(r413p.status, 413);
  assert.equal(r413p.reason, 'payload_too_large');

  // 400 Bad Request
  scenario = '400';
  const r400 = await client.complete({ prompt: 'bad' });
  assert.equal(r400.ok, false);
  assert.equal(r400.fallback, true);
  assert.equal(r400.status, 400);
  assert.equal(r400.reason, 'bad_request');

  // 503 Service Unavailable
  scenario = '503';
  const r503c = await client.complete({ prompt: 'busy' });
  assert.equal(r503c.ok, false);
  assert.equal(r503c.fallback, true);
  assert.equal(r503c.status, 503);
  assert.equal(r503c.reason, 'backend_unavailable');

  const r503p = await client.placeWorker({ contract: { objective: 'busy' } });
  assert.equal(r503p.ok, false);
  assert.equal(r503p.fallback, true);
  assert.equal(r503p.status, 503);
  assert.equal(r503p.reason, 'backend_unavailable');

  // Malformed JSON on HTTP 200 (complete + placeWorker)
  scenario = 'malformed-200';
  const rBadJsonC = await client.complete({ prompt: 'html response' });
  assert.equal(rBadJsonC.ok, false);
  assert.equal(rBadJsonC.fallback, true);
  assert.equal(rBadJsonC.status, 200);
  assert.equal(rBadJsonC.reason, 'invalid_json');

  const rBadJsonP = await client.placeWorker({ contract: { objective: 'html response' } });
  assert.equal(rBadJsonP.ok, false);
  assert.equal(rBadJsonP.fallback, true);
  assert.equal(rBadJsonP.status, 200);
  assert.equal(rBadJsonP.reason, 'invalid_json');

  // Empty 200 body
  scenario = 'empty-200';
  const rEmpty = await client.complete({ prompt: 'empty body' });
  assert.equal(rEmpty.ok, false);
  assert.equal(rEmpty.fallback, true);
  assert.equal(rEmpty.status, 200);
  assert.equal(rEmpty.reason, 'invalid_json');

  // Timeout on stalled headers
  scenario = 'stall-headers';
  const rTimeoutH = await client.complete({ prompt: 'stall headers', timeoutMs: 120 });
  assert.equal(rTimeoutH.ok, false);
  assert.equal(rTimeoutH.fallback, true);
  assert.equal(rTimeoutH.status, 0);
  assert.equal(rTimeoutH.reason, 'timeout');

  // Timeout on stalled response body (proves timer is NOT cleared before body completes)
  scenario = 'stall-body';
  const rTimeoutB = await client.placeWorker({ contract: { objective: 'stall body' }, timeoutMs: 120 });
  assert.equal(rTimeoutB.ok, false);
  assert.equal(rTimeoutB.fallback, true);
  assert.equal(rTimeoutB.status, 0);
  assert.equal(rTimeoutB.reason, 'timeout');
});

test('probeRemoteHealth retries once on transient cold-start timeout without retrying explicit HTTP 503', async (t) => {
  let mode = 'timeout-then-ok';
  let healthHits = 0;
  const held = [];
  t.after(() => {
    for (const r of held) {
      try { r.destroy(); } catch {}
    }
  });

  const mock = await startMockTeciServer(t, (req, res) => {
    if (req.url === '/api/v1/teci/health') {
      healthHits += 1;
      if (mode === 'timeout-then-ok' && healthHits === 1) {
        held.push(res);
        return; // simulate cold-start boot timeout on first attempt
      }
      if (mode === '503') {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: { code: 'backend_unavailable' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        status: 'ready',
        backend_mode: 'live_private_teci',
        live_backend_available: true,
      }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });

  const notifications = [];
  const client = createTeciApiClient({
    getApiUrl: () => mock.baseUrl,
    localLlmUrl: 'http://127.0.0.1:9',
    isTeciApiEnabled: () => true,
    onRemoteHealth: (h) => notifications.push(h),
  });

  const recovered = await client.probeRemoteHealth({ timeoutMs: 550 });
  assert.equal(recovered.probed, true);
  assert.equal(recovered.reachable, true);
  assert.equal(recovered.attempts, 2);
  assert.equal(recovered.backendMode, 'live_private_teci');
  assert.equal(client.getStatusDetail().teciApiReachable, true);
  assert.equal(client.getApiStatus(), 'free-tier');
  assert.equal(healthHits, 2);
  assert.equal(notifications.at(-1)?.reachable, true);

  // Explicit HTTP 503 must fail fast on attempt 1 (no transient retry storm).
  mode = '503';
  const before503 = healthHits;
  const failed503 = await client.probeRemoteHealth({ timeoutMs: 1000 });
  assert.equal(failed503.reachable, false);
  assert.equal(failed503.httpStatus, 503);
  assert.equal(failed503.attempts, 1);
  assert.equal(healthHits - before503, 1);
  assert.equal(client.getStatusDetail().teciApiReachable, false);
});

test('probeLocalHealth opportunistically self-heals stale teciApiReachable=false after bounded backoff', async (t) => {
  let healthy = false;
  let healthHits = 0;
  const mock = await startMockTeciServer(t, (req, res) => {
    if (req.url === '/api/v1/teci/health') {
      healthHits += 1;
      if (!healthy) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, backend_mode: 'live_private_teci', live_backend_available: true }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });

  let fakeNow = Date.parse('2026-12-04T18:00:00.000Z');
  const notifications = [];
  const client = createTeciApiClient({
    getApiUrl: () => mock.baseUrl,
    localLlmUrl: 'http://127.0.0.1:9',
    isTeciApiEnabled: () => true,
    onRemoteHealth: (h) => notifications.push(h),
    now: () => fakeNow,
    remoteHealthRetryBackoffMs: 15_000,
  });

  const initial = await client.probeRemoteHealth({ timeoutMs: 1000 });
  assert.equal(initial.reachable, false);
  assert.equal(healthHits, 1);

  // Before backoff window elapses, probeLocalHealth must NOT spam remote /health.
  healthy = true;
  fakeNow += 5_000;
  await client.probeLocalHealth({ timeoutMs: 150 });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(healthHits, 1, 'must respect 15s backoff before re-probing');
  assert.equal(client.getStatusDetail().teciApiReachable, false);

  // Once 15s backoff elapses, probeLocalHealth triggers background self-heal.
  fakeNow += 11_000;
  await client.probeLocalHealth({ timeoutMs: 150 });
  for (let i = 0; i < 40 && healthHits < 2; i += 1) {
    await new Promise((r) => setTimeout(r, 20));
  }
  for (let i = 0; i < 40 && client.getStatusDetail().teciApiReachable !== true; i += 1) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(healthHits, 2);
  assert.equal(client.getStatusDetail().teciApiReachable, true);
  assert.equal(client.getApiStatus(), 'free-tier');
  assert.equal(notifications.at(-1)?.reachable, true);
});

test('single short-timeout placeWorker does not poison healthy teciApiReachable; 2nd consecutive timeout marks unreachable', async (t) => {
  let stallPlaceWorker = false;
  const held = [];
  t.after(() => {
    for (const r of held) {
      try { r.destroy(); } catch {}
    }
  });

  const mock = await startMockTeciServer(t, (req, res) => {
    if (req.url === '/api/v1/teci/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, backend_mode: 'live_private_teci', live_backend_available: true }));
      return;
    }
    if (req.url === '/api/v1/teci/place-worker') {
      if (stallPlaceWorker) {
        held.push(res);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, offload: true, decision: 'offload_teci_api', preview_output: '42', usage: { total_tokens: 10 } }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });

  const client = createTeciApiClient({
    getApiUrl: () => mock.baseUrl,
    localLlmUrl: 'http://127.0.0.1:9',
    isTeciApiEnabled: () => true,
  });

  const okHealth = await client.probeRemoteHealth({ timeoutMs: 1000 });
  assert.equal(okHealth.reachable, true);
  assert.equal(client.getApiStatus(), 'free-tier');

  // 1st short-timeout placeWorker (e.g. pre-turn assist budget) keeps healthy apiStatus intact.
  stallPlaceWorker = true;
  const t1 = await client.placeWorker({ contract: { objective: 'slow turn 1' }, timeoutMs: 120 });
  assert.equal(t1.ok, false);
  assert.equal(t1.reason, 'timeout');
  assert.equal(client.getStatusDetail().teciApiReachable, true);
  assert.equal(client.getApiStatus(), 'free-tier');

  // 2nd consecutive timeout truthfully flips reachable to false.
  const t2 = await client.placeWorker({ contract: { objective: 'slow turn 2' }, timeoutMs: 120 });
  assert.equal(t2.ok, false);
  assert.equal(t2.reason, 'timeout');
  assert.equal(client.getStatusDetail().teciApiReachable, false);
  assert.equal(client.getApiStatus(), 'offline-fallback');
});

test('DEFAULT_LOCAL_LLM_URL is empty and probeLocalHealth performs zero fetch when unset (#66 Finding #7)', async (t) => {
  assert.equal(DEFAULT_LOCAL_LLM_URL, '');
  let fetchCount = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetchCount += 1;
    throw new Error('fetch must not be called when localLlmUrl is empty and TECI API is disabled');
  });

  const client = createTeciApiClient({
    localLlmUrl: '',
    isTeciApiEnabled: () => false,
  });
  assert.equal(client.localLlmUrl, '');
  const res = await client.probeLocalHealth({ timeoutMs: 200 });
  assert.equal(fetchCount, 0);
  assert.equal(res.reachable, false);
  assert.equal(res.telemetry.localLlmReachable, false);
  assert.notEqual(res.apiStatus, 'local-gpu');
  assert.equal(client.getStatusDetail().localUrl, '');
});

test('healthSignal-bound auto-recovery self-heals stale teciApiReachable=false without probeLocalHealth polling', async (t) => {
  let healthy = false;
  let healthHits = 0;
  const mock = await startMockTeciServer(t, (req, res) => {
    if (req.url === '/api/v1/teci/health') {
      healthHits += 1;
      if (!healthy) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, backend_mode: 'live_private_teci', live_backend_available: true }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });

  const ctrl = new AbortController();
  t.after(() => ctrl.abort());
  const notifications = [];
  const client = createTeciApiClient({
    getApiUrl: () => mock.baseUrl,
    localLlmUrl: '',
    isTeciApiEnabled: () => true,
    healthSignal: ctrl.signal,
    remoteHealthRetryBackoffMs: 80,
    onRemoteHealth: (h) => notifications.push(h),
  });

  const initial = await client.probeRemoteHealth({ timeoutMs: 1000 });
  assert.equal(initial.reachable, false);
  assert.equal(healthHits, 1);

  // Flip backend healthy without calling probeLocalHealth(); unref'd recovery timer must self-heal.
  healthy = true;
  for (let i = 0; i < 40 && client.getStatusDetail().teciApiReachable !== true; i += 1) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(healthHits >= 2, `expected background timer retry, got ${healthHits}`);
  assert.equal(client.getStatusDetail().teciApiReachable, true);
  assert.equal(client.getApiStatus(), 'free-tier');
  assert.equal(notifications.at(-1)?.reachable, true);
});
test('hosted toolsenabled.ai requires a ToolsEnabled account API key: keyless makes 0 network calls, 401/403 fails closed cleanly, Bearer key succeeds, loopback stays keyless', async (t) => {
  assert.equal(isHostedTeciUrl(DEFAULT_TECI_API_URL), true);
  assert.equal(requiresTeciApiKey(DEFAULT_TECI_API_URL), true);
  assert.equal(isHostedTeciUrl('http://127.0.0.1:4591/api/v1/teci'), false);
  assert.equal(requiresTeciApiKey('http://127.0.0.1:4591/api/v1/teci'), false);

  let currentKey = null;
  let fetchCalls = 0;
  let lastAuthHeader = null;
  let mockMode = 'ok';

  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    fetchCalls += 1;
    lastAuthHeader = init?.headers?.authorization || init?.headers?.Authorization || null;
    if (mockMode === '401-revoked') {
      return new Response(JSON.stringify({
        ok: false,
        error: { code: 'invalid_api_key', message: 'Key revoked or invalid.', signup_url: TECI_API_SIGNUP_URL },
      }), { status: 401, headers: { 'content-type': 'application/json' } });
    }
    if (String(url).endsWith('/complete')) {
      return new Response(JSON.stringify({
        ok: true,
        model: 'teci-1',
        output: '42',
        usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({
      ok: true,
      offload: true,
      model: 'teci-1',
      decision: 'offload_teci_api',
      preview_output: '42',
      usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  });

  const savedNoProbes = process.env.TEHARNESS_DISABLE_REMOTE_PROBES;
  delete process.env.TEHARNESS_DISABLE_REMOTE_PROBES;
  t.after(() => {
    if (savedNoProbes !== undefined) process.env.TEHARNESS_DISABLE_REMOTE_PROBES = savedNoProbes;
  });

  const client = createTeciApiClient({
    getApiUrl: () => DEFAULT_TECI_API_URL,
    getApiKey: () => currentKey,
    localLlmUrl: '',
    isTeciApiEnabled: () => true,
  });

  // 1. Hosted keyless -> 0 network calls + apiStatus='key-required'
  assert.equal(client.getApiStatus(), 'key-required');
  const detailNoKey = client.getStatusDetail();
  assert.equal(detailNoKey.keylessPreview, false);
  assert.equal(detailNoKey.apiKeyRequired, true);
  assert.equal(detailNoKey.signupUrl, TECI_API_SIGNUP_URL);

  const pwNoKey = await client.placeWorker({ contract: { objective: 'What is 21 + 21?' }, includePreview: true });
  assert.equal(pwNoKey.ok, false);
  assert.equal(pwNoKey.remoteCalled, false);
  assert.equal(pwNoKey.fallback, true);
  assert.equal(pwNoKey.httpStatus, 401);
  assert.equal(pwNoKey.apiStatus, 'key-required');
  assert.equal(pwNoKey.reason, 'api_key_required');
  assert.equal(pwNoKey.signupUrl, TECI_API_SIGNUP_URL);

  const cmpNoKey = await client.complete({ prompt: 'What is 21 + 21?' });
  assert.equal(cmpNoKey.ok, false);
  assert.equal(cmpNoKey.remoteCalled, false);
  assert.equal(cmpNoKey.fallback, true);
  assert.equal(cmpNoKey.httpStatus, 401);
  assert.equal(cmpNoKey.apiStatus, 'key-required');
  assert.equal(cmpNoKey.reason, 'api_key_required');
  assert.equal(fetchCalls, 0, 'hosted keyless calls must make ZERO network requests');

  // 2. Hosted with synthetic revoked key -> HTTP 401 maps cleanly to invalid-key fail-closed fallback
  const badKey = ['teci', 'revoked', '000011112222'].join('_');
  currentKey = badKey;
  mockMode = '401-revoked';
  const pw401 = await client.placeWorker({ contract: { objective: 'What is 21 + 21?' }, includePreview: true });
  assert.equal(fetchCalls, 1);
  assert.equal(lastAuthHeader, `Bearer ${badKey}`);
  assert.equal(pw401.ok, false);
  assert.equal(pw401.remoteCalled, true);
  assert.equal(pw401.fallback, true);
  assert.equal(pw401.httpStatus, 401);
  assert.equal(pw401.apiStatus, 'invalid-key');
  assert.equal(pw401.reason, 'invalid_api_key');
  assert.equal(pw401.signupUrl, TECI_API_SIGNUP_URL);
  assert.equal(client.getApiStatus(), 'invalid-key');

  // 3. Updating to a valid key clears invalid-key automatically and sends Bearer header on /place-worker & /complete
  const goodKey = ['teci', 'acct', 'valid99998888'].join('_');
  currentKey = goodKey;
  mockMode = 'ok';
  assert.notEqual(client.getApiStatus(), 'invalid-key', 'replacing rejected key clears cached invalid-key error');

  const pwOk = await client.placeWorker({ contract: { objective: 'What is 21 + 21?' }, includePreview: true });
  assert.equal(pwOk.ok, true);
  assert.equal(pwOk.offload, true);
  assert.equal(lastAuthHeader, `Bearer ${goodKey}`);
  assert.equal(client.getApiStatus(), 'free-tier');

  const cmpOk = await client.complete({ prompt: 'What is 21 + 21?' });
  assert.equal(cmpOk.ok, true);
  assert.equal(cmpOk.output, '42');
  assert.equal(lastAuthHeader, `Bearer ${goodKey}`);
});
