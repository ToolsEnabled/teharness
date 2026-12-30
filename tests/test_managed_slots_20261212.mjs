import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import test from 'node:test';
import { createFleetHubBridge } from '../server/lib/fleet-hub-bridge.mjs';
import { operatorMcp } from '../server/lib/operator-mcp.mjs';
import { createMcpToolClient } from '../server/lib/mcp-tool-client.mjs';
import { discoverInstanceTools } from '../server/lib/instance-tools.mjs';
import { inspectSources } from '../scripts/lib/feature-lock-inventory.mjs';
import { runTesoloApiTurn } from '../server/lib/tesolo-api-turn.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { readOperatorToken } from '../server/lib/operator-auth.mjs';
import {
  INSTANCE_MANAGER_PRESETS, extractLivePricing, pricingFromActiveAccount, instanceUsageLabel,
  instanceRateLabel, parseInstanceTokens, instanceLaunchConfig, presetToLockedConfig,
  formatLeadInstanceBadge, formatInstanceTokens, normalizeLeadModelInstance, mergeBoundLeadsIntoPool, normalizeRunnerSlots,
} from '../server/lib/model-instances.mjs';

const exec = promisify(execFile);
const cli = path.resolve(import.meta.dirname, '../bin/teharness.mjs');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function eventually(predicate, message) {
  for (let i = 0; i < 150; ++i) {
    if (await predicate()) return;
    await delay(40);
  }
  assert.fail(message);
}

test('per-call limits, idle off and exact slots survive all 276 presets and custom overrides', () => {
  assert.equal(parseInstanceTokens('1.5M'), 1572864);
  assert.equal(parseInstanceTokens('1.333K'), null);
  assert.equal(parseInstanceTokens('2,048'), 2048);
  assert.equal(formatInstanceTokens(8193), '8,193');
  assert.equal(INSTANCE_MANAGER_PRESETS.length, 276);
  for (const p of INSTANCE_MANAGER_PRESETS) {
    assert.ok([6144, 8192, 12288, 16384, 24576, 32768].includes(p.config.outputLimit), `unexpected outputLimit ${p.config.outputLimit} for ${p.id}`);
    assert.equal(p.config.idleTimeout, p.target === 'desktop' ? 0 : 15);
    const cfg = instanceLaunchConfig({ instanceSlots: 25, slots: 91, outputLimit: '16K', ctx: '128K', idleTimeout: 0 }, p);
    const binding = normalizeLeadModelInstance(cfg);
    const lock = presetToLockedConfig(cfg);
    assert.equal(lock.output_limit, 16384);
    assert.equal(lock.idle_timeout, p.target === 'desktop' ? 0 : 15);
    assert.equal(binding.instanceSlots, 25);
    assert.equal(binding.slots, 91);
    assert.equal(binding.ctx, 131072);
    assert.equal(binding.perInstanceCtx, Math.floor(131072 / 25));
  }
  const pool = normalizeRunnerSlots({ slots: { 1: { active: true, instance_slots: 4, bound_window_count: 3 } } });
  mergeBoundLeadsIntoPool(pool, []);
  assert.equal(pool.slots[1].freeInstanceSlots, 1);
});

test('only active profile usage and one matched recent GPU produce a Colab quote', () => {
  const now = Date.now();
  const auth = { authenticated: true, profile: 'chosen', rate_cu_hr: 3.64, balance_cu: 76, active_assignments: 1,
    accounts: [{ key: 'chosen', authenticated: true, session_details: [{ hardware: 'NVIDIA L4' }] }] };
  const raw = pricingFromActiveAccount(auth, now);
  raw.accounts.other = { rate_cu_hr: 6, balance_cu: 500, assignments_count: 1 };
  const live = extractLivePricing(raw, null, now);
  assert.equal(instanceUsageLabel(live, now), 'Account 3.64 CU/h · 76.0 CU left');
  assert.equal(instanceRateLabel(live, 'l4', now), '3.64 CU/h');
  assert.equal(instanceRateLabel(live, 'g4', now), 'No quote');
  assert.equal(instanceRateLabel(live, 'l4', now + 120_000), 'No quote');
  for (const change of [{ simulated: true }, { source: 'fallback' }, { active_profile: 'missing' }, { fetched_epoch: (now - 120001) / 1000 }]) {
    assert.equal(instanceRateLabel(extractLivePricing({ ...raw, ...change }, live, now), 'l4', now), 'No quote');
  }
  for (const item of [{ observed_account: 'other' }, { source: 'observed_log' }, { live_now: false }, { rate_cu_hr: 1 }]) {
    const changed = structuredClone(raw);
    Object.assign(changed.accounts.chosen.targets.l4, item);
    assert.equal(instanceRateLabel(extractLivePricing(changed, null, now), 'l4', now), 'No quote');
  }
  raw.accounts.chosen.assignments_count = 2;
  assert.equal(instanceRateLabel(extractLivePricing(raw), 'l4'), 'No quote');
  assert.equal(instanceUsageLabel(extractLivePricing(raw)), 'Account 3.64 CU/h · 76.0 CU left');
  const unknownSize = pricingFromActiveAccount({ ...auth, accounts: [{ ...auth.accounts[0], session_details: [{hardware: 'A100'}] }] });
  assert.equal(instanceRateLabel(extractLivePricing(unknownSize), 'a100'), 'No quote');
  const invalid = extractLivePricing({ accounts: { a: { balance_cu: 900 } }, targets: { g4: { rate_cu_hr: 12, source: 'estimate' } } });
  assert.equal(instanceUsageLabel(invalid), 'Colab usage unavailable');
  assert.equal(instanceRateLabel(invalid, 'g4'), 'No quote');
});

