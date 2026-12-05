#!/usr/bin/env node
/**
 * test_tui_first_defaults.mjs — Verifies Workstream A (D168 / D151 / D102):
 *   (a) bare `teharness` on an interactive TTY opens TUI directly in `live-cli` mode;
 *   (b) `--preview` / `TEHARNESS_EXEC_MODE` precedence enters `preview` or `live-cli` mode cleanly;
 *   (c) `--no-tui` runs the server without launching TUI (even on a TTY), and non-TTY bare `teharness` stays server-compatible;
 *   (d) `--help` leads with Terminal UI, marks `teharness app` quietly as `(beta)`, and preserves all feature-lock flags;
 *   (e) fresh state has no `'TEAA Contract Core'` and no `'$0.05/M'` / local GPU wording;
 *   (f) `web/` has the subtle topbar `Beta` badge, hides the BYO Local card, and shows no `Local Pool` (`teci-local`); `README.md` leads with TUI.
 */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { inspectSources } from '../scripts/lib/feature-lock-inventory.mjs';

const execFileAsync = promisify(execFile);
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_BIN = path.join(ROOT_DIR, 'bin', 'teharness.mjs');
const BASELINE_PATH = path.join(ROOT_DIR, 'tests', 'feature-lock.baseline.json');

const ANSI_RE = /\x1b(?:\[[0-9;?]*[A-Za-z]|\][^\x07]*(?:\x07|\x1b\\)|[()][A-Za-z0-9])/g;

function stripAnsi(text) {
  return String(text || '').replace(ANSI_RE, '');
}

function makeTempDir(t, prefix = 'teharness-tui-first-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        return;
      } catch (err) {
        if (!['ENOTEMPTY', 'EBUSY', 'EPERM'].includes(err?.code) || attempt === 19) return;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
  });
  return dir;
}

function cleanCliEnv(dir, extra = {}) {
  const env = {
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: dir,
    USERPROFILE: dir,
    TMPDIR: dir,
    TEMP: dir,
    TMP: dir,
    TERM: 'xterm-256color',
    NO_PROXY: '127.0.0.1',
    TEHARNESS_STATE_DIR: dir,
    TECI_LOCAL_URL: 'http://127.0.0.1:9',
    TECI_API_URL: 'http://127.0.0.1:9/api/v1/teci',
    ...extra,
  };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete env[k];
  }
  return env;
}

function runCliInPty(args, { env, timeoutMs = 20000 }) {
  const py = [
    'import json, os, pty, select, signal, subprocess, sys, time',
    'cmd = json.loads(sys.argv[1])',
    'deadline = time.monotonic() + float(sys.argv[2])',
    'master, slave = pty.openpty()',
    'proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, close_fds=True)',
    'os.close(slave)',
    'chunks = []',
    'try:',
    '    while True:',
    '        rem = deadline - time.monotonic()',
    '        if rem <= 0:',
    '            proc.kill()',
    '            raise TimeoutError("PTY child timed out")',
    '        r, _, _ = select.select([master], [], [], min(0.1, rem))',
    '        if r:',
    '            try:',
    '                data = os.read(master, 65536)',
    '            except OSError:',
    '                data = b""',
    '            if data:',
    '                chunks.append(data)',
    '                continue',
    '        if proc.poll() is not None:',
    '            while True:',
    '                r2, _, _ = select.select([master], [], [], 0.02)',
    '                if not r2:',
    '                    break',
    '                try:',
    '                    data = os.read(master, 65536)',
    '                except OSError:',
    '                    break',
    '                if not data:',
    '                    break',
    '                chunks.append(data)',
    '            break',
    'finally:',
    '    os.close(master)',
    'out = b"".join(chunks).decode("utf-8", "replace")',
    'print(json.dumps({"code": proc.returncode, "output": out}))',
  ].join('\n');

  return execFileAsync(
    process.env.TEHARNESS_FEATURE_LOCK_PYTHON || 'python3',
    ['-I', '-c', py, JSON.stringify([process.execPath, CLI_BIN, ...args]), String(timeoutMs / 1000)],
    { env, timeout: timeoutMs + 5000, maxBuffer: 8 * 1024 * 1024 }
  ).then(({ stdout }) => JSON.parse(stdout));
}

