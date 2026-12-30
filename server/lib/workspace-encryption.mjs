// Per-workspace authenticated encryption (AES-256-GCM + scrypt per-member key envelopes)
// for TEHarness Tier-2 ("encrypted-folder") workspaces when MicroVM Mode is off.
//
// STATUS: only the keyring (init/grant/revoke/inspect) is used by the hub. sealWorkspaceFolder,
// unlockWorkspaceFolder and runWithUnlockedFencedWorkspace are not called by any run, so a Tier-2
// workspace's files stay plaintext on disk. Every label says so ("Fenced Folder ... not encrypted on disk").
//
// Security properties:
//   - Every protected workspace gets a unique 256-bit Workspace Data Key (WDK).
//   - Plaintext WDK is NEVER persisted; each authorized member receives an AES-256-GCM wrapped
//     key envelope in <stateDir>/encrypted-workspaces/<wsId>/keyring.json (mode 0600).
//   - File ciphertext binds AAD = workspaceId + relativePath, blocking cross-workspace or
//     cross-file ciphertext substitution.
//   - Runtime unlocking pairs with Linux bwrap namespace fencing (portal-fence.mjs) so sibling
//     workspaces on the same host cannot traverse into the unlocked folder.
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInPortalFence } from './portal-fence.mjs';

const SAFE_ID = /^[A-Za-z0-9_-]{1,120}$/;
const FILE_MAGIC = Buffer.from([0x54, 0x45, 0x57, 0x45, 0x01]); // "TEWE\x01"
const IV_LEN = 12;
const TAG_LEN = 16;
const DEFAULT_SCRYPT_N = 16384;
const DEFAULT_SCRYPT_R = 8;
const DEFAULT_SCRYPT_P = 1;

function assertSafeId(value, code = 'invalid_workspace_id') {
  if (typeof value !== 'string' || !SAFE_ID.test(value)) {
    throw Object.assign(new Error(code), { code, status: 400 });
  }
  return value;
}

function writePrivateAtomic(file, content, mode = 0o600, exclusive = false) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, content, { mode });
  try {
    if (exclusive) fs.linkSync(tmp, file);
    else fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  if (process.platform !== 'win32') {
    try { fs.chmodSync(file, mode); } catch { /* best-effort */ }
  }
}

function deriveMemberKek(secret, saltBuf, { N = DEFAULT_SCRYPT_N, r = DEFAULT_SCRYPT_R, p = DEFAULT_SCRYPT_P } = {}) {
  const secretBuf = Buffer.isBuffer(secret) ? Buffer.from(secret) : Buffer.from(String(secret || ''), 'utf8');
  if (secretBuf.length < 8) {
    secretBuf.fill(0);
    throw Object.assign(new Error('Member key secret must be at least 8 bytes.'), { code: 'WEAK_MEMBER_SECRET', status: 400 });
  }
  try {
    return crypto.scryptSync(secretBuf, saltBuf, 32, { N, r, p, maxmem: 64 * 1024 * 1024 });
  } finally {
    secretBuf.fill(0);
  }
}

