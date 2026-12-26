// Preset memory verdicts come from the GPU manager's own launch check (2026-12-19).
// TEHarness had labelled 22 Colab presets SAFE that the manager's launch refuses.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  INSTANCE_MANAGER_PRESETS, normalizeInstanceState, estimateInstanceResources, getInstanceManagerPresets,
  launchCheckKey, setLaunchChecks, preflightItem, withLaunchCheck,
} from '../server/lib/model-instances.mjs';

const byId = (id) => INSTANCE_MANAGER_PRESETS.find((p) => p.id === id);
const check = (verdict, est, cap, extra = {}) => ({
  verdict, est_vram_gib: est, cap_gib: cap, headroom_gib: +(cap - est).toFixed(2), min_headroom_gib: 0.5,
  note: `~${est} of ${cap} GiB`, ...extra,
});

test('preflight item carries the settings launch sends', () => {
  const cfg = normalizeInstanceState(byId('l4-swarm-2bit').config);
  const item = preflightItem(cfg);
  assert.equal(item.id, launchCheckKey(cfg));
  for (const k of ['target', 'quant', 'ctx', 'slots', 'kvType', 'instanceSlots']) assert.ok(item[k] !== undefined, k);
});

test('a setup that only fails as GGUF is shown as fitting with TEQwenQuant, not blocked', () => {
  const p = byId('l4-swarm-2bit');
  const cfg = normalizeInstanceState(p.config);
  setLaunchChecks({ [launchCheckKey(cfg)]: check('refuse', 29.11, 22.5, { teq: { verdict: 'ok', est_vram_gib: 19.54, cap_gib: 22.5 } }) });
  const est = estimateInstanceResources(p.config);
  assert.equal(est.hardOom, false);
  assert.equal(est.riskLevel, 'possible_crash');
  assert.match(est.headline, /FITS AS TEQWENQUANT/);
  assert.match(est.possibleWarnings[0], /TEQwenQuant/);
  const listed = getInstanceManagerPresets(p.target, p.modelFamily, p.instanceSlots).find((x) => x.id === p.id);
  assert.equal(listed.launchCheck.teq.verdict, 'ok');
});

test('a setup no engine can fit is flagged, with the usual force override', () => {
  const p = byId('l4-q4-i4-team');
  const cfg = normalizeInstanceState(p.config);
  setLaunchChecks({ [launchCheckKey(cfg)]: check('refuse', 30.13, 22.5, { teq: { verdict: 'refuse', est_vram_gib: 23.0, cap_gib: 22.5 } }) });
  const est = estimateInstanceResources(p.config);
  assert.equal(est.hardOom, true);
  assert.equal(est.riskLevel, 'very_likely_crash');
  assert.match(est.criticalWarnings[0], /DOES NOT FIT THIS GPU/);
});

test('a tight setup warns but is not blocked', () => {
  const p = byId('a100-40-q4-i3-q5');
  const cfg = normalizeInstanceState(p.config);
  setLaunchChecks({ [launchCheckKey(cfg)]: check('tight', 39.98, 40.0, { min_headroom_gib: 0.8 }) });
  const est = estimateInstanceResources(p.config);
  assert.equal(est.hardOom, false);
  assert.equal(est.riskLevel, 'possible_crash');
  assert.match(est.headline, /TIGHT/);
  assert.equal(withLaunchCheck(p).launchCheck.verdict, 'tight');
});

test('a setup the manager says fits is not blocked by the older local estimate', () => {
  const p = byId('t4-fn-iq2xs-solo');
  const cfg = normalizeInstanceState(p.config);
  setLaunchChecks({ [launchCheckKey(cfg)]: check('ok', 13.46, 15.0) });
  const est = estimateInstanceResources(p.config);
  assert.equal(est.hardOom, false);
  assert.equal(est.maxVramGib, 13.46);
  assert.ok(!est.criticalWarnings.some((w) => /VRAM/.test(w)));
});

test('malformed verdicts are ignored', () => {
  assert.equal(setLaunchChecks({ x: { verdict: 'maybe', est_vram_gib: 1, cap_gib: 2 } }), 0);
  assert.equal(setLaunchChecks({ y: { verdict: 'ok', est_vram_gib: 'a', cap_gib: 2 } }), 0);
  assert.equal(setLaunchChecks(null), 0);
});
