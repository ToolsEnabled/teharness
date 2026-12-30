/**
 * tesolo-agent.mjs — Native zero-dependency Node ESM agentic tool-calling & MCP
 * execution harness for TEHarness OpenAI-compatible and Anthropic-compatible API providers
 * (including custom `api-key` providers and BYO Local / Ollama models).
 *
 * Cross-platform (Linux, macOS, Windows), zero external dependencies:
 *   - Supports OpenAI `/v1/chat/completions` (SSE streaming + non-streaming JSON fallback)
 *     and Anthropic `/v1/messages` (SSE streaming + non-streaming JSON fallback).
 *   - Built-in workspace tools respecting `cwd`, `portalFence`, and `READ`/`PLAN`/`ACT` mode:
 *       Read-only (all modes): `read_file`, `list_dir`, `glob_files`, `grep_search`,
 *                              plus `mcp_list_tools` / `mcp_call_tool` when MCP servers exist.
 *       Work-only (`ACT` only, omitted & hard-blocked otherwise):
 *                              `write_file`, `edit_file`, `run_command`.
 *   - Multi-step tool execution loop with streaming text, thinking/reasoning, tool events,
 *     aggregated token usage, AbortSignal cancellation, and automatic plain-chat fallback
 *     if an upstream endpoint rejects the `tools` parameter.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { gpuGrepFile, gpuGrepMinBytes, gpuReadLines, gpuReadMinBytes } from './gpu-tool-offload.mjs';
import { createMcpToolClient } from './mcp-tool-client.mjs';
import { backgroundResultText, NOT_STARTED_TEXT, stillRunningText, unfinishedAnswerNotes } from './mid-turn-notes.mjs';
import { MID_TURN_TIMES } from './queue-landing.mjs';
import { spawnLocalCommand } from './local-command.mjs';
import { buildOpenShellExecArgs, buildOpenShellPromptHint, normalizeLeadOpenShell } from './lead-openshell.mjs';
import {
  CANONICAL_OPENING_BASE,
  CANONICAL_OPENING_PROMPT,
  PROMPT_AUTH_HEADER,
  PROMPT_AUTH_SYSTEM_REINFORCEMENT,
  isLoopbackBaseUrl,
  createPromptAuthSession,
  normalizeTePriority,
} from './prompt-auth.mjs';

export { CANONICAL_OPENING_BASE, CANONICAL_OPENING_PROMPT };
import { buildBwrapCliLaunchSpec } from './portal-fence.mjs';
import { checkCommandGuard, checkFileMutationGuard } from './runtime-self-guard.mjs';
import { createResponseAccumulator, DEFAULT_SEGMENT_DELIMITER } from './response-segments.mjs';
import {
  assertPathInsideWorkspace,
  killTree,
  scrubEnvForSubscriptionCli,
  scrubSecrets,
  scrubWorkerRunTokens,
} from './safety-guard.mjs';
import { argumentsBySchema } from './tool-arguments.mjs';
import { createToolHooks } from './hook-runner.mjs';

const DEFAULT_MAX_STEPS = 160;
const MAX_ALLOWED_STEPS = 256;
const MAX_CONSECUTIVE_LENGTH_CONTINUATIONS = 8;
const DEFAULT_MAX_TOKENS = 4096;
const DEFAULT_TIMEOUT_MS = 300_000;
const DEFAULT_STEP_TIMEOUT_MS = 300_000;
export const LOCAL_STEP_TIMEOUT_MS = 900_000;
// For a local model the per-call limit counts silence: a call that keeps sending output (reply text, thinking or
// tool-call arguments) is still working, however slow a shared GPU makes it. This is the longest one call may run.
export const LOCAL_STEP_MAX_MS = 3_600_000;
// A model call whose connection fails before any response is retried this many times, with a growing delay.
export const MAX_TRANSPORT_RETRIES = 2;
const TRANSPORT_RETRY_DELAY_MS = 3_000;
// Longer bounded transport-retry schedules used by hub-managed turns so local/tunneled models and
// custom APIs ride out host boot, SSH tunnel reconnects, proxy swaps, and brief network drops without failing.
export const LOCAL_TRANSPORT_RETRY_DELAYS_MS = Object.freeze([3_000, 5_000, 8_000, 12_000, 15_000, 20_000, 30_000]);
export const FAST_LOCAL_TRANSPORT_RETRY_DELAYS_MS = Object.freeze([2_000, 4_000]);
export const CUSTOM_API_TRANSPORT_RETRY_DELAYS_MS = Object.freeze([2_000, 4_000, 8_000, 15_000, 25_000]);
const RETRYABLE_TRANSPORT_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ECONNABORTED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_ABORTED',
  'ERR_SOCKET_CLOSED',
  'ERR_STREAM_PREMATURE_CLOSE',
]);
const RETRYABLE_TRANSPORT_MSG_RE = /\b(?:fetch failed|econnrefused|econnreset|etimedout|epipe|enetunreach|ehostunreach|eai_again|enotfound|econnaborted|socket hang up|terminated|network error|connection refused|connection reset|premature close|other side closed)\b/i;

const SOCKET_RESET_ERROR_CODES = new Set([
  'UND_ERR_SOCKET',
  'ECONNRESET',
  'ERR_SOCKET_CLOSED',
  'EPIPE',
  'ERR_STREAM_PREMATURE_CLOSE',
  'UND_ERR_ABORTED',
]);
const SOCKET_RESET_MSG_RE = /\b(?:socket hang up|other side closed|terminated|connection reset|premature close|und_err_socket)\b/i;

export function extractTransportErrorCode(err) {
  const raw = err?.cause?.code ?? err?.code ?? err?.cause?.errno ?? null;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  return raw.trim().toUpperCase();
}

export function isRetryableTransportError(err) {
  if (!err) return false;
  if (err?.name === 'AbortError') return false;
  const code = extractTransportErrorCode(err);
  if (code === 'INVALID_BASE_URL' || code === 'MISSING_MODEL') return false;
  if (code && RETRYABLE_TRANSPORT_CODES.has(code)) return true;
  if (RETRYABLE_TRANSPORT_MSG_RE.test(String(err?.message || ''))) return true;
  if (RETRYABLE_TRANSPORT_MSG_RE.test(String(err?.cause?.message || ''))) return true;
  return false;
}

export function formatTransportError(err, apiKey = null) {
  const base = redactStreamChunk(err?.message || 'api_request_failed', apiKey);
  const code = extractTransportErrorCode(err);
  if (code && !base.toUpperCase().includes(code)) {
    return `${base} (${code})`;
  }
  return base;
}
// Transient HTTP status responses (408/429/502/503/504) or pre-output stream errors retry in-turn so
// multi-step tool sessions do not lose accumulated conversation state on a single upstream hiccup.
export const MAX_TRANSIENT_HTTP_RETRIES = 4;
const TRANSIENT_HTTP_STATUSES = new Set([408, 429, 502, 503, 504]);
const TRANSIENT_HTTP_BACKOFF_MS = [2_000, 5_000, 10_000, 20_000];
const MAX_TRANSIENT_RETRY_DELAY_MS = 30_000;
const TRANSIENT_STREAM_ERROR_RE = /\b(?:408|429|502|503|504|timeout|timed out|overloaded|upstream|econnreset|socket hang up|terminated|temporarily unavailable)\b/i;

export function isRetryableHttpStatus(status) {
  return TRANSIENT_HTTP_STATUSES.has(Number(status));
}

export function isRetryableStreamError(message) {
  return typeof message === 'string' && TRANSIENT_STREAM_ERROR_RE.test(message);
}

export function parseRetryAfterMs(headers) {
  if (!headers || typeof headers.get !== 'function') return null;
  const raw = headers.get('retry-after');
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const sec = Number(trimmed);
    if (Number.isFinite(sec) && sec >= 0) return Math.round(sec * 1000);
  }
  const at = Date.parse(trimmed);
  if (Number.isFinite(at)) return Math.max(0, at - Date.now());
  return null;
}

function computeTransientRetryDelayMs(attemptIndex, delays, retryAfterMs) {
  const base = Number.isFinite(retryAfterMs)
    ? Math.max(0, retryAfterMs)
    : Math.max(0, Number(delays[Math.min(attemptIndex, delays.length - 1)]) || 2_000);
  const jitter = (!Number.isFinite(retryAfterMs) && base >= 50)
    ? Math.round(Math.random() * Math.min(1_000, base * 0.2))
    : 0;
  return Math.min(MAX_TRANSIENT_RETRY_DELAY_MS, base + jitter);
}
const TOOL_CYCLE_MAX_PERIOD = 8;
const TOOL_CYCLE_REPEATS = 3;
const TOOL_SLIDING_WINDOW_SIZE = 24;
const TOOL_SLIDING_WINDOW_MIN_REPEATS = 3;
const PROSE_REPEAT_WINDOW_SIZE = 8;
const PROSE_REPEAT_MIN_PRIOR_MATCHES = 2;
const PROSE_REPEAT_MIN_CHARS = 24;

// Index where a tool call written as text starts but never closes, or -1. Qwen-style models write
// `<tool_call><function=name>...` ; a server can only turn complete blocks into structured calls.
export function findUnclosedToolCallMarkup(text) {
  if (typeof text !== 'string' || !text) return -1;
  let start = -1;
  const tc = text.lastIndexOf('<tool_call>');
  if (tc >= 0 && !text.includes('</tool_call>', tc)) {
    start = tc;
  } else {
    const fn = text.lastIndexOf('<function=');
    if (fn > tc && !text.includes('</function>', fn)) start = fn;
  }
  if (start < 0) return -1;
  // Prose that quotes the tag inside backticks is not a tool call.
  if (/`[^`\n]*$/.test(text.slice(0, start))) return -1;
  return start;
}

export const DUPLICATE_TOOL_LOOP_BLOCKED_MSG = 'Duplicate tool call blocked by TESolo loop guard: identical/equivalent call already executed 3+ times with no intervening state changes. Use the output already in context and complete your response.';
export const REPEATED_NARRATION_LOOP_BLOCKED_MSG = 'Repeated assistant narration loop stopped by TESolo loop guard: the model emitted the same step narration repeatedly without making progress.';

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

// A model can fall into writing the same sentence over and over, separated by the reply divider, instead
// of calling the tool it announces. `at` is where the first repeated section starts (-1 when there is
// none); `held` is where text begins that may still turn out to be such a repeat and is not shown yet.
export function findRepeatedReplySection(text) {
  const str = typeof text === 'string' ? text : '';
  const parts = str.split(DEFAULT_SEGMENT_DELIMITER);
  const n = parts.length;
  if (n < 2) return { at: -1, held: str.length };
  const tailStart = str.length - parts[n - 1].length;
  const prev = parts[n - 2].trim();
  if (n >= 3 && prev && prev === parts[n - 3].trim()) {
    return { at: tailStart - parts[n - 2].length - 2 * DEFAULT_SEGMENT_DELIMITER.length, held: tailStart };
  }
  return { at: -1, held: prev && (prev + DEFAULT_SEGMENT_DELIMITER).startsWith(parts[n - 1].trimStart()) ? tailStart : str.length };
}
const MAX_TIMER_MS = 2_147_483_647;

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
const DEFAULT_HISTORY_MAX_TURNS = 16;
const DEFAULT_HISTORY_MAX_CHARS = 32_000;
const MAX_SINGLE_HISTORY_MSG_CHARS = 8_000;
const DEFAULT_MAX_CONCURRENT_SUBAGENTS = 4;
const MAX_CONCURRENT_SUBAGENTS = 16;
const DEFAULT_SUBAGENT_MAX_STEPS = 24;
const MAX_SUBAGENT_STEPS = 80;
const DEFAULT_SUBAGENT_SOFT_BUDGET_SEC = 240;
const MAX_SUBAGENT_SOFT_BUDGET_SEC = 900;
const MAX_SUBAGENT_OUTPUT_BYTES = 32_000;
const DEFAULT_COMPACT_THRESHOLD_CHARS = 209_712;
const COMPACT_MIN_TOOL_CHARS = 1_400;
const COMPACT_HEAD_CHARS = 700;
const COMPACT_TAIL_CHARS = 400;
const COMPACT_KEEP_RECENT_MESSAGES = 4;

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

function redactStreamChunk(text, apiKey) {
  let out = scrubSecrets(String(text ?? ''));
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

export function resolveAgentApiUrl(baseUrl, protocol = 'openai') {
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) {
    throw Object.assign(new Error('API baseUrl is required'), { code: 'INVALID_BASE_URL' });
  }
  const clean = baseUrl.trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(clean);
  } catch {
    throw Object.assign(new Error('API baseUrl must be a valid http(s) URL'), { code: 'INVALID_BASE_URL' });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw Object.assign(new Error('API baseUrl must use http:// or https://'), { code: 'INVALID_BASE_URL' });
  }
  if (protocol === 'anthropic') {
    if (/\/messages$/i.test(clean)) return clean;
    if (/\/v\d+(?:alpha|beta)?$/i.test(clean)) return `${clean}/messages`;
    return `${clean}/v1/messages`;
  }
  if (/\/chat\/completions$/i.test(clean)) return clean;
  if (/\/v\d+(?:alpha|beta)?$/i.test(clean)) return `${clean}/chat/completions`;
  return `${clean}/v1/chat/completions`;
}

export function isToolsUnsupportedError(httpStatus, errorBody = '') {
  if (![400, 422, 501].includes(Number(httpStatus))) return false;
  const text = String(errorBody || '');
  if (!text) return false;
  return (
    /\b(?:tools?|tool_choice|tool_use|function_call(?:ing)?|functions)\b/i.test(text)
    || /does not support.*(?:tool|function)/i.test(text)
    || /not supported.*(?:tool|function)/i.test(text)
    || /unsupported.*(?:tool|function)/i.test(text)
    || /(?:unknown|unrecognized|extra|invalid)\s+(?:field|parameter|key|property).*(?:tools|tool_choice)/i.test(text)
  );
}

/**
 * Pure OpenAI SSE line parser supporting reasoning/thinking, content deltas,
 * streaming tool_calls deltas, usage, content_filter refusal, and [DONE].
 */
export function parseOpenAiSseData(rawLine) {
  const line = String(rawLine || '').trim();
  if (!line || !line.startsWith('data:')) return [];
  const data = line.slice(5).trim();
  if (!data) return [];
  if (data === '[DONE]') {
    return [{ type: 'done' }];
  }
  let parsed;
  try {
    parsed = JSON.parse(data);
  } catch {
    return [];
  }

  const events = [];
  const choice = parsed?.choices?.[0];
  const reasoningChunk = choice?.delta?.reasoning_content ?? choice?.delta?.reasoning;
  if (typeof reasoningChunk === 'string' && reasoningChunk.length > 0) {
    events.push({ type: 'thinking', text: reasoningChunk });
  }
  if (typeof choice?.delta?.content === 'string' && choice.delta.content.length > 0) {
    events.push({ type: 'text_delta', text: choice.delta.content });
  }
  if (Array.isArray(choice?.delta?.tool_calls)) {
    for (let i = 0; i < choice.delta.tool_calls.length; i += 1) {
      const tc = choice.delta.tool_calls[i];
      if (!tc || typeof tc !== 'object') continue;
      events.push({
        type: 'tool_call_delta',
        index: Number.isInteger(tc.index) ? tc.index : i,
        id: typeof tc.id === 'string' ? tc.id : '',
        callType: typeof tc.type === 'string' ? tc.type : 'function',
        name: typeof tc.function?.name === 'string' ? tc.function.name : '',
        argumentsDelta: typeof tc.function?.arguments === 'string' ? tc.function.arguments : '',
      });
    }
  }
  if (parsed?.usage) {
    events.push({
      type: 'usage',
      inputTokens: Number(parsed.usage.prompt_tokens) || 0,
      outputTokens: Number(parsed.usage.completion_tokens) || 0,
      cachedTokens: Number(parsed.usage.prompt_tokens_details?.cached_tokens) || 0,
    });
  }
  if (choice?.finish_reason === 'content_filter') {
    events.push({ type: 'refusal', payload: parsed });
  } else if (typeof choice?.finish_reason === 'string' && choice.finish_reason) {
    events.push({ type: 'finish', reason: choice.finish_reason });
  }
  return events;
}

