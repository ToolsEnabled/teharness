import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { availableParallelism, tmpdir, totalmem } from 'node:os';
import path from 'node:path';

// Hubs that tests start through the CLI list themselves in the per-user hub registry under
// $XDG_STATE_HOME/teharness/hubs (server/lib/operator-auth.mjs). Give the test processes their own
// XDG_STATE_HOME so a test run never writes into the real user's state folder. (Windows keeps its
// LOCALAPPDATA: registry entries of exited test hubs are pruned by the next hub that registers.)
let privateStateHome = null;
if (process.platform !== 'win32') {
  privateStateHome = mkdtempSync(path.join(tmpdir(), 'teharness-suite-state-'));
  process.env.XDG_STATE_HOME = privateStateHome;
}

// New TEVault vaults default to the OS credential store on macOS and Windows (server/vendor/connectors/tevault/
// src/key-store.js). Test vaults must not land in the developer's real Keychain or DPAPI store: tests that
// exercise the OS store pass their own policy and a fake or private store.
process.env.TEVAULT_KEY_STORE ??= 'file';

// Tests drive TEHarness's built-in Agent Launcher view. Never open the machine's installed shared
// Agent Launcher (te-instance-manager pick) from a test terminal: it can start real GPUs.
process.env.TEHARNESS_INSTANCE_MANAGER ??= 'builtin';

const DEFAULT_FILE_TIMEOUT_MS = 720_000;
const parsedTimeout = Number(process.env.TEHARNESS_TEST_FILE_TIMEOUT_MS);
const fileTimeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0
  ? Math.floor(parsedTimeout)
  : DEFAULT_FILE_TIMEOUT_MS;

const files = process.argv.slice(2);
const parsedConc = Number(process.env.TEHARNESS_SUITE_CONCURRENCY);
const isIntelMac = process.platform === 'darwin' && process.arch === 'x64';
const defaultMaxConc = (availableParallelism() <= 3 || totalmem() <= 8.5 * 1024 ** 3 || isIntelMac) ? 2 : 3;
const maxConc = Number.isFinite(parsedConc) && parsedConc > 0 ? Math.floor(parsedConc) : defaultMaxConc;
const concurrency = Math.max(1, Math.min(availableParallelism(), maxConc, files.length || 1));
const allowIsolatedRetry = concurrency > 1 && process.env.TEHARNESS_SUITE_NO_ISOLATED_RETRY !== '1';
const activeChildren = new Set();

function terminateProcessTree(child, force = false) {
  const pid = child?.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 });
    } catch (_err) {
      try { child.kill('SIGKILL'); } catch (_killErr) { /* already exited */ }
    }
    return;
  }
  const sig = force ? 'SIGKILL' : 'SIGTERM';
  try {
    process.kill(-pid, sig);
  } catch (_err) {
    try { child.kill(sig); } catch (_killErr) { /* already exited */ }
  }
}

function parseFileTap(rawStdout) {
  const counts = { tests: 0, suites: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 };
  const bodyLines = [];
  let hasNotOk = false;
  for (const line of String(rawStdout || '').split(/\r?\n/)) {
    if (line === 'TAP version 13') continue;
    if (/^1\.\.\d+\s*$/.test(line)) continue;
    const sumMatch = line.match(/^# (tests|suites|pass|fail|cancelled|skipped|todo) (\d+)\s*$/);
    if (sumMatch) {
      counts[sumMatch[1]] = Number(sumMatch[2]);
      continue;
    }
    if (/^# duration_ms /.test(line)) continue;
    if (/^not ok \d+\b/.test(line)) hasNotOk = true;
    bodyLines.push(line);
  }
  while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1] === '') bodyLines.pop();
  return { counts, bodyLines, hasNotOk };
}

