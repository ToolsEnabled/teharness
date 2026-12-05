// Shared-host OS mount/PID namespace portal fence using Linux bubblewrap (`bwrap`).
// Ensures two workspaces sharing one physical computer (e.g., Business and Personal on one workstation)
// cannot traverse into each other's folders, SSH keys, or host Knowledge/Vault state.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const SYSTEM_RO_BINDS = ['/usr', '/bin', '/lib', '/lib64', '/sbin', '/opt', '/etc/alternatives', '/etc/ssl', '/etc/ca-certificates', '/etc/resolv.conf', '/etc/hosts', '/etc/passwd', '/etc/group', '/etc/nsswitch.conf', '/etc/localtime', '/etc/ld.so.cache'];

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
  for (const cand of [env.TEHARNESS_BWRAP_BIN, '/usr/bin/bwrap', '/bin/bwrap'].filter(Boolean)) {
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

  // Bind ONLY this workspace's allowed folder root (and nothing else under /home!).
  argv.push('--bind', root, root, '--chdir', workdir, '--', command, ...args);
  return argv;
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

  // Ensure the CLI executable (and node runtime) are visible read-only if installed under ~/.local or ~/.nvm
  const resolvedBin = resolveCommandOnPath(command, env);
  if (resolvedBin && !resolvedBin.startsWith('/usr/') && !resolvedBin.startsWith('/bin/') && !resolvedBin.startsWith('/sbin/')) {
    roBinds.push(path.dirname(resolvedBin));
    // Also expose parent package tree for npm/nvm/local-share shims (e.g. ~/.local/share/..., ~/.nvm/...)
    const parent2 = path.dirname(path.dirname(resolvedBin));
    if (parent2 && parent2 !== '/' && parent2 !== '/home' && parent2 !== os.homedir()) {
      roBinds.push(parent2);
    }
  }
  if (process.execPath && !process.execPath.startsWith('/usr/bin/') && !process.execPath.startsWith('/bin/')) {
    const nodeDir = path.dirname(path.dirname(process.execPath));
    if (nodeDir && nodeDir !== '/' && nodeDir !== '/home' && nodeDir !== os.homedir()) {
      roBinds.push(nodeDir);
    }
  }

  // Expose ONLY this single account's profile directory RW if configured in env
  for (const key of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GROK_HOME']) {
    if (env?.[key] && fs.existsSync(env[key])) rwBinds.push(env[key]);
  }
  if (env?.HOME && path.resolve(env.HOME) !== path.resolve(os.homedir()) && fs.existsSync(env.HOME)) {
    rwBinds.push(env.HOME);
  }
  if (env?.TEHARNESS_MCP_CONFIG && fs.existsSync(env.TEHARNESS_MCP_CONFIG)) {
    roBinds.push(path.dirname(env.TEHARNESS_MCP_CONFIG));
  }
  if (env?.TEHARNESS_KNOWLEDGE_CONFIG && fs.existsSync(env.TEHARNESS_KNOWLEDGE_CONFIG)) {
    rwBinds.push(path.dirname(env.TEHARNESS_KNOWLEDGE_CONFIG));
  }
  if (env?.TEHARNESS_MICROVM_PORTAL_SOCK && fs.existsSync(env.TEHARNESS_MICROVM_PORTAL_SOCK)) {
    rwBinds.push(env.TEHARNESS_MICROVM_PORTAL_SOCK);
  }

  const bwrapArgs = buildBwrapPortalArgs({
    allowedRoot: root,
    command: resolvedBin || command,
    args,
    extraRoBinds: roBinds,
    extraRwBinds: rwBinds,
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
