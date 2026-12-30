'use strict';

// Native admission for customer workers.  It is a queue and a reservation
// protocol, not a provider/account gate and not a fixed worker cap.  Accepted
// work stays in the journal while the computer is under pressure or an
// operator-maintenance hold.  Only bounded operational identifiers and
// counters are written.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const sampler = require('./customer-resource-sampler');
const {openQueueStore, reservationOwner, ownerGone} = require('./customer-resource-queue-store');

const {setTimeout: delay} = require('node:timers/promises');
const MIB = sampler.MIB;
const SCHEMA = 'ai.toolsenabled/customer-resource-admission/v1';
const TIERS = new Set(['free', 'paid', 'family', 'other']);
const WAIT_REASONS = new Set([
  'resource-measurement-unavailable', 'resource-pressure-memory', 'resource-pressure-cpu',
  'resource-pressure-psi', 'resource-pressure-disk', 'recovery-hysteresis',
  'maintenance-hold', 'launch-reservation', 'launch-in-flight', 'launch-outcome-unknown', 'cancelled',
]);
const DEFAULT_POLICY = Object.freeze({
  enabled: true,
  sampleMaxAgeMs: sampler.MAX_AGE_MS,
  healthySamples: 3,
  memoryPressureRatio: 0.12,
  cpuPressurePercent: 92,
  // Linux PSI avg10 values are percentages (0..100), not fractions.
  psiCpuAvg10: 80,
  psiMemoryAvg10: 80,
  psiIoAvg10: 80,
  diskPressureRatio: 0.05,
  intervalMs: 1000,
  defaultLaunchBytes: 128 * MIB,
  defaultLaunchCpuCores: 0.10,
  defaultLaunchDiskBytes: 16 * MIB,
});
const finite = value => typeof value === 'number' && Number.isFinite(value);
const whole = value => Number.isSafeInteger(value) && value >= 0;
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function bounded(value, fallback, min, max) {
  return finite(value) && value >= min && value <= max ? value : fallback;
}

function normalizePolicy(value = {}) {
  const input = plain(value) ? value : {};
  return Object.freeze({
    ...DEFAULT_POLICY,
    enabled: input.enabled !== false,
    sampleMaxAgeMs: bounded(input.sampleMaxAgeMs, DEFAULT_POLICY.sampleMaxAgeMs, 1000, 60_000),
    healthySamples: Math.floor(bounded(input.healthySamples, DEFAULT_POLICY.healthySamples, 2, 10)),
    memoryPressureRatio: bounded(input.memoryPressureRatio, DEFAULT_POLICY.memoryPressureRatio, 0.01, 0.40),
    cpuPressurePercent: bounded(input.cpuPressurePercent, DEFAULT_POLICY.cpuPressurePercent, 50, 99),
    psiCpuAvg10: bounded(input.psiCpuAvg10, DEFAULT_POLICY.psiCpuAvg10, 5, 100),
    psiMemoryAvg10: bounded(input.psiMemoryAvg10, DEFAULT_POLICY.psiMemoryAvg10, 5, 100),
    psiIoAvg10: bounded(input.psiIoAvg10, DEFAULT_POLICY.psiIoAvg10, 5, 100),
    diskPressureRatio: bounded(input.diskPressureRatio, DEFAULT_POLICY.diskPressureRatio, 0.01, 0.40),
    intervalMs: Math.floor(bounded(input.intervalMs, DEFAULT_POLICY.intervalMs, 100, 30_000)),
    defaultLaunchBytes: whole(input.defaultLaunchBytes) ? input.defaultLaunchBytes : DEFAULT_POLICY.defaultLaunchBytes,
    defaultLaunchCpuCores: bounded(input.defaultLaunchCpuCores, DEFAULT_POLICY.defaultLaunchCpuCores, 0.01, 8),
    defaultLaunchDiskBytes: whole(input.defaultLaunchDiskBytes) ? input.defaultLaunchDiskBytes : DEFAULT_POLICY.defaultLaunchDiskBytes,
  });
}

function normalizeTier(value) {
  return TIERS.has(value) ? value : 'other';
}

