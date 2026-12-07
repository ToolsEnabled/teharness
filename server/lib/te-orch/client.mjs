/**
 * client.mjs — Thin metadata-only HTTP client for hosted TE Orch (`POST /api/v1/te-orch/decide`).
 *
 * Privacy & Open-Core Boundary (D340):
 *   - Sends strictly non-sensitive metadata ONLY (available providers/models/efforts, mode,
 *     textLength, fleetMode, session turn/char/token/error counters, blocker flags).
 *   - NEVER transmits raw prompt text, message content, source code, diffs, file paths,
 *     workspace paths, or account/seat identifiers.
 *   - Enforces a strict bounded timeout (default 1500 ms) and fails open to local priority /
 *     limit-failover whenever offline, timed out, keyless, 401, or 5xx.
 *   - Uses the user's unified ToolsEnabled account API key (https://toolsenabled.ai/account/#teci-api).
 */
import { TECI_API_SIGNUP_URL } from '../api-client.mjs';

export const DEFAULT_TE_ORCH_API_URL = 'https://toolsenabled.ai/api/v1/te-orch';
export const DEFAULT_TE_ORCH_TIMEOUT_MS = 1500;

const ALLOWED_PROVIDERS = new Set(['claude', 'codex', 'antigravity', 'grok', 'teci']);
const ALLOWED_MODES = new Set(['ACT', 'READ']);
const ALLOWED_OPERATIONS = new Set(['start', 'turn', 'limit', 'stall']);
const ALLOWED_TE_EFFORTS = new Set(['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const ALLOWED_MODEL_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const ALLOWED_FLEET_MODES = new Set(['standard', 'normal', 'max', 'twin', 'off', 'native']);
const EFFORT_ORDER = Object.freeze(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

function isLoopbackHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

/**
 * Pin any server-supplied 401 signup_url to https://toolsenabled.ai/ (no credentials)
 * so an untrusted or custom endpoint cannot inject an arbitrary external URL into notices.
 */
export function safeSignupUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return TECI_API_SIGNUP_URL;
  try {
    const u = new URL(raw.trim());
    if (u.origin === 'https://toolsenabled.ai' && !u.username && !u.password) {
      return u.toString();
    }
  } catch {}
  return TECI_API_SIGNUP_URL;
}

export function deriveTeOrchBaseUrl(apiUrl = '', explicitOverride = '') {
  const raw = String(explicitOverride || process.env.TE_ORCH_API_URL || '').trim();
  let candidate = raw;
  if (!candidate) {
    const base = String(apiUrl || '').trim().replace(/\/+$/, '');
    if (base) {
      if (/\/api\/v1\/(?:teci|te-orch)$/i.test(base)) {
        candidate = base.replace(/\/api\/v1\/(?:teci|te-orch)$/i, '/api/v1/te-orch');
      } else {
        candidate = `${base}/te-orch`;
      }
    } else {
      candidate = DEFAULT_TE_ORCH_API_URL;
    }
  }
  try {
    const parsed = new URL(candidate);
    const okProto = parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname));
    if (!okProto || parsed.username || parsed.password) return null;
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function clampNonNegInt(val, max = 10_000_000) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(max, Math.floor(n));
}

/**
 * Strictly allowlists non-sensitive metadata fields. Raw prompts, messages, file paths,
 * workspace directories, repository code, and account/seat identifiers are never read.
 */
export function buildTeOrchMetadataRequest({
  operation = 'turn',
  available = [],
  mode = 'ACT',
  teEffort = 'auto',
  textLength = 0,
  fleetMode = 'standard',
  effortChanged = false,
  followUp = false,
  session = null,
  blockers = null,
  priorRotations = 0,
  stallContext = null,
} = {}) {
  const op = ALLOWED_OPERATIONS.has(String(operation || '').toLowerCase())
    ? String(operation).toLowerCase()
    : 'turn';

  const cleanAvailable = [];
  const seen = new Set();
  for (const row of Array.isArray(available) ? available : []) {
    if (!row || typeof row !== 'object') continue;
    const provider = String(row.provider || '').trim().toLowerCase();
    const model = String(row.model || '').trim().slice(0, 80);
    if (!ALLOWED_PROVIDERS.has(provider) || !model) continue;
    const efforts = Array.isArray(row.efforts)
      ? [...new Set(row.efforts.map((e) => String(e || '').trim().toLowerCase()).filter((e) => ALLOWED_MODEL_EFFORTS.has(e)))]
      : [];
    if (!efforts.length) continue;
    const key = `${provider}::${model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const maxCtx = clampNonNegInt(row.maxContextTokens, 10_000_000);
    cleanAvailable.push({
      provider,
      model,
      efforts: efforts.slice(0, 8),
      ...(maxCtx >= 1000 ? { maxContextTokens: maxCtx } : {}),
    });
    if (cleanAvailable.length >= 16) break;
  }

  const cleanMode = ALLOWED_MODES.has(String(mode || '').toUpperCase())
    ? String(mode).toUpperCase()
    : 'ACT';
  const cleanEffort = ALLOWED_TE_EFFORTS.has(String(teEffort || '').toLowerCase())
    ? String(teEffort).toLowerCase()
    : 'auto';
  const cleanFleet = ALLOWED_FLEET_MODES.has(String(fleetMode || '').toLowerCase())
    ? String(fleetMode).toLowerCase()
    : 'standard';

  const payload = {
    operation: op,
    available: cleanAvailable,
    mode: cleanMode,
    teEffort: cleanEffort,
    textLength: clampNonNegInt(textLength, 10_000_000),
    fleetMode: cleanFleet,
    effortChanged: Boolean(effortChanged),
    followUp: Boolean(followUp),
    priorRotations: clampNonNegInt(priorRotations, 100_000),
  };

  if (session && typeof session === 'object') {
    const curProv = String(session.currentProvider || '').trim().toLowerCase();
    const curModel = String(session.currentModel || '').trim().slice(0, 80);
    const curEffort = String(session.currentEffort || '').trim().toLowerCase();
    payload.session = {
      ...(ALLOWED_PROVIDERS.has(curProv) ? { currentProvider: curProv } : {}),
      ...(curModel ? { currentModel: curModel } : {}),
      ...(ALLOWED_MODEL_EFFORTS.has(curEffort) ? { currentEffort: curEffort } : {}),
      hasSession: Boolean(session.hasSession),
      turns: clampNonNegInt(session.turns, 100_000),
      chars: clampNonNegInt(session.chars, 100_000_000),
      lastInputTokens: clampNonNegInt(session.lastInputTokens, 10_000_000),
      contextLimitTokens: clampNonNegInt(session.contextLimitTokens, 10_000_000),
      idleMs: clampNonNegInt(session.idleMs, 365 * 24 * 3600 * 1000),
      errorCount: clampNonNegInt(session.errorCount, 10_000),
      consecutiveErrors: clampNonNegInt(session.consecutiveErrors, 10_000),
      interrupted: Boolean(session.interrupted),
      unansweredQuestion: Boolean(session.unansweredQuestion),
    };
  }

  if (blockers && typeof blockers === 'object') {
    payload.blockers = {
      queued: clampNonNegInt(blockers.queued, 10_000),
      hasOtherOpen: Boolean(blockers.hasOtherOpen),
      hasActiveWork: Boolean(blockers.hasActiveWork),
      nativeGoal: Boolean(blockers.nativeGoal),
    };
  }

  if (op === 'stall' && stallContext && typeof stallContext === 'object') {
    payload.stallContext = {
      nativeVerified: Boolean(stallContext.nativeVerified),
      mutationReconciled: Boolean(stallContext.mutationReconciled),
      stallFreshUsed: Boolean(stallContext.stallFreshUsed),
    };
  }

  return payload;
}

function mapEffortForEntry(entry, requestedTeEffort) {
  const efforts = Array.isArray(entry?.efforts) && entry.efforts.length ? entry.efforts : ['high'];
  if (!requestedTeEffort || requestedTeEffort === 'auto') {
    if (efforts.includes('high')) return 'high';
    if (efforts.includes('medium')) return 'medium';
    return efforts[0];
  }
  const desired = requestedTeEffort === 'ultra' ? 'max' : requestedTeEffort;
  if (efforts.includes(desired)) return desired;
  const desiredIdx = EFFORT_ORDER.indexOf(desired);
  if (desiredIdx >= 0) {
    const sorted = [...efforts].sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
    const atOrBelow = sorted.filter((e) => EFFORT_ORDER.indexOf(e) <= desiredIdx);
    return atOrBelow.length ? atOrBelow[atOrBelow.length - 1] : sorted[0];
  }
  return efforts[0];
}

/**
 * Pure local fail-open priority/limit-failover fallback when hosted TE Orch is offline,
 * timed out, keyless, 401, or 5xx. Contains zero closed orchestration models or tables.
 */
export function localFallbackDecision(payload, { fallbackReason = 'local_fallback' } = {}) {
  const avail = Array.isArray(payload?.available) ? payload.available : [];
  if (!avail.length) return null;
  const op = payload?.operation || 'turn';
  const session = payload?.session || {};

  if (op === 'stall') {
    const cur = avail.find((e) => e.provider === session.currentProvider && e.model === session.currentModel)
      || avail.find((e) => e.provider === session.currentProvider)
      || avail[0];
    return {
      provider: cur.provider,
      model: cur.model,
      effort: cur.efforts.includes(session.currentEffort) ? session.currentEffort : mapEffortForEntry(cur, payload?.teEffort),
      freshSession: false,
      reasonCode: `${fallbackReason}_inspect`,
      source: 'local-fallback',
    };
  }

  if (op === 'start' || op === 'limit') {
    const first = avail[0];
    return {
      provider: first.provider,
      model: first.model,
      effort: mapEffortForEntry(first, payload?.teEffort),
      freshSession: true,
      reasonCode: `${fallbackReason}_${op}`,
      source: 'local-fallback',
    };
  }

  // Ongoing turn: keep current provider if still available; otherwise fail over to priority[0].
  const curExact = session.currentProvider
    ? avail.find((e) => e.provider === session.currentProvider && e.model === session.currentModel)
    : null;
  const curProv = !curExact && session.currentProvider
    ? avail.find((e) => e.provider === session.currentProvider)
    : null;
  const currentEntry = curExact || curProv;

  if (currentEntry) {
    const desiredEffort = payload?.effortChanged
      ? mapEffortForEntry(currentEntry, payload?.teEffort)
      : (currentEntry.efforts.includes(session.currentEffort) ? session.currentEffort : mapEffortForEntry(currentEntry, payload?.teEffort));
    return {
      provider: currentEntry.provider,
      model: currentEntry.model,
      effort: desiredEffort,
      freshSession: false,
      reasonCode: `${fallbackReason}_stay`,
      source: 'local-fallback',
    };
  }

  const next = avail[0];
  return {
    provider: next.provider,
    model: next.model,
    effort: mapEffortForEntry(next, payload?.teEffort),
    freshSession: true,
    reasonCode: `${fallbackReason}_failover`,
    source: 'local-fallback',
  };
}

function validateServerDecision(raw, available) {
  if (!raw || typeof raw !== 'object' || raw.ok !== true) return null;
  const provider = typeof raw.provider === 'string' ? raw.provider.trim().toLowerCase() : '';
  const model = typeof raw.model === 'string' ? raw.model.trim() : '';
  const effort = typeof raw.effort === 'string' ? raw.effort.trim().toLowerCase() : '';
  const freshSession = raw.freshSession;
  const reasonCode = typeof raw.reasonCode === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(raw.reasonCode.trim())
    ? raw.reasonCode.trim()
    : 'hosted_routed';
  if (!provider || !model || !effort || typeof freshSession !== 'boolean') return null;
  const entry = available.find((a) => a.provider === provider && a.model === model);
  if (!entry || !entry.efforts.includes(effort)) return null;
  return {
    provider,
    model,
    effort,
    freshSession,
    reasonCode,
    source: 'hosted',
  };
}

export async function requestTeOrchDecision({
  apiUrl = '',
  teOrchApiUrl = '',
  apiKey = '',
  payload,
  timeoutMs = DEFAULT_TE_ORCH_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
} = {}) {
  const cleanPayload = buildTeOrchMetadataRequest(payload);
  if (!cleanPayload.available.length) {
    return { ok: false, decision: null, source: 'none', errorCode: 'no_available_account', authNotice: null };
  }

  const key = String(apiKey || '').trim();
  if (!key) {
    const fb = localFallbackDecision(cleanPayload, { fallbackReason: 'local_keyless' });
    return {
      ok: true,
      decision: fb,
      source: 'local-fallback',
      fallbackReason: 'api_key_required',
      authNotice: {
        code: 'api_key_required',
        signupUrl: TECI_API_SIGNUP_URL,
        message: `TE Orch is using local priority fallback. Add your free ToolsEnabled account API key at ${TECI_API_SIGNUP_URL} to enable hosted TE Orch.`,
      },
    };
  }

  const baseUrl = deriveTeOrchBaseUrl(apiUrl, teOrchApiUrl);
  if (!baseUrl || typeof fetchImpl !== 'function') {
    const fb = localFallbackDecision(cleanPayload, { fallbackReason: 'local_offline' });
    return {
      ok: true,
      decision: fb,
      source: 'local-fallback',
      fallbackReason: 'invalid_endpoint',
      authNotice: null,
    };
  }

  const boundedTimeout = Math.max(50, Math.min(5000, Number(timeoutMs) || DEFAULT_TE_ORCH_TIMEOUT_MS));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('te_orch_timeout')), boundedTimeout);
  timer.unref?.();

  try {
    const res = await fetchImpl(`${baseUrl}/decide`, {
      method: 'POST',
      redirect: 'error',
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify(cleanPayload),
    });

    if (res.status === 401) {
      let errBody = null;
      try { errBody = await res.json(); } catch {}
      const code = String(errBody?.error?.code || 'invalid_api_key');
      const signupUrl = safeSignupUrl(errBody?.error?.signup_url);
      const fb = localFallbackDecision(cleanPayload, { fallbackReason: 'local_auth_fallback' });
      return {
        ok: true,
        decision: fb,
        source: 'local-fallback',
        fallbackReason: code,
        authNotice: {
          code,
          signupUrl,
          message: `TE Orch API key was not accepted (401 ${code}); using local priority fallback. Manage your free key at ${signupUrl}.`,
        },
      };
    }

    if (!res.ok) {
      const reason = res.status >= 500 ? `server_${res.status}` : `http_${res.status}`;
      const fb = localFallbackDecision(cleanPayload, { fallbackReason: 'local_http_fallback' });
      return {
        ok: true,
        decision: fb,
        source: 'local-fallback',
        fallbackReason: reason,
        authNotice: null,
      };
    }

    const body = await res.json();
    const valid = validateServerDecision(body, cleanPayload.available);
    if (!valid) {
      const fb = localFallbackDecision(cleanPayload, { fallbackReason: 'local_invalid_response' });
      return {
        ok: true,
        decision: fb,
        source: 'local-fallback',
        fallbackReason: 'invalid_response',
        authNotice: null,
      };
    }

    return {
      ok: true,
      decision: valid,
      source: 'hosted',
      fallbackReason: null,
      authNotice: null,
    };
  } catch (err) {
    const isTimeout = err?.name === 'AbortError' || err?.name === 'TimeoutError'
      || /timeout|aborted/i.test(String(err?.message || ''));
    const fb = localFallbackDecision(cleanPayload, { fallbackReason: isTimeout ? 'local_timeout' : 'local_offline' });
    return {
      ok: true,
      decision: fb,
      source: 'local-fallback',
      fallbackReason: isTimeout ? 'timeout' : 'offline',
      authNotice: null,
    };
  } finally {
    clearTimeout(timer);
  }
}
