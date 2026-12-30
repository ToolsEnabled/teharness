// Offline unit and integration tests for `teharness --update` / `teharness update`.
// Strictly loopback 127.0.0.1 mock HTTP servers — zero external network calls.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_UPDATE_ORIGIN,
  compareSemver,
  detectInstallKind,
  fetchLatestRelease,
  parseSha256Sums,
  parseStrictSemver,
  platformArchiveTarget,
  resolveSafeUpdateBaseUrl,
  runSelfUpdate,
  verifySha256Hex,
} from '../server/lib/self-update.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..');
const CLI_PATH = path.join(REPO_ROOT, 'bin', 'teharness.mjs');

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

async function startMockUpdateServer(t, routes) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url });
    const handler = routes[req.url];
    if (!handler) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    if (typeof handler === 'function') {
      handler(req, res);
      return;
    }
    res.writeHead(handler.status || 200, handler.headers || { 'content-type': 'text/plain' });
    res.end(handler.body ?? '');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));
  const { port } = server.address();
  return { baseUrl: `http://127.0.0.1:${port}`, requests };
}

test('semver validation, SHA-256 parsing, and strict update origin pinning', () => {
  assert.deepEqual(parseStrictSemver('0.2.4'), [0, 2, 4]);
  assert.deepEqual(parseStrictSemver('0.3.0'), [0, 3, 0]);
  assert.equal(compareSemver('0.2.4', '0.3.0'), -1);
  assert.equal(compareSemver('0.3.0', '0.3.0'), 0);
  assert.equal(compareSemver('1.0.0', '0.9.9'), 1);

  for (const bad of ['', 'v0.3.0', '0.3', '0.3.0-beta.1', '0.3.0;id', '../0.3.0', '01.2.3']) {
    assert.equal(parseStrictSemver(bad), null, `should reject invalid semver: ${bad}`);
  }

  // Origin pinning: production HTTPS + loopback test servers only.
  assert.equal(resolveSafeUpdateBaseUrl(''), DEFAULT_UPDATE_ORIGIN);
  assert.equal(resolveSafeUpdateBaseUrl('https://toolsenabled.ai/'), DEFAULT_UPDATE_ORIGIN);
  assert.equal(resolveSafeUpdateBaseUrl('http://127.0.0.1:45123/'), 'http://127.0.0.1:45123');
  assert.equal(resolveSafeUpdateBaseUrl('http://localhost:8080'), 'http://localhost:8080');
  assert.equal(resolveSafeUpdateBaseUrl('http://[::1]:8080'), 'http://[::1]:8080');

  for (const badOrigin of [
    'http://toolsenabled.ai',
    'https://toolsenabled.ai:8443',
    'https://evil.example',
    'https://toolsenabled.ai.evil.example',
    'https://user:pass@127.0.0.1:8080',
    'https://user:pass@example.com',
    Object.assign(new URL(DEFAULT_UPDATE_ORIGIN), { username: 'u', password: 'p' }).href,
    'https://toolsenabled.ai/?foo=bar',
    'https://toolsenabled.ai/#frag',
    'http://127.0.0.1:8080/bad%20path',
    'file:///etc/passwd',
    'not-a-url',
  ]) {
    assert.throws(
      () => resolveSafeUpdateBaseUrl(badOrigin),
      (err) => err?.code === 'untrusted_update_origin',
      `should reject untrusted origin: ${badOrigin}`,
    );
  }

  const goodHex = sha256('hello');
  const sums = parseSha256Sums([
    '# comment',
    `${goodHex}  install.sh`,
    `${goodHex} *TEHarness-0.3.0-linux-x64.tar.gz`,
    `${goodHex}  ../evil.sh`,
    'not-a-hex  bad.sh',
  ].join('\n'));
  assert.equal(sums.get('install.sh'), goodHex);
  assert.equal(sums.get('TEHarness-0.3.0-linux-x64.tar.gz'), goodHex);
  assert.equal(sums.has('../evil.sh'), false);
  assert.equal(sums.has('bad.sh'), false);
  assert.equal(verifySha256Hex(Buffer.from('hello'), goodHex).ok, true);
  assert.equal(verifySha256Hex(Buffer.from('tampered'), goodHex).ok, false);

  assert.equal(platformArchiveTarget({ platform: 'darwin', arch: 'arm64' }), 'macos-arm64');
  assert.equal(platformArchiveTarget({ platform: 'darwin', arch: 'x64', isRosetta: true }), 'macos-arm64');
  assert.equal(platformArchiveTarget({ platform: 'darwin', arch: 'x64', isRosetta: false }), 'macos-x64');
  assert.equal(platformArchiveTarget({ platform: 'linux', arch: 'x64' }), 'linux-x64');
  assert.equal(platformArchiveTarget({ platform: 'win32', arch: 'x64' }), 'windows-x64');
});

