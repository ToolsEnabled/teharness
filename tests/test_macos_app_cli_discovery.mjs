// macOS desktop app-bundle & non-login-shell CLI auto-discovery + execution resolution
// for codex, agy (Antigravity), claude, grok, and gemini.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildDriverLaunchSpec } from '../server/lib/engine-drivers.mjs';
import {
  isMacosCliFallbackCommand,
  macosCliFallbackCandidates,
  resolveLocalCommand,
  spawnLocalCommand,
} from '../server/lib/local-command.mjs';
import {
  detectCliOnPath,
  invalidateCliPathCache,
  refreshCliPathCacheAsync,
} from '../server/lib/telogins-local.mjs';

const require = createRequire(import.meta.url);
const fleetDiscovery = require('../server/vendor/fleet/runtime/src/lib/agents/discovery.js');
const fleetCodexProcess = require('../server/vendor/fleet/runtime/src/lib/agent-engine/codex-process.js');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeExecutable(filePath, content = '#!/bin/sh\necho 1.0.0\n') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

test('darwin codex: discovers /Applications and ~/Applications Codex.app + user/brew fallbacks and resolves driver/spawn', async (t) => {
  invalidateCliPathCache();
  const root = makeTempDir(t, 'th-mac-codex-');
  const sysApps = path.join(root, 'Applications');
  const emptySysApps = path.join(root, 'EmptyApplications');
  const brewBin = path.join(root, 'opt-homebrew-bin');
  const userHome = path.join(root, 'home-user');
  fs.mkdirSync(emptySysApps, { recursive: true });

  const sysBin = makeExecutable(path.join(sysApps, 'Codex.app', 'Contents', 'Resources', 'codex'));
  const userBin = makeExecutable(path.join(userHome, 'Applications', 'Codex.app', 'Contents', 'Resources', 'codex'));
  const brewCodex = makeExecutable(path.join(brewBin, 'codex'));

  const env = { PATH: '', HOME: userHome };
  const optsSys = { platform: 'darwin', applicationsDirs: [sysApps], systemBinDirs: [brewBin] };

  // /Applications/Codex.app wins over ~/Applications/Codex.app and /opt/homebrew/bin
  assert.deepEqual(resolveLocalCommand('codex', env, optsSys), { executable: sysBin, prefix: [] });
  assert.equal(isMacosCliFallbackCommand(sysBin, 'codex', env, optsSys), true);
  assert.equal(detectCliOnPath('codex', { env, ...optsSys }).installed, true);
  assert.equal(detectCliOnPath('codex', { env, ...optsSys }).location, sysBin);
  assert.equal(buildDriverLaunchSpec('codex', { env, cwd: root, ...optsSys }).command, sysBin);

  // Async refresh populates identical launch entry
  invalidateCliPathCache();
  const refreshed = await refreshCliPathCacheAsync({ bins: ['codex'], env, ...optsSys });
  assert.equal(refreshed.results.codex.installed, true);
  assert.equal(refreshed.results.codex.location, sysBin);
  assert.deepEqual(refreshed.launches.get('codex'), { executable: sysBin, prefix: [] });

  // ~/Applications/Codex.app wins over brew when /Applications has no Codex.app
  const optsUser = { platform: 'darwin', applicationsDirs: [emptySysApps], systemBinDirs: [brewBin] };
  assert.deepEqual(resolveLocalCommand('codex', env, optsUser), { executable: userBin, prefix: [] });
  assert.equal(buildDriverLaunchSpec('codex', { env, cwd: root, ...optsUser }).command, userBin);

  // Brew fallback works when neither Codex.app exists
  const cleanHome = path.join(root, 'home-clean');
  fs.mkdirSync(cleanHome, { recursive: true });
  assert.deepEqual(resolveLocalCommand('codex', { PATH: '', HOME: cleanHome }, optsUser), { executable: brewCodex, prefix: [] });
  assert.equal(buildDriverLaunchSpec('codex', { env: { PATH: '', HOME: cleanHome }, cwd: root, ...optsUser }).command, brewCodex);
});

