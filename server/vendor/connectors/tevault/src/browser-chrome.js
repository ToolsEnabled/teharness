import { runDomProvisionFlow } from './provision.js';
import { CARD_FILL_SCRIPT } from './card-page.js';
// Chrome/Chromium/Edge fallback driver over loopback CDP (zero dependencies;
// uses Node 22+ built-in WebSocket). Used automatically when Firefox is absent
// (such as TESI customer VMs shipping /opt/tesi/chrome/chrome) or when
// TEAA_VAULT_DRIVER=chrome. Never attaches to the person's everyday browser:
// always spawns a dedicated vault-owned ephemeral profile on 127.0.0.1.
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { resolveVisibleDisplay, findX11WindowId, findFirefox } from './firefox/launch.js';
import { FACTS_SCRIPT, FILL_SCRIPT, CLICK_PASSKEY_SCRIPT, CLICK_SIGN_IN_ENTRY_SCRIPT, CLICK_ALT_AUTH_SCRIPT, CLICK_STAY_SIGNED_IN_SCRIPT, CLICK_CONSENT_SCRIPT, classify } from './firefox/page.js';
import { createFirefoxDriver } from './browser-firefox.js';
import { cookieMatchesSite, normalizeSite, hostMatches, sameRegistrableDomain } from './names.js';
import { validPasskey } from './accounts.js';
import { defaultHome, effectiveOsHome } from './store.js';

function decodeBase64Any(value) {
  const s = String(value || '').trim();
  if (!s) return Buffer.alloc(0);
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  return Buffer.from(padded, 'base64');
}

export function normalizeCdpPasskey(passkey, targetSite = '') {
  if (!validPasskey(passkey)) throw new Error('Invalid passkey record.');
  const rpId = normalizeSite(passkey.rpId);
  if (targetSite) {
    const site = normalizeSite(targetSite);
    const sameRp = hostMatches(site, rpId) || hostMatches(rpId, site) || sameRegistrableDomain(site, rpId);
    /*PASSKEY-RP-GUARD*/
    if (!sameRp) throw new Error('Passkey RP mismatch.');
  }
  const rawKey = passkey.pkcs8.trim();
  const keyObj = rawKey.startsWith('-----BEGIN ')
    ? crypto.createPrivateKey({ key: rawKey, format: 'pem' })
    : crypto.createPrivateKey({ key: decodeBase64Any(rawKey), format: 'der', type: 'pkcs8' });
  const privateKey = keyObj.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  const credBytes = decodeBase64Any(passkey.credentialId);
  if (!credBytes.length) throw new Error('Empty passkey credentialId.');
  const credentialId = credBytes.toString('base64');
  const userBytes = typeof passkey.userHandle === 'string' && passkey.userHandle.trim()
    ? decodeBase64Any(passkey.userHandle)
    : null;
  const userHandle = userBytes && userBytes.length ? userBytes.toString('base64') : null;
  const signCount = Number.isInteger(passkey.signCount) && passkey.signCount >= 0 ? passkey.signCount : 0;
  return { rpId, privateKey, credentialId, credBytes, userHandle, signCount };
}

const LIST_ACCOUNTS_SCRIPT = `async () => {
  const r = await fetch('/ListAccounts?gpsia=1&source=ChromiumBrowser&json=standard', { method: 'POST', credentials: 'include' });
  if (!r.ok) return null;
  const data = JSON.parse(await r.text());
  const rows = Array.isArray(data?.[1]) ? data[1] : null;
  if (!rows) return null;
  const active = [];
  const listed = [];
  for (const row of rows) {
    if (!Array.isArray(row) || typeof row[3] !== 'string') continue;
    listed.push(row[3]);
    if (row[5] === 1 && row[9] === 1) active.push(row[3]);
  }
  return { active, listed };
}`;

export function findChrome(env = process.env) {
  const configured = env.TEAA_VAULT_CHROME || env.TEVAULT_CHROME;
  if (configured && fsSync.existsSync(configured)) {
    return { binary: configured, kind: 'configured' };
  }
  const localAppData = env.LOCALAPPDATA || '';
  const macHome = process.platform === 'darwin' ? effectiveOsHome(env) : '';
  const candidates = {
    linux: [
      '/opt/tesi/chrome/chrome',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
    ],
    darwin: [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Arc.app/Contents/MacOS/Arc',
      ...(macHome ? [path.join(macHome, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome')] : []),
    ],
    win32: [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      ...(localAppData ? [path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe')] : []),
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    ],
  }[process.platform] || [];
  const binary = candidates.find(p => fsSync.existsSync(p));
  if (!binary) throw new Error('Chrome/Edge was not found. Install Chrome/Edge or set TEVAULT_CHROME.');
  return { binary, kind: 'native' };
}

function needsLinuxNestedNoSandbox(binaryPath, env) {
  if (process.platform !== 'linux') return false;
  if (env.TEVAULT_CHROME_NO_SANDBOX === '1') return true;
  // Inside unprivileged user-namespace sandboxes (e.g. bwrap worker containers),
  // NoNewPrivs is 1 and host UID 0 is unmapped (chrome-sandbox appears as 65534/nobody),
  // causing Chrome's setuid/nested-userns helper to abort before CDP starts.
  try {
    const status = fsSync.readFileSync('/proc/self/status', 'utf8');
    if (/^NoNewPrivs:\s*1\b/m.test(status)) return true;
  } catch { /* ignore */ }
  try {
    const realBin = fsSync.realpathSync(binaryPath);
    const sbStat = fsSync.statSync(path.join(path.dirname(realBin), 'chrome-sandbox'));
    if (sbStat.uid === 65534) return true;
  } catch { /* ignore */ }
  return false;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function getJson(url, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
  });
}

function httpJson(url, { method = 'GET', timeoutMs = 3000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, timeout: timeoutMs }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error(`HTTP ${res.statusCode}`));
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.end();
  });
}

function validateLoopbackCdpDoc(doc, filePath) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { refused: true, reason: 'Invalid inline browser CDP descriptor', filePath };
  }
  if (doc.cdpHost !== undefined && doc.cdpHost !== '127.0.0.1') {
    return { refused: true, reason: 'Non-loopback CDP host refused (127.0.0.1 only)', filePath };
  }
  let port = null;
  if (doc.cdpPort !== undefined) {
    if (!Number.isInteger(doc.cdpPort) || doc.cdpPort < 1 || doc.cdpPort > 65535) {
      return { refused: true, reason: 'Invalid CDP port refused', filePath };
    }
    port = doc.cdpPort;
  }
  if (doc.cdpUrl !== undefined) {
    if (typeof doc.cdpUrl !== 'string') {
      return { refused: true, reason: 'Invalid CDP URL refused', filePath };
    }
    let u;
    try { u = new URL(doc.cdpUrl); } catch {
      return { refused: true, reason: 'Malformed CDP URL refused', filePath };
    }
    if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1' || u.username || u.password ||
        (u.pathname && u.pathname !== '/') || u.search || u.hash) {
      return { refused: true, reason: 'Non-loopback CDP URL refused (http://127.0.0.1:<port> only)', filePath };
    }
    const urlPort = Number(u.port);
    if (!Number.isInteger(urlPort) || urlPort < 1 || urlPort > 65535) {
      return { refused: true, reason: 'Missing or invalid CDP URL port refused', filePath };
    }
    if (port !== null && port !== urlPort) {
      return { refused: true, reason: 'Mismatched CDP port and URL refused', filePath };
    }
    port = urlPort;
  }
  if (port === null) {
    return { refused: true, reason: 'Missing loopback CDP port', filePath };
  }
  return {
    cdpHost: '127.0.0.1',
    cdpPort: port,
    cdpUrl: `http://127.0.0.1:${port}`,
    display: typeof doc.display === 'string' && doc.display ? doc.display : null,
    instance: typeof doc.instance === 'string' && doc.instance ? doc.instance : null,
    profileDir: typeof doc.profileDir === 'string' && doc.profileDir ? doc.profileDir : null,
    filePath,
  };
}

