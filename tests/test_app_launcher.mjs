import assert from 'node:assert/strict';
import { afterLifo, rmDirResilient } from './helpers/cleanup.mjs';
import test from 'node:test';
import { execFile, fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { chooseAppLauncher, normalizeAppUrl, openAppWindow, WINDOW_SCRIPT } from '../server/lib/app-launcher.mjs';

const URL1 = 'http://127.0.0.1:45280/';
const cli = fileURLToPath(new URL('../bin/teharness.mjs', import.meta.url));
const exec = promisify(execFile);
const probes = (over = {}) => ({
  platform: 'linux',
  env: { DISPLAY: ':0', PATH: '/usr/bin' },
  onPath: () => null,
  exists: () => false,
  gjsWebKit: () => false,
  ...over,
});

test('only clean http(s) hub addresses are opened', () => {
  assert.equal(normalizeAppUrl('http://127.0.0.1:45280'), URL1);
  assert.equal(normalizeAppUrl('https://hub.example:8443/x'), 'https://hub.example:8443/x');
  for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'ftp://x', 'http://u:p@127.0.0.1/', 'not a url', '', null]) {
    assert.equal(normalizeAppUrl(bad), null, String(bad));
  }
});

test('Linux: a Chromium-family app window first, then the WebKitGTK window, then the default browser', () => {
  const chrome = chooseAppLauncher(URL1, probes({ onPath: (n) => (n === 'google-chrome' ? '/usr/bin/google-chrome' : n === 'gjs' ? '/usr/bin/gjs' : null), gjsWebKit: () => true }));
  assert.equal(chrome.kind, 'chromium-app');
  assert.deepEqual(chrome.args, [`--app=${URL1}`]);

  const wk = chooseAppLauncher(URL1, probes({ onPath: (n) => (n === 'gjs' ? '/usr/bin/gjs' : n === 'xdg-open' ? '/usr/bin/xdg-open' : null), gjsWebKit: () => true }));
  assert.equal(wk.kind, 'webkitgtk');
  assert.deepEqual(wk.args, [WINDOW_SCRIPT, URL1]);

  const noWebKit = chooseAppLauncher(URL1, probes({ onPath: (n) => (n === 'gjs' ? '/usr/bin/gjs' : n === 'xdg-open' ? '/usr/bin/xdg-open' : null), gjsWebKit: () => false }));
  assert.equal(noWebKit.kind, 'browser');
  assert.deepEqual(noWebKit.args, [URL1]);

  const nothing = chooseAppLauncher(URL1, probes());
  assert.equal(nothing.kind, 'none');

  const headless = chooseAppLauncher(URL1, probes({ env: { PATH: '/usr/bin' }, onPath: () => '/usr/bin/x' }));
  assert.equal(headless.kind, 'none');
  assert.match(headless.reason, /no desktop display/);
});

test('macOS and Windows use an installed Chromium-family app window, else the default browser, never a shell', () => {
  const macBinary = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';
  const mac = chooseAppLauncher(URL1, probes({ platform: 'darwin', env: {}, exists: (p) => p === macBinary }));
  assert.equal(mac.kind, 'chromium-app');
  assert.equal(mac.command, macBinary);
  assert.deepEqual(mac.args, ['--no-first-run', `--app=${URL1}`]);
  const macDefault = chooseAppLauncher(URL1, probes({ platform: 'darwin', env: {} }));
  assert.equal(macDefault.command, 'open');
  assert.deepEqual(macDefault.args, [URL1]);

  const winEnv = { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)' };
  const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  const win = chooseAppLauncher(URL1, probes({ platform: 'win32', env: winEnv, exists: (p) => p === edge }));
  assert.equal(win.kind, 'chromium-app');
  assert.equal(win.command, edge);
  const winBrowser = chooseAppLauncher(URL1, probes({ platform: 'win32', env: winEnv }));
  assert.equal(winBrowser.command, 'C:\\Windows\\System32\\rundll32.exe');
  assert.deepEqual(winBrowser.args, ['C:\\Windows\\System32\\url.dll,FileProtocolHandler', URL1]);
});

