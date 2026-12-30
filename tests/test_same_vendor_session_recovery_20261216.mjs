import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHarnessServer } from '../server/teharness-server.mjs';
import {
  corruptedSessionFailure,
  transientProviderFailure,
} from '../server/lib/subscription-continuation.mjs';

async function startScenarioBroker({
  cliCapabilities = { claude: true, codex: true, grok: true, gemini: true },
  providerHealth = {},
  clis = ['claude', 'codex', 'grok', 'gemini'],
  onSubmit,
} = {}) {
  const tokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-same-vendor-broker-'));
  const tokenFile = path.join(tokenDir, 'bridge.token');
  const token = 'test-same-vendor-broker-token-999';
  fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });

  const submits = [];
  const contracts = new Map();
  let seq = 0;
  const pairId = 'pair-33333333333333333333333333333333';
  const device = {
    pairId,
    name: 'WORKSTATION-LIN',
    state: 'connected',
    allowWorkers: true,
    workAllowed: true,
    folder: '/srv/dev/Work',
    platform: 'linux',
    arch: 'x64',
    cliCapabilities,
    clis,
    providerHealth,
    reverseMcpCapabilities: { gemini: true, claude: true, codex: true, grok: true },
    resources: { cpuCount: 8, cpuBusyPercent: 10, totalMemBytes: 32e9, availMemBytes: 20e9, freeDiskBytes: 150e9 },
  };

  const openStreams = new Set();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if ((req.headers.authorization || '') !== `Bearer ${token}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if (req.url === '/v1/device/events') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write('\n');
        openStreams.add(res);
        return;
      }
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      const { op, params = {} } = body;
      if (req.url === '/v1/device/call' && (op === 'mcp.frame' || op === 'mcp.close')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, value: {} }));
        return;
      }
      if (req.url === '/v1/device/call') {
        if (op === 'status') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, value: { computers: [device] } }));
          return;
        }
        if (op === 'probe') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, value: { ...device, available: true } }));
          return;
        }
        if (op === 'work') {
          if (params.method === 'submit') {
            const c = params.args?.contract || {};
            const cid = `fc_sv_${++seq}`;
            submits.push({ cid, provider: c.provider, model: c.model, session: c.session || null, objective: c.objective || '' });
            const outcome = onSubmit({ seq, cid, contract: c, submits });
            contracts.set(cid, { contractId: cid, revision: 1, ...outcome });
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, value: { disposition: 'submitted', contract: { contractId: cid, status: 'in_progress', revision: 1 } } }));
            return;
          }
          if (params.method === 'inspect') {
            const rec = contracts.get(params.args?.contractId);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, value: rec ? { contract: rec } : { error: 'not_found' } }));
            return;
          }
          if (params.method === 'cancel') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, value: { cancelled: true } }));
            return;
          }
        }
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unknown' }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    pairId,
    submits,
    brokerUrl: `http://127.0.0.1:${addr.port}/`,
    tokenFile,
    async close() {
      for (const s of openStreams) { try { s.end(); } catch {} }
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(tokenDir, { recursive: true, force: true });
    },
  };
}

async function reqJson(baseUrl, urlPath, method = 'GET', body = null) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: { 'content-type': 'application/json', origin: baseUrl },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

