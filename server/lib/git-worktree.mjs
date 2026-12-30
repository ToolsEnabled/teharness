/**
 * git-worktree.mjs — Guarded Git Worktree Isolation, Live Diffs & PR Staging for TEHarness.
 *
 * Clean zero-dependency Node ESM port of core git worktree safety mechanics:
 *   - Detects real git repositories vs virtual preview workspaces (falls back gracefully)
 *   - `getGitDiffs(workspace)` parses live `git diff` + `git status` into exact UI diff objects
 *     `{ file, added, removed, status, hunk }` while fencing credential files
 *   - `createLeadWorktree(...)` creates sibling `.teharness-wt-*` worktrees with ownership markers and
 *     strict credential material exclusion (blocks `.env`, keys, vaults, history)
 *   - 4-check safe `removeLeadWorktree(...)`: namespace + sibling location + ownership marker +
 *     realpath no-escape (never deletes unowned or user-managed directories)
 *   - `stageLeadPr(...)` inspects real branch/ahead/dirty state and `gh` CLI availability without
 *     performing any automatic remote push
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  assertPathInsideWorkspace,
  runProcess,
  RUN_OUTCOME,
  scrubSecrets,
} from './safety-guard.mjs';
import { detectCliOnPath } from './telogins-local.mjs';
import { effectiveUserHomeDir } from './state-migration.mjs';

export const WORKTREE_PREFIX = '.teharness-wt-';
export const WORKTREE_MARKER_FILE = '.teharness-worktree-owner.json';
export const WORKTREE_MARKER_KIND = 'teharness-worktree';
export const DEFAULT_OWNER_TOKEN = 'teharness-v1';

const LEAD_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,48}$/;
const BRANCH_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,120}$/;
// A commit to start from: a branch, tag, hash or HEAD~2. Never a leading dash, which git reads as an option.
const COMMITISH_RE = /^[a-zA-Z0-9_][a-zA-Z0-9._/@^~{}-]{0,200}$/;

export function isSafeGitBranchName(name) {
  return typeof name === 'string' && BRANCH_NAME_RE.test(name) && !name.includes('..');
}

function isSafeCommitish(ref) {
  return typeof ref === 'string' && COMMITISH_RE.test(ref) && !ref.includes('..');
}

function shellWord(value) {
  return `'${String(value).replace(/[\\']/g, (c) => (c === "'" ? `'\\''` : `'\\\\'`))}'`;
}

export class WorktreeRefusedError extends Error {
  constructor(reason, targetPath = '') {
    super(`Worktree operation refused: ${reason}`);
    this.name = 'WorktreeRefusedError';
    this.code = 'WORKTREE_REFUSED';
    this.reason = reason;
    this.targetPath = targetPath;
  }
}

export class WorktreeIndeterminateError extends Error {
  constructor(op, targetPath = '', cause = null) {
    super(`Worktree ${op} could not be determined safely`);
    this.name = 'WorktreeIndeterminateError';
    this.code = 'WORKTREE_INDETERMINATE';
    this.targetPath = targetPath;
    if (cause) this.cause = cause;
  }
}

function realpathNative(p) {
  return typeof fs.realpathSync.native === 'function'
    ? fs.realpathSync.native(p)
    : fs.realpathSync(p);
}

function expandHomePath(p) {
  if (typeof p !== 'string' || !p.trim()) return '';
  if (p === '~') return effectiveUserHomeDir();
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(effectiveUserHomeDir(), p.slice(2));
  }
  return p;
}

// ---------------------------------------------------------------------------
// Credential material fence (blocks .env, private keys, vaults, shell history)
// ---------------------------------------------------------------------------

const CREDENTIAL_DIR_PREFIXES = [
  '.ssh/',
  '.aws/',
  '.gnupg/',
  '.kube/',
  'secrets/',
  'vault/',
  '.vault/',
];

const CREDENTIAL_EXACT_NAMES = new Set([
  '.env',
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.git-credentials',
  '.bash_history',
  '.zsh_history',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'credentials.json',
  'service-account.json',
  'telogins-local.json',
]);

const CREDENTIAL_EXTENSIONS = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.kdbx',
  '.secret',
]);

export function credentialMaterialReason(relativePath, repoRoot = process.cwd()) {
  if (typeof relativePath !== 'string' || !relativePath.trim()) return null;
  const root = path.resolve(repoRoot);
  const resolved = path.resolve(root, relativePath);
  const within = path.relative(root, resolved).replace(/\\/g, '/').toLowerCase();
  if (!within || within.startsWith('../')) return null;

  for (const prefix of CREDENTIAL_DIR_PREFIXES) {
    if (within === prefix.slice(0, -1) || within.startsWith(prefix) || within.includes(`/${prefix}`)) {
      return `credential-material-fenced: ${prefix} is a credential-bearing location`;
    }
  }

  const base = within.slice(within.lastIndexOf('/') + 1);
  if (CREDENTIAL_EXACT_NAMES.has(base)) {
    return `credential-material-fenced: ${base} is a credential or history file`;
  }
  if (/^\.env(?:\..+)?$/.test(base) && !/^\.env\.(?:example|sample|template)$/.test(base)) {
    return `credential-material-fenced: ${base} is an environment secret file`;
  }

  const ext = path.extname(base);
  if (CREDENTIAL_EXTENSIONS.has(ext)) {
    return `credential-material-fenced: ${ext} private key/certificate material`;
  }
  if (/(?:^|[._-])(?:secret|secrets|token|apikey|api_key|private[_-]?key|credentials)(?:$|[._-])/.test(base)
    && !base.endsWith('.mjs') && !base.endsWith('.js') && !base.endsWith('.ts') && !base.endsWith('.md')) {
    return `credential-material-fenced: ${base} matches credential filename pattern`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Git repository detection & live diff extraction
// ---------------------------------------------------------------------------

export async function resolveGitRoot(workspace, { timeoutMs = 4000, signal, spawnImpl } = {}) {
  const expanded = expandHomePath(workspace);
  if (!expanded) return { isGitRepo: false, repoRoot: null, fallback: true };

  let stat;
  try {
    stat = fs.statSync(expanded);
  } catch {
    return { isGitRepo: false, repoRoot: null, fallback: true };
  }
  if (!stat.isDirectory()) return { isGitRepo: false, repoRoot: null, fallback: true };

  const res = await runProcess('git', ['rev-parse', '--show-toplevel'], {
    cwd: expanded,
    timeoutMs,
    signal,
    spawnImpl,
  });
  if (res.outcome !== RUN_OUTCOME.SUCCESS) {
    return { isGitRepo: false, repoRoot: null, fallback: true };
  }
  const repoRoot = res.stdout.trim().split(/\r?\n/)[0] || '';
  if (!repoRoot) return { isGitRepo: false, repoRoot: null, fallback: true };
  return { isGitRepo: true, repoRoot: path.resolve(repoRoot), fallback: false };
}

export async function isGitRepo(workspace) {
  const info = await resolveGitRoot(workspace);
  return info.isGitRepo;
}

function countHunkLines(hunkText) {
  let added = 0;
  let removed = 0;
  for (const line of String(hunkText || '').split(/\r?\n/)) {
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) continue;
    if (line.startsWith('+')) added += 1;
    else if (line.startsWith('-')) removed += 1;
  }
  return { added, removed };
}

function extractUnifiedHunk(rawDiff, maxHunkChars) {
  const lines = String(rawDiff || '').split(/\r?\n/);
  const startIdx = lines.findIndex((l) => l.startsWith('@@'));
  const slice = startIdx >= 0 ? lines.slice(startIdx).join('\n') : lines.join('\n');
  const scrubbed = scrubSecrets(slice.trimEnd());
  if (scrubbed.length <= maxHunkChars) return scrubbed;
  return `${scrubbed.slice(0, maxHunkChars)}\n... [truncated]`;
}

function buildUntrackedHunk(fullPath, maxHunkChars) {
  try {
    const st = fs.statSync(fullPath);
    if (!st.isFile()) return { added: 0, removed: 0, hunk: '' };
    if (st.size > 128 * 1024) {
      return { added: 0, removed: 0, hunk: `@@ -0,0 +1,1 @@\n+[file too large to inline: ${st.size} bytes]` };
    }
    const buf = fs.readFileSync(fullPath);
    // Skip binary files containing null bytes.
    if (buf.includes(0)) {
      return { added: 0, removed: 0, hunk: '@@ -0,0 +1,1 @@\n+[binary file]' };
    }
    const rawLines = scrubSecrets(buf.toString('utf8')).split(/\r?\n/);
    if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();
    const body = rawLines.map((l) => `+${l}`).join('\n');
    const hunk = `@@ -0,0 +1,${rawLines.length} @@\n${body}`;
    return {
      added: rawLines.length,
      removed: 0,
      hunk: hunk.length <= maxHunkChars ? hunk : `${hunk.slice(0, maxHunkChars)}\n... [truncated]`,
    };
  } catch {
    return { added: 0, removed: 0, hunk: '' };
  }
}

/**
 * Returns live git diffs formatted identically to the TEHarness GUI & TUI shape:
 * `{ file, added, removed, status, hunk }`.
 * Falls back cleanly (`isGitRepo: false, fallback: true`) for virtual demo paths.
 */
