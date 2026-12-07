/**
 * auto-worker-placement.mjs — Automatic worker computer placement over TEHarness's
 * bundled Fleet V6 `choosePlacement` engine (`server/vendor/fleet/runtime/src/lib/fleet-placement.js`).
 *
 * Uses live FRA / ToolsEnabled Connect + local resource readings and workspace grants
 * so workers automatically offload to idle connected workstations (e.g. Windows `win32`
 * or Linux peers with `allowWorkers: true`) instead of hard-pinning to `local`, while
 * strictly excluding viewer-only devices (`allowWorkers: false`), offline peers,
 * disallowed workspaces/folders, and incompatible providers or platforms.
 */
import fleetPlacementModule from '../vendor/fleet/runtime/src/lib/fleet-placement.js';

const {
  demandOf,
  choosePlacement,
  DEFAULT_MEMORY_FLOOR_BYTES,
} = fleetPlacementModule;

const RESOURCE_MAX_AGE_MS = 120_000;

export function isAutoComputerSelection(raw) {
  if (raw === undefined || raw === null) return true;
  const norm = String(raw).trim().toLowerCase();
  return norm === '' || norm === 'auto';
}

function finiteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

const EXPLICIT_HOST_DIRECTIVE_RE = /(?:(?:you\s+are|i\s+am|currently|strictly|pinned\s+to)\s+)?(?:running|executing|working)\s+directly\s+on\s+([A-Za-z0-9._-]+)|(?:strictly|only|pinned)\s+(?:on|to)\s+([A-Za-z0-9._-]+)/gi;
const HOST_LOCK_PHRASE_RE = /\b(?:(?:you\s+are|i\s+am|currently|strictly|pinned\s+to)\s+)?(?:running|executing|working)\s+directly\s+on\s+[A-Za-z0-9._-]+\b|\bdo\s+not\s+(?:spill|reroute|offload|emit\s+any\s+teharness\s+reach)\b/i;

function squashHostKey(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function findExplicitHostBoundTarget(objective, descriptors) {
  const text = String(objective || '');
  if (!text) return null;
  EXPLICIT_HOST_DIRECTIVE_RE.lastIndex = 0;
  let match;
  while ((match = EXPLICIT_HOST_DIRECTIVE_RE.exec(text)) !== null) {
    const rawHost = (match[1] || match[2] || '').trim();
    const key = squashHostKey(rawHost);
    if (!key || key.length < 3) continue;
    for (const desc of descriptors) {
      for (const alias of desc.aliases || []) {
        const ak = squashHostKey(alias);
        if (ak && (ak === key || (ak.length >= 5 && key.length >= 5 && (ak.startsWith(key) || key.startsWith(ak))))) {
          return desc;
        }
      }
    }
  }
  return null;
}

function normalizePlatform(raw, fallback = null) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return fallback;
  if (s === 'win32' || s === 'windows' || s.startsWith('win')) return 'win32';
  if (s === 'darwin' || s === 'macos' || s === 'mac') return 'darwin';
  if (s === 'linux') return 'linux';
  return fallback;
}

function toFleetResources(raw, nowMs) {
  if (!raw || typeof raw !== 'object') return null;
  const cpuBusy = finiteNumber(raw.cpuBusyPercent) ? raw.cpuBusyPercent
    : (finiteNumber(raw.cpu?.busyPercent) ? raw.cpu.busyPercent : null);
  const cpuCount = Number.isInteger(raw.cpuCount) ? raw.cpuCount
    : (Number.isInteger(raw.cpu?.logicalProcessors) ? raw.cpu.logicalProcessors
      : (Number.isInteger(raw.cores) ? raw.cores : null));
  const availMem = finiteNumber(raw.availMemBytes) ? raw.availMemBytes
    : (finiteNumber(raw.memory?.physicalAvailableBytes) ? raw.memory.physicalAvailableBytes
      : (finiteNumber(raw.availableBytes) ? raw.availableBytes : null));
  const totalMem = finiteNumber(raw.totalMemBytes) ? raw.totalMemBytes
    : (finiteNumber(raw.memory?.physicalTotalBytes) ? raw.memory.physicalTotalBytes
      : (finiteNumber(raw.totalBytes) ? raw.totalBytes : null));
  const measuredAtMs = finiteNumber(raw.measuredAtMs) ? raw.measuredAtMs : nowMs;
  return {
    measuredAtMs,
    maxAgeMs: finiteNumber(raw.maxAgeMs) ? raw.maxAgeMs : RESOURCE_MAX_AGE_MS,
    cpu: {
      busyPercent: cpuBusy,
      logicalProcessors: cpuCount,
    },
    memory: {
      physicalAvailableBytes: availMem,
      physicalTotalBytes: totalMem,
    },
  };
}

