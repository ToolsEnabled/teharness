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
import { findUnrecoveredFailedLead, DEFAULT_FAILED_LEAD_WINDOW_SEC } from './failed-turn-recovery.mjs';
import { DEFAULT_MAX_TIMEOUT_CONTINUATIONS, parseMaxContinuations } from './turn-defaults.mjs';
import { UNKNOWN_RESET_PROBE_MS } from './subscription-continuation.mjs';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { createHostSamples } from './doctor-host-samples.mjs';
import { MODEL_SEED, launchModelId, leadingModels, mayLead, strongEffort } from './model-catalog.mjs';
import { formatProviderWaitDuration } from './lead-watchdog.mjs';

import { scrubSecrets } from './safety-guard.mjs';
import { doctorSlotsText, readDoctorSlots, reserveDoctorSlots } from './doctor-slots.mjs';
import { buildFixRouteLines, createDoctorFixRoute, FIX_ROUTE_ALERT, normalizeFixRouteRepo } from './doctor-fix-route.mjs';

// The doctor works on a vendor's strongest offered model. `rows` is the vendor's list as the hub has it; without a
// hub the list that came with the release stands in.
function doctorTier(provider, rows) {
  const leading = leadingModels(provider, rows);
  const named = (row, effort) => (row.effortInModelId ? launchModelId(row, effort) : row.id);
  const inId = leading.some((row) => row.effortInModelId);
  const preferredModels = [...new Set([...leading.map((row) => named(row, strongEffort(row))),
    ...(inId ? leading.map((row) => named(row, row.efforts.includes('high') ? 'high' : strongEffort(row))) : [])])];
  return Object.freeze({
    provider,
    preferredModels: Object.freeze(preferredModels),
    preferredEfforts: Object.freeze(inId ? [] : ['xhigh', 'high'].filter((level) => leading[0]?.efforts?.includes(level))),
    fallbackModel: preferredModels[0],
    fallbackEffort: inId ? null : strongEffort(leading[0]),
  });
}

export const DOCTOR_MODEL_TIERS = Object.freeze(Object.fromEntries(
  ['claude', 'codex', 'antigravity', 'grok'].map((provider) => [provider, doctorTier(provider, MODEL_SEED.vendors[provider])]),
));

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
      'LEAD_TURN_FAILED',
      'RESTART_STOPPED_LEAD',
      'QUEUE_STALLED',
      'BLOCKED_TURN',
      'UNRESOLVED_ASK_STALE',
      'LEADS_CHECK_ERROR',
      'ESCALATION_FAILED',
      'WORKER_RESTART_UNRECOVERED',
      'FLEET_CONTRACT_UNRECOVERED',
      'FLEET_HUB_DOWN',
      FIX_ROUTE_ALERT,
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
const MAX_FALLBACK_TARGETS = 8;
const NO_CONNECTION_RE = /fetch failed|econnrefused|econnreset|und_err_|enotfound|ehostunreach|socket hang up|unreachable/i;
const NOT_READY_RE = /^HTTP 50[234]\b/;
const STRONG_EFFORTS = new Set(['high', 'xhigh', 'max']);
const VALID_MODEL_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/;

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
  return !Object.keys(DOCTOR_MODEL_TIERS).some((provider) => mayLead(provider, modelId, MODEL_SEED.vendors[provider]));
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

export function resolveDoctorModelTier(providerRaw, { customTiers = null, availableModels = null, tier = null } = {}) {
  const provider = normalizeDoctorProvider(providerRaw);
  if (!provider) {
    throw new Error(`Unsupported Doctor provider: ${String(providerRaw)}`);
  }
  // What the hub found in the vendor's list today comes first.
  const base = tier?.model
    ? { ...DOCTOR_MODEL_TIERS[provider], preferredModels: [tier.model], fallbackModel: tier.model, fallbackEffort: tier.effort ?? null }
    : DOCTOR_MODEL_TIERS[provider];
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
    const tier = resolveDoctorModelTier(provider, { customTiers, tier: teloginsSnapshot?.doctorModelTiers?.[provider] });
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
const LEAD_FAILURE_ALERT_RE = /LEAD_TURN_FAILED/i;

export function alertKey(alert) {
  return String(alert || '').split(':', 1)[0].trim();
}

export function classifyAlertKind(alert) {
  const key = alertKey(alert);
  if (DISK_ALERT_RE.test(key)) return 'disk';
  if (IO_PSI_ALERT_RE.test(key)) return 'ioPsi';
  if (SOLE_PROVIDER_EXHAUSTED_RE.test(key)) return 'soleProviderExhausted';
  if (WORKER_RECOVERY_ALERT_RE.test(key)) return 'workerRecovery';
  if (LEAD_FAILURE_ALERT_RE.test(key)) return 'leadFailure';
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
    autoEscalateOnLeadFailure: true,
    failedLeadWindowSec: DEFAULT_FAILED_LEAD_WINDOW_SEC,
    storageOffloadEnabled: false,
    preferredProvider: 'auto',
    preferredCustomProviderId: null,
    preferredModel: null,
    // Models that stand in, in this order, while the chosen one can't be reached. Empty: none does.
    fallbackTargets: [],
    doctorMode: 'full',
    stallThresholdSec: 300,
    providerWaitTimeoutSec: 1200,
    openToolTimeoutSec: 1800,
    askStaleSec: 300,
    nudgeIntervalSec: 600,
    watchdogIntervalMs: 15000,
    // How long a doctor may be silent. It counts from the moment it has a slot, and every sign of work restarts it.
    escalationTimeoutMs: 60000,
    // "owner/name" of the private GitHub repository whose gates every Doctor problem and fix goes through
    // (doctor-fix-route.mjs); empty: no route, no alert.
    fixRouteRepo: '',
  };
}

export function normalizeDoctorMode(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'read-only' || s === 'readonly' || s === 'ro' || s === 'diagnose') return 'read-only';
  if (s === 'full' || s === 'repair' || s === 'edit' || s === 'act') return 'full';
  return null;
}

/** A model server of the person's own runs the model that it names, whatever was chosen for the doctor before. */
const customModel = (cp, wanted) => (wanted && !(cp?.written && cp.models?.length && !cp.models.includes(wanted)) ? wanted : cp?.model) || null;

export function normalizeDoctorTarget(raw, customProviders = []) {
  const s = String(raw || '').trim();
  if (!s || s.toLowerCase() === 'auto') {
    return { targetId: 'auto', provider: 'auto', customProviderId: null, model: null };
  }
  if (s.toLowerCase() === 'inherit') {
    return { targetId: 'inherit', provider: 'inherit', customProviderId: null, model: null };
  }
  if (s.startsWith('custom:')) {
    const rest = s.slice('custom:'.length);
    const sep = rest.indexOf(':');
    const savedId = (sep === -1 ? rest : rest.slice(0, sep)).trim();
    const modelOverride = sep === -1 ? null : (rest.slice(sep + 1).trim() || null);
    if (!savedId) return null;
    const entry = (id) => (Array.isArray(customProviders) ? customProviders.find((c) => c && c.id === id) : null) || null;
    // A server that was added twice is one doctor model.
    const cp = entry(entry(savedId)?.sameAs) || entry(savedId);
    const cpId = cp?.id || savedId;
    const model = customModel(cp, modelOverride);
    return {
      targetId: model ? `custom:${cpId}:${model}` : `custom:${cpId}`,
      provider: 'custom',
      customProviderId: cpId,
      model,
    };
  }
  const norm = normalizeDoctorProvider(s);
  if (norm) return { targetId: norm, provider: norm, customProviderId: null, model: null };
  return null;
}

export function buildDoctorEscalationPrompt({ role, reason, alerts = [], checks = {}, route = null, fixRoute = null, mode = 'full', customDoctor = null, checkOutput = '' }) {
  const effectiveMode = normalizeDoctorMode(mode) || 'full';
  const roleDef = customDoctor
    ? {
        id: customDoctor.id,
        title: customDoctor.name || customDoctor.id,
        mandate: customDoctor.description || 'Diagnose, repair, and verify faults reported by this doctor check.',
        scope: customDoctor.checkCommand ? `Custom check: ${customDoctor.checkCommand}` : 'Configured custom doctor scope.',
        hardBoundaries: ['Never print or leak secrets/tokens', 'Never delete unrelated user files or rewrite git history'],
      }
    : (DOCTOR_ROLES.find((r) => r.id === role) || DOCTOR_ROLES[0]);
  const lines = [
    `You are acting in the TEHarness ${roleDef.title} (${roleDef.id}) role.`,
    `Mandate: ${roleDef.mandate}`,
    `Scope: ${roleDef.scope}`,
    `Hard boundaries: ${roleDef.hardBoundaries.join('; ')}.`,
    `Active route: ${route ? `${route.label || route.provider}:${route.model}${route.effort ? ` (${route.effort})` : ''}` : 'auto'}.`,
    `Execution mode: ${effectiveMode === 'read-only' ? 'READ-ONLY (diagnosis only)' : 'FULL REPAIR (tools enabled; diagnose, safely fix root cause, and verify)'}.`,
    `Trigger reason: ${reason}`,
    ...(customDoctor
      ? [
          ...(customDoctor.cwd ? [`Working folder: ${customDoctor.cwd}`] : []),
          ...(checkOutput ? [`Check output:\n${scrubSecrets(String(checkOutput)).slice(0, 4000)}`] : []),
        ]
      : [
          `Actionable alerts (${alerts.length}): ${alerts.length ? alerts.join(' | ') : 'none'}.`,
          `Live checks: storeHealthy=${checks.storeHealthy !== false}, installedClis=${checks.installedClis ?? 0}, healthyProviders=[${(checks.healthyLeadProviders || []).join(', ')}], activeRuns=${checks.activeRunsCount ?? 0}, stalledLeads=[${(checks.stalledLeads || []).join(', ')}], failedLeads=[${(checks.failedLeads || []).map((f) => `${f.leadId}(${f.errorCode})`).join(', ')}], failedWorkers=${checks.failedWorkersCount ?? 0}.`,
          ...((checks.failedLeads || []).slice(0, 4).map((f) => `Failed lead detail: ${f.leadName || f.leadId} (${f.leadId}, provider=${f.provider}, model=${f.model || 'unknown'}, errorCode=${f.errorCode}): ${f.errorSummary}`)),
          ...buildFixRouteLines(fixRoute),
        ]),
    effectiveMode === 'read-only'
      ? 'Provide a concise, actionable root-cause diagnosis and concrete next verification or remediation steps without mutating files.'
      : 'Diagnose the root cause, apply a safe verified fix within scope, re-verify that the fault is cleared, and report concisely what you changed and verified.',
  ];
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Autonomous Doctor Engine for TEHarness (Durable, Multi-Role, Failover-Ready)
// ---------------------------------------------------------------------------

export function parseDarwinVmStatAvailableBytes(text, totalMemBytes = os.totalmem()) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const pageMatch = /page size of\s+(\d+)\s+bytes/i.exec(text);
  const pageSize = pageMatch ? Number(pageMatch[1]) : 4096;
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null;
  const readPages = (label) => {
    const m = new RegExp(`^Pages\\s+${label}:\\s+([0-9.]+)`, 'mi').exec(text);
    if (!m) return 0;
    const n = Number(m[1].replace(/\./g, ''));
    return Number.isFinite(n) && n >= 0 ? n : 0;
  };
  const availPages = readPages('free') + readPages('inactive') + readPages('speculative') + readPages('purgeable');
  if (availPages <= 0) return null;
  const availBytes = availPages * pageSize;
  return Number.isFinite(totalMemBytes) && totalMemBytes > 0
    ? Math.min(totalMemBytes, availBytes)
    : availBytes;
}

