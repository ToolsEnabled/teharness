#!/usr/bin/env node
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { cleanup, openHub, tempDir, until } from './fixture-local-lead.mjs';
import { modelServer } from './fixture-model-server.mjs';
import { readHarnessState } from './fixture-state-path.mjs';
import { buildHpccSlots, reconcileStaleManagedLeads } from '../server/lib/managed-instances.mjs';

const BY_HAND = { 'x-teharness-client': 'terminal' };

function writePrivateHpccConfig(dir) {
  const p = path.join(dir, 'hpcc.json');
  fs.writeFileSync(p, JSON.stringify({
    version: 1,
    max_gpus: 2,
    gpu_label: 'RTX 6000 Ada (HPCC)',
    gpu_type: 'rtx6000ada',
    gpu_vram_gb: 48,
    mem_gb: 140,
    default_model: 'muse-glimmer-1.5',
    default_tier: 'agent',
    models: {
      'muse-glimmer-1.5': {
        model_id: 'muse-glimmer-1.5',
        preset_model: 'muse-glimmer-1.5',
        engine: 'local-gpu-engine',
        slots: 48,
        ctx: 110000,
        kv_pool: 1048576,
        base_port: 19299,
      },
    },
  }), { mode: 0o600 });
  fs.chmodSync(p, 0o600);
  return p;
}

test('reconcileStaleManagedLeads rebinds dead HPCC managedId on matching endpointUrl and clears stale waiting statusLine', () => {
  const leads = [
    {
      id: 'lead-hpcc-stale',
      name: 'HPCC-Ada6000-Cerny-TEOrch',
      status: 'ready',
      statusLine: 'Waiting for a local GPU (TE Orch Local never falls back to Frontier).',
      te: { kind: 'orch', modelPolicy: 'local', gpu: { endpointUrl: 'http://127.0.0.1:19299/v1', target: 'managed' } },
      modelInstance: {
        target: 'managed',
        managedId: 'tegpu-000000000000000033629822',
        vendor: 'hpcc',
        provider: 'hpcc',
        gpu: 'RTX 6000 Ada (HPCC)',
        model: 'muse-glimmer-1.5',
        endpointUrl: 'http://127.0.0.1:19299/v1',
        tools: true,
        attached: true,
      },
    },
    {
      id: 'lead-hpcc-other-port',
      name: 'Other-Port-Lead',
      status: 'ready',
      statusLine: 'Waiting for a local GPU (TE Orch Local never falls back to Frontier).',
      modelInstance: {
        target: 'managed',
        managedId: 'tegpu-000000000000000033620001',
        vendor: 'hpcc',
        provider: 'hpcc',
        gpu: 'RTX 6000 Ada (HPCC)',
        model: 'muse-glimmer-1.5',
        endpointUrl: 'http://127.0.0.1:18300/v1',
        tools: true,
        attached: true,
      },
    },
  ];
  const liveRecords = [
    {
      id: 'tegpu-000000000000000033631323',
      vendor: 'hpcc',
      provider: 'hpcc',
      gpu: 'RTX 6000 Ada (HPCC)',
      model: 'muse-glimmer-1.5',
      endpointUrl: 'http://127.0.0.1:19299/v1',
      status: 'running',
      ready: true,
    },
  ];
  const reconciled = reconcileStaleManagedLeads(leads, liveRecords);
  assert.equal(reconciled.length, 1);
  assert.equal(reconciled[0].leadId, 'lead-hpcc-stale');
  assert.equal(reconciled[0].fromManagedId, 'tegpu-000000000000000033629822');
  assert.equal(reconciled[0].toManagedId, 'tegpu-000000000000000033631323');
  assert.equal(leads[0].modelInstance.managedId, 'tegpu-000000000000000033631323');
  assert.equal(leads[0].statusLine, '');
  assert.equal(leads[1].modelInstance.managedId, 'tegpu-000000000000000033620001');
  assert.match(leads[1].statusLine, /Waiting for a local GPU/i);
});

