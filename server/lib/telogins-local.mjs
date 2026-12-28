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
import { CONSUMER_FALLBACK_CLI_BINS, getEnvValue, launchDisplayPath, normalizeCliVendor, validateExecutablePath } from './local-command.mjs';
import { parseLocalJson, readPrivateFile, replacePrivateFile, replacePrivateFileFast } from './local-json.mjs';
import os from 'node:os';
import { requiresTeciApiKey, TECI_API_SIGNUP_URL } from './api-client.mjs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { MACOS_FALLBACK_CLI_BINS, resolveLocalCommand, resolveLocalCommandAsync, spawnLocalCommand } from './local-command.mjs';
import { MODEL_SEED, launchModelId, leadingModels, strongEffort, codexSubscriptionOptions } from './model-catalog.mjs';
import { scrubSecrets } from './safety-guard.mjs';
import { createClaudeModelLookup } from './claude-subscription-models.mjs';
import { UNKNOWN_RESET_PROBE_MS } from './subscription-continuation.mjs';
import { effectiveUserHomeDir } from './state-migration.mjs';
import { deduplicateTeloginsPublicAccounts } from './workspace-isolation.mjs';

export const DEFAULT_TECI_API_URL = 'https://toolsenabled.ai/api/v1/teci';

export const CLI_CATALOG = {
  antigravity: {
    provider: 'antigravity',
    short: 'AGY',
    bin: 'agy',
    label: 'Antigravity (agy)',
    protocol: 'agy acp / -p',
    defaultQuotaPct: 76,
    note: 'Local user CLI via native ACP & headless subagent (no token reads)',
  },
  codex: {
    provider: 'codex',
    short: 'CDX',
    bin: 'codex',
    label: 'Codex CLI (codex)',
    protocol: 'codex app-server',
    defaultQuotaPct: 68,
    note: 'Local user subscription CLI — direct lead & frontier escalation',
  },
  grok: {
    provider: 'grok',
    short: 'GRK',
    bin: 'grok',
    label: 'Grok CLI (grok)',
    protocol: 'grok-cli',
    defaultQuotaPct: 89,
    note: 'Local user subscription CLI — fast parallel sweeps',
  },
  gemini: {
    provider: 'gemini', short: 'GEM', bin: 'gemini', label: 'Gemini CLI (gemini)', protocol: 'gemini-cli',
    defaultQuotaPct: 100,
    note: 'Local user subscription CLI in an isolated profile',
  },
  claude: {
    provider: 'claude',
    short: 'CLD',
    bin: 'claude',
    label: 'Claude Code (claude)',
    protocol: 'claude-code-cli',
    defaultQuotaPct: 54,
    note: 'Local user CLI session — deep architectural reasoning',
  },
};

function normalizeTeloginsProvider(raw) {
  if (typeof raw !== 'string') return '';
  const low = raw.trim().toLowerCase();
  if (low === 'agy') return 'antigravity';
  if (low === 'openai') return 'codex';
  if (low === 'anthropic') return 'claude';
  if (low === 'xai') return 'grok';
  return low;
}

const isKnownCliProvider = (p) => typeof p === 'string' && Object.hasOwn(CLI_CATALOG, normalizeTeloginsProvider(p));
const VALID_PROVIDERS = new Set(['antigravity', 'byok', 'claude', 'codex', 'custom', 'gemini', 'grok', 'ollama', 'teci']);
const PLAN_TYPES = new Set(['free', 'plus', 'pro', 'team', 'max']);
const ROLE_GRANTS = new Set(['both', 'lead', 'worker', 'none']);
const profileSlug = value => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);

function inferPlanType(a = {}) {
  if (PLAN_TYPES.has(a.planType) && a.planType !== 'free') return a.planType;
  const rawPlan = typeof a.plan === 'string' ? a.plan.trim().toLowerCase() : '';
  const noteLead = typeof a.note === 'string' ? a.note.split('·')[0].trim().toLowerCase() : '';
  for (const cand of [rawPlan, noteLead]) {
    if (!cand) continue;
    if (PLAN_TYPES.has(cand)) return cand;
    if (/\b(?:max|ultra)\b/.test(cand)) return 'max';
    if (/\b(?:team|business|enterprise)\b/.test(cand)) return 'team';
    if (/\b(?:pro|supergrok)\b/.test(cand)) return 'pro';
    if (/\bplus\b/.test(cand)) return 'plus';
    if (/\bfree\b/.test(cand)) return 'free';
  }
  return PLAN_TYPES.has(a.planType) ? a.planType : 'free';
}

function deriveQuotaWindows(a = {}) {
  const quota = a.quotaWindows && typeof a.quotaWindows === 'object' ? a.quotaWindows : {};
  const pct = value => Number.isFinite(Number(value)) ? Math.max(0, Math.min(100, Math.round(Number(value)))) : 0;
  const validDate = v => typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null;
  const explicitFive = pct(quota.fiveHourPct);
  const explicitSeven = pct(quota.sevenDayPct);
  const explicitReset = validDate(quota.resetAt);
  const cw = a.catalog && typeof a.catalog === 'object' && a.catalog.windows && typeof a.catalog.windows === 'object'
    ? a.catalog.windows : null;
  if (cw && explicitFive === 0 && explicitSeven === 0 && !explicitReset) {
    const fiveRem = Number.isFinite(Number(cw.fiveHour?.remainingPct)) ? Math.max(0, Math.min(100, Number(cw.fiveHour.remainingPct))) : null;
    const sevenRem = Number.isFinite(Number(cw.sevenDay?.remainingPct)) ? Math.max(0, Math.min(100, Number(cw.sevenDay.remainingPct))) : null;
    const derivedReset = validDate(cw.sevenDay?.resetAt) || validDate(cw.fiveHour?.resetAt) || validDate(a.catalog?.resetAt);
    return {
      fiveHourPct: fiveRem === null ? 0 : Math.round(100 - fiveRem),
      sevenDayPct: sevenRem === null ? 0 : Math.round(100 - sevenRem),
      resetAt: derivedReset,
    };
  }
  return { fiveHourPct: explicitFive, sevenDayPct: explicitSeven, resetAt: explicitReset };
}

function accountPolicyFields(a = {}) {
  const grants = a.modelGrants && typeof a.modelGrants === 'object' && !Array.isArray(a.modelGrants)
    ? Object.fromEntries(Object.entries(a.modelGrants).filter(([model, role]) => model && ROLE_GRANTS.has(role)).slice(0, 100)) : {};
  const isLastResort = a.lastResort === true || a.fallbackOnly === true;
  return {
    planType: inferPlanType(a),
    roleGrant: ROLE_GRANTS.has(a.roleGrant) ? a.roleGrant : 'both',
    modelGrants: grants,
    fallbackOnly: isLastResort,
    lastResort: isLastResort,
    creditsAllowed: a.creditsAllowed === true,
    creditBalanceRemaining: Number.isFinite(Number(a.creditBalanceRemaining)) ? Math.max(0, Number(a.creditBalanceRemaining)) : 0,
    quotaWindows: deriveQuotaWindows(a),
  };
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
    defaultModel: leadingModels('antigravity', MODEL_SEED.vendors.antigravity)[0].id,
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
  const home = effectiveUserHomeDir();
  if (home && filePath.startsWith(home)) {
    const rel = filePath.slice(home.length);
    return `~${rel.startsWith('/') || rel.startsWith('\\') ? rel : `/${rel}`}`;
  }
  return filePath;
}

// Why a subscription reads unavailable, in a few plain words, or null when it is available or no reason is
// known. The account manager stores the reason in the catalog, or as the middle part of the account note
// ("plan · reason · usage"). Only short plain words are shown; anything else is left out.
const UNAVAILABLE_REASON_WORDS = new Map([
  ['unauthenticated', 'signed out'],
  ['expired', 'sign-in expired'],
]);

