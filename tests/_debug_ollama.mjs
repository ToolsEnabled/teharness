import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runTesoloApiTurn } from '../server/lib/tesolo-api-turn.mjs';

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbg-ollama-'));
fs.writeFileSync(path.join(workDir, 'info.txt'), 'BYO_LOCAL_OK\n', 'utf8');
let step = 0;
const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  step += 1;
  console.log('REQ', step, 'messages:', body.messages?.map((m) => m.role).join(','));
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  if (step === 1) {
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'ol_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"info.txt"}' } }] }, finish_reason: 'tool_calls' }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 10 } })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }
  const toolMsg = body.messages[body.messages.length - 1];
  console.log('LAST MSG:', JSON.stringify(toolMsg).slice(0, 400));
  res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `Ollama saw: ${String(toolMsg.content || '').includes('BYO_LOCAL_OK')}` }, finish_reason: 'stop' }] })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/v1`;
const ROOT = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const res = await runTesoloApiTurn({
  protocol: 'openai', baseUrl: url, apiKey: 'k', model: 'local-coder',
  prompt: 'Check info.txt', cwd: workDir, runtimeRoot: ROOT, toolsEnabled: true,
  mcpSpec: { command: process.execPath, args: [path.join(ROOT, 'server', 'lib', 'tesolo-mcp-server.mjs'), '--cwd', workDir, '--mode', 'ACT'], env: {}, timeout: 60 },
  onToolCall: (v) => console.log('TOOLCALL', JSON.stringify(v)),
  onToolResult: (v) => console.log('TOOLRESULT', JSON.stringify(v).slice(0, 500)),
});
console.log('RESULT', JSON.stringify(res).slice(0, 600));
server.close();
