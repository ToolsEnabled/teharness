// Codex reasoning summaries (server/lib/engine-drivers.mjs). Without turn/start `summary`, GPT-6.x leads stream an empty
// reasoning item and show nothing while they think. The message shapes below are the ones a real GPT-6.2 Sol turn sent
// with summary "auto" (Codex 0.173, 2026-12-02): summaryPartAdded, summaryTextDelta, then the completed reasoning item.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFixtureChild } from './fixture-cli-child.mjs';
import { createCliDriver, parseCodexRpcMessage } from '../server/lib/engine-drivers.mjs';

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

async function openTurn(opts = {}) {
  const codex = fakeCodex();
  const driver = createCliDriver('codex', { cwd: process.cwd(), spawnImpl: () => codex.proc, ...opts });
  const events = [];
  driver.onEvent((e) => events.push(e));
  const opening = driver.startThread({});
  await settle();
  codex.say({ id: codex.sent[0].id, result: {} });
  await settle();
  const start = codex.sent.at(-1);
  codex.say({ id: start.id, result: { thread: { id: 'th-1' } } });
  await opening;
  const sending = driver.sendTurn('hello');
  await settle();
  const turn = codex.sent.at(-1);
  assert.equal(turn.method, 'turn/start');
  codex.say({ id: turn.id, result: { turn: { id: 'turn-1', status: 'inProgress' } } });
  await sending;
  return { codex, driver, events, turn };
}

const reasoning = (id, summary = []) => ({ id, type: 'reasoning', summary, content: [] });
const thinkingText = (events) => events.filter((e) => e.type === 'thinking').map((e) => e.text).join('');

test('turn/start asks Codex for reasoning summaries ("auto" by default, "none" turns them off)', async () => {
  assert.equal((await openTurn()).turn.params.summary, 'auto');
  assert.equal((await openTurn({ reasoningSummary: 'detailed' })).turn.params.summary, 'detailed');
  assert.equal((await openTurn({ reasoningSummary: 'none' })).turn.params.summary, 'none');
  assert.equal((await openTurn({ reasoningSummary: 'loud' })).turn.params.summary, 'auto', 'an unknown value falls back to auto');
});

test('streamed summaries become thinking once, with each part and each later reasoning item as its own paragraph', async () => {
  const { codex, events } = await openTurn();
  const n = (method, params) => codex.say({ method, params: { threadId: 'th-1', turnId: 'turn-1', ...params } });
  codex.say({ method: 'turn/started', params: { threadId: 'th-1', turn: { id: 'turn-1' } } });
  n('item/started', { item: reasoning('rs_1') });
  n('item/reasoning/summaryPartAdded', { itemId: 'rs_1', summaryIndex: 0 });
  n('item/reasoning/summaryTextDelta', { itemId: 'rs_1', summaryIndex: 0, delta: '**Verifying the number list**' });
  n('item/reasoning/summaryPartAdded', { itemId: 'rs_1', summaryIndex: 1 });
  n('item/reasoning/summaryTextDelta', { itemId: 'rs_1', summaryIndex: 1, delta: 'Checking 33, 34 and 35.' });
  n('item/completed', { item: reasoning('rs_1', ['**Verifying the number list**', 'Checking 33, 34 and 35.']) });
  n('item/started', { item: reasoning('rs_2') });
  n('item/reasoning/summaryPartAdded', { itemId: 'rs_2', summaryIndex: 0 });
  n('item/reasoning/summaryTextDelta', { itemId: 'rs_2', summaryIndex: 0, delta: '**Writing the answer**' });
  n('item/completed', { item: reasoning('rs_2', ['**Writing the answer**']) });
  n('item/completed', { item: reasoning('rs_3', ['**Only on completion**']) }); // no deltas were seen for this one
  await settle();
  assert.equal(thinkingText(events),
    '**Verifying the number list**\n\nChecking 33, 34 and 35.\n\n**Writing the answer**\n\n**Only on completion**');

  // A new turn starts without a leading paragraph break.
  codex.say({ method: 'turn/started', params: { threadId: 'th-1', turn: { id: 'turn-2' } } });
  n('item/reasoning/summaryPartAdded', { itemId: 'rs_9', summaryIndex: 0 });
  n('item/reasoning/summaryTextDelta', { itemId: 'rs_9', summaryIndex: 0, delta: '**Next**' });
  await settle();
  assert.ok(thinkingText(events).endsWith('**Only on completion****Next**'), 'no separator before the first summary of a turn');
});

test('the stateless parser is unchanged: deltas are thinking, a completed reasoning item adds nothing', () => {
  assert.deepEqual(parseCodexRpcMessage({ method: 'item/reasoning/summaryTextDelta', params: { itemId: 'r', delta: 'x' } }),
    [{ type: 'thinking', text: 'x', itemId: 'r' }]);
  assert.deepEqual(parseCodexRpcMessage({ method: 'item/reasoning/summaryPartAdded', params: { itemId: 'r', summaryIndex: 1 } }), []);
  assert.deepEqual(parseCodexRpcMessage({ method: 'item/completed', params: { item: reasoning('r', ['x']) } }), []);
});
