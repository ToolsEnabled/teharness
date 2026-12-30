import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  clearConnectServiceConfig,
  connectLaunchdLabel,
  connectLaunchdPlistPath,
  connectLaunchdPlistText,
  connectServiceArgs,
  connectServiceLayout,
  connectServiceState,
  connectSystemdUnitText,
  connectWindowsTaskName,
  connectWindowsTaskScript,
  installConnectService,
  readConnectServiceConfig,
  runConnectCommand,
  startConnectService,
  stopConnectService,
  uninstallConnectService,
  writeConnectServiceConfig,
} from '../bin/connect-command.mjs';
import { systemdQuote } from '../server/lib/connect-net-client.mjs';
import { ensureIdentity, readGrant } from '../server/lib/connect-pairing.mjs';
import {
  createConnectHubProxy,
  formatConnectHubUnavailableMessage,
  openRemoteHubTransport,
  readRemoteHubConfig,
} from '../server/lib/remote-tui.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INSTALL_SH = path.join(REPO_ROOT, 'packaging', 'install.sh');
const INSTALL_PS1 = path.join(REPO_ROOT, 'packaging', 'install.ps1');

function makeStream() {
  let buf = '';
  return {
    write(chunk) { buf += String(chunk); return true; },
    on() {},
    text() { return buf; },
  };
}

function makeTempDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const FAKE_DEVICE_TOKEN = 'dt_' + 'b'.repeat(48);

function seedGrant(connectDir, { origin = 'https://toolsenabled.ai', name = 'test-box' } = {}) {
  fs.mkdirSync(connectDir, process.platform !== 'win32' ? { recursive: true, mode: 0o700 } : { recursive: true });
  const id = ensureIdentity({ stateDir: connectDir, name });
  fs.writeFileSync(path.join(connectDir, 'device.json'), JSON.stringify({
    deviceToken: FAKE_DEVICE_TOKEN,
    origin,
    pairId: 'pair-' + '1'.repeat(32),
    deviceId: id.deviceId,
    account: 'tester@example.com',
    name,
    claimedAtMs: Date.now(),
  }, null, 2), process.platform !== 'win32' ? { mode: 0o600 } : undefined);
}

function makeDummyDaemonScript(dir) {
  const script = path.join(dir, 'dummy-connect-daemon.mjs');
  fs.writeFileSync(script, 'const t = setInterval(() => {}, 5000); process.on("SIGTERM", () => { clearInterval(t); process.exit(0); });\n');
  return script;
}

function noSystemdCmd() {
  return { status: 1, stdout: '', stderr: 'no user systemd in test' };
}

// ------------------------------------------------------------------------------------------------
// Fix #3: Cross-platform Connect background service definitions, isolation, and lifecycle
// ------------------------------------------------------------------------------------------------

