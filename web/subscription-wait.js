export function subscriptionWake(wait) {
  const format = value => (typeof value === 'string' && Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString() : '');
  const reset = format(wait?.resetsAt);
  if (reset) return `Reset expected ${reset}`;
  const retry = format(wait?.retryAt);
  return retry ? `Next check ${retry}` : 'Waiting for an eligible subscription';
}

export function messageSubscriptionWait(lead, message) {
  return lead.parkedTurns?.find(wait => wait.replyId === message.id);
}

export function workerSubscriptionWait(lead, worker) {
  return worker.subscriptionWait || lead.parkedTurns?.find(wait => wait.workerId === worker.id);
}