async function fixture(t, profile = null, options = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'instances-hub-test-')));
  const managed = path.join(home, 'managed.json');
  const runner = path.join(home, 'runner');
  const managerPath = path.join(home, 'te-instance-manager');
  const log = path.join(home, 'calls.ndjson');
  const failure = path.join(home, 'failure');
  const state = path.join(home, 'pool.json');
  const hook = (file, text) => fs.writeFileSync(file, '#!/usr/bin/env node\nconst fs = require("node:fs"), args = process.argv.slice(2);\n' +
    'const print = (data) => console.log(JSON.stringify(data));\n' +
    'fs.appendFileSync(' + JSON.stringify(log) + ', JSON.stringify(args) + "\\n");\n' + text, { mode: 0o700 });
  const saveRentals = (rows) => fs.writeFileSync(managed, JSON.stringify(rows));
  saveRentals([]);
  hook(managerPath, [
    'const instances = JSON.parse(fs.readFileSync(' + JSON.stringify(managed) + '));',
    'if (args[0] !== "managed" || args.at(-1) !== "--json") process.exit(2);',
    'if (args[1] === "list") print({ok:true, instances});',
    'else if (args[1] === "status") print({ok:true, instance:instances.find((i) => i.id===args[2])});',
    'else process.exit(3);',
  ].join('\n'));
  fs.writeFileSync(state, JSON.stringify({}));
  hook(runner, [
    'const state = ' + JSON.stringify(state) + ', failure = ' + JSON.stringify(failure) + ';',
    'const slots=JSON.parse(fs.readFileSync(state));',
    'const value = (key) => args.includes(key) ? args[args.indexOf(key)+1] : null;',
    'const slot=Number(value("--slot")||1);',
    'if (fs.existsSync(failure) && fs.readFileSync(failure, "utf8")===args[0]) print({ok:false,code:"TEST_FAILURE",error:"Simulated failure"});',
    'else if (args[0]==="status") print({ok:true,desktop:{healthy:true},slots,...' +
      JSON.stringify(profile ? { colab_auth: { authenticated: true, profile } } : {}) + '});',
    'else if (["launch","hot-swap"].includes(args[0])) {',
    ' const locked_preset_config=JSON.parse(value("--locked-preset-config"));',
    ' slots[slot]={active:true,healthy:true,slot,allocation_id:"allocation-"+slot,...locked_preset_config,locked_preset_config};',
    ' fs.writeFileSync(state,JSON.stringify(slots));print({ok:true,slot,allocation_id:"allocation-"+slot});',
    '} else if (args[0]==="attach") {',
    ' print({ok:true,slot,allocation_id:"allocation-"+slot,target:slots[slot]?.target});',
    '} else print({ok:true,slot});',
  ].join('\n'));
  fs.writeFileSync(path.join(home, 'instance-runner.json'), JSON.stringify({ command: runner }));
  const prev = process.env.TEHARNESS_MANAGED_RUNNER;
  process.env.TEHARNESS_MANAGED_RUNNER = managerPath;
  const srv = createHarnessServer({ stateDir: home, host: '127.0.0.1', port: 0, workspaceDir: home,
    execMode: 'live-cli', probeVersionsOnStart: false, attachConnectors: false, quiet: true, ...options });
  const { url } = await srv.listen();
  t.after(async () => {
    await srv.close();
    if (prev == null) delete process.env.TEHARNESS_MANAGED_RUNNER;
    else process.env.TEHARNESS_MANAGED_RUNNER = prev;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const token = readOperatorToken(home);
  const im = async (...args) => {
    const { stdout } = await exec(process.execPath, [cli, 'im', ...args, '--url', url, '--json'],
      { env: { ...process.env, TEHARNESS_OPERATOR_TOKEN: token } });
    return JSON.parse(stdout);
  };
  const request = async (ep, body, status = 200) => {
    const result = await fetch(url + '/api/' + ep, {
      method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
      headers: { Authorization: 'Bearer ' + token, Connection: 'close', 'Content-Type': 'application/json' },
    });
    const data = await result.json();
    if (status) assert.equal(result.status, status, ep + ': ' + (data.error || result.status));
    return data;
  };
  const calls = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return { im, request, saveRentals, calls, failure, url, token, home };
}

test('The source inventory follows the registered Agent Launcher routes and tab', async () => {
  const root = path.resolve(import.meta.dirname, '..');
  const { stdout } = await exec(process.execPath, [cli, '--help']);
  const { inventory, errors } = inspectSources(root, stdout);
  assert.deepEqual(errors, []);
  assert.ok(Array.isArray(inventory.cliCommands) && inventory.cliCommands.length > 0);
  assert.ok(Array.isArray(inventory.tuiSlashCommands) && inventory.tuiSlashCommands.length > 0);
  for (const method of ['GET accounts', 'GET catalog', 'GET managed', 'GET pricing', 'POST accounts/free',
    'POST accounts/use', 'POST attach', 'POST cancel', 'POST detach', 'POST estimate', 'POST hot-swap',
    'POST launch', 'POST limit', 'POST managed/join', 'POST oauth/finish', 'POST oauth/start', 'POST race', 'POST stop', 'POST tools']) {
    const route = method.replace(' ', ' /api/instances/');
    assert.ok(inventory.routes.includes(route), route);
  }
});

test('Instance routes keep account state per hub and preserve hub error handling', async (t) => {
  const a = await fixture(t, 'fixture-one');
  await a.request('instances/catalog');
  assert.equal((await a.request('state')).cloudAccount?.profile, 'fixture-one');
  await t.test('a second hub has a different runner and no inherited profile', async (sub) => {
    const b = await fixture(sub, 'fixture-two');
    assert.equal((await b.request('state')).cloudAccount?.profile, undefined);
    await b.request('instances/catalog');
    assert.equal((await b.request('state')).cloudAccount?.profile, 'fixture-two');
    assert.equal((await a.request('state')).cloudAccount?.profile, 'fixture-one');
  });
  const missing = await a.request('instances/not-an-operation', null, 404);
  assert.equal(missing.error, 'not_found');
  const bad = await fetch(a.url + '/api/instances/limit', {
    method: 'POST', body: '{', headers: { Authorization: 'Bearer ' + a.token, Connection: 'close', 'Content-Type': 'application/json' },
  });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error, 'invalid_json');
  assert.equal((await a.request('instances/catalog?quick=1')).ok, true);
});

test('A managed lead invokes a workspace tool and reports its result to the same model', async (t) => {
  const hub = await fixture(t);
  const { im, request, saveRentals, calls, home } = hub;
  const fileName = 'probe-' + path.basename(home) + '.txt';
  const value = 'managed-probe-only-17';
  fs.writeFileSync(path.join(home, fileName), value);
  const seen = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{"data":[{"id":"managed-test"}]}');
    }
    if (req.url !== '/v1/chat/completions') { res.writeHead(404); return res.end(); }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    seen.push(JSON.parse(raw));
    const delta = seen.length === 1
      ? { tool_calls: [{ index: 0, id: 'read-local', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: fileName }) } }] }
      : { content: 'Seen' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((r) => server.close(r)));
  const id = 'tegpu-' + 'd'.repeat(24);
  saveRentals([{ id, status: 'running', model: 'managed-test', gpu_id: 'GPU', tools: true,
    endpoint_url: 'http://127.0.0.1:' + server.address().port + '/v1' }]);
  const invalid = await request('instances/managed/join', { id, workspaceId: 'ws-stale' }, 409);
  assert.equal(invalid.code, 'WORKSPACE_NOT_FOUND');
  assert.equal(fs.existsSync(path.join(home, 'calls.ndjson')), false, 'Reject a stale workspace before calling Agent Launcher');
  const workspaceId = (await request('workspaces')).defaultWorkspaceId;
  const joined = await im('managed', 'join', id, '--workspace-id', workspaceId, '--subagents', '0');
  await request('leads/' + joined.leadId + '/message', { text: 'Read the sample.' }, null);
  let lead;
  await eventually(async () => {
    lead = (await request('state')).leads.find((l) => l.id === joined.leadId);
    return seen.length >= 2 && lead.status !== 'working' && !lead.messages.at(-1)?.streaming;
  }, 'Managed tool turn did not finish');
  assert.equal(seen.length, 2);
  assert.equal(lead.workspaceId, workspaceId);
  assert.equal(lead.workspace, fs.realpathSync(home));
  assert.ok(seen.every((s) => s.model === 'managed-test'));
  assert.ok(seen[0].tools.some((t) => t.function.name === 'read_file'));
  assert.ok(!seen[0].tools.some((t) => t.function.name === 'spawn_subagent'));
  assert.ok(!JSON.stringify(seen[0]).includes(value));
  const result = seen[1].messages.find((m) => m.role === 'tool');
  assert.equal(result.tool_call_id, 'read-local');
  assert.ok(result.content.includes(value));
  const answer = lead.messages.at(-1);
  assert.equal(answer.text, 'Seen');
  assert.equal(answer.toolEvents.length, 1);
  assert.equal(answer.toolEvents[0].name, 'read_file');
  assert.equal(answer.toolEvents[0].status, 'done');
  assert.ok(calls().every(([verb]) => ['managed', 'status', 'hpcc', 'preflight'].includes(verb)));
  assert.ok(!calls().some(([verb]) => ['launch', 'hot-swap', 'attach', 'stop', 'cancel'].includes(verb)));
});

