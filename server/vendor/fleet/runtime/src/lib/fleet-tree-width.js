'use strict';

// Tree width from measured capacity. fleet.tree_width is no longer the width
// itself: a saved value is an upper bound, and the width admitted is
//
//   width = max(1, min(cap, memorySlots, cpuSlots, diskSlots),
//               min(cap, running))
//
//   cap          the saved fleet.tree_width when the person set it, else the
//                setting maximum (64)
//
// Accounts never bound the width (owner rule, 2026-11-18: Fleet does not
// decide how much work runs; the requester's effort level does, and the only
// other limit is what the host can carry). Which account a worker uses, and
// moving to another account when one reports a limit, belongs to the account
// service that presents the model list. Nothing here limits work by account.
//
//   memorySlots  occupied + floor((MemAvailable - memoryReserve) / workerMemory)
//   cpuSlots     occupied + floor((cpus - cpuReserve - busyProcessors) / workerCpu)
//
//   busyProcessors  how many processors were not idle over the last seconds, from processor times. Time spent
//                waiting for storage is counted as busy: a processor stalled on a disk carries no more work. The
//                load average is NOT this figure: it counts every thread blocked anywhere, without bound, so a
//                few processes stuck reading a slow disk raise it by one each, while this figure is processor
//                time and cannot exceed the processor count. Read as the processor figure, a load
//                average at or above the processor count left no room at all, and the width stayed at exactly
//                what was already running however idle the processors were. The load average is still read and
//                reported, and is the figure used only until the first processor-time sample exists.
//   diskSlots    occupied + floor((diskFree - diskReserve) / workerDisk)
//
//   running      the workers this tree already holds that have no session or
//                rate-limit error: a measurement never takes away capacity that
//                is working now. The saved setting still bounds it.
//
// `occupied` is the slots this tree already holds: their memory, load and disk
// are already out of the measured free figures, so they are added back rather
// than counted twice. A headroom figure that cannot be read is left out of the
// minimum. A list that cannot be read changes nothing here: the list never
// bounds the width, so only the cap and headroom decide.
//
// The whole computer (computerCapacity below, EFFORT-SPEC 3.2). The tree width above counts one job tree. What the
// computer can carry now, M, counts every agent of every conversation and every TEHarness on it:
//
//   memory    = running + floor((free memory - memory reserve) / worker memory)
//   processor = running + floor((processors - processor reserve - busy processors) / worker processor)
//   disk      = running + floor((free disk - disk reserve) / worker disk)
//   M         = max(1, min(128, memory, processor, disk))
//
// An agent admitted in the last 15 seconds, whose memory and load do not show in the readings yet, is charged at
// the formula's own cost against the free figures. Free memory is the smaller of the computer's available memory
// and the room left under the memory limit of the group the agents run in (readCgroupMemoryAvailableBytes). Busy
// processors are measured by sampling processor times on every system (on Windows os.loadavg() is always zero;
// elsewhere it counts every thread blocked anywhere, without bound, while processor time cannot exceed the
// processor count). Accounts are not in it.
//
// A reading that cannot be read is NO room, never unlimited room: when the processor, memory or disk figure is
// missing, M is 1, or what is already running. (The tree width above keeps its own older rule.) On Windows the first
// processor sample is taken when this module loads and the second one a second later, and an admission that arrives
// before the second one waits for it, so the first admission already has a figure.
//
// The dated floor (EFFORT-SPEC 3.4): larger reserves that apply only until a stated time and stop applying by
// themselves. TOOLSENABLED_WIDTH_FLOOR_UNTIL is an exact time with its zone; without one, or after it, the floor
// figures are not read at all.
//
// It is evaluated on every call (every admission). Headroom is read each time.
// The list comes from `node <account-service>/available.mjs --json`, read once
// synchronously when nothing is known, then refreshed in the background once
// it is a minute old so an admission never waits for the account service again.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const childProcess = require('node:child_process');
const learning = require('./fleet-account-concurrency');

const AVAILABILITY_ENV = 'TOOLSENABLED_AVAILABLE_ACCOUNTS';
const FLEET_WORKER_SEAT = 'fleet-worker';
const DEFAULT_CONCURRENCY = 1;
const LIST_FRESH_MS = 60000;
// Availability older than this must be measured again before it is used.
const LIST_STALE_MS = 15 * 60000;
const READ_TIMEOUT_MS = 10000;
const MIB = 1024 * 1024;

// Per-worker cost and host reserve. The memory figure is a measured CLI worker
// (~265 MiB RSS) plus its MCP children (384 MiB), with a 2 GiB host reserve protecting
// small VMs. A CLI worker mostly waits on network/provider I/O, so it is charged an eighth of a core.
const COSTS = Object.freeze({
  workerMemoryBytes: { env: 'TOOLSENABLED_WIDTH_WORKER_MEMORY_MB', value: 384 * MIB, unit: MIB },
  memoryReserveBytes: { env: 'TOOLSENABLED_WIDTH_MEMORY_RESERVE_MB', value: 2048 * MIB, unit: MIB },
  workerCpu: { env: 'TOOLSENABLED_WIDTH_WORKER_CPU', value: 0.125, unit: 1 },
  cpuReserve: { env: 'TOOLSENABLED_WIDTH_CPU_RESERVE', value: 0.5, unit: 1 },
  workerDiskBytes: { env: 'TOOLSENABLED_WIDTH_WORKER_DISK_MB', value: 256 * MIB, unit: MIB },
  diskReserveBytes: { env: 'TOOLSENABLED_WIDTH_DISK_RESERVE_MB', value: 5120 * MIB, unit: MIB },
  swapCeilingPercent: { env: 'TOOLSENABLED_WIDTH_SWAP_CEILING_PERCENT', value: 85, unit: 1 },
  swapBusyPercent: { env: 'TOOLSENABLED_WIDTH_SWAP_BUSY_PERCENT', value: 80, unit: 1 },
});

// The dated floor: reserves that are larger for a while. They apply only while the clock is before
// TOOLSENABLED_WIDTH_FLOOR_UNTIL, which must be an exact time with its zone (2026-11-21T08:00:00Z, or the same
// moment written with an offset). With no end time, an end time that cannot be read, or after it, they do not
// apply: a floor is never permanent and needs no restart or edit to end. A floor can only raise a reserve.
const FLOOR_UNTIL_ENV = 'TOOLSENABLED_WIDTH_FLOOR_UNTIL';
const FLOOR_RESERVES = Object.freeze({
  cpuReserve: { env: 'TOOLSENABLED_WIDTH_FLOOR_CPU_RESERVE', unit: 1 },
  memoryReserveBytes: { env: 'TOOLSENABLED_WIDTH_FLOOR_MEMORY_RESERVE_MB', unit: MIB },
  diskReserveBytes: { env: 'TOOLSENABLED_WIDTH_FLOOR_DISK_RESERVE_MB', unit: MIB },
});
const EXACT_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** When the dated floor ends, in milliseconds, or null when no readable end time is set. */
function floorUntilMs(env = {}) {
  const raw = typeof env[FLOOR_UNTIL_ENV] === 'string' ? env[FLOOR_UNTIL_ENV].trim() : '';
  if (!EXACT_TIME.test(raw)) return null;
  const at = Date.parse(raw);
  return Number.isFinite(at) ? at : null;
}

/** { active, until }: whether the dated floor applies at `nowMs`. */
function floorState(env = {}, nowMs = Date.now()) {
  const until = floorUntilMs(env);
  return { active: until !== null && nowMs < until, until: until === null ? null : new Date(until).toISOString() };
}

function costsFrom(env = {}, nowMs = Date.now()) {
  const costs = {};
  for (const [key, row] of Object.entries(COSTS)) {
    const raw = Number(env[row.env]);
    costs[key] = row.env in env && Number.isFinite(raw) && raw >= 0 ? raw * row.unit : row.value;
  }
  if (floorState(env, nowMs).active) {
    for (const [key, row] of Object.entries(FLOOR_RESERVES)) {
      const raw = Number(env[row.env]);
      if (row.env in env && Number.isFinite(raw) && raw >= 0) costs[key] = Math.max(costs[key], raw * row.unit);
    }
  }
  return costs;
}

const finite = value => typeof value === 'number' && Number.isFinite(value);
const whole = value => (Number.isSafeInteger(value) && value >= 0 ? value : 0);

