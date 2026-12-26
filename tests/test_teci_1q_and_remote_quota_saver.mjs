// TECI 1Q 3-model TE catalog + Remote Connect reverse-MCP teci + Subtask/Digest Quota-Saver attribution tests
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { afterLifo, rmDirResilient } from './helpers/cleanup.mjs';
import { healthyResources } from './fixture-resources.mjs';
import { createTeciApiClient } from '../server/lib/api-client.mjs';
import { isTeciModel, TECI_EFFORTS } from '../server/lib/model-catalog.mjs';
import { readOperatorToken } from '../server/lib/operator-auth.mjs';
import { buildRemoteTurnMcpCatalog } from '../server/lib/remote-turn-knowledge.mjs';
import { ensureIsolatedWorkspaceKnowledge } from '../server/lib/workspace-knowledge.mjs';
import { createHarnessServer, resolveProviderModel } from '../server/teharness-server.mjs';

function tmpdir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-teci1q-'));
  afterLifo(t, () => rmDirResilient(dir));
  return dir;
}

test('TE catalog serves TECI 1 & TE Orch only (teci-1q retired to Qwen Community) and apiClient forwards model cleanly', async (t) => {
  const m1 = resolveProviderModel('teci', 'teci-preview');
  assert.equal(isTeciModel(m1), true);
  assert.equal(m1.id, 'teci-preview');
  assert.equal(m1.label, 'TECI 1');
  assert.deepEqual(m1.efforts, [...TECI_EFFORTS]);

  const seen = [];
  const mockApi = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const json = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      seen.push({ url: req.url, json });
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url.endsWith('/complete')) {
        res.end(JSON.stringify({
          ok: true,
          model: json.model || 'teci-preview',
          output: `answer-${json.model || 'default'}`,
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }));
      } else {
        res.end(JSON.stringify({
          ok: true,
          model: json.model || 'teci-preview',
          offload: true,
          decision: 'offload_teci_api',
          preview_output: `worker-${json.model || 'default'}`,
          usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
        }));
      }
    });
  });
  await new Promise((r) => mockApi.listen(0, '127.0.0.1', r));
  afterLifo(t, () => new Promise((r) => mockApi.close(() => r())));
  const baseUrl = `http://127.0.0.1:${mockApi.address().port}/api/v1/teci`;

  const client = createTeciApiClient({
    getApiUrl: () => baseUrl,
    isTeciApiEnabled: () => true,
  });

  const cRes = await client.complete({
    model: 'teci-1q',
    messages: [{ role: 'user', content: 'Write Python gcd' }],
    effort: 'high',
  });
  assert.equal(cRes.ok, true);
  assert.equal(cRes.model, 'teci-1q');
  assert.equal(cRes.output, 'answer-teci-1q');

  const pRes = await client.requestTeciApi({
    model: 'teci-1q',
    prompt: 'Explain SELECT COUNT(*)',
    effort: 'medium',
  });
  assert.equal(pRes.ok, true);
  assert.equal(pRes.output, 'worker-teci-1q');
  assert.equal(seen[0].json.model, 'teci-1q');
  assert.equal(seen[0].json.effort, 'high');
  assert.equal(seen[1].json.model, 'teci-1q');
});

test('buildRemoteTurnMcpCatalog attaches hub-hosted teci MCP for host workspaces and omits it for isolated workspaces', (t) => {
  const dir = tmpdir(t);
  const cfg = ensureIsolatedWorkspaceKnowledge(path.join(dir, 'kb'), { workspaceName: 'Remote TECI Check' });

  // Host workspace (isolated: false) -> mounts catalog.teci
  const hostBuilt = buildRemoteTurnMcpCatalog({
    knowledgeScope: { isolated: false, configFile: cfg, workspaceId: 'ws-personal', knowledgeScope: 'host' },
    teciCapability: {
      hubUrl: 'http://127.0.0.1:45280',
      leadId: 'lead-1',
      teciToken: 'teci_cap_test',
      teciNodes: 64,
      activationPreset: 'saver',
    },
  });
  assert.equal(hostBuilt.ok, true);
  assert.ok(hostBuilt.catalog.teci, 'expected teci server in remote turn MCP catalog');
  assert.equal(hostBuilt.catalog.teci.env.TEHARNESS_TECI_TOKEN, 'teci_cap_test');
  assert.equal(hostBuilt.catalog.teci.env.TEHARNESS_ACTIVATION_PRESET, 'saver');

  // Isolated workspace -> omits owner teci server
  const isoBuilt = buildRemoteTurnMcpCatalog({
    knowledgeScope: { isolated: true, configFile: cfg, workspaceId: 'ws-fenced', knowledgeScope: 'workspace:ws-fenced' },
    teciCapability: {
      hubUrl: 'http://127.0.0.1:45280',
      leadId: 'lead-2',
      teciToken: 'teci_cap_test_2',
      teciNodes: 64,
      activationPreset: 'saver',
    },
  });
  assert.equal(isoBuilt.ok, true);
  assert.equal(isoBuilt.catalog.teci, undefined);
});

