import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkerRestartVerifier } from '../server/lib/worker-restart-verifier.mjs';

function fixture() {
  const workers = [{ id: 'old', status: 'interrupted', placement: 'connect', contractId: 'contract' }];
  const blocked = Promise.withResolvers();
  const release = Promise.withResolvers();
  const reports = [];
  const verifier = createWorkerRestartVerifier({
    getState: () => ({ leads: [{ id: 'lead', workers }] }),
    inspectConnectWorker: id => id === 'new' ? { contractId: 'contract' } : null,
    verifyIntervalMs: 0, maxVerifyAttempts: 1,
    async onReport(report) {
      reports.push(report.trigger);
      blocked.resolve();
      await release.promise;
    },
  });
  const verify = opts => verifier.verifyAfterRestart({ workerIds: ['old'], ...opts });
  return { workers, reports, verify, verifier, release, blocked };
}

test('fresh verification follows a replacement that arrived during startup reporting', async () => {
  const { verify, blocked, release, workers, reports } = fixture();
  const startup = verify();
  await blocked.promise;
  workers.push({ id: 'new', status: 'running', placement: 'connect', resumedFromWorkerId: 'old', contractId: 'contract' });
  const background = verify();
  const requests = Array.from({ length: 4 }, () => verify({ fresh: true, trigger: 'doctor-api' }));
  release.resolve();
  assert.equal((await startup).status, 'degraded');
  assert.equal(await background, await startup);
  for (const report of await Promise.all(requests)) {
    assert.equal(report.trigger, 'doctor-api');
    assert.equal(report.status, 'verified');
    assert.equal(report.verifiedWorkers[0]?.workerId, 'new');
  }
  assert.deepEqual(reports, ['hub-restart', 'doctor-api']);
});

test('a verifier stopped before a queued fresh request runs never starts another check', async () => {
  const { verify, blocked, release, verifier, reports } = fixture();
  const startup = verify();
  await blocked.promise;
  const manual = verify({ fresh: true });
  verifier.stop();
  release.resolve();
  assert.equal(await manual, await startup);
  assert.equal(reports.length, 1);
});

test('fresh checks with different targets never reuse each other’s report', async () => {
  const { verify, blocked, release, workers } = fixture();
  const startup = verify();
  await blocked.promise;
  workers.push({ id: 'new', status: 'running', placement: 'connect', contractId: 'contract' });
  const first = verify({ fresh: true, trigger: 'manual' });
  const second = verify({ fresh: true, trigger: 'manual', workerIds: ['new'] });
  release.resolve();
  await startup;
  assert.equal((await first).status, 'degraded');
  assert.equal((await second).status, 'verified');
});
