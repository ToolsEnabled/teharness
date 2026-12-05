export const DEFAULT_TURN_TIMEOUT_SEC = 1800;
export const MIN_TURN_TIMEOUT_SEC = 15;
// 0 is stored for "no turn time limit".
export const UNLIMITED_TURN_TIMEOUT_SEC = 0;
export const DEFAULT_MAX_TIMEOUT_CONTINUATIONS = 2;
export const UNLIMITED = 'unlimited';
// setTimeout fires immediately for delays above 2^31-1 ms (about 24.8 days), so longer waits are chained.
export const MAX_TIMER_MS = 2_147_483_647;

const UNLIMITED_WORDS = new Set(['unlimited', 'none', 'off', 'never', 'no limit', 'nolimit', 'infinite', 'inf', '∞']);
const UNIT_SEC = { s: 1, sec: 1, secs: 1, second: 1, seconds: 1, m: 60, min: 60, mins: 60, minute: 60, minutes: 60,
  h: 3600, hr: 3600, hrs: 3600, hour: 3600, hours: 3600, d: 86400, day: 86400, days: 86400 };

function isUnlimitedWord(value) {
  return typeof value === 'string' && UNLIMITED_WORDS.has(value.trim().toLowerCase());
}

// Parse a duration such as 900, "900", "90m", "2h", "1h30m", "1.5h", "3d". A bare number is seconds.
function parseDurationSec(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'string') return undefined;
  const text = value.trim().toLowerCase().replace(/\s+/g, '');
  if (!text) return undefined;
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text);
  const parts = [...text.matchAll(/(\d+(?:\.\d+)?)([a-z]+)/g)];
  if (!parts.length || parts.map((p) => p[0]).join('') !== text) return undefined;
  let total = 0;
  for (const [, amount, unit] of parts) {
    if (!(unit in UNIT_SEC)) return undefined;
    total += Number(amount) * UNIT_SEC[unit];
  }
  return total;
}

/**
 * Turn time limit in seconds: 0 means unlimited; otherwise a whole number of seconds, at least 15.
 * Returns undefined for input that is not a time limit.
 */
export function parseTurnTimeoutSec(value) {
  if (isUnlimitedWord(value)) return UNLIMITED_TURN_TIMEOUT_SEC;
  const sec = parseDurationSec(value);
  if (sec === undefined || sec < 0) return undefined;
  if (sec === 0) return UNLIMITED_TURN_TIMEOUT_SEC;
  const rounded = Math.max(MIN_TURN_TIMEOUT_SEC, Math.round(sec));
  return Number.isSafeInteger(rounded * 1000) ? rounded : undefined;
}

export function normalizeTurnTimeoutSec(value, fallback = DEFAULT_TURN_TIMEOUT_SEC) {
  const parsed = parseTurnTimeoutSec(value);
  return parsed === undefined ? fallback : parsed;
}

export function isUnlimitedTurnTimeout(sec) {
  return Number(sec) === UNLIMITED_TURN_TIMEOUT_SEC;
}

/** Milliseconds for a turn deadline; Infinity when the limit is unlimited. */
export function turnTimeoutMs(sec) {
  return isUnlimitedTurnTimeout(sec) ? Infinity : Number(sec) * 1000;
}

/** A delay safe to hand to one setTimeout: unlimited or overlong limits become the longest single timer. */
export function timerSafeMs(ms) {
  const n = Number(ms);
  return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_TIMER_MS) : MAX_TIMER_MS;
}

export function formatDurationSec(sec) {
  const s = Math.round(Number(sec));
  if (!Number.isFinite(s) || s <= 0) return UNLIMITED;
  const parts = [];
  const days = Math.floor(s / 86400);
  const hours = Math.floor((s % 86400) / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (days) parts.push(`${days}d`);
  if (hours) parts.push(`${hours}h`);
  if (mins) parts.push(`${mins}m`);
  if (secs) parts.push(`${secs}s`);
  return parts.join('');
}

/** Wording for "Stopped at the ___ turn limit." */
export function turnLimitLabel(sec) {
  const s = Math.round(Number(sec));
  if (!Number.isFinite(s) || s <= 0) return 'unlimited';
  if (s % 3600 === 0) return `${s / 3600}-hour`;
  if (s % 60 === 0) return `${s / 60}-minute`;
  return `${s}-second`;
}

/**
 * Automatic continuations after the turn time limit: a whole number from 0, or "unlimited".
 * Returns undefined for anything else.
 */
export function parseMaxContinuations(value) {
  if (isUnlimitedWord(value)) return UNLIMITED;
  const n = typeof value === 'string' && /^\s*\d+\s*$/.test(value) ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return undefined;
  const whole = Math.floor(n);
  return Number.isSafeInteger(whole) ? whole : undefined;
}

/** Numeric continuation limit for comparisons; Infinity for unlimited. */
export function continuationLimit(value) {
  const parsed = parseMaxContinuations(value);
  if (parsed === UNLIMITED) return Infinity;
  return parsed === undefined ? DEFAULT_MAX_TIMEOUT_CONTINUATIONS : parsed;
}

/**
 * How long a client waits (for example `teharness run --timeout`): Infinity for 0 / "unlimited",
 * otherwise whole seconds (at least 1). Returns undefined for anything else.
 */
export function parseWaitSec(value) {
  if (isUnlimitedWord(value)) return Infinity;
  const sec = parseDurationSec(value);
  if (sec === undefined || sec < 0) return undefined;
  return sec === 0 ? Infinity : Math.max(1, Math.round(sec));
}
