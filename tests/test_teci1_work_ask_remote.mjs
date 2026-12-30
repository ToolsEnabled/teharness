import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHarnessServer } from '../server/teharness-server.mjs';

function createMockTeciApi() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch {}
      requests.push({ method: req.method, url: req.url, body });
      if (req.url === '/api/v1/teci/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, status: 'free-tier' }));
        return;
      }
      if (req.url === '/api/v1/teci/complete') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          model: 'teci-preview',
          output: `TECI1(${body?.mode}:${body?.effort})`,
          usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
        }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}/api/v1/teci`,
        requests,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

async function jsonReq(baseUrl, reqPath, method = 'GET', body = null) {
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers: { 'content-type': 'application/json', origin: baseUrl },
    ...(body !== null ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, json: await res.json() };
}

async function waitForAssistantCount(baseUrl, leadId, expectedCount, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = await jsonReq(baseUrl, '/api/state');
    const lead = (st.json.leads || []).find((l) => l.id === leadId);
    const msgs = (lead?.messages || []).filter((m) => m.role === 'assistant' && !m.streaming);
    if (msgs.length >= expectedCount) return msgs[msgs.length - 1];
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for ${expectedCount} assistant replies`);
}

test('TECI 1 is selectable for both Work (ACT) and Ask (READ), on local and remote computers, and migrates stale provider names', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-teci1-'));
  const mockApi = await createMockTeciApi();
  // Seed stale persisted provider name "TECI + Harness" to verify migration to "TECI 1".
  fs.writeFileSync(path.join(dir, 'harness-state.json'), JSON.stringify({
    providers: {
      teci: { id: 'teci', name: 'TECI + Harness', short: 'TECI', model: 'TECI', models: [{ id: 'teci-preview', label: 'TECI', short: 'TECI' }] },
    },
  }));
  // Seed a reachable remote computer in remote-computers.json
  fs.writeFileSync(path.join(dir, 'remote-computers.json'), JSON.stringify({
    version: 1,
    computers: [{
      id: 'remote-box-1',
      name: 'RemoteBox',
      host: '127.0.0.1',
      user: 'testuser',
      port: 22,
      workDir: '/tmp/remote',
      probe: { reachable: true, checkedAt: new Date().toISOString(), clis: { agy: true, claude: true } },
    }],
  }));
  const hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    execMode: 'live-cli',
    apiUrl: mockApi.url,
    teciApiEnabled: true,
    localLlmUrl: 'http://127.0.0.1:1',
    probeVersionsOnStart: false,
    detectCliOnPath: (bin) => ({ bin, installed: false }),
  });
  const { url } = await hub.listen();
  t.after(async () => {
    await hub.close?.();
    await mockApi.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const st = await jsonReq(url, '/api/state');
  assert.equal(st.status, 200);
  assert.equal(st.json.providers.teci.name, 'TECI 1');
  assert.equal(st.json.providers.teci.short, 'TECI 1');
  assert.equal(st.json.providers.teci.model, 'TECI 1');
  assert.equal(st.json.providers.teci.models[0].label, 'TECI 1');
  assert.equal(st.json.providers.teci.models[0].short, 'TECI 1');
  const teTeciChoice = (st.json.te?.choices || []).find((c) => c.id === 'teci');
  assert.ok(teTeciChoice);
  assert.equal(teTeciChoice.label, 'TECI 1');
  assert.equal(teTeciChoice.localOnly, false);

  const wsId = st.json.defaultWorkspaceId;
  const attachComp = await jsonReq(url, `/api/workspaces/${wsId}`, 'PATCH', {
    allowedComputers: ['local', 'remote-box-1'],
    folderAction: { op: 'add', computerId: globalThis.__testRemoteCompId, path: '/tmp/remote' },
  });
  // If remote-computers.json wasn't loaded under that filename, check computers list first
  if (attachComp.status !== 200) {
    const added = await jsonReq(url, '/api/computers', 'POST', { action: 'upsert', name: 'RemoteBox', sshTarget: 'testuser@127.0.0.1', defaultFolder: '/tmp/remote' });
    assert.ok([200, 201].includes(added.status), JSON.stringify(added.json));
    const compId = added.json.computer.id;
    const att2 = await jsonReq(url, `/api/workspaces/${wsId}`, 'PATCH', {
      computers: [
        { computerId: 'local', allowWorkers: true },
        { computerId: compId, allowWorkers: true },
      ],
    });
    assert.equal(att2.status, 200, JSON.stringify(att2.json));
    globalThis.__testRemoteCompId = compId;
  } else {
    globalThis.__testRemoteCompId = 'remote-box-1';
  }

  // Spawn a TECI 1 lead on a REMOTE computer in Work (ACT) mode using "te" + "TECI 1"
  const created = await jsonReq(url, '/api/leads', 'POST', {
    name: 'Remote TECI 1 Work',
    workspaceId: wsId,
    computerId: globalThis.__testRemoteCompId,
    provider: 'te',
    model: 'TECI 1',
    effort: 'high',
    mode: 'ACT',
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.lead.provider, 'teci');
  assert.equal(created.json.lead.model, 'teci-preview');
  assert.equal(created.json.lead.modelLabel, 'TECI 1');
  assert.equal(created.json.lead.modelShort, 'TECI 1');
  const leadId = created.json.lead.id;

  // Send a Work (ACT) message on the remote TECI 1 lead
  const m1 = await jsonReq(url, `/api/leads/${leadId}/message`, 'POST', { text: 'Work task', mode: 'ACT' });
  assert.ok([200, 202].includes(m1.status));
  const baseCount = (created.json.lead.messages || []).filter((m) => m.role === 'assistant').length;
  const a1 = await waitForAssistantCount(url, leadId, baseCount + 1);
  assert.equal(a1.text, 'TECI1(ACT:high)');

  // Send an Ask (READ) message on the same remote TECI 1 lead
  const m2 = await jsonReq(url, `/api/leads/${leadId}/message`, 'POST', { text: 'Ask question', mode: 'READ', effort: 'low' });
  assert.ok([200, 202].includes(m2.status));
  const a2 = await waitForAssistantCount(url, leadId, baseCount + 2);
  assert.equal(a2.text, 'TECI1(READ:low)');

  // Verify switching a remote frontier lead to TECI 1 via PATCH succeeds
  const remoteFrontier = await jsonReq(url, '/api/leads', 'POST', {
    name: 'Remote Frontier',
    workspaceId: wsId,
    computerId: globalThis.__testRemoteCompId,
    provider: 'antigravity',
    model: 'gemini-pro-orchestrator-neon',
    mode: 'ACT',
  });
  assert.equal(remoteFrontier.status, 201, JSON.stringify(remoteFrontier.json));
  const switched = await jsonReq(url, `/api/leads/${remoteFrontier.json.lead.id}`, 'PATCH', {
    provider: 'te',
    model: 'teci-preview',
  });
  assert.equal(switched.status, 200, JSON.stringify(switched.json));
  assert.equal(switched.json.lead.provider, 'teci');
  assert.equal(switched.json.lead.modelLabel, 'TECI 1');

  // Verify forking a remote lead to TECI 1 also succeeds
  const forked = await jsonReq(url, `/api/leads/${remoteFrontier.json.lead.id}/fork`, 'POST', {
    name: 'Forked Remote TECI 1',
    provider: 'teci',
  });
  assert.equal(forked.status, 201, JSON.stringify(forked.json));
  assert.equal(forked.json.lead.provider, 'teci');
  assert.equal(forked.json.lead.modelLabel, 'TECI 1');
});
