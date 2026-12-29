import { randomUUID } from 'node:crypto';
import {
  buildConversationHandoff,
  DELIVERY_HANDOFF_OPTS,
  findUncommittedSessionStartIndex,
  STATE_HANDOFF_OPTS,
} from './conversation-handoff.mjs';
import { reconcileLanding, takeBackUnreadLanding } from './queue-landing.mjs';
import { scrubSecrets } from './safety-guard.mjs';

export const RESTART_NOTE = 'The hub restarted during this turn (not completed).';
export const RESTART_STATUS = 'interrupted-by-restart';
export const CONTINUE_NOTE = 'The hub restarted. Continue where you stopped. Check the current state of the folder first, since some steps may already be done. Verify existing results before repeating any action.';
export const MAX_RAPID_RECOVERY_ATTEMPTS = 3;
export const MAX_TOTAL_RECOVERY_ATTEMPTS = 6;
export const BASE_RESTART_BACKOFF_MS = 15_000;
export const MAX_RESTART_BACKOFF_MS = 300_000;
export const MAX_RETAINED_RESTART_WORKERS = 3;
export const HEALTHY_RUN_RESET_MS = 30_000;

export function effectiveRecoveryAttempt(attempt, startedAt, nowMs = Date.now(), { hasProgress = true } = {}) {
  const raw = Number(attempt) || 0;
  if (raw <= 0) return 0;
  if (hasProgress === false) return raw;
  const startedMs = typeof startedAt === 'number' ? startedAt : Date.parse(startedAt);
  if (Number.isFinite(startedMs) && (nowMs - startedMs) >= HEALTHY_RUN_RESET_MS) return 0;
  return raw;
}

// Bounded exponential backoff for rapid unplanned crash loops. Planned restarts and healthy turns that
// ran at least HEALTHY_RUN_RESET_MS with progress always resume immediately (0 ms). Rapid unplanned
// crashes past MAX_RAPID_RECOVERY_ATTEMPTS back off instead of permanently stopping the agent.
export function restartBackoffMs(effectiveAttempt, totalAttempts = 0, {
  notCounted = false,
  pause = null,
  baseMs = BASE_RESTART_BACKOFF_MS,
  maxMs = MAX_RESTART_BACKOFF_MS,
} = {}) {
  if (pause || notCounted) return 0;
  const rapid = Math.max(0, Number(effectiveAttempt) || 0);
  if (rapid < MAX_RAPID_RECOVERY_ATTEMPTS) return 0;
  const base = Number.isFinite(Number(baseMs)) && Number(baseMs) >= 0 ? Number(baseMs) : BASE_RESTART_BACKOFF_MS;
  const cap = Number.isFinite(Number(maxMs)) && Number(maxMs) >= base ? Number(maxMs) : Math.max(base, MAX_RESTART_BACKOFF_MS);
  if (base === 0) return 0;
  const exp = Math.min(10, rapid - MAX_RAPID_RECOVERY_ATTEMPTS);
  return Math.min(cap, Math.round(base * (2 ** exp)));
}

// `planned` means the hub was closed in an orderly way (a release swap, Doctor restart, or service reload),
// not lost in a crash. An orderly restart was not caused by any turn crashing the hub, so it never counts
// against recovery attempts or triggers backoff—even while a lead is still prefilling before first output.
const keptWorking = (planned) => Boolean(planned);

/** Records what a restart did to one lead. The lead's own chat says it to the person, and the board says it once for all. */
export function noteRestart(state, lead, type, text, fields = {}) {
  state.restartEvents ??= [];
  state.restartEvents.push({ restartEventId: randomUUID(), at: new Date().toISOString(), type, leadId: lead.id, detail: text, ...fields });
}

export function finalizeAssistantToolEvents(msg, ok = true) {
  if (!msg || !Array.isArray(msg.toolEvents)) return;
  const now = Date.now();
  const finalStatus = ok ? 'done' : 'error';
  for (const te of msg.toolEvents) {
    if (te && te.status === 'running') {
      te.status = finalStatus;
      te.durationMs = Math.max(0, now - (Number(te.startedAt) || now));
    }
  }
}

