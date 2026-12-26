#!/usr/bin/env node
/**
 * A lead on a GPU is named by what the server at its address says: the model, its context and its slots. No entry, no
 * setting and no default names a model that runs. A server that is started again with another model renames its leads,
 * and leads that an earlier version saved with the wrong entry are put right when the hub starts.
 *
 * Every hub has its own state folder, a played GPU runner and a stand-in model server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { cliProgram, onlyProgram } from './fixture-cli-programs.mjs';
import { cleanup, leadApi, openHub, tempDir, until } from './fixture-local-lead.mjs';
import { answersOf, modelServer } from './fixture-model-server.mjs';
import { readHarnessState } from './fixture-state-path.mjs';
import { loadTui } from './ui-vm.mjs';
import {
  GPU_EFFORTS, GPU_PROVIDER, createRunningGpus, entryFor, followServer, isGpuLead, isLocalEntry, localModelPorts, namedByServer,
  repairGpuLead,
} from '../server/lib/running-gpus.mjs';
import { describeModelServer } from '../server/lib/model-server.mjs';
import { invokeInstanceRunner, normalizeLeadModelInstance } from '../server/lib/model-instances.mjs';

process.env.TEHARNESS_MANAGED_RUNNER = '/nonexistent/te-instance-manager';
process.env.TEHARNESS_LOCAL_MODEL_PORTS = 'off';

// Two entries for one server. The first has the name of a model that ran there some time ago.
const OLD = { id: 'old-model-1', label: 'Old Model 1', model: 'old-model-1', models: ['old-model-1', 'qwen4-35b-stale'] };
const NEW = { id: 'muse-entry', label: 'My Glimmer', model: 'muse-glimmer-1.5-30b', models: ['muse-glimmer-1.5-30b'] };
const GLIMMER = 'Muse-Glimmer-1.5-30B';
const BY_HAND = { 'x-teharness-client': 'terminal' };

const entry = ({ id, label, model, models }, baseUrl) => ({
  action: 'add_custom_provider', id, kind: 'api-key', label, preset: 'local', protocol: 'openai', baseUrl, model, models,
});

/** A folder with the desktop's GPU: a model server, and a runner that reports what the GPU was started with. */
async function gpu(t, kind, { desktop = {}, entries = [OLD, NEW] } = {}) {
  const dir = tempDir(t, 'gpu');
  const workspace = path.join(dir, 'work');
  const stateDir = path.join(dir, 'state');
  for (const folder of [workspace, stateDir]) fs.mkdirSync(folder);
  const server = await modelServer(kind);
  cleanup(t, server.close);
  const report = path.join(dir, 'report.json');
  fs.writeFileSync(report, JSON.stringify({ ok: true, desktop: { active: true, healthy: true, ...desktop }, slots: {} }));
  const runner = path.join(dir, 'runner.mjs');
  fs.writeFileSync(runner, `#!${process.execPath}\nimport fs from 'node:fs';\nconsole.log(process.argv[2] === 'status' ? fs.readFileSync(${JSON.stringify(report)}, 'utf8') : '{"ok":true}');\n`, { mode: 0o700 });
  fs.writeFileSync(path.join(stateDir, 'instance-runner.json'), JSON.stringify({ command: runner, desktopBaseUrl: server.url }));
  return {
    dir, workspace, stateDir, server, entries,
    async open(options = {}) {
      const hub = await openHub(t, stateDir, workspace, options);
      for (const row of entries) {
        const added = await hub.api('/api/telogins', entry(row, server.url));
        assert.ok(added.status < 300, JSON.stringify(added.json));
      }
      return hub;
    },
  };
}

const state = async (hub) => (await hub.api('/api/state')).json;
const attach = async (hub, body) => {
  const { status, json } = await hub.api('/api/instances/attach', { slot: 0, ...body }, { headers: BY_HAND });
  assert.equal(status, 200, JSON.stringify(json).slice(0, 400));
  return json;
};
async function newLead(hub, workspace, body) {
  const { status, json } = await hub.api('/api/leads', { mode: 'ACT', workspace, ...body });
  assert.ok(status < 300, JSON.stringify(json).slice(0, 400));
  return leadApi(hub, json.lead.id);
}
/** What a person reads about this lead anywhere, without what the entries were called when they were written. */
const seen = (lead) => JSON.stringify(lead);
const names = (lead) => [lead.customProviderLabel, lead.modelLabel, lead.model];

// ── A lead on Claude is attached to the GPU that runs ────────────────────────────────────────────────────────────────

