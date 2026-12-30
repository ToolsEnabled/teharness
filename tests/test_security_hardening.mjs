// Security regressions: where the hub may listen, how the hub tunnel verifies the other computer,
// and that an edited key file cannot weaken AES-GCM authentication.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createHarnessServer, isLoopbackBindHost } from '../server/teharness-server.mjs';
import { buildSshTunnelArgs } from '../server/lib/remote-tui.mjs';
import { initWorkspaceKeyring, unwrapWorkspaceKey } from '../server/lib/workspace-encryption.mjs';

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function portIsFree(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

test('only loopback addresses count as local bind hosts', () => {
  for (const host of ['127.0.0.1', '127.0.0.2', '127.255.255.254', 'localhost', 'LOCALHOST', '::1', '[::1]']) {
    assert.equal(isLoopbackBindHost(host), true, host);
  }
  for (const host of ['0.0.0.0', '::', '[::]', '192.0.2.20', '198.51.100.5', '203.0.113.50', '127.0.0.1.example.com',
    '1270.0.0.1', '127.0.0', '127.0.0.256', 'example.com', '', null, undefined, '::ffff:192.0.2.20']) {
    assert.equal(isLoopbackBindHost(host), false, String(host));
  }
});

test('the hub refuses to listen on a network address unless the operator opts in', async (t) => {
  for (const host of ['0.0.0.0', '::', '192.0.2.10']) {
    const dir = tempDir(t, 'teharness-bind-');
    // Start from a port nothing else holds, so the check after the refusal measures this hub only
    // (another service on a randomly picked port made this test fail on the base release too).
    let port;
    do port = 45000 + Math.floor(Math.random() * 500); while (!(await portIsFree(port)));
    const hub = createHarnessServer({ stateDir: dir, host, port, execMode: 'preview', allowNetworkBind: false });
    await assert.rejects(hub.listen(), (err) => {
      assert.equal(err.code, 'NETWORK_BIND_REFUSED');
      assert.match(err.message, /plain HTTP/);
      assert.match(err.message, /TEHARNESS_ALLOW_NETWORK_BIND=1/);
      return true;
    }, host);
    assert.equal(await portIsFree(port), true, `nothing may be listening after a refusal (${host})`);
    await hub.close();
  }
});

test('the environment opt-in is exact: only TEHARNESS_ALLOW_NETWORK_BIND=1 allows a network address', async (t) => {
  const saved = process.env.TEHARNESS_ALLOW_NETWORK_BIND;
  t.after(() => {
    if (saved === undefined) delete process.env.TEHARNESS_ALLOW_NETWORK_BIND;
    else process.env.TEHARNESS_ALLOW_NETWORK_BIND = saved;
  });
  for (const value of [undefined, '', '0', 'true', 'yes']) {
    if (value === undefined) delete process.env.TEHARNESS_ALLOW_NETWORK_BIND;
    else process.env.TEHARNESS_ALLOW_NETWORK_BIND = value;
    const hub = createHarnessServer({ stateDir: tempDir(t, 'teharness-bind-env-'), host: '0.0.0.0', port: 0, execMode: 'preview' });
    await assert.rejects(hub.listen(), { code: 'NETWORK_BIND_REFUSED' }, `value ${String(value)}`);
    await hub.close();
  }
});

test('a loopback hub still starts and answers', async (t) => {
  const hub = createHarnessServer({ stateDir: tempDir(t, 'teharness-bind-ok-'), host: '127.0.0.1', port: 0, execMode: 'preview' });
  t.after(() => hub.close());
  const { url } = await hub.listen();
  const health = await (await fetch(url + '/health')).json();
  assert.equal(health.ok, true);
});

test('the hub tunnel pins host-key checking and a connect timeout, like every other ssh call', () => {
  const args = buildSshTunnelArgs({ sshHost: 'alice@example.net:2222', localPort: 45901, remotePort: 45289 });
  const options = [];
  for (let i = 0; i < args.length; i++) if (args[i] === '-o') options.push(args[i + 1]);
  assert.ok(options.includes('StrictHostKeyChecking=yes'), 'an unknown or changed host key must be an error');
  assert.ok(options.includes('BatchMode=yes'));
  assert.ok(options.includes('ForwardAgent=no'));
  assert.ok(options.includes('ExitOnForwardFailure=yes'));
  assert.ok(options.some((o) => /^ConnectTimeout=\d+$/.test(o)));
  assert.ok(!options.some((o) => /^StrictHostKeyChecking=(?!yes$)/.test(o)));
  assert.equal(args[args.indexOf('-L') + 1], '127.0.0.1:45901:127.0.0.1:45289', 'the forward stays on loopback');
  assert.equal(args.at(-1), 'alice@example.net');
});

test('a workspace key envelope with a shortened authentication tag is rejected', (t) => {
  const stateDir = tempDir(t, 'teharness-gcm-');
  const workspaceId = 'ws-tagcheck';
  const secret = 'correct horse battery staple fixture';
  initWorkspaceKeyring({ stateDir, workspaceId, ownerMemberId: 'owner', ownerSecret: secret, scryptParams: { N: 1024, r: 8, p: 1 } });
  const good = unwrapWorkspaceKey({ stateDir, workspaceId, memberId: 'owner', memberSecret: secret });
  assert.equal(good.length, 32);

  const file = path.join(stateDir, 'encrypted-workspaces', workspaceId, 'keyring.json');
  const original = fs.readFileSync(file, 'utf8');
  const fullTag = Buffer.from(JSON.parse(original).members.owner.tagB64, 'base64');
  assert.equal(fullTag.length, 16);
  for (const bytes of [15, 12, 8, 4]) {
    const ring = JSON.parse(original);
    // The first bytes of the real tag: without a pinned tag length this still authenticates.
    ring.members.owner.tagB64 = fullTag.subarray(0, bytes).toString('base64');
    fs.writeFileSync(file, JSON.stringify(ring));
    assert.throws(
      () => unwrapWorkspaceKey({ stateDir, workspaceId, memberId: 'owner', memberSecret: secret }),
      { code: 'WORKSPACE_KEY_INVALID' },
      `a ${bytes}-byte tag must not be accepted`,
    );
  }
  fs.writeFileSync(file, original);
  assert.equal(unwrapWorkspaceKey({ stateDir, workspaceId, memberId: 'owner', memberSecret: secret }).length, 32);
});
