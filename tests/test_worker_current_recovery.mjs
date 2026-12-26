import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkerRestartVerifier } from '../server/lib/worker-restart-verifier.mjs';

async function fixture() {
  const workers = ['finished', 'running', 'lost', 'failed'].map(id => ({
    id, placement: 'local', status: 'waiting-for-resources', restartDispatch: { pending: true }, statusLine: 'Waiting for CPU',
  }));
  let actions = 0;
  const verifier = createWorkerRestartVerifier({
    getState: () => ({ leads: [{ id: 'lead', workers }] }),
    inspectLocalWorker: id => ({ active: id === 'running', pid: 202 }),
    retryWorker: async () => { actions++; }, maxVerifyAttempts: 1,
  });
  const report = await verifier.verifyAfterRestart({ trigger: 'hub-restart' });
  assert.equal(report.unrecoveredWorkers.length, 4);
  return { workers, report, verifier, actions: () => actions };
}

test('Doctor checks actual handles and completed workers without rerunning recovery or changing history', async () => {
  const { workers, report, verifier, actions } = await fixture();
  const before = actions();
  for (const [i, status] of ['done','running','running','failed'].entries()) {
    Object.assign(workers[i], { status, restartDispatch: null });
  }
  const view = verifier.getCurrentReport();
  assert.deepEqual(view.verifiedWorkers.map(x => x.phase), ['terminal-ok','live-local']);
  assert.deepEqual(view.unrecoveredWorkers.map(x => x.workerId), ['lost','failed']);
  assert.equal(view.unrecoveredWorkers[1].status, 'failed');
  assert.doesNotMatch(view.unrecoveredWorkers[1].reason, /CPU/);
  assert.equal(view.status, 'degraded');
  assert.equal(actions(), before);
  assert.deepEqual(verifier.getLastReport(), report);
  assert.equal(report.verifiedWorkers.length, 0);
});

test('only matching archived results resolve trimmed rows and newer rows take precedence', async () => {
  const { workers, verifier, report } = await fixture();
  const finishedAt = new Date(Date.parse(report.completedAt) + 100).toISOString();
  const result = { id: 'finished', parentLeadId: 'lead', status: 'done', finishedAt };
  const removed = workers.splice(0);
  verifier.observeWorkerResult({ ...result, parentLeadId: 'other' });
  verifier.observeWorkerResult({ ...result, finishedAt: '2001-01-01' });
  verifier.observeWorkerResult({ ...result, id: 'failed', status: 'failed', error: 'sensitive' });
  const partial = verifier.getCurrentReport();
  assert.equal(partial.verifiedWorkers.length, 0);
  assert.equal(partial.unrecoveredWorkers[3].status, 'failed');
  assert.doesNotMatch(JSON.stringify(partial), /sensitive/);
  verifier.observeWorkerResult(result);
  assert.equal(verifier.getCurrentReport().verifiedWorkers[0].workerId, 'finished');
  workers.push(...removed);
  assert.equal(verifier.getCurrentReport().verifiedWorkers.length, 0);
  for (const worker of workers) Object.assign(worker, { status:'done', restartDispatch:null });
  assert.equal(verifier.getCurrentReport().status, 'verified');
  assert.equal(verifier.getLastReport().status, 'degraded');
});

test('a failed worker evicted mid-check cannot be recorded as successfully superseded', async () => {
  const workers = [{id:'drop', placement:'local', status:'waiting-for-resources', restartDispatch:{pending:true}}];
  const verifier = createWorkerRestartVerifier({
    getState: () => ({leads:[{id:'lead', workers}]}),
    verifyIntervalMs: 1, maxVerifyAttempts: 2,
    retryWorker: async () => {
      workers.splice(0);
      verifier.observeWorkerResult({id:'drop',parentLeadId:'lead',finishedAt:new Date().toISOString(),
        status:'failed',error:'Codex did not acknowledge initialize in time. sensitive'});
    }
  });
  const report = await verifier.verifyAfterRestart();
  assert.equal(report.status,'degraded');
  assert.equal(report.verifiedWorkers.length,0);
  assert.equal(report.unrecoveredWorkers[0].status,'failed');
  assert.equal(report.unrecoveredWorkers[0].reason,'driver_start_timeout');
  assert.doesNotMatch(JSON.stringify(report), /sensitive/);
});

test('a changed machine, placement, preview or parent cannot satisfy a recovery check', async () => {
  const { workers, verifier } = await fixture();
  for (const w of workers) w.status='done';
  workers[0].computerId = 'elsewhere';
  workers[1].placement = 'connect';
  workers[2].preview = true;
  workers[3].parentLeadId = 'other';
  assert.equal(verifier.getCurrentReport().verifiedWorkers.length,0);
});


test('an archived remote worker needs the original computer, placement and contract', async () => {
  const worker = {id:'remote', placement:'connect', computerId:'peer', contractId:'expected', status:'connection-lost', restartDispatch:{pending:true}};
  const workers = [worker];
  const verifier = createWorkerRestartVerifier({
    getState: () => ({leads:[{id:'lead', workers}]}),
    maxVerifyAttempts: 1,
  });
  await verifier.verifyAfterRestart();
  workers.pop();
  const result = {...worker, parentLeadId:'lead', finishedAt:new Date().toISOString(), status:'done'};
  for (const invalid of [{placement:'local'}, {preview:true}, {contractId:'other'}, {computerId:'other'}]) {
    verifier.observeWorkerResult({...result, ...invalid});
    assert.equal(verifier.getCurrentReport().unrecoveredWorkers.length,1);
  }
  verifier.observeWorkerResult(result);
  assert.equal(verifier.getCurrentReport().verifiedWorkers[0].phase,'terminal-ok');
});

