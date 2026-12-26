import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { claimStateDirectory } from './state-directory-owner.mjs';
import { resolveRealPathOrAncestor } from './safety-guard.mjs';

const receiptName = '.teharness-state-migration.json';
const ISOLATED_SEAT_HOME_RE = /[\\/](?:\.local[\\/]share[\\/](?:surface-terminal|telogins|teharness)[\\/]homes|\.telogins[\\/](?:accounts|seats))(?:[\\/]|$)/;

export function isIsolatedSeatPath(rawPath) {
  return typeof rawPath === 'string' && ISOLATED_SEAT_HOME_RE.test(rawPath.trim());
}

export function nonSeatXdgDir(rawXdg) {
  if (typeof rawXdg !== 'string') return '';
  const trimmed = rawXdg.trim();
  if (!trimmed || !path.isAbsolute(trimmed) || isIsolatedSeatPath(trimmed)) return '';
  return trimmed;
}

export function effectiveUserHomeDir(env = process.env) {
  const currentHome = (typeof env?.HOME === 'string' && env.HOME.trim())
    || (typeof env?.USERPROFILE === 'string' && env.USERPROFILE.trim())
    || os.homedir();
  if (isIsolatedSeatPath(currentHome)) {
    const explicitReal = typeof env?.TEHARNESS_REAL_HOME === 'string' ? env.TEHARNESS_REAL_HOME.trim() : '';
    if (explicitReal && path.isAbsolute(explicitReal) && !isIsolatedSeatPath(explicitReal)) return explicitReal;
    try {
      const osUserHome = os.userInfo().homedir;
      if (osUserHome && path.isAbsolute(osUserHome)) return osUserHome;
    } catch {}
  }
  return currentHome || os.homedir();
}

export function userStateDirectory(env = process.env) {
  const home = effectiveUserHomeDir(env);
  const base = process.platform === 'win32'
    ? env?.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
    : nonSeatXdgDir(env?.XDG_STATE_HOME);
  return path.join(base || path.join(home, '.local', 'state'), 'teharness');
}

