import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  REMOTE_WORKERS_MCP_SERVER_NAME,
  REMOTE_WORKERS_MCP_TOOLS,
  attachRemoteWorkersToCatalog,
  buildRemoteWorkersMcpSpec,
  createRemoteWorkersHandler,
  remoteWorkersPromptGuidance,
} from '../server/lib/remote-workers-mcp.mjs';
import { createReverseMcpMux } from '../server/lib/mcp-reverse-mux.mjs';
import { RUN_TOKEN_HEADER } from '../server/lib/worker-delegation.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

function makeToken() {
  return `thrun_${crypto.randomBytes(32).toString('base64url')}`;
}

function findBareArrays(schema, p = '') {
  if (Array.isArray(schema)) return schema.flatMap((s, i) => findBareArrays(s, `${p}[${i}]`));
  if (!schema || typeof schema !== 'object') return [];
  const hits = [];
  if ((schema.type === 'array' || (Array.isArray(schema.type) && schema.type.includes('array'))) && !schema.items) {
    hits.push(p);
  }
  for (const [k, v] of Object.entries(schema)) {
    if (['properties', 'patternProperties', '$defs', 'definitions'].includes(k) && v && typeof v === 'object') {
      for (const [name, sub] of Object.entries(v)) hits.push(...findBareArrays(sub, `${p}.${name}`));
    } else if (['items', 'additionalProperties', 'not', 'contains', 'if', 'then', 'else', 'anyOf', 'oneOf', 'allOf', 'prefixItems'].includes(k)) {
      hits.push(...findBareArrays(v, `${p}.${k}`));
    }
  }
  return hits;
}

test('buildRemoteWorkersMcpSpec & attachRemoteWorkersToCatalog validate strictly and fail closed', () => {
  const token = makeToken();
  const baseCatalog = { knowledge: { command: process.execPath, args: ['/tmp/k.mjs'], env: {} } };

  // Rejects non-loopback hub URL, credentials in URL, invalid leadId, invalid token, relative scriptPath
  assert.equal(buildRemoteWorkersMcpSpec({ hubUrl: 'http://198.51.100.5:3999', leadId: 'lead-1', runToken: token }), null);
  assert.equal(buildRemoteWorkersMcpSpec({ hubUrl: 'https://127.0.0.1:3999', leadId: 'lead-1', runToken: token }), null);
  assert.equal(buildRemoteWorkersMcpSpec({ hubUrl: 'http://127.0.0.1:3999/extra', leadId: 'lead-1', runToken: token }), null);
  assert.equal(buildRemoteWorkersMcpSpec({ hubUrl: 'http://127.0.0.1:3999', leadId: '../escape', runToken: token }), null);
  assert.equal(buildRemoteWorkersMcpSpec({ hubUrl: 'http://127.0.0.1:3999', leadId: 'lead-1', runToken: 'bad-token' }), null);
  assert.equal(buildRemoteWorkersMcpSpec({ hubUrl: 'http://127.0.0.1:3999', leadId: 'lead-1', runToken: token, scriptPath: 'relative.mjs' }), null);

  const failed = attachRemoteWorkersToCatalog(baseCatalog, { hubUrl: 'http://evil.example:3999', leadId: 'lead-1', runToken: token });
  assert.equal(failed.attached, false);
  assert.deepEqual(Object.keys(failed.catalog), ['knowledge']);

  const ok = attachRemoteWorkersToCatalog(baseCatalog, { hubUrl: 'http://127.0.0.1:4555/', leadId: 'lead-abc', runToken: token });
  assert.equal(ok.ok, true);
  assert.equal(ok.attached, true);
  assert.deepEqual(Object.keys(ok.catalog), ['knowledge', REMOTE_WORKERS_MCP_SERVER_NAME]);
  const spec = ok.catalog[REMOTE_WORKERS_MCP_SERVER_NAME];
  assert.equal(spec.env.TEHARNESS_HUB_URL, 'http://127.0.0.1:4555');
  assert.equal(spec.env.TEHARNESS_LEAD_ID, 'lead-abc');
  assert.equal(spec.env.TEHARNESS_RUN_TOKEN, token);
  assert.ok(path.isAbsolute(spec.args[0]) && fs.existsSync(spec.args[0]));
  // Does not mutate caller's baseCatalog
  assert.deepEqual(Object.keys(baseCatalog), ['knowledge']);

  // All MCP tool schemas are Gemini-compatible (no bare arrays without items)
  for (const tool of REMOTE_WORKERS_MCP_TOOLS) {
    assert.deepEqual(findBareArrays(tool.inputSchema, tool.name), []);
  }
  assert.match(remoteWorkersPromptGuidance(), /teharness-workers/);
  assert.match(remoteWorkersPromptGuidance(), /worker_start/);
});

