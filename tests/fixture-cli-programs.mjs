/**
 * Played Codex, Claude Code and Grok programs for tests of messages that come in while they work. They speak as much of
 * the protocols of codex 0.179.0, claude 2.1.355 and grok 1.0.116 as the hub uses, keep the record of a conversation in
 * the file where the real one keeps it, and do with a message what those versions were seen to do:
 *   - all three give it to the model with the next request, behind the results of the tools that are running;
 *   - Codex gives up an answer that is still being written for it, also when a tool of that answer runs already;
 *   - a message for the last request gets an answer: from Codex and Grok in the same turn, from Claude Code in one right
 *     behind it. What comes in after that answer is `late`: with Codex and Claude Code it makes no difference, and Grok
 *     answers it in a prompt of its own, which it announces before it answers the first one and ends with a notice;
 *   - Codex writes its record just before the live output, Claude Code and Grok write it a moment after.
 * A resumed conversation goes on with what the record holds. Each model request waits in `requests` until the test
 * answers it, and the tools of an answer run until the test ends them.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

import { createFixtureChild } from './fixture-cli-child.mjs';
import { leadApi, openHub, tempDir, until } from './fixture-local-lead.mjs';

const RECORD_DELAY_MS = 50;
const LAST_MOMENT_MS = 100;
const REFUSAL = 'refusal';

const textOf = (content) => (typeof content === 'string' ? content : (content || []).map((part) => part.text || '').join(''));
const readRecord = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
const responseItem = (payload) => ({ type: 'response_item', payload });

// Each program: where its record is, how it writes down what happens, what a row of it tells the model as a message, and
// how it talks to the hub.
const PROGRAMS = {
  codex: {
    recordOf: ({ env }, id) => path.join(env.CODEX_HOME, 'sessions', '2026', '12', '22', `rollout-2026-12-22T10-00-00-${id}.jsonl`),
    message: (text) => responseItem({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] }),
    text: (text) => responseItem({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }),
    calls: (tools) => tools.map(({ id, command }) => responseItem({ type: 'function_call', name: 'exec_command', call_id: id, arguments: JSON.stringify({ cmd: command }) })),
    answered: () => [{ type: 'token_usage_record' }],
    result: ({ id, command }) => responseItem({ type: 'function_call_output', call_id: id, output: `ran ${command}` }),
    told: (row) => (row.payload?.role === 'user' ? textOf(row.payload.content) : ''),
    play: playCodex,
  },
  claude: {
    recordOf: ({ env, cwd }, id) => path.join(env.CLAUDE_CONFIG_DIR, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${id}.jsonl`),
    message: (text, { during } = {}) => (during
      ? { type: 'attachment', isSidechain: false, attachment: { type: 'queued_command', prompt: [{ type: 'text', text }], commandMode: 'prompt' } }
      : { type: 'user', isSidechain: false, message: { role: 'user', content: [{ type: 'text', text }] } }),
    text: (text) => ({ type: 'assistant', isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text }] } }),
    calls: (tools) => tools.map(({ id, command }) => ({ type: 'assistant', isSidechain: false, message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } })),
    answered: () => [],
    result: ({ id, command }) => ({ type: 'user', isSidechain: false, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: `ran ${command}` }] } }),
    told: (row) => (row.attachment?.type === 'queued_command' ? textOf(row.attachment.prompt) : row.type === 'user' ? textOf(row.message.content) : ''),
    play: playClaude,
  },
  grok: {
    recordOf: ({ env, cwd }, id) => path.join(env.GROK_HOME, 'sessions', encodeURIComponent(cwd), id, 'chat_history.jsonl'),
    message: (text, { during } = {}) => ({ type: 'user', content: [{ type: 'text', text: `${during ? 'The user sent a message while you were working:\n' : ''}<user_query>\n${text}\n</user_query>` }],
      ...(during ? { synthetic_reason: 'interjection' } : {}) }),
    // One row holds the whole answer.
    text: () => null,
    calls: () => [],
    answered: ({ text, tools }) => [{ type: 'assistant', content: text, ...(tools.length ? { tool_calls: tools.map(({ id, command }) => ({ id, name: 'run_terminal_command', arguments: JSON.stringify({ command }) })) } : {}) }],
    result: ({ id, command }) => ({ type: 'tool_result', tool_call_id: id, content: `ran ${command}` }),
    told: (row) => (row.type === 'user' ? textOf(row.content) : ''),
    play: playGrok,
  },
};

export function cliProgram(kind) {
  const requests = [];
  const processes = [];
  const program = {
    kind,
    requests,
    processes,
    auto: null,
    // For tests of what can go wrong: the program answers a message with an error, for Codex perhaps only when the turn has
    // ended, writes no record, reads nothing while its tools run, or takes a message after its last answer and never gives
    // it to the model.
    refusesMessages: false,
    refusesAfterEnd: false,
    hidesRecord: false,
    readsLate: false,
    losesLate: false,
    // Resolves when a turn ends that has had its last answer.
    lastMoment: () => sleep(LAST_MOMENT_MS),
    request: (index) => until(() => requests[index], `model request ${index + 1}`),
    spawnImpl(command, args, options) {
      if (path.basename(command) !== kind) return spawn(command, args, options);
      const run = createRun(program, args, options);
      processes.push(run);
      void PROGRAMS[kind].play(program, run).catch((err) => { run.error = err; run.child.stderr.write(`${err.stack}\n`); });
      return run.child;
    },
  };
  return program;
}

function createRun(program, args, { env, cwd }) {
  const format = PROGRAMS[program.kind];
  const child = createFixtureChild();
  const run = {
    args: [...args], env, cwd, child, id: null, record: null, prompt: null,
    vanished: false,
    // What the model has been told in this conversation, what waits for its next request, and what came in too late.
    told: [], pending: [], late: [],
    // 'writing' while the model answers, 'tools' while tools run, 'last' after its last answer.
    phase: null, asking: null, stopped: false,
    alive: () => child.exitCode === null && !run.vanished && !run.stopped,
    say: (line) => { if (run.alive()) child.stdout.write(`${JSON.stringify(line)}\n`); },
    open(id, { resumed = false } = {}) {
      run.id = id;
      run.record = format.recordOf(run, id);
      fs.mkdirSync(path.dirname(run.record), { recursive: true });
      if (resumed) run.told = readRecord(run.record).map(format.told).filter(Boolean);
      else if (!program.hidesRecord) fs.writeFileSync(run.record, '');
    },
    writes: Promise.resolve(),
    write(rows) {
      const lines = rows.filter(Boolean).map((row) => `${JSON.stringify(row)}\n`).join('');
      const append = () => { if (run.alive() && lines && !program.hidesRecord) fs.appendFileSync(run.record, lines); };
      if (program.kind === 'codex') append();
      else run.writes = Promise.all([run.writes, sleep(RECORD_DELAY_MS)]).then(append);
    },
    tell(text, options) {
      run.told.push(text);
      run.write([format.message(text, options)]);
    },
    exit(code) {
      if (child.exitCode !== null) return;
      child.exitCode = code;
      child.emit('exit', code, null);
      child.emit('close', code, null);
    },
  };
  return run;
}

async function* messagesOf(program, run) {
  for await (const line of readline.createInterface({ input: run.child.stdin })) {
    if (program.readsLate) await until(() => run.phase !== 'tools', 'the tools to end');
    if (!run.alive()) return;
    if (line.trim()) yield JSON.parse(line);
  }
}

function ask(program, run) {
  return new Promise((resolve) => {
    run.phase = 'writing';
    const request = {
      index: program.requests.length,
      at: performance.now(),
      process: run,
      conversationId: run.id,
      // What the model is told as somebody's words, in order.
      users: [...run.told],
      // True when the program gave up this answer for a message.
      stopped: false,
      /** Answers with tool calls. The tools end with ends(). `writing`: they start while the rest is being written, up to written(). */
      calls(commands, text = '', { writing = false } = {}) {
        const step = { text, tools: commands.map((command) => ({ id: `call-${randomUUID()}`, command })) };
        step.complete = new Promise((done) => { step.written = done; });
        step.over = new Promise((done) => { step.ends = done; });
        if (!writing) step.written();
        if (program.toolMs !== undefined) setTimeout(step.ends, program.toolMs);
        resolve(step);
        return step;
      },
      runs: (command, text, options) => request.calls([command], text, options),
      says: (text) => resolve({ text, tools: [] }),
      // The program gives up on this request, as it does after its own retries, or dies. Grok can also tell of a refusal.
      fails: (error) => resolve({ error }),
      refuses: () => resolve({ error: REFUSAL }),
      dies: () => run.exit(1),
      give_up() { request.stopped = true; resolve(null); },
    };
    run.asking = request;
    program.requests.push(request);
    program.auto?.(request);
  });
}

