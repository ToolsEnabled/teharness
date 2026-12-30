// Connect broker scope for Fleet-routed work (Max-Ship computers workstream, 2026-12-05).
//
// A TEHarness lead in a workspace with isolated Knowledge (ws-personal, ws-business) reaches Fleet with
// TESI_WORKSPACE_SCOPE_JSON {spaceId: <TEHarness workspace>}. Fleet passes that spaceId to the Connect
// dispatch as TESI_WORKSPACE_ID, and guest-connected-work.mjs sent it to the owner broker as the broker
// space. The broker only knows its own spaces and refused every call device_workspace_not_attached
// (Fleet: FLEET_COMPUTER_CALL_REFUSED), so routed work from those leads never reached another computer.
// These tests run the real registry builder, the real guest-connected-work CLI, the real Fleet registry
// transport and the real contract router against a loopback broker that refuses unknown spaces the same way.
import test from 'node:test';
import { afterLifo, rmDirResilient } from './helpers/cleanup.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { buildComputersRegistryObject, BUNDLED_GUEST_CONNECTED_WORK } from '../server/lib/fleet-hub-bridge.mjs';

const require = createRequire(import.meta.url);
const { normalizeRegistry } = require('../server/vendor/fleet/runtime/src/lib/fleet-computer-registry.js');
const { createRegistryTransport } = require('../server/vendor/fleet/runtime/src/lib/fleet-computer-transport.js');
const { createContractRouter } = require('../server/vendor/fleet/runtime/src/lib/fleet-v5-contract-routing.js');
const { withWorkspaceScope } = require('../server/vendor/fleet/runtime/src/lib/fleet-workspace-scope.js');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GUEST = BUNDLED_GUEST_CONNECTED_WORK;
const PAIR_A = 'pair-' + 'a'.repeat(32);
const PAIR_B = 'pair-' + 'b'.repeat(32);
const TOKEN = 'broker-scope-test-token';
const TEHARNESS_SCOPE = { workspaceId: 'ws-personal', spaceId: 'ws-personal', ownerKnowledgeAllowed: false };

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-broker-scope-'));
  fs.chmodSync(dir, 0o700);
  afterLifo(t, () => rmDirResilient(dir));
  return dir;
}

// A loopback broker shaped like tesi-owner-device-broker + connect relay: a request that names a space the
// broker does not have is refused 403 device_workspace_not_attached; no space means the account's own scope.
async function startBroker(t, { spaces = [] } = {}) {
  const bodies = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const send = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: 'unauthorized' });
    if (req.url === '/v1/device/events') {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.write('\n');
      return;
    }
    if (req.method !== 'POST' || req.url !== '/v1/device/call') return send(404, { error: 'not_found' });
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    bodies.push(body);
    if (body.spaceId !== undefined && !spaces.includes(body.spaceId)) return send(403, { error: 'device_workspace_not_attached' });
    if (body.op === 'probe') {
      return send(200, { ok: true, value: { available: true, resources: {
        cpuCount: 8, cpuBusyPercent: 12, totalMemBytes: 16e9, availMemBytes: 12e9, freeDiskBytes: 50e9,
        host: { hostname: `mock-${body.pairId.slice(5, 9)}`, platform: 'linux', arch: 'x64' } } } });
    }
    if (body.op === 'work' && body.params?.method === 'options') {
      return send(200, { ok: true, value: { candidates: [{ id: 'mock-candidate', configuration: { provider: 'claude' } }] } });
    }
    if (body.op === 'work' && body.params?.method === 'submit') {
      return send(200, { ok: true, value: { contract: { contractId: 'fc_routed_1', status: 'in_progress', revision: 1 } } });
    }
    return send(400, { error: 'request_refused' });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  afterLifo(t, () => { server.closeAllConnections?.(); return new Promise(resolve => server.close(resolve)); });
  return { url: `http://127.0.0.1:${server.address().port}/`, bodies };
}

function writeToken(dir) {
  const file = path.join(dir, 'bridge.token');
  fs.writeFileSync(file, TOKEN + '\n', { mode: 0o600 });
  return file;
}

function registryFor({ brokerUrl, tokenFile, brokerSpaceId = null, existingComputers = [] }) {
  return buildComputersRegistryObject({
    localComputerId: 'hub-local',
    fleetStateRoot: '/tmp/unused-fleet-state',
    brokerUrl,
    tokenFile,
    nodePath: process.execPath,
    strictDescriptors: true,
    brokerSpaceId,
    existingComputers,
    connectRows: [
      { pairId: PAIR_A, name: 'LinuxPeer', state: 'connected', folder: '/home/user/Work', allowWorkers: true, workAllowed: true, platform: 'linux' },
      { pairId: PAIR_B, name: 'WinPeer', state: 'connected', folder: 'C:\\Users\\user\\Work', allowWorkers: true, workAllowed: true, platform: 'win32' },
    ],
  });
}

