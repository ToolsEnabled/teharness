// Renting and sharing ToolsEnabled GPUs from TEHarness. A stand-in Instance
// Manager answers; no provider, GPU or network call is made.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  listManagedInstances, listManagedModels, listNebiusRentals, quoteNebiusRental, rentalRequestError,
  startNebiusRental, stopManagedRental,
} from '../server/lib/managed-instances.mjs';

const ID = 'tegpu-' + 'ab'.repeat(12);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teh-rent-'));
const calls = path.join(tmp, 'calls.jsonl');
const runner = path.join(tmp, 'te-instance-manager');
fs.writeFileSync(runner, `#!${process.execPath}
const fs = require('node:fs');
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(a) + '\\n');
const out = (x) => { process.stdout.write(JSON.stringify(x)); process.exit(0); };
if (a[0] === 'managed' && a[1] === 'list') out({ ok: true, instances: [{ id: ${JSON.stringify(ID)}, status: 'running',
  gpu_id: 'H100', model: 'm1', endpoint_url: 'http://127.0.0.1:43210/v1', expires: 9e9, rate: 2.5,
  remaining_seconds: 3700, solo_windows: 2, stoppable: true }] });
if (a[0] === 'managed' && a[1] === 'models') out({ ok: true, models: [{ tag: 'm1', label: 'Model one', fits: true },
  { tag: 'm2', label: 'Model two', fits: false, issue: 'too big' }, { tag: 'bad tag!', label: 'x' }] });
if (a[0] === 'managed' && a[1] === 'stop') out({ ok: true, id: a[2], stopping: true });
if (a[0] === 'nebius' && a.includes('--quote')) {
  if (a.includes('--confirm')) process.exit(3);
  out({ ok: true, source: 'live', checked_at: '2026-12-19T00:00:00Z', gpu: 'H100', region: 'eu-north1',
    tier: a.includes('preemptible') ? 'preemptible' : 'on_demand', model: 'm1', minutes: 30, rate_usd_hr: 2.75,
    estimate_usd: 1.375, fit: 'ok', confirm_word: 'RENT' });
}
process.stderr.write('unexpected'); process.exit(2);
`, { mode: 0o755 });
process.env.TEHARNESS_MANAGED_RUNNER = runner;
const body = { platform: 'gpu-h100-sxm', hostPreset: '1gpu-16vcpu-200gb', region: 'eu-north1', tier: 'on_demand', model: 'm1', minutes: 30 };
const lastCall = () => JSON.parse(fs.readFileSync(calls, 'utf8').trim().split('\n').pop());

test('holder counts include TESolo windows while boundCount stays TEHarness leads', async () => {
  const leads = [{ id: 'lead-aaaaaa', name: 'A', status: 'idle', modelInstance: { managedId: ID, instanceSlots: 4 } }];
  const [row] = await listManagedInstances(leads);
  assert.equal(row.boundCount, 1);
  assert.equal(row.boundLeads.length, 1);
  assert.equal(row.soloWindows, 2);
  assert.equal(row.holderCount, 3);
  assert.equal(row.stoppable, true);
  assert.equal(row.remainingSeconds, 3700);
  assert.equal(row.rateUsdHr, 2.5);
});

test('rent requests need a typed confirmation and a quoted rate', () => {
  assert.equal(rentalRequestError(body, { quote: true }), null);
  assert.match(rentalRequestError(body), /Type RENT/);
  assert.match(rentalRequestError({ ...body, confirm: 'yes', maxUsdHr: 2 }), /Type RENT/);
  assert.match(rentalRequestError({ ...body, confirm: 'RENT' }), /quote/);
  assert.match(rentalRequestError({ ...body, confirm: 'RENT', maxUsdHr: Number.NaN }), /quote/);
  assert.equal(rentalRequestError({ ...body, confirm: 'RENT', maxUsdHr: 2.75 }), null);
  for (const bad of [{ platform: 'gpu;rm' }, { hostPreset: '' }, { hostPreset: '--confirm' }, { region: '../x' }, { tier: 'cheap' }, { model: 'a b' }, { minutes: 2 },
    { minutes: 30.5 }, { minutes: 20000 }]) {
    assert.ok(rentalRequestError({ ...body, ...bad }, { quote: true }), JSON.stringify(bad));
  }
});

