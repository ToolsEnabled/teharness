#!/usr/bin/env node
/**
 * Regressions for local-model (Qwen) turn failures seen on 2026-12-18:
 *   1. A failed turn's hub error banner was replayed to the model as its own reply; the model copied it
 *      back, the copy counted as a successful turn, and the scheduler demanded new turns immediately.
 *   2. A tool call cut off mid-stream (output limit or repetition loop) came back as plain
 *      `<tool_call><function=...>` text and was shown as the final answer; the tool never ran.
 *   3. A model call whose connection failed before any response ("fetch failed") ended the turn.
 *   4. /scheduler and /loop honor operator busyAction ('steer' interrupts immediately, 'queue' queues behind it).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runTesoloTurn, findUnclosedToolCallMarkup } from '../server/lib/tesolo-agent.mjs';
import { buildLeadApiHistory } from '../server/teharness-server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function sseResponse(deltas, finishReason = 'stop') {
  const lines = deltas.map((d) => 'data: ' + JSON.stringify({ choices: [{ delta: d, finish_reason: null }] }) + '\n\n');
  lines.push('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: finishReason }] }) + '\n\n');
  lines.push('data: [DONE]\n\n');
  return new Response(lines.join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'teh-qwen-loop-'));
}

test('history omits failed turns and hub failure banners, keeps real replies', () => {
  const lead = {
    messages: [
      { id: 'u1', role: 'user', text: 'check the forex arm' },
      { id: 'a1', role: 'assistant', text: '**Local Model (Qwen Personal 1) failed:** fetch failed', turnFailed: true },
      { id: 'u2', role: 'user', text: 'try again' },
      // A model reply that copied the banner (recorded as success before this fix).
      { id: 'a2', role: 'assistant', text: '**Local Model (Qwen Personal 1) failed:** fetch failed', turnFailed: false },
      { id: 'a3', role: 'assistant', text: 'All arms are healthy.' },
      { id: 'a4', role: 'assistant', text: 'Earlier the hub showed "**Custom API (x) failed:** HTTP 500" but it recovered.' },
    ],
  };
  const out = buildLeadApiHistory(lead, new Set());
  assert.deepEqual(out.map((m) => m.content), [
    'check the forex arm',
    'try again',
    'All arms are healthy.',
    'Earlier the hub showed "**Custom API (x) failed:** HTTP 500" but it recovered.',
  ]);
});

test('findUnclosedToolCallMarkup finds cut-off calls and ignores closed or quoted ones', () => {
  // Shapes taken from real leaked replies.
  assert.equal(findUnclosedToolCallMarkup('<tool_call>\n<function=run_command>\n<parameter=command>\ncd /x && python3 -c "\nimport json'), 0);
  const prose = 'Files are on the desktop.\n\n---\n\n';
  assert.equal(findUnclosedToolCallMarkup(prose + '<tool_call>\n<function=run_command>\n<parameter=command>\nssh host \'set -e'), prose.length);
  assert.equal(findUnclosedToolCallMarkup('ok <function=read_file>\n<parameter=path>\n/a'), 3);
  assert.equal(findUnclosedToolCallMarkup('<tool_call>\n<function=x>\n<parameter=a>1</parameter>\n</function>\n</tool_call>'), -1);
  assert.equal(findUnclosedToolCallMarkup('Qwen delivered literal `<tool_call><function=run_command>` text as the answer.'), -1);
  assert.equal(findUnclosedToolCallMarkup('plain answer'), -1);
  assert.equal(findUnclosedToolCallMarkup(''), -1);
});

test('a cut-off tool call is not shown as the answer; the model is asked to resend it', async () => {
  const bodies = [];
  let call = 0;
  const fetchImpl = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    call += 1;
    if (call === 1) {
      return sseResponse([{ content: 'Checking.\n\n<tool_call>\n<function=run_command>\n<parameter=command>\ngrep -E "v8_|_v8|v8_|_v8|' }], 'length');
    }
    return sseResponse([{ content: 'Done: nothing to fix.' }]);
  };
  const r = await runTesoloTurn({
    protocol: 'openai', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'm', prompt: 'go',
    cwd: tmpDir(), toolsEnabled: true, timeoutMs: 20_000, fetchImpl,
  });
  assert.equal(r.ok, true, r.error);
  assert.equal(call, 2);
  assert.ok(!r.text.includes('<tool_call>'), r.text);
  assert.ok(r.text.includes('Done: nothing to fix.'), r.text);
  const second = bodies[1].messages;
  const last = second[second.length - 1];
  assert.equal(last.role, 'user');
  assert.match(last.content, /tool call \(run_command\) was cut off before it finished/);
  assert.ok(!second.some((m) => typeof m.content === 'string' && m.content.includes('<tool_call>')));
});

test('a model that keeps sending cut-off tool calls ends the turn as failed, not as an answer', async () => {
  let call = 0;
  const fetchImpl = async () => {
    call += 1;
    return sseResponse([{ content: '<tool_call>\n<function=run_command>\n<parameter=command>\nls' }], 'length');
  };
  const r = await runTesoloTurn({
    protocol: 'openai', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'm', prompt: 'go',
    cwd: tmpDir(), toolsEnabled: true, timeoutMs: 20_000, fetchImpl,
  });
  assert.equal(r.ok, false);
  assert.match(r.error, /incomplete tool calls/);
  assert.ok(!String(r.text || '').includes('<tool_call>'));
  assert.ok(call > 1 && call < 20, `calls ${call}`);
});

test('a connection failure before any response is retried and the turn completes', async () => {
  let call = 0;
  const fetchImpl = async () => {
    call += 1;
    if (call === 1) throw new TypeError('fetch failed');
    return sseResponse([{ content: 'recovered answer' }]);
  };
  const started = Date.now();
  const r = await runTesoloTurn({
    protocol: 'openai', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'm', prompt: 'go',
    cwd: tmpDir(), toolsEnabled: true, timeoutMs: 30_000, fetchImpl,
  });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.text, 'recovered answer');
  assert.equal(call, 2);
  assert.ok(Date.now() - started >= 2_500, 'retry waits before resending');
});

test('connection failures beyond the retry budget still fail the turn', async () => {
  let call = 0;
  const fetchImpl = async () => { call += 1; throw new TypeError('fetch failed'); };
  const r = await runTesoloTurn({
    protocol: 'openai', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'm', prompt: 'go',
    cwd: tmpDir(), toolsEnabled: true, timeoutMs: 60_000, fetchImpl,
  });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'fetch failed');
  assert.equal(call, 3);
});

test('/scheduler and /loop honor operator busyAction (steer interrupts, explicit queue queues)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server/teharness-server.mjs'), 'utf8');
  for (const fn of ['handleLeadSchedulerCommand', 'handleLeadLoopCommand']) {
    const start = src.indexOf(`async function ${fn}(`);
    assert.ok(start > 0, fn);
    const head = src.slice(start, src.indexOf('let parsed;', start));
    assert.match(head, /const resolvedBusyAction = busyAction === 'queue' \? 'queue' : 'steer';/, fn);
  }
});
