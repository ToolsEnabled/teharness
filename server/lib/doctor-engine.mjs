/**
 * doctor-engine.mjs — Always-On Autonomous Doctor & Health Supervisor for TEHarness.
 *
 * Implements a clear, non-overlapping 3-role Doctor architecture built for production rollouts:
 *   1. Lead Doctor & Big Brother (`lead-doctor`):
 *      - Monitors active Lead turns strictly by progress inactivity (`lastActivityAt`), never
 *        interrupting healthy long-running turns; detects stale asks & failed workers; performs
 *        bounded strong-tier CLI agent escalation when deterministic healing is insufficient.
 *   2. TELogins Route & Driver Watchdog (`route-doctor`):
 *      - Enforces strong current-generation TELogins model tiers across all 4 CLI providers
 *        (never downgrading to legacy or worker-only models); manages per-provider cooldown
 *        circuit-breakers & automatic failover; suppresses noisy single-provider outages
 *        whenever another healthy lead provider exists (Lean DoctorSupervisorPolicy).
 *   3. Runtime & Store Integrity Guard (`host-doctor`):
 *      - Watches crash-safe store health, host memory/CPU pressure, and child hygiene while
 *        strictly respecting storage boundaries (zero disk alerts/actions unless storageOffloadEnabled).
 *
 * All journal entries, stats, and provider cooldowns persist through the harness crash-safe store.
 */
import { isAccountExhaustionText, parseResetTime } from './subscription-limits.mjs';
import { DEFAULT_MAX_TIMEOUT_CONTINUATIONS, parseMaxContinuations } from './turn-defaults.mjs';
import { UNKNOWN_RESET_PROBE_MS } from './subscription-continuation.mjs';
import crypto from 'node:crypto';
import os from 'node:os';
import { formatProviderWaitDuration } from './lead-watchdog.mjs';

import { scrubSecrets } from './safety-guard.mjs';

export const DOCTOR_MODEL_TIERS = Object.freeze({
  claude: Object.freeze({
    provider: 'claude',
    preferredModels: Object.freeze(['claude-opus-5-5', 'claude-fable-5-2']),
    preferredEfforts: Object.freeze(['xhigh', 'high']),
    fallbackModel: 'claude-opus-5-5',
    fallbackEffort: 'xhigh',
  }),
  codex: Object.freeze({
    provider: 'codex',
    preferredModels: Object.freeze(['gpt-6.2-sol', 'gpt-6.2-astra']),
    preferredEfforts: Object.freeze(['xhigh', 'high']),
    fallbackModel: 'gpt-6.2-sol',
    fallbackEffort: 'xhigh',
  }),
  antigravity: Object.freeze({
    provider: 'antigravity',
    preferredModels: Object.freeze(['gemini-4-neon-xhigh', 'gemini-4-carbon-high', 'gemini-4-neon-high']),
    preferredEfforts: Object.freeze([]),
    fallbackModel: 'gemini-4-neon-xhigh',
    fallbackEffort: null,
  }),
  grok: Object.freeze({
    provider: 'grok',
    preferredModels: Object.freeze(['grok-4.7']),
    preferredEfforts: Object.freeze(['xhigh', 'high']),
    fallbackModel: 'grok-4.7',
    fallbackEffort: 'xhigh',
  }),
});

export const DOCTOR_ROLES = Object.freeze([
  Object.freeze({
    id: 'lead-doctor',
    shortName: 'Lead',
    title: 'Lead Doctor & Big Brother',
    scope: 'Active Leads, silent/hung turn recovery, stale asks, failed workers, and strong-tier diagnostic escalation.',
    mandate: 'Run alongside active Leads, unblock stalled work, fix root causes permanently, and never punt actionable failures.',
    authority: Object.freeze([
      'Detect genuinely silent/hung runs via progress inactivity (lastActivityAt) and cleanly cancel stuck runs',
      'Flag stale unresolved asks and failed workers on the shared board and Doctor journal',
      'Escalate persistent unhealed failures to a strong current-generation TELogins CLI Doctor session (live-cli mode)',
    ]),
    hardBoundaries: Object.freeze([
      'Never interrupt a healthy Lead turn that has recent streaming activity',
      'Never downgrade Doctor or Lead execution to legacy or worker-only models',
      'Never rewrite user git history or delete user files',
    ]),
    alertPrefixes: Object.freeze([
      'STALLED_LEAD',
      'UNRESOLVED_ASK_STALE',
      'LEADS_CHECK_ERROR',
      'ESCALATION_FAILED',
      'WORKER_RESTART_UNRECOVERED',
      'FLEET_CONTRACT_UNRECOVERED',
      'FLEET_HUB_DOWN',
    ]),
  }),
  Object.freeze({
    id: 'route-doctor',
    shortName: 'Route',
    title: 'TELogins Route & Driver Watchdog',
    scope: 'Local TELogins CLI drivers (claude, codex, antigravity, grok), strong model-tier policy, and failover circuit-breakers.',
    mandate: 'Keep a healthy current-generation strong route available at all times with automatic limit-aware failover and noise suppression.',
    authority: Object.freeze([
      'Re-probe unhealthy local CLI drivers automatically via Local TELogins',
      'Enforce strong current-generation model tiers and reject legacy/worker-only model IDs',
      'Apply bounded cooldowns on quota/rate-limit failures and rotate cleanly to the next healthy provider',
      'Suppress single-provider exhaustion noise whenever another healthy lead provider exists',
    ]),
    hardBoundaries: Object.freeze([
      'Never read, copy, print, or transmit OAuth tokens, cookies, or API keys',
      'Never modify user CLI login files or account bindings on disk',
      'Never silently fall back to deprecated or low-capability models',
    ]),
    alertPrefixes: Object.freeze(['DRIVER_UNHEALTHY', 'PROVIDER_EXHAUSTED', 'SINGLE_PROVIDER_UNAVAILABLE', 'TELOGINS_CHECK_ERROR']),
  }),
  Object.freeze({
    id: 'host-doctor',
    shortName: 'Host',
    title: 'Runtime & Store Integrity Guard',
    scope: 'Crash-safe state store health, host memory/load safety margins, and orphaned runtime hygiene.',
    mandate: 'Protect harness state integrity and runtime stability without interfering with user storage or unrelated workloads.',
    authority: Object.freeze([
      'Verify crash-safe atomic store health on every watchdog cycle and raise immediate alerts on persistence errors',
      'Monitor host memory pressure and CPU load margins for safe local execution',
      'Persist Doctor journal, health counters, and cooldown state atomically across restarts',
    ]),
    hardBoundaries: Object.freeze([
      'Never monitor, alert on, move, or prune user disk space unless storageOffloadEnabled is explicitly enabled',
      'Never restart or kill active healthy Lead processes during normal operation',
      'Never depend on external cloud control planes or secondary workstations',
    ]),
    alertPrefixes: Object.freeze(['STORE_ERROR', 'HIGH_MEMORY_PRESSURE', 'HOST_CHECK_ERROR', 'STORE_CHECK_ERROR']),
  }),
]);

const LEAD_PROVIDER_ORDER = Object.freeze(['claude', 'codex', 'antigravity', 'grok']);
const STRONG_EFFORTS = new Set(['high', 'xhigh', 'max']);
const VALID_MODEL_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/;

const DISALLOWED_MODEL_PATTERNS = Object.freeze([
  /^claude-opus-5$/,
  /^claude-opus-4(?:\b|[-.])/,
  /^claude-(?:sonnet|haiku)-/,
  /^claude-mythos-/,
  /^gpt-5(?:\.|-)/,
  /^gpt-6(?:-astra|-sol|-luna)$/,
  /^gpt-6\.1-(?:sol|terra)$/,
  /^gpt-daybreak-/,
  /^gemini-3(?:\.0)?-flash/,
  /^gemini-3\.8-flash/,
  /^gemini-4-flash/,
  /^gemini-4-hydrogen/,
  /^gemini-4-argon/,
  /^grok-4\.(?:5|6)(?:\b|[-.])/,
  /^grok-4\.7-build-fast$/,
]);

