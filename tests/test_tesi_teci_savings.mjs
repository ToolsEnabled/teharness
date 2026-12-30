import assert from 'node:assert/strict';
import { afterLifo, rmDirResilient } from './helpers/cleanup.mjs';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { createTeciApiClient } from '../server/lib/api-client.mjs';
import { buildQuotaSaverSplitPlan, executeQuotaSaverSplitPlan } from '../server/lib/fleet-teci-router.mjs';
import {
  buildSavingsSnapshot,
  createZeroOffloadMetrics,
  estimateFrontierUsd,
  formatCliSavingsStatus,
  formatCompactSavingsTelemetry,
} from '../server/lib/real-savings-meter.mjs';
import {
  createTesiTeciHooks,
  digestContextBatchWithTeci,
  digestContextWithTeci,
  executeTesiTeciWorkflow,
  planTesiTeciWorkflow,
  resolveTesiTeciPolicy,
} from '../server/lib/tesi-teci-workflow.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';

const require = createRequire(import.meta.url);
const hubBudgetModule = require('../server/vendor/fleet/runtime/src/lib/fleet-hub-budget.js');
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(ROOT_DIR, 'bin', 'teharness.mjs');

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function mkTempDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  afterLifo(t, () => rmDirResilient(dir));
  return dir;
}

function makeLargeUnifiedDiff(fileCount = 4) {
  const blocks = [];
  for (let i = 1; i <= fileCount; i += 1) {
    const lines = [
      `diff --git a/src/module_${i}.mjs b/src/module_${i}.mjs`,
      `--- a/src/module_${i}.mjs`,
      `+++ b/src/module_${i}.mjs`,
      `@@ -1,20 +1,22 @@`,
    ];
    for (let l = 1; l <= 45; l += 1) {
      lines.push(` export function helper_${i}_${l}(x) { return x + ${l}; }`);
    }
    lines.push(`-export const VERSION_${i} = 1;`);
    lines.push(`+export const VERSION_${i} = 2;`);
    blocks.push(lines.join('\n'));
  }
  return blocks.join('\n');
}

function makeLargeTestLog() {
  const lines = ['TAP version 13'];
  for (let i = 1; i <= 140; i += 1) {
    lines.push(`ok ${i} - passing test suite case #${i} verifying module behavior and deterministic output`);
  }
  lines.push('not ok 141 - parser handles empty stream cleanly');
  lines.push('  ---');
  lines.push('  error: TypeError: Cannot read properties of undefined (reading "length") at src/parser.py:42');
  lines.push('  ...');
  lines.push('# tests 141');
  lines.push('# pass 140');
  lines.push('# fail 1');
  return lines.join('\n');
}

async function startMockTeciServer(t, handler) {
  let requests = 0;
  let inFlight = 0;
  let peakInFlight = 0;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      requests += 1;
      inFlight += 1;
      if (inFlight > peakInFlight) peakInFlight = inFlight;
      try {
        if (req.method === 'GET' && req.url?.endsWith('/health')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, backend_mode: 'mock-local', live_backend_available: true }));
          return;
        }
        let body = {};
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
        const result = await handler(body, req);
        const status = result?.status || 200;
        const payload = result?.body ?? result;
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      } finally {
        inFlight -= 1;
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  afterLifo(t, () => new Promise((resolve) => server.close(resolve)));
  return {
    baseUrl: `http://127.0.0.1:${port}/api/v1/teci`,
    getRequests: () => requests,
    resetRequests: () => { requests = 0; peakInFlight = 0; },
    getPeakInFlight: () => peakInFlight,
  };
}