const TRAILING_COMPUTER_CARD_RE = /(?:\r?\n)?(\[TEHarness computer: [a-f0-9]{32}\])[ \t]*$/;

export function interruptMessage(message, note) {
  message.streaming = false;
  if (message.waitingForApproval) message.waitingForApproval = false;
  message.statusLine = '';
  message.turnStatus = RESTART_STATUS;
  finalizeAssistantToolEvents(message, false);
  const rawText = scrubSecrets(message.text);
  const cardTail = TRAILING_COMPUTER_CARD_RE.exec(rawText);
  if (!note) {
    message.text = rawText;
  } else if (cardTail) {
    const body = rawText.slice(0, cardTail.index).trimEnd();
    message.text = body ? `${body}\n\n${note}\n${cardTail[1]}` : `${note}\n${cardTail[1]}`;
  } else {
    message.text = rawText ? `${rawText}\n\n${note}` : note;
  }
  for (const step of message.steps || []) {
    if (step.status === 'running' || step.status === 'pending') {
      step.status = 'stopped';
      step.detail = 'interrupted by restart';
    }
  }
}

export function interruptWorker(worker, pause = null) {
  worker.status = 'interrupted';
  if (worker.waitingForApproval) {
    worker.waitingForApproval = false;
    worker.statusLine = '';
  }
  worker.interruptionReason = RESTART_STATUS;
  if (pause) {
    worker.statusLine = 'Paused with its lead';
    worker.error = null;
    worker.logs = [...(worker.logs || []), '[pause] Paused with its lead.'];
    return;
  }
  worker.error = RESTART_NOTE;
  worker.checks ??= [];
  worker.checks.push({ name: RESTART_STATUS, pass: false });
  worker.logs ??= [];
  worker.logs.push(`[restart] ${RESTART_NOTE}`);
}

// `pause` is set when the person stopped the work with /pause and made it go on with /unpause.
export function recoveryPrompt(prompt, pause = null) {
  if (!pause) return `${CONTINUE_NOTE}\n\nOriginal request:\n${prompt}`;
  const stopped = pause.stoppedTools?.length
    ? ` These were running and were stopped without a result; run them again if you still need them:\n${pause.stoppedTools.map((tool) => `- ${tool}`).join('\n')}\n`
    : '';
  return `The user paused you and has now told you to go on.${stopped} Continue where you stopped. Check the current state of the folder first, since time has passed and some steps may already be done. Verify existing results before repeating any action.\n\nOriginal request:\n${prompt}`;
}

export function trimWorkerHistory(lead) {
  if (!Array.isArray(lead.workers) || lead.workers.length <= 8) return;
  const queuedResumeWorkerIds = new Set();
  if (Array.isArray(lead.queue) && lead.queue.length > 0 && Array.isArray(lead.messages)) {
    const resumeMsgIds = new Set(lead.queue.map((item) => item?.resumeFromMessageId).filter(Boolean));
    for (const msg of lead.messages) {
      if (msg?.id && msg.workerId && resumeMsgIds.has(msg.id)) queuedResumeWorkerIds.add(msg.workerId);
    }
  }
  const byId = new Map();
  for (const worker of lead.workers) {
    if (worker?.id) byId.set(worker.id, worker);
  }
  // Keep earlier Connect turn rows that still hold the remote contractId for an active or queued
  // recovery turn that has not finished reattaching yet.
  const protectedConnectChainIds = new Set();
  for (const worker of lead.workers) {
    if (!worker?.id || (worker.placement !== 'connect' && !worker.connectRecoveryOf)) continue;
    const activeOrQueued = worker.status === 'running'
      || lead.inflight?.workerId === worker.id
      || queuedResumeWorkerIds.has(worker.id);
    if (!activeOrQueued) continue;
    protectedConnectChainIds.add(worker.id);
    if (typeof worker.contractId === 'string' && worker.contractId) continue;
    let cur = worker;
    for (let hops = 0; cur?.connectRecoveryOf && hops < 8; hops += 1) {
      protectedConnectChainIds.add(cur.connectRecoveryOf);
      const next = byId.get(cur.connectRecoveryOf);
      if (!next) break;
      if (typeof next.contractId === 'string' && next.contractId) break;
      cur = next;
    }
  }
  let retainedRestartWorkers = 0;
  lead.workers = lead.workers.filter((worker, index) => {
    const isRestart = worker?.interruptionReason === RESTART_STATUS;
    const mustKeep = index < 8
      || (worker.id && protectedConnectChainIds.has(worker.id))
      || ['running', 'waiting-for-reset', 'connection-lost', 'resource-paused'].includes(worker.status)
      || (worker.status === 'waiting-for-resources' && Boolean(worker.restartDispatch?.pending))
      || worker.pendingRemoteStops?.some((stop) => !stop.stoppedAt)
      || worker.restartDispatch?.pending
      || worker.connectReattach?.pending
      || (worker.remoteRecovery && !worker.remoteRecovery.stoppedAt)
      || worker.retainFullWorkerResult;
    if (mustKeep) {
      if (isRestart) retainedRestartWorkers += 1;
      return true;
    }
    if (isRestart && retainedRestartWorkers < MAX_RETAINED_RESTART_WORKERS) {
      retainedRestartWorkers += 1;
      return true;
    }
    return false;
  });
}