test('Managed leads discover the real ToolsEngine and read workspace files with and without Fleet', async (t) => {
  for (const mode of ['normal', 'no-fleet', 'disabled']) {
    await t.test(mode, async (sub) => {
      const { im, request, saveRentals, calls, home } = await fixture(sub, null,
        mode === 'no-fleet' ? { enableFleetHub: false, attachConnectors: undefined }
          : { enableFleetHub: false, attachConnectors: mode !== 'disabled' });
      const file = 'workspace-check.txt', marker = 'engine-proof-' + path.basename(home);
      fs.writeFileSync(path.join(home, file), marker + '\n');
      const seen = [], id = 'tegpu-' + 'e'.repeat(24);
      const model = 'engine-model';
      const server = http.createServer(async (req, res) => {
        if (req.url === '/v1/models') {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ data: [{ id: model }] }));
        }
        if (req.url !== '/v1/chat/completions') { res.writeHead(404); return res.end(); }
        let raw = '';
        for await (const chunk of req) raw += chunk;
        seen.push(JSON.parse(raw));
        const tool = (key, name, args) => ({ tool_calls: [{
          index: 0, id: key, type: 'function', function: { name, arguments: JSON.stringify(args) },
        }] });
        const delta = mode !== 'disabled' && seen.length === 1
          ? tool('discover', 'mcp_list_tools', { server: 'toolsengine', limit: 100 })
          : seen.length === 2 ? tool('read', 'mcp_call_tool', {
              server: 'toolsengine', name: 'workspace_read_file', arguments: { path: file },
            })
            : { content: 'Done.' };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\ndata: [DONE]\n\n');
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      sub.after(() => new Promise((r) => server.close(r)));
      saveRentals([{ id, status: 'running', model, gpu_id: 'GPU', tools: true,
        endpoint_url: 'http://127.0.0.1:' + server.address().port + '/v1' }]);
      const joined = await im('managed', 'join', id, '--subagents', '0');
      await request('leads/' + joined.leadId + '/message', { text: 'Read the workspace file using ToolsEngine.' }, null);
      let lead;
      await eventually(async () => {
        lead = (await request('state')).leads.find((l) => l.id === joined.leadId);
        return seen.length && lead.status !== 'working' && !lead.messages.at(-1)?.streaming;
      }, 'ToolsEngine turn did not complete');
      assert.equal(lead.workspace, fs.realpathSync(home));
      const answer = lead.messages.at(-1);
      assert.equal(answer.text, 'Done.');
      const names = seen[0].tools.map((tool) => tool.function.name);
      assert.ok(!names.includes('spawn_subagent'));
      if (mode === 'disabled') {
        assert.equal(seen.length, 1);
        assert.ok(!names.includes('mcp_call_tool'));
        return;
      }
      assert.equal(seen.length, 3);
      assert.ok(seen.every((body) => body.model === model));
      assert.ok(names.includes('mcp_list_tools') && names.includes('mcp_call_tool'));
      assert.match(seen[0].messages[0].content, /toolsengine/);
      assert.ok(!JSON.stringify(seen.slice(0, 2)).includes(marker));
      const listed = seen[1].messages.find((m) => m.role === 'tool' && m.tool_call_id === 'discover');
      const inventory = JSON.parse(listed.content);
      assert.equal(inventory.ok, true, JSON.stringify(inventory.errors));
      if (mode === 'no-fleet') assert.deepEqual(inventory.servers, ['toolsengine']);
      else assert.ok(inventory.servers.includes('computer'));
      assert.equal(inventory.truncated, false);
      assert.ok(inventory.tools.some((t) => t.name === 'workspace_read_file'));
      assert.ok(!inventory.tools.some((t) => /^(browser|desktop)[._]/.test(t.name)));
      const result = seen[2].messages.find((m) => m.role === 'tool' && m.tool_call_id === 'read');
      assert.ok(result.content.includes(marker), result.content.slice(0, 120));
      assert.deepEqual(answer.toolEvents.map((e) => [e.name, e.status]),
        [['mcp_list_tools', 'done'], ['mcp_call_tool', 'done']]);
      assert.ok(calls().every(([verb]) => ['managed', 'status', 'hpcc', 'preflight'].includes(verb)));
  assert.ok(!calls().some(([verb]) => ['launch', 'hot-swap', 'attach', 'stop', 'cancel'].includes(verb)));
    });
  }
});

test('A second operator engine coexists with ToolsEngine and respects workspace and individual exclusions', (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'slot-catalog-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'operator.json');
  const example = { command: process.execPath, args: [cli, 'connector', 'toolsengine', dir, '--no-browser'] };
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { te_engine: example, optout: { ...example, disabled: true } } }));
  const bridge = createFleetHubBridge({ operatorMcpConfigFile: file, enabled: false, stateDir: dir, quiet: true });
  const names = (hostMcps, excluded = '') => {
    const cat = bridge.ensureLeadMcpCatalog({ leadId: 'lead-probe', provider: 'custom', cwd: dir, hostMcps });
    const config = operatorMcp({ mcpConfigFile: cat.catalogPath, env: { TEHARNESS_EXCLUDED_MCPS: excluded } });
    return config.stdio.map((s) => s.name);
  };
  assert.ok(names('shared').includes('te_engine'));
  assert.ok(names('shared').includes('toolsengine'));
  assert.ok(!names('workspace').includes('te_engine'));
  assert.ok(!names('shared', 'te_engine').includes('te_engine'));
  assert.ok(!names('shared', 'toolsengine').includes('toolsengine'));
  assert.ok(!names('shared').includes('optout'));
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { toolsengine: { ...example, disabled: true } } }));
  assert.ok(!names('shared').includes('toolsengine'));
});

// A disposable stdio peer exercises the shared TESolo protocol. No real
// profiles, conversations, servers, or model credentials are used.
function samplePeer(root) {
  const executable = path.join(root, 'tesolo-native');
  fs.writeFileSync(executable, [
    '#!/usr/bin/env node',
    'const args = process.argv.slice(2);',
    'const fs = require("node:fs"), dir = args.at(-1);',
    'if (args.at(-2) !== "--workspace" || dir !== process.cwd()) process.exit(2);',
    'const print = (v) => process.stdout.write(JSON.stringify(v)+"\\n");',
    'if (args[0]==="--tools-list" && args[1]==="--json") {',
    '  print({modes:["off","on","full","sample","empty","--invalid"]});',
    '} else if (args[0]==="--tools-mcp" && args[1]==="--tools") {',
    '  const mode=args[2];',
    '  if (!["full","sample","empty"].includes(mode)) process.exit(3);',
    '  const tools = mode==="empty" ? [] : Array.from({length:214}, (_,i) => ({name:"sample_"+i, inputSchema:{type:"object"}, annotations:{readOnlyHint:i!==0}}));',
    '  require("node:readline").createInterface({input:process.stdin}).on("line", (line)=>{',
    '    const {id,method,params}=JSON.parse(line); if(id==null)return;',
    '    const result = method==="initialize" ? {protocolVersion:"2025-03-26",capabilities:{tools:{}},serverInfo:{name:"sample",version:"1"}}',
    '      : method==="tools/list" ? {tools}',
    '      : {content:[{type:"text",text:mode+" read "+params.name+" "+fs.readFileSync("example.txt","utf8")}]};',
    '    print({jsonrpc:"2.0",id,result});',
    '  });',
    '} else process.exit(4);',
  ].join('\n'), {mode:0o700});
  return executable;
}

