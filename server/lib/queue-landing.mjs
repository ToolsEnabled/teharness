// Queued messages land in the running turn between two steps: after a tool call has finished and before the next
// model request. The order is kept, and several waiting messages land together. Nothing is interrupted for them, with
// one exception: a message that a person typed does not wait for the end of a long answer (see landingDueAt).
// The results of finished workers and Fleet contracts land in the same way, as information and not as anyone's request.
//
// A message is always in exactly one place. Landing takes it out of lead.queue, puts a row marked `landed` into
// lead.messages, and keeps the whole queue item in turn.landing until the model has answered once with the message
// in its input. If the turn ends before that (a stop, an error, a hub restart), the item goes back to the front of
// the queue and its row is removed.
//
// The store writes a lead's conversation file before the main state file, so a crash between the two can leave a row
// next to a queue item that is still waiting. reconcileLanding() settles that when the hub starts.
//
// A message for a command-line program is handed over to that program, and the program's own record of the conversation
// says what became of it (`proof` in the entry, see landing-record.mjs).
import { randomUUID } from 'node:crypto';
import { landingState } from './landing-record.mjs';
import { scrubSecrets } from './safety-guard.mjs';

// One step takes in at most this share of the room before the conversation is compacted. More fits when that room
// is mostly free: up to FREE_ROOM_SHARE of it may be in use after the messages landed.
const STEP_SHARE = 0.25;
const FREE_ROOM_SHARE = 0.75;
const DEFAULT_ROOM_CHARS = 209_712;
const HEADER_CHARS = 120;
const LANDING_MIN_STEPS_LEFT = 8;
const LANDING_MIN_MS_LEFT = 120_000;

export const MID_TURN_TIMES = Object.freeze({
  // A queued message typed by a person waits at most this long for the answer the model is writing. Then that one
  // request is stopped and sent again with the message in it.
  cutAfterMs: 120_000,
  // No answer of the same lead is stopped again for a queued message within this time.
  cutPauseMs: 300_000,
  // An answer that already writes its reply or a tool call, and writes it quickly, gets this long to finish it.
  writingMs: 180_000,
  // Quickly means at least 200 characters within this time.
  flowMs: 20_000,
  // A steer typed by a person waits this long for a running tool. Then the tool goes on in the background.
  toolGraceMs: 5_000,
  // A local server forgets what it has read of a conversation when it is stopped before its first output, so a message
  // waits for that output, but never longer than this.
  firstOutputMs: 120_000,
});

/**
 * True when a person typed the message: in a terminal window, in the browser, or on the command line by hand. `from` is
 * the label that messageSender() in the hub gives each message; agents, programs and scripts get other labels or none.
 */
export function isTypedByPerson(from) {
  return from === 'the terminal' || from === 'the browser window' || from === 'the command line';
}

const HOOK_CONTEXT_PREFIX = '[Workspace Hook Context]';
// What a queue item holds when somebody simply sent a message. Anything else with a value (a parked turn, a
// continuation, a delay, a steer, a sign-in, or a kind added later) waits for the turn to end.
const PLAIN_ITEM_KEYS = new Set(['id', 'text', 'at', 'opts', 'route', 'priorRoute', 'execMode', 'from', 'statusLine', 'resourceHeldSince']);
const PLAIN_OPTION_KEYS = new Set(['mode', 'model', 'effort', 'savedSpeedTier', 'speedTier', 'teEffort', 'parallelism',
  'touchedFiles', 'autoRoutedFrom', 'autoRouteReason', 'promptOverride']);
// What a queue item holds when a worker or a Fleet contract finished, also as part of a goal or a hillclimb.
const RESULT_ITEM_KEYS = new Set([...PLAIN_ITEM_KEYS, 'userId']);
const RESULT_OPTION_KEYS = new Set([...PLAIN_OPTION_KEYS, 'automationOrigin', 'workerResult', 'workerResults', 'workerResultIds',
  'fleetContractResult', 'fleetContractResults', 'fleetContractIds', 'reachRail', 'goalTurn', 'hillclimbRun']);

const onlyKnown = (record, known) => Object.entries(record || {}).every(([key, value]) => !value || known.has(key));

