import fs from 'node:fs';
import os from 'node:os';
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
  if (header !== npmHead && header !== '@echo off' && header !== '@echo off\nsetlocal') return null;
  const target = /^"((?:%dp0%\\|%~dp0|[A-Z]:\\)[^"%\r\n]*\.exe)"\s+%\*$/i.exec(forward);
  if (!target) return null;
  const rel = target[1].replace(/^%(?:dp0%\\|~dp0)/i, '').replace(/\\/g, path.sep);
  const executable = path.resolve(dir, rel);
  return (yield ['stat', executable])?.isFile() ? { executable, prefix: [] } : null;
}

export const MACOS_FALLBACK_CLI_BINS = Object.freeze(['codex', 'agy', 'claude', 'grok', 'gemini']);
export const CONSUMER_FALLBACK_CLI_BINS = MACOS_FALLBACK_CLI_BINS;
const FALLBACK_CLI_SET = new Set(CONSUMER_FALLBACK_CLI_BINS);
const MACOS_DEFAULT_SYSTEM_BIN_DIRS = Object.freeze(['/opt/homebrew/bin', '/usr/local/bin']);
const LINUX_DEFAULT_SYSTEM_BIN_DIRS = Object.freeze(['/usr/local/bin']);
const LINUX_DEFAULT_OPT_DIRS = Object.freeze(['/opt']);
const LINUX_DEFAULT_USR_SHARE_DIRS = Object.freeze(['/usr/share']);

