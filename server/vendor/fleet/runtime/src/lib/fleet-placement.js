'use strict';

// Which computer runs a contract's workers.
//
// Pure function over caller-supplied readings: no I/O, no subprocesses, no
// account/provider selection, no worker preparation. Choosing a computer here
// does not make any resolver prepare a worker there; the destination's own
// native Fleet admission still decides whether it can launch, and keeps every
// refusal it has today for a computer that is not enrolled or not qualified.
//
// chooseEndpoint/readingFromFleetResources/UNKNOWN are the measured-load
// chooser the product already shipped (scripts/choose-endpoint.cjs re-exports
// them, and its mutation tests run against this file). choosePlacement adds the
// product step: the task's demand (standard product effort, or an explicit
// resource class) decides whether the cheapest idle machine or the strongest
// idle machine wins, and it always says why.
//
// Lines tagged "// PROTECTION:<name>" or "// ORDER:<name>" are mutation-tested:
// scripts/test-choose-endpoint.cjs removes each tagged line in turn and
// requires its designated test to fail.

const UNKNOWN = 'unknown';
const osAwareCheck = require('./os-aware-check');
const finite = v => typeof v === 'number' && Number.isFinite(v);
const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const byteCompare = (a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));

function assess(r, floorBytes) {
  const id = plain(r) && typeof r.endpointId === 'string' && r.endpointId.length ? r.endpointId : null;
  const out = reason => ({ endpointId: id, eligible: false, reason });
  if (id === null) return out('ENDPOINT_ID_INVALID'); // PROTECTION:endpoint-id
  if (!finite(r.measuredAtMs) || !finite(r.ageMs) || !finite(r.maxAgeMs) || r.ageMs < 0) return out('AGE_UNKNOWN'); // PROTECTION:age-unknown
  if (r.ageMs > r.maxAgeMs) return out('STALE_AGE_EXCEEDS_MAX'); // PROTECTION:age
  if (!finite(r.cpuBusyPercent) || r.cpuBusyPercent < 0 || r.cpuBusyPercent > 100) return out('CPU_UNKNOWN'); // PROTECTION:cpu
  if (!Number.isInteger(r.logicalProcessors) || r.logicalProcessors < 1) return out('CPU_PROCESSORS_UNKNOWN'); // PROTECTION:cpu-processors
  if (!finite(r.physicalAvailableBytes) || !finite(r.physicalTotalBytes) || r.physicalAvailableBytes < 0 || r.physicalTotalBytes <= 0 || r.physicalAvailableBytes > r.physicalTotalBytes) return out('PHYSICAL_MEMORY_UNKNOWN'); // PROTECTION:memory
  if (r.physicalAvailableBytes <= floorBytes) return out('PHYSICAL_AVAILABLE_AT_OR_BELOW_FLOOR'); // PROTECTION:floor
  return { endpointId: id, eligible: true, reason: 'ELIGIBLE',
    cpuBusyPercent: r.cpuBusyPercent, physicalAvailableBytes: r.physicalAvailableBytes,
    logicalProcessors: r.logicalProcessors,
    // Idle processors actually free right now, not a share. A 16-core host at
    // 50% busy has more capacity left than a 4-core host at 10% busy.
    idleProcessors: Math.round(r.logicalProcessors * (100 - r.cpuBusyPercent)) / 100 };
}

function compare(a, b) {
  if (a.cpuBusyPercent !== b.cpuBusyPercent) return a.cpuBusyPercent - b.cpuBusyPercent; // ORDER:cpu
  if (a.physicalAvailableBytes !== b.physicalAvailableBytes) return b.physicalAvailableBytes - a.physicalAvailableBytes; // ORDER:memory
  return byteCompare(a.endpointId, b.endpointId); // ORDER:id
}

// Heavy work prefers the machine with the most idle processors, then the most
// free memory, then the lowest busy percent, then the id.
function compareCapacity(a, b) {
  if (a.idleProcessors !== b.idleProcessors) return b.idleProcessors - a.idleProcessors; // ORDER:capacity
  if (a.physicalAvailableBytes !== b.physicalAvailableBytes) return b.physicalAvailableBytes - a.physicalAvailableBytes; // ORDER:capacity-memory
  if (a.cpuBusyPercent !== b.cpuBusyPercent) return a.cpuBusyPercent - b.cpuBusyPercent; // ORDER:capacity-cpu
  return byteCompare(a.endpointId, b.endpointId); // ORDER:capacity-id
}

