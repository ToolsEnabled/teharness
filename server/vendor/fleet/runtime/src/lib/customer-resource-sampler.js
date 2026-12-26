'use strict';

// Guest-local observation for customer worker admission.  This module is
// deliberately independent of provider/account selection and never starts a
// subprocess.  Every filesystem and clock dependency is injectable so the
// native caller can be qualified with bounded offline fixtures.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MIB = 1024 * 1024;
const MAX_TEXT_BYTES = 128 * 1024;
const MAX_AGE_MS = 10_000;
const MIN_CPU_WINDOW_MS = 250;
const MAX_CPU_WINDOW_MS = MAX_AGE_MS;
const MAX_OWNED_PROCESSES = 256;
const MAX_OWNED_THREADS = 512;
const MAX_OWNED_DEPTH = 8;
const MAX_LINUX_PID = 4_194_304;
const LINUX_PLATFORMS = new Set(['linux']);
const finite = value => typeof value === 'number' && Number.isFinite(value);
const safeBytes = value => Number.isSafeInteger(value) && value >= 0;
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonnegative = value => finite(value) && value >= 0;
const percent = value => nonnegative(value) && value <= 100;

function boundedRead(readFile, filename) {
  try {
    const text = readFile(filename, 'utf8');
    return typeof text === 'string' && text.length <= MAX_TEXT_BYTES ? text : null;
  } catch {
    return null;
  }
}

function parseMeminfo(text) {
  if (typeof text !== 'string') return null;
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^([A-Za-z][A-Za-z0-9_()]*):\s+(\d+)\s*(kB|KB|B)?\s*$/.exec(line.trim());
    if (!match) continue;
    const scale = match[3]?.toLowerCase() === 'kb' ? 1024 : 1;
    const value = Number(match[2]) * scale;
    if (safeBytes(value)) values[match[1]] = value;
  }
  const available = values.MemAvailable;
  const total = values.MemTotal;
  return safeBytes(available) && safeBytes(total) && total > 0 && available <= total
    ? { availableBytes: available, totalBytes: total, source: 'linux:/proc/meminfo' } : null;
}

function parseDarwinVmStat(text, totalBytes = null) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const pageMatch = /page size of\s+(\d+)\s+bytes/i.exec(text);
  const pageSize = pageMatch ? Number(pageMatch[1]) : 4096;
  if (!Number.isSafeInteger(pageSize) || pageSize <= 0) return null;
  const readPages = label => {
    const match = new RegExp('^\\s*' + label + ':\\s+(\\d+)\\.?\\s*$', 'im').exec(text);
    return match ? Number(match[1]) : null;
  };
  const free = readPages('Pages free') ?? 0;
  const inactive = readPages('Pages inactive') ?? 0;
  const speculative = readPages('Pages speculative') ?? 0;
  const purgeable = readPages('Pages purgeable') ?? 0;
  const fileBacked = readPages('File-backed pages');
  const anonymous = readPages('Anonymous pages');
  const wired = readPages('Pages wired down');
  const compressed = readPages('Pages occupied by compressor') ?? 0;
  if (![free, inactive, speculative, purgeable, compressed].every(safeBytes)) return null;
  const classicPages = free + inactive + speculative + purgeable;
  // On macOS (especially 7-8 GiB Apple Silicon systems), clean File-backed pages
  // frequently stay in Pages active and are immediately reclaimable without swap,
  // matching Linux /proc/meminfo MemAvailable (Active(file) + Inactive(file)).
  let availPages = classicPages;
  if (fileBacked !== null && safeBytes(fileBacked)) {
    availPages = Math.max(availPages, free + speculative + purgeable + fileBacked);
  }
  let availableBytes = availPages * pageSize;
  if (safeBytes(totalBytes) && totalBytes > 0) {
    if (anonymous !== null && wired !== null && safeBytes(anonymous) && safeBytes(wired)) {
      const usedPages = Math.max(0, anonymous - purgeable) + wired + compressed;
      const activityMonitorAvail = Math.max(0, totalBytes - usedPages * pageSize);
      availableBytes = Math.min(availableBytes, activityMonitorAvail);
    }
    availableBytes = Math.min(totalBytes, availableBytes);
  }
  if (availableBytes <= 0 || !safeBytes(availableBytes)) return null;
  return { availableBytes, source: 'darwin:vm_stat' };
}

function readDarwinVmStat({ execute = execFileSync, totalBytes = null } = {}) {
  try {
    const text = String(execute('/usr/bin/vm_stat', [], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { LC_ALL: 'C', PATH: '/usr/bin:/bin' },
    }) || '');
    return parseDarwinVmStat(text, totalBytes);
  } catch {
    return null;
  }
}

function parsePsi(text) {
  if (typeof text !== 'string') return null;
  const result = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^(some|full)\s+(.+)$/.exec(line.trim());
    if (!match) continue;
    const values = {};
    for (const token of match[2].split(/\s+/)) {
      const pair = /^([a-z0-9]+)=(\d+(?:\.\d+)?)$/.exec(token);
      if (pair) values[pair[1]] = Number(pair[2]);
    }
    if (finite(values.avg10) && finite(values.avg60) && finite(values.avg300) && finite(values.total))
      result[match[1]] = { avg10: values.avg10, avg60: values.avg60, avg300: values.avg300, total: values.total };
  }
  return plain(result.some) ? result : null;
}

