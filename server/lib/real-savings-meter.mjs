/**
 * real-savings-meter.mjs — Canonical Real-vs-Preview TECI Savings Meter & Telemetry.
 *
 * Strictly enforces:
 *   1. Real measured savings only accrue from confirmed live TECI API responses in `live-cli` mode.
 *      Preview / simulated turns NEVER inflate real dollars, token counts, or offload ratios.
 *   2. Global `n` (`teciNodes`) is strictly 0n whenever TECI API is off.
 *   3. Context-digest savings are valued strictly at avoided frontier INPUT tokens
 *      (`max(0, originalTokens - compressedTokens)`), never double-counted.
 *   4. Fallbacks and escalations record $0.00 saved and 0 frontier tokens saved.
 */

export const FRONTIER_MODEL_RATES = Object.freeze({
  opus: Object.freeze({ inPerM: 15.0, outPerM: 75.0, cachedPerM: 1.5 }),
  astra: Object.freeze({ inPerM: 10.0, outPerM: 40.0, cachedPerM: 2.5 }),
  sol: Object.freeze({ inPerM: 5.0, outPerM: 20.0, cachedPerM: 1.25 }),
  neon: Object.freeze({ inPerM: 2.5, outPerM: 15.0, cachedPerM: 0.625 }),
  sonnet: Object.freeze({ inPerM: 3.0, outPerM: 15.0, cachedPerM: 0.3 }),
  grok: Object.freeze({ inPerM: 3.0, outPerM: 15.0, cachedPerM: 0.3 }),
  fast: Object.freeze({ inPerM: 0.8, outPerM: 4.0, cachedPerM: 0.08 }),
  default: Object.freeze({ inPerM: 8.0, outPerM: 35.0, cachedPerM: 1.0 }),
});

export function utcDayKey(ms = Date.now()) {
  return new Date(ms).toISOString().slice(0, 10);
}

export function estimateTextTokens(text) {
  const raw = String(text ?? '');
  if (!raw) return 0;
  return Math.max(1, Math.ceil(Buffer.byteLength(raw, 'utf8') / 4));
}

export function extractUsageTokens(usage) {
  if (!usage || typeof usage !== 'object') return { inTok: 0, outTok: 0, cachedTok: 0, totalTok: 0 };
  const inTok = Math.max(0, Math.round(Number(usage.prompt_tokens ?? usage.inputTokens ?? 0) || 0));
  const outTok = Math.max(0, Math.round(Number(usage.completion_tokens ?? usage.outputTokens ?? 0) || 0));
  const cachedTok = Math.max(0, Math.round(Number(usage.cachedTokens ?? usage.cache_read_input_tokens ?? usage.cache_read_tokens ?? 0) || 0));
  const explicitTotal = Math.max(0, Math.round(Number(usage.total_tokens ?? usage.totalTokens ?? 0) || 0));
  const totalTok = Math.max(explicitTotal, inTok + outTok);
  return { inTok, outTok, cachedTok, totalTok };
}

export function resolveFrontierModelRates(lead = null, providerHint = null) {
  const model = String(lead?.model || '').toLowerCase();
  const provider = String(providerHint || lead?.provider || '').toLowerCase();
  if (/(?:^|[-_.\s])(?:opus|ultra|o1-pro|gpt-[0-9.]+-pro)(?:$|[-_.\s])/.test(model)) return FRONTIER_MODEL_RATES.opus;
  if (/(?:^|[-_.\s])(?:astra|o3)(?:$|[-_.\s])/.test(model)) return FRONTIER_MODEL_RATES.astra;
  if (/(?:^|[-_.\s])(?:haiku|luna|mini|flash|nano|argon)(?:$|[-_.\s])/.test(model)) return FRONTIER_MODEL_RATES.fast;
  if (/(?:^|[-_.\s])(?:sol|codex|gpt-\d)/.test(model) || provider === 'codex') return FRONTIER_MODEL_RATES.sol;
  if (/(?:^|[-_.\s])(?:neon|carbon|hydrogen|gemini)/.test(model) || provider === 'antigravity' || provider === 'agy' || provider === 'gemini') return FRONTIER_MODEL_RATES.neon;
  if (/(?:^|[-_.\s])sonnet(?:$|[-_.\s])/.test(model) || provider === 'claude') return FRONTIER_MODEL_RATES.sonnet;
  if (/(?:^|[-_.\s])grok/.test(model) || provider === 'grok') return FRONTIER_MODEL_RATES.grok;
  return FRONTIER_MODEL_RATES.default;
}