// The reserve is intentionally a function of the effective limit.  It keeps
// separate OS, desktop and control portions and never applies a fixed 2 GiB
// floor to a small guest.
function reserveForTier(effectiveTotalBytes, tier = 'other') {
  const total = whole(effectiveTotalBytes) && effectiveTotalBytes > 0 ? effectiveTotalBytes : 0;
  const factors = { free: 0.18, paid: 0.12, family: 0.15, other: 0.14 };
  const desktopFactors = { free: 0.055, paid: 0.045, family: 0.05, other: 0.05 };
  const controlFactors = { free: 0.025, paid: 0.02, family: 0.0225, other: 0.0225 };
  const minimum = Math.min(total, 192 * MIB);
  const osBytes = Math.min(total, 2560 * MIB, Math.max(minimum, Math.ceil(total * factors[normalizeTier(tier)])));
  const desktopBytes = Math.min(Math.max(0, total - osBytes), 1024 * MIB, Math.max(Math.min(total, 64 * MIB), Math.ceil(total * desktopFactors[normalizeTier(tier)])));
  const controlBytes = Math.min(Math.max(0, total - osBytes - desktopBytes), 512 * MIB, Math.max(Math.min(total, 32 * MIB), Math.ceil(total * controlFactors[normalizeTier(tier)])));
  const totalBytes = Math.min(total, osBytes + desktopBytes + controlBytes);
  return Object.freeze({ tier: normalizeTier(tier), osBytes, desktopBytes, controlBytes, totalBytes,
    scaledToBytes: total, source: 'effective-memory-tier-function' });
}

function processPrivateBytes(member) {
  if (!plain(member)) return null;
  if (whole(member.privateBytes)) return member.privateBytes;
  if (!whole(member.rssBytes)) return null;
  const shared = whole(member.sharedBytes) ? member.sharedBytes : 0;
  const pageCache = whole(member.pageCacheBytes) ? member.pageCacheBytes : 0;
  return Math.max(0, member.rssBytes - shared - pageCache);
}

// A process group's RSS can include children and page cache.  Prefer private
// bytes and otherwise subtract shared/page-cache bytes once per member; never
// add an aggregate RSS value to its member RSS values.
function estimateProcessGroupCost(group) {
  if (!plain(group)) return null;
  const members = Array.isArray(group.members) ? group.members : [group];
  const costs = members.map(processPrivateBytes);
  if (!costs.length || costs.some(value => value === null)) return null;
  const bytes = costs.reduce((sum, value) => sum + value, 0);
  return whole(bytes) ? Object.freeze({ bytes, cpuCores: finite(group.cpuCores) ? Math.max(0, group.cpuCores) : null,
    diskBytes: whole(group.diskBytes) ? group.diskBytes : null, source: 'measured-process-group-private-bytes' }) : null;
}

function createLaunchCostEstimator({ maxSamples = 32, defaultBytes = DEFAULT_POLICY.defaultLaunchBytes } = {}) {
  const byTier = new Map();
  function observe(tier, group) {
    const measured = estimateProcessGroupCost(group);
    if (!measured) return null;
    const key = normalizeTier(tier);
    const rows = byTier.get(key) || [];
    rows.push(measured);
    while (rows.length > maxSamples) rows.shift();
    byTier.set(key, rows);
    return measured;
  }
  function estimate(tier, explicit = null) {
    const measured = estimateProcessGroupCost(explicit);
    if (measured) return measured;
    const rows = byTier.get(normalizeTier(tier)) || [];
    if (rows.length) {
      const sorted = [...rows].sort((a, b) => a.bytes - b.bytes);
      const row = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
      return Object.freeze({ ...row, source: 'measured-process-group-p95' });
    }
    const total = whole(defaultBytes) ? defaultBytes : DEFAULT_POLICY.defaultLaunchBytes;
    return Object.freeze({ bytes: total, cpuCores: null, diskBytes: null, source: 'tier-cold-start-baseline' });
  }
  return Object.freeze({ observe, estimate, snapshot: () => Object.fromEntries([...byTier].map(([tier, rows]) => [tier, rows.map(row => ({ ...row }))])) });
}

function normalizedSample(value, now, maxAgeMs, { memoryAndDisk = false } = {}) {
  const result = sampler.normalizeResources(value, { now, maxAgeMs });
  if (result?.state === 'available') return result;
  // Max-Ship: memory and disk must be read; a processor or pressure figure that is still warming up is left out.
  return memoryAndDisk && result?.state === 'partial' && result.memory?.reason === null && result.disk?.reason === null ? result : null;
}

function psiMax(sample, kind) {
  return finite(sample?.pressure?.[kind]?.some?.avg10) ? sample.pressure[kind].some.avg10 : null;
}

