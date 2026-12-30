import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import {
  FX_OFFLOAD_PROFILES,
  checkHostedAnswer,
  classifySubtaskForTeci,
  classifyTaskPlacement,
  detectStrictSecretOrAuthRisk,
  getFxOffloadProfile,
  isSafeLocalReadOffloadPrompt,
  isSelfContainedSaverTask,
} from '../server/lib/fx-contract.mjs';
import { TECI_MCP_TOOLS, serveTeciMcp } from '../server/lib/teci-mcp.mjs';
import {
  buildDirectSaverWorkspaceOffload,
  buildPreTurnDigestRequest,
  buildPreTurnInspectRequest,
  buildPreTurnLocalizationEnvelope,
  collectSafeWorkspaceFiles,
  prepareLocalReadWorkerOffload,
} from '../server/lib/teci-workspace-assist.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { healthyResources } from './fixture-resources.mjs';

test('Quota Saver expands V3.11.0 zero-GPU self-contained offload coverage while fail-closing secrets, ACT mutations, and zero-node caps', () => {
  const saver = { mode: 'READ', policyMode: 'auto', teciApiEnabled: true, preset: 'saver', teciNodes: 16 };

  // Newly unlocked V3.11.0 zero-GPU deterministic engineering prompts (0/16 were admitted on pre-upgrade baseline)
  const v311SelfContained = [
    'Does semver 2.3.4 satisfy ^2.0.0?',
    'Explain chmod 0644',
    'Convert unix epoch 1700000000 to iso',
    'Convert 512 MiB to GB',
    'Explain HTTP status code 429',
    'Parse URL https://example.com/search?q=teharness&page=2',
    'Check WCAG contrast ratio between #ffffff and #000000',
    'Parse ISO-8601 duration PT2H30M',
    'Convert this YAML to JSON:\nname: demo\nport: 8080',
    'Validate this TOML:\n[server]\nport = 8080',
    'Extract jsonpath $.items[0].name from this JSON: {"items":[{"name":"alpha"}]}',
    'Convert this markdown table to json:\n| k | v |\n|---|---|\n| a | 1 |',
    'Lint this Dockerfile:\nFROM ubuntu:latest\nRUN echo ok',
    'Lint this docker-compose.yml:\nservices:\n  web:\n    image: nginx:latest',
    'Lint this GitHub Actions workflow:\nname: ci\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest',
    'Lint this SQL migration:\nALTER TABLE widgets ADD COLUMN tier TEXT NOT NULL;',
    'Check JavaScript syntax:\n```js\nexport function add(a, b) { return a + b; }\n```',
    'Lint this Python code:\n```python\ndef f(x=[]):\n    return x\n```',
    'Summarize these diagnostics:\nsrc/index.ts(12,5): error TS2322: Type string is not assignable to number.',
    'Triage this panic:\nthread \'main\' panicked at src/lib.rs:42:5\nindex out of bounds',
  ];

  for (const prompt of v311SelfContained) {
    assert.equal(isSelfContainedSaverTask(prompt), true, `expected V3.11 self-contained: ${prompt}`);
    const placed = classifyTaskPlacement(prompt, saver);
    assert.equal(placed.eligibleForOffload, true, `expected saver eligible: ${prompt}`);
    assert.equal(placed.failClosed, false, `unexpected failClosed: ${prompt}`);
    const sub = classifySubtaskForTeci({ title: prompt.slice(0, 60), objective: prompt, mode: 'READ' }, saver);
    assert.equal(sub.eligible, true, `expected Fleet subtask eligible: ${prompt}`);
    assert.equal(sub.route, 'teci-api');
    assert.equal(sub.offloadKind, 'self-contained');
    assert.equal(sub.requiresLocalPackaging, false);
  }

  // Strict JSON validation rejects hallucinated prose on JSON-returning V3.11.0 ops
  assert.equal(
    checkHostedAnswer('Lint this Dockerfile:\nFROM ubuntu:latest', 'Looks mostly fine!').reason,
    'invalid_expected_json',
  );
  assert.equal(
    checkHostedAnswer('Lint this Dockerfile:\nFROM ubuntu:latest', '{"valid":true,"issues":[]}').output,
    '{"valid":true,"issues":[]}',
  );
  assert.equal(
    checkHostedAnswer('Check JavaScript syntax:\n```js\nconst x = 1;\n```', 'Syntax looks ok').reason,
    'invalid_expected_json',
  );
  assert.equal(
    checkHostedAnswer('Explain chmod 0644', '{"octal":"0644"}').output,
    '{"octal":"0644"}',
  );

  // Global teciNodes === 0 (owner rule: 0n when TECI API off) ALWAYS blocks offload
  assert.equal(classifyTaskPlacement('Compare semver 2.1.0 vs 2.1.10', { ...saver, teciNodes: 0 }).eligibleForOffload, false);
  const zeroNodesSub = classifySubtaskForTeci({ objective: 'Compare semver 2.1.0 vs 2.1.10', mode: 'READ' }, { ...saver, teciNodes: 0 });
  assert.equal(zeroNodesSub.eligible, false);
  assert.equal(zeroNodesSub.route, 'frontier');
  assert.equal(zeroNodesSub.reason, 'teci_disabled_or_zero_nodes');

  // Strict fail-closed safety: secrets, auth/OAuth/passwords, billing, ACT edits, frontier roles
  const mustRejectSubtasks = [
    { objective: 'Edit server/lib/fx-contract.mjs and add a new flag', mode: 'ACT' },
    { objective: 'Refactor multi-file routing across 5 files', mode: 'ACT', touchedFiles: ['a.js', 'b.js', 'c.js', 'd.js'] },
    { objective: 'Rotate the Stripe billing API key and OAuth password', mode: 'READ' },
    { objective: 'Check password and secret credentials in vault_capture', mode: 'READ' },
    { objective: '/sign-in sign me in to github.com', mode: 'READ' },
    { objective: 'Deploy this release to production', mode: 'ACT' },
    { objective: 'Compare semver 2.1.0 vs 2.1.10', mode: 'READ', role: 'deploy' },
  ];
  for (const st of mustRejectSubtasks) {
    const res = classifySubtaskForTeci(st, saver);
    assert.equal(res.eligible, false, `must reject subtask: ${st.objective}`);
    assert.equal(res.route, 'frontier');
  }

  // Preset profile thresholds are ordered cleanly: saver < auto < frontier
  assert.ok(FX_OFFLOAD_PROFILES.saver.minEligibilityScore < FX_OFFLOAD_PROFILES.auto.minEligibilityScore);
  assert.ok(getFxOffloadProfile('quota-saver').enableFleetSubtaskSplit);
  assert.equal(getFxOffloadProfile('frontier').enablePreLocalize, false);
});

