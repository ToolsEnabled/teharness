'use strict';

// Per-account concurrency, learned from outcomes. It is the account term of
// the tree width (src/lib/fleet-tree-width.js): accountSlots is the sum of the
// learned figure over the usable the account service list entries. A figure is never 1 by
// rule and never unlimited:
//
//   seed     An account the learner has not seen starts at the peak number of
//            its workers that ran at the same time and finished, or kept
//            running, without a session or rate-limit error, over the last
//            WINDOW_MS and since its last limit report. An account with no
//            such history starts at the concurrency the account service reports, else 1.
//   raise    A worker on that account that finishes a turn cleanly while the
//            account already runs at least its figure raises it by one. It can
//            only rise to one above what was actually reached, so it grows
//            only as fast as work completes at the limit.
//   back off A session or rate-limit report on that account halves the
//            concurrency it was running at (never below 1). Reports within
//            EPISODE_MS of a back-off are the same episode, and no raise
//            happens until EPISODE_MS after the last report.
//   bound    Never above MAX_CONCURRENCY (the fleet.tree_width maximum); a
//            the account service-reported concurrency bounds its own entry, and the saved
//            setting and host headroom still bound the width.
//
// Sessions are paired from Fleet's own `started` and `closed` metrics. Clean
// turn ends are its `turn_completed` metrics. Limit reports are failed worker
// reports and node errors of Fleet's QUOTA_EXHAUSTED class, the providers'
// usage/rate-limit codes, or provider limit text. A worker's account is its
// accountRoute, else the account folder of its inherited sign-in binding under
// TOOLSENABLED_ACCOUNTS_ROOT.
//
// The limit belongs to the account, not to one hub, so the state is host-wide:
// one JSON file every hub on this host reads and updates (FILE_ENV, else
// <XDG_STATE_HOME or ~/.local/state>/toolsenabled/fleet-account-concurrency.json).
// Each hub keeps its own recent sessions there, so concurrency is counted
// across hubs. Writes are atomic (temp file and rename) and merge what another
// hub wrote meanwhile. A missing or unreadable file re-seeds from history.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const FILE_ENV = 'TOOLSENABLED_ACCOUNT_CONCURRENCY_FILE';
const ACCOUNTS_ROOT_ENV = 'TOOLSENABLED_ACCOUNTS_ROOT';
const SCHEMA = 1;
// Seed window. One day spans several five-hour provider windows; weekly
// exhaustion is the account service' to handle (it drops the account from the list).
const WINDOW_MS = 24 * 3600000;
// Limit reports in the hub records arrive in bursts of up to 13 minutes (the
// workers running when the account ran out each fail on their next turn).
const EPISODE_MS = 15 * 60000;
const MAX_CONCURRENCY = 64;
// A hub's own sessions are rewritten at most once a minute unless a figure moved.
const SNAPSHOT_MS = 60000;
const PROVIDER_LIMIT_CODES = Object.freeze(['usageLimitExceeded', 'rateLimitExceeded', 'QUOTA_EXHAUSTED']);
const LIMIT_TEXT = /\b(?:session|usage|rate|5-hour|five-hour)[ -]?limit|\bhit your (?:\w+ )?limit|\brate[ -]?limited\b|too many requests|\b429\b|quota (?:exceeded|exhausted)|resource[ _]exhausted/i;

const clampLimit = value => Math.min(MAX_CONCURRENCY, Math.max(1, Math.floor(value)));
const timeOf = value => {
  const ms = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};

/* -------------------------------------------------------- limit errors -- */

function limitError({ code, status, message } = {}) {
  if (status === 429) return true;
  if (typeof code === 'string' && code) {
    if (PROVIDER_LIMIT_CODES.includes(code)) return true;
    try {
      if (require('./error-taxonomy').adaptError(Object.assign(new Error('limit'), { code, status })).code === 'QUOTA_EXHAUSTED') return true;
    } catch {}
  }
  return typeof message === 'string' && LIMIT_TEXT.test(message);
}

/** Whether a node's latest outcome is a session or rate-limit error. */
function limitFailed(node) {
  if (!node) return false;
  if (node.error && limitError(node.error)) return true;
  return node.lastTurn?.status === 'failed' && limitError({ message: node.lastTurn.text });
}

/* --------------------------------------------------------- observation -- */

function accountOf(node, env = {}) {
  const route = node?.accountRoute;
  if (route && typeof route.provider === 'string' && typeof route.account === 'string' && route.provider && route.account) {
    return `${route.provider}/${route.account}`;
  }
  const binding = node?.inheritedBinding;
  const root = String(env[ACCOUNTS_ROOT_ENV] || '').trim();
  if (binding && typeof binding.configDir === 'string' && typeof binding.provider === 'string' && root && path.isAbsolute(root)) {
    const relative = path.relative(path.join(root, binding.provider), binding.configDir);
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative) && !relative.includes(path.sep)) {
      return `${binding.provider}/${relative}`;
    }
  }
  return null;
}

