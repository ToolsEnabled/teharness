import assert from 'node:assert/strict';
import { afterLifo, rmDirResilient } from './helpers/cleanup.mjs';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

import {
  DEFAULT_TECI_NODES,
  parseTeciNodesValue,
  normalizeTeciNodes,
  stepTeciNodesValue,
  parseTeciNodesSelection,
  teciNodesPolicy,
  fxSignalForFleet,
  fleetWorkflowGuidance,
} from '../server/lib/parallelism.mjs';
import {
  classifySubtaskWithFx,
  buildQuotaSaverSplitPlan,
  executeQuotaSaverSplitPlan,
} from '../server/lib/fleet-teci-router.mjs';
import { createFleetHubBridge } from '../server/lib/fleet-hub-bridge.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { healthyResources } from './fixture-resources.mjs';
import { loadFunctions } from './ui-vm.mjs';

const require = createRequire(import.meta.url);
const hubBudgetModule = require('../server/vendor/fleet/runtime/src/lib/fleet-hub-budget.js');
const requestFactsModule = require('../server/vendor/fleet/runtime/src/lib/fleet-request-facts.js');
const v6GraphsModule = require('../server/vendor/fleet/runtime/src/lib/fleet-v6-graphs.js');
const contractPreflight = require('../server/vendor/fleet/runtime/tools/contract-preflight.js');

const mkTempDir = (t, prefix = 'teh-fleet-n-') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  afterLifo(t, () => rmDirResilient(dir));
  return dir;
};

async function startMockTeciServer(t, handler) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch {}
    if (req.url === '/api/v1/teci/health' || req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, status: 'ready', model: 'teci-preview' }));
    }
    try {
      const out = await handler(req, body);
      res.writeHead(out.status || 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out.body));
    } catch (err) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  afterLifo(t, () => server.close());
  return `http://127.0.0.1:${server.address().port}/api/v1/teci`;
}

test('global TECI n helpers enforce 1..256 saved preference, 0n when API off, legacy migration, and zero frontier cap impact', () => {
  assert.equal(DEFAULT_TECI_NODES, 8);
  assert.equal(parseTeciNodesValue(16), 16);
  assert.equal(parseTeciNodesValue('32n'), 32);
  assert.equal(parseTeciNodesValue('256'), 256);
  assert.equal(parseTeciNodesValue(0), undefined);
  assert.equal(parseTeciNodesValue(-4), undefined);
  assert.equal(parseTeciNodesValue(512), undefined);
  assert.equal(parseTeciNodesValue('bogus'), undefined);
  assert.equal(normalizeTeciNodes('invalid', 16), 16);
  assert.equal(stepTeciNodesValue(8, 1), 16);
  assert.equal(stepTeciNodesValue(256, 1, { wrap: true }), 1);
  assert.equal(stepTeciNodesValue(256, 1, { wrap: false }), 256);
  assert.equal(stepTeciNodesValue(8, -1), 4);
  assert.equal(stepTeciNodesValue(1, -1), 1);
  assert.deepEqual(parseTeciNodesSelection('64n'), { teciNodes: 64 });
  assert.equal(parseTeciNodesSelection('0n'), null);

  // API off -> effectiveNodes is strictly 0 while savedNodes stays intact
  const offPol = teciNodesPolicy({ teciNodesSaved: 32, teciNodes: 32 }, { teciApiActive: false });
  assert.deepEqual(offPol, { savedNodes: 32, effectiveNodes: 0, apiActive: false });

  // API on -> effectiveNodes restores savedNodes
  const onPol = teciNodesPolicy({ teciNodesSaved: 32, teciNodes: 0 }, { teciApiActive: true });
  assert.deepEqual(onPol, { savedNodes: 32, effectiveNodes: 32, apiActive: true });

  // Legacy state file migration picks active lead's saved agents when global fields are absent
  const migrated = teciNodesPolicy({
    activeLeadId: 'lead-b',
    leads: [{ id: 'lead-a', agents: 8 }, { id: 'lead-b', agents: 64 }],
  }, { teciApiActive: true, migrate: true });
  assert.deepEqual(migrated, { savedNodes: 64, effectiveNodes: 64, apiActive: true });

  // fxSignalForFleet keeps frontier maxAgents strictly separate from global TECI n
  const sigOff = fxSignalForFleet('normal', { effort: 'high', activationPreset: 'saver', teciApiEnabled: false, teciNodes: 32, teciNodesSaved: 32 });
  assert.equal(sigOff.maxAgents, null, 'frontier Fleet sizing remains dynamic and uncapped by TECI n');
  assert.equal(sigOff.teciNodes, 0);
  assert.equal(sigOff.teciNodesSaved, 32);
  assert.equal(sigOff.quotaSaverActive, false);

  const sigOn = fxSignalForFleet('extra', { effort: 'high', activationPreset: 'saver', teciApiEnabled: true, teciNodes: 16, teciNodesSaved: 16 });
  assert.equal(sigOn.maxAgents, null, 'frontier Fleet sizing stays unaffected by TECI 16n');
  assert.equal(sigOn.teciNodes, 16);
  assert.equal(sigOn.quotaSaverActive, true);

  const guidanceOn = fleetWorkflowGuidance({
    level: 'normal', maxAgents: null, widthMode: 'auto', fleetMcpEnabled: true,
    activationPreset: 'saver', teciApiEnabled: true, teciNodes: 32,
  });
  assert.match(guidanceOn, /Quota Saver \+ TECI Contract Splitting.*32n/i);
  assert.match(guidanceOn, /pack-quota-saver-split/);
  assert.doesNotMatch(guidanceOn, /\bg\(x\)|\bm\(x\)|\br\(x\)|gamma\(x\)/);

  const guidanceOff = fleetWorkflowGuidance({
    level: 'normal', maxAgents: null, widthMode: 'auto',
    activationPreset: 'saver', teciApiEnabled: false, teciNodes: 0,
  });
  assert.match(guidanceOff, /0n/);
});

