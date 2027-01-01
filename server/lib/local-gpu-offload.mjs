/**
 * local-gpu-offload.mjs — Official Frontier Fleet -> Open Local GPU Slot Offload Manager.
 *
 * Offloads eligible Frontier Fleet turns (both Fleet V6 Hub contracts/graphs and native
 * TEHarness Fleet workers) to live local GPU model servers whenever open local GPU slots
 * are available, and fails open cleanly to Frontier whenever local GPUs are absent or full.
 *
 * Strictly separate from `/auto-rotate-local-frontier #t` (which rotates a standard local
 * lead to a 1-time Frontier turn every #t turns).
 */
import crypto from 'node:crypto';
import { serverAddress } from './model-server.mjs';
import { detectStrictSecretOrAuthRisk } from './fx-contract.mjs';

export const FRONTIER_PROVIDERS = Object.freeze(['claude', 'codex', 'antigravity', 'grok']);
const FRONTIER_PROVIDER_SET = new Set([...FRONTIER_PROVIDERS, 'agy', 'gemini']);

export const DEFAULT_OFFLOAD_LEASE_TTL_MS = 60_000;
const STARTUP_REFLECT_GRACE_MS = 8_000;
const MAX_RESERVE_SLOTS = 256;

export function isFrontierProvider(provider) {
  return FRONTIER_PROVIDER_SET.has(String(provider || '').trim().toLowerCase());
}

export function normalizeOffloadReserveSlots(raw, fallback = 0) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > MAX_RESERVE_SLOTS) return null;
  return n;
}

export function resolveOffloadReserveSlots(offloadPolicy) {
  const n = normalizeOffloadReserveSlots(offloadPolicy?.reserveSlots, 0);
  return n === null ? 0 : n;
}

/**
 * Determines whether Official Local GPU Fleet Offload is active.
 * - mode === "frontier-only" always disables offload.
 * - Explicit boolean offloadPolicy.localGpuOffload governs otherwise.
 * - Migrated states without localGpuOffload default to mode !== "frontier-only".
 */
export function isLocalGpuOffloadEnabled(offloadPolicy) {
  if (!offloadPolicy || typeof offloadPolicy !== 'object') return false;
  const mode = String(offloadPolicy.mode || 'auto').trim().toLowerCase();
  if (mode === 'frontier-only') return false;
  if (typeof offloadPolicy.localGpuOffload === 'boolean') {
    return offloadPolicy.localGpuOffload;
  }
  return mode === 'local-gpu' || mode === 'auto' || mode === 'local-only' || mode === 'teci-local' || mode === 'teci-api';
}

export function normalizeEndpointKey(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  return serverAddress(rawUrl) || rawUrl.trim().replace(/\/+$/, '');
}

/**
 * Evaluates whether a Frontier Fleet turn is eligible to offload to an open local GPU slot.
 * Never offloads:
 *  - when Local GPU Offload is disabled
 *  - high-stakes risk context or strict high-stakes markers
 *  - MicroVM-contained workspaces (fail-closed containment boundary)
 *  - non-frontier leads (local GPU / Ollama / TECI / TE Orch Local leads)
 *  - hidden Fleet Twins or cross-computer reach steps
 *  - remote-pinned computer targets
 */
const SENSITIVE_TOUCHED_FILE_RE = /(?:^|[/\\])(?:\.env(?:\.[^/\\]+)?|id_rsa|id_ed25519|operator-token|vault|[^/\\]*(?:secret|credential|password|apikey|api_key|private[_-]?key)[^/\\]*|[^/\\]+\.(?:pem|key|p12|pfx|jks))$/i;

