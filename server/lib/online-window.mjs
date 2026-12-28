// This computer's TEHarness, opened on the website by the person whose account it is connected to.
//
// Once this is allowed, which is kept beside the connection's own files, the hub keeps one outgoing connection to the
// website, which says that this computer is on and whether a browser may ask for it. When one does, the website says so
// there, and this module opens a second outgoing connection for that one browser: it proves which computer this is and
// agrees on a key with the browser (window-seal.mjs).
//
// The website alone cannot open this computer. Every browser has a key of its own, and this computer opens only for the
// keys its owner has allowed: a browser that comes for the first time shows six digits, and the owner types them here, in
// `teharness connect` or with `/connect 123456` in TEHarness. Then the browser opens either a TUI window (tui-window.mjs)
// or a sealed GUI loopback hub bridge (`{ open: { mode: 'gui' } }`) that injects the local operator token strictly
// server-side without ever revealing it to the page or the relay.
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { connectStateDir, ensureIdentity, privateWrite, readGrant } from './connect-pairing.mjs';
import { isHubPath } from './hub-proxy.mjs';
import { createTuiWindows } from './tui-window.mjs';
import { fromComputer } from './window-seal.mjs';

const { WebSocket } = createRequire(import.meta.url)('../../tui/computer/ws/index.js');
const LOOK_MS = 2_000;               // how soon a new answer, a new connection or a removed one is noticed
const ANSWER_MS = 15_000;
const SILENT_MS = 75_000;            // the website says something at least every 30 seconds
const MOST_WINDOWS = 6;
const MOST_TEXT = 900_000;           // the website passes on messages of up to 1 MiB
const TAKEN = 4409;                  // another program on this computer is connected in its place, such as the older helper
const NOT_NOW = new Set([4401, 4403, TAKEN]);   // the first two: removed from its account

// -- sealed GUI bridge limits & header filters -----------------------------------------------------------------------

const GUI_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
const GUI_PASSED_HEADERS = new Set(['accept', 'content-type', 'if-none-match', 'last-event-id']);
const GUI_BLOCKED_TEHARNESS_HEADERS = new Set(['x-teharness-operator', 'x-teharness-teci', 'x-teharness-offload', 'x-teharness-run-token']);
const GUI_HOP_HEADERS = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'set-cookie']);
const GUI_MAX_HTTP_IN_FLIGHT = 16;
const GUI_MAX_SSE_STREAMS = 4;
const GUI_MAX_REQ_BYTES = 4 * 1024 * 1024;
const GUI_MAX_RES_BYTES = 8 * 1024 * 1024;
const GUI_HTTP_TIMEOUT_MS = 30_000;
const GUI_CHUNK_BYTES = 384 * 1023;   // divisible by 3 so base64 chunks stay padding-free and well under 512 KiB
const GUI_UTF8_CHUNK_CHARS = 384 * 1024;

// -- the answer -------------------------------------------------------------------------------------------------------

const DIGITS_MS = 5 * 60_000;        // how long a browser waits for its digits to be typed
const MOST_ASKING = 3;
const MOST_WRONG = 3;                // after so many wrong entries every browser that waits has to ask anew
const UNUSED_MS = 30 * 24 * 3600_000;   // a browser that stayed away this long is asked for its digits again
const MOST_CALLS = 12;               // connections for browsers at the same time, whatever the website asks for
const CUT_MS = 2_000;                // for the goodbye when a window is ended from here

const answerFile = (stateDir) => path.join(stateDir, 'browser.json');
const place = (folder) => { try { return fs.realpathSync.native(folder); } catch { return folder; } };
const readAnswer = (stateDir) => { try { return JSON.parse(fs.readFileSync(answerFile(stateDir), 'utf8')); } catch { return null; } };
/**
 * May a browser open this computer? true, false, or null when that has not been asked for this connection. `home` is the
 * state folder of the TEHarness it is about: a second one on this computer has no part in it.
 */