export async function getGitDiffs(workspace, { maxFiles = 32, maxHunkChars = 16_000, timeoutMs = 6000, signal, spawnImpl } = {}) {
  const probe = await resolveGitRoot(workspace, { timeoutMs, signal, spawnImpl });
  if (!probe.isGitRepo) {
    return {
      ok: false,
      isGitRepo: false,
      fallback: true,
      repoRoot: null,
      branch: null,
      diffs: [],
      excludedCredentials: [],
    };
  }

  const cwd = probe.repoRoot;
  const gitOptions = { cwd, timeoutMs, signal, spawnImpl };
  const [branchRes, statusRes] = await Promise.all([
    runProcess('git', ['rev-parse', '--abbrev-ref', 'HEAD'], gitOptions),
    runProcess('git', ['status', '--porcelain=v1', '-uall'], gitOptions),
  ]);

  const branch = branchRes.outcome === RUN_OUTCOME.SUCCESS
    ? (branchRes.stdout.trim().split(/\r?\n/)[0] || 'HEAD')
    : 'HEAD';

  if (statusRes.outcome !== RUN_OUTCOME.SUCCESS) {
    return {
      ok: false,
      isGitRepo: true,
      fallback: true,
      repoRoot: cwd,
      branch,
      diffs: [],
      excludedCredentials: [],
    };
  }

  const entries = [];
  const excludedCredentials = [];

  for (const rawLine of statusRes.stdout.split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue;
    const xy = rawLine.slice(0, 2);
    let filePath = rawLine.slice(3).trim();
    if (filePath.includes(' -> ')) {
      filePath = filePath.split(' -> ').pop().trim();
    }
    if (filePath.startsWith('"') && filePath.endsWith('"')) {
      filePath = filePath.slice(1, -1);
    }
    if (!filePath) continue;

    const credReason = credentialMaterialReason(filePath, cwd);
    if (credReason) {
      excludedCredentials.push({ file: filePath, reason: credReason });
      continue;
    }

    let status = 'modified';
    if (xy === '??' || xy.includes('A')) status = 'added';
    else if (xy.includes('D')) status = 'deleted';
    else if (xy.includes('R')) status = 'renamed';

    entries.push({ file: filePath, xy, status });
    if (entries.length >= maxFiles) break;
  }

  const diffs = [];
  for (const entry of entries) {
    if (entry.xy === '??') {
      const fullPath = path.resolve(cwd, entry.file);
      const { added, removed, hunk } = buildUntrackedHunk(fullPath, maxHunkChars);
      diffs.push({
        file: entry.file,
        added,
        removed,
        status: 'added',
        hunk,
      });
      continue;
    }

    // Prefer combined working-tree vs HEAD diff when HEAD exists, else fall back to unstaged/cached.
    let diffRes = await runProcess('git', ['diff', '--no-color', '-U3', 'HEAD', '--', entry.file], gitOptions);
    if (diffRes.outcome !== RUN_OUTCOME.SUCCESS || !diffRes.stdout.trim()) {
      const cached = await runProcess('git', ['diff', '--no-color', '--cached', '-U3', '--', entry.file], gitOptions);
      if (cached.outcome === RUN_OUTCOME.SUCCESS && cached.stdout.trim()) {
        diffRes = cached;
      } else {
        diffRes = await runProcess('git', ['diff', '--no-color', '-U3', '--', entry.file], gitOptions);
      }
    }

    const hunk = extractUnifiedHunk(diffRes.stdout, maxHunkChars);
    const { added, removed } = countHunkLines(hunk);
    diffs.push({
      file: entry.file,
      added,
      removed,
      status: entry.status,
      hunk,
    });
  }

  return {
    ok: true,
    isGitRepo: true,
    fallback: false,
    repoRoot: cwd,
    branch,
    diffs,
    excludedCredentials,
  };
}