// Asynchronous on purpose: the loopback broker runs in this process, so a synchronous spawn would block it.
function runCli(args, { env = {}, input = '' } = {}) {
  const { spawn } = require('node:child_process');
  const cleanEnv = Object.fromEntries(Object.entries(process.env)
    .filter(([k]) => !k.startsWith('TESI_') && !k.startsWith('TOOLSENABLED_') && !k.startsWith('HOST_SERVICE_')));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [GUEST, ...args], { env: { ...cleanEnv, ...env }, cwd: os.tmpdir(), stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
    child.stdin.end(input);
  });
}

const scopedEnv = {
  TESI_WORKSPACE_SCOPE_JSON: JSON.stringify(TEHARNESS_SCOPE),
  TESI_WORKSPACE_ID: TEHARNESS_SCOPE.spaceId,
};

test('registry descriptors name the broker scope: --no-space by default, --space-id when one is configured', () => {
  const plain = registryFor({ brokerUrl: 'http://127.0.0.1:19999/', tokenFile: '/tmp/bridge.token' });
  const peers = plain.computers.filter(c => c.connectedPairId);
  assert.equal(peers.length, 2);
  for (const peer of peers) {
    for (const mode of ['probe', 'dispatch']) {
      const args = peer[mode].args;
      assert.ok(args.includes('--no-space'), `${peer.computerId} ${mode} must be account-scoped: ${args.join(' ')}`);
      assert.equal(args.includes('--space-id'), false);
      assert.equal(args.at(-1), mode === 'probe' ? '--probe' : '--dispatch', 'the mode flag stays last so Fleet can append the tool name');
    }
    assert.equal(peer.dispatch.timeoutMs, 620000);
  }
  // The registry Fleet reads still validates.
  assert.equal(normalizeRegistry(plain).computers.filter(c => c.dispatch).length, 2);

  const configured = registryFor({ brokerUrl: 'http://127.0.0.1:19999/', tokenFile: '/tmp/bridge.token', brokerSpaceId: 'uws_owner_space' });
  for (const peer of configured.computers.filter(c => c.connectedPairId)) {
    const args = peer.dispatch.args;
    assert.deepEqual(args.slice(args.indexOf('--space-id'), args.indexOf('--space-id') + 2), ['--space-id', 'uws_owner_space']);
    assert.equal(args.includes('--no-space'), false);
  }
  // A malformed configured scope is never written into a command line.
  const bad = registryFor({ brokerUrl: 'http://127.0.0.1:19999/', tokenFile: '/tmp/bridge.token', brokerSpaceId: 'bad space;rm' });
  assert.ok(bad.computers.find(c => c.connectedPairId).dispatch.args.includes('--no-space'));
});

test('a retained descriptor this bridge wrote earlier is rewritten; a hand-written one is left alone', () => {
  const oldScript = '/old/release/server/vendor/fleet/connected-computer/guest-connected-work.mjs';
  const stalePair = 'pair-' + 'c'.repeat(32);
  const manualPair = 'pair-' + 'd'.repeat(32);
  const stale = {
    computerId: 'device-stale', connectedPairId: stalePair, enrolled: true, platform: 'linux',
    probe: { kind: 'json-stdio', command: process.execPath, args: [oldScript, '--pair', stalePair, '--broker', 'http://127.0.0.1:19999/', '--token-file', '/tmp/bridge.token', '--probe'] },
    dispatch: { kind: 'json-stdio', command: process.execPath, args: [oldScript, '--pair', stalePair, '--broker', 'http://127.0.0.1:19999/', '--token-file', '/tmp/bridge.token', '--dispatch'], timeoutMs: 300000 },
  };
  const manual = {
    computerId: 'device-manual', connectedPairId: manualPair, enrolled: true, platform: 'linux',
    probe: { kind: 'json-stdio', command: '/usr/local/bin/custom-probe', args: ['--pair', manualPair] },
    dispatch: { kind: 'json-stdio', command: '/usr/local/bin/custom-dispatch', args: ['--pair', manualPair] },
  };
  const reg = registryFor({ brokerUrl: 'http://127.0.0.1:19999/', tokenFile: '/tmp/bridge.token', existingComputers: [stale, manual] });
  const s = reg.computers.find(c => c.computerId === 'device-stale');
  assert.equal(s.probe.args[0], GUEST, 'retained bridge descriptors follow the current release script');
  assert.ok(s.probe.args.includes('--no-space') && s.dispatch.args.includes('--no-space'));
  assert.equal(s.dispatch.timeoutMs, 300000, 'a retained timeout is kept');
  const m = reg.computers.find(c => c.computerId === 'device-manual');
  assert.deepEqual(m.probe, manual.probe);
  assert.deepEqual(m.dispatch, manual.dispatch);
});

