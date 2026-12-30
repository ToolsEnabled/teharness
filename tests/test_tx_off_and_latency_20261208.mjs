// Regression tests for t(x) full Off switch, turn latency budgets, and local Qwen reasoning_content streaming (2026-12-08)
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { afterLifo, rmDirResilient } from './helpers/cleanup.mjs';
import { healthyResources } from './fixture-resources.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import {
  FX_OFFLOAD_PROFILES,
  classifySubtaskForTeci,
  classifyTaskPlacement,
  getFxOffloadProfile,
} from '../server/lib/fx-contract.mjs';
import { classifySubtaskWithFx } from '../server/lib/fleet-teci-router.mjs';
import { resolveTesiTeciPolicy } from '../server/lib/tesi-teci-workflow.mjs';
import {
  buildPostTurnVerifyEnvelope,
  buildPreTurnDigestRequest,
  buildPreTurnInspectRequests,
  buildPreTurnLocalizationEnvelope,
  collectSafeWorkspaceFiles,
  prepareLocalReadWorkerOffload,
} from '../server/lib/teci-workspace-assist.mjs';

function makeTmpDir(t, prefix = 'th-tx-off-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  afterLifo(t, () => rmDirResilient(dir));
  return dir;
}

function makeFakeClaudeSpawn(capturedPrompts) {
  let pidSeq = 91000;
  return (_bin, args = []) => {
    const proc = new EventEmitter();
    proc.pid = pidSeq++;
    proc.exitCode = null;
    proc.killed = false;
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    let stdinBuf = '';
    proc.stdin.on('data', (c) => { stdinBuf += c.toString('utf8'); });
    proc.kill = () => {
      proc.killed = true;
      if (proc.exitCode === null) {
        proc.exitCode = 143;
        proc.emit('exit', 143, 'SIGTERM');
      }
      return true;
    };
    const promptArg = args.find((a) => typeof a === 'string' && a.length > 12);
    setTimeout(() => {
      capturedPrompts.push(stdinBuf || promptArg || '');
      if (proc.exitCode === null) {
        proc.stdout.write(`${JSON.stringify({
          type: 'result',
          subtype: 'success',
          result: 'FAST_CLI_OK',
          usage: { input_tokens: 100, output_tokens: 20 },
        })}\n`);
        proc.exitCode = 0;
        proc.emit('exit', 0, null);
      }
    }, 20);
    return proc;
  };
}

