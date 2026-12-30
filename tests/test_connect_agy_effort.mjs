// Regression tests for Antigravity/Gemini Connect model & effort alignment.
// Prevents `--model gemini-4-neon-xhigh --effort medium` conflicts on Connect peers
// while preserving exact suffixed seat ids required by Connect 2.1.25+ runtimes.
// Zero network / zero paid API calls (local loopback mock broker only).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  builtinCatalog,
  normalizeConnectLaunchModel,
  parseAgyModelEffortSuffix,
} from '../server/lib/model-catalog.mjs';
import { buildDriverLaunchSpec } from '../server/lib/engine-drivers.mjs';
import {
  createGuestWorkTransport,
  normalizeConnectWorkContract,
} from '../server/vendor/fleet/connected-computer/guest-connected-work.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';

const LEGACY_EFFORT_MAP = Object.freeze({
  none: 'low', minimal: 'low', low: 'low',
  standard: 'medium', medium: 'medium',
  high: 'high', xhigh: 'xhigh', max: 'max', ultra: 'max', unlimited: 'max',
});

// Mirrors both live remote Connect work-runtimes:
// 1. Legacy Connect runner (mapVendorEffort defaults missing vendorEffort -> 'medium', passes --model + --effort).
// 2. Connect 2.1.25+ runner (checks exact seat model id membership, skips --effort when model ends in suffix).
function simulateRemoteAgyValidation(contract, seatModels) {
  const model = String(contract?.model || '');
  assert.ok(seatModels.includes(model), `Connect 2.1.25+ requires exact seat model id; got ${model}`);
  // Legacy agent-runner mapVendorEffort:
  const rawEff = typeof contract?.vendorEffort === 'string' && LEGACY_EFFORT_MAP[contract.vendorEffort]
    ? contract.vendorEffort
    : (LEGACY_EFFORT_MAP[contract?.productEffort || contract?.userEffort || 'standard'] || 'medium');
  const legacyInferredEffort = rawEff || (/(?:^|-)(low|medium|high|xhigh|max)$/.exec(model)?.[1] ?? null);
  const modelSuffix = parseAgyModelEffortSuffix(model)?.effort || null;
  // Exact agy 1.5.25 validation rule:
  if (modelSuffix && legacyInferredEffort && modelSuffix !== legacyInferredEffort) {
    return {
      ok: false,
      error: `error: invalid model selection (--model "${model}" --effort "${legacyInferredEffort}"): --model ${model} conflicts with --effort=${legacyInferredEffort}`,
    };
  }
  const modernArgs = ['--model', model];
  if (rawEff && !modelSuffix) modernArgs.push('--effort', rawEff);
  const legacyArgs = ['--model', model, ...(legacyInferredEffort ? ['--effort', legacyInferredEffort] : [])];
  return { ok: true, modernArgs, legacyArgs };
}

