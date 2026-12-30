// Encrypted local store. AES-256-GCM over one JSON document; the key comes from
// the operating system's credential store (macOS Keychain, Windows DPAPI, or the
// Linux Secret Service when opted in), a key file (created 0600 on first use; the
// fallback, and the default on Linux), or a passphrase file (scrypt). Where the
// key lives and how it moves between places: key-store.js. No network.
// Primitives are node:crypto only (scrypt, AES-256-GCM, SHA-256), the same
// family 1.0.50's NOTICE lists.
//
// Ported from the 1.0.50 vault's *behaviour*, which the app implements outside
// the open-source tree (tools/secrets.ps1 on Windows, a keyring helper on
// Linux): atomic 0600 writes (vault-access-policy.cjs writePolicy), "unreadable
// is not absent" (vault-presence.cjs: readable:false, never an empty list), and
// a store keyed away from the person's desktop session.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { emptyDoc, migrateV1, downgradeToV1, isIdentityCookie, isDomainCookie, validLabel, SCHEMA } from './accounts.js';
import {
  DPAPI_BLOB, KEYSTORE_MARKER, keyIdOf, keyStorePolicy, newVaultUsesOsStore, osKeyStore, readKeyStoreMarker,
  validKeyText, vaultIdOf, writeKeyStoreMarker,
} from './key-store.js';

// The AAD names the envelope format. Schema 1 (TEVault 0.1.x) used
// 'teaa-vault store v1' and still opens with it. Schema 2 (several accounts per
// site) is sealed as envelope v:2 under 'teaa-vault store v2': a 0.1.x reader
// refuses v:2 before decrypting (VAULT_FORMAT_UNKNOWN), and a v:2 file whose
// v field is edited back to 1 fails authentication instead of being misread.
const AAD_V1 = Buffer.from('teaa-vault store v1');
const AAD_V2 = Buffer.from('teaa-vault store v2');
const aadFor = v => (v === 1 ? AAD_V1 : v === 2 ? AAD_V2 : null);
export const CURRENT_ENVELOPE = 2;
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export function effectiveOsHome(env = process.env) {
  let pwHome = '';
  try { pwHome = os.userInfo().homedir || ''; } catch { /* ignore */ }
  const envHome = env.HOME || env.USERPROFILE || '';
  if (envHome && fs.existsSync(envHome)) {
    const relVault = process.platform === 'darwin'
      ? path.join('Library', 'Application Support', 'teaa-vault')
      : path.join('.local', 'share', 'teaa-vault');
    if (pwHome && pwHome !== envHome && fs.existsSync(path.join(pwHome, relVault)) && !fs.existsSync(path.join(envHome, relVault))) {
      return pwHome;
    }
    return envHome;
  }
  return (pwHome && fs.existsSync(pwHome)) ? pwHome : os.homedir();
}

export function defaultHome(env = process.env) {
  if (env.TEAA_VAULT_HOME) return env.TEAA_VAULT_HOME;
  if (env.TEVAULT_HOME) return env.TEVAULT_HOME;
  const baseHome = effectiveOsHome(env);
  if (process.platform === 'win32') return path.join(env.LOCALAPPDATA || path.join(baseHome, 'AppData', 'Local'), 'teaa-vault');
  if (process.platform === 'darwin') return path.join(baseHome, 'Library', 'Application Support', 'teaa-vault');
  const xdg = env.XDG_DATA_HOME && fs.existsSync(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : path.join(baseHome, '.local', 'share');
  const userVault = path.join(xdg, 'teaa-vault');
  if (!env.XDG_DATA_HOME && !env.HOME && !fs.existsSync(userVault) && fs.existsSync('/var/lib/tesi/state/instance/vault')) {
    return '/var/lib/tesi/state/instance/vault';
  }
  if (!env.XDG_DATA_HOME && (baseHome === '/var/lib/tesi/home' || baseHome === '/home/user') && !fs.existsSync(userVault) && fs.existsSync('/var/lib/tesi/state/instance/vault')) {
    return '/var/lib/tesi/state/instance/vault';
  }
  return userVault;
}

// Read the key file only as a private regular file of this user: no symlink is followed, and a file owned
// by someone else or readable by other OS users is refused (VAULT_KEY_NOT_PRIVATE). A loose key is not
// narrowed and used: it may already have been copied, so the owner fixes the mode and rotates.
export function readPrivateKeyFile(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw Object.assign(new Error('The vault key is not a regular file.'), { code: 'VAULT_KEY_NOT_PRIVATE' });
    if (process.platform !== 'win32') {
      if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
        throw Object.assign(new Error('The vault key belongs to another user.'), { code: 'VAULT_KEY_NOT_PRIVATE' });
      }
      if (st.mode & 0o077) {
        throw Object.assign(new Error(`The vault key can be read by other OS users (mode ${(st.mode & 0o777).toString(8)}).`), { code: 'VAULT_KEY_NOT_PRIVATE' });
      }
    }
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

// Atomic 0600 write: temporary file, fsync, rename, fsync of the folder.
export function writePrivate(file, data) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  try { fs.writeSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  try { const dfd = fs.openSync(path.dirname(file), 'r'); try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); } } catch { /* best effort */ }
}