function syncDirectory(dir) {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

// Hash the same bytes we copy, including unknown state files, without loading an
// entire audit log into memory. Ignore writer registrations and earlier receipts.
function snapshot(source, accessPath, destination) {
  const digest = createHash('sha256');
  const buffer = Buffer.allocUnsafe(128 * 1024);
  let entries = 0;
  function visit(relative) {
    const dir = path.join(source, relative);
    for (const name of fs.readdirSync(accessPath(dir)).sort()) {
      if (!relative && (name === '.teharness-writers' || name === receiptName)) continue;
      const child = path.join(relative, name);
      const file = accessPath(path.join(source, child));
      const target = destination && path.join(destination, child);
      const stat = fs.lstatSync(file);
      entries++;
      if (stat.isDirectory()) {
        digest.update(JSON.stringify(['directory', child]));
        if (target) fs.mkdirSync(target, { mode: 0o700 });
        visit(child);
        if (target) syncDirectory(target);
        continue;
      }
      if (!stat.isFile()) throw new Error(`Cannot migrate link or special file "${child}". The source has been retained.`);
      const input = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      let output;
      const content = createHash('sha256');
      try {
        if (target) output = fs.openSync(target, 'wx', 0o600);
        let length;
        while ((length = fs.readSync(input, buffer, 0, buffer.length, null)) > 0) {
          const chunk = buffer.subarray(0, length);
          content.update(chunk);
          if (output !== undefined) fs.writeFileSync(output, chunk);
        }
        if (output !== undefined) fs.fsyncSync(output);
      } finally {
        if (output !== undefined) fs.closeSync(output);
        fs.closeSync(input);
      }
      digest.update(JSON.stringify(['file', child, content.digest('hex')]));
    }
  }
  visit('');
  return { entries, hash: digest.digest('hex') };
}

function inside(parent, child) {
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

export function migrateStateDirectory(from, to = userStateDirectory()) {
  const source = fs.realpathSync.native(path.resolve(from));
  const destination = resolveRealPathOrAncestor(to);
  const result = action => ({ action, source, destination });
  if (!path.relative(source, destination)) return result('same-directory');
  if (inside(source, destination) || inside(destination, source)) {
    throw new Error('Choose separate source and destination directories, outside one another.');
  }
  const owner = claimStateDirectory(source);
  let staging;
  try {
    const sourceStat = fs.statSync(owner.accessPath(source), { bigint: true });
    const sourceId = `${sourceStat.dev}:${sourceStat.ino}`;
    const existing = fs.lstatSync(destination, { throwIfNoEntry: false });
    if (existing) {
      const current = snapshot(source, owner.accessPath);
      if (!current.entries) return result('empty-source');
      let receipt;
      if (existing.isDirectory()) {
        try { receipt = JSON.parse(fs.readFileSync(path.join(destination, receiptName), 'utf8')); }
        catch (err) { if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err; }
      }
      if (receipt?.version === 1 && receipt.sourceId === sourceId && receipt.hash === current.hash) {
        return result('already-migrated');
      }
      throw new Error(`The destination already exists: ${destination}. Keep both workspaces and use migrate-state --from "${source}" --to <unused-directory>. Set TEHARNESS_STATE_DIR to the workspace you want to open.`);
    }
    const parent = path.dirname(destination);
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    staging = fs.mkdtempSync(path.join(parent, '.teharness-migration-'));
    const copied = snapshot(source, owner.accessPath, staging);
    if (!copied.entries) return result('empty-source');
    if (snapshot(source, owner.accessPath).hash !== copied.hash) {
      throw new Error('The source changed during migration. Stop writers and retry.');
    }
    const receipt = fs.openSync(path.join(staging, receiptName), 'wx', 0o600);
    try {
      fs.writeFileSync(receipt, JSON.stringify({ version: 1, sourceId, hash: copied.hash }));
      fs.fsyncSync(receipt);
    } finally { fs.closeSync(receipt); }
    syncDirectory(staging);
    if (fs.lstatSync(destination, { throwIfNoEntry: false })) throw new Error(`Destination appeared during migration: ${destination}. Retry after checking the workspace.`);
    fs.renameSync(staging, destination);
    staging = undefined;
    syncDirectory(parent);
    return result('migrated');
  } finally {
    try { if (staging) fs.rmSync(staging, { recursive: true, force: true }); }
    finally { owner.release(); }
  }
}

function isInstalledPackageRoot(packageRoot) {
  const resolved = path.resolve(packageRoot);
  const parts = resolved.split(path.sep).filter(Boolean);
  if (parts.includes('node_modules')) return true;
  if (path.basename(resolved) === 'app' && fs.existsSync(path.join(path.dirname(resolved), 'runtime'))) return true;
  const norm = resolved.replace(/\\/g, '/');
  if (/(?:^|\/)(?:opt\/homebrew|usr\/local\/Cellar|home\/linuxbrew|Cellar\/teharness|libexec\/app)(?:\/|$)/.test(norm)) return true;
  try {
    fs.accessSync(resolved, fs.constants.W_OK);
  } catch {
    return true;
  }
  return false;
}

export function installedStateDirectory(packageRoot) {
  if (process.env.TEHARNESS_STATE_DIR) return path.resolve(process.env.TEHARNESS_STATE_DIR);
  const legacy = path.join(packageRoot, 'state');
  if (process.platform !== 'win32' && !isInstalledPackageRoot(packageRoot)) return legacy;
  const destination = userStateDirectory();
  const previous = fs.statSync(legacy, { throwIfNoEntry: false });
  if (previous?.isDirectory() && (!process.getuid || previous.uid === process.getuid())) {
    migrateStateDirectory(legacy, destination);
  }
  return destination;
}