function concurrencyOf(entry, learned = null) {
  const reported = ['concurrency', 'maxConcurrent'].map(key => entry[key]).find(value => Number.isSafeInteger(value) && value >= 1);
  const known = learned?.[`${entry.provider}/${entry.account}`];
  if (!Number.isSafeInteger(known) || known < 1) return reported ?? DEFAULT_CONCURRENCY;
  return reported === undefined ? known : Math.min(known, reported);
}

/**
 * Concurrent workers the list admits, or null when the list is unknown.
 * `learned` maps `provider/account` to its learned concurrency.
 */
function accountSlots(accounts, providers = null, learned = null) {
  if (!Array.isArray(accounts)) return null;
  const counted = new Map();
  for (const entry of accounts) {
    if (!entry || typeof entry.provider !== 'string' || typeof entry.account !== 'string') continue;
    if (providers && !providers.includes(entry.provider)) continue;
    if (Array.isArray(entry.seats) && !entry.seats.includes(FLEET_WORKER_SEAT)) continue;
    counted.set(`${entry.provider}/${entry.account}`, concurrencyOf(entry, learned));
  }
  let total = 0;
  for (const slots of counted.values()) total += slots;
  return total;
}

/**
 * The busy-processor figure of a headroom reading, or null when there is none: the measured `busyProcessors` when
 * the reading has one, else the load average. The load average overstates processor use (it counts threads blocked
 * on storage), so it is only the figure of a reading that carries no processor-time sample.
 */
function busyFigure(headroom = {}) {
  if (finite(headroom.busyProcessors)) return Math.max(0, headroom.busyProcessors);
  return finite(headroom.load1) ? headroom.load1 : null;
}

// Max-Ship (fleetLevel 'max', fleet-request-facts.js isMaxShip). The hosting application stamps it from the user's
// chosen mode; a lead never writes it. Like standalone Fleet V5/V6, Max-Ship avoids stale-swap, storage-wait and
// unreadable-CPU holds while real memory, disk and processor work still bound it:
//   - swap that was filled earlier holds nothing unless memory is under pressure now (Linux PSI memory "some" avg10
//     at or above MAX_SHIP_MEMORY_PRESSURE); an unreadable pressure figure keeps the swap rule exactly as it is;
//   - time a processor spends waiting for storage (iowait) is idle, not busy, and the load average (which counts
//     threads blocked on storage) is not used in its place;
//   - a processor figure that cannot be read is left out of M instead of answering "no room". Memory and disk must
//     still be read: an unreadable memory or disk figure is still no room;
//   - busy processors are compared with the processors they were measured over (e.g. a CPU quota): the busy figure
//     is machine-wide (the kernel's whole table), while `cpus` follows a CPU quota, so under a quota of 8 on a
//     16-processor computer 8.84 busy processors read as "none free" while half the computer was idle.
// Every other mode keeps the formula exactly as it was.
const MAX_SHIP_MEMORY_PRESSURE = 10;
function maxShipHeadroom(headroom = {}) {
  const out = { ...headroom };
  if (finite(headroom.busyProcessorsWithoutWait)) out.busyProcessors = Math.max(0, headroom.busyProcessorsWithoutWait);
  if (!finite(out.busyProcessors)) out.load1 = null;
  else if (Number.isSafeInteger(headroom.busyProcessorCount) && headroom.busyProcessorCount >= 1) out.cpus = headroom.busyProcessorCount;
  if (finite(headroom.memoryPressureAvg10) && headroom.memoryPressureAvg10 < MAX_SHIP_MEMORY_PRESSURE) {
    delete out.swapUsedPercent; delete out.swapTotalBytes; delete out.swapFreeBytes;
  }
  return out;
}

/** Slots each headroom figure leaves, or null for a figure that is unknown. */
function swapHeadroomSlots(headroom = {}, costs = costsFrom(), held = 0) {
  const total = headroom.swapTotalBytes;
  const free = headroom.swapFreeBytes;
  const usedPct = finite(headroom.swapUsedPercent)
    ? headroom.swapUsedPercent
    : (finite(total) && total > 0 && finite(free) ? Math.max(0, Math.min(100, ((total - free) / total) * 100)) : null);
  if (usedPct === null) return null;
  const ceilingPct = finite(costs.swapCeilingPercent) ? costs.swapCeilingPercent : COSTS.swapCeilingPercent.value;
  const busyPct = finite(costs.swapBusyPercent) ? costs.swapBusyPercent : COSTS.swapBusyPercent.value;
  if (usedPct >= ceilingPct) return held;
  if (usedPct >= busyPct) return held + 1;
  return null;
}

function headroomSlots(headroom = {}, costs = costsFrom(), occupied = 0) {
  const held = whole(occupied);
  const slots = (free, cost) => (finite(free) && cost > 0 ? held + Math.max(0, Math.floor(free / cost)) : null);
  const busy = busyFigure(headroom);
  const cpuFree = finite(headroom.cpus) && busy !== null ? headroom.cpus - costs.cpuReserve - busy : null;
  const swap = swapHeadroomSlots(headroom, costs, held);
  return {
    memory: slots(finite(headroom.memoryAvailableBytes) ? headroom.memoryAvailableBytes - costs.memoryReserveBytes : null, costs.workerMemoryBytes),
    cpu: slots(cpuFree, costs.workerCpu),
    disk: slots(finite(headroom.diskFreeBytes) ? headroom.diskFreeBytes - costs.diskReserveBytes : null, costs.workerDiskBytes),
    ...(swap !== null ? { swap } : {}),
  };
}

/**
 * The pure formula. `setting` is the saved or default fleet.tree_width,
 * `explicit` whether the person saved it, `ceiling` the setting maximum,
 * `learned` the per-account concurrency and `running` the held workers with
 * no session or rate-limit error.
 */
function computeTreeWidth({ setting, explicit = false, ceiling = 64, accounts = null, providers = null,
  headroom = {}, occupied = 0, costs = costsFrom(), learned = null, running = 0 } = {}) {
  const cap = explicit && Number.isSafeInteger(setting) && setting >= 1 ? Math.min(setting, ceiling) : ceiling;
  // The list never limits how many workers run; it only tells accountSource whether a list was readable.
  const listed = accountSlots(accounts, providers, learned);
  const bounds = { cap, ...headroomSlots(headroom, costs, occupied) };
  const known = Object.entries(bounds).filter(([, value]) => Number.isSafeInteger(value));
  const least = Math.min(...known.map(([, value]) => value));
  const floor = Math.min(cap, whole(running));
  const width = Math.max(1, least, floor);
  const limitedBy = floor > least ? ['running'] : known.filter(([, value]) => value === least).map(([key]) => key);
  return { width, limitedBy, bounds, floor, learned: Boolean(learned), accountSource: listed === null ? 'setting-fallback' : 'host-availability' };
}

/* ------------------------------------------------------------- measuring -- */

const MAX_FINITE_CGROUP_BYTES = 1024n ** 5n; // 1 PiB: filters out cgroup v1 0x7ffffffffffff000 (~8 EiB) unlimited sentinels

function parsePositiveCgroupLimitBytes(text) {
  const raw = String(text || '').trim();
  if (!raw || raw === 'max' || !/^\d+$/.test(raw)) return null;
  const val = BigInt(raw);
  if (val <= 0n || val >= MAX_FINITE_CGROUP_BYTES) return null;
  return Number(val);
}

function parseNonNegativeCgroupUsageBytes(text) {
  const raw = String(text || '').trim();
  if (!raw || !/^\d+$/.test(raw)) return null;
  const val = BigInt(raw);
  if (val < 0n || val >= MAX_FINITE_CGROUP_BYTES) return null;
  return Number(val);
}

function readTextOrNull(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

function ancestorChain(root, relPath) {
  const dirs = [root];
  const segments = String(relPath || '').split('/').filter(seg => seg && seg !== '.' && seg !== '..');
  let cur = root;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    dirs.push(cur);
  }
  return dirs;
}

/**
 * Read Linux cgroup v2 (memory.max / memory.high - memory.current) and
 * cgroup v1 (memory.limit_in_bytes - memory.usage_in_bytes) available bytes
 * across the caller's cgroup ancestor chain, or null when unconstrained / non-Linux.
 */
