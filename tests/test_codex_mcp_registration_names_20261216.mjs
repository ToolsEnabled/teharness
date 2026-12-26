// Codex leads must receive every TEHarness MCP server (computer cards, Knowledge, TEVault, ...)
// under its bare name. Codex keeps quotes in a `-c mcp_servers."name"=...` path segment as part of
// the server name, so a quoted registration loads zero tools for the model.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { codexMcpArgs, codexProfileHttpServers } from '../server/lib/operator-mcp.mjs';
import { buildDriverLaunchSpec } from '../server/lib/engine-drivers.mjs';

function tempHome(configText = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-codex-mcp-names-'));
  if (configText !== null) fs.writeFileSync(path.join(dir, 'config.toml'), configText, { mode: 0o600 });
  return dir;
}

const stdio = (...names) => ({ stdio: names.map((name) => ({ name, command: 'node', args: [], env: {} })) });

function registrations(args) {
  const out = {};
  for (let i = 0; i < args.length; i += 2) {
    assert.equal(args[i], '-c');
    const [key, value] = [args[i + 1].slice(0, args[i + 1].indexOf('=')), args[i + 1].slice(args[i + 1].indexOf('=') + 1)];
    out[key] = value;
  }
  return out;
}

test('catalog servers register under bare Codex names and stay enabled', () => {
  const home = tempHome();
  const regs = registrations(codexMcpArgs(stdio('computer', 'shared-board', 'knowledge', 'tevault'), { CODEX_HOME: home }));
  assert.deepEqual(Object.keys(regs), [
    'mcp_servers.computer', 'mcp_servers.shared-board', 'mcp_servers.knowledge', 'mcp_servers.tevault',
  ]);
  for (const [key, value] of Object.entries(regs)) {
    assert.ok(!key.includes('"'), key + ' must not quote the server name');
    assert.match(value, /"enabled" = true/);
    assert.match(value, /"env_vars" = \["TEHARNESS_MCP_CONFIG"\]/);
  }
  // The launcher still resolves the original catalog name.
  assert.match(regs['mcp_servers.shared-board'], /"shared-board"\]/);
});

test('names Codex cannot address are sanitized; duplicates are dropped', () => {
  const home = tempHome();
  const regs = registrations(codexMcpArgs(stdio('my.server', 'my_server'), { CODEX_HOME: home }));
  assert.deepEqual(Object.keys(regs), ['mcp_servers.my_server']);
  assert.match(regs['mcp_servers.my_server'], /"my\.server"\]/);
});

test('a same-named HTTP server in the user profile gets a distinct registration', () => {
  const home = tempHome([
    '[mcp_servers.knowledge]',
    'url = "http://127.0.0.1:9/mcp"',
    '',
    '[mcp_servers]',
    'tevault = { url = "http://127.0.0.1:9/v" }',
    '',
    '[mcp_servers.computer.env]',
    'url = "not a transport"',
    '',
    '[[skills]]',
    'url = "array table"',
  ].join('\n'));
  assert.deepEqual([...codexProfileHttpServers({ CODEX_HOME: home })].sort(), ['knowledge', 'tevault']);
  const regs = registrations(codexMcpArgs(stdio('knowledge', 'tevault', 'computer'), { CODEX_HOME: home }));
  assert.deepEqual(Object.keys(regs), [
    'mcp_servers.knowledge_teharness', 'mcp_servers.tevault_teharness', 'mcp_servers.computer',
  ]);
});

test('root dotted keys and quoted headers are recognised', () => {
  const home = tempHome('mcp_servers.toolsengine.url = "http://x"\n[mcp_servers."shared-board"]\nurl = "http://y"\n');
  assert.deepEqual([...codexProfileHttpServers({ CODEX_HOME: home })].sort(), ['shared-board', 'toolsengine']);
  assert.deepEqual([...codexProfileHttpServers({ CODEX_HOME: path.join(home, 'missing') })], []);
});

test('the Codex driver launch spec carries bare registrations for its own profile', () => {
  const home = tempHome('[mcp_servers.knowledge]\nurl = "http://127.0.0.1:9/mcp"\n');
  const catalog = path.join(home, 'catalog.json');
  fs.writeFileSync(catalog, JSON.stringify({ mcpServers: {
    computer: { command: process.execPath, args: ['x'] },
    knowledge: { command: process.execPath, args: ['y'] },
  } }), { mode: 0o600 });
  const spec = buildDriverLaunchSpec('codex', { cwd: home, mode: 'ACT', configDir: home, delegationEnv: { TEHARNESS_MCP_CONFIG: catalog } });
  const keys = spec.args.filter((a) => a.startsWith('mcp_servers.')).map((a) => a.slice(0, a.indexOf('=')));
  assert.ok(keys.includes('mcp_servers.computer'), JSON.stringify(keys));
  assert.ok(keys.includes('mcp_servers.knowledge_teharness'), JSON.stringify(keys));
  assert.ok(!keys.some((k) => k.includes('"')), JSON.stringify(keys));
});

function codexBinary() {
  const probe = spawnSync('codex', ['--version'], { encoding: 'utf8', timeout: 20000 });
  return probe.status === 0 ? 'codex' : null;
}

test('the real Codex CLI registers the servers under their bare names', { skip: codexBinary() ? false : 'codex CLI not installed' }, () => {
  // The HTTP clash uses a name no local Codex launcher frontend injects on its own, so the check measures
  // Codex itself rather than whatever wrapper happens to be first on PATH.
  const home = tempHome('[mcp_servers.tevault]\ncommand = "/bin/false"\nenabled = false\n\n[mcp_servers.notes]\nurl = "http://127.0.0.1:9/mcp"\n');
  const args = codexMcpArgs(stdio('computer', 'shared-board', 'tevault', 'notes'), { CODEX_HOME: home });
  const res = spawnSync('codex', [...args, 'mcp', 'list', '--json'], {
    encoding: 'utf8', timeout: 60000, env: { ...process.env, CODEX_HOME: home, TEHARNESS_MCP_CONFIG: path.join(home, 'none.json') },
  });
  assert.equal(res.status, 0, res.stderr);
  const listed = JSON.parse(res.stdout);
  const byName = Object.fromEntries(listed.map((s) => [s.name, s]));
  for (const name of ['computer', 'shared-board', 'tevault', 'notes_teharness']) {
    assert.ok(byName[name], name + ' missing from ' + Object.keys(byName).join(','));
    assert.equal(byName[name].enabled, true, name + ' must be enabled');
  }
  assert.ok(!Object.keys(byName).some((n) => n.includes('"')));
});