export function estimateFrontierUsd({
  lead = null,
  provider = null,
  inputTokens = 0,
  outputTokens = 0,
  cachedTokens = 0,
  totalTokens = 0,
  teciPricePerM = 0,
} = {}) {
  const rates = resolveFrontierModelRates(lead, provider);
  const inTok = Math.max(0, Number(inputTokens) || 0);
  const outTok = Math.max(0, Number(outputTokens) || 0);
  const cachedTok = Math.max(0, Number(cachedTokens) || 0);
  const totTok = Math.max(0, Number(totalTokens) || (inTok + outTok));
  let grossUsd = 0;
  if (inTok > 0 || outTok > 0 || cachedTok > 0) {
    grossUsd = (inTok / 1e6) * rates.inPerM + (outTok / 1e6) * rates.outPerM + (cachedTok / 1e6) * rates.cachedPerM;
  } else if (totTok > 0) {
    grossUsd = ((totTok * 0.75) / 1e6) * rates.inPerM + ((totTok * 0.25) / 1e6) * rates.outPerM;
  }
  const teciCostUsd = Math.max(0, Number(teciPricePerM) || 0) > 0 ? (totTok / 1e6) * Number(teciPricePerM) : 0;
  return Math.max(0, grossUsd - teciCostUsd);
}

export function createZeroOffloadMetrics(dayKey = utcDayKey()) {
  return {
    measured: true,
    dayKey,
    totalContracts: 0,
    offloadedContracts: 0,
    frontierContracts: 0,
    offloadPct: 0,
    frontierTokensSavedK: 0,
    frontierTokensSavedM: 0,
    teciTokensIn: 0,
    teciTokensOut: 0,
    localGpuOffloadedTurns: 0,
    todayLocalGpuOffloadedTurns: 0,
    localGpuTokensIn: 0,
    localGpuTokensOut: 0,
    frontierTokensTotal: 0,
    dollarsSavedToday: 0,
    quotaMultiplierX: 1,
    liveTeciCalls: 0,
    liveTeciHits: 0,
    fallbackCalls: 0,
    contextDigestCalls: 0,
    todayContextDigestCalls: 0,
    contextDigestTokensSaved: 0,
    todayContextDigestTokensSaved: 0,
    workflowSubtasksOffloaded: 0,
    todayWorkflowSubtasksOffloaded: 0,
    workflowSubtasksFallback: 0,
    todayWorkflowSubtasksFallback: 0,
    effortDowngrades: 0,
    todayEffortDowngrades: 0,
    kvSpeedupX: null,
    avgTreeSavingsX: null,
    lastMeasuredAt: null,
  };
}

export function hasLegacyDemoMetrics(metrics) {
  if (!metrics || metrics.measured === true) return false;
  if (metrics.kvSpeedupX !== 28.6 || metrics.avgTreeSavingsX !== 1.82 || metrics.quotaMultiplierX !== 1.72) return false;
  const observedFields = ['totalTurns', 'localContracts', 'failClosedContracts',
    'apiTokensIn', 'apiTokensOut', 'cliTokensIn', 'cliTokensOut', 'cliTokensCached',
    'teciTokensIn', 'teciTokensOut', 'lastMeasuredAt'];
  if (observedFields.some((key) => Object.hasOwn(metrics, key))) return false;

  const frontierDelta = metrics.frontierContracts - 737;
  const offloadedDelta = metrics.offloadedContracts - 532;
  return Number.isSafeInteger(frontierDelta) && frontierDelta >= 0
    && Number.isSafeInteger(offloadedDelta) && offloadedDelta >= 0
    && metrics.totalContracts === 1269 + frontierDelta + offloadedDelta;
}

