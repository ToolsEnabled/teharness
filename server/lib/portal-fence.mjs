// Shared-host OS mount/PID namespace portal fence using Linux bubblewrap (`bwrap`).
// Ensures two workspaces sharing one physical computer (e.g., Business and Personal on one workstation)
// cannot traverse into each other's folders, SSH keys, or host Knowledge/Vault state.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { isIsolatedSeatPath } from './state-migration.mjs';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const RELEASE_DIR_RE = /^(.*)[/\\]releases[/\\][^/\\]+$/;

const SYSTEM_RO_BINDS = ['/usr', '/bin', '/lib', '/lib64', '/sbin', '/opt', '/etc/alternatives', '/etc/ssl', '/etc/ca-certificates', '/etc/resolv.conf', '/etc/hosts', '/etc/passwd', '/etc/group', '/etc/nsswitch.conf', '/etc/localtime', '/etc/ld.so.cache'];
const BROAD_SYSTEM_PARENTS = new Set(['/', '/home', '/Users', '/root', '/var', '/tmp', '/run', '/etc']);

function buildBroadSharedDirSet(homes = []) {
  const blocked = new Set(BROAD_SYSTEM_PARENTS);
  const addDir = (d) => {
    if (typeof d !== 'string' || !d.trim()) return;
    const abs = path.resolve(d.trim());
    blocked.add(abs);
    try {
      if (fs.existsSync(abs)) blocked.add(fs.realpathSync(abs));
    } catch {}
  };
  for (const h of homes) {
    if (typeof h !== 'string' || !h.trim() || !path.isAbsolute(h.trim())) continue;
    const base = path.resolve(h.trim());
    for (const candidate of [
      base,
      path.dirname(base),
      path.join(base, '.local'),
      path.join(base, '.local', 'share'),
      path.join(base, '.local', 'state'),
      path.join(base, '.config'),
      path.join(base, '.cache'),
      path.join(base, 'Library'),
      path.join(base, 'Library', 'Application Support'),
    ]) {
      addDir(candidate);
    }
  }
  return blocked;
}

function isSafePackageParentBind(dir, blockedSet) {
  if (typeof dir !== 'string' || !dir.trim()) return false;
  const abs = path.resolve(dir.trim());
  if (blockedSet.has(abs)) return false;
  try {
    if (fs.existsSync(abs) && blockedSet.has(fs.realpathSync(abs))) return false;
  } catch {}
  return true;
}

function resolveCommandOnPath(command, env = process.env) {
  if (!command || typeof command !== 'string') return null;
  if (command.includes('/') || command.includes('\\')) {
    try { return fs.realpathSync(command); } catch { return command; }
  }
  const pathEnv = String(env?.PATH || process.env.PATH || '/usr/local/bin:/usr/bin:/bin');
  for (const dir of pathEnv.split(':')) {
    if (!dir) continue;
    const cand = path.join(dir, command);
    try {
      const st = fs.statSync(cand);
      if (st.isFile() && (st.mode & 0o111)) {
        try { return fs.realpathSync(cand); } catch { return cand; }
      }
    } catch { /* continue */ }
  }
  return null;
}

export function findBwrapBinary(env = process.env) {
  if (process.platform !== 'linux') return null;
  if (typeof env?.TEHARNESS_BWRAP_BIN === 'string' && env.TEHARNESS_BWRAP_BIN.trim()) {
    const explicit = env.TEHARNESS_BWRAP_BIN.trim();
    if (['none', 'off', 'false', '0'].includes(explicit.toLowerCase())) return null;
    try {
      return fs.statSync(explicit).isFile() ? explicit : null;
    } catch {
      return null;
    }
  }
  for (const cand of ['/usr/bin/bwrap', '/bin/bwrap']) {
    try {
      if (fs.statSync(cand).isFile()) return cand;
    } catch { /* absent */ }
  }
  return null;
}

export function normalizeFenceRoot(folder) {
  if (typeof folder !== 'string' || !folder.trim() || /[\r\n\0]/.test(folder)) {
    throw Object.assign(new Error('invalid_fence_root'), { code: 'invalid_fence_root', status: 400 });
  }
  const resolved = path.resolve(folder.trim());
  const parsed = path.parse(resolved);
  if (resolved === parsed.root) {
    throw Object.assign(new Error('fence_root_cannot_be_fs_root'), { code: 'fence_root_cannot_be_fs_root', status: 400 });
  }
  return fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
}

