/**
 * runtime-self-guard.mjs — Generic fail-closed self-protection for TEHarness / TESolo agent tools.
 *
 * Prevents an agent turn running inside a hub or standalone runtime from:
 *   1. Modifying files inside a sealed release tree (any directory tree containing both
 *      RELEASE-MANIFEST.sha256 and RELEASE-RECEIPT.json, or the running hub's own sealed
 *      package root), or making those files writable / swapping its release symlink.
 *   2. Stopping, killing, disabling, or masking the running hub service or hub PID that
 *      hosts the agent turn itself.
 *
 * All detection is derived dynamically from the filesystem, process.pid, environment, and
 * Linux /proc/<pid>/cgroup with zero hardcoded personal paths or hostnames.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_RUNTIME_ROOT = path.resolve(THIS_DIR, '..', '..');

const SEALED_MARKERS = ['RELEASE-MANIFEST.sha256', 'RELEASE-RECEIPT.json'];
const SYSTEMCTL_STOP_ACTIONS = new Set(['stop', 'kill', 'disable', 'mask', 'halt', 'poweroff']);
const MUTATING_SHELL_CMDS_RE = /(?:^|[;&|()]\s*)(?:(?:sudo|env|command|exec|nohup|timeout|nice|ionice|chrt)\s+(?:-[^\s]+\s+|[A-Za-z_][A-Za-z0-9_]*=[^\s]*\s+)*)*(chmod|chown|chgrp|chattr|rm|rmdir|mv|ln|install|tee|truncate|dd|patch|touch|mkdir)\b/i;
const INPLACE_EDIT_RE = /\b(?:sed|perl|ruby)\b[^\n;&|]*(?:\s-[a-zA-Z]*i|\s--in-place\b)/i;
const SCRIPT_WRITE_RE = /\b(?:python3?|node)\b[^\n;&|]*(?:writeFileSync|writeFile|open\s*\([^)]*['"][wa+]|\bchmodSync\b|\bchmod\s*\(|\bunlink\b|\brename\b|\bshutil\.(?:copy|move|rmtree)\b)/i;
const REDIRECT_TARGET_RE = /(?:^|[^0-9])(?:>>?|>\|)\s*(?:'([^']+)'|"([^"]+)"|([^\s;&|)]+))/g;

function safeRealpath(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    try {
      return fs.realpathSync(p);
    } catch {
      return null;
    }
  }
}

/** Resolve targetPath to its deepest existing realpath ancestor + remaining tail segments. */
function resolveWithRealAncestors(targetPath) {
  const abs = path.resolve(String(targetPath || ''));
  const direct = safeRealpath(abs);
  if (direct) return direct;
  const tail = [];
  let cur = abs;
  while (true) {
    const parent = path.dirname(cur);
    if (parent === cur) return abs;
    tail.unshift(path.basename(cur));
    cur = parent;
    const real = safeRealpath(cur);
    if (real) return path.join(real, ...tail);
  }
}

