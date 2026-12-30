import fs from 'node:fs';
import os from 'node:os';
import { launchScopeMatches } from './launch-policy.mjs';

const GiB = 1024 ** 3;
const CLI_BYTES = 400 * 1024 ** 2;
const MEMORY_FLOOR = 1.5 * GiB;
export const DEFAULT_MAX_CPU_PERCENT = 100;
export const DEFAULT_LOAD_PER_CORE = 1.5;
export const DEFAULT_MAX_CLIS = 8;
export const DEFAULT_REMOTE_FALLBACK_SEC = 600;
export const REMOTE_PROBE_INTERVAL_MS = 120_000;
export const RESOURCE_CHECK_INTERVAL_MS = 5_000;

// Messages show readings people can read (61.7%, not 61.734694%); admission still compares the exact values.
// Rounding is monotonic, so a load at or above its limit still reads at or above it. A CPU reading just over an
// integer limit (60.04% > 60%) rounds up instead, so it never reads as within the limit.
const scaled = (value, digits, step) => step(Number((value * 10 ** digits).toFixed(6))) / 10 ** digits;
const round = (value, digits) => scaled(value, digits, Math.round);
const overLimit = (value, limit) => (round(value, 1) > limit ? round(value, 1) : scaled(value, 1, Math.ceil));

export function validCpuPercent(value) {
  return Number.isFinite(value) && value >= 0 && value <= 100;
}

export function resourceReading(availableBytes, totalBytes, load1m, cores, cpuBusyPercent) {
  if (!Number.isSafeInteger(availableBytes) || availableBytes < 0 || !Number.isSafeInteger(totalBytes)
      || totalBytes <= 0 || availableBytes > totalBytes || !Number.isFinite(load1m) || load1m < 0
      || !Number.isSafeInteger(cores) || cores < 1) return null;
  return { availableBytes, totalBytes, load1m, cores, ...(validCpuPercent(cpuBusyPercent) ? { cpuBusyPercent } : {}) };
}

let cachedHostCpuCount = 0;

// The load average counts every process on the machine, so it is compared with the machine's CPUs, as the remote probe does
// (getconf _NPROCESSORS_ONLN). os.availableParallelism() is the hub's own CPU quota: a hub limited to 4 CPUs on a 16-CPU machine
// read load 6 as "waiting for CPU capacity" (threshold 6 instead of 24).
export function hostCpuCount(cpus = os.cpus, fallback = os.availableParallelism) {
  const isDefault = cpus === os.cpus && fallback === os.availableParallelism;
  if (isDefault && cachedHostCpuCount > 0) return cachedHostCpuCount;
  let n = 0;
  try { n = (cpus() || []).length; } catch { n = 0; }
  const count = n > 0 ? n : fallback();
  if (isDefault && count > 0) cachedHostCpuCount = count;
  return count;
}

export function readLocalResources(read = fs.readFileSync, cores = hostCpuCount(), cpuBusyPercent) {
  if (process.platform !== 'linux' && read === fs.readFileSync) {
    return resourceReading(os.freemem(), os.totalmem(), os.loadavg()[0], cores, cpuBusyPercent);
  }
  try {
    const memory = read('/proc/meminfo', 'utf8');
    const available = /^MemAvailable:\s+(\d+)\s+kB\s*$/m.exec(memory);
    const total = /^MemTotal:\s+(\d+)\s+kB\s*$/m.exec(memory);
    const load = read('/proc/loadavg', 'utf8').trim().split(/\s+/)[0];
    if (!available || !total || !/^(?:\d+\.?\d*|\.\d+)$/.test(load)) return null;
    return resourceReading(Number(available[1]) * 1024, Number(total[1]) * 1024, Number(load), cores, cpuBusyPercent);
  } catch {
    return null;
  }
}