// Read loopback-only inline browser CDP descriptor (127.0.0.1 only).
// Strictly respects env.HOME when set so isolated tests never touch owner desktop state.
export function readInlineBrowserCdpFile(env = process.env, { explicitFile = null } = {}) {
  // Owner direction 2026-11-28: TEVault uses its own hidden Firefox/Chrome (shown through TigerVNC only for a
  // person-required step). It never takes over the TESI desktop browser unless a caller asks for it explicitly
  // (cdpFile, TESI_INLINE_BROWSER_CDP_FILE and the like) or sets TESI_INLINE_CDP_AUTODISCOVERY=1.
  const autodiscover = env?.TESI_INLINE_CDP_AUTODISCOVERY === '1'
    && env?.TESI_DISABLE_INLINE_CDP_AUTODISCOVERY !== '1' && env?.TEVAULT_HEADLESS_ONLY !== '1';
  const homeDir = (env && (env.HOME || env.USERPROFILE)) || os.homedir();
  const candidates = [];
  if (explicitFile) candidates.push({ filePath: explicitFile, explicit: true });
  if (env?.TESI_INLINE_BROWSER_CDP_FILE) candidates.push({ filePath: env.TESI_INLINE_BROWSER_CDP_FILE, explicit: true });
  if (env?.TESI_BROWSER_CDP_FILE) candidates.push({ filePath: env.TESI_BROWSER_CDP_FILE, explicit: true });
  if (env?.TEVAULT_INLINE_CDP_FILE) candidates.push({ filePath: env.TEVAULT_INLINE_CDP_FILE, explicit: true });
  if (env?.TEAA_VAULT_INLINE_CDP_FILE) candidates.push({ filePath: env.TEAA_VAULT_INLINE_CDP_FILE, explicit: true });
  const configuredVaultHome = env?.TEVAULT_HOME || env?.TEAA_VAULT_HOME || '';
  if (!explicitFile && autodiscover && configuredVaultHome && path.isAbsolute(configuredVaultHome)) {
    candidates.push({
      filePath: path.join(path.dirname(path.resolve(configuredVaultHome)), 'desktop', 'browser-cdp.json'),
      explicit: false,
    });
  }
  if (!explicitFile && autodiscover && homeDir) {
    candidates.push({
      filePath: path.join(homeDir, '.local', 'state', 'tesi-local-app', 'owner', 'desktop', 'browser-cdp.json'),
      explicit: false,
    });
  }
  for (const { filePath, explicit } of candidates) {
    if (!filePath || !fsSync.existsSync(filePath)) continue;
    let doc;
    try {
      doc = JSON.parse(fsSync.readFileSync(filePath, 'utf8'));
    } catch {
      if (explicit) return { refused: true, reason: 'Unreadable inline browser CDP descriptor', filePath };
      continue;
    }
    const parsed = validateLoopbackCdpDoc(doc, filePath);
    if (parsed.refused) {
      if (explicit) return parsed;
      // Even default file must never silently downgrade a non-loopback URL into anything external.
      return parsed;
    }
    return { ...parsed, explicit };
  }
  return null;
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = new Map();
  }

  connect(timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP connect timeout')), timeoutMs);
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP connect error')); }, { once: true });
      ws.addEventListener('message', ev => {
        let msg;
        try { msg = JSON.parse(String(ev.data)); } catch { return; }
        if (msg.id && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
          else p.resolve(msg.result);
        } else if (msg.method && this.listeners.has(msg.method)) {
          for (const fn of [...this.listeners.get(msg.method)]) {
            try { fn(msg.params || {}); } catch { /* ignore listener errors */ }
          }
        }
      });
      ws.addEventListener('close', () => {
        for (const p of this.pending.values()) {
          clearTimeout(p.timer);
          p.reject(new Error('CDP closed'));
        }
        this.pending.clear();
      });
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(fn);
    return () => this.listeners.get(method)?.delete(fn);
  }

  send(method, params = {}, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== 1) return reject(new Error('CDP not open'));
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  close() {
    try { this.ws?.close(); } catch { /* ignore */ }
    this.listeners.clear();
  }
}

export function toCdpCookie(c) {
  const domain = String(c.domain || '').trim();
  const host = domain.replace(/^\./, '');
  const secure = !!c.secure;
  const out = {
    name: String(c.name || ''),
    value: String(c.value ?? ''),
    domain,
    path: c.path || '/',
    httpOnly: !!c.httpOnly,
    secure,
    url: `${secure ? 'https' : 'http'}://${host}${c.path || '/'}`,
  };
  if (c.sameSite === 'lax') out.sameSite = 'Lax';
  else if (c.sameSite === 'strict') out.sameSite = 'Strict';
  else if (c.sameSite === 'none' && secure) out.sameSite = 'None';
  if (c.expiresMs) out.expires = Math.floor(Number(c.expiresMs) / 1000);
  return out;
}

function fromCdpCookie(c) {
  const ss = typeof c.sameSite === 'string' ? c.sameSite.toLowerCase() : 'default';
  return {
    name: c.name,
    value: c.value ?? '',
    domain: c.domain,
    path: c.path || '/',
    secure: !!c.secure,
    httpOnly: !!c.httpOnly,
    sameSite: ['lax', 'strict', 'none'].includes(ss) ? ss : 'default',
    expiresMs: c.expires && c.expires > 0 ? Math.floor(Number(c.expires) * 1000) : null,
  };
}