test('buildHpccSlots excludes disconnected ghost records so HPCC 2 stays cleanly off', (t) => {
  const dir = tempDir(t, 'hpcc-ghost');
  const cfgPath = writePrivateHpccConfig(dir);
  const activeRentals = [
    {
      id: 'tegpu-000000000000000033631323',
      vendor: 'hpcc',
      provider: 'hpcc',
      gpu: 'RTX 6000 Ada (HPCC)',
      model: 'muse-glimmer-1.5',
      status: 'running',
      ready: true,
      nSlots: 48,
      instanceSlots: 1,
      teOrch: true,
      boundCount: 1,
      holderCount: 1,
      boundLeads: [{ id: 'lead-b601f3', name: 'HPCC-Ada6000-Cerny-TEOrch', status: 'ready' }],
    },
    {
      id: 'tegpu-000000000000000033620001',
      vendor: 'hpcc',
      provider: 'hpcc',
      gpu: 'RTX 6000 Ada (HPCC)',
      model: 'muse-glimmer-1.5',
      status: 'disconnected',
      ready: false,
      nSlots: 1,
      instanceSlots: 1,
      teOrch: true,
      boundCount: 1,
      holderCount: 1,
      boundLeads: [{ id: 'lead-old', name: 'Old-Dead-Lead', status: 'ready' }],
    },
  ];
  const slots = buildHpccSlots(activeRentals, [], { env: { ...process.env, TEGPU_HPCC_CONFIG: cfgPath }, slurmJobs: [] });
  assert.equal(slots.length, 2);
  assert.equal(slots[0].label, 'HPCC 1');
  assert.equal(slots[0].managedId, 'tegpu-000000000000000033631323');
  assert.equal(slots[0].teOrch, true);
  assert.equal(slots[0].boundCount, 1);
  assert.equal(slots[0].full, true);
  assert.equal(slots[0].jobStatus, 'HPCC-Ada6000-Cerny-TEOrch · ready');

  assert.equal(slots[1].label, 'HPCC 2');
  assert.equal(slots[1].status, 'off');
  assert.equal(slots[1].active, false);
  assert.equal(slots[1].ready, false);
  assert.equal(slots[1].managedId, null);
  assert.equal(slots[1].boundCount, 0);
  assert.deepEqual(slots[1].boundLeads, []);
  assert.equal(slots[1].jobStatus, '');
  assert.equal(slots[1].launchable, true);
});