export function buildBwrapPortalArgs({
  allowedRoot,
  command,
  args = [],
  extraRoBinds = [],
  extraRwBinds = [],
  extraSymlinks = [],
  shareNet = false,
  cwd = null,
} = {}) {
  const root = normalizeFenceRoot(allowedRoot);
  const workdir = cwd ? normalizeFenceRoot(cwd) : root;
  const rel = path.relative(root, workdir);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw Object.assign(new Error('cwd_outside_fence_root'), { code: 'cwd_outside_fence_root', status: 403 });
  }
  if (typeof command !== 'string' || !command.trim()) {
    throw Object.assign(new Error('command_required'), { code: 'command_required', status: 400 });
  }

  const argv = [
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    ...(shareNet ? [] : ['--unshare-net']),
    '--die-with-parent',
    '--new-session',
    '--proc', '/proc',
    '--dev', '/dev',
    '--tmpfs', '/tmp',
    '--tmpfs', '/run',
  ];

  const seenRo = new Set();
  const seenRw = new Set();
  const addBind = (flag, target, seenSet) => {
    if (typeof target !== 'string' || !target.trim()) return;
    if (!fs.existsSync(target)) return;
    let real;
    try { real = fs.realpathSync(target); } catch { real = path.resolve(target); }
    if (seenSet.has(real)) return;
    seenSet.add(real);
    argv.push(flag, real, real);
    // Preserve symlink alias path if different from realpath (e.g. ~/.local/bin/agy -> real binary)
    const resolved = path.resolve(target);
    if (resolved !== real && !seenSet.has(resolved) && fs.existsSync(resolved)) {
      seenSet.add(resolved);
      argv.push(flag, resolved, resolved);
    }
  };

  for (const sysPath of SYSTEM_RO_BINDS) {
    if (fs.existsSync(sysPath)) {
      argv.push('--ro-bind', sysPath, sysPath);
      seenRo.add(sysPath);
    }
  }
  for (const ro of extraRoBinds) addBind('--ro-bind', ro, seenRo);
  for (const rw of extraRwBinds) addBind('--bind', rw, seenRw);
  if (Array.isArray(extraSymlinks)) {
    for (const pair of extraSymlinks) {
      if (Array.isArray(pair) && typeof pair[0] === 'string' && pair[0] && typeof pair[1] === 'string' && pair[1]) {
        argv.push('--symlink', pair[0], pair[1]);
      }
    }
  }

  // Bind ONLY this workspace's allowed folder root (and nothing else under /home!).
  argv.push('--bind', root, root, '--chdir', workdir, '--', command, ...args);
  return argv;
}

function collectProfileDotGeminiMounts(homeDir, coveredRoots = []) {
  const rw = [];
  const symlinks = [];
  const dotGemini = path.join(homeDir, '.gemini');
  let lstat;
  try { lstat = fs.lstatSync(dotGemini); } catch { return { rw, symlinks }; }
  let realGemini;
  try { realGemini = fs.realpathSync(dotGemini); } catch { return { rw, symlinks }; }
  if (realGemini && realGemini !== dotGemini && fs.existsSync(realGemini)) {
    rw.push(realGemini);
  }
  if (!lstat.isSymbolicLink()) return { rw, symlinks };

  const resolvedCovers = coveredRoots
    .filter((r) => typeof r === 'string' && r.trim() && fs.existsSync(r))
    .flatMap((r) => {
      const abs = path.resolve(r);
      try {
        const real = fs.realpathSync(r);
        return real !== abs ? [abs, real] : [abs];
      } catch {
        return [abs];
      }
    });
  const isCovered = (targetPath) => {
    const normTarget = path.resolve(targetPath);
    return resolvedCovers.some((normRoot) => normTarget === normRoot || normTarget.startsWith(normRoot + '/'));
  };

  let cur = dotGemini;
  const seen = new Set([cur]);
  for (let depth = 0; depth < 8; depth += 1) {
    let st;
    try { st = fs.lstatSync(cur); } catch { break; }
    if (!st.isSymbolicLink()) break;
    let rawLink;
    try { rawLink = fs.readlinkSync(cur); } catch { break; }
    const next = path.resolve(path.dirname(cur), rawLink);
    if (cur !== dotGemini && cur !== realGemini && !isCovered(cur)) {
      symlinks.push([next, cur]);
    }
    if (seen.has(next)) break;
    seen.add(next);
    cur = next;
  }
  return { rw, symlinks };
}

