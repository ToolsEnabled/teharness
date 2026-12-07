import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import WebSocket from '../tui/computer/ws/index.js';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { createConnectHubProxy } from '../server/lib/remote-tui.mjs';
import { createReverseMcpMux } from '../server/lib/mcp-reverse-mux.mjs';
import { buildRemoteTurnMcpCatalog } from '../server/lib/remote-turn-knowledge.mjs';
import { ensureIsolatedWorkspaceKnowledge } from '../server/lib/workspace-knowledge.mjs';
import { takeComputerOpenDirective, computerCardWorkflowGuidance, buildFormCompletionWorkflowPrompt, buildSignInWorkflowPrompt } from '../server/lib/website-sign-in.mjs';
import { normalizeComputerHttpsUrl } from '../server/lib/computer-card-ops.mjs';
import { RUN_TOKEN_HEADER } from '../server/lib/worker-delegation.mjs';
import { rmDirResilient } from './helpers/cleanup.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeFakeRfbChild({ greeting = 'RFB 003.008\n', onWrite = null } = {}) {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let killed = false;
  stdin.on('data', (chunk) => {
    onWrite?.(Buffer.from(chunk));
  });
  queueMicrotask(() => {
    if (!killed) stdout.write(greeting);
  });
  const obj = Object.assign(emitter, {
    stdin,
    stdout,
    kill() {
      if (killed) return;
      killed = true;
      try { stdin.end(); } catch {}
      try { stdout.end(); } catch {}
      emitter.emit('exit', 0);
    },
  });
  Object.defineProperty(obj, 'killed', { get: () => killed, enumerable: true });
  return obj;
}

function authHeaders(hub, extra = {}) {
  return {
    authorization: `Bearer ${hub.operatorAuth.tokenForInternalUse()}`,
    ...extra,
  };
}

