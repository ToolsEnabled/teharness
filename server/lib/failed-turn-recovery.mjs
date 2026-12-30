/**
 * failed-turn-recovery.mjs — Guard 2 (hub-level automatic retry on transient turn failures)
 * and Guard 3 (Doctor detection & bounded recovery eligibility for unrecovered failed leads).
 *
 * Pure, generic logic with zero personal paths or host-specific assumptions.
 */
import { randomUUID } from 'node:crypto';
import { RESTART_STATUS } from './restart-recovery.mjs';
import { WAITING_FOR_SERVER } from './server-return.mjs';

export const MAX_TRANSIENT_TURN_RETRIES = 3;
export const TRANSIENT_TURN_RETRY_DELAYS_MS = Object.freeze([15_000, 45_000, 120_000]);
/** A turn that ran this long got somewhere. A fault after it is a new one and gets all its retries. */
export const RETRIES_START_AGAIN_AFTER_MS = 600_000;
export const MAX_DOCTOR_FAILED_LEAD_RECOVERIES = 2;
export const DEFAULT_FAILED_LEAD_WINDOW_SEC = 7_200;
export const ACTIVE_AUTOMATION_FAILED_LEAD_WINDOW_SEC = 86_400;

export const MICROVM_CONTAINMENT_ERROR_CODES = new Set([
  'microvm_containment_required',
  'microvm_remote_spawn_blocked',
  'microvm_mode_off',
  'microvm_not_running',
  'microvm_fence_required',
  'MICROVM_CONTAINMENT_BLOCKED',
  'MICROVM_CONTAINMENT_ERROR',
]);

const PERMANENT_ERROR_CODES = new Set([
  'instance_detached',
  'workspace_unavailable',
  ...MICROVM_CONTAINMENT_ERROR_CODES,
  'permission_denied',
  'policy_refusal',
  'continuation_refused',
  'cli_not_found',
  'invalid_api_key',
  'api_key_required',
  'auth_failed',
  'safety_refusal',
]);

const PERMANENT_FAILURE_TEXT_RE = /(?:\(\s*code\s*(?:400|401|403|422)\s*\)|\b(?:http\s*(?:400|401|403|404|422)|invalid_argument|permission_denied|invalid[_ -]?api[_ -]?key|unauthorized|forbidden|authentication failed|not logged in|please login|expired token|provider\b.*\b(?:removed|disabled|not found)|model\b.*\bnot found|permission guard blocked|workspace folder is no longer available|gpu is disconnected)\b)/i;

export function isMicroVmContainmentErrorCode(code) {
  return typeof code === 'string' && MICROVM_CONTAINMENT_ERROR_CODES.has(code.trim());
}

const TRANSIENT_FAILURE_TEXT_RE = /\b(?:fetch failed|econnrefused|econnreset|etimedout|epipe|enetunreach|ehostunreach|eai_again|enotfound|econnaborted|und_err_[a-z_]+|socket hang up|terminated|network error|connection refused|connection reset|connection closed|stream disconnected|premature close|other side closed|http\s*(?:408|429|502|503|504)|bad gateway|service unavailable|gateway timeout|temporarily unavailable|upstream\b.*\b(?:unavailable|timeout|timed out|saturated|overloaded|error)|temporarily busy|offline|shutting down|(?:server|engine|backend) (?:is )?(?:still )?(?:stopping|restarting|starting|loading)|loading model|model is (?:still )?loading)\b/i;

/** The error alone, without the lead's own words: they may name a fault that this one is not. */
function errorIn({ note, text }) {
  return String(note || '').trim() || String(text || '').split(/\*\*[^*\n]+ failed:\*\*/).pop();
}

export function isPermanentTurnFailure({
  errorCode = null,
  fallbackNote = '',
  text = '',
  refused = false,
} = {}) {
  if (refused) return true;
  const code = typeof errorCode === 'string' ? errorCode.trim() : '';
  if (code && PERMANENT_ERROR_CODES.has(code)) return true;
  return PERMANENT_FAILURE_TEXT_RE.test(errorIn({ note: fallbackNote, text }));
}

export function isTransientTurnFailure({
  errorCode = null,
  fallbackNote = '',
  text = '',
  transientError = false,
  refused = false,
  reason = null,
} = {}) {
  if (reason && ['time_limit', 'user_cancelled', 'subscription_limit', 'website_sign_in', 'safety_refusal'].includes(String(reason))) {
    return false;
  }
  if (isPermanentTurnFailure({ errorCode, fallbackNote, text, refused })) return false;
  const code = typeof errorCode === 'string' ? errorCode.trim() : '';
  if (transientError === true) return true;
  if (code === 'connection_lost') return true;
  return TRANSIENT_FAILURE_TEXT_RE.test(errorIn({ note: fallbackNote, text }));
}

