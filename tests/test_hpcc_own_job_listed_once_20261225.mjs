import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildHpccSlots, parseHpccExternalGpuJobs } from '../server/lib/managed-instances.mjs';

const job = (job_id, name, extra = {}) => ({ job_id, name, state: 'RUNNING', elapsed: '7:00', gres: 'gres/gpu:ada6000:1', partition: 'gpu', ...extra });
const REGISTERED = 'tegpu-000000000000000033631323';
const LAUNCHED = 'tegpu-528bfccf0b8fcd7863e7cb85';
const JOBS = [job('33631323', 'fmp-teharness-fv6'), job('33652122', 'tegpu-hpcc-528bfccf')];
const rental = (id, extra = {}) => ({ id, vendor: 'hpcc', status: 'running', ready: true, nSlots: 48, instanceSlots: 1, ...extra });

function withConfig(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hpcc-once-'));
  const file = path.join(dir, 'hpcc.json');
  writeFileSync(file, JSON.stringify({ max_gpus: 2, default_model: 'm', models: { m: { model_id: 'm', slots: 48 } } }), { mode: 0o600 });
  try { return fn({ ...process.env, TEGPU_HPCC_CONFIG: file }); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('a job started by Instance Manager is not also an outside job', () => {
  assert.deepEqual(parseHpccExternalGpuJobs({ user_jobs: JOBS }, new Set([REGISTERED, LAUNCHED])), []);
});

test('two running servers give two rows, none of them a second copy', () => withConfig((env) => {
  const slots = buildHpccSlots([rental(REGISTERED), rental(LAUNCHED)], [], { env, slurmJobs: JOBS });
  assert.equal(slots.length, 2);
  assert.equal(slots.filter((s) => s.external).length, 0);
  assert.deepEqual(slots.map((s) => s.managedId), [REGISTERED, LAUNCHED]);
}));

test('a server that is still starting is listed once as well', () => withConfig((env) => {
  const slots = buildHpccSlots([rental(REGISTERED)], [rental(LAUNCHED, { status: 'starting', ready: false })], { env, slurmJobs: JOBS });
  assert.equal(slots.length, 2);
  assert.equal(slots.some((s) => s.external), false);
}));

test('a real outside job, and an Instance Manager job of another server, still show', () => {
  const other = [...JOBS, job('33700001', 'someone-elses-run'), job('33700002', 'tegpu-hpcc-0badcafe')];
  assert.deepEqual(parseHpccExternalGpuJobs({ user_jobs: other }, new Set([REGISTERED, LAUNCHED])).map((j) => j.job_id), ['33700001', '33700002']);
});