export const REMOTE_GIT_DIFF_PROBE_SCRIPT = [
  'git rev-parse --is-inside-work-tree >/dev/null 2>&1 || { printf "__TEH_NOT_GIT__\n"; exit 0; }',
  'printf "__TEH_BRANCH__\n"',
  'git rev-parse --abbrev-ref HEAD 2>/dev/null || printf "HEAD\n"',
  'printf "__TEH_STATUS__\n"',
  'git status --porcelain=v1 --untracked-files=all 2>/dev/null || true',
  'printf "__TEH_DIFF__\n"',
  'git diff --no-color -U3 HEAD 2>/dev/null || git diff --no-color -U3 2>/dev/null || true',
].join('; ');

function splitUnifiedDiffByFile(rawDiff) {
  const byFile = new Map();
  let currentFile = null;
  let currentLines = [];
  const flush = () => {
    if (currentFile) byFile.set(currentFile, currentLines.join('\n'));
    currentFile = null;
    currentLines = [];
  };
  for (const line of String(rawDiff || '').split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      flush();
      const m = line.match(/^diff --git a\/.+ b\/(.+)$/);
      currentFile = m ? m[1].trim() : null;
      if (currentFile && currentFile.startsWith('"') && currentFile.endsWith('"')) {
        currentFile = currentFile.slice(1, -1);
      }
      currentLines.push(line);
    } else if (currentFile) {
      currentLines.push(line);
    }
  }
  flush();
  return byFile;
}

