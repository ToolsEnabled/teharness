import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test, { after } from 'node:test';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { transientProviderFailure } from '../server/lib/subscription-continuation.mjs';

// Reproduces the 2026-12-03 Antigravity failure: after 21 minutes of tool work, agy 1.5.22 ended the
// turn with "NOT_FOUND (code 404): Requested entity was not found." The local conversation was intact
// (resuming it with --conversation succeeded at once), but the hub failed the turn and dropped it.

const NOT_FOUND = 'NOT_FOUND (code 404): Requested entity was not found.';
const tempDirs = [];
after(() => { for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true }); });

function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-agy-error-'));
  tempDirs.push(dir);
  return dir;
}

async function until(check, timeoutMs = 4000) {
  const deadline = performance.now() + timeoutMs;
  do {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 5));
  } while (performance.now() < deadline);
  assert.fail('Expected fixture state did not arrive');
}

// A stand-in for `agy --input-format stream-json --output-format stream-json`: it answers each user line
// with the scripted lines for that launch, then exits as agy's print mode does.
function fakeAgy(args, script) {
  const proc = Object.assign(new EventEmitter(), {
    killed: false, exitCode: null, signalCode: null, pid: undefined,
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  const prompts = [];
  const exit = () => {
    if (proc.exitCode !== null) return;
    proc.exitCode = 0;
    proc.emit('exit', 0);
    proc.emit('close', 0);
  };
  proc.kill = () => { proc.killed = true; setImmediate(exit); return true; };
  const conversation = args.includes('--conversation') ? args[args.indexOf('--conversation') + 1] : 'conv-1';
  proc.stdin.on('data', (chunk) => {
    for (const line of String(chunk).trim().split('\n')) {
      const message = JSON.parse(line);
      prompts.push(message.message.content[0].text);
      const send = (obj) => proc.stdout.write(`${JSON.stringify(obj)}\n`);
      send({ event: 'init', conversation_id: conversation, init: { model: 'gemini-4-neon-xhigh' } });
      for (const step of script.steps || []) send(step(conversation));
      send({ event: 'result', result: script.result });
      setImmediate(exit);
    }
  });
  return { proc, args, prompts };
}

const toolStep = (index) => (conversation) => ({
  event: 'step_update',
  step_update: { conversation_id: conversation, step_index: index, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { output: 'ok' } },
});
const failed = (error) => ({ status: 'ERROR', response: '', error, finished_reason: 'error' });
const succeeded = (response) => ({ status: 'SUCCESS', response, usage: { input_tokens: 10, output_tokens: 2, cache_read_tokens: 0 } });

async function agyHub(t, scripts) {
  const stateDir = temp();
  const launches = [];
  const hub = createHarnessServer({
    port: 0, stateDir, localLlmUrl: 'http://127.0.0.1:1', execMode: 'live-cli',
    detectCliOnPath: (bin) => ({ installed: bin === 'agy' }),
    readResources: () => ({ availableBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, load1m: 0, cores: 8 }),
    spawnImpl: (_command, args) => {
      const agent = fakeAgy(args, scripts[launches.length] || { result: failed('unexpected extra launch') });
      launches.push(agent);
      return agent.proc;
    },
  });
  await hub.listen();
  t.after(() => hub.close());
  const url = `http://127.0.0.1:${hub.server.address().port}`;
  const call = async (suffix, body) => {
    const res = await fetch(url + suffix, body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const json = await res.json();
    assert.ok(res.status < 400, JSON.stringify(json));
    return json;
  };
  const { lead } = await call('/api/leads', { name: 'Gemini lead', provider: 'antigravity', workspace: stateDir, mode: 'READ' });
  const readLead = async () => (await call('/api/state')).leads.find((item) => item.id === lead.id);
  const send = (text) => call(`/api/leads/${lead.id}/message`, { text, mode: 'READ' });
  const settled = async (count) => until(async () => {
    const current = await readLead();
    const replies = current.messages.filter((m) => m.role === 'assistant' && !m.streaming);
    return !current.status?.startsWith?.('work') && replies.length >= count && replies.at(-1);
  });
  return { launches, readLead, send, settled, stateDir };
}

test('classifier: temporary Antigravity backend statuses only', () => {
  const fail = (text) => ({ status: 'failed', text });
  assert.ok(transientProviderFailure('antigravity', fail(NOT_FOUND)));
  assert.ok(transientProviderFailure('antigravity', fail('UNAVAILABLE (code 503): The service is currently unavailable.')));
  assert.ok(transientProviderFailure('antigravity', fail('transport error (Internal, HTTP 500): boom')));
  assert.equal(transientProviderFailure('antigravity', fail('INVALID_ARGUMENT (code 400): Request contains an invalid argument.')), null);
  assert.equal(transientProviderFailure('antigravity', fail('PERMISSION_DENIED (code 403): denied')), null);
  assert.equal(transientProviderFailure('antigravity', { status: 'failed', limitReached: true, text: NOT_FOUND }), null);
  assert.equal(transientProviderFailure('antigravity', { status: 'completed', text: NOT_FOUND }), null);
  assert.equal(transientProviderFailure('codex', fail(NOT_FOUND)), null);
});

test('a temporary 404 after tool work continues the same Antigravity conversation once', async (t) => {
  const { launches, readLead, send, settled } = await agyHub(t, [
    { steps: [toolStep(1), toolStep(2)], result: failed(NOT_FOUND) },
    { steps: [toolStep(3)], result: succeeded('Release staged.') },
    { steps: [], result: succeeded('Next answer.') },
  ]);
  await send('Stage the release');
  const reply = await settled(1);
  assert.equal(launches.length, 2);
  assert.equal(launches[1].args[launches[1].args.indexOf('--conversation') + 1], 'conv-1');
  assert.match(launches[1].prompts[0], /temporary provider error/);
  assert.doesNotMatch(launches[1].prompts[0], /Stage the release/);
  assert.notEqual(reply.turnFailed, true);
  assert.match(reply.text, /temporary error \(NOT_FOUND \(code 404\)/);
  assert.match(reply.text, /Release staged\./);
  assert.doesNotMatch(reply.text, /Live CLI \(Antigravity\) failed/);
  const lead = await readLead();
  assert.equal(lead.cliSession?.threadId, 'conv-1');

  // The next turn keeps the same conversation.
  await send('Next request');
  await settled(2);
  assert.equal(launches[2].args[launches[2].args.indexOf('--conversation') + 1], 'conv-1');
});

test('a second temporary error in the continuation fails the turn without a third launch', async (t) => {
  const { launches, send, settled } = await agyHub(t, [
    { steps: [toolStep(1)], result: failed(NOT_FOUND) },
    { steps: [toolStep(2)], result: failed(NOT_FOUND) },
  ]);
  await send('Stage the release');
  const reply = await settled(1);
  assert.equal(launches.length, 2);
  assert.equal(reply.turnFailed, true);
  assert.match(reply.text, /Requested entity was not found/);
});

test('a request error is not retried, and a conversation that produced output is kept', async (t) => {
  const { launches, readLead, send, settled } = await agyHub(t, [
    { steps: [toolStep(1)], result: succeeded('First answer.') },
    { steps: [toolStep(2)], result: failed('INVALID_ARGUMENT (code 400): Request contains an invalid argument.') },
    { steps: [], result: succeeded('Third answer.') },
  ]);
  await send('First');
  await settled(1);
  await send('Second');
  const reply = await settled(2);
  assert.equal(launches.length, 2);
  assert.equal(reply.turnFailed, true);
  assert.equal((await readLead()).cliSession?.threadId, 'conv-1');
  await send('Third');
  await settled(3);
  assert.equal(launches[2].args[launches[2].args.indexOf('--conversation') + 1], 'conv-1');
});

test('a resumed conversation that fails before any output is still dropped for the next turn', async (t) => {
  const { launches, readLead, send, settled } = await agyHub(t, [
    { steps: [toolStep(1)], result: succeeded('First answer.') },
    { steps: [], result: failed('INVALID_ARGUMENT (code 400): Request contains an invalid argument.') },
    { steps: [], result: succeeded('Fresh answer.') },
  ]);
  await send('First');
  await settled(1);
  await send('Second');
  await settled(2);
  assert.equal((await readLead()).cliSession, undefined);
  await send('Third');
  await settled(3);
  assert.equal(launches[2].args.includes('--conversation'), false);
});
