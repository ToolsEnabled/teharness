'use strict';

/* WHAT THIS PERSON CAN USE, FOUND WITHOUT A MODEL CALL.
 *
 * - Agent CLIs: each described agent whose program is on PATH, and whether it
 *   is signed in, asked through that agent's own status command with the
 *   person's own environment. Fleet never reads a sign-in file.
 * - API models: which known key NAMES are set. Values are never read, printed
 *   or stored; inside OpenShell they are placeholders anyway.
 * - Local models: model servers already running on loopback (inside OpenShell,
 *   on the host through host.openshell.internal) that answer /v1/models.
 *   Fleet never starts or stops a model server.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawnHidden } = require('../proc/hidden-spawn');
const { loadRegistry } = require('./registry');

const ENDPOINTS_FILE = path.resolve(__dirname, '..', '..', '..', 'config', 'model-endpoints.json');
const STATUS_TIMEOUT_MS = 10_000;
// Node-based CLIs can take several seconds just to print a version on a busy
// machine (measured 6.9 s for OpenCode 1.18.34 under load); discovery only
// runs from terminal commands, never inside an agent's session.
const VERSION_TIMEOUT_MS = 15_000;
const LOCAL_TIMEOUT_MS = 1_500;
const MAX_OUTPUT = 64 * 1024;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/+-]{0,199}$/;

function readEndpoints(file = ENDPOINTS_FILE) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!parsed || parsed.schemaVersion !== 1 || !Array.isArray(parsed.api) || !Array.isArray(parsed.local)) {
    throw Object.assign(new Error('config/model-endpoints.json is not a valid endpoint list.'), { code: 'AGENT_ENDPOINTS_INVALID' });
  }
  return parsed;
}

const FALLBACK_CLI_SET = new Set(['codex', 'agy', 'claude', 'grok', 'gemini']);
const MACOS_DEFAULT_SYSTEM_BIN_DIRS = Object.freeze(['/opt/homebrew/bin', '/usr/local/bin']);
const LINUX_DEFAULT_SYSTEM_BIN_DIRS = Object.freeze(['/usr/local/bin']);
const LINUX_DEFAULT_OPT_DIRS = Object.freeze(['/opt']);
const LINUX_DEFAULT_USR_SHARE_DIRS = Object.freeze(['/usr/share']);
const SEMVER_DIR_RE = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function isPlatformAbs(p, platform) {
  if (typeof p !== 'string') return false;
  const t = p.trim();
  if (!t) return false;
  return path.isAbsolute(t) || (platform === 'win32' && path.win32.isAbsolute(t));
}

function readEnvStr(env, key, platform) {
  if (!env || typeof env !== 'object') return '';
  if (Object.hasOwn(env, key) && typeof env[key] === 'string') return env[key];
  if (platform === 'win32') {
    const low = key.toLowerCase();
    for (const k of Object.keys(env)) {
      if (k.toLowerCase() === low && typeof env[k] === 'string') return env[k];
    }
  }
  return '';
}

function readEnvAbs(env, key, platform) {
  const v = readEnvStr(env, key, platform).trim();
  return isPlatformAbs(v, platform) ? v : '';
}

function listSemverSubdirsDesc(dir) {
  let entries;
  try { entries = fs.readdirSync(dir); } catch { return []; }
  const parse = (s) => {
    const m = SEMVER_DIR_RE.exec(String(s || ''));
    if (!m) return null;
    return { major: Number(m[1]) || 0, minor: Number(m[2] ?? 0) || 0, patch: Number(m[3] ?? 0) || 0, pre: m[4] || null };
  };
  return entries
    .filter(name => typeof name === 'string' && SEMVER_DIR_RE.test(name))
    .sort((a, b) => {
      const pa = parse(a), pb = parse(b);
      if (pb.major !== pa.major) return pb.major - pa.major;
      if (pb.minor !== pa.minor) return pb.minor - pa.minor;
      if (pb.patch !== pa.patch) return pb.patch - pa.patch;
      if (!pa.pre && pb.pre) return -1;
      if (pa.pre && !pb.pre) return 1;
      return String(b).localeCompare(String(a));
    })
    .slice(0, 16);
}

function isContainedInRoot(realTarget, realRoot, platform) {
  if (!realTarget || !realRoot) return false;
  const t = platform === 'win32' ? realTarget.toLowerCase() : realTarget;
  const r = platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const pref = r.endsWith(path.sep) ? r : `${r}${path.sep}`;
  return t.startsWith(pref);
}

const ISOLATED_SEAT_HOME_RE = /[\\/](?:\.local[\\/]share[\\/][A-Za-z0-9._-]+[\\/]homes|\.telogins[\\/](?:accounts|seats))(?:[\\/]|$)/;

/** Cross-platform consumer app-bundle & user-tool CLI fallback candidates (strictly AFTER PATH misses, bare-PATH hermetic). */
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

