import assert from 'node:assert/strict';
import test from 'node:test';
import { createFixtureChild } from './fixture-cli-child.mjs';

import { buildDriverLaunchSpec, createCliDriver } from '../server/lib/engine-drivers.mjs';

// A stand-in for `grok agent stdio`: records what the driver writes, and lets the test answer.
function fakeAgent() {
  const proc = createFixtureChild();
  const sent = [];
  let buf = '';
  proc.stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) { sent.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); }
  });
  return { proc, sent, say: (obj) => proc.stdout.write(`${JSON.stringify(obj)}\n`) };
}
const settle = async () => { for (let i = 0; i < 4; i += 1) await new Promise((r) => setImmediate(r)); };

test('Grok session: the prompt waits for the session id the agent gives', async () => {
  const agent = fakeAgent();
  const driver = createCliDriver('grok', { cwd: process.cwd(), spawnImpl: () => agent.proc });
  const events = [];
  driver.onEvent((e) => events.push(e));
  await driver.startThread({});
  await driver.sendTurn('hello');
  await settle();
  assert.deepEqual(agent.sent.map((m) => m.method), ['initialize']);

  agent.say({ jsonrpc: '2.0', id: agent.sent[0].id, result: { protocolVersion: 1 } });
  await settle();
  assert.deepEqual(agent.sent.map((m) => m.method), ['initialize', 'session/new']);
  assert.deepEqual(agent.sent[1].params.mcpServers, []);

  agent.say({ jsonrpc: '2.0', method: '_x.ai/session/setup', params: { phase: 'git_discovery' } });
  agent.say({ jsonrpc: '2.0', id: agent.sent[1].id, result: { sessionId: 'real-session-1' } });
  await settle();
  assert.equal(agent.sent[2].method, 'session/prompt');
  assert.equal(agent.sent[2].params.sessionId, 'real-session-1');
  assert.deepEqual(events.filter((e) => e.type === 'turn_accepted').map((e) => e.threadId), ['real-session-1']);

  agent.say({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } } } });
  agent.say({ jsonrpc: '2.0', id: agent.sent[2].id, result: { stopReason: 'end_turn', _meta: { usage: { inputTokens: 1000, outputTokens: 20, cachedReadTokens: 900 } } } });
  await settle();
  assert.equal(events.find((e) => e.type === 'turn_completed').status, 'completed');
  assert.deepEqual(events.filter((e) => e.type === 'assistant_text_delta').map((e) => e.text), ['hi']);
  const usage = driver.getUsage();
  assert.deepEqual([usage.inputTokens, usage.outputTokens, usage.cachedTokens], [100, 20, 900]);
});

test('Grok session: a saved conversation is loaded without replaying it, and a permission request gets a protocol answer', async () => {
  const agent = fakeAgent();
  const driver = createCliDriver('grok', { cwd: process.cwd(), threadId: 'saved-7', spawnImpl: () => agent.proc });
  const events = [];
  driver.onEvent((e) => events.push(e));
  await driver.startThread({});
  await driver.sendTurn('again');
  await settle();
  agent.say({ jsonrpc: '2.0', id: agent.sent[0].id, result: {} });
  await settle();
  assert.equal(agent.sent[1].method, 'session/load');
  assert.equal(agent.sent[1].params.sessionId, 'saved-7');

  agent.say({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old answer' } } } });
  agent.say({ jsonrpc: '2.0', id: agent.sent[1].id, result: { modes: {} } });
  await settle();
  assert.equal(agent.sent[2].params.sessionId, 'saved-7');
  assert.equal(events.some((e) => e.type === 'assistant_text_delta'), false);

  agent.say({ jsonrpc: '2.0', id: 77, method: 'session/request_permission', params: { toolCall: { title: 'Write file' }, options: [{ optionId: 'a1', kind: 'allow_once' }, { optionId: 'r1', kind: 'reject_once' }] } });
  await settle();
  const ask = events.find((e) => e.type === 'approval_request');
  await driver.answerApproval(ask.approvalId, 'deny');
  await settle();
  assert.deepEqual(agent.sent[3], { jsonrpc: '2.0', id: 77, result: { outcome: { outcome: 'selected', optionId: 'r1' } } });

  agent.say({ jsonrpc: '2.0', id: agent.sent[2].id, error: { code: -32000, message: 'quota exceeded' } });
  await settle();
  const end = events.find((e) => e.type === 'turn_completed');
  assert.equal(end.status, 'failed');
  assert.match(end.text, /quota exceeded/);
});

test('Grok session: an agent that never opens the session fails the turn with a reason', async () => {
  const agent = fakeAgent();
  const driver = createCliDriver('grok', { cwd: process.cwd(), handshakeTimeoutMs: 1000, spawnImpl: () => agent.proc });
  const events = [];
  driver.onEvent((e) => events.push(e));
  await driver.startThread({});
  await driver.sendTurn('hello');
  await new Promise((r) => setTimeout(r, 1200));
  const end = events.find((e) => e.type === 'turn_completed');
  assert.equal(end.status, 'failed');
  assert.match(end.text, /did not open a session/);
  assert.equal(agent.sent.some((m) => m.method === 'session/prompt'), false);
});

test('Launch: the permission mode is always stated, and a read-only turn cannot write', () => {
  const read = buildDriverLaunchSpec('grok', { mode: 'READ', actPermission: 'full' });
  assert.equal(read.args[read.args.indexOf('--permission-mode') + 1], 'plan');
  assert.equal(read.args.includes('--always-approve'), false);
  assert.ok(read.args.indexOf('--permission-mode') < read.args.indexOf('agent'));
  const full = buildDriverLaunchSpec('grok', { mode: 'ACT', actPermission: 'full' });
  assert.ok(full.args.includes('--always-approve') && full.args.indexOf('--always-approve') < full.args.indexOf('agent'));
  const ask = buildDriverLaunchSpec('grok', { mode: 'ACT', actPermission: 'ask' });
  assert.equal(ask.args[ask.args.indexOf('--permission-mode') + 1], 'default');

  const agyRead = buildDriverLaunchSpec('antigravity', { mode: 'READ', actPermission: 'full', model: 'gemini-4-neon-xhigh' });
  assert.equal(agyRead.args[agyRead.args.indexOf('--mode') + 1], 'plan');
  assert.equal(agyRead.args.includes('--disable-slash-commands'), false);
  assert.equal(agyRead.args.includes('--dangerously-skip-permissions'), false);
  const agyFull = buildDriverLaunchSpec('antigravity', { mode: 'ACT', actPermission: 'full' });
  assert.ok(agyFull.args.includes('--disable-slash-commands') && agyFull.args.includes('--dangerously-skip-permissions'));
});
