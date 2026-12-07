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
export const MAX_OBJECTIVE_CHARS = 4000;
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
    if (rest.length > MAX_OBJECTIVE_CHARS) {
      return { ok: false, error: 'objective_too_long', message: `Goal objective is limited to ${MAX_OBJECTIVE_CHARS} characters.` };
    }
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
  if (objective.length > MAX_OBJECTIVE_CHARS) {
    return { ok: false, error: 'objective_too_long', message: `Goal objective is limited to ${MAX_OBJECTIVE_CHARS} characters.` };
  }
  return { ok: true, action: 'set', objective, maxTurns, forceHarness };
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

  if (prompt.length > MAX_OBJECTIVE_CHARS) {
    return { ok: false, error: 'prompt_too_long', message: `Loop prompt is limited to ${MAX_OBJECTIVE_CHARS} characters.` };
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
  const re = /(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)/gi;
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
    if (rest.length > MAX_OBJECTIVE_CHARS) {
      return { ok: false, error: 'objective_too_long', message: `Scheduler objective is limited to ${MAX_OBJECTIVE_CHARS} characters.` };
    }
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
      message: 'Usage: /scheduler [#m] [#t] <objective> | status | pause | resume | wake | stop',
    };
  }
  if (objective.length > MAX_OBJECTIVE_CHARS) {
    return { ok: false, error: 'objective_too_long', message: `Scheduler objective is limited to ${MAX_OBJECTIVE_CHARS} characters.` };
  }

  return {
    ok: true,
    action: 'start',
    objective,
    maxDurationMs,
    maxDurationLabel: maxDurationMs ? formatIntervalMs(maxDurationMs) : null,
    maxTurns,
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

export function buildSchedulerTurnPrompt(scheduler, turnNumber, { isWake = false, isDemand = false, nowMs = Date.now() } = {}) {
  const capLabel = scheduler.maxTurns ? ` of ${scheduler.maxTurns}` : '';
  const nowIsoStr = new Date(nowMs).toISOString();
  const limitParts = [];
  if (scheduler.maxTurns) limitParts.push(`max turns: ${scheduler.maxTurns}`);
  if (scheduler.deadlineAt) {
    const remMs = Math.max(0, Date.parse(scheduler.deadlineAt) - nowMs);
    limitParts.push(`max time: ${scheduler.maxDurationLabel || formatIntervalMs(scheduler.maxDurationMs)} (${formatIntervalMs(remMs)} remaining, deadline ${scheduler.deadlineAt})`);
  }
  const limitLine = limitParts.length
    ? `Limits: ${limitParts.join(' · ')}.`
    : 'Limits: none (runs until you mark it complete or the operator stops it).';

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
    return 'No scheduler active. Usage: `/scheduler [#m] [#t] <objective>` (m = max time, t = max turns, both optional; no limit unless set) or `/scheduler status|pause|resume|wake|stop`.';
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
  if (scheduler.status === 'active' && scheduler.nextWakeAt) {
    parts.push(`next wake ${scheduler.nextWakeAt}`);
  }
  const reason = scheduler.wakeReason ? ` · check: ${scheduler.wakeReason}` : '';
  const note = scheduler.lastNote ? ` · ${scheduler.lastNote}` : '';
  return `Scheduler **${scheduler.status}** (${parts.join(' · ')}): ${scheduler.objective}${reason}${note}`;
}