test('quote asks Instance Manager for the exact live rate and never sends a confirmation', async () => {
  const q = await quoteNebiusRental(body);
  assert.equal(q.rateUsdHr, 2.75);
  assert.equal(q.estimateUsd, 1.375);
  assert.equal(q.confirmWord, 'RENT');
  const args = lastCall();
  assert.deepEqual(args.slice(0, 2), ['nebius', '--headless']);
  assert.ok(args.includes('--quote') && !args.includes('--confirm') && !args.includes('--max-usd-hr'));
  assert.equal(args[args.indexOf('--tier') + 1], 'on-demand');
  assert.equal(args[args.indexOf('--host-preset') + 1], '1gpu-16vcpu-200gb');
});

test('rent starts one headless rental with the confirmed word and rate', async () => {
  const stateDir = fs.mkdtempSync(path.join(tmp, 'state-'));
  let launched;
  const res = await startNebiusRental({ ...body, confirm: 'RENT', maxUsdHr: 2.75 },
    { stateDir, launcher: async (x) => { launched = x; } });
  assert.match(res.unit, /^tegpu-rent-[0-9a-f]{16}$/);
  assert.equal(launched.unit, res.unit);
  assert.deepEqual(launched.args.slice(-4), ['--confirm', 'RENT', '--max-usd-hr', '2.75']);
  assert.ok(launched.args.includes('--headless') && !launched.args.includes('--quote'));
  const dir = path.join(stateDir, 'managed-rentals');
  assert.equal((fs.statSync(dir).mode & 0o777), 0o700);
  const rec = JSON.parse(fs.readFileSync(path.join(dir, res.unit + '.json'), 'utf8'));
  assert.equal(rec.maxUsdHr, 2.75);
  fs.writeFileSync(path.join(dir, res.unit + '.log'), 'Checking\n\u001b[1mConfirmed in TEHarness · USD 2.7500/h\u001b[0m\n');
  const [pending] = await listNebiusRentals({ stateDir });
  assert.equal(pending.unit, res.unit);
  assert.deepEqual(pending.log, ['Checking', 'Confirmed in TEHarness · USD 2.7500/h']);
  await assert.rejects(startNebiusRental({ ...body, confirm: 'RENT' }, { stateDir, launcher: async () => {} }), /quote/);
});

test('stop releases through Instance Manager and refuses unknown services', async () => {
  const stateDir = fs.mkdtempSync(path.join(tmp, 'state-'));
  await assert.rejects(stopManagedRental({ id: ID }, { stateDir }), { code: 'CONFIRM_DELETE' });
  assert.deepEqual(await stopManagedRental({ id: ID, deleteFiles: true }, { stateDir }), { ok: true, id: ID, stopping: true });
  assert.deepEqual(lastCall(), ['managed', 'stop', ID, '--delete-files', '--json']);
  await assert.rejects(stopManagedRental({ id: 'tegpu-nope' }, { stateDir }), /valid/);
  await assert.rejects(stopManagedRental({ unit: 'tegpu-rent-' + '0'.repeat(16) }, { stateDir }), /TEHarness started/);
  await assert.rejects(stopManagedRental({ unit: 'sshd' }, { stateDir }), /TEHarness started/);
});

test('model list keeps only valid tags and their fit', async () => {
  const models = await listManagedModels(24);
  assert.deepEqual(models.map((m) => [m.tag, m.fits]), [['m1', true], ['m2', false]]);
  assert.deepEqual(lastCall(), ['managed', 'models', '--vram', '24', '--json']);
});
