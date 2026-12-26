/**
 * API-only launches must work in the vendor CLIs themselves, not only look right in the launch spec:
 * agy skips an agent file with no description, and Codex refuses unapproved connected tools.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

delete process.env.TEHARNESS_MCP_CONFIG;
delete process.env.TEHARNESS_RUNTIME_OVERLAY;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { buildDriverLaunchSpec } = await import(path.join(ROOT, 'server/lib/engine-drivers.mjs'));

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'te-apionly-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const d of ['ws', 'state', 'home', 'codex']) fs.mkdirSync(path.join(dir, d));
  const mcp = path.join(dir, 'state', 'mcp.json');
  fs.writeFileSync(mcp, JSON.stringify({ mcpServers: { notes: { command: process.execPath, args: ['-e', '0'] } } }));
  const base = { apiOnly: true, cwd: path.join(dir, 'ws'), stateDir: path.join(dir, 'state'), mcpConfigFile: mcp, actPermission: 'full', mode: 'ACT' };
  return { dir, base };
}
const agentArg = (spec) => spec.args[spec.args.indexOf('--agent') + 1];

test('each Antigravity lead gets its own described agent file, named exactly as launched', (t) => {
  const { dir, base } = setup(t);
  const accountHome = path.join(dir, 'home');
  const a = buildDriverLaunchSpec('antigravity', { ...base, accountHome, agentProfileKey: 'lead-a', unifiedSystemPrompt: 'Prompt A' });
  const b = buildDriverLaunchSpec('antigravity', { ...base, accountHome, agentProfileKey: 'lead-b', unifiedSystemPrompt: 'Prompt B' });
  assert.notEqual(agentArg(a), agentArg(b));
  for (const [spec, prompt] of [[a, 'Prompt A'], [b, 'Prompt B']]) {
    const text = fs.readFileSync(spec.agyAgentProfilePath, 'utf8');
    assert.match(text, /^description: ".+"$/m);
    assert.ok(text.includes(`name: "${agentArg(spec)}"`));
    assert.ok(text.includes(prompt), 'the second launch must not replace the first lead\'s prompt');
  }
});

test('the installed agy lists the agent file TEHarness writes', (t) => {
  if (spawnSync('agy', ['--version'], { timeout: 20_000 }).status !== 0) return t.skip('agy is not installed');
  const { dir, base } = setup(t);
  const accountHome = path.join(dir, 'home');
  const spec = buildDriverLaunchSpec('antigravity', { ...base, accountHome, agentProfileKey: 'lead-a', unifiedSystemPrompt: 'Prompt A' });
  const out = spawnSync('agy', ['agents'], {
    cwd: base.cwd, encoding: 'utf8', timeout: 40_000,
    env: { ...process.env, HOME: accountHome, AGY_CLI_DISABLE_AUTO_UPDATE: '1', TOOLSENABLED_WORKER_ID: 'test' },
  });
  assert.ok(out.stdout.includes(agentArg(spec)), `agy did not load the agent file: ${out.stdout}${out.stderr}`);
});

test('Codex may call connected tools in full Work, only TESolo in Read, and is unchanged outside API-only', (t) => {
  const { dir, base } = setup(t);
  const configDir = path.join(dir, 'codex');
  const servers = (o) => Object.fromEntries(buildDriverLaunchSpec('codex', { ...base, configDir, ...o }).args
    .filter((arg) => arg.startsWith('mcp_servers.')).map((arg) => [arg.slice(12, arg.indexOf('=')), arg.includes('"default_tools_approval_mode" = "approve"')]));
  assert.deepEqual(servers({}), { notes: true, tesolo: true });
  assert.deepEqual(servers({ mode: 'READ' }), { notes: false, tesolo: true });
  assert.deepEqual(servers({ actPermission: 'accept-edits' }), { notes: false, tesolo: false });
  assert.deepEqual(servers({ apiOnly: false }), { notes: false });
});

test('each Grok lead gets its own agent profile', (t) => {
  const { base } = setup(t);
  const a = buildDriverLaunchSpec('grok', { ...base, agentProfileKey: 'lead-a', unifiedSystemPrompt: 'Prompt A' });
  const b = buildDriverLaunchSpec('grok', { ...base, agentProfileKey: 'lead-b', unifiedSystemPrompt: 'Prompt B' });
  assert.notEqual(a.grokProfilePath, b.grokProfilePath);
  assert.ok(fs.readFileSync(a.grokProfilePath, 'utf8').includes('Prompt A'));
});