// maxShip: the user's Max-Ship mode, passed by the host (host-agent-mode.js, fleet-request-facts.js isMaxShip).
// Max-Ship matches standalone Fleet V5/V6 launch admission: no processor-busy or storage-wait hold — only real
// CPU, memory and disk capacity bound it. For Max-Ship the memory floor, memory pressure (PSI memory) and the disk floor still hold a
// launch; processor busy, remaining processor cores and PSI cpu/io do not (the processor is already counted in M,
// fleet-tree-width.js), and a processor figure that is still warming up does not make the reading unusable. Every
// other launch, and the product default, is decided exactly as before.
function capacityDecision({ self, placement = null, tier = 'other', reservedBytes = 0,
  reservedCpuCores = 0, reservedDiskBytes = 0,
  measuredProcessGroup = null, launchCostBytes = null, launchCpuCores = null, launchDiskBytes = null,
  policy = DEFAULT_POLICY, now = Date.now, maxShip = false } = {}) {
  const config = normalizePolicy(policy);
  if (config.enabled === false) return Object.freeze({ admit: true, waitReason: null, code: null, metrics: { disabled: true } });
  const nowValue = typeof now === 'function' ? now() : now;
  const currentNow = finite(nowValue) ? nowValue : Date.now();
  const readings = [self, placement].filter(value => value !== null && value !== undefined);
  const valid = readings.map(value => normalizedSample(value, currentNow, config.sampleMaxAgeMs, { memoryAndDisk: maxShip === true }));
  if (!readings.length || valid.some(value => value === null)) return Object.freeze({ admit: false,
    waitReason: 'resource-measurement-unavailable', code: 'RESOURCE_MEASUREMENT_UNAVAILABLE',
    metrics: { selfState: self?.state || 'missing', placementState: placement?.state || null } });
  const combined = {
    availableMemoryBytes: Math.min(...valid.map(value => value.memory.effectiveAvailableBytes)),
    totalMemoryBytes: Math.min(...valid.map(value => value.memory.effectiveTotalBytes)),
    capacityCores: Math.min(...valid.map(value => value.cpu.capacityCores)),
    busyPercent: Math.max(...valid.map(value => value.cpu.busyPercent)),
    diskFreeBytes: Math.min(...valid.map(value => value.disk.freeBytes)),
    diskTotalBytes: Math.min(...valid.map(value => value.disk.totalBytes)),
    psiCpu: Math.max(...valid.map(value => psiMax(value, 'cpu') ?? 0)),
    psiMemory: Math.max(...valid.map(value => psiMax(value, 'memory') ?? 0)),
    psiIo: Math.max(...valid.map(value => psiMax(value, 'io') ?? 0)),
  };
  const reservation = reserveForTier(combined.totalMemoryBytes, tier);
  const measured = estimateProcessGroupCost(measuredProcessGroup);
  const cost = measured || (whole(launchCostBytes) ? { bytes: launchCostBytes, cpuCores: null, diskBytes: null, source: 'caller-measured-cost' } : null);
  const launchBytes = cost?.bytes ?? config.defaultLaunchBytes;
  const launchCpu = finite(launchCpuCores) ? Math.max(0, launchCpuCores) : cost?.cpuCores ?? config.defaultLaunchCpuCores;
  const launchDisk = whole(launchDiskBytes) ? launchDiskBytes : cost?.diskBytes ?? config.defaultLaunchDiskBytes;
  const diskReserveCapBytes = 16 * 1024 * MIB;
  const diskReserveBytes = Math.min(combined.diskTotalBytes, diskReserveCapBytes, Math.max(64 * MIB, Math.ceil(combined.diskTotalBytes * config.diskPressureRatio)));
  const cpuReserveCores = Math.min(combined.capacityCores, Math.max(0.1, combined.capacityCores * 0.08));
  const availableCpuCores = combined.capacityCores * Math.max(0, 1 - combined.busyPercent / 100);
  const metrics = Object.freeze({ ...combined, reservation, reservedBytes, reservedCpuCores, reservedDiskBytes, launchBytes, launchCpu, launchDisk,
    launchCostSource: cost?.source || 'tier-cold-start-baseline', diskReserveBytes, cpuReserveCores,
    availableCpuCores,
    ownedFootprint: valid[0]?.ownedFootprint || null,
    placementOwnedFootprint: valid[1]?.ownedFootprint || null,
    remainingMemoryBytes: combined.availableMemoryBytes - reservation.totalBytes - reservedBytes - launchBytes,
    remainingDiskBytes: combined.diskFreeBytes - diskReserveBytes - reservedDiskBytes - launchDisk,
    remainingCpuCores: availableCpuCores - cpuReserveCores - reservedCpuCores - launchCpu });
  const memoryPressureFloor = Math.min(combined.totalMemoryBytes * config.memoryPressureRatio, 2 * 1024 * MIB);
  if (combined.availableMemoryBytes < reservation.totalBytes + reservedBytes + launchBytes
      || metrics.remainingMemoryBytes < memoryPressureFloor) return Object.freeze({ admit: false,
    waitReason: 'resource-pressure-memory', code: 'RESOURCE_PRESSURE_MEMORY', metrics });
  if (maxShip === true) {
    if (combined.psiMemory >= config.psiMemoryAvg10)
      return Object.freeze({ admit: false, waitReason: 'resource-pressure-psi', code: 'RESOURCE_PRESSURE_PSI', metrics, maxShip: true });
    if (metrics.remainingDiskBytes < 0 || combined.diskFreeBytes < diskReserveBytes)
      return Object.freeze({ admit: false, waitReason: 'resource-pressure-disk', code: 'RESOURCE_PRESSURE_DISK', metrics, maxShip: true });
    return Object.freeze({ admit: true, waitReason: null, code: null, metrics, maxShip: true });
  }
  if (combined.busyPercent >= config.cpuPressurePercent || metrics.remainingCpuCores < 0) return Object.freeze({ admit: false,
    waitReason: 'resource-pressure-cpu', code: 'RESOURCE_PRESSURE_CPU', metrics });
  if (combined.psiCpu >= config.psiCpuAvg10 || combined.psiMemory >= config.psiMemoryAvg10 || combined.psiIo >= config.psiIoAvg10)
    return Object.freeze({ admit: false, waitReason: 'resource-pressure-psi', code: 'RESOURCE_PRESSURE_PSI', metrics });
  if (metrics.remainingDiskBytes < 0 || combined.diskFreeBytes < diskReserveBytes)
    return Object.freeze({ admit: false, waitReason: 'resource-pressure-disk', code: 'RESOURCE_PRESSURE_DISK', metrics });
  return Object.freeze({ admit: true, waitReason: null, code: null, metrics });
}