export function migrateOffloadMetrics(metrics, dayKey = utcDayKey()) {
  if (!metrics || hasLegacyDemoMetrics(metrics)) return createZeroOffloadMetrics(dayKey);
  const legacyCount = (value) => Math.max(0, Number(value) || 0);
  const savedK = metrics.frontierTokensSavedK
    ?? metrics.savedTokensK
    ?? legacyCount(metrics.frontierTokensSavedM) * 1000;
  return {
    ...createZeroOffloadMetrics(dayKey),
    ...metrics,
    measured: true,
    teciTokensIn: metrics.teciTokensIn ?? legacyCount(metrics.apiTokensIn),
    teciTokensOut: metrics.teciTokensOut ?? legacyCount(metrics.apiTokensOut),
    frontierTokensTotal: metrics.frontierTokensTotal
      ?? (legacyCount(metrics.cliTokensIn) + legacyCount(metrics.cliTokensOut)),
    frontierTokensSavedK: savedK,
    frontierTokensSavedM: metrics.frontierTokensSavedM ?? savedK / 1000,
    contextDigestCalls: legacyCount(metrics.contextDigestCalls),
    todayContextDigestCalls: legacyCount(metrics.todayContextDigestCalls),
    contextDigestTokensSaved: legacyCount(metrics.contextDigestTokensSaved),
    todayContextDigestTokensSaved: legacyCount(metrics.todayContextDigestTokensSaved),
    workflowSubtasksOffloaded: legacyCount(metrics.workflowSubtasksOffloaded),
    todayWorkflowSubtasksOffloaded: legacyCount(metrics.todayWorkflowSubtasksOffloaded),
    workflowSubtasksFallback: legacyCount(metrics.workflowSubtasksFallback),
    todayWorkflowSubtasksFallback: legacyCount(metrics.todayWorkflowSubtasksFallback),
    effortDowngrades: legacyCount(metrics.effortDowngrades),
    todayEffortDowngrades: legacyCount(metrics.todayEffortDowngrades),
  };
}

export function rollDailyCounters(m, today = utcDayKey()) {
  if (!m || m.dayKey === today) return false;
  m.dayKey = today;
  m.dollarsSavedToday = 0;
  m.todayFrontierUsdSpent = 0;
  m.todayCliStreamUsd = 0;
  m.todayTotalContracts = 0;
  m.todayOffloadedContracts = 0;
  m.todayFrontierContracts = 0;
  m.todayTeciTokens = 0;
  m.todayTeciTokensIn = 0;
  m.todayTeciTokensOut = 0;
  m.todayFrontierTokens = 0;
  m.todayCliStreamTokens = 0;
  m.todayAssistCalls = 0;
  m.todayContextDigestCalls = 0;
  m.todayContextDigestTokensSaved = 0;
  m.todayWorkflowSubtasksOffloaded = 0;
  m.todayWorkflowSubtasksFallback = 0;
  m.todayEffortDowngrades = 0;
  m.todayQuotaMultiplierX = 1;
  m.todayQuotaSavedPct = 0;
  return true;
}

