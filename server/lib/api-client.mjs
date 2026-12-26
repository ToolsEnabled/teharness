import { checkHostedAnswer } from './fx-contract.mjs';
import { TECI_DEFAULT_EFFORT, normalizeTeciEffort, teciNodesForEffort } from './model-catalog.mjs';
/**
 * api-client.mjs — Clean Open-Core API Client for Hosted TECI Offload & t(x) Calibration Hooks.
 *
 * Open-core boundary:
 *   - Talks to the hosted TECI API (`TECI_API_URL`, default `https://toolsenabled.ai/api/v1/teci`)
 *     via `GET /health`, `POST /place-worker`, and `POST /complete`, or an explicitly configured local engine (`TECI_LOCAL_URL`).
 *   - Hosted `toolsenabled.ai/api/v1/teci` requires a free ToolsEnabled account API key
 *     (`Authorization: Bearer <key>`, generated at `https://toolsenabled.ai/account/#teci-api`).
 *     Loopback/custom endpoints remain keyless-capable for local development and mock tests.
 *   - Enforces structured non-throwing fallbacks across 400/401/403/413/429/503, malformed JSON,
 *     and timeout/abort errors.
 *   - Reports `apiStatus`: `'free-tier'` | `'hosted-preview'` | `'key-required'` | `'invalid-key'` | `'local-gpu'` | `'offline-fallback'`.
 *   - Keeps proprietary TECI weights, training, shared-KV engine internals, and unpublished
 *     solver math strictly behind the API boundary.
 */
import crypto from 'node:crypto';
import os from 'node:os';

export const DEFAULT_TECI_API_URL = 'https://toolsenabled.ai/api/v1/teci';
export const TECI_API_SIGNUP_URL = 'https://toolsenabled.ai/account/#teci-api';
export const DEFAULT_LOCAL_LLM_URL = '';

const DEFAULT_RATE_LIMIT_RETRY_SEC = 15;
const MIN_RATE_LIMIT_RETRY_SEC = 1;
const MAX_RATE_LIMIT_RETRY_SEC = 300;

function nowIso() {
  return new Date().toISOString();
}

export function normalizeTeciBaseUrl(rawUrl = DEFAULT_TECI_API_URL) {
  const s = String(rawUrl ?? '').trim();
  if (!s) return DEFAULT_TECI_API_URL;
  const normalized = s
    .replace(/\/+$/, '')
    .replace(/\/+(?:place-worker|complete|health)$/i, '')
    .replace(/\/+$/, '');
  return normalized || DEFAULT_TECI_API_URL;
}

function isLoopbackUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const h = u.hostname.toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
  } catch {
    return false;
  }
}

export function isHostedTeciUrl(rawUrl = DEFAULT_TECI_API_URL) {
  const normalized = normalizeTeciBaseUrl(rawUrl);
  if (isLoopbackUrl(normalized)) return false;
  try {
    const h = new URL(normalized).hostname.toLowerCase();
    return h === 'toolsenabled.ai' || h.endsWith('.toolsenabled.ai');
  } catch {
    return false;
  }
}

export function requiresTeciApiKey(rawUrl = DEFAULT_TECI_API_URL) {
  return isHostedTeciUrl(rawUrl);
}

function hashApiKeyForState(key) {
  const trimmed = String(key || '').trim();
  if (!trimmed) return '';
  return crypto.createHash('sha256').update(trimmed).digest('hex').slice(0, 16);
}

function isRemoteProbingDisabledFor(rawUrl) {
  return process.env.TEHARNESS_DISABLE_REMOTE_PROBES === '1' && !isLoopbackUrl(rawUrl);
}

function normalizeUsage(raw) {
  const promptTokens = Math.max(0, Math.round(Number(raw?.prompt_tokens ?? raw?.inputTokens ?? 0) || 0));
  const completionTokens = Math.max(0, Math.round(Number(raw?.completion_tokens ?? raw?.outputTokens ?? 0) || 0));
  const explicitTotal = Math.max(0, Math.round(Number(raw?.total_tokens ?? raw?.totalTokens ?? 0) || 0));
  const totalTokens = Math.max(explicitTotal, promptTokens + completionTokens);
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens,
    inputTokens: promptTokens,
    outputTokens: completionTokens,
    totalTokens,
  };
}

function parseRetryAfterSec(res, data, nowMs = Date.now()) {
  const rawHeader = res?.headers?.get?.('retry-after');
  if (rawHeader !== null && rawHeader !== undefined && String(rawHeader).trim()) {
    const trimmed = String(rawHeader).trim();
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && numeric > 0) {
      return Math.min(MAX_RATE_LIMIT_RETRY_SEC, Math.max(MIN_RATE_LIMIT_RETRY_SEC, Math.ceil(numeric)));
    }
    const parsedDate = Date.parse(trimmed);
    if (Number.isFinite(parsedDate)) {
      const deltaSec = Math.ceil((parsedDate - nowMs) / 1000);
      if (deltaSec > 0) {
        return Math.min(MAX_RATE_LIMIT_RETRY_SEC, Math.max(MIN_RATE_LIMIT_RETRY_SEC, deltaSec));
      }
    }
  }
  const bodyCandidate = data?.retry_after_sec ?? data?.retryAfterSec ?? data?.retry_after ?? data?.error?.retry_after_sec;
  const bodyNum = Number(bodyCandidate);
  if (Number.isFinite(bodyNum) && bodyNum > 0) {
    return Math.min(MAX_RATE_LIMIT_RETRY_SEC, Math.max(MIN_RATE_LIMIT_RETRY_SEC, Math.ceil(bodyNum)));
  }
  return DEFAULT_RATE_LIMIT_RETRY_SEC;
}

function extractExplicitErrorCode(data) {
  if (typeof data?.error?.code === 'string' && data.error.code.trim()) return data.error.code.trim();
  if (typeof data?.error === 'string' && data.error.trim()) return data.error.trim();
  if (typeof data?.code === 'string' && data.code.trim()) return data.code.trim();
  if (typeof data?.fallback_reason === 'string' && data.fallback_reason.trim()) return data.fallback_reason.trim();
  return '';
}

function classifyHttpErrorReason(status, data) {
  const explicit = extractExplicitErrorCode(data);
  if (explicit) return explicit;
  if (status === 401) return 'api_key_required';
  if (status === 403) return 'invalid_api_key';
  if (status === 429) return 'rate_limited';
  if (status === 413) return 'payload_too_large';
  if (status === 400) return 'bad_request';
  if (status === 503) return 'service_unavailable';
  return `http_${status}`;
}

export async function readJsonBodySafe(res, signal, maxBytes = Infinity) {
  let text = '';
  try {
    if (Number.isFinite(maxBytes) && res.body) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let size = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > maxBytes) {
            void reader.cancel().catch(() => {});
            return { ok: false, data: null };
          }
          text += decoder.decode(value, { stream: true });
        }
        text += decoder.decode();
      } finally {
        reader.releaseLock();
      }
    } else {
      text = await res.text();
    }
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError') throw err;
    return { ok: false, data: null };
  }
  if (signal?.aborted) {
    const abortErr = new Error('Request timed out');
    abortErr.name = 'AbortError';
    throw abortErr;
  }
  if (!text || !text.trim()) {
    return { ok: false, data: null };
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, data: null };
    }
    return { ok: true, data: parsed };
  } catch {
    return { ok: false, data: null };
  }
}

