// /pause and /unpause: a lead that is paused starts nothing, by itself or for anyone, until the person says /unpause.
//
// A running turn is stopped the way a hub restart stops it: its request goes back to the head of the queue and goes on
// in the same conversation. The programs are not frozen in place (SIGSTOP): the connection to the model does not
// survive a pause of hours, every timer of the program and of its commands runs out during it, and a hub restart ends
// them anyway. So a command that is running at that moment is stopped. The person is told so, and so is the lead.
import { computeHillclimbElapsedMs } from './goal-loop.mjs';
import { reconcileRestart } from './restart-recovery.mjs';

export const PAUSED_MESSAGE_HINT = 'Paused. Will be read after /unpause';
export const PAUSE_REASON = 'Paused with /pause';

const MAX_NAMED = 3;
const MAX_NAME_LENGTH = 80;

export const leadIsPaused = (lead) => Boolean(lead?.paused);

export const pausedWorkerRefusal = () => ({ ok: false, status: 409, error: 'lead_paused',
  message: 'This lead is paused. /unpause makes it go on; then it can start workers again.' });

export function isPauseSlashMessage(text) {
  return /^\/(?:un)?pause(?:\s|$)/i.test(String(text || '').trim());
}

export function parsePauseCommand(text) {
  const [command, ...rest] = String(text || '').trim().split(/\s+/);
  const action = command.slice(1).toLowerCase();
  if (rest.length) {
    return { ok: false, error: 'pause_takes_no_text',
      message: `/${action} takes no text. Type /${action} alone${action === 'pause' ? '; /unpause makes the lead go on' : ''}.` };
  }
  return { ok: true, action };
}

// What the person wants to read is the command. Antigravity gives its own as JSON, and Grok and Antigravity call the
// tools of a server through one tool of theirs.
function toolCall({ name = 'tool', input }) {
  let call;
  try { call = JSON.parse(input); } catch { return [name, input]; }
  const commandOf = (given) => given?.command ?? given?.CommandLine;
  const inner = (name === 'use_tool' || name === 'call_mcp_tool') && (call?.tool_name || call?.ToolName);
  if (!inner) return [name, commandOf(call) ?? input];
  const given = call.tool_input || call.Arguments;
  return [inner.replace(/^.*__/, ''), commandOf(given) ?? JSON.stringify(given ?? '')];
}

/** The tools that run in a reply at this moment, as the person sees them ("Bash: npm test"). */
export function runningTools(messages) {
  const names = [];
  for (const message of messages) {
    for (const tool of message?.toolEvents || []) {
      if (tool?.status !== 'running' || ['notice', 'permission'].includes(tool.kind)) continue;
      const [label, input] = toolCall(tool).map((part) => String(part ?? '').replace(/\s+/g, ' ').trim());
      const name = input && input !== label ? `${label}: ${input}` : label;
      names.push(name.length > MAX_NAME_LENGTH ? `${name.slice(0, MAX_NAME_LENGTH - 1)}…` : name);
    }
  }
  return names;
}

export const nameList = (names) => names.length > MAX_NAMED
  ? `${names.slice(0, MAX_NAMED).join(' · ')} and ${names.length - MAX_NAMED} more` : names.join(' · ');

/**
 * Takes the running turn and the running workers of one lead out of work, as after a hub restart, but without counting
 * it as a failed try. Their programs are stopped by the caller afterwards.
 */
export function holdRunningWork(lead, { execMode, turn = true, stoppedTools = [] }) {
  const running = new Set((lead.workers || []).filter((worker) => worker?.status === 'running').map((worker) => worker.id));
  const turnWorkerId = lead.inflight?.workerId || null;
  const hadTurn = turn && Boolean(lead.inflight);
  // The notices of a restart (board, restart events) go to this object, not to the hub's state.
  const work = hadTurn ? lead : { name: lead.name, workers: lead.workers };
  reconcileRestart({ leads: [work], execMode, resumeOnRestart: true }, execMode, new Set(),
    { pause: { stoppedTools } });
  const held = (lead.workers || []).filter((worker) => running.has(worker.id) && worker.id !== turnWorkerId && worker.status !== 'running');
  return { hadTurn, heldWorkers: held, turnWorker: (lead.workers || []).find((worker) => worker.id === turnWorkerId) || null };
}

const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The one line that /pause leaves in the chat, also the answer to the command: what is lost or not stopped, nothing else. */
export function pausedText({ stoppedTools = [], lostWorkers = 0, contracts = 0, unconfirmed = [] }) {
  return [
    'Paused. /unpause to go on.',
    stoppedTools.length && `Was still running and is lost: ${nameList(stoppedTools)}.`,
    lostWorkers && `${count(lostWorkers, 'worker')} cannot go on later and ${lostWorkers === 1 ? 'was' : 'were'} stopped for good.`,
    contracts && `${count(contracts, 'Fleet contract')} ${contracts === 1 ? 'runs' : 'run'} on; the result waits.`,
    unconfirmed.length && notStoppedText(unconfirmed),
  ].filter(Boolean).join(' ');
}

export function notStoppedText(computers) {
  const names = nameList([...new Set(computers)]);
  return `Not stopped yet on ${names}: no answer from there. TEHarness keeps trying.`;
}

/** A turn that /pause stopped waits in the queue under this mark until /unpause. */
export const isHeldTurn = (item) => Boolean(item?.pause);

/** While a lead is paused, the clock of its hillclimb stands at the moment of the pause. */
export function clockWhilePaused(lead, hillclimb, nowMs = Date.now()) {
  const pausedAt = Date.parse(lead?.paused?.at);
  if (!Number.isFinite(pausedAt)) return nowMs;
  return Math.max(pausedAt, Date.parse(hillclimb?.lastResumedAt || hillclimb?.startedAt) || 0);
}

const later = (iso, ms) => (Number.isFinite(Date.parse(iso)) ? new Date(Date.parse(iso) + ms).toISOString() : iso);

/** The time spent paused does not count towards a time limit. Wake times stay: one that passed is due once. */
export function leavePauseOutOfLimits(lead, nowMs = Date.now()) {
  const pausedAt = Date.parse(lead.paused?.at);
  if (!Number.isFinite(pausedAt)) return;
  if (lead.hillclimb?.status === 'active') {
    lead.hillclimb.elapsedBeforePauseMs = computeHillclimbElapsedMs(lead.hillclimb, clockWhilePaused(lead, lead.hillclimb));
    lead.hillclimb.lastResumedAt = new Date(nowMs).toISOString();
  }
  for (const plan of [lead.scheduler, lead.ownerPlan]) {
    if (!plan) continue;
    // A schedule that was set during the pause has only been waiting since then.
    const since = Math.max(pausedAt, Date.parse(plan.createdAt) || 0);
    const waited = Math.max(0, nowMs - since);
    for (const limit of ['deadlineAt', 'minUntilAt']) if (plan[limit]) plan[limit] = later(plan[limit], waited);
  }
}