function readCgroupMemoryAvailableBytes({ platform = process.platform, procRoot = '/proc', cgroupRoot = '/sys/fs/cgroup' } = {}) {
  if (platform !== 'linux') return null;
  if (!cgroupRoot || !fs.existsSync(cgroupRoot)) return null;
  let best = null;
  const recordAvailable = avail => {
    if (!finite(avail)) return;
    best = best === null ? avail : Math.min(best, avail);
  };
  const checkV2Dir = dir => {
    const maxLimit = parsePositiveCgroupLimitBytes(readTextOrNull(path.join(dir, 'memory.max')));
    const highLimit = parsePositiveCgroupLimitBytes(readTextOrNull(path.join(dir, 'memory.high')));
    const limit = maxLimit !== null && highLimit !== null ? Math.min(maxLimit, highLimit) : (maxLimit ?? highLimit);
    if (limit === null) return;
    const current = parseNonNegativeCgroupUsageBytes(readTextOrNull(path.join(dir, 'memory.current')));
    if (current === null) return;
    recordAvailable(Math.max(0, limit - current));
  };
  const checkV1Dir = dir => {
    const limit = parsePositiveCgroupLimitBytes(readTextOrNull(path.join(dir, 'memory.limit_in_bytes')));
    if (limit === null) return;
    const usage = parseNonNegativeCgroupUsageBytes(readTextOrNull(path.join(dir, 'memory.usage_in_bytes')));
    if (usage === null) return;
    recordAvailable(Math.max(0, limit - usage));
  };
  const cgroupText = procRoot ? readTextOrNull(path.join(procRoot, 'self', 'cgroup')) : null;
  let checkedV2 = false;
  let checkedV1 = false;
  if (cgroupText !== null) {
    for (const line of cgroupText.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const c1 = trimmed.indexOf(':');
      if (c1 < 0) continue;
      const c2 = trimmed.indexOf(':', c1 + 1);
      if (c2 < 0) continue;
      const hierarchy = trimmed.slice(0, c1);
      const controllers = trimmed.slice(c1 + 1, c2);
      const relPath = trimmed.slice(c2 + 1);
      if (hierarchy === '0' && controllers === '') {
        checkedV2 = true;
        for (const dir of ancestorChain(cgroupRoot, relPath)) checkV2Dir(dir);
      } else if (controllers.split(',').includes('memory')) {
        checkedV1 = true;
        for (const dir of ancestorChain(path.join(cgroupRoot, 'memory'), relPath)) checkV1Dir(dir);
        for (const dir of ancestorChain(cgroupRoot, relPath)) checkV1Dir(dir);
      }
    }
  }
  if (!checkedV2) checkV2Dir(cgroupRoot);
  if (!checkedV1) {
    checkV1Dir(path.join(cgroupRoot, 'memory'));
    checkV1Dir(cgroupRoot);
  }
  return best;
}

function readHostSwap({ platform = process.platform, procRoot = '/proc' } = {}) {
  if (platform !== 'linux' || !procRoot) return null;
  try {
    const text = fs.readFileSync(path.join(procRoot, 'meminfo'), 'utf8');
    const st = /^SwapTotal:\s+(\d+)\s+kB/m.exec(text);
    const sf = /^SwapFree:\s+(\d+)\s+kB/m.exec(text);
    if (!st || !sf) return null;
    const swapTotalBytes = Number(st[1]) * 1024;
    const swapFreeBytes = Number(sf[1]) * 1024;
    if (!(swapTotalBytes > 0)) return null;
    const swapUsedPercent = Math.round(Math.max(0, Math.min(1, (swapTotalBytes - swapFreeBytes) / swapTotalBytes)) * 10000) / 100;
    return { swapTotalBytes, swapFreeBytes, swapUsedPercent };
  } catch {
    return null;
  }
}

function hostMemoryAvailableBytes({ platform = process.platform, procRoot = '/proc', freeMem = os.freemem } = {}) {
  if (platform === 'linux' && procRoot) {
    try {
      const match = /^MemAvailable:\s+(\d+)\s+kB/m.exec(fs.readFileSync(path.join(procRoot, 'meminfo'), 'utf8'));
      if (match) return Number(match[1]) * 1024;
    } catch {}
  }
  return freeMem();
}

function memoryAvailableBytes(options = {}) {
  const hostBytes = hostMemoryAvailableBytes(options);
  const cgroupBytes = readCgroupMemoryAvailableBytes(options);
  if (!finite(hostBytes)) return cgroupBytes;
  return cgroupBytes === null ? hostBytes : Math.min(hostBytes, cgroupBytes);
}

function diskFreeBytes(folder) {
  try {
    const stat = fs.statfsSync(folder);
    return Number(stat.bavail) * Number(stat.bsize);
  } catch {
    return null;
  }
}

// Busy processors from processor times. os.loadavg() is always zero on Windows, so the processor term never bound
// there; elsewhere it counts threads blocked on storage, so it bound far too early. Two readings at least a second
// apart give the share of time the processors were not idle. On Windows, until a second reading exists the figure is
// unknown, and an unknown figure is no room (computerCapacity below), so the first reading is taken when this module
// loads, the second a second later, and ensureProcessorSample waits for it. Elsewhere nothing waits: the load
// average is the figure until the second reading exists.
const CPU_SAMPLE_MIN_MS = 1000;
const cpuSampler = { previous: null, busy: null };
function processorTimes(cpus = os.cpus()) {
  let idle = 0, total = 0;
  for (const cpu of cpus) for (const [kind, ms] of Object.entries(cpu.times || {})) { total += ms; if (kind === 'idle') idle += ms; }
  return { idle, total, count: cpus.length };
}
/**
 * Processor times from the Linux kernel's own table, in the shape of processorTimes. Time waiting for storage
 * (iowait) is counted as busy, not idle: a processor stalled on a saturated disk carries no more work, so storage
 * pressure lowers the width instead of raising it. This is still not the load average: the load average counts
 * every thread blocked anywhere, without bound, while this figure is processor time and cannot exceed the
 * processor count. Null when the table cannot be read, and the caller then uses os.cpus().
 */
function linuxProcessorTimes({ procRoot = '/proc', count = null, wait = false } = {}) {
  let text;
  try { text = fs.readFileSync(path.join(procRoot, 'stat'), 'utf8'); } catch { return null; }
  const line = /^cpu\s+(.+)$/m.exec(text);
  if (!line) return null;
  // user nice system idle iowait irq softirq steal; guest time is already inside user and nice.
  const fields = line[1].trim().split(/\s+/).slice(0, 8).map(Number);
  if (fields.length < 4 || !fields.every(value => Number.isFinite(value) && value >= 0)) return null;
  const total = fields.reduce((sum, value) => sum + value, 0);
  // Only the idle column is idle. Time waiting for storage (iowait) is NOT free room: a processor stalled on a
  // saturated disk cannot carry another worker, and counting that wait as idle admits the most work exactly where
  // the computer is already stalled. It stays inside total, so it is charged as busy. With `wait`, the storage-wait
  // column is reported beside it for Max-Ship only (maxShipHeadroom), which counts it as idle.
  const idle = fields[3];
  const processors = Number.isSafeInteger(count) && count >= 1 ? count : (text.match(/^cpu\d+\s/gm) || []).length;
  return processors >= 1 ? { idle, total, count: processors, ...(wait ? { iowait: fields.length > 4 ? fields[4] : 0 } : {}) } : null;
}
/** The processor times of this system: the kernel table on Linux, os.cpus() anywhere else or when it cannot be read. */
function hostProcessorTimes({ platform = process.platform, procRoot = '/proc' } = {}) {
  if (platform === 'linux' && procRoot) {
    const times = linuxProcessorTimes({ procRoot, count: typeof os.availableParallelism === 'function' ? null : os.cpus().length, wait: true });
    if (times) return times;
  }
  return processorTimes();
}
function busyProcessors({ nowMs = Date.now(), read = processorTimes, state = cpuSampler, minWindowMs = CPU_SAMPLE_MIN_MS } = {}) {
  let current;
  try { current = read(); } catch { return state.busy; }
  if (!current || !finite(current.idle) || !finite(current.total) || !Number.isSafeInteger(current.count) || current.count < 1) return state.busy;
  if (!state.previous) { state.previous = { ...current, atMs: nowMs }; return state.busy; }
  const spent = current.total - state.previous.total;
  if (nowMs - state.previous.atMs >= minWindowMs && spent > 0) {
    const share = 1 - (current.idle - state.previous.idle) / spent;
    state.busy = Math.min(current.count, Math.max(0, share * current.count));
    // The processors that figure was measured over (the kernel's whole table on Linux), for Max-Ship (maxShipHeadroom).
    state.count = current.count;
    // The same window with storage wait counted as idle (Max-Ship only; see maxShipHeadroom).
    state.busyWithoutWait = finite(current.iowait) && finite(state.previous.iowait)
      ? Math.min(state.busy, Math.max(0, (1 - (current.idle + current.iowait - state.previous.idle - state.previous.iowait) / spent) * current.count))
      : null;
    state.previous = { ...current, atMs: nowMs };
  }
  return state.busy;
}
// A wait that needs no event loop turn: the one admission that can arrive in the first second waits here.
function sleepSync(ms) {
  if (!(ms > 0)) return;
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(ms, CPU_SAMPLE_MIN_MS)); } catch { /* no wait available */ }
}
/**
 * The busy-processor figure for an admission on Windows. When no figure exists yet it takes the readings it needs,
 * waiting once for the rest of the first second, so the first admission is decided on a real figure and not on a
 * missing one. Afterwards it is the ordinary sampler.
 */
