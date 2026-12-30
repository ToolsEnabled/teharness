import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHarnessServer } from '../server/teharness-server.mjs';

async function startFakeConnectBroker() {
  const tokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-connect-broker-'));
  const tokenFile = path.join(tokenDir, 'bridge.token');
  const token = 'test-connect-broker-token-123456';
  fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });

  const calls = [];
  const contracts = new Map();
  let seq = 0;

  const winPair = 'pair-11111111111111111111111111111111';
  const linPair = 'pair-22222222222222222222222222222222';

  const devices = {
    [winPair]: {
      pairId: winPair,
      name: 'WORKSTATION-WIN',
      state: 'connected',
      allowWorkers: true,
      workAllowed: true,
      folder: 'C:\\Users\\user\\Work',
      platform: 'win32',
      arch: 'x64',
      cliCapabilities: { claude: true, codex: true, grok: true, gemini: true },
      resources: { cpuCount: 16, cpuBusyPercent: 5, totalMemBytes: 32e9, availMemBytes: 24e9, freeDiskBytes: 200e9 },
    },
    [linPair]: {
      pairId: linPair,
      name: 'WORKSTATION-LIN',
      state: 'connected',
      allowWorkers: true,
      workAllowed: true,
      folder: '/srv/dev/Work',
      platform: 'linux',
      arch: 'x64',
      cliCapabilities: { claude: true, codex: true, grok: true, gemini: true },
      resources: { cpuCount: 8, cpuBusyPercent: 10, totalMemBytes: 32e9, availMemBytes: 20e9, freeDiskBytes: 150e9 },
    },
  };

  let holdNextSubmit = false;
  const openStreams = new Set();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const auth = req.headers.authorization || '';
      if (auth !== `Bearer ${token}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      const { op, pairId, params = {} } = body;
      if (req.url === '/v1/device/events') {
        // Reverse-MCP event stream for the hub's Knowledge mux (kept open; closed with the server).
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write('\n');
        openStreams.add(res);
        return;
      }
      if (req.url === '/v1/device/call' && (op === 'mcp.frame' || op === 'mcp.close')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, value: {} }));
        return;
      }
      if (req.url === '/v1/device/call') {
        if (op === 'status') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, value: { computers: Object.values(devices) } }));
          return;
        }
        if (op === 'probe') {
          const dev = devices[pairId];
          if (!dev) {
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'device_not_found' }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, value: { ...dev, available: true } }));
          return;
        }
        if (op === 'work') {
          calls.push({ pairId, method: params.method, args: params.args, mcpServers: params.mcpServers, mcpRunId: params.mcpRunId });
          if (params.method === 'submit') {
            const c = params.args?.contract || {};
            const cid = `fc_test_${++seq}`;
            // Mirror Windows device-work.mjs: reject Gemini if mcpServers were attached!
            const winGeminiMcpFail = pairId === winPair && c.provider === 'gemini' && Array.isArray(params.mcpServers) && params.mcpServers.length > 0;
            const rec = {
              contractId: cid,
              idempotencyKey: params.args?.idempotencyKey,
              revision: 1,
              status: holdNextSubmit ? 'in_progress' : (winGeminiMcpFail ? 'paused' : 'completed'),
              failure: winGeminiMcpFail ? { code: 'antigravity_mcp_unavailable', message: 'antigravity_mcp_unavailable' } : null,
              reportedOutcome: winGeminiMcpFail || holdNextSubmit ? { items: [] } : {
                items: [{
                  text: `DIRECT_OK pair=${pairId} prov=${c.provider} model=${c.model || ''} effort=${c.vendorEffort || ''} len=${String(c.objective || '').length}`,
                }],
              },
              checkedOutcome: { status: winGeminiMcpFail ? 'failed' : (holdNextSubmit ? 'unknown' : 'verified') },
            };
            holdNextSubmit = false;
            contracts.set(cid, rec);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, value: { disposition: 'submitted', contract: { contractId: cid, status: 'in_progress', revision: 1 } } }));
            return;
          }
          if (params.method === 'inspect') {
            const rec = contracts.get(params.args?.contractId);
            if (!rec) {
              res.writeHead(404, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ ok: false, error: 'FLEET_V5_CONTRACT_NOT_FOUND' }));
              return;
            }
            rec.revision += 1;
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, value: rec }));
            return;
          }
          if (params.method === 'cancel') {
            const rec = contracts.get(params.args?.contractId);
            if (rec) {
              rec.status = 'cancelled';
              rec.revision += 1;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, value: { contractId: params.args?.contractId, status: 'cancelled' } }));
            return;
          }
        }
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unsupported' }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    brokerUrl: `http://127.0.0.1:${port}`,
    tokenFile,
    winPair,
    linPair,
    calls,
    setHoldNextSubmit(v) { holdNextSubmit = v; },
    async close() {
      for (const r of openStreams) { try { r.end(); } catch {} }
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(tokenDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    },
  };
}

