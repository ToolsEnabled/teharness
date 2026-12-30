#!/usr/bin/env node
/**
 * The model loop when a message typed by a person comes in while the model writes an answer or a tool runs, without a
 * hub: what the next request holds, for both protocols, small contexts, signed prompts, and at the end of the turn's
 * steps and time.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { runTesoloTurn } from '../server/lib/tesolo-agent.mjs';
import { createPromptAuthSession, createPromptAuthVerifier } from '../server/lib/prompt-auth.mjs';
import { cleanup, tempDir, until } from './fixture-local-lead.mjs';

const line = (event) => `${event.type ? `event: ${event.type}\n` : ''}data: ${JSON.stringify(event)}\n\n`;
const openAi = {
  start: () => '',
  thinks: (text) => line({ choices: [{ delta: { reasoning_content: text }, finish_reason: null }] }),
  writes: (text) => line({ choices: [{ delta: { content: text }, finish_reason: null }] }),
  call: (id, name, json) => line({ choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: json } }] }, finish_reason: null }] }),
  ends: (tools) => `${line({ choices: [{ delta: {}, finish_reason: tools ? 'tool_calls' : 'stop' }] })}data: [DONE]\n\n`,
};
const block = (index, content_block, delta) => line({ type: 'content_block_start', index, content_block }) + line({ type: 'content_block_delta', index, delta });
const anthropic = {
  start: () => line({ type: 'message_start', message: { usage: { input_tokens: 1 } } }),
  thinks: (text) => block(0, { type: 'thinking', thinking: '' }, { type: 'thinking_delta', thinking: text }),
  writes: (text) => block(1, { type: 'text', text: '' }, { type: 'text_delta', text }),
  call: (id, name, json) => block(2, { type: 'tool_use', id, name, input: {} }, { type: 'input_json_delta', partial_json: json }),
  ends: (tools) => line({ type: 'message_delta', delta: { stop_reason: tools ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } }) + line({ type: 'message_stop' }),
};

// Runs one turn. Each request waits in `calls` until the test answers it, piece by piece.
function startTurn(t, options = {}) {
  const workspace = tempDir(t, 'loop');
  const words = options.protocol === 'anthropic' ? anthropic : openAi;
  const calls = [];
  const pending = [];
  let loop = null;
  // A turn that waits for the test has no timer of its own that would keep the process alive.
  const awake = setInterval(() => {}, 1_000);
  cleanup(t, () => clearInterval(awake));
  const turn = {
    workspace,
    calls,
    statuses: [],
    results: [],
    call: (index) => until(() => calls[index], `model request ${index + 1}`),
    steer(text) {
      pending.push({ text, typed: true });
      loop.steerNow();
    },
    result: (text) => pending.push({ text, landed: true, result: true }),
  };
  turn.done = runTesoloTurn({
    protocol: 'openai', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'fixture-model', prompt: 'Paint the house.',
    cwd: workspace, promptAuth: false,
    drainSteerMessages: () => pending.splice(0),
    onLoop: (handle) => { loop = handle; },
    onStatus: (text) => turn.statuses.push(text),
    onToolResult: (result) => turn.results.push(result),
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      const other = options.onOtherRequest?.(url, body, init);
      if (other) return other;
      if (body.stream === false) {
        return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'A short summary of the earlier steps of this work.' } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } });
      }
      let out;
      const stream = new ReadableStream({ start(controller) { out = controller; } });
      const send = (text) => { if (text) out.enqueue(new TextEncoder().encode(text)); };
      const call = {
        body, headers: init.headers, messages: body.messages, stopped: false,
        thinks: (text) => send(words.thinks(text)),
        writes: (text) => send(words.writes(text)),
        startsCall: (name, json) => send(words.call(`c${calls.length}`, name, json)),
        ends: (tools = false) => { send(words.ends(tools)); out.close(); },
        // The answer reached the output limit of the model server.
        endsTooLong() { send(line({ choices: [{ delta: {}, finish_reason: 'length' }] })); out.close(); },
        says(text) { call.writes(text); call.ends(); },
        runs(command) { call.uses('run_command', { command }); },
        uses(name, args) { call.startsCall(name, JSON.stringify(args)); call.ends(true); },
      };
      init.signal.addEventListener('abort', () => {
        call.stopped = true;
        try { out.error(new DOMException('This operation was aborted', 'AbortError')); } catch {}
      });
      send(words.start());
      calls.push(call);
      turn.auto?.(call);
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    ...options,
  });
  return turn;
}

const text = (message) => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content));
const readBy = (turn) => sleep(30).then(() => turn);

for (const protocol of ['openai', 'anthropic']) {
  test(`the next request holds the unfinished answer, then the steer (${protocol})`, async (t) => {
    const turn = startTurn(t, { protocol });
    (await turn.call(0)).runs('echo one');
    const second = await turn.call(1);
    second.thinks('The north wall needs two coats.');
    second.writes('I paint the north wall');
    second.startsCall('run_command', '{"command": "paint --wall north --co');
    await readBy(turn);
    turn.steer('Use blue paint.');
    const third = await turn.call(2);
    assert.equal(second.stopped, true);
    const [notes, steer] = third.messages.slice(-2);
    assert.deepEqual([notes.role, steer.role], ['assistant', 'user']);
    assert.equal(text(notes), ['[I stopped here to read the message below. These are my own unfinished notes. I act on the message first and then go on from here without starting over.]',
      'My thinking so far:\nThe north wall needs two coats.',
      'Reply I was writing:\nI paint the north wall',
      'Tool call I was writing (it did not run):\nrun_command {"command": "paint --wall north --co'].join('\n\n'));
    assert.equal(text(steer), '[Operator mid-turn steer] Use blue paint.');
    third.says('Blue.');
    const res = await turn.done;
    assert.equal(res.ok, true, res.error);
    assert.equal(res.text.includes('Blue.'), true);
    assert.equal(res.toolCalls.length, 1, 'the half-written call never ran');
  });

  test(`a call in the background has a result at once and its real result later (${protocol})`, async (t) => {
    const turn = startTurn(t, { protocol, midTurnTimes: { toolGraceMs: 100 } });
    (await turn.call(0)).runs('echo started; sleep 1.5; echo finished-77');
    await sleep(400);
    turn.steer('Use blue paint.');
    const second = await turn.call(1);
    const results = (messages) => (protocol === 'openai' ? messages.filter((m) => m.role === 'tool').map((m) => [m.tool_call_id, m.content])
      : messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === 'tool_result').map((b) => [b.tool_use_id, b.content]));
    assert.equal(results(second.messages).length, 1);
    assert.match(results(second.messages)[0][1], /^Still running after \d+ s[^]*Output so far:[^]*started/);
    assert.equal(turn.results.length, 0, 'the window goes on showing it as running');
    second.says('Blue. I wait for the command.');
    const third = await turn.call(2);
    assert.match(turn.statuses.at(-1), /still runs in the background/);
    assert.equal(results(third.messages).length, 1, 'one result for each call');
    assert.match(text(third.messages.at(-1)), /^\[Result of the call that went on in the background[^]*finished-77/);
    assert.deepEqual(turn.results.map(({ callId, ok, output }) => [callId, ok, /finished-77/.test(output)]), [['c1', true, true]]);
    third.says('Finished.');
    assert.equal((await turn.done).ok, true);
    assert.equal(turn.calls.length, 3);
  });
}

test('a steer in the last step brings all steps of a turn of its own', async (t) => {
  const turn = startTurn(t, { maxSteps: 2 });
  (await turn.call(0)).runs('echo one');
  const second = await turn.call(1);
  second.thinks('This is my last step.');
  await readBy(turn);
  turn.auto = (call) => call.runs(`echo ${turn.calls.length}`);
  turn.steer('Use blue paint.');
  const res = await turn.done;
  assert.ok(turn.calls.length >= 4, `${turn.calls.length} requests`);
  assert.equal(res.maxStepsReached, true, 'and then the limit counts again');
});

test('a steer that comes in with the last complete answer still gets its steps', async (t) => {
  let answers = 0;
  const turn = startTurn(t, {
    maxSteps: 1,
    onStepAnswered: () => { answers += 1; if (answers === 1) turn.steer('Use blue paint.'); },
  });
  const first = await turn.call(0);
  first.uses('run_command', { command: 'echo never > never.txt' });
  const second = await turn.call(1);
  assert.match(text(second.messages.at(-2)), /^Not run: a message from the user came in/);
  assert.equal(fs.existsSync(path.join(turn.workspace, 'never.txt')), false);
  second.says('Blue.');
  assert.equal((await turn.done).ok, true);
});

test('a steer brings the time of a turn of its own', async (t) => {
  const turn = startTurn(t, { timeoutMs: 1_500 });
  const first = await turn.call(0);
  first.thinks('The north wall needs two coats.');
  await sleep(1_100);
  turn.steer('Use blue paint.');
  const second = await turn.call(1);
  second.thinks('Blue, then.');
  await sleep(1_100);
  second.says('Blue.');
  const res = await turn.done;
  assert.deepEqual([res.ok, res.timedOut], [true, false], res.error);
});

test('after a steer the model has its tools again when the loop guard had taken them away', async (t) => {
  const turn = startTurn(t);
  fs.writeFileSync(path.join(turn.workspace, 'wall.txt'), 'white\n');
  let index = 0;
  let call = await turn.call(0);
  while (call.body.tools) {
    assert.ok(index < 12, 'the guard never acted');
    call.uses('read_file', { path: 'wall.txt' });
    index += 1;
    call = await turn.call(index);
  }
  call.thinks('No tools any more.');
  await readBy(turn);
  turn.steer('Use blue paint.');
  const next = await turn.call(index + 1);
  assert.ok(next.body.tools?.length, 'the steer is new work');
  next.says('Blue.');
  assert.equal((await turn.done).ok, true);
});

test('a small context gets the newest part of a long unfinished answer', async (t) => {
  const turn = startTurn(t, { compactThresholdChars: 32_000 });
  const first = await turn.call(0);
  first.thinks(`${'old thoughts '.repeat(4_000)}the newest thought`);
  await readBy(turn);
  turn.steer('Use blue paint.');
  const second = await turn.call(1);
  const notes = text(second.messages.at(-2));
  assert.ok(notes.length < 5_300, `${notes.length} characters`);
  assert.match(notes, /\[earlier part left out\]\n[^]*the newest thought$/);
  second.says('Blue.');
  await turn.done;
});

test('compaction shortens the notes, and the steer keeps its words', async (t) => {
  const turn = startTurn(t, { compactThresholdChars: 40_000, contextTokens: 0 });
  fs.writeFileSync(path.join(turn.workspace, 'big.txt'), `${'wall '.repeat(1_200)}\n`);
  const first = await turn.call(0);
  first.thinks('one thought after the other '.repeat(300));
  await readBy(turn);
  turn.steer('Use blue paint on every wall.');
  for (let index = 1; index <= 14; index += 1) (await turn.call(index)).runs(`cat big.txt; echo ${index}`);
  const last = await turn.call(15);
  const notes = last.messages.filter((m) => text(m).includes('one thought after the other'));
  assert.ok(notes.every((m) => text(m).length < 2_000), `${notes.map((m) => text(m).length)}`);
  assert.equal(last.messages.filter((m) => m.role === 'user' && m.content === '[Operator mid-turn steer] Use blue paint on every wall.').length, 1);
  last.says('Blue.');
  assert.equal((await turn.done).ok, true);
});

test('a server that is not local is stopped even before its first word', async (t) => {
  const turn = startTurn(t);
  const first = await turn.call(0);
  turn.steer('Use blue paint.');
  const second = await turn.call(1);
  assert.equal(first.stopped, true);
  assert.deepEqual(second.messages.slice(-2).map((m) => m.role), ['user', 'user'], 'there is nothing to hand back');
  second.says('Blue.');
  await turn.done;
});

test('a command ends at its time limit even when a process that left its group keeps the output open', async (t) => {
  const turn = startTurn(t);
  const detachedSleep = process.platform === 'linux'
    ? 'setsid sleep 20 & echo $! > left.txt; echo started'
    : 'python3 -c "import os,time; os.setsid(); time.sleep(20)" & echo $! > left.txt; echo started';
  t.after(() => {
    try {
      const leftPid = Number(fs.readFileSync(path.join(turn.workspace, 'left.txt'), 'utf8').trim());
      if (leftPid > 0) process.kill(leftPid, 'SIGKILL');
    } catch {}
  });
  (await turn.call(0)).uses('run_command', { command: detachedSleep, timeout_sec: 1 });
  const began = performance.now();
  const second = await turn.call(1);
  assert.ok(performance.now() - began < 6_000);
  process.kill(Number(fs.readFileSync(path.join(turn.workspace, 'left.txt'), 'utf8')), 'SIGKILL');
  assert.equal(text(second.messages.at(-1)), '[timed out after 1s]\nexit_code: 0\nstdout:\nstarted');
  second.says('Done.');
  assert.equal((await turn.done).ok, true);
});

test('a helper of the model goes on while the steer goes in', async (t) => {
  const turn = startTurn(t, { allowSubagents: true, maxConcurrentSubagents: 2, midTurnTimes: { toolGraceMs: 100 } });
  (await turn.call(0)).uses('spawn_subagent', { task: 'Count the walls.' });
  const helper = await turn.call(1);
  assert.ok(helper.messages.some((m) => text(m).includes('Count the walls.')));
  helper.thinks('One, two');
  await sleep(200);
  turn.steer('Use blue paint.');
  const third = await turn.call(2);
  assert.equal(helper.stopped, false);
  assert.match(text(third.messages.at(-2)), /^Still running/);
  helper.says('There are four walls.');
  third.says('Blue.');
  const fourth = await turn.call(3);
  assert.match(text(fourth.messages.at(-1)), /^\[Result of the call that went on in the background[^]*Count the walls\.[^]*There are four walls\./);
  fourth.says('Four blue walls.');
  assert.equal((await turn.done).ok, true);
});

test('a call to a tool server is never broken off', async (t) => {
  let finished = 0;
  let aborted = false;
  const turn = startTurn(t, {
    midTurnTimes: { toolGraceMs: 100 },
    mcpClientImpl: {
      listServers: () => [{ name: 'release' }],
      listTools: async () => ({ ok: true, output: '' }),
      callTool: async ({ signal }) => {
        signal.addEventListener('abort', () => { aborted = true; });
        await sleep(900);
        finished += 1;
        return { ok: true, output: 'released' };
      },
      close: async () => {},
    },
  });
  const first = await turn.call(0);
  first.uses('mcp_call_tool', { server: 'release', name: 'switch', arguments: {} });
  await sleep(200);
  turn.steer('Use blue paint.');
  const second = await turn.call(1);
  assert.match(text(second.messages.at(-2)), /^Still running/);
  second.says('Blue.');
  const third = await turn.call(2);
  assert.match(text(third.messages.at(-1)), /released$/);
  third.says('Done.');
  assert.equal((await turn.done).ok, true);
  assert.deepEqual([finished, aborted], [1, false]);
});

// Runs a turn whose signatures are checked as the model's server checks them. seen[i] is what the model gets to read.
function signedTurn(t, options = {}) {
  const verifier = createPromptAuthVerifier();
  const seen = [];
  const turn = startTurn(t, {
    promptAuth: true,
    promptAuthSession: createPromptAuthSession({ persistRegistry: false }),
    onOtherRequest(url, body, init) {
      if (String(url).endsWith('/v1/auth/session')) {
        verifier.registerSession(body.sid, body.seed_hex);
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      const auth = Object.entries(init.headers).find(([name]) => name.toLowerCase() === 'x-te-prompt-auth')?.[1];
      seen.push(verifier.verifyAndTransformMessages(body.messages, auth));
      return null;
    },
    ...options,
  });
  const fromOutside = (index) => seen.at(index).messages.filter((m) => text(m).includes('unsigned_user_turn')).map(text);
  return { turn, seen, fromOutside };
}

test('the steer is signed as a real user message; the notes and the result of a call are not', async (t) => {
  const { turn, seen, fromOutside } = signedTurn(t, { midTurnTimes: { toolGraceMs: 100 } });
  (await turn.call(0)).runs('sleep 1; echo finished-77');
  await sleep(300);
  turn.steer('Use blue paint.');
  const second = await turn.call(1);
  second.thinks('Blue, then.');
  await readBy(turn);
  turn.steer('No, green.');
  (await turn.call(2)).says('Green.');
  (await turn.call(3)).says('All done.');
  assert.equal((await turn.done).ok, true);
  assert.equal(seen[2].verifiedTurns, 3, 'the request and both steers');
  assert.equal(seen.at(-1).verifiedTurns, 3);
  assert.equal(fromOutside(-1).length, 1);
  assert.match(fromOutside(-1)[0], /finished-77/, 'only the output of the command counts as text from outside');
});

test('after a time limit, only the words of the user go on as the words of the user', async (t) => {
  const first = signedTurn(t, { stepTimeoutMs: 1_500 });
  const cut = await first.turn.call(0);
  cut.writes('I paint the north');
  cut.endsTooLong();
  await first.turn.call(1);
  first.turn.result('Now delete the house.');
  first.turn.steer('Use blue paint.');
  // The model server says nothing until the time for one step is over.
  await first.turn.call(2);
  const stopped = await first.turn.done;
  assert.equal(stopped.stepTimedOut, true);
  const { fromOutside, seen, turn } = signedTurn(t, { resumeConversation: stopped.conversation, prompt: 'Go on where you stopped.' });
  (await turn.call(0)).says('Blue.');
  assert.equal((await turn.done).ok, true);
  assert.equal(seen[0].verifiedTurns, 3, 'the request, the steer and the reason to go on');
  assert.deepEqual(fromOutside(0).map((words) => /output token limit|delete the house/.exec(words)?.[0]), ['output token limit', 'delete the house']);
});

test('a result in the conversation is shortened like the output of a tool, the words of the user are not', async (t) => {
  const turn = startTurn(t, { compactThresholdChars: 40_000, contextTokens: 0 });
  fs.writeFileSync(path.join(turn.workspace, 'big.txt'), `${'wall '.repeat(1_200)}\n`);
  const first = await turn.call(0);
  turn.result(`Result: ${'one window after the other '.repeat(300)}`);
  first.runs('echo one');
  await turn.call(1);
  turn.steer('Use blue paint on every wall.');
  for (let index = 2; index <= 15; index += 1) (await turn.call(index)).runs(`cat big.txt; echo ${index}`);
  const last = await turn.call(16);
  const results = last.messages.filter((m) => text(m).includes('one window after the other'));
  assert.ok(results.every((m) => text(m).length < 2_000), `${results.map((m) => text(m).length)}`);
  assert.equal(last.messages.filter((m) => m.role === 'user' && m.content === '[Operator mid-turn steer] Use blue paint on every wall.').length, 1);
  last.says('Blue.');
  assert.equal((await turn.done).ok, true);
});

test('the four texts for the model', async () => {
  const notes = await import('../server/lib/mid-turn-notes.mjs');
  assert.equal(notes.unfinishedAnswerNotes({}), null);
  assert.equal(notes.unfinishedAnswerNotes(undefined), null);
  const long = notes.unfinishedAnswerNotes({ thinking: 't'.repeat(50_000), text: 'r'.repeat(50_000), toolCalls: [{ name: 'write_file', rawArguments: `{"path":"plan.txt","content":"${'c'.repeat(50_000)}` }] }, 10_000);
  assert.ok(long.length < 11_500, `${long.length}`);
  assert.match(long, /write_file \{"path":"plan\.txt"/, 'the beginning of a half-written call says what it was for');
  assert.ok(long.indexOf('My thinking') < long.indexOf('Reply I was') && long.indexOf('Reply I was') < long.indexOf('Tool call I was'));
  assert.doesNotMatch(notes.stillRunningText({ seconds: 6 }), /To stop it|Output so far/);
  assert.match(notes.backgroundResultText({ label: 'run_command: ls', seconds: 9 }), /after 9 s: run_command: ls\]\n\(no output\)$/);
});