export function globToRegExp(pattern) {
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

export function getAgentToolDefinitions({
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

const MCP_SERVER_HINTS = Object.freeze({
  knowledge: 'knowledge(project_list/brief/update)',
  tevault: 'tevault(vault_list/sign_in/capture)',
  computer: 'computer(computer_open/sign_in)',
  workstations: 'workstations(workstation_run)',
  toolsengine: 'toolsengine(workspace_read_file/web_fetch)',
  telogins: 'telogins(telogins_accounts_health)',
  'shared-board': 'shared-board(board.read/post)',
  teci: 'teci(digest/verify)',
});

const BARE_MCP_SERVER_PATTERNS = Object.freeze([
  ['knowledge', /^(?:knowledge_|project_|graveyard_|memory_|action_query$|entry_check$|set_current$|scope_packet$|lead_record$)/i],
  ['tevault', /^vault_/i],
  ['computer', /^(?:computer_|tevault_request_)/i],
  ['workstations', /^workstation_/i],
  ['telogins', /^telogins_/i],
  ['shared-board', /^board[._]/i],
  ['teci', /^teci_/i],
  ['microvm', /^microvm_/i],
  ['toolsengine', /^(?:workspace[._]|web_(?:fetch|extract)$|system_status$|capability_find$)/i],
]);

const READ_ONLY_BLOCKED_MCP_TOOL_RE = /^(?:workspace[._](?:write_file|patch_file|exec|delete|remove)|project_(?:update|reorganize)|vault_(?:capture|save_login|remove|revoke|grant|pay_checkout|x402_pay|provision_login)|board[._](?:post|archive|restore|merge|split|schedule|unschedule|reconcile)|computer_fill)$/i;

function normalizeMcpCallArguments(rawArgs) {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) return rawArgs;
  if (typeof rawArgs === 'string' && rawArgs.trim()) {
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return {};
}

export function resolveMcpToolRoute(rawName, mcpServers = []) {
  const name = String(rawName || '').trim();
  if (!name || !Array.isArray(mcpServers) || mcpServers.length === 0) return null;
  const byLower = new Map(mcpServers.map((s) => [String(s).toLowerCase(), String(s)]));
  const prefixed = /^(?:mcp__)?([a-zA-Z0-9_-]+)(?:__|\.|\/)(.+)$/.exec(name);
  if (prefixed) {
    const srv = byLower.get(prefixed[1].toLowerCase());
    if (srv && prefixed[2].trim()) {
      return { server: srv, name: prefixed[2].trim(), explicit: true };
    }
  }
  for (const [serverKey, re] of BARE_MCP_SERVER_PATTERNS) {
    const srv = byLower.get(serverKey);
    if (srv && re.test(name)) {
      return { server: srv, name, explicit: false };
    }
  }
  return null;
}

export function buildAgentSystemPrompt({
  cwd = process.cwd(),
  mode = 'ACT',
  mcpServers = [],
  extraSystemPrompt = '',
  toolsEnabled = true,
  allowSubagents = false,
  maxConcurrentSubagents = DEFAULT_MAX_CONCURRENT_SUBAGENTS,
  openShell = null,
  includePromptAuthReinforcement = true,
} = {}) {
  const isAct = String(mode || 'ACT').trim().toUpperCase() === 'ACT';
  // Byte-0 static canonical preamble shared across TEHarness, standalone TESolo, and Fleet V6
  // local workers so every agent hits the same KV prefix cache before volatile session details.
  const opening = includePromptAuthReinforcement ? CANONICAL_OPENING_PROMPT : CANONICAL_OPENING_BASE;
  const tailLines = [];
  if (toolsEnabled) {
    tailLines.push(
      `Workspace directory: ${cwd}`,
      `Mode: ${isAct ? 'ACT (Work — file reads, edits, writes, and commands allowed)' : 'READ (Read-only — inspection and read-only queries only; file edits, writes, and shell execution are disabled)'}`,
    );
    const workspaceTools = isAct
      ? 'read_file, list_dir, glob_files, grep_search, write_file, edit_file, run_command'
      : 'read_file, list_dir, glob_files, grep_search';
    tailLines.push(`Available workspace tools: ${workspaceTools}.`);
    if (allowSubagents) {
      tailLines.push(
        `Parallel subagents: spawn_subagent is available (emit up to ${Math.max(1, Math.min(MAX_CONCURRENT_SUBAGENTS, Math.round(Number(maxConcurrentSubagents) || DEFAULT_MAX_CONCURRENT_SUBAGENTS)))} independent spawn_subagent calls in the same assistant turn to run them concurrently across parallel GPU slots with clean isolated context windows${isAct ? '; for complex tasks, launch 3-6 parallel workers exploring distinct strategies or non-overlapping deliverables in ONE turn rather than working strictly one-at-a-time; set read_only: true for independent verification/QA tasks' : '; subagents strictly inherit READ-only mode'}).`,
      );
    }
    if (Array.isArray(mcpServers) && mcpServers.length > 0) {
      const serverHints = mcpServers.map((srv) => MCP_SERVER_HINTS[srv]).filter(Boolean);
      const hintPart = serverHints.length ? ` Key tools: ${serverHints.join(', ')}.` : '';
      tailLines.push(
        `Available MCP servers: ${mcpServers.join(', ')}.${hintPart} Call via mcp_call_tool({ server, name, arguments }) or directly as <server>__<tool> / tool name; use mcp_list_tools for full schemas.${isAct ? '' : ' In READ mode, only call read-only MCP query tools.'}`,
      );
      if (mcpServers.includes('toolsengine')) {
        tailLines.push('Use the Computer Card for browser interactions.');
      }
    }
    tailLines.push('Use tools to inspect files and verify facts directly before answering. Keep tool inputs precise and verify edits after making changes.');
  }

  const openShellHint = buildOpenShellPromptHint(openShell);
  if (openShellHint) {
    tailLines.push('', openShellHint);
  }
  const extra = typeof extraSystemPrompt === 'string' ? extraSystemPrompt.trim() : '';
  if (extra) {
    tailLines.push('', extra);
  }
  const tail = tailLines.join('\n').trim();
  return tail ? `${opening}\n\n${tail}` : opening;
}

const HISTORY_COMPACT_LOW_WATERMARK = 0.65;
const HISTORY_BLOCK_STRIDE = 8; // messages (4 user/assistant rounds) per stable block cut

function measureHistoryItemChars(item) {
  return (item?.content?.length || 0) + (typeof item?.reasoning_content === 'string' ? item.reasoning_content.length : 0);
}

export function buildHistoryMessages(
  historyMessages = [],
  {
    protocol = 'openai',
    maxTurns = DEFAULT_HISTORY_MAX_TURNS,
    maxChars = DEFAULT_HISTORY_MAX_CHARS,
    preserveReasoning = true,
  } = {},
) {
  if (!Array.isArray(historyMessages) || historyMessages.length === 0) return [];
  const raw = [];
  for (const m of historyMessages) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    const text = typeof m.content === 'string'
      ? m.content
      : (typeof m.text === 'string' ? m.text : '');
    const trimmed = text.trim();
    if (!trimmed) continue;
    const clipped = trimmed.length > MAX_SINGLE_HISTORY_MSG_CHARS
      ? `${trimmed.slice(0, MAX_SINGLE_HISTORY_MSG_CHARS)}\n... [truncated]`
      : trimmed;
    const rawReason = m.role === 'assistant' && protocol !== 'anthropic' && preserveReasoning
      ? (typeof m.reasoning_content === 'string' ? m.reasoning_content : (typeof m.thinking === 'string' ? m.thinking : ''))
      : '';
    const trimmedReason = rawReason.trim();
    const clippedReason = trimmedReason.length > MAX_SINGLE_HISTORY_MSG_CHARS
      ? `${trimmedReason.slice(0, MAX_SINGLE_HISTORY_MSG_CHARS)}\n... [truncated]`
      : trimmedReason;
    const message = {
      role: m.role,
      content: clipped,
      ...(clippedReason ? { reasoning_content: clippedReason } : {}),
    };
    if (m.result) loopNotes.add(message);
    else if (m.role === 'user') userWords.add(message);
    raw.push(message);
  }

  // KV-cache-friendly watermark block compaction (replaces per-turn front-chopping):
  // Below high watermark, keep the full prefix untouched (100% KV prefix hit).
  // Only when exceeding maxMsgs or maxChars, fold a quantized prefix block down to
  // the low watermark so subsequent turns remain prefix-identical until the next boundary.
  const maxMsgs = Math.max(0, maxTurns * 2);
  let totalChars = 0;
  for (const item of raw) totalChars += measureHistoryItemChars(item);

  let selected;
  if (raw.length <= maxMsgs && totalChars <= maxChars) {
    selected = raw;
  } else if (maxMsgs === 0) {
    selected = [];
  } else {
    const lowMsgs = Math.max(2, Math.floor(maxMsgs * HISTORY_COMPACT_LOW_WATERMARK));
    const lowChars = Math.max(4_000, Math.floor(maxChars * HISTORY_COMPACT_LOW_WATERMARK));
    let keepCount = 0;
    let keptChars = 0;
    for (let i = raw.length - 1; i >= 0 && keepCount < lowMsgs; i -= 1) {
      const sz = measureHistoryItemChars(raw[i]);
      if (sz > lowChars && keepCount > 0) break;
      keptChars += sz;
      keepCount += 1;
      if (keptChars >= lowChars) break;
    }
    const rawCut = Math.max(0, raw.length - keepCount);
    // Quantize block cut to a multiple of HISTORY_BLOCK_STRIDE so consecutive turns
    // between watermark crossings preserve the exact same cut point and KV prefix.
    let cut = rawCut > 0 ? Math.min(raw.length - 1, Math.ceil(rawCut / HISTORY_BLOCK_STRIDE) * HISTORY_BLOCK_STRIDE) : 0;
    while (cut > 0 && raw.length - cut > maxMsgs) cut = Math.min(raw.length - 1, cut + HISTORY_BLOCK_STRIDE);
    if (cut > 0) {
      const dropped = raw.slice(0, cut);
      const tail = raw.slice(cut);
      // Trim individual tail head only if still strictly above hard maxChars
      let tailChars = tail.reduce((acc, it) => acc + measureHistoryItemChars(it), 0);
      while (tail.length > 1 && tailChars > maxChars) {
        const extra = tail.shift();
        dropped.push(extra);
        tailChars -= measureHistoryItemChars(extra);
      }
      const marker = {
        role: 'user',
        content: `[Context compacted: omitted ${dropped.length} earlier message(s) from the opening block to preserve KV prefix stability.]`,
      };
      loopNotes.add(marker);
      selected = [marker, ...tail];
    } else {
      selected = raw;
    }
  }

  if (protocol !== 'anthropic') {
    return selected;
  }

  // Anthropic Messages API requires alternating user/assistant messages starting with user,
  // and ending on assistant before we append the new user prompt.
  const merged = [];
  for (const item of selected) {
    if (merged.length === 0 && item.role !== 'user') continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.role === item.role) {
      prev.content = `${prev.content}\n\n${item.content}`;
    } else {
      merged.push({ role: item.role, content: item.content });
    }
  }
  // If history ends with a user turn (e.g. unanswered prior message), fold it cleanly or drop trailing orphan
  // so the current user prompt stays a standalone final user message.
  while (merged.length > 0 && merged[merged.length - 1].role === 'user') {
    merged.pop();
  }
  return merged;
}

function formatToolsForProtocol(toolDefs, protocol) {
  if (!Array.isArray(toolDefs) || toolDefs.length === 0) return [];
  if (protocol === 'anthropic') {
    return toolDefs.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
    }));
  }
  return toolDefs.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));
}

function parseToolArguments(rawArgs) {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return { ok: true, value: rawArgs, rawString: JSON.stringify(rawArgs) };
  }
  const str = typeof rawArgs === 'string' ? rawArgs.trim() : '';
  if (!str) {
    return { ok: true, value: {}, rawString: '{}' };
  }
  try {
    const parsed = JSON.parse(str);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ok: true, value: parsed, rawString: str };
    }
    return { ok: false, error: 'Tool arguments JSON must decode to an object', rawString: str };
  } catch (err) {
    return { ok: false, error: `Invalid JSON arguments: ${err?.message || err}`, rawString: str };
  }
}

async function readOpenAiStepResponse({
  res,
  stepIndex,
  apiKey,
  live = {},
  onDelta,
  onThinking,
  onActivity,
  onKeepalive,
}) {
  let stepText = '';
  let stepThinking = '';
  let refused = false;
  let finishReason = null;
  let streamError = null;
  let sawDone = false;
  const usage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
  const toolCallsByIndex = new Map();
  live.soFar = () => ({ text: stepText, thinking: stepThinking, toolCalls: [...toolCallsByIndex.values()], finishReason, usage: { ...usage } });

  const emitText = (chunk) => {
    if (typeof chunk !== 'string' || !chunk) return;
    const safe = redactStreamChunk(chunk, apiKey);
    stepText += safe;
    onActivity?.();
    try { onDelta?.(safe); } catch {}
  };

  const emitThinking = (chunk) => {
    if (typeof chunk !== 'string' || !chunk) return;
    const safe = redactStreamChunk(chunk, apiKey);
    stepThinking += safe;
    onActivity?.();
    try { onThinking?.(safe); } catch {}
  };

  const recordToolDelta = (ev) => {
    onActivity?.();
    let idx = Number.isInteger(ev.index) ? ev.index : 0;
    let resolvedId = ev.id || '';
    if (resolvedId) {
      for (const [k, existing] of toolCallsByIndex.entries()) {
        if (existing.id === resolvedId) {
          if (Number.isInteger(ev.index) && ev.index !== k) {
            resolvedId = `${resolvedId}_${ev.index}`;
          } else {
            idx = k;
          }
          break;
        }
      }
    }
    let slot = toolCallsByIndex.get(idx);
    if (!slot) {
      slot = { index: idx, id: '', name: '', rawArguments: '' };
      toolCallsByIndex.set(idx, slot);
    }
    if (resolvedId) slot.id = resolvedId;
    if (ev.name) slot.name += ev.name;
    if (ev.argumentsDelta) slot.rawArguments += ev.argumentsDelta;
  };

  const handleLine = (line) => {
    const trimmed = String(line || '').trim();
    if (!trimmed) return;
    // A comment line: the server works on this request but has nothing to show yet (a long tool call, a full queue).
    if (trimmed.startsWith(':')) return void onKeepalive?.();
    if (trimmed.startsWith('data:')) {
      const payload = trimmed.slice(5).trim();
      if (payload === '[DONE]') {
        sawDone = true;
      } else if (payload) {
        try {
          const rawObj = JSON.parse(payload);
          if (rawObj?.error) {
            streamError = redactStreamChunk(
              rawObj.error?.message || (typeof rawObj.error === 'string' ? rawObj.error : 'The model server stopped with an error and did not say why.'),
              apiKey,
            );
            return;
          }
        } catch {}
      }
    }
    for (const ev of parseOpenAiSseData(line)) {
      if (ev.type === 'text_delta') emitText(ev.text);
      else if (ev.type === 'thinking') emitThinking(ev.text);
      else if (ev.type === 'tool_call_delta') recordToolDelta(ev);
      else if (ev.type === 'usage') {
        usage.inputTokens = Math.max(usage.inputTokens, ev.inputTokens || 0);
        usage.outputTokens = Math.max(usage.outputTokens, ev.outputTokens || 0);
        usage.cachedTokens = Math.max(usage.cachedTokens, ev.cachedTokens || 0);
      } else if (ev.type === 'refusal') {
        refused = true;
        finishReason = 'content_filter';
      } else if (ev.type === 'finish' && ev.reason) {
        finishReason = ev.reason;
        if (ev.reason === 'error' || ev.reason === 'failed') {
          streamError = streamError || `Upstream model stream ended with finish_reason=${ev.reason}`;
        }
      }
    }
  };

  const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
  const isSse = contentType.includes('text/event-stream');

  if (isSse && res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let rem = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      rem += dec.decode(value, { stream: true });
      const lines = rem.split(/\r?\n/);
      rem = lines.pop() || '';
      for (const line of lines) handleLine(line);
    }
    if (rem.trim()) handleLine(rem);
    if (!streamError && !refused && !finishReason && !sawDone) {
      streamError = 'Upstream SSE stream terminated unexpectedly before completion.';
    }
  } else {
    const rawText = await res.text();
    const trimmed = rawText.trim();
    if (trimmed.startsWith('data:') || trimmed.includes('\ndata:')) {
      for (const line of trimmed.split(/\r?\n/)) handleLine(line);
    } else if (trimmed) {
      const data = JSON.parse(trimmed);
      if (data?.error) {
        streamError = redactStreamChunk(
          data.error?.message || (typeof data.error === 'string' ? data.error : 'The model server answered with an error and did not say why.'),
          apiKey,
        );
      }
      const choice = data?.choices?.[0];
      const msg = choice?.message || {};
      const reasoning = msg.reasoning_content ?? msg.reasoning;
      if (typeof reasoning === 'string' && reasoning) emitThinking(reasoning);
      if (typeof msg.content === 'string' && msg.content) {
        emitText(msg.content);
      } else if (Array.isArray(msg.content)) {
        const joined = msg.content.filter((p) => p && typeof p.text === 'string').map((p) => p.text).join('');
        if (joined) emitText(joined);
      }
      if (Array.isArray(msg.tool_calls)) {
        for (let i = 0; i < msg.tool_calls.length; i += 1) {
          const tc = msg.tool_calls[i];
          if (!tc || typeof tc !== 'object') continue;
          const fnArgs = typeof tc.function?.arguments === 'string'
            ? tc.function.arguments
            : (tc.function?.arguments ? JSON.stringify(tc.function.arguments) : '{}');
          toolCallsByIndex.set(i, {
            index: i,
            id: typeof tc.id === 'string' && tc.id ? tc.id : `call_s${stepIndex}_${i}`,
            name: typeof tc.function?.name === 'string' ? tc.function.name : '',
            rawArguments: fnArgs,
          });
        }
      }
      if (data?.usage) {
        usage.inputTokens = Number(data.usage.prompt_tokens) || 0;
        usage.outputTokens = Number(data.usage.completion_tokens) || 0;
        usage.cachedTokens = Number(data.usage.prompt_tokens_details?.cached_tokens) || 0;
      }
      if (choice?.finish_reason === 'content_filter') refused = true;
      if (typeof choice?.finish_reason === 'string' && choice.finish_reason) {
        finishReason = choice.finish_reason;
      }
    }
  }

  const toolCalls = [...toolCallsByIndex.values()]
    .sort((a, b) => a.index - b.index)
    .filter((tc) => tc.name || tc.rawArguments)
    .map((tc, i) => ({
      id: tc.id || `call_s${stepIndex}_${i}`,
      name: tc.name.trim(),
      rawArguments: tc.rawArguments || '{}',
    }));

  return { text: stepText, thinking: stepThinking, toolCalls, usage, refused, finishReason, streamError };
}