function nestedHostRealHome(homeDir, platform, allowHostSys) {
  if (!homeDir || !allowHostSys || platform !== process.platform) return null;
  if (!ISOLATED_SEAT_HOME_RE.test(homeDir)) return null;
  try {
    const realHome = os.userInfo().homedir;
    if (realHome && homeDir.startsWith(realHome + '/') && homeDir !== realHome) return realHome;
  } catch { /* ignore */ }
  return null;
}

function platformCliFallbackCandidates(command, env = {}, options = {}) {
  const platform = options.platform || process.platform;
  if (!FALLBACK_CLI_SET.has(command)) return [];

  const candidates = [];
  const seen = new Set();
  const push = (candidate, contentsDir = null) => {
    if (typeof candidate !== 'string' || !candidate || !isPlatformAbs(candidate, platform) || seen.has(candidate)) return;
    seen.add(candidate);
    candidates.push({ candidate, contentsDir });
  };

  if (platform === 'darwin') {
    const homeDir = readEnvAbs(env, 'HOME', 'darwin');
    const hasExplicitSysApps = options.systemApplicationsDir !== undefined || Array.isArray(options.applicationsDirs);
    const hasExplicitSysBins = Array.isArray(options.systemBinDirs);
    if (!homeDir && !hasExplicitSysApps && !hasExplicitSysBins) return [];

    const allowHostSys = Boolean(homeDir) && !isFencedSandboxPath(env, homeDir);
    const rawAppDirs = Array.isArray(options.applicationsDirs)
      ? options.applicationsDirs
      : (options.systemApplicationsDir !== undefined
          ? [options.systemApplicationsDir]
          : (allowHostSys ? ['/Applications'] : []));
    const allAppDirs = rawAppDirs
      .filter(d => typeof d === 'string' && isPlatformAbs(d, 'darwin'))
      .map(d => d.trim());
    if (homeDir) allAppDirs.push(path.join(homeDir, 'Applications'));

    if (command === 'codex') {
      for (const appsDir of allAppDirs) {
        const contentsDir = path.join(appsDir, 'Codex.app', 'Contents');
        push(path.join(contentsDir, 'Resources', 'codex'), contentsDir);
        push(path.join(contentsDir, 'Resources', 'app.asar.unpacked', 'codex'), contentsDir);
      }
      if (homeDir) push(path.join(homeDir, 'Library', 'Application Support', 'Codex', 'bin', 'codex'));
    } else if (command === 'claude') {
      if (homeDir) {
        const ccDir = path.join(homeDir, 'Library', 'Application Support', 'Claude', 'claude-code');
        for (const ver of listSemverSubdirsDesc(ccDir)) push(path.join(ccDir, ver, 'claude'), ccDir);
      }
      for (const appsDir of allAppDirs) {
        const contentsDir = path.join(appsDir, 'Claude.app', 'Contents');
        push(path.join(contentsDir, 'Helpers', 'claude'), contentsDir);
      }
      if (homeDir) push(path.join(homeDir, '.claude', 'local', 'claude'));
    } else if (command === 'agy') {
      for (const appsDir of allAppDirs) {
        const contentsDir = path.join(appsDir, 'Antigravity.app', 'Contents');
        push(path.join(contentsDir, 'Resources', 'app', 'bin', 'agy'), contentsDir);
        push(path.join(contentsDir, 'Resources', 'app', 'bin', 'antigravity'), contentsDir);
        push(path.join(contentsDir, 'Resources', 'agy'), contentsDir);
      }
      if (homeDir) {
        push(path.join(homeDir, 'Library', 'Application Support', 'Antigravity', 'bin', 'agy'));
        push(path.join(homeDir, 'Library', 'Application Support', 'Antigravity', 'bin', 'antigravity'));
        push(path.join(homeDir, '.antigravity', 'antigravity', 'bin', 'agy'));
        push(path.join(homeDir, '.antigravity', 'bin', 'agy'));
      }
    }

    if (homeDir) {
      push(path.join(homeDir, '.local', 'bin', command));
      push(path.join(homeDir, '.npm-global', 'bin', command));
      push(path.join(homeDir, '.bun', 'bin', command));
      push(path.join(homeDir, '.volta', 'bin', command));
      const nvmDir = path.join(homeDir, '.nvm', 'versions', 'node');
      for (const ver of listSemverSubdirsDesc(nvmDir)) push(path.join(nvmDir, ver, 'bin', command), nvmDir);
    }
    const darwinRealHome = nestedHostRealHome(homeDir, 'darwin', allowHostSys);
    if (darwinRealHome) {
      push(path.join(darwinRealHome, '.local', 'bin', command));
      if (command === 'agy') push(path.join(darwinRealHome, '.antigravity', 'bin', 'agy'));
    }
    const sysBinDirs = hasExplicitSysBins ? options.systemBinDirs : (allowHostSys ? MACOS_DEFAULT_SYSTEM_BIN_DIRS : []);
    for (const dir of sysBinDirs) {
      if (typeof dir !== 'string' || !isPlatformAbs(dir, 'darwin')) continue;
      push(path.join(dir.trim(), command));
    }
    return candidates;
  }

  if (platform === 'win32') {
    const userProfile = readEnvAbs(env, 'USERPROFILE', 'win32');
    const localAppData = readEnvAbs(env, 'LOCALAPPDATA', 'win32');
    const appData = readEnvAbs(env, 'APPDATA', 'win32');
    if (!userProfile && !localAppData && !appData) return [];

    const programsDir = localAppData ? path.join(localAppData, 'Programs') : '';
    if (command === 'claude') {
      if (appData) {
        const ccDir = path.join(appData, 'Claude', 'claude-code');
        for (const ver of listSemverSubdirsDesc(ccDir)) push(path.join(ccDir, ver, 'claude.exe'), ccDir);
      }
      if (localAppData) {
        const acDir = path.join(localAppData, 'AnthropicClaude');
        push(path.join(acDir, 'claude.exe'), acDir);
        push(path.join(programsDir, 'claude-code', 'claude.exe'), programsDir);
      }
      if (userProfile) push(path.join(userProfile, '.local', 'bin', 'claude.exe'));
      if (appData) push(path.join(appData, 'npm', 'claude.cmd'));
      if (userProfile) push(path.join(userProfile, '.bun', 'bin', 'claude.exe'));
    } else if (command === 'codex') {
      if (localAppData) {
        push(path.join(programsDir, 'Codex', 'resources', 'codex.exe'), programsDir);
        push(path.join(programsDir, 'Codex', 'codex.exe'), programsDir);
      }
      if (userProfile) push(path.join(userProfile, '.local', 'bin', 'codex.exe'));
      if (appData) push(path.join(appData, 'npm', 'codex.cmd'));
      if (userProfile) push(path.join(userProfile, '.bun', 'bin', 'codex.exe'));
    } else if (command === 'agy') {
      if (localAppData) {
        const agyDir = path.join(programsDir, 'Antigravity', 'resources', 'app', 'bin');
        push(path.join(agyDir, 'agy.cmd'), programsDir);
        push(path.join(agyDir, 'agy.exe'), programsDir);
        push(path.join(agyDir, 'antigravity.cmd'), programsDir);
        push(path.join(localAppData, 'agy', 'bin', 'agy.exe'));
        push(path.join(localAppData, 'agy', 'bin', 'agy.cmd'));
        push(path.join(localAppData, 'Antigravity', 'bin', 'agy.exe'));
        push(path.join(localAppData, 'Antigravity', 'bin', 'agy.cmd'));
      }
      if (userProfile) {
        push(path.join(userProfile, '.antigravity', 'bin', 'agy.exe'));
        push(path.join(userProfile, '.antigravity', 'bin', 'agy.cmd'));
        push(path.join(userProfile, '.local', 'bin', 'agy.exe'));
        push(path.join(userProfile, '.local', 'bin', 'agy.cmd'));
      }
      if (appData) {
        push(path.join(appData, 'npm', 'agy.cmd'));
        push(path.join(appData, 'npm', 'antigravity.cmd'));
      }
    } else if (command === 'gemini' || command === 'grok') {
      if (userProfile) {
        push(path.join(userProfile, '.local', 'bin', `${command}.exe`));
        push(path.join(userProfile, '.local', 'bin', `${command}.cmd`));
      }
      if (appData) push(path.join(appData, 'npm', `${command}.cmd`));
      if (userProfile) push(path.join(userProfile, '.bun', 'bin', `${command}.exe`));
    }
    return candidates;
  }

  if (platform === 'linux') {
    const homeDir = readEnvAbs(env, 'HOME', 'linux');
    const hasExplicitOpt = Array.isArray(options.optDirs);
    const hasExplicitShare = Array.isArray(options.usrShareDirs);
    const hasExplicitSysBins = Array.isArray(options.systemBinDirs);
    if (!homeDir && !hasExplicitOpt && !hasExplicitShare && !hasExplicitSysBins) return [];

    const allowHostSys = Boolean(homeDir) && !isFencedSandboxPath(env, homeDir);
    const optDirs = (hasExplicitOpt ? options.optDirs : (allowHostSys ? LINUX_DEFAULT_OPT_DIRS : []))
      .filter(d => typeof d === 'string' && isPlatformAbs(d, 'linux'))
      .map(d => d.trim());
    const usrShareDirs = (hasExplicitShare ? options.usrShareDirs : (allowHostSys ? LINUX_DEFAULT_USR_SHARE_DIRS : []))
      .filter(d => typeof d === 'string' && isPlatformAbs(d, 'linux'))
      .map(d => d.trim());

    if (command === 'claude') {
      if (homeDir) {
        const ccDir = path.join(homeDir, '.config', 'Claude', 'claude-code');
        for (const ver of listSemverSubdirsDesc(ccDir)) push(path.join(ccDir, ver, 'claude'), ccDir);
        push(path.join(homeDir, '.claude', 'local', 'claude'));
      }
    } else if (command === 'codex') {
      for (const optDir of optDirs) {
        const codexRoot = path.join(optDir, 'Codex');
        push(path.join(codexRoot, 'resources', 'codex'), codexRoot);
      }
    } else if (command === 'agy') {
      for (const optDir of optDirs) {
        const agyRoot = path.join(optDir, 'Antigravity');
        push(path.join(agyRoot, 'resources', 'app', 'bin', 'agy'), agyRoot);
        push(path.join(agyRoot, 'resources', 'app', 'bin', 'antigravity'), agyRoot);
      }
      for (const shareDir of usrShareDirs) {
        const shareRoot = path.join(shareDir, 'antigravity');
        push(path.join(shareRoot, 'resources', 'app', 'bin', 'agy'), shareRoot);
        push(path.join(shareRoot, 'resources', 'app', 'bin', 'antigravity'), shareRoot);
      }
      if (homeDir) {
        push(path.join(homeDir, '.antigravity', 'antigravity', 'bin', 'agy'));
        push(path.join(homeDir, '.antigravity', 'bin', 'agy'));
      }
    }

    if (homeDir) push(path.join(homeDir, '.local', 'bin', command));
    const linuxRealHome = nestedHostRealHome(homeDir, 'linux', allowHostSys);
    if (linuxRealHome) {
      push(path.join(linuxRealHome, '.local', 'bin', command));
      if (command === 'agy') push(path.join(linuxRealHome, '.antigravity', 'bin', 'agy'));
    }
    const sysBinDirs = hasExplicitSysBins ? options.systemBinDirs : (allowHostSys ? LINUX_DEFAULT_SYSTEM_BIN_DIRS : []);
    for (const dir of sysBinDirs) {
      if (typeof dir !== 'string' || !isPlatformAbs(dir, 'linux')) continue;
      push(path.join(dir.trim(), command));
    }
    if (homeDir) {
      push(path.join(homeDir, '.npm-global', 'bin', command));
      push(path.join(homeDir, '.bun', 'bin', command));
      push(path.join(homeDir, '.volta', 'bin', command));
      const nvmDir = path.join(homeDir, '.nvm', 'versions', 'node');
      for (const ver of listSemverSubdirsDesc(nvmDir)) push(path.join(nvmDir, ver, 'bin', command), nvmDir);
    }
    return candidates;
  }

  return [];
}