export function recomputeQuotaMultiplier(m) {
  if (!m || typeof m !== 'object') return m;
  const totalOffloadedTokens = Math.max(
    (Number(m.teciTokensIn) || 0) + (Number(m.teciTokensOut) || 0),
    Math.round((Number(m.frontierTokensSavedK) || 0) * 1000),
  );
  const frontierTok = Math.max(Number(m.frontierTokensTotal) || 0, Number(m.todayCliStreamTokens) || 0);
  const allSavedUsd = Math.max(Number(m.dollarsSavedTotal) || 0, Number(m.dollarsSavedToday) || 0);
  const allSpentUsd = Math.max(Number(m.frontierUsdSpentTotal) || 0, Number(m.todayFrontierUsdSpent) || 0, Number(m.todayCliStreamUsd) || 0);

  if (allSpentUsd > 0 && allSavedUsd > 0) {
    m.quotaMultiplierX = Number(((allSpentUsd + allSavedUsd) / allSpentUsd).toFixed(2));
  } else if (frontierTok > 0 && totalOffloadedTokens > 0) {
    m.quotaMultiplierX = Number(((frontierTok + totalOffloadedTokens) / frontierTok).toFixed(2));
  } else if (totalOffloadedTokens > 0) {
    m.quotaMultiplierX = Number((1 + (Number(m.offloadedContracts) || 0) / Math.max(1, Number(m.frontierContracts) || 0)).toFixed(2));
  } else {
    m.quotaMultiplierX = 1;
  }

  const todaySavedUsd = Math.max(0, Number(m.dollarsSavedToday) || 0);
  const todaySpentUsd = Math.max(Number(m.todayFrontierUsdSpent) || 0, Number(m.todayCliStreamUsd) || 0);
  const todayFrontierTok = Math.max(Number(m.todayFrontierTokens) || 0, Number(m.todayCliStreamTokens) || 0);
  const todayTeciTok = Math.max(Number(m.todayTeciTokens) || 0, Number(m.todayContextDigestTokensSaved) || 0);

  if (todaySpentUsd > 0 && todaySavedUsd > 0) {
    m.todayQuotaMultiplierX = Number(((todaySpentUsd + todaySavedUsd) / todaySpentUsd).toFixed(2));
  } else if (todayFrontierTok > 0 && todayTeciTok > 0) {
    m.todayQuotaMultiplierX = Number(((todayFrontierTok + todayTeciTok) / todayFrontierTok).toFixed(2));
  } else if (todayTeciTok > 0) {
    m.todayQuotaMultiplierX = Number((1 + (Number(m.todayOffloadedContracts) || 0) / Math.max(1, Number(m.todayFrontierContracts) || 0)).toFixed(2));
  } else {
    m.todayQuotaMultiplierX = 1;
  }

  if (allSpentUsd + allSavedUsd > 0) {
    m.quotaSavedPct = Number(((allSavedUsd / (allSpentUsd + allSavedUsd)) * 100).toFixed(1));
  } else {
    const allDenom = frontierTok + totalOffloadedTokens;
    m.quotaSavedPct = allDenom > 0 ? Number(((totalOffloadedTokens / allDenom) * 100).toFixed(1)) : 0;
  }
  if (todaySpentUsd + todaySavedUsd > 0) {
    m.todayQuotaSavedPct = Number(((todaySavedUsd / (todaySpentUsd + todaySavedUsd)) * 100).toFixed(1));
  } else {
    const todayDenom = todayFrontierTok + todayTeciTok;
    m.todayQuotaSavedPct = todayDenom > 0 ? Number(((todayTeciTok / todayDenom) * 100).toFixed(1)) : 0;
  }
  return m;
}

/**
 * Build a crisp, honest savings telemetry snapshot for API (`GET /api/savings`), CLI (`teharness savings`),
 * and TUI (`renderOffloadView`). Strictly isolates Preview mode from real measured savings.
 */