// One turn from its message to the last answer: `voice` is what the program prints. Resolves with the error of a failed
// turn, or null, or undefined when it was stopped or the program is gone.
async function playTurn(program, run, prompt, voice, { during: isLate = false } = {}) {
  const format = PROGRAMS[program.kind];
  const takePending = (during) => {
    for (const message of run.pending.splice(0)) {
      run.tell(message.text, { during });
      voice.heard?.(message);
    }
  };
  run.prompt ??= prompt;
  run.tell(prompt, { during: isLate });
  voice.began?.(prompt);
  for (;;) {
    let during = true;
    const answer = await ask(program, run);
    if (!run.alive()) return undefined;
    if (answer?.error) return answer.error;
    if (answer) {
      const { text, tools } = answer;
      if (text) {
        run.write([format.text(text)]);
        voice.text(text);
      }
      run.write(format.calls(tools));
      for (const tool of tools) voice.toolStarts(tool);
      await answer.complete;
      if (!run.alive()) return undefined;
      run.write(format.answered(answer));
      if (tools.length) {
        run.phase = 'tools';
        await answer.over;
        if (!run.alive()) return undefined;
        for (const tool of tools) voice.toolEnds(tool);
        run.write(tools.map(format.result));
      } else {
        const inTime = run.pending.length > 0;
        run.phase = 'last';
        await program.lastMoment();
        if (!run.alive()) return undefined;
        if (program.losesLate) run.pending.length = 0;
        if (!run.pending.length || (!inTime && program.kind === 'grok')) {
          run.phase = null;
          await run.writes;
          return null;
        }
        during = !voice.nextTurn?.(text);
      }
    }
    takePending(during);
  }
}