/** The first executable named `command` on the environment's PATH (or cross-platform consumer app/user fallback), or null. */
function findOnPath(command, env = process.env, options = {}) {
  const platform = options.platform || process.platform;
  const windows = platform === 'win32';
  const delim = windows ? ';' : ':';
  const pathVal = readEnvStr(env, 'PATH', platform);
  const dirs = String(pathVal || '').split(delim)
    .map(dir => (windows ? dir.replace(/^"(.*)"$/, '$1') : dir).trim())
    .filter(dir => dir && isPlatformAbs(dir, platform));
  const exts = windows && !path.extname(command) ? ['.exe', '.com', '.cmd', '.bat'] : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, command + ext);
      try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) continue;
        if (!windows) fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch { /* not here */ }
    }
  }
  for (const { candidate, contentsDir } of platformCliFallbackCandidates(command, env, options)) {
    try {
      if (contentsDir) {
        fs.lstatSync(candidate);
        const realTarget = fs.realpathSync(candidate);
        const realRoot = fs.realpathSync(contentsDir);
        if (!isContainedInRoot(realTarget, realRoot, platform)) continue;
      }
      const stat = fs.statSync(candidate);
      if (!stat.isFile()) continue;
      if (!windows) fs.accessSync(candidate, fs.constants.X_OK);
      else if (!/\.(exe|com|cmd|bat)$/i.test(candidate)) continue;
      return candidate;
    } catch { /* not here */ }
  }
  return null;
}

