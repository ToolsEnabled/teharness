'use strict';
// Product effort: what a person chose for a request, and the level each job then runs at.
//
// A person's CHOICE is one of nine values: auto, auto-fast, auto-ultrafast, or one of the six fixed LEVELS
// (low, medium, high, xhigh, max, ultra), the scale users know from every agent product.
//
//   - A fixed level means what it always has: where automatic selection lands between the most economical and
//     the most capable eligible configuration, and how many agents one contract may use (1, 2, 3, 4, 6, 10).
//   - Auto sizes each job from the job's own facts (sizeJob below) and starts it at medium, high or xhigh. A job
//     steps up one level only when its own completion check fails or a reviewer rejects it, at most twice, and
//     never reaches ultra. Auto - Fast and Auto - Ultrafast size depth exactly the same way; they scale up
//     how many agents work at once for the request (requestAgents below).
//   - "unlimited" is no longer a value. It is read everywhere as an old spelling of auto-ultrafast and is never
//     written again.
//
// A contract's productEffort is always one of the six levels (or a non-standard label, which keeps Fleet's
// existing exact-label meaning and the economical choice). The choice travels beside it as effortChoice, so
// everything that reads productEffort (selection, placement, another computer's runtime) keeps working.
//
// Pure data and pure functions; no model calls, no accounts, no I/O.

const LEVELS = Object.freeze({
  low: Object.freeze({ position: 0, maxAgents: 1 }),
  medium: Object.freeze({ position: 0.2, maxAgents: 2 }),
  high: Object.freeze({ position: 0.4, maxAgents: 3 }),
  xhigh: Object.freeze({ position: 0.6, maxAgents: 4 }),
  max: Object.freeze({ position: 0.8, maxAgents: 6 }),
  ultra: Object.freeze({ position: 1, maxAgents: 10 }),
});
const LEVEL_NAMES = Object.freeze(Object.keys(LEVELS));

// The checking each level asks for. Kept synchronized with the contract effort policy table;
// the six rows above are unchanged.
const LEVEL_CHECKING = Object.freeze({
  low: Object.freeze({ checking: 'self-check', reviewers: 0 }),
  medium: Object.freeze({ checking: 'self-check', reviewers: 0 }),
  high: Object.freeze({ checking: 'independent-check', reviewers: 1 }),
  xhigh: Object.freeze({ checking: 'independent-check', reviewers: 1 }),
  max: Object.freeze({ checking: 'independent-review', reviewers: 2 }),
  ultra: Object.freeze({ checking: 'adversarial-review', reviewers: 3 }),
});

const AUTO_CHOICES = Object.freeze(['auto', 'auto-fast', 'auto-ultrafast']);
const PARALLELISM = Object.freeze(['normal', 'fast', 'ultrafast']);
const PAIRED_CHOICES = LEVEL_NAMES.flatMap(level => PARALLELISM.map(width => level + '-' + width));
const EFFORT_CHOICES = Object.freeze([...AUTO_CHOICES, ...LEVEL_NAMES, ...PAIRED_CHOICES]);
const DEFAULT_EFFORT_CHOICE = 'auto';
// Old spellings stay readable for ever (saved request rows, receipts, job records, old pages and terminals).
const OLD_SPELLINGS = Object.freeze({ unlimited: 'auto-ultrafast' });
const WIDTH_MODES = Object.freeze({ auto: 'auto', 'auto-fast': 'fast', 'auto-ultrafast': 'ultrafast' });

/**
 * The one mapping of a written effort value. One of the nine values in any case with surrounding spaces gives
 * that value in lower case; "unlimited" gives auto-ultrafast; a missing value gives auto; anything else is
 * invalid and gives null.
 */
function canonicalEffort(value) {
  if (value === undefined || value === null) return DEFAULT_EFFORT_CHOICE;
  if (typeof value !== 'string') return null;
  const name = value.trim().toLowerCase();
  if (Object.hasOwn(OLD_SPELLINGS, name)) return OLD_SPELLINGS[name];
  return EFFORT_CHOICES.includes(name) ? name : null;
}

/** One of the six fixed levels, exactly as written, or null. Auto names and old spellings are not levels. */
function standardEffort(value) {
  return typeof value === 'string' && Object.hasOwn(LEVELS, value) ? value : null;
}

/** The choice a written value names (one of nine), or null for a missing value or a non-standard label. */
function effortChoiceOf(value) {
  return typeof value === 'string' ? canonicalEffort(value) : null;
}

function isAutoChoice(value) {
  return AUTO_CHOICES.includes(effortChoiceOf(value));
}

/** level | auto | fast | ultrafast: what decides how many agents work at once. */
function widthModeOf(value) {
  const choice = effortChoiceOf(value);
  if (WIDTH_MODES[choice]) return WIDTH_MODES[choice];
  if (!PAIRED_CHOICES.includes(choice)) return 'level';
  const width = choice.split('-')[1];
  return width === 'normal' ? 'auto' : width;
}

