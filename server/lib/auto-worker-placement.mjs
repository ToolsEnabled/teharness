/**
 * auto-worker-placement.mjs — Automatic worker computer placement over TEHarness's
 * bundled Fleet V6 `choosePlacement` engine (`server/vendor/fleet/runtime/src/lib/fleet-placement.js`).
 *
 * Uses live FRA / ToolsEnabled Connect + local resource readings and workspace grants
 * so workers automatically offload to idle connected workstations (e.g. Windows `win32`,
 * macOS `darwin`, or Linux peers with `allowWorkers: true`) instead of hard-pinning to
 * `local`, while strictly excluding viewer-only devices (`allowWorkers: false`),
 * `microvm-luks2` confined workspaces (`teharness:D405`), offline peers, disallowed
 * workspaces/folders, and incompatible providers or platforms.
 */
import fleetPlacementModule from '../vendor/fleet/runtime/src/lib/fleet-placement.js';

const {
  demandOf,
  choosePlacement,
  DEFAULT_MEMORY_FLOOR_BYTES,
} = fleetPlacementModule;

export const RESOURCE_MAX_AGE_MS = 300_000;
export const LINUX_RUNTIME_MODES = Object.freeze(['native', 'wsl2', 'vz']);
export const LOCALITY_PENALTY_UNMIRRORED = 35;
export const LOCALITY_PENALTY_OS_MISMATCH = 60;
const ALL_CONNECT_DEFAULT_PROVIDERS = Object.freeze(['claude', 'codex', 'grok', 'antigravity']);