async function jsonPost(url, pathname, body, headers = {}) {
  const res = await fetch(`${url}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, headers: res.headers, body: data };
}

test('hub-served Computer Card viewer enforces single-use tickets, cookie scoping, same-origin WS, and clean teardown', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-viewer-hub-'));
  const cardId = 'a'.repeat(32);
  const missingId = 'b'.repeat(32);
  const spawnedChildren = [];
  const receivedFromClient = [];
  const hub = createHarnessServer({
    stateDir,
    port: 0,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    fleetHubEnabled: false,
    operatorAuth: 'required',
    computerCardExists: (id) => id === cardId,
    computerStreamSpawner: (id) => {
      assert.equal(id, cardId);
      const child = makeFakeRfbChild({
        greeting: 'RFB 003.008\n',
        onWrite: (buf) => {
          receivedFromClient.push(buf.toString('utf8'));
          child.stdout.write(`ECHO:${buf.toString('utf8')}`);
        },
      });
      spawnedChildren.push(child);
      return child;
    },
  });
  const { url } = await hub.listen();
  t.after(async () => {
    await hub.close();
    rmDirResilient(stateDir);
  });

  // Unauthenticated ticket request -> 401
  const noAuth = await jsonPost(url, '/api/computer/viewer-ticket', { cardId });
  assert.equal(noAuth.status, 401);

  // Cross-site / proxied ticket request -> 403
  const crossSite = await jsonPost(url, '/api/computer/viewer-ticket', { cardId }, authHeaders(hub, { origin: 'https://evil.example' }));
  assert.equal(crossSite.status, 403);
  const forwarded = await jsonPost(url, '/api/computer/viewer-ticket', { cardId }, authHeaders(hub, { 'x-forwarded-for': '203.0.113.10' }));
  assert.equal(forwarded.status, 403);

  // Invalid or missing card -> 400 / 404
  assert.equal((await jsonPost(url, '/api/computer/viewer-ticket', { cardId: 'bad' }, authHeaders(hub))).status, 400);
  assert.equal((await jsonPost(url, '/api/computer/viewer-ticket', { cardId: missingId }, authHeaders(hub))).status, 404);

  // Valid ticket minting (must NOT leak operator token)
  const minted = await jsonPost(url, '/api/computer/viewer-ticket', { cardId }, authHeaders(hub));
  assert.equal(minted.status, 200);
  assert.equal(minted.body.ok, true);
  assert.match(minted.body.openPath, /^\/computer\/open\/[a-f0-9]{64}$/);
  assert.match(minted.body.mount, /^\/computer\/v\/[a-f0-9]{48}$/);
  assert.equal(JSON.stringify(minted.body).includes(hub.operatorAuth.tokenForInternalUse()), false);

  // Redeem once -> 200 + HttpOnly SameSite=Strict cookie + frame-ancestors 'self'
  const firstOpen = await fetch(`${url}${minted.body.openPath}`);
  assert.equal(firstOpen.status, 200);
  const setCookie = firstOpen.headers.get('set-cookie') || '';
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Strict/i);
  assert.match(firstOpen.headers.get('content-security-policy') || '', /frame-ancestors 'self'/);
  const cookiePair = setCookie.split(';')[0];

  // Second redeem of same one-time token -> 403
  const secondOpen = await fetch(`${url}${minted.body.openPath}`);
  assert.equal(secondOpen.status, 403);

  // Assets require cookie; traversal refused
  assert.equal((await fetch(`${url}${minted.body.mount}/`)).status, 403);
  for (const asset of ['/', '/frame.css', '/frame.js', '/novnc/view.html', '/novnc/core/rfb.js']) {
    const r = await fetch(`${url}${minted.body.mount}${asset}`, { headers: { cookie: cookiePair } });
    assert.equal(r.status, 200, asset);
  }
  const ready = await fetch(`${url}${minted.body.mount}/ready`, {
    method: 'POST',
    headers: { cookie: cookiePair, origin: url },
  });
  assert.equal(ready.status, 204);

  // WebSocket rejects missing cookie or wrong origin
  const wsUrl = `${url.replace(/^http/, 'ws')}${minted.body.mount}/api/computer/socket`;
  await assert.rejects(async () => {
    const badWs = new WebSocket(wsUrl, { origin: 'https://evil.example', headers: { cookie: cookiePair } });
    await once(badWs, 'open');
  });
  await assert.rejects(async () => {
    const noCookieWs = new WebSocket(wsUrl, { origin: url });
    await once(noCookieWs, 'open');
  });

  // Valid WS streams RFB bidirectionally and kills child on disconnect
  const ws = new WebSocket(wsUrl, { origin: url, headers: { cookie: cookiePair } });
  const [greeting] = await once(ws, 'message');
  assert.equal(Buffer.from(greeting).toString('utf8'), 'RFB 003.008\n');
  ws.send(Buffer.from('CLIENT-HELLO'));
  const [echo] = await once(ws, 'message');
  assert.equal(Buffer.from(echo).toString('utf8'), 'ECHO:CLIENT-HELLO');
  assert.deepEqual(receivedFromClient, ['CLIENT-HELLO']);

  ws.close();
  await once(ws, 'close');
  for (let i = 0; i < 20 && !spawnedChildren[0]?.killed; i += 1) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(spawnedChildren.length, 1);
  assert.equal(spawnedChildren[0].killed, true);
});

test('Connect TUI proxy bridges Computer Card RFB streams over HTTP /api/computer/bridge without SSH', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-connect-bridge-'));
  const cardId = 'e'.repeat(32);
  const spawnedChildren = [];
  const hub = createHarnessServer({
    stateDir,
    port: 0,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    fleetHubEnabled: false,
    operatorAuth: 'required',
    computerCardExists: (id) => id === cardId,
    computerStreamSpawner: () => {
      const child = makeFakeRfbChild({
        greeting: 'RFB 003.008\n',
        onWrite: (buf) => child.stdout.write(`BRIDGE:${buf.toString('utf8')}`),
      });
      spawnedChildren.push(child);
      return child;
    },
  });
  const { url: hubUrl } = await hub.listen();

  // Fake Connect host forwarding /teharness/v1/hub/* to the real hub HTTP server (mirrors connect-relay.mjs)
  const fakeHost = {
    peers: () => [{ relayPairId: 'pair-hub-1', peerDeviceId: 'dev-hub', state: 'connected' }],
    probe: async () => ({ name: 'TestHub', platform: process.platform, hasHub: true, clis: [] }),
    request: async (_pairId, method, reqPath, { headers = {}, rawBody = null } = {}) => {
      const prefix = '/teharness/v1/hub';
      const rel = reqPath.startsWith(prefix) ? reqPath.slice(prefix.length) : reqPath;
      const res = await fetch(`${hubUrl}${rel}`, {
        method,
        headers: { ...headers, authorization: `Bearer ${hub.operatorAuth.tokenForInternalUse()}` },
        body: rawBody && !['GET', 'HEAD'].includes(method) ? rawBody : undefined,
      });
      const buf = Buffer.from(await res.arrayBuffer());
      return {
        status: res.status,
        headers: { 'content-type': res.headers.get('content-type') || 'application/json' },
        body: buf,
      };
    },
  };

  const proxy = await createConnectHubProxy({ host: fakeHost, peerSelector: 'TestHub', pollIdleMs: 5000 });
  t.after(async () => {
    await proxy.close();
    await hub.close();
    rmDirResilient(stateDir);
  });

  // TUI requests viewer ticket from local Connect proxy
  const minted = await jsonPost(proxy.url, '/api/computer/viewer-ticket', { cardId }, {
    authorization: `Bearer ${proxy.operatorToken}`,
  });
  assert.equal(minted.status, 200);
  assert.equal(minted.body.ok, true);
  assert.equal(minted.body.transport, 'connect-bridge');
  assert.match(minted.body.openPath, /^\/computer\/open\/[a-f0-9]{64}$/);

  // Browser redeems local proxy ticket and connects WS -> streams RFB across Connect HTTP bridge
  const openRes = await fetch(`${proxy.url}${minted.body.openPath}`);
  assert.equal(openRes.status, 200);
  const cookiePair = (openRes.headers.get('set-cookie') || '').split(';')[0];
  const wsUrl = `${proxy.url.replace(/^http/, 'ws')}${minted.body.mount}/api/computer/socket`;
  const ws = new WebSocket(wsUrl, { origin: proxy.url, headers: { cookie: cookiePair } });
  const [greeting] = await once(ws, 'message');
  assert.equal(Buffer.from(greeting).toString('utf8'), 'RFB 003.008\n');
  ws.send(Buffer.from('CONNECT-PING'));
  const [reply] = await once(ws, 'message');
  assert.equal(Buffer.from(reply).toString('utf8'), 'BRIDGE:CONNECT-PING');
  ws.close();
  await once(ws, 'close');
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(spawnedChildren.length, 1);
  assert.equal(spawnedChildren[0].killed, true);
});

test('viewer.mjs opens single-use hub ticket via stdin without SSH or Firefox-only dependency', async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'th-viewer-stdin-'));
  t.after(() => rmDirResilient(temp));

  // No firefox on PATH — only google-chrome stub to prove cross-browser fallback works
  fs.writeFileSync(
    path.join(temp, 'google-chrome'),
    '#!/bin/sh\nprintf "%s\\n" "$@" > "$HOME/launched.txt"\n',
    { mode: 0o700 },
  );
  const cardId = 'f'.repeat(32);
  const ticketUrl = `http://127.0.0.1:45281/computer/open/${'9'.repeat(64)}`;
  const child = spawn(process.execPath, [path.join(ROOT, 'tui', 'computer', 'viewer.mjs'), cardId], {
    env: {
      ...process.env,
      HOME: temp,
      TMPDIR: temp,
      DISPLAY: ':99',
      PATH: temp,
      TEHARNESS_COMPUTER_TICKET_STDIN: '1',
    },
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  child.stdin.end(JSON.stringify({ viewerUrl: ticketUrl }) + '\n');
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
  const launched = fs.readFileSync(path.join(temp, 'launched.txt'), 'utf8');
  assert.match(launched, new RegExp(ticketUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('hub-bridged computer MCP over mcp-reverse-mux lets remote Connect leads launch, inspect, fill, and sign in with strict workspace & READ-mode isolation', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-remote-comp-mcp-'));
  const kbDir = path.join(stateDir, 'kb');
  const kbConfig = ensureIsolatedWorkspaceKnowledge(kbDir, { workspaceName: 'Remote MCP Test' });
  const cards = new Map();
  let cardCounter = 0;
  const formCalls = [];

  const mockCardOps = {
    async prepareBrowserCard({ url, workspaceId }) {
      const clean = normalizeComputerHttpsUrl(url);
      if (!clean) throw Object.assign(new Error('Invalid HTTPS URL'), { code: 'invalid_url', status: 400 });
      const cardId = String(++cardCounter).padStart(32, 'a');
      cards.set(cardId, { cardId, url: clean, mode: 'browser', workspace: workspaceId, ready: true, closed: false });
      return { ok: true, cardId, url: clean, mode: 'browser', workspaceId, directive: `[TEHarness computer: ${cardId}]` };
    },
    async openFormCard({ url, workspaceId, fromCard }) {
      const clean = normalizeComputerHttpsUrl(url);
      if (!clean) throw Object.assign(new Error('Invalid HTTPS URL'), { code: 'invalid_url', status: 400 });
      if (fromCard && cards.get(fromCard)?.workspace !== workspaceId) {
        throw Object.assign(new Error('Cross-workspace card forbidden'), { code: 'card_workspace_mismatch', status: 403 });
      }
      const cardId = String(++cardCounter).padStart(32, 'b');
      cards.set(cardId, { cardId, url: clean, mode: 'form', workspace: workspaceId, ready: true, closed: false, formOpen: true, fromCard });
      return { ok: true, cardId, url: clean, mode: 'form', workspaceId, directive: `[TEHarness computer: ${cardId}]` };
    },
    async inspectFormCard({ cardId, workspaceId }) {
      const c = cards.get(cardId);
      if (!c) throw Object.assign(new Error('Card not found'), { code: 'card_not_found', status: 404 });
      if (c.workspace !== workspaceId) throw Object.assign(new Error('Wrong workspace'), { code: 'card_workspace_mismatch', status: 403 });
      formCalls.push({ action: 'inspect', cardId, workspaceId });
      return { ok: true, cardId, url: c.url, title: 'Portal Form', fields: [{ name: 'org', type: 'text' }] };
    },
    async fillFormCard({ cardId, workspaceId, steps }) {
      const c = cards.get(cardId);
      if (!c) throw Object.assign(new Error('Card not found'), { code: 'card_not_found', status: 404 });
      if (c.workspace !== workspaceId) throw Object.assign(new Error('Wrong workspace'), { code: 'card_workspace_mismatch', status: 403 });
      formCalls.push({ action: 'fill', cardId, workspaceId, steps });
      return { ok: true, cardId, filled: steps.length };
    },
    async navigateFormCard({ cardId, workspaceId, url }) {
      const c = cards.get(cardId);
      if (!c) throw Object.assign(new Error('Card not found'), { code: 'card_not_found', status: 404 });
      if (c.workspace !== workspaceId) throw Object.assign(new Error('Wrong workspace'), { code: 'card_workspace_mismatch', status: 403 });
      const clean = normalizeComputerHttpsUrl(url);
      if (!clean) throw Object.assign(new Error('Invalid URL'), { code: 'invalid_url', status: 400 });
      c.url = clean;
      return { ok: true, cardId, url: clean };
    },
    async screenshotFormCard({ cardId, workspaceId }) {
      const c = cards.get(cardId);
      if (!c) throw Object.assign(new Error('Card not found'), { code: 'card_not_found', status: 404 });
      if (c.workspace !== workspaceId) throw Object.assign(new Error('Wrong workspace'), { code: 'card_workspace_mismatch', status: 403 });
      return { ok: true, cardId, path: '/tmp/mock.png', sizeBytes: 1234 };
    },
    async closeCard({ cardId, workspaceId }) {
      const c = cards.get(cardId);
      if (!c) throw Object.assign(new Error('Card not found'), { code: 'card_not_found', status: 404 });
      if (c.workspace !== workspaceId) throw Object.assign(new Error('Wrong workspace'), { code: 'card_workspace_mismatch', status: 403 });
      c.closed = true;
      return { ok: true, cardId, closed: true };
    },
    cardStatus({ cardId, workspaceId, trackedCards }) {
      if (cardId) {
        const c = cards.get(cardId);
        if (!c) throw Object.assign(new Error('Card not found'), { code: 'card_not_found', status: 404 });
        if (c.workspace !== workspaceId) throw Object.assign(new Error('Wrong workspace'), { code: 'card_workspace_mismatch', status: 403 });
        return { ok: true, card: c };
      }
      return { ok: true, cards: trackedCards || [] };
    },
  };

  let capturedConnectSubmits = [];
  let activeRemoteResolve = null;
  const fakeConnectTransport = {
    async probe() {
      return {
        ok: true,
        platform: 'win32',
        clis: ['codex', 'claude'],
        reverseMcpCapabilities: { gemini: true },
        workAllowed: true,
      };
    },
    async call(pairId, method, payload, opts) {
      if (method === 'submit') {
        capturedConnectSubmits.push({ pairId, payload, opts });
        const cid = `fc_${crypto.randomBytes(8).toString('hex')}`;
        return { ok: true, contract: { contractId: cid, status: 'in_progress' } };
      }
      if (method === 'inspect') {
        if (activeRemoteResolve) return activeRemoteResolve();
        return { ok: true, contract: { contractId: payload.contractId, status: 'in_progress' } };
      }
      return { ok: true };
    },
    async attachWorkerMcpMux() { return { ok: true, pid: process.pid }; },
    async ensureWorkerMcpMux() { return { ok: true, pid: process.pid }; },
    workerMcpMuxAlive() { return false; },
    stopWorkerMcpMux() {},
  };

  const hub = createHarnessServer({
    stateDir,
    port: 0,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    fleetHubEnabled: false,
    operatorAuth: 'required',
    computerCardOps: mockCardOps,
    directConnectWorkTransport: fakeConnectTransport,
    prepareComputer: async (url) => {
      const cardId = String(++cardCounter).padStart(32, 'c');
      cards.set(cardId, { cardId, url, mode: 'sign-in', workspace: 'ws-a', ready: true, closed: false });
      return cardId;
    },
    signInBrowser: async (flow) => ({
      state: 'waiting',
      reason: 'challenge',
      site: flow.site,
      account: flow.account || null,
      detail: 'Complete MFA in the inline Computer card.',
    }),
  });
  const { url } = await hub.listen();
  t.after(async () => {
    await hub.close();
    rmDirResilient(stateDir);
  });

  const wsA = await jsonPost(url, '/api/workspaces', { action: 'upsert', name: 'Alpha Work' }, authHeaders(hub));
  assert.ok([200, 201].includes(wsA.status), JSON.stringify(wsA.body));
  const wsAId = wsA.body.workspace.id;

  const leadA = await jsonPost(url, '/api/leads', { name: 'Workstation Lead A', provider: 'codex', workspaceId: wsAId }, authHeaders(hub));
  assert.equal(leadA.status, 201, JSON.stringify(leadA.body));
  const leadAId = leadA.body.lead.id;

  // Verify buildRemoteTurnMcpCatalog attaches BOTH knowledge AND computer without exposing secrets to peer list
  const fakeCap = { hubUrl: url, leadId: leadAId, runToken: 'thrun_' + 'x'.repeat(43) };
  const built = buildRemoteTurnMcpCatalog({
    knowledgeScope: { isolated: true, configFile: kbConfig, workspaceId: wsAId, knowledgeScope: `workspace:${wsAId}` },
    workspaceId: wsAId,
    computerCardCapability: fakeCap,
  });
  assert.equal(built.ok, true);
  assert.deepEqual(Object.keys(built.catalog).sort(), ['computer', 'knowledge']);
  assert.equal(built.catalog.computer.args[1], 'connector');
  assert.equal(built.catalog.computer.args[2], 'computer');
  assert.equal(built.catalog.computer.env.TEHARNESS_RUN_TOKEN, fakeCap.runToken);

  // Spin up real reverse-MCP mux serving `computer` over stdio -> hub loopback API!
  const pending = new Map();
  const buffers = new Map();
  const closes = [];
  const mux = createReverseMcpMux({
    runId: 'wrun_test_comp',
    lead: { name: 'remote-workstation-lead' },
    serverCatalog: built.catalog,
    workspaceTargets: built.scope,
    ownerKnowledgeAllowed: false,
    backendIdleMs: 0,
    sendFrame: ({ channelId, data }) => {
      const buf = (buffers.get(channelId) || '') + String(data || '');
      const parts = buf.split('\n');
      buffers.set(channelId, parts.pop());
      for (const line of parts) {
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        const waiter = pending.get(msg?.id);
        if (waiter) { pending.delete(msg.id); waiter(msg); }
      }
      return Promise.resolve();
    },
    sendClose: ({ reason }) => { closes.push(String(reason || '')); return Promise.resolve(); },
  });
  t.after(async () => {
    mux.closeAll('test_done');
    await mux.waitForReap(1500);
  });

  const rpc = (id, method, params) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`RPC timeout: ${method}`)); }, 15000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    mux.onPush({ t: 'mcp.frame', channelId: 'ch-comp-1', data: `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n` });
  });

  mux.onPush({ t: 'mcp.open', channelId: 'ch-comp-1', serverName: 'computer' });
  assert.deepEqual(closes, []);
  const init = await rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'win-cli', version: '1' } });
  assert.equal(init.result?.serverInfo?.name, 'teharness-computer');
  const listed = await rpc(2, 'tools/list', {});
  const toolNames = (listed.result?.tools || []).map((tool) => tool.name).sort();
  assert.deepEqual(toolNames, [
    'computer_close',
    'computer_fill',
    'computer_inspect',
    'computer_navigate',
    'computer_open',
    'computer_screenshot',
    'computer_sign_in',
    'computer_status',
    'tevault_request_card',
    'tevault_request_login',
  ]);

  // Calling with an unminted/unregistered run token MUST fail closed (403)
  const denied = await rpc(3, 'tools/call', {
    name: 'computer_open',
    arguments: { url: 'https://portal.example.test/' },
  });
  assert.equal(denied.result?.isError, true);
  assert.match(denied.result.content[0].text, /not authorized/i);
});

