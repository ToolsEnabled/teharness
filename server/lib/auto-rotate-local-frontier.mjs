/**
 * auto-rotate-local-frontier.mjs — Per-Lead `/auto-rotate-local-frontier #t` Controller.
 *
 * For standard TEHarness local leads (non-TE-Orch leads running on a local GPU / local model):
 * rotates the local lead to a 1-time Frontier turn every `#t` turns, then automatically
 * restores the lead back to its saved local route with full conversation context handoff.
 *
 * Completely separate from Offload (which offloads Frontier Fleet turns to open local GPU slots).
 */
import { isFrontierProvider } from './local-gpu-offload.mjs';

export const MIN_AUTO_ROTATE_TURNS = 1;
export const MAX_AUTO_ROTATE_TURNS = 10_000;

const PROVIDER_ALIASES = Object.freeze({
  claude: 'claude',
  anthropic: 'claude',
  codex: 'codex',
  openai: 'codex',
  agy: 'antigravity',
  gemini: 'antigravity',
  antigravity: 'antigravity',
  grok: 'grok',
  xai: 'grok',
});

export function normalizeFrontierTarget(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0) {
    const prov = PROVIDER_ALIASES[trimmed.slice(0, colonIdx).trim().toLowerCase()] || null;
    const model = trimmed.slice(colonIdx + 1).trim();
    if (!prov || !model) return null;
    return { provider: prov, model };
  }
  const prov = PROVIDER_ALIASES[trimmed.toLowerCase()] || null;
  if (!prov) return null;
  return { provider: prov, model: null };
}

function parseTurnIntervalToken(raw) {
  if (typeof raw === 'number') {
    if (Number.isInteger(raw) && raw >= MIN_AUTO_ROTATE_TURNS && raw <= MAX_AUTO_ROTATE_TURNS) return raw;
    return null;
  }
  const s = String(raw || '').trim();
  const m = /^#?(\d+)t?$/i.exec(s);
  if (!m) return null;
  const n = Number.parseInt(m[1], 10);
  if (!Number.isSafeInteger(n)) return null;
  if (n === 0) return 0;
  if (n < MIN_AUTO_ROTATE_TURNS || n > MAX_AUTO_ROTATE_TURNS) return null;
  return n;
}

/**
 * Parses `/auto-rotate-local-frontier` command arguments or structured API payloads.
 * Examples:
 *   "" | "status"           -> { ok: true, action: 'status' }
 *   "off" | "stop" | "0"    -> { ok: true, action: 'disable' }
 *   "#5" | "5" | "5t"       -> { ok: true, action: 'enable', everyTurns: 5 }
 *   "#5 codex"              -> { ok: true, action: 'enable', everyTurns: 5, preferredProvider: 'codex' }
 *   "#5 claude:claude-..."  -> { ok: true, action: 'enable', everyTurns: 5, preferredProvider: 'claude', preferredModel: '...' }
 */
export function parseAutoRotateCommand(input) {
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const act = typeof input.action === 'string' ? input.action.trim().toLowerCase() : '';
    if (act === 'status') return { ok: true, action: 'status' };
    if (act === 'off' || act === 'disable' || act === 'clear' || act === 'stop' || input.enabled === false) {
      return { ok: true, action: 'disable' };
    }
    if (typeof input.text === 'string' || typeof input.command === 'string' || typeof input.raw === 'string') {
      const rawText = String(input.text ?? input.command ?? input.raw ?? '').trim();
      const stripped = rawText.replace(/^\/auto-rotate-local-frontier\b/i, '').trim();
      if (stripped || (input.everyTurns === undefined && input.turns === undefined && input.t === undefined)) {
        return parseAutoRotateCommand(stripped);
      }
    }
    const rawTurns = input.everyTurns ?? input.turns ?? input.t;
    const n = parseTurnIntervalToken(rawTurns);
    if (n === 0) return { ok: true, action: 'disable' };
    if (n === null) {
      return {
        ok: false,
        error: 'invalid_turn_interval',
        message: `Provide a positive turn count #t (${MIN_AUTO_ROTATE_TURNS}..${MAX_AUTO_ROTATE_TURNS}), "status", or "off". Example: /auto-rotate-local-frontier #5`,
      };
    }
    let preferredProvider = null;
    let preferredModel = null;
    if (typeof input.provider === 'string' && input.provider.trim()) {
      const norm = normalizeFrontierTarget(input.provider);
      if (!norm) {
        return {
          ok: false,
          error: 'invalid_frontier_provider',
          message: 'Frontier provider must be claude, codex, antigravity (gemini/agy), or grok.',
        };
      }
      preferredProvider = norm.provider;
      preferredModel = norm.model || (typeof input.model === 'string' && input.model.trim() ? input.model.trim() : null);
    } else if (typeof input.model === 'string' && input.model.trim()) {
      preferredModel = input.model.trim();
    }
    const preferredEffort = typeof input.effort === 'string' && input.effort.trim() ? input.effort.trim() : null;
    return { ok: true, action: 'enable', everyTurns: n, preferredProvider, preferredModel, preferredEffort };
  }

  const raw = String(input || '').trim().replace(/^\/auto-rotate-local-frontier\b/i, '').trim();
  if (!raw || raw.toLowerCase() === 'status') {
    return { ok: true, action: 'status' };
  }
  const tokens = raw.split(/\s+/).filter(Boolean);
  const first = tokens[0].toLowerCase();
  if (['off', 'stop', 'clear', 'disable', 'none', '0', '#0'].includes(first)) {
    return { ok: true, action: 'disable' };
  }
  const n = parseTurnIntervalToken(tokens[0]);
  if (n === null || n < MIN_AUTO_ROTATE_TURNS) {
    return {
      ok: false,
      error: 'invalid_turn_interval',
      message: `Usage: /auto-rotate-local-frontier #t [provider[:model]] | status | off (t = ${MIN_AUTO_ROTATE_TURNS}..${MAX_AUTO_ROTATE_TURNS}).`,
    };
  }
  let preferredProvider = null;
  let preferredModel = null;
  if (tokens[1]) {
    const target = normalizeFrontierTarget(tokens[1]);
    if (!target) {
      return {
        ok: false,
        error: 'invalid_frontier_provider',
        message: `Unknown frontier target "${tokens[1]}". Use claude, codex, antigravity (gemini/agy), or grok (or omit for automatic TELogins priority).`,
      };
    }
    preferredProvider = target.provider;
    preferredModel = target.model;
  }
  return { ok: true, action: 'enable', everyTurns: n, preferredProvider, preferredModel, preferredEffort: null };
}

