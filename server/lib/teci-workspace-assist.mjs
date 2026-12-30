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

const HUB_VAULT_GUIDANCE_PREFIX_RE = /^If website sign-in blocks this request, end with \[TEHarness sign-in: actual\.hostname\]\. Use a private tevault-card for sensitive answers\.\s*/i;

export function stripHubVaultGuidancePrefix(text) {
  return String(text || '').replace(HUB_VAULT_GUIDANCE_PREFIX_RE, '');
}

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

function sliceToUtf8Bytes(str, maxBytes) {
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  const buf = Buffer.from(str, 'utf8');
  let end = Math.max(0, Math.min(buf.length, Math.floor(maxBytes)));
  // Walk back past UTF-8 continuation bytes so we never split a multi-byte character.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString('utf8');
}

function looksBinaryContent(text) {
  if (!text) return false;
  if (text.includes('\0')) return true;
  let bad = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 0xfffd) {
      bad += 1;
      if (bad >= 8) return true;
    }
  }
  return bad >= 3 && (bad / text.length) > 0.05;
}

function escapeXmlAttr(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function smartSliceFileContent(cleanText, maxFileBytes, terms) {
  if (Buffer.byteLength(cleanText, 'utf8') <= maxFileBytes) return cleanText;
  const maxChars = Math.max(2048, Math.floor(maxFileBytes * 0.95));
  if (!terms.length) return sliceToUtf8Bytes(cleanText, maxFileBytes);

  const lines = cleanText.split('\n');
  const headBytes = Math.min(3500, Math.floor(maxFileBytes * 0.2));
  const hitScores = [];
  for (let i = 0; i < lines.length; i += 1) {
    const low = lines[i].toLowerCase();
    let s = 0;
    for (const t of terms) {
      if (low.includes(t)) s += 1;
    }
    if (s > 0) hitScores.push({ line: i, score: s });
  }
  if (!hitScores.length) return sliceToUtf8Bytes(cleanText, maxFileBytes);
  hitScores.sort((a, b) => b.score - a.score || a.line - b.line);
  const topLine = hitScores[0].line;
  const head = sliceToUtf8Bytes(cleanText, headBytes);
  const radius = 80;
  const startLine = Math.max(0, topLine - radius);
  const endLine = Math.min(lines.length, topLine + radius * 2);
  const marker = `\n/* ... localized around L${startLine + 1}-L${endLine} ... */\n`;
  const remainBytes = Math.max(512, maxFileBytes - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(marker, 'utf8'));
  const excerpt = sliceToUtf8Bytes(lines.slice(startLine, endLine).join('\n').slice(0, maxChars), remainBytes);
  return sliceToUtf8Bytes(`${head}${marker}${excerpt}`, maxFileBytes);
}

export function collectSafeWorkspaceFiles(
  cwd,
  { maxFiles = 32, maxFileBytes = 24_000, maxTotalBytes = 100_000, maxDepth = 4, query = '', deadlineMs = 200 } = {},
) {
  const root = path.resolve(String(cwd || ''));
  if (!root || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    return { files: {}, scannedFiles: 0, totalBytes: 0 };
  }
  const budgetMs = Math.max(50, Math.min(2000, Number(deadlineMs) || 200));
  const deadlineAt = Date.now() + budgetMs;
  const terms = extractQueryTerms(query);
  const candidates = [];
  const seenFull = new Set();
  const MAX_DISK_FILE_BYTES = 512_000;
  const MAX_CANDIDATES = Math.max(maxFiles * 6, 400);

  const addFileCandidate = (full) => {
    if (seenFull.has(full) || Date.now() >= deadlineAt) return;
    const rel = path.relative(root, full).replace(/\\/g, '/');
    if (!isSafeWorkspaceRelPath(rel)) return;
    // Resolve links: a file reached through a symlink that leaves the folder is not workspace evidence.
    if (!isPathInsideWorkspace(full, root)) return;
    let st;
    try { st = fs.statSync(full); } catch { return; }
    if (!st.isFile() || st.size <= 0 || st.size > MAX_DISK_FILE_BYTES) return;
    seenFull.add(full);
    const rawTermScore = scoreNameAgainstTerms(rel, terms);
    const ageHrs = Math.max(0, (Date.now() - Number(st.mtimeMs || 0)) / 3600000);
    const recencyBoost = rawTermScore > 0 ? (ageHrs <= 24 ? 1.5 : (ageHrs <= 72 ? 0.5 : 0)) : 0;
    candidates.push({
      rel,
      full,
      mtimeMs: st.mtimeMs,
      size: st.size,
      termScore: rawTermScore + recencyBoost,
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
    if (depth > maxDepth || candidates.length >= MAX_CANDIDATES || Date.now() >= deadlineAt) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }

    const subdirs = [];
    for (const ent of entries) {
      if (Date.now() >= deadlineAt || candidates.length >= MAX_CANDIDATES) break;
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
    const dirCap = depth === 0 ? 40 : 14;
    for (const sd of subdirs.slice(0, dirCap)) {
      if (candidates.length >= MAX_CANDIDATES || Date.now() >= deadlineAt) break;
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
    if (scannedFiles >= maxFiles || totalBytes >= maxTotalBytes || (scannedFiles >= 4 && Date.now() >= deadlineAt)) break;
    let raw;
    try { raw = fs.readFileSync(item.full, 'utf8'); } catch { continue; }
    if (looksBinaryContent(raw)) continue;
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
  const normPreset = String(preset || 'auto').trim().toLowerCase();
  if (normPreset === 'off' || normPreset === 'disabled' || normPreset === 'none' || normPreset === 'frontier') return null;
  const q = stripHubVaultGuidancePrefix(query).trim();
  if (!q || q.length < 10) return null;
  if (/<worker-result\b|<\/worker-result>|^\s*\[Hub notice\b/i.test(q)) return null;
  if (detectStrictSecretOrAuthRisk({ text: q }).failClosed) return null;
  const isSaver = normPreset === 'saver' || normPreset === 'quota-saver';
  const collected = collectSafeWorkspaceFiles(cwd, {
    query: q,
    maxFiles: isSaver ? 96 : 56,
    maxFileBytes: isSaver ? 28_000 : 24_000,
    maxTotalBytes: isSaver ? 320_000 : 180_000,
    deadlineMs: isSaver ? 220 : 160,
  });
  if (collected.scannedFiles < 2) return null;
  const cleanQuery = scrubSecrets(q).slice(0, 4000);
  const resolvedMaxTokens = Number(maxTokens) || (isSaver ? 4096 : 2800);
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
    files: collected.files,
  };
}

export function formatLocalizationHint(apiOutput, { scannedFiles = 0, latencyMs = 0, maxContextChars = 9000 } = {}) {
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

export function buildPreTurnDigestRequest(promptText, cwd, { maxChars = 140_000, includeDirtyGitDiff = false, preset = 'auto' } = {}) {
  const normPreset = String(preset || 'auto').trim().toLowerCase();
  if (normPreset === 'off' || normPreset === 'disabled' || normPreset === 'none' || normPreset === 'frontier') return null;
  const raw = stripHubVaultGuidancePrefix(promptText).trim();
  if (!raw || raw.length < 24) return null;
  if (/<worker-result\b|<\/worker-result>|^\s*\[Hub notice\b/i.test(raw)) return null;
  if (detectStrictSecretOrAuthRisk({ text: raw }).failClosed) return null;
  const minInlineChars = (preset === 'saver' || preset === 'quota-saver') ? 100 : 200;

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

  // 3. Prompt asks about git diff / uncommitted / staged changes / code review (or Saver mode in a direct dirty local git repo)
  const asksDiff = /\b(?:git\s+diff|uncommitted|staged\s+changes|what\s+changed|review\s+(?:my|our|the|these)\s+changes|diff\s+summary|check\s+the\s+diff)\b/i.test(raw);
  if (asksDiff || (includeDirtyGitDiff && cwd && fs.existsSync(path.join(path.resolve(String(cwd)), '.git')))) {
    const diff = readSafeLocalGitDiff(cwd, {
      maxChars,
      includeStagedFallback: asksDiff,
      query: raw,
      deadlineMs: asksDiff ? 500 : 250,
    });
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

export function buildConfigLintObjectiveForFile(rel, content) {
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
  if (low.endsWith('.tf') || low.endsWith('.hcl')) {
    return { kind: 'terraform-lint', taskClass: 'verify-draft', objective: `Lint this Terraform config:\n${content}` };
  }
  if (base.includes('nginx') || (low.endsWith('.conf') && /\b(?:server|upstream|location)\s*\{/.test(content))) {
    return { kind: 'nginx-lint', taskClass: 'verify-draft', objective: `Lint this nginx config:\n${content}` };
  }
  if (low.endsWith('.yaml') || low.endsWith('.yml')) {
    if (/^\s*apiVersion:\s*\S+/m.test(content) && /^\s*kind:\s*(?:Deployment|Pod|Service|Ingress|StatefulSet|DaemonSet|Job|CronJob|ConfigMap)\b/m.test(content)) {
      return { kind: 'k8s-manifest-lint', taskClass: 'verify-draft', objective: `Lint this Kubernetes manifest:\n${content}` };
    }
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
function buildInspectJobForFile(f) {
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

function resolveMentionedFile(cleanPath, cwd, { maxChars = 64_000, knownFiles = null } = {}) {
  const direct = readSafeSingleCodeFile(cleanPath, cwd, { maxChars });
  if (direct) return direct;
  if (!knownFiles || typeof knownFiles !== 'object') return null;
  const norm = String(cleanPath || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  if (!norm) return null;
  const base = path.basename(norm);
  let bestRel = null;
  for (const rel of Object.keys(knownFiles)) {
    const rLow = rel.toLowerCase();
    if (rLow === norm || rLow.endsWith(`/${norm}`)) {
      bestRel = rel;
      break;
    }
    if (!bestRel && path.basename(rLow) === base) {
      bestRel = rel;
    }
  }
  if (!bestRel) return null;
  return readSafeSingleCodeFile(bestRel, cwd, { maxChars });
}

export function buildPreTurnInspectRequests(promptText, cwd, { maxChars = 64_000, maxFiles = 3, knownFiles = null, preset = 'auto' } = {}) {
  const normPreset = String(preset || 'auto').trim().toLowerCase();
  if (normPreset === 'off' || normPreset === 'disabled' || normPreset === 'none' || normPreset === 'frontier') return [];
  const raw = stripHubVaultGuidancePrefix(promptText).trim();
  if (!raw || raw.length < 12 || !cwd) return [];
  if (/<worker-result\b|<\/worker-result>|^\s*\[Hub notice\b/i.test(raw)) return [];
  if (detectStrictSecretOrAuthRisk({ text: raw }).failClosed) return [];

  const limit = Math.max(1, Math.min(4, Number(maxFiles) || 1));
  const jobs = [];
  const pathMatches = raw.match(/(?:[`'"])?((?:[\w.-]+\/)*(?:[\w.-]+\.(?:py|m?js|cjs|tsx?|ya?ml|toml|json|ndjson|jsonl|graphql|gql|sql|service|timer|socket|tf|hcl|conf)|Dockerfile|Containerfile|docker-compose\.ya?ml|compose\.ya?ml))(?:[`'"])?/gi) || [];
  const seen = new Set();
  const seenRel = new Set();
  for (const m of pathMatches) {
    const cleanPath = m.replace(/^[`'"]+|[`'"]+$/g, '');
    if (!cleanPath || seen.has(cleanPath)) continue;
    seen.add(cleanPath);
    const f = resolveMentionedFile(cleanPath, cwd, { maxChars, knownFiles });
    if (!f || seenRel.has(f.rel)) continue;
    const job = buildInspectJobForFile(f);
    if (job) {
      seenRel.add(f.rel);
      jobs.push(job);
      if (jobs.length >= limit) break;
    }
  }
  // In Quota Saver mode, if the prompt did not name an explicit file path, auto-inspect up to 2
  // top-ranked non-sensitive code files already selected by pre-turn localization so the frontier
  // lead starts with verified AST symbol/syntax findings in parallel ($0, zero latency hit).
  const isSaver = preset === 'saver' || preset === 'quota-saver';
  if (jobs.length === 0 && isSaver && knownFiles && typeof knownFiles === 'object') {
    const autoCap = Math.min(limit, 2);
    const seenBase = new Set();
    for (const rel of Object.keys(knownFiles)) {
      if (jobs.length >= autoCap) break;
      const base = path.basename(rel).toLowerCase();
      if (seenRel.has(rel) || seenBase.has(base) || isConfigSensitiveRelPath(rel)) continue;
      const f = resolveMentionedFile(rel, cwd, { maxChars, knownFiles });
      if (!f || seenRel.has(f.rel)) continue;
      const job = buildInspectJobForFile(f);
      if (job) {
        seenRel.add(f.rel);
        seenBase.add(base);
        jobs.push(job);
      }
    }
  }
  return jobs;
}

export function buildPreTurnInspectRequest(promptText, cwd, { maxChars = 64_000, knownFiles = null } = {}) {
  const list = buildPreTurnInspectRequests(promptText, cwd, { maxChars, maxFiles: 1, knownFiles });
  return list[0] || null;
}

export function formatPreInspectHint(apiOutput, { file = '', kind = 'inspect', latencyMs = 0 } = {}) {
  const clean = scrubSecrets(String(apiOutput || '')).trim();
  if (!clean) return null;
  const body = clean.length > 2500 ? `${clean.slice(0, 2500)}\n... [truncated]` : clean;
  return `\n\n<teci-pre-inspect file="${escapeXmlAttr(scrubSecrets(String(file || '')))}" kind="${escapeXmlAttr(String(kind || 'inspect'))}" latency_ms="${Math.round(latencyMs || 0)}">\n${body}\n</teci-pre-inspect>`;
}

function findSafeGitRepoCandidates(root, query = '') {
  const repos = [];
  const seen = new Set();
  const pushRepo = (dir) => {
    const resolved = path.resolve(dir);
    if (seen.has(resolved)) return;
    if (!isPathInsideWorkspace(resolved, root)) return;
    try {
      if (!fs.existsSync(path.join(resolved, '.git'))) return;
      seen.add(resolved);
      repos.push(resolved);
    } catch { /* ignore */ }
  };

  if (fs.existsSync(path.join(root, '.git'))) {
    seen.add(root);
    repos.push(root);
  }

  const qStr = String(query || '');
  for (const m of qStr.match(/(?:\/[\w./-]+|[\w.-]+\/[\w./-]+)/g) || []) {
    let cur = path.isAbsolute(m) ? path.resolve(m) : path.resolve(root, m);
    if (!isPathInsideWorkspace(cur, root)) continue;
    try {
      if (fs.existsSync(cur) && fs.statSync(cur).isFile()) cur = path.dirname(cur);
    } catch { continue; }
    for (let hop = 0; hop < 4 && cur && isPathInsideWorkspace(cur, root); hop += 1) {
      pushRepo(cur);
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    if (repos.length >= 4) break;
  }

  if (!seen.has(root)) {
    const terms = extractQueryTerms(qStr);
    const childRepos = [];
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { entries = []; }
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
      if (ent.name.startsWith('.') || SKIP_DIRS.has(ent.name)) continue;
      const full = path.join(root, ent.name);
      if (seen.has(full)) continue;
      try {
        if (!fs.existsSync(path.join(full, '.git'))) continue;
        const st = fs.statSync(full);
        childRepos.push({ full, mtimeMs: st.mtimeMs, score: scoreNameAgainstTerms(ent.name, terms) });
      } catch { /* ignore */ }
    }
    childRepos.sort((a, b) => (b.score - a.score) || (b.mtimeMs - a.mtimeMs));
    for (const item of childRepos.slice(0, 6)) {
      pushRepo(item.full);
    }
  }
  return repos.slice(0, 6);
}

export function readSafeLocalGitDiff(cwd, { maxChars = 140_000, includeStagedFallback = false, query = '', deadlineMs = 1500 } = {}) {
  const root = path.resolve(String(cwd || ''));
  if (!root || !fs.existsSync(root)) return null;
  const totalBudgetMs = Math.max(200, Math.min(5000, Number(deadlineMs) || 1500));
  const deadlineAt = Date.now() + totalBudgetMs;
  const LOCKFILE_EXCLUDES = ['--', '.', ':!*.lock', ':!package-lock.json', ':!yarn.lock', ':!pnpm-lock.yaml'];
  const runDiffIn = (repoDir, extraArgs) => {
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 40) return '';
    try {
      const out = execFileSync('git', ['-C', repoDir, 'diff', '--no-color', ...extraArgs, ...LOCKFILE_EXCLUDES], {
        encoding: 'utf8',
        timeout: Math.min(1200, remainingMs),
        maxBuffer: 8 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      return scrubSecrets(String(out || '')).trim();
    } catch (err) {
      // On huge dirty trees exceeding maxBuffer, fall back to bounded --stat summary rather than dropping to null.
      const remStat = deadlineAt - Date.now();
      if ((err?.code === 'ENOBUFS' || /maxBuffer/i.test(String(err?.message || ''))) && remStat > 40) {
        try {
          const statOut = execFileSync('git', ['-C', repoDir, 'diff', '--no-color', '--stat', ...extraArgs], {
            encoding: 'utf8',
            timeout: Math.min(1000, remStat),
            maxBuffer: 1024 * 1024,
            stdio: ['ignore', 'pipe', 'ignore'],
          });
          const cleanStat = scrubSecrets(String(statOut || '')).trim();
          return cleanStat ? `[diff truncated: large dirty tree; showing --stat]\n${cleanStat}` : '';
        } catch {
          return '';
        }
      }
      return '';
    }
  };
  const candidates = findSafeGitRepoCandidates(root, query);
  if (!candidates.length) {
    let clean = runDiffIn(root, []);
    if (!clean && includeStagedFallback) clean = runDiffIn(root, ['--cached']);
    if (!clean) return null;
    return clean.length > maxChars ? clean.slice(0, maxChars) : clean;
  }
  for (const repoDir of candidates) {
    if (Date.now() >= deadlineAt) break;
    let clean = runDiffIn(repoDir, []);
    if (!clean && includeStagedFallback && Date.now() < deadlineAt) {
      clean = runDiffIn(repoDir, ['--cached']);
    }
    if (clean) {
      return clean.length > maxChars ? clean.slice(0, maxChars) : clean;
    }
  }
  return null;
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
    if (looksBinaryContent(raw)) return null;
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
  const normPreset = String(preset || 'saver').trim().toLowerCase();
  if (mode !== 'READ' || normPreset === 'frontier' || normPreset === 'off' || normPreset === 'disabled' || normPreset === 'none' || !cwd) return null;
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

export function buildPostTurnVerifyEnvelope(promptText, replyText, { preset = 'auto' } = {}) {
  const normPreset = String(preset || 'auto').trim().toLowerCase();
  if (normPreset === 'off' || normPreset === 'disabled' || normPreset === 'none' || normPreset === 'frontier') return null;
  const resp = String(replyText || '').trim();
  if (!resp || resp.length < 60) return null;
  const cleanPrompt = stripHubVaultGuidancePrefix(promptText).trim();
  if (detectStrictSecretOrAuthRisk({ text: `${cleanPrompt}\n${resp}` }).failClosed) return null;
  const isSaver = preset === 'saver' || preset === 'quota-saver';
  const hasStructuredArtifact = resp.includes('```')
    || /^\s*[\{\[]/.test(resp)
    || /\b(?:SELECT|INSERT|UPDATE|CREATE TABLE)\b/i.test(resp)
    || (resp.includes('@@') && resp.includes('--- '));
  const hasSubstantiveEngineeringContent = isSaver && resp.length >= 120 && (
    /`[^`\n]{2,120}`/.test(resp)
    || /\b(?:PASS|FAIL|error|fixed|verified|changed|updated|deployed|tests?|function|class|module|line|file|endpoint|status|latency|ms|tokens?)\b/i.test(resp)
    || /[\w./-]+\.(?:mjs|js|cjs|ts|tsx|py|rs|go|java|sql|ya?ml|json|toml|sh|md)\b/.test(resp)
  );
  if (!hasStructuredArtifact && !hasSubstantiveEngineeringContent) return null;
  const dom = resp.includes('@@') && resp.includes('--- ')
    ? 'traceback_diff'
    : (/^\s*[\{\[]/.test(resp) ? 'json_schema' : 'auto');
  return JSON.stringify({
    schema: 'teci.verify_output.v1',
    prompt: scrubSecrets(cleanPrompt).slice(0, 4000),
    response: scrubSecrets(resp).slice(0, isSaver ? 24000 : 16000),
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
/**
 * Build a safe, secret-scrubbed TECI API context-digest request for large file reads,
 * git diffs, test/build logs, tracebacks, tool outputs, or worker results BEFORE feeding
 * them into a frontier lead context.
 *
 * Returns null if content is below `minChars` or fails the strict secret/auth/billing guard.
 */
export function buildContextDigestRequest(content, {
  kind = 'auto',
  query = '',
  label = 'artifact',
  files = null,
  minChars = 2400,
  maxChars = 120_000,
  maxTokens = 1600,
} = {}) {
  if (files && typeof files === 'object' && !Array.isArray(files)) {
    const cleanFiles = {};
    let totalChars = 0;
    for (const [k, v] of Object.entries(files)) {
      const rel = String(k || '').replace(/\\/g, '/').trim();
      const body = String(v || '');
      if (!rel || !body || body.includes('\0')) continue;
      if (!isSafeWorkspaceRelPath(rel)) continue;
      if (isConfigSensitiveRelPath(rel) && detectStrictSecretOrAuthRisk({ text: body }).failClosed) continue;
      if (detectStrictSecretOrAuthRisk({ text: body }).failClosed) return null;
      const scrubbed = scrubSecrets(body).slice(0, 32_000);
      cleanFiles[rel] = scrubbed;
      totalChars += scrubbed.length;
      if (totalChars >= maxChars) break;
    }
    if (Object.keys(cleanFiles).length === 0 || totalChars < minChars) return null;
    const cleanQuery = scrubSecrets(String(query || `Summarize key definitions, behavior, and issues for ${label}`)).slice(0, 4000);
    if (detectStrictSecretOrAuthRisk({ text: cleanQuery }).failClosed) return null;
    const originalTokens = Math.max(1, Math.ceil(totalChars / 4));
    const targetMax = Math.min(8192, Math.max(256, Math.min(Number(maxTokens) || 1600, Math.floor(originalTokens * 0.6))));
    return {
      kind: 'files',
      schema: 'teci.localize_context.v1',
      taskClass: 'summarize',
      title: `TECI Context Digest (${Object.keys(cleanFiles).length} files)`,
      objective: JSON.stringify({
        schema: 'teci.localize_context.v1',
        query: cleanQuery,
        files: cleanFiles,
        max_tokens: targetMax,
      }),
      sourceChars: totalChars,
      originalTokens,
      label: String(label || 'files'),
    };
  }

  const raw = String(content || '').trim();
  if (!raw || raw.length < minChars) return null;
  if (detectStrictSecretOrAuthRisk({ text: raw }).failClosed) return null;
  if (query && detectStrictSecretOrAuthRisk({ text: String(query) }).failClosed) return null;

  const clean = scrubSecrets(raw).slice(0, maxChars);
  const originalTokens = Math.max(1, Math.ceil(Buffer.byteLength(clean, 'utf8') / 4));
  const normKind = String(kind || 'auto').trim().toLowerCase();

  const looksLikeDiff = normKind === 'diff'
    || (clean.includes('@@') && ((clean.includes('--- a/') && clean.includes('+++ b/')) || /^--- \S+\n\+\+\+ \S+/m.test(clean)));
  if (looksLikeDiff) {
    return {
      kind: 'diff',
      schema: 'text',
      taskClass: 'summarize',
      title: `TECI Diff Digest (${String(label || 'diff').slice(0, 48)})`,
      objective: `Summarize this diff:\n${clean}`,
      sourceChars: clean.length,
      originalTokens,
      label: String(label || 'diff'),
    };
  }

  const hasTraceback = clean.includes('Traceback (most recent call last):')
    || /thread\s+'[^']+'\s+panicked\s+at\s+/i.test(clean)
    || /^panic:\s+\S/m.test(clean)
    || /^[A-Za-z_][A-Za-z0-9_.]*(?:Error|Exception):/m.test(clean);
  const hasTestLog = normKind === 'log'
    || /^(?:not ok \d+|FAILED |ERROR |FAIL |✖ |● |# fail [1-9]\d*|test result:\s+FAILED\b|Tests:\s+\d+)/m.test(clean);
  const hasDiag = /\(\d+,\d+\):\s*(?:error|warning)\s+TS\d{4}:/m.test(clean)
    || /^[^\s:]+\.pyi?:\d+:\d+:\s*(?:[EFW]\d{3,4}\b|error:|warning:)/m.test(clean)
    || /^error\[E\d{4}\]:/m.test(clean);

  if (hasTraceback || hasTestLog || hasDiag) {
    const detected = hasTraceback ? 'traceback' : (hasDiag && !hasTestLog ? 'diagnostics' : 'test-log');
    const prefix = detected === 'traceback'
      ? 'Triage this traceback'
      : (detected === 'diagnostics' ? 'Summarize these diagnostics' : 'Summarize this test output');
    return {
      kind: detected,
      schema: 'text',
      taskClass: 'triage',
      title: `TECI Log Digest (${String(label || detected).slice(0, 48)})`,
      objective: `${prefix}:\n${clean}`,
      sourceChars: clean.length,
      originalTokens,
      label: String(label || detected),
    };
  }

  // Generic large file read / tool output / worker result -> zero-GPU ContextChunkRetrieverV32 envelope
  const safeFileKey = String(label || 'artifact.txt')
    .replace(/[^A-Za-z0-9._/-]+/g, '_')
    .replace(/^\/+|\.\./g, '')
    || 'artifact.txt';
  const cleanQuery = scrubSecrets(String(query || `Extract the key findings, errors, decisions, and actionable lines from ${safeFileKey}`)).slice(0, 4000);
  const targetMax = Math.min(4096, Math.max(256, Math.min(Number(maxTokens) || 1200, Math.floor(originalTokens * 0.55))));
  return {
    kind: normKind === 'auto' ? 'tool-output' : normKind,
    schema: 'teci.localize_context.v1',
    taskClass: 'summarize',
    title: `TECI Context Digest (${safeFileKey.slice(0, 48)})`,
    objective: JSON.stringify({
      schema: 'teci.localize_context.v1',
      query: cleanQuery,
      files: { [safeFileKey]: clean },
      max_tokens: targetMax,
    }),
    sourceChars: clean.length,
    originalTokens,
    label: safeFileKey,
  };
}

/**
 * Parse and validate a TECI context-digest response.
 * Enforces real compression gain (compressedTokens < originalTokens) and non-trivial output
 * so empty/low-signal digests fail closed cleanly back to the original content.
 */
export function formatContextDigestBlock(apiOutput, {
  kind = 'digest',
  schema = 'text',
  label = 'artifact',
  originalTokens = 0,
  latencyMs = 0,
  pointer = '',
  minOutputChars = 24,
} = {}) {
  const raw = String(apiOutput || '').trim();
  if (!raw) return { ok: false, reason: 'empty_digest_output' };

  let digestBody = '';
  let apiOrigTokens = 0;
  let apiCompTokens = 0;

  if (schema === 'teci.localize_context.v1' || (raw.startsWith('{') && raw.includes('"teci.localize_context.v1"'))) {
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.ok !== true || parsed.schema !== 'teci.localize_context.v1') {
        return { ok: false, reason: 'invalid_localize_digest_json' };
      }
      const files = (Array.isArray(parsed.ranked_files) ? parsed.ranked_files : (Array.isArray(parsed.selected_files) ? parsed.selected_files : []))
        .map((r) => (typeof r === 'string' ? r : (r?.file_path || r?.file || r?.path || '')))
        .filter(Boolean)
        .slice(0, 10);
      const compressed = typeof parsed.compressed_context === 'string' ? scrubSecrets(parsed.compressed_context).trim() : '';
      const summaryLines = [];
      if (files.length > 0) summaryLines.push(`Relevant files: ${files.join(', ')}`);
      if (compressed) summaryLines.push(compressed);
      digestBody = summaryLines.join('\n\n').trim();
      apiOrigTokens = Math.max(0, Math.round(Number(parsed.original_tokens) || 0));
      apiCompTokens = Math.max(0, Math.round(Number(parsed.compressed_tokens) || 0));
    } catch {
      return { ok: false, reason: 'malformed_localize_digest_json' };
    }
  } else {
    digestBody = scrubSecrets(raw).trim();
  }

  if (digestBody.length < minOutputChars) {
    return { ok: false, reason: 'digest_too_short' };
  }

  const estOrig = Math.max(1, Math.round(Number(originalTokens) || 0), apiOrigTokens);
  const estComp = apiCompTokens > 0
    ? apiCompTokens
    : Math.max(1, Math.ceil(Buffer.byteLength(digestBody, 'utf8') / 4));

  // Fail closed if TECI did not actually compress the payload (zero real token savings).
  if (estComp >= estOrig) {
    return {
      ok: false,
      reason: 'no_compression_gain',
      originalTokens: estOrig,
      compressedTokens: estComp,
      tokensSaved: 0,
    };
  }

  const tokensSaved = Math.max(0, estOrig - estComp);
  const compressionRatio = Number((estOrig / Math.max(1, estComp)).toFixed(2));
  const safeLabel = scrubSecrets(String(label || 'artifact')).replace(/"/g, "'");
  const ptrLine = pointer ? `\nFull raw reference: ${scrubSecrets(String(pointer))}` : '';
  const text = `<teci-context-digest kind="${kind}" label="${safeLabel}" original_tokens="${estOrig}" compressed_tokens="${estComp}" saved_tokens="${tokensSaved}" ratio="${compressionRatio}x" latency_ms="${Math.round(latencyMs || 0)}">\n${digestBody}${ptrLine}\n</teci-context-digest>`;

  return {
    ok: true,
    text,
    digestBody,
    originalTokens: estOrig,
    compressedTokens: estComp,
    tokensSaved,
    compressionRatio,
  };
}
