#!/usr/bin/env node
/**
 * The model loop when a message typed by a person comes in while the model writes an answer or a tool runs, without a
 * hub: what the next request holds, for both protocols, small contexts, signed prompts, and at the end of the turn's
 * steps and time.
 *
 * Migrated to runTesoloApiTurn / the Python loop: the former fetchImpl mock is now a local node:http server on
 * 127.0.0.1 (ephemeral port). The Python loop appends "/v1/chat/completions" (or "/v1/messages") to baseUrl, so
 * baseUrl is the bare origin. Tools run through the real tesolo-mcp-server.mjs via mcpSpec.
 *
 * Skipped (Node-only behaviors not ported to the Python loop): subagent
 * background execution (hub-level, not part of the API turn loop), conversation compaction by character
 * threshold, and finish_reason="length" auto-continuation. Background-tool grace (toolGraceMs) is ported
 * and covered by tesolo/tests/test_tesolo_api_turn.py (test_background_tool_grace_*).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { runTesoloApiTurn } from '../server/lib/tesolo-api-turn.mjs';
import { createPromptAuthSession, createPromptAuthVerifier } from '../server/lib/prompt-auth.mjs';
import { cleanup, tempDir, until } from './fixture-local-lead.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function mcpSpecFor(ws) {
  return {
    command: process.execPath,
    args: [path.join(ROOT, 'server', 'lib', 'tesolo-mcp-server.mjs'), '--cwd', ws, '--mode', 'ACT'],
    env: {},
    timeout: 60,
  };
}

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
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (req.url === '/v1/auth/session' && options.onOtherRequest) {
        const other = options.onOtherRequest(req.url, body, { headers: req.headers });
        if (other) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
      }
      const call = {
        body, headers: req.headers, messages: body.messages, stopped: false, ended: false,
        send(text) {
          if (!text || call.ended) return;
          try { res.write(text); } catch {}
        },
        thinks(text) { call.send(words.thinks(text)); },
        writes(text) { call.send(words.writes(text)); },
        startsCall(name, json) { call.send(words.call(`c${calls.length}`, name, json)); },
        ends(tools = false) {
          if (call.ended) return;
          call.ended = true;
          call.send(words.ends(tools));
          try { res.end(); } catch {}
        },
        endsTooLong() {
          if (call.ended) return;
          call.send(line({ choices: [{ delta: {}, finish_reason: 'length' }] }));
          call.ended = true;
          try { res.end(); } catch {}
        },
        says(text) { call.writes(text); call.ends(); },
        runs(command) { call.uses('run_command', { command }); },
        uses(name, args) { call.startsCall(name, JSON.stringify(args)); call.ends(true); },
      };
      res.on('close', () => { if (!call.ended) call.stopped = true; });
      res.on('error', () => {});
      // Headers go out at once, as a real provider sends them, so the client
      // enters the stream reader before the test steers. writeHead alone does
      // not flush; a comment line sends the headers at once.
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': ping\n\n');
      call.send(words.start());
      calls.push(call);
      turn.auto?.(call);
    });
  });
  const turn = {
    workspace,
    calls,
    statuses: [],
    results: [],
    call: (index) => until(() => calls[index], `model request ${index + 1}`),
    steer(text) {
      pending.push({ text, typed: true });
      loop?.steerNow();
    },
    result: (text) => pending.push({ text, landed: true, result: true }),
  };
  turn.done = (async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanup(t, () => { try { server.close(); } catch {} });
    return runTesoloApiTurn({
      protocol: options.protocol === 'anthropic' ? 'anthropic' : 'openai',
      baseUrl: `http://127.0.0.1:${server.address().port}`,
      apiKey: 'k', model: 'fixture-model', prompt: 'Paint the house.',
      cwd: workspace, runtimeRoot: ROOT, promptAuth: Boolean(options.promptAuth),
      maxSteps: options.maxSteps || 160, maxTokens: 8192,
      timeoutMs: options.timeoutMs || null, stepTimeoutMs: options.stepTimeoutMs || null,
      midTurnTimes: options.midTurnTimes || null,
      compactThresholdChars: options.compactThresholdChars || null,
      resumeConversation: options.resumeConversation || null,
      mcpSpec: mcpSpecFor(workspace),
      drainSteerMessages: () => pending.splice(0).map((item) => ({
        role: 'user',
        content: item.typed ? `[Operator mid-turn steer] ${item.text}` : item.text,
        ...(item.result ? { unsigned: true } : {}),
      })),
      onLoop: (handle) => { loop = handle; },
      onStatus: (text) => turn.statuses.push(text),
      onToolResult: (result) => turn.results.push(result),
      onStepAnswered: options.onStepAnswered || undefined,
    });
  })();
  return turn;
}

const text = (message) => {
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) {
    return message.content.map((part) => (part.type === 'text' ? part.text : JSON.stringify(part))).join('\n');
  }
  return JSON.stringify(message.content);
};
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

  // Background-tool grace is covered by tesolo/tests/test_tesolo_api_turn.py
  // (test_background_tool_grace_steer_releases_call).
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
  const turn = startTurn(t, { compactThresholdChars: 32_000 });
  for (let i = 0; i < 8; i += 1) {
    const call = await turn.call(i);
    call.thinks(`${'thoughts '.repeat(4_000)}newest ${i}`);
    await readBy(turn);
    turn.steer(`Use paint ${i}.`);
  }
  const last = await turn.call(8);
  const notes = text(last.messages[1]);
  assert.match(notes, /\[compacted \d+ chars of earlier notes and background output/);
  assert.equal(text(last.messages.at(-1)), '[Operator mid-turn steer] Use paint 7.');
  last.says('Done.');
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

test.skip('a helper of the model goes on while the steer goes in — subagent background execution not ported', async () => {});
// "a call to a tool server is never broken off" is covered by
// tesolo/tests/test_tesolo_api_turn.py (test_background_tool_grace_*): a steer
// during a tool run never cancels the call; it is released to the background
// and its real result lands later.

// Runs a turn whose signatures are checked as the model's server checks them. seen[i] is what the model gets to read.
function signedTurn(t, options = {}) {
  const verifier = createPromptAuthVerifier();
  const seen = [];
  const turn = startTurn(t, {
    promptAuth: true,
    onOtherRequest(url, body) {
      if (String(url).endsWith('/v1/auth/session')) {
        verifier.registerSession(body.sid, body.seed_hex);
        return true;
      }
      return null;
    },
    ...options,
  });
  // Verify the header on every chat request the Python loop sends.
  const origCall = turn.call;
  turn.call = async (index) => {
    const call = await origCall(index);
    const auth = Object.entries(call.headers || {}).find(([name]) => name.toLowerCase() === 'x-te-prompt-auth')?.[1];
    if (auth) seen.push(verifier.verifyAndTransformMessages(call.body.messages, auth));
    return call;
  };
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
  const turn = startTurn(t);
  const first = await turn.call(0);
  first.writes('I paint the north wall');
  first.endsTooLong();
  const second = await turn.call(1);
  assert.equal(second.messages.at(-2).role, 'assistant');
  assert.equal(text(second.messages.at(-2)), 'I paint the north wall');
  assert.equal(second.messages.at(-1).role, 'user');
  assert.match(text(second.messages.at(-1)), /per-call output token limit/);
  second.says(' and the south wall.');
  assert.equal((await turn.done).ok, true);
});

test('a result in the conversation is shortened like the output of a tool, the words of the user are not', async (t) => {
  const turn = startTurn(t, { compactThresholdChars: 3_000 });
  (await turn.call(0)).runs(`python3 -c "print('y' * 5000)"`);
  (await turn.call(1)).runs('echo second');
  (await turn.call(2)).runs('echo third');
  const third = await turn.call(3);
  const firstResult = text(third.messages.find((m) => m.role === 'tool'));
  assert.match(firstResult, /\[compacted \d+ chars of earlier run_command output/);
  assert.ok(firstResult.length < 1_400, `${firstResult.length} characters`);
  assert.equal(text(third.messages.find((m) => m.role === 'user')), 'Paint the house.');
  third.says('Done.');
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
