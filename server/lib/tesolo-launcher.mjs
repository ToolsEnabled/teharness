/**
 * tesolo-launcher.mjs — Standalone terminal launcher & command builder for
 * popping TEHarness leads out into standalone TESolo windows (`POST /api/leads/:id/popout-tesolo`).
 *
 * Generic, cross-platform, zero personal paths or hardcoded account details.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LOCAL_GPU_PORT, colabSlotPort } from './model-instances.mjs';
import { findPython3 } from '../../tui/lib/embedded-im.mjs';

import { desktopProcessEnv } from './app-launcher.mjs';
import { effectiveUserHomeDir } from './state-migration.mjs';

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function mapTeharnessProviderToTesolo(rawProvider) {
  const p = String(rawProvider || '').trim().toLowerCase();
  if (p === 'codex') return { tesoloProvider: 'codex', bin: 'codex' };
  if (p === 'claude') return { tesoloProvider: 'claude', bin: 'claude' };
  if (p === 'antigravity' || p === 'agy' || p === 'gemini') return { tesoloProvider: 'gemini', bin: 'agy' };
  if (p === 'grok') return { tesoloProvider: 'grok', bin: 'grok' };
  return { tesoloProvider: null, bin: null };
}

export function mapTesoloProviderToTeharness(rawTesoloProvider) {
  const p = String(rawTesoloProvider || '').trim().toLowerCase();
  if (p === 'codex') return 'codex';
  if (p === 'claude') return 'claude';
  if (p === 'gemini' || p === 'antigravity' || p === 'agy') return 'antigravity';
  if (p === 'grok') return 'grok';
  return 'custom';
}

export function shellQuotePosix(raw) {
  const s = String(raw ?? '');
  if (!s) return "''";
  if (/^[A-Za-z0-9_./:@=-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, "'\\''")}'`;
}

function isUsableExecutable(candidate, platform = process.platform) {
  try {
    const st = fs.statSync(candidate);
    if (!st.isFile()) return false;
    if (platform === 'win32' || /\.(?:mjs|cjs|js|cmd|bat|exe)$/i.test(candidate)) return true;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findExecutableOnPath(name, env = process.env, platform = process.platform) {
  const pathVar = String(env?.PATH || '');
  const names = platform === 'win32' && !/\.(?:exe|cmd|bat)$/i.test(name)
    ? [`${name}.cmd`, `${name}.exe`, name]
    : [name];
  for (const dir of pathVar.split(path.delimiter)) {
    if (!dir) continue;
    for (const nm of names) {
      const candidate = path.join(dir, nm);
      if (isUsableExecutable(candidate, platform)) return candidate;
    }
  }
  return null;
}

export function resolveTesoloExecutable(env = process.env) {
  const explicit = typeof env?.TESOLO_BIN === 'string' ? env.TESOLO_BIN.trim() : '';
  if (explicit) {
    if (/\.(?:mjs|cjs|js)$/i.test(explicit)) return { command: process.execPath, prefixArgs: [explicit] };
    return { command: explicit, prefixArgs: [] };
  }
  if (env?.TEHARNESS_USE_EXTERNAL_TESOLO !== '1') {
    const bundled = path.join(PKG_ROOT, 'bin', 'tesolo.mjs');
    try {
      if (fs.statSync(bundled).isFile()) {
        return { command: process.execPath, prefixArgs: [bundled] };
      }
    } catch {}
  }

  const home = effectiveUserHomeDir(env) || os.homedir();
  const candidates = [
    path.join(home, '.local', 'bin', 'tesolo'),
    path.join(home, '.local', 'share', 'tesolo', 'bin', 'tesolo'),
    path.join(home, '.local', 'bin', 'tesolo-native'),
  ];
  for (const cand of candidates) {
    if (isUsableExecutable(cand)) return { command: cand, prefixArgs: [] };
  }
  const onPath = findExecutableOnPath('tesolo', env) || findExecutableOnPath('tesolo-native', env);
  if (onPath) return { command: onPath, prefixArgs: [] };

  const pyCandidates = [
    path.join(home, '.local', 'share', 'tesolo', 'current', 'tesolo_native.py'),
    path.join(home, '.local', 'share', 'tesolo', 'tesolo_native.py'),
  ];
  for (const pyScript of pyCandidates) {
    try {
      if (fs.statSync(pyScript).isFile()) {
        const py = findPython3(env, fs, path, { platform: process.platform });
        if (py) return { command: py, prefixArgs: ['-EsB', pyScript] };
      }
    } catch {}
  }

  return { command: 'tesolo', prefixArgs: [] };
}

export function slotPortForNumber(slotNum) {
  const n = Number(slotNum);
  if (n === 0) return DEFAULT_LOCAL_GPU_PORT;
  if (Number.isInteger(n) && n >= 1 && n <= 8) return colabSlotPort(n);
  return null;
}

export function buildTesoloPopoutLaunch({
  sid,
  cwd = process.cwd(),
  provider = null,
  model = null,
  effort = null,
  windowBinding = null,
  endpointUrl = null,
  tesoloStateDir = null,
  env = process.env,
} = {}) {
  const exe = resolveTesoloExecutable(env);
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const mapped = mapTeharnessProviderToTesolo(provider);
  const args = [...exe.prefixArgs, '--workspace', resolvedCwd];
  const launchEnv = {};

  if (tesoloStateDir) {
    launchEnv.TESOLO_STATE_HOME = path.resolve(tesoloStateDir);
  }

  if (windowBinding && Number.isInteger(windowBinding.slot)) {
    const port = windowBinding.port || slotPortForNumber(windowBinding.slot) || DEFAULT_LOCAL_GPU_PORT;
    const token = String(windowBinding.adoptToken || windowBinding.windowToken || '');
    args.push('--port', String(port));
    if (windowBinding.model || model) {
      args.push('--model', String(windowBinding.model || model));
    }
    if (token) {
      launchEnv.TESOLO_ADOPT_TOKEN = token;
      launchEnv.TESOLO_WINDOW_TOKEN = token;
      launchEnv.TE_WINDOW_TAG = token;
    }
    launchEnv.TESOLO_INSTANCE_SLOT = String(windowBinding.slot);
    if (windowBinding.target) {
      launchEnv.TESOLO_INSTANCE_TARGET = String(windowBinding.target);
    }
    if (windowBinding.origin) {
      launchEnv.TESOLO_INSTANCE_ORIGIN = String(windowBinding.origin);
    }
    if (windowBinding.model || model) {
      launchEnv.TESOLO_INSTANCE_MODEL = String(windowBinding.model || model);
    }
    const ep = windowBinding.endpointUrl || endpointUrl || `http://127.0.0.1:${port}/v1`;
    launchEnv.TESOLO_INSTANCE_ENDPOINT = ep;
    if (windowBinding.allocationId) {
      launchEnv.TESOLO_ALLOCATION_ID = String(windowBinding.allocationId);
    }
    if (windowBinding.outputLimit && Number(windowBinding.outputLimit) > 0) {
      launchEnv.TESOLO_INSTANCE_OUTPUT_LIMIT = String(windowBinding.outputLimit);
    }
    if (windowBinding.hermesHome) {
      launchEnv.TESOLO_HOME = String(windowBinding.hermesHome);
    }
  } else if (mapped.tesoloProvider) {
    args.push('--provider', mapped.tesoloProvider);
    if (model && typeof model === 'string' && model.trim()) {
      args.push('--model', model.trim());
    }
    if (effort && typeof effort === 'string' && effort.trim() && effort !== 'auto') {
      args.push('--effort', effort.trim());
    }
  } else if (endpointUrl && typeof endpointUrl === 'string' && endpointUrl.trim()) {
    args.push('--endpoint', endpointUrl.trim());
    if (model && typeof model === 'string' && model.trim()) {
      args.push('--model', model.trim());
    }
  }

  if (sid) {
    args.push('--resume', String(sid));
  }

  const envAssigns = Object.entries(launchEnv).map(([k, v]) => `${k}=${shellQuotePosix(v)}`);
  const cmdParts = [exe.command, ...args].map(shellQuotePosix);
  // Omit TESOLO_WINDOW_PID when adoptToken is set so the spawned
  // TESolo process performs atomic win-<token>.json adoption (window_pid: 0 -> os.getpid()).
  const unsetPrefix = windowBinding?.adoptToken ? 'unset TESOLO_WINDOW_PID && ' : '';
  const shellScript = [
    `cd ${shellQuotePosix(resolvedCwd)}`,
    `${unsetPrefix}${[...envAssigns, 'exec', ...cmdParts].join(' ')}`,
  ].join(' && ');

  return {
    command: exe.command,
    args,
    cwd: resolvedCwd,
    launchEnv,
    shellScript,
    launchCommand: shellScript,
  };
}

export function chooseTerminalLauncher({
  shellScript,
  title = 'TESolo',
  cwd = process.cwd(),
  platform = process.platform,
  env = process.env,
  onPath = null,
} = {}) {
  const resolveBin = typeof onPath === 'function'
    ? onPath
    : (name) => findExecutableOnPath(name, env);

  if (platform === 'win32') {
    const wt = resolveBin('wt.exe');
    if (wt) {
      return {
        kind: 'terminal',
        command: wt,
        args: ['-d', cwd, 'cmd.exe', '/k', shellScript],
        label: 'Windows Terminal',
      };
    }
    const comspec = env.ComSpec || env.COMSPEC || 'cmd.exe';
    return {
      kind: 'terminal',
      command: comspec,
      args: ['/c', 'start', title, comspec, '/k', shellScript],
      label: 'cmd.exe',
    };
  }

  if (platform === 'darwin') {
    const osa = resolveBin('osascript') || '/usr/bin/osascript';
    const escaped = String(shellScript || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return {
      kind: 'terminal',
      command: osa,
      args: ['-e', `tell application "Terminal" to do script "${escaped}"`, '-e', 'tell application "Terminal" to activate'],
      label: 'Terminal.app',
    };
  }

  if (!env?.DISPLAY && !env?.WAYLAND_DISPLAY) {
    return {
      kind: 'none',
      command: null,
      args: [],
      label: 'none',
      reason: 'no_gui_display',
    };
  }

  const linuxCandidates = [
    ['ptyxis', (bin) => ({ command: bin, args: ['--new-window', '--', '/bin/sh', '-c', shellScript], label: 'ptyxis' })],
    ['kgx', (bin) => ({ command: bin, args: ['--title', title, '--', '/bin/sh', '-c', shellScript], label: 'kgx' })],
    ['gnome-terminal', (bin) => ({ command: bin, args: ['--title', title, '--', '/bin/sh', '-c', shellScript], label: 'gnome-terminal' })],
    ['konsole', (bin) => ({ command: bin, args: ['--workdir', cwd, '-e', '/bin/sh', '-c', shellScript], label: 'konsole' })],
    ['xfce4-terminal', (bin) => ({ command: bin, args: ['--title', title, '--working-directory', cwd, '-x', '/bin/sh', '-c', shellScript], label: 'xfce4-terminal' })],
    ['kitty', (bin) => ({ command: bin, args: ['--title', title, '--directory', cwd, '/bin/sh', '-c', shellScript], label: 'kitty' })],
    ['alacritty', (bin) => ({ command: bin, args: ['--title', title, '--working-directory', cwd, '-e', '/bin/sh', '-c', shellScript], label: 'alacritty' })],
    ['wezterm', (bin) => ({ command: bin, args: ['start', '--cwd', cwd, '--', '/bin/sh', '-c', shellScript], label: 'wezterm' })],
    ['foot', (bin) => ({ command: bin, args: ['--title', title, '--working-directory', cwd, '/bin/sh', '-c', shellScript], label: 'foot' })],
    ['tilix', (bin) => ({ command: bin, args: ['--working-directory', cwd, '-e', `/bin/sh -c ${shellQuotePosix(shellScript)}`], label: 'tilix' })],
    ['mate-terminal', (bin) => ({ command: bin, args: ['--title', title, '--working-directory', cwd, '--', '/bin/sh', '-c', shellScript], label: 'mate-terminal' })],
    ['x-terminal-emulator', (bin) => ({ command: bin, args: ['-e', '/bin/sh', '-c', shellScript], label: 'x-terminal-emulator' })],
    ['xterm', (bin) => ({ command: bin, args: ['-T', title, '-e', '/bin/sh', '-c', shellScript], label: 'xterm' })],
  ];

  for (const [name, build] of linuxCandidates) {
    const found = resolveBin(name);
    if (found) {
      return { kind: 'terminal', ...build(found) };
    }
  }

  return {
    kind: 'none',
    command: null,
    args: [],
    label: 'none',
    reason: 'no_terminal_emulator_found',
  };
}

export async function launchTesoloTerminalWindow(launchInfo, {
  spawnWindow = true,
  title = 'TESolo',
  env = process.env,
  platform = process.platform,
  spawnImpl = spawn,
  onPath = null,
} = {}) {
  if (spawnWindow === false) {
    return {
      spawnedWindow: false,
      terminal: null,
      pid: null,
      reason: 'spawn_disabled',
      launchCommand: launchInfo?.launchCommand || '',
    };
  }

  const cleanEnv = {
    ...desktopProcessEnv(env),
    ...(launchInfo?.launchEnv || {}),
  };
  if (launchInfo?.launchEnv?.TESOLO_ADOPT_TOKEN) {
    delete cleanEnv.TESOLO_WINDOW_PID;
  }
  const choice = chooseTerminalLauncher({
    shellScript: launchInfo?.shellScript || launchInfo?.launchCommand || '',
    title,
    cwd: launchInfo?.cwd || process.cwd(),
    platform,
    env: cleanEnv,
    onPath,
  });

  if (choice.kind === 'none' || !choice.command) {
    return {
      spawnedWindow: false,
      terminal: null,
      pid: null,
      reason: choice.reason || 'no_gui_display',
      launchCommand: launchInfo?.launchCommand || '',
    };
  }

  try {
    const child = spawnImpl(choice.command, choice.args, {
      cwd: launchInfo?.cwd || process.cwd(),
      env: cleanEnv,
      detached: true,
      stdio: 'ignore',
      shell: false,
      windowsHide: false,
    });
    await new Promise((resolve, reject) => {
      let done = false;
      const finish = (fn, arg) => {
        if (done) return;
        done = true;
        fn(arg);
      };
      child.once?.('error', (err) => finish(reject, err));
      child.once?.('spawn', () => finish(resolve));
      // Support synchronous EventEmitter test doubles that do not emit 'spawn'.
      setImmediate(() => finish(resolve));
    });
    child.unref?.();
    return {
      spawnedWindow: true,
      terminal: choice.label,
      pid: Number.isInteger(child?.pid) ? child.pid : null,
      reason: null,
      launchCommand: launchInfo?.launchCommand || '',
    };
  } catch (err) {
    return {
      spawnedWindow: false,
      terminal: choice.label,
      pid: null,
      reason: String(err?.message || 'terminal_spawn_failed'),
      launchCommand: launchInfo?.launchCommand || '',
    };
  }
}
