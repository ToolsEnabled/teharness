'use strict';

// ACCOUNT-EXHAUSTED CONTINUATION. A worker whose provider account runs out
// (session, 5-hour or weekly limit, usage limit, quota or balance) must not keep
// holding its lane until that account resets: other work depends on the role.
// The host continues the same task, same node, same task revision, on the first
// eligible entry of the available-account list (the the account service list program, read
// as produced: Fleet adds no ranking), on a fresh provider thread whose first
// turn carries Fleet's retained task record. The exhausted thread stays in its
// own account as history; no transcript or account file is copied. With no
// eligible entry the task waits for the earliest known reset and is continued
// when an account appears. Anything that is not account exhaustion keeps the
// ordinary pause so a real failure is still looked at.

const childProcess = require('node:child_process');
const os = require('node:os');
const { availableAccountsPath, FLEET_WORKER_SEAT, verifiedModelList, accountAcceptsModel, execJsonListAsync } = require('./fleet-tree-width');

const POLL_ENV = 'TOOLSENABLED_ACCOUNT_CONTINUATION_POLL_MS';
const DEFAULT_POLL_MS = 60000;
const READ_TIMEOUT_MS = 15000;
const CONTINUABLE_PROVIDERS = Object.freeze(['claude', 'codex', 'grok', 'agy', 'gemini', 'antigravity']);
const GOOGLE_SUBSCRIPTION_PROVIDERS = new Set(['agy', 'gemini', 'antigravity']);

function sameContinuationProvider(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  return a === b || (GOOGLE_SUBSCRIPTION_PROVIDERS.has(a) && GOOGLE_SUBSCRIPTION_PROVIDERS.has(b));
}

function resolveAllowedContinuationProvider(entryProvider, allowed, currentProvider = null) {
  if (currentProvider && allowed.includes(currentProvider) && sameContinuationProvider(entryProvider, currentProvider)) {
    return currentProvider;
  }
  if (allowed.includes(entryProvider)) return entryProvider;
  return allowed.find(provider => sameContinuationProvider(entryProvider, provider)) || null;
}

// Exhaustion, not a transient throttle: a bare 429 or "rate limit" keeps the
// ordinary pause, because waiting a moment on the same account can succeed.
// Google 429 RESOURCE_EXHAUSTED capacity spikes ("No capacity available", "experiencing high demand")
// are server overloads rather than account exhaustion and are excluded below.
const SERVER_CAPACITY_TEXT = /\bno capacity available\b|\bexperiencing high demand\b|\b(?:model|server) is (?:currently )?overloaded\b|\btemporarily overloaded\b/i;
const EXHAUSTED_CODES = /^(?:usage_limit_reached|usageLimitExceeded|QUOTA_EXHAUSTED|insufficient_quota|RESOURCE_EXHAUSTED|credits_exhausted)$/i;
const EXHAUSTED_TEXT = [
  /\bhit your (?:\w+[ -])?(?:session|usage|weekly|5-hour|five-hour|daily|monthly|opus|sonnet)?[ -]?limit\b/i,
  // "You've reached your weekly limit" is the same account window as "hit your". A per-model sentence
  // ("reached your Fable limit. Switch to another model ...") names no window and stays a model limit.
  /\breached your (?:\w+[ -])?(?:session|usage|weekly|5-hour|five-hour|daily|monthly|hourly)[ -]limit\b/i,
  /\b(?:session|usage|weekly|5-hour|five-hour|daily|monthly|hourly)[ -]limit (?:reached|exceeded|hit)\b/i,
  /\bClaude AI usage limit reached\b/i,
  /\busage[ _-]limit[ _-](?:reached|exceeded)\b/i,
  /\binsufficient[ _]quota\b/i,
  /\bquota (?:exceeded|exhausted)\b|\bexceeded your current quota\b/i,
  /\bTerminalQuotaError\b/i,
  /\bexhausted your (?:capacity|quota)\b/i,
  /\bquota will reset\b/i,
  /\busage balance exhausted\b/i,
  /\b(?:credit|credits|balance) (?:exhausted|depleted|used up)\b/i,
  /\bout of (?:credits|usage)\b/i,
];

function text(value) { return typeof value === 'string' ? value : ''; }
function iso(ms) { return Number.isFinite(ms) ? new Date(ms).toISOString() : null; }

