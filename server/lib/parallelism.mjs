/**
 * parallelism.mjs — Fleet execution mode, hub-wide concurrency policy, and per-turn f(x) signaling.
 *
 * The hub has 5 Fleet modes + Twin:
 *   - off:    Off — NO subagents, NO TEHarness workers, NO Fleet contracts.
 *   - native: Native (default) — Provider's own built-in subagents only (Claude Agent tool, Codex multi-agent,
 *             Grok subagents, Antigravity invoke_subagent, custom/local spawn_subagent); no Fleet MCP
 *             workflow/hooks; at most 1 TEHarness worker only if a task explicitly needs another vendor or computer.
 *   - normal: TEHarness Fleet Standard — TEHarness's native stripped/integrated direct parallel worker
 *             tier (executionStyle='v4-direct', fxSelectionProfile='direct'): uses TEHarness's own worker
 *             runner (`teharness worker start`) and local `spawn_subagent` directly with existing TEHarness
 *             leads, workspaces, Knowledge, TEVault, Computer Cards, OpenShell, and connected computers —
 *             NO standalone Fleet hub daemon, NO Fleet Contract-First MCP/preflight bloat, and NO heavy
 *             openPoints=0 contract ceremony.
 *             (NOTE: TEHarness Fleet Standard is owned strictly inside TEHarness — NEVER modify the
 *             canonical external Fleet V4 repository.)
 *   - extra:  Efficient-Fast — Strengthened economical f(x) Contract-First (executionStyle='fx-economical',
 *             fxSelectionProfile='economical', allowOpenPoints=false): strict openPoints=0 contract review +
 *             economical f(x) model selection enabling weaker/cheaper/local agents reliably at 65% M + Quota Saver,
 *             with Doctor oversight.
 *   - max:    Max-Ship — Full frenzy + lightened f(x) (executionStyle='fx-frenzy-light',
 *             fxSelectionProfile='speed-first', allowOpenPoints=true): full live hardware headroom M across all
 *             eligible connected devices, speed-first stronger-tier f(x) model selection, and 1-shot submit keeping
 *             hard safety/scope/tests checks without blocking on minor openPoints warnings, with Doctor oversight.
 *   - twin:   Twin — Standard V4-direct sizing, plus a hidden twin lead per lead that works on each operator request
 *             alongside it (read-only) and checks the finished answer (server/lib/fleet-twin.mjs).
 *
 * All three Fleet modes default to dynamic f(x) sizing (no static ceiling). Users may optionally
 * apply a hard hub-wide cap via `/fleet <N>f` or per-mode ceilings in Settings.
 * A provider's speed tier (Codex Fast, Claude fast mode) is separate and lives on the model.
 */
export const PARALLELISM_LEVELS = Object.freeze([
  'off',
  'native',
  'normal',
  'extra',
  'max',
  'twin',
]);

export const DEFAULT_PARALLELISM = 'native';
export const FLEET_STANDARD_BRAND = 'TEHarness Fleet Standard';

export const PARALLELISM_LABELS = Object.freeze({
  off: 'Off',
  native: 'Native',
  normal: 'Standard',
  extra: 'Efficient-Fast',
  max: 'Max-Ship',
  twin: 'Twin',
});

export const PARALLELISM_COMPACT_LABELS = Object.freeze({
  off: 'Off',
  native: 'Native',
  normal: 'Standard',
  extra: 'Eff-Fast',
  max: 'Max-Ship',
  twin: 'Twin',
});

export const PARALLELISM_ALIASES = Object.freeze({
  off: 'off',
  native: 'native',
  normal: 'normal',
  standard: 'normal',
  std: 'normal',
  auto: 'normal',
  economy: 'normal',
  eco: 'normal',
  extra: 'extra',
  'efficient-fast': 'extra',
  efficient: 'extra',
  'eff-fast': 'extra',
  fast: 'extra',
  max: 'max',
  'max-ship': 'max',
  maxship: 'max',
  ship: 'max',
  frenzy: 'max',
  unlimited: 'max',
  unlim: 'max',
  ultrafast: 'max',
  twin: 'twin',
  twins: 'twin',
});

export const FLEET_MODES = Object.freeze(['normal', 'extra', 'max', 'twin']);
export const FLEET_CONFIGURABLE_LEVELS = Object.freeze(['normal', 'extra', 'max']);
export const FLEET_CAP_MAX = 512;
export const PARALLELISM_CEILING = 22;