// readings: array of { endpointId, measuredAtMs, ageMs, maxAgeMs,
//   cpuBusyPercent (number | 'unknown'), logicalProcessors,
//   physicalAvailableBytes, physicalTotalBytes }
// memoryFloorBytes: one caller-supplied floor; available must be strictly above it.
// Returns { choice: endpointId | null, reason, assessments }.
function chooseEndpoint(readings, memoryFloorBytes) {
  if (!finite(memoryFloorBytes) || memoryFloorBytes < 0) return { choice: null, reason: 'MEMORY_FLOOR_INVALID', assessments: [] }; // PROTECTION:floor-invalid
  if (!Array.isArray(readings)) return { choice: null, reason: 'READINGS_INVALID', assessments: [] };
  const assessments = readings.map(r => assess(r, memoryFloorBytes));
  const ranked = assessments.filter(a => a.eligible).sort(compare);
  if (!ranked.length) return { choice: null, reason: 'NO_ELIGIBLE_READING', assessments };
  const [win, next] = ranked;
  let reason = 'ONLY_ELIGIBLE_READING';
  if (next) {
    if (win.cpuBusyPercent !== next.cpuBusyPercent) reason = 'LOWEST_CPU_BUSY_PERCENT';
    else if (win.physicalAvailableBytes !== next.physicalAvailableBytes) reason = 'CPU_TIE_MORE_PHYSICAL_AVAILABLE';
    else reason = 'CPU_AND_MEMORY_TIE_ENDPOINT_ID_BYTE_ORDER';
  }
  return { choice: win.endpointId, reason, assessments };
}

// Adapter for the installed Fleet status `resources` block (host-resource-sampler.cjs
// schemaVersion 1). Null counters become explicit unknowns; nothing is borrowed.
// Age is recomputed at the caller's clock so a saved status goes stale honestly.
function readingFromFleetResources(endpointId, resources, nowMs = Date.now()) {
  const res = plain(resources) ? resources : {};
  const cpu = plain(res.cpu) ? res.cpu : {}, mem = plain(res.memory) ? res.memory : {};
  const measured = finite(res.measuredAtMs) ? res.measuredAtMs : UNKNOWN;
  return { endpointId, measuredAtMs: measured,
    ageMs: finite(measured) ? nowMs - measured : UNKNOWN,
    maxAgeMs: finite(res.maxAgeMs) ? res.maxAgeMs : UNKNOWN,
    cpuBusyPercent: finite(cpu.busyPercent) ? cpu.busyPercent : UNKNOWN,
    logicalProcessors: Number.isInteger(cpu.logicalProcessors) ? cpu.logicalProcessors : UNKNOWN,
    physicalAvailableBytes: finite(mem.physicalAvailableBytes) ? mem.physicalAvailableBytes : UNKNOWN,
    physicalTotalBytes: finite(mem.physicalTotalBytes) ? mem.physicalTotalBytes : UNKNOWN };
}

// Standard product effort levels at or above this position accept the cost and
// depth of the strongest machine. Kept as data, checked against
// fleet-product-effort.js PRODUCT_EFFORT_LEVELS by its test.
const HEAVY_EFFORT_POSITION = 0.4;
const EFFORT_POSITIONS = Object.freeze({ low: 0, medium: 0.2, high: 0.4, xhigh: 0.6, max: 0.8, ultra: 1 });
// Under Auto - Fast and Auto - Ultrafast each part goes to the computer with the most free room at that moment,
// whatever level Auto sized it at: a small part would otherwise stay on the busiest computer.
const ROOM_WIDTH_MODES = Object.freeze(['fast', 'ultrafast']);
const RESOURCE_CLASSES = Object.freeze(['ordinary', 'cpu-heavy']);
const DEFAULT_MEMORY_FLOOR_BYTES = 4 * 1024 ** 3;

/** What a contract asks of a computer: its effort, its resource class, workspace computer allowlist, and the memory floor. */
function normalizeAllowedComputerIds(value) {
  if (!Array.isArray(value)) return null;
  const cleaned = value.filter(id => typeof id === 'string' && id.trim().length > 0).map(id => id.trim());
  return Object.freeze([...new Set(cleaned)]);
}

