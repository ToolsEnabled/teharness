#!/usr/bin/env node
/**
 * A steer always gets an answer. Three ways in which it did not:
 *   - Grok takes a message in the last moment of a turn and answers it in a prompt of its own. The hub had closed the
 *     program by then, so the steer was shown as taken and nobody heard the answer.
 *   - A program can take a steer and end the turn without giving it to the model. Its record of the conversation tells,
 *     and such a steer now starts the next turn by itself.
 *   - Two steers within the time that a program takes to stop: the second one waited until the whole turn of the first
 *     had ended.
 * And a steer never pauses a goal, a loop or a schedule.
 *
 * Every test has its own hub, state folder and account folder, and a played program. A model request is answered, and a
 * turn ends, only when the test says so.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { agyFixture, busyAgyLead, holds as holdsText } from './fixture-agy-program.mjs';
import { busyCliLead, cliFixture, holds, onlyProgram } from './fixture-cli-programs.mjs';
import { fixture as localFixture, leadApi, openHub, tempDir, until, userRows } from './fixture-local-lead.mjs';

const PROGRAMS = { codex: 'Codex', claude: 'Claude Code', grok: 'Grok' };
const BY_HAND = { 'x-teharness-client': 'terminal' };
const GREEN = 'Use green paint.';
const BLUE = 'Use blue paint.';
// Longer than the hub takes between two looks at what waits.
const A_WHILE = 400;

const forEachProgram = (name, run, kinds = Object.keys(PROGRAMS)) => {
  for (const kind of kinds) test(`${PROGRAMS[kind]}: ${name}`, (t) => run(t, kind));
};
const inMemory = ({ hub, lead }) => hub.live().leads.find((entry) => entry.id === lead.id);
const eventsNow = (hub, type) => fs.readFileSync(path.join(hub.stateDir, 'events.jsonl'), 'utf8').split('\n').filter(Boolean)
  .map((line) => JSON.parse(line)).filter((event) => event.type === type);
const people = (rows) => rows.filter((row) => row.role === 'user').map((row) => row.text);
const spoken = (rows) => rows.map((row) => [row.role, row.text.replaceAll('\n\n---\n\n', ' | ')]);
const steer = (lead, text = GREEN) => lead.send(text, { busyAction: 'steer' }, BY_HAND);

// Brings a turn to its last answer and stops there: the program still takes messages, and the turn ends with end().
async function lastMoment(t, kind, { prepare, ...extra } = {}) {
  if (kind === 'claude') hurryClaude(t);
  let end;
  const ended = new Promise((resolve) => { end = resolve; });
  const ctx = await busyCliLead(t, kind, { ...extra, prepare(program) {
    program.lastMoment = () => ended;
    prepare?.(program);
  } });
  const { second } = ctx;
  second.says('The house is white.');
  await until(() => second.process.phase === 'last', 'the last answer to be given');
  await until(async () => (await ctx.lead.rows()).at(-1).text.includes('The house is white.'), 'the last answer to be shown');
  const taken = (count) => until(() => second.process.late.length === count, `${count} messages to be taken`);
  return { ...ctx, end, taken };
}
// The program takes a message in that moment and forgets it. The hub gives Claude Code 30 seconds to begin with it.
const loses = (program) => { program.losesLate = true; };
const CLAUDE_BEGINS_MS = 30_000;
function hurryClaude(t) {
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => realSetTimeout(callback, delay === CLAUDE_BEGINS_MS ? A_WHILE : delay, ...args));
}

forEachProgram('a steer in the last moment of a turn is answered, and its answer is shown', async (t, kind) => {
  const { hub, program, lead, second, end, taken } = await lastMoment(t, kind);
  const sent = steer(lead);
  await taken(1);
  end();
  const third = await program.request(2);
  assert.equal(holds(third, GREEN), 1);
  await sleep(A_WHILE);
  assert.equal((await lead.view()).status, 'working', 'the turn is not over while the program answers it');
  third.runs('echo two', 'Green it is.').ends();
  const fourth = await program.request(3);
  assert.equal(holds(fourth, GREEN), 1);
  fourth.says('The house is green.');
  await lead.idle();
  assert.equal((await sent).delivery, 'steered');
  assert.equal(program.processes.length, 1, 'nothing was stopped or started again');
  assert.equal(program.requests.length, 4);
  assert.equal(fourth.conversationId, second.conversationId);
  assert.deepEqual(spoken(await lead.rows()), [
    ['user', 'Paint the house.'],
    ['assistant', 'I start with the first wall. | The house is white.'],
    ['user', GREEN],
    // The last answer of Codex, and of Claude Code when it answers a late message, replaces what it said on the way.
    ['assistant', kind === 'grok' ? 'Green it is. | The house is green.' : 'The house is green.'],
  ]);
  assert.deepEqual(eventsNow(hub, 'lead_steer_starts_next_turn'), []);
  assert.equal(lead.saved().inflight, undefined);
});

test('Grok: several steers in the last moment are answered one after another, in order', async (t) => {
  const { program, lead, end, taken } = await lastMoment(t, 'grok');
  const texts = [GREEN, 'And the door.', 'And the roof.'];
  for (const [index, text] of texts.entries()) {
    await steer(lead, text);
    await taken(index + 1);
  }
  end();
  for (const [index, text] of texts.entries()) {
    const request = await program.request(2 + index);
    assert.deepEqual(texts.map((other) => holds(request, other)), texts.map((_, other) => Number(other <= index)));
    request.says(`Answer ${index + 1}.`);
    assert.equal(request.users.at(-1).includes(text), true);
  }
  await lead.idle();
  assert.equal(program.processes.length, 1);
  assert.equal(program.requests.length, 5);
  assert.deepEqual(spoken(await lead.rows()).slice(1), [['assistant', 'I start with the first wall. | The house is white.'],
    ...texts.map((text) => ['user', text]), ['assistant', 'Answer 1. | Answer 2. | Answer 3.']]);
});

test('Grok: a steer during the last answer is answered in the same prompt, and the two answers stand apart', async (t) => {
  const { program, lead, second } = await busyCliLead(t, 'grok');
  await steer(lead);
  second.says('The house is white.');
  (await program.request(2)).says('Green it is.');
  await lead.idle();
  assert.deepEqual(spoken(await lead.rows()).slice(1), [['assistant', 'I start with the first wall.'], ['user', GREEN],
    ['assistant', 'The house is white. | Green it is.']]);
});

test('Grok: when the prompt for the steer fails, the steer is not lost', async (t) => {
  const { program, lead, end, taken } = await lastMoment(t, 'grok', { options: { transientTurnRetryDelaysMs: [50, 50, 50] } });
  await steer(lead);
  await taken(1);
  end();
  const third = await program.request(2);
  const heard = [];
  program.auto = (request) => { heard.push(holds(request, GREEN)); request.says('Green it is.'); };
  await third.process.writes;
  third.fails('socket hang up');
  await until(() => heard.length, 'another request');
  await lead.idle();
  const { users } = program.requests.at(-1);
  const last = (text) => users.findLastIndex((user) => user.includes(text));
  assert.ok(last(GREEN) > last('Paint the house.'), 'the turn repeats its request, and the steer comes behind it again');
  const rows = await lead.rows();
  assert.equal(userRows(rows, GREEN).length, 1);
  assert.match(rows.at(-1).text, /Green it is\.$/);
  assert.equal(rows.some((row) => row.streaming), false);
});

forEachProgram('a steer that never reached the model starts the next turn, once and not from the queue', async (t, kind) => {
  const ctx = await lastMoment(t, kind, { prepare: loses });
  const { hub, program, lead, second, end, taken } = ctx;
  const queued = [];
  const watch = setInterval(async () => { queued.push((await lead.view()).queue.count); }, 20);
  t.after(() => clearInterval(watch));
  const sent = steer(lead);
  await taken(1);
  const [{ id }] = userRows(await lead.rows(), GREEN);
  await until(() => queued.length > 1, 'two looks at the queue');
  end();
  const third = await program.request(2);
  clearInterval(watch);
  assert.equal(program.processes.length, 2);
  assert.equal(third.conversationId, second.conversationId);
  assert.ok(third.process.prompt.includes(GREEN));
  assert.equal(holds(third, GREEN), 1);
  assert.ok(queued.length > 1 && queued.every((count) => count === 0), `never shown as queued: ${queued}`);
  assert.equal((await lead.view()).status, 'working');
  third.says('Green it is.');
  await lead.idle();
  assert.equal((await sent).delivery, 'steered');
  assert.equal(program.requests.length, 3, 'once');
  const rows = await lead.rows();
  assert.deepEqual(spoken(rows), [['user', 'Paint the house.'],
    ['assistant', kind === 'codex' ? 'The house is white.' : 'I start with the first wall. | The house is white.'],
    ['user', GREEN], ['assistant', 'Green it is.']]);
  assert.deepEqual([rows[2].id, rows[2].steering], [id, 'steered'], 'it stays the same row');
  assert.equal(rows.some((row) => row.streaming || row.turnStatus === 'steered'), false);
  assert.deepEqual(eventsNow(hub, 'lead_steer_starts_next_turn').map((event) => [event.leadId, event.provider, event.messageIds]), [[lead.id, kind, [id]]]);
  assert.equal(lead.saved().inflight, undefined);
  assert.equal(lead.saved().cliSession.lastMessageCount, inMemory(ctx).messages.length);
});

forEachProgram('several steers that never reached the model start one turn together, and what waits keeps its place behind them', async (t, kind) => {
  const { program, lead, end, taken } = await lastMoment(t, kind, { prepare: loses });
  void steer(lead);
  await taken(1);
  void steer(lead, 'And leave the door.');
  await taken(2);
  await lead.send(BLUE);
  end();
  const third = await program.request(2);
  assert.deepEqual([GREEN, 'And leave the door.', BLUE].map((text) => holds(third, text)), [1, 1, 0]);
  assert.ok(third.process.prompt.includes(`${GREEN}\n\nAnd leave the door.`));
  third.runs('echo two', 'Green, and not the door.').ends();
  const rest = [];
  program.auto = (request) => { rest.push(holds(request, BLUE)); request.says('Blue.'); };
  if (program.requests[3]) program.auto(program.requests[3]);
  await until(() => rest.at(-1) === 1, 'the waiting message to be read');
  await lead.idle();
  const rows = await lead.rows();
  assert.deepEqual(people(rows), ['Paint the house.', `${GREEN}\n\nAnd leave the door.`, BLUE]);
  assert.equal(rows.some((row) => row.streaming), false);
});

test('Codex: a rejection that comes only after the turn has ended does not start a second turn', async (t) => {
  const { program, lead, end, second } = await lastMoment(t, 'codex', { prepare(played) { played.refusesAfterEnd = true; } });
  const sent = steer(lead);
  await until(() => second.process.refusals === 1, 'the steer to arrive');
  end();
  const third = await program.request(2);
  assert.equal(holds(third, GREEN), 1);
  await sleep(A_WHILE);
  third.says('Green it is.');
  await lead.idle();
  assert.equal((await sent).delivery, 'steered');
  await sleep(A_WHILE);
  assert.equal(program.requests.length, 3);
  assert.deepEqual(people(await lead.rows()), ['Paint the house.', GREEN]);
});

forEachProgram('a stop in that moment starts nothing', async (t, kind) => {
  const { hub, program, lead, end, taken } = await lastMoment(t, kind, { prepare: loses });
  void steer(lead);
  await taken(1);
  assert.equal((await hub.api(`/api/leads/${lead.id}/interrupt`, { source: 'stop' })).json.interrupted, true);
  end();
  await lead.idle();
  await sleep(A_WHILE);
  assert.equal(program.requests.length, 2);
  assert.equal(userRows(await lead.rows(), GREEN).length, 1, 'it stays where it was sent');
  assert.equal(inMemory({ hub, lead }).queue?.length || 0, 0);
});

forEachProgram('without a readable record the steer stays in the conversation and nothing is sent twice', async (t, kind) => {
  const { program, lead, second } = await busyCliLead(t, kind, { prepare: (played) => { played.hidesRecord = true; } });
  await steer(lead);
  if (kind !== 'codex') second.says('The house is white.');
  const third = await program.request(2);
  assert.equal(holds(third, GREEN), 1);
  third.says('Green it is.');
  await lead.idle();
  await sleep(A_WHILE);
  assert.equal(program.requests.length, 3);
  assert.deepEqual(people(await lead.rows()), ['Paint the house.', GREEN]);
});

const LIMIT = {
  codex: 'You have hit your usage limit. Try again in 45 minutes.',
  claude: "You've hit your session limit · resets 11pm (UTC)",
  grok: 'You have reached your usage limit (429). Try again later.',
};
async function addAccount({ dir, hub }, kind) {
  const profileDir = path.join(dir, 'account-b');
  fs.mkdirSync(profileDir);
  const added = await hub.api('/api/telogins', { action: 'add', provider: kind, id: `acc-${kind}-b`, label: 'Second account', profileDir });
  assert.ok(added.status < 300, JSON.stringify(added.json));
}
// A steer that the program has taken while a tool runs. The model does not know it yet.
async function steeredDuringTool(t, kind, extra) {
  const ctx = await busyCliLead(t, kind, extra);
  const { lead, second } = ctx;
  const step = second.runs('echo two', 'The second wall is next.');
  await until(() => second.process.phase === 'tools', 'the tool to run');
  await second.process.writes;
  const sent = steer(lead);
  await until(() => second.process.pending.length, 'the steer to be taken');
  return { ...ctx, step, sent };
}

forEachProgram('a turn that goes on with another account knows the steer, once, whether the model had it or not', async (t, kind) => {
  for (const wasGiven of [true, false]) {
    const ctx = await steeredDuringTool(t, kind);
    const { program, lead, second, step } = ctx;
    await addAccount(ctx, kind);
    if (wasGiven) {
      step.ends();
      const third = await program.request(2);
      assert.equal(holds(third, GREEN), 1);
      await third.process.writes;
      program.auto = (request) => request.says('Green it is.');
      third.fails(LIMIT[kind]);
    } else {
      program.auto = (request) => request.says('Green it is.');
      second.dies();
    }
    await until(() => program.processes.length === 2, 'the turn to go on');
    await lead.idle();
    const last = program.requests.at(-1);
    assert.equal(last.users.join('\n').split(GREEN).length - 1, 1, wasGiven ? 'the model had it' : 'the model did not have it');
    const rows = await lead.rows();
    assert.equal(userRows(rows, GREEN).length, 1);
    assert.equal(rows.some((row) => row.streaming), false);
  }
});

forEachProgram('a turn that has to wait for a subscription keeps the steer, and reads it when it goes on', async (t, kind) => {
  const ctx = await steeredDuringTool(t, kind);
  const { hub, program, lead, step } = ctx;
  step.ends();
  const third = await program.request(2);
  await third.process.writes;
  third.fails(LIMIT[kind]);
  await until(() => inMemory(ctx).queue?.some((item) => item.wait), 'the turn to be parked');
  const heard = [];
  program.toolMs = 300;
  program.auto = (request) => {
    heard.push(holds(request, GREEN));
    if (heard.length < 3) request.runs(`echo again-${heard.length}`, `Step ${heard.length}.`);
    else request.says('Green house.');
  };
  await addAccount(ctx, kind);
  await until(() => heard.length > 2, 'the turn to go on');
  await lead.idle();
  assert.ok(heard.every((times) => times <= 1), `never twice in one request: ${heard}`);
  assert.equal(heard.at(-1), 1);
  assert.equal(userRows(await lead.rows(), GREEN).length, 1);
  assert.equal(hub.live().leads.find((entry) => entry.id === lead.id).queue?.length || 0, 0);
});

forEachProgram('a failed turn that the hub starts again answers the steer', async (t, kind) => {
  const { program, lead, step } = await steeredDuringTool(t, kind, { options: { transientTurnRetryDelaysMs: [50, 50, 50] } });
  step.ends();
  const third = await program.request(2);
  await third.process.writes;
  const again = [];
  program.toolMs = 300;
  program.auto = (request) => {
    again.push(request);
    if (again.length < 3) request.runs(`echo again-${again.length}`, `Step ${again.length}.`);
    else request.says('Green house.');
  };
  third.fails('socket hang up');
  await until(() => again.length > 2, 'the turn to go on');
  await lead.idle();
  const last = (text) => again.at(-1).users.findLastIndex((user) => user.includes(text));
  assert.ok(last(GREEN) > last('Paint the house.'), 'the turn repeats its request, and the steer comes behind it again');
  const rows = await lead.rows();
  assert.equal(userRows(rows, GREEN).length, 1);
  assert.equal(rows.some((row) => row.streaming), false);
});

test('Grok: a steer that the model refused is not sent again', async (t) => {
  const { program, lead, step } = await steeredDuringTool(t, 'grok');
  step.ends();
  const third = await program.request(2);
  assert.equal(holds(third, GREEN), 1);
  await third.process.writes;
  third.refuses();
  await lead.idle();
  await sleep(A_WHILE);
  assert.equal(program.requests.length, 3);
  assert.equal(userRows(await lead.rows(), GREEN).length, 1);
});

// Gives the files of a folder the content that they had in `saved`. They stay the same files, as after a real crash: the
// hub tells a record that goes on from a new one.
function putBack(folder, saved) {
  const files = (root) => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)));
  const then = files(saved);
  for (const file of files(folder)) if (!then.includes(file)) fs.rmSync(path.join(folder, file));
  for (const file of then) fs.copyFileSync(path.join(saved, file), path.join(folder, file));
}

// The hub keeps the queue and the conversation in two files, and the program keeps the conversation in a third one.
forEachProgram('a crash at any point around a steer neither loses nor doubles it', async (t, kind) => {
  const ctx = await steeredDuringTool(t, kind);
  const { dir, workspace, account, program, hub, lead, second, step } = ctx;
  const copy = async (name) => {
    await hub.instance.store.flush();
    const to = { state: path.join(dir, name, 'state'), account: path.join(dir, name, 'account') };
    fs.cpSync(hub.stateDir, to.state, { recursive: true, filter: (from) => !from.includes('.teharness-writers') });
    fs.cpSync(account, to.account, { recursive: true });
    return to;
  };
  const taken = await copy('taken');
  step.ends();
  const third = await program.request(2);
  assert.equal(holds(third, GREEN), 1);
  await third.process.writes;
  const given = await copy('given');
  const next = third.runs('echo three', 'Green it is.');
  await sleep(A_WHILE);
  const answered = await copy('answered');
  next.ends();
  (await program.request(3)).says('The house is green.');
  await lead.idle();
  await hub.close();

  const states = {
    'taken by the program, not given to the model': taken,
    'given, not answered': given,
    'answered, not noted': { state: given.state, account: answered.account },
    'answered and noted': answered,
  };
  program.toolMs = 300;
  for (const [index, [when, from]] of Object.entries(states).entries()) {
    const stateDir = path.join(dir, `run-${index}`);
    fs.cpSync(from.state, stateDir, { recursive: true });
    putBack(account, from.account);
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
    assert.equal(holds(requests.at(-1), GREEN), 1, `${when}: the model knows it, once`);
    for (const request of requests) assert.ok(holds(request, GREEN) <= 1, `${when}: never twice in one request`);
    const rows = await again.rows();
    assert.equal(userRows(rows, GREEN).length, 1, `${when}: once in the conversation`);
    assert.equal(rows.some((row) => row.streaming), false, `${when}: nothing hangs`);
    assert.equal(again.saved().inflight, undefined, when);
    assert.equal((await again.view()).queue.count, 0, when);
    await started.close();
    program.auto = null;
  }
});

test('the record of a program tells what became of a steer, also after an update of the program', async (t) => {
  const { landedHead, landingState, steerPosition } = await import('../server/lib/landing-record.mjs');
  const file = path.join(tempDir(t, 'record'), 'record.jsonl');
  assert.equal(steerPosition('codex', file), null, 'no record yet');
  assert.equal(steerPosition('codex', null), null);
  const add = (...rows) => fs.appendFileSync(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
  const answer = { codex: { type: 'token_usage_record' }, claude: { type: 'assistant', message: { content: 'Green.' } }, grok: { type: 'assistant', content: 'Green.' } };
  for (const [program, answered] of Object.entries(answer)) {
    fs.writeFileSync(file, `${JSON.stringify({ filler: 'x'.repeat(200) })}\n`);
    const placeOf = (text) => ({ ...steerPosition(program, file), head: landedHead(text) });
    const proof = placeOf(GREEN);
    const short = placeOf('stop');
    assert.equal(landingState(proof), 'absent', program);
    if (program === 'claude') {
      add({ type: 'queue-operation', operation: 'enqueue', content: GREEN }, answered);
      assert.equal(landingState(proof), 'lost', 'Claude Code notes what comes in before the model gets it');
    }
    add({ kind: 'a_new_kind_of_row', nested: { words: [`<steer>${GREEN}</steer>`, 'then stop'] } });
    assert.equal(landingState(proof), 'given', `${program}: its words are enough`);
    add(answered);
    assert.equal(landingState(proof), 'answered', program);
    assert.equal(landingState(short), 'lost', `${program}: but not one short word`);
    fs.renameSync(file, `${file}.old`);
    add({ type: 'summary', text: 'What was said so far, in other words.' }, answered, { filler: 'x'.repeat(400) });
    assert.equal(landingState(proof), 'answered', `${program}: a new file can hold it in a summary`);
    fs.rmSync(file);
    assert.equal(landingState(proof), 'absent', program);
  }
});

test('Antigravity: a second steer that comes while the program still stops for the first one goes in with it', async (t) => {
  for (const gap of [0, 100, 250]) {
    const { hub, program, lead, second } = await busyAgyLead(t);
    program.exitMs = 300;
    const third = program.request(2);
    const sent = [steer(lead)];
    await sleep(gap);
    sent.push(steer(lead, 'And leave the door.'));
    assert.deepEqual((await Promise.all(sent)).map((answer) => answer.delivery), ['steered', 'steered'], `${gap} ms apart`);
    const before = [GREEN, 'And leave the door.'].map((text) => holdsText(second, text));
    assert.deepEqual(before, [0, 0]);
    await third;
    // The first one can still get a request of its own, which ends at once and is never answered.
    const both = await until(() => program.requests.find((request) => holdsText(request, 'And leave the door.')), 'the second steer to be read');
    assert.equal(holdsText(both, GREEN), 1, `${gap} ms apart`);
    assert.equal(holdsText(both, 'And leave the door.'), 1);
    assert.equal((await lead.view()).status, 'working');
    await until(() => lead.saved().inflight, 'the turn to be saved');
    both.runs('echo two', 'Green, and not the door.');
    (await program.request(both.index + 1)).says('The house is green.');
    await lead.idle();
    assert.deepEqual(people(await lead.rows()), ['Paint the house.', GREEN, 'And leave the door.']);
    assert.equal(program.requests.length, both.index + 2, 'nothing is asked twice');
    assert.equal(lead.saved().inflight, undefined);
    await hub.close();
  }
});

test('TE Orch: the same while it still chooses the model for the first steer', async (t) => {
  const { createLeadOrchestrator } = await import('../server/lib/te-orch/index.mjs');
  const models = [{ provider: 'antigravity', model: 'gemini-4-neon-high' }];
  const orchestrator = createLeadOrchestrator({
    teloginsStore: { presentAvailableModels: () => models, providerPriority: () => ['antigravity'], getApiUrl: () => '', getEffectiveApiKey: () => '' },
    resolveModel: (_, model) => ({ id: model || models[0].model, efforts: ['low', 'medium', 'high'] }),
    installedVendors: () => ['antigravity'],
  });
  for (const gap of [0, 150, 450]) {
    const teOrch = { ...orchestrator, beforeTurn: () => sleep(300).then(() => ({ action: 'stay' })) };
    const { hub, program, workspace } = await agyFixture(t, { options: { teOrch } });
    hub.instance.teloginsStore.setDriverProbes(Object.fromEntries(['antigravity', ...Object.keys(PROGRAMS)]
      .map((kind) => [kind, { installed: kind === 'antigravity', path: kind === 'antigravity' ? 'agy' : null }])));
    const created = await hub.api('/api/leads', { name: 'TE Orch lead', provider: 'te', model: 'orch', mode: 'ACT', workspace });
    assert.ok(created.status < 300, JSON.stringify(created.json));
    const lead = leadApi(hub, created.json.lead.id);
    await lead.send('Paint the house.', { busyAction: 'steer' }, BY_HAND);
    (await program.request(0)).runs('echo one', 'I start with the first wall.');
    await program.request(1);
    program.exitMs = 300;
    const sent = [steer(lead)];
    await sleep(gap);
    sent.push(steer(lead, 'And leave the door.'));
    const both = await until(() => program.requests.find((request) => holdsText(request, 'And leave the door.')), `the second steer to be read, ${gap} ms apart`);
    // The turn of the first one ends as it begins, so the next request repeats it as part of the conversation.
    assert.ok(holdsText(both, GREEN), 'the model knows the first one too');
    await Promise.all(sent);
    both.says('Green, and not the door.');
    await lead.idle();
    assert.deepEqual(people(await lead.rows()), ['Paint the house.', GREEN, 'And leave the door.']);
    await hub.close();
  }
});

// One lead of each kind. `requests` are its model requests and `reads` tells how often one holds a text.
const LEADS = {
  Antigravity: async (t) => {
    const ctx = await agyFixture(t);
    return { ...ctx, model: ctx.program, requests: ctx.program.requests, request: ctx.program.request, reads: holdsText };
  },
  ...Object.fromEntries(Object.entries(PROGRAMS).map(([kind, name]) => [name, async (t) => {
    const ctx = await cliFixture(t, kind);
    return { ...ctx, model: ctx.program, requests: ctx.program.requests, request: ctx.program.request, reads: holds };
  }])),
  'A local model': async (t) => {
    const ctx = await localFixture(t);
    return { ...ctx, requests: ctx.model.calls, request: ctx.model.call, reads: holds };
  },
};
const PLANS = {
  goal: { command: '/goal Paint the whole house.', done: '<!-- GOAL_ACHIEVED -->', ended: 'achieved', goesOn: true },
  scheduler: { command: '/scheduler Paint the whole house.', wake: '\n<!-- SCHEDULER_WAKE: 20m | look at the paint -->', next: 'nextWakeAt' },
  loop: { command: '/loop 20m 5t Look at the paint.', next: 'nextFireAt' },
};

for (const [name, open] of Object.entries(LEADS)) {
  for (const [plan, { command, wake = '', done, ended, next, ...rest }] of Object.entries(PLANS)) {
    // Claude Code follows a goal by itself, in one long turn. The end of that turn is the end of the goal.
    const goesOn = rest.goesOn && name !== 'Claude Code';
    test(`${name}: a steer never pauses a ${plan}, which goes on by itself`, async (t) => {
      const { hub, lead, model, requests, request, reads } = await open(t);
      const planned = async () => (await hub.api(`/api/leads/${lead.id}/${plan}`)).json[plan];
      await lead.send(command, { busyAction: 'steer' }, BY_HAND);
      const step = (await request(0)).runs('echo one', 'I start with the first wall.');
      step?.ends();
      const second = await request(1);
      const seen = [];
      const watch = setInterval(async () => { seen.push((await planned())?.status); }, 20);
      t.after(() => clearInterval(watch));
      await until(() => seen.length, 'the first look at the plan');
      let answers = 0;
      model.auto = (later) => {
        if (!reads(later, GREEN)) return later.says('I go on.');
        answers += 1;
        return later.says(answers === 1 || !goesOn ? `Green it is.${wake}` : `The house is green.\n${done}`);
      };
      const { delivery } = await steer(lead);
      assert.equal(delivery, 'steered');
      if (requests.length === 2) second.says('The first wall is done.');
      await until(() => answers === (goesOn ? 2 : 1), 'the steer to be answered, and the goal to go on');
      await lead.idle();
      clearInterval(watch);
      const after = await planned();
      assert.deepEqual([...new Set(seen)].filter((status) => status !== ended), ['active'], 'active all along');
      assert.equal(after.status, ended || 'active', JSON.stringify(after));
      if (next) {
        const minutes = (Date.parse(after[next]) - Date.now()) / 60_000;
        assert.ok(minutes > 18 && minutes <= 20, `the next one comes in ${minutes} minutes`);
      }
      assert.equal(userRows(await lead.rows(), GREEN).length, 1);
      assert.deepEqual(eventsNow(hub, 'lead_goal_paused').concat(eventsNow(hub, 'lead_scheduler_paused'), eventsNow(hub, 'lead_loop_paused')), []);
    });
  }
}

forEachProgram('a goal goes on after a steer that had to start a turn of its own', async (t, kind) => {
  let end;
  const ended = new Promise((resolve) => { end = resolve; });
  const { hub, program, lead } = await cliFixture(t, kind);
  loses(program);
  program.lastMoment = () => ended;
  await lead.send('/goal Paint the whole house.', {}, BY_HAND);
  const first = await program.request(0);
  first.says('The first wall is done.');
  await until(() => first.process.phase === 'last', 'the last answer to be given');
  void steer(lead);
  await until(() => first.process.late.length, 'the steer to be taken');
  const heard = [];
  program.auto = (request) => {
    heard.push(holds(request, GREEN));
    request.says(heard.length < 2 ? 'Green it is.' : 'The house is green.\n<!-- GOAL_ACHIEVED -->');
  };
  end();
  await until(() => heard.length === 2, 'the goal to go on');
  await lead.idle();
  await sleep(A_WHILE);
  const { goal } = (await hub.api(`/api/leads/${lead.id}/goal`)).json;
  assert.deepEqual([goal.status, goal.turnsCompleted, program.requests.length], ['achieved', 3, 3]);
  assert.equal(userRows(await lead.rows(), GREEN).length, 1);
  assert.equal(eventsNow(hub, 'lead_steer_starts_next_turn').length, 1);
}, ['codex', 'grok']);