test('remote agent directive rail [TEHarness open-computer: ...] and workflow prompts work cleanly and safely', () => {
  const parsed = takeComputerOpenDirective('Opening dashboard for review.\n[TEHarness open-computer: https://portal.example.test/app]');
  assert.deepEqual(parsed, {
    url: 'https://portal.example.test/app',
    site: 'portal.example.test',
    text: 'Opening dashboard for review.',
  });

  // Fenced code blocks, non-HTTPS, and embedded credentials MUST be ignored
  assert.equal(takeComputerOpenDirective('```\n[TEHarness open-computer: https://portal.example.test/]\n```'), null);
  assert.equal(takeComputerOpenDirective('[TEHarness open-computer: http://insecure.example.test/]'), null);
  assert.equal(takeComputerOpenDirective('[TEHarness open-computer: https://user:pass@example.com/]'), null);

  // URL normalizer
  assert.equal(normalizeComputerHttpsUrl('github.com/login'), 'https://github.com/login');
  assert.equal(normalizeComputerHttpsUrl('http://example.com'), null);
  assert.equal(normalizeComputerHttpsUrl('javascript:alert(1)'), null);
  assert.equal(normalizeComputerHttpsUrl('https://user:pass@example.com/'), null);

  // Generic, public-safe workflow prompts (zero personal hostnames!)
  const remoteFormPrompt = buildFormCompletionWorkflowPrompt('Fill application', {
    signedIn: 'portal.example.test',
    signedInCardId: 'a'.repeat(32),
    remoteComputerMcp: true,
  });
  assert.match(remoteFormPrompt, /computer_open/);
  assert.match(remoteFormPrompt, /from_card: "a{32}"/);
  assert.match(remoteFormPrompt, /computer_inspect/);
  assert.match(remoteFormPrompt, /computer_fill/);

  const remoteSignInPrompt = buildSignInWorkflowPrompt('Check billing', {
    signedIn: 'portal.example.test',
    remoteComputerMcp: true,
  });
  assert.match(remoteSignInPrompt, /computer_sign_in/);

  const guidanceMcp = computerCardWorkflowGuidance({ hasMcp: true, remote: true, mode: 'ACT', microvm: true });
  assert.match(guidanceMcp, /computer_open/);
  assert.match(guidanceMcp, /never tell the user to switch computers/i);
  assert.doesNotMatch(guidanceMcp, /\/home\/|C:\\\\Users|127\.0\.0\.1|localhost:\d+/i);

  const guidanceNoMcp = computerCardWorkflowGuidance({ hasMcp: false, remote: true, mode: 'READ' });
  assert.match(guidanceNoMcp, /\[TEHarness open-computer:/);
  assert.match(guidanceNoMcp, /\[TEHarness sign-in:/);
});

test('live hub turn auto-attaches MCP-opened Computer Card, enforces READ/workspace boundaries, and resolves [TEHarness open-computer:] rail', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-live-comp-turn-'));
  const fakeBinDir = path.join(stateDir, 'bin');
  fs.mkdirSync(fakeBinDir, { recursive: true, mode: 0o700 });
  const cards = new Map();
  let nextCard = 0;

  // Fake claude stream-json CLI that reads its TEHARNESS_MCP_CONFIG catalog, exercises the REAL hub
  // /api/leads/:leadId/computer-card endpoint using the minted run token from servers.computer,
  // and replies WITHOUT echoing [TEHarness computer: ...] to prove hub auto-attachment!
  const fakeClaudePath = path.join(fakeBinDir, 'claude');
  fs.writeFileSync(fakeClaudePath, `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const mcpIdx = process.argv.indexOf('--mcp-config');
const cfgPath = (mcpIdx >= 0 ? process.argv[mcpIdx + 1] : null) || process.env.TEHARNESS_MCP_CONFIG;
async function handlePrompt(prompt) {
  const say = (text) => console.log(JSON.stringify({ type: 'result', is_error: false, result: text }));
  if (prompt.includes('DIRECTIVE_TEST')) {
    say('Here is the status page.\\n[TEHarness open-computer: https://status.example.test/live]');
    return;
  }
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const comp = cfg.mcpServers && cfg.mcpServers.computer;
  if (!comp) throw new Error('missing computer MCP in lead catalog');
  const url = comp.env.TEHARNESS_HUB_URL + '/api/leads/' + comp.env.TEHARNESS_LEAD_ID + '/computer-card';
  const hdrs = { 'content-type': 'application/json', 'x-teharness-run-token': comp.env.TEHARNESS_RUN_TOKEN };
  const openRes = await fetch(url, { method: 'POST', headers: hdrs, body: JSON.stringify({ action: 'open', url: 'https://app.example.test/settings', mode: 'browser' }) });
  const openData = await openRes.json();
  if (!openRes.ok || !openData.cardId) throw new Error('open failed: ' + JSON.stringify(openData));
  if (prompt.includes('READ_REFUSE_CHECK')) {
    const fillRes = await fetch(url, { method: 'POST', headers: hdrs, body: JSON.stringify({ action: 'fill', card_id: openData.cardId, steps: [{ selector: '#a', value: 'b' }] }) });
    say('READ_FILL_STATUS=' + fillRes.status);
    return;
  }
  const foreignMatch = /FOREIGN_CARD=([a-f0-9]{32})/.exec(prompt);
  if (foreignMatch) {
    const xwsRes = await fetch(url, { method: 'POST', headers: hdrs, body: JSON.stringify({ action: 'inspect', card_id: foreignMatch[1] }) });
    say('XWS_STATUS=' + xwsRes.status);
    return;
  }
  // Reply intentionally omits [TEHarness computer: ...] so hub auto-attach is tested!
  say('Opened the settings page for you.');
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  handlePrompt(line).catch((e) => { console.error(e.message); process.exit(1); });
});
`, { mode: 0o700 });

  const mockCardOps = {
    async prepareBrowserCard({ url, workspaceId }) {
      const cardId = String(++nextCard).padStart(32, 'd');
      cards.set(cardId, { cardId, url, workspace: workspaceId, mode: 'browser' });
      return { ok: true, cardId, url, mode: 'browser', workspaceId, directive: `[TEHarness computer: ${cardId}]` };
    },
    async inspectFormCard({ cardId, workspaceId }) {
      const c = cards.get(cardId);
      if (!c) throw Object.assign(new Error('not found'), { code: 'card_not_found', status: 404 });
      if (c.workspace !== workspaceId) throw Object.assign(new Error('wrong workspace'), { code: 'card_workspace_mismatch', status: 403 });
      return { ok: true, cardId };
    },
    async fillFormCard() { return { ok: true }; },
    async openFormCard() { return { ok: true }; },
    async navigateFormCard() { return { ok: true }; },
    async screenshotFormCard() { return { ok: true }; },
    async closeCard() { return { ok: true }; },
    cardStatus() { return { ok: true, cards: [] }; },
  };

  const origPath = process.env.PATH;
  process.env.PATH = `${fakeBinDir}:${origPath}`;
  const hub = createHarnessServer({
    stateDir,
    port: 0,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    fleetHubEnabled: false,
    operatorAuth: 'required',
    attachConnectors: true,
    computerCardOps: mockCardOps,
    readResources: () => ({ cpuCount: 16, cpuBusyPercent: 5, load1m: 1.0, totalMemBytes: 32e9, availMemBytes: 24e9, freeDiskBytes: 200e9 }),
  });
  const { url } = await hub.listen();
  t.after(async () => {
    process.env.PATH = origPath;
    await hub.close();
    rmDirResilient(stateDir);
  });

  const wsA = await jsonPost(url, '/api/workspaces', { action: 'upsert', name: 'Space A' }, authHeaders(hub));
  assert.ok([200, 201].includes(wsA.status), JSON.stringify(wsA.body));
  const wsAId = wsA.body.workspace.id;
  const foreignCardId = '9'.repeat(32);
  cards.set(foreignCardId, { cardId: foreignCardId, url: 'https://secret.example.test/', workspace: 'ws-other', mode: 'form' });

  const spawned = await jsonPost(url, '/api/leads', { name: 'Claude Lead', provider: 'claude', workspaceId: wsAId }, authHeaders(hub));
  assert.equal(spawned.status, 201, JSON.stringify(spawned.body));
  const leadId = spawned.body.lead.id;

  async function sendAndWait(text, mode = 'ACT') {
    const beforeState = await (await fetch(`${url}/api/state`, { headers: authHeaders(hub) })).json();
    const beforeCount = (beforeState.leads.find((l) => l.id === leadId)?.messages || []).filter((m) => m.role === 'assistant').length;
    const sent = await jsonPost(url, `/api/leads/${leadId}/message`, { text, mode }, authHeaders(hub));
    assert.ok([200, 202].includes(sent.status), JSON.stringify(sent.body));
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const stRes = await fetch(`${url}/api/state`, { headers: authHeaders(hub) });
      const st = await stRes.json();
      const lead = st.leads.find((l) => l.id === leadId);
      const assistants = (lead?.messages || []).filter((m) => m.role === 'assistant' && !m.streaming);
      const last = assistants.at(-1);
      if (lead?.status === 'ready' && !lead.queue?.length && assistants.length > beforeCount && last) return last;
      await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error('Timed out waiting for lead reply');
  }

  // 1. ACT turn calls computer_open via MCP endpoint -> hub auto-attaches [TEHarness computer: <id>]!
  const msg1 = await sendAndWait('Open settings page', 'ACT');
  assert.match(msg1.text, /Opened the settings page for you\.\n\[TEHarness computer: [a-f0-9]{32}\]$/);

  // 2. READ turn cannot call fill -> gets 403!
  const msg2 = await sendAndWait('READ_REFUSE_CHECK', 'READ');
  assert.match(msg2.text, /READ_FILL_STATUS=403/);

  // 3. Cross-workspace card inspect -> gets 403!
  const msg3 = await sendAndWait(`FOREIGN_CARD=${foreignCardId}`, 'ACT');
  assert.match(msg3.text, /XWS_STATUS=403/);

  // 4. [TEHarness open-computer: ...] directive rail materializes a real Computer Card!
  const msg4 = await sendAndWait('DIRECTIVE_TEST', 'ACT');
  // Wait briefly for async prepareOpenComputerForMessage to commit
  let updatedText = msg4.text;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !/\[TEHarness computer: [a-f0-9]{32}\]/.test(updatedText)) {
    await new Promise((r) => setTimeout(r, 60));
    const stRes = await fetch(`${url}/api/state`, { headers: authHeaders(hub) });
    const st = await stRes.json();
    const lead = st.leads.find((l) => l.id === leadId);
    updatedText = lead?.messages?.find((m) => m.id === msg4.id)?.text || '';
  }
  assert.doesNotMatch(updatedText, /open-computer:/);
  assert.match(updatedText, /Here is the status page\.\n\[TEHarness computer: [a-f0-9]{32}\]$/);
});