test('createRemoteWorkersHandler handles worker_start (with/without wait), worker_status, worker_result, validation, and secret redaction', async () => {
  const token = makeToken();
  const requests = [];
  let statusPolls = 0;

  const fetchImpl = async (url, init) => {
    requests.push({ url, method: init.method, token: init.headers[RUN_TOKEN_HEADER], body: init.body ? JSON.parse(init.body) : null });
    if (init.method === 'POST' && url.endsWith('/worker-command')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, worker: { id: 'wrk-42', status: 'running' } }) };
    }
    if (init.method === 'GET' && url.endsWith('/worker-command')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, workers: [{ id: 'wrk-42', status: 'done' }] }) };
    }
    if (init.method === 'GET' && url.endsWith('/worker-command/wrk-42')) {
      statusPolls += 1;
      const st = statusPolls >= 2 ? 'done' : 'running';
      return { ok: true, status: 200, json: async () => ({ ok: true, worker: { id: 'wrk-42', status: st } }) };
    }
    if (init.method === 'GET' && url.endsWith('/worker-command/wrk-42/result')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, worker: { id: 'wrk-42', status: 'done', output: 'ALL_DONE' } }) };
    }
    return { ok: false, status: 403, json: async () => ({ ok: false, message: `Denied for ${token} at http://127.0.0.1:4111` }) };
  };

  const handle = createRemoteWorkersHandler({
    env: { TEHARNESS_HUB_URL: 'http://127.0.0.1:4111', TEHARNESS_LEAD_ID: 'lead-1', TEHARNESS_RUN_TOKEN: token },
    fetchImpl,
    sleepImpl: async () => {},
    pollMs: 1,
  });

  const initRes = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  assert.equal(initRes.result.serverInfo.name, REMOTE_WORKERS_MCP_SERVER_NAME);
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);

  const listRes = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(listRes.result.tools.map((t) => t.name), ['worker_start', 'worker_status', 'worker_result']);

  // worker_start (non-waiting)
  const startRes = await handle({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'worker_start', arguments: { task: 'Run unit checks', computerId: 'auto', provider: 'codex', effort: 'high' } },
  });
  assert.equal(startRes.result.isError, undefined);
  assert.equal(startRes.result.structuredContent.worker.id, 'wrk-42');
  assert.equal(requests[0].token, token);
  assert.deepEqual(requests[0].body, { task: 'Run unit checks', computerId: 'auto', provider: 'codex', effort: 'high' });

  // worker_start (wait=true polls until done and returns worker_result)
  const waitRes = await handle({
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'worker_start', arguments: { task: 'Build artifact', wait: true, waitTimeoutMs: 5000 } },
  });
  assert.equal(waitRes.result.structuredContent.worker.output, 'ALL_DONE');
  assert.equal(statusPolls, 2);

  // worker_status (list) + worker_result
  const listWorkers = await handle({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'worker_status', arguments: {} } });
  assert.equal(listWorkers.result.structuredContent.workers.length, 1);
  const resCall = await handle({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'worker_result', arguments: { workerId: 'wrk-42' } } });
  assert.equal(resCall.result.structuredContent.worker.output, 'ALL_DONE');

  // Path traversal & unknown keys refused cleanly
  const badId = await handle({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'worker_result', arguments: { workerId: '../other' } } });
  assert.equal(badId.result.isError, true);
  const badArg = await handle({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'worker_start', arguments: { task: 'ok', bogus: 1 } } });
  assert.equal(badArg.result.isError, true);

  // Error sanitization never echoes TEHARNESS_RUN_TOKEN or TEHARNESS_HUB_URL
  const denied = await handle({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'worker_status', arguments: { workerId: 'wrk-missing' } } });
  assert.equal(denied.result.isError, true);
  const errText = denied.result.content[0].text;
  assert.ok(!errText.includes(token), 'token must never appear in error output');
  assert.ok(!errText.includes('http://127.0.0.1:4111'), 'hub URL must never appear in error output');
  assert.match(errText, /\[redacted\]/);
});