function wrapWdkForMember({ workspaceId, memberId, wdk, memberSecret, scryptParams = {} }) {
  const N = Number(scryptParams.N) || DEFAULT_SCRYPT_N;
  const r = Number(scryptParams.r) || DEFAULT_SCRYPT_R;
  const p = Number(scryptParams.p) || DEFAULT_SCRYPT_P;
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(IV_LEN);
  const kek = deriveMemberKek(memberSecret, salt, { N, r, p });
  try {
    const cipher = crypto.createCipheriv('aes-256-gcm', kek, iv);
    cipher.setAAD(Buffer.from(`teharness:wdk:v1:${workspaceId}:${memberId}`, 'utf8'));
    const ct = Buffer.concat([cipher.update(wdk), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      memberId,
      addedAt: new Date().toISOString(),
      kdf: 'scrypt',
      kdfParams: { N, r, p },
      saltB64: salt.toString('base64'),
      ivB64: iv.toString('base64'),
      tagB64: tag.toString('base64'),
      wrappedWdkB64: ct.toString('base64'),
    };
  } finally {
    kek.fill(0);
  }
}

function unwrapWdkForMember({ workspaceId, envelope, memberSecret }) {
  const salt = Buffer.from(envelope.saltB64, 'base64');
  const iv = Buffer.from(envelope.ivB64, 'base64');
  const tag = Buffer.from(envelope.tagB64, 'base64');
  const ct = Buffer.from(envelope.wrappedWdkB64, 'base64');
  const kek = deriveMemberKek(memberSecret, salt, envelope.kdfParams || {});
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', kek, iv, { authTagLength: TAG_LEN });
    decipher.setAAD(Buffer.from(`teharness:wdk:v1:${workspaceId}:${envelope.memberId}`, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  } catch {
    throw Object.assign(
      new Error(`Access denied: invalid workspace encryption key for member "${envelope.memberId}".`),
      { code: 'WORKSPACE_KEY_INVALID', status: 403 }
    );
  } finally {
    kek.fill(0);
  }
}

export function workspaceEncryptionDir(stateDir, workspaceId) {
  assertSafeId(workspaceId, 'invalid_workspace_id');
  const base = path.join(path.resolve(stateDir), 'encrypted-workspaces');
  const dir = path.join(base, workspaceId);
  const rel = path.relative(base, dir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw Object.assign(new Error('encryption_path_escape'), { code: 'encryption_path_escape', status: 400 });
  }
  return dir;
}

function keyringFilePath(stateDir, workspaceId) {
  return path.join(workspaceEncryptionDir(stateDir, workspaceId), 'keyring.json');
}

function readRawKeyring(stateDir, workspaceId) {
  const file = keyringFilePath(stateDir, workspaceId);
  if (!fs.existsSync(file)) return null;
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || typeof parsed.members !== 'object') {
    throw Object.assign(new Error('workspace_keyring_corrupt'), { code: 'workspace_keyring_corrupt', status: 500 });
  }
  return parsed;
}

// Public non-secret summary (NEVER exposes wrapped key envelopes, salts, or raw WDK).
export function inspectWorkspaceKeyring(stateDir, workspaceId) {
  const ring = readRawKeyring(stateDir, workspaceId);
  if (!ring) {
    return {
      workspaceId,
      initialized: false,
      cipher: 'aes-256-gcm',
      kdf: 'scrypt',
      keyEpoch: 0,
      members: [],
    };
  }
  return {
    workspaceId: ring.workspaceId,
    initialized: true,
    version: ring.version || 1,
    cipher: ring.cipher || 'aes-256-gcm',
    kdf: 'scrypt',
    keyEpoch: Number(ring.keyEpoch) || 1,
    createdAt: ring.createdAt || null,
    updatedAt: ring.updatedAt || null,
    members: Object.values(ring.members).map((m) => ({
      memberId: m.memberId,
      addedAt: m.addedAt || null,
    })),
  };
}

export function initWorkspaceKeyring({
  stateDir,
  workspaceId,
  ownerMemberId = 'owner',
  ownerSecret,
  scryptParams = {},
} = {}) {
  assertSafeId(workspaceId, 'invalid_workspace_id');
  assertSafeId(ownerMemberId, 'invalid_member_id');
  const file = keyringFilePath(stateDir, workspaceId);
  if (fs.existsSync(file)) {
    throw Object.assign(new Error(`Workspace "${workspaceId}" already has an initialized keyring.`), {
      code: 'KEYRING_ALREADY_EXISTS',
      status: 409,
    });
  }
  const wdk = crypto.randomBytes(32);
  try {
    const now = new Date().toISOString();
    const ring = {
      version: 1,
      workspaceId,
      cipher: 'aes-256-gcm',
      keyEpoch: 1,
      createdAt: now,
      updatedAt: now,
      members: {
        [ownerMemberId]: wrapWdkForMember({ workspaceId, memberId: ownerMemberId, wdk, memberSecret: ownerSecret, scryptParams }),
      },
    };
    try {
      writePrivateAtomic(file, JSON.stringify(ring, null, 2) + '\n', 0o600, true);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      throw Object.assign(new Error('Workspace keyring already exists.'), { code: 'KEYRING_ALREADY_EXISTS', status: 409 });
    }
    return inspectWorkspaceKeyring(stateDir, workspaceId);
  } finally {
    wdk.fill(0);
  }
}

export function unwrapWorkspaceKey({ stateDir, workspaceId, memberId, memberSecret } = {}) {
  assertSafeId(workspaceId, 'invalid_workspace_id');
  assertSafeId(memberId, 'invalid_member_id');
  const ring = readRawKeyring(stateDir, workspaceId);
  if (!ring) {
    throw Object.assign(new Error(`Workspace "${workspaceId}" has no encryption keyring.`), {
      code: 'KEYRING_NOT_FOUND',
      status: 404,
    });
  }
  const envelope = ring.members[memberId];
  if (!envelope) {
    throw Object.assign(new Error(`Member "${memberId}" does not have key access to workspace "${workspaceId}".`), {
      code: 'MEMBER_NOT_AUTHORIZED',
      status: 403,
    });
  }
  return unwrapWdkForMember({ workspaceId, envelope, memberSecret });
}

export function grantWorkspaceKeyMember({
  stateDir,
  workspaceId,
  granterMemberId,
  granterSecret,
  newMemberId,
  newMemberSecret,
  scryptParams = {},
} = {}) {
  assertSafeId(newMemberId, 'invalid_member_id');
  const wdk = unwrapWorkspaceKey({ stateDir, workspaceId, memberId: granterMemberId, memberSecret: granterSecret });
  try {
    const ring = readRawKeyring(stateDir, workspaceId);
    ring.members[newMemberId] = wrapWdkForMember({
      workspaceId,
      memberId: newMemberId,
      wdk,
      memberSecret: newMemberSecret,
      scryptParams,
    });
    ring.updatedAt = new Date().toISOString();
    writePrivateAtomic(keyringFilePath(stateDir, workspaceId), JSON.stringify(ring, null, 2) + '\n', 0o600);
    return inspectWorkspaceKeyring(stateDir, workspaceId);
  } finally {
    wdk.fill(0);
  }
}

export function revokeWorkspaceKeyMember({ stateDir, workspaceId, revokerMemberId, revokerSecret, targetMemberId } = {}) {
  assertSafeId(targetMemberId, 'invalid_member_id');
  // Verify revoker actually holds valid key access before modifying the ring.
  const wdk = unwrapWorkspaceKey({ stateDir, workspaceId, memberId: revokerMemberId, memberSecret: revokerSecret });
  wdk.fill(0);
  const ring = readRawKeyring(stateDir, workspaceId);
  if (Object.keys(ring.members).length <= 1 && ring.members[targetMemberId]) {
    throw Object.assign(new Error('Cannot revoke the last remaining key holder of an encrypted workspace.'), {
      code: 'CANNOT_REVOKE_LAST_MEMBER',
      status: 409,
    });
  }
  delete ring.members[targetMemberId];
  ring.updatedAt = new Date().toISOString();
  writePrivateAtomic(keyringFilePath(stateDir, workspaceId), JSON.stringify(ring, null, 2) + '\n', 0o600);
  return inspectWorkspaceKeyring(stateDir, workspaceId);
}

function normalizeRelPath(relPath) {
  const clean = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!clean || clean.split('/').includes('..') || clean.includes('\0')) {
    throw Object.assign(new Error('invalid_relative_path'), { code: 'invalid_relative_path', status: 400 });
  }
  return clean;
}