function zoned(ms, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms))
    .filter(part => part.type !== 'literal').map(part => [part.type, Number(part.value)]));
  return parts;
}
// The instant at which the wall clock in timeZone shows the given fields.
function wallTime(fields, timeZone) {
  const wall = Date.UTC(fields.year, fields.month - 1, fields.day, fields.hour, fields.minute, 0);
  let guess = wall;
  for (let i = 0; i < 4; i++) {
    const shown = zoned(guess, timeZone);
    guess += wall - Date.UTC(shown.year, shown.month - 1, shown.day, shown.hour, shown.minute, shown.second);
  }
  return guess;
}
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** The reset instant a provider names, or null when it names none. */
function resetTime(message, nowMs = Date.now()) {
  const value = text(message);
  const epoch = value.match(/\busage limit reached\|(\d{10})\b/i);
  if (epoch) return iso(Number(epoch[1]) * 1000);
  const absolute = value.match(/\b(?:resets?|reset at|try again (?:at|after)|available (?:at|after))\s*(20\d\d-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d))/i);
  if (absolute && Number.isFinite(Date.parse(absolute[1]))) return iso(Date.parse(absolute[1]));
  const retryAfter = value.match(/\bretry-after\s*[:=]\s*(\d+)\b/i);
  if (retryAfter) return iso(nowMs + Number(retryAfter[1]) * 1000);
  const relative = value.match(/\b(?:try again|resets?|will reset|retry|available) (?:in|after)\s+((?:\s*(?:and\s+)?\d+(?:\.\d+)?\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?=\b|\d),?)+)/i);
  if (relative) {
    let ms = 0;
    for (const [, amount, unit] of relative[1].matchAll(/(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?=\b|\d)/gi)) {
      const u = unit.toLowerCase();
      ms += Number(amount) * (u.startsWith('d') ? 86400000 : u.startsWith('h') ? 3600000 : u.startsWith('m') ? 60000 : 1000);
    }
    if (ms > 0) return iso(nowMs + ms);
  }
  // "resets 12:30am (America/Los_Angeles)" or "resets Nov 6, 9pm (Zone)".
  const clock = value.match(/\bresets?\s+(?:at\s+)?(?:(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d\d))?\s*(am|pm)\b(?:\s*\(([^)]+)\))?/i);
  if (!clock) return null;
  let hour = Number(clock[3]);
  const minute = Number(clock[4] || 0);
  if (hour < 1 || hour > 12 || minute > 59) return null;
  hour = hour % 12 + (clock[5].toLowerCase() === 'pm' ? 12 : 0);
  const timeZone = clock[6] || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  try {
    const today = zoned(nowMs, timeZone);
    if (clock[1]) {
      const month = MONTHS.indexOf(clock[1].toLowerCase()) + 1;
      let at = wallTime({ year: today.year, month, day: Number(clock[2]), hour, minute }, timeZone);
      if (at <= nowMs) at = wallTime({ year: today.year + 1, month, day: Number(clock[2]), hour, minute }, timeZone);
      return iso(at);
    }
    let at = wallTime({ ...today, hour, minute }, timeZone);
    if (at <= nowMs) {
      const next = new Date(Date.UTC(today.year, today.month - 1, today.day + 1));
      at = wallTime({ year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate(), hour, minute }, timeZone);
    }
    return iso(at);
  } catch {
    return null;
  }
}