// Old state has no explicit turn receipt. Only pair a streaming final message with
// its immediately preceding user turn, and only when a saved conversation exists.
function legacyTurn(lead, execMode) {
  const message = lead.messages?.at(-1);
  const user = lead.messages?.at(-2);
  if (!lead.cliSession?.threadId) return null;
  const paired = message?.streaming && message.role === 'assistant' && user?.role === 'user'
    && typeof user.text === 'string' && user.text.trim();
  return {
    prompt: paired ? user.text : 'Continue the unanswered request in the saved conversation.',
    userId: paired ? user.id : null,
    assistantId: message?.streaming ? message.id : null,
    attempt: 0,
    execMode,
    opts: { mode: (paired && user.mode) || lead.mode, model: message?.modelId },
  };
}

function disposition(state, attempt, eligible, orphanUnconfirmed, approvalExpired, totalAttempts = 0, { notCounted = false, backoffMs = 0 } = {}) {
  if (approvalExpired) return 'The outstanding approval expired. This turn was not retried.';
  if (!state.resumeOnRestart) return 'Automatic restart recovery is off.';
  if (orphanUnconfirmed) return 'The old process could not be confirmed stopped. Automatic recovery was skipped.';
  if (!eligible) return 'No safely replayable request was retained.';
  if (!notCounted && backoffMs > 0) {
    const sec = Math.max(1, Math.round(backoffMs / 1000));
    return `Queued to continue after a ${sec}s cooldown.`;
  }
  return 'Queued to continue once.';
}

function messageHasProgress(msg) {
  if (!msg) return false;
  if (typeof msg.text === 'string' && msg.text.trim().length > 0) return true;
  if (Array.isArray(msg.toolEvents) && msg.toolEvents.some((te) => te && te.status === 'done')) return true;
  return false;
}

function isPureEmptyRestartNotice(msg) {
  if (!msg || msg.role !== 'assistant' || msg.streaming) return false;
  if (msg.turnStatus !== RESTART_STATUS) return false;
  if (Array.isArray(msg.toolEvents) && msg.toolEvents.length > 0) return false;
  const text = typeof msg.text === 'string' ? msg.text.trim() : '';
  return text.startsWith(RESTART_NOTE) && !text.includes('Automatic retry has ended');
}

function expireRestartApprovals(state, lead, owner) {
  const pending = (owner.approvals || []).filter((card) => card.status === 'pending');
  for (const card of pending) {
    Object.assign(card, { status: 'expired', reason: 'hub-restarted', resolvedAt: new Date().toISOString() });
    noteRestart(state, lead, 'approval_expired', `${lead.name}: outstanding tool approval expired when the hub restarted.`,
      { approvalId: card.id, workerId: card.workerId, turnId: card.turnId, status: 'expired', reason: 'hub-restarted' });
  }
  if (pending.length) {
    owner.waitingForApproval = false;
    if (owner !== lead) owner.statusLine = '';
  }
  return pending.length > 0;
}

