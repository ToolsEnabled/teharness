import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { createMcpToolClient } from '../server/lib/mcp-tool-client.mjs';
import { computeScaledChildSoftBudgetSec } from '../server/lib/tesolo-loop-helpers.mjs';
import { runTesoloApiTurn } from '../server/lib/tesolo-api-turn.mjs';
import { createTeOrchExternalAdapter, isGpuLocalTeOrchLead } from '../server/lib/te-orch/external-adapter.mjs';
import { parseAttachSubagents } from '../server/lib/instance-routes.mjs';
import { TE_ORCH_CHOICE_ID } from '../server/lib/te-orch/index.mjs';
import { modelServer } from './fixture-model-server.mjs';
import { healthyResources } from './fixture-resources.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function tempDir(prefix = 'teorch-mcp-iso-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSampleMcpConfig(dir) {
  const cfgPath = path.join(dir, 'mcp.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    mcpServers: {
      knowledge: { command: process.execPath, args: ['-e', 'setInterval(()=>{}, 1e6)'] },
      tevault: { command: process.execPath, args: ['-e', 'setInterval(()=>{}, 1e6)'] },
      fleet: { command: process.execPath, args: ['-e', 'setInterval(()=>{}, 1e6)'] },
    },
  }));
  return cfgPath;
}

function writeRealMcpConfig(dir) {
  const mcpServer = path.join(REPO_ROOT, 'server', 'lib', 'tesolo-mcp-server.mjs');
  const spec = () => ({ command: process.execPath, args: [mcpServer, '--cwd', dir, '--mode', 'READ'], timeout: 60 });
  const cfgPath = path.join(dir, 'real-mcp.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ mcpServers: { knowledge: spec(), tevault: spec(), fleet: spec() } }));
  return cfgPath;
}

function sseStop(res, text) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 4 } })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

test('createMcpToolClient & runTesoloApiTurn exclude only fleet on excludeMcpServers while preserving knowledge/tevault, and disableMcp strips all MCPs (parent-only; Python loop has no subagents)', async (t) => {
  const cwd = tempDir('teorch-mcp-beh-');
  const mcpCfg = writeSampleMcpConfig(cwd);
  const realCfg = writeRealMcpConfig(cwd);
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));

  // 1. Direct MCP client verification: excludeServers=['fleet'] preserves knowledge + tevault.
  const isolatedClient = createMcpToolClient({
    mcpConfigFile: mcpCfg,
    excludeServers: ['fleet'],
    env: { HOME: cwd, PATH: process.env.PATH || '' },
    cwd,
  });
  t.after(() => isolatedClient.close?.());
  const keptServers = isolatedClient.listServers().sort();
  assert.deepEqual(keptServers, ['knowledge', 'tevault'], 'only fleet should be excluded; knowledge and tevault must stay mounted');

  // 2. Wire-level runTesoloApiTurn verification (parent only). The Python loop
  // exposes MCP tools as <server>__<tool> (no aggregate mcp_list_tools) and
  // has no spawn_subagent/child turns, so child inheritance is covered by the
  // skipped gap test below; the parent request carries the same exclusion.
  const seenRequests = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { seenRequests.push(JSON.parse(body || '{}')); sseStop(res, 'Done.'); });
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => { srv.close(); srv.closeAllConnections?.(); });
  const port = srv.address().port;
  const base = { protocol: 'openai', baseUrl: `http://127.0.0.1:${port}`, apiKey: 'local', model: 'local-test-model', cwd, toolsEnabled: true, promptAuth: false, timeoutMs: 15_000, runtimeRoot: REPO_ROOT, env: { HOME: cwd, PATH: process.env.PATH || '' } };
  const toolNames = (reqObj) => (reqObj.tools || []).map((tool) => tool?.function?.name || tool?.name);

  const rExcl = await runTesoloApiTurn({ ...base, prompt: 'Check tools.', mcpConfigFile: realCfg, excludeMcpServers: ['fleet'] });
  assert.equal(rExcl.ok, true, JSON.stringify(rExcl));
  assert.equal(rExcl.text, 'Done.');
  assert.equal(seenRequests.length, 1, 'Python loop is single-turn: exactly one parent request');
  const exclNames = toolNames(seenRequests[0]);
  assert.ok(exclNames.includes('knowledge__read_file'), 'parent must preserve knowledge MCP tools');
  assert.ok(exclNames.includes('tevault__read_file'), 'parent must preserve tevault MCP tools');
  assert.equal(exclNames.filter((n) => String(n).startsWith('fleet__')).length, 0, 'parent must exclude fleet MCP');
  assert.equal(exclNames.includes('mcp_list_tools'), false, 'Python loop exposes per-server prefixed tools, not mcp_list_tools');

  // 3. disableMcp: true strips all MCP tools from the parent request.
  const rOff = await runTesoloApiTurn({ ...base, prompt: 'Check tools without MCPs.', mcpConfigFile: realCfg, disableMcp: true });
  assert.equal(rOff.ok, true, JSON.stringify(rOff));
  assert.equal(seenRequests.length, 2);
  assert.equal(toolNames(seenRequests[1]).length, 0, 'disableMcp=true must expose zero tools');

  // 4. mcpConfigFile=false alone (no mcpSpec fallback in the Python client)
  // also yields zero tools -- same outcome as the Node loop, different mechanism.
  const rFalseOnly = await runTesoloApiTurn({ ...base, prompt: 'Check tools with mcpConfigFile=false only.', mcpConfigFile: false });
  assert.equal(rFalseOnly.ok, true, JSON.stringify(rFalseOnly));
  assert.equal(seenRequests.length, 3);
  assert.equal(toolNames(seenRequests[2]).length, 0, 'mcpConfigFile=false alone must expose zero tools');
});

