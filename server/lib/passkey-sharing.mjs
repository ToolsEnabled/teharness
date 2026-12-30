/**
 * passkey-sharing.mjs — Selectable cross-device hardware passkey sharing for TEHarness.
 *
 * Lets a user share a physical FIDO2 / WebAuthn security key (or PIN-cache authenticator)
 * plugged into their view computer across selected target computers (Hub and/or remote
 * workstations), with:
 *   1. Global ON / OFF toggle (`enabled`)
 *   2. Selectable source ("view computer": `auto` or an explicit connected computer/client ID)
 *   3. Per-device target selection (`targetComputerIds` — choose which computers receive the key)
 *   4. View-computer opt-in & target allowlist (`passkey-share.json`: `enabled`, `allowedTargets`)
 *   5. Non-intrusive touch cue on the view computer (`Security key: sign in to <rpId>, requested by <program> on <host>`)
 *   6. Multi-transport support:
 *      - View-client loopback push bridge (`/api/passkey-sharing/bridge/*` for `teharness tui --ssh/--connect --share-passkey`)
 *      - Encrypted ToolsEnabled Connect relay (`/teharness/v1/passkey/*` via `connect-relay.mjs`, even on Viewer-only computers)
 *      - Direct SSH (`sshArgv` streaming `passkey-ctaphid.py --stdio-server` / `--uhid-stdio`)
 *   7. Automatic coexistence with any pre-existing host FIDO relay (`*-key-relay.json`) so two
 *      virtual `/dev/uhid` authenticators never race on the same physical key.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseLocalJson, replacePrivateFile } from './local-json.mjs';
import { shellQuote, sshArgv, validateSshTarget } from './remote-shell.mjs';
import { scrubEnvForSubscriptionCli } from './safety-guard.mjs';

// The other computer chooses these notes. Keep a few short ones, so a faulty or hostile computer
// cannot grow this hub's memory without limit.
const MAX_REQUESTER_NOTES = 32;
function rememberRequesterNote(notes, identHex, program) {
  notes.delete(identHex);
  notes.set(identHex, String(program).replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 64));
  while (notes.size > MAX_REQUESTER_NOTES) notes.delete(notes.keys().next().value);
}

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
export const PASSKEY_CTAPHID_SCRIPT_PATH = path.join(SELF_DIR, 'passkey-ctaphid.py');

const CONFIG_FILENAME = 'passkey-sharing.json';
const VIEW_SHARE_FILENAME = 'passkey-share.json';
const ALLOWED_CTAP_COMMANDS = new Set([0x01, 0x02, 0x04, 0x08, 0x0b]);
const MAX_CTAP_BYTES = 1200;
const MAX_WIRE_FRAME_BYTES = 8192;

let cachedCompressedScriptB64 = null;
function getCompressedHelperB64() {
  if (!cachedCompressedScriptB64) {
    const src = fs.readFileSync(PASSKEY_CTAPHID_SCRIPT_PATH);
    cachedCompressedScriptB64 = zlib.deflateSync(src, { level: 9 }).toString('base64');
  }
  return cachedCompressedScriptB64;
}

/** Build a single remote POSIX command executing `passkey-ctaphid.py` with stdin/stdout free for wire frames. */
export function buildRemotePasskeyPythonCommand(scriptArgs = [], { pythonBin = 'python3' } = {}) {
  const b64 = getCompressedHelperB64();
  const bootstrap = `import base64,zlib;exec(compile(zlib.decompress(base64.b64decode("${b64}")),"passkey-ctaphid.py","exec"))`;
  return [
    'exec',
    shellQuote(pythonBin),
    '-I',
    '-B',
    '-c',
    shellQuote(bootstrap),
    ...scriptArgs.map((a) => shellQuote(String(a))),
  ].join(' ');
}

function cleanId(raw, maxLen = 80) {
  if (typeof raw !== 'string') return '';
  const s = raw.trim();
  return /^[A-Za-z0-9._:@/-]{1,80}$/.test(s) ? s.slice(0, maxLen) : '';
}

function cleanLabel(raw, fallback = 'computer') {
  if (typeof raw !== 'string') return fallback;
  const s = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64);
  return s || fallback;
}