function parseCpuStat(text, logicalProcessors) {
  if (typeof text !== 'string') return null;
  const row = text.split(/\r?\n/).find(line => /^cpu(?:\s|$)/.test(line.trim()));
  if (!row) return null;
  const fields = row.trim().split(/\s+/);
  if (fields[0] !== 'cpu' || fields.length < 5) return null;
  const counters = fields.slice(1, 9).map(Number);
  if (!counters.every(value => Number.isSafeInteger(value) && value >= 0)) return null;
  const [user, nice, system, idle, iowait = 0, irq = 0, softirq = 0, steal = 0] = counters;
  const total = counters.reduce((sum, value) => sum + value, 0);
  return Number.isInteger(logicalProcessors) && logicalProcessors > 0
    ? { counters, total, idle, iowait, logicalProcessors, source: 'linux:/proc/stat' } : null;
}

function parseCpuQuota(text, legacyQuotaText, legacyPeriodText) {
  let quota = null, period = null;
  const raw = typeof text === 'string' ? text.trim().split(/\s+/) : [];
  if (raw.length >= 2) {
    quota = raw[0] === 'max' ? null : Number(raw[0]);
    period = Number(raw[1]);
  }
  if (quota === null && typeof legacyQuotaText === 'string' && typeof legacyPeriodText === 'string') {
    const oldQuota = Number(legacyQuotaText.trim());
    const oldPeriod = Number(legacyPeriodText.trim());
    if (Number.isFinite(oldQuota) && Number.isFinite(oldPeriod)) { quota = oldQuota; period = oldPeriod; }
  }
  if (!finite(quota) || !finite(period) || quota <= 0 || period <= 0) return null;
  const cores = quota / period;
  return finite(cores) && cores > 0 && cores <= 4096 ? cores : null;
}

function parseCpuSet(text) {
  if (typeof text !== 'string') return null;
  const value = text.trim();
  if (!value) return null;
  let count = 0;
  for (const part of value.split(',')) {
    const range = /^(\d+)(?:-(\d+))?$/.exec(part.trim());
    if (!range) return null;
    const first = Number(range[1]);
    const last = range[2] === undefined ? first : Number(range[2]);
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 0 || last < first || last > 4095)
      return null;
    count += last - first + 1;
    if (count > 4096) return null;
  }
  return count > 0 ? count : null;
}

function parseLimit(text) {
  const value = String(text ?? '').trim();
  if (!value || value === 'max' || !/^\d+$/.test(value)) return null;
  const number = BigInt(value);
  const max = 1024n ** 5n;
  return number > 0n && number < max ? Number(number) : null;
}

function parseUsage(text) {
  const value = String(text ?? '').trim();
  if (!/^\d+$/.test(value)) return null;
  const number = BigInt(value);
  const max = 1024n ** 5n;
  return number >= 0n && number < max ? Number(number) : null;
}

function normalizePid(value) {
  const number = typeof value === 'number' ? value
    : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : null;
  return Number.isSafeInteger(number) && number > 0 && number <= MAX_LINUX_PID ? number : null;
}

// Read only bounded operational process membership.  This deliberately never
// enumerates /proc: callers must name an owned cgroup, main PID, or PID set.
function parsePidList(text, { max = MAX_OWNED_PROCESSES } = {}) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const tokens = text.trim().split(/\s+/);
  if (tokens.length > max) return null;
  const result = [];
  const seen = new Set();
  for (const token of tokens) {
    const pid = normalizePid(token);
    if (pid === null) return null;
    if (!seen.has(pid)) { seen.add(pid); result.push(pid); }
  }
  return result;
}

function parseProcessStatus(text) {
  if (typeof text !== 'string') return null;
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^([A-Za-z][A-Za-z0-9_]*):\s+(\d+)\s+kB\s*$/.exec(line.trim());
    if (!match) continue;
    const bytes = Number(BigInt(match[2]) * 1024n);
    if (safeBytes(bytes)) values[match[1]] = bytes;
  }
  const rssBytes = safeBytes(values.VmRSS) ? values.VmRSS : null;
  const anonBytes = safeBytes(values.RssAnon) ? values.RssAnon : null;
  const fileBytes = safeBytes(values.RssFile) ? values.RssFile : null;
  const shmemBytes = safeBytes(values.RssShmem) ? values.RssShmem : null;
  const sharedBytes = fileBytes === null && shmemBytes === null ? null : (fileBytes || 0) + (shmemBytes || 0);
  const privateBytes = anonBytes !== null ? anonBytes
    : rssBytes === null || sharedBytes === null ? null : Math.max(0, rssBytes - sharedBytes);
  return { rssBytes, privateBytes };
}

function unknownOwnedFootprint(reason = 'owned-scope-unavailable', extra = {}) {
  return {
    schemaVersion: 1, state: 'unknown', reason, memoryBytes: null, summedRssBytes: null,
    estimatedPrivateBytes: null, processes: null, taskCount: null, source: null,
    counterState: 'unknown', rootFallback: false, doubleCountRisk: false,
    scopeSource: 'none', scopeCount: 0, ...extra,
  };
}

function normalizeOwnedCgroupPath(value, cgroupRoot) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')
      || value.split(/[\\/]+/).includes('..') || typeof cgroupRoot !== 'string' || !path.isAbsolute(cgroupRoot)) return null;
  const root = path.resolve(cgroupRoot);
  const normalized = path.resolve(value);
  const relative = path.relative(root, normalized);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  return normalized;
}