function demandOf(contract, { memoryFloorBytes = DEFAULT_MEMORY_FLOOR_BYTES, rebaseRoots = null, workspaceRoot = null } = {}) {
  const c = plain(contract) ? contract : {};
  const effortValue = typeof c.productEffort === 'string' ? c.productEffort
    : typeof c.userEffort === 'string' ? c.userEffort : null;
  const productEffort = effortValue !== null && Object.hasOwn(EFFORT_POSITIONS, effortValue) ? effortValue : null;
  // constraints is an existing supported contract field, so a request can
  // declare its resource class and workspace allowedComputerIds without any
  // schema change, and both stay visible in the saved contract record.
  const declared = plain(c.constraints) && typeof c.constraints.resourceClass === 'string' ? c.constraints.resourceClass : null;
  const allowedComputerIds = plain(c.constraints) ? normalizeAllowedComputerIds(c.constraints.allowedComputerIds) : null;
  const resourceClass = declared !== null && RESOURCE_CLASSES.includes(declared) ? declared : 'ordinary';
  const heavyEffort = productEffort !== null && EFFORT_POSITIONS[productEffort] >= HEAVY_EFFORT_POSITION;
  const widthMode = typeof c.widthMode === 'string' && ROOM_WIDTH_MODES.includes(c.widthMode) ? c.widthMode : null;
  const platformConstraints = osAwareCheck.placementConstraintsForContract(c, { rebaseRoots, workspaceRoot });
  const compatiblePlatforms = platformConstraints.compatiblePlatforms;
  return Object.freeze({ productEffort, resourceClass,
    ...(allowedComputerIds !== null ? { allowedComputerIds } : {}),
    ...(compatiblePlatforms !== null ? { compatiblePlatforms } : {}),
    ...(compatiblePlatforms !== null && platformConstraints.proseOnly
      ? { proseOnlyPlatform: true, prosePlatformFindings: platformConstraints.findings, ...(platformConstraints.hostBoundProse || platformConstraints.systemBoundProse ? { noCrossOsCapacitySpill: true } : {}), ...(platformConstraints.systemBoundProse ? { systemBoundProse: true } : {}) } : {}),
    heavy: heavyEffort || resourceClass === 'cpu-heavy' || widthMode !== null, // PROTECTION:demand-heavy
    heavyReason: heavyEffort ? 'PRODUCT_EFFORT' : resourceClass === 'cpu-heavy' ? 'RESOURCE_CLASS' : widthMode !== null ? 'FREE_ROOM' : null,
    ...(widthMode !== null ? { widthMode } : {}),
    memoryFloorBytes });
}

/**
 * True when a computer reports that every agent it can carry now is already working: `agents` is
 * { running, capacity }, the count of agents on that computer and how many its own admission would carry at this
 * moment (processor, memory and disk; fleet-tree-width.js computerCapacity). A computer that reports no such
 * figures is not called full: its own admission still decides, as before.
 */
function atCapacity(agents) {
  return plain(agents) && Number.isSafeInteger(agents.running) && Number.isSafeInteger(agents.capacity)
    && agents.capacity >= 1 && agents.running >= agents.capacity;
}

/**
 * The product placement step.
 *
 * computers: [{ computerId, enrolled, reachable, qualified, runtimeRevision,
 *               resources (Fleet status resources block) , refusal, agents }]
 * A computer whose `agents` says it is full (atCapacity) is passed over while another candidate has room: new
 * work spills to a computer that can start it now instead of waiting behind a full one. When every candidate is
 * full the choice is made exactly as before and the work waits where it was placed.
 * Only a computer that is enrolled, reachable and qualified (and inside
 * allowedComputerIds when a workspace scopes its machines) is a candidate; the
 * rest are reported with the reason they were skipped, never silently dropped.
 * localComputerId is a candidate and last-resort fallback ONLY when it is
 * permitted by allowedComputerIds (or when allowedComputerIds is not set).
 */
const LINUX_RUNTIME_MODES = Object.freeze(new Set(['native', 'wsl2', 'vz']));

function rowHasLinuxRuntime(row) {
  if (!plain(row)) return false;
  if (row.linuxRuntimeReady === true) return true;
  const rawMode = row.linuxRuntime ?? row.capabilities?.linuxRuntime ?? row.resources?.capabilities?.linuxRuntime ?? '';
  return LINUX_RUNTIME_MODES.has(String(rawMode || '').trim().toLowerCase());
}