export function seal(obj, key, extra = {}, v = null) {
  const ver = v === null || v === undefined ? (obj && typeof obj === 'object' && obj.schema === SCHEMA ? 2 : 1) : v;
  if (!aadFor(ver)) throw Object.assign(new Error('Unknown vault format.'), { code: 'VAULT_FORMAT_UNKNOWN' });
  const nonce = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, nonce); c.setAAD(aadFor(ver));
  const ct = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return JSON.stringify({ v: ver, ...extra, nonce: nonce.toString('base64'), tag: c.getAuthTag().toString('base64'), ct: ct.toString('base64') });
}

export function envelopeVersion(text) {
  try { const v = JSON.parse(text).v; return v === 1 || v === 2 ? v : null; } catch { return null; }
}

export function unseal(text, key) {
  const box = JSON.parse(text);
  if (!aadFor(box?.v)) throw Object.assign(new Error('Unknown vault format.'), { code: 'VAULT_FORMAT_UNKNOWN' });
  // GCM accepts shorter tags unless told otherwise; seal() always writes 16 bytes, so accept only that.
  const tag = Buffer.from(String(box.tag || ''), 'base64');
  if (tag.length !== 16) throw Object.assign(new Error('The vault could not be opened with this key.'), { code: 'VAULT_KEY_MISMATCH' });
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(box.nonce, 'base64'), { authTagLength: 16 });
  d.setAAD(aadFor(box.v));
  d.setAuthTag(tag);
  let doc;
  try { doc = JSON.parse(Buffer.concat([d.update(Buffer.from(box.ct, 'base64')), d.final()]).toString('utf8')); }
  catch { throw Object.assign(new Error('The vault could not be opened with this key.'), { code: 'VAULT_KEY_MISMATCH' }); }
  if (box.v === 2 && doc?.schema !== SCHEMA) throw Object.assign(new Error('Unknown vault format.'), { code: 'VAULT_FORMAT_UNKNOWN' });
  return doc;
}

export const passphraseKey = (pass, salt) => crypto.scryptSync(pass, salt, 32, SCRYPT);

function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

const EMPTY = emptyDoc;
const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');
const fail = (code, message = 'The vault could not be migrated safely; nothing was changed.') => Object.assign(new Error(message), { code });

export class Store {
  constructor(home, env = process.env, options = null) {
    this.home = home;
    this.env = env;
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    fs.chmodSync(home, 0o700);
    this.file = path.join(home, 'vault.enc');
    this.lockDir = path.join(home, '.lock');
    this._key = null;
    this._pass = null;
    this._salt = null;
    this._readCache = null;
    this._lockDepth = 0;
    this._sharedOsKeyCache = options?.osKeyCache instanceof Map ? options.osKeyCache : null;
  }