test('detectInstallKind distinguishes git-checkout, homebrew, standalone (POSIX & Win), npm, and unknown', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'th-detect-kind-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 1. git checkout
  const gitRoot = path.join(root, 'repo');
  fs.mkdirSync(path.join(gitRoot, '.git'), { recursive: true });
  assert.equal(detectInstallKind({ packageRoot: gitRoot, env: {} }).kind, 'git-checkout');

  // 2. Homebrew (even though libexec contains runtime/bin/node like standalone!)
  const brewPrefix = path.join(root, 'my-homebrew');
  const brewApp = path.join(brewPrefix, 'Cellar', 'teharness', '0.2.4', 'libexec', 'app');
  fs.mkdirSync(brewApp, { recursive: true });
  fs.mkdirSync(path.join(brewPrefix, 'Cellar', 'teharness', '0.2.4', 'libexec', 'runtime', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(brewPrefix, 'Cellar', 'teharness', '0.2.4', 'libexec', 'runtime', 'bin', 'node'), '');
  const brewInfo = detectInstallKind({ packageRoot: brewApp, env: { HOMEBREW_PREFIX: brewPrefix }, platform: 'darwin' });
  assert.equal(brewInfo.kind, 'homebrew');
  assert.deepEqual(brewInfo.command, ['brew', 'upgrade', 'toolsenabled/tap/teharness']);

  // 2b. Symlinked HOMEBREW_PREFIX (mirrors macOS /var -> /private/var temp/prefix symlinks)
  if (process.platform !== 'win32') {
    const brewLink = path.join(root, 'my-homebrew-link');
    fs.symlinkSync(brewPrefix, brewLink);
    const linkedBrewInfo = detectInstallKind({ packageRoot: brewApp, env: { HOMEBREW_PREFIX: brewLink }, platform: 'darwin' });
    assert.equal(linkedBrewInfo.kind, 'homebrew');
  }

  // 3. Standalone POSIX (`<prefix>/lib/teharness/app`)
  const posixPrefix = path.join(root, 'local-prefix');
  const posixBundle = path.join(posixPrefix, 'lib', 'teharness');
  fs.mkdirSync(path.join(posixBundle, 'app'), { recursive: true });
  fs.mkdirSync(path.join(posixBundle, 'runtime', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(posixBundle, 'runtime', 'bin', 'node'), '');
  const posixInfo = detectInstallKind({ packageRoot: path.join(posixBundle, 'app'), env: { HOME: root }, platform: 'linux' });
  assert.equal(posixInfo.kind, 'standalone');
  assert.equal(posixInfo.installPrefix, fs.realpathSync(posixPrefix));

  // 4. Standalone Windows (`<prefix>/app` with sibling `TEHarness.exe`)
  const winPrefix = path.join(root, 'win-programs', 'TEHarness');
  fs.mkdirSync(path.join(winPrefix, 'app'), { recursive: true });
  fs.mkdirSync(path.join(winPrefix, 'runtime'), { recursive: true });
  fs.writeFileSync(path.join(winPrefix, 'TEHarness.exe'), '');
  fs.writeFileSync(path.join(winPrefix, 'runtime', 'node.exe'), '');
  const winLocked = detectInstallKind({
    packageRoot: path.join(winPrefix, 'app'),
    env: {},
    platform: 'win32',
    execPath: path.join(winPrefix, 'runtime', 'node.exe'),
  });
  assert.equal(winLocked.kind, 'standalone');
  assert.equal(winLocked.installPrefix, fs.realpathSync(winPrefix));
  assert.equal(winLocked.runningFromLockedExe, true);

  // 5. npm global
  const npmPkg = path.join(root, 'lib', 'node_modules', '@toolsenabled', 'teharness');
  fs.mkdirSync(npmPkg, { recursive: true });
  const npmInfo = detectInstallKind({ packageRoot: npmPkg, env: {}, platform: 'linux' });
  assert.equal(npmInfo.kind, 'npm');
  assert.deepEqual(npmInfo.command, ['npm', 'install', '-g', '@toolsenabled/teharness@latest']);
  const npmWinInfo = detectInstallKind({ packageRoot: npmPkg, env: {}, platform: 'win32' });
  assert.equal(npmWinInfo.kind, 'npm');
  assert.deepEqual(npmWinInfo.command, ['cmd.exe', '/d', '/s', '/c', 'npm.cmd', 'install', '-g', '@toolsenabled/teharness@latest']);

  // 6. unknown
  const miscDir = path.join(root, 'misc');
  fs.mkdirSync(miscDir, { recursive: true });
  assert.equal(detectInstallKind({ packageRoot: miscDir, env: {} }).kind, 'unknown');
});

test('fetchLatestRelease reads latest.json, falls back to install.sh on 404, and rejects redirects or bad semver', async (t) => {
  const srv1 = await startMockUpdateServer(t, {
    '/download/teharness/latest.json': {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: '0.3.0' }),
    },
  });
  const r1 = await fetchLatestRelease({ baseUrl: srv1.baseUrl });
  assert.equal(r1.version, '0.3.0');
  assert.equal(r1.source, 'latest.json');

  // 404 on latest.json -> falls back to /install.sh VERSION line.
  const srv2 = await startMockUpdateServer(t, {
    '/install.sh': { body: '#!/bin/sh\nVERSION="${TEHARNESS_VERSION:-0.3.1}"\n' },
  });
  const r2 = await fetchLatestRelease({ baseUrl: srv2.baseUrl });
  assert.equal(r2.version, '0.3.1');
  assert.equal(r2.source, 'install.sh');

  // Redirect rejected (`redirect: 'error'`).
  const srv3 = await startMockUpdateServer(t, {
    '/download/teharness/latest.json': { status: 302, headers: { location: 'https://evil.example/latest.json' } },
  });
  await assert.rejects(() => fetchLatestRelease({ baseUrl: srv3.baseUrl }));

  // Malicious version string rejected.
  const srv4 = await startMockUpdateServer(t, {
    '/download/teharness/latest.json': {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: '0.3.0; rm -rf /' }),
    },
  });
  await assert.rejects(() => fetchLatestRelease({ baseUrl: srv4.baseUrl }), /Invalid version/);
});

