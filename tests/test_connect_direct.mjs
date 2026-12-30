/**
 * The direct road of TEHarness Connect, on loopback: two computers meet through the real relay, move to a
 * direct link, and keep working over the relay when the direct link is cut, goes silent or is not supported.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { startClaim, waitForApproval } from '../server/lib/connect-pairing.mjs';
import { createConnectHost, createMachineBridge, directRoadOptions } from '../server/lib/connect-relay.mjs';
import { createStubAccount } from './fixtures/connect-stub-account.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const werift = require('../server/vendor/fra-core/werift/werift.cjs');
const RELAY_BIN = path.join(here, 'fixtures', 'toolsenabled-relay', 'bin', 'online-fra-relay-service.js');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const waitFor = async (fn, ms, label) => {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${label}`); await new Promise(r => setTimeout(r, 50)); }
};

/** WebRTC with a switch: `mute` loses every byte silently, `cut()` closes the link. */
function switchableWebRtc() {
  const peers = [];
  const state = { mute: false, cut: () => { for (const p of peers) p.close(); }, opened: () => peers.length };
  const wrap = channel => { const send = channel.send.bind(channel); channel.send = data => { if (!state.mute) send(data); }; return channel; };
  state.webRtc = { ...werift, RTCPeerConnection: class extends werift.RTCPeerConnection {
    constructor(...args) { super(...args); peers.push(this); }
    createDataChannel(...args) { return wrap(super.createDataChannel(...args)); }
  } };
  return state;
}

async function pair(t, { hubDirect, boxDirect, createBoxHost = createConnectHost, hubShell = {}, boxShell = {} }) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'thc-direct-')));
  if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
  const relayControl = { port: 0, token: '' };
  const accountDbPath = path.join(dir, 'account.db');
  const stub = createStubAccount({ dbPath: accountDbPath, relayControl });
  const origin = await stub.listen();
  const controlPort = await freePort(), edgePort = await freePort(), token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(dir, 'authority.pub.pem'), stub.authorityPublicKeyPem, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'control.token'), token, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'relay.json'), JSON.stringify({ accountDbPath, leaseStatePath: path.join(dir, 'lease-state.db'),
    authorityPublicKeyPemPath: 'authority.pub.pem', controlTokenPath: 'control.token', generation: 1, controlHost: '127.0.0.1', controlPort,
    edge: { listenHost: '127.0.0.1', listenPort: edgePort, hostname: 'relay.example.test' } }));
  const relay = spawn(process.execPath, [RELAY_BIN, path.join(dir, 'relay.json')], { stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, NODE_PATH: path.resolve(here, '..', 'tui', 'computer') } });
  let log = ''; relay.stderr.on('data', d => { log += d; });
  await waitFor(() => log.includes('online-fra-relay-service up') && log.includes('edge'), 15_000, 'relay start');
  relayControl.port = controlPort; relayControl.token = token;
  let relayed = 0;
  const sockets = new Set();
  const proxy = net.createServer(client => {
    const up = net.connect(edgePort, '127.0.0.1');
    for (const [a, b] of [[client, up], [up, client]]) { sockets.add(a); a.on('data', d => { relayed += d.length; b.write(d); }); a.on('close', () => b.destroy()); a.on('error', () => b.destroy()); }
  });
  await new Promise(r => proxy.listen(0, '127.0.0.1', r));
  const hosts = [];
  t.after(async () => {
    for (const h of hosts) await h.stop().catch(() => {});
    for (const s of sockets) s.destroy();
    proxy.close(); relay.kill('SIGTERM'); await stub.close().catch(() => {});
  });
  const mk = async (name, create, shell) => {
    const stateDir = path.join(dir, name);
    const claim = await startClaim({ origin, stateDir, name });
    const waiting = waitForApproval(claim, { stateDir });
    await stub.approve({ code: claim.code });
    assert.equal((await waiting).state, 'granted');
    const host = create({ stateDir, relayUrl: `ws://127.0.0.1:${proxy.address().port}/v1/rendezvous`, allowInsecureLoopback: true, minBackoffMs: 250,
      bridge: createMachineBridge({ allowWork: true, folder: dir, name }), shellOptions: { helloRetryMs: 200, ...shell } });
    hosts.push(host);
    return host;
  };
  const hub = await mk('Hub', createConnectHost, { direct: hubDirect, ...hubShell });
  const box = await mk('Box', createBoxHost, { ...(boxDirect ? { direct: boxDirect } : {}), ...boxShell });
  await Promise.all([hub.start(), box.start()]);
  const connected = () => hub.peers().length === 1 && hub.peers()[0].state === 'connected';
  await waitFor(connected, 30_000, 'the two computers to meet');
  const id = hub.peers()[0].relayPairId;
  const run = async (size = 0) => {
    const mark = crypto.randomBytes(6).toString('hex');
    const r = await hub.exec(id, { argv: [process.execPath, '-e', `process.stdout.write(${JSON.stringify(mark)} + "x".repeat(${size}))`] });
    assert.equal(r.status, 200); assert.equal(r.value.stdout, mark + 'x'.repeat(size));
  };
  return { hub, box, id, run, relayed: () => relayed, path: () => hub.peers()[0]?.path };
}