test('host.py and computerRuntimeDir with TEHARNESS_STRICT_RUNTIME_DIR=1 stay isolated and fail closed without falling back to /run/user/<uid>', async () => {
  if (process.platform !== 'linux') return;
  const hostPy = path.join(ROOT, 'tui', 'computer', 'host.py');
  const env = { ...process.env, TEHARNESS_STRICT_RUNTIME_DIR: '1' };
  delete env.XDG_RUNTIME_DIR;
  const res = spawnSync(process.env.TEHARNESS_PYTHON || 'python3', [hostPy, 'prepare', 'https://example.test/'], {
    env,
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /XDG_RUNTIME_DIR is required/);

  const { computerRuntimeDir } = await import('../bin/computer-command.mjs');
  const fakeRuntime = path.join(os.tmpdir(), 'th-strict-runtime-check');
  const sampleId = 'a'.repeat(32);
  assert.equal(
    computerRuntimeDir(sampleId, {
      platform: 'linux',
      env: { XDG_RUNTIME_DIR: fakeRuntime, TEHARNESS_STRICT_RUNTIME_DIR: '1' },
      getuid: () => 1000,
    }),
    path.join(fakeRuntime, 'teharness-computer', sampleId),
  );
  assert.throws(
    () => computerRuntimeDir(sampleId, { platform: 'linux', env: { TEHARNESS_STRICT_RUNTIME_DIR: '1' }, getuid: () => 1000 }),
    /XDG_RUNTIME_DIR is required/,
  );
});

test('MicroVM-enrolled workspace lead MCP catalog mounts both microvm and computer MCP servers cleanly', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-microvm-comp-cat-'));
  const workDir = path.join(stateDir, 'ws');
  fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const fakeSock = path.join(stateDir, 'portal.sock');
  const hub = createHarnessServer({
    stateDir,
    port: 0,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    fleetHubEnabled: false,
    operatorAuth: 'required',
  });
  const { url } = await hub.listen();
  t.after(async () => {
    await hub.close();
    rmDirResilient(stateDir);
  });

  const cat = hub.fleetHubBridge.ensureLeadMcpCatalog({
    leadId: 'lead-microvm-1',
    provider: 'claude',
    cwd: workDir,
    mode: 'ACT',
    workspaceId: 'ws-microvm-test',
    microVmPortalSocket: fakeSock,
    computerCardCapability: {
      hubUrl: url,
      leadId: 'lead-microvm-1',
      runToken: 'thrun_' + 'm'.repeat(43),
      workspaceId: 'ws-microvm-test',
    },
  });
  assert.ok(cat.serverNames.includes('microvm'), 'microvm MCP registered');
  assert.ok(cat.serverNames.includes('computer'), 'computer MCP registered');
  const parsed = JSON.parse(fs.readFileSync(cat.catalogPath, 'utf8'));
  assert.equal(parsed.mcpServers.microvm.env.TEHARNESS_MICROVM_PORTAL_SOCK, fakeSock);
  assert.equal(parsed.mcpServers.computer.env.TEHARNESS_HUB_URL, url);
  assert.equal(parsed.mcpServers.computer.env.TEHARNESS_LEAD_ID, 'lead-microvm-1');
  assert.equal(parsed.mcpServers.computer.env.TEHARNESS_WORKSPACE_ID, 'ws-microvm-test');
});