/** Run a program once and collect bounded output. Never throws for a failed run. */
function runOnce(executable, args, { env, timeoutMs, cwd }) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawnHidden(executable, args, { env, cwd, agentCli: true, containProcessTree: false, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: null, stdout: '', stderr: '', error: error.code || 'SPAWN_FAILED' });
      return;
    }
    let stdout = '', stderr = '', settled = false;
    const finish = result => { if (!settled) { settled = true; clearTimeout(timer); resolve(result); } };
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } finish({ code: null, stdout, stderr, error: 'TIMEOUT' }); }, timeoutMs);
    child.stdout.on('data', chunk => { if (stdout.length < MAX_OUTPUT) stdout += chunk; });
    child.stderr.on('data', chunk => { if (stderr.length < MAX_OUTPUT) stderr += chunk; });
    child.on('error', error => finish({ code: null, stdout, stderr, error: error.code || 'SPAWN_FAILED' }));
    child.on('close', code => finish({ code, stdout, stderr, error: null }));
  });
}

function signInFrom(descriptor, run) {
  const how = descriptor.signIn.how;
  if (descriptor.signIn.result === 'unknown') return { state: 'unknown', method: null, how };
  if (!run || run.error) return { state: 'unknown', method: null, how, note: run && run.error === 'TIMEOUT' ? 'its status command timed out' : 'its status command could not run' };
  if (descriptor.signIn.result === 'exit-code') {
    const first = `${run.stdout}\n${run.stderr}`.split('\n').map(line => line.trim()).find(Boolean) || null;
    return run.code === 0
      ? { state: 'signed-in', method: first && first.length <= 120 ? first : null, how }
      : { state: 'signed-out', method: null, how };
  }
  let parsed;
  try { parsed = JSON.parse(run.stdout); } catch { return { state: 'unknown', method: null, how, note: 'its status output was not JSON' }; }
  const signedIn = parsed && parsed[descriptor.signIn.signedInField];
  const method = descriptor.signIn.methodField && typeof parsed[descriptor.signIn.methodField] === 'string'
    ? parsed[descriptor.signIn.methodField].slice(0, 120) : null;
  if (signedIn === true) return { state: 'signed-in', method, how };
  if (signedIn === false) return { state: 'signed-out', method: null, how };
  return { state: 'unknown', method: null, how };
}

