import assert from 'node:assert/strict';
import test from 'node:test';
import { createDoctorEngine } from '../server/lib/doctor-engine.mjs';

function fixture() {
  let now = 1_800_000_000_000;
  const worker = { id:'w', status:'running', placement:'connect', connectRoute:{kind:'lead'}, contractId:'c' };
  const event = { id:'t1', name:'read', startedAt:now-200, status:'done' };
  const message = { id:'m', streaming:true, workerId:'w', toolEvents:[event], text:'private reply' };
  const lead = { id:'a', status:'working', asks:[], workers:[worker], messages:[message] };
  const state = { execMode:'preview', leads:[lead] };
  const engine = createDoctorEngine({
    nowMsFn: () => now, getState: () => state, getActiveRuns: () => new Map(),
    store: { getHealth: () => ({healthy:true}) },
    teloginsStore: { getPublicSnapshot: () => ({detectedClis:{},accounts:[]}) },
  });
  const scan = async (seconds=0) => {
    now += seconds*1000;
    const {checks, activeAlerts} = await engine.runDiagnostics({trigger:'diagnose'});
    assert.ok(!activeAlerts.some(a=>/STALLED_LEAD|QUIET_REMOTE/.test(a)));
    return checks.quietRemoteWorkers;
  };
  return {scan, lead, worker, message, event};
}

test('a live connection with unchanged visible progress receives only a passive note', async () => {
  const {scan, worker, message} = fixture();
  assert.deepEqual(await scan(), []);
  worker.elapsedSec = 7300;
  worker.logs = ['heartbeat'];
  worker.revision = 71;
  message.elapsedSec = 7300;
  const rows = await scan(7300);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].workerId, 'w');
  assert.equal(rows[0].leadId, 'a');
  assert.equal(rows[0].quietSec, 7300);
  assert.equal(rows[0].openTools, 0);
  assert.ok(!JSON.stringify(rows).includes('private'));
  assert.equal(worker.status, 'running');
  message.text = 'changed reply';
  assert.deepEqual(await scan(1), []);
});

test('changes to the event stream reset the clock even at fixed count', async () => {
  const {scan, message, event} = fixture();
  await scan();
  event.status = 'running';
  assert.deepEqual(await scan(8000), []);
  assert.equal((await scan(8000))[0].openTools, 1);
  event.status = 'done';
  assert.deepEqual(await scan(1), []);
  message.toolEvents[0] = {...event, id:'t2'};
  assert.deepEqual(await scan(8000), []);
});

test('waits, disconnection from the message and changed identities do not inherit silence', async () => {
  const {scan, worker, lead, message} = fixture();
  await scan();
  worker.contractId = 'c2';
  assert.deepEqual(await scan(9000), []);
  lead.id = 'another';
  assert.deepEqual(await scan(9000), []);
  message.streaming = false;
  assert.deepEqual(await scan(9000), []);
  message.streaming = true;
  assert.deepEqual(await scan(9000), []);
  lead.asks = [{id:'a1', resolved:false}];
  assert.deepEqual(await scan(9000), []);
  lead.asks = [];
  assert.deepEqual(await scan(9000), []);
  assert.equal((await scan(9000)).length, 1);
  worker.status = 'completed';
  assert.deepEqual(await scan(1), []);
});

