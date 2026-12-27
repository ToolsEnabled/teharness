/**
 * runtime-overlay.mjs — Optional, opt-in per-hub runtime overlay layer for TEHarness.
 *
 * Keeps the default TEHarness experience lightweight and non-invasive for ordinary users:
 * when no overlay file is configured or present on disk, this module is a complete no-op.
 *
 * Operators who want custom per-turn prompts, live context loaders, compaction re-delivery,
 * or additional provider hooks can point `TEHARNESS_RUNTIME_OVERLAY` at a JSON file or place
 * `runtime-overlay.json` inside the TEHarness state directory. Host-scoped overlays are
 * skipped automatically for isolated workspaces (`isolatedKnowledge: true`) unless an entry
 * explicitly sets `skipIsolatedKnowledge: false`.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { buildCompactHookEntry, FLEET_COMPACT_HOOK } from './fleet-hooks.mjs';
import { spawnLocalCommand } from './local-command.mjs';
import { replacePrivateFile } from './local-json.mjs';

const MAX_PROMPT_BYTES = 64 * 1024;
const MAX_STDOUT_BYTES = 128 * 1024;
const DEFAULT_CMD_TIMEOUT_MS = 4000;
const MAX_CMD_TIMEOUT_MS = 15000;
const MIN_CMD_TIMEOUT_MS = 250;

const PROTECTED_ENV_KEYS = new Set([
  'TEHARNESS_RUN_TOKEN',
  'TEHARNESS_OPERATOR_TOKEN',
  'TEHARNESS_TECI_TOKEN',
  'TEHARNESS_HUB_URL',
  'TEHARNESS_LEAD_ID',
  'TEHARNESS_KNOWLEDGE_ISOLATED',
  'TEHARNESS_KNOWLEDGE_CONFIG',
  'TEHARNESS_WORKSPACE_ID',
  'TEHARNESS_MCP_CONFIG',
  'TEHARNESS_FLEET_CONTEXT_FILE',
  'TEHARNESS_OVERLAY_CONTEXT_FILE',
]);

const configCache = new Map();

function trimText(value, maxBytes = MAX_PROMPT_BYTES) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!text) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const buf = Buffer.from(text, 'utf8').subarray(0, maxBytes);
  return buf.toString('utf8').replace(/\uFFFD+$/, '').trim();
}

function normalizeOverlayProvider(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'agy' || s === 'gemini') return 'antigravity';
  return s;
}

function normalizeList(value, { providerAliases = false } = {}) {
  if (!Array.isArray(value)) return null;
  const items = value
    .map((item) => providerAliases ? normalizeOverlayProvider(item) : String(item || '').trim().toLowerCase())
    .filter(Boolean);
  return items.length ? items : null;
}

function matchesScope(spec, context) {
  if (!spec || typeof spec !== 'object') return false;
  if (spec.enabled === false) return false;
  const skipIsolated = spec.skipIsolatedKnowledge !== false;
  if (skipIsolated && context?.isolatedKnowledge) return false;
  if (spec.skipRemote === true && context?.isRemote) return false;
  if (spec.skipRecovery === true && context?.isRecovery) return false;
  const modes = normalizeList(spec.modes);
  if (modes && !modes.includes(String(context?.mode || 'ACT').toLowerCase())) return false;
  const providers = normalizeList(spec.providers, { providerAliases: true });
  if (providers && !providers.includes(normalizeOverlayProvider(context?.provider))) return false;
  return true;
}

function logOverlayError(stateDir, row) {
  if (!stateDir) return;
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const file = path.join(stateDir, 'runtime-overlay-errors.jsonl');
    fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`, { mode: 0o600 });
  } catch { /* best-effort */ }
}