async function readAnthropicStepResponse({
  res,
  stepIndex,
  apiKey,
  live = {},
  onDelta,
  onThinking,
  onActivity,
}) {
  let stepText = '';
  let stepThinking = '';
  let refused = false;
  let finishReason = null;
  let streamError = null;
  const usage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
  const blocksByIndex = new Map();
  live.soFar = () => ({ text: stepText, thinking: stepThinking, finishReason, usage: { ...usage },
    toolCalls: [...blocksByIndex.values()].filter((b) => b.type === 'tool_use').map((b) => ({ name: b.name, rawArguments: b.rawJson })) });

  const emitText = (chunk) => {
    if (typeof chunk !== 'string' || !chunk) return;
    const safe = redactStreamChunk(chunk, apiKey);
    stepText += safe;
    onActivity?.();
    try { onDelta?.(safe); } catch {}
  };

  const emitThinking = (chunk) => {
    if (typeof chunk !== 'string' || !chunk) return;
    const safe = redactStreamChunk(chunk, apiKey);
    stepThinking += safe;
    onActivity?.();
    try { onThinking?.(safe); } catch {}
  };

  const handleLine = (rawLine) => {
    const line = String(rawLine || '').trim();
    if (!line || !line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let obj;
    try { obj = JSON.parse(data); } catch { return; }

    if (obj.type === 'message_start' && obj.message?.usage) {
      const u = obj.message.usage;
      usage.inputTokens = Math.max(
        usage.inputTokens,
        (Number(u.input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0),
      );
      usage.cachedTokens = Math.max(usage.cachedTokens, Number(u.cache_read_input_tokens) || 0);
    } else if (obj.type === 'content_block_start' && obj.content_block) {
      const idx = Number.isInteger(obj.index) ? obj.index : blocksByIndex.size;
      const b = obj.content_block;
      blocksByIndex.set(idx, {
        index: idx,
        type: b.type || 'text',
        id: typeof b.id === 'string' ? b.id : '',
        name: typeof b.name === 'string' ? b.name : '',
        initialInput: b.input && typeof b.input === 'object' ? b.input : null,
        rawJson: '',
      });
      if (b.type === 'text' && typeof b.text === 'string' && b.text) emitText(b.text);
      if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking) emitThinking(b.thinking);
    } else if (obj.type === 'content_block_delta' && obj.delta) {
      const idx = Number.isInteger(obj.index) ? obj.index : blocksByIndex.size - 1;
      const d = obj.delta;
      if (d.type === 'text_delta' && typeof d.text === 'string') {
        emitText(d.text);
      } else if (d.type === 'thinking_delta' && typeof d.thinking === 'string') {
        emitThinking(d.thinking);
      } else if (d.type === 'input_json_delta' && typeof d.partial_json === 'string') {
        onActivity?.();
        const block = blocksByIndex.get(idx);
        if (block) block.rawJson += d.partial_json;
      }
    } else if (obj.type === 'message_delta') {
      if (obj.usage) {
        usage.outputTokens = Math.max(usage.outputTokens, Number(obj.usage.output_tokens) || 0);
      }
      if (obj.delta?.stop_reason === 'refusal') refused = true;
      if (typeof obj.delta?.stop_reason === 'string' && obj.delta.stop_reason) {
        finishReason = obj.delta.stop_reason === 'max_tokens' ? 'length' : obj.delta.stop_reason;
      }
    } else if (obj.type === 'error') {
      streamError = redactStreamChunk(obj.error?.message || obj.message || 'Anthropic stream error', apiKey);
    }
  };

  const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
  const isSse = contentType.includes('text/event-stream');

  if (isSse && res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let rem = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      rem += dec.decode(value, { stream: true });
      const lines = rem.split(/\r?\n/);
      rem = lines.pop() || '';
      for (const line of lines) handleLine(line);
    }
    if (rem.trim()) handleLine(rem);
  } else {
    const rawText = await res.text();
    const trimmed = rawText.trim();
    if (trimmed.startsWith('data:') || trimmed.includes('\ndata:')) {
      for (const line of trimmed.split(/\r?\n/)) handleLine(line);
    } else if (trimmed) {
      const data = JSON.parse(trimmed);
      if (data?.error) {
        streamError = redactStreamChunk(
          data.error?.message || (typeof data.error === 'string' ? data.error : 'Anthropic API error'),
          apiKey,
        );
      }
      const blocks = Array.isArray(data?.content) ? data.content : [];
      for (let i = 0; i < blocks.length; i += 1) {
        const b = blocks[i];
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking) {
          emitThinking(b.thinking);
        } else if (b.type === 'text' && typeof b.text === 'string' && b.text) {
          emitText(b.text);
        } else if (b.type === 'tool_use') {
          blocksByIndex.set(i, {
            index: i,
            type: 'tool_use',
            id: typeof b.id === 'string' && b.id ? b.id : `toolu_s${stepIndex}_${i}`,
            name: typeof b.name === 'string' ? b.name : '',
            initialInput: b.input && typeof b.input === 'object' ? b.input : {},
            rawJson: b.input && typeof b.input === 'object' ? JSON.stringify(b.input) : '{}',
          });
        }
      }
      if (data?.usage) {
        usage.inputTokens = (Number(data.usage.input_tokens) || 0) + (Number(data.usage.cache_creation_input_tokens) || 0);
        usage.outputTokens = Number(data.usage.output_tokens) || 0;
        usage.cachedTokens = Number(data.usage.cache_read_input_tokens) || 0;
      }
      if (data?.stop_reason === 'refusal') refused = true;
      if (typeof data?.stop_reason === 'string' && data.stop_reason) {
        finishReason = data.stop_reason === 'max_tokens' ? 'length' : data.stop_reason;
      }
    }
  }

  const toolCalls = [...blocksByIndex.values()]
    .filter((b) => b.type === 'tool_use' && b.name)
    .sort((a, b) => a.index - b.index)
    .map((b, i) => ({
      id: b.id || `toolu_s${stepIndex}_${i}`,
      name: b.name.trim(),
      rawArguments: b.rawJson.trim()
        ? b.rawJson
        : JSON.stringify(b.initialInput && typeof b.initialInput === 'object' ? b.initialInput : {}),
    }));

  return { text: stepText, thinking: stepThinking, toolCalls, usage, refused, finishReason, streamError };
}

function estimateConversationChars(conversation) {
  let total = 0;
  for (const msg of conversation) {
    if (!msg || typeof msg !== 'object') continue;
    if (typeof msg.content === 'string') {
      total += msg.content.length;
    } else if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (!block || typeof block !== 'object') continue;
        if (typeof block.text === 'string') total += block.text.length;
        else if (typeof block.content === 'string') total += block.content.length;
        else if (block.input && typeof block.input === 'object') {
          try { total += JSON.stringify(block.input).length; } catch {}
        }
      }
    }
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        total += String(tc?.function?.name || '').length + String(tc?.function?.arguments || '').length;
      }
    }
  }
  return total;
}

function compactToolText(rawText, label = 'tool') {
  const str = String(rawText || '');
  if (str.length <= COMPACT_MIN_TOOL_CHARS) return str;
  const head = str.slice(0, COMPACT_HEAD_CHARS).trimEnd();
  const tail = str.slice(-COMPACT_TAIL_CHARS).trimStart();
  const omitted = Math.max(0, str.length - head.length - tail.length);
  return `${head}\n... [compacted ${omitted} chars of earlier ${label} output to preserve context window] ...\n${tail}`;
}

/**
 * Rolling mid-turn tool-output compaction for long OpenAI/Anthropic agent loops.
 * Preserves the system message, original user prompt, and the most recent `keepRecent` messages
 * verbatim while compacting older oversized tool outputs in place when total chars exceed threshold.
 */
export function compactConversationIfNeeded(conversation, {
  protocol = 'openai',
  thresholdChars = DEFAULT_COMPACT_THRESHOLD_CHARS,
  keepRecent = COMPACT_KEEP_RECENT_MESSAGES,
} = {}) {
  if (!Array.isArray(conversation) || conversation.length === 0) {
    return { compacted: false, compactedCount: 0, beforeChars: 0, afterChars: 0 };
  }
  const threshold = Number(thresholdChars);
  const beforeChars = estimateConversationChars(conversation);
  if (!Number.isFinite(threshold) || threshold <= 0 || beforeChars <= threshold) {
    return { compacted: false, compactedCount: 0, beforeChars, afterChars: beforeChars };
  }
  const keepCount = Math.max(2, Math.floor(Number(keepRecent) || COMPACT_KEEP_RECENT_MESSAGES));
  const stopIdx = Math.max(0, conversation.length - keepCount);
  let compactedCount = 0;

  for (let i = 0; i < stopIdx; i += 1) {
    const msg = conversation[i];
    if (!msg || typeof msg !== 'object') continue;
    if (loopNotes.has(msg)) {
      if (msg.content.length > COMPACT_MIN_TOOL_CHARS) {
        msg.content = compactToolText(msg.content, 'notes and background');
        compactedCount += 1;
      }
    } else if (protocol === 'anthropic') {
      if (msg.role === 'user' && Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block && block.type === 'tool_result' && typeof block.content === 'string' && block.content.length > COMPACT_MIN_TOOL_CHARS) {
            block.content = compactToolText(block.content, 'tool_result');
            compactedCount += 1;
          }
        }
      }
    } else if (msg.role === 'tool' && typeof msg.content === 'string' && msg.content.length > COMPACT_MIN_TOOL_CHARS) {
      msg.content = compactToolText(msg.content, msg.name || 'tool');
      compactedCount += 1;
    }
  }
  const afterChars = estimateConversationChars(conversation);
  return { compacted: compactedCount > 0, compactedCount, beforeChars, afterChars };
}

/**
 * Strip thinking tags (`<think>...</think>`, including unclosed trailing `<think>` on truncation).
 */
export function stripThinkingBlocks(raw) {
  const text = typeof raw === 'string' ? raw : '';
  if (!text) return '';
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .trim();
}

/**
 * Build a verified Qwen4 / thinking-model no-think summarization request body:
 *   - `chat_template_kwargs: { enable_thinking: false }` + `reasoning_budget: 0`
 *   - Explicitly omits `reasoning_effort` so thinking never burns `max_tokens`
 *   - Generous `max_tokens >= 2048` so summaries complete cleanly with `finish_reason: "stop"`
 */
export function buildNoThinkSummaryRequestBody({
  model,
  messages,
  maxTokens = 2048,
} = {}) {
  const cap = Math.max(2048, Math.floor(Number(maxTokens) || 2048));
  return {
    model,
    messages,
    max_tokens: cap,
    stream: false,
    temperature: 0.2,
    chat_template_kwargs: { enable_thinking: false },
    reasoning_budget: 0,
  };
}

function messageTextSnippet(msg, maxChars = 220) {
  if (!msg || typeof msg !== 'object') return '';
  if (typeof msg.content === 'string') return msg.content.replace(/\s+/g, ' ').trim().slice(0, maxChars);
  if (Array.isArray(msg.content)) {
    const parts = [];
    for (const b of msg.content) {
      if (!b || typeof b !== 'object') continue;
      if (typeof b.text === 'string') parts.push(b.text);
      else if (typeof b.content === 'string') parts.push(b.content);
      else if (b.type === 'tool_use' && b.name) parts.push(`[tool:${b.name}]`);
    }
    return parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, maxChars);
  }
  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
    return `[tool_calls: ${msg.tool_calls.map((tc) => tc?.function?.name || 'tool').join(', ')}]`;
  }
  return '';
}

/**
 * Deterministic never-stall structured digest of dropped conversation messages.
 */
export function buildDeterministicConversationDigest(droppedMessages, { maxDigestChars = 3600 } = {}) {
  const lines = ['[Context compacted — deterministic digest of earlier turns]'];
  let total = lines[0].length;
  const budget = Math.max(600, Math.floor(Number(maxDigestChars) || 3600));
  for (const msg of (Array.isArray(droppedMessages) ? droppedMessages : [])) {
    if (!msg || typeof msg !== 'object') continue;
    const role = msg.role === 'tool' ? `tool:${msg.name || 'result'}` : (msg.role || 'msg');
    const snip = messageTextSnippet(msg, 200);
    if (!snip) continue;
    const line = `- (${role}) ${snip}`;
    if (total + line.length + 1 > budget) {
      lines.push(`- ... (${droppedMessages.length} earlier messages summarized)`);
      break;
    }
    lines.push(line);
    total += line.length + 1;
  }
  return lines.join('\n');
}

/**
 * Never-stall context compaction for OpenAI/Qwen4 & Anthropic agent loops:
 *   1. Fast deterministic tool-output trimming (`compactConversationIfNeeded`).
 *   2. If total chars STILL exceed `thresholdChars`, compacts the middle slice between pinned prefix
 *      (system + initial user prompt) and recent tail:
 *      - Requests a fast no-think summary (`chat_template_kwargs: { enable_thinking: false }`,
 *        `reasoning_budget: 0`, no `reasoning_effort`, `max_tokens >= 2048`).
 *      - Accepts clean `finish_reason === 'stop'` summaries AND usable partial `finish_reason === 'length'`
 *        summaries (>= 120 cleaned chars outside `<think>`).
 *      - Immediately falls back to `buildDeterministicConversationDigest()` on any error, timeout,
 *        or empty/short output — guaranteeing compaction ALWAYS succeeds and NEVER stalls!
 */
export function isContextLengthExceededError(status, errBody = '') {
  const code = Number(status);
  if (![400, 413, 422, 500, 502].includes(code)) return false;
  return /context_length_exceeded|context size has been exceeded|exceed_context_size|max_ctx_per_slot|longer than context(?:\/pool)?|exceeds?\s+(?:the\s+)?(?:available\s+|maximum\s+)?context|maximum context length|prompt is too long|too many tokens|n_ctx/i.test(String(errBody || ''));
}

export function emergencyShrinkOversizedMessages(conversation, {
  maxMessageChars = 2500,
  headChars = 900,
  tailChars = 600,
  keepMidTurn = false,
} = {}) {
  if (!Array.isArray(conversation) || conversation.length === 0) {
    return { shrunkCount: 0, beforeChars: 0, afterChars: 0 };
  }
  const beforeChars = estimateConversationChars(conversation);
  const limit = Math.max(400, Number(maxMessageChars) || 2500);
  const hLen = Math.max(160, Number(headChars) || 900);
  const tLen = Math.max(120, Number(tailChars) || 600);
  let shrunkCount = 0;

  const shrinkText = (text) => {
    const s = String(text || '');
    if (s.length <= limit) return null;
    const omitted = Math.max(0, s.length - hLen - tLen);
    return `[Emergency compacted message: ${s.length} -> ${hLen + tLen} chars]\n${s.slice(0, hLen)}\n... [${omitted} chars omitted for context recovery] ...\n${s.slice(-tLen)}`;
  };

  for (let i = 0; i < conversation.length; i += 1) {
    const msg = conversation[i];
    if (!msg || msg.role === 'system' || (keepMidTurn && midTurnMessages.has(msg))) continue;
    if (typeof msg.content === 'string') {
      const next = shrinkText(msg.content);
      if (next !== null) {
        msg.content = next;
        shrunkCount += 1;
      }
    } else if (Array.isArray(msg.content)) {
      let changed = false;
      for (const block of msg.content) {
        if (!block || typeof block !== 'object') continue;
        if (typeof block.text === 'string') {
          const next = shrinkText(block.text);
          if (next !== null) {
            block.text = next;
            changed = true;
          }
        } else if (typeof block.content === 'string') {
          const next = shrinkText(block.content);
          if (next !== null) {
            block.content = next;
            changed = true;
          }
        }
      }
      if (changed) shrunkCount += 1;
    }
  }
  return { shrunkCount, beforeChars, afterChars: estimateConversationChars(conversation) };
}

// What stands in the conversation as information: the unfinished answer that a message interrupted, results of calls
// that went on in the background, and results of finished workers. None of it is the user's word, and compaction
// shortens it like tool output.
const loopNotes = new WeakSet();

// The messages that count as the user's word: the request of a turn, earlier requests, and what was sent while a turn ran.
// Only these are signed (prompt-auth.mjs). Everything else with the role "user" is not marked and so never counts as a
// request: notes and summaries of the loop, results of commands and workers. The marks live in memory only: after a
// restart the conversation is built again from the lead's saved messages.
const userWords = new WeakSet();

// Messages that people and other agents sent while a turn was running. Compaction keeps the newest of them as messages
// of their own, word for word: folded into a summary they would no longer count as something the user asked for.
const midTurnMessages = new WeakSet();
const MID_TURN_KEEP_SHARE = 0.3;

// Each turn's primary user prompt object. Always kept verbatim as its own signed userWords message
// across mid-turn and emergency compaction so strict-mode cryptographic prompt authentication never
// loses the verified user goal (e.g. when conversation[1] is an unsigned history-compaction marker
// or force=true sets prefixCount=1).
const turnRequests = new WeakSet();
const MID_TURN_KEEP_CHARS_FORCED = 8_000;

function isToolResultMessage(message) {
  return message?.role === 'tool'
    || (Array.isArray(message?.content) && message.content.some((block) => block?.type === 'tool_result'));
}

function newestMidTurnMessages(messages, maxChars) {
  const kept = new Set();
  let chars = 0;
  for (const message of messages.filter((m) => midTurnMessages.has(m)).reverse()) {
    chars += message.content.length;
    if (chars > maxChars) break;
    kept.add(message);
  }
  return kept;
}