test('runSelfUpdate handles git-checkout, up-to-date, --check, --force, homebrew, and npm cleanly', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'th-self-update-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const srv = await startMockUpdateServer(t, {
    '/download/teharness/latest.json': {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: '0.3.0' }),
    },
  });

  // Dev git checkout refuses to clobber and prints exact message.
  const gitRoot = path.join(tmp, 'git-repo');
  fs.mkdirSync(path.join(gitRoot, '.git'), { recursive: true });
  const spawned = [];
  const execSpy = (cmd, args, opts) => {
    spawned.push({ cmd, args, opts });
    return { status: 0, stdout: '', stderr: '' };
  };

  const gitRes = await runSelfUpdate({
    currentVersion: '0.2.4',
    packageRoot: gitRoot,
    baseUrl: srv.baseUrl,
    execImpl: execSpy,
    env: {},
  });
  assert.equal(gitRes.ok, true);
  assert.equal(gitRes.action, 'git-checkout');
  assert.equal(gitRes.message, 'Running from a git checkout — update with git pull.');
  assert.equal(spawned.length, 0);

  // npm install: --check reports update available without spawning.
  const npmRoot = path.join(tmp, 'node_modules', '@toolsenabled', 'teharness');
  fs.mkdirSync(npmRoot, { recursive: true });
  const checkRes = await runSelfUpdate({
    currentVersion: '0.2.4',
    packageRoot: npmRoot,
    check: true,
    baseUrl: srv.baseUrl,
    execImpl: execSpy,
    env: {},
  });
  assert.equal(checkRes.ok, true);
  assert.equal(checkRes.action, 'update-available');
  assert.equal(checkRes.updateAvailable, true);
  assert.equal(checkRes.installKind, 'npm');
  assert.equal(spawned.length, 0);

  // Already up to date -> no spawn.
  const upToDate = await runSelfUpdate({
    currentVersion: '0.3.0',
    packageRoot: npmRoot,
    baseUrl: srv.baseUrl,
    execImpl: execSpy,
    env: {},
  });
  assert.equal(upToDate.ok, true);
  assert.equal(upToDate.action, 'up-to-date');
  assert.equal(upToDate.message, 'TEHarness v0.3.0 is already up to date.');
  assert.equal(spawned.length, 0);

  // --force reinstalls even when already on latest.
  const forced = await runSelfUpdate({
    currentVersion: '0.3.0',
    packageRoot: npmRoot,
    force: true,
    baseUrl: srv.baseUrl,
    execImpl: execSpy,
    env: {},
    platform: 'linux',
  });
  assert.equal(forced.ok, true);
  assert.equal(forced.action, 'updated');
  assert.equal(forced.forced, true);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].cmd, 'npm');
  assert.deepEqual(spawned[0].args, ['install', '-g', '@toolsenabled/teharness@0.3.0']);
  assert.equal(spawned[0].opts.shell, false);

  // Homebrew spawns `brew upgrade toolsenabled/tap/teharness` with shell: false.
  const brewPrefix = path.join(tmp, 'homebrew');
  const brewRoot = path.join(brewPrefix, 'Cellar', 'teharness', '0.2.4', 'libexec', 'app');
  fs.mkdirSync(brewRoot, { recursive: true });
  const brewRes = await runSelfUpdate({
    currentVersion: '0.2.4',
    packageRoot: brewRoot,
    baseUrl: srv.baseUrl,
    execImpl: execSpy,
    env: { HOMEBREW_PREFIX: brewPrefix },
    platform: 'darwin',
  });
  assert.equal(brewRes.ok, true);
  assert.equal(brewRes.installKind, 'homebrew');
  assert.equal(spawned.length, 2);
  assert.equal(spawned[1].cmd, 'brew');
  assert.deepEqual(spawned[1].args, ['upgrade', 'toolsenabled/tap/teharness']);
  assert.equal(spawned[1].opts.shell, false);

  // A lagging registry must fail instead of silently reinstalling a stale dist-tag.
  for (const platform of ['linux', 'win32']) {
    let received;
    await assert.rejects(runSelfUpdate({
      currentVersion: '0.2.4',
      packageRoot: npmRoot,
      baseUrl: srv.baseUrl,
      env: { TEHARNESS_INSTALL_KIND: 'npm' },
      platform,
      execImpl(cmd, args, opts) {
        received = [cmd, ...args];
        assert.equal(opts.shell, false);
        return { status: args.at(-1) === '@toolsenabled/teharness@0.3.0' ? 1 : 0 };
      },
    }), /failed with exit code 1/);
    assert.deepEqual(received.slice(-3), ['install', '-g', '@toolsenabled/teharness@0.3.0']);
  }
});