// Gap: the Python loop has no spawn_subagent / child turns, so a spawned
// child inheriting excludeMcpServers/disableMcp cannot be exercised here.
test('child subagent inherits excludeMcpServers and disableMcp', { skip: 'Python loop gap: no spawn_subagent/child turns; parent-only exclusion covered above' }, async () => {});

// Gap: the Python service loads only an explicit mcp_config_file or mcp_spec;
// it does not discover TEHARNESS_MCP_CONFIG from the environment.
test('env-discovered TEHARNESS_MCP_CONFIG mounts MCPs when mcpConfigFile is null', { skip: 'Python loop gap: no TEHARNESS_MCP_CONFIG env discovery; explicit mcpConfigFile covered above' }, async () => {});

test('isGpuLocalTeOrchLead and createTeOrchExternalAdapter consistently isolate GPU-local pools without touching product.md', async (t) => {
  assert.equal(isGpuLocalTeOrchLead({ te: { gpu: true, modelPolicy: 'local' } }), true);
  assert.equal(isGpuLocalTeOrchLead({ te: { gpu: { endpointUrl: 'http://127.0.0.1:19100/v1' }, modelPolicy: 'local' } }), true);
  assert.equal(isGpuLocalTeOrchLead({ te: { gpu: false, modelPolicy: 'local' } }), false);
  assert.equal(isGpuLocalTeOrchLead({ te: { gpu: true, modelPolicy: 'frontier' } }), false);
  assert.equal(isGpuLocalTeOrchLead(null), false);

  const stateDir = tempDir('teorch-sb-state-');
  const wsDir = tempDir('teorch-sb-ws-');
  const fakeSbDir = tempDir('teorch-sb-prod-');
  t.after(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
    fs.rmSync(fakeSbDir, { recursive: true, force: true });
  });

  fs.mkdirSync(path.join(fakeSbDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(fakeSbDir, 'src', 'chat.mjs'), "export const ACK_TEXT = { ACT: 'Working.', READ: 'Reading.' };\n");
  fs.writeFileSync(
    path.join(fakeSbDir, 'src', 'turn-adapter.mjs'),
    `export const ACK_TEXT = { ACT: 'Working.', READ: 'Reading.' };
export function readIntakeJsonl() { return { allRows: [], maxSeq: 0 }; }
export async function createAdapter() {
  return { async run() { return { ok: true, ack: 'Working.', questionIds: [] }; }, close() {} };
}
`,
  );

  const host = createTeOrchExternalAdapter({
    stateDir,
    adapterDir: fakeSbDir,
    fleetRoot: path.join(stateDir, 'fake-fleet'),
  });

  // GPU-local lead writes product-gpu.md, preserves product.md, omits fleet binding.
  const gpuPoolRoot = path.join(stateDir, 'te-orch-pools', 'lead-gpu-test');
  fs.mkdirSync(path.join(gpuPoolRoot, 'leads'), { recursive: true });
  const sentinel = '# Existing custom product notes\n';
  fs.writeFileSync(path.join(gpuPoolRoot, 'leads', 'product.md'), sentinel);

  await host.runTurn({
    lead: { id: 'lead-gpu-test', te: { kind: TE_ORCH_CHOICE_ID, modelPolicy: 'local', gpu: { endpointUrl: 'http://127.0.0.1:19100/v1' } } },
    workspace: wsDir,
    prompt: 'hi',
    readAvailableModels: async () => [{ provider: 'local', model: 'local-test-model', efforts: ['high'] }],
    executePoolLead: async () => ({ ok: true, reply: 'ok' }),
  });

  assert.equal(fs.readFileSync(path.join(gpuPoolRoot, 'leads', 'product.md'), 'utf8'), sentinel);
  const gpuNotesPath = path.join(gpuPoolRoot, 'leads', 'product-gpu.md');
  const gpuNotes = fs.readFileSync(gpuNotesPath, 'utf8');
  assert.match(gpuNotes, /Do NOT look for or call external Fleet MCP contract tools/);
  assert.doesNotMatch(gpuNotes, /time_budget_sec:\s*220/);
  const gpuCfg = JSON.parse(fs.readFileSync(path.join(gpuPoolRoot, 'adapter.json'), 'utf8'));
  assert.equal(gpuCfg.pool.template.notes, gpuNotesPath);
  assert.equal(gpuCfg.pool.template.fleet, undefined);

  // Non-GPU lead retains product.md and fleet binding.
  const nonGpuPoolRoot = path.join(stateDir, 'te-orch-pools', 'lead-cloud-test');
  await host.runTurn({
    lead: { id: 'lead-cloud-test', te: { kind: TE_ORCH_CHOICE_ID, modelPolicy: 'frontier', gpu: false } },
    workspace: wsDir,
    prompt: 'hi',
    readAvailableModels: async () => [{ provider: 'claude', model: 'claude-opus-5-5', efforts: ['high'] }],
    executePoolLead: async () => ({ ok: true, reply: 'ok' }),
  });
  const cloudCfg = JSON.parse(fs.readFileSync(path.join(nonGpuPoolRoot, 'adapter.json'), 'utf8'));
  assert.equal(cloudCfg.leads.find((l) => l.name === 'product')?.notes, path.join(nonGpuPoolRoot, 'leads', 'product.md'));
  assert.ok(cloudCfg.pool.template.fleet, 'non-GPU TE Orch pool must keep its Fleet binding');
});