test('Optional tool sets honor connector exclusions, read-only mode and discovery pagination', async (t) => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'extra-connector-')));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, 'example.txt'), 'fixture');
  const nativePath = samplePeer(cwd);
  const options = { lead: { modelInstance: {} }, local: true, connectors: true, cwd, nativePath, workspace: {} };
  for (const change of [{ connectors: false }, { workspace: { hostMcps: 'workspace' } }, { workspace: { fencedFolder: cwd } },
    { workspace: { isolatedKnowledge: true } }, { workspace: { managedBy: 'tesi' } }, { local: false }, { env: { TEHARNESS_EXCLUDED_MCPS: 'tevault' } }]) {
    const data = await discoverInstanceTools({ ...options, ...change, select: 'full' });
    assert.equal(data.spec, undefined);
    assert.deepEqual(data.modes, ['off', 'on']);
    assert.ok(data.notice);
  }
  const extra = await discoverInstanceTools({ ...options, select: 'full',
    env: { ...process.env, TEHARNESS_RUN_TOKEN: 'unused', SERVICE_API_KEY: 'unused' } });
  assert.equal(extra.spec?.env.TEHARNESS_RUN_TOKEN, undefined);
  assert.equal(extra.spec?.env.SERVICE_API_KEY, undefined);
  assert.ok(extra.spec);
  const client = createMcpToolClient({ cwd, tesolo: extra.spec });
  t.after(() => client.close());
  const page = await client.listTools({ server: 'tesolo', limit: 200 });
  assert.equal(page.nextOffset, 200);
  assert.equal(page.total, 214);
  const rest = await client.listTools({ server: 'tesolo', offset: page.nextOffset });
  assert.equal(rest.tools.length, 14);
  assert.equal(rest.truncated, false);
  assert.equal(rest.tools[0].name, 'sample_200');
  const read = await client.listTools({ server: 'tesolo', readOnly: true });
  assert.equal(read.total, 213);
  assert.ok(!read.tools.some((tool) => tool.name === 'sample_0'));
  for (const name of ['sample_0', 'absent']) {
    const denied = await client.callTool({ server: 'tesolo', name, readOnly: true });
    assert.equal(denied.ok, false);
  }
  assert.equal((await client.callTool({ server: 'tesolo', name: 'sample_1', readOnly: true })).ok, true);
});

test('GPU lead /tools stays per lead, preserves normal MCPs and reports loss of an optional tool set', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'slot-tools-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const nativePath = samplePeer(dir);
  const hub = await fixture(t, null, { enableFleetHub: false, attachConnectors: true, teSoloNative: nativePath });
  const { im, request, saveRentals, home } = hub;
  fs.writeFileSync(path.join(home, 'example.txt'), 'proof');
  const seen = [];
  const model = 'tools-model';
  const server = http.createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: model }] }));
    }
    if (req.url !== '/v1/chat/completions') { res.writeHead(404); return res.end(); }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    seen.push(body);
    const callExtra = /(?:^|[, ])tesolo(?:,|\.)/.test(body.messages[0].content) && body.messages.at(-1).role === 'user';
    const delta = callExtra ? { tool_calls: [{ index: 0, id: 'read', type: 'function', function: {
      name: 'mcp_call_tool', arguments: JSON.stringify({ server: 'tesolo', name: 'sample_201', arguments: {} }),
    } }] } : { content: 'Done.' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((r) => server.close(r)));
  const id = 'tegpu-' + '8'.repeat(24);
  saveRentals([{ id, status: 'running', model, gpu_id: 'GPU', tools: true,
    endpoint_url: 'http://127.0.0.1:' + server.address().port + '/v1' }]);
  const { leadId } = await im('managed', 'join', id, '--instance-slots', '2', '--name', 'Tools sample');
  const sibling = await im('managed', 'join', id);
  const initial = await im('tools', leadId);
  assert.equal(initial.mode, 'on');
  assert.deepEqual(initial.modes, ['off','on','full','sample','empty']);
  assert.equal((await request('instances/tools', {leadId, mode:'--bad'},400)).code, 'INVALID_TOOL_MODE');
  for (const mode of ['empty', 'missing']) {
    assert.equal((await request('instances/tools', {leadId, mode},409)).code, 'TOOL_MODE_UNAVAILABLE');
  }
  let turnSeq = 0;
  const turn = async (count) => {
    seen.length = 0;
    await request('leads/' + leadId + '/message', { text: 'Check this tool set #' + (++turnSeq) + '.' }, null);
    let lead;
    await eventually(async () => {
      lead = (await request('state')).leads.find((l) => l.id === leadId);
      return seen.length && lead.status !== 'working' && !lead.messages.at(-1)?.streaming;
    }, 'Tools turn did not finish');
    assert.equal(seen.length, count);
    return lead.messages.at(-1);
  };
  const narrow = await terminal(hub, 40, 14, ['/too', 'ls', '\r', [54, 16], [40, 14], '\x1b[B', '\r', '/too', '\t', '\x1b'],
    ['Tools sample', 'Choose lead tools', '/tools', 'TEHarness + TESolo', 'Using on', 'Using on', 'full', 'Tools full',
      'Choose lead tools', 'Using full', 'Tools sample'], 'leads', '--lead', leadId);
  assert.match(narrow[1], /\/tools  Choose lead tools/);
  assert.doesNotMatch(narrow[1], /off\|on\|…/);
  for (const idx of [3, 4, 5]) {
    for (const label of ['off', 'Chat only', 'TEHarness tools', 'TEHarness + TESolo', 'sample', 'Enter apply', 'Esc close']) {
      assert.ok(narrow[idx].includes(label), label);
    }
  }
  assert.match(narrow[6], /▸\s+full/);
  assert.equal((await im('tools', leadId)).mode, 'full');
  const frames = await terminal(hub, 108, 34, ['/tools off', '\r'], ['Tools sample', '/tools off', 'Tools off'], 'leads', '--lead', leadId);
  assert.match(frames.at(-1), /Tools off/);
  assert.equal((await im('tools', leadId)).mode, 'off');
  await im('limit', leadId, '6K');
  const answer = await turn(1);
  assert.equal(answer.text, 'Done.');
  assert.equal(Object.hasOwn(seen[0], 'tools'), false);
  assert.equal((await im('tools', sibling.leadId)).mode, 'on');
  assert.equal((await im('tools', leadId, 'on')).mode, 'on');
  await turn(1);
  assert.match(seen[0].messages[0].content, /toolsengine/);
  for (const mode of ['full', 'sample']) {
    const chosen = await im('tools', leadId, mode);
    assert.equal(chosen.mode, mode);
    assert.equal(chosen.effective, mode);
    assert.equal(chosen.spec, undefined);
    assert.ok(!JSON.stringify(chosen).includes(nativePath));
    assert.equal((await turn(2)).text, 'Done.');
    assert.match(seen[0].messages[0].content, /toolsengine/);
    assert.equal(seen[1].messages.at(-1).role, 'tool');
    assert.ok(seen[1].messages.at(-1).content.includes(mode + ' read sample_201 proof'));
  }
  fs.renameSync(nativePath, nativePath + '-unavailable');
  const status = await im('tools', leadId);
  assert.equal(status.mode, 'sample');
  assert.equal(status.effective, 'on');
  assert.ok(status.notice);
  assert.match((await turn(1)).text, /Using standard TEHarness tools/);
  assert.match(seen[0].messages[0].content, /toolsengine/);
  assert.equal((await im('tools', leadId, 'off')).mode, 'off');
});

