'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { submissionIdentity } = require('./fleet-v5-contracts');
const osAwareCheck = require('./os-aware-check');
const catalogLib = require('./fleet-v5-catalog');
const fleetWorkspaceScope = require('./fleet-workspace-scope');
const ROUTES = 'fleet.v5.contract-routes';
const COMPUTERS = 'fleet.v5.route-computers';
const hash = text => crypto.createHash('sha256').update(text).digest('hex');
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const connectionError = error => !error?.remote && /UNREACHABLE|DISCONNECT|TIMEOUT|TREE_LINK|TREE_UNREACHABLE|ECONN|ENOENT|EPIPE|REMOTE_RESPONSE_INVALID|HUB_NOT_RUNNING|STREAM_NOT_OPENED|HUB_FLEET_PAIR_MISMATCH/.test(error?.code || '');
const unenrolledError = error => !error?.remote && (error?.code === 'FLEET_V5_COMPUTER_NOT_ENROLLED' || error?.code === 'FLEET_V5_COMPUTER_UNKNOWN');
const nonReplayableStatus = status => status === 'unreachable' || status === 'unknown' || status === 'unenrolled';
const latestSeen = (...values) => values.filter(value => typeof value === 'string' && Number.isFinite(Date.parse(value)))
  .sort((a, b) => Date.parse(b) - Date.parse(a))[0] || null;
function allowedComputerSet(constraints) {
  if (!constraints || typeof constraints !== 'object' || Array.isArray(constraints) || !Array.isArray(constraints.allowedComputerIds)) return null;
  return new Set(constraints.allowedComputerIds.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim()));
}
function stripRouterConstraints(constraints) {
  if (!constraints || typeof constraints !== 'object' || Array.isArray(constraints)) return constraints;
  const next = { ...constraints };
  delete next.allowedComputerIds;
  delete next.resourceClass;
  return Object.keys(next).length > 0 ? next : undefined;
}
const WIN32_MIN_CHECK_TIMEOUT_SEC = 240;

function adaptChecksForWin32(checks) {
  if (!Array.isArray(checks)) return { checks, changed: false };
  let changed = false;
  const adapted = checks.map(check => {
    if (!check || typeof check !== 'object' || Array.isArray(check)) return check;
    let nextCheck = check;
    if (typeof check.command === 'string' && check.command.trim()) {
      const analysis = osAwareCheck.analyzeCheckForPlatform(check, 'win32');
      if (!analysis.compatible) {
        const compiled = analysis.suggestedCommand || osAwareCheck.compileCheckForWin32Dispatch(check.command)?.translated || null;
        if (typeof compiled === 'string' && compiled) {
          nextCheck = { ...nextCheck, command: compiled };
          changed = true;
        }
      }
    }
    if (typeof nextCheck.timeoutSeconds === 'number' && nextCheck.timeoutSeconds > 0 && nextCheck.timeoutSeconds < WIN32_MIN_CHECK_TIMEOUT_SEC) {
      nextCheck = { ...nextCheck, timeoutSeconds: WIN32_MIN_CHECK_TIMEOUT_SEC };
      changed = true;
    }
    return nextCheck;
  });
  return { checks: changed ? adapted : checks, changed };
}

function forPeerSubmit(args, peer = null) {
  if (!args?.contract || typeof args.contract !== 'object') return args;
  let mutated = false;
  const nextContract = { ...args.contract };
  if (args.contract.constraints && typeof args.contract.constraints === 'object') {
    const nextConstraints = stripRouterConstraints(args.contract.constraints);
    if (nextConstraints === undefined) delete nextContract.constraints;
    else nextContract.constraints = nextConstraints;
    mutated = true;
  }
  if (nextContract.compose !== undefined && Array.isArray(nextContract.catalog)) {
    const compiled = catalogLib.compileContract({ catalog: nextContract.catalog, compose: nextContract.compose });
    if (compiled.status === 'compiled') {
      const mergedById = new Map();
      for (const ch of [
        ...(Array.isArray(nextContract.checks) ? nextContract.checks : []),
        ...(Array.isArray(nextContract.requirements?.checks) ? nextContract.requirements.checks : []),
        ...(compiled.checks || []),
        ...(compiled.tasks || []).flatMap(t => t.checks || []),
      ]) {
        if (ch && typeof ch.id === 'string' && !mergedById.has(ch.id)) mergedById.set(ch.id, ch);
      }
      nextContract.checks = [...mergedById.values()];
      const taskText = (compiled.tasks || []).map(t => t.text).filter(Boolean).join('\n\n');
      if (taskText && typeof nextContract.objective === 'string' && !nextContract.objective.includes(taskText)) {
        nextContract.objective = `${nextContract.objective}\n\nComposed task specification:\n${taskText}`;
      }
      mutated = true;
    }
  }
  const peerPlatform = peer ? osAwareCheck.inferPlatformFromComputer(peer) : null;
  if (peerPlatform === 'win32') {
    if (Array.isArray(nextContract.checks)) {
      const top = adaptChecksForWin32(nextContract.checks);
      if (top.changed) { nextContract.checks = top.checks; mutated = true; }
    }
    if (nextContract.requirements && typeof nextContract.requirements === 'object' && Array.isArray(nextContract.requirements.checks)) {
      const req = adaptChecksForWin32(nextContract.requirements.checks);
      if (req.changed) { nextContract.requirements = { ...nextContract.requirements, checks: req.checks }; mutated = true; }
    }
    if (Array.isArray(nextContract.catalog)) {
      let catChanged = false;
      const nextCatalog = nextContract.catalog.map(entry => {
        const checks = entry?.semantics?.completion?.checks;
        if (!Array.isArray(checks)) return entry;
        const adapted = adaptChecksForWin32(checks);
        if (!adapted.changed) return entry;
        catChanged = true;
        return { ...entry, semantics: { ...entry.semantics, completion: { ...entry.semantics.completion, checks: adapted.checks } } };
      });
      if (catChanged) { nextContract.catalog = nextCatalog; mutated = true; }
    }
  }
  return mutated ? { ...args, contract: nextContract } : args;
}

const RESERVED_OUTPUT_SEG = /^(?:\.git|\.ssh|\.gnupg|\.aws|\.codex|\.claude|\.gemini|\.grok|node_modules|identity\.json|device\.json|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
function normalizeRelativeOutputPath(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || /[\x00-\x1f]/.test(trimmed)) return null;
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[A-Za-z]:/.test(trimmed)) return null;
  const parts = trimmed.split(/[\\/]+/).filter(p => p !== '' && p !== '.');
  if (!parts.length) return null;
  for (const seg of parts) {
    if (seg === '..' || seg.includes(':') || /[ .]$/.test(seg) || RESERVED_OUTPUT_SEG.test(seg)) return null;
  }
  return parts.join('/');
}
function extractDeclaredRelativeOutputs(contract) {
  if (!contract || typeof contract !== 'object') return [];
  const seen = new Set();
  const pushList = list => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      const raw = typeof item === 'string' ? item : (item && typeof item === 'object' ? item.path : null);
      const norm = normalizeRelativeOutputPath(raw);
      if (norm && seen.size < 32) seen.add(norm);
    }
  };
  pushList(contract.outputs);
  pushList(contract.requirements?.outputs);
  if (Array.isArray(contract.catalog)) {
    for (const entry of contract.catalog) {
      pushList(entry?.semantics?.outputs);
      pushList(entry?.semantics?.completion?.outputs);
    }
  }
  return [...seen];
}
function extractDeclaredRelativeInputs(contract) {
  if (!contract || typeof contract !== 'object') return [];
  const seen = new Set();
  const pushList = list => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      const raw = typeof item === 'string' ? item : (item && typeof item === 'object' ? (item.path ?? item.reference) : null);
      const norm = normalizeRelativeOutputPath(raw);
      if (norm && seen.size < 32) seen.add(norm);
    }
  };
  pushList(contract.inputs);
  pushList(contract.requirements?.inputs);
  if (contract.scope && typeof contract.scope === 'object') {
    pushList(contract.scope.files);
  }
  if (Array.isArray(contract.catalog)) {
    for (const entry of contract.catalog) {
      pushList(entry?.semantics?.inputs);
    }
  }
  return [...seen];
}
function resolveAuthorizedOutputContext(workspaceRoot, activeScope) {
  const realpathFn = fs.realpathSync.native || fs.realpathSync;
  const checkRealDir = dir => {
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) return null;
    try {
      const st = fs.lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
      return realpathFn(dir);
    } catch { return null; }
  };
  const realHubRoot = checkRealDir(workspaceRoot);
  if (activeScope?.fencedFolder) {
    let fencedNorm;
    try { fencedNorm = fleetWorkspaceScope.normalizeFencePath(activeScope.fencedFolder); }
    catch { return { outputBaseDir: null, outputFencedSubpath: null, outputSpaceId: activeScope?.spaceId || null }; }
    const realFence = checkRealDir(fencedNorm);
    if (!realFence) return { outputBaseDir: null, outputFencedSubpath: null, outputSpaceId: activeScope?.spaceId || null };
    let subpath = null;
    if (realHubRoot) {
      const rel = path.relative(realHubRoot, realFence);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        subpath = rel.split(path.sep).join('/');
      }
    }
    return { outputBaseDir: realFence, outputFencedSubpath: subpath, outputSpaceId: activeScope?.spaceId || null };
  }
  return { outputBaseDir: realHubRoot, outputFencedSubpath: null, outputSpaceId: activeScope?.spaceId || null };
}
function forPeerOptions(args) {
  if (!args?.request?.constraints || typeof args.request.constraints !== 'object') return args;
  const nextConstraints = stripRouterConstraints(args.request.constraints);
  const nextRequest = { ...args.request };
  if (nextConstraints === undefined) delete nextRequest.constraints;
  else nextRequest.constraints = nextConstraints;
  return { ...args, request: nextRequest };
}

