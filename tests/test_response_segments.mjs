import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { createResponseAccumulator, DEFAULT_SEGMENT_DELIMITER } from '../server/lib/response-segments.mjs';
import { parseAgyStreamLine, parseClaudeStreamLine, parseAcpRpcMessage } from '../server/lib/engine-drivers.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { healthyResources } from './fixture-resources.mjs';

test('Response accumulator delimits Antigravity multi-step responses and preserves delimiters across flat result.response', () => {
  const acc = createResponseAccumulator();
  const feed = (obj) => {
    for (const ev of parseAgyStreamLine(obj)) {
      if (ev.type === 'assistant_text_delta') acc.pushDelta(ev.text, ev.itemId || null);
      else if (ev.type === 'tool_call' || ev.type === 'tool_result') acc.markToolBoundary();
      else if (ev.type === 'turn_completed') return acc.reconcileFinal(ev.text);
    }
    return null;
  };

  feed({ event: 'init', conversation_id: 'conv-1', init: { model: 'gemini-4-neon-xhigh' } });
  feed({ event: 'step_update', step_update: { conversation_id: 'conv-1', step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Checking ' } });
  feed({ event: 'step_update', step_update: { conversation_id: 'conv-1', step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'the files.' } });
  assert.equal(acc.render(), 'Checking the files.');

  feed({ event: 'step_update', step_update: { conversation_id: 'conv-1', step_index: 3, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: {} } });
  feed({ event: 'step_update', step_update: { conversation_id: 'conv-1', step_index: 3, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { output: 'ok' } } });

  feed({ event: 'step_update', step_update: { conversation_id: 'conv-1', step_index: 4, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Everything looks clean.' } });
  assert.equal(acc.render(), `Checking the files.${DEFAULT_SEGMENT_DELIMITER}Everything looks clean.`);

  // agy result.response flattens steps with a single \n — reconcileFinal must keep the neat delimiter.
  const final = feed({ event: 'result', result: { status: 'SUCCESS', response: 'Checking the files.\nEverything looks clean.' } });
  assert.equal(final, `Checking the files.${DEFAULT_SEGMENT_DELIMITER}Everything looks clean.`);
});

test('Response accumulator separates back-to-back Antigravity agent_response steps by step_index even without a tool between them', () => {
  const acc = createResponseAccumulator();
  for (const ev of parseAgyStreamLine({ event: 'step_update', step_update: { conversation_id: 'c2', step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'First note.' } })) {
    acc.pushDelta(ev.text, ev.itemId);
  }
  for (const ev of parseAgyStreamLine({ event: 'step_update', step_update: { conversation_id: 'c2', step_index: 4, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Second note.' } })) {
    acc.pushDelta(ev.text, ev.itemId);
  }
  assert.equal(acc.render(), `First note.${DEFAULT_SEGMENT_DELIMITER}Second note.`);
  assert.equal(acc.reconcileFinal('First note.\nSecond note.'), `First note.${DEFAULT_SEGMENT_DELIMITER}Second note.`);
});

test('Single-segment turns emit zero spurious delimiters', () => {
  const acc = createResponseAccumulator();
  acc.pushDelta('Hello ', 'agy:c:1');
  acc.pushDelta('world!', 'agy:c:1');
  assert.equal(acc.segmentCount(), 1);
  assert.equal(acc.render(), 'Hello world!');
  assert.equal(acc.reconcileFinal('Hello world!'), 'Hello world!');
  assert.equal(acc.render().includes('---'), false);
});

test('Claude and Grok multi-step tool turns delimit distinct segments while preserving explicit empty final strings', () => {
  const claudeAcc = createResponseAccumulator();
  for (const line of [
    { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Inspecting repo.' } } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Inspecting repo.' }, { type: 'tool_use', id: 't1', name: 'Read', input: {} }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'contents' }] } },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'All tests pass.' } } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'All tests pass.' }] } },
  ]) {
    for (const ev of parseClaudeStreamLine(line)) {
      if (ev.type === 'assistant_text_delta') claudeAcc.pushDelta(ev.text, ev.itemId || null);
      else if (ev.type === 'assistant_text') claudeAcc.setFullItem(ev.text, ev.itemId || null);
      else if (ev.type === 'tool_call' || ev.type === 'tool_result') claudeAcc.markToolBoundary();
    }
  }
  assert.equal(claudeAcc.render(), `Inspecting repo.${DEFAULT_SEGMENT_DELIMITER}All tests pass.`);
  assert.equal(claudeAcc.reconcileFinal('All tests pass.'), `Inspecting repo.${DEFAULT_SEGMENT_DELIMITER}All tests pass.`);
  // An empty final (Claude result: "") keeps the responses the agent streamed during the turn; they are the
  // only record of what it did. Codex (commentary-only, earlier segments not preserved) still ends empty.
  assert.equal(claudeAcc.reconcileFinal(''), `Inspecting repo.${DEFAULT_SEGMENT_DELIMITER}All tests pass.`);
  assert.equal(claudeAcc.reconcileFinal('', { preserveEarlierSegments: false }), '');
  assert.equal(createResponseAccumulator().reconcileFinal(''), '');

  const grokAcc = createResponseAccumulator();
  for (const msg of [
    { method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'Scanning logs.' } } } },
    { method: 'session/update', params: { update: { sessionUpdate: 'tool_call', title: 'bash', toolCallId: 'g1' } } },
    { method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', status: 'completed', toolCallId: 'g1' } } },
    { method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'Zero errors found.' } } } },
  ]) {
    for (const ev of parseAcpRpcMessage(msg)) {
      if (ev.type === 'assistant_text_delta') grokAcc.pushDelta(ev.text, ev.itemId || null);
      else if (ev.type === 'tool_call' || ev.type === 'tool_result') grokAcc.markToolBoundary();
    }
  }
  assert.equal(grokAcc.render(), `Scanning logs.${DEFAULT_SEGMENT_DELIMITER}Zero errors found.`);
});

