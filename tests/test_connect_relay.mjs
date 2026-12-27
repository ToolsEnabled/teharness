/**
 * TEHarness Connect: device-code pairing + the 1.0.50 relay, end to end on loopback.
 *
 * Everything runs on 127.0.0.1: a stub account service (tests/fixtures/connect-stub-account.mjs), the REAL
 * toolsenabled-relay production entrypoint as a child process (tests/fixtures/toolsenabled-relay), and a
 * byte-recording TCP proxy in front of the relay edge so the test can prove the relay only carried sealed
 * frames. No paid API, no production endpoint, no writes outside temporary folders.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { startClaim, waitForApproval, ensureIdentity, readGrant, deviceStatus, forgetLocalGrant, tesiDeviceIdFor,
  approvalUrl, normalizeOrigin } from '../server/lib/connect-pairing.mjs';
import { createConnectHost, createMachineBridge, createConnectVault, relayDeviceIdFor, defaultRelayUrl } from '../server/lib/connect-relay.mjs';
import { createStubAccount } from './fixtures/connect-stub-account.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const RELAY_BIN = path.join(here, 'fixtures', 'toolsenabled-relay', 'bin', 'online-fra-relay-service.js');
const tmp = prefix => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
  return dir;
};
const mode = file => fs.statSync(file).mode & 0o777;
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const waitFor = async (fn, ms = 20_000, label = 'condition') => {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${typeof label === 'function' ? label() : label}`); await new Promise(r => setTimeout(r, 100)); }
};

async function pairComputer(stub, origin, stateDir, name, { approve = true } = {}) {
  const claim = await startClaim({ origin, stateDir, name });
  const waiting = waitForApproval(claim, { stateDir });
  if (approve) await stub.approve({ code: claim.code });
  return { claim, outcome: await waiting };
}

// ---------------------------------------------------------------------------------------------------------
// Pairing: the existing ToolsEnabled Connect device-code flow, same files as the helper.
// ---------------------------------------------------------------------------------------------------------

test('pairing: claim -> person approves the code -> grant saved 0600 in the helper format -> acknowledged', async () => {
  const dir = tmp('thc-pair-');
  const stub = createStubAccount({ dbPath: path.join(dir, 'account.db'), relayControl: { port: 1, token: 'x' } });
  const origin = await stub.listen();
  try {
    const stateDir = path.join(dir, 'state');
    const claim = await startClaim({ origin, stateDir, name: 'Build Box' });
    assert.match(claim.code, /^[BCDFGHJKLMNPQRSTVWXZ23456789]{8}$/);
    assert.equal(claim.approveUrl, `${origin}/connect/?code=${claim.code}`);
    assert.equal(claim.intervalSeconds, 1);

    const identity = JSON.parse(fs.readFileSync(path.join(stateDir, 'identity.json'), 'utf8'));
    assert.deepEqual(Object.keys(identity).sort(), ['deviceId', 'name', 'privateKey', 'publicKey']);
    assert.equal(identity.deviceId, tesiDeviceIdFor(identity.publicKey), 'deviceId is the helper\'s dev-<sha256(pubPEM)[:24]>');
    assert.equal(crypto.createPrivateKey(identity.privateKey).asymmetricKeyType, 'ed25519');
    if (process.platform !== 'win32') {
      assert.equal(mode(path.join(stateDir, 'identity.json')), 0o600);
      assert.equal(mode(stateDir), 0o700);
    }

    const waiting = waitForApproval(claim, { stateDir });
    await new Promise(r => setTimeout(r, 1200)); // at least one pending poll before approval
    await stub.approve({ code: claim.code });
    const outcome = await waiting;
    assert.equal(outcome.state, 'granted');

    const saved = JSON.parse(fs.readFileSync(path.join(stateDir, 'device.json'), 'utf8'));
    for (const key of ['deviceToken', 'origin', 'pairId', 'deviceId', 'account', 'name']) assert.ok(key in saved, `device.json has ${key}`);
    assert.equal(saved.origin, origin);
    assert.equal(saved.deviceId, identity.deviceId);
    assert.match(saved.deviceToken, /^dt_[A-Za-z0-9_-]{43}$/);
    if (process.platform !== 'win32') assert.equal(mode(path.join(stateDir, 'device.json')), 0o600);
    assert.equal(stub.counters.acks, 1, 'the grant is acknowledged once, after it was saved');
    assert.ok(stub.counters.polls >= 2);
    assert.deepEqual(readGrant({ stateDir }).pairId, saved.pairId);

    const status = await deviceStatus({ stateDir });
    assert.equal(status.status, 'connected');
    assert.ok(!JSON.stringify(status).includes(saved.deviceToken), 'status never carries the device token');

    const forgot = forgetLocalGrant({ stateDir });
    assert.equal(forgot.forgotten, true);
    assert.ok(fs.existsSync(forgot.kept), 'forgetting renames the grant; nothing is deleted');
    assert.equal(readGrant({ stateDir }), null);
  } finally { await stub.close(); }
});

test('pairing: identity is created once and reused; a declined or expired code saves nothing', async () => {
  const dir = tmp('thc-decline-');
  const stub = createStubAccount({ dbPath: path.join(dir, 'account.db'), relayControl: { port: 1, token: 'x' }, claimTtlMs: 1500 });
  const origin = await stub.listen();
  try {
    const stateDir = path.join(dir, 'state');
    const first = ensureIdentity({ stateDir });
    const claim = await startClaim({ origin, stateDir });
    assert.equal(stub.claimByCode(claim.code).deviceId, first.deviceId, 'the claim uses the existing identity');
    const waiting = waitForApproval(claim, { stateDir });
    await stub.approve({ code: claim.code, decline: true });
    assert.equal((await waiting).state, 'declined');
    assert.equal(fs.existsSync(path.join(stateDir, 'device.json')), false);

    const late = await startClaim({ origin, stateDir });
    assert.equal((await waitForApproval(late, { stateDir })).state, 'expired');
    assert.equal(fs.existsSync(path.join(stateDir, 'device.json')), false);
    assert.equal(ensureIdentity({ stateDir }).deviceId, first.deviceId);
  } finally { await stub.close(); }
});

test('pairing: refuses a non-loopback http origin and an unreadable service answer, saving nothing', async () => {
  assert.throws(() => normalizeOrigin('http://example.com'), /https/);
  assert.equal(normalizeOrigin('https://toolsenabled.ai/'), 'https://toolsenabled.ai');
  assert.equal(approvalUrl('https://toolsenabled.ai', 'BCDF2345'), 'https://toolsenabled.ai/connect/?code=BCDF2345');
  const stateDir = tmp('thc-refuse-');
  const fetchImpl = async () => new Response(JSON.stringify({ error: 'connect_busy', message: 'Too many computers are connecting right now.' }), { status: 503 });
  await assert.rejects(startClaim({ origin: 'https://toolsenabled.ai', stateDir, fetchImpl }), /Too many computers/);
  assert.equal(fs.existsSync(path.join(stateDir, 'device.json')), false);
});

test('vault adapter: presents the helper files under the relay shell keys, read-only, with a private pin store', () => {
  const stateDir = tmp('thc-vault-');
  const identity = ensureIdentity({ stateDir });
  fs.writeFileSync(path.join(stateDir, 'device.json'), JSON.stringify({ deviceToken: 'dt_' + 'a'.repeat(43), origin: 'https://toolsenabled.ai',
    pairId: 'pair-' + '1'.repeat(32), deviceId: identity.deviceId, account: 'user@example.com', name: 'Laptop' }), { mode: 0o600 });
  const vault = createConnectVault({ stateDir });
  const credential = JSON.parse(vault.getSecret('custom.online_fra_device_credential_v1'));
  assert.equal(credential.deviceId, relayDeviceIdFor(identity.deviceId));
  assert.equal(credential.deviceId, 'device-' + identity.deviceId.slice(4));
  assert.match(vault.getSecret('custom.online_fra_device_identity_v1'), /PRIVATE KEY/);
  assert.throws(() => vault.setSecret('custom.online_fra_device_credential_v1', 'x'), /Pairing owns/);
  assert.throws(() => vault.getSecret('online-fra.peer-key-pin.v2.x'), e => e.code === 'SECRET_NOT_CONFIGURED');
  assert.equal(vault.getOrCreateSecret('online-fra.peer-key-pin.v2.x', 'first'), 'first');
  assert.equal(vault.getOrCreateSecret('online-fra.peer-key-pin.v2.x', 'second'), 'first', 'a pin is never replaced silently');
  if (process.platform !== 'win32') assert.equal(mode(path.join(stateDir, 'relay-pins.json')), 0o600);
  assert.throws(() => relayDeviceIdFor('dev-abc'), /teharness connect --repair/);
  assert.equal(defaultRelayUrl('https://toolsenabled.ai'), 'wss://toolsenabled.ai/v1/rendezvous');
});

test('machine bridge: probe always; running needs allowWork and stays inside the chosen folder', async () => {
  const closed = createMachineBridge({ allowWork: false });
  const probe = await (await closed.fetch('/teharness/v1/probe')).json();
  assert.equal(probe.allowWork, false);
  assert.deepEqual(Object.keys(probe.clis).sort(), ['agy', 'claude', 'codex', 'grok']);
  assert.equal((await closed.fetch('/teharness/v1/exec', { method: 'POST', body: Buffer.from('{"argv":["true"]}') })).status, 403);

  const folder = fs.realpathSync(tmp('thc-folder-'));
  fs.mkdirSync(path.join(folder, 'sub'));
  const open = createMachineBridge({ allowWork: true, folder });
  const run = async input => { const r = await open.fetch('/teharness/v1/exec', { method: 'POST', body: Buffer.from(JSON.stringify(input)) }); return { status: r.status, value: await r.json() }; };
  const ok = await run({ argv: [process.execPath, '-e', 'process.stdout.write(process.cwd())'], cwd: 'sub' });
  assert.equal(ok.status, 200); assert.equal(ok.value.code, 0); assert.equal(ok.value.stdout, path.join(folder, 'sub'));
  assert.equal((await run({ argv: [process.execPath, '-e', '1'], cwd: '..' })).status, 403);
  assert.equal((await run({ argv: 'rm -rf /' })).status, 400, 'a shell string is not argv');
  const big = await run({ argv: [process.execPath, '-e', 'process.stdout.write("x".repeat(200000))'] });
  assert.equal(big.value.truncated, true); assert.equal(big.value.stdout.length, 64 * 1024);
  assert.throws(() => createMachineBridge({ allowWork: true }), /absolute folder/);
});

// ---------------------------------------------------------------------------------------------------------
// End to end: hub + two computers, real relay process, sealed frames only.
// ---------------------------------------------------------------------------------------------------------

async function startRelay(dir, { accountDbPath, authorityPublicKeyPem }) {
  const controlPort = await freePort();
  const edgePort = await freePort();
  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(dir, 'authority.pub.pem'), authorityPublicKeyPem, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'control.token'), token, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'relay.json'), JSON.stringify({
    accountDbPath, leaseStatePath: path.join(dir, 'lease-state.db'), authorityPublicKeyPemPath: 'authority.pub.pem',
    controlTokenPath: 'control.token', generation: 1, controlHost: '127.0.0.1', controlPort,
    edge: { listenHost: '127.0.0.1', listenPort: edgePort, hostname: 'relay.example.test' },
  }));
  const vendoredWsParent = path.resolve(here, '..', 'tui', 'computer');
  const nodePath = [vendoredWsParent, process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
  const child = spawn(process.execPath, [RELAY_BIN, path.join(dir, 'relay.json')], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, NODE_PATH: nodePath },
  });
  let stderr = '';
  let exited = null;
  child.stderr.on('data', d => { stderr += d; });
  child.once('exit', (code, signal) => { exited = { code, signal }; });
  try {
    await waitFor(() => {
      if (exited) throw new Error(`relay exited early (code=${exited.code}, signal=${exited.signal})\n${stderr}`);
      return stderr.includes('online-fra-relay-service up') && stderr.includes('edge');
    }, 15_000, () => `relay start\n${stderr}`);
  } catch (err) {
    if (child.exitCode === null) child.kill('SIGKILL');
    throw err;
  }
  return { child, controlPort, edgePort, token, stderr: () => stderr };
}

function startRecordingProxy(targetPort) {
  const chunks = [];
  const sockets = new Set();
  const server = net.createServer(client => {
    const upstream = net.connect(targetPort, '127.0.0.1');
    sockets.add(client); sockets.add(upstream);
    client.on('data', d => { chunks.push(Buffer.from(d)); upstream.write(d); });
    upstream.on('data', d => { chunks.push(Buffer.from(d)); client.write(d); });
    const end = () => { client.destroy(); upstream.destroy(); };
    client.on('close', end); upstream.on('close', end); client.on('error', end); upstream.on('error', end);
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    port: server.address().port, bytes: () => Buffer.concat(chunks),
    close: () => new Promise(r => { for (const s of sockets) s.destroy(); server.close(r); }),
  })));
}

test('end to end: hub reaches two connected computers through the real 1.0.50 relay; the relay sees only sealed bytes', { timeout: 120_000 }, async () => {
  if (typeof globalThis.WebSocket !== 'function') {
    assert.fail('Connect needs Node 22+ (built-in WebSocket); this Node cannot run the transport.');
  }
  const dir = tmp('thc-e2e-');
  const relayControl = { port: 0, token: '' };
  const accountDbPath = path.join(dir, 'account.db');
  const stub = createStubAccount({ dbPath: accountDbPath, relayControl });
  let relay = null;
  let proxy = null;
  const hosts = [];
  try {
    const origin = await stub.listen();
    relay = await startRelay(dir, { accountDbPath, authorityPublicKeyPem: stub.authorityPublicKeyPem });
    relayControl.port = relay.controlPort; relayControl.token = relay.token;
    proxy = await startRecordingProxy(relay.edgePort);
    const relayUrl = `ws://127.0.0.1:${proxy.port}/v1/rendezvous`;
    const hubDir = path.join(dir, 'hub'), laptopDir = path.join(dir, 'laptop'), boxDir = path.join(dir, 'box');
    assert.equal((await pairComputer(stub, origin, hubDir, 'Hub')).outcome.state, 'granted');
    assert.equal((await pairComputer(stub, origin, laptopDir, 'Laptop')).outcome.state, 'granted');
    assert.equal((await pairComputer(stub, origin, boxDir, 'Build Box')).outcome.state, 'granted');
    assert.equal(stub.db.prepare('SELECT COUNT(*) n FROM relay_pairs').get().n, 2, 'one relay pair per connected computer, hub = machine-a');

    const folder = fs.realpathSync(tmp('thc-work-'));
    const shellOptions = { helloRetryMs: 200, handshakeTimeoutMs: 15_000 };
    const mk = (stateDir, bridge) => {
      const host = createConnectHost({ stateDir, relayUrl, allowInsecureLoopback: true, bridge, shellOptions, minBackoffMs: 250 });
      hosts.push(host); return host;
    };
    const hub = mk(hubDir, createMachineBridge({ allowWork: false, name: 'Hub' }));
    const laptop = mk(laptopDir, createMachineBridge({ allowWork: false, name: 'Laptop' }));
    const box = mk(boxDir, createMachineBridge({ allowWork: true, folder, name: 'Build Box' }));
    await Promise.all([hub.start(), laptop.start(), box.start()]);

    await waitFor(() => hub.peers().length === 2 && hub.peers().every(p => p.state === 'connected'), 30_000, 'hub sessions');
    assert.ok(hub.peers().every(p => p.role === 'machine-a'));
    const byName = {};
    for (const peer of hub.peers()) byName[(await hub.probe(peer.relayPairId)).name] = peer.relayPairId;
    assert.deepEqual(Object.keys(byName).sort(), ['Build Box', 'Laptop']);

    const refused = await hub.exec(byName.Laptop, { argv: [process.execPath, '-e', '1'] });
    assert.equal(refused.status, 403);
    assert.equal(refused.value.error, 'work_not_allowed');

    const MARKER = 'sealed-' + crypto.randomBytes(8).toString('hex');
    const ran = await hub.exec(byName['Build Box'], { argv: [process.execPath, '-e', `process.stdout.write(${JSON.stringify(MARKER)} + ':' + process.cwd())`] });
    assert.equal(ran.status, 200);
    assert.equal(ran.value.code, 0);
    assert.equal(ran.value.stdout, `${MARKER}:${folder}`);

    const wire = proxy.bytes();
    assert.ok(wire.length > 1000, 'traffic really went through the relay proxy');
    assert.equal(wire.includes(Buffer.from(MARKER)), false, 'the relay never carried the command or its output in the clear');
    assert.equal(wire.includes(Buffer.from('/teharness/v1/exec')), false, 'not even the request path');

    // The computer can ask the hub too (symmetric), within the hub's own bridge rules.
    const back = box.peers()[0];
    await waitFor(() => box.peers()[0]?.state === 'connected', 10_000, 'box session');
    assert.equal((await box.probe(back.relayPairId)).name, 'Hub');

    // Removing a computer on the account cuts it at the relay and the hub stops listing it.
    const laptopPair = readGrant({ stateDir: laptopDir }).pairId;
    await stub.revoke(laptopPair);
    await hub.refreshPeers();
    await waitFor(() => hub.peers().length === 1, 10_000, 'revoked computer removed');
    assert.equal(hub.peers()[0].relayPairId, byName['Build Box']);
  } finally {
    for (const host of hosts) await host.stop().catch(() => {});
    if (proxy) await proxy.close().catch(() => {});
    if (relay?.child && relay.child.exitCode === null) relay.child.kill('SIGTERM');
    await stub.close().catch(() => {});
  }
});

// ---------------------------------------------------------------------------------------------------------
// The hub GUI path: "Connect this computer" -> code -> approval -> Connect switch on -> computers listed.
// ---------------------------------------------------------------------------------------------------------

test('hub: "Connect this computer" shows a code, and a connected computer is listed beside This computer', async () => {
  const { createHarnessServer } = await import('../server/teharness-server.mjs');
  const dir = tmp('thc-hub-');
  const relayControl = { port: 0, token: '' };
  const accountDbPath = path.join(dir, 'account.db');
  const stub = createStubAccount({ dbPath: accountDbPath, relayControl });
  let relay = null;
  let app = null;
  let box = null;
  const hubConnectDir = path.join(dir, 'hub-connect'), boxDir = path.join(dir, 'box');
  const previousStateDir = process.env.TEHARNESS_CONNECT_STATE_DIR;
  try {
    const origin = await stub.listen();
    relay = await startRelay(dir, { accountDbPath, authorityPublicKeyPem: stub.authorityPublicKeyPem });
    relayControl.port = relay.controlPort; relayControl.token = relay.token;
    process.env.TEHARNESS_CONNECT_STATE_DIR = hubConnectDir; // never read this account's real ~/.local/share/tesi-connect
    app = createHarnessServer({ host: '127.0.0.1', port: 0, stateDir: path.join(dir, 'hub-state'),
      connectConfig: { localName: 'Hub' }, connectStateDir: hubConnectDir, connectOrigin: origin, connectAllowInsecureLoopback: true });
    const { url } = await app.listen();
    const api = async (route, init) => { const r = await fetch(url + route, init); return { status: r.status, body: await r.json() }; };
    const post = (route, body) => api(route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

    assert.equal((await api('/api/connect/this-computer')).body.thisComputer.status, 'unpaired');
    assert.equal((await api('/api/connect/this-computer', { headers: { origin: 'https://elsewhere.example' } })).status, 403);
    const started = await post('/api/connect/this-computer', { name: 'Hub' });
    assert.equal(started.status, 200);
    const { code, approveUrl, state } = started.body.pairing;
    assert.equal(state, 'waiting');
    assert.equal(approveUrl, `${origin}/connect/?code=${code}`);
    assert.equal((await post('/api/connect/this-computer', {})).body.pairing.code, code, 'a second press shows the same code');
    assert.equal(JSON.stringify(started.body).includes('pt_'), false, 'the poll token never leaves the hub');

    await stub.approve({ code });
    await waitFor(async () => (await api('/api/connect/this-computer')).body.pairing?.state === 'connected', 15_000, 'hub approval');
    const status = (await api('/api/connect/this-computer')).body;
    assert.equal(JSON.stringify(status).includes('dt_'), false, 'the device credential never leaves the hub');
    assert.equal(status.relay.enabled, true, 'pairing approval auto-enables Connect');
    assert.equal(status.relay.mode, 'managed', 'pairing approval defaults Connect mode to managed');
    assert.equal(status.relay.running, true, 'pairing approval starts the managed relay without needing a manual switch');

    // A second computer runs `teharness connect --allow-work --folder ...` (same library calls).
    assert.equal((await pairComputer(stub, origin, boxDir, 'Build Box')).outcome.state, 'granted');
    const folder = fs.realpathSync(tmp('thc-hubwork-'));
    box = createConnectHost({ stateDir: boxDir, allowInsecureLoopback: true, minBackoffMs: 250,
      relayUrl: `ws://127.0.0.1:${relay.edgePort}/v1/rendezvous`, shellOptions: { helloRetryMs: 200, handshakeTimeoutMs: 15_000 },
      bridge: createMachineBridge({ allowWork: true, folder, name: 'Build Box' }) });
    await box.start();

    // Self-hosted with no relay address dials nothing; giving the address (as Settings stores it, http) starts it.
    assert.equal((await post('/api/connect', { enabled: true, mode: 'self-hosted', relayUrl: '' })).status, 200);
    assert.equal((await api('/api/connect/this-computer')).body.relay.needsRelayUrl, true);
    await waitFor(async () => !(await api('/api/connect/this-computer')).body.relay.running, 10_000, 'managed host stop on empty self-hosted url');
    assert.equal((await post('/api/connect', { enabled: true, mode: 'self-hosted', relayUrl: `http://127.0.0.1:${relay.edgePort}/` })).status, 200);
    await waitFor(async () => (await api('/api/connect/this-computer')).body.relay.running, 10_000, 'relay host start');
    assert.equal((await api('/api/connect/this-computer')).body.relay.url, `ws://127.0.0.1:${relay.edgePort}/v1/rendezvous`);

    const listed = await waitFor(async () => {
      const { body } = await api('/api/connected-computers');
      const remote = body.devices.find(d => d.transport === 'ToolsEnabled Connect relay');
      return remote?.status === 'connected' && remote.name === 'Build Box' ? body.devices : null;
    }, 30_000, 'Build Box listed');
    assert.equal(listed[0].id, 'local');
    const remote = listed.find(d => d.name === 'Build Box');
    assert.match(remote.id, /^pair-/);
    assert.equal(remote.workAllowed, true);
    assert.equal(JSON.stringify(listed).includes(folder), false, 'the remote folder is not exposed in the list');

    // Turning Connect off closes the relay sessions.
    await post('/api/connect', { enabled: false });
    await waitFor(async () => !(await api('/api/connect/this-computer')).body.relay.running, 10_000, 'relay host stop');
    assert.equal((await api('/api/connected-computers')).body.devices.some(d => d.name === 'Build Box'), false);
  } finally {
    await box?.stop().catch(() => {});
    if (app) await app.close().catch(() => {});
    if (previousStateDir === undefined) delete process.env.TEHARNESS_CONNECT_STATE_DIR; else process.env.TEHARNESS_CONNECT_STATE_DIR = previousStateDir;
    if (relay?.child && relay.child.exitCode === null) relay.child.kill('SIGTERM');
    await stub.close().catch(() => {});
  }
});
