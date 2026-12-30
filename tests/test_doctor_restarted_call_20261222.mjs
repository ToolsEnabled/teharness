#!/usr/bin/env node
/**
 * A call to a local model that has sent nothing for 15 minutes is stopped and asked again in the same turn. The Doctor
 * has the same limit for a silent lead, and it went on counting from the start of the call that was already over: nine
 * seconds after the new call began it stopped the whole turn. The hub's clock is moved forward here, nobody waits.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { LOCAL_STEP_TIMEOUT_MS } from '../server/lib/tesolo-constants.mjs';
import { busyLead, until } from './fixture-local-lead.mjs';

// BLOCKED (Phase 2 Python-loop migration): this test intercepts a hub-side
// setTimeout(LOCAL_STEP_TIMEOUT_MS) to simulate a silent model call. The step
// timeout is now enforced inside the Python loop (step_timeout_ms), and the
// Doctor detects silence via lastActivityAt inactivity, so no such timer is
// scheduled. Body preserved below for rework against the Python-loop mechanism.
test.skip('the Doctor leaves a turn alone whose silent model call was just started again', async (t) => {
  let ahead = 0;
  const realNow = Date.now;
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(Date, 'now', () => realNow() + ahead);
  const limits = [];
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    if (delay !== LOCAL_STEP_TIMEOUT_MS) return realSetTimeout(callback, delay, ...args);
    limits.push(callback);
    return { ref() { return this; }, unref() { return this; } };
  });
  const { model, hub, lead, second } = await busyLead(t);
  const policy = await hub.api('/api/doctor/policy', { enabled: true, autoHeal: true, resumeStalledLeads: true, stallThresholdSec: 900 });
  assert.ok(policy.status < 300, JSON.stringify(policy.json).slice(0, 300));

  ahead = LOCAL_STEP_TIMEOUT_MS + 1_000;
  limits.at(-1)();
  const third = await model.call(2);
  assert.equal(second.stopped, true);
  ahead += 9_000;
  await hub.api('/api/doctor/diagnose', {});
  assert.equal((await lead.view()).status, 'working');
  assert.equal(third.stopped, false, 'the new call goes on');

  ahead += LOCAL_STEP_TIMEOUT_MS;
  await hub.api('/api/doctor/diagnose', {});
  await until(() => third.stopped, 'a call that stays silent much longer to be stopped as before');
});
