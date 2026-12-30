// Every lead provider must map to an actor name the bundled Fleet accepts, or the lead's Fleet
// connection exits at start and the lead has no Fleet tools.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { mapLeadProviderToFleetActor } from '../server/lib/fleet-hub-bridge.mjs';
import { resolveFleetConnectorActor } from '../server/lib/bundled-connectors.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fleetRuntime = path.join(root, 'server', 'vendor', 'fleet', 'runtime');

function fleetProviderIds() {
  const out = execFileSync(process.execPath, ['-e',
    "const r=require('./src/lib/agents/registry').bundledRegistry();process.stdout.write(JSON.stringify(r.agents.map(a=>a.id)))",
  ], { cwd: fleetRuntime, encoding: 'utf8', env: { ...process.env, TOOLSENABLED_STATE_ROOT: '' } });
  return JSON.parse(out);
}

test('every lead provider maps to an actor the bundled Fleet accepts', () => {
  const known = new Set([...fleetProviderIds(), 'local']);
  assert.ok(known.has('gemini') && known.has('codex'), 'the bundled Fleet describes gemini and codex');
  for (const provider of ['claude', 'codex', 'grok', 'antigravity', 'Antigravity', 'agy', 'AGY', 'gemini', 'opencode', 'pi', 'local', 'custom', 'copilot', '', undefined]) {
    const actor = mapLeadProviderToFleetActor(provider);
    assert.ok(known.has(actor), `${String(provider)} maps to "${actor}", which Fleet refuses`);
    const connActor = resolveFleetConnectorActor(provider);
    assert.ok(known.has(connActor), `connector actor ${String(provider)} maps to "${connActor}", which Fleet refuses`);
  }
  assert.equal(mapLeadProviderToFleetActor('antigravity'), 'gemini');
  assert.equal(mapLeadProviderToFleetActor('agy'), 'gemini');
  assert.equal(mapLeadProviderToFleetActor('AGY'), 'gemini');
  assert.equal(mapLeadProviderToFleetActor('gemini'), 'gemini');
  assert.equal(mapLeadProviderToFleetActor('claude'), 'claude');
  assert.equal(mapLeadProviderToFleetActor('grok'), 'grok');
  assert.equal(mapLeadProviderToFleetActor('opencode'), 'opencode');
  assert.equal(mapLeadProviderToFleetActor('pi'), 'pi');
  assert.equal(mapLeadProviderToFleetActor('local'), 'codex');
  assert.equal(mapLeadProviderToFleetActor('local', { allowLocal: true }), 'local');

  // Connector CLI (`teharness connector fleet`) normalizes TEHARNESS_FLEET_ACTOR so
  // --actor agy / antigravity never crashes fleetV6.js with FLEET_CALL_INPUT_INVALID.
  assert.equal(resolveFleetConnectorActor('agy'), 'gemini');
  assert.equal(resolveFleetConnectorActor('antigravity'), 'gemini');
  assert.equal(resolveFleetConnectorActor('gemini'), 'gemini');
  assert.equal(resolveFleetConnectorActor('local'), 'local');
  assert.equal(resolveFleetConnectorActor('unknown-provider'), 'codex');
  assert.equal(resolveFleetConnectorActor(''), 'codex');
});