test('End-to-end live-cli Antigravity turn persists neat response delimiters between tool-separated responses', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-resp-seg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const spawnImpl = () => {
    const proc = new EventEmitter();
    proc.pid = 424242;
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.kill = () => { proc.emit('close', 0, null); };
    proc.stdin.on('data', () => {
      setTimeout(() => {
        const lines = [
          { event: 'init', conversation_id: 'agy-conv-99', init: { model: 'gemini-4-neon-xhigh' } },
          { event: 'step_update', step_update: { conversation_id: 'agy-conv-99', step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Step one update.' } },
          { event: 'step_update', step_update: { conversation_id: 'agy-conv-99', step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'echo hi' } } } },
          { event: 'step_update', step_update: { conversation_id: 'agy-conv-99', step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { output: 'hi' } } },
          { event: 'step_update', step_update: { conversation_id: 'agy-conv-99', step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Step two final reply.' } },
          { event: 'result', result: { status: 'SUCCESS', response: 'Step one update.\nStep two final reply.', usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 0 } } },
        ];
        for (const row of lines) proc.stdout.write(JSON.stringify(row) + '\n');
        proc.stdout.end();
        proc.emit('close', 0, null);
      }, 15);
    });
    return proc;
  };

  const server = createHarnessServer({
    port: 0,
    stateDir: dir,
    execMode: 'live-cli',
    tesiProfile: null,
    attachLeadConnectors: false,
    readResources: healthyResources,
    detectCliOnPath: (bin) => ({ bin, installed: true }),
    spawnImpl,
    runImpl: async () => ({ outcome: 'success', stdout: '1.5.21', stderr: '', exitCode: 0 }),
  });
  try {
    const { url } = await server.listen();

    const created = await fetch(`${url}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Neon Lead', provider: 'antigravity', mode: 'ACT', workspace: dir }),
    }).then((r) => r.json());
    const leadId = created.lead.id;

    const sent = await fetch(`${url}/api/leads/${leadId}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Run two steps' }),
    });
    assert.ok(sent.status === 200 || sent.status === 202, `Expected 200 or 202, got ${sent.status}`);

    let finalReply = null;
    for (let i = 0; i < 80; i++) {
      const res = await fetch(`${url}/api/leads/${leadId}`).then((r) => r.json());
      const messages = res.lead?.messages || [];
      const promptIndex = messages.findIndex((message) => message.role === 'user' && message.text === 'Run two steps');
      const last = messages.at(-1);
      if (promptIndex >= 0 && promptIndex < messages.length - 1 && last?.role === 'assistant' && last.streaming === false) {
        finalReply = last;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(finalReply, 'Antigravity turn should complete');
    assert.equal(finalReply.text, `Step one update.${DEFAULT_SEGMENT_DELIMITER}Step two final reply.`);
  } finally {
    await server.close();
  }
});