test('Connect remote lead receives computer MCP over real detached reverse-MCP mux (zero hub secret in objective), auto-attaches card, and continues signed-in tasks', async (t) => {
  const tokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-comp-broker-'));
  const tokenFile = path.join(tokenDir, 'bridge.token');
  const brokerToken = 'test-connect-broker-token-comp-card';
  fs.writeFileSync(tokenFile, `${brokerToken}\n`, { mode: 0o600 });

  const winPair = 'pair-11223344556677889900aabbccddeeff';
  const devices = {
    [winPair]: {
      pairId: winPair,
      name: 'WIN-WORKSTATION',
      state: 'connected',
      allowWorkers: true,
      workAllowed: true,
      folder: 'D:\\Work\\remote-box',
      platform: 'win32',
      arch: 'x64',
      cliCapabilities: { claude: true, codex: true, grok: true, gemini: true },
      reverseMcpCapabilities: { gemini: true },
      resources: { cpuCount: 16, cpuBusyPercent: 5, totalMemBytes: 32e9, availMemBytes: 24e9, freeDiskBytes: 200e9 },
    },
  };

  const openStreams = new Set();
  const runStreams = new Map();
  const submitted = [];
  const contracts = new Map();
  const mcpFrames = [];
  const mcpCloses = [];
  let seq = 0;

  const pushMcpEvent = (ev) => {
    const line = JSON.stringify(ev) + '\n';
    const target = ev.runId ? runStreams.get(ev.runId) : null;
    if (target) {
      try { target.write(line); } catch {}
      return;
    }
    for (const s of openStreams) {
      try { s.write(line); } catch {}
    }
  };

  const waitMcpResponse = (id, timeoutMs = 10000) => new Promise((resolve, reject) => {
    const check = () => {
      for (const f of mcpFrames) {
        const lines = String(f.data || '').split('\n').filter(Boolean);
        for (const l of lines) {
          try {
            const parsed = JSON.parse(l);
            if (parsed.id === id) return parsed;
          } catch {}
        }
      }
      return null;
    };
    const existing = check();
    if (existing) return resolve(existing);
    const deadline = Date.now() + timeoutMs;
    const iv = setInterval(() => {
      const hit = check();
      if (hit) { clearInterval(iv); resolve(hit); }
      else if (Date.now() > deadline) { clearInterval(iv); reject(new Error(`Timed out waiting for MCP id=${id} (streams=${openStreams.size}, runStreams=${[...runStreams.keys()].join(',')}, frames=${mcpFrames.length}, closes=${JSON.stringify(mcpCloses)})`)); }
    }, 30);
    iv.unref?.();
  });

  const brokerServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if ((req.headers.authorization || '') !== `Bearer ${brokerToken}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      const { op, pairId, params = {} } = body;
      if (String(req.url || '').startsWith('/v1/device/events')) {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write('\n');
        openStreams.add(res);
        if (body.runId) runStreams.set(body.runId, res);
        res.on('close', () => {
          openStreams.delete(res);
          if (body.runId && runStreams.get(body.runId) === res) runStreams.delete(body.runId);
        });
        return;
      }
      if (req.url === '/v1/device/call' && op === 'mcp.frame') {
        mcpFrames.push(params);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, value: {} }));
        return;
      }
      if (req.url === '/v1/device/call' && op === 'mcp.close') {
        mcpCloses.push(params);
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
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, value: { ...devices[pairId], available: true } }));
          return;
        }
        if (op === 'work') {
          if (params.method === 'submit') {
            const cid = `fc_comp_${++seq}`;
            const c = params.args?.contract || {};
            const obj = String(c.objective || '');
            const holdForMcp = seq === 1;
            const isDecideTurn = !holdForMcp && /Follow the TEHarness \/sign-in workflow/i.test(obj) && !/TEHarness signed the operator in to /i.test(obj);
            const decideSite = /newest release/i.test(obj) ? 'release.example.test' : 'portal.example.test';
            const replyText = holdForMcp
              ? ''
              : (isDecideTurn
                ? `Opening ${decideSite}.\n[TEHarness sign-in: ${decideSite}]`
                : 'Remote task completed signed in.');
            submitted.push({ pairId, contract: c, mcpServers: params.mcpServers, mcpRunId: params.mcpRunId, cid });
            contracts.set(cid, {
              contractId: cid,
              revision: 1,
              status: holdForMcp ? 'in_progress' : 'completed',
              reportedOutcome: { items: [{ text: replyText }] },
              checkedOutcome: { status: holdForMcp ? 'unknown' : 'verified' },
            });
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, value: { disposition: 'submitted', contract: { contractId: cid, status: 'in_progress', revision: 1 } } }));
            return;
          }
          if (params.method === 'inspect') {
            const rec = contracts.get(params.args?.contractId);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, value: { contract: rec } }));
            return;
          }
        }
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, value: {} }));
    });
  });

  await new Promise((resolve) => brokerServer.listen(0, '127.0.0.1', resolve));
  const brokerUrl = `http://127.0.0.1:${brokerServer.address().port}`;
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-connect-comp-e2e-'));
  const cards = new Map();
  let cardSeq = 0;

  const mockCardOps = {
    async prepareBrowserCard({ url: targetUrl, workspaceId }) {
      const cardId = String(++cardSeq).padStart(32, '7');
      cards.set(cardId, { cardId, url: targetUrl, mode: 'browser', workspace: workspaceId });
      return { ok: true, cardId, url: targetUrl, mode: 'browser', workspaceId, directive: `[TEHarness computer: ${cardId}]` };
    },
    async openFormCard() { return { ok: true }; },
    async inspectFormCard() { return { ok: true }; },
    async fillFormCard() { return { ok: true }; },
    async navigateFormCard() { return { ok: true }; },
    async screenshotFormCard() { return { ok: true }; },
    async closeCard() { return { ok: true }; },
    cardStatus({ trackedCards }) { return { ok: true, cards: trackedCards || [] }; },
  };

  let signInCalls = 0;
  let signInCardSeq = 0;
  const hub = createHarnessServer({
    stateDir,
    port: 0,
    host: '127.0.0.1',
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    operatorAuth: 'required',
    computerCardOps: mockCardOps,
    connectConfig: { brokerUrl, tokenFile, localName: 'HUB-LAPTOP' },
    readResources: () => ({ cpuCount: 16, cpuBusyPercent: 5, load1m: 1.0, totalMemBytes: 32e9, availMemBytes: 24e9, freeDiskBytes: 200e9 }),
    prepareComputer: async () => `${(++signInCardSeq).toString(16).padStart(32, '5')}`,
    signInBrowser: async (flow) => {
      signInCalls += 1;
      return { state: 'signed_in', cardId: flow.cardId, site: flow.site, url: `https://${flow.site}/dashboard`, account: flow.account || 'dev@example.com' };
    },
  });
  const { url: hubUrl } = await hub.listen();
  t.after(async () => {
    await hub.close();
    for (const s of openStreams) { try { s.end(); } catch {} }
    brokerServer.closeAllConnections?.();
    await new Promise((resolve) => brokerServer.close(resolve));
    rmDirResilient(stateDir);
    rmDirResilient(tokenDir);
  });

  // Upsert workspace with WIN-WORKSTATION and spawn a Connect Codex lead on it
  const wsRes = await jsonPost(hubUrl, '/api/workspaces', {
    action: 'upsert',
    id: 'ws-remote-card',
    name: 'Remote Card WS',
    computerId: winPair,
    computers: [{ computerId: winPair, allowWorkers: true }],
    isolationMode: 'standard',
    knowledgeMode: 'isolated',
    isolatedVault: false,
  }, authHeaders(hub));
  assert.equal(wsRes.status, 200, JSON.stringify(wsRes.body));

  const leadRes = await jsonPost(hubUrl, '/api/leads', {
    name: 'Win Connect Lead',
    provider: 'codex',
    computerId: winPair,
    workspaceId: 'ws-remote-card',
  }, authHeaders(hub));
  assert.equal(leadRes.status, 201, JSON.stringify(leadRes.body));
  const leadId = leadRes.body.lead.id;

  // 1. Send a turn that holds open while the remote workstation invokes `computer_open` over the REAL detached reverse-MCP mux!
  const sent = await jsonPost(hubUrl, `/api/leads/${leadId}/message`, {
    text: 'LAUNCH_CARD_OVER_MUX show release page',
    mode: 'ACT',
  }, authHeaders(hub));
  assert.equal(sent.status, 200, JSON.stringify(sent.body));

  // Wait for submit + detached mux stream subscription
  const subDeadline = Date.now() + 12000;
  while (Date.now() < subDeadline && (!submitted.length || !openStreams.size)) {
    await new Promise((r) => setTimeout(r, 40));
  }
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(submitted.length, 1, 'Connect submit reached broker');
  assert.ok(submitted[0].mcpServers.includes('knowledge'), 'Connect submit carries knowledge MCP');
  assert.ok(submitted[0].mcpServers.includes('computer'), 'Connect submit carries computer MCP');
  assert.ok(submitted[0].mcpServers.includes('tevault'), 'Connect submit carries tevault MCP');
  assert.ok(submitted[0].mcpServers.includes('teharness-workers'), 'Connect ACT submit carries teharness-workers MCP');
  const obj = String(submitted[0].contract?.objective || '');
  assert.match(obj, /computer_open/);
  assert.match(obj, /never tell the user to switch computers/i);
  assert.equal(obj.includes(hub.operatorAuth.tokenForInternalUse()), false, 'operator token never leaked to remote objective');
  assert.doesNotMatch(obj, /thrun_/, 'per-turn run token never leaked to remote objective');

  // Remote workstation opens the `computer` MCP channel over reverse-MCP and calls `computer_open`!
  const runId = submitted[0].mcpRunId;
  pushMcpEvent({ t: 'mcp.open', runId, channelId: 'win-comp-1', serverName: 'computer' });
  pushMcpEvent({ t: 'mcp.frame', runId, channelId: 'win-comp-1', data: JSON.stringify({ jsonrpc: '2.0', id: 101, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'win-codex', version: '1' } } }) + '\n' });
  const initResp = await waitMcpResponse(101);
  pushMcpEvent({ t: 'mcp.frame', runId, channelId: 'win-comp-1', data: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n' });
  assert.equal(initResp.result?.serverInfo?.name, 'teharness-computer');

  pushMcpEvent({ t: 'mcp.frame', runId, channelId: 'win-comp-1', data: JSON.stringify({ jsonrpc: '2.0', id: 102, method: 'tools/call', params: { name: 'computer_open', arguments: { url: 'https://deploy.example.test/release', mode: 'browser' } } }) + '\n' });
  const callResp = await waitMcpResponse(102);
  pushMcpEvent({ t: 'mux.close', runId, reason: 'turn_done' });
  assert.equal(callResp.result?.isError, false, JSON.stringify(callResp));
  const toolPayload = JSON.parse(callResp.result.content[0].text);
  assert.equal(toolPayload.ok, true);
  assert.match(toolPayload.cardId, /^[a-f0-9]{32}$/);
  assert.equal(toolPayload.host, 'hub');

  // Complete the remote Connect turn WITHOUT echoing [TEHarness computer: ...] -> hub MUST auto-attach it!
  const rec = contracts.get(submitted[0].cid);
  rec.status = 'completed';
  rec.revision = 2;
  rec.reportedOutcome = { items: [{ text: 'Opened the release page from the Windows workstation.' }] };
  rec.checkedOutcome = { status: 'verified' };

  const waitReady = async (minAssistantCount) => {
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      const data = await (await fetch(`${hubUrl}/api/leads/${leadId}`, { headers: authHeaders(hub) })).json();
      const lead = data.lead;
      const replies = (lead?.messages || []).filter((m) => m.role === 'assistant' && !m.streaming);
      if (lead?.status === 'ready' && replies.length >= minAssistantCount) return { lead, replies };
      await new Promise((r) => setTimeout(r, 60));
    }
    const snap = await (await fetch(`${hubUrl}/api/leads/${leadId}`, { headers: authHeaders(hub) })).json();
    throw new Error(`Timed out waiting for Connect lead (${minAssistantCount} replies): status=${snap.lead?.status}, signInCalls=${signInCalls}, submits=${submitted.length}, queue=${snap.lead?.queue?.length}, msgs=${JSON.stringify((snap.lead?.messages || []).map((m) => ({ role: m.role, status: m.turnStatus, text: (m.text || '').slice(0, 120) })))}`);
  };

  const turn1 = await waitReady(2);
  assert.equal(turn1.replies.at(-1).text, `Opened the release page from the Windows workstation.\n[TEHarness computer: ${toolPayload.cardId}]`);

  // 2. Run `/sign-in https://portal.example.test/ -- check invoices` (embedded URL + prompt) AND
  //    `/sign-in lets get the newest release out ---- there's a nother one ready` (NO domain, exact lead-1205ee D261 repro!)
  //    on the SAME Windows Connect lead!
  //    BOTH MUST route raw prompt text to the frontier lead FIRST (ZERO static `kind: 'site'` website-list card!),
  //    then hub runs TEVault/browser sign-in on `[TEHarness sign-in: <host>]` and automatically resumes the raw task on Connect!
  const beforeSubmits = submitted.length;
  const signInEmbeddedRes = await jsonPost(hubUrl, `/api/leads/${leadId}/message`, {
    text: '/sign-in check https://portal.example.test/invoices and export the latest receipt',
    mode: 'ACT',
  }, authHeaders(hub));
  assert.equal(signInEmbeddedRes.status, 200, JSON.stringify(signInEmbeddedRes.body));
  assert.notEqual(signInEmbeddedRes.body?.assistantMsg?.signInCard?.kind, 'site', 'embedded-URL /sign-in prompt MUST NOT return a static website-list card');

  const afterEmbedded = await waitReady(5);
  assert.ok(signInCalls >= 1, 'hub executed signInBrowser after remote lead decided portal.example.test');
  assert.ok(submitted.length >= beforeSubmits + 2, 'remote Connect lead ran deciding turn + resumed signed-in turn');
  assert.match(String(submitted[beforeSubmits].contract?.objective || ''), /Never tell the user to switch computers/i);
  assert.match(String(submitted.at(-1).contract?.objective || ''), /export the latest receipt/);
  assert.equal(afterEmbedded.replies.some((m) => /Choose the website to sign in to/i.test(m.text || '')), false);
  assert.equal(afterEmbedded.replies.some((m) => /did not continue the request/i.test(m.text || '')), false);

  // 3. Exact lead-1205ee D256/D261 natural-language prompt with NO domain at all:
  const beforeNoDomainSubmits = submitted.length;
  const beforeNoDomainSignIns = signInCalls;
  const noDomainPrompt = "/sign-in lets get the newest release out ---- there's a nother one ready";
  const signInNoDomainRes = await jsonPost(hubUrl, `/api/leads/${leadId}/message`, {
    text: noDomainPrompt,
    mode: 'ACT',
  }, authHeaders(hub));
  assert.equal(signInNoDomainRes.status, 200, JSON.stringify(signInNoDomainRes.body));
  assert.notEqual(signInNoDomainRes.body?.assistantMsg?.signInCard?.kind, 'site', 'no-domain /sign-in prompt MUST NEVER return a static website-list card');

  const afterNoDomain = await waitReady(8);
  assert.ok(signInCalls > beforeNoDomainSignIns, 'hub executed signInBrowser after remote lead decided npmjs.com');
  assert.ok(submitted.length >= beforeNoDomainSubmits + 2, 'remote Connect lead decided npmjs.com + resumed raw release prompt');
  assert.match(String(submitted[beforeNoDomainSubmits].contract?.objective || ''), /lets get the newest release out/);
  assert.match(String(submitted.at(-1).contract?.objective || ''), /lets get the newest release out/);
  assert.equal(afterNoDomain.replies.some((m) => /Choose the website to sign in to/i.test(m.text || '')), false);
  assert.equal(afterNoDomain.replies.some((m) => m.signInCard?.kind === 'site'), false);
});

