// Where a vault's key lives, and moving it between places without losing the vault.
//
// Backends
//   file  vault.key (0600) beside vault.enc, or TEVAULT_KEY_FILE. Works everywhere, including headless SSH
//         sessions and services started before anyone signs in. This is the fallback.
//   os    the operating system's credential store, bound to this OS user:
//           macOS    the login Keychain (generic password, /usr/bin/security),
//           Windows  DPAPI, CurrentUser scope: vault.key.dpapi holds the key encrypted to this Windows user,
//           Linux    the Secret Service (GNOME Keyring, KWallet) through libsecret (system python3 + PyGObject).
//
// Policy: TEVAULT_KEY_STORE (or TEAA_VAULT_KEY_STORE) = auto (default) | os | file.
//   auto  A NEW vault uses the OS store on macOS and Windows when that store answers now without asking anyone;
//         otherwise, and always on Linux, it uses the key file. Linux is the exception because the Secret Service
//         is usually locked or absent for SSH sessions and for services started before sign-in, unlocking it shows a
//         prompt, and agents reach TEVault headless over SSH; a key bound there would make the vault unreadable to
//         them after every reboot. Linux users opt in with TEVAULT_KEY_STORE=os or `tevault key-store migrate --to os`.
//   os    A new vault must use the OS store (refused, nothing created, if it is unavailable).
//   file  Never the OS store.
//   An EXISTING vault keeps its key where it is. It moves only through `tevault key-store migrate --to os|file`,
//   which proves the copy opens the vault before it removes the old one.
//
// vault.keystore.json records where the key is ({backend, provider, id, keyId}; never the key). When it says "os" and
// the store is locked or missing the item, the answer is VAULT_KEYSTORE_LOCKED / VAULT_KEYSTORE_UNAVAILABLE /
// VAULT_KEY_MISSING: never a fresh key, which would make the existing records unreadable.
//
// No unlock prompt is ever started: on Linux a locked collection is reported, not unlocked; on macOS `security`
// runs non-interactively; DPAPI has no prompt. Key bytes only cross private stdin/stdout pipes, never argv.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const KEYSTORE_MARKER = 'vault.keystore.json';
export const DPAPI_BLOB = 'vault.key.dpapi';
export const KEYSTORE_POLICIES = Object.freeze(['auto', 'os', 'file']);
const SERVICE = 'ai.toolsenabled.tevault';
const SCHEMA = 'ai.toolsenabled.TEVaultKey.v1';
const KEY_TEXT = /^[A-Za-z0-9+/]{43}=\r?\n?$/;

const fail = (code, message) => Object.assign(new Error(message || code), { code });

/** A short non-secret identifier of a key, so a copy read back can be matched to the one stored. */
export function keyIdOf(keyText) {
  return crypto.createHash('sha256').update(`tevault-key-id:v1:${String(keyText).trim()}`).digest('hex').slice(0, 32);
}

/** Stable id for a vault folder in a shared OS store (the path itself is not stored). */
export function vaultIdOf(home) {
  return crypto.createHash('sha256').update(`tevault-vault-id:v1:${path.resolve(home)}`).digest('hex').slice(0, 32);
}

export function keyStorePolicy(env = process.env) {
  const raw = String(env.TEAA_VAULT_KEY_STORE || env.TEVAULT_KEY_STORE || 'auto').trim().toLowerCase();
  if (!KEYSTORE_POLICIES.includes(raw)) throw fail('VAULT_KEYSTORE_POLICY_INVALID', 'TEVAULT_KEY_STORE must be auto, os or file.');
  return raw;
}

export function validKeyText(text) {
  return typeof text === 'string' && KEY_TEXT.test(text) && Buffer.from(text.trim(), 'base64').length === 32;
}

// ---- marker -----------------------------------------------------------------------------------------------

function writePrivateAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  try { fs.writeSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  try { const dfd = fs.openSync(path.dirname(file), 'r'); try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); } } catch { /* best effort */ }
}

