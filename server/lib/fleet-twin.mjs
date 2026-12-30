/**
 * fleet-twin.mjs — Fleet "Twin" mode.
 *
 * In Twin mode each operator message runs on the lead and on a hidden twin lead (same computer, folder, vendor,
 * model and account; never listed in the sidebar). The twin works on the request alongside the lead in read-only
 * mode, then checks the lead's finished answer. When the twin reports problems the lead checks each point itself and
 * fixes the ones that hold; the twin checks again, for at most TWIN_MAX_ROUNDS checks. The twin's verdict appears
 * in the lead's chat.
 *
 * This module is pure: prompts, verdict parsing and the step function. The hub owns leads, turns and state.
 */

export const TWIN_MAX_ROUNDS = 2;
export const TWIN_LABEL = 'Twin';
export const TECI_TWIN_NOT_ALLOWED_ERROR = 'teci_twin_not_allowed';
export const TECI_TWIN_NOT_ALLOWED_MESSAGE = 'TECI cannot be used as a Twin.';

const TECI_ID_RE = /^teci(?:[-_\s.]|$)/i;

/** Return true when a lead/provider/model/message refers to TECI (forbidden from acting as a Twin). */
export function isTeciTwinTarget(target) {
  if (!target) return false;
  if (typeof target === 'string') return TECI_ID_RE.test(target.trim());
  if (typeof target !== 'object') return false;
  const answerSource = String(target.answerSource || '').trim().toLowerCase();
  if (answerSource === 'teci') return true;
  const provider = String(target.provider || '').trim().toLowerCase();
  if (provider === 'teci') return true;
  const model = String(target.model || target.modelId || '').trim();
  if (model && TECI_ID_RE.test(model)) return true;
  return false;
}

/** Return true when the lead or provider is eligible to run in Twin mode (TECI is strictly disallowed). */
export function isTwinProviderAllowed(target) {
  return Boolean(target) && !isTeciTwinTarget(target);
}

// The verdict is the first line that starts with "TWIN: AGREE" or "TWIN: ISSUES" (markdown bold allowed).
const VERDICT_RE = /^[ \t>*_`]*TWIN:[ \t]*(AGREE|ISSUES)\b[*_`]*[ \t]*[:.\-–—]?[ \t]*(.*)$/im;

