/**
 * goal-loop.mjs — Standard /goal and /loop parser, provider capability router,
 * cron/interval scheduler helpers, prompt framing, and completion marker parser.
 *
 * Zero external dependencies. Used by server/teharness-server.mjs and tests.
 */

export const DEFAULT_LOOP_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes (standard /loop default)
export const MIN_LOOP_INTERVAL_MS = 10 * 1000;          // 10 seconds safety floor for live hubs
export const MAX_LOOP_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const MAX_TURNS_LIMIT = 1000;
export const MAX_CODEX_NATIVE_CONTINUATIONS = 100;

export const GOAL_ACHIEVED_MARKER = '<!-- GOAL_ACHIEVED -->';
export const GOAL_CANCELLED_MARKER = '<!-- GOAL_CANCELLED -->';
export const LOOP_STOP_MARKER = '<!-- LOOP_STOP -->';

export const DEFAULT_SCHEDULER_FALLBACK_WAKE_MS = 5 * 60 * 1000; // 5 minutes safety-net fallback
export const MIN_SCHEDULER_WAKE_MS = 10 * 1000;                  // 10 seconds floor for live hubs
export const MAX_SCHEDULER_WAKE_MS = 30 * 24 * 60 * 60 * 1000;   // 30 days per single wake hop
export const MIN_SCHEDULER_DURATION_MS = 10 * 1000;              // 10 seconds minimum #m max-time
export const MAX_SCHEDULER_DURATION_MS = 365 * 24 * 60 * 60 * 1000; // 1 year max #m when specified
export const MAX_SCHEDULER_TURNS_LIMIT = 100_000;
export const MAX_SCHEDULER_DEMAND_RETRIES = 2;
export const SCHEDULER_DONE_MARKER = '<!-- SCHEDULER_DONE -->';
export const SCHEDULER_CANCELLED_MARKER = '<!-- SCHEDULER_CANCELLED -->';
export const SCHEDULER_WAKE_FORMAT = '<!-- SCHEDULER_WAKE: <duration or ISO time> | <reason> -->';

export const MIN_HILLCLIMB_DURATION_MS = 10 * 1000;
export const MAX_HILLCLIMB_DURATION_MS = 365 * 24 * 60 * 60 * 1000;
export const MAX_HILLCLIMB_TURNS_LIMIT = 100_000;
export const MAX_HILLCLIMB_DELAY_MS = 30 * 24 * 60 * 60 * 1000;
export const HILLCLIMB_DONE_MARKER = '<!-- HILLCLIMB_DONE -->';
export const HILLCLIMB_CANCELLED_MARKER = '<!-- HILLCLIMB_CANCELLED -->';
export const DEFAULT_HILLCLIMB_OBJECTIVE = 'Continue hillclimbing the current work in this conversation and workspace: inspect, measure, implement verified incremental improvements, and repeat.';

const NATIVE_GOAL_PROVIDERS = Object.freeze({
  claude: {
    nativeGoal: true,
    goalStyle: 'claude',
    goalTransport: 'slash-prompt',
    supportsTurnCap: false,
    nativeLoop: false,
    loopStyle: 'harness',
    loopReason: 'TEHarness runs durable cron loops across turns and restarts',
  },
  codex: {
    nativeGoal: true,
    goalStyle: 'codex',
    goalTransport: 'codex-rpc',
    supportsTurnCap: false,
    nativeLoop: false,
    loopStyle: 'harness',
    loopReason: 'Codex has no native /loop; TEHarness runs durable cron loops',
  },
  grok: {
    nativeGoal: true,
    goalStyle: 'grok',
    goalTransport: 'slash-prompt',
    supportsTurnCap: false,
    nativeLoop: false,
    loopStyle: 'harness',
    loopReason: 'TEHarness runs durable cron loops across turns and restarts',
  },
  antigravity: {
    nativeGoal: true,
    goalStyle: 'antigravity',
    goalTransport: 'slash-prompt',
    supportsTurnCap: false,
    nativeLoop: false,
    loopStyle: 'harness',
    loopReason: 'Antigravity has no native /loop; TEHarness runs durable cron loops',
  },
});

const HARNESS_CAPABILITY = Object.freeze({
  nativeGoal: false,
  goalStyle: 'harness',
  goalTransport: 'harness',
  supportsTurnCap: true,
  nativeLoop: false,
  loopStyle: 'harness',
  loopReason: 'TEHarness standard goal & durable cron loop',
});

export function providerGoalLoopCapability(provider, execMode = 'live-cli') {
  if (execMode !== 'live-cli') {
    return {
      ...HARNESS_CAPABILITY,
      loopReason: 'Preview mode uses TEHarness standard goal & loop engine',
    };
  }
  const rawKey = String(provider || '').trim().toLowerCase();
  const key = (rawKey === 'agy' || rawKey === 'gemini') ? 'antigravity' : rawKey;
  if (Object.hasOwn(NATIVE_GOAL_PROVIDERS, key)) {
    return { ...NATIVE_GOAL_PROVIDERS[key] };
  }
  return { ...HARNESS_CAPABILITY };
}

export function resolveGoalExecutionMode({ provider, execMode = 'live-cli', maxTurns = null, forceHarness = false } = {}) {
  const capability = providerGoalLoopCapability(provider, execMode);
  const useProvider = Boolean(capability.nativeGoal && !forceHarness && maxTurns === null);
  return {
    mode: useProvider ? 'provider' : 'harness',
    providerStyle: useProvider ? capability.goalStyle : null,
    transport: useProvider ? capability.goalTransport : 'harness',
    capability,
  };
}

export function isGoalSlashMessage(text) {
  const s = String(text || '').trim();
  return /^\/goal(?:\s|$)/i.test(s);
}

export function isLoopSlashMessage(text) {
  const s = String(text || '').trim();
  return /^\/loop(?:\s|$)/i.test(s);
}

export function isSchedulerSlashMessage(text) {
  const s = String(text || '').trim();
  return /^\/sc?heduler(?:\s|$)/i.test(s);
}

export function isHillclimbSlashMessage(text) {
  const s = String(text || '').trim();
  return /^\/hillcl?imb(?:\s|$)/i.test(s);
}

export function isMonitorSlashMessage(text) {
  const s = String(text || '').trim();
  return /^\/monitor(?:\s|$)/i.test(s);
}

const UNIT_MS = {
  s: 1000, sec: 1000, secs: 1000, second: 1000, seconds: 1000,
  m: 60_000, min: 60_000, mins: 60_000, minute: 60_000, minutes: 60_000,
  h: 3_600_000, hr: 3_600_000, hrs: 3_600_000, hour: 3_600_000, hours: 3_600_000,
  d: 86_400_000, day: 86_400_000, days: 86_400_000,
};

export function parseIntervalToken(token) {
  if (typeof token !== 'string') return null;
  const clean = token.trim().replace(/^#/, '');
  const m = clean.match(/^(\d+(?:\.\d+)?)(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/i);
  if (!m) return null;
  const num = Number(m[1]);
  const unit = UNIT_MS[m[2].toLowerCase()];
  if (!Number.isFinite(num) || num <= 0 || !unit) return null;
  return Math.round(num * unit);
}

export function formatIntervalMs(ms) {
  const totalSec = Math.max(1, Math.round(Number(ms || 0) / 1000));
  if (totalSec % 86400 === 0) return `${totalSec / 86400}d`;
  if (totalSec % 3600 === 0) return `${totalSec / 3600}h`;
  if (totalSec % 60 === 0) return `${totalSec / 60}m`;
  if (totalSec >= 3600) {
    const h = Math.floor(totalSec / 3600);
    const remM = Math.floor((totalSec % 3600) / 60);
    return remM ? `${h}h ${remM}m` : `${h}h`;
  }
  if (totalSec >= 60) {
    const m = Math.floor(totalSec / 60);
    const remS = totalSec % 60;
    return remS ? `${m}m ${remS}s` : `${m}m`;
  }
  return `${totalSec}s`;
}

function parseCronField(field, min, max, { mapSevenToZero = false } = {}) {
  const allowed = new Set();
  const parts = String(field || '').trim().split(',');
  if (!parts.length) return null;
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) return null;
    const stepSplit = part.split('/');
    if (stepSplit.length > 2) return null;
    const rangePart = stepSplit[0];
    const step = stepSplit.length === 2 ? Number(stepSplit[1]) : 1;
    if (!Number.isInteger(step) || step <= 0) return null;
    let start = min;
    let end = max;
    if (rangePart !== '*') {
      if (rangePart.includes('-')) {
        const bounds = rangePart.split('-');
        if (bounds.length !== 2) return null;
        start = Number(bounds[0]);
        end = Number(bounds[1]);
      } else {
        start = Number(rangePart);
        end = start;
      }
      if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
      if (mapSevenToZero) {
        if (start === 7) start = 0;
        if (end === 7 && start <= 7) {
          // Handle ranges like 5-7 -> 5, 6, 0
          if (start > 0) {
            for (let v = start; v <= 6; v += step) allowed.add(v);
            if ((7 - start) % step === 0) allowed.add(0);
            continue;
          }
          end = 0;
        }
      }
      if (start < min || end > max || start > end) return null;
    }
    for (let v = start; v <= end; v += step) {
      allowed.add(mapSevenToZero && v === 7 ? 0 : v);
    }
  }
  return allowed.size ? allowed : null;
}

export function parseCronExpr(expr) {
  const clean = String(expr || '').trim().replace(/\s+/g, ' ');
  const parts = clean.split(' ');
  if (parts.length !== 5) return null;
  const minute = parseCronField(parts[0], 0, 59);
  const hour = parseCronField(parts[1], 0, 23);
  const dom = parseCronField(parts[2], 1, 31);
  const month = parseCronField(parts[3], 1, 12);
  const dow = parseCronField(parts[4], 0, 7, { mapSevenToZero: true });
  if (!minute || !hour || !dom || !month || !dow) return null;
  return {
    expr: clean,
    minute,
    hour,
    dom,
    month,
    dow,
    domWildcard: parts[2] === '*',
    dowWildcard: parts[4] === '*',
  };
}

export function nextCronTimeMs(expr, fromMs = Date.now()) {
  const parsed = typeof expr === 'string' ? parseCronExpr(expr) : expr;
  if (!parsed) return null;
  const start = new Date(Math.floor(fromMs / 60_000) * 60_000 + 60_000);
  const limit = start.getTime() + 366 * 24 * 60 * 60 * 1000;
  const cursor = new Date(start.getTime());
  while (cursor.getTime() <= limit) {
    const mon = cursor.getMonth() + 1;
    if (!parsed.month.has(mon)) {
      cursor.setMonth(cursor.getMonth() + 1, 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }
    const d = cursor.getDate();
    const w = cursor.getDay();
    const domMatch = parsed.dom.has(d);
    const dowMatch = parsed.dow.has(w);
    const dayOk = (parsed.domWildcard && parsed.dowWildcard)
      ? true
      : parsed.domWildcard
        ? dowMatch
        : parsed.dowWildcard
          ? domMatch
          : (domMatch || dowMatch);
    if (!dayOk) {
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }
    if (!parsed.hour.has(cursor.getHours())) {
      cursor.setHours(cursor.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!parsed.minute.has(cursor.getMinutes())) {
      cursor.setMinutes(cursor.getMinutes() + 1, 0, 0);
      continue;
    }
    return cursor.getTime();
  }
  return null;
}

export function computeNextLoopFireAt(loop, fromMs = Date.now()) {
  if (!loop) return null;
  if (loop.cronExpr) {
    const nextMs = nextCronTimeMs(loop.cronExpr, fromMs);
    return nextMs ? new Date(nextMs).toISOString() : null;
  }
  const intervalMs = Math.max(100, Number(loop.intervalMs) || DEFAULT_LOOP_INTERVAL_MS);
  return new Date(fromMs + intervalMs).toISOString();
}

function parseTurnsArg(tokens, idx) {
  const cur = tokens[idx];
  if (!cur) return null;
  // 5t, #5t, x5, #5
  let m = cur.match(/^#?(\d+)t$/i) || cur.match(/^x(\d+)$/i) || cur.match(/^#(\d+)$/);
  if (m) return { value: Number(m[1]), consumed: 1 };
  // turns=5, turns:5
  m = cur.match(/^turns[=:](\d+)$/i);
  if (m) return { value: Number(m[1]), consumed: 1 };
  // --turns 5, -t 5
  if ((cur === '--turns' || cur === '-t') && tokens[idx + 1] && /^\d+$/.test(tokens[idx + 1])) {
    return { value: Number(tokens[idx + 1]), consumed: 2 };
  }
  // 5 turns / 1 turn
  if (/^\d+$/.test(cur) && tokens[idx + 1] && /^turns?$/i.test(tokens[idx + 1])) {
    return { value: Number(cur), consumed: 2 };
  }
  return null;
}

function parseGoalDurationToken(tok) {
  if (!tok || tok.quoted) return null;
  const m = /^(\d+(?:\.\d+)?)(s|sec|secs|m|min|mins|h|hr|hrs|d)$/i.exec(String(tok.value || ''));
  if (!m) return null;
  const ms = Math.round(Number(m[1]) * UNIT_MS[m[2].toLowerCase()]);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

function validateMaxTurns(n) {
  if (!Number.isInteger(n) || n < 1 || n > MAX_TURNS_LIMIT) {
    return `Turn limit must be an integer between 1 and ${MAX_TURNS_LIMIT}.`;
  }
  return null;
}

function tokenizePreservingQuotes(input) {
  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(input)) !== null) {
    const value = m[1] ?? m[2] ?? m[3];
    tokens.push({ value, raw: m[0], start: m.index, end: m.index + m[0].length, quoted: m[1] !== undefined || m[2] !== undefined });
  }
  return tokens;
}

export function parseGoalCommand(rawText) {
  const trimmed = String(rawText || '').trim();
  const body = trimmed.replace(/^\/goal(?:\s+|$)/i, '').trim();
  if (!body) return { ok: true, action: 'status' };

  const tokens = tokenizePreservingQuotes(body);
  const first = tokens[0].value.toLowerCase();

  if (first === 'status' && tokens.length === 1) {
    return { ok: true, action: 'status' };
  }
  if (['clear', 'stop', 'cancel', 'off'].includes(first) && tokens.length === 1) {
    return { ok: true, action: 'clear' };
  }
  if (first === 'pause' && tokens.length === 1) {
    return { ok: true, action: 'pause' };
  }
  if (first === 'resume') {
    let maxTurns = null;
    if (tokens.length > 1) {
      const t = parseTurnsArg(tokens.map((x) => x.value), 1);
      if (!t || 1 + t.consumed !== tokens.length) {
        return { ok: false, error: 'invalid_resume_args', message: 'Usage: /goal resume [#t]' };
      }
      const err = validateMaxTurns(t.value);
      if (err) return { ok: false, error: 'invalid_turns', message: err };
      maxTurns = t.value;
    }
    return { ok: true, action: 'resume', maxTurns };
  }
  if (first === 'edit') {
    const rest = body.slice(tokens[0].end).trim();
    if (!rest) return { ok: false, error: 'missing_objective', message: 'Usage: /goal edit <new objective>' };
    return { ok: true, action: 'edit', objective: rest };
  }

  let idx = 0;
  let maxTurns = null;
  let forceHarness = false;
  const strTokens = tokens.map((x) => x.value);

  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok.quoted) break;
    if (tok.value === '--harness' || tok.value === '--standard') {
      forceHarness = true;
      idx += 1;
      continue;
    }
    if (maxTurns === null) {
      const t = parseTurnsArg(strTokens, idx);
      if (t) {
        const err = validateMaxTurns(t.value);
        if (err) return { ok: false, error: 'invalid_turns', message: err };
        maxTurns = t.value;
        idx += t.consumed;
        continue;
      }
    }
    break;
  }

  const objective = idx < tokens.length ? body.slice(tokens[idx].start).trim() : '';
  if (!objective) {
    if (maxTurns !== null) {
      return { ok: true, action: 'update_turns', maxTurns };
    }
    return { ok: false, error: 'missing_objective', message: 'Usage: /goal [#t] <objective> | status | pause | resume | clear' };
  }
  // A leading time budget ("/goal 60m <objective>") stays in the objective the agent receives, and is
  // also recorded so a timed run is never treated as finished merely because one turn ended.
  const durationMs = parseGoalDurationToken(tokens[idx]);
  return { ok: true, action: 'set', objective, maxTurns, forceHarness, ...(durationMs ? { durationMs } : {}) };
}