function cgroupPathsOverlap(paths) {
  for (let first = 0; first < paths.length; first += 1) {
    for (let second = first + 1; second < paths.length; second += 1) {
      const a = paths[first], b = paths[second];
      if (a === b || a.startsWith(`${b}${path.sep}`) || b.startsWith(`${a}${path.sep}`)) return true;
    }
  }
  return false;
}

// Linux records each child under the thread that created it. Only visit task
// directories of processes already in the owned tree and open each one once.
function processFootprint({ roots, descend, procRoot, read, openDir, limit, depthLimit, threadLimit }) {
  const processes = new Map();
  const statusRows = [];
  let remainingThreads = threadLimit;
  let truncated = false;
  let incomplete = false;

  function include(pid, depth) {
    if (processes.has(pid)) return;
    if (processes.size >= limit || depth > depthLimit) truncated = true;
    else processes.set(pid, depth);
  }
  for (const pid of roots) include(pid, 0);
  for (const [pid, depth] of processes) {
    const directory = path.join(procRoot, String(pid));
    const statusText = read(path.join(directory, 'status'));
    const status = parseProcessStatus(statusText);
    if (status) statusRows.push(status);
    if (!descend) continue;
    if (remainingThreads === 0) { truncated = true; continue; }
    const tasks = path.join(directory, 'task');
    const threadCount = normalizePid(/^Threads:\s*(\d+)\s*$/m.exec(statusText || '')?.[1]);
    function readChildren(tid) {
      remainingThreads--;
      const children = read(path.join(tasks, String(tid), 'children'));
      if (children === null) { incomplete = true; return; }
      if (!children.trim()) return;
      const pids = parsePidList(children, { max: MAX_OWNED_PROCESSES });
      if (!pids) { incomplete = true; truncated = true; return; }
      for (const child of pids) include(child, depth + 1);
    }
    if (threadCount === 1) {
      readChildren(pid);
      continue;
    }
    let handle;
    let seen = 0;
    try {
      handle = openDir(tasks);
      for (let entry; (entry = handle.readSync()) !== null;) {
        if (remainingThreads === 0) { truncated = true; break; }
        const tid = normalizePid(entry.name);
        if (tid === null) { incomplete = true; break; }
        seen++;
        readChildren(tid);
      }
      if (!seen || (threadCount !== null && seen !== threadCount)) incomplete = true;
    } catch { incomplete = true; }
    finally {
      if (handle) {
        try { handle.closeSync(); } catch { incomplete = true; }
      }
    }
  }
  return { processes, statusRows, truncated, incomplete };
}

