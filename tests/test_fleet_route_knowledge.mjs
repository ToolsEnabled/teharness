// Knowledge for Fleet-routed Connect work (Max-Ship computers workstream, 2026-12-05).
//
// A Max-Ship lead places contracts on connected Linux and Windows computers through its Fleet tools. Fleet dispatches each one
// by running the bundled guest transport as a json-stdio command. Since the 2026-12-05 Knowledge-attach release that
// transport refuses any submit it cannot give Knowledge (strict), and the json-stdio route had no catalog at all
// (workspace_knowledge_catalog_missing), so every routed submit to another computer was refused. The hub now publishes
// the catalogs it resolves; the guest selects the calling workspace's entry. These tests drive the real bridge
// publisher, the real guest CLI, the real detached mux and a real Knowledge server through a loopback broker, and the
// real Fleet graph scheduler for the scope a graph's later parts are placed under.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterLifo, rmDirResilient } from './helpers/cleanup.mjs';

import { createFleetHubBridge, BUNDLED_GUEST_CONNECTED_WORK } from '../server/lib/fleet-hub-bridge.mjs';
import { selectPublishedKnowledgeCatalog, REMOTE_KNOWLEDGE_SCHEMA, KNOWLEDGE_MISS_NOTICE_PREFIX } from '../server/vendor/fleet/connected-computer/guest-connected-work.mjs';
import { ensureIsolatedWorkspaceKnowledge, resolveWorkspaceKnowledge } from '../server/lib/workspace-knowledge.mjs';

const require = createRequire(import.meta.url);
const { createFleetV6Graphs } = require('../server/vendor/fleet/runtime/src/lib/fleet-v6-graphs.js');
const { withWorkspaceScope, currentWorkspaceScope, normalizeWorkspaceScope } = require('../server/vendor/fleet/runtime/src/lib/fleet-workspace-scope.js');

const PAIR = `pair-${'a'.repeat(32)}`;
const TOKEN = 'route-knowledge-token';
const PERSONAL_SCOPE = { workspaceId: 'ws-personal', spaceId: 'ws-personal', knowledgeScope: 'workspace:ws-personal', ownerKnowledgeAllowed: false };

function tmpdir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-route-kn-'));
  fs.chmodSync(dir, 0o700);
  afterLifo(t, () => rmDirResilient(dir));
  return dir;
}

function writeToken(dir) {
  const file = path.join(dir, 'bridge.token');
  fs.writeFileSync(file, TOKEN + '\n', { mode: 0o600 });
  return file;
}

// Publishes exactly what the live bridge publishes: a ws-personal entry from its isolated store and a host entry.
function publish(dir) {
  const bridge = createFleetHubBridge({ stateDir: dir, enabled: false });
  const personal = resolveWorkspaceKnowledge({
    stateDir: dir,
    workspaces: [{ id: 'ws-personal', name: 'Personal', knowledgeMode: 'isolated' }],
    workspaceId: 'ws-personal',
    hostConfigPath: null,
  });
  assert.equal(personal.isolated, true);
  const hostConfig = ensureIsolatedWorkspaceKnowledge(path.join(dir, 'host-kb'), { workspaceName: 'HostStore' });
  assert.equal(bridge.publishRemoteKnowledge({ knowledgeScope: personal, workspaceId: 'ws-personal' }), true);
  assert.equal(bridge.publishRemoteKnowledge({ knowledgeScope: { isolated: false, configFile: hostConfig, knowledgeScope: 'host' } }), true);
  return { file: bridge.remoteKnowledgeFile, personal, hostConfig };
}