export function accountUnavailableReason(acc) {
  if (!acc || acc.catalog?.status !== 'unavailable' || acc.catalog?.placeholder) return null;
  const plain = (value) => {
    const text = typeof value === 'string' ? scrubSecrets(value).replace(/_/g, ' ').trim().toLowerCase() : '';
    if (/\[redacted/i.test(text)) return '';
    if (!text || text.length > 40 || !/^[a-z0-9 ,.()'-]+$/.test(text) || text === 'probe unavailable') return '';
    return UNAVAILABLE_REASON_WORDS.get(text) || text;
  };
  const parts = typeof acc.note === 'string' ? acc.note.split('\u00b7').map((part) => part.trim()) : [];
  return plain(acc.catalog.reason) || plain(parts.length >= 3 ? parts[1] : '') || null;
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

const CONSUMER_FALLBACK_CLI_SET = new Set(CONSUMER_FALLBACK_CLI_BINS);

function getEnvPathValue(env = process.env, platform = process.platform) {
  return getEnvValue(env, 'PATH', platform);
}

function cliCacheKey(binName, pathEnv, {
  platform = process.platform,
  homeEnv = '',
  userProfileEnv = '',
  localAppDataEnv = '',
  appDataEnv = '',
  systemApplicationsDir,
  applicationsDirs,
  systemBinDirs,
  optDirs,
  usrShareDirs,
} = {}) {
  if (CONSUMER_FALLBACK_CLI_SET.has(binName)) {
    if (platform === 'darwin') {
      const appScope = Array.isArray(applicationsDirs)
        ? applicationsDirs.join(',')
        : (systemApplicationsDir !== undefined ? String(systemApplicationsDir ?? '') : '/Applications');
      const binScope = Array.isArray(systemBinDirs) ? systemBinDirs.join(',') : 'default';
      return `${platform}\0${pathEnv}\0${binName}\0${homeEnv || ''}\0${appScope}\0${binScope}`;
    }
    if (platform === 'linux') {
      const optScope = Array.isArray(optDirs) ? optDirs.join(',') : 'default';
      const shareScope = Array.isArray(usrShareDirs) ? usrShareDirs.join(',') : 'default';
      const binScope = Array.isArray(systemBinDirs) ? systemBinDirs.join(',') : 'default';
      return `${platform}\0${pathEnv}\0${binName}\0${homeEnv || ''}\0${optScope}\0${shareScope}\0${binScope}`;
    }
    if (platform === 'win32') {
      return `${platform}\0${pathEnv}\0${binName}\0${userProfileEnv || ''}\0${localAppDataEnv || ''}\0${appDataEnv || ''}`;
    }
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
    optDirs: options?.optDirs,
    usrShareDirs: options?.usrShareDirs,
  };
  const ttlMs = typeof options?.ttlMs === 'number' ? options.ttlMs : CLI_PATH_CACHE_TTL_MS;
  const nowMs = typeof options?.nowMs === 'number' ? options.nowMs : Date.now();
  const bypassCache = Boolean(options?.bypassCache);
  const pathEnv = getEnvPathValue(env, platform);
  const homeEnv = getEnvValue(env, 'HOME', platform);
  const userProfileEnv = platform === 'win32' ? getEnvValue(env, 'USERPROFILE', 'win32') : '';
  const localAppDataEnv = platform === 'win32' ? getEnvValue(env, 'LOCALAPPDATA', 'win32') : '';
  const appDataEnv = platform === 'win32' ? getEnvValue(env, 'APPDATA', 'win32') : '';
  const key = cliCacheKey(binName, pathEnv, { ...lookupOpts, homeEnv, userProfileEnv, localAppDataEnv, appDataEnv });

  if (!bypassCache) {
    const cached = cliPathCache.get(key);
    if (cached && (options?.cacheOnly || cached.expiresAt > nowMs)) {
      return { ...cached.value };
    }
    if (cached) cliPathCache.delete(key);
  }

  if (options?.cacheOnly) return { bin: binName, installed: false, location: null };
  const result = resolveLocalCommand(binName, env, lookupOpts);
  const displayLoc = launchDisplayPath(result);
  const entry = {
    bin: binName,
    installed: Boolean(result),
    location: displayLoc ? sanitizeDisplayPath(displayLoc) : null,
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
  optDirs,
  usrShareDirs,
  bins,
  timeoutMs = DEFAULT_CLI_REFRESH_TIMEOUT_MS,
  ttlMs = CLI_PATH_CACHE_TTL_MS,
  statImpl = fsp.stat,
  lstatImpl = fsp.lstat,
  realpathImpl = fsp.realpath,
  readdirImpl = fsp.readdir,
  accessImpl = fsp.access,
  readFileImpl = fsp.readFile,
} = {}) {
  const started = Date.now();
  const hasExplicitEnv = Boolean(env && typeof env === 'object');
  const baseEnv = hasExplicitEnv ? env : (pathEnv !== undefined ? { PATH: String(pathEnv || '') } : process.env);
  const effectivePathEnv = pathEnv !== undefined ? String(pathEnv || '') : getEnvPathValue(baseEnv, platform);
  const homeEnv = getEnvValue(baseEnv, 'HOME', platform);
  const userProfileEnv = platform === 'win32' ? getEnvValue(baseEnv, 'USERPROFILE', 'win32') : '';
  const localAppDataEnv = platform === 'win32' ? getEnvValue(baseEnv, 'LOCALAPPDATA', 'win32') : '';
  const appDataEnv = platform === 'win32' ? getEnvValue(baseEnv, 'APPDATA', 'win32') : '';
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
  const safeEnv = {
    PATH: liveDirs.join(pathDelim),
    ...(homeEnv ? { HOME: homeEnv } : {}),
    ...(userProfileEnv ? { USERPROFILE: userProfileEnv } : {}),
    ...(localAppDataEnv ? { LOCALAPPDATA: localAppDataEnv } : {}),
    ...(appDataEnv ? { APPDATA: appDataEnv } : {}),
  };
  const operations = { stat: statImpl, lstat: lstatImpl, realpath: realpathImpl, readdir: readdirImpl, access: accessImpl, readFile: readFileImpl };
  async function read(operation, name, arg) {
    const dir = operation === 'readdir' ? name : path.dirname(name);
    if (stalledDirs.has(dir)) {
      if (operation === 'readdir') return [];
      throw Object.assign(new Error('Unavailable PATH directory'), { code: 'ENOENT' });
    }
    const call = arg !== undefined ? operations[operation](name, arg) : operations[operation](name);
    const probe = await withProbeTimeout(call, timeoutMs);
    if (probe.timedOut) {
      stalledDirs.add(dir);
      if (operation === 'readdir') return [];
      throw Object.assign(new Error('Path probe timed out'), { code: 'ENOENT' });
    }
    if (probe.error) {
      if (operation === 'stat' || operation === 'lstat') return undefined;
      if (operation === 'readdir') return [];
      throw Object.assign(new Error('Unreadable command candidate'), { code: 'EACCES' });
    }
    return probe.value;
  }

  const lookupOpts = { platform, systemApplicationsDir, applicationsDirs, systemBinDirs, optDirs, usrShareDirs };
  async function probeSingleBin(binName) {
    const launch = await resolveLocalCommandAsync(binName, safeEnv, read, lookupOpts);
    if (launch) launches.set(binName, launch);
    const displayLoc = launchDisplayPath(launch);
    const entry = {
      bin: binName, installed: Boolean(launch),
      location: displayLoc ? sanitizeDisplayPath(displayLoc) : null,
    };
    setCliCacheEntry(
      cliCacheKey(binName, effectivePathEnv, { ...lookupOpts, homeEnv, userProfileEnv, localAppDataEnv, appDataEnv }),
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

function normalizeMaxConcurrentRequests(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return null;
  return Math.min(128, Math.floor(n));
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
      maxConcurrentRequests: normalizeMaxConcurrentRequests(raw.maxConcurrentRequests),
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
    maxConcurrentRequests: normalizeMaxConcurrentRequests(raw.maxConcurrentRequests),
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
  const cliOrder = ['antigravity', 'claude', 'codex', 'grok'];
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
      userDisabled: false,
      mode: 'self-hosted',
      relayUrl: '',
      updatedAt: null,
    },
    accounts: defaultAccounts(detected, checkedAt),
    customProviders: [],
    cliOverrides: {},
  };
}

const USAGE_WINDOW_KEYS = ['fiveHour', 'sevenDay'];

function activeModelHolds(raw) {
  return Object.fromEntries(Object.entries(raw || {}).filter(([model, until]) =>
    /^[-\w.]{1,128}$/.test(model) && Number.isFinite(until) && until > Date.now()));
}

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
  // The short probe reason is the only source shown to people; raw errors are kept scrubbed for diagnosis and a stored
  // placeholder is never promoted to a reason.
  const keptText = (v) => (typeof v === 'string' && v.trim() ? scrubSecrets(v.trim()).slice(0, 240) : null);
  const storedUnavailable = keptText(raw.unavailableReason);
  const rawDetail = keptText(raw.reason) || keptText(raw.error)
    || (storedUnavailable && storedUnavailable !== 'probe_unavailable' ? storedUnavailable : null);
  return {
    status: raw.status,
    placeholder: raw.placeholder === true && raw.status === 'unavailable',
    reason: typeof raw.reason === 'string' && raw.reason.trim() ? scrubSecrets(raw.reason.trim()).slice(0, 40) : null,
    unavailableReason: raw.status === 'unavailable' ? (rawDetail || 'probe_unavailable') : null,
    resetAt: safeDate(raw.resetAt),
    observedAt: safeDate(raw.observedAt),
    remainingPct: pct(raw.remainingPct),
    windows,
    ...(Array.isArray(raw.codexOptions) ? {
      codexOptions: codexSubscriptionOptions(raw.codexOptions),
      codexOptionsAt: safeDate(raw.codexOptionsAt),
    } : {}),
    ...(Array.isArray(raw.models) ? {models: raw.models.filter(m => typeof m === 'string' && m.length <= 128)} : {}),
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
    userDisabled: rawConnect.userDisabled === true,
    mode: rawConnect.mode === 'managed' ? 'managed' : 'self-hosted',
    relayUrl,
    updatedAt: typeof rawConnect.updatedAt === 'string' ? rawConnect.updatedAt : null,
  };

  let accounts = base.accounts;
  if (Array.isArray(raw.accounts) && raw.accounts.length > 0) {
    accounts = raw.accounts
      .filter((a) => a && typeof a === 'object' && typeof a.id === 'string' && a.id.trim())
      .map((a) => {
        const normRawProv = normalizeTeloginsProvider(a.provider);
        const provider = VALID_PROVIDERS.has(normRawProv) ? normRawProv : 'byok';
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
          fallbackOnly: a.fallbackOnly === true || a.lastResort === true,
          priorityUserManaged: a.priorityUserManaged === true,
          catalog: catalogReading(a.catalog),
          modelCreditHolds: activeModelHolds(a.modelCreditHolds),
          health: typeof a.health === 'string' ? a.health : 'unknown',
          quotaRemainingPct: Number.isFinite(Number(a.catalog?.remainingPct))
            ? Math.max(0, Math.min(100, Math.round(Number(a.catalog.remainingPct))))
            : (typeof a.quotaRemainingPct === 'number'
              ? Math.max(0, Math.min(100, Math.round(a.quotaRemainingPct)))
              : (cat?.defaultQuotaPct ?? 100)),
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

  const cliOverrides = {};
  if (raw.cliOverrides && typeof raw.cliOverrides === 'object' && !Array.isArray(raw.cliOverrides)) {
    for (const [prov, row] of Object.entries(raw.cliOverrides)) {
      if (!isKnownCliProvider(prov) || !row || typeof row !== 'object') continue;
      const p = typeof row.path === 'string' ? row.path.trim() : '';
      if (!p || p.length > 512 || SHELL_METACHAR_RE.test(p)) continue;
      cliOverrides[prov] = {
        path: p,
        bin: typeof row.bin === 'string' && row.bin.trim() ? row.bin.trim().slice(0, 64) : CLI_CATALOG[prov].bin,
        source: typeof row.source === 'string' ? row.source.trim().slice(0, 64) : 'configured',
        addedAt: typeof row.addedAt === 'string' ? row.addedAt : null,
      };
    }
  }

  const removedSynced = Array.isArray(raw.removedSynced)
    ? raw.removedSynced
      .filter((row) => row && typeof row.provider === 'string' && typeof row.label === 'string' && row.label.trim())
      .map((row) => ({
        provider: row.provider.trim().toLowerCase().slice(0, 32),
        label: row.label.trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 200),
        removedAt: typeof row.removedAt === 'string' ? row.removedAt : null,
      }))
      .slice(-256)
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
    cliOverrides,
    removedSynced,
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
  getModelLists = () => null,                // the hub's list of models (model-lists.mjs)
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
  // Another process (the hub, an MCP connector, a second client) can change the settings file while this store is
  // open. Remember which version of the file this copy came from, so reads and changes start from the latest file.
  function settingsFileSignature() {
    try {
      const st = fs.statSync(accessPath(filePath));
      // Only a regular file is a settings version. Anything else (missing, a folder in its place) is a storage
      // problem that the next save reports; the copy in memory stays as it is.
      return st.isFile() ? `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}` : null;
    } catch {
      return null;
    }
  }
  let loadedSignature = settingsFileSignature();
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
  let storeRev = 1;
  let lastDiskCheckMs = 0;
  let refreshDepth = 0;
  const modelListAccountsCache = new Map();
  const strongModelCache = new Map();
  let publicSnapshotCache = null;
  function bumpStoreRev() {
    storeRev += 1;
    modelListAccountsCache.clear();
    strongModelCache.clear();
    publicSnapshotCache = null;
  }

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
      maxConcurrentRequests: normalizeMaxConcurrentRequests(cp.maxConcurrentRequests),
      enabled: Boolean(cp.enabled),
      hasApiKey: Boolean(cp._secretApiKey),
      apiKeyMasked: maskSecret(cp._secretApiKey),
      createdAt: cp.createdAt || null,
      updatedAt: cp.updatedAt || null,
    };
  }

  // What the entries are called. The hub gives those of local model servers the name of the model that runs there now.
  let nameCustomProviders = (entries) => entries;
  function setCustomProviderNames(name) {
    nameCustomProviders = name;
    bumpStoreRev();
  }

  function getPublicCustomProviders() {
    if (!Array.isArray(store.customProviders)) store.customProviders = [];
    return nameCustomProviders(store.customProviders.map(sanitizeCustomProvider));
  }

  function getCustomProviderWithSecret(id) {
    if (!id || typeof id !== 'string') return null;
    const found = (store.customProviders || []).find((c) => c.id === id.trim());
    if (!found) return null;
    return {
      ...getPublicCustomProviders().find((c) => c.id === found.id),
      apiKey: found._secretApiKey || null,
    };
  }

  function setDriverProbes(probes) {
    if (!probes || typeof probes !== 'object') return;
    driverProbes = { ...driverProbes, ...probes };
    bumpStoreRev();
  }

  function getDriverProbes() {
    return structuredClone(driverProbes);
  }

  function invalidateSnapshotCache() {
    publicSnapshotCache = null;
  }

  function save({ fast = false } = {}) {
    const serialized = JSON.stringify(store, null, 2);
    if (fast) replacePrivateFileFast(filePath, serialized, accessPath);
    else replacePrivateFile(filePath, serialized, accessPath);
    loadedSignature = settingsFileSignature();
    lastDiskCheckMs = Date.now();
    bumpStoreRev();
  }

  // Reread the settings file when another process changed it since this copy was loaded or saved. A file that
  // cannot be read now is treated like one that could not be read at startup: changes are refused until it is
  // readable again, and it is never overwritten.
  function refreshFromDisk({ force = false } = {}) {
    const nowMs = Date.now();
    if (!force && !process.env.NODE_TEST_CONTEXT && (nowMs - lastDiskCheckMs) < 250) return;
    lastDiskCheckMs = nowMs;
    const signature = settingsFileSignature();
    if (!signature || signature === loadedSignature) return;
    loadedSignature = signature;
    try {
      store = loadSettings();
      unreadableSettings = false;
      bumpStoreRev();
    } catch (error) {
      if (error.code !== 'ENOENT') unreadableSettings = true;
    }
  }

  function transaction(edit, { fast = false } = {}) {
    if (readOnly) return { ok: false, status: 403, error: 'read_only_store', message: 'This diagnostic account store is read-only.' };
    refreshFromDisk({ force: true });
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
        save({ fast });
      } catch {
        return { ok: false, status: 503, error: 'account_settings_not_saved',
          message: 'Could not save account settings. Check the state folder and try again.' };
      }
      committed = true;
      if (result.action === 'set_rotation') balanceState.clear();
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
      userDisabled: store.connect?.userDisabled === true,
      mode: store.connect?.mode === 'managed' ? 'managed' : 'self-hosted',
      relayUrl: store.connect?.relayUrl || '',
      maxConnections: 10,
      monthlyPriceUsd: 0,
      planLabel: 'TEHarness Connect (Free up to 10 devices · self-hosted relay free)',
      updatedAt: store.connect?.updatedAt || null,
    };
  }

  const includesModel = createClaudeModelLookup();

  function launchAccount(account) {
    let profileDir = account.profileDir || null;
    if (profileDir && account.provider === 'claude' && (account.computerId || 'local') === 'local') {
      // Alt+A enrolls a HOME and used its .claude subdirectory for sign-in.
      // Explicit CLI config directories are already the profile used by the CLI.
      const nested = path.join(profileDir, '.claude');
      const managedRoot = path.join(dir, 'cli-profiles', 'claude');
      const managed = path.relative(managedRoot, path.dirname(profileDir)) === '';
      const directCatalog = path.join(profileDir, 'cache', 'model-catalog');
      if (managed ? fs.existsSync(nested) || !fs.existsSync(directCatalog)
        : !fs.existsSync(directCatalog) && fs.existsSync(path.join(nested, 'cache', 'model-catalog'))) profileDir = nested;
    }
    return { id: account.id, label: account.label, profileDir };
  }

  function currentCodexOptions(account, now) {
    const catalog = account.catalog;
    const age = now - Date.parse(catalog?.codexOptionsAt);
    return age >= -60_000 && age <= 3_600_000 ? (catalog.codexOptions || []) : [];
  }

  function offeredCodexOptions(now = Date.now()) {
    const options = new Map();
    for (const account of store.accounts) {
      if (account.provider !== 'codex' || !account.enabled || account.needsSignIn || account.catalog?.status === 'unavailable') continue;
      for (const option of currentCodexOptions(account, now)) {
        if (!options.has(option.id)) options.set(option.id, option);
      }
    }
    return [...options.values()];
  }

  /** The accounts whose programs may be asked for their models, in the user's order. */
  function modelListAccounts(vendor) {
    const key = `${vendor}|${storeRev}`;
    const hit = modelListAccountsCache.get(key);
    if (hit) return hit;
    const result = store.accounts
      .filter((account) => account.provider === vendor && account.authKind === 'local-cli' && (account.computerId || 'local') === 'local')
      .map((account) => ({ id: account.id, profileDir: launchAccount(account).profileDir, enabled: account.enabled && !account.needsSignIn }));
    if (modelListAccountsCache.size > 32) modelListAccountsCache.clear();
    modelListAccountsCache.set(key, result);
    return result;
  }

  /** The strongest model that a vendor offers now, of one account or of all, as its program is given it. */
  function strongModel(provider, account = null) {
    const vendor = provider === 'gemini' ? 'antigravity' : provider;
    const lists = getModelLists();
    const listRev = typeof lists?.getRevision === 'function' ? lists.getRevision() : 0;
    const cacheKey = `${vendor}|${account?.id || ''}|${storeRev}|${listRev}`;
    const hit = strongModelCache.get(cacheKey);
    if (hit) return hit;
    const rows = lists?.catalog(vendor).models || MODEL_SEED.vendors[vendor] || [];
    const own = account && lists ? rows.filter((row) => lists.accountOffers(vendor, account.id, row.id) !== false) : rows;
    const row = leadingModels(vendor, own.length ? own : rows)[0];
    const result = !row
      ? { model: null, effort: null }
      : (() => {
          const effort = strongEffort(row);
          return row.effortInModelId ? { model: launchModelId(row, effort), effort: null } : { model: row.id, effort };
        })();
    if (strongModelCache.size > 128) strongModelCache.clear();
    strongModelCache.set(cacheKey, result);
    return result;
  }

  function modelSupport(account, model, now) {
    if (account.provider !== 'claude' && model && getModelLists()?.accountOffers(account.provider, account.id, model) === false) return false;
    if (account.provider === 'codex' && model) {
      // A managed account can answer definitively for ordinary versioned Codex models.
      if (Array.isArray(account.catalog?.codexOptions) && Array.isArray(account.catalog.models)
          && /^gpt-[0-9]+(?:\.[0-9]+)?-[a-z]+$/.test(model)) {
        const age = now - Date.parse(account.catalog.codexOptionsAt);
        return age >= -60_000 && age <= 3_600_000 && account.catalog.models.includes(model);
      }
      if (currentCodexOptions(account, now).some(entry => entry.id === model)) return true;
      if (store.accounts.some(a => a.provider === 'codex' && a.catalog?.codexOptions?.some(entry => entry.id === model))) return false;
    }
    // An Antigravity account that rejected this model id (it does not offer it) is skipped for that model until its hold ends.
    if (account.provider === 'antigravity' && model) return activeModelHolds(account.modelCreditHolds)[model] ? false : null;
    if (account.provider !== 'claude' || !model) return null;
    return includesModel({...account, profileDir: launchAccount(account).profileDir}, model, now);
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
        const ov = isKnownCliProvider(acc.provider) && store.cliOverrides && Object.hasOwn(store.cliOverrides, acc.provider)
          ? store.cliOverrides[acc.provider]
          : null;
        const det = ov?.path
          ? { installed: true, location: sanitizeDisplayPath(ov.path) }
          : (acc.cliBin
              ? (detectedClis[acc.provider] || detectCliOnPath(acc.cliBin, detectionOptions))
              : { installed: false, location: null });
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
      const unifiedLastResort = Boolean(acc.lastResort || acc.fallbackOnly);
      acc.lastResort = unifiedLastResort;
      acc.fallbackOnly = unifiedLastResort;
      acc.planType = inferPlanType(acc);
      acc.quotaWindows = deriveQuotaWindows(acc);
    }
  }

  function applyCliOverridesToDetected() {
    const overrides = store?.cliOverrides && typeof store.cliOverrides === 'object' ? store.cliOverrides : {};
    for (const [prov, ov] of Object.entries(overrides)) {
      if (!isKnownCliProvider(prov) || !ov?.path) continue;
      const loc = sanitizeDisplayPath(ov.path);
      detectedClis[prov] = {
        bin: ov.bin || CLI_CATALOG[prov].bin,
        installed: true,
        location: loc,
        configuredPath: ov.path,
        source: ov.source || 'configured',
      };
      if (prov === 'gemini') {
        const idx = detectedExtraClis.findIndex((c) => c.id === 'gemini');
        if (idx >= 0) detectedExtraClis[idx] = { ...detectedExtraClis[idx], installed: true, location: loc };
      }
    }
  }

  function detectHealth({ localLlmReachable = false } = {}) {
    detectedClis = detectAllLocalClis(detectionOptions);
    detectedExtraClis = detectExtraLocalClis(detectionOptions);
    applyCliOverridesToDetected();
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
    applyCliOverridesToDetected();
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
    const listRev = typeof getModelLists()?.getRevision === 'function' ? getModelLists().getRevision() : 0;
    const secBucket = Math.floor(Date.now() / 1000);
    const snapKey = `${storeRev}|${listRev}|${localLlmReachable ? 1 : 0}|${byoLocalReachable ? 1 : 0}|${teciApiReachable}|${teciApiAuthError || ''}|${secBucket}`;
    if (publicSnapshotCache && publicSnapshotCache.key === snapKey) return publicSnapshotCache.value;
    recomputeHealth({ localLlmReachable, teciApiReachable, teciApiAuthError });
    const effectiveKey = getEffectiveApiKey();
    const accounts = deduplicateTeloginsPublicAccounts(store.accounts.filter((acc) => !acc.catalog?.placeholder).map((acc, idx) => {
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
        unavailableReason: accountUnavailableReason(acc),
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
        lastResort: Boolean(acc.lastResort || acc.fallbackOnly),
        priorityUserManaged: Boolean(acc.priorityUserManaged),
        creditsAllowed: Boolean(acc.creditsAllowed),
        creditBalanceRemaining: acc.creditBalanceRemaining || 0,
        quotaWindows: { ...(acc.quotaWindows || {}) },
      };
    }));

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

    const snapshot = {
      localOnly: true,
      phoneHomeByDefault: false,
      readsVendorOAuth: false,
      storageMode: getFilePermissions() || (process.platform === 'win32' ? 'Windows ACL' : '0600'),
      detectedClis: enrichedClis,
      detectedExtraClis: extraClisSnapshot,
      customProviders,
      cliOverrides: getCliOverrides(),
      doctorModelTiers: Object.fromEntries(
        Object.entries(CLI_CATALOG).map(([prov, meta]) => [
          prov,
          strongModel(meta.provider),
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
        tierLabel: '$0 Free Research Preview (Opt-In, Hosted TECI at toolsenabled.ai)',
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
    publicSnapshotCache = { key: snapKey, value: snapshot };
    return snapshot;
  }

  function isManagedSyncedAccount(a) {
    return Boolean(a && a.authKind === 'local-cli' && /^(?:tl-|trs-[0-9a-f])/i.test(String(a.id || '')));
  }

  function normSyncedLabel(a) {
    return String(a?.label || '').trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 200);
  }

  function removedSyncedMatch(body) {
    if (!/^(?:tl-|trs-[0-9a-f])/i.test(String(body?.id || ''))) return false;
    const provider = normalizeTeloginsProvider(body.provider);
    const label = normSyncedLabel(body);
    return Boolean(label) && (store.removedSynced || []).some((r) => r.provider === provider && r.label === label);
  }

  function clearRemovedSynced(body) {
    const provider = normalizeTeloginsProvider(body?.provider);
    const label = normSyncedLabel(body);
    if (!label) return;
    store.removedSynced = (store.removedSynced || []).filter((r) => !(r.provider === provider && r.label === label));
  }

  function syncedIdentitySiblings(acc) {
    if (!isManagedSyncedAccount(acc)) return [];
    const lbl = normSyncedLabel(acc);
    if (!lbl) return [];
    const prov = String(acc.provider || '').trim().toLowerCase();
    return store.accounts.filter((other) => (
      other !== acc
      && isManagedSyncedAccount(other)
      && String(other.provider || '').trim().toLowerCase() === prov
      && normSyncedLabel(other) === lbl
    ));
  }

  function alignSyncedMirrorOrder() {
    const tlRank = new Map();
    for (let i = 0; i < store.accounts.length; i += 1) {
      const a = store.accounts[i];
      if (!a || a.authKind !== 'local-cli' || !/^tl-/i.test(String(a.id || ''))) continue;
      const lbl = normSyncedLabel(a);
      if (!lbl) continue;
      const key = `${String(a.provider || '').trim().toLowerCase()}|${lbl}`;
      if (!tlRank.has(key)) tlRank.set(key, i);
    }
    const trsSlots = [];
    const trsItems = [];
    for (let i = 0; i < store.accounts.length; i += 1) {
      const a = store.accounts[i];
      if (a && a.authKind === 'local-cli' && /^trs-[0-9a-f]/i.test(String(a.id || ''))) {
        trsSlots.push(i);
        const key = `${String(a.provider || '').trim().toLowerCase()}|${normSyncedLabel(a)}`;
        trsItems.push({ acc: a, rank: tlRank.has(key) ? tlRank.get(key) : Number.MAX_SAFE_INTEGER, orig: i });
      }
    }
    if (trsItems.length <= 1) return;
    trsItems.sort((x, y) => (x.rank - y.rank) || (x.orig - y.orig));
    for (let k = 0; k < trsSlots.length; k += 1) {
      store.accounts[trsSlots[k]] = trsItems[k].acc;
    }
  }

  function findAccount(idOrProvider) {
    if (!idOrProvider || typeof idOrProvider !== 'string') return null;
    const exact = store.accounts.find((a) => a.id === idOrProvider);
    if (exact) return exact;
    const normProv = normalizeTeloginsProvider(idOrProvider);
    return store.accounts.find((a) => a.provider === normProv) || null;
  }

  function roleAllows(grant, role) {
    return grant === 'both' || role === 'both' || grant === role;
  }

  function accountModels(acc) {
    const explicit = Object.keys(acc.modelGrants || {});
    if (explicit.length) return explicit;
    const model = CLI_CATALOG[acc.provider] ? strongModel(acc.provider, acc).model : null;
    const defaults = model ? [model] : [];
    return acc.provider === 'codex'
      ? [...new Set([...defaults, ...currentCodexOptions(acc, Date.now()).map(entry => entry.id)])]
      : defaults;
  }

  function quotaWindowStillBlocking(acc, which, nowMs) {
    const q = acc.quotaWindows || {};
    const used = Number(q[which === 'fiveHour' ? 'fiveHourPct' : 'sevenDayPct']);
    if (!(used >= 100)) return false;
    const cwReset = acc.catalog?.windows?.[which]?.resetAt;
    const resetStr = typeof cwReset === 'string' && cwReset ? cwReset : q.resetAt;
    const resetMs = typeof resetStr === 'string' ? Date.parse(resetStr) : NaN;
    if (Number.isFinite(resetMs) && resetMs <= nowMs) return false;
    return true;
  }

  function accountAvailable(acc, role, nowMs) {
    if (!acc.enabled || acc.needsSignIn || acc.catalog?.status === 'unavailable' || !roleAllows(acc.roleGrant, role)) return false;
    const exhausted = quotaWindowStillBlocking(acc, 'fiveHour', nowMs)
      || quotaWindowStillBlocking(acc, 'sevenDay', nowMs)
      || isAccountLimited(acc, nowMs);
    return !exhausted || (acc.creditsAllowed && Number(acc.creditBalanceRemaining) > 0);
  }

  function presentAvailableModels({ role = 'both', computerId = 'local', nowMs = Date.now() } = {}) {
    if (!['both','lead','worker'].includes(role)) throw new Error('invalid_role');
    const byModel = new Map();
    for (const acc of store.accounts) {
      if ((acc.computerId || 'local') !== computerId || !accountAvailable(acc, role, nowMs)) continue;
      for (const model of accountModels(acc)) {
        const grant = acc.modelGrants?.[model] || acc.roleGrant;
        if (!roleAllows(grant, role) || modelSupport(acc, model, nowMs) === false) continue;
        const seats = byModel.get(model) || [];
        seats.push(acc);
        byModel.set(model, seats);
      }
    }
    return [...byModel].map(([model, seats]) => {
      // User Alt+A accountPriority supersedes retired lastResort/fallbackOnly demotions.
      const hasUserManaged = seats.some(a => a.priorityUserManaged === true);
      const primarySeats = hasUserManaged
        ? seats.filter(a => a.priorityUserManaged === true || (!a.fallbackOnly && !a.lastResort))
        : seats.filter(a => !a.fallbackOnly && !a.lastResort);
      const nonLastResort = seats.filter(a => a.priorityUserManaged === true || !a.lastResort);
      const pool = primarySeats.length ? primarySeats : (nonLastResort.length ? nonLastResort : seats);
      const eligible = [...pool].sort((a, b) => {
        if (hasUserManaged && (a.priorityUserManaged === true || b.priorityUserManaged === true)) {
          return store.accounts.indexOf(a) - store.accounts.indexOf(b);
        }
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
        const rowProv = normalizeTeloginsProvider(row?.provider);
        if (!row || !VALID_PROVIDERS.has(rowProv) || typeof row.id !== 'string') continue;
        applyMutation({ action: 'add', ...row, provider: rowProv, apiKey: undefined, _secretApiKey: undefined });
      }
    }
    await refreshCliPathCacheAsync().catch(() => {});
    refreshDetection();
    return { accounts: getPublicSnapshot().accounts, presented: {
      lead: presentAvailableModels({ role: 'lead' }), worker: presentAvailableModels({ role: 'worker' }) } };
  }

  function launchLogin(accountId, { spawn: shouldSpawn = false, platform = process.platform, env: envOverride = process.env, spawnImpl = spawn } = {}) {
    const acc = store.accounts.find(a => a.id === accountId && a.authKind === 'local-cli');
    if (!acc || !acc.profileDir) return { ok: false, status: 404, error: 'profile_not_enrolled' };
    const overrideCmd = isKnownCliProvider(acc.provider) && store.cliOverrides && Object.hasOwn(store.cliOverrides, acc.provider)
      ? (store.cliOverrides[acc.provider]?.path || null)
      : null;
    const commands = { codex: [overrideCmd || 'codex', ['login']], claude: [overrideCmd || 'claude', ['auth', 'login']], grok: [overrideCmd || 'grok', ['login']], gemini: [overrideCmd || 'gemini', []], antigravity: [overrideCmd || 'agy', []] };
    const selected = commands[acc.provider];
    if (!selected) return { ok: false, status: 400, error: 'unsupported_login_provider' };
    const env = { HOME: acc.profileDir };
    if (acc.provider === 'codex') env.CODEX_HOME = path.join(acc.profileDir, '.codex');
    if (acc.provider === 'claude') env.CLAUDE_CONFIG_DIR = launchAccount(acc).profileDir;
    const resolved = resolveLocalCommand(selected[0], envOverride, { platform });
    const isCmdWrapper = Boolean(resolved && Array.isArray(resolved.prefix) && resolved.prefix[0] === '/d' && resolved.prefix[1] === '/s' && resolved.prefix[2] === '/c');
    const displayCmd = isCmdWrapper ? (launchDisplayPath(resolved) || selected[0]) : (resolved?.executable || selected[0]);
    const metadata = {
      command: displayCmd,
      ...(resolved ? { executable: resolved.executable, prefix: resolved.prefix } : {}),
      args: selected[1],
      cwd: acc.profileDir,
      env,
      profileDir: acc.profileDir,
    };
    if (shouldSpawn) {
      try {
        fs.mkdirSync(acc.profileDir, { recursive: true, mode: 0o700 });
        const childEnv = { ...envOverride, ...env };
        const normProfileBase = String(acc.profileDir).trim().replace(/[\\/]+$/, '');
        for (const xdgKey of ['XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME']) {
          const val = typeof childEnv[xdgKey] === 'string' ? childEnv[xdgKey].trim() : '';
          if (val && val !== normProfileBase && !val.startsWith(`${normProfileBase}/`) && !val.startsWith(`${normProfileBase}\\`)) {
            delete childEnv[xdgKey];
          }
        }
        const child = spawnLocalCommand(
          selected[0],
          selected[1],
          {
            cwd: acc.profileDir,
            env: childEnv,
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
            platform,
          },
          spawnImpl,
        );
        child.on?.('error', () => {});
        child.unref?.();
        const loginResult = { spawned: true, pid: child.pid ?? null, command: metadata.command, args: metadata.args, profileDir: metadata.profileDir };
        return { ok: true, spawned: true, pid: child.pid ?? null, ...metadata, result: loginResult };
      } catch (err) {
        return {
          ok: false,
          status: err?.code === 'ENOENT' ? 404 : 500,
          error: err?.code === 'ENOENT' ? 'cli_not_found' : 'login_spawn_failed',
          message: err?.message || 'Failed to launch CLI login.',
          ...metadata,
        };
      }
    }
    return { ok: true, spawned: false, ...metadata,
      result: { spawned: false, command: metadata.command, args: metadata.args, profileDir: metadata.profileDir } };
  }

  function applyMutation(body = {}, options = {}) {
    return transaction(() => {
      if (options.probes) setDriverProbes(options.probes);
      return editSettings(body, options);
    }, { fast: options.fast === true });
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
      return { ok: true, action, result: { id: account.id, needsSignIn: false } };
    }

    if (action === 'set_rotation') {
      if (!['weighted', 'strict'].includes(body.rotation)) return { ok: false, status: 400, error: 'invalid_rotation' };
      store.rotation = body.rotation;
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
        store.connect = { enabled: false, userDisabled: false, mode: 'self-hosted', relayUrl: '', updatedAt: null };
      }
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
      if (body.mode === 'managed' || body.mode === 'self-hosted') {
        store.connect.mode = body.mode;
      }
      if (typeof body.enabled === 'boolean') {
        store.connect.enabled = body.enabled;
        if (typeof body.userDisabled === 'boolean') {
          store.connect.userDisabled = body.userDisabled;
        } else {
          store.connect.userDisabled = body.enabled === false;
        }
        if (body.enabled === true && body.mode === undefined && store.connect.mode !== 'managed' && !store.connect.relayUrl) {
          store.connect.mode = 'managed';
        }
      } else if (typeof body.userDisabled === 'boolean') {
        store.connect.userDisabled = body.userDisabled;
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
      const provider = normalizeTeloginsProvider(body.provider);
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
      const removedMatch = body.userAction !== true && removedSyncedMatch(body);
      if (removedMatch) return { ok: true, action: 'add', skipped: 'removed_in_alt_a', result: { id: String(body.id || ''), skipped: 'removed_in_alt_a' } };
      if (body.userAction === true) clearRemovedSynced(body);
      const normBodyProv = normalizeTeloginsProvider(body.provider);
      const provider = VALID_PROVIDERS.has(normBodyProv) ? normBodyProv : 'byok';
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
      const bodyCatRem = Number.isFinite(Number(body.catalog?.remainingPct)) ? Number(body.catalog.remainingPct) : null;
      const quotaRemainingPct = typeof body.quotaRemainingPct === 'number'
        ? Math.max(0, Math.min(100, Math.round(body.quotaRemainingPct)))
        : (bodyCatRem !== null
          ? Math.max(0, Math.min(100, Math.round(bodyCatRem)))
          : (existing?.quotaRemainingPct ?? cat?.defaultQuotaPct ?? 100));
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
        if (existing.profileDir !== profileDir || existing.computerId !== computerId || existing.provider !== provider) delete existing.modelCreditHolds;
        existing.catalog = catalog;
        maybeClearRecoveredLimit(existing, catalog);
        existing.provider = provider;
        existing.short = short;
        existing.label = label;
        existing.authKind = authKind;
        existing.cliBin = cliBin;
        if (typeof body.enabled === 'boolean') existing.enabled = body.enabled;
        const explicitLastResort = typeof body.lastResort === 'boolean'
          ? body.lastResort
          : (typeof body.fallbackOnly === 'boolean' ? body.fallbackOnly : undefined);
        if (explicitLastResort !== undefined && (!existing.priorityUserManaged || body.userAction === true)) {
          existing.fallbackOnly = explicitLastResort;
          existing.lastResort = explicitLastResort;
        }
        existing.quotaRemainingPct = quotaRemainingPct;
        existing.note = note;
        existing.computerId = computerId;
        existing.profileDir = profileDir;
        existing._secretApiKey = secretKey;
        const resolvedLastResort = Boolean(existing.lastResort || existing.fallbackOnly);
        const upsertPolicySrc = {
          ...existing,
          ...body,
          lastResort: resolvedLastResort,
          fallbackOnly: resolvedLastResort,
          ...(body.catalog !== undefined && !Object.hasOwn(body, 'quotaWindows') ? { quotaWindows: undefined } : {}),
        };
        Object.assign(existing, accountPolicyFields(upsertPolicySrc));
        existing.fallbackOnly = existing.lastResort === true;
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
          fallbackOnly: body.fallbackOnly === true || body.lastResort === true,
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
      const isAuthoritativeTl = /^tl-/i.test(String(acc.id || ''));
      if (typeof body.enabled === 'boolean') {
        acc.enabled = body.enabled;
        if (isAuthoritativeTl || body.userAction === true) {
          for (const sib of syncedIdentitySiblings(acc)) {
            if (/^trs-[0-9a-f]/i.test(String(sib.id || '')) || body.userAction === true) {
              sib.enabled = acc.enabled;
            }
          }
        }
      }
      const nextLastResort = typeof body.lastResort === 'boolean'
        ? body.lastResort
        : (typeof body.fallbackOnly === 'boolean' ? body.fallbackOnly : undefined);
      if (nextLastResort !== undefined) {
        acc.fallbackOnly = nextLastResort;
        acc.lastResort = nextLastResort;
        acc.priorityUserManaged = true;
        if (isAuthoritativeTl || body.userAction === true) {
          for (const sib of syncedIdentitySiblings(acc)) {
            if (/^trs-[0-9a-f]/i.test(String(sib.id || '')) || body.userAction === true) {
              sib.fallbackOnly = nextLastResort;
              sib.lastResort = nextLastResort;
              sib.priorityUserManaged = true;
            }
          }
        }
      }
      if (body.catalog !== undefined && !Object.hasOwn(body, 'quotaWindows')) {
        acc.quotaWindows = deriveQuotaWindows({ ...acc, quotaWindows: undefined });
      }
      if (typeof body.plan === 'string' && !Object.hasOwn(body, 'planType')) {
        acc.planType = inferPlanType({ ...acc, plan: body.plan });
      }
      if (typeof body.quotaRemainingPct === 'number') {
        acc.quotaRemainingPct = Math.max(0, Math.min(100, Math.round(body.quotaRemainingPct)));
      }
      if (typeof body.note === 'string') acc.note = body.note.trim().slice(0, 200);
      if (['planType','roleGrant','modelGrants','lastResort','fallbackOnly','creditsAllowed','creditBalanceRemaining','quotaWindows'].some(k => Object.hasOwn(body, k))) {
        const resolvedLastResort = Boolean(acc.lastResort || acc.fallbackOnly);
        Object.assign(acc, accountPolicyFields({
          ...acc,
          ...body,
          lastResort: resolvedLastResort,
          fallbackOnly: resolvedLastResort,
        }));
      }
      if (Object.prototype.hasOwnProperty.call(body, 'profileDir')) {
        const previousDir = acc.profileDir;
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
        if (acc.profileDir !== previousDir) delete acc.modelCreditHolds;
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
      for (const sib of syncedIdentitySiblings(acc)) {
        sib.enabled = acc.enabled;
      }
      recomputeHealth({ localLlmReachable });
      return { ok: true, action: 'toggle', result: { id: acc.id, enabled: acc.enabled } };
    }

    if (action === 'reorder') {
      const prevIndex = new Map(store.accounts.map((a, i) => [a.id, i]));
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
      if (body.preserveLastResort !== true) {
        // User-controlled priority (Alt+A / Accounts modal) always supersedes stale lastResort/fallbackOnly clamps.
        for (let i = 0; i < store.accounts.length; i += 1) {
          const acc = store.accounts[i];
          const oldIdx = prevIndex.get(acc.id);
          const movedUp = typeof oldIdx === 'number' && i < oldIdx;
          const explicitPromote = Boolean(body.id && acc.id === body.id && body.direction === 'up');
          if (body.id && acc.id === body.id && (movedUp || explicitPromote || (typeof oldIdx === 'number' && i !== oldIdx))) {
            acc.priorityUserManaged = true;
          }
          if (acc.fallbackOnly || acc.lastResort) {
            const aheadOfSameProviderRegular = store.accounts
              .slice(i + 1)
              .some((other) => other.provider === acc.provider && !other.fallbackOnly && !other.lastResort);
            if (movedUp || explicitPromote || aheadOfSameProviderRegular) {
              acc.fallbackOnly = false;
              acc.lastResort = false;
              acc.priorityUserManaged = true;
              for (const sib of syncedIdentitySiblings(acc)) {
                sib.fallbackOnly = false;
                sib.lastResort = false;
                sib.priorityUserManaged = true;
              }
            }
          }
        }
      }
      alignSyncedMirrorOrder();
      return { ok: true, action: 'reorder', result: { failoverOrder: store.accounts.map((a) => a.id) } };
    }

    if (action === 'remove' || action === 'delete') {
      const target = store.accounts.find((a) => a.id === body.id);
      if (!target) return { ok: false, status: 404, error: 'account_not_found' };
      const removedIds = new Set([target.id, ...syncedIdentitySiblings(target).map((a) => a.id)]);
      if (store.accounts.length - removedIds.size < 1) {
        return { ok: false, status: 400, error: 'cannot_remove_last_account' };
      }
      store.accounts = store.accounts.filter((a) => !removedIds.has(a.id));
      if (isManagedSyncedAccount(target)) {
        const row = { provider: normalizeTeloginsProvider(target.provider), label: normSyncedLabel(target), removedAt: nowIso() };
        store.removedSynced = [...(store.removedSynced || []).filter((r) => !(r.provider === row.provider && r.label === row.label)), row].slice(-256);
      }
      return { ok: true, action: 'remove', result: { id: target.id, removedIds: [...removedIds] } };
    }

    if (action === 'restore_removed' || action === 'restore-removed') {
      const before = (store.removedSynced || []).length;
      clearRemovedSynced(body);
      return { ok: true, action: 'restore_removed', result: { cleared: before - (store.removedSynced || []).length } };
    }

    if (action === 'clear_limit' || action === 'clear-limit') {
      const acc = findAccount(body.id || body.provider);
      if (!acc) return { ok: false, status: 404, error: 'account_not_found' };
      for (const target of [acc, ...syncedIdentitySiblings(acc)]) {
        target.limitedUntil = null;
        target.limitedMarkedAt = null;
        target.limitedResetUnknown = false;
        target.limitedReason = null;
        target.limitedResetText = null;
        delete target.modelCreditHolds;
      }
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
          maxConcurrentRequests: Object.hasOwn(body, 'maxConcurrentRequests')
            ? normalizeMaxConcurrentRequests(body.maxConcurrentRequests)
            : normalizeMaxConcurrentRequests(existing?.maxConcurrentRequests),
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
          maxConcurrentRequests: Object.hasOwn(body, 'maxConcurrentRequests')
            ? normalizeMaxConcurrentRequests(body.maxConcurrentRequests)
            : normalizeMaxConcurrentRequests(existing?.maxConcurrentRequests),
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
      const enabled = typeof body.enabled === 'boolean' ? body.enabled : !cp.enabled;
      // Entries for one model server are one row, and one switch.
      const shown = getPublicCustomProviders();
      const main = shown.find((c) => c.id === targetId).sameAs || targetId;
      const row = new Set(shown.filter((c) => c.id === main || c.sameAs === main).map((c) => c.id));
      for (const entry of store.customProviders) if (row.has(entry.id)) Object.assign(entry, { enabled, updatedAt: nowIso() });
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

  function markModelCreditRequired(account, model, computerId, holdMs = 15 * 60_000) {
    return transaction(() => {
      const current = store.accounts.find(a => a.id === account?.id && (a.provider === 'claude' || a.provider === 'antigravity'));
      if (!current || launchAccount(current).profileDir !== account.profileDir || (current.computerId || 'local') !== computerId
        || !/^[-\w.]{1,128}$/.test(model)) return { ok: false };
      current.modelCreditHolds = activeModelHolds(current.modelCreditHolds);
      // Use the existing unknown-reset retry interval so an upgraded subscription is rechecked.
      current.modelCreditHolds[model] = Date.now() + Math.max(60_000, Math.min(6 * 3600_000, Number(holdMs) || 15 * 60_000));
      return { ok: true };
    }).ok;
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
    for (const sib of syncedIdentitySiblings(acc)) {
      const sibRetained = !sib.limitedResetUnknown ? Date.parse(sib.limitedUntil) : NaN;
      if (sibRetained > nowMs && !(effectiveMs > sibRetained)) continue;
      sib.limitedResetUnknown = acc.limitedResetUnknown;
      sib.limitedUntil = acc.limitedUntil;
      sib.limitedMarkedAt = acc.limitedMarkedAt;
      sib.limitedReason = acc.limitedReason;
      sib.limitedResetText = acc.limitedResetText;
    }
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
    return transaction(() => {
      const account = store.accounts.find((a) => a.id === accountId && a.authKind === 'local-cli');
      if (!account) return { ok: false };
      account.needsSignIn = true;
      recomputeHealth();
      return { ok: true };
    }).ok;
  }

  function clearAccountLimit(accountId) {
    if (!store.accounts.some(a => a.id === accountId)) return false;
    return applyMutation({ action: 'clear_limit', id: accountId }).ok;
  }

  function resolveEffectiveComputerId(provider, computerId = 'local', aliasComputerIds = null) {
    const rawCid = computerId || 'local';
    const aliases = Array.isArray(aliasComputerIds)
      ? aliasComputerIds.filter((id) => typeof id === 'string' && id && id !== rawCid)
      : [];
    if (!aliases.length) return rawCid;
    const hasDirect = store.accounts.some((a) => a.authKind === 'local-cli' && a.provider === provider && (a.computerId || 'local') === rawCid);
    if (hasDirect) return rawCid;
    return aliases.find((alt) => store.accounts.some((a) => a.authKind === 'local-cli' && a.provider === provider && (a.computerId || 'local') === alt)) || rawCid;
  }

  function listCliAccounts(rawProvider, computerId = 'local', { nowMs = Date.now(), aliasComputerIds = null } = {}) {
    const provider = normalizeTeloginsProvider(rawProvider);
    const cid = resolveEffectiveComputerId(provider, computerId, aliasComputerIds);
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
        unavailableReason: accountUnavailableReason(a),
        needsSignIn: Boolean(a.needsSignIn),
        catalog: a.catalog || null,
        isLimited: isAccountLimited(a, nowMs),
        limitedUntil: isAccountLimited(a, nowMs) ? resetAt(a) : null,
        limitedResetText: isAccountLimited(a, nowMs) ? (a.limitedResetText || null) : null,
      }));
  }

  function validateCliAccount(rawProvider, rawAccountId, computerId = 'local', { allowedAccountIds = null } = {}) {
    const provider = normalizeTeloginsProvider(rawProvider);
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
    if (allowedAccountIds instanceof Set && !allowedAccountIds.has(acc.id)) {
      return {
        ok: false,
        error: 'account_not_in_workspace',
        message: `Subscription "${acc.label}" is not enabled for this workspace's TELogins isolation policy (/isolation).`,
      };
    }
    return {
      ok: true,
      accountId: acc.id,
      account: launchAccount(acc),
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

  // Live Alt+A accountPriority controls ordering: never let retired lastResort
  // overrides demote accounts that the user explicitly prioritized via Alt+A (priorityUserManaged).
  function preferredPool(usable) {
    const accountPriorityManaged = usable.some((a) => a.priorityUserManaged === true);
    if (accountPriorityManaged) {
      const explicitNonFallback = usable.filter((a) => !(a.fallbackOnly === true && a.priorityUserManaged === true));
      return explicitNonFallback.length ? explicitNonFallback : usable;
    }
    const main = usable.filter((a) => !a.fallbackOnly && !a.lastResort);
    if (main.length) return main;
    const nonLastResort = usable.filter((a) => !a.lastResort);
    return nonLastResort.length ? nonLastResort : usable;
  }

  /** The next subscription across all vendors on a computer, weighted by priority. */
  function pickBalancedCliAccount(computerId = 'local', { providers = null, excludeIds = [], nowMs = Date.now(), reserve = false, allowedAccountIds = null } = {}) {
    const cid = computerId || 'local';
    clearExpiredLimits(nowMs);
    const normProviders = Array.isArray(providers) ? providers.map(normalizeTeloginsProvider) : null;
    const excluded = new Set(Array.isArray(excludeIds) ? excludeIds : []);
    const ranked = store.accounts.filter((a) => a.authKind === 'local-cli' && canUseSubscription(a)
      && (a.computerId || 'local') === cid && (!normProviders || normProviders.includes(a.provider))
      && (!(allowedAccountIds instanceof Set) || allowedAccountIds.has(a.id)));
    const usable = ranked.filter((a) => !isAccountLimited(a, nowMs) && !excluded.has(a.id));
    const chosen = balancedChoice(`*|${cid}`, preferredPool(usable), ranked, reserve);
    return chosen
      ? { provider: chosen.provider, account: launchAccount(chosen) }
      : { provider: null, account: null };
  }

  /** Inspect eligible continuation routes in priority order, with a reset/probe hint when none can run. */
  function subscriptionContinuation(computerId, { claudeModel = null, provider: rawProvider, providers = Object.keys(CLI_CATALOG), excludeIds = [], nowMs = Date.now(), probeUnknown = false, allowedAccountIds = null } = {}) {
    const provider = normalizeTeloginsProvider(rawProvider);
    const normProviders = Array.isArray(providers) ? providers.map(normalizeTeloginsProvider) : Object.keys(CLI_CATALOG);
    const excluded = new Set(excludeIds);
    const candidates = store.accounts.filter((a) => a.authKind === 'local-cli' && canUseSubscription(a) && a.computerId === computerId
      && normProviders.includes(a.provider)
      && (a.provider !== 'claude' || !claudeModel || modelSupport(a, claudeModel, nowMs) !== false)
      && (!(allowedAccountIds instanceof Set) || allowedAccountIds.has(a.id)));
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
        account: launchAccount(chosen),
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
    for (const a of cli) if (!a.fallbackOnly && !isAccountLimited(a, nowMs)) add(a);
    for (const a of cli) if (!isAccountLimited(a, nowMs)) add(a);
    for (const a of cli) add(a);
    return order;
  }

  function pickCliAccount(rawProvider, preferredId = null, computerId = 'local', { excludeIds = [], nowMs = Date.now(), affinityId = null, reserve = false, probeUnknown = false, model = null, allowedAccountIds = null, aliasComputerIds = null } = {}) {
    const provider = normalizeTeloginsProvider(rawProvider);
    const cid = resolveEffectiveComputerId(provider, computerId, aliasComputerIds);
    clearExpiredLimits(nowMs);
    const excluded = new Set(Array.isArray(excludeIds) ? excludeIds : []);
    const workspaceFiltered = allowedAccountIds instanceof Set;
    const all = store.accounts.filter((a) => a.provider === provider && a.authKind === 'local-cli'
      && (a.computerId || 'local') === cid
      && (!workspaceFiltered || allowedAccountIds.has(a.id)));
    const enabled = all.filter((a) => canUseSubscription(a));
    const support = new Map(enabled.map(a => [a, modelSupport(a, model, nowMs)]));
    const eligible = enabled.filter(a => support.get(a) !== false);
    const usable = eligible.filter(a => !isAccountLimited(a, nowMs) && !excluded.has(a.id));

    if (preferredId) {
      const pinned = enabled.find((a) => a.id === preferredId) || null;
      if (!pinned) {
        return {
          known: all.length > 0 || workspaceFiltered,
          mode: 'pinned',
          pinnedUnavailable: true,
          workspaceRestricted: workspaceFiltered && !allowedAccountIds.has(preferredId),
          needsSignIn: all.some((a) => a.id === preferredId && a.enabled && a.needsSignIn),
          account: null,
          alternativesCount: usable.length,
        };
      }
      if (support.get(pinned) === false) return {known:true, mode:'pinned', modelUnavailable:true, account:null};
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
        account: launchAccount(pinned),
        alternativesCount: usable.filter((a) => a.id !== pinned.id).length,
      };
    }

    // A lead keeps the subscription its conversation is on while that one stays usable (its
    // conversation and prompt cache live there); otherwise the weighted rotation decides.
    if (enabled.length && !eligible.length) return {known:true, mode:'auto', modelUnavailable:true, account:null};
    const confirmed = usable.filter(a => support.get(a) === true);
    const pool = preferredPool(confirmed.length ? confirmed : usable);
    const affinity = affinityId ? pool.find((a) => a.id === affinityId) || null : null;
    const chosen = affinity || balancedChoice(`${provider}|${cid}`, pool, enabled, reserve);
    if (!chosen && enabled.length > 0) {
      const limitedList = eligible.filter((a) => isAccountLimited(a, nowMs));
      let soonest = null;
      for (const a of limitedList) {
        if (!soonest || (Date.parse(resetAt(a)) || Infinity) < (Date.parse(resetAt(soonest)) || Infinity)) soonest = a;
      }
      return {
        known: true,
        mode: 'auto',
        account: null,
        allLimited: limitedList.length === eligible.length,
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
      known: all.length > 0 || workspaceFiltered,
      mode: 'auto',
      account: chosen ? launchAccount(chosen) : null,
      alternativesCount: Math.max(0, usable.length - (chosen ? 1 : 0)),
      needsSignIn: !chosen && all.some((a) => a.enabled && a.needsSignIn),
      workspaceRestricted: workspaceFiltered && all.length === 0,
    };
  }

  function describeLeadAccount(rawProvider, accountId = null, computerId = 'local', computerName = 'This computer', { affinityId = null, model = null, allowedAccountIds = null, aliasComputerIds = null } = {}) {
    const provider = normalizeTeloginsProvider(rawProvider);
    const cid = resolveEffectiveComputerId(provider, computerId, aliasComputerIds);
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
      const unavailable = acc.catalog?.status === 'unavailable' || modelSupport(acc, model, Date.now()) === false;
      return {
        accountId: acc.id,
        mode: 'pinned',
        label: !acc.enabled
          ? `${acc.label} (disabled)`
          : (acc.needsSignIn ? `${acc.label} (needs sign-in)`
              : (limited ? `${acc.label} (limited)` : (unavailable ? `${acc.label} (unavailable)` : acc.label))),
        effectiveId: canUseSubscription(acc) && !limited && !unavailable ? acc.id : null,
        effectiveLabel: acc.label,
        isDefaultSignIn: false,
        isLimited: limited,
        limitedUntil: limited ? resetAt(acc) : null,
        limitedResetUnknown: limited && Boolean(acc.limitedResetUnknown),
        limitedResetText: limited ? (acc.limitedResetText || null) : null,
      };
    }
    const picked = pickCliAccount(provider, null, cid, { affinityId, model, allowedAccountIds, aliasComputerIds });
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

  function getCliExecutableOverride(provider) {
    if (!provider || typeof provider !== 'string') return null;
    const key = provider.trim();
    if (!isKnownCliProvider(key) || !store.cliOverrides || !Object.hasOwn(store.cliOverrides, key)) return null;
    const ov = store.cliOverrides[key];
    return ov && typeof ov.path === 'string' && ov.path.trim() ? ov.path.trim() : null;
  }

  function getCliOverrides() {
    const src = store.cliOverrides && typeof store.cliOverrides === 'object' ? store.cliOverrides : {};
    const out = {};
    for (const [prov, ov] of Object.entries(src)) {
      if (!isKnownCliProvider(prov) || !ov || typeof ov.path !== 'string') continue;
      out[prov] = {
        path: ov.path,
        displayPath: sanitizeDisplayPath(ov.path),
        bin: ov.bin || CLI_CATALOG[prov].bin,
        source: ov.source || 'configured',
        addedAt: ov.addedAt || null,
      };
    }
    return out;
  }

  function registerDiscoveredCli({ vendor, provider, bin, path: candidatePath, source = 'discovered', platform = process.platform } = {}) {
    const normVendor = normalizeCliVendor(vendor || provider);
    const rawProv = normalizeTeloginsProvider(provider);
    const binHint = String(bin || path.basename(String(candidatePath || ''))).toLowerCase();
    const resolvedProvider = isKnownCliProvider(rawProv)
      ? rawProv
      : (normVendor === 'gemini'
          ? (binHint.includes('gemini') ? 'gemini' : 'antigravity')
          : (normVendor && isKnownCliProvider(normVendor) ? normVendor : null));
    if (!resolvedProvider || !isKnownCliProvider(resolvedProvider)) {
      return { ok: false, status: 400, error: 'invalid_vendor', message: 'Unsupported CLI vendor. Choose codex, claude, gemini, or grok.' };
    }
    const check = validateExecutablePath(candidatePath, { platform });
    if (!check.ok) {
      return { ok: false, status: 400, error: check.error, message: check.message };
    }
    const meta = CLI_CATALOG[resolvedProvider];
    const cleanBin = typeof bin === 'string' && bin.trim() ? bin.trim().slice(0, 64) : meta.bin;
    const cleanSource = typeof source === 'string' && source.trim() ? source.trim().slice(0, 64) : 'discovered';
    return transaction(() => {
      if (!store.cliOverrides || typeof store.cliOverrides !== 'object') store.cliOverrides = {};
      const now = nowIso();
      store.cliOverrides[resolvedProvider] = {
        path: check.path,
        bin: cleanBin,
        source: cleanSource,
        addedAt: now,
      };
      const disp = sanitizeDisplayPath(check.path);
      const localAcc = store.accounts.find((a) => a.authKind === 'local-cli' && a.provider === resolvedProvider && (a.computerId || 'local') === 'local');
      if (localAcc) {
        localAcc.cliBin = cleanBin;
        localAcc.cliDetected = true;
        localAcc.cliLocation = disp;
        localAcc.enabled = true;
        localAcc.lastCheckedAt = now;
      } else {
        const newAcc = {
          id: `acc-${resolvedProvider}-local`,
          provider: resolvedProvider,
          short: meta.short,
          label: meta.label,
          authKind: 'local-cli',
          cliBin: cleanBin,
          cliDetected: true,
          cliLocation: disp,
          enabled: true,
          health: 'healthy',
          quotaRemainingPct: meta.defaultQuotaPct,
          lastCheckedAt: now,
          note: meta.note,
          computerId: 'local',
          profileDir: null,
          limitedUntil: null,
          limitedReason: null,
          limitedResetText: null,
          _secretApiKey: null,
          ...accountPolicyFields(),
        };
        const teciIdx = store.accounts.findIndex((a) => a.provider === 'teci');
        if (teciIdx >= 0) store.accounts.splice(teciIdx, 0, newAcc);
        else store.accounts.push(newAcc);
      }
      invalidateCliPathCache();
      applyCliOverridesToDetected();
      recomputeHealth();
      return {
        ok: true,
        provider: resolvedProvider,
        vendor: normVendor || (resolvedProvider === 'antigravity' ? 'gemini' : resolvedProvider),
        bin: cleanBin,
        path: check.path,
        displayPath: disp,
        source: cleanSource,
      };
    });
  }

  const api = {
    filePath,
    getApiUrl,
    getCliExecutableOverride,
    getCliOverrides,
    registerDiscoveredCli,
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
    invalidateSnapshotCache,
    getPublicCustomProviders,
    getCustomProviderWithSecret,
    setCustomProviderNames,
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
    markModelCreditRequired,
    clearAccountLimit,
    clearExpiredLimits,
    markAccountNeedsSignIn,
    isAccountLimited,
    presentAvailableModels,
    offeredCodexOptions,
    modelListAccounts,
    probeAccounts,
    launchLogin,
  };
  // Every entry point starts from the latest settings file, so a long-lived reader never serves accounts that were
  // removed or changed elsewhere, and a change never writes an older copy back over a newer one.
  const FORCE_REFRESH_METHODS = new Set([
    'applyMutation', 'registerDiscoveredCli', 'markAccountLimited', 'markModelCreditRequired',
    'clearAccountLimit', 'clearExpiredLimits', 'markAccountNeedsSignIn', 'probeAccounts',
    'launchLogin', 'refreshDetection',
  ]);
  for (const [name, fn] of Object.entries(api)) {
    if (typeof fn !== 'function') continue;
    const force = FORCE_REFRESH_METHODS.has(name);
    api[name] = function withLatestSettings(...args) {
      if (refreshDepth === 0) refreshFromDisk({ force });
      refreshDepth += 1;
      try {
        return fn.apply(this, args);
      } finally {
        refreshDepth -= 1;
      }
    };
  }
  return api;
}