export function createTeciApiClient({
  getApiUrl = () => process.env.TECI_API_URL || DEFAULT_TECI_API_URL,
  localLlmUrl = process.env.TECI_LOCAL_URL || DEFAULT_LOCAL_LLM_URL,
  getApiKey = () => process.env.TECI_API_KEY || null,
  getOffloadMode = () => 'auto',
  isTeciApiEnabled = () => false,
  isTeciApiReachable = null,
  onRemoteHealth = null,
  healthSignal,
  now = () => Date.now(),
  remoteHealthRetryBackoffMs = 15_000,
  remoteHealthRefreshIntervalMs = 300_000,
  autoRecoverRemoteHealth = Boolean(healthSignal),
} = {}) {
  const resolvedLocalLlmUrl = String(localLlmUrl || '').trim().replace(/\/+$/, '');
  const createdAtMs = now();
  let inFlightRemoteProbe = null;
  let remoteRecoveryTimer = null;
  const telemetry = {
    probedAt: nowIso(),
    hostCpuCount: os.cpus().length,
    hostLoad1m: Number(os.loadavg()[0].toFixed(2)),
    hostRamUsedGiB: Number(((os.totalmem() - os.freemem()) / (1024 ** 3)).toFixed(1)),
    hostRamTotalGiB: Number((os.totalmem() / (1024 ** 3)).toFixed(1)),
    localLlmReachable: false,
    localLlmSeats: 256,
    localLlmVramUsedMiB: 0,
    localLlmVramCapMiB: 0,
    localLlmTempC: 0,
    localLlmDutyPct: 0,
    localLlmModel: 'TECI',
  };

  const remoteState = {
    reachable: null,
    checkedAt: null,
    lastLatencyMs: null,
    backendStatus: null,
    backendMode: null,
    liveBackendAvailable: null,
    rateLimitedUntilMs: 0,
    lastAttemptMs: 0,
    consecutiveFailures: 0,
    consecutiveRequestTimeouts: 0,
    authError: null,
    lastRejectedKeyHash: null,
    authSignupUrl: TECI_API_SIGNUP_URL,
  };

  function getActiveAuthError(currentKey) {
    if (!remoteState.authError) return null;
    const currentHash = hashApiKeyForState(currentKey);
    if (remoteState.lastRejectedKeyHash !== currentHash) {
      remoteState.authError = null;
      remoteState.lastRejectedKeyHash = null;
      return null;
    }
    return remoteState.authError;
  }

  function recordAuthFailure(status, data, currentKey) {
    const explicitCode = extractExplicitErrorCode(data);
    const hasKey = Boolean(String(currentKey || '').trim());
    const authState = (!hasKey || explicitCode === 'api_key_required') ? 'key-required' : 'invalid-key';
    remoteState.authError = authState;
    remoteState.lastRejectedKeyHash = hashApiKeyForState(currentKey);
    remoteState.authSignupUrl = (typeof data?.error?.signup_url === 'string' && data.error.signup_url.trim())
      ? data.error.signup_url.trim()
      : ((typeof data?.signup_url === 'string' && data.signup_url.trim()) ? data.signup_url.trim() : TECI_API_SIGNUP_URL);
    const serverMessage = (typeof data?.error?.message === 'string' && data.error.message.trim())
      ? data.error.message.trim()
      : ((typeof data?.message === 'string' && data.message.trim()) ? data.message.trim() : '');
    return {
      authState,
      reason: authState === 'key-required' ? 'api_key_required' : (explicitCode || 'invalid_api_key'),
      signupUrl: remoteState.authSignupUrl,
      errorMessage: serverMessage || (authState === 'key-required'
        ? `Free ToolsEnabled account API key required. Generate a free key at ${remoteState.authSignupUrl} and save it in TELogins.`
        : `TECI API key was rejected or revoked. Generate a fresh free key at ${remoteState.authSignupUrl}.`),
    };
  }

  function clearAuthFailure() {
    remoteState.authError = null;
    remoteState.lastRejectedKeyHash = null;
  }

  function getRateLimitRemainingSec() {
    const until = Number(remoteState.rateLimitedUntilMs) || 0;
    if (until <= 0) return 0;
    const remMs = until - now();
    if (remMs <= 0) {
      remoteState.rateLimitedUntilMs = 0;
      return 0;
    }
    return Math.max(1, Math.ceil(remMs / 1000));
  }

  function getRateLimitedUntilIso() {
    return getRateLimitRemainingSec() > 0 ? new Date(remoteState.rateLimitedUntilMs).toISOString() : null;
  }

  function recordRateLimit(res, data) {
    const retryAfterSec = parseRetryAfterSec(res, data, now());
    remoteState.rateLimitedUntilMs = now() + retryAfterSec * 1000;
    return retryAfterSec;
  }

  function clearRateLimit() {
    remoteState.rateLimitedUntilMs = 0;
  }

  function clearRemoteRecoveryTimer() {
    if (remoteRecoveryTimer) {
      clearTimeout(remoteRecoveryTimer);
      remoteRecoveryTimer = null;
    }
  }
  if (healthSignal) {
    if (healthSignal.aborted) clearRemoteRecoveryTimer();
    else healthSignal.addEventListener('abort', clearRemoteRecoveryTimer, { once: true });
  }

  function scheduleRemoteHealthRecovery() {
    if (!autoRecoverRemoteHealth || healthSignal?.aborted || remoteRecoveryTimer || inFlightRemoteProbe) return;
    if (remoteState.reachable !== false) return;
    const enabled = Boolean(isTeciApiEnabled && isTeciApiEnabled());
    if (!enabled) return;
    const rawUrl = String((getApiUrl ? getApiUrl() : '') || '').trim();
    if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) return;
    const baseUrl = normalizeTeciBaseUrl(rawUrl);
    if (isRemoteProbingDisabledFor(baseUrl)) return;
    const minBackoff = Math.max(50, Number(remoteHealthRetryBackoffMs) || 15_000);
    const step = Math.min(3, Math.max(0, (remoteState.consecutiveFailures || 1) - 1));
    const delayMs = Math.min(120_000, minBackoff * (2 ** step));
    remoteRecoveryTimer = setTimeout(() => {
      remoteRecoveryTimer = null;
      if (healthSignal?.aborted || remoteState.reachable !== false) return;
      if (!(isTeciApiEnabled && isTeciApiEnabled())) return;
      if (getRateLimitRemainingSec() > 0) {
        scheduleRemoteHealthRecovery();
        return;
      }
      void probeRemoteHealth({ retries: 0 }).catch(() => {});
    }, delayMs);
    remoteRecoveryTimer.unref?.();
  }

  function setRemoteHealth({ reachable, latencyMs = null, backendStatus = null, backendMode = null, liveBackendAvailable = null } = {}) {
    if (typeof reachable === 'boolean' || reachable === null) {
      remoteState.reachable = reachable;
    }
    remoteState.checkedAt = nowIso();
    remoteState.lastAttemptMs = now();
    if (reachable === true) {
      remoteState.consecutiveFailures = 0;
      remoteState.consecutiveRequestTimeouts = 0;
      clearRemoteRecoveryTimer();
    } else if (reachable === false) {
      remoteState.consecutiveFailures = Math.min(10, (remoteState.consecutiveFailures || 0) + 1);
    }
    if (typeof latencyMs === 'number' && Number.isFinite(latencyMs)) {
      remoteState.lastLatencyMs = Math.max(0, Math.round(latencyMs));
    }
    if (backendStatus !== null && backendStatus !== undefined) {
      remoteState.backendStatus = backendStatus;
    }
    if (typeof backendMode === 'string') {
      remoteState.backendMode = backendMode;
    }
    if (typeof liveBackendAvailable === 'boolean') {
      remoteState.liveBackendAvailable = liveBackendAvailable;
    }
    if (typeof onRemoteHealth === 'function') {
      try {
        onRemoteHealth({
          reachable: remoteState.reachable,
          checkedAt: remoteState.checkedAt,
          lastLatencyMs: remoteState.lastLatencyMs,
          backendStatus: remoteState.backendStatus,
        });
      } catch { /* never break API calls on health listener error */ }
    }
    if (reachable === false) {
      scheduleRemoteHealthRecovery();
    }
  }

  function currentRemoteReachable() {
    if (typeof remoteState.reachable === 'boolean') return remoteState.reachable;
    if (typeof isTeciApiReachable === 'function') {
      const ext = isTeciApiReachable();
      if (typeof ext === 'boolean') return ext;
    }
    return remoteState.reachable;
  }

  function sleepAbortable(ms) {
    return new Promise((resolve) => {
      if (healthSignal?.aborted || ms <= 0) return resolve();
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(t);
        healthSignal?.removeEventListener('abort', finish);
        resolve();
      };
      const t = setTimeout(finish, ms);
      t.unref?.();
      healthSignal?.addEventListener('abort', finish, { once: true });
    });
  }

  async function probeRemoteHealth({ urlOverride = '', timeoutMs = 6000, retries = 1 } = {}) {
    const enabled = Boolean(isTeciApiEnabled && isTeciApiEnabled());
    const rawUrl = String(urlOverride || (getApiUrl ? getApiUrl() : '') || '').trim();
    if (!enabled && !urlOverride) {
      return { probed: false, enabled: false, reachable: false, reason: 'disabled' };
    }
    if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) {
      return { probed: false, enabled, reachable: false, reason: 'invalid_url' };
    }
    const baseUrl = normalizeTeciBaseUrl(rawUrl);
    if (isRemoteProbingDisabledFor(baseUrl)) {
      return { probed: false, enabled, reachable: false, reason: 'remote_probes_disabled', url: `${baseUrl}/health` };
    }
    if (!urlOverride && inFlightRemoteProbe) {
      return inFlightRemoteProbe;
    }
    const healthUrl = `${baseUrl}/health`;
    const maxRetries = Math.max(0, Math.min(2, Number.isFinite(Number(retries)) ? Math.floor(Number(retries)) : 1));
    const allowTransientRetry = maxRetries > 0 && timeoutMs >= 500;

    const runProbe = async () => {
      let lastFailure = null;
      for (let attempt = 0; attempt <= (allowTransientRetry ? maxRetries : 0); attempt += 1) {
        if (attempt > 0) {
          await sleepAbortable(250);
          if (healthSignal?.aborted) break;
        }
        const attemptTimeoutMs = attempt > 0 ? Math.max(timeoutMs, 6000) : timeoutMs;
        const started = now();
        const ctrl = new AbortController();
        const abort = () => ctrl.abort();
        if (healthSignal?.aborted) abort();
        else healthSignal?.addEventListener('abort', abort, { once: true });
        const timer = setTimeout(() => ctrl.abort(), attemptTimeoutMs);
        try {
          const res = await fetch(healthUrl, { method: 'GET', signal: ctrl.signal });
          const latencyMs = Math.max(0, now() - started);
          const parsed = await readJsonBodySafe(res, ctrl.signal);
          const data = parsed.data || {};
          const ok = Boolean(res.ok && parsed.ok && data?.ok !== false);
          setRemoteHealth({
            reachable: ok,
            latencyMs,
            backendStatus: res.status,
            backendMode: typeof data?.backend_mode === 'string' ? data.backend_mode : null,
            liveBackendAvailable: typeof data?.live_backend_available === 'boolean' ? data.live_backend_available : null,
          });
          return {
            probed: true,
            enabled,
            reachable: ok,
            status: res.status,
            httpStatus: res.status,
            latencyMs,
            attempts: attempt + 1,
            url: healthUrl,
            backendMode: remoteState.backendMode,
            liveBackendAvailable: remoteState.liveBackendAvailable,
            apiStatus: getApiStatus(),
          };
        } catch (err) {
          const latencyMs = Math.max(0, now() - started);
          const reason = (err?.name === 'AbortError' || ctrl.signal.aborted) ? 'timeout' : 'network_error';
          lastFailure = { latencyMs, reason, attempts: attempt + 1 };
          if (healthSignal?.aborted) break;
        } finally {
          clearTimeout(timer);
          healthSignal?.removeEventListener('abort', abort);
        }
      }
      const latencyMs = lastFailure?.latencyMs ?? 0;
      const reason = lastFailure?.reason ?? 'timeout';
      setRemoteHealth({ reachable: false, latencyMs, backendStatus: reason });
      return {
        probed: true,
        enabled,
        reachable: false,
        status: 0,
        httpStatus: 0,
        latencyMs,
        attempts: lastFailure?.attempts ?? 1,
        reason,
        url: healthUrl,
        apiStatus: getApiStatus(),
      };
    };

    const promise = runProbe();
    if (!urlOverride) {
      inFlightRemoteProbe = promise;
      promise.finally(() => {
        if (inFlightRemoteProbe === promise) inFlightRemoteProbe = null;
        if (remoteState.reachable === false) scheduleRemoteHealthRecovery();
      });
    }
    return promise;
  }

  function maybeRefreshRemoteHealthInBackground({ forceAfterBackoff = false } = {}) {
    if (healthSignal?.aborted || inFlightRemoteProbe) return false;
    const enabled = Boolean(isTeciApiEnabled && isTeciApiEnabled());
    if (!enabled) return false;
    const rawUrl = String((getApiUrl ? getApiUrl() : '') || '').trim();
    if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) return false;
    const baseUrl = normalizeTeciBaseUrl(rawUrl);
    if (isRemoteProbingDisabledFor(baseUrl)) return false;
    if (getRateLimitRemainingSec() > 0) return false;

    const currentMs = now();
    const minBackoff = Math.max(1000, Number(remoteHealthRetryBackoffMs) || 15_000);
    const refreshInterval = Math.max(5000, Number(remoteHealthRefreshIntervalMs) || 300_000);
    if (forceAfterBackoff) {
      if (currentMs - remoteState.lastAttemptMs < minBackoff) return false;
    } else if (remoteState.reachable === false) {
      const step = Math.min(3, Math.max(0, (remoteState.consecutiveFailures || 1) - 1));
      const waitMs = Math.min(120_000, minBackoff * (2 ** step));
      if (currentMs - remoteState.lastAttemptMs < waitMs) return false;
    } else if (remoteState.reachable === true) {
      if (currentMs - remoteState.lastAttemptMs < refreshInterval) return false;
    } else {
      const refMs = remoteState.lastAttemptMs || createdAtMs;
      if (currentMs - refMs < minBackoff) return false;
    }

    void probeRemoteHealth({ retries: 0 }).catch(() => {});
    return true;
  }

  async function probeLocalHealth({ timeoutMs = 900 } = {}) {
    telemetry.probedAt = nowIso();
    telemetry.hostLoad1m = Number(os.loadavg()[0].toFixed(2));
    telemetry.hostRamUsedGiB = Number(((os.totalmem() - os.freemem()) / (1024 ** 3)).toFixed(1));

    if (!resolvedLocalLlmUrl || !/^https?:\/\//i.test(resolvedLocalLlmUrl)) {
      telemetry.localLlmReachable = false;
      maybeRefreshRemoteHealthInBackground();
      return {
        reachable: false,
        apiStatus: getApiStatus(),
        telemetry,
      };
    }

    const ctrl = new AbortController();
    const abort = () => ctrl.abort();
    if (healthSignal?.aborted) abort();
    else healthSignal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`${resolvedLocalLlmUrl}/health`, {
        method: 'GET',
        signal: ctrl.signal,
      });
      if (res.ok) {
        const h = await res.json().catch(() => ({}));
        ctrl.signal.throwIfAborted();
        const gpu = h && typeof h.gpu === 'object' && h.gpu ? h.gpu : {};
        telemetry.localLlmReachable = true;

        const seats = h.n_seats ?? h.max_nodes;
        if (typeof seats === 'number') telemetry.localLlmSeats = Math.round(seats);

        const vramUsed = gpu.vram_used_mib ?? h.vram_used_mib ?? h.gpu_vram_used_mib;
        if (typeof vramUsed === 'number') telemetry.localLlmVramUsedMiB = Math.round(vramUsed);

        const vramCap = gpu.vram_hard_cap_mib ?? gpu.vram_cap_mib ?? h.vram_cap_mib;
        if (typeof vramCap === 'number') telemetry.localLlmVramCapMiB = Math.round(vramCap);

        const tempC = gpu.gpu_temp_c ?? h.gpu_temp_c;
        if (typeof tempC === 'number') telemetry.localLlmTempC = Math.round(tempC);

        const duty = gpu.gpu_util_latest_pct ?? gpu.gpu_util_rolling_10s_pct ?? h.gpu_util_pct;
        if (typeof duty === 'number') telemetry.localLlmDutyPct = Math.round(duty);

        telemetry.localLlmModel = 'TECI Local Engine';
      } else {
        await res.body?.cancel();
        telemetry.localLlmReachable = false;
      }
    } catch {
      telemetry.localLlmReachable = false;
    } finally {
      clearTimeout(timer);
      healthSignal?.removeEventListener('abort', abort);
    }

    // Non-blocking bounded self-heal: if remote TECI API health previously timed out or went
    // stale while opted in, periodically re-verify /health with exponential backoff (15s..120s).
    maybeRefreshRemoteHealthInBackground();

    return {
      reachable: telemetry.localLlmReachable,
      apiStatus: getApiStatus(),
      telemetry,
    };
  }

  function getApiStatus() {
    const enabled = Boolean(isTeciApiEnabled && isTeciApiEnabled());
    const rawKey = getApiKey ? String(getApiKey() || '').trim() : '';
    const hasKey = Boolean(rawKey);
    const baseUrl = normalizeTeciBaseUrl(getApiUrl ? getApiUrl() : DEFAULT_TECI_API_URL);
    const keyRequired = requiresTeciApiKey(baseUrl);
    const authErr = getActiveAuthError(rawKey);
    const mode = getOffloadMode ? getOffloadMode() : 'auto';
    const remoteReachable = currentRemoteReachable();

    if (mode === 'frontier-only' || mode === 'local-only') {
      if (mode === 'local-only' && telemetry.localLlmReachable) return 'local-gpu';
      return 'offline-fallback';
    }
    if (mode === 'teci-local') {
      if (telemetry.localLlmReachable) return 'local-gpu';
      if (enabled && keyRequired && !hasKey) return 'key-required';
      if (enabled && authErr) return authErr;
      if (enabled && remoteReachable === true) return 'free-tier';
      return hasKey ? 'free-tier' : 'offline-fallback';
    }
    if (enabled) {
      if (keyRequired && !hasKey) return 'key-required';
      if (authErr) return authErr;
      if (remoteReachable === true) return 'free-tier';
      if (remoteReachable === null) return hasKey ? 'free-tier' : 'hosted-preview';
      if (telemetry.localLlmReachable) return 'local-gpu';
      return 'offline-fallback';
    }
    if (hasKey) return authErr || 'free-tier';
    if (telemetry.localLlmReachable) return 'local-gpu';
    return 'offline-fallback';
  }

  function getStatusDetail() {
    const status = getApiStatus();
    const enabled = Boolean(isTeciApiEnabled && isTeciApiEnabled());
    const rawKey = getApiKey ? String(getApiKey() || '').trim() : '';
    const hasKey = Boolean(rawKey);
    const baseUrl = normalizeTeciBaseUrl(getApiUrl ? getApiUrl() : DEFAULT_TECI_API_URL);
    const keyRequired = requiresTeciApiKey(baseUrl);
    const authErr = getActiveAuthError(rawKey);
    const remoteReachable = currentRemoteReachable();
    const rateLimitedUntil = getRateLimitedUntilIso();
    return {
      status,
      apiUrl: baseUrl,
      localUrl: resolvedLocalLlmUrl,
      localReachable: telemetry.localLlmReachable,
      teciApiEnabled: enabled,
      teciApiReachable: enabled ? remoteReachable : null,
      teciApiBackendMode: remoteState.backendMode,
      rateLimitedUntil,
      hasApiKey: hasKey,
      apiKeyRequired: keyRequired,
      keylessPreview: !keyRequired,
      authError: (enabled && keyRequired && !hasKey) ? 'key-required' : authErr,
      signupUrl: remoteState.authSignupUrl || TECI_API_SIGNUP_URL,
      freeTierNote: keyRequired
        ? `Free ToolsEnabled account API key required (${TECI_API_SIGNUP_URL} · free to generate, unlimited during preview)`
        : 'Custom/local TECI endpoint',
      probedAt: telemetry.probedAt,
    };
  }

  const AUTO_ESCALATE_STEP = 0.03;
  const AUTO_ESCALATE_MAX = 0.24;
  const AUTO_ESCALATE_RELAX = 0.02;
  const AUTO_ESCALATE_DECAY_STEP = 0.01;
  const AUTO_ESCALATE_DECAY_INTERVAL_MS = 5 * 60 * 1000;

  function decayAutoEscalateBias(layer, nowMs = now()) {
    if (!layer || typeof layer !== 'object') return 0;
    const raw = Number(layer.autoEscalateBias);
    if (!Number.isFinite(raw) || raw <= 0) {
      layer.autoEscalateBias = 0;
      return 0;
    }
    let next = Math.min(AUTO_ESCALATE_MAX, raw);
    const lastMs = layer.lastEscalatedAt ? Date.parse(layer.lastEscalatedAt) : NaN;
    if (Number.isFinite(lastMs) && nowMs > lastMs) {
      const steps = Math.floor((nowMs - lastMs) / AUTO_ESCALATE_DECAY_INTERVAL_MS);
      if (steps > 0) {
        next = Math.max(0, Number((next - steps * AUTO_ESCALATE_DECAY_STEP).toFixed(3)));
        layer.lastEscalatedAt = next > 0 ? new Date(lastMs + steps * AUTO_ESCALATE_DECAY_INTERVAL_MS).toISOString() : null;
      }
    }
    layer.autoEscalateBias = Number(next.toFixed(3));
    return layer.autoEscalateBias;
  }

  /**
   * 100% local auto-t(x) feedback when TECI returns escalate_frontier:
   * raises TECI wake threshold slightly (+0.03, capped +0.24) so auto activates TECI
   * slightly less during hard-task streaks. Never sends telemetry off-machine.
   */
  function recordTeciEscalation(layer, { nowMs = now() } = {}) {
    if (!layer || typeof layer !== 'object') return { applied: false, autoEscalateBias: 0 };
    if (layer.preset !== 'auto' || layer.manualOverrideEnabled) {
      return { applied: false, autoEscalateBias: Number(layer.autoEscalateBias) || 0 };
    }
    const cur = decayAutoEscalateBias(layer, nowMs);
    const next = Number(Math.min(AUTO_ESCALATE_MAX, cur + AUTO_ESCALATE_STEP).toFixed(3));
    layer.autoEscalateBias = next;
    layer.lastEscalatedAt = new Date(nowMs).toISOString();
    layer.autoEscalationCount = (Number(layer.autoEscalationCount) || 0) + 1;
    return { applied: true, autoEscalateBias: next };
  }

  /**
   * Gently relaxes local auto escalation drift (-0.02, floor 0) after a verified TECI offload hit.
   */
  function recordTeciVerifiedSuccess(layer, { nowMs = now() } = {}) {
    if (!layer || typeof layer !== 'object') return { applied: false, autoEscalateBias: 0 };
    const cur = decayAutoEscalateBias(layer, nowMs);
    if (cur <= 0) return { applied: false, autoEscalateBias: 0 };
    const next = Number(Math.max(0, cur - AUTO_ESCALATE_RELAX).toFixed(3));
    layer.autoEscalateBias = next;
    if (next <= 0) layer.lastEscalatedAt = null;
    return { applied: true, autoEscalateBias: next };
  }

  /**
   * Graduated local auto-mode TECI activation tier driven by local t(x) + d_escalate:
   *   - 'full'        : normal auto offload + pre-turn assist
   *   - 'strict-only' : skip speculative/optional pre-turn assist; keep high-signal self-contained/structured ops
   *   - 'paused'      : pause automatic auto-mode TECI probes until idle decay or explicit preset change
   */
  function getAutoTeciThrottleTier(layer, { nowMs = now() } = {}) {
    if (!layer || typeof layer !== 'object') return 'full';
    if (layer.preset === 'off' || layer.preset === 'frontier') return 'paused';
    if (layer.preset !== 'auto') return 'full';
    const drift = decayAutoEscalateBias(layer, nowMs);
    const teciUnit = Array.isArray(layer.units)
      ? layer.units.find((u) => (u.kind === 'teci-api' || u.kind === 'teci') && u.id !== 'act-teci-gate' && u.id !== 'act-fx-gate')
      : null;
    if ((teciUnit && teciUnit.state === 'SLEEP') || drift >= 0.18) return 'paused';
    if (drift > 0.06) return 'strict-only';
    return 'full';
  }

  /**
   * Public t(x) preset & risk hook with a simple client-side local fallback.
   * All quota, preset, risk, and escalation-drift calculations run 100% locally with zero phone-home.
   */
  function evaluateActivationLayer(layer, { effort = 'high', providers = {}, nowMs = now() } = {}) {
    if (!layer || !Array.isArray(layer.units)) return layer;

    const rawPreset = String(layer.preset || 'auto').trim().toLowerCase();
    const preset = (rawPreset === 'off' || rawPreset === 'disabled' || rawPreset === 'none')
      ? 'off'
      : (['saver', 'auto', 'frontier'].includes(rawPreset) ? rawPreset : 'auto');
    layer.preset = preset;
    layer.enabled = preset !== 'off';
    const isHighRisk = layer.riskContext === 'high-stakes';
    const autoDrift = preset === 'auto' ? decayAutoEscalateBias(layer, nowMs) : 0;
    if (preset === 'off') {
      layer.autoEscalateBias = 0;
      layer.lastEscalatedAt = null;
      for (const u of layer.units) {
        const tBase = typeof u.t_base === 'number' ? u.t_base : (u.t_wake ?? 0.6);
        u.t_base = tBase;
        u.d_gamma = 0;
        u.d_quota = 0;
        u.d_risk = 0;
        u.d_preset = 0;
        u.d_escalate = 0;
        u.t_computed = Number(tBase.toFixed(2));
        u.t_wake = Number(tBase.toFixed(2));
        u.t_sleep = Number(Math.max(0.02, u.t_wake - 0.08).toFixed(2));
        const isFrontierUnit = u.kind === 'frontier' || u.kind === 'local-cli';
        u.state = isFrontierUnit ? 'AWAKE' : 'SLEEP';
      }
      layer.apiStatus = getApiStatus();
      layer.apiEndpoint = normalizeTeciBaseUrl(getApiUrl());
      layer.source = 'disabled';
      layer.awakeCount = layer.units.filter((u) => u.state === 'AWAKE').length;
      layer.sleepCount = layer.units.length - layer.awakeCount;
      layer.totalSleepSavedK = layer.units.reduce((acc, u) => acc + (u.sleepSavedK || 0), 0);
      return layer;
    }

    const effortBias = {
      auto: 0,
      low: 0.1,
      medium: 0.05,
      high: -0.02,
      xhigh: -0.08,
      max: -0.14,
      ultra: -0.22,
      unlimited: -0.3,
    };
    const presetBiasFrontier = { saver: 0.14, auto: 0, frontier: -0.18 };
    const presetBiasTeci = { saver: -0.1, auto: 0, frontier: 0.18 };

    for (const u of layer.units) {
      const tBase = typeof u.t_base === 'number' ? u.t_base : (u.t_wake ?? 0.6);
      u.t_base = tBase;

      let dGamma = 0;
      let dQuota = 0;
      let dRisk = 0;
      let dPreset = 0;
      let dEscalate = 0;

      const isFrontierUnit = u.kind === 'frontier' || u.kind === 'local-cli';
      const isTeciUnit = (u.kind === 'teci' || u.kind === 'teci-api')
        && u.id !== 'act-teci-gate'
        && u.id !== 'act-fx-gate';

      if (isFrontierUnit) {
        dGamma = effortBias[effort] ?? 0;
        const prov = providers?.[u.provider];
        const q = prov?.quotaRemainingPct ?? 75;
        dQuota = q < 60 ? 0.08 : (q < 72 ? 0.03 : 0);
        dRisk = isHighRisk ? -0.45 : 0;
        dPreset = presetBiasFrontier[preset] ?? 0;
        dEscalate = autoDrift > 0 ? -Number(Math.min(0.12, autoDrift * 0.5).toFixed(3)) : 0;
      } else if (isTeciUnit) {
        dGamma = (effort === 'ultra' || effort === 'unlimited') ? 0.06 : (effort === 'low' ? -0.06 : 0);
        dRisk = isHighRisk ? 0.34 : 0;
        dPreset = presetBiasTeci[preset] ?? 0;
        dEscalate = autoDrift;
      }

      u.d_gamma = Number(dGamma.toFixed(2));
      u.d_quota = Number(dQuota.toFixed(2));
      u.d_risk = Number(dRisk.toFixed(2));
      u.d_preset = Number(dPreset.toFixed(2));
      u.d_escalate = Number(dEscalate.toFixed(2));

      const fallbackVal = Math.max(0.05, Math.min(0.96, tBase + dGamma + dQuota + dRisk + dPreset + dEscalate));
      const effective = (layer.manualOverrideEnabled && typeof u.manual_t === 'number')
        ? u.manual_t
        : fallbackVal;

      u.t_computed = Number(fallbackVal.toFixed(2));
      u.t_wake = Number(effective.toFixed(2));
      u.t_sleep = Number(Math.max(0.02, u.t_wake - 0.08).toFixed(2));

      if (isTeciUnit && preset === 'auto' && !layer.manualOverrideEnabled && autoDrift >= 0.18) {
        u.state = 'SLEEP';
      } else if (u.a_u > u.t_wake) {
        u.state = 'AWAKE';
      } else if (u.a_u < u.t_sleep) {
        u.state = 'SLEEP';
      }
    }

    layer.apiStatus = getApiStatus();
    layer.apiEndpoint = normalizeTeciBaseUrl(getApiUrl());
    layer.source = (layer.apiStatus === 'free-tier' || layer.apiStatus === 'hosted-preview')
      ? 'api-calibrated-hook'
      : 'local-fallback';
    layer.awakeCount = layer.units.filter((u) => u.state === 'AWAKE').length;
    layer.sleepCount = layer.units.length - layer.awakeCount;
    layer.totalSleepSavedK = layer.units.reduce((acc, u) => acc + (u.sleepSavedK || 0), 0);
    return layer;
  }

  /**
   * Call POST ${apiUrl}/place-worker (authenticates with Bearer TECI_API_KEY for hosted endpoints; loopback dev endpoints may omit auth).
   */
  async function placeWorker({
    model,
    contract,
    mode = 'auto',
    effort = TECI_DEFAULT_EFFORT,
    includePreview = false,
    maxTokens = 256,
    timeoutMs = 15000,
    signal,
  } = {}) {
    const baseUrl = normalizeTeciBaseUrl(getApiUrl ? getApiUrl() : DEFAULT_TECI_API_URL);
    if (mode === 'frontier-only' || mode === 'local-only') {
      return {
        ok: false,
        remoteCalled: false,
        fallback: true,
        escalateFrontier: false,
        offload: false,
        status: 0,
        httpStatus: 0,
        apiStatus: getApiStatus(),
        usage: normalizeUsage(null),
        reason: 'frontier_only',
      };
    }
    if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
      return {
        ok: false,
        remoteCalled: false,
        fallback: true,
        escalateFrontier: false,
        offload: false,
        status: 0,
        httpStatus: 0,
        apiStatus: getApiStatus(),
        usage: normalizeUsage(null),
        reason: 'invalid_url',
      };
    }
    if (isRemoteProbingDisabledFor(baseUrl)) {
      return {
        ok: false,
        remoteCalled: false,
        fallback: true,
        escalateFrontier: false,
        offload: false,
        status: 0,
        httpStatus: 0,
        apiStatus: getApiStatus(),
        usage: normalizeUsage(null),
        reason: 'remote_probes_disabled',
      };
    }

    const activeRetryAfterSec = getRateLimitRemainingSec();
    if (activeRetryAfterSec > 0) {
      return {
        ok: false,
        remoteCalled: false,
        fallback: true,
        escalateFrontier: false,
        offload: false,
        status: 429,
        httpStatus: 429,
        retryAfterSec: activeRetryAfterSec,
        rateLimitedUntil: getRateLimitedUntilIso(),
        apiStatus: getApiStatus(),
        usage: normalizeUsage(null),
        reason: 'rate_limited',
      };
    }

    const key = getApiKey ? String(getApiKey() || '').trim() : '';
    if (requiresTeciApiKey(baseUrl) && !key) {
      return {
        ok: false,
        remoteCalled: false,
        fallback: true,
        escalateFrontier: false,
        offload: false,
        status: 401,
        httpStatus: 401,
        apiStatus: 'key-required',
        usage: normalizeUsage(null),
        reason: 'api_key_required',
        signupUrl: TECI_API_SIGNUP_URL,
        errorMessage: `Free ToolsEnabled account API key required. Generate a free key at ${TECI_API_SIGNUP_URL} and save it in TELogins.`,
      };
    }
    const headers = { 'content-type': 'application/json' };
    if (key) {
      headers.authorization = `Bearer ${key}`;
    }

    const reqMode = ['auto', 'teci-api', 'frontier-only', 'READ', 'ACT'].includes(mode) ? mode : 'auto';
    const clampedMaxTokens = Math.min(65536, Math.max(1, Math.round(Number(maxTokens) || 4096)));
    const normalizedEffort = normalizeTeciEffort(effort, TECI_DEFAULT_EFFORT);
    const trimmedModel = typeof model === 'string' && model.trim() ? model.trim() : null;
    const payload = {
      schema: 'teci.place_worker.v1',
      ...(trimmedModel ? { model: trimmedModel } : {}),
      mode: reqMode,
      effort: normalizedEffort,
      reasoning_nodes: teciNodesForEffort(normalizedEffort),
      contract: contract && typeof contract === 'object' ? contract : { objective: String(contract || '') },
      include_preview_completion: Boolean(includePreview),
      max_tokens: clampedMaxTokens,
    };

    const started = now();
    const ctrl = new AbortController();
    const cancel = () => ctrl.abort();
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const encodedBody = JSON.stringify(payload);
      const res = await fetch(`${baseUrl}/place-worker`, {
        method: 'POST',
        headers,
        body: encodedBody,
        signal: ctrl.signal,
      });
      const latencyMs = Math.max(0, now() - started);
      remoteState.consecutiveRequestTimeouts = 0;
      const parsed = await readJsonBodySafe(res, ctrl.signal);
      const data = parsed.data;

      if (res.status === 429) {
        const retryAfterSec = recordRateLimit(res, data);
        setRemoteHealth({ reachable: true, latencyMs, backendStatus: 429 });
        return {
          ok: false,
          remoteCalled: true,
          fallback: true,
          escalateFrontier: false,
          offload: false,
          status: 429,
          httpStatus: 429,
          retryAfterSec,
          rateLimitedUntil: getRateLimitedUntilIso(),
          latencyMs,
          apiStatus: getApiStatus(),
          usage: normalizeUsage(null),
          placement: data,
          reason: 'rate_limited',
        };
      }

      if (res.status === 401 || res.status === 403) {
        const auth = recordAuthFailure(res.status, data, key);
        setRemoteHealth({ reachable: true, latencyMs, backendStatus: res.status });
        return {
          ok: false,
          remoteCalled: true,
          fallback: true,
          escalateFrontier: false,
          offload: false,
          status: res.status,
          httpStatus: res.status,
          latencyMs,
          apiStatus: auth.authState,
          usage: normalizeUsage(null),
          placement: data,
          reason: auth.reason,
          signupUrl: auth.signupUrl,
          errorMessage: auth.errorMessage,
        };
      }

      if (!res.ok) {
        if (res.status >= 500) {
          setRemoteHealth({ reachable: false, latencyMs, backendStatus: res.status });
        }
        return {
          ok: false,
          remoteCalled: true,
          fallback: true,
          escalateFrontier: res.status === 422 && Boolean(data?.escalate_frontier || data?.fail_closed),
          offload: false,
          status: res.status,
          httpStatus: res.status,
          latencyMs,
          apiStatus: getApiStatus(),
          usage: normalizeUsage(null),
          placement: data,
          reason: classifyHttpErrorReason(res.status, data),
        };
      }

      if (!parsed.ok || !data) {
        return {
          ok: false,
          remoteCalled: true,
          fallback: true,
          escalateFrontier: false,
          offload: false,
          status: res.status,
          httpStatus: res.status,
          latencyMs,
          apiStatus: getApiStatus(),
          usage: normalizeUsage(null),
          placement: null,
          reason: 'invalid_json',
        };
      }

      clearRateLimit();
      clearAuthFailure();
      setRemoteHealth({
        reachable: true,
        latencyMs,
        backendStatus: res.status,
        backendMode: typeof data.backend_mode === 'string' ? data.backend_mode : null,
      });

      const checkedAnswer = includePreview && data.ok !== false && data.fallback !== true && data.offload !== false
        && !data.fail_closed && data.decision !== 'escalate_frontier'
        ? checkHostedAnswer(payload.contract.objective, data.preview_output) : null;
      const isFallback = data.fallback === true || data.ok === false || Boolean(checkedAnswer?.reason);
      const escalateFrontier = Boolean(data.fail_closed === true || data.decision === 'escalate_frontier');
      const offloaded = Boolean(!isFallback && !escalateFrontier && data.offload !== false);
      const usage = normalizeUsage(isFallback ? null : data.usage);

      return {
        ok: Boolean(data.ok !== false && !isFallback),
        remoteCalled: true,
        fallback: isFallback,
        escalateFrontier,
        offload: offloaded,
        status: res.status,
        httpStatus: res.status,
        latencyMs,
        apiStatus: 'free-tier',
        model: data.model || 'teci-1',
        decision: data.decision || null,
        taskClass: data.task_class || null,
        output: isFallback ? null : (checkedAnswer?.output ?? data.preview_output ?? null),
        usage,
        placement: data,
        reason: isFallback
          ? (checkedAnswer?.reason || data.fallback_reason || data.error?.code || 'backend_fallback')
          : (escalateFrontier ? (data.fail_closed_reason || 'escalate_frontier') : null),
      };
    } catch (err) {
      const latencyMs = Math.max(0, now() - started);
      const reason = signal?.aborted ? 'cancelled' :
        ((err?.name === 'AbortError' || ctrl.signal.aborted) ? 'timeout' : 'network_error');
      let softShortTimeout = false;
      if (!signal?.aborted) {
        if (reason === 'timeout') {
          remoteState.consecutiveRequestTimeouts = (remoteState.consecutiveRequestTimeouts || 0) + 1;
          softShortTimeout = Boolean(remoteState.reachable === true && remoteState.consecutiveRequestTimeouts < 2 && timeoutMs < 15000);
        }
        if (softShortTimeout) {
          maybeRefreshRemoteHealthInBackground({ forceAfterBackoff: true });
        } else {
          setRemoteHealth({ reachable: false, latencyMs, backendStatus: reason });
        }
      }
      return {
        ok: false,
        remoteCalled: true,
        fallback: true,
        escalateFrontier: false,
        offload: false,
        status: 0,
        httpStatus: 0,
        latencyMs,
        apiStatus: (signal?.aborted || softShortTimeout) ? getApiStatus() : 'offline-fallback',
        usage: normalizeUsage(null),
        reason,
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
  }

  /**
   * Call POST ${apiUrl}/complete (authenticates with Bearer TECI_API_KEY for hosted endpoints; loopback dev endpoints may omit auth).
   */
  async function complete({
    model,
    messages,
    prompt,
    maxTokens = 4096,
    effort = TECI_DEFAULT_EFFORT,
    mode = 'READ',
    timeoutMs = 90000,
  } = {}) {
    const baseUrl = normalizeTeciBaseUrl(getApiUrl ? getApiUrl() : DEFAULT_TECI_API_URL);
    if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
      return {
        ok: false,
        remoteCalled: false,
        fallback: true,
        escalateFrontier: false,
        status: 0,
        httpStatus: 0,
        apiStatus: getApiStatus(),
        output: '',
        usage: normalizeUsage(null),
        reason: 'invalid_url',
      };
    }
    if (isRemoteProbingDisabledFor(baseUrl)) {
      return {
        ok: false,
        remoteCalled: false,
        fallback: true,
        escalateFrontier: false,
        status: 0,
        httpStatus: 0,
        apiStatus: getApiStatus(),
        output: '',
        usage: normalizeUsage(null),
        reason: 'remote_probes_disabled',
      };
    }

    const activeRetryAfterSec = getRateLimitRemainingSec();
    if (activeRetryAfterSec > 0) {
      return {
        ok: false,
        remoteCalled: false,
        fallback: true,
        escalateFrontier: false,
        status: 429,
        httpStatus: 429,
        retryAfterSec: activeRetryAfterSec,
        rateLimitedUntil: getRateLimitedUntilIso(),
        apiStatus: getApiStatus(),
        output: '',
        usage: normalizeUsage(null),
        errorMessage: `TECI API rate-limited; retry in ${activeRetryAfterSec}s.`,
        reason: 'rate_limited',
      };
    }

    const key = getApiKey ? String(getApiKey() || '').trim() : '';
    if (requiresTeciApiKey(baseUrl) && !key) {
      return {
        ok: false,
        remoteCalled: false,
        fallback: true,
        escalateFrontier: false,
        status: 401,
        httpStatus: 401,
        apiStatus: 'key-required',
        output: '',
        usage: normalizeUsage(null),
        signupUrl: TECI_API_SIGNUP_URL,
        errorMessage: `Free ToolsEnabled account API key required. Generate a free key at ${TECI_API_SIGNUP_URL} and save it in TELogins.`,
        reason: 'api_key_required',
      };
    }
    const headers = { 'content-type': 'application/json' };
    if (key) {
      headers.authorization = `Bearer ${key}`;
    }

    const clampedMaxTokens = Math.min(65536, Math.max(1, Math.round(Number(maxTokens) || 4096)));
    const normalizedEffort = normalizeTeciEffort(effort, TECI_DEFAULT_EFFORT);
    const trimmedModel = typeof model === 'string' && model.trim() ? model.trim() : null;
    const body = {
      ...(trimmedModel ? { model: trimmedModel } : {}),
      max_tokens: clampedMaxTokens,
      effort: normalizedEffort,
      reasoning_nodes: teciNodesForEffort(normalizedEffort),
      mode: String(mode || '').toUpperCase() === 'ACT' ? 'ACT' : 'READ',
    };
    if (Array.isArray(messages) && messages.length > 0) {
      body.messages = messages;
    } else {
      body.prompt = String(prompt || '').trim();
    }

    const started = now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const encodedBody = JSON.stringify(body);
      const res = await fetch(`${baseUrl}/complete`, {
        method: 'POST',
        headers,
        body: encodedBody,
        signal: ctrl.signal,
      });
      const latencyMs = Math.max(0, now() - started);
      remoteState.consecutiveRequestTimeouts = 0;
      const parsed = await readJsonBodySafe(res, ctrl.signal);
      const data = parsed.data;

      if (res.status === 429) {
        const retryAfterSec = recordRateLimit(res, data);
        setRemoteHealth({ reachable: true, latencyMs, backendStatus: 429 });
        return {
          ok: false,
          remoteCalled: true,
          fallback: true,
          escalateFrontier: false,
          status: 429,
          httpStatus: 429,
          retryAfterSec,
          rateLimitedUntil: getRateLimitedUntilIso(),
          latencyMs,
          apiStatus: getApiStatus(),
          output: '',
          usage: normalizeUsage(null),
          errorMessage: data?.error?.message || `TECI API rate-limited; retry in ${retryAfterSec}s.`,
          reason: 'rate_limited',
          raw: data,
        };
      }

      if (res.status === 422 && (data?.escalate_frontier || data?.fail_closed)) {
        setRemoteHealth({ reachable: true, latencyMs, backendStatus: res.status });
        return {
          ok: false,
          remoteCalled: true,
          fallback: true,
          escalateFrontier: true,
          status: res.status,
          httpStatus: res.status,
          latencyMs,
          apiStatus: 'free-tier',
          output: '',
          markers: Array.isArray(data.markers) ? data.markers : [],
          usage: normalizeUsage(null),
          errorMessage: data?.error?.message || 'High-stakes request escalated to local frontier CLI.',
          reason: data?.error?.code || 'escalate_frontier',
          raw: data,
        };
      }

      if (res.status === 401 || res.status === 403) {
        const auth = recordAuthFailure(res.status, data, key);
        setRemoteHealth({ reachable: true, latencyMs, backendStatus: res.status });
        return {
          ok: false,
          remoteCalled: true,
          fallback: true,
          escalateFrontier: false,
          status: res.status,
          httpStatus: res.status,
          latencyMs,
          apiStatus: auth.authState,
          output: '',
          usage: normalizeUsage(null),
          signupUrl: auth.signupUrl,
          errorMessage: auth.errorMessage,
          reason: auth.reason,
          raw: data,
        };
      }

      if (!res.ok) {
        if (res.status >= 500) {
          setRemoteHealth({ reachable: false, latencyMs, backendStatus: res.status });
        }
        return {
          ok: false,
          remoteCalled: true,
          fallback: true,
          escalateFrontier: false,
          status: res.status,
          httpStatus: res.status,
          latencyMs,
          apiStatus: getApiStatus(),
          output: '',
          usage: normalizeUsage(null),
          errorMessage: data?.error?.message || `TECI API returned HTTP ${res.status}`,
          reason: classifyHttpErrorReason(res.status, data),
          raw: data,
        };
      }

      if (!parsed.ok || !data) {
        return {
          ok: false,
          remoteCalled: true,
          fallback: true,
          escalateFrontier: false,
          status: res.status,
          httpStatus: res.status,
          latencyMs,
          apiStatus: getApiStatus(),
          output: '',
          usage: normalizeUsage(null),
          errorMessage: 'TECI API returned malformed JSON.',
          reason: 'invalid_json',
          raw: null,
        };
      }

      if (data.ok === false || data.fallback === true) {
        return {
          ok: false,
          remoteCalled: true,
          fallback: true,
          escalateFrontier: false,
          status: res.status,
          httpStatus: res.status,
          latencyMs,
          apiStatus: getApiStatus(),
          output: '',
          usage: normalizeUsage(null),
          errorMessage: data?.error?.message || `TECI API returned HTTP ${res.status}`,
          reason: data?.error?.code || data?.fallback_reason || 'backend_fallback',
          raw: data,
        };
      }

      clearRateLimit();
      setRemoteHealth({
        reachable: true,
        latencyMs,
        backendStatus: res.status,
        backendMode: typeof data.backend_mode === 'string' ? data.backend_mode : null,
      });

      return {
        ok: true,
        remoteCalled: true,
        fallback: false,
        escalateFrontier: false,
        status: res.status,
        httpStatus: res.status,
        latencyMs,
        apiStatus: 'free-tier',
        model: data.model || 'teci-1',
        output: typeof data.output === 'string' ? data.output : '',
        finishReason: data.finish_reason || 'stop',
        requestId: data.request_id || null,
        usage: normalizeUsage(data.usage),
        raw: data,
      };
    } catch (err) {
      const latencyMs = Math.max(0, now() - started);
      const reason = (err?.name === 'AbortError' || ctrl.signal.aborted) ? 'timeout' : 'network_error';
      let softShortTimeout = false;
      if (reason === 'timeout') {
        remoteState.consecutiveRequestTimeouts = (remoteState.consecutiveRequestTimeouts || 0) + 1;
        softShortTimeout = Boolean(remoteState.reachable === true && remoteState.consecutiveRequestTimeouts < 2 && timeoutMs < 15000);
      }
      if (softShortTimeout) {
        maybeRefreshRemoteHealthInBackground({ forceAfterBackoff: true });
      } else {
        setRemoteHealth({ reachable: false, latencyMs, backendStatus: reason });
      }
      return {
        ok: false,
        remoteCalled: true,
        fallback: true,
        escalateFrontier: false,
        status: 0,
        httpStatus: 0,
        latencyMs,
        apiStatus: softShortTimeout ? getApiStatus() : 'offline-fallback',
        output: '',
        usage: normalizeUsage(null),
        errorMessage: `TECI API ${reason}`,
        reason,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Backwards-compatible placement hook (`teci.place_worker.v1`).
   */
  async function requestPlacement({ model, contract, prompt, mode = 'auto', effort = TECI_DEFAULT_EFFORT, includePreview = false, maxTokens = 256, timeoutMs = 15000, signal } = {}) {
    const enabled = Boolean(isTeciApiEnabled && isTeciApiEnabled()) || process.env.TECI_API_LIVE === '1';
    if (!enabled || mode === 'frontier-only' || mode === 'local-only') {
      return {
        ok: false,
        remoteCalled: false,
        fallback: true,
        status: 0,
        httpStatus: 0,
        apiStatus: getApiStatus(),
        usage: normalizeUsage(null),
        reason: (mode === 'frontier-only' || mode === 'local-only') ? 'frontier_only' : 'teci_api_disabled',
      };
    }
    const baseContract = contract && typeof contract === 'object' ? contract : {};
    const fullObjective = String(prompt || baseContract.objective || baseContract.title || '').trim();
    const mergedContract = {
      ...baseContract,
      title: String(baseContract.title || fullObjective).slice(0, 120),
      objective: fullObjective,
    };
    return placeWorker({ model, contract: mergedContract, mode, effort, includePreview, maxTokens, timeoutMs, signal });
  }

  async function requestTeciApi(opts = {}) {
    const res = await requestPlacement({
      ...opts,
      includePreview: opts.includePreview !== false,
    });
    const text = typeof res.output === 'string' ? res.output : (typeof res.text === 'string' ? res.text : null);
    return {
      ...res,
      text,
      output: text,
      ok: Boolean(res.ok && res.remoteCalled && !res.fallback),
    };
  }

  return {
    telemetry,
    remoteState,
    localLlmUrl: resolvedLocalLlmUrl,
    getApiUrl,
    getApiStatus,
    getStatusDetail,
    setRemoteHealth,
    probeRemoteHealth,
    probeLocalHealth,
    evaluateActivationLayer,
    recordTeciEscalation,
    recordTeciVerifiedSuccess,
    getAutoTeciThrottleTier,
    placeWorker,
    complete,
    requestPlacement,
    requestTeciApi,
  };
}
