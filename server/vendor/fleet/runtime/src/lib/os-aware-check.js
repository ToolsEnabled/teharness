'use strict';

/**
 * OS-aware completion-check validation, safe translation, and portable check
 * compilation for Fleet contracts.
 *
 * Fleet executes verification checks using the target host's native shell
 * (fleet-contract-verification.js):
 *   - linux:  sh -c <command>
 *   - win32:  cmd.exe /d /s /c "<command>"
 *   - darwin: /bin/sh -c <command> (BSD userland)
 *
 * This module deterministically catches cross-OS check mismatches before a
 * contract is dispatched, safely translates unambiguous simple checks into
 * portable `node -e` commands when possible (failing closed on complex shell
 * pipelines), and compiles structured OS-independent check specs that run
 * identically under cmd.exe, Linux sh, and macOS sh.
 */

const SCHEMA = 'ai.toolsenabled/fleet-os-aware-check/v1';

const SHELL_BY_PLATFORM = Object.freeze({
  win32: 'cmd.exe',
  linux: 'sh',
  darwin: 'bsd-sh',
  unknown: 'unknown',
});

const POSIX_UTILS = new Set([
  'grep', 'egrep', 'fgrep', 'awk', 'sed', 'wc', 'head', 'tail', 'cat', 'ls',
  'chmod', 'chown', 'touch', 'rm', 'cp', 'mv', 'uname', 'which', 'sha256sum',
  'md5sum', 'stat', 'jq', 'tr', 'cut', 'sort', 'uniq', 'xargs', 'readlink',
  'dirname', 'basename', 'mktemp', 'printf', 'export', 'unset', 'env', 'tee',
  'ln', 'diff', 'comm', 'paste', 'seq', 'yes', 'sleep', 'kill', 'pkill', 'pgrep',
]);

const SUBCOMMAND_PARENTS = new Set([
  'git', 'npm', 'npx', 'pnpm', 'yarn', 'docker', 'podman', 'kubectl', 'cargo',
  'go', 'gh', 'aws', 'gcloud', 'az', 'pip', 'uv', 'poetry', 'node', 'python',
  'python3', 'py', 'dotnet', 'mvn', 'gradle', 'bundle', 'gem', 'brew',
]);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asText(value) {
  return typeof value === 'string' ? value : '';
}

function asList(value) {
  return Array.isArray(value) ? value : [];
}

function normalizePlatform(value) {
  const raw = asText(value).trim().toLowerCase();
  if (!raw) return null;
  if (raw === 'win32' || raw === 'windows' || raw === 'win' || raw === 'win64' || raw === 'mingw' || raw === 'msys' || raw.startsWith('windows')) {
    return 'win32';
  }
  if (raw === 'darwin' || raw === 'macos' || raw === 'mac' || raw === 'osx' || raw === 'mac os' || raw === 'mac os x') {
    return 'darwin';
  }
  if (raw === 'linux' || raw === 'ubuntu' || raw === 'debian' || raw === 'fedora' || raw === 'alpine' || raw === 'wsl' || raw.startsWith('linux')) {
    return 'linux';
  }
  return null;
}

function inferPlatformFromPath(filePath) {
  const value = asText(filePath).trim();
  if (!value) return null;
  if (/^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\/\s]+\\[^\\/\s]+/.test(value)) {
    return 'win32';
  }
  if (/^\/(?:Users|Library|Applications|System|Volumes|private\/(?:tmp|var|etc))(?:\/|$)/.test(value)) {
    return 'darwin';
  }
  if (/^\/(?:home|var|etc|opt|proc|sys|srv|mnt|root|usr\/local|tmp)(?:\/|$)/.test(value)) {
    return 'linux';
  }
  return null;
}

function inferPlatformFromComputer(computer) {
  if (!isObject(computer)) return null;
  for (const field of [
    computer.platform,
    computer.os,
    computer.runtimePlatform,
    computer.hostPlatform,
    computer.system,
    computer.resources?.host?.platform,
  ]) {
    const norm = normalizePlatform(field);
    if (norm) return norm;
  }
  const shell = asText(computer.shell).trim().toLowerCase();
  if (shell) {
    if (shell.includes('cmd') || shell.includes('powershell') || shell.includes('pwsh')) return 'win32';
  }
  const probeText = Array.isArray(computer.probe)
    ? computer.probe.join(' ')
    : isObject(computer.probe)
      ? [computer.probe.command, ...asList(computer.probe.args)].join(' ')
      : asText(computer.probe);
  if (probeText) {
    if (/\b(?:cmd\.exe|powershell(?:\.exe)?|pwsh(?:\.exe)?|Get-CimInstance|wmic)\b/i.test(probeText)) return 'win32';
    if (/\b(?:vm_stat|sw_vers|sysctl\s+-n\s+hw\.|launchctl)\b/i.test(probeText)) return 'darwin';
    if (/\/proc\/(?:meminfo|cpuinfo|stat)|\bsystemctl\b|\bfree\s+-[bmk]/i.test(probeText)) return 'linux';
  }
  for (const candidate of [computer.workspace, computer.root, computer.home, computer.cwd, computer.folder]) {
    const inferred = inferPlatformFromPath(candidate);
    if (inferred) return inferred;
  }
  return null;
}

function lookupComputer(computerId, computers) {
  const id = asText(computerId).trim();
  if (!id || !computers) return null;
  if (Array.isArray(computers)) {
    return computers.find(row => isObject(row) && (row.id === id || row.computerId === id || row.name === id)) || null;
  }
  if (isObject(computers)) {
    if (isObject(computers[id])) return computers[id];
    for (const row of Object.values(computers)) {
      if (isObject(row) && (row.id === id || row.computerId === id || row.name === id)) return row;
    }
  }
  return null;
}

/**
 * Deterministically resolve the target OS platform for a contract or check.
 * Priority:
 *   1. Explicit platform argument / contract.targetPlatform / contract.platform / scope.platform
 *   2. Computer object (options.computer / contract.computer / lookup in options.computers)
 *   3. Path syntax in scope.folder, scope.cwd, scope.files, outputs[].path
 *   4. options.fallbackPlatform
 *   5. 'unknown' (fail-safe: emits no OS-mismatch false positives)
 */
function resolveTargetPlatform(input = {}) {
  const opts = isObject(input) ? input : {};
  const contract = isObject(opts.contract) ? opts.contract : opts;
  const scope = isObject(contract.scope) ? contract.scope : {};

  const explicitCandidates = [
    ['option.platform', opts.platform],
    ['option.targetPlatform', opts.targetPlatform],
    ['contract.targetPlatform', contract.targetPlatform],
    ['contract.platform', contract.platform],
    ['contract.computerPlatform', contract.computerPlatform],
    ['scope.platform', scope.platform],
    ['scope.os', scope.os],
  ];
  for (const [source, raw] of explicitCandidates) {
    const norm = normalizePlatform(raw);
    if (norm) return { platform: norm, source, shell: SHELL_BY_PLATFORM[norm] };
  }

  const computerId = opts.computerId || scope.computerId || scope.computer || contract.computerId || (typeof contract.computer === 'string' ? contract.computer : null);
  const computerRecord = (isObject(opts.computer) ? opts.computer : null)
    || (isObject(contract.computer) ? contract.computer : null)
    || lookupComputer(computerId, opts.computers);
  const fromComputer = inferPlatformFromComputer(computerRecord);
  if (fromComputer) {
    return { platform: fromComputer, source: 'computer', shell: SHELL_BY_PLATFORM[fromComputer] };
  }

  const pathCandidates = [
    ['option.scopeFolder', opts.scopeFolder],
    ['option.cwd', opts.cwd],
    ['scope.folder', scope.folder],
    ['scope.cwd', scope.cwd],
    ['scope.workspace', scope.workspace],
    ['contract.scope', typeof contract.scope === 'string' ? contract.scope : null],
    ['contract.workFolder', contract.workFolder],
    ['contract.cwd', contract.cwd],
  ];
  for (const [source, candidate] of pathCandidates) {
    const inferred = inferPlatformFromPath(candidate);
    if (inferred) return { platform: inferred, source, shell: SHELL_BY_PLATFORM[inferred] };
  }
  for (const file of asList(scope.files)) {
    const inferred = inferPlatformFromPath(file);
    if (inferred) return { platform: inferred, source: 'scope.files', shell: SHELL_BY_PLATFORM[inferred] };
  }
  for (const entry of [
    ...asList(contract.inputs),
    ...asList(contract.outputs),
    ...asList(contract.requirements?.inputs),
    ...asList(contract.requirements?.outputs),
  ]) {
    const inferred = inferPlatformFromPath(isObject(entry) ? (entry.path ?? entry.reference) : entry);
    if (inferred) return { platform: inferred, source: 'contract.io', shell: SHELL_BY_PLATFORM[inferred] };
  }

  const fallback = normalizePlatform(opts.fallbackPlatform);
  if (fallback) {
    return { platform: fallback, source: 'fallbackPlatform', shell: SHELL_BY_PLATFORM[fallback] };
  }
  return { platform: 'unknown', source: 'none', shell: SHELL_BY_PLATFORM.unknown };
}

/**
 * Strip string literal contents while preserving outer structure and tracking
 * command-position tokens cleanly so words inside quoted JS/regex arguments
 * never trigger false-positive shell-command matches.
 */
