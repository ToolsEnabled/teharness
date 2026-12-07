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
import { BRIDGE_PREFIX } from './connect-relay.mjs';
import { createComputerCardViewer } from './computer-card-viewer.mjs';
import { isLocalProgramRequest } from './local-request-guard.mjs';
import { OPERATOR_PROOF_PATH, operatorProof, PROOF_NONCE_PATTERN } from './operator-auth.mjs';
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
export function buildSshTunnelArgs({ sshHost, localPort, remotePort = 45280 }) {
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
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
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
  const args = buildSshTunnelArgs({ sshHost: target.display, localPort: bindPort, remotePort: rp });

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
    const h = await probeHealth(url, 700);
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
export async function createConnectHubProxy({
  host,
  peerSelector = null,
  port = 0,
  pollWorkingMs = 750,
  pollIdleMs = 2500,
  waitPeerMs = 15000,
} = {}) {
  if (!host || typeof host.peers !== 'function' || typeof host.request !== 'function') {
    throw Object.assign(new Error('Connect host is required for Connect hub proxy.'), { code: 'CONNECT_HOST_REQUIRED' });
  }

  const wanted = typeof peerSelector === 'string' && peerSelector.trim() ? peerSelector.trim().toLowerCase() : null;
  const findHubPeer = async () => {
    const list = host.peers().filter((p) => p.state === 'connected');
    for (const p of list) {
      let info = null;
      try { info = await host.probe(p.relayPairId); } catch { continue; }
      if (!info || info.hasHub !== true) continue;
      if (!wanted) return { relayPairId: p.relayPairId, peerDeviceId: p.peerDeviceId, name: info.name || p.relayPairId, probe: info };
      const nameLow = String(info.name || '').toLowerCase();
      if (p.relayPairId.toLowerCase() === wanted || String(p.peerDeviceId || '').toLowerCase() === wanted || nameLow === wanted || nameLow.includes(wanted)) {
        return { relayPairId: p.relayPairId, peerDeviceId: p.peerDeviceId, name: info.name || p.relayPairId, probe: info };
      }
    }
    return null;
  };

  let targetPeer = null;
  const deadline = Date.now() + waitPeerMs;
  while (Date.now() < deadline) {
    targetPeer = await findHubPeer();
    if (targetPeer) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!targetPeer) {
    throw Object.assign(
      new Error(wanted
        ? `No connected TEHarness hub matching "${peerSelector}" is online over Connect.`
        : 'No connected TEHarness hub is online over ToolsEnabled Connect right now.'),
      { code: 'CONNECT_HUB_NOT_FOUND' },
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
        while (!stopped && !closed) {
          let payloadBuf = Buffer.alloc(0);
          if (writeQueue.length) {
            payloadBuf = Buffer.concat(writeQueue);
            writeQueue = [];
            writeBytes = 0;
            if (payloadBuf.length > 200_000) {
              writeQueue.unshift(payloadBuf.subarray(200_000));
              writeBytes = payloadBuf.length - 200_000;
              payloadBuf = payloadBuf.subarray(0, 200_000);
            }
          }
          const ioRes = await relayHubCall('POST', `/api/computer/bridge/${bridgeId}/io`, {
            headers: { 'content-type': 'application/json' },
            rawBody: Buffer.from(JSON.stringify({
              writeB64: payloadBuf.length ? payloadBuf.toString('base64') : '',
              waitMs: payloadBuf.length ? 80 : 1200,
            })),
          });
          const ioData = ioRes.body ? JSON.parse(Buffer.from(ioRes.body).toString('utf8')) : {};
          if (ioRes.status >= 300 || !ioData?.ok) {
            finish(new Error(ioData?.message || `Bridge IO failed (HTTP ${ioRes.status})`));
            return;
          }
          if (typeof ioData.dataB64 === 'string' && ioData.dataB64.length > 0) {
            stdout.write(Buffer.from(ioData.dataB64, 'base64'));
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
