// Knowledge reaches every TEHarness turn on a Connect computer, or the turn is refused loudly (2026-12-05).
import assert from 'node:assert/strict';
import { afterLifo, rmDirResilient } from './helpers/cleanup.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  createGuestWorkTransport,
  knowledgeAttachSelfCheck,
  KNOWLEDGE_MISS_NOTICE_PREFIX,
  KNOWLEDGE_UNAVAILABLE_CODE,
  remoteKnowledgePolicy,
} from '../server/vendor/fleet/connected-computer/guest-connected-work.mjs';
import { buildRemoteTurnMcpCatalog, knowledgeCapableOnConnect } from '../server/lib/remote-turn-knowledge.mjs';
import { resolveWorkspaceKnowledge, workspaceKnowledgeMode } from '../server/lib/workspace-knowledge.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PAIR = `pair-${'a'.repeat(32)}`;

function tmpdir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-kattach-'));
  afterLifo(t, () => rmDirResilient(dir));
  return dir;
}

function tokenFile(dir) {
  const file = path.join(dir, 'token');
  fs.writeFileSync(file, 'test-token\n', { mode: 0o600 });
  return file;
}

// Minimal Connect broker. withEvents: implements /v1/device/events (NDJSON push stream) and records mcp.frame posts.
async function startBroker(t, { withEvents = false } = {}) {
  const calls = [];
  const frames = [];
  let push = null;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    if (req.url === '/v1/device/events') {
      if (!withEvents) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"unsupported"}'); return; }
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      push = (frame) => res.write(`${JSON.stringify(frame)}\n`);
      res.write('\n');
      return;
    }
    if (req.url === '/v1/device/call') {
      calls.push(body);
      if (body.op === 'mcp.frame') frames.push(body.params);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, value: body.op === 'work' ? { contract: { contractId: 'fc_1', status: 'in_progress', revision: 1 } } : {} }));
      return;
    }
    res.writeHead(404); res.end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  afterLifo(t, () => { server.closeAllConnections?.(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}`, calls, frames, push: (f) => push?.(f), hasStream: () => Boolean(push) };
}

function isolatedCatalog(dir, id = 'ws-family') {
  const scope = resolveWorkspaceKnowledge({ stateDir: dir, workspaces: [{ id, name: 'Family', fencedFolder: path.join(dir, 'fence') }], workspaceId: id });
  const built = buildRemoteTurnMcpCatalog({ knowledgeScope: scope, workspaceId: id });
  assert.equal(built.ok, true, built.reason);
  return built;
}

test('release self-check proves a real Knowledge server attaches through the bundled mux', async () => {
  const r = await knowledgeAttachSelfCheck();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.policyDefault, 'strict');
  assert.ok(r.tools >= 10);
});

test('self-check FAILS for a build without the TEHarness helpers (the 2026-12-02..05 shipped layout)', async (t) => {
  const dir = tmpdir(t);
  const cc = path.join(dir, 'server', 'vendor', 'fleet', 'connected-computer');
  fs.mkdirSync(cc, { recursive: true });
  for (const f of ['guest-connected-work.mjs', 'guest-connected-computer.mjs']) {
    fs.copyFileSync(path.join(ROOT, 'server/vendor/fleet/connected-computer', f), path.join(cc, f));
  }
  const mod = await import(pathToFileURL(path.join(cc, 'guest-connected-work.mjs')).href + `?bare=${Date.now()}`);
  const r = await mod.knowledgeAttachSelfCheck();
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'reverse_mcp_mux_missing_in_build');
});

test('strict default refuses a submit whose Knowledge mux cannot start, and sends nothing', async (t) => {
  const dir = tmpdir(t);
  const broker = await startBroker(t, { withEvents: false });
  const tr = createGuestWorkTransport({ brokerUrl: broker.url, tokenFile: tokenFile(dir) });
  const built = isolatedCatalog(dir);
  await assert.rejects(
    tr.call(PAIR, 'submit', { idempotencyKey: 'th-lead-x', contract: { objective: 'hi', provider: 'claude' } },
      { detachedWorkerMux: true, workerMcpCatalog: built.catalog, workerMcpScope: built.scope, knowledgeWhere: 'WORKSTATION-WIN' }),
    (err) => err.code === KNOWLEDGE_UNAVAILABLE_CODE && /WORKSTATION-WIN/.test(err.message) && /mcp_mux_not_ready/.test(err.message),
  );
  assert.equal(broker.calls.filter((c) => c.op === 'work').length, 0);
});

test('strict refuses with a reason when no workspace catalog is supplied or the caller suppresses MCP', async (t) => {
  const dir = tmpdir(t);
  const broker = await startBroker(t);
  const tr = createGuestWorkTransport({ brokerUrl: broker.url, tokenFile: tokenFile(dir) });
  await assert.rejects(tr.call(PAIR, 'submit', { contract: { objective: 'x' } }),
    (err) => err.code === KNOWLEDGE_UNAVAILABLE_CODE && /workspace_knowledge_catalog_missing/.test(err.message));
  await assert.rejects(tr.call(PAIR, 'submit', { contract: { objective: 'x' }, mcpRunId: null }),
    (err) => err.code === KNOWLEDGE_UNAVAILABLE_CODE && /caller_suppressed_mcp/.test(err.message));
  await assert.rejects(tr.call(PAIR, 'submit', { contract: { objective: 'x' } }, { knowledgeUnavailableReason: 'workspace_knowledge_config_missing' }),
    (err) => /workspace_knowledge_config_missing/.test(err.message));
  assert.equal(broker.calls.filter((c) => c.op === 'work').length, 0);
});

test('Windows Gemini/Antigravity cannot carry MCP: refused loudly, never run blind', async (t) => {
  const dir = tmpdir(t);
  const broker = await startBroker(t);
  const registry = path.join(dir, 'computers.json');
  fs.writeFileSync(registry, JSON.stringify({ computers: [{ connectedPairId: PAIR, platform: 'win32' }] }));
  const tr = createGuestWorkTransport({ brokerUrl: broker.url, tokenFile: tokenFile(dir), registryFile: registry });
  const built = isolatedCatalog(dir);
  for (const provider of ['gemini', 'antigravity']) {
    await assert.rejects(tr.call(PAIR, 'submit', { contract: { objective: 'x', provider } }, { workerMcpCatalog: built.catalog, workerMcpScope: built.scope }),
      (err) => err.code === KNOWLEDGE_UNAVAILABLE_CODE && /win32_gemini_mcp_unsupported/.test(err.message));
  }
  assert.deepEqual(knowledgeCapableOnConnect('antigravity', 'win32'), { ok: false, reason: 'win32_gemini_mcp_unsupported' });
  assert.equal(knowledgeCapableOnConnect('claude', 'win32').ok, true);
  assert.equal(knowledgeCapableOnConnect('antigravity', 'linux').ok, true);
});

test('explicit notice opt-out runs the turn with the visible notice, once', async (t) => {
  const dir = tmpdir(t);
  const broker = await startBroker(t);
  const tr = createGuestWorkTransport({ brokerUrl: broker.url, tokenFile: tokenFile(dir), knowledgePolicy: 'notice' });
  await tr.call(PAIR, 'submit', { contract: { objective: 'do it' } });
  await tr.call(PAIR, 'submit', { contract: { objective: `${KNOWLEDGE_MISS_NOTICE_PREFIX} to this turn (reason: r).]\n\ndo it` } });
  const sent = broker.calls.filter((c) => c.op === 'work').map((c) => c.params.args.contract.objective);
  assert.equal(sent.length, 2);
  assert.ok(sent[0].startsWith(KNOWLEDGE_MISS_NOTICE_PREFIX) && /say that Knowledge was unavailable/.test(sent[0]) && sent[0].endsWith('do it'));
  assert.equal(sent[1].split(KNOWLEDGE_MISS_NOTICE_PREFIX).length, 2, 'notice is not duplicated');
  assert.equal(remoteKnowledgePolicy(undefined, {}), 'strict');
  assert.equal(remoteKnowledgePolicy(undefined, { TEHARNESS_REMOTE_KNOWLEDGE: 'notice' }), 'notice');
  assert.equal(remoteKnowledgePolicy('off', {}), 'strict', 'only the explicit word "notice" opts out');
});

test('end to end: submit carries mcpServers and the remote turn reads its OWN workspace store through the detached mux', async (t) => {
  const dir = tmpdir(t);
  const broker = await startBroker(t, { withEvents: true });
  const tr = createGuestWorkTransport({ brokerUrl: broker.url, tokenFile: tokenFile(dir) });
  const built = isolatedCatalog(dir, 'ws-family');
  await tr.call(PAIR, 'submit', { idempotencyKey: 'th-worker-1', contract: { objective: 'x', provider: 'claude' } },
    { detachedWorkerMux: true, workerMcpCatalog: built.catalog, workerMcpScope: built.scope });
  const work = broker.calls.find((c) => c.op === 'work');
  assert.deepEqual(work.params.mcpServers, ['knowledge']);
  assert.match(work.params.mcpRunId, /^wrun_[0-9a-f]{20}$/);
  assert.equal(work.params.args.contract.objective, 'x', 'no notice when Knowledge is attached');
  assert.ok(broker.hasStream(), 'detached mux subscribed to the event stream');
  const runId = work.params.mcpRunId;
  const send = (msg) => broker.push({ t: 'mcp.frame', runId, channelId: 'ch1', data: `${JSON.stringify(msg)}\n` });
  broker.push({ t: 'mcp.open', runId, channelId: 'ch1', serverName: 'knowledge' });
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'project_brief', arguments: { slug: 'getting-started', section: 'CURRENT' } } });
  const deadline = Date.now() + 30_000;
  let reply = null;
  while (!reply && Date.now() < deadline) {
    const text = broker.frames.filter((f) => f.runId === runId).map((f) => f.data).join('');
    reply = text.split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((m) => m?.id === 2) || null;
    if (!reply) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(reply, 'Knowledge answered project_brief over the mux');
  const out = JSON.stringify(reply.result);
  assert.match(out, /getting-started/);
  assert.match(out, /Current state for Family/, 'answered from the family workspace store, not any other');
  broker.push({ t: 'mux.close', runId, reason: 'test_done' });
});

test('workspace Knowledge precedence: explicit host beats the protected-tier default; fenced stays isolated', async (t) => {
  assert.equal(workspaceKnowledgeMode({ isolationMode: 'microvm-luks2', knowledgeMode: 'host' }), 'host');
  assert.equal(workspaceKnowledgeMode({ isolationMode: 'microvm-luks2' }), 'isolated');
  assert.equal(workspaceKnowledgeMode({ isolationMode: 'encrypted-folder', knowledgeMode: 'isolated' }), 'isolated');
  assert.equal(workspaceKnowledgeMode({ fencedFolder: '/x', knowledgeMode: 'host' }), 'isolated');
  const dir = tmpdir(t);
  const host = path.join(dir, 'server.json');
  fs.writeFileSync(host, '{}');
  const owner = resolveWorkspaceKnowledge({ stateDir: dir, workspaces: [{ id: 'ws-personal', isolationMode: 'microvm-luks2', knowledgeMode: 'host' }], workspaceId: 'ws-personal', hostConfigPath: host });
  const ownerCat = buildRemoteTurnMcpCatalog({ knowledgeScope: owner, workspaceId: 'ws-personal' });
  assert.equal(ownerCat.configFile, host);
  assert.equal(ownerCat.scope.ownerKnowledgeAllowed, true);
  const fam = isolatedCatalog(dir, 'ws-family');
  assert.equal(fam.scope.ownerKnowledgeAllowed, false);
  assert.notEqual(fam.configFile, host);
  assert.ok(fam.configFile.includes(`${path.sep}ws-family${path.sep}`));
  assert.equal(buildRemoteTurnMcpCatalog({ knowledgeScope: { configFile: null } }).reason, 'workspace_knowledge_config_missing');
  void crypto;
});

test('local leads in a host-mode workspace get the host store when no operator Knowledge server exists', async (t) => {
  const { createFleetHubBridge } = await import('../server/lib/fleet-hub-bridge.mjs');
  const dir = tmpdir(t);
  const host = path.join(dir, 'server.json');
  fs.writeFileSync(host, '{}');
  const opCfg = path.join(dir, 'operator-mcp.json');
  fs.writeFileSync(opCfg, JSON.stringify({ mcpServers: { 'operator-tools': { command: 'true', args: [] } } }));
  const bridge = createFleetHubBridge({ stateDir: dir, enabled: false, operatorMcpConfigFile: opCfg });
  const scope = resolveWorkspaceKnowledge({ stateDir: dir, workspaces: [{ id: 'ws-personal', isolationMode: 'microvm-luks2', knowledgeMode: 'host' }], workspaceId: 'ws-personal', hostConfigPath: host });
  const cat = bridge.ensureLeadMcpCatalog({ leadId: 'lead-host', provider: 'claude', cwd: dir, mode: 'ACT', knowledgeScope: scope, workspaceId: 'ws-personal' });
  const servers = JSON.parse(fs.readFileSync(cat.catalogPath, 'utf8')).mcpServers;
  assert.ok(servers.knowledge, 'host-mode lead catalog carries Knowledge');
  assert.equal(servers.knowledge.args.at(-1), host);
  assert.ok(servers['operator-tools']);
  // An operator-supplied Knowledge server is kept as is.
  fs.writeFileSync(opCfg, JSON.stringify({ mcpServers: { knowledge: { command: 'owner-knowledge', args: [] } } }));
  const cat2 = bridge.ensureLeadMcpCatalog({ leadId: 'lead-host2', provider: 'claude', cwd: dir, mode: 'ACT', knowledgeScope: scope, workspaceId: 'ws-personal' });
  assert.equal(JSON.parse(fs.readFileSync(cat2.catalogPath, 'utf8')).mcpServers.knowledge.command, 'owner-knowledge');
});

test('detached mux tolerates >2s startup under CPU load and retries once on transient first-attempt exit', async (t) => {
  const dir = tmpdir(t);
  const broker = await startBroker(t);
  const built = isolatedCatalog(dir);

  // 1. Slow startup (>2000ms, previously killed by hardcoded 2000ms timer!) now succeeds cleanly
  const slowScript = path.join(dir, 'slow-mux.mjs');
  fs.writeFileSync(slowScript, `
setTimeout(() => {
  process.stdout.write('{"ready":true}\\n');
  setInterval(() => {}, 10000);
}, 2200);
`);
  const trSlow = createGuestWorkTransport({
    brokerUrl: broker.url,
    tokenFile: tokenFile(dir),
    script: slowScript,
    muxReadyTimeoutMs: 5000,
  });
  const okSlow = await trSlow.ensureWorkerMcpMux(PAIR, {
    runId: 'wrun_11111111111111111111',
    workerMcpCatalog: built.catalog,
    workerMcpScope: built.scope,
    detachedWorkerMux: true,
  });
  assert.equal(okSlow.ok, true, JSON.stringify(okSlow));
  trSlow.stopWorkerMcpMux({ runId: 'wrun_11111111111111111111', pid: okSlow.pid });

  // 2. First attempt exits transiently (device_unavailable), second attempt succeeds via single bounded retry
  const marker = path.join(dir, 'attempt-count.txt');
  const flakyScript = path.join(dir, 'flaky-mux.mjs');
  fs.writeFileSync(flakyScript, `
import fs from 'node:fs';
const f = ${JSON.stringify(marker)};
const n = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) + 1 : 1;
fs.writeFileSync(f, String(n));
if (n === 1) {
  process.stderr.write('device_reconnected\\n');
  process.exit(1);
}
process.stdout.write('{"ready":true}\\n');
setInterval(() => {}, 10000);
`);
  const trFlaky = createGuestWorkTransport({
    brokerUrl: broker.url,
    tokenFile: tokenFile(dir),
    script: flakyScript,
    muxReadyTimeoutMs: 4000,
  });
  const okFlaky = await trFlaky.ensureWorkerMcpMux(PAIR, {
    runId: 'wrun_22222222222222222222',
    workerMcpCatalog: built.catalog,
    workerMcpScope: built.scope,
    detachedWorkerMux: true,
  });
  assert.equal(okFlaky.ok, true, JSON.stringify(okFlaky));
  assert.equal(fs.readFileSync(marker, 'utf8'), '2', 'should have succeeded on retry #2');
  trFlaky.stopWorkerMcpMux({ runId: 'wrun_22222222222222222222', pid: okFlaky.pid });

  // 3. Permanent non-retryable broker error fails fast on attempt #1
  const permMarker = path.join(dir, 'perm-count.txt');
  const permScript = path.join(dir, 'perm-mux.mjs');
  fs.writeFileSync(permScript, `
import fs from 'node:fs';
const f = ${JSON.stringify(permMarker)};
const n = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) + 1 : 1;
fs.writeFileSync(f, String(n));
process.stderr.write('device_revoked\\n');
process.exit(1);
`);
  const trPerm = createGuestWorkTransport({
    brokerUrl: broker.url,
    tokenFile: tokenFile(dir),
    script: permScript,
    muxReadyTimeoutMs: 4000,
  });
  const failPerm = await trPerm.ensureWorkerMcpMux(PAIR, {
    runId: 'wrun_33333333333333333333',
    workerMcpCatalog: built.catalog,
    workerMcpScope: built.scope,
    detachedWorkerMux: true,
  });
  assert.equal(failPerm.ok, false);
  assert.equal(failPerm.reason, 'mcp_mux_not_ready');
  assert.equal(fs.readFileSync(permMarker, 'utf8'), '1', 'non-retryable error must not retry');
});