export function isSealedReleaseDir(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return false;
  try {
    for (const marker of SEALED_MARKERS) {
      if (!fs.existsSync(path.join(dirPath, marker))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function isPathInside(childPath, rootPath) {
  const rel = path.relative(rootPath, childPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function findSealedReleaseRoot(targetPath, {
  runtimeRoot = DEFAULT_RUNTIME_ROOT,
  extraSealedRoots = [],
} = {}) {
  if (!targetPath || typeof targetPath !== 'string') return null;
  const resolved = resolveWithRealAncestors(targetPath);

  const explicitRoots = [];
  const envRoot = String(process.env.TEHARNESS_SEALED_RELEASE_ROOT || '').trim();
  if (envRoot) explicitRoots.push(resolveWithRealAncestors(envRoot));
  for (const r of extraSealedRoots || []) {
    if (typeof r === 'string' && r.trim()) explicitRoots.push(resolveWithRealAncestors(r));
  }
  if (runtimeRoot) {
    const rr = resolveWithRealAncestors(runtimeRoot);
    if (isSealedReleaseDir(rr)) explicitRoots.push(rr);
  }
  for (const root of explicitRoots) {
    if (isPathInside(resolved, root)) return root;
  }

  let cur = resolved;
  // Walk up from parent if target itself is a non-existent or regular file.
  try {
    if (!fs.existsSync(cur) || !fs.statSync(cur).isDirectory()) {
      cur = path.dirname(cur);
    }
  } catch {
    cur = path.dirname(cur);
  }
  for (let depth = 0; depth < 64; depth += 1) {
    if (isSealedReleaseDir(cur)) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

export function detectOwnSystemdUnit({
  pid = process.pid,
  env = process.env,
  cgroupText = null,
} = {}) {
  const envUnit = String(env?.TEHARNESS_SERVICE_UNIT || '').trim();
  if (envUnit) return envUnit.endsWith('.service') ? envUnit : `${envUnit}.service`;
  let raw = cgroupText;
  if (raw === null && process.platform === 'linux') {
    try {
      raw = fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8');
    } catch {
      raw = '';
    }
  }
  if (!raw || typeof raw !== 'string') return null;
  const matches = [...raw.matchAll(/\/([A-Za-z0-9@._:-]+\.service)(?=(?:\s|$|\/))/g)]
    .map((m) => m[1])
    .filter(Boolean);
  for (let i = matches.length - 1; i >= 0; i -= 1) {
    if (!/^user@\d+\.service$/i.test(matches[i])) return matches[i];
  }
  return null;
}

export function checkFileMutationGuard(targetPath, {
  toolName = 'edit_file',
  runtimeRoot = DEFAULT_RUNTIME_ROOT,
  extraSealedRoots = [],
} = {}) {
  const sealedRoot = findSealedReleaseRoot(targetPath, { runtimeRoot, extraSealedRoots });
  if (!sealedRoot) return { blocked: false, reason: null, sealedRoot: null };
  return {
    blocked: true,
    sealedRoot,
    reason: `Permission denied: ${toolName} cannot modify files inside a sealed release tree (${sealedRoot}). Make changes in a git repository and deploy through the release gate.`,
  };
}

function splitShellSegments(command) {
  const queue = String(command || '').split(/(?:\r?\n|&&|\|\||[;|])+/).map((s) => s.trim()).filter(Boolean);
  const out = [];
  for (let depth = 0; queue.length && depth < 64; depth += 1) {
    const seg = queue.shift();
    out.push(seg);
    const stripped = stripCommandWrappers(tokenizeSimple(seg));
    if (stripped.length >= 3) {
      const bin = path.basename(stripped[0]);
      if (bin === 'sh' || bin === 'bash' || bin === 'dash' || bin === 'zsh') {
        for (let i = 1; i < stripped.length - 1; i += 1) {
          if (/^-[a-zA-Z]*c$/.test(stripped[i])) {
            const inner = String(stripped[i + 1] || '').split(/(?:\r?\n|&&|\|\||[;|])+/).map((s) => s.trim()).filter(Boolean);
            for (const sub of inner) queue.push(sub);
            break;
          }
        }
      }
    }
  }
  return out;
}

function tokenizeSimple(segment) {
  const tokens = [];
  const re = /'([^']*)'|"((?:\\.|[^"\\])*)"|([^\s]+)/g;
  let m;
  while ((m = re.exec(segment)) !== null) {
    const val = m[1] !== undefined ? m[1] : (m[2] !== undefined ? m[2].replace(/\\(.)/g, '$1') : m[3]);
    if (val) tokens.push(val);
  }
  return tokens;
}

function stripCommandWrappers(tokens) {
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) { i += 1; continue; }
    const base = path.basename(t);
    if (base === 'env') {
      i += 1;
      while (i < tokens.length) {
        const arg = tokens[i];
        if (arg === '-u' || arg === '--unset' || arg === '-C' || arg === '--chdir') { i += 2; continue; }
        if (arg.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) { i += 1; continue; }
        break;
      }
      continue;
    }
    if (base === 'sudo' || base === 'command' || base === 'exec' || base === 'nohup') {
      i += 1;
      while (i < tokens.length && tokens[i].startsWith('-')) {
        const arg = tokens[i];
        i += (arg === '-u' || arg === '-g' || arg === '-C') ? 2 : 1;
      }
      continue;
    }
    if (base === 'timeout' || base === 'nice' || base === 'ionice') {
      i += 1;
      while (i < tokens.length && (tokens[i].startsWith('-') || /^\d+(?:\.\d+)?[smhd]?$/.test(tokens[i]))) i += 1;
      continue;
    }
    break;
  }
  return tokens.slice(i);
}

function extractPathCandidates(text, cwd) {
  const out = [];
  const tokens = tokenizeSimple(text);
  for (const raw of tokens) {
    const cleaned = raw.replace(/^[([{<]+|[)\]}>,;]+$/g, '');
    if (!cleaned || cleaned.startsWith('-')) continue;
    // Strip key=value prefixes like of=/path or --file=/path
    const eqIdx = cleaned.indexOf('=');
    const val = (eqIdx > 0 && !cleaned.startsWith('/')) ? cleaned.slice(eqIdx + 1) : cleaned;
    if (!val) continue;
    if (val.startsWith('/') || val.startsWith('./') || val.startsWith('../') || val.includes('/')) {
      const candidate = path.isAbsolute(val) ? val : path.resolve(cwd, val);
      out.push({ raw: val, abs: candidate });
    }
  }
  return out;
}

function collectReleaseSymlinkTargets(runtimeRoot, extraSealedRoots) {
  const roots = new Set();
  const candidates = [];
  if (runtimeRoot) candidates.push(runtimeRoot);
  const envRoot = String(process.env.TEHARNESS_SEALED_RELEASE_ROOT || '').trim();
  if (envRoot) candidates.push(envRoot);
  for (const r of extraSealedRoots || []) if (r) candidates.push(r);
  for (const c of candidates) {
    const resolved = resolveWithRealAncestors(c);
    if (!isSealedReleaseDir(resolved)) continue;
    roots.add(resolved);
    // Also detect sibling current symlink (e.g. <base>/releases/<id> -> <base>/current).
    const parent = path.dirname(resolved);
    if (path.basename(parent) === 'releases') {
      const currentLink = path.join(path.dirname(parent), 'current');
      roots.add(currentLink);
    }
  }
  return [...roots];
}

function referencesSealedTarget(paths, { runtimeRoot, extraSealedRoots, symlinkTargets }) {
  for (const item of paths) {
    const sealed = findSealedReleaseRoot(item.abs, { runtimeRoot, extraSealedRoots });
    if (sealed) return sealed;
    for (const sym of symlinkTargets) {
      if (isPathInside(item.abs, sym)) return sym;
    }
  }
  return null;
}

export function checkCommandGuard(command, {
  cwd = process.cwd(),
  runtimeRoot = DEFAULT_RUNTIME_ROOT,
  extraSealedRoots = [],
  hubPid = process.pid,
  serviceUnit = undefined,
} = {}) {
  const cmd = String(command || '').trim();
  if (!cmd) return { blocked: false, reason: null };

  const activeUnit = serviceUnit !== undefined ? serviceUnit : detectOwnSystemdUnit({ pid: hubPid });
  const unitBase = activeUnit ? activeUnit.replace(/\.service$/i, '') : null;
  const symlinkTargets = collectReleaseSymlinkTargets(runtimeRoot, extraSealedRoots);

  for (const segment of splitShellSegments(cmd)) {
    const tokens = stripCommandWrappers(tokenizeSimple(segment));
    if (!tokens.length) continue;
    const bin = path.basename(tokens[0]);

    // 1. Block stopping/killing/disabling/masking the running hub's own systemd service.
    if (bin === 'systemctl' && activeUnit) {
      const nonFlagArgs = [];
      for (let i = 1; i < tokens.length; i += 1) {
        const arg = tokens[i];
        if (arg.startsWith('-')) {
          if (['-s', '--signal', '-p', '--property', '-H', '--host', '-M', '--machine'].includes(arg)) i += 1;
          continue;
        }
        nonFlagArgs.push(arg);
      }
      const action = (nonFlagArgs[0] || '').toLowerCase();
      if (SYSTEMCTL_STOP_ACTIONS.has(action)) {
        const targets = nonFlagArgs.slice(1).map((u) => u.toLowerCase());
        const hitsOwn = targets.some((t) => t === activeUnit.toLowerCase() || t === unitBase.toLowerCase());
        if (hitsOwn) {
          return {
            blocked: true,
            reason: `Permission denied: an agent turn cannot run "systemctl ${action} ${activeUnit}" against the running hub service that hosts it. Use the sanctioned release or restart flow instead.`,
          };
        }
      }
    }

    // 2. Block kill targeting the running hub's own PID.
    if (bin === 'kill' && Number.isSafeInteger(Number(hubPid)) && Number(hubPid) > 1) {
      const pidStr = String(hubPid);
      const args = tokens.slice(1);
      let signalIsZero = false;
      for (let i = 0; i < args.length; i += 1) {
        const a = args[i];
        if (a === '-0' || (a === '-s' && args[i + 1] === '0')) {
          signalIsZero = true;
          if (a === '-s') i += 1;
          continue;
        }
        if (a.startsWith('-')) {
          if (a === '-s' || a === '-n') i += 1;
          continue;
        }
        if (!signalIsZero && (a === pidStr || a === `-${pidStr}`)) {
          return {
            blocked: true,
            reason: `Permission denied: an agent turn cannot kill the running hub process (PID ${pidStr}) that hosts it.`,
          };
        }
      }
    }

    // 3. Block output redirections writing into a sealed release tree.
    REDIRECT_TARGET_RE.lastIndex = 0;
    let redir;
    while ((redir = REDIRECT_TARGET_RE.exec(segment)) !== null) {
      const target = redir[1] || redir[2] || redir[3];
      if (!target || target === '/dev/null') continue;
      const abs = path.isAbsolute(target) ? target : path.resolve(cwd, target);
      const sealed = referencesSealedTarget([{ raw: target, abs }], { runtimeRoot, extraSealedRoots, symlinkTargets });
      if (sealed) {
        return {
          blocked: true,
          reason: `Permission denied: shell output redirection cannot write inside a sealed release tree (${sealed}). Make changes in a git repository and deploy through the release gate.`,
        };
      }
    }

    // 4. Block cp / install when destination is inside a sealed release tree.
    if (bin === 'cp' || bin === 'install') {
      const nonFlags = tokens.slice(1).filter((t) => !t.startsWith('-'));
      const dest = nonFlags.at(-1);
      if (dest) {
        const abs = path.isAbsolute(dest) ? dest : path.resolve(cwd, dest);
        const sealed = referencesSealedTarget([{ raw: dest, abs }], { runtimeRoot, extraSealedRoots, symlinkTargets });
        if (sealed) {
          return {
            blocked: true,
            reason: `Permission denied: ${bin} cannot write into a sealed release tree (${sealed}). Make changes in a git repository and deploy through the release gate.`,
          };
        }
      }
    }

    // 5. Block chmod/chown/rm/mv/ln/tee/truncate/dd/in-place edits/script writes touching a sealed release tree.
    const isMutating = MUTATING_SHELL_CMDS_RE.test(segment)
      || INPLACE_EDIT_RE.test(segment)
      || SCRIPT_WRITE_RE.test(segment);
    if (isMutating) {
      const paths = extractPathCandidates(segment, cwd);
      const sealed = referencesSealedTarget(paths, { runtimeRoot, extraSealedRoots, symlinkTargets });
      if (sealed) {
        return {
          blocked: true,
          reason: `Permission denied: cannot mutate permissions, symlinks, or files inside a sealed release tree (${sealed}). Make changes in a git repository and deploy through the release gate.`,
        };
      }
    }
  }

  return { blocked: false, reason: null };
}
