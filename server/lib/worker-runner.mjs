/**
 * worker-runner.mjs — Real multi-computer worker execution, fail-closed preflight,
 * clean local/remote stop, honest preview mode, and strict per-model effort validation.
 *
 * Native execution engine for TEHarness Fleet Standard (`normal` / `twin`) direct parallel workers:
 * integrated directly with existing TEHarness leads, workspaces, Knowledge, TEVault, Computer Cards,
 * per-lead OpenShell containers, MicroVM containment, and connected-computer placement.
 * (Owned strictly inside TEHarness — NEVER modify the canonical external Fleet V4 repository.)
 *
 * A worker in live-cli mode is one real CLI turn with its own objective on any saved computer
 * and folder, launched through the exact same local/SSH driver path as leads.
 *
 * Fail-closed invariants before starting a live worker:
 *   1. Target computer exists and (if remote) answers a read-only SSH probe right now.
 *   2. Target folder exists on that computer.
 *   3. Target vendor's CLI exists on that computer (or BYO Local URL is configured on local).
 *   4. Effort is accepted by the chosen model (never clamped silently).
 *   5. Subscription (if specified) belongs to (vendor, computer) and is usable.
 */
import crypto from 'node:crypto';
import { DEFAULT_TURN_TIMEOUT_SEC, turnTimeoutMs } from './turn-defaults.mjs';

import {
  classifyTaskPlacement,
  confirmOffloadResult,
  buildContractReceipt,
  isSelfContainedSaverTask,
  isStructuredTeciEnvelope,
} from './fx-contract.mjs';
import * as workspaceAssist from './teci-workspace-assist.mjs';
import {
  evaluatePermission,
  isProviderSafetyRefusal,
  killTree,
  scrubSecrets,
} from './safety-guard.mjs';
import {
  createCliDriver,
  DRIVER_SPECS,
} from './engine-drivers.mjs';
import {
  LOCAL_COMPUTER_ID,
  LOCAL_COMPUTER_NAME,
  VENDOR_TO_BIN,
} from './computers.mjs';
import {
  TECI_DEFAULT_EFFORT,
  effectiveEffort,
  effectiveSpeedTier,
  isTeciModel,
  launchModelId,
  normalizeTeciEffort,
} from './model-catalog.mjs';
import { fleetPolicy } from './parallelism.mjs';
import { creditNoticeMatchesModel, stampLimitStoppedReceipt } from './subscription-limits.mjs';
import {
  agyModelCapacityFailure,
  agyModelNotOfferedFailure,
  codexFailure,
  continuationPrompt,
  corruptedSessionFailure,
  failoverRoute,
  makeSubscriptionWait,
  nextSubscriptionModel,
  reportSubscriptionFailure,
  transientProviderFailure,
} from './subscription-continuation.mjs';
import { leadIsPaused, pausedWorkerRefusal } from './lead-pause.mjs';
import { recoveryPrompt, trimWorkerHistory } from './restart-recovery.mjs';
import { createTurnDeadline, WAITING_FOR_APPROVAL, withApprovalNotices } from './approvals.mjs';
import { createResponseAccumulator } from './response-segments.mjs';
import { findBwrapBinary, buildBwrapCliLaunchSpec } from './portal-fence.mjs';
import {
  MICROVM_CONTAINMENT_ERROR,
  MICROVM_FENCE_REQUIRED_ERROR,
  assertMicroVmExecutionTarget,
  isMicroVmWorkspace,
  workspaceMicroVmAgentSandboxDir,
} from './workspace-microvm.mjs';

function nowIso() {
  return new Date().toISOString();
}

/**
 * Honest effort validation against a model catalog entry.
 * Never clamps silently: an effort not in `model.efforts` is refused with 400 `invalid_effort`.
 * Passing `undefined`, `null`, `""`, or `"auto"` selects `model.defaultEffort` (or `null`).
 */
export function validateEffortForModel(model, rawEffort) {
  if (!model) {
    return { ok: false, error: 'invalid_model', message: 'Model was not found in the catalog.' };
  }
  if (rawEffort === undefined || rawEffort === null) {
    return { ok: true, effort: effectiveEffort(model, model?.inferredEffort || null) };
  }
  if (typeof rawEffort !== 'string') {
    return { ok: false, error: 'invalid_effort', message: 'Effort must be a string or null.' };
  }
  const trimmed = rawEffort.trim();
  if (isTeciModel(model)) {
    return { ok: true, effort: normalizeTeciEffort(trimmed, model.defaultEffort || TECI_DEFAULT_EFFORT) };
  }
  if (!trimmed || trimmed.toLowerCase() === 'auto') {
    return { ok: true, effort: effectiveEffort(model, model?.inferredEffort || null) };
  }
  const allowed = Array.isArray(model.efforts) ? model.efforts : [];
  if (allowed.length === 0) {
    return {
      ok: false,
      error: 'invalid_effort',
      message: `${model.label} does not accept an effort setting.`,
    };
  }
  if (!allowed.includes(trimmed)) {
    return {
      ok: false,
      error: 'invalid_effort',
      message: `${model.label} accepts effort: ${allowed.join(', ')}.`,
    };
  }
  return { ok: true, effort: trimmed };
}

const WORKER_VENDOR_ALIASES = Object.freeze({
  agy: 'antigravity',
  gemini: 'antigravity',
  antigravity: 'antigravity',
  claude: 'claude',
  codex: 'codex',
  grok: 'grok',
  ollama: 'ollama',
  local: 'ollama',
  custom: 'ollama',
  teci: 'teci',
  auto: 'auto',
});

function normalizeWorkerVendorAlias(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return WORKER_VENDOR_ALIASES[trimmed.toLowerCase()] || trimmed;
}