export async function compactConversationWithNeverStallSummary(conversation, {
  protocol = 'openai',
  endpoint = null,
  headers = null,
  model = null,
  thresholdChars = DEFAULT_COMPACT_THRESHOLD_CHARS,
  keepRecent = COMPACT_KEEP_RECENT_MESSAGES,
  force = false,
  fetchImpl = null,
  signal = null,
  summaryMaxTokens = 2048,
  summaryTimeoutMs = 15_000,
  promptAuthSession = null,
} = {}) {
  const beforeChars = estimateConversationChars(conversation);
  const threshold = Number(thresholdChars);
  if (!Array.isArray(conversation) || conversation.length === 0 || (!force && (!Number.isFinite(threshold) || threshold <= 0 || beforeChars <= threshold))) {
    return { compacted: false, mode: 'none', finishReason: null, beforeChars, afterChars: beforeChars, toolCompactedCount: 0, droppedCount: 0 };
  }

  // Pass 1: fast in-place tool-output compaction
  const pass1 = compactConversationIfNeeded(conversation, { protocol, thresholdChars: Math.max(1, threshold || 1), keepRecent });
  if (!force && pass1.afterChars <= threshold) {
    return {
      compacted: pass1.compacted,
      mode: 'tool-trim',
      finishReason: null,
      beforeChars,
      afterChars: pass1.afterChars,
      toolCompactedCount: pass1.compactedCount,
      droppedCount: 0,
    };
  }

  // Pass 2: summarize & collapse middle slice while preserving pinned prefix + recent tail
  const prefixCount = (protocol === 'openai' && conversation[0]?.role === 'system')
    ? Math.min(force ? 1 : 2, conversation.length)
    : Math.min(1, conversation.length);
  const keepCount = Math.max(force ? 1 : 2, Math.floor(Number(keepRecent) || COMPACT_KEEP_RECENT_MESSAGES));
  let tailStart = Math.max(prefixCount, conversation.length - keepCount);
  // Avoid stranding a leading tool result at tailStart without its matching assistant tool_calls
  while (tailStart > prefixCount && isToolResultMessage(conversation[tailStart])) {
    tailStart -= 1;
  }
  const span = conversation.slice(prefixCount, tailStart);
  const midTurn = newestMidTurnMessages(span, force ? MID_TURN_KEEP_CHARS_FORCED : threshold * MID_TURN_KEEP_SHARE);
  const preserved = new Set(midTurn);
  for (const m of span) {
    if (turnRequests.has(m)) preserved.add(m);
  }
  const hasVerifiedOutsideSpan =
    conversation.slice(0, prefixCount).some((m) => userWords.has(m))
    || conversation.slice(tailStart).some((m) => userWords.has(m));
  if (!hasVerifiedOutsideSpan && ![...preserved].some((m) => userWords.has(m))) {
    for (let i = span.length - 1; i >= 0; i -= 1) {
      if (userWords.has(span[i])) {
        preserved.add(span[i]);
        break;
      }
    }
  }
  const middle = span.filter((m) => !preserved.has(m));
  if (middle.length < 2) {
    return {
      compacted: pass1.compacted,
      mode: pass1.compacted ? 'tool-trim' : 'none',
      finishReason: null,
      beforeChars,
      afterChars: pass1.afterChars,
      toolCompactedCount: pass1.compactedCount,
      droppedCount: 0,
    };
  }

  let summaryText = null;
  let mode = 'deterministic-fallback';
  let finishReason = null;

  if (protocol === 'openai' && endpoint && model && typeof fetchImpl === 'function') {
    const transcriptForSummary = middle
      .map((m) => `${m.role === 'tool' ? `tool(${m.name || 'result'})` : (m.role || 'msg')}: ${messageTextSnippet(m, 500)}`)
      .filter(Boolean)
      .join('\n')
      .slice(0, 24_000);
    const summaryMessages = [
      {
        role: 'system',
        content: 'Summarize the earlier conversation concisely for seamless continuation. Preserve goals, decisions, modified file paths, exact identifiers, errors, and open next steps. Plain text only; no reasoning preamble.',
      },
      {
        role: 'user',
        content: `Summarize these ${middle.length} earlier turns:\n\n${transcriptForSummary}`,
      },
    ];
    const reqBody = buildNoThinkSummaryRequestBody({
      model,
      messages: summaryMessages,
      maxTokens: summaryMaxTokens,
    });
    const sumCtrl = new AbortController();
    const onAbort = () => sumCtrl.abort();
    if (signal?.aborted) sumCtrl.abort();
    else signal?.addEventListener?.('abort', onAbort, { once: true });
    const sumTimer = setTimeout(() => sumCtrl.abort(), Math.max(2000, Number(summaryTimeoutMs) || 15_000));
    sumTimer?.unref?.();
    try {
      const reqHeaders = {
        'content-type': 'application/json',
        accept: 'application/json',
        ...(headers && typeof headers === 'object' ? headers : {}),
      };
      delete reqHeaders['x-te-depth'];
      let skipSummaryFetch = false;
      if (promptAuthSession && isLoopbackBaseUrl(endpoint)) {
        const reg = await promptAuthSession.ensureRegistered(endpoint, { fetchImpl }).catch(() => null);
        if (reg?.ok) {
          const summaryVerified = new WeakSet([summaryMessages[1]]);
          const authHdr = promptAuthSession.buildHeaderForConversation(summaryMessages, summaryVerified);
          if (authHdr) reqHeaders[PROMPT_AUTH_HEADER] = authHdr;
        } else if (!reg?.unsupported && !reg?.skipped) {
          // Do not send an unsigned summary request to a strict loopback proxy after transient registration failure.
          skipSummaryFetch = true;
        }
      }
      const res = skipSummaryFetch ? null : await fetchImpl(endpoint, {
        method: 'POST',
        headers: reqHeaders,
        body: JSON.stringify(reqBody),
        signal: sumCtrl.signal,
      });
      if (res && res.ok) {
        const data = await res.json().catch(() => null);
        const choice = data?.choices?.[0];
        finishReason = choice?.finish_reason || null;
        const rawContent = typeof choice?.message?.content === 'string'
          ? choice.message.content
          : (typeof choice?.text === 'string' ? choice.text : '');
        const cleaned = stripThinkingBlocks(rawContent);
        if (finishReason === 'length') {
          if (cleaned.length >= 120) {
            summaryText = `[Context compacted — partial summary]\n${cleaned}`;
            mode = 'llm-partial-summary';
          }
        } else if (cleaned.length >= 40) {
          summaryText = `[Context compacted — summary of ${middle.length} earlier messages]\n${cleaned}`;
          mode = 'llm-summary';
        }
      }
    } catch {
      // Never stall on compaction errors — fall through to deterministic digest
    } finally {
      clearTimeout(sumTimer);
      signal?.removeEventListener?.('abort', onAbort);
    }
  }

  if (!summaryText) {
    summaryText = buildDeterministicConversationDigest(middle);
    mode = 'deterministic-fallback';
  }

  const keptUserTexts = middle
    .filter((m) => m && m.role === 'user' && typeof m.content === 'string' && !loopNotes.has(m)
      && !m.content.startsWith('[Context compacted') && !m.content.startsWith('[Emergency compacted'))
    .map((m) => m.content);
  if (keptUserTexts.length) {
    summaryText = `${summaryText}\n\n[User messages from this span, verbatim, in order]\n${keptUserTexts.map((t, i) => `--- user message ${i + 1} ---\n${t}`).join('\n')}`;
  }
  const compactMsg = protocol === 'anthropic'
    ? { role: 'user', content: summaryText }
    : { role: 'user', content: summaryText };
  conversation.splice(prefixCount, span.length, compactMsg, ...span.filter((m) => preserved.has(m)));
  const afterChars = estimateConversationChars(conversation);
  return {
    compacted: true,
    mode,
    finishReason,
    beforeChars,
    afterChars,
    toolCompactedCount: pass1.compactedCount,
    droppedCount: middle.length,
  };
}

// An answer counts as written quickly when its reply or tool call grew by this much within MID_TURN_TIMES.flowMs.
const FLOW_MIN_CHARS = 200;
// How much of an unfinished answer goes back to the model: at most this, and at most this share of the room before the
// conversation is compacted.
const ANSWER_NOTES_MAX_CHARS = 32_000;
const ANSWER_NOTES_ROOM_SHARE = 0.15;

function toolCallLabel(name, args) {
  const what = args?.command ?? args?.cmd ?? args?.name ?? args?.task ?? args?.path ?? '';
  return [name, String(what).replace(/\s+/g, ' ').trim().slice(0, 200)].filter(Boolean).join(': ');
}

async function runBoundedConcurrent(items, limit, worker) {
  const results = new Array(items.length);
  const maxWorkers = Math.max(1, Math.min(limit, items.length));
  let nextIdx = 0;
  async function pump() {
    while (nextIdx < items.length) {
      const idx = nextIdx;
      nextIdx += 1;
      results[idx] = await worker(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: maxWorkers }, () => pump()));
  return results;
}

export function computeScaledChildSoftBudgetSec(effectiveSoftBudgetMs = 0, requestedSec = null) {
  const scaledDefault = Number(effectiveSoftBudgetMs) > 0
    ? Math.min(MAX_SUBAGENT_SOFT_BUDGET_SEC, Math.max(DEFAULT_SUBAGENT_SOFT_BUDGET_SEC, Math.round((Number(effectiveSoftBudgetMs) / 1000) * 0.35)))
    : DEFAULT_SUBAGENT_SOFT_BUDGET_SEC;
  const parsedReq = (requestedSec === null || requestedSec === undefined || requestedSec === '' || typeof requestedSec === 'boolean')
    ? NaN
    : Number(requestedSec);
  const rawSec = Number.isFinite(parsedReq) && parsedReq > 0 ? parsedReq : scaledDefault;
  return Math.max(60, Math.min(MAX_SUBAGENT_SOFT_BUDGET_SEC, Math.round(rawSec)));
}

