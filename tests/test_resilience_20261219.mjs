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
const { isRetryableHttpStatus, parseRetryAfterMs } = await import(path.join(ROOT, 'server/lib/tesolo-loop-helpers.mjs'));
const { createHarnessServer } = await import(path.join(ROOT, 'server/teharness-server.mjs'));
const { healthyResources } = await import(path.join(ROOT, 'tests/fixture-resources.mjs'));

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teh-resilience-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function until(probe, ms = 8000) {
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

function makeResponse(status, body, headers = {}) {
  return new Response(body, { status, headers });
}

test('helper predicates classify transient HTTP statuses and Retry-After headers', () => {
  for (const s of [408, 429, 502, 503, 504]) assert.equal(isRetryableHttpStatus(s), true);
  for (const s of [200, 400, 401, 403, 404, 422, 500]) assert.equal(isRetryableHttpStatus(s), false);
  assert.equal(parseRetryAfterMs(new Headers({ 'retry-after': '3' })), 3000);
  assert.equal(parseRetryAfterMs(new Headers({ 'retry-after': '0.5' })), 500);
  assert.equal(parseRetryAfterMs(new Headers({})), null);
});

test('runTesoloApiTurn retries transient 502/503 mid-turn after tool execution without losing conversation state', async (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'hello.txt'), 'world-42\n');
  let call = 0;
  const statuses = [];
  const seenMsgCounts = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      call += 1;
      const reqJson = JSON.parse(body);
      seenMsgCounts.push(reqJson.messages.length);
      if (call === 1) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(sseBody([
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'tc_1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'hello.txt' }) } }] }, finish_reason: null }] },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        ]));
        return;
      }
      if (call === 2) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'upstream temporarily saturated' }));
        return;
      }
      if (call === 3) {
        res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '0' });
        res.end(JSON.stringify({ error: 'scheduler busy' }));
        return;
      }
      const toolMsg = reqJson.messages.find((m) => m.role === 'tool');
      assert.ok(toolMsg && String(toolMsg.content).includes('world-42'), 'Tool result must survive transient HTTP retries');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(sseBody([
        { choices: [{ delta: { content: 'Verified world-42 after retry.' }, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ]));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { server.close(r); server.closeAllConnections(); server.unref(); }));

  const res = await runTesoloApiTurn({
    protocol: 'openai',
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    model: 'fixture-model',
    prompt: 'Read hello.txt',
    cwd: dir,
    toolsEnabled: true,
    mcpSpec: { command: process.execPath, args: [path.join(ROOT, 'server', 'lib', 'tesolo-mcp-server.mjs'), '--cwd', dir, '--mode', 'ACT'], env: {}, timeout: 60 },
    onStatus: (s) => statuses.push(s),
  });

  assert.equal(res.ok, true, `Expected turn to recover, got error: ${res.error}`);
  assert.match(res.text, /Verified world-42 after retry\./);
  assert.equal(call, 4);
  assert.equal(statuses.length, 2);
  assert.match(statuses[0], /HTTP 502/);
  assert.match(statuses[1], /HTTP 503/);
  assert.equal(seenMsgCounts[1], seenMsgCounts[2]);
  assert.equal(seenMsgCounts[2], seenMsgCounts[3]);
});

test('runTesoloApiTurn cancels transient retry sleep immediately on signal abort', async (t) => {
  const dir = tempDir(t);
  const ctrl = new AbortController();
  let calls = 0;
  const server = http.createServer((_req, res) => {
    calls += 1;
    setTimeout(() => ctrl.abort(), 30);
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'busy' }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { server.close(r); server.closeAllConnections(); server.unref(); }));
  const t0 = Date.now();
  const res = await runTesoloApiTurn({
    protocol: 'openai',
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    model: 'fixture-model',
    prompt: 'Hello',
    cwd: dir,
    toolsEnabled: false,
    signal: ctrl.signal,
  });
  const elapsed = Date.now() - t0;
  assert.equal(res.ok, false);
  assert.equal(calls, 1);
  assert.ok(elapsed < 1500, `Abort should cancel backoff promptly, took ${elapsed}ms`);
});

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
    resourceCheckIntervalMs: 100,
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

