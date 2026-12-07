// Cross-platform consumer CLI auto-discovery (darwin, win32, linux), /add-cli [all|vendor]
// discovery + picker + API, empty-chat Getting Started walkthrough, and safe idempotent
// packaging/install.sh PATH registration.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildDriverLaunchSpec } from '../server/lib/engine-drivers.mjs';
import {
  compareSemverDesc,
  discoverVendorClis,
  normalizeCliVendor,
  platformCliFallbackCandidates,
  resolveLocalCommand,
  resolveLocalCommandDetailed,
  spawnLocalCommand,
  validateExecutablePath,
} from '../server/lib/local-command.mjs';
import {
  detectAllLocalClis,
  detectCliOnPath,
  invalidateCliPathCache,
  refreshCliPathCacheAsync,
} from '../server/lib/telogins-local.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { loadTui, readSource } from './ui-vm.mjs';

const require = createRequire(import.meta.url);
const fleetDiscovery = require('../server/vendor/fleet/runtime/src/lib/agents/discovery.js');
const fleetCodexProcess = require('../server/vendor/fleet/runtime/src/lib/agent-engine/codex-process.js');

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INSTALL_SH = path.join(REPO_ROOT, 'packaging', 'install.sh');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.chmodSync(dir, 0o755); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeExecutable(filePath, content = '#!/bin/sh\necho 1.0.0\n') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  try { fs.chmodSync(filePath, 0o755); } catch {}
  return filePath;
}

function makeWinFile(filePath, content = '@echo off\r\necho ok\r\n') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  return filePath;
}

test('macOS (darwin): discovers Claude Desktop claude-code/<highest-semver>, Claude.app, Codex.app asar, Antigravity App Support, Volta & nvm', (t) => {
  invalidateCliPathCache();
  const root = makeTempDir(t, 'th-xplat-mac-');
  const sysApps = path.join(root, 'Applications');
  const emptyBins = path.join(root, 'empty-bins');
  const home = path.join(root, 'home');
  fs.mkdirSync(sysApps, { recursive: true });
  fs.mkdirSync(emptyBins, { recursive: true });

  // Semver ordering: 2.1.10 must win over 2.1.2, 2.1.10-beta.1, and 1.9.9
  assert.ok(compareSemverDesc('2.1.10', '2.1.2') < 0);
  assert.ok(compareSemverDesc('2.1.10', '2.1.10-beta.1') < 0);

  const claudeOld = makeExecutable(path.join(home, 'Library', 'Application Support', 'Claude', 'claude-code', '2.1.2', 'claude'));
  const claudeBeta = makeExecutable(path.join(home, 'Library', 'Application Support', 'Claude', 'claude-code', '2.1.10-beta.1', 'claude'));
  const claudeNew = makeExecutable(path.join(home, 'Library', 'Application Support', 'Claude', 'claude-code', '2.1.10', 'claude'));
  const claudeHelper = makeExecutable(path.join(sysApps, 'Claude.app', 'Contents', 'Helpers', 'claude'));
  const codexAsar = makeExecutable(path.join(sysApps, 'Codex.app', 'Contents', 'Resources', 'app.asar.unpacked', 'codex'));
  const codexSupport = makeExecutable(path.join(home, 'Library', 'Application Support', 'Codex', 'bin', 'codex'));
  const agySupport = makeExecutable(path.join(home, 'Library', 'Application Support', 'Antigravity', 'bin', 'agy'));
  const grokVolta = makeExecutable(path.join(home, '.volta', 'bin', 'grok'));
  const geminiNvmOld = makeExecutable(path.join(home, '.nvm', 'versions', 'node', 'v20.19.0', 'bin', 'gemini'));
  const geminiNvmNew = makeExecutable(path.join(home, '.nvm', 'versions', 'node', 'v22.14.0', 'bin', 'gemini'));

  const env = { PATH: '', HOME: home };
  const opts = { platform: 'darwin', applicationsDirs: [sysApps], systemBinDirs: [emptyBins] };

  assert.equal(resolveLocalCommand('claude', env, opts)?.executable, claudeNew);
  assert.equal(fleetDiscovery.findOnPath('claude', env, opts), claudeNew);
  assert.equal(detectCliOnPath('claude', { env, ...opts }).location, claudeNew);
  assert.equal(buildDriverLaunchSpec('claude', { env, cwd: root, ...opts }).command, claudeNew);

  // Removing claude-code semver binaries falls back cleanly to Claude.app/Contents/Helpers/claude
  fs.rmSync(claudeNew);
  fs.rmSync(claudeBeta);
  fs.rmSync(claudeOld);
  invalidateCliPathCache();
  assert.equal(resolveLocalCommand('claude', env, opts)?.executable, claudeHelper);
  assert.equal(fleetDiscovery.findOnPath('claude', env, opts), claudeHelper);

  // Codex.app app.asar.unpacked wins over Application Support/Codex/bin/codex; removing falls back
  assert.equal(resolveLocalCommand('codex', env, opts)?.executable, codexAsar);
  assert.equal(fleetDiscovery.findOnPath('codex', env, opts), codexAsar);
  assert.equal(fleetCodexProcess.resolveInvocation('codex', ['app-server'], env, opts).command, codexAsar);
  fs.rmSync(codexAsar);
  invalidateCliPathCache();
  assert.equal(resolveLocalCommand('codex', env, opts)?.executable, codexSupport);
  assert.equal(fleetCodexProcess.resolveInvocation('codex', ['app-server'], env, opts).command, codexSupport);

  // Antigravity Support, Volta, and highest-semver nvm
  assert.equal(resolveLocalCommand('agy', env, opts)?.executable, agySupport);
  assert.equal(resolveLocalCommand('grok', env, opts)?.executable, grokVolta);
  assert.equal(resolveLocalCommand('gemini', env, opts)?.executable, geminiNvmNew);
  assert.notEqual(geminiNvmOld, geminiNvmNew);
});