/** The marker, null when absent; throws VAULT_KEYSTORE_MARKER_INVALID when present but unreadable. */
export function readKeyStoreMarker(home) {
  const file = path.join(home, KEYSTORE_MARKER);
  let text;
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try { text = fs.readFileSync(fd, 'utf8'); } finally { fs.closeSync(fd); }
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw fail('VAULT_KEYSTORE_MARKER_INVALID');
  }
  let marker;
  try { marker = JSON.parse(text); } catch { throw fail('VAULT_KEYSTORE_MARKER_INVALID'); }
  if (!marker || marker.version !== 1 || !['os', 'file'].includes(marker.backend)) throw fail('VAULT_KEYSTORE_MARKER_INVALID');
  if (marker.backend === 'os' && (!['keychain', 'dpapi', 'libsecret'].includes(marker.provider) || !/^[a-f0-9]{32}$/.test(marker.id || '') || !/^[a-f0-9]{32}$/.test(marker.keyId || ''))) {
    throw fail('VAULT_KEYSTORE_MARKER_INVALID');
  }
  return marker;
}

export function writeKeyStoreMarker(home, marker) {
  writePrivateAtomic(path.join(home, KEYSTORE_MARKER), `${JSON.stringify({ version: 1, ...marker }, null, 2)}\n`);
}

// ---- OS providers ---------------------------------------------------------------------------------------------

function run(command, args, { input = '', env = {}, timeout = 20000 } = {}) {
  const r = spawnSync(command, args, { input, env, encoding: 'utf8', timeout, windowsHide: true, maxBuffer: 1 << 20 });
  return { status: r.error ? -1 : r.status, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error || null };
}

function pickEnv(env, names) {
  return Object.fromEntries(names.filter(n => typeof env[n] === 'string' && env[n]).map(n => [n, env[n]]));
}

// Linux: Secret Service via libsecret. Only an already-unlocked default collection is used; a locked one is
// reported as LOCKED and never unlocked (that would show a prompt on the desktop).
const LIBSECRET_HELPER = String.raw`
import json, sys
def out(v):
    sys.stdout.write(json.dumps(v)); sys.stdout.flush(); sys.exit(0)
try:
    req = json.loads(sys.stdin.read())
except Exception:
    out({"ok": False, "code": "VAULT_KEYSTORE_UNAVAILABLE"})
try:
    import gi
    gi.require_version("Secret", "1")
    from gi.repository import Secret
except Exception:
    out({"ok": False, "code": "VAULT_KEYSTORE_UNAVAILABLE", "detail": "libsecret for Python (PyGObject) is not installed"})
try:
    service = Secret.Service.get_sync(Secret.ServiceFlags.OPEN_SESSION | Secret.ServiceFlags.LOAD_COLLECTIONS, None)
    collection = Secret.Collection.for_alias_sync(service, "default", Secret.CollectionFlags.NONE, None)
except Exception:
    out({"ok": False, "code": "VAULT_KEYSTORE_UNAVAILABLE", "detail": "no Secret Service on this session bus"})
if collection is None:
    out({"ok": False, "code": "VAULT_KEYSTORE_UNAVAILABLE", "detail": "the Secret Service has no default collection"})
if collection.get_locked():
    out({"ok": False, "code": "VAULT_KEYSTORE_LOCKED", "detail": "the default keyring is locked"})
schema = Secret.Schema.new(req.get("schema", ""), Secret.SchemaFlags.NONE, {"vault": Secret.SchemaAttributeType.STRING})
attrs = {"vault": req.get("id", "")}
op = req.get("op")
try:
    if op == "probe":
        out({"ok": True})
    if op == "store":
        value = Secret.Value.new(req["secret"], -1, "text/plain")
        Secret.Item.create_sync(collection, schema, attrs, req.get("label", "TEVault key"), value, Secret.ItemCreateFlags.REPLACE, None)
        out({"ok": True})
    items = collection.search_sync(schema, attrs, Secret.SearchFlags.ALL | Secret.SearchFlags.LOAD_SECRETS, None)
    if op == "lookup":
        if len(items) == 0:
            out({"ok": False, "code": "VAULT_KEY_MISSING"})
        if len(items) != 1:
            out({"ok": False, "code": "VAULT_KEYSTORE_UNAVAILABLE", "detail": "more than one key item for this vault"})
        secret = items[0].get_secret()
        if secret is None:
            out({"ok": False, "code": "VAULT_KEYSTORE_LOCKED"})
        out({"ok": True, "secret": secret.get_text()})
    if op == "clear":
        for item in items:
            item.delete_sync(None)
        out({"ok": True, "removed": len(items)})
except Exception as e:
    out({"ok": False, "code": "VAULT_KEYSTORE_UNAVAILABLE", "detail": type(e).__name__})
out({"ok": False, "code": "VAULT_KEYSTORE_UNAVAILABLE", "detail": "unknown operation"})
`;

