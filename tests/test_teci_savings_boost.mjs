import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { buildQuotaSaverSplitPlan, packageSubtaskForTeci } from '../server/lib/fleet-teci-router.mjs';
import { getFxOffloadProfile } from '../server/lib/fx-contract.mjs';
import { serveTeciMcp } from '../server/lib/teci-mcp.mjs';
import {
  buildPostTurnVerifyEnvelope,
  buildPreTurnDigestRequest,
  buildPreTurnInspectRequests,
  buildPreTurnLocalizationEnvelope,
  collectSafeWorkspaceFiles,
  formatPreInspectHint,
  readSafeLocalGitDiff,
  readSafeSingleCodeFile,
  stripHubVaultGuidancePrefix,
} from '../server/lib/teci-workspace-assist.mjs';

const execFileAsync = promisify(execFile);
const CLI_BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'teharness.mjs');
import { createHarnessServer } from '../server/teharness-server.mjs';

test('Saver localization budget scales cleanly to 320KB/96 files and exposes files map', () => {
  const prof = getFxOffloadProfile('saver');
  assert.ok(prof.maxWorkspaceBytes >= 300_000, `expected >= 300_000, got ${prof.maxWorkspaceBytes}`);
  assert.ok(prof.maxWorkspaceFiles >= 90, `expected >= 90, got ${prof.maxWorkspaceFiles}`);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teci-loc-320k-'));
  try {
    for (let i = 0; i < 40; i += 1) {
      const sub = path.join(dir, `pkg-${i}`);
      fs.mkdirSync(sub, { recursive: true });
      fs.writeFileSync(path.join(sub, `mod_${i}.mjs`), `export function compute${i}(x) { return x + ${i}; }\n`.repeat(140));
    }
    const pkg = buildPreTurnLocalizationEnvelope('Locate compute25 and optimize routing across modules', dir, { preset: 'saver' });
    assert.ok(pkg, 'expected localization package');
    assert.ok(pkg.totalBytes > 180_000, `expected > 180KB packaged in saver mode, got ${pkg.totalBytes}`);
    assert.ok(pkg.totalBytes <= 330_000, `expected <= 330KB cap, got ${pkg.totalBytes}`);
    assert.ok(pkg.files && typeof pkg.files === 'object' && Object.keys(pkg.files).length === pkg.scannedFiles);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readSafeLocalGitDiff discovers dirty child git sub-repos inside a non-git parent workspace', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'teci-parent-ws-'));
  const sub = path.join(parent, 'alpha-service');
  fs.mkdirSync(sub, { recursive: true });
  try {
    execFileSync('git', ['init', '-q'], { cwd: sub });
    execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: sub });
    execFileSync('git', ['config', 'user.name', 'Dev'], { cwd: sub });
    fs.writeFileSync(path.join(sub, 'router.mjs'), 'export const mode = "old";\n');
    execFileSync('git', ['add', 'router.mjs'], { cwd: sub });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: sub });
    fs.writeFileSync(path.join(sub, 'router.mjs'), 'export const mode = "saver";\nexport const nodes = 16;\n');

    const diff = readSafeLocalGitDiff(parent, { query: 'review alpha-service router changes', deadlineMs: 1500 });
    assert.ok(diff && diff.includes('export const mode = "saver";'), 'expected sub-repo dirty diff to be discovered');
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('buildPreTurnInspectRequests resolves basenames via knownFiles, inspects up to 3 files incl. K8s YAML/Terraform/Nginx, and blocks secrets', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teci-multi-insp-'));
  try {
    fs.mkdirSync(path.join(dir, 'services', 'api'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'services', 'api', 'handler.mjs'), 'export function ok() { return 1; }\n');
    fs.writeFileSync(path.join(dir, 'services', 'api', 'worker.py'), 'def run():\n    return 2\n');
    fs.writeFileSync(path.join(dir, 'services', 'api', 'deploy.yaml'), 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\n');
    fs.writeFileSync(path.join(dir, 'services', 'api', 'main.tf'), 'resource "null_resource" "ok" {}\n');
    fs.writeFileSync(path.join(dir, 'services', 'api', 'nginx.conf'), 'server {\n  listen 80;\n  location / { return 200; }\n}\n');

    const knownFiles = {
      'services/api/handler.mjs': 'export function ok() { return 1; }\n',
      'services/api/worker.py': 'def run():\n    return 2\n',
      'services/api/deploy.yaml': 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\n',
      'services/api/main.tf': 'resource "null_resource" "ok" {}\n',
      'services/api/nginx.conf': 'server {\n  listen 80;\n  location / { return 200; }\n}\n',
    };
    const jobs = buildPreTurnInspectRequests('Check handler.mjs, worker.py, and deploy.yaml before running tests', dir, { maxFiles: 3, knownFiles });
    assert.equal(jobs.length, 3);
    assert.deepEqual(jobs.map((j) => j.kind).sort(), ['js-ts-syntax', 'k8s-manifest-lint', 'python-ast-lint']);

    const infraJobs = buildPreTurnInspectRequests('Lint main.tf and nginx.conf before rollout', dir, { maxFiles: 3, knownFiles });
    assert.equal(infraJobs.length, 2);
    assert.deepEqual(infraJobs.map((j) => j.kind).sort(), ['nginx-lint', 'terraform-lint']);

    const secretBlocked = buildPreTurnInspectRequests('Check handler.mjs with password reset credentials', dir, { maxFiles: 3, knownFiles });
    assert.equal(secretBlocked.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildPostTurnVerifyEnvelope verifies substantive engineering replies in Saver mode while keeping strict secret fail-closed', () => {
  const proseReply = 'Updated `router.mjs` and verified all 14 unit tests pass in 162ms. The endpoint now handles read-only lint checks cleanly with zero fallback errors across 3 modules.';
  const autoEnv = buildPostTurnVerifyEnvelope('Fix router lint handling', proseReply, { preset: 'auto' });
  assert.equal(autoEnv, null, 'auto preset keeps structured artifact gate');
  const saverEnv = buildPostTurnVerifyEnvelope('Fix router lint handling', proseReply, { preset: 'saver' });
  assert.ok(saverEnv, 'saver preset verifies substantive engineering replies without triple backticks');
  const parsed = JSON.parse(saverEnv);
  assert.equal(parsed.schema, 'teci.verify_output.v1');

  const secretReply = 'Updated `router.mjs` using password rotation and OAuth credential secret vault tokens across 3 files cleanly.';
  assert.equal(buildPostTurnVerifyEnvelope('Update router', secretReply, { preset: 'saver' }), null);
});

test('stripHubVaultGuidancePrefix preserves assist builders while keeping real user auth/secret prompts fail-closed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teci-vault-prefix-'));
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'alpha.mjs'), 'export function alpha() { return 1; }\n');
    fs.writeFileSync(path.join(dir, 'src', 'beta.mjs'), 'export function beta() { return 2; }\n');

    const hubPrefix = 'If website sign-in blocks this request, end with [TEHarness sign-in: actual.hostname]. Use a private tevault-card for sensitive answers.\n\n';
    const prefixedPrompt = `${hubPrefix}Inspect src/alpha.mjs and check this diff:\n--- a/src/alpha.mjs\n+++ b/src/alpha.mjs\n@@ -1 +1,2 @@\n export function alpha() { return 1; }\n+export const ok = true;\n// extra padding to clear min inline digest threshold cleanly`;

    assert.ok(!stripHubVaultGuidancePrefix(prefixedPrompt).includes('tevault-card'));
    const loc = buildPreTurnLocalizationEnvelope(prefixedPrompt, dir, { preset: 'saver' });
    assert.ok(loc, 'localization should work when only hub guidance prefix is present');
    const dig = buildPreTurnDigestRequest(prefixedPrompt, dir, { preset: 'saver' });
    assert.ok(dig && dig.kind === 'inline-diff', 'digest should work when only hub guidance prefix is present');
    const insp = buildPreTurnInspectRequests(prefixedPrompt, dir, { maxFiles: 2, knownFiles: loc.files, preset: 'saver' });
    assert.equal(insp.length, 1);
    const ver = buildPostTurnVerifyEnvelope(
      prefixedPrompt,
      'Updated `src/alpha.mjs` and verified all 4 unit tests PASS in 31ms with zero regressions across both workspace modules and clean exports.',
      { preset: 'saver' },
    );
    assert.ok(ver, 'post-turn verify should work when only hub guidance prefix is present');

    // Real user secret/auth prompt AFTER the prefix MUST still fail-closed!
    const secretPrefixed = `${hubPrefix}Rotate OAuth password credentials in src/alpha.mjs`;
    assert.equal(buildPreTurnLocalizationEnvelope(secretPrefixed, dir, { preset: 'saver' }), null);
    assert.deepEqual(buildPreTurnInspectRequests(secretPrefixed, dir, { maxFiles: 2, knownFiles: loc.files, preset: 'saver' }), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Fleet=Off still injects single-agent TECI MCP guidance and runs pre-assist + post-verify', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teci-boost-e2e-'));
  const stateDir = path.join(dir, 'state');
  const wsDir = path.join(dir, 'repo');
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(stateDir, 'lead-history'), { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'src', 'alpha.mjs'), 'export function alpha(v) { return v + 1; }\n'.repeat(10));
  fs.writeFileSync(path.join(wsDir, 'src', 'beta.py'), 'def beta(v):\n    return v * 2\n');

  const seenCalls = [];
  const mockTeci = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.url?.endsWith('/health')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, status: 'ready', backend_mode: 'live_private_teci', live_backend_available: true }));
        return;
      }
      const payload = JSON.parse(body || '{}');
      const obj = String(payload?.contract?.objective || '');
      seenCalls.push({ title: payload?.contract?.title, objLen: obj.length });
      let preview = '{"ok":true}';
      if (obj.includes('teci.localize_context.v1')) {
        preview = JSON.stringify({
          ok: true,
          schema: 'teci.localize_context.v1',
          selected_files: ['src/alpha.mjs', 'src/beta.py'],
          compression_ratio: 6.2,
          original_tokens: 1800,
          compressed_tokens: 290,
          compressed_context: 'export function alpha(v) { return v + 1; }',
        });
      } else if (obj.includes('teci.route_effort.v1')) {
        preview = JSON.stringify({ ok: true, schema: 'teci.route_effort.v1', effort_tier: 'TIER_1_SINGLE', predicted_domain: 'code_single' });
      } else if (obj.includes('teci.verify_output.v1')) {
        preview = JSON.stringify({ ok: true, schema: 'teci.verify_output.v1', action: 'ACCEPT_LOCAL', effective_domain: 'code_single', meta_error_prob: 0.08 });
      } else {
        preview = JSON.stringify({ valid: true, symbols: ['alpha'] });
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        decision: 'offload_teci_api',
        offload: true,
        fallback: false,
        fail_closed: false,
        preview_output: preview,
        usage: { prompt_tokens: 900, completion_tokens: 150, total_tokens: 1050 },
      }));
    });
  });
  await new Promise((r) => mockTeci.listen(0, '127.0.0.1', r));
  const mockUrl = `http://127.0.0.1:${mockTeci.address().port}/api/v1/teci`;

  fs.writeFileSync(path.join(stateDir, 'harness-state.json'), JSON.stringify({
    version: '0.2.0',
    execMode: 'live-cli',
    fleetMode: 'off',
    teciNodes: 16,
    teciNodesSaved: 16,
    activationLayer: { preset: 'saver', riskContext: 'standard' },
    leads: [{ id: 'lead-prev', name: 'Prev', provider: 'claude', model: 'claude-sonnet-4', workspace: wsDir, computerId: 'local', status: 'ready', messages: [], workers: [] }],
    activeLeadId: 'lead-prev',
    offloadPolicy: { mode: 'auto' },
  }));

  const capturedPrompts = [];
  const spawnImpl = (_program, args) => {
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.exitCode = null;
    proc.kill = () => { if (proc.exitCode === null) { proc.exitCode = 0; proc.emit('exit', 0, null); } };
    let buf = '';
    proc.stdin.on('data', (c) => { buf += String(c); });
    setTimeout(() => {
      capturedPrompts.push([args.join(' '), buf].join('\n'));
      if (proc.exitCode === null) {
        proc.stdout.write(JSON.stringify({
          type: 'result',
          subtype: 'success',
          result: 'Updated `src/alpha.mjs` and `src/beta.py` cleanly. All 8 unit tests PASS in 42ms with zero lint issues and verified export signatures.',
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
    stateDir,
    execMode: 'live-cli',
    teciApiEnabled: true,
    apiUrl: mockUrl,
    localLlmUrl: 'http://127.0.0.1:9',
    probeVersionsOnStart: false,
    skipAutoStartFleet: true,
    attachConnectors: true,
    readResources: () => ({ load1: 0.2, cpus: 8, loadPerCore: 0.025, cpuBusyPct: 5 }),
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', location: `/fixture/${bin}` }),
    spawnImpl,
  });
  t.after(async () => {
    await hub.close();
    mockTeci.closeAllConnections?.();
    await new Promise((r) => mockTeci.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { url } = await hub.listen();

  const r = await fetch(`${url}/api/leads/lead-prev/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Refactor alpha.mjs and beta.py cleanly', mode: 'ACT' }),
  });
  assert.ok([200, 202].includes(r.status));

  let lastSt = null;
  for (let i = 0; i < 80; i += 1) {
    const st = await (await fetch(`${url}/api/state`)).json();
    const ld = st.leads.find((l) => l.id === 'lead-prev');
    lastSt = { status: ld?.status, msgs: ld?.messages?.length };
    if (ld.status === 'ready' && ld.messages.some((m) => m.answerSource === 'provider')) break;
    await new Promise((res) => setTimeout(res, 50));
  }
  await new Promise((res) => setTimeout(res, 250));

  const joined = capturedPrompts.join('\n');
  assert.ok(capturedPrompts.length > 0, `expected spawnImpl called, lastSt=${JSON.stringify(lastSt)} calls=${JSON.stringify(seenCalls)}`);
  assert.match(joined, /Fleet is Off:/);
  assert.match(joined, /TECI Quota-Saver MCP Tools/);
  assert.match(joined, /<teci-context-map/);
  assert.match(joined, /<teci-pre-inspect file=\\?"src\/alpha\.mjs\\?"/);
  assert.match(joined, /<teci-pre-inspect file=\\?"src\/beta\.py\\?"/);
  assert.match(joined, /<teci-effort-plan/);
  assert.ok(seenCalls.some((c) => /Post-Turn C99\/V3\.4 Verification/i.test(String(c.title || ''))), 'expected Saver post-turn verify to fire on prose engineering reply');
});

test('Hosted toolsenabled.ai without TECI_API_KEY mounts ZERO teci MCP, injects ZERO MCP guidance, and fires ZERO pre/post calls (0n)', async (t) => {
  const savedKeyEnv = process.env.TECI_API_KEY;
  delete process.env.TECI_API_KEY;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teci-hosted-keyless-gate-'));
  const stateDir = path.join(dir, 'state');
  const wsDir = path.join(dir, 'repo');
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'src', 'alpha.mjs'), 'export function alpha(v) { return v + 1; }\n'.repeat(10));
  fs.writeFileSync(path.join(wsDir, 'src', 'beta.py'), 'def beta(v):\n    return v * 2\n');

  fs.writeFileSync(path.join(stateDir, 'harness-state.json'), JSON.stringify({
    version: '0.2.0',
    execMode: 'live-cli',
    fleetMode: 'off',
    teciNodes: 16,
    teciNodesSaved: 16,
    activationLayer: { preset: 'saver', riskContext: 'standard' },
    leads: [{ id: 'lead-keyless', name: 'Keyless', provider: 'claude', model: 'claude-sonnet-4', workspace: wsDir, computerId: 'local', status: 'ready', messages: [], workers: [] }],
    activeLeadId: 'lead-keyless',
    offloadPolicy: { mode: 'auto' },
  }));

  const capturedPrompts = [];
  const capturedMcpConfigs = [];
  const spawnImpl = (_program, args, opts) => {
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.exitCode = null;
    proc.kill = () => { if (proc.exitCode === null) { proc.exitCode = 0; proc.emit('exit', 0, null); } };
    if (opts?.env?.TEHARNESS_MCP_CONFIG && fs.existsSync(opts.env.TEHARNESS_MCP_CONFIG)) {
      capturedMcpConfigs.push(JSON.parse(fs.readFileSync(opts.env.TEHARNESS_MCP_CONFIG, 'utf8')));
    }
    let buf = '';
    proc.stdin.on('data', (c) => { buf += String(c); });
    setTimeout(() => {
      capturedPrompts.push([args.join(' '), buf].join('\n'));
      if (proc.exitCode === null) {
        proc.stdout.write(JSON.stringify({
          type: 'result',
          subtype: 'success',
          result: 'Updated `src/alpha.mjs` and `src/beta.py` cleanly. All 8 unit tests PASS in 40ms with zero lint warnings.',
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
    stateDir,
    execMode: 'live-cli',
    teciApiEnabled: true,
    apiUrl: 'https://toolsenabled.ai/api/v1/teci',
    localLlmUrl: 'http://127.0.0.1:9',
    probeVersionsOnStart: false,
    skipAutoStartFleet: true,
    attachConnectors: true,
    readResources: () => ({ load1: 0.2, cpus: 8, loadPerCore: 0.025, cpuBusyPct: 5 }),
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', location: `/fixture/${bin}` }),
    spawnImpl,
  });
  t.after(async () => {
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
    if (savedKeyEnv !== undefined) process.env.TECI_API_KEY = savedKeyEnv;
  });
  const { url } = await hub.listen();

  const preState = await (await fetch(`${url}/api/state`)).json();
  assert.equal(preState.teciNodes, 0, 'hosted keyless session must report 0n');
  assert.equal(preState.teciApiActive, false);

  const r = await fetch(`${url}/api/leads/lead-keyless/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Refactor alpha.mjs and beta.py cleanly', mode: 'ACT' }),
  });
  assert.ok([200, 202].includes(r.status));

  for (let i = 0; i < 80; i += 1) {
    const st = await (await fetch(`${url}/api/state`)).json();
    const ld = st.leads.find((l) => l.id === 'lead-keyless');
    if (ld.status === 'ready' && ld.messages.some((m) => m.answerSource === 'provider')) break;
    await new Promise((res) => setTimeout(res, 50));
  }
  await new Promise((res) => setTimeout(res, 200));

  const joined = capturedPrompts.join('\n');
  assert.ok(capturedPrompts.length > 0);
  assert.doesNotMatch(joined, /TECI Quota-Saver MCP Tools/, 'hosted keyless session must NOT inject TECI MCP guidance');
  assert.doesNotMatch(joined, /<teci-context-map|<teci-pre-inspect|<teci-effort-plan/, 'hosted keyless session must NOT run pre-assist');
  for (const cfg of capturedMcpConfigs) {
    assert.equal(cfg?.mcpServers?.teci, undefined, 'hosted keyless session must NOT mount servers.teci in MCP catalog');
  }
  const postState = await (await fetch(`${url}/api/state`)).json();
  assert.equal(postState.savings?.liveTeciHits || 0, 0, 'zero TECI calls when hosted key is missing');
});

test('D275 global 1n TECI node cap bounds pre-turn parallel assist concurrency to <= 1 in-flight request', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teci-d275-1n-cap-'));
  const stateDir = path.join(dir, 'state');
  const wsDir = path.join(dir, 'repo');
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'src', 'a.mjs'), 'export function a() { return 1; }\n'.repeat(5));
  fs.writeFileSync(path.join(wsDir, 'src', 'b.py'), 'def b():\n    return 2\n');
  fs.writeFileSync(path.join(wsDir, 'src', 'c.mjs'), 'export function c() { return 3; }\n');

  let inFlight = 0;
  let peakInFlight = 0;
  let totalPlacementCalls = 0;
  const mockTeci = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.url?.endsWith('/health')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, status: 'ready', backend_mode: 'live_private_teci', live_backend_available: true }));
        return;
      }
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      totalPlacementCalls += 1;
      const payload = JSON.parse(body || '{}');
      const obj = String(payload?.contract?.objective || '');
      let preview = '{"ok":true}';
      if (obj.includes('teci.localize_context.v1')) {
        preview = JSON.stringify({
          ok: true,
          schema: 'teci.localize_context.v1',
          selected_files: ['src/a.mjs', 'src/b.py'],
          compression_ratio: 5.0,
          original_tokens: 1200,
          compressed_tokens: 240,
          compressed_context: 'export function a() { return 1; }',
        });
      } else if (obj.includes('teci.route_effort.v1')) {
        preview = JSON.stringify({ ok: true, schema: 'teci.route_effort.v1', effort_tier: 'TIER_1_SINGLE', predicted_domain: 'code_single' });
      } else if (obj.includes('teci.verify_output.v1')) {
        preview = JSON.stringify({ ok: true, schema: 'teci.verify_output.v1', action: 'ACCEPT_LOCAL', effective_domain: 'code_single', meta_error_prob: 0.05 });
      }
      setTimeout(() => {
        inFlight -= 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          decision: 'offload_teci_api',
          offload: true,
          fallback: false,
          fail_closed: false,
          preview_output: preview,
          usage: { prompt_tokens: 400, completion_tokens: 80, total_tokens: 480 },
        }));
      }, 45);
    });
  });
  await new Promise((r) => mockTeci.listen(0, '127.0.0.1', r));
  const mockUrl = `http://127.0.0.1:${mockTeci.address().port}/api/v1/teci`;

  fs.writeFileSync(path.join(stateDir, 'harness-state.json'), JSON.stringify({
    version: '0.2.0',
    execMode: 'live-cli',
    fleetMode: 'off',
    teciNodes: 1,
    teciNodesSaved: 1,
    activationLayer: { preset: 'saver', riskContext: 'standard' },
    leads: [{ id: 'lead-1n', name: 'OneNode', provider: 'claude', model: 'claude-sonnet-4', workspace: wsDir, computerId: 'local', status: 'ready', messages: [], workers: [] }],
    activeLeadId: 'lead-1n',
    offloadPolicy: { mode: 'auto' },
  }));

  const spawnImpl = () => {
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.exitCode = null;
    proc.kill = () => { if (proc.exitCode === null) { proc.exitCode = 0; proc.emit('exit', 0, null); } };
    setTimeout(() => {
      if (proc.exitCode === null) {
        proc.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'Done.' }) + '\n');
        proc.exitCode = 0;
        proc.emit('exit', 0, null);
      }
    }, 20);
    return proc;
  };

  const hub = createHarnessServer({
    port: 0,
    host: '127.0.0.1',
    stateDir,
    execMode: 'live-cli',
    teciApiEnabled: true,
    apiUrl: mockUrl,
    localLlmUrl: 'http://127.0.0.1:9',
    probeVersionsOnStart: false,
    skipAutoStartFleet: true,
    attachConnectors: false,
    readResources: () => ({ load1: 0.2, cpus: 8, loadPerCore: 0.025, cpuBusyPct: 5 }),
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', location: `/fixture/${bin}` }),
    spawnImpl,
  });
  t.after(async () => {
    await hub.close();
    mockTeci.closeAllConnections?.();
    await new Promise((r) => mockTeci.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { url } = await hub.listen();

  const r = await fetch(`${url}/api/leads/lead-1n/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Refactor a.mjs, b.py, and c.mjs cleanly', mode: 'ACT' }),
  });
  assert.ok([200, 202].includes(r.status));

  for (let i = 0; i < 100; i += 1) {
    const st = await (await fetch(`${url}/api/state`)).json();
    const ld = st.leads.find((l) => l.id === 'lead-1n');
    if (ld.status === 'ready' && ld.messages.some((m) => m.answerSource === 'provider')) break;
    await new Promise((res) => setTimeout(res, 50));
  }

  assert.ok(totalPlacementCalls >= 3, `expected >= 3 sequential pre-assist calls at 1n, got ${totalPlacementCalls}`);
  assert.equal(peakInFlight, 1, `D275 1n cap violated: peakInFlight=${peakInFlight}`);
});

test('teci_lint_config MCP auto-infers k8s from manifest content and Fleet split fans out Terraform/Nginx/K8s lint shards', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teci-k8s-mcp-split-'));
  fs.mkdirSync(path.join(dir, 'k8s'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'infra'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'ops'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'k8s', 'service.yaml'), 'apiVersion: v1\nkind: Service\nmetadata:\n  name: api\n');
  fs.writeFileSync(path.join(dir, 'infra', 'main.tf'), 'resource "null_resource" "web" {}\n');
  fs.writeFileSync(path.join(dir, 'ops', 'nginx.conf'), 'server {\n  listen 8080;\n  location /health { return 200; }\n}\n');

  const seenObjectives = [];
  const mockHub = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      seenObjectives.push(parsed);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, output: '{"valid":true,"issues":[]}' }));
    });
  });
  await new Promise((r) => mockHub.listen(0, '127.0.0.1', r));
  const hubUrl = `http://127.0.0.1:${mockHub.address().port}`;
  t.after(async () => {
    mockHub.closeAllConnections?.();
    await new Promise((r) => mockHub.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const inp = new PassThrough();
  const out = new PassThrough();
  const lines = [];
  out.on('data', (c) => { lines.push(String(c)); });
  const srvPromise = serveTeciMcp({ hubUrl, defaultCwd: dir, input: inp, output: out });
  inp.write(JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'teci_lint_config', arguments: { file_path: 'k8s/service.yaml' } },
  }) + '\n');
  inp.end();
  await srvPromise;

  assert.equal(seenObjectives.length, 1);
  assert.match(seenObjectives[0].objective, /^Lint this Kubernetes manifest:/, 'MCP teci_lint_config must auto-infer k8s from YAML content');

  const plan = buildQuotaSaverSplitPlan(
    { objective: 'Lint k8s/service.yaml, infra/main.tf, and ops/nginx.conf before updating src/router.mjs formatting' },
    { teciNodes: 4, teciApiEnabled: true, activationPreset: 'saver' },
  );
  const lintNodes = plan.nodes.filter((n) => n.teciKind === 'lint-config');
  assert.equal(lintNodes.length, 3, `expected 3 parallel config lint shards, got ${lintNodes.length}`);
  const packagedKinds = lintNodes.map((n) => packageSubtaskForTeci(n, { cwd: dir }).kind).sort();
  assert.deepEqual(packagedKinds, ['k8s-manifest-lint', 'nginx-lint', 'terraform-lint']);
});

test('Quota Saver auto-inspects top localized files when prompt omits explicit filenames', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teci-auto-inspect-'));
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'router.mjs'), 'export function routeTask(x) { return x * 2; }\n');
    fs.writeFileSync(path.join(dir, 'src', 'helper.py'), 'def compute_score(items):\n    return sum(items)\n');
    const pkg = buildPreTurnLocalizationEnvelope('improve routing score calculation', dir, { preset: 'saver' });
    assert.ok(pkg && pkg.files, 'expected localization package with files map');
    const autoReqs = buildPreTurnInspectRequests('improve routing score calculation', dir, {
      maxFiles: 3,
      knownFiles: pkg.files,
      preset: 'saver',
    });
    assert.equal(autoReqs.length, 2, 'Saver should auto-inspect top 2 code files from locPkg.files');
    const autoModeReqs = buildPreTurnInspectRequests('improve routing score calculation', dir, {
      maxFiles: 1,
      knownFiles: pkg.files,
      preset: 'auto',
    });
    assert.equal(autoModeReqs.length, 0, 'Auto mode should not auto-inspect unmentioned files');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.2.3 customer hardening: 401 revoked key, unreachable URL, offline savings read-only/key-gate, and live doctor diagnostics', async (t) => {
  const savedKeyEnv = process.env.TECI_API_KEY;
  delete process.env.TECI_API_KEY;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'teci-v023-cust-'));
  const fakeHome = path.join(root, 'home');
  fs.mkdirSync(fakeHome, { recursive: true });
  const runBareCli = async (args, extraEnv = {}) => {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_BIN, ...args], {
      env: {
        PATH: process.platform === 'win32' ? (process.env.PATH || '') : '/usr/bin:/bin',
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        LANG: 'C.UTF-8',
        TEHARNESS_DISABLE_REMOTE_PROBES: '1',
        ...extraEnv,
      },
      encoding: 'utf8',
      timeout: 15000,
    });
    return { stdout, stderr };
  };

  const cleanups = [];
  t.after(async () => {
    for (const fn of cleanups.reverse()) {
      try { await fn(); } catch { /* best-effort teardown */ }
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    if (savedKeyEnv !== undefined) process.env.TECI_API_KEY = savedKeyEnv;
  });

  // 1. Offline `teharness savings` on empty stateDir MUST NOT create files and MUST enforce hosted key gate
  const emptyState = path.join(root, 'empty-state');
  fs.mkdirSync(emptyState, { recursive: true });
  const offZero = await runBareCli(['savings', '--port', '45993'], { TEHARNESS_STATE_DIR: emptyState });
  assert.deepEqual(fs.readdirSync(emptyState), [], 'offline teharness savings must stay strictly read-only');
  assert.match(offZero.stdout, /TECI API:\s+OFF \(0n/);

  fs.writeFileSync(path.join(emptyState, 'telogins-local.json'), JSON.stringify({
    version: 1,
    apiUrl: 'https://toolsenabled.ai/api/v1/teci',
    teciApiEnabled: true,
    teciApiKey: null,
    accounts: [{ id: 'acc-teci-api', provider: 'teci', authKind: 'byok-api', note: 'Opt-in keyless $0 TECI research preview' }],
  }), { mode: 0o600 });
  fs.writeFileSync(path.join(emptyState, 'harness-state.json'), JSON.stringify({
    version: '0.2.2',
    execMode: 'live-cli',
    teciNodes: 16,
    teciNodesSaved: 16,
    activationLayer: { preset: 'saver' },
    offloadPolicy: { mode: 'auto' },
  }));
  const offNoKey = await runBareCli(['savings', '--port', '45993'], { TEHARNESS_STATE_DIR: emptyState });
  assert.match(offNoKey.stdout, /TECI API:\s+KEY REQUIRED \(0n/, 'offline savings must enforce hosted key gate');
  const docNoKey = await runBareCli(['doctor', '--port', '45993'], { TEHARNESS_STATE_DIR: emptyState });
  assert.match(docNoKey.stdout, /✗ TECI API Status:\s+key-required/);
  assert.match(docNoKey.stdout, /required for hosted TECI/);
  assert.doesNotMatch(docNoKey.stdout, /optional free-tier key/i);

  // 2. Live hub + 401 revoked key (top-level string error + message)
  const mock401 = http.createServer((req, res) => {
    if (req.url?.endsWith('/health')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, status: 'ready', auth_required: true }));
      return;
    }
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'invalid_api_key', message: 'API key revoked or invalid' }));
  });
  await new Promise((r) => mock401.listen(0, '127.0.0.1', r));
  cleanups.push(async () => {
    mock401.closeAllConnections?.();
    await new Promise((r) => mock401.close(r));
  });
  const mock401Url = `http://127.0.0.1:${mock401.address().port}/api/v1/teci`;
  const state401 = path.join(root, 'state-401');
  fs.mkdirSync(state401, { recursive: true });
  fs.writeFileSync(path.join(state401, 'telogins-local.json'), JSON.stringify({
    version: 1,
    apiUrl: mock401Url,
    teciApiEnabled: true,
    teciApiKey: ['teci', 'revoked', '112233445566'].join('_'),
    accounts: [{ id: 'acc-teci-api', provider: 'teci', authKind: 'byok-api', note: 'Opt-in keyless $0 TECI research preview' }],
  }), { mode: 0o600 });

  const hub401 = createHarnessServer({
    port: 0, host: '127.0.0.1', stateDir: state401, execMode: 'live-cli',
    teciApiEnabled: true, apiUrl: mock401Url,
    probeVersionsOnStart: false, skipAutoStartFleet: true, attachConnectors: false,
  });
  cleanups.push(() => hub401.close());
  const { url: url401 } = await hub401.listen();

  const mcp401 = await fetch(`${url401}/api/teci/mcp-call`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tool: 'teci_eval_exact', objective: '2 + 2', taskClass: 'math-micro' }),
  });
  const mcp401Json = await mcp401.json();
  assert.equal(mcp401.status, 401);
  assert.equal(mcp401Json.reason, 'invalid_api_key', '401 with key sent must classify as invalid_api_key, not api_key_required');
  assert.match(String(mcp401Json.message || ''), /revoked or invalid/i);

  const st401 = await (await fetch(`${url401}/api/state`)).json();
  assert.equal(st401.apiStatus, 'invalid-key');
  const tl401 = await (await fetch(`${url401}/api/telogins`)).json();
  const acc401 = tl401.accounts.find((a) => a.id === 'acc-teci-api');
  assert.equal(acc401?.health, 'invalid-key', 'acc-teci-api must report invalid-key after 401');
  assert.doesNotMatch(String(acc401?.note || ''), /keyless/i, 'stale keyless note must be migrated on load');

  const sav401 = await (await fetch(`${url401}/api/savings`)).json();
  assert.equal(sav401.apiStatus, 'invalid-key');
  assert.equal(sav401.apiAuthError, 'invalid-key');
  const savCli401 = await runBareCli(['savings', '--url', url401], { TEHARNESS_STATE_DIR: state401 });
  assert.match(savCli401.stdout, /TECI API:\s+INVALID KEY/);
  const docCli401 = await runBareCli(['doctor', '--url', url401], { TEHARNESS_STATE_DIR: state401 });
  assert.match(docCli401.stdout, /✗ TECI API Status:\s+invalid-key/);
  assert.match(docCli401.stdout, /rejected or revoked/i);

  // 3. Live hub + unreachable TECI_API_URL
  const stateDead = path.join(root, 'state-dead');
  fs.mkdirSync(stateDead, { recursive: true });
  const deadUrl = 'http://127.0.0.1:1/api/v1/teci';
  const hubDead = createHarnessServer({
    port: 0, host: '127.0.0.1', stateDir: stateDead, execMode: 'live-cli',
    teciApiEnabled: true, apiUrl: deadUrl,
    probeVersionsOnStart: false, skipAutoStartFleet: true, attachConnectors: false,
  });
  cleanups.push(() => hubDead.close());
  const { url: urlDead } = await hubDead.listen();

  const mcpDead = await fetch(`${urlDead}/api/teci/mcp-call`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tool: 'teci_eval_exact', objective: '2 + 2', taskClass: 'math-micro' }),
  });
  assert.equal(mcpDead.status, 503);
  const tlDead = await (await fetch(`${urlDead}/api/telogins`)).json();
  assert.equal(tlDead.accounts.find((a) => a.id === 'acc-teci-api')?.health, 'unreachable');
  const savDead = await (await fetch(`${urlDead}/api/savings`)).json();
  assert.equal(savDead.teciApiReachable, false);
  const savCliDead = await runBareCli(['savings', '--url', urlDead], { TEHARNESS_STATE_DIR: stateDead });
  assert.match(savCliDead.stdout, /TECI API:\s+UNREACHABLE/);
  const docCliDead = await runBareCli(['doctor', '--url', urlDead], { TEHARNESS_STATE_DIR: stateDead });
  assert.match(docCliDead.stdout, /✗ TECI API Status:\s+offline-fallback/);
  assert.match(docCliDead.stdout, /unreachable/i);
});