function stripQuotedBodies(command) {
  let out = '';
  let i = 0;
  let quote = null;
  while (i < command.length) {
    const ch = command[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < command.length) {
        out += '  ';
        i += 2;
        continue;
      }
      if (ch === quote) {
        out += ch;
        quote = null;
      } else {
        out += ' ';
      }
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Split an unquoted command skeleton into shell command segments at unquoted
 * operators (`&&`, `||`, `|`, `;`, `&`, `\n`), returning the leading command
 * tokens of each segment.
 */
function extractCommandHeads(stripped) {
  const segments = stripped.split(/(?:&&|\|\||[|;&\r\n])+/);
  const heads = [];
  for (const rawSeg of segments) {
    let seg = rawSeg.trim();
    if (!seg) continue;
    // Strip leading negation `!` and inline POSIX env assignments `FOO=bar`
    while (/^(?:!\s+|[A-Za-z_][A-Za-z0-9_]*=\S*\s+)/.test(seg)) {
      seg = seg.replace(/^(?:!\s+|[A-Za-z_][A-Za-z0-9_]*=\S*\s+)/, '').trim();
    }
    const parts = seg.split(/\s+/).filter(Boolean);
    if (!parts.length) continue;
    heads.push({ head: parts[0], second: parts[1] || '', parts, raw: seg });
  }
  return heads;
}

function addIssue(issues, code, severity, detail, token = null) {
  if (issues.some(item => item.code === code && item.token === token)) return;
  issues.push({ code, severity, detail, ...(token ? { token } : {}) });
}

/**
 * Encode JavaScript source into a single-line `node -e "..."` command that
 * uses ONLY `[A-Za-z0-9+/=().', ]` inside the outer double quotes.
 * Safe against cmd.exe (`%`, `!`, `^`, `&`, `|`, `<`, `>`, `'`) and POSIX sh
 * (`$`, `` ` ``, `\`, `;`, quotes) on win32, linux, and darwin.
 */
function encodePortableNodeCommand(jsSource) {
  const source = asText(jsSource);
  if (!source.trim()) throw new TypeError('jsSource must be a non-empty string');
  const b64 = Buffer.from(source, 'utf8').toString('base64');
  return `node -e "new Function('require','process',Buffer.from('${b64}','base64').toString('utf8'))(require,process)"`;
}

/**
 * Compile a declarative, OS-independent check specification into a single
 * portable command that runs identically under cmd.exe, Linux sh, and macOS sh.
 */
function compilePortableCheck(spec) {
  if (!isObject(spec) || typeof spec.kind !== 'string') {
    throw new TypeError('spec must be an object with a string kind');
  }
  const kind = spec.kind.trim();
  const requirePath = () => {
    const p = asText(spec.path).trim();
    if (!p) throw new TypeError(`${kind} requires a non-empty string path`);
    return p;
  };

  if (kind === 'file-exists') {
    const p = requirePath();
    return encodePortableNodeCommand(
      `const fs=require('fs');const s=fs.statSync(${JSON.stringify(p)});if(!s.isFile())process.exit(1);`
    );
  }
  if (kind === 'dir-exists') {
    const p = requirePath();
    return encodePortableNodeCommand(
      `const fs=require('fs');const s=fs.statSync(${JSON.stringify(p)});if(!s.isDirectory())process.exit(1);`
    );
  }
  if (kind === 'file-nonempty') {
    const p = requirePath();
    return encodePortableNodeCommand(
      `const fs=require('fs');const s=fs.statSync(${JSON.stringify(p)});if(!s.isFile()||s.size<=0)process.exit(1);`
    );
  }
  if (kind === 'file-min-bytes') {
    const p = requirePath();
    const minBytes = Number(spec.minBytes);
    if (!Number.isInteger(minBytes) || minBytes < 0) {
      throw new TypeError('file-min-bytes requires a non-negative integer minBytes');
    }
    return encodePortableNodeCommand(
      `const fs=require('fs');const s=fs.statSync(${JSON.stringify(p)});if(!s.isFile()||s.size<${minBytes})process.exit(1);`
    );
  }
  if (kind === 'file-contains') {
    const p = requirePath();
    const needle = asText(spec.needle);
    if (!needle) throw new TypeError('file-contains requires a non-empty string needle');
    const ci = Boolean(spec.caseInsensitive);
    const expr = ci
      ? `fs.readFileSync(${JSON.stringify(p)},'utf8').toLowerCase().includes(${JSON.stringify(needle.toLowerCase())})`
      : `fs.readFileSync(${JSON.stringify(p)},'utf8').includes(${JSON.stringify(needle)})`;
    return encodePortableNodeCommand(`const fs=require('fs');if(!(${expr}))process.exit(1);`);
  }
  if (kind === 'file-regex') {
    const p = requirePath();
    const pattern = asText(spec.pattern);
    if (!pattern) throw new TypeError('file-regex requires a non-empty string pattern');
    const flags = asText(spec.flags);
    // Validate regex eagerly at compile time.
    new RegExp(pattern, flags);
    return encodePortableNodeCommand(
      `const fs=require('fs');const re=new RegExp(${JSON.stringify(pattern)},${JSON.stringify(flags)});if(!re.test(fs.readFileSync(${JSON.stringify(p)},'utf8')))process.exit(1);`
    );
  }
  if (kind === 'json-valid') {
    const p = requirePath();
    const requiredKeys = asList(spec.requiredKeys).filter(k => typeof k === 'string' && k.length > 0);
    const keyCheck = requiredKeys.length
      ? `if(!d||typeof d!=='object'||Array.isArray(d))process.exit(1);for(const k of ${JSON.stringify(requiredKeys)}){if(!(k in d))process.exit(1);}`
      : '';
    return encodePortableNodeCommand(
      `const fs=require('fs');const d=JSON.parse(fs.readFileSync(${JSON.stringify(p)},'utf8'));${keyCheck}`
    );
  }
  if (kind === 'node-test-files') {
    const files = asList(spec.files).map(f => asText(f).trim()).filter(Boolean);
    if (!files.length) throw new TypeError('node-test-files requires a non-empty files array');
    for (const file of files) {
      if (/[;&|<>`$\r\n%!]/.test(file)) {
        throw new TypeError(`node-test-files path contains unsafe shell metacharacters: ${file}`);
      }
      if (!/\.(?:[cm]?js|ts)$/i.test(file)) {
        throw new TypeError(`node-test-files entries must name explicit test files (not directories): ${file}`);
      }
    }
    const concurrency = spec.concurrency !== undefined ? Number(spec.concurrency) : null;
    if (concurrency !== null && (!Number.isInteger(concurrency) || concurrency < 1)) {
      throw new TypeError('node-test-files concurrency must be a positive integer');
    }
    const parts = ['node', '--test'];
    if (concurrency !== null) parts.push(`--test-concurrency=${concurrency}`);
    for (const file of files) {
      parts.push(file.includes(' ') ? `"${file}"` : file);
    }
    return parts.join(' ');
  }

  throw new TypeError(`Unsupported portable check kind: ${kind}`);
}

function unquoteSimpleArg(token) {
  const trimmed = asText(token).trim();
  if (!trimmed) return null;
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    const inner = trimmed.slice(1, -1);
    // Reject embedded quotes or variable expansions inside translated args.
    if (inner.includes(trimmed[0])) return null;
    return inner;
  }
  if (/[\s"'`$;|&<>]/.test(trimmed)) return null;
  return trimmed;
}

function hasUnsafeShellSyntax(command) {
  const stripped = stripQuotedBodies(command);
  if (/(?:&&|\|\||[|;&<>`])|\$\(/.test(stripped)) return true;
  // POSIX sh expands $(...) and backticks even inside double quotes.
  if (/\$\([^)]*\)|`[^`]*`/.test(command)) return true;
  if (/[\r\n]/.test(command)) return true;
  return false;
}

/**
 * Safely translate unambiguous simple single-step checks into portable
 * `node -e "..."` commands. Always fails closed (`translated: null`) on
 * compound pipelines, redirections, variable expansions, or unknown syntax.
 */
function translateCheckCommand(command, targetPlatform = 'unknown') {
  const raw = asText(command).trim();
  if (!raw) return { translated: null, reason: 'empty-command' };

  // 1. Single-quoted `node [-e|--eval|--input-type=module -e] '...'` (no extra shell chaining outside the single-quoted arg)
  const nodeSingle = /^node\s+(?:(--input-type=module)\s+)?(?:-e|--eval)\s+'([^']+)'\s*$/.exec(raw);
  if (nodeSingle) {
    const isEsm = Boolean(nodeSingle[1]);
    const body = nodeSingle[2];
    // Refuse if body contains escaped single-quote shell stitching like '\''
    if (!body.includes("'")) {
      if (isEsm) {
        const esmB64 = Buffer.from(body, 'utf8').toString('base64');
        return {
          translated: `node -e "import('data:text/javascript;base64,${esmB64}').catch(e=>{console.error(e);process.exit(1)})"`,
          kind: 'node-esm-eval-single-quote',
          portable: true,
        };
      }
      return {
        translated: encodePortableNodeCommand(body),
        kind: 'node-eval-single-quote',
        portable: true,
      };
    }
  }

  if (hasUnsafeShellSyntax(raw)) {
    return { translated: null, reason: 'compound-or-redirection-not-auto-translatable' };
  }

  // 2. POSIX `test -(f|s|d|e) <path>` or `[ -(f|s|d|e) <path> ]`
  const testMatch = /^(?:test\s+|(\[\s+))-([fsde])\s+("[^"]+"|'[^']+'|\S+)\s*(\])?$/.exec(raw);
  if (testMatch) {
    const hasOpen = Boolean(testMatch[1]);
    const hasClose = Boolean(testMatch[4]);
    if (hasOpen !== hasClose) return { translated: null, reason: 'unbalanced-bracket' };
    const flag = testMatch[2];
    const filePath = unquoteSimpleArg(testMatch[3]);
    if (!filePath || /\$|%[A-Za-z_]/.test(filePath)) {
      return { translated: null, reason: 'variable-expansion-in-path' };
    }
    if (flag === 'e') {
      return {
        translated: encodePortableNodeCommand(`const fs=require('fs');if(!fs.existsSync(${JSON.stringify(filePath)}))process.exit(1);`),
        kind: 'posix-test-e',
        portable: true,
      };
    }
    const kindMap = { f: 'file-exists', s: 'file-nonempty', d: 'dir-exists' };
    return {
      translated: compilePortableCheck({ kind: kindMap[flag], path: filePath }),
      kind: `posix-test-${flag}`,
      portable: true,
    };
  }

  // 3. PowerShell `Test-Path <path> [-PathType Leaf|Container]`
  const tpMatch = /^Test-Path\s+(?:-Path\s+)?("[^"]+"|'[^']+'|\S+)(?:\s+-PathType\s+(Leaf|Container))?\s*$/i.exec(raw);
  if (tpMatch) {
    const filePath = unquoteSimpleArg(tpMatch[1]);
    if (!filePath || /\$|%[A-Za-z_]/.test(filePath)) {
      return { translated: null, reason: 'variable-expansion-in-path' };
    }
    const pathType = (tpMatch[2] || '').toLowerCase();
    if (pathType === 'leaf') {
      return { translated: compilePortableCheck({ kind: 'file-exists', path: filePath }), kind: 'powershell-test-path-leaf', portable: true };
    }
    if (pathType === 'container') {
      return { translated: compilePortableCheck({ kind: 'dir-exists', path: filePath }), kind: 'powershell-test-path-container', portable: true };
    }
    return {
      translated: encodePortableNodeCommand(`const fs=require('fs');if(!fs.existsSync(${JSON.stringify(filePath)}))process.exit(1);`),
      kind: 'powershell-test-path',
      portable: true,
    };
  }

  // 4. POSIX `grep -qF <needle> <path>` / `grep -Fq <needle> <path>` / `grep -q <literal> <path>`
  const grepMatch = /^grep\s+(-[qFi]+)\s+(?:--\s+)?("[^"]+"|'[^']+'|\S+)\s+("[^"]+"|'[^']+'|\S+)\s*$/.exec(raw);
  if (grepMatch) {
    const flags = grepMatch[1];
    if (!flags.includes('q')) return { translated: null, reason: 'non-quiet-grep' };
    const needle = unquoteSimpleArg(grepMatch[2]);
    const filePath = unquoteSimpleArg(grepMatch[3]);
    if (!needle || !filePath || /\$|%[A-Za-z_]/.test(filePath)) {
      return { translated: null, reason: 'unsupported-grep-args' };
    }
    const ci = flags.includes('i');
    if (flags.includes('F') || !/[.*+?^${}()|[\]\\]/.test(needle)) {
      return {
        translated: compilePortableCheck({ kind: 'file-contains', path: filePath, needle, caseInsensitive: ci }),
        kind: 'posix-grep-fixed',
        portable: true,
      };
    }
    return {
      translated: compilePortableCheck({ kind: 'file-regex', path: filePath, pattern: needle, flags: ci ? 'i' : '' }),
      kind: 'posix-grep-regex',
      portable: true,
    };
  }

  return { translated: null, reason: `no-safe-translation-for-${normalizePlatform(targetPlatform) || 'target'}` };
}

function splitTopLevelAndChain(command) {
  const s = asText(command).trim();
  if (!s || /[\r\n]|\$\([^)]*\)|`[^`]*`/.test(s)) return null;
  const parts = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      cur += ch;
      if (quote === '"' && ch === '\\' && i + 1 < s.length) {
        cur += s[++i];
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '&' && s[i + 1] === '&') {
      if (!cur.trim()) return null;
      parts.push(cur.trim());
      cur = '';
      i += 1;
      continue;
    }
    if (ch === '|' || ch === ';' || ch === '<' || ch === '>' || ch === '&') {
      return null;
    }
    cur += ch;
  }
  if (quote || !cur.trim()) return null;
  parts.push(cur.trim());
  return parts;
}

function unescapeSafeDoubleQuotedBody(rawBody) {
  if (typeof rawBody !== 'string') return null;
  let out = '';
  for (let i = 0; i < rawBody.length; i++) {
    const ch = rawBody[i];
    if (ch === '\\') {
      if (i + 1 >= rawBody.length) return null;
      const nxt = rawBody[++i];
      if (nxt === '"' || nxt === '\\' || nxt === '$' || nxt === '`') out += nxt;
      else out += '\\' + nxt;
      continue;
    }
    if (ch === '$' || ch === '`') return null;
    out += ch;
  }
  return out;
}

function isSafeRelativeDirArg(dirArg) {
  if (typeof dirArg !== 'string' || !dirArg.trim()) return false;
  const d = dirArg.trim();
  if (d.startsWith('/') || d.startsWith('~') || /^[A-Za-z]:/.test(d) || /\$|%[A-Za-z_]|[\x00-\x1f]/.test(d)) return false;
  const parts = d.split(/[\\/]+/);
  return parts.every(p => p && p !== '..' && !p.includes(':'));
}

function parseEnvPrefix(rawText) {
  let rest = asText(rawText).trim();
  const envPairs = {};
  while (rest) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(?:"([^"\\$]*)"|'([^']*)'|([^\s"';&|<>$`]+))\s+([\s\S]+)$/.exec(rest);
    if (!m) break;
    envPairs[m[1]] = m[2] ?? m[3] ?? m[4] ?? '';
    rest = m[5].trim();
  }
  return { envPairs, rest };
}

function compileHeredocToPortable(rawCommand) {
  let working = asText(rawCommand).trim();
  if (!working || !working.includes('<<') || !working.includes('\n')) return null;
  let cdPrefixSnippet = '';
  const leadCd = /^cd\s+("[^"]+"|'[^']+'|[^\s"';&|<>$`]+)\s*&&\s*([\s\S]+)$/.exec(working);
  if (leadCd) {
    const cdTarget = unquoteSimpleArg(leadCd[1]);
    if (!isSafeRelativeDirArg(cdTarget)) return null;
    cdPrefixSnippet = `process.chdir(${JSON.stringify(cdTarget)});`;
    working = leadCd[2].trim();
  }
  const { envPairs, rest } = parseEnvPrefix(working);
  const envPrefix = Object.keys(envPairs).length > 0
    ? `const childEnv={...process.env,...${JSON.stringify(envPairs)}};`
    : 'const childEnv=process.env;';

  const pyHere = /^(?:python3|python)((?:\s+-[ISBsuE]+)*)\s+(?:-\s*)?<<-?\s*(?:'([A-Za-z0-9_]+)'|"([A-Za-z0-9_]+)"|([A-Za-z0-9_]+))[ \t]*\r?\n([\s\S]*?)\r?\n([A-Za-z0-9_]+)[ \t]*$/.exec(rest);
  if (pyHere) {
    const delim = pyHere[2] || pyHere[3] || pyHere[4];
    const closing = pyHere[6];
    const literalQuoted = Boolean(pyHere[2] || pyHere[3]);
    const body = pyHere[5];
    if (delim && delim === closing && (literalQuoted || !/[\$`]/.test(body))) {
      const flags = (pyHere[1] || '').trim().split(/\s+/).filter(Boolean);
      const pyB64 = Buffer.from(body + '\n', 'utf8').toString('base64');
      const snippet = `{${cdPrefixSnippet}${envPrefix}const cp=require('child_process');const flags=${JSON.stringify(flags)};const code=Buffer.from('${pyB64}','base64').toString('utf8');let ok=false;for(const c of [['python3',[...flags,'-']],['python',[...flags,'-']],['py',['-3',...flags,'-']]]){const r=cp.spawnSync(c[0],c[1],{input:code,stdio:['pipe','inherit','inherit'],env:childEnv,windowsHide:true});if(!r.error&&r.status!==9009){if(r.status!==0)process.exit(r.status??1);ok=true;break;}}if(!ok)process.exit(1);}`;
      return { translated: encodePortableNodeCommand(snippet), kind: 'python-heredoc-portable', portable: true };
    }
  }

  const nodeHere = /^node((?:\s+(?:--input-type=module|--no-warnings))*)\s+(?:-\s*)?<<-?\s*(?:'([A-Za-z0-9_]+)'|"([A-Za-z0-9_]+)"|([A-Za-z0-9_]+))[ \t]*\r?\n([\s\S]*?)\r?\n([A-Za-z0-9_]+)[ \t]*$/.exec(rest);
  if (nodeHere) {
    const delim = nodeHere[2] || nodeHere[3] || nodeHere[4];
    const closing = nodeHere[6];
    const literalQuoted = Boolean(nodeHere[2] || nodeHere[3]);
    const body = nodeHere[5];
    if (delim && delim === closing && (literalQuoted || !/[\$`]/.test(body))) {
      const flags = (nodeHere[1] || '').trim().split(/\s+/).filter(Boolean);
      const jsB64 = Buffer.from(body + '\n', 'utf8').toString('base64');
      const snippet = `{${cdPrefixSnippet}${envPrefix}const cp=require('child_process');const r=cp.spawnSync(process.execPath,[...${JSON.stringify(flags)},'-'],{input:Buffer.from('${jsB64}','base64').toString('utf8'),stdio:['pipe','inherit','inherit'],env:childEnv,windowsHide:true});if(r.status!==0)process.exit(r.status??1);}`;
      return { translated: encodePortableNodeCommand(snippet), kind: 'node-heredoc-portable', portable: true };
    }
  }
  return null;
}

function compileSingleStepToJsSnippet(rawStep) {
  const { envPairs, rest: step } = parseEnvPrefix(rawStep);
  const hasEnv = Object.keys(envPairs).length > 0;
  if (!hasEnv && (step === 'true' || step === ':')) return '{}';
  if (!hasEnv) {
    const cdMatch = /^cd\s+("[^"]+"|'[^']+'|[^\s"';&|<>$`]+)\s*$/.exec(step);
    if (cdMatch) {
      const cdTarget = unquoteSimpleArg(cdMatch[1]);
      if (isSafeRelativeDirArg(cdTarget)) {
        return `{process.chdir(${JSON.stringify(cdTarget)});}`;
      }
      return null;
    }
  }
  const singleTr = translateCheckCommand(step, 'win32');
  if (singleTr.translated) {
    const b64Match = /^node -e "new Function\('require','process',Buffer\.from\('([A-Za-z0-9+/=]+)','base64'\)\.toString\('utf8'\)\)\(require,process\)"$/.exec(singleTr.translated);
    if (b64Match) {
      const envPrefix = hasEnv ? `const childEnv={...process.env,...${JSON.stringify(envPairs)}};` : 'const childEnv=process.env;';
      return `{${envPrefix}const r=require('child_process').spawnSync(process.execPath,['-e',Buffer.from('${b64Match[1]}','base64').toString('utf8')],{stdio:'inherit',env:childEnv,windowsHide:true});if(r.status!==0)process.exit(r.status??1);}`;
    }
    const esmMatch = /^node -e "(import\('data:text\/javascript;base64,[A-Za-z0-9+/=]+'\)\.catch\(e=>\{console\.error\(e\);process\.exit\(1\)\}\))"$/.exec(singleTr.translated);
    if (esmMatch) {
      const envPrefix = hasEnv ? `const childEnv={...process.env,...${JSON.stringify(envPairs)}};` : 'const childEnv=process.env;';
      return `{${envPrefix}const r=require('child_process').spawnSync(process.execPath,['-e',${JSON.stringify(esmMatch[1])}],{stdio:'inherit',env:childEnv,windowsHide:true});if(r.status!==0)process.exit(r.status??1);}`;
    }
  }
  const nodeDblEval = /^node\s+(?:(--input-type=module)\s+)?(?:-e|--eval)\s+"((?:[^"\\$`]|\\.)*)"\s*$/.exec(step);
  if (nodeDblEval) {
    const isEsm = Boolean(nodeDblEval[1]);
    const body = unescapeSafeDoubleQuotedBody(nodeDblEval[2]);
    if (body !== null) {
      const envPrefix = hasEnv ? `const childEnv={...process.env,...${JSON.stringify(envPairs)}};` : 'const childEnv=process.env;';
      if (isEsm) {
        const esmB64 = Buffer.from(body, 'utf8').toString('base64');
        const imp = `import('data:text/javascript;base64,${esmB64}').catch(e=>{console.error(e);process.exit(1)})`;
        return `{${envPrefix}const r=require('child_process').spawnSync(process.execPath,['-e',${JSON.stringify(imp)}],{stdio:'inherit',env:childEnv,windowsHide:true});if(r.status!==0)process.exit(r.status??1);}`;
      }
      const jsB64 = Buffer.from(body, 'utf8').toString('base64');
      return `{${envPrefix}const r=require('child_process').spawnSync(process.execPath,['-e',Buffer.from('${jsB64}','base64').toString('utf8')],{stdio:'inherit',env:childEnv,windowsHide:true});if(r.status!==0)process.exit(r.status??1);}`;
    }
  }
  const nodeExec = /^node\s+((?:"[^"]+"|'[^']+'|[A-Za-z0-9_./=-]+)(?:\s+(?:"[^"]+"|'[^']+'|[A-Za-z0-9_./=-]+))*)\s*$/.exec(step);
  if (nodeExec) {
    const rawTokens = nodeExec[1].match(/"[^"]+"|'[^']+'|\S+/g) || [];
    const args = rawTokens.map(unquoteSimpleArg);
    if (args.length >= 1 && args.every(a => a !== null && !/\$|%[A-Za-z_]/.test(a)) && !args.some(a => a.startsWith('/'))) {
      const envPrefix = hasEnv ? `const childEnv={...process.env,...${JSON.stringify(envPairs)}};` : 'const childEnv=process.env;';
      return `{${envPrefix}const r=require('child_process').spawnSync(process.execPath,${JSON.stringify(args)},{stdio:'inherit',env:childEnv,windowsHide:true});if(r.status!==0)process.exit(r.status??1);}`;
    }
  }
  const pyInlineSingle = /^(?:python3|python)((?:\s+-[ISBsuE]+)*)\s+-c\s+'([^']*)'\s*$/.exec(step);
  if (pyInlineSingle && !pyInlineSingle[2].includes("'")) {
    const flags = (pyInlineSingle[1] || '').trim().split(/\s+/).filter(Boolean);
    const pyB64 = Buffer.from(pyInlineSingle[2], 'utf8').toString('base64');
    const envPrefix = hasEnv ? `const childEnv={...process.env,...${JSON.stringify(envPairs)}};` : 'const childEnv=process.env;';
    return `{${envPrefix}const cp=require('child_process');const flags=${JSON.stringify(flags)};const code=Buffer.from('${pyB64}','base64').toString('utf8');let ok=false;for(const c of [['python3',[...flags,'-c',code]],['python',[...flags,'-c',code]],['py',['-3',...flags,'-c',code]]]){const r=cp.spawnSync(c[0],c[1],{stdio:'inherit',env:childEnv,windowsHide:true});if(!r.error&&r.status!==9009){if(r.status!==0)process.exit(r.status??1);ok=true;break;}}if(!ok)process.exit(1);}`;
  }
  const pyInlineDbl = /^(?:python3|python)((?:\s+-[ISBsuE]+)*)\s+-c\s+"((?:[^"\\$`]|\\.)*)"\s*$/.exec(step);
  if (pyInlineDbl) {
    const body = unescapeSafeDoubleQuotedBody(pyInlineDbl[2]);
    if (body !== null) {
      const flags = (pyInlineDbl[1] || '').trim().split(/\s+/).filter(Boolean);
      const pyB64 = Buffer.from(body, 'utf8').toString('base64');
      const envPrefix = hasEnv ? `const childEnv={...process.env,...${JSON.stringify(envPairs)}};` : 'const childEnv=process.env;';
      return `{${envPrefix}const cp=require('child_process');const flags=${JSON.stringify(flags)};const code=Buffer.from('${pyB64}','base64').toString('utf8');let ok=false;for(const c of [['python3',[...flags,'-c',code]],['python',[...flags,'-c',code]],['py',['-3',...flags,'-c',code]]]){const r=cp.spawnSync(c[0],c[1],{stdio:'inherit',env:childEnv,windowsHide:true});if(!r.error&&r.status!==9009){if(r.status!==0)process.exit(r.status??1);ok=true;break;}}if(!ok)process.exit(1);}`;
    }
  }
  const pyScript = /^(?:python3|python)\s+((?:"[^"]+"|'[^']+'|[A-Za-z0-9_./-]+)(?:\s+(?:"[^"]+"|'[^']+'|[A-Za-z0-9_./=-]+))*)\s*$/.exec(step);
  if (pyScript) {
    const rawTokens = pyScript[1].match(/"[^"]+"|'[^']+'|\S+/g) || [];
    const args = rawTokens.map(unquoteSimpleArg);
    if (args.length >= 1 && args.every(a => a !== null && !/\$|%[A-Za-z_]/.test(a)) && !args.some(a => a.startsWith('/'))) {
      const envPrefix = hasEnv ? `const childEnv={...process.env,...${JSON.stringify(envPairs)}};` : 'const childEnv=process.env;';
      return `{${envPrefix}const cp=require('child_process');const a=${JSON.stringify(args)};let ok=false;for(const c of [['python3',a],['python',a],['py',['-3',...a]]]){const r=cp.spawnSync(c[0],c[1],{stdio:'inherit',env:childEnv,windowsHide:true});if(!r.error&&r.status!==9009){if(r.status!==0)process.exit(r.status??1);ok=true;break;}}if(!ok)process.exit(1);}`;
    }
  }
  return null;
}

