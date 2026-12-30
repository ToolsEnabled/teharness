#!/usr/bin/env node
/**
 * test_universal_providers.mjs — Round 17 unit & integration tests for:
 *   1. Current-gen model catalog, legacy alias compatibility, computers[], detectedExtraClis[]
 *   2. OpenAI-compatible HTTP turns (JSON + SSE + usage + URL normalization)
 *   3. Anthropic-compatible HTTP turns (JSON + SSE + usage + headers)
 *   4. Custom CLI safe `shell: false` execution ({prompt} arg + stdin pipe + env key) & shell-injection refusal
 *   5. Masked 0600 custom provider persistence with zero plaintext key leaks
 *   6. Mid-conversation cross-vendor PATCH /api/leads/:id session reset, handoff divider, & prompt injection
 *
 * Uses 100% local loopback HTTP mocks and local `node -e` child processes (zero paid API calls).
 */
import { localFetch } from './fixture-http.mjs';
import { healthyResources } from './fixture-resources.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { resolveLocalCommand, spawnLocalCommand } from '../server/lib/local-command.mjs';

import {
  createLocalTeloginsStore,
  EXTRA_CLI_CATALOG,
  refreshCliPathCacheAsync,
  isSafeCliCommand,
} from '../server/lib/telogins-local.mjs';
import {
  resolveApiEndpointUrl,
  executeApiKeyTurn,
  executeCustomCliTurn,
} from '../server/lib/engine-drivers.mjs';
import {
  createHarnessServer,
  resolveProviderModel,
} from '../server/teharness-server.mjs';

function makeTempDir(prefix = 'teharness-r17-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Windows npm launchers preserve argv in paths with spaces and reject unrecognized wrappers', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = makeTempDir('TEHarness CLI ');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.toUpperCase() === 'PATH') delete env[key];
  env.Path = dir;
  fs.writeFileSync(path.join(dir, 'list args.js'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
  const shim = [
    '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b',
    ':start', 'SETLOCAL', 'CALL :find_dp0', 'IF EXIST "%dp0%\\node.exe" (',
    'SET "_prog=%dp0%\\node.exe"', ') ELSE (', 'SET "_prog=node"', 'SET PATHEXT=%PATHEXT:;.JS;=;%', ')',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%dp0%\\list args.js" %*',
  ].join('\r\n');
  const wrapper = path.join(dir, 'list.cmd');
  fs.writeFileSync(wrapper, shim);
  const discover = async () => (await refreshCliPathCacheAsync({ pathEnv: dir, bins: ['list'] })).launches.get('list');
  assert.deepEqual(await discover(), { executable: process.execPath, prefix: [path.join(dir, 'list args.js')] });
  const args = ['two words', 'A&B', '100%', '"quoted"', ''];
  const child = spawnLocalCommand('list', args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(output), args);
  fs.writeFileSync(wrapper, '@echo off\r\nset EXTRA=required\r\n"' + process.execPath + '" %*\r\n');
  assert.equal(resolveLocalCommand('list', env), null);
  assert.equal(await discover(), undefined);
  fs.writeFileSync(wrapper, '@echo off\r\n"' + process.execPath + '" %*\r\n');
  assert.deepEqual(resolveLocalCommand('list', env), { executable: process.execPath, prefix: [] });
  assert.deepEqual(await discover(), { executable: process.execPath, prefix: [] });
});

async function startMockServer(handler) {
  const srv = http.createServer((req, res) => {
    if (req.url === '/v1/auth/session') { req.resume(); res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not_found"}'); return; }
    return handler(req, res);
  });
  srv.keepAliveTimeout = 30_000;
  srv.headersTimeout = 35_000;
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  return {
    server: srv,
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => {
      srv.closeIdleConnections?.();
      srv.closeAllConnections?.();
      srv.close(() => resolve());
    }),
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch (err) { reject(err); }
    });
    req.on('error', reject);
  });
}

