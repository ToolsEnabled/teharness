// Vendored TEVault: the vault key can live in the operating system's credential store (macOS Keychain, Windows
// DPAPI, Linux Secret Service), with the key file as the documented fallback, and an existing vault moves between
// them only through a verified migration that never loses the vault.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { Store } from '../server/vendor/connectors/tevault/src/store.js';
import { keyIdOf, KEYSTORE_MARKER, newVaultUsesOsStore, readKeyStoreMarker } from '../server/vendor/connectors/tevault/src/key-store.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const posix = process.platform === 'win32' ? 'POSIX permissions' : false;

// An in-memory OS store with switchable failures.
function fakeStore(name = 'keychain') {
  const items = new Map();
  const f = {
    name, items, available: true, locked: false, corruptLookup: false, calls: [],
    probe() { f.calls.push('probe'); return f.available ? (f.locked ? { ok: false, code: 'VAULT_KEYSTORE_LOCKED' } : { ok: true }) : { ok: false, code: 'VAULT_KEYSTORE_UNAVAILABLE' }; },
    store(id, secret) { f.calls.push('store'); if (!f.available || f.locked) return { ok: false, code: 'VAULT_KEYSTORE_LOCKED' }; items.set(id, secret); return { ok: true }; },
    lookup(id) {
      f.calls.push('lookup');
      if (!f.available) return { ok: false, code: 'VAULT_KEYSTORE_UNAVAILABLE' };
      if (f.locked) return { ok: false, code: 'VAULT_KEYSTORE_LOCKED' };
      if (!items.has(id)) return { ok: false, code: 'VAULT_KEY_MISSING' };
      return { ok: true, secret: f.corruptLookup ? 'A'.repeat(43) + '=\n' : items.get(id) };
    },
    clear(id) { f.calls.push('clear'); items.delete(id); return { ok: true }; },
  };
  return f;
}

function storeIn(home, { env = {}, platform = 'darwin', providers = null } = {}) {
  const s = new Store(home, { HOME: os.homedir(), ...env });
  s._keyStoreOptions = { platform, providers };
  return s;
}

const addSite = (s, site) => s.transact((doc) => { doc.sites[site] = { accounts: {} }; });
const sites = (s) => { const r = s.read(); assert.equal(r.readable, true, `vault unreadable: ${r.code}`); return Object.keys(r.data.sites).sort(); };

function tmp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

test('auto policy: new vaults use the OS store on macOS and Windows, the key file on Linux', () => {
  assert.equal(newVaultUsesOsStore('auto', 'darwin'), true);
  assert.equal(newVaultUsesOsStore('auto', 'win32'), true);
  assert.equal(newVaultUsesOsStore('auto', 'linux'), false);
  assert.equal(newVaultUsesOsStore('os', 'linux'), true);
  assert.equal(newVaultUsesOsStore('file', 'darwin'), false);
});