test('Multi-language safe workspace collection, pre-turn inspect, and local READ worker offload skip secrets and package safe files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teci-fx-ws-'));
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.github', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'Dockerfile'), 'FROM node:22-alpine\nWORKDIR /app\n');
    fs.writeFileSync(path.join(dir, 'docker-compose.yml'), 'services:\n  api:\n    image: node:22-alpine\n');
    fs.writeFileSync(path.join(dir, 'src', 'server.go'), 'package main\nfunc handleRequest() int { return 200 }\n');
    fs.writeFileSync(path.join(dir, 'src', 'worker.rs'), 'pub fn compute_score(x: i32) -> i32 { x + 1 }\n');
    fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export function runApp() { return true; }\n');
    fs.writeFileSync(path.join(dir, 'src', 'helper.py'), 'def helper(x=[]):\n    return x\n');
    fs.writeFileSync(path.join(dir, '.github', 'workflows', 'ci.yml'), 'name: ci\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n');
    // Secret files that MUST NEVER be collected
    const fakeKey = ['sk', '0123456789abcdef0123456789'].join('-');
    fs.writeFileSync(path.join(dir, '.env'), `API_KEY=${fakeKey}\n`);
    fs.writeFileSync(path.join(dir, 'credentials.json'), '{"password":"blocked"}\n');
    fs.writeFileSync(path.join(dir, 'tls.pem'), 'not-collected\n');

    const collected = collectSafeWorkspaceFiles(dir, { query: 'handleRequest compute_score Dockerfile', maxFiles: 48, maxTotalBytes: 135_000 });
    const names = Object.keys(collected.files).sort();
    assert.ok(names.includes('Dockerfile'), `missing Dockerfile in ${names}`);
    assert.ok(names.includes('docker-compose.yml'), `missing docker-compose.yml in ${names}`);
    assert.ok(names.includes('src/server.go'), `missing src/server.go in ${names}`);
    assert.ok(names.includes('src/worker.rs'), `missing src/worker.rs in ${names}`);
    assert.ok(!names.some((n) => /env|cred|pem/i.test(n)), `secret file leaked into ${names}`);

    // Pre-turn localization in saver mode succeeds even with benign code words like "release" / "token"
    const env = buildPreTurnLocalizationEnvelope('Fix the token release bug in src/app.mjs', dir, { preset: 'saver' });
    assert.ok(env && env.scannedFiles >= 5);

    // Pre-turn localization strictly blocks genuine secret/password/billing prompts (incl. underscore env vars!)
    assert.equal(buildPreTurnLocalizationEnvelope('Fix the OAuth password and Stripe billing flow', dir, { preset: 'saver' }), null);
    assert.equal(detectStrictSecretOrAuthRisk({ text: 'Fix the token release bug in src/app.mjs (authHeader x-token)' }).failClosed, false);
    assert.equal(detectStrictSecretOrAuthRisk({ text: 'Check my Stripe billing secret and OAuth password' }).failClosed, true);
    for (const envSecret of [
      'POSTGRES_PASSWORD=hunter2',
      'JWT_SECRET=my_super_secret',
      'STRIPE_WEBHOOK_SECRET=whsec_1234567890',
      'MY_API_KEY=literal_non_sk_value',
      'whsec_abcdef1234567890',
    ]) {
      assert.equal(detectStrictSecretOrAuthRisk({ text: envSecret }).failClosed, true, `must fail-close env secret: ${envSecret}`);
    }

    // Non-secret-named config files containing env-style secrets MUST fail closed across collection, pre-inspect, direct offload & worker offload!
    fs.writeFileSync(path.join(dir, 'app.yaml'), 'db:\n  POSTGRES_PASSWORD: hunter2\n  JWT_SECRET: my_super_secret\n');
    fs.writeFileSync(path.join(dir, 'compose.yml'), 'services:\n  api:\n    environment:\n      - STRIPE_WEBHOOK_SECRET=whsec_1234567890\n      - MY_API_KEY=literal_non_sk_value\n');
    const collectedAfterSecretCfg = collectSafeWorkspaceFiles(dir, { query: 'app.yaml compose.yml Dockerfile', maxFiles: 48, maxTotalBytes: 135_000 });
    assert.equal(Object.hasOwn(collectedAfterSecretCfg.files, 'app.yaml'), false, 'config file containing POSTGRES_PASSWORD/JWT_SECRET must be skipped');
    assert.equal(Object.hasOwn(collectedAfterSecretCfg.files, 'compose.yml'), false, 'compose.yml containing STRIPE_WEBHOOK_SECRET/MY_API_KEY must be skipped');
    assert.equal(Object.hasOwn(collectedAfterSecretCfg.files, 'Dockerfile'), true, 'clean Dockerfile must still be collected');
    assert.equal(buildPreTurnInspectRequest('Fix port in compose.yml', dir), null, 'pre-inspect must fail-close on secret-bearing compose.yml');
    assert.equal(buildPreTurnInspectRequest('Check settings in app.yaml', dir), null, 'pre-inspect must fail-close on secret-bearing app.yaml');
    assert.equal(buildDirectSaverWorkspaceOffload('Lint compose.yml', dir), null, 'direct saver offload must fail-close on secret-bearing compose.yml');
    assert.equal(prepareLocalReadWorkerOffload('Lint app.yaml', dir, { mode: 'READ', preset: 'saver' }), null, 'local READ worker offload must fail-close on secret-bearing app.yaml');

    // Pre-turn single-file AST / DevOps config inspection
    const inspJs = buildPreTurnInspectRequest('Refactor runApp in src/app.mjs to validate inputs', dir);
    assert.equal(inspJs?.kind, 'js-ts-syntax');
    assert.equal(inspJs?.file, 'src/app.mjs');

    const inspPy = buildPreTurnInspectRequest('Debug helper in src/helper.py', dir);
    assert.equal(inspPy?.kind, 'python-ast-lint');
    assert.equal(inspPy?.file, 'src/helper.py');

    const inspDf = buildPreTurnInspectRequest('Check issues in Dockerfile before building', dir);
    assert.equal(inspDf?.kind, 'dockerfile-lint');
    assert.equal(inspDf?.file, 'Dockerfile');

    // Pre-turn digest lowers inline threshold to 120 chars in saver mode & detects TS/Rust/Go diagnostics
    const diagPrompt = 'Fix this TypeScript compile error:\nsrc/index.ts(12,5): error TS2322: Type string is not assignable to number.\nsrc/index.ts(18,9): error TS2304: Cannot find name foo.';
    const dig = buildPreTurnDigestRequest(diagPrompt, dir, { preset: 'saver' });
    assert.equal(dig?.kind, 'inline-diagnostics');

    // Fleet/Worker local READ workspace offload classification + packaging
    const readTasks = [
      'List exports in src/app.mjs',
      'Check JavaScript syntax of src/app.mjs',
      'Lint src/helper.py',
      'Lint Dockerfile',
      'Where is handleRequest defined in this repo?',
    ];
    for (const q of readTasks) {
      assert.equal(isSafeLocalReadOffloadPrompt(q), true, `expected safe local READ prompt: ${q}`);
      const sub = classifySubtaskForTeci(
        { objective: q, mode: 'READ', role: 'inspect' },
        { preset: 'saver', policyMode: 'auto', teciApiEnabled: true, teciNodes: 16, isRemote: false },
      );
      assert.equal(sub.eligible, true, `expected local READ subtask eligible: ${q}`);
      assert.equal(sub.offloadKind, 'workspace-read-offload');
      assert.equal(sub.requiresLocalPackaging, true);
      const pkg = prepareLocalReadWorkerOffload(q, dir, { mode: 'READ', preset: 'saver' });
      assert.ok(pkg && pkg.objective.length > 20, `expected packaged offload for: ${q}`);
    }

    // Remote READ local-file prompts do NOT claim workspace-read-offload (no local fs on hub)
    const remoteSub = classifySubtaskForTeci(
      { objective: 'List exports in src/app.mjs', mode: 'READ' },
      { preset: 'saver', policyMode: 'auto', teciApiEnabled: true, teciNodes: 16, isRemote: true },
    );
    assert.equal(remoteSub.eligible, false);
    assert.equal(prepareLocalReadWorkerOffload('Lint Dockerfile', dir, { mode: 'ACT', preset: 'saver' }), null);
    assert.equal(prepareLocalReadWorkerOffload('Lint .env', dir, { mode: 'READ', preset: 'saver' }), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('E2E Quota-Saver Work-turn assist, D249 strict direct-chat alternation, D253 honest quota valuation, MCP V3.11 tools, and stale health auto-heal', { timeout: 60_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teci-fx-e2e-'));
  const wsDir = path.join(dir, 'repo');
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'src', 'router.mjs'), 'export function routeTask(x) { return x || "default"; }\n'.repeat(15));
  fs.writeFileSync(path.join(wsDir, 'src', 'util.mjs'), 'export function parseVal(v) { return Number(v) || 0; }\n'.repeat(15));
  fs.writeFileSync(path.join(wsDir, 'Dockerfile'), 'FROM ubuntu:latest\nRUN echo ok\n');
  fs.writeFileSync(path.join(wsDir, 'app.yaml'), 'env:\n  POSTGRES_PASSWORD: hunter2\n  JWT_SECRET: my_super_secret\n');

  let healthFails = true;
  const mockCalls = [];
  const mockApi = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/health') {
        if (healthFails) {
          res.statusCode = 503;
          res.end(JSON.stringify({ ok: false, error: 'cold_start' }));
          return;
        }
        res.statusCode = 200;
        res.end(JSON.stringify({ ok: true, status: 'ready', backend_mode: 'live_private_teci' }));
        return;
      }
      if (req.url === '/place-worker') {
        const body = JSON.parse(raw || '{}');
        const obj = String(body?.contract?.objective || '');
        const title = String(body?.contract?.title || '');
        mockCalls.push({ title, obj });

        let previewOutput = 'verified';
        let tokensIn = 1200;
        let tokensOut = 300;
        let taskClass = 'verify-draft';

        if (obj.includes('"teci.localize_context.v1"')) {
          previewOutput = JSON.stringify({
            ok: true,
            schema: 'teci.localize_context.v1',
            localizer_engine: 'context_chunk_retriever_v32',
            ranked_files: [{ file_path: 'src/router.mjs' }],
            original_tokens: 4000,
            compressed_tokens: 800,
            compression_ratio: 5.0,
            compressed_context: 'export function routeTask(x) { return x || "default"; }',
          });
          tokensIn = 3200;
          tokensOut = 600;
          taskClass = 'summarize';
        } else if (obj.includes('"teci.route_effort.v1"')) {
          previewOutput = JSON.stringify({
            ok: true,
            schema: 'teci.route_effort.v1',
            predicted_domain: 'code_diff_sec',
            effort_tier: 'TIER_1_SINGLE_CALL',
          });
          tokensIn = 400;
          tokensOut = 100;
          taskClass = 'triage';
        } else if (obj.includes('"teci.verify_output.v1"')) {
          previewOutput = JSON.stringify({
            ok: true,
            schema: 'teci.verify_output.v1',
            effective_domain: 'code_diff_sec',
            action: 'ACCEPT_LOCAL',
            meta_error_prob: 0.04,
          });
          tokensIn = 800;
          tokensOut = 150;
          taskClass = 'verify-draft';
        } else if (obj.startsWith('Check JavaScript syntax:')) {
          previewOutput = JSON.stringify({ valid: true, error_count: 0, errors: [], exports: ['routeTask'] });
          tokensIn = 900;
          tokensOut = 120;
          taskClass = 'code-micro';
        } else if (obj.startsWith('Lint this Dockerfile:')) {
          previewOutput = JSON.stringify({ valid: true, error_count: 0, warning_count: 1, issues: [{ severity: 'warning', line: 1, message: 'Avoid :latest tag' }] });
          tokensIn = 200;
          tokensOut = 80;
          taskClass = 'verify-draft';
        } else if (obj.startsWith('List exports in this JavaScript code:')) {
          previewOutput = JSON.stringify({ exports: ['routeTask'] });
          tokensIn = 500;
          tokensOut = 60;
          taskClass = 'code-micro';
        }

        res.statusCode = 200;
        res.end(JSON.stringify({
          ok: true,
          offload: true,
          fallback: false,
          fail_closed: false,
          decision: 'offload_teci_api',
          model: 'teci-v311',
          task_class: taskClass,
          preview_output: previewOutput,
          usage: { prompt_tokens: tokensIn, completion_tokens: tokensOut, total_tokens: tokensIn + tokensOut },
        }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });

  await new Promise((r) => mockApi.listen(0, '127.0.0.1', r));
  const mockUrl = `http://127.0.0.1:${mockApi.address().port}`;

  let frontierSpawns = 0;
  const capturedPrompts = [];
  const spawnImpl = (_program, args) => {
    frontierSpawns += 1;
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.exitCode = null;
    proc.kill = () => { if (proc.exitCode === null) { proc.exitCode = 0; proc.emit('exit', 0, null); } };
    let stdinBuf = '';
    proc.stdin.on('data', (c) => { stdinBuf += String(c); });
    const promptArg = args.find((a) => typeof a === 'string' && a.length > 20);
    setTimeout(() => {
      capturedPrompts.push(stdinBuf || promptArg || '');
      if (proc.exitCode === null) {
        proc.stdout.write(JSON.stringify({
          type: 'result',
          subtype: 'success',
          result: 'Updated router cleanly:\n```js\nexport function routeTask(x) { return x ?? "default"; }\n```',
          usage: { input_tokens: 4000, output_tokens: 400, cache_read_input_tokens: 10000 },
        }) + '\n');
        proc.exitCode = 0;
        proc.emit('exit', 0, null);
      }
    }, 25);
    return proc;
  };

  const hub = createHarnessServer({
    port: 0,
    host: '127.0.0.1',
    stateDir: path.join(dir, 'state'),
    execMode: 'live-cli',
    teciApiEnabled: true,
    apiUrl: mockUrl,
    localLlmUrl: 'http://127.0.0.1:9',
    readResources: healthyResources,
    probeVersionsOnStart: false,
    detectCliOnPath: (bin) => ({ bin, installed: true, location: '/usr/bin/env' }),
    spawnImpl,
  });

  t.after(async () => {
    await hub.close();
    mockApi.closeAllConnections?.();
    await new Promise((r) => mockApi.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const { url } = await hub.listen();
  const reqJson = async (p, method = 'GET', body = null) => {
    const r = await fetch(`${url}${p}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, json: await r.json() };
  };

  // 1. Stale health probe auto-heal: boot /health fails (503) -> reachable=false -> successful MCP/place-worker immediately heals reachable=true!
  const probeFail = await hub.apiClient.probeRemoteHealth();
  assert.equal(probeFail.reachable, false);
  let st = (await reqJson('/api/state')).json;
  assert.equal(st.telemetry.teciApiReachable, false);

  await reqJson('/api/tx', 'POST', { preset: 'saver' });
  const leadId = (await reqJson('/api/leads', 'POST', { name: 'Quota Saver Lead', provider: 'claude', model: 'claude-sonnet-4-6', workspace: wsDir })).json.lead.id;

  let completed = 0;
  const waitTurn = async () => {
    completed += 1;
    for (let i = 0; i < 200; i += 1) {
      const ld = (await reqJson(`/api/leads/${leadId}`)).json?.lead;
      if (ld && ld.status === 'ready' && ld.messages.filter((m) => m.answerSource).length === completed) {
        const cur = (await reqJson('/api/state')).json;
        return { st: cur, ld };
      }
      await delay(40);
    }
    throw new Error(`Timed out waiting for turn ${completed}`);
  };

  // 2. D249 Turn 1 (Ask): direct zero-frontier TECI answer (0 frontier spawns) + heals teciApiReachable!
  await reqJson(`/api/leads/${leadId}/message`, 'POST', { text: 'List exports in src/router.mjs', mode: 'READ' });
  const r1 = await waitTurn();
  assert.equal(r1.ld.messages.at(-1).answerSource, 'teci');
  assert.equal(frontierSpawns, 0);
  assert.equal(r1.st.telemetry.teciApiReachable, true, 'successful place-worker must heal stale teciApiReachable=false');
  assert.equal(r1.st.apiStatus, 'free-tier');

  // 3. D249 Turn 2 (2nd Ask in a row): MUST run on selected provider, NEVER 2 TECI answers in a row, and 0 pre-assist tags!
  const callsBeforeT2 = mockCalls.length;
  await reqJson(`/api/leads/${leadId}/message`, 'POST', { text: 'List exports in src/router.mjs', mode: 'READ' });
  const r2 = await waitTurn();
  assert.equal(r2.ld.messages.at(-1).answerSource, 'provider');
  assert.equal(frontierSpawns, 1);
  assert.equal(mockCalls.length, callsBeforeT2, 'alternating Ask turn right after TECI must not call TECI');
  assert.doesNotMatch(capturedPrompts[0], /<teci-(?:context-map|pre-inspect|effort-plan)/);

  // 4. Quota-Saver Work (ACT) Turn 3 with benign code words ("release", "token"):
  //    MUST stay on selected provider (D249!), AND receive parallel <teci-context-map>, <teci-pre-inspect>, <teci-effort-plan>, + post-turn verify!
  const callsBeforeT3 = mockCalls.length;
  await reqJson(`/api/leads/${leadId}/message`, 'POST', {
    text: 'Refactor routeTask in src/router.mjs to fix the release token edge case.',
    mode: 'ACT',
  });
  const r3 = await waitTurn();
  assert.equal(r3.ld.messages.at(-1).answerSource, 'provider');
  assert.equal(frontierSpawns, 2);
  const workPrompt = capturedPrompts[1];
  assert.match(workPrompt, /<teci-context-map/, 'Work turn in quota-saver must receive <teci-context-map>');
  assert.match(workPrompt, /<teci-pre-inspect file=\\?"src\/router\.mjs\\?"/, 'Work turn mentioning src/router.mjs must receive <teci-pre-inspect>');
  assert.match(workPrompt, /<teci-effort-plan/, 'Work turn in quota-saver must receive <teci-effort-plan>');

  // Allow non-blocking post-turn C99 verify to settle
  for (let i = 0; i < 40; i += 1) {
    if (mockCalls.slice(callsBeforeT3).some((c) => c.obj.includes('"teci.verify_output.v1"'))) break;
    await delay(25);
  }
  const t3Calls = mockCalls.slice(callsBeforeT3);
  assert.ok(t3Calls.some((c) => c.obj.includes('"teci.localize_context.v1"')), 'expected localize call on Work turn');
  assert.ok(t3Calls.some((c) => c.obj.startsWith('Check JavaScript syntax:')), 'expected pre-inspect call on Work turn');
  assert.ok(t3Calls.some((c) => c.obj.includes('"teci.route_effort.v1"')), 'expected route-effort call on Work turn');
  assert.ok(t3Calls.some((c) => c.obj.includes('"teci.verify_output.v1"')), 'expected post-turn verify call on Work turn');

  // 5. Fail-closed Work (ACT) Turn 4 with REAL secrets/credentials/billing -> ZERO outbound TECI calls!
  const callsBeforeSecret = mockCalls.length;
  await reqJson(`/api/leads/${leadId}/message`, 'POST', {
    text: 'Rotate the Stripe billing api_key and OAuth password in src/router.mjs',
    mode: 'ACT',
  });
  const r4 = await waitTurn();
  assert.equal(r4.ld.messages.at(-1).answerSource, 'provider');
  assert.equal(frontierSpawns, 3);
  await delay(100);
  assert.equal(mockCalls.length, callsBeforeSecret, 'secret/billing/OAuth Work turn MUST send 0 outbound TECI calls');
  assert.doesNotMatch(capturedPrompts[2], /<teci-(?:context-map|pre-inspect|effort-plan)/);

  // 6. D249 Turn 5 (Ask after provider Work turn): direct TECI allowed again!
  await reqJson(`/api/leads/${leadId}/message`, 'POST', { text: 'Lint Dockerfile', mode: 'READ' });
  const r5 = await waitTurn();
  assert.equal(r5.ld.messages.at(-1).answerSource, 'teci');
  assert.equal(frontierSpawns, 3);
  assert.match(r5.ld.messages.at(-1).text, /Avoid :latest tag/);

  // 7. Native V3.11.0 MCP server (`teci_lint_config`, `teci_route_effort`, `teci_inspect_code` action=lint) + fail-closed secret guard
  assert.equal(TECI_MCP_TOOLS.length, 10);
  const inp = new PassThrough();
  const out = new PassThrough();
  const mcpLines = [];
  let buf = '';
  out.on('data', (c) => {
    buf += String(c);
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const ln = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (ln) mcpLines.push(JSON.parse(ln));
    }
  });
  const mcpDone = serveTeciMcp({ hubUrl: url, leadId, defaultCwd: wsDir, input: inp, output: out });
  inp.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
  inp.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'teci_lint_config', arguments: { file_path: 'Dockerfile' } } }) + '\n');
  inp.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'teci_route_effort', arguments: { prompt: 'Check syntax of src/router.mjs' } } }) + '\n');
  inp.write(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'teci_lint_config', arguments: { kind: 'yaml', content: 'POSTGRES_PASSWORD=hunter2\nJWT_SECRET=my_super_secret\n' } } }) + '\n');
  inp.write(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'teci_lint_config', arguments: { file_path: 'app.yaml' } } }) + '\n');
  for (let i = 0; i < 60 && mcpLines.length < 5; i += 1) await delay(25);
  inp.end();
  await mcpDone;
  const byId = Object.fromEntries(mcpLines.map((m) => [m.id, m]));
  assert.equal(byId[1].result.serverInfo.version, '3.11.0');
  assert.equal(byId[2].result.isError, false);
  assert.match(byId[2].result.content[0].text, /Avoid :latest tag/);
  assert.equal(byId[3].result.isError, false);
  assert.match(byId[3].result.content[0].text, /TIER_1_SINGLE_CALL/);
  assert.equal(byId[4].result.isError, true, 'env-style secret inline teci_lint_config must fail closed');
  assert.equal(byId[5].result.isError, true, 'env-style secret file_path teci_lint_config must fail closed');

  // 8. D253 Honest Cost-Weighted Valuation check:
  //    Quota Saved % must equal dollarsSavedToday / (todaySpentUsd + dollarsSavedToday) * 100 (never inflated!)
  const finalState = (await reqJson('/api/state')).json;
  const m = finalState.offloadPolicy.metrics;
  const spent = Math.max(m.todayFrontierUsdSpent, m.todayCliStreamUsd);
  const expectedPct = Number(((m.dollarsSavedToday / (spent + m.dollarsSavedToday)) * 100).toFixed(1));
  assert.equal(m.todayQuotaSavedPct, expectedPct, 'D253 cost-weighted quotaSavedPct must be exact');
  assert.ok(m.todayAssistCalls >= 4, `expected >=4 real assist calls (localize+inspect+effort+verify), got ${m.todayAssistCalls}`);
  assert.ok(m.todayTeciTokens >= 6000, `expected >=6000 real offloaded TECI tokens, got ${m.todayTeciTokens}`);
  assert.ok(m.todayQuotaSavedPct > 15, `expected substantial honest Quota Saved % in quota-saver session, got ${m.todayQuotaSavedPct}%`);
});

test('Stage C V3.24+ Wave 12-23 zero-GPU coverage, fail-closed JSON/secret/private-JWK guards, and :45280 MCP default', async () => {
  const wavePrompts = [
    'Parse W3C traceparent header: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    'Validate this NDJSON:\n{"a":1}\n{"b":2}',
    'Audit cgroup v2 limits: cpu.max=50000 100000 memory.max=536870912',
    'Compute RFC 7638 JWK thumbprint for {"kty":"EC","crv":"P-256","x":"f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU","y":"x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0"}',
    'Lint this RFC 9457 problem details JSON:\n{"type":"https://example.com/probs/out-of-credit","title":"Out of credit","status":403}',
    'Lint Permissions-Policy: geolocation=(), camera=(self), microphone=()',
    'Calculate Postgres autovacuum threshold for reltuples=500000 scale_factor=0.2 threshold=50',
    'Evaluate SQL isolation level READ COMMITTED anomalies',
    'Evaluate robots meta tag <meta name="robots" content="noindex, nofollow"> and X-Robots-Tag: noarchive',
    'Check robots.txt for /admin:\nUser-agent: *\nDisallow: /admin',
    'Summarize these diagnostics:\nsrc/app.ts(12,5): error TS2322: Type \'string\' is not assignable to type \'number\'.',
    'Explain TypeScript error TS2322: Type \'string\' is not assignable to type \'number\'.',
    'Decode JWT eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkFsaWNlIn0.abc123',
    'Lint GraphQL query complexity:\nquery GetUser { user(id: 1) { id name } }',
    'Convert 2026-12-04 18:00 UTC to America/Los_Angeles',
    'Convert 2026-12-04T18:00:00Z to RFC 5322 date',
    'Parse SPDX license expression: MIT OR Apache-2.0',
    'Calculate CSS specificity for #nav .item > a:hover',
    'Evaluate JSON Pointer /users/0/name on {"users":[{"name":"Ada"}]}',
    'Lint conventional commit message: feat(api): add cursor pagination',
    'Parse AWS ARN: arn:aws:s3:::public-docs-bucket/index.html',
    'Parse Docker image reference: ghcr.io/org/app:1.2.3',
    'Negotiate Accept-Encoding: gzip;q=0.8, br;q=1.0 supported: gzip, br',
  ];

  for (const p of wavePrompts) {
    assert.equal(isSelfContainedSaverTask(p), true, `expected V3.24+ Wave 12-23 saver offload for: ${p}`);
    const placed = classifyTaskPlacement(p, {
      mode: 'READ',
      preset: 'saver',
      policyMode: 'auto',
      teciApiEnabled: true,
      teciNodes: 4,
    });
    assert.equal(placed.eligibleForOffload, true, `expected eligibleForOffload for: ${p}`);
    assert.equal(placed.failClosed, false, `must not false-close on benign Wave 12-23 prompt: ${p}`);

    // #9 0n rule MUST disable offload when teciNodes === 0!
    const zeroN = classifySubtaskForTeci({ objective: p, mode: 'READ' }, {
      preset: 'saver',
      policyMode: 'auto',
      teciApiEnabled: true,
      teciNodes: 0,
    });
    assert.equal(zeroN.eligible, false, `0n must disable offload for: ${p}`);
  }

  // checkHostedAnswer: accepts deterministic JSON for JSON ops & text for tsc diagnostics; fails closed on 2B prose/garbage!
  assert.ok(checkHostedAnswer(wavePrompts[0], '{"valid":true,"version":"00"}').output);
  assert.equal(checkHostedAnswer(wavePrompts[1], '{"a":1,"bad} {"b":3}').reason, 'invalid_expected_json');
  assert.equal(checkHostedAnswer(wavePrompts[6], 'Sure, I can help with that. Let me calculate it for you.').reason, 'no_answer');
  assert.equal(checkHostedAnswer(wavePrompts[16], 'Could you share a quick bit more detail on the exact target').reason, 'no_answer');
  assert.equal(checkHostedAnswer(wavePrompts[17], 'None of the provided tools is specific to that.').reason, 'no_answer');
  assert.ok(
    checkHostedAnswer(wavePrompts[10], "Diagnostics summary (tsc): 1 error(s), 0 warning(s) across 1 file(s).").output,
    'tsc diagnostics return clean structured text and must be accepted',
  );

  // Security fail-closed guards: private/symmetric/4096-bit RSA JWKs, live auth/cookie headers, signed JWTs, IAM/KMS ARNs, env secrets MUST fail closed!
  const rsa4096N = 'A'.repeat(684);
  const rsa4096D = 'B'.repeat(684);
  const forbidden = [
    'Compute RFC 7638 JWK thumbprint for {"kty":"EC","crv":"P-256","x":"f83OJ3D2","y":"x_FEzRu9","d":"jpsQnnGQmL-YBIffH1136cspYG6-0iY7X1fCE9-E9LI"}',
    `Compute RFC 7638 JWK thumbprint for {"kty":"RSA","e":"AQAB","n":"${rsa4096N}","d":"${rsa4096D}"}`,
    'Compute RFC 7638 JWK thumbprint for {"kty":"oct","k":"AyM1SysPpbyDfgZld3umj1qzKObwVMkoqQ-EstJQLr_T-1qS0gZH75aKtMN3Yj0iPS4hcgUuTwjAzZr1Z9CAow"}',
    ['Lint HTTP Cache-Control header with Authorization: Bear', 'er eyJ', 'hbGciOiJIUzI1NiJ9.realpayload.realsig'].join(''),
    'Lint HTTP Vary header with Proxy-Authorization: Basic dXNlcjpwYXNzMTIz',
    'Lint HTTP Cache-Control header with X-Api-Key: live_key_12345',
    'Lint HTTP Vary header with X-Auth-Token: live_tok_98765',
    'Parse header: Cookie: session_id=realval12345',
    'Parse header: Cookie: theme=dark; session_id=realval12345',
    'Lint HTTP header: Set-Cookie: pref=1; auth_token=live987654321; HttpOnly',
    'Lint HTTP Vary header with Cookie: session_auth_id=live987654321',
    ['Decode JWT eyJ', 'hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', '.eyJ', 'zdWIiOiJ1c2VyXzEyMyIsInJvbGUiOiJhZG1pbiJ9', '.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'].join(''),
    'Parse AWS ARN: arn:aws:iam::123456789012:role/AdminRole',
    'Parse AWS ARN: arn:aws:kms:us-east-1:123456789012:key/1234abcd',
    'Audit cgroup v2 limits with POSTGRES_PASSWORD=hunter2',
  ];
  for (const bad of forbidden) {
    assert.equal(detectStrictSecretOrAuthRisk({ text: bad }).failClosed, true, `must fail closed in detectStrictSecretOrAuthRisk: ${bad.slice(0, 120)}`);
    const placedBad = classifyTaskPlacement(bad, {
      mode: 'READ',
      preset: 'saver',
      policyMode: 'auto',
      teciApiEnabled: true,
      teciNodes: 4,
    });
    assert.equal(placedBad.eligibleForOffload, false, `classifyTaskPlacement must not offload sensitive prompt: ${bad.slice(0, 120)}`);
    assert.equal(placedBad.failClosed, true, `classifyTaskPlacement must flag failClosed on sensitive prompt: ${bad.slice(0, 120)}`);
    const sub = classifySubtaskForTeci({ objective: bad, mode: 'READ' }, {
      preset: 'saver',
      policyMode: 'auto',
      teciApiEnabled: true,
      teciNodes: 4,
    });
    assert.equal(sub.eligible, false, `must not offload sensitive prompt: ${bad.slice(0, 120)}`);
    assert.equal(sub.failClosed, true, `must flag failClosed on sensitive prompt: ${bad.slice(0, 120)}`);
  }

  // Concise single-line TS2322 diagnostic triggers pre-turn digest (>=40 chars)
  const tsDigest = buildPreTurnDigestRequest(
    "Fix this build error:\nsrc/app.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
    os.tmpdir(),
    { preset: 'saver' },
  );
  assert.ok(tsDigest && tsDigest.kind === 'inline-diagnostics', 'concise TS2322 error must trigger pre-turn diagnostics digest');

  // Local .graphql / .ndjson config lint honors secret fail-closed skip
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-stage-c-ws-'));
  try {
    fs.writeFileSync(path.join(tmpWs, 'query.graphql'), 'query GetUser { user(id: 1) { id name } }\n');
    fs.writeFileSync(path.join(tmpWs, 'events.ndjson'), '{"a":1}\n{"b":2}\n');
    fs.writeFileSync(path.join(tmpWs, 'leaky.ndjson'), '{"POSTGRES_PASSWORD":"hunter2"}\n');
    const cleanGql = buildDirectSaverWorkspaceOffload('Lint query.graphql', tmpWs);
    assert.ok(cleanGql && cleanGql.kind === 'direct-graphql-lint');
    const cleanNd = buildDirectSaverWorkspaceOffload('Validate events.ndjson', tmpWs);
    assert.ok(cleanNd && cleanNd.kind === 'direct-ndjson-validate');
    const leakyNd = buildDirectSaverWorkspaceOffload('Validate leaky.ndjson', tmpWs);
    assert.equal(leakyNd, null, 'secret-bearing .ndjson MUST fail closed');
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }

  // #66 Finding #8: server/lib/teci-mcp.mjs must default to standard port 45280 and reject private JWKs in teci_eval_exact
  const mcpSrc = fs.readFileSync(new URL('../server/lib/teci-mcp.mjs', import.meta.url), 'utf8');
  const legacyOwnerPort = ['4528', '1'].join('');
  assert.equal(mcpSrc.includes(legacyOwnerPort), false, 'teci-mcp.mjs must not hardcode legacy owner hub port');
  assert.match(mcpSrc, /http:\/\/127\.0\.0\.1:45280/);
  const inp = new PassThrough();
  const out = new PassThrough();
  const lines = [];
  let buf = '';
  out.on('data', (c) => {
    buf += String(c);
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const ln = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (ln) lines.push(JSON.parse(ln));
    }
  });
  const done = serveTeciMcp({ hubUrl: 'http://127.0.0.1:9', defaultCwd: os.tmpdir(), input: inp, output: out });
  inp.write(JSON.stringify({
    jsonrpc: '2.0',
    id: 99,
    method: 'tools/call',
    params: {
      name: 'teci_eval_exact',
      arguments: { query: 'Compute RFC 7638 JWK thumbprint for {"kty":"EC","crv":"P-256","x":"aaaa","y":"bbbb","d":"private_scalar_12345"}' },
    },
  }) + '\n');
  for (let i = 0; i < 40 && lines.length < 1; i += 1) await delay(20);
  inp.end();
  await done;
  assert.equal(lines[0]?.result?.isError, true, 'teci_eval_exact must fail closed on private JWK');
});