export function parseRemoteGitDiffProbeOutput(stdout, { maxFiles = 32, maxHunkChars = 16_000 } = {}) {
  const raw = String(stdout || '');
  if (!raw.trim() || raw.includes('__TEH_NOT_GIT__')) {
    return { ok: true, isGitRepo: false, fallback: false, branch: null, diffs: [], excludedCredentials: [] };
  }
  const branchIdx = raw.indexOf('__TEH_BRANCH__');
  const statusIdx = raw.indexOf('__TEH_STATUS__');
  const diffIdx = raw.indexOf('__TEH_DIFF__');
  if (branchIdx < 0 || statusIdx < 0 || diffIdx < 0 || statusIdx <= branchIdx || diffIdx <= statusIdx) {
    return { ok: false, isGitRepo: false, fallback: true, branch: null, diffs: [], excludedCredentials: [] };
  }
  const branchText = raw.slice(branchIdx + '__TEH_BRANCH__'.length, statusIdx).trim();
  const branch = branchText.split(/\r?\n/)[0]?.trim() || 'HEAD';
  const statusText = raw.slice(statusIdx + '__TEH_STATUS__'.length, diffIdx);
  const diffText = raw.slice(diffIdx + '__TEH_DIFF__'.length);
  const diffMap = splitUnifiedDiffByFile(diffText);

  const diffs = [];
  const excludedCredentials = [];
  for (const rawLine of statusText.split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue;
    const xy = rawLine.slice(0, 2);
    let filePath = rawLine.slice(3).trim();
    if (filePath.includes(' -> ')) filePath = filePath.split(' -> ').pop().trim();
    if (filePath.startsWith('"') && filePath.endsWith('"')) filePath = filePath.slice(1, -1);
    if (!filePath) continue;

    const credReason = credentialMaterialReason(filePath, '');
    if (credReason) {
      excludedCredentials.push({ file: filePath, reason: credReason });
      continue;
    }

    let status = 'modified';
    if (xy === '??' || xy.includes('A')) status = 'added';
    else if (xy.includes('D')) status = 'deleted';
    else if (xy.includes('R')) status = 'renamed';

    const rawFileDiff = diffMap.get(filePath) || '';
    const hunk = rawFileDiff
      ? extractUnifiedHunk(rawFileDiff, maxHunkChars)
      : (xy === '??' ? '@@ -0,0 +1,1 @@\n+[untracked file on remote computer]' : '');
    const { added, removed } = countHunkLines(hunk);
    diffs.push({ file: filePath, added, removed, status, hunk });
    if (diffs.length >= maxFiles) break;
  }

  return {
    ok: true,
    isGitRepo: true,
    fallback: false,
    branch,
    diffs,
    excludedCredentials,
  };
}

