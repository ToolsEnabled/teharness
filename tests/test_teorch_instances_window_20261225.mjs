#!/usr/bin/env node
/**
 * TE Orch is a choice of Instance Manager, never a row of the model lists (owner, 2026-12-25).
 *
 * In GPU setup the Windows row offers TE Orch: one window with the whole GPU. The lead made there runs TE Orch Local
 * on that GPU and no other; no other lead joins that GPU and no launch replaces it; TE Orch joins no GPU that other
 * leads use.
 *
 * Every hub has its own state folder, a played GPU runner and a stand-in model server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { cleanup, openHub, tempDir } from './fixture-local-lead.mjs';
import { modelServer } from './fixture-model-server.mjs';
import { loadTui } from './ui-vm.mjs';
import { createLeadOrchestrator } from '../server/lib/te-orch/index.mjs';

process.env.TEHARNESS_MANAGED_RUNNER = '/nonexistent/te-instance-manager';
const BY_HAND = { 'x-teharness-client': 'terminal' };

async function desktopGpu(t, { windows = 4 } = {}) {
  const dir = tempDir(t, 'teorch-gpu');
  const workspace = path.join(dir, 'work');
  const stateDir = path.join(dir, 'state');
  for (const folder of [workspace, stateDir]) fs.mkdirSync(folder);
  const server = await modelServer('glimmer-engine');
  cleanup(t, server.close);
  const report = path.join(dir, 'report.json');
  fs.writeFileSync(report, JSON.stringify({ ok: true, desktop: { active: true, healthy: true, instance_slots: windows }, slots: {} }));
  const runner = path.join(dir, 'runner.mjs');
  fs.writeFileSync(runner, `#!${process.execPath}\nimport fs from 'node:fs';\nconsole.log(process.argv[2] === 'status' ? fs.readFileSync(${JSON.stringify(report)}, 'utf8') : '{"ok":true}');\n`, { mode: 0o700 });
  fs.writeFileSync(path.join(stateDir, 'instance-runner.json'), JSON.stringify({ command: runner, desktopBaseUrl: server.url }));
  const hub = await openHub(t, stateDir, workspace);
  return { hub, server, workspace };
}

const attach = (hub, body) => hub.api('/api/instances/attach', { slot: 0, ...body }, { headers: BY_HAND });

test('TE Orch chosen in Instance Manager makes a TE Orch Local lead that has the GPU to itself', async (t) => {
  const { hub, server, workspace } = await desktopGpu(t);
  const made = await attach(hub, { leadAction: 'spawn', teOrch: true, leadName: 'Orch on desktop', workspace });
  assert.equal(made.status, 200, JSON.stringify(made.json).slice(0, 400));
  const lead = made.json.lead;
  assert.equal(lead.te?.kind, 'orch');
  assert.equal(lead.te?.modelPolicy, 'local');
  assert.ok(lead.te?.gpu?.endpointUrl, JSON.stringify(lead.te));
  assert.equal(new URL(lead.te.gpu.endpointUrl).port, new URL(server.url).port);

  const second = await attach(hub, { leadAction: 'spawn', leadName: 'Another lead', workspace });
  assert.notEqual(second.status, 200, JSON.stringify(second.json).slice(0, 300));
  assert.match(JSON.stringify(second.json), /runs TE Orch/);

  const launch = await hub.api('/api/instances/launch', { target: 'desktop', leadAction: 'spawn', leadName: 'Launch over it', workspace }, { headers: BY_HAND });
  assert.notEqual(launch.status, 200, JSON.stringify(launch.json).slice(0, 300));
  assert.match(JSON.stringify(launch.json), /runs TE Orch/);

  const st = (await hub.api('/api/state')).json;
  assert.equal(st.leads.filter((l) => l.modelInstance && !l.modelInstance.detached).length, 1);
});

test('TE Orch joins no GPU that other leads use', async (t) => {
  const { hub, workspace } = await desktopGpu(t);
  const plain = await attach(hub, { leadAction: 'spawn', leadName: 'Plain lead', workspace });
  assert.equal(plain.status, 200, JSON.stringify(plain.json).slice(0, 300));
  assert.equal(plain.json.lead.te, undefined);
  const orch = await attach(hub, { leadAction: 'spawn', teOrch: true, leadName: 'Orch too', workspace });
  assert.notEqual(orch.status, 200, JSON.stringify(orch.json).slice(0, 300));
  assert.match(JSON.stringify(orch.json), /TE Orch takes the whole GPU/);
});

test('a TE Orch lead set up on one GPU asks TE Orch only about that GPU', async () => {
  const asked = [];
  const rows = [
    { model: 'glimmer-on-a', baseUrl: 'http://127.0.0.1:19110/v1', efforts: ['high'], maxContextTokens: 65536, freeSlots: 8 },
    { model: 'glimmer-on-b', baseUrl: 'http://127.0.0.1:19299', efforts: ['high'], maxContextTokens: 65536, freeSlots: 40 },
  ];
  const orch = createLeadOrchestrator({
    teloginsStore: { getApiKey: () => null, getApiUrl: () => '', isTeciApiEnabled: () => false, pickCliAccount: () => ({ known: false }) },
    resolveModel: (p, m) => ({ id: m, efforts: ['low', 'medium', 'high'], defaultEffort: 'high' }),
    installedVendors: () => [],
    localModels: (cid, opts = {}) => { asked.push(opts); return opts.pin ? rows.filter((r) => r.baseUrl === opts.pin) : rows; },
    gpuRoom: (cid, opts = {}) => { asked.push({ room: true, ...opts }); return { totalLocalGpus: 1, freeSlots: 8, maxFreeSlots: 8 }; },
  });
  assert.equal(orch.available('local', { modelPolicy: 'local' }).length, 2);
  const lead = {
    computerId: 'local', provider: 'custom', model: 'glimmer-on-a', effort: 'high',
    te: { v: 1, kind: 'orch', effort: 'high', modelPolicy: 'local', session: {}, gpu: { endpointUrl: 'http://127.0.0.1:19110/v1' } },
  };
  const d = await orch.beforeTurn(lead, { text: 'Read the brief', mode: 'READ', effort: 'high' });
  assert.ok(asked.some((o) => o.pin === 'http://127.0.0.1:19110/v1' && !o.room), JSON.stringify(asked));
  assert.ok(asked.some((o) => o.room && o.pin === 'http://127.0.0.1:19110/v1'), JSON.stringify(asked));
  assert.notEqual(d.action, 'move', JSON.stringify(d));
});

test('the model lists no longer offer TE Orch, and a TE Orch pick in Instance Manager reaches the attach call', async () => {
  const calls = [];
  const tui = loadTui({
    fetch: async (rawUrl, opts = {}) => {
      const u = new URL(rawUrl);
      calls.push({ method: opts.method || 'GET', pathname: u.pathname, body: opts.body ? JSON.parse(opts.body) : null });
      return { ok: true, status: 200, json: async () => ({ ok: true, lead: null }) };
    },
  });
  tui.ui.server = {
    providers: { claude: { id: 'claude', name: 'Claude', short: 'CLD', models: [{ id: 'claude-opus-5-5', label: 'Claude Opus 5.5', short: 'Opus 5.5', efforts: ['high'], defaultEffort: 'high' }] } },
    te: {
      label: 'TE',
      choices: [
        { id: 'orch', label: 'TE Orch', efforts: ['auto', 'high'], defaultEffort: 'auto' },
        { id: 'instance-manager', label: 'TE Instance Manager', provider: 'te', model: 'instance-manager', efforts: ['high'], defaultEffort: 'high', launchFlow: 'instances' },
      ],
    },
    leads: [],
  };
  const pickerItems = tui.getAllModelPickerItems(null).items;
  assert.ok(!pickerItems.some((i) => i.modelId === 'orch'), JSON.stringify(pickerItems.map((i) => i.key)));
  assert.ok(pickerItems.some((i) => i.modelId === 'instance-manager'));
  const vendors = tui.getSpawnVendorsForComputer({ id: 'local' });
  const te = vendors.find((v) => v.provider === 'te');
  assert.ok(te && !te.models.some((m) => m.id === 'orch') && te.models.some((m) => m.id === 'instance-manager'), JSON.stringify(te));

  const iv = tui.ensureInstancesView();
  await tui.connectSharedPick(iv, { ok: true, teOrch: true, instance: { target: 'g4', slot: 1, allocation_id: 'alloc-1' } }, 'spawn', null);
  const sent = calls.find((c) => c.pathname === '/api/instances/attach');
  assert.ok(sent, JSON.stringify(calls));
  assert.equal(sent.body.teOrch, true);
  assert.equal(sent.body.slot, 1);
  calls.length = 0;
  await tui.connectSharedPick(iv, { ok: true, instance: { target: 'g4', slot: 1, allocation_id: 'alloc-1' } }, 'spawn', null);
  assert.equal(calls.find((c) => c.pathname === '/api/instances/attach')?.body.teOrch, undefined);
});
