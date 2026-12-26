import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PYTHON_BOOTSTRAP_MANIFEST,
  findPython,
  formatMissingPythonError,
  isStubPythonPath,
  isSuitablePython,
} from '../bin/lib/resolve-python.mjs';

test('isStubPythonPath skips macOS Xcode CLT stub and Windows Store alias stub', () => {
  assert.equal(isStubPythonPath('/usr/bin/python3', 'darwin'), true);
  assert.equal(isStubPythonPath('/usr/bin/python', 'darwin'), true);
  assert.equal(isStubPythonPath('/opt/homebrew/bin/python3', 'darwin'), false);
  assert.equal(isStubPythonPath('/usr/bin/python3', 'linux'), false);
  assert.equal(isStubPythonPath('C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\python3.exe', 'win32'), true);
  assert.equal(isStubPythonPath('C:\\Python312\\python.exe', 'win32'), false);
});

test('PYTHON_BOOTSTRAP_MANIFEST carries valid 64-hex SHA-256 digests for all targets', () => {
  assert.match(PYTHON_BOOTSTRAP_MANIFEST.version, /^3\.\d+\.\d+$/);
  for (const target of [
    'aarch64-apple-darwin',
    'x86_64-apple-darwin',
    'x86_64-unknown-linux-gnu',
    'aarch64-unknown-linux-gnu',
    'win32-amd64',
    'win32-arm64',
  ]) {
    assert.match(PYTHON_BOOTSTRAP_MANIFEST.sha256[target], /^[0-9a-f]{64}$/, target);
  }
});

test('findPython prefers bundled runtime over PATH and rejects unusable TEHARNESS_PYTHON override', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-py-resolve-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bundled = path.join(dir, 'bundle', 'runtime', 'python', 'bin', 'python3');
  const pathPy = path.join(dir, 'sysbin', 'python3');
  fs.mkdirSync(path.dirname(bundled), { recursive: true });
  fs.mkdirSync(path.dirname(pathPy), { recursive: true });
  fs.writeFileSync(bundled, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(pathPy, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const calls = [];
  const fakeSpawn = (exe) => {
    calls.push(exe);
    return { status: 0 };
  };

  const found = findPython({
    platform: 'darwin',
    env: { HOME: dir, PATH: `/usr/bin:${path.dirname(pathPy)}`, TEHARNESS_BUNDLE_ROOT: path.join(dir, 'bundle') },
    spawnSyncFn: fakeSpawn,
  });
  assert.equal(found, bundled);
  assert.ok(!calls.includes('/usr/bin/python3'), 'must never execute macOS /usr/bin/python3 stub');

  assert.throws(
    () => findPython({
      platform: 'linux',
      env: { TEHARNESS_PYTHON: path.join(dir, 'does-not-exist') },
      spawnSyncFn: fakeSpawn,
    }),
    /not a working Python 3\.10\+/,
  );
});

test('findPython locates real Python 3.10+ on this host and formats clear missing errors', () => {
  const hostPy = findPython();
  if (hostPy) {
    assert.equal(isSuitablePython(hostPy), true);
  }
  assert.match(formatMissingPythonError('darwin'), /brew install python/);
  assert.match(formatMissingPythonError('win32'), /python\.org/);
  assert.match(formatMissingPythonError('linux'), /TEHARNESS_PYTHON/);
});