// ---------------------------------------------------------------------------
// Guarded worktree creation & 4-check safe removal
// ---------------------------------------------------------------------------

export function worktreePathForLead(leadId, repoRoot) {
  if (!LEAD_ID_RE.test(String(leadId || ''))) {
    throw new WorktreeRefusedError('Invalid leadId for worktree path', String(leadId));
  }
  const root = path.resolve(repoRoot);
  const parent = path.dirname(root);
  const repoSlug = path.basename(root).replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 32) || 'repo';
  return path.join(parent, `${WORKTREE_PREFIX}${repoSlug}-${leadId}`);
}

function checkNamespaceAndLocation(target, repoRoot) {
  if (typeof target !== 'string' || !target.trim()) return 'target path is empty';
  const root = path.resolve(repoRoot);
  const parent = path.dirname(root);
  const resolvedTarget = path.resolve(target);

  const candidates = [resolvedTarget];
  try {
    const real = realpathNative(resolvedTarget);
    if (real && path.resolve(real) !== resolvedTarget) {
      candidates.push(path.resolve(real));
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      return 'target real path could not be established';
    }
  }

  let realRoot = root;
  let realParent = parent;
  try {
    realRoot = path.resolve(realpathNative(root));
    realParent = path.dirname(realRoot);
  } catch {
    // Use lexical root/parent if realpath unavailable.
  }

  for (const candidate of candidates) {
    if (candidate === root || candidate === realRoot) {
      return 'target is the repository root';
    }
    const candParent = path.dirname(candidate);
    if (candParent !== parent && candParent !== realParent) {
      return 'target is not an immediate sibling of the repository root';
    }
    const base = path.basename(candidate);
    if (!base.startsWith(WORKTREE_PREFIX) || base.length <= WORKTREE_PREFIX.length) {
      return `target basename does not match owned namespace (${WORKTREE_PREFIX}*)`;
    }
  }
  return null;
}

function readOwnershipMarker(dir) {
  const markerPath = path.join(dir, WORKTREE_MARKER_FILE);
  try {
    const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (err) {
    if (err instanceof SyntaxError || (err && err.code === 'ENOENT')) return null;
    throw new WorktreeIndeterminateError('ownership marker read', markerPath, err);
  }
}

/**
 * 4-check deletion gate:
 *   1. Namespace prefix (`.teharness-wt-*`)
 *   2. Immediate sibling location (never repo root or arbitrary directory)
 *   3. Valid ownership marker with matching `kind`, `ownerToken`, and `repoRoot`
 *   4. Realpath no-escape (rejects symlinks pointing outside sibling namespace)
 */
export function assertReapableWorktree(target, { repoRoot, ownerToken = DEFAULT_OWNER_TOKEN } = {}) {
  const structural = checkNamespaceAndLocation(target, repoRoot);
  if (structural) throw new WorktreeRefusedError(structural, String(target));

  const resolved = path.resolve(target);
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw new WorktreeIndeterminateError('target lstat', resolved, err);
    }
    throw new WorktreeRefusedError('target does not exist', resolved);
  }
  if (stat.isSymbolicLink()) {
    throw new WorktreeRefusedError('target is a symbolic link', resolved);
  }
  if (!stat.isDirectory()) {
    throw new WorktreeRefusedError('target is not a directory', resolved);
  }

  const marker = readOwnershipMarker(resolved);
  if (!marker) throw new WorktreeRefusedError('missing ownership marker', resolved);
  if (marker.kind !== WORKTREE_MARKER_KIND) {
    throw new WorktreeRefusedError('ownership marker has unexpected kind', resolved);
  }
  if (marker.ownerToken !== ownerToken) {
    throw new WorktreeRefusedError('ownership marker token mismatch', resolved);
  }

  let expectedRoot = path.resolve(repoRoot);
  let recordedRoot = path.resolve(String(marker.repoRoot || ''));
  try { expectedRoot = path.resolve(realpathNative(expectedRoot)); } catch {}
  try { recordedRoot = path.resolve(realpathNative(recordedRoot)); } catch {}
  if (expectedRoot !== recordedRoot) {
    throw new WorktreeRefusedError('ownership marker belongs to a different repository', resolved);
  }

  return { path: resolved, marker };
}