export function createResourceGuard({ measure, getMaxClis, getLoadPerCore = () => DEFAULT_LOAD_PER_CORE,
  getMaxCpuPercent = () => DEFAULT_MAX_CPU_PERCENT, getSlotLimits = () => [], displayName, onRelease } = {}) {
  const active = new Map();
  const pressure = new Map();

  function checkCpu(scope, reading) {
    const { computerId } = scope;
    const limit = getMaxCpuPercent(scope);
    if (limit === DEFAULT_MAX_CPU_PERCENT) return { ok: true };
    const percent = (reading === undefined ? measure(computerId) : reading)?.cpuBusyPercent;
    if (!validCpuPercent(percent)) {
      return { ok: false, code: 'cpu_unverified',
        message: `Waiting for a CPU usage reading on ${displayName(computerId)} (launch limit: ${limit}%)` };
    }
    if (percent > limit) {
      return { ok: false, code: 'cpu',
        message: `Waiting for CPU usage on ${displayName(computerId)} to reach ${limit}% or lower (currently ${overLimit(percent, limit)}%)` };
    }
    return { ok: true };
  }

  // skipLoad skips only the CPU-usage and load-average gates (used for a turn that already held a slot before a hub
  // restart, and for a lead turn starved past the Doctor stall threshold). Memory and slot limits still apply.
  function check(scope, { allowUnmeasured = false, skipLoad = false } = {}) {
    const { computerId } = scope;
    const name = displayName(computerId);
    const result = (code, label) => ({ ok: false, code, message: `Waiting for ${label} on ${name}` });
    const r = measure(computerId);
    if (!skipLoad) {
      const cpu = checkCpu(scope, r ?? null);
      if (!cpu.ok) return cpu;
    }
    if (!r) {
      if (!allowUnmeasured) return result('resources_unverified', 'resource readings');
    } else {
      const reserved = [...active.values()].filter((slot) => slot.computerId === computerId).length;
      if (r.availableBytes < 0.03 * r.totalBytes || r.availableBytes < MEMORY_FLOOR + (reserved + 1) * CLI_BYTES) {
        return result('memory', 'memory');
      }
      const loadLimit = getLoadPerCore(scope) * r.cores;
      if (!skipLoad && r.load1m >= loadLimit) {
        return { ok: false, code: 'load', message: `Waiting for system load on ${name} to fall below ${round(loadLimit, 2)} (1-minute average: ${round(r.load1m, 2)})` };
      }
    }
    if (active.size >= getMaxClis()) {
      return { ok: false, code: 'capacity', message: `Waiting for a CLI slot across the hub (${active.size}/${getMaxClis()} in use)` };
    }
    for (const rule of getSlotLimits(scope)) {
      const used = count(rule);
      if (used >= rule.limit) {
        return { ok: false, code: 'capacity', message: `Waiting for a CLI slot in ${rule.label} (${used}/${rule.limit} in use)` };
      }
    }
    return { ok: true };
  }

  function count(scope) {
    return [...active.values()].filter(slot => launchScopeMatches(scope, slot)).length;
  }

  function admit({ computerId, workspaceId, kind, allowUnmeasured = false, force = false, skipLoad = false }) {
    if (!force) {
      const result = check({ computerId, workspaceId }, { allowUnmeasured, skipLoad });
      if (!result.ok) return result;
    }
    const slot = { computerId, workspaceId, kind };
    active.set(slot, slot);
    return {
      ok: true,
      release() {
        if (active.delete(slot)) onRelease?.();
      },
    };
  }

  // Use a second *distinct* sample so polling a cached remote probe cannot
  // be mistaken for sustained pressure. Shed once per pressure episode.
  function observePressure(computerId, reading, sampleId) {
    if (!reading || reading.availableBytes >= 0.03 * reading.totalBytes) {
      pressure.delete(computerId);
      return false;
    }
    const earlier = pressure.get(computerId);
    if (!earlier) {
      pressure.set(computerId, { sampleId, shed: false });
      return false;
    }
    return !earlier.shed && earlier.sampleId !== sampleId;
  }

  return {
    admit,
    check,
    checkCpu,
    count,
    slots() { return [...active.values()].map(({ workspaceId, computerId }) => ({ workspaceId, computerId })); },
    capacity() { return { used: active.size, limit: getMaxClis() }; },
    observePressure,
    markShed(computerId) { const entry = pressure.get(computerId); if (entry) entry.shed = true; },
  };
}
