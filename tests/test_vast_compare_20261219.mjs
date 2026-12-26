// Vast Secure Cloud offers listed beside Nebius and rented by their exact offer number.
// A stand-in Instance Manager answers; no provider, GPU or network call is made.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { listNebiusOffers, quoteNebiusRental, rentalRequestError } from '../server/lib/managed-instances.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teh-vast-'));
const calls = path.join(tmp, 'calls.jsonl');
const runner = path.join(tmp, 'te-instance-manager');
fs.writeFileSync(runner, `#!${process.execPath}
const fs = require('node:fs');
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(a) + '\\n');
const row = (x) => ({ vram: 24, available: 2, tier: 'on_demand', compute_usd_hr: 0.5, disk_usd_hr: 0.05, total_usd_hr: 0.55, ...x });
if (a[0] === 'nebius' && a.includes('--live')) {
  process.stdout.write(JSON.stringify({ source: 'live', fetched_at: new Date().toISOString(), refresh_seconds: 30, gpus: [
    row({ name: 'H100', provider: 'nebius', platform: 'gpu-h100-sxm', preset: '1gpu-16vcpu-200gb', vram: 80, region: 'eu-north1', total_usd_hr: 2.95 }),
    row({ name: 'RTX 5090', provider: 'vast', platform: 'vast', preset: '1gpu-8vcpu-30gb', vram: 32, region: 'Vast \\u00b7 KR', offer: 4242, hosting_type: 1, secure_cloud: true }),
    row({ name: 'RTX 6000', provider: 'vast', platform: 'vast', preset: '1gpu-8vcpu-30gb', vram: 48, region: 'Vast \\u00b7 US', hosting_type: 1, secure_cloud: true }),
    row({ name: 'RTX 5090 Home', provider: 'vast', platform: 'vast', preset: '1gpu-8vcpu-30gb', vram: 32, region: 'Vast \\u00b7 US', offer: 9999, hosting_type: 0, secure_cloud: false }),
    row({ name: 'RTX 4090', provider: 'vast', platform: 'vast', preset: '1gpu-8vcpu-30gb', region: 'Vast \\u00b7 KR', tier: 'preemptible', offer: 1 }),
    row({ name: 'RTX 3090', provider: 'vast', platform: 'gpu-l40s', preset: '1gpu-8vcpu-30gb', region: 'Vast \\u00b7 US', offer: 2 }),
    row({ name: 'A5000', provider: 'vast', platform: 'vast', preset: '1gpu-6vcpu-20gb', region: 'eu-north1', offer: 3 }),
  ] }));
  process.exit(0);
}
if (a[0] === 'nebius' && a.includes('--quote')) {
  process.stdout.write(JSON.stringify({ ok: true, source: 'live', checked_at: 'now', gpu: 'RTX 5090', region: 'Vast \\u00b7 KR',
    tier: 'on_demand', model: 'qwen3.8:27b', minutes: 30, rate_usd_hr: 0.55, estimate_usd: 0.28, fit: 'ok',
    confirm_word: 'RENT', transfer_usd: 0.05 }));
  process.exit(0);
}
process.stderr.write('unexpected'); process.exit(2);
`, { mode: 0o755 });
process.env.TEHARNESS_MANAGED_RUNNER = runner;

test('Vast offers are listed beside Nebius; rentable only with their offer number', async () => {
  const snap = await listNebiusOffers();
  assert.deepEqual(snap.offers.map((o) => [o.label, o.provider, o.rentable, o.region, o.offer]), [
    ['H100', 'nebius', true, 'eu-north1', null],
    ['RTX 5090', 'vast', true, 'Vast \u00b7 KR', 4242],
    ['RTX 6000', 'vast', false, 'Vast \u00b7 US', null],
  ]);
});

test('A Vast rental names its exact offer, a Vast region and On-Demand', () => {
  const body = { platform: 'vast', provider: 'vast', offer: 4242, hostPreset: '1gpu-8vcpu-30gb', region: 'Vast \u00b7 KR',
    tier: 'on_demand', model: 'qwen3.8:27b', minutes: 30 };
  assert.equal(rentalRequestError(body, { quote: true }), null);
  assert.equal(rentalRequestError({ ...body, confirm: 'RENT', maxUsdHr: 0.55 }), null);
  for (const bad of [{ offer: undefined }, { offer: 0 }, { offer: 1.5 }, { region: 'eu-north1' }, { tier: 'preemptible' },
    { platform: 'gpu-h100-sxm' }]) {
    assert.ok(rentalRequestError({ ...body, ...bad }, { quote: true }), JSON.stringify(bad));
  }
});

test('The quote pins the offer and reports the Vast download charge', async () => {
  const body = { platform: 'vast', provider: 'vast', offer: 4242, hostPreset: '1gpu-8vcpu-30gb', region: 'Vast \u00b7 KR',
    tier: 'on_demand', model: 'qwen3.8:27b', minutes: 30 };
  const q = await quoteNebiusRental(body);
  assert.equal(q.provider, 'vast');
  assert.equal(q.transferUsd, 0.05);
  const argv = fs.readFileSync(calls, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((a) => a.includes('--quote'));
  assert.deepEqual(argv.slice(argv.indexOf('--gpu'), argv.indexOf('--gpu') + 2), ['--gpu', 'vast']);
  assert.deepEqual(argv.slice(argv.indexOf('--project'), argv.indexOf('--project') + 2), ['--project', 'vast:4242']);
  assert.equal(argv[argv.indexOf('--region') + 1], 'Vast \u00b7 KR');
});
