/**
 * connect-relay.mjs — TEHarness Connect transport on the ToolsEnabled 1.0.50 relay.
 *
 * Nothing here is a new protocol. The pieces are the existing, MIT-licensed 1.0.50 client half,
 * vendored unchanged in server/vendor/fra-core (see its LICENSE):
 *
 *   relay shell   online-fra-relay-shell.js   peer introduction -> relay lease -> key-door admission ->
 *                                             signed X25519 hellos -> sealed AES-256-GCM request tunnel
 *   relay         toolsenabled-relay          pairs exactly two endpoints and forwards sealed frames it
 *                                             cannot read (hosted at <origin>/v1/rendezvous, or self-hosted)
 *
 * What TEHarness adds is only the glue:
 *   1. a vault adapter that presents the ToolsEnabled Connect helper's own identity.json / device.json (written by
 *      connect-pairing.mjs or by the helper) to the shell under the shell's vault keys, plus a private pin file;
 *   2. a machine bridge — what a connected computer answers when its hub asks (probe; run, if work is allowed);
 *   3. a supervisor that keeps one relay session per connection, renews or redials before the lease ends,
 *      and lets the hub list its connected computers and ask them things.
 *
 * Every computer is symmetric: the same host both serves its bridge and can ask its peers.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { connectStateDir, ensureIdentity, readGrant, normalizeOrigin, privateWrite } from './connect-pairing.mjs';
import { resolveLocalCommand, spawnLocalCommand } from './local-command.mjs';
import { effectiveUserHomeDir } from './state-migration.mjs';
import {
  PASSKEY_CTAPHID_SCRIPT_PATH,
  createWireFrameReader,
  encodeWireFrame,
  executeLocalPasskeyCtap,
  isPasskeyTargetAllowedBySource,
  probeLocalPasskeySource,
} from './passkey-sharing.mjs';

const require = createRequire(import.meta.url);
const { createRelayShell } = require('../vendor/fra-core/online-fra-relay-shell.js');
const { createPeerIntroductionClient } = require('../vendor/fra-core/online-fra-peer-introduction.js');
const { DEVICE_CREDENTIAL_VAULT_KEY } = require('../vendor/fra-core/online-fra-device-claim.js');
const { DEVICE_IDENTITY_VAULT_KEY } = require('../vendor/fra-core/online-fra-device-identity.js');

export const BRIDGE_PREFIX = '/teharness/v1';
const MAX_EXEC_OUTPUT = 64 * 1024;
const MAX_EXEC_TIMEOUT_SEC = 50; // under the shell's 60 s tunnel request deadline
const MAX_PASSKEY_TARGET_FRAMES = 64;
const MAX_PASSKEY_TARGET_FRAME_BYTES = 8192;
const MAX_PASSKEY_TARGET_QUEUE_BYTES = 128 * 1024;
const CLI_BINS = Object.freeze(['agy', 'codex', 'grok', 'claude']);

/**
 * The direct road between two connected computers. The relay introduces them and stays as the fallback.
 * TEHARNESS_CONNECT_DIRECT=0 keeps everything on the relay. TEHARNESS_CONNECT_STUN names other STUN servers
 * (comma-separated stun: URLs), or `none` to try only addresses on the same network.
 */
export function directRoadOptions(env = process.env) {
  if (/^(0|off|false|no)$/i.test(env.TEHARNESS_CONNECT_DIRECT || '')) return undefined;
  const stun = (env.TEHARNESS_CONNECT_STUN || 'stun:stun.l.google.com:19302').trim();
  const urls = /^none$/i.test(stun) ? [] : stun.split(',').map(s => s.trim()).filter(s => /^stuns?:[^\s]+$/i.test(s)).slice(0, 8);
  return { iceServers: urls.map(url => ({ urls: url })) };
}

export class ConnectRelayError extends Error {
  constructor(code, message) { super(message || code); this.name = 'ConnectRelayError'; this.code = code; }
}
const fail = (code, message) => { throw new ConnectRelayError(code, message); };
const notConfigured = () => Object.assign(new Error('SECRET_NOT_CONFIGURED'), { code: 'SECRET_NOT_CONFIGURED' });

/** The relay's device id for a ToolsEnabled Connect computer: the same 24 hex digits of sha256(public key PEM). */
export function relayDeviceIdFor(tesiDeviceId) {
  const m = /^dev-([0-9a-f]{24})$/.exec(tesiDeviceId || '');
  if (!m) fail('CONNECT_DEVICE_ID_UNSUPPORTED', 'This computer\'s Connect identity predates relay support. Connect it again with `teharness connect --repair`.');
  return 'device-' + m[1];
}

/** The 1.0.50 relay derives the hosted relay URL from the account origin. */
export function defaultRelayUrl(accountOrigin) {
  const url = new URL(normalizeOrigin(accountOrigin));
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = '/v1/rendezvous';
  return url.toString();
}

/**
 * The shell's vault contract ({getSecret, setSecret, getOrCreateSecret}) over the helper's files.
 * Identity and credential are READ-ONLY here (pairing owns them); only peer pins are written, to
 * relay-pins.json (0600) under a lock directory so two processes cannot lose an update.
 */