export function browserAllowed({ stateDir = connectStateDir(), home = null, grant = readGrant({ stateDir }) } = {}) {
  const answer = readAnswer(stateDir);
  return grant && answer?.pairId === grant.pairId && (!home || answer.home === place(home)) ? answer.allowed === true : null;
}
/** Keeps the answer for this connection. A computer that is connected anew is asked again. */
export function allowBrowser(allowed, { stateDir = connectStateDir(), home = readAnswer(stateDir)?.home, grant = readGrant({ stateDir }) }) {
  if (grant) privateWrite(answerFile(stateDir), JSON.stringify({ pairId: grant.pairId, home: home && place(home), allowed: allowed === true }));
  return Boolean(grant);
}

const browsersFile = (stateDir) => path.join(stateDir, 'browsers.json');
/** The browsers that may open this computer: [{ id, key, name, allowedAt, usedAt }]. They belong to this one connection. */
export function allowedBrowsers({ stateDir = connectStateDir(), grant = readGrant({ stateDir }) } = {}) {
  try {
    const kept = JSON.parse(fs.readFileSync(browsersFile(stateDir), 'utf8'));
    return grant && kept.pairId === grant.pairId ? kept.browsers.filter((one) => Date.now() - one.usedAt < UNUSED_MS) : [];
  } catch { return []; }
}
const keepBrowsers = (stateDir, grant, browsers) => privateWrite(browsersFile(stateDir), JSON.stringify({ pairId: grant.pairId, browsers }));
/** What a website calls a browser goes to a terminal: plain letters only. */
const plain = (name) => String(name || '').replace(/[^\x20-\x7e]/g, '').slice(0, 60) || 'A browser';

function isTextContentType(ct) {
  const low = String(ct || '').toLowerCase().split(';')[0].trim();
  return !low || low.startsWith('text/') || low === 'application/json' || low.endsWith('+json')
    || low === 'application/javascript' || low === 'application/xml' || low.endsWith('+xml');
}

function parseSafeHubPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.startsWith('/') || rawPath.startsWith('//') || rawPath.startsWith('/\\')) return null;
  let parsed;
  try { parsed = new URL(rawPath, 'http://127.0.0.1'); } catch { return null; }
  if (parsed.origin !== 'http://127.0.0.1') return null;
  if (!isHubPath(parsed.pathname)) return null;
  return parsed;
}

function buildGuiRequestHeaders(rawHeaders, address, operatorToken, extra = {}) {
  const out = { host: address.host, 'x-teharness-client': 'browser window', ...extra };
  if (rawHeaders && typeof rawHeaders === 'object' && !Array.isArray(rawHeaders)) {
    for (const [k, v] of Object.entries(rawHeaders)) {
      const name = String(k || '').toLowerCase().trim();
      if (v === undefined || v === null) continue;
      if (GUI_PASSED_HEADERS.has(name) || (name.startsWith('x-teharness-') && !GUI_BLOCKED_TEHARNESS_HEADERS.has(name) && name !== 'x-teharness-client')) {
        out[name] = String(v).replace(/[\r\n]/g, '');
      }
    }
  }
  if (operatorToken) out.authorization = `Bearer ${operatorToken}`;
  return out;
}