export function createWorkerRunner({
  computersStore,
  teloginsStore,
  apiClient,
  instanceProviders,
  resolveModel,
  inferProviderFromModel = null,
  expandLocalPath,
  detectCliOnPath,
  recordObservedMetrics,
  recordRealOffloadOutcome = null,
  getActivationPreset = () => 'auto',
  getOffloadPolicyMode = () => 'auto',
  workerPromptSuffix = () => '',
  getAutoTeciThrottleTier = () => 'full',
  onTeciEscalation = null,
  onTeciSuccess = null,
  recordCliUsage,
  saveState,
  saveStateSync,
  saveBeforeDispatch,
  checkpointProgress,
  trackCli,
  approvalBroker,
  leadIsCurrent,
  isClosing,
  broadcast,
  fullSnapshot,
  store,
  activeDrivers,
  getExecMode,
  getLeadRoute,
  getActPermission,
  getTurnTimeoutSec = () => DEFAULT_TURN_TIMEOUT_SEC,
  getSshCommand,
  availableSubscriptionVendors,
  buildHandoffContext,
  workerPlacementAllowed,
  onWorkerTerminal,
  getFleetPolicy = () => fleetPolicy({}),
  getTeciNodesPolicy = () => ({ savedNodes: 8, effectiveNodes: 0, apiActive: false }),
  onTeciSlotReleased = null,
  fleetBudget = null,
  admit,
  onWorkerNotice,
  onTeloginsChange = null,
  getWorkspaceAllowedAccountIds = () => null,
  buildWorkerCapabilities = null,
  stateDir = null,
  getLeadWorkspace = null,
  getMicroVmMode = () => false,
  getWorkspaceVmStatus = null,
  probeWorkspaceVm = null,
  bwrapEnv = null,
  spawnImpl,
  runImpl,
  resolveCliCommand = null,
  getLeadModelPolicy = null,
  resolveLocalGpuForWorker = null,
  claimLocalGpuOffloadSlot = null,
  releaseLocalGpuOffloadSlot = null,
  promptAuthManager = null,
}) {
  function normalizeWorkerTaint(...items) {
    const sources = new Set();
    let tainted = false;
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      if (item.tainted === true || item.trustLevel === 'untrusted') tainted = true;
      if (Array.isArray(item.untrustedSources)) {
        for (const s of item.untrustedSources) {
          if (typeof s === 'string' && s.trim()) { sources.add(s.trim()); tainted = true; }
        }
      }
    }
    return { tainted, untrustedSources: [...sources], trustLevel: tainted ? 'untrusted' : 'verified' };
  }
  const activeWorkers = new Map(); // workerId -> { leadId, worker, driver, timers, cancelled }

  function getActiveWorkerPids() {
    const pids = [];
    for (const entry of activeWorkers.values()) {
      const pid = typeof entry.driver?.getPid === 'function' ? entry.driver.getPid() : null;
      if (Number.isSafeInteger(pid) && pid > 0) pids.push(pid);
    }
    return pids;
  }

  function getActiveWorkerStatus(id) {
    const entry = activeWorkers.get(id);
    if (!entry) return { active: false, pid: null, cancelled: false, resourceBound: false };
    const pid = typeof entry.driver?.getPid === 'function' ? entry.driver.getPid() : null;
    return {
      active: !entry.releasingSlot && !entry.cancelled,
      pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null,
      cancelled: Boolean(entry.cancelled),
      resourceBound: Boolean(entry.resourceBound),
    };
  }

  function releaseWorkerSlot(workerId, entry) {
    entry.releasingSlot = true;
    // Stop acknowledges the cleanup request. Process exit separately releases capacity.
    if ([...(entry.processes || [])].some((proc) => proc.exitCode == null && proc.signalCode == null)) return;
    if (activeWorkers.get(workerId) !== entry) return;
    activeWorkers.delete(workerId);
    entry.release?.();
  }

  function trackWorkerProcess(workerId, entry, proc) {
    const processes = entry.processes ??= new Set();
    processes.add(proc);
    const exited = () => {
      proc.off('exit', exited);
      proc.off('close', exited);
      processes.delete(proc);
      if (entry.releasingSlot) releaseWorkerSlot(workerId, entry);
    };
    proc.once('exit', exited);
    proc.once('close', exited);
  }

  function clearWorkerTimers(entry) {
    if (!entry) return;
    entry.deadline?.close();
    for (const t of entry.timers) clearTimeout(t);
    entry.timers.clear();
  }

  async function stopWorker(lead, workerId, reason = 'Stopped by operator', { silent = false, restart = false, pressure = false } = {}) {
    const worker = (lead?.workers || []).find((w) => w.id === workerId) || null;
    const occupied = activeWorkers.get(workerId);
    const entry = occupied?.releasingSlot ? null : occupied || null;
    if ((!worker && !entry) || (entry && entry.leadId !== lead?.id)) {
      return { ok: false, status: 404, error: 'worker_not_found', message: 'No worker with that id on this lead.' };
    }
    const targetWorker = worker || entry.worker;
    const explicit = !silent && !pressure;
    if (entry?.stopping) {
      if (explicit && !entry.stopping.explicit) {
        const previous = targetWorker.placement === 'remote' ? { ...targetWorker } : null;
        // An operator may stop a worker while a pressure-triggered cleanup is pending.
        if (targetWorker.status === 'resource-paused') {
          targetWorker.status = 'stopped';
          targetWorker.statusLine = reason;
          targetWorker.error = reason;
          delete targetWorker.restartDispatch;
        }
        const saved = persistStop();
        if (!saved && previous) return restoreRemoteStop(targetWorker, previous);
        entry.stopping.explicit = true;
        entry.stopping.saved = saved;
      }
      return entry.stopping.done;
    }
    const request = { explicit, saved: true };
    if (entry) entry.stopping = request;
    request.done = finishStop(lead, targetWorker, entry, reason, request, { restart, pressure });
    return request.done;
  }

  function persistStop() {
    try { return saveStateSync(); } catch { return false; }
  }

  function restoreRemoteStop(worker, previous) {
    for (const key of Object.keys(worker)) {
      if (!Object.hasOwn(previous, key)) delete worker[key];
    }
    Object.assign(worker, previous);
    return { ok: false, status: 503, error: 'worker_stop_not_saved', stopped: false, workerId: worker.id, worker,
      message: 'Could not save the remote worker stop. Try again when storage is available.' };
  }

  async function finishStop(lead, targetWorker, entry, reason, request, { restart, pressure }) {
    const workerId = targetWorker.id;
    let stopped = Boolean(entry);
    const pid = entry?.driver?.getPid?.();
    const killedPid = Number.isSafeInteger(pid) && pid > 0 ? pid : null;
    const previous = request.explicit && targetWorker.placement === 'remote' ? { ...targetWorker } : null;
    let remoteStop = null;

    if (!restart && !pressure && targetWorker?.restartDispatch?.pending) {
      targetWorker.restartDispatch = { ...targetWorker.restartDispatch, pending: false };
      stopped = true;
    }

    let terminalized = false;
    if (targetWorker && (['running', 'waiting-for-reset'].includes(targetWorker.status)
        || (!restart && stopped && targetWorker.dispatchSource === 'lead' && targetWorker.status === 'interrupted'))) {
      delete targetWorker.subscriptionWait;
      stopped = true;
      const elapsedSec = entry?.startedAt
        ? Number(Math.max(0.05, (Date.now() - entry.startedAt) / 1000).toFixed(2))
        : targetWorker.elapsedSec;
      targetWorker.status = pressure ? 'resource-paused' : 'stopped';
      if (pressure && targetWorker.restartDispatch) {
        targetWorker.restartDispatch.pending = targetWorker.restartDispatch.attempt < 1;
        targetWorker.statusLine = reason;
      } else {
        delete targetWorker.restartDispatch;
      }
      if (targetWorker.placement === 'remote') {
        targetWorker.remoteRecovery = {
          lostAt: nowIso(), ...targetWorker.remoteLease, lastStop: null,
        };
      }
      targetWorker.elapsedSec = elapsedSec;
      targetWorker.error = reason;
      if (targetWorker.approvalNotices?.length) {
        targetWorker.output = withApprovalNotices(targetWorker.output, targetWorker);
      }
      targetWorker.remoteStop = remoteStop;
      targetWorker.checks = [...(Array.isArray(targetWorker.checks) ? targetWorker.checks : []), { name: 'stopped', pass: false }];
      targetWorker.logs = [...targetWorker.logs, `[stop] ${reason}`];
      targetWorker.receipt = {
        ...buildContractReceipt({
          id: `fc_${targetWorker.id}`,
          title: targetWorker.role,
          placement: `${targetWorker.computerName || LOCAL_COMPUTER_NAME} · ${targetWorker.folder || ''}`.trim(),
          checks: targetWorker.checks,
          offloaded: false,
          savedTokensK: 0,
          elapsedSec,
          failClosed: Boolean(targetWorker.failClosed),
          mode: targetWorker.mode || 'ACT',
          apiStatus: apiClient.getApiStatus(),
        }),
        status: 'stopped',
        stopped: true,
        remoteStop,
      };
      terminalized = true;
      if (!restart && !request.explicit) saveState();
    }

    const stoppedDeferred = !pressure && ['waiting-for-resources', 'connection-lost', 'resource-paused'].includes(targetWorker.status);
    if (stoppedDeferred) {
      targetWorker.status = 'stopped';
      targetWorker.statusLine = reason;
      targetWorker.error = reason;
      delete targetWorker.restartDispatch;
      stopped = true;
    }
    // A restart must see the operator's intent even if external cleanup is still waiting.
    // A remote stop needs a durable lease and intent before any network action.
    // A local process can still be cancelled on a failed write and its receipt retried.
    if (request.explicit && (stopped || targetWorker.status === 'stopped')) request.saved = persistStop();
    if (!request.saved && previous) {
      if (entry) delete entry.stopping;
      return restoreRemoteStop(targetWorker, previous);
    }
    if (stoppedDeferred) onWorkerTerminal(lead, targetWorker);
    if (entry) {
      entry.cancelled = true;
      clearWorkerTimers(entry);
      if (entry.driver) {
        const driver = entry.driver;
        if (!entry.stopCleanup) {
          approvalBroker.expireDriver(driver, 'worker-stopped');
          // Keep the driver's own remote lease cleanup and pressure-stop ordering.
          if (killedPid && !pressure) killTree(killedPid, { graceMs: 1200 });
          activeDrivers.delete(driver);
          entry.stopCleanup = Promise.resolve(entry.cleaning || driver.close({ waitForExit: request.explicit })).catch(() => null);
        }
        const stopRes = await entry.stopCleanup;
        remoteStop = stopRes?.remoteStop || null;
      }
      releaseWorkerSlot(workerId, entry);
    }

    if (terminalized) {
      targetWorker.remoteStop = remoteStop;
      targetWorker.receipt.remoteStop = remoteStop;
      if (remoteStop) {
        targetWorker.logs.push(`[stop] Remote cleanup: ${remoteStop.result}`);
        if (['clean', 'not-started'].includes(remoteStop.result)) delete targetWorker.remoteRecovery;
        else if (targetWorker.remoteRecovery) targetWorker.remoteRecovery.lastStop = remoteStop.result;
      }
      if (!pressure || request.explicit) onWorkerTerminal(lead, targetWorker);
    }
    if (pressure && stopped && !request.explicit) {
      const drvUsage = entry?.driver?.getUsage();
      if (drvUsage && (drvUsage.inputTokens || drvUsage.outputTokens || drvUsage.cachedTokens)) {
        targetWorker.usage = drvUsage;
        recordCliUsage(lead, drvUsage, targetWorker.provider);
      }
      const next = targetWorker.restartDispatch?.pending ? ' It will retry when memory returns.' : '';
      onWorkerNotice(lead, targetWorker, 'worker_resource_paused', `${reason}.${next}`);
      if (!targetWorker.restartDispatch?.pending) {
        targetWorker.recoveryTerminal = true;
        onWorkerTerminal(lead, targetWorker);
      }
    }
    if (stopped) {
      store.appendEvent({
        type: 'worker_stopped',
        leadId: lead?.id || entry?.leadId || null,
        workerId,
        computerId: targetWorker?.computerId || LOCAL_COMPUTER_ID,
        killedPid,
        remoteStop,
        detail: reason,
      });
    }
    if (request.explicit && stopped) {
      request.saved = persistStop();
      broadcast('state');
    } else if (stopped && pressure) {
      try {
        await saveBeforeDispatch();
      } catch (err) {
        return { ok: false, status: 503, error: 'worker_stop_not_saved', message: err.message };
      }
      broadcast('state');
    }

    if (!request.saved) return {
      ok: false, status: 503, error: 'worker_stop_not_saved',
      message: 'The stop request was applied, but its latest state could not be saved. Retry Stop after restoring the state folder.',
      stopped: true, workerId, killedPid, remoteStop: targetWorker.remoteStop, worker: targetWorker,
    };
    return {
      ok: true,
      stopped,
      workerId,
      killedPid,
      remoteStop: remoteStop || targetWorker.remoteStop || null,
      worker: targetWorker,
    };
  }

  async function stopAllForLead(lead, reason = 'Lead closed') {
    const ids = new Set(lead.workers.filter((w) => w.subscriptionWait).map((w) => w.id));
    for (const [wid, entry] of activeWorkers) {
      if (entry.leadId === lead.id) ids.add(wid);
    }
    for (const wid of ids) {
      await stopWorker(lead, wid, reason, { silent: true }).catch(() => {});
    }
  }

  async function stopAll(reason = 'Server shutting down') {
    const entries = [...activeWorkers.entries()];
    await Promise.all(entries.map(([wid, entry]) =>
      stopWorker({ id: entry.leadId, workers: [entry.worker] }, wid, reason, { silent: true, restart: true }).catch(() => {})));
  }

  async function shedNewestWorker(computerId, leadById) {
    const candidates = [...activeWorkers.values()].filter((entry) => entry.resourceBound && !entry.cancelled
      && entry.worker.computerId === computerId && !entry.worker.waitingForApproval);
    const newest = candidates.at(-1);
    const lead = newest && leadById(newest.leadId);
    if (!lead) return false;
    const reason = `Paused ${newest.worker.name} because memory stayed below 3% on ${newest.worker.computerName}`;
    await stopWorker(lead, newest.worker.id, reason, { pressure: true });
    return true;
  }

  async function dispatchWorker(lead, body = {}, { retained = null, previousWorker = null, fallbackWorker = null, delegation = null } = {}) {
    if (leadIsPaused(lead)) return pausedWorkerRefusal();
    const recovered = previousWorker?.dispatchSource === 'lead' ? previousWorker : null;
    const queuedWorker = previousWorker?.status === 'waiting-for-resources' ? previousWorker : null;
    const continuing = retained || recovered || queuedWorker || fallbackWorker;
    const wait = retained?.subscriptionWait;
    if (wait && activeWorkers.has(retained.id)) return null;
    const parentRoute = previousWorker ? previousWorker.parentRoute : (retained?.parentRoute ?? getLeadRoute(lead));
    const chooseByPriority = wait?.chooseByPriority === true;
    const rawBodyProvider = normalizeWorkerVendorAlias(body.provider);
    const inferredModelProvider = (!rawBodyProvider || rawBodyProvider === 'auto')
      && typeof body.model === 'string' && body.model.trim()
      && typeof inferProviderFromModel === 'function'
      ? (() => {
          const cand = normalizeWorkerVendorAlias(inferProviderFromModel(body.model) || '');
          return cand && cand !== 'teci' && cand !== 'te' && instanceProviders[cand] ? cand : '';
        })()
      : '';
    const effectiveBodyProvider = (rawBodyProvider && rawBodyProvider !== 'auto')
      ? rawBodyProvider
      : (inferredModelProvider || rawBodyProvider);
    const leadModelPolicy = String(
      body.modelPolicy
      ?? (typeof getLeadModelPolicy === 'function' ? getLeadModelPolicy(lead) : null)
      ?? lead?.te?.modelPolicy
      ?? ''
    ).trim().toLowerCase();
    const isLocalOnlyPolicy = leadModelPolicy === 'local';
    let resolvedLocalGpu = isLocalOnlyPolicy && typeof resolveLocalGpuForWorker === 'function'
      ? resolveLocalGpuForWorker({ lead, computerId: body.computerId || lead.computerId || LOCAL_COMPUTER_ID, requestedModel: body.model || null })
      : null;
    let localGpuOffloadLease = null;
    let localGpuOffloadOwned = false;
    const releaseOffloadLeaseOnce = () => {
      if (!localGpuOffloadLease?.leaseId) return;
      const lid = localGpuOffloadLease.leaseId;
      localGpuOffloadLease = null;
      if (typeof releaseLocalGpuOffloadSlot === 'function') {
        try { releaseLocalGpuOffloadSlot(lid); } catch { /* lease already released or expired */ }
      }
    };
    try {
    if (isLocalOnlyPolicy) {
      const fallbackLocalUrl = teloginsStore.getByoLocalUrl();
      if (resolvedLocalGpu && resolvedLocalGpu.wait === true) {
        return {
          ok: false,
          status: 503,
          wait: true,
          error: 'local_wait_no_capacity',
          message: resolvedLocalGpu.message || 'Waiting for an open local GPU slot (TE Orch Local never falls back to Frontier).',
        };
      }
      if (!resolvedLocalGpu?.baseUrl && !fallbackLocalUrl) {
        return {
          ok: false,
          status: 503,
          wait: true,
          error: 'local_wait_no_capacity',
          message: 'No live local GPU is available (TE Orch Local never falls back to Frontier).',
        };
      }
    }
    const origVendorChoice = isLocalOnlyPolicy ? 'ollama' : (retained?.vendorChoice || effectiveBodyProvider || lead.provider);
    const execMode = getExecMode();
    const preComputerId = typeof body.computerId === 'string' && body.computerId.trim()
      ? body.computerId.trim()
      : (lead.computerId || LOCAL_COMPUTER_ID);
    const preIsRemote = preComputerId !== LOCAL_COMPUTER_ID;
    const preIsReach = body.reach === true || body.reachRouted === true || previousWorker?.reach === true || previousWorker?.reachRouted === true;
    const preLeadWsObj = typeof getLeadWorkspace === 'function' ? getLeadWorkspace(lead) : null;
    const preIsMicroVm = isMicroVmWorkspace(preLeadWsObj);
    const explicitNonFrontierProvider = Boolean(
      effectiveBodyProvider
      && effectiveBodyProvider !== 'auto'
      && !['claude', 'codex', 'antigravity', 'grok'].includes(effectiveBodyProvider)
    );
    const canTryLocalGpuOffload = Boolean(
      !isLocalOnlyPolicy
      && !explicitNonFrontierProvider
      && !preIsMicroVm
      && !preIsRemote
      && !preIsReach
      && !body._skipLocalGpuOffload
      && body.explicitFrontierOnly !== true
      && body.kind !== 'teci-api'
      && !continuing
      && !wait
      && execMode === 'live-cli'
      && typeof claimLocalGpuOffloadSlot === 'function'
    );
    let offloadedToLocalGpu = false;
    let offloadedFromProvider = null;
    let localGpuOffloadInfo = null;
    if (canTryLocalGpuOffload) {
      const offloadText = [
        typeof body.title === 'string' ? body.title.trim() : '',
        typeof body.objective === 'string' && body.objective.trim()
          ? body.objective.trim()
          : (typeof body.prompt === 'string' ? body.prompt.trim() : ''),
      ].filter(Boolean).join('\n');
      const claim = await claimLocalGpuOffloadSlot({
        lead,
        computerId: preComputerId,
        objective: offloadText,
        mode: body.mode || lead.mode || 'ACT',
        touchedFiles: Array.isArray(body.touchedFiles) ? body.touchedFiles : [],
        checks: Array.isArray(body.checks) ? body.checks : [],
        explicitFrontierOnly: Boolean(body.explicitFrontierOnly),
      });
      if (claim?.offload === true && claim.baseUrl && claim.model) {
        localGpuOffloadLease = claim;
        offloadedToLocalGpu = true;
        offloadedFromProvider = lead.provider;
        localGpuOffloadInfo = claim;
        resolvedLocalGpu = {
          baseUrl: claim.baseUrl,
          model: claim.model,
          label: claim.label || claim.model,
          freeSlots: claim.freeSlotsBefore,
          totalSlots: claim.totalSlots,
        };
      }
    }
    const vendorChoice = (isLocalOnlyPolicy || offloadedToLocalGpu) ? 'ollama' : origVendorChoice;
    const auto = !isLocalOnlyPolicy && !offloadedToLocalGpu && vendorChoice === 'auto';
    const requestedTeciApi = !isLocalOnlyPolicy && !offloadedToLocalGpu && body.kind === 'teci-api';
    const teciApiEnabled = !isLocalOnlyPolicy && !offloadedToLocalGpu && teloginsStore.isTeciApiEnabled();

    const computerId = typeof body.computerId === 'string' && body.computerId.trim()
      ? body.computerId.trim()
      : (lead.computerId || LOCAL_COMPUTER_ID);
    if (!computersStore.exists(computerId)) {
      return {
        ok: false,
        status: 404,
        error: 'computer_not_found',
        message: 'That computer is not saved. Choose This computer or add it under Computers first.',
      };
    }
    const isRemote = computerId !== LOCAL_COMPUTER_ID;
    const remoteComputer = isRemote ? computersStore.get(computerId) : null;
    const remoteTarget = remoteComputer?.sshTarget;
    const computerName = computersStore.displayName(computerId);

    const leadWsObj = typeof getLeadWorkspace === 'function' ? getLeadWorkspace(lead) : null;
    const isMicroVmWs = isMicroVmWorkspace(leadWsObj);
    if (isMicroVmWs) {
      let vmStatus = typeof getWorkspaceVmStatus === 'function' ? getWorkspaceVmStatus(leadWsObj.id) : null;
      if (!vmStatus?.running && typeof probeWorkspaceVm === 'function') {
        try {
          await probeWorkspaceVm(leadWsObj.id);
          vmStatus = typeof getWorkspaceVmStatus === 'function' ? getWorkspaceVmStatus(leadWsObj.id) : vmStatus;
        } catch { /* inspected below */ }
      }
      try {
        assertMicroVmExecutionTarget({
          wsObj: leadWsObj,
          computerId,
          isRemote,
          microVmMode: Boolean(typeof getMicroVmMode === 'function' && getMicroVmMode()),
          vmStatus,
          requireRunningVm: true,
          requireLinuxBwrap: execMode === 'live-cli',
          bwrapAvailable: Boolean(findBwrapBinary(bwrapEnv || process.env)),
        });
      } catch (err) {
        return {
          ok: false,
          status: err.status || 503,
          error: err.code || MICROVM_CONTAINMENT_ERROR,
          message: err.message,
        };
      }
      if (requestedTeciApi || body.kind === 'teci' || effectiveBodyProvider === 'teci' || effectiveBodyProvider === 'ollama') {
        return {
          ok: false,
          status: 409,
          error: MICROVM_CONTAINMENT_ERROR,
          message: 'Workspace is in MicroVM (LUKS2) mode; uncontained API or BYO HTTP workers outside the MicroVM are blocked.',
        };
      }
    }

    const sameComputerAsLead = computerId === (lead.computerId || LOCAL_COMPUTER_ID);
    const explicitFolder = typeof body.folder === 'string' && body.folder.trim()
      ? body.folder.trim()
      : (typeof body.workspace === 'string' && body.workspace.trim() ? body.workspace.trim() : '');
    const microVmSandboxFolder = (isMicroVmWs && stateDir && leadWsObj?.id)
      ? workspaceMicroVmAgentSandboxDir(stateDir, leadWsObj.id)
      : '';
    const folder = microVmSandboxFolder
      || explicitFolder
      || (sameComputerAsLead && String(lead.workspace || '').trim() ? String(lead.workspace).trim() : '')
      || (isRemote ? (remoteComputer?.probe?.home || '~') : process.cwd());

    const workspaceId = lead.workspaceId;
    if (wait && retained.parentRoute?.workspaceId !== workspaceId) return null;
    const placementAllowed = () => lead.workspaceId === workspaceId && workerPlacementAllowed(lead, computerId, folder)
      && (!previousWorker || (previousWorker.restartDispatch?.workspaceId === workspaceId
        && workerPlacementAllowed(lead, previousWorker.computerId, previousWorker.folder)));
    if (!placementAllowed()) return { ok: false, status: 400, error: 'worker_computer_not_allowed' };

    const workspaceAllowedIds = () => (typeof getWorkspaceAllowedAccountIds === 'function' ? getWorkspaceAllowedAccountIds(workspaceId) : null);
    let continuationClaudeModel = wait?.requestedProvider === 'claude' ? wait.modelId : null;
    const pickContinuation = (provider, excludeIds = [], probeUnknown = false) => teloginsStore.subscriptionContinuation(computerId, {
      claudeModel: resolveModel('claude', continuationClaudeModel)?.id,
      provider,
      providers: availableSubscriptionVendors(computerId),
      excludeIds,
      probeUnknown,
      allowedAccountIds: workspaceAllowedIds(),
    });
    const resumePick = wait ? pickContinuation(chooseByPriority ? null : wait.requestedProvider, [], Date.parse(wait.retryAt) <= Date.now()) : null;
    if (wait && !resumePick.account && !(wait.allowDefault && Date.parse(wait.resetsAt || wait.retryAt) <= Date.now()
      && !teloginsStore.pickCliAccount(wait.fromProvider, null, computerId, { allowedAccountIds: workspaceAllowedIds() }).known
      && availableSubscriptionVendors(computerId).includes(wait.fromProvider))) return null;
    if (resumePick && !resumePick.provider) resumePick.provider = wait.fromProvider;

    // Reserve the selected subscription once. A second vendor-local pick can undo the priority choice.
    const balanced = auto && !wait ? teloginsStore.pickBalancedCliAccount(computerId, {
      providers: execMode === 'live-cli' ? availableSubscriptionVendors(computerId) : undefined,
      reserve: true,
      allowedAccountIds: workspaceAllowedIds(),
    }) : null;
    if (balanced && !balanced.account && execMode !== 'live-cli') {
      return { ok: false, status: 409, error: 'no_usable_subscription',
        message: `No usable subscription on ${computerName}. Turn one on in TELogins, or wait for a usage limit to reset.` };
    }
    const requestedProvider = wait?.requestedProvider || (auto ? (balanced?.provider || lead.provider) : vendorChoice);
    if (auto) body = { ...body, provider: requestedProvider };

    let provider = (isLocalOnlyPolicy || offloadedToLocalGpu) ? 'ollama' : (inferredModelProvider || lead.provider);
    if (!isLocalOnlyPolicy && !offloadedToLocalGpu && body.provider !== undefined && body.provider !== null && String(body.provider).trim() !== '') {
      const reqProv = (rawBodyProvider === 'auto' && inferredModelProvider)
        ? inferredModelProvider
        : normalizeWorkerVendorAlias(body.provider);
      if (!instanceProviders[reqProv]) {
        return {
          ok: false,
          status: 400,
          error: 'unknown_provider',
          message: `Unknown vendor "${String(body.provider).trim()}". Choose claude, codex, antigravity, grok, or ollama.`,
        };
      }
      provider = reqProv;
    }

      if (provider === 'ollama' && isMicroVmWs) {
        return {
          ok: false,
          status: 409,
          error: MICROVM_CONTAINMENT_ERROR,
          message: 'Workspace is in MicroVM (LUKS2) mode; BYO Local / Ollama HTTP workers cannot execute inside MicroVM containment.',
        };
      }
    if (isRemote && provider === 'ollama') {
      return {
        ok: false,
        status: 400,
        error: 'remote_provider_unsupported',
        message: 'BYO Local / Ollama runs only on This computer. Choose a CLI vendor or switch to This computer.',
      };
    }

    const sameProviderAsLead = provider === lead.provider;
    const mode = body.mode === 'READ' ? 'READ' : (body.mode === 'ACT' ? 'ACT' : (lead.mode === 'READ' ? 'READ' : 'ACT'));
    const requestedModel = offloadedToLocalGpu
      ? (resolvedLocalGpu?.model || null)
      : (typeof body.model === 'string' && body.model.trim()
        ? body.model.trim()
        : (sameProviderAsLead ? lead.model : null));
    const resolvedModel = resolveModel(provider, requestedModel);
    if (!wait && requestedProvider === 'claude') continuationClaudeModel = resolvedModel.id;

    let effort;
    if (Object.prototype.hasOwnProperty.call(body, 'effort')) {
      const effCheck = validateEffortForModel(resolvedModel, body.effort);
      if (!effCheck.ok) {
        return { ok: false, status: 400, error: effCheck.error, message: effCheck.message };
      }
      effort = effCheck.effort;
    } else {
      const inherited = resolvedModel.inferredEffort || ((sameProviderAsLead && resolvedModel.id === lead.model) ? lead.effort : null);
      effort = effectiveEffort(resolvedModel, inherited);
    }
    const speedTier = effectiveSpeedTier(resolvedModel, typeof body.speedTier === 'string'
      ? body.speedTier
      : ((sameProviderAsLead && resolvedModel.id === lead.model) ? lead.speedTier : null));

    let accountId = retained?.accountId || null;
    if (!retained && Object.prototype.hasOwnProperty.call(body, 'accountId')) {
      const accCheck = teloginsStore.validateCliAccount(provider, body.accountId, computerId, { allowedAccountIds: workspaceAllowedIds() });
      if (!accCheck.ok) {
        return { ok: false, status: 400, error: accCheck.error, message: accCheck.message };
      }
      accountId = accCheck.accountId;
    } else if (!retained && !auto && sameProviderAsLead && sameComputerAsLead && lead.accountId) {
      accountId = lead.accountId;
    }

    const promptTitle = String(body.title || (requestedTeciApi
      ? 'Opt-In TECI API Check'
      : (isRemote ? `Worker on ${computerName}` : 'Local Worker'))).trim();
    const objective = String(body.objective || body.prompt || promptTitle).trim();

    const activationPreset = typeof getActivationPreset === 'function' ? String(getActivationPreset() || 'auto') : 'auto';
    const hubPolicyMode = typeof getOffloadPolicyMode === 'function' ? String(getOffloadPolicyMode() || 'auto') : 'auto';
    const teciNodesInfo = typeof getTeciNodesPolicy === 'function'
      ? getTeciNodesPolicy()
      : { savedNodes: 8, effectiveNodes: teciApiEnabled ? 8 : 0, apiActive: teciApiEnabled };
    const effectiveTeciNodes = teciNodesInfo?.apiActive && Number.isSafeInteger(teciNodesInfo?.effectiveNodes)
      ? Math.max(0, teciNodesInfo.effectiveNodes)
      : (teciApiEnabled && !['local-only', 'frontier-only', 'teci-local'].includes(hubPolicyMode) ? Math.max(0, Number(teciNodesInfo?.effectiveNodes) || 0) : 0);
    const teciAllowedByPolicy = Boolean(
      teciApiEnabled
      && hubPolicyMode !== 'local-only'
      && hubPolicyMode !== 'frontier-only'
      && hubPolicyMode !== 'teci-local'
      && effectiveTeciNodes > 0
    );
    if (requestedTeciApi && !teciAllowedByPolicy) {
      return {
        ok: false,
        status: 400,
        error: 'teci_api_disabled',
        message: 'TECI API is off (0n). Enable TECI API to run TECI workers.',
      };
    }
    const isHighSignalSelfContained = Boolean(
      (!Array.isArray(body.touchedFiles) || body.touchedFiles.length === 0)
      && (isSelfContainedSaverTask(objective) || Boolean(isStructuredTeciEnvelope(objective)))
    );
    const remoteSelfContainedOk = Boolean(isRemote && mode === 'READ' && isHighSignalSelfContained);
    const autoTier = activationPreset === 'auto'
      ? String((typeof getAutoTeciThrottleTier === 'function' ? getAutoTeciThrottleTier() : 'full') || 'full')
      : 'full';
    const autoAllowedByTx = activationPreset !== 'auto'
      || autoTier === 'full'
      || (autoTier === 'strict-only' && isHighSignalSelfContained);
    const autoSaverCandidate = Boolean(
      !isMicroVmWs
      && !requestedTeciApi
      && !body._skipAutoTeci
      && body.reach !== true
      && body.reachRouted !== true
      && teciAllowedByPolicy
      && activationPreset !== 'frontier'
      && activationPreset !== 'off'
      && autoAllowedByTx
      && (!isRemote || remoteSelfContainedOk)
      && !continuing
      && execMode === 'live-cli'
    );
    let localReadPackage = null;
    if (!isMicroVmWs && autoSaverCandidate && !isRemote && mode === 'READ' && activationPreset === 'saver'
      && typeof workspaceAssist.prepareLocalReadWorkerOffload === 'function') {
      const localCwd = expandLocalPath(folder);
      if (localCwd) {
        try {
          localReadPackage = workspaceAssist.prepareLocalReadWorkerOffload(objective, localCwd, { mode: 'READ', preset: activationPreset });
        } catch { localReadPackage = null; }
      }
    }
    const tryTeciPolicy = (requestedTeciApi || autoSaverCandidate) && teciAllowedByPolicy;
    const routingObjective = localReadPackage?.objective || objective;
    const routing = classifyTaskPlacement(routingObjective, {
      preset: activationPreset,
      explicitTeciApi: requestedTeciApi,
      mode,
      policyMode: tryTeciPolicy ? 'teci-api' : 'local-only',
      teciApiEnabled: tryTeciPolicy,
      teciNodes: effectiveTeciNodes,
      touchedFiles: Array.isArray(body.touchedFiles) ? body.touchedFiles : [],
      checks: Array.isArray(body.checks) ? body.checks : ['preflight-0-open', mode === 'READ' ? 'read-only-guard' : 'scope-verified'],
    });

    let callTeciApi = Boolean(tryTeciPolicy && !routing.failClosed && (routing.eligibleForOffload || Boolean(localReadPackage?.objective)));
    let autoSaverOffload = Boolean(callTeciApi && !requestedTeciApi);
    // Global `n` TECI concurrency check: if an auto-offload candidate sees all `n` TECI nodes occupied,
    // keep it on frontier CLI immediately rather than delaying frontier work (n NEVER caps frontier!).
    if (autoSaverOffload && fleetBudget && typeof fleetBudget.previewTeci === 'function') {
      const teciPreview = fleetBudget.previewTeci();
      if (teciPreview && !teciPreview.admit) {
        callTeciApi = false;
        autoSaverOffload = false;
      }
    }
    const prov = instanceProviders[provider] || instanceProviders.antigravity;
    const byoLocalUrl = resolvedLocalGpu?.baseUrl || teloginsStore.getByoLocalUrl();
    const initialWorkerTaint = normalizeWorkerTaint(
      lead?.taint,
      body.taint,
      body.tainted === true ? { tainted: true, untrustedSources: ['worker-input'] } : null,
      typeof objective === 'string' && objective.includes('[UNTRUSTED_TAINT:') ? { tainted: true, untrustedSources: ['dependency-context'] } : null,
    );

    const leadFleet = getFleetPolicy(lead);
    const parallelism = leadFleet.mode;
    const isReachWorker = body.reach === true
      || body.reachRouted === true
      || previousWorker?.reach === true
      || previousWorker?.reachRouted === true;
    // A cross-computer reach step is the lead's own single step, not delegation: it runs in Fleet Off too.
    if (parallelism === 'off' && !isReachWorker) {
      const offMessage = `This lead has Fleet set to Off (0 subagents/workers). Switch Fleet to Standard, Efficient-Fast, or Max-Ship to delegate work.`;
      if (previousWorker || retained) {
        const pending = previousWorker || retained;
        if (pending.statusLine !== offMessage) {
          pending.statusLine = offMessage;
          saveState();
          broadcast('state');
        }
      }
      return {
        ok: false,
        status: 429,
        error: 'parallelism_limit',
        message: offMessage,
      };
    }
    // No count limit per lead: Fleet Off refuses above, Native admits one worker through the hub budget below,
    // and every Fleet mode admits as many as the hub budget and measured capacity allow.
    // FAIL-CLOSED PREFLIGHT BEFORE STARTING A LIVE CLI WORKER.
    let resolvedLocalDir = null;
    let initialPick = { known: false, account: null, provider };
    let initialLimit = null;
    let initialContinuation = resumePick;
    const routePreference = chooseByPriority ? resumePick?.provider : requestedProvider;
    if (!callTeciApi && execMode === 'live-cli') {
      const perm = evaluatePermission(mode, mode === 'READ' ? 'read' : 'write');
      if (!perm.allowed) {
        return {
          ok: false,
          status: 400,
          error: 'permission_denied',
          message: `Permission guard blocked worker execution: ${perm.reason}`,
        };
      }

      if (isRemote) {
        const probeRes = await computersStore.probe(computerId, { folder });
        if (!probeRes.ok) {
          return {
            ok: false,
            status: probeRes.status || 404,
            error: probeRes.error || 'computer_not_found',
            message: probeRes.message || `Computer "${computerId}" was not found.`,
          };
        }
        const pr = probeRes.probe;
        if (!pr || !pr.reachable) {
          return {
            ok: false,
            status: 400,
            error: 'computer_unreachable',
            message: `${computerName} could not be reached (${pr?.error || 'SSH failed'}). Check SSH access and try again.`,
          };
        }
        if (pr.folderExists !== true) {
          return {
            ok: false,
            status: 400,
            error: 'folder_not_found',
            message: `Folder "${folder}" does not exist on ${computerName}. Check the folder path and try again.`,
          };
        }
        const bin = VENDOR_TO_BIN[resumePick?.provider || provider];
        if (bin && !(auto && !balanced?.account && !wait) && pr.clis?.[bin] !== true) {
          return {
            ok: false,
            status: 400,
            error: 'cli_not_installed',
            message: `"${bin}" is not installed on ${computerName}. Install it there or pick an installed vendor.`,
          };
        }
      } else {
        resolvedLocalDir = expandLocalPath(folder);
        if (!resolvedLocalDir) {
          return {
            ok: false,
            status: 400,
            error: 'folder_not_found',
            message: `Folder "${folder}" does not exist on This computer. Check the folder path and try again.`,
          };
        }
        if (!resumePick && provider === 'ollama' && !auto) {
          if (!(resolvedLocalGpu?.baseUrl || (teloginsStore.isByoLocalEnabled() && byoLocalUrl))) {
            return {
              ok: false,
              status: 400,
              error: 'cli_not_installed',
              message: 'BYO Local / Ollama URL is not configured. Set it in TELogins or pick an installed CLI vendor.',
            };
          }
        } else {
          const bin = DRIVER_SPECS[resumePick?.provider || provider]?.bin;
          if (!(auto && !balanced?.account && !wait) && (!bin || !detectCliOnPath(bin).installed)) {
            return {
              ok: false,
              status: 400,
              error: 'cli_not_installed',
              message: `"${bin || provider}" is not installed on PATH on This computer. Install it or pick another vendor.`,
            };
          }
        }
      }

      if (wait) {
        // The account and workspace policy may have changed while the remote probe was running.
        if (isClosing() || getExecMode() !== 'live-cli' || retained.subscriptionWait !== wait
          || !placementAllowed()) return null;
        const fresh = pickContinuation(chooseByPriority ? null : requestedProvider, [], Date.parse(wait.retryAt) <= Date.now());
        if (fresh.account?.id !== resumePick.account?.id
          || (fresh.account && fresh.provider !== resumePick.provider)
          || (!fresh.account && teloginsStore.pickCliAccount(resumePick.provider, null, computerId, { allowedAccountIds: workspaceAllowedIds() }).known)) return null;
        resumePick.account = fresh.account;
      } else if (provider !== 'ollama' || auto) {
        initialPick = balanced?.account && !accountId
          ? { ...teloginsStore.pickCliAccount(provider, balanced.account.id, computerId, { allowedAccountIds: workspaceAllowedIds() }), provider }
          : { ...teloginsStore.pickCliAccount(provider, accountId, computerId, { model: resolvedModel.id, reserve: true, allowedAccountIds: workspaceAllowedIds(), affinityId: previousWorker?.computerId === computerId ? previousWorker.cliSession?.accountId : null }), provider };
        if (initialPick.modelUnavailable) {
          return {ok:false, status:409, error:'subscription_model_unavailable', message:`The selected ${prov.name} subscriptions do not include ${resolvedModel.label}.`};
        }
        if (initialPick.limitedAccount || initialPick.allLimited || initialPick.needsSignIn || (auto && !initialPick.account)) {
          const limited = initialPick.limitedAccount || initialPick.soonestReset;
          initialLimit = {
            accountId: limited?.id || null,
            accountLabel: limited?.label || null,
            resetsAt: limited?.limitedResetUnknown ? null : (limited?.limitedUntil || null),
            resetsAtText: limited?.limitedResetText || null,
            reason: initialPick.needsSignIn ? 'Subscription needs sign-in' : 'No eligible subscription is available.',
            reasonKind: initialPick.needsSignIn ? 'needs-sign-in' : 'subscription-limit',
          };
          initialContinuation = pickContinuation(auto && !balanced?.account ? null : provider);
        } else if (initialPick.pinnedUnavailable || (initialPick.known && !initialPick.account)) {
          return {
            ok: false,
            status: 400,
            error: initialPick.workspaceRestricted ? 'account_not_in_workspace' : 'subscription_unavailable',
            message: initialPick.workspaceRestricted
              ? `No ${prov.name} subscription is enabled for this workspace's TELogins isolation policy (/isolation) on ${computerName}.`
              : `No enabled ${prov.name} subscription is available on ${computerName}. Enable one in TELogins or choose Automatic.`,
          };
        }
      }
    }

    if (isClosing() || !leadIsCurrent(lead)) return { ok: false, status: 503, error: 'hub_shutting_down' };
    if (!placementAllowed()) return { ok: false, status: 400, error: 'worker_computer_not_allowed' };
    if (isRemote && remoteTarget !== computersStore.get(computerId)?.sshTarget) {
      return { ok: false, status: 409, error: 'computer_changed' };
    }
    if (delegation && !delegation.isCurrent()) {
      return { ok: false, status: 403, error: 'worker_capability_refused', message: 'The parent lead turn has ended.' };
    }
    if (previousWorker && !previousWorker.restartDispatch?.pending) return { ok: false, error: 'recovery_cancelled' };
    const cwd = isRemote ? folder : resolvedLocalDir;
    let savedSession = previousWorker?.computerId === computerId ? previousWorker.cliSession : null;
    if (savedSession) {
      if (previousWorker.status !== 'connection-lost'
          && (savedSession.provider !== provider || savedSession.computerId !== computerId || savedSession.cwd !== cwd)) {
        return { ok: false, error: 'saved_worker_session_unavailable' };
      }
      if (savedSession.provider !== provider || savedSession.computerId !== computerId
          || savedSession.cwd !== cwd || savedSession.accountId !== (initialPick.account?.id || null)) {
        savedSession = null;
      }
    }
    const accInfo = teloginsStore.describeLeadAccount(provider, accountId, computerId, computerName, {model:resolvedModel.id});
    const wid = continuing?.id || `w_${crypto.randomBytes(3).toString('hex')}`;
    const startedAt = Date.now();
    const isPreview = !callTeciApi && execMode !== 'live-cli';
    const w = continuing || {
      id: wid,
      parentLeadId: lead.id,
      parentRoute,
      parentReplyId: delegation?.parentReplyId || null,
      dispatchSource: delegation ? 'lead' : 'operator',
      ...(body.reach === true ? { reach: true } : {}),
      ...(body.reachRouted === true ? { reachRouted: true, reachRound: Number(body.reachRound) || 0 } : {}),
      ...(body.pinComputer === true || body.reach === true || body.reachRouted === true ? { pinComputer: true } : {}),
      name: callTeciApi
        ? `teci-api-${wid.slice(-3)}`
        : (isPreview ? `preview-worker-${wid.slice(-3)}` : `worker-${computerId}-${wid.slice(-3)}`),
      role: callTeciApi
        ? 'Opt-In TECI API Worker'
        : (offloadedToLocalGpu
            ? `Local GPU Offload (${localGpuOffloadInfo?.model || resolvedLocalGpu?.model || 'local'})`
            : (isPreview
                ? `Preview Worker (${computerName})`
                : (isRemote ? `Remote Worker (${computerName})` : (routing.failClosed ? 'Fail-Closed Local Worker' : 'Local CLI Worker')))),
      placement: callTeciApi ? 'teci-api' : (offloadedToLocalGpu ? 'local-gpu-offload' : (isPreview ? 'preview' : (isRemote ? 'remote' : 'local'))),
      ...(offloadedToLocalGpu ? { offloadedToLocalGpu: true, offloadedFromProvider, localGpuModel: localGpuOffloadInfo?.model || resolvedLocalGpu?.model || null } : {}),
      provider,
      vendorChoice,
      model: resolvedModel.id,
      modelLabel: resolvedModel.label,
      effort,
      accountId,
      accountLabel: accInfo.label,
      computerId,
      computerName,
      folder,
      mode,
      objective,
      nodes: 1,
      status: 'running',
      elapsedSec: 0,
      checks: isPreview ? ['preview-only'] : [...routing.preflight.checks],
      kvSavings: callTeciApi
        ? 'Opt-In TECI API'
        : (offloadedToLocalGpu
            ? `Local GPU Offload · ${localGpuOffloadInfo?.model || resolvedLocalGpu?.model || 'local'}`
            : (isPreview ? 'Preview only (not executed)' : `${computerName} · ${folder}`)),
      failClosed: routing.failClosed,
      preview: isPreview,
      output: null,
      error: null,
      usage: null,
      limitInfo: null,
      remoteStop: null,
      logs: [
        `[preflight] f(x) contract validated: ${routing.preflight.openPoints.length} open · ${routing.preflight.compactBytes} B`,
        callTeciApi
          ? `[dispatch] Calling opt-in TECI API endpoint (${teloginsStore.getApiUrl()})…`
          : (offloadedToLocalGpu
              ? `[offload] Offloaded frontier Fleet turn (${offloadedFromProvider}) to open local GPU slot (${localGpuOffloadInfo?.model || resolvedLocalGpu?.model} · ${localGpuOffloadInfo?.freeSlotsBefore ?? 1}/${localGpuOffloadInfo?.totalSlots ?? 1} open).`
              : (isPreview
                  ? `[preview] Preview mode only — no CLI will run on ${computerName} (${folder}).`
                  : `[dispatch] Starting ${prov.name} (${resolvedModel.short}${effort ? ` · ${effort}` : ''}) on ${computerName} (${folder})…`)),
      ],
      receipt: null,
      ...(initialWorkerTaint.tainted ? { taint: initialWorkerTaint } : {}),
      ...(leadModelPolicy ? { modelPolicy: leadModelPolicy } : {}),
      ...(previousWorker && !queuedWorker ? { resumedFromWorkerId: previousWorker.id, continuedFromWorkerId: previousWorker.id } : {}),
    };
    const restartDispatch = {
      workspaceId,
        body: {
          kind: callTeciApi ? 'teci-api' : undefined,
          title: promptTitle, objective, provider, model: resolvedModel.id, effort, speedTier, accountId,
          computerId, folder, mode,
          ...(body.reach === true ? { reach: true } : {}),
          ...(body.reachRouted === true ? { reachRouted: true, reachRound: Number(body.reachRound) || 0 } : {}),
          ...(body.pinComputer === true || body.reach === true || body.reachRouted === true ? { pinComputer: true } : {}),
          touchedFiles: Array.isArray(body.touchedFiles) ? body.touchedFiles : [],
          checks: Array.isArray(body.checks) ? body.checks : undefined,
        },
        execMode,
        externalApi: callTeciApi,
        autoPlaced: Boolean(body.autoPlaced ?? previousWorker?.restartDispatch?.autoPlaced),
        explicitProvider: previousWorker?.restartDispatch?.explicitProvider
          ?? Boolean(rawBodyProvider && rawBodyProvider !== 'auto'),
        explicitModel: previousWorker?.restartDispatch?.explicitModel
          ?? Boolean(typeof body.model === 'string' && body.model.trim()),
        explicitEffort: previousWorker?.restartDispatch?.explicitEffort
          ?? Object.prototype.hasOwnProperty.call(body, 'effort'),
        explicitSpeedTier: previousWorker?.restartDispatch?.explicitSpeedTier
          ?? Boolean(typeof body.speedTier === 'string' && body.speedTier.trim()),
        explicitAccountId: previousWorker?.restartDispatch?.explicitAccountId
          ?? Object.prototype.hasOwnProperty.call(body, 'accountId'),
        requestedAccountId: previousWorker?.restartDispatch?.requestedAccountId ?? accountId,
        attempt: previousWorker && !queuedWorker
          ? (previousWorker.restartDispatch?.nextAttempt ?? ((previousWorker.restartDispatch?.attempt || 0) + 1))
          : (wait?.restartAttempt || 0),
        startedAt: nowIso(),
        pending: false,
        ...(previousWorker && !queuedWorker && Number(previousWorker.restartDispatch?.crashStreak) > 0
          ? { crashStreak: Number(previousWorker.restartDispatch.crashStreak) } : {}),
        // Preserve totalAttempts exactly (including 0) so a planned restart
        // never burns it via the attempt fallback on the next restart.
        ...(previousWorker && !queuedWorker && previousWorker.restartDispatch?.totalAttempts !== undefined
          ? { totalAttempts: Number(previousWorker.restartDispatch.totalAttempts) || 0 } : {}),
    };

    const launchProvider = wait ? resumePick.provider : initialLimit ? initialContinuation.account && initialContinuation.provider : provider;
    const teciSlotKey = `teci:${wid}`;
    let teciBudget = callTeciApi && typeof fleetBudget?.claimTeci === 'function'
      ? fleetBudget.claimTeci(teciSlotKey, { count: 1 }) : null;
    if (callTeciApi && teciBudget && !teciBudget.admit && autoSaverOffload) {
      // Never block frontier work when global TECI n nodes are busy; re-enter frontier path cleanly with full preflight.
      return dispatchWorker(
        lead,
        { ...body, kind: undefined, _skipAutoTeci: true },
        { delegation, previousWorker, wait, fallbackWorker },
      );
    }
    const teciSlotWait = callTeciApi && teciBudget && !teciBudget.admit
      ? { ok: false, message: `${teciBudget.capacity.summary}. Waiting for a TECI node.` } : null;
    const grant = !isPreview && !callTeciApi && DRIVER_SPECS[launchProvider]?.bin
      ? admit({ computerId, workspaceId, kind: 'worker' }) : null;
    const slotKey = `direct:${wid}`;
    const reachOutsideFleet = body.reach === true
      || body.reachRouted === true
      || previousWorker?.reach === true
      || previousWorker?.reachRouted === true;
    const budget = !callTeciApi && !reachOutsideFleet && (!grant || grant.ok)
      ? fleetBudget?.claim(slotKey, { nativeFallback: true }) : null;
    // Enforce this lead's own per-lead Fleet cap (e.g. Native = 1 or custom <N>f) even when another lead
    // on the same hub runs a more permissive Fleet mode such as Max-Ship.
    let leadLimitWait = null;
    if (!callTeciApi && !reachOutsideFleet && (!grant || grant.ok) && (!budget || budget.admit) && leadFleet.maxAgents !== null) {
      const skipWorker = previousWorker || retained || null;
      const activeForLead = (lead.workers || []).filter((row) => row && row !== w && row.id !== wid && row !== skipWorker
        && row.status === 'running'
        && row.parentLeadId === lead.id
        && row.placement !== 'frontier' && row.placement !== 'teci-api' && row.placement !== 'teci'
        && row.reach !== true).length;
      if (activeForLead >= leadFleet.maxAgents) {
        if (budget?.admit) fleetBudget?.release(slotKey);
        leadLimitWait = {
          ok: false,
          message: `Fleet has ${activeForLead}/${leadFleet.maxAgents} agents in use for this lead. Waiting for a Fleet slot.`,
        };
      }
    }
    const slotWait = teciSlotWait || leadLimitWait || (budget && !budget.admit
      ? { ok: false, message: `${budget.capacity.summary}. Waiting for a Fleet slot.` } : null);
    if (slotWait) grant?.release?.();
    const waitForCapacity = slotWait || (grant && !grant.ok ? grant : null);
    if (teciSlotWait && teciBudget?.limit === 0) {
      return { ok: false, status: 400, error: 'teci_api_disabled', message: 'TECI API is off (0n). Enable TECI API to run TECI workers.' };
    }
    if (slotWait && !teciSlotWait && (isPreview || leadFleet.mode === 'native' || leadFleet.mode === 'off')) {
      if (previousWorker || retained) {
        const pending = previousWorker || retained;
        pending.resourceWait = true;
        if (pending.statusLine !== slotWait.message) {
          pending.statusLine = slotWait.message;
          saveState();
          broadcast('state');
        }
      }
      return { ok: false, status: 429, error: 'parallelism_limit', message: slotWait.message };
    }
    if (waitForCapacity) {
      if (previousWorker || retained) {
        const pending = previousWorker || retained;
        pending.resourceWait = true;
        if (pending.statusLine !== waitForCapacity.message) {
          pending.statusLine = waitForCapacity.message;
          saveState();
          broadcast('state');
        }
        return { ok: false, error: 'resource_wait', message: waitForCapacity.message };
      }
      w.status = 'waiting-for-resources';
      w.statusLine = waitForCapacity.message;
      w.logs = [`[queue] ${waitForCapacity.message}`];
      restartDispatch.pending = true;
      w.restartDispatch = restartDispatch;
      const undoAdmission = delegation?.onAdmitted();
      lead.workers.unshift(w);
      try {
        await saveBeforeDispatch();
      } catch (err) {
        lead.workers = lead.workers.filter((worker) => worker !== w);
        undoAdmission?.();
        return { ok: false, status: 500, error: 'dispatch_not_saved', message: err.message };
      }
      trimWorkerHistory(lead);
      broadcast('state');
      return { ok: true, status: 202, worker: w, preflight: routing.preflight, state: fullSnapshot() };
    }

    const priorWorker = continuing ? { ...continuing } : null;
    const priorRestart = previousWorker?.restartDispatch;
    const pauseOfWorker = priorRestart?.pause || null;
    w.restartDispatch = restartDispatch;
    w.runStartedAt = new Date(startedAt).toISOString();
    if (continuing) {
      delete w.subscriptionWait;
      delete w.resourceWait;
      w.status = 'running';
      w.statusLine = '';
      if (recovered && !queuedWorker && (w.status !== priorWorker.status) && w.output) {
        w.previousAttemptOutput = w.output;
      }
      if (recovered || (queuedWorker && (w.computerId !== computerId || w.folder !== folder || w.provider !== provider || w.model !== resolvedModel.id))) {
        if (recovered && w.remoteRecovery && !w.remoteRecovery.stoppedAt) {
          w.pendingRemoteStops = [...(w.pendingRemoteStops || []), { computerId: w.computerId, ...w.remoteRecovery }];
        }
        delete w.remoteRecovery;
        delete w.recoveryTerminal;
        if (w.computerId !== computerId) delete w.cliSession;
        Object.assign(w, {
          computerId,
          computerName,
          folder,
          placement: isRemote ? 'remote' : 'local',
          provider,
          model: resolvedModel.id,
          modelLabel: resolvedModel.label,
          effort,
          accountId,
          accountLabel: accInfo.label,
        });
      }
      if (!recovered) w.output = null;
      w.error = null;
      w.limitInfo = null;
      w.receipt = null;
      w.checks = w.checks.filter((check) => !['subscription-limit-reached', 'subscription-needs-sign-in'].includes(check?.name));
    }
    if (previousWorker && !continuing) delete previousWorker.restartDispatch;
    if (!continuing) {
      lead.workers.unshift(w);
      if (!delegation && !previousWorker) trimWorkerHistory(lead);
    }
    const undoAdmission = delegation?.onAdmitted();
    let teciReleased = false;
    const releaseTeciSlot = () => {
      if (teciReleased) return;
      teciReleased = true;
      if (teciBudget?.admit && typeof fleetBudget?.releaseTeci === 'function') {
        fleetBudget.releaseTeci(teciSlotKey);
        if (typeof onTeciSlotReleased === 'function') onTeciSlotReleased();
      }
    };
    localGpuOffloadOwned = true;
    const entry = { leadId: lead.id, worker: w, driver: null, timers: new Set(), cancelled: false, startedAt, resourceBound: Boolean(grant?.release), release: () => {
      grant?.release?.();
      if (budget?.admit) fleetBudget.release(slotKey);
      releaseTeciSlot();
      releaseOffloadLeaseOnce();
    } };
    activeWorkers.set(wid, entry);
    try {
      await saveBeforeDispatch();
      if (lead.workspaceId !== workspaceId || !workerPlacementAllowed(lead, computerId, folder))
        throw new Error('Workspace computer permission changed.');
    } catch (err) {
      activeWorkers.delete(wid);
      entry.release?.();
      if (entry.cancelled || isClosing()) return { ok: false, status: 503, error: 'recovery_cancelled' };
      if (priorWorker) {
        for (const key of Object.keys(w)) if (!Object.hasOwn(priorWorker, key)) delete w[key];
        Object.assign(w, priorWorker);
        if (!priorWorker.restartDispatch) delete w.restartDispatch;
      } else if (delegation || previousWorker) {
        lead.workers = lead.workers.filter((worker) => worker !== w);
        undoAdmission?.();
      } else {
        w.status = 'failed';
        w.error = err.message;
        delete w.restartDispatch;
      }
      if (previousWorker) previousWorker.restartDispatch = priorRestart;
      return { ok: false, status: 500, error: 'dispatch_not_saved', message: err.message };
    }
    if (entry.cancelled || isClosing()) {
      entry.release?.();
      return { ok: false, status: 503, error: 'hub_shutting_down' };
    }
    if (delegation || previousWorker) trimWorkerHistory(lead);
    const snap = fullSnapshot();
    broadcast('state', snap);

    if (callTeciApi) {
      const controller = new AbortController();
      const hostedPrompt = routing.hostedPrompt || routingObjective;
      const effTaskClass = String(localReadPackage?.taskClass || routing.taskClass || '');
      const teciWorkerModel = 'teci-1';
      w.model = teciWorkerModel;
      w.modelLabel = 'TECI 1';
      const pending = apiClient.requestTeciApi({
        model: teciWorkerModel,
        timeoutMs: 15000,
        prompt: hostedPrompt,
        contract: { ...routing.preflight, objective: hostedPrompt },
        mode: 'teci-api',
        effort,
        includePreview: true,
        maxTokens: Number.isInteger(Number(body.maxTokens)) ? Number(body.maxTokens) : 4096,
        taskClass: effTaskClass,
        action: 'place-worker',
        signal: controller.signal,
      });
      entry.driver = { async close() { controller.abort(); await pending; } };
      (async () => {
        const apiRes = await pending;
        releaseTeciSlot();
        if (entry.cancelled) return;
        activeWorkers.delete(wid);
        delete w.restartDispatch;
        const rawOut = String(apiRes?.output ?? apiRes?.text ?? '').trim();
        const formattedOut = rawOut && typeof localReadPackage?.formatOutput === 'function'
          ? String(localReadPackage.formatOutput(rawOut) || rawOut)
          : rawOut;
        const effectiveRes = formattedOut
          ? { ...apiRes, output: formattedOut }
          : { ...apiRes, ok: false, fallback: true, reason: apiRes?.reason || 'empty_output' };
        const confirmed = confirmOffloadResult(routing, effectiveRes);
        const elapsedSec = Number(Math.max(0.01, (Date.now() - startedAt) / 1000).toFixed(2));

        if (apiRes?.escalateFrontier && typeof onTeciEscalation === 'function') {
          onTeciEscalation(apiRes.reason || 'escalate_frontier', w);
        } else if (confirmed.offloaded && typeof onTeciSuccess === 'function') {
          onTeciSuccess();
        }

        // If auto-offloaded under Quota Saver / Auto t(x) and TECI API declined/escalated, transparently continue
        // on the target frontier CLI with $0.00 saved so the lead worker never fails spuriously.
        if (!confirmed.offloaded && autoSaverOffload && leadIsCurrent(lead) && !isClosing()) {
          if (typeof recordRealOffloadOutcome === 'function') {
            recordRealOffloadOutcome({
              lead,
              offloaded: false,
              fallback: true,
              isWorkflowSubtask: true,
              taskClass: apiRes?.escalateFrontier ? 'high-stakes' : routing.taskClass,
              latencyMs: apiRes?.latencyMs,
            });
          }
          w.logs.push(`[offload] TECI API ${apiRes?.escalateFrontier ? 'escalated fail-closed' : 'declined'} (${effectiveRes.reason || 'fallback'}) — continuing on ${isRemote ? computerName : 'local'} frontier CLI ($0.00 saved).`);
          w.placement = isRemote ? 'remote' : 'local';
          w.role = isRemote ? `Remote Worker (${computerName})` : 'Local CLI Worker';
          w.status = 'running';
          const fallbackOut = await dispatchWorker(
            lead,
            { ...body, kind: undefined, _skipAutoTeci: true },
            { fallbackWorker: w, delegation },
          );
          if (fallbackOut?.ok) return;
        }

        if (typeof recordRealOffloadOutcome === 'function' && execMode === 'live-cli') {
          if (confirmed.offloaded) {
            recordRealOffloadOutcome({
              lead,
              offloaded: true,
              fallback: false,
              isWorkflowSubtask: true,
              teciUsage: apiRes?.usage || { prompt_tokens: confirmed.tokensIn, completion_tokens: confirmed.tokensOut, total_tokens: confirmed.tokensIn + confirmed.tokensOut },
              taskClass: apiRes?.taskClass || routing.taskClass,
              latencyMs: confirmed.apiLatencyMs,
            });
          } else {
            recordRealOffloadOutcome({
              lead,
              offloaded: false,
              fallback: true,
              isWorkflowSubtask: true,
              taskClass: apiRes?.escalateFrontier ? 'high-stakes' : routing.taskClass,
              latencyMs: apiRes?.latencyMs,
            });
          }
        } else {
          recordObservedMetrics(lead, confirmed);
        }

        w.status = confirmed.offloaded ? 'done' : 'failed';
        w.placement = confirmed.offloaded ? 'teci-api' : 'local';
        w.elapsedSec = elapsedSec;
        w.output = confirmed.offloaded ? scrubSecrets(formattedOut) : null;
        w.error = confirmed.offloaded ? null : (effectiveRes.reason || 'TECI API unavailable');
        w.usage = confirmed.offloaded ? { inputTokens: confirmed.tokensIn, outputTokens: confirmed.tokensOut, cachedTokens: 0 } : null;
        w.kvSavings = confirmed.offloaded && confirmed.apiLatencyMs != null
          ? `${Math.round(confirmed.apiLatencyMs)}ms · TECI API`
          : 'Local fallback';
        w.checks.push(confirmed.offloaded ? 'teci-api-confirmed ✓' : 'fallback');
        w.logs.push(
          confirmed.offloaded
            ? `[receipt] fc_${wid} confirmed by live TECI API in ${Math.round(confirmed.apiLatencyMs || 0)}ms ✓`
            : `[receipt] fc_${wid} TECI API did not offload (${apiRes.reason || 'unavailable'}) — offloaded=false, savedTokensK=0`
        );
        w.receipt = buildContractReceipt({
          id: `fc_${wid}`,
          title: w.role,
          placement: confirmed.routeLabel,
          checks: w.checks,
          offloaded: confirmed.offloaded,
          savedTokensK: confirmed.savedTokensK,
          tokensIn: confirmed.tokensIn,
          tokensOut: confirmed.tokensOut,
          apiLatencyMs: confirmed.apiLatencyMs,
          elapsedSec,
          failClosed: false,
          markers: routing.preflight.highStakes.markers,
          mode,
          taskClass: routing.taskClass,
          apiStatus: apiClient.getApiStatus(),
          openPoints: routing.preflight.openPoints.length,
        });
        store.appendEvent({ type: 'worker_finished', leadId: lead.id, workerId: wid, provider, status: w.status, elapsedSec });
        onWorkerTerminal(lead, w);
        saveState();
        broadcast('state');
      })();

      return { ok: true, status: 201, worker: w, preflight: routing.preflight, state: snap };
    }

    if (isPreview) {
      // Honest preview: never runs a CLI and NEVER marks the worker "Verified".
      const doneTimer = setTimeout(() => {
        if (entry.cancelled) return;
        activeWorkers.delete(wid);
        entry.release();
        delete w.restartDispatch;
        const elapsedSec = Number(Math.max(0.05, (Date.now() - startedAt) / 1000).toFixed(2));
        const confirmed = confirmOffloadResult(routing, null);
        recordObservedMetrics(lead, confirmed);

        w.status = 'done';
        w.elapsedSec = elapsedSec;
        w.preview = true;
        w.kvSavings = 'Preview only (not executed)';
        w.output = `Preview only — no CLI was executed on ${computerName} (${folder}). Switch execution mode to Live CLI to run this worker.`;
        w.checks = ['preview-only'];
        w.logs.push(`[preview] Dry-run complete in ${elapsedSec}s — not executed. Switch to Live CLI to run a real worker.`);
        w.receipt = {
          ...buildContractReceipt({
            id: `fc_${wid}`,
            title: w.role,
            placement: `Preview (not executed) · ${computerName}`,
            checks: w.checks,
            offloaded: false,
            savedTokensK: 0,
            elapsedSec,
            failClosed: routing.failClosed,
            markers: routing.preflight.highStakes.markers,
            mode,
            taskClass: routing.taskClass,
            apiStatus: apiClient.getApiStatus(),
            openPoints: routing.preflight.openPoints.length,
          }),
          status: 'preview',
          preview: true,
        };
        store.appendEvent({
          type: 'worker_finished', leadId: lead.id, workerId: wid, provider,
          status: w.status, elapsedSec, execMode: 'preview',
        });
        saveState();
        broadcast('state');
      }, 150);
      doneTimer.unref();
      entry.timers.add(doneTimer);
      return { ok: true, status: 201, worker: w, preflight: routing.preflight, state: snap };
    }

    // LIVE-CLI REAL WORKER RUN (local or remote via SSH, with Automatic subscription failover).
    const actPermission = getActPermission();
    const turnTimeoutSec = getTurnTimeoutSec();

    const triedAccountIds = new Set();
    let failoverNotice = w.failover || null;
    let capacityRetried = Boolean(w.modelFailover);
    let agyModelRetried = false;
    let finished = false;
    let activeProvider = provider;
    let totalUsage = w.usage;
    const addUsage = (usage) => {
      if (!usage || (!usage.inputTokens && !usage.outputTokens && !usage.cachedTokens)) return;
      let delta = {
        inputTokens: Number(usage.inputTokens) || 0,
        outputTokens: Number(usage.outputTokens) || 0,
        cachedTokens: Number(usage.cachedTokens) || 0,
      };
      const curTid = w.cliSession?.threadId || savedSession?.threadId || null;
      if (activeProvider === 'antigravity' && curTid) {
        const prevAgy = w.agyCumulativeUsage?.threadId === curTid ? w.agyCumulativeUsage : null;
        if (prevAgy && (prevAgy.outputTokens > 0 || prevAgy.cachedTokens > 0)
          && delta.outputTokens >= prevAgy.outputTokens && delta.cachedTokens >= prevAgy.cachedTokens) {
          delta = {
            inputTokens: Math.max(0, delta.inputTokens - (prevAgy.inputTokens || 0)),
            outputTokens: Math.max(0, delta.outputTokens - (prevAgy.outputTokens || 0)),
            cachedTokens: Math.max(0, delta.cachedTokens - (prevAgy.cachedTokens || 0)),
          };
        }
        w.agyCumulativeUsage = {
          threadId: curTid,
          inputTokens: prevAgy ? Math.max(prevAgy.inputTokens || 0, Number(usage.inputTokens) || 0) : (Number(usage.inputTokens) || 0),
          outputTokens: prevAgy ? Math.max(prevAgy.outputTokens || 0, Number(usage.outputTokens) || 0) : (Number(usage.outputTokens) || 0),
          cachedTokens: prevAgy ? Math.max(prevAgy.cachedTokens || 0, Number(usage.cachedTokens) || 0) : (Number(usage.cachedTokens) || 0),
        };
      }
      if (!delta.inputTokens && !delta.outputTokens && !delta.cachedTokens) return;
      recordCliUsage(lead, delta, activeProvider);
      totalUsage = {
        inputTokens: (totalUsage?.inputTokens || 0) + delta.inputTokens,
        outputTokens: (totalUsage?.outputTokens || 0) + delta.outputTokens,
        cachedTokens: (totalUsage?.cachedTokens || 0) + delta.cachedTokens,
      };
      w.usage = totalUsage;
    };

    const finalizeWorker = ({ ok, output = null, error = null, stoppedOnLimit = false, limitInfo = null, usage = null, refused = false, parked = null }) => {
      if (finished || entry.cancelled || (isClosing() && !ok)) return;
      finished = true;
      clearWorkerTimers(entry);
      const releaseSlot = () => releaseWorkerSlot(wid, entry);
      if (entry.cleaning) void entry.cleaning.then(releaseSlot, releaseSlot);
      else releaseSlot();
      delete w.restartDispatch;

      const elapsedSec = Number(Math.max(0.05, (Date.now() - startedAt) / 1000).toFixed(2));
      if (offloadedToLocalGpu && !ok && !refused && !stoppedOnLimit && !parked && !entry.cancelled && leadIsCurrent(lead) && !isClosing()) {
        releaseOffloadLeaseOnce();
        if (typeof recordRealOffloadOutcome === 'function') {
          recordRealOffloadOutcome({
            lead,
            offloaded: false,
            fallback: true,
            isWorkflowSubtask: true,
            offloadTarget: 'local-gpu',
            taskClass: 'fleet-local-gpu',
            latencyMs: Math.round(elapsedSec * 1000),
          });
        }
        w.logs.push(`[offload] Local GPU offload failed (${scrubSecrets(error || 'unavailable')}) — continuing on frontier CLI ($0.00 saved).`);
        w.placement = 'local';
        w.offloadedToLocalGpu = false;
        w.vendorChoice = origVendorChoice;
        w.provider = offloadedFromProvider || lead.provider;
        w.role = 'Local CLI Worker';
        w.status = 'running';
        const failFallback = (fbReason) => {
          if (w.status !== 'running') return;
          const combinedErr = scrubSecrets(`Local GPU offload failed (${error || 'unavailable'}); frontier fallback could not start (${fbReason || 'dispatch_failed'}).`);
          w.status = 'failed';
          w.error = combinedErr;
          w.finishedAt = nowIso();
          w.checks.push({ name: 'worker-failed', pass: false });
          w.logs.push(`[failed] ${combinedErr}`);
          w.receipt = {
            ...buildContractReceipt({
              id: `fc_${wid}`,
              title: w.role,
              placement: `Live CLI · ${instanceProviders[w.provider]?.name || w.provider} · ${computerName}`,
              checks: w.checks,
              offloaded: false,
              savedTokensK: 0,
              elapsedSec,
              failClosed: routing.failClosed,
              markers: routing.preflight.highStakes.markers,
              mode,
              taskClass: routing.taskClass,
              apiStatus: apiClient.getApiStatus(),
              openPoints: routing.preflight.openPoints.length,
            }),
            status: 'failed',
            computerId,
            computerName,
            folder,
            usage: w.usage,
            error: w.error,
          };
          saveState();
          broadcast('state');
          if (typeof onWorkerTerminal === 'function') {
            try { onWorkerTerminal(lead, w); } catch { /* terminal hook error must not crash fallback */ }
          }
        };
        dispatchWorker(
          lead,
          { ...body, _skipLocalGpuOffload: true },
          { fallbackWorker: w, delegation },
        ).then(
          (fbOut) => {
            if (!fbOut || fbOut.ok !== true) {
              failFallback(fbOut?.message || fbOut?.error || 'frontier fallback refused');
            }
          },
          (fbErr) => {
            failFallback(fbErr?.message || String(fbErr || 'frontier fallback error'));
          },
        );
        return;
      }
      const localOffloadSuccess = Boolean(offloadedToLocalGpu && ok);
      const localSavedTokK = localOffloadSuccess
        ? Number((((Number(totalUsage?.inputTokens) || 0) + (Number(totalUsage?.outputTokens) || 0)) / 1000).toFixed(3))
        : 0;
      const confirmed = localOffloadSuccess
        ? { offloaded: true, savedTokensK: localSavedTokK, routeLabel: `Local GPU Offload · ${localGpuOffloadInfo?.model || resolvedLocalGpu?.model || 'local'}` }
        : confirmOffloadResult(routing, null);
      recordObservedMetrics(lead, confirmed);
      if (localOffloadSuccess && typeof recordRealOffloadOutcome === 'function') {
        recordRealOffloadOutcome({
          lead,
          offloaded: true,
          fallback: false,
          isWorkflowSubtask: true,
          offloadTarget: 'local-gpu',
          teciUsage: totalUsage,
          taskClass: 'fleet-local-gpu',
          latencyMs: Math.round(elapsedSec * 1000),
        });
      }

      w.elapsedSec = elapsedSec;
      addUsage(usage);
      w.usage = totalUsage;

      if (stoppedOnLimit || parked) {
        w.status = parked ? 'waiting-for-reset' : 'stopped';
        if (parked) w.subscriptionWait = parked;
        else w.stoppedAt = new Date().toISOString();
        w.output = withApprovalNotices(output || '', w) || null;
        w.error = error || limitInfo?.reason || 'Stopped: subscription limit reached';
        w.limitInfo = limitInfo;
        w.checks.push({ name: stoppedOnLimit ? 'subscription-limit-reached' : 'subscription-needs-sign-in', pass: false });
        w.logs.push(parked ? '[limit] Parked until a subscription is eligible.' : '[limit] Subscription limit reached.');
        const receipt = buildContractReceipt({
          id: `fc_${wid}`,
          title: w.role,
          placement: `Live CLI · ${instanceProviders[activeProvider].name} · ${computerName}`,
          checks: w.checks,
          offloaded: false,
          savedTokensK: 0,
          elapsedSec,
          failClosed: routing.failClosed,
          markers: routing.preflight.highStakes.markers,
          mode,
          taskClass: routing.taskClass,
          apiStatus: apiClient.getApiStatus(),
          openPoints: routing.preflight.openPoints.length,
        });
        w.receipt = stoppedOnLimit ? stampLimitStoppedReceipt(receipt, limitInfo) : { ...receipt, status: 'waiting-for-reset' };
      } else if (ok) {
        w.status = 'done';
        w.output = withApprovalNotices(scrubSecrets(output || ''), w);
        w.error = null;
        if (failoverNotice) w.failover = failoverNotice;
        w.checks.push(localOffloadSuccess ? 'local-gpu-offload-confirmed ✓' : (isRemote ? 'remote-cli-done' : 'local-cli-done'));
        w.logs.push(`[done] Completed on ${localOffloadSuccess ? `Local GPU (${localGpuOffloadInfo?.model || resolvedLocalGpu?.model})` : `${computerName} (${folder})`} in ${elapsedSec}s${w.usage ? ` · in=${w.usage.inputTokens} out=${w.usage.outputTokens} tok` : ''}`);
        const outTaint = normalizeWorkerTaint(
          w.taint,
          typeof w.output === 'string' && (w.output.includes('[UNTRUSTED_TAINT:') || w.output.includes('<|te_untrusted_data'))
            ? { tainted: true, untrustedSources: [`worker:${wid}`] }
            : null,
        );
        if (outTaint.tainted) w.taint = outTaint;
        w.receipt = {
          ...buildContractReceipt({
            id: `fc_${wid}`,
            title: w.role,
            placement: localOffloadSuccess
              ? `Local GPU Offload · ${localGpuOffloadInfo?.model || resolvedLocalGpu?.model || 'local'}`
              : `Live CLI · ${instanceProviders[activeProvider].name} · ${computerName}`,
            checks: w.checks,
            offloaded: localOffloadSuccess,
            savedTokensK: localSavedTokK,
            elapsedSec,
            failClosed: routing.failClosed,
            markers: routing.preflight.highStakes.markers,
            mode,
            taskClass: routing.taskClass,
            apiStatus: apiClient.getApiStatus(),
            openPoints: routing.preflight.openPoints.length,
          }),
          status: 'done',
          computerId,
          computerName,
          folder,
          usage: w.usage,
          ...(localOffloadSuccess ? { offloadTarget: 'local-gpu', localGpuModel: localGpuOffloadInfo?.model || resolvedLocalGpu?.model || null } : {}),
          ...(outTaint.tainted ? { taint: outTaint } : {}),
        };
      } else {
        w.status = 'failed';
        w.output = withApprovalNotices(output ? scrubSecrets(output) : '', w) || null;
        w.error = scrubSecrets(error || 'Worker CLI did not complete.');
        w.checks.push({ name: refused ? 'safety-refusal-halted' : 'worker-failed', pass: false });
        w.logs.push(`[failed] ${w.error}`);
        w.receipt = {
          ...buildContractReceipt({
            id: `fc_${wid}`,
            title: w.role,
            placement: `Live CLI · ${instanceProviders[activeProvider].name} · ${computerName}`,
            checks: w.checks,
            offloaded: false,
            savedTokensK: 0,
            elapsedSec,
            failClosed: routing.failClosed || refused,
            markers: routing.preflight.highStakes.markers,
            mode,
            taskClass: routing.taskClass,
            apiStatus: apiClient.getApiStatus(),
            openPoints: routing.preflight.openPoints.length,
          }),
          status: 'failed',
          computerId,
          computerName,
          folder,
          error: w.error,
          usage: w.usage,
        };
      }

      store.appendEvent({
        type: 'worker_finished',
        leadId: lead.id,
        workerId: wid,
        status: w.status,
        computerId,
        provider: activeProvider,
        model: w.model,
        effort: w.effort,
        elapsedSec,
        resetsAt: limitInfo?.resetsAt,
        resetsAtText: limitInfo?.resetsAtText,
      });
      onWorkerTerminal(lead, w);
      saveState();
      broadcast('state');
    };

    const parkWorker = (fromProvider, limitInfo, next, attempted, partial, context) => {
      const parked = {
        ...makeSubscriptionWait({ provider: fromProvider, limitInfo, resetsAt: next.resetsAt || (!limitInfo.accountId ? limitInfo.resetsAt : null), attempted }),
        requestedProvider: attempted ? routePreference : requestedProvider,
        chooseByPriority: auto && !attempted && !balanced?.account,
        modelId: retained ? wait.modelId : resolvedModel.id,
        effort: retained ? wait.effort : effort,
        speedTier: retained ? wait.speedTier : speedTier,
        resetsAtText: limitInfo.resetsAtText,
        allowDefault: attempted && !limitInfo.accountId && !accountId && limitInfo.reasonKind !== 'needs-sign-in',
        touchedFiles: Array.isArray(body.touchedFiles) ? body.touchedFiles : [],
        checks: Array.isArray(body.checks) ? body.checks : undefined,
        context: context || workerHandoff(fromProvider, partial),
        restartAttempt: w.restartDispatch?.attempt || 0,
      };
      store.appendEvent({ type: 'worker_parked', leadId: lead.id, workerId: wid, resetsAt: parked.resetsAt, retryAt: parked.retryAt });
      finalizeWorker({
        ok: false, stoppedOnLimit: limitInfo.reasonKind !== 'needs-sign-in', limitInfo, parked,
        output: partial || null,
        error: 'Waiting for an eligible subscription. This worker will resume automatically.',
      });
    };

    function workerHandoff(fromProvider, partial) {
      const recent = buildHandoffContext(lead, instanceProviders[fromProvider]?.name || fromProvider);
      const progress = partial ? `Previous worker output (excerpt): ${scrubSecrets(partial).slice(-1200)}` : null;
      return [recent, progress].filter(Boolean).join('\n\n');
    }

    const launchWorkerAttempt = async (picked, from = null, modelOverride = null) => {
      if (finished || entry.cancelled || isClosing()) return;
      entry.cleaning = null;
      if (isRemote) delete w.remoteLease;
      const provider = picked.provider;
      activeProvider = provider;
      const matchesRequested = provider === requestedProvider;
      const model = modelOverride || resolveModel(provider, matchesRequested ? (wait?.modelId || resolvedModel.id) : null);
      const modelEffort = effectiveEffort(model, matchesRequested ? (wait?.effort ?? effort) : null);
      const modelSpeedTier = effectiveSpeedTier(model, matchesRequested ? (wait?.speedTier ?? speedTier) : null);
      const cliModelId = provider === 'ollama' ? (resolvedLocalGpu?.model || teloginsStore.getByoLocalModel() || model.id) : launchModelId(model, modelEffort);
      if (provider === 'claude') {
        // Pin to the saved conversation's account only when that conversation is still resumable.
        const pin = !from && matchesRequested
          ? (savedSession?.provider === provider ? savedSession.accountId : accountId)
          : null;
        const selection = teloginsStore.pickCliAccount(provider, pin, computerId, {
          allowedAccountIds: workspaceAllowedIds(),
          model:cliModelId, affinityId:picked.account?.id, excludeIds:[...triedAccountIds],
          probeUnknown:Boolean(wait && from === wait && Date.parse(wait.retryAt) <= Date.now()),
        });
        if (selection.modelUnavailable || (selection.known && !selection.account) || (pin && !selection.account)) {
          return finalizeWorker({ok:false, error:`No enabled ${instanceProviders[provider].name} subscription is available for ${model.label}.`});
        }
        picked = {...picked, account:selection.account};
      }
      const cliEffort = model.effortInModelId ? undefined : (modelEffort || undefined);
      let attemptPrompt = previousWorker && !queuedWorker ? recoveryPrompt(objective, pauseOfWorker) : objective;
      Object.assign(w, { provider, model: model.id, modelLabel: model.label, effort: modelEffort });
      const attemptFailover = from ? failoverRoute(from, picked) : null;
      if (from) {
        w.failover = attemptFailover;
        const context = from.context;
        attemptPrompt = from.attempted || previousWorker ? continuationPrompt(objective, context)
          : (context ? `${context}\n\nResume the original request:\n${objective}` : objective);
        // The handoff event is recorded only when the selected route can send the turn.
        w.output = null;
      }
      if (modelOverride) {
        attemptPrompt = continuationPrompt(objective, workerHandoff(provider, w.output));
        w.output = null;
      }
      const driverSpec = DRIVER_SPECS[provider];
      const cliAccount = picked?.account || null;
      const profileDir = cliAccount?.profileDir || undefined;
      const signInLabel = cliAccount
        ? cliAccount.label
        : (isRemote ? `default sign-in on ${computerName}` : 'default local sign-in');
      w.accountLabel = signInLabel;

      const priorThread = !from && !modelOverride && savedSession?.provider === provider
        && savedSession.cwd === cwd && savedSession.accountId === (cliAccount?.id || null) ? savedSession.threadId : undefined;
      // A fresh thread and an old session must never share one restart record.
      if (!priorThread) delete w.cliSession;
      Object.assign(w.restartDispatch.body, { provider, model: model.id, effort: modelEffort,
        speedTier: modelSpeedTier, accountId: cliAccount?.id || null });
      const workerCap = (() => {
        if (typeof buildWorkerCapabilities !== 'function') return {};
        return buildWorkerCapabilities({ lead, workerId: wid, provider, cwd, mode, localCli: !isRemote }) || {};
      })();
      if (isMicroVmWs) {
        if (!workerCap.portalFence?.allowedRoot || !workerCap.portalFence?.required) {
          return finalizeWorker({
            ok: false,
            error: 'MicroVM (LUKS2) workspace requires a mandatory Linux bubblewrap portal fence on the empty agent sandbox stub.',
          });
        }
        if (!findBwrapBinary(bwrapEnv || process.env)) {
          return finalizeWorker({
            ok: false,
            error: `Linux bubblewrap (bwrap) containment unavailable (${MICROVM_FENCE_REQUIRED_ERROR}).`,
          });
        }
      }
      const reachWords = workerPromptSuffix(lead, w) || '';
      const driver = createCliDriver(provider, {
        ...(!isRemote && typeof resolveCliCommand === 'function' && resolveCliCommand(provider) ? { command: resolveCliCommand(provider) } : {}),
        ...(bwrapEnv ? { env: bwrapEnv } : {}),
        onSpawn(proc) {
          trackWorkerProcess(wid, entry, proc);
          trackCli(wid)(proc);
        },
        onRemoteIdentity(identity) {
          w.remoteLease = { sshTarget: remoteTarget, identity };
          saveState();
        },
        resumeSessionId: provider === 'claude' ? priorThread : undefined,
        threadId: ['antigravity', 'grok', 'codex'].includes(provider) ? priorThread : undefined,
        cwd,
        delegationEnv: workerCap.env,
        disableSubagents: Boolean(workerCap.disableSubagents || leadFleet.mode === 'off' || w.leafReach === true),
        isolatedKnowledge: Boolean(workerCap.isolatedKnowledge),
        strictMcpConfig: Boolean(workerCap.strictMcpConfig || isMicroVmWs),
        extraStripEnv: workerCap.extraStripEnv,
        portalFence: workerCap.portalFence,
        openShell: workerCap.openShell || null,
        mode,
        model: cliModelId,
        effort: cliEffort,
        speedTier: modelSpeedTier,
        byoLocalUrl,
        priority: 'fleet',
        ...(provider === 'ollama' ? {
          promptAuth: !initialWorkerTaint.tainted,
          promptAuthSession: (!initialWorkerTaint.tainted && typeof promptAuthManager?.getOrCreateLeadSession === 'function')
            ? promptAuthManager.getOrCreateLeadSession(`worker:${wid}`)
            : null,
        } : {}),
        configDir: provider === 'antigravity' ? undefined : profileDir,
        accountHome: provider === 'antigravity' ? profileDir : undefined,
        actPermission,
        ...(provider === 'claude' && (reachWords.trim() || workerCap.openShellPromptHint)
          ? { appendSystemPrompt: [reachWords.trim(), workerCap.openShellPromptHint].filter(Boolean).join('\n\n') }
          : {}),
        // Keep agy's internal print-timeout 30s past entry.deadline so worker time_limit handling wins cleanly.
        printTimeoutSec: turnTimeoutSec === 0 ? 0 : Math.max(60, turnTimeoutSec + 30),
        remote: isRemote ? { sshTarget: remoteTarget, sshCommand: getSshCommand() } : undefined,
        spawnImpl,
        runImpl,
      });
      entry.driver = driver;
      activeDrivers.add(driver);

      const responseAcc = createResponseAccumulator();
      let streamedText = '';
      let attemptDone = false;
      let lastEmitAt = 0;
      let lastCodexError = null;
      let usedTool = false;

      const cleanupDriver = (skipRemoteStop = false) => {
        if (entry.cleaning) return entry.cleaning;
        entry.deadline.close();
        approvalBroker.expireDriver(driver, 'turn-ended');
        const lease = w.remoteLease;
        entry.cleaning = driver.close({ skipRemoteStop }).then((result) => {
          if (result?.remoteStop) {
            w.remoteStop = result.remoteStop;
            if (!['clean', 'not-started'].includes(result.remoteStop.result)) {
              w.remoteRecovery = { computerId, sshTarget: remoteTarget, lostAt: nowIso(), ...lease, lastStop: result.remoteStop.result };
            }
            saveState();
            broadcast('state');
          }
          return result;
        }).finally(() => {
          if (entry.driver === driver) entry.driver = null;
          activeDrivers.delete(driver);
        });
        return entry.cleaning;
      };

      async function prepareRetry() {
        const result = await cleanupDriver();
        if (finished || entry.cancelled || isClosing()) return false;
        if (isRemote && !['clean', 'not-started'].includes(result?.remoteStop?.result)) {
          throw new Error('The previous remote process could not be confirmed stopped.');
        }
        return true;
      }

      function subscriptionStillEligible() {
        if (!driverSpec?.bin) return true;
        const probeUnknown = Boolean(wait && from === wait && Date.parse(wait.retryAt) <= Date.now());
        const current = teloginsStore.pickCliAccount(provider, cliAccount?.id || null, computerId, { allowedAccountIds: workspaceAllowedIds(), probeUnknown, model:cliModelId });
        return cliAccount
          ? current.account?.id === cliAccount.id && current.account.profileDir === cliAccount.profileDir
          : !current.known;
      }

      async function handleUnavailableSubscription() {
        if (!from) throw new Error('The selected subscription changed before the worker turn. Check TELogins and retry.');
        if (!await prepareRetry()) return;
        attemptDone = true;
        clearWorkerTimers(entry);
        w.failover = failoverNotice;
        if (cliAccount) triedAccountIds.add(cliAccount.id);
        const preferred = from.chooseByPriority ? null : (from.requestedProvider || routePreference);
        const next = pickContinuation(preferred, [...triedAccountIds]);
        if (next.account) {
          await launchWorkerAttempt(next, from);
        } else {
          const info = { ...from, accountId: from.fromAccountId, accountLabel: from.fromAccountLabel };
          parkWorker(from.fromProvider, info, next, from.attempted, null, from.context);
        }
      }

      function retrySubscriptionLimit(event, usage, authFailure = null) {
        if (!driverSpec?.bin || (!authFailure && event.status !== 'limit_reached' && !event.limitReached)) return false;
        if (event.limitInfo?.rateLimitType === 'model_usage_credits') {
          const info = event.limitInfo;
          const matched = modelSpeedTier === 'standard' && cliAccount && creditNoticeMatchesModel(info, cliModelId);
          if (matched) teloginsStore.markModelCreditRequired(cliAccount, cliModelId, computerId);
          addUsage(usage);
          const stop = () => finalizeWorker({ok:false, error:info.reason + ' on ' + signInLabel + '.'});
          prepareRetry().then(ready => {
            if (!ready) return;
            if (!matched || accountId || usedTool || streamedText || savedSession) return stop();
            triedAccountIds.add(cliAccount.id);
            const next = teloginsStore.pickCliAccount(provider, null, computerId, {allowedAccountIds:workspaceAllowedIds(), model:cliModelId, excludeIds:[...triedAccountIds]});
            return next.account ? launchWorkerAttempt({...next, provider}, null, modelOverride) : stop();
          }).catch(err => finalizeWorker({ok:false, error:err.message}));
          return true;
        }
        addUsage(usage);
        const info = reportSubscriptionFailure(teloginsStore, event, cliAccount, signInLabel, authFailure);
        onTeloginsChange?.();
        if (!authFailure) store.appendEvent({
          type: 'account_limited', leadId: lead.id, workerId: wid, provider, accountId: info.accountId,
          resetsAt: info.resetsAt, resetsAtText: info.resetsAtText,
        });
        if (cliAccount) triedAccountIds.add(cliAccount.id);
        prepareRetry().then(async (ready) => {
          if (!ready) return;
          const next = pickContinuation(routePreference, [...triedAccountIds]);
          if (next.account) {
            await launchWorkerAttempt(next, {
              ...makeSubscriptionWait({ provider, limitInfo: info, resetsAt: info.resetsAt, attempted: true }),
              resetsAtText: info.resetsAtText,
              context: workerHandoff(provider, streamedText),
            });
          } else {
            parkWorker(provider, info, next, true, streamedText);
          }
        }).catch((err) => finalizeWorker({ ok: false, error: err.message }));
        return true;
      }

      function retryAgyModelNotOffered(event, usage) {
        if (provider !== 'antigravity' || event.status === 'completed' || agyModelRetried || streamedText) return false;
        const failure = agyModelNotOfferedFailure(event);
        if (!failure) return false;
        agyModelRetried = true;
        addUsage(usage);
        const notOffered = failure.kind === 'not-offered' && Boolean(cliAccount);
        if (notOffered) {
          teloginsStore.markModelCreditRequired(cliAccount, cliModelId, computerId, 3600_000);
          triedAccountIds.add(cliAccount.id);
        }
        w.logs.push(notOffered
          ? `[model] Antigravity account does not offer ${cliModelId}; retrying on an account that does.`
          : '[model] Antigravity could not load its model list; retrying once.');
        try {
          store.appendEvent({ type: 'worker_agy_model_retry', leadId: lead.id, workerId: wid, kind: failure.kind,
            model: cliModelId, fromAccountId: cliAccount?.id || null });
        } catch {}
        prepareRetry().then(async (ready) => {
          if (!ready || finished || entry.cancelled || isClosing()) return;
          if (!notOffered) await new Promise((resolve) => setTimeout(resolve, 3000));
          if (finished || entry.cancelled || isClosing()) return;
          const next = teloginsStore.pickCliAccount(provider, notOffered ? null : (cliAccount?.id ?? null), computerId, {
            allowedAccountIds: workspaceAllowedIds(), model: cliModelId, excludeIds: notOffered ? [...triedAccountIds] : [],
          });
          if (!next.account && (cliAccount || next.known)) {
            cleanupDriver().catch(() => {});
            finalizeWorker({ ok: false, error: failure.reason });
            return;
          }
          await launchWorkerAttempt({ ...next, provider });
        }).catch((err) => finalizeWorker({ ok: false, error: err.message }));
        return true;
      }

      function retryCodexFailure(event, usage) {
        if (retryAgyModelNotOffered(event, usage)) return true;
        if ((provider !== 'codex' && provider !== 'antigravity') || event.status === 'completed') return false;
        const failure = provider === 'codex'
          ? (codexFailure(event) || codexFailure(lastCodexError))
          : agyModelCapacityFailure(event);
        if (!failure) return false;
        if (failure.kind === 'needs-sign-in') return retrySubscriptionLimit(event, usage, failure);
        if (capacityRetried) return false;
        capacityRetried = true;
        addUsage(usage);
        nextSubscriptionModel(driver, instanceProviders[provider].models, model.id).then(async (next) => {
          if (finished || entry.cancelled || isClosing()) return;
          if (!next || !await prepareRetry()) {
            cleanupDriver().catch(() => {});
            finalizeWorker({ ok: false, error: failure.reason });
            return;
          }
          const route = teloginsStore.pickCliAccount(provider, cliAccount?.id || null, computerId, { allowedAccountIds: workspaceAllowedIds() });
          if ((cliAccount && route.account?.id !== cliAccount.id) || (!cliAccount && route.known)) {
            finalizeWorker({ ok: false, error: failure.reason });
            return;
          }
          w.modelFailover = { provider, fromModel: model.id, toModel: next.id, reason: failure.reason };
          w.logs.push(`[model-capacity] Retrying on ${next.id} with the same subscription.`);
          store.appendEvent({ type: 'worker_model_failover', leadId: lead.id, workerId: wid, ...w.modelFailover });
          await launchWorkerAttempt({ provider, account: route.account }, null, next);
        }).catch((err) => finalizeWorker({ ok: false, error: err.message }));
        return true;
      }

      function retryWorkerProviderError(event, usage) {
        if (event.status === 'completed' || w.providerErrorRetried) return false;
        const activeThread = w.cliSession?.threadId || priorThread || null;
        const corrupted = activeThread ? corruptedSessionFailure(provider, event) : null;
        const transient = !corrupted ? transientProviderFailure(provider, event) : null;
        if (!corrupted && !transient) return false;
        w.providerErrorRetried = true;
        addUsage(usage);
        const reason = (corrupted || transient).reason;
        const provLabel = provider === 'antigravity' ? 'Antigravity'
          : provider === 'claude' ? 'Claude Code'
          : provider === 'codex' ? 'Codex'
          : provider === 'grok' ? 'Grok'
          : provider;
        w.logs.push(
          corrupted
            ? `[live-cli] ${provLabel} reported a corrupted or missing session (${reason}); retrying in a fresh session.`
            : `[live-cli] ${provLabel} returned a temporary backend error (${reason}); continuing worker.`
        );
        prepareRetry().then(async (ready) => {
          if (!ready || finished || entry.cancelled || isClosing()) return;
          if (corrupted) {
            delete w.cliSession;
            delete w.agyCumulativeUsage;
            savedSession = null;
          } else if (activeThread) {
            savedSession = { provider, computerId, cwd, accountId: cliAccount?.id || null, threadId: String(activeThread) };
          }
          const route = teloginsStore.pickCliAccount(provider, cliAccount?.id || null, computerId, { allowedAccountIds: workspaceAllowedIds() });
          const nextPicked = route?.account ? { ...route, provider } : { provider, account: cliAccount || null };
          await launchWorkerAttempt(nextPicked, corrupted ? {
            fromProvider: provider,
            fromAccountId: cliAccount?.id || null,
            fromAccountLabel: signInLabel,
            attempted: true,
            context: workerHandoff(provider, streamedText),
          } : null, modelOverride);
        }).catch((err) => finalizeWorker({ ok: false, error: err.message }));
        return true;
      }

      entry.deadline = createTurnDeadline(turnTimeoutMs(turnTimeoutSec), () => {
        if (attemptDone || finished || entry.cancelled) return;
        attemptDone = true;
        cleanupDriver().catch(() => {});
        finalizeWorker({
          ok: false,
          output: streamedText || null,
          error: `Worker reached the ${turnTimeoutSec}s time limit on ${computerName} and was stopped cleanly.`,
          usage: driver.getUsage(),
        });
      });

      w.logs.push(
        isRemote
          ? `[live-cli] Launching ${driverSpec.bin} on ${computerName} (${folder}) via SSH (BatchMode, scrubbed env) · ${signInLabel}`
          : `[live-cli] Launching ${driverSpec?.bin || byoLocalUrl} in ${folder} · ${signInLabel}`
      );
      saveState();
      broadcast('state');

      driver.onEvent((ev) => {
        if (attemptDone || finished || entry.cancelled) return;
        if (['tool_call','tool_result','approval_request'].includes(ev.type)) usedTool = true;
        if (ev.type === 'turn_accepted' && ev.threadId && ['claude', 'antigravity', 'grok', 'codex'].includes(provider)) {
          w.cliSession = { provider, computerId, cwd, accountId: cliAccount?.id || null, threadId: String(ev.threadId) };
          saveState();
        } else if (ev.type === 'assistant_text_delta' && ev.text) {
          responseAcc.pushDelta(scrubSecrets(ev.text), ev.itemId || null);
          streamedText = responseAcc.render();
          w.output = streamedText;
        } else if (ev.type === 'assistant_text' && typeof ev.text === 'string') {
          if (ev.authoritative) responseAcc.replaceAll(scrubSecrets(ev.text));
          else responseAcc.setFullItem(scrubSecrets(ev.text), ev.itemId || null);
          streamedText = responseAcc.render();
          w.output = streamedText;
        } else if (ev.type === 'notice' && ev.level === 'error') {
          lastCodexError = ev;
        } else if (ev.type === 'tool_call') {
          responseAcc.markToolBoundary();
          w.logs.push(`[tool] ${scrubSecrets(String(ev.toolName || 'tool')).replace(/\s+/g, ' ').trim().slice(0, 240)}`);
        } else if (ev.type === 'tool_result') {
          responseAcc.markToolBoundary();
        } else if (ev.type === 'approval_request') {
          if (mode === 'ACT' && actPermission === 'ask') {
            approvalBroker.hold({
              lead, worker: w, turnId: wid, driver, event: ev,
              isCurrent: () => !isClosing() && leadIsCurrent(lead) && !finished
                && !attemptDone && !entry.cancelled && entry.driver === driver,
              onWaiting(card) {
                w.waitingForApproval = Boolean(card);
                w.statusLine = card ? WAITING_FOR_APPROVAL + card.summary : '';
                if (card) entry.deadline.pause();
                else if (!finished && !attemptDone && !entry.cancelled) entry.deadline.resume();
              },
              onTimeout(card) {
                w.approvalNotices ??= [];
                w.approvalNotices.push(`Tool approval timed out and was denied by the hub: ${card.summary}`);
                w.logs.push('[permission] Declined after the unattended approval timeout.');
              },
            });
          } else {
            const allow = mode === 'ACT';
            w.logs.push(`[permission] ${scrubSecrets(String(ev.summary || 'tool use')).slice(0, 140)} — ${allow ? 'allowed' : 'refused'}`);
            Promise.resolve(driver.answerApproval(ev.approvalId, allow ? 'approve' : 'deny')).catch(() => {});
          }
        } else if (ev.type === 'turn_completed') {
          attemptDone = true;
          const usage = driver.getUsage();
          if (isRemote && ev.stopReason === 'connection_lost') {
            const approvalHeld = w.waitingForApproval;
            finished = true;
            void cleanupDriver(true).then(() => entry.release?.(), () => entry.release?.());
            activeWorkers.delete(wid);
            w.status = 'connection-lost';
            w.output = withApprovalNotices(streamedText || w.output, w) || null;
            addUsage(usage);
            w.remoteRecovery = { computerId, lostAt: nowIso(), sshTarget: remoteTarget, ...w.remoteLease };
            w.restartDispatch.pending = !approvalHeld && w.restartDispatch.attempt < 1;
            const message = `Connection lost on ${computerName}`;
            w.statusLine = w.restartDispatch.pending
              ? `${message}. Will retry when ${computerName} is back.`
              : `${message}. ${approvalHeld ? 'Tool approval expired.' : 'The automatic retry was used.'}`;
            onWorkerNotice(lead, w, 'worker_connection_lost', w.statusLine);
            if (!w.restartDispatch.pending) {
              w.recoveryTerminal = true;
              w.error = w.statusLine;
              onWorkerTerminal(lead, w);
            }
            return;
          }
          const refused = isProviderSafetyRefusal(ev) || ev.haltRetries === true;
          const ok = ev.status === 'completed' && !refused;
          if (isClosing() && !ok) return;
          if (!refused && (retryCodexFailure(ev, usage) || retrySubscriptionLimit(ev, usage) || retryWorkerProviderError(ev, usage))) return;
          cleanupDriver().catch(() => {});
          const finalText = ok && typeof ev.text === 'string'
            ? responseAcc.reconcileFinal(scrubSecrets(ev.text), { preserveEarlierSegments: provider !== 'codex' })
            : (streamedText || (typeof ev.text === 'string' ? scrubSecrets(ev.text) : ''));
          finalizeWorker({
            ok,
            refused,
            output: ok ? [
              failoverNotice && `Continued on ${failoverNotice.toAccountLabel} (${failoverNotice.reasonKind === 'needs-sign-in' ? 'sign-in required' : 'subscription limit'}).`,
              w.modelFailover && `Model at capacity: ${w.modelFailover.fromModel} → ${w.modelFailover.toModel}.`,
              finalText,
            ].filter(Boolean).join('\n\n') : finalText,
            error: ok ? null : (codexFailure(ev)?.reason || ev.text || 'Worker CLI did not complete.'),
            usage,
          });
          return;
        }
        const now = Date.now();
        checkpointProgress();
        if (now - lastEmitAt > 150) {
          lastEmitAt = now;
          broadcast('state');
        }
      });

      const beforeDispatch = saveBeforeDispatch();
      (async () => {
        try {
          await beforeDispatch;
          if (attemptDone || finished || entry.cancelled || isClosing()) return;
          if (lead.workspaceId !== workspaceId || !workerPlacementAllowed(lead, computerId, folder))
            throw new Error('Workspace computer permission changed.');
          if (!subscriptionStillEligible()) {
            await handleUnavailableSubscription();
            return;
          }
          await driver.startThread({ cwd, model: cliModelId });
          if (attemptDone || finished || entry.cancelled || isClosing()) return;
          if (lead.workspaceId !== workspaceId || !workerPlacementAllowed(lead, computerId, folder))
            throw new Error('Workspace computer permission changed.');
          if (!subscriptionStillEligible()) {
            await handleUnavailableSubscription();
            return;
          }
          if (attemptFailover) {
            failoverNotice = attemptFailover;
            w.logs.push(`[handoff] Continuing on ${instanceProviders[provider].name} · ${failoverNotice.toAccountLabel}.`);
            store.appendEvent({ type: 'worker_subscription_failover', leadId: lead.id, workerId: wid, ...failoverNotice });
          }
          await driver.sendTurn(provider === 'claude' || !reachWords.trim() ? attemptPrompt : `${reachWords.trim()}\n\n${attemptPrompt}`, { model: cliModelId });
        } catch (err) {
          if (attemptDone || finished || entry.cancelled) return;
          attemptDone = true;
          const errUsage = driver.getUsage();
          if (retryCodexFailure(err, errUsage) || retrySubscriptionLimit(err, errUsage) || retryWorkerProviderError(err, errUsage)) return;
          cleanupDriver().catch(() => {});
          finalizeWorker({
            ok: false,
            output: streamedText || null,
            error: scrubSecrets(err?.message || 'Worker driver failed to start.'),
          });
        }
      })();
      // Let startThread begin before returning the dispatch receipt, without waiting for provider RPC.
      await beforeDispatch.catch(() => {});
    };

    store.appendEvent({
      type: 'worker_started',
      leadId: lead.id,
      workerId: wid,
      computerId,
      folder,
      provider,
      model: resolvedModel.id,
      effort,
      mode,
    });
    if (wait) {
      store.appendEvent({ type: 'worker_resumed', leadId: lead.id, workerId: wid, provider: resumePick.provider });
      await launchWorkerAttempt(resumePick, wait);
    } else if (initialLimit) {
      if (initialContinuation.account) {
        await launchWorkerAttempt(initialContinuation, {
          ...makeSubscriptionWait({ provider, limitInfo: initialLimit, resetsAt: initialLimit.resetsAt }),
          context: workerHandoff(provider),
        });
      } else {
        parkWorker(provider, initialLimit, initialContinuation, false);
        return { ok: true, status: 202, worker: w, preflight: routing.preflight, state: fullSnapshot() };
      }
    } else {
      await launchWorkerAttempt(initialPick);
    }

    return { ok: true, status: 201, worker: w, preflight: routing.preflight, state: snap };
    } finally {
      if (!localGpuOffloadOwned) releaseOffloadLeaseOnce();
    }
  }

  async function resumeParkedWorkers(lead) {
    for (const worker of [...lead.workers].reverse()) {
      if (isClosing() || getExecMode() !== 'live-cli') return;
      const wait = worker.subscriptionWait;
      if (!wait || worker.parentRoute?.workspaceId !== lead.workspaceId
          || !workerPlacementAllowed(lead, worker.computerId, worker.folder)) continue;
      await dispatchWorker(lead, {
        computerId: worker.computerId,
        folder: worker.folder,
        mode: worker.mode,
        provider: wait.requestedProvider,
        model: wait.modelId,
        objective: worker.objective,
        touchedFiles: wait.touchedFiles,
        checks: wait.checks,
      }, { retained: worker });
    }
  }

  return {
    dispatchWorker,
    resumeParkedWorkers,
    stopWorker,
    stopAllForLead,
    stopAll,
    getActiveWorkerPids,
    getActiveWorkerStatus,
    isStoppingWorker: (id) => activeWorkers.get(id)?.cancelled === true,
    shedNewestWorker,
  };
}