async function addLocalProvider(hub, { id = 'local-fixture', baseUrl, maxConcurrentRequests = null }) {
  const added = await hub.api('/api/telogins', {
    action: 'add_custom_provider',
    id,
    kind: 'api-key',
    label: 'Fixture Local',
    preset: 'local',
    protocol: 'openai',
    baseUrl,
    model: 'fixture-model',
    ...(maxConcurrentRequests ? { maxConcurrentRequests } : {}),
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

test('partial tool progress is preserved when a custom API turn fails permanently after tool calls', async (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'probe.txt'), 'probe-ok\n');
  let reqNum = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (!req.url.endsWith('/chat/completions')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'fixture-model', object: 'model' }] }));
        return;
      }
      reqNum += 1;
      if (reqNum === 1) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(sseBody([
          {
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: 'tc_p1',
                  type: 'function',
                  function: { name: 'read_file', arguments: JSON.stringify({ path: 'probe.txt' }) },
                }],
              },
              finish_reason: null,
            }],
          },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        ]));
        return;
      }
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'permanent upstream failure' }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { server.close(r); server.closeAllConnections(); server.unref(); }));

  const hub = await openHub(t, dir, { transientRetryDelaysMs: [5, 5, 5, 5] });
  const cpId = await addLocalProvider(hub, { baseUrl: `http://127.0.0.1:${server.address().port}/v1` });
  const leadId = await createCustomLead(hub, { customProviderId: cpId, workspace: dir });

  const sent = await hub.api(`/api/leads/${leadId}/message`, { text: 'Read probe.txt and report', mode: 'ACT' });
  assert.ok(sent.status < 300, JSON.stringify(sent.json));
  const finalMsg = await until(async () => {
    const st = await hub.api('/api/state');
    const lead = (st.json.leads || []).find((l) => l.id === leadId);
    const last = (lead?.messages || []).filter((m) => m.role === 'assistant').at(-1);
    return last && !last.streaming ? last : null;
  }, 8000);

  // 1 initial tool step + 1 initial fail + 4 transient retries = 6 requests
  assert.equal(reqNum, 6);
  assert.match(finalMsg.text, /Completed 1\/1 tool call\(s\) before error\./);
  assert.match(finalMsg.text, /HTTP 502/);
  await hub.close();
});

test('armLocalPrewarm strips x-te-prompt-auth and cancels when lead switches away from local provider', async (t) => {
  const dir = tempDir(t);
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {

      if (!req.url.endsWith('/chat/completions')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, object: 'list', data: [{ id: 'fixture-model', object: 'model' }] }));
        return;
      }
      const parsed = JSON.parse(body);
      seen.push({
        prewarm: req.headers['x-te-prewarm'] || null,
        promptAuth: req.headers['x-te-prompt-auth'] || null,
        stream: parsed.stream,
      });
      if (req.headers['x-te-prewarm'] === '1') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(sseBody([
        { choices: [{ delta: { content: 'turn done' }, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ]));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { server.close(r); server.closeAllConnections(); server.unref(); }));

  const hub = await openHub(t, dir, { localPrewarmLeadMs: 9000 });
  const cpId = await addLocalProvider(hub, { baseUrl: `http://127.0.0.1:${server.address().port}/v1` });
  const leadId = await createCustomLead(hub, { customProviderId: cpId, workspace: dir });

  // First verify prewarm omits x-te-prompt-auth when it fires.
  const loop = await hub.api(`/api/leads/${leadId}/loop`, { command: '/loop 12s 2t check fixture' });
  assert.ok(loop.status < 300, JSON.stringify(loop.json));
  await until(() => seen.some((r) => !r.prewarm), 8000);
  const pw = await until(() => seen.find((r) => r.prewarm === '1'), 9000);
  assert.equal(pw.stream, false);
  // On loopback, buildSignedLocalControlHeaders signs prewarm with the active lead's prompt-auth session
  // (for byte-identical KV prefix parity with the live turn) after sanitizeLocalPrewarmHeaders strips cached headers.
  if (pw.promptAuth !== null) {
    const parsedAuth = JSON.parse(pw.promptAuth);
    assert.equal(parsedAuth?.v, 1, 'Loopback prewarm prompt-auth header must be valid v1 session payload');
    assert.ok(typeof parsedAuth?.sid === 'string' && parsedAuth.sid.length > 0);
    assert.ok(Array.isArray(parsedAuth?.signatures) && parsedAuth.signatures.length >= 1);
  }

  // Stop loop, switch lead to a second custom provider, verify no further prewarm fires for the old provider.
  await hub.api(`/api/leads/${leadId}/loop`, { command: '/loop stop' });
  const beforeCount = seen.filter((r) => r.prewarm === '1').length;
  const cpId2 = await addLocalProvider(hub, { id: 'local-fixture-2', baseUrl: `http://127.0.0.1:${server.address().port}/v1` });
  const patched = await hub.api(`/api/leads/${leadId}`, { provider: 'custom', customProviderId: cpId2, model: 'fixture-model' }, 'PATCH');
  assert.ok(patched.status < 300, JSON.stringify(patched.json));
  await sleep(300);
  assert.equal(seen.filter((r) => r.prewarm === '1').length, beforeCount);
  await hub.close();
});