function parseLeadingEvery(tokens, idx) {
  if (!tokens[idx] || tokens[idx].quoted || tokens[idx].value.toLowerCase() !== 'every') return null;
  const next = tokens[idx + 1];
  if (!next || next.quoted) return null;
  const direct = parseIntervalToken(next.value);
  if (direct !== null) return { intervalMs: direct, consumed: 2 };
  const low = next.value.toLowerCase();
  if (UNIT_MS[low]) return { intervalMs: UNIT_MS[low], consumed: 2 };
  if (/^\d+(?:\.\d+)?$/.test(next.value) && tokens[idx + 2] && !tokens[idx + 2].quoted) {
    const u = UNIT_MS[tokens[idx + 2].value.toLowerCase()];
    const n = Number(next.value);
    if (u && Number.isFinite(n) && n > 0) {
      return { intervalMs: Math.round(n * u), consumed: 3 };
    }
  }
  return null;
}

function extractTrailingEvery(prompt) {
  const m = prompt.match(/\s+every\s+(?:(\d+(?:\.\d+)?)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)|(second|minute|hour|day))$/i);
  if (!m) return null;
  let intervalMs = null;
  if (m[1] && m[2]) {
    const n = Number(m[1]);
    const u = UNIT_MS[m[2].toLowerCase()];
    if (Number.isFinite(n) && n > 0 && u) intervalMs = Math.round(n * u);
  } else if (m[3]) {
    intervalMs = UNIT_MS[m[3].toLowerCase()] || null;
  }
  if (!intervalMs) return null;
  const cleaned = prompt.slice(0, m.index).trim();
  if (!cleaned) return null;
  return { intervalMs, prompt: cleaned };
}

export function parseLoopCommand(rawText, { minIntervalMs = MIN_LOOP_INTERVAL_MS } = {}) {
  const trimmed = String(rawText || '').trim();
  const body = trimmed.replace(/^\/loop(?:\s+|$)/i, '').trim();
  if (!body) return { ok: true, action: 'status' };

  const tokens = tokenizePreservingQuotes(body);
  const first = tokens[0].value.toLowerCase();

  if ((first === 'status' || first === 'list') && tokens.length === 1) {
    return { ok: true, action: 'status' };
  }
  if (['stop', 'clear', 'cancel', 'off'].includes(first) && tokens.length === 1) {
    return { ok: true, action: 'stop' };
  }
  if (first === 'pause' && tokens.length === 1) {
    return { ok: true, action: 'pause' };
  }
  if (first === 'resume' && tokens.length === 1) {
    return { ok: true, action: 'resume' };
  }

  const strTokens = tokens.map((x) => x.value);
  let idx = 0;
  let intervalMs = null;
  let cronExpr = null;
  let maxTurns = null;

  // Support leading bare "/loop 5 10 <prompt>" (#m #t shorthand with bare integers)
  if (
    tokens.length >= 3
    && !tokens[0].quoted && !tokens[1].quoted
    && /^\d+$/.test(tokens[0].value) && /^\d+$/.test(tokens[1].value)
    && !/^turns?$/i.test(tokens[2].value)
  ) {
    const mins = Number(tokens[0].value);
    const turns = Number(tokens[1].value);
    if (mins > 0 && mins <= 43200) {
      const turnErr = validateMaxTurns(turns);
      if (turnErr) return { ok: false, error: 'invalid_turns', message: turnErr };
      intervalMs = mins * 60_000;
      maxTurns = turns;
      idx = 2;
    }
  }

  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok.quoted) break;
    const low = tok.value.toLowerCase();

    if ((low === '--cron' || low === 'cron') && cronExpr === null && tokens[idx + 1]) {
      const candidate = tokens[idx + 1].value;
      const parsed = parseCronExpr(candidate);
      if (!parsed) {
        return { ok: false, error: 'invalid_cron', message: `Invalid 5-field cron expression: "${candidate}" (expected "min hour dom mon dow", e.g. "*/5 * * * *").` };
      }
      cronExpr = parsed.expr;
      idx += 2;
      continue;
    }

    if ((low === '--interval' || low === '-m') && intervalMs === null && tokens[idx + 1]) {
      const parsed = parseIntervalToken(tokens[idx + 1].value)
        ?? (/^\d+(?:\.\d+)?$/.test(tokens[idx + 1].value) ? Math.round(Number(tokens[idx + 1].value) * 60_000) : null);
      if (parsed === null || parsed <= 0) {
        return { ok: false, error: 'invalid_interval', message: `Invalid loop interval "${tokens[idx + 1].value}". Use e.g. 30s, 5m, 1h.` };
      }
      intervalMs = parsed;
      idx += 2;
      continue;
    }

    if (low.startsWith('interval=') && intervalMs === null) {
      const rawVal = tok.value.slice('interval='.length);
      const parsed = parseIntervalToken(rawVal)
        ?? (/^\d+(?:\.\d+)?$/.test(rawVal) ? Math.round(Number(rawVal) * 60_000) : null);
      if (parsed === null || parsed <= 0) {
        return { ok: false, error: 'invalid_interval', message: `Invalid loop interval "${rawVal}". Use e.g. 30s, 5m, 1h.` };
      }
      intervalMs = parsed;
      idx += 1;
      continue;
    }

    if (intervalMs === null && cronExpr === null) {
      const ev = parseLeadingEvery(tokens, idx);
      if (ev) {
        intervalMs = ev.intervalMs;
        idx += ev.consumed;
        continue;
      }
      const parsedIv = parseIntervalToken(tok.value);
      if (parsedIv !== null) {
        intervalMs = parsedIv;
        idx += 1;
        continue;
      }
    }

    if (maxTurns === null) {
      const t = parseTurnsArg(strTokens, idx);
      if (t) {
        const err = validateMaxTurns(t.value);
        if (err) return { ok: false, error: 'invalid_turns', message: err };
        maxTurns = t.value;
        idx += t.consumed;
        continue;
      }
      // After an interval or cron, a bare positive integer followed by prompt text is maxTurns (e.g. /loop 5m 10 check deploy)
      if ((intervalMs !== null || cronExpr !== null) && /^\d+$/.test(tok.value) && idx + 1 < tokens.length) {
        const n = Number(tok.value);
        const err = validateMaxTurns(n);
        if (err) return { ok: false, error: 'invalid_turns', message: err };
        maxTurns = n;
        idx += 1;
        continue;
      }
    }

    break;
  }

  let prompt = idx < tokens.length ? body.slice(tokens[idx].start).trim() : '';
  if (!prompt) {
    return {
      ok: false,
      error: 'missing_prompt',
      message: 'Usage: /loop [#m] [#t] <prompt> | --cron "<expr>" [#t] <prompt> | status | pause | resume | stop',
    };
  }

  if (intervalMs === null && cronExpr === null) {
    const trailing = extractTrailingEvery(prompt);
    if (trailing) {
      intervalMs = trailing.intervalMs;
      prompt = trailing.prompt;
    }
  }

  const intervalDefaulted = intervalMs === null && cronExpr === null;
  if (intervalDefaulted) intervalMs = DEFAULT_LOOP_INTERVAL_MS;

  if (intervalMs !== null) {
    if (intervalMs < minIntervalMs) {
      return {
        ok: false,
        error: 'interval_too_short',
        message: `Loop interval must be at least ${formatIntervalMs(minIntervalMs)}.`,
      };
    }
    if (intervalMs > MAX_LOOP_INTERVAL_MS) {
      return {
        ok: false,
        error: 'interval_too_long',
        message: 'Loop interval cannot exceed 30 days.',
      };
    }
  }

  return {
    ok: true,
    action: 'start',
    prompt,
    intervalMs: cronExpr ? null : intervalMs,
    intervalLabel: cronExpr ? `cron(${cronExpr})` : formatIntervalMs(intervalMs),
    intervalDefaulted,
    cronExpr,
    maxTurns,
  };
}

/**
 * Replace fenced code blocks and inline backtick spans with equal-length spaces
 * so completion markers inside code examples/documentation never trigger falsely.
 */