test('normalizeConnectLaunchModel emits exact suffixed agy seat id AND matching effort', () => {
  const cat = builtinCatalog();
  assert.deepEqual(
    normalizeConnectLaunchModel(cat, 'antigravity', 'gemini-4-neon', 'xhigh'),
    { model: 'gemini-4-neon-xhigh', effort: 'xhigh' },
  );
  assert.deepEqual(
    normalizeConnectLaunchModel(cat, 'antigravity', 'gemini-4-neon', 'low'),
    { model: 'gemini-4-neon-low', effort: 'low' },
  );
  assert.deepEqual(
    normalizeConnectLaunchModel(cat, 'antigravity', 'gemini-4-neon', 'medium'),
    { model: 'gemini-4-neon-medium', effort: 'medium' },
  );
  assert.deepEqual(
    normalizeConnectLaunchModel(cat, 'antigravity', 'gemini-4-neon', null),
    { model: 'gemini-4-neon-high', effort: 'high' },
  );
  // Pre-suffixed model id aligns effort with suffix (never null, never conflicting 'medium'/'low').
  assert.deepEqual(
    normalizeConnectLaunchModel(cat, 'antigravity', 'gemini-4-neon-xhigh', undefined),
    { model: 'gemini-4-neon-xhigh', effort: 'xhigh' },
  );
  assert.deepEqual(
    normalizeConnectLaunchModel(cat, 'antigravity', 'gemini-4-neon-xhigh', 'medium'),
    { model: 'gemini-4-neon-xhigh', effort: 'xhigh' },
  );
  assert.deepEqual(
    normalizeConnectLaunchModel(cat, 'antigravity', 'gemini-4-neon-xhigh', 'low'),
    { model: 'gemini-4-neon-xhigh', effort: 'xhigh' },
  );
  // Effort unsupported by gemini-4-carbon (only low/medium/high) falls back to model default 'high'.
  assert.deepEqual(
    normalizeConnectLaunchModel(cat, 'antigravity', 'gemini-4-carbon', 'xhigh'),
    { model: 'gemini-4-carbon-high', effort: 'high' },
  );
  // Orchestrator models reject --effort entirely.
  assert.deepEqual(
    normalizeConnectLaunchModel(cat, 'antigravity', 'gemini-pro-orchestrator-neon', 'xhigh'),
    { model: 'gemini-pro-orchestrator-neon', effort: null },
  );
  // Alias 'gemini' behaves identically to 'antigravity'.
  assert.deepEqual(
    normalizeConnectLaunchModel(cat, 'gemini', 'gemini-4-neon', 'xhigh'),
    { model: 'gemini-4-neon-xhigh', effort: 'xhigh' },
  );
  // Non-Antigravity providers pass through cleanly unchanged.
  assert.deepEqual(
    normalizeConnectLaunchModel(cat, 'claude', 'claude-opus-5-5', 'xhigh'),
    { model: 'claude-opus-5-5', effort: 'xhigh' },
  );
  assert.deepEqual(
    normalizeConnectLaunchModel(cat, 'codex', 'gpt-6.2-sol', 'xhigh'),
    { model: 'gpt-6.2-sol', effort: 'xhigh' },
  );
});

test('buildDriverLaunchSpec omits --effort for suffixed agy models and orchestrator models', () => {
  const suffixed = buildDriverLaunchSpec('antigravity', { model: 'gemini-4-neon-xhigh', effort: 'medium' });
  assert.equal(suffixed.args.includes('--effort'), false);
  assert.equal(suffixed.args[suffixed.args.indexOf('--model') + 1], 'gemini-4-neon-xhigh');

  const unsuffixed = buildDriverLaunchSpec('antigravity', { model: 'gemini-4-neon', effort: 'xhigh' });
  assert.equal(unsuffixed.args[unsuffixed.args.indexOf('--model') + 1], 'gemini-4-neon');
  assert.equal(unsuffixed.args[unsuffixed.args.indexOf('--effort') + 1], 'xhigh');

  const orch = buildDriverLaunchSpec('antigravity', { model: 'gemini-pro-orchestrator-neon', effort: 'high' });
  assert.equal(orch.args.includes('--effort'), false);
  assert.equal(orch.args[orch.args.indexOf('--model') + 1], 'gemini-pro-orchestrator-neon');
});

