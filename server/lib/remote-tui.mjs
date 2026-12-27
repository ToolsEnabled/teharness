/**
 * remote-tui.mjs — Keep TEHarness TUI 100% local when connected to a remote hub.
 *
 * Typing, cursor movement, keybindings, scrolling, and rendering always stay local
 * on the user's computer (0 ms local keystroke echo). Only backend HTTP/SSE hub
 * traffic crosses SSH (`ssh -N -L` loopback port-forward) or the end-to-end encrypted
 * ToolsEnabled Connect relay (`/teharness/v1/hub/*`).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { normalizeAppUrl } from './app-launcher.mjs';
import { BRIDGE_PREFIX } from './connect-relay.mjs';
import { createComputerCardViewer } from './computer-card-viewer.mjs';
import { isLocalProgramRequest } from './local-request-guard.mjs';
import {
  candidateOperatorTokens, chooseVerifiedOperatorToken, OPERATOR_PROOF_PATH, operatorProof, PROOF_NONCE_PATTERN, saveHubCredential, tokenFingerprint, verifyHubHoldsToken,
} from './operator-auth.mjs';
import { resolveHarnessStateDir } from './state-folder.mjs';
import { isLoopbackAddress } from './worker-delegation.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const REMOTE_HUB_CONFIG_FILE = 'remote-hub.json';
const REMOTE_HUB_CONFIG_VERSION = 1;
const SAFE_SSH_DEST = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,252}$/;

function privateWriteJson(file, value) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  if (process.platform !== 'win32') {
    try { fs.chmodSync(file, 0o600); } catch { /* best-effort */ }
  }
}

export function remoteHubConfigPath(stateDir) {
  return path.join(path.resolve(stateDir), REMOTE_HUB_CONFIG_FILE);
}

/**
 * Parse and validate an SSH target (`host`, `user@host`, `host:2222`, `ssh://user@host:2222`).
 * Rejects option injection (leading `-`), whitespace, and control characters.
 */
export function parseSshTarget(raw) {
  const text = String(raw || '').trim();
  if (!text || /[\s\r\n\0]/.test(text)) {
    throw Object.assign(new Error('SSH host cannot be empty or contain whitespace.'), { code: 'INVALID_SSH_TARGET' });
  }
  let destination = text;
  let sshPort = null;
  if (/^ssh:\/\//i.test(text)) {
    let parsed;
    try { parsed = new URL(text); } catch {
      throw Object.assign(new Error(`Invalid SSH URL: ${text}`), { code: 'INVALID_SSH_TARGET' });
    }
    if (!parsed.hostname || parsed.pathname && parsed.pathname !== '/') {
      throw Object.assign(new Error(`Invalid SSH URL: ${text}`), { code: 'INVALID_SSH_TARGET' });
    }
    destination = parsed.username ? `${decodeURIComponent(parsed.username)}@${parsed.hostname}` : parsed.hostname;
    if (parsed.port) sshPort = Number(parsed.port);
  } else {
    const colon = text.lastIndexOf(':');
    if (colon > 0 && /^\d+$/.test(text.slice(colon + 1))) {
      sshPort = Number(text.slice(colon + 1));
      destination = text.slice(0, colon);
    }
  }
  if (destination.startsWith('-') || !SAFE_SSH_DEST.test(destination)) {
    throw Object.assign(new Error(`Invalid SSH host "${raw}".`), { code: 'INVALID_SSH_TARGET' });
  }
  if (sshPort !== null && (!Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535)) {
    throw Object.assign(new Error(`Invalid SSH port in "${raw}".`), { code: 'INVALID_SSH_TARGET' });
  }
  return Object.freeze({
    destination,
    sshPort,
    display: sshPort ? `${destination}:${sshPort}` : destination,
  });
}

export function validatePortNumber(value, fallback = 45280) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw Object.assign(new Error(`Invalid port "${value}". Expected an integer 1..65535.`), { code: 'INVALID_PORT' });
  }
  return n;
}

export function readRemoteHubConfig(stateDir) {
  const file = remoteHubConfigPath(stateDir);
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (err) {
    if (err.code === 'ENOENT') return null;
    return null;
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!parsed || typeof parsed !== 'object') return null;
  const transport = String(parsed.transport || '').trim().toLowerCase();
  if (transport === 'ssh') {
    try {
      const target = parseSshTarget(parsed.sshHost);
      return {
        version: REMOTE_HUB_CONFIG_VERSION,
        transport: 'ssh',
        sshHost: target.display,
        remotePort: validatePortNumber(parsed.remotePort, 45280),
        localPort: parsed.localPort ? validatePortNumber(parsed.localPort, 0) : 0,
        savedAt: parsed.savedAt || null,
      };
    } catch { return null; }
  }
  if (transport === 'url') {
    try {
      const u = new URL(String(parsed.url || ''));
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      return {
        version: REMOTE_HUB_CONFIG_VERSION,
        transport: 'url',
        url: u.origin,
        savedAt: parsed.savedAt || null,
      };
    } catch { return null; }
  }
  if (transport === 'connect') {
    return {
      version: REMOTE_HUB_CONFIG_VERSION,
      transport: 'connect',
      peer: typeof parsed.peer === 'string' && parsed.peer.trim() ? parsed.peer.trim() : null,
      origin: typeof parsed.origin === 'string' && parsed.origin.trim() ? parsed.origin.trim() : null,
      relayUrl: typeof parsed.relayUrl === 'string' && parsed.relayUrl.trim() ? parsed.relayUrl.trim() : null,
      savedAt: parsed.savedAt || null,
    };
  }
  return null;
}