// Loopback broker: /v1/device/call (records every body) and /v1/device/events (NDJSON push stream per run).
async function startBroker(t) {
  const calls = [];
  const frames = [];
  const events = [];
  let push = null;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    if (req.headers.authorization !== `Bearer ${TOKEN}`) { res.writeHead(401); res.end('{"error":"unauthorized"}'); return; }
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    if (req.url === '/v1/device/events') {
      events.push(body);
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      push = (frame) => res.write(`${JSON.stringify(frame)}\n`);
      res.write('\n');
      return;
    }
    if (req.url === '/v1/device/call') {
      calls.push(body);
      if (body.op === 'mcp.frame') frames.push(body.params);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, value: body.op === 'work' ? { contractId: `fc_${'1'.repeat(32)}`, status: 'submitted', revision: 1 } : {} }));
      return;
    }
    res.writeHead(404); res.end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  afterLifo(t, () => { server.closeAllConnections?.(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}/`, calls, frames, events, push: (f) => push?.(f) };
}

function runCli(args, { env = {}, input = '' } = {}) {
  const { spawn } = require('node:child_process');
  const cleanEnv = Object.fromEntries(Object.entries(process.env)
    .filter(([k]) => !k.startsWith('TESI_') && !k.startsWith('TOOLSENABLED_') && !k.startsWith('TEHARNESS_')));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BUNDLED_GUEST_CONNECTED_WORK, ...args], { env: { ...cleanEnv, ...env }, cwd: os.tmpdir(), stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
    child.stdin.end(input);
  });
}

const scopedEnv = (scope) => ({ TESI_WORKSPACE_SCOPE_JSON: JSON.stringify(scope), TESI_WORKSPACE_ID: scope.spaceId });

// Ask the Knowledge server behind the run's mux for the getting-started brief and return its text.
async function askKnowledge(broker, runId) {
  const send = (msg) => broker.push({ t: 'mcp.frame', runId, channelId: 'ch1', data: `${JSON.stringify(msg)}\n` });
  broker.push({ t: 'mcp.open', runId, channelId: 'ch1', serverName: 'knowledge' });
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'project_brief', arguments: { slug: 'getting-started', section: 'CURRENT' } } });
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const text = broker.frames.filter((f) => f.runId === runId).map((f) => f.data).join('');
    const reply = text.split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((m) => m?.id === 2);
    if (reply) { broker.push({ t: 'mux.close', runId, reason: 'test_done' }); return JSON.stringify(reply.result); }
    await new Promise((r) => setTimeout(r, 100));
  }
  broker.push({ t: 'mux.close', runId, reason: 'test_timeout' });
  return null;
}

test('the bridge publishes a private catalog file; the guest selects the calling workspace and never another', (t) => {
  const dir = tmpdir(t);
  const { file, personal, hostConfig } = publish(dir);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(doc.schema, REMOTE_KNOWLEDGE_SCHEMA);
  assert.deepEqual(Object.keys(doc.workspaces), ['ws-personal']);
  assert.equal(doc.workspaces['ws-personal'].catalog.knowledge.args.at(-1), personal.configFile);
  assert.equal(doc.workspaces['ws-personal'].scope.ownerKnowledgeAllowed, false);
  assert.equal(doc.host.catalog.knowledge.args.at(-1), hostConfig);

  const scoped = selectPublishedKnowledgeCatalog(file, scopedEnv(PERSONAL_SCOPE));
  assert.equal(scoped.ok, true, scoped.reason);
  assert.equal(scoped.catalog.knowledge.args.at(-1), personal.configFile);
  // Fleet normalizes the scope it forwards (drops workspaceId); the spaceId alone still selects the workspace.
  const normalized = selectPublishedKnowledgeCatalog(file, { TESI_WORKSPACE_SCOPE_JSON: JSON.stringify({ spaceId: 'ws-personal', ownerKnowledgeAllowed: false }) });
  assert.equal(normalized.catalog.knowledge.args.at(-1), personal.configFile);
  const host = selectPublishedKnowledgeCatalog(file, {});
  assert.equal(host.ok, true, host.reason);
  assert.equal(host.catalog.knowledge.args.at(-1), hostConfig);

  // Misses are explicit and never fall back to the host store.
  assert.equal(selectPublishedKnowledgeCatalog(file, scopedEnv({ spaceId: 'ws-business', ownerKnowledgeAllowed: false })).reason, 'workspace_knowledge_not_published');
  assert.equal(selectPublishedKnowledgeCatalog(file, { TESI_WORKSPACE_SCOPE_JSON: JSON.stringify({ ownerKnowledgeAllowed: false }) }).reason, 'workspace_knowledge_unidentified');
  assert.equal(selectPublishedKnowledgeCatalog(file, { TESI_WORKSPACE_SCOPE_JSON: '{not json' }).reason, 'workspace_scope_malformed');
  assert.equal(selectPublishedKnowledgeCatalog(path.join(dir, 'absent.json'), {}).reason, 'knowledge_catalogs_not_published');
  fs.chmodSync(file, 0o644);
  assert.equal(selectPublishedKnowledgeCatalog(file, {}).reason, 'knowledge_catalogs_unsafe');
  fs.chmodSync(file, 0o600);
  // A mis-keyed entry is refused rather than served.
  const bad = structuredClone(doc);
  bad.workspaces['ws-other'] = doc.workspaces['ws-personal'];
  const badFile = path.join(dir, 'bad.json');
  fs.writeFileSync(badFile, JSON.stringify(bad), { mode: 0o600 });
  assert.equal(selectPublishedKnowledgeCatalog(badFile, scopedEnv({ spaceId: 'ws-other', ownerKnowledgeAllowed: false })).reason, 'knowledge_catalog_entry_mismatch');
  // A failed resolution is published as its reason.
  const bridge = createFleetHubBridge({ stateDir: dir, enabled: false });
  bridge.publishRemoteKnowledge({ knowledgeScope: { isolated: true, configFile: path.join(dir, 'missing', 'config.json'), workspaceId: 'ws-broken' }, workspaceId: 'ws-broken' });
  assert.equal(selectPublishedKnowledgeCatalog(file, scopedEnv({ spaceId: 'ws-broken', ownerKnowledgeAllowed: false })).reason, 'workspace_knowledge_config_not_found');
  assert.equal(selectPublishedKnowledgeCatalog(file, scopedEnv(PERSONAL_SCOPE)).ok, true, 'other entries are kept');
});

test('lead catalogs publish their own store: isolated leads by workspace, host-mode leads as the host entry', (t) => {
  const dir = tmpdir(t);
  fs.mkdirSync(path.join(dir, 'fleet'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'fleet-owner.json'), JSON.stringify({ ownerId: 'test' }), { mode: 0o600 });
  const bridge = createFleetHubBridge({ stateDir: dir, workspaceDir: dir, enabled: true });
  const business = resolveWorkspaceKnowledge({ stateDir: dir, workspaces: [{ id: 'ws-business', name: 'Business', knowledgeMode: 'isolated' }], workspaceId: 'ws-business', hostConfigPath: null });
  const cat = bridge.ensureLeadMcpCatalog({ leadId: 'lead-b', provider: 'claude', cwd: dir, mode: 'ACT', knowledgeScope: business, workspaceId: 'ws-business' });
  const fleetEnv = JSON.parse(fs.readFileSync(cat.catalogPath, 'utf8')).mcpServers.fleet.env;
  const leadScope = JSON.parse(fleetEnv.TESI_WORKSPACE_SCOPE_JSON);
  // The key the guest selects by is exactly the scope the lead's Fleet tools carry.
  const picked = selectPublishedKnowledgeCatalog(bridge.remoteKnowledgeFile, { TESI_WORKSPACE_SCOPE_JSON: JSON.stringify(leadScope) });
  assert.equal(picked.ok, true, picked.reason);
  assert.equal(picked.catalog.knowledge.args.at(-1), business.configFile);

  const host = path.join(dir, 'host-server.json');
  fs.writeFileSync(host, '{}');
  const hostScope = resolveWorkspaceKnowledge({ stateDir: dir, workspaces: [{ id: 'ws-desktop', knowledgeMode: 'host' }], workspaceId: 'ws-desktop', hostConfigPath: host });
  const hostCat = bridge.ensureLeadMcpCatalog({ leadId: 'lead-d', provider: 'codex', cwd: dir, mode: 'ACT', knowledgeScope: hostScope, workspaceId: 'ws-desktop' });
  assert.equal(JSON.parse(fs.readFileSync(hostCat.catalogPath, 'utf8')).mcpServers.fleet.env.TESI_WORKSPACE_SCOPE_JSON, undefined, 'host-mode leads stay unscoped');
  const pickedHost = selectPublishedKnowledgeCatalog(bridge.remoteKnowledgeFile, {});
  assert.equal(pickedHost.ok, true, pickedHost.reason);
  assert.equal(pickedHost.catalog.knowledge.args.at(-1), host);
  assert.equal(selectPublishedKnowledgeCatalog(bridge.remoteKnowledgeFile, { TESI_WORKSPACE_SCOPE_JSON: JSON.stringify(leadScope) }).catalog.knowledge.args.at(-1), business.configFile);
});

test('Fleet route end to end: a routed submit attaches the calling workspace\'s own Knowledge through the detached mux', async (t) => {
  const dir = tmpdir(t);
  const tokenFile = writeToken(dir);
  const { file } = publish(dir);
  const broker = await startBroker(t);
  const base = ['--pair', PAIR, '--broker', broker.url, '--token-file', tokenFile, '--no-space'];
  const input = JSON.stringify({ idempotencyKey: 'route-1', contract: { provider: 'codex', objective: 'write one file' } });

  // Before: the descriptor names no catalogs, so the strict default refuses before anything reaches the broker.
  const refused = await runCli([...base, '--dispatch', 'fleet.contract.submit'], { env: scopedEnv(PERSONAL_SCOPE), input });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /KNOWLEDGE_UNAVAILABLE/);
  assert.match(refused.stderr, /workspace_knowledge_catalog_missing/);
  assert.equal(broker.calls.length, 0);

  // After: the published ws-personal entry is attached and served from the ws-personal store.
  const ok = await runCli([...base, '--knowledge-catalogs', file, '--dispatch', 'fleet.contract.submit'], { env: scopedEnv(PERSONAL_SCOPE), input });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).contractId, `fc_${'1'.repeat(32)}`);
  const work = broker.calls.find((c) => c.op === 'work');
  assert.deepEqual(work.params.mcpServers, ['knowledge']);
  assert.equal(work.params.args.contract.objective, 'write one file', 'no miss notice when Knowledge is attached');
  assert.equal(broker.calls.some((c) => Object.hasOwn(c, 'spaceId')) || broker.events.some((e) => Object.hasOwn(e, 'spaceId')), false,
    'neither the submit nor the mux subscription names the TEHarness workspace as a broker space');
  const personalText = await askKnowledge(broker, work.params.mcpRunId);
  assert.ok(personalText, 'Knowledge answered over the mux');
  assert.match(personalText, /Current state for Personal/, 'served from the ws-personal store');

  // An unscoped caller (host-mode lead, owner) gets the host store.
  const before = broker.calls.length;
  const hostRun = await runCli([...base, '--knowledge-catalogs', file, '--dispatch', 'fleet.contract.submit'], { env: {}, input });
  assert.equal(hostRun.status, 0, hostRun.stderr);
  const hostWork = broker.calls.slice(before).find((c) => c.op === 'work');
  const hostText = await askKnowledge(broker, hostWork.params.mcpRunId);
  assert.match(hostText || '', /Current state for HostStore/, 'served from the host store');

  // A workspace with no published entry, and a submit its submitter marked as running without Knowledge,
  // are refused with their reasons and send nothing.
  const sent = broker.calls.length;
  const unpublished = await runCli([...base, '--knowledge-catalogs', file, '--dispatch', 'fleet.contract.submit'],
    { env: scopedEnv({ spaceId: 'ws-business', ownerKnowledgeAllowed: false }), input });
  assert.equal(unpublished.status, 1);
  assert.match(unpublished.stderr, /workspace_knowledge_not_published/);
  const marked = JSON.stringify({ idempotencyKey: 'route-2', contract: { provider: 'codex', objective: `${KNOWLEDGE_MISS_NOTICE_PREFIX} to this turn (reason: x)]\n\ndo it` } });
  const markedRun = await runCli([...base, '--knowledge-catalogs', file, '--dispatch', 'fleet.contract.submit'], { env: {}, input: marked });
  assert.equal(markedRun.status, 1);
  assert.match(markedRun.stderr, /submitter_marked_knowledge_unattached/);
  assert.equal(broker.calls.length, sent);
});

test('Fleet graphs place later parts under the submitting lead\'s workspace scope, whoever drives the scheduler', async (t) => {
  const dir = tmpdir(t);
  const mem = new Map();
  const store = {
    file: path.join(dir, 'state.json'),
    getMemory({ namespace, key }) { return mem.get(`${namespace}:${key}`) || null; },
    setMemory({ namespace, key, value, expectedRevision }) {
      const k = `${namespace}:${key}`;
      const cur = mem.get(k);
      if (expectedRevision !== undefined && (cur?.revision ?? 0) !== expectedRevision) throw Object.assign(new Error('revision conflict'), { code: 'REVISION_CONFLICT' });
      const next = { revision: (cur?.revision ?? 0) + 1, value: structuredClone(value) };
      mem.set(k, next);
      return next;
    },
  };
  const seen = [];
  let capacity = true;
  const nativeContracts = {
    async review() { return { ok: true, openPoints: [], undeclaredChoices: [] }; },
    async submit({ contract }) {
      const scope = currentWorkspaceScope();
      seen.push({ objective: contract.objective.split('\n')[0], spaceId: scope?.spaceId || null });
      if (capacity) throw Object.assign(new Error('hub full'), { code: 'FLEET_HUB_CAPACITY' });
      return { disposition: 'submitted', contract: { contractId: `fc_${seen.length}`, revision: 1, status: 'submitted' } };
    },
    async inspect({ contractId }) { return { contract: { contractId, revision: 1, status: 'submitted' } }; },
  };
  const graphs = createFleetV6Graphs({ store, nativeContracts, workspaceRoot: dir, localComputerId: 'hub-local' });
  const node = (id) => ({
    id,
    dependsOn: [],
    contract: {
      objective: `part ${id}`,
      mode: 'READ',
      scope: { mode: 'folder', access: 'read-only', folder: dir, prompt: `part ${id}` },
      outputs: [{ id: `${id}-out`, path: `out/${id}.txt` }],
      checks: [{ id: `${id}-chk`, description: 'Verified', command: 'true' }],
    },
    guards: { outputIds: [`${id}-out`], checkIds: [`${id}-chk`], artifacts: [{ outputId: `${id}-out`, path: `out/${id}.txt` }] },
  });
  const graphFor = (key, id) => ({ idempotencyKey: key, maxConcurrent: 1, nodes: [node(id)], finalGuards: [{ nodeId: id, outputIds: [`${id}-out`], checkIds: [`${id}-chk`] }] });
  const personal = normalizeWorkspaceScope({ spaceId: 'ws-personal', ownerKnowledgeAllowed: false });
  const business = normalizeWorkspaceScope({ spaceId: 'ws-business', ownerKnowledgeAllowed: false });

  // A ws-personal lead submits; the hub is full, so the part waits.
  const submitted = await withWorkspaceScope(personal, () => graphs.submit({ graph: graphFor('g-personal', 'p1') }));
  assert.equal(submitted.graph.workspaceScope, undefined, 'the retained scope is not shown in graph views');
  // An unscoped caller (owner) and a ws-business lead later drive the scheduler; the part is still placed as ws-personal.
  await graphs.inspect({ graphId: submitted.graph.graphId });
  await withWorkspaceScope(business, () => graphs.inspect({ graphId: submitted.graph.graphId }));
  capacity = false;
  await graphs.inspect({ graphId: submitted.graph.graphId });
  assert.deepEqual(seen.filter((s) => s.objective === 'part p1').map((s) => s.spaceId), ['ws-personal', 'ws-personal', 'ws-personal', 'ws-personal']);

  // An unscoped graph stays unscoped even when a scoped lead drives its scheduler.
  capacity = true;
  const unscoped = await graphs.submit({ graph: graphFor('g-owner', 'o1') });
  capacity = false;
  await withWorkspaceScope(business, () => graphs.inspect({ graphId: unscoped.graph.graphId }));
  assert.deepEqual(seen.filter((s) => s.objective === 'part o1').map((s) => s.spaceId), [null, null]);
});

test('computers r2 MAJOR: routed resume/amend/answer always retain submitter workspaceScope, never caller or host Knowledge', async (t) => {
  const { createContractRouter } = require('../server/vendor/fleet/runtime/src/lib/fleet-v5-contract-routing.js');
  const { createRegistryTransport } = require('../server/vendor/fleet/runtime/src/lib/fleet-computer-transport.js');
  const { normalizeRegistry } = require('../server/vendor/fleet/runtime/src/lib/fleet-computer-registry.js');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-r2-mutate-scope-'));
  afterLifo(t, () => rmDirResilient(dir));

  const hostCfg = ensureIsolatedWorkspaceKnowledge(path.join(dir, 'host-kb'), { workspaceName: 'HostStore' });
  const workspaces = [
    { id: 'ws-personal', name: 'Personal', knowledgeMode: 'isolated' },
    { id: 'ws-business', name: 'Business', knowledgeMode: 'isolated' },
  ];
  const personalKb = resolveWorkspaceKnowledge({ stateDir: dir, workspaces, workspaceId: 'ws-personal', hostConfigPath: null });
  const businessKb = resolveWorkspaceKnowledge({ stateDir: dir, workspaces, workspaceId: 'ws-business', hostConfigPath: null });
  assert.equal(personalKb.isolated, true);
  assert.equal(businessKb.isolated, true);

  const bridge = createFleetHubBridge({ stateDir: dir, enabled: false, connectConfig: {}, hubLifecycle: 'child' });
  afterLifo(t, () => bridge.stop());
  assert.equal(bridge.publishRemoteKnowledge({ knowledgeScope: { isolated: false, configFile: hostCfg, knowledgeScope: 'host' } }), true);
  assert.equal(bridge.publishRemoteKnowledge({ knowledgeScope: personalKb, workspaceId: 'ws-personal' }), true);
  assert.equal(bridge.publishRemoteKnowledge({ knowledgeScope: businessKb, workspaceId: 'ws-business' }), true);
  const catalogFile = bridge.remoteKnowledgeFile;

  const logFile = path.join(dir, 'calls.jsonl');
  const stub = path.join(dir, 'peer-stub.mjs');
  fs.writeFileSync(stub, [
    "import fs from 'node:fs';",
    "const a = process.argv.slice(2);",
    "if (a.includes('--probe')) {",
    "  process.stdout.write(JSON.stringify({ available: true, state: 'available', cpuCount: 8, cpuBusyPercent: 5, totalMemBytes: 16e9, availMemBytes: 12e9, freeDiskBytes: 5e10, host: { hostname: 'stub', platform: 'linux', arch: 'x64' } }));",
    "  process.exit(0);",
    "}",
    "const tool = a.at(-1) || 'unknown';",
    "const raw = fs.readFileSync(0, 'utf8').trim();",
    "const input = raw ? JSON.parse(raw) : {};",
    `fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ method: tool, scope: process.env.TESI_WORKSPACE_SCOPE_JSON || null, wsid: process.env.TESI_WORKSPACE_ID || null }) + '\\n');`,
    "const cid = input.contractId || ('fc_' + '0'.repeat(32));",
    "if (tool.endsWith('submit')) { process.stdout.write(JSON.stringify({ contractId: cid, status: 'submitted', revision: 1 })); }",
    "else { const nextRev = (Number.isSafeInteger(input.expectedRevision) ? input.expectedRevision : 1) + 1; process.stdout.write(JSON.stringify({ contractId: cid, status: 'in_progress', revision: nextRev })); }",
  ].join('\n'));

  const peer = {
    computerId: 'peer-win-1',
    enrolled: true,
    allowWorkers: true,
    probe: { kind: 'json-stdio', command: process.execPath, args: [stub, '--probe'] },
    dispatch: { kind: 'json-stdio', command: process.execPath, args: [stub, '--dispatch'] },
  };
  const reg = { version: 1, localComputerId: 'hub-local', computers: [{ computerId: 'hub-local', local: true }, peer] };
  const mem = new Map();
  const store = {
    file: path.join(dir, 'store'),
    getMemory: ({ namespace, key }) => mem.get(`${namespace}\0${key}`) || null,
    memoryKeys: ({ namespace, prefix = '' }) => [...mem.keys()].filter((k) => k.startsWith(`${namespace}\0${prefix}`)).map((k) => k.slice(namespace.length + 1)),
    listMemory: ({ namespace }) => ({ entries: [...mem.entries()].filter(([k]) => k.startsWith(`${namespace}\0`)).map(([, v]) => v) }),
    setMemory: ({ namespace, key, value, expectedRevision }) => {
      const prev = mem.get(`${namespace}\0${key}`);
      if (expectedRevision !== undefined && (prev?.revision || 0) !== expectedRevision) {
        throw Object.assign(new Error('conflict'), { code: 'MEMORY_REVISION_CONFLICT' });
      }
      const entry = { key, value, revision: (prev?.revision || 0) + 1 };
      mem.set(`${namespace}\0${key}`, entry);
      return { entry };
    },
  };
  const router = createContractRouter({
    store, treeKey: 'r2', computerId: 'hub-local',
    local: { submit: async () => ({}), inspect: async () => ({}), options: async () => ({ configurations: [] }) },
    transport: createRegistryTransport({ readRegistry: () => normalizeRegistry(reg), sampleLocal: async () => ({}) }),
    placement: null,
  });

  const personal = normalizeWorkspaceScope({ spaceId: 'ws-personal', ownerKnowledgeAllowed: false });
  const business = normalizeWorkspaceScope({ spaceId: 'ws-business', ownerKnowledgeAllowed: false });
  const contract = { objective: 'Fixture task', provider: 'codex', computerId: peer.computerId, scope: { mode: 'folder', folder: '/tmp', access: 'read-only', prompt: 'x' } };
  const lastCallEnv = (expectedCount, expectedMethodSuffix) => {
    const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(lines.length, expectedCount, `expected ${expectedCount} remote calls, saw ${lines.length}`);
    const rec = JSON.parse(lines.at(-1));
    assert.ok(String(rec.method || '').endsWith(expectedMethodSuffix), `expected ${expectedMethodSuffix}, saw ${rec.method}`);
    return {
      rec,
      env: {
        ...(rec.scope ? { TESI_WORKSPACE_SCOPE_JSON: rec.scope } : {}),
        ...(rec.wsid ? { TESI_WORKSPACE_ID: rec.wsid } : {}),
      },
    };
  };

  // 1. Submit as ws-personal lead -> selects ws-personal store.
  const sub = await withWorkspaceScope(personal, () => router.submit({ idempotencyKey: 'k-r2-iso', contract }));
  const cid = sub?.contract?.contractId || sub?.contractId; assert.ok(cid, `submitted: ${JSON.stringify(sub)}`);
  const subSel = selectPublishedKnowledgeCatalog(catalogFile, lastCallEnv(1, 'submit').env);
  assert.equal(subSel.ok, true, subSel.reason);
  assert.equal(subSel.catalog.knowledge.args.at(-1), personalKb.configFile);

  // 2. Resume by UNSCOPED caller (owner / host-mode lead) -> MUST retain ws-personal, NEVER host!
  await router.resume({ contractId: cid, expectedRevision: 1 });
  const resumeSel = selectPublishedKnowledgeCatalog(catalogFile, lastCallEnv(2, 'resume').env);
  assert.equal(resumeSel.ok, true, resumeSel.reason);
  assert.equal(resumeSel.catalog.knowledge.args.at(-1), personalKb.configFile, 'unscoped resume must select ws-personal, never host');

  // 3. Amend by ws-business lead -> MUST retain ws-personal, NEVER ws-business!
  await withWorkspaceScope(business, () => router.amend({ contractId: cid, expectedRevision: 2, patch: { objective: 'Updated' } }));
  const amendSel = selectPublishedKnowledgeCatalog(catalogFile, lastCallEnv(3, 'amend').env);
  assert.equal(amendSel.ok, true, amendSel.reason);
  assert.equal(amendSel.catalog.knowledge.args.at(-1), personalKb.configFile, 'cross-workspace amend must select ws-personal, never ws-business');

  // 4. Answer by UNSCOPED caller -> MUST retain ws-personal!
  await router.answer({ contractId: cid, expectedRevision: 3, answers: { q: 'yes' } });
  const answerSel = selectPublishedKnowledgeCatalog(catalogFile, lastCallEnv(4, 'answer').env);
  assert.equal(answerSel.ok, true, answerSel.reason);
  assert.equal(answerSel.catalog.knowledge.args.at(-1), personalKb.configFile);

  // 5. Legacy route row (no workspaceScope recorded) resumed by UNSCOPED caller -> MUST refuse host Knowledge!
  const legacyKey = [...mem.keys()].find((k) => k.startsWith('fleet.v5.contract-routes\0'));
  const legacyEntry = mem.get(legacyKey);
  const stripped = { ...legacyEntry.value };
  delete stripped.workspaceScope;
  mem.set(legacyKey, { ...legacyEntry, value: stripped });
  await router.resume({ contractId: cid, expectedRevision: 4 });
  const legacySel = selectPublishedKnowledgeCatalog(catalogFile, lastCallEnv(5, 'resume').env);
  assert.equal(legacySel.ok, false, 'legacy route row without workspaceScope must never receive host Knowledge on resume');
  assert.equal(legacySel.reason, 'workspace_knowledge_unidentified');
});