test('Personal GGUF keeps chat, never sends tools and rejects unsolicited tool calls', async (t) => {
  const hub = await fixture(t);
  const { im, request, saveRentals } = hub;
  const seen = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{"data":[{"id":"my-chat-model.gguf"}]}');
    }
    if (req.url !== '/v1/chat/completions') { res.writeHead(404); return res.end(); }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    seen.push(JSON.parse(raw));
    const delta = seen.length === 2
      ? { tool_calls: [{ index: 0, id: 'no-op', type: 'function', function: { name: 'mcp_list_tools', arguments: '{}' } }] }
      : { content: 'Chat works.' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((r) => server.close(r)));
  const id = 'tegpu-' + 'f'.repeat(24);
  const row = { id, status: 'running', model: 'my-chat-model.gguf', gpu_id: 'Rental GPU',
    endpoint_url: 'http://127.0.0.1:' + server.address().port + '/v1' };
  saveRentals([{ ...row, tools: false }]);
  const joined = await im('managed', 'join', id, '--instance-slots', '2', '--subagents', '4');
  assert.equal(joined.leadInstance.tools, false);
  assert.deepEqual((await im('tools', joined.leadId)).modes, ['off']);
  const chatMenu = await terminal(hub, 40, 16, ['/tools', '\r'], ['my-chat', 'Choose lead tools', 'Using off'],
    'leads', '--lead', joined.leadId);
  assert.match(chatMenu[2], /cannot call/);
  assert.doesNotMatch(chatMenu[2], /TEHarness \+ TESolo/);
  for (const mode of ['on', 'full']) {
    assert.equal((await request('instances/tools', { leadId: joined.leadId, mode }, 409)).code, 'TOOL_MODE_UNAVAILABLE');
  }
  assert.equal(joined.leadInstance.maxConcurrentSubagents, 0);
  assert.match(formatLeadInstanceBadge({ modelInstance: joined.leadInstance }).text, /Chat only/);
  const listed = (await im('managed', 'list')).instances[0];
  assert.equal(listed.tools, false);
  assert.equal(listed.boundLeads[0].tools, false);
  const frames = await terminal(hub, 108, 34, ['t'], ['GPU AGENT LAUNCHER', 'Chat only'], 'instances');
  assert.match(frames[1], /Chat only/);
  const turn = async (leadId, count) => {
    await request('leads/' + leadId + '/message', { text: 'Synthetic chat #' + count }, null);
    let lead;
    await eventually(async () => {
      lead = (await request('state')).leads.find((l) => l.id === leadId);
      return seen.length >= count && lead.status !== 'working' && !lead.messages.at(-1)?.streaming;
    }, 'Chat did not finish');
    assert.equal(seen.length, count, 'Never send a follow-up for a disabled tool call');
    assert.equal(lead.modelInstance.tools, false);
    assert.equal(lead.modelInstance.maxConcurrentSubagents, 0);
    const body = seen.at(-1);
    assert.equal(body.model, row.model);
    assert.equal(Object.hasOwn(body, 'tools'), false);
    assert.equal(Object.hasOwn(body, 'tool_choice'), false);
    assert.doesNotMatch(JSON.stringify(body.messages), /Available workspace tools|Workspace directory:|spawn_subagent|mcp_list_tools|Agent Launcher:/);
    const msg = lead.messages.at(-1);
    assert.equal(msg.toolEvents?.length || 0, 0);
    return msg.text;
  };
  assert.equal(await turn(joined.leadId, 1), 'Chat works.');
  // Older managers omit the flag. Preserve a chat-only binding until the
  // user explicitly reconnects. Ignore requests for extra subagents.
  saveRentals([row]);
  assert.match(await turn(joined.leadId, 2), /No tools were run/);
  const enabled = await im('managed', 'join', id);
  assert.equal(enabled.leadInstance.tools, true);
  saveRentals([{ ...row, tools: false }]);
  assert.equal(await turn(enabled.leadId, 3), 'Chat works.');
  saveRentals([]);
  const offline = (await im('managed', 'list')).instances[0];
  assert.equal(offline.tools, false);
  assert.equal(offline.ready, false);
});

