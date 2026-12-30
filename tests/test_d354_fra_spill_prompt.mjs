import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { reachInstructions } from '../server/lib/workstation-reach.mjs';

const PAIR_WIN = 'pair-d354000000000000000000000000aaaa';
const WIN_WORK_DIR = 'C:\\Work\\fixture\\Work';

function rmDirSafe(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

async function startFakeBroker() {
  const tokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-d354-tok-'));
  const tokenFile = path.join(tokenDir, 'broker.token');
  const token = 'd354-test-token';
  fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });

  const device = {
    pairId: PAIR_WIN,
    computerId: 'device-d354win00000000000000000',
    name: 'Workstation-Win',
    state: 'connected',
    allowWorkers: true,
    workAllowed: true,
    folder: WIN_WORK_DIR,
    platform: 'win32',
    arch: 'x64',
    cliCapabilities: { claude: true, codex: true, grok: true, gemini: true },
    reverseMcpCapabilities: { claude: true, codex: true, grok: true, gemini: true },
    resources: { cpuCount: 16, cpuBusyPercent: 10, totalMemBytes: 32e9, availMemBytes: 24e9, freeDiskBytes: 180e9 },
  };
  const submits = [];
  const contracts = new Map();
  const openStreams = new Set();
  let seq = 0;

  const send = (res, code, body) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if ((req.headers.authorization || '') !== `Bearer ${token}`) return send(res, 401, { error: 'unauthorized' });
      if (req.url === '/v1/device/events') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write('\n');
        openStreams.add(res);
        req.on('close', () => openStreams.delete(res));
        return;
      }
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      const { op, pairId, params = {} } = body;
      if (op === 'mcp.frame' || op === 'mcp.close') return send(res, 200, { ok: true, value: {} });
      if (op === 'status') return send(res, 200, { ok: true, value: { computers: [{ ...device }] } });
      if (op === 'probe') {
        if (pairId !== PAIR_WIN) return send(res, 404, { ok: false, error: 'device_not_found' });
        return send(res, 200, { ok: true, value: { ...device, available: true } });
      }
      if (op === 'work' && params.method === 'submit') {
        const contract = params.args?.contract || {};
        const cid = `fc_d354_${++seq}`;
        submits.push({
          pairId,
          folder: contract.scope?.folder || '',
          scopePrompt: String(contract.scope?.prompt || ''),
          objective: String(contract.objective || ''),
          mcpServers: contract.mcpServers || params.args?.mcpServers || null,
        });
        const rec = {
          contractId: cid,
          revision: 1,
          status: 'completed',
          failure: null,
          reportedOutcome: { items: [{ text: 'D354_OK' }] },
          checkedOutcome: { status: 'verified' },
        };
        contracts.set(cid, rec);
        return send(res, 200, { ok: true, value: { ok: true, contractId: cid, contract: rec, revision: 1, status: 'completed' } });
      }
      if (op === 'work' && params.method === 'inspect') {
        const rec = contracts.get(params.args?.contractId);
        return send(res, 200, { ok: true, value: rec ? { ok: true, contract: rec } : { ok: false, error: 'not_found' } });
      }
      return send(res, 200, { ok: true, value: {} });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    config: {
      brokerUrl: `http://127.0.0.1:${port}`,
      tokenFile,
      localName: 'Hub-Linux',
      workspaceId: 'ws-standard',
      workspaceIds: ['ws-standard', 'ws-microvm'],
    },
    submits,
    async close() {
      for (const s of openStreams) { try { s.end(); s.destroy?.(); } catch {} }
      openStreams.clear();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      rmDirSafe(tokenDir);
    },
  };
}

