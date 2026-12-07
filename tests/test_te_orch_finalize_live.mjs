import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { readOperatorToken } from '../server/lib/operator-auth.mjs';
import { TE_ORCH_CHOICE_ID, TE_ORCH_LABEL, createLeadOrchestrator } from '../server/lib/te-orch/index.mjs';
import { healthyResources } from './fixture-resources.mjs';

function makeFakeClaudeCli(scriptPath, modeFile) {
  const src = `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const mode = fs.existsSync(${JSON.stringify(modeFile)}) ? fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim() : 'ok';
  if (mode === 'fail') {
    process.stderr.write('simulated provider failure\\n');
    process.exit(1);
    return;
  }
  process.stdout.write(JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: 'orch-sess-1',
    result: 'TE Orch ok reply (' + mode + ')',
    usage: { input_tokens: 4321, output_tokens: 120 },
  }) + '\\n');
  process.exit(0);
});
`;
  fs.writeFileSync(scriptPath, src, { mode: 0o755 });
}

function readEvents(stateDir) {
  const p = path.join(stateDir, 'events.jsonl');
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .filter(Boolean);
}

async function waitForTurnSettled(url, headers, leadId, expectedAssistantCount, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let lead = null;
  while (Date.now() < deadline) {
    const r = await fetch(`${url}/api/leads/${leadId}`, { headers });
    lead = (await r.json()).lead;
    const assistants = (lead?.messages || []).filter((m) => m.role === 'assistant');
    const last = assistants.at(-1);
    if (
      lead?.status === 'ready'
      && assistants.length >= expectedAssistantCount
      && last
      && !last.streaming
      && last.turnStatus !== 'working'
    ) {
      return lead;
    }
    await delay(50);
  }
  return lead;
}

