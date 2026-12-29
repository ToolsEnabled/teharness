// A lead marked busy (status "working" or a saved in-flight turn) with no live run never drains its queue, and the
// Doctor, which inspects live runs, cannot see it. The hub watches for that state; once it has lasted a grace period
// the lost turn is queued to continue once (the same receipt and attempt limit restart recovery uses) and the lead is
// freed. Workers are never touched.
import {
  BASE_RESTART_BACKOFF_MS,
  MAX_RESTART_BACKOFF_MS,
  MAX_TOTAL_RECOVERY_ATTEMPTS,
  interruptMessage,
  finalizeAssistantToolEvents,
  restartBackoffMs,
} from './restart-recovery.mjs';
import { takeBackUnreadLanding } from './queue-landing.mjs';

export function leadLooksOrphaned(lead, { hasLiveRun = false, routing = false, available = true } = {}) {
  return Boolean(lead) && available && !hasLiveRun && !routing && (lead.status === 'working' || Boolean(lead.inflight));
}

export function recoverOrphanedLeadTurn(lead, {
  execMode,
  resumeOnRestart = true,
  newId,
  now = () => new Date().toISOString(),
  backoffBaseMs = BASE_RESTART_BACKOFF_MS,
  backoffMaxMs = MAX_RESTART_BACKOFF_MS,
} = {}) {
  const turn = lead.inflight || null;
  const totalAttempts = Number(turn?.totalAttempts ?? turn?.attempt ?? 0) || 0;
  const attempt = Number(turn?.attempt) || 0;
  const requeued = Boolean(turn && typeof turn.prompt === 'string' && turn.prompt.trim()
    && turn.execMode === execMode && !turn.externalApi && resumeOnRestart);
  const effectiveForBackoff = totalAttempts >= MAX_TOTAL_RECOVERY_ATTEMPTS ? Math.max(attempt, totalAttempts) : attempt;
  const backoffMs = requeued
    ? restartBackoffMs(effectiveForBackoff, totalAttempts, { baseMs: backoffBaseMs, maxMs: backoffMaxMs })
    : 0;
  takeBackUnreadLanding(lead, { rejoin: true, given: requeued ? 'read' : 'back' });
  const note = requeued
    ? (backoffMs > 0
      ? `This turn stopped without finishing. Queued to continue after a ${Math.max(1, Math.round(backoffMs / 1000))}s cooldown.`
      : 'This turn stopped without finishing. Queued to continue once.')
    : 'This turn stopped without finishing.';
  const messages = lead.messages || [];
  const msg = messages.find((m) => turn?.assistantId && m.id === turn.assistantId)
    || [...messages].reverse().find((m) => m.role === 'assistant' && m.streaming);
  for (const m of messages) {
    if (m.role !== 'assistant' || (!m.streaming && m !== msg)) continue;
    if (m === msg) interruptMessage(m, note);
    else { m.streaming = false; finalizeAssistantToolEvents(m, false); }
  }
  if (requeued) {
    const { prompt, remoteLease, ...receipt } = turn;
    lead.queue ??= [];
    const nowIsoStr = now();
    const nowMs = Date.parse(nowIsoStr) || Date.now();
    const item = {
      ...receipt, id: receipt.id || `q_${newId()}`, text: prompt, at: receipt.at || nowIsoStr,
      attempt: attempt + 1, totalAttempts: totalAttempts + 1,
      ...(msg?.id ? { resumeFromMessageId: msg.id } : {}),
    };
    delete item.notBeforeMs;
    delete item.restartBackoffMs;
    if (backoffMs > 0) {
      const sec = Math.max(1, Math.round(backoffMs / 1000));
      item.notBeforeMs = nowMs + backoffMs;
      item.restartBackoffMs = backoffMs;
      item.statusLine = `Waiting ${sec}s before continuing after repeated hub restarts`;
    }
    let insertAt = 0;
    while (insertAt < lead.queue.length && lead.queue[insertAt]?.forcedSteer) insertAt += 1;
    lead.queue.splice(insertAt, 0, item);
    delete lead.stoppedByRestart;
  }
  lead.status = 'ready';
  delete lead.inflight;
  return { requeued, turnId: turn?.id || null, ...(backoffMs > 0 ? { backoffMs } : {}) };
}
