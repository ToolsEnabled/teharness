import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { createCliDriver } from '../server/lib/engine-drivers.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { healthyResources } from './fixture-resources.mjs';

// Steering a running turn ("Enter Steer") for every vendor CLI, as measured on the real CLIs on 2026-12-03:
// - Claude Code 2.1.335 (stream-json): a user line written during a turn is taken at the next tool boundary;
//   with --replay-user-messages its echo marks that moment. With no tool boundary left, Claude answers it as
//   a follow-up turn in the same process right after the turn's result.
// - Grok 1.0.100 (ACP): _x.ai/interject {sessionId, text} answers {status:"queued"} and joins the running
//   prompt at its next safe point; the prompt's result arrives only after the interjection is answered.
// - Antigravity 1.5.22 (stream-json): no way into a running turn; a later line becomes the next turn.
// Before the fix only Codex steered; every other vendor silently queued while the TUI said "Steer".

const workspace = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function fakeProcess() {
  const proc = new EventEmitter();
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.exitCode = null;
  proc.killed = false;
  proc.lines = [];
  let rest = '';
  proc.stdin.on('data', (chunk) => {
    rest += String(chunk);
    let i;
    while ((i = rest.indexOf('\n')) >= 0) {
      const line = rest.slice(0, i);
      rest = rest.slice(i + 1);
      if (line.trim()) {
        const msg = JSON.parse(line);
        proc.lines.push(msg);
        proc.emit('line', msg);
      }
    }
  });
  proc.say = (obj) => proc.stdout.write(`${JSON.stringify(obj)}\n`);
  proc.kill = () => {
    if (proc.exitCode === null) {
      proc.exitCode = 0;
      proc.killed = true;
      proc.emit('close', 0);
    }
    return true;
  };
  return proc;
}

async function poll(check, seconds = 6) {
  const expires = performance.now() + seconds * 1000;
  while (performance.now() < expires) {
    const value = await check();
    if (value) return value;
    await sleep(10);
  }
  assert.fail('Timed out waiting for the fixture');
}

function driverWith(provider, { onSpawnFake, ...extra } = {}) {
  let proc = null;
  const driver = createCliDriver(provider, {
    cwd: workspace, mode: 'ACT', env: { PATH: process.env.PATH },
    spawnImpl: (command, args) => {
      proc = fakeProcess(); proc.command = command; proc.args = args;
      onSpawnFake?.(proc);
      return proc;
    },
    ...extra,
  });
  const events = [];
  driver.onEvent((ev) => events.push(ev));
  return { driver, events, proc: () => proc };
}

const userLine = (text) => ({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } });
const echo = (text) => ({ ...userLine(text), session_id: 's1', parent_tool_use_id: null, uuid: 'u' });

test('Claude: a steer joins the running turn at the next tool boundary, with one reply', async () => {
  const { driver, events, proc } = driverWith('claude');
  assert.ok(driver.launchSpec.args.includes('--replay-user-messages'), 'Claude must echo stdin messages it takes');
  await driver.startThread();
  await driver.sendTurn('Run two commands then say DONE');
  const p = proc();
  p.say({ type: 'system', subtype: 'init', session_id: 's1', model: 'claude-haiku' });
  p.say(echo('Run two commands then say DONE'));
  p.say({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'sleep 8' } }] } });

  const turnId = driver.steerableTurnId;
  assert.ok(turnId, 'a running Claude turn is steerable');
  assert.equal(await driver.steerTurn('Skip the second command; say STEERED', turnId, 'm1'), 'steered');
  assert.deepEqual(p.lines.at(-1), userLine('Skip the second command; say STEERED'));

  p.say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'one' }] } });
  p.say(echo('Skip the second command; say STEERED'));
  p.say({ type: 'assistant', message: { content: [{ type: 'text', text: 'STEERED' }] } });
  p.say({ type: 'result', subtype: 'success', result: 'STEERED', usage: { input_tokens: 5, output_tokens: 1 } });
  const done = await poll(() => events.find((ev) => ev.type === 'turn_completed'));
  assert.equal(done.status, 'completed');
  assert.equal(done.text, 'STEERED');
  assert.equal(events.filter((ev) => ev.type === 'turn_completed').length, 1);
  assert.equal(driver.steerableTurnId, null, 'a finished turn is no longer steerable');
  assert.equal(await driver.steerTurn('late', turnId, 'm2'), 'rejected');
});