test('Wave 3: TE Orch finalizeLive records inputTokens on ok:true and settles cleanly on ok:false without ReferenceError wedge', async (t) => {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'th-teorch-finalize-'));
  const stateDir = path.join(rootTmp, 'state');
  const workDir = path.join(rootTmp, 'work');
  const binDir = path.join(rootTmp, 'bin');
  for (const d of [stateDir, workDir, binDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });

  const modeFile = path.join(rootTmp, 'cli-mode.txt');
  const fakeClaude = path.join(binDir, 'claude');
  makeFakeClaudeCli(fakeClaude, modeFile);

  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  const hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    defaultWorkspace: workDir,
    execMode: 'live-cli',
    attachConnectors: false,
    enableFleetHub: false,
    fleetHubEnabled: false,
    disableExternalPasskeyRelay: true,
    tesiProfile: null,
    probeVersionsOnStart: false,
    apiUrl: 'http://127.0.0.1:1/api/v1/teci',
    localLlmUrl: 'http://127.0.0.1:1',
    teciApiEnabled: false,
    readResources: healthyResources,
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', path: bin === 'claude' ? fakeClaude : null, location: bin === 'claude' ? fakeClaude : null }),
    spawnImpl: (cmd, args, opts) => spawn(cmd === 'claude' ? fakeClaude : cmd, args, opts),
  });
  const { url } = await hub.listen();
  const token = readOperatorToken(fs.realpathSync(stateDir));
  t.after(async () => {
    await hub.close().catch(() => {});
    fs.rmSync(rootTmp, { recursive: true, force: true });
  });

  hub.teloginsStore.setDriverProbes({
    claude: { installed: true, path: fakeClaude },
    codex: { installed: false, path: null },
    antigravity: { installed: false, path: null },
    grok: { installed: false, path: null },
  });

  const headers = {
    'content-type': 'application/json',
    origin: url,
    authorization: `Bearer ${token}`,
  };

  const created = await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: 'TE Orch Finalize Lead',
      provider: 'te',
      model: 'orch',
      effort: 'auto',
      fleetMode: 'off',
      workspace: workDir,
    }),
  });
  assert.equal(created.status, 201);
  const createdBody = await created.json();
  const leadId = createdBody.lead.id;
  assert.equal(createdBody.lead.te?.kind, TE_ORCH_CHOICE_ID);

  // Turn 1: ok: true
  fs.writeFileSync(modeFile, 'ok');
  const send1 = await fetch(`${url}/api/leads/${leadId}/message`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ text: 'Run TE Orch ok turn', mode: 'ACT' }),
  });
  assert.equal(send1.status, 200);

  const lead1 = await waitForTurnSettled(url, headers, leadId, 1);
  assert.equal(unhandled.length, 0, 'zero unhandled rejections on ok:true: ' + unhandled.map(String).join('; '));
  assert.equal(lead1.status, 'ready', 'TE Orch lead must settle to ready after ok:true');
  assert.equal(lead1.inflight ?? null, null);
  assert.equal(lead1.te?.kind, TE_ORCH_CHOICE_ID);
  assert.equal(lead1.te?.session?.turns, 1);
  assert.equal(lead1.te?.session?.lastInputTokens, 4321);
  assert.equal(lead1.te?.session?.errorCount, 0);
  assert.equal(lead1.te?.session?.consecutiveErrors, 0);
  const msg1 = lead1.messages.filter((m) => m.role === 'assistant').at(-1);
  assert.match(msg1.text, /TE Orch ok reply \(ok\)/);
  assert.ok(String(msg1.routeBadge || '').startsWith(`${TE_ORCH_LABEL} ·`), `expected TE Orch badge, got ${msg1.routeBadge}`);
  assert.equal(msg1.turnFailed, false);

  await hub.store.flush();
  const finishedAfter1 = readEvents(stateDir).filter((e) => e.type === 'lead_turn_finished' && e.leadId === leadId);
  assert.equal(finishedAfter1.length, 1, 'lead_turn_finished emitted for Turn 1');

  // Turn 2: ok: false (reproduces the lead-de518d crash/wedge failure path)
  fs.writeFileSync(modeFile, 'fail');
  const send2 = await fetch(`${url}/api/leads/${leadId}/message`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ text: 'Run TE Orch failing turn', mode: 'ACT' }),
  });
  assert.equal(send2.status, 200);

  const lead2 = await waitForTurnSettled(url, headers, leadId, 2);
  assert.equal(unhandled.length, 0, 'zero unhandled rejections on ok:false: ' + unhandled.map(String).join('; '));
  assert.equal(lead2.status, 'ready', 'TE Orch lead must settle to ready after ok:false (never wedged in working)');
  assert.equal(lead2.inflight ?? null, null);
  assert.equal(lead2.te?.session?.turns, 2);
  assert.equal(lead2.te?.session?.errorCount, 1);
  assert.equal(lead2.te?.session?.consecutiveErrors, 1);
  const msg2 = lead2.messages.filter((m) => m.role === 'assistant').at(-1);
  assert.equal(msg2.turnFailed, true);
  assert.ok(String(msg2.text || '').trim().length > 0, 'failed turn assistantMsg.text must be populated');
  assert.equal(msg2.steps?.[2]?.status, 'failed');
  assert.equal(msg2.steps?.[3]?.status, 'failed');

  await hub.store.flush();
  const finishedAfter2 = readEvents(stateDir).filter((e) => e.type === 'lead_turn_finished' && e.leadId === leadId);
  assert.equal(finishedAfter2.length, 2, 'lead_turn_finished emitted for Turn 2');
});

