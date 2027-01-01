/**
 * index.mjs — Public thin metadata-only TE Orch lead orchestrator.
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
  TE_ORCH_MODEL_POLICIES,
  deriveTeOrchBaseUrl,
  normalizeTeOrchModelPolicy,
  requestTeOrchDecision,
  validateTeOrchModelPolicy,
} from './client.mjs';

export {
  TE_ORCH_MODEL_POLICIES,
  normalizeTeOrchModelPolicy,
  validateTeOrchModelPolicy,
};

export const TE_VENDOR_LABEL = 'TE';
export const TE_ORCH_CHOICE_ID = 'orch';
export const TE_ORCH_LABEL = 'TE Orch';
export const TE_ORCH_DISPLAY_NAME = 'TE Orchestrator';
export const TE_INSTANCE_MANAGER_CHOICE_ID = 'instance-manager';
export const TE_INSTANCE_MANAGER_LABEL = 'Agent Launcher';
export const TE_INSTANCE_MANAGER_EFFORTS = Object.freeze(['off', 'low', 'medium', 'high', 'xhigh']);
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

export function createLeadTeState(effort = 'auto', { modelPolicy = 'frontier', nowIso = () => new Date().toISOString(), rotations = 0, last = null } = {}) {
  const norm = normalizeTeOrchEffort(effort) || 'auto';
  const normPolicy = normalizeTeOrchModelPolicy(modelPolicy) || 'frontier';
  return {
    v: 1,
    kind: TE_ORCH_CHOICE_ID,
    effort: norm,
    modelPolicy: normPolicy,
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
  return createLeadTeState(te.effort || 'auto', { modelPolicy: te.modelPolicy || 'frontier', nowIso, rotations: 0, last: null });
}

export function createLeadOrchestrator({
  teloginsStore,
  resolveModel,
  installedVendors = () => TE_ORCH_VENDORS,
  localModels = null,
  gpuRoom = null,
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

  function isTwinFleetMode(fleetMode) {
    const norm = String(fleetMode || '').trim().toLowerCase();
    return norm === 'twin' || norm === 'twins';
  }

  // 'local' and 'turbo' are both local-only: never fall back to a frontier
  // model. Turbo additionally forces effort 'max' (see start/beforeTurn/onLimit).
  function isLocalOnlyPolicy(policy) {
    return policy === 'local' || policy === 'turbo';
  }

  function resolveLocalEntries(computerId = 'local', { pin = null } = {}) {
    if (typeof localModels !== 'function') return [];
    let raw;
    try {
      raw = localModels(computerId, pin ? { pin } : {});
    } catch {
      raw = [];
    }
    if (!Array.isArray(raw) || !raw.length) return [];
    const seen = new Set();
    const out = [];
    for (const row of raw) {
      if (!row || typeof row !== 'object') continue;
      const model = String(row.model || '').trim().slice(0, 80);
      if (!model || seen.has(model)) continue;
      seen.add(model);
      const efforts = Array.isArray(row.efforts) && row.efforts.length
        ? [...row.efforts]
        : ['low', 'medium', 'high', 'xhigh'];
      out.push({
        provider: 'local',
        model,
        efforts,
        tier: 'local',
        local: true,
        ...(Number.isFinite(Number(row.maxContextTokens)) && Number(row.maxContextTokens) >= 1000
          ? { maxContextTokens: Math.floor(Number(row.maxContextTokens)) }
          : {}),
        ...(row.freeSlots !== undefined && row.freeSlots !== null && Number.isFinite(Number(row.freeSlots))
          ? { freeSlots: Math.max(0, Math.floor(Number(row.freeSlots))) }
          : {}),
        ...(row.kvFreeRatio !== undefined && row.kvFreeRatio !== null && Number.isFinite(Number(row.kvFreeRatio))
          ? { kvFreeRatio: Math.max(0, Math.min(1, Number(row.kvFreeRatio))) }
          : {}),
      });
    }
    return out;
  }

  function readGpuRoom(computerId = 'local', pin = null) {
    if (typeof gpuRoom !== 'function') return null;
    try {
      const r = gpuRoom(computerId, pin ? { pin } : {});
      return r && typeof r === 'object' ? r : null;
    } catch {
      return null;
    }
  }

  // A lead set up as TE Orch on one GPU in Agent Launcher keeps to that GPU.
  function leadGpuPin(lead) {
    const url = lead?.te?.gpu?.endpointUrl;
    return typeof url === 'string' && url.trim() ? url.trim() : null;
  }

  function available(computerId = 'local', { installedOverride = null, excludeTeci = false, modelPolicy = 'frontier', pin = null } = {}) {
    const policy = normalizeTeOrchModelPolicy(modelPolicy) || 'frontier';
    if (isLocalOnlyPolicy(policy)) {
      return resolveLocalEntries(computerId, { pin });
    }
    const localEntries = policy === 'mixed' ? resolveLocalEntries(computerId, { pin }) : [];
    const ordered = [];
    if (teloginsStore && typeof teloginsStore.presentAvailableModels === 'function') {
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
          ...(policy === 'mixed' ? { tier: 'frontier', local: false } : {}),
        });
      }
      ordered.push(...[...deduped.values()].sort((a, b) => priorityRank(a.provider) - priorityRank(b.provider)));
    }
    const { apiKey } = getApiConfig();
    const hasTeciApiKey = Boolean(String(apiKey || '').trim());
    if (hasTeciApiKey && !excludeTeci) {
      const resolvedTeci = typeof resolveModel === 'function' ? resolveModel('teci', 'teci-preview') : null;
      const teciEfforts = Array.isArray(resolvedTeci?.efforts) && resolvedTeci.efforts.length
        ? [...resolvedTeci.efforts]
        : ['low', 'medium', 'high'];
      ordered.push({
        provider: 'teci',
        model: resolvedTeci?.id || 'teci-preview',
        efforts: teciEfforts,
        ...(policy === 'mixed' ? { tier: 'frontier', local: false } : {}),
      });
    }
    if (policy === 'mixed' && localEntries.length) {
      ordered.push(...localEntries);
    }
    return ordered;
  }

  function buildStateTe({ computerId = 'local', apiOn = false, installedOverride = null } = {}) {
    const avail = available(computerId, { installedOverride, modelPolicy: 'frontier' });
    const localAvail = resolveLocalEntries(computerId);
    const hasSub = avail.length > 0;
    const hasLocal = localAvail.length > 0;
    const { apiUrl, apiKey } = getApiConfig();
    const hasKey = Boolean(String(apiKey || '').trim());
    const isAvailable = hasSub || hasKey || hasLocal;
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
        modelPolicies: [...TE_ORCH_MODEL_POLICIES],
        defaultModelPolicy: 'frontier',
        hasLocalGpu: hasLocal,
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
      {
        id: TE_INSTANCE_MANAGER_CHOICE_ID,
        label: TE_INSTANCE_MANAGER_LABEL,
        displayName: TE_INSTANCE_MANAGER_LABEL,
        provider: 'te',
        model: TE_INSTANCE_MANAGER_CHOICE_ID,
        efforts: [...TE_INSTANCE_MANAGER_EFFORTS],
        defaultEffort: 'high',
        available: true,
        localOnly: false,
        launchFlow: 'instances',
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

  async function start(computerId = 'local', { mode = 'ACT', effort = 'auto', modelPolicy = 'frontier', fleetMode = 'native', textLength = 0, installedOverride = null } = {}) {
    const effCheck = validateTeOrchEffort(effort);
    if (!effCheck.ok) return effCheck;
    const polCheck = validateTeOrchModelPolicy(modelPolicy);
    if (!polCheck.ok) return polCheck;
    const activePolicy = polCheck.modelPolicy;
    // Turbo is local-only with effort forced to max; no caller override.
    const forcedEffort = activePolicy === 'turbo' ? 'max' : effCheck.effort;
    const twinMode = isTwinFleetMode(fleetMode);
    const avail = available(computerId, { installedOverride, excludeTeci: twinMode, modelPolicy: activePolicy });
    if (!avail.length) {
      if (isLocalOnlyPolicy(activePolicy)) {
        return {
          ok: false,
          error: 'te_orch_no_local_gpu',
          message: `${TE_ORCH_LABEL} (Local) needs a running local or managed GPU. It never falls back to a frontier model.`,
        };
      }
      return {
        ok: false,
        error: 'te_orch_no_subscription',
        message: twinMode
          ? `TECI cannot be used as a Twin. ${TE_ORCH_LABEL} in Twin mode needs an installed frontier CLI subscription (Claude, Codex, Antigravity, or Grok).`
          : `${TE_ORCH_LABEL} needs a ToolsEnabled API key (/accounts) or an installed CLI subscription (Claude, Codex, Antigravity, or Grok).`,
      };
    }
    const room = activePolicy === 'frontier' ? null : readGpuRoom(computerId);
    const res = await decideRemote({
      operation: 'start',
      available: avail,
      mode: mode === 'READ' ? 'READ' : 'ACT',
      teEffort: forcedEffort,
      modelPolicy: activePolicy,
      ...(room ? { gpuRoom: room } : {}),
      textLength,
      fleetMode,
    });
    const d = res.decision;
    if (!d || (isLocalOnlyPolicy(activePolicy) && d.provider !== 'local') || (activePolicy === 'frontier' && d.provider === 'local') || (twinMode && String(d.provider || '').toLowerCase() === 'teci')) {
      return {
        ok: false,
        error: isLocalOnlyPolicy(activePolicy) ? 'te_orch_no_local_gpu' : 'te_orch_no_subscription',
        message: isLocalOnlyPolicy(activePolicy)
          ? `${TE_ORCH_LABEL} (Local) found no eligible local GPU and will never fall back to a frontier model.`
          : (twinMode
            ? `TECI cannot be used as a Twin. ${TE_ORCH_LABEL} found no eligible frontier CLI subscription.`
            : `${TE_ORCH_LABEL} found no eligible CLI subscription.`),
      };
    }
    return {
      ok: true,
      route: { provider: d.provider, model: d.model, effort: activePolicy === 'turbo' ? 'max' : d.effort },
      te: createLeadTeState(forcedEffort, {
        modelPolicy: activePolicy,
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
      ...(d.wait ? { wait: true } : {}),
      authNotice: res.authNotice || null,
    };
  }

  async function beforeTurn(lead, { text = '', mode = 'ACT', effort = null, modelPolicy = null, fleetMode = 'native', blockers = {} } = {}) {
    if (!lead?.te || lead.te.kind !== TE_ORCH_CHOICE_ID) {
      return { action: 'stay', reason: 'not-te-orch' };
    }
    const computerId = lead.computerId || 'local';
    const twinMode = isTwinFleetMode(fleetMode);
    const activePolicy = normalizeTeOrchModelPolicy(modelPolicy ?? lead.te.modelPolicy) || 'frontier';
    const pin = leadGpuPin(lead);
    const avail = available(computerId, { excludeTeci: twinMode, modelPolicy: activePolicy, pin });
    if (!avail.length) {
      return isLocalOnlyPolicy(activePolicy)
        ? { action: 'wait', reason: 'local-gpu-unavailable', message: 'Waiting for a local GPU (TE Orch Local never falls back to Frontier).' }
        : { action: 'wait', reason: 'no-available-account' };
    }

    // Turbo forces effort 'max' on every turn; no caller override.
    const activeTeEffort = activePolicy === 'turbo' ? 'max' : (normalizeTeOrchEffort(effort ?? lead.te.effort) || 'auto');
    const turnMode = mode === 'READ' ? 'READ' : 'ACT';
    const textLength = typeof text === 'string' ? text.length : 0;
    const sess = lead.te.session || {};
    const lastEndMs = sess.lastTurnEndedAt ? Date.parse(sess.lastTurnEndedAt) : NaN;
    const idleMs = Number.isFinite(lastEndMs) ? Math.max(0, now() - lastEndMs) : 0;
    const isFollowUp = Boolean(lead.cliSession?.threadId || (sess.turns || 0) > 0);
    const effortChanged = Boolean(effort && effort !== lead.te.effort);
    const currentProvNormalized = lead.provider === 'custom' ? 'local' : lead.provider;
    const room = activePolicy === 'frontier' ? null : readGpuRoom(computerId, pin);

    const res = await decideRemote({
      operation: 'turn',
      available: avail,
      mode: turnMode,
      teEffort: activeTeEffort,
      modelPolicy: activePolicy,
      ...(room ? { gpuRoom: room } : {}),
      textLength,
      fleetMode,
      effortChanged,
      followUp: isFollowUp,
      priorRotations: lead.te.rotations || 0,
      session: {
        currentProvider: currentProvNormalized,
        currentModel: lead.model,
        currentEffort: lead.effort,
        hasSession: Boolean(lead.cliSession?.threadId || currentProvNormalized === 'local'),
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
      return isLocalOnlyPolicy(activePolicy)
        ? { action: 'wait', reason: 'local-gpu-unavailable', message: 'Waiting for a local GPU (TE Orch Local never falls back to Frontier).', source: res.source, authNotice: res.authNotice || null }
        : { action: 'stay', reason: 'fallback-stay', source: res.source, authNotice: res.authNotice || null };
    }
    if (isLocalOnlyPolicy(activePolicy)) {
      if (d.provider !== 'local') {
        return { action: 'wait', reason: 'local-policy-frontier-blocked', message: 'Waiting for a local GPU (TE Orch Local never falls back to Frontier).', source: res.source, authNotice: res.authNotice || null };
      }
      if (d.wait || d.reasonCode === 'local_wait_no_capacity' || d.reasonCode === 'local_wait_no_room') {
        return { action: 'wait', reason: d.reasonCode || 'local_wait_no_capacity', message: 'Waiting for an open local GPU slot (TE Orch Local never falls back to Frontier).', source: res.source, authNotice: res.authNotice || null };
      }
      // Keep local-policy routes strictly on an available local GPU model ID (never a frontier model string on rollover/retune).
      if (avail.length && (!d.model || !avail.some((e) => e.model === d.model))) {
        d.model = avail[0].model;
      }
    }
    if (activePolicy === 'frontier' && d.provider === 'local') {
      return { action: 'stay', reason: 'frontier-policy-local-blocked', source: res.source, authNotice: res.authNotice || null };
    }
    if (twinMode && String(d.provider || '').toLowerCase() === 'teci') {
      return { action: 'stay', reason: 'teci-twin-not-allowed', source: res.source, authNotice: res.authNotice || null };
    }

    if (d.provider !== currentProvNormalized) {
      const currentStillAvailable = avail.some((e) => e.provider === currentProvNormalized);
      if (currentStillAvailable && (blockers.nativeGoal || blockers.hasActiveWork || blockers.hasOtherOpen)) {
        return { action: 'stay', reason: 'voluntary-move-blocked', source: res.source, authNotice: res.authNotice || null };
      }
      return {
        action: 'move',
        route: { provider: d.provider, model: d.model, effort: activePolicy === 'turbo' ? 'max' : d.effort },
        reason: d.reasonCode,
        source: res.source,
        authNotice: res.authNotice || null,
      };
    }

    if (d.freshSession) {
      return {
        action: 'rollover',
        route: { provider: d.provider, model: d.model, effort: activePolicy === 'turbo' ? 'max' : d.effort },
        reason: d.reasonCode,
        source: res.source,
        authNotice: res.authNotice || null,
      };
    }

    if (d.model !== lead.model || d.effort !== lead.effort || activePolicy === 'turbo') {
      return {
        action: 'retune',
        route: { provider: d.provider, model: d.model, effort: activePolicy === 'turbo' ? 'max' : d.effort },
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

  async function onLimit(lead, picked, { mode = 'ACT', effort = null, modelPolicy = null, fleetMode = 'native' } = {}) {
    if (!picked?.provider) return null;
    const activePolicy = normalizeTeOrchModelPolicy(modelPolicy ?? lead?.te?.modelPolicy) || 'frontier';
    const pickedProv = String(picked.provider || '').trim().toLowerCase() === 'custom' ? 'local' : String(picked.provider || '').trim().toLowerCase();
    if (isLocalOnlyPolicy(activePolicy) && pickedProv !== 'local') return null;
    if (activePolicy === 'frontier' && pickedProv === 'local') return null;
    const twinMode = isTwinFleetMode(fleetMode);
    if (twinMode && pickedProv === 'teci') return null;
    const computerId = lead?.computerId || 'local';
    const allAvail = available(computerId, { excludeTeci: twinMode, modelPolicy: activePolicy, pin: leadGpuPin(lead) }).filter((e) => e.provider === pickedProv);
    const fallbackModel = typeof resolveModel === 'function' ? resolveModel(picked.provider, null) : null;
    const pool = allAvail.length
      ? allAvail
      : (fallbackModel && Array.isArray(fallbackModel.efforts) && fallbackModel.efforts.length
        ? [{ provider: picked.provider, model: fallbackModel.id, efforts: [...fallbackModel.efforts] }]
        : []);
    if (!pool.length) return null;

    const activeTeEffort = activePolicy === 'turbo' ? 'max' : (normalizeTeOrchEffort(effort ?? lead?.te?.effort) || 'auto');
    const room = activePolicy === 'frontier' ? null : readGpuRoom(computerId, leadGpuPin(lead));
    const res = await decideRemote({
      operation: 'limit',
      available: pool,
      mode: mode === 'READ' ? 'READ' : 'ACT',
      teEffort: activeTeEffort,
      modelPolicy: activePolicy,
      ...(room ? { gpuRoom: room } : {}),
      textLength: 0,
      fleetMode,
    });
    if (res.decision?.model && res.decision?.effort) {
      return { model: res.decision.model, effort: activePolicy === 'turbo' ? 'max' : res.decision.effort, source: res.source, authNotice: res.authNotice || null };
    }
    return {
      model: pool[0].model,
      effort: activePolicy === 'turbo' && pool[0].efforts.includes('max') ? 'max' : (pool[0].efforts.includes('high') ? 'high' : pool[0].efforts[0]),
      source: 'local-fallback',
      authNotice: res.authNotice || null,
    };
  }

  async function onStall(lead, { mode = 'READ', fleetMode = 'native', nativeVerified = false, mutationReconciled = false, stallFreshUsed = false } = {}) {
    if (!lead?.te || lead.te.kind !== TE_ORCH_CHOICE_ID) return 'inspect';
    if (stallFreshUsed || mode !== 'READ') return 'inspect';
    const computerId = lead.computerId || 'local';
    const activePolicy = normalizeTeOrchModelPolicy(lead.te.modelPolicy) || 'frontier';
    const avail = available(computerId, { excludeTeci: isTwinFleetMode(fleetMode), modelPolicy: activePolicy, pin: leadGpuPin(lead) });
    if (!avail.length) return 'inspect';
    const room = activePolicy === 'frontier' ? null : readGpuRoom(computerId, leadGpuPin(lead));
    const curProv = lead.provider === 'custom' ? 'local' : lead.provider;
    const res = await decideRemote({
      operation: 'stall',
      available: avail,
      mode: 'READ',
      teEffort: normalizeTeOrchEffort(lead.te.effort) || 'auto',
      modelPolicy: activePolicy,
      ...(room ? { gpuRoom: room } : {}),
      session: {
        currentProvider: curProv,
        currentModel: lead.model,
        currentEffort: lead.effort,
        hasSession: Boolean(lead.cliSession?.threadId || curProv === 'local'),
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