export function encryptWorkspaceBuffer({ workspaceId, relPath, plaintext, wdk }) {
  assertSafeId(workspaceId, 'invalid_workspace_id');
  if (!Buffer.isBuffer(wdk) || wdk.length !== 32) {
    throw Object.assign(new Error('invalid_wdk'), { code: 'invalid_wdk', status: 400 });
  }
  const cleanRel = normalizeRelPath(relPath);
  const data = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(String(plaintext ?? ''), 'utf8');
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv('aes-256-gcm', wdk, iv);
  cipher.setAAD(Buffer.from(`teharness:file:v1:${workspaceId}:${cleanRel}`, 'utf8'));
  const ct = Buffer.concat([cipher.update(data), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([FILE_MAGIC, iv, tag, ct]);
}

export function decryptWorkspaceBuffer({ workspaceId, relPath, ciphertext, wdk }) {
  assertSafeId(workspaceId, 'invalid_workspace_id');
  if (!Buffer.isBuffer(wdk) || wdk.length !== 32) {
    throw Object.assign(new Error('invalid_wdk'), { code: 'invalid_wdk', status: 400 });
  }
  const cleanRel = normalizeRelPath(relPath);
  const buf = Buffer.isBuffer(ciphertext) ? ciphertext : Buffer.from(ciphertext);
  if (buf.length < FILE_MAGIC.length + IV_LEN + TAG_LEN || !buf.subarray(0, FILE_MAGIC.length).equals(FILE_MAGIC)) {
    throw Object.assign(new Error('Not a valid TEHarness encrypted workspace file.'), { code: 'INVALID_CIPHERTEXT_MAGIC', status: 400 });
  }
  const ivStart = FILE_MAGIC.length;
  const tagStart = ivStart + IV_LEN;
  const ctStart = tagStart + TAG_LEN;
  const iv = buf.subarray(ivStart, tagStart);
  const tag = buf.subarray(tagStart, ctStart);
  const ct = buf.subarray(ctStart);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', wdk, iv, { authTagLength: TAG_LEN });
    decipher.setAAD(Buffer.from(`teharness:file:v1:${workspaceId}:${cleanRel}`, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  } catch {
    throw Object.assign(new Error(`Authentication failed decrypting "${cleanRel}" for workspace "${workspaceId}".`), {
      code: 'DECRYPTION_AUTH_FAILED',
      status: 403,
    });
  }
}

function collectFiles(rootDir, currentDir = rootDir, acc = []) {
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error("Unexpected link in encrypted workspace.");
    const abs = path.join(currentDir, entry.name);
    if (entry.isDirectory()) collectFiles(rootDir, abs, acc);
    else if (entry.isFile() && entry.name.endsWith(".teenc")) acc.push(path.relative(rootDir, abs));
    else throw new Error("Unrecognized encrypted workspace format.");
  }
  return acc;
}

export function sealWorkspaceFolder({ workspaceId, sourceDir, sealedDir, wdk }) {
  const src = fs.realpathSync(sourceDir);
  const dst = path.resolve(sealedDir);
  fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
  const resolved = path.join(fs.realpathSync(path.dirname(dst)), path.basename(dst));
  if (resolved === src || resolved.startsWith(src + path.sep) || src.startsWith(resolved + path.sep)) {
    throw new Error('Encrypted storage and source must be separate directories.');
  }
  const lock = lockSealedFolder(resolved);
  try {
    if (!fs.existsSync(resolved)) fs.mkdirSync(resolved, { mode: 0o700 });
    if (!fs.lstatSync(resolved).isDirectory() || fs.readdirSync(resolved).length) {
      throw new Error('Initial sealing requires an empty destination.');
    }
    const sealedCount = saveSessionTree({ workspaceId, runtimeDir: src, sealedDir: resolved, wdk });
    return { workspaceId, sealedCount, sealedDir: dst };
  } finally {
    fs.closeSync(lock);
  }
}

export function unlockWorkspaceFolder({ workspaceId, sealedDir, targetDir, wdk }) {
  const src = path.resolve(sealedDir);
  const dst = path.resolve(targetDir);
  fs.mkdirSync(dst, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dst).isDirectory() || fs.readdirSync(dst).length) throw new Error('Restore requires an empty directory.');
  const layout = fs.lstatSync(path.join(src, layoutName), { throwIfNoEntry: false });
  if (layout) {
    if (!layout.isFile()) throw new Error('Invalid encrypted workspace layout.');
    return restoreSessionTree({ workspaceId, src, dst, wdk });
  }
  const encFiles = collectFiles(src);
  for (const relEnc of encFiles) {
    const origRel = normalizeRelPath(relEnc.slice(0, -'.teenc'.length));
    const ct = fs.readFileSync(path.join(src, relEnc));
    const pt = decryptWorkspaceBuffer({ workspaceId, relPath: origRel, ciphertext: ct, wdk });
    const outPath = path.join(dst, origRel);
    const outRel = path.relative(dst, outPath);
    if (!outRel || outRel.startsWith('..') || path.isAbsolute(outRel)) {
      throw Object.assign(new Error('unlock_path_escape'), { code: 'unlock_path_escape', status: 400 });
    }
    writePrivateAtomic(outPath, pt, 0o600);
  }
  return { workspaceId, unlockedCount: encFiles.length, targetDir: dst };
}

// A fenced session has one writer. BSD flock(2) attaches to the inherited open-file
// description shared with this process, so closing our descriptor releases the lock.
function lockSealedFolder(sealedDir) {
  const fd = fs.openSync(sealedDir + '.lock', fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_RDWR, 0o600);
  try {
    const useLinuxFlock = process.platform === 'linux' && fs.existsSync('/usr/bin/flock');
    const lock = useLinuxFlock
      ? spawnSync('/usr/bin/flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] })
      : spawnSync(process.env.TEHARNESS_PYTHON || 'python3', ['-c', 'import fcntl; fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)'], {
          stdio: ['ignore', 'ignore', 'ignore', fd],
        });
    if (lock.error) throw lock.error;
    if (lock.status !== 0) throw Object.assign(new Error('Encrypted workspace is busy.'), { code: 'WORKSPACE_BUSY', status: 409 });
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

const layoutName = '.teharness-layout-v2';
const layoutAad = 'workspace-layout/v2';

function syncPath(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function saveSessionTree({ workspaceId, runtimeDir, sealedDir, wdk }) {
  const parent = path.dirname(sealedDir);
  const stage = fs.mkdtempSync(path.join(parent, '.teharness-seal-'));
  try {
    const entries = [];
    function visit(dir) {
      for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
        const source = path.join(dir, item.name);
        const rel = path.relative(runtimeDir, source);
        const stat = fs.lstatSync(source);
        const record = { path: rel, mode: stat.mode & 0o777 };
        entries.push(record);
        if (stat.isDirectory()) {
          record.kind = 'directory';
          visit(source);
        } else if (stat.isFile()) {
          record.kind = 'file';
          record.blob = crypto.randomBytes(16).toString('hex');
          const ciphertext = encryptWorkspaceBuffer({ workspaceId, relPath: 'workspace-data/' + record.blob, plaintext: fs.readFileSync(source), wdk });
          const blob = path.join(stage, record.blob);
          fs.writeFileSync(blob, ciphertext, { mode: 0o600, flag: 'wx' });
          syncPath(blob);
        } else if (stat.isSymbolicLink()) {
          record.kind = 'link';
          record.target = fs.readlinkSync(source);
        } else {
          throw new Error('Encrypted workspaces support files, directories and symbolic links.');
        }
      }
    }
    visit(runtimeDir);
    const layout = path.join(stage, layoutName);
    const ciphertext = encryptWorkspaceBuffer({ workspaceId, relPath: layoutAad, plaintext: Buffer.from(JSON.stringify(entries)), wdk });
    fs.writeFileSync(layout, ciphertext, { mode: 0o600, flag: 'wx' });
    syncPath(layout);
    syncPath(stage);
    // Both trees are siblings on the same filesystem. The kernel publishes the
    // complete replacement atomically or leaves the previous generation in place.
    const pythonBin = process.env.TEHARNESS_PYTHON || (fs.existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3');
    const swapScript = process.platform === 'darwin'
      ? [
          'import ctypes, os, sys',
          'libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)',
          'libc.renamex_np.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]',
          'libc.renamex_np.restype = ctypes.c_int',
          'if libc.renamex_np(os.fsencode(sys.argv[1]), os.fsencode(sys.argv[2]), 0x00000002):',
          '    n = ctypes.get_errno()',
          '    raise OSError(n, os.strerror(n))',
        ].join('\n')
      : [
          'import ctypes, os, sys',
          'libc = ctypes.CDLL(None, use_errno=True)',
          'if libc.renameat2(-100, os.fsencode(sys.argv[1]), -100, os.fsencode(sys.argv[2]), 2):',
          '    n = ctypes.get_errno()',
          '    raise OSError(n, os.strerror(n))',
        ].join('\n');
    const swap = spawnSync(pythonBin, ['-I', '-c', swapScript, stage, sealedDir], { encoding: 'utf8' });
    if (swap.error) throw swap.error;
    if (swap.status !== 0) throw new Error('Could not atomically replace the encrypted workspace.');
    syncPath(parent);
    return entries.filter(entry => entry.kind === 'file').length;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

function restoreSessionTree({ workspaceId, src, dst, wdk }) {
  if (fs.readdirSync(dst).length) throw new Error('Encrypted workspace restore requires an empty target directory.');
  const bytes = decryptWorkspaceBuffer({ workspaceId, relPath: layoutAad, ciphertext: fs.readFileSync(path.join(src, layoutName)), wdk });
  const entries = JSON.parse(bytes.toString('utf8'));
  const dirs = [];
  const links = [];
  let count = 0;
  for (const entry of entries) {
    if (path.isAbsolute(entry.path) || entry.path.split(path.sep).some(part => !part || part === '..' || part === '.')) throw new Error('Invalid workspace entry path.');
    const file = path.join(dst, entry.path);
    if (entry.kind === 'directory') {
      fs.mkdirSync(file, { mode: 0o700 });
      dirs.push([file, entry.mode]);
    } else if (entry.kind === 'file' && /^[0-9a-f]{32}$/.test(entry.blob)) {
      const ciphertext = fs.readFileSync(path.join(src, entry.blob));
      const data = decryptWorkspaceBuffer({ workspaceId, relPath: 'workspace-data/' + entry.blob, ciphertext, wdk });
      fs.writeFileSync(file, data, { mode: 0o600, flag: 'wx' });
      fs.chmodSync(file, entry.mode);
      count++;
    } else if (entry.kind === 'link') {
      links.push([entry.target, file]);
    } else throw new Error('Invalid workspace layout record.');
  }
  // Materialize links last so no restore operation traverses one.
  for (const [target, file] of links) fs.symlinkSync(target, file);
  for (const [dir, mode] of dirs.reverse()) fs.chmodSync(dir, mode);
  return { workspaceId, unlockedCount: count, targetDir: dst };
}

export function runWithUnlockedFencedWorkspace({
  stateDir,
  workspaceId,
  memberId,
  memberSecret,
  sealedDir,
  command,
  args = [],
  shareNet = false,
  timeoutMs = 30000,
} = {}) {
  const wdk = unwrapWorkspaceKey({ stateDir, workspaceId, memberId, memberSecret });
  let runtimeDir;
  let lock;
  let commandStarted = false;
  let committed = false;
  try {
    const sealed = fs.realpathSync(sealedDir);
    lock = lockSealedFolder(sealed);
    runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), `teharness-unlocked-${workspaceId}-`));
    unlockWorkspaceFolder({ workspaceId, sealedDir: sealed, targetDir: runtimeDir, wdk });
    commandStarted = true;
    const result = runInPortalFence({ allowedRoot: runtimeDir, command, args, shareNet, timeoutMs });
    // A nonzero command can leave useful edits, just like a local shell.
    saveSessionTree({ workspaceId, runtimeDir, sealedDir: sealed, wdk });
    committed = true;
    return result;
  } catch (error) {
    if (commandStarted && !committed) error.message += ` Decrypted work retained for recovery at ${runtimeDir}.`;
    throw error;
  } finally {
    wdk.fill(0);
    if (lock !== undefined) fs.closeSync(lock);
    if (runtimeDir && (!commandStarted || committed)) fs.rmSync(runtimeDir, { recursive: true, force: true });
  }
}