function maskCodeForMarkerScan(text) {
  const s = String(text || '');
  // Mask fenced code blocks (```...```) then inline code (`...`)
  return s
    .replace(/```[\s\S]*?```/g, (m) => ' '.repeat(m.length))
    .replace(/`[^`\n]+`/g, (m) => ' '.repeat(m.length));
}

function stripRangeList(text, ranges) {
  if (!ranges.length) return text;
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  let out = '';
  let pos = 0;
  for (const [start, end] of sorted) {
    if (start < pos) continue;
    out += text.slice(pos, start);
    pos = end;
  }
  out += text.slice(pos);
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

export function parseGoalOutcome(text) {
  const raw = String(text || '');
  const masked = maskCodeForMarkerScan(raw);
  const ranges = [];
  let outcome = null;
  let reason = null;

  const achievedRe = /<!--\s*GOAL_(?:ACHIEVED|COMPLETE)\s*-->/gi;
  const cancelledRe = /<!--\s*GOAL_CANCELLED\s*-->/gi;
  const blockedRe = /<!--\s*GOAL_BLOCKED(?:\s*:\s*([\s\S]*?))?\s*-->/gi;

  for (const m of masked.matchAll(achievedRe)) {
    ranges.push([m.index, m.index + m[0].length]);
    outcome = 'achieved';
  }
  for (const m of masked.matchAll(cancelledRe)) {
    ranges.push([m.index, m.index + m[0].length]);
    if (!outcome) outcome = 'cancelled';
  }
  for (const m of masked.matchAll(blockedRe)) {
    ranges.push([m.index, m.index + m[0].length]);
    if (!outcome) {
      outcome = 'blocked';
      const rawMatch = raw.slice(m.index, m.index + m[0].length);
      const inner = rawMatch.match(/<!--\s*GOAL_BLOCKED(?:\s*:\s*([\s\S]*?))?\s*-->/i);
      reason = (inner?.[1] || '').trim().slice(0, 240) || 'Blocked pending operator input';
    }
  }

  return {
    outcome,
    reason,
    cleanedText: ranges.length ? stripRangeList(raw, ranges) : raw,
  };
}

export function parseLoopOutcome(text) {
  const raw = String(text || '');
  const masked = maskCodeForMarkerScan(raw);
  const ranges = [];
  let stop = false;
  const stopRe = /<!--\s*LOOP_(?:STOP|COMPLETE|DONE)\s*-->/gi;
  for (const m of masked.matchAll(stopRe)) {
    ranges.push([m.index, m.index + m[0].length]);
    stop = true;
  }
  return {
    stop,
    cleanedText: ranges.length ? stripRangeList(raw, ranges) : raw,
  };
}

export function normalizeProviderGoalStatus(provider, rawStatus) {
  const s = String(rawStatus || '').trim().toLowerCase();
  if (!s) return null;
  if (s === 'active' || s === 'executing' || s === 'running') return 'active';
  if (s === 'complete' || s === 'completed' || s === 'goal_completed' || s === 'achieved' || s === 'met') return 'achieved';
  if (s === 'blocked') return 'blocked';
  if (s === 'budgetlimited' || s === 'budget_limited' || s === 'budget_exceeded' || s === 'limit_reached') return 'limit_reached';
  if (s === 'usagelimited' || s === 'usage_limited' || s === 'paused' || s.endsWith('_paused') || s === 'stalled') return 'paused';
  if (s === 'cleared' || s === 'cancelled' || s === 'canceled') return 'cancelled';
  return null;
}

export function buildHarnessGoalPrompt(goal, turnNumber, { isContinuation = false } = {}) {
  const capLabel = goal.maxTurns ? ` of ${goal.maxTurns}` : '';
  if (!isContinuation) {
    return [
      `[TEHarness Goal · Turn ${turnNumber}${capLabel}]`,
      'Objective:',
      goal.objective,
      '',
      'Goal contract:',
      `- Work thoroughly toward the complete objective above and verify your results before stopping.${goal.maxTurns ? ` Maximum turns: ${goal.maxTurns}.` : ' Runs across turns until achieved.'}`,
      '- Do not shrink the objective to fit a single turn; if more steps remain, make concrete progress and report what is left so the next turn continues.',
      `- Once the entire objective is verified complete, include ${GOAL_ACHIEVED_MARKER} on its own line at the end of your reply.`,
      `- If the operator explicitly asked to stop or cancel this goal, include ${GOAL_CANCELLED_MARKER}.`,
      '- Only if genuinely blocked on operator input or an unresolvable external prerequisite, include <!-- GOAL_BLOCKED: brief reason -->.',
    ].join('\n');
  }
  return [
    `[TEHarness Goal · Turn ${turnNumber}${capLabel} — Continuation]`,
    'Continue working toward the active goal:',
    goal.objective,
    '',
    'Audit what has already been completed vs what remains, execute the next concrete steps, and verify end-to-end.',
    `Only include ${GOAL_ACHIEVED_MARKER} once the full objective is verified complete (or <!-- GOAL_BLOCKED: brief reason --> if genuinely blocked on operator input).`,
  ].join('\n');
}


export function isProviderGoalLimitRejection(text) {
  return /goal condition is limited to\s+\d+\s+characters/i.test(String(text || ''));
}

/**
 * teharness:D414 — Antigravity native /goal must not carry an overlay, a handoff,
 * or a condition longer than Antigravity's own parser accepts. Those turns use the
 * harness goal prompt, which does not start with /goal.
 */
export function agyGoalDelivery({ slashLead, trailingContext = '', objective = '', turnNumber = 1, overlayAttached = false, handoffAttached = false } = {}) {
  const lead = String(slashLead || '');
  const trailing = String(trailingContext || '').trim();
  const goalLead = /^\/goal(?:\s|$)/i.test(lead);
  const turn = Number(turnNumber) > 0 ? Number(turnNumber) : 1;
  const combined = trailing ? `${lead}\n\n${trailing}` : lead;
  const framingAttached = Boolean(overlayAttached)
    || Boolean(handoffAttached)
    || /(?:^|\n)Assigned folder:/i.test(trailing)
    || /\[TEHarness on /i.test(trailing)
    || /\[Context handoff from /i.test(trailing);
  if (goalLead && (framingAttached || combined.length > 4000)) {
    const cleanObjective = String(objective || lead.replace(/^\/goal\s+/i, '')).trim();
    const harnessText = buildHarnessGoalPrompt(
      { objective: cleanObjective, maxTurns: null },
      turn,
      { isContinuation: turn > 1 },
    );
    return { kind: 'harness', prompt: trailing ? `${harnessText}\n\n${trailing}` : harnessText };
  }
  return { kind: 'native', prompt: combined };
}

export function buildCodexGoalContinuationPrompt(goal, turnNumber) {
  return [
    `Continue working toward the active thread goal (turn ${turnNumber}):`,
    goal.objective,
    '',
    'Review progress so far, complete remaining work, verify end-to-end, and mark the goal complete when achieved.',
  ].join('\n');
}

export function buildLoopTurnPrompt(loop, turnNumber) {
  const capLabel = loop.maxTurns ? ` of ${loop.maxTurns}` : '';
  const schedLabel = loop.cronExpr ? `cron ${loop.cronExpr}` : `every ${loop.intervalLabel || formatIntervalMs(loop.intervalMs)}`;
  return [
    `[TEHarness Loop · Turn ${turnNumber}${capLabel} · ${schedLabel}]`,
    loop.prompt,
    '',
    `(Scheduled recurring loop turn. Perform one pass cleanly without polling inline. If the condition is permanently finished and this loop should end early, include ${LOOP_STOP_MARKER} on its own line at the end of your reply.)`,
  ].join('\n');
}

export function formatGoalStatusText(goal, capability = null) {
  if (!goal) {
    const styleNote = capability?.nativeGoal
      ? `Native ${capability.goalStyle} /goal is offered on this lead (pass #t to use turn-capped standard mode).`
      : 'This lead uses TEHarness standard /goal (optional #t turn cap, or runs until achieved).';
    return `No goal active. Usage: \`/goal [#t] <objective>\` (or \`/goal status|pause|resume|clear\`). ${styleNote}`;
  }
  const turns = goal.maxTurns ? `${goal.turnsCompleted || 0}/${goal.maxTurns} turns` : `${goal.turnsCompleted || 0} turn${(goal.turnsCompleted || 0) === 1 ? '' : 's'}`;
  const modeLabel = goal.mode === 'provider' && goal.providerStyle ? `provider:${goal.providerStyle}` : 'standard';
  const note = goal.lastCheckNote ? ` · ${goal.lastCheckNote}` : '';
  return `Goal **${goal.status}** (${modeLabel} · ${turns}): ${goal.objective}${note}`;
}

export function formatLoopStatusText(loop) {
  if (!loop) {
    return 'No loop active. Usage: `/loop [#m] [#t] <prompt>` (e.g. `/loop 5m 10t check status`, `/loop 5m check status`, `/loop check status`) or `/loop status|pause|resume|stop`.';
  }
  const sched = loop.cronExpr ? `cron \`${loop.cronExpr}\`` : `every ${loop.intervalLabel || formatIntervalMs(loop.intervalMs)}`;
  const turns = loop.maxTurns ? `${loop.turnsCompleted || 0}/${loop.maxTurns} turns` : `${loop.turnsCompleted || 0} turn${(loop.turnsCompleted || 0) === 1 ? '' : 's'}`;
  const next = loop.status === 'active' && loop.nextFireAt ? ` · next ${loop.nextFireAt}` : '';
  const note = loop.lastNote ? ` · ${loop.lastNote}` : '';
  return `Loop **${loop.status}** (${sched} · ${turns}${next}): ${loop.prompt}${note}`;
}

// ── /scheduler (Agent-Driven Self-Scheduled Continuation) ────────────────────

const SCHED_UNIT_MS = {
  ms: 1,
  s: 1000, sec: 1000, secs: 1000, second: 1000, seconds: 1000,
  m: 60_000, min: 60_000, mins: 60_000, minute: 60_000, minutes: 60_000,
  h: 3_600_000, hr: 3_600_000, hrs: 3_600_000, hour: 3_600_000, hours: 3_600_000,
  d: 86_400_000, day: 86_400_000, days: 86_400_000,
};