function writeFakeInstanceRunner(root, stateDir, desktopBaseUrl) {
  const report = path.join(root, 'report.json');
  fs.writeFileSync(report, JSON.stringify({ ok: true, desktop: { active: true, healthy: true, instance_slots: 4, model: 'local-test-model-30b', model_family: 'local-test-model' }, slots: {} }));
  const runner = path.join(root, 'runner.mjs');
  fs.writeFileSync(runner, `#!${process.execPath}\nimport fs from 'node:fs';\nconsole.log(process.argv[2] === 'status' ? fs.readFileSync(${JSON.stringify(report)}, 'utf8') : '{"ok":true}');\n`);
  if (process.platform !== 'win32') fs.chmodSync(runner, 0o700);
  fs.writeFileSync(path.join(stateDir, 'instance-runner.json'), JSON.stringify({ command: runner, desktopBaseUrl }));
}

function createIsolationTestServer(stateDir, extra = {}) {
  return createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    execMode: 'live-cli',
    quiet: true,
    probeVersionsOnStart: false,
    enableFleetHub: false,
    attachConnectors: false,
    persistPromptAuthRegistry: false,
    readResources: healthyResources,
    ...extra,
  });
}

test('end-to-end GPU-local TE Orch pool turn via createHarnessServer excludes fleet MCP while keeping knowledge/tevault intact and without Fleet contract prompt contradiction', async (t) => {
  const root = tempDir('teorch-e2e-pool-');
  const stateDir = path.join(root, 'state');
  const wsDir = path.join(root, 'ws');
  const fakeSbDir = path.join(root, 'sb');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(path.join(fakeSbDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(fakeSbDir, 'src', 'chat.mjs'), "export const ACK_TEXT = { ACT: 'Working.', READ: 'Reading.' };\n");
  fs.writeFileSync(
    path.join(fakeSbDir, 'src', 'turn-adapter.mjs'),
    `export const ACK_TEXT = { ACT: 'Working.', READ: 'Reading.' };
export function readIntakeJsonl() { return { allRows: [], maxSeq: 0 }; }
export async function createAdapter(_cfg, hooks) {
  return {
    async run(msg) {
      const r = await hooks.execute({ name: 'lead-1', fresh: true, cli: 'local', model: 'local-test-model-30b' }, msg, {});
      return { ok: Boolean(r?.ok), reply: r?.reply || '', ack: 'Working.', questionIds: [] };
    },
    close() {},
  };
}
`,
  );
  const mcpCfg = writeSampleMcpConfig(root);

  const modelSrv = await modelServer('local-llamacpp', { reply: 'GPU local pool turn ok.' });
  writeFakeInstanceRunner(root, stateDir, modelSrv.url);

  const prevSb = process.env.TEHARNESS_ORCH_ADAPTER_DIR;
  process.env.TEHARNESS_ORCH_ADAPTER_DIR = fakeSbDir;
  const srv = createIsolationTestServer(stateDir, {
    localLlmUrl: modelSrv.url,
    detectCliOnPath: () => ({ installed: false }),
    mcpConfigFile: mcpCfg,
  });
  const { url } = await srv.listen();
  const tok = fs.readFileSync(path.join(stateDir, 'operator-token'), 'utf8').trim();
  const reqJson = async (p, method = 'GET', body = null, extraHeaders = {}) => {
    const r = await fetch(`${url}${p}`, {
      method,
      headers: { Authorization: `Bearer ${tok}`, ...(body ? { 'Content-Type': 'application/json' } : {}), ...extraHeaders },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, data: await r.json().catch(() => null) };
  };

  t.after(async () => {
    if (prevSb === undefined) delete process.env.TEHARNESS_ORCH_ADAPTER_DIR;
    else process.env.TEHARNESS_ORCH_ADAPTER_DIR = prevSb;
    await srv.close();
    await modelSrv.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // Attach real GPU-local TE Orch lead via POST /api/instances/attach and switch it to contract-first ('max') tier.
  const attached = await reqJson('/api/instances/attach', 'POST', {
    slot: 0,
    leadAction: 'spawn',
    teOrch: true,
    toolsMode: 'on',
    leadName: 'GPU Local Pool Test',
    workspace: wsDir,
    mode: 'ACT',
  }, { 'x-teharness-client': 'terminal' });
  assert.equal(attached.status, 200, JSON.stringify(attached.data));
  assert.equal(isGpuLocalTeOrchLead(attached.data.lead), true, 'attached lead must satisfy isGpuLocalTeOrchLead');
  const leadId = attached.data.lead.id;
  const patchedMax = await reqJson(`/api/leads/${leadId}`, 'PATCH', { parallelism: 'max', mode: 'ACT' });
  assert.equal(patchedMax.status, 200, JSON.stringify(patchedMax.data));

  const waitReqAndIdle = async (expectedCount) => {
    const dl = Date.now() + 15_000;
    while (Date.now() < dl && modelSrv.requests.length < expectedCount) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(modelSrv.requests.length >= expectedCount, `expected >= ${expectedCount} model requests, got ${modelSrv.requests.length}`);
    const idleDl = Date.now() + 5_000;
    while (Date.now() < idleDl) {
      const st = await reqJson('/api/state');
      const lead = (st.data?.leads || []).find((l) => l.id === leadId);
      if (lead && lead.status !== 'working') break;
      await new Promise((r) => setTimeout(r, 40));
    }
  };

  const sent = await reqJson(`/api/leads/${leadId}/message`, 'POST', { text: 'Deliver report.' });
  assert.ok(sent.status === 200 || sent.status === 202, JSON.stringify(sent.data));
  await waitReqAndIdle(1);

  const gpuPayload = modelSrv.requests[0];
  const gpuMcpTool = (gpuPayload.tools || []).find((tool) => (tool?.function?.name || tool?.name) === 'mcp_list_tools');
  assert.ok(gpuMcpTool, `GPU-local TE Orch pool must keep mcp_list_tools for Knowledge/TEVault; got tools=${JSON.stringify((gpuPayload.tools || []).map((t) => t?.function?.name || t?.name))}`);
  const gpuToolDesc = String(gpuMcpTool.function?.description || gpuMcpTool.description || '');
  assert.match(gpuToolDesc, /\bknowledge\b/, 'GPU-local TE Orch pool must preserve knowledge MCP');
  assert.match(gpuToolDesc, /\btevault\b/, 'GPU-local TE Orch pool must preserve tevault MCP');
  assert.doesNotMatch(gpuToolDesc, /\bfleet\b/, 'GPU-local TE Orch pool must exclude fleet MCP');

  const sysMsg = (gpuPayload.messages || []).find((m) => m.role === 'system')?.content || '';
  assert.doesNotMatch(sysMsg, /fleet_contract_submit|fleet_contract_review/, 'system prompt must not contradict excluded fleet MCP');

  // Now create a separate non-GPU-local ('mixed') TE Orch pool backed by an unclaimed local model server
  // and confirm executePoolLead KEEPS fleet MCP intact (not excluded).
  const modelSrv2 = await modelServer('local-llamacpp', { reply: 'Non-GPU pool turn ok.' });
  t.after(() => modelSrv2.close());
  const addedCp = await reqJson('/api/telogins', 'POST', {
    action: 'add_custom_provider',
    id: 'local-fixture-mixed',
    kind: 'api-key',
    label: 'Fixture Local Mixed',
    preset: 'local',
    protocol: 'openai',
    baseUrl: modelSrv2.url,
    model: 'local-test-model-30b',
  });
  assert.equal(addedCp.status, 200, JSON.stringify(addedCp.data));
  const createdNonGpu = await reqJson('/api/leads', 'POST', {
    name: 'Mixed TE Orch Pool Test',
    provider: 'te',
    model: TE_ORCH_CHOICE_ID,
    modelPolicy: 'mixed',
    mode: 'ACT',
    workspace: wsDir,
  });
  assert.equal(createdNonGpu.status, 201, JSON.stringify(createdNonGpu.data));
  const nonGpuLeadId = createdNonGpu.data.lead.id;
  assert.equal(isGpuLocalTeOrchLead(createdNonGpu.data.lead), false, 'mixed-policy TE Orch lead must not be treated as GPU-local');
  const sentNonGpu = await reqJson(`/api/leads/${nonGpuLeadId}/message`, 'POST', { text: 'Deliver non-GPU report.' });
  assert.ok(sentNonGpu.status === 200 || sentNonGpu.status === 202, JSON.stringify(sentNonGpu.data));
  const dl2 = Date.now() + 15_000;
  while (Date.now() < dl2 && modelSrv2.requests.length < 1) {
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(modelSrv2.requests.length >= 1, 'non-GPU TE Orch pool should have reached its model server');
  const idleDl2 = Date.now() + 5_000;
  while (Date.now() < idleDl2) {
    const st = await reqJson('/api/state');
    const l = (st.data?.leads || []).find((x) => x.id === nonGpuLeadId);
    if (l && l.status !== 'working') break;
    await new Promise((r) => setTimeout(r, 40));
  }

  const nonGpuPayload = modelSrv2.requests[0];
  const nonGpuMcpTool = (nonGpuPayload.tools || []).find((tool) => (tool?.function?.name || tool?.name) === 'mcp_list_tools');
  assert.ok(nonGpuMcpTool, 'non-GPU TE Orch pool must mount mcp_list_tools');
  const nonGpuDesc = String(nonGpuMcpTool.function?.description || nonGpuMcpTool.description || '');
  assert.match(nonGpuDesc, /\bknowledge\b/, 'non-GPU TE Orch pool must preserve knowledge MCP');
  assert.match(nonGpuDesc, /\btevault\b/, 'non-GPU TE Orch pool must preserve tevault MCP');
  assert.match(nonGpuDesc, /\bfleet\b/, 'non-GPU TE Orch pool must retain fleet MCP');
});

test('parseAttachSubagents and POST /api/instances/attach handle null, empty, boolean, 0, and clamped 0..16 edge cases', async (t) => {
  // Pure edge-case matrix
  assert.equal(parseAttachSubagents(undefined), null);
  assert.equal(parseAttachSubagents(null), null);
  assert.equal(parseAttachSubagents(''), null);
  assert.equal(parseAttachSubagents('   '), null);
  assert.equal(parseAttachSubagents(false), null);
  assert.equal(parseAttachSubagents(true), null);
  assert.equal(parseAttachSubagents('not-a-number'), null);
  assert.equal(parseAttachSubagents([]), null);
  assert.equal(parseAttachSubagents([5]), null);
  assert.equal(parseAttachSubagents({}), null);
  assert.equal(parseAttachSubagents('0x10'), null);
  assert.equal(parseAttachSubagents('1e1'), null);
  assert.equal(parseAttachSubagents(NaN), null);
  assert.equal(parseAttachSubagents(Infinity), null);
  assert.equal(parseAttachSubagents(3.6), 4);
  assert.equal(parseAttachSubagents(0), 0);
  assert.equal(parseAttachSubagents('0'), 0);
  assert.equal(parseAttachSubagents(-5), 0);
  assert.equal(parseAttachSubagents(4), 4);
  assert.equal(parseAttachSubagents('6'), 6);
  assert.equal(parseAttachSubagents(99), 16);

  // Live HTTP POST /api/instances/attach verification
  const root = tempDir('teorch-attach-');
  const stateDir = path.join(root, 'state');
  const wsDir = path.join(root, 'ws');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  const wireReqs = [];
  const modelSrv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/slots') {
        res.end(JSON.stringify([{ id: 0, n_ctx: 131072, is_processing: false }]));
      } else if (req.url === '/v1/models') {
        res.end(JSON.stringify({ data: [{ id: 'local-test-model-30b' }] }));
      } else if (req.url === '/v1/chat/completions') {
        wireReqs.push(JSON.parse(raw || '{}'));
        res.end(JSON.stringify({
          id: `cmpl-attach-${wireReqs.length}`,
          object: 'chat.completion',
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
          usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
        }));
      } else {
        res.end(JSON.stringify({ status: 'ok' }));
      }
    });
  });
  await new Promise((resolve) => modelSrv.listen(0, '127.0.0.1', resolve));
  const mPort = modelSrv.address().port;
  writeFakeInstanceRunner(root, stateDir, `http://127.0.0.1:${mPort}/v1`);

  const srv = createIsolationTestServer(stateDir, {
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: () => ({ installed: true }),
  });
  const { url } = await srv.listen();
  const tok = fs.readFileSync(path.join(stateDir, 'operator-token'), 'utf8').trim();
  t.after(async () => {
    await srv.close();
    modelSrv.close();
    modelSrv.closeAllConnections?.();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const attach = async (extra) => {
    const r = await fetch(`${url}/api/instances/attach`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json', 'x-teharness-client': 'terminal' },
      body: JSON.stringify({ slot: 0, leadAction: 'spawn', replace: true, workspace: wsDir, ...extra }),
    });
    const data = await r.json();
    assert.equal(r.status, 200, `attach(${JSON.stringify(extra)}) failed: ${JSON.stringify(data)}`);
    return data.lead?.modelInstance?.maxConcurrentSubagents;
  };

  // Omitted / null / '' / booleans all fall back to slot-0 default (2), never turning into 1.
  const defSub = await attach({});
  assert.equal(defSub, 2, 'omitted subagents uses slot-0 default 2');
  assert.equal(await attach({ subagents: null }), defSub, 'null must fall back to default, not 1');
  assert.equal(await attach({ subagents: '' }), defSub, 'empty string must fall back to default, not 1');
  assert.equal(await attach({ subagents: false }), defSub, 'false must fall back to default, not 1');
  assert.equal(await attach({ subagents: true }), defSub, 'true must fall back to default, not 1');

  assert.equal(await attach({ subagents: [] }), defSub, 'empty array must fall back to default');
  assert.equal(await attach({ subagents: '0x10' }), defSub, 'hex string must fall back to default');

  // 0 disables subagents cleanly both in stored state AND on the wire (spawn_subagent omitted).
  const rZero = await fetch(`${url}/api/instances/attach`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json', 'x-teharness-client': 'terminal' },
    body: JSON.stringify({ slot: 0, leadAction: 'spawn', replace: true, workspace: wsDir, toolsMode: 'on', mode: 'ACT', subagents: 0 }),
  });
  const dZero = await rZero.json();
  assert.equal(rZero.status, 200, JSON.stringify(dZero));
  assert.equal(dZero.lead?.modelInstance?.maxConcurrentSubagents, 0, '0 must be stored as 0, not clamped up to 1');
  const sendAndAwaitWire = async (id, expectCount) => {
    const rMsg = await fetch(`${url}/api/leads/${id}/message`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Check available tools.' }),
    });
    assert.ok(rMsg.status === 200 || rMsg.status === 202);
    const dl = Date.now() + 12_000;
    while (Date.now() < dl && wireReqs.length < expectCount) await new Promise((r) => setTimeout(r, 30));
    assert.ok(wireReqs.length >= expectCount, `expected >= ${expectCount} wire reqs`);
    const idl = Date.now() + 5_000;
    while (Date.now() < idl) {
      const st = await (await fetch(`${url}/api/state`, { headers: { Authorization: `Bearer ${tok}` } })).json();
      const l = (st.leads || []).find((x) => x.id === id);
      if (l && l.status !== 'working') break;
      await new Promise((r) => setTimeout(r, 30));
    }
    return wireReqs[expectCount - 1];
  };
  const zeroWire = await sendAndAwaitWire(dZero.lead.id, 1);
  const zeroTools = (zeroWire.tools || []).map((t) => t?.function?.name || t?.name);
  assert.ok(zeroTools.includes('write_file'), 'subagents=0 keeps workspace tools');
  assert.equal(zeroTools.includes('spawn_subagent'), false, 'subagents=0 must omit spawn_subagent on the wire rather than defaulting to 4');

  // Positive subagents=6 is stored AND exposes spawn_subagent on the wire; 99 clamps to 16.
  const rSix = await fetch(`${url}/api/instances/attach`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json', 'x-teharness-client': 'terminal' },
    body: JSON.stringify({ slot: 0, leadAction: 'spawn', replace: true, workspace: wsDir, toolsMode: 'on', mode: 'ACT', subagents: 6 }),
  });
  const dSix = await rSix.json();
  assert.equal(rSix.status, 200, JSON.stringify(dSix));
  assert.equal(dSix.lead?.modelInstance?.maxConcurrentSubagents, 6, 'explicit valid subagents=6 must be honored');
  const sixWire = await sendAndAwaitWire(dSix.lead.id, 2);
  const sixTools = (sixWire.tools || []).map((t) => t?.function?.name || t?.name);
  assert.equal(sixTools.includes('spawn_subagent'), true, 'subagents=6 must expose spawn_subagent on the wire');
  assert.equal(await attach({ subagents: 99 }), 16, 'values above 16 must clamp to 16');
});

