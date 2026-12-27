#!/usr/bin/env node
/**
 * pr-doctor.mjs — Deterministic contributor pre-submission doctor & gate scorecard for TEHarness.
 *
 * Runs locally (`npm run pr:doctor` / `npm run pr:doctor:quick`) and in CI (`.github/workflows/pr-gates.yml`)
 * before a pull request reaches the required final Owner approval gate (`.github/CODEOWNERS`).
 *
 * Usage:
 *   node scripts/pr-doctor.mjs [--quick|--full] [--json|--markdown] [--base <git-ref>]
 *                              [--repo <dir>] [--skip-feature-lock] [--skip-pack] [--skip-tests]
 *                              [--allow-skipped-tests] [--all-files] [--allow-deps]
 *                              [--pr-body <file> | --pr-body-env <VAR>] [--require-quality-pass]
 *                              [--check-review <file>] [--author <name>] [--rubric-packet]
 *                              [--contributor-type <owner|external>] [--pr-event <file>] [--owner-handles <csv>]
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  SHIPPED_CODE_PREFIXES,
  checkCodeQualityGate,
  checkQualityPassGate,
  checkTestExecutionProof,
  classifyContributorGatePolicy,
  generateRubricPacket,
  normRelPath,
  renderRubricScoreboard,
  validateRubricReviewFile,
} from './lib/pr-quality-gates.mjs';
import { checkGuiCompositorPerf } from './lib/gui-compositor-gate.mjs';
import { checkNoAutoFirefox } from './lib/d152-no-auto-firefox-gate.mjs';
import { checkNoVendorOverride } from './lib/no-vendor-override-gate.mjs';
import { checkEsmSymlinkEntrypoints } from './lib/esm-symlink-entrypoint-gate.mjs';
import { checkHygiene } from './lib/d74-d129-hygiene-gate.mjs';
import { checkCatalogParity } from './lib/catalog-parity-gate.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_DIR = path.resolve(SCRIPT_DIR, '..');

const AUDITED_VENDOR_TARBALL = 'server/vendor/connectors/toolsengine-0.2.0-alpha.5.tar.gz';

const FORBIDDEN_EXTENSIONS = new Set([
  '.pyc', '.pyo', '.safetensors', '.gguf', '.t' + 'eq', '.pt', '.pth', '.ckpt', '.onnx',
  '.h5', '.hdf5', '.npz', '.npy', '.pkl', '.pickle', '.pem', '.key',
  '.p12', '.pfx', '.sqlite', '.sqlite3', '.db', '.tgz', '.tar', '.zip',
  '.exe', '.dll', '.so', '.dylib',
]);

const ALLOWED_BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.ico', '.icns', '.gif', '.woff', '.woff2', '.ttf', '.otf',
]);

const FORBIDDEN_PATH_RES = [
  /(?:^|\/)__pycache__(?:\/|$)/,
  /(?:^|\/)\.env(?:\.[^/]+)?$/,
  /(?:^|\/)state\/.+/,
  /^(?!site-preview\/assets\/shots\/)(?:.*\/)?shots\/.+/,
  /(?:^|\/)node_modules\/.+/,
  /(?:^|\/)(?:tegpu_teq_[s]ource\.py|tegpu_v3_[b]oot\.py|llama-[s]erver|glimmer_[s]erver)$/i,
];

export const SENSITIVE_AREA_RULES = Object.freeze([
  { id: 'tui-hero', label: 'Locked TUI Hero & theme surface', re: /^tui\// },
  { id: 'te-orch-boundary', label: 'Thin metadata-only TE Orch client boundary', re: /^server\/lib\/te-orch\// },
  { id: 'network-auth-update', label: 'API client, self-update & auth boundaries', re: /^server\/lib\/(?:api-client|self-update|operator-auth|safety-guard|local-request-guard)\.mjs$/ },
  { id: 'package-manifest', label: 'Package manifest & zero-dependency lock', re: /^package\.json$/ },
  { id: 'workflows', label: 'CI workflows, CODEOWNERS & governance', re: /^\.github\// },
  { id: 'packaging', label: 'Standalone installers & packaging', re: /^packaging\// },
  { id: 'scripts', label: 'Preflight, locks & contributor doctor gates', re: /^scripts\// },
  { id: 'security-legal', label: 'License, security policy & contributor docs', re: /^(?:LICENSE|SECURITY\.md|CONTRIBUTING\.md)$/ },
]);

const ALLOWED_EMAILS = new Set([
  'security@toolsenabled.ai',
  'support@toolsenabled.ai',
  'noreply@toolsenabled.ai',
  'git' + '@github.com',
]);
const ALLOWED_EMAIL_DOMAINS = new Set(['example.com', 'example.org', 'example.net']);
const PLACEHOLDER_USERS = new Set(['user', 'YOU', '...']);

// Bracketed single-char classes prevent this gate script from self-triggering static scans.
const SECRET_RULES = [
  { name: 'private key block', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?[P]RIVATE KEY-----/ },
  { name: 'provider secret key', re: /\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}|teci_(?:live|sk)_[A-Za-z0-9_-]{16,})\b/ },
  { name: 'GitHub token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { name: 'Google API key', re: /\bAIz[a][0-9A-Za-z_-]{30,}\b/ },
  { name: 'AWS access key', re: /\bAKI[A][0-9A-Z]{16}\b/ },
  { name: 'Slack token', re: /\bxo[x][baprs]-[0-9A-Za-z-]{10,}\b/ },
  { name: 'hardcoded Bearer token', re: /Authorization['":\s]+Bearer\s+[A-Za-z0-9._-]{24,}/i },
  { name: 'hardcoded JWT', re: /\bey[J][A-Za-z0-9_-]{8,}\.ey[J][A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/ },
  { name: 'npm access token', re: /\bnp[m]_[A-Za-z0-9]{20,}\b/ },
  { name: 'xAI API key', re: /\bxa[i]-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'npmrc authToken', re: /_auth[T]oken\s*=\s*\S{8,}/i },
];

const BOUNDARY_RULES = [
  { name: 'closed orchestration core path', re: /(?:server\/lib\/)?te-orch\/[c]ore(?:\/|$|\b)/i },
  { name: 'closed enterprise tier reference', re: /\bTE[B]usiness\b/ },
  { name: 'closed mathematical formula marker', re: /(?<![A-Za-z0-9_])(?:gamm[a]|[gmr])\s*\(\s*[x]\s*\)/i },
  { name: 'disallowed public product phrase', re: /\b(?:teci\s+[h]arness|teci[_-]+[h]arness|offload[\s-]+[e]ngine)\b/i },
  { name: 'private llama-replacement engine token', re: /(?:tesolo[-_ ]+(?:v[23]|glimm[e]r)|teqwen[q]uant|teq_[p]reset|h_q4_[0]|glimmer-[e]ngine|csrc_v[3]|\bteq[1]\b)/i },
];

const AI_VENDOR_BRANDING_RE = /\b(?:clau[d]e|anthro[p]ic|open[a]i|chat[g]pt|co[d]ex|gem[i]ni|gr[o]k|copi[l]ot|cur[s]or)\b|noreply@anthro[p]ic\.com/i;
const GENERATED_WITH_LINE_RE = /^\s*(?:\u{1F916}\s*)?Generated\s+with\s+\S/iu;

const LOCAL_PATH_RE = /(?:\/[h]ome\/|\/[U]sers\/|\/[r]oot\/)[A-Za-z0-9._-]+|[A-Za-z]:(?:\\+|\/+)[U]sers(?:\\+|\/+)[A-Za-z0-9._-]+/g;
const PRIVATE_HOST_RE = /\.ts\.net\b|\btail[n]et\b/gi;
// RFC 6598 CGNAT range (/10 private overlay addresses).
const CGNAT_IP_RE = /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/g;

function loadExternalDenylist(env = process.env) {
  const filePath = env?.PR_DOCTOR_DENYLIST_FILE || env?.PREFLIGHT_DENYLIST_FILE || '';
  if (!filePath || !fs.existsSync(filePath)) return [];
  const patterns = [];
  for (const raw of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    try { patterns.push(new RegExp(trimmed, 'i')); } catch {}
  }
  return patterns;
}
const EMAIL_RE = /(?<![A-Za-z0-9._%+-/])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const SHELL_TRUE_RE = /\bshell\s*:\s*true\b/;

const QUICK_GATE_TESTS = [
  'tests/test_pr_doctor.mjs',
  'tests/test_pr_doctor_hard_gates.mjs',
  'tests/test_te_orch_thin_client.mjs',
  'tests/test_cli_update.mjs',
  'tests/test_rebrand_names.mjs',
  'tests/test_release_preflight_audit.mjs',
  'tests/test_tui_theme_lock.mjs',
];

function runCmd(cmd, args, { cwd, env, timeout = 120_000 } = {}) {
  const started = Date.now();
  const res = spawnSync(cmd, args, {
    cwd,
    env,
    encoding: 'utf8',
    shell: false,
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    ok: !res.error && res.status === 0,
    status: res.status ?? (res.error ? 1 : 0),
    stdout: String(res.stdout || ''),
    stderr: String(res.stderr || ''),
    error: res.error ? res.error.message : null,
    durationMs: Date.now() - started,
  };
}

function resolvePosixNpmBin(env = process.env, execPath = process.execPath) {
  if (env?.NPM_BIN && fs.existsSync(env.NPM_BIN)) return env.NPM_BIN;
  const sibling = path.join(path.dirname(execPath), 'npm');
  try {
    if (fs.existsSync(sibling)) {
      fs.accessSync(sibling, fs.constants.X_OK);
      return sibling;
    }
  } catch {}
  for (const dir of String(env?.PATH || '').split(path.delimiter).filter(Boolean)) {
    const cand = path.join(dir, 'npm');
    try {
      if (!fs.existsSync(cand)) continue;
      const real = fs.realpathSync(cand);
      if (real.startsWith('/usr/') || real.startsWith('/opt/')) return cand;
    } catch {}
  }
  if (fs.existsSync('/usr/bin/npm')) return '/usr/bin/npm';
  return 'npm';
}

/**
 * Build a cross-platform argv tuple for invoking npm with `shell: false`.
 * On Windows Node >=20.12 / 22.x (CVE-2024-27980), spawning `npm.cmd` directly with `shell: false`
 * throws EINVAL; invoke via static `cmd.exe /d /s /c npm.cmd ...` instead.
 */