test('#3: connectServiceLayout isolates custom stateDir and builds clean service definitions across Linux/macOS/Windows', (t) => {
  const root = makeTempDir(t, 'v041-connect-layout-');
  const fakeHome = path.join(root, 'home');
  const env = { HOME: fakeHome, LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local'), PATH: '/opt/homebrew/bin:/usr/bin:/bin' };

  const defaultLinux = connectServiceLayout({
    stateDir: path.join(fakeHome, '.local', 'share', 'tesi-connect'),
    env,
    platform: 'linux',
    nodeBin: '/usr/local/bin/node',
    cliScript: '/opt/teharness/bin/teharness.mjs',
  });
  assert.equal(defaultLinux.custom, false);
  assert.equal(defaultLinux.serviceId, 'teharness-connect');
  assert.deepEqual(connectServiceArgs(defaultLinux), ['/opt/teharness/bin/teharness.mjs', 'connect', '--service-run']);

  const customA = connectServiceLayout({
    stateDir: path.join(root, 'state A $x%y'),
    env,
    platform: 'linux',
    nodeBin: '/home/user/dir with space/$n%p/node',
    cliScript: '/opt/teharness/bin/teharness.mjs',
  });
  const customB = connectServiceLayout({
    stateDir: path.join(root, 'state B'),
    env,
    platform: 'linux',
  });
  assert.equal(customA.custom, true);
  assert.notEqual(customA.serviceId, customB.serviceId);
  assert.notEqual(customA.serviceId, defaultLinux.serviceId);
  assert.ok(connectServiceArgs(customA).includes('--state-dir'));
  assert.ok(connectServiceArgs(customA).includes(customA.stateDir));

  // systemd unit quoting + hardening directives
  const unit = connectSystemdUnitText(customA);
  assert.ok(unit.includes(systemdQuote(customA.nodeBin)), 'systemd unit must quote node path via systemdQuote');
  assert.ok(unit.includes(systemdQuote(customA.stateDir)), 'systemd unit must quote custom stateDir via systemdQuote');
  assert.match(unit, /Restart=always/);
  assert.match(unit, /NoNewPrivileges=yes/);
  assert.match(unit, /UMask=0077/);
  assert.match(unit, /WantedBy=default\.target/);

  // macOS LaunchAgent plist XML escaping + PATH preservation
  const macLayout = connectServiceLayout({
    stateDir: path.join(root, 'mac&state'),
    env,
    platform: 'darwin',
    nodeBin: '/opt/homebrew/a&b/node',
    cliScript: '/opt/teharness/app/bin/teharness.mjs',
  });
  const plist = connectLaunchdPlistText(macLayout, { env });
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/);
  assert.match(plist, /a&amp;b\/node/);
  assert.match(plist, /mac&amp;state/);
  assert.match(plist, /<key>EnvironmentVariables<\/key>/);
  assert.ok(connectLaunchdPlistPath(macLayout, env).endsWith(`${connectLaunchdLabel(macLayout)}.plist`));

  // Windows Scheduled Task name + PowerShell script safety (env vars only, never kills unrelated node.exe)
  const winDefault = connectServiceLayout({
    stateDir: path.join(fakeHome, 'AppData', 'Local', ['TE', 'SI'].join(''), 'Connect', 'state'),
    env,
    platform: 'win32',
  });
  const winCustom = connectServiceLayout({
    stateDir: path.join(root, 'win-custom'),
    env,
    platform: 'win32',
  });
  assert.equal(connectWindowsTaskName(winDefault), 'TEHarness Connect');
  assert.match(connectWindowsTaskName(winCustom), /^TEHarness Connect [0-9a-f]{10}$/);

  const psInstall = connectWindowsTaskScript('install');
  assert.match(psInstall, /\$env:TEHC_TASK/);
  assert.match(psInstall, /\$env:TEHC_EXE/);
  assert.match(psInstall, /\$env:TEHC_ARGS/);
  assert.match(psInstall, /-Hidden/);
  assert.match(psInstall, /-AtLogOn/);

  const psRemove = connectWindowsTaskScript('remove');
  assert.match(psRemove, /Unregister-ScheduledTask/);
  assert.doesNotMatch(psRemove, /Stop-Process/, 'Windows task remove must NEVER kill unrelated node.exe processes');
  assert.match(connectWindowsTaskScript('stop'), /Stop-ScheduledTask/);
  assert.match(connectWindowsTaskScript('start'), /Start-ScheduledTask/);
  assert.match(connectWindowsTaskScript('query'), /Write-Output 'absent'/);
});