/** The selection for a standard effort from candidates already ordered most economical first. */
function pickByEffort(ordered, value) {
  const level = standardEffort(value);
  if (!level || !Array.isArray(ordered) || ordered.length === 0) return ordered?.[0] ?? null;
  return ordered[Math.round(LEVELS[level].position * (ordered.length - 1))];
}

/** Agents one contract may use at a fixed level. Null for anything that is not a fixed level. */
function effortAgentCeiling(value) {
  const level = standardEffort(value);
  return level ? LEVELS[level].maxAgents : null;
}

/* ------------------------------------------------------------------ Auto -- */

// Starting values (owner rule 2026-11-23 superseding initial D61 baseline): standard Auto depth is raised one
// tier across the board (medium / high / xhigh) without ever reaching ultra.
const SIZE_LIMITS = Object.freeze({ smallParts: 1, smallResults: 3, mediumParts: 3, mediumResults: 9 });
const SIZE_START = Object.freeze({ small: 'medium', medium: 'high', large: 'xhigh' });
// The highest level a job of each size can ever reach under Auto. None is ultra.
const SIZE_CEILING = Object.freeze({ small: 'xhigh', medium: 'max', large: 'max' });
const AUTO_START_CEILING = 'xhigh';
const AUTO_MAX_STEPS = 2;
// Only these two events raise a job's level. A capacity refusal, a usage limit, a timeout, a stall or a
// cancel never changes it.
const STEP_CAUSES = Object.freeze(['check-failed', 'review-rejected']);

const count = (value, least) => (Number.isSafeInteger(value) && value >= least ? value : least);
const rank = level => LEVEL_NAMES.indexOf(level);
const raised = (level, steps, ceiling) => LEVEL_NAMES[Math.min(rank(ceiling), rank(level) + steps)];

/**
 * The job's own counts, taken after the hub has compiled it: parts (compose entries, else 1), results
 * (outputs + checks + expectations it declares) and check commands.
 */
function jobFacts({ contract = {}, requirements = null, compiled = null } = {}) {
  const list = value => (Array.isArray(value) ? value : []);
  const declared = requirements || contract.requirements || {};
  const outputs = list(declared.outputs).length || list(contract.outputs).length;
  const taskChecks = list(compiled?.tasks).flatMap(task => list(task?.checks));
  const checkRows = [...(list(declared.checks).length ? list(declared.checks) : list(contract.checks)), ...taskChecks];
  const expectations = list(contract.expectations).length;
  // A composed job's pieces of work are its task snippets; a composition without task snippets counts its entries.
  const parts = list(compiled?.tasks).length || list(contract.compose).length || 1;
  const hasCommand = row => Boolean(row) && typeof row.command === 'string' && row.command.trim() !== '';
  return Object.freeze({ parts, results: outputs + checkRows.length + expectations, checks: checkRows.filter(hasCommand).length });
}

/**
 * Size one job and name the level its first run uses. Small: one part and at most three results, starts medium.
 * Medium: at most three parts and nine results, starts high. Anything bigger is large and starts xhigh. A job
 * that declares no check command starts one level higher, never above xhigh: nothing can catch a weak result on
 * such a job, so it gets more depth up front. The same facts always give the same answer.
 */
function sizeJob({ parts = 1, results = 0, checks = 0 } = {}) {
  const p = count(parts, 1), r = count(results, 0), c = count(checks, 0);
  const size = p <= SIZE_LIMITS.smallParts && r <= SIZE_LIMITS.smallResults ? 'small'
    : p <= SIZE_LIMITS.mediumParts && r <= SIZE_LIMITS.mediumResults ? 'medium' : 'large';
  const uncheckable = c === 0;
  const start = uncheckable ? raised(SIZE_START[size], 1, AUTO_START_CEILING) : SIZE_START[size];
  return Object.freeze({ size, start, steps: 0,
    reason: `${size}: ${p} part${p === 1 ? '' : 's'}, ${r} result${r === 1 ? '' : 's'}`
      + (uncheckable ? '; no check command, so one level higher' : '') });
}

/** The level a sized job runs at now: its start plus its steps, never above its size's ceiling. */
function sizedLevel(sizing) {
  if (!sizing || !Object.hasOwn(SIZE_CEILING, sizing.size) || !standardEffort(sizing.start)) return null;
  return raised(sizing.start, count(sizing.steps, 0), SIZE_CEILING[sizing.size]);
}

/**
 * What a job under Auto does after an event. A failed completion check or a reviewer's rejection redoes the
 * job one level higher, at most twice; after the second failed redo the job is held and the lead is woken.
 * Every other cause leaves the level exactly where it is. A job never steps down.
 */