test('hub: global TECI n syncs across all leads, flips 0n <-> saved on API toggle, persists across restart, and NEVER caps frontier workers', async (t) => {
  const stateDir = mkTempDir(t, 'teh-global-n-hub-');
  let activeMockTeci = 0;
  let peakMockTeci = 0;
  const releaseTeciResolvers = [];
  const teciUrl = await startMockTeciServer(t, async (_req, body) => {
    activeMockTeci += 1;
    if (activeMockTeci > peakMockTeci) peakMockTeci = activeMockTeci;
    await new Promise((resolve) => releaseTeciResolvers.push(resolve));
    activeMockTeci -= 1;
    const obj = String(body?.contract?.objective || body?.prompt || '');
    const answer = obj.includes('19 + 23') ? '42' : '{"ok":true}';
    return {
      status: 200,
      body: {
        ok: true,
        offload: true,
        model: 'teci-preview',
        preview_output: answer,
        output: answer,
        usage: { prompt_tokens: 120, completion_tokens: 20, total_tokens: 140 },
      },
    };
  });

  const spawnedProcs = [];
  const makeServer = (opts = {}) => createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    execMode: 'live-cli',
    teciApiEnabled: opts.teciApiEnabled ?? false,
    apiUrl: teciUrl,
    localLlmUrl: 'http://127.0.0.1:9',
    enableFleetHub: false,
    probeVersionsOnStart: false,
    readResources: healthyResources,
    detectCliOnPath: () => ({ installed: true }),
    spawnImpl() {
      const proc = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null,
        kill() {
          if (proc.exitCode === null) {
            proc.exitCode = 0;
            proc.emit('exit', 0, null);
          }
        },
      });
      spawnedProcs.push(proc);
      return proc;
    },
  });

  let harness = makeServer({ teciApiEnabled: false });
  let { url } = await harness.listen();
  const reqJson = async (p, method = 'GET', body = null) => {
    const r = await fetch(`${url}${p}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, json: await r.json() };
  };

  try {
    const l1 = (await reqJson('/api/leads', 'POST', { name: 'Lead One', provider: 'claude', workspace: stateDir })).json.lead;
    const l2 = (await reqJson('/api/leads', 'POST', { name: 'Lead Two', provider: 'claude', workspace: stateDir })).json.lead;

    // 1. TECI API OFF -> effective n is strictly 0 across state, settings, fleet, and all leads!
    const stOff = (await reqJson('/api/state')).json;
    assert.equal(stOff.teciApiActive, false);
    assert.equal(stOff.teciNodes, 0);
    assert.equal(stOff.teciNodesSaved, 8);
    assert.equal(stOff.fleet.teciNodes, 0);
    assert.ok(stOff.leads.every((l) => l.agents === 0), 'all leads show 0n when TECI API is OFF');

    // Refuses explicit TECI worker when API is OFF (0n)
    const refusedOff = await reqJson(`/api/leads/${l1.id}/dispatch-worker`, 'POST', {
      kind: 'teci-api', objective: 'What is 19 + 23?', mode: 'READ', folder: stateDir,
    });
    assert.equal(refusedOff.status, 400);
    assert.equal(refusedOff.json.error, 'teci_api_disabled');

    // Invalid teciNodes rejected atomically
    const badN = await reqJson('/api/settings', 'POST', { teciNodes: 0 });
    assert.equal(badN.status, 400);
    assert.equal(badN.json.error, 'invalid_teci_nodes');

    // Saving preference while API is OFF retains preference while effective stays 0n
    const savedWhileOff = await reqJson('/api/settings', 'POST', { teciNodes: 2 });
    assert.equal(savedWhileOff.status, 200);
    assert.equal(savedWhileOff.json.state.teciNodesSaved, 2);
    assert.equal(savedWhileOff.json.state.teciNodes, 0);

    // Turning TECI API ON restores saved preference (2n) globally across ALL leads!
    const turnedOn = await reqJson('/api/settings', 'POST', { offloadMode: 'auto', teciApiEnabled: true });
    assert.equal(turnedOn.status, 200);
    assert.equal(turnedOn.json.state.teciApiActive, true);
    assert.equal(turnedOn.json.state.teciNodes, 2);
    assert.equal(turnedOn.json.state.teciNodesSaved, 2);
    assert.ok(turnedOn.json.state.leads.every((l) => l.agents === 2), 'both leads see global 2n immediately');

    // 2. Global n = 2 caps ONLY TECI workers — NEVER caps frontier CLI workers!
    // Launch 3 concurrent frontier CLI workers across both leads while TECI max is 2n -> ALL 3 admitted!
    const f1 = await reqJson(`/api/leads/${l1.id}/dispatch-worker`, 'POST', {
      objective: 'Implement feature part A', provider: 'claude', folder: stateDir, mode: 'ACT',
    });
    const f2 = await reqJson(`/api/leads/${l2.id}/dispatch-worker`, 'POST', {
      objective: 'Implement feature part B', provider: 'claude', folder: stateDir, mode: 'ACT',
    });
    const f3 = await reqJson(`/api/leads/${l1.id}/dispatch-worker`, 'POST', {
      objective: 'Implement feature part C', provider: 'claude', folder: stateDir, mode: 'ACT',
    });
    assert.equal(f1.status, 201, `frontier 1 admitted: ${JSON.stringify(f1.json)}`);
    assert.equal(f2.status, 201, `frontier 2 admitted: ${JSON.stringify(f2.json)}`);
    assert.equal(f3.status, 201, `frontier 3 admitted despite TECI 2n: ${JSON.stringify(f3.json)}`);

    // Now launch 3 concurrent TECI API workers across Lead 1 & Lead 2 while global TECI max is 2n:
    // First 2 run in parallel immediately; 3rd waits cleanly on global TECI 2n budget (202 waiting-for-resources)!
    const t1Promise = reqJson(`/api/leads/${l1.id}/dispatch-worker`, 'POST', {
      kind: 'teci-api', objective: 'What is 19 + 23?', mode: 'READ', folder: stateDir,
    });
    const t2Promise = reqJson(`/api/leads/${l2.id}/dispatch-worker`, 'POST', {
      kind: 'teci-api', objective: 'What is 19 + 23?', mode: 'READ', folder: stateDir,
    });
    for (let i = 0; i < 60 && releaseTeciResolvers.length < 2; i += 1) await delay(20);
    assert.equal(releaseTeciResolvers.length, 2, 'first 2 concurrent TECI workers entered hosted API in parallel');
    assert.equal(peakMockTeci, 2, 'global 2n strictly bounded concurrent TECI calls to 2');

    const t3 = await reqJson(`/api/leads/${l1.id}/dispatch-worker`, 'POST', {
      kind: 'teci-api', objective: 'What is 19 + 23?', mode: 'READ', folder: stateDir,
    });
    assert.equal(t3.status, 202, '3rd TECI worker across hub queues when global 2n is full');
    assert.equal(t3.json.worker.status, 'waiting-for-resources');
    assert.match(t3.json.worker.statusLine, /TECI has 2\/2n nodes in use across this hub/);

    // Release active TECI calls so queued 3rd TECI worker wakes, runs, and completes cleanly
    while (releaseTeciResolvers.length) releaseTeciResolvers.shift()();
    const [t1, t2] = await Promise.all([t1Promise, t2Promise]);
    assert.equal(t1.status, 201);
    assert.equal(t2.status, 201);
    for (let i = 0; i < 80 && releaseTeciResolvers.length < 1; i += 1) await delay(25);
    assert.equal(releaseTeciResolvers.length, 1, 'queued 3rd TECI worker automatically started once a global TECI slot freed');
    while (releaseTeciResolvers.length) releaseTeciResolvers.shift()();
    await delay(80);
    assert.ok(peakMockTeci <= 2, `peak concurrent TECI never exceeded global 2n (got ${peakMockTeci})`);

    // Cleanly stop mock frontier procs before restart
    for (const p of spawnedProcs) p.kill();
    await delay(50);

    // 3. Global n = 64 persists across full hub restart and survives API OFF -> ON cycle!
    await reqJson('/api/settings', 'POST', { teciNodes: 64 });
    const legacyPatch = await reqJson(`/api/leads/${l2.id}`, 'PATCH', { agents: 32 });
    assert.equal(legacyPatch.status, 200);
    assert.equal(legacyPatch.json.state.teciNodes, 32, 'legacy lead agents patch updates hub-wide global n');
    assert.ok(legacyPatch.json.state.leads.every((l) => l.agents === 32));

    await harness.close();
    harness = makeServer({ teciApiEnabled: true });
    ({ url } = await harness.listen());
    const afterRestart = (await reqJson('/api/settings')).json;
    assert.equal(afterRestart.settings.teciNodes, 32);
    assert.equal(afterRestart.settings.teciNodesSaved, 32);

    // Turning API OFF via /api/settings immediately drops to 0n; turning back ON via /api/telogins restores 32n!
    const offAgain = (await reqJson('/api/settings', 'POST', { offloadMode: 'frontier-only', teciApiEnabled: false })).json;
    assert.equal(offAgain.state.teciNodes, 0);
    assert.equal(offAgain.state.teciNodesSaved, 32);
    const onViaTelogins = (await reqJson('/api/settings', 'POST', { offloadMode: 'auto', teciApiEnabled: true })).json;
    assert.equal(onViaTelogins.state.teciNodes, 32);
  } finally {
    while (releaseTeciResolvers.length) releaseTeciResolvers.shift()();
    for (const p of spawnedProcs) p.kill();
    await harness.close();
  }
});

test('Fleet hub budget keeps TECI node slots strictly isolated from Frontier Fleet slots', (t) => {
  const dir = mkTempDir(t, 'teh-budget-isolation-');
  const budget = hubBudgetModule.createHubBudget(dir);
  budget.configure({ mode: 'normal', maxAgents: 2, limits: { normal: 2, extra: null, max: null }, teciNodesSaved: 4, teciNodes: 4, teciApiActive: true });

  // Fill all 2 frontier slots -> 3rd frontier slot refused, yet TECI slots still admit up to 4n!
  assert.equal(budget.claim('frontier:1').admit, true);
  assert.equal(budget.claim('frontier:2').admit, true);
  assert.equal(budget.claim('frontier:3').admit, false);
  for (let i = 1; i <= 4; i += 1) {
    assert.equal(budget.claimTeci(`teci:${i}`).admit, true, `TECI slot ${i}/4 admitted even when frontier is full`);
  }
  const teci5 = budget.claimTeci('teci:5');
  assert.equal(teci5.admit, false);
  assert.match(teci5.capacity.summary, /TECI has 4\/4n/);

  // Releasing 1 frontier slot allows frontier again even while all 4 TECI slots remain occupied!
  budget.release('frontier:1');
  assert.equal(budget.claim('frontier:3').admit, true);

  // Turning TECI API OFF -> 0n admits 0 TECI slots while frontier remains completely unaffected!
  budget.releaseTeci('teci:1');
  budget.releaseTeci('teci:2');
  budget.releaseTeci('teci:3');
  budget.releaseTeci('teci:4');
  budget.configure({ mode: 'normal', maxAgents: 2, limits: { normal: 2, extra: null, max: null }, teciNodesSaved: 4, teciNodes: 0, teciApiActive: false });
  const offClaim = budget.claimTeci('teci:after-off');
  assert.equal(offClaim.admit, false);
  assert.equal(offClaim.limit, 0);
  assert.match(offClaim.capacity.summary, /0n/);
  assert.equal(budget.claim('frontier:2').admit, true);
});

test('Fleet Quota-Saver contract splitting routes eligible sub-tasks to TECI up to global n with automatic fail-closed fallback to frontier', async (t) => {
  const dir = mkTempDir(t, 'teh-qs-split-');
  const wsDir = path.join(dir, 'repo');
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'src', 'header-helper.mjs'), 'export function parseHeader(h) { return String(h || "").trim(); }\n');
  fs.writeFileSync(path.join(wsDir, 'src', 'router.mjs'), 'export function routeReq(r) { return r?.path || "/"; }\n');

  const budget = hubBudgetModule.createHubBudget(path.join(dir, 'budget'));
  budget.configure({ mode: 'normal', maxAgents: null, limits: { normal: null, extra: null, max: null }, teciNodesSaved: 3, teciNodes: 3, teciApiActive: true });

  // Verify env-var secrets fail closed (underscore-aware boundary check)
  for (const secretPrompt of [
    'Inspect POSTGRES_PASSWORD=hunter2 in docker-compose.yml',
    'Verify JWT_SECRET=my_super_secret config entry',
    'Lint STRIPE_WEBHOOK_SECRET=whsec_1234567890 in app.yaml',
    'Check MY_API_KEY=literal_non_sk_value in settings',
  ]) {
    const secCls = classifySubtaskWithFx({ title: 'Secret check', objective: secretPrompt, mode: 'READ' }, { preset: 'saver', teciApiEnabled: true, teciNodes: 8 });
    assert.equal(secCls.eligible, false, `must fail-closed on secret prompt: ${secretPrompt}`);
    assert.equal(secCls.failClosed, true, `must mark failClosed=true: ${secretPrompt}`);
    assert.equal(secCls.route, 'frontier');
  }

  // 1. Multi-subtask Fleet contract mixing eligible read/inspect/digest/verify/eval sub-tasks + frontier architecture/high-stakes tasks
  const contract = {
    title: 'Multi-part service upgrade',
    scope: { mode: 'folder', access: 'read-write', folder: wsDir, prompt: 'Upgrade service cleanly.' },
    subtasks: [
      { id: 'loc-1', title: 'Localize router handlers', objective: 'Localize relevant files and symbols for router path matching', mode: 'READ' },
      { id: 'insp-1', title: 'Inspect router exports', objective: 'List exports and functions in src/router.mjs', mode: 'READ' },
      { id: 'insp-2', title: 'Inspect helper exports', objective: 'List exports and functions in src/header-helper.mjs', mode: 'READ' },
      { id: 'log-1', title: 'Digest failing test log', objective: 'Summarize this test output:\nnot ok 1 - routeReq handles empty path\n# tests 5\n# pass 4\n# fail 1', mode: 'READ' },
      { id: 'math-1', title: 'Exact semver check', objective: 'Compare semver 1.4.2 vs 1.12.0', mode: 'READ' },
      { id: 'abstain-1', title: 'Uncertain check (triggers TECI abstention)', objective: 'Check syntax of this Python snippet:\n```python\ndef ok(x):\n    return x + 1\n```', mode: 'READ' },
      { id: 'checkfail-1', title: 'Bad check (triggers fail-closed fallback)', objective: 'Verify output receipt JSON schema validity', mode: 'READ', checks: [{ id: 'strict-verify', description: 'Must pass strict verifier' }] },
      { id: 'arch-1', title: 'Refactor multi-file routing architecture', objective: 'Architect and implement new multi-file streaming router across src/', mode: 'ACT', dependsOn: ['loc-1', 'insp-1', 'insp-2'] },
      { id: 'deploy-1', title: 'Deploy production billing release', objective: 'Deploy billing payment changes to production cluster', mode: 'ACT', dependsOn: ['arch-1'] },
      { id: 'verify-final', title: 'Verify final patch output', objective: 'Verify the output patch and syntax checks before finalizing', mode: 'READ', dependsOn: ['arch-1'] },
    ],
  };

  // Plan with TECI API OFF (0n) -> ZERO TECI sub-tasks!
  const offPlan = buildQuotaSaverSplitPlan(contract, { preset: 'saver', teciApiEnabled: false, teciNodes: 0, workspaceDir: wsDir });
  assert.equal(offPlan.summary.teciNodesCount, 0, '0n when TECI API is OFF must route 0 sub-tasks to TECI');
  assert.equal(offPlan.summary.frontierNodesCount, 10);

  // Plan with Quota Saver + global 3n -> 8 eligible sub-tasks route to TECI, architecture & deploy stay on frontier!
  const plan = buildQuotaSaverSplitPlan(contract, { preset: 'saver', teciApiEnabled: true, teciNodes: 3, workspaceDir: wsDir });
  assert.equal(plan.quotaSaverActive, true);
  assert.equal(plan.effectiveTeciNodes, 3);
  assert.equal(plan.nodes.find((n) => n.id === 'arch-1').route, 'frontier', 'architecture synthesis stays on frontier');
  assert.equal(plan.nodes.find((n) => n.id === 'deploy-1').route, 'frontier', 'high-stakes deploy/billing stays on frontier');
  assert.equal(plan.nodes.find((n) => n.id === 'deploy-1').failClosed, true);
  assert.ok(plan.summary.teciNodesCount >= 7, `expected >=7 TECI-eligible sub-tasks, got ${plan.summary.teciNodesCount}`);
  assert.ok(plan.waves.every((w) => w.teciConcurrencyUsed <= 3), 'every wave chunks concurrent TECI nodes to global 3n');

  // Execute the split plan with mock TECI API measuring real concurrency & testing fail-closed fallbacks!
  let liveTeci = 0;
  let observedPeakTeci = 0;
  const mockApiClient = {
    async placeWorker({ contract: sub }) {
      liveTeci += 1;
      if (liveTeci > observedPeakTeci) observedPeakTeci = liveTeci;
      await delay(35);
      liveTeci -= 1;
      const title = String(sub?.title || '');
      if (title.includes('Uncertain check')) {
        return { ok: false, offload: false, escalateFrontier: true, reason: 'low_confidence_abstain', latencyMs: 35 };
      }
      if (String(sub?.objective || '').includes('"teci.localize_context.v1"')) {
        return {
          ok: true, offload: true, latencyMs: 35,
          output: JSON.stringify({ ok: true, schema: 'teci.localize_context.v1', ranked_files: [{ file_path: 'src/router.mjs' }] }),
          usage: { prompt_tokens: 400, completion_tokens: 60, total_tokens: 460 },
        };
      }
      if (String(sub?.objective || '').includes('"teci.verify_output.v1"')) {
        return {
          ok: true, offload: true, latencyMs: 30,
          output: JSON.stringify({ ok: true, schema: 'teci.verify_output.v1', flagged: false, action: 'accept' }),
          usage: { prompt_tokens: 200, completion_tokens: 40, total_tokens: 240 },
        };
      }
      if (String(sub?.objective || '').includes('List exports in this JavaScript code:')) {
        return {
          ok: true, offload: true, latencyMs: 30,
          output: JSON.stringify(['routeReq', 'parseHeader']),
          usage: { prompt_tokens: 180, completion_tokens: 30, total_tokens: 210 },
        };
      }
      return {
        ok: true, offload: true, latencyMs: 35,
        output: `TECI verified result for ${title}`,
        usage: { prompt_tokens: 250, completion_tokens: 50, total_tokens: 300 },
      };
    },
  };

  const frontierCalls = [];
  const recordedOutcomes = [];
  const execResult = await executeQuotaSaverSplitPlan({
    plan,
    cwd: wsDir,
    apiClient: mockApiClient,
    fleetBudget: budget,
    getEffectiveTeciNodes: () => budget.teciPolicy().effectiveNodes,
    verifySubtaskChecks: async ({ node }) => {
      if (node.id === 'checkfail-1') return { ok: false, reason: 'strict_check_failed' };
      return { ok: true };
    },
    recordRealOffloadOutcome: (entry) => recordedOutcomes.push(entry),
    executeFrontierNode: async ({ node, dependencyOutputs, fallbackFrom, fallbackReason }) => {
      frontierCalls.push({ id: node.id, deps: dependencyOutputs.map((d) => d.id), fallbackFrom, fallbackReason });
      return { ok: true, output: `Frontier completed ${node.id}` };
    },
  });

  assert.equal(execResult.ok, true);
  assert.ok(observedPeakTeci >= 2 && observedPeakTeci <= 3, `expected parallel TECI bounded by 3n, got peak=${observedPeakTeci}`);
  assert.equal(execResult.metrics.peakTeciConcurrent, observedPeakTeci);
  assert.equal(execResult.metrics.teciCompleted, 6, '6 eligible sub-tasks succeeded on TECI');
  assert.equal(execResult.metrics.frontierFallbacks, 2, 'abstain-1 + checkfail-1 both fell back fail-closed to frontier');
  assert.equal(execResult.metrics.frontierDirect, 2, 'arch-1 + deploy-1 went directly to frontier');

  // Verify exact fallback reasons & upstream TECI context handoff to frontier!
  const abstained = frontierCalls.find((c) => c.id === 'abstain-1');
  assert.equal(abstained?.fallbackFrom, 'teci');
  assert.equal(abstained?.fallbackReason, 'low_confidence_abstain');
  const failedCheck = frontierCalls.find((c) => c.id === 'checkfail-1');
  assert.equal(failedCheck?.fallbackFrom, 'teci');
  assert.equal(failedCheck?.fallbackReason, 'strict_check_failed');
  const archCall = frontierCalls.find((c) => c.id === 'arch-1');
  assert.deepEqual(archCall?.deps.sort(), ['insp-1', 'insp-2', 'loc-1'], 'frontier synthesis received verified TECI dependency outputs');
  assert.equal(recordedOutcomes.filter((r) => r.offloaded).length, 6);
  assert.equal(recordedOutcomes.filter((r) => r.fallback).length, 2);
});

test('Fleet V6 runtime graphs, request-facts, and contract-preflight support Quota-Saver TECI routing + global n + fail-closed fallback', async (t) => {
  const dir = mkTempDir(t, 'teh-v6-graph-teci-');
  const budget = hubBudgetModule.createHubBudget(path.join(dir, 'budget'));
  budget.configure({ mode: 'normal', maxAgents: null, limits: { normal: null, extra: null, max: null }, teciNodesSaved: 2, teciNodes: 2, teciApiActive: true });

  // 1. fleet-request-facts carries activationPreset + teciApiEnabled + teciNodes (0 when disabled)
  const bridge = createFleetHubBridge({ stateDir: dir, enabled: false });
  const factFile = bridge.writeLeadRequestFacts({
    pid: process.pid,
    requestId: 'req-qs-1',
    effortChoice: 'high-normal',
    fleetLevel: 'normal',
    maxAgents: null,
    activationPreset: 'saver',
    teciApiEnabled: true,
    teciNodes: 16,
  });
  assert.ok(factFile && fs.existsSync(factFile));
  const readBack = requestFactsModule.readRequestFacts({ stateRoot: bridge.fleetStateRoot, peerPid: process.pid, pids: [process.pid] });
  assert.equal(readBack.activationPreset, 'saver');
  assert.equal(readBack.teciApiEnabled, true);
  assert.equal(readBack.teciNodes, 16);
  assert.equal(readBack.maxAgents, null);

  bridge.writeLeadRequestFacts({
    pid: process.pid,
    requestId: 'req-qs-off',
    effortChoice: 'high-normal',
    fleetLevel: 'normal',
    teciApiEnabled: false,
    teciNodes: 16,
  });
  const readOff = requestFactsModule.readRequestFacts({ stateRoot: bridge.fleetStateRoot, peerPid: process.pid, pids: [process.pid] });
  assert.equal(readOff.teciApiEnabled, false);
  assert.equal(readOff.teciNodes, 0, 'request-facts forces 0n whenever teciApiEnabled is false');
  bridge.removeLeadRequestFacts(process.pid);

  // 2. contract-preflight emits non-blocking quotaSaverSplit advisory under saver + global n
  const pre = contractPreflight.preflightContract({
    objective: 'Fix routing bug in server/app.mjs and verify tests pass.',
    scope: { mode: 'folder', access: 'read-write', folder: dir, prompt: 'Fix routing.' },
    compose: [
      { use: 'pack-base-safety' },
      { use: 'pack-quota-saver-split' },
      { use: 'file-exists', params: { path: 'server/app.mjs' } },
      { use: 'tests-pass', params: { runner: 'node --test' } },
    ],
  }, { activationPreset: 'saver', teciNodes: 16 });
  assert.equal(pre.ok, true);
  assert.ok(pre.quotaSaverSplit && pre.quotaSaverSplit.teciNodesCount >= 2);
  assert.equal(pre.quotaSaverSplit.maxConcurrentTeciNodes, 16);

  // 3. fleet-v6-graphs executes eligible nodes via teciExecutor up to global 2n and falls back fail-closed on abstain
  const mem = new Map();
  const fakeStore = {
    file: path.join(dir, 'state.json'),
    getMemory({ namespace, key }) { return mem.get(`${namespace}:${key}`) || null; },
    setMemory({ namespace, key, value, expectedRevision }) {
      const k = `${namespace}:${key}`;
      const cur = mem.get(k);
      if (expectedRevision !== undefined && (cur?.revision ?? 0) !== expectedRevision) {
        throw Object.assign(new Error('revision conflict'), { code: 'REVISION_CONFLICT' });
      }
      const next = { revision: (cur?.revision ?? 0) + 1, value: structuredClone(value) };
      mem.set(k, next);
      return next;
    },
  };
  const nativeSubmitted = [];
  const fakeNativeContracts = {
    effortOriginFor: () => ({ stamped: { requestId: 'req-g1', effortChoice: 'high-normal', fleetLevel: 'normal', activationPreset: 'saver', teciApiEnabled: true, teciNodes: 2 } }),
    async review() { return { ok: true, openPoints: [], undeclaredChoices: [] }; },
    async submit({ contract, idempotencyKey }) {
      const cid = `fc_${nativeSubmitted.length + 1}`;
      nativeSubmitted.push({ contractId: cid, idempotencyKey, objective: contract.objective });
      return { disposition: 'submitted', contract: { contractId: cid, revision: 1, status: 'submitted', selection: { provider: 'claude', model: 'claude-opus-5-5' } } };
    },
    async inspect({ contractId }) {
      return { contract: { contractId, revision: 1, status: 'submitted' } };
    },
  };
  const teciCalls = [];
  let activeGraphTeci = 0;
  let peakGraphTeci = 0;
  const graphs = v6GraphsModule.createFleetV6Graphs({
    store: fakeStore,
    nativeContracts: fakeNativeContracts,
    workspaceRoot: dir,
    localComputerId: 'hub-local',
    hubBudget: budget,
    teciExecutor: async ({ node }) => {
      activeGraphTeci += 1;
      if (activeGraphTeci > peakGraphTeci) peakGraphTeci = activeGraphTeci;
      teciCalls.push(node.id);
      await delay(25);
      activeGraphTeci -= 1;
      if (node.id === 'n-abstain') return { ok: false, escalateFrontier: true, reason: 'teci_abstained' };
      return { ok: true, output: `TECI context from ${node.id}`, model: 'teci-preview', usage: { total_tokens: 150 } };
    },
  });

  const makeGraphNode = (id, objective, { mode = 'READ', access = 'read-only', dependsOn = [], outPath }) => ({
    id,
    dependsOn,
    contract: {
      objective,
      mode,
      scope: { mode: 'folder', access, folder: dir, prompt: objective },
      outputs: [{ id: `${id}-out`, path: outPath }],
      checks: [{ id: `${id}-chk`, description: 'Verified', command: 'true' }],
    },
    guards: {
      outputIds: [`${id}-out`],
      checkIds: [`${id}-chk`],
      artifacts: [{ outputId: `${id}-out`, path: outPath }],
    },
  });

  const submitted = await graphs.submit({
    graph: {
      idempotencyKey: 'graph-qs-demo-1',
      maxConcurrent: 4,
      nodes: [
        makeGraphNode('n-loc', 'Localize relevant files for router fix', { outPath: 'out/loc.json' }),
        makeGraphNode('n-abstain', 'Inspect exports in router.mjs', { outPath: 'out/inspect.json' }),
        makeGraphNode('n-synth', 'Implement multi-file router fix across src/', { mode: 'ACT', access: 'read-write', dependsOn: ['n-loc'], outPath: 'out/synth.txt' }),
      ],
      finalGuards: [
        { nodeId: 'n-synth', outputIds: ['n-synth-out'], checkIds: ['n-synth-chk'] },
      ],
    },
  });
  assert.equal(submitted.disposition, 'submitted');
  assert.ok(peakGraphTeci <= 2, `graph TECI concurrency stayed <= global 2n (got ${peakGraphTeci})`);
  assert.deepEqual(teciCalls.sort(), ['n-abstain', 'n-loc']);
  const locNode = submitted.graph.nodes.find((n) => n.id === 'n-loc');
  assert.equal(locNode.status, 'verified');
  assert.equal(locNode.selection.provider, 'teci');
  const abstainNode = submitted.graph.nodes.find((n) => n.id === 'n-abstain');
  assert.equal(abstainNode.status, 'submitted', 'abstained TECI node fell back fail-closed to frontier nativeContracts.submit');
  assert.equal(abstainNode.teciFallback?.reason, 'teci_abstained');
  const synthSubmit = nativeSubmitted.find((s) => s.objective.includes('Implement multi-file router fix'));
  assert.ok(synthSubmit && synthSubmit.objective.includes('TECI context from n-loc'), 'downstream frontier node received verified TECI output');
});

test('POST /api/fleet plan-split and submit-split work end-to-end on the TEHarness server', async (t) => {
  const dir = mkTempDir(t, 'teh-api-fleet-split-');
  const wsDir = path.join(dir, 'repo');
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'src', 'app.mjs'), 'export function main() { return 42; }\n');

  const teciUrl = await startMockTeciServer(t, async (_req, body) => {
    const obj = String(body?.contract?.objective || body?.prompt || '');
    if (obj.includes('"teci.localize_context.v1"')) {
      const out = JSON.stringify({ ok: true, schema: 'teci.localize_context.v1', ranked_files: [{ file_path: 'src/app.mjs' }] });
      return { status: 200, body: { ok: true, offload: true, preview_output: out, output: out, usage: { prompt_tokens: 180, completion_tokens: 40, total_tokens: 220 } } };
    }
    if (obj.includes('"teci.verify_output.v1"')) {
      const out = JSON.stringify({ ok: true, schema: 'teci.verify_output.v1', flagged: false, action: 'accept' });
      return { status: 200, body: { ok: true, offload: true, preview_output: out, output: out, usage: { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125 } } };
    }
    const out = obj.includes('List exports in this JavaScript code:') ? JSON.stringify(['main']) : 'Exports: main';
    return { status: 200, body: { ok: true, offload: true, preview_output: out, output: out, usage: { prompt_tokens: 90, completion_tokens: 20, total_tokens: 110 } } };
  });

  const harness = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: path.join(dir, 'state'),
    execMode: 'live-cli',
    teciApiEnabled: true,
    apiUrl: teciUrl,
    localLlmUrl: 'http://127.0.0.1:9',
    enableFleetHub: false,
    probeVersionsOnStart: false,
    readResources: healthyResources,
  });
  afterLifo(t, () => harness.close());
  const { url } = await harness.listen();
  const post = async (p, body) => (await fetch(`${url}${p}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })).json();

  await post('/api/tx', { preset: 'saver' });
  await post('/api/settings', { teciNodes: 8 });

  const planned = await post('/api/fleet', {
    action: 'plan-split',
    folder: wsDir,
    contract: {
      title: 'Inspect and fix src/app.mjs',
      objective: 'Update main in src/app.mjs to handle edge cases and verify syntax.',
      scope: { mode: 'folder', access: 'read-write', folder: wsDir, prompt: 'Update app.mjs.' },
    },
  });
  assert.equal(planned.ok, true);
  assert.equal(planned.plan.effectiveTeciNodes, 8);
  assert.ok(planned.plan.summary.teciNodesCount >= 2, 'coarse contract in quota-saver auto-decomposed into TECI pre/post tasks + frontier core');
  assert.ok(planned.plan.nodes.some((n) => n.id === 'frontier-core' && n.route === 'frontier'));

  const executed = await post('/api/fleet', {
    action: 'submit-split',
    folder: wsDir,
    useFleetHub: false,
    contract: {
      title: 'Inspect and fix src/app.mjs',
      objective: 'Update main in src/app.mjs to handle edge cases and verify syntax.',
      scope: { mode: 'folder', access: 'read-write', folder: wsDir, prompt: 'Update app.mjs.' },
    },
  });
  assert.equal(executed.ok, true);
  assert.ok(executed.metrics.teciCompleted >= 2, `expected >=2 TECI sub-tasks completed, got ${executed.metrics.teciCompleted}`);
  assert.ok(executed.metrics.peakTeciConcurrent <= 8);
  assert.ok(executed.state.offloadPolicy.metrics.offloadedContracts >= 2, 'real offloaded contracts recorded honestly');
});

