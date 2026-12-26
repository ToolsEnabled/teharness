#!/usr/bin/env node
// test_cli_detect_nonblocking.mjs — Verifies PATH-keyed TTL caching, cache invalidation,
// cross-PATH isolation, bounded cache size, and non-blocking async CLI path refresh with
// bounded timeout against stalled FUSE/NFS mounts.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createHarnessServer } from '../server/teharness-server.mjs';

import {
  detectCliOnPath,
  detectAllLocalClis,
  detectLocalClis,
  detectExtraLocalClis,
  invalidateCliPathCache,
  getCliPathCacheStats,
  refreshCliPathCacheAsync,
} from '../server/lib/telogins-local.mjs';

function makeBinDir(t, bins = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-cli-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of bins) {
    const target = path.join(dir, process.platform === 'win32' ? `${name}.exe` : name);
    fs.writeFileSync(target, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    try { fs.chmodSync(target, 0o755); } catch {}
  }
  return dir;
}

test('a cold hub and Settings Test discover a local CLI while the health route stays responsive', async (t) => {
  const dir = makeBinDir(t);
  const stalled = path.join(dir, 'slow PATH');
  const fast = path.join(dir, 'ready PATH');
  fs.mkdirSync(stalled);
  fs.mkdirSync(fast);
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(fast, 'codex.cmd'), '@echo off\r\n"' + process.execPath + '" %*\r\n');
  } else {
    fs.writeFileSync(path.join(fast, 'codex'), '#!/bin/sh\necho 7.1.2\n', { mode: 0o755 });
  }
  const original = process.env.PATH;
  process.env.PATH = [stalled, fast].join(path.delimiter);
  let syncChecks = 0;
  const statSync = fs.statSync;
  t.mock.method(fs, 'statSync', (candidate, ...args) => {
    if ([stalled, fast].includes(path.dirname(String(candidate)))) syncChecks++;
    return statSync(candidate, ...args);
  });
  const hub = createHarnessServer({ host: '127.0.0.1', port: 0, stateDir: path.join(dir, 'state'),
    apiUrl: 'http://127.0.0.1:1', localLlmUrl: 'http://127.0.0.1:1', probeVersionsOnStart: false });
  let release;
  try {
    const { url } = await hub.listen();
    assert.equal(syncChecks, 0, 'hub construction and startup must leave candidate files to asynchronous discovery');
    invalidateCliPathCache();
    const gate = new Promise(resolve => { release = resolve; });
    let observe;
    const observed = new Promise(resolve => { observe = resolve; });
    const stat = fsp.stat;
    t.mock.method(fsp, 'stat', async (candidate, ...args) => {
      if (path.dirname(String(candidate)) === stalled) { observe(); await gate; }
      return stat(candidate, ...args);
    });
    let settingsFinished = false;
    const testResult = fetch(url + '/api/telogins', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'test' }),
    }).then(res => res.json()).finally(() => { settingsFinished = true; });
    await Promise.race([observed, testResult.then(() => assert.fail('Settings skipped asynchronous discovery'))]);
    const health = await fetch(url + '/health');
    assert.equal(health.status, 200);
    await health.text();
    assert.equal(settingsFinished, false, 'health must answer while Settings is still discovering the CLI');
    release();
    const result = await testResult;
    assert.equal(result.ok, true);
    assert.equal(result.telogins.detectedClis.codex.healthy, true);
    assert.equal(result.telogins.detectedClis.codex.version, process.platform === 'win32' ? process.versions.node : '7.1.2');
    assert.equal(syncChecks, 0, 'version probes must launch the executable discovered asynchronously');
  } finally {
    release?.();
    try { await hub.close(); } finally {
      if (original === undefined) delete process.env.PATH;
      else process.env.PATH = original;
      invalidateCliPathCache();
    }
  }
});

test('200 cached CLI lookups use less than 20ms of CPU time and zero synchronous stats', (t) => {
  invalidateCliPathCache();
  const dir = makeBinDir(t, ['claude', 'codex']);
  const env = { PATH: dir };

  // Warm the cache once.
  const initial = detectLocalClis({ env });
  assert.equal(initial.claude.installed, true);
  assert.equal(initial.codex.installed, true);
  assert.equal(initial.agy?.installed ?? initial.antigravity.installed, false);
  assert.equal(initial.grok.installed, false);

  // Spy on fs.statSync to verify 200 repeated lookups make ZERO synchronous stat calls.
  let statCalls = 0;
  const origStatSync = fs.statSync;
  const mockStat = t.mock.method(fs, 'statSync', (...args) => {
    statCalls += 1;
    return origStatSync(...args);
  });

  const t0 = performance.now();
  const cpuStart = process.cpuUsage();
  for (let i = 0; i < 200; i += 1) {
    const all = detectAllLocalClis({ env });
    assert.equal(all.claude.installed, true);
    assert.equal(all.grok.installed, false);
    const one = detectCliOnPath('codex', { env });
    assert.equal(one.installed, true);
  }
  const elapsedMs = performance.now() - t0;
  const cpu = process.cpuUsage(cpuStart);
  const cpuMs = (cpu.user + cpu.system) / 1000;
  mockStat.mock.restore();

  assert.equal(statCalls, 0, 'cached lookups must make zero fs.statSync calls');
  t.diagnostic(`Cached CLI lookups: ${cpuMs.toFixed(2)} ms CPU, ${elapsedMs.toFixed(2)} ms wall`);
  assert.ok(cpuMs < 20, `200 cached CLI lookups used ${cpuMs.toFixed(2)} ms CPU (expected < 20 ms)`);

  // Defensive copy: mutating a returned object never corrupts cached state.
  const copy = detectCliOnPath('claude', { env });
  copy.installed = false;
  copy.location = '/mutated';
  assert.equal(detectCliOnPath('claude', { env }).installed, true);
});