test('normalizeConnectWorkContract repairs missing/conflicting vendorEffort without mutating input', () => {
  const missingEff = Object.freeze({ provider: 'gemini', model: 'gemini-4-neon-xhigh', objective: 'test' });
  const fixed1 = normalizeConnectWorkContract(missingEff);
  assert.notEqual(fixed1, missingEff);
  assert.equal(fixed1.model, 'gemini-4-neon-xhigh');
  assert.equal(fixed1.vendorEffort, 'xhigh');

  const conflictEff = Object.freeze({ provider: 'gemini', model: 'gemini-4-neon-xhigh', vendorEffort: 'medium', objective: 'test' });
  const fixed2 = normalizeConnectWorkContract(conflictEff);
  assert.equal(fixed2.model, 'gemini-4-neon-xhigh');
  assert.equal(fixed2.vendorEffort, 'xhigh');

  const bareModel = Object.freeze({ provider: 'gemini', model: 'gemini-4-neon', vendorEffort: 'xhigh', objective: 'test' });
  const fixed3 = normalizeConnectWorkContract(bareModel);
  assert.equal(fixed3.model, 'gemini-4-neon-xhigh');
  assert.equal(fixed3.vendorEffort, 'xhigh');

  const protoModel = Object.freeze({ provider: 'antigravity', model: 'toString', vendorEffort: 'high', objective: 'test' });
  assert.equal(normalizeConnectWorkContract(protoModel), protoModel);

  const orch = Object.freeze({ provider: 'gemini', model: 'gemini-pro-orchestrator-neon', vendorEffort: 'medium', objective: 'test' });
  const fixed4 = normalizeConnectWorkContract(orch);
  assert.equal(fixed4.model, 'gemini-pro-orchestrator-neon');
  assert.equal(Object.hasOwn(fixed4, 'vendorEffort'), false);

  const alreadyValid = Object.freeze({ provider: 'gemini', model: 'gemini-4-neon-xhigh', vendorEffort: 'xhigh', objective: 'test' });
  assert.equal(normalizeConnectWorkContract(alreadyValid), alreadyValid);

  const seatModels = ['gemini-4-neon-xhigh', 'gemini-4-neon-high', 'gemini-4-neon-medium', 'gemini-4-neon-low'];
  for (const c of [fixed1, fixed2, fixed3]) {
    const check = simulateRemoteAgyValidation(c, seatModels);
    assert.equal(check.ok, true, check.error);
  }
});

test('guest-connected-work submit normalizes outbound gemini contracts before broker RPC', async (t) => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const parsed = body ? JSON.parse(body) : {};
      seen.push(parsed);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, contract: { contractId: 'fc_norm_1', status: 'completed' } }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const port = server.address().port;
  const pairId = 'pair-11112222333344445555666677778888';
  const transport = createGuestWorkTransport({
    brokerUrl: `http://127.0.0.1:${port}`,
    token: 'test-token',
    accountId: 'acc_test',
    spaceId: 'ws_test',
  });
  await transport.call(pairId, 'submit', {
    idempotencyKey: 'k-norm-1',
    contract: { provider: 'gemini', model: 'gemini-4-neon-xhigh', objective: 'Check model effort' },
  }, { mcpRunId: null, knowledgePolicy: 'notice' });

  assert.equal(seen.length, 1);
  assert.equal(seen[0].params.args.contract.model, 'gemini-4-neon-xhigh');
  assert.equal(seen[0].params.args.contract.vendorEffort, 'xhigh');
});

