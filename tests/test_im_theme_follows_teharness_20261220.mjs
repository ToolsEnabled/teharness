// The embedded Instance Manager takes TEHarness's theme. TEHarness gives it a small file that holds the current
// theme and rewrites that file when the theme changes, so an open Instance Manager follows at once.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { loadTui } from './ui-vm.mjs';

const unrefd = (fn) => (cb, ms, ...rest) => { const h = fn(cb, ms, ...rest); h?.unref?.(); return h; };

function pipe() {
  const ee = new EventEmitter();
  ee.writable = true;
  ee.chunks = [];
  ee.write = (data) => { ee.chunks.push(String(data)); return true; };
  ee.end = () => { ee.writable = false; };
  return ee;
}

function harness(t, { failThemeWrite = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'im-theme-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const exe = path.join(dir, 'te-instance-manager');
  fs.writeFileSync(exe, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const spawned = [];
  const spawn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdin = pipe();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdio = [child.stdin, child.stdout, child.stderr, pipe()];
    child.kill = () => { child.killed = true; };
    const sep = args.indexOf('--');
    spawned.push({ args: sep >= 0 ? args.slice(sep + 2) : args, env: opts.env, child });
    return child;
  };
  const quietFs = {
    ...fs,
    writeSync: (fd, data, ...rest) => (fd === 1 ? 0 : fs.writeSync(fd, data, ...rest)),
    writeFileSync: (file, ...rest) => {
      if (failThemeWrite && String(file).endsWith(`${path.sep}theme.tmp`)) throw new Error('disk full');
      return fs.writeFileSync(file, ...rest);
    },
  };
  const stream = { isTTY: true, pause() {}, resume() {}, setRawMode() {}, on() {}, off() {}, write() { return true; } };
  const tui = loadTui({
    createAwayView: () => ({ banner: null, dismiss() {}, saveExit() {}, scroll() { return false; } }),
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
    globals: {
      fs: quietFs,
      path,
      process: {
        argv: ['node', 'tui', '--url', 'http://fixture.invalid'],
        env: { HOME: dir, TEHARNESS_INSTANCE_MANAGER: exe, TMPDIR: dir, PATH: process.env.PATH, TE_IM_THEME_FILE: '/stale/from/outside' },
        stdin: { ...stream },
        stdout: { ...stream, columns: 120, rows: 36 },
        platform: 'linux',
      },
      spawn,
      setInterval: unrefd(setInterval),
      clearInterval,
      setTimeout: unrefd(setTimeout),
      clearTimeout,
    },
  });
  tui.applyHubState({ execMode: 'live-cli', activeLeadId: 'lead-1', leads: [{ id: 'lead-1', name: 'Lead1', provider: 'claude', status: 'ready', messages: [] }] });
  const setTheme = (mode) => { tui.ui.theme = mode; tui.ui.themeExplicit = true; tui.buildFrame(120, 36); };
  return { tui, spawned, dir, setTheme };
}

test('the Instance Manager is opened with the TEHarness theme and a theme file beside its result file', async (t) => {
  const { tui, spawned, dir, setTheme } = harness(t);
  setTheme('light');
  await tui.handleSlashCommand('/im');
  assert.equal(spawned.length, 1);
  const { env, args } = spawned[0];
  assert.equal(env.TEHARNESS_THEME, 'light');
  assert.equal(env.TE_FORCE_TEHARNESS_THEME, '1');
  const resultFile = args[args.indexOf('--result-file') + 1];
  assert.equal(env.TE_IM_THEME_FILE, path.join(path.dirname(resultFile), 'theme'));
  assert.ok(env.TE_IM_THEME_FILE.startsWith(dir + path.sep), 'theme file lives in the session folder, not a stale outside path');
  assert.equal(fs.readFileSync(env.TE_IM_THEME_FILE, 'utf8'), 'light\n');
  assert.equal(fs.statSync(env.TE_IM_THEME_FILE).mode & 0o077, 0, 'theme file is private');
});

test('changing the TEHarness theme rewrites the file of the open Instance Manager, both ways', async (t) => {
  const { tui, spawned, setTheme } = harness(t);
  setTheme('dark');
  await tui.handleSlashCommand('/im');
  const file = spawned[0].env.TE_IM_THEME_FILE;
  assert.equal(fs.readFileSync(file, 'utf8'), 'dark\n');
  setTheme('light');
  assert.equal(fs.readFileSync(file, 'utf8'), 'light\n');
  setTheme('dark');
  assert.equal(fs.readFileSync(file, 'utf8'), 'dark\n');
  assert.ok(!fs.existsSync(`${file}.tmp`), 'the file is replaced whole, no partial file is left');
  assert.equal(spawned.length, 1, 'the Instance Manager is not restarted for a theme change');
  assert.equal(tui.embeddedIm?.alive, true);
});

test('a theme change while another tab is shown still reaches the Instance Manager', async (t) => {
  const { tui, spawned, setTheme } = harness(t);
  setTheme('dark');
  await tui.handleSlashCommand('/im');
  const file = spawned[0].env.TE_IM_THEME_FILE;
  tui.handleKey('1', { name: '1', meta: true });
  assert.equal(tui.ui.view, 'leads');
  setTheme('light');
  assert.equal(fs.readFileSync(file, 'utf8'), 'light\n');
});

test('GPU Rentals opened in the Instances tab follows the theme the same way', async (t) => {
  const { tui, spawned, dir, setTheme } = harness(t);
  setTheme('dark');
  await tui.handleSlashCommand('/rentals');
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].args[0], 'rentals');
  const file = spawned[0].env.TE_IM_THEME_FILE;
  assert.ok(file && file.startsWith(dir + path.sep) && file.endsWith(`${path.sep}theme`));
  assert.equal(fs.readFileSync(file, 'utf8'), 'dark\n');
  setTheme('light');
  assert.equal(fs.readFileSync(file, 'utf8'), 'light\n');
});

test('when the theme file cannot be written the Instance Manager still opens with the launch theme', async (t) => {
  const { tui, spawned, setTheme } = harness(t, { failThemeWrite: true });
  setTheme('light');
  await tui.handleSlashCommand('/im');
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].env.TEHARNESS_THEME, 'light');
  assert.equal('TE_IM_THEME_FILE' in spawned[0].env, false, 'no path is passed that the Instance Manager could not read');
  setTheme('dark');
  assert.equal(tui.ui.view, 'instances');
});
