import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { localFetch } from './fixture-http.mjs';
import { healthyResources } from './fixture-resources.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { loadTui } from './ui-vm.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TUI = path.join(ROOT, 'tui/teharness-tui.mjs');
const ANSI_RE = /\x1b\[[0-9;]*m/g;

const tmpDirs = [];
after(() => {
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function renderSnapshot(url, args = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [TUI, '--url', url, ...args], {
      cwd: ROOT,
      env: { ...process.env, TZ: 'UTC', NO_COLOR: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out = [];
    const err = [];
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.on('close', (code) => {
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(err).toString('utf8');
      if (code !== 0) reject(new Error(`snapshot exited ${code}: ${stderr}`));
      else resolve(stdout);
    });
  });
}

test('Server persists tokyo-night theme (including aliases) across restarts and serves it in /api/state & /api/settings', async (t) => {
  const stateDir = makeTempDir('th-tokyo-srv-');
  const start = async () => {
    const srv = createHarnessServer({
      host: '127.0.0.1',
      port: 0,
      stateDir,
      execMode: 'preview',
      readResources: healthyResources,
      probeVersionsOnStart: false,
      enableFleetHub: false,
    });
    const { url } = await srv.listen();
    return { srv, url };
  };

  const first = await start();
  try {
    const postAlias = await localFetch(`${first.url}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: first.url },
      body: JSON.stringify({ uiTheme: 'Tokyo Night' }),
    });
    assert.equal(postAlias.status, 200);
    const data = await postAlias.json();
    assert.equal(data.state?.uiTheme, 'tokyo-night');

    const getSettings = await (await localFetch(`${first.url}/api/settings`)).json();
    assert.equal(getSettings.uiTheme, 'tokyo-night');

    // Invalid theme must not overwrite tokyo-night
    await localFetch(`${first.url}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: first.url },
      body: JSON.stringify({ uiTheme: 'not-a-theme' }),
    });
    const afterBad = await (await localFetch(`${first.url}/api/state`)).json();
    assert.equal(afterBad.uiTheme, 'tokyo-night');
  } finally {
    await first.srv.close();
  }

  // Verify persistence across hub restart
  const second = await start();
  t.after(() => second.srv.close());
  const reloaded = await (await localFetch(`${second.url}/api/state`)).json();
  assert.equal(reloaded.uiTheme, 'tokyo-night');
});

test('TUI renders Tokyo Night exact #1A1B26/#1F2233/#C0CAF5 palette across views, Settings pills, and passes theme to embedded IM', async (t) => {
  const stateDir = makeTempDir('th-tokyo-tui-');
  const srv = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    execMode: 'preview',
    readResources: healthyResources,
    probeVersionsOnStart: false,
    enableFleetHub: false,
  });
  const { url } = await srv.listen();
  t.after(() => srv.close());

  await localFetch(`${url}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: url },
    body: JSON.stringify({ uiTheme: 'tokyo-night' }),
  });

  for (const view of ['leads', 'workers', 'diffs', 'offload', 'system', 'hero']) {
    const ansi = await renderSnapshot(url, ['--snapshot-ansi', '144x40', '--view', view]);
    assert.ok(ansi.includes('\x1b[48;2;26;27;38m'), `${view} missing Tokyo Night #1A1B26 base canvas`);
    assert.ok(ansi.includes('\x1b[48;2;31;34;51m'), `${view} missing Tokyo Night #1F2233 panel surface`);
    assert.ok(ansi.includes('\x1b[38;2;192;202;245m'), `${view} missing Tokyo Night #C0CAF5 ink`);
  }

  const settingsAnsi = await renderSnapshot(url, ['--snapshot-ansi', '144x40', '--view', 'leads', '--modal', 'settings']);
  const settingsPlain = settingsAnsi.replace(ANSI_RE, '');
  assert.match(settingsPlain, /Theme.*dark.*tokyo-night.*light/);

  // Verify embedded Instance Manager receives TEHarness's exact theme env (matching IM to TEHarness theme)
  const tuiSrc = fs.readFileSync(TUI, 'utf8');
  assert.match(tuiSrc, /HERMES_TUI_THEME:\s*themeMode\b/);
  assert.match(tuiSrc, /TEHARNESS_THEME:\s*themeMode\b/);
  assert.match(tuiSrc, /TE_FORCE_TEHARNESS_THEME:\s*'1'/);

  // Verify zero bare cells without explicit background in Tokyo Night across all views
  const tui = loadTui();
  tui.ui.theme = 'tokyo-night';
  tui.ui.themeExplicit = true;
  tui.ui.systemConnectLoadedAt = Date.now();
  tui.ui.server = await (await localFetch(`${url}/api/state`)).json();
  for (const view of ['leads', 'workers', 'diffs', 'offload', 'system', 'hero']) {
    tui.ui.view = view;
    const frame = tui.buildFrame(120, 34);
    assert.equal(frame.length, 34);
    for (const row of frame) {
      assert.ok(row.includes('\x1b[48;2;'), `${view} row missing 24-bit background in tokyo-night`);
    }
  }
});