function readOwnedFootprint({
  platform = process.platform,
  procRoot = '/proc',
  cgroupRoot = '/sys/fs/cgroup',
  readFile = fs.readFileSync,
  openDir = fs.opendirSync,
  cgroupPath = null,
  cgroupPaths = null,
  mainPid = null,
  ownedPids = null,
  maxProcesses = MAX_OWNED_PROCESSES,
  maxThreads = MAX_OWNED_THREADS,
  maxDepth = MAX_OWNED_DEPTH,
  serviceCounters = null,
} = {}) {
  const unknown = reason => unknownOwnedFootprint(reason, { serviceCounters: plain(serviceCounters) ? {
    memoryCurrent: safeBytes(serviceCounters.memoryCurrent) ? serviceCounters.memoryCurrent : null,
    tasksCurrent: safeBytes(serviceCounters.tasksCurrent) ? serviceCounters.tasksCurrent : null,
    source: 'caller',
  } : undefined });
  if (platform !== 'linux') return unknown('owned-scope-platform-unsupported');
  const limit = Number.isSafeInteger(maxProcesses) ? Math.max(1, Math.min(MAX_OWNED_PROCESSES, maxProcesses)) : MAX_OWNED_PROCESSES;
  const depthLimit = Number.isSafeInteger(maxDepth) ? Math.max(0, Math.min(MAX_OWNED_DEPTH, maxDepth)) : MAX_OWNED_DEPTH;
  const read = filename => boundedRead(readFile, filename);
  const configuredPaths = cgroupPaths !== null && cgroupPaths !== undefined
    ? cgroupPaths : cgroupPath === null || cgroupPath === undefined ? [] : [cgroupPath];
  if (!Array.isArray(configuredPaths) || configuredPaths.length > 16)
    return unknown('owned-scope-invalid');
  const paths = [];
  for (const value of configuredPaths) {
    const normalized = normalizeOwnedCgroupPath(value, cgroupRoot);
    if (!normalized || paths.includes(normalized)) return unknown('owned-scope-invalid');
    paths.push(normalized);
  }
  if (cgroupPathsOverlap(paths)) return unknown('owned-scope-overlap');
  const explicit = [];
  const addExplicit = value => {
    const pid = normalizePid(value);
    if (pid === null) return false;
    if (explicit.includes(pid)) return true;
    if (explicit.length >= limit) return false;
    explicit.push(pid);
    return true;
  };
  if (mainPid !== null && mainPid !== undefined && !addExplicit(mainPid)) return unknown('owned-main-pid-invalid');
  if (ownedPids !== null && ownedPids !== undefined) {
    if (!Array.isArray(ownedPids) || ownedPids.length > limit) return unknown('owned-pid-set-invalid');
    for (const value of ownedPids) if (!addExplicit(value)) return unknown('owned-pid-set-invalid');
  }
  if (!paths.length && !explicit.length) return unknown('owned-scope-unavailable');

  const groups = paths.map(directory => {
    const currentText = read(path.join(directory, 'memory.current'));
    const direct = parseUsage(currentText);
    const legacy = direct === null ? parseUsage(read(path.join(directory, 'memory.usage_in_bytes'))) : null;
    const current = direct ?? legacy;
    const tasks = parseUsage(read(path.join(directory, 'pids.current')));
    const members = parsePidList(read(path.join(directory, 'cgroup.procs')), { max: limit });
    return { current, tasks, members, source: direct !== null ? 'cgroup:memory.current' : legacy !== null ? 'cgroup:memory.usage_in_bytes' : null };
  });
  const cgroupMembersKnown = paths.length > 0 && groups.every(group => Array.isArray(group.members));
  const members = new Set();
  if (cgroupMembersKnown) for (const group of groups) for (const pid of group.members) members.add(pid);
  const threadLimit = Number.isSafeInteger(maxThreads)
    ? Math.max(1, Math.min(MAX_OWNED_THREADS, maxThreads)) : MAX_OWNED_THREADS;
  const { processes, statusRows, truncated, incomplete } = processFootprint({
    roots: cgroupMembersKnown ? members : explicit, descend: !cgroupMembersKnown,
    procRoot, read, openDir, limit, depthLimit, threadLimit,
  });
  const summedRssBytes = statusRows.some(row => row.rssBytes !== null)
    ? statusRows.reduce((sum, row) => sum + (row.rssBytes || 0), 0) : null;
  const estimatedPrivateBytes = statusRows.length > 0 && statusRows.every(row => row.privateBytes !== null)
    ? statusRows.reduce((sum, row) => sum + row.privateBytes, 0) : null;
  const cgroupMemory = paths.length > 0 && groups.every(group => safeBytes(group.current))
    ? groups.reduce((sum, group) => sum + group.current, 0) : null;
  const taskCount = paths.length > 0 && groups.every(group => safeBytes(group.tasks))
    ? groups.reduce((sum, group) => sum + group.tasks, 0) : null;
  const counterState = cgroupMemory === null ? 'unknown' : 'measured';
  const processState = !truncated && !incomplete && processes.size > 0 && statusRows.length === processes.size
    && statusRows.every(row => row.rssBytes !== null) ? 'measured'
    : summedRssBytes !== null ? 'partial' : 'unknown';
  const state = cgroupMemory !== null || processState === 'measured' ? 'measured'
    : processState === 'partial' ? 'partial' : 'unknown';
  const source = cgroupMemory !== null ? groups.every(group => group.source === 'cgroup:memory.current')
    ? 'cgroup:memory.current' : 'cgroup:memory.aggregate'
    : summedRssBytes !== null ? 'proc-status-fallback' : null;
  return {
    schemaVersion: 1, state,
    reason: state === 'measured' ? null : cgroupMemory === null && summedRssBytes === null ? 'owned-counters-unavailable' : 'owned-process-partial',
    memoryBytes: cgroupMemory,
    summedRssBytes,
    estimatedPrivateBytes,
    processes: cgroupMembersKnown || processes.size > 0 ? processes.size : null,
    taskCount,
    source,
    counterState,
    rootFallback: false,
    doubleCountRisk: cgroupMemory === null && summedRssBytes !== null,
    scopeSource: paths.length > 0 ? cgroupMembersKnown ? 'explicit-cgroup' : 'explicit-cgroup-process-fallback' : 'explicit-process-tree',
    scopeCount: paths.length || explicit.length,
    truncated,
    ...(plain(serviceCounters) ? { serviceCounters: {
      memoryCurrent: safeBytes(serviceCounters.memoryCurrent) ? serviceCounters.memoryCurrent : null,
      tasksCurrent: safeBytes(serviceCounters.tasksCurrent) ? serviceCounters.tasksCurrent : null,
      source: 'caller',
    } } : {}),
  };
}

function safeSegments(relative) {
  const pieces = String(relative || '').split('/').filter(Boolean);
  return pieces.every(piece => piece !== '.' && piece !== '..' && !/[\\\0]/.test(piece)) ? pieces : [];
}

function ancestorPaths(root, relative) {
  const result = [root];
  let current = root;
  for (const piece of safeSegments(relative)) {
    current = path.join(current, piece);
    result.push(current);
  }
  return result;
}

