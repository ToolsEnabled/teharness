import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { serveTeciMcp } from '../server/lib/teci-mcp.mjs';
import { collectSafeWorkspaceFiles } from '../server/lib/teci-workspace-assist.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { healthyResources } from './fixture-resources.mjs';

test('collectSafeWorkspaceFiles skips secrets/env/keys and scrubs secret patterns', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teci-ws-'));
  try {
    fs.writeFileSync(path.join(dir, 'app.mjs'), 'export function main() { return 1; }\n');
    fs.writeFileSync(path.join(dir, 'util.py'), 'def helper(x): return x + 1\n');
    const syntheticKey = ['sk', '1234567890abcdef1234567890'].join('-');
    const syntheticPem = ['-----BEGIN ', 'PRIVATE KEY-----'].join('');
    fs.writeFileSync(path.join(dir, '.env'), `OPENAI_API_KEY=${syntheticKey}\n`);
    fs.writeFileSync(path.join(dir, 'secrets.json'), '{"password":"nope"}\n');
    fs.writeFileSync(path.join(dir, 'server.pem'), `${syntheticPem}\n`);
    const res = collectSafeWorkspaceFiles(dir);
    const keys = Object.keys(res.files).sort();
    assert.deepEqual(keys, ['app.mjs', 'util.py']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Live E2E: native teci MCP server, /api/teci/mcp-call, and automatic Quota-Saver pre-turn workspace localization work against real toolsenabled.ai', async (t) => {
  if (process.env.TEHARNESS_DISABLE_REMOTE_PROBES === '1' || !process.env.TECI_API_KEY) {
    t.skip('Live toolsenabled.ai TECI probe skipped when TEHARNESS_DISABLE_REMOTE_PROBES=1');
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teci-mcp-e2e-'));
  const wsDir = path.join(dir, 'repo');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'fx-contract.mjs'), 'export function preflightContract(c) { return detectHighStakes(c); }\n');
  fs.writeFileSync(path.join(wsDir, 'theme.css'), 'body { color: #fff; background: #000; }\n');
  fs.writeFileSync(path.join(wsDir, 'calc.py'), 'def add_nums(a, b):\n    return a + b\n');

  const capturedPrompts = [];
  const spawnImpl = (program, args, opts) => {
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.exitCode = null;
    proc.kill = () => { if (proc.exitCode === null) { proc.exitCode = 0; proc.emit('exit', 0, null); } };
    let stdinBuf = '';
    proc.stdin.on('data', (c) => { stdinBuf += String(c); });
    const promptArg = args.find((a) => typeof a === 'string' && (a.includes('teci-context-map') || a.includes('preflightContract') || a.includes('Deploy')));
    if (promptArg) capturedPrompts.push(promptArg);
    setTimeout(() => {
      if (stdinBuf) capturedPrompts.push(stdinBuf);
      if (proc.exitCode === null) {
        proc.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'Done inspecting.' }) + '\n');
        proc.exitCode = 0;
        proc.emit('exit', 0, null);
      }
    }, 30);
    return proc;
  };

  const hub = createHarnessServer({
    port: 0,
    host: '127.0.0.1',
    stateDir: path.join(dir, 'state'),
    execMode: 'live-cli',
    teciApiEnabled: true,
    apiUrl: 'https://toolsenabled.ai/api/v1/teci',
    localLlmUrl: 'http://127.0.0.1:9',
    readResources: healthyResources,
    probeVersionsOnStart: false,
    detectCliOnPath: (bin) => ({ bin, installed: true, location: '/usr/bin/env' }),
    spawnImpl,
  });
  t.after(async () => {
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const { url } = await hub.listen();
  const reqJson = async (p, method = 'GET', body = null) => {
    const r = await fetch(`${url}${p}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, json: await r.json() };
  };

  // Switch t(x) to Quota Saver
  await reqJson('/api/tx', 'POST', { preset: 'saver' });
  const leadRes = await reqJson('/api/leads', 'POST', { name: 'Coding Lead', provider: 'claude', workspace: wsDir });
  const leadId = leadRes.json.lead.id;

  // 1. Test native `teci` MCP JSON-RPC stdio server calling REAL toolsenabled.ai through hub!
  const inp = new PassThrough();
  const out = new PassThrough();
  const lines = [];
  let buf = '';
  out.on('data', (c) => {
    buf += String(c);
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const ln = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (ln) lines.push(JSON.parse(ln));
    }
  });
  const mcpDone = serveTeciMcp({ hubUrl: url, leadId, defaultCwd: wsDir, input: inp, output: out });
  inp.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
  inp.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
  inp.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'teci_localize_context', arguments: { query: 'find preflightContract high stakes' } } }) + '\n');
  inp.write(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'teci_inspect_code', arguments: { file_path: 'calc.py' } } }) + '\n');
  inp.write(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'teci_eval_exact', arguments: { query: 'Compare semver 2.1.0 vs 2.1.10' } } }) + '\n');
  inp.write(JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'teci_lint_config', arguments: { kind: 'dockerfile', content: 'FROM ubuntu:latest\nRUN echo ok\n' } } }) + '\n');
  inp.write(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'teci_route_effort', arguments: { prompt: 'Lint this Dockerfile and check for latest tags' } } }) + '\n');
  for (let i = 0; i < 120 && lines.length < 7; i += 1) await delay(50);
  inp.end();
  await mcpDone;

  const byId = Object.fromEntries(lines.map((m) => [m.id, m]));
  assert.equal(byId[2].result.tools.length, 10);
  assert.equal(byId[3].result.isError, false, JSON.stringify(byId[3]));
  assert.match(byId[3].result.content[0].text, /context_chunk_retriever_v32/);
  assert.equal(byId[4].result.isError, false, JSON.stringify(byId[4]));
  assert.match(byId[4].result.content[0].text, /add_nums/);
  assert.equal(byId[5].result.content[0].text, '2.1.0 < 2.1.10');
  assert.equal(byId[6].result.isError, false, JSON.stringify(byId[6]));
  assert.match(byId[6].result.content[0].text, /"issues"/);
  assert.equal(byId[7].result.isError, false, JSON.stringify(byId[7]));
  assert.match(byId[7].result.content[0].text, /teci\.route_effort\.v1/);

  // 2. Test high-stakes refusal on /api/teci/mcp-call (fail-closed!)
  const hs = await reqJson('/api/teci/mcp-call', 'POST', { tool: 'teci_eval_exact', objective: 'Deploy production billing secrets' });
  assert.equal(hs.status, 422);
  assert.equal(hs.json.escalateFrontier, true);

  // 3. Test automatic Quota-Saver pre-turn repo context localization on a REAL coding prompt!
  const msg = await reqJson(`/api/leads/${leadId}/message`, 'POST', {
    text: 'Check how preflightContract works in this repo and explain any edge cases.',
    mode: 'ACT',
  });
  assert.equal(msg.status, 200);
  for (let i = 0; i < 80; i += 1) {
    const st = (await reqJson('/api/state')).json;
    const ld = st.leads.find((l) => l.id === leadId);
    if (ld.status === 'ready') break;
    await delay(50);
  }

  // Verify <teci-context-map> was injected into the lead's CLI prompt AND real metrics updated!
  assert.ok(capturedPrompts.some((p) => p.includes('<teci-context-map') && p.includes('fx-contract.mjs')), `Expected <teci-context-map> in CLI prompt, got: ${capturedPrompts.join(' | ')}`);
  const finalState = (await reqJson('/api/state')).json;
  const m = finalState.offloadPolicy.metrics;
  assert.ok(m.offloadedContracts >= 4, `expected >=4 offloadedContracts (3 MCP + 1 pre-turn), got ${m.offloadedContracts}`);
  assert.ok(m.liveTeciHits >= 4);
  assert.ok(m.avgApiLatencyMs > 0 && m.avgApiLatencyMs < 3000, `avgApiLatencyMs=${m.avgApiLatencyMs}`);
  assert.ok(finalState.savings.apiTokensIn + finalState.savings.apiTokensOut > 0);
  console.log('LIVE MCP + PRE-LOCALIZE METRICS:', JSON.stringify({
    offloadedContracts: m.offloadedContracts,
    totalContracts: m.totalContracts,
    offloadPct: m.offloadPct,
    liveTeciHits: m.liveTeciHits,
    avgApiLatencyMs: m.avgApiLatencyMs,
    teciTokens: m.teciTokensIn + m.teciTokensOut,
    quotaMultiplierX: m.quotaMultiplierX,
  }));
});
