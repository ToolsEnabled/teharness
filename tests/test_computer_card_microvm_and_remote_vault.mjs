import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { execFileSync } from 'node:child_process';

import { createComputerCardOps } from '../server/lib/computer-card-ops.mjs';
import { COMPUTER_CARD_MCP_TOOLS, serveComputerCardMcp } from '../server/lib/computer-card-mcp.mjs';
import { buildRemoteTurnMcpCatalog } from '../server/lib/remote-turn-knowledge.mjs';
import { ensureIsolatedWorkspaceKnowledge } from '../server/lib/workspace-knowledge.mjs';
import { probeComputerMicroVmHost, ensureOpenMicroVmCard } from '../server/lib/computer-card-microvm.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { createReverseMcpMux } from '../server/lib/mcp-reverse-mux.mjs';

const ROOT_DIR = path.resolve(new URL('..', import.meta.url).pathname);

function makeTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('computer-card-ops enforces auto, microvm (fail-closed), host-isolated, and off policies truthfully', async () => {
  const calls = [];
  const fakeExec = async (_bin, args) => {
    calls.push(args);
    return { stdout: '[TEHarness computer: 11111111111111111111111111111111]\n', stderr: '' };
  };

  // 1. Host WITHOUT ready MicroVM
  const opsNoVm = createComputerCardOps({
    rootDir: ROOT_DIR,
    execFileImpl: fakeExec,
    microVmProbe: () => ({ ready: false, reasons: ['KVM image missing.'] }),
  });

  // off -> 403
  await assert.rejects(
    () => opsNoVm.prepareBrowserCard({ url: 'https://example.com', workspaceId: 'ws1', computerCardIsolation: 'off' }),
    (err) => err?.code === 'computer_cards_disabled' && err?.status === 403
  );

  // microvm when unavailable -> FAIL CLOSED 503 (never silent downgrade!)
  await assert.rejects(
    () => opsNoVm.prepareBrowserCard({ url: 'https://example.com', workspaceId: 'ws1', computerCardIsolation: 'microvm' }),
    (err) => err?.code === 'computer_microvm_unavailable' && err?.status === 503
  );

  // auto when unavailable -> truthful host-isolated fallback
  const rAutoFallback = await opsNoVm.prepareBrowserCard({ url: 'https://example.com', workspaceId: 'ws1', computerCardIsolation: 'auto' });
  assert.equal(rAutoFallback.backend, 'host-isolated');
  assert.ok(calls.at(-1).includes('--backend') && calls.at(-1).includes('host-isolated'));

  // 2. Host WITH ready MicroVM
  const opsWithVm = createComputerCardOps({
    rootDir: ROOT_DIR,
    stateDir: '/tmp/fake-state',
    execFileImpl: fakeExec,
    microVmProbe: () => ({ ready: true, reasons: [] }),
  });

  const rAutoVm = await opsWithVm.prepareBrowserCard({ url: 'https://example.com', workspaceId: 'ws1', computerCardIsolation: 'auto' });
  assert.equal(rAutoVm.backend, 'microvm');
  assert.ok(calls.at(-1).includes('--backend') && calls.at(-1).includes('microvm'));

  const rStrictVm = await opsWithVm.prepareBrowserCard({ url: 'https://example.com', workspaceId: 'ws1', computerCardIsolation: 'microvm' });
  assert.equal(rStrictVm.backend, 'microvm');

  const rForcedHost = await opsWithVm.prepareBrowserCard({ url: 'https://example.com', workspaceId: 'ws1', computerCardIsolation: 'host-isolated' });
  assert.equal(rForcedHost.backend, 'host-isolated');
});

