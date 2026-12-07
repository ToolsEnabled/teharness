import { scrubSecrets } from './safety-guard.mjs';

export const UNKNOWN_RESET_PROBE_MS = 30 * 60_000;

const SUBSCRIPTION_VENDORS = ['codex', 'claude', 'antigravity', 'grok'];

export function subscriptionVendors(isInstalled) {
  return SUBSCRIPTION_VENDORS.filter(isInstalled);
}

export function continuationPrompt(prompt, context) {
  return [context,
    'A previous attempt may have partly run. Check the folder and git status before repeating anything. In read-only mode, use read-only checks.',
    'Resume the original request:',
    prompt,
  ].filter(Boolean).join('\n\n');
}

export function codexFailure(eventOrError) {
  const raw = eventOrError?.payload?.turn?.error || eventOrError?.payload?.error;
  const reason = scrubSecrets([eventOrError?.text, eventOrError?.message, raw?.message, raw?.additionalDetails]
    .find((part) => typeof part === 'string' && part.trim()) || '');
  const details = [reason, raw?.message, raw?.additionalDetails].filter(Boolean).join(' ');
  if (/\bworkspace routing discovery unauthorized \(401\)/i.test(details)) return { kind: 'needs-sign-in', reason };
  if (/\bselected model is at capacity\b/i.test(details)) return { kind: 'model-capacity', reason };
  return null;
}

// Google's Antigravity backend sometimes answers one model call with a transient status, for example
// "NOT_FOUND (code 404): Requested entity was not found." after a 21-minute turn (agy 1.5.22,
// 2026-12-03). The local conversation is intact: resuming it with --conversation succeeded at once.
// Limits (429) are handled as subscription limits, and request or permission errors are not transient.
const AGY_TRANSIENT_STATUS = /\b(?:NOT_FOUND \(code 404\)|INTERNAL \(code 500\)|UNAVAILABLE \(code 503\)|DEADLINE_EXCEEDED \(code 504\)|MODEL_CAPACITY_EXHAUSTED|PREFILL_QUEUE_OVERLOADED|Overloaded prefill queue|no capacity available|experiencing high demand|(?:selected )?model is (?:currently )?(?:at capacity|overloaded)|(?:server|backend|service) is (?:currently )?overloaded|transport error \((?:NotFound|Internal|Unavailable|DeadlineExceeded), HTTP (?:404|500|503|504)\))/i;
const AGY_MODEL_CAPACITY_RE = /\b(?:MODEL_CAPACITY_EXHAUSTED|PREFILL_QUEUE_OVERLOADED|Overloaded prefill queue|no capacity available|experiencing high demand|(?:selected )?model is (?:currently )?(?:at capacity|overloaded)|(?:server|backend|service) is (?:currently )?overloaded|at capacity)\b/i;

export function agyModelCapacityFailure(eventOrError) {
  if (!eventOrError || eventOrError.status === 'completed' || eventOrError.limitReached) return null;
  const reason = scrubSecrets(String(eventOrError.text || eventOrError.message || '')).replace(/\s+/g, ' ').trim();
  if (!reason || !AGY_MODEL_CAPACITY_RE.test(reason)) return null;
  return { kind: 'model-capacity', reason: reason.slice(0, 240) };
}

export function transientProviderFailure(provider, event) {
  const p = String(provider || '').toLowerCase();
  if ((p !== 'antigravity' && p !== 'agy' && p !== 'gemini') || !event || event.status === 'completed' || event.limitReached) return null;
  const reason = scrubSecrets(String(event.text || event.message || '')).replace(/\s+/g, ' ').trim();
  return AGY_TRANSIENT_STATUS.test(reason) ? { reason: reason.slice(0, 240) } : null;
}

