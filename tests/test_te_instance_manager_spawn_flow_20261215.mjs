import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { readOperatorToken } from '../server/lib/operator-auth.mjs';
import { buildAgentSystemPrompt, resolveMcpToolRoute, runTesoloTurn } from '../server/lib/tesolo-agent.mjs';
import { createMcpToolClient } from '../server/lib/mcp-tool-client.mjs';
import { TE_INSTANCE_MANAGER_CHOICE_ID } from '../server/lib/te-orch/index.mjs';
import { loadTui } from './ui-vm.mjs';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function writeMockRunner(dir, endpointUrl) {
  const scriptPath = path.join(dir, 'mock-runner.mjs');
  const script = `#!/usr/bin/env node
const args = process.argv.slice(2);
const cmd = args[0] || 'status';
const out = (o) => { process.stdout.write(JSON.stringify(o) + '\\n'); process.exit(0); };
if (cmd === 'status') {
  out({
    ok: true,
    desktop: { active: true, healthy: true, target: 'desktop', gpu: 'RTX 5060 Ti', quant: 'UD-IQ2_XS', ctx: 98304, n_slots: 4, kv_type: 'f8_e4m3', instance_slots: 2, bound_windows: [] },
    slots: { '1': { slot: 1, active: false }, '2': { slot: 2, active: false } },
    desktopBaseUrl: ${JSON.stringify(endpointUrl)},
  });
}
if (cmd === 'launch') {
  out({ ok: true, target: 'desktop', slot: 0, endpointUrl: ${JSON.stringify(endpointUrl)}, modelId: 'qwen4-35b-community' });
}
out({ ok: true, cmd });
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'instance-runner.json'), JSON.stringify({
    command: process.execPath,
    argsPrefix: [scriptPath],
    desktopBaseUrl: endpointUrl,
    colabBaseUrl: endpointUrl,
    colabBaseUrl2: endpointUrl,
  }, null, 2));
}

function writeMockMcpServer(dir, filename, serverTools) {
  const file = path.join(dir, filename);
  const code = `#!/usr/bin/env node
import readline from 'node:readline';
const tools = ${JSON.stringify(serverTools)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1.0.0' } } }) + '\\n');
    return;
  }
  if (msg.method === 'notifications/initialized') return;
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools } }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    const name = msg.params?.name || '';
    const args = msg.params?.arguments || {};
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ called: name, args }) }] } }) + '\\n');
  }
});
`;
  fs.writeFileSync(file, code, { mode: 0o755 });
  return file;
}

test('TE choices include instance-manager and direct POST/PATCH guides caller to GPU selection', async (t) => {
  const stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teh-te-im-state-')));
  const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teh-te-im-work-')));
  const srv = createHarnessServer({
    stateDir,
    workspaceDir: workDir,
    execMode: 'live-cli',
    quiet: true,
    startFleetHub: false,
    attachConnectors: false,
  });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await srv.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${srv.server.address().port}`;
  const tok = readOperatorToken(stateDir);
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${tok}` };

  const st = await (await fetch(`${base}/api/state`, { headers })).json();
  assert.deepEqual(st.te.choices.map((c) => c.id), ['orch', 'teci', TE_INSTANCE_MANAGER_CHOICE_ID]);
  const imChoice = st.te.choices.find((c) => c.id === TE_INSTANCE_MANAGER_CHOICE_ID);
  assert.equal(imChoice.label, 'TE Instance Manager');
  assert.equal(imChoice.launchFlow, 'instances');
  assert.equal(imChoice.defaultEffort, 'high');
  assert.equal(imChoice.localOnly, false);

  const postRes = await fetch(`${base}/api/leads`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ provider: 'te', model: 'instance-manager', workspace: workDir }),
  });
  assert.equal(postRes.status, 400);
  const postJson = await postRes.json();
  assert.equal(postJson.error, 'instance_manager_requires_gpu_selection');
  assert.equal(postJson.openView, 'instances');

  const leadId = st.leads?.[0]?.id;
  if (leadId) {
    const patchRes = await fetch(`${base}/api/leads/${leadId}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ provider: 'te', model: 'instance-manager' }),
    });
    assert.equal(patchRes.status, 400);
    const patchJson = await patchRes.json();
    assert.equal(patchJson.error, 'instance_manager_requires_gpu_selection');
    assert.equal(patchJson.openView, 'instances');
  }
});

