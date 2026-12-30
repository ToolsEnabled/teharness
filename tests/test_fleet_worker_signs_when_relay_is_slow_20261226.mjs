#!/usr/bin/env node
/**
 * A local GPU worker signs its questions also when the relay is slow to take its key.
 * 2026-12-26: when about 100 workers started at once, the relay needed more than 2 seconds for some keys. Those workers
 * then counted signing as "not supported", sent unsigned questions, and a strict relay refused them (HTTP 403).
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { createModelApiTransport } = require(path.join(ROOT, 'server/vendor/fleet/runtime/src/lib/agent-engine/model-api-transport.js'));

// A strict relay: a question without a signature is refused. `onKey(n, res)` answers the n-th key.
async function relay(t, onKey) {
  const seen = { keys: 0, signed: 0, unsigned: 0 };
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url === '/v1/auth/session') { seen.keys += 1; onKey(seen.keys, res); return; }
      const signed = Boolean(req.headers['x-te-prompt-auth']);
      seen[signed ? 'signed' : 'unsigned'] += 1;
      res.writeHead(signed || seen.lenient ? 200 : 403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'c', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const transport = createModelApiTransport({ endpoint: `http://127.0.0.1:${server.address().port}/v1/chat/completions`, model: 'm', env: {}, tokenParameter: 'max_tokens', maxOutputTokens: 64 });
  t.after(() => transport.close());
  return { seen, ask: text => transport.chat({ model: 'm', messages: [{ role: 'user', content: text }] }) };
}
const accept = res => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); };

test('a key that is taken after three seconds still signs the first question', { timeout: 30_000 }, async t => {
  const { seen, ask } = await relay(t, (_n, res) => setTimeout(() => accept(res), 3000));
  await ask('first'); await ask('second');
  assert.deepEqual(seen, { keys: 1, signed: 2, unsigned: 0 });
});

test('a busy answer or a dropped connection is asked again', { timeout: 30_000 }, async t => {
  const { seen, ask } = await relay(t, (n, res) => n === 1 ? res.destroy() : n === 2 ? (res.writeHead(503), res.end()) : accept(res));
  await ask('first'); await ask('second');
  assert.deepEqual(seen, { keys: 3, signed: 2, unsigned: 0 });
});

test('a server without the route is asked once and used without signatures', { timeout: 30_000 }, async t => {
  const { seen, ask } = await relay(t, (_n, res) => { res.writeHead(404); res.end(); });
  seen.lenient = true;
  await ask('first'); await ask('second');
  assert.deepEqual([seen.keys, seen.signed, seen.unsigned], [1, 0, 2]);
});
