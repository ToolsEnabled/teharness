// Reverse-MCP multiplexer for TEHarness remote lead/worker turns on ToolsEnabled Connect computers.
//
// Reverse-MCP multiplexer ported for TEHarness remote lead/worker turns. The remote
// computer's CLI opens MCP channels over the Connect broker; this hub-side mux runs the actual MCP servers locally
// (Knowledge, ...) and streams JSON-RPC frames back. TEHarness difference: the hub resolves each turn's server
// catalog per workspace BEFORE dispatch (server/lib/remote-turn-knowledge.mjs, using workspace-knowledge.mjs), so
// the catalog's knowledge entry already points at that workspace's own store. Instance-root rebinding of
// Knowledge and TEVault is replaced by that pre-resolved catalog: an isolated (fenced/family/customer) workspace
// whose catalog does not name an explicit --config is refused rather than falling back to any other store.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

export const MAX_MCP_CHUNK_BYTES = 196_608;
export const MAX_MCP_CHANNELS_PER_RUN = 32;
export const MCP_MUX_ERROR_CODES = Object.freeze({
  SERVER_NOT_AUTHORIZED: 'SERVER_NOT_AUTHORIZED',
  SERVER_BINARY_MISSING: 'SERVER_BINARY_MISSING',
  TOOL_TIMEOUT: 'TOOL_TIMEOUT',
  UPSTREAM_ERROR: 'UPSTREAM_ERROR',
  CHANNEL_LIMIT_EXCEEDED: 'CHANNEL_LIMIT_EXCEEDED',
  SERVER_ISOLATION_FAILED: 'SERVER_ISOLATION_FAILED',
});

function isolatedBlockedServers(env = process.env) {
  const raw = String(env?.TEHARNESS_LOCAL_ONLY_MCPS || env?.TEHARNESS_EXCLUDED_MCPS || '').trim();
  if (!raw) return new Set();
  return new Set(raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
}
const FLEET_SERVER_NAMES = new Set(['fleet', 'fleet_owner', 'fleet_owner_p']);

const ORPHAN_TOOL_SERVER_RULES = Object.freeze([
  { re: /^(?:knowledge_|project_|memory_|graveyard_|action_query$|entry_check$|set_current$|scope_packet$|lead_record$)/, candidates: ['knowledge'] },
  { re: /^(?:computer_|tevault_request_(?:login|card)$)/, candidates: ['computer'] },
  { re: /^vault_/, candidates: ['tevault'] },
  { re: /^microvm_/, candidates: ['microvm'] },
  { re: /^worker_(?:start|status|result|wait|stop|list)$/, candidates: ['teharness-workers', 'workers'] },
  { re: /^workstations?_(?:list|run|task|status|stop)$/, candidates: ['workstations', 'teharness-workstations'] },
  { re: /^teci_/, candidates: ['teci'] },
  { re: /^telogins_/, candidates: ['telogins'] },
  { re: /^sign_in_browser$/, candidates: ['browser', 'teharness-browser'] },
]);

function inferOrphanChannelServer(frame, payload, allowedServers) {
  const explicit = typeof frame?.serverName === 'string' && frame.serverName
    ? frame.serverName
    : (typeof frame?.server === 'string' ? frame.server : '');
  if (explicit && allowedServers.has(explicit)) return explicit;
  if (allowedServers.size === 1) return [...allowedServers][0];
  if (allowedServers.size === 0 || typeof payload !== 'string' || !payload) return null;
  const matched = new Set();
  for (const raw of payload.split('\n')) {
    const t = raw.trim();
    if (!t.startsWith('{')) continue;
    let parsed = null;
    try { parsed = JSON.parse(t); } catch { parsed = null; }
    if (!parsed || typeof parsed !== 'object') continue;
    if (parsed.method === 'tools/call' && typeof parsed.params?.name === 'string') {
      const toolName = parsed.params.name.trim();
      for (const rule of ORPHAN_TOOL_SERVER_RULES) {
        if (rule.re.test(toolName)) {
          const hit = rule.candidates.find((c) => allowedServers.has(c));
          if (hit) matched.add(hit);
        }
      }
    } else if ((parsed.method === 'resources/read' || parsed.method === 'resources/list') && allowedServers.has('knowledge')) {
      const uri = typeof parsed.params?.uri === 'string' ? parsed.params.uri : '';
      if (parsed.method === 'resources/read' && uri.startsWith('knowledge:')) {
        matched.add('knowledge');
      }
    }
  }
  return matched.size === 1 ? [...matched][0] : null;
}
const STDERR_TAIL_BYTES = 2048;
const MAX_REJECTED_TOMBSTONES = 64;
const MAX_IDLE_FLEET_BACKENDS = 4;
const DEFAULT_BACKEND_IDLE_MS = 60_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 60_000;
const DEFAULT_TOOL_TIMEOUT_MS = 900_000;
const DEFAULT_REAP_GRACE_MS = 250;

// initialize parameters for a backend started for a channel opened under a run's previous mux
// (adoptOrphanChannels): the remote CLI negotiated its session with the old backend.
const ADOPTED_CHANNEL_INIT_PARAMS = Object.freeze({
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'teharness-reattached-run', version: '1' },
});

const FATAL_TRANSPORT_CODES = new Set([
  'EPIPE',
  'ECONNRESET',
  'ECONNABORTED',
  'ENOTCONN',
  'ESHUTDOWN',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_WRITE_AFTER_END',
  'ERR_SOCKET_CLOSED',
  'ABORT_ERR',
  'WS_CLOSED',
  'TRANSPORT_CLOSED',
  'MUX_TRANSPORT_CLOSED',
]);

function isFatalTransportError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.transportClosed === true) return true;
  const code = typeof err.code === 'string' ? err.code : '';
  return FATAL_TRANSPORT_CODES.has(code);
}

function collectDescendantPids(rootPid) {
  if (process.platform !== 'linux' || !Number.isSafeInteger(rootPid) || rootPid <= 0) return [];
  const found = [];
  const seen = new Set([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0) {
    const cur = queue.shift();
    let tasks = [];
    try { tasks = fs.readdirSync(`/proc/${cur}/task`); } catch { continue; }
    for (const tid of tasks) {
      let raw = '';
      try { raw = fs.readFileSync(`/proc/${cur}/task/${tid}/children`, 'utf8'); } catch { continue; }
      for (const tok of raw.trim().split(/\s+/)) {
        const childPid = Number(tok);
        if (Number.isSafeInteger(childPid) && childPid > 0 && !seen.has(childPid)) {
          seen.add(childPid);
          found.push(childPid);
          queue.push(childPid);
        }
      }
    }
  }
  return found;
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    // On Linux, a zombie ('Z') still answers kill(pid, 0); treat zombies as exited.
    if (process.platform === 'linux') {
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        const rparen = stat.lastIndexOf(')');
        if (rparen >= 0 && stat.slice(rparen + 2, rparen + 3) === 'Z') return false;
      } catch {
        return false;
      }
    }
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function signalBackendTree(proc, isGroupLeader, extraPids, sig) {
  const pid = proc?.pid;
  if (isGroupLeader && Number.isSafeInteger(pid) && pid > 0 && process.platform !== 'win32') {
    try { process.kill(-pid, sig); } catch {}
  }
  try {
    if (proc && proc.exitCode === null && proc.signalCode === null) proc.kill(sig);
  } catch {}
  for (const dpid of extraPids) {
    if (Number.isSafeInteger(dpid) && dpid > 0) {
      try { process.kill(dpid, sig); } catch {}
    }
  }
}

const HOST_LIVE_BACKENDS = new Set();
let hostExitHooked = false;

function reapAllHostBackendsOnExit() {
  for (const backend of HOST_LIVE_BACKENDS) {
    try {
      const pid = backend.child?.pid;
      const descendants = collectDescendantPids(pid);
      signalBackendTree(backend.child, backend.processGroupLeader, descendants, 'SIGKILL');
    } catch {}
  }
  HOST_LIVE_BACKENDS.clear();
}

function registerHostBackend(backend) {
  HOST_LIVE_BACKENDS.add(backend);
  if (!hostExitHooked) {
    hostExitHooked = true;
    process.once('exit', reapAllHostBackendsOnExit);
  }
}

function unregisterHostBackend(backend) {
  HOST_LIVE_BACKENDS.delete(backend);
  if (HOST_LIVE_BACKENDS.size === 0 && hostExitHooked) {
    hostExitHooked = false;
    process.removeListener('exit', reapAllHostBackendsOnExit);
  }
}

function readMcpCatalog(file) {
  if (typeof file !== 'string' || !file) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)
      ? parsed.mcpServers
      : null;
  } catch {
    return null;
  }
}