test('a new vault keeps its key only in the OS store, and reopens from it', { skip: posix }, () => {
  const dir = tmp('th-tv-os-');
  try {
    const fake = fakeStore();
    const home = path.join(dir, 'vault');
    const s = storeIn(home, { providers: fake });
    addSite(s, 'a.example');
    assert.equal(fs.existsSync(path.join(home, 'vault.key')), false, 'no key file beside the vault');
    const marker = readKeyStoreMarker(home);
    assert.equal(marker.backend, 'os');
    assert.equal(marker.provider, 'keychain');
    assert.equal(marker.keyId, keyIdOf(fake.items.get(marker.id)));
    assert.ok(!JSON.stringify(marker).includes(fake.items.get(marker.id).trim()), 'the marker never holds the key');
    assert.equal(fs.statSync(path.join(home, KEYSTORE_MARKER)).mode & 0o777, 0o600);
    assert.deepEqual(sites(storeIn(home, { providers: fake })), ['a.example']);
    const status = storeIn(home, { providers: fake }).keyStoreStatus();
    assert.equal(status.backend, 'os');
    assert.equal(status.keyFilePresent, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Linux auto policy never contacts the OS store; TEVAULT_KEY_STORE=os opts in', { skip: posix }, () => {
  const dir = tmp('th-tv-linux-');
  try {
    const fake = fakeStore('libsecret');
    const auto = storeIn(path.join(dir, 'auto'), { platform: 'linux', providers: fake });
    addSite(auto, 'b.example');
    assert.deepEqual(fake.calls, [], 'auto on Linux must not touch the Secret Service');
    assert.equal(fs.statSync(path.join(dir, 'auto', 'vault.key')).mode & 0o777, 0o600);
    assert.equal(readKeyStoreMarker(path.join(dir, 'auto')), null);

    const opted = storeIn(path.join(dir, 'opted'), { platform: 'linux', providers: fake, env: { TEVAULT_KEY_STORE: 'os' } });
    addSite(opted, 'c.example');
    assert.equal(readKeyStoreMarker(path.join(dir, 'opted')).provider, 'libsecret');
    assert.equal(fs.existsSync(path.join(dir, 'opted', 'vault.key')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fallback: an unavailable OS store gives a key file with the reason recorded; policy "os" refuses instead', { skip: posix }, () => {
  const dir = tmp('th-tv-fallback-');
  try {
    const fake = fakeStore();
    fake.locked = true;
    const home = path.join(dir, 'auto');
    addSite(storeIn(home, { providers: fake }), 'd.example');
    assert.ok(fs.existsSync(path.join(home, 'vault.key')));
    const marker = readKeyStoreMarker(home);
    assert.equal(marker.backend, 'file');
    assert.equal(marker.fallback.code, 'VAULT_KEYSTORE_LOCKED');
    assert.equal(storeIn(home, { providers: fake }).keyStoreStatus().fallback.tried, 'keychain');

    const strictHome = path.join(dir, 'strict');
    const strict = storeIn(strictHome, { providers: fake, env: { TEVAULT_KEY_STORE: 'os' } });
    const r = strict.read();
    assert.equal(r.readable, false);
    assert.equal(r.code, 'VAULT_KEYSTORE_LOCKED');
    assert.equal(fs.existsSync(path.join(strictHome, 'vault.key')), false, 'policy os never falls back to a file');
    assert.throws(() => addSite(strict, 'x.example'), (err) => err.code === 'VAULT_KEYSTORE_LOCKED');
    assert.equal(fs.existsSync(path.join(strictHome, 'vault.enc')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a locked or missing OS key is reported; it never becomes a fresh key that would orphan the vault', { skip: posix }, () => {
  const dir = tmp('th-tv-locked-');
  try {
    const fake = fakeStore();
    const home = path.join(dir, 'vault');
    addSite(storeIn(home, { providers: fake }), 'e.example');
    const sealed = fs.readFileSync(path.join(home, 'vault.enc'));
    fake.locked = true;
    const locked = storeIn(home, { providers: fake });
    assert.equal(locked.read().code, 'VAULT_KEYSTORE_LOCKED');
    assert.throws(() => addSite(locked, 'f.example'), (err) => err.code === 'VAULT_KEYSTORE_LOCKED');
    fake.locked = false;
    fake.items.clear();
    const missing = storeIn(home, { providers: fake });
    assert.equal(missing.read().code, 'VAULT_KEY_MISSING');
    assert.equal(fs.existsSync(path.join(home, 'vault.key')), false);
    assert.deepEqual(fs.readFileSync(path.join(home, 'vault.enc')), sealed, 'vault.enc untouched');
    // A different key under the same item is a mismatch, not a silent re-key.
    fake.items.set(readKeyStoreMarker(home).id, 'B'.repeat(43) + '=\n');
    assert.equal(storeIn(home, { providers: fake }).read().code, 'VAULT_KEY_MISMATCH');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('migration file -> OS -> file keeps every record and removes the old copy only after the new one opens the vault', { skip: posix }, () => {
  const dir = tmp('th-tv-migrate-');
  try {
    const fake = fakeStore();
    const home = path.join(dir, 'vault');
    const legacy = storeIn(home, { env: { TEVAULT_KEY_STORE: 'file' }, providers: fake });
    addSite(legacy, 'g.example');
    addSite(legacy, 'h.example');
    const keyBefore = fs.readFileSync(path.join(home, 'vault.key'), 'utf8');
    assert.equal(readKeyStoreMarker(home), null, 'an existing vault has no marker: it is a key-file vault');

    // An existing vault is not moved by merely opening it under the default policy.
    assert.deepEqual(sites(storeIn(home, { providers: fake })), ['g.example', 'h.example']);
    assert.equal(readKeyStoreMarker(home), null);
    assert.ok(fs.existsSync(path.join(home, 'vault.key')));

    const toOs = storeIn(home, { providers: fake }).migrateKeyStore('os');
    assert.deepEqual({ ...toOs }, { ok: true, changed: true, backend: 'os', provider: 'keychain', vaultVerified: true, keyFileRemoved: true });
    assert.equal(fs.existsSync(path.join(home, 'vault.key')), false);
    assert.equal(fake.items.get(readKeyStoreMarker(home).id), keyBefore);
    assert.deepEqual(sites(storeIn(home, { providers: fake })), ['g.example', 'h.example']);
    addSite(storeIn(home, { providers: fake }), 'i.example');

    assert.deepEqual(storeIn(home, { providers: fake }).migrateKeyStore('os').changed, false);

    const toFile = storeIn(home, { providers: fake }).migrateKeyStore('file');
    assert.equal(toFile.backend, 'file');
    assert.equal(toFile.osCopyRemoved, true);
    assert.equal(fake.items.size, 0);
    assert.equal(fs.readFileSync(path.join(home, 'vault.key'), 'utf8'), keyBefore, 'the same key comes back');
    assert.equal(fs.statSync(path.join(home, 'vault.key')).mode & 0o777, 0o600);
    assert.deepEqual(sites(storeIn(home, { providers: fake })), ['g.example', 'h.example', 'i.example']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a migration whose copy does not read back changes nothing', { skip: posix }, () => {
  const dir = tmp('th-tv-migrate-fail-');
  try {
    const fake = fakeStore();
    const home = path.join(dir, 'vault');
    addSite(storeIn(home, { env: { TEVAULT_KEY_STORE: 'file' }, providers: fake }), 'j.example');
    const keyBefore = fs.readFileSync(path.join(home, 'vault.key'), 'utf8');
    fake.corruptLookup = true;
    assert.throws(() => storeIn(home, { providers: fake }).migrateKeyStore('os'), (err) => err.code === 'VAULT_KEYSTORE_UNAVAILABLE');
    assert.equal(fs.readFileSync(path.join(home, 'vault.key'), 'utf8'), keyBefore);
    assert.equal(readKeyStoreMarker(home), null);
    assert.equal(fake.items.size, 0, 'the unusable copy was removed');
    fake.corruptLookup = false;
    fake.locked = true;
    assert.throws(() => storeIn(home, { providers: fake }).migrateKeyStore('os'), (err) => err.code === 'VAULT_KEYSTORE_LOCKED');
    assert.deepEqual(sites(storeIn(home, { providers: fake })), ['j.example']);
    // An explicitly named key file is never moved.
    assert.throws(() => storeIn(home, { providers: fake, env: { TEVAULT_KEY_FILE: path.join(home, 'vault.key') } }).migrateKeyStore('os'),
      (err) => err.code === 'VAULT_KEYSTORE_EXPLICIT');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The real Linux Secret Service, in a private D-Bus session with a private gnome-keyring-daemon (temporary HOME,
// runtime and data folders). It never reaches the user's own session bus or keyring.
function linuxKeyringAvailable() {
  if (process.platform !== 'linux') return 'Linux only';
  for (const tool of ['dbus-run-session', 'gnome-keyring-daemon']) {
    if (spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).status !== 0) return `${tool} not installed`;
  }
  const gi = spawnSync('/usr/bin/python3', ['-I', '-c', 'import gi; gi.require_version("Secret","1"); from gi.repository import Secret'], { encoding: 'utf8' });
  if (gi.status !== 0) return 'python3 libsecret bindings not installed';
  return false;
}

test('real libsecret: store, reopen, migrate both ways, auto stays on the file, a locked keyring is reported', { skip: linuxKeyringAvailable(), timeout: 120_000 }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-tv-libsecret-'));
  fs.chmodSync(dir, 0o700);
  for (const d of ['home', 'run', 'data']) fs.mkdirSync(path.join(dir, d), { mode: 0o700 });
  const child = path.join(dir, 'child.mjs');
  fs.writeFileSync(child, `
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const { Store } = await import(${JSON.stringify(path.join(ROOT, 'server/vendor/connectors/tevault/src/store.js'))});
const ks = await import(${JSON.stringify(path.join(ROOT, 'server/vendor/connectors/tevault/src/key-store.js'))});
const env = { HOME: process.env.HOME, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS, PATH: '/usr/bin:/bin' };
const out = {};
const sites = (s) => { const r = s.read(); return r.readable ? Object.keys(r.data.sites).sort() : 'unreadable:' + r.code; };
const home = path.join(process.env.HOME, 'vault');
const s1 = new Store(home, { ...env, TEVAULT_KEY_STORE: 'os' });
s1.transact((d) => { d.sites['k.example'] = { accounts: {} }; });
out.created = { marker: ks.readKeyStoreMarker(home), keyFile: fs.existsSync(path.join(home, 'vault.key')) };
out.reopened = sites(new Store(home, env));
out.toFile = new Store(home, env).migrateKeyStore('file');
out.afterFile = { sites: sites(new Store(home, env)), keyFileMode: (fs.statSync(path.join(home, 'vault.key')).mode & 0o777).toString(8),
  itemGone: ks.osKeyStore(env, home).lookup(out.created.marker.id).code };
out.toOs = new Store(home, env).migrateKeyStore('os');
out.afterOs = { sites: sites(new Store(home, env)), keyFile: fs.existsSync(path.join(home, 'vault.key')) };
const autoHome = path.join(process.env.HOME, 'auto');
const auto = new Store(autoHome, env);
auto.transact((d) => { d.sites['l.example'] = { accounts: {} }; });
out.auto = { keyFile: fs.existsSync(path.join(autoHome, 'vault.key')), marker: ks.readKeyStoreMarker(autoHome),
  autoItem: ks.osKeyStore(env, autoHome).lookup(ks.vaultIdOf(autoHome)).code };
const sealed = fs.readFileSync(path.join(home, 'vault.enc'));
const lock = spawnSync('/usr/bin/python3', ['-I', '-c', 'import gi; gi.require_version("Secret","1"); from gi.repository import Secret; s=Secret.Service.get_sync(Secret.ServiceFlags.LOAD_COLLECTIONS,None); c=Secret.Collection.for_alias_sync(s,"default",Secret.CollectionFlags.NONE,None); s.lock_sync([c],None); print(c.get_locked())'], { env, encoding: 'utf8' });
out.lockedNow = lock.stdout.trim();
const locked = new Store(home, env);
out.lockedRead = locked.read().code;
try { locked.transact((d) => { d.sites['m.example'] = {}; }); out.lockedWrite = 'written'; } catch (e) { out.lockedWrite = e.code; }
out.lockedUntouched = { keyFile: fs.existsSync(path.join(home, 'vault.key')), sealedSame: Buffer.compare(sealed, fs.readFileSync(path.join(home, 'vault.enc'))) === 0 };
process.stdout.write(JSON.stringify(out));
`);
  const inner = path.join(dir, 'inner.sh');
  fs.writeFileSync(inner, `set -u
printf 'test-only-keyring' | gnome-keyring-daemon --unlock --components=secrets --daemonize >/dev/null 2>"$HOME/gkd.err"
${JSON.stringify(process.execPath)} ${JSON.stringify(child)} > "$HOME/out.json" 2> "$HOME/child.err"
echo "child=$?" > "$HOME/rc"
for pid in $(pgrep -u "$(id -u)" -x gnome-keyring-d); do
  if tr '\\0' '\\n' < /proc/$pid/environ 2>/dev/null | grep -qxF "HOME=$HOME"; then kill "$pid"; fi
done
`);
  try {
    const r = spawnSync('dbus-run-session', ['--', 'bash', inner], {
      env: { PATH: '/usr/bin:/bin', HOME: path.join(dir, 'home'), XDG_RUNTIME_DIR: path.join(dir, 'run'), XDG_DATA_HOME: path.join(dir, 'data'), LANG: 'C.UTF-8' },
      encoding: 'utf8', timeout: 100_000,
    });
    const rc = fs.readFileSync(path.join(dir, 'home', 'rc'), 'utf8').trim();
    const errText = fs.existsSync(path.join(dir, 'home', 'child.err')) ? fs.readFileSync(path.join(dir, 'home', 'child.err'), 'utf8') : '';
    assert.equal(rc, 'child=0', `child failed: ${errText.slice(-2000)} ${r.stderr}`);
    const out = JSON.parse(fs.readFileSync(path.join(dir, 'home', 'out.json'), 'utf8'));
    assert.equal(out.created.marker.backend, 'os');
    assert.equal(out.created.marker.provider, 'libsecret');
    assert.equal(out.created.keyFile, false);
    assert.deepEqual(out.reopened, ['k.example']);
    assert.equal(out.toFile.ok, true);
    assert.equal(out.toFile.osCopyRemoved, true);
    assert.deepEqual(out.afterFile, { sites: ['k.example'], keyFileMode: '600', itemGone: 'VAULT_KEY_MISSING' });
    assert.equal(out.toOs.keyFileRemoved, true);
    assert.deepEqual(out.afterOs, { sites: ['k.example'], keyFile: false });
    assert.deepEqual(out.auto, { keyFile: true, marker: null, autoItem: 'VAULT_KEY_MISSING' });
    assert.equal(out.lockedNow, 'True');
    assert.equal(out.lockedRead, 'VAULT_KEYSTORE_LOCKED');
    assert.equal(out.lockedWrite, 'VAULT_KEYSTORE_LOCKED');
    assert.deepEqual(out.lockedUntouched, { keyFile: false, sealedSame: true });
  } finally {
    // The daemon was matched by its private HOME and stopped by PID inside the session; verify none is left.
    const left = spawnSync('sh', ['-c', `for p in $(pgrep -u "$(id -u)" -x gnome-keyring-d); do tr '\\0' '\\n' < /proc/$p/environ 2>/dev/null | grep -qxF "HOME=${path.join(dir, 'home')}" && echo $p; done`], { encoding: 'utf8' });
    for (const pid of left.stdout.split(/\s+/).filter(Boolean)) { try { process.kill(Number(pid)); } catch { /* gone */ } }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('teharness vault key-store reports where the key is and never prints it', { skip: posix, timeout: 60_000 }, () => {
  const dir = tmp('th-tv-cli-');
  try {
    const home = path.join(dir, 'vault');
    addSite(storeIn(home, { env: { TEVAULT_KEY_STORE: 'file' }, platform: 'linux' }), 'n.example');
    const key = fs.readFileSync(path.join(home, 'vault.key'), 'utf8').trim();
    const env = { ...process.env, TEVAULT_KEY_STORE: 'file' };
    for (const name of ['TEVAULT_HOME', 'TEVAULT_DIR', 'TEAA_VAULT_HOME', 'TEVAULT_KEY_FILE', 'TEAA_VAULT_KEY_FILE', 'TEAA_VAULT_KEY_STORE']) delete env[name];
    const cli = (args) => spawnSync(process.execPath, [path.join(ROOT, 'bin', 'teharness.mjs'), 'vault', 'key-store', ...args, '--vault-dir', home], { env, encoding: 'utf8', timeout: 30_000 });
    const status = cli(['status']);
    assert.equal(status.status, 0, status.stderr);
    const parsed = JSON.parse(status.stdout);
    assert.equal(parsed.backend, 'file');
    assert.equal(parsed.keyFilePresent, true);
    assert.equal(parsed.vaultPresent, true);
    assert.equal(parsed.policy, 'file');
    const same = cli(['migrate', '--to', 'file']);
    assert.equal(same.status, 0, same.stderr);
    assert.equal(JSON.parse(same.stdout).changed, false);
    for (const out of [status.stdout, status.stderr, same.stdout, same.stderr]) assert.equal(out.includes(key), false, 'the key is never printed');
    const bad = cli(['migrate', '--to', 'cloud']);
    assert.notEqual(bad.status, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('processes opening a new vault at the same time agree on one key and keep every record', { skip: posix, timeout: 90_000 }, async () => {
  const dir = tmp('th-tv-race-');
  try {
    const home = path.join(dir, 'vault');
    const child = path.join(dir, 'child.mjs');
    fs.writeFileSync(child, `
const { Store } = await import(${JSON.stringify(path.join(ROOT, 'server/vendor/connectors/tevault/src/store.js'))});
const s = new Store(process.argv[2], { HOME: process.env.HOME, TEVAULT_KEY_STORE: 'file' });
// Some processes only read first (a read of a new vault also makes its key), then all write.
if (Number(process.argv[3]) % 2) s.read();
s.transact((d) => { d.sites['p' + process.argv[3] + '.example'] = { accounts: {} }; });
`);
    const { spawn } = await import('node:child_process');
    const runs = Array.from({ length: 8 }, (_, i) => new Promise((resolve) => {
      const p = spawn(process.execPath, [child, home, String(i)], { stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      p.stderr.on('data', (c) => { err += c; });
      p.on('close', (code) => resolve({ code, err }));
    }));
    const done = await Promise.all(runs);
    for (const r of done) assert.equal(r.code, 0, r.err.slice(-1000));
    assert.deepEqual(sites(storeIn(home, { env: { TEVAULT_KEY_STORE: 'file' }, platform: 'linux' })),
      Array.from({ length: 8 }, (_, i) => `p${i}.example`).sort());
    assert.equal(fs.existsSync(path.join(home, '.lock')), false, 'the lock is released');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Minor 4 perf: shared process-level osKeyCache avoids repeated OS lookups across short-lived Stores and invalidates on DPAPI blob change', { skip: posix }, () => {
  const dir = tmp('th-tv-shared-cache-');
  try {
    const fake = fakeStore('dpapi');
    const home = path.join(dir, 'vault');
    const sharedCache = new Map();
    const open = () => {
      const s = new Store(home, { HOME: os.homedir() }, { osKeyCache: sharedCache });
      s._keyStoreOptions = { platform: 'win32', providers: fake };
      return s;
    };
    const first = open();
    addSite(first, 'cache.example');
    // Write a placeholder DPAPI blob file so mtime/size stamping is exercised.
    const dpapiPath = path.join(home, 'vault.key.dpapi');
    fs.writeFileSync(dpapiPath, 'blob-v1', { mode: 0o600 });
    fake.calls.length = 0;

    // 5 fresh short-lived Store instances (mirroring vault-ui HTTP requests) should call os.lookup ONCE!
    for (let i = 0; i < 5; i += 1) {
      assert.deepEqual(sites(open()), ['cache.example']);
    }
    assert.equal(fake.calls.filter((c) => c === 'lookup').length, 1, `expected 1 lookup across 5 fresh Stores, saw ${JSON.stringify(fake.calls)}`);

    // Changing the DPAPI blob file invalidates the shared cache and triggers a fresh lookup.
    fs.writeFileSync(dpapiPath, 'blob-v2-longer', { mode: 0o600 });
    assert.deepEqual(sites(open()), ['cache.example']);
    assert.equal(fake.calls.filter((c) => c === 'lookup').length, 2, 'DPAPI blob change must invalidate shared cache');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
