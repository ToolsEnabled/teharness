import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createComputerCardOps } from '../server/lib/computer-card-ops.mjs';
import { stableMicroVmScriptPath } from '../server/lib/computer-card-microvm.mjs';

function mkTmp(prefix) {
  const shortUnix = process.platform !== 'win32' && (process.platform === 'darwin' || os.tmpdir().length > 24) && fs.existsSync('/tmp');
  const base = shortUnix ? '/tmp' : os.tmpdir();
  const shortPrefix = shortUnix ? 'th-ph-' : prefix;
  return fs.mkdtempSync(path.join(base, shortPrefix));
}

test('host.py prune_stale_sessions removes old dead card dirs and keeps live and recent cards', async () => {
  const tmpRuntime = mkTmp('th-host-prune-');
  const compDir = path.join(tmpRuntime, 'teharness-computer');
  fs.mkdirSync(compDir, { recursive: true, mode: 0o700 });

  const oldDeadId = '1'.repeat(32);
  const oldLiveId = '2'.repeat(32);
  const recentDeadId = '3'.repeat(32);

  for (const id of [oldDeadId, oldLiveId, recentDeadId]) {
    fs.mkdirSync(path.join(compDir, id), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(compDir, id, 'request.json'), JSON.stringify({ url: 'https://example.com', workspace: 'ws-a' }));
  }
  const staleXauth = path.join(tmpRuntime, `xauth_teharness_${oldDeadId}`);
  fs.writeFileSync(staleXauth, 'x', { mode: 0o600 });

  // Open a real live Unix socket inside oldLiveId to simulate an active card
  const liveSockPath = path.join(compDir, oldLiveId, 'form.sock');
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(liveSockPath, resolve));

  const past = new Date(Date.now() - 48 * 3600 * 1000);
  fs.utimesSync(path.join(compDir, oldDeadId), past, past);
  fs.utimesSync(path.join(compDir, oldLiveId), past, past);

  try {
    const pyCode = [
      'import importlib.util, sys',
      'spec = importlib.util.spec_from_file_location("host", sys.argv[1])',
      'mod = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(mod)',
      'n = mod.prune_stale_sessions(max_age_sec=86400)',
      'print(n)',
    ].join('\n');
    const out = execFileSync('python3', ['-c', pyCode, path.resolve('tui/computer/host.py')], {
      env: { ...process.env, XDG_RUNTIME_DIR: tmpRuntime, TEHARNESS_STRICT_RUNTIME_DIR: '1' },
      encoding: 'utf8',
    }).trim();
    assert.equal(Number(out), 1, 'exactly oldDeadId should be pruned');
    assert.equal(fs.existsSync(path.join(compDir, oldDeadId)), false, 'old dead dir removed');
    assert.equal(fs.existsSync(staleXauth), false, 'stale xauth removed');
    assert.equal(fs.existsSync(path.join(compDir, oldLiveId)), true, 'old live-socket dir preserved');
    assert.equal(fs.existsSync(path.join(compDir, recentDeadId)), true, 'recent dir preserved');
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    fs.rmSync(tmpRuntime, { recursive: true, force: true });
  }
});