export function buildNpmCommand(npmArgs, { platform = process.platform, env = process.env, execPath = process.execPath } = {}) {
  if (platform === 'win32') {
    return { cmd: 'cmd.exe', args: ['/d', '/s', '/c', 'npm.cmd', ...npmArgs] };
  }
  return { cmd: resolvePosixNpmBin(env, execPath), args: [...npmArgs] };
}

function isGitRepo(repoDir) {
  return fs.existsSync(path.join(repoDir, '.git'));
}

function parseNumstat(output) {
  let added = 0;
  let removed = 0;
  const files = new Set();
  for (const line of String(output || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const addNum = Number(parts[0]);
    const delNum = Number(parts[1]);
    if (Number.isFinite(addNum)) added += addNum;
    if (Number.isFinite(delNum)) removed += delNum;
    const file = normRelPath(parts.slice(2).join('\t'));
    if (file) files.add(file);
  }
  return { added, removed, files };
}

function parseDiffAddedLines(diffText) {
  const byFile = new Map();
  let currentFile = null;
  let currentLine = 0;
  for (const rawLine of String(diffText || '').split(/\r?\n/)) {
    if (rawLine.startsWith('+++ b/')) {
      currentFile = normRelPath(rawLine.slice(6));
      if (!byFile.has(currentFile)) byFile.set(currentFile, []);
      continue;
    }
    if (rawLine.startsWith('+++ /dev/null')) {
      currentFile = null;
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(rawLine);
    if (hunk) {
      currentLine = Number(hunk[1]);
      continue;
    }
    if (!currentFile) continue;
    if (rawLine.startsWith('+') && !rawLine.startsWith('+++')) {
      byFile.get(currentFile).push({ line: currentLine, text: rawLine.slice(1) });
      currentLine += 1;
    } else if (!rawLine.startsWith('-')) {
      currentLine += 1;
    }
  }
  return byFile;
}

/** Collect changed files, added/removed counts, and added lines from git (or directory walk). */
export function collectDiffSummary(repoDir, { baseRef = null, allFiles = false } = {}) {
  const changedSet = new Set();
  const deletedSet = new Set();
  const addedLinesByFile = new Map();
  let linesAdded = 0;
  let linesRemoved = 0;
  let mode = 'git-working';

  if (allFiles || !isGitRepo(repoDir)) {
    mode = 'full-walk';
    const skip = new Set(['.git', 'node_modules']);
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (skip.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) changedSet.add(normRelPath(path.relative(repoDir, full)));
      }
    };
    walk(repoDir);
    return {
      mode,
      baseRef,
      files: [...changedSet].sort(),
      deletedFiles: [],
      linesAdded,
      linesRemoved,
      addedLinesByFile,
    };
  }

  const mergeNumstat = (args) => {
    const res = runCmd('git', args, { cwd: repoDir });
    if (!res.ok) return;
    const ns = parseNumstat(res.stdout);
    linesAdded += ns.added;
    linesRemoved += ns.removed;
    for (const f of ns.files) changedSet.add(f);
  };

  const mergeAdded = (args) => {
    const res = runCmd('git', args, { cwd: repoDir });
    if (!res.ok) return;
    const parsed = parseDiffAddedLines(res.stdout);
    for (const [f, list] of parsed.entries()) {
      const prev = addedLinesByFile.get(f) || [];
      addedLinesByFile.set(f, prev.concat(list));
    }
  };

  const mergeDeleted = (args) => {
    const res = runCmd('git', args, { cwd: repoDir });
    if (!res.ok) return;
    for (const line of res.stdout.split(/\r?\n/)) {
      const f = normRelPath(line.trim());
      if (f) deletedSet.add(f);
    }
  };

  if (baseRef) {
    const safeRef = String(baseRef).trim();
    if (!safeRef || safeRef.startsWith('-')) {
      throw new Error(`Invalid git base ref: ${baseRef}`);
    }
    mode = `git-base:${safeRef}`;
    mergeNumstat(['diff', '--numstat', `${safeRef}...HEAD`, '--']);
    mergeAdded(['diff', '--unified=0', '--no-color', `${safeRef}...HEAD`, '--']);
    mergeDeleted(['diff', '--name-only', '--diff-filter=D', `${safeRef}...HEAD`, '--']);
  }
  // Always include staged + unstaged + untracked changes in local runs.
  mergeNumstat(['diff', '--numstat', '--cached']);
  mergeAdded(['diff', '--unified=0', '--no-color', '--cached']);
  mergeDeleted(['diff', '--name-only', '--diff-filter=D', '--cached']);

  mergeNumstat(['diff', '--numstat']);
  mergeAdded(['diff', '--unified=0', '--no-color']);
  mergeDeleted(['diff', '--name-only', '--diff-filter=D']);

  const untracked = runCmd('git', ['ls-files', '--others', '--exclude-standard'], { cwd: repoDir });
  if (untracked.ok) {
    for (const raw of untracked.stdout.split(/\r?\n/)) {
      const rel = normRelPath(raw.trim());
      if (!rel) continue;
      changedSet.add(rel);
      const full = path.join(repoDir, rel);
      try {
        const buf = fs.readFileSync(full);
        if (!buf.subarray(0, 8192).includes(0)) {
          const textLines = buf.toString('utf8').split(/\r?\n/);
          linesAdded += textLines.length;
          addedLinesByFile.set(rel, textLines.map((text, idx) => ({ line: idx + 1, text })));
        }
      } catch {}
    }
  }

  // Also include tracked-but-ignored forbidden files if explicitly staged/present in diff.
  for (const d of deletedSet) {
    if (!fs.existsSync(path.join(repoDir, d))) changedSet.delete(d);
  }

  return {
    mode,
    baseRef,
    files: [...changedSet].sort(),
    deletedFiles: [...deletedSet].sort(),
    linesAdded,
    linesRemoved,
    addedLinesByFile,
  };
}