export function writeRemoteHubConfig(stateDir, cfg) {
  if (!cfg || typeof cfg !== 'object') throw new Error('Remote hub config must be an object.');
  const transport = String(cfg.transport || '').trim().toLowerCase();
  const savedAt = new Date().toISOString();
  let normalized;
  if (transport === 'ssh') {
    const target = parseSshTarget(cfg.sshHost);
    normalized = {
      version: REMOTE_HUB_CONFIG_VERSION,
      transport: 'ssh',
      sshHost: target.display,
      remotePort: validatePortNumber(cfg.remotePort, 45280),
      ...(cfg.localPort ? { localPort: validatePortNumber(cfg.localPort, 0) } : {}),
      savedAt,
    };
  } else if (transport === 'url') {
    const u = new URL(String(cfg.url || ''));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`Not an http(s) URL: ${cfg.url}`);
    normalized = {
      version: REMOTE_HUB_CONFIG_VERSION,
      transport: 'url',
      url: u.origin,
      savedAt,
    };
  } else if (transport === 'connect') {
    normalized = {
      version: REMOTE_HUB_CONFIG_VERSION,
      transport: 'connect',
      ...(cfg.peer ? { peer: String(cfg.peer).trim() } : {}),
      ...(cfg.origin ? { origin: String(cfg.origin).trim() } : {}),
      ...(cfg.relayUrl ? { relayUrl: String(cfg.relayUrl).trim() } : {}),
      savedAt,
    };
  } else {
    throw new Error(`Unsupported remote hub transport: ${transport}`);
  }
  const file = remoteHubConfigPath(stateDir);
  privateWriteJson(file, normalized);
  return { file, config: normalized };
}

export function clearRemoteHubConfig(stateDir, { onlyTransport = null } = {}) {
  const file = remoteHubConfigPath(stateDir);
  if (onlyTransport) {
    const cur = readRemoteHubConfig(stateDir);
    if (!cur || cur.transport !== onlyTransport) return false;
  }
  try { fs.unlinkSync(file); return true; } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

export function findFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

/**
 * Build non-interactive SSH local loopback port-forward arguments.
 * Strictly uses `-N -T -L` (never `-t` / remote PTY) so TUI typing always stays local.
 */
export function buildSshTunnelArgs({ sshHost, localPort, remotePort = 45280, ownConnection = false }) {
  const target = parseSshTarget(sshHost);
  const lp = validatePortNumber(localPort);
  const rp = validatePortNumber(remotePort, 45280);
  return [
    '-N', '-T', '-x',
    '-o', 'BatchMode=yes',
    // Same rule as every other ssh call here: an unknown or changed host key is an error, even when
    // the user's ssh configuration says accept-new or no. Hub traffic must not reach an unverified host.
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ConnectTimeout=10',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ForwardAgent=no',
    '-o', `ServerAliveInterval=${ownConnection ? 6 : 15}`,   // the one for messages is nearly empty, so silence there means a break
    '-o', 'ServerAliveCountMax=3',
    '-o', 'TCPKeepAlive=yes',
    '-o', 'Compression=yes',   // the hub's updates are JSON and shrink to about a sixth
    '-o', 'IPQoS=lowdelay',
    ...(ownConnection ? ['-o', 'ControlMaster=no', '-o', 'ControlPath=none'] : []),   // also when the user's ssh shares connections
    ...(target.sshPort ? ['-p', String(target.sshPort)] : []),
    '-L', `127.0.0.1:${lp}:127.0.0.1:${rp}`,
    target.destination,
  ];
}

const OPERATOR_TOKEN_LINE = /^thop_[A-Za-z0-9_-]{43}$/;

/**
 * Ask the remote computer for its hub's operator token over the same verified SSH route the tunnel uses.
 * The remote `teharness auth token --port <port>` reads the token from the hub's private state folder; the
 * token only ever travels inside the SSH connection. Tries the command as-is (Windows, or teharness on the
 * login PATH), then through sh with ~/.local/bin added (non-interactive POSIX shells often omit it).
 */
export async function fetchRemoteOperatorToken({ sshHost, remotePort = 45280, spawnImpl = spawn, sshBin = 'ssh', timeoutMs = 20000 } = {}) {
  const target = parseSshTarget(sshHost);
  const rp = validatePortNumber(remotePort, 45280);
  const base = [
    '-T', '-x',
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ConnectTimeout=10',
    '-o', 'ForwardAgent=no',
    '-o', 'ClearAllForwardings=yes',
    ...(target.sshPort ? ['-p', String(target.sshPort)] : []),
    '--', target.destination,
  ];
  const commands = [
    `teharness auth token --port ${rp}`,
    `sh -c 'PATH="$HOME/.local/bin:$PATH:/usr/local/bin"; exec teharness auth token --port ${rp}'`,
  ];
  let lastError = 'no answer';
  for (const command of commands) {
    const result = await new Promise((resolve) => {
      let out = '';
      let err = '';
      let settled = false;
      const child = spawnImpl(sshBin, [...base, command], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, timeoutMs);
      timer.unref?.();
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk) => { out = (out + chunk).slice(-4096); });
      child.stderr?.on('data', (chunk) => { err = (err + chunk).slice(-1024); });
      const finish = (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ code, out, err });
      };
      child.once('error', (e) => { err = e.message; finish(-1); });
      child.once('close', (code) => finish(code));
    });
    const line = result.out.trim().split(/\r?\n/).pop() || '';
    if (result.code === 0 && OPERATOR_TOKEN_LINE.test(line)) return line;
    // Never echo stdout: on success it is the secret. stderr is the remote's explanation.
    lastError = result.err.trim().split(/\r?\n/).pop() || `exit ${result.code}`;
    if (result.code === 255) break; // ssh itself failed; the second form would fail the same way
  }
  throw Object.assign(new Error(`Could not read the hub's operator token on ${target.display}: ${lastError}`),
    { code: 'REMOTE_OPERATOR_TOKEN_UNAVAILABLE' });
}

