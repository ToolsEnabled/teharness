/** Shared protocol for the local worker command. Never put the run token in URLs or arguments. */
export const RUN_TOKEN_HEADER = 'x-teharness-run-token';
export const RUN_TOKEN_PATTERN = /^thrun_[A-Za-z0-9_-]{43}$/;
export const DELEGATION_ENV = ['TEHARNESS_HUB_URL', 'TEHARNESS_LEAD_ID', 'TEHARNESS_RUN_TOKEN'];
export const WORKER_LIMITS = Object.freeze({ maxWorkersPerLead: 3, maxWorkersPerTurn: 6 });
export const WORKER_LIMIT_MAX = Object.freeze({ maxWorkersPerLead: 16, maxWorkersPerTurn: 64 });
export const WORKER_SUMMARY_LIMIT = 1600;

export const RESOURCE_ID = /^[A-Za-z0-9_-]{1,128}$/;
export const WORKER_COMMAND_PATH = /^\/api\/leads\/([A-Za-z0-9_-]{1,128})\/worker-command(?:\/([A-Za-z0-9_-]{1,128})(\/result)?)?$/;

export function isLoopbackAddress(address) {
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address);
}

export function normalizeWorkerHubUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname)
      || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function isWorkerLimit(key, value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= WORKER_LIMIT_MAX[key];
}

export function isTerminalWorkerStatus(status) {
  return ['done', 'failed', 'stopped'].includes(status);
}