test('Windows (win32): discovers LOCALAPPDATA/APPDATA/USERPROFILE claude.exe, codex.exe, agy.cmd (shell:false cmd.exe wrapper), gemini & grok', (t) => {
  invalidateCliPathCache();
  const root = makeTempDir(t, 'th-xplat-win-');
  const userProfile = path.join(root, 'UserProfile');
  const localAppData = path.join(root, 'LocalAppData');
  const appData = path.join(root, 'AppData');

  const claudeOld = makeWinFile(path.join(appData, 'Claude', 'claude-code', '1.8.0', 'claude.exe'), 'MZ');
  const claudeNew = makeWinFile(path.join(appData, 'Claude', 'claude-code', '2.0.5', 'claude.exe'), 'MZ');
  const claudeLocalApp = makeWinFile(path.join(localAppData, 'AnthropicClaude', 'claude.exe'), 'MZ');
  const codexRes = makeWinFile(path.join(localAppData, 'Programs', 'Codex', 'resources', 'codex.exe'), 'MZ');
  const agyCmd = makeWinFile(path.join(localAppData, 'Programs', 'Antigravity', 'resources', 'app', 'bin', 'agy.cmd'), '@echo off\r\nsetlocal\r\n"%~dp0..\\..\\Antigravity.exe" %*\r\n');
  const grokBun = makeWinFile(path.join(userProfile, '.bun', 'bin', 'grok.exe'), 'MZ');
  const geminiNpm = makeWinFile(path.join(appData, 'npm', 'gemini.cmd'), '@echo off\r\nsetlocal\r\necho gemini\r\n');

  const env = { PATH: '', USERPROFILE: userProfile, LOCALAPPDATA: localAppData, APPDATA: appData };
  const opts = { platform: 'win32' };

  // claude: highest-semver under %APPDATA%\Claude\claude-code wins; falls back to %LOCALAPPDATA%\AnthropicClaude
  assert.equal(resolveLocalCommand('claude', env, opts)?.executable, claudeNew);
  assert.equal(fleetDiscovery.findOnPath('claude', env, opts), claudeNew);
  assert.equal(detectCliOnPath('claude', { env, ...opts }).location, claudeNew);
  fs.rmSync(claudeNew);
  fs.rmSync(claudeOld);
  invalidateCliPathCache();
  assert.equal(resolveLocalCommand('claude', env, opts)?.executable, claudeLocalApp);

  // codex: %LOCALAPPDATA%\Programs\Codex\resources\codex.exe + Fleet parity
  assert.equal(resolveLocalCommand('codex', env, opts)?.executable, codexRes);
  assert.equal(fleetDiscovery.findOnPath('codex', env, opts), codexRes);
  assert.equal(fleetCodexProcess.resolveInvocation('codex', ['app-server'], env, opts).command, codexRes);
  assert.equal(buildDriverLaunchSpec('codex', { env, cwd: root, ...opts }).command, codexRes);

  // agy.cmd: when target Antigravity.exe is absent, falls back to static cmd.exe /d /s /c with shell: false,
  // displays agy.cmd (never '/d'), AND fails closed on CVE-2024-27980 shell metacharacters in args!
  const agyResolved = resolveLocalCommand('agy', env, opts);
  assert.equal(agyResolved?.executable, 'cmd.exe');
  assert.deepEqual(agyResolved?.prefix, ['/d', '/s', '/c', agyCmd]);
  assert.equal(detectCliOnPath('agy', { env, ...opts }).location, agyCmd);
  assert.equal(buildDriverLaunchSpec('antigravity', { env, cwd: root, ...opts }).command, agyCmd);

  const spawned = [];
  spawnLocalCommand('agy', ['--version'], { env, platform: 'win32' }, (cmd, args, spawnOpts) => {
    spawned.push({ cmd, args, shell: spawnOpts.shell, windowsHide: spawnOpts.windowsHide });
    return { pid: 1 };
  });
  assert.deepEqual(spawned, [{
    cmd: 'cmd.exe',
    args: ['/d', '/s', '/c', agyCmd, '--version'],
    shell: false,
    windowsHide: true,
  }]);

  // CVE-2024-27980 guard: unsafe args MUST throw UNSAFE_CMD_ARG when spawning via cmd.exe /d /s /c
  for (const unsafeArg of ['foo&calc.exe', 'foo|whoami', '%COMSPEC%', 'a"b', 'a^b', 'line1\nline2']) {
    assert.throws(
      () => spawnLocalCommand('agy', [unsafeArg], { env, platform: 'win32' }, () => ({ pid: 9 })),
      (err) => err?.code === 'UNSAFE_CMD_ARG',
      `unsafe arg ${JSON.stringify(unsafeArg)} must fail closed on cmd.exe wrapper`,
    );
  }

  // When native Electron target Antigravity.exe exists, windowsShim unwraps directly (ZERO cmd.exe!)
  const nativeAgyExe = makeWinFile(path.join(localAppData, 'Programs', 'Antigravity', 'resources', 'Antigravity.exe'), 'MZ');
  const unwrapped = resolveLocalCommand('agy', env, opts);
  assert.deepEqual(unwrapped, { executable: nativeAgyExe, prefix: [] });
  const directSpawned = [];
  spawnLocalCommand('agy', ['--prompt', 'safe&arg%with"quotes'], { env, platform: 'win32' }, (cmd, args, spawnOpts) => {
    directSpawned.push({ cmd, args, shell: spawnOpts.shell, windowsHide: spawnOpts.windowsHide });
    return { pid: 2 };
  });
  assert.deepEqual(directSpawned, [{
    cmd: nativeAgyExe,
    args: ['--prompt', 'safe&arg%with"quotes'],
    shell: false,
    windowsHide: true,
  }]);

  // grok & gemini
  assert.equal(resolveLocalCommand('grok', env, opts)?.executable, grokBun);
  assert.equal(detectCliOnPath('gemini', { env, ...opts }).location, geminiNpm);

  // Security: unrecognized arbitrary .cmd on PATH (non-fallback) STILL rejected (preserves test_universal_providers.mjs)
  const pathDir = path.join(root, 'path-bin');
  makeWinFile(path.join(pathDir, 'customtool.cmd'), '@echo off\r\nset EXTRA=1\r\n"C:\\bin\\x.exe" %*\r\n');
  assert.equal(resolveLocalCommand('customtool', { PATH: pathDir }, opts), null);
});