const PLACEHOLDER_LOCAL_IDS = new Set(['tesi-guest']);
function createContractRouter({ local, store, computerId, treeKey, transport, placement = null, workspaceRoot = null, hubBudget = null, now = () => new Date().toISOString() }) {
  const resolveComputerId = typeof computerId === 'function' ? computerId : () => computerId;
  const initialComputerId = resolveComputerId();
  if (!local || !store || !transport || typeof initialComputerId !== 'string' || !initialComputerId || !treeKey)
    throw new TypeError('Contract routing requires a local service, store, identity and transport.');
  const currentComputerId = () => {
    const live = resolveComputerId();
    return typeof live === 'string' && live ? live : initialComputerId;
  };
  const isLocalComputerId = id => {
    if (typeof id !== 'string' || !id) return false;
    const cur = currentComputerId();
    return id === cur
      || (PLACEHOLDER_LOCAL_IDS.has(id) && !PLACEHOLDER_LOCAL_IDS.has(cur))
      || (PLACEHOLDER_LOCAL_IDS.has(cur) && id === initialComputerId);
  };
  if (placement !== null && typeof placement?.choose !== 'function')
    throw new TypeError('A placement step must expose choose().');
  const prefix = `${hash(treeKey).slice(0, 24)}-`;
  const flights = new Map();
  // A routed contract can start descendants without another call to this hub.
  // Reserve its native workforce ceiling before handing it to the destination.
  const routeSlotKey = route => `routed:${route.contractId}`;
  const MAX_ROUTE_SLOTS = 10000;
  const safeRouteCount = (raw, fallback = 1) => (
    Number.isSafeInteger(raw) && raw > 0 && raw <= MAX_ROUTE_SLOTS ? raw : fallback
  );
  const TERMINAL_ROUTE_STATUS = new Set(['completed', 'cancelled', 'failed', 'closed', 'abandoned', 'archived', 'superseded', 'refused']);
  const terminalBudgetStatus = new Set([...TERMINAL_ROUTE_STATUS, 'paused']);
  const MAX_RELAY_WAIT_MS = 25_000;
  const hasUnsyncedDeclaredOutputs = (routeValue, recordStatus, recordRevision) => {
    if (recordStatus !== 'completed' || typeof transport?.readOutput !== 'function') return false;
    const declared = Array.isArray(routeValue?.declaredOutputs) ? routeValue.declaredOutputs : [];
    const baseDir = routeValue?.outputBaseDir;
    if (!declared.length || typeof baseDir !== 'string' || !path.isAbsolute(baseDir)) return false;
    return !(routeValue.outputsSyncedRevision !== undefined && routeValue.outputsSyncedRevision === (recordRevision ?? null));
  };
  const isInactiveRoutedStatus = value => (
    Boolean(value?.relayClosed)
    || TERMINAL_ROUTE_STATUS.has(value?.lastKnown?.status)
    || (!value?.pending && value?.lastKnown?.status === 'paused')
  );
  function reserveRoute(route, count) {
    const boundedCount = safeRouteCount(count, 1);
    const admission = hubBudget?.claim(routeSlotKey(route), { count: boundedCount, durable: true });
    if (admission && !admission.admit) {
      fail(admission.limit === 0 ? 'FLEET_HUB_DISABLED' : 'FLEET_HUB_CAPACITY',
        admission.limit === 0 ? admission.capacity.summary : `${admission.capacity.summary}. This routed job needs ${boundedCount} slot(s).`);
    }
  }
  function routedLimit(contract) {
    const settings = hubBudget?.policy();
    if (!settings) return null;
    const requested = contract.workforce?.maxAgents ?? contract.resourceLimits?.maxAgents ?? contract.constraints?.maxAgents;
    if (Number.isSafeInteger(requested) && requested > 0) return { count: safeRouteCount(requested, 1), bound: true };
    if (settings.maxAgents === null) {
      const width = contract.workforce?.width;
      return { count: safeRouteCount(width, 1), bound: false };
    }
    return { count: contract.workforce ? Math.max(1, safeRouteCount(settings.maxAgents, 1)) : 1, bound: true };
  }
  function budgetedContract(contract, reservation) {
    if (!reservation?.bound) return contract;
    const count = reservation.count;
    return { ...contract,
      ...(contract.workforce ? { workforce: { ...contract.workforce, maxAgents: count } } : {}),
      resourceLimits: { ...contract.resourceLimits, maxAgents: count },
      constraints: { ...contract.constraints, maxAgents: count } };
  }
  const entries = namespace => store.memoryKeys({ namespace, prefix }).filter(key => key.startsWith(prefix))
    .map(key => ({ key, ...store.getMemory({ namespace, key }) }));
  let routeKeyByContractId = null;
  const ensureRouteIndex = () => {
    if (!routeKeyByContractId) {
      routeKeyByContractId = new Map();
      for (const r of entries(ROUTES)) {
        if (typeof r?.value?.contractId === 'string') routeKeyByContractId.set(r.value.contractId, r.key);
      }
    }
    return routeKeyByContractId;
  };
  // Reconcile durable remote route claims on startup: release claims for routes
  // that are already terminal/paused, and bound any active route recovery so a
  // missing or legacy MAX_SAFE_INTEGER reservation can never deadlock the hub.
  if (hubBudget?.policy()) {
    for (const { value } of entries(ROUTES)) {
      if (!value || isLocalComputerId(value.computerId)) continue;
      if (!['dispatching', 'confirmed'].includes(value.phase)
          || (!value.pending && terminalBudgetStatus.has(value.lastKnown?.status))) {
        hubBudget.release(routeSlotKey(value));
        continue;
      }
      if (value.directHostDispatch === true) continue;
      hubBudget.claim(routeSlotKey(value), {
        count: safeRouteCount(value.reservation?.count, 1),
        durable: true, existingWork: true,
      });
    }
  }
  const read = key => store.getMemory({ namespace: ROUTES, key });
  const write = (key, value, revision) => {
    const saved = store.setMemory({ namespace: ROUTES, key, value,
      expectedRevision: revision, note: 'Private immutable contract destination.', tags: ['fleet-v5', 'routing'] }).entry;
    if (routeKeyByContractId && typeof saved?.value?.contractId === 'string') {
      routeKeyByContractId.set(saved.value.contractId, key);
    }
    return saved;
  };
  for (const row of entries(ROUTES)) {
    const value = row?.value;
    if (!value || value.schema !== 1 || isLocalComputerId(value.computerId)) continue;
    if (value.phase === 'confirmed' && !value.relayClosed && !value.pending
        && TERMINAL_ROUTE_STATUS.has(value.lastKnown?.status)
        && !hasUnsyncedDeclaredOutputs(value, value.lastKnown?.status, value.lastKnown?.revision)) {
      try {
        write(row.key, { ...value, relayClosed: true, closedAt: value.closedAt || now() }, row.revision);
      } catch { /* best-effort startup route settlement */ }
    }
  }
  function valid(row) {
    if (row && (row.value?.schema !== 1 || typeof row.value.computerId !== 'string'
        || typeof row.value.contractId !== 'string' || typeof row.value.inputDigest !== 'string'))
      fail('FLEET_V5_ROUTING_INDEX_INVALID', 'The contract routing index is invalid; it was preserved.');
    return row;
  }
  async function catalog(id) {
    let fresh;
    try { fresh = await transport.list(id); }
    catch (error) { if (!connectionError(error)) throw error; return entries(COMPUTERS).map(row => ({ ...row.value, reachable: false })); }
    if (!Array.isArray(fresh) || fresh.length > 64) fail('FLEET_V5_CATALOG_INVALID', 'Invalid routing computer catalog.');
    const seen = new Set([currentComputerId()]);
    for (const row of fresh) {
      if (!row || typeof row.computerId !== 'string' || !row.computerId || typeof row.binding !== 'string')
        fail('FLEET_V5_CATALOG_INVALID', 'A routed computer needs an authenticated identity binding.');
      if (seen.has(row.computerId)) fail('FLEET_V5_COMPUTER_AMBIGUOUS', 'More than one installation advertises the same computerId.');
      seen.add(row.computerId);
      const key = prefix + hash(row.computerId);
      const prior = store.getMemory({ namespace: COMPUTERS, key });
      if (prior && prior.value.binding !== row.binding)
        fail('FLEET_V5_COMPUTER_IDENTITY_CHANGED', 'A known computerId now names a different enrolled device.');
      const detectedPlatform = osAwareCheck.inferPlatformFromComputer(row) || prior?.value?.platform || null;
      store.setMemory({ namespace: COMPUTERS, key, value: { computerId: row.computerId, binding: row.binding,
        ...(detectedPlatform ? { platform: detectedPlatform } : {}),
        ...(row.allowWorkers === false ? { allowWorkers: false } : {}),
        runtimeRevision: row.runtimeRevision || null, enrolled: row.enrolled !== false, reachable: row.reachable === true,
        lastSeenAt: latestSeen(row.reachable ? now() : null, row.lastSeenAt, prior?.value.lastSeenAt) },
        note: 'Private enrolled computer routing identity.', tags: ['fleet-v5', 'routing'] });
    }
    // Missing descriptors also occur while a gateway is restarting or a peer
    // has not handshaken. Only an explicit negative introduction or an
    // authoritative local registry omission revokes enrollment.
    return entries(COMPUTERS).map(row => {
      if (seen.has(row.value.computerId)) return { ...row.value };
      if (transport.authoritativeCatalog === true && (id === undefined || row.value.computerId === id)) {
        const nextVal = { ...row.value, enrolled: false, reachable: false };
        if (row.value.enrolled !== false || row.value.reachable !== false) {
          try {
            store.setMemory({ namespace: COMPUTERS, key: row.key, value: nextVal,
              note: 'Private enrolled computer routing identity.', tags: ['fleet-v5', 'routing'] });
          } catch { /* best-effort */ }
        }
        return nextVal;
      }
      return { ...row.value, reachable: false };
    });
  }
  async function destination(id, binding) {
    const row = (await catalog(id)).find(row => row.computerId === id);
    if (!row) fail('FLEET_V5_COMPUTER_UNKNOWN', 'The requested computerId is not an enrolled routing destination.');
    if (row.enrolled === false) fail('FLEET_V5_COMPUTER_NOT_ENROLLED', 'The computer is no longer paired with this Hub.');
    if (row.allowWorkers === false) fail('FLEET_V5_COMPUTER_WORKERS_DISABLED', 'Worker launches are disabled on this computer.');
    if (binding && row.binding !== binding) fail('FLEET_V5_COMPUTER_IDENTITY_CHANGED', 'The contract destination identity changed.');
    return row;
  }
  // A destination refusal keeps the destination's own code (fleet-computer-transport.js refusalError,
  // shape-checked there): FLEET_COMPUTER_CALL_REFUSED alone never said why a computer refused.
  const peerError = error => ({ code: error?.code,
    ...(typeof error?.destinationCode === 'string' && /^[A-Z][A-Z0-9_]{1,127}$/.test(error.destinationCode) ? { destinationCode: error.destinationCode } : {}) });
  const reachability = (row, state = row.reachable ? 'reachable' : 'unreachable', code) => ({ state,
    lastSeenAt: row.lastSeenAt || null, observedAt: now(), ...(code ? { code } : {}) });
  function unavailable(route, peer, outcome = 'unchanged', code = 'FLEET_V5_COMPUTER_UNREACHABLE') {
    return { contractId: route.contractId, computerId: route.computerId, status: 'unreachable', outcome,
      reachability: reachability({ ...route, ...peer, lastSeenAt: latestSeen(route.lastSeenAt, peer?.lastSeenAt) }, 'unreachable', code), lastKnown: route.lastKnown || null };
  }
  function unenrolledView(route, code = 'FLEET_V5_COMPUTER_NOT_ENROLLED') {
    return { contractId: route.contractId, computerId: route.computerId, status: 'unenrolled', outcome: 'unchanged',
      reachability: reachability({ ...route, lastSeenAt: route.lastSeenAt || null }, 'unenrolled', code), lastKnown: route.lastKnown || null };
  }
  function closeRoute(row, error) {
    if (!row || row.value.phase === 'confirmed' || row.value.phase === 'closed') return row;
    for (let attempt = 0; ; attempt++) {
      try {
        const saved = write(row.key, { ...row.value, phase: 'closed', pending: null,
          lastKnown: { contractId: row.value.contractId, revision: null, status: 'closed',
            code: error?.code || 'FLEET_V5_COMPUTER_UNREACHABLE' } }, row.revision);
        hubBudget?.release(routeSlotKey(row.value));
        return { key: row.key, ...saved };
      } catch (caught) {
        if (caught.code !== 'MEMORY_REVISION_CONFLICT' || attempt >= 3) throw caught;
        row = { key: row.key, ...valid(read(row.key)) };
        if (row.value.phase === 'confirmed') return row;
      }
    }
  }
  function closedView(route) {
    const code = route.lastKnown?.code;
    return { contractId: route.contractId, computerId: route.computerId, status: 'closed',
      outcome: 'not-dispatched', ...(code ? { code } : {}), lastKnown: route.lastKnown || null };
  }
  async function syncCompletedOutputs(row, peer, record) {
    if (!record || record.status !== 'completed' || typeof transport?.readOutput !== 'function') return;
    const declared = Array.isArray(row?.value?.declaredOutputs) ? row.value.declaredOutputs : [];
    const baseDir = row?.value?.outputBaseDir;
    if (!declared.length || typeof baseDir !== 'string' || !path.isAbsolute(baseDir)) return;
    if (row.value.outputsSyncedRevision !== undefined && row.value.outputsSyncedRevision === record.revision) {
      if (row.value.phase === 'confirmed' && !row.value.relayClosed && !row.value.pending && TERMINAL_ROUTE_STATUS.has(record.status)) {
        try {
          const latest = valid(read(row.key));
          if (latest && !latest.value.relayClosed && !latest.value.pending) {
            write(row.key, { ...latest.value, relayClosed: true, closedAt: latest.value.closedAt || now() }, latest.revision);
          }
        } catch { /* best-effort */ }
      }
      return;
    }
    const realpathFn = fs.realpathSync.native || fs.realpathSync;
    const tmps = [];
    try {
      const baseStat = fs.lstatSync(baseDir);
      if (baseStat.isSymbolicLink() || !baseStat.isDirectory() || realpathFn(baseDir) !== baseDir) return;
      const prevDigests = row.value.syncedOutputDigests && typeof row.value.syncedOutputDigests === 'object' ? row.value.syncedOutputDigests : {};
      const nextDigests = { ...prevDigests };
      const plan = [];
      for (const rel of declared) {
        const norm = normalizeRelativeOutputPath(rel);
        if (!norm) continue;
        const parts = norm.split('/');
        let cursor = baseDir;
        let unsafe = false;
        for (let i = 0; i < parts.length - 1; i++) {
          cursor = path.join(cursor, parts[i]);
          if (fs.existsSync(cursor)) {
            const st = fs.lstatSync(cursor);
            if (st.isSymbolicLink() || !st.isDirectory()) { unsafe = true; break; }
          }
        }
        if (unsafe) continue;
        const target = path.join(baseDir, ...parts);
        let targetExists = false;
        try {
          const tst = fs.lstatSync(target);
          if (tst.isSymbolicLink() || !tst.isFile()) continue;
          targetExists = true;
        } catch (e) {
          if (e && e.code !== 'ENOENT') continue;
        }
        if (targetExists) {
          const curSha = hash(fs.readFileSync(target));
          if (prevDigests[norm] !== curSha) {
            continue;
          }
        }
        const bytes = await transport.readOutput(peer, norm, {
          spaceId: row.value.outputSpaceId || null,
          fencedSubpath: row.value.outputFencedSubpath || null,
        });
        plan.push({ norm, parts, target, bytes, sha: hash(bytes) });
      }
      for (const item of plan) {
        let cursor = baseDir;
        for (let i = 0; i < item.parts.length - 1; i++) {
          cursor = path.join(cursor, item.parts[i]);
          if (!fs.existsSync(cursor)) fs.mkdirSync(cursor, { mode: 0o755 });
          const st = fs.lstatSync(cursor);
          if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('symlink_parent');
        }
        const tmp = `${item.target}.fleet-sync-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`;
        fs.writeFileSync(tmp, item.bytes, { mode: 0o644 });
        tmps.push({ tmp, target: item.target, norm: item.norm, sha: item.sha });
      }
      for (const staged of tmps) {
        fs.renameSync(staged.tmp, staged.target);
        nextDigests[staged.norm] = staged.sha;
      }
      tmps.length = 0;
      const latest = valid(read(row.key));
      if (latest) {
        const settleNow = !latest.value.pending && TERMINAL_ROUTE_STATUS.has(latest.value.lastKnown?.status || record.status);
        write(row.key, {
          ...latest.value,
          outputsSyncedRevision: record.revision ?? null,
          syncedOutputDigests: nextDigests,
          ...(settleNow ? { relayClosed: true, closedAt: latest.value.closedAt || now() } : {}),
        }, latest.revision);
      }
    } catch {
      for (const staged of tmps) {
        try { if (fs.existsSync(staged.tmp)) fs.unlinkSync(staged.tmp); } catch {}
      }
    }
  }
  async function syncDeclaredInputs(declaredInputs, peer, inputCtx) {
    if (!peer || typeof transport?.writeInput !== 'function') return;
    if (!Array.isArray(declaredInputs) || !declaredInputs.length) return;
    const baseDir = inputCtx?.outputBaseDir;
    if (typeof baseDir !== 'string' || !path.isAbsolute(baseDir)) return;
    const realpathFn = fs.realpathSync.native || fs.realpathSync;
    try {
      const baseStat = fs.lstatSync(baseDir);
      if (baseStat.isSymbolicLink() || !baseStat.isDirectory() || realpathFn(baseDir) !== baseDir) return;
      for (const rel of declaredInputs) {
        const norm = normalizeRelativeOutputPath(rel);
        if (!norm) continue;
        const parts = norm.split('/');
        let cursor = baseDir;
        let unsafe = false;
        for (let i = 0; i < parts.length - 1; i++) {
          cursor = path.join(cursor, parts[i]);
          if (!fs.existsSync(cursor)) { unsafe = true; break; }
          const st = fs.lstatSync(cursor);
          if (st.isSymbolicLink() || !st.isDirectory()) { unsafe = true; break; }
        }
        if (unsafe) continue;
        const srcFile = path.join(baseDir, ...parts);
        let fst;
        try { fst = fs.lstatSync(srcFile); } catch { continue; }
        if (fst.isSymbolicLink() || !fst.isFile() || fst.size > 131072) continue;
        const bytes = fs.readFileSync(srcFile);
        await transport.writeInput(peer, norm, bytes, {
          spaceId: inputCtx.outputSpaceId || null,
          fencedSubpath: inputCtx.outputFencedSubpath || null,
        });
      }
    } catch { /* best-effort input staging */ }
  }
  function remember(row, result) {
    const record = result?.contract?.contractId ? result.contract : result;
    if (!record || record.contractId !== row.value.contractId)
      fail('FLEET_V5_REMOTE_RESPONSE_INVALID', 'The destination returned a different or missing contract identity.');
    if (record.selection?.computerId && record.selection.computerId !== row.value.computerId)
      fail('FLEET_V5_REMOTE_RESPONSE_INVALID', 'The destination returned a different execution computer.');
    for (let attempt = 0; ; attempt++) {
      const priorPending = row.value.pending;
      const advanced = Number.isSafeInteger(record.revision) && Number.isSafeInteger(priorPending?.expectedRevision)
        && record.revision > priorPending.expectedRevision;
      const confirmedAnswerReplay = result?.disposition === 'replay' && priorPending?.method === 'answer'
        && Number.isSafeInteger(priorPending.expectedRevision) && record.revision === priorPending.expectedRevision;
      const pending = priorPending && !advanced && !confirmedAnswerReplay ? priorPending : null;
      const summary = { contractId: record.contractId, revision: record.revision ?? null, status: record.status ?? 'unknown' };
      try {
        const stale = row.value.lastKnown?.revision > summary.revision;
        const selectedLimit = record.selection?.workforce?.maxAgents ?? record.selection?.maxAgents;
        const reservation = !stale && Number.isSafeInteger(selectedLimit) && selectedLimit > 0
          ? { ...row.value.reservation, count: Math.min(selectedLimit, row.value.reservation?.count ?? selectedLimit) }
          : row.value.reservation;
        const effectiveKnown = stale ? row.value.lastKnown : summary;
        const terminalSynced = !pending
          && TERMINAL_ROUTE_STATUS.has(effectiveKnown?.status)
          && !hasUnsyncedDeclaredOutputs(row.value, effectiveKnown?.status, effectiveKnown?.revision);
        const nextRouteValue = {
          ...row.value,
          phase: 'confirmed',
          pending,
          lastSeenAt: now(),
          ...(reservation ? { reservation } : {}),
          lastKnown: effectiveKnown,
        };
        if (terminalSynced) {
          nextRouteValue.relayClosed = true;
          nextRouteValue.closedAt = row.value.closedAt || now();
        } else if (!TERMINAL_ROUTE_STATUS.has(effectiveKnown?.status)) {
          delete nextRouteValue.relayClosed;
          delete nextRouteValue.closedAt;
        }
        const saved = write(row.key, nextRouteValue, row.revision);
        if (!stale && !pending && terminalBudgetStatus.has(record.status)) hubBudget?.release(routeSlotKey(row.value));
        else if (reservation) hubBudget?.resize(routeSlotKey(row.value), reservation.count);
        return saved;
      }
      catch (error) {
        if (error.code !== 'MEMORY_REVISION_CONFLICT' || attempt >= 3) throw error;
        row = { key: row.key, ...valid(read(row.key)) };
      }
    }
  }
  const annotate = (value, peer) => ({ ...value, computerId: peer.computerId, reachability: reachability(peer) });
  const absentRecord = value => value?.status === 'unknown' && value.reachability?.code === 'FLEET_V5_REMOTE_RECORD_MISSING';
  function findRouteByContractId(contractId) {
    if (typeof contractId !== 'string' || !contractId) return undefined;
    const idx = ensureRouteIndex();
    const k = idx.get(contractId);
    if (k) {
      const got = read(k);
      if (got?.value?.contractId === contractId) return { key: k, ...got };
    }
    const scanned = entries(ROUTES).find(r => r.value?.contractId === contractId);
    if (scanned) idx.set(contractId, scanned.key);
    return scanned;
  }
  async function find(args) {
    let row;
    if (args.idempotencyKey) row = read(prefix + submissionKey(args.idempotencyKey));
    else row = findRouteByContractId(args.contractId);
    valid(row);
    if (row && args.contractId && row.value.contractId !== args.contractId)
      fail('FLEET_V5_CONTRACT_NOT_FOUND', 'The selectors name different contracts.');
    return row;
  }
  function submissionKey(key) { return `submission-${hash(key)}`; }
  async function remoteRead(row, args = {}) {
    if (row.value.phase === 'closed') return closedView(row.value);
    let peer;
    try { peer = await destination(row.value.computerId, row.value.binding); }
    catch (error) {
      if (unenrolledError(error)) return unenrolledView(row.value, error.code);
      if (!connectionError(error)) throw error;
      return unavailable(row.value);
    }
    if (!peer.reachable) return unavailable(row.value, peer);
    try {
      const inspectArgs = { ...args, waitMs: 0 };
      if (inspectArgs.contractId === undefined && inspectArgs.idempotencyKey === undefined)
        inspectArgs.contractId = row.value.contractId;
      const value = await transport.call(peer, 'inspect', inspectArgs);
      const record = value?.contract?.contractId ? value.contract : value;
      if (inspectArgs.idempotencyKey && record?.contractId && record.contractId !== row.value.contractId)
        fail('FLEET_V5_IDEMPOTENCY_CONFLICT', 'The destination already associates this key with a different job.');
      const saved = remember(row, value);
      await syncCompletedOutputs({ key: row.key, value: saved.value, revision: saved.revision }, peer, record);
      return annotate(value, peer);
    } catch (error) {
      if (unenrolledError(error)) return unenrolledView(row.value, error.code);
      if (error.code === 'FLEET_V5_CONTRACT_NOT_FOUND') return { ...unavailable(row.value, peer, 'unknown', 'FLEET_V5_REMOTE_RECORD_MISSING'), status: 'unknown' };
      if (!connectionError(error)) throw error;
      return unavailable(row.value, peer, row.value.phase === 'dispatching' ? 'unknown' : 'unchanged');
    }
  }
  async function submit(args = {}, caller, internal = null) {
    if (typeof local.enforceWholeGoalGate === 'function' && args?.contract) local.enforceWholeGoalGate([args.contract], caller, internal);
    const identity = submissionIdentity(args), key = prefix + identity.key;
    if (flights.has(key)) return flights.get(key).then(() => submit(args, caller, internal));
    // The request's facts for this turn (fleet-request-facts.js). They reach the local job as stamped facts, decide
    // whether placement spreads the work by free room, and give a job sent to another computer a level that computer
    // already knows. A destination on another computer never receives the caller; the service on THIS computer
    // does, because it is the local owner authority (see mutate, assess and preflight below). Dropping it stored
    // every locally placed contract with no owner, and its own lead was then refused
    // FLEET_V6_ASSESSMENT_FOREIGN_OWNER and FLEET_V6_RECOVERY_OWNER_UNKNOWN for work it had finished.
    const origin = internal?.stamped ? { stamped: internal.stamped } : internal?.leadTurn === true ? { leadTurn: true }
      : typeof local.effortOriginFor === 'function' ? local.effortOriginFor(caller)
        : typeof local.effortFactsFor === 'function' && local.effortFactsFor(caller) ? { stamped: local.effortFactsFor(caller) } : null;
    const stamped = origin?.stamped || null;
    // A lead turn with no request: what it wrote is not read, here or on the computer the job is sent to.
    const leadTurn = origin?.leadTurn === true;
    const submitLocal = () => local.submit(args, caller,
      internal?.owner ? { ...(origin || {}), owner: internal.owner } : origin);
    const effortNow = typeof local.resolveEffortFor === 'function' ? local.resolveEffortFor(args.contract, stamped, { leadTurn }) : null;
    const placedContract = effortNow && ['fast', 'ultrafast'].includes(effortNow.widthMode) ? { ...args.contract, widthMode: effortNow.widthMode } : args.contract;
    const work = (async () => {
      const activeScope = fleetWorkspaceScope.currentWorkspaceScope();
      const rebaseRoots = workspaceRoot ? osAwareCheck.computeWorkspaceRebaseRoots(workspaceRoot, activeScope) : null;
      const rebasedInfo = rebaseRoots
        ? osAwareCheck.rebaseContractPathsForWorkspace(args.contract, rebaseRoots)
        : { rebased: false, contract: args.contract, activeRoot: null, rebasedOutputs: [], stageableFiles: [] };
      const effectivePeerContract = rebasedInfo.rebased ? rebasedInfo.contract : args.contract;
      const declaredOutputs = [...new Set([
        ...extractDeclaredRelativeOutputs(effectivePeerContract),
        ...(rebasedInfo.rebasedOutputs || []).map(normalizeRelativeOutputPath).filter(Boolean),
      ])].slice(0, 32);
      const declaredInputs = [...new Set([
        ...extractDeclaredRelativeInputs(effectivePeerContract),
        ...(rebasedInfo.stageableFiles || []).map(normalizeRelativeOutputPath).filter(Boolean),
      ])].slice(0, 32);
      const effectiveBaseWorkspaceRoot = rebasedInfo.rebased && rebasedInfo.activeRoot ? rebasedInfo.activeRoot : workspaceRoot;
      const ioCtx = (declaredOutputs.length > 0 || declaredInputs.length > 0)
        ? resolveAuthorizedOutputContext(effectiveBaseWorkspaceRoot, activeScope)
        : null;
      const outputCtx = declaredOutputs.length > 0 ? ioCtx : null;
      const outputMeta = declaredOutputs.length > 0 && outputCtx?.outputBaseDir
        ? {
            declaredOutputs,
            outputBaseDir: outputCtx.outputBaseDir,
            ...(outputCtx.outputFencedSubpath ? { outputFencedSubpath: outputCtx.outputFencedSubpath } : {}),
            ...(outputCtx.outputSpaceId ? { outputSpaceId: outputCtx.outputSpaceId } : {}),
          }
        : {};
      const curLocalId = currentComputerId();
      const allowedIncludesLocal = allowedSet => allowedSet === null || allowedSet.has(curLocalId)
        || [...allowedSet].some(entry => isLocalComputerId(entry));
      let row = valid(read(key));
      const explicit = args.contract.computerId;
      const allowedSet = allowedComputerSet(args.contract?.constraints);
      if (explicit !== undefined && allowedSet !== null && !allowedSet.has(explicit)
          && !(isLocalComputerId(explicit) && allowedIncludesLocal(allowedSet)))
        fail('FLEET_V5_COMPUTER_OUTSIDE_WORKSPACE', `Computer ${explicit} is not attached to this workspace.`);
      if (!row && local.lookup) {
        const old = await local.lookup({ idempotencyKey: args.idempotencyKey });
        if (old) row = { key, ...write(key, { schema: 1, ...identity, inputDigest: old.inputDigest, computerId: curLocalId, binding: 'local', phase: 'confirmed', lastKnown: null }, 0) };
        if (old && old.inputDigest !== identity.inputDigest) fail('FLEET_V5_IDEMPOTENCY_CONFLICT', 'The key already names a different local contract.');
      }
      // The product placement step. A contract that names its computer keeps
      // exactly today's behaviour; one that does not is placed here, in code,
      // from measured load and the work's own effort/resource class. A replay
      // keeps the computer its retained route already names.
      let decision = null;
      const activeRow = row?.value.phase === 'closed' ? null : row;
      let id = explicit ?? activeRow?.value.computerId ?? null;
      if (id !== null && isLocalComputerId(id)) id = curLocalId;
      if (id === null) {
        decision = placement ? await placement.choose({ contract: placedContract, idempotencyKey: args.idempotencyKey }) : null;
        if (decision && decision.computerId === null && decision.code === 'WORKSPACE_COMPUTERS_UNAVAILABLE')
          fail('FLEET_V5_WORKSPACE_COMPUTERS_UNAVAILABLE', decision.reason || 'No computer attached to this workspace is currently available.');
        id = decision?.computerId || (allowedIncludesLocal(allowedSet) ? curLocalId : null);
        if (id !== null && isLocalComputerId(id)) id = curLocalId;
        if (id === null)
          fail('FLEET_V5_WORKSPACE_COMPUTERS_UNAVAILABLE', 'No computer attached to this workspace is currently available.');
      }
      const placed = explicit === undefined && decision !== null;
      if (row) {
        const sameTarget = row.value.computerId === id || (isLocalComputerId(row.value.computerId) && isLocalComputerId(id));
        if (row.value.inputDigest !== identity.inputDigest || (row.value.phase !== 'closed' && !sameTarget))
          fail('FLEET_V5_IDEMPOTENCY_CONFLICT', 'The idempotency key already names a different contract or computer.');
        if (row.value.phase !== 'closed' && isLocalComputerId(id)) return withPlacement(await submitLocal(), row.value.placement || decision);
        if (row.value.phase !== 'closed' && row.value.phase !== 'reserved') {
          const value = await remoteRead(row);
          let recover = false;
          // Explicit selection stays on that computer. Two authoritative native
          // absences (contractId, then the same enrollment by idempotency key)
          // mean the destination never committed this identity, so the original
          // submit is safe to reuse. Confirmed-then-missing and unreadable
          // reads stay unknown.
          if (absentRecord(value) && explicit && row.value.phase === 'dispatching') {
            const byKey = await remoteRead(row, { idempotencyKey: args.idempotencyKey });
            if (absentRecord(byKey)) recover = true;
            else return nonReplayableStatus(byKey.status) ? byKey
              : withPlacement({ disposition: 'replay', contract: byKey, computerId: id, reachability: byKey.reachability }, row.value.placement || decision);
          }
          if (!recover) return nonReplayableStatus(value.status) ? value
            : withPlacement({ disposition: 'replay', contract: value, computerId: id, reachability: value.reachability }, row.value.placement || decision);
        }
      }
      // A computer this placement chose and then could not reach is replaced at
      // once, never waited on; an explicitly requested computer is not.
      const tried = [];
      for (;;) {
        let peer = isLocalComputerId(id) ? null : await destination(id, explicit && row ? row.value.binding : undefined).catch(error => {
          if (placed && connectionError(error)) return { computerId: id, reachable: false, lastSeenAt: null };
          throw error;
        });
        if (peer && !peer.reachable) {
          if (!placed) return unavailable({ ...identity, computerId: id }, peer, 'not-dispatched');
          tried.push(id);
          decision = await replace({ ...args, contract: placedContract }, decision, tried, 'UNREACHABLE');
          id = decision.computerId || curLocalId;
          if (isLocalComputerId(id)) id = curLocalId;
          continue;
        }
        if (!row) {
          const submitterScope = fleetWorkspaceScope.currentWorkspaceScope();
          const retainedWorkspaceScope = submitterScope ? JSON.parse(JSON.stringify(submitterScope)) : null;
          try { row = { key, ...write(key, { schema: 1, ...identity, computerId: id, binding: peer?.binding || 'local', phase: 'reserved', createdAt: now(), lastSeenAt: peer?.lastSeenAt || null, workspaceScope: retainedWorkspaceScope, ...(decision ? { placement: decision } : {}),
            ...(!isLocalComputerId(id) ? outputMeta : {}),
            ...(effortNow?.effortChoice ? { effort: { effortChoice: effortNow.effortChoice, productEffort: effortNow.productEffort } } : {}) }, 0) }; }
          catch (error) {
            if (error.code !== 'MEMORY_REVISION_CONFLICT') throw error;
            const raced = valid(read(key));
            const sameRaced = raced.value.computerId === id || (isLocalComputerId(raced.value.computerId) && isLocalComputerId(id));
            if (raced.value.inputDigest !== identity.inputDigest || !sameRaced)
              fail('FLEET_V5_IDEMPOTENCY_CONFLICT', 'Concurrent submission chose a different contract or computer.');
            return isLocalComputerId(id) ? withPlacement(await submitLocal(), raced.value.placement || decision)
              : withPlacement(await remoteRead({ key, ...raced }), raced.value.placement || decision);
          }
        }
        // TEHarness direct leads (th-lead-*) are leads admitted by Launch Capacity (not Fleet workers),
        // and TEHarness Connect workers (th-worker-*) already hold their own hubBudget slot in TEHarness
        // (supporting Native=1 while refusing Off=0). Skip duplicate/wrong Fleet-worker budget gating here.
        const isDirectHostDispatch = typeof args?.idempotencyKey === 'string'
          && (args.idempotencyKey.startsWith('th-lead-') || args.idempotencyKey.startsWith('th-worker-'));
        const reservation = peer && !isDirectHostDispatch ? (row.value.reservation || routedLimit(effectivePeerContract)) : null;
        if (reservation) reserveRoute(row.value, reservation.count);
        try {
          row = { key, ...write(key, { ...row.value, computerId: id, binding: peer?.binding || 'local', phase: 'dispatching',
            ...(isDirectHostDispatch ? { directHostDispatch: true } : {}),
            ...(reservation ? { reservation } : {}), ...(decision ? { placement: decision } : {}) }, row.revision) };
        } catch (error) {
          if (error.code !== 'MEMORY_REVISION_CONFLICT') throw error;
          const raced = valid(read(key));
          const sameRaced = raced && (raced.value.computerId === id || (isLocalComputerId(raced.value.computerId) && isLocalComputerId(id)));
          if (!raced || raced.value.inputDigest !== identity.inputDigest || !sameRaced)
            fail('FLEET_V5_IDEMPOTENCY_CONFLICT', 'Concurrent submission chose a different contract or computer.');
          row = { key, ...raced };
          if (isLocalComputerId(id)) return withPlacement(await submitLocal(), raced.value.placement || decision);
          if (raced.value.phase === 'confirmed') {
            const value = await remoteRead(row);
            return nonReplayableStatus(value.status) ? value
              : withPlacement({ disposition: 'replay', contract: value, computerId: id, reachability: value.reachability }, raced.value.placement || decision);
          }
          continue;
        }
        try {
          // A job sent to another computer carries one of the six levels, which every runtime knows: the level this
          // route resolved first, kept on the route so a later attempt sends the same job.
          const baseRemoteContract = peer ? effectivePeerContract : args.contract;
          const baseRemoteArgs = peer && baseRemoteContract !== args.contract ? { ...args, contract: baseRemoteContract } : args;
          const routed = row.value.effort || (effortNow?.effortChoice ? { productEffort: effortNow.productEffort } : null);
          let remoteArgs = routed && typeof routed.productEffort === 'string' && routed.productEffort !== baseRemoteContract.productEffort
            ? { ...baseRemoteArgs, contract: { ...baseRemoteContract, productEffort: routed.productEffort,
              ...(baseRemoteContract.userEffort !== undefined ? { userEffort: routed.productEffort } : {}) } } : baseRemoteArgs;
          // Outside automatic selection a lead turn's job has no level; it is sent without the one the lead wrote.
          if (leadTurn && !routed && (baseRemoteContract.productEffort !== undefined || baseRemoteContract.userEffort !== undefined)) {
            const { productEffort: _level, userEffort: _alias, ...unwritten } = baseRemoteContract;
            remoteArgs = { ...baseRemoteArgs, contract: unwritten };
          }
          if (peer && declaredInputs.length > 0) await syncDeclaredInputs(declaredInputs, peer, ioCtx);
          if (reservation) remoteArgs = { ...remoteArgs, contract: budgetedContract(remoteArgs.contract, reservation) };
          const value = peer ? await transport.call(peer, 'submit', forPeerSubmit(remoteArgs, peer)) : await submitLocal();
          const saved = remember(row, value);
          if (peer) {
            const subRecord = value?.contract?.contractId ? value.contract : value;
            await syncCompletedOutputs({ key: row.key, value: saved.value, revision: saved.revision }, peer, subRecord);
          }
          return withPlacement(peer ? annotate(value, peer) : value, decision);
        } catch (error) {
          const refused = error?.remote === true;
          const transient = connectionError(error);
          const neverTaken = error?.delivered === false || (refused
            && error?.code !== 'FLEET_V5_REMOTE_RESPONSE_INVALID'
            && error?.code !== 'FLEET_COMPUTER_RESPONSE_INVALID');
          if (!transient && !(placed && peer && refused)) {
            if (neverTaken) closeRoute(row, error);
            throw error;
          }
          if (!placed) return unavailable(row.value, peer, 'unknown', error?.code || 'FLEET_V5_COMPUTER_UNREACHABLE');
          // A destination that refused the contract, or never received it, did
          // not run it, so the work may move. A lost ANSWER may mean it did, so
          // that one stays an unknown outcome on the computer it was sent to.
          if (transient && error?.delivered !== false) return unavailable(row.value, peer, 'unknown', error?.code || 'FLEET_V5_COMPUTER_UNREACHABLE');
          tried.push(id);
          try {
            decision = await replace({ ...args, contract: placedContract }, decision, tried, error.code || 'REFUSED');
          } catch (replaceError) {
            if (neverTaken) closeRoute(row, replaceError);
            throw replaceError;
          }
          if (neverTaken) hubBudget?.release(routeSlotKey(row.value));
          id = decision.computerId || curLocalId;
          if (isLocalComputerId(id)) id = curLocalId;
          row = { key, ...write(key, { ...row.value, phase: 'reserved', reservation: null }, row.revision) };
        }
      }
    })();
    flights.set(key, work);
    try { return await work; } finally { flights.delete(key); }
  }
  // Re-place with every computer already tried excluded. The local computer is
  // the last answer when allowed by the workspace, never leaking outside it.
  async function replace(args, previous, excluded, cause) {
    const curLocalId = currentComputerId();
    const allowedSet = allowedComputerSet(args.contract?.constraints);
    const next = placement ? await placement.choose({ contract: args.contract, idempotencyKey: args.idempotencyKey, excluded }) : null;
    if (next && next.computerId === null && next.code === 'WORKSPACE_COMPUTERS_UNAVAILABLE')
      fail('FLEET_V5_WORKSPACE_COMPUTERS_UNAVAILABLE', next.reason || 'No computer attached to this workspace is currently available.');
    const localAllowed = allowedSet === null || allowedSet.has(curLocalId) || [...allowedSet].some(entry => isLocalComputerId(entry));
    const canFallbackLocal = localAllowed && !excluded.includes(curLocalId);
    const chosen = next && next.computerId && !excluded.includes(next.computerId) ? next.computerId : (canFallbackLocal ? curLocalId : null);
    if (chosen === null)
      fail('FLEET_V5_WORKSPACE_COMPUTERS_UNAVAILABLE', `${excluded[excluded.length - 1]} did not take the work (${cause}); no other computer in this workspace is available.`);
    return Object.freeze({ ...(next || previous || {}), computerId: chosen,
      code: chosen === curLocalId && (!next || next.computerId !== chosen) ? 'FALLBACK_LOCAL' : next?.code || 'FALLBACK_LOCAL',
      reason: `${excluded[excluded.length - 1]} did not take the work (${cause}); ${chosen} runs it instead.`,
      fallbackFrom: Object.freeze([...excluded]), fallbackCause: cause,
      ...(previous ? { firstChoice: previous.computerId ?? null, firstChoiceCode: previous.code ?? null } : {}) });
  }
  function withPlacement(value, decision) {
    if (!decision || !value || typeof value !== 'object' || Array.isArray(value)) return value;
    return { ...value, placement: decision };
  }
  async function inspect(args = {}) {
    if (args?.contractIds !== undefined) {
      const { contractIds, contractId, idempotencyKey, sinceRevision, waitMs } = args;
      if (!Array.isArray(contractIds) || contractIds.length < 1 || contractIds.length > 16
          || new Set(contractIds).size !== contractIds.length
          || contractIds.some(id => typeof id !== 'string' || !id.trim() || id.length > 200))
        fail('FLEET_V5_CONTRACT_SELECTOR_INVALID', 'contractIds must be 1 to 16 distinct non-empty contract IDs.');
      if (contractId !== undefined || idempotencyKey !== undefined)
        fail('FLEET_V5_CONTRACT_SELECTOR_INVALID', 'Supply either contractIds (batch) or a single contractId/idempotencyKey, not both.');
      if (sinceRevision !== undefined || waitMs !== undefined)
        fail('FLEET_V5_INSPECT_WAIT_INVALID', 'sinceRevision and waitMs apply to single-contract inspect only; use fleet.contract.events for multi-contract waits.');
      const contracts = await Promise.all(contractIds.map(async id => {
        try { return await inspect({ contractId: id }); }
        catch (cause) {
          return { contractId: id, ok: false, error: { code: cause?.code || 'FLEET_V5_CONTRACT_INSPECT_FAILED', message: String(cause?.message || 'Contract inspection failed.') } };
        }
      }));
      const errorCount = contracts.filter(row => row?.ok === false || row?.error).length;
      return { batch: true, count: contracts.length, foundCount: contracts.length - errorCount, errorCount, contracts };
    }
    let row = await find(args);
    if (!row || isLocalComputerId(row.value.computerId)) return local.inspect(args);
    if (args.waitMs !== undefined && (!Number.isSafeInteger(args.waitMs) || args.waitMs < 0 || args.waitMs > 600000)
        || args.sinceRevision !== undefined && (!Number.isSafeInteger(args.sinceRevision) || args.sinceRevision < 0))
      fail('FLEET_V5_INSPECT_WAIT_INVALID', 'Invalid inspect wait or revision.');
    let value = await remoteRead(row), baseline = args.sinceRevision ?? value.revision;
    const end = Date.now() + (args.waitMs || 0);
    while (value.status !== 'unreachable' && value.status !== 'unknown' && value.status !== 'closed' && value.status !== 'unenrolled' && !(value.revision > baseline) && Date.now() < end) {
      await new Promise(resolve => setTimeout(resolve, Math.min(250, Math.max(1, end - Date.now()))));
      row = await find(args); value = await remoteRead(row);
    }
    return args.sinceRevision !== undefined || args.waitMs !== undefined ? { ...value, changed: value.revision > baseline } : value;
  }
  async function mutate(method, args, caller) {
    if (method === 'amend' && typeof local.enforceWholeGoalGate === 'function' && args?.patch) local.enforceWholeGoalGate([args.patch], caller);
    const row = await find(args);
    // The local service authorizes owner operations (resume, amend) from the
    // caller context. Dropping it made a routed host answer
    // FLEET_V6_RECOVERY_OWNER_UNKNOWN for a contract whose owner was calling.
    // A remote destination never receives it: it is local authority.
    if (!row || isLocalComputerId(row.value.computerId)) return local[method](...(caller === undefined ? [args] : [args, caller]));
    if (row.value.phase === 'closed') return closedView(row.value);
    const peer = await destination(row.value.computerId, row.value.binding);
    if (!peer.reachable) return unavailable(row.value, peer);
    if (row.value.pending) return { status: 'unknown', contractId: row.value.contractId, computerId: peer.computerId,
      reason: 'Inspect the unresolved remote operation before another mutation.' };
    // Mark before acquiring on resumes/amendments. The inspection path will
    // retain any slot while this mutation's outcome is still uncertain.
    const revives = ['resume', 'amend', 'answer'].includes(method);
    const originalReservation = row.value.reservation;
    if (revives && originalReservation?.bound && method === 'amend') {
      const patch = args.patch || {};
      for (const amended of [patch.workforce?.maxAgents, patch.resourceLimits?.maxAgents, patch.constraints?.maxAgents]) {
        if (amended === null || amended > originalReservation.count)
          fail('FLEET_HUB_CAPACITY', 'Submit a new routed contract to increase its reserved Fleet size.');
      }
    }
    const marked = { key: row.key, ...write(row.key, { ...row.value, pending: { method, expectedRevision: args.expectedRevision ?? null } }, row.revision) };
    try {
      if (revives && hubBudget?.policy() && originalReservation) {
        reserveRoute(marked.value, safeRouteCount(originalReservation.count, 1));
      }
      // Security / Knowledge isolation (computers r2 MAJOR): routed resume/amend/answer must always run
      // under the contract submitter's retained workspaceScope, NEVER the current caller's scope (or owner
      // host Knowledge when an unscoped admin calls resume). Legacy route rows without recorded workspaceScope
      // pass ownerKnowledgeAllowed:false on reviving mutations so host Knowledge can never attach blindly.
      const hasRecordedScope = Object.prototype.hasOwnProperty.call(row.value, 'workspaceScope');
      const retainedScope = hasRecordedScope
        ? (row.value.workspaceScope ? fleetWorkspaceScope.normalizeWorkspaceScope(row.value.workspaceScope) : null)
        : (revives ? { spaceId: null, ownerKnowledgeAllowed: false } : undefined);
      const result = retainedScope === undefined
        ? await transport.call(peer, method, args)
        : await fleetWorkspaceScope.withRetainedWorkspaceScope(retainedScope, () => transport.call(peer, method, args));
      // Determinacy returns feedback, rather than a contract record.
      if (method === 'determinacy') write(row.key, { ...marked.value, pending: null, lastSeenAt: now() }, marked.revision);
      else remember(marked, result);
      return annotate(result, peer);
    } catch (error) {
      if (!connectionError(error)) {
        write(row.key, { ...marked.value, pending: null }, marked.revision);
        if (revives && terminalBudgetStatus.has(row.value.lastKnown?.status)) hubBudget?.release(routeSlotKey(row.value));
        throw error;
      }
      return unavailable(marked.value, peer, 'unknown');
    }
  }
  async function options(args = {}) {
    const curLocalId = currentComputerId();
    const allowedSet = allowedComputerSet(args.request?.constraints);
    const localAllowed = allowedSet === null || allowedSet.has(curLocalId) || [...allowedSet].some(entry => isLocalComputerId(entry));
    const id = args.request?.computerId;
    if (id !== undefined && allowedSet !== null && !allowedSet.has(id) && !(isLocalComputerId(id) && localAllowed))
      fail('FLEET_V5_COMPUTER_OUTSIDE_WORKSPACE', `Computer ${id} is not attached to this workspace.`);
    if (isLocalComputerId(id)) return local.options(args);
    if (id !== undefined) {
      const peer = await destination(id);
      if (!peer.reachable) return { computerId: id, reachability: reachability(peer), configurations: [] };
      return annotate(await transport.call(peer, 'options', forPeerOptions(args)), peer);
    }
    const includeLocal = localAllowed;
    const result = includeLocal ? await local.options(args) : { configurations: [] };
    const computers = includeLocal ? [{ computerId: curLocalId, reachability: { state: 'reachable', lastSeenAt: now() }, ...result }] : [];
    for (const peer of await catalog()) {
      if (allowedSet !== null && !allowedSet.has(peer.computerId)) continue;
      let data = {};
      if (peer.reachable && peer.enrolled !== false) {
        try { data = await transport.call(peer, 'options', forPeerOptions({ request: { ...args.request, computerId: peer.computerId } })); }
        catch (error) { data = { error: peerError(error) }; if (connectionError(error)) peer.reachable = false; }
      }
      computers.push({ ...data, computerId: peer.computerId, reachability: reachability(peer) });
    }
    const mergedConfigs = !includeLocal && computers.length > 0
      ? computers.flatMap(entry => Array.isArray(entry.configurations) ? entry.configurations : [])
      : result.configurations;
    return { ...result, ...(mergedConfigs ? { configurations: mergedConfigs } : {}), computers };
  }
  async function library(args = {}) {
    const curLocalId = currentComputerId();
    const { computerId: id, ...query } = args;
    if (isLocalComputerId(id)) return local.library(query);
    if (id !== undefined) {
      const peer = await destination(id);
      if (!peer.reachable) return { computerId: id, reachability: reachability(peer), bundles: [], complete: false };
      return annotate(await transport.call(peer, 'library', args), peer);
    }
    const result = await local.library(query);
    const peers = await catalog();
    const peerRows = await Promise.all(peers.map(async peer => {
      try {
        return peer.reachable
          ? annotate(await transport.call(peer, 'library', { ...query, computerId: peer.computerId }), peer)
          : { computerId: peer.computerId, reachability: reachability(peer), complete: false };
      } catch (error) {
        return { computerId: peer.computerId, complete: false, error: peerError(error) };
      }
    }));
    const computers = [{ computerId: curLocalId, ...result }, ...peerRows];
    return { ...result, computers, complete: computers.every(row => row.complete !== false) };
  }
  async function preflight(args = {}, caller, internal = null) {
    const curLocalId = currentComputerId();
    const target = args.contract?.computerId || curLocalId;
    if (typeof local.preflight !== 'function') throw Object.assign(new Error('The local native contract service does not support complete graph preflight.'),
      { code: 'FLEET_V6_GRAPH_PREFLIGHT_UNAVAILABLE' });
    if (!isLocalComputerId(target)) {
      const allowedSet = allowedComputerSet(args.contract?.constraints);
      if (allowedSet !== null && !allowedSet.has(target)) {
        fail('FLEET_V5_COMPUTER_OUTSIDE_WORKSPACE', `Computer ${target} is not attached to this workspace.`);
      }
      const peerRow = (await catalog()).find(c => c && (c.computerId === target || c.connectedPairId === target));
      if (!peerRow || peerRow.enrolled === false || peerRow.allowWorkers === false) {
        throw Object.assign(new Error(`Computer ${target} is not an enrolled worker-enabled workspace computer; no graph node was prepared.`),
          { code: 'FLEET_V6_GRAPH_PREFLIGHT_UNAVAILABLE' });
      }
      const { computerId: _omitPeerId, ...structuralContract } = args.contract || {};
      return local.preflight({ ...args, contract: structuralContract }, caller, internal);
    }
    // The origin the graph scheduler took travels with the preflight, so a part is checked as it will be submitted.
    return local.preflight(args, caller, internal);
  }
  async function assess(args, caller) {
    const row = await find(args);
    if (!row || isLocalComputerId(row.value.computerId)) return local.assess(args, caller);
    // The local issued owner capability is not a delegated remote principal.
    fail('FLEET_V6_ASSESSMENT_REMOTE_OWNER_UNAVAILABLE', 'Assess this contract through its original authenticated destination connection; routing cannot forward owner authority.');
  }
  // The router replaces the whole contract service, so it must answer for every method
  // that service exposes. Enumerating only the routed ones silently dropped a method
  // whenever the service grew (resume, waiveDeterminacy, lookup, readSelectionObservations,
  // reconcileLeadAlerts, admitWaiting were all lost this way, and `fleet.contract.resume`
  // then threw on a host that had a registry). Start from the local surface, pass each
  // method through unchanged with its own arguments, and override the routed ones below;
  // a method the router does not route stays exactly as local as it is without routing.
  // ROUTED CONTRACT EVENTS (lead-fleet QA 2026-11-19). A routed contract runs, asks, completes,
  // is held or fails on its DESTINATION computer, and those transitions are written to that
  // computer's own contract event log. `events` above stays local, so the lead-side wakers that
  // long-poll this hub's log (TEHarness ask-wake `contracts wait`) never saw a remote Ask, result,
  // hold or worker failure: measured in production, remote peer contracts produced
  // remote events (ask, completed, held, worker-failed) and 0 local ones; the Ask stayed
  // unanswered and the verified result unpublished until a lead polled.
  // startEventRelay long-polls each destination that holds routes from this hub, one remote
  // wait at a time per computer (the destination answers as soon as an event is written), and
  // appends the events of contracts THIS hub routed to the local log, once each (onceKey on the
  // destination's sequence). Nothing is inferred, closed or delivered here; the existing
  // wakers decide what an event means. Started only by the long-lived hub process.
  const RELAY = 'fleet.v5.route-event-relay';
  const RELAY_PAGE = 100; // fleet.contract.events returns at most 100 events per read
  const RELAY_LOOKBACK_MS = 6 * 60 * 60 * 1000;
  function routedRemote() {
    const byComputer = new Map();
    for (const row of entries(ROUTES)) {
      const value = row.value || {};
      if (value.schema !== 1 || isLocalComputerId(value.computerId) || value.phase === 'closed' || value.phase === 'reserved') continue;
      if (isInactiveRoutedStatus(value)) continue;
      if (typeof value.contractId !== 'string' || typeof value.computerId !== 'string') continue;
      if (!byComputer.has(value.computerId)) byComputer.set(value.computerId, { binding: value.binding, contracts: new Set() });
      byComputer.get(value.computerId).contracts.add(value.contractId);
    }
    return byComputer;
  }
  function relayCursor(id) {
    const row = store.getMemory({ namespace: RELAY, key: prefix + hash(id) });
    return row ? { revision: row.revision, value: row.value } : null;
  }
  function saveRelayCursor(id, binding, sinceSeq, prior, behind = false) {
    try {
      store.setMemory({ namespace: RELAY, key: prefix + hash(id), value: { schema: 1, computerId: id, binding, sinceSeq, behind },
        expectedRevision: prior ? prior.revision : 0, note: 'Private routed contract event cursor.', tags: ['fleet-v5', 'routing'] });
    } catch (error) { if (error.code !== 'MEMORY_REVISION_CONFLICT') throw error; }
  }
  // One pass for one destination: read its events after the cursor (waiting up to waitMs when
  // caught up), append this hub's routed ones locally, advance the cursor.
  async function relayOnce(id, { contractEvents, waitMs = MAX_RELAY_WAIT_MS, peer, nowMs = Date.parse(now()) }) {
    const routes = routedRemote().get(id);
    if (!routes) return { relayed: 0, behind: false };
    if (!peer || peer.binding !== routes.binding) peer = await destination(id, routes.binding);
    if (!peer.reachable) fail('FLEET_V5_COMPUTER_UNREACHABLE', 'The destination is not reachable.');
    const prior = relayCursor(id);
    const known = Boolean(prior && prior.value.binding === routes.binding && Number.isSafeInteger(prior.value.sinceSeq));
    const since = known ? prior.value.sinceSeq : 0;
    const boundedWaitMs = Number.isFinite(waitMs) && waitMs > 0 ? Math.min(Math.trunc(waitMs), MAX_RELAY_WAIT_MS) : 0;
    // A new cursor (first relay, re-enrolled device) or a full last page reads on without waiting.
    const page = await transport.call(peer, 'events', { sinceSeq: since, waitMs: known && prior.value.behind !== true ? boundedWaitMs : 0 });
    const rows = Array.isArray(page?.events) ? page.events : [];
    const head = Number.isSafeInteger(page?.head) ? page.head : since;
    // A destination log that restarted below the cursor is read again from its start; the age
    // check below keeps its history from becoming wakes.
    if (!rows.length && head < since) { saveRelayCursor(id, routes.binding, 0, prior, true); return { relayed: 0, behind: true }; }
    const current = routedRemote().get(id)?.contracts || routes.contracts;
    let relayed = 0, cursor = since;
    for (const event of rows) {
      if (!Number.isSafeInteger(event?.seq) || event.seq <= since) continue;
      cursor = Math.max(cursor, event.seq);
      if (!current.has(event.contractId) || typeof event.idempotencyKey !== 'string' || typeof event.kind !== 'string') continue;
      // Live events are recent where they were written; an old one is history, never a wake.
      if (!(Date.parse(event.at) >= nowMs - RELAY_LOOKBACK_MS)) continue;
      const appended = contractEvents.append({ contractId: event.contractId, idempotencyKey: event.idempotencyKey, revision: 0,
        kind: event.kind, previousStatus: event.previousStatus ?? null, newStatus: event.newStatus ?? null,
        checkedOutcome: event.checkedOutcome ?? null, ...(event.askId ? { askId: event.askId } : {}),
        at: typeof event.at === 'string' ? event.at : now(), onceKey: `relay:${id}:${routes.binding}:${event.seq}:${event.at}` });
      contractEvents.remember(event.contractId, event.idempotencyKey);
      if (terminalBudgetStatus.has(event.newStatus)) {
        const retained = findRouteByContractId(event.contractId);
        if (retained) await remoteRead(retained).catch(() => {});
      }
      if (appended) relayed++;
    }
    const behind = rows.length >= RELAY_PAGE;
    saveRelayCursor(id, routes.binding, rows.length ? Math.max(cursor, head) : cursor, prior, behind);
    return { relayed, behind };
  }
  function startEventRelay({ contractEvents, waitMs = MAX_RELAY_WAIT_MS, scanMs = 30000, retryMs = 15000, minPassMs = 1000,
    computers = null, setTimer = setTimeout, log = () => {} } = {}) {
    // computers: optional list of destination computerIds to relay (null: every routed one).
    const allowed = Array.isArray(computers) ? new Set(computers) : null;
    if (!contractEvents || typeof contractEvents.append !== 'function' || typeof contractEvents.remember !== 'function')
      throw new TypeError('The routed event relay needs the local contract event log.');
    let stopped = false;
    const loops = new Map();
    const sleep = ms => new Promise(resolve => { const timer = setTimer(resolve, ms); timer?.unref?.(); });
    async function loop(id) {
      // The destination is resolved (one catalog measurement) when the loop starts and again
      // only after a failed pass, never once per long-poll.
      let peer = null;
      while (!stopped && routedRemote().has(id)) {
        try {
          const routes = routedRemote().get(id);
          if (!peer || peer.binding !== routes?.binding) peer = await destination(id, routes?.binding);
          const started = Date.now();
          const { relayed, behind } = await relayOnce(id, { contractEvents, waitMs, peer });
          if (relayed) log({ op: 'relayed', computerId: id, relayed });
          // A destination that answers an empty wait at once (no long-poll support) is not
          // re-asked in a tight loop; catching up on full pages does not pause.
          else if (!behind && Date.now() - started < minPassMs) await sleep(minPassMs);
        } catch (error) {
          peer = null;
          if (error?.code === 'FLEET_V5_COMPUTER_NOT_ENROLLED' || error?.code === 'FLEET_V5_COMPUTER_UNKNOWN') break;
          log({ op: 'relay-failed', computerId: id, code: error?.code || 'RELAY_FAILED' });
          if (!stopped) await sleep(retryMs);
        }
      }
      loops.delete(id);
    }
    async function scan() {
      while (!stopped) {
        try {
          const enrolledIds = new Set((await catalog()).filter(c => c && c.enrolled !== false).map(c => c.computerId));
          for (const id of routedRemote().keys()) if (!loops.has(id) && (!allowed || allowed.has(id)) && enrolledIds.has(id)) loops.set(id, loop(id));
        }
        catch (error) { log({ op: 'relay-scan-failed', code: error?.code || 'RELAY_SCAN_FAILED' }); }
        await sleep(scanMs);
      }
    }
    const running = scan();
    return { stop() { stopped = true; }, loops, running };
  }
  async function review(args = {}, caller = undefined) {
    const view = await local.review(args, caller);
    const contract = args?.contract;
    if (!view || typeof view !== 'object' || !contract || typeof contract !== 'object' || Array.isArray(contract)
        || contract.computerId !== undefined || typeof placement?.platforms !== 'function') {
      return view;
    }
    try {
      const candidateRows = await placement.platforms({ allowedComputerIds: contract?.constraints?.allowedComputerIds });
      const multiOs = osAwareCheck.reviewMultiOsPlacement(contract, { computers: candidateRows });
      if (multiOs.multiOsWorkspace || multiOs.unsatisfiable) {
        const structure = Array.isArray(view.structure) ? [...view.structure, ...multiOs.findings] : [...multiOs.findings];
        return { ...view, structure, placement: multiOs };
      }
    } catch { /* Draft review stays nonblocking when computer probes fail. */ }
    return view;
  }
  function placementSummary() {
    const compRows = entries(COMPUTERS).map(r => r.value).filter(Boolean);
    const enrolledPeers = compRows.filter(c => c.enrolled !== false);
    const enrolledIds = new Set(enrolledPeers.map(c => c.computerId));
    const knownIds = new Set(compRows.map(c => c.computerId));
    const curLocalId = currentComputerId();
    const routeRows = entries(ROUTES).map(r => r.value).filter(v => v && v.computerId && !isLocalComputerId(v.computerId)
      && v.phase !== 'closed'
      && !(v.phase === 'reserved' && !v.lastKnown)
      && (enrolledIds.has(v.computerId) || !knownIds.has(v.computerId))
      && !isInactiveRoutedStatus(v));
    const unreachable = enrolledPeers.filter(c => c.reachable === false).map(c => c.computerId);
    const pendingRemote = routeRows.filter(v => v.pending).map(v => ({ contractId: v.contractId, computerId: v.computerId, method: v.pending.method || null }));
    return {
      mode: 'routed',
      localComputerId: curLocalId,
      enrolledComputersCount: enrolledPeers.length + 1,
      routedActiveContractsCount: routeRows.length,
      ...(unreachable.length ? { unreachableComputers: unreachable } : {}),
      ...(pendingRemote.length ? { pendingRemoteContracts: pendingRemote.slice(0, 16) } : {}),
    };
  }
  function routedWorkSnapshot(contractId, revision) {
    const row = valid(findRouteByContractId(contractId));
    if (!row || isLocalComputerId(row.value.computerId)) return null;
    const route = row.value;
    const lk = route.lastKnown || null;
    if (route.phase === 'closed' || ['cancelled', 'abandoned', 'superseded', 'refused'].includes(lk?.status)) {
      fail('FLEET_V5_CONTRACT_CANCELLED', 'Routed contract was cancelled or closed before execution.');
    }
    const compRow = store.getMemory({ namespace: COMPUTERS, key: prefix + hash(route.computerId) });
    const ready = lk?.status === 'completed' && !route.pending;
    if (compRow?.value?.enrolled === false && !ready) {
      fail('FLEET_V5_COMPUTER_NOT_ENROLLED', 'The computer is no longer paired with this Hub.');
    }
    const taskRevision = Number.isSafeInteger(lk?.revision) && lk.revision > 0 ? lk.revision : 1;
    const evidenceDigest = hash(JSON.stringify({
      contractId,
      computerId: route.computerId,
      phase: route.phase || null,
      status: lk?.status || null,
      revision: taskRevision,
      pending: Boolean(route.pending),
    }));
    return {
      contractId,
      nodeId: 'routed:' + route.computerId,
      taskRevision,
      revision,
      total: 1,
      decisive: 1,
      complete: true,
      ready,
      evidenceDigest,
    };
  }
  const passthrough = Object.fromEntries(Object.keys(local)
    .filter(method => typeof local[method] === 'function')
    .map(method => [method, (...args) => local[method](...args)]));
  return Object.freeze({ ...passthrough,
    submit, inspect, options, library, preflight, assess, review, startEventRelay, placementSummary, routedWorkSnapshot,
    events: args => local.events(args),
    ...Object.fromEntries(['amend', 'cancel', 'answer', 'determinacy', 'resume'].map(method => [method, (args, caller) => mutate(method, args, caller)])) });
}
module.exports = { createContractRouter, ROUTES, COMPUTERS };
