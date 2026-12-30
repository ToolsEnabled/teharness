import assert from 'node:assert/strict';
import { afterLifo, rmDirResilient } from './helpers/cleanup.mjs';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify, stripVTControlCharacters } from 'node:util';

import {
  buildSshTunnelArgs,
  clearRemoteHubConfig,
  createConnectHubProxy,
  findFreeLoopbackPort,
  openSshHubTunnel,
  parseSshTarget,
  readRemoteHubConfig,
  remoteHubConfigPath,
  writeRemoteHubConfig,
} from '../server/lib/remote-tui.mjs';
import { BRIDGE_PREFIX, createMachineBridge } from '../server/lib/connect-relay.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';

const execFileAsync = promisify(execFile);
const cliPath = fileURLToPath(new URL('../bin/teharness.mjs', import.meta.url));

test('parseSshTarget and buildSshTunnelArgs validate targets and strictly enforce non-interactive loopback forwarding (never -t)', () => {
  assert.deepEqual(parseSshTarget('work-laptop'), { destination: 'work-laptop', sshPort: null, display: 'work-laptop' });
  assert.deepEqual(parseSshTarget('alice@example.com:2222'), {
    destination: 'alice@example.com',
    sshPort: 2222,
    display: 'alice@example.com:2222',
  });
  assert.deepEqual(parseSshTarget('ssh://bob@example.org:2200'), {
    destination: 'bob@example.org',
    sshPort: 2200,
    display: 'bob@example.org:2200',
  });

  // Option injection & invalid forms must be rejected
  for (const bad of ['', '-oProxyCommand=evil', 'host name', 'host;rm -rf /', 'ssh://host/path', 'host:99999']) {
    assert.throws(() => parseSshTarget(bad), { code: 'INVALID_SSH_TARGET' });
  }

  const args = buildSshTunnelArgs({ sshHost: 'alice@example.net:2222', localPort: 45901, remotePort: 45289 });
  assert.ok(args.includes('-N'), 'must pass -N (no remote command)');
  assert.ok(args.includes('-T'), 'must pass -T (no remote PTY)');
  assert.ok(!args.includes('-t'), 'must NEVER pass -t remote PTY');
  assert.ok(args.includes('-L'));
  assert.equal(args[args.indexOf('-L') + 1], '127.0.0.1:45901:127.0.0.1:45289');
  assert.equal(args[args.indexOf('-p') + 1], '2222');
  assert.equal(args.at(-1), 'alice@example.net');
});

test('remote-hub.json persists ssh/url/connect targets privately (0600) and clears cleanly', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-remote-cfg-'));
  afterLifo(t, () => rmDirResilient(dir));

  assert.equal(readRemoteHubConfig(dir), null);
  writeRemoteHubConfig(dir, { transport: 'ssh', sshHost: 'alice@example.net', remotePort: 45289, localPort: 45289 });
  const cfgPath = remoteHubConfigPath(dir);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);
  }
  const readBack = readRemoteHubConfig(dir);
  assert.equal(readBack.transport, 'ssh');
  assert.equal(readBack.sshHost, 'alice@example.net');
  assert.equal(readBack.remotePort, 45289);
  assert.equal(readBack.localPort, 45289);

  // onlyTransport guard does not remove an ssh config when clearing connect
  assert.equal(clearRemoteHubConfig(dir, { onlyTransport: 'connect' }), false);
  assert.ok(readRemoteHubConfig(dir));
  assert.equal(clearRemoteHubConfig(dir), true);
  assert.equal(readRemoteHubConfig(dir), null);
});