function readDefaultHostMemory() {
  const totalBytes = os.totalmem();
  let availableBytes = os.freemem();
  if (process.platform === 'linux') {
    try {
      const m = /^MemAvailable:\s+(\d+)\s+kB\s*$/m.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
      if (m) {
        const parsed = Number(m[1]) * 1024;
        if (Number.isFinite(parsed) && parsed >= 0) availableBytes = parsed;
      }
    } catch {}
  } else if (process.platform === 'darwin') {
    try {
      const raw = execFileSync('vm_stat', [], { encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'] });
      const parsed = parseDarwinVmStatAvailableBytes(raw, totalBytes);
      if (Number.isFinite(parsed) && parsed >= 0) availableBytes = parsed;
    } catch {}
  }
  if (totalBytes > 0 && availableBytes > totalBytes) availableBytes = totalBytes;
  return { totalBytes, availableBytes };
}

export function createDoctorEngine({
  getState,
  teloginsStore,
  store,
  apiClient,
  getActiveRuns = () => new Map(),
  probeDrivers = null,
  runDoctorAgent = null,
  runCustomCheck = null,
  recoverFailedLead = null,
  recoverRestartStoppedLead = null,
  kickStalledLeadQueue = null,
  getWorkerRecoveryReport = null,
  refreshRemoteRecovery = null,
  verifyWorkerRecovery = null,
  checkFleetHealthAndRecover = null,
  getFleetSummary = null,
  nowMsFn = () => Date.now(),
  readHostMemory = null,
  onStateChange = () => {},
  onJournalEntry = () => {},
  onBoardNote = null,
  runGh = null,
  releaseRoot = null,
  fetchImpl = null,
  probeCustomEndpoints = undefined,
  doctorRunMaxMs = 30 * 60_000,
  // A model server that loads answers with an error for up to a few minutes. One that is off does not answer at all.
  serverReadyMs = 5 * 60_000,
  serverLookMs = 3000,
} = {}) {
  // `busy` covers the checks only: a doctor may work for many minutes, and the hub keeps watching meanwhile.
  let busy = null;
  let doctorAtWork = null; // the built-in doctor that runs now: { role, model, since }
  let doctorOwed = false; // something new came up while it was at work
  let stopped = false;
  let pendingLeadFailurePass = false;
  let timer = null;
  const doctorRuns = new Set(); // one AbortController for each doctor that runs
  let slots = null; // the slots of the chosen model server, as it last said
  let slotsAsked = 0;
  let slotsAnswered = 0;
  let lastActionableSet = new Set();
  const observeHost = createHostSamples();
  let lastChecks = {};
  let activeAlerts = [];
  let suppressedAlerts = [];
  let leadRouteAvailable = true;
  let activeRoute = null;
  let failoverChain = [];
  const customEndpointHealth = new Map(); // customProviderId -> { ok, checkedAtMs, reason, status }
  const CUSTOM_ENDPOINT_HEALTH_TTL_MS = 10_000;
  const shouldProbeCustomEndpoints = () => (
    probeCustomEndpoints === true
    || typeof fetchImpl === 'function'
    || (probeCustomEndpoints !== false && !process.env.NODE_TEST_CONTEXT)
  );
  // Every problem the Doctor sees becomes an issue in the configured repository, and only a merged pull request
  // released from main fixes it (doctor-fix-route.mjs).
  const fixRoute = createDoctorFixRoute({
    getRepo: () => getPolicy().fixRouteRepo,
    runGh,
    releaseRoot,
    nowMsFn,
    getLedger: () => ensurePersistedState().fixRoute,
    onChange: () => onStateChange(),
    onJournal: (summary, details) => appendJournal({ kind: 'fix-route', role: 'lead-doctor', summary, details }),
    onBoardNote,
  });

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
    if (!ds.escalatedIncidents || typeof ds.escalatedIncidents !== 'object') ds.escalatedIncidents = {};
    if (!Array.isArray(ds.recentJournal)) ds.recentJournal = [];
    if (!ds.fixRoute || typeof ds.fixRoute !== 'object') ds.fixRoute = { problems: {} };
    if (!Array.isArray(ds.customDoctors)) ds.customDoctors = [];
    if (!ds.roleOverrides || typeof ds.roleOverrides !== 'object') ds.roleOverrides = {};
    return ds;
  }

  function sanitizeCustomDoctorEntry(raw, existing = null) {
    const now = nowIso();
    const name = scrubSecrets(String(raw?.name ?? existing?.name ?? '')).trim().slice(0, 80);
    if (!name) throw new Error('Doctor name is required.');
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28) || 'doctor';
    const id = existing?.id || (typeof raw?.id === 'string' && /^[a-z0-9][a-z0-9_-]{1,60}$/.test(raw.id.trim())
      ? raw.id.trim()
      : `doc_${slug}_${crypto.randomBytes(2).toString('hex')}`);
    const description = scrubSecrets(String(raw?.description ?? existing?.description ?? '')).trim().slice(0, 240);
    const checkCommand = scrubSecrets(String(raw?.checkCommand ?? existing?.checkCommand ?? '')).trim().slice(0, 500);
    const cwd = scrubSecrets(String(raw?.cwd ?? existing?.cwd ?? '')).trim().slice(0, 300);
    const intervalRaw = raw?.intervalSec !== undefined ? Number(raw.intervalSec) : (existing?.intervalSec ?? 600);
    const intervalSec = Number.isFinite(intervalRaw) ? Math.max(30, Math.min(86400, Math.round(intervalRaw))) : 600;
    const mode = normalizeDoctorMode(raw?.mode ?? existing?.mode) || 'full';
    const targetId = typeof raw?.targetId === 'string' && raw.targetId.trim()
      ? raw.targetId.trim().slice(0, 140)
      : (existing?.targetId || 'inherit');
    const enabled = typeof raw?.enabled === 'boolean' ? raw.enabled : (existing?.enabled !== false);
    return {
      id, builtIn: false, name, description, checkCommand, cwd, intervalSec, mode, targetId, enabled,
      createdAt: existing?.createdAt || now, updatedAt: now,
      lastCheckAt: existing?.lastCheckAt || null, lastRunAt: existing?.lastRunAt || null,
      lastStatus: enabled ? (existing?.lastStatus || 'idle') : 'paused',
      lastExitCode: existing?.lastExitCode ?? null,
      lastSummary: existing?.lastSummary || '', lastOutput: existing?.lastOutput || '',
    };
  }

  /** A saved choice as the list of models has it now. */
  const currentTarget = (saved, teloginsSnap) => {
    const target = typeof saved === 'string' && saved.trim() ? saved.trim() : 'inherit';
    return normalizeDoctorTarget(target, getCustomProvidersFromSnap(teloginsSnap))?.targetId || target;
  };

  function listDoctors(teloginsSnap, policy, roles, defaultChain, defaultSelected) {
    const ds = ensurePersistedState();
    const overrides = ds.roleOverrides || {};
    const builtIns = roles.map((r) => {
      const ov = overrides[r.id] || {};
      const roleEnabled = policy.enabled !== false && ov.enabled !== false;
      const roleMode = normalizeDoctorMode(ov.mode) || normalizeDoctorMode(policy.doctorMode) || 'full';
      const targetId = currentTarget(ov.targetId, teloginsSnap);
      const resolved = targetId === 'inherit' ? defaultSelected : firstUsable(doctorRoutes(targetId, teloginsSnap, policy, defaultChain));
      return {
        id: r.id, builtIn: true, name: r.title || r.shortName || r.id, shortName: r.shortName || r.id,
        description: r.scope || '', checkCommand: '', cwd: '',
        intervalSec: Math.round((Number(policy.watchdogIntervalMs) || 15000) / 1000),
        enabled: roleEnabled, mode: roleMode, targetId,
        resolvedRoute: resolved ? { provider: resolved.provider, customProviderId: resolved.customProviderId || null, label: resolved.label || resolved.provider, model: resolved.model, effort: resolved.effort || null, ready: Boolean(resolved.ready) } : null,
        status: !roleEnabled ? 'paused' : doctorAtWork?.role === r.id ? 'running' : r.status, alertCount: r.alertCount || 0, alerts: r.alerts || [],
        lastCheckAt: r.lastCheckAt || null, lastRunAt: ds.lastWakeAt || null,
        lastSummary: r.alerts?.length ? r.alerts[0] : 'Healthy',
      };
    });
    const customs = (ds.customDoctors || []).map((c) => {
      const roleMode = normalizeDoctorMode(c.mode) || normalizeDoctorMode(policy.doctorMode) || 'full';
      const targetId = currentTarget(c.targetId, teloginsSnap);
      const resolved = targetId === 'inherit' ? defaultSelected : firstUsable(doctorRoutes(targetId, teloginsSnap, policy, defaultChain));
      const effEnabled = policy.enabled !== false && c.enabled !== false;
      return {
        ...c, builtIn: false, shortName: c.name.slice(0, 18), enabled: c.enabled !== false,
        mode: roleMode, targetId,
        resolvedRoute: resolved ? { provider: resolved.provider, customProviderId: resolved.customProviderId || null, label: resolved.label || resolved.provider, model: resolved.model, effort: resolved.effort || null, ready: Boolean(resolved.ready) } : null,
        status: !effEnabled ? 'paused' : (c.lastStatus || 'idle'),
        alertCount: effEnabled && c.lastStatus === 'fault' ? 1 : 0,
        alerts: effEnabled && c.lastStatus === 'fault' ? [`CUSTOM_DOCTOR_FAULT:${c.id}`] : [],
      };
    });
    return [...builtIns, ...customs];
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

  function getCustomProvidersFromSnap(teloginsSnap) {
    const raw = teloginsSnap?.customProviders;
    if (Array.isArray(raw)) return raw;
    if (typeof teloginsStore?.getPublicCustomProviders === 'function') {
      try { return teloginsStore.getPublicCustomProviders() || []; } catch {}
    }
    return [];
  }

  async function probeCustomProviderEndpoint(cp, { timeoutMs = 2000, force = false } = {}) {
    if (!cp || !cp.id) return { ok: false, reason: 'custom-provider-missing' };
    if (cp.enabled === false) return { ok: false, reason: 'custom-provider-disabled' };
    if (cp.kind === 'custom-cli') return { ok: true, reason: 'custom-cli' };
    if (!shouldProbeCustomEndpoints()) return { ok: true, reason: 'probe-skipped' };
    const now = nowMsFn();
    const cached = customEndpointHealth.get(cp.id);
    if (!force && cached && (now - cached.checkedAtMs) < CUSTOM_ENDPOINT_HEALTH_TTL_MS) {
      return cached;
    }
    const rawUrl = String(cp.baseUrl || '').trim();
    if (!rawUrl) {
      const rec = { ok: false, checkedAtMs: now, reason: 'custom-endpoint-missing-url', status: 0 };
      customEndpointHealth.set(cp.id, rec);
      return rec;
    }
    let origin = '';
    try {
      origin = new URL(rawUrl).origin;
    } catch {
      const rec = { ok: false, checkedAtMs: now, reason: 'custom-endpoint-invalid-url', status: 0 };
      customEndpointHealth.set(cp.id, rec);
      return rec;
    }
    const cleanBase = rawUrl.replace(/\/+$/, '');
    const probeUrls = [`${origin}/health`, cleanBase.endsWith('/v1') ? `${cleanBase}/models` : `${cleanBase}/v1/models`];
    const fn = typeof fetchImpl === 'function' ? fetchImpl : fetch;
    let lastStatus = 0;
    let lastReason = 'custom-endpoint-unreachable';
    for (const url of probeUrls) {
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), timeoutMs);
      t.unref?.();
      try {
        const res = await fn(url, {
          method: 'GET',
          headers: { connection: 'close' },
          signal: ac.signal,
        });
        lastStatus = Number(res?.status) || 0;
        if (res?.ok) {
          if (url.endsWith('/health')) {
            const body = await res.json().catch(() => null);
            if (body && body.ok === false) {
              lastReason = 'custom-endpoint-unhealthy';
              continue;
            }
          } else if (res?.body && !res.bodyUsed) {
            void res.body.cancel().catch(() => {});
          }
          const rec = { ok: true, checkedAtMs: now, reason: 'custom-endpoint-healthy', status: lastStatus };
          customEndpointHealth.set(cp.id, rec);
          return rec;
        }
        if (res?.body && !res.bodyUsed) void res.body.cancel().catch(() => {});
        if (lastStatus !== 404 && lastStatus !== 405) {
          lastReason = `custom-endpoint-http-${lastStatus}`;
        }
      } catch {
        lastReason = 'custom-endpoint-unreachable';
      } finally {
        clearTimeout(t);
      }
    }
    const rec = { ok: false, checkedAtMs: now, reason: lastReason, status: lastStatus };
    customEndpointHealth.set(cp.id, rec);
    return rec;
  }

  async function refreshCustomProviderHealth(teloginsSnap, { force = false } = {}) {
    if (!shouldProbeCustomEndpoints()) return;
    const cps = getCustomProvidersFromSnap(teloginsSnap).filter((c) => c && c.id && c.enabled !== false && c.kind !== 'custom-cli');
    await Promise.all(cps.map((cp) => probeCustomProviderEndpoint(cp, { force }).catch(() => null)));
  }

  function makeCustomRoute(cp, modelOverride, cooldowns, mode = 'full') {
    if (!cp) return null;
    const chosenModel = customModel(cp, typeof modelOverride === 'string' ? modelOverride.trim() : '')
      || (Array.isArray(cp.models) && cp.models[0]) || 'custom-model';
    const cdKey = `custom:${cp.id}`;
    const cd = cooldowns[cdKey] || cooldowns.custom || null;
    const inCooldown = Boolean(cd);
    const enabled = cp.enabled !== false;
    const epHealth = customEndpointHealth.get(cp.id) || null;
    const endpointHealthy = !epHealth || epHealth.ok !== false;
    return {
      rank: 0,
      provider: 'custom',
      customProviderId: cp.id,
      label: cp.label || cp.id,
      model: chosenModel,
      effort: null,
      protocol: cp.protocol || 'openai',
      baseUrl: cp.baseUrl || '',
      kind: cp.kind || 'api-key',
      mode: normalizeDoctorMode(mode) || 'full',
      source: 'custom-provider',
      verifiedInCatalog: true,
      cliInstalled: true,
      cliHealthy: enabled && endpointHealthy,
      cliVersion: null,
      accountEnabled: enabled,
      accountHealth: !enabled ? 'disabled' : (endpointHealthy ? 'healthy' : 'unreachable'),
      inCooldown,
      cooldownUntil: cd?.until || null,
      cooldownReason: cd?.reason || null,
      ready: enabled && endpointHealthy && !inCooldown,
      reason: inCooldown
        ? `cooldown:${cd.kind}`
        : (!enabled ? 'custom-provider-disabled' : (!endpointHealthy ? (epHealth.reason || 'custom-endpoint-unreachable') : 'custom-provider-ready')),
      targetId: `custom:${cp.id}:${chosenModel}`,
    };
  }

  /** The model that was chosen for the doctors in general. */
  function chosenTarget(policy, customProviders) {
    const raw = String(policy.preferredProvider || 'auto').trim();
    if (raw.toLowerCase() !== 'custom') return raw;
    const id = policy.preferredCustomProviderId || (customProviders.find((c) => c && c.enabled !== false) || customProviders[0])?.id || '';
    return `custom:${id}${policy.preferredModel ? `:${policy.preferredModel}` : ''}`;
  }

  /** The person's own model server that the doctors use, or null when a vendor's model was chosen. */
  function chosenInstance() {
    const customProviders = getCustomProvidersFromSnap(null);
    const target = normalizeDoctorTarget(chosenTarget(getPolicy(), customProviders), customProviders);
    return (target?.provider === 'custom' && customProviders.find((c) => c && c.id === target.customProviderId)) || null;
  }

  async function refreshSlots() {
    if (!shouldProbeCustomEndpoints()) return slots;
    const cp = chosenInstance();
    const turn = (slotsAsked += 1);
    const read = cp ? { ...await readDoctorSlots(cp.baseUrl, fetchImpl ? { fetchImpl } : {}), instanceId: cp.id } : null;
    if (turn > slotsAnswered) { // a slow answer never replaces a newer one
      slotsAnswered = turn;
      slots = read;
    }
    return slots;
  }

  async function setReservedSlots(reserved) {
    const no = (error, message) => ({ ok: false, error, message, doctor: getSnapshot() });
    const cp = chosenInstance();
    if (!cp) return no('no_instance', 'Slots can be reserved on a model server of your own. The chosen doctor model runs at its vendor.');
    if (!Number.isSafeInteger(reserved) || reserved < 0) return no('invalid_number', 'The number of reserved slots is a whole number from 0.');
    const name = cp.label || cp.id;
    const answer = await reserveDoctorSlots(cp.baseUrl, reserved, fetchImpl ? { fetchImpl } : {});
    if (answer.ok) {
      slotsAnswered = slotsAsked += 1;
      slots = { ...answer.slots, instanceId: cp.id };
    } else await refreshSlots();
    if (answer.ok) {
      const message = `${name}: ${slots.reserved} of ${slots.total} slots reserved for doctors.`;
      appendJournal({ kind: 'policy', role: 'route-doctor', summary: message, route: activeRoute });
      onStateChange();
      return { ok: true, message, doctor: getSnapshot() };
    }
    onStateChange();
    if (slots?.state === 'ok') return no('refused', `${name} did not take the number${answer.message ? `: ${answer.message}` : '.'}`);
    return slots?.state === 'away'
      ? no('instance_away', `${name} does not answer, so nothing was changed.`)
      : no('not_supported', `${name} can't reserve slots, so nothing was changed.`);
  }

  /** Why this model can't be used at all now, or null. Loading, being busy and a run that failed are no such reasons. */
  function cantUse(route) {
    if (route.provider === 'custom') {
      if (route.reason === 'custom-provider-missing') return 'it is no longer set up';
      if (!route.accountEnabled) return 'it is switched off';
      const health = customEndpointHealth.get(route.customProviderId);
      return health && !health.ok && !health.status ? 'it does not answer' : null;
    }
    if (!route.accountEnabled) return 'it is switched off';
    if (!route.cliInstalled) return 'it is not installed';
    if (route.reason === 'cooldown:usage-limit' || /limit|exhaust|quota/i.test(route.accountHealth || '')) return 'it is at its usage limit';
    if (route.reason === 'cooldown:auth-error' || route.accountHealth !== 'healthy') return 'it is not signed in';
    return route.cliHealthy ? null : 'its program does not start';
  }

  /**
   * The model of a doctor and then the fallback list, in order. Only this list decides who stands in, and only for a
   * model that can't be used. "auto" is the first healthy vendor.
   */
  function doctorRoutes(target, teloginsSnap, policy, chain) {
    const mode = normalizeDoctorMode(policy.doctorMode) || 'full';
    const customProviders = getCustomProvidersFromSnap(teloginsSnap);
    const cooldowns = pruneExpiredCooldowns();
    const routes = [];
    const add = (route, fallback) => {
      const same = (r) => r.provider === route.provider && r.customProviderId === route.customProviderId && r.model === route.model;
      if (!routes.some(same)) routes.push({ ...route, mode, ...(fallback ? { fallback: true } : {}) });
    };
    const own = !target || target === 'inherit' ? chosenTarget(policy, customProviders) : target;
    for (const [i, id] of [own, ...(Array.isArray(policy.fallbackTargets) ? policy.fallbackTargets : [])].entries()) {
      const t = normalizeDoctorTarget(id, customProviders);
      const vendors = chain.filter((c) => c.provider !== 'custom');
      if (t?.provider === 'auto') {
        const ready = vendors.filter((c) => c.ready);
        for (const row of ready.length ? ready : vendors) add(row, i > 0);
      } else if (t && t.provider !== 'custom') {
        const row = vendors.find((c) => c.provider === t.provider);
        if (row) add(row, i > 0);
      } else if (t || i === 0) {
        const cp = customProviders.find((c) => c && c.id === t?.customProviderId);
        add(cp ? makeCustomRoute(cp, t.model, cooldowns, mode) : {
          rank: 0, provider: 'custom', customProviderId: t?.customProviderId || null, label: t?.customProviderId || 'The chosen model server',
          model: t?.model || 'none', effort: null, accountEnabled: false, ready: false, reason: 'custom-provider-missing',
        }, i > 0);
      }
    }
    return routes;
  }

  const firstUsable = (routes) => routes.find((r) => !cantUse(r)) || routes[0] || null;
  const routeName = (route) => (route.provider === 'custom' ? route.label || route.customProviderId : `${route.provider} · ${route.model}`);

  /** What there is to say about the model that a doctor would use now, or ''. */
  function routeNote(route, teloginsSnap, policy, chain) {
    const why = route && cantUse(route);
    if (why) return why.replace(/^it is /, '').replace(/^it /, '');
    if (route?.fallback) return `stands in for ${routeName(doctorRoutes(null, teloginsSnap, policy, chain)[0])}`;
    return route?.provider === 'custom' && !route.ready ? 'not ready yet' : '';
  }

  /**
   * Waits for a person's own model server: it may be loading, for up to a few minutes. One that does not answer is
   * asked three times. Returns why it can't be used, or null.
   */
  async function notReady(route, until) {
    if (route.provider !== 'custom') return null;
    const cp = getCustomProvidersFromSnap(null).find((c) => c && c.id === route.customProviderId);
    for (let silent = 0; ;) {
      const health = await probeCustomProviderEndpoint(cp, { force: true });
      if (health.ok) return null;
      silent = health.status ? 0 : silent + 1;
      if (silent >= 3) return 'it does not answer';
      if (stopped || Date.now() >= until) return 'it was not ready in time';
      await new Promise((resolve) => { setTimeout(resolve, serverLookMs); });
    }
  }

  /** One run of a doctor. It ends when nothing came from it for the time in the policy, or after the longest time. */
  async function runWithLimits(route, request, silenceMs) {
    const ac = new AbortController();
    const startedAt = Date.now();
    let lastSign = startedAt;
    let ended = null;
    const timer = setInterval(() => {
      const now = Date.now();
      if (now - startedAt >= doctorRunMaxMs) ended = `it was not done after ${Math.round(doctorRunMaxMs / 60_000)} minutes`;
      else if (now - lastSign >= silenceMs) ended = `nothing came from it for ${Math.round(silenceMs / 1000)} seconds`;
      if (ended) ac.abort(new Error(ended));
    }, Math.min(1000, Math.max(20, silenceMs / 10)));
    timer.unref?.();
    doctorRuns.add(ac);
    try {
      const res = await runDoctorAgent({
        ...request, route, timeoutMs: doctorRunMaxMs, signal: ac.signal,
        // A tool that runs is work, too, and has a time limit of its own.
        onActivity: ({ toolRuns = false } = {}) => { lastSign = toolRuns ? Infinity : Date.now(); },
      });
      if (res?.ok) return res;
      return { ...res, ok: false, error: ended || res?.error || res?.text || 'it gave no reason' };
    } catch (err) {
      return { ok: false, error: ended || err?.message || 'it gave no reason' };
    } finally {
      clearInterval(timer);
      doctorRuns.delete(ac);
    }
  }

  /** The doctor could not even begin, and has done nothing: the same as a model that can't be used. */
  function neverBegan(route, res) {
    if (res.toolCalls) return null;
    const text = String(res.error || '');
    if (route.provider === 'custom') return NO_CONNECTION_RE.test(text) ? 'it does not answer' : null;
    const { kind } = classifyDoctorFailure(text);
    if (kind === 'usage-limit') return 'it is at its usage limit';
    if (kind === 'auth-error') return 'it is not signed in';
    return /\bENOENT\b|command not found/i.test(text) ? 'it is not installed' : null;
  }

  /**
   * Runs a doctor on the first model of its list that can be used. A doctor that ran and failed is not started again on
   * the next one: its failure is the result.
   */
  async function runDoctorOn(routes, requestFor, silenceMs) {
    const passed = [];
    for (const route of routes) {
      const own = route.provider === 'custom';
      const until = Date.now() + serverReadyMs;
      let kind = 'unavailable';
      let why = null;
      while (!why) {
        // A server of the person's own is asked now: what the last check said about it may be old.
        why = (own && route.accountEnabled ? null : cantUse(route)) || await notReady(route, until);
        if (why) break;
        const res = await runWithLimits(route, requestFor(route), Math.max(own ? 60_000 : 5000, silenceMs));
        if (res.ok) return { ok: true, route, res, passed };
        const error = scrubSecrets(String(res.error)).replace(/\s+/g, ' ').trim().slice(0, 180);
        if (!own) kind = recordProviderCooldown(route.provider, error)?.kind || 'runtime-error';
        else if (!res.toolCalls && NOT_READY_RE.test(error) && Date.now() < until && !stopped) continue;
        why = neverBegan(route, res);
        if (!why) return { ok: false, route, res, error, passed, kind: own ? 'runtime-error' : kind };
      }
      passed.push({ provider: route.provider, model: route.model, name: routeName(route), error: why, cooldownKind: kind });
    }
    return { ok: false, route: null, passed };
  }

  const passedText = (passed) => passed.map((p) => `${p.name} can't be used, ${p.error}`).join('; ');

  function buildAvailableDoctorTargets(teloginsSnap, tiers, chain) {
    const customProviders = getCustomProvidersFromSnap(teloginsSnap);
    const cooldowns = pruneExpiredCooldowns();
    const targets = [];
    const cliOnly = chain.filter((c) => c.provider !== 'custom');
    const autoPick = cliOnly.find((c) => c.ready) || cliOnly[0] || chain[0] || null;
    targets.push({
      id: 'auto',
      kind: 'auto',
      provider: 'auto',
      customProviderId: null,
      model: autoPick?.model || 'auto',
      label: `Auto failover (${autoPick ? `${autoPick.provider} · ${autoPick.model}` : 'default'})`,
      ready: Boolean(autoPick?.ready),
      reason: autoPick?.reason || 'auto',
    });
    for (const cp of customProviders) {
      if (!cp || !cp.id || cp.sameAs) continue;
      const models = Array.isArray(cp.models) && cp.models.length > 0
        ? [...new Set([cp.model, ...cp.models].filter((m) => typeof m === 'string' && m.trim()))]
        : [cp.model || 'custom-model'];
      for (const m of models) {
        const route = makeCustomRoute(cp, m, cooldowns);
        targets.push({
          id: `custom:${cp.id}:${m}`,
          kind: 'custom',
          provider: 'custom',
          customProviderId: cp.id,
          model: m,
          label: `${cp.label || cp.id}${m !== cp.label && m !== cp.id && !(cp.written && models.length === 1) ? ` · ${m}` : ''}`,
          ready: Boolean(route?.ready),
          reason: route?.reason || 'custom-provider',
          baseUrl: cp.baseUrl || '',
        });
      }
    }
    for (const prov of LEAD_PROVIDER_ORDER) {
      const c = chain.find((row) => row.provider === prov) || tiers[prov];
      if (!c) continue;
      targets.push({
        id: prov,
        kind: 'cli',
        provider: prov,
        customProviderId: null,
        model: c.model,
        effort: c.effort || null,
        label: `${prov} · ${c.model}${c.effort ? ` (${c.effort})` : ''}`,
        ready: Boolean(c.ready),
        reason: c.reason || (c.cliHealthy ? 'healthy' : 'unavailable'),
      });
    }
    return targets;
  }

  function buildFailoverChain(teloginsSnap, policy) {
    const tiers = resolveAllDoctorModelTiers({ teloginsSnapshot: teloginsSnap });
    const cooldowns = pruneExpiredCooldowns();
    const customProviders = getCustomProvidersFromSnap(teloginsSnap);
    const preferredRaw = String(policy.preferredProvider || 'auto').trim().toLowerCase();
    const isCustomPreferred = preferredRaw === 'custom' || preferredRaw.startsWith('custom:');
    const preferred = isCustomPreferred ? null : normalizeDoctorProvider(preferredRaw);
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

    const doctorMode = normalizeDoctorMode(policy.doctorMode) || 'full';
    if (isCustomPreferred) {
      const targetId = preferredRaw.startsWith('custom:')
        ? String(policy.preferredProvider || '').trim()
        : (policy.preferredCustomProviderId ? `custom:${policy.preferredCustomProviderId}${policy.preferredModel ? `:${policy.preferredModel}` : ''}` : null);
      const parsed = targetId ? normalizeDoctorTarget(targetId, customProviders) : null;
      const cp = (parsed?.customProviderId && customProviders.find((c) => c && c.id === parsed.customProviderId))
        || customProviders.find((c) => c && c.enabled !== false)
        || customProviders[0]
        || null;
      if (cp) {
        const customRoute = makeCustomRoute(cp, policy.preferredModel || parsed?.model || cp.model, cooldowns, doctorMode);
        if (customRoute) chain.unshift(customRoute);
      }
    }
    for (const row of chain) row.mode = doctorMode;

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

    // The rows above are the ways that a lead can go. A doctor goes only the way that its own list says.
    if (preferredRaw !== 'auto') selected = firstUsable(doctorRoutes(null, teloginsSnap, policy, chain));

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
    let hasUnboundedTool = false;
    for (const te of runningEvents) {
      const parsedInput = parseToolEventInputObj(te);
      const rawName = resolveEffectiveToolEventName(te, parsedInput);
      if (rawName) nameSet.add(rawName);
      const req = extractRequestedWaitSec(te, parsedInput);
      if (req > requestedWaitSec) requestedWaitSec = req;
      if (rawName && !EXPLICIT_WAIT_TOOL_RE.test(rawName) && !(/^run_command$/i.test(rawName) && req > 0)) {
        hasUnboundedTool = true;
      }
    }
    if (nameSet.size === 0 && run?.openToolNames) {
      for (const n of run.openToolNames) {
        const clean = String(n || '').trim();
        if (clean) nameSet.add(clean);
      }
    }
    const toolNames = [...nameSet].slice(0, 6);
    const isExplicitWait = toolNames.length > 0 && !hasUnboundedTool && (
      toolNames.every((n) => EXPLICIT_WAIT_TOOL_RE.test(n))
      || (requestedWaitSec > 0 && toolNames.every((n) => EXPLICIT_WAIT_TOOL_RE.test(n) || /^run_command$/i.test(n)))
    );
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

  // Transport revisions and elapsed counters can advance without new output.
  // This projection is advisory. A quiet remote call may still be doing work.
  let remoteSamples = new Map();
  function observeRemoteLead(lead, worker, run, nowMs, policy, nextSamples, notes) {
    if (worker.status !== 'running' || worker.placement !== 'connect'
        || worker.connectRoute?.kind !== 'lead' || !worker.contractId
        || run?.providerWait || run?.cancelled || (lead.asks || []).some(a => a && !a.resolved)) return;
    const msg = lead.messages?.findLast(m => m?.workerId === worker.id && m.streaming === true);
    if (!msg) return;
    const key = JSON.stringify([lead.id, worker.id, worker.contractId, msg.id]);
    const events = Array.isArray(msg.toolEvents) ? msg.toolEvents : [];
    const sig = crypto.createHash('sha256')
      .update(String(msg.text || ''))
      .update(JSON.stringify([msg.toolCallCount, events.map(e => [e?.id, e?.name, e?.startedAt, e?.status])]))
      .digest('hex');
    const prior = remoteSamples.get(key);
    const since = prior?.sig === sig && prior.since <= nowMs ? prior.since : nowMs;
    nextSamples.set(key, {sig, since});
    const quietSec = Math.floor((nowMs - since) / 1000);
    const thresholdSec = Math.max(1800, (Number(policy.stallThresholdSec) || 300) * 2);
    if (quietSec >= thresholdSec) {
      const openTools = events.filter(e => ['running', 'pending'].includes(e?.status)).length;
      notes.push({leadId:lead.id, workerId:worker.id, quietSec, openTools});
    }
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

    await Promise.all([refreshCustomProviderHealth(teloginsSnap), refreshSlots()]);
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
    let hostSample = null;
    try {
      const hostMem = typeof readHostMemory === 'function' ? readHostMemory() : readDefaultHostMemory();
      const totalMem = Number(hostMem?.totalBytes) > 0 ? Number(hostMem.totalBytes) : os.totalmem();
      const freeMem = Number.isFinite(Number(hostMem?.availableBytes)) ? Number(hostMem.availableBytes) : os.freemem();
      freePct = totalMem > 0 ? Number(((freeMem / totalMem) * 100).toFixed(1)) : 100;
      load1m = Number((os.loadavg()[0] || 0).toFixed(2));
      cpuCount = os.cpus().length || 1;
      if (totalMem > 0) hostSample = await observeHost(nowMsFn(), freePct);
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
    const quietRemoteWorkers = [];
    const nextSamples = new Map();
    const failedWorkers = [];
    const failedLeads = [];
    const failedLeadMap = new Map();
    const restartStoppedLeads = [];
    const stalledQueueLeadIds = [];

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
        // What waits behind /pause waits because the person wants it to.
        const head = Array.isArray(lead.queue) && !lead.paused ? lead.queue[0] : null;
        // An idle lead (no live run) whose oldest queued message is past the stall threshold is stuck, whatever the
        // reason; a turn parked on purpose until an account's usage resets (head.wait) or deferred (notBeforeMs) is not.
        if (!run && head && !head.wait && !(Number(head.notBeforeMs) > nowMs) && !head.resourceHeldSince) {
          const queuedSec = Math.max(0, Math.round((nowMs - Date.parse(head.at || '')) / 1000));
          if (Number.isFinite(queuedSec) && queuedSec >= 15) {
            stalledQueueLeadIds.push(lead.id);
          }
          if (Number.isFinite(queuedSec) && queuedSec >= (Number(policy.stallThresholdSec) || 900)) {
            const why = String(head.statusLine || (lead.status === 'working' || lead.inflight ? 'busy_without_run' : 'no_status'))
              .replace(/[^\w.%-]+/g, '_').slice(0, 60);
            rawAlerts.push(`QUEUE_STALLED:${lead.id}@${queuedSec}s_${why}`);
          }
        }
        if (st?.resumeOnRestart !== false && !lead.paused && !run && !(Array.isArray(lead.queue) && lead.queue.length)
            && lead.stoppedByRestart && typeof lead.stoppedByRestart === 'object') {
          const stopNote = String(lead.stoppedByRestart.note || '');
          // Strict allowlist: only auto-recover legacy retry-cap stops; never override safety stops
          // (unconfirmed orphan process, externalApi, execMode mismatch, expired approval, or recovery off).
          const legacyRetryCapStop = /Automatic retry has ended/i.test(stopNote);
          if (legacyRetryCapStop) {
            restartStoppedLeads.push(lead.id);
            rawAlerts.push(`RESTART_STOPPED_LEAD:${lead.id}`);
          }
        }
        const heldSince = Date.parse(head?.resourceHeldSince || '');
        if (!run && Number.isFinite(heldSince)) {
          const heldSec = Math.max(0, Math.round((nowMs - heldSince) / 1000));
          if (heldSec >= (Number(policy.stallThresholdSec) || 900)) {
            rawAlerts.push(`BLOCKED_TURN:${lead.id}@${heldSec}s_resource_gate`);
          }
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
          observeRemoteLead(lead, w, run, nowMs, policy, nextSamples, quietRemoteWorkers);
          if (w.status === 'failed') {
            failedWorkers.push(`${lead.id}/${w.id}`);
          }
        }
        const leadWs = Array.isArray(st?.workspaces)
          ? st.workspaces.find((w) => w && w.id === lead.workspaceId)
          : null;
        const failedInfo = findUnrecoveredFailedLead(lead, {
          hasLiveRun: Boolean(run),
          nowMs,
          failedLeadWindowSec: policy.failedLeadWindowSec,
          microVmContained: leadWs?.isolationMode === 'microvm-luks2',
        });
        if (failedInfo) {
          failedLeads.push({
            leadId: failedInfo.leadId,
            leadName: failedInfo.leadName,
            messageId: failedInfo.messageId,
            provider: failedInfo.provider,
            model: failedInfo.model,
            errorCode: failedInfo.errorCode,
            errorSummary: failedInfo.errorSummary,
            failedAt: failedInfo.failedAt,
            ageSec: failedInfo.ageSec,
            transient: failedInfo.transient,
            hasActiveAutomation: failedInfo.hasActiveAutomation,
            recoverable: failedInfo.recoverable,
            doctorRecoveryAttempts: failedInfo.doctorRecoveryAttempts,
          });
          failedLeadMap.set(lead.id, failedInfo);
          rawAlerts.push(failedInfo.alert);
        }
      }
    } catch (err) {
      rawAlerts.push(`LEADS_CHECK_ERROR:${scrubSecrets(err?.message || 'scan_failed').slice(0, 80)}`);
    }

    remoteSamples = nextSamples;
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

    rawAlerts.push(...fixRoute.alerts());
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
      hostSample,
      installedClis: chain.filter((t) => t.cliInstalled).length,
      healthyLeadProviders: healthyLeadProviders.map((t) => t.provider),
      activeRunsCount: activeRuns.size,
      stalledLeads,
      waitingForProvider,
      activeToolWaits,
      staleAsks,
      quietRemoteWorkers,
      failedLeads,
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
      failedLeadMap,
      restartStoppedLeads,
      stalledQueueLeadIds,
    };
  }

  // The watchdog usually reads cached driver health. A transient startup
  // timeout must not pin a working CLI offline until manual diagnosis.
  let lastDriverProbeMs = -Infinity;
  async function reprobeDrivers(actions, targets) {
    lastDriverProbeMs = nowMsFn();
    try {
      const refreshed = await probeDrivers(targets);
      if (refreshed) {
        teloginsStore.setDriverProbes(refreshed);
        actions.push('[route-doctor] Re-probed local CLI drivers via TELogins');
      }
    } catch {
      actions.push('[route-doctor] Driver re-probe failed; retained prior health');
    }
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
      await reprobeDrivers(actions);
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
        && scan.actionable.some((a) => a.startsWith('WORKER_RESTART_UNRECOVERED:')
          || (a.startsWith('FLEET_CONTRACT_UNRECOVERED:') && !a.endsWith('@remote_computer_unreachable')))) {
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
    if (getPolicy().autoHeal && getPolicy().resumeStalledLeads !== false && typeof recoverRestartStoppedLead === 'function' && scan.restartStoppedLeads?.length > 0) {
      for (const leadId of scan.restartStoppedLeads) {
        try {
          const outcome = await recoverRestartStoppedLead(leadId);
          if (outcome?.ok && outcome?.recovered) {
            actions.push(`[lead-doctor] Resumed restart-stopped lead ${leadId}`);
          }
        } catch (err) {
          actions.push(`[lead-doctor] Restart-stopped lead recovery error on ${leadId}: ${scrubSecrets(err?.message || 'error').slice(0, 100)}`);
        }
      }
    }
    if (getPolicy().autoHeal && getPolicy().resumeStalledLeads !== false && typeof kickStalledLeadQueue === 'function' && scan.stalledQueueLeadIds?.length > 0) {
      for (const leadId of scan.stalledQueueLeadIds) {
        try {
          const outcome = await kickStalledLeadQueue(leadId);
          if (outcome?.ok && outcome?.kicked) {
            actions.push(`[lead-doctor] Kicked idle queued lead ${leadId}`);
          }
        } catch {}
      }
    }
    if (getPolicy().autoHeal && typeof recoverFailedLead === 'function' && scan.failedLeadMap?.size > 0) {
      for (const [leadId, info] of scan.failedLeadMap.entries()) {
        if (!info.recoverable) continue;
        try {
          const outcome = await recoverFailedLead(info);
          if (outcome?.ok && outcome?.recovered) {
            actions.push(`[lead-doctor] Restarted failed lead ${leadId} (${info.errorCode})`);
          } else if (outcome && outcome.skipped !== true && outcome.ok === false) {
            actions.push(`[lead-doctor] Could not automatically restart failed lead ${leadId}: ${scrubSecrets(outcome.reason || 'recovery_failed').slice(0, 100)}`);
          }
        } catch (err) {
          actions.push(`[lead-doctor] Failed-lead recovery error on ${leadId}: ${scrubSecrets(err?.message || 'error').slice(0, 100)}`);
        }
      }
    }
    return actions;
  }

  async function runStrongAgentEscalation({ scan, reason, role = 'lead-doctor', seen = [] }) {
    const ds = ensurePersistedState();
    // The problems of this pass, those a recovery cleared included (recovery is not a fix): the prompt names their
    // issues and the diagnosis is posted on them.
    const routeAlerts = [...new Set([...seen, ...scan.actionable])];
    const policy = getPolicy();
    if (typeof runDoctorAgent !== 'function') {
      return { executed: false, mode: 'deterministic-only', summary: 'Live CLI escalation callback not attached; deterministic checks completed.' };
    }

    const own = ds.roleOverrides?.[role] || {};
    const roleMode = normalizeDoctorMode(own.mode) || normalizeDoctorMode(policy.doctorMode) || 'full';
    const teloginsSnap = teloginsStore.getPublicSnapshot({ localLlmReachable: Boolean(apiClient?.telemetry?.localLlmReachable) });
    const routes = doctorRoutes(own.targetId, teloginsSnap, { ...policy, doctorMode: roleMode }, scan.chain);
    doctorAtWork = { role, model: routes[0] ? routeName(routes[0]) : null, since: nowIso() };
    onStateChange();
    let run;
    try {
      run = await runDoctorOn(routes, (route) => ({
        role,
        mode: roleMode,
        reason,
        prompt: buildDoctorEscalationPrompt({
          role, reason, alerts: routeAlerts, checks: scan.checks, route,
          fixRoute: fixRoute.promptContext(routeAlerts), mode: roleMode,
        }),
        alerts: routeAlerts,
        checks: scan.checks,
      }), Number(policy.escalationTimeoutMs) || 60_000);
    } finally {
      doctorAtWork = null;
    }

    if (run.ok) {
      const text = run.res.text || run.res.summary || '';
      fixRoute.recordDiagnosis({ alerts: routeAlerts, text, route: run.route });
      ds.stats.totalEscalations += 1;
      ds.lastEscalationAt = nowIso();
      ds.lastEscalationSummary = scrubSecrets(String(text || 'Escalated Doctor diagnostic completed.')).slice(0, 320);
      return { executed: true, ok: true, mode: run.res.mode || 'live-cli', route: run.route, summary: ds.lastEscalationSummary, attempts: run.passed };
    }
    if (!run.route) {
      return {
        executed: false,
        blocked: true,
        mode: routes[0]?.provider === 'custom' ? 'custom-provider-unavailable' : 'no-ready-cli',
        summary: `The doctor did not start: ${passedText(run.passed)}. ${policy.fallbackTargets?.length ? 'No model of the fallback list can be used either.' : 'No fallback is set.'}`,
        attempts: run.passed,
      };
    }
    return {
      executed: true,
      ok: false,
      mode: 'live-cli-failed',
      route: run.route,
      summary: `Doctor failed on ${routeName(run.route)}: ${run.error}`,
      attempts: [...run.passed, { provider: run.route.provider, model: run.route.model, error: run.error, cooldownKind: run.kind }],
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
    const own = {};
    busy = own;
    ds.stats.totalChecks += 1;
    const checksDone = () => {
      if (busy !== own) return;
      busy = null;
      if (inflightWatchdog === pass) inflightWatchdog = null;
      if (pendingLeadFailurePass && !stopped && getPolicy().enabled) {
        pendingLeadFailurePass = false;
        const next = Promise.resolve()
          .then(() => runDiagnostics({ trigger: 'lead-failure', forceJournal: true }))
          .catch(() => {});
        inflightWatchdog = next;
        next.finally(() => { if (inflightWatchdog === next) inflightWatchdog = null; });
      }
    };
    const pass = (async () => {
      try {
        // Keep the watchdog responsive while Fleet is waiting for a remote reply.
        if (policy.autoHeal && refreshRemoteRecovery) {
          Promise.resolve().then(refreshRemoteRecovery).catch(() => {});
        }
        // Every launch (startup), diagnose and manual pass audits the fix route first; watchdog passes reuse the
        // last audit and refresh it in the background at most hourly.
        if (trigger === 'watchdog') fixRoute.audit().catch(() => {});
        else await withinMs(fixRoute.audit({ force: true }), 10_000);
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
          hasBlockedWork: scan.expiredProviderWaits.size > 0 || scan.checks.stalledLeads.length > 0 || scan.checks.staleAsks.length > 0 || (scan.failedLeadMap?.size || 0) > 0,
          noLeadDue: !scan.leadOk,
          hasActiveWork: scan.checks.activeRunsCount > 0,
          workNudgeDue: false,
        });

        // Every actionable alert goes to the fix route on every pass: the route decides, without a GitHub call in
        // between, when a problem is new, due its daily comment, or back after its fix.
        const problemAlerts = scan.actionable;
        let remediations = [];
        if (policy.autoHeal && (action === 'wakeUrgentAlert' || action === 'wakeBlocked' || action === 'wakeNoLead' || trigger === 'diagnose' || trigger === 'lead-failure')) {
          remediations = await runDeterministicRemediation(scan, { allowDriverReprobe: true });
        } else if (policy.autoHeal && trigger === 'watchdog' && probeDrivers
                   && nowMsFn() - lastDriverProbeMs >= 120_000) {
          // A health retry does not authorize any other recovery action.
          const targets = LEAD_PROVIDER_ORDER.filter(p => scan.actionable.includes(`DRIVER_UNHEALTHY:${p}`));
          if (targets.length) await reprobeDrivers(remediations, targets);
        }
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

        const filing = problemAlerts.length ? fixRoute.observe({ alerts: problemAlerts, remediations, trigger }) : null;

        // Auto-escalation:
        //   1. Always launches once per unrecovered failed lead turn (when autoEscalateOnLeadFailure !== false)
        //      after deterministic healing could not recover it.
        //   2. Also launches for any other unresolved new alert when autoEscalate is explicitly enabled.
        const unhealedLeadFailures = [...(scan.failedLeadMap?.values() || [])].filter((info) => {
          if (info.permanent || info.exhaustedProviderRetry) return false;
          const incKey = `${info.leadId}:${info.messageId}`;
          return !ds.escalatedIncidents[incKey];
        });
        const escalateForLeadFailure = policy.autoEscalateOnLeadFailure !== false && unhealedLeadFailures.length > 0;
        const escalateGeneral = Boolean(policy.autoEscalate && (newActionable.length > 0 || doctorOwed) && scan.actionable.length > 0);
        let escalation = null;
        if ((escalateGeneral || escalateForLeadFailure) && doctorAtWork) {
          doctorOwed = true; // one built-in doctor at a time; the pass after it takes this up
        } else if (escalateGeneral || escalateForLeadFailure) {
          doctorOwed = false;
          if (filing) await withinMs(filing, 30_000);
          const escalationReason = escalateForLeadFailure
            ? `Unrecovered lead turn failure: ${unhealedLeadFailures.slice(0, 3).map((f) => `${f.leadName || f.leadId} (${f.errorCode})`).join('; ')}`
            : `Auto-escalated unresolved alerts: ${scan.actionable.slice(0, 3).join('; ')}`;
          if (escalateForLeadFailure) {
            const stamp = nowIso();
            for (const f of unhealedLeadFailures) {
              ds.escalatedIncidents[`${f.leadId}:${f.messageId}`] = stamp;
            }
            const incKeys = Object.keys(ds.escalatedIncidents);
            if (incKeys.length > 60) {
              for (const k of incKeys.slice(0, incKeys.length - 60)) delete ds.escalatedIncidents[k];
            }
            ds.stats.totalWakes += 1;
            ds.lastWakeAt = stamp;
            ds.lastWakeReason = scrubSecrets(escalationReason).slice(0, 240);
          }
          checksDone();
          escalation = await runStrongAgentEscalation({
            scan,
            reason: escalationReason,
            role: 'lead-doctor',
            seen: problemAlerts,
          });
          if (escalateForLeadFailure && typeof onBoardNote === 'function') {
            onBoardNote({
              author: 'teharness-doctor',
              provider: (escalation?.route || scan.route)?.provider || 'claude',
              tag: 'DOCTOR',
              text: `${escalationReason}. Doctor launched (${escalation?.mode || 'diagnostic'}): ${scrubSecrets(String(escalation?.summary || 'Check Doctor panel for diagnosis.')).slice(0, 260)}`,
            });
          }
          // Refresh route/failover chain after any cooldown updates
          scan = await collectDeterministicChecks();
          leadRouteAvailable = scan.leadOk;
          activeRoute = scan.route;
          failoverChain = scan.chain;
          activeAlerts = scan.actionable;
          suppressedAlerts = scan.suppressed;
          lastChecks = scan.checks;
        }

        if (forceJournal || newActionable.length > 0 || remediations.length > 0 || escalation?.executed || escalation?.blocked) {
          const primaryRole = scan.actionable.some((a) => a.startsWith('STORE_') || a.startsWith('HIGH_MEMORY_'))
            ? 'host-doctor'
            : scan.actionable.some((a) => a.startsWith('DRIVER_') || a.startsWith('PROVIDER_'))
              ? 'route-doctor'
              : 'lead-doctor';
          const doctorFailed = escalation?.blocked || (escalation?.executed && !escalation.ok);
          const summary = doctorFailed
            ? `${escalation.summary}${scan.actionable.length ? ` · open: ${scan.actionable.slice(0, 2).join('; ')}` : ''}`
            : scan.actionable.length === 0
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
              ...recoveryNote(remediations),
            ],
            route: scan.route,
            remediated: remediations.length > 0,
          });
        }

        onStateChange();
        return getSnapshot();
      } finally {
        checksDone();
      }
    })();
    if (trigger === 'watchdog' || trigger === 'startup' || trigger === 'lead-failure') inflightWatchdog = pass;
    return pass;
  }

  function recoveryNote(remediations) {
    const repo = fixRoute.snapshot().repo;
    return remediations.length && repo
      ? [`These are recovery actions, not fixes: each problem stays open in ${repo} until a merged pull request fixes it.`]
      : [];
  }

  async function withinMs(promise, ms) {
    let timer;
    try {
      return await Promise.race([promise, new Promise((resolve) => { timer = setTimeout(resolve, ms); timer.unref?.(); })]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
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
    while (inflightWatchdog) {
      const pending = inflightWatchdog;
      await pending.catch(() => {});
      if (inflightWatchdog === pending) break;
    }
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
    while (inflightWatchdog) {
      const pending = inflightWatchdog;
      await pending.catch(() => {});
      if (inflightWatchdog === pending) break;
    }
    if (busy || (escalate && doctorAtWork)) return busyAction();

    const own = {};
    busy = own;
    ds.stats.totalWakes += 1;
    ds.lastWakeAt = nowIso();
    ds.lastWakeReason = cleanReason;
    try {
      // A wake is a Doctor launch: audit the fix route first (bounded, inside the CLI's 15 s wake timeout), so its
      // alerts are part of this wake and the escalation prompt can name the issues.
      await withinMs(fixRoute.audit({ force: true }), 10_000);
      let scan = await collectDeterministicChecks();
      const seenAlerts = scan.actionable;
      const remediations = policy.autoHeal
        ? await runDeterministicRemediation(scan, { allowDriverReprobe: true })
        : [];
      if (remediations.length > 0) {
        ds.stats.totalRemediations += remediations.length;
        scan = await collectDeterministicChecks();
      }

      const filing = seenAlerts.length
        ? fixRoute.observe({ alerts: seenAlerts, remediations, trigger: escalate ? 'escalation' : 'wake' })
        : null;
      let escalation = null;
      if (escalate) {
        if (filing) await withinMs(filing, 15_000);
        // The next scan may see new driver probes or cooldowns. Keep the
        // routing decision separate from that updated health snapshot.
        const readyProviders = scan.chain.filter(route => route.ready).map(route => route.provider);
        busy = null;
        const outcome = await runStrongAgentEscalation({ scan, reason: cleanReason, role: validRole, seen: seenAlerts });
        escalation = { ...outcome, readyProviders };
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
      const summary = escalation?.blocked || (escalation?.executed && !escalation.ok)
        ? `${escalation.summary} [${validRole}] (${cleanReason})`
        : escalation?.executed
        ? `Escalated wake [${validRole}] (${cleanReason}): completed via ${escalation.route ? `${escalation.route.provider}·${escalation.route.model}` : modelLabel}.`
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
          ...recoveryNote(remediations),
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
      if (busy === own) busy = null;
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
    if (typeof patch.autoEscalateOnLeadFailure === 'boolean') next.autoEscalateOnLeadFailure = patch.autoEscalateOnLeadFailure;
    if (Number.isFinite(Number(patch.failedLeadWindowSec))) {
      next.failedLeadWindowSec = Math.max(60, Math.min(604800, Math.round(Number(patch.failedLeadWindowSec))));
    }
    if (typeof patch.storageOffloadEnabled === 'boolean') next.storageOffloadEnabled = patch.storageOffloadEnabled;
    if (typeof patch.targetId === 'string') {
      const parsed = normalizeDoctorTarget(patch.targetId, getCustomProvidersFromSnap(null));
      if (parsed && parsed.provider !== 'inherit') {
        next.preferredProvider = parsed.provider;
        next.preferredCustomProviderId = parsed.provider === 'custom' ? parsed.customProviderId : null;
        next.preferredModel = parsed.provider === 'custom' ? parsed.model : null;
      }
    }
    if (typeof patch.preferredProvider === 'string') {
      const trimmed = patch.preferredProvider.trim();
      const low = trimmed.toLowerCase();
      if (low === 'auto') {
        next.preferredProvider = 'auto';
        next.preferredCustomProviderId = null;
        next.preferredModel = null;
      } else if (low === 'custom' || low.startsWith('custom:')) {
        const parsed = low.startsWith('custom:') ? normalizeDoctorTarget(trimmed, getCustomProvidersFromSnap(null)) : null;
        next.preferredProvider = 'custom';
        if (parsed?.customProviderId) next.preferredCustomProviderId = parsed.customProviderId;
        if (parsed?.model) next.preferredModel = parsed.model;
      } else if (normalizeDoctorProvider(low)) {
        next.preferredProvider = normalizeDoctorProvider(low);
        next.preferredCustomProviderId = null;
        next.preferredModel = null;
      }
    }
    if (patch.preferredCustomProviderId !== undefined) {
      next.preferredCustomProviderId = (typeof patch.preferredCustomProviderId === 'string' && patch.preferredCustomProviderId.trim()) ? patch.preferredCustomProviderId.trim().slice(0, 80) : null;
    }
    if (patch.preferredModel !== undefined) {
      next.preferredModel = (typeof patch.preferredModel === 'string' && patch.preferredModel.trim()) ? patch.preferredModel.trim().slice(0, 128) : null;
    }
    const customProviders = getCustomProvidersFromSnap(null);
    if (Array.isArray(patch.fallbackTargets)) {
      next.fallbackTargets = [...new Set(patch.fallbackTargets.map((id) => normalizeDoctorTarget(id, customProviders)?.targetId)
        .filter((id) => id && id !== 'inherit'))].slice(0, MAX_FALLBACK_TARGETS);
    }
    // The chosen model does not stand in for itself.
    const chosenId = normalizeDoctorTarget(chosenTarget(next, customProviders), customProviders)?.targetId;
    next.fallbackTargets = (next.fallbackTargets || []).filter((id) => normalizeDoctorTarget(id, customProviders)?.targetId !== chosenId);
    if (patch.doctorMode !== undefined) {
      const m = normalizeDoctorMode(patch.doctorMode);
      if (m) next.doctorMode = m;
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
    if (typeof patch.fixRouteRepo === 'string') {
      const repo = normalizeFixRouteRepo(patch.fixRouteRepo);
      if (repo !== null) next.fixRouteRepo = repo;
    }
    if (patch.clearCooldowns === true) {
      ensurePersistedState().cooldowns = {};
    }
    st.doctorPolicy = next;
    if (chosenInstance()?.id !== slots?.instanceId) {
      slots = null;
      refreshSlots().then(() => onStateChange()).catch(() => {});
    }
    if (next.fixRouteRepo !== cur.fixRouteRepo) fixRoute.audit({ force: true }).catch(() => {});
    if (next.watchdogIntervalMs !== cur.watchdogIntervalMs) {
      rescheduleWatchdog();
    }
    appendJournal({
      kind: 'policy',
      role: 'route-doctor',
      summary: `Doctor policy updated: enabled=${next.enabled}, autoHeal=${next.autoHeal}, autoEscalate=${next.autoEscalate}, preferredProvider=${next.preferredProvider}, fallback=${next.fallbackTargets.join(', ') || 'none'}, fixRouteRepo=${next.fixRouteRepo || 'none'}.`,
      route: activeRoute,
    });
    onStateChange();
    return getSnapshot();
  }

  const customDoctorsAtWork = new Set();

  async function runDoctorById(id, { escalate = true, reason = null } = {}) {
    const cleanId = String(id || '').trim();
    if (!cleanId) return { ok: false, error: 'invalid_doctor_id', message: 'Doctor id is required.', doctor: getSnapshot() };
    if (DOCTOR_ROLES.some((r) => r.id === cleanId)) {
      return await wake({ reason: reason || `Operator ran ${cleanId}`, escalate: Boolean(escalate), role: cleanId });
    }
    const ds = ensurePersistedState();
    const entry = (ds.customDoctors || []).find((c) => c && c.id === cleanId);
    if (!entry) return { ok: false, error: 'doctor_not_found', message: `Doctor "${cleanId}" was not found.`, doctor: getSnapshot() };
    if (customDoctorsAtWork.has(cleanId)) return busyAction();
    customDoctorsAtWork.add(cleanId);
    const prevStatus = entry.lastStatus;
    entry.lastStatus = 'running';
    onStateChange();
    try {
      const policy = getPolicy();
      const teloginsSnap = teloginsStore.getPublicSnapshot({ localLlmReachable: Boolean(apiClient?.telemetry?.localLlmReachable) });
      await refreshCustomProviderHealth(teloginsSnap);
      const { chain } = buildFailoverChain(teloginsSnap, policy);
      const roleMode = normalizeDoctorMode(entry.mode) || normalizeDoctorMode(policy.doctorMode) || 'full';
      const routes = doctorRoutes(entry.targetId, teloginsSnap, { ...policy, doctorMode: roleMode }, chain);
      let route = firstUsable(routes);
      let checkRes = { ok: true, exitCode: 0, output: '' };
      if (entry.checkCommand) {
        checkRes = typeof runCustomCheck === 'function'
          ? await runCustomCheck({ command: entry.checkCommand, cwd: entry.cwd || null, timeoutMs: 45_000 })
          : { ok: false, exitCode: 1, output: 'Custom check runner is unavailable.' };
        entry.lastCheckAt = nowIso();
        entry.lastExitCode = Number.isFinite(Number(checkRes.exitCode)) ? Number(checkRes.exitCode) : (checkRes.ok ? 0 : 1);
        entry.lastOutput = scrubSecrets(String(checkRes.output || '')).slice(0, 2000);
        entry.lastStatus = checkRes.ok ? 'healthy' : 'fault';
      } else {
        entry.lastCheckAt = nowIso();
        entry.lastExitCode = 0;
      }
      let agentResult = null;
      if (Boolean(escalate) && (!entry.checkCommand || !checkRes.ok) && typeof runDoctorAgent === 'function') {
        const run = await runDoctorOn(routes, (on) => ({
          role: entry.id, mode: roleMode, reason: reason || `Custom doctor ${entry.name}`,
          prompt: buildDoctorEscalationPrompt({
            role: entry.id,
            reason: reason || (checkRes.ok ? `Manual run of doctor ${entry.name}` : `Check failed (exit ${entry.lastExitCode}) for doctor ${entry.name}`),
            route: on, mode: roleMode, customDoctor: entry, checkOutput: entry.lastOutput,
          }),
          alerts: checkRes.ok ? [] : [`CUSTOM_DOCTOR_FAULT:${entry.id}`],
          checks: lastChecks, cwd: entry.cwd || null,
        }), Math.max(Number(policy.escalationTimeoutMs) || 60_000, roleMode === 'full' ? 180_000 : 60_000));
        route = run.route || route;
        agentResult = run.ok ? run.res : {
          ...run.res, ok: false,
          error: run.route ? `Doctor failed on ${routeName(run.route)}: ${run.error}` : `The doctor did not start: ${passedText(run.passed)}`,
        };
        entry.lastRunAt = nowIso();
        if (agentResult?.ok) {
          ds.stats.totalEscalations += 1;
          ds.lastEscalationAt = entry.lastRunAt;
          ds.lastEscalationSummary = scrubSecrets(String(agentResult.text || agentResult.summary || '')).slice(0, 320);
          entry.lastSummary = ds.lastEscalationSummary;
          if (entry.checkCommand && roleMode === 'full' && typeof runCustomCheck === 'function') {
            const recheck = await runCustomCheck({ command: entry.checkCommand, cwd: entry.cwd || null, timeoutMs: 45_000 });
            entry.lastCheckAt = nowIso();
            entry.lastExitCode = Number.isFinite(Number(recheck.exitCode)) ? Number(recheck.exitCode) : (recheck.ok ? 0 : 1);
            entry.lastOutput = scrubSecrets(String(recheck.output || '')).slice(0, 2000);
            entry.lastStatus = recheck.ok ? 'healthy' : 'fault';
            if (recheck.ok) ds.stats.totalRemediations += 1;
          } else if (!entry.checkCommand) {
            entry.lastStatus = 'healthy';
          }
        } else {
          entry.lastSummary = scrubSecrets(String(agentResult?.error || 'Doctor run failed')).slice(0, 240);
          if (!entry.checkCommand) entry.lastStatus = 'fault';
        }
      } else {
        entry.lastSummary = entry.lastOutput ? entry.lastOutput.split('\n')[0].slice(0, 180) : (checkRes.ok ? 'Check passed' : `Check failed (exit ${entry.lastExitCode})`);
      }
      entry.updatedAt = nowIso();
      ds.stats.totalWakes += 1;
      ds.lastWakeAt = entry.updatedAt;
      ds.lastWakeReason = reason || `Doctor ${entry.name} (${entry.lastStatus})`;
      appendJournal({
        kind: agentResult ? 'escalation' : 'check', role: entry.id,
        summary: `Doctor ${entry.name} [${roleMode}]: ${entry.lastStatus}${entry.lastSummary ? ` — ${entry.lastSummary}` : ''}`,
        route, remediated: Boolean(prevStatus === 'fault' && entry.lastStatus === 'healthy'),
      });
      onStateChange();
      return { ok: true, entry, check: checkRes, agentResult, doctor: getSnapshot() };
    } catch (err) {
      entry.lastStatus = 'fault';
      entry.lastSummary = scrubSecrets(String(err?.message || 'Doctor execution error')).slice(0, 240);
      entry.updatedAt = nowIso();
      onStateChange();
      return { ok: false, error: 'doctor_run_failed', message: entry.lastSummary, doctor: getSnapshot() };
    } finally { customDoctorsAtWork.delete(cleanId); }
  }

  function addDoctor(spec = {}) {
    const ds = ensurePersistedState();
    const entry = sanitizeCustomDoctorEntry(spec, null);
    if (DOCTOR_ROLES.some((r) => r.id === entry.id) || (ds.customDoctors || []).some((c) => c.id === entry.id)) {
      throw new Error(`Doctor with id "${entry.id}" already exists.`);
    }
    ds.customDoctors.push(entry);
    appendJournal({ kind: 'policy', role: entry.id, summary: `Added doctor "${entry.name}" (${entry.mode}, target=${entry.targetId}, every ${entry.intervalSec}s).`, route: activeRoute });
    onStateChange();
    return { ok: true, entry, doctor: getSnapshot() };
  }

  function updateDoctor(id, patch = {}) {
    const cleanId = String(id || '').trim();
    const ds = ensurePersistedState();
    if (DOCTOR_ROLES.some((r) => r.id === cleanId)) {
      const cur = ds.roleOverrides[cleanId] || {};
      const next = { ...cur };
      if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
      if (patch.mode !== undefined) { const m = normalizeDoctorMode(patch.mode); if (m) next.mode = m; }
      if (typeof patch.targetId === 'string' && patch.targetId.trim()) next.targetId = patch.targetId.trim().slice(0, 140);
      ds.roleOverrides[cleanId] = next;
      appendJournal({ kind: 'policy', role: cleanId, summary: `Updated built-in doctor "${cleanId}" (enabled=${next.enabled !== false}, mode=${next.mode || 'inherit'}, target=${next.targetId || 'inherit'}).`, route: activeRoute });
      onStateChange();
      return { ok: true, id: cleanId, override: next, doctor: getSnapshot() };
    }
    const idx = (ds.customDoctors || []).findIndex((c) => c && c.id === cleanId);
    if (idx === -1) return { ok: false, error: 'doctor_not_found', message: `Doctor "${cleanId}" was not found.`, doctor: getSnapshot() };
    const updated = sanitizeCustomDoctorEntry(patch, ds.customDoctors[idx]);
    ds.customDoctors[idx] = updated;
    appendJournal({ kind: 'policy', role: updated.id, summary: `Updated doctor "${updated.name}" (enabled=${updated.enabled}, mode=${updated.mode}, target=${updated.targetId}).`, route: activeRoute });
    onStateChange();
    return { ok: true, entry: updated, doctor: getSnapshot() };
  }

  function removeDoctor(id) {
    const cleanId = String(id || '').trim();
    if (DOCTOR_ROLES.some((r) => r.id === cleanId)) {
      return { ok: false, error: 'builtin_doctor', message: 'Built-in system doctors cannot be removed — toggle them disabled instead.', doctor: getSnapshot() };
    }
    const ds = ensurePersistedState();
    const idx = (ds.customDoctors || []).findIndex((c) => c && c.id === cleanId);
    if (idx === -1) return { ok: false, error: 'doctor_not_found', message: `Doctor "${cleanId}" was not found.`, doctor: getSnapshot() };
    const [removed] = ds.customDoctors.splice(idx, 1);
    appendJournal({ kind: 'policy', role: 'route-doctor', summary: `Removed doctor "${removed.name}" (${removed.id}).`, route: activeRoute });
    onStateChange();
    return { ok: true, removedId: cleanId, doctor: getSnapshot() };
  }

  function sweepDueCustomDoctors() {
    const policy = getPolicy();
    if (!policy.enabled) return;
    const ds = ensurePersistedState();
    const now = nowMsFn();
    for (const c of ds.customDoctors || []) {
      if (!c || c.enabled === false || !c.checkCommand || customDoctorsAtWork.has(c.id)) continue;
      const lastMs = c.lastCheckAt ? Date.parse(c.lastCheckAt) : 0;
      const intervalMs = Math.max(30, Number(c.intervalSec) || 600) * 1000;
      if (!Number.isFinite(lastMs) || now - lastMs >= intervalMs) {
        const lastRunMs = c.lastRunAt ? Date.parse(c.lastRunAt) : 0;
        const canEscalate = Boolean(policy.autoEscalate) && (!Number.isFinite(lastRunMs) || now - lastRunMs >= 30 * 60 * 1000);
        void runDoctorById(c.id, { escalate: canEscalate, reason: `Scheduled check (${c.name})` }).catch(() => {});
        break;
      }
    }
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
    const preferred = policy.preferredCustomProviderId
      ? normalizeDoctorTarget(`custom:${policy.preferredCustomProviderId}:${policy.preferredModel || ''}`, getCustomProvidersFromSnap(teloginsSnap)) : null;

    return {
      enabled: Boolean(policy.enabled),
      alive: Boolean(policy.enabled),
      busy: Boolean(busy || doctorAtWork),
      atWork: doctorAtWork,
      state: !policy.enabled ? 'paused' : busy || doctorAtWork ? 'checking' : (activeAlerts.length ? 'alerting' : 'watching'),
      autoHeal: Boolean(policy.autoHeal),
      autoEscalate: Boolean(policy.autoEscalate),
      autoEscalateOnLeadFailure: policy.autoEscalateOnLeadFailure !== false,
      storageOffloadEnabled: Boolean(policy.storageOffloadEnabled),
      preferredProvider: policy.preferredProvider,
      preferredCustomProviderId: preferred?.customProviderId || null,
      preferredModel: preferred?.model || policy.preferredModel || null,
      fallbackTargets: (policy.fallbackTargets || []).map((id) => currentTarget(id, teloginsSnap)),
      slots,
      slotsText: doctorSlotsText(slots),
      routeNote: routeNote(route, teloginsSnap, policy, chain),
      doctorMode: normalizeDoctorMode(policy.doctorMode) || 'full',
      activeRoute: route,
      failoverChain: effectiveChain,
      availableTargets: buildAvailableDoctorTargets(teloginsSnap, tiers, effectiveChain),
      doctors: listDoctors(teloginsSnap, policy, roles, effectiveChain, route),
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
      fixRoute: fixRoute.snapshot(),
      policy,
    };
  }

  function notifyLeadFailure() {
    if (stopped || !getPolicy().enabled) return;
    if (busy) {
      pendingLeadFailurePass = true;
      return;
    }
    setImmediate(() => {
      if (!stopped && getPolicy().enabled) {
        runDiagnostics({ trigger: 'lead-failure', forceJournal: true }).catch(() => {});
      }
    });
  }

  function start() {
    if (timer) return;
    stopped = false;
    ensurePersistedState();
    const policy = getPolicy();
    runDiagnostics({ trigger: 'startup', forceJournal: true }).catch(() => {});
    timer = setInterval(() => {
      runDiagnostics({ trigger: 'watchdog', forceJournal: false }).catch(() => {});
    }, Math.max(5000, Number(policy.watchdogIntervalMs) || 15000));
    timer.unref();
  }

  function stop() {
    stopped = true;
    pendingLeadFailurePass = false;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    for (const run of doctorRuns) {
      try { run.abort(new Error('doctor_engine_stopped')); } catch {}
    }
  }

  return {
    start,
    stop,
    notifyLeadFailure,
    getSnapshot,
    runDiagnostics,
    diagnose,
    wake,
    updatePolicy,
    refreshSlots,
    setReservedSlots,
    addDoctor,
    updateDoctor,
    removeDoctor,
    runDoctorById,
    recordProviderCooldown,
    clearCooldowns,
    fixRoute,
  };
}