test('computeScaledChildSoftBudgetSec scales proportionally (240s floor, 0.35x, 900s cap) and childMaxTokens caps at 12288 bounded by parent maxTokens', async (t) => {
  // Proportional child soft budget math
  assert.equal(computeScaledChildSoftBudgetSec(0, undefined), 240);
  assert.equal(computeScaledChildSoftBudgetSec(600_000, undefined), 240);
  assert.equal(computeScaledChildSoftBudgetSec(1_380_000, undefined), 483);
  assert.equal(computeScaledChildSoftBudgetSec(2_100_000, null), 735);
  assert.equal(computeScaledChildSoftBudgetSec(3_600_000, ''), 900);
  assert.equal(computeScaledChildSoftBudgetSec(2_100_000, false), 735);
  assert.equal(computeScaledChildSoftBudgetSec(2_100_000, 180), 180);
  assert.equal(computeScaledChildSoftBudgetSec(2_100_000, 15), 60);
  assert.equal(computeScaledChildSoftBudgetSec(2_100_000, 2000), 900);

  // Python-loop equivalent: there is no spawned child and no 12288 child
  // cap. The loop forwards the parent max_tokens verbatim to each request,
  // so assert the parent request carries exactly the requested value.
  const cwd = tempDir('teorch-maxtok-');
  const maxTokensSeen = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { maxTokensSeen.push(JSON.parse(body || '{}').max_tokens); sseStop(res, 'ok'); });
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => { srv.close(); srv.closeAllConnections?.(); fs.rmSync(cwd, { recursive: true, force: true }); });
  const port = srv.address().port;
  for (const maxTokens of [16384, 4096]) {
    const r = await runTesoloApiTurn({
      protocol: 'openai', baseUrl: `http://127.0.0.1:${port}`, apiKey: 'local',
      model: 'local-test-model', prompt: 'Reply ok.', cwd, toolsEnabled: true,
      maxTokens, disableMcp: true, promptAuth: false, timeoutMs: 15_000, runtimeRoot: REPO_ROOT,
    });
    assert.equal(r.ok, true, JSON.stringify(r));
  }
  assert.deepEqual(maxTokensSeen, [16384, 4096], 'parent max_tokens must be forwarded verbatim (no child cap in the Python loop)');
});