test('A chat-only provider never initializes MCP or processes a tool call in an SSE reply', async () => {
  // Python-loop equivalent of the old Node-only guard: the loop only speaks
  // SSE, and with toolsEnabled:false it loads no MCP servers (even when an
  // mcpSpec is supplied), so an unsolicited tool call is answered with
  // "Tools are off." instead of being executed, and the turn continues.
  // The Node loop rejected it outright (ok:false, /No tools were run/);
  // the Python loop records the attempted call and replies normally.
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-only-'));
  const seen = [];
  const server = http.createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions') { res.writeHead(404); return res.end(); }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    seen.push(body);
    assert.ok(!body.tools && !body.tool_choice, 'chat-only request must carry no tools');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (seen.length === 1) {
      res.end('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [
        { index: 0, id: 'dummy', type: 'function', function: { name: 'mcp_list_tools', arguments: '{}' } },
      ] } }] }) + '\n\ndata: [DONE]\n\n');
    } else {
      res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: 'Chat works.' } }] }) + '\n\ndata: [DONE]\n\n');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const res = await runTesoloApiTurn({
      protocol: 'openai', baseUrl: `http://127.0.0.1:${server.address().port}`,
      apiKey: 'k', model: 'fake', prompt: 'Hi', cwd: ws, toolsEnabled: false,
      runtimeRoot: path.resolve(import.meta.dirname, '..'),
      mcpSpec: {
        command: process.execPath,
        args: [path.join(path.resolve(import.meta.dirname, '..'), 'server', 'lib', 'tesolo-mcp-server.mjs'), '--cwd', ws, '--mode', 'READ'],
        env: {}, timeout: 60,
      },
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.text, 'Chat works.');
    assert.equal(seen.length, 2);
    assert.equal(res.toolCalls.length, 1);
    assert.equal(res.toolCalls[0].name, 'mcp_list_tools');
    const toolMsg = seen[1].messages.find((m) => m.role === 'tool');
    assert.equal(toolMsg.tool_call_id, 'dummy');
    assert.equal(toolMsg.content, 'Tools are off. Answer without calling tools.');
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('ToolsEnabled CLI and full tool-capable lead use the selected rental only, respect per-lead limits and detach safely', async (t) => {
  const hub = await fixture(t);
  const { im, request, saveRentals, calls } = hub;
  assert.deepEqual(await im('managed', 'list'), { ok: true, instances: [] });
  const seen = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{"data":[{"id":"my-private-model"}]}');
    }
    if (req.url !== '/v1/chat/completions') { res.writeHead(404); return res.end(); }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    seen.push({ model: body.model, tokens: body.max_tokens, tools: body.tools.map((x) => x.function.name) });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"choices":[{"delta":{"content":"Good"}}]}\n\ndata: [DONE]\n\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((r) => server.close(r)));
  const id = 'tegpu-' + 'a'.repeat(24);
  const row = { id, status: 'running', model: 'my-private-model', gpu_id: 'GPU', endpoint_url: 'http://127.0.0.1:' + server.address().port + '/v1', ignored: 'private' };
  saveRentals([row]);
  const listed = await im('managed', 'list');
  assert.equal(listed.instances.length, 1);
  assert.equal(listed.instances[0].ready, true);
  assert.ok(!JSON.stringify(listed).includes('private"'));
  const joined = await im('managed', 'join', id, '--instance-slots', '2', '--name', 'Rental lead', '--output-limit', '12K', '--ctx', '96K');
  assert.equal(joined.managedId, id);
  assert.equal(joined.leadInstance.outputLimit, 12288);
  assert.equal(joined.leadInstance.ctx, 98304);
  assert.equal(joined.leadInstance.model, row.model);
  assert.equal(joined.state, undefined);
  const leadStart = await terminal(hub, 108, 34, [], ['Rental lead'], 'leads', '--lead', joined.leadId);
  assert.match(leadStart[0], /Rental lead/);
  const second = await im('managed', 'join', id);
  const full = await request('instances/managed/join', { id }, 409);
  assert.equal(full.code, 'INSTANCE_SLOTS_FULL');
  const occupied = await im('managed', 'list');
  assert.equal(occupied.instances[0].boundCount, 2);
  const slot = await request('instances/catalog');
  assert.equal(slot.desktop.boundLeads.length, 0);
  assert.equal(slot.slots[1].boundLeads.length, 0);
  assert.equal((await im('limit', joined.leadId, '16K')).outputLimit, 16384);
  await request('leads/' + joined.leadId + '/message', { text: 'Test connection.' }, null);
  await eventually(() => seen.length === 1, 'No turn reached the selected rental.');
  assert.equal(seen[0].tokens, 16384);
  assert.equal(seen[0].model, row.model);
  assert.ok(seen[0].tools.length >= 3, 'Normal TEHarness tool surface');
  assert.ok(seen[0].tools.includes('spawn_subagent'), 'Lead supports full subagent tools');
  assert.equal((await im('limit', joined.leadId, 'auto')).outputLimit, 8192);
  const cliError = (code) => (err) => {
    const data = JSON.parse(err.stdout);
    assert.equal(err.code, 1);
    assert.equal(data.ok, false);
    assert.equal(data.code, code);
    assert.ok(data.error);
    return true;
  };
  await assert.rejects(im('detach', second.leadId, '--if-managed', 'tegpu-' + 'b'.repeat(24)), cliError('INSTANCE_BINDING_CHANGED'));
  await assert.rejects(im('detach', second.leadId, '--if-managed', ''), cliError('INVALID_ARGUMENT'));
  assert.equal((await im('managed', 'list')).instances[0].boundCount, 2);
  await im('detach', second.leadId, '--if-managed', id);
  await assert.rejects(im('detach', second.leadId, '--if-managed', id), cliError('INSTANCE_DETACHED'));
  assert.equal((await im('managed', 'list')).instances[0].boundCount, 1);
  saveRentals([{ ...row, status: 'stopped' }]);
  await request('instances/managed/join', { id }, 409);
  saveRentals([{ ...row, endpoint_url: 'http://example.invalid/v1' }]);
  await request('instances/managed/join', { id }, 409);
  saveRentals([{ ...row, model: 'different-model' }]);
  await request('instances/managed/join', { id }, 409);
  await request('leads/' + joined.leadId + '/message', { text: 'Never reroute.' }, null);
  await eventually(async () => (await request('state')).leads.find((l) => l.id === joined.leadId).status !== 'working', 'Lead did not close a stale model turn');
  assert.equal(seen.length, 1);
  assert.ok(calls().every(([verb]) => ['managed', 'status', 'hpcc', 'preflight'].includes(verb)));
  assert.ok(!calls().some(([verb]) => ['launch', 'hot-swap', 'attach', 'stop', 'cancel'].includes(verb)));
});

test('failed runner calls cannot create a phantom lead, drop a binding, or stop another slot', async (t) => {
  const { im, request, calls, failure } = await fixture(t);
  const first = await im('preset', 'g4-solo-max', '--slot', '2', '--slots', '3', '--instance-slots', '2', '--ctx', '192K', '--idle-timeout', '0', '--output-limit', '10K');
  assert.equal(first.lead.modelInstance.outputLimit, 10240);
  assert.equal(first.lead.modelInstance.slots, 3);
  assert.equal(first.lead.modelInstance.idleTimeout, 15);
  const launch = calls().find(([command]) => command === 'launch');
  assert.equal(launch[launch.indexOf('--idle-timeout') + 1], '15');
  assert.equal(JSON.parse(launch[launch.indexOf('--locked-preset-config') + 1]).output_limit, 10240);
  const before = (await request('state')).leads.length;
  const firstAttach = calls().find(([command]) => command === 'attach');
  assert.equal(firstAttach[firstAttach.indexOf('--expected-allocation-id') + 1], 'allocation-2');
  assert.equal(firstAttach[firstAttach.indexOf('--window-id') + 1], first.leadId);
  await request('instances/cancel', { slot: 'all' }, 409);
  assert.ok(!calls().some(([command]) => command === 'cancel'));
  await request('instances/attach', { slot: 2, allocationId: 'stale' }, 409);
  assert.equal(calls().filter(([command]) => command === 'attach').length, 1);
  await assert.rejects(im('stop'));
  await assert.rejects(im('stop', 'auto'));
  fs.writeFileSync(failure, 'attach');
  await request('instances/attach', { slot: 2, leadAction: 'spawn' }, 409);
  assert.equal((await request('state')).leads.length, before);
  fs.writeFileSync(failure, 'detach');
  await request('instances/detach', { leadId: first.leadId }, 409);
  assert.equal((await request('instances/catalog')).slots[2].boundCount, 1);
  fs.writeFileSync(failure, 'stop');
  await request('instances/stop', { slot: 2 }, 409);
  assert.equal((await request('instances/catalog')).slots[2].boundCount, 1);
  await request('instances/stop', { slot: 'auto' }, 400);
  await request('instances/stop', { slot: 'bad' }, 400);
  await request('instances/attach', { slot: 1 }, 409);
  await request('instances/attach', { slot: 2, target: 't4' }, 409);
  assert.equal(calls().filter(([command]) => command === 'stop').length, 1);
  fs.writeFileSync(failure, '');
  const second = await im('join', '2');
  assert.equal(second.lead.modelInstance.outputLimit, 10240);
  await im('limit', second.lead.id, '9K');
  await im('tools', second.lead.id, 'off');
  await im('hot-swap', 'g4-solo-max', '--slot', '2', '--instance-slots', '2', '--idle-timeout', '1024', '--output-limit', '6K');
  const update = calls().find(([command]) => command === 'hot-swap');
  assert.equal(update[update.indexOf('--expected-allocation-id') + 1], 'allocation-2');
  const synced = (await request('state')).leads;
  assert.equal(synced.find((l) => l.id === first.lead.id).modelInstance.outputLimit, 6144);
  assert.equal(synced.find((l) => l.id === second.lead.id).modelInstance.outputLimit, 9216);
  assert.equal(synced.find((l) => l.id === second.lead.id).modelInstance.idleTimeout, 1024);
  assert.equal((await im('tools', first.leadId)).mode, 'on');
  assert.equal((await im('tools', second.lead.id)).mode, 'off');
  const outcome = await request('leads/' + first.leadId + '/end', {});
  assert.equal(outcome.colab.action, 'kept_for_sibling');
  const detach = calls().filter(([command]) => command === 'detach').at(-1);
  assert.equal(detach[detach.indexOf('--expected-allocation-id') + 1], 'allocation-2');
  assert.ok(!detach.includes('--stop-if-last'));
  const sole = await request('leads/' + second.lead.id + '/end', {});
  assert.equal(sole.colab.action, 'disconnected');
  assert.ok(calls().filter(([command]) => command === 'detach').at(-1).includes('--stop-if-last'));
  assert.equal(calls().filter(([command]) => command === 'stop').length, 1);
});