test('the collective field treats Tokyo Night as a dark theme', () => {
  const cfJs = fs.readFileSync(path.join(ROOT, 'web/collective-field.js'), 'utf8');

  assert.match(cfJs, /t === 'dark' \|\| t === 'tokyo-night'/);
});

test('Switching TEHarness to Tokyo Night updates the live embedded Instance Manager theme file without restarting IM', async () => {
  const { EventEmitter } = await import('node:events');
  const dir = makeTempDir('th-tokyo-im-');
  const exe = path.join(dir, 'te-instance-manager');
  fs.writeFileSync(exe, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const spawned = [];
  const pipe = () => {
    const ee = new EventEmitter();
    ee.writable = true;
    ee.write = () => true;
    ee.end = () => { ee.writable = false; };
    return ee;
  };
  const spawnMock = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdin = pipe(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    child.stdio = [child.stdin, child.stdout, child.stderr, pipe()];
    child.kill = () => { child.killed = true; };
    spawned.push({ env: opts.env, child });
    return child;
  };
  const quietFs = { ...fs, writeSync: (fd, data, ...rest) => (fd === 1 ? 0 : fs.writeSync(fd, data, ...rest)) };
  const stream = { isTTY: true, pause() {}, resume() {}, setRawMode() {}, on() {}, off() {}, write() { return true; } };
  const unrefd = (fn) => (cb, ms, ...rest) => { const h = fn(cb, ms, ...rest); h?.unref?.(); return h; };
  const tui = loadTui({
    createAwayView: () => ({ banner: null, dismiss() {}, saveExit() {}, scroll() { return false; } }),
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
    globals: {
      fs: quietFs, path, spawn: spawnMock,
      setInterval: unrefd(setInterval), clearInterval, setTimeout: unrefd(setTimeout), clearTimeout,
      process: {
        argv: ['node', 'tui', '--url', 'http://fixture.invalid'],
        env: { HOME: dir, TEHARNESS_INSTANCE_MANAGER: exe, TMPDIR: dir, PATH: process.env.PATH },
        stdin: { ...stream }, stdout: { ...stream, columns: 120, rows: 36 }, platform: 'linux',
      },
    },
  });
  tui.applyHubState({ execMode: 'live-cli', activeLeadId: 'lead-1', leads: [{ id: 'lead-1', name: 'Lead1', provider: 'claude', status: 'ready', messages: [] }] });
  tui.ui.theme = 'dark'; tui.ui.themeExplicit = true; tui.buildFrame(120, 36);
  await tui.handleSlashCommand('/im');
  assert.equal(spawned.length, 1);
  const file = spawned[0].env.TE_IM_THEME_FILE;
  assert.equal(fs.readFileSync(file, 'utf8'), 'dark\n');
  tui.ui.theme = 'tokyo-night'; tui.ui.themeExplicit = true; tui.buildFrame(120, 36);
  assert.equal(fs.readFileSync(file, 'utf8'), 'tokyo-night\n');
  assert.equal(spawned.length, 1, 'IM must not restart when switching to Tokyo Night');
});