/** The words the model gets: the message as sent, with the notes a workspace hook put in front of it. */
export function queuedMessageText(item) {
  const text = String(item?.text ?? '');
  const override = item?.opts?.promptOverride;
  if (typeof override !== 'string') return text;
  // An edited message no longer matches the notes that were saved with it: the edited text wins.
  if (override.startsWith(HOOK_CONTEXT_PREFIX)) return override.endsWith(text) ? override : text;
  return item.steered ? override : text;
}

/** True for a message a person or another agent sent as ordinary text, and for a steer (`steered`) that is delivered again. */
export function isPlainQueuedMessage(item, { slashIsCommand = true } = {}) {
  if (typeof item?.text !== 'string' || !item.text.trim()) return false;
  if (item.steered) return true;
  if (slashIsCommand && item.text.trimStart().startsWith('/')) return false;
  if (item.opts?.promptOverride && !String(item.opts.promptOverride).startsWith(HOOK_CONTEXT_PREFIX)) return false;
  return onlyKnown(item, PLAIN_ITEM_KEYS) && onlyKnown(item.opts, PLAIN_OPTION_KEYS);
}

/** True for the result of a finished worker or Fleet contract that has not been part of a turn yet. */
export function isWorkResult(item) {
  return Boolean(item?.userId && item.text && (item.opts?.workerResult || item.opts?.fleetContractResult))
    && onlyKnown(item, RESULT_ITEM_KEYS) && onlyKnown(item.opts, RESULT_OPTION_KEYS);
}

/** True for work the hub queued by itself or for a set time. A sent message never waits behind it. */
export function isAutomaticQueueItem(item) {
  const opts = item?.opts || {};
  return !item?.steered && Boolean(item?.wait || item?.resumeFromMessageId || item?.attempt || item?.notBeforeMs
    || opts.messageRole === 'system' || opts.delayRun || opts.agentScheduleRun
    || opts.workerResult || opts.fleetContractResult || opts.automationOrigin);
}

/** How many characters may land at this step, so a small model's context is not filled by its messages. */
export function landingRoomChars({ compactAtChars = 0, usedChars = 0 } = {}) {
  const room = Number(compactAtChars) > 0 ? Number(compactAtChars) : DEFAULT_ROOM_CHARS;
  return Math.floor(Math.max(room * STEP_SHARE, room * FREE_ROOM_SHARE - (Number(usedChars) || 0)));
}

/** False when the turn is about to end: the messages of other agents then start the next turn right away. */
export function turnGoesOn({ stepsLeft = Infinity, msLeft = null, toolsAvailable = true } = {}) {
  return stepsLeft >= LANDING_MIN_STEPS_LEFT && toolsAvailable && (msLeft === null || msLeft >= LANDING_MIN_MS_LEFT);
}

/**
 * When waiting messages go in at the latest while the model writes one long answer: `cutAfterMs` after the first one
 * that a person typed, but `cutPauseMs` after the last stop, and an answer that is quickly writing its reply or a tool
 * call since `writingSince` first gets `writingMs` for it. Null when no person waits: then they go in after the step.
 */
export function landingDueAt(items, { lastCutAt = 0, writingSince = null, times = MID_TURN_TIMES } = {}) {
  const sent = items.filter((item) => isTypedByPerson(item.from)).map((item) => Date.parse(item.at)).filter(Number.isFinite);
  if (!sent.length) return null;
  return Math.max(Math.min(...sent) + times.cutAfterMs, lastCutAt ? lastCutAt + times.cutPauseMs : 0,
    writingSince ? writingSince + times.writingMs : 0);
}

/** What the queue line says about messages that go into the running turn. */
export function landingHint(dueAt = null, nowMs = Date.now()) {
  return dueAt === null ? 'after this step'
    : `after this step, within ${Math.max(1, Math.ceil((dueAt - nowMs) / 60_000))} min`;
}

/**
 * What lands at the next step: the sent messages, front to back, and then the results of finished work that still fit.
 * Other automatic items are passed. The first sent message that cannot land now (another mode or model, a command, too
 * long) stops the walk, so sent messages keep their order. Results come first in the list, so that the model reads what
 * people say last. `landed` has landed at this step already and takes room too.
 */