test('standalone POSIX Mode 1: verifies install.sh SHA-256 before executing bash and fails closed on mismatch', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'th-standalone-sh-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const prefix = path.join(tmp, 'prefix');
  const appDir = path.join(prefix, 'lib', 'teharness', 'app');
  fs.mkdirSync(appDir, { recursive: true });
  fs.mkdirSync(path.join(prefix, 'lib', 'teharness', 'runtime', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(prefix, 'lib', 'teharness', 'runtime', 'bin', 'node'), '');

  const installerScript = '#!/bin/sh\necho "INSTALLED $TEHARNESS_VERSION $TEHARNESS_PREFIX"\n';
  const goodHash = sha256(installerScript);
  const badHash = '0'.repeat(64);
  let serveBadHash = false;

  const srv = await startMockUpdateServer(t, {
    '/download/teharness/latest.json': {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: '0.3.0' }),
    },
    '/download/teharness/0.3.0/SHA256SUMS.txt': (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`${serveBadHash ? badHash : goodHash}  install.sh\n`);
    },
    '/download/teharness/0.3.0/install.sh': { body: installerScript },
  });

  const tmpContainer = path.join(tmp, 'scratch-tmp');
  fs.mkdirSync(tmpContainer, { recursive: true });

  // 1. SHA-256 mismatch MUST fail closed and NEVER execute bash.
  serveBadHash = true;
  let called = 0;
  await assert.rejects(
    () => runSelfUpdate({
      currentVersion: '0.2.4',
      packageRoot: appDir,
      baseUrl: srv.baseUrl,
      env: { HOME: tmp },
      platform: 'linux',
      arch: 'x64',
      tmpRoot: tmpContainer,
      execImpl: () => { called += 1; return { status: 0 }; },
    }),
    (err) => err?.code === 'sha256_mismatch',
  );
  assert.equal(called, 0, 'bash must NEVER be invoked on SHA-256 mismatch');
  assert.deepEqual(fs.readdirSync(tmpContainer), [], 'temp dir must be cleaned up on failure');

  // 2. Valid SHA-256 executes bash with exact argv and cleans temp dir afterward.
  serveBadHash = false;
  let captured = null;
  const okRes = await runSelfUpdate({
    currentVersion: '0.2.4',
    packageRoot: appDir,
    baseUrl: srv.baseUrl,
    env: { HOME: tmp },
    platform: 'linux',
    arch: 'x64',
    tmpRoot: tmpContainer,
    execImpl: (cmd, args, opts) => {
      captured = { cmd, args, opts, scriptExistsDuringRun: fs.existsSync(args[0]) };
      return { status: 0 };
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.action, 'updated');
  assert.equal(okRes.verifiedSha256, goodHash);
  assert.equal(captured.cmd, 'bash');
  assert.equal(captured.scriptExistsDuringRun, true);
  assert.equal(captured.opts.shell, false);
  assert.equal(captured.opts.env.TEHARNESS_VERSION, '0.3.0');
  assert.equal(captured.opts.env.TEHARNESS_PREFIX, fs.realpathSync(prefix));
  assert.equal(captured.opts.env.TEHARNESS_INSTALL_DIR, fs.realpathSync(prefix));
  assert.deepEqual(fs.readdirSync(tmpContainer), [], 'temp dir must be cleaned up after update');
});