test('Linux (linux): discovers ~/.config/Claude/claude-code/<semver>, ~/.claude/local, /opt/Codex, /opt/Antigravity, /usr/share/antigravity, ~/.nvm, ~/.volta, ~/.bun', (t) => {
  invalidateCliPathCache();
  const root = makeTempDir(t, 'th-xplat-linux-');
  const home = path.join(root, 'home');
  const optDir = path.join(root, 'opt');
  const usrShareDir = path.join(root, 'usr-share');
  const sysBinDir = path.join(root, 'usr-local-bin');
  fs.mkdirSync(sysBinDir, { recursive: true });

  const claudeV1 = makeExecutable(path.join(home, '.config', 'Claude', 'claude-code', '1.9.1', 'claude'));
  const claudeV2 = makeExecutable(path.join(home, '.config', 'Claude', 'claude-code', '2.3.0', 'claude'));
  const codexOpt = makeExecutable(path.join(optDir, 'Codex', 'resources', 'codex'));
  const agyOpt = makeExecutable(path.join(optDir, 'Antigravity', 'resources', 'app', 'bin', 'agy'));
  const agyShare = makeExecutable(path.join(usrShareDir, 'antigravity', 'resources', 'app', 'bin', 'antigravity'));
  const grokNvm = makeExecutable(path.join(home, '.nvm', 'versions', 'node', 'v22.15.0', 'bin', 'grok'));
  const geminiBun = makeExecutable(path.join(home, '.bun', 'bin', 'gemini'));

  const env = { PATH: '', HOME: home };
  const opts = { platform: 'linux', optDirs: [optDir], usrShareDirs: [usrShareDir], systemBinDirs: [sysBinDir] };

  assert.equal(resolveLocalCommand('claude', env, opts)?.executable, claudeV2);
  assert.notEqual(claudeV1, claudeV2);
  assert.equal(fleetDiscovery.findOnPath('claude', env, opts), claudeV2);
  assert.equal(resolveLocalCommand('codex', env, opts)?.executable, codexOpt);
  assert.equal(fleetCodexProcess.resolveInvocation('codex', ['app-server'], env, opts).command, codexOpt);
  assert.equal(resolveLocalCommand('agy', env, opts)?.executable, agyOpt);
  assert.equal(buildDriverLaunchSpec('antigravity', { env, cwd: root, ...opts }).command, agyOpt);

  // Removing /opt/Antigravity falls back to /usr/share/antigravity
  fs.rmSync(agyOpt);
  invalidateCliPathCache();
  assert.equal(resolveLocalCommand('agy', env, opts)?.executable, agyShare);

  assert.equal(resolveLocalCommand('grok', env, opts)?.executable, grokNvm);
  assert.equal(resolveLocalCommand('gemini', env, opts)?.executable, geminiBun);
});