async function launchChrome({ profileDir, headless, env }) {
  const ch = findChrome(env);
  const port = await freePort();
  const args = [
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-features=Translate,OptimizationHints,MediaRouter',
    '--password-store=basic',
    '--use-mock-keychain',
    '--metrics-recording-only',
    ...(headless ? ['--headless=new', '--disable-gpu', '--disable-dev-shm-usage'] : []),
    ...(process.platform === 'linux' && (env.TEAA_VAULT_CHROME_NO_SANDBOX === '1' || (typeof process.getuid === 'function' && process.getuid() === 0)) ? ['--no-sandbox'] : []),
    ...(needsLinuxNestedNoSandbox(ch.binary, env) ? ['--no-sandbox'] : []),
    'about:blank',
  ];
  const childEnv = { ...env };
  if (process.platform === 'linux') {
    childEnv.GTK_USE_PORTAL = '0';
    childEnv.GIO_USE_PORTALS = '0';
    childEnv.GDK_DEBUG = 'no-portals';
    childEnv.NO_AT_BRIDGE = '1';
    delete childEnv.AT_SPI_BUS_ADDRESS;
    delete childEnv.DBUS_STARTER_ADDRESS;
    delete childEnv.DBUS_STARTER_BUS_TYPE;
    childEnv.XDG_CONFIG_HOME = path.join(profileDir, '.xdg-config');
    childEnv.XDG_CACHE_HOME = path.join(profileDir, '.xdg-cache');
  }
  if (headless) {
    delete childEnv.DISPLAY;
    delete childEnv.WAYLAND_DISPLAY;
    if (process.platform === 'linux') {
      childEnv.DBUS_SESSION_BUS_ADDRESS = '/dev/null';
    }
  } else if (process.platform === 'linux' && childEnv.DISPLAY && childEnv.DISPLAY !== (process.env.DISPLAY || '')) {
    delete childEnv.WAYLAND_DISPLAY;
    childEnv.DBUS_SESSION_BUS_ADDRESS = '/dev/null';
  }
  const proc = spawn(ch.binary, args, {
    env: childEnv,
    stdio: ['ignore', 'ignore', 'ignore'],
    windowsHide: headless,
  });
  let exited = false;
  proc.once('error', () => { exited = true; });
  proc.once('exit', () => { exited = true; });

  const deadline = Date.now() + 120000;
  let pageWs = null;
  while (Date.now() < deadline) {
    if (exited) throw new Error('Chrome exited before CDP was ready');
    try {
      const targets = await getJson(`http://127.0.0.1:${port}/json/list`, 1500);
      const page = Array.isArray(targets)
        ? targets.find(t => t && t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string')
        : null;
      if (page) { pageWs = page.webSocketDebuggerUrl; break; }
    } catch { /* retry until ready */ }
    await new Promise(r => setTimeout(r, 150));
  }
  if (!pageWs) {
    try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    throw new Error('Chrome CDP endpoint did not become ready');
  }

  const cdp = new CdpClient(pageWs);
  await cdp.connect(30000);
  await cdp.send('Page.enable');
  await cdp.send('Network.enable');
  await cdp.send('Runtime.enable');
  if (headless) {
    try {
      const ver = await cdp.send('Browser.getVersion', {}, 3000);
      if (typeof ver?.userAgent === 'string' && ver.userAgent.includes('HeadlessChrome/')) {
        await cdp.send('Network.setUserAgentOverride', {
          userAgent: ver.userAgent.replace(/HeadlessChrome\//g, 'Chrome/'),
        }, 3000);
      }
    } catch { /* non-fatal */ }
  }

  async function close() {
    try { await cdp.send('Browser.close', {}, 2000); } catch { /* ignore */ }
    cdp.close();
    if (!exited) {
      try { proc.kill('SIGTERM'); } catch { /* ignore */ }
      await new Promise(resolve => {
        if (exited) return resolve();
        const t = setTimeout(() => {
          try { proc.kill('SIGKILL'); } catch { /* ignore */ }
          resolve();
        }, 2500);
        proc.once('exit', () => { clearTimeout(t); resolve(); });
      });
    }
  }

  return {
    cdp,
    proc,
    profileDir,
    headless,
    display: headless ? null : (process.platform === 'linux' ? (childEnv.DISPLAY || childEnv.WAYLAND_DISPLAY || null) : (process.platform === 'win32' ? 'desktop' : 'local')),
    close,
  };
}

export async function evaluateCdp(cdp, fnSource, args = [], opts = {}) {
  const callArgs = args.map(a => JSON.stringify(a)).join(',');
  const expression = `(${fnSource})(${callArgs})`;
  const params = {
    expression,
    returnByValue: true,
    awaitPromise: true,
  };
  if (opts?.userGesture === true) params.userGesture = true;
  const res = await cdp.send('Runtime.evaluate', params);
  if (res?.exceptionDetails) throw new Error('CDP evaluate exception');
  return res?.result?.value;
}

async function navigateCdp(cdp, url, timeoutMs = 30000) {
  let off = () => {};
  const loaded = new Promise(resolve => {
    const timer = setTimeout(() => { off(); resolve(); }, timeoutMs);
    off = cdp.on('Page.loadEventFired', () => { clearTimeout(timer); off(); resolve(); });
  });
  await cdp.send('Page.navigate', { url }, timeoutMs);
  await loaded;
  await new Promise(r => setTimeout(r, 100));
}

async function pageFactsCdp(cdp, marker = '', markerCheck = null) {
  const checkArg = markerCheck ? JSON.stringify(markerCheck) : '';
  for (let i = 0; i < 20; i++) {
    try {
      const f = await evaluateCdp(cdp, FACTS_SCRIPT, [marker || '', checkArg]);
      if (f && typeof f === 'object') return f;
    } catch { /* mid-navigation */ }
    await new Promise(r => setTimeout(r, 200));
  }
  return null;
}

async function settleCdp(cdp, before, timeoutMs = 12000) {
  const end = Date.now() + timeoutMs;
  await new Promise(r => setTimeout(r, 120));
  while (Date.now() < end) {
    const f = await pageFactsCdp(cdp).catch(() => null);
    if (f && f.mark !== 'pre-submit' && f.ready === 'complete') return f;
    if (f && before && Date.now() > end - timeoutMs + 900 && (f.hasPassword !== before.hasPassword || f.otp !== before.otp || f.push !== before.push || f.passkey !== before.passkey || f.hasPasswordOption !== before.hasPasswordOption || f.hasPasskeyOption !== before.hasPasskeyOption || f.hasAltMethodToggle !== before.hasAltMethodToggle || f.hasStaySignedInPrompt !== before.hasStaySignedInPrompt || f.consentCategory !== before.consentCategory || f.url !== before.url)) return f;
    await new Promise(r => setTimeout(r, 150));
  }
  return pageFactsCdp(cdp);
}

// Caller supplies an authenticated launcher record and an independently selected
// target and browser identity. No discovery or fallback is performed here.
async function attachVisibleChrome(binding) {
  const { record, instance, targetId, browserWebSocketUrl, origin } = binding || {};
  const fail = message => Object.assign(new Error(message), { code: 'BROWSER_ATTACH_REFUSED' });
  if (!record || record.schema !== 'tesi-inline-browser-cdp/1' || !instance || record.instance !== instance ||
      record.cdpHost !== '127.0.0.1' || !Number.isInteger(record.cdpPort) || record.cdpPort < 1 || record.cdpPort > 65535 ||
      record.cdpUrl !== `http://127.0.0.1:${record.cdpPort}` || !record.display || !record.profileDir || !record.openBrowserScript ||
      typeof targetId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(targetId)) throw fail('Invalid trusted browser binding');
  let allowed;
  try { allowed = new URL(origin); } catch { throw fail('Invalid authorized origin'); }
  if (!['https:', 'http:'].includes(allowed.protocol) || allowed.origin !== origin || allowed.username || allowed.password) throw fail('Invalid authorized origin');
  const base = record.cdpUrl;
  const browserPrefix = `ws://127.0.0.1:${record.cdpPort}/devtools/browser/`;
  if (typeof browserWebSocketUrl !== 'string' || !browserWebSocketUrl.startsWith(browserPrefix) || !/^[A-Za-z0-9_-]+$/.test(browserWebSocketUrl.slice(browserPrefix.length))) throw fail('Invalid browser identity');
  let client;
  let closed = false;
  async function check() {
    if (closed) throw fail('Browser attachment closed');
    let version, targets;
    try { [version, targets] = await Promise.all([getJson(`${base}/json/version`), getJson(`${base}/json/list`)]); }
    catch { throw fail('Browser disconnected'); }
    if (version?.webSocketDebuggerUrl !== browserWebSocketUrl) throw fail('Browser instance changed');
    const target = Array.isArray(targets) && targets.find(t => t.id === targetId && t.type === 'page');
    const expectedWs = `ws://127.0.0.1:${record.cdpPort}/devtools/page/${targetId}`;
    if (!target || target.webSocketDebuggerUrl !== expectedWs) throw fail('Selected tab was replaced');
    try { if (new URL(target.url).origin !== origin) throw fail('Selected tab origin changed'); }
    catch (e) { if (e.code) throw e; throw fail('Selected tab origin changed'); }
    return expectedWs;
  }
  const pageWs = await check();
  client = new CdpClient(pageWs);
  try { await client.connect(); await client.send('Page.enable'); await client.send('Runtime.enable'); await check(); }
  catch (e) { client.close(); throw e; }
  // Origin is checked again inside the same execution context as every action.
  async function action(script, args = [], opts = {}) {
    await check();
    const wrapped = `(...args) => { if (location.origin !== ${JSON.stringify(origin)}) throw new Error('origin changed'); return (${script})(...args); }`;
    return evaluateCdp(client, wrapped, args, opts);
  }
  const facts = (marker = '', markerCheck = null) => action(FACTS_SCRIPT, [marker, markerCheck ? JSON.stringify(markerCheck) : '']);
  return {
    attached: true,
    cdpUrl: base,
    targetId,
    display: record.display, hasPasskey: false,
    windowId: async () => null,
    followSignInEntry: () => action(CLICK_SIGN_IN_ENTRY_SCRIPT, [], { userGesture: true }),
    async goto(url) {
      let next; try { next = new URL(url); } catch { throw fail('Invalid navigation'); }
      if (next.origin !== origin) throw fail('Navigation origin refused');
      await check(); await navigateCdp(client, next.href); await check();
    },
    facts, classify: (f, o) => classify(f, o),
    fillCard: (field, value, requestedOrigin) => {
      if (requestedOrigin !== origin) throw fail('Card origin refused');
      return action(CARD_FILL_SCRIPT, [field, value, origin], { userGesture: true });
    },
    fill: (kind, value, submit) => action(FILL_SCRIPT, [kind, value, submit ? 'yes' : 'no'], { userGesture: true }),
    triggerPasskey: () => action(CLICK_PASSKEY_SCRIPT, [], { userGesture: true }),
    chooseAuthMethod: (mode = 'password') => action(CLICK_ALT_AUTH_SCRIPT, [mode], { userGesture: true }),
    confirmStaySignedIn: () => action(CLICK_STAY_SIGNED_IN_SCRIPT, [], { userGesture: true }),
    confirmConsent: (category, expectedAccount = '') => action(CLICK_CONSENT_SCRIPT, [category, expectedAccount], { userGesture: true }),
    async settle(before) {
      const end = Date.now() + 12000;
      while (Date.now() < end) {
        const f = await facts();
        if (f && f.mark !== 'pre-submit' && f.ready === 'complete') return f;
        if (f && before && (f.hasPassword !== before.hasPassword || f.otp !== before.otp || f.push !== before.push || f.passkey !== before.passkey || f.hasPasswordOption !== before.hasPasswordOption || f.hasPasskeyOption !== before.hasPasskeyOption || f.hasAltMethodToggle !== before.hasAltMethodToggle || f.hasStaySignedInPrompt !== before.hasStaySignedInPrompt || f.consentCategory !== before.consentCategory || f.url !== before.url)) return f;
        await new Promise(r => setTimeout(r, 150));
      }
      return facts();
    },
    async passkeyState() { return null; },
    async cleanupPasskey() {},
    async addCookies() { throw fail('Cookie import unavailable for attached browser'); },
    async cookies() { throw fail('Cookie export unavailable for attached browser'); },
    async activeAccounts() { return null; },
    // Detach only — NEVER call Browser.close on a shared inline browser.
    async close() { closed = true; client.close(); },
  };
}

// Attach to an existing loopback-only inline browser CDP endpoint by reusing
// a matching open tab on site/origin (sameBrowserTab) or opening one page tab
// on the shared inline browser (sameBrowserPid). NEVER calls Browser.close.
// Person-capture password capture (TEVault person-capture bootstrap).
// The listener runs in a private isolated JavaScript world; the CDP binding is
// exposed only to contexts of that world, so the page's own scripts can neither
// call it nor see it. A value is accepted only from the named site's own origin
// and is held in memory until the vault stores it (or the session closes).
function credentialCaptureSource(name) {
  return `(() => {
  const B = ${JSON.stringify(name)};
  const send = () => {
    try {
      const pws = Array.from(document.querySelectorAll('input[type="password"]')).filter(i => typeof i.value === 'string' && i.value.length);
      if (!pws.length) return;
      const p = pws[0].value;
      let u = '';
      const sel = 'input[type="email"], input[autocomplete~="username"], input[autocomplete~="email"], input[name="identifier"], input[name="username"], input[name="email"], input[name="login"], input[id="identifierId"]';
      for (const el of Array.from(document.querySelectorAll(sel))) {
        if (el.type !== 'password' && typeof el.value === 'string' && el.value.trim()) { u = el.value.trim(); break; }
      }
      const fn = globalThis[B];
      if (typeof fn === 'function') fn(JSON.stringify({ u, p }));
    } catch (e) { /* never break the page */ }
  };
  document.addEventListener('submit', send, true);
  document.addEventListener('keydown', e => { if (e && e.key === 'Enter') send(); }, true);
  document.addEventListener('click', e => {
    const t = e && e.target && e.target.closest ? e.target.closest('button, input[type="submit"], input[type="button"], [role="button"]') : null;
    if (t) send();
  }, true);
  addEventListener('pagehide', send, true);
})();`;
}

export function makeCredentialCapture(cdp) {
  let armed = null;
  let captured = null;
  return {
    async arm(site) {
      if (armed) return true;
      const wantSite = normalizeSite(site);
      const name = `tevaultCapture${crypto.randomBytes(8).toString('hex')}`;
      const contexts = new Map();
      const offs = [
        cdp.on('Runtime.executionContextCreated', p => {
          const c = p?.context;
          if (c && Number.isInteger(c.id)) contexts.set(c.id, { origin: String(c.origin || ''), name: String(c.name || '') });
        }),
        cdp.on('Runtime.executionContextDestroyed', p => { contexts.delete(p?.executionContextId); }),
        cdp.on('Runtime.executionContextsCleared', () => { contexts.clear(); }),
        cdp.on('Runtime.bindingCalled', p => {
          if (!p || p.name !== name) return;
          const ctx = contexts.get(p.executionContextId);
          if (!ctx || ctx.name !== name) return;
          let host = '';
          try { host = new URL(ctx.origin).hostname; } catch { return; }
          if (!host || !hostMatches(host, wantSite)) return;
          let d;
          try { d = JSON.parse(String(p.payload || '')); } catch { return; }
          const pw = typeof d?.p === 'string' ? d.p : '';
          if (!pw || pw.length > 1024 || /[\x00-\x1f\x7f]/.test(pw)) return;
          const u = (typeof d?.u === 'string' && d.u.length <= 320 && !/[\x00-\x1f\x7f]/.test(d.u)) ? d.u.trim() : '';
          captured = { origin: `https://${host}`, username: u, password: pw };
        }),
      ];
      try {
        await cdp.send('Runtime.addBinding', { name, executionContextName: name });
        await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: credentialCaptureSource(name), worldName: name });
      } catch (e) {
        for (const off of offs) { try { off(); } catch { /* ignore */ } }
        throw e;
      }
      armed = { offs };
      return true;
    },
    take() {
      const c = captured;
      captured = null;
      return c;
    },
    disarm() {
      if (armed) {
        for (const off of armed.offs) { try { off(); } catch { /* ignore */ } }
        armed = null;
      }
      captured = null;
    },
  };
}