function stepUp(sizing, cause) {
  const level = sizedLevel(sizing);
  if (!level || !STEP_CAUSES.includes(cause)) return Object.freeze({ action: 'unchanged', level, sizing });
  if (count(sizing.steps, 0) >= AUTO_MAX_STEPS || rank(level) >= rank(SIZE_CEILING[sizing.size]))
    return Object.freeze({ action: 'hold', level, sizing });
  const next = Object.freeze({ size: sizing.size, start: sizing.start, steps: count(sizing.steps, 0) + 1,
    reason: `${String(sizing.reason || sizing.size).split('; step ')[0]}; step ${count(sizing.steps, 0) + 1} after ${cause}` });
  return Object.freeze({ action: 'redo', level: sizedLevel(next), sizing: next });
}

/**
 * Agents at once for one request, counting every agent of every job of that request, reviewers included.
 * `capacity` is M, what the computer can carry now (fleet-tree-width.js computerCapacity). A fixed level
 * answers null: its own per-contract number applies, unchanged.
 */
function requestAgents(choice, capacity) {
  const m = Math.max(1, Number.isFinite(capacity) ? Math.floor(capacity) : 1);
  const mode = widthModeOf(choice);
  if (mode === 'auto') return Math.min(m, 4);
  if (mode === 'fast') return Math.min(m, Math.max(8, Math.ceil(m * 0.65)));
  if (mode === 'ultrafast') return m;
  return null;
}

/**
 * Whether Auto - Fast and Auto - Ultrafast are offered on a computer with this much room (fleet-tree-width.js
 * computerRoom): only where the choice would run more at once than Auto does there. Where it would not, the choice
 * is not shown (EFFORT-SPEC 5.2). A choice that is not offered is still accepted when it arrives: it then runs what
 * the computer can carry, which is what Auto runs.
 */
function offeredChoices(room) {
  const auto = requestAgents('auto', room);
  return Object.freeze({ fast: requestAgents('auto-fast', room) > auto, ultrafast: requestAgents('auto-ultrafast', room) > auto });
}

/**
 * What the hub writes on a job. `stamped` is the request's facts the engine gave for this turn
 * ({ requestId, effortChoice }); it wins over anything the lead wrote. `leadTurn` is true for a job that comes
 * from a lead turn the engine started with no request behind it: what such a turn wrote is not read at all, so a
 * lead can never set a depth by hand. With neither, a written standard value is honoured (a job another computer
 * sent, or a direct caller), a non-standard label keeps its existing meaning, and a job with nothing written is
 * auto inside TEHarness (`automatic`) and unchanged outside it. `sizing` carries an earlier sizing of the same job (a
 * resubmit after waiting for room, or a step up) so a job is never sized down.
 */
function resolveJobEffort({ written, stamped = null, leadTurn = false, automatic = false, facts = null, sizing = null } = {}) {
  const stampedChoice = stamped && typeof stamped === 'object' ? effortChoiceOf(stamped.effortChoice) : null;
  if (leadTurn && !stampedChoice) written = undefined;
  const writtenChoice = effortChoiceOf(written);
  const choice = stampedChoice || writtenChoice || (written === undefined && automatic ? DEFAULT_EFFORT_CHOICE : null);
  const requestId = stampedChoice && typeof stamped.requestId === 'string' && stamped.requestId ? stamped.requestId : null;
  if (!choice) return Object.freeze({ effortChoice: null, productEffort: written, widthMode: 'level', effortSizing: null,
    requestId: null, source: leadTurn ? 'lead-turn' : 'label' });
  const source = stampedChoice ? 'request-facts' : writtenChoice ? 'written' : leadTurn ? 'lead-turn' : 'default';
  if (!AUTO_CHOICES.includes(choice)) return Object.freeze({ effortChoice: choice, productEffort: choice.split('-')[0], widthMode: widthModeOf(choice),
    effortSizing: null, requestId, source });
  const kept = sizing && sizedLevel(sizing) ? Object.freeze({ size: sizing.size, start: sizing.start,
    steps: Math.min(AUTO_MAX_STEPS, count(sizing.steps, 0)), reason: String(sizing.reason || sizing.size) }) : null;
  const effortSizing = kept || sizeJob(facts || {});
  return Object.freeze({ effortChoice: choice, productEffort: sizedLevel(effortSizing), widthMode: widthModeOf(choice),
    effortSizing, requestId, source });
}

// A plain object literal, so an ES module can import these names directly.
module.exports = { PRODUCT_EFFORT_LEVELS: LEVELS, LEVEL_NAMES, LEVEL_CHECKING, AUTO_CHOICES, EFFORT_CHOICES,
  DEFAULT_EFFORT_CHOICE, OLD_SPELLINGS, SIZE_LIMITS, SIZE_START, SIZE_CEILING, AUTO_START_CEILING, AUTO_MAX_STEPS, STEP_CAUSES,
  canonicalEffort, standardEffort, effortChoiceOf, isAutoChoice, widthModeOf, pickByEffort, effortAgentCeiling,
  jobFacts, sizeJob, sizedLevel, stepUp, requestAgents, offeredChoices, resolveJobEffort };
