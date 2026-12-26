// Generic mount-aware path guard: detects whether a path (or any symlink hop along it)
// resolves onto a FUSE or network/remote filesystem WITHOUT dereferencing the remote mount.
// Uses only local lstat/readlink hops plus a short-TTL cache of /proc/mounts (Linux).
import fs from 'node:fs';
import path from 'node:path';

const REMOTE_OR_FUSE_FSTYPE = /^(?:fuse(?:\..+)?|nfs4?|cifs|smb3?|sshfs|9p|davfs|glusterfs|ceph)$/i;
const MOUNT_CACHE_TTL_MS = 100;
const MAX_SYMLINK_HOPS = 41;

let cachedMounts = null;
let cachedMountsAt = 0;

function unescapeMountPath(raw) {
  return raw.replace(/\\([0-7]{3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)));
}

export function parseRemoteOrFuseMounts(mountsText) {
  if (typeof mountsText !== 'string' || !mountsText) return [];
  const out = [];
  for (const line of mountsText.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const fields = trimmed.split(/\s+/);
    if (fields.length < 3) continue;
    const mount = unescapeMountPath(fields[1]);
    const fstype = fields[2];
    if (!mount.startsWith('/') || !REMOTE_OR_FUSE_FSTYPE.test(fstype)) continue;
    out.push({ mount: mount.length > 1 ? mount.replace(/\/+$/, '') : mount, fstype });
  }
  out.sort((a, b) => b.mount.length - a.mount.length);
  return out;
}

function loadRemoteOrFuseMounts(now = Date.now) {
  const ts = now();
  if (cachedMounts && ts - cachedMountsAt < MOUNT_CACHE_TTL_MS) return cachedMounts;
  if (process.platform !== 'linux') {
    cachedMounts = [];
    cachedMountsAt = ts;
    return cachedMounts;
  }
  try {
    cachedMounts = parseRemoteOrFuseMounts(fs.readFileSync('/proc/mounts', 'utf8'));
  } catch {
    cachedMounts = [];
  }
  cachedMountsAt = ts;
  return cachedMounts;
}

export function resetMountCache() {
  cachedMounts = null;
  cachedMountsAt = 0;
}

export function isSymlinkPath(targetPath) {
  if (typeof targetPath !== 'string' || !targetPath) return false;
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

export function pathEntryExistsNoFollow(targetPath) {
  if (typeof targetPath !== 'string' || !targetPath) return false;
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function matchRemoteMount(absPath, mounts) {
  for (const entry of mounts) {
    if (entry.mount === '/') return entry;
    if (absPath === entry.mount || absPath.startsWith(entry.mount + '/')) return entry;
  }
  return null;
}

/**
 * Inspect `targetPath` component-by-component using local lstatSync + readlinkSync.
 * Stops BEFORE entering any mounted FUSE/network filesystem so callers never block in kernel D state.
 */
export function isRemoteOrFuseMountPath(targetPath, { mountsText = null, now = Date.now } = {}) {
  const clean = { remoteOrFuse: false, mount: null, fstype: null, hop: null };
  if (typeof targetPath !== 'string' || !targetPath || !path.isAbsolute(targetPath)) return clean;
  const mounts = typeof mountsText === 'string'
    ? parseRemoteOrFuseMounts(mountsText)
    : loadRemoteOrFuseMounts(now);
  if (!mounts.length) return clean;

  let current = path.resolve(targetPath);
  for (let hops = 0; hops <= MAX_SYMLINK_HOPS; hops += 1) {
    const directHit = matchRemoteMount(current, mounts);
    if (directHit) {
      return { remoteOrFuse: true, mount: directHit.mount, fstype: directHit.fstype, hop: current };
    }
    const parts = current.split(path.sep).filter(Boolean);
    let prefix = path.sep;
    let followedSymlink = false;
    for (let i = 0; i < parts.length; i += 1) {
      prefix = prefix === path.sep ? `${path.sep}${parts[i]}` : `${prefix}${path.sep}${parts[i]}`;
      const hit = matchRemoteMount(prefix, mounts);
      if (hit) {
        return { remoteOrFuse: true, mount: hit.mount, fstype: hit.fstype, hop: prefix };
      }
      let st;
      try {
        st = fs.lstatSync(prefix);
      } catch {
        return clean;
      }
      if (st.isSymbolicLink()) {
        let linkTarget;
        try {
          linkTarget = fs.readlinkSync(prefix);
        } catch {
          return clean;
        }
        const resolvedTarget = path.isAbsolute(linkTarget)
          ? path.resolve(linkTarget)
          : path.resolve(path.dirname(prefix), linkTarget);
        const targetHit = matchRemoteMount(resolvedTarget, mounts);
        if (targetHit) {
          return { remoteOrFuse: true, mount: targetHit.mount, fstype: targetHit.fstype, hop: resolvedTarget };
        }
        const rest = parts.slice(i + 1);
        current = rest.length ? path.resolve(resolvedTarget, ...rest) : resolvedTarget;
        followedSymlink = true;
        break;
      }
    }
    if (!followedSymlink) return clean;
  }
  return clean;
}