async function waitForLeadReady(baseUrl, leadId, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const res = await localFetch(`${baseUrl}/api/state`);
      if (res.ok) {
        const snap = await res.json();
        const lead = snap.leads.find((l) => l.id === leadId);
        if (lead && lead.status === 'ready') return { snap, lead };
      }
      lastErr = null;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for lead ${leadId} to become ready${lastErr ? ` (last error: ${lastErr.message})` : ''}`);
}

test('current-gen model catalog & backward-compatible legacy aliases resolve cleanly', () => {
  assert.equal(resolveProviderModel('claude', 'claude-opus-4-6').id, 'claude-opus-5-5');
  assert.equal(resolveProviderModel('claude', 'claude-sonnet-4-6').id, 'claude-sonnet-5-5');
  assert.equal(resolveProviderModel('claude', 'claude-haiku-4-5').id, 'claude-haiku-5-5');
  assert.equal(resolveProviderModel('claude', 'claude-fable-5-2').short, 'Fable 5.2');
  assert.deepEqual(resolveProviderModel('claude', 'claude-opus-5-5').efforts, ['low', 'medium', 'high', 'xhigh', 'max']);

  assert.equal(resolveProviderModel('codex', 'gpt-5.3-codex').id, 'gpt-6.2-sol');
  assert.equal(resolveProviderModel('codex', 'gpt-5.3-codex-spark').id, 'gpt-6.3-astra', 'an old name means the newest model of its family');
  assert.equal(resolveProviderModel('codex', 'gpt-5.2-codex').id, 'gpt-6.2-sol');
  assert.equal(resolveProviderModel('codex', 'gpt-6.1-sol').id, 'gpt-6.1-sol', 'a version that is offered stays');
  assert.deepEqual(resolveProviderModel('codex', 'gpt-6.2-sol').efforts, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  assert.equal(resolveProviderModel('codex', 'gpt-6.1-terra').id, 'gpt-6.1-terra');

  assert.equal(resolveProviderModel('antigravity', 'gemini-4-neon').id, 'gemini-4-neon');
  assert.equal(resolveProviderModel('antigravity', 'gemini-4-neon-xhigh').id, 'gemini-4-neon');
  assert.equal(resolveProviderModel('antigravity', 'gemini-4-pro').id, 'gemini-4-carbon');
  assert.equal(resolveProviderModel('antigravity', 'gemini-4-hydrogen').id, 'gemini-4-hydrogen');
  assert.equal(resolveProviderModel('antigravity', 'gemini-4-flash').id, 'gemini-4-hydrogen');
  assert.equal(resolveProviderModel('antigravity', 'gemini-3.8-flash').id, 'gemini-4-hydrogen');
  assert.equal(resolveProviderModel('antigravity', 'gemini-pro-orchestrator-neon').id, 'gemini-pro-orchestrator-neon');

  assert.equal(resolveProviderModel('grok', 'grok-4.6').id, 'grok-4.6');
  assert.equal(resolveProviderModel('grok', 'grok-4.7-build-fast').short, 'Grok Fast');
  assert.equal(resolveProviderModel('grok', 'grok-4.7-code').id, 'grok-4.7');
  assert.equal(resolveProviderModel('grok', 'grok-4.7-fast').id, 'grok-4.7-build-fast');
  assert.deepEqual(resolveProviderModel('grok', 'grok-4.7').efforts, ['low', 'medium', 'high', 'xhigh']);

  assert.equal(resolveProviderModel('teci', 'teci-2b-moe-v2.6').id, 'teci-preview');
  assert.equal(resolveProviderModel('teci', 'teci-preview').short, 'TECI 1');
  assert.deepEqual(resolveProviderModel('teci', 'teci-preview').efforts, ['low', 'medium', 'high']);
});

test('OpenAI-compatible HTTP turn handles URL normalization, plain JSON, and SSE streams + usage', async () => {
  assert.equal(resolveApiEndpointUrl('http://127.0.0.1:11434', 'openai'), 'http://127.0.0.1:11434/v1/chat/completions');
  assert.equal(resolveApiEndpointUrl('http://127.0.0.1:11434/v1', 'openai'), 'http://127.0.0.1:11434/v1/chat/completions');
  assert.equal(resolveApiEndpointUrl('http://127.0.0.1:11434/custom/chat/completions', 'openai'), 'http://127.0.0.1:11434/custom/chat/completions');

  const received = [];
  const dummyKey = ['demo', 'openai', 'token', '99887766'].join('_');
  const mock = await startMockServer(async (req, res) => {
    const body = await readBody(req);
    received.push({ url: req.url, auth: req.headers.authorization, body });

    if (body.model === 'mock-json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'Hello from OpenAI JSON mock' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 17, completion_tokens: 9 },
      }));
      return;
    }

    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Stream ' } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'OK!' } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 21, completion_tokens: 11 } })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });

  try {
    // 1. Plain JSON turn (baseUrl without /v1 -> auto-appends /v1/chat/completions)
    const jsonRes = await executeApiKeyTurn({
      protocol: 'openai',
      baseUrl: mock.url,
      apiKey: dummyKey,
      model: 'mock-json',
      prompt: 'Ping JSON',
      timeoutMs: 15_000,
    });
    assert.equal(jsonRes.ok, true);
    assert.equal(jsonRes.text, 'Hello from OpenAI JSON mock');
    assert.equal(jsonRes.usage.inputTokens, 17);
    assert.equal(jsonRes.usage.outputTokens, 9);
    assert.equal(jsonRes.usage.totalTokens, 26);
    assert.equal(received[0].url, '/v1/chat/completions');
    assert.equal(received[0].auth, `Bearer ${dummyKey}`);

    // 2. SSE streaming turn (baseUrl ending in /v1 -> appends /chat/completions)
    const deltas = [];
    const sseRes = await executeApiKeyTurn({
      protocol: 'openai',
      baseUrl: `${mock.url}/v1`,
      apiKey: dummyKey,
      model: 'mock-sse',
      prompt: 'Ping SSE',
      timeoutMs: 15_000,
      onDelta: (chunk) => deltas.push(chunk),
    });
    assert.equal(sseRes.ok, true);
    assert.deepEqual(deltas, ['Stream ', 'OK!']);
    assert.equal(sseRes.text, 'Stream OK!');
    assert.equal(sseRes.usage.inputTokens, 21);
    assert.equal(sseRes.usage.outputTokens, 11);
    assert.equal(sseRes.usage.totalTokens, 32);
    assert.equal(received[1].url, '/v1/chat/completions');
  } finally {
    await mock.close();
  }
});

test('Anthropic-compatible HTTP turn handles headers, JSON, and SSE streams + usage', async () => {
  assert.equal(resolveApiEndpointUrl('http://127.0.0.1:9999', 'anthropic'), 'http://127.0.0.1:9999/v1/messages');
  assert.equal(resolveApiEndpointUrl('http://127.0.0.1:9999/v1', 'anthropic'), 'http://127.0.0.1:9999/v1/messages');

  const received = [];
  const dummyKey = ['demo', 'anthro', 'token', '55443322'].join('_');
  const mock = await startMockServer(async (req, res) => {
    const body = await readBody(req);
    received.push({
      url: req.url,
      apiKeyHeader: req.headers['x-api-key'],
      versionHeader: req.headers['anthropic-version'],
      body,
    });

    if (body.model === 'claude-json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        content: [{ type: 'text', text: 'Anthropic JSON reply' }],
        usage: { input_tokens: 30, output_tokens: 14 },
        stop_reason: 'end_turn',
      }));
      return;
    }

    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 40 } } })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Claude ' } })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'streamed' } })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 19 } })}\n\n`);
    res.end();
  });

  try {
    const rJson = await executeApiKeyTurn({
      protocol: 'anthropic',
      baseUrl: mock.url,
      apiKey: dummyKey,
      model: 'claude-json',
      prompt: 'Test Anthropic JSON',
      timeoutMs: 15_000,
    });
    assert.equal(rJson.ok, true);
    assert.equal(rJson.text, 'Anthropic JSON reply');
    assert.equal(rJson.usage.inputTokens, 30);
    assert.equal(rJson.usage.outputTokens, 14);
    assert.equal(received[0].url, '/v1/messages');
    assert.equal(received[0].apiKeyHeader, dummyKey);
    assert.equal(received[0].versionHeader, '2023-06-01');
    assert.equal(received[0].body.max_tokens, 4096);

    const deltas = [];
    const rSse = await executeApiKeyTurn({
      protocol: 'anthropic',
      baseUrl: `${mock.url}/v1`,
      apiKey: dummyKey,
      model: 'claude-sse',
      prompt: 'Test Anthropic SSE',
      timeoutMs: 15_000,
      onDelta: (c) => deltas.push(c),
    });
    assert.equal(rSse.ok, true);
    assert.deepEqual(deltas, ['Claude ', 'streamed']);
    assert.equal(rSse.text, 'Claude streamed');
    assert.equal(rSse.usage.inputTokens, 40);
    assert.equal(rSse.usage.outputTokens, 19);
    assert.equal(rSse.usage.totalTokens, 59);
  } finally {
    await mock.close();
  }
});