test('different PATH values stay strictly isolated and invalidateCliPathCache clears entries cleanly', (t) => {
  invalidateCliPathCache();
  const dirA = makeBinDir(t, ['claude']);
  const dirB = makeBinDir(t, ['grok']);
  const envA = { PATH: dirA };
  const envB = { PATH: dirB };
  const envEmpty = { PATH: '' };

  assert.equal(detectCliOnPath('claude', { env: envA }).installed, true);
  assert.equal(detectCliOnPath('grok', { env: envA }).installed, false);

  assert.equal(detectCliOnPath('claude', { env: envB }).installed, false);
  assert.equal(detectCliOnPath('grok', { env: envB }).installed, true);

  assert.equal(detectCliOnPath('claude', { env: envEmpty }).installed, false);
  assert.equal(detectCliOnPath('grok', { env: envEmpty }).installed, false);

  // Add grok to dirA: while cached it still reflects prior result; after invalidateCliPathCache() it sees the new binary.
  const grokPath = path.join(dirA, process.platform === 'win32' ? 'grok.exe' : 'grok');
  fs.writeFileSync(grokPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  try { fs.chmodSync(grokPath, 0o755); } catch {}
  assert.equal(detectCliOnPath('grok', { env: envA }).installed, false, 'cached miss holds until invalidated or TTL expires');

  invalidateCliPathCache();
  assert.equal(getCliPathCacheStats().size, 0);
  assert.equal(detectCliOnPath('grok', { env: envA }).installed, true, 'post-invalidation lookup discovers new binary');

  // Verify bounded cache size (<= 256 entries even after 300 distinct keys).
  for (let i = 0; i < 300; i += 1) {
    detectCliOnPath(`synthetic-bin-${i}`, { env: envEmpty });
  }
  const stats = getCliPathCacheStats();
  assert.ok(stats.size <= stats.maxEntries && stats.maxEntries === 256, `cache size ${stats.size} exceeded bound ${stats.maxEntries}`);
  invalidateCliPathCache();
});

const lagBudgetMs = 30;
const runFile = promisify(execFile);
const timingFixture = fileURLToPath(new URL('./fixture-cli-refresh-lag.mjs', import.meta.url));

async function checkColdProbeLag(directory, mode, t) {
  const attempts = [];
  // A synchronous PATH operation fails immediately. Require two independent
  // cold starts over the CPU budget to reject a timing sample.
  for (let trial = 0; trial < 3; trial++) {
    const { stdout } = await runFile(process.execPath, [timingFixture, directory, mode], { timeout: 10000, windowsHide: true });
    const sample = JSON.parse(stdout);
    attempts.push(sample);
    if (sample.syncPathCalls.length) return { ok: false, attempts };
    const slow = attempts.filter(attempt => attempt.maxCpuMs >= lagBudgetMs).length;
    if (slow >= 2) {
      return { ok: false, attempts };
    }
    if (slow === 0) break;
    t.diagnostic(`cold CLI probe ${trial + 1}: active ${sample.activeMs.toFixed(1)} ms, CPU ${sample.cpuMs.toFixed(1)} ms, timer lag ${sample.maxTimerMs.toFixed(1)} ms`);
  }
  return { ok: true, attempts };
}

test('cold discovery detects blocking reads and CPU work and excludes delayed idle wakeups', async (t) => {
  const directory = makeBinDir(t, ['codex']);
  const idle = await checkColdProbeLag(directory, 'idle', t);
  assert.ok(idle.ok && idle.attempts[0].maxTimerMs >= lagBudgetMs, JSON.stringify(idle));
  const blocked = await checkColdProbeLag(directory, 'blocked', t);
  assert.equal(blocked.ok, false, JSON.stringify(blocked));
  assert.deepEqual(blocked.attempts[0].syncPathCalls, ['statSync']);
  const busy = await checkColdProbeLag(directory, 'busy', t);
  assert.equal(busy.ok, false, JSON.stringify(busy));
  assert.equal(busy.attempts.length, 2, 'two cold CPU overruns must fail the guard');
});

test('cold CLI path refresh avoids synchronous PATH I/O and stays below 30ms CPU per sample', async (t) => {
  const directory = makeBinDir(t, ['claude', 'agy', 'aider']);
  const result = await checkColdProbeLag(directory, 'ordinary', t);
  assert.ok(result.ok, `cold CLI probe exceeded ${lagBudgetMs} ms: ${JSON.stringify(result.attempts)}`);
});

test('refreshCliPathCacheAsync populates cache asynchronously with a bounded timeout while other work progresses', async (t) => {
  invalidateCliPathCache();
  const fastDir = makeBinDir(t, ['claude', 'agy', 'aider']);
  const stalledMount = path.join(os.tmpdir(), 'teharness-simulated-stalled-fuse-mount');
  const combinedPath = `${stalledMount}${path.delimiter}${fastDir}`;

  // Keep the process alive while the simulated mount waits for its unrefed timeout.
  const keepAlive = setTimeout(() => {}, 1000);
  let heartbeatWhilePending = false;

  let refreshResult;
  try {
    refreshResult = await refreshCliPathCacheAsync({
      pathEnv: combinedPath,
      timeoutMs: 60,
      statImpl: (target) => {
        if (String(target).startsWith(stalledMount)) {
          setImmediate(() => { heartbeatWhilePending = true; });
          return new Promise(() => {}); // simulates hung FUSE/NFS mount that never resolves
        }
        return fsp.stat(target);
      },
      accessImpl: fsp.access,
    });
  } finally {
    clearTimeout(keepAlive);
  }
  assert.ok(refreshResult.stalledDirs.includes(stalledMount), 'stalled FUSE/NFS dir must be detected and skipped');
  assert.ok(heartbeatWhilePending, 'an independent event-loop turn must run during discovery');
  assert.equal(refreshResult.results.claude.installed, true);
  assert.equal(refreshResult.results.agy.installed, true);
  assert.equal(refreshResult.results.aider.installed, true);
  assert.equal(refreshResult.results.grok.installed, false);
  assert.ok(refreshResult.elapsedMs < 1000, `async refresh should finish swiftly after single dir timeout (${refreshResult.elapsedMs}ms)`);

  // Subsequent sync detectCliOnPath / detectExtraLocalClis against combinedPath hit cache immediately
  // without ever touching the stalled mount synchronously!
  let syncStatOnStalled = 0;
  const origStatSync = fs.statSync;
  const guard = t.mock.method(fs, 'statSync', (p, ...rest) => {
    if (String(p).startsWith(stalledMount)) syncStatOnStalled += 1;
    return origStatSync(p, ...rest);
  });
  try {
    const env = { PATH: combinedPath };
    assert.equal(detectCliOnPath('claude', { env }).installed, true);
    assert.equal(detectCliOnPath('agy', { env }).installed, true);
    assert.equal(detectCliOnPath('grok', { env }).installed, false);
    const extras = detectExtraLocalClis({ env });
    assert.equal(extras.find((e) => e.id === 'aider')?.installed, true);
  } finally {
    guard.mock.restore();
  }
  assert.equal(syncStatOnStalled, 0, 'warmed cache must never call fs.statSync on stalled mount');
  invalidateCliPathCache();
});

test('cold CLI version checks tolerate slow entrypoints without delaying health', { skip: process.platform === 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-cold-cli-'));
  const previous = process.env.PATH;
  for (const bin of ['codex', 'claude', 'grok']) {
    fs.writeFileSync(path.join(dir, bin), '#!/bin/sh\n/bin/sleep 3.25\necho 7.1.2\n', {mode: 0o755});
  }
  process.env.PATH = dir;
  let hub;
  try {
    hub = createHarnessServer({ host: '127.0.0.1', port: 0, stateDir: path.join(dir, 'state'),
      apiUrl: 'http://127.0.0.1:1', localLlmUrl: 'http://127.0.0.1:1', fleetHubEnabled: false });
    const { url } = await hub.listen();
    const health = await fetch(new URL('/health', url), { signal: AbortSignal.timeout(2500) });
    assert.equal(health.status, 200);
    await health.text();
    assert.equal(hub.teloginsStore.getDriverProbes().codex, undefined, 'listener ready before cold CLI result');
    const end = performance.now() + 10000;
    while (!hub.teloginsStore.getDriverProbes().codex && performance.now() < end) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const results = hub.teloginsStore.getDriverProbes();
    for (const p of ['codex', 'claude', 'grok']) {
      assert.equal(results[p]?.healthy, true, p + ' version check: ' + results[p]?.outcome);
      assert.equal(results[p].version, '7.1.2');
    }
  } finally {
    try { await hub?.close(); } finally {
      if (previous === undefined) delete process.env.PATH;
      else process.env.PATH = previous;
      invalidateCliPathCache();
    }
  }
});
