import { isAccountExhaustionText } from './subscription-limits.mjs';
import { mayLead } from './model-catalog.mjs';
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
const AGY_TRANSIENT_STATUS = /\b(?:NOT_FOUND \(code 404\)|INTERNAL \(code 500\)|UNAVAILABLE \(code 503\)|DEADLINE_EXCEEDED \(code 504\)|MODEL_CAPACITY_EXHAUSTED|PREFILL_QUEUE_OVERLOADED|Overloaded prefill queue|no capacity available|experiencing high demand|(?:selected )?model is (?:currently )?(?:at capacity|overloaded)|(?:server|backend|service) is (?:currently )?overloaded|overloaded_error|transport error \((?:NotFound|Internal|Unavailable|DeadlineExceeded), HTTP (?:404|500|503|504)\))/i;
const AGY_MODEL_CAPACITY_RE = /\b(?:MODEL_CAPACITY_EXHAUSTED|PREFILL_QUEUE_OVERLOADED|Overloaded prefill queue|no capacity available|experiencing high demand|(?:selected )?model is (?:currently )?(?:at capacity|overloaded)|(?:server|backend|service) is (?:currently )?overloaded|at capacity)\b/i;

// Antigravity rejects a model id it does not offer on the signed-in account ("invalid model selection ... is not
// recognized as a known model"). With its "Available models:" list printed, that account does not offer the model;
// without the list, the CLI could not load its model list and the same account is retried once.
const AGY_MODEL_NOT_OFFERED_RE = /invalid model selection[\s\S]{0,240}?not recognized as a known model/i;
export function agyModelNotOfferedFailure(eventOrError) {
  if (!eventOrError || eventOrError.status === 'completed' || eventOrError.limitReached) return null;
  const raw = [eventOrError.text, eventOrError.message, eventOrError.diagnostic, eventOrError.error]
    .filter((part) => typeof part === 'string' && part.trim()).join('\n');
  if (!AGY_MODEL_NOT_OFFERED_RE.test(raw)) return null;
  const listed = /Available models:\s*\S/.test(raw);
  return { kind: listed ? 'not-offered' : 'list-unavailable', reason: scrubSecrets(raw).replace(/\s+/g, ' ').trim().slice(0, 240) };
}

export function agyModelCapacityFailure(eventOrError) {
  if (!eventOrError || eventOrError.status === 'completed' || eventOrError.limitReached) return null;
  const reason = scrubSecrets(String(eventOrError.text || eventOrError.message || '')).replace(/\s+/g, ' ').trim();
  if (/Eligibility check failed|not eligible for Antigravity/i.test(reason)) return { kind: 'needs-sign-in', reason: reason.slice(0, 240) };
  if (!reason || !AGY_MODEL_CAPACITY_RE.test(reason) || hardAccountFailureText(reason)) return null;
  return { kind: 'model-capacity', reason: reason.slice(0, 240) };
}

// gRPC-style statuses some CLIs print; a 404 is not transient for them.
const CLI_GRPC_TRANSIENT_STATUS = /\b(?:INTERNAL \(code 500\)|BAD_GATEWAY \(code 502\)|UNAVAILABLE \(code 503\)|DEADLINE_EXCEEDED \(code 504\)|PREFILL_QUEUE_OVERLOADED|Overloaded prefill queue|transport error \((?:Internal|Unavailable|DeadlineExceeded), HTTP (?:500|502|503|504)\))/i;
const CLI_TRANSIENT_STATUS = /\b(?:overloaded_error|api_error|internal\s+server\s+error|service\s+(?:is\s+(?:currently\s+)?)?unavailable|bad\s+gateway|gateway\s+timeout|temporarily\s+overloaded|(?:server|backend|service)\s+is\s+(?:currently\s+)?overloaded|HTTP\s*(?:500|502|503|504|529)|status\s*(?:code\s*)?(?:500|502|503|504|529))\b/i;