/** Identify high-sensitivity paths touched in a diff for explicit Owner review. */
export function classifySensitiveAreas(files) {
  const hits = [];
  for (const rule of SENSITIVE_AREA_RULES) {
    const matched = files.filter((f) => rule.re.test(f));
    if (matched.length > 0) {
      hits.push({ id: rule.id, label: rule.label, files: matched });
    }
  }
  return hits;
}

/** Gate 1: Diff hygiene, binary/.pyc guard, POSIX world-readable check, and zero-dependency check. */
export function checkDiffHygiene(repoDir, diffSummary, { allowDeps = false, platform = process.platform } = {}) {
  const violations = [];
  const files = diffSummary.files || [];
  const sensitiveAreas = classifySensitiveAreas(files);

  for (const rel of files) {
    if (rel === AUDITED_VENDOR_TARBALL) continue;
    const full = path.join(repoDir, rel);
    if (!fs.existsSync(full)) continue;

    for (const pat of FORBIDDEN_PATH_RES) {
      if (pat.test(rel)) {
        violations.push(`${rel}: forbidden runtime/cache/secret path`);
        break;
      }
    }

    const ext = path.extname(rel).toLowerCase();
    if (FORBIDDEN_EXTENSIONS.has(ext)) {
      violations.push(`${rel}: forbidden binary/artifact extension (${ext})`);
      continue;
    }

    let st;
    try {
      st = fs.lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (!st.isFile()) continue;

    if (platform !== 'win32' && (st.mode & 0o004) === 0) {
      violations.push(`${rel}: file is not world-readable (mode ${(st.mode & 0o777).toString(8)})`);
    }

    if (!ALLOWED_BINARY_EXTENSIONS.has(ext)) {
      try {
        const fd = fs.openSync(full, 'r');
        const sample = Buffer.alloc(Math.min(8192, st.size));
        if (sample.length > 0) fs.readSync(fd, sample, 0, sample.length, 0);
        fs.closeSync(fd);
        if (sample.includes(0)) {
          violations.push(`${rel}: unexpected binary file (NUL bytes detected)`);
        }
      } catch {}
    }
  }

  // Zero external runtime dependency guard on package.json (always checked when package.json exists).
  const pkgPath = path.join(repoDir, 'package.json');
  let depFlagged = false;
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
        const deps = pkg[field];
        if (deps && typeof deps === 'object' && Object.keys(deps).length > 0) {
          depFlagged = true;
          if (!allowDeps) {
            violations.push(`package.json: unapproved runtime ${field} (${Object.keys(deps).join(', ')}); zero external runtime deps policy`);
          }
        }
      }
      if (pkg.private === true) {
        violations.push('package.json: private must not be true in the public repository');
      }
    } catch (err) {
      violations.push(`package.json: invalid JSON (${err.message})`);
    }
  }

  return {
    name: 'diff-hygiene',
    ok: violations.length === 0,
    filesChanged: files.length,
    linesAdded: diffSummary.linesAdded || 0,
    linesRemoved: diffSummary.linesRemoved || 0,
    sensitiveAreas,
    depFlagged,
    violations,
  };
}

