/**
 * safety-guard.mjs — Open-Core Workspace Boundary, Secret/Env Scrubbing, Process Hygiene &
 * Permission Profile Guard for TEHarness.
 *
 * Clean zero-dependency Node ESM port of core runtime safety primitives:
 *   - Realpath workspace-boundary containment (blocks `..`, symlink/junction escape, UNC/ADS, prefix collision)
 *   - Secret-pattern redaction & subscription CLI env scrubber (prevents accidental API-key billing)
 *   - `shell: false` 3-valued process runner (`SUCCESS | FAILURE | INDETERMINATE`)
 *   - Recursive process-tree termination (`killTree`)
 *   - `READ` / `ACT` action permission evaluation
 *   - Provider safety-refusal halt detector (stops retries immediately on safety refusal)
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { spawnLocalCommand } from './local-command.mjs';

export class WorkspaceBoundaryError extends Error {
  constructor(message, targetPath = '') {
    super(message);
    this.name = 'WorkspaceBoundaryError';
    this.code = 'WORKSPACE_BOUNDARY_VIOLATION';
    this.targetPath = targetPath;
  }
}

export class PermissionDeniedError extends Error {
  constructor(message, code = 'ACTION_PERMISSION_DENIED') {
    super(message);
    this.name = 'PermissionDeniedError';
    this.code = code;
  }
}

function realpathNative(p) {
  return typeof fs.realpathSync.native === 'function'
    ? fs.realpathSync.native(p)
    : fs.realpathSync(p);
}

function hasDisallowedPathSyntax(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return 'Path is empty';
  if (rawPath.includes('\0')) return 'Path contains null byte';
  // Block UNC shares (`\\server\share`) and Win32 device namespaces (`\\?\`, `\\.\`).
  if (/^(\\\\|\/\/)[^\\/]+/.test(rawPath) || /^\\\\[?.]\\/.test(rawPath)) {
    return 'UNC and device paths are not permitted inside workspace boundary';
  }
  // Block NTFS alternate data streams on Windows (any colon after drive-letter index 1).
  if (process.platform === 'win32') {
    const startIdx = /^[A-Za-z]:/.test(rawPath) ? 2 : 0;
    if (rawPath.indexOf(':', startIdx) >= 0) {
      return 'Alternate data stream syntax is not permitted';
    }
  }
  return null;
}

/**
 * Resolves a path to its real canonical filesystem location.
 * For non-existent write targets, resolves the nearest existing ancestor via realpathSync.native
 * and re-appends the remaining segments so symlinked parents cannot escape the boundary.
 */
export function resolveRealPathOrAncestor(targetPath, baseDir = process.cwd()) {
  const syntaxErr = hasDisallowedPathSyntax(targetPath);
  if (syntaxErr) throw new WorkspaceBoundaryError(syntaxErr, String(targetPath));

  const resolved = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(baseDir, targetPath);

  const tail = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = realpathNative(cursor);
      return tail.length > 0 ? path.join(real, ...tail) : real;
    } catch (err) {
      if (!err || (err.code !== 'ENOENT' && err.code !== 'ENOTDIR')) {
        throw new WorkspaceBoundaryError(
          `Could not verify real path for target (${err?.code || 'IO_ERROR'})`,
          resolved
        );
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        throw new WorkspaceBoundaryError('No existing ancestor found for path', resolved);
      }
      tail.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
}

