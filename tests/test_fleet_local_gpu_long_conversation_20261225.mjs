import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { isContextLengthExceededError } from '../server/lib/tesolo-agent.mjs';

// A Fleet worker on a local GPU reads files until its conversation no longer fits one place of the model server. It has
// to clear its oldest tool results and go on; before 2026-12-25 it stopped with "HTTP 502" and lost its work.
const require = createRequire(import.meta.url);
const ENGINE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../server/vendor/fleet/runtime/src/lib/agent-engine');
const { createModelApiTransport } = require(path.join(ENGINE, 'model-api-transport.js'));
const { LocalNodeAdapter } = require(path.join(ENGINE, 'local-node-adapter.js'));

const TOOL = { name: 'read_file', description: 'Read', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } };

async function modelServer(t, { limit, files, onSize = () => {}, refuse, answer }) {
  let id = 0;
  const seen = [], toolNames = new Set();
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (!req.url.endsWith('/chat/completions')) { send(404, {}); return; }
      const body = JSON.parse(raw);
      for (const tool of body.tools || []) toolNames.add(tool.function.name);
      const size = JSON.stringify(body.messages).length;
      onSize(size);
      if (size > limit) { seen.push('refused'); send(refuse.status, refuse.body); return; }
      const read = body.messages.filter(m => m.role === 'tool').length;
      seen.push(read);
      const reply = answer?.(body, read);
      const message = reply?.message || (read < files
        ? { role: 'assistant', content: `Note ${read}`, tool_calls: [{ id: `call_${id += 1}`, type: 'function', function: { name: body.tools[0].function.name, arguments: JSON.stringify({ path: `f${read}` }) } }] }
        : { role: 'assistant', content: 'All files read.' });
      send(200, { id: 'c', object: 'chat.completion', choices: [{ index: 0, message, finish_reason: reply?.finish || (message.tool_calls ? 'tool_calls' : 'stop') }],
        usage: { prompt_tokens: Math.ceil(size / 4), completion_tokens: 10, total_tokens: Math.ceil(size / 4) + 10 } });
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  return { endpoint: `http://127.0.0.1:${server.address().port}/v1/chat/completions`, seen, toolNames };
}

async function work(endpoint, text) {
  const transport = createModelApiTransport({ endpoint, model: 'm', env: {}, tokenParameter: 'max_tokens', maxOutputTokens: 24576 });
  const calls = [], events = [];
  const adapter = new LocalNodeAdapter({ transport, model: 'm', limits: { maxOutputTokens: 24576 }, requireToolCall: false,
    tools: { list: () => [TOOL], call: async (name, args) => { calls.push(args.path); return { text: `${args.path} ` + 'x'.repeat(20_000) }; } } });
  adapter.onEvent?.(e => events.push(e));
  const thread = await adapter.startThread({ cwd: '/tmp' });
  const threadId = thread.threadId || thread.id || thread;
  const result = await adapter.sendTurn({ threadId, text });
  await adapter.close?.();
  return { result, calls, events };
}

for (const [name, refuse] of [
  ['its own words under HTTP 502', { status: 502, body: { error: 'upstream_error: Backend HTTP 500: {"error": {"message": "prompt empty or exceeds max_ctx_per_slot"}}' } }],
  ['the llama.cpp words under HTTP 400', { status: 400, body: { error: { type: 'exceed_context_size_error', message: 'the request exceeds the available context size, try increasing it' } } }],
  ['tesolo-glimmer-server context/pool overflow under HTTP 500', { status: 500, body: { error: { message: 'prompt empty or longer than context/pool', type: 'invalid_request_error' } } }],
]) {
  test(`a worker whose conversation is too long clears old results and finishes: ${name}`, { timeout: 90_000 }, async (t) => {
    const server = await modelServer(t, { limit: 90_000, files: 12, refuse });
    const { calls } = await work(server.endpoint, 'Read twelve files. TASK-MARK');
    assert.equal(calls.length, 12, 'no file is read twice and none is skipped');
    assert.ok(server.seen.filter(x => x === 'refused').length >= 1 && server.seen.filter(x => x === 'refused').length <= 6, JSON.stringify(server.seen));
    assert.equal(server.seen.at(-1), 12);
    assert.deepEqual([...server.toolNames], ['read_file'], 'a local model sees the own name of a tool');
  });
}

test('the task and the notes of the worker stay when old results are cleared', { timeout: 90_000 }, async (t) => {
  let last = null;
  const server = await modelServer(t, { limit: 90_000, files: 12, refuse: { status: 500, body: { error: { message: 'prompt empty or exceeds max_ctx_per_slot' } } }, answer: (body) => { last = body.messages; return null; } });
  await work(server.endpoint, 'Read twelve files. TASK-MARK');
  const all = JSON.stringify(last);
  assert.ok(all.includes('TASK-MARK'));
  for (let i = 0; i < 12; i += 1) assert.ok(all.includes(`Note ${i}`), `Note ${i}`);
  assert.ok(all.includes('Earlier tool result removed to make room'));
});

test('a reply cut off for lack of room is asked again with a shorter conversation', { timeout: 90_000 }, async (t) => {
  let cut = 0;
  const server = await modelServer(t, { limit: 1e9, files: 6, refuse: null, answer: (body, read) => (read === 5 && JSON.stringify(body.messages).length > 90_000
    ? (cut += 1, { message: { role: 'assistant', content: 'half a' }, finish: 'length' }) : null) });
  const { calls } = await work(server.endpoint, 'Read six files.');
  assert.equal(cut, 1);
  assert.equal(calls.length, 6);
});

test('isContextLengthExceededError matches tesolo-glimmer-server HTTP 500/502 context/pool overflows without matching generic 500s', () => {
  assert.equal(isContextLengthExceededError(500, '{"error":{"message":"prompt empty or longer than context/pool","type":"invalid_request_error"}}'), true);
  assert.equal(isContextLengthExceededError(502, 'upstream_error: Backend HTTP 500: {"error":{"message":"prompt empty or exceeds max_ctx_per_slot"}}'), true);
  assert.equal(isContextLengthExceededError(500, 'Internal Server Error'), false);
  assert.equal(isContextLengthExceededError(502, 'Bad Gateway'), false);
});
