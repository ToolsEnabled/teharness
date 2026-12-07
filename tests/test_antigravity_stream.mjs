import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { provisionAgyMcp } from '../server/lib/operator-mcp.mjs';

import { buildDriverLaunchSpec, parseAgyStreamLine } from '../server/lib/engine-drivers.mjs';

// Lines below are the shapes agy 1.5.21 prints with --output-format stream-json.
test('Antigravity stream: init, tool steps, text and a successful result', () => {
  const init = parseAgyStreamLine({ event: 'init', conversation_id: 'c-1', init: { model: 'gemini-4-neon-xhigh', permission_mode: 'always-proceed' } });
  assert.deepEqual(init.map((e) => [e.type, e.threadId]), [['turn_accepted', 'c-1']]);

  const call = parseAgyStreamLine({ event: 'step_update', step_update: { conversation_id: 'c-1', step_index: 5, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'pwd' } } } });
  assert.equal(call[0].type, 'tool_call');
  assert.equal(call[0].toolName, 'run_command');
  const done = parseAgyStreamLine({ event: 'step_update', step_update: { conversation_id: 'c-1', step_index: 5, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { output: 'ok' } } });
  assert.deepEqual([done[0].type, done[0].ok, done[0].callId], ['tool_result', true, call[0].callId]);

  const delta = parseAgyStreamLine({ event: 'step_update', step_update: { conversation_id: 'c-1', step_index: 7, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'hello' } });
  assert.deepEqual(delta.map((e) => [e.type, e.text, e.itemId]), [['assistant_text_delta', 'hello', 'agy:c-1:7']]);
  assert.deepEqual(parseAgyStreamLine({ event: 'step_update', step_update: { step_index: 0, state: 'DONE', step_type: 'user_input' } }), []);

  const result = parseAgyStreamLine({ event: 'result', result: { status: 'SUCCESS', response: 'the answer', usage: { input_tokens: 32266, output_tokens: 290, cache_read_tokens: 27745 } } });
  assert.deepEqual(result.map((e) => e.type), ['usage', 'turn_completed']);
  assert.deepEqual([result[0].inputTokens, result[0].outputTokens, result[0].cachedTokens], [32266, 290, 27745]);
  assert.deepEqual([result[1].status, result[1].text], ['completed', 'the answer']);

  // Warm-cache multi-step turn where cache_read_tokens >> uncached input_tokens must never clamp inputTokens to 0.
  const warmResult = parseAgyStreamLine({ event: 'result', result: { status: 'SUCCESS', response: 'done', usage: { input_tokens: 4126, cache_write_tokens: 200, output_tokens: 1119, cache_read_tokens: 434573 } } });
  assert.deepEqual([warmResult[0].inputTokens, warmResult[0].outputTokens, warmResult[0].cachedTokens], [4326, 1119, 434573]);
});

test('Antigravity stream: an ERROR result is a failed turn that carries its reason', () => {
  const failed = parseAgyStreamLine({ event: 'result', result: { status: 'ERROR', response: '', error: 'invalid model selection', finished_reason: 'error' } });
  const end = failed.find((e) => e.type === 'turn_completed');
  assert.equal(end.status, 'failed');
  assert.equal(end.text, 'invalid model selection');
});

test('Antigravity launch: no --effort beside a model id that already names its effort', () => {
  const named = buildDriverLaunchSpec('antigravity', { model: 'gemini-4-neon-xhigh', effort: 'high' });
  assert.equal(named.args.includes('--effort'), false);
  const plain = buildDriverLaunchSpec('antigravity', { model: 'gemini-4-neon', effort: 'high' });
  assert.equal(plain.args[plain.args.indexOf('--effort') + 1], 'high');
});


test('Antigravity uses the native CLI while its MCP catalog remains per turn', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-native-agy-test-'));
  const catalog = path.join(home, 'catalog.json');
  const config = path.join(home, '.gemini', 'config', 'mcp_config.json');
  const oldVault = { command: process.execPath, args: ['-e', 'console.log("ordinary-vault")'] };
  const knowledge = { command: process.execPath, args: ['-e', 'console.log("native-knowledge")'] };
  const original = { mcpServers: { tevault: oldVault, knowledge } };
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, JSON.stringify(original));
  fs.writeFileSync(catalog, JSON.stringify({ mcpServers: {
    knowledge: { command: process.execPath, args: ['-e', 'console.log(process.env.TEST_KB_SCOPE)'],
      env: { TEST_KB_SCOPE: 'isolated-workspace-knowledge' } },
    tevault: { command: process.execPath, args: ['-e', 'console.log(process.env.TEST_VAULT_SCOPE)'],
      env: { TEST_VAULT_SCOPE: 'workspace-vault' } },
  } }));
  const spec = buildDriverLaunchSpec('antigravity', { mode: 'READ', command: 'agy', accountHome: home, mcpConfigFile: catalog });
  assert.equal(spec.command, 'agy');
  assert.equal(spec.args.includes('plan'), true);
  assert.equal(spec.args.includes('--dangerously-skip-permissions'), false);
  assert.equal(spec.env.TEHARNESS_MCP_CONFIG, catalog);
  provisionAgyMcp(spec.agyMcp, spec.env);
  const native = JSON.parse(fs.readFileSync(config));
  assert.deepEqual(JSON.parse(fs.readFileSync(native.mcpServers.knowledge.args[2])), original);
  assert.deepEqual(JSON.parse(fs.readFileSync(native.mcpServers.tevault.args[2])), original);
  const { command, args } = native.mcpServers.tevault;
  assert.equal(spawnSync(command, args, { env: spec.env, encoding: 'utf8' }).stdout.trim(), 'workspace-vault');
  // Isolated turn catalog overrides knowledge dynamically; standalone & host-mode catalogs fall back cleanly to native knowledge.
  const kbReg = native.mcpServers.knowledge;
  assert.equal(spawnSync(kbReg.command, kbReg.args, { env: spec.env, encoding: 'utf8' }).stdout.trim(), 'isolated-workspace-knowledge');
  const hostCatalog = path.join(home, 'host-catalog.json');
  fs.writeFileSync(hostCatalog, JSON.stringify({ mcpServers: { tevault: oldVault } }));
  assert.equal(
    spawnSync(kbReg.command, kbReg.args, { env: { ...spec.env, TEHARNESS_MCP_CONFIG: hostCatalog }, encoding: 'utf8' }).stdout.trim(),
    'native-knowledge'
  );
  const ordinaryEnv = { ...spec.env };
  delete ordinaryEnv.TEHARNESS_MCP_CONFIG;
  assert.equal(spawnSync(command, args, { env: ordinaryEnv, encoding: 'utf8' }).stdout.trim(), 'ordinary-vault');
  assert.equal(spawnSync(kbReg.command, kbReg.args, { env: ordinaryEnv, encoding: 'utf8' }).stdout.trim(), 'native-knowledge');
  const before = fs.statSync(config).ino;
  provisionAgyMcp(spec.agyMcp, spec.env);
  assert.equal(fs.statSync(config).ino, before);
  const binary = process.env.TEHARNESS_TEST_NATIVE_AGY;
  if (binary) {
    const result = spawnSync(binary, ['mcp', 'list'], { cwd: home, env: { ...spec.env, HOME: home }, encoding: 'utf8' });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /tevault\s+stdio/);
    assert.match(result.stdout, /knowledge\s+stdio/);
  }
});