async function discoverCliAgents({ env = process.env, registry = loadRegistry({ env }), cwd = require('node:os').tmpdir(), run = runOnce } = {}) {
  return Promise.all(registry.agents.map(async descriptor => {
    const executable = findOnPath(descriptor.command, env);
    const base = { id: descriptor.id, name: descriptor.name, command: descriptor.command, driver: descriptor.worker.driver,
      held: descriptor.worker.held || null,
      models: descriptor.worker.held ? null : require('./model-discovery').discoverModels(descriptor, { env }) };
    if (!executable) return { ...base, installed: false, path: null, version: null, signIn: { state: 'not-installed', method: null, how: descriptor.signIn.how } };
    const [version, status] = await Promise.all([
      run(executable, ['--version'], { env, timeoutMs: VERSION_TIMEOUT_MS, cwd }),
      descriptor.signIn.result === 'unknown' ? null : run(executable, descriptor.signIn.statusArgs, { env, timeoutMs: STATUS_TIMEOUT_MS, cwd })
    ]);
    const versionLine = version && version.code === 0 ? version.stdout.split('\n').map(line => line.trim()).find(Boolean) || null : null;
    return { ...base, installed: true, path: executable, version: versionLine && versionLine.length <= 120 ? versionLine : null,
      signIn: signInFrom(descriptor, status) };
  }));
}