export function buildSavingsSnapshot({
  state = {},
  teciPolicy = null,
  activeTeciNodes = 0,
} = {}) {
  const execMode = String(state?.execMode || 'live-cli');
  const isPreview = execMode === 'preview';
  const rawMetrics = state?.offloadPolicy?.metrics || createZeroOffloadMetrics();
  const apiActive = Boolean(teciPolicy ? teciPolicy.apiActive : (state?.teciApiActive ?? state?.teciApiEnabled));
  const savedNodes = Math.max(1, Math.min(256, Math.round(Number(teciPolicy?.savedNodes ?? state?.teciNodesSaved ?? 1) || 1)));
  const effectiveNodes = apiActive
    ? Math.max(0, Math.min(256, Math.round(Number(teciPolicy?.effectiveNodes ?? state?.teciNodes ?? savedNodes) || 0)))
    : 0;
  const activeNodes = apiActive ? Math.max(0, Math.round(Number(activeTeciNodes) || 0)) : 0;

  if (isPreview) {
    return {
      schema: 'teharness.savings.snapshot.v1',
      execMode: 'preview',
      measured: false,
      preview: true,
      realSavingsIsolated: true,
      teciApiActive: apiActive,
      teciApiKeyMissing: Boolean(state?.teciApiKeyMissing),
      teciApiSignupUrl: String(state?.teciApiSignupUrl || 'https://toolsenabled.ai/account/#teci-api'),
      apiStatus: typeof state?.apiStatus === 'string' ? state.apiStatus : null,
      apiAuthError: typeof state?.apiAuthError === 'string' ? state.apiAuthError : null,
      teciApiReachable: typeof state?.teciApiReachable === 'boolean' ? state.teciApiReachable : null,
      teciNodes: effectiveNodes,
      teciNodesSaved: savedNodes,
      teciNodesActive: activeNodes,
      preset: String(state?.activationLayer?.preset || 'auto'),
      policyMode: String(state?.offloadPolicy?.mode || 'auto'),
      real: {
        frontierTokensSaved: 0,
        frontierTokensSavedK: 0,
        todayFrontierTokensSaved: 0,
        contextDigestTokensSaved: 0,
        todayContextDigestTokensSaved: 0,
        contextDigestCalls: 0,
        todayContextDigestCalls: 0,
        offloadPct: 0,
        quotaSavedPct: 0,
        quotaMultiplierX: 1,
        dollarsSavedToday: 0,
        dollarsSavedTotal: 0,
        offloadedContracts: 0,
        frontierContracts: 0,
        totalContracts: 0,
        todayOffloadedContracts: 0,
        todayTotalContracts: 0,
        workflowSubtasksOffloaded: 0,
        todayWorkflowSubtasksOffloaded: 0,
        workflowSubtasksFallback: 0,
        fallbackCalls: 0,
        effortDowngrades: 0,
        avgApiLatencyMs: null,
        lastMeasuredAt: null,
      },
      previewCounters: {
        offloadPct: Number(rawMetrics.offloadPct) || 0,
        dollarsSavedToday: Number(rawMetrics.dollarsSavedToday) || 0,
        quotaMultiplierX: Number(rawMetrics.quotaMultiplierX) || 1,
      },
    };
  }

  const frontierTokensSaved = Math.max(
    Math.round((Number(rawMetrics.frontierTokensSavedK) || 0) * 1000),
    (Number(rawMetrics.teciTokensIn) || 0) + (Number(rawMetrics.teciTokensOut) || 0),
  );
  const todayFrontierTokensSaved = Math.max(
    Number(rawMetrics.todayTeciTokens) || 0,
    Number(rawMetrics.todayContextDigestTokensSaved) || 0,
  );
  const quotaSavedPct = typeof rawMetrics.todayQuotaSavedPct === 'number'
    ? rawMetrics.todayQuotaSavedPct
    : (Number(rawMetrics.quotaSavedPct) || 0);
  const quotaMultiplierX = typeof rawMetrics.todayQuotaMultiplierX === 'number'
    ? rawMetrics.todayQuotaMultiplierX
    : (Number(rawMetrics.quotaMultiplierX) || 1);
  const offloadPct = typeof rawMetrics.todayOffloadPct === 'number'
    ? rawMetrics.todayOffloadPct
    : (Number(rawMetrics.offloadPct) || 0);

  return {
    schema: 'teharness.savings.snapshot.v1',
    execMode: 'live-cli',
    measured: true,
    preview: false,
    realSavingsIsolated: true,
    teciApiActive: apiActive,
    teciApiKeyMissing: Boolean(state?.teciApiKeyMissing),
    teciApiSignupUrl: String(state?.teciApiSignupUrl || 'https://toolsenabled.ai/account/#teci-api'),
    apiStatus: typeof state?.apiStatus === 'string' ? state.apiStatus : null,
    apiAuthError: typeof state?.apiAuthError === 'string' ? state.apiAuthError : null,
    teciApiReachable: typeof state?.teciApiReachable === 'boolean' ? state.teciApiReachable : null,
    teciNodes: effectiveNodes,
    teciNodesSaved: savedNodes,
    teciNodesActive: activeNodes,
    preset: String(state?.activationLayer?.preset || 'auto'),
    policyMode: String(state?.offloadPolicy?.mode || 'auto'),
    real: {
      frontierTokensSaved,
      frontierTokensSavedK: Number((frontierTokensSaved / 1000).toFixed(3)),
      todayFrontierTokensSaved,
      contextDigestTokensSaved: Math.max(0, Number(rawMetrics.contextDigestTokensSaved) || 0),
      todayContextDigestTokensSaved: Math.max(0, Number(rawMetrics.todayContextDigestTokensSaved) || 0),
      contextDigestCalls: Math.max(0, Number(rawMetrics.contextDigestCalls) || 0),
      todayContextDigestCalls: Math.max(0, Number(rawMetrics.todayContextDigestCalls) || 0),
      offloadPct: Number(offloadPct) || 0,
      quotaSavedPct: Number(quotaSavedPct) || 0,
      quotaMultiplierX: Math.max(1, Number(quotaMultiplierX) || 1),
      dollarsSavedToday: Number(rawMetrics.dollarsSavedToday) || 0,
      dollarsSavedTotal: Number(rawMetrics.dollarsSavedTotal ?? rawMetrics.dollarsSavedToday) || 0,
      offloadedContracts: Math.max(0, Number(rawMetrics.offloadedContracts) || 0),
      frontierContracts: Math.max(0, Number(rawMetrics.frontierContracts) || 0),
      totalContracts: Math.max(0, Number(rawMetrics.totalContracts) || 0),
      todayOffloadedContracts: Math.max(0, Number(rawMetrics.todayOffloadedContracts) || 0),
      todayTotalContracts: Math.max(0, Number(rawMetrics.todayTotalContracts) || 0),
      workflowSubtasksOffloaded: Math.max(0, Number(rawMetrics.workflowSubtasksOffloaded) || 0),
      todayWorkflowSubtasksOffloaded: Math.max(0, Number(rawMetrics.todayWorkflowSubtasksOffloaded) || 0),
      workflowSubtasksFallback: Math.max(0, Number(rawMetrics.workflowSubtasksFallback) || 0),
      fallbackCalls: Math.max(0, Number(rawMetrics.fallbackCalls) || 0),
      effortDowngrades: Math.max(0, Number(rawMetrics.effortDowngrades) || 0),
      avgApiLatencyMs: typeof rawMetrics.avgApiLatencyMs === 'number' ? rawMetrics.avgApiLatencyMs : null,
      lastMeasuredAt: rawMetrics.lastMeasuredAt || null,
    },
  };
}

