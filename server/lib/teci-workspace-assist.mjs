/**
 * teci-workspace-assist.mjs — Local-workspace safe context packaging & pre-turn digestion
 * for Opt-In TECI API ($0 zero-GPU ContextChunkRetrieverV32 + grounded diff/log/traceback digest).
 *
 * Strictly safe & read-only:
 *   - Never reads secret/credential/env/key/vault files or binary files.
 *   - Scrubs all secrets via scrubSecrets() before anything leaves the machine.
 *   - Never modifies workspace files (strictly read-only).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { detectStrictSecretOrAuthRisk } from './fx-contract.mjs';
import { isPathInsideWorkspace, scrubSecrets } from './safety-guard.mjs';

const SKIP_DIRS = new Set([
  '.git', 'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build',
  'coverage', '.next', '.cache', 'releases', 'state', 'vault', 'vendor', 'shots',
  'backups', 'tmp', '.tmp',
]);

const ALLOWED_EXTS = new Set([
  '.mjs', '.js', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.pyi', '.rs', '.go',
  '.java', '.cs', '.cpp', '.cc', '.c', '.h', '.hpp', '.kt', '.swift', '.rb', '.php',
  '.sql', '.json', '.toml', '.yaml', '.yml', '.sh', '.css', '.html', '.md',
  '.ini', '.conf', '.service', '.timer', '.socket', '.tf', '.hcl', '.graphql', '.gql', '.proto',
  '.vue', '.svelte', '.xml', '.ndjson', '.jsonl',
]);

const ALLOWED_BASENAMES = new Set([
  'dockerfile', 'containerfile', 'makefile',
  'docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml',
]);

const CONFIG_SENSITIVE_EXTS = new Set([
  '.yaml', '.yml', '.toml', '.json', '.ndjson', '.jsonl', '.ini', '.conf', '.service', '.timer', '.socket',
  '.sql', '.tf', '.hcl', '.xml', '.dockerfile', '.graphql', '.gql',
]);

function isConfigSensitiveRelPath(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/').toLowerCase();
  const base = path.basename(norm);
  if (ALLOWED_BASENAMES.has(base)) return true;
  return CONFIG_SENSITIVE_EXTS.has(path.extname(norm));
}

const SECRET_NAME_RE = /(?:^|[._/-])(?:env|secret|secrets|token|tokens|apikey|api_key|key|keys|cred|creds|credential|credentials|password|passwd|oauth|vault|telogins)(?:[._/-]|$)|\.(?:pem|p12|pfx|crt|cer|der|jks|sqlite|db|lock)$/i;

const QUERY_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'have',
  'check', 'fix', 'help', 'what', 'when', 'where', 'which', 'about', 'please', 'make',
  'can', 'you', 'why', 'how', 'are', 'was', 'were', 'been', 'just', 'also', 'more',
]);

export function isSafeWorkspaceRelPath(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/').trim();
  if (!norm || norm.startsWith('/') || norm.includes('..') || norm.includes('\0')) return false;
  if (/^[A-Za-z]:/.test(norm)) return false; // another Windows drive is never inside the folder
  if (SECRET_NAME_RE.test(norm)) return false;
  const base = path.basename(norm).toLowerCase();
  if (ALLOWED_BASENAMES.has(base)) return true;
  const ext = path.extname(norm).toLowerCase();
  return ALLOWED_EXTS.has(ext);
}

function extractQueryTerms(query) {
  const raw = String(query || '').toLowerCase();
  const matches = raw.match(/[a-z0-9][a-z0-9._/-]{2,64}/g) || [];
  const terms = [];
  const seen = new Set();
  for (const m of matches) {
    const clean = m.replace(/^[./-]+|[./-]+$/g, '');
    if (clean.length < 3 || QUERY_STOPWORDS.has(clean) || seen.has(clean)) continue;
    seen.add(clean);
    terms.push(clean);
    if (terms.length >= 24) break;
  }
  return terms;
}

function scoreNameAgainstTerms(relPath, terms) {
  if (!terms.length) return 0;
  const low = relPath.toLowerCase();
  const base = path.basename(low);
  let score = 0;
  for (const t of terms) {
    if (base === t || low.endsWith(`/${t}`)) score += 20;
    else if (base.includes(t)) score += 10;
    else if (low.includes(t)) score += 5;
  }
  return score;
}

function smartSliceFileContent(cleanText, maxFileBytes, terms) {
  if (Buffer.byteLength(cleanText, 'utf8') <= maxFileBytes) return cleanText;
  const maxChars = Math.max(2048, Math.floor(maxFileBytes * 0.95));
  if (cleanText.length <= maxChars) return cleanText;
  if (!terms.length) return cleanText.slice(0, maxChars);

  const lines = cleanText.split('\n');
  const headChars = Math.min(3500, Math.floor(maxChars * 0.2));
  const hitScores = [];
  for (let i = 0; i < lines.length; i += 1) {
    const low = lines[i].toLowerCase();
    let s = 0;
    for (const t of terms) {
      if (low.includes(t)) s += 1;
    }
    if (s > 0) hitScores.push({ line: i, score: s });
  }
  if (!hitScores.length) return cleanText.slice(0, maxChars);
  hitScores.sort((a, b) => b.score - a.score || a.line - b.line);
  const topLine = hitScores[0].line;
  const head = cleanText.slice(0, headChars);
  const remainChars = Math.max(1500, maxChars - head.length - 80);
  const radius = 80;
  const startLine = Math.max(0, topLine - radius);
  const endLine = Math.min(lines.length, topLine + radius * 2);
  let excerpt = lines.slice(startLine, endLine).join('\n');
  if (excerpt.length > remainChars) excerpt = excerpt.slice(0, remainChars);
  return `${head}\n/* ... localized around L${startLine + 1}-L${endLine} ... */\n${excerpt}`;
}

export function collectSafeWorkspaceFiles(
  cwd,
  { maxFiles = 32, maxFileBytes = 24_000, maxTotalBytes = 100_000, maxDepth = 4, query = '' } = {},
) {
  const root = path.resolve(String(cwd || ''));
  if (!root || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    return { files: {}, scannedFiles: 0, totalBytes: 0 };
  }
  const terms = extractQueryTerms(query);
  const candidates = [];
  const seenFull = new Set();
  const MAX_DISK_FILE_BYTES = 512_000;
  const MAX_CANDIDATES = Math.max(maxFiles * 6, 160);

  const addFileCandidate = (full) => {
    if (seenFull.has(full)) return;
    const rel = path.relative(root, full).replace(/\\/g, '/');
    if (!isSafeWorkspaceRelPath(rel)) return;
    // Resolve links: a file reached through a symlink that leaves the folder is not workspace evidence.
    if (!isPathInsideWorkspace(full, root)) return;
    let st;
    try { st = fs.statSync(full); } catch { return; }
    if (!st.isFile() || st.size <= 0 || st.size > MAX_DISK_FILE_BYTES) return;
    seenFull.add(full);
    candidates.push({
      rel,
      full,
      mtimeMs: st.mtimeMs,
      size: st.size,
      termScore: scoreNameAgainstTerms(rel, terms),
    });
  };

  // Pass 0: directly resolve any explicit relative/absolute paths mentioned inside query under root
  for (const m of String(query || '').match(/(?:\/[\w./-]+|[\w.-]+\/[\w./-]+)/g) || []) {
    const resolved = path.isAbsolute(m) ? path.resolve(m) : path.resolve(root, m);
    const rel = path.relative(root, resolved).replace(/\\/g, '/');
    if (!rel || rel.startsWith('..')) continue;
    try {
      const st = fs.statSync(resolved);
      if (st.isFile()) addFileCandidate(resolved);
    } catch { /* ignore nonexistent hints */ }
  }

  const walk = (dir, depth) => {
    if (depth > maxDepth || candidates.length >= MAX_CANDIDATES) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }

    const subdirs = [];
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const name = ent.name;
      if (ent.isDirectory()) {
        if (name.startsWith('.') || SKIP_DIRS.has(name)) continue;
        const fullDir = path.join(dir, name);
        const relDir = path.relative(root, fullDir).replace(/\\/g, '/');
        let mtimeMs = 0;
        try { mtimeMs = fs.statSync(fullDir).mtimeMs; } catch { /* ignore */ }
        subdirs.push({ fullDir, relDir, mtimeMs, termScore: scoreNameAgainstTerms(relDir, terms) });
      } else if (ent.isFile()) {
        addFileCandidate(path.join(dir, name));
      }
    }
    // Prioritize query-matching directories first, then most recently active directories!
    subdirs.sort((a, b) => (b.termScore - a.termScore) || (b.mtimeMs - a.mtimeMs));
    const dirCap = depth === 0 ? 12 : 8;
    for (const sd of subdirs.slice(0, dirCap)) {
      if (candidates.length >= MAX_CANDIDATES) break;
      walk(sd.fullDir, depth + 1);
    }
  };
  walk(root, 0);

  // Rank candidates: query path/filename match first, then recency
  candidates.sort((a, b) => (b.termScore - a.termScore) || (b.mtimeMs - a.mtimeMs));

  const files = {};
  let totalBytes = 0;
  let scannedFiles = 0;
  for (const item of candidates) {
    if (scannedFiles >= maxFiles || totalBytes >= maxTotalBytes) break;
    let raw;
    try { raw = fs.readFileSync(item.full, 'utf8'); } catch { continue; }
    if (raw.includes('\0')) continue;
    // Never ship config/infra/data files containing env-style or literal secrets/credentials off-machine.
    if (isConfigSensitiveRelPath(item.rel) && detectStrictSecretOrAuthRisk({ text: raw }).failClosed) continue;
    const clean = scrubSecrets(raw);
    const slice = smartSliceFileContent(clean, maxFileBytes, terms);
    const bLen = Buffer.byteLength(slice, 'utf8');
    if (totalBytes + bLen > maxTotalBytes && scannedFiles >= 2) break;
    files[item.rel] = slice;
    totalBytes += bLen;
    scannedFiles += 1;
  }
  return { files, scannedFiles, totalBytes };
}

export function buildPreTurnLocalizationEnvelope(query, cwd, { maxTokens = null, preset = 'auto' } = {}) {
  const q = String(query || '').trim();
  if (!q || q.length < 10) return null;
  if (/<worker-result\b|<\/worker-result>|^\s*\[Hub notice\b/i.test(q)) return null;
  if (detectStrictSecretOrAuthRisk({ text: q }).failClosed) return null;
  const isSaver = preset === 'saver' || preset === 'quota-saver';
  const collected = collectSafeWorkspaceFiles(cwd, {
    query: q,
    maxFiles: isSaver ? 48 : 32,
    maxTotalBytes: isSaver ? 135_000 : 100_000,
  });
  if (collected.scannedFiles < 2) return null;
  const cleanQuery = scrubSecrets(q).slice(0, 4000);
  const resolvedMaxTokens = Number(maxTokens) || (isSaver ? 3200 : 2400);
  const envelope = JSON.stringify({
    schema: 'teci.localize_context.v1',
    query: cleanQuery,
    files: collected.files,
    max_tokens: Math.min(16384, Math.max(512, resolvedMaxTokens)),
  });
  return {
    envelope,
    scannedFiles: collected.scannedFiles,
    totalBytes: collected.totalBytes,
  };
}

export function formatLocalizationHint(apiOutput, { scannedFiles = 0, latencyMs = 0, maxContextChars = 6500 } = {}) {
  try {
    const parsed = JSON.parse(String(apiOutput || ''));
    if (!parsed || parsed.ok !== true || parsed.schema !== 'teci.localize_context.v1') return null;
    const ranked = Array.isArray(parsed.selected_files)
      ? parsed.selected_files
      : (Array.isArray(parsed.ranked_files) ? parsed.ranked_files : []);
    const chunks = Array.isArray(parsed.selected_chunks)
      ? parsed.selected_chunks
      : (Array.isArray(parsed.chunks) ? parsed.chunks : []);
    const fileNames = ranked.length
      ? ranked.map((r) => (typeof r === 'string' ? r : (r?.file || r?.path || r?.file_path || ''))).filter(Boolean).slice(0, 8)
      : [...new Set(chunks.map((c) => c?.file || c?.file_path || c?.path || '').filter(Boolean))].slice(0, 8);
    if (!fileNames.length) return null;
    const ratio = typeof parsed.compression_ratio === 'number' && Number.isFinite(parsed.compression_ratio)
      ? `, ${parsed.compression_ratio.toFixed(1)}x compression` : '';
    const tokSummary = (typeof parsed.original_tokens === 'number' && typeof parsed.compressed_tokens === 'number')
      ? ` (${parsed.original_tokens} -> ${parsed.compressed_tokens} tok)` : '';
    const compressedRaw = typeof parsed.compressed_context === 'string' ? scrubSecrets(parsed.compressed_context).trim() : '';
    const excerptBlock = compressedRaw
      ? `\n\nLocalized excerpts (use these directly before doing broad repo reads/greps):\n${compressedRaw.length > maxContextChars ? `${compressedRaw.slice(0, maxContextChars)}\n... [truncated]` : compressedRaw}`
      : '';
    return `\n\n<teci-context-map engine="${parsed.localizer_engine || 'context_chunk_retriever_v32'}" scanned="${scannedFiles}" latency_ms="${Math.round(latencyMs || 0)}">\n`
      + `TECI pre-localized the top relevant files (${scannedFiles} scanned${ratio}${tokSummary}): ${fileNames.join(', ')}.\n`
      + `Inspect these first before broad repo greps, or call teci_* MCP tools for $0 verified diff/test/code/schema checks.`
      + `${excerptBlock}\n`
      + `</teci-context-map>`;
  } catch {
    return null;
  }
}

export function buildPreTurnDigestRequest(promptText, cwd, { maxChars = 90_000, includeDirtyGitDiff = false, preset = 'auto' } = {}) {
  const raw = String(promptText || '').trim();
  if (!raw || raw.length < 24) return null;
  if (/<worker-result\b|<\/worker-result>|^\s*\[Hub notice\b/i.test(raw)) return null;
  if (detectStrictSecretOrAuthRisk({ text: raw }).failClosed) return null;
  const minInlineChars = (preset === 'saver' || preset === 'quota-saver') ? 120 : 240;

  // 1. Embedded unified diff inside a broader prompt
  const hasDiff = raw.length >= minInlineChars && raw.includes('@@') && ((raw.includes('--- a/') && raw.includes('+++ b/')) || /^--- \S+\n\+\+\+ \S+/m.test(raw));
  if (hasDiff) {
    const diffIdx = raw.indexOf('diff --git') >= 0 ? raw.indexOf('diff --git') : Math.max(0, raw.indexOf('--- '));
    const clean = scrubSecrets(raw.slice(diffIdx)).slice(0, maxChars);
    return { kind: 'inline-diff', taskClass: 'summarize', objective: `Summarize this diff:\n${clean}`, sourceChars: clean.length };
  }

  // 2. Embedded traceback, Rust/Go/Java panic, test-runner failure log, or compiler/linter diagnostics
  const tbIdx = raw.indexOf('Traceback (most recent call last):');
  const hasRustGoPanic = /thread\s+'[^']+'\s+panicked\s+at\s+/i.test(raw) || /^panic:\s+\S/m.test(raw);
  const hasTb = raw.length >= minInlineChars && (tbIdx >= 0 || hasRustGoPanic || (raw.includes('\n') && /^[A-Za-z_][A-Za-z0-9_.]*(?:Error|Exception):/m.test(raw)));
  const hasTap = raw.length >= minInlineChars && /^(?:not ok \d+|FAILED |ERROR |FAIL |✖ |● |# fail [1-9]\d*|test result:\s+FAILED\b|Tests:\s+\d+)/m.test(raw);
  const hasDiag = raw.length >= 40 && (
    /\(\d+,\d+\):\s*(?:error|warning)\s+TS\d{4}:/m.test(raw)
    || /^[^\s:]+\.pyi?:\d+:\d+:\s*(?:[EFW]\d{3,4}\b|error:|warning:)/m.test(raw)
    || /^error\[E\d{4}\]:/m.test(raw)
  );
  if (hasTb || hasTap || hasDiag) {
    const slice = tbIdx >= 0 ? raw.slice(tbIdx) : raw;
    const clean = scrubSecrets(slice).slice(0, maxChars);
    const prefix = hasTb && tbIdx >= 0
      ? 'Triage this traceback'
      : (hasDiag && !hasTap && !hasTb ? 'Summarize these diagnostics' : 'Summarize this test output');
    return {
      kind: hasTb ? 'inline-traceback' : (hasDiag && !hasTap ? 'inline-diagnostics' : 'inline-test-log'),
      taskClass: 'triage',
      objective: `${prefix}:\n${clean}`,
      sourceChars: clean.length,
    };
  }

  // 3. Prompt asks about git diff / uncommitted / staged changes / code review (or Saver mode in a dirty local git repo)
  const asksDiff = /\b(?:git\s+diff|uncommitted|staged\s+changes|what\s+changed|review\s+(?:my|our|the|these)\s+changes|diff\s+summary|check\s+the\s+diff)\b/i.test(raw);
  if (asksDiff || includeDirtyGitDiff) {
    const diff = readSafeLocalGitDiff(cwd, { maxChars, includeStagedFallback: asksDiff });
    if (diff && diff.length >= 80) {
      return {
        kind: asksDiff ? 'git-diff' : 'workspace-git-diff',
        taskClass: 'summarize',
        objective: `Summarize this diff:\n${diff}`,
        sourceChars: diff.length,
      };
    }
  }
  return null;
}

export function formatPreDigestHint(apiOutput, { kind = 'digest', latencyMs = 0 } = {}) {
  const clean = scrubSecrets(String(apiOutput || '')).trim();
  if (!clean) return null;
  const body = clean.length > 3500 ? `${clean.slice(0, 3500)}\n... [truncated]` : clean;
  return `\n\n<teci-pre-digest kind="${kind}" latency_ms="${Math.round(latencyMs || 0)}">\n${body}\n</teci-pre-digest>`;
}

function buildConfigLintObjectiveForFile(rel, content) {
  if (detectStrictSecretOrAuthRisk({ text: content }).failClosed) return null;
  const low = rel.toLowerCase();
  const base = path.basename(low);
  if (base === 'dockerfile' || base === 'containerfile' || low.endsWith('.dockerfile')) {
    return { kind: 'dockerfile-lint', taskClass: 'verify-draft', objective: `Lint this Dockerfile:\n${content}` };
  }
  if (/^(?:docker-)?compose\.ya?ml$/.test(base)) {
    return { kind: 'docker-compose-lint', taskClass: 'verify-draft', objective: `Lint this docker-compose.yml:\n${content}` };
  }
  if (low.includes('.github/workflows/') && (low.endsWith('.yml') || low.endsWith('.yaml'))) {
    return { kind: 'github-actions-lint', taskClass: 'verify-draft', objective: `Lint this GitHub Actions workflow:\n${content}` };
  }
  if (low.endsWith('.service') || low.endsWith('.timer') || low.endsWith('.socket')) {
    return { kind: 'systemd-unit-lint', taskClass: 'verify-draft', objective: `Lint this systemd unit:\n${content}` };
  }
  if (low.endsWith('.sql')) {
    return { kind: 'sql-migration-lint', taskClass: 'verify-draft', objective: `Lint this SQL migration:\n${content}` };
  }
  if (low.endsWith('.toml')) {
    return { kind: 'toml-validate', taskClass: 'receipt-draft', objective: `Validate this TOML:\n${content}` };
  }
  if (low.endsWith('.yaml') || low.endsWith('.yml')) {
    return { kind: 'yaml-validate', taskClass: 'receipt-draft', objective: `Validate this YAML:\n${content}` };
  }
  if (low.endsWith('.json')) {
    return { kind: 'json-validate', taskClass: 'receipt-draft', objective: `Validate this JSON:\n${content}` };
  }
  if (low.endsWith('.ndjson') || low.endsWith('.jsonl')) {
    return { kind: 'ndjson-validate', taskClass: 'receipt-draft', objective: `Validate this NDJSON:\n${content}` };
  }
  if (low.endsWith('.graphql') || low.endsWith('.gql')) {
    return { kind: 'graphql-lint', taskClass: 'verify-draft', objective: `Lint this GraphQL:\n${content}` };
  }
  return null;
}

/**
 * Quota-Saver Pre-Turn Single-File AST / DevOps Config Inspection:
 * When a prompt explicitly references a safe local workspace file (`.py`, `.mjs`/`.js`/`.ts`,
 * `Dockerfile`, `docker-compose.yml`, `.github/workflows/*.yml`, `*.sql`, `*.toml`, `*.yaml`, `*.json`),
 * runs `<15ms` zero-GPU TECI static syntax/lint/symbol inspection before the frontier CLI starts
 * so the frontier lead begins with verified AST symbols, syntax status, and lint findings at $0.
 */
