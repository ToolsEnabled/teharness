import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { classifyTaskPlacement } from '../server/lib/fx-contract.mjs';
import {
  buildPreTurnDigestRequest,
  buildPreTurnLocalizationEnvelope,
  collectSafeWorkspaceFiles,
  formatLocalizationHint,
} from '../server/lib/teci-workspace-assist.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { healthyResources } from './fixture-resources.mjs';

test('Uncorked workspace localization handles >45KB multi-file repos, includes compressed_context chunks, and works in auto preset', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teci-uncorked-'));
  const wsDir = path.join(dir, 'repo');
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  for (let i = 0; i < 12; i += 1) {
    fs.writeFileSync(
      path.join(wsDir, 'src', `module_${i}.mjs`),
      `export function releaseAuthTokenCheck_${i}(token) { return deleteStale(token) + ${i}; }\n`.repeat(55),
    );
  }
  fs.writeFileSync(
    path.join(wsDir, 'src', 'api-client.mjs'),
    `export async function placeWorker(req) { /* handles 413 payload_too_large */ return fetch(req.url); }\n`.repeat(45),
  );

  const collected = collectSafeWorkspaceFiles(wsDir, { query: 'fix 413 payload_too_large in api-client placeWorker' });
  assert.ok(collected.scannedFiles >= 10);
  assert.ok(collected.totalBytes > 40_000, `expected >40KB collected, got ${collected.totalBytes}`);

  const env = buildPreTurnLocalizationEnvelope('Fix the auth token release bug in api-client.mjs', wsDir);
  assert.ok(env && env.envelope.length > 40_000, 'pre-turn localization must not falsely fail-close on code words like auth/token/release');

  const placedAuto = classifyTaskPlacement('Compare semver 2.1.0 vs 2.1.10', {
    preset: 'auto',
    mode: 'ACT',
    policyMode: 'auto',
    teciApiEnabled: true,
  });
  assert.equal(placedAuto.eligibleForOffload, true);

  const tbPrompt = `Please fix why this test crashed:\nTraceback (most recent call last):\n  File "server/app.py", line 42, in handle\n    return parse(x)\n${'  File "server/lib.py", line 10, in parse\n'.repeat(4)}ValueError: invalid payload`;
  const dig = buildPreTurnDigestRequest(tbPrompt, wsDir);
  assert.ok(dig && dig.kind === 'inline-traceback');

  const hint = formatLocalizationHint(JSON.stringify({
    ok: true,
    schema: 'teci.localize_context.v1',
    localizer_engine: 'context_chunk_retriever_v32',
    ranked_files: [{ file_path: 'src/api-client.mjs' }],
    original_tokens: 12000,
    compressed_tokens: 1800,
    compression_ratio: 6.67,
    compressed_context: '# FILE: src/api-client.mjs (L1-L20)\nexport async function placeWorker(req) {}',
  }), { scannedFiles: 13, latencyMs: 180 });
  assert.ok(hint && hint.includes('src/api-client.mjs') && hint.includes('export async function placeWorker'));

  if (process.env.TEHARNESS_DISABLE_REMOTE_PROBES === '1' || !process.env.TECI_API_KEY) {
    fs.rmSync(dir, { recursive: true, force: true });
    t.skip('Live toolsenabled.ai TECI probe skipped when TEHARNESS_DISABLE_REMOTE_PROBES=1');
    return;
  }

  const capturedPrompts = [];
  const spawnImpl = (_program, args) => {
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.exitCode = null;
    proc.kill = () => { if (proc.exitCode === null) { proc.exitCode = 0; proc.emit('exit', 0, null); } };
    let stdinBuf = '';
    proc.stdin.on('data', (c) => { stdinBuf += String(c); });
    const promptArg = args.find((a) => typeof a === 'string' && a.includes('teci-context-map'));
    if (promptArg) capturedPrompts.push(promptArg);
    setTimeout(() => {
      if (stdinBuf) capturedPrompts.push(stdinBuf);
      if (proc.exitCode === null) {
        proc.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'Fixed.' }) + '\n');
        proc.exitCode = 0;
        proc.emit('exit', 0, null);
      }
    }, 30);
    return proc;
  };

  const hub = createHarnessServer({
    port: 0,
    host: '127.0.0.1',
    stateDir: path.join(dir, 'state'),
    execMode: 'live-cli',
    teciApiEnabled: true,
    apiUrl: 'https://toolsenabled.ai/api/v1/teci',
    localLlmUrl: 'http://127.0.0.1:9',
    readResources: healthyResources,
    probeVersionsOnStart: false,
    detectCliOnPath: (bin) => ({ bin, installed: true, location: '/usr/bin/env' }),
    spawnImpl,
  });
  t.after(async () => {
    await hub.close();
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

  await reqJson('/api/tx', 'POST', { preset: 'auto' });
  const leadRes = await reqJson('/api/leads', 'POST', { name: 'Uncorked Lead', provider: 'claude', workspace: wsDir });
  const leadId = leadRes.json.lead.id;

  const msg = await reqJson(`/api/leads/${leadId}/message`, 'POST', {
    text: `Explain the 413 payload_too_large exception in api-client.mjs and placeWorker:\nTraceback (most recent call last):\n  File "src/api-client.mjs", line 1, in placeWorker\n${'  File "src/module_0.mjs", line 1, in normalizeShape_0\n'.repeat(4)}ValueError: payload_too_large`,
    mode: 'READ',
  });
  assert.equal(msg.status, 200);
  for (let i = 0; i < 120; i += 1) {
    const st = (await reqJson('/api/state')).json;
    const ld = st.leads.find((l) => l.id === leadId);
    if (ld.status === 'ready') break;
    await delay(50);
  }

  assert.ok(capturedPrompts.some((p) => p.includes('<teci-context-map') && p.includes('src/api-client.mjs') && p.includes('placeWorker')), 'expected <teci-context-map> with compressed code excerpts');
  assert.ok(capturedPrompts.some((p) => p.includes('<teci-pre-digest')), 'expected <teci-pre-digest> block');
  const stFinal = (await reqJson('/api/state')).json;
  const m = stFinal.offloadPolicy.metrics;
  assert.ok(m.offloadedContracts >= 2, `expected >=2 real offloaded contracts (localize + digest), got ${m.offloadedContracts}`);
  assert.ok(m.offloadPct >= 50, `expected >=50% offloadPct on assisted turn, got ${m.offloadPct}%`);
  assert.ok(m.teciTokensIn + m.teciTokensOut >= 5000, `expected >=5000 real measured offloaded tokens, got ${m.teciTokensIn + m.teciTokensOut}`);
  console.log('LIVE UNCORKED AUTO-ASSIST METRICS:', JSON.stringify({
    offloadedContracts: m.offloadedContracts,
    totalContracts: m.totalContracts,
    offloadPct: m.offloadPct,
    teciTokens: m.teciTokensIn + m.teciTokensOut,
    frontierTokensSavedK: m.frontierTokensSavedK,
    dollarsSavedToday: m.dollarsSavedToday,
  }));
});