for (const [kind, { name, id, context, slots, request = id }] of Object.entries({
  glimmer: { name: GLIMMER, id: 'muse-glimmer-1.5-30b', context: 131072, slots: 8 },
  qwen: { name: 'Qwen4-35B-Community', id: 'qwen4-35b-community', context: 262144, slots: 4 },
  silent: { name: 'Unknown model', id: null, context: null, slots: null, request: OLD.model }, // what the person wrote down for this address
})) {
  test(`a Claude lead that is attached to a GPU gets the name, context and slots of its server: ${kind}`, async (t) => {
    // The runner's report and the first entry both name another model than the one that runs.
    const box = await gpu(t, kind, { desktop: { model_family: 'qwen4-35b-stale', model: 'qwen4-35b-stale' } });
    const program = cliProgram('claude');
    program.auto = (call) => call.says('The house is white.');
    const hub = await box.open(onlyProgram(program));
    const account = path.join(box.dir, 'account');
    fs.mkdirSync(account);
    await hub.api('/api/telogins', { action: 'update', id: 'acc-claude-local', enabled: true, profileDir: account });
    const lead = await newLead(hub, box.workspace, { name: 'Painter', provider: 'claude', effort: 'max' });
    await lead.send('Paint the house.');
    await lead.idle();

    const { summary } = await attach(hub, { leadAction: 'bind', leadId: lead.id });
    assert.equal(summary, `Attached Painter to ${name} on Desktop`);
    const view = await lead.view();
    assert.deepEqual(names(view), ['TE Instance Manager', name, id]);
    assert.deepEqual(view.modelEfforts, [...GPU_EFFORTS]);
    assert.equal(view.effort, 'xhigh', 'the highest effort goes over as the highest one here');
    assert.equal(view.accountLabel, 'Desktop');
    if (context) assert.equal(view.modelInstance.perInstanceCtx, context);
    if (slots) assert.equal(view.modelInstance.instanceSlots, slots);
    assert.equal(view.customProviderId, kind === 'glimmer' ? NEW.id : OLD.id, 'the entry for this address, so that an earlier version can run the lead too');

    // The next message goes on with the conversation, under the ID that the server knows, and is called by its name.
    let answer;
    box.server.reply = (res) => { answer = res; };
    await lead.send('And the door?');
    await until(() => answer, 'the request');
    const working = await until(async () => { const now = await lead.view(); return now.messages.at(-1).streaming ? now : null; }, 'the reply');
    assert.equal(working.messages.at(-1).statusLine, `Running ${name}…`);
    answer.writeHead(200, { 'content-type': 'text/event-stream' });
    answer.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'Which door?' } }] })}\n\n`);
    await until(async () => (await lead.view()).messages.at(-1).statusLine === `${name} is thinking…`, 'the thinking line');
    answer.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'The door is red.' } }] })}\n\n`);
    answer.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\n`);
    answer.end('data: [DONE]\n\n');
    await lead.idle();
    const sent = box.server.requests.at(-1);
    assert.equal(sent.model, request);
    assert.ok(JSON.stringify(sent.messages).includes('The house is white.'), 'the conversation goes along');

    const done = await lead.view();
    const reply = done.messages.findLast((message) => message.role === 'assistant');
    assert.equal(reply.text, 'The door is red.');
    assert.deepEqual([reply.providerLabel, reply.modelLabel, reply.routeBadge, reply.contract.placement],
      ['TE Instance Manager', name, `${name} · Desktop`, `Live · ${name}`]);
    assert.ok(done.messages.some((message) => message.kind === 'handoff' && message.text === `Switched lead → TE Instance Manager · ${name} (context handed off)`),
      JSON.stringify(done.messages.filter((message) => message.kind === 'handoff')));
    assert.doesNotMatch(seen(done), /Old Model 1|qwen4-35b-stale/, 'nothing about this lead has the name of another model');
  });
}

test('every way to attach in the terminal gives the model that runs, whatever the picker had saved', async (t) => {
  const box = await gpu(t, 'glimmer', { desktop: { model: 'qwen4-35b-stale', model_family: 'qwen4-35b' } });
  const hub = await box.open(onlyProgram(cliProgram('claude')));
  const tui = loadTui({ fetch: (url, init) => fetch(hub.url + String(url).replace(/^https?:\/\/[^/]+/, ''), { ...init, headers: { ...init?.headers, ...BY_HAND } }) });
  const refresh = async () => tui.applyHubState(await state(hub));
  const onlyLead = async (name) => {
    await refresh();
    const found = (await state(hub)).leads.filter((lead) => lead.name === name);
    assert.equal(found.length, 1, name);
    return found[0];
  };
  const right = async (name, how) => {
    const lead = await onlyLead(name);
    assert.deepEqual([lead.modelLabel, lead.model, lead.accountLabel, lead.modelInstance?.perInstanceCtx, lead.modelInstance?.detached || false],
      [GLIMMER, 'muse-glimmer-1.5-30b', 'Desktop', 131072, false], how);
    assert.doesNotMatch(seen(lead), /Old Model|qwen/i, how);
    await leadApi(hub, lead.id).send('Say something.');
    await leadApi(hub, lead.id).idle();
    assert.equal(box.server.requests.at(-1).model, 'muse-glimmer-1.5-30b', how);
  };
  // What the Instance Manager hands back. An older one names the model that the person used there some time ago.
  const picked = { ok: true, shareDesktop: true, instance: { target: 'desktop', slot: 0, model: 'qwen4-35b-stale', model_family: 'qwen4-35b', preset_id: 'desktop-balanced' } };

  await newLead(hub, box.workspace, { name: 'From Claude', provider: 'claude' });
  const claude = await onlyLead('From Claude');
  Object.assign(tui.ui, { activeLeadId: claude.id, connected: true });
  const viaModel = tui.ensureInstancesView();
  viaModel.spawnIntent = { leadAction: 'bind', leadId: claude.id, name: claude.name, source: 'model-modal' };
  await tui.connectSharedPick(viaModel, picked, 'bind', claude);
  await right('From Claude', '/model, then the embedded Instance Manager');

  const viaNew = tui.ensureInstancesView();
  viaNew.spawnIntent = { leadAction: 'spawn', name: 'From New', mode: 'ACT', effort: 'high', workspace: box.workspace, source: 'spawn-modal' };
  await tui.connectSharedPick(viaNew, picked, 'spawn', claude);
  await right('From New', '+ New, then the embedded Instance Manager');

  const tab = tui.ensureInstancesView();
  tab.spawnIntent = { leadAction: 'spawn', name: 'From Tab', workspace: box.workspace };
  tab.desktopPool = (await hub.api('/api/instances/pool')).json.desktop;
  await tui.attachInstancesView(0, { leadAction: 'spawn' });
  await right('From Tab', 'the built-in Instances tab');

  await newLead(hub, box.workspace, { name: 'From Entry', provider: 'custom', customProviderId: OLD.id });
  await right('From Entry', 'an entry that was added for another model');

  await newLead(hub, box.workspace, { name: 'Switched', provider: 'claude' });
  const switched = await onlyLead('Switched');
  await hub.api(`/api/leads/${switched.id}`, { provider: 'custom', customProviderId: OLD.id }, { method: 'PATCH', headers: BY_HAND });
  await right('Switched', 'a switch to that entry');
});

test('attaching while the server does not answer never brings in another model', async (t) => {
  const box = await gpu(t, 'glimmer', { entries: [], desktop: { healthy: false } });
  const hub = await box.open();
  await box.server.stop();
  const { status, json } = await hub.api('/api/instances/attach', { slot: 0, leadAction: 'spawn', leadName: 'Early', workspace: box.workspace }, { headers: BY_HAND });
  if (status !== 200) return void assert.match(json.error, /not|cannot/i);
  const early = (await state(hub)).leads.find((lead) => lead.id === json.leadId);
  assert.equal(early.modelLabel, 'Unknown model');
  await box.server.start();
  await sleep(3100); // a server that was away is asked again after three seconds
  await leadApi(hub, early.id).send('Say something.');
  await leadApi(hub, early.id).idle();
  assert.equal((await leadApi(hub, early.id).view()).modelLabel, GLIMMER, 'the name comes with the first answer of the server');
});

test('all leads on one server say the same, whichever entry they came through, and both entries are one row', async (t) => {
  const box = await gpu(t, 'glimmer');
  const hub = await box.open();
  const leads = [];
  for (const row of [OLD, NEW]) leads.push(await newLead(hub, box.workspace, { name: row.id, provider: 'custom', customProviderId: row.id, model: row.model, effort: 'off' }));
  leads.push(leadApi(hub, (await attach(hub, { leadAction: 'spawn', leadName: 'attached' })).leadId));
  const views = await Promise.all(leads.map((lead) => lead.view()));
  for (const view of views) {
    assert.deepEqual(names(view), ['TE Instance Manager', GLIMMER, 'muse-glimmer-1.5-30b'], view.name);
    assert.deepEqual([view.modelInstance.target, view.modelInstance.instanceSlots, view.modelInstance.perInstanceCtx], ['desktop', 8, 131072], view.name);
    assert.deepEqual([view.accountLabel, view.modelShort], ['Desktop', GLIMMER], view.name);
  }
  assert.equal(views[0].effort, 'off', 'an effort that the model knows is kept');

  const { customProviders } = await state(hub);
  assert.deepEqual(customProviders.map(({ id, label, sameAs, written }) => [id, label, sameAs, written.label]),
    [[OLD.id, GLIMMER, NEW.id, OLD.label], [NEW.id, GLIMMER, undefined, NEW.label]]);
  const saved = JSON.parse(fs.readFileSync(path.join(box.stateDir, 'telogins-local.json'), 'utf8')).customProviders;
  assert.deepEqual(saved.map(({ id, label, model, models }) => ({ id, label, model, models })), [OLD, NEW], 'the file keeps what the person wrote');

  // The row is one switch. Removing it takes one entry, and the other one stands for the server from then on.
  await hub.api('/api/telogins', { action: 'toggle_custom_provider', id: NEW.id, enabled: false });
  assert.deepEqual((await state(hub)).customProviders.map((row) => row.enabled), [false, false]);
  await hub.api('/api/telogins', { action: 'toggle_custom_provider', id: NEW.id, enabled: true });
  await hub.api('/api/telogins', { action: 'remove_custom_provider', id: NEW.id });
  assert.deepEqual((await state(hub)).customProviders.map(({ id, label, sameAs }) => [id, label, sameAs]), [[OLD.id, GLIMMER, undefined]]);
  assert.deepEqual(names(await leads[1].view()), ['TE Instance Manager', GLIMMER, 'muse-glimmer-1.5-30b'], 'a lead needs no entry');
  await leads[1].send('Are you there?');
  await leads[1].idle();
  assert.equal((await leads[1].rows()).at(-1).text, 'Done.');
});

test('a server that runs another model later renames its leads, says so once, and nobody has to do anything', async (t) => {
  const box = await gpu(t, 'glimmer');
  const hub = await box.open({ modelServerIntervalMs: 100 });
  const lead = await newLead(hub, box.workspace, { name: 'Long talk', provider: 'custom', customProviderId: NEW.id, model: NEW.model });
  await lead.send('Hello.');
  await lead.idle();
  const window = new AbortController();
  cleanup(t, () => window.abort());
  void fetch(`${hub.url}/api/events`, { signal: window.signal }).then(async (res) => { for await (const chunk of res.body) void chunk; }).catch(() => {});

  box.server.answers = answersOf('qwen');
  const renamed = await until(async () => { const view = await lead.view(); return view.modelLabel === 'Qwen4-35B-Community' ? view : null; }, 'the new name');
  assert.deepEqual([renamed.model, renamed.modelInstance.perInstanceCtx, renamed.modelInstance.instanceSlots], ['qwen4-35b-community', 262144, 4]);
  assert.deepEqual(renamed.messages.filter((message) => message.kind === 'gpu-model').map((message) => message.text),
    [`Desktop now runs Qwen4-35B-Community. Before it was ${GLIMMER}. This lead goes on with it.`]);
  assert.equal((await state(hub)).customProviders[0].label, 'Qwen4-35B-Community');
  await lead.send('And now?');
  await lead.idle();
  const request = box.server.requests.at(-1);
  assert.equal(request.model, 'qwen4-35b-community');
  assert.equal(JSON.stringify(request.messages).includes('now runs'), false, 'the line is for the person, not for the model');
  const answers = (await lead.rows()).filter((row) => row.role === 'assistant');
  assert.deepEqual(answers.map((row) => row.modelLabel), [GLIMMER, 'Qwen4-35B-Community'], 'an old answer keeps the name of the model that wrote it');

  // A server that is away for a moment is still the same server.
  box.server.answers = answersOf('away');
  const { length } = box.server.asked;
  await until(() => box.server.asked.length > length + 4, 'more questions');
  const away = await lead.view();
  assert.equal(away.modelLabel, 'Qwen4-35B-Community');
  assert.equal(away.messages.filter((message) => message.kind === 'gpu-model').length, 1);
});

// ── Leads that an earlier version saved ──────────────────────────────────────────────────────────────────────────────

/** A hub's state as the release before this one wrote it: the first local entry named every attached lead. */
function asBefore(stateDir, id, url, change = () => {}) {
  const file = path.join(stateDir, 'harness-state.json');
  const saved = readHarnessState(stateDir);
  const lead = saved.leads.find((row) => row.id === id);
  Object.assign(lead, {
    customProviderId: OLD.id, customProviderLabel: OLD.label, modelLabel: OLD.label, modelShort: OLD.label, effort: 'max',
    accountLabel: 'Custom Agent', model: 'muse-glimmer-1.5-30b',
    modelInstance: { target: 'desktop', slot: null, endpointUrl: url, modelFamily: 'muse-glimmer-1.5', model: 'muse-glimmer-1.5-30b', instanceSlots: 8,
      perInstanceCtx: 131072, slots: 8, ctx: 1048576, maxConcurrentSubagents: 3, depth: '1', attached: true },
    workers: [{ id: 'w1', name: 'frontier-custom', status: 'done', provider: 'custom', model: 'muse-glimmer-1.5-30b', modelLabel: OLD.label,
      logs: [`[t(x)] Bypassed (direct custom provider) — running directly on ${OLD.label}.`, `[local-model] Calling local model "${OLD.label}" (muse-glimmer-1.5-30b)…`, `I looked at ${OLD.label}.`] },
      { id: 'w0', name: 'frontier-custom', status: 'done', provider: 'custom', model: 'qwen4-35b-stale', modelLabel: OLD.label, logs: [] }],
  });
  lead.messages.push(
    { id: 'm_s1', role: 'system', kind: 'handoff', text: `Switched lead → ${OLD.label} · ${GLIMMER} (context handed off)`, fromProvider: 'claude', toProvider: `custom:${OLD.id}`, model: 'muse-glimmer-1.5-30b' },
    { id: 'm_u2', role: 'user', text: 'What did Old Model 1 say?' },
    { id: 'm_a2', role: 'assistant', text: 'Old Model 1 said nothing.', provider: 'custom', customProviderId: OLD.id, providerLabel: OLD.label, model: OLD.label,
      modelId: 'muse-glimmer-1.5-30b', modelLabel: OLD.label, modelShort: OLD.label, routeBadge: `${OLD.label} · local-model`, steps: [{ label: `Execute on ${OLD.label}`, status: 'done', detail: `${OLD.label} (local-model)` }],
      contract: { ok: true, placement: `Live · ${OLD.label}` } },
  );
  change(lead);
  fs.writeFileSync(file, JSON.stringify(saved, null, 2));
  return structuredClone(lead.messages.filter((message) => ['user', 'assistant'].includes(message.role)).map((message) => message.text));
}

test('leads that were saved under the wrong entry are right again when the hub starts, with their conversation', async (t) => {
  const box = await gpu(t, 'glimmer');
  const first = await box.open();
  const lead = await newLead(first, box.workspace, { name: 'Painter', provider: 'custom', customProviderId: NEW.id, model: NEW.model });
  await lead.send('Remember the number 41.');
  await lead.idle();
  await first.close();
  const said = asBefore(box.stateDir, lead.id, box.server.url);
  const written = () => JSON.parse(fs.readFileSync(path.join(box.stateDir, 'telogins-local.json'), 'utf8')).customProviders;
  const entries = written();

  const hub = await openHub(t, box.stateDir, box.workspace);
  const again = leadApi(hub, lead.id);
  const view = await again.view();
  assert.deepEqual(names(view), ['TE Instance Manager', GLIMMER, 'muse-glimmer-1.5-30b'], 'in the first state that a window gets');
  assert.deepEqual([view.customProviderId, view.modelShort, view.effort, view.accountLabel], [NEW.id, GLIMMER, 'xhigh', 'Desktop']);
  assert.equal(view.modelInstance.maxConcurrentSubagents, 3, 'the person set this');
  assert.deepEqual(view.messages.filter((message) => ['user', 'assistant'].includes(message.role)).map((message) => message.text), said, 'nobody\'s words are changed');
  const reply = view.messages.find((message) => message.id === 'm_a2');
  assert.deepEqual([reply.providerLabel, reply.model, reply.modelLabel, reply.routeBadge, reply.steps[0].label, reply.steps[0].detail, reply.contract.placement, reply.customProviderId],
    [NEW.label, NEW.label, NEW.label, NEW.label, `Execute on ${NEW.label}`, `${NEW.label} (local-model)`, `Live · ${NEW.label}`, NEW.id], 'as the right entry would have named it then');
  assert.equal(view.messages.find((message) => message.id === 'm_s1').text, `Switched lead → TE Instance Manager · ${GLIMMER} (context handed off)`);
  assert.deepEqual(view.workers.map((worker) => worker.modelLabel), [NEW.label, OLD.label], 'what another model did keeps its name');
  assert.deepEqual(view.workers[0].logs, [`[t(x)] Bypassed (direct custom provider) — running directly on ${NEW.label}.`, `[local-model] Calling local model "${NEW.label}" (muse-glimmer-1.5-30b)…`, `I looked at ${OLD.label}.`]);
  assert.deepEqual(written(), entries, 'the entries of the person are not touched');

  await again.send('Which number?');
  await again.idle();
  const request = box.server.requests.at(-1);
  assert.equal(request.model, 'muse-glimmer-1.5-30b');
  assert.ok(JSON.stringify(request.messages).includes('Remember the number 41.'), 'the conversation goes on');
});

test('a lead in the middle of its turn goes on after the start that corrects it, on the same model', async (t) => {
  const box = await gpu(t, 'glimmer');
  const first = await box.open();
  const lead = await newLead(first, box.workspace, { name: 'Roofer', provider: 'custom', customProviderId: NEW.id, model: NEW.model });
  await lead.send('Remember the number 41.');
  await lead.idle();
  const held = [];
  box.server.reply = (res) => { held.push(res); };
  await lead.send('Count the houses.');
  await until(() => held.length, 'the request before the restart');
  await until(() => lead.saved()?.inflight, 'the turn on disk');
  await first.close();
  asBefore(box.stateDir, lead.id, box.server.url, (saved) => {
    const { route } = saved.inflight ?? saved.queue[0];
    assert.equal(route.customProviderId, NEW.id);
    route.customProviderId = OLD.id;
  });

  box.server.reply = 'There are 7 houses.';
  const hub = await openHub(t, box.stateDir, box.workspace);
  const again = leadApi(hub, lead.id);
  await until(async () => (await again.rows()).at(-1).text.includes('There are 7 houses.'), 'the answer after the restart');
  const request = box.server.requests.at(-1);
  assert.equal(request.model, 'muse-glimmer-1.5-30b');
  for (const text of ['Remember the number 41.', 'Count the houses.']) assert.ok(JSON.stringify(request.messages).includes(text), text);
  const view = await again.idle();
  assert.deepEqual([...names(view), view.customProviderId], ['TE Instance Manager', GLIMMER, 'muse-glimmer-1.5-30b', NEW.id]);
  const reply = (await again.rows()).at(-1);
  assert.deepEqual([reply.providerLabel, reply.modelLabel, reply.customProviderId], ['TE Instance Manager', GLIMMER, NEW.id]);
});

test('a lead without a connection record gets one, and its server alone says what it runs', async (t) => {
  const box = await gpu(t, 'glimmer');
  const first = await box.open();
  const lead = await newLead(first, box.workspace, { name: 'Early lead', provider: 'custom', customProviderId: NEW.id, model: NEW.model });
  await first.close();
  asBefore(box.stateDir, lead.id, box.server.url, (saved) => { delete saved.modelInstance; saved.customProviderId = NEW.id; });
  box.server.answers = answersOf('qwen');
  const hub = await openHub(t, box.stateDir, box.workspace);
  const view = await leadApi(hub, lead.id).view();
  assert.deepEqual(names(view), ['TE Instance Manager', 'Qwen4-35B-Community', 'qwen4-35b-community']);
  assert.deepEqual([view.modelInstance.target, view.modelInstance.instanceSlots, view.modelInstance.perInstanceCtx], ['desktop', 4, 262144]);
});

test('a copy, a switch by hand and a chat that is opened again say the same', async (t) => {
  const box = await gpu(t, 'glimmer');
  const program = cliProgram('claude');
  program.auto = (call) => call.says('Hello.');
  const hub = await box.open(onlyProgram(program));
  const lead = await newLead(hub, box.workspace, { name: 'First', provider: 'custom', customProviderId: OLD.id, model: OLD.model });
  await lead.send('Hello.');
  await lead.idle();
  const same = (view, what) => {
    assert.deepEqual([view.customProviderLabel, view.modelLabel, view.model], ['TE Instance Manager', GLIMMER, 'muse-glimmer-1.5-30b'], what);
    assert.deepEqual([view.modelInstance.target, view.modelInstance.instanceSlots, view.modelInstance.perInstanceCtx], ['desktop', 8, 131072], what);
  };
  const works = async (api, what) => {
    await api.send('Are you there?');
    await api.idle();
    assert.equal(box.server.requests.at(-1).model, 'muse-glimmer-1.5-30b', what);
    assert.equal((await api.rows()).at(-1).text, 'Done.', what);
  };

  const forked = await hub.api(`/api/leads/${lead.id}/fork`, { name: 'Copy' });
  assert.ok(forked.status < 300, JSON.stringify(forked.json).slice(0, 300));
  const copy = leadApi(hub, forked.json.lead.id);
  same(await copy.view(), 'the copy');
  await works(copy, 'the copy');

  const claude = await newLead(hub, box.workspace, { name: 'Second', provider: 'claude' });
  const switched = await hub.api(`/api/leads/${claude.id}`, { provider: 'custom', customProviderId: OLD.id, model: OLD.model }, { method: 'PATCH' });
  assert.ok(switched.status < 300, JSON.stringify(switched.json).slice(0, 300));
  same(await claude.view(), 'the lead that was switched');
  await works(claude, 'the lead that was switched');

  const closed = await hub.api(`/api/leads/${lead.id}`, undefined, { method: 'DELETE' });
  assert.ok(closed.status < 300, JSON.stringify(closed.json).slice(0, 300));
  const { json: { chats } } = await hub.api('/api/archived-leads');
  assert.doesNotMatch(JSON.stringify(chats), /Old Model 1/);
  const resumed = await hub.api(`/api/archived-leads/${lead.id}/resume`, {});
  assert.ok(resumed.status < 300, JSON.stringify(resumed.json).slice(0, 300));
  const back = leadApi(hub, resumed.json.lead.id);
  same(await back.view(), 'the chat that was opened again');
  await works(back, 'the chat that was opened again');
});

test('a lead that came through an entry stays connected when its session ends, one that was attached gives its slot back', async (t) => {
  const box = await gpu(t, 'glimmer');
  const hub = await box.open();
  const lead = await newLead(hub, box.workspace, { name: 'Through an entry', provider: 'custom', customProviderId: NEW.id, model: NEW.model });
  const attached = leadApi(hub, (await attach(hub, { leadAction: 'spawn', leadName: 'Attached' })).lead.id);
  for (const api of [lead, attached]) {
    await api.send('Hello.');
    await api.idle();
    assert.equal((await hub.api(`/api/leads/${api.id}/end`, {})).status, 200);
    await api.send('And now?');
    await api.idle();
  }
  assert.equal((await lead.rows()).at(-1).text, 'Done.');
  assert.deepEqual(names(await lead.view()), ['TE Instance Manager', GLIMMER, 'muse-glimmer-1.5-30b']);
  assert.match((await attached.rows()).at(-1).text, /This GPU is disconnected\. Open Instance Manager/);

  // A copy of a lead without a GPU waits for one too, and takes no slot.
  const { status, json } = await hub.api(`/api/leads/${attached.id}/fork`, { name: 'Copy' });
  assert.equal(status, 201, JSON.stringify(json).slice(0, 300));
  assert.equal(json.lead.modelInstance.detached, true);
  assert.equal(json.lead.accountLabel, 'No GPU');
  assert.equal((await hub.api('/api/instances/pool?includeRentals=0')).json.desktop.boundCount, 1);
});

test('a lead that came through an entry follows it: another address, switched off, removed', async (t) => {
  const box = await gpu(t, 'glimmer', { entries: [NEW] });
  const hub = await box.open();
  const lead = await newLead(hub, box.workspace, { name: 'Painter', provider: 'custom', customProviderId: NEW.id, model: NEW.model });
  const change = async (body) => {
    const { status, json } = await hub.api('/api/telogins', { id: NEW.id, ...body });
    assert.ok(status < 300, JSON.stringify(json).slice(0, 300));
  };
  const answer = async (text) => {
    await lead.send(text);
    await lead.idle();
    return (await lead.rows()).at(-1).text;
  };
  const other = await modelServer('qwen');
  cleanup(t, other.close);
  await change(entry(NEW, other.url));
  await until(async () => (await lead.view()).modelLabel === 'Qwen4-35B-Community', 'the model at the new address');
  assert.equal(await answer('Hello.'), 'Done.');
  assert.deepEqual([box.server.requests.length, other.requests.map((request) => request.model)], [0, ['qwen4-35b-community']]);
  const { place, target, instanceSlots } = (await lead.view()).modelInstance;
  assert.deepEqual([place, target, instanceSlots], ['This computer', 'server', 4]);

  await change({ action: 'toggle_custom_provider', enabled: false });
  assert.match(await answer('Are you there?'), /Local model disabled:\*\* Enable \*\*Qwen4-35B-Community\*\* in Local TELogins/);
  await change({ action: 'toggle_custom_provider', enabled: true });
  assert.equal(await answer('And now?'), 'Done.');
  await change({ action: 'remove_custom_provider' });
  assert.match(await answer('Still there?'), /This GPU is disconnected/);
  assert.equal(other.requests.length, 2);
});

test('the hub starts at once when a model server does not answer, and names the lead by its own model', async (t) => {
  const box = await gpu(t, 'glimmer');
  const first = await box.open();
  const lead = await newLead(first, box.workspace, { name: 'Painter', provider: 'custom', customProviderId: NEW.id, model: NEW.model });
  await first.close();
  asBefore(box.stateDir, lead.id, box.server.url);
  box.server.slowMs = { '/health': 4000, '/v1/models': 4000 };
  const started = performance.now();
  const hub = await openHub(t, box.stateDir, box.workspace);
  const view = await leadApi(hub, lead.id).view();
  assert.ok(performance.now() - started < 8000);
  assert.doesNotMatch(view.modelLabel, /Old/);
  assert.match(view.modelLabel, /Glimmer/);
  await until(async () => (await leadApi(hub, lead.id).view()).modelLabel === GLIMMER, 'the name from the server');
});

// ── Lists ────────────────────────────────────────────────────────────────────────────────────────────────────────────

test('/model and the new-lead form offer Instance Manager by its own name: never a local model, running or saved', async (t) => {
  const box = await gpu(t, 'glimmer');
  const hub = await box.open();
  await hub.api('/api/telogins', { action: 'add_custom_provider', id: 'own-server', kind: 'api-key', label: 'Own Server', protocol: 'openai', baseUrl: 'http://127.0.0.1:9/v1', model: 'own-1', preset: 'local' });
  await hub.api('/api/telogins', { action: 'add_custom_provider', id: 'far-api', kind: 'api-key', label: 'Far API', protocol: 'openai', baseUrl: 'https://models.example/v1', model: 'far-1' });
  const lead = await newLead(hub, box.workspace, { name: 'Painter', provider: 'custom', customProviderId: OLD.id, model: OLD.model });
  const { json } = await hub.api('/api/instances/running');
  assert.deepEqual(json.running.map(({ kind, place, name, line, slots, used }) => [kind, place, name, line, slots, used]), [['desktop', 'Desktop', GLIMMER, '6/8 slots', 8, 6]]);

  const shown = await state(hub);
  const tui = loadTui({ fetch: async (url) => ({ ok: true, status: 200, headers: new Map(), json: async () => (String(url).includes('/api/instances/running') ? json : {}) }) });
  tui.applyHubState(shown);
  Object.assign(tui.ui, { activeLeadId: lead.id, connected: true });
  const screen = () => tui.stripAnsi(tui.buildFrame(150, 46).join('\n'));
  assert.match(screen(), new RegExp(`TE Instance Manager`), 'the header has the provider');
  assert.match(screen(), new RegExp(`${GLIMMER} ▾`), 'and the model');
  await tui.handleSlashCommand('/model');
  await until(() => tui.ui.runningGpus, 'the running GPUs');
  const { items } = tui.getAllModelPickerItems();
  assert.deepEqual([...items].filter((item) => ['te', 'custom'].includes(item.provider) && item.modelId !== 'orch').map((item) => [item.label, item.note, item.isCurrent]),
    [['TE Instance Manager', '1 GPU on · 6/8 slots', true], ['Far API · far-1', undefined, false]], 'an API elsewhere keeps its row');
  const popup = screen().split('\n').map((line) => line.split('│').slice(1, -1).join('│'));
  assert.ok(popup.some((line) => /TE Instance Manager\s+1 GPU on · 6\/8 slots\s+✓ Active/.test(line)), popup.join('\n'));
  for (const item of items) assert.doesNotMatch(`${item.label} ${item.short} ${item.note ?? ''}`, /Muse|Glimmer|Qwen|Old Model|Own Server|own-1|127\.0\.0\.1/);
  tui.ui.modal = null;
  assert.match(screen(), /GPU Instance Manager · Muse/, 'the line above the message box says where the model runs');
  const vendors = [...tui.getSpawnVendorsForComputer({ id: 'local' })];
  assert.deepEqual(vendors.filter((vendor) => vendor.isCustom).map((vendor) => vendor.label), ['Far API']);
  assert.ok(vendors.find((vendor) => vendor.key === 'te').models.some((model) => model.label === 'TE Instance Manager · 1 GPU on · 6/8 slots'));
});

test('the doctors have one row for the server, and a choice from before stands for it', async (t) => {
  const box = await gpu(t, 'glimmer');
  const hub = await box.open();
  await until(async () => (await state(hub)).customProviders[0].label === GLIMMER, 'the name');
  await hub.api('/api/doctor/doctors', { name: 'Night watch', checkCommand: 'true', targetId: `custom:${OLD.id}:${OLD.model}` });
  await hub.api('/api/doctor/policy', { targetId: `custom:${OLD.id}:${OLD.model}` });
  const { doctor } = await state(hub);
  const rows = doctor.availableTargets.filter((target) => target.kind === 'custom');
  assert.deepEqual(rows.map(({ id, label }) => [id, label]), [[`custom:${NEW.id}:${NEW.model}`, GLIMMER]]);
  const watch = doctor.doctors.find((row) => row.name === 'Night watch');
  assert.equal(watch.targetId, rows[0].id);
  assert.deepEqual([watch.resolvedRoute.label, watch.resolvedRoute.model], [GLIMMER, NEW.model]);
  assert.deepEqual([doctor.preferredCustomProviderId, doctor.preferredModel], [NEW.id, NEW.model]);
});

// ── The rules by themselves ──────────────────────────────────────────────────────────────────────────────────────────

const URL_A = 'http://127.0.0.1:7001/v1';
const saved = (id, url = URL_A, extra = {}) => ({ id, label: `Label ${id}`, model: `model-${id}`, models: [`model-${id}`], baseUrl: url, preset: 'local', kind: 'api-key', enabled: true, ...extra });
const says = (kind) => { const reading = describeModelServer(answersOf(kind)); return () => reading; };

test('entries take the name of the server, and one entry stands for each server', () => {
  const rows = namedByServer([saved('a'), saved('b', 'http://localhost:7001/v1/'), saved('c', 'http://127.0.0.1:7002/v1'), saved('d', 'https://api.example/v1', { preset: null })], (url) => (url.includes('7001') ? says('glimmer')() : null));
  assert.deepEqual(rows.map((row) => [row.id, row.label, row.model, row.sameAs]), [
    ['a', GLIMMER, 'muse-glimmer-1.5-30b', undefined], ['b', GLIMMER, 'muse-glimmer-1.5-30b', 'a'], ['c', 'Label c', 'model-c', undefined], ['d', 'Label d', 'model-d', undefined]]);
  assert.equal(entryFor('http://[::1]:7001', rows).id, 'a');
  assert.equal(entryFor('http://127.0.0.1:7003', rows), null);
  const paused = namedByServer([saved('a', URL_A, { enabled: false }), saved('b')], () => null);
  assert.deepEqual(paused.map((row) => row.sameAs), ['b', undefined], 'an entry that is on stands for one that is off');
  const several = namedByServer([saved('a')], says('ollama'));
  assert.equal(several[0].label, 'Label a', 'a server with several models does not name the entry');
  assert.ok(several[0].models.length > 1);
});

test('a lead follows its server, and keeps its connection object while nothing changes', () => {
  const lead = { provider: 'custom', customProviderId: 'a', model: 'model-a', effort: 'medium', modelInstance: normalizeLeadModelInstance({ target: 'desktop', endpointUrl: URL_A, model: 'model-a', quant: 'UD-IQ4_XS', instanceSlots: 2, ctx: 32768 }) };
  followServer(lead, says('glimmer')());
  const { modelInstance } = lead;
  assert.deepEqual([lead.modelLabel, modelInstance.model, modelInstance.modelFamily, modelInstance.perInstanceCtx, modelInstance.instanceSlots], [GLIMMER, 'muse-glimmer-1.5-30b', null, 131072, 8]);
  followServer(lead, says('glimmer')());
  assert.equal(lead.modelInstance, modelInstance);
  followServer(lead, says('gone')());
  assert.equal(lead.modelLabel, GLIMMER, 'no answer changes nothing');
  followServer(lead, says('silent')());
  assert.deepEqual([lead.model, lead.modelLabel, lead.modelInstance.quant], [null, 'Unknown model', null], 'nothing is made up for a server that does not say it');
});

test('a server that offers several models keeps the one that was chosen, and llama.cpp slots may share a context', () => {
  const [, chosen] = describeModelServer(answersOf('ollama')).models;
  const lead = { provider: 'custom', customProviderId: 'a', model: chosen.id, modelInstance: normalizeLeadModelInstance({ target: 'server', endpointUrl: URL_A, model: chosen.id }) };
  followServer(lead, says('ollama')());
  assert.equal(lead.model, chosen.id);
  const other = { ...lead, model: 'not-there', modelLabel: 'not-there' };
  followServer(other, says('ollama')());
  assert.equal(other.model, 'not-there', 'nobody moves a lead to another model');
  const shared = { provider: 'custom', model: 'x', modelInstance: normalizeLeadModelInstance({ target: 'desktop', endpointUrl: URL_A, model: 'x', instanceSlots: 4, ctx: 32768, perInstanceCtx: 8192 }) };
  followServer(shared, says('llamacpp')());
  assert.equal(shared.modelInstance.perInstanceCtx, 8192, 'the share of one lead, not the context of all');
});

test('which leads are on a GPU', () => {
  const entries = [saved('a'), saved('far', 'https://api.example/v1', { preset: null }), { id: 'cli', kind: 'custom-cli', command: 'x' }];
  const lead = (customProviderId, extra) => ({ provider: 'custom', customProviderId, ...extra });
  assert.deepEqual([lead('a'), lead(GPU_PROVIDER.id), lead('gone', { modelInstance: {}, customProviderLabel: GPU_PROVIDER.label }), lead('far', { modelInstance: {} }), lead('cli'), lead('gone'),
    lead('tools-enabled-managed', { modelInstance: {} }), { provider: 'claude', modelInstance: {} }].map((row) => isGpuLead(row, entries)), [true, true, true, false, false, false, false, false]);
  assert.deepEqual(entries.map(isLocalEntry), [true, false, false]);
  assert.deepEqual([localModelPorts({}).length > 3, localModelPorts({ NODE_TEST_CONTEXT: '1' }), localModelPorts({ TEHARNESS_LOCAL_MODEL_PORTS: 'off' }), localModelPorts({ TEHARNESS_LOCAL_MODEL_PORTS: '9000, 9001' })],
    [true, [], [], [9000, 9001]]);
});

test('a repair leaves a lead alone whose name is right, or whose model no entry has', () => {
  const entries = namedByServer([saved('a'), saved('b')], () => null);
  const right = { model: 'model-b', customProviderId: 'b', modelLabel: 'Label b', messages: [{ role: 'user', text: 'Label a' }] };
  const before = structuredClone(right);
  repairGpuLead(right, entries);
  assert.deepEqual(right, before);
  const own = { model: 'my-tune', customProviderId: 'a', modelLabel: 'My tune', messages: [] };
  repairGpuLead(own, entries);
  assert.deepEqual([own.customProviderId, own.modelLabel], ['a', 'My tune']);
});

test('the list asks usual ports, and shows only what is a model server', async (t) => {
  const { createModelServers } = await import('../server/lib/model-server.mjs');
  const [glimmer, ollama, strange] = await Promise.all(['glimmer-cached', 'ollama', 'strange'].map((kind) => modelServer(kind)));
  for (const server of [glimmer, ollama, strange]) t.after(server.close);
  const on = (server, model) => ({ id: model, modelInstance: { target: 'server', endpointUrl: server.url, model } });
  const gpus = createRunningGpus({ servers: createModelServers(), leads: () => [on(ollama, 'gpt-oss:20b')], entries: () => [], ports: [glimmer.port, ollama.port, strange.port, 1] });
  const rows = await gpus.list();
  assert.deepEqual(rows.filter((row) => row.engine === 'tesolo').map(({ name, line, place, ready }) => [name, line, place, ready]), [[GLIMMER, '8/8 slots · 3 waiting · 10 cached', 'This computer', true]]);
  const offered = rows.filter((row) => row.engine === 'ollama');
  assert.ok(offered.length > 1);
  assert.deepEqual(offered.map((row) => [row.model, row.attached]).find(([model]) => model === 'gpt-oss:20b'), ['gpt-oss:20b', 1]);
  assert.equal(rows.length, 1 + offered.length);
});

test('invokeInstanceRunner swallows stdin EPIPE when a runner exits before reading large stdin payloads', async (t) => {
  const dir = tempDir(t, 'runner-epipe');
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir);
  const runner = path.join(dir, 'fast-exit-runner.mjs');
  fs.writeFileSync(runner, `#!${process.execPath}\nconsole.log('{"ok":true}');\n`, { mode: 0o700 });
  fs.writeFileSync(path.join(stateDir, 'instance-runner.json'), JSON.stringify({ command: runner }));
  const hugePayload = JSON.stringify({ items: Array.from({ length: 400 }, (_, i) => ({ id: i, pad: 'x'.repeat(700) })) });
  const res = await invokeInstanceRunner(stateDir, ['preflight'], { stdinText: hugePayload, timeoutMs: 15_000 });
  assert.equal(res.ok, true, JSON.stringify(res));
});