test('#3: mocked systemd, launchd, and Windows Task Scheduler service install/start/stop/status/uninstall lifecycles', (t) => {
  const root = makeTempDir(t, 'v041-connect-os-svcs-');

  // 1. Linux systemd
  {
    const stateDir = path.join(root, 'linux-state');
    const layout = connectServiceLayout({ stateDir, env: { HOME: root }, platform: 'linux' });
    const calls = [];
    let state = { loaded: false, active: false, enabled: false };
    const runCmd = (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === 'systemctl' && args[1] === 'show-environment') return { status: 0, stdout: '', stderr: '' };
      if (cmd === 'systemctl' && args[1] === 'show') {
        if (args.includes('FragmentPath')) return { status: 0, stdout: state.loaded ? `${layout.unitFile}\n` : '\n', stderr: '' };
        if (args.includes('LoadState')) return { status: 0, stdout: state.loaded ? 'loaded\n' : 'not-found\n', stderr: '' };
        return {
          status: 0,
          stdout: `${state.loaded ? 'loaded' : 'not-found'}\n${state.active ? 'active' : 'inactive'}\n${state.enabled ? 'enabled' : 'disabled'}\n`,
          stderr: '',
        };
      }
      if (cmd === 'systemctl' && args[1] === 'link') { state.loaded = true; return { status: 0, stdout: '', stderr: '' }; }
      if (cmd === 'systemctl' && args[1] === 'enable') { state.enabled = true; return { status: 0, stdout: '', stderr: '' }; }
      if (cmd === 'systemctl' && (args[1] === 'restart' || args[1] === 'start')) { state.active = true; return { status: 0, stdout: '', stderr: '' }; }
      if (cmd === 'systemctl' && args[1] === 'stop') { state.active = false; return { status: 0, stdout: '', stderr: '' }; }
      if (cmd === 'systemctl' && args[1] === 'disable') { state = { loaded: false, active: false, enabled: false }; return { status: 0, stdout: '', stderr: '' }; }
      if (cmd === 'systemctl' && args[1] === 'reset-failed') return { status: 0, stdout: '', stderr: '' };
      if (cmd === 'loginctl') return { status: 0, stdout: 'yes\n', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    };

    const inst = installConnectService(layout, { env: { HOME: root }, runCmd });
    assert.equal(inst.kind, 'systemd');
    assert.ok(fs.existsSync(layout.unitFile), 'systemd unit file written');
    assert.equal(connectServiceState(layout, { env: { HOME: root }, runCmd }).active, true);

    stopConnectService(layout, { env: { HOME: root }, runCmd });
    assert.equal(connectServiceState(layout, { env: { HOME: root }, runCmd }).active, false);
    assert.equal(connectServiceState(layout, { env: { HOME: root }, runCmd }).installed, true);

    startConnectService(layout, { env: { HOME: root }, runCmd });
    assert.equal(connectServiceState(layout, { env: { HOME: root }, runCmd }).active, true);

    uninstallConnectService(layout, { env: { HOME: root }, runCmd });
    assert.equal(fs.existsSync(layout.unitFile), false, 'systemd unit file removed on uninstall');
    assert.equal(connectServiceState(layout, { env: { HOME: root }, runCmd }).installed, false);
    assert.ok(calls.some((c) => c[0] === 'systemctl' && c[2] === 'link'));
  }

  // 2. macOS launchd
  {
    const macHome = path.join(root, 'mac-home');
    const stateDir = path.join(root, 'mac-state');
    const env = { HOME: macHome, PATH: '/usr/bin:/bin' };
    const layout = connectServiceLayout({ stateDir, env, platform: 'darwin' });
    let loaded = false;
    const runCmd = (cmd, args) => {
      assert.equal(cmd, 'launchctl');
      if (args[0] === 'bootout') { loaded = false; return { status: 0, stdout: '', stderr: '' }; }
      if (args[0] === 'bootstrap') { loaded = true; return { status: 0, stdout: '', stderr: '' }; }
      if (args[0] === 'print') return { status: loaded ? 0 : 113, stdout: '', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    };

    const inst = installConnectService(layout, { env, runCmd });
    assert.equal(inst.kind, 'launchd');
    const plistPath = connectLaunchdPlistPath(layout, env);
    assert.ok(fs.existsSync(plistPath), 'LaunchAgent plist created');
    assert.equal(connectServiceState(layout, { env, runCmd }).active, true);

    stopConnectService(layout, { env, runCmd });
    assert.equal(connectServiceState(layout, { env, runCmd }).active, false);
    assert.equal(fs.existsSync(plistPath), true, 'stop leaves LaunchAgent plist on disk');

    startConnectService(layout, { env, runCmd });
    assert.equal(connectServiceState(layout, { env, runCmd }).active, true);

    uninstallConnectService(layout, { env, runCmd });
    assert.equal(fs.existsSync(plistPath), false, 'uninstall removes LaunchAgent plist');
  }

  // 3. Windows Scheduled Task
  {
    const stateDir = path.join(root, 'win-state');
    const env = { HOME: root, LOCALAPPDATA: path.join(root, 'LocalAppData') };
    const layout = connectServiceLayout({ stateDir, env, platform: 'win32' });
    let taskState = 'absent';
    const seenEnvs = [];
    const runCmd = (cmd, args, opts) => {
      assert.equal(cmd, 'powershell.exe');
      assert.ok(args.includes('-EncodedCommand'));
      const decoded = Buffer.from(args[args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');
      seenEnvs.push(opts?.env || {});
      if (decoded.includes('Register-ScheduledTask')) { taskState = 'Running'; return { status: 0, stdout: '', stderr: '' }; }
      if (decoded.includes('Unregister-ScheduledTask')) { taskState = 'absent'; return { status: 0, stdout: '', stderr: '' }; }
      if (decoded.includes('Stop-ScheduledTask')) { if (taskState !== 'absent') taskState = 'Ready'; return { status: 0, stdout: '', stderr: '' }; }
      if (decoded.includes('Start-ScheduledTask')) { taskState = 'Running'; return { status: 0, stdout: '', stderr: '' }; }
      return { status: 0, stdout: `${taskState}\n`, stderr: '' };
    };

    const inst = installConnectService(layout, { env, runCmd });
    assert.equal(inst.kind, 'task');
    assert.ok(seenEnvs[0].TEHC_ARGS.includes('--service-run'));
    assert.equal(connectServiceState(layout, { env, runCmd }).active, true);

    stopConnectService(layout, { env, runCmd });
    const afterStop = connectServiceState(layout, { env, runCmd });
    assert.equal(afterStop.installed, true);
    assert.equal(afterStop.active, false);

    startConnectService(layout, { env, runCmd });
    assert.equal(connectServiceState(layout, { env, runCmd }).active, true);

    uninstallConnectService(layout, { env, runCmd });
    assert.equal(connectServiceState(layout, { env, runCmd }).installed, false);
  }
});

test('#3: --background and `connect service` manage a real detached daemon and persist --allow-work --folder across restarts', async (t) => {
  const root = makeTempDir(t, 'v041-connect-bg-real-');
  const connectDir = path.join(root, 'connect-state');
  const harnessDir = path.join(root, 'harness-state');
  const workDir = path.join(root, 'work-folder');
  fs.mkdirSync(harnessDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  const statusServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'connected', account: 'tester@example.com', name: 'test-box' }));
  });
  await new Promise((resolve) => statusServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { statusServer.closeAllConnections?.(); statusServer.close(resolve); }));
  const localOrigin = `http://127.0.0.1:${statusServer.address().port}`;
  seedGrant(connectDir, { origin: localOrigin });
  const dummyScript = makeDummyDaemonScript(root);

  const env = { ...process.env, TEHARNESS_STATE_DIR: harnessDir, TEHARNESS_CONNECT_STATE_DIR: connectDir, TEHARNESS_CONNECT_ORIGIN: localOrigin };
  const layout = connectServiceLayout({ stateDir: connectDir, env, platform: 'linux', cliScript: dummyScript });
  t.after(() => { try { uninstallConnectService(layout, { env, runCmd: noSystemdCmd }); } catch {} });

  // 1. Install + start via `teharness connect --background --allow-work --folder <dir>`
  const outBg = makeStream();
  const errBg = makeStream();
  const bgCode = await runConnectCommand(['--background', '--allow-work', '--folder', workDir], {
    stdout: outBg,
    stderr: errBg,
    env,
    platform: 'linux',
    cliScript: dummyScript,
    runServiceCmd: noSystemdCmd,
    probeLocalHub: async () => ({ ok: false }),
  });
  assert.equal(bgCode, 0, errBg.text());
  assert.match(outBg.text(), /Installed and started background Connect service/i);
  assert.match(outBg.text(), /Work execution: allowed in /);
  assert.equal(readRemoteHubConfig(connectDir), null, '--background must NEVER auto-write remote-hub.json');
  assert.equal(readRemoteHubConfig(harnessDir), null, '--background must NEVER auto-write remote-hub.json in harness state');

  // Verify persisted connect-service.json permissions and fields
  const savedCfg = readConnectServiceConfig(connectDir);
  assert.equal(savedCfg?.allowWork, true);
  assert.equal(savedCfg?.folder, workDir);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(layout.configFile).mode & 0o777, 0o600);
  }

  // 2. `connect service status --json` reports running + workConfig without leaking deviceToken
  const outSt = makeStream();
  const stCode = await runConnectCommand(['service', 'status', '--json'], {
    stdout: outSt,
    stderr: makeStream(),
    env,
    platform: 'linux',
    cliScript: dummyScript,
    runServiceCmd: noSystemdCmd,
  });
  assert.equal(stCode, 0);
  assert.equal(outSt.text().includes(FAKE_DEVICE_TOKEN), false, 'service status must never leak deviceToken');
  const stJson = JSON.parse(outSt.text());
  assert.equal(stJson.service.active, true);
  assert.equal(stJson.workConfig.allowWork, true);
  assert.equal(stJson.workConfig.folder, workDir);

  // 3. `connect --status --json` also reports background service and saved workConfig cleanly
  const outTopSt = makeStream();
  const topStCode = await runConnectCommand(['--status', '--json'], {
    stdout: outTopSt,
    stderr: makeStream(),
    env,
    platform: 'linux',
    cliScript: dummyScript,
    runServiceCmd: noSystemdCmd,
  });
  assert.equal(topStCode, 0);
  assert.equal(outTopSt.text().includes(FAKE_DEVICE_TOKEN), false);
  const topJson = JSON.parse(outTopSt.text());
  assert.equal(topJson.service?.active, true);
  assert.equal(topJson.workConfig?.allowWork, true);
  assert.equal(topJson.workConfig?.folder, workDir);

  // 4. `connect service stop` stops daemon while preserving saved connect-service.json
  const outStop = makeStream();
  assert.equal(await runConnectCommand(['service', 'stop'], {
    stdout: outStop,
    stderr: makeStream(),
    env,
    platform: 'linux',
    cliScript: dummyScript,
    runServiceCmd: noSystemdCmd,
  }), 0);
  const afterStopCode = await runConnectCommand(['service', 'status', '--json'], {
    stdout: makeStream(),
    stderr: makeStream(),
    env,
    platform: 'linux',
    cliScript: dummyScript,
    runServiceCmd: noSystemdCmd,
  });
  assert.equal(afterStopCode, 1, 'stopped service status must return exit code 1');
  assert.equal(readConnectServiceConfig(connectDir)?.folder, workDir, 'stop must preserve saved work config');

  // 5. `connect service start` (no work flags) restarts daemon and keeps saved work access enabled!
  const outStart = makeStream();
  assert.equal(await runConnectCommand(['service', 'start'], {
    stdout: outStart,
    stderr: makeStream(),
    env,
    platform: 'linux',
    cliScript: dummyScript,
    runServiceCmd: noSystemdCmd,
  }), 0);
  assert.match(outStart.text(), new RegExp(workDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(connectServiceState(layout, { env, runCmd: noSystemdCmd }).active, true);

  // 6. `--background --no-allow-work` turns work off and prints the 1-line tip
  const outNoWork = makeStream();
  assert.equal(await runConnectCommand(['--background', '--no-allow-work'], {
    stdout: outNoWork,
    stderr: makeStream(),
    env,
    platform: 'linux',
    cliScript: dummyScript,
    runServiceCmd: noSystemdCmd,
  }), 0);
  assert.equal(readConnectServiceConfig(connectDir)?.allowWork, false);
  assert.match(outNoWork.text(), /Tip:.*--allow-work --folder/);

  // 7. `connect service uninstall` cleanly stops and removes the service
  assert.equal(await runConnectCommand(['service', 'uninstall'], {
    stdout: makeStream(),
    stderr: makeStream(),
    env,
    platform: 'linux',
    cliScript: dummyScript,
    runServiceCmd: noSystemdCmd,
  }), 0);
  assert.equal(connectServiceState(layout, { env, runCmd: noSystemdCmd }).active, false);
});