test('Saver answers eligible Ask turns and leaves intervening Ask and Work turns with the selected provider', async (t) => {
  if (process.env.TEHARNESS_DISABLE_REMOTE_PROBES === '1' || !process.env.TECI_API_KEY) {
    t.skip('Live toolsenabled.ai TECI probe skipped when TEHARNESS_DISABLE_REMOTE_PROBES=1');
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teci-saver-v2-'));
  const wsDir = path.join(dir, 'repo');
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(wsDir, 'src', 'math-utils.mjs'),
    'export function addNumbers(a, b) { return a + b; }\nexport function multiplyNumbers(a, b) { return a * b; }\n',
  );
  fs.writeFileSync(
    path.join(wsDir, 'src', 'router.mjs'),
    'export function selectRoute(req) { return req.preset === "saver" ? "teci" : "frontier"; }\n'.repeat(25),
  );
  fs.writeFileSync(
    path.join(wsDir, 'src', 'styles.css'),
    'body { margin: 0; padding: 0; }\n'.repeat(20),
  );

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
    const promptArg = args.find((a) => typeof a === 'string' && (a.includes('teci-context-map') || a.includes('teci-effort-plan')));
    if (promptArg) capturedPrompts.push(promptArg);
    setTimeout(() => {
      if (stdinBuf) capturedPrompts.push(stdinBuf);
      if (proc.exitCode === null) {
        proc.stdout.write(JSON.stringify({
          type: 'result',
          subtype: 'success',
          result: 'Updated router cleanly:\n```js\nexport function selectRoute(req) { return req?.preset === "saver" ? "teci" : "frontier"; }\n```',
        }) + '\n');
        proc.exitCode = 0;
        proc.emit('exit', 0, null);
      }
    }, 30);
    return proc;
  };

  const hub = createHarnessServer({
    port: 0,
    host: '127.0.0.1',
    stateDir: path.join(dir, 'state'),
    execMode: 'live-cli',
    teciApiEnabled: true,
    apiUrl: 'https://toolsenabled.ai/api/v1/teci',
    localLlmUrl: 'http://127.0.0.1:9',
    readResources: healthyResources,
    probeVersionsOnStart: false,
    detectCliOnPath: (bin) => ({ bin, installed: true, location: '/usr/bin/env' }),
    spawnImpl,
  });
  t.after(async () => {
    await hub.close();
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

  await reqJson('/api/tx', 'POST', { preset: 'saver' });
  const leadRes = await reqJson('/api/leads', 'POST', { name: 'Saver V2 Lead', provider: 'claude', workspace: wsDir });
  const leadId = leadRes.json.lead.id;
  let completed = 0;
  const waitLead = async () => {
    completed++;
    for (let i = 0; i < 120; i += 1) {
      const st = (await reqJson('/api/state')).json;
      const ld = st.leads.find((l) => l.id === leadId);
      if (ld.status === 'ready' && ld.messages.filter(message => message.answerSource).length === completed) return { st, ld };
      await delay(50);
    }
    throw new Error('Lead did not become ready');
  };

  // Turn 1: Direct zero-frontier AST symbol inspection of local file (0 frontier spawns!)
  await reqJson(`/api/leads/${leadId}/message`, 'POST', { text: 'List exports in src/math-utils.mjs', mode: 'READ' });
  const r1 = await waitLead();
  assert.equal(frontierSpawns, 0, 'Direct local AST inspect must burn 0 frontier CLI spawns');
  assert.match(r1.ld.messages.at(-1).text, /addNumbers/);

  // A second Ask uses the selected provider, even when TECI could answer it (D249: never 2 in a row).
  await reqJson(`/api/leads/${leadId}/message`, 'POST', { text: 'Where is selectRoute defined in this repo?', mode: 'READ' });
  const r2 = await waitLead();
  assert.equal(frontierSpawns, 1);
  assert.equal(r2.ld.messages.at(-1).answerSource, 'provider');
  assert.equal(capturedPrompts.length, 1);
  assert.doesNotMatch(capturedPrompts[0], /<teci-(?:context-map|effort-plan|pre-inspect)/);

  // Work (ACT) turn stays on the selected provider (D249), while Quota Saver assists it with non-intrusive pre-turn localization/inspect!
  const workSent = await reqJson(`/api/leads/${leadId}/message`, 'POST', { text: 'Refactor selectRoute in src/router.mjs to handle null safely.', mode: 'ACT' });
  assert.ok([200, 202].includes(workSent.status));
  const work = await waitLead();
  assert.equal(work.ld.messages.at(-1).answerSource, 'provider');
  assert.equal(frontierSpawns, 2);
  assert.ok(capturedPrompts.length >= 2);
  assert.match(capturedPrompts.at(-1), /<teci-context-map/);

  await reqJson(`/api/leads/${leadId}/message`, 'POST', { text: 'List exports in src/math-utils.mjs', mode: 'READ' });
  const next = await waitLead();
  assert.equal(next.ld.messages.at(-1).answerSource, 'teci');
  assert.equal(frontierSpawns, 2);

  const finalState = (await reqJson('/api/state')).json;
  const m = finalState.offloadPolicy.metrics;
  console.log('SAVER V2 LIVE SESSION METRICS:', JSON.stringify({
    offloadedContracts: m.offloadedContracts,
    frontierContracts: m.frontierContracts,
    totalContracts: m.totalContracts,
    offloadPct: m.offloadPct,
    teciTokens: m.teciTokensIn + m.teciTokensOut,
    dollarsSavedToday: m.dollarsSavedToday,
  }));
  assert.ok(m.offloadedContracts >= 2);
});
