import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkerRestartVerifier } from '../server/lib/worker-restart-verifier.mjs';

function fixture(ids = ['fc_a']) {
  let time = 123456, pid = 7, reads = [], runs = 0;
  let read = async id => ({contractId: id, computerId: 'peer', status: 'completed'});
  const bridge = {
    enabled: true,
    getQuickSummary: () => ({running: !!pid, hubPid: pid}),
    reconcileAfterRestart: async () => {
      runs++;
      return {
        hubPid: 7, ok: false, error: 'offline', verifiedContracts: [], waitingContracts: [], resumedContracts: [],
        unrecoveredContracts: ids.map(contractId => ({contractId, status: 'unreachable',
          computerId: 'peer', reason: 'remote_computer_unreachable'})),
      };
    },
    readRecoveryContract: async id => { reads.push(id); return read(id); },
  };
  const v = createWorkerRestartVerifier({getState: () => ({leads: []}), fleetHubBridge: bridge,
    maxVerifyAttempts: 3, verifyIntervalMs: 1, now: () => time});
  return { v, reads, runs: () => runs, advance: () => time += 61000,
    answer(fn) { read = fn; }, pid(value) { pid = value; } };
}

test('one job per interval, original identity, waiting and finished remain separate', async () => {
  const x = fixture(['fc_a', 'fc_b']);
  const {v} = x;
  await v.verifyAfterRestart();
  await v.refreshRemoteRecovery();
  await v.refreshRemoteRecovery();
  assert.deepEqual(x.reads, ['fc_a']);
  assert.equal(v.getCurrentReport().status, 'degraded');
  x.advance();
  x.answer(async contractId => ({contractId, computerId: 'peer', status: 'held'}));
  await v.refreshRemoteRecovery();
  const report = v.getCurrentReport();
  assert.equal(report.status, 'verified');
  assert.equal(report.fleet.ok, true);
  assert.equal(report.fleet.error, null);
  assert.deepEqual(report.fleet.verifiedContracts.map(c => c.status), ['completed', 'held']);
  assert.deepEqual(report.fleet.waitingContracts.map(c => c.contractId), ['fc_b']);
  assert.equal(v.getLastReport().fleet.unrecoveredContracts.length, 2);
  x.advance();
  await v.refreshRemoteRecovery();
  assert.deepEqual(x.reads, ['fc_a', 'fc_b']);
  assert.equal(x.runs(), 1);
});

test('uncertain observations keep the warning and do not starve other jobs', async () => {
  const x = fixture(['fc_a','fc_b']);
  await x.v.verifyAfterRestart();
  for (const response of [null, {}, new Error('timeout'), {contractId:'fc_c',computerId:'peer',status:'completed'},
    {contractId:'fc_a',computerId:'other',status:'completed'}, {contractId:'fc_b',computerId:'peer',status:'unreachable'}]) {
    x.answer(async () => { if (response instanceof Error) throw response; return response; });
    await x.v.refreshRemoteRecovery();
    assert.equal(x.v.getCurrentReport().fleet.unrecoveredContracts.length, 2);
    x.advance();
  }
  assert.deepEqual(x.reads, ['fc_a','fc_b','fc_a','fc_b','fc_a','fc_b']);
  x.answer(async contractId => ({contractId,computerId:'peer',status:'failed'}));
  await x.v.refreshRemoteRecovery();
  assert.equal(x.v.getCurrentReport().fleet.unrecoveredContracts[0].status, 'failed');
  assert.equal(x.v.getCurrentReport().status, 'degraded');
});

test('ignore late replies across hub replacement, newer verification or stop', async () => {
  for (const kind of ['hub','report','stop']) {
    const x = fixture();
    await x.v.verifyAfterRestart();
    x.pid(null);
    await x.v.refreshRemoteRecovery();
    assert.deepEqual(x.reads, []);
    x.pid(7);
    x.advance();
    let finish;
    x.answer(() => new Promise(resolve => { finish = resolve; }));
    const pending = x.v.refreshRemoteRecovery();
    await Promise.resolve();
    if (kind === 'hub') x.pid(8);
    if (kind === 'report') await x.v.verifyAfterRestart();
    if (kind === 'stop') x.v.stop();
    finish({contractId:'fc_a',computerId:'peer',status:'completed'});
    await pending;
    assert.equal(x.v.getCurrentReport().status, 'degraded');
  }
});


