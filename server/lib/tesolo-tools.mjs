// tesolo-tools.mjs — extracted verbatim from tesolo-agent.mjs

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { gpuGrepFile, gpuGrepMinBytes, gpuReadLines, gpuReadMinBytes } from './gpu-tool-offload.mjs';
import { spawnLocalCommand } from './local-command.mjs';
import { buildOpenShellExecArgs, normalizeLeadOpenShell } from './lead-openshell.mjs';
import { buildBwrapCliLaunchSpec } from './portal-fence.mjs';
import { checkCommandGuard, checkFileMutationGuard } from './runtime-self-guard.mjs';
import { assertPathInsideWorkspace, killTree, scrubEnvForSubscriptionCli, scrubSecrets, scrubWorkerRunTokens } from './safety-guard.mjs';

const TOOL_CYCLE_MAX_PERIOD = 8;

const TOOL_CYCLE_REPEATS = 3;

export const DUPLICATE_TOOL_LOOP_BLOCKED_MSG = 'Duplicate tool call blocked by TESolo loop guard: identical/equivalent call already executed 3+ times with no intervening state changes. Use the output already in context and complete your response.';

const CANONICAL_READ_PATH_TOOLS = new Set([
  'read_file',
  'list_dir',
  'glob_files',
  'grep_search',
  'workspace_read_file',
  'workspace_list',
  'workspace_search',
  'workspace_glob',
]);

const CANONICAL_READ_TOOL_FAMILY = Object.freeze({
  workspace_read_file: 'read_file',
  workspace_list: 'list_dir',
  workspace_glob: 'glob_files',
  workspace_search: 'grep_search',
});

const DEFAULT_DOT_PATH_READ_TOOLS = new Set([
  'list_dir',
  'glob_files',
  'grep_search',
  'workspace_list',
  'workspace_glob',
  'workspace_search',
]);

const DIRECT_MUTATING_TOOLS = new Set([
  'write_file',
  'edit_file',
  'run_command',
  'workspace_write_file',
  'workspace_patch_file',
  'computer_exec',
  'workspace_exec',
  'shell',
  'workspace_mkdir',
  'workspace_move_file',
  'workspace_copy_file',
]);

function sortKeysRecursively(value) {
  if (Array.isArray(value)) return value.map(sortKeysRecursively);
  if (value && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) {
        sorted[key] = sortKeysRecursively(value[key]);
      }
    }
    return sorted;
  }
  return value;
}

function unwrapToolCallTarget(tc) {
  const rawName = String(tc?.name ?? tc?.toolName ?? tc?.function?.name ?? '').trim();
  const rawArgs = tc?.rawArguments ?? tc?.arguments ?? tc?.input ?? tc?.function?.arguments ?? '{}';
  let parsedOk = false;
  let parsedObj = {};
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    parsedOk = true;
    parsedObj = rawArgs;
  } else if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (!trimmed) {
      parsedOk = true;
      parsedObj = {};
    } else {
      try {
        const p = JSON.parse(trimmed);
        if (p && typeof p === 'object' && !Array.isArray(p)) {
          parsedOk = true;
          parsedObj = p;
        }
      } catch {}
    }
  }
  if (!parsedOk) {
    return { ok: false, rawName, rawString: typeof rawArgs === 'string' ? rawArgs : String(rawArgs ?? '') };
  }

  let server = '';
  let toolName = rawName;
  let args = parsedObj;

  if (rawName === 'mcp_call_tool') {
    server = String(parsedObj.server || '').trim().toLowerCase();
    toolName = String(parsedObj.name || '').trim();
    const inner = parsedObj.arguments ?? parsedObj.args;
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
      args = inner;
    } else if (typeof inner === 'string' && inner.trim()) {
      try {
        const p = JSON.parse(inner);
        if (p && typeof p === 'object' && !Array.isArray(p)) args = p;
        else args = {};
      } catch {
        args = {};
      }
    } else {
      args = {};
    }
  } else {
    const prefixed = /^(?:mcp__)?([a-zA-Z0-9_-]+)(?:__|\.|\/)(.+)$/.exec(rawName);
    if (prefixed && prefixed[2].trim()) {
      server = prefixed[1].toLowerCase();
      toolName = prefixed[2].trim();
    }
  }

  return { ok: true, rawName, server, toolName, args };
}

const SHELL_EXEC_TOOLS = new Set([
  'run_command',
  'computer_exec',
  'workspace_exec',
  'shell',
]);

const READ_ONLY_SHELL_BINS = new Set([
  'grep', 'egrep', 'fgrep', 'rg', 'ag',
  'cat', 'head', 'tail', 'nl', 'tac', 'less', 'more',
  'ls', 'll', 'dir', 'find', 'tree', 'stat', 'file', 'readlink', 'realpath', 'basename', 'dirname',
  'wc', 'cut', 'sort', 'uniq', 'tr', 'diff', 'cmp', 'comm', 'column', 'fmt', 'fold', 'jq',
  'pwd', 'which', 'type', 'echo', 'printf', 'true', 'false', 'test', '[',
  'sha256sum', 'md5sum', 'sha1sum', 'cksum',
  'ps', 'pgrep', 'uptime', 'free', 'df', 'du', 'ss', 'netstat', 'lsof', 'uname', 'hostname', 'date', 'id', 'whoami', 'env', 'printenv',
  'journalctl', 'sed', 'awk', 'git', 'systemctl', 'curl',
]);

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  'status', 'log', 'diff', 'show', 'branch', 'rev-parse', 'ls-files', 'grep', 'describe', 'remote', 'shortlog', 'blame', 'cat-file',
]);

const READ_ONLY_SYSTEMCTL_SUBCOMMANDS = new Set([
  'status', 'is-active', 'is-enabled', 'is-failed', 'show', 'cat', 'list-units', 'list-timers', 'list-unit-files',
]);