test('PATH precedence, bare-PATH hermeticity, realpath containment, and warmed-cache 0 fs.statSync across all 3 platforms', async (t) => {
  invalidateCliPathCache();
  const root = makeTempDir(t, 'th-xplat-inv-');
  const pathDir = path.join(root, 'path-bin');
  const home = path.join(root, 'home');
  const optDir = path.join(root, 'opt');
  const appsDir = path.join(root, 'Applications');
  const localAppData = path.join(root, 'LocalAppData');
  const appData = path.join(root, 'AppData');
  const userProfile = path.join(root, 'UserProfile');
  const emptyDir = path.join(root, 'empty');
  fs.mkdirSync(emptyDir, { recursive: true });

  // 1. Bare-PATH hermeticity: absent HOME (darwin/linux) or USERPROFILE/LOCALAPPDATA/APPDATA (win32) => 0 fallback probes!
  for (const plat of ['darwin', 'linux', 'win32']) {
    for (const bin of ['codex', 'claude', 'agy', 'gemini', 'grok']) {
      assert.equal(platformCliFallbackCandidates(bin, { PATH: '' }, { platform: plat }).length, 0, `${plat}/${bin} must be hermetic`);
      assert.equal(detectCliOnPath(bin, { env: { PATH: '' }, platform: plat }).installed, false);
    }
  }

  // 1b. Fenced sandbox hermeticity (e.g. feature-lock previewEnv { HOME: dir, PATH: dir }): never escapes into host /usr/local/bin, /opt, /usr/share, or /Applications
  for (const plat of ['darwin', 'linux']) {
    for (const bin of ['codex', 'claude', 'agy', 'gemini', 'grok']) {
      const cands = platformCliFallbackCandidates(bin, { PATH: emptyDir, HOME: emptyDir }, { platform: plat });
      const paths = cands.map((c) => (typeof c === 'string' ? c : (c?.executable || '')));
      assert.equal(
        paths.some((p) => p.startsWith('/usr/') || p.startsWith('/opt/') || p.startsWith('/Applications/')),
        false,
        `${plat}/${bin} fenced sandbox PATH===HOME must not escape to host system dirs: ${paths.join(', ')}`,
      );
      assert.equal(detectCliOnPath(bin, { env: { PATH: emptyDir, HOME: emptyDir }, platform: plat }).installed, false);
    }
  }

  // 2. PATH precedence wins on darwin, linux, and win32 (and keeps bare command in buildDriverLaunchSpec)
  const pathCodexPosix = makeExecutable(path.join(pathDir, 'codex'));
  const pathCodexWin = makeWinFile(path.join(pathDir, 'codex.exe'), 'MZ');
  makeExecutable(path.join(appsDir, 'Codex.app', 'Contents', 'Resources', 'codex'));
  makeExecutable(path.join(optDir, 'Codex', 'resources', 'codex'));
  makeWinFile(path.join(localAppData, 'Programs', 'Codex', 'resources', 'codex.exe'), 'MZ');

  const darwinDetail = resolveLocalCommandDetailed('codex', { PATH: pathDir, HOME: home }, { platform: 'darwin', applicationsDirs: [appsDir], systemBinDirs: [emptyDir] });
  assert.equal(darwinDetail?.executable, pathCodexPosix);
  assert.equal(darwinDetail?.fromFallback, false);
  assert.equal(buildDriverLaunchSpec('codex', { env: { PATH: pathDir, HOME: home }, cwd: root, platform: 'darwin', applicationsDirs: [appsDir], systemBinDirs: [emptyDir] }).command, 'codex');

  const linuxDetail = resolveLocalCommandDetailed('codex', { PATH: pathDir, HOME: home }, { platform: 'linux', optDirs: [optDir], usrShareDirs: [emptyDir], systemBinDirs: [emptyDir] });
  assert.equal(linuxDetail?.executable, pathCodexPosix);
  assert.equal(linuxDetail?.fromFallback, false);
  assert.equal(buildDriverLaunchSpec('codex', { env: { PATH: pathDir, HOME: home }, cwd: root, platform: 'linux', optDirs: [optDir], usrShareDirs: [emptyDir], systemBinDirs: [emptyDir] }).command, 'codex');

  const winDetail = resolveLocalCommandDetailed('codex', { PATH: pathDir, LOCALAPPDATA: localAppData }, { platform: 'win32' });
  assert.equal(winDetail?.executable, pathCodexWin);
  assert.equal(winDetail?.fromFallback, false);
  assert.equal(buildDriverLaunchSpec('codex', { env: { PATH: pathDir, LOCALAPPDATA: localAppData }, cwd: root, platform: 'win32' }).command, 'codex');

  // 3. Security: symlink escaping claude-code/ and Programs/ is rejected
  const evilBin = makeExecutable(path.join(root, 'outside-evil'));
  const evilWin = makeWinFile(path.join(root, 'outside-evil.exe'), 'MZ');
  const escHome = path.join(root, 'esc-home');
  const escClaudeDir = path.join(escHome, '.config', 'Claude', 'claude-code', '3.0.0');
  fs.mkdirSync(escClaudeDir, { recursive: true });
  fs.symlinkSync(evilBin, path.join(escClaudeDir, 'claude'));
  assert.equal(resolveLocalCommand('claude', { PATH: '', HOME: escHome }, { platform: 'linux', optDirs: [emptyDir], usrShareDirs: [emptyDir], systemBinDirs: [emptyDir] }), null);
  assert.equal(fleetDiscovery.findOnPath('claude', { PATH: '', HOME: escHome }, { platform: 'linux', optDirs: [emptyDir], usrShareDirs: [emptyDir], systemBinDirs: [emptyDir] }), null);

  const escLocalApp = path.join(root, 'esc-localapp');
  const escCodexDir = path.join(escLocalApp, 'Programs', 'Codex', 'resources');
  fs.mkdirSync(escCodexDir, { recursive: true });
  fs.symlinkSync(evilWin, path.join(escCodexDir, 'codex.exe'));
  assert.equal(resolveLocalCommand('codex', { PATH: '', LOCALAPPDATA: escLocalApp }, { platform: 'win32' }), null);
  assert.equal(fleetDiscovery.findOnPath('codex', { PATH: '', LOCALAPPDATA: escLocalApp }, { platform: 'win32' }), null);

  // 4. Warmed-cache 0 fs.statSync & 0 fs.readdirSync on ALL 3 platforms (linux, darwin, win32)
  const scenarios = [
    { platform: 'linux', env: { PATH: '', HOME: home }, opts: { optDirs: [optDir], usrShareDirs: [emptyDir], systemBinDirs: [emptyDir] } },
    { platform: 'darwin', env: { PATH: '', HOME: home }, opts: { applicationsDirs: [appsDir], systemBinDirs: [emptyDir] } },
    { platform: 'win32', env: { PATH: '', USERPROFILE: userProfile, LOCALAPPDATA: localAppData, APPDATA: appData }, opts: {} },
  ];
  for (const sc of scenarios) {
    invalidateCliPathCache();
    await refreshCliPathCacheAsync({ env: sc.env, platform: sc.platform, ...sc.opts });
    let statCalls = 0;
    let readdirCalls = 0;
    const origStat = fs.statSync;
    const origReaddir = fs.readdirSync;
    const mStat = t.mock.method(fs, 'statSync', (...args) => { statCalls += 1; return origStat(...args); });
    const mRead = t.mock.method(fs, 'readdirSync', (...args) => { readdirCalls += 1; return origReaddir(...args); });
    try {
      for (let i = 0; i < 20; i += 1) {
        const res = detectAllLocalClis({ env: sc.env, platform: sc.platform, ...sc.opts });
        assert.equal(res.codex.installed, true, `${sc.platform} warmed cache should hit codex`);
      }
    } finally {
      mStat.mock.restore();
      mRead.mock.restore();
    }
    assert.equal(statCalls, 0, `${sc.platform} warmed cache must make 0 fs.statSync calls`);
    assert.equal(readdirCalls, 0, `${sc.platform} warmed cache must make 0 fs.readdirSync calls`);
  }
});