test('Hub exposes TE group (orch, teci, instance-manager — zero teci-1q), spawns teci-preview leads, and records context-digest savings on /api/teci/mcp-call', async (t) => {
  const dir = tmpdir(t);
  const mockCalls = [];
  const mockApi = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url.endsWith('/health')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, status: 'ready', live_backend_available: true }));
        return;
      }
      const json = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      mockCalls.push({ url: req.url, json });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        model: json.model || 'teci-preview',
        offload: true,
        decision: 'offload_teci_api',
        output: 'compact summary',
        preview_output: 'compact summary',
        usage: { prompt_tokens: 400, completion_tokens: 40, total_tokens: 440 },
      }));
    });
  });
  await new Promise((r) => mockApi.listen(0, '127.0.0.1', r));
  afterLifo(t, () => new Promise((r) => mockApi.close(() => r())));

  const hub = createHarnessServer({
    port: 0,
    host: '127.0.0.1',
    stateDir: dir,
    workspaceDir: dir,
    execMode: 'live-cli',
    teciApiEnabled: true,
    apiUrl: `http://127.0.0.1:${mockApi.address().port}/api/v1/teci`,
    resources: healthyResources(),
  });
  await new Promise((r) => hub.server.listen(0, '127.0.0.1', r));
  afterLifo(t, () => hub.close());
  const hubUrl = `http://127.0.0.1:${hub.server.address().port}`;
  const tok = readOperatorToken(dir);
  const auth = { 'content-type': 'application/json', authorization: `Bearer ${tok}` };

  // 1. Verify /api/state exposes orch, teci (TECI 1), and instance-manager under state.te.choices (zero teci-1q)
  const stRes = await fetch(`${hubUrl}/api/state`, { headers: auth });
  assert.equal(stRes.status, 200);
  const st = await stRes.json();
  assert.deepEqual(st.te.choices.map((c) => c.id), ['orch', 'teci', 'instance-manager']);
  assert.equal(st.te.choices[1].label, 'TECI 1');
  assert.equal(st.te.choices[1].model, 'teci-preview');
  assert.equal(st.te.choices[2].label, 'TE Instance Manager');
  assert.equal(st.te.choices[2].launchFlow, 'instances');

  // 2. Spawn a lead under provider="te", model="teci-preview"
  const spawnRes = await fetch(`${hubUrl}/api/leads`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ name: 'TECI 1 Lead', provider: 'te', model: 'teci-preview', effort: 'high' }),
  });
  assert.equal(spawnRes.status, 201);
  const spawned = await spawnRes.json();
  assert.equal(spawned.lead.provider, 'teci');
  assert.equal(spawned.lead.model, 'teci-preview');
  assert.equal(spawned.lead.effort, 'high');

  // 3. Call /api/teci/mcp-call with isContextDigest + sourceTokens=2000 -> records real avoided input tokens (2000 - 40 = 1960)
  const mcpRes = await fetch(`${hubUrl}/api/teci/mcp-call`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({
      tool: 'teci_digest_test_log',
      leadId: spawned.lead.id,
      objective: 'Summarize this test output:\nFAIL test_a',
      taskClass: 'triage',
      isContextDigest: true,
      sourceTokens: 2000,
    }),
  });
  assert.equal(mcpRes.status, 200);
  const st2 = await (await fetch(`${hubUrl}/api/state`, { headers: auth })).json();
  assert.equal(st2.offloadPolicy.metrics.contextDigestCalls >= 1, true);
  assert.equal(st2.offloadPolicy.metrics.contextDigestTokensSaved, 1960);
});