function createGuiBridge({ hub, sendJson, log }) {
  const httpReqs = new Set();
  const sseStreams = new Map();
  let closed = false;

  const sendError = (id, status, error, message) => {
    if (closed) return;
    sendJson({
      t: 'http_res',
      id,
      status,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      body: JSON.stringify({ ok: false, error, message }),
      bodyEncoding: 'utf8',
    });
  };

  function handleHttp(msg) {
    const id = typeof msg.id === 'string' || typeof msg.id === 'number' ? String(msg.id).slice(0, 64) : '';
    if (!id) return;
    const method = String(msg.method || 'GET').toUpperCase();
    if (!GUI_METHODS.has(method)) return sendError(id, 405, 'method_not_allowed', 'Unsupported method.');
    const parsed = parseSafeHubPath(msg.path);
    if (!parsed) return sendError(id, 403, 'forbidden_path', 'This hub path is not accessible from an online GUI session.');
    if (parsed.pathname === '/health' && method !== 'GET' && method !== 'HEAD') {
      return sendError(id, 404, 'not_found', 'Endpoint not found.');
    }
    if (httpReqs.size >= GUI_MAX_HTTP_IN_FLIGHT) {
      return sendError(id, 429, 'too_many_requests', 'Too many concurrent requests.');
    }
    const target = typeof hub === 'function' ? hub() : null;
    if (!target?.url) return sendError(id, 503, 'hub_unavailable', 'The local TEHarness hub is not ready.');

    let bodyBuf = null;
    if (msg.body !== undefined && msg.body !== null && method !== 'GET' && method !== 'HEAD') {
      bodyBuf = msg.bodyEncoding === 'base64'
        ? Buffer.from(String(msg.body), 'base64')
        : Buffer.from(String(msg.body), 'utf8');
      if (bodyBuf.length > GUI_MAX_REQ_BYTES) {
        return sendError(id, 413, 'payload_too_large', 'Request body exceeds online GUI limit.');
      }
    }

    const address = new URL(target.url);
    const via = address.protocol === 'https:' ? https : http;
    const headers = buildGuiRequestHeaders(msg.headers, address, target.operatorToken);
    if (bodyBuf) headers['content-length'] = String(bodyBuf.length);

    let finished = false;
    const ask = via.request(address, { method, path: parsed.pathname + parsed.search, headers, timeout: GUI_HTTP_TIMEOUT_MS }, (answer) => {
      const resHeaders = {};
      for (const [k, v] of Object.entries(answer.headers || {})) {
        const low = k.toLowerCase();
        if (GUI_HOP_HEADERS.has(low) || v === undefined) continue;
        resHeaders[low] = Array.isArray(v) ? v.join(', ') : String(v);
      }
      const chunks = [];
      let total = 0;
      let overflow = false;
      answer.on('data', (chunk) => {
        if (closed || finished) return;
        total += chunk.length;
        if (total > GUI_MAX_RES_BYTES) {
          overflow = true;
          finished = true;
          ask.destroy();
          sendError(id, 502, 'response_too_large', 'Hub response exceeded 8 MiB online GUI limit.');
          return;
        }
        chunks.push(chunk);
      });
      answer.on('error', (err) => {
        if (closed || finished) return;
        finished = true;
        sendError(id, 502, 'hub_unreachable', err?.message || 'Hub response failed.');
      });
      answer.on('end', () => {
        if (closed || finished || overflow) return;
        finished = true;
        const raw = Buffer.concat(chunks);
        const bodyEncoding = isTextContentType(resHeaders['content-type']) ? 'utf8' : 'base64';
        if (raw.length <= GUI_CHUNK_BYTES) {
          sendJson({
            t: 'http_res',
            id,
            status: answer.statusCode || 502,
            headers: resHeaders,
            body: bodyEncoding === 'utf8' ? raw.toString('utf8') : raw.toString('base64'),
            bodyEncoding,
          });
          return;
        }
        sendJson({ t: 'http_start', id, status: answer.statusCode || 502, headers: resHeaders, bodyEncoding });
        if (bodyEncoding === 'utf8') {
          const text = raw.toString('utf8');
          for (let offset = 0; offset < text.length; offset += GUI_UTF8_CHUNK_CHARS) {
            if (closed) return;
            sendJson({ t: 'http_chunk', id, chunk: text.slice(offset, offset + GUI_UTF8_CHUNK_CHARS) });
          }
        } else {
          for (let offset = 0; offset < raw.length; offset += GUI_CHUNK_BYTES) {
            if (closed) return;
            sendJson({ t: 'http_chunk', id, chunk: raw.subarray(offset, offset + GUI_CHUNK_BYTES).toString('base64') });
          }
        }
        sendJson({ t: 'http_end', id });
      });
    });
    httpReqs.add(ask);
    ask.on('close', () => httpReqs.delete(ask));
    ask.on('timeout', () => {
      if (!finished) {
        finished = true;
        sendError(id, 504, 'hub_timeout', 'Hub request timed out.');
      }
      ask.destroy();
    });
    ask.on('error', (err) => {
      if (!closed && !finished) {
        finished = true;
        sendError(id, 502, 'hub_unreachable', err?.code || err?.message || 'Hub unreachable.');
      }
    });
    if (bodyBuf) ask.end(bodyBuf); else ask.end();
  }

  function closeSse(id) {
    const entry = sseStreams.get(id);
    if (!entry) return;
    sseStreams.delete(id);
    try { entry.req.destroy(); } catch {}
  }

  function handleSseOpen(msg) {
    const id = typeof msg.id === 'string' || typeof msg.id === 'number' ? String(msg.id).slice(0, 64) : '';
    if (!id) return;
    closeSse(id);
    const parsed = parseSafeHubPath(msg.path);
    if (!parsed) return sendJson({ t: 'sse_end', id, reason: 'forbidden_path' });
    if (sseStreams.size >= GUI_MAX_SSE_STREAMS) return sendJson({ t: 'sse_end', id, reason: 'too_many_streams' });
    const target = typeof hub === 'function' ? hub() : null;
    if (!target?.url) return sendJson({ t: 'sse_end', id, reason: 'hub_unavailable' });

    const address = new URL(target.url);
    const via = address.protocol === 'https:' ? https : http;
    const headers = buildGuiRequestHeaders(
      msg.lastEventId ? { 'last-event-id': msg.lastEventId } : null,
      address,
      target.operatorToken,
      { accept: 'text/event-stream' },
    );
    const decoder = new StringDecoder('utf8');
    let ended = false;
    const finish = (reason) => {
      if (ended) return;
      ended = true;
      sseStreams.delete(id);
      if (!closed) {
        const tail = decoder.end();
        if (tail) sendJson({ t: 'sse_data', id, chunk: tail });
        sendJson({ t: 'sse_end', id, ...(reason ? { reason } : {}) });
      }
    };

    const req = via.request(address, { method: 'GET', path: parsed.pathname + parsed.search, headers }, (answer) => {
      if (closed || ended) { answer.resume(); return; }
      const status = answer.statusCode || 502;
      sendJson({ t: 'sse_open', id, status });
      if (status !== 200) {
        answer.resume();
        finish(`http_${status}`);
        return;
      }
      answer.on('data', (buf) => {
        if (closed || ended) return;
        const text = decoder.write(buf);
        if (!text) return;
        for (let offset = 0; offset < text.length; offset += GUI_UTF8_CHUNK_CHARS) {
          if (closed || ended) return;
          sendJson({ t: 'sse_data', id, chunk: text.slice(offset, offset + GUI_UTF8_CHUNK_CHARS) });
        }
      });
      answer.on('end', () => finish('eof'));
      answer.on('close', () => finish('closed'));
      answer.on('error', (err) => finish(err?.code || 'stream_error'));
    });
    sseStreams.set(id, { req });
    req.setNoDelay(true);
    req.on('error', (err) => finish(err?.code || 'hub_unreachable'));
    req.end();
  }

  sendJson({ t: 'ready', mode: 'gui' });

  return {
    handle(data) {
      if (closed || typeof data !== 'string') return;
      let msg;
      try { msg = JSON.parse(data); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.t === 'ping') return sendJson({ t: 'pong' });
      if (msg.t === 'http') return handleHttp(msg);
      if (msg.t === 'sse_open') return handleSseOpen(msg);
      if (msg.t === 'sse_close') {
        const id = typeof msg.id === 'string' || typeof msg.id === 'number' ? String(msg.id).slice(0, 64) : '';
        if (id) closeSse(id);
      }
    },
    close() {
      if (closed) return;
      closed = true;
      for (const req of httpReqs) { try { req.destroy(); } catch {} }
      httpReqs.clear();
      for (const { req } of sseStreams.values()) { try { req.destroy(); } catch {} }
      sseStreams.clear();
    },
  };
}