  // { ok, key, kdf } or { ok:false, code }. The first run creates a key file;
  // an existing store whose key file is gone is KEY_MISSING, never a fresh key
  // (a fresh key would make the existing records unreadable and then let the
  // next save overwrite them).
  resolveKey(_again = false) {
    const exists = fs.existsSync(this.file);
    const passFile = this.env.TEAA_VAULT_PASSPHRASE_FILE || this.env.TEVAULT_PASSPHRASE_FILE;
    if (passFile) {
      let salt = null;
      if (exists) { try { salt = JSON.parse(fs.readFileSync(this.file, 'utf8')).salt || null; } catch { /* reported by read() */ } }
      let pass;
      try { pass = fs.readFileSync(passFile, 'utf8').replace(/\r?\n$/, ''); } catch { return { ok: false, code: 'VAULT_KEY_MISSING' }; }
      if (!pass) return { ok: false, code: 'VAULT_KEY_MISSING' };
      if (!salt) {
        if (exists) return { ok: false, code: 'VAULT_KEY_MISMATCH' };
        salt = crypto.randomBytes(16).toString('base64');
      }
      if (!this._key || this._pass !== pass || this._salt !== salt) {
        this._key = passphraseKey(pass, Buffer.from(salt, 'base64'));
        this._pass = pass;
        this._salt = salt;
      }
      return { ok: true, key: this._key, kdf: { kdf: 'scrypt', salt } };
    }
    // An explicitly named key file is always used as a file. Otherwise vault.keystore.json says where the key
    // lives (key-store.js); without it the key is vault.key, as in every earlier version.
    const explicitKeyFile = this.env.TEAA_VAULT_KEY_FILE || this.env.TEVAULT_KEY_FILE || '';
    const keyFile = explicitKeyFile || path.join(this.home, 'vault.key');
    let marker = null;
    if (!explicitKeyFile) {
      try { marker = readKeyStoreMarker(this.home); } catch (e) { return { ok: false, code: e.code || 'VAULT_KEYSTORE_MARKER_INVALID' }; }
      if (marker?.backend === 'os') return this._osKey(marker);
    }
    if (!fs.existsSync(keyFile)) {
      if (exists || _again) return { ok: false, code: 'VAULT_KEY_MISSING' };
      const made = this._firstKey(keyFile, { tryOs: !explicitKeyFile && !marker, explicit: Boolean(explicitKeyFile) });
      if (!made.ok) return made;
      return this.resolveKey(true);
    }
    let key;
    try { key = Buffer.from(readPrivateKeyFile(keyFile).trim(), 'base64'); }
    catch (e) { return { ok: false, code: e.code === 'VAULT_KEY_NOT_PRIVATE' ? e.code : 'VAULT_KEY_MISSING' }; }
    if (key.length !== 32) return { ok: false, code: 'VAULT_KEY_INVALID' };
    return { ok: true, key, kdf: { kdf: 'keyfile' } };
  }

  // The first key of a new vault, made under the vault lock so that two processes opening a new vault at the same
  // time cannot each make a key (the vault would be sealed with one and the other kept, losing its records).
  // Re-checked under the lock; returns { ok } and the caller reads whatever key now exists.
  _firstKey(keyFile, { tryOs, explicit }) {
    let unlock;
    try { unlock = this.lock(); } catch (e) { return { ok: false, code: e.code || 'VAULT_BUSY' }; }
    try {
      if (fs.existsSync(this.file) || fs.existsSync(keyFile)) return { ok: true };
      if (!explicit) {
        let marker;
        try { marker = readKeyStoreMarker(this.home); } catch (e) { return { ok: false, code: e.code || 'VAULT_KEYSTORE_MARKER_INVALID' }; }
        if (marker?.backend === 'os') return { ok: true };
        if (marker) tryOs = false;
      }
      if (tryOs) {
        const created = this._createKey(keyFile);
        if (created) return created.ok ? { ok: true } : created;
      }
      if (!fs.existsSync(keyFile)) writePrivate(keyFile, crypto.randomBytes(32).toString('base64') + '\n');
      return { ok: true };
    } finally { unlock(); }
  }

  _keyStore() {
    return osKeyStore(this.env, this.home, this._keyStoreOptions || {});
  }

  _clearSharedOsKeyCache() {
    if (!this._sharedOsKeyCache) return;
    const prefix = `${path.resolve(this.home)}:`;
    for (const k of this._sharedOsKeyCache.keys()) {
      if (k.startsWith(prefix)) this._sharedOsKeyCache.delete(k);
    }
  }

  // Key held by the OS store. Cached per instance and (when configured via options.osKeyCache, e.g. vault-ui)
  // at process level per vault home + marker/DPAPI stamp so repeated HTTP requests never re-spawn PowerShell/Keychain.
  // A locked or missing item is reported; a new key is never made here.
  _osKey(marker) {
    let blobStamp = '';
    if (marker.provider === 'dpapi') {
      try {
        const st = fs.statSync(path.join(this.home, DPAPI_BLOB));
        blobStamp = `:${st.mtimeMs}:${st.size}`;
      } catch {
        blobStamp = ':missing';
      }
    }
    const ident = `${marker.provider}:${marker.id}:${marker.keyId}${blobStamp}`;
    if (this._osKeyCache?.ident === ident) return { ok: true, key: this._osKeyCache.key, kdf: { kdf: 'keyfile' } };
    const sharedKey = this._sharedOsKeyCache ? `${path.resolve(this.home)}:${ident}` : null;
    if (sharedKey && this._sharedOsKeyCache.has(sharedKey)) {
      const cached = this._sharedOsKeyCache.get(sharedKey);
      this._osKeyCache = { ident, key: cached };
      return { ok: true, key: cached, kdf: { kdf: 'keyfile' } };
    }
    const os = this._keyStore();
    if (!os || os.name !== marker.provider) return { ok: false, code: 'VAULT_KEYSTORE_UNAVAILABLE' };
    const got = os.lookup(marker.id);
    if (!got.ok) {
      this._clearSharedOsKeyCache();
      return { ok: false, code: got.code || 'VAULT_KEYSTORE_UNAVAILABLE' };
    }
    if (!validKeyText(got.secret)) {
      this._clearSharedOsKeyCache();
      return { ok: false, code: 'VAULT_KEY_INVALID' };
    }
    if (keyIdOf(got.secret) !== marker.keyId) {
      this._clearSharedOsKeyCache();
      return { ok: false, code: 'VAULT_KEY_MISMATCH' };
    }
    const key = Buffer.from(got.secret.trim(), 'base64');
    this._osKeyCache = { ident, key };
    if (sharedKey) {
      this._clearSharedOsKeyCache();
      this._sharedOsKeyCache.set(sharedKey, key);
    }
    return { ok: true, key, kdf: { kdf: 'keyfile' } };
  }