async function waitForLeadReady(baseUrl, leadId, expectedAssistantCount, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { json } = await reqJson(baseUrl, `/api/leads/${leadId}`);
    const lead = json.lead;
    const replies = (lead?.messages || []).filter((m) => m.role === 'assistant' && !m.streaming);
    if (lead && lead.status === 'ready' && replies.length >= expectedAssistantCount) {
      return { lead, lastAssistant: replies[replies.length - 1] };
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for lead ${leadId} (${expectedAssistantCount} assistant messages)`);
}

async function startHub(stateDir, broker) {
  const hub = createHarnessServer({
    port: 0,
    host: '127.0.0.1',
    stateDir,
    localLlmUrl: 'http://127.0.0.1:1',
    execMode: 'live-cli',
    enableFleetHub: false,
    remoteKnowledgePolicy: 'notice',
    connectConfig: {
      brokerUrl: broker.brokerUrl,
      tokenFile: broker.tokenFile,
      localName: 'LOCAL-HUB',
    },
  });
  const { url: baseUrl } = await hub.listen();
  const ws = await reqJson(baseUrl, '/api/workspaces', 'POST', {
    action: 'upsert',
    id: 'ws-lin-sv',
    name: 'LinuxWorkstation',
    computerId: broker.pairId,
    computers: [{ computerId: broker.pairId, allowWorkers: true }],
    isolationMode: 'standard',
    knowledgeMode: 'host',
    isolatedVault: false,
    defaultProvider: 'claude',
    defaultModel: 'claude-opus-5-5',
  });
  assert.equal(ws.status, 200, JSON.stringify(ws.json));
  return { hub, baseUrl, workspaceId: 'ws-lin-sv' };
}

test('classifier: corruptedSessionFailure and transientProviderFailure support all 4 CLI vendors fairly without cross-wire false positives', () => {
  assert.ok(corruptedSessionFailure('claude', {
    status: 'failed',
    text: 'CLI_EXIT_1 The claude CLI reported an error without a message (exit code 1).',
    diagnostic: 'No conversation found with session ID: [redacted]',
  }));
  assert.ok(corruptedSessionFailure('claude', {
    status: 'failed',
    text: 'unexpected tool_use_id found in tool_result blocks',
  }));
  assert.equal(corruptedSessionFailure('claude', { status: 'failed', text: 'You have hit your 5-hour limit' }), null);
  assert.equal(corruptedSessionFailure('claude', { status: 'failed', limitReached: true, diagnostic: 'No conversation found with session ID: x' }), null);

  assert.ok(corruptedSessionFailure('codex', { status: 'failed', text: 'thread "thr_abc123" not found' }));
  assert.ok(corruptedSessionFailure('grok', { status: 'failed', text: 'session "sess_xyz9" not found' }));
  assert.equal(corruptedSessionFailure('codex', { status: 'failed', text: 'INVALID_ARGUMENT (code 400): missing tool call id for function_response' }), null);

  assert.ok(transientProviderFailure('claude', { status: 'failed', text: 'overloaded_error (HTTP 529)' }));
  assert.ok(transientProviderFailure('codex', { status: 'failed', text: 'service is currently unavailable (HTTP 503)' }));
  assert.ok(transientProviderFailure('grok', { status: 'failed', text: 'internal server error (HTTP 500)' }));
  assert.equal(transientProviderFailure('claude', { status: 'failed', text: 'rate limit exceeded (HTTP 429)' }), null);
  assert.equal(transientProviderFailure('codex', { status: 'failed', text: 'NOT_FOUND (code 404): Requested entity was not found.' }), null);
});

test('Connect Claude lead with missing --resume session ID on rotated seat retries fresh ON CLAUDE instead of switching to Gemini', async () => {
  const broker = await startScenarioBroker({
    onSubmit({ seq, contract }) {
      if (seq === 1) {
        return {
          status: 'completed',
          execution: { sessionId: 'sess-seat-a-1111' },
          reportedOutcome: { items: [{ text: 'TURN1_CLAUDE_SEAT_A_OK' }] },
          checkedOutcome: { status: 'verified' },
        };
      }
      if (seq === 2) {
        assert.equal(contract.provider, 'claude');
        assert.equal(contract.session?.threadId, 'sess-seat-a-1111');
        return {
          status: 'paused',
          execution: { sessionId: 'sess-seat-a-1111' },
          failure: {
            code: 'CLI_EXIT_1',
            message: 'The claude CLI reported an error without a message (exit code 1).',
            exitCode: 1,
            diagnostic: 'No conversation found with session ID: [redacted]',
          },
          reportedOutcome: { items: [] },
          checkedOutcome: { status: 'unknown' },
        };
      }
      return {
        status: 'completed',
        execution: { sessionId: 'sess-seat-b-2222' },
        reportedOutcome: { items: [{ text: `TURN2_RECOVERED prov=${contract.provider} model=${contract.model}` }] },
        checkedOutcome: { status: 'verified' },
      };
    },
  });

  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-sv-claude-'));
  const { hub, baseUrl, workspaceId } = await startHub(stateDir, broker);
  try {
    const created = await reqJson(baseUrl, '/api/leads', 'POST', {
      name: 'Claude Connect Lead',
      provider: 'claude',
      model: 'claude-opus-5-5',
      workspaceId,
      computerId: broker.pairId,
      workspace: '/srv/dev/Work',
      pinComputer: true,
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const leadId = created.json.lead.id;

    assert.equal((await reqJson(baseUrl, `/api/leads/${leadId}/message`, 'POST', { text: 'Start task', mode: 'ACT' })).status, 200);
    const t1 = await waitForLeadReady(baseUrl, leadId, 2);
    assert.match(t1.lastAssistant.text, /TURN1_CLAUDE_SEAT_A_OK/);
    assert.equal(t1.lead.cliSessionId, 'sess-seat-a-1111');

    assert.equal((await reqJson(baseUrl, `/api/leads/${leadId}/message`, 'POST', { text: 'Continue task', mode: 'ACT' })).status, 200);
    const t2 = await waitForLeadReady(baseUrl, leadId, 3);
    assert.match(t2.lastAssistant.text, /TURN2_RECOVERED prov=claude/);
    assert.equal(broker.submits.length, 3);
    assert.deepEqual(broker.submits.map((s) => s.provider), ['claude', 'claude', 'claude']);
    assert.equal(broker.submits[2].session, null, 'retry on Claude must clear stale resume session');
    assert.match(broker.submits[2].objective, /TURN1_CLAUDE_SEAT_A_OK/, 'fresh Claude retry must include prior handoff context');
    assert.equal(t2.lead.cliSessionId, 'sess-seat-b-2222');
  } finally {
    await hub.close();
    await broker.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Connect Claude lead with generic CLI_EXIT_1 on stale --resume (no diagnostic) still retries fresh ON CLAUDE before any failover', async () => {
  const broker = await startScenarioBroker({
    onSubmit({ seq, contract }) {
      if (seq === 1) {
        return {
          status: 'completed',
          execution: { sessionId: 'sess-old-9999' },
          reportedOutcome: { items: [{ text: 'TURN1_OK' }] },
          checkedOutcome: { status: 'verified' },
        };
      }
      if (seq === 2) {
        return {
          status: 'paused',
          failure: { code: 'CLI_EXIT_1', message: 'The claude CLI reported an error without a message (exit code 1).', exitCode: 1 },
          reportedOutcome: { items: [] },
          checkedOutcome: { status: 'unknown' },
        };
      }
      return {
        status: 'completed',
        execution: { sessionId: 'sess-fresh-3333' },
        reportedOutcome: { items: [{ text: `FRESH_RETRY_OK prov=${contract.provider}` }] },
        checkedOutcome: { status: 'verified' },
      };
    },
  });

  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-sv-generic-'));
  const { hub, baseUrl, workspaceId } = await startHub(stateDir, broker);
  try {
    const created = await reqJson(baseUrl, '/api/leads', 'POST', {
      name: 'Claude Generic Resume Lead',
      provider: 'claude',
      model: 'claude-opus-5-5',
      workspaceId,
      computerId: broker.pairId,
      workspace: '/srv/dev/Work',
      pinComputer: true,
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const leadId = created.json.lead.id;
    await reqJson(baseUrl, `/api/leads/${leadId}/message`, 'POST', { text: 'First', mode: 'ACT' });
    await waitForLeadReady(baseUrl, leadId, 2);

    await reqJson(baseUrl, `/api/leads/${leadId}/message`, 'POST', { text: 'Second', mode: 'ACT' });
    const t2 = await waitForLeadReady(baseUrl, leadId, 3);
    assert.match(t2.lastAssistant.text, /FRESH_RETRY_OK prov=claude/);
    assert.deepEqual(broker.submits.map((s) => s.provider), ['claude', 'claude', 'claude']);
  } finally {
    await hub.close();
    await broker.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Connect Claude lead retries transient HTTP 529 overloaded_error once on Claude instead of switching vendors', async () => {
  const broker = await startScenarioBroker({
    onSubmit({ seq, contract }) {
      if (seq === 1) {
        return {
          status: 'paused',
          failure: { code: 'CLI_EXIT_1', message: 'API Error: overloaded_error (HTTP 529)', exitCode: 1 },
          reportedOutcome: { items: [] },
          checkedOutcome: { status: 'unknown' },
        };
      }
      return {
        status: 'completed',
        reportedOutcome: { items: [{ text: `TRANSIENT_RECOVERED prov=${contract.provider}` }] },
        checkedOutcome: { status: 'verified' },
      };
    },
  });

  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-sv-trans-'));
  const { hub, baseUrl, workspaceId } = await startHub(stateDir, broker);
  try {
    const created = await reqJson(baseUrl, '/api/leads', 'POST', {
      name: 'Claude Transient Lead',
      provider: 'claude',
      model: 'claude-opus-5-5',
      workspaceId,
      computerId: broker.pairId,
      workspace: '/srv/dev/Work',
      pinComputer: true,
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const leadId = created.json.lead.id;
    await reqJson(baseUrl, `/api/leads/${leadId}/message`, 'POST', { text: 'Do work', mode: 'ACT' });
    const t1 = await waitForLeadReady(baseUrl, leadId, 2);
    assert.match(t1.lastAssistant.text, /TRANSIENT_RECOVERED prov=claude/);
    assert.deepEqual(broker.submits.map((s) => s.provider), ['claude', 'claude']);
  } finally {
    await hub.close();
    await broker.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Connect cross-vendor fallback STILL works when Claude is genuinely held/exhausted, following live Alt+A priority (not hardcoded antigravity-first)', async () => {
  const holdUntil = new Date(Date.now() + 60 * 60_000).toISOString();
  const broker = await startScenarioBroker({
    cliCapabilities: { claude: false, codex: true, grok: true, gemini: true },
    clis: ['codex', 'grok', 'gemini'],
    providerHealth: {
      claude: { reason: 'PROVIDER_QUOTA_EXHAUSTED', class: 'quota', until: holdUntil, resetsAt: holdUntil, detail: 'all seats at 5h limit' },
    },
    onSubmit({ contract }) {
      return {
        status: 'completed',
        reportedOutcome: { items: [{ text: `FALLBACK_OK prov=${contract.provider}` }] },
        checkedOutcome: { status: 'verified' },
      };
    },
  });

  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-sv-fallback-'));
  fs.writeFileSync(path.join(stateDir, 'telogins-local.json'), JSON.stringify({
    version: 1,
    accounts: [
      { id: 'tl-codex-primary', provider: 'codex', label: 'Codex Primary', authKind: 'local-cli', cliBin: 'codex', cliDetected: true, enabled: true, computerId: 'local', fallbackOnly: false, lastResort: false },
      { id: 'tl-antigravity-second', provider: 'antigravity', label: 'Antigravity Second', authKind: 'local-cli', cliBin: 'agy', cliDetected: true, enabled: true, computerId: 'local', fallbackOnly: false, lastResort: false },
    ],
  }, null, 2), { mode: 0o600 });

  const { hub, baseUrl, workspaceId } = await startHub(stateDir, broker);
  try {
    const created = await reqJson(baseUrl, '/api/leads', 'POST', {
      name: 'Claude Exhausted Fallback Lead',
      provider: 'claude',
      model: 'claude-opus-5-5',
      workspaceId,
      computerId: broker.pairId,
      workspace: '/srv/dev/Work',
      pinComputer: true,
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const leadId = created.json.lead.id;
    assert.equal((await reqJson(baseUrl, '/api/computers/resources?refresh=1')).status, 200);
    await reqJson(baseUrl, `/api/leads/${leadId}/message`, 'POST', { text: 'Run when Claude exhausted', mode: 'ACT' });
    const t1 = await waitForLeadReady(baseUrl, leadId, 2);
    assert.match(t1.lastAssistant.text, /FALLBACK_OK prov=codex/);
    assert.deepEqual(broker.submits.map((s) => s.provider), ['codex']);
  } finally {
    await hub.close();
    await broker.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