export function leadHasActiveAutomation(lead) {
  if (!lead || typeof lead !== 'object') return false;
  if (lead.goal?.status === 'active') return true;
  if (lead.loop?.status === 'active') return true;
  if (lead.scheduler?.status === 'active') return true;
  if (lead.hillclimb?.status === 'active') return true;
  if (lead.ownerPlan?.status === 'active' || lead.ownerPlan?.status === 'armed') return true;
  return false;
}

export function planTransientTurnRetry({
  lead,
  turn,
  assistantMsg,
  ok = false,
  parked = null,
  stoppedOnLimit = false,
  waitingForSignIn = false,
  refused = false,
  reason = null,
  errorCode = null,
  fallbackNote = '',
  text = '',
  transientError = false,
  exhaustedInTurnRetries = false,
  onServer = false, // the lead runs on a model server: it waits until that server answers, however long it takes
  resumeOnRestart = true,
  autoHeal = true,
  execMode = 'live-cli',
  nowMs = Date.now(),
  retryDelaysMs = TRANSIENT_TURN_RETRY_DELAYS_MS,
  newId = () => randomUUID(),
} = {}) {
  if (ok || parked || stoppedOnLimit || waitingForSignIn || refused) return { shouldRetry: false };
  if (execMode !== 'live-cli') return { shouldRetry: false };
  if (resumeOnRestart === false || autoHeal === false) return { shouldRetry: false };
  if (!lead || !turn || !assistantMsg) return { shouldRetry: false };
  const prompt = typeof turn.prompt === 'string' ? turn.prompt.trim() : '';
  if (!prompt) return { shouldRetry: false };

  if (!isTransientTurnFailure({ errorCode, fallbackNote, text, transientError, refused, reason })) {
    return { shouldRetry: false };
  }

  if (exhaustedInTurnRetries && !leadHasActiveAutomation(lead)) {
    return { shouldRetry: false, exhaustedInTurnRetries: true };
  }

  const delays = Array.isArray(retryDelaysMs) && retryDelaysMs.length > 0
    ? retryDelaysMs.map((n) => Math.max(0, Number(n) || 0))
    : TRANSIENT_TURN_RETRY_DELAYS_MS;
  const maxAttempts = delays.length;
  const ranMs = nowMs - Date.parse(turn.startedAt || assistantMsg.at || '');
  const prevCount = ranMs > RETRIES_START_AGAIN_AFTER_MS ? 0 : Math.max(0, Number(turn.transientRetryCount) || 0);
  if (prevCount >= maxAttempts) {
    return { shouldRetry: false, exhausted: true, attempts: prevCount, maxAttempts };
  }

  const nextAttempt = prevCount + 1;
  const delayMs = delays[prevCount];
  const notBeforeMs = nowMs + delayMs;
  const shortReason = String(fallbackNote || errorCode || 'transient failure').replace(/\s+/g, ' ').trim().slice(0, 100);
  const waitSec = Math.max(1, Math.round(delayMs / 1000));
  const statusLine = onServer ? WAITING_FOR_SERVER : `Transient failure (${shortReason}) — restarting automatically in ${waitSec}s (${nextAttempt}/${maxAttempts})…`;

  const { prompt: _p, remoteLease: _rl, assistantId: _aid, workerId: _wid, startedAt: _sa, ...receipt } = turn;
  const queueItem = {
    ...receipt,
    id: `q_${newId()}`,
    text: prompt,
    at: new Date(nowMs).toISOString(),
    notBeforeMs,
    transientRetryCount: nextAttempt,
    ...(onServer ? { waitsForServer: true } : {}),
    resumeFromMessageId: assistantMsg.id,
    statusLine,
  };

  return {
    shouldRetry: true,
    nextAttempt,
    maxAttempts,
    delayMs,
    notBeforeMs,
    reason: shortReason,
    queueItem,
    autoRetryMeta: {
      attempt: nextAttempt,
      maxAttempts,
      retryAt: new Date(notBeforeMs).toISOString(),
      reason: shortReason,
    },
  };
}

/** A failed turn that the hub starts again by itself. A stop by the person drops it. */
export const isHubRetry = (item) => Boolean(item?.waitsForServer || item?.transientRetryCount || item?.doctorRecoveryCount);

/** The person stopped this lead, or took its retry out of the queue. Nobody starts the failed turn again after that. */
export function leaveFailedTurn(lead, at) {
  const last = lead.messages?.at(-1);
  if (last?.role !== 'assistant' || last.turnFailed !== true || last.doctorAcknowledgedAt) return;
  lead.messages = [...lead.messages.slice(0, -1), { ...last, doctorAcknowledgedAt: at }];
}