  // First key of a new vault (no vault.enc, no key file, no marker). Under the key-store policy the key goes to
  // the OS store when that store answers now without a prompt and reads the key back; otherwise null (the caller
  // writes vault.key, recording why when the OS store was tried). Policy "os" refuses instead of falling back.
  _createKey(keyFile) {
    let policy;
    try { policy = keyStorePolicy(this.env); } catch (e) { return { ok: false, code: e.code }; }
    const platform = this._keyStoreOptions?.platform || process.platform;
    if (!newVaultUsesOsStore(policy, platform)) return null;
    const os = this._keyStore();
    const refuse = (code) => (policy === 'os' ? { ok: false, code } : null);
    if (!os) return refuse('VAULT_KEYSTORE_UNAVAILABLE');
    const probe = os.probe();
    if (!probe.ok) {
      if (policy === 'os') return { ok: false, code: probe.code || 'VAULT_KEYSTORE_UNAVAILABLE' };
      writePrivate(keyFile, crypto.randomBytes(32).toString('base64') + '\n');
      writeKeyStoreMarker(this.home, { backend: 'file', fallback: { tried: os.name, code: probe.code || 'VAULT_KEYSTORE_UNAVAILABLE', at: new Date().toISOString() } });
      return null;
    }
    const text = crypto.randomBytes(32).toString('base64') + '\n';
    const id = vaultIdOf(this.home);
    const stored = os.store(id, text);
    const back = stored.ok ? os.lookup(id) : stored;
    if (!back.ok || back.secret?.trim() !== text.trim()) {
      try { os.clear(id); } catch { /* nothing usable was stored */ }
      return refuse(back.code || 'VAULT_KEYSTORE_UNAVAILABLE');
    }
    writeKeyStoreMarker(this.home, { backend: 'os', provider: os.name, id, keyId: keyIdOf(text), createdAt: new Date().toISOString() });
    this._osKeyCache = null; this._clearSharedOsKeyCache();
    return this._osKey(readKeyStoreMarker(this.home));
  }

  // Where this vault's key is: counts and names only, never the key.
  keyStoreStatus() {
    let marker = null;
    let markerError = null;
    try { marker = readKeyStoreMarker(this.home); } catch (e) { markerError = e.code; }
    const explicitKeyFile = this.env.TEAA_VAULT_KEY_FILE || this.env.TEVAULT_KEY_FILE || '';
    const passFile = this.env.TEAA_VAULT_PASSPHRASE_FILE || this.env.TEVAULT_PASSPHRASE_FILE || '';
    let policy = null;
    try { policy = keyStorePolicy(this.env); } catch (e) { policy = e.code; }
    return {
      ok: !markerError,
      backend: passFile ? 'passphrase' : explicitKeyFile ? 'file' : (marker?.backend || 'file'),
      provider: marker?.backend === 'os' ? marker.provider : null,
      explicitKeyFile: Boolean(explicitKeyFile),
      keyFilePresent: fs.existsSync(explicitKeyFile || path.join(this.home, 'vault.key')),
      vaultPresent: fs.existsSync(this.file),
      policy,
      fallback: marker?.fallback || null,
      ...(markerError ? { code: markerError } : {}),
    };
  }