function defaultMockTeciHandler(delayMs = 20) {
  return async (body) => {
    if (delayMs > 0) await delay(delayMs);
    const obj = String(body?.contract?.objective || '');

    if (obj.includes('"teci.localize_context.v1"')) {
      let parsed = {};
      try { parsed = JSON.parse(obj); } catch {}
      const fileKeys = Object.keys(parsed.files || {});
      const origTokens = Math.max(1000, Math.ceil(obj.length / 4));
      const compTokens = Math.max(120, Math.floor(origTokens * 0.18));
      return {
        ok: true,
        offload: true,
        model: 'teci-1',
        task_class: 'summarize',
        preview_output: JSON.stringify({
          ok: true,
          schema: 'teci.localize_context.v1',
          localizer_engine: 'context_chunk_retriever_v32',
          ranked_files: fileKeys.slice(0, 4).map((f) => ({ file_path: f, score: 0.94 })),
          original_tokens: origTokens,
          compressed_tokens: compTokens,
          compression_ratio: Number((origTokens / compTokens).toFixed(2)),
          compressed_context: `Key excerpts for ${fileKeys.slice(0, 3).join(', ')}: verified entrypoints and error locus.`,
        }),
        usage: { prompt_tokens: origTokens, completion_tokens: compTokens, total_tokens: origTokens + compTokens },
      };
    }

    if (obj.includes('"teci.route_effort.v1"')) {
      return {
        ok: true,
        offload: true,
        model: 'teci-1',
        task_class: 'triage',
        preview_output: JSON.stringify({
          ok: true,
          schema: 'teci.route_effort.v1',
          predicted_domain: 'code_bugfix',
          effort_tier: 'TIER_1_LOW',
        }),
        usage: { prompt_tokens: 160, completion_tokens: 40, total_tokens: 200 },
      };
    }

    if (obj.includes('"teci.verify_output.v1"')) {
      return {
        ok: true,
        offload: true,
        model: 'teci-1',
        task_class: 'verify-draft',
        preview_output: JSON.stringify({
          ok: true,
          schema: 'teci.verify_output.v1',
          effective_domain: 'code_single',
          action: 'ACCEPT_LOCAL',
          meta_error_prob: 0.04,
        }),
        usage: { prompt_tokens: 340, completion_tokens: 55, total_tokens: 395 },
      };
    }

    if (obj.includes('"teci.repair_output.v1"')) {
      return {
        ok: true,
        offload: true,
        model: 'teci-1',
        task_class: 'receipt-draft',
        preview_output: JSON.stringify({
          ok: true,
          schema: 'teci.repair_output.v1',
          repaired_output: '{"repaired":true,"status":"ok"}',
        }),
        usage: { prompt_tokens: 210, completion_tokens: 30, total_tokens: 240 },
      };
    }

    if (obj.startsWith('Summarize this diff:')) {
      return {
        ok: true,
        offload: true,
        model: 'teci-1',
        task_class: 'summarize',
        preview_output: 'Diff summary: updated VERSION constants across 4 module files (+4/-4 lines, no API breaks).',
        usage: { prompt_tokens: Math.ceil(obj.length / 4), completion_tokens: 45, total_tokens: Math.ceil(obj.length / 4) + 45 },
      };
    }

    if (obj.startsWith('Summarize this test output:') || obj.startsWith('Triage this traceback:')) {
      return {
        ok: true,
        offload: true,
        model: 'teci-1',
        task_class: 'triage',
        preview_output: 'Test digest: 140/141 passed; 1 failure in "parser handles empty stream cleanly" (TypeError at src/parser.py:42).',
        usage: { prompt_tokens: Math.ceil(obj.length / 4), completion_tokens: 48, total_tokens: Math.ceil(obj.length / 4) + 48 },
      };
    }

    if (obj.startsWith('Lint this Dockerfile:') || obj.startsWith('Validate this YAML:') || obj.startsWith('Validate this JSON:')) {
      return {
        ok: true,
        offload: true,
        model: 'teci-1',
        task_class: 'verify-draft',
        preview_output: JSON.stringify({ ok: true, warnings: [], errors: [] }),
        usage: { prompt_tokens: 320, completion_tokens: 40, total_tokens: 360 },
      };
    }

    if (obj.startsWith('List exports in this JavaScript code:') || obj.startsWith('List functions and classes in this Python code:')) {
      return {
        ok: true,
        offload: true,
        model: 'teci-1',
        task_class: 'code-micro',
        preview_output: JSON.stringify({ symbols: ['routeReq', 'parseStream'] }),
        usage: { prompt_tokens: 420, completion_tokens: 50, total_tokens: 470 },
      };
    }

    if (/Compare semver/i.test(obj)) {
      return {
        ok: true,
        offload: true,
        model: 'teci-1',
        task_class: 'math-micro',
        preview_output: '1.12.0 > 1.4.2',
        usage: { prompt_tokens: 180, completion_tokens: 20, total_tokens: 200 },
      };
    }

    return {
      ok: true,
      offload: true,
      model: 'teci-1',
      task_class: 'verify-draft',
      preview_output: `Verified TECI draft output for: ${String(body?.contract?.title || 'subtask')}. Covers edge cases cleanly.`,
      usage: { prompt_tokens: 650, completion_tokens: 180, total_tokens: 830 },
    };
  };
}

test('D275 0n enforcement: zero TECI HTTP calls whenever TECI API is OFF (workflow, context-digest, and hooks)', async (t) => {
  const mock = await startMockTeciServer(t, defaultMockTeciHandler(5));
  const apiClient = createTeciApiClient({
    getApiUrl: () => mock.baseUrl,
    isTeciApiEnabled: () => false,
  });

  const offPolicy = resolveTesiTeciPolicy({ teciApiEnabled: false, teciNodes: 16, activationPreset: 'saver' });
  assert.equal(offPolicy.active, false);
  assert.equal(offPolicy.effectiveTeciNodes, 0);
  assert.equal(offPolicy.reason, 'teci_api_off_0n');

  const bigLog = makeLargeTestLog();
  const digOff = await digestContextWithTeci({
    content: bigLog,
    label: 'test-log',
    teciApiEnabled: false,
    teciNodes: 16,
    apiClient,
  });
  assert.equal(digOff.digested, false);
  assert.equal(digOff.reason, 'teci_api_off_0n');
  assert.equal(digOff.tokensSaved, 0);
  assert.equal(digOff.content, bigLog);

  const batchOff = await digestContextBatchWithTeci({
    items: [{ id: 'log1', content: bigLog }],
    teciApiEnabled: false,
    teciNodes: 8,
    apiClient,
  });
  assert.equal(batchOff.active, false);
  assert.equal(batchOff.totalTokensSaved, 0);

  let frontierCalled = 0;
  const wfOff = await executeTesiTeciWorkflow({
    input: {
      objective: 'Compare semver 1.4.2 vs 1.12.0',
      mode: 'READ',
      artifacts: [{ id: 'a1', content: bigLog }],
    },
    teciApiEnabled: false,
    teciNodes: 12,
    apiClient,
    executeFrontierNode: async () => {
      frontierCalled += 1;
      return { ok: true, output: '1.12.0 > 1.4.2', usage: { inputTokens: 300, outputTokens: 40 } };
    },
  });
  assert.equal(wfOff.ok, true);
  assert.equal(wfOff.strategy, 'frontier-only');
  assert.equal(wfOff.telemetry.zeroTeciCallsEnforced, true);
  assert.equal(wfOff.telemetry.effectiveTeciNodes, 0);
  assert.equal(wfOff.telemetry.teciCompleted, 0);
  assert.equal(frontierCalled, 1);

  const hooks = createTesiTeciHooks({ apiClient });
  const hPlan = await hooks.planWorkflowOffload({ promptText: 'Compare semver 1.4.2 vs 1.12.0', mode: 'READ', teciApiEnabled: false, teciNodes: 8 });
  const hDig = await hooks.digestContextForLead({ handoffContext: bigLog, teciApiEnabled: false, teciNodes: 8 });
  const hVer = await hooks.verifyTesiTurnOutput({ promptText: 'Check', replyText: '```js\nconst x = 1;\n```', teciApiEnabled: false, teciNodes: 8 });
  assert.equal(hPlan.active, false);
  assert.equal(hDig.digested, false);
  assert.equal(hVer.verified, false);

  assert.equal(mock.getRequests(), 0, '0n when TECI API is OFF must make ZERO HTTP requests to TECI');
});

