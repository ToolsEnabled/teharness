// Hub-served authenticated Computer Card viewer (HTTP + WebSocket RFB stream + Connect HTTP bridge).
//
// Serves the existing tui/computer/ framed noVNC client directly over the hub HTTP+WS server so:
//   - Web GUI / companion app renders Computer Cards inline in chat on ANY client machine;
//   - Remote TUI sessions (--ssh tunnel, --url, or --connect proxy) open the interactive browser
//     locally on the user's device without spawning a window on the hub monitor or requiring
//     manual ~/.config/teharness/computer-host configuration.
//
// Security model:
//   - Tickets are minted ONLY by an authenticated operator request (POST /api/computer/viewer-ticket)
//     for a single 32-hex cardId that currently exists and has not closed.
//   - Each ticket yields a single-use, 90-second /computer/open/<64hex> bootstrap path that redeems
//     into a card-scoped HttpOnly; SameSite=Strict cookie bound to /computer/v/<48hex>/.
//   - Zero hub operator tokens ever appear in URLs, HTML, or browser storage.
//   - Every WebSocket upgrade requires loopback transport, exact same-origin, and the session cookie.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { computerRuntimeDir } from '../../bin/computer-command.mjs';
import { isLoopbackAddress } from './worker-delegation.mjs';

const require = createRequire(import.meta.url);
const CARD_ID_RE = /^[a-f0-9]{32}$/;
const OPEN_TOKEN_RE = /^\/computer\/open\/([a-f0-9]{64})$/;
const VIEW_ROUTE_RE = /^\/computer\/v\/([a-f0-9]{48})(\/.*)$/;
const WS_ROUTE_RE = /^\/computer\/v\/([a-f0-9]{48})\/api\/computer\/socket$/;
const BRIDGE_ID_RE = /^[a-f0-9]{32}$/;

const MAX_TICKETS = 64;
const MAX_SESSIONS = 32;
const MAX_BRIDGES = 16;
const DEFAULT_TICKET_TTL_MS = 90_000;
const SESSION_IDLE_MS = 30 * 60_000;
const ACTIVITY_PERSIST_INTERVAL_MS = 60_000;
const BRIDGE_IDLE_MS = 5 * 60_000;
const MAX_BRIDGE_WRITE_BYTES = 256 * 1024;
const MAX_BRIDGE_IO_RETURN_BYTES = 512 * 1024;
const BRIDGE_HIGH_WATER_BYTES = 2 * 1024 * 1024;
const BRIDGE_LOW_WATER_BYTES = 512 * 1024;
const MAX_BRIDGE_HARD_CAP_BYTES = 16 * 1024 * 1024;

const FIXED_ASSETS = Object.freeze({
  '/': 'frame.html',
  '/frame.css': 'frame.css',
  '/frame.js': 'frame.js',
  '/novnc/view.html': 'novnc/view.html',
});

const ASSET_MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
});