  // Move the key between the key file and the OS store without losing the vault. Under the vault lock:
  //  1. read the current key and open vault.enc with it (refuse if it does not open);
  //  2. write the key to the target and read it back;
  //  3. switch vault.keystore.json, then open vault.enc again through a fresh reader that uses only the target;
  //  4. only then remove the old copy. Any failure before 4 restores the previous marker and removes the new copy.
  // Returns names and counts only.
  migrateKeyStore(to) {
    if (!['os', 'file'].includes(to)) throw fail('VAULT_KEYSTORE_TARGET_INVALID', 'Choose --to os or --to file.');
    if (this.env.TEAA_VAULT_KEY_FILE || this.env.TEVAULT_KEY_FILE || this.env.TEAA_VAULT_PASSPHRASE_FILE || this.env.TEVAULT_PASSPHRASE_FILE) {
      throw fail('VAULT_KEYSTORE_EXPLICIT', 'This vault uses an explicitly named key or passphrase file; it is not moved.');
    }
    const unlock = this.lock();
    try {
      const before = readKeyStoreMarker(this.home);
      const from = before?.backend === 'os' ? 'os' : 'file';
      if (from === to) return { ok: true, changed: false, backend: to, provider: before?.provider || null };
      const current = this.resolveKey();
      if (!current.ok) throw fail(current.code, 'The current key could not be read; nothing was changed.');
      const keyText = `${current.key.toString('base64')}\n`;
      const exists = fs.existsSync(this.file);
      const proof = exists ? sha256(Buffer.from(JSON.stringify(unseal(fs.readFileSync(this.file, 'utf8'), current.key)))) : null;
      const keyFile = path.join(this.home, 'vault.key');
      const os = this._keyStore();
      if (!os) throw fail('VAULT_KEYSTORE_UNAVAILABLE', 'This platform has no supported OS credential store.');
      const reopen = () => {
        const fresh = new Store(this.home, this.env);
        fresh._keyStoreOptions = this._keyStoreOptions;
        const k = fresh.resolveKey();
        if (!k.ok || !k.key.equals(current.key)) return false;
        return !exists || sha256(Buffer.from(JSON.stringify(unseal(fs.readFileSync(this.file, 'utf8'), k.key)))) === proof;
      };
      const restore = () => {
        if (before) writeKeyStoreMarker(this.home, before);
        else try { fs.unlinkSync(path.join(this.home, KEYSTORE_MARKER)); } catch { /* none */ }
        this._osKeyCache = null; this._clearSharedOsKeyCache();
      };
      if (to === 'os') {
        const probe = os.probe();
        if (!probe.ok) throw fail(probe.code || 'VAULT_KEYSTORE_UNAVAILABLE', 'The OS credential store is not available now; nothing was changed.');
        const id = vaultIdOf(this.home);
        const stored = os.store(id, keyText);
        const back = stored.ok ? os.lookup(id) : stored;
        if (!back.ok || back.secret?.trim() !== keyText.trim()) {
          try { os.clear(id); } catch { /* nothing usable stored */ }
          throw fail(back.code || 'VAULT_KEYSTORE_UNAVAILABLE', 'The OS credential store did not keep the key; nothing was changed.');
        }
        writeKeyStoreMarker(this.home, { backend: 'os', provider: os.name, id, keyId: keyIdOf(keyText), createdAt: new Date().toISOString(), migratedFrom: 'file' });
        this._osKeyCache = null; this._clearSharedOsKeyCache();
        let opened = false;
        try { opened = reopen(); } catch { opened = false; }
        if (!opened) {
          restore();
          try { os.clear(id); } catch { /* best effort */ }
          throw fail('VAULT_KEYSTORE_VERIFY_FAILED', 'The vault did not open with the stored copy; the key file was kept and nothing else changed.');
        }
        try { fs.unlinkSync(keyFile); } catch (e) { if (e.code !== 'ENOENT') throw e; }
        try { const dfd = fs.openSync(this.home, 'r'); try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); } } catch { /* best effort */ }
        return { ok: true, changed: true, backend: 'os', provider: os.name, vaultVerified: exists, keyFileRemoved: true };
      }
      // os -> file
      writePrivate(keyFile, keyText);
      writeKeyStoreMarker(this.home, { backend: 'file', migratedFrom: before.provider, at: new Date().toISOString() });
      this._osKeyCache = null; this._clearSharedOsKeyCache();
      let opened = false;
      try { opened = reopen(); } catch { opened = false; }
      if (!opened) {
        restore();
        try { fs.unlinkSync(keyFile); } catch { /* best effort */ }
        throw fail('VAULT_KEYSTORE_VERIFY_FAILED', 'The vault did not open with the key file; the OS copy was kept and nothing else changed.');
      }
      const cleared = os.name === before.provider ? os.clear(before.id) : { ok: false };
      return { ok: true, changed: true, backend: 'file', provider: null, vaultVerified: exists, osCopyRemoved: Boolean(cleared.ok) };
    } finally { unlock(); }
  }

  // { readable, code, data }. ABSENT (no file yet) is readable and empty.
  // Anything else that stops us reading is readable:false, data:null.
  read() {
    const k = this.resolveKey();
    if (!k.ok) { this._readCache = null; return { readable: false, code: k.code, data: null }; }
    let text;
    try { text = fs.readFileSync(this.file, 'utf8'); }
    catch (e) {
      this._readCache = null;
      return e.code === 'ENOENT' ? { readable: true, code: 'VAULT_STORE_ABSENT', data: EMPTY(), key: k, token: 'absent' } : { readable: false, code: 'VAULT_READ_FAILED', data: null };
    }
    if (this._readCache && this._readCache.text === text && k.key.equals(this._readCache.keyBuf)) {
      return {
        readable: true,
        code: 'VAULT_READ',
        data: JSON.parse(this._readCache.dataJson),
        key: k,
        format: this._readCache.format,
        token: this._readCache.token,
      };
    }
    try {
      const raw = unseal(text, k.key);
      const format = envelopeVersion(text);
      // A schema-1 store is shown through the schema-2 view; it is converted on
      // disk only by an explicit migrate().
      const data = format === 1 ? migrateV1(raw).data : raw;
      if (!data.sites || typeof data.sites !== 'object' || Array.isArray(data.sites)) throw fail('VAULT_FORMAT_UNKNOWN');
      data.exports ||= [];
      const dataJson = JSON.stringify(data);
      const token = `${sha256(text)}:${sha256(k.key)}`;
      this._readCache = { text, keyBuf: Buffer.from(k.key), format, dataJson, token };
      return { readable: true, code: 'VAULT_READ', data, key: k, format, token };
    } catch (e) {
      this._readCache = null;
      return { readable: false, code: e.code || 'VAULT_READ_FAILED', data: null };
    }
  }

  // Cross-process lock (a directory). Re-entrant within this Store, so a step that already holds it (transact,
  // migrate) can make a new vault's first key under the same lock.
  lock(timeoutMs = 8000) {
    if (this._lockDepth > 0) {
      this._lockDepth += 1;
      let released = false;
      return () => { if (!released) { released = true; this._lockDepth -= 1; } };
    }
    const end = Date.now() + timeoutMs;
    for (;;) {
      try { fs.mkdirSync(this.lockDir, { mode: 0o700 }); break; }
      catch (e) {
        if (e.code !== 'EEXIST') throw e;
        try { if (Date.now() - fs.statSync(this.lockDir).mtimeMs > 30000) { fs.rmdirSync(this.lockDir); continue; } } catch { continue; }
        if (Date.now() > end) throw Object.assign(new Error('The vault is busy.'), { code: 'VAULT_BUSY' });
        sleepSync(25);
      }
    }
    this._lockDepth = 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this._lockDepth -= 1;
      if (this._lockDepth === 0) { try { fs.rmdirSync(this.lockDir); } catch { /* already gone */ } }
    };
  }

  // Read-modify-write under a cross-process lock. fn gets the document and may
  // return { save:false } to leave it untouched. Unreadable store: refuses and
  // never writes (1.0.50: "decisions we cannot see must not be overwritten by
  // the few we can").
  // A schema-1 store is readable but never written by 0.2.0: an admin runs
  // `tevault migrate` once. (No automatic migration, so a rollback to 0.1.1
  // stays rolled back even while 0.2.0 processes are still running.)
  transact(fn) {
    const unlock = this.lock();
    try {
      const r = this.read();
      if (!r.readable) throw Object.assign(new Error('The vault could not be read.'), { code: r.code });
      if (r.format === 1) throw fail('VAULT_MIGRATION_NEEDED', 'This vault is still in the TEVault 0.1.x format; run tevault migrate.');
      const out = fn(r.data);
      if (!out || out.save !== false) writePrivate(this.file, seal(r.data, r.key.key, r.key.kdf, 2));
      return out;
    } finally { unlock(); }
  }

  // Explicit schema 1 -> 2 migration. Returns a counts-only report.
  migrate({ now } = {}) {
    const unlock = this.lock();
    try { return this._migrateLocked({ now }); } finally { unlock(); }
  }

  // Caller holds the lock. Steps, each verified before the next:
  //  1. read the schema-1 file and open it;
  //  2. write a byte-for-byte backup (0600, folder 0700) and prove the backup
  //     opens to the same document;
  //  3. convert; prove every site, value, export and other top-level key made
  //     it across (never an empty replacement);
  //  4. write the schema-2 file atomically and prove it reads back identically.
  _migrateLocked({ now } = {}) {
    const k = this.resolveKey();
    if (!k.ok) throw fail(k.code);
    let text;
    try { text = fs.readFileSync(this.file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return { migrated: false, code: 'VAULT_STORE_ABSENT' }; throw fail('VAULT_READ_FAILED'); }
    const v = envelopeVersion(text);
    if (v === 2) { const d = unseal(text, k.key); return { migrated: false, code: 'ALREADY_SCHEMA_2', sites: Object.keys(d.sites).length, accounts: countAccounts(d) }; }
    if (v !== 1) throw fail('VAULT_FORMAT_UNKNOWN');
    const v1 = unseal(text, k.key);
    v1.records ||= {}; v1.exports ||= [];
    const backupDir = path.join(this.home, 'backups');
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 }); fs.chmodSync(backupDir, 0o700);
    const stamp = (now || new Date().toISOString()).replace(/[:.]/g, '-');
    const backup = path.join(backupDir, `vault.enc.schema1-${stamp}-${crypto.randomBytes(3).toString('hex')}`);
    const fd = fs.openSync(backup, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    try { fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    const backText = fs.readFileSync(backup, 'utf8');
    if (sha256(backText) !== sha256(text) || JSON.stringify(unseal(backText, k.key)) !== JSON.stringify(unseal(text, k.key))) throw fail('VAULT_BACKUP_UNVERIFIED');
    const { data, report } = migrateV1(v1, now);
    verifyMigration(v1, data);
    writePrivate(this.file, seal(data, k.key, k.kdf, 2));
    const back = fs.readFileSync(this.file, 'utf8');
    if (envelopeVersion(back) !== 2 || JSON.stringify(unseal(back, k.key)) !== JSON.stringify(data)) {
      writePrivate(this.file, text); // put the verified original back
      throw fail('VAULT_MIGRATION_FAILED');
    }
    return { migrated: true, code: 'MIGRATED', backup, records: report.records, accounts: report.accounts, split: report.split, placeholder: report.placeholder, exports: data.exports.length };
  }

  // Rollback helper for TEVault 0.1.1: writes a schema-1 file after a backup
  // of the schema-2 file. Counts-only report.
  downgrade({ now } = {}) {
    const unlock = this.lock();
    try {
      const k = this.resolveKey();
      if (!k.ok) throw fail(k.code);
      const text = fs.readFileSync(this.file, 'utf8');
      const v = envelopeVersion(text);
      if (v === 1) return { downgraded: false, code: 'ALREADY_SCHEMA_1' };
      if (v !== 2) throw fail('VAULT_FORMAT_UNKNOWN');
      const v2 = unseal(text, k.key);
      const backupDir = path.join(this.home, 'backups');
      fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 }); fs.chmodSync(backupDir, 0o700);
      const stamp = (now || new Date().toISOString()).replace(/[:.]/g, '-');
      const backup = path.join(backupDir, `vault.enc.schema2-${stamp}-${crypto.randomBytes(3).toString('hex')}`);
      const fd = fs.openSync(backup, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
      try { fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      if (JSON.stringify(unseal(fs.readFileSync(backup, 'utf8'), k.key)) !== JSON.stringify(v2)) throw fail('VAULT_BACKUP_UNVERIFIED');
      const { data, report } = downgradeToV1(v2);
      if (Object.keys(v2.sites).length && !Object.keys(data.records).length) throw fail('VAULT_MIGRATION_FAILED');
      writePrivate(this.file, seal(data, k.key, k.kdf, 1));
      if (JSON.stringify(unseal(fs.readFileSync(this.file, 'utf8'), k.key)) !== JSON.stringify(data)) { writePrivate(this.file, text); throw fail('VAULT_MIGRATION_FAILED'); }
      return { downgraded: true, code: 'DOWNGRADED', backup, sites: report.sites, accountsDropped: report.accountsDropped, sitesWithDroppedAccounts: report.sitesWithDroppedAccounts.length };
    } finally { unlock(); }
  }

  // Credential values: cookies (except a site's public account-name cookie),
  // passwords, one-time-code secrets and service keys.
  static hardSecretValues(data) {
    const out = Store.nonCardHardSecretValues(data);
    for (const c of Object.values(data?.cards || {})) for (const value of Object.values(c?.card || {})) if (typeof value === 'string' && value) out.add(value);
    return out;
  }

  static nonCardHardSecretValues(data) {
    const out = new Set();
    for (const [site, entry] of Object.entries(data?.sites || {})) {
      for (const a of entry.accounts || []) {
        for (const c of a.cookies || []) if (c.value && !isIdentityCookie(site, c) && !isDomainCookie(site, c)) out.add(c.value);
        if (a.login?.password) out.add(a.login.password);
        if (a.pendingLogin?.password) out.add(a.pendingLogin.password);
        for (const old of a.loginHistory || []) if (old?.password) out.add(old.password);
        if (a.passkey && typeof a.passkey === 'object') {
          if (typeof a.passkey.pkcs8 === 'string' && a.passkey.pkcs8) {
            out.add(a.passkey.pkcs8);
            const derB64 = a.passkey.pkcs8.replace(/-----BEGIN [^-]+-----|-----END [^-]+-----|\s+/g, '');
            if (derB64) out.add(derB64);
            for (const line of a.passkey.pkcs8.split(/\r?\n/)) {
              const t = line.trim();
              if (t && !t.startsWith('-----') && t.length >= 16) out.add(t);
            }
          }
          for (const k of ['credentialId', 'userHandle']) {
            const v = a.passkey[k];
            if (typeof v === 'string' && v.length >= 8 && v !== a.account && v !== a.siteIdentity) out.add(v);
          }
        }
        if (a.totp?.secret) out.add(a.totp.secret);
      }
    }
    for (const c of Object.values(data?.serviceCredentials || {})) if (c && typeof c.key === 'string' && c.key) out.add(c.key);
    for (const rec of Object.values(data?.opaqueRecords || {})) {
      for (const field of Object.values(rec?.fields || {})) {
        if (typeof field?.value === 'string' && field.value) out.add(field.value);
      }
    }
    if (typeof data?.signupProfile?.standardPassword === 'string' && data.signupProfile.standardPassword) {
      out.add(data.signupProfile.standardPassword);
    }
    return out;
  }

  // Every value the output guard watches for. Usernames stay on this list:
  // outside the account fields they are still withheld, as in 0.1.x.
  static secretValues(data) {
    const out = Store.hardSecretValues(data);
    for (const entry of Object.values(data?.sites || {})) for (const a of entry.accounts || []) if (a.login?.username) out.add(a.login.username);
    return out;
  }

  // Account labels and site identities the guard may show in account fields:
  // each must be a valid label and must not carry a credential value.
  static accountLabels(data, minMatch = 6) {
    const hard = [...Store.hardSecretValues(data)].filter(s => s.length >= minMatch);
    const out = new Set();
    for (const entry of Object.values(data?.sites || {})) for (const a of entry.accounts || []) {
      for (const l of [a.account, a.siteIdentity]) if (validLabel(l) && !hard.some(s => l.toLowerCase().includes(s.toLowerCase()))) out.add(l);
    }
    for (const l of [data?.signupProfile?.defaultEmail, ...(data?.signupProfile?.fallbackEmails || [])]) {
      if (validLabel(l) && !hard.some(s => l.toLowerCase().includes(s.toLowerCase()))) out.add(l);
    }
    return out;
  }

  // Stored site hostnames free of credential values: safe in site-identity fields.
  static storedSites(data, minMatch = 6) {
    const hard = [...Store.hardSecretValues(data)].filter(s => s.length >= minMatch).map(s => ({ lower: s.toLowerCase(), enc: encodeURIComponent(s).toLowerCase() }));
    const out = new Set();
    for (const site of Object.keys(data?.sites || {})) {
      if (typeof site !== 'string' || !/^[a-z0-9.-]+$/.test(site)) continue;
      const lower = site.toLowerCase();
      if (!hard.some(p => lower.includes(p.lower) || lower.includes(p.enc))) out.add(site);
    }
    return out;
  }
}

