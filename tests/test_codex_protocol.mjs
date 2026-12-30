// Codex app-server protocol, as Codex 0.173's own generated schema defines it. These lock in the fixes for leads that
// hung with nobody watching: permission answers in Codex's words and with Codex's own request id, an immediate answer
// to every other request, the lead's Work permission passed to Codex, and token usage read from {total, last}.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFixtureChild } from './fixture-cli-child.mjs';
import { createCliDriver, codexPermissionParams, codexApprovalResult } from '../server/lib/engine-drivers.mjs';

const threadId = '01a2359f-3a3b-7dd0-b8ae-ec4c046f7161';

function fakeCodex() {
  const proc = createFixtureChild();
  const sent = [];
  let buf = '';
  proc.stdin.on('data', (chunk) => {
    buf += chunk.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (line.trim()) sent.push(JSON.parse(line));
    }
  });
  return { proc, sent, say: (obj) => proc.stdout.write(`${JSON.stringify(obj)}\n`) };
}

const settle = async () => { for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r)); };

// Opens a thread and starts one turn the way real Codex answers: initialize, then thread/start with a UUID.
async function openTurn(opts = {}) {
  const codex = fakeCodex();
  const driver = createCliDriver('codex', { cwd: process.cwd(), spawnImpl: () => codex.proc, ...opts });
  const events = [];
  driver.onEvent((e) => events.push(e));
  const opening = driver.startThread({});
  await settle();
  assert.equal(codex.sent[0].method, 'initialize');
  codex.say({ id: codex.sent[0].id, result: {} });
  await settle();
  assert.ok(codex.sent.some((m) => m.method === 'initialized' && m.id === undefined), 'initialized is sent as a notification');
  const start = codex.sent.at(-1);
  assert.equal(start.method, 'thread/start');
  codex.say({ id: start.id, result: { thread: { id: threadId } } });
  await opening;
  const sending = driver.sendTurn('hello');
  await settle();
  const turn = codex.sent.at(-1);
  assert.equal(turn.method, 'turn/start');
  assert.equal(turn.params.threadId, threadId, 'turn/start uses the thread id Codex returned');
  codex.say({ id: turn.id, result: { turn: { id: 'turn-1', status: 'inProgress' } } });
  await sending;
  return { codex, driver, events, start };
}

test('the lead\'s Work permission reaches Codex as its sandbox and prompting', async () => {
  assert.deepEqual(codexPermissionParams('READ', 'full'), { sandbox: 'read-only', approvalPolicy: 'never' });
  assert.deepEqual(codexPermissionParams('ACT', 'full'), { sandbox: 'danger-full-access', approvalPolicy: 'never' });
  assert.deepEqual(codexPermissionParams('ACT', 'accept-edits'), { sandbox: 'workspace-write', approvalPolicy: 'on-request' });
  assert.deepEqual(codexPermissionParams('ACT', 'ask'), { sandbox: 'workspace-write', approvalPolicy: 'on-request' });
  for (const [mode, act, sandbox, policy] of [
    ['ACT', 'full', 'danger-full-access', 'never'],
    ['ACT', 'accept-edits', 'workspace-write', 'on-request'],
    ['READ', 'full', 'read-only', 'never'],
  ]) {
    const { start, driver } = await openTurn({ mode, actPermission: act });
    assert.equal(start.params.sandbox, sandbox, `${mode}/${act} sandbox`);
    assert.equal(start.params.approvalPolicy, policy, `${mode}/${act} approvalPolicy`);
    await driver.close?.();
  }
});