export function rewriteConfigArg(args, configFile) {
  const list = Array.isArray(args) ? [...args] : [];
  const idx = list.indexOf('--config');
  if (idx >= 0 && idx + 1 < list.length) {
    list[idx + 1] = configFile;
    return list;
  }
  return [...list, '--config', configFile];
}

function isFleetChannel(serverName, args) {
  if (FLEET_SERVER_NAMES.has(serverName)) return true;
  const list = Array.isArray(args) ? args.map(String) : [];
  return list.some((a) => /fleetV\d+\.js$/.test(a)) && list.includes('serve');
}

function fleetActorFromArgs(args, fallback = 'lead') {
  const list = Array.isArray(args) ? args.map(String) : [];
  const idx = list.indexOf('--actor');
  const raw = idx >= 0 && idx + 1 < list.length ? list[idx + 1] : fallback;
  const clean = String(raw || 'lead').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+|[-._]+$/g, '');
  return clean || 'lead';
}

export function buildReverseFleetOrchestratorName({ actor = 'lead', leadName = '', runId = '', channelSeq = 1 } = {}) {
  const cleanPart = (value, maxLen) => String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+|[-._]+$/g, '')
    .slice(0, maxLen);
  const a = cleanPart(actor, 14) || 'lead';
  const l = cleanPart(leadName, 20) || 'mux';
  const r = cleanPart(String(runId || '').slice(-10), 10) || 'run';
  const c = cleanPart(`c${channelSeq}`, 8) || 'c1';
  const full = `${a}-${l}-${r}-${c}`.slice(0, 64).replace(/[-._]+$/, '');
  return /^[a-z0-9][a-z0-9._-]{0,63}$/.test(full) ? full : `lead-mux-${c}`;
}

export function splitMcpDataChunks(text, maxBytes = MAX_MCP_CHUNK_BYTES) {
  const s = String(text ?? '');
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return [s];
  const chunks = [];
  const cap = Math.max(1, maxBytes);
  for (let offset = 0; offset < s.length;) {
    let slice = s.slice(offset, offset + cap);
    while (Buffer.byteLength(slice, 'utf8') > maxBytes && slice.length > 1) {
      slice = slice.slice(0, Math.max(1, Math.floor(slice.length / 2)));
    }
    if (slice.length > 1 && slice.length < s.length - offset && /[\uD800-\uDBFF]$/.test(slice)) {
      slice = slice.slice(0, -1);
    }
    offset += slice.length;
    chunks.push(slice);
  }
  return chunks;
}

