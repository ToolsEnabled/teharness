// Colab reports CU/h only for an assigned GPU. The hub keeps the last measured rate per GPU and
// every view shows it, marked "~" and dated, while nothing is assigned.
import assert from 'node:assert/strict';
import test from 'node:test';
import { instanceRateLabel, instanceRateLive, recordMeasuredRates } from '../server/lib/model-instances.mjs';

const now = Date.parse('2026-12-19T18:00:00Z');
const fresh = (targets, extra = {}) => ({ source: 'live_colab', fetchedAt: new Date(now - 1000).toISOString(), targets, ...extra });

test('a live assigned GPU is recorded and shown live', () => {
  const p = fresh({ l4: { liveNow: true, cuPerHour: 1.71 }, t4: { liveNow: false, cuPerHour: null } });
  const { store, changed } = recordMeasuredRates(p, {}, now);
  assert.ok(changed);
  assert.deepEqual(Object.keys(store), ['l4']);
  assert.equal(instanceRateLabel(p, 'l4', now), '1.71 CU/h');
  assert.equal(instanceRateLive(p, 'l4', now), true);
  assert.equal(recordMeasuredRates(p, store, now).changed, false);
});

test('between assignments the measured rate is shown, dated, and is not treated as live', () => {
  const measured = { l4: { cuPerHour: 1.71, measuredAt: '2026-12-18T20:00:00.000Z' } };
  for (const p of [fresh({ l4: { liveNow: false, cuPerHour: null } }, { measured }), { source: 'unavailable', measured }]) {
    for (const [label, live] of [[instanceRateLabel, instanceRateLive]]) {
      assert.equal(label(p, 'l4', now), '~1.71 CU/h · measured 12-18');
      assert.equal(live(p, 'l4', now), false);
      assert.equal(label(p, 'h100', now), 'No quote');
    }
  }
});

test('stale or invalid pricing records nothing', () => {
  const old = { source: 'live_colab', fetchedAt: new Date(now - 3_600_000).toISOString(), targets: { l4: { liveNow: true, cuPerHour: 1.7 } } };
  assert.equal(recordMeasuredRates(old, {}, now).changed, false);
  assert.equal(recordMeasuredRates(fresh({ l4: { liveNow: true, cuPerHour: -1 } }), {}, now).changed, false);
});