export async function createLeadWorktree(leadId, {
  repoRoot,
  ref = 'HEAD',
  branchName = null,
  ownerToken = DEFAULT_OWNER_TOKEN,
  copyFiles = [],
  timeoutMs = 15_000,
} = {}) {
  const probe = await resolveGitRoot(repoRoot, { timeoutMs });
  if (!probe.isGitRepo) {
    throw new WorktreeRefusedError('repoRoot is not a git repository', String(repoRoot));
  }
  const canonicalRoot = probe.repoRoot;
  const target = worktreePathForLead(leadId, canonicalRoot);

  const structural = checkNamespaceAndLocation(target, canonicalRoot);
  if (structural) throw new WorktreeRefusedError(structural, target);

  if (fs.existsSync(target)) {
    throw new WorktreeRefusedError('target worktree directory already exists', target);
  }

  if (!isSafeCommitish(ref)) throw new WorktreeRefusedError('invalid ref', String(ref));
  const gitArgs = ['worktree', 'add'];
  if (branchName) {
    if (!BRANCH_NAME_RE.test(branchName) || branchName.includes('..')) {
      throw new WorktreeRefusedError('invalid branch name', branchName);
    }
    gitArgs.push('-b', branchName, target, ref);
  } else {
    gitArgs.push('--detach', target, ref);
  }

  const res = await runProcess('git', gitArgs, { cwd: canonicalRoot, timeoutMs });
  if (res.outcome !== RUN_OUTCOME.SUCCESS) {
    throw new WorktreeIndeterminateError(
      `git worktree add (${res.stderr.trim() || res.outcome})`,
      target,
      res.error
    );
  }

  const marker = {
    kind: WORKTREE_MARKER_KIND,
    version: 1,
    leadId,
    repoRoot: canonicalRoot,
    ownerToken,
    branch: branchName || 'DETACHED',
    ref,
    createdAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(target, WORKTREE_MARKER_FILE), JSON.stringify(marker, null, 2), { mode: 0o600 });

  const copiedFiles = [];
  const blockedCredentials = [];
  for (const rel of Array.isArray(copyFiles) ? copyFiles : []) {
    const cleanRel = String(rel || '').trim();
    if (!cleanRel) continue;
    const credReason = credentialMaterialReason(cleanRel, canonicalRoot);
    if (credReason) {
      blockedCredentials.push({ file: cleanRel, reason: credReason });
      continue;
    }
    const srcCheck = assertPathInsideWorkspace(cleanRel, canonicalRoot);
    const dstCheck = assertPathInsideWorkspace(cleanRel, target);
    if (fs.existsSync(srcCheck.realPath) && fs.statSync(srcCheck.realPath).isFile()) {
      fs.mkdirSync(path.dirname(dstCheck.realPath), { recursive: true });
      fs.copyFileSync(srcCheck.realPath, dstCheck.realPath);
      copiedFiles.push(cleanRel);
    }
  }

  return {
    ok: true,
    leadId,
    repoRoot: canonicalRoot,
    worktreePath: target,
    branch: branchName || 'DETACHED',
    ref,
    copiedFiles,
    blockedCredentials,
  };
}