export function sanitizeAlertToken(raw, fallback = 'failed') {
  const clean = String(raw || '').trim().replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48);
  return clean || fallback;
}

export function findUnrecoveredFailedLead(lead, {
  hasLiveRun = false,
  nowMs = Date.now(),
  failedLeadWindowSec = DEFAULT_FAILED_LEAD_WINDOW_SEC,
  activeAutomationWindowSec = ACTIVE_AUTOMATION_FAILED_LEAD_WINDOW_SEC,
  maxDoctorRecoveries = MAX_DOCTOR_FAILED_LEAD_RECOVERIES,
  microVmContained = false,
} = {}) {
  if (!lead || typeof lead !== 'object') return null;
  if (microVmContained) return null;
  if (hasLiveRun) return null;
  if (Array.isArray(lead.queue) && lead.queue.length > 0) return null;
  const messages = Array.isArray(lead.messages) ? lead.messages : [];
  const lastMsg = messages.at(-1);
  if (!lastMsg || lastMsg.role !== 'assistant' || lastMsg.streaming) return null;
  if (lastMsg.turnFailed !== true) return null;
  if (lastMsg.doctorAcknowledgedAt) return null;
  const ts = String(lastMsg.turnStatus || '');
  if (ts === RESTART_STATUS || ts === 'waiting-for-sign-in' || ts === 'waiting-for-reset' || ts.startsWith('stopped:')) {
    return null;
  }
  if (lastMsg.refused === true) return null;
  if (isMicroVmContainmentErrorCode(lastMsg.errorCode) || lastMsg.errorCode === 'policy_refusal') return null;

  const failedAtIso = lastMsg.completedAt || lastMsg.at || null;
  const failedAtMs = Date.parse(failedAtIso || '');
  const ageSec = Number.isFinite(failedAtMs) ? Math.max(0, Math.round((nowMs - failedAtMs) / 1000)) : 0;
  const hasActiveAuto = leadHasActiveAutomation(lead);
  const isRestartResume = Boolean(lastMsg.resumedFromMessageId);
  const windowSec = (hasActiveAuto || isRestartResume)
    ? Math.max(60, Number(activeAutomationWindowSec) || ACTIVE_AUTOMATION_FAILED_LEAD_WINDOW_SEC)
    : Math.max(60, Number(failedLeadWindowSec) || DEFAULT_FAILED_LEAD_WINDOW_SEC);
  if (Number.isFinite(failedAtMs) && ageSec > windowSec) return null;

  const errorCode = sanitizeAlertToken(lastMsg.errorCode || 'turn_failed', 'turn_failed');
  const errorSummary = String(lastMsg.text || lastMsg.errorCode || 'turn failed').replace(/\s+/g, ' ').trim().slice(0, 200);
  const permanent = isPermanentTurnFailure({
    errorCode: lastMsg.errorCode,
    fallbackNote: lastMsg.errorNote,
    text: lastMsg.text,
    refused: Boolean(lastMsg.refused),
  });
  const transient = isTransientTurnFailure({
    errorCode: lastMsg.errorCode,
    fallbackNote: lastMsg.errorNote,
    text: lastMsg.text,
    transientError: Boolean(lastMsg.transientError),
    refused: Boolean(lastMsg.refused),
  });
  const doctorRecoveryAttempts = Math.max(0, Number(lastMsg.doctorRecoveryAttempts) || 0);
  const doctorRecoveredAt = lastMsg.doctorRecoveredAt || null;
  const recoverable = Boolean(
    ((transient && !lastMsg.exhaustedInTurnRetries) || isRestartResume || hasActiveAuto)
    && !doctorRecoveredAt
    && doctorRecoveryAttempts < maxDoctorRecoveries
  );

  return {
    leadId: lead.id,
    leadName: lead.name || lead.id,
    messageId: lastMsg.id,
    provider: lastMsg.provider || lead.provider || 'unknown',
    customProviderId: lastMsg.customProviderId || lead.customProviderId || null,
    model: lastMsg.modelId || lastMsg.model || lead.model || null,
    errorCode,
    errorSummary,
    failedAt: failedAtIso,
    ageSec,
    permanent,
    exhaustedProviderRetry: Boolean(lastMsg.exhaustedProviderRetry),
    transient,
    resumedFromMessageId: lastMsg.resumedFromMessageId || null,
    hasActiveAutomation: hasActiveAuto,
    doctorRecoveryAttempts,
    doctorRecoveredAt,
    recoverable,
    alert: `LEAD_TURN_FAILED:${lead.id}@${errorCode}`,
  };
}