function readCgroup({ platform = process.platform, procRoot = '/proc', cgroupRoot = '/sys/fs/cgroup', readFile = fs.readFileSync } = {}) {
  if (platform !== 'linux' || typeof cgroupRoot !== 'string') return null;
  const read = filename => boundedRead(readFile, filename);
  const record = [];
  const addV2 = dir => {
    const max = parseLimit(read(path.join(dir, 'memory.max')));
    const high = parseLimit(read(path.join(dir, 'memory.high')));
    const limit = max !== null && high !== null ? Math.min(max, high) : max ?? high;
    const current = parseUsage(read(path.join(dir, 'memory.current')));
    if (limit !== null && current !== null) record.push({ limitBytes: limit, currentBytes: current, source: 'cgroup:v2' });
  };
  const addV1 = dir => {
    const limit = parseLimit(read(path.join(dir, 'memory.limit_in_bytes')));
    const current = parseUsage(read(path.join(dir, 'memory.usage_in_bytes')));
    if (limit !== null && current !== null) record.push({ limitBytes: limit, currentBytes: current, source: 'cgroup:v1' });
  };
  const cgroupText = read(path.join(procRoot, 'self', 'cgroup'));
  let sawV2 = false, sawV1 = false;
  if (cgroupText !== null) {
    for (const line of cgroupText.split(/\r?\n/)) {
      const match = /^([^:]*):([^:]*):(.*)$/.exec(line.trim());
      if (!match) continue;
      if (match[1] === '0' && match[2] === '') {
        sawV2 = true;
        for (const dir of ancestorPaths(cgroupRoot, match[3])) addV2(dir);
      } else if (match[2].split(',').includes('memory')) {
        sawV1 = true;
        for (const dir of ancestorPaths(path.join(cgroupRoot, 'memory'), match[3])) addV1(dir);
      }
    }
  }
  if (!sawV2) addV2(cgroupRoot);
  if (!sawV1) addV1(path.join(cgroupRoot, 'memory'));
  if (!record.length) return null;
  return record.reduce((best, row) => !best || row.limitBytes < best.limitBytes ? row : best, null);
}

// CPU quota and cpuset files live beside the memory files, but their path can
// be nested in either a unified hierarchy or a v1 controller hierarchy.  Walk
// the current process's bounded ancestor list so a container cannot silently
// fall back to the host-wide quota.
function cgroupControlPaths({ platform = process.platform, procRoot = '/proc', cgroupRoot = '/sys/fs/cgroup', readFile = fs.readFileSync } = {}) {
  if (platform !== 'linux' || typeof cgroupRoot !== 'string') return { v2: [], cpu: [], cpuset: [] };
  const read = filename => boundedRead(readFile, filename);
  const result = { v2: [], cpu: [], cpuset: [] };
  const add = (key, root, relative) => {
    for (const dir of ancestorPaths(root, relative)) if (!result[key].includes(dir)) result[key].push(dir);
  };
  const text = read(path.join(procRoot, 'self', 'cgroup'));
  if (text !== null) {
    for (const line of text.split(/\r?\n/)) {
      const match = /^([^:]*):([^:]*):(.*)$/.exec(line.trim());
      if (!match) continue;
      const controllers = match[2].split(',').filter(Boolean);
      if (match[1] === '0' && match[2] === '') add('v2', cgroupRoot, match[3]);
      if (controllers.includes('cpu') || controllers.includes('cpuacct')) {
        add('cpu', path.join(cgroupRoot, 'cpu'), match[3]);
        add('cpu', path.join(cgroupRoot, 'cpu,cpuacct'), match[3]);
      }
      if (controllers.includes('cpuset')) add('cpuset', path.join(cgroupRoot, 'cpuset'), match[3]);
    }
  }
  if (!result.v2.length) result.v2.push(cgroupRoot);
  if (!result.cpu.length) result.cpu.push(path.join(cgroupRoot, 'cpu'));
  if (!result.cpuset.length) result.cpuset.push(path.join(cgroupRoot, 'cpuset'));
  return result;
}

function cpuSnapshot({ platform = process.platform, readFile = fs.readFileSync, cpus = os.cpus } = {}) {
  let cores;
  try { cores = cpus(); } catch { cores = null; }
  const logicalProcessors = Array.isArray(cores) ? cores.length : null;
  if (!Number.isInteger(logicalProcessors) || logicalProcessors < 1 || logicalProcessors > 4096) return null;
  if (platform === 'linux') return parseCpuStat(boundedRead(readFile, '/proc/stat'), logicalProcessors);
  let user = 0, nice = 0, sys = 0, idle = 0, irq = 0;
  for (const core of cores) {
    const t = core?.times;
    if (!t || ![t.user, t.nice, t.sys, t.idle, t.irq].every(safeBytes)) return null;
    user += t.user;
    nice += t.nice;
    sys += t.sys;
    idle += t.idle;
    irq += t.irq;
  }
  const counters = [user, nice, sys, idle, 0, irq];
  if (!counters.every(safeBytes)) return null;
  return { counters, total: user + nice + sys + idle + irq, idle, iowait: 0, logicalProcessors, source: 'node:os.cpus' };
}

function cpuDelta(previous, current, windowMs) {
  if (!previous || !current || previous.source !== current.source || previous.logicalProcessors !== current.logicalProcessors
      || !Array.isArray(previous.counters) || previous.counters.length !== current.counters.length
      || !current.counters.every((value, index) => Number.isSafeInteger(value) && value >= previous.counters[index]))
      return null;
  const total = current.total - previous.total;
  const idle = current.idle - previous.idle;
  const ioWait = current.iowait - previous.iowait;
  if (total <= 0 || idle < 0 || idle > total || ioWait < 0 || idle + ioWait > total
      || !finite(windowMs) || windowMs < MIN_CPU_WINDOW_MS || windowMs > MAX_CPU_WINDOW_MS) return null;
  return {
    busyPercent: Math.round(((total - idle - ioWait) / total) * 10000) / 100,
    ioWaitPercent: Math.round((ioWait / total) * 10000) / 100,
    logicalProcessors: current.logicalProcessors,
    windowMs,
    source: current.source,
    reason: null,
    counters: current.counters,
  };
}