async function waitForCompletedTurns(hubUrl, leadId, expectedCount, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${hubUrl}/api/leads/${leadId}`);
    const body = await res.json();
    const lead = body?.lead;
    const doneReplies = (lead?.messages || []).filter((m) => m.role === 'assistant' && Array.isArray(m.steps) && !m.streaming);
    if (lead && lead.status === 'ready' && doneReplies.length >= expectedCount) {
      return { lead, lastReply: doneReplies.at(-1) };
    }
    await new Promise((r) => setTimeout(r, 35));
  }
  throw new Error(`Lead ${leadId} did not finish ${expectedCount} turn(s) within ${timeoutMs}ms`);
}

test('1. FX_OFFLOAD_PROFILES, classifiers, and workspace assist fully honor preset=off and tight latency budgets', (t) => {
  const ws = makeTmpDir(t, 'th-tx-ws-');
  fs.writeFileSync(path.join(ws, 'app.mjs'), 'export function add(a, b) { return a + b; }\n');
  fs.writeFileSync(path.join(ws, 'util.mjs'), 'export const VERSION = 1;\n');

  const offProf = getFxOffloadProfile('off');
  assert.equal(offProf.preset, 'off');
  assert.equal(offProf.preAssistTimeoutMs, 0);
  assert.equal(offProf.enablePreLocalize, false);
  assert.equal(offProf.enablePreDigest, false);
  assert.equal(offProf.enablePreInspect, false);
  assert.equal(offProf.enableRouteEffort, false);
  assert.equal(offProf.enablePostVerify, false);
  assert.equal(offProf.enableLocalReadWorkerOffload, false);
  assert.equal(offProf.enableFleetSubtaskSplit, false);

  assert.equal(getFxOffloadProfile('disabled').preset, 'off');
  assert.equal(getFxOffloadProfile('none').preset, 'off');
  assert.ok(FX_OFFLOAD_PROFILES.auto.preAssistTimeoutMs <= 2000, `auto preAssistTimeoutMs too high: ${FX_OFFLOAD_PROFILES.auto.preAssistTimeoutMs}`);
  assert.ok(FX_OFFLOAD_PROFILES.saver.preAssistTimeoutMs <= 3000, `saver preAssistTimeoutMs too high: ${FX_OFFLOAD_PROFILES.saver.preAssistTimeoutMs}`);

  // classifyTaskPlacement must bypass on preset=off AND preset=frontier even when TECI API is on
  const offRoute = classifyTaskPlacement('What is 2 + 2?', { preset: 'off', mode: 'READ', policyMode: 'auto', teciApiEnabled: true });
  assert.equal(offRoute.eligibleForOffload, false);
  assert.equal(offRoute.txBypassed, true);
  assert.match(offRoute.routeLabel, /t\(x\) off/i);

  const frontierRoute = classifyTaskPlacement('What is 2 + 2?', { preset: 'frontier', mode: 'READ', policyMode: 'auto', teciApiEnabled: true });
  assert.equal(frontierRoute.eligibleForOffload, false);
  assert.equal(frontierRoute.txBypassed, true);

  // Sub-task & workflow routers must reject preset=off completely
  const subFx = classifySubtaskForTeci({ objective: 'What is 2 + 2?', mode: 'READ' }, { preset: 'off', teciApiEnabled: true, teciNodes: 16 });
  assert.equal(subFx.eligible, false);
  assert.equal(subFx.reason, 'tx_off');

  const fleetSub = classifySubtaskWithFx({ objective: 'What is 2 + 2?', mode: 'READ' }, { preset: 'off', teciApiEnabled: true, teciNodes: 16, tesiWorkflow: true });
  assert.equal(fleetSub.eligible, false);
  assert.equal(fleetSub.reason, 'tx_off');

  const wfPol = resolveTesiTeciPolicy({ teciApiEnabled: true, teciNodes: 16, activationPreset: 'off', policyMode: 'auto', isTesiWorkflow: true });
  assert.equal(wfPol.active, false);
  assert.equal(wfPol.effectiveTeciNodes, 0);
  assert.equal(wfPol.reason, 'tx_off');

  // Workspace pre-assist builders return null/empty in preset=off
  assert.equal(buildPreTurnLocalizationEnvelope('Inspect app.mjs and util.mjs', ws, { preset: 'off' }), null);
  assert.equal(buildPreTurnDigestRequest('Traceback (most recent call last):\n  File "a.py"\nValueError: x\n' + 'x'.repeat(250), ws, { preset: 'off' }), null);
  assert.deepEqual(buildPreTurnInspectRequests('Check app.mjs syntax please', ws, { preset: 'off' }), []);
  assert.equal(prepareLocalReadWorkerOffload('Check syntax of app.mjs', ws, { mode: 'READ', preset: 'off' }), null);
  assert.equal(buildPostTurnVerifyEnvelope('Check app.mjs', '```js\nexport const x = 1;\n```\n' + 'fixed verified '.repeat(12), { preset: 'off' }), null);

  // collectSafeWorkspaceFiles honors deadlineMs cleanly
  const collected = collectSafeWorkspaceFiles(ws, { query: 'app.mjs', deadlineMs: 150 });
  assert.equal(collected.scannedFiles, 2);
});

test('2. POST /api/tx preset=off persists across restart and bypasses hanging TECI API in 0ms', async (t) => {
  const stateDir = makeTmpDir(t, 'th-tx-state-');
  const wsDir = makeTmpDir(t, 'th-tx-work-');
  fs.writeFileSync(path.join(wsDir, 'alpha.mjs'), 'export function alpha() { return 1; }\n');
  fs.writeFileSync(path.join(wsDir, 'beta.mjs'), 'export function beta() { return 2; }\n');

  let mockTeciCalls = 0;
  const openRes = new Set();
  const slowTeci = http.createServer((req, res) => {
    if (req.url.endsWith('/health')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, status: 'ready', live_backend_available: true }));
      return;
    }
    mockTeciCalls += 1;
    openRes.add(res);
    const timer = setTimeout(() => {
      openRes.delete(res);
      if (!res.writableEnded) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, fallback: true }));
      }
    }, 10_000);
    timer.unref?.();
    req.on('close', () => { clearTimeout(timer); openRes.delete(res); });
  });
  await new Promise((r) => slowTeci.listen(0, '127.0.0.1', r));
  afterLifo(t, () => new Promise((r) => {
    for (const res of openRes) { try { res.destroy(); } catch {} }
    slowTeci.closeAllConnections?.();
    slowTeci.close(() => r());
  }));
  const teciUrl = `http://127.0.0.1:${slowTeci.address().port}/api/v1/teci`;

  const prompts = [];
  const hub1 = createHarnessServer({
    port: 0,
    host: '127.0.0.1',
    stateDir,
    workspaceDir: wsDir,
    execMode: 'live-cli',
    teciApiEnabled: true,
    apiUrl: teciUrl,
    localLlmUrl: 'http://127.0.0.1:9',
    readResources: healthyResources,
    probeVersionsOnStart: false,
    detectCliOnPath: (bin) => ({ bin, installed: true, location: '/usr/bin/env' }),
    spawnImpl: makeFakeClaudeSpawn(prompts),
  });
  const { url: hub1Url } = await hub1.listen();
  let hub1Closed = false;
  afterLifo(t, async () => {
    if (!hub1Closed) {
      hub1Closed = true;
      await hub1.close();
    }
  });
  const headers = { 'content-type': 'application/json' };

  // Turn t(x) off via enabled: false alias first, then verify preset === 'off'
  const offRes = await fetch(`${hub1Url}/api/tx`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(offRes.status, 200);
  const offBody = await offRes.json();
  assert.equal(offBody.activationLayer.preset, 'off');
  assert.equal(offBody.activationLayer.enabled, false);
  assert.equal(offBody.activationLayer.source, 'disabled');

  const spawnRes = await fetch(`${hub1Url}/api/leads`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'TxOffLead', provider: 'claude', model: 'claude-sonnet-4-6', workspace: wsDir }),
  });
  assert.equal(spawnRes.status, 201);
  const leadId = (await spawnRes.json()).lead.id;

  // Send a READ prompt while TECI API is ON and hanging 10s -> must complete fast with 0 TECI calls!
  const t0 = Date.now();
  const msgRes = await fetch(`${hub1Url}/api/leads/${leadId}/message`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ text: 'Inspect alpha.mjs and beta.mjs and explain what they export', mode: 'READ' }),
  });
  assert.ok([200, 202].includes(msgRes.status), `Unexpected status ${msgRes.status}`);
  const { lastReply } = await waitForCompletedTurns(hub1Url, leadId, 1, 6000);
  const elapsedMs = Date.now() - t0;
  assert.equal(mockTeciCalls, 0, 'Expected ZERO TECI API calls when t(x) preset is off');
  assert.ok(elapsedMs < 5000, `Expected fast direct turn with t(x)=off, took ${elapsedMs}ms`);
  assert.equal(lastReply.steps[1].status, 'done');
  assert.equal(lastReply.steps[1].detail, 'off (bypassed)');

  hub1Closed = true;
  await hub1.close();

  // Restart hub against the same stateDir and confirm preset='off' persisted cleanly
  const hub2 = createHarnessServer({
    port: 0,
    host: '127.0.0.1',
    stateDir,
    workspaceDir: wsDir,
    execMode: 'live-cli',
    teciApiEnabled: true,
    apiUrl: teciUrl,
    localLlmUrl: 'http://127.0.0.1:9',
    readResources: healthyResources,
    probeVersionsOnStart: false,
    detectCliOnPath: (bin) => ({ bin, installed: true, location: '/usr/bin/env' }),
    spawnImpl: makeFakeClaudeSpawn(prompts),
  });
  const { url: hub2Url } = await hub2.listen();
  afterLifo(t, () => hub2.close());
  const st2 = await (await fetch(`${hub2Url}/api/state`)).json();
  assert.equal(st2.activationLayer.preset, 'off');
  assert.equal(st2.activationLayer.enabled, false);
});