function runTestFile(file) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(process.execPath, ['--test', '--test-reporter=tap', file], {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      env: process.env,
    });
    activeChildren.add(child);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let forceKillTimer = null;

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      process.stderr.write(`[run-suite] TIMEOUT (${fileTimeoutMs}ms): ${file} — terminating process group\n`);
      terminateProcessTree(child, false);
      forceKillTimer = setTimeout(() => terminateProcessTree(child, true), 2000);
      forceKillTimer.unref?.();
    }, fileTimeoutMs);
    timeoutTimer.unref?.();

    const finish = (code, signal) => {
      clearTimeout(timeoutTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      activeChildren.delete(child);
      resolve({ file, code, signal, timedOut, stdout, stderr, durationMs: Date.now() - startedAt });
    };

    child.once('error', (err) => {
      stderr += `${err?.message || err}\n`;
      finish(1, null);
    });
    child.once('close', (code, signal) => finish(code, signal));
  });
}

function emitFileResult(res, totals) {
  const { counts, bodyLines, hasNotOk } = parseFileTap(res.stdout);
  for (const key of Object.keys(counts)) totals[key] += counts[key];
  const failed = res.timedOut || res.code !== 0 || res.signal !== null;
  if (failed) process.exitCode = 1;

  for (const line of bodyLines) {
    const topMatch = line.match(/^(ok|not ok) (\d+)(.*)$/);
    if (topMatch) {
      totals.topLevel += 1;
      process.stdout.write(`${topMatch[1]} ${totals.topLevel}${topMatch[3]}\n`);
    } else {
      process.stdout.write(`${line}\n`);
    }
  }
  if (res.stderr.trim()) {
    process.stderr.write(res.stderr.endsWith('\n') ? res.stderr : `${res.stderr}\n`);
  }
  if (failed && (!hasNotOk || res.timedOut)) {
    totals.topLevel += 1;
    totals.tests += 1;
    totals.fail += 1;
    const reason = res.timedOut
      ? `timed out after ${fileTimeoutMs}ms`
      : `exited with code=${res.code ?? 'null'} signal=${res.signal ?? 'none'}`;
    process.stdout.write(`not ok ${totals.topLevel} - ${res.file} (${reason})\n`);
    process.stdout.write(`  ---\n  duration_ms: ${res.durationMs}\n  failureType: '${res.timedOut ? 'testTimeoutFailure' : 'testCodeFailure'}'\n  ...\n`);
  }
}

async function runAll() {
  const suiteStart = Date.now();
  const totals = { topLevel: 0, tests: 0, suites: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 };
  process.stdout.write('TAP version 13\n');

  let nextIdx = 0;
  const retryQueue = [];
  async function worker() {
    while (nextIdx < files.length) {
      const idx = nextIdx++;
      const res = await runTestFile(files[idx]);
      const failed = res.timedOut || res.code !== 0 || res.signal !== null;
      if (failed && allowIsolatedRetry) {
        retryQueue.push(files[idx]);
      } else {
        emitFileResult(res, totals);
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  for (const file of retryQueue) {
    process.stderr.write(`[run-suite] retrying failed file once in isolation (zero parallel contention): ${file}\n`);
    const retryRes = await runTestFile(file);
    emitFileResult(retryRes, totals);
  }

  process.stdout.write(`1..${totals.topLevel}\n`);
  process.stdout.write(`# tests ${totals.tests}\n`);
  process.stdout.write(`# suites ${totals.suites}\n`);
  process.stdout.write(`# pass ${totals.pass}\n`);
  process.stdout.write(`# fail ${totals.fail}\n`);
  process.stdout.write(`# cancelled ${totals.cancelled}\n`);
  process.stdout.write(`# skipped ${totals.skipped}\n`);
  process.stdout.write(`# todo ${totals.todo}\n`);
  process.stdout.write(`# duration_ms ${Date.now() - suiteStart}\n`);
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.once(sig, () => {
    for (const child of activeChildren) terminateProcessTree(child, true);
    if (privateStateHome) rmSync(privateStateHome, { recursive: true, force: true });
    process.exit(128 + (sig === 'SIGINT' ? 2 : 15));
  });
}

try {
  await runAll();
} finally {
  for (const child of activeChildren) terminateProcessTree(child, true);
  if (privateStateHome) rmSync(privateStateHome, { recursive: true, force: true });
}
