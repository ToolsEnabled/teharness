#!/usr/bin/env node
/**
 * A local model call on a busy shared GPU can run longer than the per-call limit while it is still producing
 * output. Measured on 2026-12-21: 12 to 17 tokens a second per stream with seven streams, so a reply of 8,192
 * tokens needs up to 11 minutes after the prompt is read. In three days 70 such calls were stopped at
 * 15 minutes and their output thrown away, then started again from the same point.
 *   1. With stepActivityExtends the per-call limit counts silence: output restarts it.
 *   2. A call that goes silent is still stopped at the limit.
 *   3. A call that never stops sending is stopped at stepMaxMs.
 *   4. Without the option the limit covers the whole call, as before.
 *   5. The turn deadline still ends a call that keeps sending.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runTesoloTurn, LOCAL_STEP_TIMEOUT_MS, LOCAL_STEP_MAX_MS } from '../server/lib/tesolo-agent.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function sse(delta, finish = null) {
  return 'data: ' + JSON.stringify({ choices: [{ delta, finish_reason: finish }] }) + '\n\n';
}

// A streamed reply that sends one piece every gapMs, the way a slow shared GPU does, and obeys the abort signal.
// silentAfter: after that many pieces nothing more is ever sent and the stream stays open.
function slowReply(pieces, { gapMs, signal, silentAfter = -1 }) {
  const enc = new TextEncoder();
  let timer = null;
  const body = new ReadableStream({
    start(controller) {
      let i = 0;
      const abort = () => {
        clearTimeout(timer);
        try { controller.error(new DOMException('This operation was aborted', 'AbortError')); } catch {}
      };
      if (signal?.aborted) { abort(); return; }
      signal?.addEventListener('abort', abort, { once: true });
      const next = () => {
        if (i === silentAfter) return;
        if (i >= pieces.length) {
          controller.enqueue(enc.encode(sse({}, 'stop') + 'data: [DONE]\n\n'));
          controller.close();
          return;
        }
        controller.enqueue(enc.encode(sse(pieces[i])));
        i += 1;
        timer = setTimeout(next, gapMs);
      };
      next();
    },
    cancel() { clearTimeout(timer); },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

// The turn's own timers do not hold the process open, and a stream that went silent holds nothing either. A real
// connection does, so each test keeps the event loop alive the way an open socket would.
async function whileConnected(run) {
  const open = setInterval(() => {}, 1_000);
  try { return await run(); } finally { clearInterval(open); }
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'teh-call-activity-'));
}

const base = () => ({
  protocol: 'openai', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'm', prompt: 'go',
  cwd: tmpDir(), toolsEnabled: false, timeoutMs: 0,
});

// Forty pieces of thinking and then the answer, 60 ms apart: about 2.4 s in all. The limits below are many times
// the gap between pieces, so a loaded machine that delays a timer does not change the outcome.
const thinkingThenAnswer = [
  ...Array.from({ length: 40 }, (_, i) => ({ reasoning_content: `step ${i} of the proof. ` })),
  { content: 'The bound holds for n >= 16.' },
];

test('a local call that keeps sending output is not stopped at the per-call limit', async () => {
  let calls = 0;
  const started = Date.now();
  const r = await whileConnected(() => runTesoloTurn({
    ...base(),
    stepTimeoutMs: 1_500, stepActivityExtends: true, stepMaxMs: 60_000,
    fetchImpl: async (_url, init) => { calls += 1; return slowReply(thinkingThenAnswer, { gapMs: 60, signal: init.signal }); },
  }));
  assert.equal(r.ok, true, r.error);
  assert.equal(r.timedOut, false);
  assert.equal(r.stepTimedOut, false);
  assert.equal(calls, 1);
  assert.ok(r.text.includes('The bound holds for n >= 16.'), r.text);
  assert.ok(Date.now() - started >= 2_300, 'the call ran well past the 1.5 s limit');
});

test('a local call that goes silent is stopped at the limit and says so', async () => {
  const started = Date.now();
  const r = await whileConnected(() => runTesoloTurn({
    ...base(),
    stepTimeoutMs: 1_500, stepActivityExtends: true, stepMaxMs: 60_000,
    fetchImpl: async (_url, init) => slowReply(thinkingThenAnswer, { gapMs: 60, signal: init.signal, silentAfter: 4 }),
  }));
  const took = Date.now() - started;
  assert.equal(r.ok, false);
  assert.equal(r.timedOut, true);
  assert.equal(r.stepTimedOut, true);
  assert.equal(r.stepSilent, true);
  assert.equal(r.stepTimeoutMs, 1_500);
  assert.equal(r.stepMaxMs, 60_000);
  // Four pieces 60 ms apart, then 1.5 s of silence.
  assert.ok(took >= 1_600 && took < 9_000, `stopped after ${took} ms`);
  assert.ok(Array.isArray(r.conversation) && r.conversation.length > 0, 'the conversation is kept for the continuation');
});

test('a local call that never stops sending is stopped at the longest allowed call time', async () => {
  const endless = Array.from({ length: 5_000 }, (_, i) => ({ reasoning_content: `again ${i}. ` }));
  const started = Date.now();
  const r = await whileConnected(() => runTesoloTurn({
    ...base(),
    stepTimeoutMs: 1_500, stepActivityExtends: true, stepMaxMs: 2_500,
    fetchImpl: async (_url, init) => slowReply(endless, { gapMs: 40, signal: init.signal }),
  }));
  const took = Date.now() - started;
  assert.equal(r.timedOut, true);
  assert.equal(r.stepTimedOut, true);
  assert.equal(r.stepSilent, false);
  assert.equal(r.stepMaxMs, 2_500);
  assert.ok(took >= 2_400 && took < 9_000, `stopped after ${took} ms`);
});

test('without the option the per-call limit still covers the whole call', async () => {
  const started = Date.now();
  const r = await whileConnected(() => runTesoloTurn({
    ...base(),
    stepTimeoutMs: 600,
    fetchImpl: async (_url, init) => slowReply(thinkingThenAnswer, { gapMs: 60, signal: init.signal }),
  }));
  const took = Date.now() - started;
  assert.equal(r.timedOut, true);
  assert.equal(r.stepTimedOut, true);
  assert.equal(r.stepSilent, false);
  assert.equal(r.stepMaxMs, null);
  assert.ok(took >= 550 && took < 2_300, `stopped after ${took} ms`);
});

test('the turn deadline still ends a call that keeps sending', async () => {
  const endless = Array.from({ length: 5_000 }, (_, i) => ({ reasoning_content: `again ${i}. ` }));
  const started = Date.now();
  const r = await whileConnected(() => runTesoloTurn({
    ...base(),
    timeoutMs: 2_000, stepTimeoutMs: 1_500, stepActivityExtends: true, stepMaxMs: 60_000,
    fetchImpl: async (_url, init) => slowReply(endless, { gapMs: 40, signal: init.signal }),
  }));
  const took = Date.now() - started;
  assert.equal(r.timedOut, true);
  assert.ok(took >= 1_900 && took < 9_000, `stopped after ${took} ms`);
});

test('the hub asks for the silence rule on local models, with a longest call time above the limit', () => {
  assert.equal(LOCAL_STEP_TIMEOUT_MS, 900_000);
  assert.ok(LOCAL_STEP_MAX_MS >= 2 * LOCAL_STEP_TIMEOUT_MS, 'the longest call time leaves room for a slow full-length reply');
  const server = fs.readFileSync(path.join(ROOT, 'server', 'teharness-server.mjs'), 'utf8');
  assert.match(server, /isLocalCp \? \{ stepTimeoutMs: LOCAL_STEP_TIMEOUT_MS, stepActivityExtends: true, stepMaxMs: LOCAL_STEP_MAX_MS \}/);
  assert.match(server, /Stopped: one model call sent nothing for \$\{/);
  assert.match(server, /Stopped: one model call ran past the \$\{/);
});