test('openSshHubTunnel reuses an already-healthy forwarded hub and otherwise opens a supervised local forward', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-ssh-tun-'));
  afterLifo(t, () => rmDirResilient(stateDir));

  const hub = createHarnessServer({ host: '127.0.0.1', port: 0, stateDir, execMode: 'preview' });
  const bound = await hub.listen();
  afterLifo(t, () => hub.close());

  // 1. Reuse existing already-healthy tunnel on localPort without spawning SSH
  let spawnCalls = 0;
  const reused = await openSshHubTunnel({
    sshHost: 'remote.example.com',
    remotePort: bound.port,
    localPort: bound.port,
    spawnImpl: () => { spawnCalls += 1; throw new Error('should not spawn'); },
  });
  assert.equal(reused.reused, true);
  assert.equal(reused.url, `http://127.0.0.1:${bound.port}`);
  assert.equal(spawnCalls, 0);
  await reused.stop();

  // 2. Spawn a fake non-interactive SSH forwarder (-N -T -L local:remote) and verify local TUI snapshot connects over it
  const fakePort = await findFreeLoopbackPort();
  const fakeSsh = path.join(stateDir, 'fake-ssh.mjs');
  fs.writeFileSync(fakeSsh, `
    import net from 'node:net';
    const args = process.argv.slice(2);
    const lIdx = args.indexOf('-L');
    if (lIdx === -1 || !args.includes('-N') || !args.includes('-T') || args.includes('-t')) process.exit(2);
    const [, lp, , rp] = args[lIdx + 1].split(':');
    const srv = net.createServer((sock) => {
      const up = net.connect(Number(rp), '127.0.0.1');
      sock.pipe(up); up.pipe(sock);
      sock.on('error', () => up.destroy());
      up.on('error', () => sock.destroy());
    });
    srv.listen(Number(lp), '127.0.0.1');
    process.on('SIGTERM', () => srv.close(() => process.exit(0)));
  `);

  const tunnel = await openSshHubTunnel({
    sshHost: 'remote.example.com',
    remotePort: bound.port,
    localPort: fakePort,
    sshBin: process.execPath,
    spawnImpl: (bin, args, opts) => spawn(bin, [fakeSsh, ...args], opts),
    timeoutMs: 8000,
  });
  afterLifo(t, () => tunnel.stop());
  assert.equal(tunnel.reused, false);
  assert.equal(tunnel.url, `http://127.0.0.1:${fakePort}`);

  const health = await (await fetch(`${tunnel.url}/health`)).json();
  assert.equal(health.ok, true);
  assert.equal(health.service, 'teharness');

  // Verify local TUI connects to the tunneled URL and renders locally
  const snap = await execFileAsync(process.execPath, [cliPath, 'tui', '--url', tunnel.url, '--snapshot-ansi', '120x32'], {
    env: { PATH: process.env.PATH, HOME: stateDir, TEHARNESS_STATE_DIR: stateDir },
    timeout: 15000,
  });
  assert.match(stripVTControlCharacters(snap.stdout), /TEHarness|MAIN LEAD|API & Offload Bridge/);
});

