// Regression test: apiOnly is locked ON for eligible providers (codex, claude, antigravity, grok).
// The per-lead and global settings opt-outs (`lead.apiOnly !== false`,
// `state.settings?.tesoloApiOnly !== false`) were removed 2026-12-30 (tesolo:D8).
// Run: node --test tests/test_api_only_locked_20261230.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildDriverLaunchSpec } from '../server/lib/engine-drivers.mjs';

const serverSource = readFileSync(new URL('../server/teharness-server.mjs', import.meta.url), 'utf8');

test('server has no apiOnly opt-out escape hatches', () => {
  assert.equal(serverSource.includes('lead.apiOnly !== false'), false,
    'per-lead apiOnly opt-out must be gone');
  assert.equal(serverSource.includes('state.settings?.tesoloApiOnly !== false'), false,
    'global settings apiOnly opt-out must be gone');
  assert.match(serverSource, /const apiOnly = apiOnlyEligible && !isExplicitCompactSlash/);
});

test('apiOnly launch specs disable native tools for every eligible driver', () => {
  const hasAdjacent = (args, a, b) => args.some((x, i) => x === a && args[i + 1] === b);
  const codex = buildDriverLaunchSpec('codex', { apiOnly: true, mode: 'ACT', env: { PATH: '/usr/bin' } });
  assert.equal(codex.apiOnly, true);
  assert.equal(hasAdjacent(codex.args, '--disable', 'shell_tool'), true);
  assert.equal(hasAdjacent(codex.args, '--disable', 'unified_exec'), true);
  assert.equal(codex.args.includes('web_search="disabled"'), true);
  const claude = buildDriverLaunchSpec('claude', { apiOnly: true, mode: 'ACT', env: { PATH: '/usr/bin' } });
  assert.equal(claude.apiOnly, true);
  assert.equal(hasAdjacent(claude.args, '--tools', ''), true);
  assert.equal(claude.args.includes('--strict-mcp-config'), true);
  const agy = buildDriverLaunchSpec('antigravity', { apiOnly: true, mode: 'ACT', env: { PATH: '/usr/bin' } });
  assert.equal(agy.apiOnly, true);
  assert.equal(hasAdjacent(agy.args, '--agent', 'toolsenabled-tesolo-only'), true);
  assert.equal(agy.args.includes('--disable-slash-commands'), true);
  const grok = buildDriverLaunchSpec('grok', { apiOnly: true, mode: 'ACT', env: { PATH: '/usr/bin' } });
  assert.equal(grok.apiOnly, true);
  assert.equal(grok.args.includes('--no-subagents'), true);
  assert.equal(grok.args.includes('--disable-web-search'), true);
  assert.equal(grok.env.GROK_SUBAGENTS, '0');
});

test('launch spec without apiOnly keeps native tools', () => {
  const spec = buildDriverLaunchSpec('codex', { mode: 'ACT', env: { PATH: '/usr/bin' } });
  assert.equal(spec.apiOnly, false);
  assert.equal(spec.args.includes('--disable'), false);
});