export function evaluateFrontierFleetOffloadEligibility({
  lead = null,
  offloadPolicy = null,
  activationLayer = null,
  isMicroVm = false,
  isRemote = false,
  isReach = false,
  explicitFrontierOnly = false,
  highStakes = false,
  objective = '',
  touchedFiles = [],
} = {}) {
  if (!isLocalGpuOffloadEnabled(offloadPolicy)) {
    return { eligible: false, reason: 'offload_disabled' };
  }
  if (String(activationLayer?.riskContext || '').trim().toLowerCase() === 'high-stakes') {
    return { eligible: false, reason: 'high_stakes_risk_context' };
  }
  if (highStakes) {
    return { eligible: false, reason: 'high_stakes_task' };
  }
  if (isMicroVm) {
    return { eligible: false, reason: 'microvm_containment' };
  }
  if (isReach) {
    return { eligible: false, reason: 'cross_computer_reach' };
  }
  if (isRemote) {
    return { eligible: false, reason: 'remote_computer_target' };
  }
  if (explicitFrontierOnly) {
    return { eligible: false, reason: 'explicit_frontier_only' };
  }
  if (!lead || typeof lead !== 'object') {
    return { eligible: false, reason: 'missing_lead' };
  }
  if (lead.twinOf || lead.parallelism === 'twin') {
    return { eligible: false, reason: 'fleet_twin_excluded' };
  }
  if ((lead.te?.kind === 'orch' || lead.te?.kind === 'te-orch') && ['local', 'turbo'].includes(String(lead.te?.modelPolicy || '').trim().toLowerCase())) {
    return { eligible: false, reason: 'already_local_policy' };
  }
  if (!isFrontierProvider(lead.provider)) {
    return { eligible: false, reason: 'not_frontier_lead' };
  }
  const cleanTouched = Array.isArray(touchedFiles)
    ? touchedFiles.map((f) => String(f || '').trim()).filter(Boolean)
    : [];
  if (cleanTouched.some((f) => SENSITIVE_TOUCHED_FILE_RE.test(f))) {
    return { eligible: false, reason: 'sensitive_touched_file_frontier_only' };
  }
  if ((typeof objective === 'string' && objective.trim()) || cleanTouched.length > 0) {
    const strictRisk = detectStrictSecretOrAuthRisk({ text: String(objective || ''), touchedFiles: cleanTouched });
    if (strictRisk.failClosed) {
      return { eligible: false, reason: strictRisk.reason || 'strict_risk_fail_closed' };
    }
  }
  return { eligible: true, reason: 'eligible_frontier_fleet_turn' };
}

/**
 * Stateful open-slot ledger for Local GPU Fleet Offload.
 * Prevents concurrent Frontier Fleet bursts from oversubscribing open local GPU slots
 * while respecting live server health readings and releasing immediately on completion.
 */