test('discoverVendorClis + Hub /api/telogins/discover-clis & /api/telogins/add-cli (single, all, auth & validation)', async (t) => {
  invalidateCliPathCache();
  const root = makeTempDir(t, 'th-xplat-hub-');
  const stateDir = path.join(root, 'state');
  const appsDir = path.join(root, 'Applications');
  const home = path.join(root, 'home');
  const emptyBins = path.join(root, 'empty-bins');
  const pathDir = path.join(root, 'path-bin');
  fs.mkdirSync(emptyBins, { recursive: true });

  const codexApp = makeExecutable(path.join(appsDir, 'Codex.app', 'Contents', 'Resources', 'codex'));
  const claudeDesktop = makeExecutable(path.join(home, 'Library', 'Application Support', 'Claude', 'claude-code', '2.5.0', 'claude'));
  const agyApp = makeExecutable(path.join(appsDir, 'Antigravity.app', 'Contents', 'Resources', 'app', 'bin', 'agy'));
  const grokPath = makeExecutable(path.join(pathDir, 'grok'));
  // Symlink duplicate on PATH pointing to codexApp must deduplicate by realpath!
  fs.symlinkSync(codexApp, path.join(pathDir, 'codex'));

  const discEnv = { PATH: pathDir, HOME: home };
  const discOpts = { applicationsDirs: [appsDir], systemBinDirs: [emptyBins] };

  // Unit check: vendor normalization & deduplication
  assert.equal(normalizeCliVendor('agy'), 'gemini');
  assert.equal(normalizeCliVendor('antigravity'), 'gemini');
  assert.equal(normalizeCliVendor('bogus'), null);
  const codexFound = discoverVendorClis('codex', { env: discEnv, platform: 'darwin', ...discOpts });
  assert.equal(codexFound.length, 1, 'symlink duplicate to same realpath must deduplicate');

  const hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    apiUrl: 'http://127.0.0.1:1',
    localLlmUrl: 'http://127.0.0.1:1',
    probeVersionsOnStart: false,
    operatorAuth: 'required',
    cliDiscoveryPlatform: 'darwin',
    cliDiscoveryEnv: discEnv,
    cliDiscoveryOptions: discOpts,
  });
  const { url } = await hub.listen();
  t.after(() => hub.close());
  const operatorToken = fs.readFileSync(path.join(stateDir, 'operator-token'), 'utf8').trim();
  const authHeaders = { authorization: `Bearer ${operatorToken}`, 'content-type': 'application/json' };

  // Auth guards: unauthenticated -> 401; worker thrun_ token -> 403
  const unauth = await fetch(`${url}/api/telogins/discover-clis?vendor=codex`);
  assert.equal(unauth.status, 401);
  const workerBlocked = await fetch(`${url}/api/telogins/discover-clis?vendor=codex`, {
    headers: { authorization: 'Bearer thrun_fake_worker_token' },
  });
  assert.equal(workerBlocked.status, 403);

  // Invalid vendor -> 400
  const badVendor = await fetch(`${url}/api/telogins/discover-clis?vendor=unknownvendor`, { headers: authHeaders });
  assert.equal(badVendor.status, 400);

  // Discover each vendor individually
  for (const [vendor, expectedBin] of [['codex', 'codex'], ['claude', 'claude'], ['gemini', 'agy'], ['grok', 'grok']]) {
    const res = await fetch(`${url}/api/telogins/discover-clis?vendor=${vendor}`, { headers: authHeaders });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.ok(data.candidates.some((c) => c.bin === expectedBin), `expected ${expectedBin} for vendor=${vendor}`);
  }

  // Prototype-key bypass guard: toString / constructor / __proto__ rejected with 400 invalid_vendor
  for (const protoKey of ['toString', 'constructor', '__proto__']) {
    const resProto = await fetch(`${url}/api/telogins/add-cli`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ vendor: protoKey, provider: protoKey, bin: 'codex', path: codexApp }),
    });
    assert.equal(resProto.status, 400, `prototype key ${protoKey} must be rejected`);
    assert.equal((await resProto.json()).error, 'invalid_vendor');
  }

  // Validation: non-existent / relative / shell metachar rejected with 400
  for (const badPath of ['relative/bin', '/nonexistent/path/codex', `${codexApp};id`]) {
    const bad = await fetch(`${url}/api/telogins/add-cli`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ vendor: 'codex', provider: 'codex', bin: 'codex', path: badPath }),
    });
    assert.equal(bad.status, 400, `expected 400 for ${badPath}`);
  }
  assert.equal(validateExecutablePath(root).ok, false, 'directory must be rejected');

  // Single add: register Claude Desktop binary and verify alreadyAdded flips to true
  const addOne = await fetch(`${url}/api/telogins/add-cli`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ vendor: 'claude', provider: 'claude', bin: 'claude', path: claudeDesktop, source: 'Claude Desktop' }),
  });
  assert.equal(addOne.status, 200);
  const addOneJson = await addOne.json();
  assert.equal(addOneJson.ok, true);
  assert.equal(addOneJson.added.length, 1);
  assert.equal(addOneJson.added[0].path, claudeDesktop);
  assert.equal(addOneJson.telogins.cliOverrides.claude.path, claudeDesktop);

  const afterOne = await (await fetch(`${url}/api/telogins/discover-clis?vendor=claude`, { headers: authHeaders })).json();
  assert.equal(afterOne.candidates[0].alreadyAdded, true);

  // Add all: registers all 4 vendors in 1 step and reports exact paths
  const addAll = await fetch(`${url}/api/telogins/add-cli`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ addAll: true, vendor: 'all' }),
  });
  assert.equal(addAll.status, 200);
  const addAllJson = await addAll.json();
  assert.equal(addAllJson.ok, true);
  const addedProviders = addAllJson.added.map((a) => a.provider).sort();
  assert.deepEqual(addedProviders, ['antigravity', 'claude', 'codex', 'grok']);
  assert.equal(addAllJson.telogins.cliOverrides.antigravity.path, agyApp);
  assert.equal(addAllJson.telogins.cliOverrides.grok.path, grokPath);
});

