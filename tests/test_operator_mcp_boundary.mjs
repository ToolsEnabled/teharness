import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { agentServers, isExcludedOperatorServer, operatorMcp } from '../server/lib/operator-mcp.mjs';

test('excluded operator MCP servers are filtered when configured via TEHARNESS_EXCLUDED_MCPS', () => {
  const catalog = {
    knowledge: { command: 'node', args: ['/usr/local/bin/knowledge-mcp.js'] },
    tevault: { command: 'node', args: ['/usr/local/bin/tevault-mcp.js'] },
    'private-local-mcp': { command: 'node', args: ['/usr/local/bin/private-local-mcp.js'] },
    admin_tool: { command: 'node', args: ['/usr/local/bin/admin-tool.js'] },
    custom_http: { url: 'http://127.0.0.1:49999/mcp' },
  };

  // Default empty env does not drop generic servers.
  assert.equal(isExcludedOperatorServer('knowledge', {}), false);
  assert.equal(isExcludedOperatorServer('private-local-mcp', {}), false);
  assert.deepEqual(
    Object.keys(agentServers(catalog, {})).sort(),
    ['admin_tool', 'custom_http', 'knowledge', 'private-local-mcp', 'tevault'],
  );

  // Explicit TEHARNESS_EXCLUDED_MCPS filters case-insensitively and preserves all other servers.
  const env = { TEHARNESS_EXCLUDED_MCPS: 'Private-Local-MCP, admin_tool' };
  assert.equal(isExcludedOperatorServer('private-local-mcp', env), true);
  assert.equal(isExcludedOperatorServer('ADMIN_TOOL', env), true);
  assert.equal(isExcludedOperatorServer('knowledge', env), false);
  assert.deepEqual(
    Object.keys(agentServers(catalog, env)).sort(),
    ['custom_http', 'knowledge', 'tevault'],
  );
});

test('operatorMcp config loader excludes configured TEHARNESS_EXCLUDED_MCPS from agent config file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-opmcp-boundary-'));
  try {
    const src = path.join(dir, 'mcp.json');
    fs.writeFileSync(src, JSON.stringify({
      mcpServers: {
        knowledge: { command: 'node', args: ['kb.js'] },
        'private-local-mcp': { command: 'node', args: ['private-local.js'] },
        admin_tool: { command: 'node', args: ['admin.js'] },
      },
    }), 'utf8');

    const loaded = operatorMcp({
      env: {
        TEHARNESS_MCP_CONFIG: src,
        TEHARNESS_EXCLUDED_MCPS: 'private-local-mcp,admin_tool',
      },
    });
    assert.deepEqual(loaded.stdio.map((s) => s.name), ['knowledge']);
    assert.ok(loaded.file && fs.existsSync(loaded.file));
    const parsed = JSON.parse(fs.readFileSync(loaded.file, 'utf8'));
    assert.deepEqual(Object.keys(parsed.mcpServers || {}), ['knowledge']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