function makeStructuredRpcError({
  category,
  rpcCode,
  message,
  server,
  reason = undefined,
  method = undefined,
  tool = undefined,
  timeoutMs = undefined,
  retryable = false,
}) {
  return {
    code: rpcCode,
    message,
    data: {
      code: category,
      server,
      ...(reason ? { reason } : {}),
      ...(method ? { method } : {}),
      ...(tool ? { tool } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      retryable,
    },
  };
}

function classifyCloseReason(reason, serverName) {
  const r = String(reason || '');
  if (
    r.startsWith('MCP_SERVER_NOT_AUTHORIZED')
    || r.startsWith('MCP_OWNER_SERVER_NOT_AUTHORIZED')
    || r === 'MCP_KNOWLEDGE_NOT_AUTHORIZED'
  ) {
    return makeStructuredRpcError({
      category: MCP_MUX_ERROR_CODES.SERVER_NOT_AUTHORIZED,
      rpcCode: -32001,
      message: `${MCP_MUX_ERROR_CODES.SERVER_NOT_AUTHORIZED}: MCP server "${serverName}" is not authorized in this workspace.`,
      server: serverName,
      reason: r,
      retryable: false,
    });
  }
  if (
    r.startsWith('MCP_CHILD_ERROR:ENOENT')
    || r.startsWith('MCP_CHILD_ERROR:EACCES')
    || r.startsWith('MCP_SPAWN_FAILED:ENOENT')
    || r.startsWith('MCP_SPAWN_FAILED:EACCES')
    || r.startsWith('MCP_SERVER_INVALID')
  ) {
    return makeStructuredRpcError({
      category: MCP_MUX_ERROR_CODES.SERVER_BINARY_MISSING,
      rpcCode: -32002,
      message: `${MCP_MUX_ERROR_CODES.SERVER_BINARY_MISSING}: Executable for MCP server "${serverName}" is missing or not executable.`,
      server: serverName,
      reason: r,
      retryable: false,
    });
  }
  if (r === 'MCP_CHANNEL_LIMIT_EXCEEDED') {
    return makeStructuredRpcError({
      category: MCP_MUX_ERROR_CODES.CHANNEL_LIMIT_EXCEEDED,
      rpcCode: -32005,
      message: `${MCP_MUX_ERROR_CODES.CHANNEL_LIMIT_EXCEEDED}: Maximum concurrent MCP channels (${MAX_MCP_CHANNELS_PER_RUN}) exceeded.`,
      server: serverName,
      reason: r,
      retryable: true,
    });
  }
  if (r.includes('ISOLATION_FAILED')) {
    return makeStructuredRpcError({
      category: MCP_MUX_ERROR_CODES.SERVER_ISOLATION_FAILED,
      rpcCode: -32006,
      message: `${MCP_MUX_ERROR_CODES.SERVER_ISOLATION_FAILED}: Workspace isolation setup failed for MCP server "${serverName}".`,
      server: serverName,
      reason: r,
      retryable: false,
    });
  }
  return makeStructuredRpcError({
    category: MCP_MUX_ERROR_CODES.UPSTREAM_ERROR,
    rpcCode: -32004,
    message: `${MCP_MUX_ERROR_CODES.UPSTREAM_ERROR}: MCP server "${serverName}" closed unexpectedly (${r || 'closed'}).`,
    server: serverName,
    reason: r || 'closed',
    retryable: true,
  });
}

/**
 * Server-side reverse MCP multiplexer on the host computer.
 *
 * Speaks the exact `tesi-connect` v2 wire (`channelId` / `serverName` / `data`, plus
 * `connId` / `server` / `line` aliases for backward compatibility), chunking outbound
 * MCP responses into `<= 196,608`-byte UTF-8 safe slices so arbitrarily large MCP tool
 * outputs stream cleanly within the 1 MiB WebSocket frame limit.
 *
 * Within a single mux session (already bound to one runId, lead, and workspace isolation
 * context), non-Fleet MCP servers multiplex onto a warm backend process and memoize/coalesce
 * `initialize` and static `tools/list` handshakes, while Fleet servers keep per-concurrent-channel
 * processes (preserving per-PID request-facts and orchestrator names) and pool warm idle
 * backends across sequential channel reopens.
 */
export function createReverseMcpMux({
  runId,
  lead,
  serverCatalog = null,
  instanceRoot = null,
  workspaceTargets = null,
  workspaceScopeJson = null,
  ownerKnowledgeAllowed = true,
  sendFrame,
  sendClose,
  onToolResult = null,
  spawnProcess = spawn,
  baseEnv = process.env,
  // Told once for each local process started/bound for the remote lead: { pid, serverName, channelId }.
  onLocalProcess = null,
  handshakeTimeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS,
  toolTimeoutMs = DEFAULT_TOOL_TIMEOUT_MS,
  backendIdleMs = DEFAULT_BACKEND_IDLE_MS,
  reapGraceMs = DEFAULT_REAP_GRACE_MS,
  signal = null,
  transport = null,
  closeOnTransportError = true,
  // Serve channels this mux never saw opened. Only a mux started for a run whose previous mux died
  // (the hub that held it restarted) sets this: the remote CLI's MCP sessions outlived the old mux,
  // so their next frames arrive here with no mcp.open. See adoptOrphanChannel().
  adoptOrphanChannels = false,
}) {
  if (!runId || typeof sendFrame !== 'function' || typeof sendClose !== 'function') {
    throw new TypeError('createReverseMcpMux requires runId, sendFrame, and sendClose');
  }

  const catalog = {
    ...(readMcpCatalog(lead?.mcpConfig) || {}),
    ...(readMcpCatalog(lead?.mcpServersConfig) || {}),
    ...(serverCatalog && typeof serverCatalog === 'object' ? serverCatalog : {}),
  };
  const allowedServers = new Set(
    serverCatalog && typeof serverCatalog === 'object'
      ? Object.keys(serverCatalog)
      : (Array.isArray(lead?.mcpServers) && lead.mcpServers.length > 0
          ? lead.mcpServers
          : Object.keys(catalog)),
  );

  const effectiveInstanceRoot = typeof instanceRoot === 'string' && path.isAbsolute(instanceRoot)
    ? instanceRoot
    : (typeof baseEnv?.TEHARNESS_INSTANCE_ROOT === 'string' && path.isAbsolute(baseEnv.TEHARNESS_INSTANCE_ROOT)
        ? baseEnv.TEHARNESS_INSTANCE_ROOT
        : (typeof baseEnv?.TESI_INSTANCE_ROOT === 'string' && path.isAbsolute(baseEnv.TESI_INSTANCE_ROOT)
            ? baseEnv.TESI_INSTANCE_ROOT
            : null));

  const effectiveHandshakeTimeoutMs = Number.isFinite(handshakeTimeoutMs) && handshakeTimeoutMs > 0
    ? handshakeTimeoutMs
    : DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const effectiveToolTimeoutMs = Number.isFinite(toolTimeoutMs) && toolTimeoutMs > 0
    ? toolTimeoutMs
    : DEFAULT_TOOL_TIMEOUT_MS;
  const effectiveBackendIdleMs = Number.isFinite(backendIdleMs) && backendIdleMs >= 0
    ? backendIdleMs
    : DEFAULT_BACKEND_IDLE_MS;
  const effectiveReapGraceMs = Number.isFinite(reapGraceMs) && reapGraceMs >= 0
    ? reapGraceMs
    : DEFAULT_REAP_GRACE_MS;

  const channels = new Map(); // channelId -> channelEntry
  const sharedBackends = new Map(); // serverName -> backend (non-Fleet)
  const idleFleetBackends = new Map(); // serverName -> backend[] (warm idle Fleet backends)
  const allLiveBackends = new Set(); // every live backend for clean closeAll teardown
  const pendingReaps = new Set(); // Promise<void> per reaping child/tree
  const rejectedChannels = new Map(); // channelId -> { serverName, reason, sendChain, autoRecover }

  let closedAll = false;
  let channelCounter = 0;
  let spawnedCount = 0;
  let reusedCount = 0;
  let crashedCount = 0;
  let recoveredCount = 0;
  let memoizedHandshakes = 0;
  let coalescedHandshakes = 0;

  function recordTombstone(channelId, serverName, reason, existingChain = Promise.resolve(), autoRecover = null) {
    if (!channelId) return;
    if (rejectedChannels.size >= MAX_REJECTED_TOMBSTONES && !rejectedChannels.has(channelId)) {
      rejectedChannels.delete(rejectedChannels.keys().next().value);
    }
    rejectedChannels.set(channelId, { serverName, reason, sendChain: existingChain, autoRecover });
  }

  function notifyClose(channelId, reason) {
    return Promise.resolve(sendClose({
      runId,
      channelId,
      connId: channelId,
      reason,
    })).catch((err) => {
      if (closeOnTransportError && !closedAll && isFatalTransportError(err)) {
        closeAll(`transport_close_error:${err?.code || 'disconnected'}`);
      }
    });
  }

  function enqueueLineOnChain(chainOwner, channelId, line, requireOpen = true) {
    const chunks = splitMcpDataChunks(`${line}\n`);
    chainOwner.sendChain = chainOwner.sendChain
      .then(async () => {
        for (let i = 0; i < chunks.length; i += 1) {
          if (closedAll || (requireOpen && !channels.has(channelId))) break;
          await sendFrame({
            runId,
            channelId,
            connId: channelId,
            data: chunks[i],
            ...(chunks.length === 1 ? { line } : {}),
          });
        }
      })
      .catch((err) => {
        if (closeOnTransportError && !closedAll && isFatalTransportError(err)) {
          closeAll(`transport_frame_error:${err?.code || 'disconnected'}`);
          return;
        }
        if (channels.has(channelId)) {
          detachChannel(channelId, 'send_failed', false);
        }
      });
    return chainOwner.sendChain;
  }

  function evictBackendFromPools(backend) {
    if (!backend) return;
    clearTimeout(backend.idleTimer);
    backend.idleTimer = null;
    if (!backend.fleetChannel && sharedBackends.get(backend.serverName) === backend) {
      sharedBackends.delete(backend.serverName);
    }
    if (backend.fleetChannel) {
      const list = idleFleetBackends.get(backend.serverName);
      if (Array.isArray(list)) {
        const idx = list.indexOf(backend);
        if (idx >= 0) list.splice(idx, 1);
        if (list.length === 0) idleFleetBackends.delete(backend.serverName);
      }
    }
  }

  function isBackendHealthy(backend) {
    if (!backend || backend.dead || backend.killed || backend.exiting || backend.failedNotified) return false;
    const proc = backend.child;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null || proc.killed) return false;
    if (proc.stdin && (proc.stdin.destroyed || proc.stdin.writableEnded || proc.stdin.writable === false)) return false;
    return true;
  }

  function killBackendProcess(backend, { immediate = false } = {}) {
    if (!backend || backend.killed) return backend?.reapPromise || Promise.resolve();
    backend.killed = true;
    backend.dead = true;
    backend.exiting = true;
    evictBackendFromPools(backend);
    allLiveBackends.delete(backend);

    for (const req of backend.inFlight.values()) {
      clearTimeout(req.timer);
    }
    backend.inFlight.clear();
    for (const waiters of backend.initWaiters.values()) {
      for (const w of waiters) clearTimeout(w.timer);
    }
    backend.initWaiters.clear();
    if (backend.toolsListWaiters) {
      for (const w of backend.toolsListWaiters) clearTimeout(w.timer);
      backend.toolsListWaiters = null;
    }

    const proc = backend.child;
    const rootPid = proc?.pid;
    const initialDescendants = collectDescendantPids(rootPid);

    try { backend.rl?.close(); } catch {}
    try { proc?.stdin?.end(); } catch {}
    try { proc?.stdin?.destroy?.(); } catch {}

    const firstSig = immediate || effectiveReapGraceMs === 0 ? 'SIGKILL' : 'SIGTERM';
    signalBackendTree(proc, backend.processGroupLeader, initialDescendants, firstSig);

    const reapPromise = new Promise((resolve) => {
      let settled = false;
      let escalationTimer = null;
      let pollTimer = null;

      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(escalationTimer);
        clearTimeout(pollTimer);
        unregisterHostBackend(backend);
        resolve();
      };

      const forceKillRemaining = () => {
        const latestDescendants = [...new Set([...initialDescendants, ...collectDescendantPids(rootPid)])];
        signalBackendTree(proc, backend.processGroupLeader, latestDescendants, 'SIGKILL');
        try { proc?.stdout?.destroy?.(); } catch {}
        try { proc?.stderr?.destroy?.(); } catch {}
        // Poll briefly until kernel finishes reaping rootPid & descendants
        let attempts = 0;
        const checkDead = () => {
          attempts += 1;
          const anyAlive = isPidAlive(rootPid) || latestDescendants.some(isPidAlive);
          if (!anyAlive || attempts >= 20) {
            finish();
            return;
          }
          signalBackendTree(proc, backend.processGroupLeader, latestDescendants, 'SIGKILL');
          pollTimer = setTimeout(checkDead, 25);
          pollTimer.unref?.();
        };
        checkDead();
      };

      if (!proc || !Number.isSafeInteger(rootPid) || (proc.exitCode !== null || proc.signalCode !== null)) {
        if (initialDescendants.some(isPidAlive)) {
          forceKillRemaining();
        } else {
          finish();
        }
        return;
      }

      const onProcGone = () => {
        const rem = [...new Set([...initialDescendants, ...collectDescendantPids(rootPid)])].filter(isPidAlive);
        if (rem.length === 0) {
          finish();
        } else {
          forceKillRemaining();
        }
      };

      proc.once?.('exit', onProcGone);
      proc.once?.('close', onProcGone);
      proc.once?.('error', onProcGone);

      if (firstSig === 'SIGKILL') {
        forceKillRemaining();
      } else {
        escalationTimer = setTimeout(forceKillRemaining, effectiveReapGraceMs);
        escalationTimer.unref?.();
      }
    });

    backend.reapPromise = reapPromise;
    pendingReaps.add(reapPromise);
    reapPromise.finally(() => pendingReaps.delete(reapPromise));
    return reapPromise;
  }

  function totalIdleFleetCount() {
    let total = 0;
    for (const arr of idleFleetBackends.values()) total += arr.length;
    return total;
  }

  function maybeScheduleBackendIdle(backend) {
    if (!backend || backend.dead || closedAll || backend.channels.size > 0) return;
    clearTimeout(backend.idleTimer);
    if (effectiveBackendIdleMs === 0) {
      killBackendProcess(backend);
      return;
    }
    if (backend.fleetChannel) {
      if (backend.inFlight.size > 0 || totalIdleFleetCount() >= MAX_IDLE_FLEET_BACKENDS) {
        killBackendProcess(backend);
        return;
      }
      const list = idleFleetBackends.get(backend.serverName) || [];
      if (!list.includes(backend)) list.push(backend);
      idleFleetBackends.set(backend.serverName, list);
    }
    backend.idleTimer = setTimeout(() => {
      if (backend.channels.size === 0) {
        killBackendProcess(backend);
      }
    }, effectiveBackendIdleMs);
    backend.idleTimer.unref?.();
  }

  function detachChannel(channelId, reason = 'closed', notifyRemote = false, rpcErrorObj = null) {
    const ch = channels.get(channelId);
    if (!ch) return;
    channels.delete(channelId);
    const backend = ch.backend;
    if (backend) {
      backend.channels.delete(channelId);
      for (const [wireKey, req] of backend.inFlight.entries()) {
        if (req.channelId === channelId) {
          clearTimeout(req.timer);
          if (rpcErrorObj && !closedAll) {
            const errLine = JSON.stringify({ jsonrpc: '2.0', id: req.clientId, error: rpcErrorObj });
            enqueueLineOnChain(ch, channelId, errLine, false);
          }
          req.cancelled = true;
          backend.inFlight.delete(wireKey);
        }
      }
      for (const [protoKey, waiters] of backend.initWaiters.entries()) {
        const kept = [];
        for (const w of waiters) {
          if (w.channelId === channelId) {
            clearTimeout(w.timer);
            if (rpcErrorObj && !closedAll) {
              enqueueLineOnChain(ch, channelId, JSON.stringify({ jsonrpc: '2.0', id: w.clientId, error: rpcErrorObj }), false);
            }
          } else {
            kept.push(w);
          }
        }
        if (kept.length > 0) backend.initWaiters.set(protoKey, kept);
        else if (waiters.length > 0 && kept.length === 0) backend.initWaiters.set(protoKey, []);
      }
      if (Array.isArray(backend.toolsListWaiters)) {
        const kept = [];
        for (const w of backend.toolsListWaiters) {
          if (w.channelId === channelId) {
            clearTimeout(w.timer);
            if (rpcErrorObj && !closedAll) {
              enqueueLineOnChain(ch, channelId, JSON.stringify({ jsonrpc: '2.0', id: w.clientId, error: rpcErrorObj }), false);
            }
          } else {
            kept.push(w);
          }
        }
        backend.toolsListWaiters = kept;
      }
      if (backend.channels.size === 0 && !backend.dead) {
        maybeScheduleBackendIdle(backend);
      }
    }

    if (notifyRemote && !closedAll) {
      const tail = backend?.stderrTail ? backend.stderrTail.trim().replace(/\s+/g, ' ').slice(-400) : '';
      const fullReason = tail && !String(reason).includes(tail) && !/^exit:0$/.test(String(reason))
        ? `${reason}:${tail}`
        : reason;
      const canAutoRecover = Boolean(
        backend
        && !backend.fleetChannel
        && backend.hadHealthyTraffic
        && rpcErrorObj?.data?.retryable === true,
      );
      const autoRecover = canAutoRecover
        ? { serverName: ch.serverName, initParams: ch.initParams || null }
        : null;
      recordTombstone(channelId, ch.serverName, fullReason, ch.sendChain, autoRecover);
      ch.sendChain.finally(() => {
        if (!closedAll) void notifyClose(channelId, fullReason);
      });
    }
  }

  function failBackend(backend, baseReason) {
    if (!backend || backend.failedNotified) return;
    backend.failedNotified = true;
    backend.dead = true;
    backend.exiting = true;
    crashedCount += 1;
    evictBackendFromPools(backend);
    const tail = backend.stderrTail ? backend.stderrTail.trim().replace(/\s+/g, ' ').slice(-400) : '';
    const fullReason = tail && !String(baseReason).includes(tail) && !/^exit:0$/.test(String(baseReason))
      ? `${baseReason}:${tail}`
      : baseReason;
    const rpcErr = classifyCloseReason(fullReason, backend.serverName);
    const attachedIds = [...backend.channels];
    for (const cid of attachedIds) {
      detachChannel(cid, fullReason, true, rpcErr);
    }
    killBackendProcess(backend);
  }

  function resolveSpawnSpec(serverName) {
    if (!allowedServers.has(serverName) || !catalog[serverName]) {
      return { ok: false, reason: `MCP_SERVER_NOT_AUTHORIZED:${serverName}` };
    }
    const wt = workspaceTargets || lead?.workspaceTargets || null;
    const isolatedWorkspace = ownerKnowledgeAllowed === false || wt?.ownerKnowledgeAllowed === false;
    if (isolatedWorkspace && isolatedBlockedServers().has(String(serverName || '').toLowerCase())) {
      return { ok: false, reason: `MCP_OWNER_SERVER_NOT_AUTHORIZED:${serverName}` };
    }
    const spec = catalog[serverName];
    if (!spec || typeof spec.command !== 'string' || !spec.command) {
      return { ok: false, reason: `MCP_SERVER_INVALID:${serverName}` };
    }

    let spawnArgs = Array.isArray(spec.args) ? [...spec.args] : [];
    const childEnv = {
      ...baseEnv,
      ...(spec.env || {}),
      ...(lead?.name ? { TESI_LEAD_NAME: lead.name } : {}),
      ...(lead?.conversationId ? { TESI_CONVERSATION_ID: lead.conversationId } : {}),
      ...(workspaceScopeJson ? { TESI_WORKSPACE_SCOPE_JSON: workspaceScopeJson } : {}),
      ...(wt?.spaceId ? { TESI_WORKSPACE_ID: wt.spaceId } : {}),
      ...(Array.isArray(wt?.pairIds) ? { TESI_WORKSPACE_PAIR_IDS: wt.pairIds.join(',') } : {}),
      ...(wt?.fencedFolder ? { TESI_WORKSPACE_FENCED_FOLDER: wt.fencedFolder } : {}),
      ...(wt?.accountId ? { TESI_WORKSPACE_ACCOUNT_ID: wt.accountId } : {}),
    };

    if (serverName === 'knowledge' && isolatedWorkspace) {
      // TEHarness resolves the workspace's own store before dispatch; never let an isolated turn reach a
      // Knowledge server whose store was not named explicitly.
      const cfgIdx = spawnArgs.indexOf('--config');
      const cfg = cfgIdx >= 0 ? spawnArgs[cfgIdx + 1] : null;
      if (typeof cfg !== 'string' || !path.isAbsolute(cfg) || !fs.existsSync(cfg)) {
        return { ok: false, reason: 'MCP_KNOWLEDGE_ISOLATION_FAILED' };
      }
      delete childEnv.KNOWLEDGE_RULES_PATH;
      delete childEnv.KNOWLEDGE_OWNER_CONFIG;
      delete childEnv.KNOWLEDGE_OWNER_PID;
      delete childEnv.KNOWLEDGE_OWNER_START;
    }

    const fleetChannel = isFleetChannel(serverName, spawnArgs);
    return {
      ok: true,
      command: spec.command,
      spawnArgs,
      childEnv,
      fleetChannel,
    };
  }

  function spawnBackend(serverName, resolved, initialChannelId) {
    channelCounter += 1;
    const childEnv = { ...resolved.childEnv };
    if (resolved.fleetChannel) {
      const actor = fleetActorFromArgs(resolved.spawnArgs, lead?.cli || 'lead');
      childEnv.FLEET_V2_ORCHESTRATOR_NAME = buildReverseFleetOrchestratorName({
        actor,
        leadName: lead?.name || 'lead',
        runId,
        channelSeq: channelCounter,
      });
    }

    const useProcessGroup = spawnProcess === spawn && process.platform !== 'win32';
    let child;
    try {
      child = spawnProcess(resolved.command, resolved.spawnArgs, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: childEnv,
        ...(useProcessGroup ? { detached: true } : {}),
      });
    } catch (err) {
      return { ok: false, reason: `MCP_SPAWN_FAILED:${err?.code || 'ERROR'}` };
    }

    spawnedCount += 1;
    if (typeof onLocalProcess === 'function' && Number.isSafeInteger(child?.pid)) {
      try { onLocalProcess({ pid: child.pid, serverName, channelId: initialChannelId }); } catch { /* telling never changes the connection */ }
    }

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const backend = {
      serverName,
      fleetChannel: resolved.fleetChannel,
      processGroupLeader: Boolean(useProcessGroup && Number.isSafeInteger(child?.pid) && child.pid > 0),
      child,
      rl,
      channels: new Set(),
      stderrTail: '',
      inFlight: new Map(), // wireKey -> { wireKey, channelId, clientId, rewritten, method, tool, arguments, timer, cancelled, special }
      reqSeq: 0,
      initCache: new Map(), // protoKey -> result
      initWaiters: new Map(), // protoKey -> [{ channelId, clientId, timer }]
      sentInitializedNotification: false,
      listChangedDynamic: false,
      toolsListCache: null,
      toolsListWaiters: null,
      idleTimer: null,
      reapPromise: null,
      hadHealthyTraffic: false,
      exiting: false,
      dead: false,
      killed: false,
      failedNotified: false,
    };

    allLiveBackends.add(backend);
    registerHostBackend(backend);
    if (!backend.fleetChannel) {
      sharedBackends.set(serverName, backend);
    }

    rl.on('line', (line) => {
      if (backend.dead || closedAll) return;
      if (line.startsWith('{')) {
        let parsed = null;
        try { parsed = JSON.parse(line); } catch { parsed = null; }
        if (parsed && Object.hasOwn(parsed, 'id') && parsed.id !== null && (Object.hasOwn(parsed, 'result') || Object.hasOwn(parsed, 'error'))) {
          backend.hadHealthyTraffic = true;
          const wireKey = String(parsed.id);
          const req = backend.inFlight.get(wireKey);
          if (req) {
            clearTimeout(req.timer);
            backend.inFlight.delete(wireKey);

            // Handle coalesced initialize response
            if (req.special === 'initialize') {
              const protoKey = req.protoKey;
              const waiters = backend.initWaiters.get(protoKey) || [];
              backend.initWaiters.delete(protoKey);
              if (!parsed.error && parsed.result) {
                backend.listChangedDynamic = parsed.result?.capabilities?.tools?.listChanged === true;
                backend.initCache.set(protoKey, parsed.result);
              }
              for (const w of waiters) {
                clearTimeout(w.timer);
                const ch = channels.get(w.channelId);
                if (!ch) continue;
                const outObj = parsed.error
                  ? { jsonrpc: '2.0', id: w.clientId, error: parsed.error }
                  : { jsonrpc: '2.0', id: w.clientId, result: parsed.result };
                enqueueLineOnChain(ch, w.channelId, JSON.stringify(outObj));
              }
              return;
            }

            // Handle coalesced tools/list response
            if (req.special === 'tools/list') {
              const waiters = backend.toolsListWaiters || [];
              backend.toolsListWaiters = null;
              if (!parsed.error && parsed.result && !parsed.result.nextCursor && !backend.listChangedDynamic) {
                backend.toolsListCache = parsed.result;
              }
              for (const w of waiters) {
                clearTimeout(w.timer);
                const ch = channels.get(w.channelId);
                if (!ch) continue;
                const outObj = parsed.error
                  ? { jsonrpc: '2.0', id: w.clientId, error: parsed.error }
                  : { jsonrpc: '2.0', id: w.clientId, result: parsed.result };
                enqueueLineOnChain(ch, w.channelId, JSON.stringify(outObj));
              }
              return;
            }

            if (req.cancelled) return;
            const ch = channels.get(req.channelId);
            if (!ch) return;

            if (backend.fleetChannel && typeof onToolResult === 'function' && req.method === 'tools/call' && req.tool) {
              const isError = Boolean(parsed.error || parsed.result?.isError === true || parsed.result?.is_error === true);
              try {
                onToolResult({
                  server: serverName,
                  tool: req.tool,
                  callId: `mux_${runId}_${req.channelId}_${String(req.clientId)}`,
                  arguments: req.arguments,
                  result: parsed.result ?? null,
                  error: parsed.error ?? null,
                  isError,
                });
              } catch { /* authoritative observation never interrupts MCP framing */ }
            }

            const outLine = req.rewritten
              ? JSON.stringify({ ...parsed, id: req.clientId })
              : line;
            enqueueLineOnChain(ch, req.channelId, outLine);
            return;
          }
        }
      }

      // Unmatched response (e.g. direct stdout injection in tests without inbound request) or notification:
      // forward to attached channels on this backend.
      for (const cid of backend.channels) {
        const ch = channels.get(cid);
        if (ch) enqueueLineOnChain(ch, cid, line);
      }
    });

    child.stderr?.on('data', (chunk) => {
      const piece = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? '');
      if (!piece) return;
      backend.stderrTail = (backend.stderrTail + piece).slice(-STDERR_TAIL_BYTES);
    });

    child.stdin?.on?.('error', (err) => {
      if (backend.killed || closedAll) return;
      evictBackendFromPools(backend);
      failBackend(backend, `MCP_STDIN_ERROR:${err?.code || 'EPIPE'}`);
    });
    child.stdout?.on?.('error', () => {});
    child.stderr?.on?.('error', () => {});
    rl.on?.('error', () => {});

    child.on('error', (err) => {
      evictBackendFromPools(backend);
      failBackend(backend, `MCP_CHILD_ERROR:${err?.code || 'ERROR'}`);
    });

    child.once?.('exit', () => {
      if (backend.killed || closedAll) {
        unregisterHostBackend(backend);
        return;
      }
      // Immediately evict from pools so zero subsequent opens/calls can bind to an exiting pipe.
      backend.exiting = true;
      evictBackendFromPools(backend);
    });

    child.on('close', (code, signal) => {
      unregisterHostBackend(backend);
      if (backend.killed || closedAll) return;
      backend.exiting = true;
      evictBackendFromPools(backend);
      const reason = signal ? `signal:${signal}` : `exit:${code ?? 0}`;
      // Wait for any already-queued stdout frames on attached channels before sending close.
      const chains = [...backend.channels].map((cid) => channels.get(cid)?.sendChain).filter(Boolean);
      Promise.allSettled(chains).finally(() => {
        failBackend(backend, reason);
      });
    });

    return { ok: true, backend };
  }

  function acquireBackend(serverName, resolved, channelId) {
    if (!resolved.fleetChannel) {
      const existing = sharedBackends.get(serverName);
      if (existing) {
        if (isBackendHealthy(existing)) {
          clearTimeout(existing.idleTimer);
          existing.idleTimer = null;
          reusedCount += 1;
          return { ok: true, backend: existing };
        }
        evictBackendFromPools(existing);
        killBackendProcess(existing);
      }
      return spawnBackend(serverName, resolved, channelId);
    }

    const fleetPool = idleFleetBackends.get(serverName);
    while (Array.isArray(fleetPool) && fleetPool.length > 0) {
      const candidate = fleetPool.pop();
      if (fleetPool.length === 0) idleFleetBackends.delete(serverName);
      if (isBackendHealthy(candidate)) {
        clearTimeout(candidate.idleTimer);
        candidate.idleTimer = null;
        reusedCount += 1;
        if (typeof onLocalProcess === 'function' && Number.isSafeInteger(candidate.child?.pid)) {
          try { onLocalProcess({ pid: candidate.child.pid, serverName, channelId }); } catch {}
        }
        return { ok: true, backend: candidate };
      }
      killBackendProcess(candidate);
    }

    return spawnBackend(serverName, resolved, channelId);
  }

  function handleOpen(frame) {
    const channelId = typeof frame?.channelId === 'string' && frame.channelId
      ? frame.channelId
      : (typeof frame?.connId === 'string' ? frame.connId : '');
    const serverName = typeof frame?.serverName === 'string' && frame.serverName
      ? frame.serverName
      : (typeof frame?.server === 'string' ? frame.server : '');
    if (!channelId || !serverName || closedAll) return;

    rejectedChannels.delete(channelId);
    if (channels.has(channelId)) {
      detachChannel(channelId, 'reopened', false);
    }
    if (channels.size >= MAX_MCP_CHANNELS_PER_RUN) {
      recordTombstone(channelId, serverName, 'MCP_CHANNEL_LIMIT_EXCEEDED');
      void notifyClose(channelId, 'MCP_CHANNEL_LIMIT_EXCEEDED');
      return;
    }

    const resolved = resolveSpawnSpec(serverName);
    if (!resolved.ok) {
      recordTombstone(channelId, serverName, resolved.reason);
      void notifyClose(channelId, resolved.reason);
      return;
    }

    const acquired = acquireBackend(serverName, resolved, channelId);
    if (!acquired.ok) {
      recordTombstone(channelId, serverName, acquired.reason);
      void notifyClose(channelId, acquired.reason);
      return;
    }

    const backend = acquired.backend;
    backend.channels.add(channelId);
    channels.set(channelId, {
      channelId,
      serverName,
      backend,
      initParams: null,
      sendChain: Promise.resolve(),
      lineBuf: '',
    });
  }

  function writeToBackendStdin(backend, channelId, text) {
    if (!isBackendHealthy(backend)) {
      failBackend(backend, 'stdin_not_writable');
      return false;
    }
    try {
      backend.child.stdin.write(text, (err) => {
        if (err && !closedAll && !backend.killed) {
          evictBackendFromPools(backend);
          failBackend(backend, `MCP_STDIN_ERROR:${err?.code || 'EPIPE'}`);
        }
      });
      return true;
    } catch {
      evictBackendFromPools(backend);
      failBackend(backend, 'stdin_write_failed');
      return false;
    }
  }

  function armWaiterTimeout(backend, kind, keyOrNull, waiter, timeoutMs) {
    const timer = setTimeout(() => {
      if (closedAll || backend.dead) return;
      if (kind === 'initialize') {
        const list = backend.initWaiters.get(keyOrNull);
        if (!list) return;
        const idx = list.indexOf(waiter);
        if (idx < 0) return;
        list.splice(idx, 1);
      } else if (kind === 'tools/list') {
        const list = backend.toolsListWaiters;
        if (!list) return;
        const idx = list.indexOf(waiter);
        if (idx < 0) return;
        list.splice(idx, 1);
      }
      const ch = channels.get(waiter.channelId);
      if (ch) {
        const errObj = makeStructuredRpcError({
          category: MCP_MUX_ERROR_CODES.TOOL_TIMEOUT,
          rpcCode: -32003,
          message: `${MCP_MUX_ERROR_CODES.TOOL_TIMEOUT}: MCP handshake "${kind}" on server "${backend.serverName}" timed out after ${timeoutMs}ms.`,
          server: backend.serverName,
          method: kind,
          timeoutMs,
          retryable: true,
        });
        enqueueLineOnChain(ch, waiter.channelId, JSON.stringify({ jsonrpc: '2.0', id: waiter.clientId, error: errObj }));
      }
      // A backend that times out on initialize/tools/list is wedged; recycle it if no healthy work remains.
      if (kind === 'initialize' || backend.inFlight.size <= 1) {
        failBackend(backend, `MCP_HANDSHAKE_TIMEOUT:${kind}`);
      }
    }, timeoutMs);
    timer.unref?.();
    waiter.timer = timer;
  }

  function tryAutoRespawnChannel(channelId, serverName, savedInitParams, existingChain = Promise.resolve()) {
    if (closedAll || channels.size >= MAX_MCP_CHANNELS_PER_RUN) return null;
    const resolved = resolveSpawnSpec(serverName);
    if (!resolved.ok || resolved.fleetChannel) return null;
    const acquired = acquireBackend(serverName, resolved, channelId);
    if (!acquired.ok) return null;
    recoveredCount += 1;
    const backend = acquired.backend;
    backend.channels.add(channelId);
    const ch = {
      channelId,
      serverName,
      backend,
      initParams: savedInitParams || null,
      sendChain: existingChain,
      lineBuf: '',
    };
    channels.set(channelId, ch);
    // Warmly bootstrap the fresh child with saved initialize + notifications/initialized if not yet initialized
    if (savedInitParams && backend.initCache.size === 0 && backend.initWaiters.size === 0) {
      const bootWireId = `__mux_boot_${++backend.reqSeq}`;
      const protoKey = String(savedInitParams?.protocolVersion || 'default');
      backend.initWaiters.set(protoKey, []);
      backend.inFlight.set(bootWireId, {
        wireKey: bootWireId,
        channelId,
        clientId: bootWireId,
        rewritten: true,
        method: 'initialize',
        special: 'initialize',
        protoKey,
        timer: null,
      });
      writeToBackendStdin(backend, channelId, `${JSON.stringify({ jsonrpc: '2.0', id: bootWireId, method: 'initialize', params: savedInitParams })}\n`);
      backend.sentInitializedNotification = true;
      writeToBackendStdin(backend, channelId, `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
    }
    return ch;
  }

  function dispatchJsonRpcLine(ch, rawLine) {
    let backend = ch.backend;
    if (closedAll) return;
    if (!isBackendHealthy(backend)) {
      const prevBackend = backend;
      if (prevBackend && !prevBackend.failedNotified) {
        failBackend(prevBackend, 'backend_exited');
      }
      const recoveredCh = tryAutoRespawnChannel(ch.channelId, ch.serverName, ch.initParams, ch.sendChain);
      if (!recoveredCh) {
        const tombstone = rejectedChannels.get(ch.channelId);
        if (tombstone) replyTombstoneError(ch.channelId, tombstone, `${rawLine}\n`);
        return;
      }
      ch = recoveredCh;
      backend = ch.backend;
    }
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    if (!trimmed.startsWith('{')) {
      writeToBackendStdin(backend, ch.channelId, `${rawLine}\n`);
      return;
    }

    let msg = null;
    try { msg = JSON.parse(trimmed); } catch { msg = null; }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.method !== 'string') {
      writeToBackendStdin(backend, ch.channelId, `${rawLine}\n`);
      return;
    }

    const hasId = Object.hasOwn(msg, 'id') && msg.id !== null && msg.id !== undefined;

    // 1. Absorb duplicate notifications/initialized on warm multiplexed backends.
    if (!hasId && msg.method === 'notifications/initialized') {
      if (backend.sentInitializedNotification) return;
      backend.sentInitializedNotification = true;
      writeToBackendStdin(backend, ch.channelId, `${rawLine}\n`);
      return;
    }

    if (!hasId) {
      writeToBackendStdin(backend, ch.channelId, `${rawLine}\n`);
      return;
    }

    // 2. Memoize & coalesce `initialize` per protocolVersion on this backend.
    if (msg.method === 'initialize') {
      ch.initParams = msg.params || { protocolVersion: '2024-11-05' };
      const protoKey = String(msg.params?.protocolVersion || 'default');
      if (backend.initCache.has(protoKey)) {
        memoizedHandshakes += 1;
        enqueueLineOnChain(ch, ch.channelId, JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: backend.initCache.get(protoKey),
        }));
        return;
      }
      const existingWaiters = backend.initWaiters.get(protoKey);
      if (existingWaiters) {
        coalescedHandshakes += 1;
        const waiter = { channelId: ch.channelId, clientId: msg.id, timer: null };
        existingWaiters.push(waiter);
        armWaiterTimeout(backend, 'initialize', protoKey, waiter, effectiveHandshakeTimeoutMs);
        return;
      }
      const waiter = { channelId: ch.channelId, clientId: msg.id, timer: null };
      backend.initWaiters.set(protoKey, [waiter]);
      armWaiterTimeout(backend, 'initialize', protoKey, waiter, effectiveHandshakeTimeoutMs);
      const wireId = backend.inFlight.has(String(msg.id)) ? `__mux_${++backend.reqSeq}` : msg.id;
      const wireKey = String(wireId);
      backend.inFlight.set(wireKey, {
        wireKey,
        channelId: ch.channelId,
        clientId: msg.id,
        rewritten: wireId !== msg.id,
        method: 'initialize',
        special: 'initialize',
        protoKey,
        timer: null,
      });
      const outText = wireId === msg.id ? rawLine : JSON.stringify({ ...msg, id: wireId });
      writeToBackendStdin(backend, ch.channelId, `${outText}\n`);
      return;
    }

    // 3. Memoize & coalesce unpaginated `tools/list` when listChanged !== true.
    if (msg.method === 'tools/list' && !msg.params?.cursor && !backend.listChangedDynamic) {
      if (backend.toolsListCache !== null) {
        memoizedHandshakes += 1;
        enqueueLineOnChain(ch, ch.channelId, JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: backend.toolsListCache,
        }));
        return;
      }
      if (Array.isArray(backend.toolsListWaiters)) {
        coalescedHandshakes += 1;
        const waiter = { channelId: ch.channelId, clientId: msg.id, timer: null };
        backend.toolsListWaiters.push(waiter);
        armWaiterTimeout(backend, 'tools/list', null, waiter, effectiveHandshakeTimeoutMs);
        return;
      }
      const waiter = { channelId: ch.channelId, clientId: msg.id, timer: null };
      backend.toolsListWaiters = [waiter];
      armWaiterTimeout(backend, 'tools/list', null, waiter, effectiveHandshakeTimeoutMs);
      const wireId = backend.inFlight.has(String(msg.id)) ? `__mux_${++backend.reqSeq}` : msg.id;
      const wireKey = String(wireId);
      backend.inFlight.set(wireKey, {
        wireKey,
        channelId: ch.channelId,
        clientId: msg.id,
        rewritten: wireId !== msg.id,
        method: 'tools/list',
        special: 'tools/list',
        timer: null,
      });
      const outText = wireId === msg.id ? rawLine : JSON.stringify({ ...msg, id: wireId });
      writeToBackendStdin(backend, ch.channelId, `${outText}\n`);
      return;
    }

    // 4. General JSON-RPC request (`tools/call`, `ping`, paginated `tools/list`, custom methods).
    const rawKey = String(msg.id);
    const collided = backend.inFlight.has(rawKey);
    const wireId = collided ? `__mux_${++backend.reqSeq}` : msg.id;
    const wireKey = String(wireId);
    const timeoutMs = msg.method === 'ping' ? effectiveHandshakeTimeoutMs : effectiveToolTimeoutMs;
    const toolName = msg.method === 'tools/call' && typeof msg.params?.name === 'string' ? msg.params.name : null;

    const reqRecord = {
      wireKey,
      channelId: ch.channelId,
      clientId: msg.id,
      rewritten: collided,
      method: msg.method,
      tool: toolName,
      arguments: msg.params?.arguments ?? {},
      cancelled: false,
      timer: null,
    };

    const timer = setTimeout(() => {
      if (!backend.inFlight.has(wireKey) || closedAll) return;
      backend.inFlight.delete(wireKey);
      if (reqRecord.cancelled) return;
      const liveCh = channels.get(reqRecord.channelId);
      const errObj = makeStructuredRpcError({
        category: MCP_MUX_ERROR_CODES.TOOL_TIMEOUT,
        rpcCode: -32003,
        message: `${MCP_MUX_ERROR_CODES.TOOL_TIMEOUT}: MCP request "${reqRecord.method}"${toolName ? ` (${toolName})` : ''} on server "${backend.serverName}" timed out after ${timeoutMs}ms.`,
        server: backend.serverName,
        method: reqRecord.method,
        ...(toolName ? { tool: toolName } : {}),
        timeoutMs,
        retryable: true,
      });
      if (backend.fleetChannel && typeof onToolResult === 'function' && reqRecord.method === 'tools/call' && toolName) {
        try {
          onToolResult({
            server: backend.serverName,
            tool: toolName,
            callId: `mux_${runId}_${reqRecord.channelId}_${String(reqRecord.clientId)}`,
            arguments: reqRecord.arguments,
            result: null,
            error: errObj,
            isError: true,
          });
        } catch {}
      }
      if (liveCh) {
        enqueueLineOnChain(liveCh, reqRecord.channelId, JSON.stringify({
          jsonrpc: '2.0',
          id: reqRecord.clientId,
          error: errObj,
        }));
      }
      // If no other active calls are in flight on this backend, recycle the wedged child process.
      if (backend.inFlight.size === 0) {
        killBackendProcess(backend);
      }
    }, timeoutMs);
    timer.unref?.();
    reqRecord.timer = timer;

    backend.inFlight.set(wireKey, reqRecord);
    const outText = collided ? JSON.stringify({ ...msg, id: wireId }) : rawLine;
    writeToBackendStdin(backend, ch.channelId, `${outText}\n`);
  }

  // A channel the remote CLI opened under this run's previous mux. Its MCP session is already
  // initialized on the CLI side, so the backend started for it here is initialized first (the same
  // warm bootstrap a crashed backend gets) and the CLI's next request then reaches it unchanged.
  // Identifies the target server from an explicit frame serverName, a single-server catalog, or
  // unambiguous tool-prefix routing across TEHarness's disjoint hub-bridged MCP servers.
  let adoptedCount = 0;
  let framesHandled = 0;
  function adoptOrphanChannel(channelId, payload, frame = null) {
    if (!adoptOrphanChannels || closedAll) return null;
    const targetServer = inferOrphanChannelServer(frame, payload, allowedServers);
    const adopted = targetServer ? tryAutoRespawnChannel(channelId, targetServer, ADOPTED_CHANNEL_INIT_PARAMS) : null;
    if (adopted) {
      adoptedCount += 1;
      return adopted;
    }
    recordTombstone(channelId, targetServer || 'unknown', 'MCP_CHANNEL_NOT_RESTORED');
    const tombstone = rejectedChannels.get(channelId);
    if (tombstone) replyTombstoneError(channelId, tombstone, payload);
    void notifyClose(channelId, 'MCP_CHANNEL_NOT_RESTORED');
    return null;
  }

  function replyTombstoneError(channelId, tombstone, payload) {
    const lines = String(payload || '').split('\n');
    const rpcErr = classifyCloseReason(tombstone.reason, tombstone.serverName);
    for (const raw of lines) {
      const t = raw.trim();
      if (!t.startsWith('{')) continue;
      let parsed = null;
      try { parsed = JSON.parse(t); } catch { parsed = null; }
      if (parsed && Object.hasOwn(parsed, 'id') && parsed.id !== null && parsed.id !== undefined) {
        enqueueLineOnChain(tombstone, channelId, JSON.stringify({
          jsonrpc: '2.0',
          id: parsed.id,
          error: rpcErr,
        }), false);
      }
    }
  }

  function handleFrame(frame) {
    const channelId = typeof frame?.channelId === 'string' && frame.channelId
      ? frame.channelId
      : (typeof frame?.connId === 'string' ? frame.connId : '');
    if (!channelId || closedAll) return;

    let payload = null;
    if (typeof frame.data === 'string') {
      payload = frame.data;
    } else if (typeof frame.line === 'string') {
      payload = frame.line.endsWith('\n') ? frame.line : `${frame.line}\n`;
    }
    if (payload === null) return;

    let ch = channels.get(channelId);
    if (!ch) {
      const tombstone = rejectedChannels.get(channelId);
      if (tombstone) {
        if (tombstone.autoRecover) {
          const recovered = tryAutoRespawnChannel(
            channelId,
            tombstone.autoRecover.serverName,
            tombstone.autoRecover.initParams,
            tombstone.sendChain,
          );
          if (recovered) {
            rejectedChannels.delete(channelId);
            ch = recovered;
          }
        }
        if (!ch) {
          replyTombstoneError(channelId, tombstone, payload);
          return;
        }
      } else {
        ch = adoptOrphanChannel(channelId, payload, frame);
        if (!ch) return;
      }
    }

    framesHandled += 1;
    ch.lineBuf += payload;
    if (ch.lineBuf.length > 4_194_304 && !ch.lineBuf.includes('\n')) {
      // Pathological oversized frame without newline: forward directly and reset buffer.
      const raw = ch.lineBuf;
      ch.lineBuf = '';
      writeToBackendStdin(ch.backend, channelId, raw);
      return;
    }
    let nl = ch.lineBuf.indexOf('\n');
    while (nl >= 0) {
      const line = ch.lineBuf.slice(0, nl).replace(/\r$/, '');
      ch.lineBuf = ch.lineBuf.slice(nl + 1);
      nl = ch.lineBuf.indexOf('\n');
      dispatchJsonRpcLine(ch, line);
      if (!channels.has(channelId)) break;
    }
  }

  function handleClose(frame) {
    const channelId = typeof frame?.channelId === 'string' && frame.channelId
      ? frame.channelId
      : (typeof frame?.connId === 'string' ? frame.connId : '');
    if (!channelId) return;
    rejectedChannels.delete(channelId);
    detachChannel(channelId, frame?.reason || 'remote_closed', false);
  }

  function onPush(frame) {
    if (!frame || typeof frame !== 'object' || closedAll) return false;
    const kind = frame.t || frame.type;
    if (kind === 'mcp.open') {
      handleOpen(frame);
      return true;
    }
    if (kind === 'mcp.frame') {
      handleFrame(frame);
      return true;
    }
    if (kind === 'mcp.close') {
      handleClose(frame);
      return true;
    }
    if (kind === 'transport.close' || kind === 'transport.end' || kind === 'transport.error' || kind === 'mux.close') {
      closeAll(frame.reason || kind);
      return true;
    }
    return false;
  }

  let detachTransportListeners = null;

  function closeAll(reason = 'lead_exited') {
    if (closedAll) return;
    closedAll = true;
    if (detachTransportListeners) {
      try { detachTransportListeners(); } catch {}
      detachTransportListeners = null;
    }
    for (const channelId of [...channels.keys()]) {
      detachChannel(channelId, reason, false);
    }
    const allToReap = new Set(allLiveBackends);
    for (const b of sharedBackends.values()) allToReap.add(b);
    for (const arr of idleFleetBackends.values()) {
      for (const b of arr) allToReap.add(b);
    }
    for (const backend of allToReap) {
      killBackendProcess(backend);
    }
    sharedBackends.clear();
    idleFleetBackends.clear();
    rejectedChannels.clear();
  }

  async function waitForReap(timeoutMs = 2000) {
    const deadline = performance.now() + Math.max(50, timeoutMs);
    while (pendingReaps.size > 0 && performance.now() < deadline) {
      await Promise.race([
        Promise.allSettled([...pendingReaps]),
        new Promise((r) => setTimeout(r, Math.max(10, deadline - performance.now()))),
      ]);
    }
    return pendingReaps.size === 0;
  }

  // Bind optional AbortSignal and transport EventEmitter/Stream lifecycle hooks
  {
    const cleanups = [];
    if (signal && typeof signal === 'object') {
      if (signal.aborted) {
        closeAll('transport_aborted');
      } else if (typeof signal.addEventListener === 'function') {
        const onAbort = () => closeAll('transport_aborted');
        signal.addEventListener('abort', onAbort, { once: true });
        cleanups.push(() => signal.removeEventListener?.('abort', onAbort));
      }
    }
    if (transport && typeof transport.on === 'function') {
      const onClosed = () => closeAll('transport_closed');
      const onEnded = () => closeAll('transport_ended');
      const onErr = () => closeAll('transport_error');
      transport.on('close', onClosed);
      transport.on('end', onEnded);
      transport.on('error', onErr);
      cleanups.push(() => {
        transport.off?.('close', onClosed);
        transport.off?.('end', onEnded);
        transport.off?.('error', onErr);
        transport.removeListener?.('close', onClosed);
        transport.removeListener?.('end', onEnded);
        transport.removeListener?.('error', onErr);
      });
    }
    if (cleanups.length > 0) {
      detachTransportListeners = () => {
        for (const fn of cleanups) {
          try { fn(); } catch {}
        }
      };
    }
  }

  return Object.freeze({
    onPush,
    closeAll,
    waitForReap,
    activeCount: () => channels.size,
    stats: () => ({
      spawnedCount,
      reusedCount,
      crashedCount,
      recoveredCount,
      adoptedCount,
      framesHandled,
      memoizedHandshakes,
      coalescedHandshakes,
      activeChannels: channels.size,
      warmBackends: allLiveBackends.size,
      pendingReaps: pendingReaps.size,
    }),
  });
}
