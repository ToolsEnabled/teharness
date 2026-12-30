#!/usr/bin/env node
/**
 * A message queued for a busy Codex, Claude Code or Grok lead used to wait until its whole turn had ended. It now goes to
 * the running program while a tool runs, and the model reads it with its next request. Nothing is stopped for it, and the
 * program's own record of the conversation says whether it was read.
 *
 * Every hub test here has its own hub, state folder and account folder, and a played program (fixture-cli-programs.mjs).
 * A model request is answered, and a tool ends, only when the test says so.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { RUN_TOKEN_HEADER } from '../server/lib/worker-delegation.mjs';
import { addClaude, claudeProcesses } from './fixture-claude-worker.mjs';
import { busyCliLead, cliFixture, holds, onlyProgram } from './fixture-cli-programs.mjs';
import { leadApi, openHub, tempDir, until, userRows } from './fixture-local-lead.mjs';

const PROGRAMS = { codex: 'Codex', claude: 'Claude Code', grok: 'Grok' };
const BY_HAND = { 'x-teharness-client': 'terminal' };
const BLUE = 'Use blue paint.';

const inMemory = ({ hub, lead }) => hub.live().leads.find((entry) => entry.id === lead.id);
const eventsNow = (hub, type) => fs.readFileSync(path.join(hub.stateDir, 'events.jsonl'), 'utf8').split('\n').filter(Boolean)
  .map((line) => JSON.parse(line)).filter((event) => event.type === type);
const events = (hub, type) => until(() => { const some = eventsNow(hub, type); return some.length ? some : null; }, `an event ${type}`);
const hint = async (lead) => (await lead.view()).queue.previews[0]?.statusLine;
const waiting = async (lead, count) => until(async () => (await lead.view()).queue.count === count, `${count} waiting messages`);
const people = (rows) => rows.filter((row) => row.role === 'user').map((row) => row.text);
// Longer than the hub takes between two looks at what waits.
const A_WHILE = 400;

const forEachProgram = (name, run, kinds = Object.keys(PROGRAMS)) => {
  for (const kind of kinds) test(`${PROGRAMS[kind]}: ${name}`, (t) => run(t, kind));
};

forEachProgram('a message queued during a turn reaches the model at its next step and stops nothing', async (t, kind) => {
  const ctx = await busyCliLead(t, kind);
  const { hub, program, lead, second } = ctx;
  const sent = await lead.send(BLUE, {}, BY_HAND);
  assert.equal(sent.queued, true);
  assert.equal(sent.statusLine, 'after this step');
  assert.equal(await hint(lead), 'after this step');
  await sleep(A_WHILE);
  assert.equal((await lead.view()).queue.count, 1, 'while the model writes, it can still be changed');

  const step = second.runs('echo two', 'The second wall is next.');
  await waiting(lead, 0);
  assert.equal((await lead.view()).status, 'working');
  step.ends();
  const third = await program.request(2);
  assert.equal(holds(third, BLUE), 1, 'the next model request holds the message');
  assert.match(third.users.at(-1), /1 new message arrived while you were working[^]*from the terminal ---\nUse blue paint\./);

  third.runs('echo three', 'Blue it is.').ends();
  (await program.request(3)).says('The house is blue.');
  await lead.idle();
  assert.equal(program.processes.length, 1, 'the program was not stopped and no extra turn was started');
  assert.equal(program.requests.length, 4);
  assert.equal(program.requests.some((request) => request.stopped), false, 'no answer was cut');
  assert.equal(holds(program.requests[3], BLUE), 1, 'it is not repeated at later steps');

  const rows = await lead.rows();
  assert.deepEqual(rows.map((row) => [row.role, row.text.replaceAll('\n\n---\n\n', ' | ')]), [
    ['user', 'Paint the house.'],
    ['assistant', 'I start with the first wall. | The second wall is next.'],
    ['user', BLUE],
    // The last answer of Codex replaces what it said on the way, with or without a landing.
    ['assistant', kind === 'codex' ? 'The house is blue.' : 'Blue it is. | The house is blue.'],
  ], 'shown where it came in, and no text twice');
  assert.deepEqual([rows[1], rows[3]].map((row) => row.toolEvents.map((tool) => tool.status)), [['done', 'done'], ['done']],
    'each tool has its result, also the one that was running');
  assert.ok(Date.parse(rows[2].queuedAt) <= Date.parse(rows[2].at), 'the row keeps the time it was sent');
  assert.equal(rows.some((row) => row.streaming || row.turnFailed), false);
  const saved = lead.saved();
  assert.equal(saved.inflight, undefined);
  assert.equal(saved.cliSession.lastMessageCount, inMemory(ctx).messages.length, 'the saved conversation holds all of it');
  const [landed] = await events(hub, 'lead_queue_landed');
  assert.deepEqual([landed.leadId, landed.provider, landed.queueIds], [lead.id, kind, [sent.queueId]]);
  assert.deepEqual(eventsNow(hub, 'lead_landing_stopped'), []);
});

forEachProgram('several messages keep their order, also when more come in while the same tool runs', async (t, kind) => {
  const { program, lead, second } = await busyCliLead(t, kind);
  await lead.send('First: buy brushes.', {}, BY_HAND);
  await lead.send('Second: this is the roof lead, the ladder is broken.', { origin: 'agent' });
  const step = second.runs('echo two');
  await waiting(lead, 0);
  await lead.send('Third: stop at noon.', {}, { 'user-agent': 'relay-script/1.0' });
  await waiting(lead, 0);
  step.ends();
  const third = await program.request(2);
  assert.match(third.users.at(-2), new RegExp(['2 new messages', 'Message 1 of 2 · sent [^\\n]*UTC · from the terminal ---\\nFirst: buy brushes\\.',
    'Message 2 of 2 [^\\n]*from another agent[^\\n]*\\nSecond: this is the roof lead'].join('[^]*')));
  assert.match(third.users.at(-1), /1 new message [^]*relay-script[^\n]*\nThird: stop at noon\./);
  third.says('Understood.');
  await lead.idle();
  assert.equal(program.requests.length, 3);
  assert.deepEqual(people(await lead.rows()),
    ['Paint the house.', 'First: buy brushes.', 'Second: this is the roof lead, the ladder is broken.', 'Third: stop at noon.']);
});

forEachProgram('one step takes in only so much, however long its tool runs; the rest lands at the next one', async (t, kind) => {
  const { program, lead, second } = await busyCliLead(t, kind);
  const names = ['alpha', 'beta', 'gamma'];
  const counts = (request) => names.map((name) => holds(request, `${name} long relay`));
  for (const name of names) await lead.send(`${name} ${'long relay '.repeat(6_000)}`.trim());
  const step = second.runs('echo two', 'The second wall is next.');
  await waiting(lead, 1);
  await sleep(A_WHILE);
  assert.equal((await lead.view()).queue.count, 1);
  assert.notEqual(await hint(lead), 'after this step', 'the queue line does not promise this step to it');
  step.ends();
  const third = await program.request(2);
  assert.deepEqual(counts(third), [1, 1, 0]);
  await until(async () => await hint(lead) === 'after this step', 'the queue line to promise the next step');
  const next = third.runs('echo three', 'Two relays read.');
  await waiting(lead, 0);
  next.ends();
  const fourth = await program.request(3);
  assert.deepEqual(counts(fourth), [1, 1, 1]);
  fourth.says('All read.');
  await lead.idle();
  assert.equal(program.requests.length, 4);
});

test('Codex: a message never cuts an answer, not even when a tool of that answer runs already', async (t) => {
  const { program, lead, second } = await busyCliLead(t, 'codex');
  await lead.send(BLUE);
  const step = second.calls(['echo two', 'echo also-two'], 'The second wall is next.', { writing: true });
  await until(async () => (await lead.rows()).at(-1).toolEvents.length === 3, 'the tools to start');
  await sleep(A_WHILE);
  assert.equal((await lead.view()).queue.count, 1, 'it waits while the answer is being written');
  assert.equal(await hint(lead), 'after this step');
  step.written();
  await waiting(lead, 0);
  step.ends();
  const third = await program.request(2);
  assert.equal(second.stopped, false);
  assert.equal(holds(third, BLUE), 1);
  third.says('Blue.');
  await lead.idle();
});

forEachProgram('a message sent while the model gives its last answer starts the next turn at once', async (t, kind) => {
  const { program, lead, second } = await busyCliLead(t, kind);
  await lead.send(BLUE);
  second.says('The house is painted.');
  const third = await program.request(2);
  assert.equal(program.processes.length, 2);
  assert.equal(third.conversationId, second.conversationId);
  assert.equal(holds(third, BLUE), 1);
  assert.ok(third.process.prompt.includes(BLUE));
  third.says('Blue.');
  await lead.idle();
  assert.deepEqual(program.processes.flatMap((run) => run.late), [], 'nothing was given to a program whose turn is about to end');
  assert.deepEqual((await lead.rows()).map((row) => row.role), ['user', 'assistant', 'user', 'assistant']);
});

forEachProgram('a message that the program reads too late for the next request is answered in the same turn', async (t, kind) => {
  const { program, lead, second } = await busyCliLead(t, kind, { prepare(played) { played.readsLate = true; } });
  await lead.send(BLUE);
  const step = second.runs('echo two', 'The second wall is next.');
  await waiting(lead, 0);
  step.ends();
  const third = await program.request(2);
  assert.equal(holds(third, BLUE), 0);
  // Codex drops the answer that has just begun. The others give it, and it would have been their last one.
  if (kind !== 'codex') third.says('All walls are painted.');
  const fourth = await program.request(3);
  assert.equal(holds(fourth, BLUE), 1);
  fourth.says('The house is blue.');
  await lead.idle();
  assert.equal(program.requests.length, 4);
  assert.equal(program.processes.length, 1);
  const rows = await lead.rows();
  assert.equal(userRows(rows, BLUE).length, 1);
  assert.match(rows.at(-1).text, /The house is blue\.$/);
  assert.equal(rows.some((row) => row.streaming), false);
});

forEachProgram('a message for another mode and a command wait for the turn to end, and so does what was sent after them', async (t, kind) => {
  const { program, lead, second } = await busyCliLead(t, kind);
  await lead.send('Only tell me what is left.', { mode: 'READ' });
  await lead.send(BLUE);
  assert.notEqual(await hint(lead), 'after this step');
  const step = second.runs('echo two');
  await sleep(A_WHILE);
  step.ends();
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

forEachProgram('an edited message lands with the new words, a removed one does not land', async (t, kind) => {
  const { hub, program, lead, second } = await busyCliLead(t, kind);
  const first = await lead.send('Use red paint.');
  const other = await lead.send('Paint the door too.');
  assert.equal((await hub.api(`/api/leads/${lead.id}/queue/${first.queueId}`, { text: BLUE }, { method: 'PATCH' })).status, 200);
  assert.equal((await hub.api(`/api/leads/${lead.id}/queue/${other.queueId}`, undefined, { method: 'DELETE' })).status, 200);
  const step = second.runs('echo two');
  await waiting(lead, 0);
  step.ends();
  const third = await program.request(2);
  assert.deepEqual(['red paint', 'Paint the door', BLUE].map((text) => holds(third, text)), [0, 0, 1]);
  third.says('Blue.');
  await lead.idle();
  assert.equal(program.requests.length, 3);
});

forEachProgram('the result of a finished worker lands as information, not as a request of the user', async (t, kind) => {
  const worker = claudeProcesses();
  const ctx = await cliFixture(t, kind, { options: {
    spawnImpl: (...call) => (path.basename(call[0]) === kind ? ctx.program : worker).spawnImpl(...call),
    detectCliOnPath: (name) => ({ installed: [kind, 'claude'].includes(name) }),
  } });
  const { dir, hub, program, lead } = ctx;
  fs.mkdirSync(path.join(dir, 'worker'));
  await addClaude(hub, path.join(dir, 'worker'));
  await lead.send('Paint the house.');
  const first = await program.request(0);
  const told = [first.process.prompt, ...first.process.args].join('\n');
  assert.match(told, /Results arrive as messages at one of your next steps/, 'what the model is told about workers');
  const started = await hub.api(`/api/leads/${lead.id}/worker-command`, { task: 'Count the windows', provider: 'claude' },
    { headers: { [RUN_TOKEN_HEADER]: first.process.env.TEHARNESS_RUN_TOKEN } });
  assert.equal(started.status, 201, JSON.stringify(started.json).slice(0, 300));
  const { id } = started.json.worker;
  (await until(() => worker.jobs.find((job) => job.prompt.includes('Count the windows')), 'the worker to start')).finish('There are 14 windows.');
  await until(() => inMemory(ctx).queue?.length, 'the result to arrive');
  await lead.send('Leave the doors out.', {}, BY_HAND);
  const step = first.runs('echo one', 'I start with the first wall.');
  await waiting(lead, 0);
  step.ends();
  const second = await program.request(1);
  assert.match(second.users.at(-1), /\[Results of background work arrived while you were working\]\nThey come from workers or Fleet contracts, not from the user\.[^]*There are 14 windows\.[^]*Leave the doors out\./,
    'what a person says comes last');
  second.runs('echo two', 'Fourteen it is.').ends();
  (await program.request(2)).says('All windows are painted.');
  await lead.idle();
  assert.equal(program.processes.length, 1, 'it starts no turn of its own');
  const rows = inMemory(ctx).messages.filter((m) => m.kind === 'worker-result');
  assert.deepEqual(rows.map((row) => [row.role, row.ownerAuthority, row.workerResultIds]), [['system', false, [id]]]);
}, ['codex', 'grok']);

forEachProgram('a stop before the message was read gives it back, and it starts the next turn', async (t, kind) => {
  const ctx = await busyCliLead(t, kind);
  const { hub, program, lead, second } = ctx;
  await lead.send(BLUE);
  second.runs('sleep 60', 'The second wall is next.');
  await waiting(lead, 0);
  assert.equal((await hub.api(`/api/leads/${lead.id}/interrupt`, {})).json.interrupted, true);
  const third = await program.request(2);
  assert.equal(program.processes.length, 2);
  assert.ok(third.process.prompt.includes(BLUE), 'the next turn is about that message');
  assert.equal(holds(third, BLUE), 1);
  third.says('Blue.');
  await lead.idle();
  assert.equal(program.requests.length, 3);
  assert.equal(userRows(await lead.rows(), BLUE).length, 1);
  assert.equal(lead.saved().cliSession.lastMessageCount, inMemory(ctx).messages.length);
});

forEachProgram('a message the model has answered stays in the conversation when the turn is stopped right after', async (t, kind) => {
  const { hub, program, lead, second } = await busyCliLead(t, kind);
  await lead.send(BLUE);
  const step = second.runs('echo two');
  await waiting(lead, 0);
  step.ends();
  (await program.request(2)).runs('echo three').ends();
  await program.request(3);
  await sleep(A_WHILE);
  assert.equal((await hub.api(`/api/leads/${lead.id}/interrupt`, {})).json.interrupted, true);
  await lead.idle();
  await sleep(300);
  assert.equal(program.requests.length, 4, 'it does not run a second time');
  assert.equal(userRows(await lead.rows(), BLUE).length, 1);
});

forEachProgram('a steer goes in at once, next to messages that were handed over or still wait', async (t, kind) => {
  const { program, lead, second } = await busyCliLead(t, kind);
  await lead.send(BLUE);
  await lead.send('Only tell me what is left.', { mode: 'READ' });
  const step = second.runs('echo two', 'The second wall is next.');
  await waiting(lead, 1);
  await lead.send('Stop painting the door.', { busyAction: 'steer' }, BY_HAND);
  step.ends();
  const third = await program.request(2);
  assert.deepEqual([BLUE, 'Stop painting the door.', 'Only tell me'].map((text) => holds(third, text)), [1, 1, 0]);
  third.says('Blue, and not the door.');
  const fourth = await program.request(3);
  assert.ok(fourth.process.prompt.includes('Only tell me what is left.'));
  assert.deepEqual([BLUE, 'Stop painting the door.'].map((text) => holds(fourth, text)), [1, 1]);
  fourth.says('The roof.');
  await lead.idle();
  assert.deepEqual(people(await lead.rows()), ['Paint the house.', BLUE, 'Stop painting the door.', 'Only tell me what is left.']);
});

forEachProgram('when the program dies, the message goes back and is delivered once', async (t, kind) => {
  const { program, lead, second } = await busyCliLead(t, kind);
  await lead.send(BLUE);
  second.runs('sleep 60', 'The second wall is next.');
  await waiting(lead, 0);
  const answered = [];
  program.auto = (request) => { answered.push(holds(request, BLUE)); request.says('Blue.'); };
  second.dies();
  await until(() => answered.length, 'the message to be read');
  await lead.idle();
  assert.equal(answered.at(-1), 1, 'the model knows it, once');
  const rows = await lead.rows();
  assert.equal(userRows(rows, BLUE).length, 1);
  assert.equal(rows.some((row) => row.streaming), false);
  assert.equal(lead.saved().inflight, undefined);
});

const LIMIT = {
  codex: 'You have hit your usage limit. Try again in 45 minutes.',
  claude: "You've hit your session limit · resets 11pm (UTC)",
  grok: 'You have reached your usage limit (429). Try again later.',
};

forEachProgram('a failed turn that the hub starts again answers the message', async (t, kind) => {
  const { program, lead, second } = await busyCliLead(t, kind, { options: { transientTurnRetryDelaysMs: [50, 50, 50] } });
  await lead.send(BLUE);
  const step = second.runs('echo two', 'The second wall is next.');
  await waiting(lead, 0);
  step.ends();
  const third = await program.request(2);
  assert.equal(holds(third, BLUE), 1);
  await third.process.writes;
  const again = [];
  program.toolMs = 300;
  program.auto = (request) => {
    again.push(request);
    if (again.length < 3) request.runs(`echo again-${again.length}`, `Step ${again.length}.`);
    else request.says('Blue house.');
  };
  third.fails('socket hang up');
  await until(() => again.length > 2, 'the turn to go on');
  await lead.idle();
  assert.equal(program.processes.length, 2);
  const last = (text) => again[2].users.findLastIndex((user) => user.includes(text));
  assert.ok(last(BLUE) > last('Paint the house.'), 'the turn repeats its request, and the message comes behind it again');
  const rows = await lead.rows();
  assert.equal(userRows(rows, BLUE).length, 1);
  assert.equal(rows.some((row) => row.streaming), false);
});

forEachProgram('a turn that reaches its time limit goes on, and the message stands once in its conversation', async (t, kind) => {
  let limitReached = null;
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    if (delay !== 17_000 || limitReached) return realSetTimeout(callback, delay, ...args);
    limitReached = callback;
    return { ref() { return this; }, unref() { return this; } };
  });
  const { program, lead, second } = await busyCliLead(t, kind, { options: { turnTimeoutSec: 17 } });
  await lead.send(BLUE);
  const step = second.runs('echo two', 'The second wall is next.');
  await waiting(lead, 0);
  step.ends();
  const third = await program.request(2);
  await third.process.writes;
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

forEachProgram('a turn that has to wait for a subscription keeps the message, and reads it when it goes on', async (t, kind) => {
  const { dir, hub, program, lead, second } = await busyCliLead(t, kind);
  await lead.send(BLUE);
  const step = second.runs('echo two', 'The second wall is next.');
  await waiting(lead, 0);
  step.ends();
  const third = await program.request(2);
  assert.equal(holds(third, BLUE), 1);
  third.fails(LIMIT[kind]);
  await waiting(lead, 2);
  assert.deepEqual(inMemory({ hub, lead }).queue.map((item) => [item.text, Boolean(item.wait)]), [['Paint the house.', true], [BLUE, false]]);
  const other = path.join(dir, 'account-b');
  fs.mkdirSync(other);
  const heard = [];
  program.toolMs = 300;
  program.auto = (request) => {
    heard.push(holds(request, BLUE));
    if (heard.length < 3) request.runs(`echo again-${heard.length}`, `Step ${heard.length}.`);
    else request.says('Blue house.');
  };
  const added = await hub.api('/api/telogins', { action: 'add', provider: kind, id: `acc-${kind}-b`, label: 'Second account', profileDir: other });
  assert.ok(added.status < 300, JSON.stringify(added.json));
  await until(() => heard.length > 2, 'the turn to go on');
  await lead.idle();
  assert.ok(heard.every((times) => times <= 1), `never twice in one request: ${heard}`);
  assert.equal(heard.at(-1), 1);
  assert.equal(userRows(await lead.rows(), BLUE).length, 1);
});

forEachProgram('another account goes on with what was answered and gets the rest again, each once', async (t, kind) => {
  const { dir, hub, program, lead, second } = await busyCliLead(t, kind);
  const other = path.join(dir, 'account-b');
  fs.mkdirSync(other);
  const added = await hub.api('/api/telogins', { action: 'add', provider: kind, id: `acc-${kind}-b`, label: 'Second account', profileDir: other });
  assert.ok(added.status < 300, JSON.stringify(added.json));
  await lead.send(BLUE);
  let step = second.runs('echo two', 'The second wall is next.');
  await waiting(lead, 0);
  step.ends();
  step = (await program.request(2)).runs('echo three', 'Blue it is.');
  await sleep(A_WHILE);
  await lead.send('Then call me.');
  await waiting(lead, 0);
  step.ends();
  const fourth = await program.request(3);
  assert.deepEqual([holds(fourth, BLUE), holds(fourth, 'Then call me.')], [1, 1]);
  fourth.fails(LIMIT[kind]);

  const fifth = await program.request(4);
  assert.equal([fifth.process.env.CODEX_HOME, fifth.process.env.CLAUDE_CONFIG_DIR, fifth.process.env.GROK_HOME].includes(other), true);
  const { prompt } = fifth.process;
  const story = ['The second wall is next.', BLUE, 'Blue it is.'].map((text) => prompt.indexOf(text));
  assert.ok(story[0] > 0 && story[0] < story[1] && story[1] < story[2], `the story so far, in order: ${story}\n${prompt.slice(0, 3000)}`);
  assert.equal(prompt.split(BLUE).length - 1, 1);
  assert.equal(prompt.includes('Then call me.'), false, 'not answered yet, so it is not told as a part of the past');
  step = fifth.runs('echo four', 'Now the roof.');
  await waiting(lead, 0);
  step.ends();
  const sixth = await program.request(5);
  assert.equal(holds(sixth, 'Then call me.'), 1, 'it lands in the new conversation');
  sixth.says('Blue. I call you.');
  await lead.idle();
  assert.equal(program.requests.length, 6);
  assert.deepEqual(people(await lead.rows()), ['Paint the house.', BLUE, 'Then call me.']);
});

forEachProgram('when the program does not take the message, it waits for the end of the turn and is not lost', async (t, kind) => {
  const { hub, program, lead, second } = await busyCliLead(t, kind);
  program.refusesMessages = true;
  await lead.send(BLUE);
  const step = second.runs('echo two', 'The second wall is next.');
  assert.deepEqual((await events(hub, 'lead_landing_stopped')).map((event) => [event.leadId, event.reason]), [[lead.id, 'rejected']]);
  await waiting(lead, 1);
  assert.notEqual(await hint(lead), 'after this step');
  step.ends();
  const third = await program.request(2);
  assert.equal(holds(third, BLUE), 0);
  third.runs('echo three', 'The third wall is next.').ends();
  (await program.request(3)).says('The walls are done.');
  const next = await program.request(4);
  assert.ok(next.process.prompt.includes(BLUE));
  next.says('Blue.');
  await lead.idle();
  const rows = await lead.rows();
  assert.equal(userRows(rows, BLUE).length, 1);
  assert.equal(rows.some((row) => row.streaming), false);
}, ['codex', 'grok']);

forEachProgram('without a readable record nothing is handed over, and the queue line promises nothing', async (t, kind) => {
  const { program, lead, second } = await busyCliLead(t, kind, { prepare: (played) => { played.hidesRecord = true; } });
  const sent = await lead.send(BLUE);
  assert.notEqual(sent.statusLine, 'after this step');
  const step = second.runs('echo two');
  await sleep(A_WHILE);
  assert.equal((await lead.view()).queue.count, 1);
  assert.notEqual(await hint(lead), 'after this step');
  step.ends();
  const third = await program.request(2);
  assert.equal(holds(third, BLUE), 0);
  program.hidesRecord = false;
  third.says('The walls are done.');
  const next = await program.request(3);
  assert.ok(next.process.prompt.includes(BLUE));
  next.says('Blue.');
  await lead.idle();
});

forEachProgram('when the landing cannot be saved, nothing changes and it is tried again', async (t, kind) => {
  const { hub, program, lead, second } = await busyCliLead(t, kind);
  await lead.send(BLUE);
  const { store } = hub.instance;
  const save = store.saveSync;
  let refused = 0;
  store.saveSync = (state, options) => {
    if (!state.leads.find((entry) => entry.id === lead.id)?.inflight?.landing) return save(state, options);
    refused += 1;
    return false;
  };
  const step = second.runs('echo two', 'The second wall is next.');
  await until(() => refused > 1, 'the hub to try');
  assert.equal((await lead.view()).queue.count, 1);
  assert.deepEqual((await lead.rows()).map((row) => row.role), ['user', 'assistant'], 'the conversation is unchanged');
  assert.equal(second.process.pending.length, 0, 'the program was not given what is not saved');
  store.saveSync = save;
  await waiting(lead, 0);
  step.ends();
  const third = await program.request(2);
  assert.equal(holds(third, BLUE), 1);
  third.says('Blue.');
  await lead.idle();
  assert.deepEqual((await lead.rows()).map((row) => row.role), ['user', 'assistant', 'user', 'assistant']);
});

// The hub keeps the queue and the conversation in two files, and the program keeps the conversation in a third one.
// These are the states a crash of everything can leave behind around one landing.
forEachProgram('a crash at any point around a landing neither loses nor doubles the message', async (t, kind) => {
  const { dir, workspace, account, program, hub, lead, second } = await busyCliLead(t, kind);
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
  const step = second.runs('echo two', 'The second wall is next.');
  await waiting(lead, 0);
  await second.process.writes;
  const handed = await copy('handed');
  step.ends();
  const third = await program.request(2);
  assert.equal(holds(third, BLUE), 1);
  await third.process.writes;
  const taken = await copy('taken');
  const next = third.runs('echo three', 'Blue it is.');
  await until(() => !hub.live().leads.find((entry) => entry.id === lead.id).inflight.landing, 'the answer to be noted');
  const read = await copy('read');
  next.ends();
  (await program.request(3)).says('The house is blue.');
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
  program.toolMs = 300;
  for (const [index, [when, from]] of Object.entries(states).entries()) {
    const stateDir = path.join(dir, `run-${index}`);
    fs.cpSync(from.state, stateDir, { recursive: true });
    fs.rmSync(account, { recursive: true });
    fs.cpSync(from.account, account, { recursive: true });
    const before = program.requests.length;
    let answers = 0;
    program.auto = (request) => {
      answers += 1;
      if (answers < 4) request.runs(`echo again-${answers}`, `Step ${answers} after the restart.`);
      else request.says('Finished.');
    };
    const started = await openHub(t, stateDir, workspace, onlyProgram(program));
    const again = leadApi(started, lead.id);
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
    await started.close();
    program.auto = null;
  }
});

test('the record of each program tells what became of a message', async (t) => {
  const { findRecord, landedHead, landingState, recordPosition } = await import('../server/lib/landing-record.mjs');
  const dir = tempDir(t, 'record');
  const text = `[1 new message]\n\nUmlauts äöü, 中文 and\ttabs. ${'word '.repeat(40_000)}`;
  const item = (payload) => ({ type: 'response_item', payload });
  const words = (value) => [{ type: 'text', text: value }];
  const formats = {
    codex: {
      env: {},
      told: (value) => item({ type: 'message', role: 'user', content: [{ type: 'input_text', text: value }] }),
      tells: [item({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }), item({ type: 'function_call_output', call_id: 'a', output: text })],
      answer: { type: 'token_usage_record' },
    },
    claude: {
      env: { CLAUDE_CONFIG_DIR: dir }, file: path.join(dir, 'projects', '-home-me-work', 'a-conversation.jsonl'),
      told: (value) => ({ type: 'attachment', attachment: { type: 'queued_command', prompt: words(value) } }),
      tells: [{ type: 'queue-operation', operation: 'remove', content: text }, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: text }] } },
        { type: 'assistant', isSidechain: true, message: { content: words('A helper answers.') } }, { type: 'assistant', isApiErrorMessage: true, message: { content: words('API Error') } }],
      answer: { type: 'assistant', isSidechain: false, message: { content: words('Blue.') } },
    },
    grok: {
      env: { GROK_HOME: dir }, file: path.join(dir, 'sessions', '%2Fhome%2Fme%2Fwork', 'a-conversation', 'chat_history.jsonl'),
      told: (value) => ({ type: 'user', content: words(`The user sent a message while you were working:\n<user_query>\n${value}\n</user_query>`), synthetic_reason: 'interjection' }),
      tells: [{ type: 'system', content: text }, { type: 'tool_result', tool_call_id: 'a', content: text }],
      answer: { type: 'assistant', content: 'Blue.' },
    },
  };
  for (const [program, { env, file = path.join(dir, 'rollout.jsonl'), told, tells, answer }] of Object.entries(formats)) {
    const add = (...rows) => fs.appendFileSync(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
    assert.equal(findRecord(program, 'a-conversation', env), program === 'codex' ? null : file);
    assert.equal(findRecord(program, 'another', env), null);
    add(told('Paint the house.'));
    assert.equal(recordPosition(program, file, 0), null, `${program}: no answer yet, so it is not known to work`);
    add(answer, told(text));
    assert.equal(recordPosition(program, file, Date.now() + 60_000), null, `${program}: a file that is no longer written`);
    assert.equal(recordPosition(program, path.join(dir, 'gone'), 0), null);
    assert.equal(recordPosition(program, null, 0), null);
    const place = recordPosition(program, file, 0).proof;
    assert.deepEqual(place, { program, file, at: fs.statSync(file).size, inode: fs.statSync(file).ino });
    const proof = { ...place, head: landedHead(text) };
    assert.equal(landingState(proof), 'absent', `${program}: the same words further up do not count`);
    add(...tells);
    assert.equal(landingState(proof), 'absent', `${program}: nor do they in anything but a message`);
    add(told(text));
    assert.equal(landingState(proof), 'given', program);
    add(...tells);
    assert.equal(landingState(proof), 'given', `${program}: these rows are no answers`);
    add(answer);
    assert.equal(landingState(proof), 'answered', program);
    assert.equal(landingState({ ...proof, head: 'Use red paint.' }), 'lost', `${program}: the model has answered without it`);
    // Grok compacts a conversation into a new file, and a shorter one can only be a new one.
    fs.renameSync(file, `${file}.old`);
    add(told('A summary of the past.'), told(text), answer, { filler: 'x'.repeat(2 * place.at) });
    assert.equal(landingState(proof), 'answered', `${program}: found in a new file`);
  }
});

test('Codex: a message is taken between the end of an answer with tools and their results', async (t) => {
  const { recordPosition } = await import('../server/lib/landing-record.mjs');
  const file = path.join(tempDir(t, 'codex'), 'rollout.jsonl');
  const takes = (row) => { fs.appendFileSync(file, `${JSON.stringify(row)}\n`); return recordPosition('codex', file, 0)?.takesMessage; };
  const item = (type, more) => ({ type: 'response_item', payload: { type, ...more } });
  const steps = [
    [item('message', { role: 'user', content: [] }), undefined],
    [item('message', { role: 'assistant', content: [] }), undefined],
    [item('custom_tool_call', { call_id: 'a' }), undefined],
    [{ type: 'token_usage_record' }, true],
    [{ type: 'event_msg', payload: { type: 'item_completed' } }, true],
    [item('custom_tool_call_output', { call_id: 'a' }), false],
    [{ type: 'event_msg', payload: { type: 'token_count' } }, false],
    [item('message', { role: 'user', content: [] }), false],
    [item('reasoning', {}), false],
    [item('function_call', { call_id: 'b' }), false],
    [item('function_call', { call_id: 'c' }), false],
    [{ type: 'token_usage_record' }, true],
    [item('function_call_output', { call_id: 'b' }), false],
    [item('function_call_output', { call_id: 'c' }), false],
    // A steer cut this answer off after its first tool had started. The next answer is the last one of the turn.
    [item('function_call', { call_id: 'd' }), false],
    [item('function_call_output', { call_id: 'd' }), false],
    [item('message', { role: 'user', content: [] }), false],
    [item('message', { role: 'assistant', content: [] }), false],
    [{ type: 'token_usage_record' }, false],
  ];
  for (const [index, [row, expected]] of steps.entries()) assert.equal(takes(row), expected, `after row ${index + 1}: ${JSON.stringify(row)}`);
});

forEachProgram('a message still lands when the vendor changes the effort levels of the model during the turn', async (t, kind) => {
  let tell;
  const list = new Promise((resolve) => { tell = resolve; });
  const emptyHome = tempDir(t, 'ml-empty-home');
  const modelLists = { program: (vendor) => (vendor === kind ? kind : null), discover: () => list, timing: { delay: 0 }, env: { HOME: emptyHome } };
  const ctx = await busyCliLead(t, kind, { options: { modelLists } });
  const { hub, program, lead, second } = ctx;
  const { model, effort } = inMemory(ctx);
  tell({ models: [{ id: model, name: '', efforts: ['low'], defaultEffort: 'low', speeds: [], context: null, credits: false }], at: Date.now() });
  await until(() => inMemory(ctx).effort !== effort, 'the new list');
  assert.equal((await lead.send(BLUE, {}, BY_HAND)).statusLine, 'after this step');
  const step = second.runs('echo two', 'The second wall is next.');
  await waiting(lead, 0);
  step.ends();
  const third = await program.request(2);
  assert.equal(holds(third, BLUE), 1);
  third.says('Blue it is.');
  await lead.idle();
  assert.equal(program.processes.length, 1);
});