async function defaultProbeHealth(url, timeoutMs = 800) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${url.replace(/\/+$/, '')}/health`, { signal: ctrl.signal, redirect: 'manual' });
    if (!res.ok) { await res.body?.cancel(); return { reachable: false, httpStatus: res.status }; }
    const data = await res.json();
    return { reachable: data?.ok === true && data.service === 'teharness', data, httpStatus: res.status };
  } catch {
    return { reachable: false };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Open (or reuse) a local loopback SSH port-forward to a remote TEHarness hub.
 * Supervises unexpected tunnel drops so a local TUI stays open and reconnects SSE seamlessly.
 */
export async function openSshHubTunnel({
  sshHost,
  remotePort = 45280,
  localPort = 0,
  probeHealth = defaultProbeHealth,
  spawnImpl = spawn,
  sshBin = 'ssh',
  timeoutMs = 12000,
  probeMs = 700,
  ownConnection = false,
  log = () => {},
} = {}) {
  const target = parseSshTarget(sshHost);
  const rp = validatePortNumber(remotePort, 45280);
  const requestedLocal = localPort ? validatePortNumber(localPort) : 0;

  if (requestedLocal > 0) {
    const existingUrl = `http://127.0.0.1:${requestedLocal}`;
    const existing = await probeHealth(existingUrl, 700);
    if (existing.reachable) {
      return {
        url: existingUrl,
        localPort: requestedLocal,
        remotePort: rp,
        sshHost: target.display,
        reused: true,
        stop: async () => {},
      };
    }
  }

  let bindPort = requestedLocal > 0 ? requestedLocal : await findFreeLoopbackPort();
  // If requestedLocal was busy with something else (not a healthy TEHarness hub), use an ephemeral free port.
  if (requestedLocal > 0) {
    const free = await new Promise((resolve) => {
      const probe = net.createServer();
      probe.once('error', () => resolve(false));
      probe.listen(requestedLocal, '127.0.0.1', () => probe.close(() => resolve(true)));
    });
    if (!free) bindPort = await findFreeLoopbackPort();
  }

  const url = `http://127.0.0.1:${bindPort}`;
  const args = buildSshTunnelArgs({ sshHost: target.display, localPort: bindPort, remotePort: rp, ownConnection });

  let stopped = false;
  let child = null;
  let respawnTimer = null;
  let backoffMs = 1000;
  let lastStderr = '';
  let exitedEarly = null;

  const spawnTunnel = () => {
    if (stopped) return;
    lastStderr = '';
    const proc = spawnImpl(sshBin, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    child = proc;
    proc.stderr?.setEncoding('utf8');
    proc.stderr?.on('data', (chunk) => {
      lastStderr = (lastStderr + chunk).slice(-1024);
    });
    proc.on('error', (err) => {
      lastStderr = err.message;
      if (child === proc) child = null;
      if (exitedEarly === null) exitedEarly = err.message;
    });
    proc.on('close', (code, signal) => {
      if (child === proc) child = null;
      if (exitedEarly === null) exitedEarly = lastStderr.trim() || `ssh exited (${code ?? signal})`;
      if (stopped) return;
      log(`SSH tunnel to ${target.display} dropped (${code ?? signal}); reconnecting in ${backoffMs}ms`);
      respawnTimer = setTimeout(() => {
        respawnTimer = null;
        spawnTunnel();
      }, backoffMs);
      respawnTimer.unref?.();
      backoffMs = Math.min(backoffMs * 2, 8000);
    });
  };

  spawnTunnel();

  const stop = async () => {
    stopped = true;
    if (respawnTimer) { clearTimeout(respawnTimer); respawnTimer = null; }
    const proc = child;
    child = null;
    if (proc && proc.exitCode === null) {
      await new Promise((resolve) => {
        const killTimer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} resolve(); }, 1500);
        killTimer.unref?.();
        proc.once('close', () => { clearTimeout(killTimer); resolve(); });
        try { proc.kill('SIGTERM'); } catch { clearTimeout(killTimer); resolve(); }
      });
    }
  };

  const deadline = Date.now() + timeoutMs;
  let healthy = false;
  while (Date.now() < deadline) {
    const h = await probeHealth(url, probeMs);
    if (h.reachable) {
      healthy = true;
      backoffMs = 1000;
      break;
    }
    if (!child && exitedEarly !== null) {
      await stop();
      throw Object.assign(
        new Error(`SSH tunnel to ${target.display} failed: ${exitedEarly}`),
        { code: 'SSH_TUNNEL_FAILED' },
      );
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  if (!healthy) {
    const detail = lastStderr.trim() ? ` (${lastStderr.trim()})` : '';
    await stop();
    throw Object.assign(
      new Error(`Timed out waiting for TEHarness hub on ${target.display}:${rp} over SSH tunnel${detail}.`),
      { code: 'SSH_TUNNEL_TIMEOUT' },
    );
  }

  return {
    url,
    localPort: bindPort,
    remotePort: rp,
    sshHost: target.display,
    reused: false,
    stop,
  };
}

function readReqBody(req, maxBytes = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(chunks.length ? Buffer.concat(chunks) : null));
    req.on('error', reject);
  });
}