function formatAge(ms) {
  const sec = Math.max(0, Math.round(ms / 1000));
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m`;
  return `${sec}s`;
}

export function resolveOverlayPath({ stateDir = null, explicitPath = undefined, env = process.env } = {}) {
  if (explicitPath === false) return null;
  const rawExplicit = typeof explicitPath === 'string' && explicitPath.trim()
    ? explicitPath.trim()
    : (typeof env?.TEHARNESS_RUNTIME_OVERLAY === 'string' ? env.TEHARNESS_RUNTIME_OVERLAY.trim() : '');
  if (rawExplicit) {
    if (['off', 'none', 'false', '0'].includes(rawExplicit.toLowerCase())) return null;
    const resolved = path.resolve(rawExplicit);
    try {
      return fs.statSync(resolved).isFile() ? resolved : null;
    } catch {
      return null;
    }
  }
  if (!stateDir) return null;
  const candidate = path.join(path.resolve(stateDir), 'runtime-overlay.json');
  try {
    return fs.statSync(candidate).isFile() ? candidate : null;
  } catch {
    return null;
  }
}

export function loadRuntimeOverlayConfig({ stateDir = null, explicitPath = undefined, env = process.env } = {}) {
  const configPath = resolveOverlayPath({ stateDir, explicitPath, env });
  if (!configPath) return null;
  let st;
  try {
    st = fs.statSync(configPath);
  } catch {
    return null;
  }
  const cached = configCache.get(configPath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.value;
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (err) {
    logOverlayError(stateDir, { phase: 'load', configPath, error: String(err?.message || err) });
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.enabled === false) {
    configCache.set(configPath, { mtimeMs: st.mtimeMs, size: st.size, value: null });
    return null;
  }
  const value = { config: parsed, configPath, baseDir: path.dirname(configPath) };
  configCache.set(configPath, { mtimeMs: st.mtimeMs, size: st.size, value });
  return value;
}

export function mergeHooksObjects(baseHooks, extraHooks) {
  const hasBase = baseHooks && typeof baseHooks === 'object' && !Array.isArray(baseHooks);
  const hasExtra = extraHooks && typeof extraHooks === 'object' && !Array.isArray(extraHooks);
  if (!hasBase && !hasExtra) return null;
  const merged = {};
  for (const src of [baseHooks, extraHooks]) {
    if (!src || typeof src !== 'object' || Array.isArray(src)) continue;
    for (const [eventName, entries] of Object.entries(src)) {
      if (!Array.isArray(entries) || entries.length === 0) continue;
      if (!merged[eventName]) merged[eventName] = [];
      for (const entry of entries) {
        if (entry && typeof entry === 'object') merged[eventName].push(structuredClone(entry));
      }
    }
  }
  return Object.keys(merged).length ? merged : null;
}

// Names and switches that RuntimeBuilder reads. A provider's own settings never see them.
const GROUP_LABELS = ['id', 'label', 'about', 'enabled'];

/** The parts of a loaded layer, each with a fixed id, so that RuntimeBuilder can list them and switch one off. */
export function runtimeOverlayParts(loaded) {
  const config = loaded?.config;
  if (!config) return [];
  const parts = [];
  if (config.promptFile || config.promptPrefix || config.promptSuffix) {
    parts.push({ id: 'prompt', event: 'prompt', label: config.promptLabel || 'Instructions', about: config.promptAbout || '',
      body: String(config.promptFile || config.promptPrefix || config.promptSuffix), providers: null });
  }
  (Array.isArray(config.beforeTurn) ? config.beforeTurn : []).forEach((entry, index) => {
    if (!entry || typeof entry !== 'object' || !Array.isArray(entry.command)) return;
    parts.push({ id: `before:${entry.id || index}`, event: 'prompt', label: entry.label || entry.id || path.basename(String(entry.command[0] || 'hook')),
      about: entry.about || '', body: entry.command.join(' '), providers: normalizeList(entry.providers, { providerAliases: true }), off: entry.enabled === false });
  });
  for (const [rawProvider, events] of Object.entries(config.hooks || {})) {
    if (!events || typeof events !== 'object') continue;
    const provider = normalizeOverlayProvider(rawProvider);
    for (const [event, groups] of Object.entries(events)) {
      (Array.isArray(groups) ? groups : []).forEach((group, index) => {
        const commands = Array.isArray(group?.hooks) ? group.hooks : [group];
        parts.push({ id: `${provider}:${event}:${index}`, event: group?.matcher ? `${event} ${group.matcher}` : event,
          label: group?.label || event, about: group?.about || '', body: String(commands[0]?.command || ''),
          count: commands.length, providers: [provider], off: group?.enabled === false });
      });
    }
  }
  return parts;
}

/**
 * A loaded layer without the parts that are switched off, plus the hooks saved in RuntimeBuilder. Without a layer
 * file, or with one that does not apply to this turn, the saved hooks run on their own.
 */
function withRuntimeBuilder(loaded, { off = null, extraBeforeTurn = [], stateDir, applies }) {
  const extra = Array.isArray(extraBeforeTurn) ? extraBeforeTurn : [];
  if (!loaded || !applies(loaded.config)) {
    return extra.length ? { config: { reinjectOnCompact: false, beforeTurn: extra }, configPath: null, baseDir: stateDir || '.' } : loaded;
  }
  const isOff = (id) => Boolean(off?.has?.(id));
  const config = { ...loaded.config };
  if (isOff('prompt')) for (const key of ['promptFile', 'promptPrefix', 'promptSuffix', 'compactContext']) delete config[key];
  const before = Array.isArray(config.beforeTurn) ? config.beforeTurn : [];
  config.beforeTurn = [...before.filter((entry, index) => !isOff(`before:${entry?.id || index}`)), ...extra];
  if (config.hooks && typeof config.hooks === 'object') {
    config.hooks = Object.fromEntries(Object.entries(config.hooks).map(([rawProvider, events]) => {
      const provider = normalizeOverlayProvider(rawProvider);
      return [rawProvider, Object.fromEntries(Object.entries(events || {}).map(([event, groups]) => [event, Array.isArray(groups)
        ? groups.filter((group, index) => group?.enabled !== false && !isOff(`${provider}:${event}:${index}`))
          .map((group) => Object.fromEntries(Object.entries(group || {}).filter(([key]) => !GROUP_LABELS.includes(key))))
        : groups]))];
    }));
  }
  return { ...loaded, config };
}

function readOptionalFile(baseDir, filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return '';
  const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(baseDir, filePath);
  try {
    return trimText(fs.readFileSync(resolved, 'utf8'));
  } catch {
    return '';
  }
}

export function overlayContextFilePath(stateDir, leadId) {
  if (!stateDir || !leadId) return null;
  const safeId = String(leadId).replace(/[^A-Za-z0-9_-]/g, '_');
  return path.join(stateDir, 'fleet-hooks', `${safeId}.overlay.txt`);
}

export function writeLeadOverlayContextFile({ stateDir, leadId, contextText, accessPath = (p) => p }) {
  const filePath = overlayContextFilePath(stateDir, leadId);
  if (!filePath) return null;
  const text = trimText(contextText, MAX_PROMPT_BYTES);
  if (!text) return null;
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  replacePrivateFile(filePath, `${text}\n`, accessPath);
  return filePath;
}

function sanitizeOverlayEnv(rawEnv) {
  const out = {};
  if (!rawEnv || typeof rawEnv !== 'object' || Array.isArray(rawEnv)) return out;
  for (const [key, val] of Object.entries(rawEnv)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (PROTECTED_ENV_KEYS.has(key)) continue;
    if (val === undefined || val === null) continue;
    out[key] = String(val);
  }
  return out;
}

/**
 * Synchronous pre-spawn preparation for a lead turn.
 * Fast (~0ms when absent, <1ms when cached) so it never blocks the event loop before `createCliDriver`.
 */
export function prepareRuntimeOverlayStatic({
  stateDir = null,
  explicitPath = undefined,
  env = process.env,
  context = {},
  baseHooks = null,
  nodePath = process.execPath,
  compactHookPath = FLEET_COMPACT_HOOK,
  accessPath = (p) => p,
  off = null,
  extraBeforeTurn = [],
} = {}) {
  const loaded = withRuntimeBuilder(loadRuntimeOverlayConfig({ stateDir, explicitPath, env }), {
    off,
    extraBeforeTurn,
    stateDir,
    applies: (config) => matchesScope({ ...config, skipIsolatedKnowledge: false }, context)
      && !(config.skipIsolatedKnowledge === true && context?.isolatedKnowledge),
  });
  if (!loaded) {
    return {
      active: false,
      hooks: baseHooks || null,
      env: {},
      staticPromptPrefix: '',
      staticPromptSuffix: '',
      overlayContextFile: null,
      beforeTurn: [],
      reinjectOnCompact: false,
      configPath: null,
      baseDir: null,
      name: null,
    };
  }
  const { config, configPath, baseDir } = loaded;
  const topScopeAllowed = matchesScope({ ...config, skipIsolatedKnowledge: false }, context);
  const topStaticAllowed = topScopeAllowed && (config.skipIsolatedKnowledge === false || !context?.isolatedKnowledge);
  if (!topScopeAllowed || (config.skipIsolatedKnowledge === true && context?.isolatedKnowledge)) {
    return {
      active: false,
      hooks: baseHooks || null,
      env: {},
      staticPromptPrefix: '',
      staticPromptSuffix: '',
      overlayContextFile: null,
      beforeTurn: [],
      reinjectOnCompact: false,
      configPath,
      baseDir,
      name: typeof config.name === 'string' ? config.name : null,
    };
  }

  const staticParts = topStaticAllowed
    ? [
      trimText(config.promptPrefix || ''),
      readOptionalFile(baseDir, config.promptFile || ''),
    ].filter(Boolean)
    : [];
  const staticPromptPrefix = staticParts.join('\n\n');
  const staticPromptSuffix = topStaticAllowed ? trimText(config.promptSuffix || '') : '';
  const staticCompactContext = topStaticAllowed ? trimText(config.compactContext || '') : '';
  const beforeTurn = Array.isArray(config.beforeTurn)
    ? config.beforeTurn.filter((entry) => entry && typeof entry === 'object'
      && ((Array.isArray(entry.command) && entry.command.length > 0) || typeof entry.text === 'string') && matchesScope(entry, context))
    : [];
  const isRemote = Boolean(context?.isRemote);
  // Hub-local provider hooks and local context file paths only exist on the hub OS;
  // never pass them to a remote SSH or Connect workstation (which may even be a different OS).
  const normProvider = normalizeOverlayProvider(context?.provider);
  const providerClaudeHooks = !isRemote && topStaticAllowed && normProvider === 'claude' && config.hooks?.claude && typeof config.hooks.claude === 'object'
    ? config.hooks.claude
    : null;
  const rawAgyHooks = config.hooks?.antigravity || config.hooks?.agy || config.hooks?.gemini || null;
  const providerAgyHooks = !isRemote && topStaticAllowed && normProvider === 'antigravity' && rawAgyHooks && typeof rawAgyHooks === 'object'
    ? rawAgyHooks
    : null;
  const overlayEnv = !isRemote && topStaticAllowed ? sanitizeOverlayEnv(config.env) : {};

  if (!staticPromptPrefix && !staticPromptSuffix && !staticCompactContext && beforeTurn.length === 0 && !providerClaudeHooks && !providerAgyHooks && Object.keys(overlayEnv).length === 0) {
    return {
      active: false,
      hooks: baseHooks || null,
      env: {},
      staticPromptPrefix: '',
      staticPromptSuffix: '',
      overlayContextFile: null,
      beforeTurn: [],
      reinjectOnCompact: false,
      configPath,
      baseDir,
      name: typeof config.name === 'string' ? config.name : null,
    };
  }

  const reinjectOnCompact = !isRemote && config.reinjectOnCompact !== false
    && Boolean(staticPromptPrefix || staticPromptSuffix || beforeTurn.length > 0 || staticCompactContext);
  const overlayContextFile = reinjectOnCompact && stateDir && context?.leadId
    ? overlayContextFilePath(stateDir, context.leadId)
    : null;

  if (overlayContextFile && (staticPromptPrefix || staticCompactContext)) {
    try {
      writeLeadOverlayContextFile({
        stateDir,
        leadId: context.leadId,
        contextText: staticCompactContext || staticPromptPrefix,
        accessPath,
      });
    } catch { /* best-effort */ }
  }

  if (overlayContextFile) overlayEnv.TEHARNESS_OVERLAY_CONTEXT_FILE = overlayContextFile;
  if (!isRemote && config.name) overlayEnv.TEHARNESS_RUNTIME_OVERLAY_NAME = String(config.name);

  let mergedHooks = baseHooks || null;
  if (!isRemote && normProvider === 'claude') {
    mergedHooks = mergeHooksObjects(mergedHooks, providerClaudeHooks);
    if (overlayContextFile && compactHookPath && fs.existsSync(compactHookPath)) {
      const hasCompactHook = Boolean(mergedHooks?.SessionStart?.some((group) =>
        group?.matcher === 'compact' && Array.isArray(group?.hooks)
        && group.hooks.some((h) => {
          const cmd = String(h?.command || '');
          return cmd.includes(path.basename(compactHookPath)) || cmd.includes('owner-compact-hook.mjs');
        })));
      if (!hasCompactHook) {
        const entry = buildCompactHookEntry({ nodePath, compactHookPath });
        if (entry) mergedHooks = mergeHooksObjects(mergedHooks, { SessionStart: [entry] });
      }
    }
  } else if (!isRemote && normProvider === 'antigravity' && providerAgyHooks) {
    mergedHooks = mergeHooksObjects(mergedHooks, providerAgyHooks);
  }

  return {
    active: true,
    name: typeof config.name === 'string' ? config.name : (configPath ? path.basename(configPath) : null),
    configPath,
    baseDir,
    hooks: mergedHooks,
    env: overlayEnv,
    staticPromptPrefix,
    staticPromptSuffix,
    staticCompactContext,
    overlayContextFile,
    beforeTurn,
    reinjectOnCompact,
  };
}

export function runOverlayCommand(command, stdinObj, { cwd, timeoutMs, env }) {
  return new Promise((resolve) => {
    const [bin, ...args] = command.map((item) => String(item));
    let settled = false;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let stdoutBytes = 0;

    let child;
    try {
      child = spawnLocalCommand(bin, args, {
        cwd: cwd && fs.existsSync(cwd) ? cwd : undefined,
        env,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        spawnImpl: spawn,
      });
    } catch (err) {
      resolve({ ok: false, error: String(err?.message || err), stdout: '', stderr: '' });
      return;
    }

    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 300).unref();
      done({ ok: false, error: `timed out after ${timeoutMs}ms`, stdout, stderr, timedOut: true });
    }, timeoutMs);
    timer.unref();

    child.stdout.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (stdoutBytes >= MAX_STDOUT_BYTES) return;
      const slice = stdoutBytes + buf.length > MAX_STDOUT_BYTES ? buf.subarray(0, MAX_STDOUT_BYTES - stdoutBytes) : buf;
      stdoutBytes += slice.length;
      stdout += slice.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 4096) stderr += String(chunk);
    });
    child.once('error', (err) => done({ ok: false, error: String(err?.message || err), stdout, stderr }));
    // A child that exits before reading its input makes this write fail asynchronously (EPIPE);
    // without a listener that error would crash the hub. The close/error handlers report the outcome.
    child.stdin?.on('error', () => {});
    child.once('close', (code) => {
      if (timedOut) return;
      done({
        ok: code === 0,
        code,
        error: code === 0 ? null : (stderr.trim().slice(0, 300) || `exit code ${code}`),
        stdout,
        stderr,
      });
    });

    try {
      child.stdin.end(`${JSON.stringify(stdinObj)}\n`);
    } catch { /* ignore */ }
  });
}

function parseCommandOutput(stdout) {
  const raw = String(stdout || '').trim();
  if (!raw) return { promptPrefix: '', promptSuffix: '', compactContext: '' };
  if (raw.startsWith('{') && raw.endsWith('}')) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return {
          promptPrefix: trimText(parsed.promptPrefix || parsed.hookSpecificOutput?.additionalContext || parsed.additionalContext || ''),
          promptSuffix: trimText(parsed.promptSuffix || ''),
          compactContext: trimText(parsed.compactContext || ''),
        };
      }
    } catch { /* treat as plain text below */ }
  }
  return { promptPrefix: trimText(raw), promptSuffix: '', compactContext: '' };
}

const OVERLAY_DEFAULT_TTL_MS = 3_000;
const OVERLAY_MAX_TTL_MS = 30_000;
const OVERLAY_DEFAULT_MAX_CONCURRENCY = 2;
const OVERLAY_MAX_CACHE_ENTRIES = 64;

const overlayInFlight = new Map();
const overlayTtlCache = new Map();
const overlayLastGoodMemory = new Map();
const overlaySemaphores = new Map();

export function resetRuntimeOverlayCaches() {
  overlayInFlight.clear();
  overlayTtlCache.clear();
  overlayLastGoodMemory.clear();
  overlaySemaphores.clear();
}

function getCommandSemaphore(cmdKey, maxConcurrency) {
  let sem = overlaySemaphores.get(cmdKey);
  if (!sem || sem.limit !== maxConcurrency) {
    sem = { limit: maxConcurrency, active: 0, queue: [] };
    overlaySemaphores.set(cmdKey, sem);
  }
  return sem;
}

function acquireSemaphoreSlot(sem, waitBudgetMs) {
  if (sem.active < sem.limit) {
    sem.active += 1;
    return Promise.resolve({ acquired: true, release: () => releaseSemaphoreSlot(sem) });
  }
  return new Promise((resolve) => {
    let settled = false;
    const waiter = {
      grant() {
        if (settled) return false;
        settled = true;
        clearTimeout(timer);
        sem.active += 1;
        resolve({ acquired: true, release: () => releaseSemaphoreSlot(sem) });
        return true;
      },
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const idx = sem.queue.indexOf(waiter);
      if (idx >= 0) sem.queue.splice(idx, 1);
      resolve({ acquired: false, release: () => {} });
    }, waitBudgetMs);
    timer.unref?.();
    sem.queue.push(waiter);
  });
}

function releaseSemaphoreSlot(sem) {
  sem.active = Math.max(0, sem.active - 1);
  while (sem.active < sem.limit && sem.queue.length > 0) {
    const next = sem.queue.shift();
    if (next && next.grant()) break;
  }
}

function overlayCoalesceKey(entry, id, payload, cwd) {
  const cmdKey = JSON.stringify(entry.command || []);
  const sharedMode = entry.coalesce === 'shared' || (payload.isRecovery && !payload.promptText);
  if (sharedMode) {
    return JSON.stringify(['shared', cmdKey, id, cwd || '', payload.workspaceId || '', Boolean(payload.isolatedKnowledge)]);
  }
  const promptHash = crypto.createHash('sha256').update(String(payload.promptText || '')).digest('hex').slice(0, 16);
  return JSON.stringify([
    'exact',
    cmdKey,
    id,
    cwd || '',
    payload.leadId || '',
    payload.workspaceId || '',
    Boolean(payload.isolatedKnowledge),
    payload.provider || '',
    Boolean(payload.isRemote),
    payload.computerId || '',
    promptHash,
  ]);
}

function storeOverlayTtlCache(key, res) {
  if (overlayTtlCache.size >= OVERLAY_MAX_CACHE_ENTRIES) {
    const oldest = overlayTtlCache.keys().next().value;
    if (oldest !== undefined) overlayTtlCache.delete(oldest);
  }
  overlayTtlCache.set(key, { savedAt: Date.now(), res });
}

async function runCoalescedOverlayEntry(entry, id, payload, { cwd, timeoutMs, env }) {
  const canCoalesce = entry.coalesce !== false;
  const rawTtl = entry.ttlMs;
  const ttlMs = rawTtl === 0
    ? 0
    : Math.min(OVERLAY_MAX_TTL_MS, Math.max(0, Number.isFinite(Number(rawTtl)) ? Number(rawTtl) : OVERLAY_DEFAULT_TTL_MS));
  const maxConc = Math.max(1, Math.min(8, Number.isInteger(entry.maxConcurrency) ? entry.maxConcurrency : OVERLAY_DEFAULT_MAX_CONCURRENCY));
  const key = canCoalesce ? overlayCoalesceKey(entry, id, payload, cwd) : null;

  if (key && ttlMs > 0) {
    const cached = overlayTtlCache.get(key);
    if (cached && (Date.now() - cached.savedAt) < ttlMs) {
      return cached.res;
    }
  }
  if (key && overlayInFlight.has(key)) {
    return overlayInFlight.get(key);
  }

  const cmdKey = JSON.stringify(entry.command || []);
  const sem = getCommandSemaphore(cmdKey, maxConc);
  const waitBudgetMs = Math.max(timeoutMs * 2, 6_000);
  const promise = (async () => {
    const slot = await acquireSemaphoreSlot(sem, waitBudgetMs);
    if (!slot.acquired) {
      return { ok: false, error: `timed out waiting for overlay slot after ${waitBudgetMs}ms`, stdout: '', stderr: '', timedOut: true };
    }
    try {
      const res = await runOverlayCommand(entry.command, payload, { cwd, timeoutMs, env });
      if (key && ttlMs > 0 && res.ok) {
        storeOverlayTtlCache(key, res);
      }
      return res;
    } finally {
      slot.release();
    }
  })();

  if (key) {
    overlayInFlight.set(key, promise);
    promise.finally(() => {
      if (overlayInFlight.get(key) === promise) overlayInFlight.delete(key);
    });
  }
  return promise;
}

function resolveCachePath(baseDir, rawCacheFile) {
  if (typeof rawCacheFile !== 'string' || !rawCacheFile.trim()) return null;
  return path.isAbsolute(rawCacheFile) ? rawCacheFile : path.resolve(baseDir, rawCacheFile);
}

/**
 * Asynchronous per-turn overlay resolution.
 * Runs in parallel with `driver.startThread()` so fast hooks add near-zero wall-clock latency.
 */
export async function resolveRuntimeOverlayTurnAsync(prepared, turnContext = {}, { stateDir = null, accessPath = (p) => p, env = process.env } = {}) {
  if (!prepared?.active) {
    return { promptPrefix: '', promptSuffix: '', dynamicPromptPrefix: '', dynamicPromptSuffix: '', compactContext: '', errors: [] };
  }
  const prefixes = [];
  const suffixes = [];
  const dynamicPrefixes = [];
  const dynamicSuffixes = [];
  const compacts = [];
  const errors = [];

  if (prepared.staticPromptPrefix) prefixes.push(prepared.staticPromptPrefix);
  if (prepared.staticPromptSuffix) suffixes.push(prepared.staticPromptSuffix);
  if (prepared.staticCompactContext) compacts.push(prepared.staticCompactContext);

  const cmdEnv = { ...env, ...prepared.env };
  const payload = {
    event: 'beforeTurn',
    leadId: turnContext.leadId || null,
    leadName: turnContext.leadName || null,
    workspaceId: turnContext.workspaceId || null,
    workspaceName: turnContext.workspaceName || null,
    cwd: turnContext.cwd || null,
    provider: turnContext.provider || null,
    model: turnContext.model || null,
    mode: turnContext.mode || 'ACT',
    effort: turnContext.effort || null,
    parallelism: turnContext.parallelism || null,
    isolatedKnowledge: Boolean(turnContext.isolatedKnowledge),
    isFirstTurn: Boolean(turnContext.isFirstTurn),
    isRecovery: Boolean(turnContext.isRecovery),
    isRemote: Boolean(turnContext.isRemote),
    spilled: Boolean(turnContext.spilled),
    computerId: turnContext.computerId || null,
    computerName: turnContext.computerName || null,
    promptText: typeof turnContext.promptText === 'string' ? turnContext.promptText.slice(0, 16384) : '',
    stateDir: stateDir || null,
    hubUrl: turnContext.hubUrl || null,
  };

  for (const entry of prepared.beforeTurn || []) {
    if (typeof entry.text === 'string') {
      if (entry.text.trim()) {
        const t = trimText(entry.text);
        prefixes.push(t);
        dynamicPrefixes.push(t);
      }
      continue;
    }
    const id = String(entry.id || path.basename(String(entry.command[0] || 'hook')));
    const timeoutMs = Math.min(MAX_CMD_TIMEOUT_MS, Math.max(MIN_CMD_TIMEOUT_MS, Number(entry.timeoutMs) || DEFAULT_CMD_TIMEOUT_MS));
    const cachePath = resolveCachePath(prepared.baseDir, entry.cacheFile);
    const res = await runCoalescedOverlayEntry(entry, id, payload, {
      cwd: turnContext.cwd,
      timeoutMs,
      env: cmdEnv,
    });
    if (res.ok) {
      const parsed = parseCommandOutput(res.stdout);
      if (parsed.promptPrefix) {
        prefixes.push(parsed.promptPrefix);
        dynamicPrefixes.push(parsed.promptPrefix);
      }
      if (parsed.promptSuffix) {
        suffixes.push(parsed.promptSuffix);
        dynamicSuffixes.push(parsed.promptSuffix);
      }
      if (parsed.compactContext) compacts.push(parsed.compactContext);
      if (cachePath && (parsed.promptPrefix || parsed.promptSuffix || parsed.compactContext)) {
        const savedAt = Date.now();
        overlayLastGoodMemory.set(cachePath, { savedAt, payload: parsed });
        try {
          fs.mkdirSync(path.dirname(cachePath), { recursive: true, mode: 0o700 });
          replacePrivateFile(cachePath, `${JSON.stringify({ savedAt, payload: parsed })}\n`, accessPath);
        } catch { /* best-effort */ }
      }
      continue;
    }

    errors.push({ id, error: res.error || 'failed' });
    logOverlayError(stateDir, { phase: 'beforeTurn', id, leadId: payload.leadId, provider: payload.provider, error: res.error || 'failed' });
    if (cachePath) {
      try {
        let cached = null;
        try {
          cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
        } catch {
          cached = overlayLastGoodMemory.get(cachePath) || null;
        }
        const cachedPayload = cached?.payload;
        if (cachedPayload && typeof cachedPayload === 'object') {
          const ageMs = typeof cached.savedAt === 'number' ? Math.max(0, Date.now() - cached.savedAt) : null;
          const staleHeader = entry.staleWarning !== false
            ? `[Runtime overlay "${id}" used last-good cached context${ageMs !== null ? ` (${formatAge(ageMs)} old)` : ''}: ${res.error}]`
            : '';
          if (cachedPayload.promptPrefix) {
            const stalePrefix = staleHeader ? `${staleHeader}\n${cachedPayload.promptPrefix}` : cachedPayload.promptPrefix;
            prefixes.push(stalePrefix);
            dynamicPrefixes.push(stalePrefix);
          } else if (staleHeader) {
            prefixes.push(staleHeader);
            dynamicPrefixes.push(staleHeader);
          }
          if (cachedPayload.promptSuffix) {
            suffixes.push(cachedPayload.promptSuffix);
            dynamicSuffixes.push(cachedPayload.promptSuffix);
          }
          if (cachedPayload.compactContext) compacts.push(cachedPayload.compactContext);
        }
      } catch { /* no usable cache */ }
    }
  }

  const promptPrefix = trimText(prefixes.join('\n\n'), MAX_PROMPT_BYTES);
  const promptSuffix = trimText(suffixes.join('\n\n'), MAX_PROMPT_BYTES);
  const dynamicPromptPrefix = trimText(dynamicPrefixes.join('\n\n'), MAX_PROMPT_BYTES);
  const dynamicPromptSuffix = trimText(dynamicSuffixes.join('\n\n'), MAX_PROMPT_BYTES);
  const compactContext = trimText(compacts.join('\n\n') || promptPrefix, MAX_PROMPT_BYTES);

  if (!turnContext.isRemote && prepared.reinjectOnCompact && compactContext && stateDir && turnContext.leadId) {
    try {
      writeLeadOverlayContextFile({ stateDir, leadId: turnContext.leadId, contextText: compactContext, accessPath });
    } catch { /* best-effort */ }
  }

  return { promptPrefix, promptSuffix, dynamicPromptPrefix, dynamicPromptSuffix, compactContext, errors };
}

export function applyOverlayToPrompt(prompt, overlayTurn) {
  if (!overlayTurn) return prompt;
  const parts = [];
  if (overlayTurn.promptPrefix) parts.push(overlayTurn.promptPrefix);
  parts.push(prompt);
  if (overlayTurn.promptSuffix) parts.push(overlayTurn.promptSuffix);
  return parts.join('\n\n');
}
