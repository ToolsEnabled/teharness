// Read named sites' cookies and saved logins from a Firefox profile, safely
// while that Firefox may be running: the database and its WAL are copied to a
// private staging folder, and SQLite only ever opens the copy.
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
// node:sqlite is loaded on first use so that servers which never capture do not print its experimental-feature warning.
let DatabaseSync;
import { loginsKey, decryptField } from './nss.js';
import { cookieMatchesSite } from '../names.js';
import { effectiveOsHome } from '../store.js';

export function profileRoots(home = effectiveOsHome(process.env), env = process.env) {
  if (process.platform === 'win32') return [path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Mozilla', 'Firefox')];
  if (process.platform === 'darwin') return [path.join(home, 'Library', 'Application Support', 'Firefox')];
  return [
    path.join(home, '.mozilla', 'firefox'),
    path.join(home, 'snap', 'firefox', 'common', '.mozilla', 'firefox'),
    path.join(home, '.var', 'app', 'org.mozilla.firefox', '.mozilla', 'firefox'),
    path.join(home, '.config', 'mozilla', 'firefox'),
  ];
}

// Profiles named by profiles.ini. Returns [{name, path, isDefault}].
export async function listProfiles(home, env) {
  const out = [];
  for (const root of profileRoots(home, env)) {
    let ini; try { ini = await fs.readFile(path.join(root, 'profiles.ini'), 'utf8'); } catch { continue; }
    const sections = []; let cur = null;
    for (const line of ini.split(/\r?\n/)) {
      const h = /^\[(.+)\]$/.exec(line.trim());
      if (h) { cur = { section: h[1] }; sections.push(cur); continue; }
      const kv = /^([^=]+)=(.*)$/.exec(line.trim());
      if (kv && cur) cur[kv[1]] = kv[2];
    }
    const installDefaults = new Set(sections.filter(s => s.section.startsWith('Install') && s.Default).map(s => s.Default));
    for (const s of sections.filter(s => s.section.startsWith('Profile') && s.Path)) {
      const p = s.IsRelative === '0' ? s.Path : path.join(root, s.Path);
      out.push({ name: s.Name || s.Path, path: p, isDefault: installDefaults.has(s.Path) || s.Default === '1' });
    }
  }
  return out;
}

export async function resolveProfile(explicit, home, env) {
  if (explicit) {
    if (!path.isAbsolute(explicit)) throw new Error('Name an absolute Firefox profile path.');
    return explicit;
  }
  const profiles = await listProfiles(home, env);
  const chosen = profiles.find(p => p.isDefault) || (profiles.length === 1 ? profiles[0] : null);
  if (!chosen) throw new Error(profiles.length ? 'Several Firefox profiles and no default; name one explicitly.' : 'No Firefox profile was found.');
  return chosen.path;
}

function digest(file) {
  try { return crypto.createHash('sha256').update(fsSync.readFileSync(file)).digest('hex'); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

// Copy each database with its -wal until a copy matches the source before and
// after (Firefox may be writing). Never copies -shm; never opens the source.
export async function stableCopy(profileDir, names, stage, attempts = 10) {
  const files = names.flatMap(n => n.endsWith('.db') || n.endsWith('.sqlite') ? [n, n + '-wal'] : [n]);
  for (let i = 0; i < attempts; i++) {
    const before = files.map(f => digest(path.join(profileDir, f)));
    for (const [j, f] of files.entries()) {
      const dst = path.join(stage, f);
      await fs.rm(dst, { force: true });
      if (before[j] !== null) await fs.copyFile(path.join(profileDir, f), dst);
      if (before[j] !== null) await fs.chmod(dst, 0o600);
    }
    const after = files.map(f => digest(path.join(profileDir, f)));
    const copies = files.map(f => digest(path.join(stage, f)));
    if (JSON.stringify(before) === JSON.stringify(after) && JSON.stringify(after) === JSON.stringify(copies))
      return names.filter(n => before[files.indexOf(n)] !== null);
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('Firefox kept writing its databases; no stable copy could be taken. Try again.');
}

function openCopy(file) {
  // Opening the private copy read-write lets SQLite fold in the copied WAL.
  const db = new DatabaseSync(file);
  const ok = db.prepare('PRAGMA quick_check').get();
  if (Object.values(ok)[0] !== 'ok') { db.close(); throw new Error('Copied Firefox database failed its integrity check.'); }
  return db;
}

export function normalizeSite(site) {
  let s = String(site || '').trim().toLowerCase();
  if (!s) throw new Error('Name a site.');
  if (/^[a-z]+:\/\//.test(s)) s = new URL(s).hostname;
  s = s.replace(/^\.+/, '').replace(/\/.*$/, '').replace(/:\d+$/, '');
  if (!/^[a-z0-9.-]+$/.test(s) || s.includes('..')) throw new Error('Site must be a host name such as example.com.');
  return s;
}

export function hostMatches(host, site) {
  const h = String(host || '').toLowerCase().replace(/^\./, '');
  return h === site || h.endsWith('.' + site);
}

// Firefox stores expiry in ms since 2025 builds; older profiles use seconds.
const expiryMs = v => (v > 1e11 ? Number(v) : Number(v) * 1000);
// Firefox SQLite sameSite=256 means 'default' (unset); mapping it to 'none'
// makes BiDi reject non-Secure cookies (such as .google.com SID/HSID).
const SAMESITE = { 0: 'none', 1: 'lax', 2: 'strict', 256: 'default' };

// LZ4 block decoder for Firefox's mozLz4 session-store files.
export function mozLz4Decode(buf) {
  if (buf.subarray(0, 8).toString('latin1') !== 'mozLz40\0') throw new Error('Not a mozLz4 file.');
  const size = buf.readUInt32LE(8), src = buf.subarray(12), out = Buffer.alloc(size);
  let i = 0, o = 0;
  while (i < src.length) {
    const token = src[i++];
    let lit = token >> 4;
    if (lit === 15) { let b; do { b = src[i++]; lit += b; } while (b === 255); }
    src.copy(out, o, i, i + lit); i += lit; o += lit;
    if (i >= src.length) break;
    const off = src[i] | (src[i + 1] << 8); i += 2;
    let len = token & 15;
    if (len === 15) { let b; do { b = src[i++]; len += b; } while (b === 255); }
    len += 4;
    for (let k = 0; k < len; k++, o++) out[o] = out[o - off];
  }
  return out.subarray(0, o);
}

async function sessionStoreCookies(profileDir) {
  // A running Firefox keeps session (no-expiry) cookies only in its session
  // store, rewritten atomically; read the newest copy that parses.
  for (const rel of ['sessionstore-backups/recovery.jsonlz4', 'sessionstore.jsonlz4', 'sessionstore-backups/recovery.baklz4']) {
    try {
      const data = JSON.parse(mozLz4Decode(await fs.readFile(path.join(profileDir, rel))).toString('utf8'));
      return { cookies: data.cookies || [], source: rel };
    } catch { /* missing or mid-write: try the next */ }
  }
  return { cookies: [], source: null };
}

// Capture cookies + saved logins for the named sites. Returns per-site
// records with values (for the vault only) and a values-free summary.
export async function captureSites(profileDir, sites, { primaryPassword = '', stageRoot = os.tmpdir() } = {}) {
  ({ DatabaseSync } = await import('node:sqlite'));
  await fs.mkdir(stageRoot, { recursive: true, mode: 0o700 });
  const stage = await fs.mkdtemp(path.join(stageRoot, 'stage-'));
  await fs.chmod(stage, 0o700);
  try {
    const copied = await stableCopy(profileDir, ['cookies.sqlite', 'logins.json', 'key4.db', 'logins.db'], stage);
    const result = Object.fromEntries(sites.map(s => [s, { cookies: [], logins: [], notes: [] }]));
    if (copied.includes('cookies.sqlite')) {
      const db = openCopy(path.join(stage, 'cookies.sqlite'));
      try {
        const rows = db.prepare('SELECT name, value, host, path, expiry, isSecure, isHttpOnly, sameSite, originAttributes FROM moz_cookies').all();
        for (const r of rows) for (const s of sites) if (cookieMatchesSite(r.host, s) && !r.originAttributes)
          result[s].cookies.push({ name: r.name, value: r.value, domain: r.host, path: r.path, secure: !!r.isSecure, httpOnly: !!r.isHttpOnly, sameSite: SAMESITE[r.sameSite] || 'default', expiresMs: expiryMs(r.expiry) });
      } finally { db.close(); }
    } else for (const s of sites) result[s].notes.push('cookies.sqlite missing: persistent cookies could not be checked');
    const ss = await sessionStoreCookies(profileDir);
    for (const c of ss.cookies) for (const s of sites) if (cookieMatchesSite(c.host, s) && !(c.originAttributes && Object.values(c.originAttributes).some(Boolean)))
      if (!result[s].cookies.some(x => x.name === c.name && x.domain === c.host && x.path === (c.path || '/')))
        result[s].cookies.push({ name: c.name, value: c.value ?? '', domain: c.host, path: c.path || '/', secure: !!c.secure, httpOnly: !!c.httponly, sameSite: SAMESITE[c.sameSite] || 'default', expiresMs: null });
    if (!ss.source) for (const s of sites) result[s].notes.push('no session store found: session-only cookies could not be checked');
    if (copied.includes('logins.json')) {
      if (!copied.includes('key4.db')) throw new Error('logins.json has no matching key4.db.');
      const k = openCopy(path.join(stage, 'key4.db'));
      let key;
      try { key = loginsKey({ metaData: k.prepare('SELECT id, item1, item2 FROM metaData').all(), nssPrivate: k.prepare('SELECT a11, a102 FROM nssPrivate').all() }, primaryPassword); }
      finally { k.close(); }
      const logins = JSON.parse(await fs.readFile(path.join(stage, 'logins.json'), 'utf8')).logins || [];
      for (const l of logins) {
        let host; try { host = new URL(l.hostname).hostname; } catch { continue; }
        for (const s of sites) if (hostMatches(host, s)) result[s].logins.push({
          origin: l.hostname, formActionOrigin: l.formSubmitURL || null, httpRealm: l.httpRealm || null,
          usernameField: l.usernameField || null, passwordField: l.passwordField || null,
          username: decryptField(l.encryptedUsername, key), password: decryptField(l.encryptedPassword, key),
          timePasswordChanged: l.timePasswordChanged || null,
        });
      }
      key.fill(0);
    } else for (const s of sites) result[s].notes.push('logins.json missing: saved logins could not be checked');
    if (copied.includes('logins.db')) {
      const db = openCopy(path.join(stage, 'logins.db'));
      try {
        const n = db.prepare('SELECT count(*) AS n FROM loginsL WHERE is_deleted = 0').get().n;
        if (n) for (const s of sites) result[s].notes.push('logins.db (new Firefox store) has entries this version cannot read: could not be checked');
      } catch { /* schema absent: nothing stored there */ } finally { db.close(); }
    }
    return { result, sessionStore: ss.source };
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
}