test('live hub computer_sign_in MCP endpoint persists flow before inspectSignIn (zero browser-request-changed internal error)', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-live-comp-signin-mcp-'));
  const fakeBinDir = path.join(stateDir, 'bin');
  const runDir = path.join(stateDir, 'run');
  fs.mkdirSync(fakeBinDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const prevXdg = process.env.XDG_RUNTIME_DIR;
  const prevStrict = process.env.TEHARNESS_STRICT_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = runDir;
  process.env.TEHARNESS_STRICT_RUNTIME_DIR = '1';
  t.after(() => {
    if (prevXdg === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = prevXdg;
    if (prevStrict === undefined) delete process.env.TEHARNESS_STRICT_RUNTIME_DIR; else process.env.TEHARNESS_STRICT_RUNTIME_DIR = prevStrict;
  });

  let signInMode = 'challenge';
  let observedSignIns = 0;
  const fakeClaudePath = path.join(fakeBinDir, 'claude');
  fs.writeFileSync(fakeClaudePath, `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const mcpIdx = process.argv.indexOf('--mcp-config');
const cfgPath = (mcpIdx >= 0 ? process.argv[mcpIdx + 1] : null) || process.env.TEHARNESS_MCP_CONFIG;
async function handlePrompt(prompt) {
  const say = (text) => console.log(JSON.stringify({ type: 'result', is_error: false, result: text }));
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const compEnv = cfg.mcpServers.computer.env;
  const toolUrl = compEnv.TEHARNESS_HUB_URL + '/api/leads/' + compEnv.TEHARNESS_LEAD_ID + '/computer-card';
  const call = async (body) => {
    const r = await fetch(toolUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-teharness-run-token': compEnv.TEHARNESS_RUN_TOKEN },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  };
  const r1 = await call({ action: 'sign_in', site_or_url: 'https://portal.example.test/' });
  const r2 = await call({ action: 'sign_in', site_or_url: 'https://portal.example.test/', check_only: true });
  say('SIGNIN_MCP_RESULTS=' + JSON.stringify({ s1: r1.status, b1: r1.body, s2: r2.status, b2: r2.body }));
}
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  try {
    const msg = JSON.parse(line);
    const txt = typeof msg?.message?.content === 'string' ? msg.message.content : JSON.stringify(msg);
    handlePrompt(txt).catch((e) => { console.error(e); process.exit(1); });
  } catch {}
});
`, { mode: 0o700 });

  let nextCard = 0;
  const hub = createHarnessServer({
    stateDir,
    port: 0,
    execMode: 'live-cli',
    attachConnectors: true,
    probeVersionsOnStart: false,
    fleetHubEnabled: false,
    operatorAuth: 'required',
    readResources: async () => ({ cpuCount: 8, cpuBusyPercent: 5, load1: 0.2, totalMemBytes: 16e9, availMemBytes: 12e9, freeDiskBytes: 100e9, gpu: [] }),
    detectCliOnPath: (bin) => (bin === 'claude' ? { installed: true, bin: 'claude', location: fakeClaudePath, version: '2.0.0' } : { installed: false }),
    spawnImpl: (cmd, args, opts) => spawn(cmd === 'claude' ? fakeClaudePath : cmd, args, opts),
    prepareComputer: async () => `${(++nextCard).toString(16).padStart(32, 'b')}`,
    signInBrowser: async (flow, _scope, opts = {}) => {
      observedSignIns += 1;
      if (opts.observeOnly) {
        return { state: 'signed_in', cardId: flow.cardId, account: flow.account || 'owner@example.com', url: flow.url };
      }
      return { state: 'waiting', reason: signInMode, cardId: flow.cardId, url: flow.url };
    },
  });
  const { url } = await hub.listen();
  t.after(async () => {
    await hub.close();
    rmDirResilient(stateDir);
  });

  const wsDir = path.join(stateDir, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  const created = await jsonPost(url, '/api/leads', { name: 'SignInMcpLead', provider: 'claude', mode: 'ACT', workspace: wsDir }, authHeaders(hub));
  assert.equal(created.status, 201);
  const leadId = created.body.lead.id;

  const res = await jsonPost(url, `/api/leads/${leadId}/message`, { text: 'Exercise computer_sign_in tool', mode: 'ACT' }, authHeaders(hub));
  assert.ok([200, 202].includes(res.status));
  let finalMsg = null;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const stRes = await fetch(`${url}/api/state`, { headers: authHeaders(hub) });
    const st = await stRes.json();
    const lead = st.leads.find((l) => l.id === leadId);
    const last = lead?.messages?.filter((m) => m.role === 'assistant').at(-1);
    if (last && !last.streaming && last.turnStatus !== 'working' && /SIGNIN_MCP_RESULTS=/.test(last.text || '')) {
      finalMsg = last;
      break;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.ok(finalMsg, 'lead completed computer_sign_in MCP call');
  const m = /SIGNIN_MCP_RESULTS=(\{[^\n]+\})/.exec(finalMsg.text);
  assert.ok(m, `missing SIGNIN_MCP_RESULTS in ${finalMsg.text}`);
  const parsed = JSON.parse(m[1]);
  assert.equal(parsed.s1, 200, 'initial computer_sign_in MUST return 200: ' + JSON.stringify(parsed));
  assert.equal(parsed.b1?.state, 'waiting', JSON.stringify(parsed));
  assert.match(String(parsed.b1?.cardId || ''), /^[a-f0-9]{32}$/, JSON.stringify(parsed));
  assert.equal(parsed.s2, 200, 'follow-up check_only computer_sign_in MUST return 200: ' + JSON.stringify(parsed));
  assert.equal(parsed.b2?.state, 'signed_in', JSON.stringify(parsed));
  assert.ok(observedSignIns >= 2);
});

test('Web GUI index.html and app.js mount inline Computer Card dock outside chat-transcript', () => {
  const html = fs.readFileSync(path.join(ROOT, 'web', 'index.html'), 'utf8');
  assert.match(html, /<section id="chat-computer-dock" class="chat-computer-dock"/);
  const transcriptIdx = html.indexOf('id="chat-transcript"');
  const dockIdx = html.indexOf('id="chat-computer-dock"');
  const composerIdx = html.indexOf('id="main-composer"');
  assert.ok(transcriptIdx > 0 && dockIdx > transcriptIdx && composerIdx > dockIdx, 'dock sits between transcript and composer');

  const appJs = fs.readFileSync(path.join(ROOT, 'web', 'app.js'), 'utf8');
  assert.match(appJs, /async function openInlineComputerCard/);
  assert.match(appJs, /\/api\/computer\/viewer-ticket/);
  assert.match(appJs, /chat-computer-dock-frame/);
  assert.match(appJs, /data-computer-dock-popout/);
  assert.match(appJs, /data-computer-dock-close/);
});