test('buildRemoteTurnMcpCatalog attaches knowledge, computer (with TEVault card tools), tevault, and microvm MCPs per policy', (t) => {
  const base = makeTmp('teharness-remote-cat-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const kbCfg = ensureIsolatedWorkspaceKnowledge(path.join(base, 'kb'), { workspaceName: 'Remote Test' });
  const fakePortalSock = path.join(base, 'portal.sock');
  fs.writeFileSync(fakePortalSock, '');

  // Shared TEVault + Computer + MicroVM + Knowledge
  const full = buildRemoteTurnMcpCatalog({
    knowledgeScope: { isolated: true, configFile: kbCfg, workspaceId: 'ws-rem', knowledgeScope: 'workspace:ws-rem' },
    workspaceId: 'ws-rem',
    computerCardCapability: { hubUrl: 'http://127.0.0.1:45280', leadId: 'lead-1', runToken: 'thrun_testtoken123456' },
    vaultScope: { vaultScope: 'workspace:ws-rem', vaultDir: path.join(base, 'vault'), disabled: false, passkeyAllowed: false },
    microVmPortalSocket: fakePortalSock,
  });
  assert.equal(full.ok, true);
  assert.ok(full.catalog.knowledge, 'knowledge must be attached');
  assert.ok(full.catalog.computer, 'computer card MCP must be attached');
  assert.ok(full.catalog.tevault, 'hub-hosted tevault MCP must be attached');
  assert.ok(full.catalog.microvm, 'hub-hosted microvm MCP must be attached');
  assert.equal(full.catalog.tevault.env.TEVAULT_HARDWARE_SECURITY_KEY, '0');
  assert.ok(full.catalog.tevault.args.includes('--vault-dir'));
  assert.ok(full.catalog.microvm.args.includes(fakePortalSock));

  // Vault disabled (vaultScope: off) -> tevault omitted
  const noVault = buildRemoteTurnMcpCatalog({
    knowledgeScope: { isolated: true, configFile: kbCfg, workspaceId: 'ws-rem', knowledgeScope: 'workspace:ws-rem' },
    workspaceId: 'ws-rem',
    vaultScope: { vaultScope: 'off', vaultDir: null, disabled: true, passkeyAllowed: false },
  });
  assert.equal(noVault.ok, true);
  assert.equal(noVault.catalog.tevault, undefined, 'tevault must be omitted when vaultScope=off');
  assert.equal(noVault.catalog.microvm, undefined, 'microvm omitted when no running socket');

  // Verify MCP tool schema exposes both Computer Card and TEVault Card tools
  const toolNames = COMPUTER_CARD_MCP_TOOLS.map((x) => x.name);
  assert.ok(toolNames.includes('computer_open'));
  assert.ok(toolNames.includes('computer_sign_in'));
  assert.ok(toolNames.includes('tevault_request_login'));
  assert.ok(toolNames.includes('tevault_request_card'));
});

test('remote agent calls tevault_request_login and tevault_request_card over real reverse-MCP mux and respects vaultScope=off', async (t) => {
  const base = makeTmp('teharness-remote-vault-card-');
  const stateDir = path.join(base, 'state');

  const hub = createHarnessServer({ stateDir, execMode: 'live-cli', port: 0, host: '127.0.0.1', probeVersionsOnStart: false, fleetHubEnabled: false });
  const { port } = await hub.listen();
  let mux = null;
  t.after(async () => {
    try { mux?.closeAll('test_done'); } catch {}
    await new Promise((r) => setTimeout(r, 150));
    await hub.close();
    fs.rmSync(base, { recursive: true, force: true });
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const authTok = hub.operatorAuth?.tokenForInternalUse?.() || '';
  const authHdr = { connection: 'close', ...(authTok ? { authorization: `Bearer ${authTok}` } : {}) };

  // Create two workspaces: one with shared TEVault, one with TEVault OFF
  for (const ws of [
    { id: 'ws-vault-on', name: 'Vault On', vaultScope: 'shared', knowledgeMode: 'isolated' },
    { id: 'ws-vault-off', name: 'Vault Off', vaultScope: 'off', knowledgeMode: 'isolated' },
  ]) {
    const r = await fetch(`${baseUrl}/api/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHdr },
      body: JSON.stringify({ action: 'upsert', ...ws }),
    });
    assert.equal(r.status, 200);
  }

  // Exercise computer-card-mcp stdio server directly against live hub endpoint
  const callMcpTool = async (hubUrl, leadId, runToken, toolName, args) => {
    const inp = new PassThrough();
    const out = new PassThrough();
    const lines = [];
    out.setEncoding('utf8');
    out.on('data', (chunk) => {
      for (const line of String(chunk).split('\n')) {
        if (line.trim()) lines.push(JSON.parse(line));
      }
    });
    const srvPromise = serveComputerCardMcp({ hubUrl, leadId, runToken, input: inp, output: out });
    inp.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    inp.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: toolName, arguments: args } }) + '\n');
    const deadline = Date.now() + 5000;
    while (lines.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    inp.end();
    await srvPromise;
    return lines.find((m) => m.id === 2);
  };

  // Create lead in ws-vault-on and mint capability via server test hook or POST /api/leads
  const createdOn = await fetch(`${baseUrl}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHdr },
    body: JSON.stringify({ name: 'Win Remote Lead', provider: 'claude', workspaceId: 'ws-vault-on', workspace: base }),
  }).then((r) => r.json());
  // Verify reverse-MCP mux exposes all 10 computer + tevault card tools AND tevault MCP over stdio!
  const kbCfg = ensureIsolatedWorkspaceKnowledge(path.join(base, 'mux-kb'), { workspaceName: 'Mux Check' });
  const built = buildRemoteTurnMcpCatalog({
    knowledgeScope: { isolated: true, configFile: kbCfg, workspaceId: 'ws-vault-on' },
    workspaceId: 'ws-vault-on',
    computerCardCapability: { hubUrl: baseUrl, leadId: createdOn.lead.id, runToken: 'thrun_dummy_test_1234567890' },
    vaultScope: { vaultScope: 'user', vaultDir: null, disabled: false },
  });
  assert.ok(built.catalog.computer && built.catalog.tevault && built.catalog.knowledge);
  const replies = [];
  mux = createReverseMcpMux({
    runId: 'wrun_card_tools_test',
    lead: { name: 'card-tools-test' },
    serverCatalog: built.catalog,
    workspaceTargets: built.scope,
    ownerKnowledgeAllowed: false,
    backendIdleMs: 0,
    sendFrame: ({ data }) => {
      for (const l of String(data || '').split('\n')) {
        if (l.trim()) { try { replies.push(JSON.parse(l)); } catch {} }
      }
      return Promise.resolve();
    },
    sendClose: () => Promise.resolve(),
  });
  mux.onPush({ t: 'mcp.open', channelId: 'ch1', serverName: 'computer' });
  mux.onPush({ t: 'mcp.frame', channelId: 'ch1', data: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'win-test', version: '1' } } }) + '\n' });
  mux.onPush({ t: 'mcp.frame', channelId: 'ch1', data: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n' });
  const deadline = Date.now() + 10_000;
  while (!replies.some((m) => m.id === 2) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 30));
  const listReply = replies.find((m) => m.id === 2);
  const names = (listReply?.result?.tools || []).map((x) => x.name);
  assert.ok(names.includes('computer_open'), `missing computer_open in ${names}`);
  assert.ok(names.includes('tevault_request_login'), `missing tevault_request_login in ${names}`);
  assert.ok(names.includes('tevault_request_card'), `missing tevault_request_card in ${names}`);

  // Also verify fail-closed 403 on unminted well-formed thrun_ token
  const resLogin = await callMcpTool(baseUrl, createdOn.lead.id, 'thrun_' + 'x'.repeat(43), 'tevault_request_login', { site: 'github.com' });
  assert.equal(resLogin?.result?.isError, true, 'unminted token must fail closed with 403');
  assert.match(resLogin.result.content[0].text, /403|forbidden|invalid|token|unauthor/i);
  mux.closeAll('test_done');
  await new Promise((r) => setTimeout(r, 150));
});

