#!/usr/bin/env node
/**
 * A message queued for a busy Antigravity lead used to wait until its whole turn had ended. It now reaches the model
 * right before the next model request: Antigravity runs a hook there, the hook asks the hub, and nothing is stopped.
 *
 * Every hub test here has its own hub, state folder and account folder, and a played program that really starts the
 * installed hook (fixture-agy-program.mjs). A model request is answered only when the test says so.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { RUN_TOKEN_HEADER } from '../server/lib/worker-delegation.mjs';
import { agyFixture, busyAgyLead, holds, onlyAgy, readTranscript } from './fixture-agy-program.mjs';
import { addClaude, claudeProcesses } from './fixture-claude-worker.mjs';
import { leadApi, openHub, tempDir, until, userRows } from './fixture-local-lead.mjs';

const BY_HAND = { 'x-teharness-client': 'terminal' };
const BLUE = 'Use blue paint.';

const inMemory = ({ hub, lead }) => hub.live().leads.find((entry) => entry.id === lead.id);
const offers = (hub) => { try { return fs.readdirSync(path.join(hub.stateDir, 'agy-landing')); } catch { return []; } };
// The events of one kind, as soon as there is one in the log.
const events = (hub, type) => until(() => {
  const all = fs.readFileSync(path.join(hub.stateDir, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const some = all.filter((event) => event.type === type);
  return some.length ? some : null;
}, `an event ${type}`);
const count = (text, part) => text.split(part).length - 1;
const hint = async (lead) => (await lead.view()).queue.previews[0]?.statusLine;

test('a message queued during a turn reaches the model at its next step and stops nothing', async (t) => {
  const ctx = await busyAgyLead(t);
  const { hub, program, lead, second } = ctx;
  const sent = await lead.send(BLUE, {}, BY_HAND);
  assert.equal(sent.queued, true);
  assert.equal(sent.statusLine, 'after this step');
  assert.equal(await hint(lead), 'after this step');

  second.runs('echo two', 'The second wall is next.');
  const third = await program.request(2);
  assert.equal(holds(third, BLUE), 1, 'the next model request holds the message');
  assert.match(third.users.at(-1), /1 new message arrived while you were working[^]*from the terminal ---\nUse blue paint\./);
  const during = await lead.view();
  assert.equal(during.status, 'working');
  assert.equal(during.queue.count, 0, 'the row left the queue list');

  third.runs('echo three', 'Blue it is.');
  (await program.request(3)).says('The house is blue.');
  await lead.idle();
  assert.equal(program.processes.length, 1, 'the program was not stopped and no extra turn was started');
  assert.equal(program.requests.length, 4);
  assert.equal(holds(program.requests[3], BLUE), 1, 'it is not repeated at later steps');

  const rows = await lead.rows();
  assert.deepEqual(rows.map((row) => [row.role, row.text.replaceAll('\n\n---\n\n', ' | ')]), [
    ['user', 'Paint the house.'],
    ['assistant', 'I start with the first wall. | The second wall is next.'],
    ['user', BLUE],
    ['assistant', 'Blue it is. | The house is blue.'],
  ], 'shown where it came in, and no text twice');
  assert.deepEqual([rows[1].toolEvents.length, rows[3].toolEvents.length], [2, 1]);
  assert.ok(Date.parse(rows[2].queuedAt) <= Date.parse(rows[2].at), 'the row keeps the time it was sent');
  assert.equal(rows.some((row) => row.streaming || row.turnFailed), false);
  const saved = lead.saved();
  assert.equal(saved.inflight, undefined);
  assert.equal(saved.cliSession.lastMessageCount, inMemory(ctx).messages.length, 'the saved conversation holds all of it');
  const [landed] = await events(hub, 'lead_queue_landed');
  assert.deepEqual([landed.leadId, landed.provider, landed.queueIds], [lead.id, 'antigravity', [sent.queueId]]);
  assert.deepEqual(offers(hub), [], 'nothing is left behind');
});

test('several messages land together, in order, each with its time and where it came from', async (t) => {
  const { program, lead, second } = await busyAgyLead(t);
  await lead.send('First: buy brushes.', {}, BY_HAND);
  await lead.send('Second: this is the roof lead, the ladder is broken.', { origin: 'agent' });
  await lead.send('Third: stop at noon.', {}, { 'user-agent': 'relay-script/1.0' });
  second.runs('echo two');
  const third = await program.request(2);
  assert.match(third.users.at(-1), new RegExp(['3 new messages', 'Message 1 of 3 · sent [^\\n]*UTC · from the terminal ---\\nFirst: buy brushes\\.',
    'Message 2 of 3 [^\\n]*from another agent[^\\n]*\\nSecond: this is the roof lead', 'Message 3 of 3 [^\\n]*relay-script[^\\n]*\\nThird: stop at noon\\.'].join('[^]*')));
  third.says('Understood.');
  await lead.idle();
  assert.deepEqual((await lead.rows()).filter((row) => row.role === 'user').map((row) => row.text),
    ['Paint the house.', 'First: buy brushes.', 'Second: this is the roof lead, the ladder is broken.', 'Third: stop at noon.']);
});

test('messages at two steps, and what does not fit at one step lands at the next one', async (t) => {
  const { program, lead, second } = await busyAgyLead(t);
  const names = ['alpha', 'beta', 'gamma'];
  const counts = (request) => names.map((name) => holds(request, `${name} long relay`));
  for (const name of names) await lead.send(`${name} ${'long relay '.repeat(6_000)}`.trim());
  second.runs('echo two', 'The second wall is next.');
  const third = await program.request(2);
  assert.deepEqual(counts(third), [1, 1, 0]);
  assert.equal(await hint(lead), 'after this step');
  third.runs('echo three', 'Two relays read.');
  const fourth = await program.request(3);
  assert.deepEqual(counts(fourth), [1, 1, 1]);
  fourth.says('All read.');
  await lead.idle();
  assert.equal(program.requests.length, 4);
  assert.deepEqual((await lead.rows()).map((row) => row.role), ['user', 'assistant', 'user', 'user', 'assistant', 'user', 'assistant']);
});

test('the first request of a turn belongs to the message that started it', async (t) => {
  const { program, lead } = await agyFixture(t);
  let begin;
  program.beforeHooks = () => new Promise((resolve) => { begin = resolve; });
  await lead.send('Paint the house.');
  await until(() => begin, 'the program to start');
  await lead.send(BLUE);
  program.beforeHooks = null;
  begin();
  const first = await program.request(0);
  assert.equal(holds(first, BLUE), 0);
  first.runs('echo one');
  const second = await program.request(1);
  assert.equal(holds(second, BLUE), 1);
  second.says('Blue.');
  await lead.idle();
});

test('a message for another mode and a command wait for the turn to end, and so does what was sent after them', async (t) => {
  const { program, lead, second } = await busyAgyLead(t);
  await lead.send('Only tell me what is left.', { mode: 'READ' });
  await lead.send(BLUE);
  assert.notEqual(await hint(lead), 'after this step');
  second.runs('echo two');
  const third = await program.request(2);
  assert.equal(holds(third, 'Only tell me') + holds(third, BLUE), 0);
  assert.equal((await lead.view()).queue.count, 2);
  third.says('The walls are done.');
  const fourth = await program.request(3);
  assert.equal(fourth.process.prompt.includes('Only tell me what is left.'), true, 'it runs as a turn of its own, first');
  assert.equal(holds(fourth, BLUE), 0);
  fourth.says('The roof is left.');
  const fifth = await program.request(4);
  assert.equal(fifth.process.prompt.includes(BLUE), true);
  fifth.says('Blue.');
  await lead.idle();
  assert.equal(program.processes.length, 3);
});

test('a message sent while the model gives its last answer starts the next turn at once', async (t) => {
  const { hub, program, lead, second } = await busyAgyLead(t);
  await lead.send(BLUE);
  second.says('The house is painted.');
  const third = await program.request(2);
  assert.equal(program.processes.length, 2);
  assert.equal(third.conversationId, second.conversationId);
  assert.equal(holds(third, BLUE), 1);
  assert.ok(third.process.prompt.includes(BLUE));
  third.says('Blue.');
  await lead.idle();
  assert.deepEqual(offers(hub), []);
});

test('an edited message lands with the new words, a removed one does not land', async (t) => {
  const { hub, program, lead, second } = await busyAgyLead(t);
  const first = await lead.send('Use red paint.');
  const other = await lead.send('Paint the door too.');
  assert.equal((await hub.api(`/api/leads/${lead.id}/queue/${first.queueId}`, { text: BLUE }, { method: 'PATCH' })).status, 200);
  assert.equal((await hub.api(`/api/leads/${lead.id}/queue/${other.queueId}`, undefined, { method: 'DELETE' })).status, 200);
  second.runs('echo two');
  const third = await program.request(2);
  assert.deepEqual(['red paint', 'Paint the door', BLUE].map((text) => holds(third, text)), [0, 0, 1]);
  third.says('Blue.');
  await lead.idle();
  assert.equal(program.requests.length, 3);
});

test('hooks that the account already has go on working next to it', async (t) => {
  const { account, program, lead } = await agyFixture(t);
  const config = path.join(account, '.gemini', 'config');
  const own = (text) => ({ PreInvocation: [{ type: 'command', command: `echo '${JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: text } }] })}'` }] });
  const mine = { 'a-first-hook': own('The weather is dry.'), 'z-last-hook': own('Take care of the cat.') };
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, 'hooks.json'), JSON.stringify(mine));
  await lead.send('Paint the house.');
  const first = await program.request(0);
  const installed = JSON.parse(fs.readFileSync(path.join(config, 'hooks.json'), 'utf8'));
  assert.deepEqual({ 'a-first-hook': installed['a-first-hook'], 'z-last-hook': installed['z-last-hook'] }, mine);
  await lead.send(BLUE);
  first.runs('echo one');
  const second = await program.request(1);
  assert.deepEqual(['The weather is dry.', 'Take care of the cat.', BLUE].map((text) => holds(second, text)), [2, 2, 1]);
  second.runs('echo two', 'Blue it is.');
  const third = await program.request(2);
  assert.equal(holds(third, BLUE), 1);
  third.says('Blue.');
  await lead.idle();
  assert.equal(program.processes.length, 1);
  assert.equal(userRows(await lead.rows(), BLUE).length, 1);
});

test('the result of a finished worker lands as information, not as a request of the user', async (t) => {
  const claude = claudeProcesses();
  const ctx = await agyFixture(t, { options: {
    spawnImpl: (...call) => (path.basename(call[0]) === 'agy' ? ctx.program : claude).spawnImpl(...call),
    detectCliOnPath: (name) => ({ installed: ['agy', 'claude'].includes(name) }),
  } });
  const { dir, hub, program, lead } = ctx;
  await addClaude(hub, dir);
  await lead.send('Paint the house.');
  const first = await program.request(0);
  assert.match(first.process.prompt, /Results arrive as messages at one of your next steps/, 'what the model is told about workers');
  const started = await hub.api(`/api/leads/${lead.id}/worker-command`, { task: 'Count the windows', provider: 'claude' },
    { headers: { [RUN_TOKEN_HEADER]: first.process.env.TEHARNESS_RUN_TOKEN } });
  assert.equal(started.status, 201, JSON.stringify(started.json).slice(0, 300));
  const { id } = started.json.worker;
  (await until(() => claude.jobs.find((job) => job.prompt.includes('Count the windows')), 'the worker to start')).finish('There are 14 windows.');
  await until(() => inMemory(ctx).queue?.length, 'the result to arrive');
  await lead.send('Leave the doors out.', {}, BY_HAND);
  await until(() => offers(hub).length, 'the hook to be told');
  first.runs('echo one', 'I start with the first wall.');
  const second = await program.request(1);
  assert.equal(holds(second, 'There are 14 windows.'), 1);
  assert.equal(second.users.some((text) => text.includes('14 windows')), false, 'the program marks it as a system message');
  assert.match(second.texts.at(-2), /\[Results of background work arrived while you were working\][^]*There are 14 windows\./);
  assert.match(second.texts.at(-1), /Leave the doors out\./, 'what a person says comes last');
  second.runs('echo two', 'Fourteen it is.');
  (await program.request(2)).says('All windows are painted.');
  await lead.idle();
  assert.equal(program.processes.length, 1, 'it starts no turn of its own');
  const rows = inMemory(ctx).messages.filter((m) => m.kind === 'worker-result');
  assert.deepEqual(rows.map((row) => [row.role, row.ownerAuthority, row.workerResultIds]), [['system', false, [id]]]);
});

test('a stop gives back a message the model has not answered, and it starts the next turn', async (t) => {
  const ctx = await busyAgyLead(t);
  const { hub, program, lead, second } = ctx;
  await lead.send(BLUE);
  second.runs('echo two', 'The second wall is next.');
  assert.equal(holds(await program.request(2), BLUE), 1);
  assert.equal((await hub.api(`/api/leads/${lead.id}/interrupt`, {})).json.interrupted, true);
  const fourth = await program.request(3);
  assert.equal(program.processes.length, 2);
  assert.ok(fourth.process.prompt.includes(BLUE), 'the next turn is about that message');
  fourth.says('Blue.');
  await lead.idle();
  assert.equal(program.requests.length, 4);
  assert.equal(userRows(await lead.rows(), BLUE).length, 1);
  assert.equal(lead.saved().cliSession.lastMessageCount, inMemory(ctx).messages.length);
});

test('a message the model has answered stays in the conversation when the turn is stopped right after', async (t) => {
  const { hub, program, lead, second } = await busyAgyLead(t);
  await lead.send(BLUE);
  second.runs('echo two');
  (await program.request(2)).runs('echo three');
  await program.request(3);
  assert.equal((await hub.api(`/api/leads/${lead.id}/interrupt`, {})).json.interrupted, true);
  await lead.idle();
  await sleep(300);
  assert.equal(program.requests.length, 4, 'it does not run a second time');
  assert.equal(userRows(await lead.rows(), BLUE).length, 1);
});

test('a steer that comes while the model reads a landed message goes on with both, each once', async (t) => {
  const { program, lead, second } = await busyAgyLead(t);
  await lead.send(BLUE);
  second.runs('echo two', 'The second wall is next.');
  const third = await program.request(2);
  assert.equal(holds(third, BLUE), 1);
  await lead.send('Stop painting the door.', { busyAction: 'steer' }, BY_HAND);
  const fourth = await program.request(3);
  assert.equal(fourth.conversationId, third.conversationId);
  assert.deepEqual([holds(fourth, BLUE), holds(fourth, 'Stop painting the door.')], [1, 1]);
  assert.ok(fourth.process.prompt.includes('Stop painting the door.'));
  fourth.says('Blue, and not the door.');
  await lead.idle();
  assert.equal(program.requests.length, 4);
  assert.deepEqual((await lead.rows()).filter((row) => row.role === 'user').map((row) => row.text), ['Paint the house.', BLUE, 'Stop painting the door.']);
});

test('a temporary error of the provider does not double the message', async (t) => {
  const { program, lead, second } = await busyAgyLead(t);
  await lead.send(BLUE);
  second.runs('echo two', 'The second wall is next.');
  const third = await program.request(2);
  assert.equal(holds(third, BLUE), 1);
  third.fails('UNAVAILABLE (code 503): The service is currently unavailable.');
  const fourth = await program.request(3);
  assert.equal(program.processes.length, 2);
  assert.equal(fourth.conversationId, third.conversationId, 'the same conversation goes on');
  assert.equal(holds(fourth, BLUE), 1);
  assert.equal(fourth.process.prompt.includes(BLUE), false);
  await lead.send('Then call me.');
  fourth.runs('echo three', 'Blue it is.');
  const fifth = await program.request(4);
  assert.deepEqual([holds(fifth, BLUE), holds(fifth, 'Then call me.')], [1, 1], 'and takes messages as before');
  fifth.says('Blue. I call you.');
  await lead.idle();
  assert.equal(program.requests.length, 5);
  assert.deepEqual((await lead.rows()).filter((row) => row.role === 'user').map((row) => row.text), ['Paint the house.', BLUE, 'Then call me.']);
});

test('a failed turn that the hub starts again answers the message', async (t) => {
  const { program, lead, second } = await busyAgyLead(t, { options: { transientTurnRetryDelaysMs: [50, 50, 50] } });
  await lead.send(BLUE);
  second.runs('echo two', 'The second wall is next.');
  const third = await program.request(2);
  assert.equal(holds(third, BLUE), 1);
  third.fails('socket hang up');
  const fourth = await program.request(3);
  assert.ok(fourth.process.prompt.includes('Paint the house.'), 'it repeats the request of the turn');
  assert.match(fourth.users.at(-1), /new message arrived[^]*Use blue paint\./, 'the message comes right behind it');
  fourth.says('Blue house.');
  await lead.idle();
  assert.equal(program.requests.length, 4);
  assert.equal(userRows(await lead.rows(), BLUE).length, 1);
});

test('when the program dies, the message goes back and is delivered once', async (t) => {
  const { program, lead, second } = await busyAgyLead(t);
  await lead.send(BLUE);
  second.runs('echo two', 'The second wall is next.');
  const third = await program.request(2);
  assert.equal(holds(third, BLUE), 1);
  const answered = [];
  program.auto = (request) => { if (request.texts.some((text) => text.includes(BLUE))) answered.push(request); request.says('Blue.'); };
  third.dies();
  await until(() => answered.length, 'the message to be read again');
  await lead.idle();
  const rows = await lead.rows();
  assert.equal(userRows(rows, BLUE).length, 1);
  assert.equal(rows.some((row) => row.streaming), false);
  assert.equal(lead.saved().inflight, undefined);
});

test('a turn that reaches its time limit goes on, and the message stands once in its conversation', async (t) => {
  let limitReached = null;
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    if (delay !== 15_000) return realSetTimeout(callback, delay, ...args);
    limitReached = callback;
    return { ref() { return this; }, unref() { return this; } };
  });
  const { program, lead, second } = await busyAgyLead(t, { options: { turnTimeoutSec: 15 } });
  await lead.send(BLUE);
  second.runs('echo two', 'The second wall is next.');
  const third = await program.request(2);
  assert.equal(holds(third, BLUE), 1);
  limitReached();
  const fourth = await program.request(3);
  assert.equal(program.processes.length, 2);
  assert.equal(fourth.conversationId, third.conversationId);
  assert.equal(holds(fourth, BLUE), 1);
  fourth.says('Blue house.');
  await lead.idle();
  assert.equal(program.requests.length, 4);
  assert.equal(userRows(await lead.rows(), BLUE).length, 1);
});

test('a turn that has to wait for a subscription keeps the message, and reads it when it goes on', async (t) => {
  const { dir, hub, program, lead, second } = await busyAgyLead(t);
  await lead.send(BLUE);
  second.runs('echo two', 'The second wall is next.');
  const third = await program.request(2);
  assert.equal(holds(third, BLUE), 1);
  third.fails('RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 45m.');
  await until(async () => (await lead.view()).queue.count === 2, 'the turn to wait, and the message behind it');
  assert.deepEqual(inMemory({ hub, lead }).queue.map((item) => [item.text, Boolean(item.wait)]), [['Paint the house.', true], [BLUE, false]]);
  const other = path.join(dir, 'agy-account-b');
  fs.mkdirSync(other);
  const added = await hub.api('/api/telogins', { action: 'add', provider: 'antigravity', id: 'acc-agy-b', label: 'Antigravity B', profileDir: other });
  assert.ok(added.status < 300, JSON.stringify(added.json));
  const fourth = await program.request(3);
  assert.notEqual(fourth.conversationId, third.conversationId);
  assert.equal(holds(fourth, BLUE), 1);
  fourth.says('Blue house.');
  await lead.idle();
  assert.equal(program.requests.length, 4);
  assert.equal(userRows(await lead.rows(), BLUE).length, 1);
});

test('a message sent after a change of model goes to the new model, not into the old turn', async (t) => {
  const { hub, program, lead, second } = await busyAgyLead(t);
  const patched = await hub.api(`/api/leads/${lead.id}`, { model: 'gemini-4-carbon-high' }, { method: 'PATCH' });
  assert.ok(patched.status < 300, JSON.stringify(patched.json).slice(0, 300));
  await lead.send(BLUE);
  assert.equal(await hint(lead), undefined);
  second.runs('echo two');
  const third = await program.request(2);
  assert.equal(holds(third, BLUE), 0);
  third.says('The walls are done.');
  const next = await program.request(3);
  assert.ok(next.process.prompt.includes(BLUE));
  assert.equal(next.process.args[next.process.args.indexOf('--model') + 1], 'gemini-4-carbon-high');
  next.says('Blue.');
  await lead.idle();
});

test('another account goes on with what was answered and gets the rest again, each once', async (t) => {
  const { dir, hub, program, lead, second } = await busyAgyLead(t);
  const other = path.join(dir, 'agy-account-b');
  fs.mkdirSync(other);
  const added = await hub.api('/api/telogins', { action: 'add', provider: 'antigravity', id: 'acc-agy-b', label: 'Antigravity B', profileDir: other });
  assert.ok(added.status < 300, JSON.stringify(added.json));
  await lead.send(BLUE);
  second.runs('echo two', 'The second wall is next.');
  (await program.request(2)).runs('echo three', 'Blue it is.');
  const fourth = await program.request(3);
  await lead.send('Then call me.');
  fourth.runs('echo four', 'Now the roof.');
  const fifth = await program.request(4);
  assert.deepEqual([holds(fifth, BLUE), holds(fifth, 'Then call me.')], [1, 1]);
  fifth.fails('RESOURCE_EXHAUSTED: Individual quota reached. Resets in 30m.');

  const sixth = await program.request(5);
  const { prompt, env } = sixth.process;
  assert.equal(env.HOME, other);
  assert.notEqual(sixth.conversationId, fifth.conversationId);
  const story = ['The second wall is next.', BLUE, 'Blue it is.'].map((text) => prompt.indexOf(text));
  assert.ok(story[0] > 0 && story[0] < story[1] && story[1] < story[2], `the story so far, in order: ${story}\n${prompt.slice(0, 3000)}`);
  assert.equal(count(prompt, BLUE), 1);
  assert.equal(prompt.includes('Then call me.'), false, 'not answered yet, so it is not told as a part of the past');
  assert.equal(holds(sixth, 'Then call me.'), 1, 'it lands in the new conversation');
  sixth.says('Blue. I call you.');
  await lead.idle();
  assert.equal(program.requests.length, 6);
  assert.deepEqual((await lead.rows()).filter((row) => row.role === 'user').map((row) => row.text), ['Paint the house.', BLUE, 'Then call me.']);
});

test('when the landing cannot be saved, nothing changes and the next step tries again', async (t) => {
  const { hub, program, lead, second } = await busyAgyLead(t);
  await lead.send(BLUE);
  const { store } = hub.instance;
  const save = store.saveSync;
  let refused = 0;
  store.saveSync = (state, options) => {
    if (!state.leads.find((entry) => entry.id === lead.id)?.inflight?.landing) return save(state, options);
    refused += 1;
    return false;
  };
  second.runs('echo two', 'The second wall is next.');
  const third = await program.request(2);
  assert.equal(refused, 1);
  assert.equal(holds(third, BLUE), 0);
  assert.equal((await lead.view()).queue.count, 1);
  assert.deepEqual((await lead.rows()).map((row) => row.role), ['user', 'assistant'], 'the conversation is unchanged');
  store.saveSync = save;
  third.runs('echo three', 'The third wall is next.');
  const fourth = await program.request(3);
  assert.equal(holds(fourth, BLUE), 1);
  fourth.says('Blue.');
  await lead.idle();
  const rows = await lead.rows();
  assert.deepEqual(rows.map((row) => row.role), ['user', 'assistant', 'user', 'assistant']);
  assert.match(rows[1].text, /second wall is next[^]*third wall is next/);
  assert.equal(rows[3].text, 'Blue.');
});

test('if the program ever stops recording what a hook adds, the message goes back once and waits for the next turn', async (t) => {
  const { hub, program, lead, second } = await busyAgyLead(t);
  program.hidesInjected = true;
  await lead.send(BLUE);
  second.runs('echo two');
  (await program.request(2)).runs('echo three');
  let fourth = await program.request(3);
  assert.deepEqual((await events(hub, 'lead_landing_stopped')).map((event) => [event.leadId, event.reason]), [[lead.id, 'not_found']]);
  fourth.runs('echo four');
  fourth = await program.request(4);
  assert.equal(holds(fourth, BLUE), 1, 'it is not handed over at every step');
  assert.equal((await lead.view()).queue.count, 1);
  assert.notEqual(await hint(lead), 'after this step');
  fourth.says('The walls are done.');
  const next = await program.request(5);
  assert.ok(next.process.prompt.includes(BLUE));
  next.says('Blue.');
  await lead.idle();
  assert.equal(userRows(await lead.rows(), BLUE).length, 1);
});

test('when the hook is not run, the queue line stops promising the next step', async (t) => {
  const { account, hub, program, lead, second } = await busyAgyLead(t);
  fs.rmSync(path.join(account, '.gemini', 'config', 'hooks.json'));
  await lead.send(BLUE);
  // Many calls in one answer are one step.
  second.calls(Array.from({ length: 12 }, (_, index) => `echo wall-${index}`));
  let request = await program.request(2);
  assert.equal(await hint(lead), 'after this step');
  for (let index = 3; index < 9; index += 1) {
    request.runs(`echo ${index}`);
    request = await program.request(index);
  }
  await until(async () => await hint(lead) !== 'after this step', 'the queue line to change');
  request.runs('echo 9');
  request = await program.request(9);
  assert.deepEqual((await events(hub, 'lead_landing_stopped')).map((event) => event.reason), ['hook_missing']);
  request.says('The walls are done.');
  const next = await program.request(10);
  assert.ok(next.process.prompt.includes(BLUE));
  next.says('Blue.');
  await lead.idle();
});

test('only the hook of this very conversation gets the messages', async (t) => {
  const { hub, program, lead, second } = await busyAgyLead(t);
  await lead.send(BLUE);
  const [file] = offers(hub);
  const at = path.join(hub.stateDir, 'agy-landing', file);
  assert.equal(fs.statSync(at).mode & 0o777, 0o600);
  const { url, token } = JSON.parse(fs.readFileSync(at, 'utf8'));
  const ask = async (question, { headers = {}, method = 'POST' } = {}) => {
    const res = await fetch(url, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...headers },
      ...(method === 'POST' ? { body: JSON.stringify(question) } : {}) });
    return [res.status, await res.json()];
  };
  const { transcript, id } = second.process;
  const question = { conversationId: id, initialNumSteps: 3, invocationNum: 1, transcriptPath: transcript, askedAt: Date.now() };
  for (const change of [{ headers: { authorization: `Bearer ${'0'.repeat(token.length)}` } }, { headers: { authorization: '' } },
    { headers: { origin: hub.url } }, { method: 'GET' }]) {
    const [status, body] = await ask(question, change);
    assert.equal(status, 403, JSON.stringify(change));
    assert.equal(JSON.stringify(body).includes(BLUE), false);
  }
  for (const change of [{ askedAt: Date.now() - 6_000 }, { askedAt: undefined }, { conversationId: 'another-conversation' }, { transcriptPath: '/etc/hostname' },
    { transcriptPath: path.join(hub.stateDir, 'missing.jsonl') }, { initialNumSteps: 99 }]) {
    assert.deepEqual(await ask({ ...question, ...change }), [200, {}], JSON.stringify(change));
  }
  assert.deepEqual(await second.askHooks({ conversationId: 'sub-agent-1' }), [{}], 'a sub-agent has a conversation of its own');
  assert.equal((await lead.view()).queue.count, 1, 'it still waits');

  second.runs('echo two');
  const third = await program.request(2);
  assert.equal(holds(third, BLUE), 1);
  third.says('Blue.');
  await lead.idle();
  assert.equal((await ask(question))[0], 403, 'the token ends with the turn');
});

test('messages waiting behind a turn that the hub restarted are read with its first request', async (t) => {
  const { workspace, program, hub, lead, second } = await busyAgyLead(t);
  await lead.send(BLUE);
  await lead.send('Then call me.');
  second.process.vanished = true;
  await hub.close();
  const again = leadApi(await openHub(t, hub.stateDir, workspace, onlyAgy(program)), lead.id);
  const first = await program.request(2);
  assert.equal(first.conversationId, second.conversationId);
  assert.match(first.users.at(-1), /Use blue paint\.[^]*Then call me\./);
  first.says('Blue. I call you.');
  await again.idle();
  assert.equal(program.requests.length, 3, 'they need no turn of their own');
  assert.deepEqual((await again.rows()).filter((row) => row.landed).map((row) => row.text), [BLUE, 'Then call me.']);
});

// The hub keeps the queue and the conversation in two files, and the program keeps the conversation in a third one.
// These are the states a crash of everything can leave behind around one landing.
test('a crash at any point around a landing neither loses nor doubles the message', async (t) => {
  const { dir, workspace, account, program, hub, lead, second } = await busyAgyLead(t);
  const copy = async (name) => {
    await hub.instance.store.flush();
    const to = { state: path.join(dir, name, 'state'), account: path.join(dir, name, 'account') };
    fs.cpSync(hub.stateDir, to.state, { recursive: true, filter: (from) => !from.includes('.teharness-writers') });
    fs.cpSync(account, to.account, { recursive: true });
    return to;
  };
  const mix = (name, { queueFrom, conversationFrom, programFrom }) => {
    const to = path.join(dir, name);
    fs.cpSync(queueFrom.state, to, { recursive: true });
    fs.cpSync(path.join(conversationFrom.state, 'lead-history'), path.join(to, 'lead-history'), { recursive: true });
    return { state: to, account: programFrom.account };
  };
  await lead.send(BLUE);
  const queued = await copy('queued');
  let handed = null;
  program.afterHook = async (answer) => { if (answer?.injectSteps && !handed) handed = await copy('handed'); };
  second.runs('echo two', 'The second wall is next.');
  const third = await program.request(2);
  assert.equal(holds(third, BLUE), 1);
  const taken = await copy('taken');
  third.runs('echo three', 'Blue it is.');
  const fourth = await program.request(3);
  await until(() => !hub.live().leads.find((entry) => entry.id === lead.id).inflight.landing, 'the answer to be noted');
  const read = await copy('read');
  fourth.says('The house is blue.');
  await lead.idle();
  await hub.close();

  const states = {
    'before the landing': queued,
    'between the two files of the landing': mix('m-1', { queueFrom: queued, conversationFrom: handed, programFrom: queued }),
    'handed over, not taken in by the program': handed,
    'taken in, not answered': taken,
    'answered, not noted': { state: taken.state, account: read.account },
    'answered, and only the conversation noted': mix('m-2', { queueFrom: taken, conversationFrom: read, programFrom: read }),
    'answered and noted': read,
    'while the message was being put back': mix('m-3', { queueFrom: handed, conversationFrom: queued, programFrom: queued }),
  };
  for (const [index, [when, from]] of Object.entries(states).entries()) {
    const stateDir = path.join(dir, `run-${index}`);
    fs.cpSync(from.state, stateDir, { recursive: true });
    fs.rmSync(account, { recursive: true });
    fs.cpSync(from.account, account, { recursive: true });
    const before = program.requests.length;
    let step = 0;
    program.auto = (request) => {
      step += 1;
      if (step < 4) request.runs(`echo again-${step}`, `Step ${step} after the restart.`);
      else request.says('Finished.');
    };
    const next = await openHub(t, stateDir, workspace, onlyAgy(program));
    const again = leadApi(next, lead.id);
    await until(() => program.requests.length > before, `a model request (${when})`);
    await again.idle(`the recovered turn (${when})`);
    const requests = program.requests.slice(before);
    assert.equal(requests[0].conversationId, second.conversationId, `${when}: the saved conversation goes on`);
    assert.equal(holds(requests.at(-1), BLUE), 1, `${when}: the model knows it, once`);
    for (const request of requests) assert.ok(holds(request, BLUE) <= 1, `${when}: never twice in one request`);
    const rows = await again.rows();
    assert.equal(userRows(rows, BLUE).length, 1, `${when}: once in the conversation`);
    assert.equal(rows.some((row) => row.streaming), false, `${when}: nothing hangs`);
    assert.equal(again.saved().inflight, undefined, when);
    assert.equal((await again.view()).queue.count, 0, when);
    await next.close();
    program.auto = null;
  }
});

test('the record of a conversation tells what became of a message', async (t) => {
  const { landedHead, landingState, transcriptPosition } = await import('../server/lib/landing-record.mjs');
  const dir = tempDir(t, 'record');
  const id = '3f0c3a4e-6f0e-4a53-9a55-0e6f7a0c0001';
  const transcriptPath = path.join(dir, id, 'transcript_full.jsonl');
  fs.mkdirSync(path.dirname(transcriptPath));
  const row = (step_index, type, content, status = 'DONE') => `${JSON.stringify({ step_index, type, status, content })}\n`;
  const text = `[1 new message]\n\nUmlauts äöü, 中文 and\ttabs. ${'word '.repeat(40_000)}`;
  const question = { transcriptPath, conversationId: id, initialNumSteps: 3 };
  fs.writeFileSync(transcriptPath, row(0, 'USER_INPUT', 'Paint the house.') + row(1, 'PLANNER_RESPONSE', 'I start.') + row(2, 'GENERIC', text));
  const place = transcriptPosition(question);
  assert.deepEqual(place, { file: transcriptPath, at: fs.statSync(transcriptPath).size, step: 3 });
  const proof = { ...place, head: landedHead(text) };
  assert.equal(landingState(proof), 'absent', 'the same words further up do not count');
  fs.appendFileSync(transcriptPath, row(3, 'USER_INPUT', `<USER_REQUEST>\r\n${text}</USER_REQUEST>`));
  assert.equal(landingState(proof), 'given');
  fs.appendFileSync(transcriptPath, row(4, 'ERROR_MESSAGE', undefined) + row(5, 'PLANNER_RESPONSE', 'Blue', 'ACTIVE'));
  assert.equal(landingState(proof), 'given', 'an answer that is still being written is none yet');
  const answer = row(6, 'PLANNER_RESPONSE', undefined);
  fs.appendFileSync(transcriptPath, answer.slice(0, 20));
  assert.equal(landingState(proof), 'given', 'a row that is still being written is left out');
  fs.appendFileSync(transcriptPath, answer.slice(20));
  assert.equal(landingState(proof), 'answered');
  assert.equal(landingState({ ...proof, head: 'Use red paint.' }), 'lost', 'the model has answered without it');
  assert.equal(landingState(undefined), 'absent');
  assert.equal(landingState({ ...proof, file: path.join(dir, 'gone') }), 'absent');

  assert.equal(transcriptPosition({ ...question, initialNumSteps: 7 }).step, 7);
  assert.equal(transcriptPosition({ ...question, initialNumSteps: 8 }), null, 'the record is behind the program');
  assert.equal(transcriptPosition({ ...question, conversationId: 'another' }), null);
  assert.equal(transcriptPosition({ ...question, transcriptPath: path.relative(process.cwd(), transcriptPath) }), null);
  assert.equal(transcriptPosition({}), null);
  const link = path.join(dir, id, 'link.jsonl');
  fs.symlinkSync(transcriptPath, link);
  assert.equal(transcriptPosition({ ...question, transcriptPath: link }), null);
});

test('the installed hook command asks only while messages wait, and never holds the program up', async (t) => {
  const { buildAgyLandingHooksObject, createLandingOffer, LANDING_QUESTION_MAX_AGE_MS } = await import('../server/lib/agy-landing.mjs');
  const { buildDriverLaunchSpec } = await import('../server/lib/engine-drivers.mjs');
  const dir = tempDir(t, "hook's folder");
  const { PreInvocation: [{ command, timeout }] } = buildAgyLandingHooksObject();
  assert.ok(timeout * 1000 > 8_000 && LANDING_QUESTION_MAX_AGE_MS < 8_000);
  assert.match(buildAgyLandingHooksObject({ platform: 'win32' }).PreInvocation[0].command, /agy-landing\.mjs/);
  const releases = path.join(dir, 'releases', '20261222T000000Z', 'server', 'lib');
  fs.mkdirSync(releases, { recursive: true });
  fs.writeFileSync(path.join(releases, 'agy-landing.mjs'), '');
  fs.symlinkSync(path.join(dir, 'releases', '20261222T000000Z'), path.join(dir, 'current'));
  assert.match(buildAgyLandingHooksObject({ hookPath: path.join(releases, 'agy-landing.mjs') }).PreInvocation[0].command, /\/current\/server\/lib\/agy-landing\.mjs/,
    'a program that outlives a release uses the hook of the next one');

  const { spawnSync } = await import('node:child_process');
  const file = path.join(dir, 'offers', 'lead.json');
  const ask = (env, shellCommand = command) => {
    const startedAt = performance.now();
    const run = spawnSync('sh', ['-c', shellCommand], { env: { PATH: process.env.PATH, ...env }, input: '{"conversationId":"c"}', encoding: 'utf8' });
    return { answer: JSON.parse(run.stdout), code: run.status, ms: performance.now() - startedAt };
  };
  const idle = { answer: {}, code: 0 };
  const seen = ({ answer, code }) => ({ answer, code });
  assert.deepEqual(seen(ask({})), idle, 'a program that TEHarness did not start');
  assert.deepEqual(seen(ask({ TEHARNESS_AGY_LANDING_FILE: file })), idle, 'nothing waits');
  const offer = createLandingOffer(file, 'http://127.0.0.1:1/none');
  offer.set(true);
  offer.set(true);
  assert.equal(offer.isOpen, true);
  assert.deepEqual(seen(ask({ TEHARNESS_AGY_LANDING_FILE: file })), idle, 'the hub is gone');
  assert.deepEqual(seen(ask({ TEHARNESS_AGY_LANDING_FILE: file }, command.replace('agy-landing.mjs', 'gone.mjs'))), idle, 'the release is gone');
  fs.writeFileSync(file, 'not JSON');
  assert.deepEqual(seen(ask({ TEHARNESS_AGY_LANDING_FILE: file })), idle);
  const { token } = (offer.set(false), offer.set(true), JSON.parse(fs.readFileSync(file, 'utf8')));
  assert.equal(offer.accepts(`Bearer ${token}`), true);
  for (const wrong of [undefined, '', 'Bearer ', token, `Bearer ${token}x`]) assert.equal(offer.accepts(wrong), false);
  offer.set(false);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), []);
  fs.rmSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(path.dirname(file), 'a file where the folder should be');
  offer.set(true);
  assert.equal(offer.isOpen, false, 'a disk that takes no file ends nothing');

  const spec = (extra) => buildDriverLaunchSpec('antigravity', { cwd: dir, accountHome: dir, ...extra });
  assert.equal(spec({}).agyLandingHooks, undefined);
  assert.equal(spec({ agyLandingFile: file }).env.TEHARNESS_AGY_LANDING_FILE, file);
  assert.ok(spec({ agyLandingFile: file }).agyLandingHooks);
  const remote = spec({ agyLandingFile: file, remote: { sshTarget: 'other-computer' } });
  assert.equal(remote.agyLandingHooks, undefined, 'a program on another computer cannot reach the hub in this way');
});

test('the final text of a turn is cut at the place where a message landed', async () => {
  const { textAfterSegments } = await import('../server/lib/response-segments.mjs');
  const whole = 'I start with the first wall.\nThe second\nwall is next.\nBlue it is.\nDone.\n';
  assert.equal(textAfterSegments(whole, ['I start with the first wall.', 'The second wall  is next.']), 'Blue it is.\nDone.');
  assert.equal(textAfterSegments(whole, []), whole.trim());
  assert.equal(textAfterSegments(whole, ['Something else.']), null);
  assert.equal(textAfterSegments('Blue', ['Blue it is.']), null);
  assert.equal(textAfterSegments('Blue it is.', ['Blue it is.']), '');
  assert.equal(textAfterSegments(undefined, ['Blue']), null);
});

test('the played program keeps its record like the real one', async (t) => {
  const { program, lead, second } = await busyAgyLead(t);
  await lead.send(BLUE);
  second.runs('echo two', 'The second wall is next.');
  (await program.request(2)).says('Blue.');
  await lead.idle();
  const rows = readTranscript(second.process.transcript);
  assert.deepEqual(rows.map((row) => row.step_index), rows.map((_, index) => index));
  assert.deepEqual(rows.map((row) => [row.source, row.type]), [['USER_EXPLICIT', 'USER_INPUT'], ['MODEL', 'PLANNER_RESPONSE'], ['MODEL', 'GENERIC'],
    ['MODEL', 'PLANNER_RESPONSE'], ['MODEL', 'GENERIC'], ['SYSTEM_SDK', 'USER_INPUT'], ['MODEL', 'PLANNER_RESPONSE']]);
});