function createRecoveryLatch({ healthySamples = 3 } = {}) {
  const target = Math.max(2, Math.min(10, Math.floor(healthySamples)));
  let pressured = false;
  let healthy = 0;
  function observe(decision) {
    if (!decision?.admit) {
      if (decision?.waitReason?.startsWith('resource-pressure-')) { pressured = true; healthy = 0; }
      return pressured && decision?.waitReason === null ? { ...decision, admit: false, waitReason: 'recovery-hysteresis' } : decision;
    }
    if (!pressured) return decision;
    healthy += 1;
    if (healthy < target) return Object.freeze({ ...decision, admit: false, waitReason: 'recovery-hysteresis', code: 'RESOURCE_RECOVERY_HYSTERESIS', recoverySamples: healthy, requiredSamples: target });
    pressured = false; healthy = 0;
    return Object.freeze({ ...decision, recoverySamples: target, recovered: true });
  }
  return Object.freeze({ observe, snapshot: () => ({ pressured, healthy, required: target }) });
}

function identity(value, field) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 256 || /[\u0000-\u001f\u007f]/.test(value))
    throw Object.assign(new Error(`A bounded ${field} is required.`), { code: 'RESOURCE_ID_INVALID' });
  return value;
}

function* readEvents(fsImpl, file) {
  let fd;
  try { fd = fsImpl.openSync(file, 'r'); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  const buffer = Buffer.alloc(65536);
  const decoder = new (require('node:string_decoder').StringDecoder)('utf8');
  const invalid = () => Object.assign(new Error('Resource admission journal is incomplete or corrupt.'), {code:'RESOURCE_JOURNAL_CORRUPT'});
  let tail = '';
  try {
    let n;
    while ((n = fsImpl.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      const lines = (tail + decoder.write(buffer.subarray(0,n))).split('\n');
      tail = lines.pop();
      if (tail.length > 8192) throw invalid();
      for (const line of lines) {
        if (!line.trim()) continue;
        if (line.length > 8192) throw invalid();
        let row;
        try { row = JSON.parse(line); } catch { throw invalid(); }
        if (!plain(row) || row.schema !== SCHEMA || typeof row.type !== 'string') throw invalid();
        yield row;
      }
    }
    if ((tail + decoder.end()).trim()) throw invalid();
  } finally { fsImpl.closeSync(fd); }
}

function createDurableAdmissionQueue({ file, fsImpl = fs, now = Date.now } = {}) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw Object.assign(new Error('A durable resource queue file is required.'), { code: 'RESOURCE_QUEUE_PATH_REQUIRED' });
  const owner = reservationOwner();
  const store = openQueueStore(file, initial => {
    for (const event of readEvents(fsImpl, file)) apply(initial, event);
  });
  const rows = store.rows;
  function apply(table, event) {
    const id = event.requestId;
    if (typeof id !== 'string') return;
    let row = table.get(id);
    if (event.type === 'accepted') row = { requestId: id, jobId: event.jobId, tier: normalizeTier(event.tier), state: 'queued', attempt: 0, waitingReason: null, token: null, effectId: null, launchBytes: null, launchCpuCores: null, launchDiskBytes: null, cancelRequested: false, acceptedAtMs: event.atMs };
    if (!row) return;
    if (event.type === 'wait') { row.waitingReason = WAIT_REASONS.has(event.reason) ? event.reason : 'resource-measurement-unavailable'; row.state = row.state === 'starting' ? row.state : 'queued'; }
    else if (event.type === 'reserved') { row.state = 'starting'; row.token = event.token; row.attempt = event.attempt; row.launchBytes = whole(event.launchBytes) ? event.launchBytes : null; row.launchCpuCores = finite(event.launchCpuCores) ? event.launchCpuCores : null; row.launchDiskBytes = whole(event.launchDiskBytes) ? event.launchDiskBytes : null; row.waitingReason = null; row.owner = event.owner || null; row.dispatched = event.prepareOnly !== true; }
    else if (event.type === 'dispatch' && row.token === event.token) row.dispatched = true;
    else if (event.type === 'uncertain' && row.token === event.token) { row.state = 'unknown'; row.waitingReason = 'launch-outcome-unknown'; }
    else if (event.type === 'released' && row.token === event.token) { row.state = 'queued'; row.token = null; row.launchBytes = null; row.launchCpuCores = null; row.launchDiskBytes = null; row.waitingReason = event.reason || 'launch-reservation'; }
    else if (event.type === 'cancel-requested' && row.state === 'starting') { row.cancelRequested = true; }
    else if (event.type === 'cancelled') { row.state = 'cancelled'; row.token = null; row.waitingReason = 'cancelled'; }
    else if (event.type === 'completed' && (!row.token || row.token === event.token)) { row.state = 'completed'; row.token = null; row.launchBytes = null; row.launchCpuCores = null; row.launchDiskBytes = null; row.effectId = event.effectId || row.effectId; row.waitingReason = null; }
    else if (event.type === 'recovered' && row.state === 'starting') { row.state = 'queued'; row.token = null; row.launchBytes = null; row.launchCpuCores = null; row.launchDiskBytes = null; row.attempt = event.attempt; row.waitingReason = 'launch-reservation'; }
    table.set(id,row);
  }
  function append(event) { apply(rows, {atMs:now(), ...event}); }
  function recoverDeadReservations() {
    for (const row of [...rows.inState('starting')]) {
      if (row.owner && ownerGone(row.owner, owner) !== true) continue;
      if (row.dispatched !== false || !row.owner) {
        append({type:'uncertain', requestId:row.requestId, token:row.token});
      } else if (row.cancelRequested) {
        append({type:'cancelled', requestId:row.requestId});
      } else {
        append({type:'recovered', requestId:row.requestId, attempt:row.attempt});
      }
    }
  }
  function accept({ requestId, jobId, tier = 'other' } = {}) {
    const id = identity(requestId, 'requestId'), job = identity(jobId || requestId, 'jobId');
    const current = rows.get(id);
    if (current) {
      if (current.jobId !== job) throw Object.assign(new Error('A requestId is already bound to another jobId.'), { code: 'RESOURCE_ID_CONFLICT' });
      return current;
    }
    append({ type: 'accepted', requestId: id, jobId: job, tier: normalizeTier(tier) });
    return rows.get(id);
  }
  function firstQueued(isAttached) {
    for (const row of rows.inState('queued'))
      if (!row.cancelRequested && isAttached(row.requestId)) return row;
    return null;
  }
  // ownRow (Max-Ship only): the caller reserves its own queued launch when the reading admits it, instead of waiting
  // for the oldest queued launch of this computer to start first. Accepted work is never dropped or reordered in
  // the journal; only the head-of-line wait is skipped.
  function ownQueued(requestId) {
    const row = requestId === null ? null : rows.get(requestId);
    return row && row.state === 'queued' && !row.cancelRequested ? row : null;
  }
  function reserveNext({ requestId = null, isAttached = () => true, hold = null, prepareOnly = false, ownRow = false, evaluate = () => ({ admit: false, waitReason: 'resource-measurement-unavailable' }) } = {}) {
    recoverDeadReservations();
    const row = (ownRow === true && ownQueued(requestId)) || firstQueued(isAttached);
    if (!row) return { disposition: 'idle', row: null };
    // A caller can execute only its own callback. Older accepted work without
    // an attached callback remains queued until its native dispatcher returns.
    if (requestId !== null && row.requestId !== requestId)
      return { disposition: 'wait', reason: 'queue-order', row: null };
    if (hold) {
      if (row.waitingReason !== 'maintenance-hold') append({ type: 'wait', requestId: row.requestId, reason: 'maintenance-hold' });
      return { disposition: 'wait', reason: 'maintenance-hold', row: rows.get(row.requestId) };
    }
    const decision = evaluate(row);
    if (!decision?.admit) {
      const reason = WAIT_REASONS.has(decision?.waitReason) ? decision.waitReason : 'resource-measurement-unavailable';
      if (row.waitingReason !== reason) append({ type: 'wait', requestId: row.requestId, reason });
      return { disposition: 'wait', reason, decision, row: rows.get(row.requestId) };
    }
    const token = `resource-${crypto.randomUUID()}`;
    append({ type: 'reserved', requestId: row.requestId, token, attempt: row.attempt + 1, owner, prepareOnly,
      launchBytes: whole(decision?.metrics?.launchBytes) ? decision.metrics.launchBytes : null,
      launchCpuCores: finite(decision?.metrics?.launchCpu) ? decision.metrics.launchCpu : null,
      launchDiskBytes: whole(decision?.metrics?.launchDisk) ? decision.metrics.launchDisk : null });
    return { disposition: 'reserved', token, decision, row: rows.get(row.requestId) };
  }
  function beginEffect(requestId, token) {
    const row = rows.get(requestId);
    if (row?.state !== 'starting' || row.token !== token || row.dispatched !== false) return false;
    if (row.cancelRequested) { append({type:'cancelled',requestId}); return false; }
    append({type:'dispatch',requestId,token});
    return true;
  }
  function uncertain(requestId, token) {
    const row = rows.get(requestId);
    if (row?.state === 'starting' && row.token === token) append({type:'uncertain',requestId,token});
  }
  function release(requestId, token, reason = 'launch-reservation') {
    const row = rows.get(requestId);
    if (!row || row.state !== 'starting' || row.token !== token || row.dispatched !== false) return false;
    append({ type: 'released', requestId, token, reason: WAIT_REASONS.has(reason) ? reason : 'launch-reservation' });
    return true;
  }
  function complete(requestId, token, effectId = requestId) {
    const row = rows.get(requestId);
    if (!row) return false;
    if (row.state === 'completed' && row.effectId === effectId) return true;
    if (row.state !== 'starting' || row.token !== token) return false;
    append({ type: 'completed', requestId, token, effectId: identity(effectId, 'effectId') });
    return true;
  }
  function cancel(requestId) {
    const row = rows.get(requestId);
    if (!row || ['completed', 'cancelled', 'unknown'].includes(row.state)) return row || null;
    if (row.state === 'starting') {
      if (!row.cancelRequested) append({ type: 'cancel-requested', requestId });
      return rows.get(requestId);
    }
    append({ type: 'cancelled', requestId });
    return rows.get(requestId);
  }
  function lookup(requestId) {
    recoverDeadReservations();
    return requestId ? rows.get(requestId) : null;
  }
  function status(requestId) {
    const row = lookup(requestId);
    if (requestId && !row) return null;
    const counts = rows.counts();
    return {
      schema: SCHEMA, request: row ? { requestId: row.requestId, jobId: row.jobId, tier: row.tier,
        state: row.state, attempt: row.attempt, waitingReason: row.waitingReason, cancelRequested: row.cancelRequested === true } : null,
      counters: { accepted:Object.values(counts).reduce((sum,n) => sum+n,0), queued:counts.queued || 0,
        starting:counts.starting || 0, completed:counts.completed || 0, cancelled:counts.cancelled || 0,
        unknown:counts.unknown || 0 },
    };
  }
  function reservedBytes(costOf = null) {
    return [...rows.inState('starting')].reduce((sum, row) => {
      const value = typeof costOf === 'function' ? costOf(row) : row.launchBytes;
      return sum + Math.max(0, Number(value) || 0);
    }, 0);
  }
  function reservedCosts() {
    return [...rows.inState('starting')].reduce((sum, row) => ({
      bytes: sum.bytes + (whole(row.launchBytes) ? row.launchBytes : 0),
      cpuCores: sum.cpuCores + (finite(row.launchCpuCores) ? row.launchCpuCores : 0),
      diskBytes: sum.diskBytes + (whole(row.launchDiskBytes) ? row.launchDiskBytes : 0),
    }), { bytes: 0, cpuCores: 0, diskBytes: 0 });
  }
  const atomic = fn => (...args) => store.transaction(() => fn(...args));
  return Object.freeze({file, accept:atomic(accept), reserveNext:atomic(reserveNext), release:atomic(release),
    beginEffect:atomic(beginEffect), uncertain:atomic(uncertain), complete:atomic(complete), cancel:atomic(cancel),
    lookup:atomic(lookup), status:atomic(status), reservedBytes, reservedCosts, rows:() => rows.values(), close:store.close});
}

function readMaintenanceHold({ file, fsImpl = fs } = {}) {
  if (typeof file !== 'string') return null;
  try {
    const body = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
    return plain(body) && typeof body.id === 'string' && body.id ? { id: body.id, active: true } : { id: 'unreadable', active: true };
  } catch (error) {
    return error.code === 'ENOENT' ? null : { id: 'unreadable', active: true };
  }
}

function createNativeResourceGate({
  runtime = null,
  stateRoot = process.env.TESI_RESOURCE_STATE_ROOT || null,
  queueFile = stateRoot ? path.join(stateRoot, 'customer-resource-admission.jsonl') : null,
  maintenanceHold = () => null,
  maintenanceHoldFile = null,
  sampleLocal = sampler.createGuestResourceSampler(),
  samplePlacement = null,
  settings = () => DEFAULT_POLICY,
  now = Date.now,
  fsImpl = fs,
  processGroup = null,
  intervalMs = null,
  sleep = (ms, signal) => delay(ms, undefined, { signal }),
} = {}) {
  if (runtime && !path.isAbsolute(queueFile || stateRoot || ''))
    throw Object.assign(new Error('A managed browser must share its guest Fleet resource state directory.'), {code:'RESOURCE_QUEUE_PATH_REQUIRED'});
  const file = queueFile || (stateRoot ? path.join(stateRoot, 'customer-resource-admission.jsonl') : path.join(process.cwd(), 'customer-resource-admission.jsonl'));
  const config = () => normalizePolicy(settings());
  const queue = createDurableAdmissionQueue({ file, fsImpl, now });
  const costs = createLaunchCostEstimator({ defaultBytes: config().defaultLaunchBytes });
  const latch = createRecoveryLatch({ healthySamples: config().healthySamples });
  let closed = false;
  let last = { self: null, placement: null, decision: null, atMs: null, observedAtMs: null };
  let tickPromise = null;
  const inflight = new Map();
  const shutdown = new AbortController();
  const hold = () => {
    try {
      const value = maintenanceHold();
      return value === true ? { id: 'external', active: true } : value && value.active !== false ? value : null;
    } catch { return { id: 'unreadable', active: true }; }
  };
  const readHold = () => hold() || readMaintenanceHold({ file: maintenanceHoldFile, fsImpl });
  async function refresh() {
    if (tickPromise) return tickPromise;
    tickPromise = (async () => {
      let self;
      try { self = await sampleLocal(); } catch { self = sampler.unknownResources('measurement-failed'); }
      let placement = null;
      if (typeof samplePlacement === 'function') {
        try { placement = await samplePlacement(); } catch { placement = sampler.unknownResources('placement-measurement-failed'); }
        if (plain(placement) && plain(placement.resources)) placement = placement.resources;
      }
      last.self = self; last.placement = placement; last.atMs = now();
      const policy = config();
      const reserved = queue.reservedCosts();
      const estimated = costs.estimate('other', processGroup);
      last.decision = capacityDecision({ self, placement, tier: 'other', reservedBytes: reserved.bytes,
        reservedCpuCores: reserved.cpuCores, reservedDiskBytes: reserved.diskBytes,
        measuredProcessGroup: processGroup, launchCostBytes: estimated.bytes, launchCpuCores: estimated.cpuCores,
        launchDiskBytes: estimated.diskBytes, policy, now });
      last.observedAtMs = null;
      return last;
    })().finally(() => { tickPromise = null; });
    return tickPromise;
  }
  const timerMs = intervalMs === null ? config().intervalMs : intervalMs;
  const timer = timerMs > 0 ? setInterval(() => { void refresh(); }, timerMs) : null;
  timer?.unref?.();
  async function start(spec = {}, operation) {
    if (closed) throw Object.assign(new Error('The customer resource gate is closed.'), { code: 'RESOURCE_GATE_CLOSED' });
    if (typeof operation !== 'function') throw Object.assign(new Error('A worker launch operation is required.'), { code: 'RESOURCE_LAUNCH_CALLER_REQUIRED' });
    const requestId = spec.requestId || spec.sessionId || spec.nodeId;
    const jobId = spec.jobId || spec.objectiveRef || requestId;
    const tier = normalizeTier(spec.tier || spec.productTier || 'other');
    const maxShip = spec.maxShip === true;
    const id = identity(requestId, 'requestId');
    const job = identity(jobId, 'jobId');
    queue.accept({ requestId: id, jobId: job, tier });
    if (inflight.has(id)) return inflight.get(id);
    const signal = spec.signal ? AbortSignal.any([shutdown.signal, spec.signal]) : shutdown.signal;
    let lastReason = null;
    const run = (async () => {
      while (!closed) {
        const row = spec.signal?.aborted ? queue.cancel(id) : queue.lookup(id);
        if (spec.signal?.aborted && row?.state === 'starting') {
          throw Object.assign(new Error('Another process owns the pending launch.'), { code: 'RESOURCE_LAUNCH_IN_FLIGHT' });
        }
        if (row?.state === 'cancelled') throw Object.assign(new Error('The queued worker launch was cancelled.'), { code: 'RESOURCE_LAUNCH_CANCELLED' });
        if (row?.state === 'completed') throw Object.assign(new Error('The worker launch identity already completed; no duplicate effect was started.'), { code: 'RESOURCE_LAUNCH_ALREADY_COMPLETED' });
        if (row?.state === 'unknown') throw Object.assign(new Error('The previous launch needs a native outcome check before another attempt.'), {code:'RESOURCE_LAUNCH_OUTCOME_UNKNOWN'});
        await refresh();
        if (signal.aborted) continue;
        const policy = config();
        const reservation = queue.reserveNext({
          requestId: id, ownRow: maxShip, isAttached: candidate => inflight.has(candidate), hold: readHold(), prepareOnly:true, evaluate: current => {
          const reserved = queue.reservedCosts();
          const estimated = costs.estimate(current.tier, processGroup);
          const raw = capacityDecision({ self: last.self, placement: last.placement, tier: current.tier,
            reservedBytes: reserved.bytes, reservedCpuCores: reserved.cpuCores, reservedDiskBytes: reserved.diskBytes,
            measuredProcessGroup: processGroup, launchCostBytes: estimated.bytes, launchCpuCores: estimated.cpuCores,
            launchDiskBytes: estimated.diskBytes, policy, now, ...(maxShip ? { maxShip: true } : {}) });
          // Max-Ship is decided on its own current reading: memory and disk pressure hold it while they last, and
          // the shared recovery latch (three healthy samples after any processor or storage-wait pressure) does not.
          if (maxShip) return raw;
          // A physical sample may be shared, while reservations can change
          // between callers. Always price the new reservation against current use.
          if (last.observedAtMs === last.atMs && raw.admit)
            return last.decision.admit ? raw : last.decision;
          const observed = latch.observe(raw);
          last.decision = observed;
          last.observedAtMs = last.atMs;
          return observed;
        } });
        if (reservation.disposition === 'reserved') {
          const token = reservation.token;
          if (!queue.beginEffect(id, token)) continue;
          try {
            const result = await operation({ requestId: id, jobId: job, reservationToken: token, capacity: reservation.decision.metrics });
            if (plain(result?.processGroup)) costs.observe(tier, result.processGroup);
            if (!queue.complete(id, token, id))
              throw Object.assign(new Error('The native launch completion could not be retained.'), {code:'RESOURCE_LAUNCH_OUTCOME_UNKNOWN'});
            return result;
          } catch (error) {
            queue.uncertain(id, token);
            throw error;
          }
        }
        if (reservation.reason && reservation.reason !== lastReason) {
          lastReason = reservation.reason;
          spec.onWaiting?.(lastReason);
        }
        try {
          await sleep(Math.max(30, Math.min(timerMs || 250, 1000)), signal);
        } catch (error) {
          if (!signal.aborted) throw error;
        }
      }
      throw Object.assign(new Error('The customer resource gate closed while work was queued.'), { code: 'RESOURCE_GATE_CLOSED' });
    })();
    inflight.set(id, run);
    try { return await run; }
    finally { inflight.delete(id); }
  }
  function cancel(requestId) { return queue.cancel(identity(requestId, 'requestId')); }
  function status(requestId = null) {
    const result = queue.status(requestId);
    return { ...result, waiting: result?.request?.state === 'queued', waitingReason: result?.request?.waitingReason || null,
      capacity: last.decision, recovery: latch.snapshot(), maintenanceHold: Boolean(readHold()) };
  }
  let closing;
  function close() {
    if (closing) return closing;
    closed = true;
    shutdown.abort();
    if (timer) clearInterval(timer);
    closing = Promise.allSettled([...inflight.values(), tickPromise]).then(() => queue.close());
    return closing;
  }
  return Object.freeze({ start, cancel, status, refresh, tick: refresh, snapshot: () => ({ ...last, recovery: latch.snapshot() }), close, queue, costs });
}

module.exports = Object.freeze({ SCHEMA, TIERS, WAIT_REASONS, DEFAULT_POLICY, normalizePolicy, normalizeTier,
  reserveForTier, estimateProcessGroupCost, createLaunchCostEstimator, capacityDecision, createRecoveryLatch,
  createDurableAdmissionQueue, readMaintenanceHold, createNativeResourceGate });