// With `pause` ({ stoppedTools }) the same is done for a lead that the person pauses: its work is held in the same way,
// but nothing counts as a failed try, nothing is given up, and a job on another computer starts anew instead of being
// followed (it is cancelled there). The reply gets no note: the model would read it as its own words later.
export function reconcileRestart(state, savedExecMode, unresolvedRuns = new Set(), {
  pause = null,
  planned = false,
  backoffBaseMs = BASE_RESTART_BACKOFF_MS,
  backoffMaxMs = MAX_RESTART_BACKOFF_MS,
} = {}) {
  for (const lead of state.leads) {
    // Messages that landed in the cut turn without being read go back to the queue first.
    reconcileLanding(lead);
    // Fold provisional recovery state into the same queue used by message intake.
    if (Array.isArray(lead.pendingTurns)) {
      const existing = lead.queue || [];
      const ids = new Set(existing.map((item) => item.id));
      const legacy = lead.pendingTurns.filter((item) => !ids.has(item.id)).map(({ prompt, ...item }) => ({
        ...item, text: prompt, at: item.at || item.startedAt || new Date().toISOString(), id: item.id || `q_${randomUUID()}`,
      }));
      lead.queue = [...legacy, ...existing];
    }
    delete lead.pendingTurns;
    if (Array.isArray(lead.parkedTurns)) {
      const waiting = lead.parkedTurns.flatMap((wait) => {
        const user = lead.messages?.find(({ id }) => id === wait.userId);
        if (!user || lead.queue?.some((item) => item.wait?.replyId === wait.replyId)) return [];
        return [{
          id: user.queueId || `q_${randomUUID()}`, text: user.text, at: wait.parkedAt || user.at,
          userId: user.id, wait, execMode: 'live-cli',
          opts: { mode: wait.mode, model: wait.modelId, effort: wait.effort, savedSpeedTier: wait.speedTier,
            touchedFiles: wait.touchedFiles },
          route: { provider: wait.provider, computerId: wait.computerId, workspace: wait.workspace, workspaceId: wait.workspaceId ?? lead.workspaceId,
            accountId: lead.accountId ?? null, customProviderId: lead.customProviderId ?? null },
        }];
      });
      lead.queue = [...waiting, ...(lead.queue || [])];
    }
    delete lead.parkedTurns;
    const streaming = (lead.messages || []).filter((m) => m.role === 'assistant' && m.streaming);
    const turn = lead.inflight || legacyTurn(lead, savedExecMode);
    const approvalExpired = !pause && expireRestartApprovals(state, lead, lead);
    if (lead.status === 'working' || streaming.length || lead.inflight) {
      const nowMs = Date.now();
      const interrupted = streaming.find((m) => m.id === turn?.assistantId)
        || lead.messages?.find((m) => m.id === turn?.assistantId) || streaming.at(-1);
      const inflightWorker = turn?.workerId
        ? (lead.workers || []).find((w) => w && w.id === turn.workerId) || null
        : null;
      const hasLiveConnectContract = Boolean(
        inflightWorker?.placement === 'connect'
        && inflightWorker?.connectRoute?.kind === 'lead'
        && typeof inflightWorker?.contractId === 'string'
        && inflightWorker.contractId
      );
      const gracefulConnectDetach = !pause && Boolean(hasLiveConnectContract && inflightWorker.connectDetachedAt);
      const hasProgress = messageHasProgress(interrupted) || hasLiveConnectContract;
      const totalAttempts = Number(turn?.totalAttempts ?? turn?.attempt ?? 0) || 0;
      const effectiveAttempt = effectiveRecoveryAttempt(turn?.attempt, turn?.startedAt || turn?.at, nowMs, { hasProgress });
      const notCounted = gracefulConnectDetach || (!pause && keptWorking(planned));
      const orphanUnconfirmed = unresolvedRuns.has(turn?.id)
        || (turn?.watchdog?.pending === true && turn.watchdog.remoteStopped === false);
      const watchdogDispatched = turn?.watchdog?.pending === false;
      // A remote lead's saved lease: the old remote CLI may still be running after the local SSH client died.
      // The recovered turn stays queued, and the hub holds it until that run is confirmed stopped (drainLeadQueue).
      const lease = lead.inflight?.remoteLease;
      if (!pause && lease?.computerId && !lease.stoppedAt) {
        const { computerId, sshTarget, identity = null, leaseMs, at } = lease;
        lead.pendingRemoteStops = [...(lead.pendingRemoteStops || []), {
          computerId, sshTarget, identity, leaseMs, at, lostAt: new Date().toISOString(), turnId: turn?.id || null,
          lastStop: 'hub-restarted',
        }];
      }
      const replayable = !watchdogDispatched && typeof turn?.prompt === 'string' && Boolean(turn.prompt.trim())
        && turn.execMode === state.execMode && (pause || !turn.externalApi) && !orphanUnconfirmed && !approvalExpired;
      const turnStartMs = Date.parse(turn?.startedAt || turn?.at || '');
      const supersededByQueuedSteer = Array.isArray(lead.queue) && lead.queue.some((q) => {
        if (!q?.forcedSteer) return false;
        const steerMs = Date.parse(q.at || '');
        // Only a steer known to be newer than the interrupted turn supersedes it; without both times the
        // interrupted turn is recovered in place (an older saved state carries no times).
        return Number.isFinite(turnStartMs) && Number.isFinite(steerMs) && steerMs >= turnStartMs;
      });
      const retry = !supersededByQueuedSteer && Boolean(state.resumeOnRestart && replayable);
      const backoffMs = retry
        ? restartBackoffMs(effectiveAttempt, totalAttempts, { notCounted, pause, baseMs: backoffBaseMs, maxMs: backoffMaxMs })
        : 0;
      const note = supersededByQueuedSteer
        ? 'Superseded by newer steer.'
        : (watchdogDispatched
          ? 'The watchdog continuation had already been claimed. It was not repeated after restart.'
          : disposition(state, effectiveAttempt, replayable, orphanUnconfirmed, approvalExpired, totalAttempts, { notCounted, backoffMs }));
      // A message in the saved conversation is answered when that goes on, with this turn or with a newer steer.
      takeBackUnreadLanding(lead, { turn, given: retry || supersededByQueuedSteer ? 'read' : 'back' });
      if (interrupted && !streaming.includes(interrupted)) streaming.push(interrupted);
      if (!interrupted) {
        lead.messages ??= [];
        const notice = { id: `m_${randomUUID()}`, role: 'assistant', at: new Date().toISOString() };
        lead.messages.push(notice);
        streaming.push(notice);
      }
      const primary = interrupted || streaming.at(-1);
      // Collapse consecutive identical empty restart-notice bubbles so repeated restarts never spam empty turns.
      let collapsedCount = 1;
      if (!hasProgress && !(Array.isArray(primary?.toolEvents) && primary.toolEvents.length) && Array.isArray(lead.messages)) {
        const primaryIdx = lead.messages.indexOf(primary);
        if (primaryIdx > 0 && isPureEmptyRestartNotice(lead.messages[primaryIdx - 1])) {
          const prevNotice = lead.messages[primaryIdx - 1];
          collapsedCount = (Number(prevNotice.restartCollapseCount) || 1) + 1;
          lead.messages.splice(primaryIdx - 1, 1);
        }
      }
      for (const message of streaming) {
        const isPrimary = message === primary;
        const suffix = pause && !supersededByQueuedSteer ? '' : isPrimary
          ? `${RESTART_NOTE} ${note}${collapsedCount > 1 ? ` (×${collapsedCount})` : ''}`
          : RESTART_NOTE;
        interruptMessage(message, suffix);
        if (isPrimary && collapsedCount > 1) message.restartCollapseCount = collapsedCount;
      }
      if (supersededByQueuedSteer) {
        const allMsgs = Array.isArray(lead.messages) ? lead.messages : [];
        const uIdx = turn?.userId ? allMsgs.findIndex((m) => m && m.id === turn.userId) : -1;
        const turnCommittedToSession = Boolean(
          lead.cliSession?.threadId
          && turn?.session?.threadId
          && turn.session.threadId === lead.cliSession.threadId
          && (
            turn.session.committed === true
            || (Number.isInteger(lead.cliSession.lastMessageCount) && uIdx >= 0 && lead.cliSession.lastMessageCount > uIdx)
          )
        );
        const needFullHandoff = !lead.cliSession?.threadId
          || Boolean(lead.pendingHandoffFrom || turn?.consumedHandoffFrom);
        const fromLabel = lead.pendingHandoffFrom || turn?.consumedHandoffFrom || lead.provider || 'previous session';
        const extraTurns = [
          ...(Array.isArray(lead.pendingHandoffMissingTurns) ? lead.pendingHandoffMissingTurns : []),
          ...(Array.isArray(turn?.consumedHandoffMissingTurns) ? turn.consumedHandoffMissingTurns : []),
          ...(typeof turn?.prompt === 'string' && turn.prompt.trim() ? [{
            userId: turn.userId,
            text: turn.prompt,
            opts: turn.opts,
          }] : []),
        ];
        if (needFullHandoff) {
          const msgs = [...allMsgs];
          for (const sup of extraTurns) {
            if (typeof sup?.text === 'string' && sup.text.trim()
                && !msgs.some((m) => m && ((sup.userId && m.id === sup.userId) || (m.role !== 'assistant' && m.text === sup.text)))) {
              msgs.push({
                role: sup.opts?.workerResult ? 'system' : 'user',
                ...(sup.opts?.workerResult ? { kind: 'worker-result' } : {}),
                text: sup.text,
              });
            }
          }
          const handoff = buildConversationHandoff({ ...lead, messages: msgs }, fromLabel, STATE_HANDOFF_OPTS);
          if (handoff) {
            lead.pendingHandoffContext = handoff;
            lead.pendingHandoffFrom = fromLabel;
            delete lead.pendingHandoffMissingTurns;
          }
        } else if (!turnCommittedToSession) {
          const pIdx = primary ? allMsgs.indexOf(primary) : -1;
          const rawStartIdx = uIdx >= 0 ? uIdx : (pIdx > 0 && allMsgs[pIdx - 1]?.role !== 'assistant' ? pIdx - 1 : pIdx);
          const startIdx = findUncommittedSessionStartIndex(allMsgs, lead.cliSession, rawStartIdx);
          const activeTid = lead.cliSession?.threadId || null;
          const deltaMsgs = (startIdx >= 0 ? allMsgs.slice(startIdx) : [...allMsgs])
            .filter((m) => !activeTid || !m?.committedThreadId || m.committedThreadId !== activeTid);
          const unstagedMissing = [];
          for (const sup of extraTurns) {
            if (typeof sup?.text === 'string' && sup.text.trim()
                && !deltaMsgs.some((m) => m && ((sup.userId && m.id === sup.userId) || (m.role !== 'assistant' && m.text === sup.text)))) {
              deltaMsgs.unshift({
                role: sup.opts?.workerResult ? 'system' : 'user',
                ...(sup.opts?.workerResult ? { kind: 'worker-result' } : {}),
                text: sup.text,
              });
              unstagedMissing.push(sup);
            }
          }
          const rawPriorDelta = typeof lead.pendingHandoffContext === 'string' && lead.pendingHandoffContext.trim()
            ? lead.pendingHandoffContext.trim()
            : (typeof turn?.consumedHandoffContext === 'string' && turn.consumedHandoffContext.trim()
              ? turn.consumedHandoffContext.trim()
              : null);
          const customPriorPrefix = rawPriorDelta
            ? (rawPriorDelta.replace(/(?:^|\n\n)\[Context handoff from [\s\S]*$/, '').trim() || null)
            : null;
          const handoff = buildConversationHandoff({ ...lead, messages: deltaMsgs }, fromLabel, DELIVERY_HANDOFF_OPTS);
          const combinedHandoff = [customPriorPrefix, handoff].filter(Boolean).join('\n\n') || null;
          if (combinedHandoff) {
            lead.pendingHandoffContext = combinedHandoff;
            delete lead.pendingHandoffFrom;
            if (unstagedMissing.length) lead.pendingHandoffMissingTurns = unstagedMissing;
            else delete lead.pendingHandoffMissingTurns;
          }
        }
      } else if (!retry && (turn?.consumedHandoffContext || turn?.consumedHandoffFrom) && !lead.pendingHandoffContext && !lead.pendingHandoffFrom) {
        if (turn.consumedHandoffFrom || !lead.cliSession?.threadId) {
          const fromLabel = turn.consumedHandoffFrom || lead.provider || 'previous session';
          const msgs = Array.isArray(lead.messages) ? [...lead.messages] : [];
          if (Array.isArray(turn.consumedHandoffMissingTurns) && turn.consumedHandoffMissingTurns.length) {
            const insertIdx = turn.userId ? msgs.findIndex((m) => m && m.id === turn.userId) : -1;
            let at = insertIdx >= 0 ? insertIdx : msgs.length;
            for (const sup of turn.consumedHandoffMissingTurns) {
              const uid = sup?.userId || sup?.wait?.userId || null;
              if (typeof sup?.text === 'string' && sup.text.trim()
                  && !msgs.some((m) => m && ((uid && m.id === uid) || (m.role !== 'assistant' && m.text === sup.text)))) {
                msgs.splice(at, 0, {
                  role: sup.opts?.workerResult ? 'system' : 'user',
                  ...(sup.opts?.workerResult ? { kind: 'worker-result' } : {}),
                  text: sup.text,
                });
                at += 1;
              }
            }
          }
          lead.pendingHandoffContext = buildConversationHandoff({ ...lead, messages: msgs }, fromLabel, STATE_HANDOFF_OPTS) || turn.consumedHandoffContext;
          lead.pendingHandoffFrom = fromLabel;
          delete lead.pendingHandoffMissingTurns;
        } else {
          lead.pendingHandoffContext = turn.consumedHandoffContext;
          if (Array.isArray(turn.consumedHandoffMissingTurns) && turn.consumedHandoffMissingTurns.length) {
            lead.pendingHandoffMissingTurns = turn.consumedHandoffMissingTurns;
          }
        }
      }
      if (retry) {
        const { prompt, remoteLease, ...receipt } = turn;
        lead.queue ??= [];
        const nextAttempt = gracefulConnectDetach
          ? effectiveAttempt
          : (notCounted ? Math.max(1, effectiveAttempt) : (effectiveAttempt + 1));
        const recoveredItem = {
          ...receipt, id: receipt.id || `q_${randomUUID()}`, text: prompt, at: receipt.at || new Date().toISOString(),
          attempt: nextAttempt,
          totalAttempts: notCounted ? totalAttempts : (totalAttempts + 1),
          resumeFromMessageId: primary.id,
        };
        delete recoveredItem.pause;
        delete recoveredItem.notBeforeMs;
        delete recoveredItem.restartBackoffMs;
        if (backoffMs > 0) {
          const sec = Math.max(1, Math.round(backoffMs / 1000));
          recoveredItem.notBeforeMs = nowMs + backoffMs;
          recoveredItem.restartBackoffMs = backoffMs;
          recoveredItem.statusLine = `Waiting ${sec}s before continuing after repeated hub restarts`;
        }
        if (pause) {
          Object.assign(recoveredItem, { attempt: Math.max(1, Number(turn.attempt) || 0), totalAttempts,
            pause: { stoppedTools: pause.stoppedTools } });
        }
        // Keep explicit forcedSteer messages ahead of recovered interrupted turns so user steering is never inverted.
        let insertAt = 0;
        while (insertAt < lead.queue.length && lead.queue[insertAt]?.forcedSteer) insertAt += 1;
        lead.queue.splice(insertAt, 0, recoveredItem);
        delete lead.stoppedByRestart;
      }
      // Work that ended here is not "ready": the lead list says so until its next turn starts.
      if (!pause && !retry && turn && !supersededByQueuedSteer && !watchdogDispatched) {
        lead.stoppedByRestart = { at: new Date().toISOString(), note };
      }
      lead.status = 'ready';
      delete lead.inflight;
      noteRestart(state, lead, 'turn_lost_on_restart', `${lead.name}: ${RESTART_NOTE} ${note}`, {
        messageId: primary.id,
        attempt: effectiveAttempt,
        totalAttempts,
        willResume: retry,
        ...(backoffMs > 0 ? { backoffMs } : {}),
      });
    }

    for (const worker of lead.workers || []) {
      // A worker that cannot be started again is not held; the caller stops it for good.
      if (pause && !(worker.status === 'running' && (worker.id === turn?.workerId
        || (worker.restartDispatch?.body && worker.restartDispatch.execMode === state.execMode)))) continue;
      if (worker.status !== 'running' && worker.recoveryTerminal) delete worker.recoveryTerminal;
      if (worker.resourceWait) delete worker.resourceWait;
      const workerApprovalExpired = !pause && expireRestartApprovals(state, lead, worker);
      if (workerApprovalExpired && worker.restartDispatch) worker.restartDispatch.pending = false;
      if (worker.status === 'waiting-for-sign-in') {
        worker.status = 'stopped';
        worker.statusLine = '';
        worker.error = 'Sign-in wait ended on hub restart.';
        worker.logs ??= [];
        worker.logs.push('[restart] Sign-in wait ended on hub restart.');
        continue;
      }
      if (worker.status === 'waiting-for-resources') {
        const resumableWait = Boolean(worker.restartDispatch?.pending && worker.restartDispatch.execMode === state.execMode);
        if (!resumableWait) {
          worker.status = 'stopped';
          worker.statusLine = '';
          worker.error = 'Resource wait cleared after hub restart.';
          worker.logs ??= [];
          worker.logs.push('[restart] Resource wait cleared after hub restart.');
        }
        continue;
      }
      if (worker.status !== 'running') continue;
      const record = worker.restartDispatch;
      const workerHasProgress = Boolean(
        (typeof worker.output === 'string' && worker.output.trim())
        || (Array.isArray(worker.logs) && worker.logs.some((l) => typeof l === 'string' && l.trim() && !l.startsWith('[restart]')))
      );
      const workerNowMs = Date.now();
      const workerTotalAttempts = Number(record?.totalAttempts ?? record?.attempt ?? 0) || 0;
      const workerAttempt = effectiveRecoveryAttempt(record?.attempt, record?.startedAt || worker.startedAt || worker.at, workerNowMs, { hasProgress: workerHasProgress });
      const workerNotCounted = !pause && keptWorking(planned);
      const orphanUnconfirmed = unresolvedRuns.has(worker.id);
      const eligible = Boolean(record?.body && record.execMode === state.execMode && (pause || !record.externalApi)
        && !orphanUnconfirmed && !workerApprovalExpired);
      const retry = Boolean(state.resumeOnRestart && eligible);
      const workerBackoffMs = retry
        ? restartBackoffMs(workerAttempt, workerTotalAttempts, { notCounted: workerNotCounted, pause, baseMs: backoffBaseMs, maxMs: backoffMaxMs })
        : 0;
      interruptWorker(worker, pause);
      if (record && worker.placement === 'remote') {
        worker.remoteRecovery ??= { lostAt: new Date().toISOString(), ...worker.remoteLease };
      }
      if (record) {
        record.pending = retry;
        record.nextAttempt = workerNotCounted ? Math.max(1, workerAttempt) : (workerAttempt + 1);
        record.totalAttempts = workerNotCounted ? workerTotalAttempts : (workerTotalAttempts + 1);
        delete record.pause;
        delete record.notBeforeMs;
        delete record.restartBackoffMs;
        if (workerBackoffMs > 0) {
          const sec = Math.max(1, Math.round(workerBackoffMs / 1000));
          record.notBeforeMs = workerNowMs + workerBackoffMs;
          record.restartBackoffMs = workerBackoffMs;
          worker.statusLine = `Waiting ${sec}s before continuing after repeated hub restarts`;
        }
        if (pause) Object.assign(record, { nextAttempt: Math.max(1, workerAttempt), totalAttempts: workerTotalAttempts, pause: { stoppedTools: [] } });
      }
      const note = record ? disposition(state, workerAttempt, eligible, orphanUnconfirmed, workerApprovalExpired, workerTotalAttempts, { notCounted: workerNotCounted, backoffMs: workerBackoffMs }) : null;
      if (worker.id === turn?.workerId) continue; // The lead turn already recorded this interruption.
      noteRestart(state, lead, 'worker_lost_on_restart',
        `${lead.name} · ${worker.name || worker.id}: ${RESTART_NOTE}${note ? ` ${note}` : ''}`,
        { workerId: worker.id, attempt: workerAttempt, totalAttempts: workerTotalAttempts, willResume: retry, ...(workerBackoffMs > 0 ? { backoffMs: workerBackoffMs } : {}) });
    }
  }
}
