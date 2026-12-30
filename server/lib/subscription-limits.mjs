/**
 * subscription-limits.mjs — Vendor CLI subscription/usage limit detection & reset time parsing.
 *
 * Grounded in real CLI output streams (never guesses from arbitrary prose):
 *   - Claude Code (`claude --output-format stream-json`):
 *       * `type: "rate_limit_event"` with `rate_limit_info.status === "rejected"` (and overage not allowed)
 *       * `type: "assistant"` with structural flags (`error: "rate_limit"`, `isApiErrorMessage: true`,
 *         `apiError: "usage_limit_reached"`, `apiErrorStatus: 429`, `apiErrorType: "rate_limit_error"`,
 *         `quotaLimits.status === "rejected"`, `apiErrorParams.rate_limit_info.status === "rejected"`,
 *         or synthetic model `"<synthetic>"` with Claude's limit notice)
 *       * `type: "result"` with error/rate-limit flags or following an earlier synthetic limit record
 *   - Codex (`codex app-server` JSON-RPC v2):
 *       * `account/rateLimits/updated` (`RateLimitSnapshot` with `primary`/`secondary.resetsAt`)
 *       * `error` notification (`TurnError.codexErrorInfo`)
 *       * `turn/completed` with `turn.status === "failed"` and `turn.error.codexErrorInfo`
 *   - Antigravity (`agy --output-format stream-json`):
 *       * `event: "result"` with `status: "ERROR"` and quota/rate-limit error
 *       * `event: "result"` with `status: "SUCCESS"` whose standalone response is
 *         `Individual quota reached ... Resets in ...`
 *   - Grok (`grok agent stdio` ACP JSON-RPC):
 *       * JSON-RPC `error` with account exhaustion evidence
 *       * `result.stopReason` of `rate_limit` or `quota_exceeded`
 */

const MONTHS = Object.freeze({
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
});

export const CODEX_LIMIT_ERROR_KINDS = Object.freeze(new Set([
  'usageLimitExceeded',
  'sessionBudgetExceeded',
  'apiKeySpendLimitExceeded',
  'projectSpendLimitExceeded',
  'organizationSpendLimitExceeded',
]));

