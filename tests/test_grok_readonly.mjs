import assert from 'node:assert/strict';
import test from 'node:test';
import { createFixtureChild } from './fixture-cli-child.mjs';

import { createCliDriver } from '../server/lib/engine-drivers.mjs';

test('Grok read-only lead: a request to leave plan mode is declined and the turn ends', async () => {
  const proc = createFixtureChild();
  const sent = [];
  let buf = '';
  proc.stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) { sent.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); }
  });
  const say = (obj) => proc.stdout.write(`${JSON.stringify(obj)}\n`);
  const settle = async () => { for (let i = 0; i < 4; i += 1) await new Promise((r) => setImmediate(r)); };

  const driver = createCliDriver('grok', { cwd: process.cwd(), mode: 'READ', spawnImpl: () => proc });
  const events = [];
  driver.onEvent((e) => events.push(e));
  await driver.startThread({});
  await driver.sendTurn('create a file');
  await settle();
  say({ jsonrpc: '2.0', id: sent[0].id, result: {} });
  await settle();
  say({ jsonrpc: '2.0', id: sent[1].id, result: { sessionId: 's-1' } });
  await settle();
  say({ jsonrpc: '2.0', id: 0, method: '_x.ai/exit_plan_mode', params: { sessionId: 's-1', planContent: 'write one file' } });
  await settle();
  assert.deepEqual(sent[3], { jsonrpc: '2.0', id: 0, error: { code: -32601, message: 'Not supported by this client' } });
  say({ jsonrpc: '2.0', id: sent[2].id, result: { stopReason: 'cancelled' } });
  await settle();
  const end = events.find((e) => e.type === 'turn_completed');
  assert.equal(end.status, 'completed');
  assert.match(events.filter((e) => e.type === 'assistant_text_delta').map((e) => e.text).join(''), /read-only/);
});