function clip(text, max) {
  const s = String(text ?? '').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export function twinLeadName(leadName) {
  return `${String(leadName || 'Lead').trim() || 'Lead'} · ${TWIN_LABEL}`;
}

/** First twin turn: work the request out alongside the lead, without editing anything. */
export function twinWorkPrompt({ userText, leadName } = {}) {
  return [
    `You are the twin of lead "${leadName || 'Lead'}". You and the lead work on the same operator request at the same time, in the same folder.`,
    'You are in read-only mode: do not edit files or change anything. The lead makes the changes.',
    'Work the request out yourself: read the relevant files and facts, decide what a correct and complete result needs, and note the risks, edge cases and checks that would prove it.',
    "Next you will receive the lead's finished answer and check it against your own work. Keep your notes short and concrete.",
    '',
    'Operator request:',
    clip(userText, 12000),
  ].join('\n');
}

/** Twin check turn: compare the lead's answer with the twin's own work and give a verdict on the first line. */
export function twinCheckPrompt({ userText, leadName, answer, round = 1 } = {}) {
  return [
    `Lead "${leadName || 'Lead'}" has finished ${round > 1 ? `its fixes (check ${round})` : 'its turn'} on the operator request below. Check its work.`,
    'Compare it with your own work on the request. Read the files it changed or cited and verify its claims yourself, read-only. Do not edit files.',
    'Report only real problems: wrong facts, bugs, missed parts of the request, claims that do not hold. Do not repeat what is right.',
    'The first line of your reply must be exactly one of these two lines:',
    'TWIN: AGREE',
    'TWIN: ISSUES',
    'After TWIN: ISSUES, list each problem on its own numbered line: where it is and why it is wrong.',
    '',
    'Operator request:',
    clip(userText, 6000) || '(not available)',
    '',
    "Lead's answer:",
    clip(answer, 12000) || '(empty answer)',
  ].join('\n');
}

/** Lead fix turn: check each twin point before acting on it. */
export function twinFixPrompt({ issues, round = 1 } = {}) {
  return [
    `Your twin checked your answer (check ${round}) and reported the points below.`,
    'Check each point yourself before acting on it. Fix the ones that are right; for any you reject, say why in one line.',
    'Then give your updated answer.',
    '',
    "Twin's points:",
    clip(issues, 8000) || '(no details given)',
  ].join('\n');
}

/** Parse a twin check reply. verdict is 'agree', 'issues' or 'unclear' (no verdict line). */
export function parseTwinVerdict(text) {
  const raw = String(text ?? '');
  const m = VERDICT_RE.exec(raw);
  if (!m) return { verdict: 'unclear', detail: raw.trim() };
  const rest = [m[2] || '', raw.slice(m.index + m[0].length)].join('\n');
  return { verdict: m[1].toUpperCase() === 'AGREE' ? 'agree' : 'issues', detail: rest.trim() };
}

/** Text the lead's chat shows for a twin result. */
export function twinNoteText({ verdict, detail = '', round = 1, maxRounds = TWIN_MAX_ROUNDS, failed = false, reason = '' } = {}) {
  if (failed) return `Twin could not finish its check${reason ? ` (${clip(reason, 200)})` : ''}.`;
  if (verdict === 'agree') return `Twin checked this answer and agrees.${detail ? `\n\n${clip(detail, 1500)}` : ''}`;
  if (verdict === 'issues') {
    const head = round >= maxRounds
      ? `Twin still has open points after ${round} checks:`
      : `Twin found issues (check ${round}). The lead is checking them:`;
    return `${head}\n\n${clip(detail, 6000) || '(no details given)'}`;
  }
  return `Twin's check:\n\n${clip(detail, 6000) || '(empty reply)'}`;
}

/**
 * One step of a twin cycle, after a turn that carries `run` (turn.opts.twinRun) finished.
 * cycle: the lead's current cycle { id, status, round }.
 * run:   { cycleId, leadId, kind: 'request' | 'work' | 'check' | 'fix', round }.
 * Returns { stale: true } for a turn of an older or finished cycle, otherwise
 * { cycle, dispatch?: 'check' | 'fix', note?, issues? }: the updated cycle, the next turn to start and the text for
 * the lead's chat (for 'fix' the note is the fix turn's own message).
 */
export function twinStep(cycle, run, { ok = false, text = '', reason = '' } = {}, maxRounds = TWIN_MAX_ROUNDS) {
  if (!cycle || !run || cycle.id !== run.cycleId || cycle.status === 'done') return { stale: true };
  const round = Number.isSafeInteger(cycle.round) && cycle.round > 0 ? cycle.round : 1;
  if (run.kind === 'work') return { cycle: { ...cycle, twinWorked: Boolean(ok) } };
  if (run.kind === 'request' || run.kind === 'fix') {
    if (!ok) return { cycle: { ...cycle, status: 'done', outcome: 'skipped' } };
    return { cycle: { ...cycle, status: 'checking', round: (Number(run.round) || 0) + 1 }, dispatch: 'check' };
  }
  if (run.kind === 'check') {
    if (cycle.status !== 'checking' || (Number(run.round) || 1) !== round) return { stale: true };
    if (!ok) {
      return { cycle: { ...cycle, status: 'done', outcome: 'failed' }, note: twinNoteText({ failed: true, reason }) };
    }
    const parsed = parseTwinVerdict(text);
    const note = twinNoteText({ ...parsed, round, maxRounds });
    if (parsed.verdict === 'issues' && round < maxRounds) {
      return { cycle: { ...cycle, status: 'fixing', verdict: 'issues' }, dispatch: 'fix', issues: parsed.detail, note };
    }
    return { cycle: { ...cycle, status: 'done', verdict: parsed.verdict, outcome: parsed.verdict }, note };
  }
  return { stale: true };
}