const ACCOUNT_EXHAUSTION_RE = /\b(?:usage[ _-]limit[ _-](?:reached|exceeded)|(?:hit|reached|exceeded) (?:your |the |its )?(?:(?:usage|session|plan|weekly|daily|monthly|\d+[- ](?:hour|day)(?: third[- ]party)?) (?:usage )?limit|(?:current |individual )?quota)|(?:exhausted|depleted) (?:your |the |its )?(?:(?:usage |individual |subscription |account )?quota)|(?:individual |subscription |account )?quota (?:reached|exceeded|exhausted)|(?:\d+[- ]hour(?: third[- ]party)?|weekly|daily|monthly) usage limit reached|prepaid balance is insufficient|prepaid (?:wallet|ai credits) (?:is|are) empty|has already been exhausted|insufficient_quota|credit balance is too low|session budget exceeded)\b/i;
const NEGATED_LIMIT_RE = /\b(?:not|never|haven't|hasn't|didn't) (?:yet )?(?:hit|reach(?:ed)?|exceed(?:ed)?|exhaust(?:ed)?)\b/i;
const MODEL_LIMIT_RE = /\b(?:model[- ](?:specific[- ])?(?:usage )?(?:limit|quota)|(?:limit|quota).{0,35}\b(?:for|on) (?:this |the )?model)\b/i;
const AGY_MODEL_QUOTA_RE = /\b(?:exhausted your quota on this model|model quota (?:reached|exceeded|exhausted))\b/i;
export const AGY_SERVER_CAPACITY_RE = /\b(?:MODEL_CAPACITY_EXHAUSTED|PREFILL_QUEUE_OVERLOADED|Overloaded prefill queue|no capacity available|experiencing high demand|(?:selected )?model is (?:currently )?(?:at capacity|overloaded)|(?:server|backend|service) is (?:currently )?overloaded|at capacity)\b/i;

export function isAccountExhaustionText(text) {
  return typeof text === 'string' && !NEGATED_LIMIT_RE.test(text) && !MODEL_LIMIT_RE.test(text)
    && ACCOUNT_EXHAUSTION_RE.test(text);
}
const AGY_QUOTA_STANDALONE_RE = /^\s*(?:⚠️\s*)?(?:Individual quota reached|(?:\d+[- ]hour(?: third[- ]party)?|Weekly|Daily|Monthly) usage limit reached|You have exhausted your quota\b|Your organization's prepaid balance is insufficient\b|Organization prepaid wallet is empty\b)/i;

function getTzParts(epochMs, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const map = {};
  for (const part of fmt.formatToParts(new Date(epochMs))) {
    if (part.type !== 'literal') map[part.type] = Number(part.value);
  }
  const hour = map.hour === 24 ? 0 : map.hour;
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour,
    minute: map.minute,
    second: map.second,
  };
}

/** Convert a wall-clock date/time in an IANA timezone to UTC epoch ms without external deps. */
function zonedWallClockToUtcMs({ year, month, day, hour, minute, second = 0 }, timeZone) {
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  let guess = targetAsUtc;
  for (let i = 0; i < 3; i += 1) {
    const actual = getTzParts(guess, timeZone);
    const actualAsUtc = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, actual.second);
    const diff = targetAsUtc - actualAsUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

function parse12Hour(hourStr, minStr, ampm) {
  let h = Number(hourStr);
  const m = minStr ? Number(minStr) : 0;
  if (!Number.isInteger(h) || !Number.isInteger(m) || m < 0 || m > 59) return null;
  if (ampm) {
    const low = ampm.toLowerCase();
    if (h < 1 || h > 12) return null;
    if (low === 'am') h = h === 12 ? 0 : h;
    else if (low === 'pm') h = h === 12 ? 12 : h + 12;
  } else if (h < 0 || h > 23) {
    return null;
  }
  return { hour: h, minute: m };
}

function epochMillis(raw) {
  if (!Number.isFinite(raw) || raw <= 0) return null;
  const ms = Math.round(raw > 1e12 ? raw : raw * 1000);
  return Number.isFinite(new Date(ms).getTime()) ? ms : null;
}

function formatEpochForText(epochMs, timeZone = null) {
  try {
    if (timeZone) {
      return `${new Intl.DateTimeFormat('en-US', {
        timeZone,
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      }).format(new Date(epochMs))} (${timeZone})`;
    }
    return new Date(epochMs).toISOString();
  } catch {
    return new Date(epochMs).toISOString();
  }
}

/**
 * Parse a vendor reset time from an epoch number, ISO string, relative duration
 * ("Resets in 2h30m"), or Claude wall-clock reset phrase ("resets 11:10pm (America/Los_Angeles)"
 * or "resets Dec 3, 8pm (America/Los_Angeles)").
 */
export function parseResetTime(raw, { nowMs = Date.now(), epoch = null } = {}) {
  let resetsAt = null;
  let resetsAtText = null;

  const fromSnapshot = epochMillis(epoch);
  if (fromSnapshot !== null) resetsAt = new Date(fromSnapshot).toISOString();

  const fromRaw = epochMillis(raw);
  if (fromRaw !== null) {
    resetsAt = resetsAt || new Date(fromRaw).toISOString();
    return { resetsAt, resetsAtText: formatEpochForText(fromRaw) };
  }

  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) {
    return { resetsAt, resetsAtText: resetsAt ? formatEpochForText(Date.parse(resetsAt)) : null };
  }

  // Codex app-server formats this timestamp in the CLI's local time zone.
  const codexWall = text.match(/\btry again at\s+(?:([A-Za-z]{3,9})\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\s+)?(\d{1,2}):(\d{2})\s*(AM|PM)\b/i);
  if (codexWall) {
    const [phrase, monthWord, dayStr, yearStr, hourStr, minStr, ampm] = codexWall;
    const hm = parse12Hour(hourStr, minStr, ampm);
    if (hm) {
      const now = new Date(nowMs);
      const year = yearStr ? Number(yearStr) : now.getFullYear();
      const month = monthWord ? MONTHS[monthWord.toLowerCase()] : now.getMonth() + 1;
      const day = dayStr ? Number(dayStr) : now.getDate();
      const candidate = new Date(year, month - 1, day, hm.hour, hm.minute);
      if (candidate.getFullYear() === year && candidate.getMonth() === month - 1 && candidate.getDate() === day) {
        if (!yearStr && candidate.getTime() <= nowMs) candidate.setDate(day + 1);
        return { resetsAt: resetsAt || candidate.toISOString(), resetsAtText: phrase };
      }
    }
  }

  // Extract explicit "resets <clause>" snippet if embedded inside a longer message.
  const resetsClauseMatch = text.match(/\bresets\s+([^\n.]+?)(?:\s*$|\.\s)/i);
  const clause = resetsClauseMatch ? resetsClauseMatch[1].trim() : text;

  // 1. Relative duration: "in 1d2h30m15s", "in 2h 15m", "in 45 minutes", "in 120s"
  const relMatch = text.match(/\b(?:resets|try again|retry|available)\s+in\s+((?:\d+\s*(?:d(?:ays?)?|h(?:ours?|rs?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?)\s*)+)/i)
    || text.match(/^in\s+((?:\d+\s*(?:d(?:ays?)?|h(?:ours?|rs?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?)\s*)+)/i);
  if (relMatch) {
    const durStr = relMatch[1].trim();
    let totalMs = 0;
    for (const m of durStr.matchAll(/(\d+)\s*(d(?:ays?)?|h(?:ours?|rs?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?)/gi)) {
      const n = Number(m[1]);
      const unit = m[2][0].toLowerCase();
      if (unit === 'd') totalMs += n * 86400_000;
      else if (unit === 'h') totalMs += n * 3600_000;
      else if (unit === 'm') totalMs += n * 60_000;
      else if (unit === 's') totalMs += n * 1000;
    }
    if (totalMs > 0 && Number.isFinite(new Date(nowMs + totalMs).getTime())) {
      resetsAt = resetsAt || new Date(nowMs + totalMs).toISOString();
      resetsAtText = `in ${durStr}`;
      return { resetsAt, resetsAtText };
    }
  }

  // 2. Claude wall-clock format with optional date & IANA timezone:
  //    "11:10pm (America/Los_Angeles)" or "Dec 3, 8pm (America/Los_Angeles)" or "Dec 3 at 8:30am (UTC)"
  const wallMatch = clause.match(/^(?:([A-Za-z]{3,9})\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s*,\s*|\s+at\s+|\s+))?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([^)]+)\))?$/i);
  if (wallMatch) {
    const [, monthWord, dayStr, hourStr, minStr, ampm, tzRaw] = wallMatch;
    const hm = parse12Hour(hourStr, minStr, ampm);
    const tz = (tzRaw || '').trim() || 'UTC';
    if (hm) {
      resetsAtText = clause;
      if (!resetsAt) {
        try {
          const nowTz = getTzParts(nowMs, tz);
          if (monthWord && dayStr) {
            const month = MONTHS[monthWord.toLowerCase()];
            const day = Number(dayStr);
            if (month && day >= 1 && day <= 31) {
              let candidate = zonedWallClockToUtcMs({ year: nowTz.year, month, day, hour: hm.hour, minute: hm.minute }, tz);
              if (candidate <= nowMs - 60_000) {
                candidate = zonedWallClockToUtcMs({ year: nowTz.year + 1, month, day, hour: hm.hour, minute: hm.minute }, tz);
              }
              resetsAt = new Date(candidate).toISOString();
            }
          } else {
            let candidate = zonedWallClockToUtcMs({
              year: nowTz.year,
              month: nowTz.month,
              day: nowTz.day,
              hour: hm.hour,
              minute: hm.minute,
            }, tz);
            if (candidate <= nowMs) {
              // Roll forward one calendar day in the target timezone.
              const tomorrow = new Date(Date.UTC(nowTz.year, nowTz.month - 1, nowTz.day + 1));
              candidate = zonedWallClockToUtcMs({
                year: tomorrow.getUTCFullYear(),
                month: tomorrow.getUTCMonth() + 1,
                day: tomorrow.getUTCDate(),
                hour: hm.hour,
                minute: hm.minute,
              }, tz);
            }
            resetsAt = new Date(candidate).toISOString();
          }
        } catch {
          // Unknown IANA timezone string: keep resetsAtText and fall back to bounded window in store.
        }
      }
      return { resetsAt, resetsAtText };
    }
  }

  // 3. ISO timestamp inside text or directly
  const isoMatch = text.match(/\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))\b/);
  if (isoMatch) {
    const ms = Date.parse(isoMatch[1]);
    if (Number.isFinite(ms)) {
      resetsAt = resetsAt || new Date(ms).toISOString();
      resetsAtText = resetsClauseMatch ? clause : isoMatch[1];
      return { resetsAt, resetsAtText };
    }
  }

  return {
    resetsAt,
    resetsAtText: resetsClauseMatch ? clause : (resetsAt ? formatEpochForText(Date.parse(resetsAt)) : null),
  };
}