// Sign-in, permission, quota, rate-limit and billing failures are never transient and never a broken session:
// they go to the account and fallback handling instead of a same-vendor retry.
const HARD_AUTH_OR_QUOTA_ERROR_RE = /(?:\b(?:HTTP|status|code)\s*:?\s*(?:401|403)\b|\b(?:401|403)\s+(?:Unauthorized|Forbidden)|\bunauthori[sz]ed\b|\bunauthenticated\b|\bforbidden\b|invalid[_ -]?api[_ -]?key|authentication[_ -]?(?:error|failed|required)|permission[_ -]?denied|not\s+(?:logged|signed)\s+in|please\s+(?:run\s+\/?login|log\s*in|sign\s*in)|sign[-_ ]?in\s+(?:required|expired)|\blogin\s+required\b|rate[_ -]?limit(?:ed|_error|_exceeded|\s+(?:exceeded|reached|hit))|insufficient[_ ]quota|quota[_ -]?exceeded|exceeded\s+your\s+(?:current\s+)?quota|usage[_ -]?limit|hit\s+your\s+(?:\S+\s+)?limit|credit\s+balance|out\s+of\s+credits|billing\s+(?:error|issue|problem|limit|hard\s+limit|disabled|required|not\s+active)|billing_(?:error|not_active)|payment\s+required|"error"\s*:\s*"rate_limit"|\brate\s+limit\s*:|requires\s+usage\s+credits|(?:oauth\s+)?token\s+(?:has\s+)?expired|invalid_grant|invalid_token|billing_hard_limit\w*|account\s+billing\s+is\s+inactive|quota\s+(?:reached|exhausted)|exhausted\s+(?:your|the)\s+quota|prepaid\s+(?:balance|wallet)|free-usage-exhausted|usageLimitExceeded|sessionBudgetExceeded|apiKeySpendLimitExceeded|projectSpendLimitExceeded|organizationSpendLimitExceeded)/i;
// A bare 429 or "too many requests" may be backend overload rather than an account limit.
const GENERIC_429_RE = /\b(?:HTTP|status|code)\s*:?\s*429\b|\b429\s+Too\s+Many|too\s+many\s+requests/i;

function hardAccountFailureText(text) {
  return HARD_AUTH_OR_QUOTA_ERROR_RE.test(text) || isAccountExhaustionText(text);
}

// Backend capacity or overload is not an account limit, even when it arrives with a 429 code.
function accountLimitNotOverload(text) {
  if (hardAccountFailureText(text)) return true;
  return GENERIC_429_RE.test(text) && !AGY_MODEL_CAPACITY_RE.test(text) && !BACKEND_OVERLOAD_RE.test(text);
}

const BACKEND_OVERLOAD_RE = /\b(?:overloaded_error|temporarily\s+overloaded|(?:api|server|backend|service|model)\s+is\s+(?:currently\s+|temporarily\s+)?overloaded|HTTP\s*(?:503|529)|529\s+Overloaded)\b/i;

export function authOrQuotaFailureText(text) {
  return typeof text === 'string' && accountLimitNotOverload(text);
}

function eventDiagnosticText(event) {
  return scrubSecrets(
    [event?.text, event?.message, event?.diagnostic]
      .filter((part) => typeof part === 'string' && part.trim())
      .join(' ')
  ).replace(/\s+/g, ' ').trim();
}

export function transientProviderFailure(provider, event) {
  const p = String(provider || '').toLowerCase();
  if (!event || event.status === 'completed' || event.limitReached) return null;
  const reason = eventDiagnosticText(event);
  // Backend model capacity (often sent with a 429 code) is not an account limit and stays transient.
  if (!reason || accountLimitNotOverload(reason)) return null;
  if (p === 'antigravity' || p === 'agy' || p === 'gemini') {
    return AGY_TRANSIENT_STATUS.test(reason) ? { reason: reason.slice(0, 240) } : null;
  }
  if (p === 'claude' || p === 'codex' || p === 'grok') {
    return (CLI_TRANSIENT_STATUS.test(reason) || CLI_GRPC_TRANSIENT_STATUS.test(reason)) ? { reason: reason.slice(0, 240) } : null;
  }
  return null;
}