// -- the connections --------------------------------------------------------------------------------------------------

/**
 * tui()       what each TUI window starts, as for createTuiWindows.
 * hub()       optional: `{ url, operatorToken }` for sealed online GUI sessions (`{ open: { mode: 'gui' } }`).
 * folder      private folder for its windows.
 * home        the hub's own state folder.
 * onChange()  called when a browser has opened or left this computer.
 */
export function createOnlineWindows({ tui, hub = null, folder, home, stateDir = connectStateDir(), onChange = () => {}, log = (line) => console.error(`[teharness online] ${line}`) }) {
  const open = new Map();            // the socket of each open window -> { browser, key, since, started, mode, gui }
  const asking = new Map();          // the socket of each browser that waits for its digits -> { browser, key, digits, since, begin, refuse }
  let calls = 0;
  let line = null, lineFor = '', allowed = null, retry = null, tries = 0, lost = 0, usedAt = 0, windows = null, timer = null, lookedAt = 0;

  const grantNow = () => { try { return readGrant({ stateDir }); } catch { return null; } };   // unreadable: as if not connected
  const dialer = (grant, address, headers = {}) => {
    const socket = new WebSocket(grant.origin.replace(/^http/, 'ws') + address, { headers, perMessageDeflate: false, handshakeTimeout: ANSWER_MS, maxPayload: 1024 * 1024 });
    let silent;
    const heard = () => { clearTimeout(silent); silent = setTimeout(() => socket.terminate(), SILENT_MS); silent.unref(); };
    heard();
    for (const sign of ['open', 'ping', 'message']) socket.on(sign, heard);
    socket.on('error', () => {});    // 'close' follows
    socket.on('close', () => clearTimeout(silent));
    return socket;
  };
  const say = (frame) => { if (line?.ready) line.send(JSON.stringify({ v: 1, ...frame })); };
  const sayState = () => say({ t: 'state', paused: false, folder: '', workAllowed: false, window: allowed === true });

  const nameOf = (grant) => grant.origin + grant.deviceToken;
  /** Makes the connection fit what the files say now. */
  function look() {
    if (!timer) return;              // not started yet, or stopped
    if (lookedAt && Date.now() - lookedAt > 20_000) {   // this computer slept: its connections are gone, and its person is here again
      usedAt = Date.now();
      for (const socket of [line, ...open.keys(), ...asking.keys()]) socket?.terminate();
    }
    lookedAt = Date.now();
    const grant = grantNow(), answer = browserAllowed({ stateDir, home, grant }), wanted = answer === null ? '' : nameOf(grant);
    if (wanted !== lineFor) { drop(); lineFor = wanted; tries = 0; }
    if (answer !== allowed) {
      allowed = answer;
      sayState();
      if (!allowed) closeAll();
    }
    if (wanted && !line && !retry) dial(grant);
  }
  function drop() {
    clearTimeout(retry); retry = null;
    closeAll();
    const old = line; line = null;
    old?.close();
  }

  function dial(grant) {
    const socket = line = dialer(grant, '/api/connect/device/socket');
    socket.on('message', (data) => {
      let frame;
      try { frame = JSON.parse(data); } catch { return; }
      if (frame.t === 'challenge') {
        const said = ['tesi-device-v1', grant.pairId, crypto.createHash('sha256').update(grant.deviceToken).digest('hex'), frame.nonce].join('\n');
        socket.send(JSON.stringify({ t: 'hello', v: 1, pairId: grant.pairId, deviceToken: grant.deviceToken, nonce: frame.nonce, signature: sign(said).toString('base64') }));
      }
      if (frame.t === 'ready') { socket.ready = true; tries = 0; sayState(); }
      if (frame.t === 'req') say({ t: 'res', id: frame.id, ok: false, error: 'op_unsupported' });   // files and commands are not part of this
      if (frame.t === 'window') openWindow(grant, frame);
    });
    socket.on('close', (code) => {
      if (line !== socket) return;
      line = null;
      lost = code;
      // When the website restarts, every computer loses its connection in the same moment. They come back spread over a
      // minute, but one that somebody has open right now returns at once.
      const wait = NOT_NOW.has(code) ? 600_000
        : open.size || Date.now() - usedAt < 10_000 ? 1_000 + Math.random() * 2_000
          : socket.ready ? Math.random() * 60_000
            : Math.min(300_000, 5_000 * 2 ** tries++) * (0.5 + Math.random() / 2);
      retry = setTimeout(() => { retry = null; look(); }, wait);
      retry.unref();
    });
  }
  const sign = (bytes) => crypto.sign(null, Buffer.from(bytes), ensureIdentity({ stateDir }).privateKey);

  function openWindow(grant, { ticket, account, browser }) {
    // The website has checked who is signed in. This computer checks what it can itself: the account it is connected to, and
    // the key of the browser.
    if (!allowed || typeof ticket !== 'string' || account !== grant.account || calls >= MOST_CALLS) return;
    calls += 1;
    const socket = dialer(grant, '/api/connect/device/window', { authorization: `Device ${grant.deviceToken}`, 'x-connect-window': ticket });
    const page = new EventEmitter();
    let sending = 0, closing = false;
    const close = () => { closing = true; if (!sending) socket.close(1000); };   // what was said last still arrives
    const hear = fromComputer({
      computer: grant.pairId,
      sign: async (bytes) => sign(bytes),
      send: (data) => {
        if (socket.readyState === 1) socket.send(data);
        if (sending && --sending === 0 && closing) close();
      },
      ready(seal, { key, digits }) {
        if (!allowed || lineFor !== nameOf(grant)) return socket.close(1000);   // it was turned off in this very moment
        Object.assign(page, { close, terminate: () => socket.terminate(), send(data) {
          sending += 1;
          seal(typeof data === 'string' && data.length > MOST_TEXT ? JSON.stringify({ notice: 'That is too much text to copy into the browser.' }) : data);
        }, sendRaw(data) {
          sending += 1;
          seal(data);
        } });
        const name = plain(browser);
        const begin = () => {
          asking.delete(socket);
          open.set(socket, { browser: name, key, since: Date.now(), started: false, mode: null, gui: null });
          used(grant, key);
          page.send(JSON.stringify({ allowed: true }));
          say({ t: 'opened', ticket });
          onChange();
        };
        if (allowedBrowsers({ stateDir, grant }).some((one) => one.key === key)) return begin();
        const refuse = (why) => { asking.delete(socket); clearTimeout(timer); page.send(JSON.stringify({ refused: why })); close(); onChange(); };
        const timer = setTimeout(refuse, DIGITS_MS, 'late');
        timer.unref();
        socket.on('close', () => { clearTimeout(timer); if (asking.delete(socket)) onChange(); });
        // Two tabs of one browser both wait, and either one's digits open both.
        const before = [...asking.values()], keys = new Set([...before.map((one) => one.key), key]);
        if (keys.size > MOST_ASKING || before.length >= 2 * MOST_ASKING) return refuse('busy');
        asking.set(socket, { browser: name, key, digits, since: Date.now(), begin: () => { clearTimeout(timer); begin(); }, refuse });
        page.send(JSON.stringify({ asking: true }));
        onChange();
      },
      receive: (data) => {
        const mine = open.get(socket);
        if (!mine || mine.over) return;          // a browser that only asks, or that was just sent away, has no say
        if (mine.started) {
          if (mine.mode === 'gui') return mine.gui?.handle(data);
          return page.emit('message', data);
        }
        let opened;
        try { opened = JSON.parse(data)?.open; } catch { opened = null; }
        if (!opened || typeof opened !== 'object') return;
        mine.started = true;
        if (opened.mode === 'gui') {
          if (typeof hub !== 'function') {
            page.sendRaw(JSON.stringify({ t: 'error', error: 'gui_unavailable', message: 'GUI bridge is not enabled on this hub.' }));
            return close();
          }
          mine.mode = 'gui';
          mine.gui = createGuiBridge({ hub, sendJson: (obj) => page.sendRaw(JSON.stringify(obj)), log });
          onChange();
          return;
        }
        mine.mode = 'tui';
        const query = new URLSearchParams(opened);
        windows ??= createTuiWindows({ tui, folder, most: MOST_WINDOWS, log });
        windows.connect(page, query);
        onChange();
      },
      fail: (error) => { log(`a browser window ended: ${error.message}`); socket.terminate(); },
    });
    socket.on('message', hear);
    socket.on('close', (code) => {
      calls -= 1;
      const mine = open.get(socket);
      if (!mine) return;
      open.delete(socket);
      mine.gui?.close();
      usedAt = Date.now();
      used(grant, mine.key);
      page.emit('close', mine.over ? 1001 : code);   // 1001: nobody comes back to this window, so its TUI ends soon
      onChange();
    });
  }
  /** Ends windows now: not one more key counts, also when the other end does not answer the goodbye. */
  function closeAll(which = () => true) {
    for (const [socket, one] of [...asking]) if (which(one)) one.refuse('no');
    for (const [socket, mine] of open) {
      if (mine.over || !which(mine)) continue;
      mine.over = true;
      mine.gui?.close();
      socket.close(1000);
      setTimeout(() => socket.terminate(), CUT_MS).unref();
    }
  }

  // -- which browsers --

  function used(grant, key) {
    const all = allowedBrowsers({ stateDir, grant }), one = all.find((known) => known.key === key);
    if (one) { one.usedAt = Date.now(); keepBrowsers(stateDir, grant, all); }
  }
  let wrong = 0;
  /** The six digits a waiting browser shows, typed on this computer. Returns its name, or null when no waiting browser shows them. */
  function allowDigits(typed) {
    const digits = String(typed).replace(/\D/g, ''), found = [...asking.values()].filter((one) => one.digits === digits), grant = grantNow();
    if (found.length !== 1 || !grant || !allowed) {
      if (asking.size && ++wrong >= MOST_WRONG) { wrong = 0; for (const one of [...asking.values()]) one.refuse('wrong'); }
      return null;
    }
    wrong = 0;
    const [{ key, browser }] = found, now = Date.now();
    keepBrowsers(stateDir, grant, [...allowedBrowsers({ stateDir, grant }).filter((one) => one.key !== key),
      { id: crypto.createHash('sha256').update(key).digest('hex').slice(0, 8), key, name: browser, allowedAt: now, usedAt: now }]);
    for (const one of [...asking.values()]) if (one.key === key) one.begin();
    return browser;
  }
  /** Takes the permission back and closes what that browser has open. */
  function forget(id) {
    const grant = grantNow(), all = allowedBrowsers({ stateDir, grant }), gone = all.find((one) => one.id === id);
    if (!gone) return false;
    keepBrowsers(stateDir, grant, all.filter((one) => one !== gone));
    closeAll((one) => one.key === gone.key);
    onChange();
    return true;
  }

  return {
    start() { timer = setInterval(look, LOOK_MS); timer.unref(); look(); },
    /** The person's answer, given in this TEHarness. False when this computer is not connected to an account. */
    allow(yes) {
      if (!allowBrowser(yes, { stateDir, home, grant: grantNow() })) return false;
      clearTimeout(retry); retry = null;
      look();
      return true;
    },
    allowDigits, forget,
    refuseAsking() { for (const one of [...asking.values()]) one.refuse('no'); },
    waiting: () => [...asking.values()].map(({ browser, since }) => ({ browser, since, account: grantNow()?.account ?? '' })),
    status: () => ({ allowed, account: grantNow()?.account ?? '', asking: [...asking.values()].map(({ browser, since }) => ({ browser, since })),
      browsers: allowedBrowsers({ stateDir, grant: grantNow() }).map(({ id, name, allowedAt, usedAt }) => ({ id, name, allowedAt, usedAt })), online: Boolean(line?.ready), taken: !line?.ready && lost === TAKEN, address: `${grantNow()?.origin ?? ''}/app/`, windows: [...open.values()].map(({ browser, since, mode }) => ({ browser, since, ...(mode ? { mode } : {}) })) }),
    async stop() {
      clearInterval(timer); timer = null;
      allowed = null;                    // no new window from here on
      await windows?.close();            // each hands over what is typed but not sent
      drop();
    },
  };
}