function normKey(raw) {
  return String(raw || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/**
 * A relay child can exit at any moment (SSH drop, unplugged key, killed process). Writes to its stdin then fail
 * asynchronously with EPIPE/ERR_STREAM_DESTROYED on the stream itself; without a listener that error is an uncaught
 * exception that takes down the whole hub. The child's own close handler already performs cleanup and restart.
 */
function guardChildStdin(child) {
  child?.stdin?.on?.('error', () => {});
  return child;
}

function isOpaqueComputerId(raw) {
  return /^(?:pair-[0-9a-f]{32}|device-[0-9a-f]{24}|dev-[0-9a-f]{24}|view-[A-Za-z0-9._-]+)$/i.test(String(raw || '').trim());
}

function hostnameTokens(raw) {
  const splitCamel = String(raw || '').replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  return [...new Set(splitCamel.toLowerCase().split(/[^a-z0-9]+/)
    .filter((part) => part && !['view', 'tui', 'client', 'computer', 'workstation', 'pc', 'work'].includes(part)))];
}

function hostnamesMatch(a, b) {
  const ak = normKey(a);
  const bk = normKey(b);
  if (!ak || !bk || isOpaqueComputerId(a) || isOpaqueComputerId(b)) return false;
  if (ak === bk) return true;
  const aa = hostnameTokens(a);
  const bb = hostnameTokens(b);
  if (aa.length < 2 || bb.length < 2) return false;
  const bs = new Set(bb);
  const overlap = aa.filter((part) => bs.has(part)).length;
  return overlap >= 2 && overlap / Math.min(aa.length, bb.length) >= 0.66;
}

function preferredComputerName(...values) {
  for (const value of values) {
    const name = cleanLabel(value, '');
    if (name && !isOpaqueComputerId(name) && !/^connected computer$/i.test(name)) return name.replace(/\s*\(View TUI\)\s*$/i, '');
  }
  return 'Connected computer';
}

/**
 * Build one canonical identity per physical computer. Connect pair/device IDs are authoritative;
 * configured SSH IDs and View-TUI sessions are aliases matched by those IDs or by hostname.
 * View session IDs remain canonical only for an unpaired legacy view client.
 */
export function buildPasskeyComputerInventory({
  computers = [],
  connectPeers = [],
  viewClients = [],
  localName = 'This computer',
  localCanTarget = false,
} = {}) {
  const groups = [];
  const byAlias = new Map();
  const byDeviceId = new Map();

  const makeGroup = ({ id, name, local = false }) => {
    const group = {
      id,
      name: preferredComputerName(name, local ? localName : ''),
      local,
      aliases: new Set(),
      deviceIds: new Set(),
      connectPairId: null,
      connectPeer: null,
      sshComputer: null,
      views: [],
    };
    groups.push(group);
    return group;
  };
  const addAlias = (group, raw) => {
    const id = cleanId(String(raw || ''), 120);
    if (!id) return;
    group.aliases.add(id);
    byAlias.set(id, group);
  };
  const addDeviceId = (group, raw) => {
    const id = cleanId(String(raw || ''), 120);
    if (!id) return;
    const aliases = [id];
    const match = /^(?:dev|device)-([0-9a-f]{24})$/i.exec(id);
    if (match) aliases.push(`dev-${match[1].toLowerCase()}`, `device-${match[1].toLowerCase()}`);
    for (const alias of aliases) {
      group.deviceIds.add(alias);
      byDeviceId.set(alias, group);
    }
  };
  const findByName = (name) => {
    if (!name || isOpaqueComputerId(name)) return null;
    const matches = groups.filter((g) => !g.local && hostnamesMatch(g.name, name));
    return matches.length === 1 ? matches[0] : null;
  };

  const local = makeGroup({ id: 'local', name: localName, local: true });
  addAlias(local, 'local');

  for (const peer of Array.isArray(connectPeers) ? connectPeers : []) {
    if (!peer || peer.id === 'local') continue;
    const pairId = cleanId(String(peer.id || ''), 120);
    const deviceId = cleanId(String(peer.deviceId || peer.peerDeviceId || ''), 120);
    let group = (pairId && byAlias.get(pairId)) || (deviceId && byDeviceId.get(deviceId)) || findByName(peer.name);
    if (!group) group = makeGroup({ id: pairId || deviceId || `connect-${groups.length}`, name: peer.name });
    if (pairId) {
      group.id = pairId;
      group.connectPairId = pairId;
      addAlias(group, pairId);
    }
    if (deviceId) addDeviceId(group, deviceId);
    group.name = preferredComputerName(peer.name, group.name);
    const prev = group.connectPeer || {};
    group.connectPeer = {
      ...prev,
      ...peer,
      id: pairId || prev.id || group.id,
      name: preferredComputerName(peer.name, prev.name, group.name),
      deviceId: deviceId || prev.deviceId || null,
      status: peer.status === 'connected' || prev.status === 'connected' ? 'connected' : (peer.status || prev.status),
      workAllowed: peer.workAllowed === false || prev.workAllowed === false
        ? false
        : (peer.workAllowed === true || prev.workAllowed === true ? true : undefined),
      passkeyShare: peer.passkeyShare || prev.passkeyShare || null,
      passkeyTarget: peer.passkeyTarget || prev.passkeyTarget || null,
      platform: peer.platform || prev.platform || null,
    };
  }

  for (const computer of Array.isArray(computers) ? computers : []) {
    if (!computer || computer.id === 'local' || computer.local) continue;
    const id = cleanId(String(computer.id || ''), 120);
    const pairId = cleanId(String(computer.connectPairId || computer.connectedPairId || ''), 120);
    let group = (pairId && byAlias.get(pairId)) || (id && byAlias.get(id)) || findByName(computer.name);
    if (!group) group = makeGroup({ id: id || `ssh-${groups.length}`, name: computer.name || id });
    addAlias(group, id);
    if (pairId) addAlias(group, pairId);
    group.sshComputer = { ...(group.sshComputer || {}), ...computer };
    group.name = preferredComputerName(group.connectPeer?.name, computer.name, group.name);
  }

  for (const view of Array.isArray(viewClients) ? viewClients : []) {
    if (!view) continue;
    const stableId = cleanId(String(view.stableComputerId || ''), 120);
    const deviceId = cleanId(String(view.stableDeviceId || ''), 120);
    const clientId = cleanId(String(view.clientId || ''), 120);
    let group = (stableId && byAlias.get(stableId)) || (deviceId && byDeviceId.get(deviceId));
    if (!group) group = findByName(view.stableComputerName || view.clientName);
    if (!group) {
      group = makeGroup({
        id: stableId || clientId || `view-${groups.length}`,
        name: view.stableComputerName || view.clientName || 'View computer',
      });
    }
    if (stableId) addAlias(group, stableId);
    if (deviceId) addDeviceId(group, deviceId);
    if (clientId) addAlias(group, clientId);
    group.views.push(view);
    group.name = preferredComputerName(group.connectPeer?.name, view.stableComputerName, group.sshComputer?.name, view.clientName, group.name);
  }

  const devices = groups.map((group) => {
    const peer = group.connectPeer;
    const ssh = group.sshComputer;
    const platform = peer?.platform || ssh?.platform || null;
    const allowWorkers = group.local
      ? true
      : (peer?.workAllowed !== undefined ? peer.workAllowed !== false : ssh?.allowWorkers !== false);
    const connectTarget = Boolean(peer && peer.passkeyTarget?.supported === true && allowWorkers);
    const canBeTarget = group.local ? Boolean(localCanTarget) : (peer ? connectTarget : Boolean(ssh?.sshTarget));
    const transport = group.local ? 'local' : (peer ? 'ToolsEnabled Connect' : 'SSH');
    const status = group.local
      ? 'online'
      : (peer ? (peer.status || 'offline') : (ssh?.probe?.reachable === false || ssh?.reachable === false ? 'offline' : 'online'));
    const canBeSource = Boolean(group.views.length || peer?.passkeyShare?.enabled || ssh?.sshTarget);
    return {
      id: group.id,
      name: preferredComputerName(peer?.name, ssh?.name, group.name),
      local: group.local,
      aliases: [...group.aliases],
      deviceIds: [...group.deviceIds],
      connectPairId: group.connectPairId,
      transport,
      status,
      platform,
      allowWorkers,
      passkeyShare: peer?.passkeyShare || null,
      passkeyTarget: peer?.passkeyTarget || null,
      sshTarget: ssh?.sshTarget || null,
      canBeSource,
      canBeTarget,
      targetUnavailableReason: peer && !connectTarget ? (peer.passkeyTarget?.reason || 'connect_target_unsupported') : null,
      _peer: peer,
      _ssh: ssh,
      _views: group.views,
    };
  });

  const aliasToId = new Map();
  const nameToId = new Map();
  for (const device of devices) {
    aliasToId.set(device.id, device.id);
    for (const alias of device.aliases) aliasToId.set(alias, device.id);
    for (const deviceId of device.deviceIds) aliasToId.set(deviceId, device.id);
    const nk = normKey(device.name);
    if (nk && !nameToId.has(nk)) nameToId.set(nk, device.id);
  }
  return { devices, aliasToId, nameToId };
}

export function resolvePasskeyComputerId(raw, inventory) {
  const id = String(raw || '').trim();
  if (!id || id === 'auto') return id;
  if (inventory?.aliasToId?.has(id)) return inventory.aliasToId.get(id);
  const byName = inventory?.nameToId?.get(normKey(id));
  return byName || id;
}

export function resolveRuntimeDir(env = process.env) {
  if (env?.XDG_RUNTIME_DIR && path.isAbsolute(env.XDG_RUNTIME_DIR)) return env.XDG_RUNTIME_DIR;
  if (process.platform === 'linux' && typeof process.getuid === 'function') {
    const linuxRun = `/run/user/${process.getuid()}`;
    if (fs.existsSync(linuxRun)) return linuxRun;
  }
  const suffix = typeof process.getuid === 'function'
    ? String(process.getuid())
    : String(env?.USERNAME || env?.USER || 'user').replace(/[^A-Za-z0-9._-]/g, '_');
  return path.join(os.tmpdir(), `teharness-runtime-${suffix}`);
}

export function passkeyRelayStatusPath(env = process.env) {
  if (env?.TEHARNESS_PASSKEY_RELAY_STATUS && path.isAbsolute(env.TEHARNESS_PASSKEY_RELAY_STATUS)) {
    return env.TEHARNESS_PASSKEY_RELAY_STATUS;
  }
  return path.join(resolveRuntimeDir(env), 'teharness-passkey-relay.json');
}

export function detectExternalLocalFidoRelay(env = process.env) {
  if (env?.TEHARNESS_IGNORE_EXTERNAL_RELAY === '1') return null;
  const dir = resolveRuntimeDir(env);
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const nowMs = Date.now();
  for (const name of entries.sort()) {
    if (!name.endsWith('-key-relay.json') || name === 'teharness-passkey-relay.json') continue;
    const full = path.join(dir, name);
    try {
      const st = fs.lstatSync(full);
      if (!st.isFile() || st.isSymbolicLink() || st.size > 4096 || (nowMs - st.mtimeMs) > 30_000) continue;
      const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
      if (parsed && parsed.connected === true) {
        return {
          file: full,
          name: name.replace(/\.json$/, ''),
          operationPending: parsed.operation_pending === true,
          completedOperations: Number.isInteger(parsed.completed_operations) ? parsed.completed_operations : 0,
        };
      }
    } catch {
      // ignore unreadable runtime files
    }
  }
  return null;
}

export function readLocalTouchCueState(env = process.env) {
  const dir = resolveRuntimeDir(env);
  for (const file of ['teharness-passkey-touch.json', 'key-touch-cue.json']) {
    const full = path.join(dir, file);
    try {
      const st = fs.lstatSync(full);
      if (!st.isFile() || st.isSymbolicLink() || st.size > 4096 || (Date.now() - st.mtimeMs) > 3000) continue;
      const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
      if (parsed && parsed.touch === true) {
        return {
          touchRequired: true,
          touchLine: typeof parsed.line === 'string' ? parsed.line.slice(0, 180) : 'Touch your security key to continue',
        };
      }
    } catch {
      // ignore
    }
  }
  return { touchRequired: false, touchLine: null };
}

// ---------------------------------------------------------------------------
// View-Computer Config & Local FIDO2 Execution Helpers
// ---------------------------------------------------------------------------

export function readViewPasskeyConfig(stateDir) {
  const fallback = { enabled: false, allowedTargets: [], updatedAt: null };
  if (!stateDir) return fallback;
  const file = path.join(stateDir, VIEW_SHARE_FILENAME);
  try {
    const parsed = parseLocalJson(fs.readFileSync(file));
    if (!parsed || typeof parsed !== 'object') return fallback;
    const allowedTargets = Array.isArray(parsed.allowedTargets)
      ? [...new Set(parsed.allowedTargets.map((t) => cleanId(String(t))).filter(Boolean))]
      : [];
    return {
      enabled: parsed.enabled === true,
      allowedTargets,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
    };
  } catch {
    return fallback;
  }
}

export function writeViewPasskeyConfig(stateDir, patch = {}) {
  if (!stateDir) throw new Error('stateDir is required');
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const prev = readViewPasskeyConfig(stateDir);
  const enabled = typeof patch.enabled === 'boolean' ? patch.enabled : prev.enabled;
  const allowedTargets = Array.isArray(patch.allowedTargets)
    ? [...new Set(patch.allowedTargets.map((t) => cleanId(String(t))).filter(Boolean))]
    : prev.allowedTargets;
  const next = {
    version: 1,
    enabled,
    allowedTargets,
    updatedAt: new Date().toISOString(),
  };
  const file = path.join(stateDir, VIEW_SHARE_FILENAME);
  replacePrivateFile(file, JSON.stringify(next, null, 2) + '\n', (f) => f);
  return { ...next, file };
}

export function isPasskeyTargetAllowedBySource(allowedTargets, targetId = '', targetName = '') {
  if (!Array.isArray(allowedTargets) || allowedTargets.length === 0) return true;
  if (allowedTargets.includes('*') || allowedTargets.includes('all')) return true;
  const tid = String(targetId || '').trim().toLowerCase();
  const tnorm = normKey(targetName || targetId);
  return allowedTargets.some((entry) => {
    const e = String(entry || '').trim().toLowerCase();
    if (!e) return false;
    return e === tid || (tnorm && normKey(e) === tnorm);
  });
}

let lastSourceProbe = { atMs: 0, value: null, envKey: '' };
export async function probeLocalPasskeySource({
  pythonBin = 'python3',
  env = process.env,
  spawnImpl = spawn,
  force = false,
} = {}) {
  const envKey = `${env?.TEHARNESS_PASSKEY_MOCK_SERVER || ''}|${env?.TEHARNESS_PASSKEY_MOCK_HIDRAW || ''}`;
  if (!force && lastSourceProbe.value && lastSourceProbe.envKey === envKey && (Date.now() - lastSourceProbe.atMs) < 2000) {
    return lastSourceProbe.value;
  }
  const result = await new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(pythonBin, ['-I', '-B', PASSKEY_CTAPHID_SCRIPT_PATH, '--probe-source'], {
        env,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      resolve({ ok: false, supported: false, keyPresent: false, deviceName: null });
      return;
    }
    const chunks = [];
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 3000);
    timer.unref?.();
    child.stdout.on('data', (c) => { if (chunks.length < 16) chunks.push(c); });
    child.on('error', () => {
      clearTimeout(timer);
      resolve({ ok: false, supported: false, keyPresent: false, deviceName: null });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        resolve({ ok: false, supported: false, keyPresent: false, deviceName: null });
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve({
          ok: true,
          supported: Boolean(parsed.supported),
          keyPresent: Boolean(parsed.keyPresent),
          deviceName: typeof parsed.deviceName === 'string' ? parsed.deviceName : null,
          permissionDenied: Boolean(parsed.permissionDenied),
          pinCache: Boolean(parsed.pinCache),
        });
      } catch {
        resolve({ ok: false, supported: false, keyPresent: false, deviceName: null });
      }
    });
  });
  lastSourceProbe = { atMs: Date.now(), value: result, envKey };
  return result;
}

export async function executeLocalPasskeyCtap({
  ident = '',
  cborBase64 = '',
  program = '',
  host = '',
  timeoutSec = 50,
  onKeepalive = null,
  signal = null,
  pythonBin = 'python3',
  env = process.env,
  spawnImpl = spawn,
} = {}) {
  let raw;
  try {
    raw = Buffer.from(String(cborBase64 || ''), 'base64');
  } catch {
    return { ok: false, kind: 'ctap_error', code: 0x01 };
  }
  if (!raw.length || raw.length > MAX_CTAP_BYTES || !ALLOWED_CTAP_COMMANDS.has(raw[0])) {
    return { ok: false, kind: 'ctap_error', code: 0x01 };
  }
  return await new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(pythonBin, ['-I', '-B', PASSKEY_CTAPHID_SCRIPT_PATH, '--exec-ctap'], {
        env,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      guardChildStdin(child);
    } catch {
      resolve({ ok: false, kind: 'unavailable', code: 0x7f });
      return;
    }
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const abortHandler = () => {
      try { child.kill('SIGTERM'); } catch {}
    };
    if (signal) {
      if (signal.aborted) {
        abortHandler();
        finish({ ok: false, kind: 'ctap_error', code: 0x2d });
        return;
      }
      signal.addEventListener('abort', abortHandler, { once: true });
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
    }, Math.min(58_000, Math.max(3000, Number(timeoutSec || 50) * 1000 + 2500)));
    timer.unref?.();

    let buf = '';
    let lastReply = null;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      if (buf.length > 65536) {
        try { child.kill('SIGKILL'); } catch {}
        return;
      }
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.kind === 'keepalive') {
            onKeepalive?.({
              status: Number(msg.status) || 1,
              stage: msg.stage || 'touch',
              touchLine: typeof msg.touchLine === 'string' ? msg.touchLine : null,
            });
          } else {
            lastReply = msg;
          }
        } catch {
          // ignore malformed line
        }
      }
    });
    child.on('error', () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', abortHandler);
      finish({ ok: false, kind: 'unavailable', code: 0x7f });
    });
    child.on('close', () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', abortHandler);
      finish(lastReply || { ok: false, kind: 'ctap_error', code: 0x7f });
    });
    // A child that exits before reading its input makes this write fail asynchronously (EPIPE);
    // without a listener that error would crash the hub. The close/error handlers report the outcome.
    child.stdin?.on('error', () => {});
    try {
      child.stdin.end(JSON.stringify({
        ident: String(ident || '').slice(0, 16),
        cborBase64: raw.toString('base64'),
        program: String(program || '').slice(0, 15),
        host: String(host || '').slice(0, 32),
        timeoutSec: Math.min(55, Math.max(2, Number(timeoutSec) || 50)),
      }));
    } catch {
      // handled by close
    }
  });
}

// ---------------------------------------------------------------------------
// Wire Frame Stream Parser & Encoder (4-byte big-endian length prefix)
// ---------------------------------------------------------------------------

export function encodeWireFrame(bodyBuffer) {
  const body = Buffer.isBuffer(bodyBuffer) ? bodyBuffer : Buffer.from(bodyBuffer);
  const hdr = Buffer.allocUnsafe(4);
  hdr.writeUInt32BE(body.length, 0);
  return Buffer.concat([hdr, body]);
}

export function createWireFrameReader(onFrame, onError = () => {}) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
    while (buf.length >= 4) {
      const len = buf.readUInt32BE(0);
      if (len < 1 || len > MAX_WIRE_FRAME_BYTES) {
        buf = Buffer.alloc(0);
        onError(new Error(`Invalid passkey wire frame size ${len}`));
        return;
      }
      if (buf.length < 4 + len) return;
      const frame = buf.subarray(4, 4 + len);
      buf = buf.subarray(4 + len);
      onFrame(frame);
    }
  };
}

