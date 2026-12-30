// The pages of TEHarness: the GUI at `/` (web/app, built from its own source, see docs/GUI.md), which works with the hub's
// API, and the TUI in a browser window at `/terminal/`. Such a window has a TUI process of its own, started with
// tui/lib/window-terminal.mjs, which stands in for the terminal. This module starts and ends those processes and connects
// them to the page (web/window.js). The hub uses it for every browser; `teharness app` uses it on a computer that has only
// the client, so that the TUI runs where the person sits.
//
// One web socket per window, at /api/window?id=ID&cols=N&rows=N[&view=NAME]. ID is 32 hex digits
// the page chooses and keeps: the same ID gets the same TUI back after a reload or a lost connection.
//   to the page     bytes: what the TUI writes to its screen
//                   text:  {build} {title} {mouse: BOOLEAN} {extended: BOOLEAN} {bell} {copy: TEXT} {open: ADDRESS} {notice: ONE LINE}
//                          {taken} {ended: MESSAGE, quit: BOOLEAN} {ping}
//   from the page   {keys: TEXT} {size: [COLS, ROWS]} {seen: BYTES} {bye}
// `seen` counts the bytes the page has drawn. While too many are still on their way, frames are skipped, and the page
// then gets the newest screen as a whole; so a slow connection shows fewer pictures, never old ones.
// GET /api/window answers {ok: true, page: BUILD}, or says why the hub is not there: {message: ONE LINE}.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { isTrustedLocalRequest } from './local-request-guard.mjs';
import { OPERATOR_TOKEN_ENV } from './operator-auth.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { WebSocketServer } = createRequire(import.meta.url)('../../tui/computer/ws/index.js');
export const TUI_SCRIPT = path.join(ROOT, 'tui', 'teharness-tui.mjs');
// What stands in for the terminal: the release's own, or this one for a TUI of a release that had no windows yet.
const terminalFor = (script) => [path.dirname(script), path.dirname(TUI_SCRIPT)].map((dir) => path.join(dir, 'lib', 'window-terminal.mjs')).find(fs.existsSync);

const AHEAD_BYTES = 256 * 1024;
const PING_MS = 15_000;
const LOST_MS = 45_000;           // a page that says nothing for this long is gone
const CLOSED_GRACE_MS = 10_000;   // a closed page may be a reload
const GOING_AWAY = 1001;          // the browser itself says so when a page goes; Firefox often without the page's {bye}
const LOST_GRACE_MS = 10 * 60_000;   // a lost one may be a computer that sleeps
const PREPARED_MS = 60_000;       // how long a TUI waits for the window it was started for
const count = (value, least, most) => Math.min(most, Math.max(least, Math.floor(Number(value)) || least));
const sizeOf = ([cols, rows]) => [count(cols, 40, 500), count(rows, 12, 300)];

// -- the TUI to start, in a window or in a terminal --------------------------------------------------------------------

/** This install's TUI, or that of the release a link names now: TEHARNESS_TUI_FOLLOW, or sibling `../current` under `releases/`. */
export function currentTuiScript() {
  const follow = process.env.TEHARNESS_TUI_FOLLOW
    || (path.basename(path.dirname(ROOT)) === 'releases'
      ? path.join(path.dirname(path.dirname(ROOT)), 'current')
      : '');
  if (follow) {
    try {
      const script = path.join(fs.realpathSync(follow), 'tui', 'teharness-tui.mjs');
      if (fs.statSync(script).isFile()) return script;
    } catch { /* no link, or it is being switched: keep this build */ }
  }
  return TUI_SCRIPT;
}

/** Its environment for the hub a command works with (openRemoteHubTransport in remote-tui.mjs). The hub's token goes to the
 *  TUI only, which reads it once and removes it: this process may host a hub whose agents inherit its environment.
 *  credentialKey is not secret; it names the saved credential, so the TUI can look the token up again. */
export function tuiEnv({ operatorToken, credentialKey, computerHost } = {}) {
  return {
    ...process.env,
    ...(operatorToken ? { [OPERATOR_TOKEN_ENV]: operatorToken } : {}),
    ...(credentialKey ? { TEHARNESS_HUB_CREDENTIAL_KEY: credentialKey } : {}),
    ...(computerHost ? { TEHARNESS_COMPUTER_HOST: computerHost } : {}),
  };
}

// -- the files of the pages ------------------------------------------------------------------------------------------