function extractTextBlocks(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim();
}

function isRejectedQuotaInfo(info) {
  if (!info || typeof info !== 'object') return false;
  if (info.status !== 'rejected') return false;
  // If extra usage / overage is explicitly allowed, the request was not blocked.
  if (info.overageStatus === 'allowed') return false;
  return true;
}

/** Detect a Claude Code subscription limit from a stream-json / session JSONL object. */
export function detectClaudeLimit(obj, { nowMs = Date.now() } = {}) {
  if (!obj || typeof obj !== 'object') return null;

  if (obj.stop_reason === 'refusal' || obj.message?.stop_reason === 'refusal') return null;

  // An entitlement rejection only applies to the named model. Require a vendor error
  // envelope so an answer discussing credits can never change the route.
  let errorText = '';
  if (obj.type === 'assistant' && (obj.isApiErrorMessage || obj.error || obj.message?.model === '<synthetic>')) {
    errorText = [obj.apiErrorParams?.plan_limit_line, extractTextBlocks(obj.message?.content)].filter(v => typeof v === 'string').join('\n');
  } else if (obj.type === 'result' && obj.is_error === true) {
    errorText = [obj.result, ...(Array.isArray(obj.errors) ? obj.errors : [])].filter(v => typeof v === 'string').join('\n');
  } else if (obj.type === 'rate_limit_event') {
    const info = obj.rate_limit_info || obj.quotaLimits;
    if (isRejectedQuotaInfo(info)) errorText = [obj.message, info.message].filter(v => typeof v === 'string').join('\n');
  }
  const credit = typeof errorText === 'string' && errorText.match(/\b(?:Claude[ -])?([a-z][a-z0-9-]*(?:[ -]\d+(?:[.-]\d+)*)?) requires usage credits\b/i);
  if (credit) {
    return { vendor: 'claude', rateLimitType: 'model_usage_credits', modelName: credit[1],
      resetsAt: null, resetsAtText: null, reason: credit[0] };
  }

  // 1. Dedicated stream event: { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt, rateLimitType } }
  if (obj.type === 'rate_limit_event') {
    const info = obj.rate_limit_info || obj.quotaLimits || null;
    if (!isRejectedQuotaInfo(info)) return null;
    const text = typeof obj.message === 'string' ? obj.message : (typeof info.message === 'string' ? info.message : '');
    const parsed = parseResetTime(text, { nowMs, epoch: typeof info.resetsAt === 'number' ? info.resetsAt : null });
    return {
      vendor: 'claude',
      rateLimitType: info.rateLimitType || null,
      resetsAt: parsed.resetsAt,
      resetsAtText: parsed.resetsAtText,
      reason: text || `Claude subscription limit reached (${info.rateLimitType || 'rate_limit'}).`,
    };
  }

  // 2. Assistant record with structural limit markers (from real Claude Code session records)
  if (obj.type === 'assistant') {
    const quotaInfo = obj.quotaLimits || obj.apiErrorParams?.rate_limit_info || obj.rate_limit_info || null;
    const msgText = extractTextBlocks(obj.message?.content);
    const planLine = typeof obj.apiErrorParams?.plan_limit_line === 'string' ? obj.apiErrorParams.plan_limit_line.trim() : '';
    const isStructuralLimit = obj.apiError === 'usage_limit_reached'
      || isRejectedQuotaInfo(quotaInfo)
      || ((obj.isApiErrorMessage === true || obj.error === 'rate_limit' || obj.message?.model === '<synthetic>')
        && isAccountExhaustionText(planLine || msgText));

    if (!isStructuralLimit) return null;
    const reason = planLine || msgText || 'Claude subscription limit reached.';
    const epoch = typeof quotaInfo?.resetsAt === 'number' ? quotaInfo.resetsAt : null;
    const parsed = parseResetTime(reason, { nowMs, epoch });
    return {
      vendor: 'claude',
      rateLimitType: quotaInfo?.rateLimitType || obj.apiError || 'rate_limit',
      resetsAt: parsed.resetsAt,
      resetsAtText: parsed.resetsAtText,
      reason,
    };
  }

  // 3. Result record signaling rate_limit directly
  if (obj.type === 'result') {
    const quotaInfo = obj.quotaLimits || obj.rate_limit_info || null;
    const resultText = typeof obj.result === 'string' ? obj.result.trim() : '';
    const isResultLimit = obj.apiError === 'usage_limit_reached'
      || isRejectedQuotaInfo(quotaInfo)
      || (obj.is_error === true && isAccountExhaustionText(resultText));

    if (!isResultLimit) return null;
    const reason = resultText || 'Claude subscription limit reached.';
    const epoch = typeof quotaInfo?.resetsAt === 'number' ? quotaInfo.resetsAt : null;
    const parsed = parseResetTime(reason, { nowMs, epoch });
    return {
      vendor: 'claude',
      rateLimitType: quotaInfo?.rateLimitType || 'rate_limit',
      resetsAt: parsed.resetsAt,
      resetsAtText: parsed.resetsAtText,
      reason,
    };
  }

  return null;
}