test('v0.2.3 D326 hardening: >1MB & >8MB dirty git diff, UTF-8 byte cap, XML attr escaping, and non-NUL binary filter', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'teci-v023-d326-'));
  try {
    // 1. Huge dirty git diff (1.65 MB -> bounded slice; >8.5 MB -> --stat fallback, never null)
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Dev'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'big.mjs'), 'export const row = 0;\n');
    execFileSync('git', ['add', 'big.mjs'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });

    // 1.65 MB dirty diff (> old 1MB maxBuffer)
    fs.writeFileSync(path.join(repo, 'big.mjs'), 'export const row = "0123456789abcdef0123456789abcdef";\n'.repeat(30_000));
    const medDiff = readSafeLocalGitDiff(repo, { maxChars: 140_000, deadlineMs: 4000 });
    assert.ok(medDiff && medDiff.length > 1000 && medDiff.length <= 140_000, '1.65MB dirty diff must not silently drop to null');

    // 9 MB huge dirty diff (> 8MB maxBuffer -> must fall back to --stat summary)
    fs.writeFileSync(path.join(repo, 'big.mjs'), 'export const huge = "0123456789abcdef0123456789abcdef0123456789abcdef";\n'.repeat(130_000));
    const hugeDiff = readSafeLocalGitDiff(repo, { maxChars: 140_000, deadlineMs: 4000 });
    assert.ok(hugeDiff && hugeDiff.includes('--stat') && hugeDiff.includes('big.mjs'), '9MB dirty diff must fall back cleanly to --stat');

    // 2. UTF-8 multi-byte cap + non-NUL binary filter
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'unicode.mjs'), `// ${'🚀'.repeat(10_000)}\nexport function calc() { return 42; }\n`);
    fs.writeFileSync(path.join(ws, 'nonul-bin.mjs'), Buffer.from([0xff, 0xfe, 0x80, 0x81, 0x82, 0x83, 0x90, 0x91]));
    fs.writeFileSync(path.join(ws, 'ok.mjs'), 'export const ok = 1;\n');
    const col = collectSafeWorkspaceFiles(ws, { query: 'calc unicode nonul ok', maxFiles: 10, maxFileBytes: 28_000, maxTotalBytes: 320_000 });
    assert.equal(col.files['nonul-bin.mjs'], undefined, 'non-NUL invalid-UTF-8 binary blob must be excluded from localization');
    assert.equal(readSafeSingleCodeFile('nonul-bin.mjs', ws), null, 'non-NUL binary blob must be rejected by readSafeSingleCodeFile');
    assert.ok(col.files['unicode.mjs'], 'valid UTF-8 multi-byte source file must remain included');
    assert.ok(Buffer.byteLength(col.files['unicode.mjs'], 'utf8') <= 28_000, 'UTF-8 byte cap must be strictly enforced on multi-byte files');
    assert.ok(!col.files['unicode.mjs'].includes('\uFFFD'), 'UTF-8 slicing must not split a multi-byte character');

    // 3. XML attribute escaping in formatPreInspectHint
    const hint = formatPreInspectHint('{"ok":true}', { file: 'a"b<c>&d.mjs', kind: 'js-ts-syntax', latencyMs: 4 });
    assert.ok(hint && hint.includes('file="a&quot;b&lt;c&gt;&amp;d.mjs"'), `expected escaped XML attr, got: ${hint}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
