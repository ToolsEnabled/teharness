import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

// npm cmd-shim templates. Match the complete forwarding script so a wrapper with
// extra arguments, conditions or environment setup is never run differently.
const npmHead = [
  '@echo off', 'goto start', ':find_dp0', 'set dp0=%~dp0', 'exit /b',
  ':start', 'setlocal', 'call :find_dp0',
].join('\n');
const nodeBody = [
  'if exist "%dp0%\\node.exe" (', 'set "_prog=%dp0%\\node.exe"', ') else (',
  'set "_prog=node"', 'set pathext=%pathext:;.js;=;%', ')',
].join('\n');

function* windowsShim(shim, size) {
  if (size > 16384) return null;
  const source = yield ['readFile', shim, 'utf8'];
  const lines = source.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const forward = lines.pop() || '';
  const header = lines.join('\n').toLowerCase();
  const dir = path.dirname(shim);
  if (header === npmHead + '\n' + nodeBody) {
    const target = /^endlocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & "%_prog%"\s+"%dp0%\\([^"%\r\n]+)"\s+%\*$/i.exec(forward);
    if (!target) return null;
    const script = path.resolve(dir, target[1]);
    const node = path.join(dir, 'node.exe');
    if (!(yield ['stat', script])?.isFile()) return null;
    const localNode = yield ['stat', node];
    return { executable: localNode?.isFile() ? node : process.execPath, prefix: [script] };
  }
  if (header !== npmHead && header !== '@echo off') return null;
  const target = /^"((?:%dp0%\\|%~dp0|[A-Z]:\\)[^"%\r\n]*\.exe)"\s+%\*$/i.exec(forward);
  if (!target) return null;
  const executable = path.resolve(dir, target[1].replace(/^%(?:dp0%\\|~dp0)/i, ''));
  return (yield ['stat', executable])?.isFile() ? { executable, prefix: [] } : null;
}

export const MACOS_FALLBACK_CLI_BINS = Object.freeze(['codex', 'agy', 'claude', 'grok', 'gemini']);
const MACOS_FALLBACK_CLI_SET = new Set(MACOS_FALLBACK_CLI_BINS);
const MACOS_DEFAULT_SYSTEM_BIN_DIRS = Object.freeze(['/opt/homebrew/bin', '/usr/local/bin']);

/**
 * Static macOS desktop app-bundle and standard non-login-shell CLI fallback candidates.
 * Strictly consulted on darwin AFTER PATH lookup misses, and ONLY for known agent CLIs.
 * Reads explicit `env.HOME` (never falling back to os.homedir()), and skips default system
 * directories when `env.HOME` is absent and no explicit test directories were injected so
 * bare-PATH isolation tests stay 100% deterministic even on macOS hosts with CLIs installed.
 */
export function macosCliFallbackCandidates(command, env = {}, options = {}) {
  const platform = options?.platform || process.platform;
  if (platform !== 'darwin' || !MACOS_FALLBACK_CLI_SET.has(command)) return [];
  const homeDir = typeof env?.HOME === 'string' && path.isAbsolute(env.HOME.trim()) ? env.HOME.trim() : '';
  const hasExplicitSysApps = options?.systemApplicationsDir !== undefined || Array.isArray(options?.applicationsDirs);
  const hasExplicitSysBins = Array.isArray(options?.systemBinDirs);
  if (!homeDir && !hasExplicitSysApps && !hasExplicitSysBins) return [];

  const out = [];
  const seen = new Set();
  const push = (executable, contentsDir = null) => {
    if (typeof executable !== 'string' || !executable || !path.isAbsolute(executable)) return;
    if (seen.has(executable)) return;
    seen.add(executable);
    out.push({ executable, contentsDir });
  };

  const rawAppDirs = Array.isArray(options?.applicationsDirs)
    ? options.applicationsDirs
    : (options?.systemApplicationsDir !== undefined
        ? [options.systemApplicationsDir]
        : (homeDir ? ['/Applications'] : []));
  const sysAppDirs = rawAppDirs
    .filter((d) => typeof d === 'string' && d.trim() && path.isAbsolute(d.trim()))
    .map((d) => d.trim());
  const allAppDirs = [...sysAppDirs];
  if (homeDir) allAppDirs.push(path.join(homeDir, 'Applications'));

  if (command === 'codex') {
    for (const appsDir of allAppDirs) {
      push(
        path.join(appsDir, 'Codex.app', 'Contents', 'Resources', 'codex'),
        path.join(appsDir, 'Codex.app', 'Contents'),
      );
    }
  } else if (command === 'agy') {
    for (const appsDir of allAppDirs) {
      const contentsDir = path.join(appsDir, 'Antigravity.app', 'Contents');
      push(path.join(contentsDir, 'Resources', 'app', 'bin', 'agy'), contentsDir);
      push(path.join(contentsDir, 'Resources', 'app', 'bin', 'antigravity'), contentsDir);
      push(path.join(contentsDir, 'Resources', 'agy'), contentsDir);
    }
    if (homeDir) {
      push(path.join(homeDir, '.antigravity', 'antigravity', 'bin', 'agy'));
      push(path.join(homeDir, '.antigravity', 'bin', 'agy'));
    }
  } else if (command === 'claude') {
    if (homeDir) {
      push(path.join(homeDir, '.claude', 'local', 'claude'));
    }
  }

  // Standard macOS user & Homebrew/npm/bun non-login-shell directories (for all 5 CLIs)
  if (homeDir) {
    push(path.join(homeDir, '.local', 'bin', command));
    push(path.join(homeDir, '.npm-global', 'bin', command));
    push(path.join(homeDir, '.bun', 'bin', command));
  }
  const sysBinDirs = hasExplicitSysBins
    ? options.systemBinDirs
    : (homeDir ? MACOS_DEFAULT_SYSTEM_BIN_DIRS : []);
  for (const dir of sysBinDirs) {
    if (typeof dir !== 'string' || !dir.trim() || !path.isAbsolute(dir.trim())) continue;
    push(path.join(dir.trim(), command));
  }

  return out;
}