test('guest CLI: --no-space never sends the caller workspace as the broker space; default guest behaviour is unchanged without it', async (t) => {
  const dir = tempDir(t);
  const tokenFile = writeToken(dir);
  const broker = await startBroker(t, { spaces: ['uws_owner_space'] });
  const base = ['--pair', PAIR_A, '--broker', broker.url, '--token-file', tokenFile];

  // Before the fix (descriptor without a scope) a TEHarness-scoped caller is refused by the broker.
  const refused = await runCli([...base, '--dispatch', 'fleet.contract.options'], { env: scopedEnv, input: '{}' });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /DEVICE_WORKSPACE_NOT_ATTACHED/);
  assert.equal(broker.bodies.at(-1).spaceId, 'ws-personal', 'without --no-space the ambient workspace is still forwarded (standalone guest callers rely on it)');

  const probe = await runCli([...base, '--no-space', '--probe'], { env: scopedEnv });
  assert.equal(probe.status, 0, probe.stderr);
  assert.equal(JSON.parse(probe.stdout).state, 'available');
  assert.equal(Object.hasOwn(broker.bodies.at(-1), 'spaceId'), false);

  const options = await runCli([...base, '--no-space', '--dispatch', 'fleet.contract.options'], { env: scopedEnv, input: '{}' });
  assert.equal(options.status, 0, options.stderr);
  assert.equal(JSON.parse(options.stdout).candidates.length, 1);
  assert.equal(Object.hasOwn(broker.bodies.at(-1), 'spaceId'), false);

  // Fleet's readOutput/writeInput append a per-call --space-id; the descriptor's --no-space still decides.
  const appended = await runCli([...base, '--no-space', '--space-id', 'ws-personal', '--dispatch', 'fleet.contract.options'], { env: scopedEnv, input: '{}' });
  assert.equal(appended.status, 0, appended.stderr);
  assert.equal(Object.hasOwn(broker.bodies.at(-1), 'spaceId'), false);

  // An explicitly configured broker space is sent as before.
  const configured = await runCli([...base, '--space-id', 'uws_owner_space', '--dispatch', 'fleet.contract.options'], { env: scopedEnv, input: '{}' });
  assert.equal(configured.status, 0, configured.stderr);
  assert.equal(broker.bodies.at(-1).spaceId, 'uws_owner_space');
});

test('Fleet routing: a TEHarness-scoped options call reaches every Connect computer, and a refusal keeps its destination code', async (t) => {
  const dir = tempDir(t);
  const tokenFile = writeToken(dir);
  const broker = await startBroker(t);
  const mem = new Map();
  const store = {
    file: path.join(dir, 'store'),
    memoryKeys: ({ namespace, prefix }) => [...mem.keys()].filter(k => k.startsWith(`${namespace}\0${prefix}`)).map(k => k.slice(namespace.length + 1)),
    getMemory: ({ namespace, key }) => mem.get(`${namespace}\0${key}`) || null,
    setMemory: ({ namespace, key, value }) => {
      const prior = mem.get(`${namespace}\0${key}`);
      const entry = { value, revision: (prior?.revision || 0) + 1 };
      mem.set(`${namespace}\0${key}`, entry);
      return { entry };
    },
  };
  const routerFor = registry => createContractRouter({
    store,
    treeKey: 'broker-scope-test',
    computerId: 'hub-local',
    local: { submit: async () => ({}), inspect: async () => ({}), options: async () => ({ configurations: [] }) },
    transport: createRegistryTransport({ readRegistry: () => normalizeRegistry(registry), sampleLocal: async () => ({}) }),
    placement: null,
  });

  const fixed = registryFor({ brokerUrl: broker.url, tokenFile });
  const fixedResult = await withWorkspaceScope(TEHARNESS_SCOPE, () => routerFor(fixed).options({ request: {} }));
  const fixedPeers = fixedResult.computers.filter(c => c.computerId !== 'hub-local');
  assert.equal(fixedPeers.length, 2);
  for (const peer of fixedPeers) {
    assert.equal(peer.error, undefined, `${peer.computerId}: ${JSON.stringify(peer.error)}`);
    assert.equal(peer.reachability.state, 'reachable');
    assert.equal(peer.candidates.length, 1);
  }
  assert.equal(broker.bodies.some(b => Object.hasOwn(b, 'spaceId')), false, 'no broker request named the TEHarness workspace');

  // The same registry without a broker scope (what the bridge wrote before) is refused for a scoped caller,
  // and the options row now says why.
  const unscoped = structuredClone(fixed);
  for (const c of unscoped.computers) for (const mode of ['probe', 'dispatch']) {
    if (c[mode]) c[mode].args = c[mode].args.filter(a => a !== '--no-space');
  }
  const refusedResult = await withWorkspaceScope(TEHARNESS_SCOPE, () => routerFor(unscoped).options({ request: {} }));
  for (const peer of refusedResult.computers.filter(c => c.computerId !== 'hub-local')) {
    assert.deepEqual(peer.error, { code: 'FLEET_COMPUTER_CALL_REFUSED', destinationCode: 'DEVICE_WORKSPACE_NOT_ATTACHED' });
  }
});