function startServerInPty(args, { env, timeoutMs = 15000 }) {
  const py = [
    'import json, os, pty, select, signal, subprocess, sys, time',
    'cmd = json.loads(sys.argv[1])',
    'master, slave = pty.openpty()',
    'proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, close_fds=True)',
    'os.close(slave)',
    'def forward(signum, _frame):',
    '    if proc.poll() is None:',
    '        proc.send_signal(signum)',
    'signal.signal(signal.SIGTERM, forward)',
    'signal.signal(signal.SIGINT, forward)',
    'try:',
    '    while True:',
    '        r, _, _ = select.select([master], [], [], 0.05)',
    '        if r:',
    '            try:',
    '                data = os.read(master, 65536)',
    '            except OSError:',
    '                data = b""',
    '            if data:',
    '                sys.stdout.buffer.write(data)',
    '                sys.stdout.buffer.flush()',
    '        if proc.poll() is not None:',
    '            break',
    'finally:',
    '    if proc.poll() is None:',
    '        proc.terminate()',
    '        try:',
    '            proc.wait(timeout=3)',
    '        except Exception:',
    '            proc.kill()',
    '    os.close(master)',
    'sys.exit(proc.returncode or 0)',
  ].join('\n');

  const child = spawn(
    process.env.TEHARNESS_FEATURE_LOCK_PYTHON || 'python3',
    ['-I', '-c', py, JSON.stringify([process.execPath, CLI_BIN, ...args])],
    { env, stdio: ['ignore', 'pipe', 'pipe'] }
  );

  return new Promise((resolve, reject) => {
    let buf = '';
    const exited = once(child, 'exit');
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Timed out waiting for server banner in PTY. Captured:\n${stripAnsi(buf)}`));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const plain = stripAnsi(buf);
      const match = /TEHarness GUI:\s*(http:\/\/127\.0\.0\.1:\d+)/.exec(plain);
      if (match) {
        clearTimeout(timer);
        resolve({ child, exited, url: match[1], banner: plain });
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`PTY server exited early (${code}). Output:\n${stripAnsi(buf)}`));
    });
  });
}

function readSavedState(dir) {
  const file = path.join(dir, 'harness-state.json');
  assert.ok(fs.existsSync(file), `expected persisted state file at ${file}`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

test('bare teharness on an interactive TTY opens TUI in live-cli mode by default', {
  skip: process.platform === 'win32' && 'Unix PTY required',
}, async (t) => {
  const dir = makeTempDir(t);
  const res = await runCliInPty(['--port', '0', '--snapshot-ansi', '100x30'], { env: cleanCliEnv(dir) });
  assert.equal(res.code, 0, `expected exit 0, got ${res.code}:\n${stripAnsi(res.output)}`);
  const plain = stripAnsi(res.output);
  assert.match(plain, /TEHarness/, 'TUI snapshot should render TEHarness chrome');
  assert.equal(plain.includes('TEHarness running:'), false, 'interactive TTY bare start should launch TUI, not print server-only banner');
  const saved = readSavedState(dir);
  assert.equal(saved.execMode, 'live-cli');
  assert.equal(saved.leads.length, 0, 'live-cli fresh state must start with 0 demo leads');
});

test('teharness tui defaults to live-cli mode and --preview / TEHARNESS_EXEC_MODE override cleanly', {
  skip: process.platform === 'win32' && 'Unix PTY required',
}, async (t) => {
  // 1. `teharness tui` (non-TTY snapshot) defaults to live-cli
  {
    const dir = makeTempDir(t, 'teharness-tui-subcmd-');
    const { stdout } = await execFileAsync(
      process.execPath,
      [CLI_BIN, 'tui', '--port', '0', '--snapshot-ansi', '100x30'],
      { env: cleanCliEnv(dir), timeout: 20000 }
    );
    assert.match(stripAnsi(stdout), /TEHarness/);
    const saved = readSavedState(dir);
    assert.equal(saved.execMode, 'live-cli');
    assert.equal(saved.leads.length, 0);
  }

  // 2. Bare `teharness --preview` on interactive TTY enters preview mode in TUI
  {
    const dir = makeTempDir(t, 'teharness-tty-preview-');
    const res = await runCliInPty(['--preview', '--port', '0', '--snapshot-ansi', '100x30'], { env: cleanCliEnv(dir) });
    assert.equal(res.code, 0, stripAnsi(res.output));
    const plain = stripAnsi(res.output);
    assert.match(plain, /TEHarness/);
    assert.equal(plain.includes('TEHarness running:'), false);
    const saved = readSavedState(dir);
    assert.equal(saved.execMode, 'preview');
    assert.equal(saved.leads.length, 4, 'preview sandbox should seed 4 demo leads');
  }

  // 3. `TEHARNESS_EXEC_MODE=preview` with bare `teharness` on TTY enters preview mode
  {
    const dir = makeTempDir(t, 'teharness-env-preview-');
    const res = await runCliInPty(['--port', '0', '--snapshot-ansi', '100x30'], {
      env: cleanCliEnv(dir, { TEHARNESS_EXEC_MODE: 'preview' }),
    });
    assert.equal(res.code, 0, stripAnsi(res.output));
    const saved = readSavedState(dir);
    assert.equal(saved.execMode, 'preview');
    assert.equal(saved.leads.length, 4);
  }

  // 4. Explicit `--preview` overrides `TEHARNESS_EXEC_MODE=live`
  {
    const dir = makeTempDir(t, 'teharness-flag-over-env-preview-');
    const { stdout } = await execFileAsync(
      process.execPath,
      [CLI_BIN, 'tui', '--preview', '--port', '0', '--snapshot-ansi', '100x30'],
      { env: cleanCliEnv(dir, { TEHARNESS_EXEC_MODE: 'live' }), timeout: 20000 }
    );
    assert.match(stripAnsi(stdout), /TEHarness/);
    assert.equal(readSavedState(dir).execMode, 'preview');
  }

  // 5. Explicit `--live` overrides `TEHARNESS_EXEC_MODE=preview`
  {
    const dir = makeTempDir(t, 'teharness-flag-over-env-live-');
    const res = await runCliInPty(['--live', '--port', '0', '--snapshot-ansi', '100x30'], {
      env: cleanCliEnv(dir, { TEHARNESS_EXEC_MODE: 'preview' }),
    });
    assert.equal(res.code, 0, stripAnsi(res.output));
    const saved = readSavedState(dir);
    assert.equal(saved.execMode, 'live-cli');
    assert.equal(saved.leads.length, 0);
  }
});

test('--no-tui runs server without launching TUI on a TTY, and non-TTY bare start stays server-compatible', {
  skip: process.platform === 'win32' && 'Unix PTY required',
}, async (t) => {
  // 1. `--no-tui` on real PTY starts server in preview mode without launching TUI
  {
    const dir = makeTempDir(t, 'teharness-no-tui-tty-');
    const srv = await startServerInPty(['--no-tui', '--port', '0'], { env: cleanCliEnv(dir) });
    try {
      assert.match(srv.banner, /TEHarness running:/);
      assert.match(srv.banner, /TEHarness TUI:/);
      const health = await fetch(`${srv.url}/health`).then((r) => r.json());
      assert.equal(health.ok, true);
      assert.equal(health.service, 'teharness');
      assert.equal(health.execMode, 'preview');
    } finally {
      srv.child.kill('SIGTERM');
      await srv.exited;
    }
  }

  // 2. `--no-tui --live` on real PTY starts server in live-cli mode without launching TUI
  {
    const dir = makeTempDir(t, 'teharness-no-tui-live-');
    const srv = await startServerInPty(['--no-tui', '--live', '--port', '0'], { env: cleanCliEnv(dir) });
    try {
      const health = await fetch(`${srv.url}/health`).then((r) => r.json());
      assert.equal(health.ok, true);
      assert.equal(health.execMode, 'live-cli');
    } finally {
      srv.child.kill('SIGTERM');
      await srv.exited;
    }
  }

  // 3. Bare `teharness --port 0` without TTY stays non-TUI server in preview mode
  {
    const dir = makeTempDir(t, 'teharness-non-tty-start-');
    const child = spawn(process.execPath, [CLI_BIN, '--port', '0'], {
      env: cleanCliEnv(dir),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = once(child, 'exit');
    let out = '';
    try {
      const url = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for non-TTY start banner:\n${out}`)), 15000);
        child.stdout.on('data', (chunk) => {
          out += chunk.toString('utf8');
          const m = /TEHarness GUI:\s*(http:\/\/127\.0\.0\.1:\d+)/.exec(out);
          if (m) {
            clearTimeout(timer);
            resolve(m[1]);
          }
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`Non-TTY start exited early (${code}):\n${out}`));
        });
      });
      const health = await fetch(`${url}/health`).then((r) => r.json());
      assert.equal(health.ok, true);
      assert.equal(health.execMode, 'preview');
    } finally {
      child.kill('SIGTERM');
      await exited;
    }
  }
});