export function parseDurationCompound(raw) {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().replace(/^#/, '');
  if (!clean) return null;
  // Single or compound duration like 20m, 1h30m, 2h 15m, 90s, 500ms, 1.5h
  const re = /(\d+(?:\.\d+)?)\s*(ms|seconds|second|secs|sec|s|minutes|minute|mins|min|m|hours|hour|hrs|hr|h|days|day|d)/gi;
  let total = 0;
  let consumed = 0;
  let m;
  while ((m = re.exec(clean)) !== null) {
    const gap = clean.slice(consumed, m.index).trim();
    if (gap && gap !== '+' && gap !== ',') return null;
    const n = Number(m[1]);
    const u = SCHED_UNIT_MS[m[2].toLowerCase()];
    if (!Number.isFinite(n) || n <= 0 || !u) return null;
    total += n * u;
    consumed = m.index + m[0].length;
  }
  if (consumed === 0 || clean.slice(consumed).trim() !== '') return null;
  const rounded = Math.round(total);
  return rounded > 0 ? rounded : null;
}

function validateSchedulerMaxTurns(n) {
  if (!Number.isInteger(n) || n < 1 || n > MAX_SCHEDULER_TURNS_LIMIT) {
    return `Turn limit must be an integer between 1 and ${MAX_SCHEDULER_TURNS_LIMIT}.`;
  }
  return null;
}

function validateSchedulerMaxDuration(ms, { minDurationMs = MIN_SCHEDULER_DURATION_MS } = {}) {
  if (!Number.isFinite(ms) || ms < minDurationMs) {
    return `Max time must be at least ${formatIntervalMs(minDurationMs)}.`;
  }
  if (ms > MAX_SCHEDULER_DURATION_MS) {
    return 'Max time cannot exceed 365 days.';
  }
  return null;
}

function parseSchedulerTurnsArg(tokens, idx) {
  const cur = tokens[idx];
  if (!cur) return null;
  let m = cur.match(/^#?(\d+)t$/i) || cur.match(/^x(\d+)$/i);
  if (m) return { value: Number(m[1]), consumed: 1 };
  m = cur.match(/^turns[=:](\d+)$/i) || cur.match(/^max[-_]?turns[=:](\d+)$/i);
  if (m) return { value: Number(m[1]), consumed: 1 };
  if ((cur === '--turns' || cur === '--max-turns' || cur === '-t') && tokens[idx + 1] && /^\d+$/.test(tokens[idx + 1])) {
    return { value: Number(tokens[idx + 1]), consumed: 2 };
  }
  if (/^\d+$/.test(cur) && tokens[idx + 1] && /^turns?$/i.test(tokens[idx + 1])) {
    return { value: Number(cur), consumed: 2 };
  }
  return null;
}

function parseSchedulerMaxTimeArg(tokens, idx) {
  const cur = tokens[idx];
  if (!cur) return null;
  const low = cur.toLowerCase();
  if ((low === '--max-time' || low === '--max' || low === '-m') && tokens[idx + 1]) {
    const rawVal = tokens[idx + 1];
    const ms = parseDurationCompound(rawVal)
      ?? (/^\d+(?:\.\d+)?$/.test(rawVal) ? Math.round(Number(rawVal) * 60_000) : null);
    if (ms === null) return { error: `Invalid max time "${rawVal}". Use e.g. 60m, 4h, 1d.` };
    return { value: ms, consumed: 2 };
  }
  const kv = cur.match(/^(?:max|time|max[-_]?time)[=:](.+)$/i);
  if (kv) {
    const rawVal = kv[1];
    const ms = parseDurationCompound(rawVal)
      ?? (/^\d+(?:\.\d+)?$/.test(rawVal) ? Math.round(Number(rawVal) * 60_000) : null);
    if (ms === null) return { error: `Invalid max time "${rawVal}". Use e.g. 60m, 4h, 1d.` };
    return { value: ms, consumed: 1 };
  }
  const direct = parseDurationCompound(cur);
  if (direct !== null) return { value: direct, consumed: 1 };
  return null;
}

export function parseSchedulerCommand(rawText, { minDurationMs = MIN_SCHEDULER_DURATION_MS } = {}) {
  const trimmed = String(rawText || '').trim();
  const body = trimmed.replace(/^\/sc?heduler(?:\s+|$)/i, '').trim();
  if (!body) return { ok: true, action: 'status' };

  const tokens = tokenizePreservingQuotes(body);
  const first = tokens[0].value.toLowerCase();

  if ((first === 'status' || first === 'list') && tokens.length === 1) {
    return { ok: true, action: 'status' };
  }
  if (['stop', 'clear', 'cancel', 'off'].includes(first) && tokens.length === 1) {
    return { ok: true, action: 'stop' };
  }
  if (first === 'pause' && tokens.length === 1) {
    return { ok: true, action: 'pause' };
  }
  if ((first === 'wake' || first === 'now') && tokens.length === 1) {
    return { ok: true, action: 'wake' };
  }
  if (first === 'edit') {
    const rest = body.slice(tokens[0].end).trim();
    if (!rest) return { ok: false, error: 'missing_objective', message: 'Usage: /scheduler edit <new objective>' };
    return { ok: true, action: 'edit', objective: rest };
  }
  if (first === 'resume') {
    const strTokens = tokens.map((x) => x.value);
    let idx = 1;
    let maxDurationMs = null;
    let maxTurns = null;
    while (idx < tokens.length) {
      if (maxDurationMs === null) {
        const mt = parseSchedulerMaxTimeArg(strTokens, idx);
        if (mt?.error) return { ok: false, error: 'invalid_max_time', message: mt.error };
        if (mt) {
          const err = validateSchedulerMaxDuration(mt.value, { minDurationMs });
          if (err) return { ok: false, error: 'invalid_max_time', message: err };
          maxDurationMs = mt.value;
          idx += mt.consumed;
          continue;
        }
      }
      if (maxTurns === null) {
        const tt = parseSchedulerTurnsArg(strTokens, idx);
        if (tt) {
          const err = validateSchedulerMaxTurns(tt.value);
          if (err) return { ok: false, error: 'invalid_turns', message: err };
          maxTurns = tt.value;
          idx += tt.consumed;
          continue;
        }
      }
      return { ok: false, error: 'invalid_resume_args', message: 'Usage: /scheduler resume [#m] [#t]' };
    }
    return { ok: true, action: 'resume', maxDurationMs, maxTurns };
  }

  const strTokens = tokens.map((x) => x.value);
  let idx = 0;
  let maxDurationMs = null;
  let maxTurns = null;
  let minTimeMs = null;
  let minTurns = null;
  let intervalMs = null;
  const limitKeyword = (i) => {
    const t = tokens[i];
    if (!t || t.quoted) return null;
    const w = t.value.toLowerCase();
    return (w === 'min' || w === 'max' || w === 'interval') ? w : null;
  };

  // Support leading bare "/scheduler 60 10 <objective>" (#m minutes, #t turns shorthand)
  if (
    tokens.length >= 3
    && !tokens[0].quoted && !tokens[1].quoted
    && /^\d+$/.test(tokens[0].value) && /^\d+$/.test(tokens[1].value)
    && !/^turns?$/i.test(tokens[2].value)
  ) {
    const mins = Number(tokens[0].value);
    const turns = Number(tokens[1].value);
    const durMs = mins * 60_000;
    const durErr = validateSchedulerMaxDuration(durMs, { minDurationMs });
    if (durErr) return { ok: false, error: 'invalid_max_time', message: durErr };
    const turnErr = validateSchedulerMaxTurns(turns);
    if (turnErr) return { ok: false, error: 'invalid_turns', message: turnErr };
    maxDurationMs = durMs;
    maxTurns = turns;
    idx = 2;
  }

  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok.quoted) break;

    const kw = limitKeyword(idx + 1);
    if (kw) {
      const ms = parseDurationCompound(tok.value);
      if (ms !== null) {
        if (kw === 'max') {
          if (maxDurationMs !== null) break;
          const err = validateSchedulerMaxDuration(ms, { minDurationMs });
          if (err) return { ok: false, error: 'invalid_max_time', message: err };
          maxDurationMs = ms;
        } else if (kw === 'min') {
          if (minTimeMs !== null) break;
          const err = validateSchedulerMaxDuration(ms, { minDurationMs });
          if (err) return { ok: false, error: 'invalid_min_time', message: err.replace(/^Max time/, 'Min time') };
          minTimeMs = ms;
        } else {
          if (intervalMs !== null) break;
          if (ms < MIN_SCHEDULER_WAKE_MS || ms > MAX_SCHEDULER_WAKE_MS) {
            return { ok: false, error: 'invalid_interval', message: `Interval must be between ${formatIntervalMs(MIN_SCHEDULER_WAKE_MS)} and ${formatIntervalMs(MAX_SCHEDULER_WAKE_MS)}.` };
          }
          intervalMs = ms;
        }
        idx += 2;
        continue;
      }
      const tm = tok.value.match(/^#?(\d+)t$/i);
      if (tm) {
        if (kw === 'interval') return { ok: false, error: 'invalid_interval', message: 'Interval must be a time, such as 15m.' };
        const n = Number(tm[1]);
        const err = validateSchedulerMaxTurns(n);
        if (err) return { ok: false, error: 'invalid_turns', message: err };
        if (kw === 'max') {
          if (maxTurns !== null) break;
          maxTurns = n;
        } else {
          if (minTurns !== null) break;
          minTurns = n;
        }
        idx += 2;
        continue;
      }
    }

    if (maxDurationMs === null) {
      const mt = parseSchedulerMaxTimeArg(strTokens, idx);
      if (mt?.error) return { ok: false, error: 'invalid_max_time', message: mt.error };
      if (mt) {
        const err = validateSchedulerMaxDuration(mt.value, { minDurationMs });
        if (err) return { ok: false, error: 'invalid_max_time', message: err };
        maxDurationMs = mt.value;
        idx += mt.consumed;
        continue;
      }
    }

    if (maxTurns === null) {
      const tt = parseSchedulerTurnsArg(strTokens, idx);
      if (tt) {
        const err = validateSchedulerMaxTurns(tt.value);
        if (err) return { ok: false, error: 'invalid_turns', message: err };
        maxTurns = tt.value;
        idx += tt.consumed;
        continue;
      }
      // After #m is already parsed, a bare positive integer followed by objective text is #t
      if (maxDurationMs !== null && /^\d+$/.test(tok.value) && idx + 1 < tokens.length) {
        const n = Number(tok.value);
        const err = validateSchedulerMaxTurns(n);
        if (err) return { ok: false, error: 'invalid_turns', message: err };
        maxTurns = n;
        idx += 1;
        continue;
      }
    }

    break;
  }

  const objective = idx < tokens.length ? body.slice(tokens[idx].start).trim() : '';
  if (!objective) {
    return {
      ok: false,
      error: 'missing_objective',
      message: 'Usage: /scheduler [#m min|max] [#t min|max] [#m interval] <objective> | status | pause | resume | wake | stop',
    };
  }
  if (minTimeMs !== null && maxDurationMs !== null && minTimeMs > maxDurationMs) {
    return { ok: false, error: 'invalid_min_time', message: 'Min time cannot be longer than max time.' };
  }
  if (minTurns !== null && maxTurns !== null && minTurns > maxTurns) {
    return { ok: false, error: 'invalid_turns', message: 'Min turns cannot be more than max turns.' };
  }
  return {
    ok: true,
    action: 'start',
    objective,
    maxDurationMs,
    maxDurationLabel: maxDurationMs ? formatIntervalMs(maxDurationMs) : null,
    maxTurns,
    minDurationMs: minTimeMs,
    minDurationLabel: minTimeMs ? formatIntervalMs(minTimeMs) : null,
    minTurns,
    intervalMs,
    intervalLabel: intervalMs ? formatIntervalMs(intervalMs) : null,
  };
}

export function parseWakeSpec(rawWhen, nowMs = Date.now(), { minWakeMs = MIN_SCHEDULER_WAKE_MS, maxWakeMs = MAX_SCHEDULER_WAKE_MS } = {}) {
  const s = String(rawWhen || '').trim().replace(/^(?:in|after|at)\s+/i, '').trim();
  if (!s) return { ok: false, error: 'empty_wake_spec' };

  // 1. Relative duration (e.g., 15m, 1h30m, 45s, 2h, 200ms)
  const relMs = parseDurationCompound(s);
  if (relMs !== null) {
    const clampedMs = Math.max(minWakeMs, relMs);
    if (clampedMs > maxWakeMs) return { ok: false, error: 'wake_too_far' };
    const wakeAtMs = nowMs + clampedMs;
    return {
      ok: true,
      wakeAtMs,
      wakeAtIso: new Date(wakeAtMs).toISOString(),
      delayMs: clampedMs,
      label: formatIntervalMs(clampedMs),
    };
  }

  // 2. Absolute ISO-8601 date/time (requires explicit date YYYY-MM-DD)
  if (/^\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}/.test(s)) {
    const normalized = s.includes('T') ? s : s.replace(' ', 'T');
    const parsedMs = Date.parse(normalized);
    if (Number.isFinite(parsedMs)) {
      const delayMs = Math.max(minWakeMs, parsedMs - nowMs);
      if (delayMs > maxWakeMs) return { ok: false, error: 'wake_too_far' };
      const wakeAtMs = nowMs + delayMs;
      return {
        ok: true,
        wakeAtMs,
        wakeAtIso: new Date(wakeAtMs).toISOString(),
        delayMs,
        label: new Date(wakeAtMs).toISOString(),
      };
    }
  }

  // 3. Wall-clock HH:MM[:SS] [am|pm] [UTC|Z]
  const hm = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?\s*(utc|z)?$/i);
  if (hm) {
    let h = Number(hm[1]);
    const mi = Number(hm[2]);
    const se = hm[3] ? Number(hm[3]) : 0;
    const mer = hm[4]?.toLowerCase() || '';
    const isUtc = Boolean(hm[5]);
    if (mer === 'pm' && h < 12) h += 12;
    if (mer === 'am' && h === 12) h = 0;
    if (h >= 0 && h <= 23 && mi >= 0 && mi <= 59 && se >= 0 && se <= 59) {
      const target = new Date(nowMs);
      if (isUtc) {
        target.setUTCHours(h, mi, se, 0);
        if (target.getTime() <= nowMs + 1000) target.setUTCDate(target.getUTCDate() + 1);
      } else {
        target.setHours(h, mi, se, 0);
        if (target.getTime() <= nowMs + 1000) target.setDate(target.getDate() + 1);
      }
      const delayMs = Math.max(minWakeMs, target.getTime() - nowMs);
      if (delayMs <= maxWakeMs) {
        const wakeAtMs = nowMs + delayMs;
        return {
          ok: true,
          wakeAtMs,
          wakeAtIso: new Date(wakeAtMs).toISOString(),
          delayMs,
          label: formatIntervalMs(delayMs),
        };
      }
    }
  }

  return { ok: false, error: 'unparseable_wake_spec' };
}

function parseScheduleToolInput(rawName, rawInput) {
  const lowerName = String(rawName || '').trim().toLowerCase();
  const isDirectSchedule = lowerName === 'schedule' || lowerName.endsWith('__schedule') || lowerName.endsWith(':schedule');
  const isCallMcp = lowerName === 'call_mcp_tool' || lowerName.endsWith('__call_mcp_tool');
  if (!isDirectSchedule && !isCallMcp) return null;
  if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    if (isCallMcp) {
      const target = String(rawInput.ToolName ?? rawInput.toolName ?? '').trim().toLowerCase();
      if (target !== 'schedule') return null;
      const args = rawInput.Arguments ?? rawInput.arguments;
      return (args && typeof args === 'object' && !Array.isArray(args)) ? args : null;
    }
    return rawInput;
  }
  if (typeof rawInput !== 'string' || !rawInput.trim()) return null;
  const trimmed = rawInput.trim();
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (isCallMcp) {
        const target = String(parsed.ToolName ?? parsed.toolName ?? '').trim().toLowerCase();
        if (target !== 'schedule') return null;
        const args = parsed.Arguments ?? parsed.arguments;
        return (args && typeof args === 'object' && !Array.isArray(args)) ? args : null;
      }
      return parsed;
    }
  } catch {
    // Connect progress truncates toolEvent.input to 240 chars; recover schedule parameters safely.
    if (isCallMcp && !/"(?:ToolName|toolName)"\s*:\s*"schedule"/i.test(trimmed)) return null;
    const durMatch = trimmed.match(/"(?:DurationSeconds|durationSeconds)"\s*:\s*(\d+(?:\.\d+)?)/);
    const cronMatch = trimmed.match(/"(?:CronExpression|cronExpression)"\s*:\s*"([^"]+)"/);
    const promptMatch = trimmed.match(/"(?:Prompt|prompt)"\s*:\s*"((?:\\.|[^"\\])*)/);
    if (!durMatch && !cronMatch) return null;
    const promptRaw = promptMatch ? promptMatch[1].replace(/\\"/g, '"').replace(/\\n/g, ' ').trim() : '';
    return {
      ...(durMatch ? { DurationSeconds: Number(durMatch[1]) } : {}),
      ...(cronMatch ? { CronExpression: cronMatch[1] } : {}),
      ...(promptRaw ? { Prompt: promptRaw } : {}),
    };
  }
  return null;
}

export function extractToolSchedulerWake(toolEvents, nowMs = Date.now(), { minWakeMs = MIN_SCHEDULER_WAKE_MS, maxWakeMs = MAX_SCHEDULER_WAKE_MS } = {}) {
  if (!Array.isArray(toolEvents) || !toolEvents.length) return null;
  let sawLaterActionTool = false;
  for (let i = toolEvents.length - 1; i >= 0; i -= 1) {
    const ev = toolEvents[i];
    if (!ev || typeof ev !== 'object') continue;
    const rawName = String(ev.name || ev.toolName || '').trim();
    const lowerName = rawName.toLowerCase();
    const params = parseScheduleToolInput(rawName, ev.input);
    if (!params) {
      if (lowerName !== 'update_steps' && lowerName !== 'manage_task' && !lowerName.endsWith('__update_steps') && !lowerName.endsWith('__manage_task')) {
        sawLaterActionTool = true;
      }
      continue;
    }
    if (ev.status === 'error') continue;
    const note = String(params.Prompt ?? params.prompt ?? '').trim().slice(0, 240) || null;
    const durSec = Number(params.DurationSeconds ?? params.durationSeconds);
    if (Number.isFinite(durSec) && durSec > 0) {
      const durMs = Math.round(durSec * 1000);
      const startedMs = Number(ev.startedAt);
      const hasStartedAt = Number.isFinite(startedMs) && startedMs > 0 && startedMs <= nowMs;
      if (hasStartedAt) {
        const rawWakeAtMs = startedMs + durMs;
        if (rawWakeAtMs <= nowMs) return null;
        const delayMs = Math.max(minWakeMs, rawWakeAtMs - nowMs);
        if (delayMs > maxWakeMs) return null;
        const wakeAtMs = nowMs + delayMs;
        return {
          ok: true,
          wakeAtMs,
          wakeAtIso: new Date(wakeAtMs).toISOString(),
          delayMs,
          label: formatIntervalMs(delayMs),
          note,
        };
      }
      if (sawLaterActionTool) return null;
      const delayMs = Math.max(minWakeMs, durMs);
      if (delayMs > maxWakeMs) return null;
      const wakeAtMs = nowMs + delayMs;
      return {
        ok: true,
        wakeAtMs,
        wakeAtIso: new Date(wakeAtMs).toISOString(),
        delayMs,
        label: formatIntervalMs(delayMs),
        note,
      };
    }
    const cronRaw = typeof (params.CronExpression ?? params.cronExpression) === 'string'
      ? (params.CronExpression ?? params.cronExpression).trim()
      : '';
    if (cronRaw) {
      const nextMs = nextCronTimeMs(cronRaw, nowMs);
      if (nextMs !== null) {
        const delayMs = Math.max(minWakeMs, nextMs - nowMs);
        if (delayMs <= maxWakeMs) {
          const wakeAtMs = nowMs + delayMs;
          return {
            ok: true,
            wakeAtMs,
            wakeAtIso: new Date(wakeAtMs).toISOString(),
            delayMs,
            label: formatIntervalMs(delayMs),
            note,
          };
        }
      }
    }
    return null;
  }
  return null;
}