/**
 * Global TECI concurrency ceiling (`n`, stepped via Alt+S).
 * Governs ONLY max concurrent TECI agents/nodes — NEVER caps frontier or other agents.
 * When TECI API is OFF, effective `n` is strictly 0 (`0n`), while the saved preference
 * (`teciNodesSaved`, 1..256) is preserved and restored when TECI API turns back on.
 */
export const DEFAULT_TECI_NODES = 8;
export const TECI_NODES_MIN = 1;
export const TECI_NODES_MAX = 256;
export const TECI_NODES_STEPS = Object.freeze([1, 2, 4, 8, 16, 32, 64, 128, 256]);

/**
 * Default Fleet concurrency ceilings (editable in Settings).
 * All 3 Fleet modes default to null (pure f(x) dynamic sizing from live hardware headroom M).
 */
export const DEFAULT_FLEET_LIMITS = Object.freeze({
  normal: null,
  extra: null,
  max: null,
});

/** Local workers are refused while the machine has less memory available than this. */
export const LOW_MEMORY_BYTES = 1536 * 1024 * 1024;

// Leads saved before Parallelism/Fleet existed carried a "speed" label.
const FROM_LEGACY_SPEED = Object.freeze({ normal: 'normal', fast: 'extra', ultrafast: 'max' });
const TO_LEGACY_SPEED = Object.freeze({
  off: 'normal',
  native: 'normal',
  normal: 'normal',
  extra: 'fast',
  max: 'ultrafast',
  twin: 'normal',
});

const STANDARD_FLEET_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const DYNAMIC_LIMIT_WORDS = new Set(['', 'auto', 'dynamic', 'fx', 'f(x)', 'unlimited', 'unbounded', 'max-devices', '∞', 'inf', 'infinity']);

export function isFleetMode(level) {
  return FLEET_MODES.includes(level);
}

/** Resolve any canonical mode ID, display name, short alias, or legacy name to one of the 5 modes, or null. */
export function resolveParallelismAlias(value) {
  if (typeof value !== 'string') return null;
  const clean = value.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(PARALLELISM_ALIASES, clean) ? PARALLELISM_ALIASES[clean] : null;
}

export function normalizeParallelism(value, legacySpeed = null) {
  const aliased = resolveParallelismAlias(value);
  if (aliased) return aliased;
  if (typeof legacySpeed === 'string' && Object.prototype.hasOwnProperty.call(FROM_LEGACY_SPEED, legacySpeed)) {
    return FROM_LEGACY_SPEED[legacySpeed];
  }
  return DEFAULT_PARALLELISM;
}

/** The old "speed" value for clients built before Fleet/Parallelism. */
export function legacySpeedFor(level) {
  return TO_LEGACY_SPEED[resolveParallelismAlias(level) || level] || 'normal';
}

function resolveFleetLimitKey(rawKey) {
  const clean = String(rawKey || '').trim().toLowerCase();
  if (FLEET_CONFIGURABLE_LEVELS.includes(clean)) return clean;
  const aliased = resolveParallelismAlias(clean);
  return aliased && FLEET_CONFIGURABLE_LEVELS.includes(aliased) ? aliased : null;
}

/**
 * Parse a single Fleet cap value from Settings.
 * - For `normal`, `extra`, `max`: null / '' / 'auto' / 'dynamic' / 'f(x)' / 'unlimited' / '∞' -> null (f(x)-managed),
 *   or integer 1..FLEET_CAP_MAX for an explicit hub-wide cap.
 * Returns `undefined` when invalid.
 */
export function parseFleetLimitValue(level, raw) {
  const key = resolveFleetLimitKey(level);
  if (!key) return undefined;
  if (raw === null) return null;
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase();
    if (DYNAMIC_LIMIT_WORDS.has(s)) return null;
    if (!/^\d+$/.test(s)) return undefined;
    const n = Number(s);
    if (!Number.isSafeInteger(n) || n < 1 || n > FLEET_CAP_MAX) return undefined;
    return n;
  }
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 1 || raw > FLEET_CAP_MAX) return undefined;
    return raw;
  }
  return undefined;
}