// An interrupted Antigravity turn or rotated seat HOME can leave an unpaired tool call or missing UUID
// inside the persisted conversation. Resuming the same --conversation repeats the error permanently
// (e.g. `conversation "<uuid>" not found` in agy 1.5.x); dropping the broken thread once and continuing
// in a fresh conversation with handoff context recovers automatically.
const AGY_CORRUPTED_SESSION = /\b(?:missing tool call id|no tool call found for function call|function_response.*without.*function_call|function call output.*not found|tool_use_id.*without.*tool_result|unpaired tool call|function call turn comes immediately after|function response turn comes immediately after|number of function response parts|conversation\s+(?:"[^"]*"|'[^']*'|[0-9a-f-]{8,})\s+not\s+found|failed\s+to\s+load\s+conversation|invalid\s+conversation\s+id|unknown\s+conversation)\b/i;

export function corruptedSessionFailure(provider, event) {
  const p = String(provider || '').toLowerCase();
  if ((p !== 'antigravity' && p !== 'agy' && p !== 'gemini') || !event || event.status === 'completed' || event.limitReached) return null;
  const reason = scrubSecrets(String(event.text || event.message || '')).replace(/\s+/g, ' ').trim();
  return AGY_CORRUPTED_SESSION.test(reason) ? { reason: reason.slice(0, 240) } : null;
}

const PERMANENT_REMOTE_ERROR = /\b(?:Permission denied|Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|Could not resolve hostname|Name or service not known|No such file or directory|command not found|Authentication failed|INVALID_ARGUMENT|PERMISSION_DENIED)\b/i;
const TRANSIENT_REMOTE_ERROR = /\b(?:SSH connection was lost|SSH connection stalled|Connection reset by peer|Broken pipe|Connection timed out|Connection closed by remote host|closed by remote host|kex_exchange_identification|Operation timed out|Network is unreachable|No route to host|Software caused connection abort|client_loop: send disconnect)\b/i;

export function isRetryableConnectionLoss(eventOrError, { isRemote = false } = {}) {
  if (!isRemote || !eventOrError) return null;
  if (eventOrError.status === 'completed' || eventOrError.status === 'refusal' || eventOrError.limitReached || eventOrError.haltRetries) {
    return null;
  }
  const reason = scrubSecrets(String(eventOrError.text || eventOrError.message || '')).replace(/\s+/g, ' ').trim();
  if (reason && PERMANENT_REMOTE_ERROR.test(reason)) return null;
  const isConnLoss = eventOrError.stopReason === 'connection_lost'
    || eventOrError.code === 'REMOTE_CONNECTION_LOST'
    || eventOrError.connectionLost === true
    || TRANSIENT_REMOTE_ERROR.test(reason);
  if (!isConnLoss) return null;
  return {
    reason: (reason || 'The SSH connection was lost.').slice(0, 240),
    disconnectCause: eventOrError.disconnectCause || null,
  };
}

export async function nextSubscriptionModel(driver, models, currentModel) {
  if (!Array.isArray(models) || !models.length) return null;
  const dProv = String(driver?.provider || '').toLowerCase();
  const isAgy = dProv === 'antigravity' || dProv === 'agy' || dProv === 'gemini';
  let anchor = models.findIndex((model) => model.id === currentModel);
  if (anchor < 0 && isAgy && typeof currentModel === 'string') {
    const baseId = currentModel.replace(/-(?:minimal|low|medium|high|xhigh|max|ultra)$/i, '');
    if (baseId !== currentModel) anchor = models.findIndex((model) => model.id === baseId);
  }
  if (anchor < 0) return null;
  const candidates = [...models.slice(anchor + 1), ...models.slice(0, anchor)];
  if (!candidates.length) return null;
  if (isAgy) {
    const cur = models[anchor];
    const isOrch = /^gemini-pro-orchestrator(?:$|-)/i.test(String(cur?.id || ''));
    const isFlash = /hydrogen|flash/i.test(String(cur?.id || ''));
    const sameFamily = candidates.filter((m) => /^gemini-pro-orchestrator(?:$|-)/i.test(String(m?.id || '')) === isOrch);
    if (!isFlash) {
      const nonFlash = sameFamily.find((m) => !/hydrogen|flash/i.test(String(m?.id || '')));
      if (nonFlash) return nonFlash;
    }
    return sameFamily[0] || candidates[0] || null;
  }
  const listed = typeof driver?.listSubscriptionModels === 'function'
    ? await driver.listSubscriptionModels().catch(() => [])
    : [];
  const available = new Set(listed);
  return candidates.find((model) => available.has(model.id)) || null;
}

export function reportSubscriptionFailure(teloginsStore, event, account, label, authFailure = null) {
  if (!authFailure) return reportSubscriptionLimit(teloginsStore, event, account, label);
  if (account) teloginsStore.markAccountNeedsSignIn(account.id);
  return { accountId: account?.id || null, accountLabel: label, reason: authFailure.reason, reasonKind: 'needs-sign-in' };
}

function reportSubscriptionLimit(teloginsStore, event, account, label) {
  const info = event.limitInfo || {};
  const reason = scrubSecrets(info.reason || event.text || 'Subscription limit reached');
  const marked = account ? teloginsStore.markAccountLimited(account.id, {
    untilIso: info.resetsAt || null,
    resetText: info.resetsAtText || null,
    reason,
  }) : null;
  return {
    accountId: account?.id || null,
    accountLabel: label,
    resetsAt: marked?.limitedResetUnknown ? null : (marked?.limitedUntil || info.resetsAt || null),
    resetsAtText: marked?.limitedResetUnknown ? null : (marked?.limitedResetText || info.resetsAtText || null),
    rateLimitType: info.rateLimitType || null,
    reason,
  };
}

export function makeSubscriptionWait({ provider, limitInfo = null, resetsAt = null, attempted = false, nowMs = Date.now() }) {
  return {
    fromProvider: provider,
    fromAccountId: limitInfo?.accountId || null,
    fromAccountLabel: limitInfo?.accountLabel || null,
    reason: limitInfo?.reason || 'No eligible subscription is available.',
    reasonKind: limitInfo?.reasonKind || 'subscription-limit',
    parkedAt: new Date(nowMs).toISOString(),
    resetsAt,
    retryAt: new Date(nowMs + UNKNOWN_RESET_PROBE_MS).toISOString(),
    attempted,
  };
}

export function failoverRoute(from, picked) {
  return {
    fromProvider: from.fromProvider,
    fromAccountId: from.fromAccountId,
    fromAccountLabel: from.fromAccountLabel,
    toProvider: picked.provider,
    toAccountId: picked.account?.id || null,
    toAccountLabel: picked.account?.label || 'default sign-in',
    reasonKind: from.reasonKind || 'subscription-limit',
    resetsAt: from.resetsAt,
    resetsAtText: from.resetsAtText || null,
  };
}
