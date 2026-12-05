/**
 * telogins-local.mjs — Local-only BYO-Subscriptions + BYOK-API router for TEHarness.
 *
 * Security & privacy invariants:
 *   - Strictly local: detects installed user CLIs via PATH only; NEVER reads vendor OAuth
 *     tokens, browser cookies, or private auth files, and NEVER pools credentials server-side.
 *   - Persists configuration in `state/telogins-local.json` with strict `0600` file permissions.
 *   - Masks `TECI_API_KEY` and any per-account BYOK API key on every read/state snapshot.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { parseLocalJson, readPrivateFile, replacePrivateFile } from './local-json.mjs';
import os from 'node:os';
import { requiresTeciApiKey, TECI_API_SIGNUP_URL } from './api-client.mjs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { MACOS_FALLBACK_CLI_BINS, resolveLocalCommand, resolveLocalCommandAsync } from './local-command.mjs';
import { UNKNOWN_RESET_PROBE_MS } from './subscription-continuation.mjs';

export const DEFAULT_TECI_API_URL = 'https://toolsenabled.ai/api/v1/teci';

export const CLI_CATALOG = {
  antigravity: {
    provider: 'antigravity',
    short: 'AGY',
    bin: 'agy',
    label: 'Antigravity (agy)',
    protocol: 'agy acp / -p',
    doctorModel: 'gemini-4-neon-xhigh',
    doctorEffort: null,
    defaultQuotaPct: 76,
    note: 'Local user CLI via native ACP & headless subagent (no token reads)',
  },
  codex: {
    provider: 'codex',
    short: 'CDX',
    bin: 'codex',
    label: 'Codex CLI (codex)',
    protocol: 'codex app-server',
    doctorModel: 'gpt-6.2-sol',
    doctorEffort: 'xhigh',
    defaultQuotaPct: 68,
    note: 'Local user subscription CLI — direct lead & frontier escalation',
  },
  grok: {
    provider: 'grok',
    short: 'GRK',
    bin: 'grok',
    label: 'Grok CLI (grok)',
    protocol: 'grok-cli',
    doctorModel: 'grok-4.7',
    doctorEffort: 'xhigh',
    defaultQuotaPct: 89,
    note: 'Local user subscription CLI — fast parallel sweeps',
  },
  gemini: {
    provider: 'gemini', short: 'GEM', bin: 'gemini', label: 'Gemini CLI (gemini)', protocol: 'gemini-cli',
    doctorModel: 'gemini-4-neon-xhigh', doctorEffort: null, defaultQuotaPct: 100,
    note: 'Local user subscription CLI in an isolated profile',
  },
  claude: {
    provider: 'claude',
    short: 'CLD',
    bin: 'claude',
    label: 'Claude Code (claude)',
    protocol: 'claude-code-cli',
    doctorModel: 'claude-opus-5-5',
    doctorEffort: 'xhigh',
    defaultQuotaPct: 54,
    note: 'Local user CLI session — deep architectural reasoning',
  },
};

const VALID_PROVIDERS = new Set(['antigravity', 'codex', 'grok', 'claude', 'gemini', 'teci', 'ollama', 'byok', 'custom']);
const PLAN_TYPES = new Set(['free', 'plus', 'pro', 'team', 'max']);
const ROLE_GRANTS = new Set(['both', 'lead', 'worker', 'none']);
const profileSlug = value => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);

function accountPolicyFields(a = {}) {
  const quota = a.quotaWindows && typeof a.quotaWindows === 'object' ? a.quotaWindows : {};
  const pct = value => Number.isFinite(Number(value)) ? Math.max(0, Math.min(100, Number(value))) : 0;
  const grants = a.modelGrants && typeof a.modelGrants === 'object' && !Array.isArray(a.modelGrants)
    ? Object.fromEntries(Object.entries(a.modelGrants).filter(([model, role]) => model && ROLE_GRANTS.has(role)).slice(0, 100)) : {};
  return { planType: PLAN_TYPES.has(a.planType) ? a.planType : 'free', roleGrant: ROLE_GRANTS.has(a.roleGrant) ? a.roleGrant : 'both',
    modelGrants: grants, lastResort: a.lastResort === true, creditsAllowed: a.creditsAllowed === true,
    creditBalanceRemaining: Number.isFinite(Number(a.creditBalanceRemaining)) ? Math.max(0, Number(a.creditBalanceRemaining)) : 0,
    quotaWindows: { fiveHourPct: pct(quota.fiveHourPct), sevenDayPct: pct(quota.sevenDayPct),
      resetAt: typeof quota.resetAt === 'string' && Number.isFinite(Date.parse(quota.resetAt)) ? quota.resetAt : null } };
}

export const EXTRA_CLI_CATALOG = Object.freeze([
  {
    id: 'aider',
    bin: 'aider',
    label: 'Aider',
    argsTemplate: ['--yes-always', '--message', '{prompt}'],
    defaultModel: 'aider-default',
    note: 'Open-source terminal AI pair programmer',
  },
  {
    id: 'opencode',
    bin: 'opencode',
    label: 'OpenCode',
    argsTemplate: ['run', '{prompt}'],
    defaultModel: 'opencode-default',
    note: 'Open-source terminal coding agent CLI',
  },
  {
    id: 'gemini',
    bin: 'gemini',
    label: 'Gemini CLI',
    argsTemplate: ['-p', '{prompt}'],
    defaultModel: 'gemini-4-hydrogen',
    note: 'Google Gemini command-line agent',
  },
  {
    id: 'goose',
    bin: 'goose',
    label: 'Goose',
    argsTemplate: ['run', '--text', '{prompt}'],
    defaultModel: 'goose-default',
    note: 'Open-source Goose developer agent CLI',
  },
  {
    id: 'cline',
    bin: 'cline',
    label: 'Cline CLI',
    argsTemplate: ['{prompt}'],
    defaultModel: 'cline-default',
    note: 'Cline autonomous coding CLI',
  },
  {
    id: 'copilot',
    bin: 'copilot',
    label: 'GitHub Copilot CLI',
    argsTemplate: ['-p', '{prompt}'],
    defaultModel: 'copilot-default',
    note: 'GitHub Copilot terminal CLI',
  },
]);

export const SHELL_METACHAR_RE = /[;|&$`<>\r\n\0]/;
const VALID_ENV_VAR_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export function isSafeCliCommand(command) {
  if (typeof command !== 'string') return false;
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > 256) return false;
  if (SHELL_METACHAR_RE.test(trimmed)) return false;
  if (/\s/.test(trimmed) && !path.isAbsolute(trimmed)) return false;
  return true;
}

export function parseArgsTemplate(raw) {
  if (raw === undefined || raw === null) return ['{prompt}'];
  if (Array.isArray(raw)) {
    const out = [];
    for (const item of raw) {
      if (typeof item !== 'string') continue;
      if (/\0/.test(item)) return null;
      out.push(item.slice(0, 1024));
      if (out.length >= 32) break;
    }
    return out;
  }
  if (typeof raw !== 'string') return null;
  if (/\0/.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed) return ['{prompt}'];
  const tokens = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && i + 1 < trimmed.length) {
        i += 1;
        cur += trimmed[i];
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur.slice(0, 1024));
        cur = '';
        if (tokens.length >= 32) break;
      }
    } else {
      cur += ch;
    }
  }
  if (cur.length > 0 && tokens.length < 32) tokens.push(cur.slice(0, 1024));
  return tokens.length > 0 ? tokens : ['{prompt}'];
}

function nowIso() {
  return new Date().toISOString();
}

function cleanProfileDir(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value || value.length > 400 || /[\r\n\0]/.test(value) || !path.isAbsolute(value)) return null;
  return path.resolve(value);
}

// A profile folder on another computer cannot be checked from here: it must be an absolute path
// or start with "~/" (the other computer's home), and it is used exactly as written there.
function cleanRemoteProfileDir(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value || value.length > 400 || /[\r\n\0]/.test(value)) return null;
  if (!(value.startsWith('/') || value.startsWith('~/'))) return null;
  return value;
}

// Subscriptions are per computer. "local" is the computer TEHarness runs on.
function cleanComputerId(raw) {
  return typeof raw === 'string' && /^[a-z0-9][a-z0-9-]{0,39}$/.test(raw) ? raw : 'local';
}

function isUsableProfileDir(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function sanitizeDisplayPath(filePath) {
  if (!filePath || typeof filePath !== 'string') return null;
  const home = os.homedir();
  if (home && filePath.startsWith(home)) {
    const rel = filePath.slice(home.length);
    return `~${rel.startsWith('/') || rel.startsWith('\\') ? rel : `/${rel}`}`;
  }
  return filePath;
}

export function maskSecret(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 8) return '••••••••';
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

const CLI_PATH_CACHE_TTL_MS = 15_000;
const CLI_PATH_CACHE_MAX_ENTRIES = 256;
const DEFAULT_CLI_REFRESH_TIMEOUT_MS = 1500;
const cliPathCache = new Map();

const MACOS_FALLBACK_CLI_SET = new Set(MACOS_FALLBACK_CLI_BINS);

function getEnvPathValue(env = process.env, platform = process.platform) {
  if (!env || typeof env !== 'object') return '';
  if (platform === 'win32') {
    const key = Object.keys(env).find((k) => k.toLowerCase() === 'path');
    return key ? String(env[key] || '') : '';
  }
  return String(env.PATH || '');
}

function cliCacheKey(binName, pathEnv, { platform = process.platform, homeEnv = '', systemApplicationsDir, applicationsDirs, systemBinDirs } = {}) {
  if (platform === 'darwin' && MACOS_FALLBACK_CLI_SET.has(binName)) {
    const appScope = Array.isArray(applicationsDirs)
      ? applicationsDirs.join(',')
      : (systemApplicationsDir !== undefined ? String(systemApplicationsDir ?? '') : '/Applications');
    const binScope = Array.isArray(systemBinDirs) ? systemBinDirs.join(',') : 'default';
    return `${platform}\0${pathEnv}\0${binName}\0${homeEnv || ''}\0${appScope}\0${binScope}`;
  }
  return `${platform}\0${pathEnv}\0${binName}`;
}

function setCliCacheEntry(key, value, ttlMs = CLI_PATH_CACHE_TTL_MS, nowMs = Date.now()) {
  if (ttlMs <= 0) return;
  if (cliPathCache.has(key)) {
    cliPathCache.delete(key);
  } else if (cliPathCache.size >= CLI_PATH_CACHE_MAX_ENTRIES) {
    const oldestKey = cliPathCache.keys().next().value;
    if (oldestKey !== undefined) cliPathCache.delete(oldestKey);
  }
  cliPathCache.set(key, {
    value: { bin: value.bin, installed: Boolean(value.installed), location: value.location || null },
    expiresAt: nowMs + ttlMs,
  });
}

export function invalidateCliPathCache() {
  cliPathCache.clear();
}

export function getCliPathCacheStats() {
  return {
    size: cliPathCache.size,
    maxEntries: CLI_PATH_CACHE_MAX_ENTRIES,
    ttlMs: CLI_PATH_CACHE_TTL_MS,
  };
}

function withProbeTimeout(promise, ms) {
  const limit = Math.max(1, Number(ms) || DEFAULT_CLI_REFRESH_TIMEOUT_MS);
  let timer = null;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(outcome);
    };
    timer = setTimeout(() => finish({ timedOut: true, value: null, error: null }), limit);
    timer.unref?.();
    Promise.resolve(promise).then(
      (value) => finish({ timedOut: false, value, error: null }),
      (error) => finish({ timedOut: false, value: null, error })
    );
  });
}

function parsePathDirs(pathEnv, platform = process.platform) {
  const windows = platform === 'win32';
  const delim = windows ? ';' : ':';
  const seen = new Set();
  const dirs = [];
  for (const raw of String(pathEnv || '').split(delim)) {
    const dir = windows ? raw.replace(/^"(.*)"$/, '$1') : raw;
    if (!dir || (windows && !path.isAbsolute(dir)) || seen.has(dir)) continue;
    seen.add(dir);
    dirs.push(dir);
  }
  return dirs;
}

export function detectCliOnPath(binName, options = {}) {
  if (typeof binName !== 'string' || !binName) {
    return { bin: binName, installed: false, location: null };
  }
  const env = options?.env && typeof options.env === 'object' ? options.env : process.env;
  const platform = options?.platform || process.platform;
  const lookupOpts = {
    platform,
    systemApplicationsDir: options?.systemApplicationsDir,
    applicationsDirs: options?.applicationsDirs,
    systemBinDirs: options?.systemBinDirs,
  };
  const ttlMs = typeof options?.ttlMs === 'number' ? options.ttlMs : CLI_PATH_CACHE_TTL_MS;
  const nowMs = typeof options?.nowMs === 'number' ? options.nowMs : Date.now();
  const bypassCache = Boolean(options?.bypassCache);
  const pathEnv = getEnvPathValue(env, platform);
  const homeEnv = typeof env?.HOME === 'string' ? env.HOME : '';
  const key = cliCacheKey(binName, pathEnv, { ...lookupOpts, homeEnv });

  if (!bypassCache) {
    const cached = cliPathCache.get(key);
    if (cached && (options?.cacheOnly || cached.expiresAt > nowMs)) {
      return { ...cached.value };
    }
    if (cached) cliPathCache.delete(key);
  }

  if (options?.cacheOnly) return { bin: binName, installed: false, location: null };
  const result = resolveLocalCommand(binName, env, lookupOpts);
  const entry = {
    bin: binName,
    installed: Boolean(result),
    location: result ? sanitizeDisplayPath(result.prefix[0] || result.executable) : null,
  };
  setCliCacheEntry(key, entry, ttlMs, nowMs);
  return { ...entry };
}

export function detectAllLocalClis(options) {
  const out = {};
  for (const [provider, meta] of Object.entries(CLI_CATALOG)) {
    out[provider] = detectCliOnPath(meta.bin, options);
  }
  return out;
}

export const detectLocalClis = detectAllLocalClis;

export function detectExtraLocalClis(options) {
  return EXTRA_CLI_CATALOG.map((meta) => {
    const det = detectCliOnPath(meta.bin, options);
    return {
      id: meta.id,
      bin: meta.bin,
      label: meta.label,
      installed: Boolean(det.installed),
      location: det.location,
      argsTemplate: [...meta.argsTemplate],
      defaultModel: meta.defaultModel,
      note: meta.note,
    };
  });
}

export async function refreshCliPathCacheAsync({
  pathEnv,
  env,
  platform = process.platform,
  systemApplicationsDir,
  applicationsDirs,
  systemBinDirs,
  bins,
  timeoutMs = DEFAULT_CLI_REFRESH_TIMEOUT_MS,
  ttlMs = CLI_PATH_CACHE_TTL_MS,
  statImpl = fsp.stat,
  lstatImpl = fsp.lstat,
  realpathImpl = fsp.realpath,
  accessImpl = fsp.access,
  readFileImpl = fsp.readFile,
} = {}) {
  const started = Date.now();
  const hasExplicitEnv = Boolean(env && typeof env === 'object');
  const baseEnv = hasExplicitEnv ? env : (pathEnv !== undefined ? { PATH: String(pathEnv || '') } : process.env);
  const effectivePathEnv = pathEnv !== undefined ? String(pathEnv || '') : getEnvPathValue(baseEnv, platform);
  const homeEnv = typeof baseEnv?.HOME === 'string' ? baseEnv.HOME : '';
  const targetBins = Array.isArray(bins) && bins.length > 0
    ? [...new Set(bins.filter((b) => typeof b === 'string' && b.trim()))]
    : [
        ...Object.values(CLI_CATALOG).map((m) => m.bin),
        ...EXTRA_CLI_CATALOG.map((m) => m.bin),
      ];

  const rawDirs = parsePathDirs(effectivePathEnv, platform);
  const stalledDirs = new Set();

  // Probe each unique PATH directory once asynchronously with bounded timeout so a stalled
  // FUSE/NFS/SSHFS/WSL mount is skipped cleanly without blocking the Node event loop.
  const dirChecks = await Promise.all(rawDirs.map(async (dir) => {
    const probe = await withProbeTimeout(statImpl(dir), timeoutMs);
    if (probe.timedOut) {
      stalledDirs.add(dir);
      return null;
    }
    if (probe.error || !probe.value?.isDirectory?.()) return null;
    return dir;
  }));
  const liveDirs = dirChecks.filter(Boolean);

  const launches = new Map();
  const pathDelim = platform === 'win32' ? ';' : ':';
  const safeEnv = { PATH: liveDirs.join(pathDelim), ...(homeEnv ? { HOME: homeEnv } : {}) };
  const operations = { stat: statImpl, lstat: lstatImpl, realpath: realpathImpl, access: accessImpl, readFile: readFileImpl };
  async function read(operation, name, arg) {
    const dir = path.dirname(name);
    if (stalledDirs.has(dir)) throw Object.assign(new Error('Unavailable PATH directory'), { code: 'ENOENT' });
    const call = arg !== undefined ? operations[operation](name, arg) : operations[operation](name);
    const probe = await withProbeTimeout(call, timeoutMs);
    if (probe.timedOut) {
      stalledDirs.add(dir);
      throw Object.assign(new Error('Path probe timed out'), { code: 'ENOENT' });
    }
    if (probe.error) {
      if (operation === 'stat' || operation === 'lstat') return undefined;
      throw Object.assign(new Error('Unreadable command candidate'), { code: 'EACCES' });
    }
    return probe.value;
  }

  const lookupOpts = { platform, systemApplicationsDir, applicationsDirs, systemBinDirs };
  async function probeSingleBin(binName) {
    const launch = await resolveLocalCommandAsync(binName, safeEnv, read, lookupOpts);
    if (launch) launches.set(binName, launch);
    const entry = {
      bin: binName, installed: Boolean(launch),
      location: launch ? sanitizeDisplayPath(launch.prefix[0] || launch.executable) : null,
    };
    setCliCacheEntry(
      cliCacheKey(binName, effectivePathEnv, { ...lookupOpts, homeEnv }),
      entry,
      ttlMs,
      Date.now(),
    );
    return entry;
  }

  const entries = await Promise.all(targetBins.map(probeSingleBin));
  const results = {};
  for (const entry of entries) {
    results[entry.bin] = entry;
  }
  return {
    results,
    launches,
    stalledDirs: [...stalledDirs],
    cachedCount: entries.length,
    elapsedMs: Date.now() - started,
  };
}

function normalizeCustomModelsList(rawModels, primaryModel) {
  const list = [];
  const seen = new Set();
  const push = (val) => {
    if (typeof val !== 'string') return;
    const trimmed = val.trim().slice(0, 128);
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    list.push(trimmed);
  };
  push(primaryModel);
  if (Array.isArray(rawModels)) {
    for (const m of rawModels) {
      push(m);
      if (list.length >= 24) break;
    }
  }
  return list;
}

function normalizeCustomProvider(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' && /^[a-zA-Z0-9_-]{2,64}$/.test(raw.id.trim())
    ? raw.id.trim()
    : null;
  if (!id) return null;
  const kind = raw.kind === 'custom-cli' ? 'custom-cli' : 'api-key';
  const preset = typeof raw.preset === 'string' && raw.preset.trim()
    ? raw.preset.trim().slice(0, 40)
    : null;
  const now = nowIso();
  const secretKey = typeof raw._secretApiKey === 'string' && raw._secretApiKey.trim()
    ? raw._secretApiKey.trim()
    : null;

  if (kind === 'custom-cli') {
    const command = typeof raw.command === 'string' ? raw.command.trim() : '';
    if (!isSafeCliCommand(command)) return null;
    const argsTemplate = parseArgsTemplate(raw.argsTemplate) ?? ['{prompt}'];
    const model = typeof raw.model === 'string' && raw.model.trim()
      ? raw.model.trim().slice(0, 128)
      : path.basename(command);
    const envVarName = typeof raw.envVarName === 'string' && VALID_ENV_VAR_RE.test(raw.envVarName.trim())
      ? raw.envVarName.trim()
      : null;
    return {
      id,
      kind: 'custom-cli',
      label: String(raw.label || command).trim().slice(0, 80) || command,
      preset,
      protocol: 'custom-cli',
      baseUrl: null,
      model,
      models: normalizeCustomModelsList(raw.models, model),
      command,
      argsTemplate,
      envVarName,
      enabled: raw.enabled !== false,
      createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : now,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : now,
      _secretApiKey: secretKey,
    };
  }

  const baseUrl = typeof raw.baseUrl === 'string' ? raw.baseUrl.trim() : '';
  const model = typeof raw.model === 'string' ? raw.model.trim().slice(0, 128) : '';
  if (!isValidHttpUrl(baseUrl) || !model) return null;
  const protocol = raw.protocol === 'anthropic' ? 'anthropic' : 'openai';
  return {
    id,
    kind: 'api-key',
    label: String(raw.label || preset || model).trim().slice(0, 80) || model,
    preset,
    protocol,
    baseUrl,
    model,
    models: normalizeCustomModelsList(raw.models, model),
    command: null,
    argsTemplate: [],
    envVarName: null,
    enabled: raw.enabled !== false,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : now,
    _secretApiKey: secretKey,
  };
}

function isValidHttpUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const u = new URL(value.trim());
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function defaultAccounts(detected, checkedAt) {
  const cliOrder = ['antigravity', 'codex', 'grok', 'claude'];
  const accounts = cliOrder.map((provider) => {
    const meta = CLI_CATALOG[provider];
    const det = detected[provider] || { bin: meta.bin, installed: false, location: null };
    return {
      id: `acc-${provider}-local`,
      provider,
      short: meta.short,
      label: meta.label,
      authKind: 'local-cli',
      cliBin: meta.bin,
      cliDetected: det.installed,
      cliLocation: det.location,
      enabled: true,
      health: det.installed ? 'healthy' : 'cli-not-found',
      quotaRemainingPct: meta.defaultQuotaPct,
      lastCheckedAt: checkedAt,
      note: meta.note,
      computerId: 'local',
      profileDir: null,
      limitedUntil: null,
      limitedReason: null,
      limitedResetText: null,
      _secretApiKey: null,
      ...accountPolicyFields(),
    };
  });

  accounts.push({
    id: 'acc-teci-api',
    provider: 'teci',
    short: 'TECI',
    label: 'TECI Free-Tier API',
    authKind: 'byok-api',
    cliBin: null,
    cliDetected: false,
    cliLocation: null,
    enabled: true,
    health: 'fallback',
    quotaRemainingPct: 99,
    lastCheckedAt: checkedAt,
    note: 'Opt-in hosted TECI API (free ToolsEnabled account key at toolsenabled.ai/account/#teci-api · off by default)',
    computerId: 'local',
    profileDir: null,
    limitedUntil: null,
    limitedReason: null,
    limitedResetText: null,
    _secretApiKey: null,
    ...accountPolicyFields({ roleGrant: 'none' }),
  });

  return accounts;
}

function defaultStoreData(apiUrl, detected) {
  const checkedAt = nowIso();
  return {
    version: 1,
    rotation: 'weighted',
    apiUrl: isValidHttpUrl(apiUrl) ? apiUrl.trim() : DEFAULT_TECI_API_URL,
    teciApiEnabled: false,
    teciApiUpdatedAt: null,
    teciApiKey: null,
    teciApiKeyUpdatedAt: null,
    byoLocal: {
      enabled: false,
      url: '',
      model: '',
      updatedAt: null,
    },
    connect: {
      enabled: false,
      mode: 'self-hosted',
      relayUrl: '',
      updatedAt: null,
    },
    accounts: defaultAccounts(detected, checkedAt),
    customProviders: [],
  };
}

const USAGE_WINDOW_KEYS = ['fiveHour', 'sevenDay'];

function catalogReading(raw) {
  if (!raw || !['ready', 'limited', 'unavailable'].includes(raw.status)) return null;
  const safeDate = (v) => typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null;
  const pct = (v) => Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : null;
  // Display-only per-window readings (5-hour and weekly). Each keeps its own remaining
  // percentage; routing still follows status/resetAt, never these figures.
  const windows = {};
  if (raw.windows && typeof raw.windows === 'object') {
    for (const key of USAGE_WINDOW_KEYS) {
      const w = raw.windows[key];
      if (!w || typeof w !== 'object' || pct(w.remainingPct) == null) continue;
      windows[key] = {
        remainingPct: pct(w.remainingPct),
        resetAt: safeDate(w.resetAt),
        label: typeof w.label === 'string' && w.label.trim() ? w.label.trim().slice(0, 60) : null,
      };
    }
  }
  return {
    status: raw.status,
    placeholder: raw.placeholder === true && raw.status === 'unavailable',
    resetAt: safeDate(raw.resetAt),
    observedAt: safeDate(raw.observedAt),
    remainingPct: pct(raw.remainingPct),
    windows,
  };
}

function normalizeLoadedStore(raw, fallbackApiUrl, detected) {
  const base = defaultStoreData(fallbackApiUrl, detected);
  if (!raw || typeof raw !== 'object') return base;
  let apiUrl = isValidHttpUrl(raw.apiUrl) ? raw.apiUrl.trim() : base.apiUrl;
  try {
    if (new URL(apiUrl).hostname === ['api', 'toolsenabled', 'ai'].join('.')) {
      apiUrl = DEFAULT_TECI_API_URL;
    }
  } catch {}
  const teciApiEnabled = Boolean(raw.teciApiEnabled ?? raw.teciApi?.enabled ?? false);
  const teciApiUpdatedAt = typeof (raw.teciApiUpdatedAt ?? raw.teciApi?.updatedAt) === 'string'
    ? (raw.teciApiUpdatedAt ?? raw.teciApi?.updatedAt)
    : null;
  const teciApiKey = typeof raw.teciApiKey === 'string' && raw.teciApiKey.trim()
    ? raw.teciApiKey.trim()
    : null;
  const teciApiKeyUpdatedAt = typeof raw.teciApiKeyUpdatedAt === 'string'
    ? raw.teciApiKeyUpdatedAt
    : null;

  const rawByo = raw.byoLocal && typeof raw.byoLocal === 'object' ? raw.byoLocal : {};
  const byoUrl = isValidHttpUrl(rawByo.url) ? rawByo.url.trim() : '';
  const byoLocal = {
    enabled: Boolean(rawByo.enabled && byoUrl),
    url: byoUrl,
    model: typeof rawByo.model === 'string' ? rawByo.model.trim().slice(0, 120) : '',
    updatedAt: typeof rawByo.updatedAt === 'string' ? rawByo.updatedAt : null,
  };

  const rawConnect = raw.connect && typeof raw.connect === 'object' ? raw.connect : {};
  const relayUrl = isValidHttpUrl(rawConnect.relayUrl) ? rawConnect.relayUrl.trim() : '';
  const connect = {
    enabled: Boolean(rawConnect.enabled),
    mode: rawConnect.mode === 'managed' ? 'managed' : 'self-hosted',
    relayUrl,
    updatedAt: typeof rawConnect.updatedAt === 'string' ? rawConnect.updatedAt : null,
  };

  let accounts = base.accounts;
  if (Array.isArray(raw.accounts) && raw.accounts.length > 0) {
    accounts = raw.accounts
      .filter((a) => a && typeof a === 'object' && typeof a.id === 'string' && a.id.trim())
      .map((a) => {
        const provider = VALID_PROVIDERS.has(a.provider) ? a.provider : 'byok';
        const cat = CLI_CATALOG[provider];
        return {
          id: a.id.trim().slice(0, 64),
          provider,
          short: String(a.short || cat?.short || (provider === 'teci' ? 'TECI' : 'BYOK')).slice(0, 8).toUpperCase(),
          label: String(a.label || cat?.label || provider).trim().slice(0, 80),
          authKind: a.authKind === 'byok-api' ? 'byok-api' : 'local-cli',
          cliBin: typeof a.cliBin === 'string' ? a.cliBin : (cat?.bin || null),
          cliDetected: Boolean(a.cliDetected),
          cliLocation: typeof a.cliLocation === 'string' ? sanitizeDisplayPath(a.cliLocation) : null,
          enabled: a.enabled !== false,
          fallbackOnly: a.fallbackOnly === true,
          catalog: catalogReading(a.catalog),
          health: typeof a.health === 'string' ? a.health : 'unknown',
          quotaRemainingPct: typeof a.quotaRemainingPct === 'number'
            ? Math.max(0, Math.min(100, Math.round(a.quotaRemainingPct)))
            : (cat?.defaultQuotaPct ?? 100),
          lastCheckedAt: typeof a.lastCheckedAt === 'string' ? a.lastCheckedAt : null,
          note: (provider === 'teci' && typeof a.note === 'string' && /\bkeyless\b/i.test(a.note))
            ? 'Opt-in hosted TECI API (free ToolsEnabled account key at toolsenabled.ai/account/#teci-api · off by default)'
            : (typeof a.note === 'string' ? a.note.slice(0, 200) : (cat?.note || '')),
          computerId: cleanComputerId(a.computerId),
          profileDir: cleanComputerId(a.computerId) === 'local'
            ? cleanProfileDir(a.profileDir)
            : cleanRemoteProfileDir(a.profileDir),
          limitedUntil: typeof a.limitedUntil === 'string' && Number.isFinite(Date.parse(a.limitedUntil))
            ? a.limitedUntil
            : null,
          limitedMarkedAt: typeof a.limitedMarkedAt === 'string' && Number.isFinite(Date.parse(a.limitedMarkedAt))
            ? a.limitedMarkedAt
            : null,
          limitedResetUnknown: a.limitedResetUnknown === true,
          needsSignIn: a.needsSignIn === true,
          limitedReason: typeof a.limitedReason === 'string' ? a.limitedReason.slice(0, 200) : null,
          limitedResetText: typeof a.limitedResetText === 'string' ? a.limitedResetText.slice(0, 80) : null,
          _secretApiKey: typeof a._secretApiKey === 'string' && a._secretApiKey.trim()
            ? a._secretApiKey.trim()
            : null,
          ...accountPolicyFields(a),
        };
      });
  }

  const customProviders = Array.isArray(raw.customProviders)
    ? raw.customProviders.map(normalizeCustomProvider).filter(Boolean).slice(0, 64)
    : [];

  return {
    version: 1,
    rotation: raw.rotation === 'strict' ? 'strict' : 'weighted',
    apiUrl,
    teciApiEnabled,
    teciApiUpdatedAt,
    teciApiKey,
    teciApiKeyUpdatedAt,
    byoLocal,
    connect,
    accounts: accounts.length > 0 ? accounts : base.accounts,
    customProviders,
  };
}

export function createLocalTeloginsStore({
  stateDir,
  accessPath = file => file,
  apiUrl,
  teciApiEnabled = false,
  readOnly = false,
  byoLocalUrl = '',
  computerExists = (id) => id === 'local',
  remoteCliInstalled = () => null,
  deferCliDiscovery = false,
} = {}) {
  const dir = stateDir || path.resolve(process.cwd(), 'state');
  const filePath = path.join(dir, 'telogins-local.json');
  const initialApiUrl = apiUrl || process.env.TECI_API_URL || DEFAULT_TECI_API_URL;

  if (!readOnly) fs.mkdirSync(accessPath(dir), { recursive: true, mode: 0o700 });

  const detectionOptions = { cacheOnly: deferCliDiscovery };
  let detectedClis = detectAllLocalClis(detectionOptions);
  let detectedExtraClis = detectExtraLocalClis(detectionOptions);
  let store;
  let unreadableSettings = false;
  function loadSettings() {
    // The file can hold provider API keys: read it only as a private file of this user (local-json.mjs).
    const parsed = parseLocalJson(readPrivateFile(filePath, accessPath, {
      onLoose: (mode) => console.warn(`[teharness] ${filePath} is readable by other users (mode ${mode.toString(8)}); `
        + 'it is not used until you run `chmod 600` on it. Rotate any API keys it holds if other people use this computer.'),
    }));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid settings file');
    return normalizeLoadedStore(parsed, initialApiUrl, detectedClis);
  }
  try {
    store = loadSettings();
  } catch (error) {
    store = defaultStoreData(initialApiUrl, detectedClis);
    unreadableSettings = error.code !== 'ENOENT';
    if (!unreadableSettings) {
      if (teciApiEnabled) store.teciApiEnabled = true;
      if (byoLocalUrl && isValidHttpUrl(byoLocalUrl)) {
        store.byoLocal.url = byoLocalUrl.trim();
        store.byoLocal.enabled = true;
      }
    }
  }

  let driverProbes = {};

  function sanitizeCustomProvider(cp) {
    const cliCheck = cp.kind === 'custom-cli' && cp.command
      ? detectCliOnPath(cp.command, detectionOptions)
      : null;
    return {
      id: cp.id,
      kind: cp.kind,
      label: cp.label,
      preset: cp.preset || null,
      protocol: cp.kind === 'custom-cli' ? 'custom-cli' : (cp.protocol === 'anthropic' ? 'anthropic' : 'openai'),
      baseUrl: cp.kind === 'api-key' ? cp.baseUrl : null,
      model: cp.model,
      models: Array.isArray(cp.models) && cp.models.length > 0 ? [...cp.models] : [cp.model],
      command: cp.kind === 'custom-cli' ? cp.command : null,
      argsTemplate: cp.kind === 'custom-cli' ? [...(cp.argsTemplate || ['{prompt}'])] : [],
      envVarName: cp.kind === 'custom-cli' ? (cp.envVarName || null) : null,
      cliDetected: cliCheck ? Boolean(cliCheck.installed) : null,
      cliLocation: cliCheck ? cliCheck.location : null,
      enabled: Boolean(cp.enabled),
      hasApiKey: Boolean(cp._secretApiKey),
      apiKeyMasked: maskSecret(cp._secretApiKey),
      createdAt: cp.createdAt || null,
      updatedAt: cp.updatedAt || null,
    };
  }

  function getPublicCustomProviders() {
    if (!Array.isArray(store.customProviders)) store.customProviders = [];
    return store.customProviders.map(sanitizeCustomProvider);
  }

  function getCustomProviderWithSecret(id) {
    if (!id || typeof id !== 'string') return null;
    const found = (store.customProviders || []).find((c) => c.id === id.trim());
    if (!found) return null;
    return {
      ...sanitizeCustomProvider(found),
      apiKey: found._secretApiKey || null,
    };
  }

  function setDriverProbes(probes) {
    if (!probes || typeof probes !== 'object') return;
    driverProbes = { ...driverProbes, ...probes };
  }

  function getDriverProbes() {
    return structuredClone(driverProbes);
  }

  function save() {
    replacePrivateFile(filePath, JSON.stringify(store, null, 2), accessPath);
  }

  function transaction(edit) {
    if (readOnly) return { ok: false, status: 403, error: 'read_only_store', message: 'This diagnostic account store is read-only.' };
    if (unreadableSettings) {
      try {
        store = loadSettings();
        unreadableSettings = false;
      } catch (error) {
        // Never overwrite a file we could not read (it may hold keys): refuse until it is readable again.
        return { ok: false, status: 503, error: error.code === 'NOT_PRIVATE' ? 'account_settings_not_private' : 'account_settings_unreadable',
          message: error.code === 'NOT_PRIVATE' ? error.message
            : 'Could not read the existing account settings. Restore the settings file before saving changes.' };
      }
    }
    const previous = store, previousClis = detectedClis, previousExtras = detectedExtraClis;
    const previousProbes = driverProbes;
    store = structuredClone(previous);
    let committed = false;
    try {
      const result = edit();
      if (!result.ok) return result;
      try {
        save();
      } catch {
        return { ok: false, status: 503, error: 'account_settings_not_saved',
          message: 'Could not save account settings. Check the state folder and try again.' };
      }
      committed = true;
      return result;
    } finally {
      if (!committed) {
        store = previous;
        detectedClis = previousClis;
        detectedExtraClis = previousExtras;
        driverProbes = previousProbes;
      }
    }
  }

  function getEffectiveApiKey() {
    if (store.teciApiKey && store.teciApiKey.trim()) return store.teciApiKey.trim();
    const envKey = typeof process.env.TECI_API_KEY === 'string' ? process.env.TECI_API_KEY.trim() : '';
    return envKey || null;
  }

  function getApiKeySource() {
    if (store.teciApiKey && store.teciApiKey.trim()) return 'file';
    if (typeof process.env.TECI_API_KEY === 'string' && process.env.TECI_API_KEY.trim()) return 'env';
    return 'none';
  }

  function getApiUrl() {
    return store.apiUrl || DEFAULT_TECI_API_URL;
  }

  function isTeciApiEnabled() {
    return Boolean(store.teciApiEnabled);
  }

  function getByoLocalConfig() {
    return {
      enabled: Boolean(store.byoLocal?.enabled && store.byoLocal?.url),
      url: store.byoLocal?.url || '',
      model: store.byoLocal?.model || '',
      updatedAt: store.byoLocal?.updatedAt || null,
    };
  }

  function isByoLocalEnabled() {
    return Boolean(store.byoLocal?.enabled && store.byoLocal?.url);
  }

  function getByoLocalUrl() {
    return store.byoLocal?.url || '';
  }

  function getByoLocalModel() {
    return store.byoLocal?.model || '';
  }

  function getConnectConfig() {
    return {
      enabled: Boolean(store.connect?.enabled),
      mode: store.connect?.mode === 'managed' ? 'managed' : 'self-hosted',
      relayUrl: store.connect?.relayUrl || '',
      maxConnections: 6,
      monthlyPriceUsd: 8,
      planLabel: 'TEHarness Connect ($8/mo, up to 6 managed connections · self-hosted relay free)',
      updatedAt: store.connect?.updatedAt || null,
    };
  }

  function canUseSubscription(account) {
    return account.enabled && !account.needsSignIn && !account.catalog?.placeholder && account.catalog?.status !== 'unavailable'
      && (!account.computerId || account.computerId === 'local' || Boolean(account.profileDir?.trim()));
  }

  function isAccountLimited(acc, nowMs = Date.now()) {
    if (acc?.catalog?.status === 'limited') {
      const until = Date.parse(acc.catalog.resetAt || '') || (Date.parse(acc.catalog.observedAt || '') + UNKNOWN_RESET_PROBE_MS);
      if (!Number.isFinite(until) || until > nowMs) return true;
    }
    if (!acc || typeof acc.limitedUntil !== 'string' || !acc.limitedUntil) return false;
    const ts = Date.parse(acc.limitedUntil);
    if (!Number.isFinite(ts)) return false;
    return ts > nowMs;
  }

  function continuationLimitBlocks(acc, nowMs, probeUnknown) {
    return isAccountLimited(acc, nowMs)
      && !(probeUnknown && acc.catalog?.status === 'limited' && !acc.catalog.resetAt
        && !acc.catalog.observedAt && !(Date.parse(acc.limitedUntil) > nowMs));
  }

  function resetAt(acc) {
    const local = acc.limitedUntil || null;
    const source = acc.catalog?.status === 'limited' ? acc.catalog.resetAt : null;
    return source && (!local || Date.parse(source) > Date.parse(local)) ? source : local;
  }

  function clearExpiredLimits(nowMs = Date.now()) {
    let changed = false;
    for (const acc of store.accounts) {
      if (acc.limitedUntil && Date.parse(acc.limitedUntil) <= nowMs) {
        acc.limitedUntil = null;
        acc.limitedMarkedAt = null;
        acc.limitedResetUnknown = false;
        acc.limitedReason = null;
        acc.limitedResetText = null;
        changed = true;
      }
    }
    return changed;
  }

  function recomputeHealth({ localLlmReachable = false, teciApiReachable = null, teciApiAuthError = null } = {}) {
    const nowMs = Date.now();
    clearExpiredLimits(nowMs);
    const checkedAt = nowIso();
    const hasTeciKey = Boolean(getEffectiveApiKey());
    for (const acc of store.accounts) {
      const limited = isAccountLimited(acc, nowMs);
      if (acc.authKind === 'local-cli' && (acc.computerId || 'local') !== 'local') {
        const installed = acc.cliBin ? remoteCliInstalled(acc.computerId, acc.cliBin) : false;
        acc.cliDetected = installed === true;
        acc.cliLocation = null;
        acc.lastCheckedAt = checkedAt;
        if (!acc.enabled) acc.health = 'disabled';
        else if (acc.needsSignIn) acc.health = 'needs-sign-in';
        else if (limited) acc.health = 'rate-limited';
        else if (acc.catalog?.status === 'unavailable') acc.health = 'unavailable';
        else if (installed === true) acc.health = 'healthy';
        else if (installed === false) acc.health = 'cli-not-found';
        else acc.health = 'not-checked';
      } else if (acc.authKind === 'local-cli') {
        const det = acc.cliBin
          ? (detectedClis[acc.provider] || detectCliOnPath(acc.cliBin, detectionOptions))
          : { installed: false, location: null };
        acc.cliDetected = Boolean(det.installed);
        acc.cliLocation = det.location || null;
        acc.lastCheckedAt = checkedAt;
        if (!acc.enabled) {
          acc.health = 'disabled';
        } else if (acc.needsSignIn) {
          acc.health = 'needs-sign-in';
        } else if (limited) {
          acc.health = 'rate-limited';
        } else if (acc.catalog?.status === 'unavailable') {
          acc.health = 'unavailable';
        } else if (acc.cliDetected) {
          acc.health = 'healthy';
        } else {
          acc.health = 'cli-not-found';
        }
      } else if (acc.provider === 'teci') {
        acc.cliDetected = false;
        acc.cliLocation = null;
        acc.lastCheckedAt = checkedAt;
        const keyRequiredForUrl = requiresTeciApiKey(getApiUrl());
        if (!acc.enabled) {
          acc.health = 'disabled';
        } else if (limited) {
          acc.health = 'rate-limited';
        } else if (isTeciApiEnabled() && keyRequiredForUrl && !hasTeciKey) {
          acc.health = 'key-required';
        } else if (isTeciApiEnabled() && (teciApiAuthError === 'invalid-key' || teciApiAuthError === 'key-required')) {
          acc.health = teciApiAuthError;
        } else if (isTeciApiEnabled() && teciApiReachable === false && !localLlmReachable) {
          acc.health = 'unreachable';
        } else if ((isTeciApiEnabled() && (!keyRequiredForUrl || hasTeciKey)) || hasTeciKey || localLlmReachable) {
          acc.health = 'healthy';
        } else {
          acc.health = 'fallback';
        }
      } else {
        acc.lastCheckedAt = checkedAt;
        if (!acc.enabled) {
          acc.health = 'disabled';
        } else if (limited) {
          acc.health = 'rate-limited';
        } else if (acc._secretApiKey) {
          acc.health = 'healthy';
        } else {
          acc.health = 'key-missing';
        }
      }
    }
  }

  function detectHealth({ localLlmReachable = false } = {}) {
    detectedClis = detectAllLocalClis(detectionOptions);
    detectedExtraClis = detectExtraLocalClis(detectionOptions);
    recomputeHealth({ localLlmReachable });
  }

  async function discoverLocalClis(extraBins = []) {
    const bins = [
      ...Object.values(CLI_CATALOG).map(item => item.bin),
      ...EXTRA_CLI_CATALOG.map(item => item.bin),
      ...store.customProviders.filter(item => item.kind === 'custom-cli').map(item => item.command),
      ...store.accounts.filter(item => item.computerId === 'local').map(item => item.cliBin),
      ...extraBins,
    ];
    const discovery = await refreshCliPathCacheAsync({ bins });
    detectedClis = detectAllLocalClis(detectionOptions);
    detectedExtraClis = detectExtraLocalClis(detectionOptions);
    return discovery;
  }

  function refreshDetection(options) {
    if (readOnly) { detectHealth(options); return detectedClis; }
    const result = transaction(() => {
      detectHealth(options);
      return { ok: true, result: detectedClis };
    });
    if (!result.ok) throw Object.assign(new Error(result.message), { code: result.error, status: result.status });
    return result.result;
  }

  function getFilePermissions() {
    try {
      const st = fs.statSync(accessPath(filePath));
      if (process.platform === 'win32') return 'Windows ACL';
      return (st.mode & 0o777).toString(8).padStart(4, '0');
    } catch {
      return null;
    }
  }

  function getPublicSnapshot({ localLlmReachable = false, byoLocalReachable = false, teciApiReachable = null, teciApiAuthError = null } = {}) {
    recomputeHealth({ localLlmReachable, teciApiReachable, teciApiAuthError });
    const effectiveKey = getEffectiveApiKey();
    const accounts = store.accounts.filter((acc) => !acc.catalog?.placeholder).map((acc, idx) => {
      const probe = driverProbes[acc.provider] || null;
      return {
        id: acc.id,
        provider: acc.provider,
        short: acc.short,
        label: acc.label,
        authKind: acc.authKind,
        cliBin: acc.cliBin,
        cliDetected: Boolean(acc.cliDetected),
        cliLocation: acc.cliLocation,
        driverVersion: probe?.version ?? null,
        driverProtocol: probe?.protocol ?? CLI_CATALOG[acc.provider]?.protocol ?? (acc.provider === 'teci' ? 'openai-sse-http' : 'byok-api'),
        driverHealthy: typeof probe?.healthy === 'boolean' ? probe.healthy : null,
        enabled: Boolean(acc.enabled),
        fallbackOnly: Boolean(acc.fallbackOnly),
        priority: idx + 1,
        health: acc.enabled && acc.needsSignIn ? 'needs-sign-in' : (acc.enabled && acc.catalog?.status === 'unavailable' ? 'unavailable' : acc.health),
        needsSignIn: Boolean(acc.needsSignIn),
        catalog: acc.catalog || null,
        quotaRemainingPct: acc.catalog ? acc.catalog.remainingPct : acc.quotaRemainingPct,
        lastCheckedAt: probe?.checkedAt || acc.lastCheckedAt,
        note: acc.note,
        computerId: acc.computerId || 'local',
        profileDir: acc.profileDir
          ? ((acc.computerId || 'local') === 'local' ? sanitizeDisplayPath(acc.profileDir) : acc.profileDir)
          : null,
        limitedUntil: isAccountLimited(acc) ? resetAt(acc) : null,
        limitedResetUnknown: isAccountLimited(acc) && Boolean(acc.limitedResetUnknown),
        limitedReason: isAccountLimited(acc) ? (acc.limitedReason || null) : null,
        limitedResetText: isAccountLimited(acc) ? (acc.limitedResetText || acc.catalog?.resetAt || null) : null,
        isLimited: isAccountLimited(acc),
        hasApiKey: acc.provider === 'teci' ? Boolean(effectiveKey) : Boolean(acc._secretApiKey),
        apiKeyMasked: acc.provider === 'teci' ? maskSecret(effectiveKey) : maskSecret(acc._secretApiKey),
        planType: acc.planType,
        roleGrant: acc.roleGrant,
        modelGrants: { ...(acc.modelGrants || {}) },
        lastResort: Boolean(acc.lastResort),
        creditsAllowed: Boolean(acc.creditsAllowed),
        creditBalanceRemaining: acc.creditBalanceRemaining || 0,
        quotaWindows: { ...(acc.quotaWindows || {}) },
      };
    });

    const enrichedClis = {};
    for (const [prov, info] of Object.entries(detectedClis)) {
      const probe = driverProbes[prov] || null;
      enrichedClis[prov] = {
        ...info,
        version: probe?.version ?? null,
        protocol: probe?.protocol ?? CLI_CATALOG[prov]?.protocol ?? null,
        healthy: typeof probe?.healthy === 'boolean' ? probe.healthy : info.installed,
      };
    }

    const failoverOrder = accounts.map((a) => a.id);
    const enabledAccounts = accounts.filter((a) => a.enabled);
    const healthyAccounts = enabledAccounts.filter((a) => a.health === 'healthy');
    const detectedCliCount = Object.values(detectedClis).filter((c) => c.installed).length;
    const primary = healthyAccounts[0] || enabledAccounts.find((a) => !a.isLimited && canUseSubscription(a)) || null;
    const byo = getByoLocalConfig();
    const connect = getConnectConfig();
    const customProviders = getPublicCustomProviders();
    const extraClisSnapshot = detectedExtraClis.map((c) => ({ ...c, argsTemplate: [...c.argsTemplate] }));

    return {
      localOnly: true,
      phoneHomeByDefault: false,
      readsVendorOAuth: false,
      storageMode: getFilePermissions() || (process.platform === 'win32' ? 'Windows ACL' : '0600'),
      detectedClis: enrichedClis,
      detectedExtraClis: extraClisSnapshot,
      customProviders,
      doctorModelTiers: Object.fromEntries(
        Object.entries(CLI_CATALOG).map(([prov, meta]) => [
          prov,
          { model: meta.doctorModel, effort: meta.doctorEffort },
        ])
      ),
      failoverOrder,
      rotation: store.rotation,
      accounts,
      teciApi: {
        enabled: isTeciApiEnabled(),
        url: getApiUrl(),
        suggestedUrl: DEFAULT_TECI_API_URL,
        signupUrl: TECI_API_SIGNUP_URL,
        apiKeyRequired: requiresTeciApiKey(getApiUrl()),
        keyMissing: Boolean(isTeciApiEnabled() && requiresTeciApiKey(getApiUrl()) && !effectiveKey),
        authError: teciApiAuthError || (Boolean(isTeciApiEnabled() && requiresTeciApiKey(getApiUrl()) && !effectiveKey) ? 'key-required' : null),
        reachable: isTeciApiEnabled() ? teciApiReachable : null,
        keyConfigured: Boolean(effectiveKey),
        keyMasked: maskSecret(effectiveKey),
        keySource: getApiKeySource(),
        updatedAt: store.teciApiUpdatedAt || store.teciApiKeyUpdatedAt,
        tierLabel: 'Free ToolsEnabled Account API Key (Opt-In, Hosted TECI)',
      },
      teciApiKey: {
        configured: Boolean(effectiveKey),
        masked: maskSecret(effectiveKey),
        source: getApiKeySource(),
        updatedAt: store.teciApiKeyUpdatedAt,
        apiUrl: getApiUrl(),
        enabled: isTeciApiEnabled(),
        tierLabel: '$0 Free Research Preview (Opt-In, Hosted TECI at toolsenabled.ai/api/v1/teci)',
      },
      byoLocal: {
        ...byo,
        reachable: Boolean(byo.enabled && byo.url && byoLocalReachable),
      },
      connect,
      summary: {
        totalAccounts: accounts.length,
        enabledCount: enabledAccounts.length,
        healthyCount: healthyAccounts.length,
        detectedCliCount,
        detectedExtraCliCount: extraClisSnapshot.filter((c) => c.installed).length,
        customProvidersCount: customProviders.length,
        enabledCustomProvidersCount: customProviders.filter((c) => c.enabled).length,
        teciApiEnabled: isTeciApiEnabled(),
        hasTeciApiKey: Boolean(effectiveKey),
        byoLocalEnabled: byo.enabled,
        connectEnabled: connect.enabled,
        primaryAccountId: primary ? primary.id : null,
        primaryProvider: primary ? primary.provider : null,
      },
      presentedModels: {
        lead: presentAvailableModels({ role: 'lead' }),
        worker: presentAvailableModels({ role: 'worker' }),
      },
    };
  }

  function findAccount(idOrProvider) {
    if (!idOrProvider || typeof idOrProvider !== 'string') return null;
    const exact = store.accounts.find((a) => a.id === idOrProvider);
    if (exact) return exact;
    return store.accounts.find((a) => a.provider === idOrProvider) || null;
  }

  function roleAllows(grant, role) {
    return grant === 'both' || role === 'both' || grant === role;
  }

  function accountModels(acc) {
    const explicit = Object.keys(acc.modelGrants || {});
    if (explicit.length) return explicit;
    const model = CLI_CATALOG[acc.provider]?.doctorModel;
    return model ? [model] : [];
  }

  function accountAvailable(acc, role, nowMs) {
    if (!acc.enabled || acc.needsSignIn || acc.catalog?.status === 'unavailable' || !roleAllows(acc.roleGrant, role)) return false;
    const q = acc.quotaWindows || {};
    const exhausted = Number(q.fiveHourPct) >= 100 || Number(q.sevenDayPct) >= 100 || isAccountLimited(acc, nowMs);
    return !exhausted || (acc.creditsAllowed && Number(acc.creditBalanceRemaining) > 0);
  }

  function presentAvailableModels({ role = 'both', computerId = 'local', nowMs = Date.now() } = {}) {
    if (!['both','lead','worker'].includes(role)) throw new Error('invalid_role');
    const byModel = new Map();
    for (const acc of store.accounts) {
      if ((acc.computerId || 'local') !== computerId || !accountAvailable(acc, role, nowMs)) continue;
      for (const model of accountModels(acc)) {
        const grant = acc.modelGrants?.[model] || acc.roleGrant;
        if (!roleAllows(grant, role)) continue;
        const seats = byModel.get(model) || [];
        seats.push(acc);
        byModel.set(model, seats);
      }
    }
    return [...byModel].map(([model, seats]) => {
      const primarySeats = seats.filter(a => !a.fallbackOnly && !a.lastResort);
      const nonLastResort = seats.filter(a => !a.lastResort);
      const pool = primarySeats.length ? primarySeats : (nonLastResort.length ? nonLastResort : seats);
      const eligible = [...pool].sort((a, b) => {
        const qa = effectiveRemainingQuotaPct(a);
        const qb = effectiveRemainingQuotaPct(b);
        if (qa !== null && qb !== null && qa !== qb) return qb - qa;
        return store.accounts.indexOf(a) - store.accounts.indexOf(b);
      });
      return { model, provider: eligible[0].provider, seatIds: eligible.map(a => a.id), selectedSeatId: eligible[0].id,
        usingLastResort: nonLastResort.length === 0 };
    }).sort((a, b) => a.model.localeCompare(b.model));
  }

  async function probeAccounts({ syncRegistry = false } = {}) {
    if (syncRegistry && process.env.TELOGINS_REGISTRY) {
      const registry = path.resolve(process.env.TELOGINS_REGISTRY);
      const parsed = parseLocalJson(await fsp.readFile(registry));
      if (!parsed || !Array.isArray(parsed.accounts)) throw new Error('invalid_telogins_registry');
      for (const row of parsed.accounts) {
        if (!row || !VALID_PROVIDERS.has(row.provider) || typeof row.id !== 'string') continue;
        applyMutation({ action: 'add', ...row, apiKey: undefined, _secretApiKey: undefined });
      }
    }
    await refreshCliPathCacheAsync().catch(() => {});
    refreshDetection();
    return { accounts: getPublicSnapshot().accounts, presented: {
      lead: presentAvailableModels({ role: 'lead' }), worker: presentAvailableModels({ role: 'worker' }) } };
  }

  function launchLogin(accountId, { spawn: shouldSpawn = false } = {}) {
    const acc = store.accounts.find(a => a.id === accountId && a.authKind === 'local-cli');
    if (!acc || !acc.profileDir) return { ok: false, status: 404, error: 'profile_not_enrolled' };
    const commands = { codex: ['codex', ['login']], claude: ['claude', ['login']], grok: ['grok', []], gemini: ['gemini', []], antigravity: ['agy', []] };
    const selected = commands[acc.provider];
    if (!selected) return { ok: false, status: 400, error: 'unsupported_login_provider' };
    const env = { HOME: acc.profileDir };
    if (acc.provider === 'codex') env.CODEX_HOME = path.join(acc.profileDir, '.codex');
    if (acc.provider === 'claude') env.CLAUDE_CONFIG_DIR = path.join(acc.profileDir, '.claude');
    const resolvedCmd = resolveLocalCommand(selected[0], process.env)?.executable || selected[0];
    const metadata = { command: resolvedCmd, args: selected[1], cwd: acc.profileDir, env, profileDir: acc.profileDir };
    if (shouldSpawn) {
      const child = spawn(resolvedCmd, selected[1], { cwd: acc.profileDir, env: { ...process.env, ...env }, detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
      return { ok: true, spawned: true, pid: child.pid, ...metadata };
    }
    return { ok: true, spawned: false, ...metadata };
  }

  function applyMutation(body = {}, options = {}) {
    return transaction(() => {
      if (options.probes) setDriverProbes(options.probes);
      return editSettings(body, options);
    });
  }

  function editSettings(body, { localLlmReachable = false }) {
    const rawAction = typeof body.action === 'string' ? body.action.trim().toLowerCase() : '';
    const hasKeyField = Object.prototype.hasOwnProperty.call(body, 'teciApiKey')
      || Object.prototype.hasOwnProperty.call(body, 'apiKey')
      || body.clearApiKey === true;

    let action = rawAction;
    if (!action) {
      if (hasKeyField) action = 'set_api_key';
      else if (Array.isArray(body.order)) action = 'reorder';
      else if (body.id || body.provider) action = 'update';
      else return { ok: false, status: 400, error: 'missing_action' };
    }

    if (action === 'clear_sign_in') {
      const account = store.accounts.find((a) => a.id === body.id && a.authKind === 'local-cli');
      if (!account) return { ok: false, status: 404, error: 'account_not_found' };
      account.needsSignIn = false;
      recomputeHealth({ localLlmReachable });
      save();
      return { ok: true, action, result: { id: account.id, needsSignIn: false } };
    }

    if (action === 'set_rotation') {
      if (!['weighted', 'strict'].includes(body.rotation)) return { ok: false, status: 400, error: 'invalid_rotation' };
      store.rotation = body.rotation;
      balanceState.clear();
      save();
      return { ok: true, action, result: { rotation: store.rotation } };
    }

    if (action === 'set_teci_api' || action === 'set-teci-api') {
      if (typeof body.enabled === 'boolean') {
        store.teciApiEnabled = body.enabled;
        if (body.enabled && !store.apiUrl && typeof body.url !== 'string' && typeof body.apiUrl !== 'string') {
          store.apiUrl = DEFAULT_TECI_API_URL;
        }
      }
      const nextUrl = typeof body.url === 'string'
        ? body.url
        : (typeof body.apiUrl === 'string' ? body.apiUrl : undefined);
      if (nextUrl !== undefined) {
        const trimmed = nextUrl.trim();
        if (!trimmed) {
          store.apiUrl = '';
          store.teciApiEnabled = false;
        } else if (!isValidHttpUrl(trimmed)) {
          return { ok: false, status: 400, error: 'invalid_api_url' };
        } else {
          store.apiUrl = trimmed;
        }
      }
      if (body.clearApiKey === true || body.apiKey === '' || body.apiKey === null || body.teciApiKey === '' || body.teciApiKey === null) {
        store.teciApiKey = null;
        store.teciApiKeyUpdatedAt = nowIso();
      } else {
        const rawKey = typeof body.teciApiKey === 'string' ? body.teciApiKey : body.apiKey;
        if (typeof rawKey === 'string') {
          const trimmed = rawKey.trim();
          if (trimmed.length > 512 || /[\r\n\0]/.test(trimmed)) {
            return { ok: false, status: 400, error: 'invalid_api_key_format' };
          }
          store.teciApiKey = trimmed;
          store.teciApiKeyUpdatedAt = nowIso();
        }
      }
      store.teciApiUpdatedAt = nowIso();
      recomputeHealth({ localLlmReachable });
      const effectiveKey = getEffectiveApiKey();
      return {
        ok: true,
        action: 'set_teci_api',
        result: {
          enabled: isTeciApiEnabled(),
          url: getApiUrl(),
          apiUrl: getApiUrl(),
          keyConfigured: Boolean(effectiveKey),
          keyMasked: maskSecret(effectiveKey),
        },
      };
    }

    if (action === 'set_byo_local' || action === 'set-byo-local') {
      if (!store.byoLocal || typeof store.byoLocal !== 'object') {
        store.byoLocal = { enabled: false, url: '', model: '', updatedAt: null };
      }
      const hasUrlField = typeof body.url === 'string';
      const trimmedUrl = hasUrlField ? body.url.trim() : (store.byoLocal.url || '');
      if (hasUrlField && trimmedUrl && !isValidHttpUrl(trimmedUrl)) {
        return {
          ok: false,
          status: 400,
          error: 'invalid_byo_local_url',
          message: 'Enter a valid http:// or https:// URL for BYO Local.',
        };
      }
      if (body.enabled === true && !trimmedUrl) {
        return {
          ok: false,
          status: 400,
          error: 'byo_local_url_required',
          message: 'Enter a valid http(s) local endpoint URL before enabling BYO Local.',
        };
      }
      if (hasUrlField) {
        store.byoLocal.url = trimmedUrl;
        if (!trimmedUrl) {
          store.byoLocal.enabled = false;
        } else if (typeof body.enabled !== 'boolean') {
          store.byoLocal.enabled = true;
        }
      }
      if (typeof body.enabled === 'boolean') {
        store.byoLocal.enabled = body.enabled && Boolean(store.byoLocal.url);
      }
      if (typeof body.model === 'string') {
        store.byoLocal.model = body.model.trim().slice(0, 120);
      }
      store.byoLocal.updatedAt = nowIso();
      return {
        ok: true,
        action: 'set_byo_local',
        result: getByoLocalConfig(),
      };
    }

    if (action === 'set_connect' || action === 'set-connect') {
      if (!store.connect || typeof store.connect !== 'object') {
        store.connect = { enabled: false, mode: 'self-hosted', relayUrl: '', updatedAt: null };
      }
      if (typeof body.enabled === 'boolean') store.connect.enabled = body.enabled;
      if (body.mode === 'managed' || body.mode === 'self-hosted') store.connect.mode = body.mode;
      if (typeof body.relayUrl === 'string') {
        const trimmed = body.relayUrl.trim();
        if (!trimmed) {
          store.connect.relayUrl = '';
        } else if (!isValidHttpUrl(trimmed)) {
          return { ok: false, status: 400, error: 'invalid_relay_url' };
        } else {
          store.connect.relayUrl = trimmed;
        }
      }
      store.connect.updatedAt = nowIso();
      return {
        ok: true,
        action: 'set_connect',
        result: getConnectConfig(),
      };
    }

    if (action === 'set_api_key' || action === 'set-api-key' || action === 'clear_api_key' || action === 'clear-api-key') {
      const clear = action.startsWith('clear') || body.clearApiKey === true;
      const incoming = Object.prototype.hasOwnProperty.call(body, 'teciApiKey')
        ? body.teciApiKey
        : body.apiKey;

      if (clear || incoming === '' || incoming === null) {
        store.teciApiKey = null;
        store.teciApiKeyUpdatedAt = nowIso();
      } else if (typeof incoming === 'string') {
        const trimmed = incoming.trim();
        if (trimmed.length > 512 || /[\r\n\0]/.test(trimmed)) {
          return { ok: false, status: 400, error: 'invalid_api_key_format' };
        }
        store.teciApiKey = trimmed;
        store.teciApiKeyUpdatedAt = nowIso();
      } else if (!body.apiUrl) {
        return { ok: false, status: 400, error: 'invalid_api_key' };
      }

      if (typeof body.apiUrl === 'string' && body.apiUrl.trim()) {
        if (!isValidHttpUrl(body.apiUrl)) {
          return { ok: false, status: 400, error: 'invalid_api_url' };
        }
        store.apiUrl = body.apiUrl.trim();
      }

      recomputeHealth({ localLlmReachable });
      const effectiveKey = getEffectiveApiKey();
      return {
        ok: true,
        action: 'set_api_key',
        result: {
          configured: Boolean(effectiveKey),
          masked: maskSecret(effectiveKey),
          source: getApiKeySource(),
          apiUrl: getApiUrl(),
        },
      };
    }

    if (action === 'enroll_profile') {
      const provider = body.provider === 'antigravity' ? 'antigravity' : body.provider;
      if (!['codex','claude','grok','gemini','antigravity'].includes(provider)) return { ok: false, status: 400, error: 'invalid_provider' };
      const slug = profileSlug(body.slug || body.label || body.id);
      if (!slug) return { ok: false, status: 400, error: 'invalid_profile_slug' };
      const profileDir = path.join(dir, 'cli-profiles', provider, slug);
      fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
      fs.chmodSync(profileDir, 0o700);
      const id = typeof body.id === 'string' && /^[A-Za-z0-9_-]{2,64}$/.test(body.id) ? body.id : `acc-${provider}-${slug}`;
      const nested = editSettings({ ...body, action: 'add', id, provider, authKind: 'local-cli', profileDir,
        label: body.label || `${CLI_CATALOG[provider].label} · ${slug}` }, { localLlmReachable });
      return nested.ok ? { ok: true, action, result: { id, provider, profileDir } } : nested;
    }

    if (action === 'launch_login') return launchLogin(body.id, { spawn: body.spawn === true });

    if (action === 'add' || action === 'upsert') {
      const provider = VALID_PROVIDERS.has(body.provider) ? body.provider : 'byok';
      const cat = CLI_CATALOG[provider];
      const authKind = body.authKind === 'byok-api' || provider === 'teci' || provider === 'byok'
        ? 'byok-api'
        : 'local-cli';
      const id = typeof body.id === 'string' && /^[a-zA-Z0-9_-]{2,64}$/.test(body.id.trim())
        ? body.id.trim()
        : `acc-${provider}-${crypto.randomBytes(3).toString('hex')}`;
      const existing = store.accounts.find((a) => a.id === id);
      const catalog = body.catalog === undefined ? existing?.catalog || null : catalogReading(body.catalog);
      if (body.catalog != null && !catalog) return { ok: false, status: 400, error: 'invalid_catalog_reading' };

      const label = String(body.label || cat?.label || `${provider.toUpperCase()} Account`).trim().slice(0, 80);
      const short = String(body.short || cat?.short || (provider === 'teci' ? 'TECI' : 'BYOK')).slice(0, 8).toUpperCase();
      const cliBin = authKind === 'local-cli'
        ? (typeof body.cliBin === 'string' && /^[a-zA-Z0-9._-]{1,32}$/.test(body.cliBin.trim())
            ? body.cliBin.trim()
            : (cat?.bin || null))
        : null;
      const quotaRemainingPct = typeof body.quotaRemainingPct === 'number'
        ? Math.max(0, Math.min(100, Math.round(body.quotaRemainingPct)))
        : (existing?.quotaRemainingPct ?? cat?.defaultQuotaPct ?? 100);
      const note = typeof body.note === 'string'
        ? body.note.trim().slice(0, 200)
        : (existing?.note || cat?.note || 'User-configured local account');

      const computerId = Object.prototype.hasOwnProperty.call(body, 'computerId')
        ? cleanComputerId(body.computerId || 'local')
        : (existing?.computerId || 'local');
      if (body.computerId && cleanComputerId(body.computerId) !== body.computerId) {
        return { ok: false, status: 400, error: 'invalid_computer_id' };
      }
      if (!computerExists(computerId)) return { ok: false, status: 404, error: 'computer_not_found' };
      if (computerId !== 'local' && (authKind !== 'local-cli' || !cat)) {
        return { ok: false, status: 400, error: 'remote_needs_cli', message: 'A subscription on another computer must be one of the four CLIs.' };
      }
      let profileDir = existing && (existing.computerId || 'local') === computerId ? (existing.profileDir || null) : null;
      if (Object.prototype.hasOwnProperty.call(body, 'profileDir')) {
        if (body.profileDir === null || body.profileDir === '') {
          profileDir = null;
        } else if (computerId === 'local') {
          profileDir = cleanProfileDir(body.profileDir);
          if (!profileDir || !isUsableProfileDir(profileDir)) {
            return { ok: false, status: 400, error: 'invalid_profile_dir' };
          }
        } else {
          profileDir = cleanRemoteProfileDir(body.profileDir);
          if (!profileDir) {
            return { ok: false, status: 400, error: 'invalid_profile_dir', message: 'On another computer the profile folder must start with / or ~/.' };
          }
        }
      }

      let secretKey = existing?._secretApiKey || null;
      if (typeof body.apiKey === 'string') {
        const trimmed = body.apiKey.trim();
        if (trimmed.length > 512 || /[\r\n\0]/.test(trimmed)) {
          return { ok: false, status: 400, error: 'invalid_api_key_format' };
        }
        secretKey = trimmed || null;
      }

      if (existing) {
        existing.catalog = catalog;
        maybeClearRecoveredLimit(existing, catalog);
        existing.provider = provider;
        existing.short = short;
        existing.label = label;
        existing.authKind = authKind;
        existing.cliBin = cliBin;
        if (typeof body.enabled === 'boolean') existing.enabled = body.enabled;
        if (typeof body.fallbackOnly === 'boolean') existing.fallbackOnly = body.fallbackOnly;
        existing.quotaRemainingPct = quotaRemainingPct;
        existing.note = note;
        existing.computerId = computerId;
        existing.profileDir = profileDir;
        existing._secretApiKey = secretKey;
        Object.assign(existing, accountPolicyFields({ ...existing, ...body }));
      } else {
        store.accounts.push({
          id,
          provider,
          short,
          label,
          authKind,
          cliBin,
          cliDetected: false,
          cliLocation: null,
          enabled: body.enabled !== false,
          fallbackOnly: body.fallbackOnly === true,
          catalog,
          health: 'unknown',
          quotaRemainingPct,
          lastCheckedAt: nowIso(),
          note,
          computerId,
          profileDir,
          limitedUntil: null,
          limitedReason: null,
          limitedResetText: null,
          _secretApiKey: secretKey,
          ...accountPolicyFields(body),
        });
      }

      detectedClis = detectAllLocalClis(detectionOptions);
      recomputeHealth({ localLlmReachable });
      return { ok: true, action: 'add', result: { id } };
    }

    if (action === 'update') {
      const acc = findAccount(body.id || body.provider);
      if (!acc) return { ok: false, status: 404, error: 'account_not_found' };
      if (typeof body.label === 'string' && body.label.trim()) acc.label = body.label.trim().slice(0, 80);
      if (body.catalog !== undefined) {
        const catalog = catalogReading(body.catalog);
        if (body.catalog !== null && !catalog) return { ok: false, status: 400, error: 'invalid_catalog_reading' };
        acc.catalog = catalog;
        maybeClearRecoveredLimit(acc, catalog);
      }
      if (typeof body.enabled === 'boolean') acc.enabled = body.enabled;
      if (typeof body.fallbackOnly === 'boolean') acc.fallbackOnly = body.fallbackOnly;
      if (typeof body.quotaRemainingPct === 'number') {
        acc.quotaRemainingPct = Math.max(0, Math.min(100, Math.round(body.quotaRemainingPct)));
      }
      if (typeof body.note === 'string') acc.note = body.note.trim().slice(0, 200);
      if (['planType','roleGrant','modelGrants','lastResort','creditsAllowed','creditBalanceRemaining','quotaWindows'].some(k => Object.hasOwn(body, k)))
        Object.assign(acc, accountPolicyFields({ ...acc, ...body }));
      if (Object.prototype.hasOwnProperty.call(body, 'profileDir')) {
        if (body.profileDir === null || body.profileDir === '') {
          acc.profileDir = null;
        } else if ((acc.computerId || 'local') !== 'local') {
          const nextDir = cleanRemoteProfileDir(body.profileDir);
          if (!nextDir) return { ok: false, status: 400, error: 'invalid_profile_dir' };
          acc.profileDir = nextDir;
        } else {
          const nextDir = cleanProfileDir(body.profileDir);
          if (!nextDir || !isUsableProfileDir(nextDir)) {
            return { ok: false, status: 400, error: 'invalid_profile_dir' };
          }
          acc.profileDir = nextDir;
        }
      }
      if (typeof body.authKind === 'string' && (body.authKind === 'local-cli' || body.authKind === 'byok-api')) {
        acc.authKind = body.authKind;
      }
      if (typeof body.apiKey === 'string') {
        const trimmed = body.apiKey.trim();
        if (trimmed.length > 512 || /[\r\n\0]/.test(trimmed)) {
          return { ok: false, status: 400, error: 'invalid_api_key_format' };
        }
        if (acc.provider === 'teci') {
          store.teciApiKey = trimmed || null;
          store.teciApiKeyUpdatedAt = nowIso();
        } else {
          acc._secretApiKey = trimmed || null;
        }
      }
      recomputeHealth({ localLlmReachable });
      return { ok: true, action: 'update', result: { id: acc.id, enabled: acc.enabled } };
    }

    if (action === 'toggle') {
      const acc = findAccount(body.id || body.provider);
      if (!acc) return { ok: false, status: 404, error: 'account_not_found' };
      acc.enabled = typeof body.enabled === 'boolean' ? body.enabled : !acc.enabled;
      recomputeHealth({ localLlmReachable });
      return { ok: true, action: 'toggle', result: { id: acc.id, enabled: acc.enabled } };
    }

    if (action === 'reorder') {
      if (Array.isArray(body.order)) {
        const byId = new Map(store.accounts.map((a) => [a.id, a]));
        const next = [];
        for (const id of body.order) {
          if (typeof id === 'string' && byId.has(id)) {
            next.push(byId.get(id));
            byId.delete(id);
          }
        }
        for (const rest of byId.values()) next.push(rest);
        store.accounts = next;
      } else {
        const idx = store.accounts.findIndex((a) => a.id === body.id || a.provider === body.provider);
        if (idx < 0) return { ok: false, status: 404, error: 'account_not_found' };
        let targetIdx = idx;
        if (body.direction === 'up') targetIdx = Math.max(0, idx - 1);
        else if (body.direction === 'down') targetIdx = Math.min(store.accounts.length - 1, idx + 1);
        else if (typeof body.toIndex === 'number') {
          targetIdx = Math.max(0, Math.min(store.accounts.length - 1, Math.round(body.toIndex)));
        }
        if (targetIdx !== idx) {
          const [moved] = store.accounts.splice(idx, 1);
          store.accounts.splice(targetIdx, 0, moved);
        }
      }
      return { ok: true, action: 'reorder', result: { failoverOrder: store.accounts.map((a) => a.id) } };
    }

    if (action === 'remove' || action === 'delete') {
      const idx = store.accounts.findIndex((a) => a.id === body.id);
      if (idx < 0) return { ok: false, status: 404, error: 'account_not_found' };
      if (store.accounts.length <= 1) {
        return { ok: false, status: 400, error: 'cannot_remove_last_account' };
      }
      const [removed] = store.accounts.splice(idx, 1);
      return { ok: true, action: 'remove', result: { id: removed.id } };
    }

    if (action === 'clear_limit' || action === 'clear-limit') {
      const acc = findAccount(body.id || body.provider);
      if (!acc) return { ok: false, status: 404, error: 'account_not_found' };
      acc.limitedUntil = null;
      acc.limitedMarkedAt = null;
      acc.limitedResetUnknown = false;
      acc.limitedReason = null;
      acc.limitedResetText = null;
      recomputeHealth({ localLlmReachable });
      return { ok: true, action: 'clear_limit', result: { id: acc.id, isLimited: false } };
    }

    if (
      action === 'add_custom_provider'
      || action === 'add-custom-provider'
      || action === 'upsert_custom_provider'
      || action === 'upsert-custom-provider'
    ) {
      if (!Array.isArray(store.customProviders)) store.customProviders = [];
      const rawKind = typeof body.kind === 'string' ? body.kind.trim().toLowerCase() : 'api-key';
      const kind = (rawKind === 'custom-cli' || rawKind === 'cli') ? 'custom-cli' : 'api-key';
      const id = typeof body.id === 'string' && /^[a-zA-Z0-9_-]{2,64}$/.test(body.id.trim())
        ? body.id.trim()
        : `custom-${crypto.randomBytes(4).toString('hex')}`;
      const existing = store.customProviders.find((c) => c.id === id) || null;
      const now = nowIso();

      let secretKey = existing?._secretApiKey || null;
      if (body.clearApiKey === true || body.apiKey === null || body.apiKey === '') {
        secretKey = null;
      } else if (typeof body.apiKey === 'string') {
        const trimmed = body.apiKey.trim();
        if (trimmed.length > 512 || /[\r\n\0]/.test(trimmed)) {
          return { ok: false, status: 400, error: 'invalid_api_key_format' };
        }
        secretKey = trimmed;
      }

      const preset = typeof body.preset === 'string' && body.preset.trim()
        ? body.preset.trim().slice(0, 40)
        : (existing?.preset || null);

      let entry;
      if (kind === 'custom-cli') {
        const command = typeof body.command === 'string'
          ? body.command.trim()
          : (existing?.command || '');
        if (!isSafeCliCommand(command)) {
          return { ok: false, status: 400, error: 'invalid_cli_command' };
        }
        const argsTemplate = Object.prototype.hasOwnProperty.call(body, 'argsTemplate')
          ? parseArgsTemplate(body.argsTemplate)
          : (existing?.argsTemplate ? [...existing.argsTemplate] : ['{prompt}']);
        if (!Array.isArray(argsTemplate)) {
          return { ok: false, status: 400, error: 'invalid_args_template' };
        }
        let envVarName = existing?.envVarName || null;
        if (Object.prototype.hasOwnProperty.call(body, 'envVarName')) {
          const rawEnv = typeof body.envVarName === 'string' ? body.envVarName.trim() : '';
          if (!rawEnv) {
            envVarName = null;
          } else if (!VALID_ENV_VAR_RE.test(rawEnv)) {
            return { ok: false, status: 400, error: 'invalid_env_var_name' };
          } else {
            envVarName = rawEnv;
          }
        }
        const model = typeof body.model === 'string' && body.model.trim()
          ? body.model.trim().slice(0, 128)
          : (existing?.model || path.basename(command));
        const label = String(body.label || existing?.label || command).trim().slice(0, 80) || command;
        entry = {
          id,
          kind: 'custom-cli',
          label,
          preset,
          protocol: 'custom-cli',
          baseUrl: null,
          model,
          models: normalizeCustomModelsList(body.models ?? existing?.models, model),
          command,
          argsTemplate,
          envVarName,
          enabled: typeof body.enabled === 'boolean' ? body.enabled : (existing ? existing.enabled : true),
          createdAt: existing?.createdAt || now,
          updatedAt: now,
          _secretApiKey: secretKey,
        };
      } else {
        const baseUrl = typeof body.baseUrl === 'string'
          ? body.baseUrl.trim()
          : (existing?.baseUrl || '');
        if (!isValidHttpUrl(baseUrl)) {
          return { ok: false, status: 400, error: 'invalid_base_url' };
        }
        const model = typeof body.model === 'string' && body.model.trim()
          ? body.model.trim().slice(0, 128)
          : (existing?.model || '');
        if (!model) {
          return { ok: false, status: 400, error: 'missing_model' };
        }
        const rawProto = typeof body.protocol === 'string' ? body.protocol.trim().toLowerCase() : (existing?.protocol || 'openai');
        const protocol = rawProto === 'anthropic' ? 'anthropic' : 'openai';
        const label = String(body.label || existing?.label || preset || model).trim().slice(0, 80) || model;
        entry = {
          id,
          kind: 'api-key',
          label,
          preset,
          protocol,
          baseUrl,
          model,
          models: normalizeCustomModelsList(body.models ?? existing?.models, model),
          command: null,
          argsTemplate: [],
          envVarName: null,
          enabled: typeof body.enabled === 'boolean' ? body.enabled : (existing ? existing.enabled : true),
          createdAt: existing?.createdAt || now,
          updatedAt: now,
          _secretApiKey: secretKey,
        };
      }

      if (existing) {
        const idx = store.customProviders.indexOf(existing);
        store.customProviders[idx] = entry;
      } else {
        store.customProviders.push(entry);
        if (store.customProviders.length > 64) store.customProviders.shift();
      }
      detectedExtraClis = detectExtraLocalClis(detectionOptions);
      return {
        ok: true,
        action: 'add_custom_provider',
        result: sanitizeCustomProvider(entry),
      };
    }

    if (
      action === 'remove_custom_provider'
      || action === 'remove-custom-provider'
      || action === 'delete_custom_provider'
      || action === 'delete-custom-provider'
    ) {
      if (!Array.isArray(store.customProviders)) store.customProviders = [];
      const targetId = typeof body.id === 'string' ? body.id.trim() : '';
      const idx = store.customProviders.findIndex((c) => c.id === targetId);
      if (idx < 0) return { ok: false, status: 404, error: 'custom_provider_not_found' };
      const [removed] = store.customProviders.splice(idx, 1);
      return {
        ok: true,
        action: 'remove_custom_provider',
        result: { id: removed.id },
      };
    }

    if (action === 'toggle_custom_provider' || action === 'toggle-custom-provider') {
      if (!Array.isArray(store.customProviders)) store.customProviders = [];
      const targetId = typeof body.id === 'string' ? body.id.trim() : '';
      const cp = store.customProviders.find((c) => c.id === targetId);
      if (!cp) return { ok: false, status: 404, error: 'custom_provider_not_found' };
      cp.enabled = typeof body.enabled === 'boolean' ? body.enabled : !cp.enabled;
      cp.updatedAt = nowIso();
      return {
        ok: true,
        action: 'toggle_custom_provider',
        result: sanitizeCustomProvider(cp),
      };
    }

    if (action === 'test') {
      detectHealth({ localLlmReachable });
      const target = body.id || body.provider ? findAccount(body.id || body.provider) : null;
      if ((body.id || body.provider) && !target) {
        return { ok: false, status: 404, error: 'account_not_found' };
      }
      const checked = target ? [target] : store.accounts;
      const results = checked.map((acc) => {
        const probe = driverProbes[acc.provider] || null;
        return {
          id: acc.id,
          provider: acc.provider,
          authKind: acc.authKind,
          cliDetected: acc.cliDetected,
          cliLocation: acc.cliLocation,
          driverVersion: probe?.version ?? null,
          driverProtocol: probe?.protocol ?? null,
          health: acc.health,
          ok: acc.health === 'healthy' || acc.health === 'fallback',
          checkedAt: probe?.checkedAt || acc.lastCheckedAt,
        };
      });
      return { ok: true, action: 'test', result: { tested: results } };
    }

    return { ok: false, status: 400, error: 'unknown_action' };
  }

  function isProviderEnabled(providerId) {
    if (providerId === 'ollama') return isByoLocalEnabled();
    const matching = store.accounts.filter((a) => a.provider === providerId && (a.computerId || 'local') === 'local');
    if (matching.length === 0) return true;
    return matching.some((a) => a.enabled);
  }

  function clampQuotaPct(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    return Math.max(0, Math.min(100, value));
  }

  function maybeClearRecoveredLimit(acc, catalog) {
    if (!acc || !acc.limitedUntil || catalog?.status !== 'ready') return false;
    const obsMs = Date.parse(catalog.observedAt || '');
    if (!Number.isFinite(obsMs)) return false;
    const markedMs = Date.parse(acc.limitedMarkedAt || '');
    if (Number.isFinite(markedMs) && obsMs <= markedMs) return false;
    const effective = accountQuotaForSummary({ ...acc, catalog, limitedUntil: null });
    if (effective !== null && effective <= 0) return false;
    acc.limitedUntil = null;
    acc.limitedMarkedAt = null;
    acc.limitedResetUnknown = false;
    acc.limitedReason = null;
    acc.limitedResetText = null;
    return true;
  }

  function accountQuotaForSummary(acc, { liveOnly = false, nowMs = Date.now() } = {}) {
    if (!acc || acc.catalog?.placeholder) return null;
    if (acc.needsSignIn || acc.catalog?.status === 'unavailable') return null;
    // Any currently rate-limited subscription has 0% usable capacity right now —
    // never let a stale 7d window (e.g. 82%) hide an active 5h or runtime limit.
    if (isAccountLimited(acc, nowMs)) return 0;
    if (acc.catalog) {
      const w = acc.catalog.windows && typeof acc.catalog.windows === 'object' ? acc.catalog.windows : null;
      const readings = [
        clampQuotaPct(acc.catalog.remainingPct),
        clampQuotaPct(w?.fiveHour?.remainingPct),
        clampQuotaPct(w?.sevenDay?.remainingPct),
      ].filter((v) => v !== null);
      if (readings.length > 0) return Math.min(...readings);
      return null;
    }
    if (liveOnly && acc.authKind === 'local-cli' && !acc.cliDetected) return null;
    return clampQuotaPct(acc.quotaRemainingPct);
  }

  function providerQuotaRemainingPct(providerId, { liveOnly = false, nowMs = Date.now(), fallback = null } = {}) {
    if (providerId === 'ollama') return null;
    if (providerId === 'teci' && liveOnly && !isTeciApiEnabled()) return null;
    const matching = store.accounts.filter((a) => !a.catalog?.placeholder && a.provider === providerId);
    if (matching.length === 0) {
      if (providerId === 'teci') {
        return clampQuotaPct(fallback) !== null ? Math.round(clampQuotaPct(fallback)) : 99;
      }
      return null;
    }
    const enabled = matching.filter((a) => a.enabled);
    if (enabled.length === 0) return null;
    const readings = [];
    for (const acc of enabled) {
      const pct = accountQuotaForSummary(acc, { liveOnly, nowMs });
      if (pct !== null) readings.push(pct);
    }
    if (readings.length === 0) return null;
    const avg = readings.reduce((sum, v) => sum + v, 0) / readings.length;
    return Math.max(0, Math.min(100, Math.round(avg)));
  }

  function selectActiveRoute(preferredProvider) {
    const enabled = store.accounts.filter((a) => a.enabled && (a.computerId || 'local') === 'local');
    const preferred = enabled.find((a) => a.provider === preferredProvider && a.health === 'healthy')
      || enabled.find((a) => a.provider === preferredProvider);
    if (preferred) return { id: preferred.id, provider: preferred.provider, health: preferred.health };
    const fallback = enabled.find((a) => a.health === 'healthy') || enabled[0] || null;
    return fallback ? { id: fallback.id, provider: fallback.provider, health: fallback.health } : null;
  }

  function markAccountLimited(accountId, options = {}) {
    return transaction(() => markLimit(accountId, options)).result || null;
  }

  function markLimit(accountId, { untilIso = null, reason = null, resetText = null, nowMs = Date.now() }) {
    const acc = store.accounts.find((a) => a.id === accountId);
    if (!acc) return { ok: false };
    const parsedMs = untilIso ? Date.parse(untilIso) : NaN;
    const retained = !acc.limitedResetUnknown ? Date.parse(acc.limitedUntil) : NaN;
    if (retained > nowMs && !(parsedMs > retained)) {
      return { ok: true, result: {
        id: acc.id, label: acc.label, limitedUntil: acc.limitedUntil,
        limitedResetText: acc.limitedResetText, limitedResetUnknown: false,
      } };
    }
    acc.limitedResetUnknown = !Number.isFinite(parsedMs) || parsedMs <= nowMs;
    const effectiveMs = acc.limitedResetUnknown ? nowMs + UNKNOWN_RESET_PROBE_MS : parsedMs;
    acc.limitedUntil = new Date(effectiveMs).toISOString();
    acc.limitedMarkedAt = new Date(nowMs).toISOString();
    acc.limitedReason = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 200) : 'Subscription limit reached';
    acc.limitedResetText = !acc.limitedResetUnknown && typeof resetText === 'string' && resetText.trim() ? resetText.trim().slice(0, 80) : null;
    recomputeHealth();
    return { ok: true, result: {
      id: acc.id,
      label: acc.label,
      limitedUntil: acc.limitedUntil,
      limitedResetUnknown: acc.limitedResetUnknown,
      limitedResetText: acc.limitedResetText,
      limitedReason: acc.limitedReason,
    } };
  }

  function markAccountNeedsSignIn(accountId) {
    const account = store.accounts.find((a) => a.id === accountId && a.authKind === 'local-cli');
    if (!account) return false;
    account.needsSignIn = true;
    recomputeHealth();
    save();
    return true;
  }

  function clearAccountLimit(accountId) {
    if (!store.accounts.some(a => a.id === accountId)) return false;
    return applyMutation({ action: 'clear_limit', id: accountId }).ok;
  }

  function listCliAccounts(provider, computerId = 'local', { nowMs = Date.now() } = {}) {
    const cid = computerId || 'local';
    clearExpiredLimits(nowMs);
    return store.accounts
      .filter((a) => !a.catalog?.placeholder && a.provider === provider && a.authKind === 'local-cli' && (a.computerId || 'local') === cid)
      .map((a) => ({
        id: a.id,
        label: a.label,
        provider: a.provider,
        computerId: cid,
        enabled: Boolean(a.enabled),
        health: a.enabled && a.needsSignIn ? 'needs-sign-in' : (a.catalog?.status === 'unavailable' ? 'unavailable' : a.health),
        needsSignIn: Boolean(a.needsSignIn),
        catalog: a.catalog || null,
        isLimited: isAccountLimited(a, nowMs),
        limitedUntil: isAccountLimited(a, nowMs) ? resetAt(a) : null,
        limitedResetText: isAccountLimited(a, nowMs) ? (a.limitedResetText || null) : null,
      }));
  }

  function validateCliAccount(provider, rawAccountId, computerId = 'local') {
    if (rawAccountId === undefined || rawAccountId === null) {
      return { ok: true, accountId: null, account: null };
    }
    const id = typeof rawAccountId === 'string' ? rawAccountId.trim() : '';
    if (!id || id.toLowerCase() === 'auto' || id.toLowerCase() === 'automatic') {
      return { ok: true, accountId: null, account: null };
    }
    if (provider === 'ollama' || provider === 'teci' || provider === 'custom') {
      return {
        ok: false,
        error: 'invalid_account',
        message: 'This provider does not use CLI subscriptions. Leave subscription set to Automatic.',
      };
    }
    const cid = computerId || 'local';
    const acc = store.accounts.find((a) => a.id === id);
    if (!acc || acc.authKind !== 'local-cli') {
      return {
        ok: false,
        error: 'account_not_found',
        message: 'That subscription does not exist. Choose an enabled subscription or Automatic.',
      };
    }
    if (acc.provider !== provider) {
      return {
        ok: false,
        error: 'account_vendor_mismatch',
        message: `Subscription "${acc.label}" is for ${acc.provider}, not ${provider}. Choose a ${provider} subscription or Automatic.`,
      };
    }
    if ((acc.computerId || 'local') !== cid) {
      return {
        ok: false,
        error: 'account_computer_mismatch',
        message: `Subscription "${acc.label}" belongs to another computer. Choose a subscription on this computer or Automatic.`,
      };
    }
    if (acc.catalog?.status === 'unavailable' || acc.catalog?.placeholder || acc.needsSignIn
        || (cid !== 'local' && !acc.profileDir?.trim())) {
      return { ok: false, error: 'account_unavailable', message: `Subscription "${acc.label}" is unavailable. Choose another subscription or Automatic.` };
    }
    if (!acc.enabled) {
      return {
        ok: false,
        error: 'account_disabled',
        message: `Subscription "${acc.label}" is disabled. Enable it in TELogins or choose Automatic.`,
      };
    }
    return {
      ok: true,
      accountId: acc.id,
      account: { id: acc.id, label: acc.label, profileDir: acc.profileDir || null },
    };
  }

  // Subscriptions are shared out by priority (their order in TELogins): with n switched-on
  // subscriptions the first has weight n, the next n-1 ... the last 1, so the top ones are used
  // most and the rest still take a share. Smooth weighted round-robin keeps the sequence even.
  // Peeking (reserve false) answers what the next launch would get without moving the rotation.
  const balanceState = new Map();
  function effectiveRemainingQuotaPct(acc) {
    const catPct = acc?.catalog?.remainingPct;
    if (typeof catPct === 'number' && Number.isFinite(catPct)) {
      return Math.max(0, Math.min(100, catPct));
    }
    const raw = acc?.quotaRemainingPct;
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      const placeholder = CLI_CATALOG[acc?.provider]?.defaultQuotaPct;
      // Ignore unprobed static per-provider placeholder defaults so cross-vendor
      // accounts without measured usage preserve priority-weighted round-robin.
      if (typeof placeholder === 'number' && raw === placeholder && !acc?.catalog?.checkedAt) {
        return null;
      }
      return Math.max(0, Math.min(100, raw));
    }
    return null;
  }

  function hasDivergentQuota(candidates) {
    let minQ = Infinity;
    let maxQ = -Infinity;
    for (const a of candidates) {
      const q = effectiveRemainingQuotaPct(a);
      if (q === null) return false;
      if (q < minQ) minQ = q;
      if (q > maxQ) maxQ = q;
    }
    return Number.isFinite(minQ) && Number.isFinite(maxQ) && (maxQ - minQ) >= 1;
  }

  function balancedChoice(key, candidates, ranked, reserve) {
    if (candidates.length === 0) return null;
    if (store.rotation === 'strict' || candidates.length === 1) return candidates[0];
    const current = balanceState.get(key) || new Map();
    const n = ranked.length;
    const useQuotaWeights = hasDivergentQuota(candidates);
    const scores = new Map();
    let total = 0;
    let best = null;
    let bestScore = -Infinity;
    for (const a of candidates) {
      const idx = ranked.indexOf(a);
      const priorityWeight = idx < 0 ? 1 : n - idx;
      const weight = useQuotaWeights
        ? (Math.max(1, Math.round(effectiveRemainingQuotaPct(a))) + priorityWeight * 0.01)
        : priorityWeight;
      total += weight;
      const score = (current.get(a.id) || 0) + weight;
      scores.set(a.id, score);
      if (score > bestScore) { bestScore = score; best = a; }
    }
    if (reserve) {
      const next = new Map(scores);
      next.set(best.id, scores.get(best.id) - total);
      balanceState.set(key, next);
    }
    return best;
  }

  // "Fallback only" and "last resort" subscriptions are reserved as final fallbacks whenever
  // any regular switched-on subscription is usable.
  function preferredPool(usable) {
    const main = usable.filter((a) => !a.fallbackOnly && !a.lastResort);
    if (main.length) return main;
    const nonLastResort = usable.filter((a) => !a.lastResort);
    return nonLastResort.length ? nonLastResort : usable;
  }

  /** The next subscription across all vendors on a computer, weighted by priority. */
  function pickBalancedCliAccount(computerId = 'local', { providers = null, excludeIds = [], nowMs = Date.now(), reserve = false } = {}) {
    const cid = computerId || 'local';
    clearExpiredLimits(nowMs);
    const excluded = new Set(Array.isArray(excludeIds) ? excludeIds : []);
    const ranked = store.accounts.filter((a) => a.authKind === 'local-cli' && canUseSubscription(a)
      && (a.computerId || 'local') === cid && (!providers || providers.includes(a.provider)));
    const usable = ranked.filter((a) => !isAccountLimited(a, nowMs) && !excluded.has(a.id));
    const chosen = balancedChoice(`*|${cid}`, preferredPool(usable), ranked, reserve);
    return chosen
      ? { provider: chosen.provider, account: { id: chosen.id, label: chosen.label, profileDir: chosen.profileDir || null } }
      : { provider: null, account: null };
  }

  /** Inspect eligible continuation routes in priority order, with a reset/probe hint when none can run. */
  function subscriptionContinuation(computerId, { provider, providers = Object.keys(CLI_CATALOG), excludeIds = [], nowMs = Date.now(), probeUnknown = false } = {}) {
    const excluded = new Set(excludeIds);
    const candidates = store.accounts.filter((a) => a.authKind === 'local-cli' && canUseSubscription(a) && a.computerId === computerId
      && providers.includes(a.provider));
    const usable = candidates.filter((a) => !excluded.has(a.id) && !continuationLimitBlocks(a, nowMs, probeUnknown));
    const sameProviderUsable = usable.filter((a) => a.provider === provider);
    const pool = preferredPool(sameProviderUsable.length ? sameProviderUsable : usable);
    const pickBestByQuota = (list) => {
      if (list.length <= 1 || !hasDivergentQuota(list)) return list[0] || null;
      return [...list].sort((a, b) => effectiveRemainingQuotaPct(b) - effectiveRemainingQuotaPct(a))[0];
    };
    const chosen = pickBestByQuota(pool);
    if (chosen) {
      return {
        provider: chosen.provider,
        account: { id: chosen.id, label: chosen.label, profileDir: chosen.profileDir || null },
      };
    }
    const resetTimes = candidates.map((a) => {
      const catalogReset = Date.parse(a.catalog?.status === 'limited' ? a.catalog.resetAt : '') || 0;
      const localReset = !a.limitedResetUnknown && Date.parse(a.limitedUntil) || 0;
      return Math.max(catalogReset, localReset);
    }).filter((ts) => ts > nowMs);
    const resetsAt = resetTimes.length ? new Date(Math.min(...resetTimes)).toISOString() : null;
    return { provider: null, account: null, resetsAt };
  }

  /** Switched-on CLI subscriptions without a current usage limit (every computer). */
  function usableCliAccountCount(nowMs = Date.now()) {
    return store.accounts.filter((a) => a.authKind === 'local-cli' && canUseSubscription(a) && !isAccountLimited(a, nowMs)).length;
  }

  /** Vendors in the order of their best usable subscription, so menus list those models first. */
  function providerPriority(nowMs = Date.now()) {
    const order = [];
    const cli = store.accounts.filter((a) => a.authKind === 'local-cli' && canUseSubscription(a));
    const add = (a) => { if (!order.includes(a.provider)) order.push(a.provider); };
    for (const a of cli) if (!a.fallbackOnly && !a.lastResort && !isAccountLimited(a, nowMs)) add(a);
    for (const a of cli) if (!isAccountLimited(a, nowMs)) add(a);
    for (const a of cli) add(a);
    return order;
  }

  function pickCliAccount(provider, preferredId = null, computerId = 'local', { excludeIds = [], nowMs = Date.now(), affinityId = null, reserve = false, probeUnknown = false } = {}) {
    const cid = computerId || 'local';
    clearExpiredLimits(nowMs);
    const excluded = new Set(Array.isArray(excludeIds) ? excludeIds : []);
    const all = store.accounts.filter((a) => a.provider === provider && a.authKind === 'local-cli'
      && (a.computerId || 'local') === cid);
    const enabled = all.filter((a) => canUseSubscription(a));
    const usable = enabled.filter((a) => !isAccountLimited(a, nowMs) && !excluded.has(a.id));

    if (preferredId) {
      const pinned = enabled.find((a) => a.id === preferredId) || null;
      if (!pinned) {
        return {
          known: all.length > 0,
          mode: 'pinned',
          pinnedUnavailable: true,
          needsSignIn: all.some((a) => a.id === preferredId && a.enabled && a.needsSignIn),
          account: null,
          alternativesCount: usable.length,
        };
      }
      if (continuationLimitBlocks(pinned, nowMs, probeUnknown)) {
        return {
          known: true,
          mode: 'pinned',
          limitedAccount: {
            id: pinned.id,
            label: pinned.label,
            limitedUntil: resetAt(pinned),
            limitedResetUnknown: pinned.limitedResetUnknown,
            limitedResetText: pinned.limitedResetText || null,
            limitedReason: pinned.limitedReason || null,
          },
          account: null,
          alternativesCount: usable.filter((a) => a.id !== pinned.id).length,
        };
      }
      return {
        known: true,
        mode: 'pinned',
        account: { id: pinned.id, label: pinned.label, profileDir: pinned.profileDir || null },
        alternativesCount: usable.filter((a) => a.id !== pinned.id).length,
      };
    }

    // A lead keeps the subscription its conversation is on while that one stays usable (its
    // conversation and prompt cache live there); otherwise the weighted rotation decides.
    const pool = preferredPool(usable);
    const affinity = affinityId ? pool.find((a) => a.id === affinityId) || null : null;
    const chosen = affinity || balancedChoice(`${provider}|${cid}`, pool, enabled, reserve);
    if (!chosen && enabled.length > 0) {
      const limitedList = enabled.filter((a) => isAccountLimited(a, nowMs));
      let soonest = null;
      for (const a of limitedList) {
        if (!soonest || (Date.parse(resetAt(a)) || Infinity) < (Date.parse(resetAt(soonest)) || Infinity)) soonest = a;
      }
      return {
        known: true,
        mode: 'auto',
        account: null,
        allLimited: limitedList.length === enabled.length,
        soonestReset: soonest ? {
          id: soonest.id,
          label: soonest.label,
          limitedUntil: resetAt(soonest),
          limitedResetUnknown: soonest.limitedResetUnknown,
          limitedResetText: soonest.limitedResetText || null,
        } : null,
      };
    }
    return {
      known: all.length > 0,
      mode: 'auto',
      account: chosen ? { id: chosen.id, label: chosen.label, profileDir: chosen.profileDir || null } : null,
      alternativesCount: Math.max(0, usable.length - (chosen ? 1 : 0)),
      needsSignIn: !chosen && all.some((a) => a.enabled && a.needsSignIn),
    };
  }

  function describeLeadAccount(provider, accountId = null, computerId = 'local', computerName = 'This computer', { affinityId = null } = {}) {
    const cid = computerId || 'local';
    if (provider === 'ollama') {
      return {
        accountId: null,
        mode: 'auto',
        label: 'BYO Local URL',
        effectiveId: null,
        effectiveLabel: 'BYO Local URL',
        isDefaultSignIn: false,
        isLimited: false,
        limitedUntil: null,
        limitedResetText: null,
      };
    }
    if (provider === 'teci' || provider === 'custom') {
      const lbl = provider === 'teci' ? 'TECI Offload' : 'Custom Agent';
      return {
        accountId: null,
        mode: 'auto',
        label: lbl,
        effectiveId: null,
        effectiveLabel: lbl,
        isDefaultSignIn: false,
        isLimited: false,
        limitedUntil: null,
        limitedResetText: null,
      };
    }
    if (accountId) {
      const acc = store.accounts.find((a) => a.id === accountId && a.authKind === 'local-cli'
        && a.provider === provider && (a.computerId || 'local') === cid);
      if (!acc) {
        return {
          accountId,
          mode: 'pinned',
          label: `${accountId} (unavailable)`,
          effectiveId: null,
          effectiveLabel: null,
          isDefaultSignIn: false,
          isLimited: false,
          limitedUntil: null,
          limitedResetText: null,
        };
      }
      const limited = isAccountLimited(acc);
      return {
        accountId: acc.id,
        mode: 'pinned',
        label: !acc.enabled
          ? `${acc.label} (disabled)`
          : (acc.needsSignIn ? `${acc.label} (needs sign-in)`
              : (limited ? `${acc.label} (limited)` : (acc.catalog?.status === 'unavailable' ? `${acc.label} (unavailable)` : acc.label))),
        effectiveId: canUseSubscription(acc) && !limited ? acc.id : null,
        effectiveLabel: acc.label,
        isDefaultSignIn: false,
        isLimited: limited,
        limitedUntil: limited ? resetAt(acc) : null,
        limitedResetUnknown: limited && Boolean(acc.limitedResetUnknown),
        limitedResetText: limited ? (acc.limitedResetText || null) : null,
      };
    }
    const picked = pickCliAccount(provider, null, cid, { affinityId });
    if (!picked.known) {
      const lbl = cid === 'local' ? 'Automatic' : `default sign-in on ${computerName}`;
      return {
        accountId: null,
        mode: 'auto',
        label: lbl,
        effectiveId: null,
        effectiveLabel: lbl,
        isDefaultSignIn: true,
        isLimited: false,
        limitedUntil: null,
        limitedResetText: null,
      };
    }
    if (picked.account) {
      return {
        accountId: null,
        mode: 'auto',
        label: `Automatic (${picked.account.label})`,
        effectiveId: picked.account.id,
        effectiveLabel: picked.account.label,
        isDefaultSignIn: false,
        isLimited: false,
        limitedUntil: null,
        limitedResetText: null,
      };
    }
    if (picked.allLimited) {
      const resetNote = picked.soonestReset?.limitedResetText
        ? `resets ${picked.soonestReset.limitedResetText}`
        : 'limited';
      return {
        accountId: null,
        mode: 'auto',
        label: `Automatic (${resetNote})`,
        effectiveId: null,
        effectiveLabel: null,
        isDefaultSignIn: false,
        isLimited: true,
        limitedUntil: picked.soonestReset?.limitedUntil || null,
        limitedResetUnknown: Boolean(picked.soonestReset?.limitedResetUnknown),
        limitedResetText: picked.soonestReset?.limitedResetText || null,
      };
    }
    return {
      accountId: null,
      mode: 'auto',
      label: store.accounts.some((a) => a.provider === provider && (a.computerId || 'local') === cid && a.enabled)
        ? 'Automatic (no available subscription)' : 'Automatic (all disabled)',
      effectiveId: null,
      effectiveLabel: null,
      isDefaultSignIn: false,
      isLimited: false,
      limitedUntil: null,
      limitedResetText: null,
    };
  }

  // Only the hub initializes persisted account health. Diagnostic clients use their own probes.
  if (!readOnly && !deferCliDiscovery) {
    // Keep diagnostics available if the folder is unwritable. Explicit edits
    // retry the atomic write and return its failure to the requesting client.
    applyMutation({ action: 'test' });
  }

  return {
    filePath,
    getApiUrl,
    isTeciApiEnabled,
    getByoLocalConfig,
    isByoLocalEnabled,
    getByoLocalUrl,
    getByoLocalModel,
    getConnectConfig,
    getEffectiveApiKey,
    getApiKeySource,
    getFilePermissions,
    setDriverProbes,
    getDriverProbes,
    recomputeHealth,
    refreshDetection,
    discoverLocalClis,
    getPublicSnapshot,
    getPublicCustomProviders,
    getCustomProviderWithSecret,
    applyMutation,
    isProviderEnabled,
    providerQuotaRemainingPct,
    selectActiveRoute,
    pickCliAccount,
    pickBalancedCliAccount,
    subscriptionContinuation,
    usableCliAccountCount,
    providerPriority,
    listCliAccounts,
    validateCliAccount,
    describeLeadAccount,
    markAccountLimited,
    clearAccountLimit,
    clearExpiredLimits,
    markAccountNeedsSignIn,
    isAccountLimited,
    presentAvailableModels,
    probeAccounts,
    launchLogin,
  };
}
