// Runaway guard (2026-12-23): a paid rental must never run without a
// positive idle auto-stop. An agent once burned every Vast credit while
// leaving a card unused because idleTimeout 0 / omitted meant "never stop".
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  RENTAL_DEFAULT_IDLE_TIMEOUT_MIN,
  effectiveRentalIdleTimeout,
  rentalArgs,
  rentalRequestError,
} from '../server/lib/managed-instances.mjs';
import { instanceSettingsError, normalizeInstanceState } from '../server/lib/model-instances.mjs';

const base = { platform: 'gpu-h100-sxm', hostPreset: '1gpu-16vcpu-200gb', region: 'eu-north1', tier: 'on_demand', model: 'm1', minutes: 30 };

test('rental: omitted idleTimeout defaults to 15 and is always passed to the runner', () => {
  assert.equal(RENTAL_DEFAULT_IDLE_TIMEOUT_MIN, 15);
  assert.equal(effectiveRentalIdleTimeout(base), 15);
  assert.equal(rentalRequestError(base, { quote: true }), null);
  const args = rentalArgs(base);
  assert.deepEqual(args.slice(args.indexOf('--idle-timeout'), args.indexOf('--idle-timeout') + 2), ['--idle-timeout', '15']);
});

test('rental: explicit idleTimeout 0 is rejected, positive values pass', () => {
  assert.match(rentalRequestError({ ...base, settings: { idleTimeout: 0 } }, { quote: true }), /Idle auto-stop is required/);
  assert.match(rentalRequestError({ ...base, idleTimeout: 0 }, { quote: true }), /Idle auto-stop is required/);
  assert.equal(rentalRequestError({ ...base, settings: { idleTimeout: 10 } }, { quote: true }), null);
  assert.equal(effectiveRentalIdleTimeout({ ...base, settings: { idleTimeout: 10 } }), 10);
});

test('rental: idleTimeout longer than the hard stop is rejected', () => {
  assert.match(rentalRequestError({ ...base, settings: { idleTimeout: 31 } }, { quote: true }), /must not exceed/);
  assert.equal(rentalRequestError({ ...base, settings: { idleTimeout: 30 } }, { quote: true }), null);
});

test('rental: Vast Secure Cloud rental also gets the idle guard', () => {
  const vast = { platform: 'vast', offer: 12345, region: 'Vast · KR', tier: 'on_demand', hostPreset: '1gpu-16vcpu-200gb', model: 'm1', minutes: 30 };
  assert.equal(effectiveRentalIdleTimeout(vast), 15);
  assert.match(rentalRequestError({ ...vast, settings: { idleTimeout: 0 } }, { quote: true }), /Idle auto-stop is required/);
  const args = rentalArgs(vast);
  assert.ok(args.includes('--idle-timeout'));
});

test('instance state: cloud targets never normalize to idleTimeout 0', () => {
  assert.equal(normalizeInstanceState({ target: 'g4', idleTimeout: 0 }).idleTimeout, 15);
  assert.equal(normalizeInstanceState({ target: 'g4' }).idleTimeout, 15);
  assert.equal(normalizeInstanceState({ target: 'g4', idleTimeout: 45 }).idleTimeout, 45);
  assert.equal(normalizeInstanceState({ target: 'desktop', idleTimeout: 0 }).idleTimeout, 0, 'local desktop may keep 0');
  assert.match(instanceSettingsError({ target: 'g4', idleTimeout: 0 }), /positive number of minutes/);
  assert.equal(instanceSettingsError({ target: 'desktop', idleTimeout: 0 }), null);
  assert.equal(instanceSettingsError({ target: 'g4', idleTimeout: 15 }), null);
});
