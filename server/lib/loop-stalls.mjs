/**
 * loop-stalls.mjs — Zero-I/O event-loop stall monitor exposed in GET /health.
 *
 * Uses Node's monitorEventLoopDelay plus a lightweight unref'd setInterval stall counter
 * (counting stalls >= 1000ms) so live health telemetry detects main-thread sync-I/O blocks
 * without performing any disk or log I/O of its own.
 */
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

export const LOOP_STALL_MS = 1000;
const TICK_MS = 250;
const WINDOW_MS = 60_000;
const KEEP = 8;

const nsToMs = (ns) => (Number.isFinite(ns) && ns >= 0 ? Math.round((ns / 1e6) * 100) / 100 : 0);

export function createLoopMonitor({
  stallMs = LOOP_STALL_MS,
  stallThresholdMs,
  resolutionMs = 20,
  tickMs = TICK_MS,
  windowMs = WINDOW_MS,
  keep = KEEP,
  clock = () => performance.now(),
  wallClock = Date.now,
} = {}) {
  const threshold = Number.isFinite(Number(stallThresholdMs)) ? Number(stallThresholdMs) : stallMs;
  const since = new Date(wallClock()).toISOString();
  let histogram = null;
  try {
    histogram = monitorEventLoopDelay({ resolution: resolutionMs });
    histogram.enable();
  } catch {
    histogram = null;
  }

  let last = clock();
  let windowStart = last;
  let windowLagMs = 0;
  let stallsOver1s = 0;
  let worstMs = 0;
  let lastStallAt = null;
  let lastMinute = null;
  let closed = false;
  const recent = [];

  const timer = setInterval(() => {
    const at = clock();
    const lag = Math.max(0, at - last - tickMs);
    last = at;
    windowLagMs = Math.max(windowLagMs, lag);
    if (lag >= threshold) {
      stallsOver1s += 1;
      const rounded = Math.round(lag);
      worstMs = Math.max(worstMs, rounded);
      lastStallAt = new Date(wallClock()).toISOString();
      recent.push({ endedAt: lastStallAt, ms: rounded });
      if (recent.length > keep) recent.shift();
    }
    if (at - windowStart >= windowMs) {
      lastMinute = {
        at: new Date(wallClock()).toISOString(),
        p50Ms: histogram ? nsToMs(histogram.percentile(50)) : 0,
        p99Ms: histogram ? nsToMs(histogram.percentile(99)) : 0,
        maxMs: Math.max(histogram ? nsToMs(histogram.max) : 0, Math.round(windowLagMs)),
      };
      if (histogram) {
        try { histogram.reset(); } catch {}
      }
      windowStart = at;
      windowLagMs = 0;
    }
  }, tickMs);
  timer.unref?.();

  return {
    snapshot() {
      const p50Ms = histogram ? nsToMs(histogram.percentile(50)) : 0;
      const p99Ms = histogram ? nsToMs(histogram.percentile(99)) : 0;
      const maxMs = Math.max(worstMs, histogram ? nsToMs(histogram.max) : 0, Math.round(windowLagMs));
      return {
        since,
        stallThresholdMs: threshold,
        stallsOver1s,
        worstMs,
        lastStallAt,
        p50Ms,
        p99Ms,
        maxMs,
        currentP50Ms: p50Ms,
        currentP99Ms: p99Ms,
        currentMaxMs: maxMs,
        lastMinute,
        recent: recent.map((item) => ({ ...item })),
      };
    },
    close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      if (histogram) {
        try { histogram.disable(); } catch {}
      }
    },
  };
}