// A match immediately preceded by negation ("have not reached your weekly limit",
// "didn't hit your 5-hour limit") is not exhaustion.
const NEGATION_PREFIX = /\b(?:not|never|neither|nor|without|no|cannot|can't|haven't|hasn't|hadn't|didn't|doesn't|don't|won't|wouldn't|couldn't|shouldn't|isn't|aren't|wasn't|weren't)(?:\s+(?:yet|still|even|ever|really|actually|quite|at\s+all|a|an|the|any)){0,3}\s*$/i;

function hasUnnegatedExhaustionMatch(message) {
  for (const pattern of EXHAUSTED_TEXT) {
    const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
    const re = new RegExp(pattern.source, flags);
    for (const match of message.matchAll(re)) {
      if (!NEGATION_PREFIX.test(message.slice(0, match.index))) return true;
    }
  }
  return false;
}

/**
 * {exhausted: true, kind, resetAt} when a failed provider turn says its
 * account is exhausted; null for every other failure.
 */
function accountExhaustion({ reason, code } = {}, nowMs = Date.now()) {
  const message = text(reason);
  const byText = hasUnnegatedExhaustionMatch(message);
  if (SERVER_CAPACITY_TEXT.test(message) && !byText) return null;
  const byCode = typeof code === 'string' && EXHAUSTED_CODES.test(code.trim());
  // A payment status alone (a website's checkout page) is not the account.
  if (!byCode && !byText) return null;
  const kind = /weekly/i.test(message) ? 'weekly-limit' : /5-hour|five-hour|session/i.test(message) ? 'session-limit'
    : /balance|credit/i.test(message) ? 'balance' : /quota/i.test(message) || byCode ? 'quota' : 'usage-limit';
  return { exhausted: true, kind, resetAt: resetTime(message, nowMs) };
}

/** The available-list program, when one is configured for this host. */
function listProgram(env = process.env) { return availableAccountsPath(env); }

/** Read the list exactly as the producer prints it. Throws when it cannot be read. */
function readAvailableList(program, { env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    execJsonListAsync(program, { env, timeout: READ_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      if (error) return reject(Object.assign(new Error('The available-account list could not be read.'), { code: 'FLEET_ACCOUNT_LIST_UNAVAILABLE' }));
      try {
        const document = JSON.parse(stdout);
        if (!document || !Array.isArray(document.accounts)) throw new Error();
        resolve({ accounts: document.accounts
            .filter(row => row && typeof row.provider === 'string' && typeof row.account === 'string')
            .map(row => ({
              ...row,
              ...(verifiedModelList(row.models) ? { models: verifiedModelList(row.models) } : {}),
            })),
          excluded: Array.isArray(document.excluded) ? document.excluded : [] });
      } catch {
        reject(Object.assign(new Error('The available-account list is not valid.'), { code: 'FLEET_ACCOUNT_LIST_INVALID' }));
      }
    });
  });
}

/**
 * The first entry, in list order, whose provider is allowed for the task and
 * can run a Fleet worker, that offers the Fleet worker seat, that permits the
 * node's model when continuing on the same provider, and that is not the
 * exhausted account itself. No re-ranking.
 */
function chooseAccount(list, { providers, exhausted = null, seat = FLEET_WORKER_SEAT, model = null, currentProvider = null } = {}) {
  const allowed = (providers || []).filter(provider => CONTINUABLE_PROVIDERS.includes(provider));
  const found = (list?.accounts || []).find(entry => resolveAllowedContinuationProvider(entry.provider, allowed, currentProvider) !== null
    && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(entry.account)
    && (!Array.isArray(entry.seats) || entry.seats.includes(seat))
    && !(exhausted && sameContinuationProvider(entry.provider, exhausted.provider) && entry.account === exhausted.account)
    && (!model || (currentProvider && !sameContinuationProvider(entry.provider, currentProvider)) || accountAcceptsModel(entry, model))) || null;
  if (!found) return null;
  const resolvedProvider = resolveAllowedContinuationProvider(found.provider, allowed, currentProvider);
  return resolvedProvider && resolvedProvider !== found.provider ? { ...found, provider: resolvedProvider } : found;
}

/** The earliest future reset among the exhausted account and the list's excluded entries. */
function earliestReset(list, own, nowMs = Date.now(), providers = null) {
  const values = [own, ...(list?.excluded || [])
    .filter(row => !providers || providers.some(provider => sameContinuationProvider(provider, row?.provider))).map(row => row?.until)]
    .map(value => Date.parse(value || '')).filter(ms => Number.isFinite(ms) && ms > nowMs);
  return values.length ? iso(Math.min(...values)) : null;
}

function pollMs(env = process.env) {
  const value = Number(env[POLL_ENV]);
  return Number.isFinite(value) && value >= 10 ? value : DEFAULT_POLL_MS;
}

/**
 * The first turn of the continuation thread: Fleet's retained task record,
 * never the old provider transcript.
 */