// Wrap a local CLI launch spec ({ command, args, cwd, env }) inside a Linux bubblewrap
// mount/PID/IPC/UTS namespace strictly confined to `allowedRoot` plus explicitly allowed
// CLI runtime/account/connector binds. Sibling workspaces, ~/.ssh, and host Knowledge are unmounted.
export function buildBwrapCliLaunchSpec({
  command,
  args = [],
  cwd,
  env = process.env,
  allowedRoot,
  extraRoBinds = [],
  extraRwBinds = [],
  shareNet = true,
  required = false,
} = {}) {
  const bwrap = findBwrapBinary(env);
  if (!bwrap) {
    if (required) {
      throw Object.assign(new Error('bwrap binary not available for workspace portal fence.'), { code: 'bwrap_unavailable', status: 503 });
    }
    return null;
  }
  const root = normalizeFenceRoot(allowedRoot);
  const effectiveCwd = cwd ? normalizeFenceRoot(cwd) : root;
  const rel = path.relative(root, effectiveCwd);
  const safeCwd = (!rel.startsWith('..') && !path.isAbsolute(rel)) ? effectiveCwd : root;

  const roBinds = [...(Array.isArray(extraRoBinds) ? extraRoBinds : [])];
  const rwBinds = [...(Array.isArray(extraRwBinds) ? extraRwBinds : [])];

  const explicitRealHome = (typeof env?.TEHARNESS_REAL_HOME === 'string' && path.isAbsolute(env.TEHARNESS_REAL_HOME.trim()) && !isIsolatedSeatPath(env.TEHARNESS_REAL_HOME.trim()))
    ? env.TEHARNESS_REAL_HOME.trim()
    : '';
  let realUserHome = explicitRealHome || os.homedir();
  if (!explicitRealHome) {
    try { realUserHome = os.userInfo().homedir || realUserHome; } catch {}
  }
  const blockedParentBinds = buildBroadSharedDirSet([
    realUserHome,
    os.homedir(),
    env?.HOME,
    env?.TEHARNESS_REAL_HOME,
    process.env.HOME,
    process.env.TEHARNESS_REAL_HOME,
  ]);

  // Ensure the CLI executable (and node runtime) are visible read-only if installed under ~/.local or ~/.nvm
  const resolvedBin = resolveCommandOnPath(command, env);
  if (resolvedBin && !resolvedBin.startsWith('/usr/') && !resolvedBin.startsWith('/bin/') && !resolvedBin.startsWith('/sbin/')) {
    roBinds.push(path.dirname(resolvedBin));
    // Expose self-contained package root for npm/nvm/versioned shims (e.g. ~/.nvm/versions/node/v22, ~/.local/share/claude)
    // while strictly refusing broad shared directories (~, ~/.local, ~/.local/share, ~/.local/state, ~/.config, ~/.cache).
    const parent2 = path.dirname(path.dirname(resolvedBin));
    if (isSafePackageParentBind(parent2, blockedParentBinds)) {
      roBinds.push(parent2);
    }
  }
  if (process.execPath && !process.execPath.startsWith('/usr/bin/') && !process.execPath.startsWith('/bin/')) {
    const nodeDir = path.dirname(path.dirname(process.execPath));
    if (isSafePackageParentBind(nodeDir, blockedParentBinds)) {
      roBinds.push(nodeDir);
    }
  }

  // Expose ONLY this single account's profile directory RW if configured in env
  for (const key of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GROK_HOME']) {
    if (env?.[key] && fs.existsSync(env[key])) rwBinds.push(env[key]);
  }
  const extraSymlinks = [];
  const dotAntigravity = realUserHome ? path.join(realUserHome, '.antigravity') : '';
  if (dotAntigravity && fs.existsSync(dotAntigravity)) {
    roBinds.push(dotAntigravity);
  }
  const sharedConnectorsCache = realUserHome ? path.join(realUserHome, '.cache', 'teharness', 'connectors') : '';
  if (sharedConnectorsCache) {
    try { fs.mkdirSync(sharedConnectorsCache, { recursive: true, mode: 0o700 }); } catch {}
    if (fs.existsSync(sharedConnectorsCache)) rwBinds.push(sharedConnectorsCache);
  }
  if (env?.HOME && path.resolve(env.HOME) !== path.resolve(realUserHome) && fs.existsSync(env.HOME)) {
    rwBinds.push(env.HOME);
    const gemMounts = collectProfileDotGeminiMounts(env.HOME, [...SYSTEM_RO_BINDS, ...roBinds, ...rwBinds, root]);
    rwBinds.push(...gemMounts.rw);
    extraSymlinks.push(...gemMounts.symlinks);
  }
  if (env?.TEHARNESS_MCP_CONFIG && fs.existsSync(env.TEHARNESS_MCP_CONFIG)) {
    // Bind ONLY this single lead/worker's 0600 MCP catalog file (never path.dirname, which is <stateDir>/mcp-leads
    // containing sibling leads' and workspaces' thrun_*/thteci_* capability tokens).
    roBinds.push(env.TEHARNESS_MCP_CONFIG);
    if (!roBinds.includes(PACKAGE_ROOT) && fs.existsSync(PACKAGE_ROOT)) {
      roBinds.push(PACKAGE_ROOT);
    }
  }
  if (env?.TEHARNESS_KNOWLEDGE_CONFIG && fs.existsSync(env.TEHARNESS_KNOWLEDGE_CONFIG)) {
    rwBinds.push(path.dirname(env.TEHARNESS_KNOWLEDGE_CONFIG));
  }
  if (env?.TEHARNESS_MICROVM_PORTAL_SOCK && fs.existsSync(env.TEHARNESS_MICROVM_PORTAL_SOCK)) {
    rwBinds.push(env.TEHARNESS_MICROVM_PORTAL_SOCK);
  }

  // When a bound release directory lives at <base>/releases/<stamp> and <base>/current points to it,
  // expose <base>/current inside the mount namespace so resolveStableReleasePath() MCP/hook entrypoints work.
  const seenCurrentAliases = new Set();
  for (const roCandidate of [...roBinds]) {
    if (typeof roCandidate !== 'string' || !roCandidate.trim() || !fs.existsSync(roCandidate)) continue;
    let realRo;
    try { realRo = fs.realpathSync(roCandidate); } catch { realRo = path.resolve(roCandidate); }
    const relMatch = RELEASE_DIR_RE.exec(realRo);
    if (!relMatch) continue;
    const stableCurrent = path.join(relMatch[1], 'current');
    if (seenCurrentAliases.has(stableCurrent) || !fs.existsSync(stableCurrent)) continue;
    try {
      const currentReal = fs.realpathSync(stableCurrent);
      if (currentReal !== realRo) continue;
      seenCurrentAliases.add(stableCurrent);
      const st = fs.lstatSync(stableCurrent);
      if (st.isSymbolicLink()) {
        extraSymlinks.push([realRo, stableCurrent]);
      } else {
        roBinds.push(stableCurrent);
      }
    } catch {}
  }

  const bwrapArgs = buildBwrapPortalArgs({
    allowedRoot: root,
    command: resolvedBin || command,
    args,
    extraRoBinds: roBinds,
    extraRwBinds: rwBinds,
    extraSymlinks,
    shareNet,
    cwd: safeCwd,
  });

  const fencedEnv = {
    ...env,
    TEHARNESS_PORTAL_FENCED: '1',
    TEHARNESS_FENCE_ROOT: root,
  };
  return {
    command: bwrap,
    args: bwrapArgs,
    cwd: safeCwd,
    env: fencedEnv,
    portalFenced: true,
    fenceRoot: root,
  };
}

export function runInPortalFence({
  allowedRoot,
  command,
  args = [],
  extraRoBinds = [],
  extraRwBinds = [],
  shareNet = false,
  cwd = null,
  env = process.env,
  timeoutMs = 30000,
} = {}) {
  const bwrap = findBwrapBinary(env);
  if (!bwrap) {
    throw Object.assign(new Error('bwrap_unavailable'), { code: 'bwrap_unavailable', status: 503 });
  }
  const bwrapArgs = buildBwrapPortalArgs({ allowedRoot, command, args, extraRoBinds, extraRwBinds, shareNet, cwd });
  // Scrub host Knowledge/Vault pointers from fenced environment.
  const cleanEnv = {
    PATH: env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: normalizeFenceRoot(allowedRoot),
    LANG: env.LANG || 'C.UTF-8',
    TEHARNESS_KNOWLEDGE_ISOLATED: '1',
  };
  return spawnSync(bwrap, bwrapArgs, {
    env: cleanEnv,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  });
}