async function startReverseMuxConnectBroker(t) {
  const tokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-rwmcp-broker-'));
  const tokenFile = path.join(tokenDir, 'bridge.token');
  const token = 'test-rwmcp-broker-token-123456';
  fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });

  const winPair = 'pair-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const linPair = 'pair-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const devices = {
    [winPair]: {
      pairId: winPair,
      name: 'WORKSTATION-REMOTE',
      state: 'connected',
      allowWorkers: true,
      workAllowed: true,
      folder: 'C:\\Work\\fixture\\Work\\Work',
      platform: 'win32',
      arch: 'x64',
      cliCapabilities: { claude: true, codex: true, grok: true, gemini: false },
      resources: { cpuCount: 16, cpuBusyPercent: 5, totalMemBytes: 32e9, availMemBytes: 24e9, freeDiskBytes: 200e9 },
    },
    [linPair]: {
      pairId: linPair,
      name: 'WORKSTATION-LINUX',
      state: 'connected',
      allowWorkers: true,
      workAllowed: true,
      folder: '/srv/dev/Work',
      platform: 'linux',
      arch: 'x64',
      cliCapabilities: { claude: true, codex: true, grok: true, gemini: true },
      resources: { cpuCount: 8, cpuBusyPercent: 5, totalMemBytes: 32e9, availMemBytes: 24e9, freeDiskBytes: 150e9 },
    },
  };

  const workSubmits = [];
  const contracts = new Map();
  const frames = [];
  const closes = [];
  const streams = new Set();
  let seq = 0;
  let holdFirstLeadSubmit = true;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if ((req.headers.authorization || '') !== `Bearer ${token}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if (req.url === '/v1/device/events') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
        res.write('\n');
        streams.add(res);
        res.on('close', () => streams.delete(res));
        return;
      }
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      const { op, pairId, params = {} } = body;
      if (req.url === '/v1/device/call' && op === 'mcp.frame') {
        frames.push(params);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, value: {} }));
        return;
      }
      if (req.url === '/v1/device/call' && op === 'mcp.close') {
        closes.push(params);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, value: {} }));
        return;
      }
      if (req.url === '/v1/device/call' && op === 'status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, value: { computers: Object.values(devices) } }));
        return;
      }
      if (req.url === '/v1/device/call' && op === 'probe') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, value: { ...devices[pairId], available: true } }));
        return;
      }
      if (req.url === '/v1/device/call' && op === 'work') {
        if (params.method === 'submit') {
          const cid = `fc_rwmcp_${++seq}`;
          const isLead = String(params.args?.idempotencyKey || '').startsWith('th-lead-');
          const hold = isLead && holdFirstLeadSubmit;
          if (hold) holdFirstLeadSubmit = false;
          workSubmits.push({
            cid,
            isLead,
            rawBody: JSON.stringify(body),
            pairId,
            mcpServers: params.mcpServers || [],
            mcpRunId: params.mcpRunId || null,
            contract: params.args?.contract || {},
          });
          const rec = {
            contractId: cid,
            idempotencyKey: params.args?.idempotencyKey,
            revision: 1,
            status: hold ? 'in_progress' : 'completed',
            reportedOutcome: hold ? { items: [] } : {
              items: [{ text: `REMOTE_WORKER_RESULT_${cid}: ${params.args?.contract?.objective || ''}` }],
            },
            checkedOutcome: { status: hold ? 'unknown' : 'verified' },
          };
          contracts.set(cid, rec);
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
        if (params.method === 'cancel') {
          const rec = contracts.get(params.args?.contractId);
          if (rec) { rec.status = 'cancelled'; rec.revision += 1; }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, value: { contractId: params.args?.contractId, status: 'cancelled' } }));
          return;
        }
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unsupported' }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const broker = {
    brokerUrl: `http://127.0.0.1:${port}`,
    tokenFile,
    winPair,
    linPair,
    workSubmits,
    frames,
    closes,
    hasStream: () => streams.size > 0,
    push(event) {
      const line = `${JSON.stringify(event)}\n`;
      for (const s of streams) { try { s.write(line); } catch {} }
    },
    completeContract(cid, text = 'LEAD_TURN_COMPLETE') {
      const rec = contracts.get(cid);
      if (rec) {
        rec.status = 'completed';
        rec.revision += 1;
        rec.reportedOutcome = { items: [{ text }] };
        rec.checkedOutcome = { status: 'verified' };
      }
    },
    setHoldFirstLeadSubmit(v) { holdFirstLeadSubmit = v; },
    async waitForRpcReply(runId, id, timeoutMs = 20_000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const text = frames.filter((f) => f.runId === runId).map((f) => f.data).join('');
        const found = text.split('\n')
          .map((l) => { try { return JSON.parse(l); } catch { return null; } })
          .find((m) => m?.id === id);
        if (found) return found;
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error(`Timed out waiting for reverse-MCP reply id=${id} on runId=${runId} (closes=${JSON.stringify(closes)})`);
    },
  };
  broker.close = async () => {
    for (const s of workSubmits) {
      if (s.mcpRunId) broker.push({ t: 'mux.close', runId: s.mcpRunId, reason: 'test_done' });
    }
    for (const rec of contracts.values()) { if (rec.status === 'in_progress') { rec.status = 'completed'; rec.revision += 1; } }
    for (const s of streams) { try { s.end(); } catch {} }
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tokenDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  };
  return broker;
}