function continuationText({ record, from, to, failure }) {
  const lines = [
    `Fleet continued this task on a new account: the previous worker thread ran out of account usage.`,
    `Previous thread ${from.threadId || '(none)'} on ${from.provider}/${from.account || 'unknown account'} stays in that account as history; it is not copied here and you cannot read it. Continue from Fleet's retained record below. Do not repeat work it records as done; check the named artifacts on disk before acting.`,
    `Continuation account: ${to.provider}/${to.account}.`,
    `Failure that ended the previous thread: ${failure.reason}${failure.resetAt ? ` (account resets ${failure.resetAt})` : ''}.`,
  ];
  if (record.laneId) lines.push(`Lane ${record.laneId}, task ${record.n} of ${record.total}; this lane and every role it holds now belong to this thread.`);
  if (record.contractId) lines.push(`Contract ${record.contractId}.`);
  lines.push(`Current task (taskRevision ${record.taskRevision}): ${record.task}`);
  if (record.completed?.length) lines.push('Completed lane items:', ...record.completed.map(item => `- task ${item.n}: ${item.text}${item.report ? ` — report: ${item.report}` : ''}`));
  if (record.progress?.length) lines.push('Retained worker reports for the current task:', ...record.progress.map(item => `- ${item.at ? `${item.at} ` : ''}${item.text}`));
  if (record.artifacts?.length) lines.push('Artifact paths retained so far:', ...record.artifacts.map(item => `- ${item}`));
  return lines.join('\n');
}

/**
 * Whether the account a task already holds is offered again by the same list
 * the task already reads. This asks nothing of the account service and signs
 * in to nothing: choosing or rotating accounts stays outside this runtime.
 */
function ownAccountListed(list, { provider = null, account = null, model = null, seat = FLEET_WORKER_SEAT } = {}) {
  if (typeof provider !== 'string' || !provider || typeof account !== 'string' || !account) return false;
  return (list?.accounts || []).some(entry => sameContinuationProvider(entry.provider, provider) && entry.account === account
    && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(entry.account)
    && (!Array.isArray(entry.seats) || entry.seats.includes(seat))
    && (!model || accountAcceptsModel(entry, model)));
}

// A task parked for usage is never parked for ever. The longest a task waits
// without any stated reset time before it may try its own retained session.
const MAX_PROBE_BACKOFF_MS = 30 * 60 * 1000;

/**
 * Whether a task parked because its own account ran out of usage may try its
 * own retained session again, and on what observable basis:
 *   "listed"             the account list offers that account and model again;
 *   "reset-passed"       a reset time the provider stated has passed;
 *   "unknown-reset-poll" no reset time is known, so the task tries again on the
 *                        poll it already runs, backing off to MAX_PROBE_BACKOFF_MS.
 * A reset time that has already passed is due now, and an absent reset time is
 * never read as "wait for ever".
 */
function usageReturn({ list = null, provider = null, account = null, model = null, resetAt = null,
  statedResetAt = null, since = null, checkedAt = null, attempts = 0, nowMs = Date.now(),
  poll = DEFAULT_POLL_MS, maxBackoffMs = MAX_PROBE_BACKOFF_MS } = {}) {
  if (ownAccountListed(list, { provider, account, model })) return { due: true, basis: 'listed' };
  const stated = [resetAt, statedResetAt].map(value => Date.parse(value || '')).filter(ms => Number.isFinite(ms));
  if (stated.length) {
    const earliest = Math.min(...stated);
    return earliest <= nowMs ? { due: true, basis: 'reset-passed' } : { due: false, basis: 'reset-pending', dueAtMs: earliest };
  }
  const interval = Number.isFinite(poll) && poll >= 10 ? poll : DEFAULT_POLL_MS;
  const wait = Math.min(maxBackoffMs, interval * 2 ** Math.max(0, Math.min(Number.isSafeInteger(attempts) ? attempts : 0, 20)));
  const last = Date.parse(checkedAt || since || '');
  if (!Number.isFinite(last)) return { due: true, basis: 'unknown-reset-poll' };
  return last + wait <= nowMs
    ? { due: true, basis: 'unknown-reset-poll' }
    : { due: false, basis: 'unknown-reset-wait', dueAtMs: last + wait };
}

// Decide at the worker's serialized operation boundary, where a pause or
// explicit resume queued before the timer has already taken effect.
function parkedTimerAction({ waiting, personPaused, closing, running }) {
  if (!waiting || personPaused || closing) return 'skip';
  return running ? 'reconcile' : 'probe';
}

module.exports = { POLL_ENV, CONTINUABLE_PROVIDERS, accountExhaustion, resetTime, listProgram, readAvailableList, chooseAccount, parkedTimerAction,
  earliestReset, pollMs, continuationText, ownAccountListed, usageReturn, MAX_PROBE_BACKOFF_MS };