/**
 * Fleet's own records for one tree: worker sessions per account, clean turn
 * ends and limit reports. Workers with no known account are left out.
 */
function observe(document, { env = {}, nowMs = Date.now() } = {}) {
  const nodes = new Map((Array.isArray(document?.nodes) ? document.nodes : []).map(node => [node.nodeId, node]));
  const accountFor = new Map();
  for (const [nodeId, node] of nodes) {
    const account = accountOf(node, env);
    if (account) accountFor.set(nodeId, account);
  }
  const limits = [];
  const seen = new Set();
  const addLimit = (nodeId, atMs) => {
    const account = accountFor.get(nodeId);
    if (!account || atMs === null || seen.has(`${nodeId}|${atMs}`)) return;
    seen.add(`${nodeId}|${atMs}`);
    limits.push({ account, nodeId, atMs });
  };
  for (const row of Array.isArray(document?.inbox) ? document.inbox : []) {
    if (row?.kind === 'report' && row.status === 'failed' && limitError({ message: row.text })) addLimit(row.fromNodeId, timeOf(row.at));
  }
  for (const [nodeId, node] of nodes) {
    if (limitFailed(node)) addLimit(nodeId, timeOf(node.lastTurn?.completedAt) ?? timeOf(node.updatedAt));
  }

  const sessions = [];
  const finishes = [];
  const open = new Map();
  const entries = Array.isArray(document?.fleetMetrics?.entries) ? document.fleetMetrics.entries : [];
  for (const entry of entries) {
    const account = accountFor.get(entry?.nodeId);
    const atMs = timeOf(entry?.at);
    if (!account || atMs === null) continue;
    const key = `${entry.nodeId}|${entry.sessionId}`;
    if (entry.type === 'started') {
      if (!open.has(key)) open.set(key, { account, nodeId: entry.nodeId, sessionId: entry.sessionId, startMs: atMs, endMs: null });
    } else if (entry.type === 'closed') {
      const session = open.get(key);
      if (session) { open.delete(key); sessions.push({ ...session, endMs: atMs }); }
    } else if (entry.type === 'turn_completed') {
      finishes.push({ account, nodeId: entry.nodeId, atMs });
    }
  }
  for (const session of open.values()) {
    const node = nodes.get(session.nodeId);
    const live = node && ['running', 'starting'].includes(node.state) && node.sessionId === session.sessionId;
    const endMs = live ? null : Math.max(session.startMs, timeOf(node?.updatedAt) ?? session.startMs);
    sessions.push({ ...session, endMs });
  }
  // A live worker whose start fell out of the bounded metrics still counts.
  const covered = new Set(sessions.filter(row => row.endMs === null).map(row => row.nodeId));
  for (const [nodeId, node] of nodes) {
    if (!accountFor.has(nodeId) || covered.has(nodeId) || node.state !== 'running') continue;
    const startMs = timeOf(node.startedAt);
    if (startMs !== null) sessions.push({ account: accountFor.get(nodeId), nodeId, sessionId: node.sessionId, startMs, endMs: null });
  }
  for (const session of sessions) {
    const endMs = session.endMs ?? nowMs;
    session.limited = limits.some(row => row.nodeId === session.nodeId && row.atMs >= session.startMs && row.atMs <= endMs);
  }
  limits.sort((a, b) => a.atMs - b.atMs);
  finishes.sort((a, b) => a.atMs - b.atMs);
  return { sessions, finishes, limits };
}

/* ------------------------------------------------------------ counting -- */

/** Sessions of `account` open at `atMs`. */
function concurrencyAt(sessions, account, atMs) {
  return sessions.filter(row => row.account === account && row.startMs <= atMs && (row.endMs === null || row.endMs > atMs)).length;
}

/** The most clean sessions of `account` open together between sinceMs and nowMs. */
function sustainedPeak(sessions, account, sinceMs, nowMs) {
  const points = [];
  for (const row of sessions) {
    if (row.account !== account || row.limited) continue;
    const endMs = row.endMs ?? Infinity;
    if (endMs <= sinceMs || row.startMs > nowMs) continue;
    points.push([Math.max(row.startMs, sinceMs), 1], [endMs, -1]);
  }
  points.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let current = 0;
  let peak = 0;
  for (const [, step] of points) { current += step; peak = Math.max(peak, current); }
  return peak;
}

/* ------------------------------------------------------------ learning -- */

function emptyState() {
  return { v: SCHEMA, updatedAt: null, accounts: {}, hubs: {} };
}