test('3. Active t(x) hard-caps pre-assist wall-clock even at teciNodes=1 against hanging TECI API and fast-skips subsequent turns', async (t) => {
  const stateDir = makeTmpDir(t, 'th-tx-lat-');
  const wsDir = makeTmpDir(t, 'th-tx-lat-ws-');
  fs.writeFileSync(path.join(wsDir, 'one.mjs'), 'export const ONE = 1;\n');
  fs.writeFileSync(path.join(wsDir, 'two.mjs'), 'export const TWO = 2;\n');

  let slowCalls = 0;
  const openRes = new Set();
  const slowTeci = http.createServer((req, res) => {
    if (req.url.endsWith('/health')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, status: 'ready', live_backend_available: true }));
      return;
    }
    slowCalls += 1;
    openRes.add(res);
    const timer = setTimeout(() => {
      openRes.delete(res);
      if (!res.writableEnded) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, fallback: true }));
      }
    }, 10_000);
    timer.unref?.();
    req.on('close', () => { clearTimeout(timer); openRes.delete(res); });
  });
  await new Promise((r) => slowTeci.listen(0, '127.0.0.1', r));
  afterLifo(t, () => new Promise((r) => {
    for (const res of openRes) { try { res.destroy(); } catch {} }
    slowTeci.closeAllConnections?.();
    slowTeci.close(() => r());
  }));
  const teciUrl = `http://127.0.0.1:${slowTeci.address().port}/api/v1/teci`;

  const prompts = [];
  const hub = createHarnessServer({
    port: 0,
    host: '127.0.0.1',
    stateDir,
    workspaceDir: wsDir,
    execMode: 'live-cli',
    teciApiEnabled: true,
    apiUrl: teciUrl,
    localLlmUrl: 'http://127.0.0.1:9',
    readResources: healthyResources,
    probeVersionsOnStart: false,
    detectCliOnPath: (bin) => ({ bin, installed: true, location: '/usr/bin/env' }),
    spawnImpl: makeFakeClaudeSpawn(prompts),
  });
  const { url: hubUrl } = await hub.listen();
  afterLifo(t, () => hub.close());
  const headers = { 'content-type': 'application/json' };

  // Enable Saver mode with teciNodes=1 (previously could serialize 4-5 jobs * 10.5s = 40-50s!)
  const setRes = await fetch(`${hubUrl}/api/settings`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ offloadMode: 'auto', teciApiEnabled: true, teciNodes: 1 }),
  });
  assert.equal(setRes.status, 200);
  const txRes = await fetch(`${hubUrl}/api/tx`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ preset: 'saver' }),
  });
  assert.equal(txRes.status, 200);
  const spawnRes = await fetch(`${hubUrl}/api/leads`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'TxBudgetLead', provider: 'claude', model: 'claude-sonnet-4-6', workspace: wsDir }),
  });
  assert.equal(spawnRes.status, 201);
  const leadId = (await spawnRes.json()).lead.id;

  const t1 = Date.now();
  const m1 = await fetch(`${hubUrl}/api/leads/${leadId}/message`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ text: 'Edit one.mjs and two.mjs to add a helper function and test it', mode: 'ACT' }),
  });
  assert.ok([200, 202].includes(m1.status));
  await waitForCompletedTurns(hubUrl, leadId, 1, 7500);
  const turn1Ms = Date.now() - t1;
  assert.ok(slowCalls >= 1, `Expected pre-assist to probe TECI API in saver mode (slowCalls=${slowCalls})`);
  assert.ok(turn1Ms < 6000, `Expected saver pre-assist hard budget (~2.5s), took ${turn1Ms}ms`);

  // Second turn immediately after timeout should fast-skip (remoteState.reachable === false timeout backoff -> 0ms!)
  const callsBefore2 = slowCalls;
  const t2 = Date.now();
  const m2 = await fetch(`${hubUrl}/api/leads/${leadId}/message`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ text: 'Now update one.mjs to export THREE as well', mode: 'ACT' }),
  });
  assert.ok([200, 202].includes(m2.status));
  await waitForCompletedTurns(hubUrl, leadId, 2, 5000);
  const turn2Ms = Date.now() - t2;
  assert.equal(slowCalls, callsBefore2, 'Expected second turn to fast-skip pre-assist during timeout backoff');
  assert.ok(turn2Ms < 4000, `Expected fast-skip on second turn, took ${turn2Ms}ms`);
});

