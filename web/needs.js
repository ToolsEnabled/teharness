// The public snapshot contains live approval cards and both forms of parked work.
// Keep this projection independent of the client, clock and notification settings.
export const needsKindLabel = {
  ask: 'Worker Ask',
  approval: 'Approval',
  'turn-sign-in': 'Sign-in required',
  'worker-sign-in': 'Sign-in required',
  'worker-limit': 'Worker stopped on limit',
  'turn-limit': 'Turn stopped on limit',
};

function cleanText(value) {
  return String(value ?? '').replace(/[\p{Cc}\p{Bidi_Control}\s]+/gu, ' ').trim();
}

function shortText(value) {
  const clean = cleanText(value);
  const chars = [...clean];
  return chars.length > 120 ? chars.slice(0, 119).join('') + '…' : clean;
}

export function needsAttention(state) {
  const leads = new Map((state?.leads || []).map(lead => [lead.id, lead]));
  const items = [];
  function add(kind, lead, id, summary, since, targets) {
    if (!id) return;
    items.push({ key: JSON.stringify([kind, lead.id, id]), kind, id, leadId: lead.id,
      leadName: shortText(lead.name) || lead.id, text: shortText(summary) || needsKindLabel[kind],
      since: Number.isFinite(Date.parse(since)) ? new Date(since).toISOString() : null, ...targets });
  }
  for (const approval of state?.pendingApprovals || []) {
    const lead = leads.get(approval.leadId);
    if (lead && approval.status === 'pending') {
      add('approval', lead, approval.id, approval.summary, approval.requestedAt,
        { workerId: approval.workerId, messageId: approval.messageId });
    }
  }
  for (const lead of leads.values()) {
    for (const ask of lead.asks || []) {
      if (!ask.resolved && !ask.resolvedAt) add('ask', lead, ask.id, ask.summary, ask.createdAt || ask.at);
    }
    for (const wait of lead.parkedTurns || []) {
      if (wait.reasonKind === 'needs-sign-in') {
        add('turn-sign-in', lead, wait.replyId, 'Sign in to continue this turn', wait.parkedAt,
          { messageId: wait.replyId });
      }
    }
    for (const worker of lead.workers || []) {
      if (worker.status === 'waiting-for-reset' && worker.subscriptionWait?.reasonKind === 'needs-sign-in') {
        add('worker-sign-in', lead, worker.id, `${worker.name || 'Worker'} needs sign-in to continue`,
          worker.subscriptionWait.parkedAt, { workerId: worker.id });
      } else if (worker.status === 'stopped' && worker.receipt?.limitReached === true && !worker.subscriptionWait) {
        add('worker-limit', lead, worker.id, `${worker.name || 'Worker'} stopped on a subscription limit`,
          worker.stoppedAt || worker.finishedAt || worker.createdAt, { workerId: worker.id });
      }
    }
    // A direct turn has a synthetic worker row. Its terminal limit is stamped
    // on the reply instead. A later user turn supersedes that stopped round.
    const latest = (lead.messages || []).at(-1);
    if (latest?.role === 'assistant' && latest.turnStatus === 'stopped: subscription limit reached') {
      add('turn-limit', lead, latest.id, 'Turn stopped on a subscription limit', latest.stoppedAt || latest.at,
        { messageId: latest.id });
    }
  }
  return items.sort((a, b) => {
    const time = (a.since || '\uffff').localeCompare(b.since || '\uffff');
    return time || a.key.localeCompare(b.key, 'en');
  });
}

export function needsLabel(item) {
  return `${needsKindLabel[item.kind]} · ${item.leadName} · ${item.text}`;
}

export function needsDetails(state, item) {
  if (item.kind !== 'approval') return needsLabel(item);
  const approval = state?.pendingApprovals?.find(card => card.id === item.id && card.leadId === item.leadId);
  return needsLabel({ ...item, text: cleanText(approval?.summary) || item.text });
}

export function needsApprovalEndpoint(item) {
  const worker = item.workerId ? '/workers/' + encodeURIComponent(item.workerId) : '';
  return `/api/leads/${encodeURIComponent(item.leadId)}${worker}/approvals/${encodeURIComponent(item.id)}`;
}