function ensureProcessorSample({ nowMs = () => Date.now(), read = processorTimes, state = cpuSampler, minWindowMs = CPU_SAMPLE_MIN_MS,
  wait = sleepSync } = {}) {
  if (state.busy !== null) return busyProcessors({ nowMs: nowMs(), read, state, minWindowMs });
  if (!state.previous) busyProcessors({ nowMs: nowMs(), read, state, minWindowMs });
  if (state.previous) {
    const remaining = minWindowMs - (nowMs() - state.previous.atMs);
    if (remaining > 0) wait(remaining);
  }
  return busyProcessors({ nowMs: nowMs(), read, state, minWindowMs });
}
// Every system samples: the first reading when this module loads, the second a second later, and a fresh one every
// few seconds after it, so the figure describes the last seconds and not the time since the last admission. The
// timers never keep a process alive.
const CPU_SAMPLE_KEEP_MS = 5 * CPU_SAMPLE_MIN_MS;
const sampleHost = process.platform === 'win32' ? () => busyProcessors() : () => busyProcessors({ read: hostProcessorTimes });
{
  try { sampleHost(); } catch { /* the next reading tries again */ }
  const second = setTimeout(() => { try { sampleHost(); } catch { /* the next reading tries again */ } }, CPU_SAMPLE_MIN_MS + 50);
  second.unref?.();
  const keep = setInterval(() => { try { sampleHost(); } catch { /* the next reading tries again */ } }, CPU_SAMPLE_KEEP_MS);
  keep.unref?.();
}
/**
 * The busy-processor figure for an admission anywhere but Windows. It never waits: null until two readings exist,
 * and the caller then keeps the load average. A reading is taken here only when the last one is older than the
 * sampling period (a process whose timers were held up), so a burst of admissions shares one window instead of
 * each measuring a few milliseconds.
 */
function sampledBusyProcessors({ nowMs = Date.now(), read = hostProcessorTimes, state = cpuSampler, minWindowMs = CPU_SAMPLE_KEEP_MS } = {}) {
  return busyProcessors({ nowMs, read, state, minWindowMs: state.busy === null ? CPU_SAMPLE_MIN_MS : minWindowMs });
}

/** Linux PSI memory "some" avg10 (percent), or null where it cannot be read. Read by Max-Ship only. */
function readMemoryPressure({ platform = process.platform, procRoot = '/proc' } = {}) {
  if (platform !== 'linux' || !procRoot) return null;
  try {
    const match = /^some\s+avg10=([0-9]+(?:\.[0-9]+)?)\b/m.exec(fs.readFileSync(path.join(procRoot, 'pressure', 'memory'), 'utf8'));
    const value = match ? Number(match[1]) : NaN;
    return Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
  } catch { return null; }
}

function readHostHeadroom({ folder = os.tmpdir(), platform = process.platform, procRoot = '/proc', cgroupRoot = '/sys/fs/cgroup', freeMem = os.freemem,
  busy = platform === 'win32' ? ensureProcessorSample : sampledBusyProcessors, loadAverage = () => os.loadavg()[0],
  busyWithoutWait = busy === sampledBusyProcessors ? () => cpuSampler.busyWithoutWait : () => null,
  busyCount = busy === sampledBusyProcessors || busy === ensureProcessorSample ? () => cpuSampler.count : () => null } = {}) {
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  const hostBytes = hostMemoryAvailableBytes({ platform, procRoot, freeMem });
  const cgroupBytes = readCgroupMemoryAvailableBytes({ platform, procRoot, cgroupRoot });
  const effectiveBytes = memoryAvailableBytes({ platform, procRoot, cgroupRoot, freeMem });
  const swap = readHostSwap({ platform, procRoot });
  const memoryPressure = readMemoryPressure({ platform, procRoot });
  let waitFree = null;
  try { waitFree = busyWithoutWait(); } catch { waitFree = null; }
  let measuredOver = null;
  try { measuredOver = busyCount(); } catch { measuredOver = null; }
  return {
    memoryAvailableBytes: effectiveBytes,
    ...(finite(cgroupBytes) ? { cgroupMemoryAvailableBytes: cgroupBytes, hostMemoryAvailableBytes: hostBytes } : {}),
    ...(swap ? swap : {}),
    // Reported beside the formula's figures and read by Max-Ship only (maxShipHeadroom).
    ...(finite(memoryPressure) ? { memoryPressureAvg10: memoryPressure } : {}),
    ...(finite(waitFree) ? { busyProcessorsWithoutWait: waitFree } : {}),
    ...(Number.isSafeInteger(measuredOver) && measuredOver >= 1 ? { busyProcessorCount: measuredOver } : {}),
    cpus,
    // busyProcessors is the busy-processor figure of the formula, from sampled processor times. load1 is the load
    // average where the system has one (the sampled figure on Windows, as before): it is reported beside the busy
    // figure, and is the formula's figure only while no processor-time sample exists yet.
    ...processorReadings({ platform, busy, loadAverage }),
    diskFreeBytes: diskFreeBytes(folder),
  };
}

function processorReadings({ platform, busy, loadAverage }) {
  let sampled = null;
  try { sampled = busy(); } catch { sampled = null; }
  if (platform === 'win32') return { load1: sampled, ...(finite(sampled) ? { busyProcessors: sampled } : {}) };
  let load1 = null;
  try { load1 = loadAverage(); } catch { load1 = null; }
  return { load1, ...(finite(sampled) ? { busyProcessors: sampled } : {}) };
}

/* -------------------------------------------------- the whole computer -- */

const CAPACITY_CEILING = 128;
const MAX_CAPACITY_CEILING = 1024;
const CEILING_ENV = 'TOOLSENABLED_WIDTH_CEILING';
const RECENT_ADMISSION_MS = 15000;

function capacityCeilingFrom(env = {}) {
  const raw = env && typeof env === 'object' ? env[CEILING_ENV] : undefined;
  if (raw === undefined || raw === null || String(raw).trim() === '') return CAPACITY_CEILING;
  const parsed = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return CAPACITY_CEILING;
  return Math.min(MAX_CAPACITY_CEILING, parsed);
}

/**
 * M: how many agents this computer can carry now. `running` is every agent of every conversation and every TEHarness
 * on it; `recent` is how many of those were admitted in the last 90 seconds and are charged at the formula's cost
 * because their memory and load are not in the readings yet. Never below 1, and never below `running` while that
 * is within the ceiling: a measurement never takes away work in progress, it only delays new agents. Processor,
 * memory and disk only; nothing here knows an account.
 *
 * A processor, memory or disk reading that cannot be read is NO room: M is then 1, or what is already running, and
 * `unreadable` names the readings. It is never left out of the minimum, which would call a blind computer empty.
 */
