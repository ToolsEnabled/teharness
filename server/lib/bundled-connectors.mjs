import fs from 'node:fs';
import os from 'node:os';
import { effectiveUserHomeDir, isIsolatedSeatPath, nonSeatXdgDir, userStateDirectory } from './state-migration.mjs';
import { resolveStableReleasePath } from './operator-mcp.mjs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { pidAlive, readPrivateJson, stagedRuntimeRootOf } from './fleet-hub-supervisor.mjs';

const execFileAsync = promisify(execFile);

const vendor = fileURLToPath(new URL('../vendor/connectors/', import.meta.url));
const manifest = JSON.parse(fs.readFileSync(path.join(vendor, 'manifest.json'), 'utf8'));
const cli = resolveStableReleasePath(path.resolve(vendor, manifest.launcher));
const engineDigest = manifest.toolsengine.sha256;

export function screenControlEntryPath() {
  return fileURLToPath(new URL('../vendor/screen-control/bin/screen-control.mjs', import.meta.url));
}

export function screenControlConnectorSpec({ sessionId = 'local', stateDir = null, display = null, allowSignIn = false } = {}) {
  const env = { TE_SCREEN_SESSION: String(sessionId || 'local') };
  if (stateDir) env.TE_SCREEN_STATE_DIR = path.resolve(stateDir);
  if (display) env.TE_SCREEN_DISPLAY = String(display);
  if (allowSignIn) env.TE_SCREEN_ALLOW_SIGN_IN = '1';
  return {
    command: process.execPath,
    args: [cli, 'connector', 'screen-control'],
    env,
  };
}

export function parseScreenControlCommand(rawCommand = '') {
  const stripped = String(rawCommand || '').trim().replace(/^\/screen-control(?:\s+|$)/i, '').trim();
  const parts = stripped ? stripped.split(/\s+/).map((p) => p.toLowerCase()) : [];
  const sub = parts[0] || 'status';
  const arg = parts[1] || '';
  if (sub === 'status') return { ok: true, action: 'status', scope: 'session' };
  if (sub === 'grant') {
    if (!arg || arg === 'session') return { ok: true, action: 'grant', lifetime: 'session' };
    if (arg === 'remember') return { ok: true, action: 'grant', lifetime: 'remember' };
    return { ok: false, error: 'Usage: /screen-control grant [session|remember]' };
  }
  if (sub === 'revoke') {
    if (!arg || arg === 'session') return { ok: true, action: 'revoke', scope: 'session' };
    if (arg === 'all') return { ok: true, action: 'revoke', scope: 'all' };
    return { ok: false, error: 'Usage: /screen-control revoke [session|all]' };
  }
  if (sub === 'stop') return { ok: true, action: 'stop', scope: 'all' };
  return { ok: false, error: 'Usage: /screen-control status | grant [session|remember] | revoke [session|all] | stop' };
}