const terminalProbe = String.raw`
import sys, os, subprocess, pty, fcntl, select, struct, termios, re, json, time, signal
width, height = map(int, sys.argv[1:3])
events, expected = json.loads(sys.argv[3])
master, slave = pty.openpty()
def resize(w,h):
    fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH',h,w,0,0))
resize(width,height)
proc = subprocess.Popen(sys.argv[4:], stdin=slave,stdout=slave,stderr=slave,start_new_session=True)
os.close(slave)
def read_for(duration):
    data = b''
    deadline = time.monotonic()+duration
    while time.monotonic()<deadline:
        if select.select([master],[],[],.025)[0]:
            try: chunk = os.read(master,65536)
            except OSError: break
            if not chunk: break
            data += chunk
    return re.sub(r'\x1b\][^\x07]*?\x07|\x1b\[[0-9?;:>!<]*[ -/]*[@-~]','',data.decode('utf8','replace'))
def frame(index):
    # Slow hosts can take several seconds to load the initial snapshot. Wait
    # for each actual frame before typing the next key.
    deadline = time.monotonic()+12
    screen = read_for(.22)
    while expected[index] not in screen and proc.poll() is None and time.monotonic() < deadline:
        screen += read_for(.12)
    print(json.dumps(screen),flush=True)
    if expected[index] not in screen:
        raise AssertionError("Missing terminal frame "+str(index)+": "+expected[index])
try:
    frame(0)
    for i,item in enumerate(events,1):
        if isinstance(item,list):
            resize(*item)
            os.killpg(proc.pid, signal.SIGWINCH)
        else:
            os.write(master,item.encode())
        frame(i)
finally:
    try: os.killpg(proc.pid, signal.SIGTERM)
    except ProcessLookupError: pass
    proc.wait(timeout=5)
    os.close(master)
`;

async function terminal(hub, width, height, events, expected, ...args) {
  const res = await exec('python3', ['-c', terminalProbe, String(width), String(height), JSON.stringify([events, expected]),
    process.execPath, cli, 'tui', '--url', hub.url, '--view', ...args],
    { env: { ...process.env, TEHARNESS_OPERATOR_TOKEN: hub.token, TEHARNESS_INSTANCE_MANAGER: 'builtin', TERM: 'xterm-256color' }, timeout: 180000 });
  return res.stdout.trim().split('\n').map((s) => JSON.parse(s));
}

test('direct interactive Instances opens a live pool and ToolsEnabled in a narrow terminal', async (t) => {
  const hub = await fixture(t);
  const frames = await terminal(hub, 42, 16, ['t', 'g', 'v', '2', '$', '2', '\x1bOR', '95\r', '\x1bOS', '0\r', [108, 34]],
    ['GPU AGENT LAUNCHER', 'No active rentals', 'No active rentals', 'Active Pool',
      '› [2] Colab', 'Colab', 'Model & Pres', 'Concurrent', '95 requests', 'Idle', 'Off', 'F3 Conc 95'], 'instances');
  assert.match(frames[0], /GPU AGENT LAUNCHER/);
  assert.match(frames[1], /No active rentals/);
  assert.match(frames[2], /No active rentals/);
  assert.match(frames[3], /Active Pool/);
  assert.match(frames[4], /› \[2\] Colab/);
  assert.match(frames[5], /Colab/i);
  assert.match(frames[6], /Model & Pres|Configure/);
  assert.match(frames[7], /Concurrent/);
  assert.match(frames[8], /95 requests/);
  assert.match(frames[9], /Idle/);
  assert.match(frames[10], /Off/);
  assert.match(frames[11], /F3 Conc(?:urrent)? 95/);
  assert.doesNotMatch(frames.join(' '), /undefined|NaN|\$0\.00/);
  assert.ok(hub.calls().every((r) => ['status', 'account-status', 'managed', 'pricing', 'hpcc', 'preflight'].includes(r[0])));
});