const TERMINAL_FILES = [
  ['', 'web/index.html', 'text/html; charset=utf-8'],
  ['window.js', 'web/window.js', 'text/javascript; charset=utf-8'],
  ['window.css', 'web/window.css', 'text/css; charset=utf-8'],
  ['mobile-tui.js', 'web/mobile-tui.js', 'text/javascript; charset=utf-8'],
  ['mobile-tui.css', 'web/mobile-tui.css', 'text/css; charset=utf-8'],
  ['vt-screen.mjs', 'tui/lib/vt-screen.mjs', 'text/javascript; charset=utf-8'],
  ['mono.woff2', 'web/assets/geist-mono-latin-wght-normal.woff2', 'font/woff2'],
  ['sans.woff2', 'web/assets/geist-latin-wght-normal.woff2', 'font/woff2'],
  ['icon.svg', 'web/assets/brand-icon.svg', 'image/svg+xml'],
  ['icon-needs.svg', 'web/assets/brand-icon-needs.svg', 'image/svg+xml'],
];
const APP = 'web/app', TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png', '.webp': 'image/webp', '.ico': 'image/x-icon',
};
const VALID_WINDOW_VIEW = /^[a-z0-9][a-z0-9-]{0,31}$/;
const VALID_WINDOW_LEAD = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const appIndex = (root) => { try { return fs.readFileSync(path.join(root, APP, 'index.html')); } catch { return Buffer.alloc(0); } };   // a release from before the GUI
const readPage = (root) => [...TERMINAL_FILES.map(([, file]) => fs.readFileSync(path.join(root, file))), appIndex(root)];   // the GUI's index names its other files by their content
const buildOf = (bodies) => crypto.createHash('sha256').update(Buffer.concat(bodies)).digest('hex').slice(0, 12);
const bodies = readPage(ROOT), PAGE = new Map(TERMINAL_FILES.map(([name, , type], i) => [`/terminal/${name}`, { type, body: bodies[i] }]));
for (const folder of ['', 'assets/']) {
  const dir = path.join(ROOT, APP, folder);
  if (!fs.existsSync(dir)) continue;
  for (const name of fs.readdirSync(dir)) {
    const type = TYPES[path.extname(name)];
    if (type) PAGE.set(`/${folder}${name === 'index.html' ? '' : name}`, { type, file: path.join(dir, name), lasting: Boolean(folder) });
  }
}
export const PAGE_BUILD = buildOf(bodies);

/** The program that hosts windows in the release that is followed now, when that release has another page. Otherwise null. */
export function newerWindowHost() {
  const root = path.resolve(path.dirname(currentTuiScript()), '..'), script = path.join(root, 'server', 'lib', 'window-host.mjs');
  if (root === ROOT) return null;
  try { return buildOf(readPage(root)) !== PAGE_BUILD && fs.existsSync(script) ? script : null; } catch { return null; }   // a release without windows, or half of one
}

const COMPRESSIBLE_RE = /^(?:text\/|image\/svg\+xml)/;
function readPagePayload(file) {
  if (!file.raw) {
    file.raw = file.body ?? fs.readFileSync(file.file);
    if (COMPRESSIBLE_RE.test(file.type) && file.raw.length >= 1024) {
      try {
        const gz = zlib.gzipSync(file.raw, { level: 6 });
        if (gz.length < file.raw.length) file.gz = gz;
      } catch { /* fall back to uncompressed */ }
    }
  }
  return file;
}

/** Answer a request for a file of the pages. False when it is none of them. */
export function sendPage(req, res, pathname) {
  if (!['GET', 'HEAD'].includes(req.method)) return false;
  if (pathname === '/terminal') {
    const q = typeof req.url === 'string' ? req.url.indexOf('?') : -1;
    const search = q >= 0 ? req.url.slice(q) : '';
    res.writeHead(302, { location: `/terminal/${search}` }).end();
    return true;
  }
  const file = PAGE.get(pathname);
  if (!file) return false;
  readPagePayload(file);
  const useGzip = Boolean(file.gz && /\bgzip\b/i.test(String(req.headers['accept-encoding'] || '')));
  const etag = useGzip ? `"${PAGE_BUILD}-gz"` : `"${PAGE_BUILD}"`;
  const payload = useGzip ? file.gz : file.raw;
  const same = req.headers['if-none-match'] === etag;
  const headers = {
    'content-type': file.type,
    'cache-control': file.lasting ? 'max-age=31536000, immutable' : 'no-cache',
    etag,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy': `default-src 'self'; ${file.body ? "connect-src 'self' ws: wss:" : "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; worker-src 'self' blob:"}; frame-ancestors 'self'; base-uri 'none'; object-src 'none'`,
  };
  if (file.gz) headers.vary = 'Accept-Encoding';
  if (!same) {
    if (useGzip) headers['content-encoding'] = 'gzip';
    headers['content-length'] = String(payload.length);
  }
  res.writeHead(same ? 304 : 200, headers);
  res.end(same || req.method === 'HEAD' ? undefined : payload);
  return true;
}