// An interrupted CLI turn or rotated seat HOME can leave an unpaired tool call or a session ID that
// only exists in another account's config directory (e.g. Claude `No conversation found with session ID`
// or Antigravity `conversation "<uuid>" not found`). Dropping the unusable thread once and continuing
// on the SAME vendor in a fresh conversation with handoff context recovers automatically without
// switching away from a vendor whose accounts have usage.
const AGY_CORRUPTED_SESSION = /\b(?:missing tool call id|no tool call found for function call|function_response.*without.*function_call|function call output.*not found|tool_use_id.*without.*tool_result|unpaired tool call|function call turn comes immediately after|function response turn comes immediately after|number of function response parts|conversation\s+(?:"[^"]*"|'[^']*'|[0-9a-f-]{8,}|\[redacted\])\s+not\s+found|failed\s+to\s+load\s+conversation|invalid\s+conversation\s+id|unknown\s+conversation)\b/i;
// Shared by every vendor: the saved conversation is gone, or its transcript has an unpaired tool call.
const SHARED_CORRUPTED_SESSION = /\b(?:no\s+conversation\s+found\s+with\s+session\s+id|unpaired\s+tool\s+call)\b/i;
const CLAUDE_CORRUPTED_SESSION = /\b(?:no\s+conversation\s+found\s+with\s+session\s+id|conversation\s+(?:"[^"]*"|'[^']*'|\[redacted\]|(?!(?:token|cookie|key|secret|auth\w*|credentials?|file|password)\b)[A-Za-z0-9._:-]{4,})\s+not\s+found|session(?:\s+id)?\s+(?:"[^"]*"|'[^']*'|\[redacted\]|(?!(?:token|cookie|key|secret|auth\w*|credentials?|file|password)\b)[A-Za-z0-9._:-]{4,})\s+not\s+found|(?:invalid|unknown)\s+(?:conversation(?:\s+id)?|session\s+id)|(?:failed\s+to|could\s+not)\s+(?:load|resume)\s+(?:conversation|session)|tool_use\s+ids\s+were\s+found\s+without\s+tool_result|unexpected\s+tool_use_id|tool_use_id.*without.*tool_result)\b/i;
const CODEX_CORRUPTED_SESSION = /\b(?:(?:thread|session)(?:\s+id)?\s+(?:"[^"]*"|'[^']*'|\[redacted\]|(?!(?:token|cookie|key|secret|auth\w*|credentials?|file|password)\b)[A-Za-z0-9._:-]{4,})\s+not\s+found|(?:invalid|unknown)\s+(?:thread(?:\s+id)?|session\s+id)|(?:failed\s+to|could\s+not)\s+(?:load|resume)\s+(?:thread|session)|function\s+call\s+output.*not\s+found|rollout\s+not\s+found)\b/i;
const GROK_CORRUPTED_SESSION = /\b(?:(?:conversation|session)(?:\s+id)?\s+(?:"[^"]*"|'[^']*'|\[redacted\]|(?!(?:token|cookie|key|secret|auth\w*|credentials?|file|password)\b)[A-Za-z0-9._:-]{4,})\s+not\s+found|(?:invalid|unknown)\s+(?:conversation(?:\s+id)?|session\s+id)|(?:failed\s+to|could\s+not)\s+(?:load|resume)\s+(?:conversation|session))\b/i;

export function corruptedSessionFailure(provider, event) {
  const p = String(provider || '').toLowerCase();
  if (!event || event.status === 'completed' || event.limitReached) return null;
  const reason = eventDiagnosticText(event);
  if (!reason || authOrQuotaFailureText(reason)) return null;
  let re = null;
  if (p === 'antigravity' || p === 'agy' || p === 'gemini') re = AGY_CORRUPTED_SESSION;
  else if (p === 'claude') re = CLAUDE_CORRUPTED_SESSION;
  else if (p === 'codex') re = CODEX_CORRUPTED_SESSION;
  else if (p === 'grok') re = GROK_CORRUPTED_SESSION;
  return (re && (re.test(reason) || SHARED_CORRUPTED_SESSION.test(reason))) ? { reason: reason.slice(0, 240) } : null;
}

const AGY_MISSING_CONVERSATION_RE = /\b(?:conversation\s+(?:(?:"[^"]*"|'[^']*'|\[redacted\]|(?!(?:token|cookie|key|secret|auth\w*|credentials?|file|password)\b)[A-Za-z0-9._:-]{4,})\s+)?not\s+found|no\s+conversation\s+found(?:\s+with\s+session\s+id)?|(?:failed\s+to|could\s+not)\s+(?:load|resume)\s+(?:conversation|session|thread)|unknown\s+(?:conversation|thread|session\s+id)|session(?:\s+id)?\s+(?:(?:"[^"]*"|'[^']*'|\[redacted\]|(?!(?:token|cookie|key|secret|auth\w*|credentials?|file|password)\b)[A-Za-z0-9._:-]{4,})\s+)?not\s+found|thread(?:\s+id)?\s+(?:(?:"[^"]*"|'[^']*'|\[redacted\]|(?!(?:token|cookie|key|secret|auth\w*|credentials?|file|password)\b)[A-Za-z0-9._:-]{4,})\s+)?not\s+found|rollout\s+not\s+found)\b/i;

export function missingConversationFailure(provider, event) {
  const p = String(provider || '').toLowerCase();
  const supported = p === 'antigravity' || p === 'agy' || p === 'gemini' || p === 'claude' || p === 'codex' || p === 'grok';
  if (!supported || !event || event.status === 'completed' || event.limitReached) return null;
  const reason = eventDiagnosticText(event);
  if (!reason || authOrQuotaFailureText(reason)) return null;
  return AGY_MISSING_CONVERSATION_RE.test(reason) ? { reason: reason.slice(0, 240) } : null;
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
      const strong = sameFamily.find((m) => mayLead('antigravity', m?.id, models));
      if (strong) return strong;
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