function computerCapacity({ headroom: measuredHeadroom = {}, costs = costsFrom(), running = 0, recent = 0, ceiling = CAPACITY_CEILING,
  maxShip = false } = {}) {
  const headroom = maxShip ? maxShipHeadroom(measuredHeadroom) : measuredHeadroom;
  const held = whole(running);
  const fresh = Math.min(held, whole(recent));
  const charged = {
    memoryAvailableBytes: finite(headroom.memoryAvailableBytes) ? headroom.memoryAvailableBytes - fresh * costs.workerMemoryBytes : null,
    cpus: headroom.cpus,
    load1: finite(headroom.load1) ? headroom.load1 + fresh * costs.workerCpu : null,
    ...(finite(headroom.busyProcessors) ? { busyProcessors: Math.max(0, headroom.busyProcessors) + fresh * costs.workerCpu } : {}),
    diskFreeBytes: finite(headroom.diskFreeBytes) ? headroom.diskFreeBytes - fresh * costs.workerDiskBytes : null,
    ...(finite(headroom.swapTotalBytes) ? { swapTotalBytes: headroom.swapTotalBytes } : {}),
    ...(finite(headroom.swapFreeBytes) ? { swapFreeBytes: headroom.swapFreeBytes } : {}),
    ...(finite(headroom.swapUsedPercent) ? { swapUsedPercent: headroom.swapUsedPercent } : {}),
  };
  const slots = headroomSlots(charged, costs, held);
  const terms = { memory: slots.memory, processor: slots.cpu, disk: slots.disk, ...(slots.swap !== undefined ? { swap: slots.swap } : {}) };
  const cap = Number.isSafeInteger(ceiling) && ceiling >= 1 ? ceiling : CAPACITY_CEILING;
  // Max-Ship leaves an unreadable processor figure out of the minimum; memory and disk must still be read.
  const unreadable = unreadableReadings(headroom).filter(name => !maxShip || name !== 'processor');
  if (unreadable.length) return { capacity: Math.max(1, Math.min(cap, held)), limitedBy: unreadable.map(name => `unreadable-${name}`),
    terms, ceiling: cap, running: held, recent: fresh, unreadable };
  const known = Object.entries({ ceiling: cap, ...terms }).filter(([, value]) => Number.isSafeInteger(value));
  const least = Math.min(...known.map(([, value]) => value));
  return { capacity: Math.max(1, least), limitedBy: known.filter(([, value]) => value === least).map(([key]) => key),
    terms, ceiling: cap, running: held, recent: fresh };
}

/** The readings of the formula that could not be read: memory, processor (the count or the busy figure), disk. */
function unreadableReadings(headroom = {}) {
  return [
    ...(finite(headroom.memoryAvailableBytes) ? [] : ['memory']),
    ...(finite(headroom.cpus) && busyFigure(headroom) !== null ? [] : ['processor']),
    ...(finite(headroom.diskFreeBytes) ? [] : ['disk']),
  ];
}

/**
 * The room this computer has apart from how busy its processors are at this moment: the same formula with the
 * busy-processor figure taken as zero. It is what decides whether Auto - Fast and Auto - Ultrafast are offered at
 * all (EFFORT-SPEC 5.2): a computer whose memory, disk and processor count leave room for no more than Auto would
 * use is not offered them, and a busy moment does not make the two rows come and go. An unreadable memory, disk or
 * processor count is no room here too.
 */
function computerRoom({ headroom = {}, costs = costsFrom(), running = 0, ceiling = CAPACITY_CEILING, maxShip = false } = {}) {
  const idle = finite(headroom.cpus) ? 0 : null;
  return computerCapacity({ headroom: { ...headroom, load1: idle, busyProcessors: idle, busyProcessorsWithoutWait: idle }, costs, running, recent: 0, ceiling,
    ...(maxShip ? { maxShip: true } : {}) }).capacity;
}

/**
 * M measured now for this computer, with `room` (computerRoom) beside it. Never throws; an unreadable computer
 * answers 1 or what is already running. `env` is read for the reserves only: nothing in it that names an account, or
 * the program that lists accounts, is read here.
 */
function measuredComputerCapacity({ env = process.env, folder, running = 0, recent = 0, ceiling = undefined,
  readHeadroom = readHostHeadroom, nowMs = Date.now(), maxShip = false } = {}) {
  const effectiveCeiling = ceiling === undefined ? capacityCeilingFrom(env) : ceiling;
  try {
    const headroom = readHeadroom({ folder });
    const costs = costsFrom(env, nowMs);
    const floor = floorState(env, nowMs);
    const mode = maxShip ? { maxShip: true } : {};
    return { ...computerCapacity({ headroom, costs, running, recent, ceiling: effectiveCeiling, ...mode }), room: computerRoom({ headroom, costs, running, ceiling: effectiveCeiling, ...mode }),
      headroom, costs, ...(floor.active ? { floorUntil: floor.until } : {}) };
  } catch {
    return { capacity: Math.max(1, whole(running)), room: Math.max(1, whole(running)), limitedBy: ['error'], terms: {}, ceiling: effectiveCeiling,
      running: whole(running), recent: whole(recent), unreadable: ['memory', 'processor', 'disk'] };
  }
}

/**
 * Capacity (M) and idle room contributed by one connected peer computer, from its live probe reading
 * (either { resources: { cpu, memory, disk } } or flat { cpuCount, cpuBusyPercent, availMemBytes, freeDiskBytes }).
 * Unreachable, paused, unenrolled or unreadable peers contribute 0 and never invent capacity.
 */
function connectedComputerCapacity(peer, { costs = costsFrom(), ceiling = CAPACITY_CEILING } = {}) {
  if (!peer || typeof peer !== 'object' || peer.local === true || peer.enrolled === false
      || peer.paused === true || peer.connected === false || peer.online === false || peer.reachable === false) {
    return { eligible: false, capacity: 0, room: 0, running: 0, limitedBy: ['unreachable'] };
  }
  const res = peer.resources && typeof peer.resources === 'object' ? peer.resources : peer;
  if (res.state === 'unavailable') {
    return { eligible: false, capacity: 0, room: 0, running: 0, limitedBy: ['unavailable'] };
  }
  const cpus = finite(res.cpu?.logicalProcessors) ? res.cpu.logicalProcessors
    : (finite(res.cpuCount) ? res.cpuCount : (finite(res.cpus) ? res.cpus : null));
  const busyPct = finite(res.cpu?.busyPercent) ? res.cpu.busyPercent
    : (finite(res.cpuBusyPercent) ? res.cpuBusyPercent : null);
  const busy = finite(res.busyProcessors) ? Math.max(0, res.busyProcessors)
    : (finite(cpus) && finite(busyPct) ? cpus * Math.min(100, Math.max(0, busyPct)) / 100
      : (finite(res.load1) ? Math.max(0, res.load1) : null));
  const memAvail = finite(res.memory?.physicalAvailableBytes) ? res.memory.physicalAvailableBytes
    : (finite(res.availMemBytes) ? res.availMemBytes
      : (finite(res.memoryAvailableBytes) ? res.memoryAvailableBytes : null));
  const rawDisk = finite(res.disk?.freeBytes) ? res.disk.freeBytes
    : (finite(res.freeDiskBytes) ? res.freeDiskBytes
      : (finite(res.diskFreeBytes) ? res.diskFreeBytes : null));
  if (!finite(cpus) || cpus < 1 || !finite(busy) || !finite(memAvail) || memAvail < 0) {
    return { eligible: false, capacity: 0, room: 0, running: 0, limitedBy: ['unreadable'] };
  }
  const cap = Number.isSafeInteger(ceiling) && ceiling >= 1 ? ceiling : CAPACITY_CEILING;
  const held = whole(peer.agents?.running ?? peer.running ?? 0);
  const diskBytes = rawDisk !== null ? rawDisk : (costs.diskReserveBytes + cap * costs.workerDiskBytes);
  const slots = headroomSlots({ memoryAvailableBytes: memAvail, cpus, busyProcessors: busy, load1: busy, diskFreeBytes: diskBytes }, costs, held);
  const idleSlots = headroomSlots({ memoryAvailableBytes: memAvail, cpus, busyProcessors: 0, load1: 0, diskFreeBytes: diskBytes }, costs, held);
  const capTerms = { ceiling: cap, memory: slots.memory, processor: slots.cpu, ...(rawDisk !== null ? { disk: slots.disk } : {}) };
  const roomTerms = { ceiling: cap, memory: idleSlots.memory, processor: idleSlots.cpu, ...(rawDisk !== null ? { disk: idleSlots.disk } : {}) };
  const minCap = Math.min(...Object.values(capTerms));
  const minRoom = Math.min(...Object.values(roomTerms));
  const capacity = Math.max(Math.min(cap, held), Math.max(0, minCap));
  const room = Math.max(Math.min(cap, held), Math.max(0, minRoom));
  const limitedBy = Object.entries(capTerms).filter(([, v]) => v === minCap).map(([k]) => k);
  return { eligible: true, capacity, room, running: held, limitedBy, terms: capTerms };
}