// A message for the running turn. False when the program does not take it.
function takeMessage(program, run, message) {
  if (program.refusesMessages || !run.phase) return false;
  if (run.phase === 'last') run.late.push(message.text);
  run.pending.push(message);
  // While Codex still receives an answer, a message makes it drop the rest.
  if (program.kind === 'codex' && run.phase === 'writing') run.asking.give_up();
  return true;
}

async function playCodex(program, run) {
  const { say } = run;
  const note = (method, params) => say({ method, params: { threadId: run.id, turnId: run.turnId, ...params } });
  const item = (method, value) => note(method, { item: value });
  const command = ({ id, command: text }, more) => ({ type: 'commandExecution', id, command: text, ...more });
  let answers = [];
  const userMessage = ({ text, clientId = null }) => {
    const value = { type: 'userMessage', id: randomUUID(), clientId, content: [{ type: 'text', text }] };
    item('item/started', value);
    item('item/completed', value);
  };
  const voice = {
    began: (text) => userMessage({ text }),
    heard: userMessage,
    text(text) {
      const value = { type: 'agentMessage', id: `msg-${randomUUID()}`, text, phase: null };
      answers.push(value);
      item('item/started', value);
      item('item/completed', value);
    },
    toolStarts: (tool) => item('item/started', command(tool, { status: 'inProgress' })),
    toolEnds: (tool) => item('item/completed', command(tool, { status: 'completed', aggregatedOutput: `ran ${tool.command}` })),
  };
  const findRecord = (id) => { run.id = id; return PROGRAMS.codex.recordOf(run, id); };
  for await (const msg of messagesOf(program, run)) {
    const { id, method, params } = msg;
    const reply = (result) => say({ id, result });
    const refuse = (message) => say({ id, error: { code: -32600, message } });
    if (method === 'initialize') reply({ userAgent: 'codex', codexHome: run.env.CODEX_HOME });
    else if (method === 'thread/start' || method === 'thread/resume') {
      const resumed = method === 'thread/resume';
      if (resumed && !fs.existsSync(findRecord(params.threadId))) refuse('no rollout found for the thread');
      else {
        run.open(resumed ? params.threadId : randomUUID(), { resumed });
        if (!resumed) run.write([{ type: 'session_meta', payload: { id: run.id } }]);
        reply({ thread: { id: run.id, path: program.hidesRecord ? null : run.record } });
      }
    } else if (method === 'turn/start') {
      const turnId = run.turnId = randomUUID();
      reply({ turn: { id: turnId, status: 'inProgress', items: [] } });
      note('turn/started', { turn: { id: turnId, status: 'inProgress', items: [] } });
      answers = [];
      void playTurn(program, run, textOf(params.input), voice).then((error) => {
        if (error === undefined) return;
        const failed = error && { message: error, codexErrorInfo: /usage limit/.test(error) ? 'usageLimitExceeded' : null };
        note('turn/completed', { turn: { id: turnId, status: error ? 'failed' : 'completed', error: failed || null, items: answers.slice(-1) } });
      });
    } else if (method === 'turn/steer' && program.refusesAfterEnd) {
      run.refusals = (run.refusals || 0) + 1;
      void until(() => !run.phase, 'the turn to end').then(() => sleep(LAST_MOMENT_MS)).then(() => refuse('no active turn to steer'));
    } else if (method === 'turn/steer') {
      const taken = params.expectedTurnId === run.turnId && takeMessage(program, run, { text: textOf(params.input), clientId: params.clientUserMessageId });
      if (taken) reply({ turnId: run.turnId });
      else refuse('no active turn to steer');
    } else if (method === 'turn/interrupt') {
      // What waits for the next request is dropped, and is in no record.
      reply({});
      note('turn/completed', { turn: { id: run.turnId, status: 'interrupted', error: null, items: [] } });
      run.stopped = true;
    } else if (id !== undefined && method) reply({});
  }
}