function pressureSnapshot({ platform = process.platform, readFile = fs.readFileSync } = {}) {
  if (!LINUX_PLATFORMS.has(platform)) return null;
  const result = {};
  for (const kind of ['cpu', 'memory', 'io']) {
    const parsed = parsePsi(boundedRead(readFile, `/proc/pressure/${kind}`));
    if (!parsed?.some) return null;
    result[kind] = parsed;
  }
  return result;
}

function diskSnapshot({ folder = process.cwd(), statfs = fs.statfsSync } = {}) {
  try {
    const value = statfs(folder);
    const blockSize = Number(value.bsize);
    const freeBlocks = Number(value.bavail);
    const totalBlocks = Number(value.blocks);
    const freeBytes = freeBlocks * blockSize;
    const totalBytes = totalBlocks * blockSize;
    if (![blockSize, freeBlocks, totalBlocks, freeBytes, totalBytes].every(safeBytes)
        || blockSize === 0 || totalBytes === 0 || freeBytes > totalBytes) return null;
    return { freeBytes, totalBytes, source: 'statfs' };
  } catch { return null; }
}

function hostIdentity({ hostname = os.hostname(), platform = process.platform, arch = os.arch() } = {}) {
  return { hostname: String(hostname), platform: String(platform), arch: String(arch) };
}

function unknownResources(reason, host = hostIdentity(), measuredAtMs = null) {
  return {
    schemaVersion: 2, host, state: 'unknown', reason, measuredAtMs, ageMs: null, maxAgeMs: MAX_AGE_MS,
    memory: { effectiveAvailableBytes: null, effectiveTotalBytes: null, physicalAvailableBytes: null,
      physicalTotalBytes: null, cgroup: null, reason },
    cpu: { busyPercent: null, ioWaitPercent: null, logicalProcessors: null, capacityCores: null,
      quotaCores: null, cpusetCpus: null, windowMs: null, source: null, reason },
    pressure: null,
    disk: { freeBytes: null, totalBytes: null, source: null, reason },
    ownedFootprint: unknownOwnedFootprint('owned-scope-unavailable'),
  };
}

function normalizeOwnedFootprint(value) {
  if (!plain(value) || value.rootFallback === true) return unknownOwnedFootprint(
    value?.rootFallback === true ? 'owned-root-fallback-refused' : 'owned-scope-unavailable');
  const state = ['measured', 'partial', 'unknown'].includes(value.state) ? value.state : 'unknown';
  const boundedText = text => typeof text === 'string' && text.length <= 64 ? text : null;
  const reason = state === 'measured'
    ? value.reason === null || value.reason === undefined ? null : boundedText(value.reason) || 'owned-process-partial'
    : boundedText(value.reason) || (state === 'partial' ? 'owned-process-partial' : 'owned-scope-unavailable');
  const counters = plain(value.serviceCounters) ? {
    memoryCurrent: safeBytes(value.serviceCounters.memoryCurrent) ? value.serviceCounters.memoryCurrent : null,
    tasksCurrent: safeBytes(value.serviceCounters.tasksCurrent) ? value.serviceCounters.tasksCurrent : null,
    source: 'caller',
  } : undefined;
  return {
    schemaVersion: 1,
    state,
    reason,
    memoryBytes: safeBytes(value.memoryBytes) ? value.memoryBytes : null,
    summedRssBytes: safeBytes(value.summedRssBytes) ? value.summedRssBytes : null,
    estimatedPrivateBytes: safeBytes(value.estimatedPrivateBytes) ? value.estimatedPrivateBytes : null,
    processes: safeBytes(value.processes) ? value.processes : null,
    taskCount: safeBytes(value.taskCount) ? value.taskCount : null,
    source: boundedText(value.source),
    counterState: value.counterState === 'measured' ? 'measured' : 'unknown',
    rootFallback: false,
    doubleCountRisk: value.doubleCountRisk === true,
    scopeSource: boundedText(value.scopeSource) || 'none',
    scopeCount: safeBytes(value.scopeCount) ? value.scopeCount : 0,
    truncated: value.truncated === true,
    ...(counters ? { serviceCounters: counters } : {}),
  };
}