/**
 * Aggregate workspace M and idle room across the local TEHarness computer (when included) and any reachable,
 * deduplicated connected computers attached to the workspace.
 */
function workspaceComputerCapacity({ local = null, includeLocal = true, localComputerId = null, peers = [],
  costs = costsFrom(), perComputerCeiling = CAPACITY_CEILING } = {}) {
  const seenIds = new Set();
  if (typeof localComputerId === 'string' && localComputerId.trim()) seenIds.add(`id:${localComputerId.trim()}`);
  let connectedCapacity = 0;
  let connectedRoom = 0;
  let connectedRunning = 0;
  let connectedComputers = 0;
  const peerLimiting = new Set();
  for (const peer of Array.isArray(peers) ? peers : []) {
    if (!peer || typeof peer !== 'object' || peer.local === true) continue;
    const cid = typeof peer.computerId === 'string' && peer.computerId.trim() ? `id:${peer.computerId.trim()}` : null;
    const pid = typeof (peer.connectedPairId || peer.pairId) === 'string' && (peer.connectedPairId || peer.pairId).trim()
      ? `pair:${(peer.connectedPairId || peer.pairId).trim()}` : null;
    if ((cid && seenIds.has(cid)) || (pid && seenIds.has(pid))) continue;
    const evaluated = connectedComputerCapacity(peer, { costs, ceiling: perComputerCeiling });
    if (!evaluated.eligible) continue;
    if (cid) seenIds.add(cid);
    if (pid) seenIds.add(pid);
    connectedComputers += 1;
    connectedCapacity += evaluated.capacity;
    connectedRoom += evaluated.room;
    connectedRunning += evaluated.running;
    for (const lim of evaluated.limitedBy || []) peerLimiting.add(`connected-${lim}`);
  }
  const localCap = includeLocal && local && Number.isFinite(local.capacity) ? Math.max(1, Math.floor(local.capacity)) : 0;
  const localRm = includeLocal && local && Number.isFinite(local.room) ? Math.max(1, Math.floor(local.room)) : localCap;
  const totalCap = Math.max(1, localCap + connectedCapacity);
  const totalRoom = Math.max(1, localRm + connectedRoom);
  const limitedBy = [
    ...(includeLocal && Array.isArray(local?.limitedBy) ? local.limitedBy : []),
    ...peerLimiting,
  ];
  return {
    capacity: totalCap,
    room: totalRoom,
    localCapacity: localCap,
    localRoom: localRm,
    connectedCapacity,
    connectedRoom,
    connectedRunning,
    connectedComputers,
    limitedBy: limitedBy.length ? limitedBy : ['ceiling'],
  };
}

/** The explicitly configured host availability program; never infer a private path. */
function availableAccountsPath(env = {}) {
  const named = String(env[AVAILABILITY_ENV] || '').trim();
  if (named === 'none') return null;
  if (named) return path.isAbsolute(named) ? named : null;
  return null;
}

// Optional per-account models the availability program verified (for example TELogins' per-account model policy).
// Kept only when every id is well formed and the list is non-empty; anything else means "not stated".
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
function verifiedModelList(models) {
  if (!Array.isArray(models) || models.length === 0 || models.length > 64
      || !models.every(model => typeof model === 'string' && MODEL_ID.test(model))) return null;
  return [...new Set(models)];
}

function parseList(text) {
  const document = JSON.parse(text);
  if (!document || !Array.isArray(document.accounts)) throw new Error('The the account service list has no accounts array.');
  return document.accounts.map(entry => ({ provider: entry?.provider, account: entry?.account,
    ...(Array.isArray(entry?.seats) ? { seats: entry.seats.filter(seat => typeof seat === 'string') } : {}),
    ...(verifiedModelList(entry?.models) ? { models: verifiedModelList(entry.models) } : {}),
    ...(Number.isSafeInteger(entry?.concurrency) ? { concurrency: entry.concurrency } : {}),
    ...(Number.isSafeInteger(entry?.maxConcurrent) ? { maxConcurrent: entry.maxConcurrent } : {}) }));
}

const listCache = new Map();

function openUnlinkedCaptureFd() {
  const tmpPath = path.join(os.tmpdir(), `.fleet-avail-${process.pid}-${crypto.randomUUID()}.json`);
  const fd = fs.openSync(tmpPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR, 0o600);
  try { fs.unlinkSync(tmpPath); } catch {}
  return fd;
}

function readCapturedFdUtf8(fd, maxBytes = 4 * MIB) {
  const size = fs.fstatSync(fd).size;
  if (size > maxBytes) throw new Error('Account list exceeds maximum buffer size.');
  if (size === 0) return '';
  const buf = Buffer.allocUnsafe(size);
  let read = 0;
  while (read < size) {
    const n = fs.readSync(fd, buf, read, size - read, read);
    if (n <= 0) break;
    read += n;
  }
  return buf.subarray(0, read).toString('utf8');
}

function execJsonListSync(file, { env = process.env, timeout = READ_TIMEOUT_MS, maxBuffer = 4 * MIB } = {}) {
  let fd = null;
  try {
    fd = openUnlinkedCaptureFd();
    const res = childProcess.spawnSync(process.execPath, [file, '--json'], {
      cwd: os.tmpdir(), env, timeout, stdio: ['ignore', fd, 'ignore'],
    });
    if (res.error || res.status !== 0) throw res.error || new Error(`Exited ${res.status}`);
    return readCapturedFdUtf8(fd, maxBuffer);
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch {}
  }
}

function execJsonListAsync(file, { env = process.env, timeout = READ_TIMEOUT_MS, maxBuffer = 4 * MIB } = {}, callback) {
  let fd = null;
  try { fd = openUnlinkedCaptureFd(); } catch (err) { callback(err, ''); return null; }
  let settled = false;
  let timer = null;
  const finish = (err, text = '') => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    if (fd !== null) { try { fs.closeSync(fd); } catch {} fd = null; }
    callback(err, text);
  };
  let child;
  try {
    child = childProcess.spawn(process.execPath, [file, '--json'], {
      cwd: os.tmpdir(), env, stdio: ['ignore', fd, 'ignore'],
    });
  } catch (err) {
    finish(err);
    return null;
  }
  timer = setTimeout(() => {
    try { child.kill('SIGKILL'); } catch {}
    finish(new Error('Account list timed out.'));
  }, timeout);
  timer.unref?.();
  child.on('error', err => finish(err));
  child.on('close', (code, signal) => {
    if (settled) return;
    if (code !== 0 || signal) return finish(new Error(`Exited ${code ?? signal}`));
    try { finish(null, readCapturedFdUtf8(fd, maxBuffer)); }
    catch (err) { finish(err); }
  });
  return child;
}

function readListSync(file) {
  return parseList(execJsonListSync(file));
}

function refreshListAsync(file, entry) {
  if (entry.pending) return;
  entry.pending = true;
  const child = execJsonListAsync(file, {}, (error, stdout) => {
    entry.pending = false;
    if (error) return;
    try { Object.assign(entry, { accounts: parseList(stdout), atMs: Date.now() }); } catch {}
  });
  if (!child) { entry.pending = false; return; }
  child.unref?.();
}

/**
 * True when an availability entry permits `model` (an un-narrowed entry with no
 * stated `models` array permits every model for itself, without widening siblings).
 */
const GEMINI_EFFORT_MODEL_RE = /^(gemini-[a-z0-9.]+(?:-[a-z0-9.]+)*)-(?:minimal|low|medium|high|xhigh|max|ultra)$/i;
const GOOGLE_SUBSCRIPTION_PROVIDERS = new Set(['agy', 'gemini', 'antigravity']);

function accountAcceptsModel(entry, model) {
  if (!entry || typeof entry !== 'object') return false;
  if (typeof model !== 'string' || !model) return true;
  if (!Array.isArray(entry.models) || entry.models.includes(model)) return true;
  if (GOOGLE_SUBSCRIPTION_PROVIDERS.has(String(entry.provider || '').toLowerCase())) {
    const m = GEMINI_EFFORT_MODEL_RE.exec(model);
    if (m && entry.models.includes(m[1])) return true;
  }
  return false;
}