/** Validate a partial or full fleetLimits patch object. Returns { ok, value, invalidField }. */
export function validateFleetLimitsPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, invalidField: 'fleetLimits', message: 'fleetLimits must be an object.' };
  }
  const out = {};
  for (const [k, v] of Object.entries(patch)) {
    const rawKey = String(k || '').trim().toLowerCase();
    const key = resolveFleetLimitKey(rawKey);
    if (!key) {
      return { ok: false, invalidField: rawKey, message: `Unknown Fleet limit level "${k}".` };
    }
    const parsed = parseFleetLimitValue(key, v);
    if (parsed === undefined) {
      return {
        ok: false,
        invalidField: key,
        message: `Fleet ${PARALLELISM_LABELS[key]} limit must be "f(x)" / "auto" (or an integer from 1 to ${FLEET_CAP_MAX}).`,
      };
    }
    // Preserve explicit canonical keys if both a legacy key (e.g. 'auto') and 'normal' appear.
    if (FLEET_CONFIGURABLE_LEVELS.includes(rawKey) || !Object.prototype.hasOwnProperty.call(out, key)) {
      out[key] = parsed;
    }
  }
  return { ok: true, value: out };
}

/**
 * Merge user-configured Fleet limits with defaults.
 * Migrates untouched legacy 7-mode defaults ({ auto: null, normal: 6, extra: 10, max: 22, unlimited: null })
 * cleanly to pure dynamic f(x) defaults ({ normal: null, extra: null, max: null }), while preserving any
 * user-customized numeric ceilings.
 */
export function normalizeFleetLimits(raw = null) {
  const out = { ...DEFAULT_FLEET_LIMITS };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const hasLegacyKeys = Object.prototype.hasOwnProperty.call(raw, 'auto')
    || Object.prototype.hasOwnProperty.call(raw, 'unlimited');
  if (hasLegacyKeys && raw.normal === 6 && raw.extra === 10 && raw.max === 22
      && (raw.unlimited === null || raw.unlimited === undefined || raw.unlimited === 'unlimited')) {
    return out;
  }
  for (const key of FLEET_CONFIGURABLE_LEVELS) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
    const parsed = parseFleetLimitValue(key, raw[key]);
    if (parsed !== undefined) out[key] = parsed;
  }
  return out;
}

/**
 * Effective worker ceilings for each Fleet mode.
 *   - off:    0 (NO subagents, NO workers)
 *   - native: 1 (vendor subagents do parallel work; at most 1 TEHarness worker for another vendor/computer)
 *   - normal: null (f(x) Standard curve) or user-configured integer
 *   - extra:  null (f(x) Efficient-Fast curve) or user-configured integer
 *   - max:    null (f(x) Max-Ship full headroom) or user-configured integer
 *   - twin:   the Standard ceiling (Twin sizes workers like Standard)
 */
export function parallelismLevels(usableSubscriptions = 1, customLimits = null) {
  const limits = normalizeFleetLimits(customLimits);
  return {
    off: 0,
    native: 1,
    normal: limits.normal,
    extra: limits.extra,
    max: limits.max,
    twin: limits.normal,
  };
}

/** Restore one hub setting from a legacy session, or use Native ('native') for a fresh hub. */
export function fleetPolicy(state, { migrate = true } = {}) {
  const legacyLead = migrate && !state.fleetMode ? state.leads?.find(lead => lead.id === state.activeLeadId) : null;
  const mode = normalizeParallelism(state.fleetMode ?? legacyLead?.parallelism, legacyLead?.speed);
  const customLimit = isFleetMode(mode) && Number.isSafeInteger(state.fleetCustomLimit) && state.fleetCustomLimit > 0
    ? state.fleetCustomLimit : null;
  return { mode, customLimit, maxAgents: customLimit ?? parallelismLevels(1, state.fleetLimits)[mode] };
}

const MODE_PERMISSIVENESS = Object.freeze({ off: 0, native: 1, normal: 2, twin: 2, extra: 3, max: 4 });

import { isTwinProviderAllowed } from './fleet-twin.mjs';

/**
 * Resolve the effective Fleet policy for a single lead.
 * Each lead owns its own persisted Fleet mode (`lead.parallelism`) and optional per-lead cap
 * (`lead.fleetCustomLimit`). A lead that has not been explicitly pinned per-lead (`!lead.fleetModePinned`)
 * inherits the hub default (`state.fleetMode` / `state.fleetCustomLimit`).
 * TECI is never allowed to run in Twin mode; any inherited or legacy `'twin'` mode on a TECI lead clamps to `'normal'`.
 */