export function parseSchedulerOutcome(text, nowMs = Date.now(), { minWakeMs = MIN_SCHEDULER_WAKE_MS, maxWakeMs = MAX_SCHEDULER_WAKE_MS, toolEvents = null } = {}) {
  const raw = String(text || '');
  const masked = maskCodeForMarkerScan(raw);
  const ranges = [];
  let outcome = null;
  let reason = null;
  let wakeSpec = null;

  const doneRe = /<!--\s*SCHEDULER_(?:DONE|ACHIEVED|COMPLETE)\s*-->/gi;
  const cancelledRe = /<!--\s*SCHEDULER_CANCELLED\s*-->/gi;
  const blockedRe = /<!--\s*SCHEDULER_BLOCKED(?:\s*:\s*([\s\S]*?))?\s*-->/gi;
  const wakeCommentRe = /<!--\s*(?:SCHEDULER_WAKE|WAKE)\s*:\s*([\s\S]*?)\s*-->/gi;
  const wakeBracketRe = /\[TEHarness\s+wake\s*:\s*([^\]]+)\]/gi;

  for (const m of masked.matchAll(doneRe)) {
    ranges.push([m.index, m.index + m[0].length]);
    outcome = 'done';
  }
  for (const m of masked.matchAll(cancelledRe)) {
    ranges.push([m.index, m.index + m[0].length]);
    if (!outcome) outcome = 'cancelled';
  }
  for (const m of masked.matchAll(blockedRe)) {
    ranges.push([m.index, m.index + m[0].length]);
    if (!outcome) {
      outcome = 'blocked';
      const rawMatch = raw.slice(m.index, m.index + m[0].length);
      const inner = rawMatch.match(/<!--\s*SCHEDULER_BLOCKED(?:\s*:\s*([\s\S]*?))?\s*-->/i);
      reason = (inner?.[1] || '').trim().slice(0, 240) || 'Blocked pending operator input';
    }
  }

  const handleWakeMatch = (m, extractPayload) => {
    ranges.push([m.index, m.index + m[0].length]);
    const rawMatch = raw.slice(m.index, m.index + m[0].length);
    const payload = extractPayload(rawMatch);
    if (!payload) return;
    const pipeIdx = payload.indexOf('|');
    const whenPart = (pipeIdx >= 0 ? payload.slice(0, pipeIdx) : payload).trim();
    const notePart = (pipeIdx >= 0 ? payload.slice(pipeIdx + 1) : '').trim().slice(0, 240);
    const parsed = parseWakeSpec(whenPart, nowMs, { minWakeMs, maxWakeMs });
    if (parsed.ok) {
      wakeSpec = { ...parsed, note: notePart || null };
    }
  };

  for (const m of masked.matchAll(wakeCommentRe)) {
    handleWakeMatch(m, (rm) => rm.match(/<!--\s*(?:SCHEDULER_WAKE|WAKE)\s*:\s*([\s\S]*?)\s*-->/i)?.[1] || '');
  }
  for (const m of masked.matchAll(wakeBracketRe)) {
    handleWakeMatch(m, (rm) => rm.match(/\[TEHarness\s+wake\s*:\s*([^\]]+)\]/i)?.[1] || '');
  }

  if (!outcome && !wakeSpec && Array.isArray(toolEvents) && toolEvents.length) {
    wakeSpec = extractToolSchedulerWake(toolEvents, nowMs, { minWakeMs, maxWakeMs });
  }

  if (!outcome && wakeSpec) {
    outcome = 'wake';
    reason = wakeSpec.note || null;
  }

  return {
    outcome,
    reason,
    wakeAtMs: wakeSpec?.wakeAtMs ?? null,
    wakeAtIso: wakeSpec?.wakeAtIso ?? null,
    wakeDelayMs: wakeSpec?.delayMs ?? null,
    wakeLabel: wakeSpec?.label ?? null,
    cleanedText: ranges.length ? stripRangeList(raw, ranges) : raw,
  };
}

export function schedulerMinimumUnmet(scheduler, nowMs = Date.now()) {
  if (!scheduler) return false;
  if (scheduler.minTurns && (scheduler.turnsCompleted || 0) < scheduler.minTurns) return true;
  const untilMs = scheduler.minUntilAt ? Date.parse(scheduler.minUntilAt) : NaN;
  return Number.isFinite(untilMs) && nowMs < untilMs;
}

export function applySchedulerMinAndInterval(scheduler, parsed, nowMs = Date.now(), { fallbackWakeMs = DEFAULT_SCHEDULER_FALLBACK_WAKE_MS } = {}) {
  if (!scheduler || !parsed) return parsed;
  const intervalMs = Number(scheduler.intervalMs) > 0 ? Number(scheduler.intervalMs) : null;
  if (parsed.outcome === 'done' && schedulerMinimumUnmet(scheduler, nowMs)) {
    parsed.outcome = 'wake';
    parsed.wakeAtMs = nowMs + (intervalMs || fallbackWakeMs);
    parsed.wakeAtIso = new Date(parsed.wakeAtMs).toISOString();
    parsed.reason = 'Minimum not reached yet; continuing.';
  } else if (intervalMs && (parsed.outcome === 'wake' || !parsed.outcome)) {
    parsed.outcome = 'wake';
    parsed.wakeAtMs = nowMs + intervalMs;
    parsed.wakeAtIso = new Date(parsed.wakeAtMs).toISOString();
  }
  return parsed;
}

export function buildSchedulerTurnPrompt(scheduler, turnNumber, { isWake = false, isDemand = false, nowMs = Date.now() } = {}) {
  const capLabel = scheduler.maxTurns ? ` of ${scheduler.maxTurns}` : '';
  const nowIsoStr = new Date(nowMs).toISOString();
  const limitParts = [];
  if (scheduler.maxTurns) limitParts.push(`max turns: ${scheduler.maxTurns}`);
  if (scheduler.deadlineAt) {
    const remMs = Math.max(0, Date.parse(scheduler.deadlineAt) - nowMs);
    limitParts.push(`max time: ${scheduler.maxDurationLabel || formatIntervalMs(scheduler.maxDurationMs)} (${formatIntervalMs(remMs)} remaining, deadline ${scheduler.deadlineAt})`);
  }
  if (scheduler.minTurns) limitParts.push(`min turns: ${scheduler.minTurns}`);
  if (scheduler.minUntilAt) limitParts.push(`min time: ${scheduler.minDurationLabel || formatIntervalMs(scheduler.minDurationMs)} (until ${scheduler.minUntilAt})`);
  if (scheduler.intervalMs) limitParts.push(`wake interval: ${scheduler.intervalLabel || formatIntervalMs(scheduler.intervalMs)}`);
  const limitNotes = [];
  if (scheduler.minTurns || scheduler.minUntilAt) limitNotes.push('Do not mark the task complete before the minimum is reached; TEHarness keeps waking this thread until then.');
  if (scheduler.intervalMs) limitNotes.push(`TEHarness wakes this thread every ${scheduler.intervalLabel || formatIntervalMs(scheduler.intervalMs)}; you do not need to choose a wake time.`);
  const limitLine = [limitParts.length
    ? `Limits: ${limitParts.join(' · ')}.`
    : 'Limits: none (runs until you mark it complete or the operator stops it).', ...limitNotes].join('\n');

  if (isDemand) {
    return [
      `[TEHarness Scheduler · Wake-Up Required · Current UTC: ${nowIsoStr}]`,
      'Your previous turn ended WITHOUT scheduling a wake-up time or marking the scheduled task complete.',
      'Objective:',
      scheduler.objective,
      limitLine,
      '',
      'REQUIRED ACTION BEFORE YOU STOP:',
      '- Either continue working now AND end your reply with an explicit wake-up directive on its own line:',
      `  ${SCHEDULER_WAKE_FORMAT}`,
      '  (Examples: `<!-- SCHEDULER_WAKE: 20m | check HPCC job 32712368 -->` or `<!-- SCHEDULER_WAKE: 2026-12-04T19:00:00Z | harvest eval -->`)',
      `- OR if the entire objective is verified complete, end with ${SCHEDULER_DONE_MARKER}`,
      '- OR if genuinely blocked on the operator, end with `<!-- SCHEDULER_BLOCKED: brief reason -->`',
      'Do NOT stop without one of those markers; TEHarness reliably wakes this thread at your scheduled time even across hub restarts.',
    ].join('\n');
  }

  if (!isWake) {
    return [
      `[TEHarness Scheduler · Turn ${turnNumber}${capLabel} · Current UTC: ${nowIsoStr}]`,
      'Objective:',
      scheduler.objective,
      limitLine,
      '',
      'Scheduler contract (MANDATORY — TEHarness enforces this on every stop):',
      '- Make real, verified progress on the objective right now (do NOT poll inline in a sleep loop; launch/check async work cleanly).',
      '- Before ending this turn, if any work remains (waiting on a build, training job, remote check, or next phase), you MUST schedule your exact next wake-up time on its own line at the end of your reply:',
      `  ${SCHEDULER_WAKE_FORMAT}`,
      '  (Relative duration like `15m`, `2h`, `45s`, `1h30m`, or ISO-8601 timestamp like `2026-12-04T19:30:00Z`. Each turn runs in a fresh CLI invocation, so emit this marker so TEHarness persists the wake-up to disk across server restarts.)',
      `- Only when the ENTIRE objective is verified complete, include ${SCHEDULER_DONE_MARKER} on its own line at the end of your reply.`,
      '- Only if genuinely blocked on operator input (passkey touch, destructive approval, true ambiguity), include `<!-- SCHEDULER_BLOCKED: brief reason -->`.',
      `- If the operator asked to cancel, include ${SCHEDULER_CANCELLED_MARKER}.`,
    ].join('\n');
  }

  const prevReason = scheduler.wakeReason ? `\nScheduled check note: ${scheduler.wakeReason}` : '';
  return [
    `[TEHarness Scheduler · Scheduled Wake · Turn ${turnNumber}${capLabel} · Current UTC: ${nowIsoStr}]`,
    'TEHarness woke this thread as scheduled. Continue the task:',
    scheduler.objective,
    `${limitLine}${prevReason}`,
    '',
    'Audit current state/progress, take the next concrete steps, and before stopping you MUST include either:',
    `- ${SCHEDULER_WAKE_FORMAT} (to schedule the next reliable wake-up),`,
    `- ${SCHEDULER_DONE_MARKER} (ONLY once the full objective is verified complete), or`,
    '- `<!-- SCHEDULER_BLOCKED: brief reason -->` (ONLY if genuinely blocked on the operator).',
  ].join('\n');
}

export function formatSchedulerStatusText(scheduler, nowMs = Date.now()) {
  if (!scheduler) {
    return 'No scheduler active. Usage: `/scheduler [#m min|max] [#t min|max] [#m interval] <objective>` (a bare #m or #t is a max; all optional; no limit unless set) or `/scheduler status|pause|resume|wake|stop`.';
  }
  const parts = [];
  parts.push(scheduler.maxTurns
    ? `${scheduler.turnsCompleted || 0}/${scheduler.maxTurns} turns`
    : `${scheduler.turnsCompleted || 0} turn${(scheduler.turnsCompleted || 0) === 1 ? '' : 's'}`);
  if (scheduler.maxDurationMs) {
    const remMs = scheduler.deadlineAt ? Math.max(0, Date.parse(scheduler.deadlineAt) - nowMs) : scheduler.maxDurationMs;
    parts.push(`max ${scheduler.maxDurationLabel || formatIntervalMs(scheduler.maxDurationMs)} (${formatIntervalMs(remMs)} left)`);
  } else {
    parts.push('no time limit');
  }
  if (scheduler.minTurns) parts.push(`min ${scheduler.minTurns} turns`);
  if (scheduler.minDurationMs) parts.push(`min ${scheduler.minDurationLabel || formatIntervalMs(scheduler.minDurationMs)}`);
  if (scheduler.intervalMs) parts.push(`every ${scheduler.intervalLabel || formatIntervalMs(scheduler.intervalMs)}`);
  if (scheduler.status === 'active' && scheduler.nextWakeAt) {
    parts.push(`next wake ${scheduler.nextWakeAt}`);
  }
  const reason = scheduler.wakeReason ? ` · check: ${scheduler.wakeReason}` : '';
  const note = scheduler.lastNote ? ` · ${scheduler.lastNote}` : '';
  return `Scheduler **${scheduler.status}** (${parts.join(' · ')}): ${scheduler.objective}${reason}${note}`;
}

// ── /hillclimb (Continuous Hillclimb Loop with Minimum #m / #t Floors & #d Delay) ──

const HILLCLIMB_UNIT_WORD_RE = /^(?:ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/i;
const HILLCLIMB_NON_D_UNIT_WORD_RE = /^(?:ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|day|days)$/i;
const HILLCLIMB_TURNS_WORD_RE = /^turns?$/i;
const HILLCLIMB_SUB_MIN_UNITS = new Set(['ms', 's', 'sec', 'secs', 'second', 'seconds']);

export function formatHillclimbDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return null;
  if (n === 0) return '0s';
  if (n < 1000) return `${Math.round(n)}ms`;
  return formatIntervalMs(n);
}

function validateHillclimbMinDuration(ms, { minDurationMs = MIN_HILLCLIMB_DURATION_MS } = {}) {
  if (!Number.isFinite(ms) || ms < minDurationMs) {
    return `Minimum time must be at least ${formatHillclimbDuration(minDurationMs)}.`;
  }
  if (ms > MAX_HILLCLIMB_DURATION_MS) {
    return 'Minimum time cannot exceed 365 days.';
  }
  return null;
}