async function playClaude(program, run) {
  const { args } = run;
  const user = (content) => ({ type: 'user', message: { role: 'user', content }, session_id: run.id, parent_tool_use_id: null });
  const block = (value) => run.say({ type: 'assistant', message: { role: 'assistant', content: [value] }, session_id: run.id, parent_tool_use_id: null });
  const heard = ({ text }) => run.say({ ...user([{ type: 'text', text }]), isReplay: true });
  const result = (text, more = {}) => run.say({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: run.id, usage: { input_tokens: 10, output_tokens: 5 }, ...more });
  const init = () => run.say({ type: 'system', subtype: 'init', session_id: run.id, model: 'claude-opus-5-5' });
  let last = '';
  const voice = {
    began(text) { init(); heard({ text }); },
    heard,
    text(text) {
      last = text;
      run.say({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } }, session_id: run.id, parent_tool_use_id: null });
      block({ type: 'text', text });
    },
    toolStarts: ({ id, command }) => block({ type: 'tool_use', id, name: 'Bash', input: { command } }),
    toolEnds: ({ id, command }) => run.say(user([{ type: 'tool_result', tool_use_id: id, content: `ran ${command}` }])),
    nextTurn(text) { result(text); init(); return true; },
  };
  const resumed = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : null;
  run.open(resumed || randomUUID(), { resumed: Boolean(resumed) });
  for await (const line of messagesOf(program, run)) {
    const text = textOf(line.message.content);
    if (run.phase) {
      if (!takeMessage(program, run, { text })) run.exit(1);
    } else if (run.prompt === null) {
      void playTurn(program, run, text, voice).then((error) => {
        if (error === undefined) return undefined;
        if (error) {
          run.write([{ type: 'assistant', isApiErrorMessage: true, message: { role: 'assistant', content: [{ type: 'text', text: error }] } }]);
          return run.writes.then(() => result(error, { is_error: true }));
        }
        return result(last);
      });
    } else run.late.push(text);
  }
}