export function leadFleetPolicy(lead, state = {}, { migrate = true } = {}) {
  const defaultPol = fleetPolicy(state || {}, { migrate });
  const hasLeadValue = Boolean(
    lead && (resolveParallelismAlias(lead.parallelism) || (typeof lead.speed === 'string' && lead.speed)),
  );
  const useLeadOwn = Boolean(
    lead && (
      lead.fleetModePinned === true
      || (lead.fleetModePinned === undefined && !state?.fleetMode && hasLeadValue)
    ),
  );
  const rawMode = useLeadOwn && hasLeadValue
    ? normalizeParallelism(lead.parallelism, lead.speed)
    : defaultPol.mode;
  const mode = rawMode === 'twin' && lead && !isTwinProviderAllowed(lead) ? 'normal' : rawMode;
  const rawCustom = useLeadOwn ? lead.fleetCustomLimit : defaultPol.customLimit;
  const customLimit = isFleetMode(mode) && Number.isSafeInteger(rawCustom) && rawCustom > 0
    ? rawCustom : null;
  return {
    mode,
    customLimit,
    maxAgents: customLimit ?? parallelismLevels(1, state?.fleetLimits)[mode],
  };
}

/**
 * Compute the hub-wide budget policy written to `fleet.budget/hub-budget-policy.json`.
 * When all leads share the hub default, this equals `fleetPolicy(state)`.
 * When leads hold different per-lead Fleet modes (for example Lead A = off and Lead B = max),
 * the shared hub budget stays permissive enough for the most permissive active/configured lead
 * while each lead enforces its own `leadFleetPolicy(lead, state)` strictly on its own turns and workers.
 */
export function effectiveHubFleetPolicy(state = {}, { migrate = true } = {}) {
  const base = fleetPolicy(state || {}, { migrate });
  const leads = Array.isArray(state?.leads) ? state.leads.filter((l) => l && !l.twinOf) : [];
  const pinnedLeads = leads.filter((l) => l.fleetModePinned === true);
  if (!pinnedLeads.length) return base;
  const pinnedPolicies = pinnedLeads.map((l) => leadFleetPolicy(l, state, { migrate: false }));
  const allPinned = pinnedLeads.length === leads.length;
  const pool = allPinned ? pinnedPolicies : [base, ...pinnedPolicies];
  let bestMode = pool[0].mode;
  for (const p of pool) {
    if ((MODE_PERMISSIVENESS[p.mode] ?? 0) > (MODE_PERMISSIVENESS[bestMode] ?? 0)) {
      bestMode = p.mode;
    }
  }
  const fleetEntries = pool.filter((p) => isFleetMode(p.mode));
  let maxAgents;
  let customLimit = null;
  if (fleetEntries.length > 0) {
    if (fleetEntries.some((p) => p.maxAgents === null)) {
      maxAgents = null;
    } else {
      maxAgents = Math.max(...fleetEntries.map((p) => p.maxAgents));
      const customNums = fleetEntries.map((p) => p.customLimit).filter((n) => Number.isSafeInteger(n) && n > 0);
      if (customNums.length === fleetEntries.length) customLimit = Math.max(...customNums);
    }
  } else if (pool.some((p) => p.mode === 'native')) {
    maxAgents = 1;
  } else {
    maxAgents = 0;
  }
  return { mode: bestMode, customLimit, maxAgents };
}

/**
 * Parse a user's `/fleet <arg>` selection.
 * Named modes/aliases reset any custom `<N>f` cap; `<N>f` preserves the current Fleet mode's f(x) tuning
 * (or defaults to `'normal'` / Standard when coming from Off or Native).
 */
export function parseFleetSelection(value, currentMode = DEFAULT_PARALLELISM) {
  const input = typeof value === 'string' ? value.trim().toLowerCase() : '';
  const aliased = resolveParallelismAlias(input);
  if (aliased) return { fleetMode: aliased, fleetCustomLimit: null };
  if (!/^\d+f$/.test(input)) return null;
  const count = Number(input.slice(0, -1));
  if (!Number.isSafeInteger(count) || count <= 0) return null;
  const cur = resolveParallelismAlias(currentMode);
  const baseMode = cur && isFleetMode(cur) ? cur : 'normal';
  return { fleetMode: baseMode, fleetCustomLimit: count };
}