export function createConnectVault({ stateDir = connectStateDir() } = {}) {
  const pinsFile = path.join(stateDir, 'relay-pins.json');
  const lockDir = path.join(stateDir, '.relay-pins.lock');
  const readPins = () => {
    try { return JSON.parse(fs.readFileSync(pinsFile, 'utf8')); }
    catch (err) { if (err.code === 'ENOENT') return {}; throw Object.assign(new Error('pins unreadable'), { code: 'VAULT_UNREADABLE' }); }
  };
  const withLock = fn => {
    const started = Date.now();
    for (;;) {
      try { fs.mkdirSync(lockDir, { mode: 0o700 }); break; }
      catch (err) {
        if (err.code !== 'EEXIST') throw err;
        try { if (Date.now() - fs.statSync(lockDir).mtimeMs > 10_000) { fs.rmdirSync(lockDir); continue; } } catch {}
        if (Date.now() - started > 5_000) throw Object.assign(new Error('pins locked'), { code: 'VAULT_LOCKED' });
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
    try { return fn(); } finally { try { fs.rmdirSync(lockDir); } catch {} }
  };
  function getSecret(key) {
    if (key === DEVICE_IDENTITY_VAULT_KEY) {
      let identity;
      try { identity = JSON.parse(fs.readFileSync(path.join(stateDir, 'identity.json'), 'utf8')); }
      catch (err) { if (err.code === 'ENOENT') throw notConfigured(); throw err; }
      if (typeof identity?.privateKey !== 'string') throw notConfigured();
      return identity.privateKey;
    }
    if (key === DEVICE_CREDENTIAL_VAULT_KEY) {
      const grant = readGrant({ stateDir });
      if (!grant) throw notConfigured();
      const identity = JSON.parse(fs.readFileSync(path.join(stateDir, 'identity.json'), 'utf8'));
      let claimedAtMs = grant.claimedAtMs;
      if (!Number.isSafeInteger(claimedAtMs) || claimedAtMs <= 0) claimedAtMs = Math.floor(fs.statSync(path.join(stateDir, 'device.json')).mtimeMs) || 1;
      return JSON.stringify({ pairId: grant.pairId, deviceId: relayDeviceIdFor(identity.deviceId),
        deviceToken: grant.deviceToken, name: String(grant.name || identity.name || 'This computer').trim().slice(0, 120), claimedAtMs });
    }
    const pins = readPins();
    if (!Object.hasOwn(pins, key)) throw notConfigured();
    return pins[key];
  }
  function setSecret(key, value) {
    if (key === DEVICE_IDENTITY_VAULT_KEY || key === DEVICE_CREDENTIAL_VAULT_KEY) fail('CONNECT_VAULT_READ_ONLY', 'Pairing owns the identity and credential.');
    withLock(() => { const pins = readPins(); pins[key] = value; privateWrite(pinsFile, JSON.stringify(pins)); });
  }
  function getOrCreateSecret(key, candidate) {
    if (key === DEVICE_IDENTITY_VAULT_KEY || key === DEVICE_CREDENTIAL_VAULT_KEY) return getSecret(key);
    return withLock(() => {
      const pins = readPins();
      if (Object.hasOwn(pins, key)) return pins[key];
      pins[key] = candidate;
      privateWrite(pinsFile, JSON.stringify(pins));
      return candidate;
    });
  }
  return Object.freeze({ getSecret, setSecret, getOrCreateSecret });
}

function findOnPath(bin, env = process.env, platform = process.platform) {
  if (resolveLocalCommand(bin, env, { platform })) return true;
  const exts = platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of String(env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = path.join(dir, bin + ext);
      try { fs.accessSync(candidate, fs.constants.X_OK); if (fs.statSync(candidate).isFile()) return true; } catch {}
    }
  }
  return false;
}

const json = (status, value) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

const HUB_PROXY_PREFIX = `${BRIDGE_PREFIX}/hub`;
const HUB_PROXY_MAX_BODY = 4 * 1024 * 1024;
const HUB_PROXY_METHODS = new Set(['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'HEAD']);

function normalizeLoopbackHubOrigin(raw) {
  if (!raw) return null;
  try {
    const u = new URL(String(raw));
    if (u.protocol !== 'http:') return null;
    if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost' && u.hostname !== '[::1]' && u.hostname !== '::1') return null;
    return u.origin;
  } catch { return null; }
}

function validateHubProxyPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.startsWith('/')) return null;
  if (rawPath.includes('\0') || rawPath.includes('\\') || rawPath.includes('//')) return null;
  const decoded = (() => { try { return decodeURIComponent(rawPath); } catch { return null; } })();
  if (!decoded || decoded.includes('\0') || decoded.includes('\\')) return null;
  const normalized = path.posix.normalize(rawPath);
  if (normalized !== rawPath || normalized.includes('..')) return null;
  if (normalized === '/api/events') return { rejected: 400, error: 'sse_stream_unsupported' };
  // Browser sign-in codes and the sign-in policy belong to the people at this computer, not to a peer.
  if (normalized === '/api/operator' || normalized.startsWith('/api/operator/')) return null;
  if (normalized !== '/health' && !normalized.startsWith('/api/')) return null;
  return { path: normalized };
}

function passkeyTargetCapability({ platform = process.platform, env = process.env } = {}) {
  if (platform !== 'linux') {
    return {
      supported: false,
      mode: null,
      reason: platform === 'win32'
        ? 'windows_virtual_fido_driver_required'
        : 'virtual_fido_target_unsupported_platform',
    };
  }
  if (env?.TEHARNESS_PASSKEY_MOCK_TARGET === '1') return { supported: true, mode: 'uhid', simulated: true };
  try {
    fs.accessSync('/dev/uhid', fs.constants.R_OK | fs.constants.W_OK);
    return { supported: true, mode: 'uhid' };
  } catch {
    return { supported: false, mode: null, reason: 'linux_uhid_unavailable' };
  }
}

/**
 * What a connected computer answers its hub. Probe is always available (it is what SSH's read-only probe
 * reports). Running a command requires the person to have said so on THIS computer (allowWork) and stays
 * inside the folder they chose. No shell is involved: argv is executed directly.
 * When hubUrl is supplied (loopback only), authenticated peers can also reach /health and /api/* via
 * /teharness/v1/hub/* so a remote client can run its TUI 100% locally over the encrypted Connect relay.
 */
export function createMachineBridge({ allowWork = false, folder = null, name = os.hostname(), env = process.env,
  spawnImpl = spawn, hubUrl = null, hubAuthorization = null, fetchImpl = globalThis.fetch, passkeyShare = null,
  platform = process.platform, pythonBin = 'python3' } = {}) {
  const resolveHubOrigin = () => normalizeLoopbackHubOrigin(typeof hubUrl === 'function' ? hubUrl() : hubUrl);
  const resolveHubAuthorization = () => {
    const value = typeof hubAuthorization === 'function' ? hubAuthorization() : hubAuthorization;
    return typeof value === 'string' && /^Bearer thop_[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
  };
  const resolvePasskeyConfig = () => {
    const raw = typeof passkeyShare === 'function' ? passkeyShare() : passkeyShare;
    if (!raw) return { enabled: false, allowedTargets: [] };
    if (raw === true) return { enabled: true, allowedTargets: [] };
    if (typeof raw === 'object') {
      return {
        enabled: raw.enabled === true,
        allowedTargets: Array.isArray(raw.allowedTargets) ? raw.allowedTargets : [],
      };
    }
    return { enabled: false, allowedTargets: [] };
  };
  const activePasskeyOps = new Map(); // ident -> AbortController
  let activePasskeyTarget = null;
  let realFolder = null;
  if (allowWork) {
    if (typeof folder !== 'string' || !path.isAbsolute(folder)) fail('CONNECT_FOLDER_REQUIRED', 'Allowing work needs an absolute folder to work in (--folder).');
    realFolder = fs.realpathSync(folder);
    if (!fs.statSync(realFolder).isDirectory()) fail('CONNECT_FOLDER_REQUIRED', 'The work folder must be a folder.');
  }
  const normPath = (p) => process.platform === 'win32' ? String(p || '').toLowerCase() : String(p || '');
  const realFolderNorm = normPath(realFolder);
  const inside = candidate => {
    const c = normPath(candidate);
    return c === realFolderNorm || c.startsWith(realFolderNorm + path.sep);
  };

  function resolveWindowsSpawn(bin, args) {
    if (process.platform !== 'win32') return { command: bin, args };
    // Resolve bare CLI names on PATH so npm .cmd shims run via node.exe (shell: false) instead of throwing EINVAL on Node 22+
    let resolved = bin;
    if (!path.isAbsolute(bin) && !bin.includes('\\') && !bin.includes('/')) {
      const dirs = String(env.PATH || '').split(path.delimiter).filter(Boolean);
      const exts = ['.exe', '.cmd', '.bat', ''];
      outer: for (const dir of dirs) {
        for (const ext of exts) {
          const cand = path.join(dir, bin + ext);
          try { if (fs.statSync(cand).isFile()) { resolved = cand; break outer; } } catch {}
        }
      }
    }
    if (/\.(cmd|bat)$/i.test(resolved)) {
      try {
        const text = fs.readFileSync(resolved, 'utf8');
        const m = /"%dp0%\\([^"]+\.(?:js|cjs|mjs))"/i.exec(text) || /"%~dp0([^"]+\.(?:js|cjs|mjs))"/i.exec(text);
        if (m) {
          const scriptPath = path.resolve(path.dirname(resolved), m[1]);
          if (fs.existsSync(scriptPath)) {
            return { command: process.execPath, args: [scriptPath, ...args] };
          }
        }
      } catch {}
    }
    return { command: resolved, args };
  }

  async function runCommand(input) {
    const argv = input?.argv;
    if (!Array.isArray(argv) || argv.length === 0 || argv.length > 64
        || argv.some(a => typeof a !== 'string' || a.length > 8192 || a.includes('\0'))) {
      return json(400, { error: 'argv_invalid' });
    }
    let cwd = realFolder;
    if (input.cwd !== undefined) {
      if (typeof input.cwd !== 'string') return json(400, { error: 'cwd_invalid' });
      let resolved;
      try { resolved = fs.realpathSync(path.resolve(realFolder, input.cwd)); } catch { return json(400, { error: 'cwd_missing' }); }
      if (!inside(resolved)) return json(403, { error: 'cwd_outside_folder' });
      cwd = resolved;
    }
    const timeoutSec = Number.isFinite(input.timeoutSec) ? Math.min(Math.max(1, input.timeoutSec), MAX_EXEC_TIMEOUT_SEC) : 30;
    const started = Date.now();
    return await new Promise(resolve => {
      let child;
      const launchSpec = resolveWindowsSpawn(argv[0], argv.slice(1));
      try {
        child = spawnLocalCommand(launchSpec.command, launchSpec.args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], spawnImpl });
      }
      catch { resolve(json(200, { code: null, error: 'spawn_failed', stdout: '', stderr: '', truncated: false, elapsedMs: 0 })); return; }
      const out = { stdout: [], stderr: [], bytes: { stdout: 0, stderr: 0 }, truncated: false };
      const collect = stream => chunk => {
        const room = MAX_EXEC_OUTPUT - out.bytes[stream];
        if (room <= 0) { out.truncated = true; return; }
        const piece = chunk.length > room ? chunk.subarray(0, room) : chunk;
        if (piece.length < chunk.length) out.truncated = true;
        out[stream].push(piece); out.bytes[stream] += piece.length;
      };
      child.stdout.on('data', collect('stdout'));
      child.stderr.on('data', collect('stderr'));
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutSec * 1000);
      child.on('error', () => { clearTimeout(timer); resolve(json(200, { code: null, error: 'spawn_failed', stdout: '', stderr: '', truncated: false, elapsedMs: Date.now() - started })); });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        resolve(json(200, { code, signal, timedOut, truncated: out.truncated, elapsedMs: Date.now() - started,
          stdout: Buffer.concat(out.stdout).toString('utf8'), stderr: Buffer.concat(out.stderr).toString('utf8') }));
      });
    });
  }

  const notifyPasskeyTarget = (session) => {
    for (const resolve of session?.waiters || []) resolve();
    session?.waiters?.clear();
  };

  const stopPasskeyTarget = (session = activePasskeyTarget) => {
    if (!session) return;
    if (activePasskeyTarget === session) activePasskeyTarget = null;
    session.active = false;
    notifyPasskeyTarget(session);
    if (session.child) {
      try { session.child.stdin.end(); } catch {}
      try { session.child.kill('SIGTERM'); } catch {}
    }
  };

  const expireStalePasskeyTarget = () => {
    const session = activePasskeyTarget;
    if (session && (Date.now() - session.lastSeenAt) > 15_000) stopPasskeyTarget(session);
  };

  const enqueuePasskeyTargetFrame = (session, frame) => {
    if (!session?.active || frame.length < 1 || frame.length > MAX_PASSKEY_TARGET_FRAME_BYTES) return;
    if (session.frames.length >= MAX_PASSKEY_TARGET_FRAMES
        || session.queuedBytes + frame.length > MAX_PASSKEY_TARGET_QUEUE_BYTES) {
      session.error = 'passkey_target_queue_overflow';
      stopPasskeyTarget(session);
      return;
    }
    const copy = Buffer.from(frame);
    session.frames.push(copy);
    session.queuedBytes += copy.length;
    notifyPasskeyTarget(session);
  };

  const decodeTargetFrame = (raw) => {
    if (typeof raw !== 'string' || raw.length < 4 || raw.length > 12_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) return null;
    let frame;
    try { frame = Buffer.from(raw, 'base64'); } catch { return null; }
    if (frame.length < 1 || frame.length > MAX_PASSKEY_TARGET_FRAME_BYTES) return null;
    return frame;
  };

  async function startPasskeyTarget(input) {
    if (!allowWork) return json(403, { ok: false, error: 'work_not_allowed' });
    const capability = passkeyTargetCapability({ platform, env });
    if (!capability.supported) return json(409, { ok: false, active: false, error: capability.reason });
    const sessionId = typeof input?.sessionId === 'string' && /^[0-9a-f]{16,64}$/.test(input.sessionId)
      ? input.sessionId
      : '';
    if (!sessionId) return json(400, { ok: false, error: 'session_id_invalid' });
    expireStalePasskeyTarget();
    if (activePasskeyTarget?.active) {
      if (activePasskeyTarget.sessionId === sessionId) {
        activePasskeyTarget.lastSeenAt = Date.now();
        return json(200, { ok: true, active: true, mode: 'uhid' });
      }
      return json(409, { ok: false, active: false, error: 'passkey_target_busy' });
    }
    const hostLabel = String(input?.hostLabel || name).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64) || name;
    const sourceLabel = String(input?.sourceLabel || 'view-computer').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64) || 'view-computer';
    const session = {
      sessionId,
      active: true,
      child: null,
      frames: [],
      queuedBytes: 0,
      waiters: new Set(),
      lastSeenAt: Date.now(),
      error: null,
      simulated: capability.simulated === true,
    };
    activePasskeyTarget = session;
    if (session.simulated) return json(200, { ok: true, active: true, mode: 'uhid' });
    let child;
    try {
      child = spawnImpl(pythonBin, [
        '-I', '-B', PASSKEY_CTAPHID_SCRIPT_PATH,
        '--uhid-stdio',
        '--host-label', hostLabel,
        '--source-label', sourceLabel,
      ], {
        env,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
    } catch {
      activePasskeyTarget = null;
      session.active = false;
      return json(503, { ok: false, active: false, error: 'passkey_target_spawn_failed' });
    }
    session.child = child;
    // A child that exits before reading its input makes this write fail asynchronously (EPIPE);
    // without a listener that error would crash the hub. The close/error handlers report the outcome.
    child.stdin?.on('error', () => {});
    const readFrames = createWireFrameReader(
      (frame) => enqueuePasskeyTargetFrame(session, frame),
      () => {
        session.error = 'passkey_target_wire_invalid';
        stopPasskeyTarget(session);
      }
    );
    child.stdout.on('data', readFrames);
    child.on('error', () => {
      session.error = 'passkey_target_spawn_failed';
      stopPasskeyTarget(session);
    });
    child.on('close', () => {
      session.active = false;
      session.error ||= 'passkey_target_closed';
      notifyPasskeyTarget(session);
      if (activePasskeyTarget === session) activePasskeyTarget = null;
    });
    return json(200, { ok: true, active: true, mode: 'uhid' });
  }

  async function exchangePasskeyTarget(input) {
    expireStalePasskeyTarget();
    const session = activePasskeyTarget;
    if (!session || session.sessionId !== input?.sessionId || !session.active) {
      return json(404, { ok: false, active: false, error: session?.error || 'passkey_target_session_missing' });
    }
    const frames = Array.isArray(input?.frames) ? input.frames : [];
    if (frames.length > MAX_PASSKEY_TARGET_FRAMES) return json(400, { ok: false, active: false, error: 'passkey_target_frames_invalid' });
    session.lastSeenAt = Date.now();
    for (const raw of frames) {
      const frame = decodeTargetFrame(raw);
      if (!frame) return json(400, { ok: false, active: false, error: 'passkey_target_frame_invalid' });
      if (!session.simulated) {
        try { session.child?.stdin.write(encodeWireFrame(frame)); }
        catch {
          session.error = 'passkey_target_write_failed';
          stopPasskeyTarget(session);
          return json(502, { ok: false, active: false, error: session.error });
        }
      }
    }
    const waitMs = Math.min(750, Math.max(0, Number(input?.waitMs) || 0));
    if (session.active && session.frames.length === 0 && waitMs > 0) {
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          session.waiters.delete(finish);
          resolve();
        };
        const timer = setTimeout(finish, waitMs);
        timer.unref?.();
        session.waiters.add(finish);
      });
    }
    if (!session.active) return json(502, { ok: false, active: false, error: session.error || 'passkey_target_closed' });
    const outbound = session.frames.splice(0, MAX_PASSKEY_TARGET_FRAMES);
    session.queuedBytes -= outbound.reduce((sum, frame) => sum + frame.length, 0);
    return json(200, { ok: true, active: true, frames: outbound.map((frame) => frame.toString('base64')) });
  }

  async function fetch(requestPath, init = {}) {
    const url = new URL(requestPath, 'http://bridge.invalid');
    const method = String(init.method || 'GET').toUpperCase();
    if (method === 'GET' && url.pathname === `${BRIDGE_PREFIX}/probe`) {
      const clis = Object.fromEntries(CLI_BINS.map(bin => [bin, findOnPath(bin, env, platform)]));
      const pkCfg = resolvePasskeyConfig();
      let passkeyInfo = { enabled: false, keyPresent: false, deviceName: null, allowedTargets: [] };
      if (pkCfg.enabled) {
        const pkProbe = await probeLocalPasskeySource({ env, spawnImpl });
        passkeyInfo = {
          enabled: true,
          keyPresent: Boolean(pkProbe.keyPresent),
          deviceName: pkProbe.deviceName || null,
          allowedTargets: pkCfg.allowedTargets,
        };
      }
      return json(200, { name, platform, arch: process.arch, home: effectiveUserHomeDir(env),
        cpus: os.cpus().length, memoryGb: Math.round(os.totalmem() / 2 ** 30), clis,
        allowWork: Boolean(allowWork), folder: realFolder, hasHub: Boolean(resolveHubOrigin()),
        capabilities: {
          linuxRuntime: platform === 'linux' ? 'native' : 'none',
          linuxRuntimeReady: platform === 'linux',
          mirrorWorktrees: platform === 'linux',
          directExec: Boolean(allowWork),
        },
        passkeyShare: passkeyInfo, passkeyTarget: passkeyTargetCapability({ platform, env }) });
    }
    if (method === 'GET' && url.pathname === `${BRIDGE_PREFIX}/passkey/status`) {
      const pkCfg = resolvePasskeyConfig();
      if (!pkCfg.enabled) return json(200, { ok: true, enabled: false, keyPresent: false, deviceName: null, allowedTargets: [] });
      const pkProbe = await probeLocalPasskeySource({ env, spawnImpl, force: true });
      return json(200, {
        ok: true,
        enabled: true,
        keyPresent: Boolean(pkProbe.keyPresent),
        deviceName: pkProbe.deviceName || null,
        allowedTargets: pkCfg.allowedTargets,
      });
    }
    if (method === 'POST' && url.pathname === `${BRIDGE_PREFIX}/passkey/cancel`) {
      let input;
      try { input = JSON.parse(Buffer.from(init.body || []).toString('utf8') || '{}'); } catch { return json(400, { error: 'body_invalid' }); }
      const ident = String(input?.ident || '');
      const ctrl = activePasskeyOps.get(ident);
      if (ctrl) ctrl.abort();
      return json(200, { ok: true, cancelled: Boolean(ctrl) });
    }
    if (method === 'POST' && url.pathname === `${BRIDGE_PREFIX}/passkey/ctap`) {
      const pkCfg = resolvePasskeyConfig();
      if (!pkCfg.enabled) {
        return json(403, { ok: false, error: 'passkey_not_shared', code: 0x27, message: 'Passkey sharing is turned off on this computer.' });
      }
      let input;
      try { input = JSON.parse(Buffer.from(init.body || []).toString('utf8') || '{}'); } catch { return json(400, { error: 'body_invalid' }); }
      if (!isPasskeyTargetAllowedBySource(pkCfg.allowedTargets, input?.targetId, input?.host)) {
        return json(403, { ok: false, error: 'passkey_target_denied', code: 0x27, message: 'This target computer is not allowed to use the shared passkey.' });
      }
      const ident = String(input?.ident || '').slice(0, 16) || '00000000';
      if (activePasskeyOps.size > 0) {
        return json(200, { ok: false, kind: 'ctap_error', code: 0x06 });
      }
      const ac = new AbortController();
      activePasskeyOps.set(ident, ac);
      try {
        const out = await executeLocalPasskeyCtap({
          ident,
          cborBase64: input?.cborBase64 || '',
          program: input?.program || '',
          host: input?.host || input?.targetId || '',
          timeoutSec: 50,
          signal: ac.signal,
          env,
          spawnImpl,
        });
        return json(200, out);
      } finally {
        activePasskeyOps.delete(ident);
      }
    }
    if (method === 'POST' && url.pathname === `${BRIDGE_PREFIX}/passkey/target/start`) {
      let input;
      try { input = JSON.parse(Buffer.from(init.body || []).toString('utf8') || '{}'); } catch { return json(400, { error: 'body_invalid' }); }
      return await startPasskeyTarget(input);
    }
    if (method === 'POST' && url.pathname === `${BRIDGE_PREFIX}/passkey/target/exchange`) {
      let input;
      try { input = JSON.parse(Buffer.from(init.body || []).toString('utf8') || '{}'); } catch { return json(400, { error: 'body_invalid' }); }
      return await exchangePasskeyTarget(input);
    }
    if (method === 'POST' && url.pathname === `${BRIDGE_PREFIX}/passkey/target/stop`) {
      let input;
      try { input = JSON.parse(Buffer.from(init.body || []).toString('utf8') || '{}'); } catch { return json(400, { error: 'body_invalid' }); }
      const session = activePasskeyTarget;
      if (session && session.sessionId === input?.sessionId) stopPasskeyTarget(session);
      return json(200, { ok: true, stopped: Boolean(session && session.sessionId === input?.sessionId) });
    }
    if (method === 'POST' && url.pathname === `${BRIDGE_PREFIX}/exec`) {
      if (!allowWork) return json(403, { error: 'work_not_allowed', message: 'This computer has not allowed work. Run `teharness connect --allow-work --folder <dir>` on it.' });
      let input;
      try { input = JSON.parse(Buffer.from(init.body || []).toString('utf8') || '{}'); } catch { return json(400, { error: 'body_invalid' }); }
      return await runCommand(input);
    }
    if (url.pathname === HUB_PROXY_PREFIX || url.pathname.startsWith(`${HUB_PROXY_PREFIX}/`)) {
      const origin = resolveHubOrigin();
      if (!origin) return json(404, { error: 'hub_not_exposed' });
      if (!HUB_PROXY_METHODS.has(method)) return json(405, { error: 'method_not_allowed' });
      const subPath = url.pathname.slice(HUB_PROXY_PREFIX.length) || '/';
      const checked = validateHubProxyPath(subPath);
      if (!checked) return json(403, { error: 'hub_path_forbidden' });
      if (checked.rejected) return json(checked.rejected, { error: checked.error });
      const fwdHeaders = { origin };
      // The peer was authenticated by the sealed relay handshake; this computer's hub token is added here
      // and never travels to the peer. Anything the peer sent as authorization is not forwarded.
      const hubAuth = resolveHubAuthorization();
      if (hubAuth) fwdHeaders.authorization = hubAuth;
      const rawInHeaders = init.headers || {};
      const readHeader = (k) => {
        if (typeof rawInHeaders.get === 'function') return rawInHeaders.get(k);
        for (const [hk, hv] of Object.entries(rawInHeaders)) {
          if (hk.toLowerCase() === k) return hv;
        }
        return null;
      };
      const ct = readHeader('content-type');
      if (ct) fwdHeaders['content-type'] = String(ct);
      const vaultHdr = readHeader('x-teharness-vault');
      if (vaultHdr) fwdHeaders['x-teharness-vault'] = String(vaultHdr);
      const reqBody = ['GET', 'HEAD'].includes(method) || !init.body ? undefined : Buffer.from(init.body);
      try {
        const upstream = await fetchImpl(`${origin}${checked.path}${url.search}`, {
          method,
          headers: fwdHeaders,
          body: reqBody,
          redirect: 'manual',
          signal: AbortSignal.timeout(25_000),
        });
        const buf = Buffer.from(await upstream.arrayBuffer());
        if (buf.length > HUB_PROXY_MAX_BODY) return json(502, { error: 'hub_response_too_large' });
        return new Response(buf, {
          status: upstream.status,
          headers: { 'content-type': upstream.headers.get('content-type') || 'application/json' },
        });
      } catch (err) {
        return json(502, { error: 'hub_proxy_failed', message: err?.message || 'Hub request failed' });
      }
    }
    return json(404, { error: 'not_found' });
  }
  return Object.freeze({ fetch });
}

