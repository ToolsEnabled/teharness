import { randomUUID } from 'node:crypto';

export const RESTART_NOTE = 'The hub restarted during this turn (not completed).';
export const RESTART_STATUS = 'interrupted-by-restart';
export const CONTINUE_NOTE = 'The hub restarted. Continue where you stopped. Check the current state of the folder first, since some steps may already be done. Verify existing results before repeating any action.';
export const MAX_RAPID_RECOVERY_ATTEMPTS = 3;
export const MAX_TOTAL_RECOVERY_ATTEMPTS = 6;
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

export function noteRestart(state, lead, type, text, fields = {}) {
  const id = randomUUID();
  const at = new Date().toISOString();
  state.restartEvents ??= [];
  state.restartEvents.push({ restartEventId: id, at, type, leadId: lead.id, detail: text, ...fields });
  state.board ??= [];
  state.board.unshift({ id, at, author: lead.id, provider: lead.provider, tag: 'RESTART', text });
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

export function interruptMessage(message, note) {
  message.streaming = false;
  if (message.waitingForApproval) message.waitingForApproval = false;
  message.statusLine = '';
  message.turnStatus = RESTART_STATUS;
  finalizeAssistantToolEvents(message, false);
  message.text = message.text ? `${message.text}\n\n${note}` : note;
  for (const step of message.steps || []) {
    if (step.status === 'running' || step.status === 'pending') {
      step.status = 'stopped';
      step.detail = 'interrupted by restart';
    }
  }
}

export function interruptWorker(worker) {
  worker.status = 'interrupted';
  if (worker.waitingForApproval) {
    worker.waitingForApproval = false;
    worker.statusLine = '';
  }
  worker.interruptionReason = RESTART_STATUS;
  worker.error = RESTART_NOTE;
  worker.checks ??= [];
  worker.checks.push({ name: RESTART_STATUS, pass: false });
  worker.logs ??= [];
  worker.logs.push(`[restart] ${RESTART_NOTE}`);
}

export function recoveryPrompt(prompt) {
  return `${CONTINUE_NOTE}\n\nOriginal request:\n${prompt}`;
}

export function trimWorkerHistory(lead) {
  if (!Array.isArray(lead.workers) || lead.workers.length <= 8) return;
  let retainedRestartWorkers = 0;
  lead.workers = lead.workers.filter((worker, index) => {
    const isRestart = worker?.interruptionReason === RESTART_STATUS;
    const mustKeep = index < 8
      || ['running', 'waiting-for-reset', 'connection-lost', 'resource-paused'].includes(worker.status)
      || (worker.status === 'waiting-for-resources' && Boolean(worker.restartDispatch?.pending))
      || worker.pendingRemoteStops?.some((stop) => !stop.stoppedAt)
      || worker.restartDispatch?.pending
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

function disposition(state, attempt, eligible, orphanUnconfirmed, approvalExpired, totalAttempts = 0, { gracefulConnectDetach = false } = {}) {
  if (approvalExpired) return 'The outstanding approval expired. This turn was not retried.';
  if (!gracefulConnectDetach && (attempt >= MAX_RAPID_RECOVERY_ATTEMPTS || totalAttempts >= MAX_TOTAL_RECOVERY_ATTEMPTS)) {
    return 'Recovery was interrupted repeatedly. Automatic retry has ended.';
  }
  if (!state.resumeOnRestart) return 'Automatic restart recovery is off.';
  if (orphanUnconfirmed) return 'The old process could not be confirmed stopped. Automatic recovery was skipped.';
  if (!eligible) return 'No safely replayable request was retained.';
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

export function reconcileRestart(state, savedExecMode, unresolvedRuns = new Set()) {
  for (const lead of state.leads) {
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
    const approvalExpired = expireRestartApprovals(state, lead, lead);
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
      const gracefulConnectDetach = Boolean(hasLiveConnectContract && inflightWorker.connectDetachedAt);
      const hasProgress = messageHasProgress(interrupted) || hasLiveConnectContract;
      const totalAttempts = Number(turn?.totalAttempts ?? turn?.attempt ?? 0) || 0;
      const effectiveAttempt = effectiveRecoveryAttempt(turn?.attempt, turn?.startedAt || turn?.at, nowMs, { hasProgress });
      const orphanUnconfirmed = unresolvedRuns.has(turn?.id)
        || (turn?.watchdog?.pending === true && turn.watchdog.remoteStopped === false);
      const watchdogDispatched = turn?.watchdog?.pending === false;
      // A remote lead's saved lease: the old remote CLI may still be running after the local SSH client died.
      // The recovered turn stays queued, and the hub holds it until that run is confirmed stopped (drainLeadQueue).
      const lease = lead.inflight?.remoteLease;
      if (lease?.computerId && !lease.stoppedAt) {
        const { computerId, sshTarget, identity = null, leaseMs, at } = lease;
        lead.pendingRemoteStops = [...(lead.pendingRemoteStops || []), {
          computerId, sshTarget, identity, leaseMs, at, lostAt: new Date().toISOString(), turnId: turn?.id || null,
          lastStop: 'hub-restarted',
        }];
      }
      const replayable = !watchdogDispatched && typeof turn?.prompt === 'string' && Boolean(turn.prompt.trim())
        && turn.execMode === state.execMode && !turn.externalApi && !orphanUnconfirmed && !approvalExpired;
      const note = watchdogDispatched
        ? 'The watchdog continuation had already been claimed. It was not repeated after restart.'
        : disposition(state, effectiveAttempt, replayable, orphanUnconfirmed, approvalExpired, totalAttempts, { gracefulConnectDetach });
      const retry = Boolean(
        state.resumeOnRestart
        && replayable
        && (gracefulConnectDetach || (effectiveAttempt < MAX_RAPID_RECOVERY_ATTEMPTS && totalAttempts < MAX_TOTAL_RECOVERY_ATTEMPTS))
      );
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
        const suffix = isPrimary
          ? `${RESTART_NOTE} ${note}${collapsedCount > 1 ? ` (×${collapsedCount})` : ''}`
          : RESTART_NOTE;
        interruptMessage(message, suffix);
        if (isPrimary && collapsedCount > 1) message.restartCollapseCount = collapsedCount;
      }
      if (retry) {
        const { prompt, remoteLease, ...receipt } = turn;
        lead.queue ??= [];
        const recoveredItem = {
          ...receipt, id: receipt.id || `q_${randomUUID()}`, text: prompt, at: receipt.at || new Date().toISOString(),
          attempt: gracefulConnectDetach ? effectiveAttempt : (effectiveAttempt + 1),
          totalAttempts: gracefulConnectDetach ? totalAttempts : (totalAttempts + 1),
          resumeFromMessageId: primary.id,
        };
        // Keep explicit forcedSteer messages ahead of recovered interrupted turns so user steering is never inverted.
        let insertAt = 0;
        while (insertAt < lead.queue.length && lead.queue[insertAt]?.forcedSteer) insertAt += 1;
        lead.queue.splice(insertAt, 0, recoveredItem);
      }
      lead.status = 'ready';
      delete lead.inflight;
      noteRestart(state, lead, 'turn_lost_on_restart', `${lead.name}: ${RESTART_NOTE} ${note}`, {
        messageId: primary.id,
        attempt: effectiveAttempt,
        totalAttempts,
        willResume: retry,
      });
    }

    for (const worker of lead.workers || []) {
      const workerApprovalExpired = expireRestartApprovals(state, lead, worker);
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
      const workerTotalAttempts = Number(record?.totalAttempts ?? record?.attempt ?? 0) || 0;
      const workerAttempt = effectiveRecoveryAttempt(record?.attempt, record?.startedAt || worker.startedAt || worker.at, Date.now(), { hasProgress: workerHasProgress });
      const orphanUnconfirmed = unresolvedRuns.has(worker.id);
      const eligible = Boolean(record?.body && record.execMode === state.execMode && !record.externalApi
        && !orphanUnconfirmed && !workerApprovalExpired);
      const retry = Boolean(
        state.resumeOnRestart
        && eligible
        && workerAttempt < MAX_RAPID_RECOVERY_ATTEMPTS
        && workerTotalAttempts < MAX_TOTAL_RECOVERY_ATTEMPTS
      );
      interruptWorker(worker);
      if (record && worker.placement === 'remote') {
        worker.remoteRecovery ??= { lostAt: new Date().toISOString(), ...worker.remoteLease };
      }
      if (record) {
        record.pending = retry;
        record.nextAttempt = workerAttempt + 1;
        record.totalAttempts = workerTotalAttempts + 1;
      }
      const note = record ? disposition(state, workerAttempt, eligible, orphanUnconfirmed, workerApprovalExpired, workerTotalAttempts) : null;
      if (worker.id === turn?.workerId) continue; // The lead turn already recorded this interruption.
      noteRestart(state, lead, 'worker_lost_on_restart',
        `${lead.name} · ${worker.name || worker.id}: ${RESTART_NOTE}${note ? ` ${note}` : ''}`,
        { workerId: worker.id, attempt: workerAttempt, totalAttempts: workerTotalAttempts, willResume: retry });
    }
  }
}