test('Custom CLI adapter runs safely with shell:false ({prompt} arg + stdin pipe) and refuses shell injection', async () => {
  // 1. Shell metacharacter refusal in command
  const unsafeCommands = [
    'node; echo pwned',
    'node | cat',
    'node && id',
    '$(whoami)',
    'node`id`',
    'node > /tmp/out',
    'node < /etc/passwd',
    'node -e 1',
  ];
  for (const bad of unsafeCommands) {
    assert.equal(isSafeCliCommand(bad), false, `expected unsafe command rejected: ${bad}`);
    await assert.rejects(
      () => executeCustomCliTurn({ command: bad, argsTemplate: ['{prompt}'], prompt: 'hi' }),
      (err) => err && err.code === 'UNSAFE_CLI_COMMAND',
    );
  }

  // 2. {prompt} and {model} argv substitution (metachars inside prompt remain literal data, never executed by shell)
  const metacharPrompt = 'literal $(echo NO_SHELL) ; && | `uname`';
  const argDeltas = [];
  const argRes = await executeCustomCliTurn({
    command: process.execPath,
    argsTemplate: [
      '-e',
      'process.stdout.write("ARG=" + process.argv[1] + "|MODEL=" + process.argv[2])',
      '{prompt}',
      '{model}',
    ],
    prompt: metacharPrompt,
    model: 'demo-cli-v1',
    onDelta: (c) => argDeltas.push(c),
  });
  assert.equal(argRes.ok, true);
  assert.equal(argRes.usedStdin, false);
  assert.equal(argRes.text, `ARG=${metacharPrompt}|MODEL=demo-cli-v1`);
  assert.equal(argDeltas.join(''), argRes.text);

  // 3. Stdin piping when {prompt} is absent + envVarName injection + secret redaction on stdout
  const secretToken = ['custom', 'cli', 'secret', '77665544'].join('_');
  const stdinRes = await executeCustomCliTurn({
    command: process.execPath,
    argsTemplate: [
      '-e',
      'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>process.stdout.write("IN=" + s + "|HAS_ENV=" + Boolean(process.env.DEMO_CUSTOM_CLI_KEY) + "|LEAK=" + process.env.DEMO_CUSTOM_CLI_KEY))',
    ],
    prompt: 'piped over stdin cleanly',
    envVarName: 'DEMO_CUSTOM_CLI_KEY',
    apiKey: secretToken,
  });
  assert.equal(stdinRes.ok, true);
  assert.equal(stdinRes.usedStdin, true);
  assert.ok(stdinRes.text.includes('IN=piped over stdin cleanly|HAS_ENV=true|LEAK=[REDACTED]'));
  assert.equal(stdinRes.text.includes(secretToken), false, 'raw apiKey must never leak in CLI stdout');
});