export function selectLandingItems(queue, { canLand = () => true, maxChars = Infinity, slashIsCommand = true, landed = [] } = {}) {
  const messages = [];
  const size = (item) => queuedMessageText(item).length + HEADER_CHARS;
  let chars = landed.reduce((sum, item) => sum + size(item), 0);
  const fits = (item) => {
    if (chars + size(item) > maxChars) return false;
    chars += size(item);
    return true;
  };
  for (const item of queue || []) {
    // A steer waiting here is about to replace the running turn.
    if (item?.forcedSteer) return [];
    if (isAutomaticQueueItem(item)) continue;
    if (!isPlainQueuedMessage(item, { slashIsCommand }) || !canLand(item) || !fits(item)) break;
    messages.push(item);
  }
  const results = (queue || []).filter((item) => isWorkResult(item) && canLand(item) && fits(item));
  return [...results, ...messages];
}

function waitedLabel(ms) {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return '';
  return minutes < 120 ? ` (${minutes} min ago)` : ` (${Math.floor(minutes / 60)} h ago)`;
}

/** One block for the model with the results of finished work. */
export function landedResultsText(items) {
  return ['[Results of background work arrived while you were working]\nThey come from workers or Fleet contracts, not from '
    + 'the user. Use them where they help with your task, then carry on.', ...items.map((item) => item.text)].join('\n\n');
}

/** One block for the model: who sent what and when, each message in its exact words. */
export function landedMessagesText(items, nowMs = Date.now()) {
  const one = items.length === 1;
  const head = `[${one ? '1 new message' : `${items.length} new messages`} arrived while you were working]\n`
    + `Act on ${one ? 'it' : 'them, in this order,'} in this turn, then carry on with your work unless told otherwise. `
    + 'Another agent names itself in its message.';
  const parts = items.map((item, index) => {
    const sentMs = Date.parse(item.at);
    const sent = Number.isFinite(sentMs)
      ? ` · sent ${new Date(sentMs).toISOString().slice(0, 16).replace('T', ' ')} UTC${waitedLabel(nowMs - sentMs)}` : '';
    return `--- Message ${index + 1} of ${items.length}${sent}${item.from ? ` · from ${item.from}` : ''} ---\n${queuedMessageText(item)}`;
  });
  return [head, ...parts].join('\n\n');
}

/** True when a reply already shows something, so messages that land now belong below that part of it. */
export function assistantHasVisibleOutput(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (typeof msg.text === 'string' && msg.text.trim().length > 0) return true;
  if (typeof msg.thinking === 'string' && msg.thinking.trim().length > 0) return true;
  if (Array.isArray(msg.toolEvents) && msg.toolEvents.length > 0) return true;
  if (Array.isArray(msg.approvalNotices) && msg.approvalNotices.length > 0) return true;
  if (msg.failover || msg.modelFailover || msg.timeLimit || msg.waitingForApproval) return true;
  return false;
}

// What describes the whole turn rather than one part of it moves on to the part that is still being written.
const CARRIED_FIELDS = ['steps', 'usage', 'timeLimit', 'delegatedWorkersStarted'];
const REPLY_IDENTITY_FIELDS = ['workerId', 'workspaceId', 'provider', 'providerLabel', 'customProviderId', 'model', 'modelId',
  'modelLabel', 'modelShort', 'routeBadge', 'effort'];

/**
 * Shows landed rows at the place where they landed: the reply so far ends above them and goes on below them.
 * Returns the reply to write to from now on and an undo for a failed save, or null when the reply is gone.
 */