test('stableMicroVmScriptPath maps release path to sibling current symlink when identical', () => {
  const tmp = fs.realpathSync(mkTmp('th-mvm-stable-'));
  try {
    const relDir = path.join(tmp, 'releases', '20261208T162516Z', 'server', 'lib');
    fs.mkdirSync(relDir, { recursive: true });
    const targetScript = path.join(relDir, 'computer-card-microvm.mjs');
    fs.writeFileSync(targetScript, '// stub\n');
    fs.symlinkSync(path.join(tmp, 'releases', '20261208T162516Z'), path.join(tmp, 'current'));

    const mapped = stableMicroVmScriptPath(targetScript);
    assert.equal(mapped, path.join(tmp, 'current', 'server', 'lib', 'computer-card-microvm.mjs'));

    // Non-release path remains resolved path
    const plain = path.join(tmp, 'other.mjs');
    fs.writeFileSync(plain, '// stub\n');
    assert.equal(stableMicroVmScriptPath(plain), fs.realpathSync(plain));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('cardStatus without cardId discovers live workspace cards post-restart with strict workspace isolation', async () => {
  const tmpRuntime = mkTmp('th-ops-status-');
  const compDir = path.join(tmpRuntime, 'teharness-computer');
  fs.mkdirSync(compDir, { recursive: true, mode: 0o700 });

  const liveWsA = 'a'.repeat(32);
  const closedWsA = 'b'.repeat(32);
  const exitedWsA = 'c'.repeat(32);
  const liveWsB = 'd'.repeat(32);

  for (const [id, ws, opts] of [
    [liveWsA, 'ws-alpha', { ready: true, sock: true }],
    [closedWsA, 'ws-alpha', { ready: true, sock: true, closed: true }],
    [exitedWsA, 'ws-alpha', { ready: true, sock: true, exited: true }],
    [liveWsB, 'ws-beta', { ready: true, sock: true }],
  ]) {
    const dir = path.join(compDir, id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'request.json'), JSON.stringify({
      url: `https://${ws}.example.com/form`,
      workspace: ws,
      form: true,
      backend: 'host-isolated',
    }));
    if (opts.ready) fs.writeFileSync(path.join(dir, 'ready'), ':101\n');
    if (opts.closed) fs.writeFileSync(path.join(dir, 'closed'), '');
    if (opts.exited) fs.writeFileSync(path.join(dir, 'browser-exited'), '');
  }

  const s1 = net.createServer();
  const s2 = net.createServer();
  const s3 = net.createServer();
  const s4 = net.createServer();
  await Promise.all([
    new Promise((r) => s1.listen(path.join(compDir, liveWsA, 'form.sock'), r)),
    new Promise((r) => s2.listen(path.join(compDir, closedWsA, 'form.sock'), r)),
    new Promise((r) => s3.listen(path.join(compDir, exitedWsA, 'form.sock'), r)),
    new Promise((r) => s4.listen(path.join(compDir, liveWsB, 'form.sock'), r)),
  ]);

  try {
    const ops = createComputerCardOps({
      rootDir: path.resolve('.'),
      env: { ...process.env, XDG_RUNTIME_DIR: tmpRuntime, TEHARNESS_STRICT_RUNTIME_DIR: '1' },
    });
    const resA = ops.cardStatus({ workspaceId: 'ws-alpha', trackedCards: [] });
    assert.equal(resA.ok, true);
    assert.deepEqual(resA.cards.map((c) => c.cardId), [liveWsA]);
    assert.equal(resA.cards[0].url, 'https://ws-alpha.example.com/form');
    assert.equal(resA.cards[0].mode, 'form');

    const resB = ops.cardStatus({ workspaceId: 'ws-beta', trackedCards: [] });
    assert.equal(resB.ok, true);
    assert.deepEqual(resB.cards.map((c) => c.cardId), [liveWsB]);
  } finally {
    await Promise.all([
      new Promise((r) => s1.close(r)),
      new Promise((r) => s2.close(r)),
      new Promise((r) => s3.close(r)),
      new Promise((r) => s4.close(r)),
    ]);
    fs.rmSync(tmpRuntime, { recursive: true, force: true });
  }
});

test('host.py syntax compiles and guest-connected-work.mjs exposes scoped mux isolation and local backend reap', () => {
  const py = spawnSync('python3', ['-m', 'py_compile', path.resolve('tui/computer/host.py')], { encoding: 'utf8' });
  assert.equal(py.status, 0, py.stderr || py.stdout);

  const gcwSrc = fs.readFileSync(path.resolve('server/vendor/fleet/connected-computer/guest-connected-work.mjs'), 'utf8');
  assert.match(gcwSrc, /teharness-mcp-mux-/);
  assert.match(gcwSrc, /--setenv=DBUS_SESSION_BUS_ADDRESS=/);
  assert.match(gcwSrc, /reapLocalBackends/);
  assert.match(gcwSrc, /handle\.reapLocalBackends/);
});