test('darwin agy: discovers Antigravity.app variants and ~/.antigravity fallbacks for detection and launch', async (t) => {
  invalidateCliPathCache();
  const root = makeTempDir(t, 'th-mac-agy-');
  const sysApps = path.join(root, 'Applications');
  const emptyApps = path.join(root, 'EmptyApps');
  const emptyBins = path.join(root, 'EmptyBins');
  const homeA = path.join(root, 'home-a');
  const homeB = path.join(root, 'home-b');
  fs.mkdirSync(emptyApps, { recursive: true });
  fs.mkdirSync(emptyBins, { recursive: true });

  // 1. /Applications/Antigravity.app/Contents/Resources/app/bin/agy
  const agyAppBin = makeExecutable(path.join(sysApps, 'Antigravity.app', 'Contents', 'Resources', 'app', 'bin', 'agy'));
  const optsSys = { platform: 'darwin', applicationsDirs: [sysApps], systemBinDirs: [emptyBins] };
  const envA = { PATH: '', HOME: homeA };
  assert.equal(detectCliOnPath('agy', { env: envA, ...optsSys }).location, agyAppBin);
  assert.equal(buildDriverLaunchSpec('antigravity', { env: envA, cwd: root, ...optsSys }).command, agyAppBin);

  // TEHARNESS_AGY_BIN still overrides auto-discovery
  assert.equal(
    buildDriverLaunchSpec('antigravity', { env: { ...envA, TEHARNESS_AGY_BIN: '/override/agy' }, cwd: root, ...optsSys }).command,
    '/override/agy',
  );

  // 2. ~/Applications/Antigravity.app/Contents/Resources/app/bin/antigravity fallback
  const userAntigravBin = makeExecutable(path.join(homeA, 'Applications', 'Antigravity.app', 'Contents', 'Resources', 'app', 'bin', 'antigravity'));
  const optsUserOnly = { platform: 'darwin', applicationsDirs: [emptyApps], systemBinDirs: [emptyBins] };
  assert.equal(detectCliOnPath('agy', { env: envA, ...optsUserOnly }).location, userAntigravBin);
  assert.equal(buildDriverLaunchSpec('antigravity', { env: envA, cwd: root, ...optsUserOnly }).command, userAntigravBin);

  // 3. ~/.antigravity/antigravity/bin/agy and ~/.antigravity/bin/agy
  const dotNested = makeExecutable(path.join(homeB, '.antigravity', 'antigravity', 'bin', 'agy'));
  const dotFlat = makeExecutable(path.join(homeB, '.antigravity', 'bin', 'agy'));
  const envB = { PATH: '', HOME: homeB };
  assert.equal(resolveLocalCommand('agy', envB, optsUserOnly)?.executable, dotNested);
  fs.rmSync(dotNested);
  invalidateCliPathCache();
  assert.equal(resolveLocalCommand('agy', envB, optsUserOnly)?.executable, dotFlat);
  assert.equal(buildDriverLaunchSpec('antigravity', { env: envB, cwd: root, ...optsUserOnly }).command, dotFlat);

  // Async cache refresh finds agy too
  const refreshed = await refreshCliPathCacheAsync({ bins: ['agy'], env: envB, ...optsUserOnly });
  assert.equal(refreshed.results.agy.installed, true);
  assert.equal(refreshed.launches.get('agy')?.executable, dotFlat);
});