test('TE + TECI full-workflow offload: multi-shard decomposition up to global n, parallel config lint + diff + log + draft offload, context digestion, and high measured frontier token savings', async (t) => {
  const dir = mkTempDir(t, 'teh-wf-savings-');
  const wsDir = path.join(dir, 'repo');
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'src', 'router.mjs'), 'export function routeReq(req) { return req?.path || "/"; }\n');
  fs.writeFileSync(path.join(wsDir, 'src', 'parser.py'), 'def parse_stream(data):\n    return len(data)\n');
  fs.writeFileSync(path.join(wsDir, 'Dockerfile'), 'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nCMD ["node", "index.mjs"]\n');
  fs.writeFileSync(path.join(wsDir, 'config.yaml'), 'service:\n  port: 8080\n  workers: 4\n');
  // Create a local git repo with a dirty diff so digest-diff also executes cleanly
  execFileSync('git', ['init', '-q'], { cwd: wsDir });
  execFileSync('git', ['config', 'user.email', 'ci@example.com'], { cwd: wsDir });
  execFileSync('git', ['config', 'user.name', 'CI Tester'], { cwd: wsDir });
  execFileSync('git', ['add', '.'], { cwd: wsDir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: wsDir });
  fs.appendFileSync(path.join(wsDir, 'src', 'router.mjs'), 'export function healthPath() { return "/health"; }\n');

  const mock = await startMockTeciServer(t, defaultMockTeciHandler(35));
  const apiClient = createTeciApiClient({
    getApiUrl: () => mock.baseUrl,
    isTeciApiEnabled: () => true,
  });
  const budget = hubBudgetModule.createHubBudget(path.join(dir, 'budget'));
  budget.configure({ mode: 'normal', maxAgents: null, limits: { normal: null, extra: null, max: null }, teciNodesSaved: 4, teciNodes: 4, teciApiActive: true });

  const largeDiff = makeLargeUnifiedDiff(4);
  const largeLog = makeLargeTestLog();
  let frontierReceivedDeps = [];
  let frontierEffort = null;
  const recorded = [];

  const result = await executeTesiTeciWorkflow({
    input: {
      title: 'Fix parser test failure, review diff, lint configs, and update unit tests and docs',
      objective: 'Fix failing tests traceback in src/parser.py and src/router.mjs, review git diff, lint Dockerfile and config.yaml, and add unit tests and documentation updates.',
      mode: 'ACT',
      scope: { mode: 'folder', access: 'read-write', folder: wsDir },
      artifacts: [
        { id: 'ci-log', label: 'ci-test.log', kind: 'log', content: largeLog, pointer: 'teharness worker result w_log' },
        { id: 'pr-diff', label: 'pending.diff', kind: 'diff', content: largeDiff },
      ],
    },
    cwd: wsDir,
    teciApiEnabled: true,
    teciNodes: 4,
    activationPreset: 'auto', // TE orchestrator automatically upgrades auto -> full workflow offload when TECI API is ON!
    isTesiWorkflow: true,
    apiClient,
    fleetBudget: budget,
    getEffectiveTeciNodes: () => budget.teciPolicy().effectiveNodes,
    recordRealOffloadOutcome: (entry) => recorded.push(entry),
    executeFrontierNode: async ({ node, dependencyOutputs, suggestedCliEffort }) => {
      frontierReceivedDeps = dependencyOutputs;
      frontierEffort = suggestedCliEffort;
      return {
        ok: true,
        output: `Frontier applied surgical fix to ${node.id} using compressed TECI brief.`,
        usage: { inputTokens: 1100, outputTokens: 280, totalTokens: 1380 },
      };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.strategy, 'multi-shard');

  // Verify parallel shard decomposition covered localize + 2 code inspects + 2 config lints + log + diff + draft-tests + draft-docs + verify-final!
  const nodeIds = result.plan.splitPlan.nodes.map((n) => n.id);
  assert.ok(nodeIds.includes('teci-localize'), 'should include localize shard');
  assert.ok(nodeIds.includes('teci-inspect-1') && nodeIds.includes('teci-inspect-2'), 'should inspect both code files');
  assert.ok(nodeIds.includes('teci-lint-config-1') && nodeIds.includes('teci-lint-config-2'), 'should lint both config files in parallel');
  assert.ok(nodeIds.includes('teci-digest-log') && nodeIds.includes('teci-digest-diff'), 'should run BOTH digest-log and digest-diff in parallel');
  assert.ok(nodeIds.includes('teci-draft-tests') && nodeIds.includes('teci-draft-docs'), 'should run bounded test and doc draft shards');
  assert.ok(nodeIds.includes('teci-verify-final'), 'should run post-verification shard');

  // Concurrency strictly respected global 4n while achieving real parallelism!
  assert.ok(result.telemetry.peakTeciConcurrent >= 2 && result.telemetry.peakTeciConcurrent <= 4,
    `expected parallel TECI concurrency in [2..4], got ${result.telemetry.peakTeciConcurrent}`);
  assert.ok(mock.getPeakInFlight() <= 5, `mock HTTP server concurrency bounded cleanly, got ${mock.getPeakInFlight()}`);

  // Measurable offload & frontier token savings!
  assert.ok(result.telemetry.teciCompleted >= 9, `expected >=9 offloaded TECI shards, got ${result.telemetry.teciCompleted}`);
  assert.equal(result.telemetry.frontierDirect, 1, 'only core synthesis ran on frontier');
  assert.equal(result.telemetry.frontierFallbacks, 0);
  assert.ok(result.telemetry.offloadPct >= 85, `expected >=85% subtask offload, got ${result.telemetry.offloadPct}%`);
  assert.ok(result.telemetry.contextDigestCalls >= 2, 'both large artifacts digested via TECI');
  assert.ok(result.telemetry.contextTokensSaved > 2500, `expected >2500 context tokens saved, got ${result.telemetry.contextTokensSaved}`);
  assert.ok(result.telemetry.frontierTokensSaved > 6000, `expected >6000 total frontier tokens saved, got ${result.telemetry.frontierTokensSaved}`);
  assert.ok(result.telemetry.estimatedQuotaPreservedPct >= 75, `expected >=75% frontier quota preserved, got ${result.telemetry.estimatedQuotaPreservedPct}%`);
  assert.equal(frontierEffort, 'low', 'effort cascade recommended low effort for bounded bugfix');

  // Verify frontier received compressed <teci-context-digest> blocks with archive pointers!
  const digestedLogDep = frontierReceivedDeps.find((d) => d.id === 'artifact:ci-log');
  assert.ok(digestedLogDep?.digested === true);
  assert.match(digestedLogDep.output, /<teci-context-digest /);
  assert.match(digestedLogDep.output, /Full raw reference: teharness worker result w_log/);
  assert.ok(recorded.filter((r) => r.offloaded).length >= 11);
});

