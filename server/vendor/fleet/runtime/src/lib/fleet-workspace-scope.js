'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const fs = require('node:fs');
const path = require('node:path');

const workspaceScopeStore = new AsyncLocalStorage();

function withWorkspaceScope(scope, fn) {
  if (!scope) return fn();
  return workspaceScopeStore.run(scope, fn);
}

function currentWorkspaceScope() {
  return workspaceScopeStore.getStore() || null;
}

// Run fn in exactly a retained scope: a recorded scope is re-entered, and a recorded "no scope" runs outside
// any caller's scope. Work a lead started (graph parts submitted later by the scheduler, or routed contract
// mutations) is then placed, and gets Knowledge, as that lead's workspace, never as whichever caller invokes it.
function withRetainedWorkspaceScope(scope, fn) {
  return scope ? workspaceScopeStore.run(scope, fn) : workspaceScopeStore.exit(fn);
}

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function isWindowsStylePath(p) {
  return typeof p === 'string' && (/^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\'));
}

function pathOpsFor(basePath) {
  return isWindowsStylePath(basePath) ? path.win32 : (process.platform === 'win32' && !String(basePath || '').startsWith('/') ? path.win32 : path.posix);
}

function normalizeFencePath(raw) {
  if (raw == null || raw === '') return null;
  if (typeof raw !== 'string' || raw.includes('\0') || raw.length > 1024) {
    fail('FLEET_WORKSPACE_FENCE_REFUSED', 'Workspace fencedFolder must be a valid absolute path.');
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ops = pathOpsFor(trimmed);
  if (!ops.isAbsolute(trimmed)) {
    fail('FLEET_WORKSPACE_FENCE_REFUSED', 'Workspace fencedFolder must be an absolute path.');
  }
  const normalized = ops.resolve(trimmed);
  if (normalized === '/' || /^[A-Za-z]:\\?$/.test(normalized)) {
    fail('FLEET_WORKSPACE_FENCE_REFUSED', 'Workspace fencedFolder cannot be the filesystem root.');
  }
  return normalized;
}

/**
 * Resolves `targetPath` relative to `fencedFolder` (when relative) and proves it stays
 * strictly at or inside `fencedFolder` both lexically and through existing symlinks.
 */
function assertPathInsideFence(targetPath, fencedFolder, { allowFenceRoot = true } = {}) {
  const fence = normalizeFencePath(fencedFolder);
  if (!fence) return targetPath;
  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) {
    fail('FLEET_WORKSPACE_FENCE_REFUSED', 'Target path must be a non-empty path inside the workspace folder.');
  }
  const ops = pathOpsFor(fence);
  const raw = targetPath.trim();
  if (ops === path.posix && isWindowsStylePath(raw)) {
    fail('FLEET_WORKSPACE_FENCE_REFUSED', `Path ${raw} is outside workspace folder ${fence}.`);
  }
  const resolved = ops.isAbsolute(raw) ? ops.resolve(raw) : ops.resolve(fence, raw);
  const cmpFence = ops === path.win32 ? fence.toLowerCase() : fence;
  const cmpResolved = ops === path.win32 ? resolved.toLowerCase() : resolved;
  const sep = ops.sep;
  const insideLexical = cmpResolved === cmpFence
    ? allowFenceRoot
    : cmpResolved.startsWith(cmpFence.endsWith(sep) ? cmpFence : cmpFence + sep);
  if (!insideLexical) {
    fail('FLEET_WORKSPACE_FENCE_REFUSED', `Path ${raw} is outside workspace folder ${fence}.`);
  }

  // Reject NTFS ADS (:), reserved device names, trailing dot/space on Windows, and private credential paths.
  const relTail = resolved.slice(fence.length).split(/[\\/]+/).filter(Boolean);
  for (const seg of relTail) {
    if (/^(?:\.ssh|\.gnupg|\.aws|identity\.json|device\.json)$/i.test(seg)) {
      fail('FLEET_WORKSPACE_FENCE_REFUSED', `Private path segment ${seg} is not permitted inside workspace folder.`);
    }
    if (ops === path.win32 || process.platform === 'win32') {
      if (seg.includes(':') || /[ .]$/.test(seg) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(seg)) {
        fail('FLEET_WORKSPACE_FENCE_REFUSED', `Invalid Windows path segment ${seg}.`);
      }
    }
  }

  // Realpath check on the local OS when the fence path matches the local OS path family.
  const localMatchesFence = (process.platform === 'win32') === (ops === path.win32);
  const realpathFn = fs.realpathSync.native || fs.realpathSync;
  if (localMatchesFence && fs.existsSync(fence)) {
    let realFence;
    try { realFence = realpathFn(fence); } catch { realFence = fence; }
    let probe = resolved;
    const suffixParts = [];
    while (probe && !fs.existsSync(probe)) {
      const parent = ops.dirname(probe);
      if (parent === probe) break;
      suffixParts.unshift(ops.basename(probe));
      probe = parent;
    }
    if (probe && fs.existsSync(probe)) {
      let realProbe;
      try { realProbe = realpathFn(probe); } catch { realProbe = probe; }
      const realTarget = suffixParts.length ? ops.join(realProbe, ...suffixParts) : realProbe;
      const cmpRealFence = ops === path.win32 ? realFence.toLowerCase() : realFence;
      const cmpRealTarget = ops === path.win32 ? realTarget.toLowerCase() : realTarget;
      const insideReal = cmpRealTarget === cmpRealFence
        ? allowFenceRoot
        : cmpRealTarget.startsWith(cmpRealFence.endsWith(sep) ? cmpRealFence : cmpRealFence + sep);
      if (!insideReal) {
        fail('FLEET_WORKSPACE_FENCE_REFUSED', `Path ${raw} resolves via symlink outside workspace folder ${fence}.`);
      }
    }
  }
  return resolved;
}

const PLACEHOLDER_LOCAL_IDS = new Set(['local', 'tesi-guest']);

function normalizeWorkspaceScope(input) {
  if (input == null || input === '') return null;
  let parsed = input;
  if (typeof input === 'string') {
    if (input.length > 6144) fail('FLEET_WORKSPACE_FENCE_REFUSED', 'Workspace scope payload exceeds maximum size.');
    try { parsed = JSON.parse(input); }
    catch { fail('FLEET_WORKSPACE_FENCE_REFUSED', 'Workspace scope JSON is malformed.'); }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const spaceId = typeof parsed.spaceId === 'string' && parsed.spaceId.trim() ? parsed.spaceId.trim().slice(0, 128) : null;
  const fencedFolder = normalizeFencePath(parsed.fencedFolder);
  const includeTesiComputer = parsed.includeTesiComputer !== false;
  let allowedComputerIds = null;
  if (Array.isArray(parsed.allowedComputerIds)) {
    allowedComputerIds = Object.freeze([...new Set(
      parsed.allowedComputerIds
        .filter(id => typeof id === 'string' && id.trim().length > 0 && id.trim().length <= 128)
        .map(id => id.trim())
    )]);
  }
  let pairIds = null;
  if (Array.isArray(parsed.pairIds) && parsed.pairIds.length > 0) {
    pairIds = Object.freeze([...new Set(
      parsed.pairIds
        .filter(id => typeof id === 'string' && id.trim().length > 0 && id.trim().length <= 128)
        .map(id => id.trim())
    )]);
  }
  const localComputerId = typeof parsed.localComputerId === 'string' && parsed.localComputerId.trim()
    ? parsed.localComputerId.trim().slice(0, 128) : null;
  const hubLocalComputerId = typeof parsed.hubLocalComputerId === 'string' && parsed.hubLocalComputerId.trim()
    ? parsed.hubLocalComputerId.trim().slice(0, 128) : null;
  const hasRouter = parsed.hasRouter === true;
  const ownerKnowledgeAllowed = parsed.ownerKnowledgeAllowed === undefined || parsed.ownerKnowledgeAllowed === null
    ? null
    : Boolean(parsed.ownerKnowledgeAllowed);
  if (!spaceId && !fencedFolder && includeTesiComputer && allowedComputerIds === null && pairIds === null && ownerKnowledgeAllowed === null) return null;
  return Object.freeze({
    spaceId,
    fencedFolder,
    includeTesiComputer,
    allowedComputerIds,
    ...(pairIds ? { pairIds } : {}),
    localComputerId,
    hubLocalComputerId,
    hasRouter,
    ...(ownerKnowledgeAllowed !== null ? { ownerKnowledgeAllowed } : {}),
  });
}

function readWorkspaceScopeFromEnv(env = process.env) {
  const raw = env?.TESI_WORKSPACE_SCOPE_JSON;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  return normalizeWorkspaceScope(raw);
}

function localIsAllowedInScope(scope) {
  if (!scope || scope.includeTesiComputer === false) return false;
  if (!Array.isArray(scope.allowedComputerIds)) return true;
  if (scope.localComputerId && scope.allowedComputerIds.includes(scope.localComputerId)) return true;
  if (scope.hubLocalComputerId && scope.allowedComputerIds.includes(scope.hubLocalComputerId)) return true;
  if (scope.allowedComputerIds.some(id => PLACEHOLDER_LOCAL_IDS.has(id))) return true;
  return !scope.localComputerId && !scope.hubLocalComputerId && scope.allowedComputerIds.length > 0;
}

function readDynamicRegistryComputers() {
  const cfg = typeof process.env.TOOLSENABLED_COMPUTERS_CONFIG === 'string' ? process.env.TOOLSENABLED_COMPUTERS_CONFIG.trim() : '';
  if (!cfg || !fs.existsSync(cfg)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(cfg, 'utf8'));
    return Array.isArray(parsed?.computers) ? parsed.computers : null;
  } catch {
    return null;
  }
}

function effectiveHasRouter(scope) {
  if (scope?.hasRouter === true) return true;
  const dynamicRows = readDynamicRegistryComputers();
  return Array.isArray(dynamicRows) && dynamicRows.some(r => r && !r.local && r.enrolled !== false && r.allowWorkers !== false);
}

function effectiveAllowedComputerIds(scope, localAllowed) {
  const dynamicRows = readDynamicRegistryComputers();
  const disabledIds = new Set();
  if (Array.isArray(dynamicRows)) {
    for (const row of dynamicRows) {
      if (row && row.allowWorkers === false) {
        if (typeof row.computerId === 'string') disabledIds.add(row.computerId);
        if (typeof row.connectedPairId === 'string') disabledIds.add(row.connectedPairId);
      }
    }
  }
  const out = (scope.allowedComputerIds || []).filter(id => !disabledIds.has(id));
  const pairTokens = new Set([
    ...(Array.isArray(scope.pairIds) ? scope.pairIds : []),
    ...out.filter(id => typeof id === 'string' && id.startsWith('pair-')),
  ].filter(id => !disabledIds.has(id)));
  if (pairTokens.size > 0) {
    for (const pid of pairTokens) {
      if (!out.includes(pid)) out.push(pid);
    }
    if (Array.isArray(dynamicRows)) {
      for (const row of dynamicRows) {
        if (row && row.allowWorkers !== false && typeof row.connectedPairId === 'string' && pairTokens.has(row.connectedPairId)
            && typeof row.computerId === 'string' && row.computerId && !out.includes(row.computerId)) {
          out.push(row.computerId);
        }
      }
    }
  }
  if (localAllowed) {
    for (const alias of [scope.localComputerId, scope.hubLocalComputerId, 'local']) {
      if (typeof alias === 'string' && alias && !out.includes(alias)) out.push(alias);
    }
  }
  return out;
}

function scopeContractObject(contract, scope) {
  if (!contract || typeof contract !== 'object' || Array.isArray(contract)) return contract;
  const next = structuredClone(contract);
  const hasRouter = effectiveHasRouter(scope);
  if (Array.isArray(scope.allowedComputerIds)) {
    const localAllowed = localIsAllowedInScope(scope);
    const effectiveAllowed = effectiveAllowedComputerIds(scope, localAllowed);
    if (typeof next.computerId === 'string' && next.computerId && !effectiveAllowed.includes(next.computerId)) {
      fail('FLEET_V5_COMPUTER_OUTSIDE_WORKSPACE', `Computer ${next.computerId} is not attached to this workspace.`);
    }
    if (!hasRouter && !localAllowed) {
      fail('FLEET_V5_WORKSPACE_COMPUTERS_UNAVAILABLE', 'No computer attached to this workspace is currently available.');
    }
    if (hasRouter || !localAllowed) {
      const existingConstraints = next.constraints && typeof next.constraints === 'object' && !Array.isArray(next.constraints)
        ? next.constraints : {};
      next.constraints = { ...existingConstraints, allowedComputerIds: effectiveAllowed };
    }
  } else if (scope.includeTesiComputer === false && !hasRouter) {
    fail('FLEET_V5_WORKSPACE_COMPUTERS_UNAVAILABLE', 'No computer attached to this workspace is currently available.');
  }

  if (scope.fencedFolder) {
    if (next.scope === undefined || typeof next.scope === 'string') {
      const promptText = typeof next.scope === 'string' && next.scope.trim() ? next.scope.trim() : 'Workspace folder';
      next.scope = { mode: 'folder', access: 'read-write', folder: scope.fencedFolder, prompt: promptText };
    } else if (next.scope && typeof next.scope === 'object' && !Array.isArray(next.scope)) {
      const folderVal = typeof next.scope.folder === 'string' && next.scope.folder.trim()
        ? assertPathInsideFence(next.scope.folder, scope.fencedFolder)
        : scope.fencedFolder;
      next.scope = { ...next.scope, mode: next.scope.mode || 'folder', folder: folderVal };
    }
    for (const listKey of ['inputs', 'outputs']) {
      if (Array.isArray(next[listKey])) {
        for (const item of next[listKey]) {
          const p = typeof item === 'string' ? item : item?.path;
          if (typeof p === 'string' && p.trim()) assertPathInsideFence(p, scope.fencedFolder);
        }
      }
    }
    if (Array.isArray(next.checks)) {
      for (const check of next.checks) {
        if (check && typeof check === 'object' && typeof check.cwd === 'string' && check.cwd.trim()) {
          check.cwd = assertPathInsideFence(check.cwd, scope.fencedFolder);
        }
      }
    }
  }
  return next;
}

const FILE_PATH_TOOLS = new Set([
  'host.read_file', 'host.list_dir', 'host.write_file', 'host.patch_file',
  'repo.read_file', 'repo.list_dir', 'repo.write_file', 'repo.patch_file',
]);

function enforceToolWorkspaceScope(canonicalName, args, rawScope) {
  const scope = rawScope && typeof rawScope === 'object' ? rawScope : normalizeWorkspaceScope(rawScope);
  if (!scope) return { args };
  const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? { ...args } : args;

  if (scope.fencedFolder && FILE_PATH_TOOLS.has(canonicalName) && safeArgs && typeof safeArgs === 'object') {
    for (const field of ['path', 'file', 'dir', 'folder', 'cwd']) {
      if (typeof safeArgs[field] === 'string') {
        safeArgs[field] = assertPathInsideFence(safeArgs[field] || '.', scope.fencedFolder);
      }
    }
    if (safeArgs.path === undefined && canonicalName === 'host.list_dir') {
      safeArgs.path = scope.fencedFolder;
    }
    return { args: safeArgs };
  }

  if ((canonicalName === 'fleet.contract.submit' || canonicalName === 'fleet.contract.review') && safeArgs && typeof safeArgs === 'object') {
    const checkComputerScope = canonicalName === 'fleet.contract.submit' ? scope : { ...scope, allowedComputerIds: null, includeTesiComputer: true };
    return {
      args: {
        ...safeArgs,
        ...(safeArgs.contract ? { contract: scopeContractObject(safeArgs.contract, checkComputerScope) } : {}),
      },
    };
  }

  if (canonicalName === 'fleet.graph.submit' && safeArgs && typeof safeArgs === 'object') {
    if (safeArgs.graph && typeof safeArgs.graph === 'object' && Array.isArray(safeArgs.graph.nodes)) {
      return {
        args: {
          ...safeArgs,
          graph: {
            ...safeArgs.graph,
            nodes: safeArgs.graph.nodes.map(node => (node && typeof node === 'object' && node.contract
              ? { ...node, contract: scopeContractObject(node.contract, scope) }
              : node)),
          },
        },
      };
    }
  }

  if (canonicalName === 'fleet.contract.options' && safeArgs && typeof safeArgs === 'object') {
    const hasRouter = effectiveHasRouter(scope);
    if (Array.isArray(scope.allowedComputerIds)) {
      const reqObj = safeArgs.request && typeof safeArgs.request === 'object' && !Array.isArray(safeArgs.request)
        ? { ...safeArgs.request } : {};
      const localAllowed = localIsAllowedInScope(scope);
      const effectiveAllowed = effectiveAllowedComputerIds(scope, localAllowed);
      if (typeof reqObj.computerId === 'string' && reqObj.computerId && !effectiveAllowed.includes(reqObj.computerId)) {
        fail('FLEET_V5_COMPUTER_OUTSIDE_WORKSPACE', `Computer ${reqObj.computerId} is not attached to this workspace.`);
      }
      if (!hasRouter && !localAllowed) {
        return { args: safeArgs, earlyResult: { configurations: [], computers: [] } };
      }
      if (!hasRouter && localAllowed) {
        return { args: { ...safeArgs, request: reqObj } };
      }
      const existingConstraints = reqObj.constraints && typeof reqObj.constraints === 'object' && !Array.isArray(reqObj.constraints)
        ? reqObj.constraints : {};
      reqObj.constraints = { ...existingConstraints, allowedComputerIds: effectiveAllowed };
      return { args: { ...safeArgs, request: reqObj } };
    }
    if (scope.includeTesiComputer === false && !hasRouter) {
      return { args: safeArgs, earlyResult: { configurations: [], computers: [] } };
    }
  }

  return { args: safeArgs };
}

module.exports = Object.freeze({
  normalizeFencePath,
  assertPathInsideFence,
  normalizeWorkspaceScope,
  readWorkspaceScopeFromEnv,
  enforceToolWorkspaceScope,
  withWorkspaceScope,
  withRetainedWorkspaceScope,
  currentWorkspaceScope,
});
