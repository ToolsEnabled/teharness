#!/usr/bin/env node
/**
 * A local GPU worker survives several short interruptions of the relay during one long question.
 * 2026-12-26: the relay to a rented card was ended four times in three minutes and came back after 3 to 12 seconds each
 * time. The five tries of a waiting question were counted over all interruptions, so 128 workers failed at the fourth.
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

// The first `drops` connections end without an answer after `holdMs`; later ones are answered.
async function ask(t, drops, holdMs) {
  let questions = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (++questions <= drops) { setTimeout(() => res.destroy(), holdMs); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'c', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const transport = createModelApiTransport({ endpoint: `http://127.0.0.1:${server.address().port}/v1/chat/completions`, model: 'm', env: {}, promptAuth: false,
    tokenParameter: 'max_tokens', maxOutputTokens: 64 }, { loopbackHeldMs: 60 });
  t.after(() => transport.close());
  const result = await transport.chat({ model: 'm', messages: [{ role: 'user', content: 'x' }] }).then(() => 'answered', error => error.code);
  return { result, questions };
}

test('seven interruptions of connections that had held are all survived', { timeout: 120_000 }, async t => {
  assert.deepEqual(await ask(t, 7, 120), { result: 'answered', questions: 8 });
});

test('a relay that never comes back still ends the question after five tries', { timeout: 120_000 }, async t => {
  assert.deepEqual(await ask(t, 100, 0), { result: 'MODEL_API_UNAVAILABLE', questions: 6 });
});
