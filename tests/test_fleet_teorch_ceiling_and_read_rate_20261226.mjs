import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createModelServers, describeModelServer } from '../server/lib/model-server.mjs';
import { formatPromptTokPerSec, formatGpuJobStatus } from '../server/lib/model-instances.mjs';

const require = createRequire(import.meta.url);
const width = require('../server/vendor/fleet/runtime/src/lib/fleet-tree-width.js');
const ledger = require('../server/vendor/fleet/runtime/src/lib/fleet-computer-ledger.js');

const GiB = 1024 ** 3;
const roomyHost = Object.freeze({
  memoryAvailableBytes: 76 * GiB,
  cpus: 32,
  busyProcessors: 6,
  load1: 6,
  diskFreeBytes: 800 * GiB,
});

test('capacityCeilingFrom defaults to 128 and honors TOOLSENABLED_WIDTH_CEILING up to 1024', () => {
  assert.equal(width.capacityCeilingFrom({}), 128);
  assert.equal(width.capacityCeilingFrom({ TOOLSENABLED_WIDTH_CEILING: '' }), 128);
  assert.equal(width.capacityCeilingFrom({ TOOLSENABLED_WIDTH_CEILING: '0' }), 128);
  assert.equal(width.capacityCeilingFrom({ TOOLSENABLED_WIDTH_CEILING: '512' }), 512);
  assert.equal(width.capacityCeilingFrom({ TOOLSENABLED_WIDTH_CEILING: '9999' }), 1024);
});

test('TOOLSENABLED_WIDTH_CEILING=512 unblocks multi-GPU TEOrch admission while host RAM/CPU still caps safely', () => {
  const def = width.measuredComputerCapacity({
    env: {},
    running: 128,
    readHeadroom: () => roomyHost,
    maxShip: true,
  });
  assert.equal(def.capacity, 128);
  assert.ok(def.limitedBy.includes('ceiling'));

  const lifted = width.measuredComputerCapacity({
    env: { TOOLSENABLED_WIDTH_CEILING: '512' },
    running: 128,
    readHeadroom: () => roomyHost,
    maxShip: true,
  });
  assert.equal(lifted.ceiling, 512);
  assert.ok(lifted.capacity > 128, `expected > 128 with roomy host, got ${lifted.capacity}`);
  assert.ok(lifted.capacity < 512, `expected real host CPU/RAM to cap below 512, got ${lifted.capacity}`);
  assert.ok(!lifted.limitedBy.includes('ceiling'));

  const fakeLedger = { snapshot: () => ({ running: 128, recent: 0, own: 128, hubs: 1 }) };
  const blocked = ledger.admitAgent({
    ledger: fakeLedger,
    env: {},
    fleetLevel: 'max',
    maxShip: true,
    measure: (opts) => width.measuredComputerCapacity({ ...opts, readHeadroom: () => roomyHost }),
  });
  assert.equal(blocked.admit, false);
  assert.equal(blocked.limit, 128);

  const admitted = ledger.admitAgent({
    ledger: fakeLedger,
    env: { TOOLSENABLED_WIDTH_CEILING: '512' },
    fleetLevel: 'max',
    maxShip: true,
    measure: (opts) => width.measuredComputerCapacity({ ...opts, readHeadroom: () => roomyHost }),
  });
  assert.equal(admitted.admit, true);
  assert.ok(admitted.limit > 128);
});

test('model-server computes promptTokPerSec (read/s) delta and formatGpuJobStatus displays read/s alongside tok/s', async () => {
  assert.equal(formatPromptTokPerSec(40), '');
  assert.equal(formatPromptTokPerSec(750), '750 read/s');
  assert.equal(formatPromptTokPerSec(1420), '1.4k read/s');

  const direct = describeModelServer({
    '/health': { status: 200, body: { status: 'ok', slots: 48, active_seats: 4, tokens_generated_total: 1000, prompt_tokens_total: 10000, aggregate_tok_s: 93.6, prompt_tok_s: 1420 } },
    '/v1/models': { status: 200, body: { data: [{ id: 'muse-glimmer-1.5', owned_by: 'tesolo' }] } },
  });
  assert.equal(direct.aggregateTokPerSec, 93.6);
  assert.equal(direct.promptTokPerSec, 1420);

  const jsBoth = formatGpuJobStatus({
    busySlots: 4,
    nSlots: 48,
    healthy: true,
    active: true,
    aggregateTokPerSec: 93.6,
    promptTokPerSec: 1420,
  });
  assert.equal(jsBoth.jobStatus, '93.6 tok/s · 1.4k read/s · 4/48 reqs active');

  const jsPrefillOnly = formatGpuJobStatus({
    busySlots: 12,
    nSlots: 304,
    healthy: true,
    active: true,
    aggregateTokPerSec: 0,
    promptTokPerSec: 4300,
  });
  assert.equal(jsPrefillOnly.jobStatus, '4.3k read/s · 12/304 reqs active');

  let clock = 10_000;
  let genTot = 1000;
  let prTot = 10_000;
  const fetchImpl = async (url) => {
    const body = url.endsWith('/health')
      ? { status: 'ok', model: 'muse-glimmer-1.5', slots: 48, active_seats: 4, tokens_generated_total: genTot, prompt_tokens_total: prTot }
      : { data: [{ id: 'muse-glimmer-1.5', owned_by: 'tesolo' }] };
    return { status: 200, body: [Buffer.from(JSON.stringify(body))] };
  };
  const servers = createModelServers({ now: () => clock, fetchImpl });
  await servers.read('http://127.0.0.1:19299', { maxAgeMs: 0 });
  clock += 2000;
  genTot = 1200;
  prTot = 12_800;
  const r2 = await servers.read('http://127.0.0.1:19299', { maxAgeMs: 0 });
  assert.equal(r2.aggregateTokPerSec, 100);
  assert.equal(r2.promptTokPerSec, 1400);
});
