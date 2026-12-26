/**
 * Regression test for:
 *  1. Premature SSE EOF (no [DONE], no finish_reason) before output retries in-turn instead of silently completing.
 *  2. Premature SSE EOF after partial output surfaces a real streamError instead of silently marking ok=true.
 *  3. finish_reason="error" is treated as a streamError (retried or failed visibly), never silently completed.
 *  4. Empty post-tool reply (after prior step narration) triggers emptyReplyRetries instead of stopping early.
 *  5. Parallel tool calls sharing a duplicate id across distinct index values stay separate (never concatenated).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runTesoloTurn } from '../server/lib/tesolo-agent.mjs';

function makeSse(chunks, { includeDone = true } = {}) {
  const lines = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + (includeDone ? 'data: [DONE]\n\n' : '');
  const enc = new TextEncoder().encode(lines);
  const stream = new ReadableStream({
    start(ctrl) {
      ctrl.enqueue(enc);
      ctrl.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

test('premature SSE EOF before output retries in-turn and finishes cleanly', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tesolo-sse-eof-retry-'));
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) {
      // Simulate upstream restart closing SSE cleanly with no finish_reason and no [DONE]
      return makeSse([], { includeDone: false });
    }
    return makeSse([
      { choices: [{ index: 0, delta: { content: 'Recovered cleanly.' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    ]);
  };
  try {
    const res = await runTesoloTurn({
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:18100/v1',
      model: 'test-model',
      prompt: 'Say recovered',
      cwd: tmp,
      toolsEnabled: false,
      transientRetryDelaysMs: [1, 1],
      fetchImpl,
    });
    assert.equal(res.ok, true);
    assert.equal(calls, 2);
    assert.match(res.text, /Recovered cleanly\./);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('premature SSE EOF after partial text fails visibly instead of silently succeeding', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tesolo-sse-partial-eof-'));
  const fetchImpl = async () => makeSse([
    { choices: [{ index: 0, delta: { content: 'Half a senten' }, finish_reason: null }] },
  ], { includeDone: false });
  try {
    const res = await runTesoloTurn({
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:18100/v1',
      model: 'test-model',
      prompt: 'Write full sentence',
      cwd: tmp,
      toolsEnabled: false,
      transientRetryDelaysMs: [1],
      fetchImpl,
    });
    assert.equal(res.ok, false);
    assert.match(String(res.error || ''), /terminated unexpectedly/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('finish_reason=error retries when pre-output instead of silently finishing', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tesolo-finish-err-'));
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) {
      return makeSse([
        { choices: [{ index: 0, delta: {}, finish_reason: 'error' }] },
      ], { includeDone: true });
    }
    return makeSse([
      { choices: [{ index: 0, delta: { content: 'Succeeded on retry.' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    ]);
  };
  try {
    const res = await runTesoloTurn({
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:18100/v1',
      model: 'test-model',
      prompt: 'Test error finish_reason',
      cwd: tmp,
      toolsEnabled: false,
      transientRetryDelaysMs: [1, 1],
      fetchImpl,
    });
    assert.equal(res.ok, true);
    assert.equal(calls, 2);
    assert.match(res.text, /Succeeded on retry\./);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('empty post-tool reply after prior narration triggers emptyReplyRetries instead of ending early', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tesolo-empty-posttool-'));
  fs.writeFileSync(path.join(tmp, 'note.txt'), 'hello world\n');
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) {
      return makeSse([
        { choices: [{ index: 0, delta: { content: 'Checking note.txt now.' }, finish_reason: null }] },
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"note.txt"}' } }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      ]);
    }
    if (calls === 2) {
      // Thinking only, zero visible text, zero tool calls -> must NOT stop on step 1 narration!
      return makeSse([
        { choices: [{ index: 0, delta: { reasoning_content: 'Read the file.' }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      ]);
    }
    return makeSse([
      { choices: [{ index: 0, delta: { content: 'Verified note.txt contains hello world.' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    ]);
  };
  try {
    const res = await runTesoloTurn({
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:18100/v1',
      model: 'test-model',
      prompt: 'Read note.txt',
      cwd: tmp,
      toolsEnabled: true,
      fetchImpl,
    });
    assert.equal(res.ok, true);
    assert.equal(calls, 3);
    assert.match(res.text, /Verified note\.txt contains hello world\./);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('parallel tool calls with duplicate server id across distinct index values stay separated', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tesolo-dup-tool-id-'));
  fs.writeFileSync(path.join(tmp, 'a.txt'), 'alpha\n');
  fs.writeFileSync(path.join(tmp, 'b.txt'), 'beta\n');
  let calls = 0;
  const seenTools = [];
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) {
      return makeSse([
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_glimmer_0', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: 'call_glimmer_0', type: 'function', function: { name: 'read_file', arguments: '{"path":"b.txt"}' } }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      ]);
    }
    return makeSse([
      { choices: [{ index: 0, delta: { content: 'Read both a.txt and b.txt.' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    ]);
  };
  try {
    const res = await runTesoloTurn({
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:18100/v1',
      model: 'test-model',
      prompt: 'Read both files',
      cwd: tmp,
      toolsEnabled: true,
      onToolCall: (ev) => seenTools.push(ev),
      fetchImpl,
    });
    assert.equal(res.ok, true);
    assert.equal(calls, 2);
    assert.equal(seenTools.length, 2);
    assert.equal(seenTools[0].toolName, 'read_file');
    assert.equal(seenTools[1].toolName, 'read_file');
    assert.notEqual(seenTools[0].callId, seenTools[1].callId);
    assert.match(res.text, /Read both a\.txt and b\.txt\./);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
