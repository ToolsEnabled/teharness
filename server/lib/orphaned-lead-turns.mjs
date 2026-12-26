// A lead marked busy (status "working" or a saved in-flight turn) with no live run never drains its queue, and the
// Doctor, which inspects live runs, cannot see it. The hub watches for that state; once it has lasted a grace period
// the lost turn is queued to continue once (the same receipt and attempt limit restart recovery uses) and the lead is
// freed. Workers are never touched.
import { interruptMessage, finalizeAssistantToolEvents, MAX_TOTAL_RECOVERY_ATTEMPTS } from './restart-recovery.mjs';
import { takeBackUnreadLanding } from './queue-landing.mjs';

export function leadLooksOrphaned(lead, { hasLiveRun = false, routing = false, available = true } = {}) {
  return Boolean(lead) && available && !hasLiveRun && !routing && (lead.status === 'working' || Boolean(lead.inflight));
}

export function recoverOrphanedLeadTurn(lead, { execMode, resumeOnRestart = true, newId, now = () => new Date().toISOString() } = {}) {
  const turn = lead.inflight || null;
  const totalAttempts = Number(turn?.totalAttempts ?? turn?.attempt ?? 0) || 0;
  const requeued = Boolean(turn && typeof turn.prompt === 'string' && turn.prompt.trim()
    && turn.execMode === execMode && !turn.externalApi && resumeOnRestart && totalAttempts < MAX_TOTAL_RECOVERY_ATTEMPTS);
  takeBackUnreadLanding(lead, { rejoin: true, given: requeued ? 'read' : 'back' });
  const note = requeued ? 'This turn stopped without finishing. Queued to continue once.' : 'This turn stopped without finishing.';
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
    let insertAt = 0;
    while (insertAt < lead.queue.length && lead.queue[insertAt]?.forcedSteer) insertAt += 1;
    lead.queue.splice(insertAt, 0, {
      ...receipt, id: receipt.id || `q_${newId()}`, text: prompt, at: receipt.at || now(),
      attempt: (Number(turn.attempt) || 0) + 1, totalAttempts: totalAttempts + 1,
      ...(msg?.id ? { resumeFromMessageId: msg.id } : {}),
    });
  }
  lead.status = 'ready';
  delete lead.inflight;
  return { requeued, turnId: turn?.id || null };
}
