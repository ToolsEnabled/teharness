// Shared cross-platform Python 3.10+ resolver for bundled TESolo, Instance Manager,
// embedded PTY host, and connectors. Zero external dependencies.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const MIN_PYTHON_VERSION = Object.freeze([3, 10]);

// Pinned SHA-256 private Python runtimes (matching https://toolsenabled.ai/gpu and /gpu.ps1).
// Used by standalone installers when the host lacks a non-stub Python >= 3.10.
export const PYTHON_BOOTSTRAP_MANIFEST = Object.freeze({
  version: '3.14.11',
  release: '20261215',
  posixBaseUrl: 'https://github.com/astral-sh/python-build-standalone/releases/download',
  windowsBaseUrl: 'https://www.python.org/ftp/python',
  sha256: Object.freeze({
    'aarch64-apple-darwin': '31560ea435133f1f81691492e56a84471e618ce242a835eb87e24c79c57c993c',
    'x86_64-apple-darwin': '9e108fdb39f20ebcd1e618c3ece8d34e9b98731429e5f81729c867e94604b191',
    'x86_64-unknown-linux-gnu': 'af8720bd1e0d71d84f3da6cbf0d8ac93fc1bc381e868f173c880a3f134bd0b19',
    'aarch64-unknown-linux-gnu': '0d5e1d3b73331d78d11d2d8653f20fb6efb1ac2fac62845cd7fdd87dc2da2758',
    'x86_64-unknown-linux-musl': '9e78ba6b59e5d13fc9055d96908a6c15611e414d89ef9513debc6e5e7159f8f4',
    'aarch64-unknown-linux-musl': 'a9c3edce9dbf8ebebabec2f3c4cae02953f2f4d85bb6d9ae1962bf614720a56e',
    'win32-amd64': '516a66eb4ac3e0ae7d3ec16ae637f7857b4e7e50bfd7655a66a3c483cfbc8c47',
    'win32-arm64': '1ee103a939207ca6a08889709bdb9b671cad97e15b41a67100794fcdac8cf915',
  }),
});

const PROBE_CODE_POSIX = [
  'import sys',
  'sys.exit(1) if sys.version_info < (3, 10) else None',
  'import asyncio, dataclasses, hashlib, http.client, json, pathlib, sqlite3, ssl, subprocess, tarfile, tempfile, threading, urllib.request, zipfile',
].join('\n');

const PROBE_CODE_WIN32 = [
  'import sys',
  'sys.exit(1) if (sys.version_info < (3, 10) or sys.maxsize < 2**32) else None',
  'import asyncio, dataclasses, hashlib, http.client, json, msvcrt, pathlib, ssl, subprocess, tarfile, tempfile, threading, urllib.request, winreg, zipfile',
].join('\n');

/**
 * Returns true if exePath is a known OS stub that triggers an interactive install prompt
 * instead of running Python (macOS Xcode CLT stub, Windows Microsoft Store alias stub).
 */