test('Claude: a steer taken after the last tool call keeps the reply open and joins the follow-up answer', async () => {
  const { driver, events, proc } = driverWith('claude');
  await driver.startThread();
  await driver.sendTurn('Write a story');
  const p = proc();
  p.say({ type: 'system', subtype: 'init', session_id: 's1' });
  p.say({ type: 'assistant', message: { content: [{ type: 'text', text: 'Once upon a time.' }] } });
  assert.equal(await driver.steerTurn('Add a last line: STEERED', driver.steerableTurnId, 'm1'), 'steered');
  p.say({ type: 'result', subtype: 'success', result: 'Once upon a time.' });
  await sleep(30);
  assert.equal(events.some((ev) => ev.type === 'turn_completed'), false, 'the reply waits for the steer');
  p.say({ type: 'system', subtype: 'init', session_id: 's1' });
  p.say(echo('Add a last line: STEERED'));
  p.say({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'STEE' } } });
  p.say({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'RED' } } });
  p.say({ type: 'result', subtype: 'success', result: 'STEERED' });
  const done = await poll(() => events.find((ev) => ev.type === 'turn_completed'));
  assert.equal(done.text, 'Once upon a time.\n\nSTEERED');
  const shown = events.filter((ev) => ev.type === 'assistant_text').map((ev) => ev.text);
  assert.equal(shown.at(-1), 'Once upon a time.\n\nSTEERED', 'the visible reply keeps the first answer');
  assert.equal(events.filter((ev) => ev.type === 'turn_accepted').length, 1, 'the follow-up is not a new turn');
  assert.equal(events.filter((ev) => ev.type === 'turn_completed').length, 1);
});

test('Claude: a held reply still ends if Claude never starts the follow-up', async () => {
  const { driver, events, proc } = driverWith('claude', { followUpStartMs: 60 });
  await driver.startThread();
  await driver.sendTurn('Short answer');
  const p = proc();
  p.say({ type: 'system', subtype: 'init', session_id: 's1' });
  assert.equal(await driver.steerTurn('Also this', driver.steerableTurnId, 'm1'), 'steered');
  p.say({ type: 'result', subtype: 'success', result: 'Answer' });
  const done = await poll(() => events.find((ev) => ev.type === 'turn_completed'));
  assert.equal(done.status, 'completed');
  assert.equal(done.text, 'Answer');
});

test('Claude: a failed turn is reported at once even with a steer waiting', async () => {
  const { driver, events, proc } = driverWith('claude');
  await driver.startThread();
  await driver.sendTurn('Work');
  const p = proc();
  p.say({ type: 'system', subtype: 'init', session_id: 's1' });
  await driver.steerTurn('Correction', driver.steerableTurnId, 'm1');
  p.say({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'boom' });
  const done = await poll(() => events.find((ev) => ev.type === 'turn_completed'));
  assert.equal(done.status, 'failed');
});

// CLAUDE_INTERNAL_RESULT: the exact order Claude Code 2.1.336 printed when a session killed during a background Bash
// command was resumed with a prompt (lane teharness-resume-result-fix-20261204, repro-r1.jsonl). Its own empty
// result for the queued task notification arrives before it takes the hub's prompt.
const strayResult = { type: 'result', subtype: 'success', is_error: false, stop_reason: null, num_turns: 0, result: '', session_id: 's1' };
const taskNotification = { type: 'system', subtype: 'task_notification', session_id: 's1' };

