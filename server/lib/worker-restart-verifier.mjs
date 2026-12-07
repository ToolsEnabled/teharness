/**
 * worker-restart-verifier.mjs — Active post-restart worker & Fleet contract recovery verifier.
 *
 * Whenever Doctor, Watchdog, or crash recovery restarts the TEHarness hub OR the Fleet hub,
 * every interrupted/recovering worker (local CLI, remote SSH, ToolsEnabled Connect) and active
 * or waiting Fleet contract must be actively verified back to a healthy live or completed state.
 * Bounded retries recover transient launch/catalog races; truly unrecoverable workers are
 * surfaced explicitly to Doctor, the audit log, and the shared board — never silently dropped.
 */

const TERMINAL_OK_STATUSES = new Set(['done', 'completed']);
const TERMINAL_STOPPED_STATUSES = new Set(['stopped', 'cancelled']);
const PENDING_WAIT_STATUSES = new Set(['waiting-for-resources', 'waiting-for-reset', 'resource-paused', 'connection-lost']);

/**
 * Classify a worker's live post-restart health using both persisted state and live runtime handles.
 */
export function isWorkerAliveState(worker, { activeLocalWorker = null, activeConnectWorker = null, leadRecoveryPending = false } = {}) {
  if (!worker || typeof worker !== 'object') {
    return { alive: false, phase: 'missing', terminal: true, failed: false, pid: null, contractId: null, reason: 'worker_not_found' };
  }
  const st = String(worker.status || '').toLowerCase();
  const pid = Number.isSafeInteger(activeLocalWorker?.pid) && activeLocalWorker.pid > 0 ? activeLocalWorker.pid : null;
  const contractId = worker.contractId || activeConnectWorker?.contractId || worker.restartDispatch?.contractId || null;

  if (TERMINAL_OK_STATUSES.has(st)) {
    return { alive: true, phase: 'terminal-ok', terminal: true, failed: false, pid, contractId, reason: null };
  }
  if (TERMINAL_STOPPED_STATUSES.has(st) && !worker.restartDispatch?.pending) {
    return { alive: true, phase: 'terminal-stopped', terminal: true, failed: false, pid, contractId, reason: null };
  }
  if (st === 'running') {
    const isDemoSeed = !worker.restartDispatch && !['local', 'remote', 'connect'].includes(String(worker.placement || ''));
    if (worker.preview || isDemoSeed) {
      return { alive: true, phase: 'live-preview', terminal: false, failed: false, pid, contractId, reason: null };
    }
    if (worker.placement === 'connect') {
      if (activeConnectWorker && !activeConnectWorker.cancelled && contractId) {
        return { alive: true, phase: 'live-connect', terminal: false, failed: false, pid: null, contractId, reason: null };
      }
      if (activeConnectWorker && !activeConnectWorker.cancelled) {
        return { alive: false, phase: 'starting-connect', terminal: false, failed: false, pid: null, contractId, reason: 'connect_contract_pending' };
      }
      return { alive: false, phase: 'unrecovered', terminal: false, failed: true, pid: null, contractId, reason: 'connect_poller_missing' };
    }
    if (activeLocalWorker?.active && !activeLocalWorker.cancelled) {
      return { alive: true, phase: 'live-local', terminal: false, failed: false, pid, contractId, reason: null };
    }
    return { alive: false, phase: 'unrecovered', terminal: false, failed: true, pid: null, contractId, reason: 'local_worker_handle_missing' };
  }
  if (worker.restartDispatch?.pending || PENDING_WAIT_STATUSES.has(st)
      || (leadRecoveryPending && st === 'interrupted' && worker.placement === 'connect' && worker.connectRoute?.kind === 'lead')) {
    return { alive: false, phase: 'pending-recovery', terminal: false, failed: false, pid, contractId, reason: worker.statusLine || st || 'pending_restart_dispatch' };
  }
  return {
    alive: false,
    phase: 'unrecovered',
    terminal: Boolean(worker.recoveryTerminal || st === 'failed' || st === 'interrupted'),
    failed: true,
    pid,
    contractId,
    reason: worker.error || worker.statusLine || st || 'worker_did_not_restart',
  };
}