test('Instance Manager spawn honors Alt+N intent (name, folder, mode, effort, pinToSide) and runs TESolo with direct Knowledge/TEVault/Shared-Board MCP calls', async (t) => {
  const stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teh-im-e2e-state-')));
  const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teh-im-e2e-work-')));
  const subFolder = path.join(workDir, 'subproj');
  fs.mkdirSync(subFolder, { recursive: true });

  // Mock OpenAI-compatible GPU model endpoint that invokes Knowledge, TEVault, and Shared-Board MCP tools.
  let modelCalls = 0;
  let capturedSystem = '';
  const mockLlm = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (!String(req.url || '').includes('/chat/completions')) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
      const body = JSON.parse(raw || '{}');
      modelCalls += 1;
      if (modelCalls === 1) {
        capturedSystem = body.messages?.find((m) => m.role === 'system')?.content || '';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'chatcmpl-1',
          choices: [{
            index: 0,
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                // 1. Direct bare Knowledge tool call (just like Gemini/Claude/Codex!)
                { id: 'tc1', type: 'function', function: { name: 'project_brief', arguments: JSON.stringify({ slug: 'teharness' }) } },
                // 2. Direct mcp__ prefixed TEVault tool call
                { id: 'tc2', type: 'function', function: { name: 'mcp__tevault__vault_list', arguments: '{}' } },
                // 3. mcp_call_tool using `args` alias + omitted server + underscore->dot normalization
                { id: 'tc3', type: 'function', function: { name: 'mcp_call_tool', arguments: JSON.stringify({ name: 'board_read', args: { limit: 3 } }) } },
              ],
            },
          }],
          usage: { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125 },
        }));
        return;
      }
      const toolMsgs = (body.messages || []).filter((m) => m.role === 'tool').map((m) => m.content);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-2',
        choices: [{
          index: 0,
          finish_reason: 'stop',
          message: { role: 'assistant', content: `Verified MCP results: ${toolMsgs.join(' | ')}` },
        }],
        usage: { prompt_tokens: 180, completion_tokens: 40, total_tokens: 220 },
      }));
    });
  });
  await new Promise((r) => mockLlm.listen(0, '127.0.0.1', r));
  const endpointUrl = `http://127.0.0.1:${mockLlm.address().port}/v1`;
  writeMockRunner(stateDir, endpointUrl);

  const mockKnowledge = writeMockMcpServer(stateDir, 'mock-knowledge.mjs', [
    { name: 'project_brief', description: 'Read project brief', inputSchema: { type: 'object', properties: { slug: { type: 'string' } } } },
    { name: 'project_update', description: 'Update project brief', inputSchema: { type: 'object', properties: { slug: { type: 'string' } } } },
  ]);
  const mockVault = writeMockMcpServer(stateDir, 'mock-vault.mjs', [
    { name: 'vault_list', description: 'List vault entries', inputSchema: { type: 'object', properties: {} } },
    { name: 'vault_capture', description: 'Capture vault entry', inputSchema: { type: 'object', properties: {} } },
  ]);
  const mockBoard = writeMockMcpServer(stateDir, 'mock-board.mjs', [
    { name: 'board.read', description: 'Read board posts', inputSchema: { type: 'object', properties: { limit: { type: 'integer' } } } },
    { name: 'board.post', description: 'Post to board', inputSchema: { type: 'object', properties: {} } },
  ]);
  const mcpConfigPath = path.join(stateDir, 'test-mcp.json');
  fs.writeFileSync(mcpConfigPath, JSON.stringify({
    mcpServers: {
      knowledge: { command: process.execPath, args: [mockKnowledge] },
      tevault: { command: process.execPath, args: [mockVault] },
      'shared-board': { command: process.execPath, args: [mockBoard] },
    },
  }, null, 2));

  // Ensure deterministic host-knowledge scope even under an empty cleanroom HOME so
  // options.mcpConfigFile is mounted directly without depending on host ~/.config/knowledge.
  const hostKbCfg = path.join(stateDir, 'host-knowledge-config.json');
  fs.writeFileSync(hostKbCfg, JSON.stringify({ repo: stateDir }), 'utf8');
  const prevHostKbCfg = process.env.TEHARNESS_HOST_KNOWLEDGE_CONFIG;
  process.env.TEHARNESS_HOST_KNOWLEDGE_CONFIG = hostKbCfg;

  const srv = createHarnessServer({
    stateDir,
    workspaceDir: workDir,
    execMode: 'live-cli',
    quiet: true,
    startFleetHub: false,
    attachConnectors: false,
    mcpConfigFile: mcpConfigPath,
  });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    if (prevHostKbCfg === undefined) delete process.env.TEHARNESS_HOST_KNOWLEDGE_CONFIG;
    else process.env.TEHARNESS_HOST_KNOWLEDGE_CONFIG = prevHostKbCfg;
    await srv.close();
    await new Promise((r) => mockLlm.close(r));
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${srv.server.address().port}`;
  const tok = readOperatorToken(stateDir);
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${tok}` };

  // Launch GPU lead carrying Alt+N intent fields
  const launchRes = await fetch(`${base}/api/instances/launch`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      target: 'desktop',
      presetId: 'desktop-balanced',
      leadAction: 'spawn',
      leadName: 'My TESolo GPU',
      workspace: subFolder,
      mode: 'ACT',
      effort: 'xhigh',
      pinToSide: true,
    }),
  });
  assert.equal(launchRes.status, 200);
  const launched = await launchRes.json();
  assert.equal(launched.ok, true);
  assert.equal(launched.lead.name, 'My TESolo GPU');
  assert.equal(launched.lead.workspace, subFolder);
  assert.equal(launched.lead.mode, 'ACT');
  assert.equal(launched.lead.effort, 'xhigh');
  assert.equal(launched.lead.provider, 'custom');
  assert.match(launched.lead.messages[0].text, /TESolo/);
  assert.match(launched.lead.messages[0].text, /Knowledge/);
  assert.match(launched.lead.messages[0].text, /TEVault/);

  // Run an actual turn on the spawned TESolo lead verifying direct Knowledge, TEVault, and Shared-Board MCP calls
  const msgRes = await fetch(`${base}/api/leads/${launched.lead.id}/message`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ text: 'Check knowledge, tevault, and board', mode: 'ACT' }),
  });
  assert.equal(msgRes.status, 200);

  let finalLead = null;
  for (let i = 0; i < 60; i += 1) {
    const st = await (await fetch(`${base}/api/state`, { headers })).json();
    const l = st.leads.find((x) => x.id === launched.lead.id);
    const last = l?.messages?.[l.messages.length - 1];
    if (last?.role === 'assistant' && !last.streaming && last.text && !last.kind) {
      finalLead = l;
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(finalLead, 'TESolo lead completed turn');
  const reply = finalLead.messages[finalLead.messages.length - 1].text;
  assert.match(reply, /"called":"project_brief"/);
  assert.match(reply, /"slug":"teharness"/);
  assert.match(reply, /"called":"vault_list"/);
  assert.match(reply, /"called":"board\.read"/);
  assert.match(reply, /"limit":3/);
  assert.match(capturedSystem, /Available MCP servers: knowledge, tevault, shared-board\./);
  assert.match(capturedSystem, /knowledge\(project_list\/brief\/update\)/);
  assert.match(capturedSystem, /tevault\(vault_list\/sign_in\/capture\)/);
  assert.match(capturedSystem, /shared-board\(board\.read\/post\)/);
});