const POSIX_PATH_IN_TEXT_RE = /(?:^|[\s"'`=(])(\/(?:home|opt|srv|etc|var|mnt|root|usr\/local|tmp)\/[^\s"'`),;!?]+)/;
const DARWIN_PATH_IN_TEXT_RE = /(?:^|[\s"'`=(])(\/(?:Users|Library|Applications|Volumes)\/[^\s"'`),;!?]+)/;
const WINDOWS_PATH_IN_TEXT_RE = /(?:^|[\s"'`=(])([A-Za-z]:\\[^\s"'`),;!?]+)/;
const POSIX_TOOL_RE = /\b(?:bwrap|bubblewrap|systemd|systemctl|journalctl|\/bin\/(?:ba)?sh|bash\s+-|chmod\s+[+-x0-7]|chown\b|symlink|rsync\b|tar\s+-[a-z]*[cx]|ldd\b|strace\b|lsof\b|ss\s+-[a-z]|ip\s+(?:addr|route|link)|mount\b|umount\b|mkfs\b|cryptsetup\b|landlock|seccomp|apt(?:-get)?\b|dpkg\b|make\b|pytest\b)\b|(?:^|[\s"'`/])[A-Za-z0-9_.-]+\.sh(?=$|[\s"'`),;!?])/i;
const WINDOWS_TOOL_RE = /\b(?:powershell(?:\.exe)?|pwsh(?:\.exe)?|cmd\.exe|schtasks(?:\.exe)?|reg\.exe|wmic\b|sc\.exe|Get-CimInstance|HKLM\\|HKCU\\|%LOCALAPPDATA%|%APPDATA%)\b|(?:^|[\s"'`\\])[A-Za-z0-9_.-]+\.(?:ps1|bat|cmd|exe)(?=$|[\s"'`),;!?])/i;
const REPO_WORK_HINT_RE = /\b(?:git\s+(?:diff|status|commit|push|pull|rebase|checkout|branch|worktree|apply|bundle)|npm\s+(?:test|run|ci|install|build)|node\s+--test|cargo\s+(?:test|build|check)|pytest|go\s+test|make\s+test|edit\s+(?:the\s+)?(?:file|code|repo|patch)|refactor|patch|compile|build\s+and\s+test)\b/i;

export function isLinuxRuntimeReady(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.linuxRuntimeReady === true) return true;
  const rawMode = entry.linuxRuntime
    ?? entry.capabilities?.linuxRuntime
    ?? entry.resources?.capabilities?.linuxRuntime
    ?? '';
  if (LINUX_RUNTIME_MODES.includes(String(rawMode || '').trim().toLowerCase())) return true;
  const plat = normalizePlatform(entry.platform || entry.resources?.platform || entry.resources?.host?.platform, null);
  return plat === 'linux';
}

export function extractCapabilitiesFromEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const src = entry.capabilities && typeof entry.capabilities === 'object'
    ? entry.capabilities
    : (entry.resources?.capabilities && typeof entry.resources.capabilities === 'object' ? entry.resources.capabilities : null);
  const rawLr = src?.linuxRuntime ?? entry.linuxRuntime ?? null;
  const normLr = typeof rawLr === 'string' && ['native', 'wsl2', 'vz', 'none'].includes(rawLr.trim().toLowerCase())
    ? rawLr.trim().toLowerCase()
    : null;
  const linuxRuntimeReady = src?.linuxRuntimeReady === true
    || entry.linuxRuntimeReady === true
    || (normLr !== null && LINUX_RUNTIME_MODES.includes(normLr));
  const mirrorWorktrees = src?.mirrorWorktrees === true || entry.mirrorWorktrees === true;
  const directExec = src?.directExec === true || entry.directExec === true;
  if (!normLr && !linuxRuntimeReady && !mirrorWorktrees && !directExec) return null;
  return {
    ...(normLr ? { linuxRuntime: normLr } : {}),
    linuxRuntimeReady,
    mirrorWorktrees,
    directExec,
  };
}

function normalizePathPrefix(raw) {
  const s = String(raw || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return s || '';
}

function pathMatchesRoot(candidatePath, rootPath) {
  const cp = normalizePathPrefix(candidatePath);
  const rp = normalizePathPrefix(rootPath);
  if (!cp || !rp || rp === '/' || rp === '~') return false;
  const win = /^[A-Za-z]:\//.test(rp) || /^[A-Za-z]:\//.test(cp);
  const cNorm = win ? cp.toLowerCase() : cp;
  const rNorm = win ? rp.toLowerCase() : rp;
  return cNorm === rNorm || cNorm.startsWith(rNorm + '/');
}

/**
 * Classifies a lead or worker task's repo locality and OS runtime requirements.
 * Pure, deterministic, zero I/O.
 */
export function classifyTaskLocality({
  folder = '',
  objective = '',
  mirrorRepo = null,
  requestedPlatform = '',
  localComputerId = 'local',
  localPlatform = process.platform,
  descriptors = [],
} = {}) {
  const cleanFolder = String(folder || '').trim();
  const text = String(objective || '').trim();
  const reqPlat = normalizePlatform(requestedPlatform, null);
  const reasons = [];

  // 1. Detect homeComputerId from explicit folder or path referenced in objective
  let homeComputerId = null;
  const folderPlat = inferPlatformFromFolder(cleanFolder);
  const list = Array.isArray(descriptors) ? descriptors : [];
  if (cleanFolder) {
    // Prefer exact descriptor root match (longest root first)
    let bestLen = -1;
    for (const d of list) {
      if (!d?.folder) continue;
      if (pathMatchesRoot(cleanFolder, d.folder)) {
        const len = normalizePathPrefix(d.folder).length;
        if (len > bestLen) {
          bestLen = len;
          homeComputerId = d.fleetId || d.computerId || null;
        }
      }
    }
    if (!homeComputerId && folderPlat && folderPlat === normalizePlatform(localPlatform, process.platform)) {
      homeComputerId = localComputerId;
    }
  }
  const posixPathMatch = POSIX_PATH_IN_TEXT_RE.exec(text);
  const darwinPathMatch = DARWIN_PATH_IN_TEXT_RE.exec(text);
  const winPathMatch = WINDOWS_PATH_IN_TEXT_RE.exec(text);
  const referencedPath = posixPathMatch?.[1] || darwinPathMatch?.[1] || winPathMatch?.[1] || '';
  if (!homeComputerId && referencedPath) {
    let bestLen = -1;
    for (const d of list) {
      if (!d?.folder) continue;
      if (pathMatchesRoot(referencedPath, d.folder)) {
        const len = normalizePathPrefix(d.folder).length;
        if (len > bestLen) {
          bestLen = len;
          homeComputerId = d.fleetId || d.computerId || null;
        }
      }
    }
    if (!homeComputerId) {
      const refPlat = inferPlatformFromFolder(referencedPath);
      if (refPlat && refPlat === normalizePlatform(localPlatform, process.platform)) {
        homeComputerId = localComputerId;
      }
    }
  }

  // 2. Detect POSIX / Windows requirements
  let posixRequired = false;
  let windowsRequired = false;
  if (reqPlat === 'linux') {
    posixRequired = true;
    reasons.push('requested_platform_linux');
  } else if (reqPlat === 'win32') {
    windowsRequired = true;
    reasons.push('requested_platform_win32');
  }
  if (POSIX_TOOL_RE.test(text)) {
    posixRequired = true;
    reasons.push('posix_tool_in_objective');
  }
  if (posixPathMatch) {
    posixRequired = true;
    reasons.push('posix_path_in_objective');
  }
  if (WINDOWS_TOOL_RE.test(text) || winPathMatch) {
    windowsRequired = true;
    reasons.push(winPathMatch ? 'windows_path_in_objective' : 'windows_tool_in_objective');
  }

  // 3. Detect repoBound (whether moving off homeComputerId without a warm mirror risks boomerang calls)
  const hasSpecificRepoSubfolder = Boolean(
    cleanFolder
    && (
      // Explicit subfolder deeper than a generic root (/home/user/Work/<repo> or C:\Users\u\Work\<repo>)
      /^\/(?:home|Users)\/[^/]+\/[^/]+\/[^/]+/.test(cleanFolder.replace(/\\/g, '/'))
      || /^[A-Za-z]:\/Users\/[^/]+\/[^/]+\/[^/]+/i.test(cleanFolder.replace(/\\/g, '/'))
      || /^\/(?:opt|srv|var)\/[^/]+/.test(cleanFolder.replace(/\\/g, '/'))
    )
  );
  const repoBound = Boolean(
    hasSpecificRepoSubfolder
    || posixPathMatch
    || darwinPathMatch
    || winPathMatch
    || (REPO_WORK_HINT_RE.test(text) && Boolean(homeComputerId))
  );
  if (repoBound) reasons.push('repo_bound');

  const mirrorConfigured = Boolean(
    mirrorRepo && typeof mirrorRepo === 'object'
    && mirrorRepo.enabled === true
    && typeof mirrorRepo.repository === 'string' && mirrorRepo.repository.trim()
    && mirrorRepo.verified?.private === true
  );

  return Object.freeze({
    homeComputerId,
    repoBound,
    posixRequired,
    windowsRequired,
    mirrorConfigured,
    mirrorRepository: mirrorConfigured ? mirrorRepo.repository.trim() : null,
    reasons: Object.freeze(reasons),
  });
}

/**
 * Computes locality + OS-fit penalty for placing a task on a candidate computer.
 * Returns `{ penalty: number, reasons: string[] }`.
 *  - 0 if candidate is homeComputerId, OR (mirrorReady && (!posixRequired || linuxRuntimeReady))
 *  - +35 if task is repoBound and candidate lacks a warm repo mirror
 *  - +60 if task requires POSIX and candidate lacks a Linux runtime (native / wsl2 / vz)
 *  - +60 if task requires Windows and candidate is not win32
 */
export function computeLocalityPenalty(candidate, taskLocality, { localComputerId = 'local' } = {}) {
  if (!candidate || !taskLocality || typeof taskLocality !== 'object') {
    return { penalty: 0, reasons: [] };
  }
  const candIds = new Set([
    candidate.id,
    candidate.computerId,
    candidate.fleetComputerId,
    candidate.fleetId,
    candidate.connectedPairId,
  ].filter(Boolean));
  const isHome = Boolean(
    taskLocality.homeComputerId
    && (candIds.has(taskLocality.homeComputerId)
      || (taskLocality.homeComputerId === localComputerId && candIds.has('local'))
      || (taskLocality.homeComputerId === 'local' && candIds.has(localComputerId)))
  );
  const plat = normalizePlatform(candidate.platform, null);
  const linuxReady = isLinuxRuntimeReady(candidate);
  const mirrorReady = Boolean(candidate.mirrorReady === true || isHome);

  let penalty = 0;
  const reasons = [];

  if (taskLocality.posixRequired && !linuxReady) {
    penalty += LOCALITY_PENALTY_OS_MISMATCH;
    reasons.push('POSIX_RUNTIME_MISSING');
  }
  if (taskLocality.windowsRequired && plat && plat !== 'win32') {
    penalty += LOCALITY_PENALTY_OS_MISMATCH;
    reasons.push('WINDOWS_RUNTIME_MISSING');
  }
  if (taskLocality.repoBound && !isHome && !mirrorReady) {
    penalty += LOCALITY_PENALTY_UNMIRRORED;
    reasons.push('MIRROR_NOT_READY');
  }

  return { penalty, reasons };
}

/**
 * Sliding-window hub-side telemetry tracking remote-to-hub boomerang load
 * (active & recent `workstation-exec`, `workstation_run`, `workstation_task`, and reverse-MCP calls
 * targeting `local` or another peer).
 */
export function createBoomerangPressureTracker({ windowMs = 60_000, maxEvents = 512 } = {}) {
  const boundedWindowMs = Math.max(5_000, Math.min(300_000, Number(windowMs) || 60_000));
  const activeByTarget = new Map(); // targetId -> Map(callId -> { fromComputerId, targetComputerId, kind, startedAtMs })
  const recentEvents = []; // { atMs, fromComputerId, targetComputerId, kind }
  let nextId = 1;

  function prune(nowMs) {
    const cutoff = nowMs - boundedWindowMs;
    while (recentEvents.length > 0 && recentEvents[0].atMs < cutoff) {
      recentEvents.shift();
    }
    if (recentEvents.length > maxEvents) {
      recentEvents.splice(0, recentEvents.length - maxEvents);
    }
  }

  function recordCall({ fromComputerId = 'remote', targetComputerId = 'local', kind = 'exec', nowMs = Date.now() } = {}) {
    const from = String(fromComputerId || '').trim();
    const target = String(targetComputerId || '').trim();
    if (!from || !target || from === target) return;
    prune(nowMs);
    recentEvents.push({ atMs: nowMs, fromComputerId: from, targetComputerId: target, kind: String(kind || 'exec') });
    if (recentEvents.length > maxEvents) recentEvents.shift();
  }

  function beginExec({ fromComputerId = 'remote', targetComputerId = 'local', kind = 'exec', nowMs = Date.now() } = {}) {
    const from = String(fromComputerId || '').trim();
    const target = String(targetComputerId || '').trim();
    if (!from || !target || from === target) return () => {};
    recordCall({ fromComputerId: from, targetComputerId: target, kind, nowMs });
    const id = nextId++;
    if (!activeByTarget.has(target)) activeByTarget.set(target, new Map());
    activeByTarget.get(target).set(id, { fromComputerId: from, targetComputerId: target, kind: String(kind || 'exec'), startedAtMs: nowMs });
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      const bucket = activeByTarget.get(target);
      if (bucket) {
        bucket.delete(id);
        if (bucket.size === 0) activeByTarget.delete(target);
      }
    };
  }

  function snapshot(nowMs = Date.now()) {
    prune(nowMs);
    const byTarget = {};
    const bySourceToLocal = {};
    const ensureTarget = (tid) => {
      if (!byTarget[tid]) {
        byTarget[tid] = {
          activeCalls: 0,
          recentCalls60s: 0,
          activePeers: new Set(),
          recentPeers: new Set(),
        };
      }
      return byTarget[tid];
    };
    for (const [tid, bucket] of activeByTarget.entries()) {
      const rec = ensureTarget(tid);
      rec.activeCalls += bucket.size;
      for (const entry of bucket.values()) {
        rec.activePeers.add(entry.fromComputerId);
      }
    }
    for (const ev of recentEvents) {
      const rec = ensureTarget(ev.targetComputerId);
      rec.recentCalls60s += 1;
      rec.recentPeers.add(ev.fromComputerId);
      if (ev.targetComputerId === 'local') {
        bySourceToLocal[ev.fromComputerId] = (bySourceToLocal[ev.fromComputerId] || 0) + 1;
      }
    }
    const targets = {};
    for (const [tid, rec] of Object.entries(byTarget)) {
      const activePeerCount = rec.activePeers.size;
      const recentPeerCount = rec.recentPeers.size;
      // Count distinct boomeranging peers + sustained call rate back against target's admission/load budget
      const effectivePeerCount = Math.max(activePeerCount, recentPeerCount);
      const effectiveSlotPressure = activePeerCount + Math.min(8, Math.floor(rec.recentCalls60s / 2));
      const cpuPenalty = Math.min(45, effectivePeerCount * 5 + Math.min(20, rec.recentCalls60s * 2));
      targets[tid] = Object.freeze({
        activeCalls: rec.activeCalls,
        recentCalls60s: rec.recentCalls60s,
        activePeerCount,
        recentPeerCount,
        activePeers: Object.freeze([...rec.activePeers]),
        recentPeers: Object.freeze([...rec.recentPeers]),
        effectiveSlotPressure,
        cpuPenalty,
      });
    }
    const localPressure = targets.local || Object.freeze({
      activeCalls: 0,
      recentCalls60s: 0,
      activePeerCount: 0,
      recentPeerCount: 0,
      activePeers: Object.freeze([]),
      recentPeers: Object.freeze([]),
      effectiveSlotPressure: 0,
      cpuPenalty: 0,
    });
    return Object.freeze({
      windowMs: boundedWindowMs,
      measuredAtMs: nowMs,
      local: localPressure,
      targets: Object.freeze(targets),
      bySourceToLocal: Object.freeze(bySourceToLocal),
    });
  }

  return Object.freeze({ beginExec, recordCall, snapshot });
}

export function isMicroVmWorkspace(wsObj) {
  return Boolean(wsObj && typeof wsObj === 'object' && wsObj.isolationMode === 'microvm-luks2');
}

export function isAutoComputerSelection(raw) {
  if (raw === undefined || raw === null) return true;
  const norm = String(raw).trim().toLowerCase();
  return norm === '' || norm === 'auto';
}

function finiteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function positiveInteger(v) {
  if (Number.isInteger(v) && v >= 1) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isInteger(n) && n >= 1) return n;
  }
  return null;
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
  if (s === 'darwin' || s === 'macos' || s === 'mac' || s === 'osx') return 'darwin';
  if (s === 'linux' || s === 'ubuntu' || s === 'debian' || s === 'fedora' || s === 'alpine') return 'linux';
  return fallback;
}

function inferPlatformFromFolder(folder) {
  const s = String(folder || '').trim();
  if (!s) return null;
  if (/^[A-Za-z]:[\\/]/.test(s) || /^\\\\[^\\/\s]+\\[^\\/\s]+/.test(s)) return 'win32';
  if (/^\/(?:Users|Library|Applications|Volumes)(?:\/|$)/.test(s)) return 'darwin';
  if (/^\/(?:home|srv|opt|var|mnt|root)(?:\/|$)/.test(s)) return 'linux';
  return null;
}

export function toFleetResources(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object') return null;
  const cpuCount = positiveInteger(raw.cpuCount)
    ?? positiveInteger(raw.cpu?.logicalProcessors)
    ?? positiveInteger(raw.cores);
  let cpuBusy = finiteNumber(raw.cpuBusyPercent) ? raw.cpuBusyPercent
    : (finiteNumber(raw.cpu?.busyPercent) ? raw.cpu.busyPercent
      : (finiteNumber(raw.cpuPercent) ? raw.cpuPercent : null));
  if (cpuBusy === null && finiteNumber(raw.load1m) && raw.load1m >= 0 && cpuCount !== null && cpuCount >= 1) {
    cpuBusy = Math.min(100, Math.max(0, (raw.load1m / cpuCount) * 100));
  }
  if (cpuBusy !== null) {
    cpuBusy = Math.min(100, Math.max(0, cpuBusy));
  }
  const availMem = finiteNumber(raw.availMemBytes) ? raw.availMemBytes
    : (finiteNumber(raw.memory?.physicalAvailableBytes) ? raw.memory.physicalAvailableBytes
      : (finiteNumber(raw.availableBytes) ? raw.availableBytes
        : (finiteNumber(raw.freeMemBytes) ? raw.freeMemBytes : null)));
  const totalMem = finiteNumber(raw.totalMemBytes) ? raw.totalMemBytes
    : (finiteNumber(raw.memory?.physicalTotalBytes) ? raw.memory.physicalTotalBytes
      : (finiteNumber(raw.totalBytes) ? raw.totalBytes : null));

  let rawMeasured = null;
  if (finiteNumber(raw.measuredAtMs) && raw.measuredAtMs > 0) {
    rawMeasured = raw.measuredAtMs;
  } else if (typeof raw.measuredAt === 'string' && raw.measuredAt.trim()) {
    const parsed = Date.parse(raw.measuredAt);
    if (Number.isFinite(parsed) && parsed > 0) rawMeasured = parsed;
  }
  // Clamp positive remote wall-clock skew (`rawMeasured > nowMs`) to `nowMs` so `ageMs` is never
  // negative (`AGE_UNKNOWN` in fleet-placement.js), and floor `maxAgeMs` to `RESOURCE_MAX_AGE_MS`
  // so short peer-sampler `maxAgeMs` values (e.g. 10s) never expire inside the hub's resource cache window.
  const measuredAtMs = rawMeasured !== null ? Math.min(rawMeasured, nowMs) : nowMs;
  const maxAgeMs = finiteNumber(raw.maxAgeMs) && raw.maxAgeMs > 0
    ? Math.max(raw.maxAgeMs, RESOURCE_MAX_AGE_MS)
    : RESOURCE_MAX_AGE_MS;

  return {
    measuredAtMs,
    maxAgeMs,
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

function isConnectPeerId(id) {
  const s = String(id || '').trim();
  return /^(?:pair|device|dev)-/i.test(s);
}

function extractPairId(obj) {
  if (!obj || typeof obj !== 'object') return null;
  for (const cand of [obj.connectedPairId, obj.pairId, obj.id, obj.computerId]) {
    if (typeof cand === 'string' && cand.trim().startsWith('pair-')) return cand.trim();
  }
  return null;
}

function extractDeviceId(obj) {
  if (!obj || typeof obj !== 'object') return null;
  for (const cand of [obj.computerId, obj.deviceId, obj.id]) {
    if (typeof cand === 'string' && cand.trim() && !cand.trim().startsWith('pair-') && cand.trim() !== 'local') {
      return cand.trim();
    }
  }
  return null;
}

function extractClisFromEntry(entry) {
  if (!entry || typeof entry !== 'object') return [];
  const out = new Set();
  if (Array.isArray(entry.clis)) {
    for (const c of entry.clis) {
      const s = String(c || '').trim().toLowerCase();
      if (s) out.add(s);
    }
  }
  if (entry.cliCapabilities && typeof entry.cliCapabilities === 'object') {
    for (const [k, ok] of Object.entries(entry.cliCapabilities)) {
      if (!ok) continue;
      const s = String(k || '').trim().toLowerCase();
      if (s === 'gemini') out.add('agy');
      else if (s) out.add(s);
    }
  }
  return [...out];
}

function escapeRegex(text) {
  return String(text || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripCrossPlatformWorkspaceRoots(text, roots) {
  let out = String(text || '');
  if (!out || !Array.isArray(roots) || !roots.length) return out;
  const sorted = [...roots].sort((a, b) => b.normalized.length - a.normalized.length);
  for (const entry of sorted) {
    if (entry.isWin) {
      const parts = entry.normalized.split('/').filter(Boolean);
      if (parts.length < 2) continue;
      const pattern = parts.map(escapeRegex).join('[\\\\/]+') + '(?:[\\\\/]+([A-Za-z0-9_.\\\\/-]+))?';
      const re = new RegExp(`(^|[\\s"'\`=(])(?:${pattern})`, 'gi');
      out = out.replace(re, (_m, leadCh, sub) => {
        const cleanSub = sub ? sub.replace(/\\/g, '/').replace(/^\/+/, '') : '';
        return `${leadCh}${cleanSub ? `./${cleanSub}` : '.'}`;
      });
    } else {
      const escaped = escapeRegex(entry.normalized);
      const re = new RegExp(`(^|[\\s"'\`=(])${escaped}(?:\\/([A-Za-z0-9_./-]+))?(?=$|[\\s"'\`),;!?])`, 'g');
      out = out.replace(re, (_m, leadCh, sub) => {
        const cleanSub = sub ? sub.replace(/^\/+/, '') : '';
        return `${leadCh}${cleanSub ? `./${cleanSub}` : '.'}`;
      });
    }
  }
  return out;
}

/**
 * Selects the best authorized computer for a worker using bundled Fleet V6 `choosePlacement`.
 */
export function selectAutoWorkerComputer({
  lead,
  objective = '',
  effort = '',
  automaticComputeManagement = true,
  fleetMode = 'native',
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
  connectWorkerProviders = () => new Set(ALL_CONNECT_DEFAULT_PROVIDERS),
  isConnectProviderHeld = () => false,
  workerPlacementAllowed = () => true,
  memoryFloorBytes = DEFAULT_MEMORY_FLOOR_BYTES,
  nowMs = Date.now(),
  ignoreFleetOff = false,
  workspaceIsolationMode = '',
  microVmWorkspace = false,
  mirrorRepo = null,
  requestedPlatform = '',
  boomerangPressure = null,
} = {}) {
  const isMicroVm = Boolean(
    microVmWorkspace
    || workspaceIsolationMode === 'microvm-luks2'
    || lead?.workspaceIsolationMode === 'microvm-luks2'
  );
  const localFleetId = String(localComputerId || 'local').trim() || 'local';
  const snapshotDevices = Array.isArray(resourcesSnapshot?.devices) ? resourcesSnapshot.devices : [];
  const snapshotResById = resourcesSnapshot?.resourcesById && typeof resourcesSnapshot.resourcesById === 'object'
    ? resourcesSnapshot.resourcesById
    : {};
  const sshIdSet = new Set(
    (Array.isArray(sshComputers) ? sshComputers : [])
      .map((c) => (c && typeof c.id === 'string' ? c.id.trim() : ''))
      .filter(Boolean)
  );
  const resById = new Map();
  for (const dev of snapshotDevices) {
    if (!dev || typeof dev.id !== 'string') continue;
    resById.set(dev.id, dev);
    if (typeof dev.connectedPairId === 'string' && dev.connectedPairId) resById.set(dev.connectedPairId, dev);
    if (typeof dev.pairId === 'string' && dev.pairId) resById.set(dev.pairId, dev);
    if (typeof dev.computerId === 'string' && dev.computerId) resById.set(dev.computerId, dev);
  }

  const evalSingleAdmission = (cid) => {
    if (!cid || typeof checkAdmission !== 'function') return { ok: true };
    try {
      const verdict = checkAdmission(cid);
      if (verdict && verdict.ok === false) return verdict;
    } catch {}
    return { ok: true };
  };
  const evalPeerAdmission = (pairId, fleetId) => {
    const primary = pairId || fleetId;
    const first = evalSingleAdmission(primary);
    if (first.ok === false) return first;
    if (pairId && fleetId && pairId !== fleetId) {
      const second = evalSingleAdmission(fleetId);
      if (second.ok === false) return second;
    }
    return first;
  };

  const localDev = resById.get('local') || resById.get(localFleetId) || null;
  const rawLocalRes = toFleetResources(localDev?.resources || snapshotResById.local || snapshotResById[localFleetId] || null, nowMs);
  const localBoomerangCpu = finiteNumber(boomerangPressure?.local?.cpuPenalty) && boomerangPressure.local.cpuPenalty > 0
    ? Math.min(45, boomerangPressure.local.cpuPenalty)
    : 0;
  const localRes = rawLocalRes && localBoomerangCpu > 0 && finiteNumber(rawLocalRes.cpu?.busyPercent)
    ? {
        ...rawLocalRes,
        cpu: {
          ...rawLocalRes.cpu,
          busyPercent: Math.min(100, Math.round((rawLocalRes.cpu.busyPercent + localBoomerangCpu) * 100) / 100),
        },
      }
    : rawLocalRes;
  const localGranted = Boolean(localAllowWorkers !== false && workerPlacementAllowed(lead, 'local', localFolder || undefined));
  const localAdmission = localGranted ? evalSingleAdmission('local') : { ok: true };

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
    && explicitProvider !== 'ollama'
    && explicitProvider !== 'teci'
  );

  // Build shared probe-object identity links from resourcesById (`pair-...` <-> `device-...` sharing one probe object).
  const resObjToIds = new Map();
  for (const [id, resObj] of Object.entries(snapshotResById)) {
    if (!id || id === 'local' || id === localFleetId || sshIdSet.has(id)) continue;
    if (!resObj || typeof resObj !== 'object') continue;
    if (!resObjToIds.has(resObj)) resObjToIds.set(resObj, []);
    resObjToIds.get(resObj).push(id);
  }
  const linkedSiblingIds = (ids) => {
    const all = new Set(ids.filter(Boolean));
    for (const id of [...all]) {
      const r = snapshotResById[id];
      if (r && resObjToIds.has(r)) {
        for (const sib of resObjToIds.get(r)) all.add(sib);
      }
    }
    return [...all];
  };

  // Merge FRA/Fleet device inventory with live resource probe rows, deduplicated across pair-*, device-*, and dev-* IDs.
  const mergedPeers = new Map();
  const aliasToKey = new Map();
  const registerAliases = (canonicalKey, ids) => {
    aliasToKey.set(canonicalKey, canonicalKey);
    for (const id of ids) {
      if (typeof id === 'string' && id.trim() && id.trim() !== 'local' && id.trim() !== localFleetId) {
        aliasToKey.set(id.trim(), canonicalKey);
      }
    }
  };

  for (const row of Array.isArray(fleetDevices) ? fleetDevices : []) {
    if (!row || row.transport === 'local' || row.computerId === 'local' || row.computerId === localFleetId) continue;
    const pairId = extractPairId(row);
    const deviceId = extractDeviceId(row);
    const allIds = linkedSiblingIds([pairId, deviceId, row.id]);
    const resolvedPair = pairId || allIds.find((x) => x.startsWith('pair-')) || null;
    const resolvedDev = deviceId || allIds.find((x) => !x.startsWith('pair-')) || null;
    const existingKey = allIds.map((id) => aliasToKey.get(id)).find(Boolean);
    const canonicalKey = existingKey || resolvedPair || resolvedDev;
    if (!canonicalKey) continue;
    const prev = mergedPeers.get(canonicalKey);
    const rowClis = extractClisFromEntry(row);
    const merged = prev ? {
      ...prev,
      ...row,
      computerId: resolvedDev || prev.computerId || resolvedPair,
      connectedPairId: resolvedPair || prev.connectedPairId || null,
      label: row.label || prev.label || row.name || canonicalKey,
      platform: row.platform || prev.platform || '',
      folder: row.folder || prev.folder || '',
      clis: rowClis.length ? rowClis : (prev.clis || []),
      allowWorkers: prev.allowWorkers !== false && row.allowWorkers !== false,
      policyAllowWorkers: prev.policyAllowWorkers !== false && row.policyAllowWorkers !== false,
      deviceWorkAllowed: prev.deviceWorkAllowed !== false && row.deviceWorkAllowed !== false,
    } : {
      ...row,
      computerId: resolvedDev || resolvedPair,
      connectedPairId: resolvedPair || null,
      ...(rowClis.length ? { clis: rowClis } : {}),
    };
    mergedPeers.set(canonicalKey, merged);
    registerAliases(canonicalKey, [canonicalKey, ...allIds]);
  }

  for (const dev of snapshotDevices) {
    if (!dev || dev.id === 'local' || dev.id === localFleetId || dev.transport === 'local') continue;
    if (sshIdSet.has(dev.id)) continue;
    const isConnectTransport = typeof dev.transport === 'string' && /connect|fra/i.test(dev.transport);
    if (!isConnectPeerId(dev.id) && !isConnectPeerId(dev.connectedPairId) && !isConnectPeerId(dev.pairId) && !isConnectPeerId(dev.computerId) && !isConnectTransport) {
      continue;
    }
    const pairId = extractPairId(dev);
    const deviceId = extractDeviceId(dev);
    const allIds = linkedSiblingIds([dev.id, pairId, deviceId]);
    const resolvedPair = pairId || allIds.find((x) => x.startsWith('pair-')) || null;
    const resolvedDev = deviceId || allIds.find((x) => !x.startsWith('pair-')) || null;

    let canonicalKey = allIds.map((id) => aliasToKey.get(id)).find(Boolean) || null;
    if (!canonicalKey) {
      const devLabelKey = squashHostKey(dev.name || dev.label || '');
      const devFolderNorm = String(dev.folder || '').trim().replace(/[\\/]+$/, '').toLowerCase();
      if (devLabelKey.length >= 3) {
        const matches = [];
        for (const [k, candidatePeer] of mergedPeers.entries()) {
          if (resolvedPair && candidatePeer.connectedPairId && candidatePeer.connectedPairId !== resolvedPair) continue;
          if (resolvedDev && candidatePeer.computerId && !candidatePeer.computerId.startsWith('pair-') && candidatePeer.computerId !== resolvedDev) continue;
          const candLabelKey = squashHostKey(candidatePeer.label || candidatePeer.name || '');
          const candFolderNorm = String(candidatePeer.folder || '').trim().replace(/[\\/]+$/, '').toLowerCase();
          if (candLabelKey === devLabelKey && (!devFolderNorm || !candFolderNorm || devFolderNorm === candFolderNorm)) {
            matches.push(k);
          }
        }
        if (matches.length === 1) canonicalKey = matches[0];
      }
    }
    canonicalKey = canonicalKey || resolvedPair || resolvedDev || dev.id;
    if (!canonicalKey) continue;

    const prev = mergedPeers.get(canonicalKey);
    const devClis = extractClisFromEntry(dev);
    const hasExplicitPolicyFalse = dev.allowWorkers === false || dev.policyAllowWorkers === false;
    const hasExplicitWorkFalse = dev.workAllowed === false || dev.deviceWorkAllowed === false;
    const hasExplicitWorkTrue = !hasExplicitWorkFalse && (dev.workAllowed === true || dev.deviceWorkAllowed === true);
    if (prev) {
      const prevWasOffline = ['offline', 'disconnected', 'unreachable'].includes(String(prev.status || '').trim().toLowerCase());
      const prevPolicyAllow = typeof prev.policyAllowWorkers === 'boolean'
        ? prev.policyAllowWorkers
        : (prevWasOffline ? true : prev.allowWorkers !== false);
      const nextPolicyAllow = prevPolicyAllow && !hasExplicitPolicyFalse;
      const devIsOnline = !['offline', 'disconnected', 'unreachable', 'paused'].includes(String(dev.status || 'connected').trim().toLowerCase());
      const nextWorkAllow = hasExplicitWorkFalse
        ? false
        : (hasExplicitWorkTrue && devIsOnline
            ? true
            : (prev.deviceWorkAllowed !== false && (typeof prev.policyAllowWorkers === 'boolean' ? true : prev.allowWorkers !== false)));
      mergedPeers.set(canonicalKey, {
        ...prev,
        computerId: (prev.computerId && !prev.computerId.startsWith('pair-'))
          ? prev.computerId
          : (resolvedDev || prev.computerId || resolvedPair),
        connectedPairId: prev.connectedPairId || resolvedPair || null,
        label: prev.label || dev.name || dev.label || dev.id,
        platform: prev.platform || dev.platform || dev.resources?.platform || '',
        folder: prev.folder || dev.folder || '',
        status: dev.status || prev.status,
        clis: devClis.length ? devClis : (prev.clis || []),
        ...(dev.cliCapabilities ? { cliCapabilities: { ...(prev.cliCapabilities || {}), ...dev.cliCapabilities } } : {}),
        ...(dev.capabilities || prev.capabilities ? { capabilities: { ...(prev.capabilities || {}), ...(dev.capabilities || {}) } } : {}),
        ...(typeof dev.mirrorReady === 'boolean' ? { mirrorReady: dev.mirrorReady } : {}),
        ...(dev.reverseMcpCapabilities ? { reverseMcpCapabilities: dev.reverseMcpCapabilities } : {}),
        ...(dev.providerHealth ? { providerHealth: dev.providerHealth } : {}),
        ...(dev.resources ? { resources: dev.resources } : {}),
        policyAllowWorkers: nextPolicyAllow,
        deviceWorkAllowed: nextWorkAllow,
        allowWorkers: nextPolicyAllow && nextWorkAllow,
      });
    } else {
      const policyAllow = !hasExplicitPolicyFalse;
      const workAllow = !hasExplicitWorkFalse;
      mergedPeers.set(canonicalKey, {
        computerId: resolvedDev || resolvedPair || dev.id,
        connectedPairId: resolvedPair || null,
        label: dev.name || dev.label || dev.id,
        platform: dev.platform || dev.resources?.platform || '',
        folder: dev.folder || '',
        allowWorkers: policyAllow && workAllow,
        policyAllowWorkers: policyAllow,
        deviceWorkAllowed: workAllow,
        status: dev.status || 'connected',
        transport: dev.transport || 'ToolsEnabled Connect',
        clis: devClis,
        ...(dev.cliCapabilities ? { cliCapabilities: { ...dev.cliCapabilities } } : {}),
        ...(dev.capabilities ? { capabilities: { ...dev.capabilities } } : {}),
        ...(typeof dev.mirrorReady === 'boolean' ? { mirrorReady: dev.mirrorReady } : {}),
        ...(dev.reverseMcpCapabilities ? { reverseMcpCapabilities: dev.reverseMcpCapabilities } : {}),
        ...(dev.providerHealth ? { providerHealth: dev.providerHealth } : {}),
        ...(dev.resources ? { resources: dev.resources } : {}),
      });
    }
    registerAliases(canonicalKey, [canonicalKey, ...allIds]);
  }

  const computers = [];
  const allowedIds = [];
  const peerByFleetId = new Map();
  const sshByFleetId = new Map();
  const folderByFleetId = new Map();
  const candidates = [];

  const localPlatformNorm = normalizePlatform(localDev?.platform || localDev?.resources?.platform, localPlatform);
  const localLinuxReady = localPlatformNorm === 'linux' || isLinuxRuntimeReady(localDev);
  const localRow = {
    computerId: localFleetId,
    enrolled: true,
    reachable: true,
    qualified: true,
    allowWorkers: localGranted,
    platform: localPlatformNorm,
    linuxRuntimeReady: localLinuxReady,
    ...(localDev?.capabilities ? { capabilities: localDev.capabilities } : {}),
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
    linuxRuntimeReady: localLinuxReady,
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
    if (!fleetId || fleetId === localFleetId || fleetId === 'local') continue;
    const probeDev = (pairId && resById.get(pairId)) || resById.get(fleetId) || null;
    const resFromMap = (pairId && snapshotResById[pairId]) || snapshotResById[fleetId] || null;
    const resClis = extractClisFromEntry(probeDev)
      .concat(extractClisFromEntry(resFromMap))
      .concat(extractClisFromEntry(peer));
    const dedupedClis = [...new Set(resClis)];
    const mergedCaps = {
      ...(extractCapabilitiesFromEntry(peer) || {}),
      ...(extractCapabilitiesFromEntry(resFromMap) || {}),
      ...(extractCapabilitiesFromEntry(probeDev) || {}),
    };
    const hasMergedCaps = Object.keys(mergedCaps).length > 0;
    const mergedPeer = {
      ...peer,
      ...(probeDev?.cliCapabilities ? { cliCapabilities: { ...(peer.cliCapabilities || {}), ...probeDev.cliCapabilities } } : {}),
      ...(dedupedClis.length ? { clis: dedupedClis } : {}),
      ...(hasMergedCaps ? { capabilities: mergedCaps } : {}),
      ...(typeof probeDev?.mirrorReady === 'boolean' ? { mirrorReady: probeDev.mirrorReady }
        : (typeof resFromMap?.mirrorReady === 'boolean' ? { mirrorReady: resFromMap.mirrorReady } : {})),
      ...(probeDev?.reverseMcpCapabilities || resFromMap?.reverseMcpCapabilities
        ? { reverseMcpCapabilities: probeDev?.reverseMcpCapabilities || resFromMap?.reverseMcpCapabilities }
        : {}),
      ...(probeDev?.providerHealth || resFromMap?.providerHealth
        ? { providerHealth: probeDev?.providerHealth || resFromMap?.providerHealth }
        : {}),
      platform: peer.platform || probeDev?.platform || resFromMap?.platform || probeDev?.resources?.platform || '',
      folder: peer.folder || probeDev?.folder || '',
      status: probeDev?.status || peer.status,
    };
    const rawPeerResources = (probeDev?.resources && !probeDev.probeRestricted)
      ? probeDev.resources
      : ((resFromMap && !resFromMap.probeRestricted && !resFromMap.resourceNote)
        ? resFromMap
        : (mergedPeer.resources || null));
    const peerRes = toFleetResources(rawPeerResources, nowMs);
    const peerPlatform = normalizePlatform(mergedPeer.platform, inferPlatformFromFolder(mergedPeer.folder));
    const peerLinuxReady = peerPlatform === 'linux' || isLinuxRuntimeReady(mergedPeer);

    let eligible = true;
    let reason = 'ELIGIBLE';
    let resolvedFolder = mergedPeer.folder || null;
    let admission = { ok: true };

    if (isMicroVm) {
      eligible = false;
      reason = 'MICROVM_LOCAL_ONLY';
    } else if (!connectAllowedByMode) {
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
        resolvedFolder = wsCheck?.folder || null;
        reason = wsCheck?.reason === 'viewer_only'
          ? 'WORKERS_DISABLED'
          : (wsCheck?.reason === 'microvm_containment_required' ? 'MICROVM_LOCAL_ONLY' : 'WORKSPACE_NOT_GRANTED');
      } else {
        resolvedFolder = wsCheck.folder || mergedPeer.folder || null;
        const supportedProviders = connectWorkerProviders(mergedPeer);
        if (hasExplicitProvider && !supportedProviders.has(explicitProvider)) {
          eligible = false;
          reason = 'PROVIDER_UNAVAILABLE';
        } else if (hasExplicitProvider && isConnectProviderHeld(mergedPeer, explicitProvider)) {
          eligible = false;
          reason = 'PROVIDER_ON_HOLD';
        } else {
          admission = evalPeerAdmission(pairId, fleetId);
        }
      }
    }

    const row = {
      computerId: fleetId,
      ...(pairId ? { connectedPairId: pairId } : {}),
      enrolled: true,
      reachable: !['offline', 'paused', 'unavailable', 'disconnected'].includes(String(mergedPeer.status || '').toLowerCase()),
      qualified: true,
      allowWorkers: eligible,
      ...(peerPlatform ? { platform: peerPlatform } : {}),
      ...(peerLinuxReady ? { linuxRuntimeReady: true } : {}),
      ...(hasMergedCaps ? { capabilities: mergedCaps } : {}),
      ...(peerRes ? { resources: peerRes } : {}),
      ...(eligible && admission.ok === false ? { agents: { running: 1, capacity: 1 } } : {}),
    };
    computers.push(row);
    if (eligible) {
      allowedIds.push(fleetId);
      peerByFleetId.set(fleetId, mergedPeer);
      if (pairId) peerByFleetId.set(pairId, mergedPeer);
      folderByFleetId.set(fleetId, resolvedFolder);
      if (pairId) folderByFleetId.set(pairId, resolvedFolder);
      eligiblePeerCount += 1;
    }
    candidates.push({
      computerId: pairId || fleetId,
      fleetComputerId: fleetId,
      ...(pairId && fleetId !== pairId ? { deviceId: fleetId } : {}),
      label: mergedPeer.label || pairId || fleetId,
      platform: peerPlatform,
      transport: 'ToolsEnabled Connect',
      folder: resolvedFolder,
      linuxRuntimeReady: peerLinuxReady,
      ...(hasMergedCaps ? { capabilities: mergedCaps } : {}),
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
    if (!peer || ['offline', 'paused', 'unavailable', 'disconnected'].includes(String(peer.status || '').toLowerCase())) continue;
    const key = squashHostKey(peer.label || peer.name || '');
    if (key) activeConnectNameKeys.add(key);
  }

  for (const sshComp of Array.isArray(sshComputers) ? sshComputers : []) {
    if (!sshComp || sshComp.local || !sshComp.id || sshComp.id === 'local' || !sshComp.sshTarget) continue;
    const sshId = String(sshComp.id).trim();
    if (!sshId || sshId === localFleetId) continue;
    const sshNameKey = squashHostKey(sshComp.name || sshComp.sshTarget || sshId);
    if (sshNameKey && activeConnectNameKeys.has(sshNameKey)) continue;
    const rawSshRes = sshComp.probe?.resources || snapshotResById[sshId] || null;
    const sshProbeAtMs = typeof sshComp.probe?.at === 'string' && Number.isFinite(Date.parse(sshComp.probe.at))
      ? Date.parse(sshComp.probe.at)
      : null;
    const sshResInput = rawSshRes && sshProbeAtMs && !finiteNumber(rawSshRes.measuredAtMs)
      ? { ...rawSshRes, measuredAtMs: sshProbeAtMs }
      : rawSshRes;
    const sshRes = toFleetResources(sshResInput, nowMs);
    const sshPlatform = normalizePlatform(sshComp.platform || sshComp.probe?.platform, 'linux');
    const resolvedFolder = (typeof sshFolderForComputer === 'function' ? sshFolderForComputer(sshComp) : null)
      || sshComp.probe?.home
      || sshComp.home
      || '~';
    const sshVendors = new Set(Array.isArray(sshComp.vendors) ? sshComp.vendors.map((v) => String(v || '').toLowerCase()) : []);
    if (!sshVendors.size && sshComp.probe?.clis && typeof sshComp.probe.clis === 'object') {
      const binMap = { claude: 'claude', codex: 'codex', grok: 'grok', agy: 'antigravity', gemini: 'antigravity', antigravity: 'antigravity' };
      for (const [bin, ok] of Object.entries(sshComp.probe.clis)) {
        const key = String(bin || '').toLowerCase();
        if (ok && binMap[key]) sshVendors.add(binMap[key]);
      }
    }

    let eligible = true;
    let reason = 'ELIGIBLE';
    let admission = { ok: true };
    const reachable = sshComp.probe?.reachable === true || sshComp.reachable === true;

    if (isMicroVm) {
      eligible = false;
      reason = 'MICROVM_LOCAL_ONLY';
    } else if (!connectAllowedByMode) {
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
      admission = evalSingleAdmission(sshId);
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

  if (isMicroVm) {
    return {
      computerId: 'local',
      connectComp: null,
      sshComp: null,
      folder: localFolder || null,
      decision: {
        computerId: localFleetId,
        code: 'MICROVM_CONTAINED_LOCAL_ONLY',
        reason: 'Workspace is in MicroVM (LUKS2) mode; agents are strictly confined to the local MicroVM host.',
        decidedAtMs: nowMs,
      },
      candidates,
    };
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

  const effectivePosixRebaseRoots = [];
  const seenPosixRebaseRoots = new Set();
  const allWorkspaceRoots = [];
  const seenWorkspaceRoots = new Set();
  const addRebaseRoot = (raw) => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim().replace(/\\/g, '/').replace(/\/+$/, '');
    if (!trimmed || trimmed === '/') return;
    const isWin = /^[A-Za-z]:\//.test(trimmed);
    const isPosix = trimmed.startsWith('/');
    if (!isWin && !isPosix) return;
    if (isWin && /^[A-Za-z]:$/.test(trimmed)) return;
    const dedupKey = isWin ? trimmed.toLowerCase() : trimmed;
    if (!seenWorkspaceRoots.has(dedupKey)) {
      seenWorkspaceRoots.add(dedupKey);
      allWorkspaceRoots.push({ raw: raw.trim(), normalized: trimmed, isWin });
    }
    if (isPosix && !seenPosixRebaseRoots.has(trimmed)) {
      seenPosixRebaseRoots.add(trimmed);
      effectivePosixRebaseRoots.push(trimmed);
    }
  };
  for (const r of Array.isArray(workspaceRebaseRoots) ? workspaceRebaseRoots : []) addRebaseRoot(r);
  addRebaseRoot(localFolder);
  addRebaseRoot(lead?.workspace);
  for (const f of folderByFleetId.values()) addRebaseRoot(f);

  const uniqueConnectFleetIds = [...new Set(
    [...peerByFleetId.values()].map((p) => String(p.computerId || p.connectedPairId || '').trim()).filter(Boolean)
  )];
  const hostDescriptors = [
    {
      kind: 'local',
      computerId: 'local',
      fleetId: localFleetId,
      folder: localFolder || lead?.workspace || null,
      platform: normalizePlatform(localPlatform, process.platform),
      linuxRuntimeReady: localLinuxReady,
      mirrorReady: true,
      aliases: [localDev?.name, localComputerId, 'local'].filter((v) => v && v !== 'local'),
    },
    ...uniqueConnectFleetIds.map((fid) => {
      const peer = peerByFleetId.get(fid);
      const pPlat = normalizePlatform(peer.platform || resById.get(peer.connectedPairId || peer.computerId)?.platform, inferPlatformFromFolder(peer.folder));
      return {
        kind: 'connect',
        computerId: peer.connectedPairId || peer.computerId,
        fleetId: fid,
        peer,
        folder: folderByFleetId.get(fid) || peer.folder || null,
        platform: pPlat,
        linuxRuntimeReady: pPlat === 'linux' || isLinuxRuntimeReady(peer),
        capabilities: extractCapabilitiesFromEntry(peer),
        mirrorReady: typeof peer.mirrorReady === 'boolean' ? peer.mirrorReady : undefined,
        aliases: [peer.label, peer.name, peer.computerId, peer.connectedPairId].filter(Boolean),
      };
    }),
    ...[...sshByFleetId.entries()].map(([fid, sshComp]) => ({
      kind: 'ssh',
      computerId: sshComp.id,
      fleetId: fid,
      sshComp,
      folder: folderByFleetId.get(fid) || null,
      platform: normalizePlatform(sshComp.platform || sshComp.probe?.platform, 'linux'),
      linuxRuntimeReady: normalizePlatform(sshComp.platform || sshComp.probe?.platform, 'linux') === 'linux' || isLinuxRuntimeReady(sshComp),
      capabilities: extractCapabilitiesFromEntry(sshComp),
      mirrorReady: typeof sshComp.mirrorReady === 'boolean' ? sshComp.mirrorReady : undefined,
      aliases: [sshComp.name, sshComp.id, sshComp.host, sshComp.sshTarget].filter(Boolean),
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

  const normEffort = String(effort || '').trim().toLowerCase();
  const widthMode = fleetWidthMode(fleetMode);
  const rebasedObjective = explicitHostBound
    ? String(objective || '').trim()
    : stripCrossPlatformWorkspaceRoots(String(objective || '').trim(), allWorkspaceRoots);
  const contractStub = {
    objective: rebasedObjective,
    ...(normEffort ? { productEffort: normEffort } : {}),
    ...(widthMode ? { widthMode } : {}),
    constraints: {
      allowedComputerIds: allowedIds,
    },
  };
  const posixWorkspaceRoot = [localFolder, lead?.workspace]
    .find((p) => typeof p === 'string' && p.trim().startsWith('/')) || null;

  const rawDemand = demandOf(contractStub, {
    memoryFloorBytes,
    workspaceRoot: posixWorkspaceRoot,
    ...(effectivePosixRebaseRoots.length > 0 ? { rebaseRoots: effectivePosixRebaseRoots } : {}),
  });
  const demand = (rawDemand?.proseOnlyPlatform === true && rawDemand?.noCrossOsCapacitySpill === true && rawDemand?.systemBoundProse !== true && !explicitHostBound && peerByFleetId.size > 0)
    ? { ...rawDemand, noCrossOsCapacitySpill: false }
    : (explicitHostBound ? { ...rawDemand, noCrossOsCapacitySpill: true, systemBoundProse: true } : rawDemand);
  const taskLocality = classifyTaskLocality({
    folder: requestedFolder || '',
    objective: rebasedObjective,
    mirrorRepo,
    requestedPlatform,
    localComputerId: localFleetId,
    localPlatform: localPlatformNorm,
    descriptors: hostDescriptors,
  });

  const localityPenalties = {};
  for (const desc of hostDescriptors) {
    const mirrorReady = typeof desc.mirrorReady === 'boolean'
      ? desc.mirrorReady
      : (desc.kind === 'local'
        ? true
        : Boolean(taskLocality.mirrorConfigured && desc.capabilities?.mirrorWorktrees === true));
    const { penalty, reasons } = computeLocalityPenalty(
      { ...desc, mirrorReady },
      taskLocality,
      { localComputerId: localFleetId },
    );
    if (penalty > 0) localityPenalties[desc.fleetId] = penalty;
    const cand = candidates.find((c) => c.fleetComputerId === desc.fleetId);
    if (cand) {
      cand.mirrorReady = mirrorReady;
      if (penalty > 0) {
        cand.localityPenalty = penalty;
        cand.localityReasons = reasons;
      }
    }
  }

  const decision = choosePlacement({
    computers,
    localComputerId: localFleetId,
    demand,
    nowMs,
    allowedComputerIds: allowedIds,
    localityPenalties,
  });

  if (decision.computerId && decision.computerId !== localFleetId) {
    const chosenPeer = peerByFleetId.get(decision.computerId) || null;
    if (chosenPeer) {
      const displayId = chosenPeer.connectedPairId || chosenPeer.computerId;
      const chosenDesc = hostDescriptors.find((d) => d.fleetId === decision.computerId);
      const chosenMirrorReady = typeof chosenDesc?.mirrorReady === 'boolean'
        ? chosenDesc.mirrorReady
        : Boolean(taskLocality.mirrorConfigured && chosenDesc?.capabilities?.mirrorWorktrees === true);
      const useLinuxVm = Boolean(
        chosenDesc
        && chosenDesc.platform !== 'linux'
        && chosenDesc.linuxRuntimeReady
        && (taskLocality.posixRequired || (taskLocality.repoBound && chosenMirrorReady))
      );
      return {
        computerId: displayId,
        connectComp: chosenPeer,
        sshComp: null,
        folder: folderByFleetId.get(decision.computerId) || chosenPeer.folder || null,
        executionEnv: useLinuxVm ? 'linux-vm' : 'native',
        mirrorReady: chosenMirrorReady,
        taskLocality,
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
        executionEnv: 'native',
        mirrorReady: Boolean(taskLocality.mirrorConfigured),
        taskLocality,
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
    executionEnv: 'native',
    mirrorReady: true,
    taskLocality,
    decision,
    candidates,
  };
}

/**
 * Selects the best workspace computer for a new direct lead, honoring Launch Capacity
 * limits (`maxCpuPercent`, `maxLoadPerCore`, `maxConcurrentClis`, memory) even when Fleet is Off,
 * incorporating repo/OS locality, mirror warmth, Linux Runtime VM readiness, and boomerang
 * remote-to-hub backpressure, while strictly confining `microvm-luks2` workspaces to `local` (`teharness:D405`).
 */
export function selectAutoLeadComputer({
  candidates = [],
  primaryComputerId = null,
  mode = 'spill-when-limited',
  workspaceIsolationMode = '',
  microVmWorkspace = false,
  taskLocality = null,
  folder = '',
  objective = '',
  mirrorRepo = null,
  requestedPlatform = '',
  boomerangPressure = null,
  localComputerId = 'local',
  localPlatform = process.platform,
} = {}) {
  const isMicroVm = Boolean(microVmWorkspace || workspaceIsolationMode === 'microvm-luks2');
  const sourceCandidates = isMicroVm
    ? (Array.isArray(candidates) ? candidates : []).filter((c) => c && c.id === 'local')
    : (Array.isArray(candidates) ? candidates : []);
  const valid = sourceCandidates.filter((c) =>
    c && typeof c.id === 'string' && c.id && c.allowed !== false && c.reachable !== false && c.supportsProvider !== false
  );
  if (!valid.length) {
    return {
      computerId: null,
      spilled: false,
      reason: isMicroVm ? 'MICROVM_LOCAL_ONLY_UNAVAILABLE' : 'NO_VALID_COMPUTER',
      candidate: null,
    };
  }
  if (isMicroVm) {
    return {
      computerId: 'local',
      spilled: false,
      reason: 'MICROVM_CONTAINED_LOCAL_ONLY',
      candidate: valid[0],
    };
  }

  const effectiveLocality = taskLocality && typeof taskLocality === 'object'
    ? taskLocality
    : ((folder || objective || requestedPlatform)
      ? classifyTaskLocality({
          folder,
          objective,
          mirrorRepo,
          requestedPlatform,
          localComputerId,
          localPlatform,
          descriptors: valid.map((c) => ({
            computerId: c.id,
            fleetId: c.id,
            folder: c.folder || '',
            platform: c.platform || '',
          })),
        })
      : null);

  const localBoomerangSlots = Number(boomerangPressure?.local?.effectiveSlotPressure) || 0;
  const localBoomerangCpu = finiteNumber(boomerangPressure?.local?.cpuPenalty) && boomerangPressure.local.cpuPenalty > 0
    ? Math.min(45, boomerangPressure.local.cpuPenalty)
    : 0;

  const penaltyOf = (c) => {
    if (!effectiveLocality) return 0;
    const isLocal = c.id === 'local' || c.id === localComputerId;
    const mirrorReady = typeof c.mirrorReady === 'boolean'
      ? c.mirrorReady
      : (isLocal ? true : Boolean(effectiveLocality.mirrorConfigured && (c.mirrorWorktrees === true || c.capabilities?.mirrorWorktrees === true)));
    return computeLocalityPenalty({ ...c, mirrorReady }, effectiveLocality, { localComputerId }).penalty;
  };

  const primary = primaryComputerId ? valid.find((c) => c.id === primaryComputerId) || null : null;
  if (mode !== 'auto' && primary && primary.admission?.ok !== false && penaltyOf(primary) === 0) {
    return {
      computerId: primary.id,
      spilled: false,
      reason: 'PRIMARY_ADMITTED',
      candidate: primary,
      executionEnv: 'native',
      ...(effectiveLocality ? { taskLocality: effectiveLocality } : {}),
    };
  }

  const admitted = valid.filter((c) => c.admission?.ok !== false);
  const pool = admitted.length ? admitted : valid;
  const effectiveCpuOf = (c) => {
    if (!finiteNumber(c.cpuPercent)) return null;
    const extra = (c.id === 'local' || c.id === localComputerId) ? localBoomerangCpu : 0;
    return Math.min(100, Math.max(0, c.cpuPercent + extra));
  };
  const effectiveSlotsOf = (c) => {
    const base = Math.max(Number(c.activeSlots) || 0, Number(c.workingLeads) || 0);
    const boomerang = (c.id === 'local' || c.id === localComputerId) ? localBoomerangSlots : 0;
    return base + boomerang;
  };
  const idleCoresOf = (c) => {
    const cpu = effectiveCpuOf(c);
    if (cpu === null || !Number.isInteger(c.cores) || c.cores <= 0) return -1;
    const rawIdle = (c.cores * (100 - cpu)) / 100;
    const pen = penaltyOf(c);
    return Math.round((rawIdle - (pen / 100) * c.cores) * 100) / 100;
  };
  const loadScoreOf = (c) => {
    const cpu = effectiveCpuOf(c);
    if (cpu === null) return null;
    return cpu + effectiveSlotsOf(c) * 6 + penaltyOf(c);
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
    const slotsDiff = effectiveSlotsOf(a) - effectiveSlotsOf(b);
    if (slotsDiff !== 0) return slotsDiff;
    const penDiff = penaltyOf(a) - penaltyOf(b);
    if (penDiff !== 0) return penDiff;
    const aPrim = a.id === primaryComputerId ? 0 : 1;
    const bPrim = b.id === primaryComputerId ? 0 : 1;
    return aPrim - bPrim;
  });

  const winner = ranked[0];
  const winnerPenalty = penaltyOf(winner);
  const spilled = Boolean(primaryComputerId && winner.id !== primaryComputerId);
  const winnerPlatform = normalizePlatform(winner.platform, inferPlatformFromFolder(winner.folder));
  const winnerMirrorReady = typeof winner.mirrorReady === 'boolean'
    ? winner.mirrorReady
    : Boolean(effectiveLocality?.mirrorConfigured && (winner.mirrorWorktrees === true || winner.capabilities?.mirrorWorktrees === true));
  const useLinuxVm = Boolean(
    effectiveLocality
    && winnerPlatform
    && winnerPlatform !== 'linux'
    && isLinuxRuntimeReady(winner)
    && (effectiveLocality.posixRequired || (effectiveLocality.repoBound && winnerMirrorReady))
  );
  const reason = mode === 'auto'
    ? (admitted.length ? 'AUTO_LEAST_BUSY' : 'AUTO_ALL_LIMITED_LEAST_BUSY')
    : (spilled ? `SPILLED_FROM_PRIMARY:${primary?.admission?.code || 'unavailable'}` : 'PRIMARY_ALL_LIMITED');
  return {
    computerId: winner.id,
    spilled,
    reason,
    candidate: winner,
    localityPenalty: winnerPenalty,
    executionEnv: useLinuxVm ? 'linux-vm' : 'native',
    ...(effectiveLocality ? { taskLocality: effectiveLocality } : {}),
  };
}

// B4 (2026-12-09): classify why a lead cannot be placed on its home computer. An enrolled but
// offline Connect work computer is a reachability problem, never a folder-selection problem:
// telling the owner to "choose an attached workspace folder" sends them hunting for something
// they already chose correctly (the 2026-12-09 Windows helper crash incident). `lookup` resolves a computer
// id to its saved Connect record (or null); it is injectable so this stays unit-testable.
export function classifyLeadComputerRefusal({ computerId, lookup }, localComputerId) {
  const id = typeof computerId === 'string' ? computerId.trim() : '';
  if (id && id !== localComputerId && typeof lookup === 'function') {
    let cc = null;
    try { cc = lookup(id); } catch { cc = null; }
    if (cc && cc.status === 'offline' && cc.allowWorkers !== false && cc.deviceWorkAllowed !== false) {
      return { error: 'lead_computer_offline',
        message: `${cc.label || id} is offline - wake it or pick another computer in this workspace.` };
    }
  }
  return { error: 'lead_computer_not_allowed', message: 'Choose an attached workspace folder on a computer with worker permission.' };
}