function normalizeResources(value, { now = Date.now(), maxAgeMs = MAX_AGE_MS } = {}) {
  const host = plain(value?.host) ? value.host : hostIdentity();
  const fail = reason => unknownResources(reason, host, safeBytes(value?.measuredAtMs) ? value.measuredAtMs : null);
  if (!plain(value) || value.schemaVersion !== 2 || !safeBytes(value.measuredAtMs) || value.measuredAtMs > now
      || !plain(value.memory) || !plain(value.cpu) || !plain(value.disk)) return fail('measurement-malformed');
  const ageMs = now - value.measuredAtMs;
  if (ageMs > maxAgeMs) return { ...fail('measurement-stale'), ageMs };
  const memory = value.memory, cpu = value.cpu, disk = value.disk;
  const memoryKnown = safeBytes(memory.effectiveAvailableBytes) && safeBytes(memory.effectiveTotalBytes)
    && memory.effectiveTotalBytes > 0 && memory.effectiveAvailableBytes <= memory.effectiveTotalBytes;
  const cpuKnown = percent(cpu.busyPercent) && percent(cpu.ioWaitPercent)
    && Number.isInteger(cpu.logicalProcessors) && cpu.logicalProcessors > 0
    && finite(cpu.capacityCores) && cpu.capacityCores > 0 && finite(cpu.windowMs)
    && cpu.windowMs >= MIN_CPU_WINDOW_MS && cpu.windowMs <= MAX_CPU_WINDOW_MS;
  const diskKnown = safeBytes(disk.freeBytes) && safeBytes(disk.totalBytes) && disk.totalBytes > 0
    && disk.freeBytes <= disk.totalBytes;
  const linux = host.platform === 'linux';
  const pressureKnown = !linux || plain(value.pressure) && ['cpu', 'memory', 'io'].every(kind =>
    plain(value.pressure[kind]) && plain(value.pressure[kind].some) && finite(value.pressure[kind].some.avg10));
  const result = structuredClone(value);
  result.ageMs = ageMs;
  result.maxAgeMs = maxAgeMs;
  result.memory = memoryKnown ? { ...memory, reason: null } : { ...memory, reason: 'memory-unavailable' };
  result.cpu = cpuKnown ? { ...cpu, reason: null } : { ...cpu, reason: 'cpu-warming-or-unavailable' };
  result.disk = diskKnown ? { ...disk, reason: null } : { ...disk, reason: 'disk-unavailable' };
  result.pressure = pressureKnown ? value.pressure : null;
  result.ownedFootprint = normalizeOwnedFootprint(value.ownedFootprint);
  result.state = memoryKnown && cpuKnown && diskKnown && pressureKnown ? 'available'
    : memoryKnown || cpuKnown || diskKnown ? 'partial' : 'unknown';
  result.reason = result.state === 'available' ? null
    : !pressureKnown ? 'pressure-unavailable' : !memoryKnown ? 'memory-unavailable'
      : !cpuKnown ? 'cpu-warming-or-unavailable' : 'disk-unavailable';
  return result;
}

