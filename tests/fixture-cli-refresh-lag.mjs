import assert from 'node:assert/strict';
import syncFs from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setImmediate as immediate } from 'node:timers/promises';
import { refreshCliPathCacheAsync } from '../server/lib/telogins-local.mjs';

const [directory, mode] = process.argv.slice(2);
const stalled = path.join(directory, 'unavailable');
const heartbeatMs = 5;
// Start sampling after this new process has completed module initialization.
await immediate();
let last = performance.now();
let lastUsage = performance.eventLoopUtilization();
let lastCpu = process.cpuUsage();
let peak = { activeMs: 0, cpuMs: 0, timerMs: 0 };
let maxTimerMs = 0;
let maxCpuMs = 0;
function sample() {
  const now = performance.now();
  const usage = performance.eventLoopUtilization();
  const cpu = process.cpuUsage();
  const timerMs = Math.max(0, now - last - heartbeatMs);
  const activeMs = Math.min(timerMs, usage.active - lastUsage.active);
  const cpuMs = (cpu.user - lastCpu.user + cpu.system - lastCpu.system) / 1000;
  maxTimerMs = Math.max(maxTimerMs, timerMs);
  maxCpuMs = Math.max(maxCpuMs, cpuMs);
  if (activeMs > peak.activeMs) peak = { activeMs, cpuMs, timerMs };
  last = now;
  lastUsage = usage;
  lastCpu = cpu;
}

let observedCandidate = false;
let independentTurn = false;
const syncPathCalls = [];
// A descheduled event-loop thread and a blocking syscall can both have high
// elapsed time with low CPU. Observe sync calls on the fixture PATH directly.
for (const name of ['accessSync', 'existsSync', 'lstatSync', 'readFileSync', 'readdirSync', 'realpathSync', 'statSync']) {
  const original = syncFs[name];
  syncFs[name] = (target, ...args) => {
    if (typeof target === 'string' && (target === directory || target.startsWith(directory + path.sep))) {
      syncPathCalls.push(name);
      if (mode === 'blocked' && syncPathCalls.length === 1) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 75);
      }
    }
    return original(target, ...args);
  };
}
if (mode === 'idle') {
  await new Promise(resolve => setTimeout(resolve, 75));
  sample();
} else {
  const ticker = setInterval(sample, heartbeatMs);
  try {
    const result = await refreshCliPathCacheAsync({
      pathEnv: [stalled, directory].join(path.delimiter), timeoutMs: 60,
      statImpl(target) {
        if (target === stalled) {
          setImmediate(() => { independentTurn = true; });
          return new Promise(() => {});
        }
        if (!observedCandidate && path.dirname(target) === directory) {
          observedCandidate = true;
          if (mode === 'blocked') syncFs.statSync(target);
          if (mode === 'busy') {
            const start = process.cpuUsage();
            let elapsed;
            do {
              elapsed = process.cpuUsage(start);
            } while (elapsed.user + elapsed.system < 75000);
          }
        }
        return fs.stat(target);
      },
    });
    sample(); // A slow final turn can finish before the next timer fires.
    assert.ok(result.stalledDirs.includes(stalled) && independentTurn && observedCandidate);
  } finally {
    clearInterval(ticker);
  }
}
console.log(JSON.stringify({ ...peak, maxTimerMs, maxCpuMs, syncPathCalls }));