export function createLocalGpuOffloadManager({
  now = Date.now,
  defaultLeaseTtlMs = DEFAULT_OFFLOAD_LEASE_TTL_MS,
} = {}) {
  // Step 1: Initialize active offload lease state and idempotency cache.

  const leases = new Map(); // leaseId -> record
  const recentEvents = [];
  const MAX_RECENT = 30;

  function prune(ts = now()) {
    for (const [id, lease] of leases.entries()) {
      if (lease.expiresAt <= ts) leases.delete(id);
    }
  }

  function unreflectedLeaseCount(addr, row, ts = now()) {
    const busyNow = Math.max(0, Number(row?.busySlots ?? ((Number(row?.totalSlots) || 0) - (Number(row?.freeSlots) || 0))) || 0);
    const readingAt = Number(row?.readingAt) || 0;
    const preSample = [];
    let postSampleCount = 0;
    for (const lease of leases.values()) {
      if (lease.addr !== addr) continue;
      if (lease.expiresAt <= ts) continue;
      const hasFreshSample = readingAt > 0 && lease.readingAtAtClaim > 0 && readingAt > lease.readingAtAtClaim;
      if (!hasFreshSample) {
        postSampleCount += 1;
      } else {
        preSample.push(lease);
      }
    }
    if (!preSample.length) return postSampleCount;
    let minBaselineBusy = Infinity;
    for (const lease of preSample) {
      if (lease.busyAtClaim < minBaselineBusy) minBaselineBusy = lease.busyAtClaim;
    }
    const reflectedSlots = Math.max(0, busyNow - (Number.isFinite(minBaselineBusy) ? minBaselineBusy : 0));
    const unreflectedPre = Math.max(0, preSample.length - reflectedSlots);
    return postSampleCount + unreflectedPre;
  }

  function rankOpenGpus(localGpus = [], { reserveSlots = 0, ts = now() } = {}) {
    prune(ts);
    const reserve = Math.max(0, Math.trunc(Number(reserveSlots) || 0));
    const rows = [];
    for (const row of Array.isArray(localGpus) ? localGpus : []) {
      if (!row || !row.baseUrl || !row.model) continue;
      const addr = normalizeEndpointKey(row.baseUrl);
      if (!addr) continue;
      const totalSlots = Math.max(1, Math.trunc(Number(row.totalSlots) || 1));
      const reportedFree = Math.max(0, Math.trunc(Number(row.freeSlots) || 0));
      const busySlots = Math.max(0, Math.min(totalSlots, totalSlots - reportedFree));
      const unreflected = unreflectedLeaseCount(addr, { ...row, busySlots }, ts);
      const effectiveFree = Math.max(0, reportedFree - unreflected);
      const openForOffload = Math.max(0, effectiveFree - reserve);
      rows.push({
        ...row,
        addr,
        totalSlots,
        busySlots,
        reportedFree,
        unreflectedLeases: unreflected,
        effectiveFree,
        openForOffload,
      });
    }
    rows.sort((a, b) => (b.openForOffload - a.openForOffload)
      || (b.effectiveFree - a.effectiveFree)
      || ((b.kvFreeRatio ?? 0.5) - (a.kvFreeRatio ?? 0.5)));
    return rows;
  }

  function recordEvent(ev) {
    recentEvents.unshift({ ...ev, at: new Date(now()).toISOString() });
    if (recentEvents.length > MAX_RECENT) recentEvents.length = MAX_RECENT;
  }

  function claimOpenSlot({
    lead = null,
    localGpus = [],
    offloadPolicy = null,
    activationLayer = null,
    kind = 'fleet-v6',
    isMicroVm = false,
    isRemote = false,
    isReach = false,
    explicitFrontierOnly = false,
    highStakes = false,
    objective = '',
    touchedFiles = [],
    leaseTtlMs = defaultLeaseTtlMs,
  } = {}) {
    const elig = evaluateFrontierFleetOffloadEligibility({
      lead,
      offloadPolicy,
      activationLayer,
      isMicroVm,
      isRemote,
      isReach,
      explicitFrontierOnly,
      highStakes,
      objective,
      touchedFiles,
    });
    if (!elig.eligible) {
      return { offload: false, reason: elig.reason };
    }
    const ts = now();
    const reserveSlots = resolveOffloadReserveSlots(offloadPolicy);
    const ranked = rankOpenGpus(localGpus, { reserveSlots, ts });
    if (!ranked.length) {
      return { offload: false, reason: 'no_live_local_gpu' };
    }
    const picked = ranked.find((r) => r.openForOffload > 0);
    if (!picked) {
      return {
        offload: false,
        reason: 'no_open_local_gpu_slots',
        totalLocalGpus: ranked.length,
        totalSlots: ranked.reduce((s, r) => s + r.totalSlots, 0),
        openSlots: ranked.reduce((s, r) => s + r.openForOffload, 0),
      };
    }
    const leaseId = `lgpu_${crypto.randomBytes(8).toString('hex')}`;
    const ttl = Math.max(5_000, Math.min(30 * 60_000, Number(leaseTtlMs) || defaultLeaseTtlMs));
    const lease = {
      id: leaseId,
      addr: picked.addr,
      baseUrl: picked.baseUrl,
      model: picked.model,
      label: picked.label || picked.model,
      leadId: lead?.id || null,
      fromProvider: lead?.provider || null,
      kind,
      claimedAt: ts,
      expiresAt: ts + ttl,
      busyAtClaim: picked.busySlots,
      readingAtAtClaim: Number(picked.readingAt) || 0,
    };
    leases.set(leaseId, lease);
    recordEvent({
      type: 'claimed',
      leaseId,
      leadId: lease.leadId,
      fromProvider: lease.fromProvider,
      model: lease.model,
      kind,
      freeSlotsBefore: picked.effectiveFree,
      freeSlotsAfter: Math.max(0, picked.effectiveFree - 1),
      totalSlots: picked.totalSlots,
    });
    return {
      offload: true,
      leaseId,
      addr: picked.addr,
      baseUrl: picked.baseUrl,
      model: picked.model,
      label: picked.label || picked.model,
      customProvider: picked.customProvider || null,
      freeSlotsBefore: picked.effectiveFree,
      freeSlotsAfter: Math.max(0, picked.effectiveFree - 1),
      totalSlots: picked.totalSlots,
      kvFreeRatio: picked.kvFreeRatio ?? null,
    };
  }

  function releaseSlotDetailed(leaseId, { leadId = null } = {}) {
    if (!leaseId || typeof leaseId !== 'string') return { released: false, forbidden: false, lease: null };
    const lease = leases.get(leaseId) || null;
    if (!lease) return { released: false, forbidden: false, lease: null };
    if (leadId !== null && lease.leadId && lease.leadId !== leadId) {
      return { released: false, forbidden: true, lease: null };
    }
    leases.delete(leaseId);
    return { released: true, forbidden: false, lease };
  }

  function releaseSlot(leaseId, opts = {}) {
    return releaseSlotDetailed(leaseId, opts).released;
  }

  function bindContract(leaseId, { contractId = null, leadId = null } = {}) {
    if (!leaseId || typeof leaseId !== 'string') return { ok: false, forbidden: false, alreadyConfirmed: false, lease: null };
    const lease = leases.get(leaseId) || null;
    if (!lease) return { ok: false, forbidden: false, alreadyConfirmed: false, lease: null };
    if (leadId !== null && lease.leadId && lease.leadId !== leadId) {
      return { ok: false, forbidden: true, alreadyConfirmed: false, lease: null };
    }
    const alreadyConfirmed = Boolean(lease.confirmed);
    lease.confirmed = true;
    if (typeof contractId === 'string' && contractId.trim()) {
      lease.contractId = contractId.trim();
    }
    return { ok: true, forbidden: false, alreadyConfirmed, lease };
  }

  function releaseByContractId(contractId) {
    const clean = typeof contractId === 'string' ? contractId.trim() : '';
    if (!clean) return 0;
    let count = 0;
    for (const [id, lease] of leases.entries()) {
      if (lease.contractId === clean) {
        leases.delete(id);
        count += 1;
      }
    }
    return count;
  }

  function activeLeaseCount() {
    prune();
    return leases.size;
  }

  function snapshot({ localGpus = [], offloadPolicy = null } = {}) {
    const ts = now();
    const reserveSlots = resolveOffloadReserveSlots(offloadPolicy);
    const ranked = rankOpenGpus(localGpus, { reserveSlots, ts });
    const totalSlots = ranked.reduce((s, r) => s + r.totalSlots, 0);
    const busySlots = ranked.reduce((s, r) => s + r.busySlots, 0);
    const openSlots = ranked.reduce((s, r) => s + r.openForOffload, 0);
    const freeSlots = ranked.reduce((s, r) => s + r.effectiveFree, 0);
    return {
      enabled: isLocalGpuOffloadEnabled(offloadPolicy),
      mode: String(offloadPolicy?.mode || 'auto'),
      reserveSlots,
      openSlots,
      freeSlots,
      busySlots,
      totalSlots,
      activeLeases: leases.size,
      liveGpus: ranked.map((r) => ({
        label: r.label || r.model,
        model: r.model,
        freeSlots: r.effectiveFree,
        openSlots: r.openForOffload,
        totalSlots: r.totalSlots,
        ...(r.kvFreeRatio != null ? { kvFreeRatio: r.kvFreeRatio } : {}),
      })),
    };
  }

  function getRecentEvents() {
    return recentEvents.slice(0, 12);
  }

  return Object.freeze({
    claimOpenSlot,
    releaseSlot,
    releaseSlotDetailed,
    bindContract,
    releaseByContractId,
    activeLeaseCount,
    snapshot,
    getRecentEvents,
  });
}