test('hub: Connect direct Antigravity lead (gemini-4-neon xhigh) and Connect workers emit non-conflicting vendorEffort with zero failover', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-agy-effort-hub-'));
  const tokenFile = path.join(stateDir, 'connect.token');
  const brokerToken = 'test-connect-broker-token-agy';
  fs.writeFileSync(tokenFile, brokerToken + '\n', { mode: 0o600 });

  const linuxPair = 'pair-11112222333344445555666677778888';
  const seatModels = [
    'gemini-4-neon-xhigh',
    'gemini-4-neon-high',
    'gemini-4-neon-medium',
    'gemini-4-neon-low',
    'gemini-4-carbon-high',
    'gemini-4-carbon-medium',
    'gemini-4-carbon-low',
  ];
  const submittedContracts = [];
  const contracts = new Map();
  const openStreams = new Set();
  let seq = 0;

  const device = {
    pairId: linuxPair,
    name: 'Linux-Workstation-01',
    state: 'connected',
    allowWorkers: true,
    workAllowed: true,
    folder: '/srv/dev/Work',
    platform: 'linux',
    arch: 'x64',
    cliCapabilities: { claude: true, codex: true, grok: true, gemini: true },
    resources: { cpuCount: 16, cpuBusyPercent: 10, totalMemBytes: 32e9, availMemBytes: 20e9, freeDiskBytes: 150e9 },
  };

  const broker = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if ((req.headers.authorization || '') !== `Bearer ${brokerToken}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      const { op, pairId, params = {} } = body;
      if (req.url === '/v1/device/events') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write('\n');
        openStreams.add(res);
        return;
      }
      if (req.url === '/v1/device/call') {
        if (op === 'mcp.frame' || op === 'mcp.close') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, value: {} }));
          return;
        }
        if (op === 'status') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, value: { computers: [device] } }));
          return;
        }
        if (op === 'probe') {
          if (pairId !== linuxPair) {
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'device_not_found' }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, value: { ...device, available: true } }));
          return;
        }
        if (op === 'work') {
          if (params.method === 'submit') {
            const c = params.args?.contract || {};
            submittedContracts.push(structuredClone(c));
            const cid = `fc_agy_${++seq}`;
            if (c.provider === 'gemini') {
              const verdict = simulateRemoteAgyValidation(c, seatModels);
              if (!verdict.ok) {
                const failedRec = {
                  contractId: cid,
                  idempotencyKey: params.args?.idempotencyKey,
                  revision: 1,
                  status: 'paused',
                  failure: { code: 'cli_worker_failed', message: verdict.error },
                  reportedOutcome: { items: [] },
                  checkedOutcome: { status: 'failed' },
                };
                contracts.set(cid, failedRec);
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ ok: true, value: { disposition: 'submitted', contract: { contractId: cid, status: 'in_progress', revision: 1 } } }));
                return;
              }
            }
            const okRec = {
              contractId: cid,
              idempotencyKey: params.args?.idempotencyKey,
              revision: 1,
              status: 'completed',
              failure: null,
              reportedOutcome: {
                items: [{
                  text: `CONNECT_AGY_OK prov=${c.provider} model=${c.model || ''} effort=${c.vendorEffort || ''}`,
                }],
              },
              checkedOutcome: { status: 'verified' },
            };
            contracts.set(cid, okRec);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, value: { disposition: 'submitted', contract: { contractId: cid, status: 'in_progress', revision: 1 } } }));
            return;
          }
          if (params.method === 'inspect') {
            const rec = contracts.get(params.args?.contractId);
            if (!rec) {
              res.writeHead(404, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ ok: false, error: 'FLEET_V5_CONTRACT_NOT_FOUND' }));
              return;
            }
            rec.revision += 1;
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, value: rec }));
            return;
          }
          if (params.method === 'events') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, value: { events: [] } }));
            return;
          }
          if (params.method === 'cancel') {
            const rec = contracts.get(params.args?.contractId);
            if (rec) {
              rec.status = 'cancelled';
              rec.revision += 1;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, value: { ok: true } }));
            return;
          }
        }
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unsupported' }));
    });
  });

  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  const brokerPort = broker.address().port;
  let srv = null;
  t.after(async () => {
    if (srv) await srv.close();
    for (const r of openStreams) { try { r.end(); } catch {} }
    broker.closeAllConnections?.();
    await new Promise((resolve) => broker.close(resolve));
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  srv = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    localLlmUrl: 'http://127.0.0.1:1',
    execMode: 'live-cli',
    enableFleetHub: false,
    remoteKnowledgePolicy: 'notice',
    connectConfig: {
      brokerUrl: `http://127.0.0.1:${brokerPort}`,
      tokenFile,
      localName: 'LOCAL-HOST',
    },
  });
  const { url: baseUrl } = await srv.listen();
  const headers = { 'content-type': 'application/json', origin: baseUrl };

  // Create Connect workspace targeting Linux workstation with antigravity / gemini-4-neon.
  const wsRes = await fetch(`${baseUrl}/api/workspaces`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      action: 'upsert',
      id: 'ws-linux-workstation',
      name: 'LinuxWorkstation',
      computerId: linuxPair,
      computers: [{ computerId: linuxPair, allowWorkers: true }],
      isolationMode: 'standard',
      knowledgeMode: 'host',
      isolatedVault: false,
      defaultProvider: 'antigravity',
      defaultModel: 'gemini-4-neon',
    }),
  });
  assert.equal(wsRes.status, 200, await wsRes.clone().text());

  // 1. Spawn an Antigravity lead with effort: xhigh (exact live Connect bug scenario).
  const spawnRes = await fetch(`${baseUrl}/api/leads`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: 'Agy Connect Lead',
      workspaceId: 'ws-linux-workstation',
      computerId: linuxPair,
      provider: 'antigravity',
      model: 'gemini-4-neon',
      effort: 'xhigh',
      parallelism: 'normal',
    }),
  });
  assert.equal(spawnRes.status, 201, await spawnRes.clone().text());
  const leadId = (await spawnRes.json()).lead.id;

  // Send a direct lead turn over Connect: must succeed on gemini without failover to codex!
  const msgRes = await fetch(`${baseUrl}/api/leads/${leadId}/message`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ text: 'Check release status' }),
  });
  assert.equal(msgRes.status, 200, await msgRes.clone().text());

  let leadState = null;
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    const st = await (await fetch(`${baseUrl}/api/leads/${leadId}`)).json();
    const assistants = (st.lead?.messages || []).filter((m) => m.role === 'assistant');
    if (st.lead?.status === 'ready' && assistants.length >= 2 && assistants.at(-1)?.text) {
      leadState = st.lead;
      break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(leadState, 'Expected Connect direct Antigravity lead turn to finish');
  const lastAssistant = leadState.messages.filter((m) => m.role === 'assistant').at(-1);
  assert.match(lastAssistant.text, /CONNECT_AGY_OK prov=gemini model=gemini-4-neon-xhigh effort=xhigh/);
  assert.equal(submittedContracts.length, 1, 'Expected exactly 1 Connect submit with zero failover');
  assert.equal(submittedContracts[0].provider, 'gemini');
  assert.equal(submittedContracts[0].model, 'gemini-4-neon-xhigh');
  assert.equal(submittedContracts[0].vendorEffort, 'xhigh');

  // 2. Dispatch Connect worker with pre-suffixed model and omitted effort (must NOT default to medium/low).
  const w1Res = await fetch(`${baseUrl}/api/leads/${leadId}/dispatch-worker`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      title: 'Pre-suffixed Agy Worker',
      objective: 'Verify pre-suffixed antigravity model on Connect',
      computerId: linuxPair,
      provider: 'antigravity',
      model: 'gemini-4-neon-xhigh',
      mode: 'READ',
    }),
  });
  assert.equal(w1Res.status, 201, await w1Res.clone().text());
  const w1Deadline = Date.now() + 10_000;
  while (Date.now() < w1Deadline && submittedContracts.length < 2) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(submittedContracts.length, 2, 'Expected Connect worker 1 submit');
  assert.equal(submittedContracts[1].provider, 'gemini');
  assert.equal(submittedContracts[1].model, 'gemini-4-neon-xhigh');
  assert.equal(submittedContracts[1].vendorEffort, 'xhigh');

  // 3. Dispatch Connect worker with base model + explicit effort (must pair suffixed model with matching vendorEffort).
  const w2Res = await fetch(`${baseUrl}/api/leads/${leadId}/dispatch-worker`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      title: 'Base Agy Worker',
      objective: 'Verify base antigravity model with explicit medium effort',
      computerId: linuxPair,
      provider: 'antigravity',
      model: 'gemini-4-carbon',
      effort: 'medium',
      mode: 'READ',
    }),
  });
  assert.equal(w2Res.status, 201, await w2Res.clone().text());
  const w2Deadline = Date.now() + 10_000;
  while (Date.now() < w2Deadline && submittedContracts.length < 3) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(submittedContracts.length, 3, 'Expected Connect worker 2 submit');
  assert.equal(submittedContracts[2].provider, 'gemini');
  assert.equal(submittedContracts[2].model, 'gemini-4-carbon-medium');
  assert.equal(submittedContracts[2].vendorEffort, 'medium');
});