test('Nebius live On-Demand and Preemptible (Spot) offers route, 30d telemetry, inverted-spot drop, and Colab metadata enforce 30s live freshness', async (t) => {
  const now = Date.now();
  const colabRaw = {
    ok: true,
    source: 'colab_ccu',
    fetched_epoch: now / 1000,
    active_profile: 'idle-acct',
    targets: {},
    accounts: {
      'idle-acct': {
        sampled_epoch: now / 1000,
        rate_cu_hr: 0,
        balance_cu: 396.4,
        assignments_count: 0,
        active_targets: [],
        targets: { g4: { source: 'unavailable', live_now: false, eligible: true } },
      },
      'busy-acct': {
        sampled_epoch: now / 1000,
        rate_cu_hr: 28.18,
        balance_cu: 1900,
        assignments_count: 3,
        active_targets: ['a100', 'g4', 'l4'],
        targets: {},
      },
    },
  };
  const parsedIdle = extractLivePricing(colabRaw, null, now);
  assert.equal(parsedIdle.source, 'live_colab');
  assert.equal(parsedIdle.targets.g4.eligible, true);
  assert.equal(parsedIdle.otherBurning.length, 1);
  assert.equal(parsedIdle.otherBurning[0].profile, 'busy-acct');
  assert.equal(parsedIdle.otherBurning[0].rateCuHr, 28.18);
  assert.deepEqual(parsedIdle.otherBurning[0].activeTargets, ['A100', 'G4', 'L4']);
  assert.equal(instanceUsageLabel(parsedIdle, now), 'Account 0.00 CU/h · 396.4 CU left');

  const parsedShared = extractLivePricing({ ...colabRaw, active_profile: 'busy-acct' }, null, now);
  assert.equal(instanceUsageLabel(parsedShared, now), 'Account 28.18 CU/h (A100+G4+L4) · 1900.0 CU left');
  assert.equal(instanceRateLabel(parsedShared, 'g4', now), 'No quote');

  const homogRaw = {
    ok: true,
    source: 'colab_ccu',
    fetched_epoch: now / 1000,
    active_profile: 'homog-acct',
    targets: {},
    accounts: {
      'homog-acct': {
        sampled_epoch: now / 1000,
        rate_cu_hr: 26.2,
        balance_cu: 400,
        assignments_count: 2,
        active_targets: ['a100', 'a100'],
        assignments: [{ target: 'a100' }, { target: 'a100' }],
        targets: {
          a100: { source: 'live_ccu_info', live_now: true, observed_account: 'homog-acct', rate_cu_hr: 13.1, eligible: true },
        },
      },
    },
  };
  const parsedHomog = extractLivePricing(homogRaw, null, now);
  assert.equal(instanceRateLabel(parsedHomog, 'a100', now), '13.10 CU/h');

  const deducedRaw = {
    ok: true,
    source: 'colab_ccu',
    fetched_epoch: now / 1000,
    active_profile: 'pair-acct',
    targets: {},
    accounts: {
      'pair-acct': {
        sampled_epoch: now / 1000,
        rate_cu_hr: 25.45,
        balance_cu: 900,
        assignments_count: 2,
        active_targets: ['a100', 'g4'],
        assignments: [{ target: 'a100' }, { target: 'g4' }],
        targets: {
          a100: { source: 'live_ccu_info', live_now: true, observed_account: 'pair-acct', rate_cu_hr: 13.1, eligible: true },
          g4: { source: 'live_ccu_info', live_now: true, observed_account: 'pair-acct', rate_cu_hr: 12.35, eligible: true },
        },
      },
    },
  };
  const parsedDeduced = extractLivePricing(deducedRaw, null, now);
  assert.equal(instanceRateLabel(parsedDeduced, 'a100', now), '13.10 CU/h');
  assert.equal(instanceRateLabel(parsedDeduced, 'g4', now), '12.35 CU/h');
  assert.equal(instanceRateLabel(parsedDeduced, 'h100', now), 'No quote');

  const hub = await fixture(t);
  const nebiusFile = path.join(hub.home, 'nebius-quote.json');
  const mgrPath = path.join(hub.home, 'te-instance-manager');
  fs.writeFileSync(mgrPath, `#!/usr/bin/env node
const fs = require("node:fs"), args = process.argv.slice(2);
if (args[0] === "nebius" && args.includes("--live") && args.includes("--json")) {
  const raw = JSON.parse(fs.readFileSync(${JSON.stringify(nebiusFile)}, "utf8"));
  if (raw.__stampNow) {
    delete raw.__stampNow;
    setTimeout(() => {
      raw.fetched_at = new Date().toISOString();
      console.log(JSON.stringify(raw));
      process.exit(0);
    }, 150);
    return;
  }
  console.log(JSON.stringify(raw));
  process.exit(0);
}
console.log(JSON.stringify({ ok: true, instances: [] }));
`, { mode: 0o700 });

  fs.writeFileSync(nebiusFile, JSON.stringify({
    __stampNow: true,
    source: 'live',
    refresh_seconds: 30,
    partial: false,
    gpus: [
      { name: 'H100', platform: 'gpu-h100-sxm', preset: '1gpu-16vcpu-200gb', region: 'eu-north1', tier: 'on_demand', vram: 80, available: 8, compute_usd_hr: 4.50, disk_usd_hr: 0.0107, total_usd_hr: 4.5107 },
      { name: 'H100', platform: 'gpu-h100-sxm', preset: '1gpu-16vcpu-200gb', region: 'eu-north1', tier: 'preemptible', vram: 80, available: 8, compute_usd_hr: 2.33, disk_usd_hr: 0.0107, total_usd_hr: 2.3407, on_demand_usd_hr: 4.5107, avg_30d_usd_hr: 1.4607, p95_30d_usd_hr: 2.3407, evict_30d_pct: 0.0, flat_spot: false },
      { name: 'RTX PRO 6000', platform: 'gpu-rtx6000', preset: '1gpu-16vcpu-96gb', region: 'uk-south2', tier: 'preemptible', vram: 96, available: 4, compute_usd_hr: 4.31, disk_usd_hr: 0.0107, total_usd_hr: 4.3207, on_demand_usd_hr: 1.8107, evict_30d_pct: 64.2 },
    ],
  }));
  const liveNeb = await hub.im('nebius', '--refresh');
  assert.equal(liveNeb.source, 'live');
  assert.equal(liveNeb.offers.length, 2); // inverted RTX PRO 6000 spot dropped!
  const od = liveNeb.offers.find((o) => o.tier === 'on_demand');
  const sp = liveNeb.offers.find((o) => o.tier === 'preemptible');
  assert.equal(od.label, 'H100');
  assert.equal(od.totalUsdHr, 4.5107);
  assert.equal(od.evict30dPct, 0);
  assert.equal(sp.label, 'H100');
  assert.equal(sp.totalUsdHr, 2.3407);
  assert.equal(sp.onDemandUsdHr, 4.5107);
  assert.equal(sp.savingsPct, 48);
  assert.equal(sp.avg30dUsdHr, 1.4607);
  assert.equal(sp.evict30dPct, 0.0);

  const spotOnly = await hub.im('nebius', '--spot');
  assert.equal(spotOnly.tier, 'preemptible');
  assert.equal(spotOnly.offers.length, 1);
  assert.equal(spotOnly.offers[0].tier, 'preemptible');

  const odOnly = await hub.im('nebius', '--on-demand');
  assert.equal(odOnly.tier, 'on_demand');
  assert.equal(odOnly.offers.length, 1);
  assert.equal(odOnly.offers[0].tier, 'on_demand');

  // Stale quote (>30s) is strictly rejected as unavailable
  fs.writeFileSync(nebiusFile, JSON.stringify({
    source: 'live',
    fetched_at: new Date(Date.now() - 60_000).toISOString(),
    refresh_seconds: 30,
    gpus: [{ name: 'H100', region: 'eu-north1', vram: 80, available: 8, total_usd_hr: 4.51 }],
  }));
  const staleNeb = await hub.im('nebius', '--refresh');
  assert.equal(staleNeb.source, 'unavailable');
  assert.deepEqual(staleNeb.offers, []);
});

test('ToolBuilder creates a preset and /tools completes and applies it to one lead', async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'preset-flow-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const hub = await fixture(t, null, { enableFleetHub: false, toolBuilderPrimaryDir: path.join(dir, 'presets'),
    toolBuilderCompatDir: path.join(dir, 'compat') });
  const id = 'tegpu-' + '8'.repeat(24);
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'test-model' }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  hub.saveRentals([{ id, status: 'running', model: 'test-model', gpu_id: 'GPU', tools: true,
    endpoint_url: 'http://127.0.0.1:' + server.address().port + '/v1' }]);
  const { leadId } = await hub.im('managed', 'join', id, '--instance-slots', '2', '--name', 'Preset test');
  const events = ['n', '\r', '\x1b[B', ' ', 's', 'custom1\r', '\r', '\x1b', '\x1b', '/tools ', 'custom1', '\r'];
  const expected = ['Create new preset', 'New preset', 'file_compare', 'file_compare', '1 enabled', 'Save preset as',
    '/tools custom1', 'TOOLBUILDER', 'Built-in presets', 'Preset test', 'Custom preset', 'custom1', 'Tools custom1'];
  await terminal(hub, 150, 40, events, expected, 'toolbuilder', '--lead', leadId);
  const sets = await hub.request('toolbuilder/toolsets');
  assert.equal(sets.toolsets.length, 1);
  assert.deepEqual(sets.toolsets[0].enabledTools, ['file_compare']);
  assert.equal(sets.toolsets[0].base, 'empty');
  assert.equal((await hub.request('leads/' + leadId + '/toolsengine')).toolset, 'custom1');
  assert.equal((await hub.request('state')).leads.find(l => l.id === leadId).modelInstance.toolsMode, 'custom1');
  await terminal(hub, 150, 40, ['/tools off', '\r', '/tools on', '\r'],
    ['Preset test', '/tools off', 'Tools off', '/tools on', 'Tools on'], 'leads', '--lead', leadId);
  assert.equal((await hub.request('leads/' + leadId + '/toolsengine')).toolset, 'on');
});
