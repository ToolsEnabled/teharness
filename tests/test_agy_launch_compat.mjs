import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDriverLaunchSpec } from '../server/lib/engine-drivers.mjs';
import { TECI_MCP_TOOLS } from '../server/lib/teci-mcp.mjs';

// agy 1.5.22 exits with `--settings: unknown setting "hooks"` before any turn starts.
test('antigravity launch never passes a hooks setting on the command line', () => {
  const hooks = { PreToolUse: [{ matcher: 'fleet', hooks: [{ type: 'command', command: 'true', timeout: 15 }] }] };
  const spec = buildDriverLaunchSpec('antigravity', { mode: 'ACT', actPermission: 'full', model: 'gemini-4-neon', agyHooks: hooks });
  const i = spec.args.indexOf('--settings');
  if (i >= 0) assert.ok(!('hooks' in JSON.parse(spec.args[i + 1])), 'hooks must not be passed through --settings');
  assert.ok(!spec.args.some((a) => String(a).includes('"hooks"')));
  assert.ok(spec.args.includes('--dangerously-skip-permissions'));
});

// Gemini rejects any function declaration whose array parameter has no `items`
// (INVALID_ARGUMENT ... properties[candidates].items: missing field), failing every turn.
function arraysWithoutItems(schema, path, out) {
  if (!schema || typeof schema !== 'object') return out;
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types.includes('array') && !schema.items) out.push(path);
  for (const [k, v] of Object.entries(schema.properties || {})) arraysWithoutItems(v, `${path}.${k}`, out);
  if (schema.items) arraysWithoutItems(schema.items, `${path}[]`, out);
  for (const key of ['anyOf', 'oneOf', 'allOf']) (schema[key] || []).forEach((s, i) => arraysWithoutItems(s, `${path}.${key}${i}`, out));
  return out;
}

test('every TECI MCP tool schema declares items for its arrays', () => {
  const bad = TECI_MCP_TOOLS.flatMap((t) => arraysWithoutItems(t.inputSchema, t.name, []));
  assert.deepEqual(bad, []);
});