// -- the windows -----------------------------------------------------------------------------------------------------

/**
 * tui()    what to start: { script, args, env, away }. `away`: true when the person may sit at another computer, 'online'
 *          when addresses in this computer's network do not work for them either.
 * folder   private folder for the start cache and for sessions kept over a restart.
 * most     how many windows there can be at once.
 * onEmpty  called when the last window has ended.
 */
export function createTuiWindows({ tui, folder, most = 24, onEmpty = () => {}, log = (line) => console.error(`[teharness window] ${line}`) }) {
  const windows = new Map();
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
  const kept = (id) => path.join(folder, `${id}.json`);
  let closing = false, next = null;   // a TUI that was started for a window about to open

  function start(win) {
    const { script = TUI_SCRIPT, args, env = process.env, away } = tui();
    const child = win.child = spawn(process.execPath, ['--import', pathToFileURL(terminalFor(script)).href, script, ...args, '--hot-reload', ...win.args], {
      cwd: path.dirname(path.dirname(script)),
      env: { NODE_COMPILE_CACHE: path.join(folder, 'start-cache'), ...env, TERM: 'xterm-256color', COLORTERM: 'truecolor', TEHARNESS_CLIENT: 'browser window',
        TEHARNESS_TUI_RELOAD_IPC: '1', TEHARNESS_WINDOW: JSON.stringify({ size: win.size, away, drawsText: true }) },
      stdio: ['pipe', 'pipe', 'pipe', 'ipc', 'pipe'],
      detached: process.platform !== 'win32',   // a job of its own: signals for the hub's terminal are not meant for it
      windowsHide: true,
    });
    child.stdin.on('error', () => {});
    child.stdio[4].on('error', () => {});
    child.stderr.on('data', (data) => { win.error = String(data).trim().slice(-2000); });
    child.stdout.on('data', (data) => show(win, data));
    child.on('message', (message) => {
      if (message?.type === 'tui:ready') { child.send({ type: 'tui:restore', session: win.session ?? null }, () => {}); win.session = null; }
      if (message?.type === 'tui:reload') win.session = message.session;
      if (message?.window) hear(win, message.window);
    });
    child.on('error', (error) => ended(win, error.message));
    child.on('exit', (code) => {
      if (win.ending) {   // by us; a page that is back just now starts anew
        if (code === 75) keep(win);
        ended(win, null, 0);
      } else if (code === 75) start(win);   // a newer build of the TUI is there: it goes on with the same session
      else ended(win, `TEHarness ${code === 0 ? 'has ended' : 'stopped unexpectedly'}. Press any key to start it again.`, code);
    });
  }

  function ended(win, message, code) {
    if (code !== 0) log(`the TUI of a window ended with code ${code}: ${win.error || 'it said nothing'}`);
    clearTimeout(win.timer);
    if (win === next) next = null;
    if (windows.get(win.id) !== win) return;
    windows.delete(win.id);
    if (message) tell(win, { ended: message, quit: code === 0 });
    win.link?.page.close();
    if (!windows.size) onEmpty();
  }

  /** End the TUI of a window. `keep`: its unsent text stays in the folder and is there again when the page returns. */
  function end(win, keep) {
    win.ending = true;
    win.child.send(keep ? { handOver: true } : { end: true }, () => {});
    win.child.stdio[4].end();   // an open editor ends with it
    setTimeout(() => win.child.kill('SIGKILL'), 3000).unref();
    return new Promise((done) => { win.child.once('exit', done); });
  }

  const tell = (win, message) => win.link?.page.send(JSON.stringify(message));
  // The TUI answers a size with its whole screen; an editor is told by the terminal it runs in.
  const redraw = (win) => (win.editor ? win.child.stdio[4].write(`R ${win.size.join(' ')}\n`) : win.child.send({ size: win.size }, () => {}));

  function hear(win, message) {
    if ('editor' in message) win.editor = message.editor;
    for (const name of ['title', 'mouse', 'extended']) if (name in message) win.state[name] = message[name];
    tell(win, message);
  }

  function show(win, data) {
    const link = win.link, late = link && link.sent - link.seen > AHEAD_BYTES;
    if (!link || link.skipping) return;
    if (late && !win.editor) { link.skipping = true; return; }
    link.sent += data.length;
    link.page.send(data);
    if (late) win.child.stdout.pause();   // an editor cannot draw everything anew, so it waits
  }

  /** A window is about to open: start its TUI now, so that its screen is there sooner. */
  function prepare() {
    if (next || closing || windows.size >= most) return;
    const win = next = { id: null, link: null, size: [150, 43], state: {}, args: [] };
    start(win);
    win.timer = setTimeout(() => { next = null; end(win); }, PREPARED_MS);
  }

  /** Connect a page. `page` is a web socket or anything that has its send, close and terminate, and its message and close events. */
  function connect(page, query) {
    const id = String(query.get('id')), size = sizeOf([query.get('cols'), query.get('rows')]);
    if (closing || !/^[a-f0-9]{32}$/.test(id)) return page.close();
    let win = windows.get(id);
    if (!win && windows.size >= most) { page.send(JSON.stringify({ ended: `${most} windows are open already. Close one, then press any key.` })); return page.close(); }
    const link = { page, sent: 0, seen: 0, skipping: false, heard: Date.now(), bye: false };
    if (win) {
      clearTimeout(win.timer);
      tell(win, { taken: true });   // a copy of the page has it now
      win.link?.page.close();
      Object.assign(win, { link, size });
      win.child.stdout.resume();
      redraw(win);
    } else {
      const args = [];
      const view = String(query.get('view') || '').trim();
      const lead = String(query.get('lead') || '').trim();
      if (VALID_WINDOW_VIEW.test(view)) args.push('--view', view);
      if (VALID_WINDOW_LEAD.test(lead)) args.push('--lead', lead);
      win = { id, link, size, state: {}, args };
      try { win.session = JSON.parse(fs.readFileSync(kept(id), 'utf8')); fs.unlinkSync(kept(id)); } catch { /* nothing was kept */ }
      if (next && !win.session && !win.args.length) {
        clearTimeout(next.timer);
        win = Object.assign(next, { id, link, size });
        next = null;
        redraw(win);
      } else start(win);
      windows.set(id, win);
    }
    tell(win, { build: PAGE_BUILD, ...win.state });
    page.on('message', (data) => {
      link.heard = Date.now();
      let message;
      try { message = JSON.parse(data); } catch { return; }
      if (win.link !== link) return;
      if (typeof message.keys === 'string') win.child.stdin.write(message.keys);
      if (Array.isArray(message.size)) { win.size = sizeOf(message.size); redraw(win); }
      if (message.bye) link.bye = true;
      if (!Number.isFinite(message.seen)) return;
      link.seen = message.seen;
      if (link.seen < link.sent) return;
      win.child.stdout.resume();
      if (link.skipping) { link.skipping = false; redraw(win); }
    });
    page.on('close', (code) => {
      if (win.link !== link) return;
      win.link = null;
      if (windows.get(id) === win) win.timer = setTimeout(end, link.bye || code === GOING_AWAY ? CLOSED_GRACE_MS : LOST_GRACE_MS, win, !link.bye);
    });
    page.on('error', () => {});
  }

  const pulse = setInterval(() => {
    for (const win of windows.values()) {
      if (win.link && Date.now() - win.link.heard > LOST_MS) win.link.page.terminate();
      else tell(win, { ping: true });
    }
  }, PING_MS);
  pulse.unref();

  async function close() {
    closing = true;
    clearInterval(pulse);
    await Promise.all([...[...windows.values()].map((win) => end(win, true)), ...(next ? [end(next)] : [])]);
    for (const client of sockets.clients) client.terminate();
  }

  // A session waits for its page, for a day.
  function keep(win) {
    try { fs.writeFileSync(kept(win.id), JSON.stringify(win.session), { mode: 0o600 }); } catch (error) { log(`the unsent text of a window could not be kept: ${error.message}`); }
    forget();
  }
  function forget() {
    for (const name of fs.readdirSync(folder)) {
      const file = path.join(folder, name);
      try { if (/^[a-f0-9]{32}\.json$/.test(name) && Date.now() - fs.statSync(file).mtimeMs > 24 * 3600_000) fs.unlinkSync(file); } catch { /* gone already */ }
    }
  }
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  forget();

  return {
    connect, prepare, close, get size() { return windows.size; }, get editing() { return [...windows.values()].some((win) => win.editor); },
    /** Take over a web socket request for api/window. `gate` is the hub's sign-in (operator-auth.mjs). */
    upgrade(req, socket, head, { host, gate }) {
      if (!isTrustedLocalRequest(req, host) || !gate.check(req, '/api/window').ok) return socket.destroy();
      return sockets.handleUpgrade(req, socket, head, (page) => connect(page, new URL(req.url, 'http://window').searchParams));
    },
  };
}
