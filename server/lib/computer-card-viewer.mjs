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
const MAX_BRIDGES = 8;
const DEFAULT_TICKET_TTL_MS = 90_000;
const SESSION_IDLE_MS = 30 * 60_000;
const BRIDGE_IDLE_MS = 90_000;
const MAX_BRIDGE_WRITE_BYTES = 256 * 1024;
const MAX_BRIDGE_BUFFER_BYTES = 2 * 1024 * 1024;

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

  const tickets = new Map();  // openToken -> ticket
  const sessions = new Map(); // mountId -> session
  const bridges = new Map();  // bridgeId -> bridge
  let closed = false;

  const isCardAvailable = (cardId) => {
    if (!CARD_ID_RE.test(String(cardId || ''))) return false;
    if (typeof cardExists === 'function') return Boolean(cardExists(cardId));
    return defaultCardExists(cardId, env);
  };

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
    for (const [mountId, session] of sessions) {
      if (session.sockets.size === 0 && now - session.lastActiveAt > SESSION_IDLE_MS) {
        sessions.delete(mountId);
      }
    }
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

  function handleHttp(req, res, pathname) {
    const openMatch = OPEN_TOKEN_RE.exec(pathname);
    if (openMatch) {
      setViewerHeaders(res);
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
        sockets: new Set(),
        children: new Set(),
      });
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
    const session = sessions.get(mountId);
    if (!session || !hasCookiePair(req, session.cookiePair)) {
      res.writeHead(403);
      res.end();
      return true;
    }
    session.lastActiveAt = Date.now();

    if (req.method === 'POST' && subRoute === '/ready') {
      const expectedOrigin = `http://${req.headers.host}`;
      if (req.headers.origin && req.headers.origin !== expectedOrigin) {
        res.writeHead(403);
        res.end();
        return true;
      }
      res.writeHead(204);
      res.end();
      return true;
    }

    if (req.method !== 'GET') {
      res.writeHead(405);
      res.end();
      return true;
    }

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
    const session = sessions.get(mountId);
    if (!isLoopbackAddress(remoteAddr) || forwarded || !req.headers.host
        || req.headers.origin !== expectedOrigin
        || !session || !hasCookiePair(req, session.cookiePair)
        || !isCardAvailable(session.cardId)) {
      try { socket.destroy(); } catch {}
      return true;
    }

    wss.handleUpgrade(req, socket, head, (client) => {
      session.lastActiveAt = Date.now();
      session.sockets.add(client);
      let child = null;
      let stream = null;
      let tornDown = false;
      const teardown = () => {
        if (tornDown) return;
        tornDown = true;
        session.sockets.delete(client);
        session.lastActiveAt = Date.now();
        if (child) {
          session.children.delete(child);
          try { child.kill(); } catch {}
        }
        try { client.terminate(); } catch {}
      };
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
      if (bridge.bufferedBytes + buf.length > MAX_BRIDGE_BUFFER_BYTES) {
        while (bridge.chunks.length && bridge.bufferedBytes + buf.length > MAX_BRIDGE_BUFFER_BYTES) {
          const dropped = bridge.chunks.shift();
          bridge.bufferedBytes -= dropped.length;
        }
      }
      bridge.chunks.push(buf);
      bridge.bufferedBytes += buf.length;
      bridge.lastActiveAt = Date.now();
      wakeAll();
    });
    const onEnd = () => {
      bridge.ended = true;
      wakeAll();
    };
    child.once('error', onEnd);
    child.once('exit', onEnd);
    child.stdin?.on('error', onEnd);
    bridges.set(bridgeId, bridge);
    return { ok: true, bridgeId, cardId: id };
  }

  async function ioBridge(bridgeId, { writeB64 = '', waitMs = 1500 } = {}) {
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
      const buf = Buffer.from(writeB64, 'base64');
      if (buf.length > MAX_BRIDGE_WRITE_BYTES) {
        return { ok: false, status: 413, error: 'chunk_too_large', message: 'Bridge write chunk too large.' };
      }
      if (!bridge.ended && bridge.child?.stdin?.writable) {
        try { bridge.child.stdin.write(buf); } catch { bridge.ended = true; }
      }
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
    const out = bridge.chunks.length ? Buffer.concat(bridge.chunks) : Buffer.alloc(0);
    bridge.chunks = [];
    bridge.bufferedBytes = 0;
    bridge.lastActiveAt = Date.now();
    const ended = Boolean(bridge.ended);
    if (ended) closeBridge(bridgeId);
    return { ok: true, bridgeId, dataB64: out.toString('base64'), ended };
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
