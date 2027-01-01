/**
 * client.mjs — Thin metadata-only HTTP client for hosted TE Orch (`POST /api/v1/te-orch/decide`).
 *
 * Privacy & Open-Core Boundary:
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

export const TE_ORCH_MODEL_POLICIES = Object.freeze(['frontier', 'local', 'mixed', 'turbo']);
const ALLOWED_MODEL_POLICIES = new Set(TE_ORCH_MODEL_POLICIES);
const ALLOWED_PROVIDERS = new Set(['claude', 'codex', 'antigravity', 'grok', 'teci', 'local']);
const ALLOWED_TIERS = new Set(['frontier', 'local']);
const ALLOWED_MODES = new Set(['ACT', 'READ']);
const ALLOWED_OPERATIONS = new Set(['start', 'turn', 'limit', 'stall']);
const ALLOWED_TE_EFFORTS = new Set(['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const ALLOWED_MODEL_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const ALLOWED_FLEET_MODES = new Set(['standard', 'normal', 'max', 'twin', 'off', 'native']);
const EFFORT_ORDER = Object.freeze(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const WAIT_REASON_CODES = new Set(['local_wait_no_capacity', 'local_wait_no_room']);

export function normalizeTeOrchModelPolicy(raw) {
  if (raw === undefined || raw === null || raw === '') return 'frontier';
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase();
  if (v === 'local-frontier' || v === 'frontier-local' || v === 'hybrid') return 'mixed';
  return ALLOWED_MODEL_POLICIES.has(v) ? v : null;
}

export function validateTeOrchModelPolicy(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, modelPolicy: 'frontier' };
  }
  const modelPolicy = normalizeTeOrchModelPolicy(raw);
  if (!modelPolicy) {
    return {
      ok: false,
      error: 'invalid_model_policy',
      message: `TE Orch supports model policies: ${TE_ORCH_MODEL_POLICIES.join(', ')}.`,
    };
  }
  return { ok: true, modelPolicy };
}

function clampUnitFloat(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(1, Math.round(n * 10000) / 10000));
}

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
  modelPolicy = 'frontier',
  gpuRoom = null,
  textLength = 0,
  fleetMode = 'native',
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
  const cleanPolicy = normalizeTeOrchModelPolicy(modelPolicy) || 'frontier';

  const cleanAvailable = [];
  const seen = new Set();
  for (const row of Array.isArray(available) ? available : []) {
    if (!row || typeof row !== 'object') continue;
    const provider = String(row.provider || '').trim().toLowerCase();
    const model = String(row.model || '').trim().slice(0, 80);
    if (!ALLOWED_PROVIDERS.has(provider) || !model) continue;
    if ((cleanPolicy === 'local' || cleanPolicy === 'turbo') && provider !== 'local') continue;
    if (cleanPolicy === 'frontier' && provider === 'local') continue;
    const efforts = Array.isArray(row.efforts)
      ? [...new Set(row.efforts.map((e) => String(e || '').trim().toLowerCase()).filter((e) => ALLOWED_MODEL_EFFORTS.has(e)))]
      : [];
    if (!efforts.length) continue;
    const key = `${provider}::${model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const maxCtx = clampNonNegInt(row.maxContextTokens, 10_000_000);
    const tierRaw = String(row.tier || '').trim().toLowerCase();
    const tier = ALLOWED_TIERS.has(tierRaw) ? tierRaw : (provider === 'local' ? 'local' : null);
    const hasFreeSlots = row.freeSlots !== undefined && row.freeSlots !== null && Number.isFinite(Number(row.freeSlots));
    const freeSlots = hasFreeSlots ? clampNonNegInt(row.freeSlots, 4096) : null;
    const kvFreeRatio = row.kvFreeRatio !== undefined && row.kvFreeRatio !== null ? clampUnitFloat(row.kvFreeRatio) : null;
    cleanAvailable.push({
      provider,
      model,
      efforts: efforts.slice(0, 8),
      ...(maxCtx >= 1000 ? { maxContextTokens: maxCtx } : {}),
      ...(tier ? { tier } : {}),
      ...(provider === 'local' || row.local === true ? { local: provider === 'local' ? true : Boolean(row.local) } : {}),
      ...(freeSlots !== null ? { freeSlots } : {}),
      ...(kvFreeRatio !== null ? { kvFreeRatio } : {}),
    });
    if (cleanAvailable.length >= 16) break;
  }

  const cleanMode = ALLOWED_MODES.has(String(mode || '').toUpperCase())
    ? String(mode).toUpperCase()
    : 'ACT';
  // Turbo is local-only with effort forced to max; no caller override.
  const cleanEffort = cleanPolicy === 'turbo'
    ? 'max'
    : (ALLOWED_TE_EFFORTS.has(String(teEffort || '').toLowerCase())
      ? String(teEffort).toLowerCase()
      : 'auto');
  const cleanFleet = ALLOWED_FLEET_MODES.has(String(fleetMode || '').toLowerCase())
    ? String(fleetMode).toLowerCase()
    : 'native';

  const payload = {
    operation: op,
    available: cleanAvailable,
    mode: cleanMode,
    teEffort: cleanEffort,
    modelPolicy: cleanPolicy,
    textLength: clampNonNegInt(textLength, 10_000_000),
    fleetMode: cleanFleet,
    effortChanged: Boolean(effortChanged),
    followUp: Boolean(followUp),
    priorRotations: clampNonNegInt(priorRotations, 100_000),
  };

  if (gpuRoom && typeof gpuRoom === 'object' && !Array.isArray(gpuRoom)) {
    const kvRatio = clampUnitFloat(gpuRoom.kvFreeRatio);
    payload.gpuRoom = {
      totalLocalGpus: clampNonNegInt(gpuRoom.totalLocalGpus, 256),
      freeSlots: clampNonNegInt(gpuRoom.freeSlots, 4096),
      maxFreeSlots: clampNonNegInt(gpuRoom.maxFreeSlots, 4096),
      ...(kvRatio !== null ? { kvFreeRatio: kvRatio } : {}),
    };
  }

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
function rankLocalCandidate(entry) {
  const slots = typeof entry?.freeSlots === 'number' && Number.isFinite(entry.freeSlots) ? entry.freeSlots : 1;
  const kv = typeof entry?.kvFreeRatio === 'number' && Number.isFinite(entry.kvFreeRatio) ? entry.kvFreeRatio : 0.5;
  return (slots > 0 ? 10_000 : 0) + (slots * 10) + kv;
}

function pickLocalEntry(localEntries) {
  if (!localEntries.length) return null;
  return [...localEntries].sort((a, b) => rankLocalCandidate(b) - rankLocalCandidate(a))[0];
}

function allLocalEntriesFull(localEntries) {
  return localEntries.length > 0 && localEntries.every((e) => typeof e.freeSlots === 'number' && e.freeSlots <= 0);
}

export function localFallbackDecision(payload, { fallbackReason = 'local_fallback' } = {}) {
  const rawAvail = Array.isArray(payload?.available) ? payload.available : [];
  const policy = normalizeTeOrchModelPolicy(payload?.modelPolicy) || 'frontier';
  const isLocalOnly = policy === 'local' || policy === 'turbo';
  const avail = isLocalOnly
    ? rawAvail.filter((e) => e && e.provider === 'local')
    : (policy === 'frontier' ? rawAvail.filter((e) => e && e.provider !== 'local') : rawAvail.filter(Boolean));
  if (!avail.length) return null;
  const op = payload?.operation || 'turn';
  const session = payload?.session || {};

  if (isLocalOnly) {
    const best = pickLocalEntry(avail);
    if (!best) return null;
    if (allLocalEntriesFull(avail)) {
      return {
        provider: 'local',
        model: best.model,
        effort: mapEffortForEntry(best, policy === 'turbo' ? 'max' : payload?.teEffort),
        freshSession: false,
        reasonCode: 'local_wait_no_capacity',
        wait: true,
        source: 'local-fallback',
      };
    }
    const curLocal = session.currentProvider === 'local'
      ? (avail.find((e) => e.model === session.currentModel && (e.freeSlots === undefined || e.freeSlots > 0)) || best)
      : best;
    return {
      provider: 'local',
      model: curLocal.model,
      effort: (policy !== 'turbo' && op === 'turn' && !payload?.effortChanged && curLocal.efforts.includes(session.currentEffort))
        ? session.currentEffort
        : mapEffortForEntry(curLocal, policy === 'turbo' ? 'max' : payload?.teEffort),
      freshSession: op === 'start' || op === 'limit',
      reasonCode: op === 'stall' ? `${fallbackReason}_inspect` : `${fallbackReason}_local_${op}`,
      source: 'local-fallback',
    };
  }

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
    let first = avail[0];
    if (policy === 'mixed') {
      const frontierEntries = avail.filter((e) => e.provider !== 'local');
      const localEntries = avail.filter((e) => e.provider === 'local');
      const openLocal = localEntries.filter((e) => e.freeSlots === undefined || e.freeSlots > 0);
      const highEffort = ['high', 'xhigh', 'max', 'ultra'].includes(String(payload?.teEffort || '').toLowerCase());
      if (highEffort && frontierEntries.length) {
        first = frontierEntries[0];
      } else if (openLocal.length) {
        first = pickLocalEntry(openLocal);
      } else if (frontierEntries.length) {
        first = frontierEntries[0];
      } else if (localEntries.length) {
        first = pickLocalEntry(localEntries);
      }
    }
    return {
      provider: first.provider,
      model: first.model,
      effort: mapEffortForEntry(first, payload?.teEffort),
      freshSession: true,
      reasonCode: `${fallbackReason}_${op}`,
      source: 'local-fallback',
    };
  }

  // Ongoing turn: in mixed mode escalate local -> frontier on repeated consecutive errors.
  if (policy === 'mixed' && session.currentProvider === 'local' && Number(session.consecutiveErrors) >= 2) {
    const frontierNext = avail.find((e) => e.provider !== 'local');
    if (frontierNext) {
      return {
        provider: frontierNext.provider,
        model: frontierNext.model,
        effort: mapEffortForEntry(frontierNext, payload?.teEffort),
        freshSession: true,
        reasonCode: `${fallbackReason}_escalate_frontier`,
        source: 'local-fallback',
      };
    }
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

function validateServerDecision(raw, available, { modelPolicy = 'frontier' } = {}) {
  if (!raw || typeof raw !== 'object' || raw.ok !== true) return null;
  const provider = typeof raw.provider === 'string' ? raw.provider.trim().toLowerCase() : '';
  const model = typeof raw.model === 'string' ? raw.model.trim() : '';
  const effort = typeof raw.effort === 'string' ? raw.effort.trim().toLowerCase() : '';
  const freshSession = raw.freshSession;
  const reasonCode = typeof raw.reasonCode === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(raw.reasonCode.trim())
    ? raw.reasonCode.trim()
    : 'hosted_routed';
  if (!provider || !model || !effort || typeof freshSession !== 'boolean') return null;
  const policy = normalizeTeOrchModelPolicy(modelPolicy) || 'frontier';
  if ((policy === 'local' || policy === 'turbo') && provider !== 'local') return null;
  if (policy === 'frontier' && provider === 'local') return null;
  const entry = available.find((a) => a.provider === provider && a.model === model);
  if (!entry) return null;
  // Turbo forces effort 'max' when the entry offers it; otherwise keep the
  // server's effort (validated below).
  const forcedEffort = policy === 'turbo' && entry.efforts.includes('max') ? 'max' : effort;
  if (!entry.efforts.includes(forcedEffort)) return null;
  const wait = WAIT_REASON_CODES.has(reasonCode) || raw.wait === true;
  return {
    provider,
    model,
    effort: forcedEffort,
    freshSession,
    reasonCode,
    ...(wait ? { wait: true } : {}),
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
    const valid = validateServerDecision(body, cleanPayload.available, { modelPolicy: cleanPayload.modelPolicy });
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