export function snapshotLocalHomeRoute(lead) {
  if (!lead || typeof lead !== 'object') return null;
  return {
    provider: lead.provider,
    customProviderId: lead.customProviderId || null,
    customProviderLabel: lead.customProviderLabel || null,
    model: lead.model || null,
    modelLabel: lead.modelLabel || lead.model || null,
    modelShort: lead.modelShort || lead.model || null,
    modelEfforts: Array.isArray(lead.modelEfforts) ? [...lead.modelEfforts] : [],
    effort: lead.effort ?? null,
    modelInstance: lead.modelInstance ? structuredClone(lead.modelInstance) : null,
  };
}

export function normalizeAutoRotateState(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const everyTurns = parseTurnIntervalToken(raw.everyTurns);
  if (!everyTurns || everyTurns < MIN_AUTO_ROTATE_TURNS) return null;
  const enabled = Boolean(raw.enabled);
  const turnsSinceRotation = Math.max(0, Math.trunc(Number(raw.turnsSinceRotation) || 0));
  const totalRotations = Math.max(0, Math.trunc(Number(raw.totalRotations) || 0));
  const preferredProvider = typeof raw.preferredProvider === 'string' && isFrontierProvider(raw.preferredProvider)
    ? raw.preferredProvider
    : null;
  const preferredModel = typeof raw.preferredModel === 'string' && raw.preferredModel.trim()
    ? raw.preferredModel.trim()
    : null;
  const preferredEffort = typeof raw.preferredEffort === 'string' && raw.preferredEffort.trim()
    ? raw.preferredEffort.trim()
    : null;
  const homeRoute = raw.homeRoute && typeof raw.homeRoute === 'object' && typeof raw.homeRoute.provider === 'string'
    ? {
        provider: raw.homeRoute.provider,
        customProviderId: raw.homeRoute.customProviderId || null,
        customProviderLabel: raw.homeRoute.customProviderLabel || null,
        model: raw.homeRoute.model || null,
        modelLabel: raw.homeRoute.modelLabel || raw.homeRoute.model || null,
        modelShort: raw.homeRoute.modelShort || raw.homeRoute.model || null,
        modelEfforts: Array.isArray(raw.homeRoute.modelEfforts) ? [...raw.homeRoute.modelEfforts] : [],
        effort: raw.homeRoute.effort ?? null,
        modelInstance: raw.homeRoute.modelInstance && typeof raw.homeRoute.modelInstance === 'object'
          ? structuredClone(raw.homeRoute.modelInstance)
          : null,
      }
    : null;
  const activeFrontierTurn = raw.activeFrontierTurn && typeof raw.activeFrontierTurn === 'object'
    ? {
        startedAt: typeof raw.activeFrontierTurn.startedAt === 'string' ? raw.activeFrontierTurn.startedAt : new Date().toISOString(),
        rotationNumber: Math.max(1, Math.trunc(Number(raw.activeFrontierTurn.rotationNumber) || (totalRotations + 1))),
        frontierProvider: typeof raw.activeFrontierTurn.frontierProvider === 'string' ? raw.activeFrontierTurn.frontierProvider : null,
        frontierModel: typeof raw.activeFrontierTurn.frontierModel === 'string' ? raw.activeFrontierTurn.frontierModel : null,
        frontierEffort: raw.activeFrontierTurn.frontierEffort ?? null,
      }
    : null;
  return {
    enabled,
    everyTurns,
    turnsSinceRotation,
    totalRotations,
    preferredProvider,
    preferredModel,
    preferredEffort,
    homeRoute,
    activeFrontierTurn,
    lastRotationAt: typeof raw.lastRotationAt === 'string' ? raw.lastRotationAt : null,
    lastFrontierRoute: raw.lastFrontierRoute && typeof raw.lastFrontierRoute === 'object'
      ? {
          provider: raw.lastFrontierRoute.provider || null,
          model: raw.lastFrontierRoute.model || null,
          effort: raw.lastFrontierRoute.effort ?? null,
        }
      : null,
    armedAt: typeof raw.armedAt === 'string' ? raw.armedAt : new Date().toISOString(),
  };
}