test('#3: --service-run loads persisted --allow-work --folder on restart and fails closed if folder disappears', async (t) => {
  const root = makeTempDir(t, 'v041-connect-svcrun-');
  const connectDir = path.join(root, 'connect-state');
  const workDir = path.join(root, 'saved-work');
  fs.mkdirSync(workDir, { recursive: true });
  seedGrant(connectDir);
  writeConnectServiceConfig(connectDir, {
    allowWork: true,
    folder: workDir,
    origin: 'https://toolsenabled.ai',
  });

  let receivedBridgeOpts = null;
  let hostStopped = false;
  const out = makeStream();
  const err = makeStream();
  const runPromise = runConnectCommand(['--service-run', '--state-dir', connectDir], {
    stdout: out,
    stderr: err,
    createMachineBridgeImpl: (opts) => {
      receivedBridgeOpts = opts;
      return { fetch: async () => new Response('{}') };
    },
    createConnectHostImpl: () => ({
      self: { relayUrl: 'wss://relay.example/v1/rendezvous' },
      async start() { setImmediate(() => process.emit('SIGTERM')); },
      async stop() { hostStopped = true; },
    }),
  });
  const code = await runPromise;
  assert.equal(code, 0, err.text());
  assert.equal(receivedBridgeOpts?.allowWork, true, '--service-run must restore persisted allowWork=true');
  assert.equal(receivedBridgeOpts?.folder, workDir, '--service-run must restore persisted folder');
  assert.equal(hostStopped, true);
  assert.match(out.text(), /work allowed in/);

  // Remove the saved work folder and confirm --service-run fails closed with actionable guidance.
  fs.rmSync(workDir, { recursive: true, force: true });
  const errMissing = makeStream();
  const codeMissing = await runConnectCommand(['--service-run', '--state-dir', connectDir], {
    stdout: makeStream(),
    stderr: errMissing,
    createMachineBridgeImpl: () => { throw new Error('should not start bridge when saved folder is missing'); },
    createConnectHostImpl: () => { throw new Error('should not start host when saved folder is missing'); },
  });
  assert.equal(codeMissing, 1);
  assert.match(errMissing.text(), /Saved work folder .* unavailable/i);
  assert.match(errMissing.text(), /--allow-work --folder/);
});