test('a paused job stays waiting and a confirmed interruption remains actionable', async () => {
  const x = fixture(['fc_a', 'fc_b']);
  await x.v.verifyAfterRestart();
  x.answer(async contractId => ({ contractId, computerId: 'peer',
    status: contractId === 'fc_a' ? 'paused' : 'interrupted' }));
  await x.v.refreshRemoteRecovery();
  x.advance();
  await x.v.refreshRemoteRecovery();
  const report = x.v.getCurrentReport();
  assert.equal(report.fleet.waitingContracts[0].status, 'paused');
  assert.equal(report.fleet.unrecoveredContracts[0].reason, 'contract_interrupted_after_reconnect');
  assert.equal(report.status, 'degraded');
  assert.equal(x.runs(), 1);
});

import { createDoctorEngine } from '../server/lib/doctor-engine.mjs';

test('Doctor checks offline warnings without delaying the watchdog or repeating recovery', async () => {
  const { v, answer, reads, runs } = fixture();
  await v.verifyAfterRestart();
  const state = { execMode:'preview', leads:[] };
  let release, probe, retries = 0;
  answer(id => new Promise(resolve => {
    release = () => resolve({ contractId:id, computerId:'peer', status:'completed' });
  }));
  const engine = createDoctorEngine({
    getState: () => state, getActiveRuns: () => new Map(),
    store: {getHealth: () => ({healthy:true})},
    teloginsStore: {getPublicSnapshot: () => ({detectedClis:{}, accounts:[]})},
    getWorkerRecoveryReport: () => v.getCurrentReport(),
    verifyWorkerRecovery: async () => { retries++; },
    refreshRemoteRecovery: () => (probe = v.refreshRemoteRecovery()),
  });
  const scan = async () => (await engine.runDiagnostics({trigger:'watchdog'}))
    .activeAlerts.filter(a => a.startsWith('FLEET_CONTRACT_UNRECOVERED:'));
  assert.deepEqual(await scan(), ['FLEET_CONTRACT_UNRECOVERED:fc_a@remote_computer_unreachable']);
  assert.deepEqual(reads, ['fc_a']);
  release();
  await probe;
  assert.deepEqual(await scan(), []);
  assert.equal(retries, 0);
  assert.equal(runs(), 1);
});

import { createFleetHubBridge } from '../server/lib/fleet-hub-bridge.mjs';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('remote recovery uses only inspect, preserves route identity and leaves the tracker untouched', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'recovery-read-'));
  const fleetCli = join(stateDir, 'fleet.cjs');
  const index = join(stateDir, 'fleet-contracts-index.json');
  const before = JSON.stringify({ contracts: [{ contractId:'fc_test', status:'unreachable'}] });
  writeFileSync(index, before);
  writeFileSync(fleetCli, `
    const fs = require('node:fs');
    const params = JSON.parse(fs.readFileSync(0, 'utf8'));
    const args = process.argv.slice(2);
    fs.appendFileSync(__dirname + '/calls', JSON.stringify([args[0], args.at(-2), params]) + '\\n');
    console.log(fs.readFileSync(__dirname + '/response', 'utf8'));
  `);
  const bridge = createFleetHubBridge({ stateDir, enabled:true, hubLifecycle:'child', fleetCli });
  const contract = {contractId:'fc_test', status:'completed'};
  const peer = {computerId:'peer', reachability:{state:'reachable'}};
  const inspect = data => {
    writeFileSync(join(stateDir,'response'), JSON.stringify(data));
    return bridge.readRecoveryContract(contract.contractId);
  };
  const flat = await inspect({...peer, ...contract});
  assert.equal(flat?.computerId, 'peer');
  assert.equal(flat?.status, 'completed');
  const nested = await inspect({...peer, contract});
  assert.equal(nested?.computerId, 'peer');
  assert.equal(nested?.status, 'completed');
  for (const response of [
    {...peer, contract:{...contract, computerId:'other'}},
    {...peer, contractId:'fc_other', contract},
    {...peer, ok:false, contract},
    {...peer, contract:{...contract, ok:false}},
    {...peer, reachability:{state:'unreachable'}, contract},
  ]) assert.equal(await inspect(response), null);
  assert.equal(readFileSync(index,'utf8'), before);
  const calls = readFileSync(join(stateDir,'calls'),'utf8').trim().split('\n').map(s=>JSON.parse(s));
  assert.deepEqual(calls, Array(7).fill(['call','fleet.contract.inspect',{contractId:'fc_test'}]));
});