test('TEHARNESS_APP picks the launcher', () => {
  const all = { onPath: (n) => `/usr/bin/${n}`, gjsWebKit: () => true };
  assert.equal(chooseAppLauncher(URL1, probes({ ...all, env: { DISPLAY: ':0', TEHARNESS_APP: 'browser' } })).kind, 'browser');
  assert.equal(chooseAppLauncher(URL1, probes({ ...all, env: { DISPLAY: ':0', TEHARNESS_APP: 'webkit' } })).kind, 'webkitgtk');
  assert.equal(chooseAppLauncher(URL1, probes({ env: { DISPLAY: ':0', TEHARNESS_APP: 'chromium' } })).kind, 'none');
});

test('the window script ships and is valid JavaScript', () => {
  assert.ok(fs.existsSync(WINDOW_SCRIPT), WINDOW_SCRIPT);
  const r = spawnSync(process.execPath, ['--check', WINDOW_SCRIPT], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

test('the WebKitGTK window enforces strict same-origin containment, scheme allowlist, POSIX signals, and crash backoff', () => {
  const src = fs.readFileSync(WINDOW_SCRIPT, 'utf8');
  assert.match(src, /function isSameHubOrigin\(uri\)/);
  assert.ok(!src.includes('/^(about|data|blob):/i'), 'must not blindly allow arbitrary data:/about: top-frame navigations');
  assert.match(src, /if \(!sameHub\) \{[\s\S]*?decision\.ignore\(\);/);
  assert.match(src, /function openInBrowser\(uri\) \{[\s\S]*?\/\^\(https\?\|mailto\):\/i\.test\(safe\)/);
  assert.match(src, /GLib\.unix_signal_add/);
  assert.match(src, /recentCrashTimes\.length > 3/);
});

test('macOS finds a browser installed for the current user', () => {
  const home = '/fixture home with spaces';
  const bundle = home + '/Applications/Google Chrome.app';
  const executable = bundle + '/Contents/MacOS/Google Chrome';
  const selection = chooseAppLauncher(URL1, probes({
    platform: 'darwin', env: { HOME: home }, exists: (name) => name === executable,
  }));
  assert.equal(selection.kind, 'chromium-app');
  assert.equal(selection.command, executable);
  assert.deepEqual(selection.args, ['--no-first-run', '--app=' + URL1]);
});

test('macOS reports when Launch Services refuses to open the window', { skip: process.platform === 'win32' }, async (t) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-opener-'));
  afterLifo(t, () => rmDirResilient(bin));
  const opener = path.join(bin, 'open');
  const env = { HOME: bin, PATH: bin, TEHARNESS_APP: 'browser' };
  fs.writeFileSync(opener, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await assert.rejects(openAppWindow(URL1, { platform: 'darwin', env }), /open.*1/);
  fs.writeFileSync(opener, '#!/bin/sh\nexit 0\n');
  assert.equal((await openAppWindow(URL1, { platform: 'darwin', env })).kind, 'browser');
});

test('macOS opens the default browser after a spawn failure only in automatic mode', { skip: process.platform === 'win32' }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-launch-handoff-'));
  afterLifo(t, () => rmDirResilient(home));
  const contents = path.join(home, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS');
  fs.mkdirSync(contents, { recursive: true });
  fs.writeFileSync(path.join(contents, 'Google Chrome'), '#!/bin/sh\nexit 0\n', { mode: 0o600 });
  const existsSync = fs.existsSync;
  t.mock.method(fs, 'existsSync', candidate => !String(candidate).startsWith('/Applications/') && existsSync(candidate));
  const calls = path.join(home, 'calls');
  fs.writeFileSync(path.join(home, 'open'), '#!/bin/sh\nprintf "%s\\n" "$1" >> "$HOME/calls"\n', { mode: 0o755 });
  const options = { env: { HOME: home, PATH: home }, platform: 'darwin', handoffTimeoutMs: 400 };
  const opened = await openAppWindow(URL1, options);
  assert.equal(opened.label, 'default browser');
  assert.deepEqual(fs.readFileSync(calls, 'utf8').trimEnd().split('\n'), [URL1]);
  options.env.TEHARNESS_APP = 'chromium';
  const chromium = await openAppWindow(URL1, options);
  assert.equal(chromium.label, 'Google Chrome');
  assert.deepEqual([chromium.args[0], path.basename(chromium.args[1]), chromium.args[2]], ['-a', 'Google Chrome.app', URL1]);
  assert.deepEqual(fs.readFileSync(calls, 'utf8').trimEnd().split('\n'), [URL1, '-a']);
});

test('macOS opens an explicit WebKit request in Safari through Launch Services', { skip: process.platform === 'win32' }, async (t) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-safari-'));
  afterLifo(t, () => rmDirResilient(bin));
  const argsFile = path.join(bin, 'argv');
  const env = { PATH: bin, TEHARNESS_APP: 'webkit', ARGS_FILE: argsFile };
  const url = new URL('spaces and ampersands?x=1&y=2', URL1).href;
  fs.writeFileSync(path.join(bin, 'open'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$ARGS_FILE"\n', { mode: 0o755 });

  const choice = await openAppWindow(url, { platform: 'darwin', env });
  assert.equal(choice.label, 'Safari');
  assert.deepEqual(fs.readFileSync(argsFile, 'utf8').trimEnd().split('\n'), ['-b', 'com.apple.Safari', url]);
});

test('app reports an occupied HTTP port before creating state and verifies health at the selected address', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-app-ports-'));
  afterLifo(t, () => rmDirResilient(dir));
  const state = path.join(dir, 'state');
  const env = { ...process.env, PATH: dir, TEHARNESS_STATE_DIR: state, TEHARNESS_APP: 'webkit', DISPLAY: '', WAYLAND_DISPLAY: '' };
  if (process.platform !== 'win32') fs.writeFileSync(path.join(dir, 'open'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  let healthReads = 0;
  async function listen(handler) {
    const server = http.createServer(handler);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    afterLifo(t, () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    return server.address().port;
  }
  const hubPort = await listen((req, res) => {
    healthReads++;
    res.end('{"ok":true,"service":"teharness"}');
  });
  let redirect = false;
  const port = await listen((req, res) => {
    if (redirect) res.writeHead(302, { location: `http://127.0.0.1:${hubPort}/health` });
    res.end('<html>Another application</html>');
  });
  async function rejected(args, status, hint = /--port 0/) {
    await assert.rejects(exec(process.execPath, [cli, ...args], { env, windowsHide: true }), err => {
      assert.equal(err.code, 1);
      assert.match(err.stderr, new RegExp('HTTP ' + status));
      assert.match(err.stderr, hint);
      return true;
    });
    if (!args.includes('--url')) assert.equal(fs.existsSync(state), false);
  }
  await rejected(['app', '--host', '127.0.0.1', '--port', String(port)], 200);
  await rejected(['serve', '--open', '--host', '127.0.0.1', '--port', String(port)], 200);
  redirect = true;
  await rejected(['app', '--url', `http://127.0.0.1:${port}`], 302, /did not return TEHarness health/);
  assert.equal(healthReads, 0);
});

test('the app checks the base path of a hub elsewhere and opens a window of this computer for it', { skip: process.platform === 'win32' }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-app-url-'));
  afterLifo(t, () => rmDirResilient(dir));
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    res.end(JSON.stringify({ ok: req.url === '/team/health', service: 'teharness' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  afterLifo(t, () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const url = `http://127.0.0.1:${server.address().port}/team/?view=board#today`;
  const preload = path.join(dir, 'darwin.cjs');
  const argsFile = path.join(dir, 'args');
  fs.writeFileSync(preload, "Object.defineProperty(process, 'platform', { value: 'darwin' });");
  fs.writeFileSync(path.join(dir, 'open'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$ARGS_FILE"\n', { mode: 0o755 });
  const env = { ...process.env, PATH: dir, ARGS_FILE: argsFile, TEHARNESS_APP: 'webkit', TEHARNESS_STATE_DIR: path.join(dir, 'state') };
  await exec(process.execPath, ['--require', preload, cli, 'app', '--url', url], { env });
  const [host] = fs.readdirSync(path.join(env.TEHARNESS_STATE_DIR, 'windows'));
  const log = fs.readFileSync(path.join(env.TEHARNESS_STATE_DIR, 'windows', host, 'window.log'), 'utf8');
  const pid = Number(log.match(/process (\d+)/)[1]), runs = () => { try { return process.kill(pid, 0); } catch { return false; } };
  process.kill(pid);
  for (let i = 0; i < 200 && runs(); i++) await new Promise(resolve => setTimeout(resolve, 50));   // it still writes to the folder that is removed next
  assert.equal(hits[0], '/team/health');
  const [flag, app, opened] = fs.readFileSync(argsFile, 'utf8').trimEnd().split('\n');
  assert.deepEqual([flag, app], ['-b', 'com.apple.Safari']);
  assert.match(opened, /^http:\/\/127\.0\.0\.1:\d+\/\?login=/);
  assert.notEqual(new URL(opened).port, new URL(url).port, 'the TUI runs here, not on the computer of the hub');
});

test('the app releases a new hub on startup disconnect and keeps an accepted hub running', { timeout: 45000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-app-startup-'));
  afterLifo(t, () => rmDirResilient(dir));
  const env = { ...process.env, PATH: '', TEHARNESS_STATE_DIR: dir, TEHARNESS_APP_STARTUP: '1',
    TECI_LOCAL_URL: 'http://127.0.0.1:1', TECI_API_URL: 'http://127.0.0.1:1' };
  for (const accept of [false, true]) {
    const child = fork(cli, ['serve', '--host', '127.0.0.1', '--port', '0'], {
      env, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
    });
    const closed = once(child, 'exit');
    try {
      const [msg] = await Promise.race([once(child, 'message'), closed.then(() => { throw new Error('Hub exited before listening'); })]);
      const url = msg.listening;
      assert.equal((await (await fetch(url + '/health')).json()).service, 'teharness');
      if (accept) await new Promise((resolve, reject) => child.send({ acceptStartup: true }, err => err ? reject(err) : resolve()));
      child.disconnect();
      if (accept) {
        await assert.rejects(exec(process.execPath, [cli, 'app', '--host', '127.0.0.1', '--port', '0'], { env, windowsHide: true }), err => {
          assert.equal(err.code, 1);
          assert.match(err.stderr, /state directory.*Connect with --url/);
          return true;
        });
        assert.equal((await (await fetch(url + '/health')).json()).ok, true);
      } else {
        const expired = setTimeout(() => child.kill(), 15000);
        try { assert.deepEqual(await closed, [0, null]); } finally { clearTimeout(expired); }
        assert.deepEqual(fs.readdirSync(path.join(dir, '.teharness-writers')), []);
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    }
  }
});

test('the app starts the same live hub as the terminal, and a preview only when asked', { skip: process.platform !== 'linux', timeout: 60000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-app-live-'));
  afterLifo(t, () => rmDirResilient(dir));
  fs.writeFileSync(path.join(dir, 'google-chrome'), '#!/bin/sh\nprintf "%s" "$1" > "$OPENED"\n', { mode: 0o755 });
  for (const [args, mode] of [[[], 'live-cli'], [['--preview'], 'preview']]) {
    const state = path.join(dir, mode), opened = path.join(dir, mode + '-opened');
    const env = { PATH: dir, HOME: dir, DISPLAY: ':0', OPENED: opened, TEHARNESS_STATE_DIR: state, TECI_LOCAL_URL: 'http://127.0.0.1:1', TECI_API_URL: 'http://127.0.0.1:1' };
    const { stdout } = await exec(process.execPath, [cli, 'app', '--host', '127.0.0.1', '--port', '0', ...args], { env });
    const url = stdout.match(/hub at (\S+)/)[1], [writer] = fs.readdirSync(path.join(state, '.teharness-writers'));
    try {
      assert.equal((await (await fetch(new URL('/health', url))).json()).execMode, mode);
      for (let i = 0; i < 100 && !fs.existsSync(opened); i++) await new Promise(resolve => setTimeout(resolve, 50));
      assert.ok(fs.readFileSync(opened, 'utf8').startsWith('--app=' + url), 'the window shows this hub');
    } finally {
      process.kill(Number(writer.split('.')[1]));
      for (let i = 0; i < 200 && fs.readdirSync(path.join(state, '.teharness-writers')).length; i++) await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
});

// `node --check` does not see a name that is used but never declared or imported; it fails only when that line runs.
test('every command starts', async () => {
  for (const args of [['connect', '--help'], ['app', '--help'], ['serve', '--help'], ['tui', '--help'], ['connectors', '.']]) {
    const { stdout, stderr } = await exec(process.execPath, [cli, ...args], { timeout: 30000 });
    assert.ok(stdout.trim(), args.join(' '));
    assert.doesNotMatch(stderr, /is not defined/, args.join(' '));
  }
});