/**
 * Local loopback HTTP + SSE proxy backed by an encrypted ToolsEnabled Connect relay peer hub.
 * Lets `teharness-tui.mjs` run 100% locally while only backend API/state traffic crosses Connect.
 */
export function formatConnectHubUnavailableMessage({
  peerSelector = null,
  connectedPeers = 0,
  totalPeers = 0,
  onlineHubNames = [],
  lastPeerError = null,
  savedRemote = false,
} = {}) {
  const prefix = savedRemote ? 'Saved remote hub (remote-hub.json) is unreachable over ToolsEnabled Connect: ' : '';
  const clearHint = savedRemote
    ? ' or run `teharness connect --clear-remote` to remove the saved remote hub.'
    : ' or run `teharness connect --status` to inspect paired computers.';
  const errNote = lastPeerError ? `; relay error: ${lastPeerError}` : '';
  if (peerSelector) {
    const hubDetail = onlineHubNames.length
      ? `online hub(s): ${onlineHubNames.join(', ')}`
      : `${connectedPeers} reachable peer(s)${errNote}`;
    return `${prefix}No connected TEHarness hub matching "${peerSelector}" (${hubDetail}). Run \`teharness --local\` to start a local hub here,${clearHint}`;
  }
  if (connectedPeers === 0) {
    const knownNote = totalPeers > 0 ? `, ${totalPeers} paired offline` : '';
    return `${prefix}No reachable TEHarness hub (0 reachable peers${knownNote}${errNote}). Run \`teharness --local\` to start a local hub here,${clearHint}`;
  }
  return `${prefix}No TEHarness hub is running on your ${connectedPeers} reachable Connect peer(s). Start \`teharness\` on the hub computer, run \`teharness --local\` to start a local hub here,${clearHint}`;
}