function splitShellSegments(cmd) {
  const segments = [];
  let cur = '';
  let quote = null;
  let escape = false;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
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
    if (ch === '|' || ch === '&') {
      const next = cmd[i + 1];
      if (ch === '|' && next === '|') {
        if (cur.trim()) segments.push(cur.trim());
        cur = '';
        i += 1;
        continue;
      }
      if (ch === '&' && next === '&') {
        if (cur.trim()) segments.push(cur.trim());
        cur = '';
        i += 1;
        continue;
      }
      if (ch === '|') {
        if (cur.trim()) segments.push(cur.trim());
        cur = '';
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function stripQuotedShellLiterals(segment) {
  let out = '';
  let quote = null;
  let escape = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (escape) { escape = false; continue; }
    if (ch === '\\' && quote !== "'") { escape = true; continue; }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    out += ch;
  }
  return out;
}

export function isReadOnlyShellCommand(rawCommand) {
  const cmd = String(rawCommand || '').trim();
  if (!cmd) return false;
  const unquotedAll = stripQuotedShellLiterals(cmd);
  // Any command substitution or output redirection (except safe 2>/dev/null or 2>&1) is treated as potentially mutating.
  const withoutSafeRedir = unquotedAll
    .replace(/\b2>\s*\/dev\/null\b/g, ' ')
    .replace(/\b2>&1\b/g, ' ');
  if (/[>`]|\$\(/.test(withoutSafeRedir)) return false;

  const segments = splitShellSegments(cmd);
  if (!segments.length) return false;

  for (const seg of segments) {
    const tokens = seg.split(/\s+/).filter(Boolean);
    let idx = 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) idx += 1;
    if (idx >= tokens.length) return false;
    const rawBin = tokens[idx];
    const bin = path.basename(rawBin).toLowerCase();
    if (!READ_ONLY_SHELL_BINS.has(bin)) return false;
    const rest = tokens.slice(idx + 1);
    const restStr = rest.join(' ');
    if ((bin === 'sed' || bin === 'awk') && /(?:^|\s)-i(?:\S*|$)/.test(restStr)) return false;
    if (bin === 'find' && /(?:^|\s)-(?:delete|exec|execdir|ok|okdir|fls|fprint|fprint0|fprintf)(?:\s|$)/.test(restStr)) return false;
    if (bin === 'git') {
      let sub = '';
      for (let j = 0; j < rest.length; j += 1) {
        const t = rest[j];
        if (t === '-C' || t === '--git-dir' || t === '--work-tree' || t === '-c') { j += 1; continue; }
        if (t.startsWith('-')) continue;
        sub = t.toLowerCase();
        break;
      }
      if (!sub || !READ_ONLY_GIT_SUBCOMMANDS.has(sub)) return false;
      if (sub === 'branch' && /(?:^|\s)-(?:d|D|m|M|c|C|f|--delete|--move|--copy)(?:\s|$)/.test(restStr)) return false;
    }
    if (bin === 'systemctl') {
      const sub = rest.find((t) => !t.startsWith('-'))?.toLowerCase() || '';
      if (!sub || !READ_ONLY_SYSTEMCTL_SUBCOMMANDS.has(sub)) return false;
    }
    if (bin === 'curl') {
      if (/(?:^|\s)(?:-X\s*(?:POST|PUT|DELETE|PATCH)|--request(?:=|\s+)(?:POST|PUT|DELETE|PATCH)|-d\b|--data\b|--data-raw\b|--data-binary\b|-F\b|--form\b|-T\b|--upload-file\b|-o\b|-O\b|--output\b)/i.test(restStr)) {
        return false;
      }
    }
  }
  return true;
}

export function canonicalizeToolCallSignature(tc, resolvedCwd = process.cwd()) {
  const baseCwd = path.resolve(resolvedCwd || process.cwd());
  const unwrapped = unwrapToolCallTarget(tc);
  if (!unwrapped.ok) {
    return `${unwrapped.rawName}\u0000${unwrapped.rawString}`;
  }

  const lowerTool = unwrapped.toolName.toLowerCase();
  const normArgs = { ...unwrapped.args };
  let canonicalName = unwrapped.server ? `${unwrapped.server}:${lowerTool}` : lowerTool;

  if (SHELL_EXEC_TOOLS.has(lowerTool)) {
    canonicalName = 'run_command';
    const rawCmd = typeof normArgs.command === 'string'
      ? normArgs.command
      : (typeof normArgs.cmd === 'string' ? normArgs.cmd : '');
    if (rawCmd) {
      normArgs.command = rawCmd.trim().replace(/\s+/g, ' ');
      delete normArgs.cmd;
    }
    if (typeof normArgs.cwd === 'string' && normArgs.cwd.trim()) {
      normArgs.cwd = path.resolve(baseCwd, normArgs.cwd.trim());
    }
  } else if (CANONICAL_READ_PATH_TOOLS.has(lowerTool)) {
    canonicalName = CANONICAL_READ_TOOL_FAMILY[lowerTool] || lowerTool;
    if (normArgs.path === undefined && typeof normArgs.file_path === 'string') {
      normArgs.path = normArgs.file_path;
    }
    delete normArgs.file_path;
    if (normArgs.pattern === undefined && typeof normArgs.query === 'string') {
      normArgs.pattern = normArgs.query;
      delete normArgs.query;
    }
    if ((normArgs.path === undefined || normArgs.path === '') && DEFAULT_DOT_PATH_READ_TOOLS.has(lowerTool)) {
      normArgs.path = '.';
    }
    if (typeof normArgs.path === 'string' && normArgs.path.trim()) {
      normArgs.path = path.resolve(baseCwd, normArgs.path.trim());
    }
  }

  return `${canonicalName}\u0000${JSON.stringify(sortKeysRecursively(normArgs))}`;
}

export function isMutatingToolCall(tc) {
  const unwrapped = unwrapToolCallTarget(tc);
  const targetName = (unwrapped.ok ? unwrapped.toolName : unwrapped.rawName).toLowerCase();
  if (!targetName) return false;
  if (SHELL_EXEC_TOOLS.has(targetName)) {
    const rawCmd = unwrapped.ok
      ? (unwrapped.args?.command ?? unwrapped.args?.cmd ?? '')
      : '';
    return !isReadOnlyShellCommand(rawCmd);
  }
  if (DIRECT_MUTATING_TOOLS.has(targetName)) return true;
  if (CANONICAL_READ_PATH_TOOLS.has(targetName) || targetName === 'mcp_list_tools') return false;
  if (/^(?:workspace[._](?:write_file|patch_file|exec|delete|remove|mkdir|move_file|copy_file)|project_(?:update|reorganize)|vault_(?:capture|save_login|remove|revoke|grant|pay_checkout|x402_pay|provision_login)|board[._](?:post|archive|restore|merge|split|schedule|unschedule|reconcile)|computer_(?:fill|exec|choose|navigate|open|close|sign_in)|fleet_(?:submit|graph_submit|control|cancel))$/i.test(targetName)) {
    return true;
  }
  if (/(?:^|_|\.)(write|edit|patch|exec|run|delete|remove|create|update|post|submit|save|mutate)(?:$|_|\.)/i.test(targetName)) {
    return true;
  }
  return false;
}

export function detectToolCallCycle(sigs, { maxPeriod = TOOL_CYCLE_MAX_PERIOD, repeats = TOOL_CYCLE_REPEATS } = {}) {
  if (!Array.isArray(sigs)) return 0;
  for (let p = 1; p <= maxPeriod; p += 1) {
    const need = p * repeats;
    if (sigs.length < need) break;
    const tail = sigs.slice(-need);
    let same = true;
    for (let i = p; i < need && same; i += 1) same = tail[i] === tail[i - p];
    if (same) return p;
  }
  return 0;
}

const MAX_READ_FILE_BYTES = 24_000;

const MAX_READ_SOURCE_SIZE = 8 * 1024 * 1024;

const MAX_LIST_DIR_ENTRIES = 200;

const MAX_LIST_DIR_BYTES = 16_000;

const MAX_GLOB_RESULTS = 200;

const MAX_GLOB_VISITED = 10_000;

const MAX_GREP_DEFAULT_RESULTS = 50;

const MAX_GREP_MAX_RESULTS = 200;

const MAX_GREP_BYTES = 20_000;

const MAX_GREP_FILE_SIZE = 2 * 1024 * 1024;

const MAX_GREP_LINE_CHARS = 300;

const MAX_CMD_OUTPUT_BYTES = 16_000;

const DEFAULT_CMD_TIMEOUT_SEC = 30;

const MAX_CMD_TIMEOUT_SEC = 240;

const DEFAULT_MAX_CONCURRENT_SUBAGENTS = 4;

const MAX_CONCURRENT_SUBAGENTS = 16;

const DEFAULT_SUBAGENT_MAX_STEPS = 24;

const MAX_SUBAGENT_STEPS = 80;

const DEFAULT_SUBAGENT_SOFT_BUDGET_SEC = 240;

const MAX_SUBAGENT_SOFT_BUDGET_SEC = 900;

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  '.nuxt',
  'dist',
  'build',
  '__pycache__',
  '.venv',
  'venv',
  'target',
  '.cache',
]);

function redactSensitiveOutput(text, apiKey) {
  let out = scrubWorkerRunTokens(String(text ?? ''));
  if (typeof apiKey === 'string' && apiKey.trim().length >= 4) {
    out = out.split(apiKey.trim()).join('[REDACTED]');
  }
  return out;
}

function truncateUtf8(text, maxBytes, suffix = '') {
  const s = String(text ?? '');
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  const cut = Buffer.from(s, 'utf8').subarray(0, budget).toString('utf8').replace(/\uFFFD+$/, '');
  return `${cut}${suffix}`;
}

function globToRegExp(pattern) {
  const norm = String(pattern || '').replace(/\\/g, '/').trim();
  if (!norm) return /^$/;
  let re = '^';
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 3;
        } else {
          re += '.*';
          i += 2;
        }
      } else {
        re += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      re += '[^/]';
      i += 1;
    } else if (ch === '{') {
      const end = norm.indexOf('}', i + 1);
      if (end > i + 1) {
        const alts = norm.slice(i + 1, end).split(',').map((s) =>
          s.replace(/[.+^$|()[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]'));
        re += `(?:${alts.join('|')})`;
        i = end + 1;
      } else {
        re += '\\{';
        i += 1;
      }
    } else if (ch === '[') {
      const end = norm.indexOf(']', i + 1);
      if (end > i + 1) {
        let inner = norm.slice(i + 1, end);
        if (inner.startsWith('!')) inner = '^' + inner.slice(1);
        re += `[${inner}]`;
        i = end + 1;
      } else {
        re += '\\[';
        i += 1;
      }
    } else if ('.+^$|()\\'.includes(ch)) {
      re += `\\${ch}`;
      i += 1;
    } else {
      re += ch;
      i += 1;
    }
  }
  re += '$';
  return new RegExp(re, process.platform === 'win32' ? 'i' : '');
}

function isBinaryBuffer(buf) {
  const checkLen = Math.min(buf.length, 8192);
  for (let i = 0; i < checkLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function resolveToolPath(rawPath, { cwd, portalFence, allowEmpty = false } = {}) {
  const input = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!input) {
    if (allowEmpty) {
      if (portalFence?.allowedRoot) {
        return assertPathInsideWorkspace(cwd, portalFence.allowedRoot).realPath;
      }
      return path.resolve(cwd);
    }
    throw new Error('Path is required');
  }
  if (input.includes('\0')) {
    throw new Error('Path contains invalid null byte');
  }
  if (/^(\\\\|\/\/)[^\\/]+/.test(input) || /^\\\\[?.]\\/.test(input)) {
    throw new Error('UNC and device paths are not permitted');
  }
  if (process.platform === 'win32') {
    const startIdx = /^[A-Za-z]:/.test(input) ? 2 : 0;
    if (input.indexOf(':', startIdx) >= 0) {
      throw new Error('Alternate data stream paths are not permitted');
    }
  }
  const candidate = path.isAbsolute(input) ? path.resolve(input) : path.resolve(cwd, input);
  if (portalFence?.allowedRoot) {
    return assertPathInsideWorkspace(candidate, portalFence.allowedRoot).realPath;
  }
  return candidate;
}

function displayRelPath(absPath, cwd) {
  const rel = path.relative(cwd, absPath);
  if (!rel) return '.';
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/');
  return absPath;
}

async function toolReadFile(args, ctx) {
  const rawPath = args?.path ?? args?.file_path ?? '';
  const target = resolveToolPath(rawPath, ctx);
  let stat;
  try {
    stat = fs.statSync(target);
  } catch (err) {
    return { ok: false, output: `read_file error: cannot access "${rawPath}" (${err?.code || err?.message})` };
  }
  if (!stat.isFile()) {
    return { ok: false, output: `read_file error: "${rawPath}" is not a regular file` };
  }
  const startLine = Math.max(1, Number.isFinite(Number(args?.start_line)) ? Math.floor(Number(args.start_line)) : 1);
  const wantedEnd = Number.isFinite(Number(args?.end_line)) ? Math.floor(Number(args.end_line)) : startLine + 399;
  // A large file: only the lines asked for, from the GPU text service when there is one (null otherwise).
  const window = stat.size >= gpuReadMinBytes() && !ctx.portalFence?.allowedRoot
    ? await gpuReadLines(target, { startLine, endLine: wantedEnd, maxBytes: MAX_READ_FILE_BYTES * 4, signal: ctx.signal })
    : null;
  if (!window && stat.size > MAX_READ_SOURCE_SIZE) {
    return {
      ok: false,
      output: `read_file error: "${displayRelPath(target, ctx.cwd)}" is ${stat.size} bytes (exceeds ${MAX_READ_SOURCE_SIZE} byte limit). Use grep_search to inspect specific lines.`,
    };
  }
  let totalLines = window?.totalLines;
  let lineAt = window?.lineAt;
  if (!window) {
    const buf = fs.readFileSync(target);
    if (isBinaryBuffer(buf)) {
      return { ok: true, output: `[binary file: ${displayRelPath(target, ctx.cwd)}, ${buf.length} bytes]` };
    }
    const text = buf.toString('utf8').replace(/\r\n/g, '\n');
    const lines = text.length === 0 ? [] : text.split('\n');
    totalLines = lines.length;
    lineAt = (n) => lines[n - 1];
  }
  if (totalLines === 0) {
    return { ok: true, output: `[empty file: ${displayRelPath(target, ctx.cwd)}]` };
  }
  const endLine = Math.min(totalLines, Math.max(startLine, wantedEnd));

  if (startLine > totalLines) {
    return { ok: false, output: `read_file error: start_line ${startLine} exceeds file length (${totalLines} lines)` };
  }

  const outLines = [];
  let byteCount = 0;
  let lastShown = startLine - 1;
  let truncatedByBytes = false;
  for (let ln = startLine; ln <= endLine; ln += 1) {
    const formatted = `${ln}: ${lineAt(ln)}`;
    const lineBytes = Buffer.byteLength(formatted, 'utf8') + 1;
    if (outLines.length > 0 && byteCount + lineBytes > MAX_READ_FILE_BYTES) {
      truncatedByBytes = true;
      break;
    }
    if (outLines.length === 0 && lineBytes > MAX_READ_FILE_BYTES) {
      outLines.push(truncateUtf8(formatted, MAX_READ_FILE_BYTES - 32, ' ... [line truncated]'));
      lastShown = ln;
      truncatedByBytes = true;
      break;
    }
    outLines.push(formatted);
    byteCount += lineBytes;
    lastShown = ln;
  }

  const header = `File: ${displayRelPath(target, ctx.cwd)} (lines ${startLine}-${lastShown} of ${totalLines})`;
  const trailer = (lastShown < totalLines || truncatedByBytes)
    ? `\n... [${totalLines - lastShown} more lines; call read_file with start_line=${lastShown + 1} to continue]`
    : '';
  return { ok: true, output: `${header}\n${outLines.join('\n')}${trailer}` };
}

function toolListDir(args, ctx) {
  const rawPath = args?.path ?? '.';
  const target = resolveToolPath(rawPath, { ...ctx, allowEmpty: true });
  let stat;
  try {
    stat = fs.statSync(target);
  } catch (err) {
    return { ok: false, output: `list_dir error: cannot access "${rawPath}" (${err?.code || err?.message})` };
  }
  if (!stat.isDirectory()) {
    return { ok: false, output: `list_dir error: "${rawPath}" is not a directory` };
  }

  const maxDepth = Math.max(1, Math.min(4, Number.isFinite(Number(args?.depth)) ? Math.floor(Number(args.depth)) : 2));
  const lines = [];
  let truncated = false;

  const walk = (dir, depth, prefix) => {
    if (lines.length >= MAX_LIST_DIR_ENTRIES) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => {
      const ad = a.isDirectory() ? 0 : 1;
      const bd = b.isDirectory() ? 0 : 1;
      if (ad !== bd) return ad - bd;
      return a.name.localeCompare(b.name);
    });
    for (const ent of entries) {
      if (lines.length >= MAX_LIST_DIR_ENTRIES) {
        truncated = true;
        return;
      }
      if (ent.isDirectory() && IGNORED_DIRS.has(ent.name)) continue;
      const abs = path.join(dir, ent.name);
      if (ctx.portalFence?.allowedRoot) {
        try {
          assertPathInsideWorkspace(abs, ctx.portalFence.allowedRoot);
        } catch {
          continue;
        }
      }
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        lines.push(`${rel}/`);
        if (depth < maxDepth) walk(abs, depth + 1, rel);
      } else if (ent.isFile()) {
        let sizeStr = '';
        try {
          sizeStr = ` (${fs.statSync(abs).size} B)`;
        } catch {}
        lines.push(`${rel}${sizeStr}`);
      } else if (ent.isSymbolicLink()) {
        lines.push(`${rel}@`);
      }
    }
  };

  walk(target, 1, '');
  const header = `Directory: ${displayRelPath(target, ctx.cwd)} (depth=${maxDepth})`;
  const body = lines.length ? lines.join('\n') : '(empty)';
  const trailer = truncated ? `\n... [truncated at ${MAX_LIST_DIR_ENTRIES} entries]` : '';
  return { ok: true, output: truncateUtf8(`${header}\n${body}${trailer}`, MAX_LIST_DIR_BYTES, '\n... [truncated]') };
}

function toolGlobFiles(args, ctx) {
  const pattern = String(args?.pattern || '').trim();
  if (!pattern) {
    return { ok: false, output: 'glob_files error: "pattern" is required' };
  }
  const rawBase = args?.path ?? '.';
  const baseDir = resolveToolPath(rawBase, { ...ctx, allowEmpty: true });
  let stat;
  try {
    stat = fs.statSync(baseDir);
  } catch (err) {
    return { ok: false, output: `glob_files error: cannot access "${rawBase}" (${err?.code || err?.message})` };
  }
  if (!stat.isDirectory()) {
    return { ok: false, output: `glob_files error: "${rawBase}" is not a directory` };
  }

  const regex = globToRegExp(pattern);
  const matchBasename = !pattern.includes('/') && !pattern.includes('\\');
  const includeIgnored = new Set();
  for (const d of IGNORED_DIRS) {
    if (pattern.includes(d)) includeIgnored.add(d);
  }

  const matches = [];
  let visited = 0;
  let capped = false;
  const stack = [{ dir: baseDir, rel: '' }];

  while (stack.length > 0 && matches.length < MAX_GLOB_RESULTS && visited < MAX_GLOB_VISITED) {
    const { dir, rel } = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const subdirs = [];
    for (const ent of entries) {
      visited += 1;
      if (visited >= MAX_GLOB_VISITED) {
        capped = true;
        break;
      }
      if (ent.isDirectory() && IGNORED_DIRS.has(ent.name) && !includeIgnored.has(ent.name)) continue;
      const abs = path.join(dir, ent.name);
      if (ctx.portalFence?.allowedRoot) {
        try {
          assertPathInsideWorkspace(abs, ctx.portalFence.allowedRoot);
        } catch {
          continue;
        }
      }
      const childRel = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        subdirs.push({ dir: abs, rel: childRel });
      } else if (ent.isFile()) {
        if (regex.test(childRel) || (matchBasename && regex.test(ent.name))) {
          matches.push(childRel);
          if (matches.length >= MAX_GLOB_RESULTS) {
            capped = true;
            break;
          }
        }
      }
    }
    for (let i = subdirs.length - 1; i >= 0; i -= 1) {
      stack.push(subdirs[i]);
    }
  }

  if (matches.length === 0) {
    return { ok: true, output: `No files matched "${pattern}" in ${displayRelPath(baseDir, ctx.cwd)}` };
  }
  const trailer = capped ? `\n... [results capped at ${matches.length} matches]` : '';
  return { ok: true, output: `${matches.join('\n')}${trailer}` };
}

function compileSearchPattern(pattern, caseSensitive = true) {
  const flags = caseSensitive ? '' : 'i';
  try {
    return new RegExp(pattern, flags);
  } catch {
    const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(escaped, flags);
  }
}

function formatRgOutput(out, { pattern, maxResults, cwd }) {
  if (!out.trim()) return `No matches found for "${pattern}"`;
  const rawLines = out.split(/\r?\n/).filter(Boolean);
  const sliced = rawLines.slice(0, maxResults).map((line) => {
    // Normalize absolute target prefix to workspace-relative path for readability.
    let clean = line;
    if (clean.startsWith(cwd + path.sep)) {
      clean = clean.slice(cwd.length + 1);
    }
    return clean.length > MAX_GREP_LINE_CHARS ? `${clean.slice(0, MAX_GREP_LINE_CHARS)}…` : clean;
  });
  const trailer = rawLines.length > maxResults
    ? `\n... [showing ${maxResults} of ${rawLines.length}+ matches]`
    : '';
  return truncateUtf8(`${sliced.join('\n')}${trailer}`, MAX_GREP_BYTES, '\n... [truncated]');
}

async function runRgGrep({ pattern, target, glob, maxResults, caseSensitive, cwd, env, signal, spawnImpl }) {
  const rgArgs = [
    '--no-heading',
    '--line-number',
    '--with-filename',
    '--color', 'never',
    '--max-filesize', '2M',
  ];
  if (!caseSensitive) rgArgs.push('-i');
  if (glob) rgArgs.push('--glob', glob);
  rgArgs.push('--glob', '!.git/**', '--glob', '!node_modules/**');
  rgArgs.push('-e', pattern, target);

  return new Promise((resolve) => {
    let settled = false;
    let out = '';
    let outBytes = 0;
    let child;
    const done = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(val);
    };
    const onAbort = () => {
      if (child) killTree(child, { graceMs: 300 });
      done({ fallback: false, ok: false, aborted: true, output: 'grep_search aborted' });
    };
    try {
      child = spawnLocalCommand('rg', rgArgs, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      }, spawnImpl);
    } catch {
      resolve({ fallback: true });
      return;
    }
    const timer = setTimeout(() => {
      killTree(child, { graceMs: 300 });
      done({ fallback: false, ok: true, output: truncateUtf8(out, MAX_GREP_BYTES, '\n... [grep timed out]') });
    }, 15_000);
    timer.unref?.();
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdout?.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      const remaining = (MAX_GREP_BYTES * 2) - outBytes;
      if (remaining <= 0) return;
      const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
      outBytes += slice.length;
      out += slice.toString('utf8');
    });
    child.once('error', () => done({ fallback: true }));
    child.once('close', (code) => {
      // rg exit 0 = matches found, 1 = no matches, 2 = error (e.g. invalid regex) -> fallback to Node search
      if (code !== 0 && code !== 1) {
        done({ fallback: true });
        return;
      }
      done({ fallback: false, ok: true, output: formatRgOutput(out, { pattern, maxResults, cwd }) });
    });
  });
}

async function toolGrepSearch(args, ctx) {
  const pattern = String(args?.pattern ?? args?.query ?? '').trim();
  if (!pattern) {
    return { ok: false, output: 'grep_search error: "pattern" is required' };
  }
  const rawTarget = args?.path ?? '.';
  const target = resolveToolPath(rawTarget, { ...ctx, allowEmpty: true });
  let stat;
  try {
    stat = fs.statSync(target);
  } catch (err) {
    return { ok: false, output: `grep_search error: cannot access "${rawTarget}" (${err?.code || err?.message})` };
  }
  const rawGlob = args?.glob ?? args?.include;
  const glob = typeof rawGlob === 'string' && rawGlob.trim() && rawGlob.trim() !== '*' ? rawGlob.trim() : '';
  const rawMax = args?.max_results ?? args?.maxResults;
  const maxResults = Math.max(1, Math.min(MAX_GREP_MAX_RESULTS, Number.isFinite(Number(rawMax)) ? Math.floor(Number(rawMax)) : MAX_GREP_DEFAULT_RESULTS));
  const caseSensitive = (args?.case_sensitive ?? args?.caseSensitive) !== false;

  // Use ripgrep when available and workspace is not portal-fenced; fall back cleanly to pure Node.
  if (!ctx.portalFence?.allowedRoot && !ctx.preferPureNodeGrep) {
    // One very large file: the GPU text service prints what ripgrep would, when there is one (null otherwise).
    const printed = stat.isFile() && !glob && stat.size >= gpuGrepMinBytes()
      ? await gpuGrepFile(target, { pattern, caseSensitive, maxBytes: MAX_GREP_BYTES * 2, signal: ctx.signal, env: ctx.childEnv || {} })
      : null;
    if (printed !== null) {
      return { ok: true, output: formatRgOutput(printed, { pattern, maxResults, cwd: ctx.cwd }) };
    }
    const rgRes = await runRgGrep({
      pattern,
      target,
      glob,
      maxResults,
      caseSensitive,
      cwd: ctx.cwd,
      env: ctx.childEnv,
      signal: ctx.signal,
      spawnImpl: ctx.spawnImpl,
    });
    if (!rgRes.fallback) {
      return { ok: rgRes.ok, output: rgRes.output };
    }
  }

  const regex = compileSearchPattern(pattern, caseSensitive);
  const globRe = glob ? globToRegExp(glob) : null;
  const globBasenameOnly = Boolean(glob && !glob.includes('/') && !glob.includes('\\'));
  const results = [];
  let visitedFiles = 0;
  let capped = false;

  const searchFile = (absPath) => {
    if (results.length >= maxResults) {
      capped = true;
      return;
    }
    let st;
    try {
      st = fs.statSync(absPath);
    } catch {
      return;
    }
    if (!st.isFile() || st.size === 0 || st.size > MAX_GREP_FILE_SIZE) return;
    let buf;
    try {
      buf = fs.readFileSync(absPath);
    } catch {
      return;
    }
    if (isBinaryBuffer(buf)) return;
    const rel = displayRelPath(absPath, ctx.cwd);
    const lines = buf.toString('utf8').replace(/\r\n/g, '\n').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (regex.test(line)) {
        const snippet = line.length > MAX_GREP_LINE_CHARS ? `${line.slice(0, MAX_GREP_LINE_CHARS)}…` : line;
        results.push(`${rel}:${i + 1}:${snippet}`);
        if (results.length >= maxResults) {
          capped = true;
          return;
        }
      }
    }
  };

  if (stat.isFile()) {
    searchFile(target);
  } else if (stat.isDirectory()) {
    const stack = [{ dir: target, rel: '' }];
    while (stack.length > 0 && !capped && visitedFiles < 5000) {
      if (ctx.signal?.aborted) {
        return { ok: false, output: 'grep_search aborted' };
      }
      const { dir, rel } = stack.pop();
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      const subdirs = [];
      for (const ent of entries) {
        if (capped) break;
        if (ent.isDirectory() && IGNORED_DIRS.has(ent.name)) continue;
        const abs = path.join(dir, ent.name);
        if (ctx.portalFence?.allowedRoot) {
          try {
            assertPathInsideWorkspace(abs, ctx.portalFence.allowedRoot);
          } catch {
            continue;
          }
        }
        const childRel = rel ? `${rel}/${ent.name}` : ent.name;
        if (ent.isDirectory()) {
          subdirs.push({ dir: abs, rel: childRel });
        } else if (ent.isFile()) {
          if (globRe && !globRe.test(childRel) && !(globBasenameOnly && globRe.test(ent.name))) continue;
          visitedFiles += 1;
          searchFile(abs);
        }
      }
      for (let i = subdirs.length - 1; i >= 0; i -= 1) {
        stack.push(subdirs[i]);
      }
    }
  }

  if (results.length === 0) {
    return { ok: true, output: `No matches found for "${pattern}" in ${displayRelPath(target, ctx.cwd)}` };
  }
  const trailer = capped ? `\n... [capped at ${maxResults} matches]` : '';
  return { ok: true, output: truncateUtf8(`${results.join('\n')}${trailer}`, MAX_GREP_BYTES, '\n... [truncated]') };
}

function toolWriteFile(args, ctx) {
  if (!ctx.isAct) {
    return { ok: false, output: 'Permission denied: write_file is disabled outside ACT (Work) mode.' };
  }
  const rawPath = args?.path ?? args?.file_path ?? '';
  if (typeof args?.content !== 'string') {
    return { ok: false, output: 'write_file error: "content" must be a string' };
  }
  const target = resolveToolPath(rawPath, ctx);
  const guard = checkFileMutationGuard(target, { toolName: 'write_file', runtimeRoot: ctx.runtimeRoot, extraSealedRoots: ctx.extraSealedRoots });
  if (guard.blocked) {
    return { ok: false, output: guard.reason };
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, args.content, 'utf8');
  const bytes = Buffer.byteLength(args.content, 'utf8');
  const lines = args.content.length === 0 ? 0 : args.content.replace(/\r\n/g, '\n').split('\n').length;
  return {
    ok: true,
    output: `Wrote ${displayRelPath(target, ctx.cwd)} (${bytes} bytes, ${lines} lines)`,
  };
}

function toolEditFile(args, ctx) {
  if (!ctx.isAct) {
    return { ok: false, output: 'Permission denied: edit_file is disabled outside ACT (Work) mode.' };
  }
  const rawPath = args?.path ?? args?.file_path ?? '';
  const targetStr = typeof args?.target === 'string'
    ? args.target
    : (typeof args?.old_string === 'string'
      ? args.old_string
      : (typeof args?.oldText === 'string' ? args.oldText : ''));
  const replacementStr = typeof args?.replacement === 'string'
    ? args.replacement
    : (typeof args?.new_string === 'string'
      ? args.new_string
      : (typeof args?.newText === 'string' ? args.newText : undefined));

  if (!targetStr) {
    return { ok: false, output: 'edit_file error: "target" must be a non-empty string' };
  }
  if (typeof replacementStr !== 'string') {
    return { ok: false, output: 'edit_file error: "replacement" must be a string' };
  }

  const filePath = resolveToolPath(rawPath, ctx);
  const guard = checkFileMutationGuard(filePath, { toolName: 'edit_file', runtimeRoot: ctx.runtimeRoot, extraSealedRoots: ctx.extraSealedRoots });
  if (guard.blocked) {
    return { ok: false, output: guard.reason };
  }
  let original;
  try {
    original = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    return { ok: false, output: `edit_file error: cannot read "${rawPath}" (${err?.code || err?.message})` };
  }

  const parts = original.split(targetStr);
  const count = parts.length - 1;
  if (count === 0) {
    return { ok: false, output: `edit_file error: target text not found in "${displayRelPath(filePath, ctx.cwd)}". Read the file first to verify exact whitespace and content.` };
  }
  const replaceAll = args?.replace_all === true || args?.replaceAll === true;
  if (count > 1 && !replaceAll) {
    return { ok: false, output: `edit_file error: target text matched ${count} occurrences in "${displayRelPath(filePath, ctx.cwd)}". Provide more surrounding context or pass replace_all: true.` };
  }

  const updated = parts.join(replacementStr);
  fs.writeFileSync(filePath, updated, 'utf8');
  return {
    ok: true,
    output: `Edited ${displayRelPath(filePath, ctx.cwd)} (${count} replacement${count === 1 ? '' : 's'})`,
  };
}

function resolveShellLaunch(command, env) {
  if (process.platform === 'win32') {
    const comspec = String(env?.ComSpec || env?.COMSPEC || process.env.ComSpec || 'cmd.exe').trim() || 'cmd.exe';
    return { bin: comspec, args: ['/d', '/s', '/c', command] };
  }
  if (fs.existsSync('/bin/bash')) {
    return { bin: '/bin/bash', args: ['-lc', command] };
  }
  return { bin: '/bin/sh', args: ['-c', command] };
}

async function toolRunCommand(args, ctx) {
  if (!ctx.isAct) {
    return { ok: false, output: 'Permission denied: run_command is disabled outside ACT (Work) mode.' };
  }
  const rawCmd = typeof args?.command === 'string'
    ? args.command
    : (typeof args?.cmd === 'string' ? args.cmd : '');
  const command = rawCmd.trim();
  if (!command) {
    return { ok: false, output: 'run_command error: "command" must be a non-empty string' };
  }
  const rawSec = Number(args?.timeout_sec ?? args?.timeoutSec ?? (Number.isFinite(Number(args?.timeoutMs)) ? Number(args.timeoutMs) / 1000 : NaN));
  const timeoutSec = Number.isFinite(rawSec) && rawSec > 0
    ? Math.max(1, Math.min(MAX_CMD_TIMEOUT_SEC, Math.round(rawSec)))
    : DEFAULT_CMD_TIMEOUT_SEC;
  const cmdCwd = args?.cwd
    ? resolveToolPath(args.cwd, ctx)
    : (ctx.portalFence?.allowedRoot ? assertPathInsideWorkspace(ctx.cwd, ctx.portalFence.allowedRoot).realPath : ctx.cwd);

  const cmdGuard = checkCommandGuard(command, {
    cwd: cmdCwd,
    runtimeRoot: ctx.runtimeRoot,
    extraSealedRoots: ctx.extraSealedRoots,
    hubPid: ctx.hubPid,
    serviceUnit: ctx.serviceUnit,
  });
  if (cmdGuard.blocked) {
    return { ok: false, output: cmdGuard.reason };
  }

  if (ctx.signal?.aborted) {
    return { ok: false, output: 'run_command aborted' };
  }

  const shellLaunch = resolveShellLaunch(command, ctx.childEnv);
  let spawnCmd = shellLaunch.bin;
  let spawnArgs = shellLaunch.args;
  let spawnCwd = cmdCwd;
  let spawnEnv = { ...ctx.childEnv };

  if (ctx.openShell?.enabled && ctx.openShell?.sandbox) {
    const wrapped = buildOpenShellExecArgs({
      sandbox: ctx.openShell.sandbox,
      workdir: ctx.openShell.workdir,
      command: '/bin/sh',
      args: ['-c', command],
      timeoutSec,
      sshTarget: ctx.openShell.sshTarget || null,
      openshellBin: ctx.openShell.openshellBin || 'openshell',
    });
    spawnCmd = wrapped.command;
    spawnArgs = wrapped.args;
    spawnCwd = ctx.cwd;
  } else if (ctx.portalFence?.allowedRoot) {
    const fenced = buildBwrapCliLaunchSpec({
      command: spawnCmd,
      args: spawnArgs,
      cwd: spawnCwd,
      env: spawnEnv,
      allowedRoot: ctx.portalFence.allowedRoot,
      extraRoBinds: ctx.portalFence.extraRoBinds || [],
      extraRwBinds: ctx.portalFence.extraRwBinds || [],
      shareNet: ctx.portalFence.shareNet !== false,
      required: Boolean(ctx.portalFence.required),
    });
    if (fenced) {
      spawnCmd = fenced.command;
      spawnArgs = fenced.args;
      spawnCwd = fenced.cwd;
      spawnEnv = fenced.env;
    }
  }

  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let outBytes = 0;
    let errBytes = 0;
    let truncated = false;
    let timedOut = false;
    let aborted = false;
    let child;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ctx.signal) ctx.signal.removeEventListener('abort', onAbort);
      resolve(result);
    };

    try {
      child = (ctx.spawnImpl || spawn)(spawnCmd, spawnArgs, {
        cwd: spawnCwd,
        env: spawnEnv,
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      finish({ ok: false, output: `run_command spawn failed: ${scrubSecrets(err?.message || String(err))}` });
      return;
    }

    const outputWith = (...head) => {
      const sections = head;
      if (stdout.trim()) sections.push(`stdout:\n${stdout.trimEnd()}`);
      if (stderr.trim()) sections.push(`stderr:\n${stderr.trimEnd()}`);
      if (truncated) sections.push('[output truncated]');
      return truncateUtf8(sections.join('\n'), MAX_CMD_OUTPUT_BYTES, '\n... [output truncated]');
    };
    const onClose = (code) => finish({
      ok: !timedOut && !aborted && code === 0,
      output: outputWith(...(timedOut ? [`[timed out after ${timeoutSec}s]`] : []), ...(aborted ? ['[aborted]'] : []), `exit_code: ${code ?? 'null'}`),
    });
    // Stops the whole process group. A process that left the group can keep the output open; the call ends all the same.
    const stop = () => {
      killTree(child, { graceMs: 800 });
      setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        onClose(child.exitCode);
      }, 2_000).unref?.();
    };

    const onAbort = () => {
      aborted = true;
      stop();
    };
    if (ctx.signal) {
      if (ctx.signal.aborted) {
        onAbort();
      } else {
        ctx.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutSec * 1000);
    timer.unref?.();

    const maxPerStream = MAX_CMD_OUTPUT_BYTES;
    child.stdout?.on('data', (chunk) => {
      ctx.onActivity?.();
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      const rem = maxPerStream - outBytes;
      if (rem <= 0) { truncated = true; return; }
      const slice = buf.length > rem ? buf.subarray(0, rem) : buf;
      if (slice.length < buf.length) truncated = true;
      outBytes += slice.length;
      stdout += slice.toString('utf8');
    });

    child.stderr?.on('data', (chunk) => {
      ctx.onActivity?.();
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      const rem = maxPerStream - errBytes;
      if (rem <= 0) { truncated = true; return; }
      const slice = buf.length > rem ? buf.subarray(0, rem) : buf;
      if (slice.length < buf.length) truncated = true;
      errBytes += slice.length;
      stderr += slice.toString('utf8');
    });

    if (ctx.call) {
      // Inside a sandbox the process number means nothing to the model's own commands.
      const reachable = spawnCmd === shellLaunch.bin && process.platform !== 'win32';
      ctx.call.progress = () => ({ output: outputWith(), stop: reachable && child.pid ? `kill -TERM -- -${child.pid}` : null });
    }

    child.once('error', (err) => {
      finish({ ok: false, output: `run_command error: ${scrubSecrets(err?.message || String(err))}` });
    });

    child.once('close', onClose);
  });
}

function getAgentToolDefinitions({
  mode = 'ACT',
  mcpServers = [],
  allowSubagents = false,
  maxConcurrentSubagents = DEFAULT_MAX_CONCURRENT_SUBAGENTS,
} = {}) {
  const isAct = String(mode || 'ACT').trim().toUpperCase() === 'ACT';
  const hasMcp = Array.isArray(mcpServers) && mcpServers.length > 0;
  const serverListHint = hasMcp ? ` Configured servers: ${mcpServers.join(', ')}.` : '';

  const defs = [
    {
      name: 'read_file',
      description: 'Read a UTF-8 text file with 1-based line numbers. Use start_line and end_line for large files.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path relative to workspace root or absolute path.' },
          start_line: { type: 'integer', description: '1-based inclusive start line (default 1).' },
          end_line: { type: 'integer', description: '1-based inclusive end line (optional).' },
        },
        required: ['path'],
      },
    },
    {
      name: 'list_dir',
      description: 'List directory entries up to a bounded depth (ignores .git and node_modules by default).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Directory path (defaults to workspace root ".").' },
          depth: { type: 'integer', description: 'Traversal depth 1..4 (default 2).' },
        },
      },
    },
    {
      name: 'glob_files',
      description: 'Find workspace files matching a glob pattern such as "**/*.mjs" or "src/*.ts".',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Glob pattern to match.' },
          path: { type: 'string', description: 'Optional base directory (defaults to ".").' },
        },
        required: ['pattern'],
      },
    },
    {
      name: 'grep_search',
      description: 'Search files for a regex or literal text pattern with line numbers.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Regular expression or literal string to search for.' },
          path: { type: 'string', description: 'Optional file or directory to search (defaults to ".").' },
          glob: { type: 'string', description: 'Optional file glob filter (e.g. "*.mjs").' },
          max_results: { type: 'integer', description: 'Maximum matches to return (default 50, max 200).' },
          case_sensitive: { type: 'boolean', description: 'Case-sensitive search (default true).' },
        },
        required: ['pattern'],
      },
    },
  ];

  if (hasMcp) {
    defs.push(
      {
        name: 'mcp_list_tools',
        description: `Discover tools exposed by configured MCP servers (returns names, descriptions, and input schemas).${serverListHint}`,
        parameters: {
          type: 'object',
          properties: {
            server: { type: 'string', description: 'Optional MCP server name to inspect (omit to inspect all).' },
            query: { type: 'string', description: 'Optional keyword filter across server, tool name, and description.' },
            limit: { type: 'integer', description: 'Maximum tools to return (default 30).' },
            offset: { type: 'integer', description: 'Continue discovery at nextOffset from a previous page.' },
          },
        },
      },
      {
        name: 'mcp_call_tool',
        description: `Invoke a tool on a configured MCP server.${serverListHint}${isAct ? '' : ' READ-ONLY MODE: invoke only read-only/query MCP tools; do not mutate external state.'}`,
        parameters: {
          type: 'object',
          properties: {
            server: { type: 'string', description: 'Target MCP server name.' },
            name: { type: 'string', description: 'Exact MCP tool name (from mcp_list_tools).' },
            arguments: { type: 'object', description: 'JSON object of tool arguments matching the tool inputSchema.' },
          },
          required: ['server', 'name'],
        },
      },
    );
  }

  if (isAct) {
    defs.push(
      {
        name: 'write_file',
        description: 'Create or overwrite a UTF-8 file (creates parent directories automatically).',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'File path relative to workspace root or absolute path.' },
            content: { type: 'string', description: 'Complete file content to write.' },
          },
          required: ['path', 'content'],
        },
      },
      {
        name: 'edit_file',
        description: 'Perform an exact string replacement in an existing UTF-8 file. Fails if target is missing or ambiguous unless replace_all is true.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'File path to edit.' },
            target: { type: 'string', description: 'Exact existing text to replace.' },
            replacement: { type: 'string', description: 'Replacement text.' },
            replace_all: { type: 'boolean', description: 'Replace every occurrence if true (default false).' },
          },
          required: ['path', 'target', 'replacement'],
        },
      },
      {
        name: 'run_command',
        description: 'Run a non-interactive shell command in the workspace directory and return exit code, stdout, and stderr.',
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string', description: 'Shell command to execute.' },
            timeout_sec: { type: 'integer', description: 'Timeout in seconds (default 30, max 240).' },
            cwd: { type: 'string', description: 'Optional working subdirectory.' },
          },
          required: ['command'],
        },
      },
    );
  }

  if (allowSubagents) {
    const subCap = Math.max(1, Math.min(MAX_CONCURRENT_SUBAGENTS, Math.round(Number(maxConcurrentSubagents) || DEFAULT_MAX_CONCURRENT_SUBAGENTS)));
    defs.push({
      name: 'spawn_subagent',
      description: isAct
        ? `Spawn an isolated parallel subagent with its own clean context window to research files, inspect code, or handle an independent subtask. Emit multiple spawn_subagent calls in the same assistant turn to run up to ${subCap} in parallel.`
        : `Spawn an isolated parallel read-only subagent with its own clean context window to inspect files, search code, or answer a focused question. Emit multiple spawn_subagent calls in the same assistant turn to run up to ${subCap} in parallel.`, 
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Short descriptive role or label (e.g. "API Auditor", "Test Reader").' },
          task: { type: 'string', description: 'Complete, self-contained task prompt specifying exact paths/questions and what to return.' },
          read_only: {
            type: 'boolean',
            description: isAct
              ? 'Set true to keep the subagent strictly read-only; omit or set false to inherit ACT mode.'
              : 'Always true in READ mode (subagents strictly inherit read-only mode).',
          },
          max_steps: { type: 'integer', description: `Optional tool-step budget for this subagent (1..${MAX_SUBAGENT_STEPS}, default ${DEFAULT_SUBAGENT_MAX_STEPS}).` },
          time_budget_sec: { type: 'integer', description: `Optional wall-clock soft budget in seconds (60..${MAX_SUBAGENT_SOFT_BUDGET_SEC}, default ${DEFAULT_SUBAGENT_SOFT_BUDGET_SEC}) before graceful final synthesis.` },
          cwd: { type: 'string', description: 'Optional working subdirectory inside the workspace.' },
        },
        required: ['task'],
      },
    });
  }

  return defs;
}

const TESOLO_TOOL_ALIAS_MAP = Object.freeze({
  workspace_read_file: 'read_file',
  workspace_write_file: 'write_file',
  workspace_patch_file: 'edit_file',
  workspace_list: 'list_dir',
  workspace_glob: 'glob_files',
  workspace_search: 'grep_search',
  computer_exec: 'run_command',
});

export function getTesoloMcpToolDefinitions({ mode = 'ACT', includeAliases = true } = {}) {
  const isAct = String(mode || 'ACT').trim().toUpperCase() === 'ACT';
  const baseDefs = getAgentToolDefinitions({ mode: isAct ? 'ACT' : 'READ', mcpServers: [], allowSubagents: false });
  const mcpTools = baseDefs.map((def) => ({
    name: def.name,
    description: def.description,
    inputSchema: def.parameters,
  }));

  if (!includeAliases) return mcpTools;

  const byName = new Map(baseDefs.map((d) => [d.name, d]));
  const aliases = [
    ['workspace_read_file', 'read_file', 'Alias for read_file: read a UTF-8 workspace file with 1-based line numbers.'],
    ['workspace_list', 'list_dir', 'Alias for list_dir: list directory entries in the workspace.'],
    ['workspace_glob', 'glob_files', 'Alias for glob_files: find files matching a glob pattern.'],
    [
      'workspace_search',
      'grep_search',
      'Alias for grep_search: search workspace files for a regex or literal text pattern.',
      {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Regular expression or literal string to search for.' },
          query: { type: 'string', description: 'Alias for pattern.' },
          path: { type: 'string', description: 'Optional file or directory to search (defaults to ".").' },
          glob: { type: 'string', description: 'Optional file glob filter (e.g. "*.mjs").' },
          include: { type: 'string', description: 'Alias for glob.' },
          max_results: { type: 'integer', description: 'Maximum matches to return (default 50, max 200).' },
          case_sensitive: { type: 'boolean', description: 'Case-sensitive search (default true).' },
        },
      },
    ],
  ];

  if (isAct) {
    aliases.push(
      ['workspace_write_file', 'write_file', 'Alias for write_file: create or overwrite a UTF-8 file in the workspace.'],
      [
        'workspace_patch_file',
        'edit_file',
        'Alias for edit_file: replace an exact string span in an existing UTF-8 file.',
        {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'File path to edit.' },
            target: { type: 'string', description: 'Exact existing text to replace.' },
            oldText: { type: 'string', description: 'Alias for target.' },
            replacement: { type: 'string', description: 'Replacement text.' },
            newText: { type: 'string', description: 'Alias for replacement.' },
            replace_all: { type: 'boolean', description: 'Replace every occurrence if true (default false).' },
          },
          required: ['path'],
        },
      ],
      ['computer_exec', 'run_command', 'Alias for run_command: execute a non-interactive shell command in the workspace.'],
    );
  }

  for (const [aliasName, canonical, desc, customSchema] of aliases) {
    const src = byName.get(canonical);
    if (!src) continue;
    mcpTools.push({
      name: aliasName,
      description: desc,
      inputSchema: customSchema || src.parameters,
    });
  }
  return mcpTools;
}

export function tesoloToolName(name) {
  return TESOLO_TOOL_ALIAS_MAP[name] || name;
}

export async function executeTesoloWorkspaceTool(rawToolName, rawArgs = {}, options = {}) {
  const name = String(rawToolName || '').trim();
  const canonical = TESOLO_TOOL_ALIAS_MAP[name] || name;
  const resolvedCwd = path.resolve(options.cwd || process.cwd());
  const isAct = String(options.mode || 'ACT').trim().toUpperCase() === 'ACT';
  const baseEnv = options.env && typeof options.env === 'object' ? options.env : process.env;
  const childEnv = options.childEnv || scrubEnvForSubscriptionCli(baseEnv);
  const normalizedOpenShell = normalizeLeadOpenShell(options.openShell);
  const toolCtx = {
    cwd: resolvedCwd,
    portalFence: options.portalFence || null,
    runtimeRoot: options.runtimeRoot,
    extraSealedRoots: options.extraSealedRoots,
    hubPid: options.hubPid,
    serviceUnit: options.serviceUnit,
    openShell: normalizedOpenShell,
    isAct,
    childEnv,
    signal: options.signal || null,
    onActivity: options.onActivity || null,
    spawnImpl: options.spawnImpl || spawn,
    preferPureNodeGrep: Boolean(options.preferPureNodeGrep),
  };
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
  try {
    let res;
    if (canonical === 'read_file') res = await toolReadFile(args, toolCtx);
    else if (canonical === 'list_dir') res = toolListDir(args, toolCtx);
    else if (canonical === 'glob_files') res = toolGlobFiles(args, toolCtx);
    else if (canonical === 'grep_search') res = await toolGrepSearch(args, toolCtx);
    else if (canonical === 'write_file') res = toolWriteFile(args, toolCtx);
    else if (canonical === 'edit_file') res = toolEditFile(args, toolCtx);
    else if (canonical === 'run_command') res = await toolRunCommand(args, toolCtx);
    else return { ok: false, unknownTool: true, output: `Unknown TESolo workspace tool "${name}".` };
    return {
      ok: Boolean(res?.ok),
      output: redactSensitiveOutput(res?.output ?? '', options.apiKey || null),
    };
  } catch (err) {
    return {
      ok: false,
      output: `Tool "${name}" error: ${scrubSecrets(String(err?.message || err))}`,
    };
  }
}

const TOOL_SLIDING_WINDOW_SIZE = 24;
const TOOL_SLIDING_WINDOW_MIN_REPEATS = 3;

const PROSE_REPEAT_WINDOW_SIZE = 8;
const PROSE_REPEAT_MIN_PRIOR_MATCHES = 2;
const PROSE_REPEAT_MIN_CHARS = 24;

export const REPEATED_NARRATION_LOOP_BLOCKED_MSG = 'Repeated assistant narration loop stopped by TESolo loop guard: the model emitted the same step narration repeatedly without making progress.';

export function detectSlidingWindowToolLoop(sigs, incomingSigs = null, {
  windowSize = TOOL_SLIDING_WINDOW_SIZE,
  minRepeats = TOOL_SLIDING_WINDOW_MIN_REPEATS,
} = {}) {
  if (!Array.isArray(sigs) || sigs.length < minRepeats) return null;
  const tail = sigs.slice(-windowSize);
  const counts = new Map();
  for (const s of tail) counts.set(s, (counts.get(s) || 0) + 1);
  const checkSet = Array.isArray(incomingSigs) && incomingSigs.length > 0
    ? new Set(incomingSigs)
    : new Set([tail[tail.length - 1]]);
  for (const sig of checkSet) {
    const c = counts.get(sig) || 0;
    if (c >= minRepeats) {
      return { sig, count: c, windowSize: tail.length };
    }
  }
  return null;
}


export function normalizeStepProseForLoopCheck(text) {
  if (typeof text !== 'string') return '';
  const cleaned = text
    .replace(/`[^`]*`/g, ' ')
    .replace(/[^a-z0-9\s]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  return cleaned.length >= PROSE_REPEAT_MIN_CHARS ? cleaned : '';
}


function proseTokenSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const sa = new Set(a.split(' '));
  const sb = new Set(b.split(' '));
  if (sa.size < 4 || sb.size < 4) return 0;
  let inter = 0;
  for (const w of sa) if (sb.has(w)) inter += 1;
  const union = sa.size + sb.size - inter;
  return union > 0 ? inter / union : 0;
}


export function detectRepeatedStepProse(recentProse, normProse, {
  windowSize = PROSE_REPEAT_WINDOW_SIZE,
  minPriorMatches = PROSE_REPEAT_MIN_PRIOR_MATCHES,
} = {}) {
  if (!normProse || !Array.isArray(recentProse) || recentProse.length < minPriorMatches) return 0;
  const window = recentProse.slice(-windowSize);
  let matches = 0;
  for (const prev of window) {
    if (prev === normProse || proseTokenSimilarity(prev, normProse) >= 0.90) {
      matches += 1;
    }
  }
  return matches >= minPriorMatches ? matches : 0;
}

