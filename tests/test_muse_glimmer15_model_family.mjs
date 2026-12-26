import assert from 'node:assert/strict';
import {
  MUSE_GLIMMER15_MODEL_FAMILY,
  MODEL_FAMILIES,
  normalizeModelFamily,
  quantsForFamily,
  quantByIdForFamily,
  kvKibForFamily,
  validInstanceSlotsFor,
  ctxOptionsForFamily,
} from '../server/lib/model-instance-presets.mjs';
import {
  normalizeRunnerSlots,
  normalizeInstanceState,
  normalizeLeadModelInstance,
  resolveModelIdForFamily,
} from '../server/lib/model-instances.mjs';

for (const alias of ['muse-glimmer-1.5', 'muse-glimmer-1.5-30b', 'glimmer-1.5', 'tesolo-glimmer', 'teglimmer-quantv1-30b']) {
  assert.equal(normalizeModelFamily(alias), MUSE_GLIMMER15_MODEL_FAMILY, `alias ${alias} must not clamp to qwen4-35b`);
}
assert.equal(MODEL_FAMILIES[MUSE_GLIMMER15_MODEL_FAMILY].modelId, 'muse-glimmer-1.5-30b');
assert.equal(resolveModelIdForFamily(MUSE_GLIMMER15_MODEL_FAMILY), 'muse-glimmer-1.5-30b');
assert.ok(quantsForFamily(MUSE_GLIMMER15_MODEL_FAMILY).some((q) => q.id === 'TEGLIMMER-FISHER-2.91B'));
assert.ok(quantByIdForFamily(MUSE_GLIMMER15_MODEL_FAMILY)['TEGLIMMER-FISHER-2.91B']);
assert.ok(kvKibForFamily(MUSE_GLIMMER15_MODEL_FAMILY).h_q4_0 > 0);
assert.deepEqual(validInstanceSlotsFor('desktop', MUSE_GLIMMER15_MODEL_FAMILY), [1, 2, 4, 8]);
assert.ok(ctxOptionsForFamily(MUSE_GLIMMER15_MODEL_FAMILY).length > 0);

const pool = normalizeRunnerSlots({
  desktop: {
    active: true,
    healthy: true,
    inference_engine: 'tesolo-glimmer',
    model_family: 'muse-glimmer-1.5',
    model: 'muse-glimmer-1.5-30b',
    model_label: 'Muse-Glimmer-1.5-30B',
    quant: 'TEGLIMMER-FISHER-2.91B',
    ctx: 1048576,
    per_instance_ctx: 131072,
    slots: 8,
    instance_slots: 8,
    preset_id: 'desktop-glimmer15-1m-8slot',
  },
});
assert.equal(pool.desktop.inferenceEngine, 'tesolo-glimmer');
assert.equal(pool.desktop.modelFamily, 'muse-glimmer-1.5');
assert.equal(pool.desktop.model, 'muse-glimmer-1.5-30b');
assert.equal(pool.desktop.modelLabel, 'Muse-Glimmer-1.5-30B');
assert.equal(pool.desktop.quant, 'TEGLIMMER-FISHER-2.91B');
assert.equal(pool.desktop.perInstanceCtx, 131072);
assert.equal(pool.desktop.nSlots, 8);
assert.equal(pool.desktop.instanceSlots, 8);

const leadInst = normalizeLeadModelInstance({
  target: 'desktop',
  modelFamily: 'muse-glimmer-1.5',
  model: 'muse-glimmer-1.5-30b',
  quant: 'TEGLIMMER-FISHER-2.91B',
  instanceSlots: 8,
  perInstanceCtx: 131072,
  ctx: 1048576,
  presetId: 'desktop-glimmer15-1m-8slot',
});
assert.equal(leadInst.modelFamily, 'muse-glimmer-1.5');
assert.equal(leadInst.quant, 'TEGLIMMER-FISHER-2.91B');

const topInst = normalizeInstanceState({
  target: 'desktop',
  modelFamily: 'muse-glimmer-1.5',
  model: 'muse-glimmer-1.5-30b',
  quant: 'TEGLIMMER-FISHER-2.91B',
  instanceSlots: 8,
  perInstanceCtx: 131072,
  ctx: 1048576,
});
assert.equal(topInst.modelFamily, 'muse-glimmer-1.5');
console.log('TEST_MUSE_GLIMMER15_MODEL_FAMILY_PASS');