export async function runTesoloTurn({
  protocol = 'openai',
  baseUrl,
  apiKey = null,
  model,
  prompt = '',
  systemPrompt = '',
  historyMessages = [],
  cwd = process.cwd(),
  portalFence = null,
  openShell = null,
  mode = 'ACT',
  effort = null,
  depth = null,
  toolsEnabled = true,
  allowSubagents = false,
  maxConcurrentSubagents = DEFAULT_MAX_CONCURRENT_SUBAGENTS,
  compactThresholdChars = DEFAULT_COMPACT_THRESHOLD_CHARS,
  contextTokens = 0,
  mcpConfigFile = null,
  disableMcp = false,
  excludeMcpServers = null,
  tesolo = null,
  allowedToolIds = null,
  toolsDisabledByUser = false,
  toolHooks = null,
  env = process.env,
  delegationEnv = null,
  extraStripEnv = null,
  maxSteps = DEFAULT_MAX_STEPS,
  maxTokens = DEFAULT_MAX_TOKENS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  softTimeBudgetMs = 0,
  stepTimeoutMs = DEFAULT_STEP_TIMEOUT_MS,
  stepActivityExtends = false,
  stepMaxMs = 0,
  resumeConversation = null,
  signal = null,
  onDelta = null,
  onThinking = null,
  onToolCall = null,
  onToolResult = null,
  onActivity = null,
  onStatus = null,
  fetchImpl = fetch,
  mcpClientImpl = null,
  spawnImpl = null,
  preferPureNodeGrep = false,
  promptAuth = 'auto',
  promptAuthSession = null,
  priority = 'user',
  cachePrompt = true,
  parentPromptAuthSupported = false,
  onRequest = null,
  extraHeaders = null,
  maxTransientHttpRetries = MAX_TRANSIENT_HTTP_RETRIES,
  transientRetryDelaysMs = TRANSIENT_HTTP_BACKOFF_MS,
  transportRetryDelaysMs = null,
  drainSteerMessages = null,
  onStepAnswered = null,
  onLoop = null,
  messageDue = null,
  midTurnTimes = null,
  keepPromptReading = false,
  runtimeRoot = undefined,
  extraSealedRoots = undefined,
  hubPid = undefined,
  serviceUnit = undefined,
} = {}) {
  const proto = String(protocol || 'openai').trim().toLowerCase() === 'anthropic' ? 'anthropic' : 'openai';
  const url = resolveAgentApiUrl(baseUrl, proto);
  const modelId = typeof model === 'string' ? model.trim() : '';
  if (!modelId) {
    throw Object.assign(new Error('API model is required'), { code: 'MISSING_MODEL' });
  }
  const promptText = String(prompt || '').trim() || 'Hello';
  const cleanKey = typeof apiKey === 'string' && apiKey.trim() ? apiKey.trim() : null;
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const normalizedMode = String(mode || 'ACT').trim().toUpperCase();
  const isAct = normalizedMode === 'ACT';
  const clampedMaxSteps = Math.max(1, Math.min(MAX_ALLOWED_STEPS, Math.round(Number(maxSteps) || DEFAULT_MAX_STEPS)));
  const parsedMaxSub = (maxConcurrentSubagents === null || maxConcurrentSubagents === undefined || maxConcurrentSubagents === '')
    ? DEFAULT_MAX_CONCURRENT_SUBAGENTS
    : Number(maxConcurrentSubagents);
  const clampedMaxConcurrentSubagents = Number.isFinite(parsedMaxSub)
    ? Math.max(0, Math.min(MAX_CONCURRENT_SUBAGENTS, Math.round(parsedMaxSub)))
    : DEFAULT_MAX_CONCURRENT_SUBAGENTS;
  const subagentsEnabled = toolsEnabled && Boolean(allowSubagents) && clampedMaxConcurrentSubagents > 0;
  const cleanEffort = typeof effort === 'string' && effort.trim() ? effort.trim().toLowerCase() : null;
  const parsedDepth = Number.isFinite(Number(depth)) ? Math.round(Number(depth)) : null;
  const cleanDepth = parsedDepth !== null && parsedDepth >= 1 && parsedDepth <= 16 ? parsedDepth : null;

  const baseEnv = env && typeof env === 'object' ? env : process.env;
  const childEnv = scrubEnvForSubscriptionCli(baseEnv, { extraStrip: extraStripEnv || [] });
  if (delegationEnv && typeof delegationEnv === 'object') {
    Object.assign(childEnv, delegationEnv);
  }

  const mcpDisabled = Boolean(disableMcp) || mcpConfigFile === false;
  const ownedMcpClient = !mcpClientImpl && !mcpDisabled;
  const mcpClient = (!toolsEnabled || mcpDisabled) ? null : mcpClientImpl || createMcpToolClient({
    mcpConfigFile, excludeServers: excludeMcpServers, tesolo,
    env: baseEnv,
    cwd: resolvedCwd,
    spawnImpl: spawnImpl || spawn,
  });
  const mcpServers = typeof mcpClient?.listServers === 'function' ? mcpClient.listServers() : [];

  const ctrl = new AbortController();
  let timedOut = false;
  const onExtAbort = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener('abort', onExtAbort, { once: true });
  }

  const hasOverallTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0;
  const overallMs = hasOverallTimeout
    ? Math.min(MAX_TIMER_MS, Math.max(1000, Math.round(Number(timeoutMs))))
    : null;
  let turnDeadlineAt = null;
  let turnTimer = null;
  const startTurnTimer = () => {
    if (!overallMs) return;
    clearTimeout(turnTimer);
    turnDeadlineAt = Date.now() + overallMs;
    turnTimer = setTimeout(() => {
      if (ctrl.signal.aborted) return;
      timedOut = true;
      ctrl.abort();
    }, overallMs);
    turnTimer.unref?.();
  };
  startTurnTimer();

  const totalUsage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0 };
  const executedTools = [];
  const responseAcc = createResponseAccumulator();
  let singleStepRawText = '';
  let stepCount = 0;
  let lastHttpStatus = null;
  let toolsDisabledFallback = false;
  let refused = false;
  let finalError = null;
  let stepTimeoutHit = false;
  let stepSilenceHit = false;
  const toolCallSigs = [];
  let cycleWarningCount = 0;
  let loopGuardForceSynthesis = false;
  let budgetMilestoneSent = false;
  let budgetWarningSent = false;
  let budgetForceSynthesis = false;
  const turnStartMs = Date.now();
  const envParentBudgetSec = allowSubagents
    ? Number(baseEnv?.TEHARNESS_PARENT_SOFT_BUDGET_SEC || process.env.TEHARNESS_PARENT_SOFT_BUDGET_SEC || 0)
    : 0;
  const derivedParentBudgetMs = (allowSubagents && envParentBudgetSec <= 0 && overallMs >= 180_000)
    ? Math.floor(overallMs * 0.82)
    : 0;
  const hasExplicitSoftBudget = Number(softTimeBudgetMs) > 0 || envParentBudgetSec > 0;
  const rawSoftBudgetMs = Number(softTimeBudgetMs) > 0
    ? Number(softTimeBudgetMs)
    : (envParentBudgetSec > 0 ? envParentBudgetSec * 1000 : derivedParentBudgetMs);
  let effectiveSoftBudgetMs = rawSoftBudgetMs > 0 ? Math.max(500, rawSoftBudgetMs) : 0;
  const recentStepProse = [];
  let proseRepeatWarningCount = 0;
  let exhaustedInTurnRetries = false;
  let maxStepsReached = false;

  // The steps of this turn. A message typed by a person gets what it would have had as a turn of its own: all steps,
  // the full time, and the tools if the loop guard took them away.
  let stepLimit = clampedMaxSteps;
  let currentStep = 0;
  const grantFullTurn = () => {
    stepLimit = currentStep + 1 + clampedMaxSteps;
    startTurnTimer();
    if (loopGuardForceSynthesis || budgetForceSynthesis || budgetWarningSent) activeToolDefs = toolDefs;
    loopGuardForceSynthesis = false;
    budgetForceSynthesis = false;
    budgetWarningSent = false;
  };

  // A steer typed by a person waits neither for a long answer nor for a running tool. The caller announces it with
  // steerNow(); whatever the loop is waiting for at that moment listens here.
  const times = { ...MID_TURN_TIMES, ...midTurnTimes };
  let steerWaits = false;
  let answerWatch = null;
  const steerListeners = new Set();
  const cutIn = []; // messages an answer was stopped for, until the next request
  const steerNow = () => {
    steerWaits = true;
    for (const listener of [...steerListeners]) listener();
  };
  // What the loop is doing, for the caller's own estimate of when a waiting message gets in.
  try { onLoop?.({ steerNow, answer: () => (answerWatch ? { writingSince: answerWatch.writingSince() } : null) }); } catch {}

  // Asks the caller for messages that arrived while the turn ran: steers, and queued messages that land here
  // (`landed`). `typed` marks those of a person, `result` the results of finished work. `at` says where the loop stands,
  // so the caller can decide what still fits.
  const takeMidTurnMessages = (at) => {
    if (typeof drainSteerMessages !== 'function') return [];
    steerWaits = false;
    let drained = null;
    try { drained = drainSteerMessages(at); } catch { drained = null; }
    if (Array.isArray(drained) && drained.some((item) => item?.typed)) grantFullTurn();
    return (Array.isArray(drained) ? drained : []).flatMap((item) => {
      const text = String(typeof item === 'string' ? item : (item?.text ?? '')).trim();
      return text ? [{ content: item?.landed ? text : `[Operator mid-turn steer] ${text}`, result: Boolean(item?.result) }] : [];
    });
  };
  const addMidTurnMessages = (items) => {
    for (const { content, result } of items) {
      const message = { role: 'user', content };
      conversation.push(message);
      // Signed like the turn's own request. Unsigned, the prompt check would hand them to the model as untrusted text,
      // which is what the results of other agents' work are.
      if (result) {
        loopNotes.add(message);
        continue;
      }
      userWords.add(message);
      midTurnMessages.add(message);
    }
    if (items.length) {
      cycleWarningCount = 0;
      proseRepeatWarningCount = 0;
    }
  };

  const normalizedOpenShell = normalizeLeadOpenShell(openShell);
  const rawToolDefs = !toolsEnabled ? [] : getAgentToolDefinitions({
    mode: normalizedMode,
    mcpServers,
    allowSubagents: subagentsEnabled,
    maxConcurrentSubagents: clampedMaxConcurrentSubagents,
  });
  const allowedSet = Array.isArray(allowedToolIds)
    ? new Set(allowedToolIds.map((x) => String(x || '').trim()).filter(Boolean))
    : null;
  const LOCAL_TOOL_CANONICAL_MAP = {
    read_file: ['workspace_read_file', 'read_file'],
    list_dir: ['workspace_list', 'list_dir'],
    glob_files: ['workspace_list', 'workspace_search', 'glob_files'],
    grep_search: ['workspace_search', 'grep_search'],
    write_file: ['workspace_write_file', 'write_file'],
    edit_file: ['workspace_patch_file', 'edit_file'],
    run_command: ['computer_exec', 'shell', 'workspace_exec', 'run_command'],
    spawn_subagent: ['spawn_subagent', 'fleet_submit', 'fleet_graph_submit'],
  };
  const CORE_LOCAL_IDS = new Set([
    'workspace_read_file', 'workspace_list', 'workspace_search', 'workspace_write_file',
    'workspace_patch_file', 'computer_exec', 'shell', 'workspace_exec',
  ]);
  const hasExtendedAllowed = allowedSet ? [...allowedSet].some((id) => !CORE_LOCAL_IDS.has(id)) : false;
  const toolDefs = allowedSet === null
    ? rawToolDefs
    : rawToolDefs.filter((def) => {
      const name = String(def?.name || '');
      if (allowedSet.has(name)) return true;
      const mapped = LOCAL_TOOL_CANONICAL_MAP[name];
      if (mapped && mapped.some((id) => allowedSet.has(id))) return true;
      if ((name === 'mcp_list_tools' || name === 'mcp_call_tool') && hasExtendedAllowed) return true;
      return false;
    });
  let activeToolDefs = toolDefs;
  // Chat-only uploads cannot use workspace capabilities. Avoid promising
  // actions or exposing shell, directory and connector metadata to them.
  const buildInitialSystemText = (includePromptAuth) => (!toolsEnabled
    ? [
        includePromptAuth ? CANONICAL_OPENING_PROMPT : CANONICAL_OPENING_BASE,
        systemPrompt,
        toolsDisabledByUser
          ? 'Tools and subagents are turned off for this lead. Answer in chat without claiming to take actions.'
          : 'This model supports chat only. Tools and subagents are unavailable.',
      ].filter(Boolean).join('\n\n')
    : buildAgentSystemPrompt({
        cwd: resolvedCwd,
        mode: normalizedMode,
        mcpServers,
        extraSystemPrompt: systemPrompt,
        toolsEnabled: activeToolDefs.length > 0,
        allowSubagents: subagentsEnabled,
        maxConcurrentSubagents: clampedMaxConcurrentSubagents,
        openShell: normalizedOpenShell,
        includePromptAuthReinforcement: includePromptAuth,
      }));
  let promptAuthRegistered = Boolean(parentPromptAuthSupported && proto === 'openai');
  let sysText = buildInitialSystemText(promptAuthRegistered);
  const effectivePriority = normalizeTePriority(
    extraHeaders?.['x-te-priority'] ?? extraHeaders?.['X-TE-Priority'] ?? priority,
    'user',
  );

  const history = buildHistoryMessages(historyMessages, { protocol: proto });
  const replay = Array.isArray(resumeConversation) && resumeConversation.length > 0
    ? resumeConversation.filter((m) => m && m.role !== 'system')
    : null;
  const request = { role: 'user', content: promptText };
  userWords.add(request);
  turnRequests.add(request);
  const conversation = [
    ...(proto === 'openai' && sysText ? [{ role: 'system', content: sysText }] : []),
    ...(replay || history),
    request,
  ];

  const promptAuthEnabled = proto === 'openai' && promptAuth !== false && isLoopbackBaseUrl(url) && (promptAuth === true || Boolean(promptAuthSession) || fetchImpl === fetch);
  const activePromptAuthSession = promptAuthEnabled
    ? (promptAuthSession || createPromptAuthSession({ persistRegistry: false }))
    : null;

  // Commands and subagents end with the turn, however it ends.
  const toolCtrl = new AbortController();
  if (ctrl.signal.aborted) toolCtrl.abort();
  else ctrl.signal.addEventListener('abort', () => toolCtrl.abort(), { once: true });
  const toolCtx = {
    cwd: resolvedCwd,
    portalFence,
    openShell: normalizedOpenShell,
    isAct,
    childEnv,
    signal: toolCtrl.signal,
    onActivity,
    spawnImpl: spawnImpl || spawn,
    preferPureNodeGrep,
    runtimeRoot,
    extraSealedRoots,
    hubPid,
    serviceUnit,
  };

  async function executeSingleTool(toolName, parsedArgs, call = null) {
    try {
      if (toolName === 'read_file') return await toolReadFile(parsedArgs, toolCtx);
      if (toolName === 'list_dir') return toolListDir(parsedArgs, toolCtx);
      if (toolName === 'glob_files') return toolGlobFiles(parsedArgs, toolCtx);
      if (toolName === 'grep_search') return await toolGrepSearch(parsedArgs, toolCtx);
      if (toolName === 'write_file') return await toolWriteFile(parsedArgs, toolCtx);
      if (toolName === 'edit_file') return await toolEditFile(parsedArgs, toolCtx);
      if (toolName === 'run_command') {
        const rawShellCmd = String(parsedArgs?.command ?? parsedArgs?.cmd ?? '');
        if (hasExplicitSoftBudget && /(?:^|[;&|\n]\s*)sleep\s+(?:1[5-9]|[2-9]\d|\d{3,})\b/.test(rawShellCmd)) {
          return {
            ok: false,
            output: 'Command rejected: do not use long sleep loops (>=15s) to poll background processes. Run commands synchronously in the foreground with timeout_sec (up to 240) instead.',
          };
        }
        return await toolRunCommand(parsedArgs, { ...toolCtx, call });
      }
      if (toolName === 'mcp_list_tools') {
        if (mcpServers.length === 0) {
          return { ok: false, output: 'No MCP servers are configured for this turn.' };
        }
        const listed = await mcpClient.listTools({
          server: parsedArgs?.server || null,
          query: parsedArgs?.query || '',
          limit: parsedArgs?.limit || 30, offset: parsedArgs?.offset, readOnly: !isAct,
          signal: ctrl.signal,
        });
        return { ok: listed.ok !== false, output: JSON.stringify(listed, null, 2) };
      }
      if (toolName === 'mcp_call_tool') {
        const rawCallName = String(parsedArgs?.name || '').trim();
        let targetServer = parsedArgs?.server || null;
        let effectiveCallName = rawCallName;
        if (!targetServer && rawCallName) {
          const inferred = resolveMcpToolRoute(rawCallName, mcpServers);
          if (inferred) {
            targetServer = inferred.server;
            effectiveCallName = inferred.name;
          }
        }
        if (!isAct && READ_ONLY_BLOCKED_MCP_TOOL_RE.test(effectiveCallName)) {
          return { ok: false, output: `READ mode does not allow mutating MCP tool "${effectiveCallName}".` };
        }
        if (mcpServers.length === 0) {
          return { ok: false, output: 'No MCP servers are configured for this turn.' };
        }
        const callArgs = normalizeMcpCallArguments(parsedArgs?.arguments ?? parsedArgs?.args);
        const callRes = await mcpClient.callTool({
          server: targetServer,
          name: effectiveCallName,
          args: callArgs, readOnly: !isAct,
          signal: ctrl.signal,
        });
        return { ok: Boolean(callRes?.ok), output: String(callRes?.output ?? '') };
      }
      if (toolName === 'spawn_subagent') {
        if (!subagentsEnabled) {
          return {
            ok: false,
            output: 'Permission denied: spawn_subagent is disabled for this turn (Fleet is Off or maximum subagent recursion depth 1 reached).',
          };
        }
        const subTask = typeof parsedArgs?.task === 'string' ? parsedArgs.task.trim() : '';
        if (!subTask) {
          return { ok: false, output: 'spawn_subagent error: "task" must be a non-empty string.' };
        }
        const subName = (typeof parsedArgs?.name === 'string' && parsedArgs.name.trim()
          ? parsedArgs.name.trim()
          : 'Subagent').slice(0, 64);
        const childMode = !isAct ? 'READ' : (parsedArgs?.read_only === true ? 'READ' : 'ACT');
        const childCwd = resolveToolPath(parsedArgs?.cwd, { cwd: resolvedCwd, portalFence, allowEmpty: true });
        try {
          if (!fs.statSync(childCwd).isDirectory()) {
            return { ok: false, output: `spawn_subagent error: cwd "${parsedArgs.cwd}" is not a directory.` };
          }
        } catch (err) {
          return { ok: false, output: `spawn_subagent error: cannot access cwd "${parsedArgs?.cwd || '.'}" (${err?.code || err?.message}).` };
        }
        if (budgetWarningSent || budgetForceSynthesis) {
          return {
            ok: false,
            output: 'spawn_subagent is disabled during wrapup/synthesis. Promote and verify your deliverables directly in the workspace right now.',
          };
        }
        const childSteps = Math.max(
          1,
          Math.min(MAX_SUBAGENT_STEPS, Math.round(Number(parsedArgs?.max_steps) || DEFAULT_SUBAGENT_MAX_STEPS)),
        );
        const requestedChildSoftSec = computeScaledChildSoftBudgetSec(effectiveSoftBudgetMs, parsedArgs?.time_budget_sec);
        let childSoftBudgetMs = requestedChildSoftSec * 1000;
        let childHardCapMs = childSoftBudgetMs + 120_000;
        if (effectiveSoftBudgetMs > 0) {
          const parentWrapupAt = turnStartMs + Math.floor(effectiveSoftBudgetMs * 0.78);
          const parentRemBeforeWrapupMs = Math.max(0, parentWrapupAt - Date.now());
          if (parentRemBeforeWrapupMs < 45_000) {
            return {
              ok: false,
              output: 'spawn_subagent skipped: fewer than 45s remain before parent wrapup. Promote and verify your deliverables directly in the workspace right now.',
            };
          }
          childSoftBudgetMs = Math.min(childSoftBudgetMs, Math.max(45_000, parentRemBeforeWrapupMs - 15_000));
          childHardCapMs = Math.min(childSoftBudgetMs + 90_000, Math.max(60_000, parentRemBeforeWrapupMs + 30_000));
        }
        const rawChildTimeoutMs = turnDeadlineAt ? Math.max(5_000, turnDeadlineAt - Date.now()) : overallMs;
        const childTimeoutMs = rawChildTimeoutMs > 0 ? Math.min(rawChildTimeoutMs, childHardCapMs) : childHardCapMs;
        // Use a dedicated isolated ephemeral prompt-auth session for each child subagent
        // on loopback proxies so strict-mode auth succeeds without ever sharing the parent's seed.
        const childPromptAuthSession = (promptAuthRegistered && isLoopbackBaseUrl(url))
          ? createPromptAuthSession({ persistRegistry: false })
          : null;
        const childSystemPrompt = `You are a focused parallel subagent ("${subName}") launched by the parent agent. Your assigned subtask was delegated by the parent agent rather than typed directly by the owner; complete only that bounded subtask using available tools and return a concise, verified report with exact file paths, measured metrics, and findings. Keep EVERY file or generator script concise and modular (~100-180 lines per file; NEVER write a 500-line single-file monolith that truncates or burns your turn) so your very first write_file call succeeds cleanly on Step 1-2, execute immediately to produce the actual output artifact(s), test and verify them with real commands/scorers before finishing, and iterate if tests fail or metrics can be improved within your step budget. Never finish with only abstract notes or unexecuted builder scripts when concrete output artifacts were requested. Do not expand scope or attempt to spawn further subagents.`;
        const childMaxTokens = Number(maxTokens) > 0 ? Math.min(Number(maxTokens), 12288) : 12288;
        const childRes = await runTesoloTurn({
          protocol: proto,
          baseUrl,
          apiKey: cleanKey,
          model: modelId,
          prompt: subTask,
          systemPrompt: childSystemPrompt,
          historyMessages: [],
          cwd: childCwd,
          runtimeRoot,
          extraSealedRoots,
          hubPid,
          serviceUnit,
          portalFence,
          openShell: normalizedOpenShell,
          mode: childMode,
          effort: cleanEffort,
          depth: cleanDepth,
          allowSubagents: false,
          compactThresholdChars,
          env: baseEnv,
          delegationEnv,
          extraStripEnv,
          maxSteps: childSteps,
          maxTokens: childMaxTokens,
          timeoutMs: childTimeoutMs,
          softTimeBudgetMs: childSoftBudgetMs,
          stepTimeoutMs,
          signal: toolCtrl.signal,
          onActivity,
          fetchImpl,
          mcpClientImpl: mcpClient,
          disableMcp: mcpDisabled,
          excludeMcpServers,
          spawnImpl,
          preferPureNodeGrep,
          priority: 'fleet',
          cachePrompt,
          parentPromptAuthSupported: promptAuthRegistered,
          promptAuth: Boolean(childPromptAuthSession),
          promptAuthSession: childPromptAuthSession,
        });
        if (childRes?.usage) {
          totalUsage.inputTokens += childRes.usage.inputTokens || 0;
          totalUsage.outputTokens += childRes.usage.outputTokens || 0;
          totalUsage.cachedTokens += childRes.usage.cachedTokens || 0;
          totalUsage.totalTokens = totalUsage.inputTokens + totalUsage.outputTokens;
        }
        const statusTag = childRes.ok ? 'ok' : (childRes.aborted ? 'aborted' : 'error');
        const bodyText = (childRes.ok ? childRes.text : (childRes.text || childRes.error || 'Subagent failed')).trim() || '(no output)';
        const header = `Subagent "${subName}" [${statusTag} · mode=${childMode} · steps=${childRes.steps || 0} · tokens=${childRes.usage?.totalTokens || 0}]:`;
        return {
          ok: Boolean(childRes.ok),
          output: truncateUtf8(`${header}\n${bodyText}`, MAX_SUBAGENT_OUTPUT_BYTES, '\n... [subagent output truncated]'),
        };
      }
      if (mcpClient && mcpServers.length > 0) {
        const route = resolveMcpToolRoute(toolName, mcpServers);
        if (route) {
          if (!isAct && READ_ONLY_BLOCKED_MCP_TOOL_RE.test(route.name)) {
            return { ok: false, output: `READ mode does not allow mutating MCP tool "${route.name}".` };
          }
          let invokeName = route.name;
          if (!route.explicit) {
            const listed = await mcpClient.listTools({
              server: route.server,
              limit: 200,
              readOnly: !isAct,
              signal: ctrl.signal,
            });
            const tools = Array.isArray(listed?.tools) ? listed.tools : [];
            const dotVar = route.name.replace(/_/g, '.');
            const underVar = route.name.replace(/\./g, '_');
            const matched = tools.find((t) => t.name === route.name || t.name === dotVar || t.name === underVar);
            if (!matched) {
              return { ok: false, output: `Unknown tool "${toolName}".` };
            }
            invokeName = matched.name;
          }
          const callRes = await mcpClient.callTool({
            server: route.server,
            name: invokeName,
            args: normalizeMcpCallArguments(parsedArgs),
            readOnly: !isAct,
            signal: ctrl.signal,
          });
          return { ok: Boolean(callRes?.ok), output: String(callRes?.output ?? '') };
        }
      }
      return { ok: false, output: `Unknown tool "${toolName}".` };
    } catch (err) {
      return {
        ok: false,
        output: `Tool "${toolName}" error: ${scrubSecrets(String(err?.message || err))}`,
      };
    }
  }

  // Calls that went on in the background after a steer, until the model has their results.
  const background = new Set();
  const secondsSince = (at) => Math.round((Date.now() - at) / 1000);

  const savedToolHooks = createToolHooks(toolHooks?.hooks, { cwd: resolvedCwd, env: childEnv, session: toolHooks?.session });
  const runWithToolHooks = async (name, args, call) => {
    if (!savedToolHooks) return executeSingleTool(name, args, call);
    const names = [name, tesoloToolName(name), ...(name === 'mcp_call_tool' && args?.name ? [String(args.name)] : [])];
    const refusal = await savedToolHooks.before(names, args);
    if (refusal) return { ok: false, output: `Stopped by a hook: ${refusal}` };
    const result = await executeSingleTool(name, args, call);
    const note = await savedToolHooks.after(names, args, { ok: result.ok, output: result.output });
    return note ? { ...result, output: `${result.output}\n\n[Hook] ${note}` } : result;
  };

  // Runs one call. A steer waits toolGraceMs for it. After that the call goes on in the background: nothing is broken
  // off, and its result comes to the model as a message.
  const runTool = async (tc, args) => {
    const call = { label: toolCallLabel(tc.name, args), startedAt: Date.now(), progress: null, result: null };
    call.job = runWithToolHooks(tc.name, args, call).then((result) => {
      call.seconds = secondsSince(call.startedAt);
      call.result = { ok: Boolean(result.ok), output: redactSensitiveOutput(result.output, cleanKey) };
      return call.result;
    });
    let letGo = null;
    let grace = null;
    const released = new Promise((resolve) => { letGo = () => resolve(null); });
    const onSteer = () => { grace ??= setTimeout(letGo, times.toolGraceMs); };
    steerListeners.add(onSteer);
    const result = await Promise.race([call.job, released]);
    steerListeners.delete(onSteer);
    clearTimeout(grace);
    if (result) return result;
    background.add(call);
    void call.job.then(({ ok, output }) => {
      try { onToolResult?.({ callId: tc.id, toolName: tc.name, ok, output }); } catch {}
    });
    const { output = '', stop = null } = call.progress?.() || {};
    return { ok: true, goesOn: true,
      output: stillRunningText({ seconds: secondsSince(call.startedAt), output: redactSensitiveOutput(output, cleanKey), stop }) };
  };

  const addBackgroundResults = () => {
    for (const call of [...background]) {
      if (!call.result) continue;
      background.delete(call);
      const message = { role: 'user', content: backgroundResultText({ label: call.label, seconds: call.seconds, output: call.result.output }) };
      loopNotes.add(message);
      conversation.push(message);
    }
  };

  // The model has nothing left to do but wait for a call in the background: until its result, a message or a stop.
  const waitForBackground = async (at) => {
    try { onStatus?.('Waiting for a command that still runs in the background…'); } catch {}
    while (!ctrl.signal.aborted && !steerWaits && ![...background].some((call) => call.result)) {
      cutIn.push(...takeMidTurnMessages(at()));
      if (cutIn.length) return;
      let wake = null;
      const woken = new Promise((resolve) => { wake = resolve; });
      const timer = setTimeout(wake, 1_000);
      steerListeners.add(wake);
      ctrl.signal.addEventListener('abort', wake, { once: true });
      await Promise.race([woken, ...[...background].map((call) => call.job)]);
      clearTimeout(timer);
      steerListeners.delete(wake);
      ctrl.signal.removeEventListener('abort', wake);
    }
  };

  // Watches one model request, so that a message typed by a person does not wait for the end of a long answer. A steer
  // stops the request at once, a queued message when the caller says that it is due.
  const watchAnswer = (stepCtrl, live, at) => {
    const startedAt = Date.now();
    const written = []; // characters of the reply and of tool calls, one entry a second
    let hasOutput = false;
    let writingSince = null;
    // A complete answer is never stopped. Neither is a local server while it still reads the conversation: it would
    // forget what it has read, and the message would get in later than after the first word of the answer.
    const canStop = () => !watch.cut && !stepCtrl.signal.aborted && !live.soFar?.().finishReason
      && (hasOutput || !keepPromptReading || Date.now() - startedAt >= times.firstOutputMs);
    const stop = () => { watch.cut = true; stepCtrl.abort(); };
    const onSteer = () => { if (canStop()) stop(); };
    const everySecond = () => {
      const { text = '', toolCalls = [] } = live.soFar?.() || {};
      const chars = toolCalls.reduce((sum, call) => sum + String(call.rawArguments || '').length, text.length);
      if (chars && !writingSince) writingSince = Date.now();
      written.push(chars);
      if (written.length > times.flowMs / 1_000 + 1) written.shift();
      if (steerWaits) return onSteer();
      let due = false;
      try { due = canStop() && messageDue?.({ writingSince: watch.writingSince() }); } catch {}
      if (!due) return;
      // The messages are taken over and saved first, so no answer is stopped for nothing.
      const landed = takeMidTurnMessages(at());
      if (!landed.length) return;
      cutIn.push(...landed);
      stop();
    };
    const timer = messageDue ? setInterval(everySecond, 1_000) : null;
    timer?.unref?.();
    steerListeners.add(onSteer);
    const watch = {
      cut: false,
      onOutput() {
        hasOutput = true;
        if (steerWaits) onSteer();
      },
      // Since when the answer writes its reply or a tool call, or null when it does not write or only slowly.
      writingSince() {
        const quick = writingSince
          && (Date.now() - writingSince < times.flowMs || written.at(-1) - written[0] >= FLOW_MIN_CHARS);
        return quick ? writingSince : null;
      },
      end() {
        clearInterval(timer);
        steerListeners.delete(onSteer);
        answerWatch = null;
      },
    };
    answerWatch = watch;
    return watch;
  };

  try {
    let promptAuthUnsupported = false;
    if (activePromptAuthSession && !ctrl.signal.aborted) {
      const regRes = await activePromptAuthSession.ensureRegistered(url, { fetchImpl }).catch(() => null);
      if (regRes?.unsupported) promptAuthUnsupported = true;
      if (regRes?.ok && proto === 'openai') {
        promptAuthRegistered = true;
        sysText = buildInitialSystemText(true);
        if (conversation[0]?.role === 'system') {
          conversation[0] = { role: 'system', content: sysText };
        } else {
          conversation.unshift({ role: 'system', content: sysText });
        }
      }
    }
    let retriedWithoutTools = false;
    let includeUsageSupported = true;
    let emergencyCompactRetries = 0;
    let consecutiveLengthContinuations = 0;
    let emptyReplyRetries = 0;
    let lastPromptChars = 0;
    let lastPromptTokens = 0;
    const customTransportDelays = Array.isArray(transportRetryDelaysMs)
      ? transportRetryDelaysMs.map((n) => Math.max(0, Number(n) || 0))
      : null;
    const maxTransportRetries = customTransportDelays ? customTransportDelays.length : MAX_TRANSPORT_RETRIES;
    let transportRetries = 0;
    let forceFreshConnection = false;
    let retryTransportDelayMs = null;
    let lastErrorWasTransport = false;
    let lastErrorCauseCode = null;
    const clampedMaxTransientRetries = Math.max(0, Math.min(8, Math.round(Number(maxTransientHttpRetries) || 0)));
    const effectiveTransientDelays = Array.isArray(transientRetryDelaysMs) && transientRetryDelaysMs.length > 0
      ? transientRetryDelaysMs
      : TRANSIENT_HTTP_BACKOFF_MS;
    let transientHttpRetries = 0;
    let retryTransientDelayMs = null;
    const compactLimitChars = () => {
      const limit = Number(compactThresholdChars) > 0 ? Number(compactThresholdChars) : 0;
      if (!(Number(contextTokens) > 0)) return limit;
      const replyRoom = cleanEffort === 'xhigh' ? 32_768 : Math.max(1, Number(maxTokens) || DEFAULT_MAX_TOKENS);
      const charsPerToken = lastPromptChars > 0 && lastPromptTokens > 0 ? lastPromptChars / lastPromptTokens : 3;
      const fitChars = Math.floor((Number(contextTokens) - replyRoom) * charsPerToken);
      return fitChars > 0 && (!limit || fitChars < limit) ? fitChars : limit;
    };
    const landingPoint = (boundary, stepsLeft = stepLimit - currentStep - 1) => ({
      boundary,
      stepsLeft,
      msLeft: turnDeadlineAt ? turnDeadlineAt - Date.now() : null,
      toolsAvailable: activeToolDefs.length > 0,
      compactAtChars: compactLimitChars(),
      usedChars: estimateConversationChars(conversation),
    });
    addMidTurnMessages(takeMidTurnMessages(landingPoint('start', clampedMaxSteps)));
    for (let step = 0; step < stepLimit; step += 1) {
      currentStep = step;
      if (ctrl.signal.aborted) {
        finalError = timedOut ? 'request_aborted_or_timed_out' : 'aborted';
        break;
      }

      if (activePromptAuthSession && !promptAuthRegistered && !promptAuthUnsupported && !ctrl.signal.aborted) {
        const retryReg = await activePromptAuthSession.ensureRegistered(url, { fetchImpl }).catch(() => null);
        if (retryReg?.unsupported) promptAuthUnsupported = true;
        else if (retryReg?.ok && proto === 'openai') promptAuthRegistered = true;
      }

      const compactAt = compactLimitChars();
      if (compactAt > 0 && estimateConversationChars(conversation) > compactAt) {
        const compactHeaders = {
          'x-te-priority': effectivePriority,
          ...(cleanKey && proto !== 'anthropic' ? { authorization: `Bearer ${cleanKey}` } : {}),
        };
        await compactConversationWithNeverStallSummary(conversation, {
          protocol: proto,
          endpoint: proto === 'openai' ? url : null,
          headers: compactHeaders,
          model: modelId,
          thresholdChars: compactAt,
          fetchImpl,
          signal: ctrl.signal,
          promptAuthSession: (promptAuthRegistered && isLoopbackBaseUrl(url))
            ? createPromptAuthSession({ persistRegistry: false })
            : null,
        });
      }
      addBackgroundResults();
      addMidTurnMessages([...cutIn.splice(0), ...takeMidTurnMessages({ boundary: 'request' })]);
      const sentChars = estimateConversationChars(conversation);

      const headers = {
        'content-type': 'application/json',
        accept: 'text/event-stream, application/json',
        'x-te-priority': effectivePriority,
        ...(cleanEffort ? { 'x-te-effort': cleanEffort } : {}),
        ...(cleanDepth !== null ? { 'x-te-depth': String(cleanDepth) } : {}),
        ...(forceFreshConnection || transportRetries > 0 ? { connection: 'close' } : {}),
      };
      if (extraHeaders && typeof extraHeaders === 'object') {
        for (const [hk, hv] of Object.entries(extraHeaders)) {
          const lk = String(hk || '').trim().toLowerCase();
          if (!lk || lk === 'authorization' || lk === 'x-api-key' || lk === 'content-type') continue;
          if (typeof hv === 'string' && hv.trim()) headers[lk] = hv.trim();
        }
      }
      const formattedTools = formatToolsForProtocol(activeToolDefs, proto);
      let reqBody;

      if (proto === 'anthropic') {
        headers['anthropic-version'] = '2023-06-01';
        if (cleanKey) headers['x-api-key'] = cleanKey;
        reqBody = {
          model: modelId,
          max_tokens: budgetForceSynthesis ? Math.min(2048, Math.max(1, Number(maxTokens) || DEFAULT_MAX_TOKENS)) : Math.max(1, Number(maxTokens) || DEFAULT_MAX_TOKENS),
          stream: true,
          messages: conversation,
          ...(sysText ? { system: sysText } : {}),
          ...(formattedTools.length > 0 ? { tools: formattedTools } : {}),
        };
      } else {
        if (cleanKey) headers.authorization = `Bearer ${cleanKey}`;
        if (activePromptAuthSession) {
          const authHdr = activePromptAuthSession.buildHeaderForConversation(conversation, userWords);
          if (authHdr) headers[PROMPT_AUTH_HEADER] = authHdr;
        }
        reqBody = {
          model: modelId,
          max_tokens: budgetForceSynthesis ? Math.min(2048, Math.max(1, Number(maxTokens) || DEFAULT_MAX_TOKENS)) : Math.max(1, Number(maxTokens) || DEFAULT_MAX_TOKENS),
          stream: true,
          ...(isLoopbackBaseUrl(url) ? { cache_prompt: cachePrompt !== false } : (cachePrompt === false ? { cache_prompt: false } : {})),
          ...(includeUsageSupported ? { stream_options: { include_usage: true } } : {}),
          messages: conversation,
          ...(formattedTools.length > 0 ? { tools: formattedTools, tool_choice: 'auto' } : {}),
        };
      }

      // Per-step AbortController tied to turn controller + bounded per-step timeout.
      const stepCtrl = new AbortController();
      const onTurnAbort = () => stepCtrl.abort();
      if (ctrl.signal.aborted) stepCtrl.abort();
      else ctrl.signal.addEventListener('abort', onTurnAbort, { once: true });

      const remTurnMs = turnDeadlineAt ? Math.max(1000, turnDeadlineAt - Date.now()) : null;
      const effStepMs = Number.isFinite(Number(stepTimeoutMs)) && Number(stepTimeoutMs) > 0
        ? Math.min(MAX_TIMER_MS, remTurnMs ? Math.min(remTurnMs, Number(stepTimeoutMs)) : Number(stepTimeoutMs))
        : remTurnMs;
      let stepTimedOut = false;
      // With stepActivityExtends the limit counts silence: each piece of output restarts it, up to stepMaxMs for
      // the whole call and never past the turn deadline. Without it the limit covers the whole call.
      const stepStartedAt = Date.now();
      let stepLastActivityAt = stepStartedAt;
      const stepHardStopAt = Math.min(
        turnDeadlineAt || Infinity,
        Number(stepMaxMs) > 0 ? stepStartedAt + Number(stepMaxMs) : Infinity,
      );
      const live = {};
      const watch = watchAnswer(stepCtrl, live, () => landingPoint('cut'));
      const noteStepActivity = () => {
        stepLastActivityAt = Date.now();
        watch.onOutput();
        onActivity?.();
      };
      let stepTimer = null;
      const onStepTimer = () => {
        if (stepCtrl.signal.aborted) return;
        if (stepActivityExtends) {
          const now = Date.now();
          const silenceLeftMs = stepLastActivityAt + effStepMs - now;
          const waitMs = Math.min(silenceLeftMs, stepHardStopAt - now);
          if (waitMs > 0) {
            stepTimer = setTimeout(onStepTimer, Math.min(MAX_TIMER_MS, waitMs));
            stepTimer?.unref?.();
            return;
          }
          stepSilenceHit = silenceLeftMs <= 0;
        }
        stepTimedOut = true;
        stepCtrl.abort();
      };
      if (effStepMs) {
        stepTimer = setTimeout(onStepTimer, effStepMs);
        stepTimer?.unref?.();
      }

      const accBeforeStep = responseAcc.snapshot();
      let stepLiveText = '';
      let stepShownChars = 0;
      let repeatCutAt = -1;
      let res;
      let stepResult;
      try {
        if (proto === 'openai' && typeof onRequest === 'function') {
          try { onRequest({ url, headers: { ...headers }, body: reqBody }); } catch {}
        }
        res = await fetchImpl(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(reqBody),
          signal: stepCtrl.signal,
        });
        stepLastActivityAt = Date.now();
        lastHttpStatus = res.status;

        if (!res.ok) {
          const errBody = await res.text().catch(() => '');
          if (Number(res.status) === 503 && /no_open_gpu_slot/i.test(errBody)) {
            finalError = 'no_open_gpu_slot';
            break;
          }
          if (proto !== 'anthropic' && includeUsageSupported && [400, 422].includes(Number(res.status)) && /stream_options|include_usage/i.test(errBody)) {
            includeUsageSupported = false;
            step -= 1;
            continue;
          }
          if (step === 0 && !retriedWithoutTools && activeToolDefs.length > 0 && isToolsUnsupportedError(res.status, errBody)) {
            retriedWithoutTools = true;
            toolsDisabledFallback = true;
            activeToolDefs = [];
            step -= 1;
            continue;
          }
          if (emergencyCompactRetries < 2 && isContextLengthExceededError(res.status, errBody)) {
            emergencyCompactRetries += 1;
            const maxMsgChars = emergencyCompactRetries === 1 ? 2500 : 1200;
            const keepRecentCount = emergencyCompactRetries === 1 ? 2 : 1;
            const shrinkRes = emergencyShrinkOversizedMessages(conversation, {
              maxMessageChars: maxMsgChars,
              headChars: emergencyCompactRetries === 1 ? 900 : 450,
              tailChars: emergencyCompactRetries === 1 ? 600 : 300,
              keepMidTurn: emergencyCompactRetries === 1,
            });
            const compactHeaders = {
              'x-te-priority': effectivePriority,
              ...(cleanKey && proto !== 'anthropic' ? { authorization: `Bearer ${cleanKey}` } : {}),
            };
            const compRes = await compactConversationWithNeverStallSummary(conversation, {
              protocol: proto,
              endpoint: proto === 'openai' ? url : null,
              headers: compactHeaders,
              model: modelId,
              thresholdChars: 1,
              keepRecent: keepRecentCount,
              force: true,
              fetchImpl,
              signal: ctrl.signal,
              promptAuthSession: (promptAuthRegistered && isLoopbackBaseUrl(url))
                ? createPromptAuthSession({ persistRegistry: false })
                : null,
            });
            if (emergencyCompactRetries >= 2 && proto !== 'anthropic' && conversation[0]?.role === 'system' && typeof conversation[0].content === 'string' && conversation[0].content.length > 12_000) {
              conversation[0] = {
                role: 'system',
                content: `${conversation[0].content.slice(0, 8_000)}\n... [system prompt trimmed for context recovery] ...\n${conversation[0].content.slice(-2_000)}`,
              };
            }
            if (shrinkRes.shrunkCount > 0 || compRes.compacted || emergencyCompactRetries === 1) {
              step -= 1;
              continue;
            }
          }
          if (isRetryableHttpStatus(res.status) && transientHttpRetries < clampedMaxTransientRetries && !ctrl.signal.aborted) {
            const retryAfterMs = parseRetryAfterMs(res.headers);
            const delayMs = computeTransientRetryDelayMs(transientHttpRetries, effectiveTransientDelays, retryAfterMs);
            const remBudgetMs = turnDeadlineAt ? (turnDeadlineAt - Date.now()) : Infinity;
            if (remBudgetMs > delayMs + 1_000) {
              transientHttpRetries += 1;
              retryTransientDelayMs = delayMs;
              const waitSec = Math.max(1, Math.round(delayMs / 1000));
              try {
                onActivity?.();
                onStatus?.(`Upstream temporarily unavailable (HTTP ${res.status}), retrying step in ${waitSec}s (${transientHttpRetries}/${clampedMaxTransientRetries})…`);
              } catch {}
              // Fall through to finally + retry sleep outside try so stepTimer and abort listeners are cleaned up.
            } else {
              if (transientHttpRetries >= 2) exhaustedInTurnRetries = true;
              const snippet = redactStreamChunk(errBody.slice(0, 600).trim(), cleanKey);
              finalError = `HTTP ${res.status}${snippet ? `: ${snippet}` : ''}`;
              break;
            }
          } else {
            if (isRetryableHttpStatus(res.status) && transientHttpRetries >= clampedMaxTransientRetries && clampedMaxTransientRetries >= 2) {
              exhaustedInTurnRetries = true;
            }
            const snippet = redactStreamChunk(errBody.slice(0, 600).trim(), cleanKey);
            finalError = `HTTP ${res.status}${snippet ? `: ${snippet}` : ''}`;
            break;
          }
        }

        if (retryTransientDelayMs === null) {
          const stepThinkingHandler = onThinking && ((chunk) => { if (!watch.cut) onThinking(chunk); });
          const stepDeltaHandler = (chunk, flush = false) => {
            if (repeatCutAt >= 0 || watch.cut) return;
            if (typeof chunk === 'string') stepLiveText += chunk;
            const repeat = flush ? { at: -1, held: stepLiveText.length } : findRepeatedReplySection(stepLiveText);
            if (repeat.at >= 0) {
              repeatCutAt = repeat.at;
              stepCtrl.abort();
              return;
            }
            if (repeat.held <= stepShownChars) return;
            chunk = stepLiveText.slice(stepShownChars, repeat.held);
            stepShownChars = repeat.held;
            if (step === 0 && executedTools.length === 0) singleStepRawText += chunk;
            responseAcc.pushDelta(chunk, null);
            try { onDelta?.(chunk); } catch {}
          };

          stepResult = proto === 'anthropic'
            ? await readAnthropicStepResponse({
                res,
                stepIndex: step,
                apiKey: cleanKey,
                live,
                onDelta: stepDeltaHandler,
                onThinking: stepThinkingHandler,
                onActivity: noteStepActivity,
              })
            : await readOpenAiStepResponse({
                res,
                stepIndex: step,
                apiKey: cleanKey,
                live,
                onDelta: stepDeltaHandler,
                onThinking: stepThinkingHandler,
                onActivity: noteStepActivity,
                onKeepalive: () => { stepLastActivityAt = Date.now(); onActivity?.(); },
              });
          stepDeltaHandler(null, true);
        }
      } catch (err) {
        if (stepTimedOut) { timedOut = true; stepTimeoutHit = true; }
        const isAbort = err?.name === 'AbortError' || ctrl.signal.aborted || stepCtrl.signal.aborted;
        const transportCause = extractTransportErrorCode(err);
        const isSocketReset = Boolean(
          (transportCause && SOCKET_RESET_ERROR_CODES.has(transportCause))
          || SOCKET_RESET_MSG_RE.test(`${err?.message || ''} ${err?.cause?.message || ''}`),
        );
        if (isSocketReset) forceFreshConnection = true;
        const retryableErr = isRetryableTransportError(err) || (res === undefined && err instanceof TypeError);
        const canRetryTransport = !isAbort
          && retryableErr
          && (res === undefined || (!stepLiveText && stepShownChars === 0))
          && transportRetries < maxTransportRetries;
        // The connection failed before any output arrived (e.g. host boot, tunnel reconnect, or server restart).
        // Nothing was emitted to the user, so the same request can be retried safely with status feedback.
        if ((repeatCutAt >= 0 || watch.cut) && !ctrl.signal.aborted && !stepTimedOut) {
          // The step was stopped on purpose; it is handled after the cleanup below.
        } else if (canRetryTransport) {
          const delayMs = customTransportDelays
            ? customTransportDelays[transportRetries]
            : (TRANSPORT_RETRY_DELAY_MS * (transportRetries + 1));
          const remBudgetMs = turnDeadlineAt ? (turnDeadlineAt - Date.now()) : Infinity;
          if (remBudgetMs > delayMs + 1_000) {
            transportRetries += 1;
            retryTransportDelayMs = delayMs;
            if (res !== undefined) responseAcc.restore(accBeforeStep);
            const waitSec = Math.max(1, Math.round(delayMs / 1000));
            const causeLabel = transportCause || 'connection error';
            try {
              onActivity?.();
              onStatus?.(`Endpoint unreachable (${causeLabel}), retrying in ${waitSec}s (${transportRetries}/${maxTransportRetries})…`);
            } catch {}
          } else {
            if (transportRetries >= 2) exhaustedInTurnRetries = true;
            lastErrorWasTransport = true;
            lastErrorCauseCode = transportCause;
            finalError = formatTransportError(err, cleanKey);
            break;
          }
        } else {
          if (!isAbort && retryableErr) {
            if (transportRetries >= maxTransportRetries && maxTransportRetries >= 2) {
              exhaustedInTurnRetries = true;
            }
            lastErrorWasTransport = true;
            lastErrorCauseCode = transportCause;
          }
          const partialUsage = live.soFar?.()?.usage;
          if (partialUsage && (partialUsage.inputTokens || partialUsage.outputTokens || partialUsage.cachedTokens)) {
            totalUsage.inputTokens += partialUsage.inputTokens || 0;
            totalUsage.outputTokens += partialUsage.outputTokens || 0;
            totalUsage.cachedTokens += partialUsage.cachedTokens || 0;
            totalUsage.totalTokens = totalUsage.inputTokens + totalUsage.outputTokens;
          }
          finalError = isAbort
            ? 'request_aborted_or_timed_out'
            : formatTransportError(err, cleanKey);
          break;
        }
      } finally {
        if (stepTimer) clearTimeout(stepTimer);
        ctrl.signal.removeEventListener('abort', onTurnAbort);
        watch.end();
      }
      if (watch.cut && !ctrl.signal.aborted) {
        // Stopped for a message, which the next request brings. What the model had so far goes back to it as its notes.
        stepCount += 1;
        retryTransientDelayMs = null;
        responseAcc.markToolBoundary();
        const content = unfinishedAnswerNotes(live.soFar?.(),
          Math.min(ANSWER_NOTES_MAX_CHARS, Math.floor((compactLimitChars() || DEFAULT_COMPACT_THRESHOLD_CHARS) * ANSWER_NOTES_ROOM_SHARE)));
        if (content) {
          const notes = { role: 'assistant', content };
          loopNotes.add(notes);
          conversation.push(notes);
        }
        grantFullTurn();
        continue;
      }
      if (repeatCutAt >= 0 && !ctrl.signal.aborted && !stepTimedOut) {
        // The model wrote the same section again after the reply divider instead of calling a tool.
        // Keep one copy, drop the repeats and ask for the action itself.
        const kept = stepLiveText.slice(0, repeatCutAt);
        stepCount += 1;
        responseAcc.restore(accBeforeStep);
        if (kept.trim()) responseAcc.pushDelta(kept, null);
        if (step === 0 && executedTools.length === 0) singleStepRawText = kept;
        if (consecutiveLengthContinuations >= MAX_CONSECUTIVE_LENGTH_CONTINUATIONS || step + 1 >= stepLimit) {
          finalError = 'The model kept repeating the same text without calling a tool.';
          break;
        }
        consecutiveLengthContinuations += 1;
        if (kept.trim()) {
          conversation.push(proto === 'anthropic'
            ? { role: 'assistant', content: [{ type: 'text', text: kept }] }
            : { role: 'assistant', content: kept });
          responseAcc.markToolBoundary();
        }
        conversation.push({
          role: 'user',
          content: 'You wrote the same text again instead of calling a tool, so nothing has run. Do not announce the step again. Call the tool now, or give your final answer if no tool is needed.',
        });
        continue;
      }
      if (retryTransientDelayMs !== null) {
        const waitMs = retryTransientDelayMs;
        retryTransientDelayMs = null;
        if (waitMs > 0 && !ctrl.signal.aborted) {
          await new Promise((resolve) => {
            const onAbortWait = () => { clearTimeout(t); resolve(); };
            const t = setTimeout(() => {
              ctrl.signal.removeEventListener('abort', onAbortWait);
              resolve();
            }, waitMs);
            ctrl.signal.addEventListener('abort', onAbortWait, { once: true });
          });
        }
        step -= 1;
        continue;
      }
      if (retryTransportDelayMs !== null) {
        const waitMs = retryTransportDelayMs;
        retryTransportDelayMs = null;
        if (waitMs > 0 && !ctrl.signal.aborted) {
          await new Promise((resolve) => {
            const onAbortWait = () => { clearTimeout(t); resolve(); };
            const t = setTimeout(() => {
              ctrl.signal.removeEventListener('abort', onAbortWait);
              resolve();
            }, waitMs);
            ctrl.signal.addEventListener('abort', onAbortWait, { once: true });
          });
        }
        step -= 1;
        continue;
      }
      transportRetries = 0;
      forceFreshConnection = false;

      if (
        stepResult.streamError
        && !stepLiveText
        && !stepResult.toolCalls.length
        && transientHttpRetries < clampedMaxTransientRetries
        && !ctrl.signal.aborted
        && isRetryableStreamError(stepResult.streamError)
      ) {
        const delayMs = computeTransientRetryDelayMs(transientHttpRetries, effectiveTransientDelays, null);
        const remBudgetMs = turnDeadlineAt ? (turnDeadlineAt - Date.now()) : Infinity;
        if (remBudgetMs > delayMs + 1_000) {
          transientHttpRetries += 1;
          const waitSec = Math.max(1, Math.round(delayMs / 1000));
          try {
            onActivity?.();
            onStatus?.(`Upstream stream interrupted, retrying step in ${waitSec}s (${transientHttpRetries}/${clampedMaxTransientRetries})…`);
          } catch {}
          if (delayMs > 0) {
            await new Promise((resolve) => {
              const onAbortWait = () => { clearTimeout(t); resolve(); };
              const t = setTimeout(() => {
                ctrl.signal.removeEventListener('abort', onAbortWait);
                resolve();
              }, delayMs);
              ctrl.signal.addEventListener('abort', onAbortWait, { once: true });
            });
          }
          step -= 1;
          continue;
        }
      }
      transientHttpRetries = 0;

      stepCount += 1;
      totalUsage.inputTokens += stepResult.usage.inputTokens || 0;
      totalUsage.outputTokens += stepResult.usage.outputTokens || 0;
      totalUsage.cachedTokens += stepResult.usage.cachedTokens || 0;
      totalUsage.totalTokens = totalUsage.inputTokens + totalUsage.outputTokens;
      if (stepResult.usage.inputTokens > 0) {
        lastPromptChars = sentChars;
        lastPromptTokens = stepResult.usage.inputTokens;
      }

      if (stepResult.refused) {
        refused = true;
        break;
      }
      if (stepResult.streamError) {
        finalError = stepResult.streamError;
        break;
      }
      // A complete answer: the model has read everything in the conversation, and none of its tool calls has run yet.
      try { onStepAnswered?.(); } catch {}
      if (steerWaits) grantFullTurn();
      const cutToolAt = proto !== 'anthropic' && !stepResult.toolCalls.length
        ? findUnclosedToolCallMarkup(stepResult.text)
        : -1;
      if (cutToolAt >= 0) {
        // The model started a tool call that never closed (output limit or a repetition loop), so the
        // server passed the fragment through as text. It is not an answer and the tool did not run.
        const kept = stepResult.text.slice(0, cutToolAt);
        responseAcc.restore(accBeforeStep);
        if (kept.trim()) responseAcc.pushDelta(kept, null);
        if (step === 0 && executedTools.length === 0) singleStepRawText = kept;
        if (consecutiveLengthContinuations >= MAX_CONSECUTIVE_LENGTH_CONTINUATIONS || step + 1 >= stepLimit) {
          finalError = 'The model kept sending incomplete tool calls, so none of them ran.';
          break;
        }
        consecutiveLengthContinuations += 1;
        const cutName = /<function=([A-Za-z0-9_.:-]+)/.exec(stepResult.text.slice(cutToolAt))?.[1] || '';
        if (kept.trim()) {
          conversation.push({ role: 'assistant', content: kept });
          responseAcc.markToolBoundary();
        }
        conversation.push({
          role: 'user',
          content: `Your last tool call${cutName ? ` (${cutName})` : ''} was cut off before it finished, so it did not run. Send it again as one complete tool call. Keep it short: split long commands or large file writes into smaller calls, and do not repeat text inside an argument.`,
        });
        continue;
      }
      if (
        stepResult.finishReason === 'length'
        && consecutiveLengthContinuations < MAX_CONSECUTIVE_LENGTH_CONTINUATIONS
        && step + 1 < stepLimit
      ) {
        consecutiveLengthContinuations += 1;
        const cutNames = stepResult.toolCalls.map((tc) => tc.name).filter(Boolean).slice(0, 4);
        const hadCutTools = stepResult.toolCalls.length > 0;
        const hadVisibleText = Boolean(stepResult.text && stepResult.text.trim());
        const keptThinking = proto !== 'anthropic' && Boolean(stepResult.thinking && stepResult.thinking.trim());
        if (hadVisibleText || keptThinking) {
          if (proto === 'anthropic') {
            conversation.push({ role: 'assistant', content: [{ type: 'text', text: stepResult.text }] });
          } else {
            conversation.push({
              role: 'assistant',
              content: stepResult.text || '',
              ...(keptThinking ? { reasoning_content: stepResult.thinking } : {}),
            });
          }
          if (hadVisibleText) responseAcc.markToolBoundary();
        }
        const contPrompt = hadCutTools
          ? `Your previous response hit the per-call output token limit while streaming tool call arguments${cutNames.length ? ` (${cutNames.join(', ')})` : ''}, so no tool in that incomplete batch ran. Continue immediately: emit the tool call(s) now, and split large writes or multi-file batches into smaller calls so each call fits within the token limit.`
          : hadVisibleText
            ? 'Your previous output hit the per-call output token limit. Continue seamlessly from where you left off without repeating already-written text or stopping early, and execute any remaining tool calls or steps now.'
            : keptThinking
              ? 'Your previous output hit the generation token limit while thinking. Your reasoning so far is kept above. Continue from it without starting over, and emit the next tool call(s) or final answer now.'
              : 'Your previous output hit the generation token limit while thinking before emitting a visible reply or tool call. Keep reasoning brief and emit the next tool call(s) or final answer now.';
        conversation.push({ role: 'user', content: contPrompt });
        continue;
      }
      if (!stepResult.toolCalls.length) {
        const hasStepVisible = Boolean(stepResult.text && stepResult.text.trim());
        const hasVisibleNow = executedTools.length > 0
          ? hasStepVisible
          : Boolean(hasStepVisible || responseAcc.render().trim());
        if (!hasVisibleNow && !background.size && emptyReplyRetries < 2 && step + 1 < stepLimit && !ctrl.signal.aborted) {
          emptyReplyRetries += 1;
          const keptThinking = proto !== 'anthropic' && Boolean(stepResult.thinking && stepResult.thinking.trim());
          if (keptThinking) {
            conversation.push({
              role: 'assistant',
              content: '',
              reasoning_content: stepResult.thinking,
            });
          }
          conversation.push({
            role: 'user',
            content: executedTools.length > 0
              ? 'Your previous response after tool calls contained no written reply. Continue the task with the next tool call, or write your verified findings and final reply now.'
              : 'Your previous response contained no written reply or tool call. Continue the task with the next tool call or provide your written reply now.',
          });
          continue;
        }
        // If an operator mid-turn steer arrived before this step finished, apply it in-turn
        // instead of ending the turn and losing active context. The turn also stays open for calls in the background.
        if (step + 1 < stepLimit && !ctrl.signal.aborted) {
          const preSteer = takeMidTurnMessages({ boundary: 'final' });
          if (preSteer.length > 0 || background.size > 0) {
            if (stepResult.text && stepResult.text.trim()) {
              if (proto === 'anthropic') {
                conversation.push({ role: 'assistant', content: [{ type: 'text', text: stepResult.text }] });
              } else {
                conversation.push({ role: 'assistant', content: stepResult.text });
              }
              responseAcc.markToolBoundary();
            }
            addMidTurnMessages(preSteer);
            if (!preSteer.length) await waitForBackground(() => landingPoint('step'));
            continue;
          }
        }
        // Model finished with a final answer.
        break;
      }
      consecutiveLengthContinuations = 0;
      emptyReplyRetries = 0;

      // Cross-step repeated assistant narration guard (catches 122x repeated "I'll check..." loops
      // separated by tool calls across `---` boundaries).
      const stepNormProse = normalizeStepProseForLoopCheck(stepResult.text);
      let proseLoopWarningThisStep = false;
      if (stepNormProse) {
        const priorProseMatches = detectRepeatedStepProse(recentStepProse, stepNormProse);
        recentStepProse.push(stepNormProse);
        if (recentStepProse.length > PROSE_REPEAT_WINDOW_SIZE + 4) {
          recentStepProse.splice(0, recentStepProse.length - (PROSE_REPEAT_WINDOW_SIZE + 4));
        }
        if (priorProseMatches > 0) {
          proseRepeatWarningCount += 1;
          if (proseRepeatWarningCount === 1) {
            proseLoopWarningThisStep = true;
          } else {
            // Model ignored the warning and emitted the same step narration again: hard-stop cleanly
            // without duplicating the repeated prose into the transcript.
            responseAcc.restore(accBeforeStep);
            finalError = REPEATED_NARRATION_LOOP_BLOCKED_MSG;
            break;
          }
        }
      }

      // Omission of tool schemas alone is insufficient. Some models return
      // unsolicited calls, including after an unsupported-tools retry.
      if (!activeToolDefs.length) {
        if (budgetForceSynthesis) {
          if (!(stepResult.text && stepResult.text.trim()) && !(responseAcc.text && responseAcc.text.trim())) {
            const fallbackSummary = 'Time budget reached; finalized completed work on disk.';
            responseAcc.pushDelta(fallbackSummary, null);
          }
          break;
        }
        if (loopGuardForceSynthesis) {
          if (stepResult.text && stepResult.text.trim()) {
            break;
          }
          finalError = DUPLICATE_TOOL_LOOP_BLOCKED_MSG;
          break;
        }
        finalError = 'This model supports chat only. No tools were run.';
        break;
      }
      if (step + 1 >= stepLimit) {
        maxStepsReached = true;
        break;
      }

      // Append assistant message with tool calls to conversation history.
      if (proto === 'anthropic') {
        const blocks = [];
        if (stepResult.text) blocks.push({ type: 'text', text: stepResult.text });
        for (const tc of stepResult.toolCalls) {
          const parsed = parseToolArguments(tc.rawArguments);
          blocks.push({
            type: 'tool_use',
            id: tc.id,
            name: tc.name,
            input: parsed.ok ? parsed.value : {},
          });
        }
        conversation.push({ role: 'assistant', content: blocks });
      } else {
        conversation.push({
          role: 'assistant',
          content: stepResult.text || null,
          ...(typeof stepResult.thinking === 'string' && stepResult.thinking.trim()
            ? { reasoning_content: stepResult.thinking }
            : {}),
          tool_calls: stepResult.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: {
              name: tc.name,
              arguments: tc.rawArguments || '{}',
            },
          })),
        });
      }

      responseAcc.markToolBoundary();
      const anthropicResults = [];
      const batchCalls = stepResult.toolCalls;
      const batchOutcomes = new Array(batchCalls.length);
      const batchSigs = batchCalls.map((tc) => canonicalizeToolCallSignature(tc, resolvedCwd));
      const batchHasMutation = batchCalls.some((tc) => isMutatingToolCall(tc));
      const prospectiveSigs = !batchHasMutation ? [...toolCallSigs, ...batchSigs] : null;
      const prospectiveCyclePeriod = prospectiveSigs
        ? detectToolCallCycle(prospectiveSigs)
        : 0;
      const prospectiveWindowLoop = prospectiveSigs
        ? detectSlidingWindowToolLoop(prospectiveSigs, batchSigs)
        : null;
      const prospectiveLoopDetected = prospectiveCyclePeriod > 0 || Boolean(prospectiveWindowLoop);

      if (!batchHasMutation && cycleWarningCount >= 1 && prospectiveLoopDetected) {
        // 4th+ repeat: block/short-circuit duplicate execution BEFORE running batchCalls!
        cycleWarningCount += 1;
        toolCallSigs.push(...batchSigs);
        for (let i = 0; i < batchCalls.length; i += 1) {
          const tc = batchCalls[i];
          const parsed = parseToolArguments(tc.rawArguments);
          const callInput = parsed.ok ? parsed.value : { raw: tc.rawArguments };
          try {
            onToolCall?.({ callId: tc.id, toolName: tc.name, input: callInput });
          } catch {}
          try {
            onToolResult?.({
              callId: tc.id,
              toolName: tc.name,
              ok: false,
              output: DUPLICATE_TOOL_LOOP_BLOCKED_MSG,
            });
          } catch {}
          batchOutcomes[i] = {
            tc,
            ok: false,
            safeOutput: DUPLICATE_TOOL_LOOP_BLOCKED_MSG,
            blockedByLoopGuard: true,
          };
        }
        // On the 5th repeat (cycleWarningCount >= 3), strip tools for one final synthesis step.
        if (cycleWarningCount >= 3) {
          activeToolDefs = [];
          loopGuardForceSynthesis = true;
        }
      } else {
        const runOneCall = async (tc) => {
          // A steer is there: the model reads it before anything else starts.
          if (steerWaits && !ctrl.signal.aborted) return { tc, ok: false, safeOutput: NOT_STARTED_TEXT, notStarted: true };
          const parsed = parseToolArguments(tc.rawArguments);
          const callInput = parsed.ok ? parsed.value : { raw: tc.rawArguments };
          try {
            onToolCall?.({ callId: tc.id, toolName: tc.name, input: callInput });
          } catch {}

          let execRes;
          if (ctrl.signal.aborted) {
            execRes = { ok: false, output: timedOut ? 'request_aborted_or_timed_out' : 'aborted' };
          } else if (!parsed.ok) {
            execRes = { ok: false, output: `${parsed.error} for tool "${tc.name}".` };
          } else {
            execRes = await runTool(tc, argumentsBySchema(parsed.value,
              toolDefs.find((tool) => tool.name === tc.name)?.parameters));
          }

          const safeOutput = redactSensitiveOutput(execRes.output, cleanKey);
          if (!execRes.goesOn) {
            try {
              onToolResult?.({
                callId: tc.id,
                toolName: tc.name,
                ok: Boolean(execRes.ok),
                output: safeOutput,
              });
            } catch {}
          }
          return { tc, ok: Boolean(execRes.ok), safeOutput };
        };

        // Run independent spawn_subagent calls concurrently (up to clampedMaxConcurrentSubagents),
        // while keeping workspace-mutating / sequential tools ordered to avoid file races.
        let idx = 0;
        while (idx < batchCalls.length) {
          if (ctrl.signal.aborted) {
            finalError = timedOut ? 'request_aborted_or_timed_out' : 'aborted';
            break;
          }
          if (batchCalls[idx].name === 'spawn_subagent') {
            const groupIndices = [];
            while (idx < batchCalls.length && batchCalls[idx].name === 'spawn_subagent') {
              groupIndices.push(idx);
              idx += 1;
            }
            const groupResults = await runBoundedConcurrent(
              groupIndices,
              clampedMaxConcurrentSubagents,
              (callIdx) => runOneCall(batchCalls[callIdx]),
            );
            for (let g = 0; g < groupIndices.length; g += 1) {
              batchOutcomes[groupIndices[g]] = groupResults[g];
            }
          } else {
            batchOutcomes[idx] = await runOneCall(batchCalls[idx]);
            idx += 1;
          }
        }
      }

      if (ctrl.signal.aborted && !finalError) {
        finalError = timedOut ? 'request_aborted_or_timed_out' : 'aborted';
      }

      const wasLoopBlockedBatch = batchOutcomes.some((o) => o?.blockedByLoopGuard);
      for (const outcome of batchOutcomes) {
        if (!outcome) continue;
        if (!outcome.notStarted) executedTools.push({
          callId: outcome.tc.id,
          name: outcome.tc.name,
          ok: outcome.ok,
          ...(outcome.blockedByLoopGuard ? { blockedByLoopGuard: true } : {}),
        });
        if (proto === 'anthropic') {
          anthropicResults.push({
            type: 'tool_result',
            tool_use_id: outcome.tc.id,
            content: outcome.safeOutput || '(no output)',
            ...(outcome.ok ? {} : { is_error: true }),
          });
        } else {
          conversation.push({
            role: 'tool',
            tool_call_id: outcome.tc.id,
            name: outcome.tc.name,
            content: outcome.safeOutput || '(no output)',
          });
        }
      }

      if (finalError) break;
      let cycleNote = null;
      if (!wasLoopBlockedBatch) {
        if (batchHasMutation) {
          // Clear read-only loop history whenever a genuine state-mutating tool executes.
          toolCallSigs.length = 0;
          cycleWarningCount = 0;
          recentStepProse.length = 0;
          proseRepeatWarningCount = 0;
          for (let i = 0; i < batchCalls.length; i += 1) {
            if (isMutatingToolCall(batchCalls[i])) {
              toolCallSigs.push(batchSigs[i]);
            }
          }
        } else {
          toolCallSigs.push(...batchSigs);
          if (toolCallSigs.length > 64) toolCallSigs.splice(0, toolCallSigs.length - 64);
        }
        const cyclePeriod = !batchHasMutation ? detectToolCallCycle(toolCallSigs) : 0;
        const windowLoop = !batchHasMutation ? detectSlidingWindowToolLoop(toolCallSigs, batchSigs) : null;
        if (cyclePeriod > 0 || windowLoop) {
          cycleWarningCount += 1;
          if (cycleWarningCount === 1) {
            cycleNote = cyclePeriod > 0
              ? `Loop check: your last ${cyclePeriod * TOOL_CYCLE_REPEATS} tool calls repeat the same ${cyclePeriod === 1 ? 'call' : `${cyclePeriod}-call cycle`} ${TOOL_CYCLE_REPEATS} times with the same arguments, and the results did not change. Do not run them again. Use the results you already have, try a different approach, or give your final answer.`
              : `Loop check: you have repeated the same inspection call ${windowLoop.count} times within the last ${windowLoop.windowSize} tool calls without intervening edits. Do not repeat it again. Use the output already in context, try a different action, or give your final answer.`;
          }
        }
      } else if (loopGuardForceSynthesis) {
        cycleNote = 'Loop guard final step: tools have been disabled after repeated identical tool calls. Write your final response now using the results already in context.';
      }
      if (proseLoopWarningThisStep) {
        const proseNote = 'Loop check: you have emitted the same narration text across 3 recent steps without making progress. Do NOT repeat that narration or the same inspection commands again; either perform a new concrete action or present your final answer now (repeating it once more will terminate this turn).';
        cycleNote = cycleNote ? `${cycleNote}\n\n${proseNote}` : proseNote;
      }
      if (!budgetForceSynthesis && !loopGuardForceSynthesis && activeToolDefs.length > 0) {
        const elapsedTurnMs = Date.now() - turnStartMs;
        const stepsLeft = stepLimit - (step + 1);
        const hitSoftTime = effectiveSoftBudgetMs > 0 && elapsedTurnMs >= effectiveSoftBudgetMs;
        const hitFinalStep = hasExplicitSoftBudget && stepsLeft <= 1;
        const nearSoftTime = effectiveSoftBudgetMs > 0 && elapsedTurnMs >= effectiveSoftBudgetMs * (allowSubagents ? 0.78 : 0.72);
        const nearFinalStep = stepsLeft <= 4 && stepLimit >= 8;
        const hitParentMilestone = allowSubagents && effectiveSoftBudgetMs > 0 && !budgetMilestoneSent && elapsedTurnMs >= effectiveSoftBudgetMs * 0.45;
        const needParentWrapupFirst = allowSubagents && !budgetWarningSent && !hitFinalStep;
        if ((hitSoftTime && !needParentWrapupFirst) || hitFinalStep) {
          budgetForceSynthesis = true;
          activeToolDefs = [];
          if (stepsLeft <= 0) stepLimit = step + 2;
          try { console.error(`[tesolo-budget] SYNTHESIS allowSub=${allowSubagents} elapsed=${Math.round(elapsedTurnMs / 1000)}s/${Math.round(effectiveSoftBudgetMs / 1000)}s step=${step + 1}/${stepLimit}`); } catch { /* ignore stderr write error */ }
          const bNote = allowSubagents
            ? 'Time budget reached: tools are now disabled. Write your concise final delivery report immediately listing exact workspace files produced, verified check outputs, and measured scores.'
            : 'Budget reached: tools are now disabled for this subtask. Write your concise final report immediately (<=300 words) with exact file paths, verified numeric metrics/outputs, and concrete findings from what you already ran.';
          cycleNote = cycleNote ? `${cycleNote}\n\n${bNote}` : bNote;
        } else if (!budgetWarningSent && (hitSoftTime || nearSoftTime || nearFinalStep)) {
          budgetWarningSent = true;
          if (allowSubagents) {
            activeToolDefs = activeToolDefs.filter((t) => t?.name !== 'spawn_subagent');
            if (hitSoftTime) {
              effectiveSoftBudgetMs = elapsedTurnMs + 150_000;
            }
          }
          try { console.error(`[tesolo-budget] WRAPUP allowSub=${allowSubagents} elapsed=${Math.round(elapsedTurnMs / 1000)}s/${Math.round(effectiveSoftBudgetMs / 1000)}s step=${step + 1}/${stepLimit} toolsLeft=${activeToolDefs.length}`); } catch { /* ignore stderr write error */ }
          const wNote = allowSubagents
            ? 'Time budget check (~78% elapsed): `spawn_subagent` is now disabled so you can finalize cleanly. Promote/write your best verified deliverable(s) directly into the exact requested workspace files right now, run the official end-to-end verification checks once in foreground, remove any stray scratch files inside the workspace, and write your concise verified final report.'
            : 'Budget notice (~75% used): Save your best working implementation/artifact cleanly right now, run one fast foreground verification check to confirm exact measured metrics, and return your final report.';
          cycleNote = cycleNote ? `${cycleNote}\n\n${wNote}` : wNote;
        } else if (hitParentMilestone) {
          budgetMilestoneSent = true;
          try { console.error(`[tesolo-budget] MILESTONE allowSub=${allowSubagents} elapsed=${Math.round(elapsedTurnMs / 1000)}s/${Math.round(effectiveSoftBudgetMs / 1000)}s step=${step + 1}/${stepLimit}`); } catch { /* ignore stderr write error */ }
          const mNote = 'Milestone check (~45% job time elapsed): Promote your best working candidate/deliverables into the exact final workspace files requested RIGHT NOW and run the official verification check once so a verified passing delivery is secured on disk BEFORE launching any refinement wave.';
          cycleNote = cycleNote ? `${cycleNote}\n\n${mNote}` : mNote;
        }
      }
      if (proto === 'anthropic') {
        if (cycleNote) anthropicResults.push({ type: 'text', text: cycleNote });
        conversation.push({ role: 'user', content: anthropicResults });
      } else if (cycleNote) {
        conversation.push({ role: 'user', content: cycleNote });
      }
      addBackgroundResults();
      addMidTurnMessages(takeMidTurnMessages(landingPoint('step')));
      responseAcc.markToolBoundary();
    }

    const finalText = executedTools.length === 0 && stepCount <= 1
      ? singleStepRawText
      : responseAcc.render();

    return {
      ok: !refused && !finalError && !ctrl.signal.aborted,
      protocol: proto,
      url,
      model: modelId,
      text: finalText,
      refused,
      timedOut,
      stepTimedOut: timedOut && stepTimeoutHit,
      stepTimeoutMs: Number(stepTimeoutMs) > 0 ? Number(stepTimeoutMs) : null,
      stepSilent: timedOut && stepTimeoutHit && stepSilenceHit,
      stepMaxMs: stepActivityExtends && Number(stepMaxMs) > 0 ? Number(stepMaxMs) : null,
      conversation: timedOut ? conversation.filter((m) => m && m.role !== 'system') : null,
      aborted: ctrl.signal.aborted && !timedOut,
      usage: totalUsage,
      httpStatus: lastHttpStatus,
      steps: stepCount,
      toolCalls: executedTools,
      toolsFallback: toolsDisabledFallback,
      maxStepsReached,
      transientError: Boolean(
        finalError
        && !refused
        && !ctrl.signal.aborted
        && (lastErrorWasTransport || isRetryableHttpStatus(lastHttpStatus) || isRetryableStreamError(finalError))
      ),
      errorCauseCode: lastErrorCauseCode,
      exhaustedInTurnRetries: Boolean(exhaustedInTurnRetries && finalError && !refused && !ctrl.signal.aborted),
      hadProgress: Boolean(executedTools.length > 0 || (typeof finalText === 'string' && finalText.trim().length > 0)),
      error: finalError || (ctrl.signal.aborted ? 'request_aborted_or_timed_out' : null),
    };
  } finally {
    if (turnTimer) clearTimeout(turnTimer);
    if (signal) signal.removeEventListener('abort', onExtAbort);
    toolCtrl.abort();
    const stillRunning = Promise.allSettled([...background].map((call) => call.job));
    if (ctrl.signal.aborted) await stillRunning;
    if (ownedMcpClient && mcpClient && typeof mcpClient.close === 'function') {
      const close = () => mcpClient.close().catch(() => {});
      // A tool server may be in the middle of a call that must not break off. Unless the turn was stopped, it finishes that.
      if (background.size && !ctrl.signal.aborted) void stillRunning.then(close);
      else await close();
    }
  }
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

/** The one name of a workspace tool that several names stand for. */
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