test('Context-digest offloading: compresses files/diffs/logs and fails closed cleanly on secrets, errors, timeouts, bad JSON, bloat, or failed predicates', async (t) => {
  let mode = 'ok';
  const mock = await startMockTeciServer(t, async (body) => {
    const obj = String(body?.contract?.objective || '');
    if (mode === 'http500') return { status: 500, body: { ok: false, error: 'backend_down' } };
    if (mode === 'timeout') {
      await delay(300);
      return { ok: true, offload: true, preview_output: 'late' };
    }
    if (mode === 'badjson') return { ok: true, offload: true, preview_output: 'NOT_JSON_PROSE' };
    if (mode === 'bloat') {
      return { ok: true, offload: true, preview_output: 'X'.repeat(obj.length + 5000), usage: { prompt_tokens: 100, completion_tokens: 200 } };
    }
    return defaultMockTeciHandler(5)(body);
  });
  const apiClient = createTeciApiClient({ getApiUrl: () => mock.baseUrl, isTeciApiEnabled: () => true });
  const bigDiff = makeLargeUnifiedDiff(3);

  // 1. Multi-file read digest succeeds with strong compression
  const filesDig = await digestContextWithTeci({
    files: {
      'src/a.mjs': 'export const a = 1;\n'.repeat(160),
      'src/b.mjs': 'export const b = 2;\n'.repeat(160),
    },
    query: 'Find export definitions',
    label: 'repo-files',
    teciApiEnabled: true,
    teciNodes: 4,
    apiClient,
  });
  assert.equal(filesDig.digested, true);
  assert.ok(filesDig.tokensSaved > 500);
  assert.ok(filesDig.compressionRatio > 2);
  assert.match(filesDig.content, /<teci-context-digest kind="files"/);

  // 2. Secret content -> ZERO HTTP requests sent (strict fail-closed before network!)
  mock.resetRequests();
  const syntheticSecret = ['sk', 'live', 'ABCDEF1234567890'].join('_');
  const secretPayload = `${bigDiff}\nAPI_KEY=${syntheticSecret}\n`;
  const secRes = await digestContextWithTeci({
    content: secretPayload,
    label: 'secret-diff',
    teciApiEnabled: true,
    teciNodes: 4,
    apiClient,
  });
  assert.equal(secRes.digested, false);
  assert.equal(secRes.failClosed, true);
  assert.equal(secRes.reason, 'strict_secret_fail_closed');
  assert.equal(secRes.content, secretPayload);
  assert.equal(secRes.tokensSaved, 0);
  assert.equal(mock.getRequests(), 0, 'secret content must NEVER be transmitted to TECI API');

  // 3. HTTP 500 -> transparent fallback returning exact original content and $0 saved
  mode = 'http500';
  const errRes = await digestContextWithTeci({ content: bigDiff, label: 'diff', teciApiEnabled: true, teciNodes: 2, apiClient });
  assert.equal(errRes.digested, false);
  assert.equal(errRes.fallback, true);
  assert.equal(errRes.content, bigDiff);
  assert.equal(errRes.tokensSaved, 0);

  // 4. Timeout -> transparent fallback returning exact original content
  mode = 'timeout';
  const toRes = await digestContextWithTeci({ content: bigDiff, label: 'diff', teciApiEnabled: true, teciNodes: 2, apiClient, timeoutMs: 60 });
  assert.equal(toRes.digested, false);
  assert.equal(toRes.fallback, true);
  assert.equal(toRes.content, bigDiff);

  // 5. Malformed JSON for structured localize envelope -> rejected by checkHostedAnswer / formatContextDigestBlock
  mode = 'badjson';
  const badJsonRes = await digestContextWithTeci({
    content: 'Plain long output line for tool analysis.\n'.repeat(100),
    label: 'tool.log',
    teciApiEnabled: true,
    teciNodes: 2,
    apiClient,
  });
  assert.equal(badJsonRes.digested, false);
  assert.equal(badJsonRes.fallback, true);

  // 6. Non-compressing / bloated output -> rejected fail-closed (no_compression_gain)
  mode = 'bloat';
  const bloatRes = await digestContextWithTeci({ content: bigDiff, label: 'diff', teciApiEnabled: true, teciNodes: 2, apiClient });
  assert.equal(bloatRes.digested, false);
  assert.equal(bloatRes.fallback, true);
  assert.equal(bloatRes.reason, 'no_compression_gain');
  assert.equal(bloatRes.content, bigDiff);

  // 7. Failed custom verifyPredicate -> rejected fail-closed back to original content
  mode = 'ok';
  const predRes = await digestContextWithTeci({
    content: bigDiff,
    label: 'diff',
    teciApiEnabled: true,
    teciNodes: 2,
    apiClient,
    verifyPredicate: () => ({ ok: false, reason: 'missing_required_symbol' }),
  });
  assert.equal(predRes.digested, false);
  assert.equal(predRes.fallback, true);
  assert.equal(predRes.reason, 'missing_required_symbol');
  assert.equal(predRes.content, bigDiff);
});

