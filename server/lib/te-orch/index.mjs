/**
 * index.mjs — Public thin metadata-only TE Orch lead orchestrator (D316 / D340).
 *
 * Exposes `TE > TE Orch` (TE Orchestrator) in the picker and delegates routing/rollover
 * decisions to the hosted `POST /api/v1/te-orch/decide` metadata-only endpoint using the
 * user's unified ToolsEnabled account API key, failing open cleanly to local priority /
 * limit-failover when offline, timed out (>1500 ms), keyless, 401, or 5xx.
 *
 * Direct leads (Claude, Codex, Antigravity/agy, Grok, Other) never invoke this module.
 */
import { TECI_API_SIGNUP_URL } from '../api-client.mjs';
import {
  DEFAULT_TE_ORCH_TIMEOUT_MS,
  deriveTeOrchBaseUrl,
  requestTeOrchDecision,
} from './client.mjs';

export const TE_VENDOR_LABEL = 'TE';
export const TE_ORCH_CHOICE_ID = 'orch';
export const TE_ORCH_LABEL = 'TE Orch';
export const TE_ORCH_DISPLAY_NAME = 'TE Orchestrator';
export const TE_ORCH_EFFORTS = Object.freeze(['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
export const TE_ORCH_VENDORS = Object.freeze(['claude', 'codex', 'antigravity', 'grok']);
export const TE_ORCH_VENDOR_SET = new Set(TE_ORCH_VENDORS);

export function normalizeTeOrchEffort(raw) {
  if (raw === undefined || raw === null || raw === '') return 'auto';
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase();
  return TE_ORCH_EFFORTS.includes(v) ? v : null;
}

export function validateTeOrchEffort(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, effort: 'auto' };
  }
  const effort = normalizeTeOrchEffort(raw);
  if (!effort) {
    return {
      ok: false,
      error: 'invalid_effort',
      message: `${TE_ORCH_LABEL} supports effort levels: ${TE_ORCH_EFFORTS.join(', ')}.`,
    };
  }
  return { ok: true, effort };
}

export function createLeadTeState(effort = 'auto', { nowIso = () => new Date().toISOString(), rotations = 0, last = null } = {}) {
  const norm = normalizeTeOrchEffort(effort) || 'auto';
  return {
    v: 1,
    kind: TE_ORCH_CHOICE_ID,
    effort: norm,
    session: {
      startedAt: nowIso(),
      turns: 0,
      chars: 0,
      lastInputTokens: 0,
      errorCount: 0,
      consecutiveErrors: 0,
      lastTurnEndedAt: null,
    },
    rotations: Math.max(0, Number(rotations) || 0),
    last: last || null,
  };
}

export function resetLeadTeSession(te, { nowIso = () => new Date().toISOString() } = {}) {
  if (!te || typeof te !== 'object') return;
  te.session = {
    startedAt: nowIso(),
    turns: 0,
    chars: 0,
    lastInputTokens: 0,
    errorCount: 0,
    consecutiveErrors: 0,
    lastTurnEndedAt: null,
  };
}

export function cloneLeadTeForFork(te, { nowIso = () => new Date().toISOString() } = {}) {
  if (!te || te.kind !== TE_ORCH_CHOICE_ID) return null;
  return createLeadTeState(te.effort || 'auto', { nowIso, rotations: 0, last: null });
}