export function countAccounts(doc) {
  return Object.values(doc?.sites || {}).reduce((n, e) => n + (e.accounts || []).length, 0);
}

// Proof that a schema-1 -> 2 conversion lost nothing: same sites, every
// cookie list / login / one-time-code secret present in exactly one account,
// same exports and every other top-level key unchanged.
export function verifyMigration(v1, v2) {
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const sites = Object.keys(v1.records || {});
  if (Object.keys(v2.sites).length !== sites.length) throw fail('VAULT_MIGRATION_COUNT');
  if (sites.length && !countAccounts(v2)) throw fail('VAULT_MIGRATION_EMPTY');
  for (const site of sites) {
    const rec = v1.records[site]; const accs = v2.sites[site]?.accounts || [];
    if (!accs.length) throw fail('VAULT_MIGRATION_COUNT');
    for (const kind of ['cookies', 'login', 'passkey', 'totp']) {
      if (rec[kind] === undefined || rec[kind] === null) continue;
      if (accs.filter(a => same(a[kind], rec[kind])).length !== 1) throw fail('VAULT_MIGRATION_VALUE');
    }
    if ((rec.checkUrl || null) !== (v2.sites[site].checkUrl || null) || (rec.marker || null) !== (v2.sites[site].marker || null)) throw fail('VAULT_MIGRATION_VALUE');
  }
  if ((v1.exports || []).length !== v2.exports.length || !(v1.exports || []).every((e, i) => e.site === v2.exports[i].site && e.dir === v2.exports[i].dir)) throw fail('VAULT_MIGRATION_EXPORTS');
  for (const key of Object.keys(v1)) if (!['records', 'exports'].includes(key) && !same(v1[key], v2[key])) throw fail('VAULT_MIGRATION_OTHER');
}