export function placeLandedRows(lead, reply, rows, { now = new Date().toISOString(), statusLine = 'Working…' } = {}) {
  const messages = lead.messages || [];
  const at = messages.indexOf(reply);
  if (at < 0) return null;
  const undo = () => { lead.messages = messages; };
  if (!assistantHasVisibleOutput(reply)) {
    for (const row of rows) row.replyId = reply.id;
    lead.messages = [...messages.slice(0, at), ...rows, ...messages.slice(at)];
    return { reply, undo };
  }
  const before = { ...reply };
  const next = { id: `m_${randomUUID()}`, role: 'assistant', at: now, streaming: true };
  for (const key of REPLY_IDENTITY_FIELDS) if (reply[key] !== undefined) next[key] = reply[key];
  Object.assign(next, { steeredFromMessageId: reply.id, steeredByMessageId: rows[0].id, statusLine, steps: [],
    toolEvents: [], thinking: '', text: '' });
  for (const key of CARRIED_FIELDS) {
    if (reply[key] === undefined) continue;
    next[key] = reply[key];
    delete reply[key];
  }
  Object.assign(reply, { streaming: false, completedAt: now, turnStatus: 'steered', landedBelow: true, steeredBy: rows[0].id,
    statusLine: reply.text ? '' : 'Continued below', text: scrubSecrets(reply.text) });
  for (const row of rows) row.replyId = next.id;
  lead.messages = [...messages, ...rows, next];
  return {
    reply: next,
    undo() {
      undo();
      for (const key of Object.keys(reply)) delete reply[key];
      Object.assign(reply, before);
    },
  };
}

// Takes landed rows out of the conversation again. With rejoin, a reply part that was started below them and never
// got any output is folded back into the part above (only safe while no run is writing to it).
function removeLandedRows(lead, ids, { rejoin = false, turn = null } = {}) {
  const messages = lead.messages || [];
  const gone = new Set(messages.filter((m) => ids.has(m?.id)));
  const next = messages.find((m) => !gone.has(m) && ids.has(m?.steeredByMessageId));
  const above = next && messages.find((m) => !gone.has(m) && m?.id === next.steeredFromMessageId);
  if (above) delete above.steeredBy;
  if (next) delete next.steeredByMessageId;
  if (above && rejoin && !next.text && !next.thinking && !next.toolEvents?.length) {
    for (const key of CARRIED_FIELDS) if (next[key] !== undefined) above[key] = next[key];
    Object.assign(above, { streaming: next.streaming, statusLine: next.statusLine });
    for (const key of ['turnStatus', 'landedBelow', 'completedAt']) delete above[key];
    gone.add(next);
    if (turn?.assistantId === next.id) turn.assistantId = above.id;
  }
  // How many rows a program's saved conversation holds is counted from the first one.
  for (const session of new Set([lead.cliSession, turn?.session])) {
    const held = session?.lastMessageCount;
    if (Number.isInteger(held)) session.lastMessageCount = held - messages.slice(0, held).filter((m) => gone.has(m)).length;
  }
  lead.messages = messages.filter((m) => !gone.has(m));
}

// A command that came in as a steer makes the running turn the first turn of its goal, loop, schedule or plan. The
// result of a step that a goal or hillclimb sent to another workstation makes it the next turn, unless it already is one.
const STEERED_RUN_OPTIONS = ['goalTurn', 'loopRun', 'schedulerRun', 'hillclimbRun', 'ownerPlanRun'];

/** The model has read these messages: from now on they live in the conversation only. Returns their entries. */
export function acceptLanding(turn, isRead) {
  const read = (Array.isArray(turn?.landing) ? turn.landing : []).filter(isRead);
  if (!read.length) return read;
  for (const { steer, item } of read) {
    for (const key of STEERED_RUN_OPTIONS) if (item.opts?.[key] && (steer || !turn.opts[key])) turn.opts[key] = item.opts[key];
    if (item.opts?.reachRail) turn.opts.reachRail = Math.max(turn.opts.reachRail || 0, item.opts.reachRail);
  }
  const unread = turn.landing.filter((entry) => !read.includes(entry));
  if (unread.length) turn.landing = unread;
  else delete turn.landing;
  return read;
}