function extractCodexErrorKind(codexErrorInfo) {
  if (!codexErrorInfo) return null;
  if (typeof codexErrorInfo === 'string') return codexErrorInfo;
  if (typeof codexErrorInfo === 'object') {
    if (typeof codexErrorInfo.type === 'string') return codexErrorInfo.type;
    const keys = Object.keys(codexErrorInfo);
    if (keys.length === 1) return keys[0];
  }
  return null;
}

function extractCodexSnapshotReset(rateLimits, nowMs) {
  if (!rateLimits || typeof rateLimits !== 'object') return { epoch: null, rateLimitType: null };
  const primary = rateLimits.primary || null;
  const secondary = rateLimits.secondary || null;
  // Pick whichever window is at >=100% usage, else earliest future resetsAt.
  const candidates = [];
  if (epochMillis(primary?.resetsAt) > nowMs) {
    candidates.push({ epoch: primary.resetsAt, exhausted: Number(primary.usedPercent) >= 100, type: 'primary' });
  }
  if (epochMillis(secondary?.resetsAt) > nowMs) {
    candidates.push({ epoch: secondary.resetsAt, exhausted: Number(secondary.usedPercent) >= 100, type: 'secondary' });
  }
  const exhausted = candidates.filter((c) => c.exhausted).sort((a, b) => b.epoch - a.epoch)[0];
  if (exhausted) return { epoch: exhausted.epoch, rateLimitType: rateLimits.rateLimitReachedType || exhausted.type };
  if (candidates.length > 0) {
    candidates.sort((a, b) => a.epoch - b.epoch);
    return { epoch: candidates[0].epoch, rateLimitType: rateLimits.rateLimitReachedType || candidates[0].type };
  }
  return { epoch: null, rateLimitType: rateLimits.rateLimitReachedType || null };
}