function choosePlacementCore({ computers, localComputerId, demand, nowMs = Date.now(), excluded = [], allowedComputerIds = null, localityPenalties = null } = {}, enforceCompatiblePlatforms = true, attachedFindings = null) {
  const skip = new Map();
  const rows = Array.isArray(computers) ? computers : [];
  const exclude = new Set(Array.isArray(excluded) ? excluded : []);
  const explicitAllowed = normalizeAllowedComputerIds(allowedComputerIds);
  const demandAllowed = plain(demand) && Array.isArray(demand.allowedComputerIds) ? demand.allowedComputerIds : null;
  const effectiveAllowedList = explicitAllowed !== null ? explicitAllowed : demandAllowed;
  const effectiveAllowed = effectiveAllowedList !== null ? new Set(effectiveAllowedList) : null;
  const compatiblePlatformsList = enforceCompatiblePlatforms && plain(demand) && Array.isArray(demand.compatiblePlatforms) ? demand.compatiblePlatforms : null;
  const compatiblePlatforms = compatiblePlatformsList !== null ? new Set(compatiblePlatformsList) : null;
  const rowPlatformOf = row => osAwareCheck.inferPlatformFromComputer(row);
  const rowById = new Map();
  const readings = [];
  for (const row of rows) {
    const id = plain(row) && typeof row.computerId === 'string' && row.computerId ? row.computerId : null;
    if (id === null) continue;
    rowById.set(id, row);
    if (effectiveAllowed !== null && !effectiveAllowed.has(id) && !(typeof row.connectedPairId === 'string' && effectiveAllowed.has(row.connectedPairId))) { skip.set(id, 'OUTSIDE_WORKSPACE'); continue; }
    if (exclude.has(id)) { skip.set(id, 'EXCLUDED_BY_CALLER'); continue; } // PROTECTION:excluded
    if (row.enrolled === false) { skip.set(id, 'NOT_ENROLLED'); continue; } // PROTECTION:enrolled
    if (row.allowWorkers === false) { skip.set(id, 'WORKERS_DISABLED'); continue; }
    if (row.reachable !== true) { skip.set(id, 'UNREACHABLE'); continue; } // PROTECTION:reachable
    if (row.qualified === false) { skip.set(id, typeof row.refusal === 'string' && row.refusal ? row.refusal : 'NOT_QUALIFIED'); continue; } // PROTECTION:qualified
    if (compatiblePlatforms !== null) {
      const rowPlatform = rowPlatformOf(row);
      const linuxVmSatisfies = compatiblePlatforms.has('linux') && rowHasLinuxRuntime(row);
      if (rowPlatform !== null && !compatiblePlatforms.has(rowPlatform) && !linuxVmSatisfies) { skip.set(id, 'PLATFORM_INCOMPATIBLE'); continue; }
    }
    readings.push(readingFromFleetResources(id, row.resources, nowMs));
  }
  const floor = plain(demand) && finite(demand.memoryFloorBytes) ? demand.memoryFloorBytes : DEFAULT_MEMORY_FLOOR_BYTES;
  const heavy = plain(demand) && demand.heavy === true;
  const assessments = readings.map(r => assess(r, floor));
  for (const a of assessments) if (!a.eligible && a.endpointId !== null) skip.set(a.endpointId, a.reason);
  const full = new Set(rows.filter(row => plain(row) && atCapacity(row.agents)).map(row => row.computerId));
  const eligible = assessments.filter(a => a.eligible);
  const open = eligible.filter(a => !full.has(a.endpointId)); // PROTECTION:at-capacity
  // Spill only when some candidate has room. With none, every candidate stays in the ranking.
  const candidates = open.length ? open : eligible;
  const spilledFrom = eligible.filter(a => !candidates.includes(a)).map(a => a.endpointId);
  for (const id of spilledFrom) skip.set(id, 'AT_CAPACITY');
  const rawPenalties = plain(localityPenalties) ? localityPenalties : null;
  const penaltyOf = (id) => {
    if (!rawPenalties || !id) return 0;
    const raw = rawPenalties[id];
    if (!finite(raw) || raw <= 0) return 0;
    return Math.min(200, Math.round(raw * 100) / 100);
  };
  const hasLocalityPenalties = rawPenalties !== null && candidates.some(c => penaltyOf(c.endpointId) > 0);
  const effectiveIdleOf = (a) => Math.round((a.idleProcessors - (penaltyOf(a.endpointId) / 100) * Math.max(1, a.logicalProcessors)) * 100) / 100;
  const compareLocality = (a, b) => {
    const aScore = a.cpuBusyPercent + penaltyOf(a.endpointId);
    const bScore = b.cpuBusyPercent + penaltyOf(b.endpointId);
    if (aScore !== bScore) return aScore - bScore;
    if (a.physicalAvailableBytes !== b.physicalAvailableBytes) return b.physicalAvailableBytes - a.physicalAvailableBytes;
    return byteCompare(a.endpointId, b.endpointId);
  };
  const compareCapacityLocality = (a, b) => {
    const aEff = effectiveIdleOf(a);
    const bEff = effectiveIdleOf(b);
    if (aEff !== bEff) return bEff - aEff;
    if (a.physicalAvailableBytes !== b.physicalAvailableBytes) return b.physicalAvailableBytes - a.physicalAvailableBytes;
    const aScore = a.cpuBusyPercent + penaltyOf(a.endpointId);
    const bScore = b.cpuBusyPercent + penaltyOf(b.endpointId);
    if (aScore !== bScore) return aScore - bScore;
    return byteCompare(a.endpointId, b.endpointId);
  };
  const baseRanked = [...candidates].sort(heavy ? compareCapacity : compare);
  const ranked = hasLocalityPenalties
    ? [...candidates].sort(heavy ? compareCapacityLocality : compareLocality)
    : baseRanked;
  const considered = rows
    .map(row => plain(row) && typeof row.computerId === 'string' ? row.computerId : null)
    .filter(Boolean)
    .map(id => {
      const a = assessments.find(row => row.endpointId === id);
      const rowObj = rowById.get(id);
      const agents = rowObj?.agents;
      const pen = penaltyOf(id);
      const hasLinuxVm = rowHasLinuxRuntime(rowObj);
      return Object.freeze({ computerId: id, eligible: Boolean(a && a.eligible),
        ...(plain(agents) && Number.isSafeInteger(agents.running) && Number.isSafeInteger(agents.capacity)
          ? { agentsRunning: agents.running, agentsCapacity: agents.capacity, atCapacity: full.has(id) } : {}),
        ...(a && a.eligible ? { cpuBusyPercent: a.cpuBusyPercent, idleProcessors: a.idleProcessors,
          physicalAvailableBytes: a.physicalAvailableBytes } : {}),
        ...(pen > 0 ? { localityPenalty: pen } : {}),
        ...(hasLinuxVm ? { linuxRuntimeReady: true } : {}),
        ...(skip.has(id) ? { reason: skip.get(id) } : {}) });
    });
  const record = (computerId, code, detail) => Object.freeze({ computerId, code, reason: detail,
    heavy, productEffort: plain(demand) ? demand.productEffort ?? null : null,
    resourceClass: plain(demand) ? demand.resourceClass ?? 'ordinary' : 'ordinary',
    ...(effectiveAllowedList !== null ? { allowedComputerIds: effectiveAllowedList } : {}),
    ...(compatiblePlatformsList !== null ? { compatiblePlatforms: compatiblePlatformsList } : {}),
    ...(Array.isArray(attachedFindings) && attachedFindings.length > 0 ? { findings: attachedFindings } : {}),
    ...(spilledFrom.length && computerId !== null && !spilledFrom.includes(computerId) ? { spilledFrom: Object.freeze([...spilledFrom]) } : {}),
    memoryFloorBytes: floor, decidedAtMs: nowMs, considered: Object.freeze(considered) });
  if (!ranked.length) {
    const localAllowed = effectiveAllowed === null || (typeof localComputerId === 'string' && effectiveAllowed.has(localComputerId));
    const localRow = rows.find(row => plain(row) && row.computerId === localComputerId);
    const localWorkersAllowed = !localRow || localRow.allowWorkers !== false;
    const localPlatform = localRow ? rowPlatformOf(localRow) : null;
    const localPlatformCompatible = compatiblePlatforms === null || localPlatform === null || compatiblePlatforms.has(localPlatform)
      || (compatiblePlatforms.has('linux') && rowHasLinuxRuntime(localRow));
    if (localAllowed && localWorkersAllowed && localPlatformCompatible && typeof localComputerId === 'string' && localComputerId && !exclude.has(localComputerId)) // PROTECTION:local-fallback
      return record(localComputerId, 'FALLBACK_LOCAL',
        localRow ? `No computer met the measured requirement (${skip.get(localComputerId) || 'NO_ELIGIBLE_READING'}); this computer runs the work.`
          : 'No computer met the measured requirement; this computer runs the work.');
    if ((effectiveAllowed !== null && !localAllowed) || !localPlatformCompatible)
      return record(null, 'WORKSPACE_COMPUTERS_UNAVAILABLE', !localPlatformCompatible
        ? 'No platform-compatible computer attached to this workspace is currently reachable and above the resource floor.'
        : 'No computer attached to this workspace is currently reachable and above the resource floor.');
    return record(null, 'NO_PLACEMENT', 'No computer met the measured requirement and no local computer was supplied.');
  }
  const [win, next] = ranked;
  const localityShifted = hasLocalityPenalties && baseRanked[0] && baseRanked[0].endpointId !== win.endpointId;
  let code = 'ONLY_ELIGIBLE_COMPUTER';
  if (next) {
    if (localityShifted) {
      code = 'LOCALITY_AFFINITY_PREFERRED';
    } else if (heavy) {
      code = win.idleProcessors !== next.idleProcessors ? 'MOST_IDLE_PROCESSORS'
        : win.physicalAvailableBytes !== next.physicalAvailableBytes ? 'CAPACITY_TIE_MORE_PHYSICAL_AVAILABLE'
          : win.cpuBusyPercent !== next.cpuBusyPercent ? 'CAPACITY_TIE_LOWEST_CPU_BUSY_PERCENT'
            : 'CAPACITY_TIE_COMPUTER_ID_BYTE_ORDER';
    } else {
      code = win.cpuBusyPercent !== next.cpuBusyPercent ? 'LOWEST_CPU_BUSY_PERCENT'
        : win.physicalAvailableBytes !== next.physicalAvailableBytes ? 'CPU_TIE_MORE_PHYSICAL_AVAILABLE'
          : 'CPU_AND_MEMORY_TIE_COMPUTER_ID_BYTE_ORDER';
    }
  }
  const baseDetail = heavy
    ? `${demand.heavyReason === 'RESOURCE_CLASS' ? 'CPU-heavy work' : demand.heavyReason === 'FREE_ROOM' ? 'Work spread across computers' : `Effort ${demand.productEffort}`} chose the strongest idle computer: `
      + `${win.idleProcessors} idle of ${win.logicalProcessors} processors, ${win.physicalAvailableBytes} bytes free.`
    : `Ordinary work chose the least busy computer: ${win.cpuBusyPercent}% busy, ${win.physicalAvailableBytes} bytes free.`;
  const detail = localityShifted
    ? `${baseDetail} Preferred for repo/OS locality (penalized remote peer by +${penaltyOf(baseRanked[0].endpointId)}).`
    : baseDetail;
  // A computerId is the identity a machine reports for itself, not a name a person chose; the registry stores no
  // display name on purpose (fleet-computer-registry.js). Every other placement message names no computer either,
  // so this one counts them instead. The ids stay in the record's own fields (computerId, spilledFrom and
  // considered[]), which the product layer maps to whatever that computer is called on screen.
  return record(win.endpointId, code, spilledFrom.length
    ? `${detail} ${spilledFrom.length === 1 ? 'Another computer was' : `${spilledFrom.length} other computers were`} at capacity, so the work went to a computer with room.` : detail);
}

