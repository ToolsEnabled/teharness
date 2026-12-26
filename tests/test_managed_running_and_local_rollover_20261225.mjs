import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRunningGpus } from '../server/lib/running-gpus.mjs';
import { createLeadOrchestrator } from '../server/lib/te-orch/index.mjs';

test('runningGpus deduplicates managed rental with endpointUrl and marks TE Orch GPU full', async () => {
  const servers = {
    async read() {
      return {
        answers: true,
        native: true,
        loading: false,
        locked: false,
        model: 'muse-glimmer-1.5',
        name: 'Muse-Glimmer-1.5',
        family: 'muse-glimmer-1.5',
        engine: 'tesolo',
        contextLength: 110000,
        slots: 48,
        busy: 1,
        waiting: 0,
        cached: 10,
        models: [{ id: 'muse-glimmer-1.5', name: 'Muse-Glimmer-1.5' }],
        choice: false,
      };
    },
    last: () => null,
  };
  const leads = [{
    id: 'lead-hpcc',
    archived: false,
    twinOf: null,
    te: { kind: 'orch', modelPolicy: 'local', gpu: { endpointUrl: 'http://127.0.0.1:18299/v1' } },
    modelInstance: { target: 'managed', managedId: 'tegpu-000000000000000033625318', endpointUrl: 'http://127.0.0.1:18299/v1', detached: false },
  }];
  const rg = createRunningGpus({
    servers,
    leads: () => leads,
    entries: () => [{ id: 'hpcc-ada6000-glimmer', baseUrl: 'http://127.0.0.1:18299', label: 'HPCC Ada6000' }],
    ports: [],
  });
  const rows = await rg.list({
    pool: null,
    rentals: [{
      id: 'tegpu-000000000000000033625318',
      status: 'running',
      ready: true,
      endpointUrl: 'http://127.0.0.1:18299/v1',
      provider: 'hpcc',
      vendor: 'hpcc',
      vendorLabel: 'HPCC',
      gpu: 'RTX 6000 Ada (HPCC)',
      model: 'muse-glimmer-1.5',
      instanceSlots: 48,
      holderCount: 1,
    }],
  });
  assert.equal(rows.length, 1, 'Managed rental + customProvider loopback must deduplicate to 1 row');
  assert.equal(rows[0].kind, 'rental');
  assert.equal(rows[0].ready, true);
  assert.equal(rows[0].teOrch, true);
  assert.equal(rows[0].full, true);
  assert.match(rows[0].line, /^TE Orch/);
});

test('te-orch beforeTurn returns hosted local rollover with local GPU model ID', async () => {
  const orch = createLeadOrchestrator({
    teloginsStore: {
      getApiKey: () => 'test-key',
      getApiUrl: () => 'https://example.invalid/api/v1/teci',
      isTeciApiEnabled: () => false,
      pickCliAccount: () => ({ known: true, account: { id: 'acc-1' } }),
    },
    teOrchApiUrl: 'https://example.invalid/api/v1/te-orch',
    resolveModel: (p, m) => ({ id: m || 'muse-glimmer-1.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' }),
    installedVendors: () => ['antigravity'],
    localModels: (_cid, { pin } = {}) => [{
      model: 'muse-glimmer-1.5',
      label: 'Muse-Glimmer-1.5',
      baseUrl: pin || 'http://127.0.0.1:18299/v1',
      efforts: ['high'],
      maxContextTokens: 110000,
      freeSlots: 47,
      totalSlots: 48,
    }],
    gpuRoom: () => ({ totalLocalGpus: 1, freeSlots: 47, maxFreeSlots: 47 }),
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() {
        return {
          ok: true,
          provider: 'local',
          model: 'muse-glimmer-1.5',
          effort: 'high',
          freshSession: true,
          reasonCode: 'rotated_context_pressure',
        };
      },
    }),
  });
  const lead = {
    id: 'lead-hpcc',
    provider: 'custom',
    customProviderId: 'tools-enabled-managed',
    model: 'muse-glimmer-1.5',
    effort: 'high',
    computerId: 'local',
    te: {
      v: 1,
      kind: 'orch',
      effort: 'high',
      modelPolicy: 'local',
      gpu: { endpointUrl: 'http://127.0.0.1:18299/v1' },
      session: { turns: 1, lastInputTokens: 550000 },
    },
  };
  const dec = await orch.beforeTurn(lead, { text: 'continue', mode: 'ACT' });
  assert.equal(dec.action, 'rollover');
  assert.equal(dec.source, 'hosted');
  assert.equal(dec.route.provider, 'local');
  assert.equal(dec.route.model, 'muse-glimmer-1.5');
});

test('server patches preserve local GPU model on rollover/retune, exclude claimed TE Orch GPUs when unpinned, and pass endpointUrl to runningGpus', () => {
  const srv = fs.readFileSync(path.resolve('server/teharness-server.mjs'), 'utf8');
  const mi = fs.readFileSync(path.resolve('server/lib/managed-instances.mjs'), 'utf8');
  const ir = fs.readFileSync(path.resolve('server/lib/instance-routes.mjs'), 'utf8');
  assert.match(srv, /const localRoute = \(decision\.route\?\.provider === 'local' \|\| lead\.te\?\.modelPolicy === 'local'\)/);
  assert.match(srv, /GPUs claimed exclusively by a TE Orch lead in Instance Manager are off-limits to unpinned leads/);
  assert.match(mi, /includeEndpointUrl = false/);
  assert.match(ir, /listManagedInstances\(getState\(\)\.leads, \{ includeEndpointUrl: true \}\)/);
});