function timingSafeEqualStr(a, b) {
  const ab = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

function hasCookiePair(req, cookiePair) {
  const raw = String(req?.headers?.cookie || '');
  if (!raw) return false;
  for (const part of raw.split(/;\s*/)) {
    if (timingSafeEqualStr(part, cookiePair)) return true;
  }
  return false;
}

function setViewerHeaders(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'self'; object-src 'none'; base-uri 'none'");
}

function defaultCardExists(cardId, env) {
  if (!CARD_ID_RE.test(cardId)) return false;
  try {
    const dir = computerRuntimeDir(cardId, { env });
    if (!fs.statSync(path.join(dir, 'request.json')).isFile()) return false;
    if (fs.existsSync(path.join(dir, 'closed'))) return false;
    return true;
  } catch {
    return false;
  }
}

export function readCardRequestMeta(cardId, { env = process.env } = {}) {
  if (!CARD_ID_RE.test(String(cardId || ''))) return null;
  try {
    const dir = computerRuntimeDir(cardId, { env });
    const reqPath = path.join(dir, 'request.json');
    if (!fs.statSync(reqPath).isFile()) return null;
    const req = JSON.parse(fs.readFileSync(reqPath, 'utf8'));
    const closed = fs.existsSync(path.join(dir, 'closed'));
    const ready = fs.existsSync(path.join(dir, 'ready'));
    const formOpen = fs.existsSync(path.join(dir, 'form.sock'));
    const signInOpen = fs.existsSync(path.join(dir, 'sign-in.sock'));
    return {
      cardId,
      dir,
      url: typeof req?.url === 'string' ? req.url : null,
      workspace: typeof req?.workspace === 'string' ? req.workspace : 'local',
      assisted: Boolean(req?.assisted),
      form: Boolean(req?.form),
      backend: typeof req?.backend === 'string' ? req.backend : 'host-isolated',
      microvm: req?.microvm && typeof req.microvm === 'object' ? req.microvm : null,
      ready,
      closed,
      formOpen,
      signInOpen,
    };
  } catch {
    return null;
  }
}

export function createComputerCardViewer({
  rootDir,
  stateDir = null,
  accessPath = (file) => file,
  env = process.env,
  spawnImpl = spawn,
  cardExists = null,
  streamSpawner = null,
  pythonBin = null,
} = {}) {
  const computerDir = path.join(rootDir, 'tui', 'computer');
  const hostPy = path.join(computerDir, 'host.py');
  const resolvedPython = pythonBin || env?.TEHARNESS_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const wsMod = require(path.join(computerDir, 'ws', 'index.js'));
  const wss = new wsMod.WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
  const sessionsFile = typeof stateDir === 'string' && stateDir ? path.join(stateDir, 'computer-viewer-sessions.json') : null;

  const tickets = new Map();  // openToken -> ticket
  const sessions = new Map(); // mountId -> session
  const bridges = new Map();  // bridgeId -> bridge
  let closed = false;

  const isCardAvailable = (cardId) => {
    if (!CARD_ID_RE.test(String(cardId || ''))) return false;
    if (typeof cardExists === 'function') return Boolean(cardExists(cardId));
    return defaultCardExists(cardId, env);
  };

  function persistSessions() {
    if (!sessionsFile) return;
    let tmp = null;
    try {
      const rows = [];
      for (const s of sessions.values()) {
        rows.push({
          cardId: s.cardId,
          mountId: s.mountId,
          cookiePair: s.cookiePair,
          workspaceId: s.workspaceId ?? null,
          createdAt: s.createdAt,
          lastActiveAt: s.lastActiveAt,
        });
      }
      // The state-folder guard refuses (throws) when the folder was moved or replaced: nothing is written then.
      const target = accessPath(sessionsFile);
      tmp = `${target}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
      fs.writeFileSync(tmp, JSON.stringify({ sessions: rows }) + '\n', { mode: 0o600, flag: 'wx' });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, target);
      tmp = null;
      try { fs.chmodSync(target, 0o600); } catch {}
      for (const s of sessions.values()) {
        s.lastPersistedAt = s.lastActiveAt;
      }
    } catch {
      if (tmp) {
        try {
          const st = fs.lstatSync(tmp);
          if (st.isFile() || st.isSymbolicLink()) fs.unlinkSync(tmp);
        } catch {}
      }
    }
  }

  function touchSession(session) {
    const now = Date.now();
    session.lastActiveAt = now;
    if (now - (session.lastPersistedAt || 0) >= ACTIVITY_PERSIST_INTERVAL_MS) {
      persistSessions();
    }
  }

  if (sessionsFile) {
    try {
      const source = accessPath(sessionsFile);
      if (fs.existsSync(source) && fs.statSync(source).isFile()) {
        const parsed = JSON.parse(fs.readFileSync(source, 'utf8'));
        const now = Date.now();
        for (const row of Array.isArray(parsed?.sessions) ? parsed.sessions : []) {
          if (!row || !CARD_ID_RE.test(String(row.cardId || '')) || !/^[a-f0-9]{48}$/.test(String(row.mountId || ''))) continue;
          if (typeof row.cookiePair !== 'string' || !/^teharness_comp_[a-f0-9]{16}=[a-f0-9]{64}$/.test(row.cookiePair)) continue;
          const lastActiveAt = typeof row.lastActiveAt === 'number'
            ? row.lastActiveAt
            : (typeof row.lastActiveAt === 'string' && row.lastActiveAt.trim() !== '' ? Number(row.lastActiveAt) : NaN);
          if (!Number.isFinite(lastActiveAt) || lastActiveAt <= 0 || lastActiveAt > now || now - lastActiveAt > SESSION_IDLE_MS) continue;
          if (!isCardAvailable(row.cardId)) continue;
          if (sessions.size >= MAX_SESSIONS) break;
          const rawCreatedAt = typeof row.createdAt === 'number'
            ? row.createdAt
            : (typeof row.createdAt === 'string' && row.createdAt.trim() !== '' ? Number(row.createdAt) : NaN);
          const createdAt = Number.isFinite(rawCreatedAt) && rawCreatedAt > 0 && rawCreatedAt <= lastActiveAt
            ? rawCreatedAt
            : lastActiveAt;
          sessions.set(row.mountId, {
            cardId: row.cardId,
            mountId: row.mountId,
            cookiePair: row.cookiePair,
            workspaceId: row.workspaceId ?? null,
            createdAt,
            lastActiveAt,
            lastPersistedAt: lastActiveAt,
            sockets: new Set(),
            children: new Set(),
          });
        }
      }
    } catch {
      // Ignore corrupt or unreadable viewer session cache.
    }
  }

  const spawnCardStream = (cardId) => {
    if (typeof streamSpawner === 'function') {
      return streamSpawner(cardId, { hostPy, pythonBin: resolvedPython, env });
    }
    return spawnImpl(resolvedPython, [hostPy, 'stream', cardId], {
      env,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
  };

  function pruneStale() {
    const now = Date.now();
    for (const [token, ticket] of tickets) {
      if (ticket.expiresAt <= now) tickets.delete(token);
    }
    let removedSession = false;
    for (const [mountId, session] of sessions) {
      if (session.sockets.size === 0 && now - session.lastActiveAt > SESSION_IDLE_MS) {
        sessions.delete(mountId);
        removedSession = true;
      }
    }
    if (removedSession) persistSessions();
    for (const [bridgeId, bridge] of bridges) {
      if (now - bridge.lastActiveAt > BRIDGE_IDLE_MS) {
        closeBridge(bridgeId);
      }
    }
  }

  function mintTicket(cardId, { ttlMs = DEFAULT_TICKET_TTL_MS, workspaceId = null } = {}) {
    pruneStale();
    const id = String(cardId || '').trim();
    if (!CARD_ID_RE.test(id)) {
      return { ok: false, status: 400, error: 'invalid_card_id', message: 'Invalid computer card ID.' };
    }
    if (!isCardAvailable(id)) {
      return {
        ok: false,
        status: 404,
        error: 'computer_card_unavailable',
        message: 'This computer card is unavailable or has already closed.',
      };
    }
    while (tickets.size >= MAX_TICKETS) {
      const oldest = tickets.keys().next().value;
      if (!oldest) break;
      tickets.delete(oldest);
    }
    const openToken = crypto.randomBytes(32).toString('hex');
    const mountId = crypto.randomBytes(24).toString('hex');
    const cookieName = 'teharness_comp_' + crypto.randomBytes(8).toString('hex');
    const cookieVal = crypto.randomBytes(32).toString('hex');
    const expiresAt = Date.now() + Math.max(5_000, Math.min(300_000, Number(ttlMs) || DEFAULT_TICKET_TTL_MS));
    tickets.set(openToken, {
      cardId: id,
      mountId,
      cookiePair: `${cookieName}=${cookieVal}`,
      workspaceId,
      expiresAt,
    });
    return {
      ok: true,
      cardId: id,
      openToken,
      openPath: `/computer/open/${openToken}`,
      mount: `/computer/v/${mountId}`,
      expiresAt,
    };
  }

  function getUsableSession(req, mountId) {
    if (closed) return null;
    pruneStale();
    const session = sessions.get(mountId);
    if (!session || !hasCookiePair(req, session.cookiePair)) return null;
    if (Date.now() - session.lastActiveAt > SESSION_IDLE_MS) return null;
    if (!isCardAvailable(session.cardId)) return null;
    return session;
  }

  function handleHttp(req, res, pathname) {
    const openMatch = OPEN_TOKEN_RE.exec(pathname);
    if (openMatch) {
      setViewerHeaders(res);
      if (closed) {
        res.writeHead(403);
        res.end();
        return true;
      }
      if (req.method !== 'GET') {
        res.writeHead(405);
        res.end();
        return true;
      }
      pruneStale();
      const token = openMatch[1];
      const ticket = tickets.get(token);
      if (!ticket || ticket.expiresAt <= Date.now()) {
        tickets.delete(token);
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('This computer viewer link has expired. Reopen the Computer card from chat.');
        return true;
      }
      tickets.delete(token);
      if (!isCardAvailable(ticket.cardId)) {
        res.writeHead(410, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('This computer card has closed.');
        return true;
      }
      while (sessions.size >= MAX_SESSIONS) {
        const oldestKey = sessions.keys().next().value;
        if (!oldestKey) break;
        const old = sessions.get(oldestKey);
        if (old) {
          for (const client of old.sockets) { try { client.terminate(); } catch {} }
          for (const child of old.children) { try { child.kill(); } catch {} }
        }
        sessions.delete(oldestKey);
      }
      const now = Date.now();
      sessions.set(ticket.mountId, {
        cardId: ticket.cardId,
        mountId: ticket.mountId,
        cookiePair: ticket.cookiePair,
        workspaceId: ticket.workspaceId,
        createdAt: now,
        lastActiveAt: now,
        lastPersistedAt: now,
        sockets: new Set(),
        children: new Set(),
      });
      persistSessions();
      const mount = `/computer/v/${ticket.mountId}`;
      res.setHeader('Set-Cookie', `${ticket.cookiePair}; Path=${mount}/; HttpOnly; SameSite=Strict`);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><title>Opening computer</title><script>location.replace("${mount}/")</script>`);
      return true;
    }

    const viewMatch = VIEW_ROUTE_RE.exec(pathname);
    if (!viewMatch) return false;
    setViewerHeaders(res);
    const mountId = viewMatch[1];
    const subRoute = viewMatch[2];
    const session = getUsableSession(req, mountId);
    if (!session) {
      res.writeHead(403);
      res.end();
      return true;
    }

    if (req.method === 'POST' && subRoute === '/ready') {
      const expectedOrigin = `http://${req.headers.host}`;
      if (req.headers.origin && req.headers.origin !== expectedOrigin) {
        res.writeHead(403);
        res.end();
        return true;
      }
      touchSession(session);
      res.writeHead(204);
      res.end();
      return true;
    }

    if (req.method !== 'GET') {
      res.writeHead(405);
      res.end();
      return true;
    }

    touchSession(session);

    const relAsset = Object.hasOwn(FIXED_ASSETS, subRoute)
      ? FIXED_ASSETS[subRoute]
      : (/^\/novnc\/(core|vendor)\/(?:[\w-]+\/)*[\w.-]+\.js$/.test(subRoute) ? subRoute.slice(1) : null);
    if (!relAsset) {
      res.writeHead(404);
      res.end();
      return true;
    }

    const resolved = path.resolve(computerDir, relAsset);
    if (!resolved.startsWith(computerDir + path.sep)) {
      res.writeHead(403);
      res.end();
      return true;
    }
    try {
      const bytes = fs.readFileSync(resolved);
      const mime = ASSET_MIME[path.extname(resolved)] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': mime });
      res.end(bytes);
    } catch {
      res.writeHead(404);
      res.end();
    }
    return true;
  }

  function handleUpgrade(req, socket, head) {
    if (closed) {
      try { socket.destroy(); } catch {}
      return true;
    }
    const pathname = (() => {
      try { return new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`).pathname; }
      catch { return ''; }
    })();
    const match = WS_ROUTE_RE.exec(pathname);
    if (!match) return false;

    const remoteAddr = req.socket?.remoteAddress || '';
    const forwarded = Boolean(req.headers.forwarded || req.headers['x-forwarded-for']
      || req.headers['x-forwarded-host'] || req.headers['x-forwarded-proto']);
    const expectedOrigin = `http://${req.headers.host}`;
    const mountId = match[1];
    const session = getUsableSession(req, mountId);
    if (!isLoopbackAddress(remoteAddr) || forwarded || !req.headers.host
        || req.headers.origin !== expectedOrigin
        || !session) {
      try { socket.destroy(); } catch {}
      return true;
    }

    wss.handleUpgrade(req, socket, head, (client) => {
      touchSession(session);
      session.sockets.add(client);
      let child = null;
      let stream = null;
      let tornDown = false;
      const pingTimer = setInterval(() => {
        if (tornDown) return;
        if (!isCardAvailable(session.cardId)) {
          teardown();
          return;
        }
        touchSession(session);
        try {
          if (client.readyState === 1) client.ping();
        } catch {}
      }, 25_000);
      pingTimer.unref?.();
      const teardown = () => {
        if (tornDown) return;
        tornDown = true;
        clearInterval(pingTimer);
        session.sockets.delete(client);
        if (!closed && sessions.has(session.mountId) && isCardAvailable(session.cardId)) {
          touchSession(session);
        }
        if (child) {
          session.children.delete(child);
          try { child.kill(); } catch {}
        }
        try { client.terminate(); } catch {}
      };
      client.on('message', () => {
        if (!tornDown && !closed && isCardAvailable(session.cardId)) {
          touchSession(session);
        }
      });
      try {
        stream = wsMod.createWebSocketStream(client);
        child = spawnCardStream(session.cardId);
        session.children.add(child);
      } catch {
        teardown();
        return;
      }
      child.once('error', teardown);
      child.once('exit', teardown);
      child.stdin?.on('error', teardown);
      child.stdout?.on('error', teardown);
      stream.on('error', teardown);
      stream.once('close', teardown);
      stream.once('end', teardown);
      client.once('close', teardown);
      stream.pipe(child.stdin);
      child.stdout.pipe(stream);
    });
    return true;
  }

  // HTTP RFB bridge for Connect-relayed TUI sessions (which proxy /api/* over Connect HTTP
  // without raw TCP WebSocket upgrade). Same operator auth as /api/computer/viewer-ticket.
  function openBridge(cardId) {
    pruneStale();
    const id = String(cardId || '').trim();
    if (!CARD_ID_RE.test(id)) {
      return { ok: false, status: 400, error: 'invalid_card_id', message: 'Invalid computer card ID.' };
    }
    if (!isCardAvailable(id)) {
      return { ok: false, status: 404, error: 'computer_card_unavailable', message: 'This computer card is unavailable or has closed.' };
    }
    while (bridges.size >= MAX_BRIDGES) {
      const oldest = bridges.keys().next().value;
      if (!oldest) break;
      closeBridge(oldest);
    }
    let child;
    try {
      child = spawnCardStream(id);
    } catch (err) {
      return { ok: false, status: 500, error: 'stream_spawn_failed', message: err?.message || 'Could not start computer stream.' };
    }
    const bridgeId = crypto.randomBytes(16).toString('hex');
    const bridge = {
      bridgeId,
      cardId: id,
      child,
      chunks: [],
      bufferedBytes: 0,
      stdoutPaused: false,
      readSeq: 0,
      lastSentSeq: 0,
      lastSentBuf: null,
      lastWriteSeq: 0,
      waiters: new Set(),
      ended: false,
      lastActiveAt: Date.now(),
    };
    const wakeAll = () => {
      for (const fn of bridge.waiters) fn();
      bridge.waiters.clear();
    };
    child.stdout?.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (bridge.bufferedBytes + buf.length > MAX_BRIDGE_HARD_CAP_BYTES) {
        bridge.ended = true;
        try { child.kill(); } catch {}
        wakeAll();
        return;
      }
      bridge.chunks.push(buf);
      bridge.bufferedBytes += buf.length;
      if (!bridge.stdoutPaused && bridge.bufferedBytes >= BRIDGE_HIGH_WATER_BYTES) {
        bridge.stdoutPaused = true;
        try { child.stdout.pause(); } catch {}
      }
      bridge.lastActiveAt = Date.now();
      wakeAll();
    });
    const onEnd = () => {
      bridge.ended = true;
      wakeAll();
    };
    child.once('error', onEnd);
    child.once('exit', onEnd);
    child.stdout?.once('end', onEnd);
    child.stdin?.on('error', onEnd);
    bridges.set(bridgeId, bridge);
    return { ok: true, bridgeId, cardId: id };
  }

  function drainBridgeSlice(bridge, maxBytes) {
    if (!bridge.chunks.length) return Buffer.alloc(0);
    const picked = [];
    let total = 0;
    while (bridge.chunks.length && total < maxBytes) {
      const head = bridge.chunks[0];
      const room = maxBytes - total;
      if (head.length <= room) {
        picked.push(bridge.chunks.shift());
        total += head.length;
      } else {
        picked.push(head.subarray(0, room));
        bridge.chunks[0] = head.subarray(room);
        total += room;
      }
    }
    bridge.bufferedBytes = Math.max(0, bridge.bufferedBytes - total);
    if (bridge.stdoutPaused && bridge.bufferedBytes <= BRIDGE_LOW_WATER_BYTES && !bridge.ended) {
      bridge.stdoutPaused = false;
      try { bridge.child?.stdout?.resume(); } catch {}
    }
    return picked.length === 1 ? picked[0] : Buffer.concat(picked, total);
  }

  async function ioBridge(bridgeId, { writeB64 = '', writeSeq = null, ackSeq = null, waitMs = 1500 } = {}) {
    pruneStale();
    if (!BRIDGE_ID_RE.test(String(bridgeId || ''))) {
      return { ok: false, status: 400, error: 'invalid_bridge_id', message: 'Invalid bridge ID.' };
    }
    const bridge = bridges.get(bridgeId);
    if (!bridge) {
      return { ok: false, status: 404, error: 'bridge_not_found', message: 'Computer stream bridge closed or expired.' };
    }
    bridge.lastActiveAt = Date.now();
    if (typeof writeB64 === 'string' && writeB64.length > 0) {
      const hasSeq = Number.isInteger(writeSeq) && writeSeq > 0;
      if (!hasSeq || writeSeq > bridge.lastWriteSeq) {
        const buf = Buffer.from(writeB64, 'base64');
        if (buf.length > MAX_BRIDGE_WRITE_BYTES) {
          return { ok: false, status: 413, error: 'chunk_too_large', message: 'Bridge write chunk too large.' };
        }
        if (hasSeq) bridge.lastWriteSeq = writeSeq;
        if (!bridge.ended && bridge.child?.stdin?.writable) {
          try { bridge.child.stdin.write(buf); } catch { bridge.ended = true; }
        }
      }
    }

    const useAck = Number.isInteger(ackSeq) && ackSeq >= 0;
    if (useAck && ackSeq < bridge.lastSentSeq && bridge.lastSentBuf) {
      const replay = bridge.lastSentBuf;
      const hasMore = bridge.bufferedBytes > 0;
      const ended = Boolean(bridge.ended) && !hasMore;
      return { ok: true, bridgeId, seq: bridge.lastSentSeq, dataB64: replay.toString('base64'), hasMore, ended };
    }
    if (useAck && ackSeq >= bridge.lastSentSeq) {
      bridge.lastSentBuf = null;
    }

    const boundedWait = Math.max(0, Math.min(10_000, Number(waitMs) || 0));
    if (bridge.chunks.length === 0 && !bridge.ended && boundedWait > 0) {
      await new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          bridge.waiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, boundedWait);
        timer.unref?.();
        bridge.waiters.add(done);
      });
    }
    const out = drainBridgeSlice(bridge, MAX_BRIDGE_IO_RETURN_BYTES);
    bridge.lastActiveAt = Date.now();
    let seq = bridge.lastSentSeq;
    if (out.length > 0) {
      seq = ++bridge.readSeq;
      bridge.lastSentSeq = seq;
      bridge.lastSentBuf = useAck ? out : null;
    }
    const hasMore = bridge.bufferedBytes > 0;
    const ended = Boolean(bridge.ended) && !hasMore;
    if (ended && (!useAck || out.length === 0)) closeBridge(bridgeId);
    return { ok: true, bridgeId, seq, dataB64: out.toString('base64'), hasMore, ended };
  }

  function closeBridge(bridgeId) {
    const bridge = bridges.get(bridgeId);
    if (!bridge) return false;
    bridges.delete(bridgeId);
    bridge.ended = true;
    for (const fn of bridge.waiters) fn();
    bridge.waiters.clear();
    try { bridge.child?.kill(); } catch {}
    return true;
  }

  function closeAll() {
    if (closed) return;
    pruneStale();
    const now = Date.now();
    for (const session of sessions.values()) {
      if (session.sockets.size > 0 && isCardAvailable(session.cardId)) {
        session.lastActiveAt = now;
      }
    }
    persistSessions();
    closed = true;
    tickets.clear();
    for (const session of sessions.values()) {
      for (const client of session.sockets) { try { client.terminate(); } catch {} }
      for (const child of session.children) { try { child.kill(); } catch {} }
      session.sockets.clear();
      session.children.clear();
    }
    sessions.clear();
    for (const bridgeId of [...bridges.keys()]) closeBridge(bridgeId);
    try { wss.close(); } catch {}
  }

  return Object.freeze({
    isCardAvailable,
    mintTicket,
    handleHttp,
    handleUpgrade,
    openBridge,
    ioBridge,
    closeBridge,
    closeAll,
  });
}