/**
 * Parse a global TECI max concurrent nodes value (`1..256`, optionally with trailing `n`).
 * Returns `undefined` when invalid.
 */
export function parseTeciNodesValue(raw) {
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < TECI_NODES_MIN || raw > TECI_NODES_MAX) return undefined;
    return raw;
  }
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase();
    const m = /^(\d+)n?$/.exec(s);
    if (!m) return undefined;
    const n = Number(m[1]);
    if (!Number.isSafeInteger(n) || n < TECI_NODES_MIN || n > TECI_NODES_MAX) return undefined;
    return n;
  }
  return undefined;
}

export function normalizeTeciNodes(value, fallback = DEFAULT_TECI_NODES) {
  const parsed = parseTeciNodesValue(value);
  if (parsed !== undefined) return parsed;
  const fb = parseTeciNodesValue(fallback);
  return fb !== undefined ? fb : DEFAULT_TECI_NODES;
}

/** Step global TECI max nodes by powers of two within 1..256 (wrapping 256 -> 1 when wrap=true). */
export function stepTeciNodesValue(current, delta = 1, { wrap = false } = {}) {
  const base = normalizeTeciNodes(current, DEFAULT_TECI_NODES);
  if (delta < 0) return Math.max(TECI_NODES_MIN, Math.floor(base / 2));
  if (wrap && base >= TECI_NODES_MAX) return TECI_NODES_MIN;
  return Math.min(TECI_NODES_MAX, base * 2);
}

/** Parse a slash-command TECI nodes selection such as `16n`, `32`, `64n`. */
export function parseTeciNodesSelection(value) {
  const parsed = parseTeciNodesValue(value);
  return parsed !== undefined ? { teciNodes: parsed } : null;
}

/**
 * Resolve the hub-wide TECI max concurrent nodes policy.
 * - `savedNodes` is always 1..256 (migrating from the active lead's legacy `agents` when loading old state).
 * - `effectiveNodes` is `savedNodes` when `teciApiActive` is true, and strictly `0` (`0n`) when TECI API is OFF.
 * Never affects frontier/other agent caps.
 */
export function teciNodesPolicy(state = {}, { teciApiActive = false, migrate = true } = {}) {
  const savedExplicit = parseTeciNodesValue(state?.teciNodesSaved);
  const directNodes = parseTeciNodesValue(state?.teciNodes);
  let legacyLeadNodes;
  if (migrate && savedExplicit === undefined && directNodes === undefined && Array.isArray(state?.leads)) {
    const activeLead = state.leads.find((lead) => lead?.id === state.activeLeadId) || state.leads[0] || null;
    legacyLeadNodes = parseTeciNodesValue(activeLead?.agents);
  }
  const savedNodes = savedExplicit ?? directNodes ?? legacyLeadNodes ?? DEFAULT_TECI_NODES;
  const apiActive = Boolean(teciApiActive);
  return {
    savedNodes,
    effectiveNodes: apiActive ? savedNodes : 0,
    apiActive,
  };
}

/**
 * Compute the structured f(x) & Fleet V6 routing signal for a lead turn.
 * Passed to Fleet V6 via <fleetStateRoot>/request-facts/<pid>.json and surfaced in lead context.
 */