test('Wave 3: throwing teOrch.afterTurn hook is caught in finalizeLive and never wedges lead or drops assistantMsg/lead_turn_finished', async (t) => {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'th-teorch-throw-'));
  const stateDir = path.join(rootTmp, 'state');
  const workDir = path.join(rootTmp, 'work');
  const binDir = path.join(rootTmp, 'bin');
  for (const d of [stateDir, workDir, binDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });

  const modeFile = path.join(rootTmp, 'cli-mode.txt');
  const fakeClaude = path.join(binDir, 'claude');
  makeFakeClaudeCli(fakeClaude, modeFile);

  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  let afterTurnCalls = 0;
  let capturedInputTokens = [];
  const baseOrch = createLeadOrchestrator({
    teloginsStore: {
      presentAvailableModels: () => [{ provider: 'claude', model: 'claude-opus-4-6' }],
      providerPriority: () => ['claude'],
      getApiUrl: () => '',
      getEffectiveApiKey: () => '',
    },
    resolveModel: (_provider, model) => ({ id: model || 'claude-opus-4-6', efforts: ['low', 'medium', 'high'] }),
    installedVendors: () => ['claude'],
  });
  const throwingOrch = Object.freeze({
    ...baseOrch,
    afterTurn(_lead, meta) {
      afterTurnCalls += 1;
      capturedInputTokens.push(meta?.inputTokens);
      throw new Error('simulated_afterTurn_boom');
    },
  });

  const hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    defaultWorkspace: workDir,
    execMode: 'live-cli',
    attachConnectors: false,
    enableFleetHub: false,
    fleetHubEnabled: false,
    disableExternalPasskeyRelay: true,
    tesiProfile: null,
    probeVersionsOnStart: false,
    apiUrl: 'http://127.0.0.1:1/api/v1/teci',
    localLlmUrl: 'http://127.0.0.1:1',
    teciApiEnabled: false,
    readResources: healthyResources,
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', path: bin === 'claude' ? fakeClaude : null, location: bin === 'claude' ? fakeClaude : null }),
    spawnImpl: (cmd, args, opts) => spawn(cmd === 'claude' ? fakeClaude : cmd, args, opts),
    teOrch: throwingOrch,
  });
  const { url } = await hub.listen();
  const token = readOperatorToken(fs.realpathSync(stateDir));
  t.after(async () => {
    await hub.close().catch(() => {});
    fs.rmSync(rootTmp, { recursive: true, force: true });
  });

  hub.teloginsStore.setDriverProbes({
    claude: { installed: true, path: fakeClaude },
    codex: { installed: false, path: null },
    antigravity: { installed: false, path: null },
    grok: { installed: false, path: null },
  });

  const headers = {
    'content-type': 'application/json',
    origin: url,
    authorization: `Bearer ${token}`,
  };

  const created = await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: 'TE Orch Throw Hook Lead',
      provider: 'te',
      model: 'orch',
      effort: 'auto',
      fleetMode: 'off',
      workspace: workDir,
    }),
  });
  assert.equal(created.status, 201);
  const leadId = (await created.json()).lead.id;

  // Turn 1: ok: true with throwing afterTurn
  fs.writeFileSync(modeFile, 'hook-ok');
  const send1 = await fetch(`${url}/api/leads/${leadId}/message`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ text: 'Turn with throwing afterTurn (ok)', mode: 'ACT' }),
  });
  assert.equal(send1.status, 200);
  const lead1 = await waitForTurnSettled(url, headers, leadId, 1);

  assert.equal(afterTurnCalls, 1);
  assert.equal(capturedInputTokens[0], 4321);
  assert.equal(unhandled.length, 0, 'throwing afterTurn must not produce unhandled rejection');
  assert.equal(lead1.status, 'ready');
  const msg1 = lead1.messages.filter((m) => m.role === 'assistant').at(-1);
  assert.match(msg1.text, /TE Orch ok reply \(hook-ok\)/);

  // Turn 2: ok: false with throwing afterTurn
  fs.writeFileSync(modeFile, 'fail');
  const send2 = await fetch(`${url}/api/leads/${leadId}/message`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ text: 'Turn with throwing afterTurn (fail)', mode: 'ACT' }),
  });
  assert.equal(send2.status, 200);
  const lead2 = await waitForTurnSettled(url, headers, leadId, 2);

  assert.equal(afterTurnCalls, 2);
  assert.equal(unhandled.length, 0, 'throwing afterTurn on ok:false must not produce unhandled rejection');
  assert.equal(lead2.status, 'ready');
  const msg2 = lead2.messages.filter((m) => m.role === 'assistant').at(-1);
  assert.equal(msg2.turnFailed, true);
  assert.ok(String(msg2.text || '').trim().length > 0);

  await hub.store.flush();
  const finished = readEvents(stateDir).filter((e) => e.type === 'lead_turn_finished' && e.leadId === leadId);
  assert.equal(finished.length, 2, 'lead_turn_finished emitted for both turns despite throwing afterTurn');
});
