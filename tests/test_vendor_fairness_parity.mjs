import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';

import {
  buildDriverLaunchSpec,
  createCliDriver,
  executeCustomCliTurn,
  parseAgyStreamLine,
} from '../server/lib/engine-drivers.mjs';
import { builtinCatalog, findModel } from '../server/lib/model-catalog.mjs';
import { provisionAgyMcp } from '../server/lib/operator-mcp.mjs';

function makeFakeProc() {
  const proc = new EventEmitter();
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.kill = () => {};
  const sent = [];
  let buf = '';
  proc.stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      sent.push(JSON.parse(buf.slice(0, i)));
      buf = buf.slice(i + 1);
    }
  });
  return { proc, sent, say: (obj) => proc.stdout.write(`${JSON.stringify(obj)}\n`) };
}

test('vendor fairness: claude, codex, antigravity, and grok all receive the exact TEHarness MCP toolkit', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-fairness-mcp-'));
  try {
    const catalog = path.join(tmp, 'lead-catalog.json');
    const toolkit = ['toolsengine', 'tevault', 'telogins', 'teci', 'knowledge', 'microvm', 'fleet', 'team-board'];
    const mcpServers = Object.fromEntries(
      toolkit.map((name) => [name, { command: process.execPath, args: ['-e', `console.log(${JSON.stringify(name)})`] }]),
    );
    fs.writeFileSync(catalog, JSON.stringify({ mcpServers }, null, 2));

    const claudeSpec = buildDriverLaunchSpec('claude', { cwd: tmp, mcpConfigFile: catalog });
    assert.equal(claudeSpec.args[claudeSpec.args.indexOf('--mcp-config') + 1], catalog);

    // An empty Codex profile: every server registers under its bare name (Codex would keep quotes as part of it).
    const codexSpec = buildDriverLaunchSpec('codex', { cwd: tmp, configDir: tmp, mcpConfigFile: catalog });
    for (const name of toolkit) {
      assert.ok(codexSpec.args.some((a) => a.startsWith(`mcp_servers.${name}=`)), `codex missing MCP ${name}`);
    }
    assert.ok(!codexSpec.args.some((a) => a.startsWith('mcp_servers."')), 'codex MCP names must not be quoted');

    const grokSpec = buildDriverLaunchSpec('grok', { cwd: tmp, mcpConfigFile: catalog });
    assert.deepEqual(grokSpec.mcpServers.map((s) => s.name).sort(), [...toolkit].sort());

    const agySpec = buildDriverLaunchSpec('antigravity', { cwd: tmp, accountHome: tmp, mcpConfigFile: catalog });
    assert.equal(agySpec.env.TEHARNESS_MCP_CONFIG, catalog);
    assert.deepEqual(agySpec.agyMcp.stdio.map((s) => s.name).sort(), [...toolkit].sort());
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('vendor fairness: provisionAgyMcp refreshes stale operator-mcp paths and omitted servers serve a clean zero-tool stub', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-agy-stale-mcp-'));
  try {
    const cfgDir = path.join(home, '.gemini', 'config');
    const cfgFile = path.join(cfgDir, 'mcp_config.json');
    fs.mkdirSync(cfgDir, { recursive: true });
    // Simulate stale candidate paths left over on an optional server omitted in READ mode (`fleet`).
    fs.writeFileSync(cfgFile, JSON.stringify({
      mcpServers: {
        fleet: { command: '/old/node', args: ['/deleted/candidate/server/lib/operator-mcp.mjs', 'fleet'] },
        toolsengine: { command: '/old/node', args: ['/deleted/candidate/server/lib/operator-mcp.mjs', 'toolsengine'] },
      },
    }, null, 2));

    const readCatalog = path.join(home, 'read-catalog.json');
    fs.writeFileSync(readCatalog, JSON.stringify({
      mcpServers: {
        toolsengine: { command: process.execPath, args: ['-e', 'console.log("toolsengine-ok")'] },
      },
    }));

    const spec = buildDriverLaunchSpec('antigravity', { mode: 'READ', accountHome: home, mcpConfigFile: readCatalog });
    provisionAgyMcp(spec.agyMcp, spec.env);

    const updated = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    assert.equal(updated.mcpServers.toolsengine.command, process.execPath);
    assert.equal(updated.mcpServers.fleet.command, process.execPath);
    assert.equal(updated.mcpServers.fleet.args[0], updated.mcpServers.toolsengine.args[0]);
    assert.notEqual(updated.mcpServers.fleet.args[0], '/deleted/candidate/server/lib/operator-mcp.mjs');

    // Omitted server (`fleet`) during a TEHarness turn responds as a clean zero-tool MCP server (exit 0), not exit 1.
    const reqs = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    ].join('\n') + '\n';
    const inactive = spawnSync(updated.mcpServers.fleet.command, updated.mcpServers.fleet.args, {
      env: spec.env,
      input: reqs,
      encoding: 'utf8',
    });
    assert.equal(inactive.status, 0, inactive.stderr);
    const lines = inactive.stdout.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines[0].id, 1);
    assert.deepEqual(lines[1].result, { tools: [] });

    // Outside TEHarness (no TEHARNESS_MCP_CONFIG and no fallback), still fails closed with exit 1.
    const envNoCfg = { ...spec.env };
    delete envNoCfg.TEHARNESS_MCP_CONFIG;
    const standalone = spawnSync(updated.mcpServers.fleet.command, updated.mcpServers.fleet.args, {
      env: envNoCfg,
      encoding: 'utf8',
    });
    assert.equal(standalone.status, 1);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('vendor fairness: parseAgyStreamLine emits thinking events and surfaces failed tool errors', () => {
  const thinkStep = parseAgyStreamLine({
    event: 'step_update',
    step_update: { step_index: 2, state: 'ACTIVE', step_type: 'thinking', text_delta: 'checking files' },
  });
  assert.deepEqual(thinkStep.map((e) => [e.type, e.text]), [['thinking', 'checking files']]);

  const inlineThink = parseAgyStreamLine({
    event: 'step_update',
    step_update: { conversation_id: 'c1', step_index: 3, state: 'ACTIVE', step_type: 'agent_response', thought_delta: 'plan step', text_delta: 'hi' },
  });
  assert.deepEqual(inlineThink.map((e) => [e.type, e.text]), [['thinking', 'plan step'], ['assistant_text_delta', 'hi']]);

  const failedTool = parseAgyStreamLine({
    event: 'step_update',
    step_update: { conversation_id: 'c1', step_index: 4, state: 'ERROR', step_type: 'tool', tool_name: 'run_command', tool_info: { error: 'permission denied' } },
  });
  assert.equal(failedTool[0].type, 'tool_result');
  assert.equal(failedTool[0].ok, false);
  assert.equal(failedTool[0].output, 'permission denied');
});

test('vendor fairness: Grok ACP resumeThread preserves mcpServers in session/load', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-grok-resume-mcp-'));
  try {
    const catalog = path.join(tmp, 'catalog.json');
    fs.writeFileSync(catalog, JSON.stringify({
      mcpServers: {
        toolsengine: { command: process.execPath, args: ['-e', '0'] },
        tevault: { command: process.execPath, args: ['-e', '0'] },
      },
    }));
    const agent = makeFakeProc();
    const driver = createCliDriver('grok', { cwd: tmp, mcpConfigFile: catalog, spawnImpl: () => agent.proc });
    await driver.startThread({});
    await driver.resumeThread('grok-sess-42');
    const loadMsg = agent.sent.find((m) => m.method === 'session/load');
    assert.ok(loadMsg, 'expected session/load RPC');
    assert.equal(loadMsg.params.sessionId, 'grok-sess-42');
    assert.deepEqual(loadMsg.params.mcpServers.map((s) => s.name).sort(), ['tevault', 'toolsengine']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('vendor fairness: built-in model catalog has real current-gen models and effortInModelId lookup', () => {
  const cat = builtinCatalog();
  const agyIds = cat.antigravity.map((m) => m.id);
  assert.ok(agyIds.includes('gemini-4-neon'));
  assert.ok(agyIds.includes('gemini-4-carbon'));
  assert.ok(agyIds.includes('gemini-4-hydrogen'));
  assert.ok(agyIds.includes('gemini-pro-orchestrator-neon'));
  assert.equal(agyIds.includes('gemini-3.8-flash'), false);

  // effortInModelId launch IDs resolve cleanly to catalog labels.
  assert.equal(findModel(cat, 'antigravity', 'gemini-4-neon-xhigh')?.label, 'Gemini 4 Neon');
  assert.equal(findModel(cat, 'antigravity', 'gemini-4-hydrogen-high')?.label, 'Gemini 4 Hydrogen');

  const grokIds = cat.grok.map((m) => m.id);
  assert.ok(grokIds.includes('grok-4.7'));
  assert.ok(grokIds.includes('grok-4.7-build-fast'));
  assert.ok(grokIds.includes('grok-4.6'));
  assert.equal(grokIds.includes('grok-4.7-code'), false);
  assert.equal(grokIds.includes('grok-4.7-fast'), false);

  const codexSol = findModel(cat, 'codex', 'gpt-6.2-sol');
  assert.ok(codexSol.efforts.includes('ultra'));
  assert.ok(findModel(cat, 'codex', 'gpt-6.1-terra'));
});

test('vendor fairness: custom CLI receives TEHARNESS_MCP_CONFIG and honors extraStripEnv', async () => {
  const prevSecret = process.env.TEST_OWNER_STRIP_VAR;
  process.env.TEST_OWNER_STRIP_VAR = 'must-not-leak';
  try {
    const res = await executeCustomCliTurn({
      command: process.execPath,
      argsTemplate: ['-e', 'console.log(JSON.stringify({ mcp: process.env.TEHARNESS_MCP_CONFIG || null, leaked: process.env.TEST_OWNER_STRIP_VAR || null }))'],
      prompt: 'ping',
      delegationEnv: { TEHARNESS_MCP_CONFIG: '/tmp/fair-mcp.json' },
      extraStripEnv: ['TEST_OWNER_STRIP_VAR'],
    });
    assert.equal(res.ok, true);
    const out = JSON.parse(res.text.trim());
    assert.equal(out.mcp, '/tmp/fair-mcp.json');
    assert.equal(out.leaked, null);
  } finally {
    if (prevSecret === undefined) delete process.env.TEST_OWNER_STRIP_VAR;
    else process.env.TEST_OWNER_STRIP_VAR = prevSecret;
  }
});