// ---------------------------------------------------------------------------
// View-Client Loopback Push Bridge (for `teharness tui --share-passkey`)
// ---------------------------------------------------------------------------

export function createViewPasskeyClientBridge({
  hubUrl,
  clientId = `view-${crypto.randomBytes(4).toString('hex')}`,
  clientName = os.hostname(),
  stableComputerId = null,
  stableDeviceId = null,
  stableComputerName = null,
  getConfig = () => ({ enabled: false, allowedTargets: [] }),
  onTouchChange = () => {},
  hubHeaders = () => ({}),
  fetchImpl = globalThis.fetch,
  env = process.env,
  pythonBin = 'python3',
  spawnImpl = spawn,
  pollIntervalMs = 350,
  heartbeatIntervalMs = 8000,
} = {}) {
  let stopped = false;
  let registered = false;
  let loopPromise = null;
  let wakeTimer = null;
  let wakeResolve = null;
  const inflight = new Map(); // reqId -> AbortController

  function wake() {
    if (wakeTimer) { clearTimeout(wakeTimer); wakeTimer = null; }
    if (wakeResolve) { const r = wakeResolve; wakeResolve = null; r(); }
  }

  function sleepMs(ms) {
    return new Promise((resolve) => {
      wakeResolve = resolve;
      wakeTimer = setTimeout(() => { wakeTimer = null; wakeResolve = null; resolve(); }, ms);
      wakeTimer.unref?.();
    });
  }

  async function postJson(pathname, body, timeoutMs = 8000) {
    const base = String(typeof hubUrl === 'function' ? hubUrl() : hubUrl).replace(/\/$/, '');
    const res = await fetchImpl(`${base}${pathname}`, {
      method: 'POST',
      headers: { ...hubHeaders(), 'content-type': 'application/json', origin: base },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await res.json().catch(() => null);
    return { status: res.status, ok: res.ok && data?.ok !== false, data };
  }

  async function handleQueuedRequest(req, cfg) {
    const reqId = String(req?.requestId || '');
    if (!reqId || inflight.has(reqId)) return;
    if (!isPasskeyTargetAllowedBySource(cfg.allowedTargets, req.targetComputerId, req.targetName)) {
      await postJson('/api/passkey-sharing/bridge/respond', {
        clientId,
        requestId: reqId,
        ok: false,
        kind: 'ctap_error',
        code: 0x27,
      }).catch(() => {});
      return;
    }
    const ac = new AbortController();
    inflight.set(reqId, ac);
    let touched = false;
    try {
      const out = await executeLocalPasskeyCtap({
        ident: req.identHex || reqId.slice(0, 8),
        cborBase64: req.cborBase64,
        program: req.program || '',
        host: req.targetName || req.targetComputerId || '',
        timeoutSec: 50,
        signal: ac.signal,
        pythonBin,
        env,
        spawnImpl,
        onKeepalive: ({ status, stage, touchLine }) => {
          if (status === 2) {
            touched = true;
            onTouchChange({ touchRequired: true, stage, touchLine });
          }
          void postJson('/api/passkey-sharing/bridge/keepalive', {
            clientId,
            requestId: reqId,
            status,
            stage,
            touchLine,
          }, 4000).catch(() => {});
        },
      });
      await postJson('/api/passkey-sharing/bridge/respond', {
        clientId,
        requestId: reqId,
        ok: Boolean(out.ok),
        kind: out.kind || 'ctap_error',
        dataBase64: out.dataBase64 || null,
        code: Number.isInteger(out.code) ? out.code : 0x7f,
      }).catch(() => {});
    } finally {
      inflight.delete(reqId);
      if (touched) onTouchChange({ touchRequired: false, stage: null, touchLine: null });
    }
  }

  async function loop() {
    let lastHbAt = 0;
    let lastKeyPresent = null;
    while (!stopped) {
      const cfg = getConfig() || { enabled: false, allowedTargets: [] };
      if (!cfg.enabled) {
        if (registered) {
          registered = false;
          await postJson('/api/passkey-sharing/bridge/heartbeat', {
            clientId,
            clientName,
            stableComputerId,
            stableDeviceId,
            stableComputerName,
            enabled: false,
          }, 3000).catch(() => {});
        }
        await sleepMs(60_000);
        continue;
      }
      const probe = await probeLocalPasskeySource({ pythonBin, env, spawnImpl });
      const now = Date.now();
      if (!registered || (now - lastHbAt) >= heartbeatIntervalMs || probe.keyPresent !== lastKeyPresent) {
        const hb = await postJson('/api/passkey-sharing/bridge/heartbeat', {
          clientId,
          clientName,
          stableComputerId,
          stableDeviceId,
          stableComputerName,
          enabled: true,
          keyPresent: probe.keyPresent,
          deviceName: probe.deviceName,
          allowedTargets: cfg.allowedTargets || [],
        }, 4000).catch(() => ({ ok: false }));
        if (hb.ok) {
          registered = true;
          lastHbAt = now;
          lastKeyPresent = probe.keyPresent;
        }
      }
      const polled = await postJson('/api/passkey-sharing/bridge/poll', { clientId }, 4000).catch(() => null);
      if (polled?.ok && Array.isArray(polled.data?.cancelledIds)) {
        for (const cid of polled.data.cancelledIds) {
          const ctrl = inflight.get(cid);
          if (ctrl) ctrl.abort();
        }
      }
      if (polled?.ok && polled.data?.request) {
        void handleQueuedRequest(polled.data.request, cfg);
      }
      await sleepMs(pollIntervalMs);
    }
  }

  function start() {
    if (loopPromise) return;
    stopped = false;
    loopPromise = loop().catch(() => {});
  }

  async function stop() {
    stopped = true;
    for (const ctrl of inflight.values()) ctrl.abort();
    inflight.clear();
    wake();
    if (registered) {
      registered = false;
      await postJson('/api/passkey-sharing/bridge/heartbeat', {
        clientId,
        clientName,
        stableComputerId,
        stableDeviceId,
        stableComputerName,
        enabled: false,
      }, 2000).catch(() => {});
    }
    if (loopPromise) await loopPromise.catch(() => {});
    loopPromise = null;
  }

  return Object.freeze({ start, stop, wake, clientId });
}

// ---------------------------------------------------------------------------
// Hub Passkey Sharing Coordinator (`createPasskeySharingManager`)
// ---------------------------------------------------------------------------

export function normalizeWorkspacePasskeyPolicy(raw) {
  if (raw === true || raw === 'on' || raw === 'allow' || raw === 'allowed') return 'on';
  if (raw === false || raw === 'off' || raw === 'block' || raw === 'blocked' || raw === 'deny') return 'off';
  return 'inherit';
}

export function createPasskeySharingManager({
  stateDir,
  accessPath = (f) => f,
  getComputers = () => [],
  getWorkspaces = () => [],
  getDefaultWorkspaceId = () => null,
  getConnectDevices = async () => [],
  getConnectHost = () => null,
  getLocalComputerName = () => 'This computer',
  allowExternalRelay = true,
  onStateChanged = () => {},
  pythonBin = 'python3',
  sshCommand = 'ssh',
  spawnImpl = spawn,
  externalRelayPollMs = 3000,
  env = process.env,
} = {}) {
  if (!stateDir) throw new Error('stateDir is required');
  const filePath = path.join(stateDir, CONFIG_FILENAME);
  const isExternalRelayAllowed = () =>
    typeof allowExternalRelay === 'function' ? Boolean(allowExternalRelay()) : Boolean(allowExternalRelay);
  const extPollMs = Math.max(50, Math.min(Number.isFinite(Number(externalRelayPollMs)) ? Number(externalRelayPollMs) : 3000, 30000));
  let lastExternalRelayKey = '';

  let hasSavedConfig = false;
  let config = {
    version: 1,
    enabled: false,
    scopeMode: 'computers',
    sourceComputerId: 'auto',
    sourceComputerName: null,
    targetComputerIds: ['local'],
    targetWorkspaceIds: [],
    updatedAt: null,
  };

  function normalizeScopeMode(raw) {
    const s = String(raw || '').trim().toLowerCase();
    return s === 'workspaces' || s === 'workspace' ? 'workspaces' : 'computers';
  }

  function load() {
    try {
      const raw = fs.readFileSync(accessPath(filePath));
      const parsed = parseLocalJson(raw);
      if (parsed && typeof parsed === 'object') {
        hasSavedConfig = true;
        config = {
          version: 1,
          enabled: parsed.enabled === true,
          scopeMode: normalizeScopeMode(parsed.scopeMode),
          sourceComputerId: cleanId(parsed.sourceComputerId || 'auto') || 'auto',
          sourceComputerName: typeof parsed.sourceComputerName === 'string' && parsed.sourceComputerName.trim()
            ? cleanLabel(parsed.sourceComputerName, '') || null
            : null,
          targetComputerIds: Array.isArray(parsed.targetComputerIds)
            ? [...new Set(parsed.targetComputerIds.map((id) => cleanId(String(id))).filter(Boolean))]
            : ['local'],
          targetWorkspaceIds: Array.isArray(parsed.targetWorkspaceIds)
            ? [...new Set(parsed.targetWorkspaceIds.map((id) => cleanId(String(id), 120)).filter(Boolean))]
            : [],
          updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
        };
      }
    } catch {
      hasSavedConfig = false;
    }
  }

  function save(next) {
    fs.mkdirSync(accessPath(stateDir), { recursive: true });
    const record = {
      version: 1,
      enabled: Boolean(next.enabled),
      scopeMode: normalizeScopeMode(next.scopeMode ?? config.scopeMode),
      sourceComputerId: cleanId(next.sourceComputerId || 'auto') || 'auto',
      ...(next.sourceComputerName ? { sourceComputerName: cleanLabel(next.sourceComputerName, '') } : {}),
      targetComputerIds: [...new Set((next.targetComputerIds || []).map((id) => cleanId(String(id))).filter(Boolean))],
      targetWorkspaceIds: [...new Set((next.targetWorkspaceIds ?? config.targetWorkspaceIds ?? []).map((id) => cleanId(String(id), 120)).filter(Boolean))],
      updatedAt: new Date().toISOString(),
    };
    replacePrivateFile(filePath, JSON.stringify(record, null, 2) + '\n', accessPath);
    hasSavedConfig = true;
    config = record;
  }

  function currentComputerInventory(computers = getComputers() || [], connectPeers = lastKnownConnectPeers) {
    const extLocal = isExternalRelayAllowed() ? detectExternalLocalFidoRelay(env) : null;
    return buildPasskeyComputerInventory({
      computers,
      connectPeers,
      viewClients: activeViewClients(),
      localName: getLocalComputerName(),
      localCanTarget: process.platform === 'linux' || Boolean(extLocal) || env?.TEHARNESS_PASSKEY_MOCK_TARGET === '1',
    });
  }

  function canonicalComputerId(raw, computers = getComputers() || [], connectPeers = lastKnownConnectPeers) {
    return resolvePasskeyComputerId(raw, currentComputerInventory(computers, connectPeers));
  }

  function extractWorkspaceMembers(ws, computers = [], connectPeers = [], { includeViewers = false } = {}) {
    if (!ws || typeof ws !== 'object') return [];
    const inventory = currentComputerInventory(computers, connectPeers);
    const rawMembers = [];
    if (Array.isArray(ws.computers)) {
      for (const member of ws.computers) {
        if (!member?.computerId || (!includeViewers && member.allowWorkers === false)) continue;
        rawMembers.push({ id: String(member.computerId), allowWorkers: member.allowWorkers !== false });
      }
    } else {
      const primary = String(ws.computerId || 'local');
      rawMembers.push({ id: primary, allowWorkers: true });
      for (const cid of ws.allowedWorkerComputers || []) {
        if (cid) rawMembers.push({ id: String(cid), allowWorkers: true });
      }
    }
    const merged = new Map();
    for (const member of rawMembers) {
      const id = resolvePasskeyComputerId(member.id, inventory);
      if (!id) continue;
      const prev = merged.get(id);
      merged.set(id, {
        computerId: id,
        allowWorkers: prev ? (prev.allowWorkers || member.allowWorkers) : member.allowWorkers,
        originalIds: [...new Set([...(prev?.originalIds || []), member.id])],
      });
    }
    return [...merged.values()];
  }

  function extractWorkspaceComputerIds(ws, computers = [], connectPeers = []) {
    return extractWorkspaceMembers(ws, computers, connectPeers).map((member) => member.computerId);
  }

  function resolveEffectiveTargetComputerIds(computers = [], connectPeers = [], implicitExternal = false) {
    const workspaces = getWorkspaces() || [];
    const out = new Set();
    if (config.scopeMode === 'workspaces') {
      const wsSet = new Set(config.targetWorkspaceIds || []);
      for (const ws of workspaces) {
        if (!ws?.id) continue;
        const pol = normalizeWorkspacePasskeyPolicy(ws.passkeySharing);
        if (pol === 'off') continue;
        if (pol === 'on' || wsSet.has(ws.id)) {
          for (const cid of extractWorkspaceComputerIds(ws, computers, connectPeers)) out.add(cid);
        }
      }
      return [...out];
    }
    const inventory = currentComputerInventory(computers, connectPeers);
    const baseIds = implicitExternal && !hasSavedConfig ? ['local'] : (config.targetComputerIds || []);
    for (const cid of baseIds) out.add(resolvePasskeyComputerId(cid, inventory));
    for (const ws of workspaces) {
      if (!ws?.id) continue;
      if (normalizeWorkspacePasskeyPolicy(ws.passkeySharing) === 'on') {
        for (const cid of extractWorkspaceComputerIds(ws, computers, connectPeers)) out.add(cid);
      }
    }
    return [...out];
  }

  function migrateConfiguredComputerIds(computers = [], connectPeers = []) {
    if (!hasSavedConfig) return false;
    const inventory = currentComputerInventory(computers, connectPeers);
    const legacyViewerPeers = inventory.devices.filter((device) =>
      !device.local && device.connectPairId && device.allowWorkers === false
    );
    let nextSource = resolvePasskeyComputerId(config.sourceComputerId || 'auto', inventory) || 'auto';
    if (nextSource.startsWith('view-') && legacyViewerPeers.length === 1) {
      nextSource = legacyViewerPeers[0].id;
    }
    const nextTargets = [];
    for (const raw of config.targetComputerIds || []) {
      let id = resolvePasskeyComputerId(raw, inventory);
      if (id.startsWith('view-') && nextSource !== 'auto' && !nextSource.startsWith('view-')) id = nextSource;
      if (id && !nextTargets.includes(id)) nextTargets.push(id);
    }
    if (nextSource === config.sourceComputerId
        && nextTargets.length === config.targetComputerIds.length
        && nextTargets.every((id, index) => id === config.targetComputerIds[index])) return false;
    save({
      ...config,
      sourceComputerId: nextSource,
      targetComputerIds: nextTargets,
    });
    return true;
  }

  function isWorkspacePasskeyAllowed(workspaceId = null) {
    const extAllowed = isExternalRelayAllowed();
    const extLocal = extAllowed ? detectExternalLocalFidoRelay(env) : null;
    const implicitExternal = !hasSavedConfig && Boolean(extLocal);
    const effectiveEnabled = config.enabled || implicitExternal;
    if (!effectiveEnabled) return false;

    const workspaces = getWorkspaces() || [];
    const targetWsId = workspaceId || getDefaultWorkspaceId() || null;
    const ws = targetWsId
      ? workspaces.find((w) => w && (w.id === targetWsId || normKey(w.name) === normKey(targetWsId)))
      : null;

    if (ws) {
      const pol = normalizeWorkspacePasskeyPolicy(ws.passkeySharing);
      if (pol === 'off') return false;
      if (pol === 'on') return true;
      if (config.scopeMode === 'workspaces') {
        return (config.targetWorkspaceIds || []).includes(ws.id);
      }
      const computers = getComputers() || [];
      const effTargets = new Set(resolveEffectiveTargetComputerIds(computers, lastKnownConnectPeers, implicitExternal));
      const wsComps = extractWorkspaceComputerIds(ws, computers, lastKnownConnectPeers);
      if (wsComps.length === 0) return effTargets.has(ws.computerId || 'local');
      return wsComps.some((cid) => effTargets.has(cid));
    }

    if (config.scopeMode === 'workspaces') return false;
    const effTargets = resolveEffectiveTargetComputerIds(getComputers() || [], lastKnownConnectPeers, implicitExternal);
    return effTargets.length > 0;
  }

  // Connected view-client push bridges (`clientId -> state`)
  const viewClients = new Map();
  // Active SSH source stream (when source is an SSH computer)
  let sshSource = null; // { id, sshTarget, child, keyPresent, pending, seq, timer }
  // Active per-target virtual UHID supervisors (`computerId -> targetEntry`)
  const targetRunners = new Map();
  // Live touch cue status across active requests
  let activeTouch = { touchRequired: false, touchLine: null, atMs: 0 };
  let lastBroadcastKey = '';
  let reconcileTimer = null;
  let stopped = false;

  function maybeNotifyChange() {
    const snap = getPublicState();
    const key = JSON.stringify(snap);
    if (key !== lastBroadcastKey) {
      lastBroadcastKey = key;
      onStateChanged(snap);
    }
  }

  function setTouchState(touchRequired, touchLine = null) {
    activeTouch = {
      touchRequired: Boolean(touchRequired),
      touchLine: touchRequired ? (touchLine || 'Touch your security key to continue') : null,
      atMs: Date.now(),
    };
    maybeNotifyChange();
  }

  // Prune stale view-client push registrations (> 25s without heartbeat)
  function activeViewClients() {
    const now = Date.now();
    const list = [];
    for (const [cid, entry] of viewClients.entries()) {
      if ((now - entry.updatedAtMs) > 25_000) {
        for (const req of entry.pending.values()) {
          req.resolve({ ok: false, kind: 'unavailable', code: 0x7f });
        }
        viewClients.delete(cid);
        continue;
      }
      if (entry.enabled) list.push(entry);
    }
    return list;
  }

  function stopSshSource() {
    if (!sshSource) return;
    const prev = sshSource;
    sshSource = null;
    clearTimeout(prev.timer);
    for (const p of prev.pending.values()) p.resolve({ ok: false, kind: 'unavailable', code: 0x7f });
    prev.pending.clear();
    if (prev.child) {
      try { prev.child.stdin.end(); } catch {}
      try { prev.child.kill('SIGTERM'); } catch {}
    }
  }

  function ensureSshSource(compId, sshTarget, label) {
    if (sshSource && sshSource.id === compId && sshSource.sshTarget === sshTarget && sshSource.child) {
      return sshSource;
    }
    stopSshSource();
    const v = validateSshTarget(sshTarget);
    if (!v.ok) return null;
    const entry = {
      id: compId,
      name: label || compId,
      sshTarget: v.target,
      child: null,
      keyPresent: false,
      optIn: null, // the view computer's own passkey-share.json, reported by the helper ('P' frame)
      pending: new Map(),
      seq: 0,
      timer: null,
    };
    sshSource = entry;

    const launch = () => {
      if (stopped || sshSource !== entry) return;
      const remoteCmd = buildRemotePasskeyPythonCommand(['--stdio-server'], { pythonBin });
      let child;
      try {
        child = spawnImpl(sshCommand, sshArgv(v.target, remoteCmd), {
          env: scrubEnvForSubscriptionCli(env),
          shell: false,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'ignore'],
        });
      } catch {
        entry.keyPresent = false;
        entry.timer = setTimeout(launch, 5000);
        entry.timer.unref?.();
        return;
      }
      entry.child = child;
      child.stdin?.on('error', () => {});
      const onFrame = createWireFrameReader((frame) => {
        const tag = frame[0];
        if (tag === 0x50) { // 'P' the view computer's own opt-in (passkey-share.json)
          let policy = null;
          try { policy = JSON.parse(frame.subarray(1).toString('utf8')); } catch { /* malformed: stays refused */ }
          entry.optIn = {
            enabled: policy?.enabled === true,
            allowedTargets: Array.isArray(policy?.allowedTargets)
              ? policy.allowedTargets.filter((t) => typeof t === 'string').map((t) => cleanId(t)).filter(Boolean)
              : [],
          };
          maybeNotifyChange();
          return;
        }
        if (tag === 0x48 && frame.length === 2) { // 'H'
          const nextPresent = frame[1] === 1;
          if (entry.keyPresent !== nextPresent) {
            entry.keyPresent = nextPresent;
            syncTargetHeartbeats();
            maybeNotifyChange();
          }
          return;
        }
        if (frame.length < 6) return;
        const identHex = frame.subarray(1, 5).toString('hex');
        const req = entry.pending.get(identHex);
        if (!req) return;
        if (tag === 0x4b && frame.length === 6) { // 'K'
          const status = frame[5];
          req.onKeepalive?.(status);
          return;
        }
        if (tag === 0x45 && frame.length === 6) { // 'E'
          entry.pending.delete(identHex);
          req.resolve({ ok: false, kind: 'ctap_error', code: frame[5] });
          return;
        }
        if (tag === 0x44) { // 'D'
          entry.pending.delete(identHex);
          req.resolve({ ok: true, kind: 'reply', data: Buffer.from(frame.subarray(5)) });
        }
      });
      child.stdout.on('data', onFrame);
      child.on('error', () => {});
      child.on('close', () => {
        if (entry.child === child) entry.child = null;
        entry.keyPresent = false;
        entry.optIn = null;
        for (const p of entry.pending.values()) p.resolve({ ok: false, kind: 'unavailable', code: 0x7f });
        entry.pending.clear();
        syncTargetHeartbeats();
        maybeNotifyChange();
        if (!stopped && sshSource === entry) {
          entry.timer = setTimeout(launch, 4000);
          entry.timer.unref?.();
        }
      });
    };

    launch();
    return entry;
  }

  function resolveActiveSourceSync(computers = [], connectPeers = []) {
    const wanted = config.sourceComputerId || 'auto';
    const inventory = currentComputerInventory(computers, connectPeers);
    const toSource = (device) => {
      if (!device) return null;
      const readyView = device._views.find((view) => view.keyPresent) || device._views[0];
      if (readyView) {
        return {
          kind: 'view-bridge',
          id: device.id,
          name: device.name,
          keyPresent: readyView.keyPresent,
          deviceName: readyView.deviceName,
          allowedTargets: readyView.allowedTargets,
          client: readyView,
        };
      }
      const peer = device._peer;
      if (peer?.passkeyShare?.enabled) {
        return {
          kind: 'connect-peer',
          id: device.id,
          routeId: peer.id || device.connectPairId || device.id,
          name: device.name,
          keyPresent: Boolean(peer.passkeyShare.keyPresent),
          deviceName: peer.passkeyShare.deviceName || null,
          allowedTargets: peer.passkeyShare.allowedTargets || [],
        };
      }
      const sshComp = device._ssh;
      if (sshComp?.sshTarget) {
        const src = config.enabled ? ensureSshSource(device.id, sshComp.sshTarget, device.name) : null;
        return {
          kind: 'ssh-source',
          id: device.id,
          name: device.name,
          // Usable only after the view computer reported its own opt-in; its allowlist applies like a Connect peer's.
          keyPresent: Boolean(src?.keyPresent && src?.optIn?.enabled),
          deviceName: null,
          allowedTargets: src?.optIn?.allowedTargets || [],
          optedIn: Boolean(src?.optIn?.enabled),
          ssh: src,
        };
      }
      if (peer) {
        return {
          kind: 'connect-peer-disabled',
          id: device.id,
          routeId: peer.id || device.connectPairId || device.id,
          name: device.name,
          keyPresent: false,
          deviceName: null,
          allowedTargets: [],
        };
      }
      return null;
    };

    if (wanted !== 'auto') {
      const canonical = resolvePasskeyComputerId(wanted, inventory);
      const exact = inventory.devices.find((device) => device.id === canonical);
      if (exact || !wanted.startsWith('view-')) return toSource(exact);
      // A saved View client id changes when that client reconnects: use its saved computer name, then any View.
      const named = config.sourceComputerName
        ? inventory.devices.find((device) => device.id === resolvePasskeyComputerId(config.sourceComputerName, inventory))
        : null;
      return toSource(named
        || inventory.devices.find((device) => device._views.some((view) => view.keyPresent))
        || inventory.devices.find((device) => device._views.length));
    }

    // `auto`: prefer an active View bridge, then a Connect source, then a Viewer-only SSH source.
    const viewDevice = inventory.devices.find((device) => device._views.some((view) => view.keyPresent))
      || inventory.devices.find((device) => device._views.length);
    if (viewDevice) return toSource(viewDevice);
    const connectDevice = inventory.devices.find((device) =>
      device._peer?.status === 'connected' && device._peer?.passkeyShare?.enabled && device._peer?.passkeyShare?.keyPresent
    ) || inventory.devices.find((device) =>
      device._peer?.status === 'connected' && device._peer?.passkeyShare?.enabled
    );
    if (connectDevice) return toSource(connectDevice);
    const viewerSsh = inventory.devices.find((device) => !device.local && device.allowWorkers === false && device._ssh?.sshTarget);
    return toSource(viewerSsh);
  }

  async function forwardCtapToSource(source, { identBuf, payloadBuf, program = '', targetId = 'local', targetName = '' }, onKeepalive) {
    if (!source || !config.enabled) return { ok: false, code: 0x7f };
    const inventory = currentComputerInventory();
    const canonicalTargetId = resolvePasskeyComputerId(targetId, inventory);
    const canonicalAllowedTargets = Array.isArray(source.allowedTargets)
      ? source.allowedTargets.map((id) => resolvePasskeyComputerId(id, inventory))
      : source.allowedTargets;
    if (!isPasskeyTargetAllowedBySource(canonicalAllowedTargets, canonicalTargetId, targetName)) {
      return { ok: false, code: 0x27 };
    }
    if (source.kind === 'ssh-source' && !source.optedIn) return { ok: false, code: 0x27 };
    if (source.kind === 'view-bridge' && source.client) {
      const requestId = `pk_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      return await new Promise((resolve) => {
        const timer = setTimeout(() => {
          source.client.pending.delete(requestId);
          setTouchState(false);
          resolve({ ok: false, code: 0x2d });
        }, 56_000);
        timer.unref?.();
        const item = {
          requestId,
          identHex: identBuf.toString('hex'),
          cborBase64: payloadBuf.toString('base64'),
          program,
          targetComputerId: targetId,
          targetName,
          dispatched: false,
          cancelled: false,
          onKeepalive: (status, touchLine) => {
            if (status === 2) setTouchState(true, touchLine);
            onKeepalive?.(status);
          },
          resolve: (res) => {
            clearTimeout(timer);
            setTouchState(false);
            if (res.ok && res.dataBase64) {
              resolve({ ok: true, data: Buffer.from(res.dataBase64, 'base64') });
            } else {
              resolve({ ok: false, code: Number.isInteger(res.code) ? res.code : 0x7f });
            }
          },
        };
        source.client.pending.set(requestId, item);
        source.client.queue.push(item);
      });
    }

    if (source.kind === 'connect-peer') {
      const host = getConnectHost();
      if (!host) return { ok: false, code: 0x7f };
      try {
        const reply = await host.request(source.routeId || source.id, 'POST', '/teharness/v1/passkey/ctap', {
          body: {
            ident: identBuf.toString('hex'),
            cborBase64: payloadBuf.toString('base64'),
            program,
            host: targetName || targetId,
            targetId,
          },
        });
        const parsed = JSON.parse(Buffer.from(reply.body || []).toString('utf8') || '{}');
        if (reply.status === 200 && parsed.ok && parsed.dataBase64) {
          return { ok: true, data: Buffer.from(parsed.dataBase64, 'base64') };
        }
        return { ok: false, code: Number.isInteger(parsed.code) ? parsed.code : 0x7f };
      } catch {
        return { ok: false, code: 0x7f };
      }
    }

    if (source.kind === 'ssh-source' && source.ssh?.child) {
      const ssh = source.ssh;
      ssh.seq = (ssh.seq + 1) >>> 0;
      const srcIdent = Buffer.allocUnsafe(4);
      srcIdent.writeUInt32BE(ssh.seq, 0);
      const identHex = srcIdent.toString('hex');
      return await new Promise((resolve) => {
        const timer = setTimeout(() => {
          ssh.pending.delete(identHex);
          try { ssh.child?.stdin.write(encodeWireFrame(Buffer.concat([Buffer.from('C'), srcIdent]))); } catch {}
          setTouchState(false);
          resolve({ ok: false, code: 0x2d });
        }, 58_000);
        timer.unref?.();
        ssh.pending.set(identHex, {
          onKeepalive: (status) => {
            if (status === 2) setTouchState(true, `Security key touch requested on ${targetName || targetId}`);
            onKeepalive?.(status);
          },
          resolve: (res) => {
            clearTimeout(timer);
            setTouchState(false);
            if (res.ok && res.data) resolve({ ok: true, data: res.data });
            else resolve({ ok: false, code: Number.isInteger(res.code) ? res.code : 0x7f });
          },
        });
        try {
          ssh.child.stdin.write(encodeWireFrame(Buffer.concat([Buffer.from('Q'), srcIdent, payloadBuf])));
          const noteObj = {};
          if (program) noteObj.program = program;
          if (targetName || targetId) noteObj.host = String(targetName || targetId).slice(0, 32);
          if (Object.keys(noteObj).length) {
            const noteBuf = Buffer.from(JSON.stringify(noteObj), 'utf8');
            if (noteBuf.length <= 200) {
              ssh.child.stdin.write(encodeWireFrame(Buffer.concat([Buffer.from('N'), srcIdent, noteBuf])));
            }
          }
        } catch {
          clearTimeout(timer);
          ssh.pending.delete(identHex);
          resolve({ ok: false, code: 0x7f });
        }
      });
    }

    return { ok: false, code: 0x7f };
  }

  function writeLocalDisabledMarker(disabled) {
    if (!hasSavedConfig) return;
    const statusPath = passkeyRelayStatusPath(env);
    try {
      const ext = !disabled && isExternalRelayAllowed() ? detectExternalLocalFidoRelay(env) : null;
      const payload = disabled
        ? {
            enabled: false,
            disabledByUser: true,
            connected: false,
            mode: 'disabled',
            device: null,
            operation_pending: false,
            completed_operations: 0,
            updated: process.uptime(),
            updatedEpochMs: Date.now(),
          }
        : {
            enabled: true,
            disabledByUser: false,
            connected: Boolean(ext),
            mode: ext ? 'external' : 'idle',
            device: ext ? ext.name : 'teharness-passkey-relay',
            operation_pending: Boolean(ext?.operationPending),
            completed_operations: Number.isInteger(ext?.completedOperations) ? ext.completedOperations : 0,
            updated: process.uptime(),
            updatedEpochMs: Date.now(),
          };
      fs.mkdirSync(path.dirname(statusPath), { recursive: true, mode: 0o700 });
      const tmpPath = `${statusPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(payload) + '\n', { mode: 0o600 });
      fs.renameSync(tmpPath, statusPath);
    } catch {
      // best effort
    }
  }

  function writeRemoteDisabledMarker(sshTarget, disabled) {
    const v = validateSshTarget(sshTarget);
    if (!v.ok) return;
    const flag = disabled ? '--write-disabled' : '--clear-disabled';
    const cmd = buildRemotePasskeyPythonCommand([flag], { pythonBin });
    try {
      const child = spawnImpl(sshCommand, sshArgv(v.target, cmd), {
        env: scrubEnvForSubscriptionCli(env),
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      });
      child.on('error', () => {});
    } catch {
      // best effort
    }
  }

  function stopTargetRunner(compId, { markDisabled = false } = {}) {
    const runner = targetRunners.get(compId);
    if (!runner) {
      if (markDisabled && compId === 'local') writeLocalDisabledMarker(true);
      return;
    }
    targetRunners.delete(compId);
    clearInterval(runner.hbTimer);
    clearTimeout(runner.restartTimer);
    clearTimeout(runner.pumpTimer);
    runner.stopped = true;
    if (runner.child) {
      try { runner.child.stdin.end(); } catch {}
      try { runner.child.kill('SIGTERM'); } catch {}
    }
    if (runner.connectPairId && runner.sessionId) {
      const host = getConnectHost();
      if (host) {
        void host.request(runner.connectPairId, 'POST', '/teharness/v1/passkey/target/stop', {
          body: { sessionId: runner.sessionId },
        }).catch(() => {});
      }
    }
    if (markDisabled) {
      if (compId === 'local') writeLocalDisabledMarker(true);
      else if (runner.sshTarget) writeRemoteDisabledMarker(runner.sshTarget, true);
    }
  }

  function processTargetFrame(runner, frame, getSource, sendFrame) {
    const tag = frame[0];
    if (tag === 0x4e && frame.length >= 6) { // 'N' requester note
      const identHex = frame.subarray(1, 5).toString('hex');
      try {
        const parsed = JSON.parse(frame.subarray(5).toString('utf8'));
        if (parsed && typeof parsed.program === 'string') rememberRequesterNote(runner.requesterNotes, identHex, parsed.program);
      } catch {}
      return;
    }
    if (tag === 0x43 && frame.length === 5) { // 'C' cancel
      const identBuf = Buffer.from(frame.subarray(1, 5));
      const identHex = identBuf.toString('hex');
      runner.requesterNotes.delete(identHex);
      const curSrc = getSource();
      if (curSrc?.kind === 'view-bridge' && curSrc.client) {
        for (const item of curSrc.client.pending.values()) {
          if (item.identHex === identHex) {
            item.cancelled = true;
            curSrc.client.cancelledIds.add(item.requestId);
          }
        }
      } else if (curSrc?.kind === 'connect-peer') {
        const host = getConnectHost();
        if (host) {
          void host.request(curSrc.routeId || curSrc.id, 'POST', '/teharness/v1/passkey/cancel', {
            body: { ident: identHex },
          }).catch(() => {});
        }
      }
      return;
    }
    if (tag !== 0x51 || frame.length < 6) return; // 'Q' CTAP query
    const identBuf = Buffer.from(frame.subarray(1, 5));
    const identHex = identBuf.toString('hex');
    const payloadBuf = Buffer.from(frame.subarray(5));
    void (async () => {
      // Brief yield so an immediately following requester note can be associated with this operation.
      await new Promise((resolve) => setTimeout(resolve, 15));
      if (runner.stopped) return;
      const program = runner.requesterNotes.get(identHex) || '';
      const reply = await forwardCtapToSource(
        getSource(),
        { identBuf, payloadBuf, program, targetId: runner.id, targetName: runner.name },
        (kaStatus) => sendFrame(Buffer.concat([Buffer.from('K'), identBuf, Buffer.from([kaStatus & 0xff])]))
      );
      runner.requesterNotes.delete(identHex);
      if (runner.stopped) return;
      if (reply.ok && reply.data) {
        sendFrame(Buffer.concat([Buffer.from('D'), identBuf, reply.data]));
      } else {
        sendFrame(Buffer.concat([Buffer.from('E'), identBuf, Buffer.from([reply.code ?? 0x7f])]));
      }
    })();
  }

  function startTargetRunner({ id, name, isLocal, sshTarget, connectPairId = null, getSource }) {
    if (targetRunners.has(id)) {
      const cur = targetRunners.get(id);
      if (cur.sshTarget === (sshTarget || null) && cur.connectPairId === (connectPairId || null)) return cur;
      stopTargetRunner(id);
    }
    const runner = {
      id,
      name: cleanLabel(name, id),
      isLocal,
      sshTarget: sshTarget || null,
      connectPairId: connectPairId || null,
      mode: 'starting',
      connected: false,
      child: null,
      hbTimer: null,
      restartTimer: null,
      pumpTimer: null,
      sessionId: connectPairId ? crypto.randomBytes(12).toString('hex') : null,
      connectOutgoing: [],
      remoteStarted: false,
      lastHeartbeatAt: 0,
      stopped: false,
      requesterNotes: new Map(),
    };
    targetRunners.set(id, runner);

    const launch = () => {
      if (stopped || targetRunners.get(id) !== runner) return;
      if (connectPairId) {
        const schedulePump = (delayMs) => {
          clearTimeout(runner.pumpTimer);
          if (runner.stopped || stopped || targetRunners.get(id) !== runner) return;
          runner.pumpTimer = setTimeout(pumpConnect, delayMs);
          runner.pumpTimer.unref?.();
        };
        const sendConnectFrame = (frame) => {
          if (runner.connectOutgoing.length >= 64) runner.connectOutgoing.shift();
          runner.connectOutgoing.push(Buffer.from(frame));
        };
        const pumpConnect = async () => {
          if (runner.stopped || stopped || targetRunners.get(id) !== runner) return;
          const host = getConnectHost();
          if (!host) {
            runner.mode = 'connect_offline';
            runner.connected = false;
            runner.remoteStarted = false;
            maybeNotifyChange();
            schedulePump(1500);
            return;
          }
          try {
            if (!runner.remoteStarted) {
              const src = getSource();
              const started = await host.request(connectPairId, 'POST', '/teharness/v1/passkey/target/start', {
                body: {
                  sessionId: runner.sessionId,
                  hostLabel: runner.name,
                  sourceLabel: src?.name || 'view-computer',
                },
              });
              const startBody = JSON.parse(Buffer.from(started.body || []).toString('utf8') || '{}');
              if (started.status !== 200 || startBody.ok !== true || startBody.active !== true) {
                runner.mode = startBody.error || 'connect_target_unavailable';
                runner.connected = false;
                maybeNotifyChange();
                schedulePump(started.status === 409 ? 3000 : 10_000);
                return;
              }
              runner.remoteStarted = true;
              runner.mode = 'connect';
            }
            const now = Date.now();
            const src = getSource();
            const present = Boolean(config.enabled && src?.keyPresent);
            if ((now - runner.lastHeartbeatAt) >= 1500) {
              sendConnectFrame(Buffer.from([0x48, present ? 1 : 0]));
              runner.lastHeartbeatAt = now;
            }
            const outbound = runner.connectOutgoing.splice(0, 64).map((frame) => frame.toString('base64'));
            const exchanged = await host.request(connectPairId, 'POST', '/teharness/v1/passkey/target/exchange', {
              body: { sessionId: runner.sessionId, frames: outbound, waitMs: 500 },
            });
            const exchangeBody = JSON.parse(Buffer.from(exchanged.body || []).toString('utf8') || '{}');
            if (exchanged.status !== 200 || exchangeBody.ok !== true || exchangeBody.active !== true) {
              runner.remoteStarted = false;
              runner.mode = exchangeBody.error || 'connect_target_offline';
              runner.connected = false;
              maybeNotifyChange();
              schedulePump(1500);
              return;
            }
            for (const raw of Array.isArray(exchangeBody.frames) ? exchangeBody.frames : []) {
              let frame;
              try { frame = Buffer.from(String(raw), 'base64'); } catch { continue; }
              if (frame.length < 1 || frame.length > MAX_WIRE_FRAME_BYTES) continue;
              processTargetFrame(runner, frame, getSource, sendConnectFrame);
            }
            runner.mode = 'connect';
            runner.connected = present;
            maybeNotifyChange();
            schedulePump(50);
          } catch {
            runner.remoteStarted = false;
            runner.mode = 'connect_offline';
            runner.connected = false;
            maybeNotifyChange();
            schedulePump(1500);
          }
        };
        runner.mode = 'connect_starting';
        void pumpConnect();
        return;
      }
      if (isLocal && isExternalRelayAllowed()) {
        const ext = detectExternalLocalFidoRelay(env);
        if (ext) {
          runner.sawExternalRelay = true;
          runner.mode = 'external';
          runner.connected = true;
          lastExternalRelayKey = `1:${ext.name}:${ext.operationPending ? 1 : 0}:${ext.completedOperations}`;
          writeLocalDisabledMarker(false);
          maybeNotifyChange();
          runner.restartTimer = setTimeout(launch, extPollMs);
          runner.restartTimer.unref?.();
          return;
        }
        const hadExternal = runner.mode === 'external' || runner.sawExternalRelay === true;
        if (hadExternal) {
          runner.mode = 'idle';
          runner.connected = false;
          lastExternalRelayKey = '0';
          writeLocalDisabledMarker(false);
          maybeNotifyChange();
          const curSrc = getSource();
          if (!curSrc?.keyPresent) {
            runner.restartTimer = setTimeout(launch, extPollMs);
            runner.restartTimer.unref?.();
            return;
          }
        }
      }
      if (isLocal && env?.TEHARNESS_PASSKEY_MOCK_TARGET !== '1') {
        try {
          fs.accessSync('/dev/uhid', fs.constants.R_OK | fs.constants.W_OK);
        } catch {
          runner.mode = 'uhid_unavailable';
          runner.connected = false;
          writeLocalDisabledMarker(false);
          maybeNotifyChange();
          if (isExternalRelayAllowed()) {
            runner.restartTimer = setTimeout(launch, extPollMs);
            runner.restartTimer.unref?.();
          }
          return;
        }
      }
      const src = getSource();
      const srcLabel = src?.name || 'view-computer';
      let child;
      try {
        if (isLocal) {
          if (env?.TEHARNESS_PASSKEY_MOCK_TARGET === '1') {
            runner.mode = 'managed';
            runner.connected = Boolean(src?.keyPresent);
            writeLocalDisabledMarker(false);
            maybeNotifyChange();
            return;
          }
          child = spawnImpl(pythonBin, [
            '-I', '-B', PASSKEY_CTAPHID_SCRIPT_PATH,
            '--uhid-stdio',
            '--host-label', runner.name,
            '--source-label', srcLabel,
            '--status-path', passkeyRelayStatusPath(env),
          ], {
            env,
            shell: false,
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'ignore'],
          });
        } else {
          const v = validateSshTarget(sshTarget);
          if (!v.ok) {
            runner.mode = 'invalid_ssh';
            runner.connected = false;
            return;
          }
          const remoteCmd = buildRemotePasskeyPythonCommand([
            '--uhid-stdio',
            '--host-label', runner.name,
            '--source-label', srcLabel,
          ], { pythonBin });
          child = spawnImpl(sshCommand, sshArgv(v.target, remoteCmd), {
            env: scrubEnvForSubscriptionCli(env),
            shell: false,
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'ignore'],
          });
        }
      } catch {
        runner.mode = 'error';
        runner.connected = false;
        maybeNotifyChange();
        return;
      }

      runner.child = child;
      child.stdin?.on('error', () => {});
      runner.mode = 'managed';
      const sendHeartbeat = () => {
        if (!runner.child) return;
        const curSrc = getSource();
        const present = Boolean(config.enabled && curSrc?.keyPresent);
        runner.connected = present;
        try {
          runner.child.stdin.write(encodeWireFrame(Buffer.from([0x48, present ? 1 : 0])));
        } catch {
          // handled on close
        }
      };
      sendHeartbeat();
      clearInterval(runner.hbTimer);
      runner.hbTimer = setInterval(sendHeartbeat, 2000);
      runner.hbTimer.unref?.();

      const onFrame = createWireFrameReader((frame) => {
        const tag = frame[0];
        if (tag === 0x4e && frame.length >= 6) { // 'N' requester note
          const identHex = frame.subarray(1, 5).toString('hex');
          try {
            const parsed = JSON.parse(frame.subarray(5).toString('utf8'));
            if (parsed && typeof parsed.program === 'string') {
              rememberRequesterNote(runner.requesterNotes, identHex, parsed.program);
            }
          } catch {}
          return;
        }
        if (tag === 0x43 && frame.length === 5) { // 'C' cancel
          const identHex = frame.subarray(1, 5).toString('hex');
          runner.requesterNotes.delete(identHex);
          const curSrc = getSource();
          if (curSrc?.kind === 'view-bridge' && curSrc.client) {
            for (const item of curSrc.client.pending.values()) {
              if (item.identHex === identHex) {
                item.cancelled = true;
                curSrc.client.cancelledIds.add(item.requestId);
              }
            }
          }
          return;
        }
        if (tag === 0x51 && frame.length >= 6) { // 'Q' CTAP query
          const identBuf = Buffer.from(frame.subarray(1, 5));
          const identHex = identBuf.toString('hex');
          const payloadBuf = Buffer.from(frame.subarray(5));
          const curSrc = getSource();
          void (async () => {
            // Brief 15ms yield so asynchronous 'N' requester note can arrive if emitted right after 'Q'
            await new Promise((r) => setTimeout(r, 15));
            const program = runner.requesterNotes.get(identHex) || '';
            const reply = await forwardCtapToSource(
              curSrc,
              { identBuf, payloadBuf, program, targetId: runner.id, targetName: runner.name },
              (kaStatus) => {
                try {
                  runner.child?.stdin.write(encodeWireFrame(Buffer.concat([Buffer.from('K'), identBuf, Buffer.from([kaStatus & 0xff])])));
                } catch {}
              }
            );
            runner.requesterNotes.delete(identHex);
            if (!runner.child) return;
            try {
              if (reply.ok && reply.data) {
                runner.child.stdin.write(encodeWireFrame(Buffer.concat([Buffer.from('D'), identBuf, reply.data])));
              } else {
                runner.child.stdin.write(encodeWireFrame(Buffer.concat([Buffer.from('E'), identBuf, Buffer.from([reply.code ?? 0x7f])])));
              }
            } catch {}
          })();
        }
      });

      child.stdout.on('data', onFrame);
      child.on('error', () => {});
      child.on('close', () => {
        clearInterval(runner.hbTimer);
        if (runner.child === child) runner.child = null;
        runner.connected = false;
        maybeNotifyChange();
        if (!stopped && targetRunners.get(id) === runner && config.enabled) {
          runner.restartTimer = setTimeout(launch, 4000);
          runner.restartTimer.unref?.();
        }
      });
      maybeNotifyChange();
    };

    launch();
    return runner;
  }

  function syncTargetHeartbeats() {
    const computers = getComputers() || [];
    const src = resolveActiveSourceSync(computers, lastKnownConnectPeers);
    for (const runner of targetRunners.values()) {
      if (runner.mode === 'external') {
        const ext = detectExternalLocalFidoRelay(env);
        const nowConnected = Boolean(config.enabled && ext);
        const changed = runner.connected !== nowConnected;
        runner.connected = nowConnected;
        if (config.enabled) {
          if (!ext) runner.mode = 'idle';
          lastExternalRelayKey = ext
            ? `1:${ext.name}:${ext.operationPending ? 1 : 0}:${ext.completedOperations}`
            : '0';
          writeLocalDisabledMarker(false);
        }
        if (changed) maybeNotifyChange();
      } else if (env?.TEHARNESS_PASSKEY_MOCK_TARGET === '1' && runner.isLocal) {
        runner.connected = Boolean(config.enabled && src?.keyPresent);
      } else if (runner.child) {
        const present = Boolean(config.enabled && src?.keyPresent);
        runner.connected = present;
        try {
          runner.child.stdin.write(encodeWireFrame(Buffer.from([0x48, present ? 1 : 0])));
        } catch {}
      }
    }
  }

  let lastKnownConnectPeers = [];
  async function reconcile({ refreshConnect = false } = {}) {
    if (stopped) return;
    if (refreshConnect) {
      try {
        lastKnownConnectPeers = await getConnectDevices();
      } catch {
        // retain previous
      }
    }
    const computers = getComputers() || [];
    migrateConfiguredComputerIds(computers, lastKnownConnectPeers);
    if (!config.enabled) {
      stopSshSource();
      for (const id of [...targetRunners.keys()]) {
        stopTargetRunner(id, { markDisabled: hasSavedConfig });
      }
      if (hasSavedConfig && !targetRunners.has('local')) {
        writeLocalDisabledMarker(true);
      }
      maybeNotifyChange();
      return;
    }

    const activeSource = resolveActiveSourceSync(computers, lastKnownConnectPeers);
    const wantedTargets = new Set(resolveEffectiveTargetComputerIds(computers, lastKnownConnectPeers, false));
    if (activeSource?.id) wantedTargets.delete(activeSource.id);
    const inventory = currentComputerInventory(computers, lastKnownConnectPeers);

    for (const existingId of [...targetRunners.keys()]) {
      if (!wantedTargets.has(existingId)) {
        stopTargetRunner(existingId, { markDisabled: true });
      }
    }
    if (!wantedTargets.has('local') && hasSavedConfig) {
      writeLocalDisabledMarker(true);
    }

    for (const targetId of wantedTargets) {
      if (targetId === 'local') {
        startTargetRunner({
          id: 'local',
          name: getLocalComputerName(),
          isLocal: true,
          sshTarget: null,
          getSource: () => resolveActiveSourceSync(getComputers() || [], lastKnownConnectPeers),
        });
        continue;
      }
      const device = inventory.devices.find((item) => item.id === targetId);
      if (device?.connectPairId && device.canBeTarget) {
        startTargetRunner({
          id: device.id,
          name: device.name,
          isLocal: false,
          sshTarget: null,
          connectPairId: device.connectPairId,
          getSource: () => resolveActiveSourceSync(getComputers() || [], lastKnownConnectPeers),
        });
        continue;
      }
      if (device?._ssh?.sshTarget && !device.connectPairId) {
        startTargetRunner({
          id: device.id,
          name: device.name,
          isLocal: false,
          sshTarget: device._ssh.sshTarget,
          getSource: () => resolveActiveSourceSync(getComputers() || [], lastKnownConnectPeers),
        });
      }
    }
    syncTargetHeartbeats();
    maybeNotifyChange();
  }

  const extRelayCache = { atMs: 0, dir: '', dirMtimeMs: -1, filePath: null, fileMtimeMs: -1, value: null };
  function getCachedExternalLocalFidoRelay() {
    if (env?.TEHARNESS_IGNORE_EXTERNAL_RELAY === '1') return null;
    const dir = resolveRuntimeDir(env);
    const nowMs = Date.now();
    let dirMtimeMs = -1;
    try {
      dirMtimeMs = fs.statSync(dir).mtimeMs;
    } catch {
      extRelayCache.atMs = nowMs;
      extRelayCache.dir = dir;
      extRelayCache.dirMtimeMs = -1;
      extRelayCache.filePath = null;
      extRelayCache.fileMtimeMs = -1;
      extRelayCache.value = null;
      return null;
    }
    if (extRelayCache.dir === dir && extRelayCache.dirMtimeMs === dirMtimeMs && (nowMs - extRelayCache.atMs) < 1000) {
      if (!extRelayCache.filePath) return null;
      try {
        const st = fs.lstatSync(extRelayCache.filePath);
        if (st.isFile() && !st.isSymbolicLink() && st.mtimeMs === extRelayCache.fileMtimeMs && (nowMs - st.mtimeMs) <= 30_000) {
          return extRelayCache.value;
        }
      } catch { /* fall through to rescan */ }
    }
    const detected = detectExternalLocalFidoRelay(env);
    let fileMtimeMs = -1;
    if (detected?.file) {
      try { fileMtimeMs = fs.lstatSync(detected.file).mtimeMs; } catch { fileMtimeMs = -1; }
    }
    extRelayCache.atMs = nowMs;
    extRelayCache.dir = dir;
    extRelayCache.dirMtimeMs = dirMtimeMs;
    extRelayCache.filePath = detected?.file || null;
    extRelayCache.fileMtimeMs = fileMtimeMs;
    extRelayCache.value = detected;
    return detected;
  }

  function getPublicState(computersOverride = null) {
    const computers = Array.isArray(computersOverride) ? computersOverride : (getComputers() || []);
    const extAllowed = isExternalRelayAllowed();
    const extLocal = extAllowed ? getCachedExternalLocalFidoRelay() : null;
    const implicitExternal = !hasSavedConfig && Boolean(extLocal);
    const effectiveEnabled = config.enabled || implicitExternal;
    const activeSource = effectiveEnabled ? resolveActiveSourceSync(computers, lastKnownConnectPeers) : null;
    const activeTargets = [];
    for (const [id, r] of targetRunners.entries()) {
      if (r.connected) activeTargets.push(id);
    }
    const effectiveTargets = resolveEffectiveTargetComputerIds(computers, lastKnownConnectPeers, implicitExternal);
    if ((implicitExternal || (effectiveEnabled && extLocal && effectiveTargets.includes('local'))) && !activeTargets.includes('local')) {
      activeTargets.push('local');
    }
    const localTouch = extAllowed ? readLocalTouchCueState(env) : { touchRequired: false, touchLine: null };
    const touchRequired = Boolean(
      (activeTouch.touchRequired && (Date.now() - activeTouch.atMs) < 15_000) || localTouch.touchRequired
    );
    const touchLine = touchRequired ? (activeTouch.touchLine || localTouch.touchLine) : null;
    const connected = Boolean(
      effectiveEnabled && (activeTargets.length > 0 || (activeSource?.keyPresent && effectiveTargets.length > 0))
    );
    return {
      enabled: effectiveEnabled,
      configured: hasSavedConfig,
      scopeMode: config.scopeMode || 'computers',
      sourceComputerId: config.sourceComputerId || 'auto',
      targetComputerIds: implicitExternal && !hasSavedConfig ? ['local'] : [...config.targetComputerIds],
      targetWorkspaceIds: [...(config.targetWorkspaceIds || [])],
      effectiveTargetComputerIds: effectiveTargets,
      connected,
      sourceName: activeSource?.name || (extLocal && effectiveEnabled ? 'External FIDO relay' : null),
      activeTargets,
      touchRequired,
      touchLine,
    };
  }

  async function getDetailedStatus({ refreshConnect = true } = {}) {
    if (refreshConnect) {
      try {
        lastKnownConnectPeers = await getConnectDevices();
      } catch {}
    }
    const computers = getComputers() || [];
    migrateConfiguredComputerIds(computers, lastKnownConnectPeers);
    const pub = getPublicState();
    const activeSource = pub.enabled ? resolveActiveSourceSync(computers, lastKnownConnectPeers) : null;
    const extLocal = isExternalRelayAllowed() ? detectExternalLocalFidoRelay(env) : null;
    const inventory = currentComputerInventory(computers, lastKnownConnectPeers);
    const directTargetSet = new Set(pub.targetComputerIds.map((id) => resolvePasskeyComputerId(id, inventory)));
    const effectiveTargetSet = new Set(pub.effectiveTargetComputerIds || pub.targetComputerIds);
    const devices = inventory.devices.map((d) => {
      const runner = targetRunners.get(d.id);
      const isSource = Boolean(activeSource && activeSource.id === d.id);
      const targetEnabled = !isSource && (pub.scopeMode === 'workspaces' ? effectiveTargetSet.has(d.id) : directTargetSet.has(d.id));
      const effectiveTargetEnabled = !isSource && effectiveTargetSet.has(d.id);
      const relayConnected = isSource
        ? Boolean(activeSource.keyPresent)
        : Boolean(runner?.connected || (d.id === 'local' && pub.enabled && effectiveTargetEnabled && extLocal));
      return {
        id: d.id,
        name: d.name,
        local: d.local,
        transport: d.transport,
        status: d.status,
        platform: d.platform,
        allowWorkers: d.allowWorkers,
        connectPairId: d.connectPairId,
        sshTarget: d.sshTarget,
        passkeyShare: d.passkeyShare,
        passkeyTarget: d.passkeyTarget,
        canBeSource: d.canBeSource,
        canBeTarget: d.canBeTarget,
        targetUnavailableReason: d.targetUnavailableReason,
        isSource,
        targetEnabled,
        effectiveTargetEnabled,
        enabledViaWorkspace: !isSource && effectiveTargetEnabled && !directTargetSet.has(d.id),
        relayConnected,
        relayMode: runner?.mode || (d.id === 'local' && extLocal && pub.enabled && effectiveTargetEnabled ? 'external' : 'idle'),
      };
    });

    const targetWsSet = new Set(pub.targetWorkspaceIds || []);
    const workspaces = (getWorkspaces() || []).filter((w) => w && w.id).map((ws) => {
      const policy = normalizeWorkspacePasskeyPolicy(ws.passkeySharing);
      const attached = extractWorkspaceMembers(ws, computers, lastKnownConnectPeers, { includeViewers: true });
      const attachedIds = attached.map((member) => member.computerId);
      const attachedNames = attached.map((member) =>
        devices.find((device) => device.id === member.computerId)?.name || 'Connected computer'
      );
      const targetEnabled = policy === 'on' || (policy !== 'off' && targetWsSet.has(ws.id));
      const effectiveAllowed = isWorkspacePasskeyAllowed(ws.id);
      return {
        id: ws.id,
        name: ws.name || ws.id,
        policy,
        targetEnabled,
        effectiveAllowed,
        attachedComputerIds: attachedIds,
        attachedComputerNames: attachedNames,
      };
    });

    const rows = [];
    for (const ws of (getWorkspaces() || []).filter((item) => item && item.id)) {
      const wsState = workspaces.find((item) => item.id === ws.id);
      const members = extractWorkspaceMembers(ws, computers, lastKnownConnectPeers, { includeViewers: true });
      for (const member of members) {
        const device = devices.find((item) => item.id === member.computerId);
        if (!device) continue;
        const role = member.allowWorkers && device.allowWorkers !== false ? 'Work' : 'Viewer';
        const suffix = device.isSource ? ' · key source' : '';
        rows.push({
          rowId: `${ws.id}:${device.id}`,
          id: device.id,
          computerId: device.id,
          workspaceId: ws.id,
          workspaceName: ws.name || ws.id,
          name: device.name,
          role,
          transport: device.transport,
          label: `${device.name} · ${ws.name || ws.id} · ${role} · ${device.transport}${suffix}`,
          policy: wsState?.policy || 'inherit',
          workspaceTargetEnabled: Boolean(wsState?.targetEnabled),
          workspaceEffectiveAllowed: Boolean(wsState?.effectiveAllowed),
          isSource: device.isSource,
          targetEnabled: device.targetEnabled,
          effectiveTargetEnabled: device.effectiveTargetEnabled,
          enabledViaWorkspace: device.enabledViaWorkspace,
          relayConnected: device.relayConnected,
          relayMode: device.relayMode,
          canBeSource: device.canBeSource,
          canBeTarget: device.canBeTarget,
          status: device.status,
          targetUnavailableReason: device.targetUnavailableReason,
        });
      }
    }

    return {
      ...pub,
      resolvedSource: activeSource
        ? {
            id: activeSource.id,
            name: activeSource.name,
            kind: activeSource.kind,
            keyPresent: Boolean(activeSource.keyPresent),
            deviceName: activeSource.deviceName || null,
          }
        : null,
      externalRelayDetected: Boolean(extLocal),
      devices,
      workspaces,
      rows,
    };
  }

  async function applyMutation(body = {}) {
    const action = String(body.action || 'configure').trim().toLowerCase();
    const curPublic = getPublicState();
    let nextEnabled = hasSavedConfig ? config.enabled : curPublic.enabled;
    let nextScopeMode = config.scopeMode || 'computers';
    let nextSource = config.sourceComputerId || 'auto';
    let nextTargets = hasSavedConfig ? [...config.targetComputerIds] : [...curPublic.targetComputerIds];
    let nextWorkspaces = [...(config.targetWorkspaceIds || [])];
    const normalizeComputerTargetId = (raw) => {
      const cleaned = cleanId(String(raw || ''));
      return cleaned ? canonicalComputerId(cleaned) : '';
    };

    const resolveWorkspaceTargetId = (rawWs) => {
      const q = String(rawWs || '').trim();
      if (!q) return '';
      const wsList = getWorkspaces() || [];
      const exact = wsList.find((w) => w && (w.id === q || normKey(w.name) === normKey(q)));
      return exact ? exact.id : cleanId(q, 120);
    };

    if (action === 'set-enabled' || action === 'toggle-enabled') {
      nextEnabled = typeof body.enabled === 'boolean' ? body.enabled : !nextEnabled;
    } else if (action === 'set-scope-mode' || action === 'toggle-scope-mode') {
      nextScopeMode = body.scopeMode ? normalizeScopeMode(body.scopeMode) : (nextScopeMode === 'computers' ? 'workspaces' : 'computers');
    } else if (action === 'set-source') {
      const src = body.sourceComputerId === 'auto' ? 'auto' : normalizeComputerTargetId(body.sourceComputerId);
      if (!src) return { ok: false, status: 400, error: 'invalid_source', message: 'Invalid source computer id.' };
      nextSource = src;
    } else if (action === 'toggle-target' || action === 'set-target') {
      const cid = normalizeComputerTargetId(body.computerId || body.id || '');
      if (!cid) return { ok: false, status: 400, error: 'computer_id_required', message: 'Computer id is required.' };
      const currentlyOn = nextTargets.includes(cid);
      const wantOn = typeof body.enabled === 'boolean' ? body.enabled : !currentlyOn;
      if (wantOn && !currentlyOn) nextTargets.push(cid);
      else if (!wantOn) nextTargets = nextTargets.filter((x) => x !== cid);
    } else if (action === 'set-targets') {
      if (!Array.isArray(body.targetComputerIds)) {
        return { ok: false, status: 400, error: 'invalid_targets', message: 'targetComputerIds must be an array.' };
      }
      nextTargets = body.targetComputerIds.map((x) => normalizeComputerTargetId(x)).filter(Boolean);
    } else if (action === 'toggle-workspace' || action === 'set-workspace') {
      const wid = resolveWorkspaceTargetId(body.workspaceId || body.id || '');
      if (!wid) return { ok: false, status: 400, error: 'workspace_id_required', message: 'Workspace id is required.' };
      const currentlyOn = nextWorkspaces.includes(wid);
      const wantOn = typeof body.enabled === 'boolean' ? body.enabled : !currentlyOn;
      if (wantOn && !currentlyOn) nextWorkspaces.push(wid);
      else if (!wantOn) nextWorkspaces = nextWorkspaces.filter((x) => x !== wid);
    } else if (action === 'set-workspaces') {
      if (!Array.isArray(body.targetWorkspaceIds)) {
        return { ok: false, status: 400, error: 'invalid_workspaces', message: 'targetWorkspaceIds must be an array.' };
      }
      nextWorkspaces = body.targetWorkspaceIds.map((x) => resolveWorkspaceTargetId(x)).filter(Boolean);
    } else if (action === 'configure') {
      if (typeof body.enabled === 'boolean') nextEnabled = body.enabled;
      if (body.scopeMode !== undefined) nextScopeMode = normalizeScopeMode(body.scopeMode);
      if (typeof body.sourceComputerId === 'string') {
        nextSource = body.sourceComputerId === 'auto' ? 'auto' : (normalizeComputerTargetId(body.sourceComputerId) || 'auto');
      }
      if (Array.isArray(body.targetComputerIds)) {
        nextTargets = body.targetComputerIds.map((x) => normalizeComputerTargetId(x)).filter(Boolean);
      }
      if (Array.isArray(body.targetWorkspaceIds)) {
        nextWorkspaces = body.targetWorkspaceIds.map((x) => resolveWorkspaceTargetId(x)).filter(Boolean);
      }
    } else {
      return { ok: false, status: 400, error: 'invalid_passkey_action', message: `Unknown passkey action "${action}".` };
    }

    const matchedView = nextSource.startsWith('view-')
      ? activeViewClients().find((v) => v.clientId === nextSource)
      : null;
    const nextSourceName = nextSource === 'auto'
      ? null
      : (matchedView?.clientName || (nextSource === config.sourceComputerId ? config.sourceComputerName : null));
    save({
      enabled: nextEnabled,
      scopeMode: nextScopeMode,
      sourceComputerId: nextSource,
      sourceComputerName: nextSourceName,
      targetComputerIds: nextTargets,
      targetWorkspaceIds: nextWorkspaces,
    });
    await reconcile({ refreshConnect: true });
    return {
      ok: true,
      action,
      passkeySharing: await getDetailedStatus({ refreshConnect: false }),
    };
  }

  // Loopback View-Client Push Bridge HTTP handlers
  function handleBridgeHeartbeat(body = {}) {
    const clientId = cleanId(body.clientId || '');
    if (!clientId) return { ok: false, status: 400, error: 'client_id_required' };
    if (body.enabled === false) {
      const prev = viewClients.get(clientId);
      if (prev) {
        for (const p of prev.pending.values()) p.resolve({ ok: false, kind: 'unavailable', code: 0x7f });
        viewClients.delete(clientId);
        void reconcile();
      }
      return { ok: true, registered: false };
    }
    let entry = viewClients.get(clientId);
    if (!entry) {
      entry = {
        clientId,
        clientName: cleanLabel(body.clientName, 'View Computer'),
        stableComputerId: cleanId(body.stableComputerId || ''),
        stableDeviceId: cleanId(body.stableDeviceId || ''),
        stableComputerName: cleanLabel(body.stableComputerName, ''),
        enabled: true,
        keyPresent: Boolean(body.keyPresent),
        deviceName: typeof body.deviceName === 'string' ? body.deviceName.slice(0, 80) : null,
        allowedTargets: Array.isArray(body.allowedTargets)
          ? body.allowedTargets.map((t) => cleanId(String(t))).filter(Boolean)
          : [],
        updatedAtMs: Date.now(),
        queue: [],
        pending: new Map(),
        cancelledIds: new Set(),
      };
      viewClients.set(clientId, entry);
    } else {
      entry.clientName = cleanLabel(body.clientName, entry.clientName);
      entry.stableComputerId = cleanId(body.stableComputerId || entry.stableComputerId || '');
      entry.stableDeviceId = cleanId(body.stableDeviceId || entry.stableDeviceId || '');
      entry.stableComputerName = cleanLabel(body.stableComputerName, entry.stableComputerName || '');
      entry.enabled = true;
      entry.keyPresent = Boolean(body.keyPresent);
      entry.deviceName = typeof body.deviceName === 'string' ? body.deviceName.slice(0, 80) : null;
      if (Array.isArray(body.allowedTargets)) {
        entry.allowedTargets = body.allowedTargets.map((t) => cleanId(String(t))).filter(Boolean);
      }
      entry.updatedAtMs = Date.now();
    }
    void reconcile();
    return {
      ok: true,
      registered: true,
      hubEnabled: config.enabled,
      scopeMode: config.scopeMode || 'computers',
      targetComputerIds: resolveEffectiveTargetComputerIds(getComputers() || [], lastKnownConnectPeers, false),
    };
  }

  function handleBridgePoll(body = {}) {
    const clientId = cleanId(body.clientId || '');
    const entry = viewClients.get(clientId);
    if (!entry) return { ok: false, status: 404, error: 'client_not_registered' };
    entry.updatedAtMs = Date.now();
    const cancelledIds = [...entry.cancelledIds];
    entry.cancelledIds.clear();
    while (entry.queue.length) {
      const next = entry.queue.shift();
      if (!next || next.cancelled || !entry.pending.has(next.requestId)) continue;
      next.dispatched = true;
      return {
        ok: true,
        cancelledIds,
        request: {
          requestId: next.requestId,
          identHex: next.identHex,
          cborBase64: next.cborBase64,
          program: next.program,
          targetComputerId: next.targetComputerId,
          targetName: next.targetName,
        },
      };
    }
    return { ok: true, cancelledIds, request: null };
  }

  function handleBridgeKeepalive(body = {}) {
    const clientId = cleanId(body.clientId || '');
    const requestId = String(body.requestId || '');
    const entry = viewClients.get(clientId);
    if (!entry) return { ok: false, status: 404, error: 'client_not_registered' };
    entry.updatedAtMs = Date.now();
    const item = entry.pending.get(requestId);
    if (item) {
      item.onKeepalive?.(Number(body.status) || 1, typeof body.touchLine === 'string' ? body.touchLine : null);
    }
    return { ok: true };
  }

  function handleBridgeRespond(body = {}) {
    const clientId = cleanId(body.clientId || '');
    const requestId = String(body.requestId || '');
    const entry = viewClients.get(clientId);
    if (!entry) return { ok: false, status: 404, error: 'client_not_registered' };
    entry.updatedAtMs = Date.now();
    const item = entry.pending.get(requestId);
    if (item) {
      entry.pending.delete(requestId);
      item.resolve({
        ok: Boolean(body.ok),
        kind: body.kind || 'ctap_error',
        dataBase64: typeof body.dataBase64 === 'string' ? body.dataBase64 : null,
        code: Number.isInteger(body.code) ? body.code : 0x7f,
      });
    }
    return { ok: true };
  }

  let touchPollTimer = null;
  let lastLocalTouchKey = '';
  function syncExternalLocalRelayMarker() {
    if (stopped || !config.enabled || !isExternalRelayAllowed()) return;
    const localRunner = targetRunners.get('local');
    if (!localRunner || localRunner.mode !== 'external') return;
    const ext = detectExternalLocalFidoRelay(env);
    const key = ext
      ? `1:${ext.name}:${ext.operationPending ? 1 : 0}:${ext.completedOperations}`
      : '0';
    if (key === lastExternalRelayKey) return;
    lastExternalRelayKey = key;
    if (!ext) {
      localRunner.mode = 'idle';
      localRunner.connected = false;
      writeLocalDisabledMarker(false);
      maybeNotifyChange();
      return;
    }
    localRunner.connected = true;
    writeLocalDisabledMarker(false);
  }
  function pollLocalTouchCue() {
    if (stopped || !isExternalRelayAllowed()) return;
    syncExternalLocalRelayMarker();
    const cur = readLocalTouchCueState(env);
    const key = `${cur.touchRequired ? 1 : 0}:${cur.touchLine || ''}`;
    if (key !== lastLocalTouchKey) {
      lastLocalTouchKey = key;
      maybeNotifyChange();
    }
  }

  function start() {
    stopped = false;
    load();
    lastBroadcastKey = JSON.stringify(getPublicState());
    const initTouch = isExternalRelayAllowed() ? readLocalTouchCueState(env) : { touchRequired: false, touchLine: null };
    lastLocalTouchKey = `${initTouch.touchRequired ? 1 : 0}:${initTouch.touchLine || ''}`;
    clearInterval(touchPollTimer);
    touchPollTimer = setInterval(pollLocalTouchCue, 750);
    touchPollTimer.unref?.();
    if (config.enabled) {
      void reconcile({ refreshConnect: true });
    }
  }

  async function stop() {
    stopped = true;
    clearTimeout(reconcileTimer);
    clearInterval(touchPollTimer);
    touchPollTimer = null;
    stopSshSource();
    for (const id of [...targetRunners.keys()]) {
      stopTargetRunner(id, { markDisabled: false });
    }
    for (const vc of viewClients.values()) {
      for (const p of vc.pending.values()) p.resolve({ ok: false, kind: 'unavailable', code: 0x7f });
      vc.pending.clear();
    }
    viewClients.clear();
  }

  load();

  return Object.freeze({
    filePath,
    start,
    stop,
    reload: load,
    reconcile,
    getPublicState,
    getDetailedStatus,
    isWorkspacePasskeyAllowed,
    applyMutation,
    handleBridgeHeartbeat,
    handleBridgePoll,
    handleBridgeKeepalive,
    handleBridgeRespond,
    forwardCtapToSource,
  });
}