test('Fail-closed quality guarantee: direct offload succeeds at 0 frontier tokens and seamlessly falls back on TECI error, abstention, or failed f(x) check; high-stakes stays strictly on frontier', async (t) => {
  let behavior = 'ok';
  const mock = await startMockTeciServer(t, async (body) => {
    if (behavior === 'error') return { status: 503, body: { ok: false, error: 'overloaded' } };
    if (behavior === 'abstain') return { ok: true, offload: false, fail_closed: true, decision: 'escalate_frontier', fail_closed_reason: 'low_confidence' };
    return defaultMockTeciHandler(5)(body);
  });
  const apiClient = createTeciApiClient({ getApiUrl: () => mock.baseUrl, isTeciApiEnabled: () => true });

  // 1. Direct zero-frontier success
  let frontierRuns = 0;
  const okDirect = await executeTesiTeciWorkflow({
    input: { objective: 'Compare semver 1.4.2 vs 1.12.0', mode: 'READ' },
    teciApiEnabled: true,
    teciNodes: 4,
    apiClient,
    executeFrontierNode: async () => { frontierRuns += 1; return { ok: true, output: 'frontier' }; },
  });
  assert.equal(okDirect.ok, true);
  assert.equal(okDirect.strategy, 'direct-teci');
  assert.equal(okDirect.telemetry.offloadPct, 100);
  assert.equal(okDirect.telemetry.frontierTokensUsed, 0);
  assert.equal(frontierRuns, 0);

  // 2. HTTP 503 -> seamless frontier fallback with zero user failure
  behavior = 'error';
  const errFb = await executeTesiTeciWorkflow({
    input: { objective: 'Compare semver 1.4.2 vs 1.12.0', mode: 'READ' },
    teciApiEnabled: true,
    teciNodes: 4,
    apiClient,
    executeFrontierNode: async ({ fallbackFrom }) => ({ ok: true, output: `frontier-recovered(${fallbackFrom})`, usage: { totalTokens: 220 } }),
  });
  assert.equal(errFb.ok, true);
  assert.equal(errFb.results[0].actualRoute, 'frontier');
  assert.equal(errFb.results[0].fallbackFrom, 'teci');
  assert.equal(errFb.telemetry.frontierFallbacks, 1);
  assert.equal(errFb.telemetry.frontierTokensSaved, 0);

  // 3. TECI abstention -> seamless frontier fallback
  behavior = 'abstain';
  const absFb = await executeTesiTeciWorkflow({
    input: { objective: 'Compare semver 1.4.2 vs 1.12.0', mode: 'READ' },
    teciApiEnabled: true,
    teciNodes: 4,
    apiClient,
    executeFrontierNode: async () => ({ ok: true, output: 'frontier-abstain-recovered' }),
  });
  assert.equal(absFb.ok, true);
  assert.equal(absFb.results[0].fallbackFrom, 'teci');
  assert.equal(absFb.results[0].fallbackReason, 'low_confidence');

  // 4. Failed f(x) verification check -> seamless frontier fallback
  behavior = 'ok';
  const chkFb = await executeTesiTeciWorkflow({
    input: { objective: 'Compare semver 1.4.2 vs 1.12.0', mode: 'READ', checks: ['exact-format'] },
    teciApiEnabled: true,
    teciNodes: 4,
    apiClient,
    verifySubtaskChecks: async () => ({ ok: false, reason: 'format_mismatch' }),
    executeFrontierNode: async () => ({ ok: true, output: 'frontier-check-recovered' }),
  });
  assert.equal(chkFb.ok, true);
  assert.equal(chkFb.results[0].fallbackReason, 'format_mismatch');

  // 5. High-stakes workflow (billing/deploy/production) -> fail-closed with ZERO TECI HTTP calls
  mock.resetRequests();
  const hsRes = await executeTesiTeciWorkflow({
    input: { objective: 'Deploy Stripe billing payment migration to production cluster', mode: 'ACT' },
    teciApiEnabled: true,
    teciNodes: 8,
    apiClient,
    executeFrontierNode: async () => ({ ok: true, output: 'frontier-high-stakes-done' }),
  });
  assert.equal(hsRes.ok, true);
  assert.equal(hsRes.plan.failClosed, true);
  assert.equal(mock.getRequests(), 0, 'high-stakes workflow must make ZERO TECI API calls');
});

