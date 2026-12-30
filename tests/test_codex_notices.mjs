// Codex tells its client when it is retrying and why a turn failed (Codex 0.173 schema: ErrorNotification {error: TurnError,
// willRetry}, Turn.error, TurnStatus completed|interrupted|failed). These lock in that the hub passes both on, so a lead that
// is waiting on OpenAI or has failed says why instead of looking dead or failing with no reason.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFixtureChild } from './fixture-cli-child.mjs';
import { createCliDriver, parseCodexRpcMessage, codexErrorText, ENGINE_EVENT_TYPES } from '../server/lib/engine-drivers.mjs';

test('a Codex retry notice becomes a notice event with the real cause', () => {
  assert.ok(ENGINE_EVENT_TYPES.includes('notice'));
  const retry = parseCodexRpcMessage({ method: 'error', params: {
    threadId: 't', turnId: 'u', willRetry: true,
    error: { message: 'Reconnecting... 2/5', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } }, additionalDetails: 'workspace routing discovery unauthorized (401)' },
  } });
  assert.deepEqual(retry, [{ type: 'notice', level: 'retry', text: 'Reconnecting... 2/5 — workspace routing discovery unauthorized (401)' }]);
  const final = parseCodexRpcMessage({ method: 'error', params: {
    threadId: 't', turnId: 'u', willRetry: false, error: { message: 'Selected model is at capacity. Please try a different model.', additionalDetails: null },
  } });
  assert.deepEqual(final, [{ type: 'notice', level: 'error', text: 'Selected model is at capacity. Please try a different model.' }]);
  assert.equal(codexErrorText({ message: 'x — y', additionalDetails: 'y' }), 'x — y', 'details already in the message are not repeated');
});

test('a failed Codex turn carries Codex\'s reason; an interrupted one is not reported as completed', () => {
  const [failed] = parseCodexRpcMessage({ method: 'turn/completed', params: { threadId: 't', turn: {
    id: 'u', status: 'failed', error: { message: 'workspace routing discovery unauthorized (401)', codexErrorInfo: 'other' },
  } } });
  assert.equal(failed.type, 'turn_completed');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.text, 'workspace routing discovery unauthorized (401)');
  const [noReason] = parseCodexRpcMessage({ method: 'turn/completed', params: { threadId: 't', turn: { id: 'u', status: 'failed', error: null } } });
  assert.equal(noReason.status, 'failed');
  assert.ok(noReason.text, 'a failed turn always has some text');
  const [interrupted] = parseCodexRpcMessage({ method: 'turn/completed', params: { threadId: 't', turn: { id: 'u', status: 'interrupted' } } });
  assert.equal(interrupted.status, 'failed');
  assert.equal(interrupted.stopReason, 'interrupted');
  const [done] = parseCodexRpcMessage({ method: 'turn/completed', params: { threadId: 't', turn: { id: 'u', status: 'completed', error: null } } });
  assert.equal(done.status, 'completed');
  assert.equal(done.text, undefined, 'a completed turn keeps its streamed text');
});

test('Codex file edits count as tool activity', () => {
  const [start] = parseCodexRpcMessage({ method: 'item/started', params: { threadId: 't', turnId: 'u', item: {
    type: 'fileChange', id: 'p1', status: 'inProgress', changes: [{ path: 'a.js', kind: 'update', diff: '' }, { path: 'b.js', kind: 'add', diff: '' }],
  } } });
  assert.deepEqual(start, { type: 'tool_call', toolName: 'edit a.js, b.js', callId: 'p1', input: null });
  const [end] = parseCodexRpcMessage({ method: 'item/completed', params: { threadId: 't', turnId: 'u', item: { type: 'fileChange', id: 'p1', status: 'declined', changes: [] } } });
  assert.deepEqual(end, { type: 'tool_result', callId: 'p1', ok: false, output: '' });
});

test('through the driver: retry notices reach the hub and the failed turn ends with the reason', async () => {
  const proc = createFixtureChild();
  const sent = []; let buf = '';
  proc.stdin.on('data', (c) => { buf += c; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l.trim()) sent.push(JSON.parse(l)); } });
  const say = (o) => proc.stdout.write(`${JSON.stringify(o)}\n`);
  const settle = async () => { for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r)); };
  const driver = createCliDriver('codex', { cwd: process.cwd(), spawnImpl: () => proc, mode: 'ACT', actPermission: 'full' });
  const events = []; driver.onEvent((e) => events.push(e));
  const threadId = '01a235bf-c0fe-7d50-8b2b-a90b9e973e8d';
  const opening = driver.startThread({});
  await settle(); say({ id: sent[0].id, result: {} });
  await settle(); say({ id: sent.at(-1).id, result: { thread: { id: threadId } } });
  await opening;
  const sending = driver.sendTurn('hello');
  await settle(); say({ id: sent.at(-1).id, result: { turn: { id: 'u', status: 'inProgress' } } });
  await sending;
  for (const n of [2, 3]) say({ method: 'error', params: { threadId, turnId: 'u', willRetry: true, error: { message: `Reconnecting... ${n}/5`, additionalDetails: 'workspace routing discovery unauthorized (401)' } } });
  say({ method: 'error', params: { threadId, turnId: 'u', willRetry: false, error: { message: 'workspace routing discovery unauthorized (401)' } } });
  say({ method: 'turn/completed', params: { threadId, turn: { id: 'u', status: 'failed', error: { message: 'workspace routing discovery unauthorized (401)' } } } });
  await settle();
  const notices = events.filter((e) => e.type === 'notice');
  assert.deepEqual(notices.map((e) => e.level), ['retry', 'retry', 'error']);
  const end = events.find((e) => e.type === 'turn_completed');
  assert.equal(end?.status, 'failed');
  assert.equal(end?.text, 'workspace routing discovery unauthorized (401)');
  await driver.close?.();
});