export function isStubPythonPath(exePath, platform = process.platform) {
  if (!exePath || typeof exePath !== 'string') return true;
  const trimmed = exePath.trim();
  if (!trimmed) return true;
  if (platform === 'darwin') {
    const norm = trimmed.replace(/\/+/g, '/');
    if (norm === '/usr/bin/python3' || norm === '/usr/bin/python') return true;
  }
  if (platform === 'win32') {
    const lower = trimmed.replace(/\//g, '\\').toLowerCase();
    if (lower.includes('\\microsoft\\windowsapps\\')) return true;
  }
  return false;
}

function isFileExecutable(filePath, { fsMod = fs, platform = process.platform } = {}) {
  try {
    const st = fsMod.statSync(filePath);
    if (!st.isFile()) return false;
    if (platform === 'win32') return true;
    fsMod.accessSync(filePath, fsMod.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function isSuitablePython(exePath, {
  platform = process.platform,
  fsMod = fs,
  spawnSyncFn = spawnSync,
  timeoutMs = 5000,
} = {}) {
  if (!exePath || isStubPythonPath(exePath, platform)) return false;
  if (!isFileExecutable(exePath, { fsMod, platform })) return false;
  const probe = platform === 'win32' ? PROBE_CODE_WIN32 : PROBE_CODE_POSIX;
  try {
    const res = spawnSyncFn(exePath, ['-ISB', '-c', probe], {
      stdio: 'ignore',
      timeout: timeoutMs,
      windowsHide: true,
    });
    return res && res.status === 0 && !res.error;
  } catch {
    return false;
  }
}

function collectBundledCandidates({ env = process.env, platform = process.platform, fsMod = fs, pathMod = path, appRoot = null } = {}) {
  const out = [];
  const exeRel = platform === 'win32' ? pathMod.join('python.exe') : pathMod.join('bin', 'python3');
  const addRuntimeDir = (dir) => {
    if (!dir) return;
    out.push(pathMod.join(dir, 'runtime', 'python', exeRel));
  };
  if (env.TEHARNESS_BUNDLE_ROOT) addRuntimeDir(env.TEHARNESS_BUNDLE_ROOT);
  const resolvedAppRoot = appRoot || pathMod.resolve(pathMod.dirname(fileURLToPath(import.meta.url)), '../..');
  if (pathMod.basename(resolvedAppRoot) === 'app') {
    addRuntimeDir(pathMod.dirname(resolvedAppRoot));
  }
  addRuntimeDir(resolvedAppRoot);

  // Persistent standalone private Python locations (kept outside program dir so upgrades preserve them).
  if (platform === 'win32') {
    const localApp = env.LOCALAPPDATA || '';
    if (localApp) {
      const pyBase = pathMod.join(localApp, 'Programs', 'TEHarness-Python');
      out.push(pathMod.join(pyBase, `python-${PYTHON_BOOTSTRAP_MANIFEST.version}-embed-amd64`, 'python.exe'));
      out.push(pathMod.join(pyBase, `python-${PYTHON_BOOTSTRAP_MANIFEST.version}-embed-arm64`, 'python.exe'));
      out.push(pathMod.join(localApp, 'Programs', 'TEHarness', 'runtime', 'python', 'python.exe'));
    }
    const home = env.USERPROFILE || env.HOME || '';
    if (home) {
      const tegpuPy = pathMod.join(home, '.local', 'share', 'tegpu', 'pythons');
      out.push(pathMod.join(tegpuPy, `python-${PYTHON_BOOTSTRAP_MANIFEST.version}-embeddable-amd64`, 'python.exe'));
    }
  } else {
    const home = env.HOME || os.homedir() || '';
    const prefix = env.TEHARNESS_PREFIX || (home ? pathMod.join(home, '.local') : '');
    const dirsToScan = [];
    if (prefix) dirsToScan.push(pathMod.join(prefix, 'lib', 'teharness-python'));
    if (home) {
      dirsToScan.push(pathMod.join(home, '.local', 'lib', 'teharness-python'));
      dirsToScan.push(pathMod.join(home, '.local', 'share', 'teharness', 'runtime', 'pythons'));
      dirsToScan.push(pathMod.join(home, '.local', 'share', 'tegpu', 'pythons'));
    }
    for (const parent of dirsToScan) {
      try {
        for (const entry of fsMod.readdirSync(parent).sort().reverse()) {
          out.push(pathMod.join(parent, entry, 'bin', 'python3'));
        }
      } catch {}
    }
  }
  return out;
}

function collectPathCandidates({ env = process.env, platform = process.platform, pathMod = path } = {}) {
  const out = [];
  if (platform === 'darwin') {
    out.push(
      '/opt/homebrew/bin/python3',
      '/opt/homebrew/opt/python@3.13/bin/python3',
      '/opt/homebrew/opt/python@3.12/bin/python3',
      '/usr/local/bin/python3',
      '/usr/local/opt/python@3.13/bin/python3',
      '/usr/local/opt/python@3.12/bin/python3',
      '/Library/Frameworks/Python.framework/Versions/Current/bin/python3',
    );
  }
  const names = platform === 'win32'
    ? ['python.exe', 'python3.exe']
    : ['python3', 'python3.14', 'python3.13', 'python3.12', 'python3.11', 'python3.10'];
  const rawPath = env.PATH || env.Path || '';
  const sep = platform === 'win32' ? ';' : ':';
  for (const dir of rawPath.split(sep)) {
    const clean = dir.trim().replace(/^"|"$/g, '');
    if (!clean) continue;
    for (const name of names) {
      out.push(pathMod.join(clean, name));
    }
  }
  return out;
}

function resolveWindowsPyLauncher({ spawnSyncFn = spawnSync } = {}) {
  try {
    const res = spawnSyncFn('py', ['-3', '-c', 'import sys; print(sys.executable)'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    if (res && res.status === 0 && res.stdout) {
      const exe = res.stdout.trim().split(/\r?\n/)[0]?.trim();
      if (exe) return exe;
    }
  } catch {}
  return null;
}

/**
 * Locate a suitable Python >= 3.10 executable.
 * Throws if an explicit TEHARNESS_PYTHON / TEGPU_PYTHON / TESOLO_PYTHON override is unusable.
 * Returns null if no suitable Python is found on the host.
 */
export function findPython(opts = {}) {
  const {
    env = process.env,
    platform = process.platform,
    fsMod = fs,
    pathMod = path,
    spawnSyncFn = spawnSync,
    appRoot = null,
  } = opts;

  const explicit = env.TEHARNESS_PYTHON || env.TEGPU_PYTHON || env.TESOLO_PYTHON || '';
  if (explicit.trim()) {
    const target = explicit.trim();
    if (!isSuitablePython(target, { platform, fsMod, spawnSyncFn })) {
      throw new Error(`Configured Python (${target}) is not a working Python 3.10+ interpreter with standard library modules.`);
    }
    return target;
  }

  const seen = new Set();
  const candidates = [
    ...collectBundledCandidates({ env, platform, fsMod, pathMod, appRoot }),
    ...collectPathCandidates({ env, platform, pathMod }),
  ];

  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    if (isSuitablePython(candidate, { platform, fsMod, spawnSyncFn })) {
      return candidate;
    }
  }

  if (platform === 'win32') {
    const pyExe = resolveWindowsPyLauncher({ spawnSyncFn });
    if (pyExe && !seen.has(pyExe) && isSuitablePython(pyExe, { platform, fsMod, spawnSyncFn })) {
      return pyExe;
    }
  }

  return null;
}

export function formatMissingPythonError(platform = process.platform) {
  if (platform === 'darwin') {
    return [
      'Python 3.10 or newer is required to run TESolo and Instance Manager.',
      'Install via Homebrew (`brew install python@3.13`), re-run the TEHarness standalone installer (`curl -fsSL https://toolsenabled.ai/install.sh | sh`), or set TEHARNESS_PYTHON=/path/to/python3.',
    ].join(' ');
  }
  if (platform === 'win32') {
    return [
      '64-bit Python 3.10 or newer is required to run TESolo and Instance Manager.',
      'Install Python from https://www.python.org/downloads/windows/ (non-Store installer), re-run the TEHarness Windows installer, or set TEHARNESS_PYTHON=C:\\path\\to\\python.exe.',
    ].join(' ');
  }
  return [
    'Python 3.10 or newer is required to run TESolo and Instance Manager.',
    'Install python3 (3.10+), re-run `curl -fsSL https://toolsenabled.ai/install.sh | sh`, or set TEHARNESS_PYTHON=/path/to/python3.',
  ].join(' ');
}