test('--help leads with Terminal UI, marks app quietly as (beta), and preserves all feature-lock flags', async () => {
  const { stdout: help } = await execFileAsync(process.execPath, [CLI_BIN, '--help'], {
    encoding: 'utf8',
    timeout: 10000,
  });

  const usageBlock = help.split('\n\n')[1] || '';
  const usageLines = usageBlock.split('\n').filter((line) => line.startsWith('  teharness'));
  assert.ok(usageLines.length >= 5, 'expected Usage lines in --help');
  assert.match(usageLines[0], /^  teharness \[options\].*Terminal UI/i, 'bare teharness line must lead with Terminal UI');
  assert.match(usageLines[1], /^  teharness tui \[options\].*Terminal UI/i, 'teharness tui should follow bare teharness');

  const tuiIdx = help.indexOf('teharness tui [options]');
  const appIdx = help.indexOf('teharness app [options]');
  assert.ok(tuiIdx > 0 && appIdx > tuiIdx, 'teharness tui must be documented before teharness app');
  assert.match(help, /teharness app \[options\][^\n]*\(beta\)/i, 'teharness app must be quietly marked (beta)');
  assert.match(help, /^\s+--preview\b/m, '--preview must be documented in --help');
  assert.match(help, /^\s+--no-tui\b/m, '--no-tui must be documented in --help');

  const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
  const { inventory, errors } = inspectSources(ROOT_DIR, help);
  assert.deepEqual(errors, []);
  for (const flag of baseline.features.cliHelpFlags) {
    assert.ok(inventory.cliHelpFlags.includes(flag), `missing baseline CLI help flag ${flag}`);
  }
  for (const cmd of baseline.features.cliHelpCommands) {
    assert.ok(inventory.cliHelpCommands.includes(cmd), `missing baseline CLI help command ${cmd}`);
  }
  assert.ok(inventory.cliHelpFlags.includes('--preview'));
  assert.ok(inventory.cliHelpFlags.includes('--no-tui'));
  assert.ok(inventory.cliParserFlags.includes('--preview'));
  assert.ok(inventory.cliParserFlags.includes('--no-tui'));
});