function libsecretProvider(env) {
  const python = fs.existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3';
  const call = (req) => {
    // -I: no user site, no PYTHON* settings. Only what the session bus needs is passed through.
    const r = run(python, ['-I', '-c', LIBSECRET_HELPER], {
      input: JSON.stringify({ schema: SCHEMA, ...req }),
      env: pickEnv(env, ['DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'HOME', 'LANG', 'LC_ALL', 'PATH']),
    });
    try { return JSON.parse(r.stdout); } catch { return { ok: false, code: 'VAULT_KEYSTORE_UNAVAILABLE', detail: r.error ? 'python3 is not available' : 'invalid helper answer' }; }
  };
  return {
    name: 'libsecret',
    probe: () => call({ op: 'probe', id: '0'.repeat(32) }),
    store: (id, secret) => call({ op: 'store', id, secret, label: 'TEVault key' }),
    lookup: (id) => call({ op: 'lookup', id }),
    clear: (id) => call({ op: 'clear', id }),
  };
}

// macOS: generic password in the login Keychain. The key goes in on stdin (`security -i`), never in argv.
function keychainProvider(env) {
  const security = '/usr/bin/security';
  const base = pickEnv(env, ['HOME', 'USER', 'LOGNAME', 'PATH']);
  const notInteractive = (r) => (r.status === 36 || r.status === 51 || /interaction is not allowed/i.test(r.stderr));
  return {
    name: 'keychain',
    probe: () => {
      if (!fs.existsSync(security)) return { ok: false, code: 'VAULT_KEYSTORE_UNAVAILABLE' };
      const r = run(security, ['show-keychain-info'], { env: base });
      if (r.status === 0) return { ok: true };
      return { ok: false, code: notInteractive(r) || /locked/i.test(r.stderr) ? 'VAULT_KEYSTORE_LOCKED' : 'VAULT_KEYSTORE_UNAVAILABLE' };
    },
    store: (id, secret) => {
      if (!/^[a-f0-9]{32}$/.test(id) || !validKeyText(secret)) return { ok: false, code: 'VAULT_KEYSTORE_UNAVAILABLE' };
      const r = run(security, ['-i'], { env: base, input: `add-generic-password -U -a ${id} -s ${SERVICE} -l "TEVault key" -w "${secret.trim()}"\n` });
      return r.status === 0 ? { ok: true } : { ok: false, code: notInteractive(r) ? 'VAULT_KEYSTORE_LOCKED' : 'VAULT_KEYSTORE_UNAVAILABLE' };
    },
    lookup: (id) => {
      const r = run(security, ['find-generic-password', '-a', id, '-s', SERVICE, '-w'], { env: base });
      if (r.status === 0) return { ok: true, secret: `${r.stdout.trim()}\n` };
      if (r.status === 44) return { ok: false, code: 'VAULT_KEY_MISSING' };
      return { ok: false, code: notInteractive(r) ? 'VAULT_KEYSTORE_LOCKED' : 'VAULT_KEYSTORE_UNAVAILABLE' };
    },
    clear: (id) => {
      const r = run(security, ['delete-generic-password', '-a', id, '-s', SERVICE], { env: base });
      return r.status === 0 || r.status === 44 ? { ok: true } : { ok: false, code: 'VAULT_KEYSTORE_UNAVAILABLE' };
    },
  };
}

// Windows: DPAPI (CurrentUser) with a fixed entropy string. The blob sits beside the vault; only this Windows user
// (on this computer, or through their roaming credentials) can decrypt it.
const DPAPI_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  'try {',
  '  Add-Type -AssemblyName System.Security',
  '  $req = [Console]::In.ReadToEnd() | ConvertFrom-Json',
  "  $entropy = [Text.Encoding]::UTF8.GetBytes('ai.toolsenabled.tevault.v1')",
  "  $scope = [Security.Cryptography.DataProtectionScope]::CurrentUser",
  "  if ($req.op -eq 'protect') {",
  '    $p = [Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes([string]$req.secret), $entropy, $scope)',
  '    [Console]::Out.Write((@{ ok = $true; blob = [Convert]::ToBase64String($p) } | ConvertTo-Json -Compress))',
  "  } elseif ($req.op -eq 'unprotect') {",
  '    $b = [Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String([string]$req.blob), $entropy, $scope)',
  '    [Console]::Out.Write((@{ ok = $true; secret = [Text.Encoding]::UTF8.GetString($b) } | ConvertTo-Json -Compress))',
  "  } else { [Console]::Out.Write('{\"ok\":false,\"code\":\"VAULT_KEYSTORE_UNAVAILABLE\"}') }",
  "} catch { [Console]::Out.Write('{\"ok\":false,\"code\":\"VAULT_KEYSTORE_LOCKED\"}') }",
].join('\n');

function dpapiProvider(env, home) {
  const root = env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows';
  const powershell = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const blobFile = path.join(home, DPAPI_BLOB);
  const call = (req) => {
    const r = run(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', DPAPI_SCRIPT], {
      input: JSON.stringify(req),
      env: pickEnv(env, ['SystemRoot', 'SYSTEMROOT', 'windir', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'USERNAME', 'USERDOMAIN', 'TEMP', 'TMP', 'PATH', 'PSModulePath']),
      timeout: 30000,
    });
    try { return JSON.parse(r.stdout.trim()); } catch { return { ok: false, code: 'VAULT_KEYSTORE_UNAVAILABLE' }; }
  };
  return {
    name: 'dpapi',
    probe: () => {
      const sample = crypto.randomBytes(32).toString('base64');
      const p = call({ op: 'protect', secret: sample });
      if (!p.ok) return p;
      const u = call({ op: 'unprotect', blob: p.blob });
      return u.ok && u.secret === sample ? { ok: true } : { ok: false, code: u.code || 'VAULT_KEYSTORE_LOCKED' };
    },
    store: (_id, secret) => {
      const p = call({ op: 'protect', secret });
      if (!p.ok || typeof p.blob !== 'string') return { ok: false, code: p.code || 'VAULT_KEYSTORE_UNAVAILABLE' };
      writePrivateAtomic(blobFile, `${p.blob}\n`);
      return { ok: true };
    },
    lookup: () => {
      let blob;
      try { blob = fs.readFileSync(blobFile, 'utf8').trim(); } catch (e) { return { ok: false, code: e.code === 'ENOENT' ? 'VAULT_KEY_MISSING' : 'VAULT_KEYSTORE_UNAVAILABLE' }; }
      const u = call({ op: 'unprotect', blob });
      return u.ok && typeof u.secret === 'string' ? { ok: true, secret: u.secret } : { ok: false, code: u.code || 'VAULT_KEYSTORE_LOCKED' };
    },
    clear: () => {
      try { fs.unlinkSync(blobFile); } catch (e) { if (e.code !== 'ENOENT') return { ok: false, code: 'VAULT_KEYSTORE_UNAVAILABLE' }; }
      return { ok: true };
    },
  };
}

/** The OS store for this platform, or null where none is supported. `providers` replaces it in tests. */
export function osKeyStore(env, home, { platform = process.platform, providers = null } = {}) {
  if (providers) return providers;
  if (platform === 'darwin') return keychainProvider(env);
  if (platform === 'win32') return dpapiProvider(env, home);
  if (platform === 'linux') return libsecretProvider(env);
  return null;
}

/** Whether a NEW vault should try the OS store under this policy on this platform. */
export function newVaultUsesOsStore(policy, platform = process.platform) {
  if (policy === 'file') return false;
  if (policy === 'os') return true;
  return platform === 'darwin' || platform === 'win32';
}