async function activeAccountsViaCdp(cdp, siteName, { restorePage = false } = {}) {
  if (!(siteName === 'google.com' || siteName.endsWith('.google.com'))) return null;
  let cur = '';
  try { cur = await evaluateCdp(cdp, '() => location.href'); } catch { cur = ''; }
  let origin = '';
  try { origin = new URL(cur).origin; } catch { origin = ''; }
  const moved = origin !== 'https://accounts.google.com';
  if (moved) await navigateCdp(cdp, 'https://accounts.google.com/robots.txt', 15000);
  let info = null;
  try { info = await evaluateCdp(cdp, LIST_ACCOUNTS_SCRIPT); } catch { info = null; }
  if (moved && restorePage && cur && /^https?:/.test(cur)) {
    await navigateCdp(cdp, cur, 15000).catch(() => {});
  }
  return info;
}

// A new window on the inline browser in a fresh, empty browser context: its own
// cookie jar, so accounts already signed in elsewhere in that browser are not
// part of what the person signs into or what the vault reads back. The context
// (and its window) is disposed on close.
async function attachIsolatedInlineWindow(endpoint, { site = '', base, browserWsUrl, pagePrefix, fail }) {
  const bClient = new CdpClient(browserWsUrl);
  let contextId = null;
  let targetId = null;
  let cdp = null;
  try {
    await bClient.connect(10000);
    const ctx = await bClient.send('Target.createBrowserContext', { disposeOnDetach: true }, 5000);
    contextId = ctx?.browserContextId || null;
    if (!contextId) throw fail('Isolated browser context unavailable');
    const created = await bClient.send('Target.createTarget', { url: 'about:blank', browserContextId: contextId, newWindow: true }, 5000);
    targetId = created?.targetId || null;
    let target = null;
    for (let i = 0; i < 30 && !target; i++) {
      const list = await getJson(`${base}/json/list`, 6000).catch(() => []);
      target = Array.isArray(list)
        ? list.find(t => t && t.id === targetId && t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string' && t.webSocketDebuggerUrl.startsWith(pagePrefix)) || null
        : null;
      if (!target) await new Promise(r => setTimeout(r, 150));
    }
    if (!target) throw fail('Isolated page target unavailable');
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.connect(30000);
    await cdp.send('Page.enable');
    await cdp.send('Network.enable');
    await cdp.send('Runtime.enable');
  } catch (e) {
    try { cdp?.close(); } catch { /* ignore */ }
    if (contextId) { try { await bClient.send('Target.disposeBrowserContext', { browserContextId: contextId }, 5000); } catch { /* ignore */ } }
    bClient.close();
    throw e;
  }
  const capture = makeCredentialCapture(cdp);
  let closed = false;
  return {
    attached: true,
    isolated: true,
    reusedExistingTab: false,
    currentUrl: 'about:blank',
    cdpUrl: base,
    targetId,
    display: endpoint.display || null,
    hasPasskey: false,
    windowId: async () => null,
    followSignInEntry: () => evaluateCdp(cdp, CLICK_SIGN_IN_ENTRY_SCRIPT, [], { userGesture: true }),
    goto: u => navigateCdp(cdp, u),
    facts: (marker, markerCheck) => pageFactsCdp(cdp, marker, markerCheck),
    classify: (f, o) => classify(f, o),
    fillCard: (field, value, origin) => evaluateCdp(cdp, CARD_FILL_SCRIPT, [field, value, origin], { userGesture: true }),
    fill: (kind, value, submit) => evaluateCdp(cdp, FILL_SCRIPT, [kind, value, submit ? 'yes' : 'no'], { userGesture: true }),
    triggerPasskey: () => evaluateCdp(cdp, CLICK_PASSKEY_SCRIPT, [], { userGesture: true }),
    chooseAuthMethod: (mode = 'password') => evaluateCdp(cdp, CLICK_ALT_AUTH_SCRIPT, [mode], { userGesture: true }),
    confirmStaySignedIn: () => evaluateCdp(cdp, CLICK_STAY_SIGNED_IN_SCRIPT, [], { userGesture: true }),
    confirmConsent: (category, expectedAccount = '') => evaluateCdp(cdp, CLICK_CONSENT_SCRIPT, [category, expectedAccount], { userGesture: true }),
    evalRaw: (fnSource, args = [], opts = {}) => evaluateCdp(cdp, fnSource, args, opts),
    settle: before => settleCdp(cdp, before),
    async passkeyState() { return null; },
    async cleanupPasskey() {},
    async addCookies(extraCookies = []) {
      for (const c of extraCookies) {
        try { await cdp.send('Network.setCookie', toCdpCookie(c)); } catch { /* skip rejected cookie */ }
      }
    },
    async cookies(siteName) {
      const r = await bClient.send('Storage.getCookies', { browserContextId: contextId });
      const list = Array.isArray(r?.cookies) ? r.cookies : [];
      return list.filter(c => cookieMatchesSite(c.domain, siteName || site)).map(fromCdpCookie);
    },
    activeAccounts: (siteName, opts = {}) => activeAccountsViaCdp(cdp, siteName, opts),
    armCredentialCapture: s => capture.arm(s),
    takeCapturedCredential: () => capture.take(),
    async close() {
      if (closed) return;
      closed = true;
      capture.disarm();
      cdp.close();
      try { await bClient.send('Target.disposeBrowserContext', { browserContextId: contextId }, 5000); } catch { /* ignore */ }
      bClient.close();
    },
  };
}

async function attachInlineCdpEndpoint(endpoint, { cookies = [], site = '', url = '', existingOnly = false, isolated = false } = {}) {
  const fail = message => Object.assign(new Error(message), { code: 'BROWSER_ATTACH_REFUSED' });
  if (!endpoint || endpoint.cdpHost !== '127.0.0.1' || !Number.isInteger(endpoint.cdpPort) ||
      endpoint.cdpUrl !== `http://127.0.0.1:${endpoint.cdpPort}`) {
    throw fail('Non-loopback inline CDP endpoint refused');
  }
  const base = endpoint.cdpUrl;
  const browserPrefix = `ws://127.0.0.1:${endpoint.cdpPort}/devtools/browser/`;
  const pagePrefix = `ws://127.0.0.1:${endpoint.cdpPort}/devtools/page/`;

  let version;
  try {
    version = await getJson(`${base}/json/version`, 5000);
  } catch {
    return null; // Inline browser not currently listening on this loopback port.
  }
  const browserWsUrl = version?.webSocketDebuggerUrl;
  if (typeof browserWsUrl !== 'string' || !browserWsUrl.startsWith(browserPrefix)) {
    throw fail('Inline browser debugger WebSocket is not loopback');
  }
  if (isolated) {
    if (existingOnly || cookies.length) throw fail('An isolated window starts empty');
    return attachIsolatedInlineWindow(endpoint, { site, base, browserWsUrl, pagePrefix, fail });
  }

  // Reuse an already-open page tab on the same origin/site when available
  // (one browser, one tab for user + TEVault); otherwise open a tab on the same browser.
  let target = null;
  let reusedExistingTab = false;
  if (site || url) {
    let wantOrigin = '';
    try { if (url) wantOrigin = new URL(url).origin; } catch { wantOrigin = ''; }
    const wantSite = site ? normalizeSite(site) : '';
    try {
      const list = await getJson(`${base}/json/list`, 6000);
      const pages = Array.isArray(list)
        ? list.filter(t => t && t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string' && t.webSocketDebuggerUrl.startsWith(pagePrefix))
        : [];
      if (wantOrigin) {
        target = pages.find(t => { try { return new URL(t.url).origin === wantOrigin; } catch { return false; } }) || null;
      }
      if (!target && wantSite) {
        target = pages.find(t => { try { return hostMatches(new URL(t.url).hostname, wantSite); } catch { return false; } }) || null;
      }
      if (target) reusedExistingTab = true;
    } catch { /* fall through */ }
  }
  if (!target && existingOnly) return null;
  if (!target) {
    try {
      target = await httpJson(`${base}/json/new?about:blank`, { method: 'PUT', timeoutMs: 6000 });
    } catch {
      try {
        target = await httpJson(`${base}/json/new?about:blank`, { method: 'GET', timeoutMs: 6000 });
      } catch {
        // Fallback: browser-level CDP Target.createTarget
        const bClient = new CdpClient(browserWsUrl);
        try {
          await bClient.connect(3000);
          const created = await bClient.send('Target.createTarget', { url: 'about:blank' }, 3000);
          if (created?.targetId) {
            const list = await getJson(`${base}/json/list`, 6000);
            target = Array.isArray(list) ? list.find(t => t.id === created.targetId && t.type === 'page') : null;
          }
        } finally {
          bClient.close();
        }
      }
    }
  }
  if (!target || typeof target.webSocketDebuggerUrl !== 'string' || !target.webSocketDebuggerUrl.startsWith(pagePrefix)) {
    throw fail('Inline browser page target is not loopback');
  }

  const cdp = new CdpClient(target.webSocketDebuggerUrl);
  try {
    await cdp.connect(30000);
    await cdp.send('Page.enable');
    await cdp.send('Network.enable');
    await cdp.send('Runtime.enable');
    for (const c of cookies) {
      try { await cdp.send('Network.setCookie', toCdpCookie(c)); } catch { /* skip rejected cookie */ }
    }
  } catch (e) {
    cdp.close();
    throw e;
  }

  return {
    attached: true,
    reusedExistingTab,
    currentUrl: typeof target.url === 'string' ? target.url : '',
    cdpUrl: base,
    targetId: target.id || null,
    display: endpoint.display || null,
    hasPasskey: false,
    windowId: async () => null,
    followSignInEntry: () => evaluateCdp(cdp, CLICK_SIGN_IN_ENTRY_SCRIPT, [], { userGesture: true }),
    goto: url => navigateCdp(cdp, url),
    facts: (marker, markerCheck) => pageFactsCdp(cdp, marker, markerCheck),
    classify: (f, o) => classify(f, o),
    fillCard: (field, value, origin) => evaluateCdp(cdp, CARD_FILL_SCRIPT, [field, value, origin], { userGesture: true }),
    fill: (kind, value, submit) => evaluateCdp(cdp, FILL_SCRIPT, [kind, value, submit ? 'yes' : 'no'], { userGesture: true }),
    triggerPasskey: () => evaluateCdp(cdp, CLICK_PASSKEY_SCRIPT, [], { userGesture: true }),
    chooseAuthMethod: (mode = 'password') => evaluateCdp(cdp, CLICK_ALT_AUTH_SCRIPT, [mode], { userGesture: true }),
    confirmStaySignedIn: () => evaluateCdp(cdp, CLICK_STAY_SIGNED_IN_SCRIPT, [], { userGesture: true }),
    confirmConsent: (category, expectedAccount = '') => evaluateCdp(cdp, CLICK_CONSENT_SCRIPT, [category, expectedAccount], { userGesture: true }),
    evalRaw: (fnSource, args = [], opts = {}) => evaluateCdp(cdp, fnSource, args, opts),
    settle: before => settleCdp(cdp, before),
    async passkeyState() { return null; },
    async cleanupPasskey() {},
    async addCookies(extraCookies = []) {
      for (const c of extraCookies) {
        try { await cdp.send('Network.setCookie', toCdpCookie(c)); } catch { /* skip rejected cookie */ }
      }
    },
    async cookies(siteName) {
      const r = await cdp.send('Network.getAllCookies', {});
      const list = Array.isArray(r?.cookies) ? r.cookies : [];
      return list.filter(c => cookieMatchesSite(c.domain, siteName || site)).map(fromCdpCookie);
    },
    async activeAccounts(siteName, { restorePage = false } = {}) {
      if (!(siteName === 'google.com' || siteName.endsWith('.google.com'))) return null;
      let cur = '';
      try { cur = await evaluateCdp(cdp, '() => location.href'); } catch { cur = ''; }
      let origin = '';
      try { origin = new URL(cur).origin; } catch { origin = ''; }
      const moved = origin !== 'https://accounts.google.com';
      if (moved) await navigateCdp(cdp, 'https://accounts.google.com/robots.txt', 15000);
      let info = null;
      try { info = await evaluateCdp(cdp, LIST_ACCOUNTS_SCRIPT); } catch { info = null; }
      if (moved && restorePage && cur && /^https?:/.test(cur)) {
        await navigateCdp(cdp, cur, 15000).catch(() => {});
      }
      return info;
    },
    // Detach CDP WebSocket ONLY — NEVER call Browser.close on a shared inline browser!
    async close() {
      cdp.close();
    },
  };
}


// Opaque signup/reset/rotate password provisioning inside loopback CDP inline browser.
// Password is passed directly to DOM inputs inside the verified target origin and NEVER returned.
const PROVISION_FILL_SCRIPT = `(expectedOrigin, account, mode, password) => {
  if (location.origin !== expectedOrigin) return { ok: false, reason: 'origin-mismatch' };
  const vis = el => {
    if (!el || el.disabled || el.readOnly) return false;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const setVal = (el, val) => {
    const proto = Object.getPrototypeOf(el);
    const desc = Object.getOwnPropertyDescriptor(proto, 'value') || Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    if (desc && desc.set) desc.set.call(el, val);
    else el.value = val;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const inputs = [...document.querySelectorAll('input')].filter(vis);
  const pwInputs = inputs.filter(el => el.type === 'password');
  if (!pwInputs.length) return { ok: false, reason: 'no-password-field' };
  const userInput = inputs.find(el =>
    el.type === 'email' ||
    (el.type === 'text' && /user|email|account|login/i.test((el.name || '') + ' ' + (el.id || '') + ' ' + (el.autocomplete || '') + ' ' + (el.placeholder || '')))
  );
  if (userInput && account) setVal(userInput, account);
  // Fill all visible new/confirm password fields (create/reset/rotate)
  const targetPws = pwInputs.filter(el => !/current[-_ ]?password|old[-_ ]?password/i.test((el.name || '') + ' ' + (el.id || '') + ' ' + (el.autocomplete || '')));
  const toFill = targetPws.length ? targetPws : pwInputs;
  for (const el of toFill) setVal(el, password);
  const form = toFill[0].form || (userInput && userInput.form) || document.querySelector('form');
  const submitBtn = form
    ? [...form.querySelectorAll('button[type="submit"], input[type="submit"], button:not([type])')].find(vis)
    : [...document.querySelectorAll('button[type="submit"], input[type="submit"]')].find(vis);
  window.__teaaVaultProvisionBefore = location.href;
  if (submitBtn) submitBtn.click();
  else if (form) form.requestSubmit ? form.requestSubmit() : form.submit();
  else return { ok: false, reason: 'no-submit' };
  return { ok: true, mode, filledCount: toFill.length };
}`;

async function runInlineCdpProvisionLogin(endpoint, { site, account, mode, url, operationId, password }) {
  let targetOrigin;
  try { targetOrigin = new URL(url).origin; } catch { return { confirmed: false }; }
  const session = await attachInlineCdpEndpoint(endpoint, { cookies: [], site, url });
  if (!session) return { confirmed: false };
  try {
    if (!session.reusedExistingTab || session.currentUrl !== url) {
      await session.goto(url);
    }
    const filled = await session.evalRaw(PROVISION_FILL_SCRIPT, [targetOrigin, account, mode, password]);
    if (!filled || filled.ok !== true) return { confirmed: false };
    // Wait briefly for server confirmation (navigation or form completion / confirmation attribute)
    const end = Date.now() + 10000;
    while (Date.now() < end) {
      await new Promise(r => setTimeout(r, 100));
      const st = await session.evalRaw(`(expectedOrigin) => {
        if (location.origin !== expectedOrigin) return { done: false, originMismatch: true };
        const text = (document.body?.innerText || '').toLowerCase();
        const attr = document.documentElement?.dataset?.provisionConfirmed || document.body?.dataset?.provisionConfirmed || '';
        const moved = window.__teaaVaultProvisionBefore && location.href !== window.__teaaVaultProvisionBefore;
        const confirmed = attr === 'true' || attr === '1' || /account created|password updated|password reset complete|registration complete|welcome|signed in/i.test(text);
        const failed = /invalid|error|failed|already exists|rejected/i.test(text) && !confirmed;
        if (failed) return { done: true, confirmed: false };
        if (confirmed || (moved && document.readyState === 'complete')) return { done: true, confirmed: true };
        return { done: false };
      }`, [targetOrigin]).catch(() => ({ done: false }));
      if (st?.originMismatch) return { confirmed: false };
      if (st?.done) {
        return st.confirmed
          ? { confirmed: true, site, account, mode, operationId }
          : { confirmed: false };
      }
    }
    return { confirmed: false };
  } finally {
    await session.close();
  }
}

// Loopback-only inline browser context & session verifier for MCP/CLI createVault().
// Reads desktop/browser-cdp.json (127.0.0.1 only), binds to the live inline browser
// without spawning a second browser, and detaches CDP WebSocket only.
export function createInlineCdpBridge({ env = process.env, cdpFile = null } = {}) {
  function inlineContext() {
    const ep = readInlineBrowserCdpFile(env, { explicitFile: cdpFile });
    if (!ep || ep.refused || !ep.instance || !ep.profileDir || !path.isAbsolute(ep.profileDir)) return null;
    return {
      instance: ep.instance,
      profileDir: ep.profileDir,
      display: ep.display || null,
      cdpUrl: ep.cdpUrl,
      cdpPort: ep.cdpPort,
      filePath: ep.filePath,
    };
  }

  async function openInlineSession(ctx) {
    if (!ctx || typeof ctx.cdpUrl !== 'string' || !Number.isInteger(ctx.cdpPort) ||
        ctx.cdpUrl !== `http://127.0.0.1:${ctx.cdpPort}` || typeof ctx.origin !== 'string') {
      throw Object.assign(new Error('Invalid inline CDP context'), { code: 'BROWSER_ATTACH_REFUSED' });
    }
    const base = ctx.cdpUrl;
    const browserPrefix = `ws://127.0.0.1:${ctx.cdpPort}/devtools/browser/`;
    const pagePrefix = `ws://127.0.0.1:${ctx.cdpPort}/devtools/page/`;
    const [version, list] = await Promise.all([
      getJson(`${base}/json/version`, 5000),
      getJson(`${base}/json/list`, 6000),
    ]);
    if (typeof version?.webSocketDebuggerUrl !== 'string' || !version.webSocketDebuggerUrl.startsWith(browserPrefix)) {
      throw Object.assign(new Error('Inline browser debugger WebSocket is not loopback'), { code: 'BROWSER_ATTACH_REFUSED' });
    }
    const target = Array.isArray(list)
      ? list.find(t => {
          if (!t || t.type !== 'page' || typeof t.webSocketDebuggerUrl !== 'string' || !t.webSocketDebuggerUrl.startsWith(pagePrefix)) return false;
          try { return new URL(t.url).origin === ctx.origin; } catch { return false; }
        })
      : null;
    if (!target) {
      return {
        async verifyAccount() { return false; },
        async detach() {},
      };
    }
    const cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.connect(10000);
    try {
      await cdp.send('Page.enable');
      await cdp.send('Network.enable');
      await cdp.send('Runtime.enable');
    } catch (e) {
      cdp.close();
      throw e;
    }
    return {
      async verifyAccount(origin, label) {
        try {
          const curOrigin = await evaluateCdp(cdp, '() => location.origin');
          if (curOrigin !== origin) return false;
          if (origin === 'https://webmail.porkbun.com') {
            return await evaluateCdp(cdp, rawLabel => {
              const user = document.querySelector('#taskmenu .username, #topline .username, .username');
              return Boolean(document.querySelector('#messagelist') && user &&
                user.textContent.trim().toLowerCase() === rawLabel.trim().toLowerCase());
            }, [label]);
          }
          const f = await pageFactsCdp(cdp);
          if (!f) return false;
          const c = classify(f, {});
          if (['login_form', 'email_step', 'otp', 'passkey', 'push', 'captcha', 'other_account', 'landing_page'].includes(c.state)) {
            return false;
          }
          const host = new URL(origin).hostname;
          if (host === 'google.com' || host.endsWith('.google.com')) {
            try {
              const info = await evaluateCdp(cdp, LIST_ACCOUNTS_SCRIPT);
              if (info && Array.isArray(info.accounts)) {
                const want = String(label || '').trim().toLowerCase();
                if (!info.accounts.some(a => String(a || '').trim().toLowerCase() === want)) return false;
              }
            } catch { /* non-fatal if not on accounts.google.com */ }
          }
          if (c.state === 'signed_in') return true;
          const cr = await cdp.send('Network.getAllCookies', {});
          const cookies = Array.isArray(cr?.cookies) ? cr.cookies.filter(ck => cookieMatchesSite(ck.domain, host)) : [];
          return cookies.length > 0;
        } catch {
          return false;
        }
      },
      async detach() {
        cdp.close();
      },
    };
  }

  return { inlineContext, openInlineSession };
}

export function readHardwareFidoRelay(env = process.env) {
  const safeDev = raw => {
    const s = typeof raw === 'string' ? raw.trim() : '';
    return /^[A-Za-z0-9._:@/-]{1,64}$/.test(s) ? s : 'teharness-passkey-relay';
  };
  if (env?.TEVAULT_HARDWARE_SECURITY_KEY === '1') {
    return {
      connected: true,
      device: safeDev(env?.TEVAULT_HARDWARE_KEY_DEVICE || 'teharness-passkey-relay'),
      operationPending: false,
      completedOperations: 0,
      source: 'env',
    };
  }
  if (env?.TEVAULT_HARDWARE_SECURITY_KEY === '0') {
    return { connected: false, device: null, operationPending: false, completedOperations: 0, source: 'env' };
  }
  const resolveLocalRuntimeDir = () => {
    if (env?.XDG_RUNTIME_DIR && path.isAbsolute(env.XDG_RUNTIME_DIR)) return env.XDG_RUNTIME_DIR;
    if (process.platform === 'linux' && typeof process.getuid === 'function') {
      const candidate = `/run/user/${process.getuid()}`;
      if (fsSync.existsSync(candidate)) return candidate;
    }
    const suffix = typeof process.getuid === 'function' ? String(process.getuid()) : (env?.USERNAME || env?.USER || 'user').replace(/[^A-Za-z0-9._-]/g, '_');
    return path.join(os.tmpdir(), `teharness-runtime-${suffix}`);
  };
  const runtimeDir = resolveLocalRuntimeDir();
  const readStatusJson = (filePath) => {
    try {
      const st = fsSync.lstatSync(filePath);
      if (!st.isFile() || st.isSymbolicLink() || st.size > 4096) return null;
      const parsed = JSON.parse(fsSync.readFileSync(filePath, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  };
  if (env?.TEVAULT_KEY_RELAY_STATUS) {
    const parsed = readStatusJson(env.TEVAULT_KEY_RELAY_STATUS);
    if (!parsed || parsed.disabledByUser === true || parsed.enabled === false) {
      return { connected: false, device: null, operationPending: false, completedOperations: 0, source: 'status_file' };
    }
    const connected = parsed.connected === true;
    return {
      connected,
      device: connected ? safeDev(parsed.device || parsed.source || parsed.host || env?.TEVAULT_HARDWARE_KEY_DEVICE || 'teharness-passkey-relay') : null,
      operationPending: parsed.operation_pending === true,
      completedOperations: Number.isInteger(parsed.completed_operations) ? parsed.completed_operations : 0,
      source: 'status_file',
    };
  }
  const teharnessStatus = readStatusJson(env?.TEHARNESS_PASSKEY_RELAY_STATUS || path.join(runtimeDir, 'teharness-passkey-relay.json'));
  if (teharnessStatus) {
    if (teharnessStatus.disabledByUser === true || teharnessStatus.enabled === false) {
      return { connected: false, device: null, operationPending: false, completedOperations: 0, source: 'teharness_disabled' };
    }
    if (teharnessStatus.mode === 'external') {
      const rawDev = typeof teharnessStatus.device === 'string' ? teharnessStatus.device.trim() : '';
      const safeFileBase = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(rawDev) && !rawDev.includes('..')
        ? rawDev.replace(/\.json$/i, '')
        : '';
      if (!safeFileBase || safeFileBase === 'teharness-passkey-relay') {
        return { connected: false, device: null, operationPending: false, completedOperations: 0, source: 'teharness_passkey_relay' };
      }
      const extParsed = readStatusJson(path.join(runtimeDir, `${safeFileBase}.json`));
      if (!extParsed) {
        return { connected: false, device: null, operationPending: false, completedOperations: 0, source: 'teharness_passkey_relay' };
      }
      const connected = extParsed.connected === true;
      return {
        connected,
        device: connected ? safeDev(extParsed.device || extParsed.host || safeFileBase) : null,
        operationPending: extParsed.operation_pending === true,
        completedOperations: Number.isInteger(extParsed.completed_operations) ? extParsed.completed_operations : 0,
        source: 'teharness_passkey_relay',
      };
    }
    if (teharnessStatus.connected === true) {
      return {
        connected: true,
        device: safeDev(teharnessStatus.device || teharnessStatus.source || teharnessStatus.host || env?.TEVAULT_HARDWARE_KEY_DEVICE || 'teharness-passkey-relay'),
        operationPending: teharnessStatus.operation_pending === true,
        completedOperations: Number.isInteger(teharnessStatus.completed_operations) ? teharnessStatus.completed_operations : 0,
        source: 'teharness_passkey_relay',
      };
    }
  }
  let extEntries = [];
  try {
    extEntries = fsSync.readdirSync(runtimeDir).sort();
  } catch {
    extEntries = [];
  }
  for (const name of extEntries) {
    if (!name.endsWith('-key-relay.json') || name === 'teharness-passkey-relay.json') continue;
    const parsed = readStatusJson(path.join(runtimeDir, name));
    if (!parsed) continue;
    const connected = parsed.connected === true;
    return {
      connected,
      device: connected ? safeDev(parsed.device || parsed.host || env?.TEVAULT_HARDWARE_KEY_DEVICE || name.replace(/\.json$/i, '')) : null,
      operationPending: parsed.operation_pending === true,
      completedOperations: Number.isInteger(parsed.completed_operations) ? parsed.completed_operations : 0,
      source: 'status_file',
    };
  }
  return { connected: false, device: null, operationPending: false, completedOperations: 0, source: 'status_file' };
}

export function hasHardwareFidoRelay(env = process.env) {
  return readHardwareFidoRelay(env).connected === true;
}

export function createChromeDriver({ env = process.env, workRoot, platform = process.platform, attach = null, cdpFile = null, inlineCdp = null } = {}) {
  const failUnavailable = () => Object.assign(new Error('Chrome unavailable'), { code: 'BROWSER_UNAVAILABLE' });

  return {
    name: 'chrome',
    hasHardwarePasskey: () => hasHardwareFidoRelay(env),
    hardwarePasskeyInfo: () => readHardwareFidoRelay(env),
    async attachExistingTab({ site = '', url = '' } = {}) {
      if (inlineCdp === false) return null;
      const endpoint = readInlineBrowserCdpFile(env, { explicitFile: cdpFile });
      if (!endpoint || endpoint.refused) return null;
      return attachInlineCdpEndpoint(endpoint, { cookies: [], site, url, existingOnly: true });
    },

    async provisionLogin({ site, regDomain = null, account, fullName = null, phone = null, mode, url, operationId, password, currentPassword = null, cookies = [] }) {
      if (inlineCdp === false) throw Object.assign(new Error('Inline CDP disabled'), { code: 'PROVISION_ADAPTER_UNAVAILABLE' });
      return runDomProvisionFlow({
        openSession: opts => this.open(opts),
        site,
        regDomain,
        account,
        fullName,
        phone,
        mode,
        url,
        operationId,
        password,
        currentPassword,
        cookies,
      });
    },

    async openIsolated({ cookies = [], site = '', url = '' } = {}) {
      const isolatedDriver = createChromeDriver({ env, workRoot, platform, attach: null, cdpFile: null, inlineCdp: false });
      return isolatedDriver.open({ cookies, visible: false, site, url });
    },

    async open({ cookies = [], visible = false, display: explicitDisplay = null, passkey = null, hardwarePasskey = false, site = '', url = '', isolated = false } = {}) {
      if (isolated && (!visible || passkey || hardwarePasskey || cookies.length)) {
        throw Object.assign(new Error('Isolated capture windows are visible and start empty'), { code: 'BROWSER_UNAVAILABLE' });
      }
      if (visible && attach && !isolated) {
        if (cookies.length || passkey) throw Object.assign(new Error('Import unavailable for attached browser'), { code: 'BROWSER_ATTACH_REFUSED' });
        return attachVisibleChrome(attach);
      }

      if (inlineCdp !== false && !(passkey && !visible)) {
        const endpoint = readInlineBrowserCdpFile(env, { explicitFile: cdpFile });
        if (endpoint?.refused) {
          throw Object.assign(new Error(endpoint.reason), { code: 'BROWSER_ATTACH_REFUSED' });
        }
        if (endpoint) {
          const attached = await attachInlineCdpEndpoint(endpoint, { cookies, site, url, isolated });
          if (attached) return attached;
          if (env?.TESI_INLINE_BROWSER_CDP_REQUIRED === '1') {
            throw Object.assign(new Error('Inline browser CDP unreachable'), { code: 'BROWSER_ATTACH_REFUSED' });
          }
        }
      }

      try { findChrome(env); } catch { throw failUnavailable(); }
      let normalizedPk = null;
      if (passkey && !visible) {
        normalizedPk = normalizeCdpPasskey(passkey, site);
      }
      let launchEnv = env;
      let resolvedDisplay = null;
      if (visible) {
        const disp = resolveVisibleDisplay(env, platform, explicitDisplay);
        if (!disp) throw Object.assign(new Error('no display'), { code: 'NO_DISPLAY' });
        launchEnv = { ...env, ...disp.env };
        resolvedDisplay = disp.display;
      }

      const base = workRoot || path.join(defaultHome(env), 'run');
      await fs.mkdir(base, { recursive: true, mode: 0o700 });
      const profileDir = await fs.mkdtemp(path.join(base, 'chrome-run-'));
      if (process.platform !== 'win32') await fs.chmod(profileDir, 0o700);

      let h;
      try {
        h = await launchChrome({ profileDir, headless: !visible, env: launchEnv });
      } catch (e) {
        await fs.rm(profileDir, { recursive: true, force: true }).catch(() => {});
        if (!e?.code) throw Object.assign(new Error(e?.message || 'Chrome unavailable'), { code: 'BROWSER_UNAVAILABLE', cause: e });
        throw e;
      }

      let authenticatorId = null;
      let silentWebAuthnId = null;
      const cleanupPasskey = async () => {
        const id = authenticatorId || silentWebAuthnId;
        if (!id) return;
        authenticatorId = null;
        silentWebAuthnId = null;
        try { await h.cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: id }, 3000); } catch { /* ignore */ }
        try { await h.cdp.send('WebAuthn.disable', {}, 3000); } catch { /* ignore */ }
      };

      try {
        for (const c of cookies) {
          try { await h.cdp.send('Network.setCookie', toCdpCookie(c)); } catch { /* skip rejected cookie */ }
        }
        if (normalizedPk) {
          await h.cdp.send('WebAuthn.enable', { enableUI: false });
          const created = await h.cdp.send('WebAuthn.addVirtualAuthenticator', {
            options: {
              protocol: 'ctap2',
              transport: 'internal',
              hasResidentKey: true,
              hasUserVerification: true,
              isUserVerified: true,
              automaticPresenceSimulation: true,
            },
          });
          authenticatorId = created?.authenticatorId || null;
          if (!authenticatorId) throw new Error('Failed to create CDP virtual authenticator');
          const credParams = {
            authenticatorId,
            credential: {
              credentialId: normalizedPk.credentialId,
              isResidentCredential: Boolean(normalizedPk.userHandle),
              rpId: normalizedPk.rpId,
              privateKey: normalizedPk.privateKey,
              signCount: normalizedPk.signCount,
              ...(normalizedPk.userHandle ? { userHandle: normalizedPk.userHandle } : {}),
            },
          };
          await h.cdp.send('WebAuthn.addCredential', credParams);
        } else if (!visible && !hardwarePasskey && env?.TEVAULT_HEADLESS_WEBAUTHN_SHIELD !== '0') {
          try {
            await h.cdp.send('WebAuthn.enable', { enableUI: false }, 3000);
            const shield = await h.cdp.send('WebAuthn.addVirtualAuthenticator', {
              options: {
                protocol: 'ctap2',
                transport: 'internal',
                hasResidentKey: true,
                hasUserVerification: true,
                isUserVerified: false,
                automaticPresenceSimulation: false,
              },
            }, 3000);
            silentWebAuthnId = shield?.authenticatorId || null;
          } catch { /* non-fatal if WebAuthn domain unavailable */ }
        }
      } catch (e) {
        await cleanupPasskey();
        await h.close();
        await fs.rm(profileDir, { recursive: true, force: true }).catch(() => {});
        throw e;
      }

      const activeDisplay = visible ? (resolvedDisplay || h.display) : null;
      const capture = makeCredentialCapture(h.cdp);
      return {
        // A launched browser uses a fresh temporary profile, so it is isolated.
        isolated: true,
        armCredentialCapture: s => capture.arm(s),
        takeCapturedCredential: () => capture.take(),
        display: activeDisplay,
        hasPasskey: Boolean(authenticatorId),
        hasHardwarePasskey: Boolean(hardwarePasskey && !authenticatorId),
        windowId: () => visible ? findX11WindowId({ pid: h.proc?.pid, display: activeDisplay, env }) : Promise.resolve(null),
        followSignInEntry: () => evaluateCdp(h.cdp, CLICK_SIGN_IN_ENTRY_SCRIPT, [], { userGesture: true }),
        goto: url => navigateCdp(h.cdp, url),
        facts: (marker, markerCheck) => pageFactsCdp(h.cdp, marker, markerCheck),
        classify: (f, o) => classify(f, o),
        fillCard: (field, value, origin) => evaluateCdp(h.cdp, CARD_FILL_SCRIPT, [field, value, origin], { userGesture: true }),
        fill: (kind, value, submit) => evaluateCdp(h.cdp, FILL_SCRIPT, [kind, value, submit ? 'yes' : 'no'], { userGesture: true }),
        triggerPasskey: () => evaluateCdp(h.cdp, CLICK_PASSKEY_SCRIPT, [], { userGesture: true }),
        chooseAuthMethod: (mode = 'password') => evaluateCdp(h.cdp, CLICK_ALT_AUTH_SCRIPT, [mode], { userGesture: true }),
        confirmStaySignedIn: () => evaluateCdp(h.cdp, CLICK_STAY_SIGNED_IN_SCRIPT, [], { userGesture: true }),
        confirmConsent: (category, expectedAccount = '') => evaluateCdp(h.cdp, CLICK_CONSENT_SCRIPT, [category, expectedAccount], { userGesture: true }),
        evalRaw: (fnSource, args = [], opts = {}) => evaluateCdp(h.cdp, fnSource, args, opts),
        settle: before => settleCdp(h.cdp, before),
        async passkeyState() {
          if (!authenticatorId || !normalizedPk) return null;
          const res = await h.cdp.send('WebAuthn.getCredentials', { authenticatorId });
          const creds = Array.isArray(res?.credentials) ? res.credentials : [];
          const match = creds.find(c => {
            try { return decodeBase64Any(c.credentialId).equals(normalizedPk.credBytes); } catch { return false; }
          }) || creds[0];
          if (!match || !Number.isInteger(match.signCount)) return null;
          return { used: match.signCount > normalizedPk.signCount, signCount: match.signCount };
        },
        cleanupPasskey,
        async addCookies(extraCookies = []) {
          for (const c of extraCookies) {
            try { await h.cdp.send('Network.setCookie', toCdpCookie(c)); } catch { /* skip rejected cookie */ }
          }
        },
        async cookies(siteName) {
          const r = await h.cdp.send('Network.getAllCookies', {});
          const list = Array.isArray(r?.cookies) ? r.cookies : [];
          return list.filter(c => cookieMatchesSite(c.domain, siteName)).map(fromCdpCookie);
        },
        async activeAccounts(siteName, { restorePage = false } = {}) {
          if (!(siteName === 'google.com' || siteName.endsWith('.google.com'))) return null;
          let cur = '';
          try { cur = await evaluateCdp(h.cdp, '() => location.href'); } catch { cur = ''; }
          let origin = '';
          try { origin = new URL(cur).origin; } catch { origin = ''; }
          const moved = origin !== 'https://accounts.google.com';
          if (moved) await navigateCdp(h.cdp, 'https://accounts.google.com/robots.txt', 15000);
          let info = null;
          try { info = await evaluateCdp(h.cdp, LIST_ACCOUNTS_SCRIPT); } catch { info = null; }
          if (moved && restorePage && cur && /^https?:/.test(cur)) {
            await navigateCdp(h.cdp, cur, 15000).catch(() => {});
          }
          return info;
        },
        async close() {
          capture.disarm();
          await cleanupPasskey();
          await h.close();
          await fs.rm(profileDir, { recursive: true, force: true }).catch(() => {});
        },
      };
    },

    async exportProfile({ dir, cookies }) {
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      if (process.platform !== 'win32') await fs.chmod(dir, 0o700);
      const out = path.join(dir, 'cookies.json');
      await fs.writeFile(out, JSON.stringify({ format: 'tevault-cdp-cookies-v1', cookies }, null, 2) + '\n', { mode: 0o600 });
      if (process.platform !== 'win32') await fs.chmod(out, 0o600);
    },
  };
}

export function createAutoBrowserDriver({ env = process.env, workRoot, attach = null, cdpFile = null } = {}) {
  const forced = String(env.TEAA_VAULT_DRIVER || env.TEVAULT_DRIVER || '').trim().toLowerCase();
  if (forced === 'chrome' || forced === 'chromium' || forced === 'edge') {
    return createChromeDriver({ env, workRoot, attach, cdpFile });
  }
  if (forced === 'firefox') {
    return createFirefoxDriver({ env, workRoot });
  }
  const firefox = createFirefoxDriver({ env, workRoot });
  const chrome = createChromeDriver({ env, workRoot, attach, cdpFile });
  let primary = firefox;
  try {
    findFirefox(env, { probeAaExec: false });
    primary = firefox;
  } catch {
    try {
      findChrome(env);
      primary = chrome;
    } catch {
      primary = firefox;
    }
  }
  return {
    name: primary.name,
    hasHardwarePasskey: () => hasHardwareFidoRelay(env),
    hardwarePasskeyInfo: () => readHardwareFidoRelay(env),
    async attachExistingTab(opts = {}) {
      return chrome.attachExistingTab(opts);
    },
    async provisionLogin(opts) {
      return chrome.provisionLogin(opts);
    },
    async openIsolated(opts = {}) {
      return chrome.openIsolated(opts);
    },
    async open(opts = {}) {
      // Person capture needs Chromium CDP (isolated context and password capture).
      if (opts?.isolated) return chrome.open(opts);
      // Non-interactive CTAP2 PKCS#8 passkey injection requires Chromium CDP WebAuthn.
      if ((opts?.passkey && !opts.visible) || opts?.hardwarePasskey) return chrome.open(opts);
      if (opts?.visible && attach) return chrome.open(opts);
      const ep = readInlineBrowserCdpFile(env, { explicitFile: cdpFile });
      if (ep?.refused) throw Object.assign(new Error(ep.reason), { code: 'BROWSER_ATTACH_REFUSED' });
      if (ep) {
        const attached = await attachInlineCdpEndpoint(ep, { cookies: opts?.cookies || [], site: opts?.site || '', url: opts?.url || '' });
        if (attached) return attached;
        if (env?.TESI_INLINE_BROWSER_CDP_REQUIRED === '1') {
          throw Object.assign(new Error('Inline browser CDP unreachable'), { code: 'BROWSER_ATTACH_REFUSED' });
        }
      }
      try {
        return await primary.open(opts);
      } catch (e) {
        if (primary !== chrome && e?.code === 'BROWSER_UNAVAILABLE') {
          return chrome.open(opts);
        }
        throw e;
      }
    },
    async exportProfile(opts) {
      try {
        return await primary.exportProfile(opts);
      } catch (e) {
        if (primary !== chrome) return chrome.exportProfile(opts);
        throw e;
      }
    },
  };
}
