// TE Orch Local must be able to use ready HPCC/Vast/Nebius rentals before
// any lead attaches to them (previously only GPUs already occupied by a
// lead appeared in the local pool).
// Run: node --test tests/test_teorch_managed_gpu_pool_20270101.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { managedRentalGpuCandidates } from '../server/lib/managed-instances.mjs';

const HPCC_ID = 'tegpu-' + 'a'.repeat(24);
const VAST_ID = 'tegpu-' + 'b'.repeat(24);

test('ready HPCC rental is a TE Orch local-GPU candidate', () => {
  const out = managedRentalGpuCandidates([
    { id: HPCC_ID, ready: true, endpointUrl: 'http://127.0.0.1:57301/v1', model: 'qwen4-35b-a3b', vendorLabel: 'HPCC', instanceSlots: 2 },
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].baseUrl, 'http://127.0.0.1:57301/v1');
  assert.equal(out[0].model, 'qwen4-35b-a3b');
  assert.equal(out[0].fallbackSlots, 2);
  assert.equal(out[0].customProvider.id, 'tools-enabled-managed');
  assert.equal(out[0].customProvider.preset, 'local');
});

test('not-ready, endpoint-less, and malformed rentals are excluded', () => {
  const out = managedRentalGpuCandidates([
    { id: HPCC_ID, ready: false, endpointUrl: 'http://127.0.0.1:57301/v1', model: 'm' },
    { id: VAST_ID, ready: true, endpointUrl: '', model: 'm' },
    { id: 'not-a-managed-id', ready: true, endpointUrl: 'http://127.0.0.1:57302/v1', model: 'm' },
    null,
  ]);
  assert.deepEqual(out, []);
});

test('multiple ready rentals (HPCC + Vast) all appear', () => {
  const out = managedRentalGpuCandidates([
    { id: HPCC_ID, ready: true, endpointUrl: 'http://127.0.0.1:57301/v1', model: 'hpcc-model', vendorLabel: 'HPCC' },
    { id: VAST_ID, ready: true, endpointUrl: 'http://127.0.0.1:57302/v1', model: 'vast-model', vendorLabel: 'Vast' },
  ]);
  assert.equal(out.length, 2);
  assert.deepEqual(out.map((c) => c.model).sort(), ['hpcc-model', 'vast-model']);
});