test('standalone POSIX Mode 2: verifies archive tarball SHA-256 directly and atomically swaps bundle', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'th-standalone-tar-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Build an existing v0.2.4 standalone install.
  const prefix = path.join(tmp, 'prefix');
  const existingDest = path.join(prefix, 'lib', 'teharness');
  fs.mkdirSync(path.join(existingDest, 'app'), { recursive: true });
  fs.mkdirSync(path.join(existingDest, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(existingDest, 'runtime', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(existingDest, 'app', 'version.txt'), '0.2.4\n');
  fs.writeFileSync(path.join(existingDest, 'runtime', 'bin', 'node'), '#!/bin/sh\n', { mode: 0o755 });

  // Create a genuine TEHarness-0.3.0-linux-x64.tar.gz fixture.
  const buildRoot = path.join(tmp, 'build');
  const stem = 'TEHarness-0.3.0-linux-x64';
  fs.mkdirSync(path.join(buildRoot, stem, 'app'), { recursive: true });
  fs.mkdirSync(path.join(buildRoot, stem, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(buildRoot, stem, 'runtime', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(buildRoot, stem, 'app', 'version.txt'), '0.3.0\n');
  fs.writeFileSync(path.join(buildRoot, stem, 'bin', 'teharness'), '#!/bin/sh\necho 0.3.0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(buildRoot, stem, 'runtime', 'bin', 'node'), '#!/bin/sh\n', { mode: 0o755 });

  // On POSIX hosts, exercise the real host `tar` binary and symlink creation.
  // On Windows hosts (e.g. Git Bash MSYS2 GNU tar treats `C:\...` as a remote host and symlinks
  // require elevated privileges), inject a deterministic tar extractor and symlink recorder while
  // still exercising real SHA-256 verification, atomic directory swaps, and cleanup.
  const useHostPosixTar = process.platform !== 'win32';
  let tarBuf;
  if (useHostPosixTar) {
    const tarPath = path.join(tmp, `${stem}.tar.gz`);
    execFileSync('tar', ['-czf', tarPath, '-C', buildRoot, stem]);
    tarBuf = fs.readFileSync(tarPath);
  } else {
    tarBuf = Buffer.from(`synthetic-${stem}-tarball\n`);
  }
  const tarHash = sha256(tarBuf);
  let corruptTar = false;

  const srv = await startMockUpdateServer(t, {
    '/download/teharness/latest.json': {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: '0.3.0' }),
    },
    '/download/teharness/0.3.0/SHA256SUMS.txt': {
      body: `${tarHash}  ${stem}.tar.gz\n`,
    },
    [`/download/teharness/0.3.0/${stem}.tar.gz`]: (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/gzip' });
      res.end(corruptTar ? Buffer.from('corrupted-bytes') : tarBuf);
    },
  });

  const tarCalls = [];
  const recordedSymlinks = [];
  const mode2HostOverrides = useHostPosixTar ? {} : {
    execImpl: (cmd, args, opts) => {
      tarCalls.push({ cmd, args, opts });
      assert.equal(cmd, 'tar');
      assert.equal(args[0], '-xzf');
      assert.equal(args[2], '-C');
      assert.equal(opts.shell, false);
      assert.deepEqual(fs.readFileSync(args[1]), tarBuf);
      fs.cpSync(path.join(buildRoot, stem), path.join(args[3], stem), { recursive: true });
      return { status: 0, stdout: '', stderr: '' };
    },
    fsImpl: {
      ...fs,
      symlinkSync: (target, linkPath) => {
        recordedSymlinks.push({ target, linkPath });
      },
    },
  };

  // 1. Corrupted tarball fails closed and leaves v0.2.4 untouched.
  corruptTar = true;
  await assert.rejects(
    () => runSelfUpdate({
      currentVersion: '0.2.4',
      packageRoot: path.join(existingDest, 'app'),
      baseUrl: srv.baseUrl,
      env: { HOME: tmp },
      platform: 'linux',
      arch: 'x64',
      ...mode2HostOverrides,
    }),
    (err) => err?.code === 'sha256_mismatch',
  );
  assert.equal(fs.readFileSync(path.join(existingDest, 'app', 'version.txt'), 'utf8').trim(), '0.2.4');
  if (!useHostPosixTar) assert.equal(tarCalls.length, 0, 'tar must never run on SHA-256 mismatch');

  // 2. Authentic tarball verifies SHA-256 and swaps atomically to v0.3.0 + refreshes bin symlink.
  corruptTar = false;
  const res = await runSelfUpdate({
    currentVersion: '0.2.4',
    packageRoot: path.join(existingDest, 'app'),
    baseUrl: srv.baseUrl,
    env: { HOME: tmp },
    platform: 'linux',
    arch: 'x64',
    ...mode2HostOverrides,
  });
  assert.equal(res.ok, true);
  assert.equal(res.action, 'updated');
  assert.equal(res.verifiedFile, `${stem}.tar.gz`);
  assert.equal(res.verifiedSha256, tarHash);
  assert.equal(fs.readFileSync(path.join(existingDest, 'app', 'version.txt'), 'utf8').trim(), '0.3.0');
  if (useHostPosixTar) {
    assert.equal(fs.lstatSync(path.join(prefix, 'bin', 'teharness')).isSymbolicLink(), true);
  } else {
    assert.equal(tarCalls.length, 1);
    const realPrefix = fs.realpathSync(prefix);
    assert.deepEqual(recordedSymlinks, [{
      target: path.join(realPrefix, 'lib', 'teharness', 'bin', 'teharness'),
      linkPath: path.join(realPrefix, 'bin', 'teharness'),
    }]);
  }
});

test('standalone Windows: verifies install.ps1 SHA-256, respects locked TEHarness.exe, and fails closed on mismatch', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'th-standalone-win-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const winPrefix = path.join(tmp, 'TEHarness');
  fs.mkdirSync(path.join(winPrefix, 'app'), { recursive: true });
  fs.mkdirSync(path.join(winPrefix, 'runtime'), { recursive: true });
  fs.writeFileSync(path.join(winPrefix, 'TEHarness.exe'), 'exe');
  fs.writeFileSync(path.join(winPrefix, 'runtime', 'node.exe'), 'node');

  const ps1Body = 'Write-Output "Updating TEHarness"\n';
  const ps1Hash = sha256(ps1Body);
  let badSum = false;

  const srv = await startMockUpdateServer(t, {
    '/download/teharness/latest.json': {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: '0.3.0' }),
    },
    '/download/teharness/0.3.0/SHA256SUMS.txt': (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`${badSum ? 'f'.repeat(64) : ps1Hash}  install.ps1\n`);
    },
    '/download/teharness/0.3.0/install.ps1': { body: ps1Body },
  });

  // Locked exe returns clean manual-handoff after verifying SHA-256.
  const locked = await runSelfUpdate({
    currentVersion: '0.2.4',
    packageRoot: path.join(winPrefix, 'app'),
    baseUrl: srv.baseUrl,
    env: {},
    platform: 'win32',
    arch: 'x64',
    execPath: path.join(winPrefix, 'runtime', 'node.exe'),
  });
  assert.equal(locked.ok, true);
  assert.equal(locked.action, 'manual-handoff');
  assert.equal(locked.verifiedSha256, ps1Hash);

  // Unlocked Windows invokes powershell.exe with argv array & shell: false.
  let winSpawn = null;
  const unlocked = await runSelfUpdate({
    currentVersion: '0.2.4',
    packageRoot: path.join(winPrefix, 'app'),
    baseUrl: srv.baseUrl,
    env: {},
    platform: 'win32',
    arch: 'x64',
    execPath: path.join(tmp, 'external-node.exe'),
    execImpl: (cmd, args, opts) => {
      winSpawn = { cmd, args, opts };
      return { status: 0 };
    },
  });
  assert.equal(unlocked.ok, true);
  assert.equal(unlocked.action, 'updated');
  assert.equal(winSpawn.cmd, 'powershell.exe');
  assert.equal(winSpawn.args[0], '-NoProfile');
  assert.equal(winSpawn.args[1], '-ExecutionPolicy');
  assert.equal(winSpawn.args[2], 'Bypass');
  assert.equal(winSpawn.args[3], '-File');
  assert.equal(winSpawn.opts.shell, false);

  // Mismatched SHA-256 fails closed.
  badSum = true;
  await assert.rejects(
    () => runSelfUpdate({
      currentVersion: '0.2.4',
      packageRoot: path.join(winPrefix, 'app'),
      baseUrl: srv.baseUrl,
      env: {},
      platform: 'win32',
      arch: 'x64',
      execPath: path.join(tmp, 'external-node.exe'),
    }),
    (err) => err?.code === 'sha256_mismatch',
  );
});