export async function createConnectHubProxy({
  host,
  peerSelector = null,
  port = 0,
  pollWorkingMs = 750,
  pollIdleMs = 2500,
  waitPeerMs = 15000,
  savedRemote = false,
} = {}) {
  if (!host || typeof host.peers !== 'function' || typeof host.request !== 'function') {
    throw Object.assign(new Error('Connect host is required for Connect hub proxy.'), { code: 'CONNECT_HOST_REQUIRED' });
  }

  const wanted = typeof peerSelector === 'string' && peerSelector.trim() ? peerSelector.trim().toLowerCase() : null;
  let lastConnectedCount = 0;
  let lastTotalPeers = 0;
  let lastOnlineHubNames = [];
  const readLastPeerError = () => {
    try {
      if (typeof host.status === 'function') {
        const st = host.status();
        if (typeof st?.lastPeerError === 'string' && st.lastPeerError.trim()) return st.lastPeerError.trim();
      }
      if (typeof host.lastPeerError === 'string' && host.lastPeerError.trim()) return host.lastPeerError.trim();
    } catch { /* ignore */ }
    return null;
  };
  const findHubPeer = async () => {
    const allPeers = host.peers();
    const list = allPeers.filter((p) => p.state === 'connected');
    lastTotalPeers = allPeers.length;
    lastConnectedCount = list.length;
    const hubs = [];
    for (const p of list) {
      let info = null;
      try { info = await host.probe(p.relayPairId); } catch { continue; }
      if (!info || info.hasHub !== true) continue;
      const hubName = info.name || p.relayPairId;
      hubs.push(hubName);
      if (!wanted) return { relayPairId: p.relayPairId, peerDeviceId: p.peerDeviceId, name: hubName, probe: info };
      const nameLow = String(info.name || '').toLowerCase();
      if (p.relayPairId.toLowerCase() === wanted || String(p.peerDeviceId || '').toLowerCase() === wanted || nameLow === wanted || nameLow.includes(wanted)) {
        return { relayPairId: p.relayPairId, peerDeviceId: p.peerDeviceId, name: hubName, probe: info };
      }
    }
    lastOnlineHubNames = hubs;
    return null;
  };

  let targetPeer = null;
  const deadline = Date.now() + waitPeerMs;
  do {
    targetPeer = await findHubPeer();
    if (targetPeer) break;
    if (Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  } while (Date.now() < deadline);
  if (!targetPeer) {
    const lastPeerError = readLastPeerError();
    throw Object.assign(
      new Error(formatConnectHubUnavailableMessage({
        peerSelector: wanted ? peerSelector : null,
        connectedPeers: lastConnectedCount,
        totalPeers: lastTotalPeers,
        onlineHubNames: lastOnlineHubNames,
        lastPeerError,
        savedRemote: Boolean(savedRemote),
      })),
      {
        code: 'CONNECT_HUB_NOT_FOUND',
        reachablePeers: lastConnectedCount,
        totalPeers: lastTotalPeers,
        onlineHubs: lastOnlineHubNames,
        lastPeerError,
        fallbackCommand: 'teharness --local',
        canFallbackLocal: true,
      },
    );
  }

  const sseClients = new Set();
  let lastStateRaw = '';
  let lastWorking = false;
  let pollTimer = null;
  let polling = false;
  let closed = false;

  const relayHubCall = async (method, reqUrl, { headers = {}, rawBody = null } = {}) => {
    const bridgePath = `${BRIDGE_PREFIX}/hub${reqUrl.startsWith('/') ? reqUrl : '/' + reqUrl}`;
    return await host.request(targetPeer.relayPairId, method, bridgePath, { headers, rawBody });
  };

  const broadcastState = (rawJson) => {
    const payload = `event: state\ndata: ${rawJson}\n\n`;
    for (const res of sseClients) {
      try { res.write(payload); } catch { sseClients.delete(res); }
    }
  };

  const refreshState = async ({ force = false } = {}) => {
    if (closed || polling || (!sseClients.size && !force)) return;
    polling = true;
    try {
      const reply = await relayHubCall('GET', '/api/state');
      if (reply.status === 200 && reply.body) {
        const raw = Buffer.from(reply.body).toString('utf8');
        try {
          const parsed = JSON.parse(raw);
          lastWorking = Array.isArray(parsed.leads) && parsed.leads.some((l) => l.status === 'working');
        } catch { /* keep previous working flag */ }
        if (force || raw !== lastStateRaw) {
          lastStateRaw = raw;
          broadcastState(raw);
        }
      }
    } catch {
      // Transient relay hiccup: keep SSE open; next poll retries.
    } finally {
      polling = false;
      schedulePoll();
    }
  };

  const schedulePoll = () => {
    if (closed || pollTimer || !sseClients.size) return;
    const ms = lastWorking ? pollWorkingMs : pollIdleMs;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void refreshState();
    }, ms);
    pollTimer.unref?.();
  };

  // Every request here reaches the paired computer's hub with that hub's operator rights, so this port
  // needs its own secret too: the terminal UI started for this connection receives it, nobody else does.
  const proxyToken = `thop_${crypto.randomBytes(32).toString('base64url')}`;
  const proxyTokenBuf = Buffer.from(`Bearer ${proxyToken}`);
  const hasProxyToken = (req) => {
    const shown = Buffer.from(String(req.headers.authorization || ''));
    return shown.length === proxyTokenBuf.length && crypto.timingSafeEqual(shown, proxyTokenBuf);
  };

  function spawnConnectBridgeStream(cardId) {
    const emitter = new EventEmitter();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let bridgeId = null;
    let stopped = false;
    let writeQueue = [];
    let writeBytes = 0;

    const finish = (err = null) => {
      if (stopped) return;
      stopped = true;
      const idToClose = bridgeId;
      bridgeId = null;
      if (idToClose) {
        void relayHubCall('POST', `/api/computer/bridge/${idToClose}/close`, {
          headers: { 'content-type': 'application/json' },
          rawBody: Buffer.from('{}'),
        }).catch(() => {});
      }
      try { stdin.end(); } catch {}
      try { stdout.end(); } catch {}
      if (err) emitter.emit('error', err);
      emitter.emit('exit', err ? 1 : 0);
    };

    stdin.on('data', (chunk) => {
      if (stopped) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      writeQueue.push(buf);
      writeBytes += buf.length;
    });
    stdin.once('close', () => finish());
    stdin.once('end', () => finish());

    (async () => {
      try {
        const opened = await relayHubCall('POST', '/api/computer/bridge/open', {
          headers: { 'content-type': 'application/json' },
          rawBody: Buffer.from(JSON.stringify({ cardId })),
        });
        const parsed = opened.body ? JSON.parse(Buffer.from(opened.body).toString('utf8')) : {};
        if (opened.status >= 300 || !parsed?.ok || !parsed.bridgeId) {
          finish(new Error(parsed?.message || `Bridge open failed (HTTP ${opened.status})`));
          return;
        }
        bridgeId = parsed.bridgeId;
        let ackSeq = 0;
        let writeSeq = 0;
        let pendingWrite = null;
        let lastHasMore = false;
        const RETRY_DELAYS_MS = [150, 300, 600, 1000, 1500];

        while (!stopped && !closed) {
          if (!pendingWrite && writeQueue.length) {
            let payloadBuf = Buffer.concat(writeQueue);
            writeQueue = [];
            writeBytes = 0;
            if (payloadBuf.length > 200_000) {
              writeQueue.unshift(payloadBuf.subarray(200_000));
              writeBytes = payloadBuf.length - 200_000;
              payloadBuf = payloadBuf.subarray(0, 200_000);
            }
            pendingWrite = { seq: ++writeSeq, b64: payloadBuf.toString('base64') };
          }

          let ioRes = null;
          let ioData = null;
          let lastIoErr = null;
          for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
            if (stopped || closed) break;
            try {
              ioRes = await relayHubCall('POST', `/api/computer/bridge/${bridgeId}/io`, {
                headers: { 'content-type': 'application/json' },
                rawBody: Buffer.from(JSON.stringify({
                  writeB64: pendingWrite ? pendingWrite.b64 : '',
                  writeSeq: pendingWrite ? pendingWrite.seq : undefined,
                  ackSeq,
                  waitMs: (pendingWrite || lastHasMore) ? 0 : 1200,
                })),
              });
              ioData = ioRes.body ? JSON.parse(Buffer.from(ioRes.body).toString('utf8')) : {};
              if (ioRes.status === 502 || ioRes.status === 503 || ioRes.status === 504) {
                lastIoErr = new Error(ioData?.message || `Bridge IO transient HTTP ${ioRes.status}`);
                if (attempt < RETRY_DELAYS_MS.length) {
                  await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]));
                  continue;
                }
              }
              lastIoErr = null;
              break;
            } catch (err) {
              lastIoErr = err;
              if (attempt < RETRY_DELAYS_MS.length) {
                await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]));
                continue;
              }
            }
          }
          if (lastIoErr) {
            finish(lastIoErr);
            return;
          }
          if (!ioRes || ioRes.status >= 300 || !ioData?.ok) {
            finish(new Error(ioData?.message || `Bridge IO failed (HTTP ${ioRes?.status ?? 0})`));
            return;
          }
          pendingWrite = null;
          lastHasMore = Boolean(ioData.hasMore);
          if (typeof ioData.dataB64 === 'string' && ioData.dataB64.length > 0) {
            const incomingSeq = Number.isInteger(ioData.seq) ? ioData.seq : null;
            if (incomingSeq === null || incomingSeq > ackSeq) {
              if (incomingSeq !== null) ackSeq = incomingSeq;
              const chunkBuf = Buffer.from(ioData.dataB64, 'base64');
              if (!stdout.write(chunkBuf)) {
                await new Promise((resolve) => {
                  const t = setTimeout(resolve, 1500);
                  t.unref?.();
                  stdout.once('drain', () => { clearTimeout(t); resolve(); });
                });
              }
            }
          }
          if (ioData.ended) {
            finish();
            return;
          }
        }
      } catch (err) {
        finish(err);
      }
    })();

    return Object.assign(emitter, {
      stdin,
      stdout,
      kill: () => finish(),
    });
  }

  const computerViewer = createComputerCardViewer({
    rootDir: REPO_ROOT,
    cardExists: () => true,
    streamSpawner: spawnConnectBridgeStream,
  });

  const server = http.createServer(async (req, res) => {
    const rawPathname = (() => {
      try { return new URL(req.url || '/', 'http://127.0.0.1').pathname; }
      catch { return '/'; }
    })();
    if ((rawPathname.startsWith('/computer/open/') || rawPathname.startsWith('/computer/v/'))
        && isLoopbackAddress(req.socket?.remoteAddress)
        && !req.headers.forwarded && !req.headers['x-forwarded-for']
        && !req.headers['x-forwarded-host'] && !req.headers['x-forwarded-proto']) {
      if (computerViewer.handleHttp(req, res, rawPathname)) return;
    }
    // The terminal checks that this port holds the secret it was given before sending it (the same challenge
    // a hub answers): HMAC(secret, challenge) proves possession without revealing the secret.
    if (isLocalProgramRequest(req) && String(req.method || 'GET').toUpperCase() === 'GET') {
      const asked = new URL(req.url || '/', 'http://127.0.0.1');
      if (asked.pathname === OPERATOR_PROOF_PATH) {
        const nonce = asked.searchParams.get('nonce') || '';
        const ok = PROOF_NONCE_PATTERN.test(nonce);
        res.writeHead(ok ? 200 : 400, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(ok ? { ok: true, proof: operatorProof(proxyToken, nonce) } : { ok: false, error: 'invalid_nonce' }));
        return;
      }
    }
    // A web page open on this computer must not be able to use this port, and neither may another program.
    if (!isLocalProgramRequest(req) || !hasProxyToken(req)) {
      res.writeHead(isLocalProgramRequest(req) ? 401 : 403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'request_refused', reason: 'Only the TEHarness terminal started for this connection can use it.' }));
      return;
    }
    const reqUrl = req.url || '/';
    const parsedUrl = new URL(reqUrl, 'http://127.0.0.1');
    const method = String(req.method || 'GET').toUpperCase();

    if (method === 'GET' && parsedUrl.pathname === '/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      sseClients.add(res);
      req.once('close', () => {
        sseClients.delete(res);
        if (!sseClients.size && pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
      });
      if (lastStateRaw) {
        res.write(`event: state\ndata: ${lastStateRaw}\n\n`);
      }
      void refreshState({ force: !lastStateRaw });
      return;
    }

    if (method === 'POST' && parsedUrl.pathname === '/api/computer/viewer-ticket') {
      try {
        const rawBody = await readReqBody(req);
        const body = rawBody.length ? JSON.parse(rawBody.toString('utf8')) : {};
        const cardId = String(body?.cardId || '').trim();
        const check = await relayHubCall('POST', '/api/computer/viewer-ticket', {
          headers: { 'content-type': 'application/json' },
          rawBody: Buffer.from(JSON.stringify({ cardId })),
        });
        const checkData = check.body ? JSON.parse(Buffer.from(check.body).toString('utf8')) : {};
        if (check.status >= 300 || !checkData?.ok) {
          res.writeHead(check.status || 404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: checkData?.error || 'computer_card_unavailable', message: checkData?.message || 'This computer card is unavailable.' }));
          return;
        }
        const ticket = computerViewer.mintTicket(cardId);
        res.writeHead(ticket.ok ? 200 : (ticket.status || 400), { 'content-type': 'application/json' });
        res.end(JSON.stringify(ticket.ok ? { ...ticket, transport: 'connect-bridge' } : ticket));
      } catch (err) {
        res.writeHead(err.status || 502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.code || 'connect_proxy_error', message: err.message }));
      }
      return;
    }

    if (parsedUrl.pathname !== '/health' && !parsedUrl.pathname.startsWith('/api/')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not_found' }));
      return;
    }

    try {
      const rawBody = ['GET', 'HEAD'].includes(method) ? null : await readReqBody(req);
      const fwdHeaders = {};
      if (req.headers['content-type']) fwdHeaders['content-type'] = String(req.headers['content-type']);
      if (req.headers['x-teharness-vault']) fwdHeaders['x-teharness-vault'] = String(req.headers['x-teharness-vault']);
      const reply = await relayHubCall(method, reqUrl, { headers: fwdHeaders, rawBody });
      const contentType = reply.headers?.['content-type'] || reply.headers?.get?.('content-type') || 'application/json';
      const bodyBuf = reply.body ? Buffer.from(reply.body) : Buffer.alloc(0);
      res.writeHead(reply.status || 502, { 'content-type': contentType });
      res.end(bodyBuf);
      if (method !== 'GET' && method !== 'HEAD' && sseClients.size) {
        setTimeout(() => { void refreshState(); }, 40).unref?.();
      }
    } catch (err) {
      res.writeHead(err.status || 502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err.code || 'connect_proxy_error', message: err.message }));
    }
  });

  server.on('upgrade', (req, socket, head) => {
    if (!computerViewer.handleUpgrade(req, socket, head)) {
      try { socket.destroy(); } catch {}
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const boundPort = server.address().port;
  const url = `http://127.0.0.1:${boundPort}`;

  const close = async () => {
    closed = true;
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    computerViewer.closeAll();
    for (const res of sseClients) { try { res.end(); } catch {} }
    sseClients.clear();
    try { server.closeIdleConnections?.(); server.closeAllConnections?.(); } catch {}
    await new Promise((resolve) => server.close(() => resolve()));
  };

  return { url, port: boundPort, peer: targetPeer, close, operatorToken: proxyToken };
}

// --- The hub a command works with -----------------------------------------------------------------------

export function hubBaseUrl(address) {
  const url = new URL(address);
  url.search = '';
  url.hash = '';
  return url.href.replace(/\/+$/, '');
}

export async function probeUrlHealth(baseUrl, timeoutMs = 800) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let httpStatus;
  try {
    const res = await fetch(`${hubBaseUrl(baseUrl)}/health`, { signal: ctrl.signal, redirect: 'manual' });
    httpStatus = res.status;
    if (!res.ok) {
      await res.body?.cancel();
      return { reachable: false, httpStatus };
    }
    const data = await res.json();
    return { reachable: data?.ok === true && data.service === 'teharness', data, httpStatus };
  } catch {
    return { reachable: false, httpStatus };
  } finally {
    clearTimeout(timer);
  }
}

export function healthFailure(url, health) {
  return health.httpStatus
    ? `The service at ${url} did not return TEHarness health (HTTP ${health.httpStatus}).`
    : `Could not reach TEHarness at ${url}.`;
}

// Operator sign-in (server/lib/operator-auth.mjs): the token this program can read for the hub at `baseUrl`,
// chosen by the fingerprint the hub publishes in /health and used only after the hub answers a fresh
// challenge with it (so a program that took over the port cannot collect it). Null for an older hub or when
// none fits.
export async function operatorTokenFor(baseUrl, healthData, credentialKeys = []) {
  const candidates = candidateOperatorTokens(baseUrl, { stateDir: resolveHarnessStateDir(), credentialKeys });
  return (await chooseVerifiedOperatorToken(baseUrl, candidates, healthData))?.token || null;
}

// For a hub reached through an SSH port-forward: a saved token for that host and port, or the remote
// computer's own answer to `teharness auth token` over the same verified SSH route (then saved, 0600).
export async function tunnelOperatorToken(tunnelUrl, sshHost, remotePort) {
  const health = await probeUrlHealth(tunnelUrl, 1500);
  const auth = health.data?.operatorAuth;
  if (!auth?.fingerprint) return null;
  const key = `ssh:${sshHost}:${remotePort}`;
  const known = await operatorTokenFor(tunnelUrl, health.data, [key]);
  if (known) return known;
  try {
    const token = await fetchRemoteOperatorToken({ sshHost, remotePort });
    if (tokenFingerprint(token) !== auth.fingerprint || !(await verifyHubHoldsToken(tunnelUrl, token))) {
      throw Object.assign(new Error('The token read over SSH belongs to a different hub than the one on the tunnel.'),
        { code: 'REMOTE_OPERATOR_TOKEN_MISMATCH' });
    }
    saveHubCredential(resolveHarnessStateDir(), key, token);
    return token;
  } catch (err) {
    if (auth.mode === 'required') throw err;
    console.error(`[teharness] ${err.message} Continuing without it while that hub is in its sign-in transition.`);
    return null;
  }
}

export function resolveExplicitRemoteSpec(flags) {
  if (flags.local) return null;
  if (flags.ssh) {
    return {
      transport: 'ssh',
      sshHost: flags.ssh,
      remotePort: validatePortNumber(flags.remotePort ?? process.env.TEHARNESS_REMOTE_PORT, 45280),
      localPort: Number.isFinite(flags.port) && flags.port > 0 ? flags.port : 0,
      explicit: true,
    };
  }
  if (flags.connect) {
    return {
      transport: 'connect',
      peer: flags.peer || null,
      explicit: true,
    };
  }
  if (!flags.url && !flags.preview && process.env.TEHARNESS_REMOTE_SSH) {
    return {
      transport: 'ssh',
      sshHost: process.env.TEHARNESS_REMOTE_SSH,
      remotePort: validatePortNumber(flags.remotePort ?? process.env.TEHARNESS_REMOTE_PORT, 45280),
      localPort: Number.isFinite(flags.port) && flags.port > 0 ? flags.port : 0,
      explicit: true,
    };
  }
  if (!flags.url && !flags.preview && process.env.TEHARNESS_REMOTE_URL) {
    return {
      transport: 'url',
      url: process.env.TEHARNESS_REMOTE_URL,
      explicit: true,
    };
  }
  return null;
}

export async function openRemoteHubTransport(spec, {
  saveRemote = false,
  waitPeerMs = 15000,
  fallbackToLocal = false,
  stderr = process.stderr,
  createConnectHostImpl = null,
  createMachineBridgeImpl = null,
  readGrantImpl = null,
} = {}) {
  // Step 1: Open remote hub SSH or Connect transport with actionable failure diagnostics
  const stateDir = resolveHarnessStateDir();
  if (spec.transport === 'ssh') {
    const tunnel = await openSshHubTunnel({
      sshHost: spec.sshHost,
      remotePort: spec.remotePort || 45280,
      localPort: spec.localPort || 0,
      probeHealth: probeUrlHealth,
    });
    if (saveRemote) {
      writeRemoteHubConfig(stateDir, {
        transport: 'ssh',
        sshHost: tunnel.sshHost,
        remotePort: tunnel.remotePort,
        localPort: spec.localPort || 0,
      });
    }
    let operatorToken;
    try {
      operatorToken = await tunnelOperatorToken(tunnel.url, tunnel.sshHost, tunnel.remotePort);
    } catch (err) {
      await tunnel.stop();
      throw err;
    }
    return { url: tunnel.url, close: tunnel.stop, operatorToken, credentialKey: `ssh:${tunnel.sshHost}:${tunnel.remotePort}`, computerHost: tunnel.sshHost };
  }
  if (spec.transport === 'url') {
    const normalized = normalizeAppUrl(spec.url);
    if (!normalized) throw new Error(`Not an http(s) URL: ${spec.url}`);
    const probe = await probeUrlHealth(normalized, 1500);
    if (!probe.reachable) throw new Error(healthFailure(normalized, probe));
    if (saveRemote) writeRemoteHubConfig(stateDir, { transport: 'url', url: hubBaseUrl(normalized) });
    return { url: hubBaseUrl(normalized), close: async () => {}, operatorToken: await operatorTokenFor(hubBaseUrl(normalized), probe.data) };
  }
  if (spec.transport === 'connect') {
    const isSavedRemote = !spec.explicit;
    const handleSavedConnectFailure = (err) => {
      if (fallbackToLocal && isSavedRemote) {
        try {
          stderr?.write?.(`[teharness] ${err.message}\n[teharness] Falling back to a local hub (or run \`teharness --local\` directly / \`teharness connect --clear-remote\` to remove saved remote-hub.json).\n`);
        } catch { /* ignore */ }
        return {
          fallback: 'local',
          reason: err.message,
          error: err,
          url: null,
          operatorToken: null,
          close: async () => {},
        };
      }
      throw err;
    };
    const { connectStateDir, readGrant } = await import('./connect-pairing.mjs');
    const cStateDir = connectStateDir();
    const grant = typeof readGrantImpl === 'function'
      ? readGrantImpl({ stateDir: cStateDir })
      : readGrant({ stateDir: cStateDir });
    if (!grant) {
      const err = Object.assign(
        new Error(isSavedRemote
          ? 'Saved remote hub (remote-hub.json) requires ToolsEnabled Connect, but this computer is not paired yet. Run `teharness --local` to start a local hub here, `teharness connect` to pair, or `teharness connect --clear-remote` to remove the saved remote hub.'
          : 'This computer is not paired with ToolsEnabled Connect yet. Run `teharness connect` first, or run `teharness --local` to start a local hub here.'),
        { code: 'CONNECT_NOT_PAIRED', fallbackCommand: 'teharness --local', canFallbackLocal: true },
      );
      return handleSavedConnectFailure(err);
    }
    const relayMod = (!createConnectHostImpl || !createMachineBridgeImpl)
      ? await import('./connect-relay.mjs')
      : null;
    const makeHost = createConnectHostImpl || relayMod.createConnectHost;
    const makeBridge = createMachineBridgeImpl || relayMod.createMachineBridge;
    const host = makeHost({
      stateDir: cStateDir,
      accountOrigin: spec.origin || grant.origin,
      relayUrl: spec.relayUrl || undefined,
      bridge: makeBridge({ allowWork: false, name: grant.name }),
    });
    let proxy = null;
    try {
      await host.start();
      proxy = await createConnectHubProxy({
        host,
        peerSelector: spec.peer || null,
        waitPeerMs,
        savedRemote: isSavedRemote,
      });
    } catch (err) {
      await host.stop().catch(() => {});
      const finalErr = err?.code === 'CONNECT_HUB_NOT_FOUND'
        ? err
        : Object.assign(
          new Error(`${isSavedRemote ? 'Saved remote hub (remote-hub.json) failed to connect: ' : 'Could not connect over ToolsEnabled Connect: '}${err?.message || err}. Run \`teharness --local\` to start a local hub here${isSavedRemote ? ', or run \`teharness connect --clear-remote\` to remove the saved remote hub.' : '.'}`),
          {
            code: err?.code || 'CONNECT_REMOTE_FAILED',
            cause: err,
            fallbackCommand: 'teharness --local',
            canFallbackLocal: true,
          },
        );
      return handleSavedConnectFailure(finalErr);
    }
    if (saveRemote) {
      writeRemoteHubConfig(stateDir, {
        transport: 'connect',
        peer: spec.peer || null,
        origin: spec.origin || grant.origin,
        relayUrl: spec.relayUrl || null,
      });
    }
    return {
      url: proxy.url,
      // The proxy's own secret: the remote hub's token stays on the remote computer.
      operatorToken: proxy.operatorToken,
      close: async () => {
        await proxy.close().catch(() => {});
        await host.stop().catch(() => {});
      },
    };
  }
  throw new Error(`Unsupported remote hub transport: ${spec.transport}`);
}