/** Detect a Codex app-server subscription limit from a JSON-RPC v2 message. */
export function detectCodexLimit(msg, cachedRateLimits = null, { nowMs = Date.now() } = {}) {
  if (!msg || typeof msg !== 'object') return null;
  const method = msg.method;
  const params = msg.params || {};

  const checkTurnError = (turnErr) => {
    if (!turnErr || typeof turnErr !== 'object') return null;
    const kind = extractCodexErrorKind(turnErr.codexErrorInfo);
    const message = [turnErr.message, turnErr.additionalDetails].filter((s) => typeof s === 'string' && s.trim()).join(' — ').trim();
    const isLimit = !MODEL_LIMIT_RE.test(message) && !NEGATED_LIMIT_RE.test(message)
      && (CODEX_LIMIT_ERROR_KINDS.has(kind) || isAccountExhaustionText(message));
    if (!isLimit) return null;
    const snap = extractCodexSnapshotReset(cachedRateLimits, nowMs);
    const parsed = parseResetTime(message, { nowMs, epoch: snap.epoch });
    return {
      vendor: 'codex',
      rateLimitType: kind || snap.rateLimitType || 'usageLimitExceeded',
      resetsAt: parsed.resetsAt,
      resetsAtText: parsed.resetsAtText,
      reason: message || `Codex subscription limit reached (${kind || 'rate_limit'}).`,
    };
  };

  if (method === 'error' && params.willRetry !== true) {
    return checkTurnError(params.error);
  }
  if (method === 'turn/completed' && (params.turn?.status === 'failed' || params.status === 'failed')) {
    return checkTurnError(params.turn?.error || params.error);
  }
  return null;
}