test('custom CLI handles asynchronous stdin closure while preserving the child exit outcome', async () => {
  async function run(code, exitCode) {
    return executeCustomCliTurn({
      command: process.execPath,
      argsTemplate: ['-e', ''],
      prompt: 'Work prompt for the fixture',
      spawnImpl() {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.stdin = new Writable({
          write(_data, _encoding, callback) {
            queueMicrotask(() => callback(Object.assign(new Error('Fixture stdin error'), { code })));
          },
        });
        setImmediate(() => {
          child.stdout.end('Fixture output');
          child.emit('close', exitCode);
        });
        return child;
      },
    });
  }
  const ignored = await run('EPIPE', 0);
  assert.equal(ignored.ok, true);
  assert.equal(ignored.text, 'Fixture output');
  assert.equal((await run('EPIPE', 7)).error, 'exit_code_7');
  assert.equal((await run('EIO', 0)).error, 'Fixture stdin error');
});

test('TELogins persists custom providers in 0600 file with zero plaintext key leaks across API & state files', async () => {
  const stateDir = makeTempDir('teharness-r17-sec-');
  const rawSecret = ['local', 'custom', 'secret', '1122334455'].join('_');
  const instance = createHarnessServer({
    port: 0,
    stateDir,
    execMode: 'preview',
    localLlmUrl: 'http://127.0.0.1:9',
    probeVersionsOnStart: false,
  });

  try {
    const { url } = await instance.listen();

    // Reject unsafe shell-metachar custom CLI command
    const badRes = await localFetch(`${url}/api/telogins`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'add_custom_provider',
        kind: 'custom-cli',
        label: 'Bad CLI',
        command: 'aider; rm -rf /',
        argsTemplate: ['{prompt}'],
      }),
    });
    assert.equal(badRes.status, 400);
    const badJson = await badRes.json();
    assert.equal(badJson.ok, false);
    assert.equal(badJson.error, 'invalid_cli_command');

    // Add valid custom OpenAI-compat API key provider
    const addRes = await localFetch(`${url}/api/telogins`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'add_custom_provider',
        id: 'custom-openrouter-test',
        kind: 'api-key',
        preset: 'openrouter',
        protocol: 'openai',
        label: 'OpenRouter Local Mock',
        baseUrl: 'http://127.0.0.1:11434/v1',
        model: 'deepseek/deepseek-r1',
        apiKey: rawSecret,
      }),
    });
    assert.equal(addRes.status, 200);
    const addJson = await addRes.json();
    assert.equal(addJson.ok, true);
    assert.equal(addJson.result.id, 'custom-openrouter-test');
    assert.equal(addJson.result.hasApiKey, true);
    assert.ok(addJson.result.apiKeyMasked && addJson.result.apiKeyMasked.includes('••••'));
    assert.equal(JSON.stringify(addJson).includes(rawSecret), false, 'raw key must never appear in POST /api/telogins response');

    // Verify GET /api/telogins & GET /api/state expose sanitized customProviders, detectedExtraClis, computers
    const tlText = await (await localFetch(`${url}/api/telogins`)).text();
    assert.equal(tlText.includes(rawSecret), false, 'raw key must never appear in GET /api/telogins');
    const tl = JSON.parse(tlText);
    assert.ok(Array.isArray(tl.detectedExtraClis) && tl.detectedExtraClis.length === EXTRA_CLI_CATALOG.length);
    for (const expectedBin of ['aider', 'opencode', 'gemini', 'goose', 'cline', 'copilot']) {
      assert.ok(tl.detectedExtraClis.some((c) => c.bin === expectedBin), `missing extra CLI ${expectedBin}`);
    }

    const stText = await (await localFetch(`${url}/api/state`)).text();
    assert.equal(stText.includes(rawSecret), false, 'raw key must never appear in GET /api/state');
    const st = JSON.parse(stText);
    assert.ok(Array.isArray(st.computers) && st.computers.length >= 1);
    assert.equal(st.computers[0].id, 'local');
    assert.equal(st.computers[0].name, 'This computer');
    assert.equal(st.computers[0].status, 'online');
    assert.ok(Array.isArray(st.computers[0].clis));
    assert.ok(Array.isArray(st.customProviders) && st.customProviders.some((c) => c.id === 'custom-openrouter-test'));

    // Toggle and check
    const togRes = await localFetch(`${url}/api/telogins`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'toggle_custom_provider', id: 'custom-openrouter-test', enabled: false }),
    });
    const togJson = await togRes.json();
    assert.equal(togJson.ok, true);
    assert.equal(togJson.result.enabled, false);

    // Check 0600 file permissions & zero plaintext leak in harness-state.json / events.jsonl
    await instance.store.flush();
    const teloginsFile = path.join(stateDir, 'telogins-local.json');
    if (process.platform !== 'win32') {
      const mode = (fs.statSync(teloginsFile).mode & 0o777).toString(8).padStart(4, '0');
      assert.equal(mode, '0600');
    }
    const stateFileText = fs.readFileSync(path.join(stateDir, 'harness-state.json'), 'utf8');
    assert.equal(stateFileText.includes(rawSecret), false, 'raw key must never be written to harness-state.json');
    const eventsPath = path.join(stateDir, 'events.jsonl');
    if (fs.existsSync(eventsPath)) {
      const eventsText = fs.readFileSync(eventsPath, 'utf8');
      assert.equal(eventsText.includes(rawSecret), false, 'raw key must never appear in events.jsonl');
    }

    // Verify reload from disk restores secret internally while keeping public snapshot masked
    const reloaded = createLocalTeloginsStore({ stateDir, readOnly: true });
    const priv = reloaded.getCustomProviderWithSecret('custom-openrouter-test');
    assert.equal(priv.apiKey, rawSecret);
    const pub = reloaded.getPublicSnapshot();
    assert.equal(JSON.stringify(pub).includes(rawSecret), false);

    // Remove custom provider
    const rmRes = await localFetch(`${url}/api/telogins`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'remove_custom_provider', id: 'custom-openrouter-test' }),
    });
    const rmJson = await rmRes.json();
    assert.equal(rmJson.ok, true);
    assert.equal(rmJson.state.customProviders.length, 0);
  } finally {
    await instance.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Mid-conversation cross-vendor switch resets sessions, builds & injects handoff context, and appends handoff divider', async () => {
  const stateDir = makeTempDir('teharness-r17-handoff-');
  const receivedPrompts = [];

  const mockOpenAi = await startMockServer(async (req, res) => {
    const body = await readBody(req);
    const content = body.messages?.[body.messages.length - 1]?.content || '';
    receivedPrompts.push({ target: 'openai', content });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: `OpenAI-Mock ack (${content.length} chars)` }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 15, completion_tokens: 10 },
    }));
  });

  const mockAnthropic = await startMockServer(async (req, res) => {
    const body = await readBody(req);
    const content = body.messages?.[body.messages.length - 1]?.content || '';
    receivedPrompts.push({ target: 'anthropic', content });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      content: [{ type: 'text', text: `Anthropic-Mock received handoff=${content.includes('[Context handoff')}` }],
      usage: { input_tokens: 24, output_tokens: 12 },
      stop_reason: 'end_turn',
    }));
  });

  const instance = createHarnessServer({
    port: 0,
    stateDir,
    execMode: 'live-cli',
    localLlmUrl: 'http://127.0.0.1:9',
    probeVersionsOnStart: false,
    readResources: healthyResources,
  });
  try {
    const { url } = await instance.listen();

    // Register two custom API providers + one custom CLI provider
    for (const payload of [
      {
        action: 'add_custom_provider',
        id: 'cp-openai-mock',
        kind: 'api-key',
        protocol: 'openai',
        label: 'Mock OpenAI',
        baseUrl: mockOpenAi.url,
        model: 'mock-gpt-1',
        apiKey: 'demo_key_openai_0001',
      },
      {
        action: 'add_custom_provider',
        id: 'cp-anthro-mock',
        kind: 'api-key',
        protocol: 'anthropic',
        label: 'Mock Anthropic',
        baseUrl: mockAnthropic.url,
        model: 'mock-claude-1',
        apiKey: 'demo_key_anthro_0002',
      },
      {
        action: 'add_custom_provider',
        id: 'cp-cli-mock',
        kind: 'custom-cli',
        label: 'Mock Custom CLI',
        command: process.execPath,
        argsTemplate: ['-e', 'process.stdout.write("CLI_GOT:" + process.argv[1])', '{prompt}'],
        model: 'node-echo',
      },
    ]) {
      const r = await localFetch(`${url}/api/telogins`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.equal(r.status, 200);
    }

    // 1. Spawn a lead on custom OpenAI provider
    const spawnRes = await localFetch(`${url}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Universal Switch Test',
        provider: 'custom',
        customProviderId: 'cp-openai-mock',
        computerId: 'local',
        mode: 'ACT',
      }),
    });
    assert.equal(spawnRes.status, 201);
    const { lead: spawned } = await spawnRes.json();
    assert.equal(spawned.provider, 'custom');
    assert.equal(spawned.customProviderId, 'cp-openai-mock');
    assert.equal(spawned.computerId, 'local');

    // 2. Send Turn 1 on Mock OpenAI
    const msg1Res = await localFetch(`${url}/api/leads/${spawned.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Remember this exact marker: ALPHA-7391-HANDOFF' }),
    });
    assert.equal(msg1Res.status, 200);
    const afterTurn1 = await waitForLeadReady(url, spawned.id);
    assert.ok(afterTurn1.lead.messages.some((m) => m.role === 'assistant' && m.text.includes('OpenAI-Mock ack')));
    assert.equal(afterTurn1.lead.tokensUsed, 25);

    // 3. Switch mid-conversation to Mock Anthropic -> verifies handoff marker, session reset, pendingHandoffContext
    const patchRes = await localFetch(`${url}/api/leads/${spawned.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'custom',
        customProviderId: 'cp-anthro-mock',
        model: 'mock-claude-1',
      }),
    });
    assert.equal(patchRes.status, 200);
    const patchJson = await patchRes.json();
    assert.equal(patchJson.vendorSwitched, true);
    assert.equal(patchJson.lead.cliSessionId, null);
    assert.equal(patchJson.lead.providerSessionId, null);
    assert.equal(patchJson.lead.threadId, null);
    assert.equal(typeof patchJson.lead.pendingHandoffContext, 'string');
    assert.ok(patchJson.lead.pendingHandoffContext.length > 0 && patchJson.lead.pendingHandoffContext.length <= 3500);
    assert.ok(patchJson.lead.pendingHandoffContext.includes('ALPHA-7391-HANDOFF'));

    const handoffDivider = patchJson.lead.messages[patchJson.lead.messages.length - 1];
    assert.equal(handoffDivider.role, 'system');
    assert.equal(handoffDivider.kind, 'handoff');
    assert.ok(handoffDivider.ts);
    assert.equal(handoffDivider.fromProvider, 'custom:cp-openai-mock');
    assert.equal(handoffDivider.toProvider, 'custom:cp-anthro-mock');
    assert.equal(handoffDivider.model, 'mock-claude-1');
    assert.ok(handoffDivider.text.includes('Switched lead → Mock Anthropic · mock-claude-1 (context handed off)'));

    // 4. Send Turn 2 on Mock Anthropic -> must inject handoff context once and clear pendingHandoffContext
    const msg2Res = await localFetch(`${url}/api/leads/${spawned.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'What was our marker?' }),
    });
    const msg2Json = await msg2Res.json();
    assert.equal(msg2Json.handoffInjected, true);
    assert.equal(msg2Json.userMsg.text, 'What was our marker?');
    const afterTurn2 = await waitForLeadReady(url, spawned.id);
    assert.equal(afterTurn2.lead.pendingHandoffContext, null);
    const anthroReq = receivedPrompts.find((p) => p.target === 'anthropic');
    assert.ok(anthroReq, 'Anthropic mock should have received Turn 2');
    assert.ok(anthroReq.content.includes('[Context handoff'), 'handoff header must be prepended to new provider prompt');
    assert.ok(anthroReq.content.includes('ALPHA-7391-HANDOFF'), 'prior turn marker must be handed off to new provider');
    assert.ok(anthroReq.content.includes('What was our marker?'));
    assert.ok(afterTurn2.lead.messages.some((m) => m.role === 'assistant' && m.text.includes('Anthropic-Mock received handoff=true')));
    assert.equal(afterTurn2.lead.tokensUsed, 25 + 36);

    // 5. Switch mid-conversation to Custom CLI and confirm real execution + handoff delivery over argv
    const patchCliRes = await localFetch(`${url}/api/leads/${spawned.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'custom', customProviderId: 'cp-cli-mock' }),
    });
    assert.equal(patchCliRes.status, 200);
    const msg3Res = await localFetch(`${url}/api/leads/${spawned.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Confirm CLI received handoff' }),
    });
    assert.equal(msg3Res.status, 200);
    const afterTurn3 = await waitForLeadReady(url, spawned.id);
    const lastAssist = [...afterTurn3.lead.messages].reverse().find((m) => m.role === 'assistant');
    assert.ok(lastAssist.text.includes('CLI_GOT:'));
    assert.ok(lastAssist.text.includes('ALPHA-7391-HANDOFF'));
    assert.equal(afterTurn3.lead.pendingHandoffContext, null);
  } finally {
    await instance.close();
    await mockOpenAi.close();
    await mockAnthropic.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Built-in cross-vendor switch (Antigravity -> Claude Opus 5.5) emits handoff divider and clears context after one turn', async () => {
  const stateDir = makeTempDir('teharness-r17-builtin-');
  const instance = createHarnessServer({
    port: 0,
    stateDir,
    execMode: 'preview',
    localLlmUrl: 'http://127.0.0.1:9',
    probeVersionsOnStart: false,
  });
  try {
    const { url } = await instance.listen();

    // Seeded lead-api starts on antigravity / gemini-4-neon
    const initial = await (await localFetch(`${url}/api/state`)).json();
    const leadApi = initial.leads.find((l) => l.id === 'lead-api');
    assert.equal(leadApi.provider, 'antigravity');
    assert.equal(leadApi.model, 'gemini-4-neon');
    assert.equal(leadApi.modelShort, 'Gem 4 Neon');

    // Switch mid-conversation to Claude Opus 5.5
    const swRes = await localFetch(`${url}/api/leads/lead-api`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'claude', model: 'claude-opus-5-5', effort: 'xhigh' }),
    });
    assert.equal(swRes.status, 200);
    const swJson = await swRes.json();
    assert.equal(swJson.vendorSwitched, true);
    assert.equal(swJson.lead.provider, 'claude');
    assert.equal(swJson.lead.model, 'claude-opus-5-5');
    assert.equal(swJson.lead.modelShort, 'Opus 5.5');
    assert.equal(swJson.lead.cliSessionId, null);
    assert.equal(swJson.lead.providerSessionId, null);
    assert.equal(swJson.lead.threadId, null);
    assert.ok(typeof swJson.lead.pendingHandoffContext === 'string' && swJson.lead.pendingHandoffContext.length > 0);
    assert.ok(swJson.lead.pendingHandoffContext.length <= 3500);
    const divider = swJson.lead.messages[swJson.lead.messages.length - 1];
    assert.equal(divider.role, 'system');
    assert.equal(divider.kind, 'handoff');
    assert.equal(divider.fromProvider, 'antigravity');
    assert.equal(divider.toProvider, 'claude');
    assert.equal(divider.model, 'claude-opus-5-5');
    assert.ok(divider.text.includes('Switched lead → Claude Code · Claude Opus 5.5 (context handed off)'));

    // First message consumes handoff context once
    const m1 = await (await localFetch(`${url}/api/leads/lead-api/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Continue review under Claude' }),
    })).json();
    assert.equal(m1.handoffInjected, true);
    const after1 = await waitForLeadReady(url, 'lead-api');
    assert.equal(after1.lead.pendingHandoffContext, null);

    // Second message does NOT re-inject handoff context
    const m2 = await (await localFetch(`${url}/api/leads/lead-api/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Follow up question' }),
    })).json();
    assert.equal(m2.handoffInjected, false);
    await waitForLeadReady(url, 'lead-api');
  } finally {
    await instance.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