const SEMVER_DIR_RE = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const UNSAFE_CMD_METACHAR_RE = /[&|<>^%!\r\n"\0`]/;
const UNSAFE_POSIX_METACHAR_RE = /[;|&$`<>\r\n\0]/;
const MAX_SEMVER_DIRS_CHECKED = 16;

export const VENDOR_CLI_SPECS = Object.freeze({
  codex: Object.freeze({
    vendor: 'codex',
    defaultProvider: 'codex',
    bins: Object.freeze(['codex']),
    binProviders: Object.freeze({ codex: 'codex' }),
  }),
  claude: Object.freeze({
    vendor: 'claude',
    defaultProvider: 'claude',
    bins: Object.freeze(['claude']),
    binProviders: Object.freeze({ claude: 'claude' }),
  }),
  gemini: Object.freeze({
    vendor: 'gemini',
    defaultProvider: 'antigravity',
    bins: Object.freeze(['agy', 'gemini']),
    binProviders: Object.freeze({ agy: 'antigravity', gemini: 'gemini' }),
  }),
  grok: Object.freeze({
    vendor: 'grok',
    defaultProvider: 'grok',
    bins: Object.freeze(['grok']),
    binProviders: Object.freeze({ grok: 'grok' }),
  }),
});

export function normalizeCliVendor(raw) {
  if (raw === undefined || raw === null) return 'all';
  const low = String(raw).trim().toLowerCase();
  if (!low || low === 'all' || low === '*') return 'all';
  if (low === 'codex' || low === 'openai') return 'codex';
  if (low === 'claude' || low === 'anthropic') return 'claude';
  if (low === 'gemini' || low === 'agy' || low === 'antigravity' || low === 'google') return 'gemini';
  if (low === 'grok' || low === 'xai') return 'grok';
  return null;
}

function isPlatformAbsolute(p, platform) {
  if (typeof p !== 'string') return false;
  const trimmed = p.trim();
  if (!trimmed) return false;
  if (path.isAbsolute(trimmed)) return true;
  if (platform === 'win32' && path.win32.isAbsolute(trimmed)) return true;
  return false;
}

export function getEnvValue(env, key, platform = process.platform) {
  if (!env || typeof env !== 'object') return '';
  if (Object.prototype.hasOwnProperty.call(env, key) && typeof env[key] === 'string') {
    return env[key];
  }
  if (platform === 'win32') {
    const target = key.toLowerCase();
    for (const k of Object.keys(env)) {
      if (k.toLowerCase() === target && typeof env[k] === 'string') return env[k];
    }
  }
  return '';
}

function getEnvAbsPath(env, key, platform) {
  const raw = getEnvValue(env, key, platform).trim();
  return isPlatformAbsolute(raw, platform) ? raw : '';
}

function parseSemverDir(name) {
  const m = SEMVER_DIR_RE.exec(String(name || ''));
  if (!m) return null;
  return {
    major: Number(m[1]) || 0,
    minor: Number(m[2] ?? 0) || 0,
    patch: Number(m[3] ?? 0) || 0,
    pre: m[4] ? m[4].split('.') : null,
  };
}

export function compareSemverDesc(a, b) {
  const pa = parseSemverDir(a);
  const pb = parseSemverDir(b);
  if (!pa && !pb) return String(b).localeCompare(String(a));
  if (!pa) return 1;
  if (!pb) return -1;
  if (pb.major !== pa.major) return pb.major - pa.major;
  if (pb.minor !== pa.minor) return pb.minor - pa.minor;
  if (pb.patch !== pa.patch) return pb.patch - pa.patch;
  if (!pa.pre && pb.pre) return -1;
  if (pa.pre && !pb.pre) return 1;
  if (pa.pre && pb.pre) {
    const len = Math.max(pa.pre.length, pb.pre.length);
    for (let i = 0; i < len; i += 1) {
      const ia = pa.pre[i];
      const ib = pb.pre[i];
      if (ia === undefined) return 1;
      if (ib === undefined) return -1;
      const na = /^\d+$/.test(ia) ? Number(ia) : null;
      const nb = /^\d+$/.test(ib) ? Number(ib) : null;
      if (na !== null && nb !== null && nb !== na) return nb - na;
      if (ia !== ib) return ib.localeCompare(ia);
    }
  }
  return String(b).localeCompare(String(a));
}

export function filterAndSortSemverDirs(entries) {
  if (!Array.isArray(entries)) return [];
  return entries
    .map((e) => (typeof e === 'string' ? e : e?.name))
    .filter((name) => typeof name === 'string' && SEMVER_DIR_RE.test(name))
    .sort(compareSemverDesc)
    .slice(0, MAX_SEMVER_DIRS_CHECKED);
}

function readSemverDirsSync(dir) {
  try {
    return filterAndSortSemverDirs(fs.readdirSync(dir));
  } catch {
    return [];
  }
}

function isContainedInRoot(realTarget, realRoot, platform) {
  if (!realTarget || !realRoot) return false;
  const targetNorm = platform === 'win32' ? realTarget.toLowerCase() : realTarget;
  const rootNorm = platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const rootPrefix = rootNorm.endsWith(path.sep) ? rootNorm : `${rootNorm}${path.sep}`;
  return targetNorm.startsWith(rootPrefix);
}

function windowsCmdExe(env) {
  const comspec = getEnvValue(env, 'ComSpec', 'win32').trim();
  if (comspec && isPlatformAbsolute(comspec, 'win32') && /[\\/]cmd\.exe$/i.test(comspec) && !UNSAFE_CMD_METACHAR_RE.test(comspec)) {
    return comspec;
  }
  return 'cmd.exe';
}

function wrapWindowsCmd(cmdPath, env) {
  if (typeof cmdPath !== 'string' || !cmdPath || UNSAFE_CMD_METACHAR_RE.test(cmdPath)) return null;
  return {
    executable: windowsCmdExe(env),
    prefix: ['/d', '/s', '/c', cmdPath],
  };
}

function isWindowsCmdWrapper(launch) {
  if (!launch || typeof launch !== 'object') return false;
  const p = Array.isArray(launch.prefix) ? launch.prefix : [];
  if (p.length >= 4 && p[0] === '/d' && p[1] === '/s' && p[2] === '/c') return true;
  return typeof launch.executable === 'string' && /(?:^|[\\/])cmd\.exe$/i.test(launch.executable);
}

export function launchDisplayPath(launch) {
  if (!launch || typeof launch !== 'object') return null;
  const p = Array.isArray(launch.prefix) ? launch.prefix : [];
  if (p.length >= 4 && p[0] === '/d' && p[1] === '/s' && p[2] === '/c' && typeof p[3] === 'string') {
    return p[3];
  }
  return p[0] || launch.executable || null;
}

/**
 * Build ordered cross-platform fallback specs (static files + semver-subdir templates).
 * Strictly consulted AFTER PATH lookup misses, and ONLY for known consumer agent CLIs.
 *
 * Bare-PATH hermeticity guarantee:
 * - POSIX (darwin/linux): skips ALL system/user dirs when `env.HOME` is absent and no explicit
 *   test dirs were injected.
 * - Windows (win32): skips ALL fallback dirs when `USERPROFILE`, `LOCALAPPDATA`, and `APPDATA`
 *   are all absent.
 */
const ISOLATED_SEAT_HOME_RE = /[\\/](?:\.local[\\/]share[\\/](?:surface-terminal|telogins|teharness)[\\/]homes|\.telogins[\\/](?:accounts|seats))(?:[\\/]|$)/;

function isFencedSandboxPath(env, homeDir) {
  if (!homeDir || !env || typeof env !== 'object') return false;
  if (!Object.prototype.hasOwnProperty.call(env, 'PATH') || typeof env.PATH !== 'string') return false;
  const rawPath = env.PATH.trim();
  if (!rawPath) return true;
  const entries = rawPath.split(':').map((s) => s.trim()).filter(Boolean);
  if (!entries.length) return true;
  const normHome = path.resolve(homeDir);
  return entries.every((e) => {
    const norm = path.resolve(e);
    return norm === normHome || norm.startsWith(normHome + '/');
  });
}

function nestedHostRealHome(homeDir, platform, allowHostSys, safeEnv = null) {
  if (!homeDir || !allowHostSys) return null;
  if (!ISOLATED_SEAT_HOME_RE.test(homeDir)) return null;
  const envRealHome = safeEnv ? getEnvAbsPath(safeEnv, 'TEHARNESS_REAL_HOME', platform) : '';
  if (envRealHome && !ISOLATED_SEAT_HOME_RE.test(envRealHome) && envRealHome !== homeDir) {
    return envRealHome;
  }
  if (platform !== process.platform) return null;
  try {
    const realHome = os.userInfo().homedir;
    if (realHome && homeDir.startsWith(realHome + '/') && homeDir !== realHome) return realHome;
  } catch {}
  return null;
}

function buildPlatformFallbackSpecs(command, env = {}, options = {}) {
  const platform = options?.platform || process.platform;
  if (!FALLBACK_CLI_SET.has(command)) return [];
  const safeEnv = env && typeof env === 'object' ? env : {};
  const specs = [];
  const seenStatic = new Set();

  const pushStatic = (executable, contentsDir = null, source = 'fallback') => {
    if (typeof executable !== 'string' || !executable || !isPlatformAbsolute(executable, platform)) return;
    if (seenStatic.has(executable)) return;
    seenStatic.add(executable);
    specs.push({ kind: 'static', executable, contentsDir, source });
  };
  const pushSemver = (semverDir, relPath, contentsDir, source) => {
    if (typeof semverDir !== 'string' || !semverDir || !isPlatformAbsolute(semverDir, platform)) return;
    specs.push({ kind: 'semver', semverDir, relPath, contentsDir, source });
  };

  if (platform === 'darwin') {
    const homeDir = getEnvAbsPath(safeEnv, 'HOME', 'darwin');
    const hasExplicitSysApps = options?.systemApplicationsDir !== undefined || Array.isArray(options?.applicationsDirs);
    const hasExplicitSysBins = Array.isArray(options?.systemBinDirs);
    if (!homeDir && !hasExplicitSysApps && !hasExplicitSysBins) return [];

    const allowHostSys = Boolean(homeDir) && !isFencedSandboxPath(safeEnv, homeDir);
    const rawAppDirs = Array.isArray(options?.applicationsDirs)
      ? options.applicationsDirs
      : (options?.systemApplicationsDir !== undefined
          ? [options.systemApplicationsDir]
          : (allowHostSys ? ['/Applications'] : []));
    const allAppDirs = rawAppDirs
      .filter((d) => typeof d === 'string' && isPlatformAbsolute(d, 'darwin'))
      .map((d) => d.trim());
    if (homeDir) allAppDirs.push(path.join(homeDir, 'Applications'));

    if (command === 'codex') {
      for (const appsDir of allAppDirs) {
        const contentsDir = path.join(appsDir, 'Codex.app', 'Contents');
        pushStatic(path.join(contentsDir, 'Resources', 'codex'), contentsDir, 'Codex.app');
        pushStatic(path.join(contentsDir, 'Resources', 'app.asar.unpacked', 'codex'), contentsDir, 'Codex.app');
      }
      if (homeDir) {
        pushStatic(path.join(homeDir, 'Library', 'Application Support', 'Codex', 'bin', 'codex'), null, 'Codex Desktop');
      }
    } else if (command === 'claude') {
      if (homeDir) {
        const claudeCodeDir = path.join(homeDir, 'Library', 'Application Support', 'Claude', 'claude-code');
        pushSemver(claudeCodeDir, ['claude'], claudeCodeDir, 'Claude Desktop');
      }
      for (const appsDir of allAppDirs) {
        const contentsDir = path.join(appsDir, 'Claude.app', 'Contents');
        pushStatic(path.join(contentsDir, 'Helpers', 'claude'), contentsDir, 'Claude.app');
      }
      if (homeDir) {
        pushStatic(path.join(homeDir, '.claude', 'local', 'claude'), null, 'Claude Code local');
      }
    } else if (command === 'agy') {
      for (const appsDir of allAppDirs) {
        const contentsDir = path.join(appsDir, 'Antigravity.app', 'Contents');
        pushStatic(path.join(contentsDir, 'Resources', 'app', 'bin', 'agy'), contentsDir, 'Antigravity.app');
        pushStatic(path.join(contentsDir, 'Resources', 'app', 'bin', 'antigravity'), contentsDir, 'Antigravity.app');
        pushStatic(path.join(contentsDir, 'Resources', 'agy'), contentsDir, 'Antigravity.app');
      }
      if (homeDir) {
        pushStatic(path.join(homeDir, 'Library', 'Application Support', 'Antigravity', 'bin', 'agy'), null, 'Antigravity Desktop');
        pushStatic(path.join(homeDir, 'Library', 'Application Support', 'Antigravity', 'bin', 'antigravity'), null, 'Antigravity Desktop');
        pushStatic(path.join(homeDir, '.antigravity', 'antigravity', 'bin', 'agy'), null, '~/.antigravity');
        pushStatic(path.join(homeDir, '.antigravity', 'bin', 'agy'), null, '~/.antigravity');
      }
    }

    if (homeDir) {
      pushStatic(path.join(homeDir, '.local', 'bin', command), null, '~/.local/bin');
      pushStatic(path.join(homeDir, '.npm-global', 'bin', command), null, 'npm-global');
      pushStatic(path.join(homeDir, '.bun', 'bin', command), null, 'Bun');
      pushStatic(path.join(homeDir, '.volta', 'bin', command), null, 'Volta');
      const nvmDir = path.join(homeDir, '.nvm', 'versions', 'node');
      pushSemver(nvmDir, ['bin', command], nvmDir, 'nvm');
    }
    const darwinRealHome = nestedHostRealHome(homeDir, 'darwin', allowHostSys, safeEnv);
    if (darwinRealHome) {
      if (command === 'codex') {
        pushStatic(path.join(darwinRealHome, 'Library', 'Application Support', 'Codex', 'bin', 'codex'), null, 'Codex Desktop');
      } else if (command === 'claude') {
        const claudeCodeDir = path.join(darwinRealHome, 'Library', 'Application Support', 'Claude', 'claude-code');
        pushSemver(claudeCodeDir, ['claude'], claudeCodeDir, 'Claude Desktop');
        pushStatic(path.join(darwinRealHome, '.claude', 'local', 'claude'), null, 'Claude Code local');
      } else if (command === 'agy') {
        pushStatic(path.join(darwinRealHome, 'Library', 'Application Support', 'Antigravity', 'bin', 'agy'), null, 'Antigravity Desktop');
        pushStatic(path.join(darwinRealHome, 'Library', 'Application Support', 'Antigravity', 'bin', 'antigravity'), null, 'Antigravity Desktop');
        pushStatic(path.join(darwinRealHome, '.antigravity', 'antigravity', 'bin', 'agy'), null, '~/.antigravity');
        pushStatic(path.join(darwinRealHome, '.antigravity', 'bin', 'agy'), null, '~/.antigravity');
      }
      pushStatic(path.join(darwinRealHome, '.local', 'bin', command), null, '~/.local/bin');
      pushStatic(path.join(darwinRealHome, '.npm-global', 'bin', command), null, 'npm-global');
      pushStatic(path.join(darwinRealHome, '.bun', 'bin', command), null, 'Bun');
      pushStatic(path.join(darwinRealHome, '.volta', 'bin', command), null, 'Volta');
      const realNvmDir = path.join(darwinRealHome, '.nvm', 'versions', 'node');
      pushSemver(realNvmDir, ['bin', command], realNvmDir, 'nvm');
    }
    const sysBinDirs = hasExplicitSysBins
      ? options.systemBinDirs
      : (allowHostSys ? MACOS_DEFAULT_SYSTEM_BIN_DIRS : []);
    for (const dir of sysBinDirs) {
      if (typeof dir !== 'string' || !isPlatformAbsolute(dir, 'darwin')) continue;
      const trimmed = dir.trim();
      const source = /homebrew/i.test(trimmed) ? 'Homebrew' : trimmed;
      pushStatic(path.join(trimmed, command), null, source);
    }
    return specs;
  }

  if (platform === 'win32') {
    const userProfile = getEnvAbsPath(safeEnv, 'USERPROFILE', 'win32');
    const localAppData = getEnvAbsPath(safeEnv, 'LOCALAPPDATA', 'win32');
    const appData = getEnvAbsPath(safeEnv, 'APPDATA', 'win32');
    if (!userProfile && !localAppData && !appData) return [];

    const programsDir = localAppData ? path.join(localAppData, 'Programs') : '';
    if (command === 'claude') {
      if (appData) {
        const claudeCodeDir = path.join(appData, 'Claude', 'claude-code');
        pushSemver(claudeCodeDir, ['claude.exe'], claudeCodeDir, 'Claude Desktop');
      }
      if (localAppData) {
        const anthropicDir = path.join(localAppData, 'AnthropicClaude');
        pushStatic(path.join(anthropicDir, 'claude.exe'), anthropicDir, 'Claude Desktop');
        pushStatic(path.join(programsDir, 'claude-code', 'claude.exe'), programsDir, 'Programs');
      }
      if (userProfile) {
        pushStatic(path.join(userProfile, '.local', 'bin', 'claude.exe'), null, '~/.local/bin');
      }
      if (appData) {
        pushStatic(path.join(appData, 'npm', 'claude.cmd'), null, 'npm');
      }
      if (userProfile) {
        pushStatic(path.join(userProfile, '.bun', 'bin', 'claude.exe'), null, 'Bun');
      }
    } else if (command === 'codex') {
      if (localAppData) {
        pushStatic(path.join(programsDir, 'Codex', 'resources', 'codex.exe'), programsDir, 'Codex Desktop');
        pushStatic(path.join(programsDir, 'Codex', 'codex.exe'), programsDir, 'Codex Desktop');
      }
      if (userProfile) {
        pushStatic(path.join(userProfile, '.local', 'bin', 'codex.exe'), null, '~/.local/bin');
      }
      if (appData) {
        pushStatic(path.join(appData, 'npm', 'codex.cmd'), null, 'npm');
      }
      if (userProfile) {
        pushStatic(path.join(userProfile, '.bun', 'bin', 'codex.exe'), null, 'Bun');
      }
    } else if (command === 'agy') {
      if (localAppData) {
        const agyBinDir = path.join(programsDir, 'Antigravity', 'resources', 'app', 'bin');
        pushStatic(path.join(agyBinDir, 'agy.cmd'), programsDir, 'Antigravity Desktop');
        pushStatic(path.join(agyBinDir, 'agy.exe'), programsDir, 'Antigravity Desktop');
        pushStatic(path.join(agyBinDir, 'antigravity.cmd'), programsDir, 'Antigravity Desktop');
        pushStatic(path.join(localAppData, 'agy', 'bin', 'agy.exe'), null, 'Antigravity CLI');
        pushStatic(path.join(localAppData, 'agy', 'bin', 'agy.cmd'), null, 'Antigravity CLI');
        pushStatic(path.join(localAppData, 'Antigravity', 'bin', 'agy.exe'), null, 'Antigravity Desktop');
        pushStatic(path.join(localAppData, 'Antigravity', 'bin', 'agy.cmd'), null, 'Antigravity Desktop');
      }
      if (userProfile) {
        pushStatic(path.join(userProfile, '.antigravity', 'bin', 'agy.exe'), null, '~/.antigravity');
        pushStatic(path.join(userProfile, '.antigravity', 'bin', 'agy.cmd'), null, '~/.antigravity');
        pushStatic(path.join(userProfile, '.local', 'bin', 'agy.exe'), null, '~/.local/bin');
        pushStatic(path.join(userProfile, '.local', 'bin', 'agy.cmd'), null, '~/.local/bin');
      }
      if (appData) {
        pushStatic(path.join(appData, 'npm', 'agy.cmd'), null, 'npm');
        pushStatic(path.join(appData, 'npm', 'antigravity.cmd'), null, 'npm');
      }
    } else if (command === 'gemini' || command === 'grok') {
      if (userProfile) {
        pushStatic(path.join(userProfile, '.local', 'bin', `${command}.exe`), null, '~/.local/bin');
        pushStatic(path.join(userProfile, '.local', 'bin', `${command}.cmd`), null, '~/.local/bin');
      }
      if (appData) {
        pushStatic(path.join(appData, 'npm', `${command}.cmd`), null, 'npm');
      }
      if (userProfile) {
        pushStatic(path.join(userProfile, '.bun', 'bin', `${command}.exe`), null, 'Bun');
      }
    }
    return specs;
  }

  if (platform === 'linux') {
    const homeDir = getEnvAbsPath(safeEnv, 'HOME', 'linux');
    const hasExplicitOpt = Array.isArray(options?.optDirs);
    const hasExplicitUsrShare = Array.isArray(options?.usrShareDirs);
    const hasExplicitSysBins = Array.isArray(options?.systemBinDirs);
    if (!homeDir && !hasExplicitOpt && !hasExplicitUsrShare && !hasExplicitSysBins) return [];

    const allowHostSys = Boolean(homeDir) && !isFencedSandboxPath(safeEnv, homeDir);
    const optDirs = (hasExplicitOpt ? options.optDirs : (allowHostSys ? LINUX_DEFAULT_OPT_DIRS : []))
      .filter((d) => typeof d === 'string' && isPlatformAbsolute(d, 'linux'))
      .map((d) => d.trim());
    const usrShareDirs = (hasExplicitUsrShare ? options.usrShareDirs : (allowHostSys ? LINUX_DEFAULT_USR_SHARE_DIRS : []))
      .filter((d) => typeof d === 'string' && isPlatformAbsolute(d, 'linux'))
      .map((d) => d.trim());

    if (command === 'claude') {
      if (homeDir) {
        const claudeCodeDir = path.join(homeDir, '.config', 'Claude', 'claude-code');
        pushSemver(claudeCodeDir, ['claude'], claudeCodeDir, 'Claude Desktop');
        pushStatic(path.join(homeDir, '.claude', 'local', 'claude'), null, 'Claude Code local');
      }
    } else if (command === 'codex') {
      for (const optDir of optDirs) {
        const codexRoot = path.join(optDir, 'Codex');
        pushStatic(path.join(codexRoot, 'resources', 'codex'), codexRoot, '/opt/Codex');
      }
    } else if (command === 'agy') {
      for (const optDir of optDirs) {
        const agyRoot = path.join(optDir, 'Antigravity');
        pushStatic(path.join(agyRoot, 'resources', 'app', 'bin', 'agy'), agyRoot, '/opt/Antigravity');
        pushStatic(path.join(agyRoot, 'resources', 'app', 'bin', 'antigravity'), agyRoot, '/opt/Antigravity');
      }
      for (const shareDir of usrShareDirs) {
        const shareRoot = path.join(shareDir, 'antigravity');
        pushStatic(path.join(shareRoot, 'resources', 'app', 'bin', 'agy'), shareRoot, '/usr/share/antigravity');
        pushStatic(path.join(shareRoot, 'resources', 'app', 'bin', 'antigravity'), shareRoot, '/usr/share/antigravity');
      }
      if (homeDir) {
        pushStatic(path.join(homeDir, '.antigravity', 'antigravity', 'bin', 'agy'), null, '~/.antigravity');
        pushStatic(path.join(homeDir, '.antigravity', 'bin', 'agy'), null, '~/.antigravity');
      }
    }

    if (homeDir) {
      pushStatic(path.join(homeDir, '.local', 'bin', command), null, '~/.local/bin');
    }
    const linuxRealHome = nestedHostRealHome(homeDir, 'linux', allowHostSys, safeEnv);
    if (linuxRealHome) {
      if (command === 'claude') {
        const claudeCodeDir = path.join(linuxRealHome, '.config', 'Claude', 'claude-code');
        pushSemver(claudeCodeDir, ['claude'], claudeCodeDir, 'Claude Desktop');
        pushStatic(path.join(linuxRealHome, '.claude', 'local', 'claude'), null, 'Claude Code local');
      } else if (command === 'agy') {
        pushStatic(path.join(linuxRealHome, '.antigravity', 'antigravity', 'bin', 'agy'), null, '~/.antigravity');
        pushStatic(path.join(linuxRealHome, '.antigravity', 'bin', 'agy'), null, '~/.antigravity');
      }
      pushStatic(path.join(linuxRealHome, '.local', 'bin', command), null, '~/.local/bin');
      pushStatic(path.join(linuxRealHome, '.npm-global', 'bin', command), null, 'npm-global');
      pushStatic(path.join(linuxRealHome, '.bun', 'bin', command), null, 'Bun');
      pushStatic(path.join(linuxRealHome, '.volta', 'bin', command), null, 'Volta');
      const realNvmDir = path.join(linuxRealHome, '.nvm', 'versions', 'node');
      pushSemver(realNvmDir, ['bin', command], realNvmDir, 'nvm');
    }
    const sysBinDirs = hasExplicitSysBins
      ? options.systemBinDirs
      : (allowHostSys ? LINUX_DEFAULT_SYSTEM_BIN_DIRS : []);
    for (const dir of sysBinDirs) {
      if (typeof dir !== 'string' || !isPlatformAbsolute(dir, 'linux')) continue;
      const trimmed = dir.trim();
      pushStatic(path.join(trimmed, command), null, trimmed);
    }
    if (homeDir) {
      pushStatic(path.join(homeDir, '.npm-global', 'bin', command), null, 'npm-global');
      pushStatic(path.join(homeDir, '.bun', 'bin', command), null, 'Bun');
      pushStatic(path.join(homeDir, '.volta', 'bin', command), null, 'Volta');
      const nvmDir = path.join(homeDir, '.nvm', 'versions', 'node');
      pushSemver(nvmDir, ['bin', command], nvmDir, 'nvm');
    }
    return specs;
  }

  return [];
}

function expandSpecsSync(specs) {
  const out = [];
  const seen = new Set();
  for (const spec of specs) {
    if (spec.kind === 'static') {
      if (seen.has(spec.executable)) continue;
      seen.add(spec.executable);
      out.push({ executable: spec.executable, contentsDir: spec.contentsDir, source: spec.source });
    } else if (spec.kind === 'semver') {
      for (const ver of readSemverDirsSync(spec.semverDir)) {
        const executable = path.join(spec.semverDir, ver, ...spec.relPath);
        if (seen.has(executable)) continue;
        seen.add(executable);
        out.push({ executable, contentsDir: spec.contentsDir, source: spec.source });
      }
    }
  }
  return out;
}

function* expandSpecsGen(specs) {
  const out = [];
  const seen = new Set();
  for (const spec of specs) {
    if (spec.kind === 'static') {
      if (seen.has(spec.executable)) continue;
      seen.add(spec.executable);
      out.push({ executable: spec.executable, contentsDir: spec.contentsDir, source: spec.source });
    } else if (spec.kind === 'semver') {
      let rawEntries = [];
      try {
        rawEntries = (yield ['readdir', spec.semverDir]) || [];
      } catch {
        rawEntries = [];
      }
      for (const ver of filterAndSortSemverDirs(rawEntries)) {
        const executable = path.join(spec.semverDir, ver, ...spec.relPath);
        if (seen.has(executable)) continue;
        seen.add(executable);
        out.push({ executable, contentsDir: spec.contentsDir, source: spec.source });
      }
    }
  }
  return out;
}

export function platformCliFallbackCandidates(command, env = {}, options = {}) {
  return expandSpecsSync(buildPlatformFallbackSpecs(command, env, options));
}

/**
 * Static macOS desktop app-bundle and standard non-login-shell CLI fallback candidates.
 * Strictly consulted on darwin AFTER PATH lookup misses, and ONLY for known agent CLIs.
 */
export function macosCliFallbackCandidates(command, env = {}, options = {}) {
  const platform = options?.platform || process.platform;
  if (platform !== 'darwin') return [];
  return platformCliFallbackCandidates(command, env, { ...options, platform: 'darwin' });
}

export function isMacosCliFallbackCommand(executable, command, env = {}, options = {}) {
  if (typeof executable !== 'string' || !executable) return false;
  return macosCliFallbackCandidates(command, env, options).some((c) => c.executable === executable);
}

export function isPlatformCliFallbackCommand(executable, command, env = {}, options = {}) {
  if (typeof executable !== 'string' || !executable) return false;
  return platformCliFallbackCandidates(command, env, options).some((c) => c.executable === executable);
}

// Use the same resolution for discovery, version checks and real turns.
// User input is always passed as an argv array directly to the selected program.
function* lookupDetailed(command, env, options = {}) {
  if (typeof command !== 'string' || !command) return null;
  const safeEnv = env && typeof env === 'object' ? env : {};
  const platform = options?.platform || process.platform;
  const windows = platform === 'win32';
  const pathVal = getEnvValue(safeEnv, 'PATH', platform);
  const pathDelim = windows ? ';' : ':';
  const absolute = isPlatformAbsolute(command, platform);
  const bases = absolute ? [command] : String(pathVal || '').split(pathDelim)
    .map(dir => windows ? dir.replace(/^"(.*)"$/, '$1') : dir)
    .filter(dir => dir && (!windows || isPlatformAbsolute(dir, platform)))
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
          const shim = yield* windowsShim(name, stat.size);
          if (shim) return { ...shim, fromFallback: false, source: 'PATH', displayPath: shim.prefix[0] || shim.executable };
          // Explicit absolute .cmd paths (e.g. chosen via /add-cli or desktop app discovery)
          // fall back to static cmd.exe /d /s /c with shell: false; unrecognized PATH shims remain rejected.
          if (absolute && /\.cmd$/i.test(name)) {
            const wrapped = wrapWindowsCmd(name, safeEnv);
            if (wrapped) return { ...wrapped, fromFallback: false, source: 'configured', displayPath: name };
          }
          continue;
        } else if (!/\.(exe|com)$/i.test(name)) {
          continue;
        }
        return { executable: name, prefix: [], fromFallback: false, source: absolute ? 'configured' : 'PATH', displayPath: name };
      } catch (err) {
        if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(err.code)) throw err;
      }
    }
  }
  if (!absolute && (platform === 'darwin' || platform === 'win32' || platform === 'linux')) {
    const specs = buildPlatformFallbackSpecs(command, safeEnv, { ...options, platform });
    const candidates = yield* expandSpecsGen(specs);
    for (const { executable: name, contentsDir, source } of candidates) {
      try {
        if (contentsDir) {
          const lstat = yield ['lstat', name];
          if (!lstat) continue;
          const realTarget = yield ['realpath', name];
          const realRoot = yield ['realpath', contentsDir];
          if (!isContainedInRoot(realTarget, realRoot, platform)) continue;
        }
        const stat = yield ['stat', name];
        if (!stat?.isFile()) continue;
        if (!windows) {
          yield ['access', name, fs.constants.X_OK];
          return { executable: name, prefix: [], fromFallback: true, source, displayPath: name };
        }
        if (/\.(cmd|bat)$/i.test(name)) {
          const shim = yield* windowsShim(name, stat.size);
          if (shim) return { ...shim, fromFallback: true, source, displayPath: name };
          if (/\.cmd$/i.test(name)) {
            const wrapped = wrapWindowsCmd(name, safeEnv);
            if (wrapped) return { ...wrapped, fromFallback: true, source, displayPath: name };
          }
          continue;
        }
        if (!/\.(exe|com)$/i.test(name)) continue;
        return { executable: name, prefix: [], fromFallback: true, source, displayPath: name };
      } catch (err) {
        if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(err.code)) throw err;
      }
    }
  }
  return null;
}

function runSyncGenerator(gen) {
  let step = gen.next();
  while (!step.done) {
    const [op, name, arg] = step.value;
    let value;
    try {
      if (op === 'stat') value = fs.statSync(name, { throwIfNoEntry: false });
      else if (op === 'lstat') value = fs.lstatSync(name, { throwIfNoEntry: false });
      else if (op === 'realpath') value = fs.realpathSync(name);
      else if (op === 'readdir') {
        try { value = fs.readdirSync(name); } catch { value = []; }
      }
      else value = fs[op + 'Sync'](name, arg);
    } catch (err) { step = gen.throw(err); continue; }
    step = gen.next(value);
  }
  return step.value;
}

export function resolveLocalCommandDetailed(command, env = process.env, options = {}) {
  return runSyncGenerator(lookupDetailed(command, env, options));
}

export function resolveLocalCommand(command, env = process.env, options = {}) {
  const detail = resolveLocalCommandDetailed(command, env, options);
  return detail ? { executable: detail.executable, prefix: detail.prefix } : null;
}

// The probe supplies bounded asynchronous filesystem reads. Keep discovery and
// execution on the same ordered lookup, including validation of complete shims.
export async function resolveLocalCommandAsync(command, env, read, options = {}) {
  const search = lookupDetailed(command, env, options);
  let step = search.next();
  while (!step.done) {
    let value;
    try { value = await read(...step.value); }
    catch (err) { step = search.throw(err); continue; }
    step = search.next(value);
  }
  const detail = step.value;
  return detail ? { executable: detail.executable, prefix: detail.prefix } : null;
}

export function spawnLocalCommand(command, args, options = {}, spawnFn = spawn) {
  const platform = options?.platform || process.platform;
  const effectiveSpawn = typeof spawnFn === 'function' ? spawnFn : spawn;
  const env = options?.env || process.env;
  const lookupOpts = {
    platform,
    systemApplicationsDir: options?.systemApplicationsDir,
    applicationsDirs: options?.applicationsDirs,
    systemBinDirs: options?.systemBinDirs,
    optDirs: options?.optDirs,
    usrShareDirs: options?.usrShareDirs,
  };
  if (platform !== 'win32') {
    const detail = !isPlatformAbsolute(command, platform) && (platform === 'darwin' || platform === 'linux')
      ? resolveLocalCommandDetailed(command, env, lookupOpts)
      : null;
    if (detail && detail.fromFallback) {
      return effectiveSpawn(detail.executable, [...detail.prefix, ...args], { ...options, shell: false });
    }
    return effectiveSpawn(command, args, options);
  }
  const launch = resolveLocalCommand(command, env, lookupOpts);
  if (!launch) throw Object.assign(new Error('No native executable or supported npm launcher for ' + command), { code: 'ENOENT' });
  if (isWindowsCmdWrapper(launch)) {
    const safeArgs = Array.isArray(args) ? args : [];
    for (const arg of safeArgs) {
      if (typeof arg !== 'string' || UNSAFE_CMD_METACHAR_RE.test(arg)) {
        throw Object.assign(
          new Error('Refusing to pass shell metacharacters to Windows cmd.exe launcher for ' + command),
          { code: 'UNSAFE_CMD_ARG' },
        );
      }
    }
  }
  return effectiveSpawn(launch.executable, [...launch.prefix, ...args], { ...options, shell: false, windowsHide: true });
}

export function validateExecutablePath(candidatePath, options = {}) {
  const platform = options?.platform || process.platform;
  const windows = platform === 'win32';
  if (typeof candidatePath !== 'string') {
    return { ok: false, error: 'invalid_path', message: 'CLI path must be a non-empty string.' };
  }
  const trimmed = candidatePath.trim();
  if (!trimmed || trimmed.length > 512) {
    return { ok: false, error: 'invalid_path', message: 'CLI path must be 1..512 characters.' };
  }
  if ((windows ? UNSAFE_CMD_METACHAR_RE : UNSAFE_POSIX_METACHAR_RE).test(trimmed)) {
    return { ok: false, error: 'unsafe_path', message: 'CLI path contains disallowed shell metacharacters.' };
  }
  if (!isPlatformAbsolute(trimmed, platform)) {
    return { ok: false, error: 'relative_path', message: 'CLI path must be an absolute executable path.' };
  }
  let stat;
  try {
    stat = fs.statSync(trimmed);
  } catch {
    return { ok: false, error: 'not_found', message: `Executable not found: ${trimmed}` };
  }
  if (!stat.isFile()) {
    return { ok: false, error: 'not_a_file', message: `CLI path is not a regular file: ${trimmed}` };
  }
  if (windows) {
    if (!/\.(exe|com|cmd|bat)$/i.test(trimmed)) {
      return { ok: false, error: 'not_executable', message: `Windows CLI path must end in .exe, .cmd, .bat, or .com: ${trimmed}` };
    }
  } else {
    try {
      fs.accessSync(trimmed, fs.constants.X_OK);
    } catch {
      return { ok: false, error: 'not_executable', message: `CLI file is not executable (missing +x): ${trimmed}` };
    }
  }
  let resolved = trimmed;
  try {
    resolved = fs.realpathSync(trimmed);
  } catch {
    resolved = trimmed;
  }
  return { ok: true, path: trimmed, realpath: resolved };
}

/**
 * Discover ALL installed consumer CLI candidates for one vendor (`codex`, `claude`, `gemini`/`agy`, `grok`)
 * or all 4 vendors (`all` / omitted) across macOS, Windows, and Linux.
 * Deduplicates by realpath, verifies regular executable file + X_OK (or Windows exe/cmd), and enforces
 * realpath containment for desktop app bundles / claude-code / Programs directories.
 */
export function discoverVendorClis(vendor = 'all', options = {}) {
  const norm = normalizeCliVendor(vendor);
  if (!norm) return [];
  const platform = options?.platform || process.platform;
  const windows = platform === 'win32';
  const env = options?.env && typeof options.env === 'object' ? options.env : process.env;
  const existingSet = new Set();
  const addExisting = (p) => {
    if (typeof p !== 'string' || !p.trim()) return;
    const raw = p.trim();
    existingSet.add(windows ? raw.toLowerCase() : raw);
    try {
      const rp = fs.realpathSync(raw);
      existingSet.add(windows ? rp.toLowerCase() : rp);
    } catch { /* ignore */ }
  };
  if (Array.isArray(options?.existingPaths)) {
    for (const p of options.existingPaths) addExisting(p);
  }
  if (options?.existingByProvider && typeof options.existingByProvider === 'object') {
    for (const val of Object.values(options.existingByProvider)) {
      if (typeof val === 'string') addExisting(val);
      else if (Array.isArray(val)) val.forEach(addExisting);
    }
  }

  const requestedVendors = norm === 'all'
    ? ['codex', 'claude', 'gemini', 'grok']
    : [norm];
  const rawLower = typeof vendor === 'string' ? vendor.trim().toLowerCase() : '';

  const pathVal = getEnvValue(env, 'PATH', platform);
  const pathDelim = windows ? ';' : ':';
  const pathDirs = String(pathVal || '').split(pathDelim)
    .map((d) => (windows ? d.replace(/^"(.*)"$/, '$1') : d).trim())
    .filter((d) => d && isPlatformAbsolute(d, platform));
  const winExts = ['.exe', '.com', '.cmd', '.bat'];

  const results = [];
  const seenRealpaths = new Set();

  const tryAccept = ({ vendorName, provider, bin, candidatePath, contentsDir, source }) => {
    try {
      if (contentsDir) {
        const lstat = fs.lstatSync(candidatePath, { throwIfNoEntry: false });
        if (!lstat) return;
        const realTarget = fs.realpathSync(candidatePath);
        const realRoot = fs.realpathSync(contentsDir);
        if (!isContainedInRoot(realTarget, realRoot, platform)) return;
      }
      const stat = fs.statSync(candidatePath, { throwIfNoEntry: false });
      if (!stat?.isFile()) return;
      if (windows) {
        if (!/\.(exe|com|cmd|bat)$/i.test(candidatePath)) return;
        if (/\.(cmd|bat)$/i.test(candidatePath) && UNSAFE_CMD_METACHAR_RE.test(candidatePath)) return;
      } else {
        fs.accessSync(candidatePath, fs.constants.X_OK);
      }
      let rp;
      try { rp = fs.realpathSync(candidatePath); } catch { rp = candidatePath; }
      const dedupKey = `${provider}\0${windows ? rp.toLowerCase() : rp}`;
      if (seenRealpaths.has(dedupKey)) return;
      seenRealpaths.add(dedupKey);
      const alreadyAdded = existingSet.has(windows ? candidatePath.toLowerCase() : candidatePath)
        || existingSet.has(windows ? rp.toLowerCase() : rp);
      results.push({
        vendor: vendorName,
        provider,
        bin,
        path: candidatePath,
        realpath: rp,
        source,
        alreadyAdded,
      });
    } catch { /* unreadable or missing */ }
  };

  for (const v of requestedVendors) {
    const spec = VENDOR_CLI_SPECS[v];
    if (!spec) continue;
    // If user asked explicitly for "gemini", put gemini before agy; if "agy"/"antigravity", put agy first
    const bins = (v === 'gemini' && rawLower === 'gemini')
      ? ['gemini', 'agy']
      : [...spec.bins];
    for (const bin of bins) {
      const provider = spec.binProviders[bin] || spec.defaultProvider;
      // 1. All matches on PATH first
      const exts = windows ? winExts : [''];
      for (const dir of pathDirs) {
        for (const ext of exts) {
          tryAccept({
            vendorName: v,
            provider,
            bin,
            candidatePath: path.join(dir, bin + ext),
            contentsDir: null,
            source: 'PATH',
          });
        }
      }
      // 2. All cross-platform consumer app & user-tool fallback locations
      const fallbacks = platformCliFallbackCandidates(bin, env, { ...options, platform });
      for (const fb of fallbacks) {
        tryAccept({
          vendorName: v,
          provider,
          bin,
          candidatePath: fb.executable,
          contentsDir: fb.contentsDir,
          source: fb.source,
        });
      }
    }
  }

  return results;
}