export async function runScreenControlCommand({
  command = '',
  sessionId = 'local',
  agentId = 'lead',
  stateDir = null,
  display = null,
  allowSignIn = false,
} = {}) {
  const parsed = parseScreenControlCommand(command);
  if (!parsed.ok) throw new Error(parsed.error);
  const entry = screenControlEntryPath();
  if (!fs.existsSync(entry)) {
    throw new Error('Bundled screen-control binary was not found. Reinstall this release.');
  }
  const sid = String(sessionId || 'local').trim() || 'local';
  const aid = String(agentId || 'lead').trim() || 'lead';
  const resolvedStateDir = stateDir ? path.resolve(stateDir) : null;
  let cliArgs;
  if (parsed.action === 'status') {
    cliArgs = ['status', '--session', sid];
  } else if (parsed.action === 'grant') {
    cliArgs = ['grant', sid, '--agent-id', aid];
  } else if (parsed.action === 'revoke' && parsed.scope === 'session') {
    cliArgs = ['revoke', 'session', sid];
  } else {
    cliArgs = ['revoke', 'all'];
  }
  if (resolvedStateDir) cliArgs.push('--state-dir', resolvedStateDir);
  if (display) cliArgs.push('--display', String(display));
  if (allowSignIn) cliArgs.push('--allow-sign-in');
  if (parsed.action === 'grant' && parsed.lifetime === 'remember') cliArgs.push('--remember');

  const { stdout } = await execFileAsync(process.execPath, [entry, ...cliArgs], {
    encoding: 'utf8',
    timeout: 15_000,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
    env: {
      ...process.env,
      ...(resolvedStateDir ? { TE_SCREEN_STATE_DIR: resolvedStateDir } : {}),
      ...(display ? { TE_SCREEN_DISPLAY: String(display) } : {}),
    },
  });
  let result;
  try {
    result = JSON.parse(String(stdout || '').trim());
  } catch {
    throw new Error('screen-control returned malformed JSON output.');
  }
  let message;
  if (parsed.action === 'status') {
    const ctrl = result?.control || {};
    const granted = Boolean(ctrl.granted || ctrl.remembered);
    const modeLabel = ctrl.remembered ? 'granted (remembered)' : (ctrl.granted ? 'granted (session)' : 'revoked');
    const holder = ctrl.holder ? ` · holder: ${ctrl.holder}` : '';
    const plat = result?.supported === false
      ? `platform: ${result.platform || process.platform} (display unavailable${result.reason ? `: ${result.reason}` : ''})`
      : `platform: ${result.platform || process.platform} (${result.display || 'ready'})`;
    message = `Screen Control (${sid}) · ${modeLabel}${holder} · ${plat}\nCommands: /screen-control grant [session|remember] · revoke [session|all] · stop`;
  } else if (parsed.action === 'grant') {
    const modeLabel = parsed.lifetime === 'remember' ? 'remembered across sessions' : 'this session';
    message = `Screen Control granted for ${sid} (${modeLabel}). Run /screen-control stop or /screen-control revoke all to revoke immediately.`;
  } else if (parsed.scope === 'all' || parsed.action === 'stop') {
    message = 'Screen Control stopped: all active sessions and remembered grants revoked.';
  } else {
    message = `Screen Control revoked for ${sid}.`;
  }
  return {
    ok: true,
    action: parsed.action,
    scope: parsed.scope || null,
    lifetime: parsed.lifetime || null,
    sessionId: sid,
    result,
    message,
  };
}

export function connectorSpecs(workspace, { stateDir = null, vaultDir = null, includeScreenControl = false, screenSessionId = 'local', screenStateDir = null } = {}) {
  const specs = {
    toolsengine: { command: process.execPath, args: [cli, 'connector', 'toolsengine', path.resolve(workspace)] },
    tevault: { command: process.execPath, args: [cli, 'connector', 'tevault', ...(vaultDir ? ['--vault-dir', vaultDir] : [])],
      ...(vaultDir ? { env: { TEVAULT_DIR: vaultDir, TEVAULT_HOME: vaultDir } } : {}) },
    telogins: { command: process.execPath, args: [cli, 'connector', 'telogins', ...(stateDir ? ['--state-dir', stateDir] : [])] },
  };
  if (includeScreenControl) {
    specs['screen-control'] = screenControlConnectorSpec({
      sessionId: screenSessionId,
      stateDir: screenStateDir || (stateDir ? path.join(stateDir, 'screen-control') : null),
    });
  }
  return specs;
}

