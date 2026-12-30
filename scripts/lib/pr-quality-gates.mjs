/**
 * pr-quality-gates.mjs — Deterministic multi-rubric hard PR quality gates, PR Quality Pass
 * (Q1-Q5) verification, and 10-rubric independent adversarial review validation for TEHarness.
 *
 * Pure Node.js ESM (zero external runtime dependencies). Cross-platform safe (Linux/macOS/Windows).
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const SHIPPED_CODE_PREFIXES = Object.freeze([
  'bin/',
  'server/',
  'tui/',
  'scripts/',
  'desktop/',
]);

const SHIPPED_SOURCE_PREFIXES = Object.freeze([
  ...SHIPPED_CODE_PREFIXES,
  'web/',
]);

export const TEHARNESS_RUBRICS = Object.freeze([
  'correctness',
  'reuse',
  'scope',
  'api-design',
  'placement',
  'naming',
  'documentation',
  'code-test-quality',
  'security-boundary',
  'quality-pass',
]);

const RUBRIC_DESCRIPTIONS = Object.freeze({
  correctness: 'Semantic faithfulness: code matches spec, edge/null/malformed inputs handled, zero race conditions or vacuous assertions.',
  reuse: 'No duplication of existing server/lib, tui, or scripts helpers; zero redundant aliases or forwarding wrappers.',
  scope: 'Single coherent topic; blast radius justified; zero opportunistic unrelated refactors.',
  'api-design': 'Minimal clean exported surface, explicit error contracts, zero redundant shims or leaked internal state.',
  placement: 'Reusable helpers placed publicly in canonical server/lib or scripts/lib modules rather than buried in unrelated files.',
  naming: 'Accurate names describing actual behavior; zero misleading names or retired/internal product names.',
  documentation: 'Accurate JSDoc and docs matching preconditions; zero overclaiming or lab-process narration.',
  'code-test-quality': 'Factored functions, deterministic offline tests that actually execute (0 silently skipped), cross-platform Windows/macOS/Linux safe.',
  'security-boundary': 'Strict FSL-1.1-MIT public boundary, zero runtime deps, zero shell-enabled subprocess spawns, zero secrets/PII/private paths, pinned CI SHAs.',
  'quality-pass': 'Complete Q1-Q5 self-audit in PR description covering exported and internal helpers with zero diff contradictions.',
});

const CODE_EXTENSIONS = new Set(['.mjs', '.cjs', '.js', '.ts', '.tsx', '.py', '.sh']);
const JS_EXTENSIONS = new Set(['.mjs', '.cjs', '.js', '.ts', '.tsx']);
const VALID_VERDICTS = new Set(['approve', 'request_changes', 'block']);
const MAX_ADDED_FUNCTION_LINES = 100;
const DUPLICATE_BLOCK_LINES = 8;

// Bracketed single-char classes keep static hygiene scanners from self-triggering.
const PROCESS_NARRATION_RE = /\b(?:hos[t]ile\s+review|send[b]ack|round\d{1,3}\s+push|lead-[0-9a-f]{6}\b|wave\s+\d+\s+push)\b/i;
const PLACEHOLDER_RE = /\b(?:T[O]DO|F[I]XME|X[X]X|H[A]CK)\b/;
const COMPAT_SHIM_RE = /\b(?:comp[a]t(?:ibility)?\s+(?:alias|shim|wrapper)|depre[c]ated\s+(?:alias|shim|wrapper))\b/i;
const CLEANUP_TRY_RE = /\b(?:rmSync|unlinkSync|closeSync|rmdirSync|kill|destroy|end|unref)\b/;
const POSIX_MODE_RE = /\b(?:0o[0-7]00|ch[m]odSync)\b|\b(?:st|stat|stats|mode)\.m[o]de\s*&/;
const PLATFORM_SKIP_GUARD_RE = /(?:process\.platform\s*!==?\s*['"]win32['"]|process\.platform\s*===?\s*['"](?:linux|darwin)['"]|!\s*isWindows\b|isPosix\b|if\s*\(\s*process\.platform\s*===?\s*['"]win32['"]\s*\)\s*(?:\{[\s\r\n]*)?(?:return|continue)\b|\bs[k]ip\s*:\s*process\.platform\s*===?\s*['"]win32['"])/;
const TEST_SKIP_ONLY_TODO_RE = /\b(?:test|it|describe|t)\.(?:t[o]do|o[n]ly)\s*\(|\b(?:test|it|describe)\s*\([^)\n]*\{[^}\n]*\b(?:t[o]do|o[n]ly)\s*:\s*(?!false\b|0\b|null\b|undefined\b)[^,}\n]+/;
const TEST_SKIP_CALL_RE = /\b(?:test|it|describe|t)\.s[k]ip\s*\(|\b(?:test|it|describe)\s*\([^)\n]*\{[^}\n]*\bs[k]ip\s*:\s*(?!false\b|0\b|null\b|undefined\b)[^,}\n]+/;
const PLATFORM_GUARD_INLINE_RE = /(?:win32|darwin|linux|process\.platform)/i;
const RUBBER_STAMP_WORDS_RE = /^(?:lgtm|looks?\s+good|ok|okay|pass|passed|good|fine|checked|verified|approved|none|n\/a|no\s+issues?)$/;
const PLACEHOLDER_REVIEWER_RE = /^(?:<[^>]+>|self|author|me|agent|ai|unknown|none|tbd|todo|fill)$/i;
const SKELETON_PLACEHOLDER_RE = /^<[^>\n]+>$/;
const REGEX_PREV_KEYWORDS = new Set(['return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete', 'await', 'yield', 'else', 'do']);

/**
 * Normalize a relative repository path to POSIX `/` separators without leading `./`.
 * @param {string} rel
 * @returns {string}
 */