test('darwin claude, grok, and gemini: discovers ~/.claude/local, ~/.local/bin, npm-global, bun, and Homebrew dirs', (t) => {
  invalidateCliPathCache();
  const root = makeTempDir(t, 'th-mac-multi-');
  const emptyApps = path.join(root, 'EmptyApps');
  const brewDir = path.join(root, 'opt-homebrew-bin');
  const usrLocalDir = path.join(root, 'usr-local-bin');
  const home = path.join(root, 'home-dev');
  fs.mkdirSync(emptyApps, { recursive: true });

  const claudeLocal = makeExecutable(path.join(home, '.claude', 'local', 'claude'));
  const claudeDotLocal = makeExecutable(path.join(home, '.local', 'bin', 'claude'));
  const grokNpm = makeExecutable(path.join(home, '.npm-global', 'bin', 'grok'));
  const grokBrew = makeExecutable(path.join(brewDir, 'grok'));
  const geminiBun = makeExecutable(path.join(home, '.bun', 'bin', 'gemini'));

  const env = { PATH: '', HOME: home };
  const opts = { platform: 'darwin', applicationsDirs: [emptyApps], systemBinDirs: [brewDir, usrLocalDir] };

  // claude: ~/.claude/local/claude wins over ~/.local/bin/claude
  assert.equal(detectCliOnPath('claude', { env, ...opts }).location, claudeLocal);
  assert.equal(buildDriverLaunchSpec('claude', { env, cwd: root, ...opts }).command, claudeLocal);
  fs.rmSync(claudeLocal);
  invalidateCliPathCache();
  assert.equal(detectCliOnPath('claude', { env, ...opts }).location, claudeDotLocal);
  assert.equal(buildDriverLaunchSpec('claude', { env, cwd: root, ...opts }).command, claudeDotLocal);

  // grok: ~/.npm-global/bin/grok wins over /opt/homebrew/bin/grok; falls back to Homebrew cleanly
  assert.equal(detectCliOnPath('grok', { env, ...opts }).location, grokNpm);
  assert.equal(buildDriverLaunchSpec('grok', { env, cwd: root, ...opts }).command, grokNpm);
  fs.rmSync(grokNpm);
  invalidateCliPathCache();
  assert.equal(detectCliOnPath('grok', { env, ...opts }).location, grokBrew);
  assert.equal(buildDriverLaunchSpec('grok', { env, cwd: root, ...opts }).command, grokBrew);

  // gemini: ~/.bun/bin/gemini discovered
  assert.equal(detectCliOnPath('gemini', { env, ...opts }).location, geminiBun);

  // spawnLocalCommand resolves all 4 CLIs to full paths on darwin
  const spawned = [];
  const fakeSpawn = (cmd, args) => { spawned.push({ cmd, args }); return { pid: 1 }; };
  spawnLocalCommand('claude', ['--version'], { env, ...opts }, fakeSpawn);
  spawnLocalCommand('grok', ['--version'], { env, ...opts }, fakeSpawn);
  assert.deepEqual(spawned, [
    { cmd: claudeDotLocal, args: ['--version'] },
    { cmd: grokBrew, args: ['--version'] },
  ]);
});