function decodeJsonBody(reply) {
  try { return JSON.parse(Buffer.from(reply.body || []).toString('utf8')); } catch { return null; }
}

/**
 * Keeps one relay session per connection this computer is in, and lets the caller ask peers.
 * peers() never invents state: a connection is 'connected' only after the sealed handshake completed.
 */
function formatPeerListError(err) {
  const code = typeof err?.code === 'string' && err.code.trim() ? err.code.trim() : '';
  const msg = typeof err?.message === 'string' && err.message.trim() ? err.message.trim() : '';
  const scrub = (s) => s
    .replace(/\b(?:dt|pt)_[A-Za-z0-9_-]+\b/g, '[redacted]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .slice(0, 200);
  if (code && msg && msg !== code && !msg.includes(code)) return scrub(`${code}: ${msg}`);
  return scrub(msg || code || 'PEER_LIST_FAILED');
}

export function createConnectHost({ stateDir = connectStateDir(), accountOrigin, relayUrl, bridge,
  fetchImpl = globalThis.fetch, WebSocketImpl = globalThis.WebSocket, allowInsecureLoopback = false,
  log = () => {}, onPeerChange = null, shellOptions = {}, refreshPeersMs = 60_000, minBackoffMs = 2_000, maxBackoffMs = 60_000 } = {}) {
  if (typeof WebSocketImpl !== 'function') fail('CONNECT_NODE_TOO_OLD', 'Connect needs Node 22 or newer (built-in WebSocket).');
  const grant = readGrant({ stateDir });
  if (!grant) fail('CONNECT_NOT_PAIRED', 'This computer is not connected yet. Run `teharness connect` first.');
  ensureIdentity({ stateDir });
  accountOrigin = normalizeOrigin(accountOrigin || grant.origin);
  relayUrl = relayUrl || defaultRelayUrl(accountOrigin);
  const vault = createConnectVault({ stateDir });
  const credential = JSON.parse(vault.getSecret(DEVICE_CREDENTIAL_VAULT_KEY));
  const shell = createRelayShell({ accountOrigin, relayUrl, vault, localBridge: bridge || createMachineBridge(),
    fetchImpl, WebSocketImpl, origin: accountOrigin, allowInsecureLoopback, direct: directRoadOptions(), ...shellOptions,
    eventSink: event => log(`event ${event.kind}`) });
  const introduction = createPeerIntroductionClient({ baseUrl: accountOrigin, fetchImpl, origin: accountOrigin,
    deviceToken: credential.deviceToken, allowInsecureLoopback });

  const sessions = new Map(); // relayPairId -> {state, handle, peerDeviceId, lastError, backoffMs, timer}
  let stopped = false;
  let refreshTimer = null;
  let lastPeerError = null;
  let lastPeerSyncAt = null;

  function peerStatus() {
    let connectedPeerCount = 0;
    for (const entry of sessions.values()) {
      if (entry.state === 'connected') connectedPeerCount += 1;
    }
    return {
      lastPeerError,
      lastPeerSyncAt,
      peerCount: sessions.size,
      connectedPeerCount,
    };
  }

  function emitPeerChange(kind, extra = {}) {
    if (typeof onPeerChange !== 'function') return;
    try {
      onPeerChange({
        kind,
        ...extra,
        ...peerStatus(),
        peers: peers(),
      });
    } catch { /* listener error must not break relay loop */ }
  }

  async function listIntroductions() {
    try { return await introduction.fetchPeers({ pairId: credential.pairId }); }
    catch (err) {
      if (err.code !== 'PEER_LIST_UNSUPPORTED') throw err;
      const one = await introduction.fetchPeer({ pairId: credential.pairId });
      return one ? [one] : [];
    }
  }

  async function runSession(relayPairId) {
    const entry = sessions.get(relayPairId);
    if (!entry || stopped) return;
    entry.state = 'connecting';
    let handle;
    try {
      handle = await shell.connectToPeer({ relayPairId });
      entry.handle = handle;
      entry.role = handle.role;
      try {
        await handle.handshake;
        entry.state = handle.solo ? 'solo' : 'connected';
        entry.lastError = null;
        entry.backoffMs = minBackoffMs;
        log(`connected ${relayPairId} as ${handle.role}`);
        emitPeerChange('peer_connected', {
          relayPairId,
          peerDeviceId: entry.peerDeviceId,
          state: entry.state,
          role: entry.role,
        });
      } catch (err) {
        if (err.code !== 'RELAY_SHELL_HANDSHAKE_TIMEOUT') throw err;
        entry.state = 'waiting'; // admitted; the other computer has not answered yet. Keep the socket.
      }
      let refresh = null;
      const scheduleRefresh = () => {
        if (!Number.isFinite(handle.leaseExpiresAtMs)) return;
        const inMs = Math.max(1_000, handle.leaseExpiresAtMs - Date.now() - 30_000);
        refresh = setTimeout(async () => {
          try { await handle.renewLease(); scheduleRefresh(); }
          catch { try { handle.close(); } catch {} }
        }, inMs);
        refresh.unref?.();
      };
      scheduleRefresh();
      await handle.closed;
      clearTimeout(refresh);
      const prevState = entry.state;
      if (prevState === 'connected' || prevState === 'solo') entry.backoffMs = minBackoffMs;
      entry.state = 'offline';
      if (prevState === 'connected' || prevState === 'solo') {
        emitPeerChange('peer_disconnected', {
          relayPairId,
          peerDeviceId: entry.peerDeviceId,
          state: entry.state,
        });
      }
    } catch (err) {
      const prevState = entry.state;
      entry.state = 'offline';
      entry.lastError = err.code || 'CONNECT_SESSION_FAILED';
      log(`session ${relayPairId} failed: ${entry.lastError}`);
      try { handle?.close(); } catch {}
      if (prevState === 'connected' || prevState === 'solo') {
        emitPeerChange('peer_disconnected', {
          relayPairId,
          peerDeviceId: entry.peerDeviceId,
          state: entry.state,
          error: entry.lastError,
        });
      }
    }
    entry.handle = null;
    if (stopped || !sessions.has(relayPairId)) return;
    const wait = entry.backoffMs;
    entry.backoffMs = Math.min(entry.backoffMs * 2, maxBackoffMs);
    entry.timer = setTimeout(() => { runSession(relayPairId); }, wait);
    entry.timer.unref?.();
  }

  async function refreshPeers() {
    let intros;
    try {
      intros = await listIntroductions();
    } catch (err) {
      const formatted = formatPeerListError(err);
      const changed = lastPeerError !== formatted;
      lastPeerError = formatted;
      log(`peer list failed: ${err.code || err.message}`);
      if (changed) emitPeerChange('peer_sync_error', { error: lastPeerError });
      return;
    }
    const hadError = lastPeerError !== null;
    lastPeerError = null;
    lastPeerSyncAt = new Date().toISOString();
    const seen = new Set();
    const added = [];
    const removed = [];
    for (const intro of intros) {
      seen.add(intro.relayPairId);
      if (!sessions.has(intro.relayPairId)) {
        sessions.set(intro.relayPairId, { state: 'connecting', handle: null, peerDeviceId: intro.peerDeviceId,
          lastError: null, backoffMs: minBackoffMs, timer: null, role: null });
        added.push(intro.relayPairId);
        runSession(intro.relayPairId);
      }
    }
    for (const [relayPairId, entry] of sessions) {
      if (seen.has(relayPairId)) continue;
      sessions.delete(relayPairId); // removed on the account: stop dialing it
      clearTimeout(entry.timer);
      try { entry.handle?.close(); } catch {}
      removed.push(relayPairId);
    }
    if (added.length || removed.length || hadError) {
      const kind = added.length ? 'peer_added' : (removed.length ? 'peer_removed' : 'peer_sync_recovered');
      emitPeerChange(kind, { added, removed });
    }
  }

  async function start() {
    stopped = false;
    await refreshPeers();
    refreshTimer = setInterval(refreshPeers, refreshPeersMs);
    refreshTimer.unref?.();
  }

  async function stop() {
    stopped = true;
    clearInterval(refreshTimer);
    const hadPeers = sessions.size > 0;
    const closing = [];
    for (const entry of sessions.values()) {
      clearTimeout(entry.timer);
      if (entry.handle) { try { entry.handle.close(); } catch {} closing.push(entry.handle.closed.catch(() => {})); }
    }
    await Promise.race([Promise.all(closing), new Promise(r => setTimeout(r, 3_000).unref?.())]);
    sessions.clear();
    if (hadPeers) emitPeerChange('stopped', {});
  }

  function peers() {
    return [...sessions].map(([relayPairId, e]) => ({ relayPairId, peerDeviceId: e.peerDeviceId, state: e.state,
      path: e.state === 'connected' ? e.handle?.path || 'relay' : null, role: e.role, lastError: e.lastError }));
  }

  async function request(relayPairId, method, requestPath, { body, rawBody, headers } = {}) {
    const entry = sessions.get(relayPairId);
    if (!entry?.handle || entry.state !== 'connected') fail('CONNECT_PEER_OFFLINE', 'That computer is not connected right now.');
    if (rawBody !== undefined || headers !== undefined) {
      return await entry.handle.request(method, requestPath, {
        ...(headers ? { headers } : {}),
        ...(rawBody !== undefined && rawBody !== null ? { body: Buffer.from(rawBody) } : {}),
      });
    }
    return await entry.handle.request(method, requestPath, body === undefined ? {} : {
      headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(body)) });
  }

  async function probe(relayPairId) {
    const reply = await request(relayPairId, 'GET', `${BRIDGE_PREFIX}/probe`);
    const value = decodeJsonBody(reply);
    if (reply.status !== 200 || !value) fail('CONNECT_PROBE_FAILED', 'That computer did not answer the probe.');
    return value;
  }

  async function exec(relayPairId, { argv, cwd, timeoutSec, executionEnv, mirrorRef } = {}) {
    const reply = await request(relayPairId, 'POST', `${BRIDGE_PREFIX}/exec`, {
      body: {
        argv,
        cwd,
        timeoutSec,
        ...(executionEnv ? { executionEnv } : {}),
        ...(mirrorRef && typeof mirrorRef === 'object' ? { mirrorRef } : {}),
      },
    });
    return { status: reply.status, value: decodeJsonBody(reply) };
  }

  return Object.freeze({ start, stop, peers, request, probe, exec, refreshPeers, peerStatus,
    get lastPeerError() { return lastPeerError; },
    get lastPeerSyncAt() { return lastPeerSyncAt; },
    get peerCount() { return sessions.size; },
    self: Object.freeze({ pairId: credential.pairId, deviceId: credential.deviceId, name: credential.name,
      accountOrigin, relayUrl }) });
}

export const _test = { findOnPath, MAX_EXEC_OUTPUT };