export function createWorkerRestartVerifier({
  getState,
  inspectLocalWorker = () => ({ active: false, pid: null }),
  inspectConnectWorker = () => null,
  retryWorker = async () => {},
  fleetHubBridge = null,
  onReport = () => {},
  onAlert = () => {},
  now = () => Date.now(),
  verifyIntervalMs = 750,
  maxVerifyAttempts = 6,
} = {}) {
  let lastReport = {
    status: 'idle',
    trigger: null,
    startedAt: null,
    completedAt: null,
    attempts: 0,
    trackedCount: 0,
    verifiedWorkers: [],
    retriedWorkers: [],
    unrecoveredWorkers: [],
    fleet: null,
  };
  let activePromise = null;
  let stopped = false;
  let sleepTimer = null;
  let sleepResolve = null;

  function sleepBounded(ms) {
    if (stopped || ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      sleepResolve = resolve;
      sleepTimer = setTimeout(() => {
        sleepTimer = null;
        sleepResolve = null;
        resolve();
      }, ms);
    });
  }

  function leadHasPendingRecoveryForWorker(lead, worker) {
    if (!lead || !worker?.id) return false;
    if (lead.inflight?.workerId === worker.id) return true;
    const queue = Array.isArray(lead.queue) ? lead.queue : [];
    if (!queue.length) return false;
    const msgIds = new Set(
      (lead.messages || [])
        .filter((m) => m && m.workerId === worker.id && typeof m.id === 'string')
        .map((m) => m.id),
    );
    return queue.some((item) => item && item.resumeFromMessageId && msgIds.has(item.resumeFromMessageId));
  }

  function findWorkerEntry(workerId) {
    const st = getState?.();
    let targetId = workerId;
    const seen = new Set();
    while (targetId && !seen.has(targetId)) {
      seen.add(targetId);
      let current = null;
      let successor = null;
      for (const lead of st?.leads || []) {
        for (const worker of lead.workers || []) {
          if (!current && worker?.id === targetId) current = { lead, worker };
          if (!successor && (worker?.resumedFromWorkerId === targetId || worker?.continuedFromWorkerId === targetId)) {
            successor = { lead, worker };
          }
        }
      }
      if (successor && successor.worker.id && successor.worker.id !== targetId) {
        targetId = successor.worker.id;
        continue;
      }
      const nextId = current?.worker?.reattachedBy || current?.worker?.connectRecoveredBy || null;
      if (typeof nextId === 'string' && nextId && nextId !== targetId) {
        targetId = nextId;
        continue;
      }
      break;
    }
    for (const lead of st?.leads || []) {
      for (const worker of lead.workers || []) {
        if (worker?.id === targetId) return { lead, worker };
      }
    }
    return null;
  }

  function collectRecoveringWorkerIds(explicitIds = null) {
    if (Array.isArray(explicitIds)) return [...new Set(explicitIds.filter(Boolean))];
    const ids = [];
    const st = getState?.();
    for (const lead of st?.leads || []) {
      for (const worker of lead.workers || []) {
        if (!worker?.id) continue;
        const isLivePlacement = ['local', 'remote', 'connect'].includes(String(worker.placement || ''));
        if (worker.preview || (!isLivePlacement && !worker.restartDispatch)) continue;
        if (st?.execMode === 'preview' && !worker.restartDispatch && worker.placement !== 'connect') continue;
        if (worker.placement === 'connect' && worker.connectRoute?.kind === 'lead' && worker.status === 'interrupted') {
          // Skip Connect lead rows that were already superseded, explicitly stopped as orphans,
          // or are historical interrupted turns with no pending recovery on their lead.
          if (worker.reattachedBy || worker.connectRecoveredBy || worker.connectOrphanStoppedAt) continue;
          if (!worker.restartDispatch?.pending && !leadHasPendingRecoveryForWorker(lead, worker)) continue;
        }
        if (worker.restartDispatch?.pending
          || (worker.placement === 'connect' && worker.contractId && (worker.status === 'running' || worker.status === 'interrupted'))
          || (worker.status === 'running' && isLivePlacement)
          || (worker.status === 'interrupted' && worker.interruptionReason === 'interrupted-by-restart' && (worker.recoveryTerminal || Boolean(worker.restartDispatch)))) {
          ids.push(worker.id);
        }
      }
    }
    return [...new Set(ids)];
  }

  async function verifyAfterRestart({
    trigger = 'hub-restart',
    workerIds = null,
    includeFleet = Boolean(fleetHubBridge?.enabled),
    resumeFleetInterrupted = true,
  } = {}) {
    if (stopped) return lastReport;
    if (activePromise) return activePromise;

    const run = (async () => {
      const startedAt = new Date(now()).toISOString();
      const trackedIds = collectRecoveringWorkerIds(workerIds);
      const retriedSet = new Set();
      const verifiedMap = new Map();
      let unrecoveredWorkers = [];
      let fleetReport = null;
      let attempts = 0;

      lastReport = {
        status: 'verifying',
        trigger,
        startedAt,
        completedAt: null,
        attempts: 0,
        trackedCount: trackedIds.length,
        verifiedWorkers: [],
        retriedWorkers: [],
        unrecoveredWorkers: [],
        fleet: null,
      };

      const totalPasses = Math.max(1, Number(maxVerifyAttempts) || 1);
      for (let pass = 1; pass <= totalPasses; pass += 1) {
        if (stopped) break;
        attempts = pass;
        unrecoveredWorkers = [];
        let pendingCount = 0;

        for (const wid of trackedIds) {
          if (verifiedMap.has(wid)) continue;
          const found = findWorkerEntry(wid);
          if (!found) {
            // Worker row was cleanly superseded/removed after successful continuation; treat as settled unless unverified.
            verifiedMap.set(wid, { workerId: wid, phase: 'superseded', verifiedAt: new Date(now()).toISOString() });
            continue;
          }
          const { lead, worker } = found;
          if (worker.placement === 'connect' && worker.connectRoute?.kind === 'lead'
              && worker.status === 'interrupted' && worker.connectOrphanStoppedAt) {
            verifiedMap.set(wid, { workerId: worker.id, leadId: lead.id, phase: 'terminal-stopped', verifiedAt: new Date(now()).toISOString() });
            continue;
          }
          const activeLocalWorker = inspectLocalWorker(worker.id);
          const activeConnectWorker = inspectConnectWorker(worker.id);
          const leadRecoveryPending = leadHasPendingRecoveryForWorker(lead, worker);
          const verdict = isWorkerAliveState(worker, { activeLocalWorker, activeConnectWorker, leadRecoveryPending });

          if (verdict.alive) {
            verifiedMap.set(wid, {
              workerId: worker.id,
              leadId: lead.id,
              name: worker.name || worker.id,
              placement: worker.placement || 'local',
              computerId: worker.computerId || 'local',
              phase: verdict.phase,
              pid: verdict.pid,
              contractId: verdict.contractId,
              verifiedAt: new Date(now()).toISOString(),
            });
            continue;
          }

          if (verdict.phase === 'pending-recovery' || verdict.phase === 'starting-connect') {
            pendingCount += 1;
            if (worker.restartDispatch?.pending) {
              retriedSet.add(worker.id);
              try { await retryWorker(lead, worker); } catch { /* bounded retry will re-check */ }
            }
            if (pass === totalPasses) {
              unrecoveredWorkers.push({
                workerId: worker.id,
                leadId: lead.id,
                name: worker.name || worker.id,
                placement: worker.placement || 'local',
                computerId: worker.computerId || 'local',
                contractId: verdict.contractId,
                status: worker.status,
                reason: verdict.reason || 'recovery_still_pending_after_retries',
                attempts: pass,
              });
            }
            continue;
          }

          // Unrecovered / failed state.
          unrecoveredWorkers.push({
            workerId: worker.id,
            leadId: lead.id,
            name: worker.name || worker.id,
            placement: worker.placement || 'local',
            computerId: worker.computerId || 'local',
            contractId: verdict.contractId,
            status: worker.status,
            reason: verdict.reason || 'worker_restart_failed',
            attempts: pass,
          });
        }

        if (includeFleet && fleetHubBridge?.enabled && typeof fleetHubBridge.reconcileAfterRestart === 'function') {
          try {
            fleetReport = await fleetHubBridge.reconcileAfterRestart({
              trigger,
              resumeInterrupted: resumeFleetInterrupted,
            });
          } catch (err) {
            fleetReport = {
              ok: false,
              trigger,
              at: new Date(now()).toISOString(),
              hubPid: null,
              error: String(err?.message || err).slice(0, 240),
              verifiedContracts: [],
              resumedContracts: [],
              waitingContracts: [],
              unrecoveredContracts: [],
            };
          }
        }

        const fleetNeedsRetry = Boolean(fleetReport && !fleetReport.ok && pass < totalPasses);
        if (pendingCount === 0 && !fleetNeedsRetry) break;
        if (pass < totalPasses) await sleepBounded(verifyIntervalMs);
      }

      const degraded = unrecoveredWorkers.length > 0 || Boolean(fleetReport && !fleetReport.ok);
      lastReport = {
        status: degraded ? 'degraded' : 'verified',
        trigger,
        startedAt,
        completedAt: new Date(now()).toISOString(),
        attempts,
        trackedCount: trackedIds.length,
        verifiedWorkers: [...verifiedMap.values()],
        retriedWorkers: [...retriedSet],
        unrecoveredWorkers,
        fleet: fleetReport,
      };

      try { await onReport(lastReport); } catch {}
      if (degraded) {
        try { await onAlert(lastReport); } catch {}
      }
      return lastReport;
    })();

    activePromise = run;
    try {
      return await run;
    } finally {
      if (activePromise === run) activePromise = null;
    }
  }

  function stop() {
    stopped = true;
    if (sleepTimer) {
      clearTimeout(sleepTimer);
      sleepTimer = null;
    }
    if (sleepResolve) {
      const r = sleepResolve;
      sleepResolve = null;
      r();
    }
  }

  return {
    verifyAfterRestart,
    getLastReport: () => structuredClone(lastReport),
    stop,
  };
}