/** Detect an Antigravity (`agy --output-format stream-json`) subscription quota limit. */
export function detectAgyLimit(obj, { nowMs = Date.now() } = {}) {
  if (!obj || typeof obj !== 'object') return null;
  if (String(obj.event || '').toLowerCase() !== 'result' || !obj.result || typeof obj.result !== 'object') return null;
  const result = obj.result;
  const status = String(result.status || '').toUpperCase();
  const errObj = result.error && typeof result.error === 'object' ? result.error : null;
  const errText = [
    typeof result.error === 'string' ? result.error : null,
    errObj?.short_error,
    errObj?.message,
    errObj?.details,
    result.short_error,
    result.message,
  ].filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim()).join(' — ');
  const respText = typeof result.response === 'string' ? result.response.trim() : '';

  if (status !== 'SUCCESS') {
    const errStatus = String(errObj?.status || result.finished_reason || '').toUpperCase();
    const codeNum = Number(result.error_code ?? result.code ?? errObj?.error_code ?? errObj?.code);
    const candidateText = errText || respText;
    const combined = [candidateText, status, errStatus, Number.isFinite(codeNum) ? String(codeNum) : ''].filter(Boolean).join(' ');
    const modelScoped = !NEGATED_LIMIT_RE.test(combined) && AGY_MODEL_QUOTA_RE.test(combined);
    const isServerCapacity = AGY_SERVER_CAPACITY_RE.test(combined);
    const isResourceExhausted429 = (status === 'RESOURCE_EXHAUSTED' || errStatus === 'RESOURCE_EXHAUSTED' || codeNum === 429)
      && !isServerCapacity
      && (modelScoped || isAccountExhaustionText(combined) || AGY_QUOTA_STANDALONE_RE.test(respText) || !candidateText || /\b(?:quota|limit|exhausted)\b/i.test(candidateText));
    if (!isServerCapacity && (modelScoped || isAccountExhaustionText(combined) || AGY_QUOTA_STANDALONE_RE.test(respText) || isResourceExhausted429)) {
      const reason = candidateText || 'Antigravity quota limit reached (RESOURCE_EXHAUSTED 429).';
      const parsed = parseResetTime(reason, { nowMs });
      return {
        vendor: 'antigravity',
        rateLimitType: modelScoped ? 'model_quota' : 'individual_quota',
        ...(modelScoped ? { modelScoped: true } : {}),
        resetsAt: parsed.resetsAt,
        resetsAtText: parsed.resetsAtText,
        reason,
      };
    }
    return null;
  }

  // agy can exit with status: "SUCCESS" while returning only the standalone quota notice.
  if (AGY_QUOTA_STANDALONE_RE.test(respText)) {
    const modelScoped = AGY_MODEL_QUOTA_RE.test(respText);
    const parsed = parseResetTime(respText, { nowMs });
    return {
      vendor: 'antigravity',
      rateLimitType: modelScoped ? 'model_quota' : 'individual_quota',
      ...(modelScoped ? { modelScoped: true } : {}),
      resetsAt: parsed.resetsAt,
      resetsAtText: parsed.resetsAtText,
      reason: respText,
    };
  }
  return null;
}

/**
 * Parse `AGY_ERROR: {...}` or standalone quota diagnostics from Antigravity stderr when `agy`
 * exits non-zero without emitting a stdout `{"event":"result"}` line.
 */
export function parseAgyStderrError(stderrText) {
  if (typeof stderrText !== 'string' || !stderrText.trim()) return null;
  const lines = stderrText.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    const m = /^AGY_ERROR:\s*(\{.*\})\s*$/.exec(line);
    if (!m) continue;
    try {
      const parsed = JSON.parse(m[1]);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {}
  }
  return null;
}

export function detectAgyStderrLimit(stderrText, { nowMs = Date.now() } = {}) {
  if (typeof stderrText !== 'string' || !stderrText.trim()) return null;
  const structured = parseAgyStderrError(stderrText);
  if (structured) {
    const errText = [structured.short_error, structured.message, structured.error, structured.details]
      .filter((v) => typeof v === 'string' && v.trim())
      .join(' — ')
      .trim();
    const statusStr = String(structured.status || '').toUpperCase();
    const codeNum = Number(structured.error_code ?? structured.code);
    const combined = [errText, statusStr, Number.isFinite(codeNum) ? String(codeNum) : ''].filter(Boolean).join(' ');
    const modelScoped = !NEGATED_LIMIT_RE.test(combined) && AGY_MODEL_QUOTA_RE.test(combined);
    const isServerCapacity = AGY_SERVER_CAPACITY_RE.test(combined);
    const isResourceExhausted429 = (statusStr === 'RESOURCE_EXHAUSTED' || codeNum === 429)
      && !isServerCapacity
      && (modelScoped || isAccountExhaustionText(combined) || !errText || /\b(?:quota|limit|exhausted)\b/i.test(errText));
    if (!isServerCapacity && (modelScoped || isAccountExhaustionText(combined) || isResourceExhausted429)) {
      const reason = errText || 'Antigravity quota limit reached (RESOURCE_EXHAUSTED 429).';
      const parsed = parseResetTime(reason, { nowMs });
      return {
        vendor: 'antigravity',
        rateLimitType: modelScoped ? 'model_quota' : 'individual_quota',
        ...(modelScoped ? { modelScoped: true } : {}),
        resetsAt: parsed.resetsAt,
        resetsAtText: parsed.resetsAtText,
        reason,
      };
    }
  }
  const clean = stderrText.trim();
  const modelScoped = !NEGATED_LIMIT_RE.test(clean) && AGY_MODEL_QUOTA_RE.test(clean);
  if (modelScoped || isAccountExhaustionText(clean) || AGY_QUOTA_STANDALONE_RE.test(clean)) {
    const lastLine = clean.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-2).join(' · ') || clean;
    const parsed = parseResetTime(clean, { nowMs });
    return {
      vendor: 'antigravity',
      rateLimitType: modelScoped ? 'model_quota' : 'individual_quota',
      ...(modelScoped ? { modelScoped: true } : {}),
      resetsAt: parsed.resetsAt,
      resetsAtText: parsed.resetsAtText,
      reason: lastLine,
    };
  }
  return null;
}

