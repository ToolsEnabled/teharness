#!/usr/bin/env node
/**
 * test_tool_trace_stream.mjs — End-to-end verification tests for Round 25 (#166):
 *   (a) assistantMsg.thinking accumulates, scrubs secrets, tracks thinkingSec, and caps at <= 4000 chars;
 *   (b) assistantMsg.toolEvents records tool/edit/notice/permission items with input, output,
 *       status, durationMs, scrubs secrets, dedupes consecutive identical notices, caps at <= 40
 *       entries, and finalizes lingering 'running' items on turn_completed;
 *   (c) POST /api/leads/:id/fork preserves toolEvents & thinking as independent deep copies.
 */
import { healthyResources } from './fixture-resources.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFixtureChild } from './fixture-cli-child.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createHarnessServer } from '../server/teharness-server.mjs';

function makeTempDir(prefix = 'teharness-trace-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitForLeadReady(baseUrl, leadId, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = await (await fetch(`${baseUrl}/api/state`)).json();
    const lead = snap.leads.find((l) => l.id === leadId);
    if (lead && lead.status === 'ready') return { snap, lead };
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out waiting for lead ${leadId} to become ready`);
}

function makeCodexSpawnImpl(onTurnStart) {
  return () => {
    const proc = createFixtureChild();

    const send = (obj) => proc.stdout.write(`${JSON.stringify(obj)}\n`);
    let buf = '';
    proc.stdin.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'thread/start') {
          send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_trace_01' } } });
        } else if (msg.method === 'turn/start') {
          send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn_trace_01' } } });
          setImmediate(() => onTurnStart(send));
        }
      }
    });
    return proc;
  };
}

test('Live CLI streams thinking, tool/edit/notice/permission events, scrubs secrets, dedupes notices, finalizes spinners, and forks cleanly', async () => {
  const stateDir = makeTempDir('teharness-trace-e2e-');
  const fakeSecret = ['sk', 'proj', 'ABCDEF1234567890abcdef1234567890'].join('-');
  const longThinkingTail = 'FINAL_THINK_TAIL_MARKER';

  const spawnImpl = makeCodexSpawnImpl((send) => {
    send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thr_trace_01', turn: { id: 'turn_trace_01' } } });

    // (a) Thinking chunks exceeding 4000 chars + containing secret token
    send({ jsonrpc: '2.0', method: 'item/reasoning/summaryTextDelta', params: { delta: `Plan with key ${fakeSecret} ` } });
    send({ jsonrpc: '2.0', method: 'item/reasoning/summaryTextDelta', params: { delta: `${'x'.repeat(4200)} ${longThinkingTail}` } });

    // (b1) Bash tool_call + ok tool_result with secret in output
    send({
      jsonrpc: '2.0',
      method: 'item/started',
      params: { item: { id: 'call_bash_1', type: 'commandExecution', command: ['npm', 'test'], arguments: { command: `TOKEN=${fakeSecret} npm test` } } },
    });
    send({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: { item: { id: 'call_bash_1', type: 'commandExecution', status: 'completed', aggregatedOutput: `ok output leaked=${fakeSecret}` } },
    });

    // (b2) File edit tool_call + error tool_result
    send({
      jsonrpc: '2.0',
      method: 'item/started',
      params: { item: { id: 'call_edit_1', type: 'fileChange', changes: [{ path: 'server/app.mjs' }] } },
    });
    send({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: { item: { id: 'call_edit_1', type: 'fileChange', status: 'failed' } },
    });

    // (b3) Consecutive identical retry notices (must dedupe into 1 entry!)
    send({ jsonrpc: '2.0', method: 'error', params: { willRetry: true, error: { message: 'Reconnecting stream...' } } });
    send({ jsonrpc: '2.0', method: 'error', params: { willRetry: true, error: { message: 'Reconnecting stream...' } } });

    // (b4) Approval request -> permission trace entry
    send({
      jsonrpc: '2.0',
      id: 77,
      method: 'item/commandExecution/requestApproval',
      params: { reason: 'Run verification script', command: ['node', '--version'] },
    });

    // (b5) Lingering tool_call that never emits item/completed before turn/completed
    send({
      jsonrpc: '2.0',
      method: 'item/started',
      params: { item: { id: 'call_lingering', type: 'commandExecution', command: 'echo still-running' } },
    });

    // Assistant answer + turn/completed
    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: 'All tool traces recorded cleanly.' } });
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: 'turn_trace_01', status: 'completed' } } });
  });

  const srv = createHarnessServer({
    port: 0,
    stateDir,
    execMode: 'live-cli',
    readResources: healthyResources,
    spawnImpl,
    detectCliOnPath: () => ({ installed: true, location: '/usr/local/bin/codex', version: '0.173.0' }),
  });

  try {
    const { url } = await srv.listen();

    // Ensure a Codex lead exists on local workspace
    const spawnRes = await fetch(`${url}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Trace Lead', provider: 'codex', model: 'gpt-6.2-sol', workspace: process.cwd() }),
    });
    assert.equal(spawnRes.status, 201);
    const { lead: traceLead } = await spawnRes.json();

    // Send live turn
    const msgRes = await fetch(`${url}/api/leads/${traceLead.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Run diagnostics and edit app' }),
    });
    assert.equal(msgRes.status, 200);

    const { lead: afterTurn } = await waitForLeadReady(url, traceLead.id);
    const assistantMsg = afterTurn.messages[afterTurn.messages.length - 1];
    assert.equal(assistantMsg.role, 'assistant');
    assert.equal(assistantMsg.text, 'All tool traces recorded cleanly.');

    // (a) Thinking accumulated, capped <= 4000 chars, secret scrubbed, thinkingSec >= 1
    assert.equal(typeof assistantMsg.thinking, 'string');
    assert.ok(assistantMsg.thinking.length > 0 && assistantMsg.thinking.length <= 4000, `thinking len=${assistantMsg.thinking.length}`);
    assert.ok(assistantMsg.thinking.includes(longThinkingTail));
    assert.equal(assistantMsg.thinking.includes(fakeSecret), false, 'secret must be scrubbed from thinking');
    assert.ok(assistantMsg.thinkingSec >= 1);

    // (b) Tool events verified
    const te = assistantMsg.toolEvents;
    assert.ok(Array.isArray(te));

    const bashEv = te.find((e) => e.id === 'call_bash_1');
    assert.ok(bashEv);
    assert.equal(bashEv.kind, 'tool');
    assert.equal(bashEv.status, 'done');
    assert.equal(typeof bashEv.durationMs, 'number');
    assert.equal(bashEv.input.includes(fakeSecret), false, 'secret must be scrubbed from tool input');
    assert.equal(bashEv.output.includes(fakeSecret), false, 'secret must be scrubbed from tool output');
    assert.ok(bashEv.output.includes('ok output'));

    const editEv = te.find((e) => e.id === 'call_edit_1');
    assert.ok(editEv);
    assert.equal(editEv.kind, 'edit');
    assert.equal(editEv.status, 'error');
    assert.match(editEv.name, /server\/app\.mjs/);

    const notices = te.filter((e) => e.kind === 'notice');
    assert.equal(notices.length, 1, 'consecutive identical retry notices must be deduped');
    assert.match(notices[0].input, /Reconnecting stream\.\.\. \(×2\)/);
    assert.equal(notices[0].status, 'done', 'notice status finalized on clean turn completion');

    const permEv = te.find((e) => e.kind === 'permission');
    assert.ok(permEv);
    assert.equal(permEv.id, '77');
    assert.equal(permEv.status, 'done');
    assert.equal(permEv.input, 'allowed by ACT setting');

    const lingeringEv = te.find((e) => e.id === 'call_lingering');
    assert.ok(lingeringEv);
    assert.equal(lingeringEv.status, 'done', 'lingering running tool must finalize on turn_completed');
    assert.equal(typeof lingeringEv.durationMs, 'number');
    assert.equal(te.some((e) => e.status === 'running'), false, 'zero phantom running spinners after completion');

    // (c) Fork preserves toolEvents and thinking cleanly as deep clones
    const forkRes = await fetch(`${url}/api/leads/${traceLead.id}/fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Trace Fork' }),
    });
    assert.equal(forkRes.status, 201);
    const { lead: forkedLead } = await forkRes.json();
    const clonedAssistant = forkedLead.messages.find((m) => m.role === 'assistant' && m.text === 'All tool traces recorded cleanly.');
    assert.ok(clonedAssistant);
    assert.equal(clonedAssistant.thinking, assistantMsg.thinking);
    assert.equal(clonedAssistant.thinkingSec, assistantMsg.thinkingSec);
    assert.deepEqual(clonedAssistant.toolEvents, assistantMsg.toolEvents);
  } finally {
    await srv.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('assistantMsg.toolEvents stays strictly bounded at <= 40 entries during heavy tool bursts', async () => {
  const stateDir = makeTempDir('teharness-trace-cap-');
  const spawnImpl = makeCodexSpawnImpl((send) => {
    send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thr_trace_01', turn: { id: 'turn_trace_01' } } });
    for (let i = 1; i <= 55; i += 1) {
      send({
        jsonrpc: '2.0',
        method: 'item/started',
        params: { item: { id: `call_${i}`, type: 'commandExecution', command: `echo step-${i}` } },
      });
      send({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: { item: { id: `call_${i}`, type: 'commandExecution', status: 'completed', aggregatedOutput: `step-${i}` } },
      });
    }
    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: 'Burst finished.' } });
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: 'turn_trace_01', status: 'completed' } } });
  });

  const srv = createHarnessServer({
    port: 0,
    stateDir,
    execMode: 'live-cli',
    readResources: healthyResources,
    spawnImpl,
    detectCliOnPath: () => ({ installed: true, location: '/usr/local/bin/codex', version: '0.173.0' }),
  });

  try {
    const { url } = await srv.listen();
    const spawnRes = await fetch(`${url}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Burst Lead', provider: 'codex', model: 'gpt-6.2-sol', workspace: process.cwd() }),
    });
    const { lead: burstLead } = await spawnRes.json();

    await fetch(`${url}/api/leads/${burstLead.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Run 55 tools' }),
    });

    const { lead: doneLead } = await waitForLeadReady(url, burstLead.id);
    const assistantMsg = doneLead.messages[doneLead.messages.length - 1];
    assert.equal(assistantMsg.toolEvents.length, 40, 'toolEvents must cap cleanly at 40 entries');
    assert.equal(assistantMsg.toolEvents[0].id, 'call_16', 'oldest completed entries dropped first');
    assert.equal(assistantMsg.toolEvents[39].id, 'call_55', 'latest entries preserved');
  } finally {
    await srv.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