test('unit: worker reachInstructions explicitly authorizes FRA cross-OS read/edit/run and supports workstations MCP', () => {
  const roster = [
    { id: 'local', name: 'Hub-Linux', kind: 'local', hub: true, platform: 'linux', folder: '/home/user/Work', online: true, workTarget: true },
    { id: PAIR_WIN, name: 'Workstation-Win', kind: 'connect', hub: false, platform: 'win32', folder: WIN_WORK_DIR, online: true, workTarget: true },
  ];
  const text = reachInstructions({ roster, here: PAIR_WIN, placement: 'worker' });
  assert.match(text, /FRA \(ToolsEnabled Connect\) lets you read, edit, and run commands on every listed authorized workstation/i);
  assert.match(text, /never refuse because this worker runs on Windows or another OS/i);
  assert.match(text, /Hub-Linux/);
  assert.match(text, /Workstation-Win.*the computer this turn runs on/);
  assert.match(text, /\[TEHarness on <computer>: <step>\]/);
  assert.match(text, /Your folder rule limits what you touch directly on this computer; it does not limit the other workstations, which the hub reaches for you\./);

  const textWithMcp = reachInstructions({ roster, here: PAIR_WIN, placement: 'worker', mcp: true });
  assert.match(textWithMcp, /FRA \(ToolsEnabled Connect\) lets you read, edit, and run commands on every listed authorized workstation/i);
  assert.match(textWithMcp, /`workstations` MCP tools/);
  assert.match(textWithMcp, /`workstation_run`/);
});

