import assert from 'node:assert/strict';
import test from 'node:test';
import {createDoctorEngine} from '../server/lib/doctor-engine.mjs';

function fixture() {
  let now = 1_800_000_000_000;
  const state = {execMode:'live-cli', leads:[{id:'a', asks:[], workers:[]}]};
  const detectedClis = {claude:{installed:true,healthy:true},codex:{installed:true,healthy:false}};
  const calls = [];
  let fleet = 0;
  const engine = createDoctorEngine({
    nowMsFn: () => now, getState: () => state, getActiveRuns: () => new Map(),
    store: {getHealth: () => ({healthy:true})},
    teloginsStore: {
      getPublicSnapshot: () => ({detectedClis,accounts: Object.keys(detectedClis).map(provider=>({provider,enabled:true,health:'healthy'}))}),
      setDriverProbes: probes => Object.assign(detectedClis, probes),
    },
    probeDrivers: async targets => {
      calls.push(targets);
      if (calls.length === 1) throw new Error('timeout');
      return {codex:{installed:true,healthy:true}};
    },
    checkFleetHealthAndRecover: async () => {fleet++;return {};},
  });
  return {calls, fleet:()=>fleet, advance: ms=>now+=ms, run:trigger=>engine.runDiagnostics({trigger})};
}

test('a stale failed version probe is rechecked without repeating Fleet recovery or waking a model', async () => {
  const f = fixture();
  const unhealthy = 'DRIVER_UNHEALTHY:codex';
  assert.ok((await f.run('diagnose')).activeAlerts.includes(unhealthy));
  const baseline = f.fleet();
  f.advance(119999);
  assert.ok((await f.run('watchdog')).activeAlerts.includes(unhealthy));
  assert.equal(f.calls.length,1);
  f.advance(1);
  const fresh = await f.run('watchdog');
  assert.equal(f.calls.length,2);
  assert.deepEqual(f.calls[1], ['codex']);
  assert.ok(!fresh.activeAlerts.includes(unhealthy));
  assert.equal(f.fleet(),baseline);
  f.advance(300000);
  await f.run('watchdog');
  assert.equal(f.calls.length,2);
});
test('manual diagnosis still probes immediately during retry backoff',async () => {
  const f=fixture();
  await f.run('diagnose');
  assert.ok(!(await f.run('diagnose')).activeAlerts.includes('DRIVER_UNHEALTHY:codex'));
  assert.equal(f.calls.length,2);
});


test('selective health check runs one requested version command and skips other drivers', async () => {
  const { probeAllDrivers } = await import('../server/lib/engine-drivers.mjs');
  const discovery = { results: {}, launches: new Map() };
  const cliOverrides = { codex: {path: process.execPath} };
  const result = await probeAllDrivers({providers: ['unknown','codex','codex'], discovery, cliOverrides});
  assert.deepEqual(Object.keys(result), ['codex']);
  assert.equal(result.codex.healthy, true);
  assert.deepEqual(await probeAllDrivers({providers: [], discovery, cliOverrides}), {});
});