test('PATH wins over all fallbacks, bare-PATH without HOME stays hermetic, and non-darwin never probes macOS paths', (t) => {
  invalidateCliPathCache();
  const root = makeTempDir(t, 'th-mac-prec-');
  const sysApps = path.join(root, 'Applications');
  const brewDir = path.join(root, 'opt-homebrew-bin');
  const pathDir = path.join(root, 'custom-path');
  const home = path.join(root, 'home');

  makeExecutable(path.join(sysApps, 'Codex.app', 'Contents', 'Resources', 'codex'));
  makeExecutable(path.join(sysApps, 'Antigravity.app', 'Contents', 'Resources', 'app', 'bin', 'agy'));
  makeExecutable(path.join(home, '.claude', 'local', 'claude'));
  makeExecutable(path.join(brewDir, 'grok'));

  const pathCodex = makeExecutable(path.join(pathDir, 'codex'));
  const pathAgy = makeExecutable(path.join(pathDir, 'agy'));
  const pathClaude = makeExecutable(path.join(pathDir, 'claude'));
  const pathGrok = makeExecutable(path.join(pathDir, 'grok'));

  const envWithPath = { PATH: pathDir, HOME: home };
  const darwinOpts = { platform: 'darwin', applicationsDirs: [sysApps], systemBinDirs: [brewDir] };

  // PATH wins for every single CLI in detection AND keeps bare command in buildDriverLaunchSpec
  assert.equal(detectCliOnPath('codex', { env: envWithPath, ...darwinOpts }).location, pathCodex);
  assert.equal(detectCliOnPath('agy', { env: envWithPath, ...darwinOpts }).location, pathAgy);
  assert.equal(detectCliOnPath('claude', { env: envWithPath, ...darwinOpts }).location, pathClaude);
  assert.equal(detectCliOnPath('grok', { env: envWithPath, ...darwinOpts }).location, pathGrok);
  assert.equal(buildDriverLaunchSpec('codex', { env: envWithPath, cwd: root, ...darwinOpts }).command, 'codex');
  assert.equal(buildDriverLaunchSpec('antigravity', { env: envWithPath, cwd: root, ...darwinOpts }).command, 'agy');
  assert.equal(buildDriverLaunchSpec('claude', { env: envWithPath, cwd: root, ...darwinOpts }).command, 'claude');
  assert.equal(buildDriverLaunchSpec('grok', { env: envWithPath, cwd: root, ...darwinOpts }).command, 'grok');

  // Bare-PATH test env without HOME & without explicit test dirs returns 0 candidates (hermetic on real macOS!)
  for (const bin of ['codex', 'agy', 'claude', 'grok', 'gemini']) {
    assert.equal(macosCliFallbackCandidates(bin, { PATH: '' }, { platform: 'darwin' }).length, 0);
    assert.equal(detectCliOnPath(bin, { env: { PATH: '' }, platform: 'darwin' }).installed, false);
  }

  // Non-darwin platforms NEVER probe macOS .app bundle fallbacks
  const envEmpty = { PATH: '', HOME: home };
  const cleanHomeNoLinuxBins = path.join(root, 'home-no-linux-bins');
  const emptyLinuxBins = path.join(root, 'empty-linux-bins');
  fs.mkdirSync(cleanHomeNoLinuxBins, { recursive: true });
  fs.mkdirSync(emptyLinuxBins, { recursive: true });
  for (const plat of ['linux', 'win32']) {
    for (const bin of ['codex', 'agy', 'claude', 'grok']) {
      assert.equal(macosCliFallbackCandidates(bin, envEmpty, { platform: plat, applicationsDirs: [sysApps], systemBinDirs: [brewDir] }).length, 0);
      assert.equal(detectCliOnPath(bin, {
        env: { PATH: '', HOME: cleanHomeNoLinuxBins },
        platform: plat,
        applicationsDirs: [sysApps],
        systemBinDirs: [emptyLinuxBins],
        optDirs: [emptyLinuxBins],
        usrShareDirs: [emptyLinuxBins],
      }).installed, false);
    }
  }

  // Remote SSH launch never leaks local macOS path
  const specRemote = buildDriverLaunchSpec('codex', {
    env: envEmpty,
    cwd: '/srv/work',
    remote: { sshTarget: 'example-host' },
    ...darwinOpts,
  });
  assert.ok(specRemote.remote);
  assert.match(specRemote.args.join(' '), /\x27codex\x27/);
  assert.ok(!specRemote.args.join(' ').includes(sysApps));
});