function discoverApiModels({ env = process.env, endpoints = readEndpoints() } = {}) {
  return endpoints.api.map(row => ({
    id: row.id, name: row.name, keyEnv: row.keyEnv, transport: row.transport, endpoint: row.endpoint,
    keySet: Object.hasOwn(env, row.keyEnv)
  }));
}

function getJson(url, timeoutMs) {
  return new Promise(resolve => {
    const request = http.get(url, { timeout: timeoutMs }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { if (body.length < MAX_OUTPUT) body += chunk; });
      response.on('end', () => {
        if (response.statusCode !== 200) return resolve(null);
        try { resolve(JSON.parse(body)); } catch { resolve(null); }
      });
    });
    request.on('timeout', () => { request.destroy(); resolve(null); });
    request.on('error', () => resolve(null));
  });
}

async function discoverLocalModels({ env = process.env, endpoints = readEndpoints(), host = null, timeoutMs = LOCAL_TIMEOUT_MS } = {}) {
  const insideSandbox = require('../openshell-inside').isInsideOpenShellSandbox(env);
  const where = host || (insideSandbox ? 'host.openshell.internal' : '127.0.0.1');
  return Promise.all(endpoints.local.map(async row => {
    const base = `http://${where}:${row.port}`;
    const listing = await getJson(`${base}/v1/models`, timeoutMs);
    const models = listing && Array.isArray(listing.data)
      ? listing.data.map(item => item && item.id).filter(id => typeof id === 'string' && MODEL_ID.test(id)).slice(0, 50)
      : [];
    return { id: row.id, name: row.name, url: base, running: listing !== null, models,
      chatEndpoint: `${base}/v1/chat/completions` };
  }));
}

async function discover(options = {}) {
  const env = options.env || process.env;
  const [cliAgents, localModels] = await Promise.all([
    discoverCliAgents({ ...options, env }),
    discoverLocalModels({ ...options, env })
  ]);
  return { cliAgents, apiModels: discoverApiModels({ ...options, env }), localModels };
}