export function fxSignalForFleet(level, {
  effort = 'high',
  fleetLimits = null,
  computerCount = 1,
  customLimit = null,
  activationPreset = 'auto',
  teciApiEnabled = false,
  teciNodes = 0,
  teciNodesSaved = DEFAULT_TECI_NODES,
} = {}) {
  const norm = normalizeParallelism(level);
  const limits = normalizeFleetLimits(fleetLimits);
  const fleetEnabled = isFleetMode(norm);
  const hooksEnabled = fleetEnabled;
  const devices = Math.max(1, Math.floor(Number(computerCount) || 1));
  const presetNorm = ['saver', 'auto', 'frontier'].includes(String(activationPreset || '').toLowerCase())
    ? String(activationPreset).toLowerCase()
    : 'auto';
  const savedTeciN = normalizeTeciNodes(teciNodesSaved, DEFAULT_TECI_NODES);
  const effectiveTeciN = teciApiEnabled
    ? (parseTeciNodesValue(teciNodes) ?? savedTeciN)
    : 0;
  const teciFields = {
    activationPreset: presetNorm,
    teciApiEnabled: Boolean(teciApiEnabled),
    teciNodes: effectiveTeciN,
    teciNodesSaved: savedTeciN,
    quotaSaverActive: Boolean(presetNorm === 'saver' && teciApiEnabled && effectiveTeciN > 0),
  };

  if (norm === 'off') {
    return Object.freeze({
      fleetLevel: 'off',
      executionStyle: 'single',
      fxSelectionProfile: 'none',
      allowOpenPoints: true,
      fleetEnabled: false,
      hooksEnabled: false,
      nativeSubagentsAllowed: false,
      maxAgents: 0,
      agentManaged: false,
      maxOutDevices: false,
      widthMode: null,
      effortChoice: null,
      computerCount: devices,
      ...teciFields,
    });
  }
  if (norm === 'native') {
    return Object.freeze({
      fleetLevel: 'native',
      executionStyle: 'native-subagents',
      fxSelectionProfile: 'none',
      allowOpenPoints: true,
      fleetEnabled: false,
      hooksEnabled: false,
      nativeSubagentsAllowed: true,
      maxAgents: 1,
      agentManaged: false,
      maxOutDevices: false,
      widthMode: null,
      effortChoice: null,
      computerCount: devices,
      ...teciFields,
    });
  }

  const validCustom = Number.isSafeInteger(customLimit) && customLimit > 0 ? customLimit : null;
  const maxAgents = validCustom ?? (limits[norm === 'twin' ? 'normal' : norm] ?? null);
  const widthMode = norm === 'extra'
    ? 'fast'
    : norm === 'max'
      ? 'ultrafast'
      : 'auto';
  const executionStyle = norm === 'extra'
    ? 'fx-economical'
    : norm === 'max'
      ? 'fx-frenzy-light'
      : 'v4-direct';
  const fxSelectionProfile = norm === 'extra'
    ? 'economical'
    : norm === 'max'
      ? 'speed-first'
      : 'direct';
  const isContractFirstTier = norm === 'extra' || norm === 'max';
  const fleetBrand = (norm === 'normal' || norm === 'twin') ? FLEET_STANDARD_BRAND : null;
  const allowOpenPoints = norm !== 'extra';
  const effNorm = typeof effort === 'string' ? effort.trim().toLowerCase() : '';
  let effortChoice;
  if (STANDARD_FLEET_EFFORTS.has(effNorm)) {
    const suffix = widthMode === 'auto' ? 'normal' : widthMode;
    effortChoice = `${effNorm}-${suffix}`;
  } else {
    effortChoice = widthMode === 'auto' ? 'auto' : `auto-${widthMode}`;
  }

  return Object.freeze({
    fleetLevel: norm,
    fleetBrand,
    isContractFirstTier,
    executionStyle,
    fxSelectionProfile,
    allowOpenPoints,
    fleetEnabled: true,
    hooksEnabled: true,
    nativeSubagentsAllowed: true,
    maxAgents,
    agentManaged: maxAgents === null,
    maxOutDevices: norm === 'max' && maxAgents === null,
    widthMode,
    effortChoice,
    computerCount: devices,
    ...teciFields,
  });
}

// The built-in subagents of each lead CLI / API harness, as the lead's own tool names them.
const NATIVE_SUBAGENTS = Object.freeze({
  claude: 'your Agent tool (Claude Code subagents; start independent subagents in the same message so they run at the same time)',
  codex: 'your built-in multi-agent tools (Codex subagents)',
  grok: 'your built-in subagents (Grok)',
  antigravity: 'your built-in invoke_subagent tool (Antigravity subagents)',
  custom: 'your built-in spawn_subagent tool (start up to 4 independent subagents in the same message so they run in parallel)',
  ollama: 'your built-in spawn_subagent tool (start up to 4 independent subagents in the same message so they run in parallel)',
});

/** Lead-prompt guidance when Fleet is Off: strictly no subagents, workers, or Fleet contracts. */
export function offParallelGuidance() {
  return 'Fleet is Off: NO subagents, NO TEHarness workers, and NO Fleet contracts. '
    + 'Do not spawn subagents or delegate to other agents; complete this turn directly as a single agent.';
}

/** Lead-prompt guidance when Fleet is Native: parallel work goes only to the CLI's own subagents. */
export function nativeParallelGuidance(provider) {
  const norm = String(provider || '').trim().toLowerCase();
  const key = (norm === 'agy' || norm === 'gemini') ? 'antigravity' : norm;
  const own = NATIVE_SUBAGENTS[key] || "your CLI's own built-in subagents or parallel commands, if it has them";
  return `Fleet is Native: run parallel work with ${own}, not with Fleet contracts or TEHarness workers. `
    + 'Use a TEHarness worker only for a task that needs another vendor or another computer, one worker at a time.';
}