// Puts landed messages back at the front of the queue, in their order and behind a waiting steer. Results of finished work
// go behind the sent messages. Returns how many went back.
function putBack(lead, turn, landing, rejoin = false) {
  if (!landing.length) return 0;
  const queue = lead.queue || [];
  const waiting = new Set(queue.map((item) => item?.id));
  const back = landing.map((entry) => entry?.item).filter((item) => item?.id && !waiting.has(item.id));
  removeLandedRows(lead, new Set(landing.map((entry) => entry?.messageId)), { rejoin, turn });
  let front = 0;
  while (front < queue.length && queue[front]?.forcedSteer) front += 1;
  let sent = front;
  while (sent < queue.length && !isAutomaticQueueItem(queue[sent])) sent += 1;
  lead.queue = [...queue.slice(0, front), ...back.filter((item) => !isWorkResult(item)), ...queue.slice(front, sent),
    ...back.filter(isWorkResult), ...queue.slice(sent)];
  return back.length;
}

function keepUnread(turn, entries) {
  if (entries.length) turn.landing = entries;
  else if (turn) delete turn.landing;
}

/** The program did not take these messages: they wait in the queue again. Returns how many went back. */
export function takeBackRefusedLanding(lead, turn, refused) {
  const landing = turn.landing || [];
  keepUnread(turn, landing.filter((entry) => !refused.includes(entry)));
  return putBack(lead, turn, landing.filter((entry) => refused.includes(entry)));
}

/**
 * The turn is over without an answer to these steers: together they start the next one, before anything else and hidden
 * from the queue list. The new row gets the id of the first one.
 */
export function startNextTurnWithSteers(lead, turn, steers) {
  keepUnread(turn, turn.landing.filter((entry) => !steers.includes(entry)));
  removeLandedRows(lead, new Set(steers.map((entry) => entry.messageId)), { turn });
  const items = steers.map((entry) => entry.item);
  const opts = Object.assign({}, ...items.map((item) => item.opts), { forcedSteer: true });
  if (opts.promptOverride) opts.promptOverride = items.map(queuedMessageText).join('\n\n');
  lead.queue = [{ ...items[0], text: items.map((item) => item.text).join('\n\n'), opts, forcedSteer: true }, ...(lead.queue || [])];
}

/**
 * Puts messages that landed but were not read yet back into the queue. Call it before the turn record is dropped, or
 * turned into a queue item that then goes in front of them.
 * With keepSteers (the turn was stopped on purpose) a steer stays in the conversation and starts nothing by itself.
 * `given` is about messages that a program has in its saved conversation without having answered them: they go 'back'
 * too, count as 'read' because that conversation goes on with them, or 'wait' for the answer in this same turn.
 */
export function takeBackUnreadLanding(lead, { turn = lead?.inflight, rejoin = false, keepSteers = false, given = 'back' } = {}) {
  const states = new Map((Array.isArray(turn?.landing) ? turn.landing : []).map((entry) => [entry, landingState(entry?.proof)]));
  const isGiven = (entry) => states.get(entry) === 'given';
  acceptLanding(turn, (entry) => states.get(entry) === 'answered' || (given === 'read' && isGiven(entry)));
  const entries = turn?.landing || [];
  const waits = given === 'wait' ? entries.filter(isGiven) : [];
  keepUnread(turn, waits);
  return putBack(lead, turn, entries.filter((entry) => !waits.includes(entry) && !(keepSteers && entry?.steer)), rejoin);
}

/**
 * After a restart: every message ends up either in the queue or, once the model has read it, in the conversation.
 *   - Row saved, but the queue still holds the message: the landing was never finished. The row goes.
 *   - The row of a steer saved, but not its copy in turn.landing: the steer was never accepted, so its sender tries
 *     again. The row goes.
 *   - Landing saved, no answer yet: the message goes back to the queue. What a program has in its saved conversation
 *     without an answer stays in turn.landing until it is known whether the turn goes on.
 */
export function reconcileLanding(lead) {
  const waiting = new Set((lead?.queue || []).map((item) => item?.id));
  const kept = new Set((lead?.inflight?.landing || []).map((entry) => entry?.messageId));
  const unfinished = (lead?.messages || []).filter((m) => (m?.landed && waiting.has(m.queueId))
    || (m?.queueId && m.steering === 'unconfirmed' && !kept.has(m.id))).map((m) => m.id);
  if (unfinished.length) removeLandedRows(lead, new Set(unfinished), { rejoin: true, turn: lead.inflight });
  return unfinished.length + takeBackUnreadLanding(lead, { rejoin: true, given: 'wait' });
}