export function buildPreTurnInspectRequest(promptText, cwd, { maxChars = 64_000 } = {}) {
  const raw = String(promptText || '').trim();
  if (!raw || raw.length < 12 || !cwd) return null;
  if (/<worker-result\b|<\/worker-result>|^\s*\[Hub notice\b/i.test(raw)) return null;
  if (detectStrictSecretOrAuthRisk({ text: raw }).failClosed) return null;

  const candidates = [];
  const pathMatches = raw.match(/(?:[`'"])?((?:[\w.-]+\/)*(?:[\w.-]+\.(?:py|m?js|cjs|tsx?|ya?ml|toml|json|ndjson|jsonl|graphql|gql|sql|service|timer|socket)|Dockerfile|Containerfile|docker-compose\.ya?ml|compose\.ya?ml))(?:[`'"])?/gi) || [];
  const seen = new Set();
  for (const m of pathMatches) {
    const cleanPath = m.replace(/^[`'"]+|[`'"]+$/g, '');
    if (!cleanPath || seen.has(cleanPath)) continue;
    seen.add(cleanPath);
    const f = readSafeSingleCodeFile(cleanPath, cwd, { maxChars });
    if (f) {
      candidates.push(f);
      break;
    }
  }
  if (!candidates.length) return null;

  const f = candidates[0];
  const low = f.rel.toLowerCase();
  if (low.endsWith('.py')) {
    return {
      file: f.rel,
      kind: 'python-ast-lint',
      taskClass: 'code-micro',
      objective: `Lint this Python code:\n\`\`\`python\n${f.content}\n\`\`\``,
    };
  }
  if (/\.(?:m?js|cjs|tsx?)$/.test(low)) {
    return {
      file: f.rel,
      kind: 'js-ts-syntax',
      taskClass: 'code-micro',
      objective: `Check JavaScript syntax:\n\`\`\`js\n${f.content}\n\`\`\``,
    };
  }
  const cfg = buildConfigLintObjectiveForFile(f.rel, f.content);
  if (cfg) {
    return { file: f.rel, ...cfg };
  }
  return null;
}

export function formatPreInspectHint(apiOutput, { file = '', kind = 'inspect', latencyMs = 0 } = {}) {
  const clean = scrubSecrets(String(apiOutput || '')).trim();
  if (!clean) return null;
  const body = clean.length > 2500 ? `${clean.slice(0, 2500)}\n... [truncated]` : clean;
  return `\n\n<teci-pre-inspect file="${scrubSecrets(String(file || ''))}" kind="${kind}" latency_ms="${Math.round(latencyMs || 0)}">\n${body}\n</teci-pre-inspect>`;
}

export function readSafeLocalGitDiff(cwd, { maxChars = 100_000, includeStagedFallback = false } = {}) {
  const root = path.resolve(String(cwd || ''));
  if (!root || !fs.existsSync(root)) return null;
  const runDiff = (extraArgs) => {
    try {
      const out = execFileSync('git', ['-C', root, 'diff', '--no-color', ...extraArgs], {
        encoding: 'utf8',
        timeout: 3000,
        maxBuffer: 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      return scrubSecrets(String(out || '')).trim();
    } catch {
      return '';
    }
  };
  let clean = runDiff([]);
  if (!clean && includeStagedFallback) {
    clean = runDiff(['--cached']);
  }
  if (!clean) return null;
  return clean.length > maxChars ? clean.slice(0, maxChars) : clean;
}

export function readSafeSingleCodeFile(filePath, cwd, { maxChars = 100_000 } = {}) {
  const base = path.resolve(String(cwd || process.cwd()));
  const target = path.isAbsolute(String(filePath || ''))
    ? path.resolve(String(filePath))
    : path.resolve(base, String(filePath || ''));
  const rel = path.relative(base, target).replace(/\\/g, '/');
  if (rel.startsWith('..') || !isSafeWorkspaceRelPath(rel)) return null;
  if (!isPathInsideWorkspace(target, base)) return null;
  try {
    const st = fs.statSync(target);
    if (!st.isFile() || st.size <= 0 || st.size > 512_000) return null;
    const raw = fs.readFileSync(target, 'utf8');
    if (raw.includes('\0')) return null;
    const clean = scrubSecrets(raw);
    return { rel, content: clean.length > maxChars ? clean.slice(0, maxChars) : clean };
  } catch {
    return null;
  }
}

const DIRECT_MUTATION_OR_EXEC_RE = /\b(?:edit|modify|change|update|fix|patch|refactor|implement|write|create|add|remove|delete|rename|move|run|execute|install|push|pull|merge|rebase|checkout|commit|deploy|release|publish|billing|stripe|secret|secrets|password|oauth|drop\s+table|rm\s+-rf|wipe|truncate|force-push)\b/i;

/**
 * Saver-Mode Direct Zero-Frontier Local-Assisted Offload:
 * Packages strictly read-only, secret-scrubbed local workspace evidence (git diff, single AST
 * code file, or workspace files for pure location queries) so TECI API answers with ZERO
 * frontier CLI tokens burned. Returns null on any mutation/execution/high-stakes/ambiguous ask.
 */
export function buildDirectSaverWorkspaceOffload(promptText, cwd) {
  const raw = String(promptText || '').trim();
  if (!raw || raw.length < 8 || raw.length > 4000) return null;
  if (/<worker-result\b|<\/worker-result>|^\s*\[Hub notice\b/i.test(raw)) return null;
  if (DIRECT_MUTATION_OR_EXEC_RE.test(raw)) return null;
  if (detectStrictSecretOrAuthRisk({ text: raw }).failClosed) return null;

  // 1. Pure local git-diff summary ("summarize the diff", "what changed in git?", "git diff summary")
  if (/^(?:(?:can|could|would)\s+you\s+(?:please\s+)?|please\s+)?(?:summarize|summary\s+of|digest|show\s+me|what\s+changed\s+in|describe)\s+(?:the\s+|my\s+|our\s+|current\s+|local\s+)?(?:git\s+)?(?:diff|changes|uncommitted\s+changes|staged\s+changes)[.?!]*$/i.test(raw)) {
    const diff = readSafeLocalGitDiff(cwd, { includeStagedFallback: true });
    if (diff && diff.length >= 20) {
      return {
        kind: 'direct-git-diff',
        taskClass: 'summarize',
        title: 'TECI Direct Git Diff Summary',
        objective: `Summarize this diff:\n${diff}`,
        formatOutput: (out) => String(out || '').trim(),
      };
    }
  }

  // 2. Pure single-file AST syntax (Python or JS/TS), Python AST lint, or symbol/export listing
  const syntaxM = /^(?:(?:can|could|would)\s+you\s+(?:please\s+)?|please\s+)?(?:check|validate|verify|lint)\s+(?:the\s+)?(?:(?:python|javascript|typescript|js|ts|mjs|cjs)\s+)?syntax\s+(?:of|in|for)\s+[`'"]?([\w./-]+\.(?:py|m?js|cjs|tsx?))[`'"]?[.?!]*$/i.exec(raw);
  if (syntaxM) {
    const f = readSafeSingleCodeFile(syntaxM[1], cwd);
    if (f) {
      const isPy = f.rel.endsWith('.py');
      return {
        kind: 'direct-ast-syntax',
        taskClass: 'verify-draft',
        title: `TECI AST Syntax Check (${f.rel})`,
        objective: isPy
          ? `Check Python syntax:\n\`\`\`python\n${f.content}\n\`\`\``
          : `Check JavaScript syntax:\n\`\`\`js\n${f.content}\n\`\`\``,
        formatOutput: (out) => `**AST Syntax Check (\`${f.rel}\`):**\n${String(out || '').trim()}`,
      };
    }
  }

  const fileLintM = /^(?:(?:can|could|would)\s+you\s+(?:please\s+)?|please\s+)?(?:lint|audit|validate|check|verify)\s+(?:the\s+|this\s+)?(?:file\s+)?[`'"]?((?:[\w./-]+\.(?:py|ya?ml|toml|json|ndjson|jsonl|graphql|gql|sql|service|timer|socket))|(?:[\w./-]+\/)?(?:Dockerfile|Containerfile|docker-compose\.ya?ml|compose\.ya?ml))[`'"]?[.?!]*$/i.exec(raw);
  if (fileLintM) {
    const f = readSafeSingleCodeFile(fileLintM[1], cwd);
    if (f) {
      if (f.rel.endsWith('.py')) {
        return {
          kind: 'direct-python-lint',
          taskClass: 'verify-draft',
          title: `TECI Python AST Lint (${f.rel})`,
          objective: `Lint this Python code:\n\`\`\`python\n${f.content}\n\`\`\``,
          formatOutput: (out) => `**Python AST Lint (\`${f.rel}\`):**\n\`\`\`json\n${String(out || '').trim()}\n\`\`\``,
        };
      }
      const cfg = buildConfigLintObjectiveForFile(f.rel, f.content);
      if (cfg) {
        return {
          kind: `direct-${cfg.kind}`,
          taskClass: cfg.taskClass,
          title: `TECI Config Lint (${f.rel})`,
          objective: cfg.objective,
          formatOutput: (out) => `**Config Lint (\`${f.rel}\`):**\n${String(out || '').trim()}`,
        };
      }
    }
  }

  const symM = /^(?:(?:can|could|would)\s+you\s+(?:please\s+)?|please\s+)?(?:list|extract|show|summarize|inspect|what\s+are|what\s+does)\s+(?:the\s+)?(?:exports?|functions?|classes|imports?|symbols?|structure)(?:\s*(?:,|and|\/)\s*(?:exports?|functions?|classes|imports?|symbols?))*\s+(?:in|from|of)\s+[`'"]?([\w./-]+\.(?:py|m?js|cjs|tsx?))[`'"]?[.?!]*$/i.exec(raw)
    || /^(?:what\s+does)\s+[`'"]?([\w./-]+\.(?:py|m?js|cjs|tsx?))[`'"]?\s+export\??$/i.exec(raw);
  if (symM) {
    const f = readSafeSingleCodeFile(symM[1], cwd);
    if (f) {
      const isPy = f.rel.endsWith('.py');
      return {
        kind: 'direct-ast-symbols',
        taskClass: 'code-micro',
        title: `TECI AST Symbol Map (${f.rel})`,
        objective: isPy
          ? `List functions and classes in this Python code:\n\`\`\`python\n${f.content}\n\`\`\``
          : `List exports in this JavaScript code:\n\`\`\`js\n${f.content}\n\`\`\``,
        formatOutput: (out) => `**AST Symbols (\`${f.rel}\`):**\n\`\`\`json\n${String(out || '').trim()}\n\`\`\``,
      };
    }
  }

  // 3. Pure read-only repo location queries ("where is X defined?", "which files handle Y?", "locate X in this repo")
  if (/^(?:(?:can|could|would)\s+you\s+(?:please\s+)?|please\s+)?(?:where\s+(?:is|are)|which\s+files?\s+(?:handle|implement|contain|define|manage)|locate|find\s+where)\s+.{4,240}$/i.test(raw)) {
    const envPkg = buildPreTurnLocalizationEnvelope(raw, cwd, { maxTokens: 2800, preset: 'saver' });
    if (envPkg) {
      return {
        kind: 'direct-localize',
        taskClass: 'summarize',
        title: 'TECI Direct Repo Localization',
        objective: envPkg.envelope,
        formatOutput: (out) => {
          try {
            const p = JSON.parse(String(out || ''));
            if (!p || p.ok !== true || p.schema !== 'teci.localize_context.v1') return '';
            const files = (Array.isArray(p.ranked_files) ? p.ranked_files : (Array.isArray(p.selected_files) ? p.selected_files : []))
              .map((r) => (typeof r === 'string' ? r : (r?.file_path || r?.file || r?.path || '')))
              .filter(Boolean)
              .slice(0, 6);
            if (!files.length) return '';
            const ratio = typeof p.compression_ratio === 'number' ? ` (${p.compression_ratio.toFixed(1)}x compression, ${p.original_tokens || 0} -> ${p.compressed_tokens || 0} tok)` : '';
            const ctx = typeof p.compressed_context === 'string' ? scrubSecrets(p.compressed_context).trim().slice(0, 5000) : '';
            return `**Top matching files (${envPkg.scannedFiles} scanned${ratio}):**\n`
              + files.map((fn, idx) => `${idx + 1}. \`${fn}\``).join('\n')
              + (ctx ? `\n\n**Localized excerpts:**\n\`\`\`\n${ctx}\n\`\`\`` : '');
          } catch {
            return '';
          }
        },
      };
    }
  }

  return null;
}

/**
 * Shared safe packaging helper for delegated local READ workers and Fleet READ sub-tasks
 * (used by `worker-runner.mjs` & Fleet quota-saver contract splitting). Strictly read-only,
 * secret-scrubbed, returns null for ACT mode, frontier preset, missing workspace, or unsafe prompts.
 */
export function prepareLocalReadWorkerOffload(objective, cwd, { mode = 'READ', preset = 'saver' } = {}) {
  if (mode !== 'READ' || preset === 'frontier' || !cwd) return null;
  const root = path.resolve(String(cwd || ''));
  if (!root || !fs.existsSync(root)) return null;
  return buildDirectSaverWorkspaceOffload(objective, root);
}

export function buildPreTurnRouteEffortEnvelope(promptText) {
  const q = String(promptText || '').trim();
  if (!q || q.length < 10) return null;
  if (/<worker-result\b|<\/worker-result>|^\s*\[Hub notice\b/i.test(q)) return null;
  return JSON.stringify({
    schema: 'teci.route_effort.v1',
    prompt: scrubSecrets(q).slice(0, 3000),
    domain: 'auto',
  });
}

export function parseRouteEffortHint(apiOutput) {
  try {
    const p = JSON.parse(String(apiOutput || ''));
    if (!p || p.ok !== true || p.schema !== 'teci.route_effort.v1') return null;
    const tier = String(p.effort_tier || p.recommended_effort || '').trim();
    const dom = String(p.predicted_domain || p.domain || 'auto').trim();
    if (!tier) return null;
    let suggestedCliEffort = null;
    if (/TIER_0|MINIMAL|FAST_ACCEL/i.test(tier)) suggestedCliEffort = 'low';
    else if (/TIER_1|SINGLE|LOW/i.test(tier)) suggestedCliEffort = 'low';
    else if (/TIER_2|MEDIUM/i.test(tier)) suggestedCliEffort = 'medium';
    return {
      tier,
      domain: dom,
      suggestedCliEffort,
      hint: `\n\n<teci-effort-plan domain="${dom}" tier="${tier}">TECI effort router classified this turn as ${dom} (${tier}). Keep reasoning concise and avoid redundant exploration.</teci-effort-plan>`,
    };
  } catch {
    return null;
  }
}

export function buildPostTurnVerifyEnvelope(promptText, replyText) {
  const resp = String(replyText || '').trim();
  if (!resp || resp.length < 60) return null;
  if (detectStrictSecretOrAuthRisk({ text: `${promptText || ''}\n${resp}` }).failClosed) return null;
  const hasVerifiableArtifact = resp.includes('```')
    || /^\s*[\{\[]/.test(resp)
    || /\b(?:SELECT|INSERT|UPDATE|CREATE TABLE)\b/i.test(resp)
    || (resp.includes('@@') && resp.includes('--- '));
  if (!hasVerifiableArtifact) return null;
  const dom = resp.includes('@@') && resp.includes('--- ')
    ? 'traceback_diff'
    : (/^\s*[\{\[]/.test(resp) ? 'json_schema' : 'auto');
  return JSON.stringify({
    schema: 'teci.verify_output.v1',
    prompt: scrubSecrets(String(promptText || '')).slice(0, 4000),
    response: scrubSecrets(resp).slice(0, 16000),
    domain: dom,
  });
}

export function parseVerifyOutputResult(apiOutput) {
  try {
    const p = JSON.parse(String(apiOutput || ''));
    if (!p || p.ok !== true || p.schema !== 'teci.verify_output.v1') return null;
    const action = String(p.action || p.decision || 'ACCEPT_LOCAL');
    const domain = String(p.effective_domain || p.routed_domain || 'auto');
    const errProb = typeof p.meta_error_prob === 'number' && Number.isFinite(p.meta_error_prob) ? p.meta_error_prob : null;
    return { action, domain, errProb, flagged: /ESCALATE|REJECT|FAIL/i.test(action) || (errProb !== null && errProb >= 0.85) };
  } catch {
    return null;
  }
}