function safeUserTmpConnectorsCache() {
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'user';
  const dir = path.join(os.tmpdir(), `teharness-connectors-${uid}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || (typeof process.getuid === 'function' && st.uid !== process.getuid())) {
    throw new Error('Unsafe temporary connectors cache directory.');
  }
  return dir;
}

// Only the shipped program and its dependencies are cached. The workspace and vault stay separate.
export function engineProgram(env = process.env) {
  const realHome = effectiveUserHomeDir(env);
  const cacheRoot = process.platform === 'win32'
    ? env?.LOCALAPPDATA || path.join(realHome, 'AppData', 'Local')
    : nonSeatXdgDir(env?.XDG_CACHE_HOME) || path.join(realHome, process.platform === 'darwin' ? 'Library/Caches' : '.cache');
  const primaryCache = path.join(cacheRoot, 'teharness', 'connectors');
  const primaryEntry = path.join(primaryCache, 'toolsengine-' + engineDigest, manifest.toolsengine.entryInArchive);
  if (fs.existsSync(primaryEntry)) return primaryEntry;

  const archive = path.join(vendor, manifest.toolsengine.archive);
  if (createHash('sha256').update(fs.readFileSync(archive)).digest('hex') !== engineDigest) {
    throw new Error('The installed ToolsEngine archive failed its integrity check. Reinstall this release.');
  }
  let cache = primaryCache;
  let staging = null;
  try {
    fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
    const destination = path.join(cache, 'toolsengine-' + engineDigest);
    const entry = path.join(destination, manifest.toolsengine.entryInArchive);
    if (fs.existsSync(entry)) return entry;
    staging = fs.mkdtempSync(path.join(cache, '.install-'));
    return unpackToolsEngine(archive, cache, destination, entry, staging);
  } catch (err) {
    if (staging) {
      try { fs.rmSync(staging, { recursive: true, force: true }); } catch {}
    }
    if (!['EROFS', 'EACCES', 'EPERM', 'ENOENT'].includes(err?.code)) throw err;
    cache = safeUserTmpConnectorsCache();
    const fbDest = path.join(cache, 'toolsengine-' + engineDigest);
    const fbEntry = path.join(fbDest, manifest.toolsengine.entryInArchive);
    if (fs.existsSync(fbEntry)) return fbEntry;
    return unpackToolsEngine(archive, cache, fbDest, fbEntry);
  }
}

function unpackToolsEngine(archive, cache, destination, entry, existingStaging = null) {
  const staging = existingStaging || fs.mkdtempSync(path.join(cache, '.install-'));
  try {
    const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
    const unpack = spawnSync(tar, ['-xzf', archive, '-C', staging], { stdio: 'pipe', windowsHide: true });
    if (unpack.error || unpack.status !== 0 || !fs.statSync(path.join(staging, manifest.toolsengine.entryInArchive), { throwIfNoEntry: false })?.isFile()) {
      throw new Error('Unable to unpack bundled ToolsEngine with the system tar utility.');
    }
    try { fs.renameSync(staging, destination); }
    catch (error) { if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(error.code) || !fs.existsSync(entry)) throw error; }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  return entry;
}

// The runtime entry of the hub serving this Fleet state, from Fleet's own private hub record.
// Security (n1): verifies regular-file + owner uid on hub.json and restricts entry strictly to
// <stateDir>/fleet-runtimes/<24hex>/runtime/bin/fleetV6.js or the bundled release CLI.
// The hub record's token is never read, stored, or printed here.
export function servingFleetEntry(fleetRoot, treeKey = 'teaa', { releaseCli = null } = {}) {
  try {
    const record = readPrivateJson(path.join(fleetRoot, 'workers', 'openshell-tree', treeKey, 'hub.json'));
    const entry = typeof record?.entry === 'string' ? record.entry : null;
    if (!entry || !path.isAbsolute(entry) || path.basename(entry) !== 'fleetV6.js') return null;
    if (!pidAlive(record.pid)) return null;
    const st = fs.lstatSync(entry);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return null;
    const realEntry = fs.realpathSync(entry);
    const rawStagingRoot = path.join(path.dirname(path.resolve(fleetRoot)), 'fleet-runtimes');
    let stagingRoot = rawStagingRoot;
    try { stagingRoot = fs.realpathSync(rawStagingRoot); } catch {}
    const stagedRoot = stagedRuntimeRootOf(realEntry, stagingRoot);
    const allowedStaged = stagedRoot !== null
      && realEntry === path.resolve(stagedRoot, 'runtime', 'bin', 'fleetV6.js');
    let allowedRelease = false;
    if (typeof releaseCli === 'string' && releaseCli) {
      try { allowedRelease = realEntry === fs.realpathSync(releaseCli); } catch {}
    }
    return (allowedStaged || allowedRelease) ? realEntry : null;
  } catch {
    return null;
  }
}

export function resolveFleetConnectorActor(rawActor) {
  const p = String(rawActor || '').trim().toLowerCase();
  if (p === 'local') return 'local';
  if (p === 'claude') return 'claude';
  if (p === 'grok') return 'grok';
  if (p === 'antigravity' || p === 'agy' || p === 'gemini') return 'gemini';
  if (p === 'opencode') return 'opencode';
  if (p === 'pi') return 'pi';
  return 'codex';
}

export async function runConnector(name, workspace) {
  if (name === 'fleet') {
    const fleetCli = fileURLToPath(new URL('../vendor/fleet/runtime/bin/fleetV6.js', import.meta.url));
    const stateDir = process.env.TEHARNESS_STATE_DIR || userStateDirectory();
    const fleetRoot = process.env.TEHARNESS_FLEET_STATE_ROOT || path.join(stateDir, 'fleet');
    const ownerCtx = process.env.TEHARNESS_FLEET_OWNER_CONTEXT || path.join(stateDir, 'fleet-owner.json');
    const actor = resolveFleetConnectorActor(process.env.TEHARNESS_FLEET_ACTOR);
    const args = ['serve', '--attach', '--state-root', fleetRoot, '--actor', actor, '--tree-key', 'teaa', '--result-view', 'lead', '--tool-names', 'underscore'];
    if (fs.existsSync(ownerCtx)) args.push('--owner-context', ownerCtx);
    const cli = servingFleetEntry(fleetRoot, 'teaa', { releaseCli: fleetCli }) || fleetCli;
    process.argv = [process.execPath, cli, ...args];
    await import(pathToFileURL(cli).href);
    return;
  }
  if (name === 'teci') {
    const { serveTeciMcp } = await import('./teci-mcp.mjs');
    return serveTeciMcp({ defaultCwd: workspace || process.env.TEHARNESS_TECI_CWD || process.cwd() });
  }
  if (name === 'knowledge') {
    const configFile = workspace || process.env.TEHARNESS_KNOWLEDGE_CONFIG;
    if (!configFile || !fs.existsSync(configFile)) {
      throw new Error('Knowledge connector requires an existing --config <config.json> file.');
    }
    const bundled = fileURLToPath(new URL('../vendor/knowledge/knowledge.py', import.meta.url));
    const overrideScript = typeof process.env.TEHARNESS_KNOWLEDGE_PY === 'string' && process.env.TEHARNESS_KNOWLEDGE_PY.trim()
      ? path.resolve(process.env.TEHARNESS_KNOWLEDGE_PY.trim())
      : null;
    const script = overrideScript && fs.existsSync(overrideScript) ? overrideScript : bundled;
    if (!fs.existsSync(script)) {
      throw new Error('Bundled Knowledge MCP server script (knowledge.py) was not found.');
    }
    const pythonBin = process.env.TEHARNESS_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
    const childEnv = { ...process.env, PYTHONDONTWRITEBYTECODE: '1', TEHARNESS_KNOWLEDGE_ISOLATED: '1', TEHARNESS_KNOWLEDGE_CONFIG: path.resolve(configFile) };
    delete childEnv.KNOWLEDGE_OWNER_CONFIG;
    delete childEnv.KNOWLEDGE_OWNER_PID;
    delete childEnv.KNOWLEDGE_OWNER_START;
    return new Promise((resolve, reject) => {
      const child = spawn(pythonBin, ['-I', '-B', script, '--config', path.resolve(configFile), '--owner-launch'], {
        env: childEnv,
        stdio: 'inherit',
        shell: false,
        windowsHide: true,
      });
      const forward = new Map();
      for (const sig of ['SIGTERM', 'SIGINT']) {
        const fn = () => { try { child.kill(sig); } catch {} };
        forward.set(sig, fn);
        process.on(sig, fn);
      }
      child.once('error', (err) => {
        for (const [sig, fn] of forward) process.off(sig, fn);
        reject(err);
      });
      child.once('exit', (code) => {
        for (const [sig, fn] of forward) process.off(sig, fn);
        process.exitCode = code ?? 1;
        resolve();
      });
    });
  }
  if (name === 'microvm') {
    const { serveMicroVmMcp } = await import('./microvm-mcp.mjs');
    const opts = typeof workspace === 'object' && workspace !== null
      ? workspace
      : { socketPath: workspace || process.env.TEHARNESS_MICROVM_PORTAL_SOCK || '' };
    return serveMicroVmMcp(opts);
  }
  if (name === 'computer') {
    const { serveComputerCardMcp } = await import('./computer-card-mcp.mjs');
    const opts = typeof workspace === 'object' && workspace !== null ? workspace : {};
    return serveComputerCardMcp(opts);
  }
  if (name === 'screen-control') {
    const entry = screenControlEntryPath();
    if (!fs.existsSync(entry)) {
      throw new Error('Bundled screen-control connector was not found. Reinstall this release.');
    }
    const opts = typeof workspace === 'object' && workspace !== null ? workspace : {};
    const args = ['mcp'];
    if (opts.sessionId) args.push('--session', String(opts.sessionId));
    if (opts.stateDir) args.push('--state-dir', path.resolve(opts.stateDir));
    if (opts.display) args.push('--display', String(opts.display));
    if (opts.allowSignIn) args.push('--allow-sign-in');
    process.argv = [process.execPath, entry, ...args];
    await import(pathToFileURL(entry).href);
    return;
  }
  if (!['tevault', 'toolsengine', 'telogins'].includes(name)) throw new Error('Choose toolsengine, tevault, telogins, teci, knowledge, microvm, computer, or screen-control.');
  if (name === 'telogins') {
    const { serveTeloginsMcp } = await import('./telogins-mcp.mjs');
    return serveTeloginsMcp({ stateDir: process.env.TEHARNESS_STATE_DIR || workspace || undefined });
  }
  const [major, minor] = process.versions.node.split('.').map(Number);
  const [minMajor, minMinor] = manifest[name].minNode.split('.').map(Number);
  if (major < minMajor || (major === minMajor && minor < minMinor)) {
    throw new Error(`Bundled ${name} requires Node ${manifest[name].minNode} or later.`);
  }
  let entry, args;
  if (name === 'tevault') {
    if (workspace) {
      const vaultDir = path.resolve(workspace);
      fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
      process.env.TEVAULT_DIR = vaultDir;
      process.env.TEVAULT_HOME = vaultDir;
      process.env.TEAA_VAULT_HOME = vaultDir;
    } else if (isIsolatedSeatPath(process.env.HOME)) {
      const realHome = effectiveUserHomeDir(process.env);
      if (realHome) process.env.HOME = realHome;
      if (isIsolatedSeatPath(process.env.XDG_DATA_HOME)) delete process.env.XDG_DATA_HOME;
    }
    entry = path.join(vendor, manifest.tevault.entry);
    args = ['mcp'];
  } else {
    const cwd = path.resolve(workspace || process.cwd());
    if (!fs.statSync(cwd).isDirectory()) throw new Error('ToolsEngine needs an existing workspace directory.');
    entry = engineProgram();
    // A lead's private HOME holds no ToolsEnabled settings: name the account's own file, so that ToolsEngine finds the
    // GPU text service (or finds it switched off) as it does outside a seat.
    if (!process.env.TOOLSENABLED_SETTINGS && isIsolatedSeatPath(process.env.HOME)) {
      const settings = path.join(effectiveUserHomeDir(process.env), '.toolsenabled-host', 'services', 'settings.json');
      if (fs.existsSync(settings)) process.env.TOOLSENABLED_SETTINGS = settings;
    }
    // Workspace tools run independently of the Computer Card. Never select a
    // browser from the host or from a lead's inherited environment.
    args = ['--workspace', cwd, '--tool-names', 'underscore', '--no-browser'];
  }
  process.argv = [process.execPath, entry, ...args];
  await import(pathToFileURL(entry).href);
}