function formatDiscovery(found) {
  const lines = ['Agent CLIs'];
  for (const agent of found.cliAgents) {
    const state = agent.signIn.state === 'signed-in' ? `signed in${agent.signIn.method ? ` (${agent.signIn.method})` : ''}`
      : agent.signIn.state === 'signed-out' ? `not signed in: ${agent.signIn.how}`
        : agent.signIn.state === 'not-installed' ? 'not installed'
          : `sign-in checked when it starts${agent.signIn.note ? ` (${agent.signIn.note})` : ''}`;
    lines.push(`  ${agent.name.padEnd(14)} ${agent.installed ? (agent.version || 'installed') : ''}`.trimEnd());
    lines.push(`    ${state}`);
    if (agent.held) lines.push(`    lead only: ${agent.held}`);
    else if (agent.installed && agent.models) {
      // The agent's own list, in its own order and words; Fleet ships none.
      const listed = agent.models.models;
      lines.push(`    worker choices: ${agent.id} (its own default)${listed.length ? `, ${listed.map(model => `${agent.id}/${model.id}`).join(', ')}` : ''}`);
      lines.push(`    models: ${agent.models.state === 'listed' ? `${listed.length} from ${agent.name}'s own list (${agent.models.source})${agent.models.defaultModel ? `; its default ${agent.models.defaultModel}` : ''}` : agent.models.reason}`);
    }
  }
  lines.push('', 'API models (key names only; values are never read)');
  for (const api of found.apiModels) lines.push(`  ${api.name.padEnd(32)} ${api.keySet ? `${api.keyEnv} is set` : `${api.keyEnv} not set`}  id: ${api.id}`);
  lines.push('', 'Local model servers (already running; Fleet never starts one)');
  for (const local of found.localModels) {
    lines.push(`  ${local.name.padEnd(18)} ${local.running ? `${local.url}  ${local.models.length ? local.models.join(', ') : 'no models listed'}` : 'not running'}  id: ${local.id}`);
  }
  return `${lines.join('\n')}\n`;
}

/** Discovery-to-connection uses the same operator save command and validation. */
async function agentsCommand(argv, { env = process.env, stdout = process.stdout, stateRoot, endpoints = readEndpoints() } = {}) {
  const usage = () => { throw Object.assign(new Error('Usage: toolsenabled agents [--json]; toolsenabled agents add DISCOVERED_ID --model ID [--name NAME]'), { code: 'AGENTS_USAGE' }); };
  if (!Array.isArray(argv) || argv.some(value => typeof value !== 'string')) usage();
  if (argv[0] === 'add') {
    const id = argv[1], flags = {};
    for (let at = 2; at < argv.length; at += 2) {
      const flag = argv[at], value = argv[at + 1];
      if (!['--model', '--name'].includes(flag) || Object.hasOwn(flags, flag) || !value || value.startsWith('--')) usage();
      flags[flag] = value;
    }
    if (!id || !flags['--model']) usage();
    const refuse = message => { throw Object.assign(new Error(message), { code: 'AGENTS_CONNECTION_UNAVAILABLE' }); };
    const api = discoverApiModels({ env, endpoints }).find(row => row.id === id);
    let args;
    if (api) {
      if (!api.keySet) refuse('This API endpoint needs its named key variable to be set before adding a connection.');
      const inside = require('../openshell-inside').isInsideOpenShellSandbox(env);
      args = ['--transport', api.transport, '--endpoint', api.endpoint, '--source', 'api',
        '--auth', inside ? 'openshell' : 'env', '--token-env', api.keyEnv];
    } else {
      const row = endpoints.local.find(item => item.id === id);
      if (!row) refuse('No discovered API endpoint or local server has that id. Run toolsenabled agents to see available ids.');
      const [local] = await discoverLocalModels({ env, endpoints: { ...endpoints, local: [row] } });
      if (!local.running) refuse('This local model server is not running. Start it yourself before adding a connection.');
      args = ['--transport', 'openai-chat', '--endpoint', local.chatEndpoint, '--source', 'local', '--auth', 'none'];
    }
    return require('../openshell-model-connections').connectionCommand([
      'add', flags['--name'] || id, '--model', flags['--model'], ...args
    ], { env, stdout, stateRoot });
  }
  if (argv.length > 1 || (argv.length === 1 && argv[0] !== '--json')) {
    usage();
  }
  const found = await discover({ env, endpoints });
  stdout.write(argv[0] === '--json' ? `${JSON.stringify(found)}\n` : formatDiscovery(found));
  return 0;
}

module.exports = Object.freeze({
  ENDPOINTS_FILE, readEndpoints, findOnPath, runOnce, signInFrom,
  discoverCliAgents, discoverApiModels, discoverLocalModels, discover, formatDiscovery, agentsCommand
});
