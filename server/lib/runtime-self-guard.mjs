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
const SYSTEMCTL_VALUE_FLAGS = new Set([
  '-s', '--signal', '-p', '--property', '-H', '--host', '-M', '--machine', '--kill-who',
]);
const MUTATING_BINS = new Set([
  'chmod', 'chown', 'chgrp', 'chattr', 'rm', 'rmdir', 'unlink', 'mv', 'ln', 'install',
  'tee', 'truncate', 'shred', 'dd', 'patch', 'touch', 'mkdir',
]);
const SHELL_BINS = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh']);
const SCRIPT_WRITE_RE = /(?:\bwriteFileSync\b|\bwriteFile\b|\bappendFileSync\b|\bappendFile\b|\brmSync\b|\bunlinkSync\b|\bcopyFileSync\b|\bcopyFile\b|\brenameSync\b|\btruncateSync\b|\bchmodSync\b|\bsymlinkSync\b|\bcreateWriteStream\b|\bwrite_text\b|\bwrite_bytes\b|\bshutil\.(?:copy|copy2|copyfile|move|rmtree)\b|\bos\.(?:open|remove|unlink|rename|replace|truncate|chmod|symlink|link)\b|\bchmod\s*\(|\bunlink\s*\(|\brename\s*\(|\bFile\.(?:write|delete|unlink|rename|truncate)\b|\bopen\s*\([^)]*(?:['"][a-z]*[wax+][a-z]*['"]|mode\s*=\s*['"][a-z]*[wax+][a-z]*['"]))/i;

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
  const sealed = findSealedReleaseRoot(targetPath, { runtimeRoot, extraSealedRoots });
  if (sealed) {
    return {
      blocked: true,
      sealedRoot: sealed,
      reason: `Permission denied: ${toolName} cannot modify files inside a sealed release tree (${sealed}). Make changes in a git repository and deploy through the release gate.`,
    };
  }
  return { blocked: false, sealedRoot: null, reason: null };
}

/** Quote-aware shell segment splitter: splits only on unquoted ;, \n, &&, ||, |, &. */
function splitShellSegmentsRaw(command) {
  const s = String(command || '');
  const segments = [];
  let cur = '';
  let quote = null;
  let escape = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      cur += ch;
      escape = true;
      continue;
    }
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ';' || ch === '\n') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    if (ch === '&' || ch === '|') {
      // Preserve fd redirections like >&2, 2>&1, &>, >|
      const prev = cur.length > 0 ? cur[cur.length - 1] : '';
      const next = i + 1 < s.length ? s[i + 1] : '';
      if (ch === '&' && (prev === '>' || next === '>')) {
        cur += ch;
        continue;
      }
      if (ch === '|' && prev === '>') {
        cur += ch;
        continue;
      }
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      if (next === ch) i += 1;
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

/** Quote-aware simple tokenizer for a single shell segment. */
function tokenizeSimple(segment) {
  const tokens = [];
  let cur = '';
  let inToken = false;
  let quote = null;
  let escape = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (escape) {
      cur += ch;
      inToken = true;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escape = true;
      inToken = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(cur);
        cur = '';
        inToken = false;
      }
      continue;
    }
    cur += ch;
    inToken = true;
  }
  if (inToken) tokens.push(cur);
  return tokens;
}

/** Strip leading env-var assignments and wrappers (env, sudo, timeout, nice, ionice, chrt, command, exec, nohup). */
function stripCommandWrappers(tokens) {
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      i += 1;
      continue;
    }
    const base = path.basename(t);
    if (base === 'env') {
      i += 1;
      while (i < tokens.length) {
        const arg = tokens[i];
        if (arg === '-u' || arg === '--unset' || arg === '-C' || arg === '--chdir' || arg === '-S' || arg === '--split-string') {
          i += 2;
        } else if (arg.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) {
          i += 1;
        } else {
          break;
        }
      }
      continue;
    }
    if (base === 'sudo' || base === 'timeout' || base === 'nice' || base === 'ionice' || base === 'chrt') {
      i += 1;
      let tookDuration = base !== 'timeout';
      while (i < tokens.length) {
        const arg = tokens[i];
        if (arg === '--') { i += 1; break; }
        if (arg.startsWith('-')) {
          if (['-u', '-g', '-C', '-k', '-s', '-n', '-c', '-p'].includes(arg)) i += 2;
          else i += 1;
          continue;
        }
        if (!tookDuration && /^\d+(?:\.\d+)?[smhd]?$/.test(arg)) {
          tookDuration = true;
          i += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === 'command' || base === 'exec' || base === 'nohup' || base === 'stdbuf') {
      i += 1;
      while (i < tokens.length && tokens[i].startsWith('-')) {
        if (base === 'stdbuf' && ['-i', '-o', '-e'].includes(tokens[i])) i += 2;
        else i += 1;
      }
      continue;
    }
    break;
  }
  return tokens.slice(i);
}

/** Expand segments and recursively unwrap nested sh/bash -c/-lc scripts (quote-aware). */
function expandShellSegments(command, depth = 0) {
  if (depth > 4) return [];
  const rawSegments = splitShellSegmentsRaw(command);
  const out = [];
  for (const seg of rawSegments) {
    out.push(seg);
    const tokens = stripCommandWrappers(tokenizeSimple(seg));
    if (!tokens.length) continue;
    const bin = path.basename(tokens[0]).toLowerCase();
    if (SHELL_BINS.has(bin)) {
      for (let i = 1; i < tokens.length; i += 1) {
        const arg = tokens[i];
        if (arg === '--') break;
        if (/^-[A-Za-z]*c[A-Za-z]*$/.test(arg) && i + 1 < tokens.length) {
          out.push(...expandShellSegments(tokens[i + 1], depth + 1));
          break;
        }
      }
    }
  }
  return out;
}

/** Quote-aware extraction of shell output redirection targets (supports 1>file, 2>>file, &>file, >|file, <>file). */
function extractRedirectionTargets(segment) {
  const s = String(segment || '');
  const targets = [];
  let quote = null;
  let escape = false;
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (escape) {
      escape = false;
      i += 1;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escape = true;
      i += 1;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i += 1;
      continue;
    }
    const isRedir =
      ch === '>'
      || (ch === '<' && s[i + 1] === '>')
      || (ch === '&' && s[i + 1] === '>');
    if (!isRedir) {
      i += 1;
      continue;
    }
    // Advance past operator (>, >>, >|, <>, &>, &>>)
    if (ch === '<' && s[i + 1] === '>') {
      i += 2;
    } else if (ch === '&' && s[i + 1] === '>') {
      i += 2;
      if (s[i] === '>') i += 1;
    } else {
      i += 1;
      if (s[i] === '>' || s[i] === '|') {
        i += 1;
      } else if (s[i] === '&') {
        // FD duplication (>&2, >&-) unless target isn't digits/-
        let j = i + 1;
        while (j < s.length && /\s/.test(s[j])) j += 1;
        let k = j;
        while (k < s.length && !/[\s;&|<>()]/.test(s[k])) k += 1;
        const dup = s.slice(j, k);
        if (/^(?:\d+|-)$/.test(dup)) {
          i = k;
          continue;
        }
        i += 1;
      }
    }
    while (i < s.length && /\s/.test(s[i])) i += 1;
    let tok = '';
    let tQuote = null;
    let tEsc = false;
    while (i < s.length) {
      const c = s[i];
      if (tEsc) { tok += c; tEsc = false; i += 1; continue; }
      if (c === '\\' && tQuote !== "'") { tEsc = true; i += 1; continue; }
      if (tQuote) {
        if (c === tQuote) tQuote = null;
        else tok += c;
        i += 1;
        continue;
      }
      if (c === "'" || c === '"') { tQuote = c; i += 1; continue; }
      if (/[\s;&|<>()]/.test(c)) break;
      tok += c;
      i += 1;
    }
    if (tok && tok !== '/dev/null') targets.push(tok);
  }
  return targets;
}

function collectReleaseSymlinkTargets(runtimeRoot, extraSealedRoots = []) {
  const candidates = [];
  const roots = [runtimeRoot, ...(extraSealedRoots || [])].filter((r) => typeof r === 'string' && r.trim());
  for (const r of roots) {
    const rr = resolveWithRealAncestors(r);
    if (!isSealedReleaseDir(rr)) continue;
    const parent = path.dirname(rr);
    const grand = path.dirname(parent);
    for (const dir of [parent, grand]) {
      const link = path.join(dir, 'current');
      try {
        if (fs.lstatSync(link).isSymbolicLink()) {
          const linkTarget = safeRealpath(link);
          if (linkTarget && isSealedReleaseDir(linkTarget)) {
            candidates.push({ link: path.resolve(link), sealedRoot: linkTarget });
          }
        }
      } catch {}
    }
  }
  return candidates;
}

function referencesSealedTarget(paths, { runtimeRoot, extraSealedRoots, symlinkTargets }) {
  for (const { raw, abs } of paths) {
    const sealed = findSealedReleaseRoot(abs, { runtimeRoot, extraSealedRoots });
    if (sealed) return sealed;
    for (const entry of symlinkTargets) {
      if (abs === entry.link || raw === entry.link) return entry.sealedRoot;
    }
    // Also detect any sibling 'current' symlink pointing to a sealed release even outside runtimeRoot
    if (path.basename(abs) === 'current') {
      try {
        if (fs.lstatSync(abs).isSymbolicLink()) {
          const symTarget = safeRealpath(abs);
          if (symTarget && isSealedReleaseDir(symTarget)) return symTarget;
        }
      } catch {}
    }
  }
  return null;
}

function candidateFromRaw(raw, cwd) {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/^['"]|['"]$/g, '');
  if (!cleaned || cleaned === '/dev/null') return null;
  const abs = path.isAbsolute(cleaned) ? cleaned : path.resolve(cwd, cleaned);
  return { raw: cleaned, abs };
}

function extractInlineQuotedPaths(code, cwd) {
  const out = [];
  const re = /'([^'\n]{1,512})'|"([^"\n]{1,512})"/g;
  let m;
  while ((m = re.exec(code)) !== null) {
    const raw = m[1] || m[2] || '';
    if (!raw || raw.startsWith('-') || /^[waxrbt+]+$/.test(raw)) continue;
    const cand = candidateFromRaw(raw, cwd);
    if (cand) out.push(cand);
  }
  return out;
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
  const checkCtx = { runtimeRoot, extraSealedRoots, symlinkTargets };

  for (const segment of expandShellSegments(cmd)) {
    const tokens = stripCommandWrappers(tokenizeSimple(segment));
    if (!tokens.length) continue;
    const bin = path.basename(tokens[0]).toLowerCase();
    const args = tokens.slice(1);

    // 1. Block stopping/killing/disabling/masking the running hub's own systemd service.
    if (bin === 'systemctl' && activeUnit) {
      const nonFlagArgs = [];
      for (let i = 0; i < args.length; i += 1) {
        const arg = args[i];
        if (arg.startsWith('-')) {
          if (SYSTEMCTL_VALUE_FLAGS.has(arg)) i += 1;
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

    // 2. Block kill targeting the running hub's own PID or process group (-<pid>), while allowing -0 probes.
    if (bin === 'kill' && Number.isSafeInteger(Number(hubPid)) && Number(hubPid) > 1) {
      const pidStr = String(hubPid);
      let signalIsZero = false;
      let afterDoubleDash = false;
      for (let i = 0; i < args.length; i += 1) {
        const a = args[i];
        if (!afterDoubleDash && a === '--') {
          afterDoubleDash = true;
          continue;
        }
        if (!afterDoubleDash && (a === '-0' || a === '--signal=0' || ((a === '-s' || a === '-n' || a === '--signal') && args[i + 1] === '0'))) {
          signalIsZero = true;
          if (a === '-s' || a === '-n' || a === '--signal') i += 1;
          continue;
        }
        // Check PID and negative-PID process group BEFORE generic flag skipping!
        if (a === pidStr || a === `-${pidStr}`) {
          if (!signalIsZero) {
            return {
              blocked: true,
              reason: `Permission denied: an agent turn cannot kill the running hub process (PID ${pidStr}) that hosts it.`,
            };
          }
          continue;
        }
        if (!afterDoubleDash && a.startsWith('-')) {
          if (a === '-s' || a === '-n' || a === '--signal') i += 1;
          continue;
        }
      }
    }

    // 3. Block quote-aware output redirections writing into a sealed release tree.
    for (const target of extractRedirectionTargets(segment)) {
      const cand = candidateFromRaw(target, cwd);
      const sealed = cand && referencesSealedTarget([cand], checkCtx);
      if (sealed) {
        return {
          blocked: true,
          reason: `Permission denied: shell output redirection cannot write inside a sealed release tree (${sealed}). Make changes in a git repository and deploy through the release gate.`,
        };
      }
    }

    // 4. Block cp / install when destination (including -t / --target-directory) is inside a sealed release tree.
    if (bin === 'cp' || bin === 'install') {
      let targetDir = null;
      const nonFlags = [];
      let afterDD = false;
      for (let i = 0; i < args.length; i += 1) {
        const a = args[i];
        if (!afterDD && a === '--') { afterDD = true; continue; }
        if (!afterDD && (a === '-t' || a === '--target-directory') && i + 1 < args.length) {
          targetDir = args[i + 1];
          i += 1;
          continue;
        }
        if (!afterDD && a.startsWith('--target-directory=')) {
          targetDir = a.slice('--target-directory='.length);
          continue;
        }
        if (!afterDD && a.startsWith('-')) continue;
        nonFlags.push(a);
      }
      const destCandidates = [];
      if (targetDir) {
        const c = candidateFromRaw(targetDir, cwd);
        if (c) destCandidates.push(c);
      } else if (nonFlags.length >= 2) {
        const c = candidateFromRaw(nonFlags.at(-1), cwd);
        if (c) destCandidates.push(c);
      }
      const sealed = referencesSealedTarget(destCandidates, checkCtx);
      if (sealed) {
        return {
          blocked: true,
          reason: `Permission denied: ${bin} cannot write into a sealed release tree (${sealed}). Make changes in a git repository and deploy through the release gate.`,
        };
      }
      continue;
    }

    // 5. Block mutating commands (unwrapped bin!) targeting any sealed release file or 'current' symlink,
    //    including bare relative filenames resolved against cwd.
    if (MUTATING_BINS.has(bin)) {
      const candidates = [];
      let afterDD = false;
      for (let i = 0; i < args.length; i += 1) {
        const a = args[i];
        if (!afterDD && a === '--') { afterDD = true; continue; }
        if (bin === 'dd' && a.startsWith('of=')) {
          const c = candidateFromRaw(a.slice(3), cwd);
          if (c) candidates.push(c);
          continue;
        }
        if (!afterDD && a.startsWith('-')) {
          if (bin === 'patch' && a === '-o' && i + 1 < args.length) {
            const c = candidateFromRaw(args[i + 1], cwd);
            if (c) candidates.push(c);
            i += 1;
          }
          continue;
        }
        const c = candidateFromRaw(a, cwd);
        if (c) candidates.push(c);
      }
      const sealed = referencesSealedTarget(candidates, checkCtx);
      if (sealed) {
        return {
          blocked: true,
          reason: `Permission denied: cannot mutate permissions, symlinks, or files inside a sealed release tree (${sealed}). Make changes in a git repository and deploy through the release gate.`,
        };
      }
      continue;
    }

    // 6. Block in-place sed/perl/ruby/awk edits touching a sealed release tree.
    if (bin === 'sed' || bin === 'gsed') {
      const inPlace = args.some((a) => a === '--in-place' || a.startsWith('--in-place=') || (/^-[^-]*i/.test(a)));
      if (inPlace) {
        const candidates = args.filter((a) => !a.startsWith('-')).map((a) => candidateFromRaw(a, cwd)).filter(Boolean);
        const sealed = referencesSealedTarget(candidates, checkCtx);
        if (sealed) {
          return {
            blocked: true,
            reason: `Permission denied: cannot edit files in place inside a sealed release tree (${sealed}). Make changes in a git repository and deploy through the release gate.`,
          };
        }
      }
    }
    if (bin === 'awk' || bin === 'gawk') {
      const inPlace = args.some((a) => a === 'inplace' || /^-i(?:nplace)?$/.test(a));
      if (inPlace) {
        const candidates = args.filter((a) => !a.startsWith('-')).map((a) => candidateFromRaw(a, cwd)).filter(Boolean);
        const sealed = referencesSealedTarget(candidates, checkCtx);
        if (sealed) {
          return {
            blocked: true,
            reason: `Permission denied: cannot edit files in place inside a sealed release tree (${sealed}). Make changes in a git repository and deploy through the release gate.`,
          };
        }
      }
    }

    // 7. Block inline python/node/perl/ruby write scripts targeting a sealed release tree.
    if (/^(?:python(?:\d+(?:\.\d+)*)?|node|nodejs|perl|ruby)$/.test(bin)) {
      const inPlace = (bin === 'perl' || bin === 'ruby') && args.some((a) => /^-[^-]*i/.test(a));
      if (inPlace) {
        const candidates = args.filter((a) => !a.startsWith('-')).map((a) => candidateFromRaw(a, cwd)).filter(Boolean);
        const sealed = referencesSealedTarget(candidates, checkCtx);
        if (sealed) {
          return {
            blocked: true,
            reason: `Permission denied: cannot edit files in place inside a sealed release tree (${sealed}). Make changes in a git repository and deploy through the release gate.`,
          };
        }
      }
      for (let i = 0; i < args.length; i += 1) {
        const a = args[i];
        if ((a === '-c' || a === '-e' || a === '-E' || a === '--eval') && i + 1 < args.length) {
          const code = args[i + 1];
          if (SCRIPT_WRITE_RE.test(code)) {
            const candidates = extractInlineQuotedPaths(code, cwd);
            const sealed = referencesSealedTarget(candidates, checkCtx);
            if (sealed) {
              return {
                blocked: true,
                reason: `Permission denied: cannot modify files inside a sealed release tree (${sealed}). Make changes in a git repository and deploy through the release gate.`,
              };
            }
          }
          break;
        }
      }
    }
  }

  return { blocked: false, reason: null };
}