function choosePlacement(opts = {}) {
  const first = choosePlacementCore(opts, true, null);
  const demand = opts?.demand;
  const firstMatchedPlatform = first.computerId !== null && plain(demand) && Array.isArray(demand.compatiblePlatforms)
    && Array.isArray(opts?.computers)
    && (() => {
      const chosen = opts.computers.find(c => plain(c) && (c.computerId === first.computerId || c.id === first.computerId));
      const rawPlat = chosen?.platform || chosen?.os || chosen?.resources?.host?.platform || '';
      const norm = String(rawPlat).trim().toLowerCase();
      const plat = norm.startsWith('win') ? 'win32' : (norm === 'macos' || norm === 'mac' || norm === 'darwin' ? 'darwin' : (norm ? 'linux' : null));
      return Boolean((plat && demand.compatiblePlatforms.includes(plat)) || (demand.compatiblePlatforms.includes('linux') && rowHasLinuxRuntime(chosen)));
    })();
  const firstAtCapacity = first.computerId !== null && Array.isArray(first.considered)
    && first.considered.find(c => c.computerId === first.computerId)?.atCapacity === true;
  const allowCapacitySpill = firstAtCapacity && !demand?.noCrossOsCapacitySpill;
  if ((first.computerId === null || (first.code === 'FALLBACK_LOCAL' && !firstMatchedPlatform) || allowCapacitySpill)
      && plain(demand) && demand.proseOnlyPlatform === true && Array.isArray(demand.compatiblePlatforms)) {
    const rawFindings = Array.isArray(demand.prosePlatformFindings) && demand.prosePlatformFindings.length > 0
      ? demand.prosePlatformFindings
      : [Object.freeze({
          kind: demand.compatiblePlatforms.includes('win32') && !demand.compatiblePlatforms.includes('linux') ? 'windows-prose-path' : 'posix-prose-path',
          code: 'prose-platform-unmatched',
          preferredPlatforms: Object.freeze([...demand.compatiblePlatforms]),
          detail: `No open reachable workspace computer matched [${demand.compatiblePlatforms.join(', ')}]; placed using standard workspace placement.`,
          message: `No open reachable workspace computer matched [${demand.compatiblePlatforms.join(', ')}]; placed using standard workspace placement.`,
        })];
    const fallback = choosePlacementCore(opts, false, Object.freeze([...rawFindings]));
    if (!allowCapacitySpill || (fallback.computerId !== null && fallback.computerId !== first.computerId
        && fallback.considered.find(c => c.computerId === fallback.computerId)?.atCapacity !== true)) {
      return fallback;
    }
  }
  return first;
}

