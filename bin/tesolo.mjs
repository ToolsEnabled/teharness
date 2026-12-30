#!/usr/bin/env node
/**
 * Cross-platform entrypoint for the bundled TESolo single-agent harness.
 * Works identically on macOS (Apple Silicon & Intel), Windows x64, and Linux x64
 * with zero external ~/.local/share/tesolo pre-install required.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PKG_ROOT = path.resolve(__dirname, '..');

function resolveTesoloRoot(env = process.env) {
  const override = String(env.TESOLO_ROOT || '').trim();
  if (override && fs.existsSync(path.join(override, 'tesolo_native.py'))) {
    return path.resolve(override);
  }
  const bundled = path.join(PKG_ROOT, 'tesolo');
  if (fs.existsSync(path.join(bundled, 'tesolo_native.py'))) {
    return bundled;
  }
  return bundled;
}

function resolveInstanceManagerScript(env = process.env) {
  const explicit = String(env.TE_INSTANCE_MANAGER_BIN || env.TEGPU_BIN || '').trim();
  if (explicit && fs.existsSync(explicit)) {
    return { command: explicit, prefixArgs: [] };
  }
  const bundledJs = path.join(PKG_ROOT, 'bin', 'instance-manager.mjs');
  if (fs.existsSync(bundledJs)) {
    return { command: process.execPath, prefixArgs: [bundledJs] };
  }
  return null;
}

function fallbackFindPython(env = process.env) {
  const explicit = String(env.TEHARNESS_PYTHON || env.TESOLO_PYTHON || env.TEGPU_PYTHON || '').trim();
  const candidates = [];
  if (explicit) candidates.push({ command: explicit, prefix: [] });
  if (process.platform === 'darwin') {
    candidates.push({ command: '/opt/homebrew/bin/python3', prefix: [] });
    candidates.push({ command: '/usr/local/bin/python3', prefix: [] });
  }
  if (process.platform === 'win32') {
    candidates.push({ command: 'py', prefix: ['-3'] });
    candidates.push({ command: 'python', prefix: [] });
  } else {
    candidates.push({ command: 'python3', prefix: [] });
    if (process.platform !== 'darwin') {
      candidates.push({ command: '/usr/bin/python3', prefix: [] });
    }
  }
  const probe = 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)';
  for (const cand of candidates) {
    if (process.platform === 'win32' && /windowsapps/i.test(cand.command)) continue;
    try {
      const r = spawnSync(cand.command, [...cand.prefix, '-c', probe], { stdio: 'ignore', timeout: 5000 });
      if (r.status === 0) return cand;
    } catch {}
  }
  return null;
}

async function resolvePythonExecutable(env = process.env) {
  const sharedPath = path.join(__dirname, 'lib', 'resolve-python.mjs');
  if (fs.existsSync(sharedPath)) {
    try {
      const mod = await import(pathToFileURL(sharedPath).href);
      const exe = mod.findPython({ env, appRoot: PKG_ROOT });
      if (exe) return { command: exe, prefix: [] };
      const msg = typeof mod.formatMissingPythonError === 'function'
        ? mod.formatMissingPythonError(process.platform)
        : 'Python 3.10+ is required to run TESolo.';
      process.stderr.write(`${msg}\n`);
      process.exit(1);
    } catch (err) {
      process.stderr.write(`${err?.message || err}\n`);
      process.exit(1);
    }
  }
  const found = fallbackFindPython(env);
  if (!found) {
    process.stderr.write(
      'Python 3.10 or newer is required to run TESolo. ' +
      'Install Python 3.10+ or set TEHARNESS_PYTHON=/path/to/python3.\n'
    );
    process.exit(1);
  }
  return found;
}

function execChild(command, args, env) {
  const child = spawn(command, args, { stdio: 'inherit', env });
  child.on('error', (err) => {
    process.stderr.write(`tesolo: failed to start ${command}: ${err?.message || err}\n`);
    process.exit(1);
  });
  child.on('exit', (code, signal) => {
    if (signal) {
      try { process.kill(process.pid, signal); } catch {}
      process.exit(128);
    }
    process.exit(code ?? 0);
  });
}

async function main() {
  const rawArgs = process.argv.slice(2);
  const env = { ...process.env };
  const tesoloRoot = resolveTesoloRoot(env);
  const nativeScript = path.join(tesoloRoot, 'tesolo_native.py');

  env.TESOLO_ROOT = tesoloRoot;
  if (!env.TEHARNESS_ROOT) env.TEHARNESS_ROOT = PKG_ROOT;
  if (!env.PYTHONUTF8) env.PYTHONUTF8 = '1';
  const voiceWorker = path.join(PKG_ROOT, 'server', 'lib', 'te-voice-worker.py');
  if (!env.TE_VOICE_WORKER_PATH && fs.existsSync(voiceWorker)) {
    env.TE_VOICE_WORKER_PATH = voiceWorker;
  }

  let args = rawArgs.slice();
  if (args[0] === '--classic' || args[0] === '--native' || args[0] === '--cli') {
    args.shift();
  }

  const head = args[0] || '';
  if (head === 'codex' || head === 'grok' || head === 'gemini' || head === 'claude') {
    args = ['--provider', ...args];
  } else if (
    head === 'tools' || head === 'toolsenabled' || head === 'nebius' ||
    head === 'colab' || head === 'desktop' || head === 'join' || head === 'preset'
  ) {
    const im = resolveInstanceManagerScript(env);
    if (im) {
      execChild(im.command, [...im.prefixArgs, 'solo', ...args], env);
      return;
    }
  } else if (
    args.length === 0 &&
    process.stdin.isTTY &&
    process.stdout.isTTY &&
    env.TESOLO_DIRECT_CHAT !== '1'
  ) {
    const im = resolveInstanceManagerScript(env);
    if (im) {
      execChild(im.command, [...im.prefixArgs, 'solo'], env);
      return;
    }
  }

  if (!fs.existsSync(nativeScript)) {
    process.stderr.write(`tesolo: bundled harness not found at ${nativeScript}\n`);
    process.exit(1);
  }

  const py = await resolvePythonExecutable(env);
  execChild(py.command, [...py.prefix, '-X', 'utf8', '-EsB', nativeScript, ...args], env);
}

main();