test('4. Custom OpenAI-compatible local model (Qwen4 reasoning_content) streams thinking, updates statusLine, and bypasses t(x)', async (t) => {
  const stateDir = makeTmpDir(t, 'th-qwen-stream-');
  const wsDir = makeTmpDir(t, 'th-qwen-ws-');

  const mockLocalLlm = http.createServer((req, res) => {
    if (req.url.endsWith('/chat/completions')) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant', content: null } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'Thinking about local tools...' } }] })}\n\n`);
      setTimeout(() => {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Local Qwen answer OK' } }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      }, 180);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'qwen4-local-test' }] }));
  });
  await new Promise((r) => mockLocalLlm.listen(0, '127.0.0.1', r));
  afterLifo(t, () => new Promise((r) => {
    mockLocalLlm.closeAllConnections?.();
    mockLocalLlm.close(() => r());
  }));
  const localApiUrl = `http://127.0.0.1:${mockLocalLlm.address().port}/v1`;

  const hub = createHarnessServer({
    port: 0,
    host: '127.0.0.1',
    stateDir,
    workspaceDir: wsDir,
    execMode: 'live-cli',
    teciApiEnabled: false,
    localLlmUrl: 'http://127.0.0.1:9',
    readResources: healthyResources,
    probeVersionsOnStart: false,
  });
  const { url: hubUrl } = await hub.listen();
  afterLifo(t, () => hub.close());
  const headers = { 'content-type': 'application/json' };

  const addRes = await fetch(`${hubUrl}/api/telogins`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      action: 'add_custom_provider',
      id: 'qwen4-local-test',
      label: 'Qwen4 Local Test',
      protocol: 'openai',
      baseUrl: localApiUrl,
      model: 'qwen4-local-test',
      apiKey: 'local-no-key-required',
    }),
  });
  assert.equal(addRes.status, 200);

  const spawnRes = await fetch(`${hubUrl}/api/leads`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'QwenTest', provider: 'custom', customProviderId: 'qwen4-local-test', workspace: wsDir }),
  });
  assert.equal(spawnRes.status, 201);
  const leadId = (await spawnRes.json()).lead.id;

  const mRes = await fetch(`${hubUrl}/api/leads/${leadId}/message`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ text: 'Hello local Qwen', mode: 'ACT' }),
  });
  assert.ok([200, 202].includes(mRes.status));

  await new Promise((r) => setTimeout(r, 60));
  const midSt = await (await fetch(`${hubUrl}/api/state`)).json();
  const midLead = midSt.leads.find((l) => l.id === leadId);
  const midMsg = [...(midLead?.messages || [])].reverse().find((m) => m.role === 'assistant');
  assert.doesNotMatch(String(midMsg?.statusLine || ''), /Evaluating t\(x\)/i, 'Custom local LLM must never show Evaluating t(x)');

  const { lastReply: finalMsg } = await waitForCompletedTurns(hubUrl, leadId, 1, 6000);
  assert.equal(finalMsg.turnFailed, false);
  assert.equal(finalMsg.text, 'Local Qwen answer OK');
  assert.match(String(finalMsg.thinking || ''), /Thinking about local tools/);
});

test('5. the TUI exposes the Off preset and /tx off, and preserves Alt+T auto->frontier order', () => {

  const tuiSrc = fs.readFileSync(new URL('../tui/teharness-tui.mjs', import.meta.url), 'utf8');
  const presetsMatch = tuiSrc.match(/const TX_PRESETS = \[([\s\S]*?)\];/);
  assert.ok(presetsMatch, 'TX_PRESETS missing in TUI');
  const ids = [...presetsMatch[1].matchAll(/id:\s*'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(ids, ['saver', 'auto', 'frontier', 'off'], 'TX_PRESETS must include off after frontier');
  assert.match(tuiSrc, /\['off',\s*'saver',\s*'auto',\s*'frontier'\]\.includes\(wantTx\)/, 'TUI /tx slash handler must accept off');
});