const GROK_ACP_RATE_LIMITED_RE = /^rate limited(?:\s*\(429\))?(?:[.!,;:]?\s+(?:try again|please retry|resets)\b.*|[.!])?$/i;
const GROK_SUBSCRIPTION_EXHAUSTED_RE = /\b(?:subscription:free-usage-exhausted|free[- ]usage[- ]exhausted|used all (?:the )?(?:included )?free usage)\b/i;

function extractGrokErrorDataText(data) {
  if (typeof data === 'string') return data.trim();
  if (!data || typeof data !== 'object') return '';
  return [data.message, data.details, data.reason, typeof data.error === 'string' ? data.error : data.error?.message]
    .filter((v) => typeof v === 'string' && v.trim())
    .join(' — ')
    .trim();
}

function isGrokAcpLimitText(text, data = null) {
  if (typeof text === 'string' && text.trim()) {
    const clean = text.trim();
    if (!NEGATED_LIMIT_RE.test(clean) && !MODEL_LIMIT_RE.test(clean)) {
      if (isAccountExhaustionText(clean) || GROK_ACP_RATE_LIMITED_RE.test(clean) || GROK_SUBSCRIPTION_EXHAUSTED_RE.test(clean)) {
        return true;
      }
    }
  }
  if (data && typeof data === 'object') {
    const kind = String(data.error_type || data.kind || '').trim().toLowerCase();
    if (kind === 'rate_limited' || kind === 'quota_exceeded' || kind === 'free_usage_exhausted') return true;
  }
  return false;
}

/** Detect a Grok ACP JSON-RPC subscription limit from a JSON-RPC message. */
export function detectGrokLimit(msg, { nowMs = Date.now() } = {}) {
  if (!msg || typeof msg !== 'object') return null;
  if (msg.error && typeof msg.error === 'object') {
    const errMsg = typeof msg.error.message === 'string' ? msg.error.message.trim() : '';
    const errDataText = extractGrokErrorDataText(msg.error.data);
    if (isGrokAcpLimitText(errMsg, msg.error.data) || isGrokAcpLimitText(errDataText, null)) {
      const parseSource = [errMsg, errDataText].filter(Boolean).join(' — ');
      const parsed = parseResetTime(parseSource, {
        nowMs,
        epoch: typeof msg.error.data?.resetsAt === 'number' ? msg.error.data.resetsAt : null,
      });
      return {
        vendor: 'grok',
        rateLimitType: 'rate_limit',
        resetsAt: parsed.resetsAt,
        resetsAtText: parsed.resetsAtText,
        reason: errMsg || errDataText || 'Grok subscription limit reached (429).',
      };
    }
  }
  if (msg.result && typeof msg.result.stopReason === 'string') {
    const stop = msg.result.stopReason.toLowerCase();
    if (stop === 'quota_exceeded' || stop === 'usage_limit'
      || (stop === 'rate_limit' && (isAccountExhaustionText(msg.result.message) || isGrokAcpLimitText(msg.result.message)))) {
      const errMsg = typeof msg.result.message === 'string' ? msg.result.message.trim() : 'Grok subscription limit reached.';
      const parsed = parseResetTime(errMsg, { nowMs });
      return {
        vendor: 'grok',
        rateLimitType: stop,
        resetsAt: parsed.resetsAt,
        resetsAtText: parsed.resetsAtText,
        reason: errMsg,
      };
    }
  }
  return null;
}

/**
 * Per-driver turn tracker: observes raw CLI messages so an earlier rate-limit record
 * (such as Claude's synthetic assistant message or Codex's rateLimits snapshot) can
 * classify a provider completion. Transport loss still needs remote lease recovery.
 */