async function waitForLeadReady(baseUrl, leadId, minAssistantCount = 1, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${baseUrl}/api/leads/${leadId}`);
    const data = await res.json();
    const lead = data.lead;
    const assistants = (lead?.messages || []).filter((m) => m.role === 'assistant');
    if (lead && lead.status === 'ready' && assistants.length >= minAssistantCount && assistants.at(-1)?.text) {
      return { lead, lastAssistant: assistants.at(-1) };
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`Timed out waiting for lead ${leadId}`);
}

test('Connect workstation workspace & direct lead turns work with Antigravity, casual prompts, long handoffs, and Fleet Off', async () => {
  const broker = await startFakeConnectBroker();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-connect-lead-state-'));
  const srv = createHarnessServer({
    port: 0,
    host: '127.0.0.1',
    stateDir,
    localLlmUrl: 'http://127.0.0.1:1',
    execMode: 'live-cli',
    enableFleetHub: false,
    connectConfig: {
      brokerUrl: broker.brokerUrl,
      tokenFile: broker.tokenFile,
      localName: 'LOCAL-LAPTOP',
    },
  });
  const { url: baseUrl } = await srv.listen();
  const originHeaders = {
    'content-type': 'application/json',
    origin: baseUrl,
  };

  try {
    // Ensure Fleet is Off — direct Connect leads MUST still work!
    const setOff = await fetch(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers: originHeaders,
      body: JSON.stringify({ fleetMode: 'off' }),
    });
    assert.equal(setOff.status, 200);
    const offBody = await setOff.json();
    assert.equal(offBody.state.fleetMode, 'off');

    // Create a normal host workspace on the Windows Connect workstation WITHOUT explicit path -> should auto-populate C:\Users\user\Work
    const wsRes = await fetch(`${baseUrl}/api/workspaces`, {
      method: 'POST',
      headers: originHeaders,
      body: JSON.stringify({
        action: 'upsert',
        id: 'ws-win-workstation',
        name: 'WinWorkstation',
        computerId: broker.winPair,
        computers: [{ computerId: broker.winPair, allowWorkers: true }],
        isolationMode: 'standard',
        knowledgeMode: 'host',
        isolatedVault: false,
        defaultProvider: 'antigravity',
        defaultModel: 'gemini-4-neon',
      }),
    });
    assert.equal(wsRes.status, 200);
    const wsData = await wsRes.json();
    assert.equal(wsData.workspace.id, 'ws-win-workstation');
    assert.equal(wsData.workspace.computerId, broker.winPair);
    assert.equal(wsData.workspace.path, 'C:\\Users\\user\\Work');
    assert.equal(wsData.workspace.isolationMode, 'standard');
    assert.equal(wsData.workspace.knowledgeMode, 'host');
    assert.ok(wsData.workspace.folders.some((f) => f.computerId === broker.winPair && f.path === 'C:\\Users\\user\\Work'));

    // Spawn a lead in the new Windows Connect workspace with default provider (should choose antigravity!)
    const spawnRes = await fetch(`${baseUrl}/api/leads`, {
      method: 'POST',
      headers: originHeaders,
      body: JSON.stringify({
        name: 'Win Reviews',
        workspaceId: 'ws-win-workstation',
        computerId: broker.winPair,
      }),
    });
    assert.equal(spawnRes.status, 201);
    const spawnData = await spawnRes.json();
    const leadId = spawnData.lead.id;
    assert.equal(spawnData.lead.provider, 'antigravity');
    assert.equal(spawnData.lead.computerId, broker.winPair);
    assert.equal(spawnData.lead.workspace, 'C:\\Users\\user\\Work');

    // Send a casual, vague multi-clause human prompt (exact pattern that fleet.contract.review rejects with openPoints!)
    const casualPrompt = 'get a review going for MATH161A of the 3 reports ;;;; get them done but not submitted (asap) ;;; then bring up the general points of each etc ---- i will give feedback / points for you to push on ;;; you will then rework it until i say it can be submitted';
    const msg1Res = await fetch(`${baseUrl}/api/leads/${leadId}/message`, {
      method: 'POST',
      headers: originHeaders,
      body: JSON.stringify({ text: casualPrompt }),
    });
    assert.equal(msg1Res.status, 200);
    const turn1 = await waitForLeadReady(baseUrl, leadId, 2);
    // (2026-12-05) The Windows Connect runtime cannot carry MCP for Gemini/Antigravity, so a strict-Knowledge turn
    // never runs it blind: it is skipped with a visible note and the turn runs on a provider that gets Knowledge.
    assert.match(turn1.lastAssistant.text, /DIRECT_OK/);
    assert.doesNotMatch(turn1.lastAssistant.text, /prov=gemini/);
    assert.match(turn1.lastAssistant.text, /Antigravity on WORKSTATION-WIN cannot attach Knowledge \(win32_gemini_mcp_unsupported/);

    const submit1 = broker.calls.find((c) => c.method === 'submit');
    assert.ok(submit1, 'Expected direct Connect submit call');
    assert.notEqual(submit1.args.contract.provider, 'gemini');
    assert.ok(!broker.calls.some((c) => c.method === 'submit' && c.args?.contract?.provider === 'gemini'), 'Gemini never submitted on Windows');
    assert.deepEqual(submit1.mcpServers.filter((s) => s !== 'tevault'), ['knowledge', 'computer'], 'remote lead turn carries Knowledge and hub-bridged Computer Card MCP');
    assert.match(submit1.mcpRunId, /^wrun_/);

    // Switch lead to Claude and send a LONG (>4,000 char) follow-up prompt -> must NOT chop at 2,000 chars and must include prior turn!
    const switchRes = await fetch(`${baseUrl}/api/leads/${leadId}`, {
      method: 'PATCH',
      headers: originHeaders,
      body: JSON.stringify({ provider: 'claude', model: 'claude-opus-5-5', effort: 'xhigh' }),
    });
    assert.equal(switchRes.status, 200);

    const longBody = 'SECTION_DETAIL '.repeat(350) + 'FINAL_MARKER_999';
    const msg2Res = await fetch(`${baseUrl}/api/leads/${leadId}/message`, {
      method: 'POST',
      headers: originHeaders,
      body: JSON.stringify({ text: longBody }),
    });
    assert.equal(msg2Res.status, 200);
    const turn2 = await waitForLeadReady(baseUrl, leadId, 3);
    assert.match(turn2.lastAssistant.text, /DIRECT_OK/);
    assert.match(turn2.lastAssistant.text, /prov=claude/);
    assert.match(turn2.lastAssistant.text, /model=claude-opus-5-5/);

    const submits = broker.calls.filter((c) => c.method === 'submit');
    assert.equal(submits.length, 2);
    assert.ok(submits.every((c) => Array.isArray(c.mcpServers) && c.mcpServers.includes('knowledge')), 'every remote turn carries Knowledge');
    const secondObjective = submits[1].args.contract.objective;
    assert.ok(secondObjective.length > 5000, `Expected unchopped objective > 5000 chars, got ${secondObjective.length}`);
    assert.ok(secondObjective.includes('MATH161A'), 'Expected prior turn handoff context in second turn');
    assert.ok(secondObjective.includes('FINAL_MARKER_999'), 'Expected full tail of long prompt unchopped');

    // Verify Stop / Interrupt calls cancel on direct Connect transport
    broker.setHoldNextSubmit(true);
    const msg3Res = await fetch(`${baseUrl}/api/leads/${leadId}/message`, {
      method: 'POST',
      headers: originHeaders,
      body: JSON.stringify({ text: 'hold this run until cancelled' }),
    });
    assert.equal(msg3Res.status, 200);
    const waitDeadline = Date.now() + 5000;
    while (Date.now() < waitDeadline && broker.calls.filter((c) => c.method === 'submit').length < 3) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const stopRes = await fetch(`${baseUrl}/api/leads/${leadId}/interrupt`, {
      method: 'POST',
      headers: originHeaders,
      body: JSON.stringify({ reason: 'Stopped by operator' }),
    });
    assert.equal(stopRes.status, 200);
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(broker.calls.some((c) => c.method === 'cancel'), 'Expected cancel call on direct Connect transport');
  } finally {
    await srv.close();
    await broker.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