test('fresh preview state has no TEAA Contract Core and no $0.05/M or local GPU copy (D102 / D151)', async (t) => {
  const dir = makeTempDir(t, 'teharness-fresh-copy-');
  const srv = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    execMode: 'preview',
    localLlmUrl: 'http://127.0.0.1:9',
    apiUrl: 'http://127.0.0.1:9/api/v1/teci',
  });
  const bound = await srv.listen();
  t.after(() => srv.close());

  const state = await fetch(`${bound.url}/api/state`).then((r) => r.json());
  const telogins = await fetch(`${bound.url}/api/telogins`).then((r) => r.json());
  const stateJson = JSON.stringify(state);
  const teloginsJson = JSON.stringify(telogins);

  assert.equal(stateJson.includes('TEAA Contract Core'), false, 'fresh state must not contain TEAA Contract Core');
  assert.equal(stateJson.includes('$0.05/M'), false, 'fresh state must not contain $0.05/M pricing');
  assert.equal(/local gpu/i.test(stateJson), false, 'fresh state must not advertise local GPU engine');
  assert.equal(teloginsJson.includes('$0.05/M'), false, '/api/telogins must not contain $0.05/M pricing');
  assert.equal(/local gpu/i.test(teloginsJson), false, '/api/telogins must not advertise local GPU fallback');

  const dagLead = state.leads.find((lead) => lead.id === 'lead-dag');
  assert.ok(dagLead, 'expected lead-dag in preview state');
  assert.equal(dagLead.name, 'Contract Core');
  assert.equal(state.providers?.teci?.note, 'Optional hosted TECI research preview (off by default)');
});

test('web/ carries subtle topbar Beta badge, hides BYO Local card, omits Local Pool (teci-local), and README leads with TUI', () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, 'web', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT_DIR, 'web', 'app.css'), 'utf8');
  const js = fs.readFileSync(path.join(ROOT_DIR, 'web', 'app.js'), 'utf8');
  const readme = fs.readFileSync(path.join(ROOT_DIR, 'README.md'), 'utf8');

  const topbarMatch = html.match(/<header class="stage-topbar">[\s\S]*?<\/header>/);
  assert.ok(topbarMatch, 'expected stage-topbar header in web/index.html');
  assert.match(topbarMatch[0], /class="gui-beta-badge"[^>]*>Beta<\/span>/, 'topbar must carry subtle Beta badge');
  assert.match(css, /\.gui-beta-badge\s*\{/, 'web/app.css must style .gui-beta-badge');

  assert.match(
    html,
    /<section class="teci-key-card hidden" hidden[^>]*aria-label="Optional BYO Local/,
    'BYO Local card must be hidden in web/index.html per D151'
  );
  assert.equal(html.includes('Local Pool'), false, 'web/index.html must not show Local Pool');
  assert.equal(js.includes('Local Pool'), false, 'web/app.js must not show Local Pool');
  assert.equal(html.includes('value="teci-local"'), false, 'web/index.html must not offer teci-local option');
  assert.equal(js.includes('data-pol="teci-local"'), false, 'web/app.js must not render teci-local policy button');
  assert.equal(js.includes('Local GPU (:18088)'), false, 'web/app.js must not display Local GPU (:18088)');

  const head = readme.split('\n').slice(0, 35).join('\n');
  assert.match(head, /Terminal Agent Harness/i, 'README headline must lead with Terminal UI');
  assert.match(head, /npm install -g @toolsenabled\/teharness/, 'README Quickstart must lead with npm install -g');
  assert.match(head, /^teharness$/m, 'README Quickstart must lead with bare teharness command');
  assert.equal(/Desktop GUI|npx @toolsenabled\/teharness app/i.test(head), false, 'README hero/Quickstart must not promote Desktop GUI');
});