export async function removeLeadWorktree(target, {
  repoRoot,
  ownerToken = DEFAULT_OWNER_TOKEN,
  timeoutMs = 15_000,
} = {}) {
  const verified = assertReapableWorktree(target, { repoRoot, ownerToken });
  const canonicalRoot = path.resolve(repoRoot);

  // Remove ownership marker only after git worktree removal or as final step inside verified dir.
  const res = await runProcess('git', ['worktree', 'remove', '--force', verified.path], {
    cwd: canonicalRoot,
    timeoutMs,
  });

  if (fs.existsSync(verified.path)) {
    fs.rmSync(verified.path, { recursive: true, force: true });
    await runProcess('git', ['worktree', 'prune'], { cwd: canonicalRoot, timeoutMs: 5000 });
  }

  return {
    ok: !fs.existsSync(verified.path),
    removedPath: verified.path,
    leadId: verified.marker.leadId || null,
    gitOutcome: res.outcome,
  };
}

// ---------------------------------------------------------------------------
// Real branch & PR staging helper (never auto-pushes remotely)
// ---------------------------------------------------------------------------

export async function stageLeadPr({
  workspace,
  branch = 'main',
  title = '',
  baseBranch = 'main',
  timeoutMs = 5000,
} = {}) {
  if (!isSafeGitBranchName(baseBranch)) throw new WorktreeRefusedError('invalid base branch name', String(baseBranch));
  const ghInfo = detectCliOnPath('gh');
  const probe = await resolveGitRoot(workspace, { timeoutMs });
  if (!probe.isGitRepo) {
    return {
      ok: true,
      mode: 'local-preview',
      isGitRepo: false,
      branch,
      baseBranch,
      title: title || `Changes on ${branch}`,
      url: `local://pr/${branch}`,
      headSha: null,
      aheadCount: 0,
      dirtyCount: 0,
      statSummary: '',
      ghAvailable: ghInfo.installed,
      readyCommand: null,
      stagedAt: new Date().toISOString(),
    };
  }

  const cwd = probe.repoRoot;
  const [branchRes, shaRes, statusRes, statRes, aheadRes] = await Promise.all([
    runProcess('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, timeoutMs }),
    runProcess('git', ['rev-parse', '--short', 'HEAD'], { cwd, timeoutMs }),
    runProcess('git', ['status', '--porcelain=v1'], { cwd, timeoutMs }),
    runProcess('git', ['diff', '--stat'], { cwd, timeoutMs }),
    runProcess('git', ['rev-list', '--count', `${baseBranch}..HEAD`], { cwd, timeoutMs }),
  ]);

  const activeBranch = branchRes.outcome === RUN_OUTCOME.SUCCESS
    ? (branchRes.stdout.trim().split(/\r?\n/)[0] || branch)
    : branch;
  const headSha = shaRes.outcome === RUN_OUTCOME.SUCCESS ? shaRes.stdout.trim() : null;
  const dirtyLines = statusRes.outcome === RUN_OUTCOME.SUCCESS
    ? statusRes.stdout.split(/\r?\n/).filter((l) => l.trim())
    : [];
  const aheadCount = aheadRes.outcome === RUN_OUTCOME.SUCCESS
    ? Number.parseInt(aheadRes.stdout.trim(), 10) || 0
    : 0;
  const statSummary = statRes.outcome === RUN_OUTCOME.SUCCESS ? statRes.stdout.trim() : '';

  return {
    ok: true,
    mode: 'git-staged',
    isGitRepo: true,
    repoRoot: cwd,
    branch: activeBranch,
    baseBranch,
    title: title || `${activeBranch}`,
    url: `local://pr/${activeBranch}`,
    headSha,
    aheadCount,
    dirtyCount: dirtyLines.length,
    statSummary,
    ghAvailable: ghInfo.installed,
    readyCommand: ghInfo.installed
      ? `gh pr create --base ${shellWord(baseBranch)} --head ${shellWord(activeBranch)} --title ${shellWord(title || activeBranch)}`
      : null,
    stagedAt: new Date().toISOString(),
  };
}
