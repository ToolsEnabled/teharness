#!/usr/bin/env node
/**
 * Some model servers write every value of a tool call as text: "start_line":"3" where the tool asks for an integer.
 * The tool gets a number, by its own schema. This holds for TEHarness's own tools and for those of an MCP server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { tempDir } from './fixture-local-lead.mjs';
import { argumentsBySchema } from '../server/lib/tool-arguments.mjs';
import { createMcpToolClient } from '../server/lib/mcp-tool-client.mjs';
import { runTesoloTurn } from '../server/lib/tesolo-agent.mjs';

const table = JSON.parse(fs.readFileSync(new URL('./fixtures/tool-arguments.json', import.meta.url), 'utf8'));

test('a value gets the type of the schema when its text can mean nothing else', () => {
  for (const { from, to } of table.cases) assert.deepEqual(argumentsBySchema(from, table.schema), to, JSON.stringify(from));
  assert.deepEqual(argumentsBySchema({ line: '3' }, undefined), { line: '3' });
});

const answer = (delta, reason) => new Response([{ choices: [{ index: 0, delta, finish_reason: null }] },
  { choices: [{ index: 0, delta: {}, finish_reason: reason }] }].map((row) => `data: ${JSON.stringify(row)}\n\n`).join('') + 'data: [DONE]\n\n',
{ status: 200, headers: { 'content-type': 'text/event-stream' } });

test('a tool of an MCP server gets numbers, also through mcp_call_tool', async (t) => {
  const dir = tempDir(t, 'args');
  const got = path.join(dir, 'got.jsonl');
  const program = path.join(dir, 'notes.mjs');
  fs.writeFileSync(program, `import fs from 'node:fs'; import readline from 'node:readline';
const tool = { name: 'read_note', description: 'Reads', inputSchema: ${JSON.stringify(table.schema)} };
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === 'tools/call') fs.appendFileSync(${JSON.stringify(got)}, JSON.stringify(params.arguments) + '\\n');
  const result = method === 'initialize' ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'notes', version: '1' } }
    : method === 'tools/list' ? { tools: [tool] } : { content: [{ type: 'text', text: 'read' }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
});`);
  const config = path.join(dir, 'mcp.json');
  fs.writeFileSync(config, JSON.stringify({ mcpServers: { notes: { command: process.execPath, args: [program] } } }));
  const mcpClientImpl = createMcpToolClient({ mcpConfigFile: config, cwd: dir });
  t.after(() => mcpClientImpl.close());
  let calls = 0;
  const seen = [];
  const res = await runTesoloTurn({
    protocol: 'openai', baseUrl: 'http://127.0.0.1:9/v1', model: 'm', prompt: 'Read it.', cwd: dir,
    mcpClientImpl,
    onToolResult: (row) => seen.push(row),
    fetchImpl: async () => {
      calls += 1;
      if (calls > 1) return answer({ content: 'Done.' }, 'stop');
      const args = { server: 'notes', name: 'read_note', arguments: { line: '3', text: '3', all: 'true' } };
      return answer({ tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'mcp_call_tool', arguments: JSON.stringify(args) } }] }, 'tool_calls');
    },
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(seen[0]?.ok, true, seen[0]?.output);
  assert.deepEqual(JSON.parse(fs.readFileSync(got, 'utf8').trim()), { line: 3, text: '3', all: true });
});

import { createRequire } from 'node:module';
const fleetLocalNodeTools = createRequire(import.meta.url)('../server/vendor/fleet/runtime/src/lib/agent-engine/local-node-tools.js');

test('Fleet local-node-tools coerces stringified integers/booleans by tool schema (matching tool-arguments.json) including host.read_file startByte/endByte', async (t) => {
  for (const { from, to } of table.cases) {
    assert.deepEqual(fleetLocalNodeTools.argumentsBySchema(from, table.schema), to, JSON.stringify(from));
  }
  assert.deepEqual(fleetLocalNodeTools.argumentsBySchema({ startByte: '24000' }, undefined), { startByte: '24000' });

  const dir = tempDir(t, 'fleet-args');
  const got = path.join(dir, 'got.jsonl');
  const program = path.join(dir, 'host-tool-server.mjs');
  const readSchema = {
    type: 'object',
    properties: {
      path: { type: 'string' },
      startByte: { type: 'integer' },
      endByte: { type: 'integer' },
    },
    required: ['path'],
  };
  fs.writeFileSync(program, `import fs from 'node:fs'; import readline from 'node:readline';
const tool = { name: 'host.read_file', description: 'Reads file window', inputSchema: ${JSON.stringify(readSchema)} };
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === 'tools/call') fs.appendFileSync(${JSON.stringify(got)}, JSON.stringify(params.arguments) + '\\n');
  const result = method === 'initialize' ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'host', version: '1' } }
    : method === 'tools/list' ? { tools: [tool] } : { content: [{ type: 'text', text: 'ok' }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
});`);

  const surface = await fleetLocalNodeTools.createToolSurface({
    document: { mcpServers: { host: { command: process.execPath, args: [program] } } },
    cwd: dir,
  }).open();
  t.after(() => surface.close());

  const res = await surface.call('host.read_file', { path: 'OutballTE7.lean', startByte: '24000', endByte: '56000' });
  assert.equal(res.isError, false, res.text);
  assert.deepEqual(JSON.parse(fs.readFileSync(got, 'utf8').trim()), {
    path: 'OutballTE7.lean',
    startByte: 24000,
    endByte: 56000,
  });
});