const AUTH_ERROR_RE = /(unauthorized|invalid[_ -]?api[_ -]?key|authentication failed|not logged in|please login|expired token|http\s*401|http\s*403)/i;
const EXPLICIT_WAIT_TOOL_RE = /^(?:schedule|swarm_wait|wait|sleep|timer|delay|wait_for_[a-z0-9_]+|worker_wait|workstation_task|workstation_run|fleet_wait|agent_wait|task_wait|invoke_subagent|run_workflow|mcp__[a-z0-9_-]+__(?:schedule|wait|sleep|timer|swarm_wait|wait_for_[a-z0-9_]+|worker_wait|workstation_task|workstation_run|fleet_wait|agent_wait|task_wait))$/i;
const WAIT_DURATION_TEXT_RE = /\b(?:duration(?:_?seconds)?|seconds|timeout(?:_?sec)?|wait(?:_?sec)?)\b["']?\s*[:=]\s*(\d+)\b/i;

export function normalizeDoctorProvider(raw) {
  const key = String(raw || '').trim().toLowerCase();
  if (key === 'gemini' || key === 'agy') return 'antigravity';
  if (Object.hasOwn(DOCTOR_MODEL_TIERS, key)) return key;
  return null;
}

export function isDisallowedDoctorModel(modelId) {
  if (typeof modelId !== 'string' || !VALID_MODEL_RE.test(modelId)) return true;
  return DISALLOWED_MODEL_PATTERNS.some((re) => re.test(modelId));
}

export function classifyDoctorFailure(errorText = '', nowMs = Date.now()) {
  const text = scrubSecrets(String(errorText || '')).trim();
  if (isAccountExhaustionText(text)) {
    const { resetsAt } = parseResetTime(text, { nowMs });
    const remainingSec = Math.ceil((Date.parse(resetsAt) - nowMs) / 1000);
    const cooldownSec = remainingSec > 0 ? Math.max(30, remainingSec + 15) : UNKNOWN_RESET_PROBE_MS / 1000;
    return {
      kind: 'usage-limit',
      retryableOnFailover: true,
      cooldownSec,
      summary: text.slice(0, 180) || 'Provider usage/rate limit reached',
    };
  }
  if (AUTH_ERROR_RE.test(text)) {
    return {
      kind: 'auth-error',
      retryableOnFailover: true,
      cooldownSec: 1800,
      summary: text.slice(0, 180) || 'Provider authentication error',
    };
  }
  return {
    kind: 'runtime-error',
    retryableOnFailover: true,
    cooldownSec: 300,
    summary: text.slice(0, 180) || 'Doctor provider runtime error',
  };
}

export function resolveDoctorModelTier(providerRaw, { customTiers = null, availableModels = null } = {}) {
  const provider = normalizeDoctorProvider(providerRaw);
  if (!provider) {
    throw new Error(`Unsupported Doctor provider: ${String(providerRaw)}`);
  }
  const base = DOCTOR_MODEL_TIERS[provider];
  const override = customTiers && typeof customTiers === 'object' ? customTiers[provider] : null;

  const preferredModels = (Array.isArray(override?.preferredModels) && override.preferredModels.length
    ? override.preferredModels
    : [...base.preferredModels]
  ).filter((m, idx, arr) => !isDisallowedDoctorModel(m) && arr.indexOf(m) === idx);

  const preferredEfforts = (Array.isArray(override?.preferredEfforts)
    ? override.preferredEfforts
    : [...base.preferredEfforts]
  ).filter((e, idx, arr) => STRONG_EFFORTS.has(e) && arr.indexOf(e) === idx);

  const candidates = preferredModels.length ? preferredModels : [...base.preferredModels];
  const efforts = preferredEfforts.length ? preferredEfforts : [...base.preferredEfforts];

  if (Array.isArray(availableModels) && availableModels.length > 0) {
    const availSet = new Set(availableModels.filter((m) => typeof m === 'string'));
    const chosen = candidates.find((m) => (
      availSet.has(m)
      || (provider === 'antigravity' && availSet.has(m.replace(/-(?:minimal|low|medium|high|xhigh|max|ultra)$/i, '')))
    ));
    if (chosen) {
      return {
        provider,
        model: chosen,
        effort: efforts[0] ?? base.fallbackEffort,
        source: 'telogins-local-catalog',
        verifiedInCatalog: true,
      };
    }
  }

  const fallbackModel = !isDisallowedDoctorModel(override?.fallbackModel)
    ? override.fallbackModel
    : candidates[0];
  const fallbackEffort = override?.fallbackEffort === null
    ? null
    : (STRONG_EFFORTS.has(override?.fallbackEffort) ? override.fallbackEffort : (efforts[0] ?? base.fallbackEffort));

  return {
    provider,
    model: fallbackModel,
    effort: fallbackEffort,
    source: 'telogins-strong-policy',
    verifiedInCatalog: false,
  };
}

function selectDoctorProviderAccount(accounts, provider) {
  const enabled = accounts.filter((a) => a && (a.provider === provider || normalizeDoctorProvider(a.provider) === provider) && a.enabled !== false);
  if (!enabled.length) return null;
  const localEnabled = enabled.filter((a) => !a.computerId || a.computerId === 'local');
  const pool = localEnabled.length ? localEnabled : enabled;
  const isHealthy = (a) => (
    a.health === 'healthy'
    && !a.isLimited
    && !a.needsSignIn
    && a.catalog?.status !== 'unavailable'
  );
  return pool.find((a) => isHealthy(a) && !a.fallbackOnly && !a.lastResort)
    || pool.find((a) => isHealthy(a))
    || enabled.find((a) => isHealthy(a) && !a.fallbackOnly && !a.lastResort)
    || enabled.find((a) => isHealthy(a))
    || pool[0];
}

export function resolveAllDoctorModelTiers({ teloginsSnapshot = null, customTiers = null } = {}) {
  const clis = teloginsSnapshot?.detectedClis || {};
  const accounts = Array.isArray(teloginsSnapshot?.accounts) ? teloginsSnapshot.accounts : [];
  const out = {};
  for (const provider of LEAD_PROVIDER_ORDER) {
    const tier = resolveDoctorModelTier(provider, { customTiers });
    const cli = clis[provider] || (provider === 'antigravity' ? (clis.agy || clis.gemini || {}) : {});
    const acct = selectDoctorProviderAccount(accounts, provider);
    out[provider] = {
      ...tier,
      cliInstalled: Boolean(cli.installed),
      cliHealthy: Boolean(cli.healthy ?? cli.installed),
      cliVersion: cli.version || null,
      accountEnabled: Boolean(acct ? acct.enabled !== false : false),
      accountHealth: acct?.health || (cli.installed ? 'healthy' : 'cli-not-found'),
    };
  }
  return out;
}

// ---------------------------------------------------------------------------
// Lean-verified DoctorSupervisorPolicy semantics (pure, side-effect free)
// ---------------------------------------------------------------------------

const DISK_ALERT_RE = /DISK|SPACE|STORAGE|INODE/i;
const IO_PSI_ALERT_RE = /IO_PSI/i;
const SOLE_PROVIDER_EXHAUSTED_RE = /SOLE_ACCOUNT_CRITICAL|PROVIDER_EXHAUSTED|CODEX_SOLE_ACCOUNT|SINGLE_PROVIDER_UNAVAILABLE/i;
const ENGINE_STALL_RE = /ENGINE_STALL|ENGINE_DOWN|ENGINE_UNREACHABLE|STALLED_LEAD/i;
const ENGINE_DEGRADED_RE = /ENGINE_ROUTE_DEGRADED|DRIVER_UNHEALTHY/i;
const FLEET_STALL_RE = /FLEET_.*STALL|FLEET_DOWN|FLEET_TIMEOUT|BLOCKED_TURN|UNRESOLVED_ASK_STALE/i;
const LOCAL_APP_DOWN_RE = /LOCAL_APP_DOWN|LOCAL_APP_STALL|STORE_CORRUPT|STORE_ERROR/i;
const RELEASE_PIPELINE_FAILED_RE = /RELEASE_PIPELINE_FAILED/i;
const POOL_BLOAT_RE = /POOL_BLOAT|HIGH_MEMORY_PRESSURE/i;
const WATCHDOG_STALE_RE = /WATCHDOG_(?:STALE|UNREADABLE)/i;
const WORKER_RECOVERY_ALERT_RE = /WORKER_RESTART_UNRECOVERED|FLEET_CONTRACT_UNRECOVERED|FLEET_HUB_DOWN/i;

export function alertKey(alert) {
  return String(alert || '').split(':', 1)[0].trim();
}

export function classifyAlertKind(alert) {
  const key = alertKey(alert);
  if (DISK_ALERT_RE.test(key)) return 'disk';
  if (IO_PSI_ALERT_RE.test(key)) return 'ioPsi';
  if (SOLE_PROVIDER_EXHAUSTED_RE.test(key)) return 'soleProviderExhausted';
  if (WORKER_RECOVERY_ALERT_RE.test(key)) return 'workerRecovery';
  if (ENGINE_STALL_RE.test(key)) return 'engineStall';
  if (ENGINE_DEGRADED_RE.test(key)) return 'engineDegraded';
  if (FLEET_STALL_RE.test(key)) return 'fleetStall';
  if (LOCAL_APP_DOWN_RE.test(key)) return 'localAppDown';
  if (RELEASE_PIPELINE_FAILED_RE.test(key)) return 'releasePipelineFailed';
  if (POOL_BLOAT_RE.test(key)) return 'poolBloat';
  if (WATCHDOG_STALE_RE.test(key)) return 'watchdogStale';
  return 'other';
}

export function alertActionable({ kind, storageOffloadEnabled = false, leadRouteAvailable = true }) {
  if (kind === 'disk' || kind === 'ioPsi') return Boolean(storageOffloadEnabled);
  if (kind === 'soleProviderExhausted') return !Boolean(leadRouteAvailable);
  return true;
}

export function partitionDoctorAlerts(alerts, { storageOffloadEnabled = false, leadRouteAvailable = true } = {}) {
  const actionable = [];
  const suppressed = [];
  for (const raw of alerts || []) {
    const text = String(raw);
    const kind = classifyAlertKind(text);
    if (alertActionable({ kind, storageOffloadEnabled, leadRouteAvailable })) {
      actionable.push(text);
    } else {
      suppressed.push({ alert: text, kind });
    }
  }
  return { actionable, suppressed };
}

export function decideWakeAction({
  doctorAlive = true,
  doctorBusy = false,
  manualWakeRequested = false,
  hasNewActionableAlert = false,
  hasBlockedWork = false,
  noLeadDue = false,
  hasActiveWork = false,
  workNudgeDue = false,
} = {}) {
  if (!doctorAlive) return 'stayQuiet';
  if (doctorBusy) return 'skipBusy';
  if (manualWakeRequested) return 'wakeManual';
  if (hasNewActionableAlert) return 'wakeUrgentAlert';
  if (hasBlockedWork) return 'wakeBlocked';
  if (noLeadDue) return 'wakeNoLead';
  if (hasActiveWork && workNudgeDue) return 'wakeWorkAssist';
  return 'stayQuiet';
}

export function accountTier({
  healthy = false,
  limitReached = false,
  excluded = false,
  coolingDown = false,
  usageKnown = true,
  isPersonalFallback = false,
} = {}) {
  if (!healthy || limitReached || excluded || coolingDown) return 0;
  if (!isPersonalFallback) return usageKnown ? 1 : 2;
  return usageKnown ? 3 : 4;
}

export function defaultDoctorPolicy() {
  return {
    enabled: true,
    autoHeal: true,
    resumeStalledLeads: true,
    maxTurnTimeoutContinuations: DEFAULT_MAX_TIMEOUT_CONTINUATIONS,
    autoEscalate: false,
    storageOffloadEnabled: false,
    preferredProvider: 'auto',
    stallThresholdSec: 300,
    providerWaitTimeoutSec: 1200,
    openToolTimeoutSec: 1800,
    askStaleSec: 300,
    nudgeIntervalSec: 600,
    watchdogIntervalMs: 15000,
    escalationTimeoutMs: 60000,
  };
}

export function buildDoctorEscalationPrompt({ role, reason, alerts = [], checks = {}, route = null }) {
  const roleDef = DOCTOR_ROLES.find((r) => r.id === role) || DOCTOR_ROLES[0];
  const lines = [
    `You are acting in the TEHarness ${roleDef.title} (${roleDef.id}) role.`,
    `Mandate: ${roleDef.mandate}`,
    `Scope: ${roleDef.scope}`,
    `Hard boundaries: ${roleDef.hardBoundaries.join('; ')}.`,
    `Active strong route: ${route ? `${route.provider}:${route.model}${route.effort ? ` (${route.effort})` : ''}` : 'auto'}.`,
    `Trigger reason: ${reason}`,
    `Actionable alerts (${alerts.length}): ${alerts.length ? alerts.join(' | ') : 'none'}.`,
    `Live checks: storeHealthy=${checks.storeHealthy !== false}, installedClis=${checks.installedClis ?? 0}, healthyProviders=[${(checks.healthyLeadProviders || []).join(', ')}], activeRuns=${checks.activeRunsCount ?? 0}, stalledLeads=[${(checks.stalledLeads || []).join(', ')}], failedWorkers=${checks.failedWorkersCount ?? 0}.`,
    'Provide a concise, actionable root-cause diagnosis and concrete next verification or remediation steps without mutating unrelated user data.',
  ];
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Autonomous Doctor Engine for TEHarness (Durable, Multi-Role, Failover-Ready)
// ---------------------------------------------------------------------------

export function createDoctorEngine({
  getState,
  teloginsStore,
  store,
  apiClient,
  getActiveRuns = () => new Map(),
  probeDrivers = null,
  runDoctorAgent = null,
  getWorkerRecoveryReport = null,
  verifyWorkerRecovery = null,
  checkFleetHealthAndRecover = null,
  getFleetSummary = null,
  nowMsFn = () => Date.now(),
  onStateChange = () => {},
  onJournalEntry = () => {},
  onBoardNote = null,
} = {}) {
  let busy = false;
  let timer = null;
  let activeEscalationAbort = null;
  let lastActionableSet = new Set();
  let lastChecks = {};
  let activeAlerts = [];
  let suppressedAlerts = [];
  let leadRouteAvailable = true;
  let activeRoute = null;
  let failoverChain = [];

  function nowIso() {
    return new Date(nowMsFn()).toISOString();
  }

  function ensurePersistedState() {
    const st = getState();
    if (!st.doctorState || typeof st.doctorState !== 'object') {
      st.doctorState = {
        stats: { totalChecks: 0, totalWakes: 0, totalRemediations: 0, totalEscalations: 0 },
        cooldowns: {},
        lastCheckAt: null,
        lastWakeAt: null,
        lastWakeReason: null,
        lastEscalationAt: null,
        lastEscalationSummary: null,
        recentJournal: [],
      };
    }
    const ds = st.doctorState;
    if (!ds.stats || typeof ds.stats !== 'object') {
      ds.stats = { totalChecks: 0, totalWakes: 0, totalRemediations: 0, totalEscalations: 0 };
    }
    for (const k of ['totalChecks', 'totalWakes', 'totalRemediations', 'totalEscalations']) {
      if (!Number.isFinite(ds.stats[k])) ds.stats[k] = 0;
    }
    if (!ds.cooldowns || typeof ds.cooldowns !== 'object') ds.cooldowns = {};
    if (!Array.isArray(ds.recentJournal)) ds.recentJournal = [];
    return ds;
  }

  function getPolicy() {
    const st = getState();
    const defaults = defaultDoctorPolicy();
    if (!st.doctorPolicy || typeof st.doctorPolicy !== 'object') {
      st.doctorPolicy = { ...defaults };
    }
    return {
      ...defaults,
      ...st.doctorPolicy,
    };
  }

  function pruneExpiredCooldowns() {
    const ds = ensurePersistedState();
    const now = nowMsFn();
    for (const [prov, entry] of Object.entries(ds.cooldowns)) {
      const untilMs = Date.parse(entry?.until || '');
      if (!Number.isFinite(untilMs) || untilMs <= now) {
        delete ds.cooldowns[prov];
      }
    }
    return ds.cooldowns;
  }

  function recordProviderCooldown(provider, errorText) {
    const prov = normalizeDoctorProvider(provider);
    if (!prov) return null;
    const ds = ensurePersistedState();
    const now = nowMsFn();
    const info = classifyDoctorFailure(errorText, now);
    const until = new Date(now + info.cooldownSec * 1000).toISOString();
    ds.cooldowns[prov] = {
      provider: prov,
      kind: info.kind,
      reason: info.summary,
      until,
      recordedAt: new Date(now).toISOString(),
    };
    return ds.cooldowns[prov];
  }

  function clearCooldowns(provider = null) {
    const ds = ensurePersistedState();
    if (provider) {
      const prov = normalizeDoctorProvider(provider);
      if (prov) delete ds.cooldowns[prov];
    } else {
      ds.cooldowns = {};
    }
    onStateChange();
    return getSnapshot();
  }

  function appendJournal({ kind = 'check', role = 'lead-doctor', summary, details = [], route = null, remediated = false }) {
    const ds = ensurePersistedState();
    const entry = {
      id: `doc_${crypto.randomBytes(4).toString('hex')}`,
      at: nowIso(),
      kind,
      role,
      summary: scrubSecrets(String(summary || '')).slice(0, 260),
      details: (details || []).slice(0, 8).map((d) => scrubSecrets(String(d)).slice(0, 220)),
      route: route ? { provider: route.provider, model: route.model, effort: route.effort } : null,
      remediated: Boolean(remediated),
    };
    ds.recentJournal.unshift(entry);
    if (ds.recentJournal.length > 40) ds.recentJournal.length = 40;
    onJournalEntry(entry);
    return entry;
  }

  function buildFailoverChain(teloginsSnap, policy) {
    const tiers = resolveAllDoctorModelTiers({ teloginsSnapshot: teloginsSnap });
    const cooldowns = pruneExpiredCooldowns();
    const preferred = normalizeDoctorProvider(policy.preferredProvider);
    const order = preferred
      ? [preferred, ...LEAD_PROVIDER_ORDER.filter((p) => p !== preferred)]
      : [...LEAD_PROVIDER_ORDER];

    const chain = order.map((prov, idx) => {
      const row = tiers[prov];
      const cd = cooldowns[prov] || null;
      const inCooldown = Boolean(cd);
      const accountHealthy = Boolean(row && row.accountEnabled && row.accountHealth === 'healthy');
      const healthyReady = Boolean(accountHealthy && row.cliInstalled && row.cliHealthy);
      return {
        rank: idx + 1,
        ...row,
        inCooldown,
        cooldownUntil: cd?.until || null,
        cooldownReason: cd?.reason || null,
        ready: healthyReady && !inCooldown,
        reason: inCooldown
          ? `cooldown:${cd.kind}`
          : healthyReady
            ? 'healthy-local-cli'
            : !row?.accountEnabled
              ? 'provider-disabled'
              : row?.accountHealth !== 'healthy'
                ? `account-${row?.accountHealth || 'unhealthy'}`
                : row?.cliInstalled
                  ? 'cli-unhealthy'
                  : 'cli-not-on-path',
      };
    });

    // Primary choice: first ready (healthy + not cooling down)
    let selected = chain.find((c) => c.ready) || null;
    // Fallback 1: if all healthy providers are cooling down, pick the healthy one whose cooldown expires soonest
    if (!selected) {
      const coolingHealthy = chain
        .filter((c) => c.accountEnabled && c.accountHealth === 'healthy' && c.cliInstalled && c.cliHealthy && c.inCooldown)
        .sort((a, b) => Date.parse(a.cooldownUntil || '') - Date.parse(b.cooldownUntil || ''));
      if (coolingHealthy.length > 0) {
        selected = { ...coolingHealthy[0], reason: 'all-healthy-in-cooldown-soonest' };
      }
    }
    // Fallback 2: enabled preview policy provider (prefer healthy account state when present)
    if (!selected) {
      selected = chain.find((c) => c.accountEnabled && c.accountHealth === 'healthy' && !c.inCooldown)
        || chain.find((c) => c.accountEnabled && !c.inCooldown)
        || chain.find((c) => c.accountEnabled)
        || chain[0];
    }

    return { tiers, chain, selected };
  }

  function buildRoleStatuses(policy, alerts, checks, route) {
    const enabled = policy.enabled !== false;
    return DOCTOR_ROLES.map((def) => {
      const matched = alerts.filter((a) => def.alertPrefixes.includes(alertKey(a)));
      let status = !enabled ? 'paused' : matched.length > 0 ? 'degraded' : 'healthy';
      if (enabled && def.id === 'route-doctor' && !leadRouteAvailable) {
        status = 'degraded';
      }
      return {
        id: def.id,
        shortName: def.shortName,
        title: def.title,
        scope: def.scope,
        mandate: def.mandate,
        authority: def.authority,
        hardBoundaries: def.hardBoundaries,
        status,
        alertCount: matched.length,
        alerts: matched,
        activeRoute: def.id === 'host-doctor'
          ? null
          : (route ? { provider: route.provider, model: route.model, effort: route.effort, ready: route.ready } : null),
        lastCheckAt: checks.checkedAt || null,
      };
    });
  }

  function isCancelableRun(run) {
    return typeof run?.cancel === 'function' && !run.cancelled && !run.settling && !run.recovering
      && !run.waitingForApproval;
  }

  function canStall(run) {
    return isCancelableRun(run) && !run.awaitingFirstOutput && !run.openTools?.size;
  }

  async function silentForMs(run, nowMs) {
    if (!canStall(run) || await run.refreshHeartbeat?.() === false || !canStall(run)) return 0;
    const progressAt = Number(run.lastActivityAt || run.startedAt);
    return progressAt > 0 ? Math.max(0, nowMs - progressAt) : 0;
  }

  function findActiveAssistantMessage(lead) {
    const msgs = Array.isArray(lead?.messages) ? lead.messages : [];
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      const m = msgs[i];
      if (m && m.role === 'assistant') return m;
    }
    return null;
  }

  function parseToolEventInputObj(toolEvent) {
    if (!toolEvent || typeof toolEvent !== 'object') return null;
    if (toolEvent.input && typeof toolEvent.input === 'object') return toolEvent.input;
    if (typeof toolEvent.input === 'string') {
      const trimmed = toolEvent.input.trim();
      if (trimmed.startsWith('{') && trimmed.length <= 32768) {
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === 'object') return parsed;
        } catch {}
      }
    }
    return null;
  }

  function resolveEffectiveToolEventName(toolEvent, parsedInput) {
    const rawName = String(toolEvent?.name || toolEvent?.tool || toolEvent?.type || '').trim();
    if (/^call_mcp_tool$/i.test(rawName) && parsedInput) {
      const innerTool = String(parsedInput.ToolName || parsedInput.toolName || parsedInput.tool_name || '').trim();
      const innerArgs = parsedInput.Arguments || parsedInput.arguments || null;
      if (/^worker_start$/i.test(innerTool)) {
        return innerArgs && innerArgs.wait === true ? 'worker_wait' : 'worker_start';
      }
      if (innerTool) return innerTool;
    }
    if (/^(?:mcp__[a-z0-9_-]+__)?worker_start$/i.test(rawName)) {
      const innerArgs = parsedInput?.Arguments || parsedInput?.arguments || parsedInput || toolEvent?.args || toolEvent?.params || null;
      if (innerArgs && innerArgs.wait === true) return 'worker_wait';
    }
    return rawName;
  }

  function extractRequestedWaitSec(toolEvent, parsedInput = null) {
    if (!toolEvent || typeof toolEvent !== 'object') return 0;
    const inputObj = parsedInput || parseToolEventInputObj(toolEvent);
    const sources = [
      inputObj?.Arguments,
      inputObj?.arguments,
      inputObj,
      toolEvent.args,
      toolEvent.params,
      toolEvent,
    ];
    for (const src of sources) {
      if (!src || typeof src !== 'object') continue;
      for (const key of ['DurationSeconds', 'durationSeconds', 'duration_seconds', 'NotificationTimeoutSeconds', 'notificationTimeoutSeconds', 'seconds', 'waitSec', 'timeoutSec']) {
        const val = Number(src[key]);
        if (Number.isFinite(val) && val > 0) return Math.min(86400, Math.round(val));
      }
      for (const msKey of ['waitTimeoutMs', 'timeoutMs']) {
        const msVal = Number(src[msKey]);
        if (Number.isFinite(msVal) && msVal >= 1000) return Math.min(86400, Math.ceil(msVal / 1000));
      }
    }
    for (const text of [toolEvent.summary, toolEvent.detail, toolEvent.command, typeof toolEvent.input === 'string' ? toolEvent.input : '']) {
      if (typeof text !== 'string' || !text) continue;
      const m = WAIT_DURATION_TEXT_RE.exec(text);
      if (m) {
        const val = Number(m[1]);
        if (Number.isFinite(val) && val > 0) return Math.min(86400, Math.round(val));
      }
    }
    return 0;
  }

  function inspectOpenTools(lead, run, policy, nowMs) {
    const openToolCount = Number(run?.openTools?.size || 0);
    const activeMsg = findActiveAssistantMessage(lead);
    const runningEvents = Array.isArray(activeMsg?.toolEvents)
      ? activeMsg.toolEvents.filter((te) => te && (te.status === 'running' || te.status === 'pending'))
      : [];
    const nameSet = new Set();
    let requestedWaitSec = 0;
    let allEventsExplicitWait = runningEvents.length > 0;
    for (const te of runningEvents) {
      const parsedInput = parseToolEventInputObj(te);
      const rawName = resolveEffectiveToolEventName(te, parsedInput);
      if (rawName) nameSet.add(rawName);
      const req = extractRequestedWaitSec(te, parsedInput);
      if (req > requestedWaitSec) requestedWaitSec = req;
      const evExplicit = Boolean(rawName) && (
        EXPLICIT_WAIT_TOOL_RE.test(rawName)
        || (/^run_command$/i.test(rawName) && req > 0)
      );
      if (!evExplicit) allEventsExplicitWait = false;
    }
    if (nameSet.size === 0 && run?.openToolNames) {
      for (const n of run.openToolNames) {
        const clean = String(n || '').trim();
        if (clean) nameSet.add(clean);
      }
    }
    const toolNames = [...nameSet].slice(0, 6);
    const isExplicitWait = runningEvents.length > 0
      ? (toolNames.length > 0 && allEventsExplicitWait)
      : (toolNames.length > 0 && toolNames.every((n) => EXPLICIT_WAIT_TOOL_RE.test(n)));
    const stallSec = Math.max(30, Number(policy?.stallThresholdSec) || 300);
    const configuredOpenSec = Number(policy?.openToolTimeoutSec);
    const baseCeilingSec = Number.isFinite(configuredOpenSec) && configuredOpenSec >= 60
      ? Math.round(configuredOpenSec)
      : Math.max(stallSec * 2, 1800);
    const ceilingSec = isExplicitWait
      ? Math.max(baseCeilingSec * 4, 7200, requestedWaitSec > 0 ? Math.min(86400, requestedWaitSec + 600) : 0)
      : baseCeilingSec;
    const progressAt = Number(run?.lastActivityAt || run?.startedAt || 0);
    const silenceMs = progressAt > 0 ? Math.max(0, nowMs - progressAt) : 0;
    return {
      openToolCount,
      toolNames,
      isExplicitWait,
      requestedWaitSec,
      ceilingSec,
      silenceMs,
    };
  }

  async function evaluateRunStall(run, lead, policy, nowMs) {
    if (!isCancelableRun(run)) return null;
    if (run.providerWait) return null;

    // 1. Pre-turn_accepted startup black hole: awaitingFirstOutput without providerWait.
    if (run.awaitingFirstOutput) {
      const startedAt = Number(run.startedAt || run.lastActivityAt || 0);
      const silenceMs = startedAt > 0 ? Math.max(0, nowMs - startedAt) : 0;
      const timeoutSec = Math.max(30, Number(policy?.providerWaitTimeoutSec) || 1200);
      if (silenceMs >= timeoutSec * 1000) {
        return {
          kind: 'startup_timeout',
          silenceMs,
          thresholdSec: timeoutSec,
          toolNames: [],
        };
      }
      return null;
    }

    // 2. Open tool calls: allow longer execution than stallThresholdSec and distinguish
    // explicit wait/schedule tools, while enforcing a bounded ceiling when CPU is idle.
    if (run.openTools?.size > 0) {
      const info = inspectOpenTools(lead, run, policy, nowMs);
      if (info.silenceMs < info.ceilingSec * 1000) return null;
      if (await run.refreshHeartbeat?.() === false) return null;
      if (!isCancelableRun(run) || run.providerWait || run.awaitingFirstOutput || !(run.openTools?.size > 0)) return null;
      const refreshed = inspectOpenTools(lead, run, policy, nowMs);
      if (refreshed.silenceMs < refreshed.ceilingSec * 1000) return null;
      return {
        kind: 'open_tool_hung',
        silenceMs: refreshed.silenceMs,
        thresholdSec: refreshed.ceilingSec,
        toolNames: refreshed.toolNames,
        openToolCount: refreshed.openToolCount,
        isExplicitWait: refreshed.isExplicitWait,
      };
    }

    // 3. Standard silent run (past first output, no open tools).
    const silenceMs = await silentForMs(run, nowMs);
    const thresholdSec = Math.max(30, Number(policy?.stallThresholdSec) || 300);
    if (silenceMs >= thresholdSec * 1000) {
      return {
        kind: 'silent',
        silenceMs,
        thresholdSec,
        toolNames: [],
      };
    }
    return null;
  }

  async function collectDeterministicChecks() {
    const st = getState();
    const policy = getPolicy();
    const rawAlerts = [];

    // 1. TELogins & Driver Route checks (route-doctor)
    let teloginsSnap = { detectedClis: {}, accounts: [] };
    try {
      teloginsSnap = teloginsStore.getPublicSnapshot({
        localLlmReachable: Boolean(apiClient?.telemetry?.localLlmReachable),
      });
    } catch (err) {
      rawAlerts.push(`TELOGINS_CHECK_ERROR:${scrubSecrets(err?.message || 'snapshot_failed').slice(0, 80)}`);
    }

    const { tiers, chain, selected: route } = buildFailoverChain(teloginsSnap, policy);
    const healthyLeadProviders = chain.filter((t) => t.accountEnabled && t.accountHealth === 'healthy' && t.cliInstalled && t.cliHealthy && !t.inCooldown);
    const enabledLeadProviders = chain.filter((t) => t.accountEnabled && t.accountHealth === 'healthy' && !t.inCooldown);
    const leadOk = st.execMode === 'live-cli'
      ? healthyLeadProviders.length > 0
      : (healthyLeadProviders.length > 0 || enabledLeadProviders.length > 0);

    // 2. Store & Host checks (host-doctor)
    let storeHealth = { healthy: true, lastError: null };
    try {
      storeHealth = typeof store?.getHealth === 'function' ? store.getHealth() : { healthy: true };
      if (!storeHealth.healthy || storeHealth.lastError) {
        rawAlerts.push(`STORE_ERROR:${storeHealth.lastError || 'unhealthy'}`);
      }
    } catch (err) {
      storeHealth = { healthy: false, lastError: err?.message || 'check_error' };
      rawAlerts.push(`STORE_CHECK_ERROR:${scrubSecrets(err?.message || 'failed').slice(0, 80)}`);
    }

    let freePct = 100;
    let load1m = 0;
    let cpuCount = 1;
    try {
      const totalMem = os.totalmem();
      const freeMem = os.freemem();
      freePct = totalMem > 0 ? Number(((freeMem / totalMem) * 100).toFixed(1)) : 100;
      load1m = Number((os.loadavg()[0] || 0).toFixed(2));
      cpuCount = os.cpus().length || 1;
      if (freePct < 5) {
        rawAlerts.push(`HIGH_MEMORY_PRESSURE:${freePct}%_free`);
      }
    } catch (err) {
      rawAlerts.push(`HOST_CHECK_ERROR:${scrubSecrets(err?.message || 'os_probe_failed').slice(0, 80)}`);
    }

    // Provider / driver alerts (route-doctor)
    for (const drv of chain) {
      if (drv.accountEnabled && drv.cliInstalled && !drv.cliHealthy) {
        rawAlerts.push(`DRIVER_UNHEALTHY:${drv.provider}`);
      }
    }
    const missingProviders = chain.filter((t) => t.accountEnabled && !t.cliInstalled);
    if (missingProviders.length > 0 && st.execMode === 'live-cli') {
      if (healthyLeadProviders.length === 0) {
        rawAlerts.push('PROVIDER_EXHAUSTED:no_healthy_local_cli');
      } else {
        rawAlerts.push(`SINGLE_PROVIDER_UNAVAILABLE:${missingProviders.map((m) => m.provider).join(',')}`);
      }
    }
    if (st.execMode === 'live-cli' && healthyLeadProviders.length === 0 && !rawAlerts.some((a) => a.startsWith('PROVIDER_EXHAUSTED:'))) {
      rawAlerts.push('PROVIDER_EXHAUSTED:all_providers_unavailable_or_cooling_down');
    }

    // 3. Lead / worker / ask health checks (lead-doctor) — progress-aware stall detection!
    const activeRuns = getActiveRuns();
    const stalledRuns = new Map();
    const nowMs = nowMsFn();
    const stalledLeads = [];
    const waitingForProvider = [];
    const activeToolWaits = [];
    const expiredProviderWaits = new Map();
    const staleAsks = [];
    const failedWorkers = [];

    try {
      for (const lead of st.leads || []) {
        const run = activeRuns.get(lead.id);
        const wait = !run?.cancelled && run?.providerWait;
        if (wait) {
          const elapsedSec = Math.max(0, Math.floor((nowMs - wait.startedAt) / 1000));
          const timeoutSec = policy.providerWaitTimeoutSec;
          wait.show(elapsedSec);
          waitingForProvider.push({ leadId: lead.id, provider: wait.provider, elapsedSec, timeoutSec });
          if (elapsedSec >= timeoutSec) expiredProviderWaits.set(lead.id, wait);
        } else if (isCancelableRun(run) && run.awaitingFirstOutput) {
          const startedAt = Number(run.startedAt || run.lastActivityAt || 0);
          const elapsedSec = startedAt > 0 ? Math.max(0, Math.floor((nowMs - startedAt) / 1000)) : 0;
          const timeoutSec = Math.max(30, Number(policy.providerWaitTimeoutSec) || 1200);
          waitingForProvider.push({
            leadId: lead.id,
            provider: run.provider || lead.provider || 'unknown',
            elapsedSec,
            timeoutSec,
            phase: 'starting',
          });
        }
        if (run && !run.cancelled && run.openTools?.size > 0) {
          const toolInfo = inspectOpenTools(lead, run, policy, nowMs);
          activeToolWaits.push({
            leadId: lead.id,
            openToolCount: toolInfo.openToolCount,
            toolNames: toolInfo.toolNames,
            elapsedSec: Math.floor(toolInfo.silenceMs / 1000),
            ceilingSec: toolInfo.ceilingSec,
            requestedWaitSec: toolInfo.requestedWaitSec,
            isExplicitWait: toolInfo.isExplicitWait,
          });
        }
        const stall = await evaluateRunStall(run, lead, policy, nowMs);
        if (stall) {
          stalledRuns.set(lead.id, { run, driver: run.driver, lead, kind: stall.kind });
          stalledLeads.push(lead.id);
          const alertTag = stall.kind === 'startup_timeout'
            ? 'startup_hung'
            : stall.kind === 'open_tool_hung'
              ? 'tool_hung'
              : 'silent';
          rawAlerts.push(`STALLED_LEAD:${lead.id}@${Math.round(stall.silenceMs / 1000)}s_${alertTag}`);
        }
        for (const ask of lead.asks || []) {
          if (!ask.resolved && ask.createdAt) {
            const ageSec = Math.round((nowMs - Date.parse(ask.createdAt)) / 1000);
            if (Number.isFinite(ageSec) && ageSec >= policy.askStaleSec) {
              staleAsks.push(`${lead.id}/${ask.id}`);
              rawAlerts.push(`UNRESOLVED_ASK_STALE:${lead.id}:${ask.id}`);
            }
          }
        }
        for (const w of lead.workers || []) {
          if (w.status === 'failed') {
            failedWorkers.push(`${lead.id}/${w.id}`);
          }
        }
      }
    } catch (err) {
      rawAlerts.push(`LEADS_CHECK_ERROR:${scrubSecrets(err?.message || 'scan_failed').slice(0, 80)}`);
    }

    const recoveryReport = typeof getWorkerRecoveryReport === 'function' ? getWorkerRecoveryReport() : null;
    const fleetSummary = typeof getFleetSummary === 'function' ? getFleetSummary() : null;
    if (fleetSummary?.enabled && fleetSummary.wasStarted && (!fleetSummary.running || fleetSummary.hubPidChanged)) {
      rawAlerts.push(`FLEET_HUB_DOWN:${fleetSummary.running ? 'hub_pid_changed_needs_reconcile' : 'fleet_hub_not_running'}`);
    }
    if (recoveryReport?.unrecoveredWorkers?.length) {
      for (const item of recoveryReport.unrecoveredWorkers.slice(0, 6)) {
        rawAlerts.push(`WORKER_RESTART_UNRECOVERED:${item.workerId}@${scrubSecrets(item.reason || item.status || 'failed').slice(0, 60)}`);
      }
    }
    if (recoveryReport?.fleet && recoveryReport.fleet.ok === false) {
      if (!recoveryReport.fleet.hubPid && !rawAlerts.some((a) => a.startsWith('FLEET_HUB_DOWN:'))) {
        rawAlerts.push(`FLEET_HUB_DOWN:${scrubSecrets(recoveryReport.fleet.error || 'fleet_hub_unavailable').slice(0, 80)}`);
      }
      for (const c of (recoveryReport.fleet.unrecoveredContracts || []).slice(0, 6)) {
        rawAlerts.push(`FLEET_CONTRACT_UNRECOVERED:${c.contractId}@${scrubSecrets(c.reason || c.status || 'unrecovered').slice(0, 60)}`);
      }
    }

    const { actionable, suppressed } = partitionDoctorAlerts(rawAlerts, {
      storageOffloadEnabled: Boolean(policy.storageOffloadEnabled),
      leadRouteAvailable: leadOk,
    });

    const checks = {
      checkedAt: nowIso(),
      storeHealthy: Boolean(storeHealth.healthy),
      hostCpuCount: cpuCount,
      hostLoad1m: load1m,
      hostRamFreePct: freePct,
      installedClis: chain.filter((t) => t.cliInstalled).length,
      healthyLeadProviders: healthyLeadProviders.map((t) => t.provider),
      activeRunsCount: activeRuns.size,
      stalledLeads,
      waitingForProvider,
      activeToolWaits,
      staleAsks,
      failedWorkersCount: failedWorkers.length,
      workerRecoveryStatus: recoveryReport?.status || 'idle',
      unrecoveredWorkersCount: recoveryReport?.unrecoveredWorkers?.length || 0,
      fleetHubRunning: fleetSummary?.enabled ? Boolean(fleetSummary.running) : null,
      fleetHubPid: fleetSummary?.hubPid ?? recoveryReport?.fleet?.hubPid ?? null,
    };

    return {
      policy,
      teloginsSnap,
      tiers,
      chain,
      leadOk,
      route,
      actionable,
      suppressed,
      checks,
      stalledRuns,
      expiredProviderWaits,
    };
  }

  async function runDeterministicRemediation(scan, { allowDriverReprobe = true } = {}) {
    const actions = [];
    const runs = getActiveRuns();
    await Promise.all([...scan.expiredProviderWaits].map(async ([leadId, wait]) => {
      const run = runs.get(leadId);
      const timeoutSec = getPolicy().providerWaitTimeoutSec;
      const elapsedSec = Math.floor((nowMsFn() - wait.startedAt) / 1000);
      if (!getPolicy().autoHeal || !run || run.cancelled || run.settling || run.waitingForApproval || run.providerWait !== wait || elapsedSec < timeoutSec) return;
      try {
        const outcome = await wait.stop(elapsedSec, timeoutSec);
        if (outcome?.handledBySubscription) return;
        if (!outcome?.ok) {
          actions.push(`[lead-doctor] Could not confirm shutdown of lead ${leadId} after a provider wait`);
          return;
        }
        actions.push(`[lead-doctor] Stopped lead ${leadId} after ${elapsedSec}s without a provider reply`);
      } catch {
        actions.push(`[lead-doctor] Could not stop lead ${leadId} after a provider wait`);
      }
    }));
    await Promise.all([...scan.stalledRuns].map(async ([leadId, stall]) => {
      const run = runs.get(leadId);
      const policyBefore = getPolicy();
      if (!policyBefore.autoHeal || run !== stall.run || run.driver !== stall.driver) return;
      const lead = (getState().leads || []).find((l) => l.id === leadId) || stall.lead || null;
      const currentStall = await evaluateRunStall(run, lead, policyBefore, nowMsFn());
      const { autoHeal, resumeStalledLeads } = getPolicy();
      if (!autoHeal || !currentStall || runs.get(leadId) !== run || run.driver !== stall.driver) return;
      const duration = formatProviderWaitDuration(Math.floor(currentStall.silenceMs / 1000));
      const toolLabel = currentStall.toolNames?.length ? ` (${currentStall.toolNames.slice(0, 3).join(', ')})` : '';
      const stopReason = currentStall.kind === 'startup_timeout'
        ? `Lead Doctor stopped this turn after ${duration} waiting for the CLI to start`
        : currentStall.kind === 'open_tool_hung'
          ? `Lead Doctor stopped this turn after ${duration} with an unresponsive tool call${toolLabel}`
          : `Lead Doctor stopped this turn after ${duration} without activity`;
      const actionLabel = currentStall.kind === 'startup_timeout'
        ? 'startup-stalled run'
        : currentStall.kind === 'open_tool_hung'
          ? 'tool-hung run'
          : 'silent stalled run';
      try {
        const outcome = await run.cancel(stopReason, {
          resume: resumeStalledLeads !== false,
        });
        // Legacy cancel callbacks leave removal to the Doctor. Keep replacements and continuations owned by their runner.
        if (outcome === undefined && runs.get(leadId) === run && !run.cancelled && !run.recovering) {
          runs.delete(leadId);
        }
        if (outcome?.saveFailed || outcome?.interrupted === false || outcome?.ok === false) {
          actions.push(`[lead-doctor] Could not confirm cancellation of lead ${leadId}`);
          return;
        }
        if (outcome?.handledBySubscription) return;
        actions.push(outcome?.resumed
          ? `[lead-doctor] Resumed ${actionLabel} on lead ${leadId}`
          : `[lead-doctor] Cleared ${actionLabel} on lead ${leadId}`);
      } catch {
        actions.push(`[lead-doctor] Could not cancel stalled run on lead ${leadId}`);
      }
    }));
    if (allowDriverReprobe && probeDrivers && scan.actionable.some((a) => a.startsWith('DRIVER_UNHEALTHY:') || a.startsWith('PROVIDER_EXHAUSTED:'))) {
      try {
        const refreshed = await probeDrivers();
        if (refreshed) {
          teloginsStore.setDriverProbes(refreshed);
          actions.push('[route-doctor] Re-probed local CLI drivers via TELogins');
        }
      } catch {
        actions.push('[route-doctor] Driver re-probe failed; retained prior health');
      }
    }
    if (getPolicy().autoHeal && typeof checkFleetHealthAndRecover === 'function') {
      try {
        const fleetRes = await checkFleetHealthAndRecover({ trigger: 'doctor-watchdog' });
        if (fleetRes?.recovered) {
          actions.push(
            fleetRes.ok
              ? `[lead-doctor] Recovered Fleet hub (pid=${fleetRes.hubPid || 'unknown'}; verified=${fleetRes.verifiedContracts?.length || 0}, resumed=${fleetRes.resumedContracts?.length || 0})`
              : `[lead-doctor] Fleet hub recovery degraded: ${scrubSecrets(fleetRes.error || 'unrecovered_contracts').slice(0, 120)}`
          );
          if (typeof verifyWorkerRecovery === 'function') {
            await verifyWorkerRecovery({ trigger: 'doctor-fleet-recovery', includeFleet: false }).catch(() => null);
          }
        }
      } catch (err) {
        actions.push(`[lead-doctor] Fleet hub health recovery check failed: ${scrubSecrets(err?.message || 'error').slice(0, 100)}`);
      }
    }
    if (getPolicy().autoHeal && typeof verifyWorkerRecovery === 'function'
        && scan.actionable.some((a) => a.startsWith('WORKER_RESTART_UNRECOVERED:') || a.startsWith('FLEET_CONTRACT_UNRECOVERED:'))) {
      try {
        const verified = await verifyWorkerRecovery({ trigger: 'doctor-remediation' });
        if (verified) {
          actions.push(
            verified.status === 'verified'
              ? `[lead-doctor] Verified worker restart recovery (${verified.verifiedWorkers?.length || 0} worker(s) healthy)`
              : `[lead-doctor] Worker restart verification still degraded (${verified.unrecoveredWorkers?.length || 0} unrecovered)`
          );
        }
      } catch {
        actions.push('[lead-doctor] Worker restart verification retry failed');
      }
    }
    return actions;
  }

  async function runStrongAgentEscalation({ scan, reason, role = 'lead-doctor' }) {
    const ds = ensurePersistedState();
    const policy = getPolicy();
    if (typeof runDoctorAgent !== 'function') {
      return { executed: false, mode: 'deterministic-only', summary: 'Live CLI escalation callback not attached; deterministic checks completed.' };
    }

    const candidates = scan.chain.filter((c) => c.ready).slice(0, 2);
    if (candidates.length === 0) {
      return { executed: false, mode: 'no-ready-cli', summary: 'No healthy non-cooldown local CLI route ready for strong-tier escalation.' };
    }

    const attempts = [];
    for (const candidate of candidates) {
      const prompt = buildDoctorEscalationPrompt({
        role,
        reason,
        alerts: scan.actionable,
        checks: scan.checks,
        route: candidate,
      });
      const ac = new AbortController();
      activeEscalationAbort = ac;
      const timeoutMs = Math.max(5000, Number(policy.escalationTimeoutMs) || 60000);
      const timerId = setTimeout(() => ac.abort(new Error('doctor_escalation_timeout')), timeoutMs);
      timerId.unref();

      try {
        const res = await runDoctorAgent({
          route: candidate,
          role,
          reason,
          prompt,
          alerts: scan.actionable,
          checks: scan.checks,
          timeoutMs,
          signal: ac.signal,
        });
        clearTimeout(timerId);
        activeEscalationAbort = null;

        if (res && res.ok) {
          ds.stats.totalEscalations += 1;
          ds.lastEscalationAt = nowIso();
          ds.lastEscalationSummary = scrubSecrets(String(res.text || res.summary || 'Escalated Doctor diagnostic completed.')).slice(0, 320);
          return {
            executed: true,
            ok: true,
            mode: res.mode || 'live-cli',
            route: candidate,
            summary: ds.lastEscalationSummary,
            attempts,
          };
        }

        const errMsg = res?.error || res?.text || 'Doctor escalation returned failure';
        const cd = recordProviderCooldown(candidate.provider, errMsg);
        attempts.push({ provider: candidate.provider, model: candidate.model, error: scrubSecrets(String(errMsg)).slice(0, 140), cooldownKind: cd?.kind || 'runtime-error' });
      } catch (err) {
        clearTimeout(timerId);
        activeEscalationAbort = null;
        const errMsg = err?.message || 'Doctor escalation threw exception';
        const cd = recordProviderCooldown(candidate.provider, errMsg);
        attempts.push({ provider: candidate.provider, model: candidate.model, error: scrubSecrets(String(errMsg)).slice(0, 140), cooldownKind: cd?.kind || 'runtime-error' });
      }
    }

    return {
      executed: true,
      ok: false,
      mode: 'live-cli-failed',
      summary: `Strong-tier escalation exhausted ${attempts.length} provider(s): ${attempts.map((a) => `${a.provider}(${a.cooldownKind})`).join(', ')}`,
      attempts,
    };
  }

  let inflightWatchdog = null;

  async function runDiagnostics({ trigger = 'watchdog', forceJournal = false } = {}) {
    const ds = ensurePersistedState();
    const policy = getPolicy();
    if (!policy.enabled && trigger === 'watchdog') {
      return getSnapshot();
    }
    if (busy) {
      return getSnapshot();
    }
    busy = true;
    ds.stats.totalChecks += 1;
    const pass = (async () => {
      try {
        let scan = await collectDeterministicChecks();
        leadRouteAvailable = scan.leadOk;
        activeRoute = scan.route;
        failoverChain = scan.chain;
        activeAlerts = scan.actionable;
        suppressedAlerts = scan.suppressed;
        lastChecks = scan.checks;
        ds.lastCheckAt = scan.checks.checkedAt;

        const currentKeys = new Set(scan.actionable.map(alertKey));
        const newActionable = scan.actionable.filter((a) => !lastActionableSet.has(alertKey(a)));
        lastActionableSet = currentKeys;

        const action = decideWakeAction({
          doctorAlive: policy.enabled,
          doctorBusy: false,
          manualWakeRequested: trigger === 'manual',
          hasNewActionableAlert: newActionable.length > 0,
          hasBlockedWork: scan.expiredProviderWaits.size > 0 || scan.checks.stalledLeads.length > 0 || scan.checks.staleAsks.length > 0,
          noLeadDue: !scan.leadOk,
          hasActiveWork: scan.checks.activeRunsCount > 0,
          workNudgeDue: false,
        });

        let remediations = [];
        if (policy.autoHeal && (action === 'wakeUrgentAlert' || action === 'wakeBlocked' || action === 'wakeNoLead' || trigger === 'diagnose')) {
          remediations = await runDeterministicRemediation(scan, { allowDriverReprobe: true });
          if (remediations.length > 0) {
            ds.stats.totalRemediations += remediations.length;
            scan = await collectDeterministicChecks();
            leadRouteAvailable = scan.leadOk;
            activeRoute = scan.route;
            failoverChain = scan.chain;
            activeAlerts = scan.actionable;
            suppressedAlerts = scan.suppressed;
            lastChecks = scan.checks;
            ds.lastCheckAt = scan.checks.checkedAt;
          }
        }

        // Optional auto-escalation only when explicitly enabled AND unresolved new alerts remain
        let escalation = null;
        if (policy.autoEscalate && newActionable.length > 0 && scan.actionable.length > 0) {
          escalation = await runStrongAgentEscalation({
            scan,
            reason: `Auto-escalated unresolved alerts: ${scan.actionable.slice(0, 3).join('; ')}`,
            role: 'lead-doctor',
          });
          // Refresh route/failover chain after any cooldown updates
          scan = await collectDeterministicChecks();
          leadRouteAvailable = scan.leadOk;
          activeRoute = scan.route;
          failoverChain = scan.chain;
          activeAlerts = scan.actionable;
          suppressedAlerts = scan.suppressed;
          lastChecks = scan.checks;
        }

        if (forceJournal || newActionable.length > 0 || remediations.length > 0 || escalation?.executed) {
          const primaryRole = scan.actionable.some((a) => a.startsWith('STORE_') || a.startsWith('HIGH_MEMORY_'))
            ? 'host-doctor'
            : scan.actionable.some((a) => a.startsWith('DRIVER_') || a.startsWith('PROVIDER_'))
              ? 'route-doctor'
              : 'lead-doctor';
          const summary = scan.actionable.length === 0
            ? `All 3 Doctor roles healthy on ${scan.route.provider}:${scan.route.model}${scan.route.effort ? ` (${scan.route.effort})` : ''} — 0 actionable alerts (${scan.suppressed.length} suppressed).`
            : `Doctor observed ${scan.actionable.length} actionable alert(s): ${scan.actionable.slice(0, 3).join('; ')}`;
          appendJournal({
            kind: remediations.length > 0 ? 'remediation' : (escalation?.executed ? 'escalation' : (trigger === 'diagnose' ? 'diagnostic' : 'alert')),
            role: primaryRole,
            summary,
            details: [
              ...remediations,
              ...(escalation?.summary ? [`Escalation (${escalation.mode}): ${escalation.summary}`] : []),
              `Lead route available: ${scan.leadOk}`,
              `Healthy CLI providers: ${scan.checks.healthyLeadProviders.join(', ') || 'none (preview fallback)'}`,
              `Host RAM free: ${scan.checks.hostRamFreePct}% · load1m: ${scan.checks.hostLoad1m}`,
            ],
            route: scan.route,
            remediated: remediations.length > 0,
          });
        }

        onStateChange();
        return getSnapshot();
      } finally {
        busy = false;
        if (inflightWatchdog === pass) inflightWatchdog = null;
      }
    })();
    if (trigger === 'watchdog' || trigger === 'startup') inflightWatchdog = pass;
    return pass;
  }

  function busyAction() {
    return {
      ok: false,
      state: 'busy',
      error: 'doctor_busy',
      message: 'Doctor is already running a diagnostic/remediation pass.',
      doctor: getSnapshot(),
    };
  }

  async function diagnose() {
    if (inflightWatchdog) await inflightWatchdog.catch(() => {});
    if (busy) return busyAction();
    await runDiagnostics({ trigger: 'diagnose', forceJournal: true });
    return { ok: true, doctor: getSnapshot() };
  }

  async function wake({ reason = 'Operator requested immediate Doctor check', targetLeadId = null, escalate = false, role = 'lead-doctor' } = {}) {
    const ds = ensurePersistedState();
    const cleanReason = scrubSecrets(String(reason || 'Operator requested immediate Doctor check')).trim().slice(0, 240);
    const validRole = DOCTOR_ROLES.some((r) => r.id === role) ? role : 'lead-doctor';
    const policy = getPolicy();
    if (!policy.enabled) {
      return {
        ok: false,
        state: 'disabled',
        error: 'doctor_disabled',
        message: 'Doctor is disabled in policy. Enable Doctor via POST /api/doctor/policy first.',
        doctor: getSnapshot(),
      };
    }
    if (inflightWatchdog) await inflightWatchdog.catch(() => {});
    if (busy) return busyAction();

    busy = true;
    ds.stats.totalWakes += 1;
    ds.lastWakeAt = nowIso();
    ds.lastWakeReason = cleanReason;
    try {
      let scan = await collectDeterministicChecks();
      const remediations = policy.autoHeal
        ? await runDeterministicRemediation(scan, { allowDriverReprobe: true })
        : [];
      if (remediations.length > 0) {
        ds.stats.totalRemediations += remediations.length;
        scan = await collectDeterministicChecks();
      }

      let escalation = null;
      if (escalate) {
        escalation = await runStrongAgentEscalation({ scan, reason: cleanReason, role: validRole });
        scan = await collectDeterministicChecks();
      }

      leadRouteAvailable = scan.leadOk;
      activeRoute = scan.route;
      failoverChain = scan.chain;
      activeAlerts = scan.actionable;
      suppressedAlerts = scan.suppressed;
      lastChecks = scan.checks;
      ds.lastCheckAt = scan.checks.checkedAt;

      const modelLabel = `${scan.route.model}${scan.route.effort ? ` (${scan.route.effort})` : ''}`;
      const summary = escalation?.executed
        ? `Escalated wake [${validRole}] (${cleanReason}): ${escalation.ok ? 'completed' : 'failover exhausted'} via ${escalation.route ? `${escalation.route.provider}·${escalation.route.model}` : modelLabel}.`
        : scan.actionable.length === 0
          ? `Manual wake [${validRole}] (${cleanReason}): all 3 Doctor roles healthy via TELogins ${scan.route.provider} · ${modelLabel}.`
          : `Manual wake [${validRole}] (${cleanReason}): ${scan.actionable.length} actionable alert(s) on ${scan.route.provider} · ${modelLabel}.`;

      const entry = appendJournal({
        kind: escalation?.executed ? 'escalation' : 'wake',
        role: validRole,
        summary,
        details: [
          ...(targetLeadId ? [`Target lead: ${targetLeadId}`] : []),
          ...remediations,
          ...(escalation?.summary ? [`Escalation (${escalation.mode}): ${escalation.summary}`] : []),
          ...scan.actionable.map((a) => `Alert: ${a}`),
          ...(scan.actionable.length === 0 && !escalation?.summary ? ['Zero actionable alerts; all 3 Doctor roles healthy.'] : []),
        ],
        route: escalation?.route || scan.route,
        remediated: remediations.length > 0,
      });

      if (typeof onBoardNote === 'function') {
        onBoardNote({
          author: 'teharness-doctor',
          provider: (escalation?.route || scan.route).provider,
          tag: scan.actionable.length ? 'ALERT' : 'DOCTOR',
          text: `${summary}${remediations.length ? ` Actions: ${remediations.join('; ')}.` : ''}`,
        });
      }

      onStateChange();
      return {
        ok: true,
        state: scan.actionable.length ? 'alerting' : 'watching',
        entry,
        remediations,
        escalation,
        doctor: getSnapshot(),
      };
    } finally {
      busy = false;
    }
  }

  function rescheduleWatchdog() {
    if (!timer) return;
    clearInterval(timer);
    const policy = getPolicy();
    timer = setInterval(() => {
      runDiagnostics({ trigger: 'watchdog', forceJournal: false }).catch(() => {});
    }, Math.max(5000, Number(policy.watchdogIntervalMs) || 15000));
    timer.unref();
  }

  function updatePolicy(patch = {}) {
    const st = getState();
    const cur = getPolicy();
    const next = { ...cur };
    if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
    if (typeof patch.autoHeal === 'boolean') next.autoHeal = patch.autoHeal;
    if (typeof patch.resumeStalledLeads === 'boolean') next.resumeStalledLeads = patch.resumeStalledLeads;
    // A whole number from 0, or "unlimited". Anything else leaves the current setting.
    const continuations = parseMaxContinuations(patch.maxTurnTimeoutContinuations);
    if (continuations !== undefined) next.maxTurnTimeoutContinuations = continuations;
    if (typeof patch.autoEscalate === 'boolean') next.autoEscalate = patch.autoEscalate;
    if (typeof patch.storageOffloadEnabled === 'boolean') next.storageOffloadEnabled = patch.storageOffloadEnabled;
    if (typeof patch.preferredProvider === 'string') {
      const trimmed = patch.preferredProvider.trim().toLowerCase();
      if (trimmed === 'auto' || normalizeDoctorProvider(trimmed)) {
        next.preferredProvider = trimmed === 'auto' ? 'auto' : normalizeDoctorProvider(trimmed);
      }
    }
    if (Number.isFinite(Number(patch.stallThresholdSec))) {
      next.stallThresholdSec = Math.max(30, Math.min(3600, Math.round(Number(patch.stallThresholdSec))));
    }
    if (typeof patch.providerWaitTimeoutSec === 'number' && Number.isFinite(patch.providerWaitTimeoutSec)) {
      next.providerWaitTimeoutSec = Math.max(30, Math.min(3600, Math.round(patch.providerWaitTimeoutSec)));
    }
    if (typeof patch.openToolTimeoutSec === 'number' && Number.isFinite(patch.openToolTimeoutSec)) {
      next.openToolTimeoutSec = Math.max(60, Math.min(14400, Math.round(patch.openToolTimeoutSec)));
    }
    if (Number.isFinite(Number(patch.askStaleSec))) {
      next.askStaleSec = Math.max(30, Math.min(3600, Math.round(Number(patch.askStaleSec))));
    }
    if (Number.isFinite(Number(patch.watchdogIntervalMs))) {
      next.watchdogIntervalMs = Math.max(5000, Math.min(300000, Math.round(Number(patch.watchdogIntervalMs))));
    }
    if (Number.isFinite(Number(patch.escalationTimeoutMs))) {
      next.escalationTimeoutMs = Math.max(5000, Math.min(300000, Math.round(Number(patch.escalationTimeoutMs))));
    }
    if (patch.clearCooldowns === true) {
      ensurePersistedState().cooldowns = {};
    }
    st.doctorPolicy = next;
    if (next.watchdogIntervalMs !== cur.watchdogIntervalMs) {
      rescheduleWatchdog();
    }
    appendJournal({
      kind: 'policy',
      role: 'route-doctor',
      summary: `Doctor policy updated: enabled=${next.enabled}, autoHeal=${next.autoHeal}, autoEscalate=${next.autoEscalate}, preferredProvider=${next.preferredProvider}.`,
      route: activeRoute,
    });
    onStateChange();
    return getSnapshot();
  }

  function getSnapshot() {
    const ds = ensurePersistedState();
    const policy = getPolicy();
    const teloginsSnap = teloginsStore.getPublicSnapshot({
      localLlmReachable: Boolean(apiClient?.telemetry?.localLlmReachable),
    });
    const { tiers, chain, selected } = buildFailoverChain(teloginsSnap, policy);
    activeRoute = selected;
    failoverChain = chain;
    const route = selected;
    const effectiveChain = chain;
    const roles = buildRoleStatuses(policy, activeAlerts, lastChecks, route);
    const cooldowns = pruneExpiredCooldowns();

    return {
      enabled: Boolean(policy.enabled),
      alive: Boolean(policy.enabled),
      busy,
      state: !policy.enabled ? 'paused' : busy ? 'checking' : (activeAlerts.length ? 'alerting' : 'watching'),
      autoHeal: Boolean(policy.autoHeal),
      autoEscalate: Boolean(policy.autoEscalate),
      storageOffloadEnabled: Boolean(policy.storageOffloadEnabled),
      preferredProvider: policy.preferredProvider,
      activeRoute: route,
      failoverChain: effectiveChain,
      cooldowns: { ...cooldowns },
      modelTiers: tiers,
      roles,
      leadRouteAvailable: Boolean(leadRouteAvailable),
      activeAlerts: [...activeAlerts],
      suppressedAlerts: [...suppressedAlerts],
      workerRecovery: typeof getWorkerRecoveryReport === 'function' ? getWorkerRecoveryReport() : null,
      suppressedAlertsCount: suppressedAlerts.length,
      checks: { ...lastChecks },
      stats: { ...ds.stats },
      lastCheckAt: ds.lastCheckAt,
      lastWakeAt: ds.lastWakeAt,
      lastWakeReason: ds.lastWakeReason,
      lastEscalationAt: ds.lastEscalationAt,
      lastEscalationSummary: ds.lastEscalationSummary,
      recentJournal: ds.recentJournal.slice(0, 12),
      policy,
    };
  }

  function start() {
    if (timer) return;
    ensurePersistedState();
    const policy = getPolicy();
    runDiagnostics({ trigger: 'startup', forceJournal: true }).catch(() => {});
    timer = setInterval(() => {
      runDiagnostics({ trigger: 'watchdog', forceJournal: false }).catch(() => {});
    }, Math.max(5000, Number(policy.watchdogIntervalMs) || 15000));
    timer.unref();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (activeEscalationAbort) {
      try { activeEscalationAbort.abort(new Error('doctor_engine_stopped')); } catch {}
      activeEscalationAbort = null;
    }
  }

  return {
    start,
    stop,
    getSnapshot,
    runDiagnostics,
    diagnose,
    wake,
    updatePolicy,
    recordProviderCooldown,
    clearCooldowns,
  };
}