/**
 * Standard TEHarness local lead check:
 *  - NOT TE Orch (`lead.te?.kind === 'orch'`)
 *  - NOT a hidden Fleet Twin (`lead.twinOf`)
 *  - Running on a local GPU / local model (`isGpuLead`, `provider === 'ollama'`,
 *    local `customProvider`, or attached `modelInstance`).
 */
export function isStandardLocalLeadForAutoRotate(lead, { isGpuLeadFn = null, isLocalCustomProviderFn = null } = {}) {
  if (!lead || typeof lead !== 'object') return false;
  if (lead.twinOf || lead.parallelism === 'twin') return false;
  if (lead.te?.kind === 'orch' || lead.te?.kind === 'te-orch') return false;
  if (isFrontierProvider(lead.provider)) return false;
  if (lead.provider === 'ollama') return true;
  if (typeof isGpuLeadFn === 'function' && isGpuLeadFn(lead)) return true;
  if (lead.provider === 'custom') {
    if (lead.customProviderId === 'tools-enabled-managed' && lead.modelInstance && !lead.modelInstance.detached) return true;
    if (typeof isLocalCustomProviderFn === 'function') return Boolean(isLocalCustomProviderFn(lead));
    if (lead.modelInstance && !lead.modelInstance.detached) return true;
  }
  return false;
}

export function isEligibleTurnForAutoRotate(promptText, opts = {}, retainedTurn = null) {
  if (retainedTurn?.attempt > 0 || retainedTurn?.wait) return false;
  if (opts.signInWorkflowPrompt || opts.browserSignIn || opts.localWebsiteTask || opts.formCompletionWorkflow || opts.twinRun || opts.autoResume || opts.recovery) {
    return false;
  }
  if (opts.nativeSlash) return false;
  if (typeof promptText === 'string' && /^\[Hub notice\b/i.test(promptText.trim())) {
    return false;
  }
  if (typeof promptText === 'string' && promptText.trim().startsWith('/') && !opts.goalTurn && !opts.loopRun && !opts.schedulerRun && !opts.hillclimbRun && !opts.ownerPlanRun && !opts.promptOverride) {
    return false;
  }
  return true;
}

/**
 * Returns true when the upcoming turn is the #t-th turn and should rotate to a 1-time Frontier turn.
 */
export function shouldRotateTurnToFrontier(lead, cfg, { promptText = '', opts = {}, retainedTurn = null, isStandardLocal = false } = {}) {
  if (!lead || !cfg || !cfg.enabled) return false;
  if (lead.te?.kind === 'orch' || lead.te?.kind === 'te-orch' || lead.twinOf || lead.parallelism === 'twin') return false;
  if (cfg.activeFrontierTurn) return false;
  if (!isStandardLocal) return false;
  if (!isEligibleTurnForAutoRotate(promptText, opts, retainedTurn)) return false;
  const every = Math.max(MIN_AUTO_ROTATE_TURNS, Math.trunc(Number(cfg.everyTurns) || 0));
  const completed = Math.max(0, Math.trunc(Number(cfg.turnsSinceRotation) || 0));
  return (completed + 1) >= every;
}

export function formatAutoRotateStatus(lead, cfg) {
  if (!cfg || !cfg.enabled) {
    return 'Auto-rotate local→frontier is OFF on this lead. Use /auto-rotate-local-frontier #t on a standard local lead.';
  }
  const every = cfg.everyTurns;
  const since = Number(cfg.turnsSinceRotation) || 0;
  const nextIn = Math.max(1, every - since);
  const target = cfg.preferredProvider
    ? `${cfg.preferredProvider}${cfg.preferredModel ? `:${cfg.preferredModel}` : ''}`
    : 'auto Frontier (TELogins priority)';
  const home = cfg.homeRoute?.modelLabel || cfg.homeRoute?.model || lead?.modelLabel || lead?.model || 'local';
  if (cfg.activeFrontierTurn) {
    return `Auto-rotate #${every} ACTIVE (1-time Frontier turn running on ${cfg.activeFrontierTurn.frontierProvider}/${cfg.activeFrontierTurn.frontierModel} · returns to ${home} after this turn · ${cfg.totalRotations || 0} completed)`;
  }
  return `Auto-rotate #${every} ON · local ${home} → 1-time ${target} every ${every} turns (next in ${nextIn}t · ${cfg.totalRotations || 0} completed)`;
}
