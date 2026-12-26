#!/usr/bin/env node
// Cross-platform entrypoint for ToolsEnabled Instance Manager (`instance-manager` / `te-instance-manager`).
// Invokes the bundled Python CLI (`instance-manager/cli/te-instance-manager`) with shared Python 3.10+
// resolution and zero external ~/.local/share/{tesolo,tegpu} prerequisite.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PKG_ROOT = path.resolve(__dirname, '..');
const IM_ROOT = path.join(PKG_ROOT, 'instance-manager');
const CLI_PATH = path.join(IM_ROOT, 'cli', 'te-instance-manager');
const PICKER_PATH = path.join(IM_ROOT, 'cli', 'im_picker.py');

function isStubPythonFallback(exePath, platform = process.platform) {
  if (!exePath || typeof exePath !== 'string') return true;
  const trimmed = exePath.trim();
  if (!trimmed) return true;
  if (platform === 'darwin') {
    const norm = trimmed.replace(/\/+/g, '/');
    if (norm === '/usr/bin/python3' || norm === '/usr/bin/python') return true;
  }
  if (platform === 'win32') {
    if (trimmed.replace(/\//g, '\\').toLowerCase().includes('\\microsoft\\windowsapps\\')) return true;
  }
  return false;
}

function isUsablePythonFallback(exePath, platform = process.platform) {
  if (!exePath || isStubPythonFallback(exePath, platform)) return false;
  try {
    const st = fs.statSync(exePath);
    if (!st.isFile()) return false;
    if (platform !== 'win32') fs.accessSync(exePath, fs.constants.X_OK);
  } catch {
    return false;
  }
  const res = spawnSync(exePath, ['-ISB', '-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)'], {
    stdio: 'ignore',
    timeout: 5000,
    windowsHide: true,
  });
  return Boolean(res && res.status === 0 && !res.error);
}

function fallbackFindPython(env = process.env, platform = process.platform) {
  const explicit = env.TEHARNESS_PYTHON || env.TEGPU_PYTHON || env.TESOLO_PYTHON || '';
  if (explicit.trim()) {
    if (!isUsablePythonFallback(explicit.trim(), platform)) {
      throw new Error(`Configured Python (${explicit.trim()}) is not a working Python 3.10+ interpreter.`);
    }
    return explicit.trim();
  }
  const candidates = [];
  const exeRel = platform === 'win32' ? 'python.exe' : path.join('bin', 'python3');
  if (env.TEHARNESS_BUNDLE_ROOT) {
    candidates.push(path.join(env.TEHARNESS_BUNDLE_ROOT, 'runtime', 'python', exeRel));
  }
  candidates.push(path.join(PKG_ROOT, 'runtime', 'python', exeRel));
  if (path.basename(PKG_ROOT) === 'app') {
    candidates.push(path.join(path.dirname(PKG_ROOT), 'runtime', 'python', exeRel));
  }
  if (platform === 'darwin') {
    candidates.push(
      '/opt/homebrew/bin/python3',
      '/opt/homebrew/opt/python@3.13/bin/python3',
      '/opt/homebrew/opt/python@3.12/bin/python3',
      '/usr/local/bin/python3',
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
    for (const name of names) candidates.push(path.join(clean, name));
  }
  const seen = new Set();
  for (const cand of candidates) {
    if (!cand || seen.has(cand)) continue;
    seen.add(cand);
    if (isUsablePythonFallback(cand, platform)) return cand;
  }
  if (platform === 'win32') {
    try {
      const py = spawnSync('py', ['-3', '-c', 'import sys; print(sys.executable)'], {
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
      });
      const exe = py?.status === 0 ? String(py.stdout || '').trim().split(/\r?\n/)[0]?.trim() : '';
      if (exe && isUsablePythonFallback(exe, platform)) return exe;
    } catch {}
  }
  return null;
}

async function resolvePython() {
  const resolverPath = path.join(__dirname, 'lib', 'resolve-python.mjs');
  if (fs.existsSync(resolverPath)) {
    const mod = await import(new URL('./lib/resolve-python.mjs', import.meta.url));
    if (typeof mod.findPython === 'function') {
      const py = mod.findPython({ env: process.env, platform: process.platform, appRoot: PKG_ROOT });
      if (!py) {
        const msg = typeof mod.formatMissingPythonError === 'function'
          ? mod.formatMissingPythonError(process.platform)
          : 'Python 3.10 or newer is required to run Instance Manager.';
        throw new Error(msg);
      }
      return py;
    }
  }
  const py = fallbackFindPython(process.env, process.platform);
  if (!py) {
    throw new Error('Python 3.10 or newer is required to run Instance Manager. Install Python 3.10+ or set TEHARNESS_PYTHON.');
  }
  return py;
}

function firstExisting(candidates) {
  for (const cand of candidates) {
    if (cand && fs.existsSync(cand)) return cand;
  }
  return '';
}

async function main() {
  if (!fs.existsSync(CLI_PATH)) {
    console.error(`instance-manager: bundled CLI missing at ${CLI_PATH}`);
    process.exit(1);
  }
  let python;
  try {
    python = await resolvePython();
  } catch (err) {
    console.error(`instance-manager: ${err?.message || err}`);
    process.exit(1);
  }

  const tesoloDir = process.env.TEGPU_TESOLO_DIR || process.env.TESOLO_ROOT || firstExisting([
    path.join(PKG_ROOT, 'tesolo'),
    path.join(PKG_ROOT, '..', 'staging-tesolo', 'tesolo'),
  ]);
  const physicsCatalog = process.env.TEGPU_PHYSICS_CATALOG || firstExisting([
    path.join(PKG_ROOT, 'server', 'lib', 'im-presets-physics.v1.json'),
    path.join(PKG_ROOT, '..', 'repo', 'server', 'lib', 'im-presets-physics.v1.json'),
    path.join(IM_ROOT, 'catalog', 'im-presets-physics.v1.json'),
  ]);

  const childEnv = {
    ...process.env,
    PYTHONDONTWRITEBYTECODE: '1',
    TEGPU_ROOT: process.env.TEGPU_ROOT || IM_ROOT,
    TEGPU_PICKER_BIN: process.env.TEGPU_PICKER_BIN || PICKER_PATH,
    ...(tesoloDir ? { TEGPU_TESOLO_DIR: tesoloDir } : {}),
    ...(physicsCatalog ? { TEGPU_PHYSICS_CATALOG: physicsCatalog } : {}),
  };

  const child = spawn(python, ['-EsB', CLI_PATH, ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: childEnv,
  });

  const signals = process.platform === 'win32' ? ['SIGTERM', 'SIGINT'] : ['SIGHUP', 'SIGTERM', 'SIGINT'];
  const listeners = new Map();
  for (const sig of signals) {
    const forward = () => {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill(sig); } catch {}
      }
    };
    listeners.set(sig, forward);
    process.on(sig, forward);
  }
  child.on('error', (err) => {
    console.error(`instance-manager: could not run ${python}: ${err.message}`);
    process.exit(1);
  });
  child.on('exit', (code, sig) => {
    for (const [name, fn] of listeners) process.off(name, fn);
    if (sig) process.exit(128 + (os.constants.signals[sig] || 1));
    process.exit(code ?? 0);
  });
}

main();
