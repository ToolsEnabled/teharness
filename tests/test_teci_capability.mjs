// /api/teci/mcp-call spends the owner's TECI credit. A lead's TECI tool server presents that lead's capability
// (TEHARNESS_TECI_TOKEN in its private MCP catalog entry); without it, or with another lead's, the hub refuses.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { createFleetHubBridge } from '../server/lib/fleet-hub-bridge.mjs';
import { readOperatorToken, teciCapabilityToken, TECI_TOKEN_ENV } from '../server/lib/operator-auth.mjs';
import { serveTeciMcp } from '../server/lib/teci-mcp.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';

test('the lead MCP catalog carries the lead capability in a private file', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-teci-cat-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bridge = createFleetHubBridge({ stateDir: dir, enabled: false });
  const capability = `thteci_${'K'.repeat(43)}`;
  const cat = bridge.ensureLeadMcpCatalog({ leadId: 'lead-1', provider: 'claude', cwd: dir, mode: 'ACT', teciApiEnabled: true, teciHubUrl: 'http://127.0.0.1:45999', teciToken: capability });
  const servers = JSON.parse(fs.readFileSync(cat.catalogPath, 'utf8')).mcpServers || JSON.parse(fs.readFileSync(cat.catalogPath, 'utf8'));
  const teci = servers.teci || Object.values(servers).find((row) => row?.env?.TEHARNESS_TECI_CWD);
  assert.ok(teci, 'teci server entry present');
  assert.ok(teci.env[TECI_TOKEN_ENV] === capability, 'capability in the teci entry');
  assert.equal(teci.env.TEHARNESS_LEAD_ID, 'lead-1');
  if (process.platform !== 'win32') assert.equal(fs.statSync(cat.catalogPath).mode & 0o077, 0, 'catalog not readable by others');
  const without = bridge.ensureLeadMcpCatalog({ leadId: 'lead-2', provider: 'claude', cwd: dir, mode: 'ACT', teciApiEnabled: true, teciHubUrl: 'http://127.0.0.1:45999' });
  const raw = fs.readFileSync(without.catalogPath, 'utf8');
  assert.equal(raw.includes(TECI_TOKEN_ENV), false);
});

async function callTool({ url, leadId, teciToken }) {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = [];
  let buf = '';
  output.on('data', (chunk) => {
    buf += String(chunk);
    let at;
    while ((at = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, at).trim();
      buf = buf.slice(at + 1);
      if (line) lines.push(JSON.parse(line));
    }
  });
  const done = serveTeciMcp({ hubUrl: url, leadId, teciToken, defaultCwd: os.tmpdir(), input, output });
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'teci_eval_exact', arguments: { query: 'Compare semver 2.1.0 vs 2.1.10' } } })}\n`);
  for (let i = 0; i < 200 && lines.length < 1; i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
  input.end();
  await done;
  return lines[0]?.result?.structuredContent;
}

test('the TECI tool server authorizes with its lead capability; others are refused', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-teci-hub-'));
  const hub = createHarnessServer({ host: '127.0.0.1', port: 0, stateDir: path.join(dir, 'state'), operatorAuth: 'required', execMode: 'preview', probeVersionsOnStart: false });
  t.after(async () => { await hub.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const { url } = await hub.listen();
  const token = readOperatorToken(fs.realpathSync(path.join(dir, 'state')));

  process.env[TECI_TOKEN_ENV] = teciCapabilityToken(token, 'lead-a');
  // Hosted TECI is off in a fresh hub: a request that passes sign-in stops at the route's own enablement rule.
  assert.equal((await callTool({ url, leadId: 'lead-a', teciToken: teciCapabilityToken(token, 'lead-a') }))?.error, 'teci_api_not_enabled');
  assert.equal(process.env[TECI_TOKEN_ENV], undefined, 'the server removes the capability from its own environment');
  assert.equal((await callTool({ url, leadId: 'lead-a', teciToken: '' }))?.error, 'teci_capability_required');
  assert.equal((await callTool({ url, leadId: 'lead-a', teciToken: teciCapabilityToken(token, 'lead-b') }))?.error, 'teci_capability_invalid');
  assert.equal((await callTool({ url, leadId: 'lead-a', teciToken: teciCapabilityToken(`thop_${'X'.repeat(43)}`, 'lead-a') }))?.error, 'teci_capability_invalid');
});