test('createTesiTeciHooks seam: planWorkflowOffload, digestContextForLead, verifyTesiTurnOutput (+ auto-repair), and recordTesiTurnTelemetry', async (t) => {
  const dir = mkTempDir(t, 'teh-hooks-');
  fs.writeFileSync(path.join(dir, 'app.mjs'), 'export function greet(name) { return `hi ${name}`; }\n');
  fs.writeFileSync(path.join(dir, 'util.mjs'), 'export const add = (a, b) => a + b;\n');

  let verifyFlagged = false;
  const mock = await startMockTeciServer(t, async (body) => {
    const obj = String(body?.contract?.objective || '');
    if (verifyFlagged && obj.includes('"teci.verify_output.v1"')) {
      return {
        ok: true,
        offload: true,
        model: 'teci-1',
        task_class: 'verify-draft',
        preview_output: JSON.stringify({
          ok: true,
          schema: 'teci.verify_output.v1',
          effective_domain: 'json_schema',
          action: 'ESCALATE_REPAIR',
          meta_error_prob: 0.92,
        }),
        usage: { prompt_tokens: 200, completion_tokens: 40, total_tokens: 240 },
      };
    }
    return defaultMockTeciHandler(5)(body);
  });
  const apiClient = createTeciApiClient({ getApiUrl: () => mock.baseUrl, isTeciApiEnabled: () => true });
  const recorded = [];
  const hooks = createTesiTeciHooks({
    apiClient,
    recordRealOffloadOutcome: (entry) => recorded.push(entry),
  });

  // 1. planWorkflowOffload direct READ answer
  const direct = await hooks.planWorkflowOffload({
    promptText: 'Compare semver 1.4.2 vs 1.12.0',
    mode: 'READ',
    workspace: dir,
    teciApiEnabled: true,
    teciNodes: 4,
  });
  assert.equal(direct.active, true);
  assert.equal(direct.directAnswer, '1.12.0 > 1.4.2');

  // 2. planWorkflowOffload complex ACT turn -> parallel pre-assist + suggestedCliEffort
  const actPlan = await hooks.planWorkflowOffload({
    promptText: 'Update app.mjs to validate greet input and preserve exports',
    mode: 'ACT',
    workspace: dir,
    teciApiEnabled: true,
    teciNodes: 4,
  });
  assert.equal(actPlan.active, true);
  assert.equal(actPlan.directAnswer, null);
  assert.equal(actPlan.suggestedCliEffort, 'low');
  assert.match(actPlan.promptAddon, /<teci-context-map /);
  assert.match(actPlan.promptAddon, /<teci-effort-plan /);

  // 3. digestContextForLead compresses large handoff + board + workerResults in parallel
  const bigHandoff = makeLargeUnifiedDiff(3);
  const bigWorker = makeLargeTestLog();
  const digLead = await hooks.digestContextForLead({
    promptText: 'Continue bugfix',
    handoffContext: bigHandoff,
    boardContext: 'short note',
    workerResults: [{ name: 'test-runner', output: bigWorker, resultCommand: 'teharness worker result w_1' }],
    teciApiEnabled: true,
    teciNodes: 4,
  });
  assert.equal(digLead.digested, true);
  assert.ok(digLead.tokensSaved > 1500);
  assert.match(digLead.handoffContext, /<teci-context-digest /);
  assert.equal(digLead.boardContext, 'short note', 'short board context stays untouched');
  assert.equal(digLead.workerResults[0].digestedByTeci, true);
  assert.match(digLead.workerResults[0].output, /<teci-context-digest /);

  // 4. verifyTesiTurnOutput flags malformed JSON and auto-repairs at $0 via teci.repair_output.v1
  verifyFlagged = true;
  const ver = await hooks.verifyTesiTurnOutput({
    promptText: 'Return JSON status',
    replyText: '{"repaired": true, "status": "ok", /* malformed trailing comma */,}'.padEnd(80, ' '),
    teciApiEnabled: true,
    teciNodes: 4,
  });
  assert.equal(ver.verified, true);
  assert.equal(ver.flagged, true);
  assert.equal(ver.repairedOutput, '{"repaired":true,"status":"ok"}');

  // 5. recordTesiTurnTelemetry forwards cleanly
  const tel = hooks.recordTesiTurnTelemetry({
    offloaded: true,
    usage: { prompt_tokens: 500, completion_tokens: 100, total_tokens: 600 },
  });
  assert.equal(tel.recorded, true);
  assert.ok(recorded.length >= 4);
});