test('E2E: standard workspace spills worker to Windows shared folder with explicit FRA cross-workstation prompt, while microvm-luks2 workspace fails closed locally (D405)', { timeout: 30_000 }, async (t) => {
  const broker = await startFakeBroker();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-d354-state-'));
  const localDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-d354-local-'));

  const hub = createHarnessServer({
    port: 0,
    host: '127.0.0.1',
    stateDir,
    defaultWorkspace: localDir,
    localLlmUrl: 'http://127.0.0.1:1',
    execMode: 'live-cli',
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    remoteKnowledgePolicy: 'notice',
    connectConfig: broker.config,
    resourceCheckIntervalMs: 80,
    readResources: () => ({ cpuBusyPercent: 95.0, load1m: 16.0, cores: 8, totalBytes: 32e9, availableBytes: 16e9 }),
  });
  t.after(async () => {
    await hub.close();
    await broker.close();
    rmDirSafe(stateDir);
    rmDirSafe(localDir);
  });
  const { url } = await hub.listen();

  const api = async (ep, body, method = body === undefined ? 'GET' : 'POST') => {
    const res = await fetch(url + ep, {
      method,
      headers: { 'content-type': 'application/json', origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: await res.json() };
  };

  assert.equal((await api('/api/settings', { fleetMode: 'native', automaticComputeManagement: true, maxCpuPercent: 75, microVmMode: true })).status, 200);
  assert.equal((await api('/api/computers/resources?refresh=1')).status, 200);

  // 1. Standard shared workspace spills worker to idle Windows Connect workstation with FRA reach prompt.
  const stdWsRes = await api('/api/workspaces', {
    action: 'upsert',
    id: 'ws-standard-spill',
    name: 'Standard Shared Workspace',
    computerId: 'local',
    computers: [
      { computerId: 'local', allowWorkers: true },
      { computerId: PAIR_WIN, allowWorkers: true },
    ],
    folders: [
      { computerId: 'local', path: localDir },
      { computerId: PAIR_WIN, path: WIN_WORK_DIR },
    ],
    isolationMode: 'standard',
    knowledgeMode: 'host',
    isolatedVault: false,
  });
  assert.equal(stdWsRes.status, 200, JSON.stringify(stdWsRes.json).slice(0, 300));

  const stdLeadRes = await api('/api/leads', {
    name: 'Standard Local Lead',
    workspaceId: 'ws-standard-spill',
    computerId: 'local',
    pinComputer: true,
    workspace: localDir,
    provider: 'codex',
    pinComputer: true,
  });
  assert.equal(stdLeadRes.status, 201, JSON.stringify(stdLeadRes.json).slice(0, 300));
  const stdLeadId = stdLeadRes.json.lead.id;

  const disp = await api(`/api/leads/${stdLeadId}/dispatch-worker`, {
    objective: 'Inspect service health and report any drift',
    provider: 'codex',
    computerId: 'auto',
    mode: 'READ',
  });
  assert.ok([200, 201, 202].includes(disp.status), JSON.stringify(disp.json).slice(0, 300));
  assert.equal(disp.json.worker?.computerId, PAIR_WIN);
  assert.equal(disp.json.worker?.folder, WIN_WORK_DIR);

  const deadline = Date.now() + 8000;
  while (broker.submits.length < 1 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(broker.submits.length, 1);
  const sub = broker.submits[0];
  assert.equal(sub.pairId, PAIR_WIN);
  assert.equal(sub.folder, WIN_WORK_DIR);
  assert.match(sub.objective, /Cross-computer reach \(ToolsEnabled Connect\)/);
  assert.match(sub.objective, /Hub-Linux/);
  assert.match(sub.objective, /FRA \(ToolsEnabled Connect\) lets you read, edit, and run commands on every listed authorized workstation/i);
  assert.match(sub.objective, /Your folder rule limits what you touch directly on this computer; it does not limit the other workstations, which the hub reaches for you\./);
  assert.match(sub.scopePrompt, /Other designated workstations of this workspace are reached through the hub/i);

  // 2. MicroVM (LUKS2) workspace strictly fails closed locally and NEVER spills agents outside the workspace MicroVM.
  const wsRes = await api('/api/workspaces', {
    action: 'upsert',
    id: 'ws-microvm',
    name: 'Protected MicroVM Workspace',
    computerId: 'local',
    computers: [
      { computerId: 'local', allowWorkers: true },
      { computerId: PAIR_WIN, allowWorkers: true },
    ],
    folders: [
      { computerId: 'local', path: localDir },
      { computerId: PAIR_WIN, path: WIN_WORK_DIR },
    ],
    isolationMode: 'microvm-luks2',
    knowledgeMode: 'host',
    isolatedVault: false,
  });
  assert.equal(wsRes.status, 200, JSON.stringify(wsRes.json).slice(0, 300));
  const savedWs = (wsRes.json.state?.workspaces || []).find((row) => row.id === 'ws-microvm');
  assert.equal(savedWs?.isolationMode, 'microvm-luks2');

  const mvmPlace = await api('/api/fleet/placement?workspaceId=ws-microvm&objective=Check+files');
  assert.equal(mvmPlace.status, 200);
  assert.equal(mvmPlace.json.chosenComputerId, 'local');
  assert.equal(mvmPlace.json.decision?.code, 'MICROVM_CONTAINED_LOCAL_ONLY');

  const mvmLeadRes = await api('/api/leads', {
    name: 'MicroVM Local Lead',
    workspaceId: 'ws-microvm',
    computerId: 'local',
    workspace: localDir,
    provider: 'codex',
  });
  assert.equal(mvmLeadRes.status, 201, JSON.stringify(mvmLeadRes.json).slice(0, 300));
  const mvmLeadId = mvmLeadRes.json.lead.id;

  const remoteMvmWorker = await api(`/api/leads/${mvmLeadId}/dispatch-worker`, {
    objective: 'Attempt remote Connect spawn from MicroVM workspace',
    provider: 'codex',
    computerId: PAIR_WIN,
    mode: 'READ',
  });
  assert.equal(remoteMvmWorker.status, 409);
  assert.equal(remoteMvmWorker.json.error, 'microvm_remote_spawn_blocked');

  const stoppedMvmWorker = await api(`/api/leads/${mvmLeadId}/dispatch-worker`, {
    objective: 'Attempt auto worker while MicroVM is stopped',
    provider: 'codex',
    computerId: 'auto',
    mode: 'READ',
  });
  assert.equal(stoppedMvmWorker.status, 503);
  assert.equal(stoppedMvmWorker.json.error, 'microvm_not_running');
  assert.equal(broker.submits.length, 1, 'MicroVM workspace must NEVER submit a remote Connect contract');
});
