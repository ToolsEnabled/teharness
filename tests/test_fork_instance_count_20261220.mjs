#!/usr/bin/env node
/**
 * test_fork_instance_count_20261220.mjs
 *
 * Regression tests for Qwen / GPU instance count accuracy across:
 *   1. Forking a Desktop GPU lead inherits modelInstance + depth and increments /api/instances/pool boundCount.
 *   2. Cross-vendor fork of a Desktop GPU lead does NOT inherit modelInstance or increment pool boundCount.
 *   3. Forking a detached Desktop GPU lead does NOT re-attach or count it.
 *   4. Legacy/direct custom leads targeting the Desktop endpoint without modelInstance ARE counted
 *      by mergeBoundLeadsIntoPool() and /api/instances/pool, while unrelated endpoints & detached leads are not.
 *   5. Forking a Colab slot lead attaches via runner, increments slot boundCount, and enforces instanceSlots cap (409).
 *   6. Forking a Managed Rental lead resolves tools-enabled-managed, inherits modelInstance, and enforces instanceSlots cap (409).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createHarnessServer } from '../server/teharness-server.mjs';
import {
  mergeBoundLeadsIntoPool,
  normalizeInstanceEndpointUrl,
  normalizeRunnerSlots,
} from '../server/lib/model-instances.mjs';

function makeTempDir(prefix = 'teharness-fork-inst-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFakeRunner(stateDir, { desktopSlots = 8, colabSlots = 2, colabActive = false } = {}) {
  const runnerPath = path.join(stateDir, 'fake-runner.mjs');
  const logPath = path.join(stateDir, 'runner-calls.jsonl');
  const code = `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
const cmd = args[0] || 'status';
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ cmd, args }) + '\\n');
if (cmd === 'status') {
  console.log(JSON.stringify({
    ok: true,
    desktop: {
      active: true,
      healthy: true,
      port: 18100,
      target: 'desktop',
      model: 'qwen4-35b-teq1',
      model_family: 'qwen4-35b-teq1',
      preset_id: 'desktop-q4-i8-teq1',
      quant: 'TEQ1-ACTIVE',
      ctx: 1048576,
      instance_slots: ${desktopSlots},
      bound_windows: [],
      bound_window_count: 0,
    },
    slots: ${colabActive ? `{
      '1': {
        active: true,
        healthy: true,
        target: 'g4',
        slot: 1,
        port: 18110,
        endpoint_url: 'http://127.0.0.1:18110/v1',
        allocation_id: 'alloc-colab-1',
        model: 'qwen4-35b-teq1',
        model_family: 'qwen4-35b-teq1',
        preset_id: 'g4-q4-i2',
        instance_slots: ${colabSlots},
        bound_windows: [],
        bound_window_count: 0,
      }
    }` : '{}'},
  }));
} else if (cmd === 'attach') {
  const slotIdx = args.indexOf('--slot');
  const slot = slotIdx >= 0 ? Number(args[slotIdx + 1]) : 1;
  const winIdx = args.indexOf('--window-id');
  const windowId = winIdx >= 0 ? args[winIdx + 1] : null;
  console.log(JSON.stringify({
    ok: true,
    attached: true,
    slot,
    target: 'g4',
    allocation_id: 'alloc-colab-1',
    attachment_id: 'att-' + (windowId || 'x'),
  }));
} else if (cmd === 'detach') {
  console.log(JSON.stringify({ ok: true, detached: true }));
} else {
  console.log(JSON.stringify({ ok: true }));
}
`;
  fs.writeFileSync(runnerPath, code, { mode: 0o755 });
  fs.writeFileSync(path.join(stateDir, 'instance-runner.json'), JSON.stringify({
    command: process.execPath,
    argsPrefix: [runnerPath],
    desktopBaseUrl: 'http://127.0.0.1:18100/v1',
    colabSlot1BaseUrl: 'http://127.0.0.1:18110/v1',
    colabSlot2BaseUrl: 'http://127.0.0.1:18111/v1',
  }, null, 2));
  return { runnerPath, logPath };
}

test('mergeBoundLeadsIntoPool counts legacy/direct Desktop custom leads without modelInstance while ignoring detached and unrelated URLs', () => {
  assert.equal(normalizeInstanceEndpointUrl('http://localhost:18100/v1/'), 'http://127.0.0.1:18100/v1');
  assert.equal(normalizeInstanceEndpointUrl('http://[::1]:18100/v1'), 'http://127.0.0.1:18100/v1');

  const runnerStatus = {
    ok: true,
    desktop: {
      active: true,
      healthy: true,
      port: 18100,
      target: 'desktop',
      model: 'qwen4-35b-teq1',
      model_family: 'qwen4-35b-teq1',
      preset_id: 'desktop-q4-i8-teq1',
      instance_slots: 8,
      bound_windows: [],
      bound_window_count: 0,
    },
    slots: {},
  };
  const pool = normalizeRunnerSlots(runnerStatus, { desktopBaseUrl: 'http://127.0.0.1:18100/v1' });
  const customProviders = [
    { id: 'qwen-personal-1', kind: 'api-key', baseUrl: 'http://127.0.0.1:18100/v1', model: 'qwen4-35b-teq1' },
    { id: 'ollama-other', kind: 'api-key', baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama3' },
  ];
  const leads = [
    {
      id: 'lead-bound',
      name: 'Math4',
      provider: 'custom',
      customProviderId: 'qwen-personal-1',
      model: 'qwen4-35b-teq1',
      status: 'working',
      modelInstance: { target: 'desktop', slot: null, endpointUrl: 'http://127.0.0.1:18100/v1', model: 'qwen4-35b-teq1', instanceSlots: 8 },
    },
    {
      id: 'lead-legacy-fork',
      name: 'Math4 (fork)',
      provider: 'custom',
      customProviderId: 'qwen-personal-1',
      model: 'qwen4-35b-teq1',
      status: 'working',
      // No modelInstance (pre-fix fork or direct custom switch)
    },
    {
      id: 'lead-detached',
      name: 'Detached Qwen',
      provider: 'custom',
      customProviderId: 'qwen-personal-1',
      model: 'qwen4-35b-teq1',
      status: 'ready',
      modelInstance: { target: 'desktop', slot: null, detached: true, endpointUrl: 'http://127.0.0.1:18100/v1' },
    },
    {
      id: 'lead-unrelated-local',
      name: 'Other Local',
      provider: 'custom',
      customProviderId: 'ollama-other',
      model: 'llama3',
      status: 'ready',
    },
    {
      id: 'lead-switched-away',
      name: 'Switched To Gemini',
      provider: 'antigravity',
      customProviderId: null,
      model: 'gemini-4-neon',
      status: 'working',
      modelInstance: { target: 'desktop', slot: null, endpointUrl: 'http://127.0.0.1:18100/v1' },
    },
  ];

  mergeBoundLeadsIntoPool(pool, leads, { customProviders, desktopEndpointUrl: 'http://127.0.0.1:18100/v1' });
  assert.deepEqual(pool.desktop.boundLeads.map((b) => b.id), ['lead-bound', 'lead-legacy-fork']);
  assert.equal(pool.desktop.boundCount, 2);
  assert.equal(pool.desktop.freeInstanceSlots, 6);
});

test('Forking a Desktop Qwen lead inherits modelInstance and increments pool boundCount; cross-vendor fork does not', async () => {
  const stateDir = makeTempDir('teharness-fork-desk-');
  writeFakeRunner(stateDir, { desktopSlots: 8 });
  const instance = createHarnessServer({ port: 0, stateDir, execMode: 'preview' });
  try {
    const { url } = await instance.listen();

    // Attach/spawn a Desktop Qwen lead via Instance Manager
    const attachRes = await fetch(`${url}/api/instances/attach`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ slot: 0, leadAction: 'spawn', leadName: 'Math4', depth: '2' }),
    });
    assert.equal(attachRes.status, 200);
    const attached = await attachRes.json();
    assert.equal(attached.ok, true);
    const parentId = attached.lead.id;
    assert.equal(attached.lead.provider, 'custom');
    assert.ok(attached.lead.modelInstance && attached.lead.modelInstance.target === 'desktop');

    const poolBefore = await (await fetch(`${url}/api/instances/pool?includeRentals=0`)).json();
    assert.equal(poolBefore.desktop.boundCount, 1);
    assert.deepEqual(poolBefore.desktop.boundLeads.map((l) => l.id), [parentId]);
    assert.equal(poolBefore.desktop.freeInstanceSlots, 7);

    // Same-provider fork must inherit modelInstance and count in pool
    const forkRes = await fetch(`${url}/api/leads/${parentId}/fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Math4 (fork)' }),
    });
    assert.equal(forkRes.status, 201);
    const forked = await forkRes.json();
    assert.equal(forked.lead.provider, 'custom');
    assert.equal(forked.lead.customProviderId, attached.lead.customProviderId);
    assert.ok(forked.lead.modelInstance, 'forked Desktop Qwen lead must inherit modelInstance');
    assert.equal(forked.lead.modelInstance.target, 'desktop');
    assert.equal(forked.lead.modelInstance.endpointUrl, attached.lead.modelInstance.endpointUrl);
    assert.equal(forked.lead.modelInstance.presetId, attached.lead.modelInstance.presetId);
    assert.equal(forked.lead.depth, attached.lead.depth);

    const poolAfterFork = await (await fetch(`${url}/api/instances/pool?includeRentals=0`)).json();
    assert.equal(poolAfterFork.desktop.boundCount, 2);
    assert.equal(poolAfterFork.desktop.boundLeads.length, 2);
    assert.ok(poolAfterFork.desktop.boundLeads.some((l) => l.id === forked.lead.id));
    assert.equal(poolAfterFork.desktop.freeInstanceSlots, 6);

    // Cross-vendor fork (Qwen -> Claude) must NOT inherit modelInstance or increment count
    const crossRes = await fetch(`${url}/api/leads/${parentId}/fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Math4 Claude Fork', provider: 'claude' }),
    });
    assert.equal(crossRes.status, 201);
    const crossForked = await crossRes.json();
    assert.equal(crossForked.lead.provider, 'claude');
    assert.equal(crossForked.lead.modelInstance ?? null, null);

    const poolAfterCross = await (await fetch(`${url}/api/instances/pool?includeRentals=0`)).json();
    assert.equal(poolAfterCross.desktop.boundCount, 2);
    assert.equal(poolAfterCross.desktop.freeInstanceSlots, 6);

    // Detaching parent and forking it must NOT re-attach or count the new fork
    const detRes = await fetch(`${url}/api/instances/detach`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ leadId: parentId }),
    });
    assert.equal(detRes.status, 200);
    const poolAfterDetach = await (await fetch(`${url}/api/instances/pool?includeRentals=0`)).json();
    assert.equal(poolAfterDetach.desktop.boundCount, 1);

    const detForkRes = await fetch(`${url}/api/leads/${parentId}/fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Detached Fork' }),
    });
    assert.equal(detForkRes.status, 201);
    const detFork = await detForkRes.json();
    assert.equal(detFork.lead.modelInstance.detached, true, 'like its parent, the fork waits for a GPU');
    const poolAfterDetachedFork = await (await fetch(`${url}/api/instances/pool?includeRentals=0`)).json();
    assert.equal(poolAfterDetachedFork.desktop.boundCount, 1);
  } finally {
    await instance.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Forking a Colab slot lead registers via runner, inherits modelInstance, and enforces instanceSlots cap', async () => {
  const stateDir = makeTempDir('teharness-fork-colab-');
  const { logPath } = writeFakeRunner(stateDir, { colabActive: true, colabSlots: 2 });
  const instance = createHarnessServer({ port: 0, stateDir, execMode: 'preview' });
  try {
    const { url } = await instance.listen();

    const attachRes = await fetch(`${url}/api/instances/attach`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ slot: 1, leadAction: 'spawn', leadName: 'Colab Parent' }),
    });
    assert.equal(attachRes.status, 200);
    const parent = (await attachRes.json()).lead;
    assert.equal(parent.modelInstance.slot, 1);
    assert.equal(parent.modelInstance.allocationId, 'alloc-colab-1');

    // First fork fits inside instanceSlots=2
    const fork1Res = await fetch(`${url}/api/leads/${parent.id}/fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Colab Fork 1' }),
    });
    assert.equal(fork1Res.status, 201);
    const fork1 = (await fork1Res.json()).lead;
    assert.equal(fork1.modelInstance.slot, 1);
    assert.equal(fork1.modelInstance.allocationId, 'alloc-colab-1');

    const calls = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(calls.some((c) => c.cmd === 'attach' && c.args.includes(fork1.id)), 'runner attach must be called with forkId');

    const poolAfter1 = await (await fetch(`${url}/api/instances/pool?includeRentals=0`)).json();
    assert.equal(poolAfter1.slots['1'].boundCount, 2);
    assert.equal(poolAfter1.slots['1'].freeInstanceSlots, 0);

    // Second fork exceeds instanceSlots=2 -> 409 INSTANCE_SLOTS_FULL
    const fork2Res = await fetch(`${url}/api/leads/${parent.id}/fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Colab Fork Overflow' }),
    });
    assert.equal(fork2Res.status, 409);
    const fork2Err = await fork2Res.json();
    assert.equal(fork2Err.code, 'INSTANCE_SLOTS_FULL');
  } finally {
    await instance.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Forking a Managed Rental lead resolves tools-enabled-managed, inherits modelInstance, and enforces instanceSlots cap', async () => {
  const stateDir = makeTempDir('teharness-fork-managed-');
  const workDir = makeTempDir('teharness-fork-managed-ws-');
  const managedId = 'tegpu-' + 'a'.repeat(24);
  const bootstrap = createHarnessServer({ port: 0, stateDir, execMode: 'live-cli', defaultWorkspace: workDir });
  let wsId;
  try {
    const { url } = await bootstrap.listen();
    const st = await (await fetch(`${url}/api/state`)).json();
    wsId = st.defaultWorkspaceId;
  } finally {
    await bootstrap.close();
  }
  const persisted = JSON.parse(fs.readFileSync(path.join(stateDir, 'harness-state.json'), 'utf8'));
  persisted.leads.push({
    id: 'lead-rental-1',
    name: 'Rental Lead',
    workspaceId: wsId,
    workspace: workDir,
    computerId: 'local',
    provider: 'custom',
    customProviderId: 'tools-enabled-managed',
    customProviderLabel: 'ToolsEnabled GPU · Nebius',
    model: 'qwen4-35b-teq1',
    modelLabel: 'qwen4-35b-teq1',
    modelShort: 'qwen4-35b-teq1',
    status: 'ready',
    mode: 'ACT',
    effort: 'high',
    modelInstance: {
      managedId,
      vendor: 'nebius',
      gpu: 'H100',
      target: 'managed',
      slot: null,
      endpointUrl: 'https://rental.example.invalid/v1',
      model: 'qwen4-35b-teq1',
      instanceSlots: 2,
      tools: true,
    },
    messages: [],
    asks: [],
    workers: [],
    diffs: [],
  });
  fs.writeFileSync(path.join(stateDir, 'harness-state.json'), JSON.stringify(persisted, null, 2));
  const instance = createHarnessServer({ port: 0, stateDir, execMode: 'live-cli', defaultWorkspace: workDir });
  try {
    const { url } = await instance.listen();

    const fork1Res = await fetch(`${url}/api/leads/lead-rental-1/fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Rental Fork 1' }),
    });
    assert.equal(fork1Res.status, 201);
    const fork1 = (await fork1Res.json()).lead;
    assert.equal(fork1.provider, 'custom');
    assert.equal(fork1.customProviderId, 'tools-enabled-managed');
    assert.equal(fork1.modelInstance.managedId, managedId);
    assert.equal(fork1.modelInstance.target, 'managed');
    assert.equal(fork1.modelInstance.gpu, 'H100');

    // Second fork hits instanceSlots=2 cap -> 409 INSTANCE_SLOTS_FULL
    const fork2Res = await fetch(`${url}/api/leads/lead-rental-1/fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Rental Fork Overflow' }),
    });
    assert.equal(fork2Res.status, 409);
    const fork2Err = await fork2Res.json();
    assert.equal(fork2Err.code, 'INSTANCE_SLOTS_FULL');
  } finally {
    await instance.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