test('#3: foreground connect without --allow-work prints 1-line tip, validates flags, and --disconnect cleans up service', async (t) => {
  const root = makeTempDir(t, 'v041-connect-tip-');
  const connectDir = path.join(root, 'connect-state');
  const harnessDir = path.join(root, 'harness-state');
  const workDir = path.join(root, 'work');
  fs.mkdirSync(harnessDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  seedGrant(connectDir);
  const env = { ...process.env, TEHARNESS_STATE_DIR: harnessDir, TEHARNESS_CONNECT_STATE_DIR: connectDir };

  // Flag conflict & validation checks
  await assert.rejects(runConnectCommand(['--allow-work'], { env }), /--allow-work needs --folder/);
  await assert.rejects(runConnectCommand(['--folder', workDir], { env }), /--folder requires --allow-work/);
  await assert.rejects(runConnectCommand(['--background', '--tui'], { env }), /Cannot combine --background with --tui/);
  await assert.rejects(runConnectCommand(['--background', '--pair-only'], { env }), /Cannot combine --background with --pair-only/);

  // Foreground probe-only run prints clear 1-line tip and NEVER writes remote-hub.json
  const out = makeStream();
  const err = makeStream();
  const fgCode = await runConnectCommand([], {
    stdout: out,
    stderr: err,
    env,
    probeLocalHub: async () => ({ ok: false }),
    createMachineBridgeImpl: () => ({ fetch: async () => new Response('{}') }),
    createConnectHostImpl: () => ({
      self: { relayUrl: 'wss://relay.example/v1/rendezvous' },
      async start() { setImmediate(() => process.emit('SIGTERM')); },
      async stop() {},
    }),
  });
  assert.equal(fgCode, 0, err.text());
  assert.match(out.text(), /work not allowed \(probe only\)/i);
  assert.match(out.text(), /Tip:.*--background --allow-work --folder/);
  assert.equal(readRemoteHubConfig(connectDir), null);
  assert.equal(readRemoteHubConfig(harnessDir), null);

  // Start background service, then verify --disconnect stops & cleans up service + config + grant
  const dummyScript = makeDummyDaemonScript(root);
  const layout = connectServiceLayout({ stateDir: connectDir, env, platform: 'linux', cliScript: dummyScript });
  t.after(() => { try { uninstallConnectService(layout, { env, runCmd: noSystemdCmd }); } catch {} });
  assert.equal(await runConnectCommand(['--background', '--allow-work', '--folder', workDir], {
    stdout: makeStream(),
    stderr: makeStream(),
    env,
    platform: 'linux',
    cliScript: dummyScript,
    runServiceCmd: noSystemdCmd,
  }), 0);
  assert.equal(connectServiceState(layout, { env, runCmd: noSystemdCmd }).active, true);

  const outDisc = makeStream();
  assert.equal(await runConnectCommand(['--disconnect'], {
    stdout: outDisc,
    stderr: makeStream(),
    env,
    platform: 'linux',
    cliScript: dummyScript,
    runServiceCmd: noSystemdCmd,
  }), 0);
  assert.equal(connectServiceState(layout, { env, runCmd: noSystemdCmd }).active, false);
  assert.equal(readConnectServiceConfig(connectDir), null);
  assert.equal(readGrant({ stateDir: connectDir }), null);
  clearConnectServiceConfig(connectDir);
});

// ------------------------------------------------------------------------------------------------
// Fix #4: Never hijack fresh machines with remote-hub.json + actionable remote-tui failures
// ------------------------------------------------------------------------------------------------

test('#4: fresh machine never writes remote-hub.json on bare connect; --save-remote and --clear-remote are explicit', async (t) => {
  const root = makeTempDir(t, 'v041-fresh-remote-');
  const connectDir = path.join(root, 'connect-state');
  const harnessDir = path.join(root, 'harness-state');
  fs.mkdirSync(harnessDir, { recursive: true });
  seedGrant(connectDir);

  const prevState = process.env.TEHARNESS_STATE_DIR;
  process.env.TEHARNESS_STATE_DIR = harnessDir;
  t.after(() => {
    if (prevState === undefined) delete process.env.TEHARNESS_STATE_DIR;
    else process.env.TEHARNESS_STATE_DIR = prevState;
  });

  const env = { ...process.env, TEHARNESS_STATE_DIR: harnessDir, TEHARNESS_CONNECT_STATE_DIR: connectDir };

  // 1. Bare --pair-only on fresh machine writes NO remote-hub.json
  assert.equal(await runConnectCommand(['--pair-only'], {
    stdout: makeStream(),
    stderr: makeStream(),
    env,
    probeLocalHub: async () => ({ ok: false }),
  }), 0);
  assert.equal(readRemoteHubConfig(connectDir), null);
  assert.equal(readRemoteHubConfig(harnessDir), null);

  // 2. Explicit --save-remote writes remote-hub.json
  const outSave = makeStream();
  assert.equal(await runConnectCommand(['--pair-only', '--save-remote'], {
    stdout: outSave,
    stderr: makeStream(),
    env,
    probeLocalHub: async () => ({ ok: false }),
  }), 0);
  assert.equal(readRemoteHubConfig(connectDir)?.transport, 'connect');
  assert.match(outSave.text(), /teharness --local/);

  // 3. --clear-remote removes remote-hub.json while keeping Connect pairing grant intact
  const outClear = makeStream();
  assert.equal(await runConnectCommand(['--clear-remote'], {
    stdout: outClear,
    stderr: makeStream(),
    env,
  }), 0);
  assert.equal(readRemoteHubConfig(connectDir), null);
  assert.ok(readGrant({ stateDir: connectDir }), '--clear-remote must keep device pairing grant intact');
  assert.match(outClear.text(), /Cleared saved remote hub/i);
});

test('#4: remote-tui.mjs gives crisp actionable `teharness --local` guidance and safe fallback on 0 reachable peers / failures', async () => {
  // 1. Format helper unit checks
  const msgSavedZero = formatConnectHubUnavailableMessage({ connectedPeers: 0, savedRemote: true, lastPeerError: '401 NO_SESSION' });
  assert.match(msgSavedZero, /remote-hub\.json/);
  assert.match(msgSavedZero, /0 reachable peers/);
  assert.match(msgSavedZero, /401 NO_SESSION/);
  assert.match(msgSavedZero, /teharness --local/);
  assert.match(msgSavedZero, /teharness connect --clear-remote/);

  // 2. createConnectHubProxy with 0 reachable peers
  const emptyHost = {
    peers: () => [],
    probe: async () => null,
    request: async () => ({ status: 500 }),
    status: () => ({ lastPeerError: 'relay offline' }),
  };
  await assert.rejects(
    createConnectHubProxy({ host: emptyHost, waitPeerMs: 10, savedRemote: true }),
    (err) => {
      assert.equal(err.code, 'CONNECT_HUB_NOT_FOUND');
      assert.equal(err.reachablePeers, 0);
      assert.equal(err.canFallbackLocal, true);
      assert.equal(err.fallbackCommand, 'teharness --local');
      assert.match(err.message, /0 reachable peers/);
      assert.match(err.message, /relay offline/);
      assert.match(err.message, /teharness --local/);
      assert.match(err.message, /teharness connect --clear-remote/);
      return true;
    },
  );

  // 3. createConnectHubProxy with connected peers that have no running hub
  const noHubHost = {
    peers: () => [{ relayPairId: 'pair-1', peerDeviceId: 'dev-1', state: 'connected' }],
    probe: async () => ({ hasHub: false, name: 'Worker Box' }),
    request: async () => ({ status: 404 }),
  };
  await assert.rejects(
    createConnectHubProxy({ host: noHubHost, waitPeerMs: 10 }),
    (err) => {
      assert.equal(err.code, 'CONNECT_HUB_NOT_FOUND');
      assert.equal(err.reachablePeers, 1);
      assert.match(err.message, /1 reachable Connect peer/);
      assert.match(err.message, /teharness --local/);
      return true;
    },
  );

  // 4. createConnectHubProxy with unmatched peer selector lists online hub names
  const mismatchedHost = {
    peers: () => [{ relayPairId: 'pair-2', peerDeviceId: 'dev-2', state: 'connected' }],
    probe: async () => ({ hasHub: true, name: 'Studio Hub' }),
    request: async () => ({ status: 200 }),
  };
  await assert.rejects(
    createConnectHubProxy({ host: mismatchedHost, peerSelector: 'Laptop', waitPeerMs: 10 }),
    (err) => {
      assert.equal(err.code, 'CONNECT_HUB_NOT_FOUND');
      assert.deepEqual(err.onlineHubs, ['Studio Hub']);
      assert.match(err.message, /Studio Hub/);
      assert.match(err.message, /teharness --local/);
      return true;
    },
  );

  // 5. openRemoteHubTransport on saved remote-hub.json (0 reachable peers): throws actionable error or falls back cleanly
  let stoppedCount = 0;
  const fakeGrant = { name: 'my-box', origin: 'https://toolsenabled.ai' };
  const makeDeadHost = () => ({
    async start() {},
    async stop() { stoppedCount += 1; },
    peers: () => [],
    probe: async () => null,
    request: async () => ({ status: 500 }),
  });

  await assert.rejects(
    openRemoteHubTransport({ transport: 'connect' }, {
      waitPeerMs: 10,
      readGrantImpl: () => fakeGrant,
      createMachineBridgeImpl: () => ({}),
      createConnectHostImpl: makeDeadHost,
    }),
    (err) => {
      assert.equal(err.code, 'CONNECT_HUB_NOT_FOUND');
      assert.match(err.message, /remote-hub\.json/);
      assert.match(err.message, /teharness --local/);
      assert.match(err.message, /teharness connect --clear-remote/);
      return true;
    },
  );
  assert.equal(stoppedCount, 1, 'host must be stopped on failure');

  const fbStderr = makeStream();
  const fbRes = await openRemoteHubTransport({ transport: 'connect' }, {
    waitPeerMs: 10,
    fallbackToLocal: true,
    stderr: fbStderr,
    readGrantImpl: () => fakeGrant,
    createMachineBridgeImpl: () => ({}),
    createConnectHostImpl: makeDeadHost,
  });
  assert.equal(fbRes.fallback, 'local');
  assert.equal(fbRes.url, null);
  assert.equal(stoppedCount, 2);
  assert.match(fbStderr.text(), /teharness --local/);
  assert.match(fbStderr.text(), /Falling back to a local hub/i);
  assert.match(fbStderr.text(), /teharness connect --clear-remote/);

  // 6. openRemoteHubTransport when unpaired or host.start() throws
  const unpairedStderr = makeStream();
  const unpairedFb = await openRemoteHubTransport({ transport: 'connect' }, {
    fallbackToLocal: true,
    stderr: unpairedStderr,
    readGrantImpl: () => null,
  });
  assert.equal(unpairedFb.fallback, 'local');
  assert.match(unpairedStderr.text(), /not paired yet/i);
  assert.match(unpairedStderr.text(), /teharness --local/);

  await assert.rejects(
    openRemoteHubTransport({ transport: 'connect' }, {
      readGrantImpl: () => fakeGrant,
      createMachineBridgeImpl: () => ({}),
      createConnectHostImpl: () => ({
        async start() { throw new Error('DNS lookup failed'); },
        async stop() { stoppedCount += 1; },
      }),
    }),
    (err) => {
      assert.match(err.message, /DNS lookup failed/);
      assert.match(err.message, /teharness --local/);
      assert.match(err.message, /teharness connect --clear-remote/);
      assert.equal(err.canFallbackLocal, true);
      return true;
    },
  );
  assert.equal(stoppedCount, 3);
});

// ------------------------------------------------------------------------------------------------
// Fix #9: Installer post-install 3-line Quickstart clarity (install.sh & install.ps1)
// ------------------------------------------------------------------------------------------------

test('#9: packaging/install.sh and packaging/install.ps1 print clean 3-line quickstart covering all 4 entry commands', async (t) => {
  // Syntax checks for install.sh
  assert.equal(spawnSync('bash', ['-n', INSTALL_SH], { encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('sh', ['-n', INSTALL_SH], { encoding: 'utf8' }).status, 0);

  // Verify install.ps1 contains the identical 3-line Quickstart cleanly outside the if/else PATH branch
  const ps1 = fs.readFileSync(INSTALL_PS1, 'utf8');
  const psQuick = ps1.match(/Write-Host "Quickstart:"\r?\n\s*Write-Host "([^"]+)"\r?\n\s*Write-Host "([^"]+)"\r?\n\s*Write-Host "([^"]+)"/);
  assert.ok(psQuick, 'install.ps1 must print the 4-line Quickstart block');
  const psBlock = `Quickstart:\n${psQuick[1]}\n${psQuick[2]}\n${psQuick[3]}`;
  for (const token of ['toolsenabled', 'teharness', 'tesolo', 'teharness connect']) {
    assert.ok(psBlock.includes(token), `install.ps1 quickstart missing ${token}`);
  }
  for (const line of psBlock.split(/\r?\n/)) {
    assert.ok(line.length <= 80, `install.ps1 quickstart line exceeds 80 cols: ${line}`);
  }

  // Real loopback install.sh execution verifying printed Quickstart on supported host
  const supported = process.platform === 'darwin' || (process.platform === 'linux' && process.arch === 'x64');
  if (!supported) return;

  const root = makeTempDir(t, 'v041-installsh-qs-');
  const distDir = path.join(root, 'dist');
  const stageRoot = path.join(root, 'stage');
  fs.mkdirSync(distDir, { recursive: true });
  const target = process.platform === 'darwin'
    ? (process.arch === 'arm64' ? 'macos-arm64' : 'macos-x64')
    : 'linux-x64';
  const ver = '0.4.1';
  const stem = `TEHarness-${ver}-${target}`;
  const archiveName = `${stem}.tar.gz`;
  const binDir = path.join(stageRoot, stem, 'bin');
  const rtDir = path.join(stageRoot, stem, 'runtime', 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(rtDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'teharness'), `#!/bin/sh\necho "TEHarness ${ver}"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(rtDir, 'node'), '#!/bin/sh\necho "v24.22.1"\n', { mode: 0o755 });

  const tarRes = spawnSync('tar', ['-czf', path.join(distDir, archiveName), '-C', stageRoot, stem], { encoding: 'utf8' });
  assert.equal(tarRes.status, 0, tarRes.stderr);
  const digest = crypto.createHash('sha256').update(fs.readFileSync(path.join(distDir, archiveName))).digest('hex');
  fs.writeFileSync(path.join(distDir, 'SHA256SUMS.txt'), `${digest}  ${archiveName}\n`);

  const server = http.createServer((req, res) => {
    const file = path.join(distDir, path.basename(String(req.url || '').split('?')[0]));
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200);
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const home = path.join(root, 'home');
  const prefix = path.join(home, '.local');
  fs.mkdirSync(home, { recursive: true });
  const { stdout } = await execFileAsync('/bin/sh', [INSTALL_SH, '--prefix', prefix, '--version', ver, '--no-modify-path', '--skip-python-bootstrap'], {
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, TMPDIR: root, TEHARNESS_DOWNLOAD_BASE: baseUrl },
    encoding: 'utf8',
    timeout: 30_000,
  });
  const lines = stdout.trimEnd().split(/\r?\n/);
  const qs = lines.slice(-4);
  assert.equal(qs[0], 'Quickstart:');
  assert.match(qs[1], /toolsenabled/);
  assert.match(qs[2], /teharness.*tesolo/);
  assert.match(qs[3], /teharness connect/);
  for (const line of qs) assert.ok(line.length <= 80, `install.sh quickstart line > 80 cols: ${line}`);
});