/**
 * A model gate from the presented accounts: (provider, model) -> refusal reason or null. A list read successfully
 * is authoritative: an empty worker-seat set admits no provider (FAM-3b), a provider with no presented worker-seat
 * account is refused, and a model is refused when every eligible account (or the named bound `account`, when supplied)
 * states verified models that exclude it. Only an unknown list (`accounts` not an array) leaves the gate open.
 */
// Does the host presently present this provider account for worker work, and, when a model is
// named, is that account verified for it? true/false on a list that was read; null when there is
// no list or it could not be read, which decides nothing. Same seat and model rules as the
// refusal below, so there is one answer about one presented account.
function presentsAccount(accounts, provider, account, model = null) {
  if (!Array.isArray(accounts) || typeof provider !== 'string' || typeof account !== 'string' || !account) return null;
  const listed = accounts.filter(entry => entry && entry.provider === provider && entry.account === account
    && (!Array.isArray(entry.seats) || entry.seats.includes(FLEET_WORKER_SEAT)));
  if (!listed.length) return false;
  if (typeof model !== 'string' || !model) return true;
  return listed.some(entry => accountAcceptsModel(entry, model));
}
function presentedModelRefusal(accounts, provider, model, { account = null } = {}) {
  if (!Array.isArray(accounts) || typeof provider !== 'string') return null;
  const listed = accounts.filter(entry => entry && entry.provider === provider && typeof entry.account === 'string'
    && (!Array.isArray(entry.seats) || entry.seats.includes(FLEET_WORKER_SEAT)));
  // The host's availability list names the accounts that can take worker work now. When it presents accounts but
  // none for this provider (all at their limit, or not allowed for workers), this provider cannot launch: refuse it
  // here so selection takes a provider that can, instead of failing later at worker start. A list that was read
  // successfully and presents no worker-seat account at all is a confirmed empty set (FAM-3b, 2026-11-19): it admits
  // no provider and no provider default. Only an unknown list (null above: no program, or one that could not be
  // read) leaves the gate open.
  if (!listed.length) return accounts.some(entry => entry && (!Array.isArray(entry.seats) || entry.seats.includes(FLEET_WORKER_SEAT)))
    ? 'No account the host presents can take worker work for this provider right now.'
    : 'The host presents no account that can take worker work right now.';
  const hasBoundAccount = typeof account === 'string' && account.length > 0;
  const candidates = hasBoundAccount ? listed.filter(entry => entry.account === account) : listed;
  if (hasBoundAccount && !candidates.length) {
    return 'The bound account is not presented for worker work for this provider right now.';
  }
  if (typeof model !== 'string' || !model) return candidates.some(entry => !Array.isArray(entry.models))
    ? null : 'The available accounts require a verified exact model; an unspecified provider default is not verified.';
  if (candidates.some(entry => accountAcceptsModel(entry, model))) return null;
  return 'No account the host presents for this provider is verified for this model.';
}

/**
 * Default provider accounts (provider -> account) narrowed by the presented list. An unknown list (not an array)
 * keeps the defaults. A list read successfully is the whole truth for worker accounts: a provider it does not present
 * for worker work keeps no default, a provider with exactly one presented worker account uses it, and a confirmed
 * empty set leaves no default at all (FAM-3b). Returns a new Map; `defaults` is not changed.
 */
function presentedDefaultAccounts(defaults, presented) {
  const accounts = new Map(defaults);
  if (!Array.isArray(presented)) return accounts;
  const text = value => (typeof value === 'string' && value.trim() ? value : null);
  const byProvider = new Map();
  for (const entry of presented) {
    if (!entry || (Array.isArray(entry.seats) && !entry.seats.includes(FLEET_WORKER_SEAT))) continue;
    const provider = text(entry.provider);
    const account = text(entry.account);
    if (!provider || !account) continue;
    if (!byProvider.has(provider)) byProvider.set(provider, new Set());
    byProvider.get(provider).add(account);
  }
  for (const [provider, account] of [...accounts.entries()])
    if (!byProvider.get(provider)?.has(account)) accounts.delete(provider);
  for (const [provider, names] of byProvider.entries()) {
    if (names.size === 1) accounts.set(provider, [...names][0]);
    else accounts.delete(provider);
  }
  return accounts;
}

/** The listed accounts, or null when the list is unknown. */
function availableAccounts({ env = process.env, nowMs = Date.now() } = {}) {
  const file = availableAccountsPath(env);
  if (!file || !fs.existsSync(file)) return null;
  let entry = listCache.get(file);
  if (!entry || entry.accounts === null || nowMs - entry.atMs > LIST_STALE_MS) {
    try {
      entry = { accounts: readListSync(file), atMs: Date.now(), pending: false };
    } catch {
      entry = { accounts: null, atMs: 0, pending: false };
    }
    listCache.set(file, entry);
  } else if (nowMs - entry.atMs > LIST_FRESH_MS) {
    refreshListAsync(file, entry);
  }
  return entry.accounts;
}

function resetTreeWidthCache() {
  listCache.clear();
  learning.resetAccountConcurrencyCache();
}

const MCP_COMMAND_PATTERN = /(?:slides-mcp|mcp[-_]server|\bmcp\b|--stdio)/i;

// Processor ticks per second in the proc tables (USER_HZ, 100 on every Linux build).
const PROC_TICKS_PER_SECOND = 100;
// A process is called spinning from half a processor: an MCP server that waits for its client uses next to none.
const SPINNING_SHARE = 0.5;
const IDLE_SHARE = 0.05;
const RATE_MIN_MS = 1000;
// The previous scan of each proc root: `pid:starttime` -> { ticks, atMs }. Replaced on every scan, so it never grows.
const orphanScans = new Map();

/**
 * Inspect Linux proc entries (read-only) for orphaned PID=1 MCP processes that
 * can pin a processor without active parents. Safe no-op when procRoot is missing.
 *
 * Processor time since a process started says nothing about now: a server that span for an hour last week and has
 * idled since still carries the ticks. So each row also carries how much of a processor it uses, when that can be
 * told: `recentCpuShare` from the ticks gained since the previous scan of the same process, and `lifetimeCpuShare`
 * from its ticks over its age. `spinning` is true from half a processor, false when the share is known and lower,
 * and absent when neither share could be read. Nothing here signals or stops a process.
 */
