#!/usr/bin/env node
/**
 * Regression suite for:
 * 1. Colab/local GPU 4ms model flapping when /health arrives before /v1/models or when /v1/models is stale vs health.canonical_model.
 * 2. Switchboard host dynamically resolving live Fleet hub activeFleetCli() and syncing stale poolLead.model to liveModel.
 * 3. fleetHubBridge exposing getActiveFleetCli() and stateRoot cleanly.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { createModelServers, describeModelServer } from '../server/lib/model-server.mjs';
import { createTeOrchSwitchboardHost } from '../server/lib/te-orch/switchboard-host.mjs';
import { createFleetHubBridge } from '../server/lib/fleet-hub-bridge.mjs';

test('1. describeModelServer prefers live health.canonical_model over stale /v1/models on tesolo engine and emits zero 4ms double-flip', async () => {
  const desc = describeModelServer({
    '/health': {
      status: 200,
      body: {
        ok: true,
        model_family: 'muse-glimmer-1.5',
        canonical_model: 'muse-glimmer-1.5-30b',
        scheduler: { max_interactive_slots: 256, active_count: 14, context_length: 65536 },
      },
    },
    '/v1/models': {
      status: 200,
      body: {
        object: 'list',
        data: [{ id: 'qwen4-35b-community', owned_by: 'owner-local', display_name: 'Qwen4-35B-Community', model_family: 'muse-glimmer-1.5', context_length: 65536 }],
      },
    },
  });
  assert.equal(desc.engine, 'tesolo');
  assert.equal(desc.model, 'muse-glimmer-1.5-30b');
  assert.equal(desc.name, 'Muse-Glimmer-1.5-30B');

  // Simulate /health arriving 25ms BEFORE /v1/models — onChange must fire ONCE with muse-glimmer-1.5-30b, never twice!
  const changes = [];
  const servers = createModelServers({
    onChange: (r) => changes.push({ model: r.model, name: r.name }),
    fetchImpl: async (url) => {
      const makeRes = (body) => ({
        status: 200,
        body: (async function* () { yield Buffer.from(JSON.stringify(body)); })(),
      });
      if (String(url).endsWith('/health')) {
        return makeRes({
          ok: true,
          model_family: 'muse-glimmer-1.5',
          canonical_model: 'muse-glimmer-1.5-30b',
          scheduler: { max_interactive_slots: 256, active_count: 4, context_length: 65536 },
        });
      }
      if (String(url).endsWith('/v1/models')) {
        await sleep(25);
        return makeRes({
          object: 'list',
          data: [{ id: 'qwen4-35b-community', owned_by: 'owner-local', display_name: 'Qwen4-35B-Community', model_family: 'muse-glimmer-1.5', context_length: 65536 }],
        });
      }
      return { status: 404, body: (async function* () {})() };
    },
  });

  const reading = await servers.read('http://127.0.0.1:18110/v1', { waitMs: 2000 });
  assert.equal(reading.model, 'muse-glimmer-1.5-30b');
  assert.equal(changes.length, 1, `Expected exactly 1 onChange (zero 4ms flap), got: ${JSON.stringify(changes)}`);
  assert.equal(changes[0].model, 'muse-glimmer-1.5-30b');
});

test('2. switchboard-host refreshes live getFleetCli() into switchboard.json and enforces liveModel across stale pool leads', async () => {
  const sbCopy = '/home/j/Work/teharness-real-switchboard-20261225/switchboard-copy';
  if (!fs.existsSync(path.join(sbCopy, 'src', 'turn-adapter.mjs'))) return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teorch-sb-align-'));
  try {
    const cli1 = path.join(tmp, 'rt1', 'fleetV6.js');
    const cli2 = path.join(tmp, 'rt2', 'fleetV6.js');
    fs.mkdirSync(path.dirname(cli1), { recursive: true });
    fs.mkdirSync(path.dirname(cli2), { recursive: true });
    fs.writeFileSync(cli1, '// rt1\n', { mode: 0o700 });
    fs.writeFileSync(cli2, '// rt2\n', { mode: 0o700 });
    let activeCli = cli1;

    const host = createTeOrchSwitchboardHost({
      stateDir: tmp,
      productDir: sbCopy,
      getFleetCli: () => activeCli,
      fleetRoot: path.join(tmp, 'fleet'),
      askWake: false,
      startupResume: false,
    });
    const seenModels = [];
    const runOne = async (prompt) => host.runTurn({
      lead: { id: 'lead-colab-align', name: 'Colab 1 TE Orch' },
      prompt,
      mode: 'act',
      workspace: tmp,
      liveModel: 'muse-glimmer-1.5-30b',
      readAvailableModels: async () => [{ provider: 'local', model: 'muse-glimmer-1.5-30b', efforts: ['high'] }],
      executePoolLead: async ({ poolLead }) => {
        seenModels.push({ name: poolLead.name, model: poolLead.model });
        return { ok: true, status: 'ok', reply: 'ok' };
      },
    });

    await runOne('Turn 1');
    const sbJson1 = JSON.parse(fs.readFileSync(path.join(tmp, 'te-orch-pools', 'lead-colab-align', 'switchboard.json'), 'utf8'));
    assert.equal(sbJson1.fleetCli, cli1, 'switchboard.json must use live getFleetCli(), not stale switchboard-copy vendor path');
    assert.ok(seenModels.every((x) => x.model === 'muse-glimmer-1.5-30b'), JSON.stringify(seenModels));

    // Rotate active Fleet CLI hash (simulating detached hub runtime upgrade) and verify switchboard.json updates cleanly
    activeCli = cli2;
    await runOne('Turn 2');
    const sbJson2 = JSON.parse(fs.readFileSync(path.join(tmp, 'te-orch-pools', 'lead-colab-align', 'switchboard.json'), 'utf8'));
    assert.equal(sbJson2.fleetCli, cli2, 'switchboard.json must refresh fleetCli when detached Fleet hub upgrades runtime');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('3. fleetHubBridge exposes stateRoot and getActiveFleetCli() cleanly', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teorch-fhb-api-'));
  try {
    const bridge = createFleetHubBridge({ stateDir: tmp, enabled: false });
    assert.equal(bridge.stateRoot, path.join(tmp, 'fleet'));
    assert.equal(typeof bridge.getActiveFleetCli, 'function');
    assert.ok(String(bridge.getActiveFleetCli()).endsWith('fleetV6.js'));
    assert.equal(bridge.fleetCli, bridge.getActiveFleetCli());
    const catFile = path.join(tmp, 'lead-test-act.json');
    fs.writeFileSync(catFile, JSON.stringify({
      mcpServers: {
        computer: { command: 'node', args: ['comp'] },
        workstations: { command: 'node', args: ['ws'] },
        fleet: {
          command: 'node',
          args: ['/stale/fleet-runtimes/oldhash/runtime/bin/fleetV6.js', 'serve', '--attach'],
          env: { TEHARNESS_MODEL_POLICY: 'local', TEHARNESS_LOCAL_GPU_ENDPOINT: 'http://127.0.0.1:18299/v1' },
        },
      },
    }, null, 2));
    assert.equal(bridge.refreshCatalogFleetEntry(catFile), true);
    const updated = JSON.parse(fs.readFileSync(catFile, 'utf8'));
    assert.equal(updated.mcpServers.fleet.args[0], bridge.getActiveFleetCli());
    assert.equal(updated.mcpServers.fleet.args[1], 'serve');
    assert.equal(updated.mcpServers.fleet.env.TEHARNESS_MODEL_POLICY, 'local');
    assert.ok(updated.mcpServers.computer, 'computer MCP must never be stripped');
    assert.ok(updated.mcpServers.workstations, 'workstations MCP must never be stripped');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
