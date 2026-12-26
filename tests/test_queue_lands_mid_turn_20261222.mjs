#!/usr/bin/env node
/**
 * A message queued for a busy lead used to wait until the whole turn had ended. A lead that follows a goal works for
 * hours in one turn, so messages waited for hours. They now land in the running turn between two steps: after a tool
 * call has finished and before the next model request, without interrupting anything.
 *
 * Every hub test here uses its own hub, state folder and local model server. The model server answers only when the
 * test tells it to, so the tests know exactly at which step a message was queued and at which step it arrived.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { runTesoloTurn } from '../server/lib/tesolo-agent.mjs';
import { createPromptAuthSession, createPromptAuthVerifier } from '../server/lib/prompt-auth.mjs';
import { addModel, busyLead, cleanup, fixture, holds, leadApi, modelServer, openHub, sse, textChunks, toolChunks, until, userRows } from './fixture-local-lead.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('a message queued during a long turn reaches the model at the very next step and interrupts nothing', async (t) => {
  const { model, lead, second } = await busyLead(t);
  const sent = await lead.send('Use blue paint.');
  assert.equal(sent.queued, true);
  assert.equal((await lead.view()).queue.count, 1);

  second.runs('echo two', 'The second wall is next.');
  const third = await model.call(2);
  assert.equal(holds(third, 'Use blue paint.'), 1, 'the next model request holds the message');
  assert.equal(third.messages.filter((m) => m.role === 'tool').length, 2, 'both finished tool calls are still there');
  assert.equal(third.messages.at(-1).role, 'user', 'it is the newest thing the model reads');

  const during = await lead.view();
  assert.equal(during.status, 'working');
  assert.equal(during.queue.count, 0, 'the row left the queue list');
  third.runs('echo three', 'Blue it is.');
  (await model.call(3)).says('The house is blue.');
  await lead.idle();

  assert.equal(model.calls.length, 4, 'no extra turn was started for it');
  assert.equal(holds(model.calls[3], 'Use blue paint.'), 1, 'it is not repeated at later steps');
  const rows = await lead.rows();
  assert.deepEqual(rows.map((row) => row.role), ['user', 'assistant', 'user', 'assistant']);
  assert.equal(rows[2].text, 'Use blue paint.');
  assert.ok(Date.parse(rows[2].queuedAt) <= Date.parse(rows[2].at), 'the row keeps the time it was sent');
  assert.match(rows[1].text, /first wall/);
  assert.match(rows[1].text, /second wall/);
  assert.doesNotMatch(rows[1].text, /Blue it is/);
  assert.match(rows[3].text, /Blue it is/);
  assert.match(rows[3].text, /The house is blue/);
  assert.doesNotMatch(rows[3].text, /first wall/, 'the part below does not repeat the part above');
  assert.equal(rows[1].toolEvents.length, 2);
  assert.equal(rows[3].toolEvents.length, 1);
  assert.equal(rows.some((row) => row.streaming || row.turnFailed), false);
  assert.equal(lead.saved().inflight, undefined);
});

test('the queue line says when a message will land', async (t) => {
  const { model, lead, second } = await busyLead(t);
  assert.equal((await lead.send('Use blue paint.')).statusLine, 'after this step');
  assert.equal((await lead.view()).queue.previews[0].statusLine, 'after this step');
  second.says('Done.');
  (await model.call(2)).says('Repainted in blue.');
  await lead.idle();
});

test('several messages land together, in order, each with its time and where it came from', async (t) => {
  const { model, lead, second } = await busyLead(t);
  await lead.send('First: buy brushes.', {}, { 'x-teharness-client': 'terminal' });
  await lead.send('Second: this is the roof lead, the ladder is broken.', { origin: 'agent' });
  await lead.send('Third: stop at noon.', {}, { 'user-agent': 'relay-script/1.0' });
  second.runs('echo two');
  const third = await model.call(2);
  const block = third.users.at(-1);
  const places = ['First: buy brushes.', 'Second: this is the roof lead, the ladder is broken.', 'Third: stop at noon.'].map((text) => block.indexOf(text));
  assert.ok(places.every((place) => place > 0), block);
  assert.deepEqual([...places].sort((a, b) => a - b), places, 'the order is kept');
  assert.match(block, /3 new messages/);
  const today = new Date().toISOString().slice(0, 10);
  const heads = block.split('\n').filter((line) => line.startsWith('--- Message'));
  assert.equal(heads.length, 3);
  for (const head of heads) assert.ok(head.includes('UTC') && /\d{4}-\d\d-\d\d \d\d:\d\d/.test(head), `${head} (${today})`);
  assert.match(heads[0], /from the terminal/);
  assert.match(heads[1], /from another agent/);
  assert.match(heads[2], /relay-script/);
  third.says('Understood.');
  await lead.idle();
  const texts = (await lead.rows()).filter((row) => row.role === 'user').map((row) => row.text);
  assert.deepEqual(texts, ['Paint the house.', 'First: buy brushes.', 'Second: this is the roof lead, the ladder is broken.', 'Third: stop at noon.']);
});

test('what does not fit at one step lands at the next one', async (t) => {
  // The conversation is compacted at about 105,000 characters, and at most three quarters of that fill up at once.
  const { model, lead, second } = await busyLead(t, {
    prepare: (state) => { state.leads[0].modelInstance.ctx = 43_136; },
  });
  const names = ['alpha', 'beta', 'gamma', 'delta'];
  const counts = (call) => names.map((name) => holds(call, `${name} long relay`));
  for (const name of names) await lead.send(`${name} ${'long relay '.repeat(1_800)}`.trim());
  second.runs('echo two');
  const third = await model.call(2);
  assert.deepEqual(counts(third), [1, 1, 1, 0]);
  const { queue } = await lead.view();
  assert.equal(queue.count, 1);
  assert.equal(queue.previews[0].statusLine, 'after this step');
  third.runs('echo three');
  const fourth = await model.call(3);
  assert.deepEqual(counts(fourth), [1, 1, 1, 1]);
  fourth.says('All read.');
  await lead.idle();
  assert.equal(model.calls.length, 4);
});

test('a message for another mode waits for the turn to end, and so does what was sent after it', async (t) => {
  const { model, lead, second } = await busyLead(t);
  await lead.send('Only tell me what is left.', { mode: 'READ' });
  await lead.send('Then use blue paint.');
  assert.notEqual((await lead.view()).queue.previews[0].statusLine, 'after this step');
  second.runs('echo two');
  const third = await model.call(2);
  assert.equal(holds(third, 'Only tell me') + holds(third, 'blue paint'), 0);
  assert.equal((await lead.view()).queue.count, 2);
  third.says('The walls are done.');
  const fourth = await model.call(3);
  assert.equal(holds(fourth, 'Only tell me'), 1, 'it runs as a turn of its own, first');
  assert.equal(holds(fourth, 'blue paint'), 0);
  fourth.says('The roof is left.');
  (await model.call(4)).says('Blue.');
  await lead.idle();
  assert.equal(holds(model.calls[4], 'Then use blue paint.'), 1);
});

test('delayed messages, continuations and parked turns stay queued; a sent message passes them', async (t) => {
  const { model, hub, lead, second } = await busyLead(t);
  const inMemory = hub.live().leads.find((entry) => entry.id === lead.id);
  const later = Date.now() + 3_600_000;
  const base = { at: new Date().toISOString(), execMode: 'live-cli' };
  const opts = { mode: 'ACT', model: 'fixture-model', effort: inMemory.effort };
  inMemory.queue = [
    { ...base, id: 'q_parked', text: 'parked turn', opts, wait: { replyId: 'm_gone', userId: 'm_gone', resetsAt: later } },
    { ...base, id: 'q_goal', text: 'goal continuation', opts: { ...opts, messageRole: 'system' }, notBeforeMs: later },
    { ...base, id: 'q_resume', text: 'interrupted turn', opts, resumeFromMessageId: 'm_gone', attempt: 1, notBeforeMs: later },
    { ...base, id: 'q_delay', text: 'delayed message', opts: { ...opts, delayRun: { id: 'd1' } }, notBeforeMs: later },
  ];
  await lead.send('Use blue paint.');
  second.runs('echo two');
  const third = await model.call(2);
  assert.equal(holds(third, 'Use blue paint.'), 1);
  for (const text of ['parked turn', 'goal continuation', 'interrupted turn', 'delayed message']) assert.equal(holds(third, text), 0, text);
  assert.deepEqual(inMemory.queue.map((item) => item.id), ['q_parked', 'q_goal', 'q_resume', 'q_delay'], 'the rest stays, in order');
  inMemory.queue = [];
  third.says('Blue.');
  await lead.idle();
});

test('a steer goes in at once, never enters the queue, and is read before queued messages', async (t) => {
  const { model, lead, second } = await busyLead(t);
  await lead.send('Use blue paint.');
  const steer = await lead.send('Stop painting the door.', { busyAction: 'steer' });
  assert.equal(steer.queued, undefined);
  assert.equal((await lead.view()).queue.count, 1, 'only the queued message is in the queue');
  second.runs('echo two');
  const third = await model.call(2);
  const [steerAt, landedAt] = ['Stop painting the door.', 'Use blue paint.'].map((text) => third.users.findIndex((user) => user.includes(text)));
  assert.ok(steerAt > 0 && landedAt > steerAt, `${steerAt} ${landedAt}`);
  third.says('Fine.');
  await lead.idle();
  assert.equal(model.calls.length, 3);
});

test('a stop gives back a message the model has not read, and it starts the next turn', async (t) => {
  const { model, hub, lead, second } = await busyLead(t);
  await lead.send('Use blue paint.');
  second.runs('echo two');
  const third = await model.call(2);
  assert.equal(holds(third, 'Use blue paint.'), 1);
  const stopped = await hub.api(`/api/leads/${lead.id}/interrupt`, {});
  assert.equal(stopped.json.interrupted, true);
  const fourth = await model.call(3);
  assert.equal(holds(fourth, 'Use blue paint.'), 1, 'the next turn is about that message');
  assert.match(fourth.users.at(-1), /Use blue paint\.$/);
  fourth.says('Blue.');
  await lead.idle();
  assert.equal(userRows(await lead.rows(), 'Use blue paint.').length, 1);
});

test('a message the model has read stays in the conversation when the turn is stopped later', async (t) => {
  const { model, hub, lead, second } = await busyLead(t);
  await lead.send('Use blue paint.');
  second.runs('echo two');
  (await model.call(2)).runs('echo three');
  await model.call(3);
  await hub.api(`/api/leads/${lead.id}/interrupt`, {});
  await lead.idle();
  await sleep(200);
  assert.equal(model.calls.length, 4, 'it does not run a second time');
  assert.equal(userRows(await lead.rows(), 'Use blue paint.').length, 1);
});

test('when the model server refuses the request, the message goes back and is delivered once', async (t) => {
  const { model, lead, second } = await busyLead(t);
  await lead.send('Use blue paint.');
  second.runs('echo two');
  (await model.call(2)).fails(400, 'this request is not accepted');
  const fourth = await model.call(3);
  assert.equal(holds(fourth, 'Use blue paint.'), 1);
  fourth.says('Blue.');
  await lead.idle();
  assert.equal(userRows(await lead.rows(), 'Use blue paint.').length, 1);
});

test('a short outage of the model server does not double the message', async (t) => {
  const { model, lead, second } = await busyLead(t);
  await lead.send('Use blue paint.');
  second.runs('echo two');
  (await model.call(2)).fails(503, 'busy');
  const again = await model.call(3);
  assert.equal(holds(again, 'Use blue paint.'), 1);
  again.says('Blue.');
  await lead.idle();
  assert.equal(model.calls.length, 4);
  assert.equal(userRows(await lead.rows(), 'Use blue paint.').length, 1);
});

test('when the Doctor restarts a failed turn, it repeats the request of the turn, not a message that landed in it', async (t) => {
  const { model, hub, lead, second } = await busyLead(t);
  await lead.send('Use blue paint.');
  second.runs('echo two');
  (await model.call(2)).says('Working on it.');
  await lead.idle();
  Object.assign(hub.live().leads.find((entry) => entry.id === lead.id).messages.at(-1),
    { turnFailed: true, errorCode: 'custom_api_failed', transientError: true });
  await hub.api('/api/doctor/policy', { enabled: true, autoHeal: true, autoEscalate: false, autoEscalateOnLeadFailure: false });
  await hub.api('/api/doctor/diagnose', {});
  const restarted = await model.call(3);
  assert.match(restarted.users.at(-1), /Paint the house\./);
  assert.equal(holds(restarted, 'Use blue paint.'), 1);
  restarted.says('Blue house.');
  await lead.idle();
});

test('after a change of model the message goes to the new model, not into the old turn', async (t) => {
  const { model, hub, lead, second } = await busyLead(t);
  const other = await modelServer(t);
  await addModel(hub, 'other-fixture', other.url);
  await lead.send('Use blue paint.');
  const patched = await hub.api(`/api/leads/${lead.id}`, { provider: 'custom', customProviderId: 'other-fixture', model: 'fixture-model' }, { method: 'PATCH' });
  assert.ok(patched.status < 300, JSON.stringify(patched.json).slice(0, 300));
  const before = model.calls.length;
  try { second.runs('echo two'); } catch {}
  const answer = (call) => call.says('Blue.');
  model.auto = answer;
  const first = await other.call(0);
  assert.equal(holds(first, 'Use blue paint.'), 1);
  for (const call of model.calls.slice(before)) assert.equal(holds(call, 'Use blue paint.'), 0, 'the old turn never got it');
  first.says('Blue.');
  await lead.idle();
  assert.equal(userRows(await lead.rows(), 'Use blue paint.').length, 1);
});

test('when the landing cannot be saved, the message stays queued and lands at the next step', async (t) => {
  const { model, hub, lead, second } = await busyLead(t);
  await lead.send('Use blue paint.');
  const { store } = hub.instance;
  const save = store.saveSync;
  let refused = 0;
  store.saveSync = (state, options) => {
    if (!state.leads.find((entry) => entry.id === lead.id)?.inflight?.landing) return save(state, options);
    refused += 1;
    return false;
  };
  second.runs('echo two', 'The second wall is next.');
  const third = await model.call(2);
  assert.equal(refused, 1);
  assert.equal(holds(third, 'Use blue paint.'), 0);
  assert.equal((await lead.view()).queue.count, 1);
  assert.deepEqual((await lead.rows()).map((row) => row.role), ['user', 'assistant'], 'the conversation is unchanged');
  store.saveSync = save;
  third.runs('echo three', 'The third wall is next.');
  const fourth = await model.call(3);
  assert.equal(holds(fourth, 'Use blue paint.'), 1);
  fourth.says('Blue.');
  await lead.idle();
  const rows = await lead.rows();
  assert.deepEqual(rows.map((row) => row.role), ['user', 'assistant', 'user', 'assistant']);
  assert.match(rows[1].text, /second wall is next[^]*third wall is next/);
});

// The conversation and the queue are two files, and a save writes the conversation first. These are all the states a
// crash can leave behind around one landing, made from copies of the state folder of a hub that is running.
test('a crash at any point around a landing neither loses nor doubles the message', async (t) => {
  const { dir, workspace, model, hub, lead, second } = await busyLead(t);
  const text = 'Use blue paint.';
  const copy = async (name) => {
    await hub.instance.store.flush();
    const to = path.join(dir, name);
    fs.cpSync(hub.stateDir, to, { recursive: true, filter: (from) => !from.includes('.teharness-writers') });
    return to;
  };
  const mix = (name, { queueFrom, conversationFrom }) => {
    const to = path.join(dir, name);
    fs.cpSync(queueFrom, to, { recursive: true });
    fs.cpSync(path.join(conversationFrom, 'lead-history'), path.join(to, 'lead-history'), { recursive: true });
    return to;
  };
  await lead.send(text);
  const queued = await copy('s-queued');
  second.runs('echo two', 'The second wall is next.');
  const third = await model.call(2);
  assert.equal(holds(third, text), 1);
  const landed = await copy('s-landed');
  third.runs('echo three', 'Blue it is.');
  const fourth = await model.call(3);
  const read = await copy('s-read');
  fourth.says('The house is blue.');
  await lead.idle();
  await hub.close();

  const states = {
    'before the landing': queued,
    'between the two files of the landing': mix('m-1', { queueFrom: queued, conversationFrom: landed }),
    'after the landing, before the model answered': landed,
    'after the answer, before that was noted': mix('m-2', { queueFrom: landed, conversationFrom: read }),
    'after the answer': read,
    'while the message was being put back': mix('m-3', { queueFrom: landed, conversationFrom: queued }),
  };
  for (const [when, stateDir] of Object.entries(states)) {
    const from = model.calls.length;
    let step = 0;
    model.auto = (call) => {
      step += 1;
      if (step < 4) call.runs(`echo again-${step}`, `Step ${step} after the restart.`);
      else call.says('Finished.');
    };
    const next = await openHub(t, stateDir, workspace);
    const again = leadApi(next, lead.id);
    await until(() => model.calls.length > from, `a model request (${when})`);
    await again.idle(`the recovered turn (${when})`);
    const rows = await again.rows();
    assert.equal(userRows(rows, text).length, 1, `${when}: once in the conversation`);
    const calls = model.calls.slice(from);
    assert.ok(calls.some((call) => holds(call, text)), `${when}: the model got it`);
    for (const call of calls) assert.ok(holds(call, text) <= 1, `${when}: never twice in one request`);
    assert.equal(rows.some((row) => row.streaming), false, `${when}: nothing hangs`);
    assert.equal(again.saved().inflight, undefined, when);
    await next.close();
    model.auto = null;
  }
});

test('an orderly restart of the hub also keeps a message that was just handed over', async (t) => {
  const { workspace, model, hub, lead, second } = await busyLead(t);
  await lead.send('Use blue paint.');
  second.runs('echo two');
  await model.call(2);
  await hub.close();
  model.auto = (call) => (model.calls.length < 6 ? call.runs(`echo restart-${model.calls.length}`) : call.says('Finished.'));
  const next = await openHub(t, hub.stateDir, workspace);
  const again = leadApi(next, lead.id);
  await until(() => model.calls.length > 3, 'the recovered turn');
  await again.idle();
  assert.equal(userRows(await again.rows(), 'Use blue paint.').length, 1);
  assert.equal(holds(model.calls.at(-1), 'Use blue paint.'), 1);
});

test('messages waiting behind a turn that the hub restarted are read with its first request', async (t) => {
  const { workspace, model, hub, lead } = await busyLead(t);
  await lead.send('Use blue paint.');
  await lead.send('Then call me.');
  await hub.close();
  const again = leadApi(await openHub(t, hub.stateDir, workspace), lead.id);
  const first = await model.call(2);
  assert.match(first.users.at(-1), /Use blue paint\.[\s\S]*Then call me\./);
  assert.ok(first.users.some((user) => user.includes('Paint the house.')), 'next to the request it goes on with');
  first.says('Blue. I call you.');
  await again.idle();
  assert.equal(model.calls.length, 3, 'they need no turn of their own');
  assert.deepEqual((await again.rows()).filter((row) => row.landed).map((row) => row.text), ['Use blue paint.', 'Then call me.']);
});

test('a wake-up set before a message landed still counts when the turn ends', async (t) => {
  const { model, hub, lead } = await fixture(t, { minSchedulerWakeMs: 40 });
  const started = await hub.api(`/api/leads/${lead.id}/scheduler`, { command: '/scheduler watch the paint dry', mode: 'ACT' });
  assert.ok(started.status < 300, JSON.stringify(started.json).slice(0, 300));
  (await model.call(0)).runs('echo one', 'I look again later.');
  const second = await model.call(1);
  const reply = hub.live().leads.find((entry) => entry.id === lead.id).messages.at(-1);
  reply.toolEvents.push({ id: 'w1', kind: 'tool', name: 'schedule', input: JSON.stringify({ DurationSeconds: 7_200, Prompt: 'look at the paint' }),
    output: '', status: 'done', startedAt: Date.now(), durationMs: 5 });
  await lead.send('Use blue paint.');
  second.runs('echo two');
  const third = await model.call(2);
  assert.equal(holds(third, 'Use blue paint.'), 1);
  third.says('Blue.');
  await until(async () => (await lead.view()).status !== 'working', 'the turn to end');
  const { scheduler } = await lead.view();
  assert.ok(Date.parse(scheduler?.nextWakeAt) - Date.now() > 3_600_000, JSON.stringify(scheduler));
});

test('the command line prints the whole answer when a message lands in its turn, and its own answer when it lands', async (t) => {
  const { model, hub, lead } = await fixture(t);
  const run = (prompt) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'bin', 'teharness.mjs'), 'run', prompt, '--url', hub.url, '--lead', lead.id, '--json', '--timeout', '60'], {
      env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_OPTIONS: '' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    cleanup(t, () => child.kill());
    let out = '', err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    return new Promise((resolve) => child.on('close', () => {
      try { resolve(JSON.parse(out)); } catch { resolve({ out, err }); }
    }));
  };
  const starter = run('Paint the house.');
  (await model.call(0)).runs('echo one', 'I start with the first wall.');
  const second = await model.call(1);
  const other = run('Use blue paint.');
  await until(async () => (await lead.view()).queue.count === 1, 'the second command to be queued');
  second.runs('echo two', 'The second wall is next.');
  const third = await model.call(2);
  assert.equal(holds(third, 'Use blue paint.'), 1);
  third.runs('echo three', 'Blue it is.');
  (await model.call(3)).says('The house is blue.');
  const whole = await starter;
  assert.equal(whole.ok, true, JSON.stringify(whole));
  assert.match(whole.text, /first wall[^]*second wall[^]*Blue it is[^]*The house is blue/);
  const own = await other;
  assert.equal(own.ok, true, JSON.stringify(own));
  assert.match(own.text, /Blue it is[^]*The house is blue/);
  assert.doesNotMatch(own.text, /first wall/);
});

test('landed messages and steers are signed as real user messages', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-lands-signed-'));
  const verifier = createPromptAuthVerifier();
  const session = createPromptAuthSession({ persistRegistry: false });
  const pending = [{ text: 'Stop painting the door.' }, { text: '[1 new message arrived]\n\nUse blue paint.', landed: true }];
  const seen = [];
  const res = await runTesoloTurn({
    protocol: 'openai', baseUrl: 'http://127.0.0.1:1/v1', model: 'fixture-model', prompt: 'Paint the house.', cwd: workspace,
    promptAuth: true, promptAuthSession: session,
    drainSteerMessages: () => pending.splice(0),
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      if (String(url).endsWith('/v1/auth/session')) {
        verifier.registerSession(body.sid, body.seed_hex);
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      const auth = Object.entries(init.headers).find(([name]) => name.toLowerCase() === 'x-te-prompt-auth')?.[1];
      seen.push(verifier.verifyAndTransformMessages(body.messages, auth));
      return new Response(sse(seen.length === 1 ? toolChunks('c1', 'echo one') : textChunks('Done.')), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });
  fs.rmSync(workspace, { recursive: true, force: true });
  assert.equal(res.ok, true, res.error);
  assert.equal(seen[1].verifiedTurns, 3, 'the request, the steer and the landed message');
  assert.equal(seen[1].rejectedTurns, 0);
  assert.equal(JSON.stringify(seen[1].messages).includes('unsigned_user_turn'), false);
});

for (const protocol of ['openai', 'anthropic']) {
  test(`a landed message keeps its words when the conversation is compacted twice (${protocol})`, async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-lands-compact-'));
    fs.writeFileSync(path.join(workspace, 'big.txt'), `${'wall '.repeat(1_500)}\n`);
    const landed = '[1 new message arrived while you were working]\n\nUse blue paint on every wall.';
    let step = 0;
    let summaries = 0;
    const requests = [];
    const res = await runTesoloTurn({
      protocol, baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'fixture-model', prompt: 'Paint the house.', cwd: workspace,
      promptAuth: false, compactThresholdChars: 24_000, maxSteps: 40,
      drainSteerMessages: (at) => (at?.boundary === 'step' && step === 2 ? [{ text: landed, landed: true }] : []),
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        if (body.stream === false) {
          summaries += 1;
          return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: `Summary ${summaries}: the walls were looked at one after the other and are fine.` } }] }),
            { status: 200, headers: { 'content-type': 'application/json' } });
        }
        requests.push(body.messages);
        step += 1;
        const command = `: ${'x'.repeat(2_500)}; cat big.txt; echo ${step}`;
        const headers = { 'content-type': 'text/event-stream' };
        if (protocol === 'openai') return new Response(sse(step < 30 ? toolChunks(`c${step}`, command) : textChunks('Done.')), { status: 200, headers });
        const events = step < 30 ? [
          { type: 'message_start', message: { usage: { input_tokens: 1 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `c${step}`, name: 'run_command', input: {} } },
          { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ command }) } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 1 } },
          { type: 'message_stop' },
        ] : [
          { type: 'message_start', message: { usage: { input_tokens: 1 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done.' } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
          { type: 'message_stop' },
        ];
        return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { status: 200, headers });
      },
    });
    fs.rmSync(workspace, { recursive: true, force: true });
    assert.equal(res.ok, true, res.error);
    const last = requests.at(-1);
    const compacted = new Set(requests.flatMap((messages) => messages.filter((m) => typeof m.content === 'string' && m.content.startsWith('[Context compacted')).map((m) => m.content)));
    assert.ok(compacted.size >= 2, `compacted ${compacted.size} times (${summaries} summaries)`);
    assert.equal(last.filter((m) => m.role === 'user' && m.content === landed).length, 1, 'it is still a message of its own, word for word');
    if (protocol === 'anthropic') {
      for (const messages of requests) {
        const calls = new Set(messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === 'tool_use').map((b) => b.id));
        const results = messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id);
        assert.ok(results.every((id) => calls.has(id)), 'no tool result without its call');
      }
    }
  });
}

test('which queue items land, and which end the walk', async () => {
  const { selectLandingItems, isPlainQueuedMessage, landingRoomChars, turnGoesOn } = await import('../server/lib/queue-landing.mjs');
  const plain = (id, extra = {}) => ({ id, text: id, at: '2026-12-22T08:00:00.000Z', opts: { mode: 'ACT', model: 'm', effort: 'high', nativeSlash: false, autoRoutedFrom: null }, ...extra });
  const pick = (queue, options) => selectLandingItems(queue, options).map((item) => item.id);
  assert.deepEqual(pick([plain('a'), plain('b')]), ['a', 'b']);
  assert.deepEqual(pick([plain('a'), plain('steer', { forcedSteer: true })]), [], 'a waiting steer replaces the turn');
  assert.deepEqual(pick([plain('a'), plain('b'), plain('c')], { canLand: (item) => item.id !== 'b' }), ['a'], 'sent messages keep their order');
  assert.deepEqual(pick([plain('worker', { opts: { workerResult: { workerId: 'w' } } }), plain('a')]), ['a']);
  assert.deepEqual(pick([plain('goal', { opts: { messageRole: 'user', goalTurn: { goalId: 'g' } } }), plain('a')]), [], 'a command of the owner is not passed');
  assert.deepEqual(pick([plain('a'), plain('b')], { maxChars: 200 }), ['a'], 'what fits');
  assert.equal(isPlainQueuedMessage(plain('x', { somethingNew: true })), false, 'an unknown kind of item waits');
  assert.equal(isPlainQueuedMessage({ ...plain('x'), text: '/compact' }), false);
  assert.equal(isPlainQueuedMessage({ ...plain('x'), text: '/compact' }, { slashIsCommand: false }), true);
  assert.equal(turnGoesOn({ stepsLeft: 7 }), false, 'the turn is about to end');
  assert.equal(turnGoesOn({ msLeft: 60_000 }), false);
  assert.equal(turnGoesOn({ toolsAvailable: false }), false);
  assert.equal(turnGoesOn({ stepsLeft: 8, msLeft: 120_000 }), true);
  assert.equal(landingRoomChars({ compactAtChars: 100_000, usedChars: 90_000 }), 25_000);
  assert.equal(landingRoomChars({ compactAtChars: 100_000, usedChars: 10_000 }), 65_000);
});

test('an edited message lands with the edited words, a hook note stays in front of it', async () => {
  const { queuedMessageText } = await import('../server/lib/queue-landing.mjs');
  const opts = { promptOverride: '[Workspace Hook Context]\nUse tabs.\n\nPaint it red.' };
  assert.equal(queuedMessageText({ text: 'Paint it red.', opts }), opts.promptOverride);
  assert.equal(queuedMessageText({ text: 'Paint it blue.', opts }), 'Paint it blue.');
});

test('the windows call the upper part of a split reply "Continued below"', async () => {
  const { turnOutcome } = await import('../web/turn-timeline.js');
  assert.equal(turnOutcome({ turnStatus: 'steered', landedBelow: true }).label, 'Continued below');
  assert.equal(turnOutcome({ turnStatus: 'steered' }).label, 'Steered');
});
