import { scrubSecrets } from './safety-guard.mjs';

const RECENT_DEFAULT = 20;
const RECENT_MAX = 50;
const LEADS_MAX = 50;
const COUNTERS = new Map([
  ['lead_turn_finished', new Map([['finished', 'turnsFinished'], ['failed', 'turnsFailed'], ['stopped', 'turnsStopped']])],
  ['lead_interrupted', 'turnsInterrupted'],
  ['worker_finished', new Map([['done', 'workersFinished'], ['preview', 'workersFinished'], ['failed', 'workersFailed'], ['stopped', 'workersStopped']])],
  ['worker_stopped', 'workersStopped'],
  ['account_limited', 'limitsHit'],
  ['lead_failover', 'failovers'],
  ['worker_failover', 'failovers'],
  ['lead_subscription_failover', 'failovers'],
  ['worker_subscription_failover', 'failovers'],
  ['lead_model_failover', 'failovers'],
  ['worker_model_failover', 'failovers'],
  ['lead_turn_parked', 'turnsParked'],
  ['worker_parked', 'workersParked'],
  ['lead_turn_resumed', 'recoveries'],
  ['worker_resumed', 'recoveries'],
  ['turn_lost_on_restart', 'turnsInterrupted'],
  ['lead_restart_resumed', 'recoveries'],
  ['worker_redispatched', 'recoveries'],
  ['worker_connection_lost', 'workerConnectionsLost'],
  ['worker_resource_paused', 'workersPaused'],
  ['lead_stall_stopped', 'stallsStopped'],
  ['lead_stall_resumed', 'recoveries'],
  ['lead_provider_error_resumed', 'recoveries'],
  ['lead_time_limit_stopped', 'timeLimitStops'],
  ['lead_time_limit_resumed', 'recoveries'],
  ['state_recovered_from_corrupt', 'recoveries'],
]);
const COUNT_KEYS = [...new Set([...COUNTERS.values()].flatMap((entry) =>
  typeof entry === 'string' ? [entry] : [...entry.values()]))];
const IDENTIFIERS = ['leadId', 'workerId', 'turnId', 'replyId', 'messageId', 'provider', 'fromProvider', 'toProvider', 'fromAccountId', 'toAccountId', 'accountId'];
const REASONS = new Set(['operator', 'stall', 'lead_deleted', 'shutdown', 'time_limit', 'step_timeout', 'safety_refusal',
  'execution_failed', 'cli_exited', 'subscription_limit', 'provider_wait_timeout']);

export function parseAwaySince(value) {
  const match = typeof value === 'string'
    && /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/i.exec(value);
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match.map(Number);
  const calendar = new Date(0);
  calendar.setUTCFullYear(year, month - 1, day);
  if (calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day
    || hour > 23 || minute > 59 || second > 59) return null;
  const millis = Date.parse(value);
  return Number.isFinite(millis) ? new Date(millis) : null;
}

function makeCounts() {
  return Object.fromEntries(COUNT_KEYS.map((key) => [key, 0]));
}

export function createAwayDigest(since, limitParam, through = new Date()) {
  const sinceMs = since.getTime();
  const throughMs = through.getTime();
  const limit = /^\d+$/.test(limitParam || '') ? Math.max(1, Math.min(RECENT_MAX, Number(limitParam))) : RECENT_DEFAULT;
  const totals = makeCounts();
  const perLead = new Map();
  const recent = [];
  const parkedReplies = new Set();

  function visit(event, atMs) {
    if (atMs > throughMs) return;
    // Older hubs also logged a stopped finish for the same parked reply.
    // Keep genuine stops after resumption and support a window starting between the paired entries.
    if (event.type === 'lead_turn_parked' && event.replyId) parkedReplies.add(event.replyId);
    if (event.type === 'lead_turn_resumed') parkedReplies.delete(event.replyId || event.turnId);
    if (event.type === 'lead_turn_finished' && parkedReplies.delete(event.turnId || event.replyId)
      && event.status === 'stopped' && event.reason === 'subscription_limit') return;
    if (atMs < sinceMs) return;
    // The durable restart receipt already represents this graceful shutdown.
    if (event.type === 'lead_interrupted' && event.restartReconciled === true) return;
    const category = COUNTERS.get(event.type);
    const counter = typeof category === 'string' ? category : category?.get(event.status);
    if (!counter) return;
    const line = { at: new Date(atMs).toISOString(), type: event.type };
    for (const key of IDENTIFIERS) {
      const value = event[key];
      if (typeof value === 'string' && value) line[key] = scrubSecrets(value).slice(0, 80);
    }
    if (typeof category !== 'string') line.status = event.status;
    const retry = parseAwaySince(event.retryAt);
    if (retry) line.retryAt = retry.toISOString();
    if (Number.isFinite(event.elapsedSec) && event.elapsedSec >= 0) line.elapsedSec = event.elapsedSec;
    if (REASONS.has(event.reason)) line.reason = event.reason;
    if (event.type === 'lead_time_limit_stopped' || event.type === 'lead_time_limit_resumed') {
      for (const key of ['limitSec', 'stepLimitSec', 'stops', 'continuations', 'maxContinuations']) {
        if (Number.isSafeInteger(event[key]) && event[key] >= 0) line[key] = event[key];
      }
    }
    const reset = parseAwaySince(event.resetsAt);
    if (reset) line.resetsAt = reset.toISOString();
    if (typeof event.resetsAtText === 'string' && event.resetsAtText) {
      line.resetsAtText = scrubSecrets(event.resetsAtText).slice(0, 96);
    }
    if (event.execMode === 'preview') line.execMode = 'preview';
    totals[counter] += 1;
    if (line.leadId) {
      const counts = perLead.get(line.leadId) || makeCounts();
      counts[counter] += 1;
      perLead.delete(line.leadId);
      perLead.set(line.leadId, counts);
    }
    if (recent.length === limit) recent.shift();
    recent.push(line);
  }

  function result(coverage) {
    return {
      ok: true,
      since: since.toISOString(),
      through: through.toISOString(),
      totals,
      leads: [...perLead.entries()].slice(-LEADS_MAX).reverse().map(([leadId, counts]) => ({ leadId, ...counts })),
      omittedLeads: Math.max(0, perLead.size - LEADS_MAX),
      recent: recent.toReversed(),
      coverage: { ...coverage, sincePrecedesRetainedHistory: coverage.oldestAt !== null && sinceMs < Date.parse(coverage.oldestAt) },
    };
  }
  return { visit, result };
}
