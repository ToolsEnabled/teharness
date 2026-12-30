#!/usr/bin/env node
/**
 * Regression for local-model (Qwen) turns seen on 2026-12-18: instead of calling the tool it announced,
 * the model wrote the reply divider and the same sentence again, over and over, inside one model call.
 * No tool ran and the turn only ended when the owner interrupted it (20, 59 and 656 copies recorded).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runTesoloTurn, findRepeatedReplySection } from '../server/lib/tesolo-agent.mjs';
import { DEFAULT_SEGMENT_DELIMITER as D } from '../server/lib/response-segments.mjs';

// Text of the real reply (lead history, 2026-12-18T17:11Z).
const OPENING = "You're right — I need to check why HPCC isn't running and why the Colab window stopped. Let me investigate immediately.";
const LINE = "Let me check the HPCC status and why it's not being used.";

function sseLine(delta, finishReason = null) {
  return 'data: ' + JSON.stringify({ choices: [{ delta, finish_reason: finishReason }] }) + '\n\n';
}

function sseResponse(deltas, finishReason = 'stop') {
  const body = deltas.map((d) => sseLine(d)).join('') + sseLine({}, finishReason) + 'data: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

// A model call that never stops by itself: it repeats the line until the request is aborted.
function endlessRepeatResponse(signal, counter) {
  const enc = new TextEncoder();
  let timer = null;
  const stream = new ReadableStream({
    start(ctrl) {
      ctrl.enqueue(enc.encode(sseLine({ content: OPENING })));
      timer = setInterval(() => {
        counter.copies += 1;
        try {
          ctrl.enqueue(enc.encode(sseLine({ content: '\n\n' }) + sseLine({ content: '---' }) + sseLine({ content: '\n\n' })
            + sseLine({ content: 'Let me check the HPCC status' }) + sseLine({ content: " and why it's not being used." })));
        } catch {}
      }, 5);
      signal?.addEventListener('abort', () => {
        clearInterval(timer);
        try { ctrl.error(Object.assign(new Error('aborted'), { name: 'AbortError' })); } catch {}
      }, { once: true });
    },
    cancel() { clearInterval(timer); },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'teh-qwen-repeat-'));
}

function turn(fetchImpl, extra = {}) {
  return runTesoloTurn({
    protocol: 'openai', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'm', prompt: 'go',
    cwd: tmpDir(), toolsEnabled: true, timeoutMs: 20_000, fetchImpl, ...extra,
  });
}

function count(text, needle) {
  return String(text).split(needle).length - 1;
}

test('findRepeatedReplySection finds a repeated section and leaves ordinary replies alone', () => {
  const head = OPENING + D + LINE;
  assert.deepEqual(findRepeatedReplySection(head + D + LINE + D), { at: head.length, held: (head + D + LINE + D).length });
  assert.equal(findRepeatedReplySection(head + D + LINE + D + 'Let me').at, head.length);
  assert.equal(findRepeatedReplySection(LINE + D + '  ' + LINE + '\n' + D).at, LINE.length);
  // Not a repeat yet: the second copy is still being written, so only that copy is held back.
  assert.deepEqual(findRepeatedReplySection(head + D + 'Let me check'), { at: -1, held: (head + D).length });
  assert.deepEqual(findRepeatedReplySection(head + D + LINE), { at: -1, held: (head + D).length });
  // A new section that only starts like the previous one is released once it differs.
  const differs = head + D + 'Let me check the Colab side too.';
  assert.deepEqual(findRepeatedReplySection(differs), { at: -1, held: differs.length });
  // A report with rules between different sections, a plain answer and empty input are untouched.
  const report = '## Status' + D + 'Colab: closed.' + D + 'HPCC: idle.' + D + 'Next: open a window.';
  assert.deepEqual(findRepeatedReplySection(report), { at: -1, held: report.length });
  assert.deepEqual(findRepeatedReplySection('plain answer'), { at: -1, held: 12 });
  assert.deepEqual(findRepeatedReplySection(''), { at: -1, held: 0 });
  assert.deepEqual(findRepeatedReplySection(null), { at: -1, held: 0 });
  // Empty sections (two rules in a row) are not a repeat.
  assert.equal(findRepeatedReplySection('a' + D + D + D + 'b').at, -1);
});

test('an endless repeated announcement is cut after one copy and the model is asked to act', async () => {
  const bodies = [];
  const shown = [];
  const counter = { copies: 0 };
  let call = 0;
  const fetchImpl = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    call += 1;
    if (call === 1) return endlessRepeatResponse(init.signal, counter);
    if (call === 2) {
      return sseResponse([{ tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'list_dir', arguments: '{"path":"."}' } }] }], 'tool_calls');
    }
    return sseResponse([{ content: 'HPCC queue is empty.' }]);
  };
  const tools = [];
  const started = Date.now();
  const r = await turn(fetchImpl, { onDelta: (c) => shown.push(c), onToolCall: (t) => tools.push(t.toolName) });
  assert.equal(r.ok, true, r.error);
  assert.ok(Date.now() - started < 5_000, 'the repeating model call is stopped, not waited out');
  assert.equal(call, 3);
  assert.ok(counter.copies >= 2 && counter.copies < 20, `copies streamed before the cut: ${counter.copies}`);
  assert.deepEqual(tools, ['list_dir']);
  // The owner sees the announcement once, both while it streams and in the final reply.
  assert.equal(count(shown.join(''), LINE), 1, shown.join(''));
  assert.equal(count(r.text, LINE), 1, r.text);
  assert.equal(count(r.text, OPENING), 1, r.text);
  assert.ok(r.text.endsWith('HPCC queue is empty.'), r.text);
  // The model gets its own single copy back, then the instruction to act.
  const second = bodies[1].messages;
  assert.deepEqual(second.slice(-2).map((m) => m.role), ['assistant', 'user']);
  assert.equal(second[second.length - 2].content, OPENING + D + LINE);
  assert.match(second[second.length - 1].content, /same text again instead of calling a tool/);
});

test('the repeat is also cut when the server ignores the abort and sends everything', async () => {
  let call = 0;
  const fetchImpl = async () => {
    call += 1;
    if (call === 1) {
      const deltas = [{ content: OPENING }];
      for (let i = 0; i < 40; i += 1) deltas.push({ content: D }, { content: LINE });
      return sseResponse(deltas);
    }
    return sseResponse([{ content: 'Nothing is queued on HPCC.' }]);
  };
  const shown = [];
  const r = await turn(fetchImpl, { onDelta: (c) => shown.push(c) });
  assert.equal(r.ok, true, r.error);
  assert.equal(call, 2);
  assert.equal(count(r.text, LINE), 1, r.text);
  assert.equal(count(shown.join(''), LINE), 1);
  assert.ok(r.text.endsWith('Nothing is queued on HPCC.'), r.text);
});

test('a model that only ever repeats ends the turn as failed, with one copy kept', async () => {
  let call = 0;
  const fetchImpl = async () => {
    call += 1;
    return sseResponse([{ content: LINE }, { content: D }, { content: LINE }, { content: D }, { content: LINE }]);
  };
  const r = await turn(fetchImpl);
  assert.equal(r.ok, false);
  assert.match(r.error, /kept repeating the same text without calling a tool/);
  assert.ok(call > 1 && call < 20, `calls ${call}`);
});

test('an ordinary reply with rules between sections is delivered whole and unchanged', async () => {
  const answer = '## Status' + D + 'Colab: closed.' + D + 'Colab: closed since 10:11 UTC.' + D + 'HPCC: idle.';
  let call = 0;
  const fetchImpl = async () => {
    call += 1;
    // One character per chunk, so every possible split of the divider and the look-alike section is exercised.
    return sseResponse([...answer].map((ch) => ({ content: ch })));
  };
  const shown = [];
  const r = await turn(fetchImpl, { onDelta: (c) => shown.push(c) });
  assert.equal(r.ok, true, r.error);
  assert.equal(call, 1);
  assert.equal(r.text, answer);
  assert.equal(shown.join(''), answer);
});

test('a reply that ends on a section equal to the one before is still delivered whole', async () => {
  const answer = 'Checked twice.' + D + 'No jobs.' + D + 'No jobs.';
  const fetchImpl = async () => sseResponse([{ content: 'Checked twice.' + D + 'No jobs.' + D }, { content: 'No jobs.' }]);
  const shown = [];
  const r = await turn(fetchImpl, { onDelta: (c) => shown.push(c) });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.text, answer);
  assert.equal(shown.join(''), answer);
});