function normalizeForBoundaryCompare(p) {
  const cleaned = path.resolve(p);
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

export function assertPathInsideWorkspace(candidatePath, workspaceRoot) {
  const rootErr = hasDisallowedPathSyntax(workspaceRoot);
  if (rootErr) throw new WorkspaceBoundaryError(`Invalid workspace root: ${rootErr}`, String(workspaceRoot));

  const realRoot = resolveRealPathOrAncestor(workspaceRoot);
  const realCandidate = resolveRealPathOrAncestor(candidatePath, realRoot);

  const cmpRoot = normalizeForBoundaryCompare(realRoot);
  const cmpCandidate = normalizeForBoundaryCompare(realCandidate);

  const rel = path.relative(cmpRoot, cmpCandidate);
  const escapes = rel === '..'
    || rel.startsWith(`..${path.sep}`)
    || rel.startsWith('../')
    || rel.startsWith('..\\')
    || path.isAbsolute(rel);

  if (escapes) {
    throw new WorkspaceBoundaryError(
      'Target path escapes the authorized workspace boundary',
      String(candidatePath)
    );
  }
  return { realRoot, realPath: realCandidate, relativePath: rel || '.' };
}

export function isPathInsideWorkspace(candidatePath, workspaceRoot) {
  try {
    assertPathInsideWorkspace(candidatePath, workspaceRoot);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Secret pattern redaction & subscription CLI environment scrubbing
// ---------------------------------------------------------------------------

const WORKER_RUN_TOKEN_RE = /thrun_[A-Za-z0-9_-]{43}/g;
const OPERATOR_TOKEN_RE = /\bthop_[A-Za-z0-9_-]{43}\b/g;
const TECI_CAPABILITY_TOKEN_RE = /\bthteci_[A-Za-z0-9_-]{43}\b/g;
export const SECRET_PATTERNS = Object.freeze([
  { name: 'private-key', regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g },
  { name: 'anthropic-key', regex: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g },
  { name: 'openai-key', regex: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g },
  { name: 'xai-key', regex: /\bxai-[A-Za-z0-9_-]{20,}\b/g },
  { name: 'teci-key', regex: /\bteci_(?:live|test|free)_[A-Za-z0-9_-]{12,}\b/g },
  // The keys of our own API: a prefix and 48 hex digits. In JSON text a key can follow the n of an escaped line break.
  { name: 'te-api-key', regex: /(?:\b|(?<=\\[nrt]))te(?:ci)?_[0-9a-f]{48,}/g },
  { name: 'github-token', regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { name: 'teharness-run-token', regex: WORKER_RUN_TOKEN_RE },
  { name: 'teharness-operator-token', regex: OPERATOR_TOKEN_RE },
  { name: 'teharness-teci-token', regex: TECI_CAPABILITY_TOKEN_RE },
  { name: 'github-pat', regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { name: 'google-api-key', regex: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
  { name: 'aws-access-key', regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'stripe-key', regex: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g },
  { name: 'bearer-token', regex: /(\bAuthorization\s*:\s*Bearer\s+)([A-Za-z0-9._~+/=-]{16,})/gi },
  // One-time OAuth authorization codes: a JSON "code" field or a plain
  // "Authorization code:" line. The model sees the code in the immediate
  // tool result; persisted tool history never keeps it.
  { name: 'oauth-code', regex: /"code"\s*:\s*"[^"]{8,}"/g },
  // The same field inside a JSON string embedded in a serialized object
  // (escaped quotes), as provider tool history stores it.
  { name: 'oauth-code', regex: /\\"code\\"\s*:\s*\\"[^\\"]{8,}\\"/g },
  { name: 'oauth-code', regex: /Authorization code:\s*\S+/g },
  // A code carried inside a callback URL (plain or JSON-escaped).
  { name: 'oauth-code', regex: /([?&]code=)[^&#"'\s]+/g },
]);

export function scrubWorkerRunTokens(text) {
  if (typeof text !== 'string' || !text) return '';
  if (!text.includes('thrun_') && !text.includes('thop_') && !text.includes('thteci_')) return text;
  return text
    .replace(WORKER_RUN_TOKEN_RE, '[REDACTED:teharness-run-token]')
    .replace(OPERATOR_TOKEN_RE, '[REDACTED:teharness-operator-token]')
    .replace(TECI_CAPABILITY_TOKEN_RE, '[REDACTED:teharness-teci-token]');
}

export function scrubSecrets(input) {
  if (typeof input !== 'string' || !input) return '';
  let out = input;
  for (const rule of SECRET_PATTERNS) {
    if (rule.name === 'bearer-token') {
      out = out.replace(rule.regex, '$1[REDACTED:bearer-token]');
    } else if (rule.regex.source.includes('([?&]code=)')) {
      out = out.replace(rule.regex, '$1[REDACTED:oauth-code]');
    } else {
      out = out.replace(rule.regex, `[REDACTED:${rule.name}]`);
    }
  }
  return out;
}

export function containsSecret(input) {
  if (typeof input !== 'string' || !input) return false;
  for (const rule of SECRET_PATTERNS) {
    rule.regex.lastIndex = 0;
    if (rule.regex.test(input)) return true;
  }
  return false;
}

export const DEFAULT_SENSITIVE_ENV_NAMES = Object.freeze([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AWS_API_KEY',
  'ANTHROPIC_FOUNDRY_API_KEY',
  'ANTHROPIC_FOUNDRY_AUTH_TOKEN',
  'ANTHROPIC_IDENTITY_TOKEN',
  'ANTHROPIC_IDENTITY_TOKEN_FILE',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_GATEWAY',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_ORG_ID',
  'CODEX_API_KEY',
  'XAI_API_KEY',
  'GROK_API_KEY',
  'GROK_API_BASE_URL',
  'GROK_CLI_CHAT_PROXY_BASE_URL',
  'GROK_AUTH_TOKEN',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_BEARER_TOKEN_BEDROCK',
  'AWS_BEDROCK_API_KEY',
  'TECI_API_KEY',
  'TEHARNESS_HUB_URL',
  'TEHARNESS_LEAD_ID',
  'TEHARNESS_RUN_TOKEN',
  'TEHARNESS_OPERATOR_TOKEN',
  'TEHARNESS_TECI_TOKEN',
  'TEHARNESS_CONNECT_BROKER_URL',
  'TEHARNESS_CONNECT_TOKEN_FILE',
  'TEHARNESS_CONNECT_WORKSPACE_ID',
  'TEHARNESS_CONNECT_WORKSPACE_IDS',
]);

function foldEnvName(name) {
  return String(name).toLowerCase();
}

/**
 * Returns a clean plain-object copy of `env` with metered API keys and endpoint overrides
 * stripped case-insensitively so subscription CLIs authenticate strictly via the user's
 * own local CLI login and never silently route to paid API keys.
 */
export function scrubEnvForSubscriptionCli(sourceEnv = process.env, { extraStrip = [], allowKeys = [] } = {}) {
  const base = sourceEnv === null || sourceEnv === undefined ? process.env : sourceEnv;
  if (typeof base !== 'object') {
    throw new TypeError('env must be an object, null, or undefined');
  }

  const stripSet = new Set([...DEFAULT_SENSITIVE_ENV_NAMES, ...extraStrip].map(foldEnvName));
  const allowSet = new Set(allowKeys.map(foldEnvName));

  const clean = {};
  for (const key of Object.keys(base)) {
    const folded = foldEnvName(key);
    if (stripSet.has(folded) && !allowSet.has(folded)) continue;
    const val = base[key];
    if (val !== undefined && val !== null) {
      clean[key] = String(val);
    }
  }
  return clean;
}

// ---------------------------------------------------------------------------
// Recursive process-tree termination & 3-valued shell:false process runner
// ---------------------------------------------------------------------------

export const RUN_OUTCOME = Object.freeze({
  SUCCESS: 'SUCCESS',
  FAILURE: 'FAILURE',
  INDETERMINATE: 'INDETERMINATE',
});

export function killTree(childOrPid, { graceMs = 3000, spawnImpl = spawn } = {}) {
  const isChildObj = childOrPid && typeof childOrPid === 'object';
  const pid = isChildObj ? childOrPid.pid : childOrPid;
  const killFn = isChildObj && typeof childOrPid.kill === 'function'
    ? (sig) => childOrPid.kill(sig)
    : null;

  if (!Number.isSafeInteger(pid) || pid <= 0) {
    if (killFn) {
      try { killFn('SIGTERM'); } catch {}
    }
    return;
  }

  if (process.platform === 'win32') {
    // Run taskkill FIRST while pid still exists so /T can walk its descendant tree.
    const killOwnedChild = () => {
      if (!killFn || childOrPid.exitCode != null || childOrPid.signalCode != null) return;
      try { killFn('SIGKILL'); } catch {}
    };
    try {
      const killer = spawnImpl(path.join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      });
      // The system helper can start yet fail to enumerate the process tree.
      // Retain the original process handle for that case, never retry a bare PID.
      const fallback = killFn ? setTimeout(() => {
        killOwnedChild();
        try { killer.kill(); } catch {}
      }, Math.max(5000, graceMs)) : null;
      fallback?.unref();
      const finish = (ok) => {
        clearTimeout(fallback);
        if (!ok) killOwnedChild();
      };
      killer.once('error', () => finish(false));
      killer.once('exit', code => finish(code === 0));
      killer.unref();
    } catch {
      killOwnedChild();
    }
    return;
  }

  // POSIX: try process group (-pid) first (covers detached children + grandchildren), then pid.
  try { process.kill(-pid, 'SIGTERM'); } catch {}
  try { process.kill(pid, 'SIGTERM'); } catch {}
  if (killFn) {
    try { killFn('SIGTERM'); } catch {}
  }

  if (graceMs > 0) {
    const timer = setTimeout(() => {
      try { process.kill(-pid, 'SIGKILL'); } catch {}
      try { process.kill(pid, 'SIGKILL'); } catch {}
      if (killFn) {
        try { killFn('SIGKILL'); } catch {}
      }
    }, graceMs);
    timer.unref();
  }
}

/**
 * Runs a subprocess with `shell: false`, bounded output capture, timeout tree-kill,
 * and 3-valued outcome (`SUCCESS | FAILURE | INDETERMINATE`) so spawn errors or timeouts
 * can never masquerade as exit code 0.
 */
export function runProcess(command, args = [], {
  cwd = process.cwd(),
  env = process.env,
  timeoutMs = 15_000,
  maxOutputBytes = 512 * 1024,
  input = null,
  detached = process.platform !== 'win32',
  spawnImpl = spawnLocalCommand,
  signal = null,
} = {}) {
  return new Promise((resolve) => {
    if (signal?.aborted || typeof command !== 'string' || !command.trim()) {
      return resolve({
        outcome: RUN_OUTCOME.INDETERMINATE,
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        error: signal?.aborted ? signal.reason : new Error('Command must be a non-empty string'),
      });
    }

    let child;
    try {
      child = spawnImpl(command, Array.isArray(args) ? args : [], {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        detached,
        stdio: [input !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      return resolve({
        outcome: RUN_OUTCOME.INDETERMINATE,
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        error,
      });
    }

    let settled = false;
    let timedOut = false;
    let stdout = '';
    let stderr = '';
    let outTruncated = false;
    let errTruncated = false;
    const abort = () => killTree(child, { graceMs: 1000 });

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      if (timer) clearTimeout(timer);
      resolve({
        ...payload,
        stdout,
        stderr,
        outTruncated,
        errTruncated,
        timedOut,
      });
    };

    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          killTree(child, { graceMs: 1000 });
          finish({
            outcome: RUN_OUTCOME.INDETERMINATE,
            exitCode: null,
            signal: 'SIGTERM',
            error: Object.assign(new Error(`Process timed out after ${timeoutMs}ms`), { code: 'ETIMEDOUT' }),
          });
        }, timeoutMs)
      : null;
    if (timer) timer.unref();
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });

    child.stdout?.on('data', (chunk) => {
      const str = String(chunk);
      if (stdout.length < maxOutputBytes) {
        stdout += str.slice(0, maxOutputBytes - stdout.length);
      } else {
        outTruncated = true;
      }
    });

    child.stderr?.on('data', (chunk) => {
      const str = String(chunk);
      if (stderr.length < maxOutputBytes) {
        stderr += str.slice(0, maxOutputBytes - stderr.length);
      } else {
        errTruncated = true;
      }
    });

    child.on('error', (error) => {
      finish({
        outcome: RUN_OUTCOME.INDETERMINATE,
        exitCode: null,
        signal: null,
        error,
      });
    });

    child.on('close', (code, exitSignal) => {
      if (timedOut || signal?.aborted || exitSignal !== null || typeof code !== 'number') {
        finish({
          outcome: RUN_OUTCOME.INDETERMINATE,
          exitCode: typeof code === 'number' ? code : null,
          signal: exitSignal || null,
          error: signal?.aborted ? signal.reason : (exitSignal ? new Error(`Process terminated by signal ${exitSignal}`) : null),
        });
        return;
      }
      finish({
        outcome: code === 0 ? RUN_OUTCOME.SUCCESS : RUN_OUTCOME.FAILURE,
        exitCode: code,
        signal: null,
        error: null,
      });
    });

    // A child that exits before reading its input makes this write fail asynchronously (EPIPE);
    // without a listener that error would crash the hub. The close/error handlers report the outcome.
    child.stdin?.on('error', () => {});
    if (input !== null && child.stdin) {
      try {
        child.stdin.end(String(input));
      } catch {
        // Ignore broken pipe if child exited immediately.
      }
    }
  });
}

// ---------------------------------------------------------------------------
// READ / ACT permission profile check
// ---------------------------------------------------------------------------

export const PERMISSION_MODES = Object.freeze(['READ', 'ACT']);

const READ_ALLOWED_ACTIONS = new Set([
  'read',
  'list',
  'search',
  'diff',
  'status',
  'probe',
  'analyze',
  'inspect',
]);

const HIGH_STAKES_ACTIONS = new Set([
  'deploy',
  'force_push',
  'delete_unowned',
  'secret_access',
  'billing',
]);

export function evaluatePermission(mode, action, { explicitApproval = false } = {}) {
  const normalizedMode = mode === 'READ' ? 'READ' : 'ACT';
  const normalizedAction = String(action || '').trim().toLowerCase();

  if (!normalizedAction) {
    return { allowed: false, mode: normalizedMode, code: 'INVALID_ACTION', reason: 'Action name is required.' };
  }

  if (normalizedMode === 'READ') {
    if (READ_ALLOWED_ACTIONS.has(normalizedAction)) {
      return { allowed: true, mode: 'READ', code: 'ALLOWED', reason: 'Read-only action permitted in READ mode.' };
    }
    return {
      allowed: false,
      mode: 'READ',
      code: 'READ_ONLY_MODE_DENIED',
      reason: `Action "${normalizedAction}" is blocked while lead is in READ (Ask/Read-Only) mode.`,
    };
  }

  if (HIGH_STAKES_ACTIONS.has(normalizedAction) && !explicitApproval) {
    return {
      allowed: false,
      mode: 'ACT',
      code: 'EXPLICIT_APPROVAL_REQUIRED',
      reason: `High-stakes action "${normalizedAction}" requires explicit operator approval.`,
    };
  }

  return { allowed: true, mode: 'ACT', code: 'ALLOWED', reason: 'Scoped action permitted in ACT mode.' };
}

export function assertPermission(mode, action, opts = {}) {
  const verdict = evaluatePermission(mode, action, opts);
  if (!verdict.allowed) {
    throw new PermissionDeniedError(verdict.reason, verdict.code);
  }
  return verdict;
}

// ---------------------------------------------------------------------------
// Provider safety-refusal halt detector
// ---------------------------------------------------------------------------

export const SAFETY_BLOCK = Object.freeze({
  code: 'PROVIDER_SAFETY_REFUSAL',
  reason: 'safety-policy',
});

export const REFUSAL_SENTENCE = 'The provider refused this request. Nothing more was sent to it automatically.';

export function isProviderSafetyRefusal(event) {
  if (!event || typeof event !== 'object') return false;
  const failure = event?.payload?.failure;
  const code = failure?.code || event?.code || event?.error?.code;
  return code === 'misalignmentPolicyViolation'
    || code === 'misalignment_policy_violation'
    || failure?.category === 'safety-policy'
    || (event?.type === 'turn_completed' && (event?.status === 'refusal' || event?.stopReason === 'refusal'));
}

export function safetyRefusalEvent(event = {}) {
  const failure = event?.payload?.failure;
  const recognised = failure?.category === 'safety-policy' || Boolean(failure?.code);
  const said = typeof event?.text === 'string' && event.text.trim().length > 0;
  return Object.freeze({
    ...event,
    type: event?.type || 'turn_completed',
    status: 'failed',
    haltRetries: true,
    ...(recognised
      ? {}
      : {
          payload: {
            ...(event?.payload || {}),
            failure: {
              category: 'safety-policy',
              code: SAFETY_BLOCK.code,
              summary: REFUSAL_SENTENCE,
            },
          },
        }),
    ...(said || recognised ? {} : { text: REFUSAL_SENTENCE }),
  });
}