test('End-to-end hub SLURM job restart reconciles TE Orch lead from dead managedId onto new live HPCC 1 and clears HPCC 2 ghost', async (t) => {
  const dir = tempDir(t, 'hpcc-reconcile-hub');
  const workspace = path.join(dir, 'work');
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  const cfgPath = writePrivateHpccConfig(dir);

  const srv = await modelServer('local-llamacpp');
  if (srv.answers['/v1/models']?.body?.data) srv.answers['/v1/models'].body.data = [{ id: 'muse-glimmer-1.5' }];
  if (srv.answers['/v1/health']?.body) {
    srv.answers['/v1/health'].body.total_slots = 48;
    srv.answers['/v1/health'].body.busy_slots = 0;
    srv.answers['/v1/health'].body.slots_processing = 0;
  }
  cleanup(t, srv.close);

  const managedStateFile = path.join(dir, 'managed.json');
  const makeInstance = (id) => ({
    id,
    status: 'running',
    provider: 'hpcc',
    vendor: 'hpcc',
    region: 'ucr-hpcc',
    gpu_id: 'RTX 6000 Ada (HPCC)',
    gpu: 'RTX 6000 Ada (HPCC)',
    gpu_vram_gb: 48,
    vram_gb: 48,
    model: 'muse-glimmer-1.5',
    engine: 'local-gpu-engine',
    slots: 48,
    instance_slots: 48,
    context: 110000,
    ctx: 110000,
    settings: { slots: 48, ctx: 110000, engine: 'local-gpu-engine' },
    endpoint_url: srv.url,
    tools: true,
    ready: true,
    stoppable: true,
  });
  // Phase 1: Original SLURM job 33629822 running on srv.url
  fs.writeFileSync(managedStateFile, JSON.stringify({ instances: [makeInstance('tegpu-000000000000000033629822')] }));

  const fakeMgr = path.join(dir, 'fake-te-instance-manager');
  fs.writeFileSync(fakeMgr, `#!${process.execPath}
import fs from 'node:fs';
const args = process.argv.slice(2);
const st = JSON.parse(fs.readFileSync(${JSON.stringify(managedStateFile)}, 'utf8'));
if (args[0] === 'managed' && args[1] === 'list') {
  console.log(JSON.stringify({ ok: true, instances: st.instances, starting: [] }));
} else if (args[0] === 'managed' && args[1] === 'status') {
  const rec = st.instances.find((i) => i.id === args[2]);
  console.log(JSON.stringify(rec ? { ok: true, instance: rec } : { ok: false, error: 'not found' }));
} else if (args[0] === 'hpcc' && args[1] === 'status') {
  console.log(JSON.stringify({ ok: true, probe_ok: true, user_jobs: [] }));
} else {
  console.log(JSON.stringify({ ok: true }));
}
`, { mode: 0o700 });

  const oldManaged = process.env.TEHARNESS_MANAGED_RUNNER;
  const oldHpcc = process.env.TEGPU_HPCC_CONFIG;
  process.env.TEHARNESS_MANAGED_RUNNER = fakeMgr;
  process.env.TEGPU_HPCC_CONFIG = cfgPath;
  t.after(() => {
    if (oldManaged === undefined) delete process.env.TEHARNESS_MANAGED_RUNNER; else process.env.TEHARNESS_MANAGED_RUNNER = oldManaged;
    if (oldHpcc === undefined) delete process.env.TEGPU_HPCC_CONFIG; else process.env.TEGPU_HPCC_CONFIG = oldHpcc;
  });

  const hub = await openHub(t, stateDir, workspace);

  // Attach real TE Orch lead to original SLURM job 33629822
  const joined = await hub.api('/api/instances/managed/join', {
    id: 'tegpu-000000000000000033629822',
    leadAction: 'spawn',
    teOrch: true,
    leadName: 'HPCC-Ada6000-Cerny-TEOrch',
    workspace,
  }, { headers: BY_HAND });
  assert.equal(joined.status, 200, JSON.stringify(joined.json).slice(0, 400));
  const leadId = joined.json.leadId;
  assert.ok(leadId);

  // Phase 2: Simulate SLURM job restart -> 33629822 dies, 33631323 comes up on the EXACT SAME endpointUrl
  fs.writeFileSync(managedStateFile, JSON.stringify({ instances: [makeInstance('tegpu-000000000000000033631323')] }));

  // Poll /api/instances/pool — must reconcile lead onto 33631323 on HPCC 1 and leave HPCC 2 cleanly off
  const res = await hub.api('/api/instances/pool');
  assert.equal(res.status, 200, JSON.stringify(res.json).slice(0, 400));
  const hSlots = res.json.rentals.hpccSlots;
  assert.equal(hSlots.length, 2, JSON.stringify(hSlots));

  assert.equal(hSlots[0].label, 'HPCC 1');
  assert.equal(hSlots[0].managedId, 'tegpu-000000000000000033631323');
  assert.equal(hSlots[0].ready, true);
  assert.equal(hSlots[0].teOrch, true);
  assert.equal(hSlots[0].boundCount, 1);
  assert.equal(hSlots[0].windowCap, 1);
  assert.equal(hSlots[0].full, true);
  assert.equal(hSlots[0].boundLeads[0].id, leadId);
  assert.match(hSlots[0].jobStatus, /^HPCC-Ada6000-Cerny-TEOrch · /);

  assert.equal(hSlots[1].label, 'HPCC 2');
  assert.equal(hSlots[1].status, 'off');
  assert.equal(hSlots[1].active, false);
  assert.equal(hSlots[1].ready, false);
  assert.equal(hSlots[1].managedId, null);
  assert.equal(hSlots[1].boundCount, 0);
  assert.deepEqual(hSlots[1].boundLeads, []);
  assert.equal(hSlots[1].jobStatus, '');
  assert.equal(hSlots[1].launchable, true);

  // Persisted harness-state.json must have updated managedId -> 33631323
  const savedLead = await until(() => {
    try {
      const st = readHarnessState(stateDir);
      const hit = (st.leads || []).find((l) => l.id === leadId);
      return hit && hit.modelInstance?.managedId === 'tegpu-000000000000000033631323' ? hit : null;
    } catch { return null; }
  }, 'persisted reconciled managedId 33631323', 5000);
  assert.equal(savedLead.modelInstance.managedId, 'tegpu-000000000000000033631323');
});