test('Codex permission requests are answered in Codex\'s words, with the id Codex sent', async () => {
  const cases = [
    ['item/commandExecution/requestApproval', 'approve', { decision: 'accept' }],
    ['item/commandExecution/requestApproval', 'deny', { decision: 'decline' }],
    ['item/fileChange/requestApproval', 'approve', { decision: 'accept' }],
    ['execCommandApproval', 'approve', { decision: 'approved' }],
    ['applyPatchApproval', 'deny', { decision: 'denied' }],
    ['mcpServer/elicitation/request', 'approve', { action: 'accept', content: {} }],
    ['mcpServer/elicitation/request', 'deny', { action: 'decline', content: null }],
  ];
  for (const [method, decision, expected] of cases) {
    assert.deepEqual(codexApprovalResult(method, decision === 'approve'), expected, `${method} ${decision}`);
    const { codex, driver, events } = await openTurn({ mode: 'ACT', actPermission: 'accept-edits' });
    codex.say({ id: 41, method, params: { threadId, turnId: 'turn-1', itemId: 'i1', command: 'touch x', reason: 'needs write' } });
    await settle();
    const ask = events.find((e) => e.type === 'approval_request');
    assert.ok(ask, `${method} becomes an approval_request`);
    assert.equal(ask.approvalId, '41');
    await driver.answerApproval(ask.approvalId, decision);
    await settle();
    const answer = codex.sent.at(-1);
    assert.strictEqual(answer.id, 41, 'the answer carries the numeric id Codex sent');
    assert.deepEqual(answer.result, expected);
    await driver.close?.();
  }
});

test('a request this client has no screen for is answered at once, so the turn never waits for a person', async () => {
  const { codex, driver, events } = await openTurn({ mode: 'ACT', actPermission: 'full' });
  codex.say({ id: 51, method: 'item/tool/requestUserInput', params: { threadId, turnId: 'turn-1', questions: [] } });
  codex.say({ id: 52, method: 'item/tool/call', params: { threadId, turnId: 'turn-1', tool: 'x', arguments: {} } });
  codex.say({ id: 53, method: 'account/chatgptAuthTokens/refresh', params: {} });
  await settle();
  const byId = new Map(codex.sent.filter((m) => m.id !== undefined && !m.method).map((m) => [m.id, m]));
  assert.equal(byId.get(51)?.error?.code, -32601);
  assert.deepEqual(byId.get(52)?.result, { contentItems: [], success: false });
  assert.equal(byId.get(53)?.error?.code, -32601);
  assert.equal(events.filter((e) => e.type === 'approval_request').length, 0);
  await driver.close?.();
});

test('Codex token usage comes from tokenUsage total/last, counted from where the thread stood before this run', async () => {
  const { codex, driver, events } = await openTurn({ mode: 'ACT', actPermission: 'full' });
  codex.say({ method: 'turn/started', params: { threadId, turn: { id: 'turn-1' } } });
  // The thread already had a turn: total includes it, last is this run's first request.
  codex.say({ method: 'thread/tokenUsage/updated', params: { threadId, turnId: 'turn-1', tokenUsage: {
    total: { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 50, reasoningOutputTokens: 0, totalTokens: 1050 },
    last: { inputTokens: 300, cachedInputTokens: 100, outputTokens: 20, reasoningOutputTokens: 0, totalTokens: 320 },
  } } });
  codex.say({ method: 'thread/tokenUsage/updated', params: { threadId, turnId: 'turn-1', tokenUsage: {
    total: { inputTokens: 1500, cachedInputTokens: 300, outputTokens: 90, reasoningOutputTokens: 0, totalTokens: 1590 },
    last: { inputTokens: 500, cachedInputTokens: 100, outputTokens: 40, reasoningOutputTokens: 0, totalTokens: 540 },
  } } });
  // A repeated notice of the same totals must not count twice.
  codex.say({ method: 'thread/tokenUsage/updated', params: { threadId, turnId: 'turn-1', tokenUsage: {
    total: { inputTokens: 1500, cachedInputTokens: 300, outputTokens: 90, reasoningOutputTokens: 0, totalTokens: 1590 },
    last: { inputTokens: 500, cachedInputTokens: 100, outputTokens: 40, reasoningOutputTokens: 0, totalTokens: 540 },
  } } });
  await settle();
  assert.equal(events.find((e) => e.type === 'turn_accepted')?.turnId, 'turn-1');
  // Before this run: input 700 (cached 100), output 30. Now: input 1500 (cached 300), output 90.
  assert.deepEqual(driver.getUsage(), { inputTokens: 600, outputTokens: 60, cachedTokens: 200 });
  await driver.close?.();
});