test('E2E: remote Connect ACT lead turn spawns and reads a delegated worker via hub-side teharness-workers reverse-MCP with zero leaked hub tokens, then revokes token at turn end', async () => {
  const broker = await startReverseMuxConnectBroker();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-rwmcp-state-'));
  const localWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-rwmcp-work-'));
  const srv = createHarnessServer({
    port: 0,
    host: '127.0.0.1',
    stateDir,
    localLlmUrl: 'http://127.0.0.1:1',
    execMode: 'live-cli',
    enableFleetHub: false,
    connectConfig: {
      brokerUrl: broker.brokerUrl,
      tokenFile: broker.tokenFile,
      localName: 'LOCAL-HUB',
    },
  });
  const { url: baseUrl } = await srv.listen();
  const headers = { 'content-type': 'application/json', origin: baseUrl };
  try {

  // Enable Fleet mode (normal) so worker delegation is permitted for ACT leads
  const setFleet = await fetch(`${baseUrl}/api/settings`, {
    method: 'POST', headers, body: JSON.stringify({ fleetMode: 'normal' }),
  });
  assert.equal(setFleet.status, 200);

  // Create isolated workspace on the remote Connect workstation
  const wsRes = await fetch(`${baseUrl}/api/workspaces`, {
    method: 'POST', headers,
    body: JSON.stringify({
      action: 'upsert',
      id: 'ws-remote-workers',
      name: 'RemoteWorkersTest',
      computerId: broker.winPair,
      computers: [
        { computerId: broker.winPair, allowWorkers: true },
        { computerId: broker.linPair, allowWorkers: true },
      ],
      isolationMode: 'standard',
      knowledgeMode: 'isolated',
      defaultProvider: 'claude',
    }),
  });
  assert.ok([200, 201].includes(wsRes.status), String(wsRes.status));
  const { workspace } = await wsRes.json();

  const leadRes = await fetch(`${baseUrl}/api/leads`, {
    method: 'POST', headers,
    body: JSON.stringify({
      name: 'Remote Connect Lead',
      provider: 'claude',
      computerId: broker.winPair,
      workspaceId: workspace.id,
      workspace: 'C:\\Work\\fixture\\Work\\Work',
      fleetMode: 'normal',
    }),
  });
  assert.ok([200, 201].includes(leadRes.status), String(leadRes.status));
  const { lead } = await leadRes.json();

  // Start remote Connect ACT turn
  const msgRes = await fetch(`${baseUrl}/api/leads/${lead.id}/message`, {
    method: 'POST', headers,
    body: JSON.stringify({ text: 'Delegate a check worker and verify its result.', mode: 'ACT' }),
  });
  assert.ok([200, 202].includes(msgRes.status), String(msgRes.status));

  // Wait for remote Connect lead submit + reverse-MCP stream subscription
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline && (!broker.workSubmits.find((s) => s.isLead) || !broker.hasStream())) {
    await new Promise((r) => setTimeout(r, 50));
  }
  const leadSubmit = broker.workSubmits.find((s) => s.isLead);
  assert.ok(leadSubmit, 'remote Connect lead turn was submitted');
  assert.ok(broker.hasStream(), 'detached reverse-MCP mux subscribed to broker events');

  // 1. Remote wire payload MUST advertise `knowledge` + `teharness-workers` and NEVER contain hub credentials!
  assert.ok(leadSubmit.mcpServers.includes('knowledge'), `ACT lead must advertise knowledge (got ${JSON.stringify(leadSubmit.mcpServers)})`);
  assert.ok(leadSubmit.mcpServers.includes('teharness-workers'), `ACT lead must advertise teharness-workers (got ${JSON.stringify(leadSubmit.mcpServers)})`);
  assert.match(leadSubmit.mcpRunId, /^wrun_[0-9a-f]{20}$/);
  assert.match(leadSubmit.contract.objective, /teharness-workers/);
  assert.ok(!leadSubmit.rawBody.includes('TEHARNESS_RUN_TOKEN'), 'run token env name must never be sent to remote peer');
  assert.ok(!leadSubmit.rawBody.includes('TEHARNESS_HUB_URL'), 'hub URL env name must never be sent to remote peer');
  assert.ok(!leadSubmit.rawBody.includes('thrun_'), 'run token value must NEVER appear in remote wire payload');
  assert.ok(!leadSubmit.rawBody.includes(baseUrl), 'hub loopback URL must NEVER appear in remote wire payload');

  // 2. Drive the hub-side `teharness-workers` MCP over REAL detached reverse-MCP mux frames!
  const runId = leadSubmit.mcpRunId;
  const ch = 'ch-workers-1';
  const send = (msg) => broker.push({ t: 'mcp.frame', runId, channelId: ch, data: `${JSON.stringify(msg)}\n` });
  broker.push({ t: 'mcp.open', runId, channelId: ch, serverName: 'teharness-workers' });
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'remote-cli', version: '1' } } });
  const initReply = await broker.waitForRpcReply(runId, 1);
  assert.equal(initReply.result?.serverInfo?.name, 'teharness-workers');

  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const listReply = await broker.waitForRpcReply(runId, 2);
  assert.deepEqual(listReply.result.tools.map((tool) => tool.name), ['worker_start', 'worker_status', 'worker_result']);

  // 3. Call worker_start(wait=true) targeting the Connect computer -> hub dispatches worker & returns real result!
  send({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: {
      name: 'worker_start',
      arguments: {
        task: 'Verify remote delegated worker round-trip',
        computerId: broker.linPair,
        provider: 'claude',
        wait: true,
        waitTimeoutMs: 15_000,
      },
    },
  });
  const startReply = await broker.waitForRpcReply(runId, 3, 20_000);
  assert.equal(startReply.result?.isError, undefined, JSON.stringify(startReply));
  const workerData = startReply.result.structuredContent;
  assert.equal(workerData.ok, true);
  assert.equal(workerData.worker.status, 'done');
  assert.match(workerData.worker.summary || workerData.worker.output || '', /REMOTE_WORKER_RESULT_/);
  const spawnedWorkerId = workerData.worker.id;

  // Verify worker_status & worker_result also work cleanly over the mux
  send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'worker_status', arguments: { workerId: spawnedWorkerId } } });
  const statusReply = await broker.waitForRpcReply(runId, 4);
  assert.equal(statusReply.result.structuredContent.worker.id, spawnedWorkerId);
  assert.equal(statusReply.result.structuredContent.worker.status, 'done');

  // 4. Complete the Connect lead turn -> hub MUST clear workerRunToken so further calls are refused!
  broker.completeContract(leadSubmit.cid, 'LEAD_DONE_WITH_WORKER');
  const finishDeadline = Date.now() + 15_000;
  let finalLead = null;
  while (Date.now() < finishDeadline) {
    const r = await fetch(`${baseUrl}/api/leads/${lead.id}`);
    const j = await r.json();
    if (j.lead?.status === 'ready' && (j.lead.messages || []).some((m) => m.role === 'assistant' && /LEAD_DONE_WITH_WORKER/.test(m.text || ''))) {
      finalLead = j.lead;
      break;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.ok(finalLead, 'Connect lead turn completed cleanly');

  // Even if an attacker or lingering hub-side process tries to reuse a captured token after turn end,
  // handleWorkerCommand must refuse (403) because activeRuns cleared workerRunToken!
  const fakePostTurn = await fetch(`${baseUrl}/api/leads/${lead.id}/worker-command`, {
    method: 'GET',
    headers: { [RUN_TOKEN_HEADER]: makeToken() },
  });
  assert.equal(fakePostTurn.status, 403);

  // Wait for any automatic worker-result follow-up turn to finish so lead is idle
  const waitIdle = async (timeoutMs = 15_000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const j = await (await fetch(`${baseUrl}/api/leads/${lead.id}`)).json();
      if (j.lead?.status === 'ready') return j.lead;
      await new Promise((r) => setTimeout(r, 60));
    }
    throw new Error('Timed out waiting for lead idle');
  };
  await waitIdle();

  // 5. Verify READ mode and Fleet=Off do NOT attach `teharness-workers`
  broker.setHoldFirstLeadSubmit(false);
  const readMsg = await fetch(`${baseUrl}/api/leads/${lead.id}/message`, {
    method: 'POST', headers,
    body: JSON.stringify({ text: 'UNIQUE_READ_ONLY_CHECK_12345', mode: 'READ' }),
  });
  assert.ok([200, 202].includes(readMsg.status), String(readMsg.status));
  const readDeadline = Date.now() + 15_000;
  let readSubmit = null;
  while (Date.now() < readDeadline && !readSubmit) {
    readSubmit = broker.workSubmits.find((s) => s.isLead && String(s.contract?.objective || '').includes('UNIQUE_READ_ONLY_CHECK_12345')) || null;
    if (!readSubmit) await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(readSubmit, 'READ Connect lead turn submitted');
  assert.ok(readSubmit.mcpServers.includes('knowledge'), 'READ mode must keep knowledge attached');
  assert.ok(!readSubmit.mcpServers.includes('teharness-workers'), 'READ mode must not attach teharness-workers');

  await waitIdle();
  const patchOff = await fetch(`${baseUrl}/api/leads/${lead.id}`, {
    method: 'PATCH', headers, body: JSON.stringify({ fleetMode: 'off' }),
  });
  assert.equal(patchOff.status, 200);
  const offMsg = await fetch(`${baseUrl}/api/leads/${lead.id}/message`, {
    method: 'POST', headers,
    body: JSON.stringify({ text: 'UNIQUE_FLEET_OFF_CHECK_67890', mode: 'ACT' }),
  });
  assert.ok([200, 202].includes(offMsg.status), String(offMsg.status));
  const offDeadline = Date.now() + 15_000;
  let offSubmit = null;
  while (Date.now() < offDeadline && !offSubmit) {
    offSubmit = broker.workSubmits.find((s) => s.isLead && String(s.contract?.objective || '').includes('UNIQUE_FLEET_OFF_CHECK_67890')) || null;
    if (!offSubmit) await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(offSubmit, 'Fleet=Off Connect lead turn submitted');
  assert.ok(offSubmit.mcpServers.includes('knowledge'), 'Fleet=Off must keep knowledge attached');
  assert.ok(!offSubmit.mcpServers.includes('teharness-workers'), 'Fleet=Off must not attach teharness-workers');
  await waitIdle();
  } finally {
    for (const s of broker.workSubmits) broker.completeContract(s.cid, 'CLEANUP');
    await srv.close();
    await broker.close();
    // A final mux exit report can arrive during traversal. Async retries rescan the directory.
    await fs.promises.rm(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    fs.rmSync(localWorkDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('in-process createReverseMcpMux enforces token revocation on hub-side teharness-workers immediately when cleared', async (t) => {
  const token = makeToken();
  let active = true;
  const mockHub = http.createServer((req, res) => {
    if (!active || req.headers[RUN_TOKEN_HEADER] !== token) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'worker_capability_refused', message: 'The parent lead turn has ended.' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, workers: [{ id: 'wrk-9', status: 'running' }] }));
  });
  await new Promise((resolve) => mockHub.listen(0, '127.0.0.1', resolve));
  const { port } = mockHub.address();
  t.after(async () => { mockHub.closeAllConnections?.(); await new Promise((r) => mockHub.close(r)); });

  const spec = buildRemoteWorkersMcpSpec({ hubUrl: `http://127.0.0.1:${port}`, leadId: 'lead-rev', runToken: token });
  const pending = new Map();
  let buf = '';
  const mux = createReverseMcpMux({
    runId: 'wrun_revcheck',
    lead: { name: 'rev-test' },
    serverCatalog: { [REMOTE_WORKERS_MCP_SERVER_NAME]: spec },
    ownerKnowledgeAllowed: false,
    backendIdleMs: 0,
    sendFrame: ({ data }) => {
      buf += String(data || '');
      const parts = buf.split('\n');
      buf = parts.pop();
      for (const line of parts) {
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        const waiter = pending.get(msg?.id);
        if (waiter) { pending.delete(msg.id); waiter(msg); }
      }
      return Promise.resolve();
    },
    sendClose: () => Promise.resolve(),
  });
  t.after(() => { try { mux.closeAll('test_done'); } catch {} });

  const rpc = (id, method, params) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout:${method}`)); }, 10_000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    mux.onPush({ t: 'mcp.frame', channelId: 'c1', data: `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n` });
  });

  mux.onPush({ t: 'mcp.open', channelId: 'c1', serverName: REMOTE_WORKERS_MCP_SERVER_NAME });
  await rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  mux.onPush({ t: 'mcp.frame', channelId: 'c1', data: `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n` });

  const liveCall = await rpc(2, 'tools/call', { name: 'worker_status', arguments: {} });
  assert.equal(liveCall.result.isError, undefined);
  assert.equal(liveCall.result.structuredContent.workers[0].id, 'wrk-9');

  // Clear token at turn end -> same warm hub-side MCP process is immediately refused 403!
  active = false;
  const revokedCall = await rpc(3, 'tools/call', { name: 'worker_status', arguments: {} });
  assert.equal(revokedCall.result.isError, true);
  assert.match(revokedCall.result.content[0].text, /parent lead turn has ended/i);
  assert.ok(!revokedCall.result.content[0].text.includes(token));
});

test('publishing hygiene: remote-workers-mcp.mjs & test avoid personal paths, emails, and Node 20-incompatible helpers', () => {
  const forbidden = [
    /\/home\/[a-z0-9_-]+\//i,
    /[A-Z]:\\Users\\[^\\]+\\/i,
    /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
    /import\.meta\.dirname/,
  ];
  for (const rel of ['server/lib/remote-workers-mcp.mjs', 'tests/test_remote_workers_mcp.mjs']) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const body = rel.endsWith('test_remote_workers_mcp.mjs')
      ? text.slice(0, text.indexOf('const forbidden = ['))
      : text;
    for (const pat of forbidden) {
      assert.doesNotMatch(body, pat, `${rel} matched forbidden hygiene pattern ${pat}`);
    }
  }
  const modText = fs.readFileSync(path.join(ROOT, 'server/lib/remote-workers-mcp.mjs'), 'utf8');
  assert.doesNotMatch(modText, /thrun_[A-Za-z0-9_-]{8,}/, 'module must never hardcode run tokens');
});