export function createLeadOrchestrator({
  teloginsStore,
  resolveModel,
  installedVendors = () => TE_ORCH_VENDORS,
  teOrchApiUrl = '',
  timeoutMs = DEFAULT_TE_ORCH_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
} = {}) {
  let workflowHooks = null;
  let lastAuthNotice = null;

  function nowIso() {
    return new Date(now()).toISOString();
  }

  function normalizeTeOrchProviderAlias(raw) {
    const s = String(raw || '').trim().toLowerCase();
    return (s === 'agy' || s === 'gemini') ? 'antigravity' : s;
  }

  function resolveInstalledSet(computerIdOrMap) {
    const raw = (computerIdOrMap && typeof computerIdOrMap === 'object')
      ? computerIdOrMap
      : (typeof installedVendors === 'function' ? installedVendors(computerIdOrMap) : installedVendors);
    if (raw instanceof Set || Array.isArray(raw)) {
      const set = new Set();
      for (const item of raw) {
        if (item) set.add(normalizeTeOrchProviderAlias(item));
      }
      return set;
    }
    if (raw && typeof raw === 'object') {
      const set = new Set();
      for (const [k, v] of Object.entries(raw)) {
        if (v) set.add(normalizeTeOrchProviderAlias(k));
      }
      return set;
    }
    return new Set(TE_ORCH_VENDORS);
  }

  function getApiConfig() {
    const apiUrl = typeof teloginsStore?.getApiUrl === 'function' ? teloginsStore.getApiUrl() : '';
    const apiKey = typeof teloginsStore?.getEffectiveApiKey === 'function' ? teloginsStore.getEffectiveApiKey() : (typeof teloginsStore?.getApiKey === 'function' ? teloginsStore.getApiKey() : '');
    return { apiUrl, apiKey };
  }

  function available(computerId = 'local', { installedOverride = null } = {}) {
    if (!teloginsStore || typeof teloginsStore.presentAvailableModels !== 'function') {
      return [];
    }
    const installed = installedOverride !== null ? resolveInstalledSet(installedOverride) : resolveInstalledSet(computerId);
    const presented = teloginsStore.presentAvailableModels({ role: 'lead', computerId, nowMs: now() }) || [];
    const priority = typeof teloginsStore.providerPriority === 'function'
      ? teloginsStore.providerPriority()
      : [...TE_ORCH_VENDORS];
    const priorityRank = (provider) => {
      const idx = priority.indexOf(provider);
      return idx >= 0 ? idx : 999;
    };

    const deduped = new Map();
    for (const row of presented) {
      const rowProv = normalizeTeOrchProviderAlias(row?.provider);
      if (!row || !TE_ORCH_VENDOR_SET.has(rowProv)) continue;
      if (!installed.has(rowProv)) continue;
      const resolved = typeof resolveModel === 'function' ? resolveModel(rowProv, row.model) : null;
      if (!resolved || !Array.isArray(resolved.efforts) || resolved.efforts.length === 0) continue;
      const key = `${rowProv}::${resolved.id}`;
      if (deduped.has(key)) continue;
      deduped.set(key, {
        provider: rowProv,
        model: resolved.id,
        efforts: [...resolved.efforts],
      });
    }

    const ordered = [...deduped.values()].sort((a, b) => priorityRank(a.provider) - priorityRank(b.provider));
    const { apiKey } = getApiConfig();
    const hasTeciApiKey = Boolean(String(apiKey || '').trim());
    if (hasTeciApiKey) {
      const resolvedTeci = typeof resolveModel === 'function' ? resolveModel('teci', 'teci-preview') : null;
      const teciEfforts = Array.isArray(resolvedTeci?.efforts) && resolvedTeci.efforts.length
        ? [...resolvedTeci.efforts]
        : ['low', 'medium', 'high'];
      ordered.push({
        provider: 'teci',
        model: resolvedTeci?.id || 'teci-preview',
        efforts: teciEfforts,
      });
    }
    return ordered;
  }

  function buildStateTe({ computerId = 'local', apiOn = false, installedOverride = null } = {}) {
    const avail = available(computerId, { installedOverride });
    const hasSub = avail.length > 0;
    const { apiUrl, apiKey } = getApiConfig();
    const hasKey = Boolean(String(apiKey || '').trim());
    const isAvailable = hasSub || hasKey;
    const endpoint = deriveTeOrchBaseUrl(apiUrl, teOrchApiUrl);
    const choices = [
      {
        id: TE_ORCH_CHOICE_ID,
        label: TE_ORCH_LABEL,
        displayName: TE_ORCH_DISPLAY_NAME,
        available: isAvailable,
        unavailableReason: isAvailable ? null : 'Add a ToolsEnabled API key (/accounts) or sign in to a CLI',
        efforts: [...TE_ORCH_EFFORTS],
        defaultEffort: 'auto',
        localOnly: false,
        hostedReady: Boolean(hasKey && endpoint),
        apiKeyMissing: !hasKey,
        signupUrl: TECI_API_SIGNUP_URL,
        authNotice: !hasKey
          ? {
              code: 'api_key_required',
              signupUrl: TECI_API_SIGNUP_URL,
              message: `Add your free ToolsEnabled account API key at ${TECI_API_SIGNUP_URL} to enable hosted TE Orch (runs with local priority fallback without a key).`,
            }
          : lastAuthNotice,
      },
      {
        id: 'teci',
        label: 'TECI 1',
        displayName: 'TECI 1',
        provider: 'teci',
        model: 'teci-preview',
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
        available: true,
        apiOn: Boolean(apiOn),
        localOnly: false,
      },
    ];
    return { label: TE_VENDOR_LABEL, choices };
  }

  async function decideRemote(payload) {
    const { apiUrl, apiKey } = getApiConfig();
    const res = await requestTeOrchDecision({
      apiUrl,
      teOrchApiUrl,
      apiKey,
      payload,
      timeoutMs,
      fetchImpl,
    });
    lastAuthNotice = res.authNotice || null;
    return res;
  }

  async function start(computerId = 'local', { mode = 'ACT', effort = 'auto', fleetMode = 'standard', textLength = 0, installedOverride = null } = {}) {
    const effCheck = validateTeOrchEffort(effort);
    if (!effCheck.ok) return effCheck;
    const avail = available(computerId, { installedOverride });
    if (!avail.length) {
      return {
        ok: false,
        error: 'te_orch_no_subscription',
        message: `${TE_ORCH_LABEL} needs a ToolsEnabled API key (/accounts) or an installed CLI subscription (Claude, Codex, Antigravity, or Grok).`,
      };
    }
    const res = await decideRemote({
      operation: 'start',
      available: avail,
      mode: mode === 'READ' ? 'READ' : 'ACT',
      teEffort: effCheck.effort,
      textLength,
      fleetMode,
    });
    const d = res.decision;
    if (!d) {
      return {
        ok: false,
        error: 'te_orch_no_subscription',
        message: `${TE_ORCH_LABEL} found no eligible CLI subscription.`,
      };
    }
    return {
      ok: true,
      route: { provider: d.provider, model: d.model, effort: d.effort },
      te: createLeadTeState(effCheck.effort, {
        nowIso,
        last: {
          at: nowIso(),
          source: res.source,
          reason: d.reasonCode,
          ...(res.authNotice ? { authNotice: res.authNotice } : {}),
        },
      }),
      source: res.source,
      reason: d.reasonCode,
      authNotice: res.authNotice || null,
    };
  }

  async function beforeTurn(lead, { text = '', mode = 'ACT', effort = null, fleetMode = 'standard', blockers = {} } = {}) {
    if (!lead?.te || lead.te.kind !== TE_ORCH_CHOICE_ID) {
      return { action: 'stay', reason: 'not-te-orch' };
    }
    const computerId = lead.computerId || 'local';
    const avail = available(computerId);
    if (!avail.length) {
      return { action: 'wait', reason: 'no-available-account' };
    }

    const activeTeEffort = normalizeTeOrchEffort(effort ?? lead.te.effort) || 'auto';
    const turnMode = mode === 'READ' ? 'READ' : 'ACT';
    const textLength = typeof text === 'string' ? text.length : 0;
    const sess = lead.te.session || {};
    const lastEndMs = sess.lastTurnEndedAt ? Date.parse(sess.lastTurnEndedAt) : NaN;
    const idleMs = Number.isFinite(lastEndMs) ? Math.max(0, now() - lastEndMs) : 0;
    const isFollowUp = Boolean(lead.cliSession?.threadId || (sess.turns || 0) > 0);
    const effortChanged = Boolean(effort && effort !== lead.te.effort);

    const res = await decideRemote({
      operation: 'turn',
      available: avail,
      mode: turnMode,
      teEffort: activeTeEffort,
      textLength,
      fleetMode,
      effortChanged,
      followUp: isFollowUp,
      priorRotations: lead.te.rotations || 0,
      session: {
        currentProvider: lead.provider,
        currentModel: lead.model,
        currentEffort: lead.effort,
        hasSession: Boolean(lead.cliSession?.threadId),
        turns: Number(sess.turns) || 0,
        chars: Number(sess.chars) || 0,
        lastInputTokens: Number(sess.lastInputTokens) || 0,
        idleMs,
        errorCount: Number(sess.errorCount) || 0,
        consecutiveErrors: Number(sess.consecutiveErrors) || 0,
      },
      blockers: {
        queued: Number(blockers.queued) || 0,
        hasOtherOpen: Boolean(blockers.hasOtherOpen),
        hasActiveWork: Boolean(blockers.hasActiveWork),
        nativeGoal: Boolean(blockers.nativeGoal),
      },
    });

    const d = res.decision;
    if (!d) {
      return { action: 'stay', reason: 'fallback-stay', source: res.source, authNotice: res.authNotice || null };
    }

    if (d.provider !== lead.provider) {
      const currentStillAvailable = avail.some((e) => e.provider === lead.provider);
      if (currentStillAvailable && (blockers.nativeGoal || blockers.hasActiveWork || blockers.hasOtherOpen)) {
        return { action: 'stay', reason: 'voluntary-move-blocked', source: res.source, authNotice: res.authNotice || null };
      }
      return {
        action: 'move',
        route: { provider: d.provider, model: d.model, effort: d.effort },
        reason: d.reasonCode,
        source: res.source,
        authNotice: res.authNotice || null,
      };
    }

    if (d.freshSession) {
      return {
        action: 'rollover',
        route: { provider: d.provider, model: d.model, effort: d.effort },
        reason: d.reasonCode,
        source: res.source,
        authNotice: res.authNotice || null,
      };
    }

    if (d.model !== lead.model || d.effort !== lead.effort) {
      return {
        action: 'retune',
        route: { provider: d.provider, model: d.model, effort: d.effort },
        reason: d.reasonCode,
        source: res.source,
        authNotice: res.authNotice || null,
      };
    }

    return {
      action: 'stay',
      reason: d.reasonCode,
      source: res.source,
      authNotice: res.authNotice || null,
    };
  }

  async function onLimit(lead, picked, { mode = 'ACT', effort = null, fleetMode = 'standard' } = {}) {
    if (!picked?.provider) return null;
    const computerId = lead?.computerId || 'local';
    const allAvail = available(computerId).filter((e) => e.provider === picked.provider);
    const fallbackModel = typeof resolveModel === 'function' ? resolveModel(picked.provider, null) : null;
    const pool = allAvail.length
      ? allAvail
      : (fallbackModel && Array.isArray(fallbackModel.efforts) && fallbackModel.efforts.length
        ? [{ provider: picked.provider, model: fallbackModel.id, efforts: [...fallbackModel.efforts] }]
        : []);
    if (!pool.length) return null;

    const activeTeEffort = normalizeTeOrchEffort(effort ?? lead?.te?.effort) || 'auto';
    const res = await decideRemote({
      operation: 'limit',
      available: pool,
      mode: mode === 'READ' ? 'READ' : 'ACT',
      teEffort: activeTeEffort,
      textLength: 0,
      fleetMode,
    });
    if (res.decision?.model && res.decision?.effort) {
      return { model: res.decision.model, effort: res.decision.effort, source: res.source, authNotice: res.authNotice || null };
    }
    return {
      model: pool[0].model,
      effort: pool[0].efforts.includes('high') ? 'high' : pool[0].efforts[0],
      source: 'local-fallback',
      authNotice: res.authNotice || null,
    };
  }

  async function onStall(lead, { mode = 'READ', nativeVerified = false, mutationReconciled = false, stallFreshUsed = false } = {}) {
    if (!lead?.te || lead.te.kind !== TE_ORCH_CHOICE_ID) return 'inspect';
    if (stallFreshUsed || mode !== 'READ') return 'inspect';
    const computerId = lead.computerId || 'local';
    const avail = available(computerId);
    if (!avail.length) return 'inspect';
    const res = await decideRemote({
      operation: 'stall',
      available: avail,
      mode: 'READ',
      teEffort: normalizeTeOrchEffort(lead.te.effort) || 'auto',
      session: {
        currentProvider: lead.provider,
        currentModel: lead.model,
        currentEffort: lead.effort,
        hasSession: Boolean(lead.cliSession?.threadId),
      },
      stallContext: {
        nativeVerified: Boolean(nativeVerified),
        mutationReconciled: Boolean(mutationReconciled),
        stallFreshUsed: Boolean(stallFreshUsed),
      },
    });
    return res.decision?.freshSession ? 'fresh-attempt' : 'inspect';
  }

  function afterTurn(lead, { promptChars = 0, replyChars = 0, inputTokens = 0, ok = true } = {}) {
    if (!lead?.te || lead.te.kind !== TE_ORCH_CHOICE_ID) return;
    if (!lead.te.session || typeof lead.te.session !== 'object') {
      resetLeadTeSession(lead.te, { nowIso });
    }
    const delta = Math.max(0, Number(promptChars) || 0) + Math.max(0, Number(replyChars) || 0);
    lead.te.session.turns = (Number(lead.te.session.turns) || 0) + 1;
    lead.te.session.chars = (Number(lead.te.session.chars) || 0) + delta;
    if (Number.isFinite(Number(inputTokens)) && Number(inputTokens) > 0) {
      lead.te.session.lastInputTokens = Math.floor(Number(inputTokens));
    }
    if (ok === false) {
      lead.te.session.errorCount = (Number(lead.te.session.errorCount) || 0) + 1;
      lead.te.session.consecutiveErrors = (Number(lead.te.session.consecutiveErrors) || 0) + 1;
    } else {
      lead.te.session.consecutiveErrors = 0;
    }
    lead.te.session.lastTurnEndedAt = nowIso();
  }

  return Object.freeze({
    enabled: true,
    available,
    buildStateTe,
    start,
    beforeTurn,
    onLimit,
    onStall,
    afterTurn,
    getLastAuthNotice() { return lastAuthNotice; },
    registerWorkflowHooks(hooks) {
      workflowHooks = hooks && typeof hooks === 'object' ? hooks : null;
    },
    getWorkflowHooks() {
      return workflowHooks;
    },
  });
}
