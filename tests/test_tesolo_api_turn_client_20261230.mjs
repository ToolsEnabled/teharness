// End-to-end test: Node client -> Python tesolo_api_turn_service -> fake OpenAI API
// server, with tools executed through the real tesolo-mcp-server.mjs.
// Run: node --test tests/test_tesolo_api_turn_client_20261230.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTesoloApiTurn } from '../server/lib/tesolo-api-turn.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function sseFrame(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

test('python API turn reads a file through the MCP server and answers', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'tesolo-api-turn-'));
  fs.writeFileSync(path.join(ws, 'note.txt'), 'alpha-beta-gamma\n');
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      requests.push(JSON.parse(body));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (requests.length === 1) {
        sseFrame(res, {
          choices: [{
            delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read_file', arguments: '{"path":"note.txt"}' } }] },
            finish_reason: null,
          }],
        });
        sseFrame(res, { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 40, completion_tokens: 8 } });
      } else {
        sseFrame(res, { choices: [{ delta: { content: 'Read it.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 60, completion_tokens: 3 } });
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const res = await runTesoloApiTurn({
      protocol: 'openai',
      baseUrl: `http://127.0.0.1:${port}`,
      apiKey: 'test-key',
      model: 'fake-model',
      prompt: 'Read note.txt',
      systemPrompt: 'You are a test lead.',
      cwd: ws,
      runtimeRoot: ROOT,
      maxSteps: 8,
      maxTokens: 1024,
      mcpSpec: {
        command: process.execPath,
        args: [path.join(ROOT, 'server', 'lib', 'tesolo-mcp-server.mjs'), '--cwd', ws, '--mode', 'READ'],
        env: {},
        timeout: 60,
      },
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.text, 'Read it.');
    assert.equal(res.steps, 2);
    assert.equal(res.toolCalls.length, 1);
    assert.equal(res.toolCalls[0].name, 'read_file');
    assert.equal(res.usage.inputTokens, 100);
    assert.equal(res.usage.outputTokens, 11);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].messages[requests[1].messages.length - 1].role, 'tool');
  } finally {
    server.close();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