function fleetWidthMode(fleetMode) {
  const norm = String(fleetMode || '').trim().toLowerCase();
  if (norm === 'max') return 'ultrafast';
  if (norm === 'extra') return 'fast';
  return undefined;
}

/**
 * Selects the best authorized computer for a worker using bundled Fleet V6 `choosePlacement`.
 *
 * Returns:
 *   {
 *     computerId: 'local' | '<pairId or computerId>',
 *     connectComp: object | null,
 *     folder: string | null,
 *     decision: object,
 *     candidates: Array<object>,
 *   }
 */
export function selectAutoWorkerComputer({
  lead,
  objective = '',
  effort = '',
  automaticComputeManagement = true,
  fleetMode = 'normal',
  isFleetModeActive = true,
  requestedFolder = '',
  requestedProvider = '',
  requestedKind = '',
  delegation = false,
  actPermission = 'full',
  localComputerId = 'local',
  localPlatform = process.platform,
  localAllowWorkers = true,
  localFolder = '',
  workspaceRebaseRoots = [],
  resourcesSnapshot = null,
  fleetDevices = [],
  sshComputers = [],
  sshFolderForComputer = null,
  checkAdmission = null,
  isConnectWorkComputerEligible = () => false,
  connectWorkerComputerAllowed = () => ({ allowed: false, folder: null }),
  connectWorkerProviders = () => new Set(['claude', 'codex', 'grok']),
  workerPlacementAllowed = () => true,
  memoryFloorBytes = DEFAULT_MEMORY_FLOOR_BYTES,
  nowMs = Date.now(),
  ignoreFleetOff = false,
} = {}) {
  const localFleetId = String(localComputerId || 'local').trim() || 'local';
  const snapshotDevices = Array.isArray(resourcesSnapshot?.devices) ? resourcesSnapshot.devices : [];
  const snapshotResById = resourcesSnapshot?.resourcesById && typeof resourcesSnapshot.resourcesById === 'object'
    ? resourcesSnapshot.resourcesById
    : {};
  const resById = new Map();
  for (const dev of snapshotDevices) {
    if (!dev || typeof dev.id !== 'string') continue;
    resById.set(dev.id, dev);
  }

  const evalAdmission = (cid) => {
    if (typeof checkAdmission !== 'function') return { ok: true };
    try {
      const verdict = checkAdmission(cid);
      if (verdict && verdict.ok === false) return verdict;
    } catch {}
    return { ok: true };
  };

  const localDev = resById.get('local') || null;
  const localRes = toFleetResources(localDev?.resources || snapshotResById.local || null, nowMs);
  const localGranted = Boolean(localAllowWorkers !== false && workerPlacementAllowed(lead, 'local', localFolder || undefined));
  const localAdmission = localGranted ? evalAdmission('local') : { ok: true };

  const rawExplicitProvider = String(requestedProvider || '').trim().toLowerCase();
  const explicitProvider = (rawExplicitProvider === 'agy' || rawExplicitProvider === 'gemini')
    ? 'antigravity'
    : rawExplicitProvider;
  const hasExplicitProvider = Boolean(explicitProvider && explicitProvider !== 'auto');
  const connectAllowedByMode = Boolean(
    (ignoreFleetOff || isFleetModeActive)
    && !(delegation && actPermission === 'ask')
    && requestedKind !== 'teci-api'
    && requestedKind !== 'teci'
  );

  // Merge FRA/Fleet device inventory with live resource probe rows, deduplicated by pairId / computerId.
  const mergedPeers = new Map();
  for (const row of Array.isArray(fleetDevices) ? fleetDevices : []) {
    if (!row || row.transport === 'local' || row.computerId === localFleetId) continue;
    const key = row.connectedPairId || row.computerId;
    if (!key) continue;
    mergedPeers.set(key, { ...row });
  }
  for (const dev of snapshotDevices) {
    if (!dev || dev.id === 'local' || dev.transport === 'local') continue;
    if (!dev.id.startsWith('pair-') && !dev.id.startsWith('device-')) continue;
    const prev = mergedPeers.get(dev.id);
    if (prev) {
      mergedPeers.set(dev.id, {
        ...prev,
        label: prev.label || dev.name || dev.id,
        platform: prev.platform || dev.platform,
        folder: prev.folder || dev.folder,
        status: dev.status || prev.status,
        clis: Array.isArray(dev.clis) && dev.clis.length ? dev.clis : prev.clis,
        allowWorkers: prev.allowWorkers !== false && dev.allowWorkers !== false && dev.workAllowed !== false,
        deviceWorkAllowed: prev.deviceWorkAllowed !== false && dev.workAllowed !== false,
      });
    } else {
      mergedPeers.set(dev.id, {
        computerId: dev.id,
        connectedPairId: dev.id.startsWith('pair-') ? dev.id : null,
        label: dev.name || dev.id,
        platform: dev.platform || '',
        folder: dev.folder || '',
        allowWorkers: dev.allowWorkers !== false && dev.workAllowed !== false,
        policyAllowWorkers: dev.allowWorkers !== false,
        deviceWorkAllowed: dev.workAllowed !== false,
        status: dev.status || 'connected',
        transport: dev.transport || 'ToolsEnabled Connect',
        clis: Array.isArray(dev.clis) ? dev.clis : [],
      });
    }
  }

  const computers = [];
  const allowedIds = [];
  const peerByFleetId = new Map();
  const sshByFleetId = new Map();
  const folderByFleetId = new Map();
  const candidates = [];

  const localRow = {
    computerId: localFleetId,
    enrolled: true,
    reachable: true,
    qualified: true,
    allowWorkers: localGranted,
    platform: normalizePlatform(localDev?.platform || localDev?.resources?.platform, localPlatform),
    ...(localRes ? { resources: localRes } : {}),
    ...(localAdmission.ok === false ? { agents: { running: 1, capacity: 1 } } : {}),
  };
  computers.push(localRow);
  if (localGranted) allowedIds.push(localFleetId);
  candidates.push({
    computerId: 'local',
    fleetComputerId: localFleetId,
    label: localDev?.name || 'This computer',
    platform: localRow.platform,
    transport: 'local',
    eligible: localGranted,
    reason: localGranted ? (localAdmission.ok === false ? `AT_CAPACITY:${localAdmission.code || 'limit'}` : 'ELIGIBLE') : 'LOCAL_WORKERS_DISABLED',
    admissionOk: localAdmission.ok !== false,
    ...(localAdmission.ok === false ? { admissionCode: localAdmission.code || null, admissionMessage: localAdmission.message || null } : {}),
    cpuBusyPercent: localRes?.cpu?.busyPercent ?? null,
    logicalProcessors: localRes?.cpu?.logicalProcessors ?? null,
    physicalAvailableBytes: localRes?.memory?.physicalAvailableBytes ?? null,
  });

  let eligiblePeerCount = 0;
  for (const peer of mergedPeers.values()) {
    const fleetId = String(peer.computerId || peer.connectedPairId || '').trim();
    const pairId = peer.connectedPairId || (fleetId.startsWith('pair-') ? fleetId : null);
    if (!fleetId || fleetId === localFleetId) continue;
    const probeDev = (pairId && resById.get(pairId)) || resById.get(fleetId) || null;
    const mergedPeer = probeDev ? {
      ...peer,
      clis: Array.isArray(probeDev.clis) && probeDev.clis.length ? probeDev.clis : peer.clis,
      platform: peer.platform || probeDev.platform || probeDev.resources?.platform || '',
      folder: peer.folder || probeDev.folder || '',
      status: probeDev.status || peer.status,
    } : peer;
    const peerRes = toFleetResources(probeDev?.resources || mergedPeer.resources || null, nowMs);
    const peerPlatform = normalizePlatform(mergedPeer.platform, null);

    let eligible = true;
    let reason = 'ELIGIBLE';
    let resolvedFolder = mergedPeer.folder || null;
    let admission = { ok: true };

    if (!connectAllowedByMode) {
      eligible = false;
      reason = !ignoreFleetOff && !isFleetModeActive
        ? 'FLEET_OFF'
        : (delegation && actPermission === 'ask' ? 'APPROVAL_MODE_LOCAL_ONLY' : 'REQUESTED_KIND_LOCAL_ONLY');
    } else if (!automaticComputeManagement) {
      eligible = false;
      reason = 'AUTO_COMPUTE_DISABLED';
    } else if (!isConnectWorkComputerEligible(mergedPeer)) {
      eligible = false;
      reason = mergedPeer.allowWorkers === false || mergedPeer.policyAllowWorkers === false || mergedPeer.deviceWorkAllowed === false
        ? 'WORKERS_DISABLED'
        : 'PEER_UNREACHABLE';
    } else {
      const wsCheck = connectWorkerComputerAllowed(lead, mergedPeer, requestedFolder, Boolean(delegation));
      if (!wsCheck?.allowed) {
        eligible = false;
        reason = wsCheck?.reason === 'viewer_only' ? 'WORKERS_DISABLED' : 'WORKSPACE_NOT_GRANTED';
      } else {
        resolvedFolder = wsCheck.folder || mergedPeer.folder || null;
        if (hasExplicitProvider && !connectWorkerProviders(mergedPeer).has(explicitProvider)) {
          eligible = false;
          reason = 'PROVIDER_UNAVAILABLE';
        } else {
          admission = evalAdmission(pairId || fleetId);
        }
      }
    }

    const row = {
      computerId: fleetId,
      ...(pairId ? { connectedPairId: pairId } : {}),
      enrolled: true,
      reachable: !['offline', 'paused', 'unavailable'].includes(String(mergedPeer.status || '').toLowerCase()),
      qualified: true,
      allowWorkers: eligible,
      ...(peerPlatform ? { platform: peerPlatform } : {}),
      ...(peerRes ? { resources: peerRes } : {}),
      ...(eligible && admission.ok === false ? { agents: { running: 1, capacity: 1 } } : {}),
    };
    computers.push(row);
    if (eligible) {
      allowedIds.push(fleetId);
      peerByFleetId.set(fleetId, mergedPeer);
      if (pairId) peerByFleetId.set(pairId, mergedPeer);
      folderByFleetId.set(fleetId, resolvedFolder);
      eligiblePeerCount += 1;
    }
    candidates.push({
      computerId: pairId || fleetId,
      fleetComputerId: fleetId,
      label: mergedPeer.label || pairId || fleetId,
      platform: peerPlatform,
      transport: 'ToolsEnabled Connect',
      folder: resolvedFolder,
      eligible,
      reason: eligible && admission.ok === false ? `AT_CAPACITY:${admission.code || 'limit'}` : reason,
      admissionOk: admission.ok !== false,
      ...(admission.ok === false ? { admissionCode: admission.code || null, admissionMessage: admission.message || null } : {}),
      cpuBusyPercent: peerRes?.cpu?.busyPercent ?? null,
      logicalProcessors: peerRes?.cpu?.logicalProcessors ?? null,
      physicalAvailableBytes: peerRes?.memory?.physicalAvailableBytes ?? null,
    });
  }

  const activeConnectNameKeys = new Set();
  for (const peer of mergedPeers.values()) {
    if (!peer || peer.status === 'offline' || peer.status === 'paused') continue;
    const key = String(peer.label || peer.name || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
    if (key) activeConnectNameKeys.add(key);
  }

  for (const sshComp of Array.isArray(sshComputers) ? sshComputers : []) {
    if (!sshComp || sshComp.local || !sshComp.id || sshComp.id === 'local' || !sshComp.sshTarget) continue;
    const sshId = String(sshComp.id).trim();
    if (!sshId || sshId === localFleetId) continue;
    const sshNameKey = String(sshComp.name || sshComp.sshTarget || sshId).trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
    if (sshNameKey && activeConnectNameKeys.has(sshNameKey)) continue;
    const rawSshRes = sshComp.probe?.resources || snapshotResById[sshId] || null;
    const sshRes = toFleetResources(rawSshRes, nowMs);
    const sshPlatform = normalizePlatform(sshComp.platform, 'linux');
    const resolvedFolder = (typeof sshFolderForComputer === 'function' ? sshFolderForComputer(sshComp) : null)
      || sshComp.probe?.home
      || sshComp.home
      || '~';
    const sshVendors = new Set(Array.isArray(sshComp.vendors) ? sshComp.vendors : []);
    if (!sshVendors.size && sshComp.probe?.clis && typeof sshComp.probe.clis === 'object') {
      const binMap = { claude: 'claude', codex: 'codex', grok: 'grok', agy: 'antigravity' };
      for (const [bin, ok] of Object.entries(sshComp.probe.clis)) {
        if (ok && binMap[bin]) sshVendors.add(binMap[bin]);
      }
    }

    let eligible = true;
    let reason = 'ELIGIBLE';
    let admission = { ok: true };
    const reachable = sshComp.probe?.reachable === true || sshComp.reachable === true;

    if (!connectAllowedByMode) {
      eligible = false;
      reason = !ignoreFleetOff && !isFleetModeActive
        ? 'FLEET_OFF'
        : (delegation && actPermission === 'ask' ? 'APPROVAL_MODE_LOCAL_ONLY' : 'REQUESTED_KIND_LOCAL_ONLY');
    } else if (!automaticComputeManagement) {
      eligible = false;
      reason = 'AUTO_COMPUTE_DISABLED';
    } else if (sshComp.allowWorkers === false || sshComp.workAllowed === false) {
      eligible = false;
      reason = 'WORKERS_DISABLED';
    } else if (!reachable || sshComp.status === 'offline') {
      eligible = false;
      reason = 'PEER_UNREACHABLE';
    } else if (!workerPlacementAllowed(lead, sshId, resolvedFolder || undefined)) {
      eligible = false;
      reason = 'WORKSPACE_NOT_GRANTED';
    } else if (hasExplicitProvider && sshVendors.size > 0 && !sshVendors.has(explicitProvider)) {
      eligible = false;
      reason = 'PROVIDER_UNAVAILABLE';
    } else {
      admission = evalAdmission(sshId);
    }

    const row = {
      computerId: sshId,
      enrolled: true,
      reachable,
      qualified: true,
      allowWorkers: eligible,
      platform: sshPlatform,
      ...(sshRes ? { resources: sshRes } : {}),
      ...(eligible && admission.ok === false ? { agents: { running: 1, capacity: 1 } } : {}),
    };
    computers.push(row);
    if (eligible) {
      allowedIds.push(sshId);
      sshByFleetId.set(sshId, sshComp);
      folderByFleetId.set(sshId, resolvedFolder);
      eligiblePeerCount += 1;
    }
    candidates.push({
      computerId: sshId,
      fleetComputerId: sshId,
      label: sshComp.name || sshId,
      platform: sshPlatform,
      transport: 'SSH',
      folder: resolvedFolder,
      eligible,
      reason: eligible && admission.ok === false ? `AT_CAPACITY:${admission.code || 'limit'}` : reason,
      admissionOk: admission.ok !== false,
      ...(admission.ok === false ? { admissionCode: admission.code || null, admissionMessage: admission.message || null } : {}),
      cpuBusyPercent: sshRes?.cpu?.busyPercent ?? null,
      logicalProcessors: sshRes?.cpu?.logicalProcessors ?? null,
      physicalAvailableBytes: sshRes?.memory?.physicalAvailableBytes ?? null,
    });
  }

  if (eligiblePeerCount === 0) {
    return {
      computerId: 'local',
      connectComp: null,
      sshComp: null,
      folder: localFolder || null,
      decision: {
        computerId: localFleetId,
        code: automaticComputeManagement ? 'LOCAL_ONLY_NO_ELIGIBLE_PEERS' : 'AUTO_COMPUTE_DISABLED',
        reason: !automaticComputeManagement
          ? 'Automatic compute management is off.'
          : 'No eligible Connect peer computers are available for this worker; running locally.',
        decidedAtMs: nowMs,
      },
      candidates,
    };
  }

  const normEffort = String(effort || '').trim().toLowerCase();
  const widthMode = fleetWidthMode(fleetMode);
  const contractStub = {
    objective: String(objective || '').trim(),
    ...(normEffort ? { productEffort: normEffort } : {}),
    ...(widthMode ? { widthMode } : {}),
    constraints: {
      allowedComputerIds: allowedIds,
    },
  };
  const effectiveRebaseRoots = [];
  const seenRebaseRoots = new Set();
  const addRebaseRoot = (raw) => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim().replace(/\\/g, '/').replace(/\/+$/, '');
    if (!trimmed.startsWith('/') || trimmed === '/') return;
    if (seenRebaseRoots.has(trimmed)) return;
    seenRebaseRoots.add(trimmed);
    effectiveRebaseRoots.push(trimmed);
  };
  for (const r of Array.isArray(workspaceRebaseRoots) ? workspaceRebaseRoots : []) addRebaseRoot(r);
  addRebaseRoot(localFolder);
  addRebaseRoot(lead?.workspace);
  for (const f of folderByFleetId.values()) addRebaseRoot(f);

  // Dynamic check for explicit host-bound prose ("You ARE running directly on <Host> right now")
  // against live workspace computers (zero hardcoded hostnames). Never spill host-bound work
  // onto an unrelated computer or incompatible OS!
  const hostDescriptors = [
    {
      kind: 'local',
      computerId: 'local',
      fleetId: localFleetId,
      platform: normalizePlatform(localPlatform, process.platform),
      aliases: [localDev?.name, localComputerId, 'local'].filter((v) => v && v !== 'local'),
    },
    ...[...peerByFleetId.entries()].map(([fid, peer]) => ({
      kind: 'connect',
      computerId: peer.connectedPairId || peer.computerId,
      fleetId: fid,
      peer,
      folder: folderByFleetId.get(fid) || peer.folder || null,
      platform: normalizePlatform(peer.platform || resById.get(peer.connectedPairId || peer.computerId)?.platform, null),
      aliases: [peer.label, peer.name, peer.computerId, peer.connectedPairId].filter(Boolean),
    })),
    ...[...sshByFleetId.entries()].map(([fid, sshComp]) => ({
      kind: 'ssh',
      computerId: sshComp.id,
      fleetId: fid,
      sshComp,
      folder: folderByFleetId.get(fid) || null,
      platform: normalizePlatform(sshComp.platform || sshComp.probe?.platform, 'linux'),
      aliases: [sshComp.name, sshComp.id, sshComp.host].filter(Boolean),
    })),
  ];
  const explicitBound = findExplicitHostBoundTarget(objective, hostDescriptors);
  const explicitHostBound = Boolean(explicitBound || HOST_LOCK_PHRASE_RE.test(String(objective || '')));
  if (explicitBound) {
    const decision = {
      computerId: explicitBound.fleetId,
      code: 'EXPLICIT_HOST_BOUND',
      reason: `Objective explicitly binds ${explicitBound.aliases[0] || explicitBound.computerId}; kept pinned without cross-host spillover.`,
      decidedAtMs: nowMs,
    };
    if (explicitBound.kind === 'connect') {
      return {
        computerId: explicitBound.computerId,
        connectComp: explicitBound.peer,
        sshComp: null,
        folder: explicitBound.folder,
        decision,
        candidates,
      };
    }
    if (explicitBound.kind === 'ssh') {
      return {
        computerId: explicitBound.computerId,
        connectComp: null,
        sshComp: explicitBound.sshComp,
        folder: explicitBound.folder,
        decision,
        candidates,
      };
    }
    return {
      computerId: 'local',
      connectComp: null,
      sshComp: null,
      folder: localFolder || null,
      decision,
      candidates,
    };
  }

  const rawDemand = demandOf(contractStub, {
    memoryFloorBytes,
    workspaceRoot: localFolder || lead?.workspace || null,
    ...(effectiveRebaseRoots.length > 0 ? { rebaseRoots: effectiveRebaseRoots } : {}),
  });
  // Preserve D354 FRA cross-OS capacity spillover ONLY for genuinely portable workspace prose
  // (never when systemBoundProse or explicit host-binding is present!).
  const demand = (rawDemand?.proseOnlyPlatform === true && rawDemand?.noCrossOsCapacitySpill === true && rawDemand?.systemBoundProse !== true && !explicitHostBound && peerByFleetId.size > 0)
    ? { ...rawDemand, noCrossOsCapacitySpill: false }
    : (explicitHostBound ? { ...rawDemand, noCrossOsCapacitySpill: true, systemBoundProse: true } : rawDemand);
  const decision = choosePlacement({
    computers,
    localComputerId: localFleetId,
    demand,
    nowMs,
    allowedComputerIds: allowedIds,
  });

  if (decision.computerId && decision.computerId !== localFleetId) {
    const chosenPeer = peerByFleetId.get(decision.computerId) || null;
    if (chosenPeer) {
      const displayId = chosenPeer.connectedPairId || chosenPeer.computerId;
      return {
        computerId: displayId,
        connectComp: chosenPeer,
        sshComp: null,
        folder: folderByFleetId.get(decision.computerId) || chosenPeer.folder || null,
        decision,
        candidates,
      };
    }
    const chosenSsh = sshByFleetId.get(decision.computerId) || null;
    if (chosenSsh) {
      return {
        computerId: chosenSsh.id,
        connectComp: null,
        sshComp: chosenSsh,
        folder: folderByFleetId.get(decision.computerId) || null,
        decision,
        candidates,
      };
    }
  }

  return {
    computerId: 'local',
    connectComp: null,
    sshComp: null,
    folder: localFolder || null,
    decision,
    candidates,
  };
}

