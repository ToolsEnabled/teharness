// Fleet "Twin" mode: each operator message runs on the lead and on a hidden twin lead
// that works alongside it (read-only) and then checks the lead's answer; the lead checks the twin's points.
import { healthyResources } from './fixture-resources.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  TECI_TWIN_NOT_ALLOWED_ERROR,
  TECI_TWIN_NOT_ALLOWED_MESSAGE,
  TWIN_MAX_ROUNDS,
  isTeciTwinTarget,
  isTwinProviderAllowed,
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
  leadFleetPolicy,
  legacySpeedFor,
  parallelismLevels,
  parseFleetSelection,
  resolveParallelismAlias,
} from '../server/lib/parallelism.mjs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createLeadOrchestrator } from '../server/lib/te-orch/index.mjs';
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

test('TECI is strictly disallowed from being a Twin (pure helpers + leadFleetPolicy clamp)', () => {
  assert.equal(isTeciTwinTarget({ provider: 'teci', model: 'teci-preview' }), true);
  assert.equal(isTeciTwinTarget({ provider: 'antigravity', model: 'teci-1' }), true);
  assert.equal(isTeciTwinTarget({ provider: 'antigravity', model: 'gemini-4-neon', answerSource: 'teci' }), true);
  assert.equal(isTeciTwinTarget('teci'), true);
  assert.equal(isTwinProviderAllowed({ provider: 'teci', model: 'teci-preview' }), false);
  assert.equal(isTwinProviderAllowed({ provider: 'antigravity', model: 'gemini-4-neon' }), true);
  assert.equal(isTwinProviderAllowed({ provider: 'claude', model: 'claude-opus-5-5' }), true);

  // Inherited hub default fleetMode=twin clamps to normal on TECI leads while staying twin on frontier leads.
  assert.equal(leadFleetPolicy({ provider: 'teci', model: 'teci-preview', fleetModePinned: false }, { fleetMode: 'twin' }).mode, 'normal');
  assert.equal(leadFleetPolicy({ provider: 'teci', model: 'teci-preview', parallelism: 'twin', fleetModePinned: true }, { fleetMode: 'normal' }).mode, 'normal');
  assert.equal(leadFleetPolicy({ provider: 'claude', model: 'claude-opus-5-5', fleetModePinned: false }, { fleetMode: 'twin' }).mode, 'twin');
});

test('TE Orch excludes TECI in Twin mode on start, beforeTurn, and onLimit', async () => {
  const seenPayloads = [];
  const fakeTelogins = {
    presentAvailableModels: () => [
      { provider: 'claude', model: 'claude-opus-5-5' },
    ],
    providerPriority: () => ['claude', 'codex', 'antigravity', 'grok'],
    getApiUrl: () => 'https://toolsenabled.ai/api/v1/teci',
    getEffectiveApiKey: () => 'teci_test_key_0001',
  };
  const fakeResolveModel = (provider, model) => {
    if (provider === 'teci') return { id: 'teci-preview', efforts: ['low', 'medium', 'high'] };
    return { id: model || 'claude-opus-5-5', efforts: ['low', 'medium', 'high'] };
  };

  // Remote TE Orch server tries to return provider='teci'; Twin mode must exclude TECI from candidates and reject any TECI decision.
  const orch = createLeadOrchestrator({
    teloginsStore: fakeTelogins,
    resolveModel: fakeResolveModel,
    installedVendors: () => ['claude'],
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      seenPayloads.push(body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          decision: {
            provider: 'teci',
            model: 'teci-preview',
            effort: 'medium',
            freshSession: false,
            reasonCode: 'forced-teci-test',
          },
        }),
      };
    },
  });

  // In standard mode TECI is included in available candidates; in Twin mode it is excluded.
  assert.equal(orch.available('local').some((e) => e.provider === 'teci'), true);
  assert.equal(orch.available('local', { excludeTeci: true }).some((e) => e.provider === 'teci'), false);

  const startedTwin = await orch.start('local', { mode: 'ACT', effort: 'auto', fleetMode: 'twin' });
  assert.equal(startedTwin.ok, true, 'falls back locally to frontier claude when remote returns disallowed teci');
  assert.equal(startedTwin.route.provider, 'claude');
  assert.equal(seenPayloads[0].available.some((e) => e.provider === 'teci'), false, 'TECI omitted from TE Orch start candidates in Twin mode');

  const turnRes = await orch.beforeTurn(
    { provider: 'claude', model: 'claude-opus-5-5', effort: 'high', computerId: 'local', te: startedTwin.te },
    { text: 'Check status', mode: 'READ', fleetMode: 'twin' },
  );
  assert.notEqual(turnRes.route?.provider, 'teci');
  assert.equal(seenPayloads[1].available.some((e) => e.provider === 'teci'), false, 'TECI omitted from TE Orch turn candidates in Twin mode');

  // onLimit rejects picked provider === 'teci' in Twin mode.
  assert.equal(await orch.onLimit({ computerId: 'local', te: startedTwin.te }, { provider: 'teci' }, { fleetMode: 'twin' }), null);

  // With ONLY a TECI API key and zero frontier CLIs, TE Orch refuses Twin start rather than picking TECI.
  const teciOnlyOrch = createLeadOrchestrator({
    teloginsStore: {
      presentAvailableModels: () => [],
      providerPriority: () => ['claude'],
      getApiUrl: () => 'https://toolsenabled.ai/api/v1/teci',
      getEffectiveApiKey: () => 'teci_test_key_0001',
    },
    resolveModel: fakeResolveModel,
    installedVendors: () => [],
  });
  const refused = await teciOnlyOrch.start('local', { mode: 'ACT', effort: 'auto', fleetMode: 'twin' });
  assert.equal(refused.ok, false);
  assert.match(refused.message, /TECI cannot be used as a Twin/);
});

