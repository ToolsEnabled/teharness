import { subscriptionWake } from './subscription-wait.js';

const labels = {
  turnsFailed: ['turn failed', 'turns failed'],
  workersFailed: ['worker failed', 'workers failed'],
  limitsHit: ['limit hit', 'limits hit'],
  stallsStopped: ['stall stopped', 'stalls stopped'],
  timeLimitStops: ['turn timed out', 'turns timed out'],
  failovers: ['failover', 'failovers'],
  turnsInterrupted: ['turn interrupted', 'turns interrupted'],
  workerConnectionsLost: ['worker connection lost', 'worker connections lost'],
  turnsStopped: ['turn stopped', 'turns stopped'],
  workersStopped: ['worker stopped', 'workers stopped'],
  turnsParked: ['turn parked', 'turns parked'],
  workersParked: ['worker parked', 'workers parked'],
  workersPaused: ['worker paused', 'workers paused'],
  recoveries: ['recovery', 'recoveries'],
  turnsFinished: ['turn finished', 'turns finished'],
  workersFinished: ['worker finished', 'workers finished'],
};

const eventKinds = {
  lead_interrupted: 'turnsInterrupted',
  turn_lost_on_restart: 'turnsInterrupted',
  worker_stopped: 'workersStopped',
  account_limited: 'limitsHit',
  lead_failover: 'failovers',
  worker_failover: 'failovers',
  lead_subscription_failover: 'failovers',
  worker_subscription_failover: 'failovers',
  lead_model_failover: 'failovers',
  worker_model_failover: 'failovers',
  lead_turn_parked: 'turnsParked',
  worker_parked: 'workersParked',
  lead_turn_resumed: 'recoveries',
  worker_resumed: 'recoveries',
  lead_restart_resumed: 'recoveries',
  worker_redispatched: 'recoveries',
  worker_connection_lost: 'workerConnectionsLost',
  worker_resource_paused: 'workersPaused',
  lead_stall_stopped: 'stallsStopped',
  lead_stall_resumed: 'recoveries',
  lead_provider_error_resumed: 'recoveries',
  lead_time_limit_stopped: 'timeLimitStops',
  lead_time_limit_resumed: 'recoveries',
  state_recovered_from_corrupt: 'recoveries',
};

export function awayPhrases(counts) {
  return Object.entries(labels).flatMap(([key, [one, many]]) => {
    const count = counts?.[key];
    return Number.isSafeInteger(count) && count > 0 ? [`${count} ${count === 1 ? one : many}`] : [];
  });
}

export function awayLeadName(names, id) {
  return id ? (names.get(id) || '(removed lead)') : 'Hub';
}

export function awayEventLabel(event) {
  if (event.type === 'lead_turn_finished') {
    return { finished: 'Turn finished', failed: 'Turn failed', stopped: 'Turn stopped' }[event.status] || 'Turn activity';
  }
  if (event.type === 'worker_finished') {
    return { done: 'Worker finished', preview: 'Worker finished', failed: 'Worker failed', stopped: 'Worker stopped' }[event.status] || 'Worker activity';
  }
  const label = labels[eventKinds[event.type]]?.[0];
  if (!label) return 'Activity';
  const title = label[0].toUpperCase() + label.slice(1);
  return event.type === 'lead_turn_parked' || event.type === 'worker_parked'
    ? `${title} · ${subscriptionWake(event)}` : title;
}

export function awayDuration({ since, through }) {
  const minutes = Math.floor(Math.max(0, Date.parse(through) - Date.parse(since)) / 60_000);
  if (!minutes) return 'less than a minute';
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes / 60) % 24;
  const remainder = minutes % 60;
  return [days && `${days}d`, hours && `${hours}h`, !days && remainder && `${remainder}m`].filter(Boolean).join(' ');
}

export function awayEventTime(at) {
  const date = new Date(at);
  return Number.isFinite(date.getTime()) ? date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
}

export async function requestAway(baseUrl, since) {
  const query = new URLSearchParams({ since, limit: '5' });
  const response = await fetch(`${baseUrl}/api/away?${query}`, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw Object.assign(new Error('Could not load away activity'), { status: response.status });
  const digest = await response.json();
  if (digest?.ok !== true || !digest.totals || !Array.isArray(digest.leads) || !Array.isArray(digest.recent)
    || !Number.isFinite(Date.parse(digest.since)) || !Number.isFinite(Date.parse(digest.through))) {
    throw new Error('Could not read away activity');
  }
  return digest;
}