async function playGrok(program, run) {
  const { say } = run;
  const update = (value) => say({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: run.id, update: value } });
  const voice = {
    text: (text) => say({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: run.id,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }, _meta: { streamStartMs: program.requests.length } } }),
    toolStarts: ({ id, command }) => update({ sessionUpdate: 'tool_call', toolCallId: id, title: 'run_terminal_command', rawInput: { command } }),
    toolEnds: ({ id, command }) => update({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed', rawOutput: `ran ${command}` }),
  };
  const notice = (method, params) => say({ jsonrpc: '2.0', method: `_x.ai/${method}`, params: { sessionId: run.id, ...params } });
  const usage = { inputTokens: 10, outputTokens: 5 };
  // Plays one prompt and then each message that came in after its last answer. `answer` is for the first prompt.
  const prompts = [];
  const playPrompt = async ({ promptId, text, during, answer }) => {
    const error = await playTurn(program, run, text, voice, { during });
    if (error === undefined) return;
    prompts.push(...run.pending.splice(0).map((late) => ({ promptId: `interject-fallback-${randomUUID()}`, text: late.text, during: true })));
    notice('queue/changed', { entries: [] });
    notice('session_notification', { update: { sessionUpdate: 'turn_completed', prompt_id: promptId, usage,
      ...(error ? { stop_reason: 'error', error: { code: -32000, message: error } } : { stop_reason: 'end_turn' }) } });
    const next = prompts.shift();
    if (next) notice('queue/changed', { entries: [], runningPromptId: next.promptId, runningText: next.text, runningKind: 'prompt' });
    answer?.(error);
    if (next) await playPrompt(next);
  };
  for await (const msg of messagesOf(program, run)) {
    const { id, method, params } = msg;
    const reply = (result) => say({ jsonrpc: '2.0', id, result });
    if (method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
    else if (method === 'session/new' || method === 'session/load') {
      run.open(params.sessionId || randomUUID(), { resumed: method === 'session/load' });
      reply({ sessionId: run.id });
    } else if (method === 'session/prompt') {
      void playPrompt({
        promptId: randomUUID(),
        text: textOf(params.prompt),
        answer(error) {
          if (error && error !== REFUSAL) say({ jsonrpc: '2.0', id, error: { code: -32000, message: error } });
          else reply({ stopReason: error || 'end_turn', _meta: { usage } });
        },
      });
    } else if (method === '_x.ai/interject') {
      if (program.refusesMessages) say({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
      else {
        if (!takeMessage(program, run, { text: params.text })) run.late.push(params.text);
        reply({ result: { status: 'queued' } });
      }
    } else if (id !== undefined && method) reply({});
  }
}

// Options of a hub that has the played program and no other, so that no failover ever starts a real one.
export const onlyProgram = (program) => ({ spawnImpl: program.spawnImpl, detectCliOnPath: (name) => ({ installed: name === program.kind }) });

// One hub with one lead of that program, on an account folder of its own.
export async function cliFixture(t, kind, { options = {} } = {}) {
  const dir = tempDir(t, kind);
  const workspace = path.join(dir, 'work');
  const account = path.join(dir, 'account');
  fs.mkdirSync(workspace);
  fs.mkdirSync(account);
  const program = cliProgram(kind);
  const hub = await openHub(t, path.join(dir, 'state'), workspace, { ...onlyProgram(program), ...options });
  const added = await hub.api('/api/telogins', { action: 'update', id: `acc-${kind}-local`, enabled: true, profileDir: account });
  assert.ok(added.status < 300, JSON.stringify(added.json));
  const created = await hub.api('/api/leads', { name: 'Busy lead', provider: kind, mode: 'ACT', workspace });
  assert.ok(created.status < 300, JSON.stringify(created.json));
  return { dir, workspace, account, program, hub, lead: leadApi(hub, created.json.lead.id) };
}

export const holds = (request, text) => request.users.filter((entry) => entry.includes(text)).length;

// Starts a turn and brings it to its second model request, which is left open. The record holds the first answer by then.
export async function busyCliLead(t, kind, extra = {}) {
  const ctx = await cliFixture(t, kind, extra);
  extra.prepare?.(ctx.program);
  await ctx.lead.send('Paint the house.');
  (await ctx.program.request(0)).runs('echo one', 'I start with the first wall.').ends();
  const second = await ctx.program.request(1);
  await second.process.writes;
  return { ...ctx, second };
}