export function createTurnLimitTracker(provider, { nowFn = () => Date.now() } = {}) {
  let cachedCodexRateLimits = null;
  let pendingLimit = null;

  return {
    reset() {
      pendingLimit = null;
    },
    getPending() {
      return pendingLimit;
    },
    observe(msg) {
      if (!msg || typeof msg !== 'object') return null;
      const nowMs = nowFn();
      if (provider === 'codex' && msg.method === 'account/rateLimits/updated' && msg.params?.rateLimits) {
        cachedCodexRateLimits = msg.params.rateLimits;
        return null;
      }
      let detected = null;
      if (provider === 'claude') detected = detectClaudeLimit(msg, { nowMs });
      else if (provider === 'codex') detected = detectCodexLimit(msg, cachedCodexRateLimits, { nowMs });
      else if (provider === 'antigravity') detected = detectAgyLimit(msg, { nowMs });
      else if (provider === 'grok') detected = detectGrokLimit(msg, { nowMs });

      if (detected) {
        if (detected.rateLimitType === 'model_usage_credits') {
          pendingLimit = detected;
          return detected;
        }
        if (pendingLimit?.rateLimitType === 'model_usage_credits') return detected;
        // Merge with an earlier detection on the same turn so exact epoch/resetText are preserved.
        pendingLimit = {
          vendor: detected.vendor,
          rateLimitType: detected.rateLimitType || pendingLimit?.rateLimitType || null,
          resetsAt: detected.resetsAt || pendingLimit?.resetsAt || null,
          resetsAtText: detected.resetsAtText || pendingLimit?.resetsAtText || null,
          reason: detected.reason || pendingLimit?.reason || 'Subscription limit reached.',
        };
      }
      return detected;
    },
    applyToCompletion(ev) {
      if (!ev || ev.type !== 'turn_completed') return ev;
      if (!pendingLimit) return ev;
      if (ev.status === 'refusal' || ev.haltRetries || ev.stopReason === 'connection_lost') {
        pendingLimit = null;
        return ev;
      }
      const info = pendingLimit;
      pendingLimit = null;
      return {
        ...ev,
        status: 'failed',
        stopReason: 'subscription_limit_reached',
        limitReached: true,
        limitInfo: info,
        text: info.reason || ev.text || 'Subscription limit reached.',
      };
    },
  };
}

export function creditNoticeMatchesModel(info, model) {
  if (info?.rateLimitType !== 'model_usage_credits' || typeof info.modelName !== 'string') return false;
  const name = info.modelName.toLowerCase().replace(/[ .]/g, '-');
  const id = String(model).toLowerCase().replace(/^claude-/, '');
  return id === name || (!/\d/.test(name) && id.startsWith(name + '-'))
    || (!/\d/.test(id) && name.startsWith(id + '-') && /^\d/.test(name.slice(id.length + 1)));
}

/** Format a plain, one-line actionable message when a turn stops due to a subscription limit. */
export function formatLimitStoppedText({
  providerName,
  accountLabel,
  computerName = 'This computer',
  limitInfo = {},
  pinned = false,
  alternativesCount = 0,
}) {
  const resetDisplay = limitInfo.resetsAtText || limitInfo.resetsAt || 'later';
  const where = accountLabel ? `**${accountLabel}**` : `**${providerName}** on **${computerName}**`;
  let nextAction;
  if (pinned && alternativesCount > 0) {
    nextAction = `Switch this lead's subscription to **Automatic** (or pick another enabled ${providerName} subscription) to continue right away.`;
  } else if (alternativesCount > 0) {
    nextAction = `Another enabled ${providerName} subscription is available on ${computerName}; switch to it or retry.`;
  } else {
    nextAction = `Wait until ${resetDisplay}, add another ${providerName} subscription in TELogins, or switch to another vendor.`;
  }
  const reasonLine = limitInfo.reason ? `\n\n> ${limitInfo.reason}` : '';
  return `**Stopped: subscription limit reached** on ${where} (resets ${resetDisplay}).${reasonLine}\n\n- Next: ${nextAction}`;
}

/** Stamp honest stopped-on-limit fields onto a contract receipt (never verified, never a check mark). */
export function stampLimitStoppedReceipt(receipt, limitInfo = {}) {
  const checks = Array.isArray(receipt.checks)
    ? receipt.checks.filter((c) => !/verified|✓/i.test(String(c?.name || c)))
    : [];
  if (!checks.some((c) => (typeof c === 'string' ? c : c?.name) === 'subscription-limit-reached')) {
    checks.push({ name: 'subscription-limit-reached', pass: false });
  }
  return {
    ...receipt,
    status: 'stopped: subscription limit reached',
    stopped: true,
    limitReached: true,
    resetsAt: limitInfo.resetsAt || null,
    resetsAtText: limitInfo.resetsAtText || null,
    checks,
  };
}