function checkWorkflowSecurity(rel, content, violations) {
  if (/^\s*pull_request_target\s*:/m.test(content)) {
    violations.push(`${rel}: pull_request_target is forbidden (executes untrusted fork code with elevated privileges)`);
  }
  if (/permissions\s*:\s*write-all/i.test(content)) {
    violations.push(`${rel}: permissions: write-all is forbidden (use minimal contents: read)`);
  }
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const usesMatch = /^\s*-?\s*uses\s*:\s*([^\s#]+)/.exec(line);
    if (usesMatch) {
      const ref = usesMatch[1];
      if (!ref.startsWith('./') && !/@[a-f0-9]{40}$/i.test(ref)) {
        violations.push(`${rel}:${i + 1}: GitHub Action "${ref}" must be pinned to a full 40-char commit SHA`);
      }
    }
    if (/\$\{\{\s*github\.event\.pull_request\.(?:title|body|head\.ref|head\.label)\b/.test(line)
      && !/^\s*[A-Z0-9_]+\s*:/.test(line)) {
      violations.push(`${rel}:${i + 1}: untrusted PR metadata must be passed via env:, never interpolated directly in run:`);
    }
  }
}

/** Gate 2: Static security, secret, public/closed boundary, unsafe shell option, and workflow safety scan. */
export function checkBoundaryAndSecurity(repoDir, diffSummary, { env = process.env } = {}) {
  const violations = [];
  const files = diffSummary.files || [];
  const addedMap = diffSummary.addedLinesByFile || new Map();
  const extraDenylist = loadExternalDenylist(env);

  for (const rel of files) {
    if (rel === AUDITED_VENDOR_TARBALL) continue;
    const ext = path.extname(rel).toLowerCase();
    if (FORBIDDEN_EXTENSIONS.has(ext) || ALLOWED_BINARY_EXTENSIONS.has(ext)) continue;

    const full = path.join(repoDir, rel);
    if (!fs.existsSync(full)) continue;
    let content;
    try {
      const buf = fs.readFileSync(full);
      if (buf.subarray(0, 8192).includes(0)) continue;
      content = buf.toString('utf8');
    } catch {
      continue;
    }

    if (/^\.github\/workflows\/.+\.ya?ml$/i.test(rel)) {
      checkWorkflowSecurity(rel, content, violations);
    }

    const linesToScan = addedMap.has(rel)
      ? addedMap.get(rel)
      : content.split(/\r?\n/).map((text, idx) => ({ line: idx + 1, text }));

    const isShippedCode = SHIPPED_CODE_PREFIXES.some((p) => rel.startsWith(p));
    const isTestFile = rel.startsWith('tests/');

    for (const { line, text } of linesToScan) {
      for (const rule of SECRET_RULES) {
        if (rule.re.test(text)) {
          violations.push(`${rel}:${line}: ${rule.name} detected`);
        }
      }
      for (const rule of BOUNDARY_RULES) {
        if (rule.re.test(text)) {
          violations.push(`${rel}:${line}: ${rule.name} violation`);
        }
      }
      for (const m of text.matchAll(LOCAL_PATH_RE)) {
        const userPart = m[0].split(/[\\/]/).pop();
        if (!PLACEHOLDER_USERS.has(userPart)) {
          violations.push(`${rel}:${line}: local user path leaked ("${m[0]}")`);
        }
      }
      if (!isTestFile) {
        for (const m of text.matchAll(PRIVATE_HOST_RE)) {
          violations.push(`${rel}:${line}: private/Tailscale host reference ("${m[0]}")`);
        }
        for (const m of text.matchAll(CGNAT_IP_RE)) {
          violations.push(`${rel}:${line}: private CGNAT/overlay IP reference ("${m[0]}")`);
        }
      }
      for (const extraRe of extraDenylist) {
        if (extraRe.test(text)) {
          violations.push(`${rel}:${line}: external denylist policy match`);
        }
      }
      for (const m of text.matchAll(EMAIL_RE)) {
        const email = m[0].toLowerCase();
        const domain = email.split('@')[1] || '';
        if (!ALLOWED_EMAILS.has(email) && !ALLOWED_EMAIL_DOMAINS.has(domain)) {
          violations.push(`${rel}:${line}: non-allowlisted email ("${m[0]}")`);
        }
      }
      if (isShippedCode && !isTestFile && SHELL_TRUE_RE.test(text)) {
        violations.push(`${rel}:${line}: unsafe shell option (enabled) is disallowed in shipped code`);
      }
    }
  }

  return {
    name: 'security-boundary',
    ok: violations.length === 0,
    filesScanned: files.length,
    violations,
  };
}

/** Check JS/MJS/CJS syntax via repo check-syntax.mjs or direct `node --check` on changed files. */
export function checkSyntaxGate(repoDir, diffSummary, { nodeBin = process.execPath } = {}) {
  const script = path.join(repoDir, 'scripts', 'check-syntax.mjs');
  if (fs.existsSync(script)) {
    const res = runCmd(nodeBin, [script], { cwd: repoDir, timeout: 120_000 });
    return {
      name: 'check-syntax',
      ok: res.ok,
      durationMs: res.durationMs,
      detail: res.ok ? res.stdout.trim().split(/\r?\n/).slice(-2).join(' | ') : (res.stderr || res.stdout).trim().slice(0, 400),
    };
  }
  const jsFiles = (diffSummary.files || []).filter((f) => /\.(?:mjs|cjs|js)$/.test(f) && fs.existsSync(path.join(repoDir, f)));
  const started = Date.now();
  const bad = [];
  for (const rel of jsFiles) {
    const res = runCmd(nodeBin, ['--check', path.join(repoDir, rel)], { cwd: repoDir, timeout: 15_000 });
    if (!res.ok) bad.push(`${rel}: ${(res.stderr || res.error || 'syntax error').split(/\r?\n/)[0]}`);
  }
  return {
    name: 'check-syntax',
    ok: bad.length === 0,
    durationMs: Date.now() - started,
    detail: bad.length === 0 ? `checked ${jsFiles.length} JS file(s)` : bad.join('; '),
  };
}

/** Gate: Zero AI vendor branding in commit author/committer/body (ToolsEnabled attribution policy). */
export function checkGitAttributionGate(repoDir, { baseRef = '' } = {}) {
  const started = Date.now();
  const ref = baseRef || 'origin/main';
  const verifyBase = runCmd('git', ['-C', repoDir, 'rev-parse', '--verify', ref], { cwd: repoDir, timeout: 10_000 });
  if (!verifyBase.ok) {
    return { name: 'git-attribution', ok: true, skipped: true, durationMs: Date.now() - started, detail: `base ref ${ref} unavailable`, violations: [] };
  }
  const fmt = '%H%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%B%x1e';
  const res = runCmd('git', ['-C', repoDir, 'log', `--format=${fmt}`, `${ref}..HEAD`], { cwd: repoDir, timeout: 20_000 });
  if (!res.ok) {
    return { name: 'git-attribution', ok: true, skipped: true, durationMs: Date.now() - started, detail: 'git log range unavailable', violations: [] };
  }
  const records = res.stdout.split('\x1e').map((r) => r.trim()).filter(Boolean);
  const violations = [];
  for (const rec of records) {
    const [sha, an = '', ae = '', cn = '', ce = '', body = ''] = rec.split('\x1f');
    const shortSha = sha.slice(0, 10);
    if (AI_VENDOR_BRANDING_RE.test(an) || AI_VENDOR_BRANDING_RE.test(ae) || AI_VENDOR_BRANDING_RE.test(cn) || AI_VENDOR_BRANDING_RE.test(ce)) {
      violations.push(`${shortSha}: AI vendor branding in commit author/committer`);
    }
    for (const line of body.split(/\r?\n/)) {
      const s = line.trim();
      if (/^co-authored-by:/i.test(s) && AI_VENDOR_BRANDING_RE.test(s)) {
        violations.push(`${shortSha}: AI vendor branding in Co-Authored-By trailer`);
      } else if (GENERATED_WITH_LINE_RE.test(s)) {
        violations.push(`${shortSha}: forbidden "Generated with" attribution line`);
      }
    }
  }
  return {
    name: 'git-attribution',
    ok: violations.length === 0,
    durationMs: Date.now() - started,
    detail: violations.length === 0 ? `checked ${records.length} commit(s) since ${ref}: zero AI vendor branding` : `${violations.length} commit attribution violation(s)`,
    violations,
  };
}

function checkNpmPackGate(repoDir, { platform = process.platform } = {}) {
  const pkgPath = path.join(repoDir, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    return { name: 'npm-pack', ok: true, skipped: true, durationMs: 0, detail: 'no package.json' };
  }
  const packEnv = {
    ...process.env,
    npm_config_offline: 'true',
    npm_config_update_notifier: 'false',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
  };
  const npmCmd = buildNpmCommand(['pack', '--dry-run', '--json', '--offline'], { platform });
  const res = runCmd(npmCmd.cmd, npmCmd.args, { cwd: repoDir, env: packEnv, timeout: 120_000 });
  if (!res.ok) {
    return {
      name: 'npm-pack',
      ok: false,
      durationMs: res.durationMs,
      detail: (res.stderr || res.stdout || res.error || 'npm pack failed').trim().slice(0, 400),
    };
  }
  let packed;
  try {
    const parsed = JSON.parse(res.stdout);
    packed = Array.isArray(parsed) ? parsed[0] : parsed;
  } catch {
    return { name: 'npm-pack', ok: true, durationMs: res.durationMs, detail: 'npm pack --dry-run OK' };
  }
  const files = Array.isArray(packed?.files) ? packed.files : [];
  const bad = [];
  for (const entry of files) {
    const rel = normRelPath(entry?.path || '');
    if (!rel || rel === AUDITED_VENDOR_TARBALL) continue;
    const ext = path.extname(rel).toLowerCase();
    if (FORBIDDEN_EXTENSIONS.has(ext) || FORBIDDEN_PATH_RES.some((r) => r.test(rel))) {
      bad.push(rel);
    }
  }
  return {
    name: 'npm-pack',
    ok: bad.length === 0,
    durationMs: res.durationMs,
    detail: bad.length === 0
      ? `clean (${files.length} files)`
      : `forbidden files in npm pack: ${bad.slice(0, 5).join(', ')}`,
  };
}

function selectQuickTests(repoDir, diffSummary) {
  const chosen = new Set();
  for (const rel of QUICK_GATE_TESTS) {
    if (fs.existsSync(path.join(repoDir, rel))) chosen.add(rel);
  }
  for (const rel of diffSummary.files || []) {
    if (/^tests\/test_[^/]+\.mjs$/.test(rel) && fs.existsSync(path.join(repoDir, rel))) {
      chosen.add(rel);
    }
  }
  return [...chosen].sort();
}

/** Run the complete PR Doctor gate pipeline and return a structured scorecard. */
export function runPrDoctor({
  repoDir = DEFAULT_REPO_DIR,
  baseRef = null,
  quick = false,
  allFiles = false,
  allowDeps = false,
  skipFeatureLock = false,
  skipPack = false,
  skipTests = false,
  allowSkippedTests = false,
  prBodyFile = null,
  prBodyText = null,
  requireQualityPass = false,
  reviewFile = null,
  authorIdentity = '',
  contributorType = '',
  prEventFile = null,
  prEvent = null,
  ownerHandles = [],
  platform = process.platform,
  nodeBin = process.execPath,
} = {}) {
  const startedAll = Date.now();
  const absRepo = path.resolve(repoDir);
  const diffSummary = collectDiffSummary(absRepo, { baseRef, allFiles });
  const gates = [];

  // 1. Diff hygiene & blast-radius
  const hygiene = checkDiffHygiene(absRepo, diffSummary, { allowDeps, platform });
  gates.push({
    name: hygiene.name,
    ok: hygiene.ok,
    durationMs: 0,
    detail: hygiene.ok
      ? `${hygiene.filesChanged} file(s), +${hygiene.linesAdded}/-${hygiene.linesRemoved}`
      : hygiene.violations.slice(0, 5).join('; '),
    violations: hygiene.violations,
  });

  // 2. Security, secrets & public/closed boundary
  const sec = checkBoundaryAndSecurity(absRepo, diffSummary);
  gates.push({
    name: sec.name,
    ok: sec.ok,
    durationMs: 0,
    detail: sec.ok ? `0 violations across ${sec.filesScanned} file(s)` : sec.violations.slice(0, 5).join('; '),
    violations: sec.violations,
  });

  // 2b. Code quality, cross-platform Windows/POSIX hazards & anti-regression hard gate
  const codeQuality = checkCodeQualityGate(absRepo, diffSummary);
  gates.push({
    name: codeQuality.name,
    ok: codeQuality.ok,
    durationMs: 0,
    detail: codeQuality.ok
      ? `0 violations across ${codeQuality.filesScanned} code file(s)${codeQuality.warnings.length ? ` (${codeQuality.warnings.length} warning(s))` : ''}`
      : codeQuality.violations.slice(0, 5).join('; '),
    violations: codeQuality.violations,
    warnings: codeQuality.warnings,
  });

  // 3. Syntax check
  gates.push(checkSyntaxGate(absRepo, diffSummary, { nodeBin }));

  // 3b. Generic GUI compositor / typing performance gate
  const compStart = Date.now();
  const comp = checkGuiCompositorPerf(absRepo);
  gates.push({
    name: 'gui-compositor-perf',
    ok: comp.ok,
    durationMs: Date.now() - compStart,
    detail: comp.ok ? `checked ${comp.scannedFiles} web asset(s)` : comp.violations.slice(0, 6).join('; '),
    violations: comp.violations,
  });

  // 3c. Generic deterministic hardening gates
  for (const runGate of [checkNoAutoFirefox, checkNoVendorOverride, checkEsmSymlinkEntrypoints, checkHygiene, checkCatalogParity]) {
    const gStart = Date.now();
    const res = runGate(absRepo);
    gates.push({
      name: res.name,
      ok: res.ok,
      durationMs: Date.now() - gStart,
      detail: res.ok ? `0 violations across ${res.scannedFiles} file(s)` : res.violations.slice(0, 6).join('; '),
      violations: res.violations,
    });
  }

  const sandboxEnv = {
    ...process.env,
    TEHARNESS_NO_LIVE_BRIDGE: '1',
    TEHARNESS_DISABLE_REMOTE_PROBES: '1',
    TECI_API_URL: 'http://127.0.0.1:9',
    TECI_LOCAL_URL: 'http://127.0.0.1:9',
  };
  delete sandboxEnv.NODE_TEST_CONTEXT;

  // 4. Hero lock
  const heroScript = path.join(absRepo, 'scripts', 'hero-lock.mjs');
  if (fs.existsSync(heroScript)) {
    const res = runCmd(nodeBin, [heroScript, '--check'], { cwd: absRepo, env: sandboxEnv, timeout: 60_000 });
    gates.push({
      name: 'hero-lock',
      ok: res.ok,
      durationMs: res.durationMs,
      detail: (res.ok ? res.stdout : (res.stderr || res.stdout)).trim().split(/\r?\n/).pop() || '',
    });
  }

  // 5. Rebrand naming check
  const rebrandScript = path.join(absRepo, 'scripts', 'rebrand.mjs');
  if (fs.existsSync(rebrandScript)) {
    const res = runCmd(nodeBin, [rebrandScript, '--check'], { cwd: absRepo, env: sandboxEnv, timeout: 60_000 });
    gates.push({
      name: 'rebrand',
      ok: res.ok,
      durationMs: res.durationMs,
      detail: (res.ok ? res.stdout : (res.stderr || res.stdout)).trim().split(/\r?\n/).pop() || '',
    });
  }

  // 6. Feature lock
  const featureScript = path.join(absRepo, 'scripts', 'feature-lock.mjs');
  if (fs.existsSync(featureScript)) {
    if (skipFeatureLock) {
      gates.push({ name: 'feature-lock', ok: true, skipped: true, durationMs: 0, detail: 'skipped by flag' });
    } else {
      const res = runCmd(nodeBin, [featureScript], { cwd: absRepo, env: sandboxEnv, timeout: 120_000 });
      gates.push({
        name: 'feature-lock',
        ok: res.ok,
        durationMs: res.durationMs,
        detail: (res.ok ? res.stdout : (res.stderr || res.stdout)).trim().split(/\r?\n/).slice(-2).join(' | '),
      });
    }
  }

  // 6b. Commit attribution (zero AI vendor branding)
  gates.push(checkGitAttributionGate(absRepo, { baseRef: diffSummary.baseRef || baseRef }));

  // 7. npm pack cleanliness
  if (skipPack) {
    gates.push({ name: 'npm-pack', ok: true, skipped: true, durationMs: 0, detail: 'skipped by flag' });
  } else {
    gates.push(checkNpmPackGate(absRepo, { platform }));
  }

  // 8. Test suite (with deterministic test execution proof)
  if (skipTests) {
    gates.push({ name: 'tests', ok: true, skipped: true, durationMs: 0, detail: 'skipped by flag' });
  } else if (quick) {
    const quickFiles = selectQuickTests(absRepo, diffSummary);
    if (quickFiles.length === 0) {
      gates.push({ name: 'tests', ok: true, skipped: true, durationMs: 0, detail: 'no quick test suites found' });
    } else {
      const changedTestFiles = (diffSummary.files || [])
        .map(normRelPath)
        .filter((f) => /^tests\/test_[^/]+\.mjs$/.test(f) && fs.existsSync(path.join(absRepo, f)));
      const baselineOnly = quickFiles.filter((f) => !changedTestFiles.includes(f));
      const violations = [];
      const details = [];
      let totalDuration = 0;
      let allRunOk = true;

      if (changedTestFiles.length > 0) {
        const resChanged = runCmd(nodeBin, ['--test', '--test-reporter=tap', ...changedTestFiles], { cwd: absRepo, env: sandboxEnv, timeout: 180_000 });
        totalDuration += resChanged.durationMs;
        const outChanged = resChanged.stdout + '\n' + resChanged.stderr;
        const proofChanged = checkTestExecutionProof(outChanged, {
          allowSkipped: allowSkippedTests,
          enforceZeroSkipped: true,
        });
        if (!resChanged.ok || !proofChanged.ok) {
          allRunOk = false;
          const failLines = outChanged.split(/\r?\n/).filter((l) => /^\s*not ok \d+ - /.test(l)).map((l) => l.trim()).slice(0, 5);
          violations.push(...proofChanged.violations, ...failLines.map((l) => `changed: ${l}`));
        }
        const sLine = outChanged.split(/\r?\n/).filter((l) => /^# (?:tests|pass|fail|skipped|todo)\b/.test(l)).join(', ');
        details.push(`changed ${changedTestFiles.length} suite(s) (${sLine || (resChanged.ok ? 'PASS' : 'FAIL')})`);
      }

      if (baselineOnly.length > 0) {
        const resBase = runCmd(nodeBin, ['--test', '--test-reporter=tap', ...baselineOnly], { cwd: absRepo, env: sandboxEnv, timeout: 180_000 });
        totalDuration += resBase.durationMs;
        const outBase = resBase.stdout + '\n' + resBase.stderr;
        const proofBase = checkTestExecutionProof(outBase, {
          allowSkipped: true,
          enforceZeroSkipped: false,
        });
        if (!resBase.ok || !proofBase.ok) {
          allRunOk = false;
          const failLines = outBase.split(/\r?\n/).filter((l) => /^\s*not ok \d+ - /.test(l)).map((l) => l.trim()).slice(0, 5);
          violations.push(...proofBase.violations, ...failLines.map((l) => `baseline: ${l}`));
        }
        const sLine = outBase.split(/\r?\n/).filter((l) => /^# (?:tests|pass|fail|skipped|todo)\b/.test(l)).join(', ');
        details.push(`baseline ${baselineOnly.length} suite(s) (${sLine || (resBase.ok ? 'PASS' : 'FAIL')})`);
      }

      gates.push({
        name: 'tests',
        ok: allRunOk,
        durationMs: totalDuration,
        detail: details.join(' | '),
        violations,
      });
    }
  } else {
    const npmTestCmd = buildNpmCommand(['test'], { platform });
    const res = runCmd(npmTestCmd.cmd, npmTestCmd.args, { cwd: absRepo, env: sandboxEnv, timeout: 600_000 });
    const combinedOut = res.stdout + '\n' + res.stderr;
    const proof = checkTestExecutionProof(combinedOut, {
      allowSkipped: true,
      enforceZeroSkipped: false,
    });
    const testsOk = res.ok && proof.ok;
    gates.push({
      name: 'tests',
      ok: testsOk,
      durationMs: res.durationMs,
      detail: testsOk
        ? combinedOut.trim().split(/\r?\n/).slice(-3).join(' | ').slice(0, 400)
        : (proof.violations.length > 0 ? proof.violations.join('; ') : combinedOut.trim().split(/\r?\n/).slice(-3).join(' | ').slice(0, 400)),
      violations: proof.violations,
    });
  }

  // 9. Optional PR Quality pass (Q1-Q5) gate when PR body is supplied or required
  let resolvedPrBody = prBodyText;
  let prBodyReadError = null;
  if (resolvedPrBody === null && prBodyFile) {
    try {
      const st = fs.statSync(prBodyFile);
      if (!st.isFile()) {
        prBodyReadError = `PR body path is not a regular file: ${prBodyFile}`;
      } else {
        resolvedPrBody = fs.readFileSync(prBodyFile, 'utf8');
      }
    } catch {
      prBodyReadError = `PR body file not found: ${prBodyFile}`;
    }
  }
  if (prBodyReadError) {
    gates.push({
      name: 'quality-pass',
      ok: false,
      durationMs: 0,
      detail: prBodyReadError,
      violations: [prBodyReadError],
    });
  } else if (resolvedPrBody !== null || requireQualityPass) {
    const qp = checkQualityPassGate(resolvedPrBody || '', diffSummary, codeQuality);
    gates.push({
      name: qp.name,
      ok: qp.ok,
      durationMs: 0,
      detail: qp.ok ? `Q1-Q5 complete (${qp.checkedCount || 5}/5 verified)` : qp.violations.slice(0, 5).join('; '),
      violations: qp.violations,
    });
  }

  // 10. Optional independent 10-rubric adversarial review gate (--check-review)
  let rubricScoreboard = null;
  if (reviewFile) {
    const rev = validateRubricReviewFile(reviewFile, { authorIdentity });
    rubricScoreboard = rev.summary ? renderRubricScoreboard(rev.summary) : null;
    gates.push({
      name: rev.name,
      ok: rev.ok,
      durationMs: 0,
      detail: rev.ok
        ? `${rev.approvedCount}/${rev.totalRequired} rubrics green (${rev.summary?.reviewer || 'independent'})`
        : rev.violations.slice(0, 5).join('; '),
      violations: rev.violations,
    });
  }

  const failedGates = gates.filter((g) => !g.ok).map((g) => g.name);
  const ready = failedGates.length === 0;
  const envOwners = String(process.env.PR_DOCTOR_OWNER_HANDLES || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const contributorPolicy = classifyContributorGatePolicy({
    contributorType,
    prEventFile,
    prEvent,
    repoDir: absRepo,
    baseRef,
    diffFiles: diffSummary.files,
    ownerHandles: [...ownerHandles, ...envOwners],
    gatesOk: ready,
  });

  return {
    schema: 'teharness.pr-doctor.v1',
    ok: ready,
    READY_FOR_OWNER_GATE: ready,
    contributorPolicy,
    repoDir: absRepo,
    diffMode: diffSummary.mode,
    blastRadius: {
      filesChanged: hygiene.filesChanged,
      linesAdded: hygiene.linesAdded,
      linesRemoved: hygiene.linesRemoved,
      sensitiveAreas: hygiene.sensitiveAreas,
    },
    gates,
    failedGates,
    rubricScoreboard,
    totalDurationMs: Date.now() - startedAll,
  };
}

export function formatScorecard(report, { format = 'text' } = {}) {
  if (format === 'json') return JSON.stringify(report, null, 2);

  if (format === 'markdown') {
    const policy = report.contributorPolicy;
    const policyLine = policy
      ? `- **Approval Policy:** \`${policy.approvalPolicy}\` (contributor: \`${policy.contributorType}\`, auto-approve eligible: \`${policy.autoApproveEligible}\`) — ${policy.reason}`
      : null;
    const lines = [
      '## TEHarness PR Doctor Scorecard',
      '',
      `- **Verdict:** \`READY_FOR_OWNER_GATE: ${report.READY_FOR_OWNER_GATE}\``,
      ...(policyLine ? [policyLine] : []),
      `- **Blast Radius:** ${report.blastRadius.filesChanged} file(s) changed (+${report.blastRadius.linesAdded} / -${report.blastRadius.linesRemoved})`,
      `- **Sensitive Areas:** ${report.blastRadius.sensitiveAreas.length > 0 ? report.blastRadius.sensitiveAreas.map((s) => `\`${s.id}\` (${s.files.length})`).join(', ') : 'none'}`,
      '',
      '| Gate | Status | Duration | Details |',
      '| :--- | :---: | ---: | :--- |',
    ];
    for (const g of report.gates) {
      const status = g.skipped ? 'SKIP' : (g.ok ? 'PASS' : 'FAIL');
      const detail = String(g.detail || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
      lines.push(`| \`${g.name}\` | **${status}** | ${g.durationMs || 0} ms | ${detail} |`);
    }
    const allViolations = report.gates.flatMap((g) => (g.violations || []).map((v) => `- [${g.name}] ${v}`));
    if (allViolations.length > 0) {
      lines.push('', '### Violations', '', ...allViolations);
    }
    if (report.rubricScoreboard) {
      lines.push('', report.rubricScoreboard);
    }
    return lines.join('\n');
  }

  const out = [
    'TEHarness PR Doctor Scorecard',
    `Blast radius: ${report.blastRadius.filesChanged} file(s), +${report.blastRadius.linesAdded}/-${report.blastRadius.linesRemoved} (${report.diffMode})`,
  ];
  if (report.blastRadius.sensitiveAreas.length > 0) {
    out.push(`Sensitive areas requiring Owner review: ${report.blastRadius.sensitiveAreas.map((s) => `${s.id} [${s.files.join(', ')}]`).join('; ')}`);
  }
  for (const g of report.gates) {
    const tag = g.skipped ? 'SKIP' : (g.ok ? 'PASS' : 'FAIL');
    out.push(`  [${tag}] ${g.name} (${g.durationMs || 0}ms): ${g.detail || ''}`);
    if (Array.isArray(g.violations) && g.violations.length > 0) {
      for (const v of g.violations) out.push(`         - ${v}`);
    }
  }
  if (report.rubricScoreboard) {
    out.push('', report.rubricScoreboard);
  }
  if (report.contributorPolicy) {
    out.push(`APPROVAL_POLICY: ${report.contributorPolicy.approvalPolicy} (contributor=${report.contributorPolicy.contributorType}, autoApproveEligible=${report.contributorPolicy.autoApproveEligible})`);
  }
  out.push(`READY_FOR_OWNER_GATE: ${report.READY_FOR_OWNER_GATE}`);
  return out.join('\n');
}

function parseCliArgs(argv) {
  const opts = {
    repoDir: DEFAULT_REPO_DIR,
    baseRef: null,
    quick: false,
    allFiles: false,
    allowDeps: false,
    skipFeatureLock: false,
    skipPack: false,
    skipTests: false,
    allowSkippedTests: false,
    prBodyFile: null,
    prBodyText: null,
    requireQualityPass: false,
    reviewFile: null,
    authorIdentity: '',
    contributorType: '',
    prEventFile: null,
    ownerHandles: [],
    rubricPacket: false,
    format: 'text',
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--quick') opts.quick = true;
    else if (arg === '--full') opts.quick = false;
    else if (arg === '--json') opts.format = 'json';
    else if (arg === '--markdown' || arg === '--md') opts.format = 'markdown';
    else if (arg === '--all-files') opts.allFiles = true;
    else if (arg === '--allow-deps') opts.allowDeps = true;
    else if (arg === '--skip-feature-lock') opts.skipFeatureLock = true;
    else if (arg === '--skip-pack') opts.skipPack = true;
    else if (arg === '--skip-tests') opts.skipTests = true;
    else if (arg === '--allow-skipped-tests') opts.allowSkippedTests = true;
    else if (arg === '--require-quality-pass') opts.requireQualityPass = true;
    else if (arg === '--rubric-packet') opts.rubricPacket = true;
    else if (
      arg === '--pr-body'
      || arg === '--pr-body-env'
      || arg === '--check-review'
      || arg === '--author'
      || arg === '--contributor-type'
      || arg === '--pr-event'
      || arg === '--owner-handles'
      || arg === '--base'
      || arg === '--repo'
    ) {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
        throw new Error(`Missing value for option: ${arg}`);
      }
      const val = argv[++i];
      if (arg === '--pr-body') opts.prBodyFile = val;
      else if (arg === '--pr-body-env') opts.prBodyText = String(process.env[val] ?? '');
      else if (arg === '--check-review') opts.reviewFile = val;
      else if (arg === '--author') opts.authorIdentity = val;
      else if (arg === '--contributor-type') {
        const norm = val.trim().toLowerCase();
        if (norm !== 'owner' && norm !== 'external') {
          throw new Error(`Invalid --contributor-type: ${val} (must be owner or external)`);
        }
        opts.contributorType = norm;
      }
      else if (arg === '--pr-event') opts.prEventFile = val;
      else if (arg === '--owner-handles') {
        opts.ownerHandles.push(...val.split(',').map((s) => s.trim()).filter(Boolean));
      }
      else if (arg === '--base') opts.baseRef = val;
      else if (arg === '--repo') opts.repoDir = val;
    }
    else throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

const isMain = process.argv[1] && (() => {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)); }
})();
if (isMain) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      console.log([
        'Usage: node scripts/pr-doctor.mjs [options]',
        '  --quick              Run targeted gate tests + changed test suites',
        '  --full               Run full npm test suite (default)',
        '  --base <ref>         Compare diff against git base ref (e.g. origin/main)',
        '  --repo <dir>         Target repository directory',
        '  --all-files          Scan every non-ignored file instead of diff only',
        '  --json               Output machine-readable JSON scorecard',
        '  --markdown           Output PR-ready Markdown scorecard table',
        '  --skip-feature-lock  Skip feature-lock runtime check',
        '  --skip-pack          Skip npm pack --dry-run check',
        '  --skip-tests         Skip test execution (static/lock gates only)',
        '  --allow-skipped-tests Allow documented skipped tests in changed suites',
        '  --pr-body <file>     Validate Quality pass (Q1-Q5) block from PR body file',
        '  --pr-body-env <VAR>  Validate Quality pass (Q1-Q5) from env var (fails closed if empty)',
        '  --require-quality-pass Fail if Quality pass block is missing',
        '  --check-review <f>   Validate independent 10-rubric adversarial review JSON',
        '  --author <name>      Author identity to enforce non-author reviewer separation',
        '  --contributor-type <t> Explicitly mark contributor type: owner or external (default external)',
        '  --pr-event <file>    GitHub Actions pull_request event JSON for Owner-vs-External policy',
        '  --owner-handles <csv> Additional owner GitHub handles (or PR_DOCTOR_OWNER_HANDLES env; base-ref CODEOWNERS only)',
        '  --rubric-packet      Emit independent adversarial 10-rubric review packet',
      ].join('\n'));
      process.exit(0);
    }
    if (opts.rubricPacket) {
      const absRepo = path.resolve(opts.repoDir);
      const diffSummary = collectDiffSummary(absRepo, { baseRef: opts.baseRef, allFiles: opts.allFiles });
      const cq = checkCodeQualityGate(absRepo, diffSummary);
      console.log(generateRubricPacket(diffSummary, cq));
      process.exit(0);
    }
    const report = runPrDoctor(opts);
    console.log(formatScorecard(report, { format: opts.format }));
    process.exit(report.READY_FOR_OWNER_GATE ? 0 : 1);
  } catch (err) {
    console.error(`[pr-doctor] ${err.message}`);
    process.exit(1);
  }
}
