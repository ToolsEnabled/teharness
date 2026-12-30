import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMemoryPressure, createHostSamples } from '../server/lib/doctor-host-samples.mjs';
import { createDoctorEngine } from '../server/lib/doctor-engine.mjs';

const psi = (n, total) => 'some avg10=90.01 total=230000000\nfull avg10='+n+' avg60=1.25 avg300=0.10 total='+total+'\n';
const start = 1_800_000_000_000;
test('only accepts finite Linux full measurements with exact fields', () => {
  assert.deepEqual(parseMemoryPressure(psi(81.38,10000)), {avg10:81.38,total:10000});
  for (const bad of ['some avg10=5.20 total=2', 'full avg10=3% total=-3', 'full avg10=100.1 total=3e2', undefined, null, 'full avg10=NaN total=1.2']) {
    assert.deepEqual(parseMemoryPressure(bad), {avg10:null,total:null});
  }
});
test('records the low and peak after recovery, counts stalls between samples, expires both', async () => {
  const readings = [psi(0, 9000000), psi(81.38, 21000000), psi(0.23, 45300000), psi(0, 45300000)];
  const sample = createHostSamples(() => readings.shift());
  const initial = await sample(start, 27);
  assert.equal(initial.stallSeconds, null);
  await sample(start+15000, 2);
  const recovered = await sample(start+75000, 40.6);
  assert.equal(recovered.lowFreePct, 2);
  assert.equal(recovered.peakStallPct10s, 81.38);
  assert.equal(recovered.lowAt, start+15000);
  assert.equal(recovered.peakAt, start+15000);
  assert.equal(recovered.stallPct10s, 0.23);
  assert.equal(recovered.stallSeconds, 36.3);
  assert.equal(recovered.stallSince, start);
  assert.equal(recovered.count, 3);
  const expired = await sample(start+916000, 42);
  assert.equal(expired.peakStallPct10s, 0.23);
  assert.equal(expired.lowFreePct, 40.6);
  assert.equal(expired.stallSeconds, 0);
  assert.equal(expired.count, 2);
});
test('clock and counter resets and missing readings do not create fake history', async () => {
  let next;
  const sample = createHostSamples(() => { if (!next) throw Error('unsupported'); return next; });
  assert.equal(await sample(start, NaN),null);
  assert.equal((await sample(start, 15)).peakStallPct10s,null);
  next = psi(7, 10000000);
  await sample(start+5000, 25);
  next = psi(0, 400);
  assert.equal((await sample(start+9000, 15)).stallSeconds, null);
  next = null;
  let r=await sample(start+12000, 15);
  assert.equal(r.stallPct10s,null);
  assert.equal(r.stallSeconds,null);
  assert.equal(r.peakStallPct10s,7);
  r=await sample(start, 17);
  assert.equal(r.count,1);
  assert.equal(r.peakStallPct10s,null);
  for(let i=1;i<=290;i++) r=await sample(start+i*25, 40);
  assert.equal(r.count,256);
  assert.equal(r.lowFreePct,40);
});
test('Doctor returns fresh per-engine measurements without mutating earlier reports', async () => {
  let t=start;
  const engine = createDoctorEngine({
    nowMsFn:()=>t, getState:()=>({execMode:'preview',leads:[]}), getActiveRuns:()=>new Map(),
    store:{getHealth:()=>({healthy:true})},
    teloginsStore:{getPublicSnapshot:()=>({detectedClis:{},accounts:[]})},
  });
  const scan = async () => (await engine.runDiagnostics({trigger:'diagnose'})).checks;
  const a=await scan();
  t+=15_000;
  const b=await scan();
  assert.equal(a.hostSample.at,start);
  assert.equal(a.hostSample.count,1);
  assert.equal(a.hostSample.lowFreePct,a.hostRamFreePct);
  assert.equal(b.hostSample.count,2);
  assert.equal(b.hostSample.at,t);
  assert.equal(b.hostSample.lowFreePct,Math.min(a.hostRamFreePct,b.hostRamFreePct));
});

test('I/O remains independent of memory outages and counter resets', async () => {
  const io = [psi(71.27,1000000), psi(0.5,9000000), psi(0,1000), null];
  const sample = createHostSamples(() => { throw Error('unavailable'); }, () => io.shift());
  const initial = await sample(start, 42);
  assert.equal(initial.io.stallSeconds, null);
  const recovered = await sample(start + 20000, 40);
  assert.equal(recovered.stallPct10s, null);
  assert.deepEqual(recovered.io, {stallPct10s:0.5,peakStallPct10s:71.27,peakAt:start,
    stallSeconds:8,stallSince:start});
  assert.equal((await sample(start + 25000, 39)).io.stallSeconds, null);
  const expired = await sample(start + 930000, 39);
  assert.equal(expired.io.peakStallPct10s, null);
  assert.equal(expired.io.stallPct10s, null);
});
