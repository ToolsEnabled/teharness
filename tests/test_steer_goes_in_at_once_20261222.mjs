#!/usr/bin/env node
/**
 * A steer typed by a person goes in at once on local and custom models. Before, it waited until the model had finished
 * its answer and all tool calls of that step, which took up to three hours. Now the answer is stopped and handed back
 * to the model as its notes, and a tool that takes longer than a few seconds goes on in the background.
 *
 * A queued message typed by a person waits for such an answer at most two minutes. Everything else waits for the step.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { addModel, busyLead, cleanup, fixture, holds, leadApi, modelServer, openHub, until, userRows } from './fixture-local-lead.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BY_HAND = { 'x-teharness-client': 'terminal' };
const steer = (lead, text, extra = {}, headers = BY_HAND) => lead.send(text, { busyAction: 'steer', ...extra }, headers);
const queue = (lead, text, extra = {}, headers = BY_HAND) => lead.send(text, extra, headers);
// The same rules with short times, so that no test waits for minutes.
const QUICK = { midTurnTimes: { cutAfterMs: 1_500, cutPauseMs: 4_000, writingMs: 3_000, flowMs: 1_000, toolGraceMs: 300, firstOutputMs: 1_500 } };

const toolResults = (call) => call.messages.filter((m) => m.role === 'tool').map((m) => m.content);
const lastReply = async (lead) => (await lead.rows()).findLast((row) => row.role === 'assistant');
const shows = (lead, text) => until(async () => { const reply = await lastReply(lead); return `${reply.thinking}${reply.text}`.includes(text); }, `"${text}" on the screen`);
const toolRuns = (lead) => until(async () => (await lead.rows()).some((row) => row.toolEvents?.some((e) => e.status === 'running')), 'the tool to run');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('a steer stops a long answer at once, and the model gets its unfinished answer back as notes', async (t) => {
  const { model, lead, second } = await busyLead(t);
  second.thinks('The north wall needs two coats. ');
  second.thinks('The south wall can wait. ');
  second.writes('I paint the north wall');
  await shows(lead, 'I paint the north wall');
  const pressed = performance.now();
  const sent = await steer(lead, 'Use blue paint.');
  assert.equal(sent.queued, undefined);
  assert.equal(sent.delivery, 'steered');
  const third = await model.call(2);
  assert.ok(third.at - pressed < 1_500, `${third.at - pressed} ms`);
  assert.equal(second.stopped, true, 'the long answer was stopped');
  assert.equal(toolResults(third).length, 1, 'the work of the turn is still there');
  const [notes, message] = third.messages.slice(-2);
  assert.equal(notes.role, 'assistant');
  assert.match(notes.content, /The north wall needs two coats\. The south wall can wait\.[^]*I paint the north wall/);
  assert.equal(message.role, 'user');
  assert.match(message.content, /Use blue paint\.$/);

  third.runs('echo two', 'Blue it is.');
  const fourth = await model.call(3);
  assert.equal(holds(fourth, 'Use blue paint.'), 1);
  fourth.says('The house is blue.');
  await lead.idle();
  assert.equal(model.calls.length, 4, 'no turn of its own was started');
  const rows = await lead.rows();
  assert.deepEqual(rows.map((row) => row.role), ['user', 'assistant', 'user', 'assistant']);
  assert.match(rows[1].text, /first wall[^]*I paint the north wall/);
  assert.equal(rows[2].text, 'Use blue paint.');
  assert.equal(rows[2].steering, 'steered');
  assert.match(rows[3].text, /Blue it is[^]*The house is blue/);
  assert.doesNotMatch(rows[3].text, /north wall/, 'the part below does not repeat the part above');
  assert.equal(rows.some((row) => row.streaming || row.turnFailed), false);
  assert.equal(lead.saved().inflight, undefined);
});

test('a steer also shows its answer once when the turn used no tool', async (t) => {
  const { model, lead } = await fixture(t);
  await lead.send('Paint the house.');
  const first = await model.call(0);
  first.writes('I think about');
  await shows(lead, 'I think about');
  await steer(lead, 'Use blue paint.');
  (await model.call(1)).says('Blue it is.');
  await lead.idle();
  const rows = await lead.rows();
  assert.deepEqual(rows.map((row) => row.text), ['Paint the house.', 'I think about', 'Use blue paint.', 'Blue it is.']);
});

test('a tool that ends soon is waited for', async (t) => {
  const { model, lead, second } = await busyLead(t);
  second.runs('sleep 0.6; echo done-42');
  await toolRuns(lead);
  await steer(lead, 'Use blue paint.');
  const third = await model.call(2);
  assert.match(toolResults(third)[1], /exit_code: 0[^]*done-42/);
  assert.match(third.users.at(-1), /Use blue paint\.$/);
  third.says('Blue.');
  await lead.idle();
});

test('a long command goes on in the background; the steer goes in, and the result follows by itself', async (t) => {
  const { workspace, model, lead, second } = await busyLead(t, { options: QUICK });
  second.runs('echo started; sleep 2.5; echo finished-77 | tee done.txt', 'I start the long one.');
  await until(async () => (await lastReply(lead)).toolEvents.length === 2, 'the command to start');
  await sleep(200);
  const pressed = performance.now();
  await steer(lead, 'What do you see so far?');
  const third = await model.call(2);
  assert.ok(third.at - pressed < 1_800, `${third.at - pressed} ms`);
  assert.match(toolResults(third)[1], /Still running after \d+ s[^]*Do not start it again[^]*To stop it: kill -TERM -- -\d+[^]*Output so far:[^]*started/);
  assert.doesNotMatch(toolResults(third)[1], /finished-77/);
  assert.match(third.users.at(-1), /What do you see so far\?$/);
  assert.equal(fs.existsSync(path.join(workspace, 'done.txt')), false);

  third.runs('echo meanwhile', 'It has started.');
  const fourth = await model.call(3);
  assert.match(toolResults(fourth)[2], /meanwhile/, 'the lead works on while the command runs');
  fourth.says('I wait for it.');
  await until(async () => /still runs in the background/.test((await lastReply(lead)).statusLine || ''), 'the line that says what it waits for');
  assert.equal((await lead.view()).status, 'working');
  const fifth = await model.call(4);
  assert.equal(fs.readFileSync(path.join(workspace, 'done.txt'), 'utf8'), 'finished-77\n', 'nothing was broken off');
  assert.match(fifth.users.at(-1), /^\[Result of the call that went on in the background, after \d+ s: run_command: echo started[^]*exit_code: 0[^]*finished-77/);
  assert.match(fifth.messages.at(-2).content, /I wait for it\./);
  fifth.says('It has finished.');
  await lead.idle();
  assert.equal(model.calls.length, 5);
  const rows = await lead.rows();
  assert.deepEqual(rows.map((row) => row.role), ['user', 'assistant', 'user', 'assistant']);
  const long = rows[1].toolEvents[1];
  assert.equal(long.status, 'done');
  assert.match(long.output, /finished-77/, 'the row of the command shows its real result');
  assert.ok(long.durationMs >= 2_000, String(long.durationMs));
});

for (const [how, end] of [
  ['the turn is stopped', async ({ hub, lead }) => { await hub.api(`/api/leads/${lead.id}/interrupt`, {}); }],
  ['the turn fails', async ({ model }) => { model.calls[2].fails(400, 'this request is not accepted'); }],
]) {
  test(`a command in the background leaves nothing behind when ${how}`, async (t) => {
    const ctx = await busyLead(t, { options: QUICK });
    const { workspace, model, lead, second } = ctx;
    second.runs('sleep 60 & echo $! > child.txt; echo $$ > shell.txt; wait');
    await until(() => fs.existsSync(path.join(workspace, 'shell.txt')) && fs.readFileSync(path.join(workspace, 'shell.txt'), 'utf8').trim(), 'the command to run');
    const pids = ['child.txt', 'shell.txt'].map((name) => Number(fs.readFileSync(path.join(workspace, name), 'utf8')));
    cleanup(t, () => { for (const pid of pids) if (alive(pid)) process.kill(pid, 'SIGKILL'); });
    await steer(lead, 'Use blue paint.');
    await model.call(2);
    assert.deepEqual(pids.map(alive), [true, true], 'it goes on');
    model.auto = (call) => call.says('Blue.');
    await end(ctx);
    await until(() => !pids.some(alive), 'the whole process group to end', 5_000);
    await lead.idle();
    assert.equal(userRows(await lead.rows(), 'Use blue paint.').length, 1);
    assert.equal((await lead.rows()).some((row) => row.toolEvents?.some((e) => e.status === 'running')), false, 'no row still says running');
  });
}

test('calls that have not started when a steer comes in do not run, and the model is told so', async (t) => {
  const { workspace, model, lead, second } = await busyLead(t, { options: QUICK });
  const plan = path.join(workspace, 'plan.txt');
  second.calls([['run_command', { command: 'sleep 1.5; echo over' }], ['write_file', { path: 'plan.txt', content: 'red' }]]);
  await toolRuns(lead);
  await steer(lead, 'Write blue, not red.');
  const third = await model.call(2);
  const [, running, notStarted] = toolResults(third);
  assert.match(running, /^Still running/);
  assert.match(notStarted, /^Not run: a message from the user came in/);
  assert.equal(third.messages.filter((m) => m.role === 'tool').length, 3, 'every call has a result');
  assert.equal(fs.existsSync(plan), false);
  third.calls([['write_file', { path: 'plan.txt', content: 'blue' }]]);
  await model.call(3);
  assert.equal(fs.readFileSync(plan, 'utf8'), 'blue');
  model.auto = (call) => call.says('Blue.');
  model.calls[3].says('Blue.');
  await lead.idle();
});

test('a steer in the middle of file writes never leaves half a file', async (t) => {
  const { workspace, model, lead, second } = await busyLead(t);
  let call = second;
  let written = 0;
  for (let round = 1; round <= 5; round += 1) {
    const name = `wall-${round}.txt`;
    const content = 'blue '.repeat(200_000);
    call.writes('Now the file. ');
    await shows(lead, 'Now the file.');
    // The answer with the file write and the steer arrive together.
    call.calls([['write_file', { path: name, content }]]);
    await sleep(round - 1);
    await steer(lead, `Steer ${round}.`);
    call = await model.call(call.index + 1);
    if (!holds(call, `Steer ${round}.`)) {
      call.thinks('Written.'); // the steer came after this request; it goes in at its first word
      call = await model.call(call.index + 1);
    }
    assert.equal(holds(call, `Steer ${round}.`), 1);
    const file = path.join(workspace, name);
    if (!fs.existsSync(file)) continue;
    written += 1;
    assert.equal(fs.statSync(file).size, content.length, 'the whole file');
    assert.equal(toolResults(call).some((text) => text.includes(name)), true, 'and the model knows that it was written');
  }
  t.diagnostic(`${written} of 5 files were written before the steer went in`);
  call.says('Done.');
  await lead.idle();
});

test('two steers one after the other both go in at once, in order', async (t) => {
  const { model, lead, second } = await busyLead(t);
  second.thinks('The north wall needs two coats.');
  await shows(lead, 'two coats');
  await steer(lead, 'Use blue paint.');
  const third = await model.call(2);
  third.thinks('Blue, then.');
  await shows(lead, 'Blue, then.');
  await steer(lead, 'No, green.');
  const fourth = await model.call(3);
  assert.equal(third.stopped, true, 'no pause between two steers');
  const texts = fourth.messages.map((m) => String(m.content));
  const places = ['two coats', 'Use blue paint.', 'Blue, then.', 'No, green.'].map((text) => texts.findLastIndex((content) => content.includes(text)));
  assert.deepEqual([...places].sort((a, b) => a - b), places, 'everything is there, in the order in which it happened');
  assert.equal(new Set(places).size, 4);
  fourth.says('Green.');
  await lead.idle();
  assert.deepEqual((await lead.rows()).filter((row) => row.role === 'user').map((row) => row.text), ['Paint the house.', 'Use blue paint.', 'No, green.']);
});

test('a steer in the moment the turn ends is delivered once', async (t) => {
  const { model, hub, lead } = await fixture(t);
  for (const delay of [0, 0, 1, 2, 4, 8, 15, 30]) {
    const from = model.calls.length;
    const text = `Blue paint ${from}.`;
    model.auto = null;
    await lead.send('Paint the house.', { requestId: randomUUID() });
    const first = await model.call(from);
    first.writes('Almost done. ');
    await shows(lead, 'Almost done.');
    model.auto = (call) => call.says('Blue.');
    first.ends();
    if (delay) await sleep(delay);
    await steer(lead, text);
    await lead.idle();
    await until(() => model.calls.slice(from).some((call) => holds(call, text)), 'the model to get the steer');
    await lead.idle();
    for (const call of model.calls.slice(from)) assert.ok(holds(call, text) <= 1, `${delay} ms: never twice in one request`);
    assert.equal(userRows(await lead.rows(), text).length, 1, `${delay} ms: once in the conversation`);
    assert.equal(lead.saved().inflight, undefined);
    assert.equal(hub.live().leads.find((entry) => entry.id === lead.id).queue?.length || 0, 0);
  }
});

test('with messages waiting, the steer goes in first and the others keep their order', async (t) => {
  const { model, lead, second } = await busyLead(t);
  second.thinks('The north wall needs two coats.');
  await shows(lead, 'two coats');
  await queue(lead, 'First: buy brushes.');
  await queue(lead, 'Second: call the roof team.', { origin: 'agent' }, {});
  await steer(lead, 'Use blue paint.');
  const third = await model.call(2);
  assert.equal(holds(third, 'Use blue paint.'), 1);
  assert.equal(holds(third, 'buy brushes') + holds(third, 'roof team'), 0, 'the steer goes in alone');
  assert.equal((await lead.view()).queue.count, 2);
  third.runs('echo two', 'Blue it is.');
  const fourth = await model.call(3);
  assert.match(fourth.users.at(-1), /First: buy brushes\.[^]*Second: call the roof team\./);
  fourth.says('Done.');
  await lead.idle();
  assert.deepEqual((await lead.rows()).filter((row) => row.role === 'user').map((row) => row.text),
    ['Paint the house.', 'Use blue paint.', 'First: buy brushes.', 'Second: call the roof team.']);
});

test('a steer with several lines arrives as one message, word for word', async (t) => {
  const { model, lead, second } = await busyLead(t);
  second.thinks('The north wall needs two coats.');
  await shows(lead, 'two coats');
  const text = 'Use blue paint:\n\n1. the door\n2. the "window"\n\n```sh\necho "$HOME" | wc -c\n```\n/not a command';
  await steer(lead, text);
  const third = await model.call(2);
  assert.ok(third.users.at(-1).endsWith(text), third.users.at(-1));
  third.says('Blue.');
  await lead.idle();
  assert.equal(userRows(await lead.rows(), text).length, 1);
});

for (const [name, command, objective, done] of [
  ['goal', '/goal Paint everything blue', 'Paint everything blue', '<!-- GOAL_ACHIEVED -->'],
  ['loop', '/loop 10m Look at the paint', 'Look at the paint', ''],
  ['scheduler', '/scheduler Watch the paint dry', 'Watch the paint dry', '<!-- SCHEDULER_DONE -->'],
  ['hillclimb', '/hillclimb Make it bluer', 'Make it bluer', ''],
]) {
  test(`/${name} sent as a steer goes into the running turn, and the turn counts as its first`, async (t) => {
    const { model, hub, lead, second } = await busyLead(t);
    second.thinks('The north wall needs two coats.');
    await shows(lead, 'two coats');
    const sent = await hub.api(`/api/leads/${lead.id}/${name}`, { command, mode: 'ACT', busyAction: 'steer' }, { headers: BY_HAND });
    assert.ok(sent.status < 300, JSON.stringify(sent.json).slice(0, 300));
    const third = await model.call(2);
    assert.equal(second.stopped, true);
    assert.equal(toolResults(third).length, 1, 'the model keeps the work of the turn');
    assert.ok(third.users.at(-1).includes(objective), third.users.at(-1).slice(0, 300));
    assert.equal((await lead.view()).queue.count, 0);
    model.auto = (call) => call.says(`Next. ${done}`);
    third.says(`Understood. ${done}`);
    await until(async () => (await lead.view())[name]?.turnsCompleted >= 1, 'the turn to be counted');
    const settled = (await lead.view())[name];
    assert.equal(settled.objective || settled.prompt, objective);
    if (name === 'goal') assert.equal(settled.status, 'achieved');
    await hub.api(`/api/leads/${lead.id}/${name}`, { command: `/${name} ${name === 'goal' ? 'clear' : 'stop'}` }, { headers: BY_HAND });
    const rows = await lead.rows();
    assert.equal(rows.filter((row) => row.role === 'user' && row.text.includes(objective)).length, 1);
    assert.deepEqual(rows.slice(0, 4).map((row) => row.role), ['user', 'assistant', 'user', 'assistant']);
  });
}

for (const name of ['event-owner', 'task-owner', 'event-planner']) {
  test(`/${name} sent as a steer goes into the running turn, and the turn counts as its first`, async (t) => {
    const { model, hub, lead, second } = await busyLead(t);
    second.thinks('The north wall needs two coats.');
    await shows(lead, 'two coats');
    const sent = await hub.api(`/api/leads/${lead.id}/${name}`, { command: `/${name} Look after the paint`, mode: 'ACT', busyAction: 'steer' }, { headers: BY_HAND });
    assert.ok(sent.status < 300, JSON.stringify(sent.json).slice(0, 300));
    const third = await model.call(2);
    assert.equal(toolResults(third).length, 1, 'the model keeps the work of the turn');
    assert.ok(third.users.at(-1).includes('Look after the paint'), third.users.at(-1).slice(0, 300));
    third.says('Understood. <!-- OWNER_DONE -->');
    const plan = await until(async () => { const { ownerPlan } = await lead.view(); return ownerPlan?.turnsCompleted >= 1 && ownerPlan; }, 'the turn to be counted');
    assert.equal(plan.status, 'completed');
    assert.equal(model.calls.length, 3);
    assert.deepEqual((await lead.rows()).slice(0, 4).map((row) => row.role), ['user', 'assistant', 'user', 'assistant']);
  });
}

test('a steer of another agent waits for the end of the step, as before', async (t) => {
  const { model, lead, second } = await busyLead(t, { options: QUICK });
  second.thinks('The north wall needs two coats.');
  await shows(lead, 'two coats');
  const sent = await steer(lead, 'I am the roof lead. The ladder is broken.', { origin: 'agent' });
  assert.equal(sent.delivery, 'steered');
  await sleep(2_500);
  assert.equal(second.stopped, false);
  assert.equal(model.calls.length, 2);
  second.runs('sleep 1.2; echo two');
  const third = await model.call(2);
  assert.match(toolResults(third)[1], /exit_code: 0/, 'nor does it send a tool to the background');
  assert.equal(holds(third, 'The ladder is broken.'), 1);
  third.says('Fine.');
  await lead.idle();
  assert.equal(model.calls.length, 3);
});

test('after a change of the model a steer goes to the new model', async (t) => {
  const { model, hub, lead, second } = await busyLead(t, { models: ['fixture-model', 'bigger-model'] });
  second.thinks('The north wall needs two coats.');
  await shows(lead, 'two coats');
  const patched = await hub.api(`/api/leads/${lead.id}`, { model: 'bigger-model' }, { method: 'PATCH' });
  assert.ok(patched.status < 300, JSON.stringify(patched.json).slice(0, 300));
  await steer(lead, 'Use blue paint.');
  const third = await model.call(2);
  assert.equal(third.modelId, 'bigger-model');
  assert.equal(holds(third, 'Use blue paint.'), 1);
  third.says('Blue.');
  await lead.idle();
  assert.equal(userRows(await lead.rows(), 'Use blue paint.').length, 1);
});

test('a local server that is still reading the conversation is not stopped before its first word', async (t) => {
  const { model, lead, second } = await busyLead(t);
  await steer(lead, 'Use blue paint.');
  await sleep(700);
  assert.equal(second.stopped, false, 'it would have to read everything again');
  assert.equal(userRows(await lead.rows(), 'Use blue paint.').length, 1, 'the screen shows the steer already');
  second.thinks('The north');
  const third = await model.call(2);
  assert.equal(second.stopped, true);
  assert.match(third.users.at(-1), /Use blue paint\.$/);
  third.says('Blue.');
  await lead.idle();
});

test('a server that sends nothing at all does not hold a steer up for long', async (t) => {
  const { model, lead, second } = await busyLead(t, { options: QUICK });
  const pressed = performance.now();
  await steer(lead, 'Use blue paint.');
  const third = await model.call(2);
  assert.ok(third.at - pressed < 4_000, `${third.at - pressed} ms`);
  assert.equal(second.stopped, true);
  third.says('Blue.');
  await lead.idle();
});

test('a steer goes in with the next try when the model server was busy', async (t) => {
  const { model, lead, second } = await busyLead(t, { options: { transientRetryDelaysMs: [400, 400] } });
  second.fails(503, 'busy');
  await until(async () => /retrying/.test((await lastReply(lead)).statusLine || ''), 'the retry wait');
  await steer(lead, 'Use blue paint.');
  const third = await model.call(2);
  assert.equal(holds(third, 'Use blue paint.'), 1);
  third.says('Blue.');
  await lead.idle();
  assert.equal(model.calls.length, 3);
});

test('while a lead only waits for a command in the background, messages still come in', async (t) => {
  const { model, lead, second } = await busyLead(t, { options: QUICK });
  second.runs('sleep 5; echo done-42');
  await toolRuns(lead);
  await steer(lead, 'Use blue paint.');
  (await model.call(2)).says('Blue. I wait for the command.');
  await until(async () => /still runs in the background/.test((await lastReply(lead)).statusLine || ''), 'the wait');
  const queuedAt = performance.now();
  await queue(lead, 'I am the roof lead.', { origin: 'agent' }, {});
  const fourth = await model.call(3);
  assert.ok(fourth.at - queuedAt < 2_500, `${fourth.at - queuedAt} ms`);
  assert.match(fourth.users.at(-1), /I am the roof lead\.$/);
  fourth.says('Hello roof.');
  await until(async () => /still runs in the background/.test((await lastReply(lead)).statusLine || ''), 'the wait again');
  const pressed = performance.now();
  await steer(lead, 'And a green door.');
  const fifth = await model.call(4);
  assert.ok(fifth.at - pressed < 1_000, `${fifth.at - pressed} ms`);
  assert.match(fifth.users.at(-1), /And a green door\.$/);
  fifth.says('Green door.');
  const sixth = await model.call(5);
  assert.match(sixth.users.at(-1), /^\[Result of the call that went on in the background[^]*done-42/);
  sixth.says('All done.');
  await lead.idle();
  assert.equal(model.calls.length, 6);
});

test('a steer that cannot be saved is refused and changes nothing', async (t) => {
  const { model, hub, lead, second } = await busyLead(t);
  second.writes('I paint the north wall');
  await shows(lead, 'I paint the north wall');
  const { store } = hub.instance;
  const save = store.saveSync;
  store.saveSync = () => false;
  const refused = await hub.api(`/api/leads/${lead.id}/message`, { text: 'Use blue paint.', busyAction: 'steer' }, { headers: BY_HAND });
  store.saveSync = save;
  assert.equal(refused.status, 503);
  await sleep(300);
  assert.equal(second.stopped, false);
  assert.deepEqual((await lead.rows()).map((row) => row.role), ['user', 'assistant']);
  second.writes(' and the door.');
  second.ends();
  await lead.idle();
  assert.equal(model.calls.length, 2);
  assert.match((await lead.rows())[1].text, /first wall[^]*I paint the north wall and the door\./);
});

// A crash can happen at any moment after the hub said "received". These are the states it can leave behind.
test('a crash right after a steer was accepted neither loses nor doubles it', async (t) => {
  const { dir, workspace, model, hub, lead, second } = await busyLead(t);
  const text = 'Use blue paint.';
  const copy = async (name) => {
    await hub.instance.store.flush();
    const to = path.join(dir, name);
    fs.cpSync(hub.stateDir, to, { recursive: true, filter: (from) => !from.includes('.teharness-writers') });
    return to;
  };
  const mix = (name, { stateFrom, conversationFrom }) => {
    const to = path.join(dir, name);
    fs.cpSync(stateFrom, to, { recursive: true });
    fs.cpSync(path.join(conversationFrom, 'lead-history'), path.join(to, 'lead-history'), { recursive: true });
    return to;
  };
  second.writes('I paint the north wall');
  await shows(lead, 'I paint the north wall');
  const before = await copy('s-before');
  // The steer is on the disk before the model or the client hear about it: the first of its two saves.
  const { store } = hub.instance;
  const save = store.saveSync;
  let atFirstSave = null;
  store.saveSync = (state, options) => {
    const saved = save(state, options);
    if (saved && !atFirstSave && state.leads.find((entry) => entry.id === lead.id)?.inflight?.landing) {
      atFirstSave = path.join(dir, 's-first-save');
      fs.cpSync(hub.stateDir, atFirstSave, { recursive: true, filter: (from) => !from.includes('.teharness-writers') });
    }
    return saved;
  };
  const request = { requestId: randomUUID(), busyAction: 'steer' };
  await lead.send(text, request, BY_HAND);
  store.saveSync = save;
  const third = await model.call(2);
  assert.equal(holds(third, text), 1);
  const accepted = await copy('s-accepted');
  third.runs('echo three', 'Blue it is.');
  const fourth = await model.call(3);
  const read = await copy('s-read');
  fourth.says('The house is blue.');
  await lead.idle();
  await hub.close();
  assert.ok(atFirstSave);

  const states = {
    'after the first save, before the model got it': atFirstSave,
    'after the model got it, before it answered': accepted,
    'after the answer, before that was noted': mix('m-1', { stateFrom: accepted, conversationFrom: read }),
    'after the answer': read,
    // The hub died before it could say "received": the client sends the same steer again.
    'between the two files of its first save': mix('m-2', { stateFrom: before, conversationFrom: atFirstSave }),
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
    if (stateDir.endsWith('m-2')) {
      assert.equal(userRows(await again.rows(), text).length, 0, `${when}: no half a steer`);
      await again.send(text, request, BY_HAND);
    }
    await until(() => model.calls.length > from, `a model request (${when})`);
    await again.idle(`the recovered turn (${when})`);
    const rows = await again.rows();
    assert.equal(userRows(rows, text).length, 1, `${when}: once in the conversation`);
    const calls = model.calls.slice(from);
    assert.ok(calls.some((call) => holds(call, text)), `${when}: the model got it`);
    for (const call of calls) assert.ok(holds(call, text) <= 1, `${when}: never twice in one request`);
    assert.equal(rows.some((row) => row.streaming), false, `${when}: nothing hangs`);
    assert.equal(again.saved().inflight, undefined, when);
    // The client never heard back and sends it again: the hub knows the request.
    if (!stateDir.endsWith('m-2')) {
      const replay = await again.send(text, request, BY_HAND);
      assert.equal(replay.replayed, true, when);
      assert.equal(userRows(await again.rows(), text).length, 1, `${when}: a second try does not double it`);
    }
    await next.close();
    model.auto = null;
  }
});

test('a stop keeps an unread steer in the conversation and starts nothing', async (t) => {
  const { model, hub, lead, second } = await busyLead(t);
  second.thinks('The north wall needs two coats.');
  await shows(lead, 'two coats');
  await steer(lead, 'Use blue paint.');
  await model.call(2);
  await hub.api(`/api/leads/${lead.id}/interrupt`, {});
  await lead.idle();
  await sleep(300);
  assert.equal(model.calls.length, 3);
  assert.equal(userRows(await lead.rows(), 'Use blue paint.').length, 1);
  await lead.send('Go on.');
  assert.equal(holds(await model.call(3), 'Use blue paint.'), 1, 'the next turn knows it');
  model.calls[3].says('Blue.');
  await lead.idle();
});

test('a queued message typed by a person cuts into a long answer after two minutes at the latest', async (t) => {
  const { model, lead, second } = await busyLead(t, { options: QUICK });
  second.thinks('The north wall needs two coats.');
  await shows(lead, 'two coats');
  const sentAt = performance.now();
  const sent = await queue(lead, 'Use blue paint.');
  assert.equal(sent.queued, true);
  assert.equal(sent.statusLine, 'after this step, within 1 min');
  const thinking = setInterval(() => { if (!second.stopped) second.thinks('More thoughts. '); }, 100);
  cleanup(t, () => clearInterval(thinking));
  const third = await model.call(2);
  const waited = third.at - sentAt;
  assert.ok(waited >= 1_400 && waited < 4_500, `${waited} ms`);
  assert.equal(second.stopped, true);
  const [notes, message] = third.messages.slice(-2);
  assert.match(notes.content, /two coats[^]*More thoughts\./);
  assert.match(message.content, /^\[1 new message arrived while you were working\][^]*from the terminal[^]*Use blue paint\.$/);
  assert.equal(toolResults(third).length, 1);
  third.says('Blue.');
  await lead.idle();
  assert.equal(model.calls.length, 3, 'no turn of its own was started');
  assert.deepEqual((await lead.rows()).map((row) => row.role), ['user', 'assistant', 'user', 'assistant']);
});

test('the queue line names the real time, and counts from when the message was sent', async (t) => {
  const { model, hub, lead, second } = await busyLead(t);
  second.thinks('The north wall needs two coats.');
  await shows(lead, 'two coats');
  assert.equal((await queue(lead, 'Use blue paint.')).statusLine, 'after this step, within 2 min');
  const { previews } = (await lead.view()).queue;
  assert.equal(previews[0].statusLine, 'after this step, within 2 min');
  await hub.api(`/api/leads/${lead.id}/queue/${previews[0].id}`, undefined, { method: 'DELETE' });
  assert.equal((await queue(lead, 'I am the roof lead.', { origin: 'agent' })).statusLine, 'after this step');
  second.runs('sleep 1');
  await toolRuns(lead);
  assert.equal((await queue(lead, 'Then call me.')).statusLine, 'after this step', 'a tool is never stopped for it');
  (await model.call(2)).says('Done.');
  await lead.idle();
});

test('no tool is stopped or put into the background for a queued message', async (t) => {
  const { model, lead, second } = await busyLead(t, { options: QUICK });
  second.runs('sleep 3; echo done-42');
  await toolRuns(lead);
  await queue(lead, 'Use blue paint.');
  const third = await model.call(2);
  assert.match(toolResults(third)[1], /exit_code: 0[^]*done-42/);
  assert.equal(holds(third, 'Use blue paint.'), 1);
  third.says('Blue.');
  await lead.idle();
});

test('an answer is not stopped again for queued messages within the pause', async (t) => {
  const { model, lead, second } = await busyLead(t, { options: QUICK });
  second.thinks('The north wall needs two coats.');
  await queue(lead, 'Use blue paint.');
  const third = await model.call(2);
  third.thinks('Blue, then.');
  await shows(lead, 'Blue, then.');
  await queue(lead, 'And a green door.');
  const fourth = await model.call(3);
  assert.ok(fourth.at - second.closedAt >= 3_900, `${fourth.at - second.closedAt} ms between two stops`);
  assert.equal(holds(fourth, 'And a green door.'), 1);
  fourth.says('Fine.');
  await lead.idle();
});

test('an answer that quickly writes its reply may finish it, a slow or endless one may not', async (t) => {
  const { model, lead, second } = await busyLead(t, { options: QUICK });
  const writes = (call, chars) => {
    const timer = setInterval(() => { if (!call.stopped) call.writes('x'.repeat(chars)); }, 50);
    cleanup(t, () => clearInterval(timer));
    return () => clearInterval(timer);
  };
  // Quick: finished after 2.4 s, although the message was due after 1.5 s.
  second.writes('The report: ');
  const stop = writes(second, 40);
  await queue(lead, 'Use blue paint.');
  await sleep(2_400);
  stop();
  assert.equal(second.stopped, false);
  second.ends();
  const third = await model.call(2);
  assert.equal(holds(third, 'Use blue paint.'), 1, 'it starts the next turn right away');

  // Slow: 40 characters a second do not count as quick, so it is stopped when the message is due.
  third.writes('The next report: ');
  const stopSlow = writes(third, 2);
  await queue(lead, 'And a green door.');
  const fourth = await model.call(3);
  stopSlow();
  assert.equal(third.stopped, true);
  assert.equal(holds(fourth, 'And a green door.'), 1);

  // Endless: it gets writingMs, and the pause after the last stop is over by then.
  await sleep(1_200);
  fourth.writes('The last report: ');
  const began = performance.now();
  const stopEndless = writes(fourth, 40);
  await queue(lead, 'And call me.');
  const fifth = await model.call(4);
  stopEndless();
  assert.equal(fourth.stopped, true);
  assert.ok(fourth.closedAt - began >= 2_800, `${fourth.closedAt - began} ms`);
  fifth.says('Done.');
  await lead.idle();
});

test('who counts as a person is the same for steers and for queued messages', async (t) => {
  const { isTypedByPerson } = await import('../server/lib/queue-landing.mjs');
  const { model, lead, hub, second } = await busyLead(t);
  second.thinks('The north wall needs two coats.');
  await shows(lead, 'two coats');
  const older = () => ({ allowAutoRoute: false, requestId: randomUUID() }); // a window opened before windows named themselves
  const senders = [
    ['a terminal window', true, {}, { 'x-teharness-client': 'terminal' }],
    ['a terminal in the browser', true, {}, { 'x-teharness-client': 'browser window' }],
    ['a browser', true, {}, { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64)' }],
    ['the command line, typed by hand', true, {}, { 'x-teharness-client': 'command line' }],
    ['an older terminal window', true, older(), {}],
    ['a message signed by an agent', false, { origin: 'agent' }, BY_HAND],
    ['an automation', false, { origin: 'automation' }, BY_HAND],
    ['a made-up message', false, { synthetic: true }, BY_HAND],
    ['a script that uses the command line', false, {}, { 'x-teharness-client': 'command line script' }],
    ['a relay', false, {}, { 'user-agent': 'relay-script/1.0' }],
    ['some other Node program', false, {}, {}],
  ];
  const withToken = await hub.api(`/api/leads/${lead.id}/message`, { text: 'With a run token.', busyAction: 'steer' }, { headers: { ...BY_HAND, 'x-teharness-run-token': 'thrun_x' } });
  assert.equal(withToken.status, 403, 'the token of a working agent sends no messages at all');
  const waiting = () => hub.live().leads.find((entry) => entry.id === lead.id).queue;
  for (const [who, person, extra, headers] of senders) {
    const sent = await queue(lead, `From ${who}.`, extra, headers);
    assert.equal(/within/.test(sent.statusLine), person, `${who}: ${sent.statusLine}`);
    assert.equal(isTypedByPerson(waiting().at(-1).from), person, `${who}: ${waiting().at(-1).from}`);
    await hub.api(`/api/leads/${lead.id}/queue/${sent.queueId}`, undefined, { method: 'DELETE' });
  }
  for (const [who, person, extra, headers] of senders.filter(([, person]) => !person)) {
    await steer(lead, `Steer from ${who}.`, extra, headers);
    assert.equal(second.stopped, person, who);
  }
  const people = senders.filter(([, person]) => person);
  let call = second;
  for (const [who, , extra, headers] of people) {
    await steer(lead, `Steer from ${who}.`, extra.requestId ? older() : extra, headers);
    const next = await model.call(call.index + 1);
    assert.equal(call.stopped, true, who);
    next.thinks(`Heard ${who}.`);
    await shows(lead, `Heard ${who}.`);
    call = next;
  }
  call.says('Everybody was heard.');
  await lead.idle();
});

test('the command line says whether a person typed the command', async (t) => {
  const { hub, lead, second } = await busyLead(t);
  const child = spawn(process.execPath, [path.join(ROOT, 'bin', 'teharness.mjs'), 'run', 'Use blue paint.', '--url', hub.url, '--lead', lead.id, '--timeout', '60'], {
    env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_OPTIONS: '' }, stdio: 'ignore',
  });
  cleanup(t, () => child.kill());
  const inMemory = hub.live().leads.find((entry) => entry.id === lead.id);
  await until(() => inMemory.queue?.length, 'the command to be queued');
  assert.equal(inMemory.queue[0].from, 'a program (command line script)');
  child.kill();
  inMemory.queue = [];
  second.says('Done.');
  await lead.idle();
});

test('a waiting message can still be edited, removed and stopped while the model writes', async (t) => {
  const { model, hub, lead, second } = await busyLead(t, { options: QUICK });
  second.thinks('The north wall needs two coats.');
  await shows(lead, 'two coats');
  const first = await queue(lead, 'Use red paint.');
  const removed = await queue(lead, 'And a green door.');
  const patched = await hub.api(`/api/leads/${lead.id}/queue/${first.queueId}`, { text: 'Use blue paint.' }, { method: 'PATCH' });
  assert.match(JSON.stringify(patched.json.queue.previews[0]), /Use blue paint\./);
  assert.equal(patched.json.queue.previews[0].statusLine, 'after this step, within 1 min');
  await hub.api(`/api/leads/${lead.id}/queue/${removed.queueId}`, undefined, { method: 'DELETE' });
  const third = await model.call(2);
  assert.equal(holds(third, 'Use blue paint.'), 1);
  assert.equal(holds(third, 'red paint') + holds(third, 'green door'), 0);
  third.says('Blue.');
  await lead.idle();
});

test('when the message cannot be saved, the answer is not stopped for it', async (t) => {
  const { model, hub, lead, second } = await busyLead(t, { options: QUICK });
  const { store } = hub.instance;
  const save = store.saveSync;
  let refused = 0;
  store.saveSync = (state, options) => {
    if (!state.leads.find((entry) => entry.id === lead.id)?.inflight?.landing) return save(state, options);
    refused += 1;
    return false;
  };
  second.writes('I paint the north wall');
  await queue(lead, 'Use blue paint.');
  await until(() => refused >= 2, 'two tries');
  assert.equal(second.stopped, false);
  assert.equal((await lead.view()).queue.count, 1);
  store.saveSync = save;
  const third = await model.call(2);
  assert.equal(holds(third, 'Use blue paint.'), 1);
  third.says('Blue.');
  await lead.idle();
  const rows = await lead.rows();
  assert.deepEqual(rows.map((row) => row.role), ['user', 'assistant', 'user', 'assistant']);
  assert.match(rows[1].text, /I paint the north wall/);
});

test('when a waiting message is due', async () => {
  const { landingDueAt, landingHint } = await import('../server/lib/queue-landing.mjs');
  const at = (second) => new Date(Date.UTC(2026, 11, 22, 8, 0, second)).toISOString();
  const start = Date.parse(at(0));
  const byHand = { at: at(10), from: 'the terminal' };
  const relay = { at: at(0), from: 'another agent' };
  const minutes = (dueAt) => (dueAt - start) / 60_000;
  assert.equal(landingDueAt([relay]), null, 'nobody waits');
  assert.equal(landingDueAt([]), null);
  assert.equal(minutes(landingDueAt([relay, byHand, { ...byHand, at: at(50) }])), 2 + 10 / 60, 'two minutes after the first one typed by a person');
  assert.equal(minutes(landingDueAt([byHand], { lastCutAt: start })), 5, 'five minutes after the last stop');
  assert.equal(minutes(landingDueAt([byHand], { writingSince: start })), 3, 'three minutes for a reply that is being written');
  assert.equal(landingHint(null), 'after this step');
  assert.equal(landingHint(start + 61_000, start), 'after this step, within 2 min');
  assert.equal(landingHint(start - 5_000, start), 'after this step, within 1 min');
});