test('traffic moves to the direct link; after a cut the same session goes on over the relay, then direct again', { timeout: 120_000 }, async t => {
  const link = switchableWebRtc();
  const c = await pair(t, { hubDirect: { iceServers: [], webRtc: link.webRtc, retryMinMs: 1500 }, boxDirect: { iceServers: [] } });
  await waitFor(() => c.path() === 'direct', 30_000, 'the direct link');
  let before = c.relayed();
  for (let i = 0; i < 5; i++) await c.run(50_000);
  assert.ok(c.relayed() - before < 50_000, `250 KB of answers went direct, the relay carried ${c.relayed() - before} bytes`);

  await c.run(60_000); // the largest answer, a sealed frame of about 110 KB
  assert.equal(c.path(), 'direct');

  const working = Promise.all(Array.from({ length: 6 }, () => c.run(20_000))); // in flight during the cut
  link.cut();
  await working;
  before = c.relayed();
  assert.equal(c.path(), 'relay');
  await c.run(40_000);
  assert.ok(c.relayed() - before > 40_000, 'the relay carries the work after the cut');
  assert.equal(c.hub.peers()[0].state, 'connected');
  await waitFor(() => c.path() === 'direct', 30_000, 'the direct link to come back');
  await c.run(1000);
});

test('a direct link that goes silent loses nothing: unconfirmed work is sent again over the relay', { timeout: 120_000 }, async t => {
  const link = switchableWebRtc();
  const c = await pair(t, { hubDirect: { iceServers: [], webRtc: link.webRtc, stallMs: 1500, retryMinMs: 60_000 }, boxDirect: { iceServers: [], stallMs: 1500 } });
  await waitFor(() => c.path() === 'direct', 30_000, 'the direct link');
  link.mute = true;
  await Promise.all([c.run(10_000), c.run(10_000), c.run(10_000)]);
  assert.equal(c.path(), 'relay');
  await c.run(1000);
});

test('the direct link outlives key renewal', { timeout: 120_000 }, async t => {
  const fast = { leaseTtlMs: 5000, renewLeadMs: 2500, renewRetryMs: 200, renewAbandonLeadMs: 300, drainMs: 800 };
  const link = switchableWebRtc();
  const c = await pair(t, { hubDirect: { iceServers: [], webRtc: link.webRtc }, boxDirect: { iceServers: [] }, hubShell: fast, boxShell: fast });
  await waitFor(() => c.path() === 'direct', 30_000, 'the direct link');
  const end = Date.now() + 10_000;
  while (Date.now() < end) { await c.run(2000); assert.equal(c.path(), 'direct'); }
  assert.equal(link.opened(), 1, 'one direct link served every renewed session');
});

test('a computer without the direct road keeps working over the relay', { timeout: 120_000 }, async t => {
  // TEHARNESS_OLD_RELEASE may point at an earlier release, to run the test against its real code.
  const old = process.env.TEHARNESS_OLD_RELEASE;
  const createBoxHost = old ? (await import(path.join(old, 'server/lib/connect-relay.mjs'))).createConnectHost : createConnectHost;
  const c = await pair(t, { hubDirect: { iceServers: [], timeoutMs: 1500, retryMinMs: 500 }, createBoxHost, boxShell: old ? {} : { direct: undefined } });
  const end = Date.now() + 5000;
  while (Date.now() < end) { await c.run(1000); assert.equal(c.path(), 'relay'); }
});

test('settings: on with one STUN server by default, can be pointed elsewhere, limited to the local network or switched off', () => {
  assert.deepEqual(directRoadOptions({}), { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
  assert.deepEqual(directRoadOptions({ TEHARNESS_CONNECT_STUN: 'stun:a.example:3478, bad' }), { iceServers: [{ urls: 'stun:a.example:3478' }] });
  assert.deepEqual(directRoadOptions({ TEHARNESS_CONNECT_STUN: 'none' }), { iceServers: [] });
  assert.equal(directRoadOptions({ TEHARNESS_CONNECT_DIRECT: '0' }), undefined);
});
