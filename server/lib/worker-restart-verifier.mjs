import { LIVE_STATUSES, WAITING_STATUSES } from './contract-recovery-status.mjs';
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
    const queuedForCapacity = Boolean(
      worker.resourceWait === true
      || (leadRecoveryPending && st === 'interrupted' && worker.placement === 'connect' && worker.connectRoute?.kind === 'lead'),
    );
    return {
      alive: false,
      phase: 'pending-recovery',
      queuedForCapacity,
      terminal: false,
      failed: false,
      pid,
      contractId,
      reason: worker.statusLine || st || 'pending_restart_dispatch',
    };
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
  let activeScope = null;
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
          if (!successor && (worker?.resumedFromWorkerId === targetId || worker?.continuedFromWorkerId === targetId || worker?.connectRecoveryOf === targetId)) {
            successor = { lead, worker };
          }
        }
      }
      if (successor && successor.worker.id && successor.worker.id !== targetId) {
        targetId = successor.worker.id;
        continue;
      }
      const nextId = current?.worker?.reattachedBy || current?.worker?.connectRecoveredBy || current?.worker?.supersededBy || null;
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
      if (lead.paused) continue; // its workers go on after /unpause
      for (const worker of lead.workers || []) {
        if (!worker?.id) continue;
        const isLivePlacement = ['local', 'remote', 'connect'].includes(String(worker.placement || ''));
        if (worker.preview || (!isLivePlacement && !worker.restartDispatch)) continue;
        if (st?.execMode === 'preview' && !worker.restartDispatch && worker.placement !== 'connect') continue;
        if (worker.placement === 'connect' && worker.status === 'interrupted') {
          if (worker.reattachedBy || worker.connectRecoveredBy || worker.connectOrphanStoppedAt) continue;
          if (worker.connectRoute?.kind === 'lead') {
            if (!worker.restartDispatch?.pending && !leadHasPendingRecoveryForWorker(lead, worker)) continue;
          } else if (!worker.restartDispatch?.pending && !worker.connectReattach?.pending && !worker.recoveryTerminal) {
            continue;
          }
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
    fresh = false,
  } = {}) {
    if (stopped) return lastReport;
    if (activePromise && !fresh) return activePromise;
    // A manual check may arrive after startup computed its verdict but before its
    // report finished. Wait for that run, then inspect current worker identities.
    // Only join a matching run that began after this request arrived.
    const scope = JSON.stringify([trigger, workerIds, includeFleet, resumeFleetInterrupted]);
    while (activePromise) {
      await activePromise;
      if (stopped) return lastReport;
      if (activePromise && activeScope === scope) return activePromise;
    }

    const run = (async () => {
      const startedAt = new Date(now()).toISOString();
      const trackedIds = collectRecoveringWorkerIds(workerIds);
      tracked.clear();
      settled.clear();
      const retriedSet = new Set();
      const verifiedMap = new Map();
      const identities = new Map();
      function remember(wid, lead, worker) {
        tracked.add(resultKey(lead.id, worker.id));
        identities.set(wid, {
          leadId: lead.id, workerId: worker.id, name: worker.name || worker.id,
          placement: worker.placement || 'local', computerId: worker.computerId || 'local',
          contractId: worker.contractId || worker.restartDispatch?.contractId || null,
        });
      }
      for (const wid of trackedIds) {
        const found = findWorkerEntry(wid);
        if (found) remember(wid, found.lead, found.worker);
      }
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
            // Eviction during a retry must not turn a known failure into a success.
            const identity = identities.get(wid);
            const result = identity && settled.get(resultKey(identity.leadId, identity.workerId));
            if (result && !matchesArchive(identity, result)) {
              unrecoveredWorkers.push({ ...identity, status: 'missing', reason: 'result_identity_changed', attempts: pass });
              continue;
            }
            if (result?.status === 'failed') {
              unrecoveredWorkers.push({ ...identity, status: 'failed', reason: result.failure, attempts: pass });
              continue;
            }
            // Preserve existing supersession semantics when there is no contradictory result.
            verifiedMap.set(wid, { workerId: wid, phase: 'superseded', verifiedAt: new Date(now()).toISOString() });
            continue;
          }
          const { lead, worker } = found;
          remember(wid, lead, worker);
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
              const nextIdHint = worker.reattachedBy || worker.connectRecoveredBy || worker.supersededBy || null;
              const afterRetry = findWorkerEntry(wid) || (nextIdHint ? findWorkerEntry(nextIdHint) : null);
              if (!afterRetry) {
                const identity = identities.get(wid);
                const result = identity && settled.get(resultKey(identity.leadId, identity.workerId));
                if (result && !matchesArchive(identity, result)) {
                  unrecoveredWorkers.push({ ...identity, status: 'missing', reason: 'result_identity_changed', attempts: pass });
                  continue;
                }
                if (result?.status === 'failed') {
                  unrecoveredWorkers.push({ ...identity, status: 'failed', reason: result.failure, attempts: pass });
                  continue;
                }
                verifiedMap.set(wid, { workerId: wid, phase: 'superseded', verifiedAt: new Date(now()).toISOString() });
                continue;
              }
              const { lead: postLead, worker: postWorker } = afterRetry;
              remember(wid, postLead, postWorker);
              const postRetryVerdict = isWorkerAliveState(postWorker, {
                activeLocalWorker: inspectLocalWorker(postWorker.id),
                activeConnectWorker: inspectConnectWorker(postWorker.id),
                leadRecoveryPending: leadHasPendingRecoveryForWorker(postLead, postWorker),
              });
              if (postRetryVerdict.alive || postRetryVerdict.queuedForCapacity) {
                verifiedMap.set(wid, {
                  workerId: postWorker.id,
                  leadId: postLead.id,
                  name: postWorker.name || postWorker.id,
                  placement: postWorker.placement || 'local',
                  computerId: postWorker.computerId || 'local',
                  phase: postRetryVerdict.alive ? postRetryVerdict.phase : 'queued-capacity',
                  pid: postRetryVerdict.pid,
                  contractId: postRetryVerdict.contractId,
                  verifiedAt: new Date(now()).toISOString(),
                });
                continue;
              }
              unrecoveredWorkers.push({
                workerId: postWorker.id,
                leadId: postLead.id,
                name: postWorker.name || postWorker.id,
                placement: postWorker.placement || 'local',
                computerId: postWorker.computerId || 'local',
                contractId: postRetryVerdict.contractId ?? verdict.contractId,
                status: postWorker.status,
                reason: postRetryVerdict.reason || verdict.reason || 'recovery_still_pending_after_retries',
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

        // Offline peers are checked separately. Do not replay all contracts
        // during startup just because one computer is disconnected.
        const unresolved = fleetReport?.unrecoveredContracts;
        const offlineOnly = Boolean(fleetHubBridge?.readRecoveryContract && fleetReport?.hubPid
          && unresolved?.length && unresolved.every(offlineJob));
        const fleetNeedsRetry = Boolean(fleetReport && !fleetReport.ok && !offlineOnly && pass < totalPasses);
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

    activeScope = scope;
    activePromise = run;
    try {
      return await run;
    } finally {
      if (activePromise === run) activePromise = null;
    }
  }

  // Keep historical evidence intact. Doctor's live view should reflect later
  // progress even after a completed worker leaves the lead's bounded history.
  // Retain only identity and outcome for the current verification cohort.
  const tracked = new Set();
  const settled = new Map();
  const resultKey = (leadId, workerId) => JSON.stringify([leadId, workerId]);

  function failureReason(error) {
    const message = String(error || '');
    if (message.startsWith('The selected subscription changed before the worker turn')) return 'subscription_changed';
    if (message.startsWith('Codex did not acknowledge initialize')) return 'driver_start_timeout';
    if (message.startsWith('Codex CLI exited')) return 'driver_exited';
    return 'worker_failed';
  }

  function matchesArchive(identity, worker) {
    return (worker.computerId || 'local') === identity.computerId
      && (worker.placement || 'local') === identity.placement
      && (!identity.contractId || identity.contractId === worker.contractId);
  }

  function observeWorkerResult(result) {
    if (!result?.id || !result.parentLeadId || result.preview) return;
    const key = resultKey(result.parentLeadId, result.id);
    if (!tracked.has(key)) return;
    const { id, finishedAt, status, contractId } = result;
    if (!(Date.parse(finishedAt) >= Date.parse(lastReport?.startedAt))) return;
    if (!TERMINAL_OK_STATUSES.has(status) && !TERMINAL_STOPPED_STATUSES.has(status) && status !== 'failed') return;
    if (settled.has(key) && Date.parse(settled.get(key).finishedAt) > Date.parse(finishedAt)) return;
    settled.set(key, { id, finishedAt, status, contractId, placement: result.placement, computerId: result.computerId, failure: status === 'failed' ? failureReason(result.error) : null });
  }

  // Project current observations over the retained restart report. Do not replay
  // an entire recovery (which can resume work) to check one returning computer.
  const offlineJob = c => c?.reason === 'remote_computer_unreachable'
    && c.status === 'unreachable' && c.computerId && c.contractId;
  let remoteView = null, nextReadAt = 0, cursor = 0, reading = false;
  async function refreshRemoteRecovery() {
    const original = lastReport;
    if (stopped || reading || activePromise || !original.fleet || !fleetHubBridge?.readRecoveryContract) return;
    const fleet = remoteView?.original === original ? remoteView.fleet : original.fleet;
    const pending = fleet.unrecoveredContracts?.filter(offlineJob);
    if (!pending?.length || now() < nextReadAt) return;
    const sameHub = () => {
      const hub = fleetHubBridge.getQuickSummary();
      return hub.running && !hub.hubPidChanged && hub.hubPid && hub.hubPid === fleet.hubPid;
    };
    if (!sameHub()) return;
    const candidate = pending[cursor % pending.length];
    reading = true;
    nextReadAt = now() + 60000;
    cursor++;
    try {
      let result;
      try { result = await fleetHubBridge.readRecoveryContract(candidate.contractId); }
      catch { return; } // A failed read says nothing about this job.
      if (stopped || activePromise || original !== lastReport || !sameHub()
          || result?.contractId !== candidate.contractId || result.computerId !== candidate.computerId
          || result.reachability?.state === 'unreachable') return;
      const status = typeof result.status === 'string' ? result.status.toLowerCase() : '';
      const waiting = WAITING_STATUSES.has(status) || status === 'paused';
      const verified = waiting || LIVE_STATUSES.has(status) || status === 'completed' || status === 'cancelled';
      if (!verified && !['failed', 'interrupted', 'recovery_required', 'stalled', 'quiescent'].includes(status)) return;
      const view = structuredClone(fleet);
      const index = fleet.unrecoveredContracts.indexOf(candidate);
      const record = { contractId: candidate.contractId, computerId: candidate.computerId,
        hubPid: fleet.hubPid, status, checkedAt: new Date(now()).toISOString() };
      if (verified) {
        view.unrecoveredContracts.splice(index, 1);
        view.verifiedContracts.push(record);
        if (waiting) view.waitingContracts.push(record);
      } else {
        view.unrecoveredContracts[index] = { ...record, reason: 'contract_' + status + '_after_reconnect' };
      }
      view.ok = view.unrecoveredContracts.length === 0;
      view.error = view.ok ? null : view.unrecoveredContracts.length + ' Fleet contract(s) did not recover';
      remoteView = { original, fleet: view };
      cursor--;
    } finally {
      reading = false;
    }
  }

  function getCurrentReport() {
    const view = structuredClone(lastReport);
    if (remoteView?.original === lastReport) {
      view.fleet = structuredClone(remoteView.fleet);
      if (view.fleet.ok && !view.unrecoveredWorkers?.length) view.status = 'verified';
    }
    if (!view?.unrecoveredWorkers?.length) return view;
    const leads = new Map((getState?.()?.leads || []).map(lead => [lead.id, lead]));
    view.unrecoveredWorkers = view.unrecoveredWorkers.filter(item => {
      const lead = leads.get(item.leadId);
      if (!lead || !item.workerId) return true;
      const current = lead.workers?.find(worker => worker.id === item.workerId);
      const worker = current || settled.get(resultKey(item.leadId, item.workerId));
      if (!worker || worker.preview || (worker.parentLeadId && worker.parentLeadId !== lead.id) || (current && (
        (current.placement || 'local') !== item.placement || (current.computerId || 'local') !== item.computerId
      ))) return true;
      if (!current && !matchesArchive(item, worker)) return true;
      const verdict = isWorkerAliveState(worker, current ? {
        activeLocalWorker: inspectLocalWorker(worker.id),
        activeConnectWorker: inspectConnectWorker(worker.id),
        leadRecoveryPending: leadHasPendingRecoveryForWorker(lead, worker),
      } : {});
      if (verdict.phase === 'live-preview' || (item.contractId && verdict.contractId !== item.contractId)) return true;
      if (!verdict.alive) {
        if (worker.status !== item.status) {
          item.status = worker.status;
          item.reason = worker.status === 'failed' ? (current ? failureReason(worker.error) : worker.failure) : verdict.phase;
        }
        return true;
      }
      const { status, reason, attempts, ...identity } = item;
      view.verifiedWorkers.push({
        ...identity, phase: verdict.phase, pid: verdict.pid, contractId: verdict.contractId,
        verifiedAt: worker.finishedAt || new Date(now()).toISOString(),
      });
      return false;
    });
    if (!view.unrecoveredWorkers.length && (!view.fleet || view.fleet.ok)) view.status = 'verified';
    return view;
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
    getCurrentReport,
    refreshRemoteRecovery,
    observeWorkerResult,
    getLastReport: () => structuredClone(lastReport),
    stop,
  };
}