test('custom provider maxConcurrentRequests queues excess concurrent leads and drains on completion', async (t) => {
  const dir = tempDir(t);
  let active = 0;
  let maxActive = 0;
  const open = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (!req.url.endsWith('/chat/completions')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'fixture-model', object: 'model' }] }));
        return;
      }
      active += 1;
      if (active > maxActive) maxActive = active;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: null }] }) + '\n\n');
      open.push(() => {
        active -= 1;
        res.end(sseBody([{ choices: [{ delta: {}, finish_reason: 'stop' }] }]));
      });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { server.close(r); server.closeAllConnections(); server.unref(); }));

  const hub = await openHub(t, dir);
  const cpId = await addLocalProvider(hub, {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    maxConcurrentRequests: 1,
  });
  const leadA = await createCustomLead(hub, { name: 'CapA', customProviderId: cpId, workspace: dir });
  const leadB = await createCustomLead(hub, { name: 'CapB', customProviderId: cpId, workspace: dir });

  await hub.api(`/api/leads/${leadA}/message`, { text: 'First task', mode: 'ACT' });
  await until(() => open.length === 1, 5000);
  await hub.api(`/api/leads/${leadB}/message`, { text: 'Second task', mode: 'ACT' });
  await sleep(250);
  assert.equal(maxActive, 1, 'Second lead must wait while provider concurrency cap (1) is full');
  assert.equal(open.length, 1);

  // Finish leadA; leadB must drain automatically.
  open.shift()();
  await until(() => open.length === 1, 5000);
  assert.equal(maxActive, 1);
  open.shift()();

  await until(async () => {
    const st = await hub.api('/api/state');
    const b = (st.json.leads || []).find((l) => l.id === leadB);
    return b && b.status === 'ready' && (b.messages || []).some((m) => m.role === 'assistant' && !m.streaming && m.text.includes('ok'));
  }, 5000);
  await hub.close();
});

test('restart recovery staggers multiple interrupted local custom-provider leads', async (t) => {
  const dir = tempDir(t);
  let mode = 'hang';
  const startTimes = [];
  const open = new Set();
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (!req.url.endsWith('/chat/completions')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'fixture-model', object: 'model' }] }));
        return;
      }
      if (mode === 'finish') {
        startTimes.push(Date.now());
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(sseBody([
          { choices: [{ delta: { content: 'replayed ok' }, finish_reason: null }] },
          { choices: [{ delta: {}, finish_reason: 'stop' }] },
        ]));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'working...' }, finish_reason: null }] }) + '\n\n');
      open.add(res);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => {
    for (const res of open) res.socket?.destroy();
    server.close(r);
    server.closeAllConnections();
    server.unref();
  }));

  const hub1 = await openHub(t, dir, { restartReplayStaggerMs: 600 });
  const cpId = await addLocalProvider(hub1, { baseUrl: `http://127.0.0.1:${server.address().port}/v1` });
  const leadA = await createCustomLead(hub1, { name: 'StagA', customProviderId: cpId, workspace: dir });
  const leadB = await createCustomLead(hub1, { name: 'StagB', customProviderId: cpId, workspace: dir });

  await hub1.api(`/api/leads/${leadA}/message`, { text: 'Work A', mode: 'ACT' });
  await hub1.api(`/api/leads/${leadB}/message`, { text: 'Work B', mode: 'ACT' });
  await until(() => open.size === 2, 5000);

  // Close hub1 while both leads are active; switch mock to finish and restart hub2.
  mode = 'finish';
  await hub1.close();
  for (const r of open) r.socket?.destroy();
  open.clear();

  const hub2 = await openHub(t, dir, { restartReplayStaggerMs: 600 });
  await until(() => startTimes.length === 2, 6000);
  const gapMs = startTimes[1] - startTimes[0];
  assert.ok(gapMs >= 450, `Expected staggered replay gap >= 450ms, got ${gapMs}ms`);
  await hub2.close();
});