function compileCheckForWin32Dispatch(command, depth = 0) {
  const single = translateCheckCommand(command, 'win32');
  if (single.translated) return single;
  const trimmed = asText(command).trim();
  if (depth < 2) {
    const shWrapSingle = /^(?:\/(?:usr\/)?bin\/)?(?:ba|da)?sh\s+-c\s+'([^']+)'\s*$/.exec(trimmed);
    if (shWrapSingle && !/\$\([^)]*\)|`[^`]*`/.test(shWrapSingle[1])) {
      const inner = compileCheckForWin32Dispatch(shWrapSingle[1], depth + 1);
      if (inner && inner.translated) return { ...inner, kind: `sh-wrapped-${inner.kind}` };
    }
    const shWrapDbl = /^(?:\/(?:usr\/)?bin\/)?(?:ba|da)?sh\s+-c\s+"((?:[^"\\$`]|\\.)*)"\s*$/.exec(trimmed);
    if (shWrapDbl) {
      const unescaped = unescapeSafeDoubleQuotedBody(shWrapDbl[1]);
      if (unescaped !== null) {
        const inner = compileCheckForWin32Dispatch(unescaped, depth + 1);
        if (inner && inner.translated) return { ...inner, kind: `sh-wrapped-${inner.kind}` };
      }
    }
  }
  const heredocCompiled = compileHeredocToPortable(trimmed);
  if (heredocCompiled) return heredocCompiled;
  const segments = splitTopLevelAndChain(trimmed);
  if (!segments || !segments.length) return { translated: null, reason: 'untranslatable-for-win32-dispatch' };
  const snippets = [];
  for (const seg of segments) {
    const compiled = compileSingleStepToJsSnippet(seg);
    if (!compiled) return { translated: null, reason: 'untranslatable-segment-for-win32-dispatch' };
    snippets.push(compiled);
  }
  return {
    translated: encodePortableNodeCommand(snippets.join('')),
    kind: segments.length > 1 ? 'compound-and-chain-portable' : 'inline-env-portable',
    portable: true,
  };
}

