// Fleet "Twin" mode: each operator message runs on the lead and on a hidden twin lead
// that works alongside it (read-only) and then checks the lead's answer; the lead checks the twin's points.
import { healthyResources } from './fixture-resources.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  TWIN_MAX_ROUNDS,
  parseTwinVerdict,
  twinCheckPrompt,
  twinFixPrompt,
  twinLeadName,
  twinNoteText,
  twinStep,
  twinWorkPrompt,
} from '../server/lib/fleet-twin.mjs';
import {
  PARALLELISM_LABELS,
  fleetPolicy,
  fleetWorkflowGuidance,
  fxSignalForFleet,
  isFleetMode,
  legacySpeedFor,
  parallelismLevels,
  parseFleetSelection,
  resolveParallelismAlias,
} from '../server/lib/parallelism.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';

test('Twin is a Fleet mode sized like Standard', () => {
  assert.equal(resolveParallelismAlias('twin'), 'twin');
  assert.equal(resolveParallelismAlias('Twins'), 'twin');
  assert.equal(PARALLELISM_LABELS.twin, 'Twin');
  assert.equal(isFleetMode('twin'), true);
  assert.equal(legacySpeedFor('twin'), 'normal');
  assert.equal(parallelismLevels(1).twin, null, 'f(x)-managed by default, like Standard');
  assert.equal(parallelismLevels(1, { normal: 3, extra: 9 }).twin, 3, 'a Standard cap applies to Twin');
  const signal = fxSignalForFleet('twin', { fleetLimits: { normal: 5 } });
  assert.equal(signal.fleetEnabled, true);
  assert.equal(signal.widthMode, 'auto');
  assert.equal(signal.maxAgents, 5);
  assert.equal(fleetPolicy({ fleetMode: 'twin', fleetLimits: { normal: 4 } }).maxAgents, 4);
  assert.deepEqual(parseFleetSelection('twin', 'max'), { fleetMode: 'twin', fleetCustomLimit: null });
  assert.deepEqual(parseFleetSelection('6f', 'twin'), { fleetMode: 'twin', fleetCustomLimit: 6 });
  assert.match(fleetWorkflowGuidance({ level: 'twin' }), /Fleet is Twin .*twin lead .*checks the lead's finished answer/);
});

test('twin verdicts are read from the first verdict line', () => {
  assert.deepEqual(parseTwinVerdict('TWIN: AGREE'), { verdict: 'agree', detail: '' });
  assert.deepEqual(parseTwinVerdict('**TWIN: AGREE** — the change is complete.'), { verdict: 'agree', detail: 'the change is complete.' });
  const issues = parseTwinVerdict('Looked at both files.\nTWIN: ISSUES\n1. server.mjs:40 misses the null case.\n2. No test.');
  assert.equal(issues.verdict, 'issues');
  assert.equal(issues.detail, '1. server.mjs:40 misses the null case.\n2. No test.');
  assert.equal(parseTwinVerdict('twin: issues: one thing').verdict, 'issues', 'case does not matter');
  assert.equal(parseTwinVerdict('All good, I think.').verdict, 'unclear');
  assert.equal(parseTwinVerdict('').verdict, 'unclear');
  assert.equal(parseTwinVerdict('The word TWIN: AGREED is not a verdict').verdict, 'unclear');
});

test('twin prompts carry the request, the answer and the verdict format', () => {
  assert.equal(twinLeadName('Release Lead'), 'Release Lead · Twin');
  const work = twinWorkPrompt({ userText: 'Fix the login bug', leadName: 'Release Lead' });
  assert.match(work, /twin of lead "Release Lead"/);
  assert.match(work, /read-only mode: do not edit files/);
  assert.match(work, /Operator request:\nFix the login bug$/);
  const check = twinCheckPrompt({ userText: 'Fix the login bug', leadName: 'Release Lead', answer: 'Fixed in auth.js', round: 2 });
  assert.match(check, /check 2/);
  assert.match(check, /^TWIN: AGREE$/m);
  assert.match(check, /^TWIN: ISSUES$/m);
  assert.match(check, /Lead's answer:\nFixed in auth\.js$/);
  assert.match(twinCheckPrompt({ answer: '' }), /\(empty answer\)/);
  const fix = twinFixPrompt({ issues: '1. Missing test', round: 1 });
  assert.match(fix, /Check each point yourself before acting on it/);
  assert.match(fix, /1\. Missing test$/);
  assert.match(twinNoteText({ verdict: 'issues', detail: 'x', round: TWIN_MAX_ROUNDS }), /still has open points after 2 checks/);
  assert.match(twinNoteText({ failed: true, reason: 'timeout' }), /could not finish its check \(timeout\)/);
});

test('a twin cycle: request, check, fix, check again, then stop at the round limit', () => {
  const run = (kind, round = 0) => ({ cycleId: 'tw_1', leadId: 'lead-a', kind, round });
  let cycle = { id: 'tw_1', status: 'working', round: 0 };

  // The twin's own work turn only records that it worked.
  let step = twinStep(cycle, run('work'), { ok: true, text: 'notes' });
  assert.equal(step.dispatch, undefined);
  assert.equal(step.cycle.twinWorked, true);
  cycle = step.cycle;

  // The lead's answer is checked (check 1).
  step = twinStep(cycle, run('request'), { ok: true, text: 'answer' });
  assert.equal(step.dispatch, 'check');
  assert.equal(step.cycle.status, 'checking');
  assert.equal(step.cycle.round, 1);
  cycle = step.cycle;

  // Issues on check 1: the lead gets a fix turn whose message is the twin's note.
  step = twinStep(cycle, run('check', 1), { ok: true, text: 'TWIN: ISSUES\n1. Missing test' });
  assert.equal(step.dispatch, 'fix');
  assert.equal(step.issues, '1. Missing test');
  assert.match(step.note, /Twin found issues \(check 1\)/);
  assert.equal(step.cycle.status, 'fixing');
  cycle = step.cycle;

  // The fix is checked again (check 2).
  step = twinStep(cycle, run('fix', 1), { ok: true, text: 'fixed' });
  assert.equal(step.dispatch, 'check');
  assert.equal(step.cycle.round, 2);
  cycle = step.cycle;

  // Issues on the last check end the cycle with the open points in the lead's chat.
  step = twinStep(cycle, run('check', 2), { ok: true, text: 'TWIN: ISSUES\n1. Still no test' });
  assert.equal(step.dispatch, undefined);
  assert.equal(step.cycle.status, 'done');
  assert.equal(step.cycle.outcome, 'issues');
  assert.match(step.note, /still has open points after 2 checks/);

  // A finished cycle ignores late turns.
  assert.deepEqual(twinStep(step.cycle, run('check', 2), { ok: true, text: 'TWIN: AGREE' }), { stale: true });
});

test('a twin cycle ends on agreement, on failures, and ignores turns of an older cycle', () => {
  const checking = { id: 'tw_2', status: 'checking', round: 1 };
  const check = { cycleId: 'tw_2', leadId: 'lead-a', kind: 'check', round: 1 };
  const agreed = twinStep(checking, check, { ok: true, text: 'TWIN: AGREE\nVerified both files.' });
  assert.equal(agreed.cycle.status, 'done');
  assert.equal(agreed.cycle.outcome, 'agree');
  assert.match(agreed.note, /^Twin checked this answer and agrees\.\n\nVerified both files\.$/);

  const unclear = twinStep(checking, check, { ok: true, text: 'Looks fine to me.' });
  assert.equal(unclear.cycle.outcome, 'unclear');
  assert.match(unclear.note, /^Twin's check:\n\nLooks fine to me\.$/);

  const failed = twinStep(checking, check, { ok: false, reason: 'subscription_limit' });
  assert.equal(failed.cycle.outcome, 'failed');
  assert.match(failed.note, /could not finish its check \(subscription_limit\)/);

  const leadFailed = twinStep({ id: 'tw_2', status: 'working', round: 0 }, { ...check, kind: 'request', round: 0 }, { ok: false });
  assert.equal(leadFailed.cycle.outcome, 'skipped');
  assert.equal(leadFailed.note, undefined, 'a failed lead turn is not checked');

  assert.deepEqual(twinStep(checking, { ...check, cycleId: 'tw_old' }, { ok: true, text: 'TWIN: AGREE' }), { stale: true });
  assert.deepEqual(twinStep(checking, { ...check, round: 2 }, { ok: true, text: 'TWIN: AGREE' }), { stale: true });
  assert.deepEqual(twinStep(null, check, { ok: true }), { stale: true });
});

test('hub: Twin runs a hidden twin lead per lead, shows its verdict in the lead chat, and stops and deletes with the lead', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teh-twin-'));
  const start = () => createHarnessServer({
    host: '127.0.0.1', port: 0, stateDir, execMode: 'preview',
    readResources: healthyResources,
    detectCliOnPath: () => ({ installed: true }),
  });
  let harness = start();
  let { url } = await harness.listen();
  const call = async (p, method = 'GET', body) => {
    const res = await fetch(`${url}${p}`, {
      method, headers: { 'content-type': 'application/json', origin: url },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json() };
  };
  const leadOf = async (id) => (await call('/api/state')).json.leads.find((l) => l.id === id);
  const describe = async (id) => {
    const lead = await leadOf(id);
    return JSON.stringify(lead && { status: lead.status, queue: lead.queue?.length, twinCycle: lead.twinCycle,
      messages: lead.messages.map((m) => [m.role, m.kind || '', m.turnStatus || '', String(m.text || '').slice(0, 40)]) });
  };
  let watchId = null;
  const until = async (what, check, ms = 15000) => {
    const end = Date.now() + ms;
    for (;;) {
      const value = await check();
      if (value) return value;
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${watchId ? await describe(watchId) : ''}`);
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
  };
  const idle = (lead) => lead && lead.status !== 'working' && !(lead.queue?.length);
  try {
    const spawned = await call('/api/leads', 'POST', { name: 'Twin Fixture', provider: 'claude', workspace: stateDir });
    assert.equal(spawned.status, 201, JSON.stringify(spawned.json).slice(0, 300));
    const leadId = spawned.json.lead.id;
    watchId = leadId;

    // Standard: no twin.
    assert.equal((await call(`/api/leads/${leadId}/message`, 'POST', { text: 'Standard request' })).json.ok, true);
    await until('the Standard turn', async () => {
      const lead = await leadOf(leadId);
      const asked = lead?.messages.findIndex((m) => m.role === 'user' && m.text === 'Standard request') ?? -1;
      return idle(lead) && asked >= 0 && lead.messages.slice(asked + 1).some((m) => m.role === 'assistant') && lead;
    });
    assert.equal((await leadOf(leadId)).twinLeadId, undefined, 'Standard spawns no twin');

    // Twin mode.
    const set = await call('/api/settings', 'POST', { fleetMode: 'twin' });
    assert.equal(set.status, 200, JSON.stringify(set.json).slice(0, 300));
    const st = (await call('/api/state')).json;
    assert.equal(st.fleetMode, 'twin');
    assert.equal(st.parallelismLevels.twin, null);
    const leadCount = st.leads.length;

    const sent = await call(`/api/leads/${leadId}/message`, 'POST', { text: 'Write a two-line note about twins' });
    assert.equal(sent.json.ok, true, JSON.stringify(sent.json).slice(0, 300));
    const done = await until('the twin verdict in the lead chat', async () => {
      const lead = await leadOf(leadId);
      return lead?.twinCycle?.status === 'done' && lead.messages.some((m) => m.kind === 'twin-note') && lead;
    });

    // The twin exists, works read-only, and is never in the lead list.
    const state = (await call('/api/state')).json;
    assert.equal(state.leads.length, leadCount, 'the twin is not listed');
    assert.ok(state.leads.every((l) => !l.twinOf), 'no listed lead is a twin');
    assert.ok(done.twinLeadId, 'the lead knows its twin');
    assert.notEqual(state.activeLeadId, done.twinLeadId);
    const twin = (await call(`/api/leads/${done.twinLeadId}`)).json.lead;
    assert.equal(twin.twinOf, leadId);
    assert.equal(twin.name, 'Twin Fixture · Twin');
    assert.equal(twin.provider, done.provider);
    assert.equal(twin.model, done.model);
    assert.equal(twin.workspace, done.workspace);
    const twinMsgs = (await call(`/api/leads/${done.twinLeadId}/messages`)).json.messages;
    const work = twinMsgs.find((m) => m.kind === 'twin-work');
    const checkMsg = twinMsgs.find((m) => m.kind === 'twin-check');
    assert.equal(work?.mode, 'READ', 'the twin works read-only');
    assert.equal(work?.text, 'Write a two-line note about twins');
    assert.equal(checkMsg?.mode, 'READ');
    assert.ok(twinMsgs.filter((m) => m.role === 'assistant').length >= 2, 'the twin answered its work and check turns');

    // The verdict appears in the lead's chat under the Twin label, after the lead's answer.
    const note = done.messages.find((m) => m.kind === 'twin-note');
    assert.equal(note.providerLabel, 'Twin');
    assert.equal(note.role, 'system');
    assert.equal(note.twin.cycleId, done.twinCycle.id);
    assert.ok(['agree', 'unclear'].includes(done.twinCycle.outcome), done.twinCycle.outcome);
    const answerAt = done.messages.findLastIndex((m) => m.role === 'assistant');
    assert.ok(done.messages.indexOf(note) > answerAt, 'the verdict follows the answer');

    // After a hub restart the twin is still hidden and still the lead's twin.
    await harness.close();
    harness = start();
    ({ url } = await harness.listen());
    const reloaded = (await call('/api/state')).json;
    assert.equal(reloaded.fleetMode, 'twin');
    assert.equal(reloaded.leads.length, leadCount, 'the twin stays out of the lead list after a restart');
    assert.equal((await leadOf(leadId)).twinLeadId, done.twinLeadId);
    assert.equal((await call(`/api/leads/${done.twinLeadId}`)).json.lead.twinOf, leadId);

    // Stopping the lead stops its twin's cycle.
    await call(`/api/leads/${leadId}/message`, 'POST', { text: 'A request the operator stops' });
    const stopped = await call(`/api/leads/${leadId}/interrupt`, 'POST', {});
    assert.equal(stopped.status, 200, JSON.stringify(stopped.json).slice(0, 300));
    const afterStop = await until('the stopped cycle', async () => {
      const lead = await leadOf(leadId);
      const twinNow = (await call(`/api/leads/${done.twinLeadId}`)).json.lead;
      return lead?.twinCycle?.outcome === 'stopped' && idle(lead) && idle(twinNow) && lead;
    });
    assert.equal(afterStop.twinCycle.status, 'done');

    // Deleting the lead removes its twin too.
    const deleted = await call(`/api/leads/${leadId}`, 'DELETE');
    assert.equal(deleted.status, 200, JSON.stringify(deleted.json).slice(0, 300));
    assert.equal((await call(`/api/leads/${done.twinLeadId}`)).status, 404, 'the twin went with its lead');
  } finally {
    await harness.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