test('TUI & Web /add-cli [all|vendor] picker and empty-chat 3-step Getting Started walkthrough', async () => {
  const apiCalls = [];
  const sampleCandidates = [
    { vendor: 'codex', provider: 'codex', bin: 'codex', path: '/Applications/Codex.app/Contents/Resources/codex', source: 'Codex.app', alreadyAdded: false },
    { vendor: 'claude', provider: 'claude', bin: 'claude', path: '/Users/user/Library/Application Support/Claude/claude-code/2.1.10/claude', source: 'Claude Desktop', alreadyAdded: false },
  ];
  const mockFetch = async (urlStr, opts = {}) => {
    const method = opts.method || 'GET';
    const body = opts.body ? JSON.parse(opts.body) : null;
    apiCalls.push({ url: String(urlStr), method, body });
    if (String(urlStr).includes('/api/telogins/discover-clis')) {
      const isCodex = String(urlStr).includes('vendor=codex');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          vendor: isCodex ? 'codex' : 'all',
          candidates: isCodex ? [sampleCandidates[0]] : sampleCandidates,
        }),
      };
    }
    if (String(urlStr).includes('/api/telogins/add-cli')) {
      const added = body?.addAll
        ? sampleCandidates.map((c) => ({ ...c, ok: true }))
        : [{ ...body, ok: true }];
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, added, errors: [] }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  const tui = loadTui({ fetch: mockFetch, globals: { setInterval: () => ({ unref() {} }), setTimeout: () => ({ unref() {} }) } });
  tui.ui.connected = true;
  tui.ui.view = 'leads';
  tui.ui.server = { leads: [], workspaces: [], providers: {}, telemetry: {}, offloadPolicy: {} };

  // 1. Empty no-leads view renders 3-step Getting Started walkthrough
  const emptyFrame = tui.buildFrame(120, 34).map(tui.stripAnsi).join('\n');
  assert.match(emptyFrame, /Getting Started/);
  assert.match(emptyFrame, /\/add-cli all/);
  assert.match(emptyFrame, /\/accounts/);
  assert.match(emptyFrame, /\/spawn/);

  // 2. Existing lead with 0 messages shows Getting Started, then disappears once a message arrives
  tui.ui.server = {
    leads: [{ id: 'l1', name: 'Lead 1', provider: 'codex', model: 'gpt-6.2-sol', branch: 'main', workspace: '/tmp/ws', messages: [] }],
    activeLeadId: 'l1',
    workspaces: [],
    providers: {},
    telemetry: {},
    offloadPolicy: {},
  };
  tui.ui.activeLeadId = 'l1';
  const emptyLeadFrame = tui.buildFrame(120, 34).map(tui.stripAnsi).join('\n');
  assert.match(emptyLeadFrame, /GETTING STARTED/);
  assert.match(emptyLeadFrame, /\/add-cli all/);

  tui.ui.server.leads[0].messages = [{ id: 'm1', role: 'user', text: 'Hello world', at: new Date().toISOString() }];
  const activeFrame = tui.buildFrame(120, 34).map(tui.stripAnsi).join('\n');
  assert.doesNotMatch(activeFrame, /GETTING STARTED/);

  // 3. /add-cli codex opens picker modal, Enter adds selected item
  await tui.handleSlashCommand('/add-cli codex');
  assert.equal(tui.ui.modal, 'add-cli');
  assert.equal(tui.ui.addCliState.candidates.length, 1);
  const modalFrame = tui.buildFrame(120, 34).map(tui.stripAnsi).join('\n');
  assert.match(modalFrame, /ADD CLI — CODEX/);
  assert.match(modalFrame, /Codex\.app/);

  tui.handleKey('', { name: 'return' });
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(apiCalls.some((c) => c.url.includes('/api/telogins/add-cli') && c.body?.path === sampleCandidates[0].path));

  // 4. /add-cli all adds all discovered CLIs in 1 step
  await tui.handleSlashCommand('/add-cli all');
  assert.ok(apiCalls.some((c) => c.url.includes('/api/telogins/add-cli') && c.body?.addAll === true));

  // 5. Web UI source hygiene: /add-cli slash entry, modal markup, Getting Started, and esc(...) escaping
  const webJs = readSource('web/app.js');
  const webHtml = readSource('web/index.html');
  assert.match(webJs, /cmd:\s*'\/add-cli'/);
  assert.match(webJs, /renderGettingStartedCardHtml/);
  assert.match(webJs, /toolsenabled\.ai\/account\/#teci-api/);
  assert.match(webJs, /esc\(c\.path/);
  assert.match(webJs, /esc\(c\.source/);
  assert.match(webHtml, /id="add-cli-backdrop"/);
  assert.match(webHtml, /id="add-cli-add-all"/);
});

test('packaging/install.sh: safe idempotent PATH append, --no-modify-path, TEHARNESS_NO_MODIFY_PATH=1, and unwritable HOME', {
  skip: !(process.platform === 'darwin' || (process.platform === 'linux' && process.arch === 'x64')) && 'no standalone target on this platform',
}, async (t) => {
  const root = makeTempDir(t, 'th-xplat-installsh-');
  const distDir = path.join(root, 'dist');
  fs.mkdirSync(distDir, { recursive: true });

  const target = process.platform === 'darwin'
    ? (process.arch === 'arm64' ? 'macos-arm64' : 'macos-x64')
    : 'linux-x64';
  const ver = '0.3.0';
  const stem = `TEHarness-${ver}-${target}`;
  const archiveName = `${stem}.tar.gz`;
  const stageRoot = path.join(root, 'stage');
  makeExecutable(path.join(stageRoot, stem, 'bin', 'teharness'), `#!/bin/sh\necho "TEHarness ${ver}"\n`);
  makeExecutable(path.join(stageRoot, stem, 'runtime', 'bin', 'node'), '#!/bin/sh\necho "v24.22.1"\n');

  const tarRes = spawnSync('tar', ['-czf', path.join(distDir, archiveName), '-C', stageRoot, stem], { encoding: 'utf8' });
  assert.equal(tarRes.status, 0, tarRes.stderr);
  const digest = crypto.createHash('sha256').update(fs.readFileSync(path.join(distDir, archiveName))).digest('hex');
  fs.writeFileSync(path.join(distDir, 'SHA256SUMS.txt'), `${digest}  ${archiveName}\n`);

  const server = http.createServer((req, res) => {
    const rel = path.basename(String(req.url || '').split('?')[0]);
    const file = path.join(distDir, rel);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200);
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const rcNames = process.platform === 'darwin' ? ['.zshrc', '.zprofile'] : ['.bashrc', '.profile'];

  const runInstaller = async ({ home, prefix, extraArgs = [], extraEnv = {} }) => {
    try {
      const { stdout, stderr } = await execFileAsync('/bin/sh', [INSTALL_SH, '--prefix', prefix, '--version', ver, ...extraArgs], {
        env: {
          PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
          HOME: home,
          TMPDIR: root,
          TEHARNESS_DOWNLOAD_BASE: baseUrl,
          ...extraEnv,
        },
        encoding: 'utf8',
        timeout: 30_000,
      });
      return { status: 0, stdout, stderr };
    } catch (err) {
      return { status: err.code ?? 1, stdout: err.stdout || '', stderr: err.stderr || String(err.message || err) };
    }
  };

  // 1. First install appends PATH once to both rc files + prints 1-line source message
  const home1 = path.join(root, 'home-normal');
  const prefix1 = path.join(home1, '.local');
  fs.mkdirSync(home1, { recursive: true });
  const r1 = await runInstaller({ home: home1, prefix: prefix1 });
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stdout, /Run: source ~\//);
  const expectedLine = `export PATH="${prefix1}/bin:$PATH" # TEHarness`;
  for (const rc of rcNames) {
    const content = fs.readFileSync(path.join(home1, rc), 'utf8');
    assert.ok(content.includes(expectedLine), `${rc} should include PATH export`);
  }

  // 2. Second install is strictly idempotent (zero duplicate entries)
  const r2 = await runInstaller({ home: home1, prefix: prefix1 });
  assert.equal(r2.status, 0, r2.stderr);
  for (const rc of rcNames) {
    const content = fs.readFileSync(path.join(home1, rc), 'utf8');
    const occurrences = content.split(`${prefix1}/bin`).length - 1;
    assert.equal(occurrences, 1, `${rc} must not duplicate PATH entry on repeat install`);
  }

  // 3. --no-modify-path skips shell rc edits
  const home2 = path.join(root, 'home-nomod-flag');
  const prefix2 = path.join(home2, '.local');
  fs.mkdirSync(home2, { recursive: true });
  const r3 = await runInstaller({ home: home2, prefix: prefix2, extraArgs: ['--no-modify-path'] });
  assert.equal(r3.status, 0, r3.stderr);
  for (const rc of rcNames) {
    assert.equal(fs.existsSync(path.join(home2, rc)), false, `--no-modify-path must not create ${rc}`);
  }

  // 4. TEHARNESS_NO_MODIFY_PATH=1 skips shell rc edits
  const home3 = path.join(root, 'home-nomod-env');
  const prefix3 = path.join(home3, '.local');
  fs.mkdirSync(home3, { recursive: true });
  const r4 = await runInstaller({ home: home3, prefix: prefix3, extraEnv: { TEHARNESS_NO_MODIFY_PATH: '1' } });
  assert.equal(r4.status, 0, r4.stderr);
  for (const rc of rcNames) {
    assert.equal(fs.existsSync(path.join(home3, rc)), false, `TEHARNESS_NO_MODIFY_PATH=1 must not create ${rc}`);
  }

  // 5. Unwritable HOME creates nothing in HOME and still succeeds
  const homeRO = path.join(root, 'home-readonly');
  const prefixRO = path.join(root, 'writable-prefix');
  fs.mkdirSync(homeRO, { recursive: true });
  fs.chmodSync(homeRO, 0o555);
  t.after(() => { try { fs.chmodSync(homeRO, 0o755); } catch {} });
  const r5 = await runInstaller({ home: homeRO, prefix: prefixRO });
  assert.equal(r5.status, 0, r5.stderr);
  for (const rc of rcNames) {
    assert.equal(fs.existsSync(path.join(homeRO, rc)), false, `unwritable HOME must not create ${rc}`);
  }

  // 6. Unsafe characters ($, ", `, \) in --prefix refuse rc-file append and fall back safely to manual hint
  const homeUnsafe = path.join(root, 'home-unsafe-prefix');
  const prefixUnsafe = path.join(root, 'bad$prefix');
  fs.mkdirSync(homeUnsafe, { recursive: true });
  const r6 = await runInstaller({ home: homeUnsafe, prefix: prefixUnsafe });
  assert.equal(r6.status, 0, r6.stderr);
  assert.match(r6.stdout, /Add to PATH:/);
  for (const rc of rcNames) {
    assert.equal(fs.existsSync(path.join(homeUnsafe, rc)), false, `unsafe BIN_DIR must not modify ${rc}`);
  }
});