function analyzeForWin32(command, stripped, heads, issues) {
  // 1. Single-quoted inline script for node/python (cmd.exe does not strip single quotes)
  const singleInline = /\b(node|python|python3|py)\s+(?:-[ec]|--eval)\s+'/.exec(command);
  if (singleInline) {
    addIssue(
      issues,
      'win32-single-quoted-inline',
      'error',
      `cmd.exe does not strip single quotes around \`${singleInline[1]} -e '...'\`; use double quotes or a portable base64 \`node -e "..."\` command.`,
      singleInline[0].trim()
    );
  }

  // 2. Unquoted semicolon command separator (cmd.exe uses `&` or `&&`, never `;`)
  if (/;/.test(stripped)) {
    addIssue(
      issues,
      'posix-semicolon-chain',
      'error',
      'Unquoted `;` is not a command separator in Windows cmd.exe; use `&&` or a single `node -e "..."` check.',
      ';'
    );
  }

  // 3. POSIX `/dev/null`
  if (/(?:^|[\s><&|])\/dev\/null\b/.test(stripped)) {
    addIssue(
      issues,
      'posix-dev-null',
      'error',
      '`/dev/null` does not exist in Windows cmd.exe (use `NUL` on Windows, or avoid shell redirection with a portable `node -e` check).',
      '/dev/null'
    );
  }

  // 4. POSIX command substitution `$(...)` or backticks
  if (/\$\([^)]+\)/.test(stripped)) {
    addIssue(
      issues,
      'posix-subshell-syntax',
      'error',
      'POSIX `$(...)` command substitution is unsupported in Windows cmd.exe.',
      '$(...)'
    );
  }
  if (/`[^`]+`/.test(stripped)) {
    addIssue(
      issues,
      'posix-subshell-syntax',
      'error',
      'POSIX backtick command substitution is unsupported in Windows cmd.exe.',
      '`...`'
    );
  }

  // 5. POSIX `$VAR` / `${VAR}` outside quoted strings
  const envMatch = /\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)/.exec(stripped);
  if (envMatch) {
    addIssue(
      issues,
      'posix-env-var-syntax',
      'error',
      `POSIX environment expansion \`${envMatch[0]}\` is not expanded by Windows cmd.exe; read \`process.env\` inside \`node -e\` instead.`,
      envMatch[0]
    );
  }

  // 6. Inspect every shell command head
  for (const seg of heads) {
    const head = seg.head;
    const lower = head.toLowerCase();

    if (/^(?:\/(?:usr\/)?bin\/)?(?:ba|da|z)?sh$/.test(lower)) {
      addIssue(
        issues,
        'posix-shell-invocation',
        'error',
        `POSIX shell \`${head}\` is not guaranteed available under Windows cmd.exe; use a portable \`node -e\` check.`,
        head
      );
      continue;
    }

    if (lower === 'test' && /^-[efdsrwxnzL]$/.test(seg.second)) {
      addIssue(
        issues,
        'posix-test-bracket',
        'error',
        `POSIX \`test ${seg.second}\` does not exist in Windows cmd.exe; use a portable \`node -e\` filesystem check.`,
        `test ${seg.second}`
      );
      continue;
    }

    if (head === '[' || head === '[[') {
      addIssue(
        issues,
        'posix-test-bracket',
        'error',
        `POSIX test syntax \`${head} ...\` is unsupported in Windows cmd.exe; use a portable \`node -e\` check.`,
        head
      );
      continue;
    }

    if (lower === 'find' && seg.parts.some(p => /^-(?:name|iname|type|maxdepth|mindepth|exec|print|regex)$/.test(p))) {
      addIssue(
        issues,
        'posix-find-flags',
        'error',
        'POSIX `find -name/-type` fails on Windows because Windows `find.exe` searches text inside files; use `node -e` with `fs.readdirSync`.',
        'find'
      );
      continue;
    }

    if (lower === 'python3') {
      addIssue(
        issues,
        'win32-python3-command',
        'error',
        '`python3` is commonly absent or bound to the Store alias on Windows; prefer `node -e` for portable verification checks.',
        'python3'
      );
      continue;
    }

    if (POSIX_UTILS.has(lower)) {
      addIssue(
        issues,
        'posix-builtin-or-util',
        'error',
        `POSIX utility \`${head}\` is not built into Windows cmd.exe; use a portable \`node -e\` check instead.`,
        head
      );
      continue;
    }

    // Inline POSIX env assignment at start of segment e.g. `FOO=1 node ...`
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(seg.raw)) {
      addIssue(
        issues,
        'posix-inline-env',
        'error',
        'Inline `VAR=value command` syntax is unsupported in Windows cmd.exe.',
        seg.raw.split(/\s+/)[0]
      );
    }
  }

  // Also check raw command for inline `VAR=val cmd` that extractCommandHeads stripped
  if (/(?:^|&&|\|\||[|&])\s*[A-Za-z_][A-Za-z0-9_]*=\S*\s+[A-Za-z0-9_./-]+/.test(stripped)) {
    addIssue(
      issues,
      'posix-inline-env',
      'error',
      'Inline POSIX `VAR=value command` prefix is unsupported in Windows cmd.exe.',
      'VAR=value'
    );
  }

  // 7. POSIX absolute paths (outside base64 payload)
  const posixPath = /(?:^|[\s"'=(])(\/(?:home|tmp|var|etc|opt|usr|proc|Users|Library)\/[^\s"'`;&|]+)/.exec(command);
  if (posixPath) {
    addIssue(
      issues,
      'posix-abs-path-on-win32',
      'error',
      `POSIX absolute path \`${posixPath[1]}\` cannot resolve on Windows; use a path relative to the workspace or the Windows path.`,
      posixPath[1]
    );
  }
}

function analyzeWindowsConstructsOnPosix(command, stripped, heads, platform, issues) {
  for (const seg of heads) {
    const head = seg.head;
    const lower = head.toLowerCase();

    if (lower === 'cmd' || lower === 'cmd.exe' || lower === 'powershell' || lower === 'powershell.exe' || lower === 'pwsh.exe') {
      addIssue(
        issues,
        'windows-shell-invocation',
        'error',
        `Windows shell \`${head}\` is unavailable on ${platform}; use POSIX sh or a portable \`node -e\` check.`,
        head
      );
      continue;
    }

    if (/^(?:test-path|get-content|set-content|select-string|get-childitem|remove-item|out-file|findstr|where\.exe|xcopy|robocopy)$/i.test(head)) {
      addIssue(
        issues,
        'windows-cmdlet-or-builtin',
        'error',
        `Windows command \`${head}\` is unavailable on ${platform}; use a portable \`node -e\` check.`,
        head
      );
      continue;
    }

    if ((lower === 'del' && seg.parts.some(p => /^\/[fqsa]/i.test(p)))
      || (lower === 'dir' && seg.parts.some(p => /^\/[bs]/i.test(p)))
      || (lower === 'copy' && seg.parts.some(p => /^\/y$/i.test(p)))) {
      addIssue(
        issues,
        'windows-cmdlet-or-builtin',
        'error',
        `Windows cmd builtin \`${head} ${seg.second}\` is invalid on ${platform}.`,
        `${head} ${seg.second}`
      );
    }
  }

  // Windows `>nul` / `2>nul` creates a literal file named `nul` on POSIX!
  const nulRedir = /[12]?>\s*nul\b/i.exec(stripped);
  if (nulRedir) {
    addIssue(
      issues,
      'windows-nul-redirect',
      'error',
      `Windows redirection \`${nulRedir[0]}\` creates a literal \`nul\` file on ${platform}; use \`/dev/null\` or a portable \`node -e\` check.`,
      nulRedir[0]
    );
  }

  // Windows `%VAR%` or `$env:VAR`
  const winEnv = /%[A-Za-z_][A-Za-z0-9_]*%|\$env:[A-Za-z_][A-Za-z0-9_]*/i.exec(stripped);
  if (winEnv) {
    addIssue(
      issues,
      'windows-env-var-syntax',
      'error',
      `Windows environment syntax \`${winEnv[0]}\` is not expanded by ${platform} sh.`,
      winEnv[0]
    );
  }

  // Windows drive-letter or UNC paths
  const drivePath = /(?:^|[\s"'=(])([A-Za-z]:[\\/][^\s"'`;&|]*|\\\\[A-Za-z0-9._-]+\\[^\s"'`;&|]+)/.exec(command);
  if (drivePath) {
    addIssue(
      issues,
      'windows-drive-path',
      'error',
      `Windows path \`${drivePath[1]}\` cannot resolve on ${platform}; use a relative workspace path or a ${platform} path.`,
      drivePath[1]
    );
  }
}

function analyzeGnuConstructsOnDarwin(command, stripped, heads, issues) {
  for (const seg of heads) {
    const head = seg.head;
    const lower = head.toLowerCase();

    if (lower === 'stat' && seg.parts.some(p => p === '-c' || p.startsWith('-c') || p === '--format' || p.startsWith('--format=') || p === '--printf')) {
      addIssue(
        issues,
        'gnu-only-stat',
        'error',
        'GNU `stat -c/--format` fails on macOS BSD `stat` (which uses `-f`); use a portable `node -e` `fs.statSync` check.',
        'stat -c'
      );
    }

    if (lower === 'sed' && seg.parts.some(p => /^--in-place/.test(p) || /^-[a-zA-Z]*i$/.test(p))) {
      // macOS BSD `sed -i` requires an explicit backup argument like `sed -i ''`
      const iIdx = seg.parts.findIndex(p => /^-[a-zA-Z]*i$/.test(p));
      const nextRaw = iIdx >= 0 ? (seg.parts[iIdx + 1] || '') : '';
      const hasExplicitEmptySuffix = /\bsed\s+(?:-[a-zA-Z]*i)\s+(?:''|"")/.test(command);
      if (!hasExplicitEmptySuffix && (seg.parts.some(p => /^--in-place/.test(p)) || !nextRaw.startsWith("''"))) {
        addIssue(
          issues,
          'gnu-only-sed-inplace',
          'error',
          'GNU `sed -i` without a backup extension fails on macOS BSD `sed` (which requires `sed -i \'\'`); use `node -e` instead.',
          'sed -i'
        );
      }
    }

    if (lower === 'date' && seg.parts.some(p => p === '-d' || p.startsWith('--date'))) {
      addIssue(
        issues,
        'gnu-only-date-d',
        'error',
        'GNU `date -d/--date` fails on macOS BSD `date`; use `node -e` `Date` parsing instead.',
        'date -d'
      );
    }

    if (lower === 'grep' && seg.parts.some(p => /^-[a-zA-Z]*P/.test(p) || p === '--perl-regexp')) {
      addIssue(
        issues,
        'gnu-only-grep-pcre',
        'error',
        'GNU `grep -P` is unsupported on stock macOS BSD `grep`; use `grep -E` or a portable `node -e` RegExp check.',
        'grep -P'
      );
    }

    if (lower === 'sha256sum' || lower === 'md5sum') {
      addIssue(
        issues,
        'gnu-only-checksum',
        'error',
        `\`${head}\` is not installed on stock macOS (macOS ships \`shasum -a 256\` / \`md5\`); use \`node -e\` \`crypto.createHash\`.`,
        head
      );
    }

    if (lower === 'timeout') {
      addIssue(
        issues,
        'gnu-only-timeout',
        'error',
        'GNU `timeout` is not installed on stock macOS; use the contract check `timeoutSeconds` field instead.',
        'timeout'
      );
    }

    if (lower === 'free' || lower === 'ss') {
      addIssue(
        issues,
        'linux-only-proc-tool',
        'error',
        `Linux tool \`${head}\` is unavailable on macOS; use \`vm_stat\`/\`lsof\` or a portable \`node -e\` \`os\` check.`,
        head
      );
    }

    if (lower === 'xargs' && seg.parts.some(p => /^-[a-zA-Z]*r/.test(p) || p === '--no-run-if-empty')) {
      addIssue(
        issues,
        'gnu-only-xargs-r',
        'error',
        'GNU `xargs -r` is non-portable on older macOS BSD `xargs`; avoid `-r` or use `node -e`.',
        'xargs -r'
      );
    }

    if (lower === 'readlink' && seg.parts.some(p => /^-[a-zA-Z]*e/.test(p) || p === '--canonicalize-existing')) {
      addIssue(
        issues,
        'gnu-only-readlink',
        'error',
        'GNU `readlink -e/--canonicalize-existing` fails on macOS BSD `readlink`; use `node -e` `fs.realpathSync`.',
        'readlink -e'
      );
    }
  }

  const procHit = /(\/proc\/(?:meminfo|cpuinfo|loadavg|stat|uptime|self|\d+))\b/.exec(command);
  if (procHit) {
    addIssue(
      issues,
      'linux-only-proc-path',
      'error',
      `Linux procfs path \`${procHit[1]}\` does not exist on macOS; use \`node -e\` \`os\` module or \`vm_stat\`.`,
      procHit[1]
    );
  }
}

/**
 * Analyze one Fleet completion check against a resolved target platform.
 */
function analyzeCheckForPlatform(check, platformInput) {
  const checkObj = isObject(check) ? check : { id: 'check', command: asText(check) };
  const checkId = String(checkObj.id ?? 'check');
  const command = asText(checkObj.command).trim();
  const platform = normalizePlatform(platformInput) || 'unknown';
  const shell = SHELL_BY_PLATFORM[platform] || 'unknown';

  if (!command || platform === 'unknown') {
    return {
      schema: SCHEMA,
      checkId,
      platform,
      shell,
      compatible: true,
      issues: [],
      suggestedCommand: null,
      translationReason: platform === 'unknown' ? 'unknown-target-platform' : 'no-command',
    };
  }

  const stripped = stripQuotedBodies(command);
  const heads = extractCommandHeads(stripped);
  const issues = [];

  if (platform === 'win32') {
    analyzeForWin32(command, stripped, heads, issues);
  } else if (platform === 'linux') {
    analyzeWindowsConstructsOnPosix(command, stripped, heads, 'linux', issues);
  } else if (platform === 'darwin') {
    analyzeWindowsConstructsOnPosix(command, stripped, heads, 'darwin', issues);
    analyzeGnuConstructsOnDarwin(command, stripped, heads, issues);
  }

  // Guard: ensure subcommand parents like `git rm` / `npm test` did not mis-fire
  const compatible = issues.length === 0;
  let suggestedCommand = null;
  let translationReason = null;
  if (!compatible) {
    const hasUnrebasedPosixPath = platform === 'win32' && issues.some(r => r && r.code === 'posix-abs-path-on-win32');
    const tr = hasUnrebasedPosixPath ? { translated: null, reason: 'posix-abs-path-on-win32' } : translateCheckCommand(command, platform);
    if (tr.translated) {
      suggestedCommand = tr.translated;
      translationReason = tr.kind;
    } else if (platform === 'win32' && !hasUnrebasedPosixPath) {
      const compiled = compileCheckForWin32Dispatch(command);
      if (compiled && compiled.translated) {
        suggestedCommand = compiled.translated;
        translationReason = compiled.kind || 'win32-compiled';
      } else {
        translationReason = tr.reason;
      }
    } else {
      translationReason = tr.reason;
    }
  }

  return {
    schema: SCHEMA,
    checkId,
    platform,
    shell,
    compatible,
    issues,
    suggestedCommand,
    translationReason,
  };
}

function collectContractChecks(contract) {
  const checks = [];
  const seenIds = new Set();
  const grab = rows => {
    for (const check of asList(rows)) {
      if (!isObject(check)) continue;
      const id = typeof check.id === 'string' && check.id ? check.id : null;
      if (id && seenIds.has(id)) continue;
      if (id) seenIds.add(id);
      checks.push(check);
    }
  };
  grab(contract?.checks);
  grab(contract?.requirements?.checks);
  for (const row of asList(contract?.catalog)) {
    if (isObject(row) && (row.semantics?.kind === 'task' || row.role === 'task' || row.kind === 'task' || isObject(row.semantics?.completion))) {
      grab(row.semantics?.completion?.checks);
    }
  }
  return checks;
}

const CANONICAL_PLATFORMS = Object.freeze(['linux', 'win32', 'darwin']);
const PROSE_REASON_KINDS = new Set(['windows-prose-path', 'posix-prose-path', 'posix-system-prose', 'windows-system-prose']);
const POSIX_PROSE_PATH_RE = /(?:^|[\s"'`=(])(\/(?:home|opt|srv|etc|var|proc|sys|run|dev|boot|bin|sbin|usr|root|bigdata|Users|Library)\/[A-Za-z0-9_./-]+)/;
const POSIX_SYSTEM_PATH_RE = /(?:^|[\s"'`=(])(\/(?:etc|proc|sys|run|dev|boot|sbin|bin|usr|opt|var|bigdata|srv|root)\/[^\s"'`),;]+)/;
const POSIX_SYSTEM_CMD_RE = /\b(?:systemctl|journalctl|squeue|sacct|sbatch|scontrol|scancel|slurm|module\s+load|systemd-run|apt-get|dpkg|yum|dnf|pacman|udevadm|iptables|nft|lsblk|dmesg|chroot|bwrap|unshare|local\s+bash|run\s+bash|bash\s+-[a-z]*c\b|sh\s+-c\b|pinned\s+ssh\b|ssh\s+(?:-[a-zA-Z0-9]+\s+)*[a-zA-Z0-9._@-]+)\b/i;
// Concrete drive/UNC paths or %ENVVAR%\subpath paths in prose act as platform preferences.
const WIN32_PROSE_PATH_RE = /(?:^|[\s"'`=(])([A-Za-z]:\\[A-Za-z0-9_.\\/-]+|\\\\[A-Za-z0-9._-]+\\[A-Za-z0-9_.\\/-]+|%(?:LOCALAPPDATA|APPDATA|USERPROFILE|PROGRAMDATA|PROGRAMFILES(?:\(X86\))?|SYSTEMROOT|WINDIR|TEMP|TMP)%[\\/][A-Za-z0-9_.\\/-]+)/i;
const WIN32_SYSTEM_PATH_RE = /(?:^|[\s"'`=(])([A-Za-z]:\\(?:Windows|Program Files(?: \(x86\))?|ProgramData)\\[^\s"'`),;]+)/i;
const WIN32_SYSTEM_CMD_RE = /\b(?:powershell(?:\.exe)?|pwsh(?:\.exe)?|cmd\.exe|schtasks(?:\.exe)?|reg\.exe|wmic(?:\.exe)?|icacls|netsh|Get-CimInstance|Get-Service|Start-Service|Stop-Service|Restart-Service|Get-ScheduledTask|Register-ScheduledTask|Get-WinEvent|Get-Process)\b/i;
const EXPLICIT_HOST_BOUND_PROSE_RE = /\b(?:(?:you\s+are|i\s+am|currently|strictly|pinned\s+to)\s+)?(?:running|executing|working)\s+directly\s+on\s+[A-Za-z0-9._-]+\b|\b(?:strictly|only|directly)\s+on\s+(?:this\s+)?(?:linux|windows|local)\s+(?:host|machine|computer|box)\b|\bdo\s+not\s+(?:spill|reroute|offload|emit\s+any\s+teharness\s+reach)\b/i;

function isStandaloneScopePath(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 260) return false;
  if (/[\r\n]|[,;!?]|\.\s|\s(?:and|or|to|for|with|without|in|on|from|then|only|do|not)\s/i.test(trimmed)) {
    return false;
  }
  return true;
}

function evaluateContractPlatformCompatibility(contract, candidatePlatforms = CANONICAL_PLATFORMS) {
  const c = isObject(contract) ? contract : {};
  const scope = isObject(c.scope) ? c.scope : {};
  const platforms = [...new Set(asList(candidatePlatforms).map(normalizePlatform).filter(Boolean))];
  const reasonsByPlatform = Object.fromEntries(platforms.map(p => [p, []]));

  // 1. Explicit platform declarations
  let explicitPlatform = null;
  for (const raw of [c.targetPlatform, c.platform, c.computerPlatform, scope.platform, scope.os]) {
    const norm = normalizePlatform(raw);
    if (norm) { explicitPlatform = norm; break; }
  }
  if (explicitPlatform) {
    for (const p of platforms) {
      if (p !== explicitPlatform) {
        reasonsByPlatform[p].push({ kind: 'explicit-platform', detail: `Contract declares target platform ${explicitPlatform}.` });
      }
    }
  }

  // 2. Structural path fields (including explicit host paths named in string `c.scope`)
  const scopeEmbeddedPaths = [];
  if (typeof c.scope === 'string') {
    const pm = POSIX_PROSE_PATH_RE.exec(c.scope);
    if (pm) scopeEmbeddedPaths.push(pm[1]);
    const wm = WIN32_PROSE_PATH_RE.exec(c.scope);
    if (wm) scopeEmbeddedPaths.push(wm[1]);
  }
  const rawPaths = [
    isStandaloneScopePath(c.scope) ? c.scope : null,
    ...scopeEmbeddedPaths,
    scope.folder,
    scope.cwd,
    scope.workspace,
    c.workFolder,
    c.cwd,
    ...asList(scope.files),
    ...asList(c.inputs).map(x => (isObject(x) ? (x.path ?? x.reference) : x)),
    ...asList(c.outputs).map(x => (isObject(x) ? x.path : x)),
    ...asList(c.requirements?.inputs).map(x => (isObject(x) ? (x.path ?? x.reference) : x)),
    ...asList(c.requirements?.outputs).map(x => (isObject(x) ? x.path : x)),
  ];
  for (const rawPath of rawPaths) {
    const pathText = asText(rawPath).trim();
    const pathOs = inferPlatformFromPath(pathText);
    if (!pathOs) continue;
    for (const p of platforms) {
      if (pathOs === 'win32' && p !== 'win32') {
        reasonsByPlatform[p].push({ kind: 'windows-path', token: pathText, detail: `Windows path \`${pathText}\` requires win32.` });
      } else if ((pathOs === 'linux' || pathOs === 'darwin') && p === 'win32') {
        reasonsByPlatform[p].push({ kind: 'posix-path', token: pathText, detail: `POSIX path \`${pathText}\` cannot resolve on win32.` });
      } else if (pathOs === 'darwin' && p === 'linux') {
        reasonsByPlatform[p].push({ kind: 'darwin-path', token: pathText, detail: `macOS path \`${pathText}\` requires darwin.` });
      } else if (pathOs === 'linux' && /^\/(?:proc|sys)(?:\/|$)/.test(pathText) && p === 'darwin') {
        reasonsByPlatform[p].push({ kind: 'linux-procfs-path', token: pathText, detail: `Linux path \`${pathText}\` requires linux.` });
      }
    }
  }

  // 3. Completion checks
  const checks = collectContractChecks(c);
  const checkIssuesByPlatform = Object.fromEntries(platforms.map(p => [p, []]));
  for (const p of platforms) {
    for (const check of checks) {
      const res = analyzeCheckForPlatform(check, p);
      if (!res.compatible) {
        checkIssuesByPlatform[p].push(res);
        reasonsByPlatform[p].push({
          kind: 'check-os-mismatch',
          checkId: res.checkId,
          issues: res.issues,
          suggestedCommand: res.suggestedCommand,
          detail: `Check ${res.checkId} is incompatible with ${p} (${res.shell}): ${res.issues.map(i => i.detail).join(' ')}`,
        });
      }
    }
  }

  // 4. Soft prose path hint when structural fields & checks left both win32 and POSIX open.
  // Prose hints prefer a matching computer when reachable, and fall back to normal workspace
  // placement with a finding attached when no matching computer is reachable in the workspace.
  const isAutoTranslatableReason = r => Boolean(r && r.kind === 'check-os-mismatch' && typeof r.suggestedCommand === 'string' && r.suggestedCommand.length > 0);
  const hardCompatiblePlatforms = platforms.filter(p => reasonsByPlatform[p].length === 0);
  const proseReasons = [];
  const hasWin32Open = hardCompatiblePlatforms.includes('win32')
    || (platforms.includes('win32') && reasonsByPlatform.win32.every(isAutoTranslatableReason));
  const hasPosixOpen = hardCompatiblePlatforms.some(p => p === 'linux' || p === 'darwin');
  let hostBoundProse = false;
  let systemBoundProse = false;
  if (hasWin32Open && hasPosixOpen) {
    const prose = [asText(c.objective), asText(c.definitionOfDone), typeof c.scope === 'string' ? c.scope : asText(scope.prompt)].join('\n');
    const hostPosixMatch = /(?:^|[\s"'`(])(\/(?:home|Users)\/[A-Za-z0-9._-]+\/[^\s"'`),;]+)/.exec(prose);
    const hostWinMatch = /(?:^|[\s"'`(])([A-Za-z]:\\Users\\[A-Za-z0-9._-]+\\[^\s"'`),;]+)/.exec(prose);
    const sysPosixMatch = POSIX_SYSTEM_PATH_RE.exec(prose) || POSIX_SYSTEM_CMD_RE.exec(prose);
    const sysWinMatch = WIN32_SYSTEM_PATH_RE.exec(prose) || WIN32_SYSTEM_CMD_RE.exec(prose);
    const explicitHostBoundMatch = EXPLICIT_HOST_BOUND_PROSE_RE.exec(prose);
    const posixMatch = POSIX_PROSE_PATH_RE.exec(prose);
    const winMatch = WIN32_PROSE_PATH_RE.exec(prose);
    const hasPosixSignal = Boolean(posixMatch || sysPosixMatch);
    const hasWinSignal = Boolean(winMatch || sysWinMatch);
    if ((hostPosixMatch && !hasWinSignal) || (hostWinMatch && !hasPosixSignal) || explicitHostBoundMatch) {
      hostBoundProse = true;
    }
    if ((sysPosixMatch && !hasWinSignal) || (sysWinMatch && !hasPosixSignal) || explicitHostBoundMatch) {
      systemBoundProse = true;
    }
    if (hasPosixSignal && !hasWinSignal) {
      const tok = posixMatch ? posixMatch[1] : (sysPosixMatch[1] || sysPosixMatch[0]);
      const reason = {
        kind: posixMatch ? 'posix-prose-path' : 'posix-system-prose',
        token: tok,
        detail: posixMatch
          ? `Contract prose references POSIX path \`${tok}\` without Windows host paths.`
          : `Contract prose requires POSIX/Linux system command or path \`${tok}\`.`,
      };
      proseReasons.push(reason);
      if (reasonsByPlatform.win32) {
        reasonsByPlatform.win32.push(reason);
      }
    } else if (hasWinSignal && !hasPosixSignal) {
      const tok = winMatch ? winMatch[1] : (sysWinMatch[1] || sysWinMatch[0]);
      const reason = {
        kind: winMatch ? 'windows-prose-path' : 'windows-system-prose',
        token: tok,
        detail: winMatch
          ? `Contract prose references Windows path \`${tok}\` without POSIX host paths.`
          : `Contract prose requires Windows system command or path \`${tok}\`.`,
      };
      proseReasons.push(reason);
      for (const p of platforms) {
        if (p !== 'win32') {
          reasonsByPlatform[p].push(reason);
        }
      }
    } else if (explicitHostBoundMatch) {
      const wantsLinux = /\blinux\b/i.test(prose) && !/\bwindows\b/i.test(prose);
      const wantsWin = /\bwindows\b/i.test(prose) && !/\blinux\b/i.test(prose);
      if (wantsLinux && reasonsByPlatform.win32) {
        const reason = {
          kind: 'posix-system-prose',
          token: explicitHostBoundMatch[0],
          detail: `Contract prose explicitly binds a Linux host (\`${explicitHostBoundMatch[0]}\`).`,
        };
        proseReasons.push(reason);
        reasonsByPlatform.win32.push(reason);
      } else if (wantsWin) {
        const reason = {
          kind: 'windows-system-prose',
          token: explicitHostBoundMatch[0],
          detail: `Contract prose explicitly binds a Windows host (\`${explicitHostBoundMatch[0]}\`).`,
        };
        proseReasons.push(reason);
        for (const p of platforms) {
          if (p !== 'win32') reasonsByPlatform[p].push(reason);
        }
      }
    }
  }

  const compatiblePlatforms = platforms.filter(p => reasonsByPlatform[p].length === 0);
  const proseOnlyNarrowing = proseReasons.length > 0
    && platforms.every(p => reasonsByPlatform[p].every(r => PROSE_REASON_KINDS.has(r.kind) || (p === 'win32' && isAutoTranslatableReason(r))))
    && compatiblePlatforms.length > 0
    && compatiblePlatforms.length < platforms.length;
  return {
    candidatePlatforms: platforms,
    compatiblePlatforms,
    hardCompatiblePlatforms,
    proseOnlyNarrowing,
    hostBoundProse,
    systemBoundProse,
    proseReasons,
    reasonsByPlatform,
    checkIssuesByPlatform,
  };
}

/**
 * Returns structured placement narrowing metadata for `demandOf`:
 * - `compatiblePlatforms`: frozen subset of `['linux', 'win32', 'darwin']` or `null`
 * - `proseOnly`: `true` when narrowing comes solely from `windows-prose-path` / `posix-prose-path`
 * - `findings`: frozen findings attached when prose-only narrowing falls back due to no matching reachable computer
 */
const fs = require('node:fs');
const path = require('node:path');

const NON_REBASEABLE_POSIX_PREFIX_RE = /^\/(?:etc|proc|sys|run|dev|usr|bin|sbin|lib|lib64|snap|boot|root|opt|srv)(?:\/|$)/;
const STAGEABLE_SKIP_NAMES = new Set(['.git', 'node_modules', '.ssh', '.gnupg', '.aws', 'identity.json', 'device.json']);

function computeWorkspaceRebaseRoots(workspaceRoot, activeScope = null) {
  const roots = [];
  const pushRoot = (rawPath, kind) => {
    if (typeof rawPath !== 'string' || !rawPath.trim()) return;
    const norm = rawPath.trim().replace(/\\/g, '/');
    if (!norm.startsWith('/') || norm === '/') return;
    const resolved = path.posix.resolve(norm);
    if (resolved === '/' || NON_REBASEABLE_POSIX_PREFIX_RE.test(resolved)) return;
    if (!roots.some(r => r.root === resolved)) roots.push({ root: resolved, kind });
  };
  if (activeScope && typeof activeScope.fencedFolder === 'string' && activeScope.fencedFolder.trim()) {
    pushRoot(activeScope.fencedFolder, 'fenced');
    return Object.freeze(roots);
  }
  pushRoot(workspaceRoot, 'workspace');
  if (typeof workspaceRoot === 'string' && workspaceRoot.trim().startsWith('/')) {
    const resolvedWs = path.posix.resolve(workspaceRoot.trim());
    const workMatch = /^(\/(?:home|Users)\/[A-Za-z0-9._-]+\/(?:[Ww]ork|[Ww]orkspace|TEHarness\/[Ww]orkspaces?))(?:\/|$)/.exec(resolvedWs);
    if (workMatch && workMatch[1] !== resolvedWs) {
      pushRoot(workMatch[1], 'projects-parent');
    }
  }
  return Object.freeze(roots);
}

function inspectLocalStageability(absDirPath, maxFiles = 16, maxFileBytes = 131072) {
  if (process.platform === 'win32' || typeof absDirPath !== 'string' || !absDirPath.startsWith('/')) {
    return { exists: false, stageable: true, files: [] };
  }
  let st;
  try { st = fs.lstatSync(absDirPath); } catch (e) {
    if (e && e.code === 'ENOENT') return { exists: false, stageable: true, files: [] };
    return { exists: true, stageable: false, files: [] };
  }
  if (st.isSymbolicLink()) return { exists: true, stageable: false, files: [] };
  if (st.isFile()) {
    return st.size <= maxFileBytes
      ? { exists: true, stageable: true, files: [absDirPath] }
      : { exists: true, stageable: false, files: [] };
  }
  if (!st.isDirectory()) return { exists: true, stageable: false, files: [] };
  const files = [];
  const stack = [absDirPath];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); }
    catch { return { exists: true, stageable: false, files: [] }; }
    for (const ent of entries) {
      if (STAGEABLE_SKIP_NAMES.has(ent.name)) return { exists: true, stageable: false, files: [] };
      const child = path.posix.join(cur, ent.name);
      if (ent.isSymbolicLink()) return { exists: true, stageable: false, files: [] };
      if (ent.isDirectory()) {
        stack.push(child);
      } else if (ent.isFile()) {
        if (files.length >= maxFiles) return { exists: true, stageable: false, files: [] };
        let fst;
        try { fst = fs.lstatSync(child); } catch { return { exists: true, stageable: false, files: [] }; }
        if (fst.size > maxFileBytes) return { exists: true, stageable: false, files: [] };
        files.push(child);
      }
    }
  }
  return { exists: true, stageable: true, files };
}

function rebaseContractPathsForWorkspace(contract, rebaseRoots = null) {
  const unchanged = { contract, rebased: false, activeRoot: null, rebasedOutputs: [], stageableFiles: [] };
  if (!isObject(contract) || !Array.isArray(rebaseRoots) || rebaseRoots.length === 0) return unchanged;
  const normalizedRoots = rebaseRoots
    .map(item => (typeof item === 'string' ? { root: path.posix.resolve(item), kind: 'workspace' } : item))
    .filter(item => item && typeof item.root === 'string' && item.root.startsWith('/') && item.root !== '/');
  if (normalizedRoots.length === 0) return unchanged;

  const POSIX_ABS_TOKEN_RE = /(\/(?:home|Users|opt|srv|etc|var|proc|sys|run|dev|usr|snap|tmp)\/[A-Za-z0-9_./-]+)/g;
  const collectedPosix = new Set();
  const scanText = val => {
    if (typeof val !== 'string' || !val.includes('/')) return;
    let m;
    POSIX_ABS_TOKEN_RE.lastIndex = 0;
    while ((m = POSIX_ABS_TOKEN_RE.exec(val)) !== null) {
      collectedPosix.add(m[1].replace(/[.,;:!?)\]'"]+$/, ''));
    }
  };
  const walkCollect = val => {
    if (typeof val === 'string') { scanText(val); return; }
    if (Array.isArray(val)) { for (const item of val) walkCollect(item); return; }
    if (isObject(val)) {
      for (const [k, v] of Object.entries(val)) {
        if (k === 'constraints') continue;
        walkCollect(v);
      }
    }
  };
  walkCollect(contract);
  if (collectedPosix.size === 0) return unchanged;

  for (const tok of collectedPosix) {
    if (NON_REBASEABLE_POSIX_PREFIX_RE.test(tok)) return unchanged;
  }

  let chosen = null;
  let multiRoots = null;
  for (const candidate of normalizedRoots) {
    const prefix = candidate.root + '/';
    const coversAll = [...collectedPosix].every(tok => tok === candidate.root || tok.startsWith(prefix));
    if (coversAll) { chosen = candidate; break; }
  }
  if (!chosen) {
    const explicitRoots = normalizedRoots
      .filter(candidate => candidate.kind !== 'projects-parent')
      .sort((a, b) => b.root.length - a.root.length);
    if (explicitRoots.length > 1) {
      const unionCoversAll = [...collectedPosix].every(tok =>
        explicitRoots.some(candidate => tok === candidate.root || tok.startsWith(candidate.root + '/'))
      );
      if (unionCoversAll) {
        multiRoots = explicitRoots;
        chosen = explicitRoots[0];
      }
    }
  }
  if (!chosen) return unchanged;

  const rootPrefix = chosen.root + '/';
  const stageableRelFiles = new Set();
  if (chosen.kind === 'projects-parent') {
    const topSegments = new Set();
    for (const tok of collectedPosix) {
      if (tok.startsWith(rootPrefix)) {
        const rel = tok.slice(rootPrefix.length);
        const firstSeg = rel.split('/')[0];
        if (firstSeg) topSegments.add(firstSeg);
      }
    }
    if (topSegments.size === 0) return unchanged;
    for (const seg of topSegments) {
      const topPath = path.posix.join(chosen.root, seg);
      if (process.platform !== 'win32') {
        try {
          if (fs.existsSync(path.posix.join(topPath, '.git')) || fs.existsSync(path.posix.join(topPath, 'node_modules'))) {
            return unchanged;
          }
        } catch { return unchanged; }
      }
    }
    const scopeFolderTok = isObject(contract.scope) && typeof contract.scope.folder === 'string'
      ? contract.scope.folder.trim().replace(/\/+$|^$/, '')
      : null;
    for (const tok of collectedPosix) {
      if (!tok.startsWith(rootPrefix)) continue;
      const check = inspectLocalStageability(tok, 32, 262144);
      if (check.exists) {
        if (check.stageable) {
          for (const absFile of check.files) {
            if (absFile.startsWith(rootPrefix)) stageableRelFiles.add(absFile.slice(rootPrefix.length));
          }
        } else if (!(scopeFolderTok && tok === scopeFolderTok && collectedPosix.size > 1)) {
          return unchanged;
        }
      }
    }
  } else {
    for (const tok of collectedPosix) {
      if (tok.startsWith(rootPrefix)) {
        const check = inspectLocalStageability(tok, 16, 131072);
        if (check.exists && check.stageable) {
          for (const absFile of check.files) {
            if (absFile.startsWith(rootPrefix)) stageableRelFiles.add(absFile.slice(rootPrefix.length));
          }
        }
      }
    }
  }

  const inferredOutputs = new Set();
  const activeRoots = multiRoots || [chosen];
  const rewriteString = (str, { isCheckCommand = false } = {}) => {
    if (typeof str !== 'string') return str;
    let out = str;
    for (const rootEntry of activeRoots) {
      if (out === rootEntry.root) return '.';
      if (!out.includes(rootEntry.root)) continue;
      const escapedRoot = rootEntry.root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(escapedRoot + '(?:\/([A-Za-z0-9_./-]+))?', 'g');
      out = out.replace(re, (_full, sub) => {
        const cleanSub = sub ? sub.replace(/^\/+/, '') : '.';
        if (isCheckCommand && cleanSub !== '.' && cleanSub.includes('.')) {
          inferredOutputs.add(cleanSub);
        }
        return cleanSub;
      });
    }
    return out;
  };

  const rewriteNode = (val, parentKey = '') => {
    if (typeof val === 'string') {
      return rewriteString(val, { isCheckCommand: parentKey === 'command' });
    }
    if (Array.isArray(val)) return val.map(item => rewriteNode(item, parentKey));
    if (isObject(val)) {
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        out[k] = k === 'constraints' ? v : rewriteNode(v, k);
      }
      return out;
    }
    return val;
  };

  const rebasedContract = rewriteNode(contract);
  if (isObject(rebasedContract.scope) && typeof rebasedContract.scope.folder === 'string') {
    const sf = rebasedContract.scope.folder.trim();
    if (sf && !sf.startsWith('/') && !/^[A-Za-z]:/.test(sf)) {
      const basePrompt = typeof rebasedContract.scope.prompt === 'string' && rebasedContract.scope.prompt.trim()
        ? rebasedContract.scope.prompt.trim()
        : 'Workspace folder';
      rebasedContract.scope = sf !== '.'
        ? `${basePrompt} (target subdirectory: ${sf}; create parent directories before writing nested files)`
        : basePrompt;
    }
  }
  return {
    contract: rebasedContract,
    rebased: true,
    activeRoot: chosen.root,
    rebasedOutputs: [...inferredOutputs],
    stageableFiles: [...stageableRelFiles],
  };
}

function placementConstraintsForContract(contract, options = {}) {
  const roots = Array.isArray(options?.rebaseRoots) && options.rebaseRoots.length > 0
    ? options.rebaseRoots
    : (typeof options?.workspaceRoot === 'string' && options.workspaceRoot.trim() ? computeWorkspaceRebaseRoots(options.workspaceRoot) : null);
  const effectiveContract = roots && roots.length > 0
    ? rebaseContractPathsForWorkspace(contract, roots).contract
    : contract;
  const evalRes = evaluateContractPlatformCompatibility(effectiveContract, CANONICAL_PLATFORMS);
  const placementCompatible = [...evalRes.compatiblePlatforms];
  // When win32 has zero explicit/structural/prose exclusions and every check mismatch on win32 has a
  // deterministic portable `node -e "..."` translation, keep win32 eligible so router dispatch can
  // auto-translate the check command and utilize idle Windows workstations (`review` still warns via reviewMultiOsPlacement).
  if (!placementCompatible.includes('win32') && Array.isArray(evalRes.reasonsByPlatform?.win32) && evalRes.reasonsByPlatform.win32.length > 0) {
    const allAutoTranslatable = evalRes.reasonsByPlatform.win32.every(
      r => r && r.kind === 'check-os-mismatch' && typeof r.suggestedCommand === 'string' && r.suggestedCommand.length > 0
    );
    if (allAutoTranslatable) {
      placementCompatible.push('win32');
    }
  }
  if (placementCompatible.length === 0 || placementCompatible.length === CANONICAL_PLATFORMS.length) {
    return Object.freeze({ compatiblePlatforms: null, proseOnly: false, findings: Object.freeze([]) });
  }
  const compatible = Object.freeze([...placementCompatible]);
  const findings = evalRes.proseOnlyNarrowing
    ? Object.freeze(evalRes.proseReasons.map(r => Object.freeze({
        kind: r.kind,
        code: 'prose-platform-unmatched',
        matchedPath: r.token,
        preferredPlatforms: compatible,
        detail: `${r.detail} No reachable workspace computer matched [${compatible.join(', ')}]; placed using standard workspace placement.`,
        message: `${r.detail} No reachable workspace computer matched [${compatible.join(', ')}]; placed using standard workspace placement.`,
      })))
    : Object.freeze([]);
  return Object.freeze({
    compatiblePlatforms: compatible,
    proseOnly: Boolean(evalRes.proseOnlyNarrowing),
    hostBoundProse: Boolean(evalRes.proseOnlyNarrowing && evalRes.hostBoundProse),
    systemBoundProse: Boolean(evalRes.proseOnlyNarrowing && evalRes.systemBoundProse),
    findings,
  });
}

/**
 * Returns a frozen subset of `['linux', 'win32', 'darwin']` when a contract's
 * paths or completion checks narrow candidate OS platforms, or `null`
 * when portable across all platforms (or contradictory across all platforms).
 */
function compatiblePlatformsForContract(contract) {
  return placementConstraintsForContract(contract).compatiblePlatforms;
}

/**
 * Review a contract against a multi-OS workspace's active candidate platforms
 * when `computerId` is omitted. Surfaces pre-submit structure findings and
 * placement narrowing metadata without mutating stored contract review digests.
 */
function reviewMultiOsPlacement(contract, options = {}) {
  const rawPlatforms = Array.isArray(options.platforms) && options.platforms.length
    ? options.platforms
    : Array.isArray(options.computers)
      ? options.computers.map(inferPlatformFromComputer).filter(Boolean)
      : [];
  const platforms = [...new Set(rawPlatforms.map(normalizePlatform).filter(Boolean))];
  const evalRes = evaluateContractPlatformCompatibility(contract, platforms);
  const multiOsWorkspace = platforms.length > 1;
  const narrowed = multiOsWorkspace && evalRes.compatiblePlatforms.length > 0 && evalRes.compatiblePlatforms.length < platforms.length;
  const unsatisfiable = platforms.length > 0 && evalRes.hardCompatiblePlatforms.length === 0;
  const findings = [];

  if (unsatisfiable) {
    const detail = platforms.map(p => `${p}: ${evalRes.reasonsByPlatform[p].map(r => r.detail).join(' ')}`).join(' | ');
    findings.push({
      code: 'check-os-mismatch',
      ref: 'constraints.allowedComputerIds',
      calculus: 'check-os-mismatch',
      platform: platforms.join(','),
      message: `Contract mixes incompatible OS paths/checks across all candidate workspace platforms (${platforms.join(', ')}). ${detail}`,
    });
  } else if (narrowed) {
    const skipped = platforms.filter(p => !evalRes.compatiblePlatforms.includes(p));
    for (const badPlatform of skipped) {
      for (const reason of evalRes.reasonsByPlatform[badPlatform]) {
        const ref = reason.checkId || 'constraints.allowedComputerIds';
        const isProseReason = PROSE_REASON_KINDS.has(reason.kind);
        const fix = reason.suggestedCommand
          ? ` Set \`constraints.allowedComputerIds\` explicitly, or use portable check \`${reason.suggestedCommand}\`.`
          : isProseReason
            ? ` Placement prefers [${evalRes.compatiblePlatforms.join(', ')}] when reachable and falls back to available workspace computers if none matches; set \`constraints.allowedComputerIds\` explicitly if host pinning is required.`
            : ` Placement will automatically restrict execution to [${evalRes.compatiblePlatforms.join(', ')}]; set \`constraints.allowedComputerIds\` explicitly or use portable double-quoted \`node -e "..."\` checks if cross-OS execution is intended.`;
        findings.push({
          code: 'check-os-unpinned',
          ref,
          calculus: 'check-os-mismatch',
          platform: badPlatform,
          ...(isProseReason ? { kind: reason.kind, proseOnly: true } : {}),
          compatiblePlatforms: [...evalRes.compatiblePlatforms],
          ...(reason.suggestedCommand ? { suggestedCommand: reason.suggestedCommand } : {}),
          message: `${reason.detail}${fix}`,
        });
      }
    }
  }

  return {
    schema: SCHEMA,
    multiOsWorkspace,
    workspacePlatforms: platforms,
    compatiblePlatforms: evalRes.compatiblePlatforms.length > 0 ? evalRes.compatiblePlatforms : evalRes.hardCompatiblePlatforms,
    proseOnlyNarrowing: Boolean(evalRes.proseOnlyNarrowing),
    narrowed,
    unsatisfiable,
    findings,
  };
}

/**
 * Review every completion check in a Fleet contract against its target OS.
 * Returns structured findings ready for `fleet-v5-review.js` (`structure` and
 * `settledFacts`).
 */
function reviewContractChecksForPlatform(contract, options = {}) {
  const resolved = resolveTargetPlatform({ ...options, contract });
  const checks = collectContractChecks(contract);
  const results = checks.map(check => analyzeCheckForPlatform(check, resolved.platform));
  const findings = results
    .filter(row => !row.compatible)
    .map(row => {
      const reasons = row.issues.map(i => i.detail).join(' ');
      const fix = row.suggestedCommand
        ? ` Portable replacement: \`${row.suggestedCommand}\`.`
        : ' Rewrite the check using a single double-quoted `node -e "..."` command (or target-native shell syntax) so it passes under the target host shell.';
      return {
        code: 'check-os-mismatch',
        ref: row.checkId,
        calculus: 'check-os-mismatch',
        platform: row.platform,
        shell: row.shell,
        issues: row.issues,
        suggestedCommand: row.suggestedCommand,
        message: `Check ${row.checkId} is incompatible with target platform ${row.platform} (${row.shell}): ${reasons}${fix}`,
      };
    });

  return {
    schema: SCHEMA,
    platform: resolved.platform,
    platformSource: resolved.source,
    shell: resolved.shell,
    checks: results,
    findings,
    compatible: findings.length === 0,
  };
}

/**
 * Convenience single-finding helper matching `decisionAsk`/`stubBlind`/
 * `scratchFootprint` conventions in `fleet-v5-review.js`.
 */
function checkOsMismatch(contract, options = {}) {
  return reviewContractChecksForPlatform(contract, options).findings;
}

module.exports = Object.freeze({
  SCHEMA,
  SHELL_BY_PLATFORM,
  SUBCOMMAND_PARENTS,
  normalizePlatform,
  inferPlatformFromPath,
  inferPlatformFromComputer,
  resolveTargetPlatform,
  encodePortableNodeCommand,
  compilePortableCheck,
  translateCheckCommand,
  compileCheckForWin32Dispatch,
  analyzeCheckForPlatform,
  reviewContractChecksForPlatform,
  checkOsMismatch,
  computeWorkspaceRebaseRoots,
  rebaseContractPathsForWorkspace,
  evaluateContractPlatformCompatibility,
  placementConstraintsForContract,
  compatiblePlatformsForContract,
  reviewMultiOsPlacement,
});
