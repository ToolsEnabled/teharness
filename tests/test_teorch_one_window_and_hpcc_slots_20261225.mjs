#!/usr/bin/env node
/**
 * TE Orch 1-window attachment cap + launchable custom HPCC slots under TEGPU (owner, 2026-12-25).
 *
 * 1. A 256-slot native GPU (G4) or 48-slot HPCC GPU owned by a TE Orch lead reports:
 *    teOrch: true, windowCap: 1, instanceSlots: 1, freeInstanceSlots: 0, full: true (NEVER 255/47 free!),
 *    while preserving nSlots (256 / 48) for backend agent-slot visibility.
 * 2. POST /api/instances/attach and POST /api/instances/managed/join fail closed with 409 INSTANCE_SLOTS_FULL
 *    when a 2nd window attempts to attach to a TE Orch GPU (even when native: true).
 * 3. Private 0600 hpcc.json exposes generic HPCC 1..N custom slots in /api/instances/pool (rentals.hpccSlots)
 *    and /api/instances/rentals/active; world-readable or missing hpcc.json exposes [].
 * 4. POST /api/instances/hpcc/launch reuses free HPCC slots, refuses full TE Orch HPCC slots (409),
 *    and launches new HPCC slots via te-instance-manager hpcc start.
 * 5. TUI connectSharedPick routes target:"hpcc" -> /api/instances/hpcc/launch and target:"managed" -> /api/instances/managed/join.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { cleanup, openHub, tempDir } from './fixture-local-lead.mjs';
import { modelServer } from './fixture-model-server.mjs';
import { loadTui } from './ui-vm.mjs';
import { buildHpccSlots, readHpccConfig } from '../server/lib/managed-instances.mjs';

const BY_HAND = { 'x-teharness-client': 'terminal' };

function writePrivateHpccConfig(dir, mode = 0o600) {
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
      'muse-glimmer-1.5': { model_id: 'muse-glimmer-1.5', preset_model: 'muse-glimmer-1.5', engine: 'local-gpu-engine', slots: 48, ctx: 110000, kv_pool: 1048576, base_port: 18299 },
      'qwen4-35b-a3b': { model_id: 'qwen4-35b-a3b', preset_model: 'qwen4-35b-a3b', engine: 'llamacpp', slots: 16, ctx: 131072, kv_pool: 524288, base_port: 18300 },
    },
  }), { mode });
  fs.chmodSync(p, mode);
  return p;
}

function writeFakeManagedRunner(dir, stateFile) {
  const runner = path.join(dir, 'fake-managed.mjs');
  fs.writeFileSync(runner, `#!${process.execPath}
import fs from 'node:fs';
const rawArgs = process.argv.slice(2);
const args = rawArgs[0] === 'managed' ? rawArgs.slice(1) : rawArgs;
const st = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
if (args[0] === 'list') {
  console.log(JSON.stringify({ ok: true, instances: st.instances }));
} else if (args[0] === 'status') {
  const id = args[1];
  const inst = st.instances.find((i) => i.id === id) || null;
  if (!inst) { console.log(JSON.stringify({ ok: false, error: 'not found' })); process.exit(1); }
  console.log(JSON.stringify({ ok: true, instance: inst }));
} else if (args[0] === 'hpcc' && args[1] === 'start') {
  const modelIdx = args.indexOf('--model');
  const slotsIdx = args.indexOf('--slots');
  const ctxIdx = args.indexOf('--ctx');
  const model = modelIdx >= 0 ? args[modelIdx + 1] : 'muse-glimmer-1.5';
  const slots = slotsIdx >= 0 ? Number(args[slotsIdx + 1]) : 48;
  const ctx = ctxIdx >= 0 ? Number(args[ctxIdx + 1]) : 110000;
  const id = 'tegpu-000000000000000099990002';
  const created = {
    id, vendor: 'hpcc', provider: 'hpcc', region: 'hpcc',
    gpu_id: 'RTX 6000 Ada (HPCC)', gpu: 'RTX 6000 Ada (HPCC)', gpu_vram_gb: 48, model, engine: 'local-gpu-engine',
    status: 'running', ready: true, endpoint_url: st.endpointUrl.endsWith('/v1') ? st.endpointUrl : st.endpointUrl + '/v1',
    instance_slots: slots, ctx, settings: { slots, ctx }, stoppable: true,
  };
  st.instances = st.instances.filter((i) => i.id !== id).concat([created]);
  st.launches = (st.launches || []).concat([{ args, model, slots, ctx }]);
  fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(st));
  console.log(JSON.stringify({ ok: true, id, slurm_job_id: '99990002', model, slots, ctx }));
} else if (args[0] === 'hpcc' && args[1] === 'stop') {
  const id = args[2];
  st.instances = st.instances.filter((i) => i.id !== id);
  fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(st));
  console.log(JSON.stringify({ ok: true, stopped: true, id }));
} else {
  console.log(JSON.stringify({ ok: true }));
}
`, { mode: 0o700 });
  return runner;
}

test('readHpccConfig & buildHpccSlots enforce 0600 privacy and expose 2 generic custom slots with TE Orch 1-window cap', (t) => {
  const dir = tempDir(t, 'hpcc-cfg');
  const badPath = writePrivateHpccConfig(dir, 0o644);
  assert.equal(readHpccConfig({ env: { TEGPU_HPCC_CONFIG: badPath } }), null, 'world-readable hpcc.json must be ignored');
  assert.deepEqual(buildHpccSlots([], [], { env: { TEGPU_HPCC_CONFIG: path.join(dir, 'missing.json') } }), []);

  const okPath = writePrivateHpccConfig(dir, 0o600);
  const active = [{
    id: 'tegpu-000000000000000033625318',
    vendor: 'hpcc',
    gpu: 'RTX 6000 Ada (HPCC)',
    vramGb: 48,
    ready: true,
    status: 'running',
    model: 'muse-glimmer-1.5',
    engine: 'local-gpu-engine',
    nSlots: 48,
    instanceSlots: 1,
    boundCount: 1,
    holderCount: 1,
    teOrch: true,
    boundLeads: [{ id: 'lead-b601f3', name: 'HPCC-Cerny-TEOrch', status: 'working' }],
  }];
  const slots = buildHpccSlots(active, [], { env: { TEGPU_HPCC_CONFIG: okPath } });
  assert.equal(slots.length, 2);
  assert.equal(slots[0].label, 'HPCC 1');
  assert.equal(slots[0].active, true);
  assert.equal(slots[0].teOrch, true);
  assert.equal(slots[0].windowCap, 1);
  assert.equal(slots[0].instanceSlots, 1);
  assert.equal(slots[0].freeInstanceSlots, 0);
  assert.equal(slots[0].nSlots, 48);
  assert.equal(slots[0].full, true);
  assert.equal(slots[1].label, 'HPCC 2');
  assert.equal(slots[1].active, false);
  assert.equal(slots[1].status, 'off');
  assert.equal(slots[1].launchable, true);
  assert.equal(slots[1].models.length, 2);
});

test('256-slot native Colab G4 running TE Orch reports 1 window cap (0 free, NEVER 255 free) and blocks 2nd attach', async (t) => {
  const dir = tempDir(t, 'teorch-g4-cap');
  const workspace = path.join(dir, 'work');
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(workspace); fs.mkdirSync(stateDir);

  const mkServer = async (totalSlots) => {
    const s = await modelServer('local-llamacpp');
    if (s.answers['/v1/models']?.body?.data) s.answers['/v1/models'].body.data = [{ id: 'muse-glimmer-1.5' }];
    if (s.answers['/v1/health']?.body) s.answers['/v1/health'].body.total_slots = totalSlots;
    cleanup(t, s.close);
    return s;
  };
  const server = await mkServer(256);
  const hpccServer1 = await mkServer(48);
  const hpccServer2 = await mkServer(48);

  const report = path.join(dir, 'report.json');
  fs.writeFileSync(report, JSON.stringify({
    ok: true,
    desktop: { active: false, healthy: false },
    slots: {
      '1': {
        slot: 1, target: 'g4', active: true, healthy: true,
        instance_slots: 256, endpoint_url: server.url, allocation_id: 'alloc-g4-1',
      },
    },
  }));
  const runner = path.join(dir, 'runner.mjs');
  fs.writeFileSync(runner, `#!${process.execPath}\nimport fs from 'node:fs';\nif (process.argv[2] === 'status') { console.log(fs.readFileSync(${JSON.stringify(report)}, 'utf8')); } else { console.log(JSON.stringify({ ok: true, slot: 1, target: 'g4', endpoint_url: ${JSON.stringify(server.url)}, allocation_id: 'alloc-g4-1', instance_slots: 256 })); }\n`, { mode: 0o700 });
  fs.writeFileSync(path.join(stateDir, 'instance-runner.json'), JSON.stringify({ command: runner, desktopBaseUrl: server.url }));

  const oldManaged = process.env.TEHARNESS_MANAGED_RUNNER;
  const oldHpcc = process.env.TEGPU_HPCC_CONFIG;
  const hpccPath = writePrivateHpccConfig(dir, 0o600);
  const managedState = path.join(dir, 'managed.json');
  fs.writeFileSync(managedState, JSON.stringify({
    endpointUrl: hpccServer2.url,
    instances: [{
      id: 'tegpu-000000000000000099990001', vendor: 'hpcc', provider: 'hpcc', region: 'hpcc',
      gpu_id: 'RTX 6000 Ada (HPCC)', gpu: 'RTX 6000 Ada (HPCC)', gpu_vram_gb: 48, model: 'muse-glimmer-1.5', engine: 'local-gpu-engine',
      status: 'running', ready: true, endpoint_url: hpccServer1.url,
      instance_slots: 48, ctx: 110000, settings: { slots: 48, ctx: 110000 }, stoppable: true,
    }],
    launches: [],
  }));
  process.env.TEHARNESS_MANAGED_RUNNER = writeFakeManagedRunner(dir, managedState);
  process.env.TEGPU_HPCC_CONFIG = hpccPath;
  t.after(() => {
    if (oldManaged === undefined) delete process.env.TEHARNESS_MANAGED_RUNNER; else process.env.TEHARNESS_MANAGED_RUNNER = oldManaged;
    if (oldHpcc === undefined) delete process.env.TEGPU_HPCC_CONFIG; else process.env.TEGPU_HPCC_CONFIG = oldHpcc;
  });

  const hub = await openHub(t, stateDir, workspace);

  // 1) Attach TE Orch lead onto 256-slot G4 Colab slot 1
  const g4Attach = await hub.api('/api/instances/attach', { slot: 1, leadAction: 'spawn', teOrch: true, leadName: 'G4 TE Orch', workspace }, { headers: BY_HAND });
  assert.equal(g4Attach.status, 200, JSON.stringify(g4Attach.json).slice(0, 400));

  // Verify /api/instances/pool reports teOrch: true, instanceSlots: 1, freeInstanceSlots: 0 (NEVER 255!)
  const pool1 = await hub.api('/api/instances/pool');
  assert.equal(pool1.status, 200);
  const s1 = pool1.json.slots['1'];
  assert.equal(s1.teOrch, true, JSON.stringify(s1));
  assert.equal(s1.windowCap, 1, JSON.stringify(s1));
  assert.equal(s1.instanceSlots, 1, JSON.stringify(s1));
  assert.equal(s1.freeInstanceSlots, 0, JSON.stringify(s1));
  assert.equal(s1.full, true, JSON.stringify(s1));
  assert.equal(s1.boundCount, 1, JSON.stringify(s1));

  // Verify 2nd attach to G4 slot 1 is refused 409 INSTANCE_SLOTS_FULL even though server is native!
  const g4Second = await hub.api('/api/instances/attach', { slot: 1, leadAction: 'spawn', leadName: 'Second Window', workspace }, { headers: BY_HAND });
  assert.equal(g4Second.status, 409, JSON.stringify(g4Second.json).slice(0, 400));
  assert.equal(g4Second.json.code, 'INSTANCE_SLOTS_FULL');

  // 2) Attach TE Orch lead onto HPCC 1 via /api/instances/managed/join
  const hpcc1Join = await hub.api('/api/instances/managed/join', { id: 'tegpu-000000000000000099990001', leadAction: 'spawn', teOrch: true, leadName: 'HPCC 1 TE Orch', workspace }, { headers: BY_HAND });
  assert.equal(hpcc1Join.status, 200, JSON.stringify(hpcc1Join.json).slice(0, 400));

  // Pool now shows 2 HPCC slots: HPCC 1 = TE Orch 1/1 window (0 free, nSlots=48), HPCC 2 = off & launchable
  const pool2 = await hub.api('/api/instances/pool');
  const hSlots = pool2.json.rentals.hpccSlots;
  assert.equal(hSlots.length, 2, JSON.stringify(hSlots));
  assert.equal(hSlots[0].label, 'HPCC 1');
  assert.equal(hSlots[0].teOrch, true);
  assert.equal(hSlots[0].instanceSlots, 1);
  assert.equal(hSlots[0].freeInstanceSlots, 0);
  assert.equal(hSlots[0].nSlots, 48);
  assert.equal(hSlots[0].full, true);
  assert.equal(hSlots[1].label, 'HPCC 2');
  assert.equal(hSlots[1].status, 'off');
  assert.equal(hSlots[1].launchable, true);

  // Refuses 2nd window on HPCC 1 via BOTH managed/join and hpcc/launch
  const hpcc1DupJoin = await hub.api('/api/instances/managed/join', { id: 'tegpu-000000000000000099990001', leadAction: 'spawn', leadName: 'HPCC 1 Dup', workspace }, { headers: BY_HAND });
  assert.equal(hpcc1DupJoin.status, 409, JSON.stringify(hpcc1DupJoin.json));
  assert.equal(hpcc1DupJoin.json.code, 'INSTANCE_SLOTS_FULL');

  const hpcc1DupLaunch = await hub.api('/api/instances/hpcc/launch', { slot: 1, leadAction: 'spawn', leadName: 'HPCC 1 Dup2', workspace }, { headers: BY_HAND });
  assert.equal(hpcc1DupLaunch.status, 409, JSON.stringify(hpcc1DupLaunch.json));
  assert.equal(hpcc1DupLaunch.json.code, 'INSTANCE_SLOTS_FULL');

  // 3) Launch HPCC 2 via /api/instances/hpcc/launch (just like Desktop!)
  const hpcc2Launch = await hub.api('/api/instances/hpcc/launch', {
    slot: 2, model: 'muse-glimmer-1.5', slots: 48, ctx: 110000, teOrch: true,
    leadAction: 'spawn', leadName: 'HPCC 2 TE Orch', workspace,
  }, { headers: BY_HAND });
  assert.equal(hpcc2Launch.status, 200, JSON.stringify(hpcc2Launch.json).slice(0, 400));
  assert.equal(hpcc2Launch.json.launched, true);
  assert.equal(hpcc2Launch.json.managedId, 'tegpu-000000000000000099990002');
  assert.equal(hpcc2Launch.json.lead.te?.kind, 'orch');
  const mState = JSON.parse(fs.readFileSync(managedState, 'utf8'));
  assert.equal(mState.launches.length, 1);
  assert.equal(mState.launches[0].model, 'muse-glimmer-1.5');
  assert.equal(mState.launches[0].slots, 48);

  // Stop HPCC 2 via /api/instances/hpcc/stop
  const hpcc2Stop = await hub.api('/api/instances/hpcc/stop', { id: 'tegpu-000000000000000099990002' }, { headers: BY_HAND });
  assert.equal(hpcc2Stop.status, 200, JSON.stringify(hpcc2Stop.json));
  assert.equal(hpcc2Stop.json.stopped, true);
});

test('TUI connectSharedPick routes target:hpcc and target:managed picks cleanly with teOrch', async () => {
  const calls = [];
  const tui = loadTui({
    fetch: async (rawUrl, opts = {}) => {
      const u = new URL(rawUrl);
      calls.push({ method: opts.method || 'GET', pathname: u.pathname, body: opts.body ? JSON.parse(opts.body) : null });
      return { ok: true, status: 200, json: async () => ({ ok: true, lead: null }) };
    },
  });
  const iv = tui.ensureInstancesView();
  await tui.connectSharedPick(iv, {
    ok: true, teOrch: true,
    instance: { target: 'hpcc', hpcc_slot: 2, model: 'muse-glimmer-1.5', slots: 48, ctx: 110000, launch_new: true },
  }, 'spawn', null);
  const hCall = calls.find((c) => c.pathname === '/api/instances/hpcc/launch');
  assert.ok(hCall, JSON.stringify(calls));
  assert.equal(hCall.body.slot, 2);
  assert.equal(hCall.body.model, 'muse-glimmer-1.5');
  assert.equal(hCall.body.teOrch, true);
  assert.equal(hCall.body.launchNew, true);

  calls.length = 0;
  await tui.connectSharedPick(iv, {
    ok: true,
    instance: { target: 'managed', managed_id: 'tegpu-000000000000000099990001', gpu: 'RTX 6000 Ada (HPCC)' },
  }, 'spawn', null);
  const mCall = calls.find((c) => c.pathname === '/api/instances/managed/join');
  assert.ok(mCall, JSON.stringify(calls));
  assert.equal(mCall.body.id, 'tegpu-000000000000000099990001');
});
