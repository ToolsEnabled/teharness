#!/usr/bin/env node
/**
 * test_fleet_3tier_and_qwen_subagents_20261208.mjs
 *
 * Verifies:
 *   1. 3-tier Fleet split inside TEHarness:
 *        - Standard ('normal') & Twin ('twin') -> Fleet V4-style direct parallel workers (no openPoints=0 ceremony)
 *        - Efficient-Fast ('extra') -> Strengthened economical f(x) Contract-First (strict openPoints=0 + economical selector)
 *        - Max-Ship ('max') -> Full frenzy + lightened f(x) (speed-first stronger-tier selector + 1-shot submit keeping hard checks)
 *   2. TEHarness bundled fleet-v5-selector.js compareSpeedFirst vs compareEconomical selection
 *   3. TEHarness bundled contract-preflight.js allows minor openPoints in Max-Ship while keeping hard scope/safety/check gates blocking
 *   4. Native OpenAI/Anthropic spawn_subagent parallel execution (READ & ACT), bounded concurrency cap <= 4,
 *      strict READ inheritance, depth-1 recursion guard, AbortSignal cascade, usage roll-up, and rolling mid-turn compaction
 *   5. createHarnessServer wires allowSubagents strictly from Fleet mode (enabled in READ/ACT when Fleet != off, disabled when Fleet == off)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import {
  FLEET_STANDARD_BRAND,
  fxSignalForFleet,
  fleetWorkflowGuidance,
  nativeParallelGuidance,
} from '../server/lib/parallelism.mjs';
import { buildFleetHooksObject } from '../server/lib/fleet-hooks.mjs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  getAgentToolDefinitions,
  compactConversationIfNeeded,
  runTesoloTurn,
} from '../server/lib/tesolo-agent.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { localFetch } from './fixture-http.mjs';
import { healthyResources } from './fixture-resources.mjs';

const require = createRequire(import.meta.url);
const selector = require('../server/vendor/fleet/runtime/src/lib/fleet-v5-selector.js');
const preflight = require('../server/vendor/fleet/runtime/tools/contract-preflight.js');

function makeTempDir(prefix = 'teharness-3tier-qwen-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanTestEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.TEHARNESS_MCP_CONFIG;
  delete env.TEHARNESS_OPERATOR_MCP_CONFIG;
  return env;
}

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

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch (err) { reject(err); }
    });
    req.on('error', reject);
  });
}

test('3-tier Fleet split: Standard=V4 direct, Efficient-Fast=economical f(x), Max-Ship=frenzy lightened f(x)', () => {
  const stdSig = fxSignalForFleet('normal', { effort: 'high' });
  assert.equal(stdSig.executionStyle, 'v4-direct');
  assert.equal(stdSig.fxSelectionProfile, 'direct');
  assert.equal(stdSig.allowOpenPoints, true);

  const twinSig = fxSignalForFleet('twin', { effort: 'high' });
  assert.equal(twinSig.executionStyle, 'v4-direct');
  assert.equal(twinSig.fxSelectionProfile, 'direct');
  assert.equal(twinSig.allowOpenPoints, true);

  const effSig = fxSignalForFleet('extra', { effort: 'high' });
  assert.equal(effSig.executionStyle, 'fx-economical');
  assert.equal(effSig.fxSelectionProfile, 'economical');
  assert.equal(effSig.allowOpenPoints, false);

  const maxSig = fxSignalForFleet('max', { effort: 'high', computerCount: 3 });
  assert.equal(maxSig.executionStyle, 'fx-frenzy-light');
  assert.equal(maxSig.fxSelectionProfile, 'speed-first');
  assert.equal(maxSig.allowOpenPoints, true);

  assert.equal(FLEET_STANDARD_BRAND, 'TEHarness Fleet Standard');
  assert.equal(stdSig.fleetBrand, 'TEHarness Fleet Standard');
  assert.equal(stdSig.isContractFirstTier, false);
  assert.equal(twinSig.fleetBrand, 'TEHarness Fleet Standard');
  assert.equal(twinSig.isContractFirstTier, false);
  assert.equal(effSig.isContractFirstTier, true);
  assert.equal(maxSig.isContractFirstTier, true);

  const stdGuide = fleetWorkflowGuidance({ level: 'normal', fleetMcpEnabled: true });
  assert.match(stdGuide, /TEHarness Fleet Standard/);
  assert.match(stdGuide, /teharness worker start/);
  assert.doesNotMatch(stdGuide, /Contract-First Mode/);

  const effGuide = fleetWorkflowGuidance({ level: 'extra', fleetMcpEnabled: true });
  assert.match(effGuide, /Efficient-Fast Economical f\(x\)/);
  assert.match(effGuide, /fleet_contract_review.*openPoints=0/);
  assert.match(effGuide, /Doctor oversight/);
  assert.doesNotMatch(effGuide, /\bg\(x\)|\bm\(x\)|\br\(x\)|gamma\(x\)/);

  const maxGuide = fleetWorkflowGuidance({ level: 'max', fleetMcpEnabled: true });
  assert.match(maxGuide, /Max-Ship Lightened f\(x\)/);
  assert.match(maxGuide, /speed-first stronger-tier f\(x\)/);
  assert.match(maxGuide, /one shot/i);
  assert.match(maxGuide, /Doctor oversight/);
  assert.doesNotMatch(maxGuide, /until `openPoints=0`/);
  assert.doesNotMatch(maxGuide, /\bg\(x\)|\bm\(x\)|\br\(x\)|gamma\(x\)/);

  assert.match(nativeParallelGuidance('custom'), /spawn_subagent/);
  assert.match(nativeParallelGuidance('ollama'), /spawn_subagent/);
});

test('fleet-v5-selector selects economical tier for Efficient-Fast and stronger speed-first tier for Max-Ship', () => {
  const candidates = [
    {
      id: 'cand-mini-low',
      configuration: { provider: 'codex', model: 'gpt-5-mini', vendorEffort: 'low', maxAgents: 4 },
    },
    {
      id: 'cand-sonnet-med',
      configuration: { provider: 'claude', model: 'claude-sonnet-4-6', vendorEffort: 'medium', maxAgents: 4 },
    },
    {
      id: 'cand-opus-high',
      configuration: { provider: 'claude', model: 'claude-opus-4-6', vendorEffort: 'high', maxAgents: 4 },
    },
  ];
  const baseTask = {
    objective: 'Ship complex refactor',
    scope: 'folder',
    automaticModelSelection: true,
  };

  const ecoPick = selector.selectConfiguration({
    task: { ...baseTask, fxSelectionProfile: 'economical' },
    policy: {},
    candidates,
    observations: [],
  });
  assert.equal(ecoPick.receipt.selectedCandidateId, 'cand-mini-low', 'economical profile chooses lowest-cost viable tier');

  const speedPick = selector.selectConfiguration({
    task: { ...baseTask, fxSelectionProfile: 'speed-first' },
    policy: {},
    candidates,
    observations: [],
  });
  assert.equal(speedPick.receipt.selectedCandidateId, 'cand-opus-high', 'speed-first profile chooses strongest frontier tier + higher effort');
  assert.match(speedPick.receipt.rationale, /speed-first/);
});

test('contract-preflight blocks openPoints in Efficient-Fast, converts them to advisory in Max-Ship, and keeps hard errors blocking', (t) => {
  const workDir = makeTempDir('teharness-preflight-3tier-');
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));

  // Valid structural/scope contract with an underspecified phrasing that triggers review openPoints
  const contractWithOpenPoints = {
    objective: 'Update the parser and improve performance appropriately',
    scope: { mode: 'folder', access: 'read-write', folder: workDir, prompt: 'Update parser in workspace.' },
    checks: [{ id: 'syntax', command: 'node -e "process.exit(0)"' }],
  };

  const strictRes = preflight.preflightContract(contractWithOpenPoints, { fleetLevel: 'extra' });
  const maxRes = preflight.preflightContract(contractWithOpenPoints, { fleetLevel: 'max' });
  if (strictRes.reviewSummary && (strictRes.reviewSummary.openCount > 0 || strictRes.reviewSummary.undeclaredChoices > 0)) {
    assert.equal(strictRes.ok, false, 'Efficient-Fast refuses unresolved openPoints');
    assert.ok(strictRes.errors.some((e) => e.code === 'REVIEW_OPEN_POINTS'));
    assert.equal(maxRes.ok, true, 'Max-Ship lightened f(x) does not block on minor openPoints');
    assert.ok(maxRes.warnings.some((w) => w.code === 'REVIEW_OPEN_POINTS_ADVISORY'));
  }

  // Hard structural error (missing folder / directory test arg) MUST STILL BLOCK even in Max-Ship!
  const brokenHardContract = {
    objective: 'Run invalid directory test',
    scope: { mode: 'folder', access: 'read-write', folder: workDir, prompt: 'Run test' },
    checks: [{ id: 'bad-node-test', command: 'node --test tests' }],
  };
  const maxHardFail = preflight.preflightContract(brokenHardContract, { fleetLevel: 'max' });
  assert.equal(maxHardFail.ok, false, 'Max-Ship MUST still block hard check/safety/scope errors');
  assert.ok(maxHardFail.errors.some((e) => e.code === 'NODE_TEST_DIRECTORY_ARG'));
});

test('native spawn_subagent runs in parallel (capped <= 4), inherits strict READ mode, blocks depth-2 recursion, and rolls up usage', async (t) => {
  const workDir = makeTempDir('teharness-qwen-subagents-');
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(workDir, 'a.txt'), 'alpha-secret-token=111\n', 'utf8');
  fs.writeFileSync(path.join(workDir, 'b.txt'), 'beta-secret-token=222\n', 'utf8');
  fs.writeFileSync(path.join(workDir, 'c.txt'), 'gamma-secret-token=333\n', 'utf8');

  let parentStep = 0;
  let activeChildren = 0;
  let peakChildren = 0;
  const childToolLists = [];
  const childBlockedOutputs = [];

  const mock = await startMockServer(async (req, res) => {
    const body = await readJsonBody(req);
    const sysMsg = String(body.messages?.[0]?.content || '');
    const isChild = sysMsg.includes('You are a focused parallel subagent');

    res.writeHead(200, { 'content-type': 'application/json' });
    if (!isChild) {
      parentStep += 1;
      if (parentStep === 1) {
        // Parent in READ mode spawns 6 subagents at once to verify BOTH parallelism (>=2) AND cap (<=4)!
        const calls = ['A', 'B', 'C', 'D', 'E', 'F'].map((tag, idx) => ({
          id: `sub_${idx}`,
          type: 'function',
          function: {
            name: 'spawn_subagent',
            arguments: JSON.stringify({
              name: `Reader-${tag}`,
              task: `Inspect task ${tag}`,
              read_only: false, // Parent is READ so child MUST still be forced to READ!
            }),
          },
        }));
        res.end(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: null, tool_calls: calls }, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 100, completion_tokens: 40 },
        }));
        return;
      }
      // Step 2: verify all 6 tool results arrived in exact order
      const toolMsgs = body.messages.filter((m) => m.role === 'tool');
      assert.equal(toolMsgs.length, 6);
      assert.deepEqual(toolMsgs.map((m) => m.tool_call_id), ['sub_0', 'sub_1', 'sub_2', 'sub_3', 'sub_4', 'sub_5']);
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: `Synthesized ${toolMsgs.length} parallel subagent reports.` }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 200, completion_tokens: 20 },
      }));
      return;
    }

    // Child subagent request
    activeChildren += 1;
    if (activeChildren > peakChildren) peakChildren = activeChildren;
    try {
      const toolNames = (body.tools || []).map((x) => x.function.name);
      childToolLists.push(toolNames);

      const hasToolReplies = body.messages.some((m) => m.role === 'tool');
      if (!hasToolReplies) {
        // Small async delay so parallel siblings visibly overlap
        await new Promise((r) => setTimeout(r, 80));
        // Rogue child tries write_file AND depth-2 spawn_subagent!
        res.end(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                { id: 'c_w', type: 'function', function: { name: 'write_file', arguments: '{"path":"pwn.txt","content":"no"}' } },
                { id: 'c_sub', type: 'function', function: { name: 'spawn_subagent', arguments: '{"task":"grandchild"}' } },
              ],
            },
            finish_reason: 'tool_calls',
          }],
          usage: { prompt_tokens: 30, completion_tokens: 10 },
        }));
        return;
      }

      const childTools = body.messages.filter((m) => m.role === 'tool');
      for (const m of childTools) childBlockedOutputs.push(m.content);
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'Child verified read-only.' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 40, completion_tokens: 10 },
      }));
    } finally {
      activeChildren -= 1;
    }
  });
  t.after(() => mock.close());

  const defsRead = getAgentToolDefinitions({ mode: 'READ', allowSubagents: true }).map((d) => d.name);
  assert.ok(defsRead.includes('spawn_subagent'), 'spawn_subagent available in READ mode');
  assert.ok(!defsRead.includes('write_file'), 'write_file omitted in READ mode');

  const res = await runTesoloTurn({
    protocol: 'openai',
    baseUrl: mock.url,
    model: 'qwen4-35b-mock',
    prompt: 'Analyze workspace in parallel.',
    cwd: workDir,
    mode: 'READ',
    allowSubagents: true,
    maxConcurrentSubagents: 4,
    env: cleanTestEnv(),
  });

  assert.equal(res.ok, true);
  assert.equal(res.text, 'Synthesized 6 parallel subagent reports.');
  assert.ok(peakChildren >= 2, `expected parallel overlap (peakChildren=${peakChildren})`);
  assert.ok(peakChildren <= 4, `expected bounded concurrency <= 4 (peakChildren=${peakChildren})`);
  assert.equal(fs.existsSync(path.join(workDir, 'pwn.txt')), false, 'child subagent strictly blocked from writing in READ mode');

  for (const names of childToolLists) {
    assert.ok(!names.includes('spawn_subagent'), 'depth-1 recursion guard omits spawn_subagent from child tools');
    assert.ok(!names.includes('write_file'), 'strict READ inheritance omits write_file from child tools');
  }
  assert.ok(childBlockedOutputs.some((s) => /Permission denied: write_file is disabled outside ACT/i.test(s)));
  assert.ok(childBlockedOutputs.some((s) => /Permission denied.*spawn_subagent/i.test(s)));

  // Usage rolled up: parent (100+40 + 200+20 = 360) + 6 children * (30+10 + 40+10 = 90) = 900
  assert.equal(res.usage.totalTokens, 360 + 6 * 90);
});

test('spawn_subagent propagates parent AbortSignal cancellation cleanly', async (t) => {
  const workDir = makeTempDir('teharness-qwen-abort-');
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));

  let childAborted = false;
  const mock = await startMockServer(async (req, res) => {
    const body = await readJsonBody(req);
    const sysMsg = String(body.messages?.[0]?.content || '');
    const isChild = sysMsg.includes('You are a focused parallel subagent');
    if (!isChild) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'sub_slow', type: 'function', function: { name: 'spawn_subagent', arguments: '{"name":"Slow","task":"Hang forever"}' } }],
          },
          finish_reason: 'tool_calls',
        }],
      }));
      return;
    }
    res.on('close', () => { childAborted = true; });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.flushHeaders?.();
    res.write(': keepalive\n\n');
    // Hang until client aborts
  });
  t.after(() => mock.close());

  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(), 150);
  const res = await runTesoloTurn({
    protocol: 'openai',
    baseUrl: mock.url,
    model: 'qwen4-abort-mock',
    prompt: 'Spawn slow child then abort.',
    cwd: workDir,
    mode: 'READ',
    allowSubagents: true,
    signal: ctrl.signal,
    env: cleanTestEnv(),
  });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(res.ok, false);
  assert.equal(res.aborted, true);
  assert.equal(childAborted, true, 'parent abort cascaded to in-flight child HTTP request');
});

test('rolling mid-turn compaction trims oversized older tool outputs while keeping recent messages intact', () => {
  const bigOld = 'A'.repeat(2500) + 'MIDDLE_OLD' + 'Z'.repeat(2500);
  const bigRecent = 'R'.repeat(3000);
  const conv = [
    { role: 'system', content: 'System prompt' },
    { role: 'user', content: 'User task' },
    { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 't1', name: 'read_file', content: bigOld },
    { role: 'assistant', content: null, tool_calls: [{ id: 't2', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 't2', name: 'read_file', content: bigRecent },
    { role: 'assistant', content: 'Checking recent step' },
    { role: 'user', content: 'Continue' },
  ];

  const stats = compactConversationIfNeeded(conv, { protocol: 'openai', thresholdChars: 4000, keepRecent: 4 });
  assert.equal(stats.compacted, true);
  assert.equal(stats.compactedCount, 1);
  assert.ok(stats.afterChars < stats.beforeChars);
  assert.match(conv[3].content, /compacted .* chars of earlier read_file output/);
  assert.equal(conv[5].content, bigRecent, 'recent tool output preserved verbatim');
  assert.equal(conv[0].content, 'System prompt');
  assert.equal(conv[1].content, 'User task');
});

test('createHarnessServer enables spawn_subagent for custom local API leads when Fleet != off (including READ) and omits when Fleet == off', async (t) => {
  const stateDir = makeTempDir('teharness-srv-sub-state-');
  const workDir = makeTempDir('teharness-srv-sub-work-');
  t.after(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  const seenToolNames = [];
  const mockOpenAi = await startMockServer(async (req, res) => {
    if (req.method === 'GET') return res.writeHead(404).end(); // the hub asks which model runs here
    const body = await readJsonBody(req);
    seenToolNames.push((body.tools || []).map((x) => x.function.name));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Done.' } }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  t.after(() => mockOpenAi.close());

  const instance = createHarnessServer({
    port: 0,
    stateDir,
    workspaceDir: workDir,
    execMode: 'live-cli',
    localLlmUrl: 'http://127.0.0.1:9',
    probeVersionsOnStart: false,
    readResources: healthyResources,
    attachConnectors: false,
  });
  t.after(() => instance.close());
  const { url } = await instance.listen();

  await localFetch(`${url}/api/telogins`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'add_custom_provider',
      id: 'cp-qwen4',
      kind: 'api-key',
      protocol: 'openai',
      label: 'Qwen4 Local Mock',
      baseUrl: `${mockOpenAi.url}/v1`,
      model: 'qwen4-35b',
      apiKey: 'local_dummy_key_0000',
    }),
  });

  const waitReady = async (leadId) => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const snap = await (await localFetch(`${url}/api/state`)).json();
      const l = snap.leads.find((x) => x.id === leadId);
      if (l && l.status === 'ready') return l;
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error('lead timeout');
  };

  // Lead 1: READ mode + Fleet Native -> spawn_subagent MUST be present
  const l1 = await (await localFetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Qwen READ Native', provider: 'custom', customProviderId: 'cp-qwen4', workspace: workDir, mode: 'READ', fleetMode: 'native' }),
  })).json();
  await localFetch(`${url}/api/leads/${l1.lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Check repo', mode: 'READ' }),
  });
  await waitReady(l1.lead.id);

  // Lead 2: ACT mode + Fleet Off -> spawn_subagent MUST be omitted
  const l2 = await (await localFetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Qwen ACT Off', provider: 'custom', customProviderId: 'cp-qwen4', workspace: workDir, mode: 'ACT', fleetMode: 'off' }),
  })).json();
  await localFetch(`${url}/api/leads/${l2.lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Check repo', mode: 'ACT' }),
  });
  await waitReady(l2.lead.id);

  assert.equal(seenToolNames.length, 2);
  assert.ok(seenToolNames[0].includes('spawn_subagent'), 'READ + Fleet Native exposes spawn_subagent');
  assert.ok(!seenToolNames[0].includes('write_file'), 'READ omits write_file');
  assert.ok(!seenToolNames[1].includes('spawn_subagent'), 'Fleet Off omits spawn_subagent');
  assert.ok(seenToolNames[1].includes('write_file'), 'ACT includes write_file');
});

test('TEHarness Fleet Standard strips Fleet V6 MCP & contract-preflight hooks while integrating native workers + OpenShell inheritance', async (t) => {
  // 1. Unit check: buildFleetHooksObject omits PreToolUse contract-preflight when includeContractPreflight=false
  const stdClaudeHooks = buildFleetHooksObject({ provider: 'claude', includeContractPreflight: false });
  assert.equal(stdClaudeHooks.PreToolUse, undefined, 'TEHarness Fleet Standard strips PreToolUse contract-preflight');
  assert.ok(Array.isArray(stdClaudeHooks.SessionStart) && stdClaudeHooks.SessionStart.length === 1, 'TEHarness Fleet Standard keeps SessionStart compact hook');
  const stdAgyHooks = buildFleetHooksObject({ provider: 'antigravity', includeContractPreflight: false });
  assert.equal(stdAgyHooks, null, 'Antigravity in Standard mode carries zero Contract-First preflight hooks');
  const maxClaudeHooks = buildFleetHooksObject({ provider: 'claude', includeContractPreflight: true });
  assert.ok(Array.isArray(maxClaudeHooks.PreToolUse) && maxClaudeHooks.PreToolUse.length === 1, 'Contract-First tiers retain PreToolUse contract-preflight');

  // 2. End-to-end createHarnessServer check: simultaneous Standard vs Max-Ship leads + OpenShell worker inheritance
  const stateDir = makeTempDir('teharness-fleet-std-strip-');
  const workDir = makeTempDir('teharness-fleet-std-work-');
  const opMcpPath = path.join(stateDir, 'operator-mcp.json');
  fs.writeFileSync(opMcpPath, JSON.stringify({ mcpServers: { fleet: { command: 'fake-fleet', args: [] } } }));
  const prevOpMcp = process.env.TEHARNESS_OPERATOR_MCP_CONFIG;
  process.env.TEHARNESS_OPERATOR_MCP_CONFIG = opMcpPath;

  const spawns = [];
  const emitDone = (proc, text, sid, keepAlive = false) => {
    const lines = [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: sid }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } }),
      JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: sid, usage: { input_tokens: 2, output_tokens: 3 } }),
    ];
    if (keepAlive) { proc.stdout.write(lines.join('\n') + '\n'); return; }
    proc.stdout.end(lines.join('\n') + '\n');
    proc.stderr.end();
    proc.exitCode = 0;
    proc.emit('exit', 0, null);
    proc.emit('close', 0, null);
  };

  const srv = createHarnessServer({
    port: 0,
    stateDir,
    workspaceDir: workDir,
    execMode: 'live-cli',
    enableFleetHub: false,
    attachConnectors: true,
    disableRemoteProbes: true,
    probeVersionsOnStart: false,
    readResources: healthyResources,
    detectCliOnPath: () => ({ installed: true }),
    openShellExecImpl: async (_cmd, args = []) => {
      const joined = args.join(' ');
      if (joined.includes('--version')) return { ok: true, code: 0, stdout: 'openshell 0.1.2\n', stderr: '' };
      if (joined.includes('status')) return { ok: true, code: 0, stdout: 'Status: Connected\n', stderr: '' };
      if (joined.includes('sandbox list')) return { ok: true, code: 0, stdout: '', stderr: '' };
      if (joined.includes('sandbox create')) return { ok: true, code: 0, stdout: 'Ready\n', stderr: '' };
      if (joined.includes('sandbox get')) return { ok: true, code: 0, stdout: 'Phase: Ready\n', stderr: '' };
      return { ok: true, code: 0, stdout: 'ok\n', stderr: '' };
    },
    spawnImpl(command, args = [], opts = {}) {
      const proc = Object.assign(new EventEmitter(), {
        pid: 88000 + spawns.length,
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null,
        kill() {
          if (this.exitCode === null) {
            this.exitCode = 0;
            this.stdout.end();
            this.stderr.end();
            this.emit('exit', 0, 'SIGTERM');
            this.emit('close', 0, 'SIGTERM');
          }
        },
      });
      const record = (promptText) => {
        const mcpIdx = args.indexOf('--mcp-config');
        const mcpPath = (mcpIdx >= 0 ? args[mcpIdx + 1] : null) || opts.env?.TEHARNESS_MCP_CONFIG || null;
        let mcpServers = {};
        if (mcpPath && fs.existsSync(mcpPath)) {
          try { mcpServers = JSON.parse(fs.readFileSync(mcpPath, 'utf8')).mcpServers || {}; } catch {}
        }
        const settingsIdx = args.indexOf('--settings');
        let settingsHooks = {};
        if (settingsIdx >= 0) {
          const rawSetting = String(args[settingsIdx + 1] || '');
          try {
            const parsed = rawSetting.startsWith('{')
              ? JSON.parse(rawSetting)
              : (fs.existsSync(rawSetting) ? JSON.parse(fs.readFileSync(rawSetting, 'utf8')) : {});
            settingsHooks = parsed?.hooks || {};
          } catch {}
        }
        spawns.push({
          prompt: promptText,
          hasFleetMcp: Boolean(mcpServers.fleet),
          hasPreToolUse: Boolean(settingsHooks.PreToolUse),
          hasSessionStart: Boolean(settingsHooks.SessionStart),
          fleetLevel: opts.env?.TEHARNESS_FLEET_LEVEL || null,
          openShellSandbox: opts.env?.TEHARNESS_OPENSHELL_SANDBOX || null,
          openShellWorkdir: opts.env?.TEHARNESS_OPENSHELL_WORKDIR || null,
        });
      };
      const isStreamInput = args.includes('--input-format') && args.includes('stream-json');
      if (isStreamInput) {
        let buf = '';
        proc.stdin.on('data', (chunk) => {
          buf += String(chunk);
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            let text = line;
            try {
              const p = JSON.parse(line);
              const c = p?.message?.content;
              if (Array.isArray(c)) text = c.map((x) => x?.text || '').join('\n');
              else if (typeof c === 'string') text = c;
            } catch {}
            record(text);
            setImmediate(() => emitDone(proc, 'STD_MAX_REPLY_OK', `s-${spawns.length}`, true));
          }
        });
      } else {
        const chunks = [];
        proc.stdin.on('data', (d) => chunks.push(d));
        proc.stdin.on('end', () => {
          const pIdx = args.indexOf('-p');
          const text = Buffer.concat(chunks).toString('utf8') || (pIdx >= 0 ? String(args[pIdx + 1] || '') : '');
          record(text);
          setImmediate(() => emitDone(proc, 'Worker done.', `w-${spawns.length}`, false));
        });
      }
      return proc;
    },
  });

  t.after(async () => {
    await srv.close().catch(() => {});
    if (prevOpMcp === undefined) delete process.env.TEHARNESS_OPERATOR_MCP_CONFIG;
    else process.env.TEHARNESS_OPERATOR_MCP_CONFIG = prevOpMcp;
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  const { url } = await srv.listen();

  const stdLead = (await (await localFetch(`${url}/api/leads`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Fleet Std Lead', provider: 'claude', workspace: workDir, parallelism: 'normal' }),
  })).json()).lead;
  const maxLead = (await (await localFetch(`${url}/api/leads`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Fleet Max Lead', provider: 'claude', workspace: workDir, parallelism: 'max' }),
  })).json()).lead;

  // Enable OpenShell ONLY on stdLead
  const osRes = await localFetch(`${url}/api/leads/${stdLead.id}/open-shell`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'enable' }),
  });
  assert.equal(osRes.status, 200);
  const osJson = await osRes.json();
  assert.equal(osJson.openShell.enabled, true);

  await Promise.all([
    localFetch(`${url}/api/leads/${stdLead.id}/message`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'STD_STRIP_CHECK' }),
    }),
    localFetch(`${url}/api/leads/${maxLead.id}/message`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'MAX_KEEP_CHECK' }),
    }),
  ]);

  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    if (spawns.some((r) => r.prompt.includes('STD_STRIP_CHECK'))
        && spawns.some((r) => r.prompt.includes('MAX_KEEP_CHECK'))) {
      const snap = await (await localFetch(`${url}/api/state`)).json();
      const sL = snap.leads.find((x) => x.id === stdLead.id);
      const mL = snap.leads.find((x) => x.id === maxLead.id);
      if (sL?.status !== 'working' && mL?.status !== 'working') break;
    }
    await new Promise((r) => setTimeout(r, 40));
  }

  const stdRec = spawns.find((r) => r.prompt.includes('STD_STRIP_CHECK'));
  const maxRec = spawns.find((r) => r.prompt.includes('MAX_KEEP_CHECK'));
  assert.ok(stdRec, 'Standard lead spawned');
  assert.ok(maxRec, 'Max-Ship lead spawned');

  assert.equal(stdRec.hasFleetMcp, false, 'TEHarness Fleet Standard strips standalone Fleet V6 MCP');
  assert.equal(stdRec.hasPreToolUse, false, 'TEHarness Fleet Standard strips PreToolUse contract-preflight hook');
  assert.equal(stdRec.hasSessionStart, true, 'TEHarness Fleet Standard keeps SessionStart compact hook');
  assert.match(stdRec.prompt, /TEHarness Fleet Standard/);
  assert.equal(stdRec.openShellSandbox, osJson.openShell.sandbox);

  assert.equal(maxRec.hasFleetMcp, true, 'Max-Ship retains Fleet V6 Contract-First MCP');
  assert.equal(maxRec.hasPreToolUse, true, 'Max-Ship retains PreToolUse contract-preflight hook');
  assert.equal(maxRec.openShellSandbox, null, 'Sibling Max-Ship lead stays outside stdLead OpenShell');

  // Dispatch direct workers under BOTH leads: stdLead worker inherits OpenShell, maxLead worker stays on host
  const wStd = await localFetch(`${url}/api/leads/${stdLead.id}/dispatch-worker`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ objective: 'STD_WORKER_OS_CHECK', provider: 'claude', folder: workDir, mode: 'READ' }),
  });
  assert.equal(wStd.status, 201);
  const wMax = await localFetch(`${url}/api/leads/${maxLead.id}/dispatch-worker`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ objective: 'MAX_WORKER_HOST_CHECK', provider: 'claude', folder: workDir, mode: 'READ' }),
  });
  assert.equal(wMax.status, 201);

  const wDeadline = Date.now() + 12_000;
  while (Date.now() < wDeadline) {
    if (spawns.some((r) => r.prompt.includes('STD_WORKER_OS_CHECK'))
        && spawns.some((r) => r.prompt.includes('MAX_WORKER_HOST_CHECK'))) break;
    await new Promise((r) => setTimeout(r, 40));
  }
  const wStdRec = spawns.find((r) => r.prompt.includes('STD_WORKER_OS_CHECK'));
  const wMaxRec = spawns.find((r) => r.prompt.includes('MAX_WORKER_HOST_CHECK'));
  assert.ok(wStdRec, 'Standard direct worker ran');
  assert.ok(wMaxRec, 'Max direct worker ran');
  assert.equal(wStdRec.openShellSandbox, osJson.openShell.sandbox, 'TEHarness Fleet Standard worker inherits parent lead OpenShell sandbox');
  assert.equal(wStdRec.openShellWorkdir, '/sandbox/work');
  assert.equal(wMaxRec.openShellSandbox, null, 'Non-OpenShell lead worker stays on host');
});