function sampleGuestResources({
  platform = process.platform,
  readFile = fs.readFileSync,
  statfs = fs.statfsSync,
  cpus = os.cpus,
  freeMemory = os.freemem,
  totalMemory = os.totalmem,
  readDarwinMemory = null,
  folder = process.cwd(),
  procRoot = '/proc',
  cgroupRoot = '/sys/fs/cgroup',
  now = Date.now,
  host = hostIdentity({ platform }),
  previousCpu = null,
  previousAtMs = null,
  ownedFootprint = null,
  ownedCgroupPath = null,
  ownedCgroupPaths = null,
  ownedMainPid = null,
  ownedPids = null,
  footprintOptions = {},
} = {}) {
  const measuredAtMs = now();
  const read = filename => boundedRead(readFile, filename);
  const linux = platform === 'linux';
  const memInfo = linux ? parseMeminfo(read(path.join(procRoot, 'meminfo'))) : null;
  let physicalTotalBytes = memInfo?.totalBytes ?? null;
  let physicalAvailableBytes = memInfo?.availableBytes ?? null;
  if (physicalTotalBytes === null) {
    try { physicalTotalBytes = totalMemory(); } catch { physicalTotalBytes = null; }
  }
  let darwinMem = null;
  if (physicalAvailableBytes === null && platform === 'darwin') {
    if (typeof readDarwinMemory === 'function') {
      try { darwinMem = readDarwinMemory(physicalTotalBytes); } catch { darwinMem = null; }
    } else if (freeMemory === os.freemem) {
      darwinMem = readDarwinVmStat({ totalBytes: physicalTotalBytes });
    }
    if (darwinMem && safeBytes(darwinMem.availableBytes)) {
      physicalAvailableBytes = safeBytes(physicalTotalBytes) && physicalTotalBytes > 0
        ? Math.min(physicalTotalBytes, darwinMem.availableBytes)
        : darwinMem.availableBytes;
    }
  }
  if (physicalAvailableBytes === null) {
    try { physicalAvailableBytes = freeMemory(); } catch { physicalAvailableBytes = null; }
  }
  const cgroup = readCgroup({ platform, procRoot, cgroupRoot, readFile });
  const cgroupAvailable = cgroup ? Math.max(0, cgroup.limitBytes - cgroup.currentBytes) : null;
  const effectiveAvailableBytes = safeBytes(physicalAvailableBytes)
    ? cgroupAvailable === null ? physicalAvailableBytes : Math.min(physicalAvailableBytes, cgroupAvailable) : null;
  const effectiveTotalBytes = safeBytes(physicalTotalBytes)
    ? cgroup?.limitBytes === undefined ? physicalTotalBytes : Math.min(physicalTotalBytes, cgroup.limitBytes) : null;
  const currentCpu = cpuSnapshot({ platform, readFile: filename => read(filename.replace('/proc', procRoot)), cpus });
  const windowMs = previousAtMs === null ? null : measuredAtMs - previousAtMs;
  const cpu = cpuDelta(previousCpu, currentCpu, windowMs) || {
    busyPercent: null, ioWaitPercent: null, logicalProcessors: currentCpu?.logicalProcessors ?? null,
    capacityCores: null, quotaCores: null, cpusetCpus: null, windowMs, source: currentCpu?.source ?? null,
    reason: 'cpu-warming-or-unavailable', counters: currentCpu?.counters ?? null,
  };
  const controlPaths = cgroupControlPaths({ platform, procRoot, cgroupRoot, readFile });
  let quotaText = null, legacyQuotaText = null, legacyPeriodText = null;
  for (const dir of [...controlPaths.v2].reverse()) {
    const value = read(path.join(dir, 'cpu.max'));
    if (value !== null && parseCpuQuota(value, null, null) !== null) { quotaText = value; break; }
  }
  for (const dir of controlPaths.cpu) {
    legacyQuotaText ??= read(path.join(dir, 'cpu.cfs_quota_us'));
    legacyPeriodText ??= read(path.join(dir, 'cpu.cfs_period_us'));
    if (legacyQuotaText !== null && legacyPeriodText !== null) break;
  }
  const quotaCores = parseCpuQuota(quotaText, legacyQuotaText, legacyPeriodText);
  let cpusetText = null;
  for (const dir of [...controlPaths.v2].reverse()) {
    cpusetText = read(path.join(dir, 'cpuset.cpus.effective')) ?? read(path.join(dir, 'cpuset.cpus'));
    if (parseCpuSet(cpusetText) !== null) break;
  }
  if (cpusetText === null) for (const dir of controlPaths.cpuset) {
    cpusetText = read(path.join(dir, 'cpuset.cpus.effective')) ?? read(path.join(dir, 'cpuset.cpus'));
    if (parseCpuSet(cpusetText) !== null) break;
  }
  const cpusetCpus = parseCpuSet(cpusetText);
  const baseCores = currentCpu?.logicalProcessors ?? null;
  const capacityCores = finite(baseCores) ? Math.min(baseCores, quotaCores ?? baseCores, cpusetCpus ?? baseCores) : null;
  cpu.capacityCores = capacityCores;
  cpu.quotaCores = quotaCores;
  cpu.cpusetCpus = cpusetCpus;
  const pressure = pressureSnapshot({ platform, readFile: filename => read(filename.replace('/proc', procRoot)) });
  const disk = diskSnapshot({ folder, statfs });
  const configuredFootprint = plain(ownedFootprint) ? ownedFootprint : {};
  const footprint = readOwnedFootprint({
    ...footprintOptions,
    ...configuredFootprint,
    ...(ownedCgroupPath !== null ? { cgroupPath: ownedCgroupPath } : {}),
    ...(ownedCgroupPaths !== null ? { cgroupPaths: ownedCgroupPaths } : {}),
    ...(ownedMainPid !== null ? { mainPid: ownedMainPid } : {}),
    ...(ownedPids !== null ? { ownedPids } : {}),
    platform, procRoot, cgroupRoot, readFile,
  });
  const raw = {
    schemaVersion: 2, host, state: 'unknown', reason: null, measuredAtMs,
    memory: {
      effectiveAvailableBytes, effectiveTotalBytes, physicalAvailableBytes, physicalTotalBytes,
      cgroup: cgroup ? { limitBytes: cgroup.limitBytes, currentBytes: cgroup.currentBytes,
        availableBytes: cgroupAvailable, source: cgroup.source } : null,
      source: memInfo?.source || darwinMem?.source || 'node:os', reason: null,
    },
    cpu, pressure, disk: disk ? { ...disk, reason: null } : { freeBytes: null, totalBytes: null, source: null, reason: 'disk-unavailable' },
    ownedFootprint: footprint,
  };
  return normalizeResources(raw, { now: measuredAtMs });
}

function createGuestResourceSampler(options = {}) {
  const now = options.now || Date.now;
  let latest = null;
  let earlier = null;
  return function sample() {
    const at = now();
    if (latest && at < latest.at) {
      latest = null;
      earlier = null;
    }
    // The background monitor and a waiting launch can read a few milliseconds apart.
    // Retain a full CPU interval while reading memory, pressure and disk on every call.
    const advance = !latest || at - latest.at >= MIN_CPU_WINDOW_MS;
    const baseline = advance ? latest : earlier;
    const result = sampleGuestResources({ ...options, now: () => at,
      previousCpu: baseline?.cpu || null, previousAtMs: baseline?.at ?? null });
    const counters = result.cpu?.counters;
    if (!Array.isArray(counters) || !counters.length) {
      latest = null;
      earlier = null;
    } else if (advance) {
      earlier = latest;
      latest = { at, cpu: { counters, total: counters.reduce((sum, value) => sum + value, 0),
        idle: counters[3], iowait: counters[4] || 0, logicalProcessors: result.cpu.logicalProcessors,
        source: result.cpu.source } };
    }
    return result;
  };
}

module.exports = Object.freeze({
  MIB, MAX_AGE_MS, MIN_CPU_WINDOW_MS, MAX_CPU_WINDOW_MS, MAX_OWNED_PROCESSES, MAX_OWNED_DEPTH,
  parseMeminfo, parseDarwinVmStat, readDarwinVmStat, parsePsi, parseCpuStat, parseCpuQuota, parseCpuSet, parseLimit, parseUsage,
  normalizePid, parsePidList, parseProcessStatus, readOwnedFootprint,
  readCgroup, cgroupControlPaths, cpuSnapshot, cpuDelta, pressureSnapshot, diskSnapshot, hostIdentity,
  unknownOwnedFootprint, normalizeOwnedFootprint, unknownResources, normalizeResources, sampleGuestResources, createGuestResourceSampler,
});