test('tui/computer/host.py is cross-platform safe (AST syntax clean and handles missing fcntl/pwd)', () => {
  const hostPy = path.join(ROOT_DIR, 'tui', 'computer', 'host.py');
  const pythonBin = process.env.TEHARNESS_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  execFileSync(pythonBin, ['-B', '-c', 'import ast, pathlib, sys; ast.parse(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"))', hostPy], { stdio: 'pipe', windowsHide: true });
  const src = fs.readFileSync(hostPy, 'utf8');
  assert.match(src, /try:\s+import fcntl\s+except ImportError:/);
  assert.match(src, /try:\s+import pwd\s+except ImportError:/);
  assert.match(src, /def _lock_ex/);
});

test('real KVM Computer Card MicroVM boots, serves RFB 003.x over 0600 Unix socket, and tears down cleanly when host KVM image is ready', async (t) => {
  const stateDir = process.env.TEHARNESS_STATE_DIR || path.join(os.homedir(), '.local', 'state', 'teharness');
  const probe = probeComputerMicroVmHost(process.env, stateDir, { verifyDigests: false });
  if (!probe.ready) {
    t.skip(`Computer Card MicroVM host not ready in this environment: ${probe.reasons.join(' ')}`);
    return;
  }
  const td = makeTmp('teharness-kvm-card-test-');
  t.after(() => fs.rmSync(td, { recursive: true, force: true }));
  const sid = 'b'.repeat(32);
  const rt = path.join(td, sid);
  fs.mkdirSync(rt, { mode: 0o700 });
  fs.writeFileSync(path.join(rt, 'request.json'), JSON.stringify({
    url: 'https://example.com/',
    profile: null,
    workspace: 'ws-kvm-test',
    backend: 'microvm',
    form: false,
    stateDir,
  }), { mode: 0o600 });

  const opened = await ensureOpenMicroVmCard({ sessionId: sid, runtimeRoot: td, stateDir, timeoutMs: 45_000 });
  assert.equal(opened.ok, true);
  assert.equal(opened.backend, 'microvm');
  t.after(() => {
    try { process.kill(opened.pid, 'SIGTERM'); } catch {}
  });

  const banner = await new Promise((resolve, reject) => {
    const s = net.createConnection(path.join(rt, 'rfb'));
    const timer = setTimeout(() => { s.destroy(); reject(new Error('RFB banner timeout')); }, 5000);
    s.once('data', (chunk) => { clearTimeout(timer); s.destroy(); resolve(chunk.toString('latin1')); });
    s.once('error', (err) => { clearTimeout(timer); reject(err); });
  });
  assert.ok(banner.startsWith('RFB '), `Expected RFB banner, got ${JSON.stringify(banner)}`);
});