test('security & fleet parity: rejects non-exec/dir/escaping-bundle-symlink, allows Homebrew symlinks, and matches Fleet runtime', (t) => {
  invalidateCliPathCache();
  const root = makeTempDir(t, 'th-mac-sec-');
  const outsideBin = makeExecutable(path.join(root, 'outside-evil'));
  const emptyBins = path.join(root, 'empty-bins');
  fs.mkdirSync(emptyBins, { recursive: true });

  // Non-executable file & directory rejected
  const badApps = path.join(root, 'BadApps');
  const nonExec = path.join(badApps, 'Codex.app', 'Contents', 'Resources', 'codex');
  fs.mkdirSync(path.dirname(nonExec), { recursive: true });
  fs.writeFileSync(nonExec, 'plain', { mode: 0o644 });
  fs.chmodSync(nonExec, 0o644);
  fs.mkdirSync(path.join(badApps, 'Antigravity.app', 'Contents', 'Resources', 'app', 'bin', 'agy'), { recursive: true });
  assert.equal(resolveLocalCommand('codex', { PATH: '' }, { platform: 'darwin', applicationsDirs: [badApps], systemBinDirs: [emptyBins] }), null);
  assert.equal(resolveLocalCommand('agy', { PATH: '' }, { platform: 'darwin', applicationsDirs: [badApps], systemBinDirs: [emptyBins] }), null);

  // Symlink escaping *.app/Contents/ rejected for BOTH Codex.app and Antigravity.app
  const escApps = path.join(root, 'EscapeApps');
  const escCodex = path.join(escApps, 'Codex.app', 'Contents', 'Resources', 'codex');
  const escAgy = path.join(escApps, 'Antigravity.app', 'Contents', 'Resources', 'app', 'bin', 'agy');
  fs.mkdirSync(path.dirname(escCodex), { recursive: true });
  fs.mkdirSync(path.dirname(escAgy), { recursive: true });
  fs.symlinkSync(outsideBin, escCodex);
  fs.symlinkSync(outsideBin, escAgy);
  const escOpts = { platform: 'darwin', applicationsDirs: [escApps], systemBinDirs: [emptyBins] };
  assert.equal(resolveLocalCommand('codex', { PATH: '' }, escOpts), null);
  assert.equal(resolveLocalCommand('agy', { PATH: '' }, escOpts), null);
  assert.equal(fleetDiscovery.findOnPath('codex', { PATH: '' }, escOpts), null);
  assert.equal(fleetDiscovery.findOnPath('agy', { PATH: '' }, escOpts), null);
  assert.deepEqual(fleetCodexProcess.resolveInvocation('codex', ['app-server'], { PATH: '' }, escOpts), { command: 'codex', args: ['app-server'] });

  // Homebrew-style Cellar symlink inside systemBinDirs IS allowed, and Fleet runtime matches!
  const cellarTarget = makeExecutable(path.join(root, 'Cellar', 'grok', '1.0', 'bin', 'grok'));
  const brewDir = path.join(root, 'opt-homebrew-bin');
  fs.mkdirSync(brewDir, { recursive: true });
  const brewLink = path.join(brewDir, 'grok');
  fs.symlinkSync(cellarTarget, brewLink);
  const okApps = path.join(root, 'OkApps');
  const okCodex = makeExecutable(path.join(okApps, 'Codex.app', 'Contents', 'Resources', 'codex'));
  const okAgy = makeExecutable(path.join(okApps, 'Antigravity.app', 'Contents', 'Resources', 'app', 'bin', 'agy'));
  const okOpts = { platform: 'darwin', applicationsDirs: [okApps], systemBinDirs: [brewDir] };

  assert.equal(resolveLocalCommand('grok', { PATH: '' }, okOpts)?.executable, brewLink);
  assert.equal(fleetDiscovery.findOnPath('grok', { PATH: '' }, okOpts), brewLink);
  assert.equal(fleetDiscovery.findOnPath('codex', { PATH: '' }, okOpts), okCodex);
  assert.equal(fleetDiscovery.findOnPath('agy', { PATH: '' }, okOpts), okAgy);
  assert.deepEqual(
    fleetCodexProcess.resolveInvocation('codex', ['app-server'], { PATH: '' }, okOpts),
    { command: okCodex, args: ['app-server'] },
  );
});