function detectOrphanedMcpSpinners({ procRoot = '/proc', uid = (typeof process.getuid === 'function' ? process.getuid() : null), limit = 5,
  nowMs = Date.now(), scans = orphanScans } = {}) {
  const spinners = [];
  const previous = scans.get(procRoot) || new Map();
  const seen = new Map();
  let uptimeSeconds = null;
  try {
    const value = Number(String(fs.readFileSync(path.join(procRoot, 'uptime'), 'utf8')).trim().split(/\s+/)[0]);
    if (Number.isFinite(value) && value > 0) uptimeSeconds = value;
  } catch { /* the age of a process is then unknown */ }
  let entries;
  try {
    if (!procRoot || !fs.existsSync(procRoot)) return spinners;
    entries = fs.readdirSync(procRoot);
  } catch {
    return spinners;
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    const dir = path.join(procRoot, name);
    try {
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory()) continue;
      if (uid !== null && stat.uid !== uid) continue;
      const statText = fs.readFileSync(path.join(dir, 'stat'), 'utf8');
      const openParen = statText.indexOf('(');
      const closeParen = statText.lastIndexOf(')');
      if (openParen < 0 || closeParen <= openParen) continue;
      const comm = statText.slice(openParen + 1, closeParen);
      const fields = statText.slice(closeParen + 2).trim().split(/\s+/);
      const ppid = Number(fields[1]);
      if (ppid !== 1) continue;
      const utime = Number(fields[11]) || 0;
      const stime = Number(fields[12]) || 0;
      let cmd = '';
      try {
        cmd = fs.readFileSync(path.join(dir, 'cmdline'), 'utf8').replace(/\0+/g, ' ').trim();
      } catch {}
      const label = cmd || comm;
      if (!MCP_COMMAND_PATTERN.test(label)) continue;
      let stdin = null;
      try { stdin = fs.readlinkSync(path.join(dir, 'fd', '0')); } catch {}
      const cpuTicks = utime + stime;
      const startTicks = Number(fields[19]);
      const key = `${pid}:${Number.isFinite(startTicks) ? startTicks : 'unknown'}`;
      const before = previous.get(key);
      seen.set(key, before && nowMs - before.atMs < RATE_MIN_MS ? before : { ticks: cpuTicks, atMs: nowMs });
      const share = value => Number(Math.max(0, value).toFixed(2));
      const recentCpuShare = before && nowMs - before.atMs >= RATE_MIN_MS && cpuTicks >= before.ticks
        ? share((cpuTicks - before.ticks) / PROC_TICKS_PER_SECOND / ((nowMs - before.atMs) / 1000)) : null;
      const ageSeconds = uptimeSeconds !== null && Number.isFinite(startTicks) && startTicks >= 0
        ? uptimeSeconds - startTicks / PROC_TICKS_PER_SECOND : null;
      const lifetimeCpuShare = ageSeconds !== null && ageSeconds >= 1 ? share(cpuTicks / PROC_TICKS_PER_SECOND / ageSeconds) : null;
      const known = recentCpuShare ?? lifetimeCpuShare;
      spinners.push({ pid, ppid, comm, cmd: label.slice(0, 160), cpuTicks,
        ...(recentCpuShare !== null ? { recentCpuShare } : {}), ...(lifetimeCpuShare !== null ? { lifetimeCpuShare } : {}),
        ...(known !== null ? { spinning: known >= SPINNING_SHARE } : {}), ...(stdin ? { stdin } : {}) });
    } catch {
      // Process may have exited or be unreadable during scan.
    }
  }
  scans.set(procRoot, seen);
  // What uses a processor now comes first; among rows with no known share, the most processor time since start.
  const rank = row => row.recentCpuShare ?? row.lifetimeCpuShare ?? -1;
  spinners.sort((a, b) => Number(b.spinning === true) - Number(a.spinning === true) || rank(b) - rank(a) || b.cpuTicks - a.cpuTicks || a.pid - b.pid);
  return spinners.slice(0, Math.max(0, limit));
}

/** True when a row of detectOrphanedMcpSpinners is known to use almost no processor now. */
function orphanIsIdle(row) {
  const known = row?.recentCpuShare ?? row?.lifetimeCpuShare;
  return finite(known) && known < IDLE_SHARE;
}

/**
 * Format measured TREE_SLOT_LIMIT diagnostics (limiting resources, exact numbers,
 * and orphaned PID=1 MCP spinners when CPU-bound) for lead and chat status.
 */
function formatSlotCapacityDiagnostic(measured, { used = 0, limit = measured?.width || 1, procRoot = '/proc', uid } = {}) {
  const limitedBy = Array.isArray(measured?.limitedBy) && measured.limitedBy.length ? [...measured.limitedBy] : ['cap'];
  const bounds = measured?.bounds && typeof measured.bounds === 'object' ? { ...measured.bounds } : {};
  const raw = measured?.headroom || {};
  const headroom = {
    ...(finite(raw.cpus) ? { cpus: raw.cpus } : {}),
    ...(finite(raw.load1) ? { load1: Number(raw.load1.toFixed(2)) } : {}),
    ...(finite(raw.busyProcessors) ? { busyProcessors: Number(raw.busyProcessors.toFixed(2)) } : {}),
    ...(finite(raw.memoryAvailableBytes) ? { memoryAvailableMb: Math.round(raw.memoryAvailableBytes / MIB) } : {}),
    ...(finite(raw.diskFreeBytes) ? { diskFreeMb: Math.round(raw.diskFreeBytes / MIB) } : {}),
  };
  const cpuBound = limitedBy.includes('cpu') || (Number.isSafeInteger(bounds.cpu) && bounds.cpu <= limit);
  // Orphans known to be idle are not what holds the processors: they are left out, so the list names a cause.
  const orphanedMcpSpinners = cpuBound ? detectOrphanedMcpSpinners({ procRoot, uid }).filter(row => !orphanIsIdle(row)) : [];
  const metrics = [];
  if (finite(headroom.busyProcessors) && finite(headroom.cpus)) metrics.push(`busy=${headroom.busyProcessors.toFixed(2)}/${headroom.cpus} CPUs`);
  if (finite(headroom.load1) && finite(headroom.cpus)) metrics.push(`load1=${headroom.load1.toFixed(2)}/${headroom.cpus} CPUs`);
  if (finite(headroom.memoryAvailableMb)) metrics.push(`memAvail=${headroom.memoryAvailableMb} MB`);
  if (finite(headroom.diskFreeMb)) metrics.push(`diskFree=${headroom.diskFreeMb} MB`);
  if (Number.isSafeInteger(bounds.cap)) metrics.push(`cap=${bounds.cap}`);
  metrics.push(`slots=${used}/${limit}`);
  let summary = `limited by ${limitedBy.join('+')} (${metrics.join(', ')})`;
  if (orphanedMcpSpinners.length) {
    const using = item => item.recentCpuShare ?? item.lifetimeCpuShare;
    const listed = orphanedMcpSpinners.map(item => `pid=${item.pid} ${item.comm} (ticks=${item.cpuTicks}`
      + `${finite(using(item)) ? `, cpu=${using(item).toFixed(2)}${item.spinning ? ' spinning' : ''}` : ''}${item.stdin ? `, fd0=${item.stdin}` : ''})`).join('; ');
    summary += `; orphaned PID=1 MCP process(es): ${listed}`;
  }
  return {
    summary,
    limitedBy,
    used,
    limit,
    bounds,
    headroom,
    ...(orphanedMcpSpinners.length ? { orphanedMcpSpinners } : {}),
  };
}

/**
 * The width for one admission, measured now. Never throws; never below 1.
 * A hub passes its `document`, the `workers` holding a slot and its tree
 * folder as `hubIdentity`, so the account term learns from its records.
 */
function measuredTreeWidth({ env = process.env, setting, explicit = false, ceiling = 64, occupied = 0,
  providers = null, folder, document = null, workers = null, hubIdentity = null, readHeadroom = readHostHeadroom, maxShip = false } = {}) {
  try {
    const accounts = availableAccounts({ env });
    const learned = learning.learnedConcurrency({ env, accounts, providers, document, hubIdentity });
    const running = Array.isArray(workers) ? workers.filter(node => !learning.limitFailed(node)).length : 0;
    const headroom = readHeadroom({ folder });
    const costs = costsFrom(env);
    const width = computeTreeWidth({ setting, explicit, ceiling, occupied, providers, accounts, learned, running,
      headroom: maxShip ? maxShipHeadroom(headroom) : headroom, costs });
    return { ...width, headroom, costs };
  } catch {
    const width = Number.isSafeInteger(setting) && setting >= 1 ? setting : 1;
    return { width, limitedBy: ['error'], bounds: {}, accountSource: 'setting-fallback' };
  }
}

module.exports = {
  AVAILABILITY_ENV,
  FLEET_WORKER_SEAT,
  DEFAULT_CONCURRENCY,
  COSTS,
  costsFrom,
  accountSlots,
  headroomSlots,
  computeTreeWidth,
  readCgroupMemoryAvailableBytes,
  memoryAvailableBytes,
  readHostHeadroom,
  processorTimes,
  linuxProcessorTimes,
  hostProcessorTimes,
  sampledBusyProcessors,
  busyFigure,
  busyProcessors,
  ensureProcessorSample,
  FLOOR_UNTIL_ENV,
  FLOOR_RESERVES,
  floorUntilMs,
  floorState,
  CAPACITY_CEILING,
  MAX_CAPACITY_CEILING,
  CEILING_ENV,
  capacityCeilingFrom,
  RECENT_ADMISSION_MS,
  computerCapacity,
  MAX_SHIP_MEMORY_PRESSURE,
  maxShipHeadroom,
  readMemoryPressure,
  unreadableReadings,
  computerRoom,
  measuredComputerCapacity,
  connectedComputerCapacity,
  workspaceComputerCapacity,
  availableAccountsPath,
  availableAccounts,
  verifiedModelList,
  accountAcceptsModel,
  presentedModelRefusal,
  presentsAccount,
  presentedDefaultAccounts,
  resetTreeWidthCache,
  measuredTreeWidth,
  detectOrphanedMcpSpinners,
  formatSlotCapacityDiagnostic,
  execJsonListSync,
  execJsonListAsync,
};