export function isMacosCliFallbackCommand(executable, command, env = {}, options = {}) {
  if (typeof executable !== 'string' || !executable) return false;
  return macosCliFallbackCandidates(command, env, options).some((c) => c.executable === executable);
}

// Use the same resolution for discovery, version checks and real turns.
// User input is always passed as an argv array directly to the selected program.
function* lookup(command, env, options = {}) {
  if (typeof command !== 'string' || !command) return null;
  const safeEnv = env && typeof env === 'object' ? env : {};
  const platform = options?.platform || process.platform;
  const windows = platform === 'win32';
  const pathKey = windows ? Object.keys(safeEnv).find(k => k.toLowerCase() === 'path') : 'PATH';
  const pathDelim = windows ? ';' : ':';
  const absolute = path.isAbsolute(command);
  const bases = absolute ? [command] : String(safeEnv[pathKey] || '').split(pathDelim)
    .map(dir => windows ? dir.replace(/^"(.*)"$/, '$1') : dir)
    .filter(dir => dir && (!windows || path.isAbsolute(dir)))
    .map(dir => path.join(dir, command));
  const extensions = windows && !path.extname(command) ? ['.exe', '.com', '.cmd', '.bat'] : [''];
  for (const base of bases) {
    for (const ext of extensions) {
      const name = base + ext;
      try {
        const stat = yield ['stat', name];
        if (!stat?.isFile()) continue;
        if (!windows) {
          yield ['access', name, fs.constants.X_OK];
        } else if (/\.(cmd|bat)$/i.test(name)) {
          return yield* windowsShim(name, stat.size);
        } else if (!/\.(exe|com)$/i.test(name)) {
          continue;
        }
        return { executable: name, prefix: [] };
      } catch (err) {
        if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(err.code)) throw err;
      }
    }
  }
  if (!absolute && platform === 'darwin') {
    for (const { executable: name, contentsDir } of macosCliFallbackCandidates(command, safeEnv, options)) {
      try {
        if (contentsDir) {
          const lstat = yield ['lstat', name];
          if (!lstat) continue;
          if (lstat.isSymbolicLink()) {
            const realTarget = yield ['realpath', name];
            const realRoot = yield ['realpath', contentsDir];
            const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
            if (!realTarget || !realTarget.startsWith(rootPrefix)) continue;
          }
        }
        const stat = yield ['stat', name];
        if (!stat?.isFile()) continue;
        yield ['access', name, fs.constants.X_OK];
        return { executable: name, prefix: [] };
      } catch (err) {
        if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(err.code)) throw err;
      }
    }
  }
  return null;
}

export function resolveLocalCommand(command, env = process.env, options = {}) {
  const search = lookup(command, env, options);
  let step = search.next();
  while (!step.done) {
    const [op, name, arg] = step.value;
    let value;
    try {
      if (op === 'stat') value = fs.statSync(name, { throwIfNoEntry: false });
      else if (op === 'lstat') value = fs.lstatSync(name, { throwIfNoEntry: false });
      else if (op === 'realpath') value = fs.realpathSync(name);
      else value = fs[op + 'Sync'](name, arg);
    } catch (err) { step = search.throw(err); continue; }
    step = search.next(value);
  }
  return step.value;
}

// The probe supplies bounded asynchronous filesystem reads. Keep discovery and
// execution on the same ordered lookup, including validation of complete shims.
export async function resolveLocalCommandAsync(command, env, read, options = {}) {
  const search = lookup(command, env, options);
  let step = search.next();
  while (!step.done) {
    let value;
    try { value = await read(...step.value); }
    catch (err) { step = search.throw(err); continue; }
    step = search.next(value);
  }
  return step.value;
}

export function spawnLocalCommand(command, args, options = {}, spawnFn = spawn) {
  const platform = options?.platform || process.platform;
  const effectiveSpawn = typeof spawnFn === 'function' ? spawnFn : spawn;
  const env = options?.env || process.env;
  if (platform !== 'win32') {
    const lookupOpts = {
      platform,
      systemApplicationsDir: options?.systemApplicationsDir,
      applicationsDirs: options?.applicationsDirs,
      systemBinDirs: options?.systemBinDirs,
    };
    const launch = !path.isAbsolute(command) && platform === 'darwin'
      ? resolveLocalCommand(command, env, lookupOpts)
      : null;
    if (launch && isMacosCliFallbackCommand(launch.executable, command, env, lookupOpts)) {
      return effectiveSpawn(launch.executable, [...launch.prefix, ...args], options);
    }
    return effectiveSpawn(command, args, options);
  }
  const launch = resolveLocalCommand(command, env, { platform });
  if (!launch) throw Object.assign(new Error('No native executable or supported npm launcher for ' + command), { code: 'ENOENT' });
  return effectiveSpawn(launch.executable, [...launch.prefix, ...args], { ...options, shell: false, windowsHide: true });
}