test('Claude: an empty result Claude closes before it takes the resumed prompt does not end the turn', async () => {
  const { driver, events, proc } = driverWith('claude');
  await driver.startThread();
  await driver.sendTurn('RESUME-PROMPT: reply with RESUMED-OK');
  const p = proc();
  p.say(taskNotification);
  p.say({ type: 'system', subtype: 'init', session_id: 's1' });
  p.say(strayResult);
  p.say({ type: 'system', subtype: 'init', session_id: 's1' });
  await sleep(40);
  assert.equal(events.some((ev) => ev.type === 'turn_completed'), false, 'the stray result must not end the turn');
  p.say(echo('RESUME-PROMPT: reply with RESUMED-OK'));
  p.say({ type: 'assistant', message: { content: [{ type: 'text', text: 'RESUMED-OK' }] } });
  p.say({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', num_turns: 1, result: 'RESUMED-OK' });
  const done = await poll(() => events.find((ev) => ev.type === 'turn_completed'));
  assert.equal(done.status, 'completed');
  assert.equal(done.text, 'RESUMED-OK');
  await sleep(40);
  assert.equal(events.filter((ev) => ev.type === 'turn_completed').length, 1);
  assert.equal(p.killed, false, 'the CLI stays open until the prompt is answered');
});

test('Claude: an empty no-model result with nothing after it still ends the turn after the grace period', async () => {
  const { driver, events, proc } = driverWith('claude', { internalResultGraceMs: 60 });
  await driver.startThread();
  await driver.sendTurn('Say nothing');
  const p = proc();
  p.say({ type: 'system', subtype: 'init', session_id: 's1' });
  p.say(strayResult);
  await sleep(20);
  assert.equal(events.some((ev) => ev.type === 'turn_completed'), false);
  const done = await poll(() => events.find((ev) => ev.type === 'turn_completed'));
  assert.equal(done.status, 'completed');
  assert.equal(events.filter((ev) => ev.type === 'turn_completed').length, 1);
});

test('Claude: a CLI exit while a result is held ends the turn once, as an exit', async () => {
  const { driver, events, proc } = driverWith('claude', { internalResultGraceMs: 60 });
  await driver.startThread();
  await driver.sendTurn('Resume work');
  const p = proc();
  p.say(taskNotification);
  p.say(strayResult);
  await sleep(10);
  p.emit('close', 1);
  const done = await poll(() => events.find((ev) => ev.type === 'turn_completed'));
  assert.equal(done.status, 'failed');
  assert.equal(done.stopReason, 'cli_exited');
  await sleep(120);
  assert.equal(events.filter((ev) => ev.type === 'turn_completed').length, 1, 'the held result never fires after the exit');
});

test('Claude: native commands and taken prompts still end on their own result at once', async () => {
  // /cost (2.1.336): no echo, num_turns 0, the report as the result.
  {
    const { driver, events, proc } = driverWith('claude');
    await driver.startThread();
    await driver.sendTurn('/cost');
    const p = proc();
    p.say({ type: 'system', subtype: 'init', session_id: 's1' });
    p.say({ type: 'assistant', message: { content: [{ type: 'text', text: 'Current week: 97% used' }] } });
    p.say({ type: 'result', subtype: 'success', is_error: false, num_turns: 0, result: 'Current week: 97% used' });
    const done = await poll(() => events.find((ev) => ev.type === 'turn_completed'), 1);
    assert.equal(done.text, 'Current week: 97% used');
  }
  // /compact (2.1.336): user messages, then an empty num_turns 0 result.
  {
    const { driver, events, proc } = driverWith('claude');
    await driver.startThread();
    await driver.sendTurn('/compact');
    const p = proc();
    p.say({ type: 'system', subtype: 'init', session_id: 's1' });
    p.say({ type: 'system', subtype: 'compact_boundary', session_id: 's1' });
    p.say({ ...userLine('This session is being continued from a previous conversation.'), isReplay: false });
    p.say({ ...echo('<local-command-stdout>Compacted </local-command-stdout>'), isReplay: true });
    p.say({ type: 'result', subtype: 'success', is_error: false, num_turns: 0, result: '' });
    const done = await poll(() => events.find((ev) => ev.type === 'turn_completed'), 1);
    assert.equal(done.status, 'completed');
  }
  // A prompt Claude already took (its echo arrived) ends on an empty result at once.
  {
    const { driver, events, proc } = driverWith('claude');
    await driver.startThread();
    await driver.sendTurn('Do the step');
    const p = proc();
    p.say({ type: 'system', subtype: 'init', session_id: 's1' });
    p.say(echo('Do the step'));
    p.say({ type: 'result', subtype: 'success', is_error: false, num_turns: 0, result: '' });
    const done = await poll(() => events.find((ev) => ev.type === 'turn_completed'), 1);
    assert.equal(done.status, 'completed');
  }
});

// The answer shape is the one grok 1.0.100 really sends.
function fakeGrokAcp(proc, { interject = (msg) => ({ id: msg.id, result: { result: { status: 'queued' } } }) } = {}) {
  proc.on('line', (msg) => {
    if (msg.method === 'initialize') proc.say({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
    else if (msg.method === 'session/new') proc.say({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'g-sess' } });
    else if (msg.method === 'session/prompt') proc.prompt = msg;
    else if (msg.method === '_x.ai/interject') {
      proc.interject = msg;
      const answer = interject(msg);
      if (answer) proc.say({ jsonrpc: '2.0', ...answer });
    }
  });
}

async function grokTurn(extra) {
  const ctx = driverWith('grok', { onSpawnFake: (proc) => fakeGrokAcp(proc, extra) });
  await ctx.driver.startThread();
  await ctx.driver.sendTurn('Run two commands then say DONE');
  await poll(() => ctx.proc().prompt);
  return ctx;
}

test('Grok: a steer is sent with _x.ai/interject into the running prompt', async () => {
  const { driver, events, proc } = await grokTurn();
  const p = proc();
  const turnId = driver.steerableTurnId;
  assert.ok(turnId);
  assert.equal(await driver.steerTurn('Skip the second command', turnId, 'm1'), 'steered');
  assert.deepEqual(p.interject.params, { sessionId: 'g-sess', text: 'Skip the second command' });
  assert.equal(p.lines.filter((m) => m.method === 'session/prompt').length, 1, 'no second prompt is queued');
  p.say({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'g-sess', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STEERED' } } } });
  p.say({ jsonrpc: '2.0', id: p.prompt.id, result: { stopReason: 'end_turn' } });
  const done = await poll(() => events.find((ev) => ev.type === 'turn_completed'));
  assert.equal(done.status, 'completed');
  assert.equal(events.filter((ev) => ev.type === 'turn_completed').length, 1, 'the interject answer is not a turn result');
  assert.equal(driver.steerableTurnId, null);
});

test('Grok: an agent without interject refuses, so the hub queues the message instead', async () => {
  const old = await grokTurn({ interject: (msg) => ({ id: msg.id, error: { code: -32601, message: 'Method not found' } }) });
  assert.equal(await old.driver.steerTurn('x', old.driver.steerableTurnId, 'm1'), 'rejected');
  assert.equal(old.events.some((ev) => ev.type === 'turn_completed'), false, 'the refusal does not end the turn');
});

test('Antigravity: a running stream-json turn is not offered for steering', async () => {
  const { driver } = driverWith('antigravity');
  await driver.startThread();
  await driver.sendTurn('Work');
  assert.equal(driver.steerableTurnId, null);
  assert.equal(await driver.steerTurn('x', 'anything', 'm1'), 'rejected');
});

// Through the hub: the same /message route the TUI uses for Enter while a lead works.
async function hubWith(t, spawn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-steer-'));
  const hub = createHarnessServer({ port: 0, stateDir: dir, execMode: 'live-cli', readResources: healthyResources,
    localLlmUrl: 'http://127.0.0.1:1', detectCliOnPath: () => ({ installed: true }), spawnImpl: spawn });
  t.after(async () => { await hub.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const { url } = await hub.listen();
  return url;
}

async function call(base, route, body, expected = 200) {
  const response = await fetch(base + route, body === undefined ? undefined : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await response.json();
  assert.ok((Array.isArray(expected) ? expected : [expected]).includes(response.status),
    `${route}: got ${response.status} ${JSON.stringify(data).slice(0, 250)}`);
  return data;
}
const getLead = async (url, id) => (await call(url, '/api/state')).leads.find((lead) => lead.id === id);

test('hub: Enter on a working Claude lead steers the running turn and keeps one reply', async (t) => {
  let proc;
  const url = await hubWith(t, () => { proc = fakeProcess(); return proc; });
  const id = (await call(url, '/api/leads', { name: 'Claude steer', provider: 'claude', mode: 'ACT', workspace }, 201)).lead.id;
  const first = await call(url, `/api/leads/${id}/message`, { text: 'Run two commands', mode: 'ACT' });
  await poll(() => proc?.lines.length);
  proc.say({ type: 'system', subtype: 'init', session_id: 'claude-s1' });
  proc.say({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } });
  const working = await poll(async () => { const lead = await getLead(url, id); return lead.steerable && lead; });
  assert.equal(working.status, 'working');

  const receipt = await call(url, `/api/leads/${id}/message`, {
    busyAction: 'steer', text: 'Skip the second one', requestId: 'steer-claude', expectedReplyId: first.assistantMsg?.id,
  });
  assert.equal(receipt.delivery, 'steered');
  assert.deepEqual(proc.lines.at(-1), userLine('Skip the second one'));
  proc.say(echo('Skip the second one'));
  proc.say({ type: 'assistant', message: { content: [{ type: 'text', text: 'STEERED' }] } });
  proc.say({ type: 'result', subtype: 'success', result: 'STEERED' });
  const lead = await poll(async () => { const l = await getLead(url, id); return l.status === 'ready' && l; });
  assert.equal(lead.queue.count, 0, 'nothing was queued');
  const users = lead.messages.filter((m) => m.role === 'user').map((m) => [m.text, m.steering || null]);
  assert.deepEqual(users, [['Run two commands', null], ['Skip the second one', 'steered']]);
  assert.equal(lead.messages.at(-1).text, 'STEERED');
  assert.equal(lead.steerable, undefined, 'an idle lead has no steering flag');
});

test('hub: a working Antigravity lead force-pushes Enter immediately (interrupt + resume) while explicit Queue waits', async (t) => {
  const procs = [];
  const spawnArgs = [];
  const url = await hubWith(t, (_cmd, args) => {
    const p = fakeProcess();
    procs.push(p);
    spawnArgs.push(args);
    return p;
  });
  const id = (await call(url, '/api/leads', { name: 'Agy steer', provider: 'antigravity', mode: 'ACT', workspace }, 201)).lead.id;
  await call(url, `/api/leads/${id}/message`, { text: 'Long work', mode: 'ACT' });
  await poll(() => procs[0]?.lines.length);
  procs[0].say({ event: 'init', conversation_id: 'agy-c1', init: { model: 'gemini' } });
  const working = await poll(async () => {
    const lead = await getLead(url, id);
    return lead.status === 'working' && lead.cliSessionId === 'agy-c1' && lead;
  });
  assert.equal(working.steerable, true);
  assert.equal(working.steerMode, 'interrupt');

  // Explicit Alt+Q (busyAction: 'queue') must still queue without interrupting.
  const queued = await call(url, `/api/leads/${id}/message`, { busyAction: 'queue', text: 'Explicitly queued', requestId: 'agy-queue' }, 202);
  assert.equal(queued.queued, true);
  assert.equal(procs.length, 1, 'explicit queue must not interrupt the running agy turn');

  // Enter (busyAction: 'steer') force-pushes immediately: interrupts turn 1, resumes --conversation agy-c1, runs ahead of queued item.
  const receipt = await call(url, `/api/leads/${id}/message`, { busyAction: 'steer', text: 'Urgent steer', requestId: 'agy-steer' }, 200);
  assert.equal(receipt.delivery, 'steered');
  assert.equal(receipt.forced, true);
  assert.equal(receipt.queued, undefined);
  assert.equal(procs[0].killed, true, 'running agy process was interrupted immediately');
  await poll(() => procs[1]?.lines.length);
  assert.ok(spawnArgs[1].includes('--conversation') && spawnArgs[1].includes('agy-c1'), 'force-steer resumes the same Antigravity conversation');
  assert.match(JSON.stringify(procs[1].lines[0]), /Urgent steer/);
  procs[1].say({ event: 'init', conversation_id: 'agy-c1', init: { model: 'gemini' } });
  procs[1].say({ event: 'result', result: { status: 'SUCCESS', response: 'STEERED_NOW' } });

  // After the steer finishes, the explicitly queued message runs next.
  await poll(() => procs[2]?.lines.length);
  assert.match(JSON.stringify(procs[2].lines[0]), /Explicitly queued/);
  procs[2].say({ event: 'init', conversation_id: 'agy-c1', init: { model: 'gemini' } });
  procs[2].say({ event: 'result', result: { status: 'SUCCESS', response: 'QUEUED_AFTER' } });
  const finalLead = await poll(async () => { const l = await getLead(url, id); return l.status === 'ready' && l; });
  assert.equal(finalLead.queue.count, 0);
  assert.equal(finalLead.messages.at(-1).text, 'QUEUED_AFTER');
});