/**
 * Lead-prompt guidance when Fleet is ON (Standard, Efficient-Fast, Twin, Max-Ship).
 * When Fleet MCP is attached, keeps leads strictly focused on contract authoring & immediate
 * delivery (check Knowledge if needed -> write contract -> review openPoints=0 -> submit -> stop),
 * hiding Fleet internals and leaving runtime execution/recovery to automated Doctor oversight.
 */
export function fleetWorkflowGuidance({
  level = 'normal',
  maxAgents = null,
  widthMode = 'auto',
  computerCount = 1,
  hooksActive = false,
  fleetMcpEnabled = false,
  activationPreset = 'auto',
  teciApiEnabled = false,
  teciNodes = 0,
} = {}) {
  const norm = normalizeParallelism(level);
  const label = PARALLELISM_LABELS[norm] || 'Standard';
  const effectiveTeciN = teciApiEnabled && Number.isSafeInteger(teciNodes) && teciNodes > 0 ? teciNodes : 0;

  let quotaSaverNote = '';
  if (activationPreset === 'saver' && effectiveTeciN > 0) {
    quotaSaverNote = `Quota Saver + TECI Contract Splitting (global max ${effectiveTeciN}n concurrent TECI nodes): include \`pack-quota-saver-split\` in \`compose\` or split fine-grained read/inspect/digest/verify sub-tasks in \`fleet_graph_submit\` so checkable subtasks route cleanly while frontier handles synthesis/edits.`;
  } else if (activationPreset === 'saver' && effectiveTeciN === 0) {
    quotaSaverNote = 'Quota Saver is selected, but TECI API is OFF (0n global TECI nodes).';
  }

  // 3-Tier Fleet Workflow Guidance:
  //   - TEHarness Fleet Standard ('normal') & Twin ('twin'): TEHarness's native stripped/integrated
  //     direct parallel workers (`teharness worker start` or `spawn_subagent`), auto-continuation,
  //     basic scope/checks, predictable model/effort, NO standalone Fleet hub / openPoints=0 ceremony.
  //     (Owned inside TEHarness — NEVER modify canonical external Fleet V4 repo.)
  //   - Efficient-Fast ('extra', MCP attached): Strengthened economical f(x) Contract-First — strict
  //     openPoints=0 contract review + economical f(x) model selection enabling weaker/cheaper/local
  //     agents reliably, Doctor oversees execution.
  //   - Max-Ship ('max', MCP attached): Full frenzy + lightened f(x) Contract-First — full hardware
  //     headroom across all devices, speed-first stronger-tier f(x) model selection, 1-shot submit
  //     keeping hard safety/scope/tests checks without blocking on minor openPoints warnings, Doctor oversees.
  if (fleetMcpEnabled && (norm === 'extra' || norm === 'max')) {
    if (norm === 'max') {
      const frenzyRole = 'Contract-First Mode (Fleet is ON) — Max-Ship Lightened f(x): treat this turn as high-speed contract delivery — do NOT implement files manually or inspect/debug execution infrastructure. '
        + '1) Orient lightly ONLY if needed (check Knowledge or the minimum files required to ground exact paths, rules, and acceptance checks). '
        + '2) Immediately author concise, self-contained contract(s) with explicit `scope: {"mode":"folder","access":"read-write","folder":"...","prompt":"..."}`, exact facts/constraints, and hard safety/scope/test completion checks (`compose`: `pack-base-safety`, `scope-only` or `non-git-scope-only`, `no-secrets`, `tests-pass`). '
        + '3) Submit directly in one shot via `fleet_contract_submit` or `fleet_graph_submit` (speed-first stronger-tier f(x) selection is active; hard safety/scope/test gates stay enforced without stalling on extra minor openPoints wording loops). '
        + '4) Stop right after submission: report the submitted contract ID(s) concisely and end your turn — automated Doctor oversight handles execution, retries, and any runtime issues, and results are delivered back to you automatically.';
      const splitHint = 'Fleet is Max-Ship (frenzy mode): split and submit every independently deliverable contract or graph part immediately; do not hold contracts back, ration them, or ask before submitting.';
      return [frenzyRole, splitHint, quotaSaverNote].filter(Boolean).join(' ');
    }
    const economicalRole = 'Contract-First Mode (Fleet is ON) — Efficient-Fast Economical f(x): treat this turn strictly as a contract-authoring specification task — do NOT implement, edit files, run work directly, or inspect/debug execution infrastructure. '
      + '1) Orient lightly ONLY if needed (check Knowledge or the minimum files required to ground exact paths, rules, and acceptance checks). '
      + '2) Immediately author a self-contained contract with explicit `scope: {"mode":"folder","access":"read-write","folder":"...","prompt":"..."}`, exact facts/constraints, and concrete completion checks (`compose`: `pack-base-safety`, `scope-only` or `non-git-scope-only`, `no-secrets`, `tests-pass`; use `fleet_contract_options` with `detail:false` only if you need schema choices) so economical f(x) selection can run weaker/cheaper/local agents reliably. '
      + '3) Run `fleet_contract_review` until `openPoints=0`, then immediately finalize delivery via `fleet_contract_submit` or `fleet_graph_submit`. '
      + '4) Stop right after submission: report the submitted contract ID(s) concisely and end your turn — automated Doctor oversight handles execution, retries, and any runtime issues, and results are delivered back to you automatically.';
    const splitHint = 'Fleet is Efficient-Fast: split clean, non-overlapping parallel contracts or graph parts and submit them immediately, avoiding redundant work.';
    return [economicalRole, splitHint, quotaSaverNote].filter(Boolean).join(' ');
  }

  // Standard ('normal'), Twin ('twin'), or non-MCP fallback (MicroVM containment / direct-worker mode):
  const devices = Math.max(1, Math.floor(Number(computerCount) || 1));
  const devicePhrase = devices > 1 ? `across ${devices} connected computers` : 'on this computer (and any connected computers)';
  const capPhrase = Number.isSafeInteger(maxAgents)
    ? `hard hub-wide cap ${maxAgents} concurrent agents`
    : 'f(x)-managed from live hardware headroom';
  let modeSummary;
  if (norm === 'max') {
    modeSummary = `Fleet is ${label} (frenzy mode · ${capPhrase}, f(x) signal: widthMode=${widthMode}): maximize safe parallel decomposition, verification, and wide fan-out ${devicePhrase}.`;
  } else if (norm === 'extra') {
    modeSummary = `Fleet is ${label} (high-throughput parallel mode · ${capPhrase}, f(x) signal: widthMode=${widthMode}): decompose clean non-overlapping parallel work ${devicePhrase}.`;
  } else if (norm === 'twin') {
    modeSummary = `Fleet is ${label} (${FLEET_STANDARD_BRAND} direct parallel workers plus a twin · ${capPhrase}): every operator request also goes to a twin lead with the same model, which works on it alongside the lead in read-only mode and then checks the lead's finished answer.`;
  } else {
    modeSummary = `Fleet is ${label} (${FLEET_STANDARD_BRAND} — native direct parallel workers · ${capPhrase}): explicitly spawn direct parallel workers with clear task scope, basic completion checks, predictable model/effort, and auto-continuation ${devicePhrase} — no standalone Fleet hub or heavy openPoints=0 contract ceremony required.`;
  }
  const sizingNote = norm === 'max'
    ? 'Max-Ship: delegate every independently deliverable part now, as many as the work has. Do not hold work back, ration it, or ask before delegating; keep only genuinely sequential steps together and give each delegated task its facts, scope and completion checks.'
    : 'You are not required to use up to the max — keep sequential work together and split only independently deliverable parts.';
  const workflowNote = (norm === 'normal' || norm === 'twin')
    ? 'Direct parallel workflow: launch independent workers directly (`teharness worker start` or `spawn_subagent` for local models), track status/results cleanly, and verify every worker result before reporting done.'
    : 'Single-lead workflow: decompose independent work cleanly with explicit completion checks and verify every worker result before reporting done.';
  const hooksNote = hooksActive && (norm === 'extra' || norm === 'max')
    ? 'Deterministic Fleet hooks are active (`PreToolUse` contract-preflight checks submits/amends/graphs before execution; compaction hook preserves this workflow context).'
    : '';
  return [modeSummary, sizingNote, workflowNote, quotaSaverNote, hooksNote].filter(Boolean).join(' ');
}