test('hub enforces no TECI as Twin across create, patch, fork, settings propagation, provider switch, and legacy state load', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teh-no-teci-twin-'));
  // Seed legacy state with a disallowed TECI hidden twin and a TECI parent marked twin.
  const seeded = {
    execMode: 'preview',
    fleetMode: 'twin',
    leads: [
      {
        id: 'lead-legacy-teci',
        name: 'Legacy TECI',
        provider: 'teci',
        model: 'teci-preview',
        workspace: stateDir,
        parallelism: 'twin',
        fleetModePinned: true,
        twinLeadId: 'lead-legacy-teci-twin',
        twinCycle: { id: 'tw_legacy', status: 'working', round: 0 },
        status: 'ready',
        mode: 'ACT',
        messages: [],
        workers: [],
        queue: [],
      },
      {
        id: 'lead-legacy-teci-twin',
        name: 'Legacy TECI · Twin',
        twinOf: 'lead-legacy-teci',
        provider: 'teci',
        model: 'teci-preview',
        workspace: stateDir,
        status: 'ready',
        mode: 'READ',
        messages: [],
        workers: [],
        queue: [],
      },
    ],
  };
  fs.writeFileSync(path.join(stateDir, 'harness-state.json'), JSON.stringify(seeded, null, 2));

  const harness = createHarnessServer({
    host: '127.0.0.1', port: 0, stateDir, execMode: 'preview',
    readResources: healthyResources,
    detectCliOnPath: () => ({ installed: true }),
  });
  const { url } = await harness.listen();
  const call = async (p, method = 'GET', body) => {
    const res = await fetch(`${url}${p}`, {
      method, headers: { 'content-type': 'application/json', origin: url },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json() };
  };
  const leadOf = async (id) => (await call('/api/state')).json.leads.find((l) => l.id === id);
  const idle = (lead) => lead && lead.status !== 'working' && !(lead.queue?.length);
  const until = async (what, check, ms = 12000) => {
    const end = Date.now() + ms;
    for (;;) {
      const value = await check();
      if (value) return value;
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  try {
    // 1. Startup hygiene purged the legacy TECI twin and clamped the TECI parent off Twin mode.
    const legacyParent = await leadOf('lead-legacy-teci');
    assert.ok(legacyParent);
    assert.equal(legacyParent.parallelism, 'normal');
    assert.equal(legacyParent.fleetMode, 'normal');
    assert.equal(legacyParent.twinLeadId, undefined);
    assert.equal((await call('/api/leads/lead-legacy-teci-twin')).status, 404, 'legacy TECI hidden twin purged on load');

    // 2. Explicit POST /api/leads with TECI + fleetMode=twin is rejected with 400.
    const badCreate1 = await call('/api/leads', 'POST', { name: 'Bad TECI Twin', provider: 'teci', fleetMode: 'twin', workspace: stateDir });
    assert.equal(badCreate1.status, 400);
    assert.equal(badCreate1.json.error, TECI_TWIN_NOT_ALLOWED_ERROR);
    assert.equal(badCreate1.json.message, TECI_TWIN_NOT_ALLOWED_MESSAGE);

    const badCreate2 = await call('/api/leads', 'POST', { name: 'Bad TE TECI Twin', provider: 'te', model: 'teci-1', fleetMode: 'twin', workspace: stateDir });
    assert.equal(badCreate2.status, 400);
    assert.equal(badCreate2.json.error, TECI_TWIN_NOT_ALLOWED_ERROR);

    // 3. Implicit hub default fleetMode=twin allows creating a TECI lead cleanly clamped to normal (no twin spawned).
    const okTeci = await call('/api/leads', 'POST', { name: 'TECI Inherited', provider: 'teci', workspace: stateDir });
    assert.equal(okTeci.status, 201, JSON.stringify(okTeci.json));
    assert.equal(okTeci.json.lead.parallelism, 'normal');
    assert.equal(okTeci.json.lead.fleetMode, 'normal');
    const teciId = okTeci.json.lead.id;

    // Explicit PATCH fleetMode=twin on TECI lead is rejected with 400.
    const badPatch = await call(`/api/leads/${teciId}`, 'PATCH', { fleetMode: 'twin' });
    assert.equal(badPatch.status, 400);
    assert.equal(badPatch.json.error, TECI_TWIN_NOT_ALLOWED_ERROR);

    // Global settings switch to twin keeps TECI leads on normal.
    assert.equal((await call('/api/settings', 'POST', { fleetMode: 'twin' })).status, 200);
    assert.equal((await leadOf(teciId)).fleetMode, 'normal');

    // Sending a message to the TECI lead never spawns a twin.
    assert.equal((await call(`/api/leads/${teciId}/message`, 'POST', { text: 'Quick check' })).json.ok, true);
    await until('TECI turn finishes', async () => {
      const l = await leadOf(teciId);
      return idle(l) && l.messages.some((m) => m.role === 'user' && m.text === 'Quick check') && l;
    });
    assert.equal((await leadOf(teciId)).twinLeadId, undefined, 'TECI lead never spawns a twin');

    // 4. Frontier lead in Twin mode spawns a frontier twin; switching that lead to TECI tears down the twin and clamps to normal.
    const frontier = await call('/api/leads', 'POST', { name: 'Claude Twin Parent', provider: 'claude', fleetMode: 'twin', workspace: stateDir });
    assert.equal(frontier.status, 201);
    const fId = frontier.json.lead.id;
    await call(`/api/leads/${fId}/message`, 'POST', { text: 'Verify frontier twin lifecycle' });
    const withTwin = await until('frontier twin completes', async () => {
      const l = await leadOf(fId);
      return l?.twinCycle?.status === 'done' && l.twinLeadId && l;
    });
    const spawnedTwinId = withTwin.twinLeadId;
    assert.equal((await call(`/api/leads/${spawnedTwinId}`)).status, 200);

    // Forking a twin-mode frontier lead to TECI clamps inherited mode to normal, and explicit twin fork to TECI returns 400.
    const badFork = await call(`/api/leads/${fId}/fork`, 'POST', { provider: 'teci', fleetMode: 'twin' });
    assert.equal(badFork.status, 400);
    assert.equal(badFork.json.error, TECI_TWIN_NOT_ALLOWED_ERROR);

    const okFork = await call(`/api/leads/${fId}/fork`, 'POST', { provider: 'teci' });
    assert.equal(okFork.status, 201, JSON.stringify(okFork.json));
    assert.equal(okFork.json.lead.parallelism, 'normal');
    assert.equal(okFork.json.lead.twinLeadId, undefined);

    // Switching the frontier lead itself onto TECI removes its hidden twin and downgrades parallelism to normal.
    const switched = await call(`/api/leads/${fId}`, 'PATCH', { provider: 'teci' });
    assert.equal(switched.status, 200, JSON.stringify(switched.json));
    assert.equal(switched.json.lead.provider, 'teci');
    assert.equal(switched.json.lead.parallelism, 'normal');
    assert.equal(switched.json.lead.twinLeadId, undefined);
    assert.equal((await call(`/api/leads/${spawnedTwinId}`)).status, 404, 'hidden twin removed when parent switches to TECI');
  } finally {
    await harness.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('live-cli Twin under Quota Saver never offloads to TECI, never injects TECI prompts, and never mounts TECI MCP on the twin', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teh-twin-no-teci-mcp-'));
  const workDir = path.join(stateDir, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  let teciCalls = 0;
  const twinPrompts = [];
  const twinMcpHasTeci = [];

  const spawnImpl = (_cmd, args, spawnOpts = {}) => {
    const mcpPath = spawnOpts?.env?.TEHARNESS_MCP_CONFIG;
    const mcpDoc = mcpPath && fs.existsSync(mcpPath) ? JSON.parse(fs.readFileSync(mcpPath, 'utf8')) : null;
    const isTwinReadOnly = args.includes('plan') || mcpDoc?.mcpServers?.tesolo?.env?.TESOLO_MCP_MODE === 'READ';
    if (isTwinReadOnly && mcpDoc) {
      const names = [
        ...(mcpDoc?.stdio || []).map((s) => s?.name),
        ...Object.keys(mcpDoc?.mcpServers || {}),
      ];
      twinMcpHasTeci.push(names.includes('teci'));
    }
    const proc = new EventEmitter();
    proc.pid = Math.floor(300000 + Math.random() * 50000);
    proc.exitCode = null;
    proc.killed = false;
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.kill = () => { proc.killed = true; proc.exitCode = 0; setImmediate(() => { proc.emit('exit', 0, null); proc.emit('close', 0, null); }); };
    let buf = '';
    proc.stdin.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (const line of buf.split('\n')) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          const txt = parsed?.message?.content?.[0]?.text || '';
          if (isTwinReadOnly) twinPrompts.push(txt);
          buf = '';
          setImmediate(() => {
            proc.stdout.write(JSON.stringify({ event: 'init', conversation_id: isTwinReadOnly ? 'conv-t' : 'conv-l', init: { model: 'gemini-4-neon-high' } }) + '\n');
            proc.stdout.write(JSON.stringify({
              event: 'result',
              result: {
                status: 'SUCCESS',
                response: isTwinReadOnly ? 'TWIN: AGREE\nChecked directly on frontier.' : 'Lead finished.',
                usage: { input_tokens: 100, output_tokens: 20 },
              },
            }) + '\n');
            proc.exitCode = 0;
            proc.emit('exit', 0, null);
            proc.emit('close', 0, null);
          });
        } catch {}
      }
    });
    return proc;
  };

  const harness = createHarnessServer({
    host: '127.0.0.1', port: 0, stateDir, execMode: 'live-cli',
    readResources: healthyResources,
    detectCliOnPath: () => ({ installed: true }),
    spawnImpl,
  });
  const { url } = await harness.listen();
  const opToken = fs.readFileSync(path.join(stateDir, 'operator-token'), 'utf8').trim();
  const headers = { authorization: `Bearer ${opToken}`, 'content-type': 'application/json' };
  try {
    harness.apiClient.placeWorker = async () => {
      teciCalls += 1;
      return { ok: true, offload: true, fallback: false, escalateFrontier: false, output: 'TECI should never answer', usage: { total_tokens: 10 } };
    };
    await fetch(`${url}/api/telogins`, {
      method: 'POST', headers,
      body: JSON.stringify({ action: 'set_teci_api', enabled: true, apiKey: 'teci_test_key_1234567890' }),
    });
    await fetch(`${url}/api/activation`, {
      method: 'POST', headers,
      body: JSON.stringify({ preset: 'saver' }),
    });
    const spawned = await (await fetch(`${url}/api/leads`, {
      method: 'POST', headers,
      body: JSON.stringify({ name: 'Saver Twin Parent', provider: 'antigravity', model: 'gemini-4-neon', fleetMode: 'twin', mode: 'ACT', workspace: workDir }),
    })).json();
    const leadId = spawned.lead.id;
    await fetch(`${url}/api/leads/${leadId}/message`, {
      method: 'POST', headers,
      body: JSON.stringify({ text: 'Check the math invariant in scope', mode: 'ACT' }),
    });

    const deadline = Date.now() + 10000;
    let doneLead = null;
    while (Date.now() < deadline) {
      const st = await (await fetch(`${url}/api/state`, { headers })).json();
      const l = st.leads.find((x) => x.id === leadId);
      if (l?.twinCycle?.status === 'done') { doneLead = l; break; }
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.ok(doneLead, 'Twin cycle finished cleanly');
    assert.equal(doneLead.twinCycle.outcome, 'agree');
    assert.equal(teciCalls, 0, 'Twin work and check never invoked hosted TECI API');
    assert.ok(twinPrompts.length >= 2, 'Twin ran both work and check turns on frontier CLI');
    for (const p of twinPrompts) {
      assert.doesNotMatch(p, /TECI Quota-Saver MCP Tools|TECI API Offload/, 'Hidden twin prompt never injects TECI offload instructions');
    }
    assert.ok(twinMcpHasTeci.every((v) => v === false), 'Hidden twin MCP catalog never mounts TECI server');
  } finally {
    await harness.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