export function normRelPath(rel) {
  return String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Check whether a normalized relative path belongs to shipped source directories.
 * @param {string} rel
 * @returns {boolean}
 */
function isShippedSourcePath(rel) {
  const n = normRelPath(rel);
  return SHIPPED_SOURCE_PREFIXES.some((prefix) => n.startsWith(prefix));
}

/**
 * Safely read a regular file; returns `{ ok, text, error }` without throwing EISDIR/ENOENT.
 * @param {string} filePath
 * @returns {{ ok: boolean, text?: string, error?: string }}
 */
function readRegularFileSafe(filePath, label) {
  if (!filePath) return { ok: false, error: `${label} path is empty` };
  let st;
  try {
    st = fs.statSync(filePath);
  } catch {
    return { ok: false, error: `${label} not found: ${filePath}` };
  }
  if (!st.isFile()) {
    return { ok: false, error: `${label} is not a regular file: ${filePath}` };
  }
  try {
    return { ok: true, text: fs.readFileSync(filePath, 'utf8') };
  } catch (err) {
    return { ok: false, error: `failed to read ${label} (${err.message})` };
  }
}

/**
 * Strip JS string literals, regex literals (including `[...]` character classes), and
 * block/line comments so quotes inside regexes or URLs inside strings never corrupt brace depth.
 */
function stripJsStringsAndComments(line) {
  let out = '';
  let i = 0;
  let quote = null;
  let inRegex = false;
  let inCharClass = false;

  const canStartRegex = () => {
    const trimmed = out.trimEnd();
    if (!trimmed) return true;
    const last = trimmed[trimmed.length - 1];
    if ('([=,;:!?&|+-*~^{}'.includes(last)) return true;
    const wordMatch = /([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(trimmed);
    return Boolean(wordMatch && REGEX_PREV_KEYWORDS.has(wordMatch[1]));
  };

  while (i < line.length) {
    const ch = line[i];
    const next = line[i + 1];
    if (quote) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (inRegex) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '[') inCharClass = true;
      else if (ch === ']') inCharClass = false;
      else if (ch === '/' && !inCharClass) inRegex = false;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') break;
    if (ch === '/' && next === '*') {
      const end = line.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 2;
      continue;
    }
    if (ch === '/' && canStartRegex()) {
      inRegex = true;
      inCharClass = false;
      out += ' ';
      i += 1;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
      out += ' ';
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Scan newly added JS/MJS functions for monolithic length (> MAX_ADDED_FUNCTION_LINES)
 * lacking structural step comments (`// Step `, `// 1.`, `// ---`).
 */
function checkLongAddedFunctions(rel, fullText, addedLineSet, violations) {
  const lines = fullText.split(/\r?\n/);
  const fnRe = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z0-9_$]+)/;
  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    if (!addedLineSet.has(lineNo)) continue;
    const m = fnRe.exec(lines[i].trim());
    if (!m) continue;
    const fnName = m[1];
    let parenDepth = 0;
    let sawParamsOpen = false;
    let paramsClosed = false;
    let braceDepth = 0;
    let opened = false;
    let nonEmptyBody = 0;
    let hasStepComments = false;
    let endIdx = i;

    for (let j = i; j < lines.length; j += 1) {
      const ln = lines[j];
      if (opened && /^\s*\/\/\s*(?:Step\s+\d|\d+\.\s|---)/i.test(ln)) {
        hasStepComments = true;
      }
      const codeOnly = stripJsStringsAndComments(ln);
      for (const ch of codeOnly) {
        if (!paramsClosed) {
          if (ch === '(') {
            parenDepth += 1;
            sawParamsOpen = true;
          } else if (ch === ')' && sawParamsOpen) {
            parenDepth -= 1;
            if (parenDepth === 0) paramsClosed = true;
          }
          continue;
        }
        if (ch === '{') {
          braceDepth += 1;
          opened = true;
        } else if (ch === '}') {
          braceDepth -= 1;
        }
      }
      if (opened && ln.trim() && !ln.trim().startsWith('//')) {
        nonEmptyBody += 1;
      }
      endIdx = j;
      if (opened && braceDepth <= 0) break;
    }
    if (opened && nonEmptyBody > MAX_ADDED_FUNCTION_LINES && !hasStepComments) {
      violations.push(
        `${rel}:${lineNo}: added function \`${fnName}\` is ${nonEmptyBody} non-empty lines (limit ${MAX_ADDED_FUNCTION_LINES}) without structural step comments — factor into focused helpers`
      );
    }
    i = endIdx;
  }
}

/** Detect duplicated >= DUPLICATE_BLOCK_LINES added code blocks across the diff. */
function checkDuplicateAddedBlocks(addedMap, violations) {
  const seen = new Map();
  for (const [rel, entries] of addedMap.entries()) {
    const norm = [];
    for (const { line, text } of entries) {
      const s = String(text || '').trim();
      if (!s || s.startsWith('//') || s.startsWith('/*') || s.startsWith('*') || s.startsWith('#') || s.startsWith('import ')) continue;
      if (s.length <= 3 || s === '{' || s === '}' || s === '});' || s === '];') continue;
      norm.push({ line, text: s.replace(/\s+/g, ' ') });
    }
    if (norm.length < DUPLICATE_BLOCK_LINES) continue;
    for (let i = 0; i <= norm.length - DUPLICATE_BLOCK_LINES; i += 1) {
      const slice = norm.slice(i, i + DUPLICATE_BLOCK_LINES);
      const totalChars = slice.reduce((acc, item) => acc + item.text.length, 0);
      if (totalChars < DUPLICATE_BLOCK_LINES * 20) continue;
      const key = slice.map((item) => item.text).join('\n');
      const prev = seen.get(key);
      if (prev) {
        if (prev.rel !== rel || Math.abs(prev.line - slice[0].line) >= DUPLICATE_BLOCK_LINES) {
          violations.push(
            `${rel}:${slice[0].line}: duplicated ${DUPLICATE_BLOCK_LINES}-line code block (matches ${prev.rel}:${prev.line}) — extract a shared helper`
          );
          break;
        }
      } else {
        seen.set(key, { rel, line: slice[0].line });
      }
    }
  }
}

/** Check whether a `catch` line introduces a silent empty single-line or multiline block. */
function isSilentEmptyCatch(text, lineNo, allLines) {
  const s = text.trim();
  const prevLine = lineNo >= 2 ? String(allLines[lineNo - 2] || '').trim() : '';
  if (CLEANUP_TRY_RE.test(s) || CLEANUP_TRY_RE.test(prevLine)) return false;
  if (/\/\/|\/\*/.test(text) || prevLine.startsWith('//')) return false;

  // Single-line empty catch: `catch {}` or `catch (err) {}`
  if (/\bcat[c]h\s*(?:\([^)]*\))?\s*\{\s*\}/.test(s)) return true;

  // Multiline empty catch: `catch (err) {\n  \n}`
  if (/\bcat[c]h\s*(?:\([^)]*\))?\s*\{\s*$/.test(s)) {
    for (let k = lineNo; k < Math.min(allLines.length, lineNo + 5); k += 1) {
      const nextTrim = String(allLines[k] || '').trim();
      if (!nextTrim) continue;
      if (nextTrim.startsWith('//') || nextTrim.startsWith('/*')) return false;
      return nextTrim.startsWith('}');
    }
  }
  return false;
}

/** Scan shipped lines (both code and comments) for hygiene, placeholder, shim, and catch defects. */
function checkHygieneAndMarkers(rel, ext, linesToScan, allLines, isShipped, isTest, violations) {
  for (const { line, text } of linesToScan) {
    const s = String(text || '').trim();
    if (!s) continue;
    const isComment = s.startsWith('//') || s.startsWith('/*') || s.startsWith('*') || s.startsWith('#');

    if (isShipped && PROCESS_NARRATION_RE.test(s)) {
      violations.push(`${rel}:${line}: internal process/review narration leaked into shipped source (\`${s.slice(0, 72)}\`)`);
    }
    if (isShipped && !isTest) {
      // Check placeholders and redundant shims in BOTH comments and code
      if (PLACEHOLDER_RE.test(s)) {
        violations.push(`${rel}:${line}: unresolved placeholder marker in shipped source (\`${s.slice(0, 72)}\`)`);
      }
      if (COMPAT_SHIM_RE.test(s)) {
        violations.push(`${rel}:${line}: redundant forwarding shim introduced; update callers to the canonical interface directly`);
      }
      if (!isComment && JS_EXTENSIONS.has(ext)) {
        if (/\bdebu[g]ger\b\s*;?/.test(s)) {
          violations.push(`${rel}:${line}: leftover debug-break statement in shipped code`);
        }
        if (isSilentEmptyCatch(text, line, allLines)) {
          violations.push(`${rel}:${line}: bare empty catch block silently swallows errors without an explanatory comment`);
        }
      }
    }
  }
}

/** Scan JS/MJS files for Windows/macOS/Linux cross-platform hazards. */
function checkCrossPlatformGuards(rel, linesToScan, allLines, isTest, violations) {
  for (const { line, text } of linesToScan) {
    const s = String(text || '').trim();
    if (!s || s.startsWith('//') || s.startsWith('/*') || s.startsWith('*')) continue;

    if (isTest && POSIX_MODE_RE.test(s)) {
      const localWindow = allLines.slice(Math.max(0, line - 12), Math.min(allLines.length, line + 2)).join('\n');
      if (!PLATFORM_SKIP_GUARD_RE.test(localWindow)) {
        violations.push(
          `${rel}:${line}: strict POSIX mode check/chmodSync in test lacks a local win32 skip guard (fails on Windows CI)`
        );
      }
    }

    if (/\bpath\.relat[i]ve\s*\(/.test(s)) {
      const win = allLines.slice(Math.max(0, line - 1), Math.min(allLines.length, line + 3)).join('\n');
      if (!/split\(path\.sep\)|replace\(\/\\\\\/g|normRelPath|posix/.test(win)) {
        violations.push(
          `${rel}:${line}: unnormalized relative path call produces backslashes on Windows without POSIX '/' conversion`
        );
      }
    }

    if (/\.spl[i]t\s*\(\s*['"]\\n['"]\s*\)/.test(s)) {
      const win = allLines.slice(Math.max(0, line - 2), Math.min(allLines.length, line + 1)).join('\n');
      if (!/replace\(\/\\r/.test(win)) {
        violations.push(
          `${rel}:${line}: raw LF-only line split is not CRLF-safe on Windows — use /\\r?\\n/`
        );
      }
    }
  }
}

/** Scan test files for unguarded skips, todos, and focused `.only` calls. */
function checkTestSkips(rel, linesToScan, violations) {
  for (const { line, text } of linesToScan) {
    const s = String(text || '').trim();
    if (!s || s.startsWith('//') || s.startsWith('/*') || s.startsWith('*')) continue;
    // Focused .only() and unfinished .todo() are NEVER exempted by platform strings.
    if (TEST_SKIP_ONLY_TODO_RE.test(s)) {
      violations.push(
        `${rel}:${line}: test todo/only introduced; tests must be complete and unfocused (\`${s.slice(0, 72)}\`)`
      );
      continue;
    }
    if (TEST_SKIP_CALL_RE.test(s) && !PLATFORM_GUARD_INLINE_RE.test(s)) {
      violations.push(
        `${rel}:${line}: test skip introduced without an explicit platform guard (\`${s.slice(0, 72)}\`)`
      );
    }
  }
}

/**
 * Deterministic hard code & test quality gate.
 * Enforces cross-platform Windows/POSIX safety, zero unguarded test skips/todos/onlys,
 * zero bare silent catches, zero placeholder markers or redundant shims, zero monolithic
 * unfactored functions (>100 lines), and zero duplicated >=8-line added blocks.
 */
export function checkCodeQualityGate(repoDir, diffSummary) {
  const violations = [];
  const warnings = [];
  const files = (diffSummary?.files || []).map(normRelPath);
  const addedMap = new Map();
  let filesScanned = 0;

  for (const rel of files) {
    const ext = path.extname(rel).toLowerCase();
    if (!CODE_EXTENSIONS.has(ext)) continue;
    const abs = path.join(repoDir, rel);
    const fileRes = readRegularFileSafe(abs, rel);
    if (!fileRes.ok) continue;
    filesScanned += 1;

    const fullText = fileRes.text;
    const allLines = fullText.split(/\r?\n/);
    const isTest = /(?:^|\/)tests?\//.test(rel) || /(?:^|\/)test_[^/]+$/.test(rel);
    const isShipped = isShippedSourcePath(rel);

    const addedEntries = diffSummary?.addedLinesByFile?.get(rel) || [];
    const linesToScan = addedEntries.length > 0
      ? addedEntries
      : allLines.map((text, idx) => ({ line: idx + 1, text }));
    const addedLineSet = new Set(linesToScan.map((e) => e.line));

    if (addedEntries.length > 0) addedMap.set(rel, addedEntries);

    if (JS_EXTENSIONS.has(ext) && isShipped && !isTest) {
      checkLongAddedFunctions(rel, fullText, addedLineSet, violations);
    }
    checkHygieneAndMarkers(rel, ext, linesToScan, allLines, isShipped, isTest, violations);
    if (JS_EXTENSIONS.has(ext)) {
      checkCrossPlatformGuards(rel, linesToScan, allLines, isTest, violations);
      if (isTest) checkTestSkips(rel, linesToScan, violations);
    }
  }

  checkDuplicateAddedBlocks(addedMap, violations);

  return {
    name: 'code-quality',
    ok: violations.length === 0,
    filesScanned,
    violations,
    warnings,
  };
}

/**
 * Parse Node TAP (`# ...`) and spec-reporter (`ℹ ...`) test runner output and fail closed
 * when output is empty/unparseable, zero tests execute, any test fails/todos, or skipped tests
 * appear while zero-skip enforcement is active.
 */
export function checkTestExecutionProof(output, { allowSkipped = false, enforceZeroSkipped = true } = {}) {
  const text = String(output || '');
  const violations = [];
  const parseMetric = (key) => {
    const re = new RegExp(`^[#ℹi]\\s+${key}\\s+(\\d+)\\s*$`, 'gmu');
    let last = null;
    let m;
    while ((m = re.exec(text)) !== null) {
      last = Number(m[1]);
    }
    return last;
  };
  const total = parseMetric('tests');
  const passed = parseMetric('pass');
  const failed = parseMetric('fail');
  const skipped = parseMetric('skipped');
  const todo = parseMetric('todo');

  if (total === null && passed === null) {
    violations.push('test runner output contained no parseable test execution summary (tests/pass counts missing)');
  } else {
    if (total === 0) {
      violations.push('test runner executed 0 tests (vacuous or tautologically skipped suite)');
    }
    if (passed === 0 && (total === null || total > 0)) {
      violations.push('test runner recorded 0 passing tests');
    }
    if (failed !== null && failed > 0) {
      violations.push(`test runner recorded ${failed} failing test(s)`);
    }
    if (todo !== null && todo > 0) {
      violations.push(`test runner recorded ${todo} unfinished todo test(s)`);
    }
    if (enforceZeroSkipped && !allowSkipped && skipped !== null && skipped > 0) {
      violations.push(
        `test runner recorded ${skipped} skipped test(s); new/modified tests must execute cleanly (pass --allow-skipped-tests only with documented platform skip)`
      );
    }
  }

  return {
    name: 'test-execution-proof',
    ok: violations.length === 0,
    stats: { total, passed, failed, skipped, todo },
    violations,
  };
}

/** Extract the `Quality pass` section slice from a PR body (stripping HTML comments) so later headings cannot spoof Q1-Q5. */
function extractQualityPassSection(prBody) {
  const text = String(prBody || '').replace(/<!--[\s\S]*?-->/g, '');
  const lines = text.split(/\r?\n/);
  const startIdx = lines.findIndex((ln) => /^\s*(?:#{1,6}\s+)?(?:\*{0,2})Quality\s+pass(?:\*{0,2})\s*:?\s*$/i.test(ln));
  if (startIdx === -1) return null;
  const out = [];
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    if (/^\s*#{1,6}\s+\S/.test(lines[i])) break;
    out.push(lines[i]);
  }
  return out.join('\n');
}

/** Parse Q1-Q5 entries from bulleted lines, plain lines, bold labels, or 2-/3-column Markdown tables. */
function parseQualityPassEntries(sectionText) {
  const parsed = new Map();
  const bulletRe = /^\s*(?:[-*]\s*)?(?:[*_`]*)(Q[1-5])\b[^:\n]*:\s*(?:[*_`]*)\s*(.+?)\s*$/i;
  const statusRe = /^(changed|checked|declined|n\/a)\b\s*(?:[—–\-:]\s*)?(.*)$/i;

  for (const rawLine of sectionText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^\|?\s*[-:]+\s*\|/.test(line)) continue;

    let qid = null;
    let rest = '';
    if (line.startsWith('|')) {
      const cells = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
      if (cells.length < 2) continue;
      const qm = /^(?:[*_`]*)(Q[1-5])\b/i.exec(cells[0]);
      if (!qm) continue;
      qid = qm[1].toUpperCase();
      if (cells.length >= 3 && statusRe.test(cells[1])) {
        // 3-column table: `| Q1 | checked | note... |`
        rest = `${cells[1]} — ${cells.slice(2).join(' | ')}`;
      } else {
        // 2-column `| Q1 | checked — note |` or 3-column `| Q1 | Topic | checked — note |`
        rest = cells[cells.length - 1];
      }
    } else {
      const m = bulletRe.exec(line);
      if (!m) continue;
      qid = m[1].toUpperCase();
      rest = m[2].trim();
    }

    if (parsed.has(qid)) continue; // First entry inside Quality pass wins; prevent later override
    const sm = statusRe.exec(rest);
    if (sm) {
      parsed.set(qid, { status: sm[1].toLowerCase(), note: sm[2].trim() });
    } else {
      parsed.set(qid, { status: 'INVALID', note: rest });
    }
  }
  return parsed;
}

/**
 * Validate the structured PR `Quality pass:` block (Q1-Q5) and cross-check it against the diff
 * and mechanical `code-quality` findings.
 */
export function checkQualityPassGate(prBody, diffSummary, codeQualityReport = null) {
  const violations = [];
  const section = extractQualityPassSection(prBody);
  if (section === null) {
    violations.push('PR body is missing the required `Quality pass:` section (Q1-Q5)');
    return { name: 'quality-pass', ok: false, checkedCount: 0, parsed: {}, violations };
  }

  const parsed = parseQualityPassEntries(section);
  const changedFiles = (diffSummary?.files || []).map(normRelPath);
  const hasCodeChanges = changedFiles.some((f) => CODE_EXTENSIONS.has(path.extname(f).toLowerCase()));
  const hasTestChanges = changedFiles.some((f) => /(?:^|\/)tests?\//.test(f));

  for (const qid of ['Q1', 'Q2', 'Q3', 'Q4', 'Q5']) {
    if (!parsed.has(qid)) {
      violations.push(`PR body Quality pass is missing required line ${qid}`);
      continue;
    }
    const { status, note } = parsed.get(qid);
    if (status === 'INVALID') {
      violations.push(`Quality pass ${qid} must start with changed, checked, declined, or n/a (got "${note.slice(0, 48)}")`);
      continue;
    }
    const substantive = note.replace(/[^A-Za-z0-9]+/g, '');
    if (
      !note
      || note === '…'
      || note === '...'
      || /^(?:todo|tbd|fill|ok|done|none|yes)$/i.test(note)
      || substantive.length < 12
    ) {
      violations.push(`Quality pass ${qid} must include a concrete justification note (>=12 alphanumeric chars), not a placeholder ("${note.slice(0, 40)}")`);
      continue;
    }
    if (hasCodeChanges && status === 'n/a' && qid !== 'Q4') {
      violations.push(`Quality pass ${qid} cannot be \`n/a\` when code files are added or modified`);
    }
    if (hasTestChanges && qid === 'Q4' && status === 'n/a') {
      violations.push('Quality pass Q4 cannot be `n/a` when test files are added or modified');
    }
  }

  if (codeQualityReport && Array.isArray(codeQualityReport.violations) && codeQualityReport.violations.length > 0) {
    const q4 = parsed.get('Q4');
    const q5 = parsed.get('Q5');
    if (q4 && (q4.status === 'checked' || q4.status === 'changed')) {
      const platHits = codeQualityReport.violations.filter((v) =>
        /win32|Windows|POSIX|CRLF|skip|todo|only|path\.relative|relative path/i.test(v)
      );
      if (platHits.length > 0) {
        violations.push(`Quality pass Q4 claims cross-platform/test checks passed, contradicted by ${platHits.length} code-quality violation(s)`);
      }
    }
    if (q5 && (q5.status === 'checked' || q5.status === 'changed')) {
      const styleHits = codeQualityReport.violations.filter((v) =>
        /monolithic|added function|duplicated|empty catch|placeholder|narration|shim|debug-break/i.test(v)
      );
      if (styleHits.length > 0) {
        violations.push(`Quality pass Q5 claims clean factored code/docs, contradicted by ${styleHits.length} code-quality violation(s)`);
      }
    }
  }

  return {
    name: 'quality-pass',
    ok: violations.length === 0,
    checkedCount: parsed.size,
    parsed: Object.fromEntries(parsed.entries()),
    violations,
  };
}

/** Check whether an evidence string is non-trivial (not a rubber-stamp or `<...>` skeleton placeholder). */
function isConcreteEvidence(evidence) {
  const trimmed = String(evidence || '').trim();
  if (trimmed.length < 20 || SKELETON_PLACEHOLDER_RE.test(trimmed)) return false;
  const cleaned = trimmed.replace(/[^A-Za-z0-9\s/]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  if (cleaned.length < 15) return false;
  if (RUBBER_STAMP_WORDS_RE.test(cleaned)) return false;
  return true;
}

/** Validate one rubric entry object against strict verdict, summary, evidence, and findings rules. */
function validateSingleRubricEntry(rub, entry, violations) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    violations.push(`missing required rubric \`${rub}\``);
    return { approved: false, normalized: null };
  }

  const verdict = String(entry.verdict || '').trim().toLowerCase();
  const summary = String(entry.summary || '').trim();
  const rawEvidence = entry.evidence;
  let evidence = '';
  let evidenceTypeOk = true;
  if (typeof rawEvidence === 'string') {
    evidence = rawEvidence.trim();
  } else if (Array.isArray(rawEvidence) && rawEvidence.every((item) => typeof item === 'string')) {
    evidence = rawEvidence.map((item) => item.trim()).filter(Boolean).join('; ');
  } else {
    evidenceTypeOk = false;
  }

  let findings = [];
  let findingsTypeOk = true;
  if (entry.findings !== undefined) {
    if (Array.isArray(entry.findings)) {
      findings = entry.findings;
    } else {
      findingsTypeOk = false;
      violations.push(`rubric \`${rub}\` field \`findings\` must be an array`);
    }
  }

  let rubricValid = findingsTypeOk && evidenceTypeOk;
  if (!VALID_VERDICTS.has(verdict)) {
    rubricValid = false;
    violations.push(`rubric \`${rub}\` has invalid verdict \`${verdict || 'missing'}\` (must be approve, request_changes, or block)`);
  } else if (verdict !== 'approve') {
    rubricValid = false;
    violations.push(`rubric \`${rub}\` is \`${verdict}\` (all 10 rubrics must be \`approve\`): ${summary.slice(0, 120)}`);
  } else if (findings.length > 0) {
    rubricValid = false;
    violations.push(`rubric \`${rub}\` is \`approve\` but lists ${findings.length} unresolved finding(s)`);
  }

  if (summary.length < 15 || SKELETON_PLACEHOLDER_RE.test(summary)) {
    rubricValid = false;
    violations.push(`rubric \`${rub}\` summary is missing, too short (<15 chars), or still a skeleton placeholder`);
  }
  if (!evidenceTypeOk || !isConcreteEvidence(evidence)) {
    rubricValid = false;
    violations.push(`rubric \`${rub}\` lacks concrete adversarial evidence (>=20 chars citing file:line, grep, or test proof)`);
  }

  const approved = rubricValid && verdict === 'approve';
  return {
    approved,
    normalized: {
      verdict: verdict || 'missing',
      approved,
      summary: summary.slice(0, 260),
      evidence: evidence.slice(0, 320),
      findings,
    },
  };
}

/**
 * Parse and strictly validate an independent 10-rubric adversarial review JSON file.
 * Enforces non-author reviewer identity, strict `approve | request_changes | block` verdicts,
 * valid `findings` arrays, non-trivial summaries, and concrete evidence strings (or string arrays).
 */
export function validateRubricReviewFile(reviewFilePath, { authorIdentity = '' } = {}) {
  const fileRes = readRegularFileSafe(reviewFilePath, 'rubric review file');
  if (!fileRes.ok) {
    return {
      name: 'rubric-review',
      ok: false,
      approvedCount: 0,
      totalRequired: TEHARNESS_RUBRICS.length,
      violations: [fileRes.error],
      summary: null,
      scoreboard: '',
    };
  }

  let data;
  try {
    data = JSON.parse(fileRes.text.trim());
  } catch (err) {
    return {
      name: 'rubric-review',
      ok: false,
      approvedCount: 0,
      totalRequired: TEHARNESS_RUBRICS.length,
      violations: [`rubric review file must be valid JSON (${err.message})`],
      summary: null,
      scoreboard: '',
    };
  }

  const violations = [];
  const reviewer = String(data?.reviewer || '').trim();
  if (!reviewer || PLACEHOLDER_REVIEWER_RE.test(reviewer)) {
    violations.push('rubric review must record a specific independent non-author `reviewer` identity (not a placeholder)');
  }
  if (authorIdentity && reviewer && reviewer.toLowerCase() === authorIdentity.trim().toLowerCase()) {
    violations.push(`reviewer "${reviewer}" matches author "${authorIdentity}"; self-review is forbidden`);
  }

  const rubrics = data?.rubrics;
  if (!rubrics || typeof rubrics !== 'object' || Array.isArray(rubrics)) {
    violations.push('rubric review JSON must contain a `rubrics` object covering all 10 TEHarness rubrics');
    return {
      name: 'rubric-review',
      ok: false,
      approvedCount: 0,
      totalRequired: TEHARNESS_RUBRICS.length,
      violations,
      summary: null,
      scoreboard: '',
    };
  }

  const normalized = {};
  let approvedCount = 0;
  for (const rub of TEHARNESS_RUBRICS) {
    const res = validateSingleRubricEntry(rub, rubrics[rub], violations);
    if (res.approved) approvedCount += 1;
    if (res.normalized) normalized[rub] = res.normalized;
  }

  const summaryObj = {
    reviewer,
    authorModel: data?.authorModel || null,
    reviewerModel: data?.reviewerModel || null,
    approvedCount,
    totalRequired: TEHARNESS_RUBRICS.length,
    allGreen: violations.length === 0 && approvedCount === TEHARNESS_RUBRICS.length,
    rubrics: normalized,
  };

  return {
    name: 'rubric-review',
    ok: violations.length === 0,
    approvedCount,
    totalRequired: TEHARNESS_RUBRICS.length,
    violations,
    summary: summaryObj,
    scoreboard: renderRubricScoreboard(summaryObj),
  };
}

/**
 * Render a Markdown multi-rubric review scoreboard table from a validated review summary object.
 * @param {object} summaryObj
 * @returns {string}
 */
export function renderRubricScoreboard(summaryObj) {
  const header = summaryObj.allGreen
    ? '## TEHarness Independent Multi-Rubric Review — approved'
    : '## TEHarness Independent Multi-Rubric Review — changes requested';
  const lines = [
    header,
    '',
    `- **Score:** ${summaryObj.approvedCount}/${summaryObj.totalRequired} rubrics green`,
    `- **Reviewer:** \`${summaryObj.reviewer || 'unknown'}\`${summaryObj.reviewerModel ? ` (\`${summaryObj.reviewerModel}\`)` : ''}`,
    '',
    '| | Rubric | Verdict | Summary | Evidence |',
    '|---|---|---|---|---|',
  ];
  for (const rub of TEHARNESS_RUBRICS) {
    const e = summaryObj.rubrics?.[rub] || { verdict: 'missing', approved: false, summary: 'missing', evidence: 'missing' };
    const isApproved = e.approved !== undefined ? Boolean(e.approved) : e.verdict === 'approve';
    const icon = isApproved ? '✅' : (e.verdict === 'block' ? '🔴' : '🟡');
    const s = String(e.summary || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').slice(0, 120);
    const ev = String(e.evidence || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').slice(0, 120);
    lines.push(`| ${icon} | \`${rub}\` | \`${e.verdict}\` | ${s} | ${ev} |`);
  }
  return lines.join('\n');
}

/**
 * Extract normalized lowercase `@handle` global owner logins strictly from the trusted git
 * base ref's `.github/CODEOWNERS` (NEVER from the untrusted PR HEAD worktree).
 * Returns an empty Set when baseRef is missing, invalid, or `.github/CODEOWNERS` is modified in diff.
 */
function readCodeownersHandles(repoDir, { baseRef = null, diffFiles = [] } = {}) {
  const handles = new Set();
  if (!repoDir || !baseRef) return handles;
  const safeBase = String(baseRef).trim();
  if (!safeBase || safeBase.startsWith('-')) return handles;
  const touchedCodeowners = (diffFiles || []).some((f) => normRelPath(f) === '.github/CODEOWNERS');
  if (touchedCodeowners) return handles;

  let text = '';
  try {
    text = execFileSync('git', ['show', `${safeBase}:.github/CODEOWNERS`], {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    // Base ref or CODEOWNERS unavailable; fail closed to empty set.
    return handles;
  }

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const tokens = line.split(/\s+/);
    // Only global `*` ownership lines confer repository-wide owner status; skip column 0 pattern.
    if (tokens[0] !== '*' || tokens.length < 2) continue;
    for (const tok of tokens.slice(1)) {
      const m = /^@([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)$/.exec(tok);
      if (m) handles.add(m[1].toLowerCase());
    }
  }
  return handles;
}

/** Build a fail-closed external contributor policy object requiring thorough Owner security review. */
function buildExternalPolicy(reason, { prAuthor = null, authorAssociation = null, isFork = null } = {}) {
  return {
    contributorType: 'external',
    approvalPolicy: 'owner-security-review-required',
    autoApproveEligible: false,
    manualOwnerSecurityReviewRequired: true,
    prAuthor,
    authorAssociation,
    isFork,
    reason,
  };
}

/** Safely load and parse a GitHub Actions PR event JSON file without throwing. */
function readPrEventJson(prEventFile) {
  const evRes = readRegularFileSafe(prEventFile, 'PR event file');
  if (!evRes.ok) return { ok: false, error: evRes.error };
  try {
    return { ok: true, eventObj: JSON.parse(evRes.text) };
  } catch {
    return { ok: false, error: 'PR event JSON could not be parsed' };
  }
}

/**
 * Classify PR contributor approval policy (fail-closed to `external`).
 * Owner-authored same-repo pushes/PRs may auto-approve once all automated gates pass;
 * outside contributors and external forks MUST strictly wait for thorough Owner security review.
 * Reads `.github/CODEOWNERS` strictly from the trusted `baseRef` (never from untrusted PR HEAD).
 */
export function classifyContributorGatePolicy({
  contributorType = '',
  prEventFile = null,
  prEvent = null,
  repoDir = '',
  baseRef = null,
  diffFiles = [],
  ownerHandles = [],
  gatesOk = false,
} = {}) {
  const allowedOwners = readCodeownersHandles(repoDir, { baseRef, diffFiles });
  for (const h of ownerHandles || []) {
    const clean = String(h || '').trim().replace(/^@/, '').toLowerCase();
    if (clean) allowedOwners.add(clean);
  }

  const hasEventInput = Boolean(prEventFile) || (prEvent !== null && prEvent !== undefined);
  let eventObj = null;
  if (hasEventInput) {
    if (prEvent !== null && prEvent !== undefined) {
      if (typeof prEvent !== 'object' || Array.isArray(prEvent)) {
        return buildExternalPolicy('PR event payload is not a valid object; failing closed to mandatory Owner security review.');
      }
      eventObj = prEvent;
    } else {
      const parsed = readPrEventJson(prEventFile);
      if (!parsed.ok) {
        return buildExternalPolicy(`${parsed.error}; failing closed to mandatory Owner security review.`);
      }
      eventObj = parsed.eventObj;
    }

    const pr = eventObj && typeof eventObj === 'object' && !Array.isArray(eventObj) ? eventObj.pull_request : null;
    if (!pr || typeof pr !== 'object' || Array.isArray(pr)) {
      return buildExternalPolicy('PR event payload is missing a valid pull_request object; failing closed to mandatory Owner security review.');
    }

    const prAuthor = String(pr.user?.login || '').trim();
    const authorAssociation = String(pr.author_association || '').trim().toUpperCase();
    const headRepo = String(pr.head?.repo?.full_name || '').trim();
    const baseRepo = String(pr.base?.repo?.full_name || '').trim();
    const isSameRepo = Boolean(headRepo && baseRepo && headRepo.toLowerCase() === baseRepo.toLowerCase());
    const isOwnerHandle = Boolean(prAuthor && allowedOwners.has(prAuthor.toLowerCase()));

    if (isSameRepo && (authorAssociation === 'OWNER' || isOwnerHandle)) {
      return {
        contributorType: 'owner',
        approvalPolicy: 'owner-auto-approve-after-gates',
        autoApproveEligible: Boolean(gatesOk),
        manualOwnerSecurityReviewRequired: false,
        prAuthor: prAuthor || null,
        authorAssociation: authorAssociation || null,
        isFork: false,
        reason: gatesOk
          ? 'Owner same-repo push/PR passed all gates; eligible for auto-approval and merge.'
          : 'Owner same-repo push/PR blocked until all automated gates pass.',
      };
    }
    return buildExternalPolicy(
      !isSameRepo
        ? 'External fork PR — MUST wait for thorough Owner manual security and boundary review (auto-approve disabled).'
        : `Non-owner contributor (${prAuthor || 'unknown'}, association=${authorAssociation || 'NONE'}) — MUST wait for thorough Owner manual security review.`,
      { prAuthor: prAuthor || null, authorAssociation: authorAssociation || null, isFork: !isSameRepo }
    );
  }

  if (String(contributorType || '').trim().toLowerCase() === 'owner') {
    return {
      contributorType: 'owner',
      approvalPolicy: 'owner-auto-approve-after-gates',
      autoApproveEligible: Boolean(gatesOk),
      manualOwnerSecurityReviewRequired: false,
      prAuthor: null,
      authorAssociation: 'OWNER',
      isFork: false,
      reason: gatesOk
        ? 'Owner push/PR passed all gates; eligible for auto-approval and merge.'
        : 'Owner push/PR blocked until all automated gates pass.',
    };
  }

  return buildExternalPolicy(
    'Contributor origin unverified or external — MUST wait for thorough Owner manual security and boundary review (auto-approve disabled).'
  );
}

/**
 * Generate a Markdown independent adversarial review packet with a 10-rubric JSON template
 * for a non-author reviewer to complete and validate via `--check-review`.
 * @param {object} diffSummary
 * @param {object} codeQualityGate
 * @returns {string}
 */
export function generateRubricPacket(diffSummary, codeQualityGate) {
  const skeleton = {
    reviewer: '<independent-reviewer-id>',
    authorModel: '<author-model-family/name>',
    reviewerModel: '<reviewer-model-family/name>',
    rubrics: Object.fromEntries(
      TEHARNESS_RUBRICS.map((r) => [
        r,
        {
          verdict: 'approve | request_changes | block',
          summary: '<1-2 concise technical sentences>',
          evidence: '<exact file:line, grep check, or test execution proof>',
          findings: [],
        },
      ])
    ),
  };

  const lines = [
    '# TEHarness Independent Adversarial Multi-Rubric Review Packet',
    '',
    `- **Blast Radius:** ${(diffSummary?.files || []).length} file(s) (+${diffSummary?.linesAdded || 0} / -${diffSummary?.linesRemoved || 0})`,
    `- **Mechanical \`code-quality\` Gate:** ${codeQualityGate?.ok ? 'PASS' : 'FAIL'} (${(codeQualityGate?.violations || []).length} violation(s))`,
    '',
    '## Adversarial Discipline (see `.github/review-rubrics/_common.md`)',
    '',
    '1. **Assume an adversarial author.** Verify every behavior, boundary, import, and test directly in the codebase.',
    '2. **Zero redundant shims.** Require canonical updates rather than aliases or hidden helpers.',
    '3. **All 10 rubrics must be green.** Any single `request_changes` or `block` blocks readiness for Owner gate.',
    '',
    '## Rubrics to Judge Independently',
    '',
    ...TEHARNESS_RUBRICS.map((r, i) => `${i + 1}. **\`${r}\`**: ${RUBRIC_DESCRIPTIONS[r]}`),
    '',
    '## Output JSON (validate via `node scripts/pr-doctor.mjs --check-review review.json --author "<author>"`)',
    '',
    '```json',
    JSON.stringify(skeleton, null, 2),
    '```',
  ];
  return lines.join('\n');
}