/**
 * Selects the best workspace computer for a new direct lead, honoring Launch Capacity
 * limits (`maxCpuPercent`, `maxLoadPerCore`, `maxConcurrentClis`, memory) even when Fleet is Off.
 *
 * - `mode === 'auto'`: always picks the least-busy admitted computer across the workspace.
 * - `mode === 'spill-when-limited'`: keeps the workspace primary computer when it is admitted,
 *   and automatically spills to the least-busy admitted computer when primary is CPU/load/slot-limited
 *   or unreachable.
 */
export function selectAutoLeadComputer({
  candidates = [],
  primaryComputerId = null,
  mode = 'spill-when-limited',
} = {}) {
  const valid = (Array.isArray(candidates) ? candidates : []).filter((c) =>
    c && typeof c.id === 'string' && c.id && c.allowed !== false && c.reachable !== false && c.supportsProvider !== false
  );
  if (!valid.length) return { computerId: null, spilled: false, reason: 'NO_VALID_COMPUTER', candidate: null };

  const primary = primaryComputerId ? valid.find((c) => c.id === primaryComputerId) || null : null;
  if (mode !== 'auto' && primary && primary.admission?.ok !== false) {
    return { computerId: primary.id, spilled: false, reason: 'PRIMARY_ADMITTED', candidate: primary };
  }

  const admitted = valid.filter((c) => c.admission?.ok !== false);
  const pool = admitted.length ? admitted : valid;
  const idleCoresOf = (c) => (
    finiteNumber(c.cpuPercent) && Number.isInteger(c.cores) && c.cores > 0
      ? (c.cores * (100 - Math.min(100, Math.max(0, c.cpuPercent)))) / 100
      : -1
  );
  const loadScoreOf = (c) => {
    if (!finiteNumber(c.cpuPercent)) return null;
    const active = Math.max(Number(c.activeSlots) || 0, Number(c.workingLeads) || 0);
    return c.cpuPercent + active * 6;
  };
  const ranked = [...pool].sort((a, b) => {
    const aScore = loadScoreOf(a);
    const bScore = loadScoreOf(b);
    const aHasCpu = aScore !== null;
    const bHasCpu = bScore !== null;
    if (aHasCpu !== bHasCpu) return aHasCpu ? -1 : 1;
    if (mode === 'auto') {
      const difference = idleCoresOf(b) - idleCoresOf(a);
      if (difference !== 0) return difference;
    }
    if (aHasCpu && bHasCpu && aScore !== bScore) return aScore - bScore;
    const idleDiff = idleCoresOf(b) - idleCoresOf(a);
    if (idleDiff !== 0) return idleDiff;
    const slotsDiff = (Number(a.activeSlots) || 0) - (Number(b.activeSlots) || 0);
    if (slotsDiff !== 0) return slotsDiff;
    const aPrim = a.id === primaryComputerId ? 0 : 1;
    const bPrim = b.id === primaryComputerId ? 0 : 1;
    return aPrim - bPrim;
  });

  const winner = ranked[0];
  const spilled = Boolean(primaryComputerId && winner.id !== primaryComputerId);
  const reason = mode === 'auto'
    ? (admitted.length ? 'AUTO_LEAST_BUSY' : 'AUTO_ALL_LIMITED_LEAST_BUSY')
    : (spilled ? `SPILLED_FROM_PRIMARY:${primary?.admission?.code || 'unavailable'}` : 'PRIMARY_ALL_LIMITED');
  return { computerId: winner.id, spilled, reason, candidate: winner };
}