function normalState(value) {
  if (!value || value.v !== SCHEMA || typeof value.accounts !== 'object' || typeof value.hubs !== 'object'
    || !value.accounts || !value.hubs) return emptyState();
  const state = emptyState();
  state.updatedAt = typeof value.updatedAt === 'string' ? value.updatedAt : null;
  for (const [key, row] of Object.entries(value.accounts)) {
    if (row && Number.isSafeInteger(row.limit) && row.limit >= 1) state.accounts[key] = { ...row, limit: clampLimit(row.limit) };
  }
  for (const [key, row] of Object.entries(value.hubs)) {
    if (row && Array.isArray(row.sessions)) state.hubs[key] = { ...row, sessions: row.sessions.filter(s => s && typeof s.account === 'string' && Number.isFinite(s.startMs)) };
  }
  return state;
}

function hubKeyOf(identity) {
  return typeof identity === 'string' && identity ? crypto.createHash('sha256').update(identity).digest('hex').slice(0, 16) : null;
}

/**
 * One learning step for one hub. `observed` is that hub's observe() result,
 * `listed` maps usable list keys to the concurrency the account service reports (or null).
 * Returns the next state and whether a figure moved.
 */
function learn(previous, { hubKey, observed = { sessions: [], finishes: [], limits: [] }, listed = {}, nowMs = Date.now() } = {}) {
  const state = normalState(previous);
  const since = nowMs - WINDOW_MS;
  const before = new Map(Object.entries(state.accounts).map(([key, row]) => [key, JSON.stringify(row)]));
  for (const [key, hub] of Object.entries(state.hubs)) {
    if ((timeOf(hub.updatedAt) ?? 0) < since && key !== hubKey) delete state.hubs[key];
  }
  const joining = Boolean(hubKey) && !state.hubs[hubKey];
  const hub = hubKey ? (state.hubs[hubKey] || { cursorMs: nowMs, updatedAt: null, sessions: [] }) : null;
  const own = observed.sessions.filter(row => (row.endMs ?? nowMs) >= since)
    .map(({ account, startMs, endMs, limited }) => ({ account, startMs, endMs, limited: Boolean(limited) }));
  const others = Object.entries(state.hubs).filter(([key]) => key !== hubKey)
    .flatMap(([, row]) => row.sessions.filter(s => (s.endMs ?? nowMs) >= since));
  const all = [...others, ...own];

  const keys = new Set([...Object.keys(listed), ...own.map(row => row.account)]);
  for (const key of keys) {
    const row = state.accounts[key];
    const lastLimitMs = Math.max(since, timeOf(row?.lastLimitAt) ?? -Infinity,
      ...observed.limits.filter(limit => limit.account === key).map(limit => limit.atMs));
    const sustained = sustainedPeak(all, key, lastLimitMs, nowMs);
    if (!row) {
      const reported = Number.isSafeInteger(listed[key]) && listed[key] >= 1 ? listed[key] : null;
      const recent = observed.limits.filter(limit => limit.account === key && limit.atMs >= nowMs - EPISODE_MS).at(-1);
      state.accounts[key] = { limit: clampLimit(sustained || reported || 1), seed: { sustained, at: new Date(nowMs).toISOString() },
        seededAtMs: nowMs, raises: 0, backoffs: 0,
        lastLimitAt: recent ? new Date(recent.atMs).toISOString() : null, lastBackoffAt: null, lastRaiseAt: null };
    } else if (joining && sustained > row.limit) {
      // A hub that joins brings history this file has not seen yet.
      row.limit = clampLimit(sustained);
    }
  }

  if (hub) {
    const events = [...observed.limits.map(row => ({ ...row, kind: 'limit' })), ...observed.finishes.map(row => ({ ...row, kind: 'finish' }))]
      .filter(row => row.atMs > hub.cursorMs && row.atMs <= nowMs)
      .sort((a, b) => a.atMs - b.atMs || (a.kind === 'limit' ? -1 : 1));
    for (const event of events) {
      const row = state.accounts[event.account];
      if (!row || event.atMs <= (row.seededAtMs ?? 0)) continue;
      const running = concurrencyAt(all, event.account, event.atMs);
      const lastLimit = timeOf(row.lastLimitAt);
      if (event.kind === 'limit') {
        const lastBackoff = timeOf(row.lastBackoffAt);
        if (lastBackoff === null || event.atMs - lastBackoff >= EPISODE_MS) {
          row.limit = clampLimit(Math.min(row.limit, Math.max(1, running)) / 2);
          row.backoffs = (row.backoffs || 0) + 1;
          row.lastBackoffAt = new Date(event.atMs).toISOString();
        }
        row.lastLimitAt = new Date(event.atMs).toISOString();
      } else if ((lastLimit === null || event.atMs - lastLimit >= EPISODE_MS) && running >= row.limit) {
        row.limit = clampLimit(row.limit + 1);
        row.raises = (row.raises || 0) + 1;
        row.lastRaiseAt = new Date(event.atMs).toISOString();
      }
    }
    hub.cursorMs = Math.max(hub.cursorMs, ...events.map(row => row.atMs));
  }

  let changed = false;
  for (const [key, row] of Object.entries(state.accounts)) {
    if (before.get(key) === JSON.stringify(row)) continue;
    row.updatedAt = new Date(nowMs).toISOString();
    changed = true;
  }
  if (hub) {
    const stale = !hub.updatedAt || nowMs - (timeOf(hub.updatedAt) ?? 0) >= SNAPSHOT_MS;
    const moved = JSON.stringify(hub.sessions) !== JSON.stringify(own);
    if (joining || changed || (moved && stale)) {
      Object.assign(hub, { sessions: own, updatedAt: new Date(nowMs).toISOString() });
      state.hubs[hubKey] = hub;
      return { state, changed, dirty: true };
    }
    state.hubs[hubKey] = hub;
  }
  return { state, changed, dirty: changed };
}