test('Web GUI global TECI n helpers show 0n when API is off, step optimistically across leads, and save via /api/settings', async () => {
  const apiCalls = [];
  const toasts = [];
  const globals = {
    state: {
      teciApiActive: false,
      teciApiEnabled: false,
      teciNodes: 0,
      teciNodesSaved: 16,
      offloadPolicy: { mode: 'frontier-only' },
    },
    pendingTeciNodesWeb: null,
    currentView: 'leads',
    renderTopbar() {},
    renderOffloadView() {},
    showToast(msg) { toasts.push(msg); },
    api: async (route, method, body) => {
      apiCalls.push({ route, method, body });
      if (body?.teciNodes !== undefined) {
        globals.state.teciNodesSaved = body.teciNodes;
        if (globals.state.teciApiActive) globals.state.teciNodes = body.teciNodes;
      }
      return { ok: true };
    },
  };
  const web = loadFunctions('web/app.js', [
    'isTeciApiActiveWeb',
    'savedTeciNodesWeb',
    'displayedTeciNodesWeb',
    'saveTeciNodesWeb',
    'stepTeciNodesWeb',
    'setTeciNodesSelectionWeb',
  ], globals);

  assert.equal(web.isTeciApiActiveWeb(), false);
  assert.equal(web.displayedTeciNodesWeb(), 0, 'Web GUI shows 0n when TECI API is OFF');
  assert.equal(web.savedTeciNodesWeb(), 16, 'Web GUI retains saved 16n preference while OFF');
  web.stepTeciNodesWeb(1, true);
  assert.equal(apiCalls.length, 0, 'stepping while API is OFF does not dispatch a live node write');
  assert.match(toasts.at(-1) || '', /0n/);

  // Turn TECI API ON -> immediately displays saved 16n, steps 16n -> 32n via POST /api/settings
  globals.state.teciApiActive = true;
  globals.state.teciApiEnabled = true;
  globals.state.offloadPolicy = { mode: 'auto' };
  globals.state.teciNodes = 16;
  assert.equal(web.displayedTeciNodesWeb(), 16);
  web.stepTeciNodesWeb(1, true);
  assert.equal(web.displayedTeciNodesWeb(), 32, 'optimistic immediate update to 32n');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(JSON.parse(JSON.stringify(apiCalls[0])), { route: '/api/settings', method: 'POST', body: { teciNodes: 32 } });

  // Slash command /teci 64n writes global teciNodes=64
  web.setTeciNodesSelectionWeb('64n');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(JSON.parse(JSON.stringify(apiCalls[1])), { route: '/api/settings', method: 'POST', body: { teciNodes: 64 } });

  // Slash command /teci off flips API off
  web.setTeciNodesSelectionWeb('off');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(JSON.parse(JSON.stringify(apiCalls[2])), { route: '/api/settings', method: 'POST', body: { offloadMode: 'frontier-only', teciApiEnabled: false } });
});