function runCliAsync(args, env = process.env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8', env, timeout: 10_000 }, (err, stdout, stderr) => {
      const status = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
      resolve({ status, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

test('CLI integration: --help lists update/--update, --update --check --json works offline, and untrusted origin exits 1', async (t) => {
  const helpRes = await runCliAsync(['--help']);
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /teharness update \[--check\] \[--force\] \[--json\]/);
  assert.match(helpRes.stdout, /--update\s+Check for and install/);

  const srv = await startMockUpdateServer(t, {
    '/download/teharness/latest.json': {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: '9.9.9' }),
    },
  });

  // `teharness --update --check --json` against loopback mock server (0 files created).
  const checkRes = await runCliAsync(['--update', '--check', '--json'], {
    ...process.env,
    TEHARNESS_UPDATE_BASE_URL: srv.baseUrl,
  });
  assert.equal(checkRes.status, 0, checkRes.stderr);
  const checkData = JSON.parse(checkRes.stdout);
  assert.equal(checkData.ok, true);
  assert.equal(checkData.action, 'update-available');
  assert.equal(checkData.latestVersion, '9.9.9');

  // `teharness update --json` in a git checkout refuses cleanly with exit 0.
  const gitRes = await runCliAsync(['update', '--json'], {
    ...process.env,
    TEHARNESS_UPDATE_BASE_URL: srv.baseUrl,
    TEHARNESS_INSTALL_KIND: 'git-checkout',
  });
  assert.equal(gitRes.status, 0, gitRes.stderr);
  const gitData = JSON.parse(gitRes.stdout);
  assert.equal(gitData.ok, true);
  assert.equal(gitData.action, 'git-checkout');
  assert.equal(gitData.message, 'Running from a git checkout — update with git pull.');

  // Untrusted origin fails closed with exit 1.
  const evilRes = await runCliAsync(['--update', '--check', '--json'], {
    ...process.env,
    TEHARNESS_UPDATE_BASE_URL: 'https://evil.example',
  });
  assert.equal(evilRes.status, 1);
  const evilData = JSON.parse(evilRes.stdout);
  assert.equal(evilData.ok, false);
  assert.equal(evilData.error, 'untrusted_update_origin');
});