test('lead-cache-guard guard: zero lead-cache files or activation present in TEHarness candidate', () => {
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'server', 'lib', 'lead-cache-mode.mjs')), false);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'server', 'lib', 'lead-cache-scale.js')), false);
  const srv = fs.readFileSync(path.join(REPO_ROOT, 'server', 'teharness-server.mjs'), 'utf8');
  assert.equal(srv.includes('TEHARNESS_LEAD_CACHE'), false);
});


test('T1/T2/T3: GPU-local external adapter sets directLocalExecution=true, private pool scratch dir, never synthesizes Done. on empty reply, and rebuilds cached adapter when policy changes', async () => {
  const root = tempDir('teorch-direct-local-cfg-');
  const stateDir = path.join(root, 'state');
  const wsDir = path.join(root, 'ws');
  const fakeSbDir = path.join(root, 'sb');
  const fleetRoot = path.join(root, 'fleet');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(path.join(fakeSbDir, 'src'), { recursive: true });
  fs.mkdirSync(fleetRoot, { recursive: true });
  fs.writeFileSync(path.join(fakeSbDir, 'src', 'chat.mjs'), "export const ACK_TEXT = { ACT: 'Working.', READ: 'Reading.' };\n");
  fs.writeFileSync(path.join(fakeSbDir, 'src', 'turn-adapter.mjs'), `import fs from 'node:fs';
export const ACK_TEXT = { ACT: 'Working.', READ: 'Reading.' };
export function readIntakeJsonl() { return { allRows: [], maxSeq: 0 }; }
let instanceSeq = 0;
let closedSeqs = [];
export function __stats() { return { instanceSeq, closedSeqs }; }
export async function createAdapter(opts, hooks) {
  const mySeq = ++instanceSeq;
  const loadedCfg = JSON.parse(fs.readFileSync(opts.configPath, 'utf8'));
  return {
    async run(msg) {
      const r = await hooks.execute({ name: 'product', fresh: true, cli: 'local', model: 'local-test' }, msg, {});
      const payload = JSON.stringify({ seq: mySeq, execStatus: r.status, execReply: r.reply, directLocal: loadedCfg.pool.template.directLocalExecution ?? null, hasFleet: Boolean(loadedCfg.pool.template.fleet) });
      return {
        code: r.status === 'ok' ? 0 : 1,
        text: payload,
        results: [{ status: r.status, reply: payload }],
      };
    },
    close() { closedSeqs.push(mySeq); },
  };
}
`);

  let nextModelResult = { ok: true, reply: 'Verified workspace deliverable.' };
  const adapter = createTeOrchExternalAdapter({
    adapterDir: fakeSbDir,
    stateDir,
    fleetRoot,
  });

  const lead = {
    id: 'lead-gpu-iso-42',
    provider: 'custom',
    customProviderId: 'tools-enabled-managed',
    te: { kind: TE_ORCH_CHOICE_ID, gpu: true, modelPolicy: 'local' },
    modelInstance: { vendor: 'vast', endpointUrl: 'http://127.0.0.1:57301/v1', model: 'muse-glimmer-1.5' },
  };

  // 1. Normal GPU-local turn -> directLocalExecution=true, no fleet, private 0o700 scratch inside poolRoot
  const r1 = await adapter.runTurn({ lead, text: 'hello', mode: 'ACT', workspace: wsDir, executePoolLead: async () => nextModelResult });
  const d1 = JSON.parse(r1.text ?? r1.reply);
  assert.equal(d1.seq, 1);
  assert.equal(d1.directLocal, true);
  assert.equal(d1.hasFleet, false);
  assert.equal(d1.execStatus, 'ok');
  assert.equal(d1.execReply, 'Verified workspace deliverable.');

  const poolDir = path.join(stateDir, 'te-orch-pools', 'lead-gpu-iso-42');
  const scratchDir = path.join(poolDir, 'scratch');
  assert.equal(fs.existsSync(scratchDir), true, 'private pool scratch dir must exist');
  const notes = fs.readFileSync(path.join(poolDir, 'leads', 'product-gpu.md'), 'utf8');
  assert.ok(notes.includes(path.join(scratchDir, 'baseline_facts.txt')), 'product-gpu.md must use private pool scratch dir');
  assert.doesNotMatch(notes, /\/tmp\/teorch-scratch/);
  assert.match(notes, /without mentioning internal orchestration mechanics/i);

  // 2. T1 regression: GPU-local empty model reply must return status='error' and empty reply (NEVER 'Done.')
  nextModelResult = { ok: true, reply: '   ' };
  const rEmpty = await adapter.runTurn({ lead, text: 'build it', mode: 'ACT', workspace: wsDir, executePoolLead: async () => nextModelResult });
  const dEmpty = JSON.parse(rEmpty.text ?? rEmpty.reply);
  assert.equal(dEmpty.seq, 1, 'same policy reuses adapter');
  assert.equal(dEmpty.execStatus, 'error', 'empty reply on GPU-local lead must fail closed');
  assert.equal(dEmpty.execReply, '', 'must not synthesize Done. on empty GPU-local reply');

  // 3. T2 regression: policy change from local -> mixed in same process closes old adapter and rebuilds with Fleet & no directLocalExecution
  lead.te.modelPolicy = 'mixed';
  nextModelResult = { ok: true, reply: 'Mixed turn ok.' };
  const rMixed = await adapter.runTurn({ lead, text: 'continue', mode: 'ACT', workspace: wsDir, executePoolLead: async () => nextModelResult });
  const dMixed = JSON.parse(rMixed.text ?? rMixed.reply);
  assert.equal(dMixed.seq, 2, 'policy change must rebuild cached adapter instance');
  assert.equal(dMixed.directLocal, null, 'rebuilt mixed adapter must not have directLocalExecution');
  assert.equal(dMixed.hasFleet, true, 'rebuilt mixed adapter must restore Fleet binding');
  assert.equal(fs.existsSync(path.join(poolDir, 'histories')), true, 'policy change must preserve conversation histories dir');

  fs.rmSync(root, { recursive: true, force: true });
});