/**
 * D3. The placement decision of a computer that has no registry installed.
 *
 * With no registry there is nothing to measure and nothing to choose between: this
 * computer runs the work, which is what already happened. What was missing was the
 * record of it, so a submit result said nothing at all about where the work was placed
 * and "which computer ran what" had no answer. This states it, in the same shape
 * choosePlacement returns, from the local identity alone: no transport, no measurement,
 * no probe and no wait on the local-only path.
 *
 * `localComputerId` is null only when the local identity itself could not be read; the
 * decision then says so rather than naming a computer it does not know.
 */
function localOnlyPlacement({ localComputerId = null, demand = null, nowMs = Date.now(), reason = null } = {}) {
  const id = typeof localComputerId === 'string' && localComputerId ? localComputerId : null;
  const floor = plain(demand) && finite(demand.memoryFloorBytes) ? demand.memoryFloorBytes : DEFAULT_MEMORY_FLOOR_BYTES;
  return Object.freeze({ computerId: id,
    code: id === null ? 'LOCAL_IDENTITY_UNKNOWN' : 'NO_REGISTRY',
    reason: id === null
      ? `No computer registry is installed and this computer's own identity could not be read (${reason || 'UNKNOWN'}); it runs the work regardless.`
      : `No computer registry is installed, so ${id} — this computer — runs the work; no other computer was considered.`,
    heavy: plain(demand) ? demand.heavy === true : false,
    productEffort: plain(demand) ? demand.productEffort ?? null : null,
    resourceClass: plain(demand) ? demand.resourceClass ?? 'ordinary' : 'ordinary',
    memoryFloorBytes: floor, decidedAtMs: nowMs,
    considered: Object.freeze(id === null ? [] : [Object.freeze({ computerId: id, local: true, reason: 'ONLY_ENROLLED_COMPUTER' })]) });
}

module.exports = Object.freeze({ chooseEndpoint, readingFromFleetResources, UNKNOWN,
  demandOf, choosePlacement, atCapacity, localOnlyPlacement, DEFAULT_MEMORY_FLOOR_BYTES, HEAVY_EFFORT_POSITION, EFFORT_POSITIONS, RESOURCE_CLASSES,
  ROOM_WIDTH_MODES });