test('allowedBrokerSpaces (--allowed-spaces) honors mapped TEHARNESS_CONNECT_WORKSPACE_IDS while stripping unmapped workspaces', async (t) => {
  const dir = tempDir(t);
  const tokenFile = writeToken(dir);
  const broker = await startBroker(t, { spaces: ['ws-mapped'] });

  const reg = buildComputersRegistryObject({
    localComputerId: 'hub-local',
    fleetStateRoot: dir,
    brokerUrl: broker.url,
    tokenFile,
    nodePath: process.execPath,
    strictDescriptors: true,
    allowedBrokerSpaces: ['ws-mapped', 'bad space;rm'],
    connectRows: [{ pairId: PAIR_A, name: 'LinuxPeer', folder: dir, platform: 'linux', state: 'connected', allowWorkers: true, workAllowed: true }],
  });
  const peer = reg.computers.find((c) => c.connectedPairId === PAIR_A);
  assert.ok(peer.dispatch.args.includes('--no-space'));
  assert.equal(peer.dispatch.args[peer.dispatch.args.indexOf('--allowed-spaces') + 1], 'ws-mapped');

  const normalized = normalizeRegistry(reg);
  const transport = createRegistryTransport({ readRegistry: () => normalized, sampleLocal: async () => ({}) });
  const target = normalized.computers.find((c) => c.connectedPairId === PAIR_A);

  // Mapped workspace ws-mapped passes its spaceId through to the broker.
  await withWorkspaceScope({ workspaceId: 'ws-mapped', spaceId: 'ws-mapped', ownerKnowledgeAllowed: false }, async () => {
    const res = await transport.call(target, 'options', { request: {} });
    assert.ok(res);
  });
  assert.equal(broker.bodies.at(-1).spaceId, 'ws-mapped');

  // Unmapped workspace ws-personal still falls back to account scope (no spaceId sent).
  await withWorkspaceScope(TEHARNESS_SCOPE, async () => {
    const res = await transport.call(target, 'options', { request: {} });
    assert.ok(res);
  });
  assert.equal(Object.hasOwn(broker.bodies.at(-1), 'spaceId'), false);
});

test('Fleet-routed submit via --no-space --state-dir attaches workspace Knowledge over reverse-MCP under strict default', async (t) => {
  const dir = tempDir(t);
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const tokenFile = writeToken(dir);
  const broker = await startBroker(t);

  const reg = buildComputersRegistryObject({
    localComputerId: 'hub-local',
    fleetStateRoot: path.join(stateDir, 'fleet'),
    stateDir,
    brokerUrl: broker.url,
    tokenFile,
    nodePath: process.execPath,
    strictDescriptors: true,
    connectRows: [{ pairId: PAIR_A, name: 'LinuxPeer', folder: dir, platform: 'linux', state: 'connected', allowWorkers: true, workAllowed: true }],
  });
  const peer = reg.computers.find((c) => c.connectedPairId === PAIR_A);
  assert.ok(peer.dispatch.args.includes('--no-space'));
  assert.equal(peer.dispatch.args[peer.dispatch.args.indexOf('--state-dir') + 1], stateDir);

  const normalized = normalizeRegistry(reg);
  const transport = createRegistryTransport({ readRegistry: () => normalized, sampleLocal: async () => ({}) });
  const target = normalized.computers.find((c) => c.connectedPairId === PAIR_A);

  const res = await withWorkspaceScope(TEHARNESS_SCOPE, () =>
    transport.call(target, 'submit', { idempotencyKey: 'k-routed-1', contract: { objective: 'Verify routed Knowledge', provider: 'claude' } })
  );
  assert.equal(res?.contract?.contractId, 'fc_routed_1');
  const submitReq = broker.bodies.find((b) => b.op === 'work' && b.params?.method === 'submit');
  assert.ok(submitReq, 'submit reached the broker');
  assert.equal(Object.hasOwn(submitReq, 'spaceId'), false, 'no TEHarness workspace leaked as broker space');
  assert.deepEqual(submitReq.params.mcpServers, ['knowledge'], 'Fleet-routed submit carries Knowledge MCP');
  assert.match(submitReq.params.mcpRunId, /^wrun_/);
});