export function fmtCompactTokens(n) {
  const v = Math.max(0, Math.round(Number(n) || 0));
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return `${v}`;
}

export function formatCliSavingsStatus(snapshot, { json = false } = {}) {
  if (json) return JSON.stringify(snapshot, null, 2);
  if (!snapshot || typeof snapshot !== 'object') return 'TECI Savings: unavailable';
  const r = snapshot.real || {};
  const signupUrl = snapshot.teciApiSignupUrl || 'https://toolsenabled.ai/account/#teci-api';
  const nodeLine = (snapshot.apiAuthError === 'invalid-key' || snapshot.apiStatus === 'invalid-key')
    ? `INVALID KEY (rejected/revoked — refresh free key at ${signupUrl})`
    : (!snapshot.teciApiActive && (snapshot.teciApiKeyMissing || snapshot.apiStatus === 'key-required'))
        ? `KEY REQUIRED (0n · free key at ${signupUrl})`
        : (snapshot.teciApiActive && (snapshot.teciApiReachable === false || snapshot.apiStatus === 'offline-fallback'))
            ? `UNREACHABLE (0/${snapshot.teciNodes}n · endpoint offline, falling back to frontier CLI)`
            : (snapshot.teciApiActive
                ? `ON (${snapshot.teciNodesActive}/${snapshot.teciNodes}n active · preset ${snapshot.preset})`
                : `OFF (0n · saved ${snapshot.teciNodesSaved}n)`);
  if (snapshot.preview) {
    return [
      'TEHarness Savings Status [PREVIEW — simulated mode, real savings isolated at $0.00]',
      `  TECI API:           ${nodeLine}`,
      '  Real Measured:      0 tok saved · 0% offloaded · $0.00 today (live-cli only)',
    ].join('\n');
  }
  const latPart = typeof r.avgApiLatencyMs === 'number' ? ` · avg ${r.avgApiLatencyMs}ms` : '';
  return [
    'TEHarness Real Savings Status [LIVE MEASURED]',
    `  TECI API:           ${nodeLine}${latPart}`,
    `  Frontier Saved:     ${fmtCompactTokens(r.todayFrontierTokensSaved)} tok today (${fmtCompactTokens(r.frontierTokensSaved)} total) · $${Number(r.dollarsSavedToday || 0).toFixed(2)} today`,
    `  Offload & Quota:    ${Number(r.offloadPct || 0).toFixed(1)}% offloaded (${r.todayOffloadedContracts ?? r.offloadedContracts}/${r.todayTotalContracts ?? r.totalContracts}) · ${Number(r.quotaSavedPct || 0).toFixed(1)}% quota preserved · ${Number(r.quotaMultiplierX || 1).toFixed(2)}x reach`,
    `  Workflow & Digest:  ${r.workflowSubtasksOffloaded || 0} subtasks offloaded (${r.workflowSubtasksFallback || 0} fallback) · ${fmtCompactTokens(r.todayContextDigestTokensSaved || r.contextDigestTokensSaved)} digest tok saved (${r.contextDigestCalls || 0} calls) · ${r.effortDowngrades || 0} effort trims`,
  ].join('\n');
}

export function formatCompactSavingsTelemetry(snapshot) {
  if (!snapshot || snapshot.preview) return 'Preview mode (real savings isolated: $0.00)';
  const r = snapshot.real || {};
  const nodes = snapshot.teciApiActive
    ? `${snapshot.teciNodesActive}/${snapshot.teciNodes}n`
    : '0n (OFF)';
  const dig = (r.todayContextDigestTokensSaved || 0) > 0
    ? ` · digest -${fmtCompactTokens(r.todayContextDigestTokensSaved)} tok`
    : '';
  const wf = (r.workflowSubtasksOffloaded || 0) > 0
    ? ` · wf ${r.workflowSubtasksOffloaded} offloaded`
    : '';
  const eff = (r.effortDowngrades || 0) > 0
    ? ` · ${r.effortDowngrades} effort trims`
    : '';
  return `TECI ${nodes} · ${fmtCompactTokens(r.todayFrontierTokensSaved)} tok saved · ${Number(r.quotaSavedPct || 0).toFixed(1)}% quota preserved${dig}${wf}${eff}`;
}
