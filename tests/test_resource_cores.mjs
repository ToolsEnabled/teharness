// Resource admission compares the machine-wide load average with the machine's CPUs, not the hub's own CPU quota.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { createResourceGuard, hostCpuCount, readLocalResources, resourceReading } from '../server/lib/resource-admission.mjs';

const GiB = 1024 ** 3;
const MEMINFO = 'MemTotal:       32000000 kB\nMemAvailable:   20000000 kB\n';
const fakeRead = (load) => (file) => (file === '/proc/meminfo' ? MEMINFO : `${load} 5.00 4.00 3/900 1234\n`);

test('the CPU count is the machine\'s, not the process quota', () => {
  // A hub under CPUQuota=400% on a 16-CPU machine: availableParallelism() says 4, the machine has 16.
  assert.equal(hostCpuCount(() => new Array(16).fill({}), () => 4), 16);
  // Without a CPU list (some sandboxes) the quota-aware count is the fallback.
  assert.equal(hostCpuCount(() => [], () => 4), 4);
  assert.equal(hostCpuCount(() => { throw new Error('no /proc'); }, () => 3), 3);
  assert.equal(hostCpuCount(), os.cpus().length || os.availableParallelism());
});

test('local readings use the machine CPU count by default', () => {
  const r = readLocalResources(fakeRead('7.00'));
  assert.equal(r.cores, hostCpuCount());
  assert.equal(r.load1m, 7);
});

test('load 7 on 16 CPUs runs; the threshold (load >= 1.5 x CPUs) is unchanged', () => {
  const guard = (reading) => createResourceGuard({ measure: () => reading, getMaxClis: () => 8, displayName: () => 'This computer' });
  const at = (load, cores) => guard(resourceReading(20 * GiB, 32 * GiB, load, cores)).check({ computerId: 'local' });
  assert.equal(at(7, 16).ok, true);
  assert.equal(at(23.9, 16).ok, true);
  assert.deepEqual({ ...at(24, 16), message: undefined }, { ok: false, code: 'load', message: undefined });
  assert.equal(at(24, 16).message, 'Waiting for system load on This computer to fall below 24 (1-minute average: 24)');
  // The bug: the same machine read through a 4-CPU quota waited at load 7.
  assert.equal(at(7, 4).ok, false);
});

test('the next check uses the saved load threshold and still enforces available memory', () => {
  let limit = 1.5;
  let available = 20 * GiB;
  const guard = createResourceGuard({
    measure: () => resourceReading(available, 32 * GiB, 15, 8),
    getLoadPerCore: () => limit, getMaxClis: () => 8, displayName: () => 'Desktop',
  });
  const check = () => guard.check({ computerId: 'desktop' });
  assert.equal(check().code, 'load');
  limit = 2;
  assert.equal(check().ok, true);
  available = GiB;
  assert.equal(check().code, 'memory');
});

test('CPU admission checks the selected destination and treats missing and idle readings separately', () => {
  let limit = 70;
  const samples = { local: 0, box: 70.1 };
  const guard = createResourceGuard({
    measure: id => resourceReading(20 * GiB, 32 * GiB, 0, 8, samples[id]),
    getMaxClis: () => 8, getMaxCpuPercent: () => limit, displayName: id => id,
  });
  const grant = guard.admit({ computerId: 'local', kind: 'worker' });
  assert.equal(grant.ok, true);
  assert.deepEqual(guard.check({ computerId: 'box' }), { ok: false, code: 'cpu',
    message: 'Waiting for CPU usage on box to reach 70% or lower (currently 70.1%)' });
  samples.local = 98;
  samples.box = 70;
  assert.equal(guard.check({ computerId: 'box' }).ok, true);
  assert.equal(guard.observePressure('local', resourceReading(20 * GiB, 32 * GiB, 0, 8, 98), 1), false);
  grant.release();
  for (const sample of [null, undefined, NaN, -1, 101, '0']) {
    samples.box = sample;
    assert.equal(guard.check({ computerId: 'box' }).code, 'cpu_unverified');
  }
  limit = 100;
  assert.equal(guard.check({ computerId: 'box' }).ok, true);
  assert.equal(guard.check({ computerId: 'local' }).ok, true);
});

test('wait messages show readable readings that never look within the limit, while admission compares exact values', () => {
  let cpu = 61.734694;
  let loadPerCore = 1.1;
  const guard = createResourceGuard({
    measure: () => resourceReading(20 * GiB, 32 * GiB, 3.31, 3, cpu),
    getMaxClis: () => 8, getMaxCpuPercent: () => 60, getLoadPerCore: () => loadPerCore, displayName: () => 'Desktop',
  });
  assert.equal(guard.check({ computerId: 'desktop' }).message,
    'Waiting for CPU usage on Desktop to reach 60% or lower (currently 61.7%)');
  cpu = 60.04;
  assert.equal(guard.check({ computerId: 'desktop' }).message,
    'Waiting for CPU usage on Desktop to reach 60% or lower (currently 60.1%)');
  cpu = 60;
  assert.deepEqual(guard.check({ computerId: 'desktop' }), { ok: false, code: 'load',
    message: 'Waiting for system load on Desktop to fall below 3.3 (1-minute average: 3.31)' });
  loadPerCore = 1.11;
  assert.equal(guard.check({ computerId: 'desktop' }).ok, true);
});