/** Learned figures by `provider/account`. */
function limitsOf(state) {
  const limits = {};
  for (const [key, row] of Object.entries(normalState(state).accounts)) limits[key] = row.limit;
  return limits;
}

/* --------------------------------------------------------- persistence -- */

function stateFile(env = {}) {
  const named = String(env[FILE_ENV] || '').trim();
  if (named === 'none') return null;
  if (named) return path.isAbsolute(named) ? named : null;
  const xdg = String(env.XDG_STATE_HOME || '').trim();
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'toolsenabled', 'fleet-account-concurrency.json');
}

const fileCache = new Map();

function readState(file) {
  let stat;
  try { stat = fs.statSync(file); } catch { fileCache.delete(file); return emptyState(); }
  const cached = fileCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return normalState(cached.state);
  let state;
  try { state = normalState(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch { state = emptyState(); }
  fileCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, state });
  return normalState(state);
}

/** Merge what another hub wrote since `state` was read, then replace the file atomically. */
function writeState(file, state, hubKey) {
  const current = readState(file);
  const merged = normalState(state);
  const since = Date.now() - WINDOW_MS;
  for (const [key, row] of Object.entries(current.hubs)) {
    if (key !== hubKey && (timeOf(row.updatedAt) ?? 0) >= since) merged.hubs[key] = row;
  }
  for (const [key, row] of Object.entries(current.accounts)) {
    const mine = merged.accounts[key];
    if (!mine || (timeOf(row.updatedAt) ?? 0) > (timeOf(mine.updatedAt) ?? 0)) merged.accounts[key] = row;
  }
  merged.updatedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(merged, null, 1)}\n`, { mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    try { fs.rmSync(temp, { force: true }); } catch {}
  }
  fileCache.delete(file);
  return merged;
}

function listedKeys(accounts, providers = null, seat = 'fleet-worker') {
  const listed = {};
  for (const entry of Array.isArray(accounts) ? accounts : []) {
    if (!entry || typeof entry.provider !== 'string' || typeof entry.account !== 'string') continue;
    if (providers && !providers.includes(entry.provider)) continue;
    if (Array.isArray(entry.seats) && !entry.seats.includes(seat)) continue;
    const reported = [entry.concurrency, entry.maxConcurrent].find(value => Number.isSafeInteger(value) && value >= 1);
    listed[`${entry.provider}/${entry.account}`] = reported ?? null;
  }
  return listed;
}

/**
 * The learned figures for this admission, or null when learning is off.
 * With a hub's document and identity it learns from that hub's records and
 * persists; otherwise it only reads. Never throws.
 */
function learnedConcurrency({ env = process.env, accounts = null, providers = null, document = null, hubIdentity = null,
  nowMs = Date.now() } = {}) {
  const file = stateFile(env);
  if (!file) return null;
  try {
    let state = readState(file);
    const hubKey = hubKeyOf(hubIdentity);
    if (document && hubKey) {
      const observed = observe(document, { env, nowMs });
      const result = learn(state, { hubKey, observed, listed: listedKeys(accounts, providers), nowMs });
      state = result.state;
      if (result.dirty && (observed.sessions.length || Object.keys(state.accounts).length)) {
        try { state = writeState(file, state, hubKey); } catch {}
      }
    }
    return limitsOf(state);
  } catch {
    return null;
  }
}

function resetAccountConcurrencyCache() {
  fileCache.clear();
}

module.exports = {
  FILE_ENV,
  WINDOW_MS,
  EPISODE_MS,
  MAX_CONCURRENCY,
  limitError,
  limitFailed,
  accountOf,
  observe,
  concurrencyAt,
  sustainedPeak,
  learn,
  limitsOf,
  stateFile,
  readState,
  writeState,
  listedKeys,
  learnedConcurrency,
  resetAccountConcurrencyCache,
};