test('Connect machine bridge exposes hasHub + allowlisted /teharness/v1/hub/* and Connect hub proxy runs local TUI end-to-end', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-connect-tui-'));
  afterLifo(t, () => rmDirResilient(stateDir));

  const hub = createHarnessServer({ host: '127.0.0.1', port: 0, stateDir, execMode: 'preview' });
  const bound = await hub.listen();
  afterLifo(t, () => hub.close());

  const bridge = createMachineBridge({ allowWork: false, name: 'Remote Hub Machine', hubUrl: () => bound.url });

  // Probe advertises hasHub: true
  const probeRes = await bridge.fetch(`${BRIDGE_PREFIX}/probe`, { method: 'GET' });
  assert.equal(probeRes.status, 200);
  const probe = await probeRes.json();
  assert.equal(probe.hasHub, true);
  assert.equal(probe.name, 'Remote Hub Machine');

  // Allowlist & traversal guards
  assert.equal((await bridge.fetch(`${BRIDGE_PREFIX}/hub/health`, { method: 'GET' })).status, 200);
  assert.equal((await bridge.fetch(`${BRIDGE_PREFIX}/hub/api/state`, { method: 'GET' })).status, 200);
  assert.equal((await bridge.fetch(`${BRIDGE_PREFIX}/hub/api/events`, { method: 'GET' })).status, 400);
  assert.equal((await bridge.fetch(`${BRIDGE_PREFIX}/hub/index.html`, { method: 'GET' })).status, 403);
  assert.equal((await bridge.fetch(`${BRIDGE_PREFIX}/hub/api/../etc/passwd`, { method: 'GET' })).status, 403);

  // Mock Connect host delegating straight to bridge
  const fakeHost = {
    peers: () => [{ relayPairId: 'pair-hub-1', peerDeviceId: 'dev-hub-1', state: 'connected' }],
    probe: async () => probe,
    request: async (_pairId, method, reqPath, { headers, rawBody } = {}) => {
      const res = await bridge.fetch(reqPath, { method, headers, body: rawBody || undefined });
      return {
        status: res.status,
        headers: { 'content-type': res.headers.get('content-type') || 'application/json' },
        body: Buffer.from(await res.arrayBuffer()),
      };
    },
  };

  const proxy = await createConnectHubProxy({ host: fakeHost, peerSelector: 'Remote Hub', pollIdleMs: 5000 });
  afterLifo(t, () => proxy.close());
  assert.equal(proxy.peer.name, 'Remote Hub Machine');

  // Verify local SSE stream serves initial hub state over Connect proxy
  const sseText = await new Promise((resolve, reject) => {
    // The proxy answers only the terminal holding its secret (operator sign-in, remote-tui.mjs).
    const req = http.get(`${proxy.url}/api/events?patch=1`, { headers: { authorization: `Bearer ${proxy.operatorToken}` } }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        if (buf.includes('\n\n')) { req.destroy(); resolve(buf); }
      });
    });
    req.on('error', (err) => { if (err.code !== 'ECONNRESET') reject(err); });
  });
  assert.match(sseText, /^event: state\ndata: \{/);

  // Verify real local TUI connects to Connect proxy URL and renders cleanly
  const snap = await execFileAsync(process.execPath, [cliPath, 'tui', '--url', proxy.url, '--snapshot-ansi', '120x32'], {
    env: { PATH: process.env.PATH, HOME: stateDir, TEHARNESS_STATE_DIR: stateDir, TEHARNESS_OPERATOR_TOKEN: proxy.operatorToken },
    timeout: 15000,
  });
  assert.match(stripVTControlCharacters(snap.stdout), /API & Offload Bridge|MAIN LEAD/);
});

test('teharness connect --ssh saves remote hub and teharness tui automatically uses saved remote hub unless --local is passed', async (t) => {
  const clientDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-auto-remote-client-'));
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-auto-remote-hub-'));
  afterLifo(t, () => {
    rmDirResilient(clientDir);
    rmDirResilient(hubDir);
  });

  const hub = createHarnessServer({ host: '127.0.0.1', port: 0, stateDir: hubDir, execMode: 'preview' });
  const bound = await hub.listen();
  afterLifo(t, () => hub.close());

  const env = { PATH: process.env.PATH, HOME: clientDir, TEHARNESS_STATE_DIR: clientDir };

  // Save an SSH remote hub pointing at our already-reachable loopback port (simulates an active tunnel)
  const saveRes = await execFileAsync(process.execPath, [
    cliPath, 'connect', '--ssh', 'remote.example.com',
    '--remote-port', String(bound.port),
    '--local-port', String(bound.port),
  ], { env, timeout: 10000 });
  assert.match(saveRes.stdout, /Saved remote hub remote\.example\.com/);

  const saved = readRemoteHubConfig(clientDir);
  assert.equal(saved?.transport, 'ssh');
  assert.equal(saved?.localPort, bound.port);

  // Running `teharness tui --snapshot-ansi` with NO --url automatically picks up the saved remote hub!
  const autoSnap = await execFileAsync(process.execPath, [
    cliPath, 'tui', '--snapshot-ansi', '120x32',
  ], { env, timeout: 15000 });
  assert.match(stripVTControlCharacters(autoSnap.stdout), /API & Offload Bridge/);

  // Status shows saved remote hub and --disconnect clears it
  const stRes = await execFileAsync(process.execPath, [cliPath, 'connect', '--status', '--json'], { env, timeout: 10000 });
  const stJson = JSON.parse(stRes.stdout);
  assert.equal(stJson.remoteHub?.transport, 'ssh');

  await execFileAsync(process.execPath, [cliPath, 'connect', '--disconnect'], { env, timeout: 10000 });
  assert.equal(readRemoteHubConfig(clientDir), null);
});
