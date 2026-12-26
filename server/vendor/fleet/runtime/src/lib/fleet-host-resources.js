'use strict';
// Host observation only: no admission, provider/account selection, or subprocesses.
const { execFileSync } = require('node:child_process');
const os = require('node:os');
const fs = require('node:fs');
const { performance } = require('node:perf_hooks');
const MIN_WINDOW_MS = 250, MAX_WINDOW_MS = 2000, MAX_AGE_MS = 10000;
// MIN/MAX_WINDOW_MS bound the window a sampler may ASK for. MAX_MEASURED_WINDOW_MS
// bounds the window a sample actually TOOK: two counter reads are a true average over
// whatever time passed between them, and on a loaded computer a 500 ms sleep comes back
// seconds late. Refusing such a sample reported the computer as CPU_UNKNOWN exactly when
// it was busiest, and placement then dropped the computer the work belongs on
// (fleet-placement.js assess). A sample is accepted up to MAX_AGE_MS, the same bound that
// already decides whether a reading is current, and cpu.windowMs always states the window
// it really took: a coarser average is visible, never hidden and never invented.
const MAX_MEASURED_WINDOW_MS = MAX_AGE_MS;
const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonnegative = v => Number.isFinite(v) && v >= 0;
const bytes = v => Number.isSafeInteger(v) && v >= 0;
const percent = v => nonnegative(v) && v <= 100;
function hostIdentity() { return { hostname: os.hostname(), platform: process.platform, arch: os.arch() }; }
function boundedRead(filename) {
  const fd = fs.openSync(filename, 'r');
  try {
    const buffer = Buffer.alloc(65536);
    const n = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (n === buffer.length) throw Error('OBSERVATION_TOO_LARGE');
    return buffer.toString('utf8', 0, n);
  } finally { fs.closeSync(fd); }
}
function cpuSnapshot({ platform = process.platform, cpus = os.cpus, read = boundedRead } = {}) {
  const cores = cpus();
  if (!Array.isArray(cores) || !cores.length || cores.length > 4096) throw Error('CPU_UNAVAILABLE');
  if (platform === 'linux') {
    // Include iowait in the denominator, never confuse it with active CPU.
    const row = read('/proc/stat').split('\n')[0].trim().split(/\s+/);
    const values = row.slice(1, 9).map(Number);
    if (row[0] !== 'cpu' || values.length !== 8 || !values.every(bytes)) throw Error('CPU_UNAVAILABLE');
    const [user, nice, sys, idle, wait, irq, softirq, steal] = values;
    return { cores: cores.length, counters: values, idle, wait,
      total: user + nice + sys + idle + wait + irq + softirq + steal, source: 'linux:/proc/stat' };
  }
  const counters = cores.flatMap(core => ['user', 'nice', 'sys', 'idle', 'irq'].map(k => core?.times?.[k]));
  if (!counters.every(bytes)) throw Error('CPU_UNAVAILABLE');
  return { cores: cores.length, counters, idle: cores.reduce((sum, core) => sum + core.times.idle, 0),
    wait: null, total: counters.reduce((a, b) => a + b, 0), source: 'node:os.cpus' };
}
function cpuDelta(first, last, windowMs) {
  const unknown = { busyPercent: null, ioWaitPercent: null, logicalProcessors: null,
    windowMs: nonnegative(windowMs) ? windowMs : null, source: null, reason: 'CPU_COUNTERS_INVALID' };
  if (!plain(first) || !plain(last) || windowMs < MIN_WINDOW_MS || windowMs > MAX_MEASURED_WINDOW_MS
      || !nonnegative(windowMs) || first.cores !== last.cores || !Number.isInteger(last.cores)
      || last.cores < 1 || last.cores > 4096 || first.source !== last.source
      || !['node:os.cpus', 'linux:/proc/stat'].includes(last.source)
      || !Array.isArray(first.counters) || !Array.isArray(last.counters)
      || !last.counters.length || first.counters.length !== last.counters.length
      || last.counters.some((v, i) => !bytes(v) || !bytes(first.counters[i]) || v < first.counters[i])) return unknown;
  const total = last.total - first.total, idle = last.idle - first.idle;
  const wait = last.wait === null && first.wait === null ? null : last.wait - first.wait;
  if (![first.total, last.total, first.idle, last.idle].every(bytes)
      || total <= 0 || idle < 0 || idle > total || wait !== null && (!nonnegative(wait) || idle + wait > total)) return unknown;
  const round = v => Math.round(v * 10000) / 100;
  return { busyPercent: round((total - idle - (wait || 0)) / total),
    ioWaitPercent: wait === null ? null : round(wait / total), logicalProcessors: last.cores,
    windowMs, source: last.source, reason: null };
}
function memorySnapshot({ platform = process.platform, free = os.freemem, total = os.totalmem, read = boundedRead, execute = execFileSync } = {}) {
  const capacity = total();
  let available = free(), source = 'node:os.freemem';
  if (platform === 'linux') {
    const match = /^MemAvailable:\s+(\d+) kB\s*$/m.exec(read('/proc/meminfo'));
    if (!match) throw Error('PHYSICAL_MEMORY_UNAVAILABLE');
    available = Number(match[1]) * 1024; source = 'linux:/proc/meminfo:MemAvailable';
  } else if (platform === 'darwin' && free === os.freemem) {
    const parsed = require('./customer-resource-sampler').readDarwinVmStat({ execute, totalBytes: capacity });
    if (parsed && bytes(parsed.availableBytes)) {
      available = parsed.availableBytes;
      source = 'darwin:vm_stat';
    }
  }
  if (!bytes(available) || !bytes(capacity) || capacity <= 0 || available > capacity) throw Error('PHYSICAL_MEMORY_INVALID');
  return { physicalAvailableBytes: available, physicalTotalBytes: capacity, source, reason: null,
    commit: { usedBytes: null, limitBytes: null, reason: 'NOT_MEASURED' } };
}
function unknownResources(reason, host = hostIdentity()) {
  return { schemaVersion: 1, host, state: 'unknown', reason, measuredAtMs: null, ageMs: null, maxAgeMs: MAX_AGE_MS,
    cpu: { busyPercent: null, ioWaitPercent: null, logicalProcessors: null, windowMs: null, source: null, reason },
    memory: { physicalAvailableBytes: null, physicalTotalBytes: null, source: null, reason,
      commit: { usedBytes: null, limitBytes: null, reason: 'NOT_MEASURED' } } };
}
function normalizeResources(value, { now = Date.now(), host = hostIdentity() } = {}) {
  const fail = reason => unknownResources(reason, host);
  if (value === undefined || value === null) return fail('MEASUREMENT_MISSING');
  if (!plain(value) || value.schemaVersion !== 1 || !plain(value.host)
      || Object.keys(host).some(k => value.host[k] !== host[k]) || !bytes(value.measuredAtMs)
      || value.measuredAtMs > now || !plain(value.cpu) || !plain(value.memory)) return fail('MEASUREMENT_MALFORMED');
  const ageMs = now - value.measuredAtMs;
  if (ageMs > MAX_AGE_MS) return { ...fail('MEASUREMENT_STALE'), measuredAtMs: value.measuredAtMs, ageMs };
  const c = value.cpu, m = value.memory;
  const cpuKnown = percent(c.busyPercent) && (c.ioWaitPercent === null || percent(c.ioWaitPercent))
    && (c.ioWaitPercent === null || c.busyPercent + c.ioWaitPercent <= 100.01)
    && Number.isInteger(c.logicalProcessors) && c.logicalProcessors >= 1 && c.logicalProcessors <= 4096
    && nonnegative(c.windowMs) && c.windowMs >= MIN_WINDOW_MS && c.windowMs <= MAX_MEASURED_WINDOW_MS
    && ['node:os.cpus', 'linux:/proc/stat'].includes(c.source) && c.reason === null;
  const memoryKnown = bytes(m.physicalAvailableBytes) && bytes(m.physicalTotalBytes)
    && m.physicalTotalBytes > 0 && m.physicalAvailableBytes <= m.physicalTotalBytes
    && ['node:os.freemem', 'linux:/proc/meminfo:MemAvailable', 'darwin:vm_stat'].includes(m.source) && m.reason === null;
  if ((!cpuKnown && c.busyPercent !== null) || (!memoryKnown && (m.physicalAvailableBytes !== null || m.physicalTotalBytes !== null)))
    return fail('MEASUREMENT_MALFORMED');
  const result = fail('MEASUREMENT_UNAVAILABLE');
  result.measuredAtMs = value.measuredAtMs; result.ageMs = ageMs;
  if (cpuKnown) result.cpu = { busyPercent: c.busyPercent, ioWaitPercent: c.ioWaitPercent,
    logicalProcessors: c.logicalProcessors, windowMs: c.windowMs, source: c.source, reason: null };
  else result.cpu.reason = 'CPU_UNAVAILABLE';
  if (memoryKnown) result.memory = { physicalAvailableBytes: m.physicalAvailableBytes,
    physicalTotalBytes: m.physicalTotalBytes, source: m.source, reason: null, commit: result.memory.commit };
  else result.memory.reason = 'PHYSICAL_MEMORY_UNAVAILABLE';
  result.state = cpuKnown && memoryKnown ? 'available' : cpuKnown || memoryKnown ? 'partial' : 'unknown';
  result.reason = result.state === 'available' ? null : 'MEASUREMENT_UNAVAILABLE';
  return result;
}
function createResourceSampler({ windowMs = 500, now = Date.now, monotonic = () => performance.now(),
  snapshot = cpuSnapshot, memory = memorySnapshot, host = hostIdentity(),
  delay = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  if (!Number.isInteger(windowMs) || windowMs < MIN_WINDOW_MS || windowMs > MAX_WINDOW_MS) throw Error('RESOURCE_WINDOW_INVALID');
  let pending = null;
  async function measure() {
    let timer;
    try {
      return await Promise.race([ (async () => {
        const start = monotonic();
        let first, last;
        try { first = snapshot(); } catch { /* Unknown CPU must not hide memory. */ }
        await delay(windowMs);
        try { last = snapshot(); } catch { /* No invented zero. */ }
        const result = unknownResources('MEASUREMENT_UNAVAILABLE', host);
        result.measuredAtMs = now();
        result.cpu = cpuDelta(first, last, monotonic() - start);
        try { result.memory = memory(); } catch { /* Physical memory stays unknown. */ }
        return normalizeResources(result, { now: now(), host });
      })(), new Promise(resolve => { timer = setTimeout(() => resolve(unknownResources('SAMPLER_TIMEOUT', host)), MAX_MEASURED_WINDOW_MS); }) ]);
    } catch { return unknownResources('SAMPLER_FAILED', host); }
    finally { clearTimeout(timer); }
  }
  // Concurrent status calls share one bounded observation, with no background polling.
  return () => pending || (pending = measure().finally(() => { pending = null; }));
}
module.exports = Object.freeze({ createResourceSampler, cpuSnapshot, cpuDelta, memorySnapshot,
  normalizeResources, unknownResources, hostIdentity, MIN_WINDOW_MS, MAX_WINDOW_MS, MAX_MEASURED_WINDOW_MS, MAX_AGE_MS });