function validateHillclimbMinTurns(n) {
  if (!Number.isInteger(n) || n < 1 || n > MAX_HILLCLIMB_TURNS_LIMIT) {
    return `Minimum turns must be an integer between 1 and ${MAX_HILLCLIMB_TURNS_LIMIT}.`;
  }
  return null;
}

function validateHillclimbDelay(ms) {
  if (!Number.isFinite(ms) || ms < 0) {
    return 'Delay must be 0 or a positive duration.';
  }
  if (ms > MAX_HILLCLIMB_DELAY_MS) {
    return 'Delay cannot exceed 30 days.';
  }
  return null;
}

function parseHillclimbExplicitDelayValue(rawVal) {
  if (typeof rawVal !== 'string' && typeof rawVal !== 'number') return null;
  const clean = String(rawVal).trim().replace(/^#/, '');
  if (!clean) return null;
  if (/^0+(?:\.0+)?(?:ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d)?$/i.test(clean)) {
    return 0;
  }
  const shortD = clean.match(/^(\d+(?:\.\d+)?)d$/i);
  if (shortD) return Math.round(Number(shortD[1]) * 1000);
  if (/^\d+(?:\.\d+)?$/.test(clean)) return Math.round(Number(clean) * 1000);
  return parseDurationCompound(clean);
}

function parseHillclimbPositionalDuration(tokens, idx) {
  const tok = tokens[idx];
  if (!tok || tok.quoted) return null;
  const cur = tok.value.trim();
  if (!cur || /^#?\d+(?:\.\d+)?d$/i.test(cur)) return null;

  const zeroMatch = cur.match(/^#?0+(?:\.0+)?(ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|day|days)$/i);
  if (zeroMatch) {
    return {
      ms: 0,
      consumed: 1,
      subMinuteOnly: HILLCLIMB_SUB_MIN_UNITS.has(zeroMatch[1].toLowerCase()),
    };
  }

  const compoundMs = parseDurationCompound(cur);
  if (compoundMs !== null) {
    const clean = cur.replace(/^#/, '');
    const units = [...clean.matchAll(/\d+(?:\.\d+)?\s*([a-z]+)/gi)].map((m) => m[1].toLowerCase());
    return {
      ms: compoundMs,
      consumed: 1,
      subMinuteOnly: units.length > 0 && units.every((u) => HILLCLIMB_SUB_MIN_UNITS.has(u)),
    };
  }

  if (/^#?\d+(?:\.\d+)?$/.test(cur) && tokens[idx + 1] && !tokens[idx + 1].quoted && HILLCLIMB_NON_D_UNIT_WORD_RE.test(tokens[idx + 1].value)) {
    const num = Number(cur.replace(/^#/, ''));
    const unitKey = tokens[idx + 1].value.toLowerCase();
    const unitMs = SCHED_UNIT_MS[unitKey];
    if (Number.isFinite(num) && num >= 0 && unitMs) {
      return {
        ms: Math.round(num * unitMs),
        consumed: 2,
        subMinuteOnly: HILLCLIMB_SUB_MIN_UNITS.has(unitKey),
      };
    }
  }

  return null;
}

function parseHillclimbLimitTokens(tokens, startIdx, { minDurationMs = MIN_HILLCLIMB_DURATION_MS, isResume = false } = {}) {
  let idx = startIdx;
  let parsedMinDurationMs = null;
  let parsedMinTurns = null;
  let parsedDelayMs = null;

  const nextIsNotUnitOrTurns = (nextTok) => (
    !nextTok
    || nextTok.quoted
    || (!HILLCLIMB_TURNS_WORD_RE.test(nextTok.value) && !HILLCLIMB_UNIT_WORD_RE.test(nextTok.value))
  );

  // Positional bare-integer shorthands: 3 bare numbers (#m #t #d in minutes) or 2 bare numbers (#m #t)
  if (
    tokens.length >= startIdx + 3
    && !tokens[startIdx].quoted && !tokens[startIdx + 1].quoted && !tokens[startIdx + 2].quoted
    && /^\d+$/.test(tokens[startIdx].value)
    && /^\d+$/.test(tokens[startIdx + 1].value)
    && /^\d+$/.test(tokens[startIdx + 2].value)
    && nextIsNotUnitOrTurns(tokens[startIdx + 3])
  ) {
    const durMs = Number(tokens[startIdx].value) * 60_000;
    const durErr = validateHillclimbMinDuration(durMs, { minDurationMs });
    if (durErr) return { ok: false, error: 'invalid_min_time', message: durErr };
    const turns = Number(tokens[startIdx + 1].value);
    const turnErr = validateHillclimbMinTurns(turns);
    if (turnErr) return { ok: false, error: 'invalid_turns', message: turnErr };
    const rawDelayMins = Number(tokens[startIdx + 2].value);
    const dMs = rawDelayMins === 0 ? 0 : rawDelayMins * 60_000;
    const dErr = validateHillclimbDelay(dMs);
    if (dErr) return { ok: false, error: 'invalid_delay', message: dErr };
    parsedMinDurationMs = durMs;
    parsedMinTurns = turns;
    parsedDelayMs = dMs;
    idx = startIdx + 3;
  } else if (
    tokens.length >= startIdx + 2
    && !tokens[startIdx].quoted && !tokens[startIdx + 1].quoted
    && /^\d+$/.test(tokens[startIdx].value)
    && /^\d+$/.test(tokens[startIdx + 1].value)
    && nextIsNotUnitOrTurns(tokens[startIdx + 2])
  ) {
    const durMs = Number(tokens[startIdx].value) * 60_000;
    const durErr = validateHillclimbMinDuration(durMs, { minDurationMs });
    if (durErr) return { ok: false, error: 'invalid_min_time', message: durErr };
    const turns = Number(tokens[startIdx + 1].value);
    const turnErr = validateHillclimbMinTurns(turns);
    if (turnErr) return { ok: false, error: 'invalid_turns', message: turnErr };
    parsedMinDurationMs = durMs;
    parsedMinTurns = turns;
    idx = startIdx + 2;
  }

  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok.quoted) break;
    const cur = tok.value;
    const low = cur.toLowerCase();

    // 1. Explicit #m flags / key=value
    if (low === '--min-time' || low === '--min' || low === '-m') {
      if (!tokens[idx + 1]) {
        return { ok: false, error: 'invalid_min_time', message: `Missing value after ${cur}. Use e.g. 30m, 1h.` };
      }
      const rawVal = tokens[idx + 1].value;
      const ms = (!/^#?\d+(?:\.\d+)?d$/i.test(rawVal) ? parseDurationCompound(rawVal) : null)
        ?? (/^\d+(?:\.\d+)?$/.test(rawVal) ? Math.round(Number(rawVal) * 60_000) : null);
      if (ms === null) {
        return { ok: false, error: 'invalid_min_time', message: `Invalid minimum time "${rawVal}". Use e.g. 30m, 1h, 45s.` };
      }
      const err = validateHillclimbMinDuration(ms, { minDurationMs });
      if (err) return { ok: false, error: 'invalid_min_time', message: err };
      parsedMinDurationMs = ms;
      idx += 2;
      continue;
    }

    const minKv = cur.match(/^(?:min|time|min[-_]?time)[=:](.+)$/i);
    if (minKv) {
      const rawVal = minKv[1];
      const ms = (!/^#?\d+(?:\.\d+)?d$/i.test(rawVal) ? parseDurationCompound(rawVal) : null)
        ?? (/^\d+(?:\.\d+)?$/.test(rawVal) ? Math.round(Number(rawVal) * 60_000) : null);
      if (ms === null) {
        return { ok: false, error: 'invalid_min_time', message: `Invalid minimum time "${rawVal}". Use e.g. 30m, 1h, 45s.` };
      }
      const err = validateHillclimbMinDuration(ms, { minDurationMs });
      if (err) return { ok: false, error: 'invalid_min_time', message: err };
      parsedMinDurationMs = ms;
      idx += 1;
      continue;
    }

    // 2. Explicit #t flags / key=value / shorthands
    if (low === '--min-turns' || low === '--turns' || low === '-t') {
      if (!tokens[idx + 1] || !/^\d+$/.test(tokens[idx + 1].value)) {
        return { ok: false, error: 'invalid_turns', message: `Invalid minimum turns after ${cur}. Expected a positive integer.` };
      }
      const n = Number(tokens[idx + 1].value);
      const err = validateHillclimbMinTurns(n);
      if (err) return { ok: false, error: 'invalid_turns', message: err };
      parsedMinTurns = n;
      idx += 2;
      continue;
    }

    const turnKv = cur.match(/^(?:min[-_]?)?turns[=:](\d+)$/i);
    if (turnKv) {
      const n = Number(turnKv[1]);
      const err = validateHillclimbMinTurns(n);
      if (err) return { ok: false, error: 'invalid_turns', message: err };
      parsedMinTurns = n;
      idx += 1;
      continue;
    }

    if (parsedMinTurns === null) {
      const turnShort = cur.match(/^#?(\d+)t$/i) || cur.match(/^x(\d+)$/i);
      if (turnShort) {
        const n = Number(turnShort[1]);
        const err = validateHillclimbMinTurns(n);
        if (err) return { ok: false, error: 'invalid_turns', message: err };
        parsedMinTurns = n;
        idx += 1;
        continue;
      }
      if (/^#?\d+$/.test(cur) && tokens[idx + 1] && !tokens[idx + 1].quoted && HILLCLIMB_TURNS_WORD_RE.test(tokens[idx + 1].value)) {
        const n = Number(cur.replace(/^#/, ''));
        const err = validateHillclimbMinTurns(n);
        if (err) return { ok: false, error: 'invalid_turns', message: err };
        parsedMinTurns = n;
        idx += 2;
        continue;
      }
    }

    // 3. Explicit #d flags / key=value
    if (low === '--delay' || low === '-d') {
      if (!tokens[idx + 1]) {
        return { ok: false, error: 'invalid_delay', message: `Missing value after ${cur}. Use e.g. 0, 15s, 2m.` };
      }
      const dMs = parseHillclimbExplicitDelayValue(tokens[idx + 1].value);
      if (dMs === null) {
        return { ok: false, error: 'invalid_delay', message: `Invalid delay "${tokens[idx + 1].value}". Use e.g. 0, 500ms, 15s, 2m.` };
      }
      const err = validateHillclimbDelay(dMs);
      if (err) return { ok: false, error: 'invalid_delay', message: err };
      parsedDelayMs = dMs;
      idx += 2;
      continue;
    }

    const delayKv = cur.match(/^(?:delay|wait|d)[=:](.+)$/i);
    if (delayKv) {
      const dMs = parseHillclimbExplicitDelayValue(delayKv[1]);
      if (dMs === null) {
        return { ok: false, error: 'invalid_delay', message: `Invalid delay "${delayKv[1]}". Use e.g. 0, 500ms, 15s, 2m.` };
      }
      const err = validateHillclimbDelay(dMs);
      if (err) return { ok: false, error: 'invalid_delay', message: err };
      parsedDelayMs = dMs;
      idx += 1;
      continue;
    }

    // 4. Shorthand <num>d / #<num>d -> delay in seconds (parsed BEFORE parseDurationCompound!)
    const shortDelay = cur.match(/^#?(\d+(?:\.\d+)?)d$/i);
    if (shortDelay && parsedDelayMs === null) {
      const dMs = Math.round(Number(shortDelay[1]) * 1000);
      const err = validateHillclimbDelay(dMs);
      if (err) return { ok: false, error: 'invalid_delay', message: err };
      parsedDelayMs = dMs;
      idx += 1;
      continue;
    }

    // 5. Positional duration tokens (e.g. 30m 10t 30s, 30m 30s, 10t 30s, 10t 30m 15s)
    if (parsedMinDurationMs === null || parsedDelayMs === null) {
      const durTok = parseHillclimbPositionalDuration(tokens, idx);
      if (durTok) {
        if (parsedMinDurationMs === null && parsedMinTurns === null && parsedDelayMs === null) {
          const err = validateHillclimbMinDuration(durTok.ms, { minDurationMs });
          if (err) return { ok: false, error: 'invalid_min_time', message: err };
          parsedMinDurationMs = durTok.ms;
          idx += durTok.consumed;
          continue;
        }
        if (parsedMinDurationMs !== null && parsedDelayMs === null) {
          const err = validateHillclimbDelay(durTok.ms);
          if (err) return { ok: false, error: 'invalid_delay', message: err };
          parsedDelayMs = durTok.ms;
          idx += durTok.consumed;
          continue;
        }
        if (parsedMinTurns !== null && parsedMinDurationMs === null && parsedDelayMs === null) {
          if (durTok.subMinuteOnly) {
            const err = validateHillclimbDelay(durTok.ms);
            if (err) return { ok: false, error: 'invalid_delay', message: err };
            parsedDelayMs = durTok.ms;
          } else {
            const err = validateHillclimbMinDuration(durTok.ms, { minDurationMs });
            if (err) return { ok: false, error: 'invalid_min_time', message: err };
            parsedMinDurationMs = durTok.ms;
          }
          idx += durTok.consumed;
          continue;
        }
        if (parsedMinDurationMs === null && parsedDelayMs !== null) {
          const err = validateHillclimbMinDuration(durTok.ms, { minDurationMs });
          if (err) return { ok: false, error: 'invalid_min_time', message: err };
          parsedMinDurationMs = durTok.ms;
          idx += durTok.consumed;
          continue;
        }
      }
    }

    // 6. Single bare integer positional shorthands
    if (parsedMinDurationMs === null && parsedMinTurns === null && /^\d+$/.test(cur)) {
      const durMs = Number(cur) * 60_000;
      const err = validateHillclimbMinDuration(durMs, { minDurationMs });
      if (err) return { ok: false, error: 'invalid_min_time', message: err };
      parsedMinDurationMs = durMs;
      idx += 1;
      continue;
    }
    if (parsedMinDurationMs !== null && parsedMinTurns === null && /^\d+$/.test(cur)) {
      const n = Number(cur);
      const err = validateHillclimbMinTurns(n);
      if (err) return { ok: false, error: 'invalid_turns', message: err };
      parsedMinTurns = n;
      idx += 1;
      continue;
    }
    if (isResume && parsedMinDurationMs !== null && parsedMinTurns !== null && parsedDelayMs === null && /^\d+$/.test(cur)) {
      const n = Number(cur);
      const dMs = n === 0 ? 0 : n * 60_000;
      const err = validateHillclimbDelay(dMs);
      if (err) return { ok: false, error: 'invalid_delay', message: err };
      parsedDelayMs = dMs;
      idx += 1;
      continue;
    }

    break;
  }

  return {
    ok: true,
    nextIdx: idx,
    minDurationMs: parsedMinDurationMs,
    minTurns: parsedMinTurns,
    delayMs: parsedDelayMs,
  };
}

export function parseHillclimbCommand(rawText, { minDurationMs = MIN_HILLCLIMB_DURATION_MS, hasActiveHillclimb = false } = {}) {
  const trimmed = String(rawText || '').trim();
  const body = trimmed.replace(/^\/hillcl?imb(?:\s+|$)/i, '').trim();
  if (!body) {
    if (hasActiveHillclimb) {
      return { ok: true, action: 'status' };
    }
    return {
      ok: true,
      action: 'start',
      objective: DEFAULT_HILLCLIMB_OBJECTIVE,
      usedDefaultObjective: true,
      minDurationMs: null,
      minDurationLabel: null,
      minTurns: null,
      delayMs: 0,
      delayLabel: null,
    };
  }

  const tokens = tokenizePreservingQuotes(body);
  const first = !tokens[0].quoted ? tokens[0].value.toLowerCase() : '';

  if ((first === 'status' || first === 'list') && tokens.length === 1) {
    return { ok: true, action: 'status' };
  }
  if (['stop', 'clear', 'cancel', 'off'].includes(first) && tokens.length === 1) {
    return { ok: true, action: 'stop' };
  }
  if (first === 'pause' && tokens.length === 1) {
    return { ok: true, action: 'pause' };
  }
  if ((first === 'wake' || first === 'now') && tokens.length === 1) {
    return { ok: true, action: 'wake' };
  }
  if (first === 'edit') {
    const rest = body.slice(tokens[0].end).trim();
    if (!rest) return { ok: false, error: 'missing_objective', message: 'Usage: /hillclimb edit <new objective>' };
    return { ok: true, action: 'edit', objective: rest };
  }
  if (first === 'resume') {
    const parsedLim = parseHillclimbLimitTokens(tokens, 1, { minDurationMs, isResume: true });
    if (!parsedLim.ok) return parsedLim;
    if (parsedLim.nextIdx < tokens.length) {
      return { ok: false, error: 'invalid_resume_args', message: 'Usage: /hillclimb resume [#m] [#t] [#d]' };
    }
    return {
      ok: true,
      action: 'resume',
      minDurationMs: parsedLim.minDurationMs,
      minTurns: parsedLim.minTurns,
      delayMs: parsedLim.delayMs,
    };
  }

  const parsedLim = parseHillclimbLimitTokens(tokens, 0, { minDurationMs, isResume: false });
  if (!parsedLim.ok) return parsedLim;

  const { nextIdx } = parsedLim;
  const parsedMinDur = parsedLim.minDurationMs;
  const parsedMinTurns = parsedLim.minTurns;
  const parsedDelay = parsedLim.delayMs;
  const minDurationLabel = parsedMinDur !== null ? formatHillclimbDuration(parsedMinDur) : null;
  const delayLabel = parsedDelay !== null && parsedDelay > 0 ? formatHillclimbDuration(parsedDelay) : null;

  const objective = nextIdx < tokens.length ? body.slice(tokens[nextIdx].start).trim() : '';
  if (!objective) {
    const anyLimitParsed = parsedMinDur !== null || parsedMinTurns !== null || parsedDelay !== null;
    if (anyLimitParsed && hasActiveHillclimb) {
      return {
        ok: true,
        action: 'update_limits',
        minDurationMs: parsedMinDur,
        minDurationLabel,
        minTurns: parsedMinTurns,
        delayMs: parsedDelay,
        delayLabel,
      };
    }
    return {
      ok: true,
      action: 'start',
      objective: DEFAULT_HILLCLIMB_OBJECTIVE,
      usedDefaultObjective: true,
      minDurationMs: parsedMinDur,
      minDurationLabel,
      minTurns: parsedMinTurns,
      delayMs: parsedDelay ?? 0,
      delayLabel,
    };
  }

  // /hillclimb objectives carry no length cap (owner, 2026-12-07 19:34 UTC).

  return {
    ok: true,
    action: 'start',
    objective,
    usedDefaultObjective: false,
    minDurationMs: parsedMinDur,
    minDurationLabel,
    minTurns: parsedMinTurns,
    delayMs: parsedDelay ?? 0,
    delayLabel,
  };
}

export function computeHillclimbElapsedMs(hillclimb, nowMs = Date.now()) {
  const resumeRef = hillclimb?.lastResumedAt || hillclimb?.startedAt;
  const activeDelta = (hillclimb?.status === 'active' && Number.isFinite(Date.parse(resumeRef)))
    ? Math.max(0, nowMs - Date.parse(resumeRef))
    : 0;
  return (Number(hillclimb?.elapsedBeforePauseMs) || 0) + activeDelta;
}

export function hillclimbFloorsSatisfied(hillclimb, nowMs = Date.now()) {
  const turnsCompleted = Math.max(0, Number(hillclimb?.turnsCompleted) || 0);
  const minTurns = Number.isInteger(hillclimb?.minTurns) && hillclimb.minTurns > 0 ? hillclimb.minTurns : null;
  const minDurationMs = Number.isFinite(Number(hillclimb?.minDurationMs)) && Number(hillclimb.minDurationMs) > 0
    ? Number(hillclimb.minDurationMs)
    : null;
  const elapsedMs = computeHillclimbElapsedMs(hillclimb, nowMs);
  const remainingTurns = minTurns !== null ? Math.max(0, minTurns - turnsCompleted) : 0;
  const remainingMs = minDurationMs !== null ? Math.max(0, minDurationMs - elapsedMs) : 0;
  const turnsMet = remainingTurns === 0;
  const timeMet = remainingMs === 0;
  return {
    satisfied: turnsMet && timeMet,
    turnsMet,
    timeMet,
    elapsedMs,
    remainingTurns,
    remainingMs,
  };
}

export function parseHillclimbOutcome(text) {
  const raw = String(text || '');
  const masked = maskCodeForMarkerScan(raw);
  const ranges = [];
  let outcome = null;
  let reason = null;

  const doneRe = /<!--\s*HILLCLIMB_(?:DONE|ACHIEVED|COMPLETE)\s*-->/gi;
  const cancelledRe = /<!--\s*HILLCLIMB_CANCELLED\s*-->/gi;
  const blockedRe = /<!--\s*HILLCLIMB_BLOCKED(?:\s*:\s*([\s\S]*?))?\s*-->/gi;

  for (const m of masked.matchAll(doneRe)) {
    ranges.push([m.index, m.index + m[0].length]);
    outcome = 'done';
  }
  for (const m of masked.matchAll(cancelledRe)) {
    ranges.push([m.index, m.index + m[0].length]);
    if (!outcome) outcome = 'cancelled';
  }
  for (const m of masked.matchAll(blockedRe)) {
    ranges.push([m.index, m.index + m[0].length]);
    if (!outcome) {
      outcome = 'blocked';
      const rawMatch = raw.slice(m.index, m.index + m[0].length);
      const inner = rawMatch.match(/<!--\s*HILLCLIMB_BLOCKED(?:\s*:\s*([\s\S]*?))?\s*-->/i);
      reason = (inner?.[1] || '').trim().slice(0, 240) || 'Blocked pending operator input';
    }
  }

  return {
    outcome,
    reason,
    cleanedText: ranges.length ? stripRangeList(raw, ranges) : raw,
  };
}

export const DEFAULT_MONITOR_OBJECTIVE = 'Monitor the active system, jobs, and workspace continuously; report meaningful changes, investigate failures, and keep watching.';

export function parseMonitorCommand(rawText, { minDurationMs = MIN_HILLCLIMB_DURATION_MS, hasActiveMonitor = false } = {}) {
  const trimmed = String(rawText || '').trim();
  const body = trimmed.replace(/^\/monitor(?:\s+|$)/i, '').trim();
  if (!body) {
    if (hasActiveMonitor) {
      return { ok: true, action: 'status', kind: 'monitor' };
    }
    return {
      ok: true,
      action: 'start',
      kind: 'monitor',
      objective: DEFAULT_MONITOR_OBJECTIVE,
      usedDefaultObjective: true,
      minDurationMs: null,
      minDurationLabel: null,
      minTurns: null,
      delayMs: 0,
      delayLabel: null,
    };
  }
  const tokens = tokenizePreservingQuotes(body);
  const first = !tokens[0].quoted ? tokens[0].value.toLowerCase() : '';
  if ((first === 'status' || first === 'list') && tokens.length === 1) {
    return { ok: true, action: 'status', kind: 'monitor' };
  }
  if (['stop', 'clear', 'cancel', 'off'].includes(first) && tokens.length === 1) {
    return { ok: true, action: 'stop', kind: 'monitor' };
  }
  if (first === 'pause' && tokens.length === 1) {
    return { ok: true, action: 'pause', kind: 'monitor' };
  }
  if ((first === 'wake' || first === 'now') && tokens.length === 1) {
    return { ok: true, action: 'wake', kind: 'monitor' };
  }
  if (first === 'help' && tokens.length === 1) {
    return { ok: true, action: 'status', kind: 'monitor' };
  }
  if (first === 'edit') {
    const rest = body.slice(tokens[0].end).trim();
    if (!rest) return { ok: false, error: 'missing_objective', message: 'Usage: /monitor edit <new objective>' };
    return { ok: true, action: 'edit', kind: 'monitor', objective: rest };
  }
  if (first === 'resume') {
    const parsedLim = parseHillclimbLimitTokens(tokens, 1, { minDurationMs, isResume: true });
    if (!parsedLim.ok) return parsedLim;
    return {
      ok: true,
      action: 'resume',
      kind: 'monitor',
      minDurationMs: null,
      minTurns: null,
      delayMs: parsedLim.delayMs,
    };
  }
  // Allow optional delay token (#d / --delay <dur>) before the monitor objective.
  let delayMs = 0;
  let delayLabel = null;
  let startIdx = 0;
  if (!tokens[0].quoted && (first === '--delay' || first === '-d') && tokens.length >= 2) {
    const dParsed = parseIntervalToken(tokens[1].value);
    if (dParsed !== null) {
      delayMs = dParsed;
      delayLabel = formatHillclimbDuration(dParsed);
      startIdx = 2;
    }
  } else if (!tokens[0].quoted && /^#?\d+(?:\.\d+)?(?:s|sec|secs|m|min|mins|h|hr|hrs)d?$/i.test(first)) {
    const dParsed = parseIntervalToken(first.replace(/d$/i, ''));
    if (dParsed !== null && tokens.length >= 2) {
      delayMs = dParsed;
      delayLabel = formatHillclimbDuration(dParsed);
      startIdx = 1;
    }
  }
  const objective = startIdx < tokens.length ? body.slice(tokens[startIdx].start).trim() : '';
  return {
    ok: true,
    action: 'start',
    kind: 'monitor',
    objective: objective || DEFAULT_MONITOR_OBJECTIVE,
    usedDefaultObjective: !objective,
    minDurationMs: null,
    minDurationLabel: null,
    minTurns: null,
    delayMs,
    delayLabel,
  };
}

export function buildHillclimbTurnPrompt(hillclimb, turnNumber, { isContinuation = false, prematureDoneIgnored = false, nowMs = Date.now() } = {}) {
  if (hillclimb?.kind === 'monitor') {
    const cadence = (hillclimb.delayMs || 0) > 0
      ? `Check cadence: every ${hillclimb.delayLabel || formatHillclimbDuration(hillclimb.delayMs)}.`
      : 'Check cadence: continuous across turns.';
    return [
      `[TEHarness Monitor · Turn ${turnNumber}${isContinuation ? ' — Continuous' : ''}]`,
      'Monitoring objective:',
      hillclimb.objective,
      cadence,
      '',
      'Monitor contract:',
      '- Check current status, logs, jobs, or targets, act on concrete anomalies if needed, and report concise verified state.',
      '- Keep monitoring continuously. Completion or stop markers are ignored; only the operator can stop /monitor via /monitor stop, /monitor pause, or /stop.',
    ].join('\n');
  }
  const floors = hillclimbFloorsSatisfied(hillclimb, nowMs);
  const turnFloorTag = hillclimb.minTurns ? ` (min ${hillclimb.minTurns} turns)` : '';
  const floorParts = [];
  if (hillclimb.minTurns) {
    floorParts.push(`min turns: ${hillclimb.minTurns} (${hillclimb.turnsCompleted || 0} completed, ${floors.remainingTurns} remaining before completion allowed)`);
  }
  if (hillclimb.minDurationMs) {
    const durLabel = hillclimb.minDurationLabel || formatHillclimbDuration(hillclimb.minDurationMs);
    const remLabel = floors.remainingMs > 0 ? `${formatHillclimbDuration(floors.remainingMs)} remaining` : 'met';
    floorParts.push(`min active time: ${durLabel} (${formatHillclimbDuration(floors.elapsedMs)} elapsed, ${remLabel})`);
  }
  if ((hillclimb.delayMs || 0) > 0) {
    floorParts.push(`inter-turn delay: ${hillclimb.delayLabel || formatHillclimbDuration(hillclimb.delayMs)}`);
  }
  const floorLine = floorParts.length
    ? `Hillclimb floors & cadence: ${floorParts.join(' · ')}.`
    : 'Hillclimb floors: none (runs continuously across turns until no worthwhile improvements remain or the operator stops it).';

  const lines = [
    `[TEHarness Hillclimb · Turn ${turnNumber}${turnFloorTag}${isContinuation ? ' — Continuation' : ''}]`,
    'Objective:',
    hillclimb.objective,
    floorLine,
  ];

  if (prematureDoneIgnored) {
    const unmet = [];
    if (!floors.turnsMet) unmet.push(`${floors.remainingTurns} more turn${floors.remainingTurns === 1 ? '' : 's'} required`);
    if (!floors.timeMet) unmet.push(`${formatHillclimbDuration(floors.remainingMs)} minimum active time remaining`);
    lines.push(
      '',
      `IMPORTANT: Your previous turn emitted ${HILLCLIMB_DONE_MARKER} before the configured minimum hillclimb floors were satisfied (${unmet.join('; ') || 'minimum floor still active'}).`,
      'Do NOT stop yet — identify the next concrete improvement, edge case, performance gain, or verification hardening and land another verified increment in this turn.',
    );
  }

  lines.push(
    '',
    'Hillclimb contract:',
    '- Inspect current state, measure against real checks/tests/metrics, implement a concrete verified improvement in this turn, and leave the workspace clean and passing.',
    '- TEHarness automatically continues this hillclimb across turns; make substantial verified progress each turn rather than polling inline.',
    `- Only when all minimum floors above are satisfied AND no further worthwhile improvements remain, include ${HILLCLIMB_DONE_MARKER} on its own line at the end of your reply.`,
    `- If the operator explicitly asked to cancel, include ${HILLCLIMB_CANCELLED_MARKER}.`,
    '- Only if genuinely blocked on operator input or an unresolvable external prerequisite, include <!-- HILLCLIMB_BLOCKED: brief reason -->.',
  );

  return lines.join('\n');
}

export function formatHillclimbStatusText(hillclimb, nowMs = Date.now(), { expectMonitor = false } = {}) {
  if (!hillclimb) {
    if (expectMonitor) {
      return 'No monitor active. Usage: `/monitor [<objective>]` (stays alive continuously until `/monitor stop`, `/monitor pause`, or `/stop`) or `/monitor status|pause|resume|wake|edit|stop`.';
    }
    return 'No hillclimb active. Usage: `/hillclimb [#m] [#t] [#d] [<objective>]` (m = min time, t = min turns, d = delay between turns, all optional) or `/hillclimb status|pause|resume|wake|edit|stop`.';
  }
  if (hillclimb.kind === 'monitor') {
    const parts = [
      `${hillclimb.turnsCompleted || 0} turn${(hillclimb.turnsCompleted || 0) === 1 ? '' : 's'}`,
      'continuous · /monitor stop to end',
    ];
    if ((hillclimb.delayMs || 0) > 0) {
      parts.push(`delay ${hillclimb.delayLabel || formatHillclimbDuration(hillclimb.delayMs)}`);
    }
    if (hillclimb.status === 'active' && hillclimb.nextTurnAt) {
      parts.push(`next ${hillclimb.nextTurnAt}`);
    }
    const note = hillclimb.lastNote ? ` · ${hillclimb.lastNote}` : '';
    return `Monitor **${hillclimb.status}** (${parts.join(' · ')}): ${hillclimb.objective}${note}`;
  }
  const floors = hillclimbFloorsSatisfied(hillclimb, nowMs);
  const parts = [];
  parts.push(hillclimb.minTurns
    ? `${hillclimb.turnsCompleted || 0}/${hillclimb.minTurns} min turns`
    : `${hillclimb.turnsCompleted || 0} turn${(hillclimb.turnsCompleted || 0) === 1 ? '' : 's'}`);
  if (hillclimb.minDurationMs) {
    const durLabel = hillclimb.minDurationLabel || formatHillclimbDuration(hillclimb.minDurationMs);
    const remTxt = floors.remainingMs > 0 ? `${formatHillclimbDuration(floors.remainingMs)} left` : 'met';
    parts.push(`min ${durLabel} (${formatHillclimbDuration(floors.elapsedMs)} elapsed, ${remTxt})`);
  } else {
    parts.push('no min time');
  }
  if ((hillclimb.delayMs || 0) > 0) {
    parts.push(`delay ${hillclimb.delayLabel || formatHillclimbDuration(hillclimb.delayMs)}`);
  }
  if (hillclimb.status === 'active' && hillclimb.nextTurnAt) {
    parts.push(`next ${hillclimb.nextTurnAt}`);
  }
  const note = hillclimb.lastNote ? ` · ${hillclimb.lastNote}` : '';
  return `Hillclimb **${hillclimb.status}** (${parts.join(' · ')}): ${hillclimb.objective}${note}`;
}

// Deterministic owner stop/pause/cancel/answer-only directive detector (global:D126 / ISSUES #10).
// Matches explicit commands asking the lead to halt an active /goal, /loop, /delay, /scheduler, or /hillclimb
// without relying on the model emitting a hidden HTML comment marker.
const OWNER_STOP_DIRECTIVE_RE = /(?:^|[\s,.;:!?])(?:(?:please\s+)?(?:stop|pause|cancel|halt|abort)\s+(?:the\s+|this\s+)?(?:goal|loop|delay|scheduler|hillclimb|monitor|continuing|continuation|now|here|for\s+now)|(?:stop|pause|cancel|halt)\s*,\s*(?:pause|cancel|stop|answer\s+only|just\s+answer)|(?:answer\s+only|only\s+answer|just\s+answer(?:\s+this)?|do\s+not\s+continue|don't\s+continue|no\s+more\s+turns))\b/i;

export function isOwnerStopDirective(text) {
  const s = String(text || '').trim();
  if (!s || s.startsWith('/')) return false;
  return OWNER_STOP_DIRECTIVE_RE.test(s);
}

// ---------------------------------------------------------------------------
// /delay — send one prompt to a lead after a fixed delay (m minutes)
//
// `/delay <m> <prompt>` arms a one-shot delayed send: after m minutes the hub
// delivers <prompt> verbatim to the lead as a user message. A bare number is
// minutes; unit tokens (30s, 5m, 2h, 1d) and the `#m` shorthand are accepted.
// `/delay status` shows the armed prompt; `/delay stop|cancel|clear` disarms it.
// ---------------------------------------------------------------------------

export const MIN_DELAY_MS = 10 * 1000;                        // 10 seconds safety floor for live hubs
export const MAX_DELAY_MS = 30 * 24 * 60 * 60 * 1000;         // 30 days ceiling

export function isDelaySlashMessage(text) {
  const s = String(text || '').trim();
  return /^\/delay(?:\s|$)/i.test(s);
}

export function parseDelayCommand(rawText, { minDelayMs = MIN_DELAY_MS, maxDelayMs = MAX_DELAY_MS } = {}) {
  const trimmed = String(rawText || '').trim();
  const body = trimmed.replace(/^\/delay(?:\s+|$)/i, '').trim();
  if (!body) return { ok: true, action: 'status' };

  // Extract only the leading token so the remaining prompt stays verbatim
  // (preserving newlines, quotes, apostrophes, and formatting).
  const leadMatch = body.match(/^(\S+)([\s\S]*)$/);
  const firstRaw = leadMatch ? leadMatch[1] : body;
  const restRaw = leadMatch ? leadMatch[2].trim() : '';
  const firstLower = firstRaw.toLowerCase();

  if (!restRaw && (firstLower === 'status' || firstLower === 'list' || firstLower === 'show')) {
    return { ok: true, action: 'status' };
  }
  if (!restRaw && ['stop', 'clear', 'cancel', 'off'].includes(firstLower)) {
    return { ok: true, action: 'stop' };
  }

  // The first token is the delay: a bare number means minutes; a unit token
  // (30s, 5m, 2h, 1d) is honoured as written. A leading "#" is accepted too.
  let delayMs = null;
  const firstQuoted = (firstRaw.startsWith('"') && firstRaw.endsWith('"')) || (firstRaw.startsWith("'") && firstRaw.endsWith("'"));
  if (!firstQuoted) {
    const bare = firstRaw.replace(/^#/, '');
    if (/^\d+(?:\.\d+)?$/.test(bare)) {
      delayMs = Math.round(Number(bare) * 60_000);
    } else {
      delayMs = parseIntervalToken(firstRaw);
    }
  }
  if (delayMs === null || !Number.isFinite(delayMs)) {
    return {
      ok: false,
      error: 'invalid_delay',
      message: `Invalid delay "${firstRaw}". Use minutes (e.g. /delay 10 <prompt>) or a unit token (e.g. /delay 30s, /delay 2h).`,
    };
  }
  if (delayMs <= 0) {
    return { ok: false, error: 'delay_too_short', message: 'Delay must be greater than zero (minutes, e.g. /delay 10 <prompt>).' };
  }
  if (delayMs < minDelayMs) {
    return { ok: false, error: 'delay_too_short', message: `Delay must be at least ${formatIntervalMs(minDelayMs)}.` };
  }
  if (delayMs > maxDelayMs) {
    return { ok: false, error: 'delay_too_long', message: `Delay must be at most ${formatIntervalMs(maxDelayMs)}.` };
  }

  let prompt = restRaw;
  if (
    prompt.length >= 2
    && ((prompt.startsWith('"') && prompt.endsWith('"') && !prompt.slice(1, -1).includes('"'))
      || (prompt.startsWith("'") && prompt.endsWith("'") && !prompt.slice(1, -1).includes("'")))
  ) {
    prompt = prompt.slice(1, -1).trim();
  }
  if (!prompt) {
    return {
      ok: false,
      error: 'missing_prompt',
      message: 'A prompt to send after the delay is required. Usage: /delay <minutes> <prompt>',
    };
  }

  return { ok: true, action: 'start', delayMs, delayLabel: formatIntervalMs(delayMs), prompt };
}

export function formatDelayStatusText(delay, nowMs = Date.now()) {
  if (!delay) {
    return 'No delayed prompt is armed. Use `/delay <minutes> <prompt>` to send a prompt after a delay.';
  }
  if (delay.status === 'armed') {
    const fireMs = delay.fireAt ? Date.parse(delay.fireAt) : NaN;
    const remainingMs = Number.isFinite(fireMs) ? Math.max(0, fireMs - nowMs) : 0;
    const fireLabel = Number.isFinite(fireMs) ? new Date(fireMs).toISOString() : 'unknown';
    return `Delayed prompt armed: fires in ${formatIntervalMs(remainingMs)} (at ${fireLabel}). Prompt: ${delay.prompt}`;
  }
  if (delay.status === 'fired') {
    return `Delayed prompt fired at ${delay.firedAt || delay.updatedAt}: ${delay.prompt}`;
  }
  if (delay.status === 'cancelled') {
    return `Delayed prompt was cancelled: ${delay.prompt}`;
  }
  return `Delayed prompt (${delay.status}): ${delay.prompt}`;
}

// ---------------------------------------------------------------------------
// /schedule (inspect or cancel durable agent-created schedules on a lead)
// ---------------------------------------------------------------------------

export function isScheduleSlashMessage(text) {
  const s = String(text || '').trim();
  return /^\/schedules?(?:\s|$)/i.test(s);
}

export function parseScheduleCommand(rawText) {
  const trimmed = String(rawText || '').trim();
  const body = trimmed.replace(/^\/schedules?(?:\s+|$)/i, '').trim();
  if (!body) return { ok: true, action: 'status' };
  const parts = body.split(/\s+/);
  const first = parts[0].toLowerCase();
  if ((first === 'status' || first === 'list' || first === 'show') && parts.length === 1) {
    return { ok: true, action: 'status' };
  }
  if (['stop', 'clear', 'cancel', 'off'].includes(first)) {
    const scheduleId = parts[1] ? parts[1].trim() : null;
    if (parts.length > 2) {
      return { ok: false, error: 'invalid_schedule_command', message: 'Usage: /schedule [status | stop [id]]' };
    }
    return { ok: true, action: 'stop', scheduleId };
  }
  return {
    ok: false,
    error: 'invalid_schedule_command',
    message: 'Usage: /schedule [status | stop [id]] (inspect or cancel agent-created timers/crons; use /delay or /scheduler to set new schedules).',
  };
}

export function formatAgentSchedulesStatusText(schedules, nowMs = Date.now()) {
  const armed = Array.isArray(schedules) ? schedules.filter((item) => item && item.status === 'armed') : [];
  if (!armed.length) {
    return 'No agent schedules are currently armed on this lead.';
  }
  const lines = armed.map((item) => {
    const nextMs = item.nextFireAt ? Date.parse(item.nextFireAt) : NaN;
    const rem = Number.isFinite(nextMs) ? formatIntervalMs(Math.max(0, nextMs - nowMs)) : 'unknown';
    const nextIso = Number.isFinite(nextMs) ? new Date(nextMs).toISOString() : 'unknown';
    const kindTag = item.kind === 'cron'
      ? `cron ${item.cronExpression}${item.maxIterations ? ` (${item.iterationsFired || 0}/${item.maxIterations})` : ''}`
      : `timer (${item.label || 'one-shot'})`;
    const condTag = item.timerCondition === 'any' ? ' · cancels on message' : '';
    const promptPreview = String(item.prompt || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    return `- [${item.id}] ${kindTag}${condTag} · fires in ${rem} (${nextIso}): ${promptPreview}`;
  });
  return `Armed agent schedules (${armed.length}):\n${lines.join('\n')}`;
}