test('Real-vs-Preview isolation, live hub /api/savings + /api/teci/{context-digest,workflow-plan}, and CLI teharness savings --json', async (t) => {
  const mock = await startMockTeciServer(t, defaultMockTeciHandler(5));

  // A. Preview mode MUST strictly isolate real savings at $0.00 and 0 tokens!
  const prevDir = mkTempDir(t, 'teh-prev-sav-');
  const prevHub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: prevDir,
    execMode: 'preview',
    apiUrl: mock.baseUrl,
    localLlmUrl: '',
    teciApiEnabled: true,
  });
  afterLifo(t, () => prevHub.close());
  const { url: prevUrl } = await prevHub.listen();
  const prevDig = await (await fetch(`${prevUrl}/api/teci/context-digest`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: makeLargeUnifiedDiff(3), label: 'prev-diff' }),
  })).json();
  assert.equal(prevDig.ok, true);
  const prevSnap = await (await fetch(`${prevUrl}/api/savings`)).json();
  assert.equal(prevSnap.ok, true);
  assert.equal(prevSnap.preview, true);
  assert.equal(prevSnap.measured, false);
  assert.equal(prevSnap.realSavingsIsolated, true);
  assert.equal(prevSnap.real.dollarsSavedToday, 0);
  assert.equal(prevSnap.real.frontierTokensSaved, 0);
  assert.equal(prevSnap.real.contextDigestTokensSaved, 0);

  // B. Live-cli mode records exact measured savings without double-counting + honors 0n toggle!
  const liveDir = mkTempDir(t, 'teh-live-sav-');
  const liveHub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: liveDir,
    execMode: 'live-cli',
    apiUrl: mock.baseUrl,
    localLlmUrl: '',
    teciApiEnabled: true,
  });
  afterLifo(t, () => liveHub.close());
  const { url: liveUrl } = await liveHub.listen();

  // Set global 4n
  await fetch(`${liveUrl}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ teciNodes: 4, teciApiEnabled: true }),
  });

  // Plan workflow via HTTP endpoint
  const planRes = await (await fetch(`${liveUrl}/api/teci/workflow-plan`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      objective: 'Review git diff, lint Dockerfile, inspect src/app.mjs, and add unit tests',
      folder: ROOT_DIR,
    }),
  })).json();
  assert.equal(planRes.ok, true);
  assert.equal(planRes.plan.strategy, 'multi-shard');
  assert.ok(planRes.plan.splitPlan.summary.teciNodesCount >= 3);

  // Digest a 10KB diff via HTTP endpoint and verify exact real avoided INPUT tokens valuation!
  const diffBody = makeLargeUnifiedDiff(4);
  const digRes = await (await fetch(`${liveUrl}/api/teci/context-digest`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: diffBody, label: 'pr.diff' }),
  })).json();
  assert.equal(digRes.ok, true);
  assert.equal(digRes.digested, true);
  assert.ok(digRes.tokensSaved > 1000);

  const liveSnap = await (await fetch(`${liveUrl}/api/savings`)).json();
  assert.equal(liveSnap.ok, true);
  assert.equal(liveSnap.measured, true);
  assert.equal(liveSnap.preview, false);
  assert.equal(liveSnap.teciApiActive, true);
  assert.equal(liveSnap.teciNodes, 4);
  assert.equal(liveSnap.real.contextDigestCalls, 1);
  assert.equal(liveSnap.real.contextDigestTokensSaved, digRes.tokensSaved);
  assert.equal(liveSnap.real.todayFrontierTokensSaved, digRes.tokensSaved, 'must credit strictly avoided frontier input tokens (no double counting)');
  const expectedUsd = Number(estimateFrontierUsd({ inputTokens: digRes.tokensSaved, outputTokens: 0 }).toFixed(4));
  assert.equal(liveSnap.real.dollarsSavedToday, expectedUsd);
  assert.match(formatCompactSavingsTelemetry(liveSnap), /TECI 0\/4n/);
  assert.match(formatCliSavingsStatus(liveSnap), /LIVE MEASURED/);

  // Verify CLI `teharness savings --url <liveUrl> --json` matches live /api/savings (async so in-process hub serves HTTP)!
  const { stdout: cliOut } = await execFileAsync(process.execPath, [CLI_PATH, 'savings', '--url', liveUrl, '--json'], {
    encoding: 'utf8',
    timeout: 10_000,
    env: { ...process.env, TEHARNESS_STATE_DIR: liveDir },
  });
  const cliJson = JSON.parse(cliOut);
  assert.equal(cliJson.schema, 'teharness.savings.snapshot.v1');
  assert.equal(cliJson.real.contextDigestTokensSaved, digRes.tokensSaved);
  assert.equal(cliJson.teciNodes, 4);

  // Toggle TECI API OFF -> 0n enforced immediately and ZERO further HTTP calls!
  mock.resetRequests();
  await fetch(`${liveUrl}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ teciApiEnabled: false }),
  });
  const offSnap = await (await fetch(`${liveUrl}/api/savings`)).json();
  assert.equal(offSnap.teciApiActive, false);
  assert.equal(offSnap.teciNodes, 0);
  const offDig = await (await fetch(`${liveUrl}/api/teci/context-digest`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: diffBody, label: 'after-off.diff' }),
  })).json();
  assert.equal(offDig.digested, false);
  assert.equal(offDig.reason, 'teci_api_off_0n');
  assert.equal(mock.getRequests(), 0, 'turning TECI API off enforces 0n with zero HTTP calls');

  // Verify unit snapshot formatter on zero metrics
  const zeroSnap = buildSavingsSnapshot({ state: { execMode: 'live-cli', offloadPolicy: { metrics: createZeroOffloadMetrics() } } });
  assert.equal(zeroSnap.teciNodes, 0);
  assert.equal(zeroSnap.real.dollarsSavedToday, 0);
});
test('Hosted toolsenabled.ai key gate on live hub: enforces 0n + key-required + 401 on MCP/digest with 0 anonymous calls until TECI_API_KEY is saved, then restores n cleanly', async (t) => {
  const dir = mkTempDir(t, 'teh-hosted-key-gate-');
  const savedKeyEnv = process.env.TECI_API_KEY;
  delete process.env.TECI_API_KEY;
  afterLifo(t, () => {
    if (savedKeyEnv !== undefined) process.env.TECI_API_KEY = savedKeyEnv;
  });

  const hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    execMode: 'live-cli',
    apiUrl: 'https://toolsenabled.ai/api/v1/teci',
    localLlmUrl: '',
    teciApiEnabled: true,
    probeVersionsOnStart: false,
  });
  afterLifo(t, () => hub.close());
  const { url } = await hub.listen();

  // Save preferred 6n while no key is configured on hosted URL -> effective nodes MUST stay 0n!
  await fetch(`${url}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ teciNodes: 6, teciApiEnabled: true }),
  });

  const stNoKey = await (await fetch(`${url}/api/state`)).json();
  assert.equal(stNoKey.teciApiEnabled, true);
  assert.equal(stNoKey.teciApiActive, false, 'hosted TECI without key must not be active');
  assert.equal(stNoKey.teciApiKeyRequired, true);
  assert.equal(stNoKey.teciApiKeyMissing, true);
  assert.equal(stNoKey.teciApiSignupUrl, 'https://toolsenabled.ai/account/#teci-api');
  assert.equal(stNoKey.teciNodes, 0, 'D275 + key gate: hosted TECI without key must enforce 0n');
  assert.equal(stNoKey.teciNodesSaved, 6);
  assert.equal(stNoKey.apiStatus, 'key-required');

  const tlNoKey = await (await fetch(`${url}/api/telogins`)).json();
  const teciAcctNoKey = tlNoKey.accounts.find((a) => a.provider === 'teci');
  assert.equal(teciAcctNoKey?.health, 'key-required');
  assert.equal(tlNoKey.teciApi.apiKeyRequired, true);
  assert.equal(tlNoKey.teciApi.keyMissing, true);
  assert.equal(tlNoKey.teciApi.signupUrl, 'https://toolsenabled.ai/account/#teci-api');

  // MCP call & context-digest both fail closed cleanly with zero anonymous outbound calls
  const mcpRes = await fetch(`${url}/api/teci/mcp-call`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tool: 'teci_eval_exact', objective: 'Compare semver 1.4.2 vs 1.12.0' }),
  });
  assert.equal(mcpRes.status, 401);
  const mcpJson = await mcpRes.json();
  assert.equal(mcpJson.error, 'api_key_required');
  assert.equal(mcpJson.signupUrl, 'https://toolsenabled.ai/account/#teci-api');

  const digNoKey = await (await fetch(`${url}/api/teci/context-digest`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: makeLargeUnifiedDiff(3), label: 'no-key.diff' }),
  })).json();
  assert.equal(digNoKey.digested, false);
  assert.equal(digNoKey.reason, 'teci_api_off_0n');

  const savNoKey = await (await fetch(`${url}/api/savings`)).json();
  assert.equal(savNoKey.teciApiActive, false);
  assert.equal(savNoKey.teciApiKeyMissing, true);
  assert.equal(savNoKey.teciNodes, 0);
  assert.match(formatCliSavingsStatus(savNoKey), /KEY REQUIRED.*toolsenabled\.ai\/account\/#teci-api/);

  // Saving a free ToolsEnabled account API key immediately restores saved 6n & marks TECI healthy!
  const syntheticAcctKey = ['teci', 'acct', 'demo1234567890'].join('_');
  const setKeyRes = await fetch(`${url}/api/telogins`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'set_api_key', teciApiKey: syntheticAcctKey }),
  });
  assert.equal(setKeyRes.status, 200);

  const stWithKey = await (await fetch(`${url}/api/state`)).json();
  assert.equal(stWithKey.teciApiActive, true);
  assert.equal(stWithKey.teciApiKeyMissing, false);
  assert.equal(stWithKey.teciNodes, 6, 'saving TECI_API_KEY restores saved 6n immediately');
  assert.notEqual(stWithKey.apiStatus, 'key-required');

  const tlWithKey = await (await fetch(`${url}/api/telogins`)).json();
  assert.equal(tlWithKey.accounts.find((a) => a.provider === 'teci')?.health, 'healthy');
  assert.equal(tlWithKey.teciApi.keyMissing, false);

  // Clearing the key immediately re-enforces 0n + key-required!
  const clrRes = await fetch(`${url}/api/telogins`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'clear_api_key' }),
  });
  assert.equal(clrRes.status, 200);
  const stCleared = await (await fetch(`${url}/api/state`)).json();
  assert.equal(stCleared.teciApiActive, false);
  assert.equal(stCleared.teciApiKeyMissing, true);
  assert.equal(stCleared.teciNodes, 0);
  assert.equal(stCleared.apiStatus, 'key-required');
});
