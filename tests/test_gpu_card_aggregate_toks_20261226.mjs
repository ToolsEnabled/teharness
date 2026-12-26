import test from 'node:test';
import assert from 'node:assert/strict';

import { createModelServers, describeModelServer } from '../server/lib/model-server.mjs';
import { formatAggregateTokPerSec, formatGpuJobStatus } from '../server/lib/model-instances.mjs';
import { applyReadingToManaged, buildHpccSlots } from '../server/lib/managed-instances.mjs';

test('1. model-server computes live aggregateTokPerSec from tokens_generated_total deltas and respects explicit aggregate_tok_s', async () => {
  // Explicit server-reported rate (e.g. owner_local_gpu_proxy /health)
  const direct = describeModelServer({
    '/health': { status: 200, body: { ok: true, canonical_model: 'muse-glimmer-1.5-30b', scheduler: { max_interactive_slots: 16, active_count: 4 }, tokens_generated_total: 12000, aggregate_tok_s: 248.4 } },
    '/v1/models': { status: 200, body: { data: [{ id: 'muse-glimmer-1.5-30b', owned_by: 'tesolo' }] } },
  });
  assert.equal(direct.aggregateTokPerSec, 248.4);
  assert.equal(direct.tokensGeneratedTotal, 12000);

  // Delta-computed rate (e.g. direct tesolo-glimmer-server on HPCC :18299)
  let clock = 10_000;
  let total = 500_000;
  let active = 3;
  const fetchImpl = async (url) => {
    const body = url.endsWith('/health')
      ? { status: 'ok', model: 'muse-glimmer-1.5', slots: 48, active_seats: active, tokens_generated_total: total }
      : { data: [{ id: 'muse-glimmer-1.5', owned_by: 'tesolo' }] };
    return { status: 200, body: [Buffer.from(JSON.stringify(body))] };
  };
  const servers = createModelServers({ fetchImpl, now: () => clock });
  const r1 = await servers.read('http://127.0.0.1:18299/v1', { maxAgeMs: 0 });
  assert.equal(r1.tokensGeneratedTotal, 500_000);
  assert.equal(r1.aggregateTokPerSec, undefined, 'first sample establishes baseline');

  clock += 4_000;
  total += 600; // 150 tok/s
  const r2 = await servers.read('http://127.0.0.1:18299/v1', { maxAgeMs: 0 });
  assert.equal(r2.aggregateTokPerSec, 150);

  clock += 4_000;
  active = 0; // idle -> decays to 0
  const r3 = await servers.read('http://127.0.0.1:18299/v1', { maxAgeMs: 0 });
  assert.equal(r3.aggregateTokPerSec, 0);
});

test('2. formatGpuJobStatus & managed/HPCC slots surface aggregate tok/s next to status when active and stay clean when idle', () => {
  assert.equal(formatAggregateTokPerSec(null), '');
  assert.equal(formatAggregateTokPerSec(0.2), '');
  assert.equal(formatAggregateTokPerSec(68.44), '68.4 tok/s');
  assert.equal(formatAggregateTokPerSec(248.6), '249 tok/s');

  const desk = formatGpuJobStatus({ busySlots: 12, nSlots: 16, active: true, healthy: true, aggregateTokPerSec: 248.6 });
  assert.equal(desk.jobStatus, '249 tok/s · 12/16 reqs active');
  assert.equal(desk.jobState, 'active');

  const idle = formatGpuJobStatus({ busySlots: 0, nSlots: 16, active: true, healthy: true, aggregateTokPerSec: 0 });
  assert.equal(idle.jobStatus, 'Idle');
  assert.equal(idle.jobState, 'idle');

  const managed = applyReadingToManaged(
    {
      id: 'tegpu-000000000000000033631323',
      vendor: 'hpcc',
      ready: true,
      status: 'running',
      nSlots: 48,
      teOrch: true,
      boundLeads: [{ id: 'lead-b601f3', name: 'HPCC-Ada6000-Cerny-TEOrch', status: 'working', teOrchPool: { activeCount: 3, busyCount: 1 } }],
    },
    { answers: true, busy: 2, slots: 48, waiting: 0, cached: 0, aggregateTokPerSec: 118.2, tokensGeneratedTotal: 560000 },
  );
  assert.equal(managed.aggregateTokPerSec, 118.2);
  assert.equal(managed.jobStatus, '118 tok/s · HPCC-Ada6000-Cerny-TEOrch · 3 leads · 2/48 active');

  const hpccSlots = buildHpccSlots([managed], [], { slurmJobs: [] });
  assert.equal(hpccSlots[0].aggregateTokPerSec, 118.2);
  assert.match(hpccSlots[0].jobStatus, /^118 tok\/s · HPCC-Ada6000-Cerny-TEOrch/);
  assert.equal(hpccSlots[1].aggregateTokPerSec, null);
  assert.equal(hpccSlots[1].jobStatus, '');
});