test('resolveMcpToolRoute and READ-mode mutation guards behave safely and preserve Unknown tool fallback', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teh-mcp-guard-'));
  const mockKnowledge = writeMockMcpServer(dir, 'mock-k.mjs', [
    { name: 'project_list', description: 'List projects', inputSchema: { type: 'object', properties: {} } },
    { name: 'project_update', description: 'Update project', inputSchema: { type: 'object', properties: {} } },
  ]);
  const mcpConfigFile = path.join(dir, 'mcp.json');
  fs.writeFileSync(mcpConfigFile, JSON.stringify({
    mcpServers: { knowledge: { command: process.execPath, args: [mockKnowledge] } },
  }));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.deepEqual(resolveMcpToolRoute('mcp__knowledge__project_brief', ['knowledge', 'tevault']), { server: 'knowledge', name: 'project_brief', explicit: true });
  assert.deepEqual(resolveMcpToolRoute('vault_list', ['knowledge', 'tevault']), { server: 'tevault', name: 'vault_list', explicit: false });
  assert.equal(resolveMcpToolRoute('nonexistent_xyz', ['knowledge', 'tevault']), null);

  const prompt = buildAgentSystemPrompt({ cwd: dir, mode: 'ACT', mcpServers: ['knowledge', 'tevault', 'computer', 'workstations'] });
  assert.match(prompt, /knowledge/);
  assert.match(prompt, /tevault/);
  assert.match(prompt, /computer/);
  assert.match(prompt, /workstations/);

  // Test READ-mode block on project_update + Unknown tool preservation
  let step = 0;
  const seenToolOutputs = [];
  const res = await runTesoloTurn({
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:9/v1',
    model: 'test-model',
    prompt: 'Try read and write',
    cwd: dir,
    mode: 'READ',
    mcpConfigFile,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      step += 1;
      if (step === 1) {
        return new Response(JSON.stringify({
          choices: [{
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                { id: 'c1', type: 'function', function: { name: 'project_list', arguments: '{}' } },
                { id: 'c2', type: 'function', function: { name: 'project_update', arguments: '{}' } },
                { id: 'c3', type: 'function', function: { name: 'totally_unknown_tool', arguments: '{}' } },
              ],
            },
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      for (const m of body.messages.filter((x) => x.role === 'tool')) seenToolOutputs.push(m.content);
      return new Response(JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'done' } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  assert.equal(res.ok, true);
  assert.match(seenToolOutputs[0], /"called":"project_list"/);
  assert.match(seenToolOutputs[1], /READ mode does not allow mutating MCP tool "project_update"/);
  assert.match(seenToolOutputs[2], /Unknown tool "totally_unknown_tool"/);

  // Verify mcp-tool-client dot/underscore resolution directly
  const client = createMcpToolClient({ mcpConfigFile, cwd: dir });
  const callRes = await client.callTool({ server: 'knowledge', name: 'project.list', args: {} });
  assert.equal(callRes.ok, true);
  assert.match(callRes.output, /"called":"project_list"/);
  await client.close();
});

test('TUI live VM Alt+N -> TE -> instance-manager opens GPU selector carrying exact spawnIntent', async () => {
  const apiCalls = [];
  const tui = loadTui({
    createAwayView: () => ({ banner: null, dismiss() {}, saveExit() {}, scroll() { return false; } }),
    fetch: async (url, init) => {
      apiCalls.push({ url: String(url), method: init?.method || 'GET' });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          desktop: { slot: 0, active: false, healthy: false, target: 'desktop' },
          slots: { 1: { slot: 1, active: false }, 2: { slot: 2, active: false } },
          pricing: { source: 'unavailable', targets: {} },
          runner: { configured: true, accountLabel: 'test' },
        }),
      };
    },
  });
  tui.applyHubState({
    execMode: 'live-cli',
    activeLeadId: 'lead-1',
    defaultWorkspaceId: 'ws-main',
    workspaces: [{ id: 'ws-main', name: 'Main', computerId: 'local', path: '/tmp/work' }],
    computers: [{ id: 'local', name: 'LocalHost', status: 'online', allowWorkers: true, folder: '/tmp/work' }],
    leads: [{ id: 'lead-1', name: 'Lead1', provider: 'claude', model: 'claude-opus-4-6', workspaceId: 'ws-main', workspace: '/tmp/work', computerId: 'local', status: 'ready', messages: [] }],
    providers: { claude: { name: 'Claude', short: 'CLD', models: [{ id: 'claude-opus-4-6', label: 'Opus 4.6', short: 'Opus', efforts: ['low', 'medium', 'high'] }] } },
    te: {
      label: 'TE',
      choices: [
        { id: 'orch', label: 'TE Orch', efforts: ['auto', 'high'], defaultEffort: 'auto', localOnly: false, available: true },
        { id: 'teci', label: 'TECI 1', provider: 'teci', model: 'teci-preview', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', localOnly: false, apiOn: false },
        { id: 'instance-manager', label: 'instance-manager', provider: 'te', model: 'instance-manager', efforts: ['off', 'low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', localOnly: false, launchFlow: 'instances' },
      ],
    },
  });

  // Press Alt+N to open Spawn Direct Lead modal
  tui.handleKey('', { name: 'n', meta: true });
  assert.equal(tui.ui.modal, 'spawn');
  const vendors = tui.getSpawnVendorsForComputer({ id: 'local', name: 'LocalHost' });
  const teIdx = vendors.findIndex((v) => v.provider === 'te');
  assert.ok(teIdx >= 0, 'TE vendor present in Alt+N');
  const teModels = vendors[teIdx].models;
  const imIdx = teModels.findIndex((m) => m.id === 'instance-manager');
  assert.ok(imIdx >= 0, 'instance-manager option present under TE');
  assert.ok(!vendors.some((v) => v.provider === 'teci' || v.models.some((m) => m.id === 'teci' || m.id === 'teci-preview')), 'a model of our own is no row of the new-lead form');
  const listed = tui.getAllModelPickerItems(tui.ui.server.leads[0]);
  assert.ok(![...listed.items, ...listed.more].some((item) => /teci/i.test(`${item.provider} ${item.label} ${item.modelId}`)), 'TECI is no row of /model');
  assert.equal(listed.items.filter((item) => item.modelId === 'instance-manager').length, 1, '/model has one TE Instance Manager');

  tui.ui.spawnProviderIdx = teIdx;
  tui.ui.spawnModelIdx = imIdx;
  tui.ui.spawnEffortIdx = 4; // xhigh
  tui.ui.spawnName = 'GPU Solo Test';
  tui.ui.spawnNameSelected = false;
  tui.ui.spawnWorkspace = '/tmp/work';
  tui.ui.spawnMode = 'ACT';
  tui.ui.spawnPinSide = true;

  // Verify modal frame renders TE Instance Manager & select GPU prompt cleanly
  const spawnFrame = tui.stripAnsi(tui.buildFrame(120, 36));
  assert.match(spawnFrame, /TE Instance Manager/);
  assert.match(spawnFrame, /select GPU/);

  // Press Enter -> must NOT POST /api/leads; must transition directly to GPU Instance Manager Step 1 with spawnIntent
  tui.handleKey('\r', { name: 'return' });
  assert.equal(tui.ui.modal, null);
  assert.equal(tui.ui.view, 'instances');
  assert.equal(tui.ui.instancesView.step, 1);
  assert.equal(tui.ui.instancesView.leadAction, 'spawn');
  assert.deepEqual(JSON.parse(JSON.stringify(tui.ui.instancesView.spawnIntent)), {
    leadAction: 'spawn',
    name: 'GPU Solo Test',
    workspaceId: 'ws-main',
    workspace: '/tmp/work',
    mode: 'ACT',
    effort: 'xhigh',
    pinToSide: true,
    source: 'spawn-modal',
  });
  assert.ok(!apiCalls.some((c) => c.url.includes('/api/leads') && c.method === 'POST'), 'Must not POST /api/leads before GPU selection');

  // Verify GPU Instance Manager renders the pending TESolo spawn intent banner cleanly
  const imFrame = tui.stripAnsi(tui.buildFrame(120, 36));
  assert.match(imFrame, /GPU INSTANCE MANAGER/);
  assert.match(imFrame, /GPU Solo Test/);
  assert.match(imFrame, /Knowledge \+ TEVault \+ MCPs/);
});

test('the TUI exposes the TE -> instance-manager spawn flow cleanly with zero overflow', async (t) => {
  const tuiSrc = fs.readFileSync(path.join(ROOT, 'tui/teharness-tui.mjs'), 'utf8');
  assert.match(tuiSrc, /c\.id === 'instance-manager'/);
  assert.match(tuiSrc, /vendor\.provider === 'te' && chosenModel\?\.id === 'instance-manager'/);
  assert.match(tuiSrc, /openInstancesView\(\{\s*step: 1,\s*spawnIntent:/);
  assert.match(tuiSrc, /item\.provider === 'te' && item\.modelId === 'instance-manager'/);

  const stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teh-im-tui-state-')));
  const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teh-im-tui-work-')));
  const srv = createHarnessServer({
    stateDir,
    workspaceDir: workDir,
    execMode: 'demo',
    quiet: true,
    startFleetHub: false,
    attachConnectors: false,
  });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await srv.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${srv.server.address().port}`;
  const tok = readOperatorToken(stateDir);
  const { stdout } = await execFileAsync(process.execPath, [
    path.join(ROOT, 'tui/teharness-tui.mjs'), '--url', base, '--snapshot-ansi', '128x38', '--view', 'instances',
  ], { env: { ...process.env, TEHARNESS_OPERATOR_TOKEN: tok } });
  const plain = stdout.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  assert.match(plain, /GPU INSTANCE MANAGER/);
  assert.doesNotMatch(plain, /hermes|caduceus|☤/i);
  const lines = plain.split('\n').filter(Boolean);
  assert.equal(lines.length, 38);
  assert.ok(Math.max(...lines.map((l) => l.length)) <= 128);
});
