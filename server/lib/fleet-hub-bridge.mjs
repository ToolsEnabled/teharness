/**
 * fleet-hub-bridge.mjs — First-Class Fleet V6 Hub + FRA / ToolsEnabled Connect Bridge for TEHarness.
 *
 * Responsibilities:
 *   - Manages a dedicated per-instance Fleet V6 Hub (`fleetV6.js hub run`) under `<stateDir>/fleet`.
 *   - Dynamically reconciles `<stateDir>/computers.json` (mode 0600) with FRA / ToolsEnabled Connect
 *     (`TEHARNESS_CONNECT_BROKER_URL` + `TEHARNESS_CONNECT_TOKEN_FILE`) so connected workstations
 *     (including Windows `win32` and Linux peers with `allowWorkers !== false`) execute Fleet workers
 *     while thin-client devices (`allowWorkers: false`) are strictly excluded.
 *   - Enforces Fleet contract review (`fleet.contract.review` openPoints === 0) prior to contract submission.
 *   - Generates per-lead 0600 MCP catalogs attaching `fleet`, `tevault`, `toolsengine`, and `telogins`
 *     alongside any operator-configured MCP servers.
 */
import { agentServers } from './operator-mcp.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { replacePrivateFile, parseLocalJson } from './local-json.mjs';
import { setConnectedComputerAllowWorkers } from './connected-computers.mjs';
import { derivedPairComputerId } from '../vendor/fleet/connected-computer/guest-connected-work.mjs';
import { defaultHome as defaultTevaultHome } from '../vendor/connectors/tevault/src/store.js';

export { derivedPairComputerId };

const execFileAsync = promisify(execFile);

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
export const BUNDLED_FLEET_CLI = path.resolve(LIB_DIR, '../vendor/fleet/runtime/bin/fleetV6.js');
export const BUNDLED_GUEST_CONNECTED_WORK = path.resolve(LIB_DIR, '../vendor/fleet/connected-computer/guest-connected-work.mjs');
export const BUNDLED_TEHARNESS_CLI = path.resolve(LIB_DIR, '../../bin/teharness.mjs');
export const DEFAULT_TREE_KEY = 'teaa';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);
const TERMINAL_CONTRACT_STATUSES = new Set(['completed', 'verified', 'failed', 'cancelled']);
const CONTRACT_INSPECT_TTL_MS = 5_000;
const OPTIONS_CACHE_TTL_MS = 10_000;
const RECONCILE_FRESH_MS = 2_000;
const CONTRACT_INSPECT_CONCURRENCY = 4;
const TRANSIENT_LOG_WINDOW_MS = 60_000;

async function mapWithConcurrency(items, concurrency, worker) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return [];
  const results = new Array(list.length);
  let cursor = 0;
  const slots = Math.max(1, Math.min(concurrency, list.length));
  await Promise.all(Array.from({ length: slots }, async () => {
    while (cursor < list.length) {
      const idx = cursor++;
      results[idx] = await worker(list[idx], idx);
    }
  }));
  return results;
}

export function createRateLimitedHubLogger(logFile, { windowMs = TRANSIENT_LOG_WINDOW_MS, now = () => Date.now() } = {}) {
  const seen = new Map();
  let logFd = null;
  let closed = false;
  let partialOut = '';
  let partialErr = '';

  function ensureFd() {
    if (closed) return null;
    if (logFd === null) {
      try {
        logFd = fs.openSync(logFile, 'a', 0o600);
      } catch {
        return null;
      }
    }
    return logFd;
  }

  function writeRaw(line) {
    const fd = ensureFd();
    if (fd === null) return;
    try { fs.writeSync(fd, `${line}\n`); } catch {}
  }

  function transientKey(line) {
    if (!line) return null;
    if (/FLEET_V5_COMPUTER_UNREACHABLE/.test(line)) {
      const comp = line.match(/"computerId"\s*:\s*"([^"]+)"/)?.[1] || 'peer';
      const op = line.match(/"op"\s*:\s*"([^"]+)"/)?.[1] || 'relay';
      return `unreachable:${op}:${comp}`;
    }
    if (/\[Fleet\]\s+routed-events.*"op"\s*:\s*"relay-(?:scan-)?failed"/.test(line)) {
      const code = line.match(/"code"\s*:\s*"([^"]+)"/)?.[1] || 'ERR';
      const comp = line.match(/"computerId"\s*:\s*"([^"]+)"/)?.[1] || 'scan';
      return `relay-failed:${code}:${comp}`;
    }
    return null;
  }

  function writeLine(line) {
    const key = transientKey(line);
    if (!key) {
      writeRaw(line);
      return;
    }
    const ts = now();
    const prev = seen.get(key);
    if (!prev || (ts - prev.lastLoggedAt) >= windowMs) {
      if (prev && prev.suppressed > 0) {
        writeRaw(`[teharness] suppressed ${prev.suppressed} repeated ${key} log line(s) over ${Math.round((ts - prev.lastLoggedAt) / 1000)}s`);
      }
      seen.set(key, { lastLoggedAt: ts, suppressed: 0 });
      writeRaw(line);
      return;
    }
    prev.suppressed += 1;
  }

  function pushChunk(which, chunk) {
    const text = (which === 'err' ? partialErr : partialOut) + String(chunk || '');
    const parts = text.split(/\r?\n/);
    const rem = parts.pop() ?? '';
    if (which === 'err') partialErr = rem;
    else partialOut = rem;
    for (const line of parts) {
      if (line.length) writeLine(line);
    }
  }

  function close() {
    if (closed) return;
    if (partialOut) { writeLine(partialOut); partialOut = ''; }
    if (partialErr) { writeLine(partialErr); partialErr = ''; }
    for (const [key, entry] of seen.entries()) {
      if (entry.suppressed > 0) {
        writeRaw(`[teharness] suppressed ${entry.suppressed} repeated ${key} log line(s) before shutdown`);
      }
    }
    seen.clear();
    closed = true;
    const fd = logFd;
    logFd = null;
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }

  return {
    writeLine,
    attach(proc) {
      if (!proc) return;
      proc.stdout?.on('data', (d) => pushChunk('out', d));
      proc.stderr?.on('data', (d) => pushChunk('err', d));
      proc.once('exit', () => close());
    },
    close,
  };
}

function legacyPairComputerId(pairId) {
  return 'device-' + crypto.createHash('sha256').update(`tesi-connect-computer:v1:${pairId}`).digest('hex').slice(0, 24);
}

export function sanitizeLocalComputerId(rawName = os.hostname()) {
  const cleaned = String(rawName || 'local-host')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (cleaned.length > 63) {
    const suffix = crypto.createHash('sha256').update(cleaned).digest('hex').slice(0, 16);
    return cleaned.slice(0, 46) + '-' + suffix;
  }
  return cleaned || 'local-host';
}

// Fleet accepts an actor only when it has a description for that provider (claude, codex, gemini,
// grok, opencode, pi) or `local`. Antigravity runs Google's Gemini models and Fleet's name for that
// provider is `gemini`; with `agy` the lead's Fleet connection exited at start and the lead had no
// Fleet tools at all.
export function mapLeadProviderToFleetActor(provider) {
  const p = String(provider || '').toLowerCase();
  if (p === 'claude') return 'claude';
  if (p === 'grok') return 'grok';
  if (p === 'antigravity') return 'gemini';
  return 'codex';
}

function inferPeerPlatform(row) {
  const explicit = row?.platform || row?.resources?.host?.platform;
  if (explicit === 'win32' || explicit === 'windows') return 'win32';
  if (explicit === 'darwin' || explicit === 'macos') return 'darwin';
  if (explicit === 'linux') return 'linux';
  if (typeof row?.folder === 'string' && /^[A-Za-z]:[\\/]/.test(row.folder)) return 'win32';
  return 'linux';
}

export function buildComputersRegistryObject({
  localComputerId,
  localComputerAliases = [],
  fleetStateRoot,
  connectRows = [],
  brokerUrl = '',
  tokenFile = '',
  guestWorkScript = BUNDLED_GUEST_CONNECTED_WORK,
  nodePath = process.execPath,
  existingComputers = [],
  memoryFloorBytes = 4 * 1024 * 1024 * 1024,
  localAllowWorkers = true,
  workerOverrides = null,
  strictDescriptors = false,
}) {
  const localAliasSet = new Set(
    [
      localComputerId,
      sanitizeLocalComputerId(os.hostname()),
      ...(Array.isArray(localComputerAliases) ? localComputerAliases.map((v) => sanitizeLocalComputerId(v)) : []),
    ].filter(Boolean)
  );
  const byId = new Map();
  const priorByPair = new Map();
  byId.set(localComputerId, {
    computerId: localComputerId,
    ...(localAllowWorkers === false ? { allowWorkers: false } : {}),
  });

  for (const prev of Array.isArray(existingComputers) ? existingComputers : []) {
    if (prev && typeof prev.computerId === 'string' && prev.computerId !== localComputerId) {
      // Drop bare former-local rows and local-alias rows without a remote pair,
      // which otherwise crash fleet-computer-registry validation with FLEET_COMPUTERS_CONFIG_INVALID.
      const isBareFormerLocal = !prev.connectedPairId && !prev.probe && !prev.dispatch
        && !prev.label && !prev.platform && !prev.folder && prev.enrolled === undefined;
      const isLocalAliasWithoutPair = !prev.connectedPairId && localAliasSet.has(sanitizeLocalComputerId(prev.computerId));
      if (isBareFormerLocal || isLocalAliasWithoutPair) continue;
      const nextPrev = { ...prev };
      const prevOverride = workerOverrides && (
        (nextPrev.connectedPairId && typeof workerOverrides[nextPrev.connectedPairId] === 'boolean' ? workerOverrides[nextPrev.connectedPairId] : undefined)
        ?? (typeof workerOverrides[nextPrev.computerId] === 'boolean' ? workerOverrides[nextPrev.computerId] : undefined)
      );
      if (typeof prevOverride === 'boolean') {
        if (prevOverride) {
          delete nextPrev.allowWorkers;
          if (!nextPrev.dispatch && nextPrev.connectedPairId && brokerUrl && tokenFile) {
            nextPrev.dispatch = {
              kind: 'json-stdio',
              command: nodePath,
              args: [guestWorkScript, '--pair', nextPrev.connectedPairId, '--broker', brokerUrl, '--token-file', tokenFile, '--dispatch'],
              timeoutMs: 620000,
            };
          }
        } else {
          nextPrev.allowWorkers = false;
          delete nextPrev.dispatch;
        }
      }
      byId.set(nextPrev.computerId, nextPrev);
      if (nextPrev.connectedPairId && nextPrev.computerId !== legacyPairComputerId(nextPrev.connectedPairId)) {
        priorByPair.set(nextPrev.connectedPairId, nextPrev.computerId);
      }
    }
  }

  for (const row of Array.isArray(connectRows) ? connectRows : []) {
    if (!row || typeof row.pairId !== 'string' || !/^pair-[A-Za-z0-9_-]+$/.test(row.pairId)) continue;
    const explicitId = typeof row.computerId === 'string' ? row.computerId.trim() : '';
    const computerId = explicitId || priorByPair.get(row.pairId) || derivedPairComputerId(row.pairId) || legacyPairComputerId(row.pairId);
    if (!computerId || computerId === localComputerId) continue;
    const current = byId.get(computerId);
    if (current && current.connectedPairId !== row.pairId) continue;
    const legacyId = legacyPairComputerId(row.pairId);
    if (legacyId !== computerId && byId.get(legacyId)?.connectedPairId === row.pairId) {
      byId.delete(legacyId);
    }
    const rowOverride = workerOverrides && (
      typeof workerOverrides[row.pairId] === 'boolean' ? workerOverrides[row.pairId] :
        (typeof workerOverrides[computerId] === 'boolean' ? workerOverrides[computerId] : undefined)
    );
    const allowWorkers = typeof rowOverride === 'boolean'
      ? rowOverride
      : (row.allowWorkers !== false && row.workAllowed !== false);
    const platform = inferPeerPlatform(row);
    const entry = {
      computerId,
      connectedPairId: row.pairId,
      enrolled: true,
      platform,
    };
    if (typeof row.name === 'string' && row.name.trim()) entry.label = row.name.trim();
    if (typeof row.folder === 'string' && row.folder.trim()) entry.folder = row.folder.trim();
    if (typeof row.runtimeRevision === 'string' && row.runtimeRevision.trim()) {
      entry.runtimeRevision = row.runtimeRevision.trim();
    }
    if (!allowWorkers) {
      entry.allowWorkers = false;
    }
    if (brokerUrl && tokenFile) {
      entry.probe = {
        kind: 'json-stdio',
        command: nodePath,
        args: [guestWorkScript, '--pair', row.pairId, '--broker', brokerUrl, '--token-file', tokenFile, '--probe'],
      };
      if (allowWorkers) {
        entry.dispatch = {
          kind: 'json-stdio',
          command: nodePath,
          args: [guestWorkScript, '--pair', row.pairId, '--broker', brokerUrl, '--token-file', tokenFile, '--dispatch'],
          timeoutMs: 620000,
        };
      }
    }
    byId.set(computerId, entry);
  }

  // Enforce Fleet V5/V6 computer-registry invariants when building a live runtime registry
  // (strictDescriptors or brokerUrl present): every non-local enrolled worker-eligible entry
  // MUST carry both probe and dispatch descriptors so fleet-computer-registry never rejects it.
  if (strictDescriptors) for (const [id, entry] of [...byId.entries()]) {
    if (id === localComputerId) continue;
    const enrolled = entry.enrolled !== false;
    const allowWorkers = entry.allowWorkers !== false;
    if (enrolled && allowWorkers) {
      if (!entry.probe && entry.connectedPairId && brokerUrl && tokenFile) {
        entry.probe = {
          kind: 'json-stdio',
          command: nodePath,
          args: [guestWorkScript, '--pair', entry.connectedPairId, '--broker', brokerUrl, '--token-file', tokenFile, '--probe'],
        };
      }
      if (!entry.dispatch && entry.connectedPairId && brokerUrl && tokenFile) {
        entry.dispatch = {
          kind: 'json-stdio',
          command: nodePath,
          args: [guestWorkScript, '--pair', entry.connectedPairId, '--broker', brokerUrl, '--token-file', tokenFile, '--dispatch'],
          timeoutMs: 620000,
        };
      }
      if (!entry.probe || !entry.dispatch) {
        if (!entry.connectedPairId) {
          byId.delete(id);
        } else {
          entry.allowWorkers = false;
          delete entry.dispatch;
        }
      }
    }
  }

  return {
    version: 1,
    localComputerId,
    fleetStateRoot,
    memoryFloorBytes,
    computers: [...byId.values()],
  };
}

export function createFleetHubBridge({
  stateDir,
  accessPath = (p) => p,
  workspaceDir = process.cwd(),
  connectConfig = {},
  enabled = false,
  fleetCli = BUNDLED_FLEET_CLI,
  guestWorkScript = BUNDLED_GUEST_CONNECTED_WORK,
  teharnessCli = BUNDLED_TEHARNESS_CLI,
  nodePath = process.execPath,
  treeKey = DEFAULT_TREE_KEY,
  fetchImpl = fetch,
  operatorMcpConfigFile = process.env.TEHARNESS_OPERATOR_MCP_CONFIG || process.env.TEHARNESS_MCP_CONFIG || '',
  getTeciStatus = null,
} = {}) {
  const fleetStateRoot = path.join(stateDir, 'fleet');
  const fleetWorkspaceDir = path.join(stateDir, 'fleet-workspace');
  const ownerContextFile = path.join(stateDir, 'fleet-owner.json');
  const computersFile = path.join(stateDir, 'fleet-computers.json');
  const workerPrefsFile = path.join(stateDir, 'fleet-worker-prefs.json');
  const legacyComputersFile = path.join(stateDir, 'computers.json');
  const contractsIndexFile = path.join(stateDir, 'fleet-contracts-index.json');
  const mcpLeadsDir = path.join(stateDir, 'mcp-leads');
  const hubLogFile = path.join(stateDir, 'fleet-hub.log');

  let hubProc = null;
  let hubPid = null;
  let startingPromise = null;
  let stopping = false;
  let lastFraDevices = [];
  let lastFraSyncAt = null;
  let lastFraError = null;
  const peerClisById = new Map();
  const localComputerId = sanitizeLocalComputerId(connectConfig.localName || os.hostname());
  const localComputerAliases = [...new Set([
    localComputerId,
    sanitizeLocalComputerId(os.hostname()),
    connectConfig.localName ? sanitizeLocalComputerId(connectConfig.localName) : '',
    process.env.TEHARNESS_LOCAL_COMPUTER_NAME ? sanitizeLocalComputerId(process.env.TEHARNESS_LOCAL_COMPUTER_NAME) : '',
  ].filter(Boolean))];
  const localAliasSet = new Set(localComputerAliases);
  let hubLogger = null;
  let lastFraSyncMs = 0;
  let reconcileInFlight = null;
  const contractInspectCache = new Map();
  const detailedStatusInFlight = new Map();
  let optionsCache = { fetchedAt: 0, data: null };

  function readWorkerPrefs() {
    try {
      const parsed = parseLocalJson(fs.readFileSync(accessPath(workerPrefsFile)));
      const overrides = {};
      if (parsed?.overrides && typeof parsed.overrides === 'object' && !Array.isArray(parsed.overrides)) {
        for (const [k, v] of Object.entries(parsed.overrides)) {
          if (typeof v === 'boolean' && typeof k === 'string' && k.trim()) overrides[k] = v;
        }
      }
      return {
        localAllowWorkers: parsed?.localAllowWorkers !== false,
        overrides,
      };
    } catch {
      return { localAllowWorkers: true, overrides: {} };
    }
  }

  let workerPrefs = readWorkerPrefs();

  function saveWorkerPrefs(next) {
    workerPrefs = {
      localAllowWorkers: next?.localAllowWorkers !== false,
      overrides: { ...(next?.overrides || {}) },
    };
    replacePrivateFile(workerPrefsFile, JSON.stringify({ version: 1, ...workerPrefs }, null, 2) + '\n', accessPath);
  }

  function unwrapContractRecord(data) {
    if (!data || typeof data !== 'object') return null;
    if (data.contract && typeof data.contract === 'object' && typeof data.contract.contractId === 'string' && typeof data.contract.status === 'string') {
      return data.contract;
    }
    if (typeof data.contractId === 'string' || typeof data.status === 'string') return data;
    return data;
  }

  function readTrackedContracts() {
    try {
      const data = parseLocalJson(fs.readFileSync(accessPath(contractsIndexFile)));
      return Array.isArray(data?.contracts) ? data.contracts : [];
    } catch {
      return [];
    }
  }

  function invalidateContractCache(contractId, idempotencyKey) {
    if (contractId) contractInspectCache.delete(`cid:${contractId}`);
    if (idempotencyKey) contractInspectCache.delete(`key:${idempotencyKey}`);
  }

  function recordTrackedContract(entry) {
    invalidateContractCache(entry?.contractId, entry?.idempotencyKey);
    const list = readTrackedContracts().filter((c) => c.idempotencyKey !== entry.idempotencyKey && c.contractId !== entry.contractId);
    list.unshift({ ...entry, recordedAt: new Date().toISOString() });
    replacePrivateFile(contractsIndexFile, JSON.stringify({ contracts: list.slice(0, 100) }, null, 2) + '\n', accessPath);
  }

  function loadSeedComputers() {
    const seedPath = process.env.TOOLSENABLED_COMPUTERS_CONFIG;
    for (const candidate of [computersFile, seedPath, legacyComputersFile]) {
      if (!candidate || !path.isAbsolute(candidate) || !fs.existsSync(candidate)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
        if (!Array.isArray(parsed?.computers)) continue;
        if (candidate === legacyComputersFile && typeof parsed.localComputerId !== 'string') continue;
        const prevLocal = typeof parsed.localComputerId === 'string' ? sanitizeLocalComputerId(parsed.localComputerId) : null;
        return parsed.computers.filter((c) => {
          if (!c || typeof c.computerId !== 'string') return false;
          const normId = sanitizeLocalComputerId(c.computerId);
          if (!c.connectedPairId && ((prevLocal && normId === prevLocal) || localAliasSet.has(normId))) {
            return false;
          }
          if (!c.connectedPairId && !c.probe && !c.dispatch) {
            return false;
          }
          return true;
        });
      } catch {
        // ignore unreadable seed
      }
    }
    return [];
  }

  async function queryFraBrokerRaw() {
    const { brokerUrl, tokenFile, workspaceId } = connectConfig || {};
    if (!brokerUrl || !tokenFile) {
      return { configured: false, rows: [] };
    }
    const origin = new URL(brokerUrl);
    if (origin.protocol !== 'http:' || !LOOPBACK_HOSTS.has(origin.hostname) || !path.isAbsolute(tokenFile)) {
      throw new Error('Invalid FRA Connect broker configuration');
    }
    const token = (await fsp.readFile(tokenFile, 'utf8')).trim();
    if (!token || /\s/.test(token)) throw new Error('Invalid FRA Connect broker token');
    const body = { op: 'status' };
    if (workspaceId && /^[A-Za-z0-9_-]{1,80}$/.test(workspaceId)) body.spaceId = workspaceId;
    const response = await fetchImpl(new URL('/v1/device/call', origin), {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`FRA Connect broker HTTP ${response.status}`);
    }
    const result = await response.json();
    if (result?.ok !== true || !Array.isArray(result.value?.computers)) {
      throw new Error('Invalid FRA Connect broker status payload');
    }
    return { configured: true, rows: result.value.computers, brokerUrl: origin.href, tokenFile };
  }

  async function reconcileFraComputers() {
    workerPrefs = readWorkerPrefs();
    const existing = loadSeedComputers();
    let fraRows = [];
    let brokerHref = connectConfig?.brokerUrl || '';
    let tokFile = connectConfig?.tokenFile || '';
    try {
      const res = await queryFraBrokerRaw();
      if (res.configured) {
        fraRows = res.rows;
        brokerHref = res.brokerUrl;
        tokFile = res.tokenFile;
      }
      lastFraError = null;
    } catch (err) {
      lastFraError = err.message;
    }

    const fraByPair = new Map();
    for (const row of fraRows) {
      if (row?.pairId) fraByPair.set(row.pairId, row);
    }

    const reg = buildComputersRegistryObject({
      localComputerId,
      localComputerAliases,
      fleetStateRoot,
      connectRows: fraRows,
      brokerUrl: brokerHref,
      tokenFile: tokFile,
      guestWorkScript,
      nodePath,
      existingComputers: existing,
      localAllowWorkers: workerPrefs.localAllowWorkers !== false,
      workerOverrides: workerPrefs.overrides,
      strictDescriptors: true,
    });

    const serialized = JSON.stringify(reg, null, 2) + '\n';
    let current = '';
    try { current = fs.readFileSync(computersFile, 'utf8'); } catch {}
    if (current !== serialized) {
      replacePrivateFile(computersFile, serialized, accessPath);
    }
    lastFraDevices = reg.computers.map((c) => {
      const isLocal = c.computerId === localComputerId;
      const fraRow = c.connectedPairId ? fraByPair.get(c.connectedPairId) : null;
      const hasOverride = !isLocal && (
        (c.connectedPairId && typeof workerPrefs.overrides[c.connectedPairId] === 'boolean') ||
        typeof workerPrefs.overrides[c.computerId] === 'boolean'
      );
      const policyAllowWorkers = isLocal
        ? workerPrefs.localAllowWorkers !== false
        : hasOverride
          ? (c.connectedPairId && typeof workerPrefs.overrides[c.connectedPairId] === 'boolean'
            ? workerPrefs.overrides[c.connectedPairId]
            : workerPrefs.overrides[c.computerId])
          : (fraRow ? fraRow.allowWorkers !== false : c.allowWorkers !== false);
      const deviceWorkAllowed = isLocal
        ? workerPrefs.localAllowWorkers !== false
        : (fraRow ? fraRow.workAllowed === true : c.allowWorkers !== false);
      const knownClis = (c.connectedPairId && peerClisById.get(c.connectedPairId))
        || peerClisById.get(c.computerId)
        || null;
      return {
        computerId: c.computerId,
        connectedPairId: c.connectedPairId || null,
        label: c.label || (isLocal ? (connectConfig?.localName || os.hostname()) : c.computerId),
        platform: c.platform || (isLocal ? process.platform : 'linux'),
        folder: c.folder || (isLocal ? workspaceDir : null),
        allowWorkers: c.allowWorkers !== false,
        policyAllowWorkers,
        deviceWorkAllowed,
        status: isLocal ? 'connected' : (fraRow?.state || 'connected'),
        transport: isLocal ? 'local' : 'FRA / ToolsEnabled Connect',
        ...(Array.isArray(knownClis) && knownClis.length ? { clis: [...knownClis] } : {}),
      };
    });
    lastFraSyncMs = Date.now();
    lastFraSyncAt = new Date(lastFraSyncMs).toISOString();
    return { computersFile, computers: lastFraDevices, fraError: lastFraError };
  }

  async function setComputerAllowWorkers({ computerId = '', pairId = '', allowWorkers }) {
    if (typeof allowWorkers !== 'boolean') {
      return { ok: false, status: 400, error: 'invalid_allow_workers', message: 'allowWorkers must be true or false.' };
    }
    if (!lastFraDevices.length) {
      await reconcileFraComputers();
    }
    const rawCompId = String(computerId || '').trim();
    const rawPairId = String(pairId || '').trim();
    const isLocal = rawCompId === 'local' || rawCompId === localComputerId;
    if (isLocal) {
      saveWorkerPrefs({ ...workerPrefs, localAllowWorkers: allowWorkers });
      await reconcileFraComputers();
      return {
        ok: true,
        computerId: localComputerId,
        pairId: null,
        isLocal: true,
        allowWorkers,
        effectiveAllowWorkers: allowWorkers,
        policyAllowWorkers: allowWorkers,
        deviceWorkAllowed: allowWorkers,
        brokerUpdated: false,
        computers: lastFraDevices,
        fleet: getQuickSummary(),
      };
    }

    const matched = lastFraDevices.find((d) =>
      (rawPairId && d.connectedPairId === rawPairId) ||
      (rawCompId && (d.computerId === rawCompId || d.connectedPairId === rawCompId))
    );
    const resolvedPairId = (rawPairId.startsWith('pair-') ? rawPairId : '')
      || (rawCompId.startsWith('pair-') ? rawCompId : '')
      || matched?.connectedPairId
      || null;
    const resolvedComputerId = matched?.computerId
      || (rawCompId && !rawCompId.startsWith('pair-') ? rawCompId : '')
      || (resolvedPairId ? derivedPairComputerId(resolvedPairId) : null);

    if (!matched && !resolvedPairId) {
      return { ok: false, status: 404, error: 'computer_not_found', message: 'Computer was not found in Fleet or Connected Computers.' };
    }

    let brokerUpdated = false;
    if (resolvedPairId && connectConfig?.brokerUrl && connectConfig?.tokenFile) {
      const brokerRes = await setConnectedComputerAllowWorkers(connectConfig, resolvedPairId, allowWorkers, { fetchImpl });
      if (brokerRes.ok) {
        brokerUpdated = true;
        const nextOverrides = { ...workerPrefs.overrides };
        delete nextOverrides[resolvedPairId];
        if (resolvedComputerId) delete nextOverrides[resolvedComputerId];
        saveWorkerPrefs({ ...workerPrefs, overrides: nextOverrides });
      } else if (brokerRes.unsupported) {
        const nextOverrides = { ...workerPrefs.overrides, [resolvedPairId]: allowWorkers };
        saveWorkerPrefs({ ...workerPrefs, overrides: nextOverrides });
      } else {
        return brokerRes;
      }
    } else {
      const key = resolvedPairId || resolvedComputerId;
      const nextOverrides = { ...workerPrefs.overrides, [key]: allowWorkers };
      saveWorkerPrefs({ ...workerPrefs, overrides: nextOverrides });
    }

    await reconcileFraComputers();
    const updated = lastFraDevices.find((d) =>
      (resolvedPairId && d.connectedPairId === resolvedPairId) ||
      (resolvedComputerId && d.computerId === resolvedComputerId)
    );
    return {
      ok: true,
      computerId: updated?.computerId || resolvedComputerId,
      pairId: updated?.connectedPairId || resolvedPairId,
      isLocal: false,
      allowWorkers,
      effectiveAllowWorkers: updated ? updated.allowWorkers : allowWorkers,
      policyAllowWorkers: updated ? updated.policyAllowWorkers : allowWorkers,
      deviceWorkAllowed: updated ? updated.deviceWorkAllowed : true,
      brokerUpdated,
      computers: lastFraDevices,
      fleet: getQuickSummary(),
    };
  }

  function hubChildEnv() {
    const env = {
      ...process.env,
      FLEET_AUTOMATIC_MODEL_SELECTION: process.env.FLEET_AUTOMATIC_MODEL_SELECTION || '1',
      FLEET_ROUTED_EVENT_RELAY: process.env.FLEET_ROUTED_EVENT_RELAY || '1',
      TOOLSENABLED_COMPUTERS_CONFIG: computersFile,
    };
    return env;
  }

  async function runFleetAdminCmd(args, { input = null, timeoutMs = 45000, cli = fleetCli, node = nodePath } = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn(node, [cli, ...args], {
        env: hubChildEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        reject(new Error(`Fleet command timed out after ${timeoutMs}ms: ${args.join(' ')}`));
      }, timeoutMs);
      child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
      child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
      child.once('error', (err) => { clearTimeout(timer); reject(err); });
      child.once('close', (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() });
      });
      // A child that exits before reading its input makes this write fail asynchronously (EPIPE);
      // without a listener that error would crash the hub. The close/error handlers report the outcome.
      child.stdin?.on('error', () => {});
      if (input !== null) child.stdin.write(input);
      child.stdin.end();
    });
  }

  function sameFile(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
    if (path.resolve(a) === path.resolve(b)) return true;
    try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return false; }
  }

  async function hubServing(runtime = {}) {
    const st = await runFleetAdminCmd([
      'hub', 'status',
      '--state-root', fleetStateRoot,
      '--actor', 'codex',
      '--tree-key', treeKey,
    ], { timeoutMs: 5000, ...runtime });
    return st.code === 0;
  }

  function fleetOutput(res) {
    return [res.stdout, res.stderr].join('\n').split('\n')
      .filter(line => line.trim() && !/ExperimentalWarning|--trace-warnings/.test(line)).join(' | ').slice(-600);
  }

  // An upgrade installs the bundled runtime at a new path. Fleet refuses to start a
  // hub whose host record names another runtime, so move the record with Fleet's own
  // rebind. Only when no hub serves this state: rebind requires quiescent state.
  async function rebindIfRuntimeMoved() {
    let record;
    try {
      record = JSON.parse(fs.readFileSync(path.join(fleetStateRoot, 'host-mode.json'), 'utf8'));
    } catch {
      return false;
    }
    const bundledRoot = path.dirname(path.dirname(fleetCli));
    if (sameFile(record?.installRoot, bundledRoot) && sameFile(record?.nodePath, nodePath)) return false;
    // A hub started by the recorded runtime answers only to that runtime.
    const recordedCli = typeof record?.installRoot === 'string' ? path.join(record.installRoot, 'bin', path.basename(fleetCli)) : '';
    const recordedNode = typeof record?.nodePath === 'string' && fs.existsSync(record.nodePath) ? record.nodePath : nodePath;
    if (await hubServing()) return false;
    if (recordedCli && fs.existsSync(recordedCli) && await hubServing({ cli: recordedCli, node: recordedNode })) {
      throw new Error(`Fleet state is served by a hub from another runtime (${record.installRoot}); `
        + 'stop that hub through Fleet before this release starts it.');
    }
    const res = await runFleetAdminCmd(['rebind', '--state-root', fleetStateRoot], { timeoutMs: 30000 });
    if (res.code !== 0) {
      throw new Error(`Fleet rebind to ${bundledRoot} failed (${res.code}): ${fleetOutput(res)}`);
    }
    return true;
  }

  function hubLogTail() {
    try {
      return fs.readFileSync(hubLogFile, 'utf8').trim().split('\n').slice(-3).join(' | ').slice(-600);
    } catch {
      return '';
    }
  }

  async function ensureStarted() {
    if (!enabled || stopping) return false;
    if (hubProc && hubProc.exitCode === null && fs.existsSync(ownerContextFile)) return true;
    if (startingPromise) return startingPromise;

    startingPromise = (async () => {
      try {
        if (!fs.existsSync(fleetCli)) {
          throw new Error(`Bundled Fleet V6 runtime missing at ${fleetCli}`);
        }
        fs.mkdirSync(fleetWorkspaceDir, { recursive: true, mode: 0o700 });
        await reconcileFraComputers();

        if (!fs.existsSync(path.join(fleetStateRoot, 'host-mode.json'))) {
          const setupRes = await runFleetAdminCmd([
            'setup',
            '--workspace', fleetWorkspaceDir,
            '--state-root', fleetStateRoot,
            '--actor', 'codex',
          ], { timeoutMs: 30000 });
          if (setupRes.code !== 0) {
            throw new Error(`Fleet setup failed (${setupRes.code}): ${setupRes.stderr || setupRes.stdout}`);
          }
        }

        if (!hubProc || hubProc.exitCode !== null) {
          await rebindIfRuntimeMoved();
          if (hubLogger) { hubLogger.close(); hubLogger = null; }
          hubLogger = createRateLimitedHubLogger(hubLogFile);
          hubProc = spawn(nodePath, [
            fleetCli, 'hub', 'run',
            '--state-root', fleetStateRoot,
            '--actor', 'codex',
            '--tree-key', treeKey,
          ], {
            env: hubChildEnv(),
            stdio: ['ignore', 'pipe', 'pipe'],
            shell: false,
            windowsHide: true,
          });
          hubLogger.attach(hubProc);
          hubPid = hubProc.pid || null;
          hubProc.once('exit', () => {
            hubPid = null;
          });
          // Wait for socket readiness (fail fast if the child exits early; tolerate slow boot under host load)
          let serving = false;
          for (let attempt = 0; attempt < 40; attempt++) {
            if (hubProc.exitCode !== null) break;
            await new Promise((r) => setTimeout(r, 120));
            if (hubProc.exitCode !== null) break;
            if (await hubServing()) { serving = true; break; }
          }
          // A hub that exited is not started; report it instead of claiming success.
          if (!serving && hubProc.exitCode !== null) {
            throw new Error(`Fleet hub exited (${hubProc.exitCode}) before it was ready: ${hubLogTail()}`);
          }
        }

        if (!fs.existsSync(ownerContextFile)) {
          const ownRes = await runFleetAdminCmd([
            'owner', 'create',
            '--owner-context', ownerContextFile,
            '--state-root', fleetStateRoot,
            '--actor', 'codex',
            '--tree-key', treeKey,
          ], { timeoutMs: 15000 });
          if (ownRes.code !== 0 && !fs.existsSync(ownerContextFile)) {
            throw new Error(`Fleet owner context creation failed: ${ownRes.stderr || ownRes.stdout}`);
          }
        }
        return true;
      } finally {
        startingPromise = null;
      }
    })();

    return startingPromise;
  }

  async function callTool(toolName, args = {}, { timeoutSec = 90 } = {}) {
    await ensureStarted();
    const coordName = `th-${crypto.randomBytes(4).toString('hex')}`;
    const res = await runFleetAdminCmd([
      'call', '--admin',
      '--state-root', fleetStateRoot,
      '--owner-context', ownerContextFile,
      '--actor', 'codex',
      '--name', coordName,
      '--tree-key', treeKey,
      '--timeout', String(timeoutSec),
      toolName, '-',
    ], {
      input: JSON.stringify(args),
      timeoutMs: (timeoutSec + 10) * 1000,
    });
    const lastLine = res.stdout ? res.stdout.splitlines?.()[-1] ?? res.stdout.split(/\r?\n/).pop() : '';
    let parsed = null;
    try {
      parsed = lastLine ? JSON.parse(lastLine) : { error: res.stderr || 'empty_response' };
    } catch {
      parsed = { rawStdout: res.stdout.slice(-800), rawStderr: res.stderr.slice(-800) };
    }
    return { ok: res.code === 0, exitCode: res.code, data: parsed };
  }

  async function reviewContract(contract) {
    return callTool('fleet.contract.review', { contract }, { timeoutSec: 60 });
  }

  async function submitContract({ idempotencyKey, contract, timeoutSec = 180, allowOpenPoints = false }) {
    if (!idempotencyKey || typeof idempotencyKey !== 'string') {
      return { ok: false, exitCode: 2, data: { code: 'INVALID_IDEMPOTENCY_KEY', message: 'idempotencyKey is required.' } };
    }
    // Enforce contract review before submission; raw Fleet contracts require 0 openPoints while
    // conversational Connect lead turns & free-form worker prompts pass allowOpenPoints: true.
    const review = await reviewContract(contract);
    if (!review.ok) return review;
    const openPoints = Array.isArray(review.data?.openPoints) ? review.data.openPoints : [];
    if (!allowOpenPoints && openPoints.length > 0) {
      return {
        ok: false,
        exitCode: 2,
        data: {
          code: 'CONTRACT_REVIEW_OPEN_POINTS',
          message: `Contract has ${openPoints.length} unresolved review point(s); resolve openPoints before submitting.`,
          openPoints,
          review: review.data,
        },
      };
    }
    const sub = await callTool('fleet.contract.submit', { idempotencyKey, contract }, { timeoutSec });
    const c = unwrapContractRecord(sub.data) || {};
    if (sub.ok || c.contractId) {
      recordTrackedContract({
        idempotencyKey,
        contractId: c.contractId || null,
        objective: contract?.objective || '',
        computerId: c.selection?.computerId || contract?.computerId || localComputerId,
        provider: c.selection?.provider || contract?.provider || 'codex',
        model: c.selection?.model || contract?.model || null,
        status: c.status || sub.data?.disposition || 'submitted',
      });
    }
    return sub;
  }

  async function inspectContract({ contractId = '', idempotencyKey = '', timeoutSec = 20 } = {}) {
    const args = contractId
      ? { contractId: String(contractId) }
      : (idempotencyKey ? { idempotencyKey: String(idempotencyKey) } : null);
    if (!args) return { ok: false, exitCode: 2, data: { code: 'MISSING_CONTRACT_ID', message: 'contractId or idempotencyKey is required.' } };
    const out = await callTool('fleet.contract.inspect', args, { timeoutSec });
    if (out.ok && out.data) {
      const d = unwrapContractRecord(out.data);
      if (d?.contractId && d?.status) {
        const list = readTrackedContracts();
        let mutated = false;
        const updated = list.map((item) => {
          if (item.contractId !== d.contractId && (!idempotencyKey || item.idempotencyKey !== idempotencyKey)) return item;
          mutated = true;
          return {
            ...item,
            contractId: d.contractId || item.contractId,
            status: d.status || item.status,
            checkedStatus: d.checkedOutcome?.status || item.checkedStatus || null,
            updatedAt: d.updatedAt || item.updatedAt || item.recordedAt,
          };
        });
        if (mutated) {
          try {
            replacePrivateFile(contractsIndexFile, JSON.stringify({ contracts: updated.slice(0, 100) }, null, 2) + '\n', accessPath);
          } catch {}
        }
      }
    }
    return out;
  }

  async function cancelContract({ contractId = '', reason = 'Stopped by operator', timeoutSec = 20 } = {}) {
    if (!contractId) return { ok: false, exitCode: 2, data: { code: 'MISSING_CONTRACT_ID' } };
    invalidateContractCache(String(contractId), null);
    return callTool('fleet.contract.cancel', { contractId: String(contractId), reason: String(reason || 'Stopped by operator') }, { timeoutSec });
  }

  function recordPeerCapabilities(devices = []) {
    let changed = false;
    for (const d of Array.isArray(devices) ? devices : []) {
      if (!d || !d.id || d.id === 'local' || !Array.isArray(d.clis) || !d.clis.length) continue;
      const clis = [...new Set(d.clis.map((x) => String(x).trim().toLowerCase()).filter(Boolean))];
      if (!clis.length) continue;
      peerClisById.set(d.id, clis);
      for (const row of lastFraDevices) {
        if (row && (row.connectedPairId === d.id || row.computerId === d.id)) {
          if (JSON.stringify(row.clis || []) !== JSON.stringify(clis)) {
            row.clis = clis;
            changed = true;
          }
        }
      }
    }
    return changed;
  }

  function findConnectWorkerComputer(idOrPairId) {
    const q = String(idOrPairId || '').trim();
    if (!q || q === 'local' || q === localComputerId) return null;
    return lastFraDevices.find((d) =>
      d && d.transport !== 'local' && d.computerId !== localComputerId
      && (d.connectedPairId === q || d.computerId === q)
    ) || null;
  }

  function loadOperatorExtraMcps() {
    if (!operatorMcpConfigFile || !path.isAbsolute(operatorMcpConfigFile) || !fs.existsSync(operatorMcpConfigFile)) {
      return {};
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(operatorMcpConfigFile, 'utf8'));
      return parsed?.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)
        ? agentServers(parsed.mcpServers)
        : {};
    } catch {
      return {};
    }
  }

  function ensureLeadMcpCatalog({
    leadId,
    provider,
    cwd,
    mode = 'ACT',
    isolatedVaultDir = null,
    knowledgeScope = null,
    workspaceId = null,
    fencedFolder = null,
    passkeyAllowed = true,
    teciApiEnabled = false,
    teciHubUrl = null,
    teciNodes = 0,
    activationPreset = 'auto',
    fleetEnabled = true,
    microVmPortalSocket = null,
  }) {
    fs.mkdirSync(mcpLeadsDir, { recursive: true, mode: 0o700 });
    const safeId = String(leadId || 'default').replace(/[^A-Za-z0-9_-]/g, '_');
    const catalogPath = path.join(mcpLeadsDir, `${safeId}-${mode.toLowerCase()}.json`);
    const servers = { ...loadOperatorExtraMcps() };
    if (mode !== 'ACT' || fleetEnabled === false) delete servers.fleet;
    if (knowledgeScope?.isolated) {
      delete servers.knowledge;
      const extraStrip = String(process.env.TEHARNESS_ISOLATED_STRIP_MCPS || '')
        .split(',').map((s) => s.trim()).filter(Boolean);
      for (const name of extraStrip) delete servers[name];
    }

    const resolvedCwd = path.resolve(cwd || workspaceDir);
    if (fs.existsSync(teharnessCli)) {
      servers.toolsengine = {
        command: nodePath,
        args: [teharnessCli, 'connector', 'toolsengine', resolvedCwd],
      };
      const hostVaultDir = process.env.TEVAULT_HOME || process.env.TEAA_VAULT_HOME || process.env.TEVAULT_DIR
        || defaultTevaultHome(process.env);
      const effectiveVaultDir = isolatedVaultDir || hostVaultDir;
      const vaultEnv = {
        TEVAULT_HOME: effectiveVaultDir,
        TEAA_VAULT_HOME: effectiveVaultDir,
        TEVAULT_DIR: effectiveVaultDir,
        ...(passkeyAllowed === false ? { TEVAULT_HARDWARE_SECURITY_KEY: '0' } : {}),
      };
      servers.tevault = {
        command: nodePath,
        args: [teharnessCli, 'connector', 'tevault'],
        env: vaultEnv,
      };
      servers.telogins = {
        command: nodePath,
        args: [teharnessCli, 'connector', 'telogins'],
        env: { TEHARNESS_STATE_DIR: stateDir },
      };
      if (knowledgeScope?.isolated && knowledgeScope.configFile) {
        servers.knowledge = {
          command: nodePath,
          args: [teharnessCli, 'connector', 'knowledge', '--config', knowledgeScope.configFile],
          env: {
            TEHARNESS_KNOWLEDGE_ISOLATED: '1',
            TEHARNESS_KNOWLEDGE_CONFIG: knowledgeScope.configFile,
            ...(workspaceId || knowledgeScope.workspaceId
              ? { TEHARNESS_WORKSPACE_ID: String(workspaceId || knowledgeScope.workspaceId) }
              : {}),
          },
        };
      }
      if (teciApiEnabled === true && teciHubUrl) {
        servers.teci = {
          command: nodePath,
          args: [teharnessCli, 'connector', 'teci', resolvedCwd],
          env: {
            TEHARNESS_HUB_URL: String(teciHubUrl),
            TEHARNESS_LEAD_ID: String(leadId || ''),
            TEHARNESS_TECI_CWD: resolvedCwd,
            TEHARNESS_TECI_NODES: String(Number.isSafeInteger(teciNodes) && teciNodes > 0 ? teciNodes : 0),
            TEHARNESS_ACTIVATION_PRESET: String(activationPreset || 'auto'),
          },
        };
      }
      if (microVmPortalSocket && typeof microVmPortalSocket === 'string') {
        servers.microvm = {
          command: nodePath,
          args: [
            teharnessCli, 'connector', 'microvm',
            '--socket', microVmPortalSocket,
            ...(workspaceId ? ['--workspace', String(workspaceId)] : []),
          ],
          env: {
            TEHARNESS_MICROVM_PORTAL_SOCK: microVmPortalSocket,
            ...(workspaceId ? { TEHARNESS_WORKSPACE_ID: String(workspaceId) } : {}),
          },
        };
      }
    }

    if (enabled && mode === 'ACT' && fleetEnabled !== false && fs.existsSync(fleetCli) && fs.existsSync(ownerContextFile)) {
      const actor = mapLeadProviderToFleetActor(provider);
      const fleetEnv = {
        TOOLSENABLED_COMPUTERS_CONFIG: computersFile,
        FLEET_AUTOMATIC_MODEL_SELECTION: '1',
        TEHARNESS_TECI_NODES: String(teciApiEnabled && Number.isSafeInteger(teciNodes) && teciNodes > 0 ? teciNodes : 0),
        TEHARNESS_ACTIVATION_PRESET: String(activationPreset || 'auto'),
      };
      if (knowledgeScope?.isolated && knowledgeScope.configFile) {
        fleetEnv.TEHARNESS_KNOWLEDGE_ISOLATED = '1';
        fleetEnv.TEHARNESS_KNOWLEDGE_CONFIG = knowledgeScope.configFile;
        fleetEnv.TESI_WORKSPACE_SCOPE_JSON = JSON.stringify({
          workspaceId: workspaceId || knowledgeScope.workspaceId || null,
          spaceId: workspaceId || knowledgeScope.workspaceId || null,
          knowledgeScope: knowledgeScope.knowledgeScope,
          ownerKnowledgeAllowed: false,
          ...(fencedFolder ? { fencedFolder } : {}),
        });
      }
      servers.fleet = {
        command: nodePath,
        args: [
          fleetCli, 'serve', '--attach',
          '--state-root', fleetStateRoot,
          '--owner-context', ownerContextFile,
          '--actor', actor,
          '--tree-key', treeKey,
          '--result-view', 'lead',
          '--tool-names', 'underscore',
        ],
        env: fleetEnv,
      };
    }

    const serialized = JSON.stringify({ mcpServers: servers }, null, 2) + '\n';
    let existing = '';
    try { existing = fs.readFileSync(catalogPath, 'utf8'); } catch {}
    if (existing !== serialized) {
      replacePrivateFile(catalogPath, serialized, accessPath);
    }
    return { catalogPath, serverNames: Object.keys(servers) };
  }

  function browserSignInCatalog(leadId, env) {
    fs.mkdirSync(mcpLeadsDir, { recursive: true, mode: 0o700 });
    const safeId = String(leadId).replace(/[^A-Za-z0-9_-]/g, '_');
    const file = path.join(mcpLeadsDir, safeId + '-browser-sign-in.json');
    const command = fileURLToPath(new URL('./browser-sign-in-mcp.mjs', import.meta.url));
    replacePrivateFile(file, JSON.stringify({ mcpServers: { browser: { command: nodePath, args: [command], env } } }), accessPath);
    return file;
  }

  function getQuickSummary() {
    const running = Boolean(hubProc && hubProc.exitCode === null);
    const fraPeers = lastFraDevices.filter((d) => d.computerId !== localComputerId);
    const winPeers = fraPeers.filter((d) => d.platform === 'win32' && d.allowWorkers);
    const teciInfo = typeof getTeciStatus === 'function' ? getTeciStatus() : null;
    return {
      enabled: Boolean(enabled),
      running,
      hubPid,
      treeKey,
      localComputerId,
      fraConfigured: Boolean(connectConfig?.brokerUrl && connectConfig?.tokenFile),
      fraSyncAt: lastFraSyncAt,
      fraError: lastFraError,
      computersCount: lastFraDevices.length || 1,
      remoteWorkerCount: fraPeers.filter((d) => d.allowWorkers).length,
      windowsWorkerCount: winPeers.length,
      computers: lastFraDevices,
      trackedContractsCount: readTrackedContracts().length,
      ...(teciInfo ? {
        teciNodes: teciInfo.effectiveNodes ?? 0,
        teciNodesSaved: teciInfo.savedNodes ?? 8,
        teciNodesActive: teciInfo.activeNodes ?? 0,
        teciApiActive: Boolean(teciInfo.apiActive),
      } : {}),
    };
  }

  async function reconcileFraCoalesced(force = false) {
    if (!force && lastFraSyncMs && (Date.now() - lastFraSyncMs) < RECONCILE_FRESH_MS) {
      return { computersFile, computers: lastFraDevices, fraError: lastFraError };
    }
    if (reconcileInFlight) return reconcileInFlight;
    reconcileInFlight = reconcileFraComputers().finally(() => {
      reconcileInFlight = null;
    });
    return reconcileInFlight;
  }

  async function getDetailedStatus({ includeOptions = false, refreshLiveContracts = true, forceRefresh = false } = {}) {
    const flightKey = `${includeOptions ? 1 : 0}:${refreshLiveContracts ? 1 : 0}`;
    if (!forceRefresh && detailedStatusInFlight.has(flightKey)) {
      return detailedStatusInFlight.get(flightKey);
    }
    const run = (async () => {
      if (enabled) {
        await ensureStarted();
      }
      await reconcileFraCoalesced(forceRefresh);
      const summary = getQuickSummary();
      let optionsData = null;
      if (enabled && includeOptions) {
        if (!forceRefresh && optionsCache.data && (Date.now() - optionsCache.fetchedAt) < OPTIONS_CACHE_TTL_MS) {
          optionsData = optionsCache.data;
        } else {
          const optRes = await callTool('fleet.contract.options', {}, { timeoutSec: 30 });
          if (optRes.ok) {
            optionsData = optRes.data;
            optionsCache = { fetchedAt: Date.now(), data: optRes.data };
          }
        }
      }
      let contracts = readTrackedContracts();
      if (enabled && refreshLiveContracts && contracts.length > 0) {
        let changed = false;
        const nowMs = Date.now();
        const head = contracts.slice(0, 12);
        const refreshed = await mapWithConcurrency(head, CONTRACT_INSPECT_CONCURRENCY, async (item) => {
          const stLower = String(item?.status || '').toLowerCase();
          if (!forceRefresh && item?.contractId && TERMINAL_CONTRACT_STATUSES.has(stLower)) {
            return item;
          }
          const cacheKey = item?.contractId
            ? `cid:${item.contractId}`
            : (item?.idempotencyKey ? `key:${item.idempotencyKey}` : null);
          if (!forceRefresh && cacheKey) {
            const cached = contractInspectCache.get(cacheKey);
            if (cached && (nowMs - cached.fetchedAt) < CONTRACT_INSPECT_TTL_MS) {
              return cached.item;
            }
          }
          const key = item.idempotencyKey;
          const inspectArgs = item.contractId
            ? { contractId: item.contractId }
            : (key ? { idempotencyKey: key } : null);
          const insp = inspectArgs
            ? await callTool('fleet.contract.inspect', inspectArgs, { timeoutSec: 15 })
            : { ok: false };
          if (insp.ok && insp.data) {
            const d = unwrapContractRecord(insp.data);
            const next = {
              ...item,
              contractId: d.contractId || item.contractId,
              status: d.status || item.status,
              computerId: d.selection?.computerId || d.contract?.computerId || item.computerId,
              provider: d.selection?.provider || d.contract?.provider || item.provider,
              model: d.selection?.model || d.contract?.model || item.model,
              checkedStatus: d.checkedOutcome?.status || item.checkedStatus || null,
              updatedAt: d.updatedAt || item.updatedAt || item.recordedAt,
            };
            if (next.status !== item.status || next.checkedStatus !== item.checkedStatus || next.updatedAt !== item.updatedAt) {
              changed = true;
            }
            if (cacheKey) contractInspectCache.set(cacheKey, { fetchedAt: Date.now(), item: next });
            if (next.contractId) contractInspectCache.set(`cid:${next.contractId}`, { fetchedAt: Date.now(), item: next });
            return next;
          }
          return item;
        });
        contracts = [...refreshed, ...contracts.slice(12)];
        if (changed) {
          try {
            replacePrivateFile(contractsIndexFile, JSON.stringify({ contracts: contracts.slice(0, 100) }, null, 2) + '\n', accessPath);
          } catch {}
        }
      }
      return {
        ...summary,
        contracts,
        options: optionsData,
      };
    })();
    if (!forceRefresh) {
      detailedStatusInFlight.set(flightKey, run);
      run.finally(() => {
        if (detailedStatusInFlight.get(flightKey) === run) detailedStatusInFlight.delete(flightKey);
      });
    }
    return run;
  }

  async function stop() {
    stopping = true;
    const proc = hubProc;
    hubProc = null;
    hubPid = null;
    if (!proc || proc.exitCode !== null) {
      if (hubLogger) { hubLogger.close(); hubLogger = null; }
      return;
    }
    await new Promise((resolve) => {
      const killTimer = setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch {}
        resolve();
      }, 2500);
      proc.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });
      try { proc.kill('SIGTERM'); } catch { clearTimeout(killTimer); resolve(); }
    });
    if (hubLogger) { hubLogger.close(); hubLogger = null; }
  }

  function readProcessStartTicks(pid) {
    if (process.platform !== 'linux' || !Number.isSafeInteger(pid) || pid <= 1) return undefined;
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const val = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
      return Number.isFinite(val) ? val : undefined;
    } catch {
      return undefined;
    }
  }

  function writeLeadRequestFacts({
    pid,
    requestId,
    effortChoice,
    fleetLevel = null,
    maxAgents = undefined,
    activationPreset = undefined,
    teciApiEnabled = undefined,
    teciNodes = undefined,
  }) {
    if (!Number.isSafeInteger(pid) || pid <= 1 || !requestId || !effortChoice) return null;
    try {
      const dir = path.join(fleetStateRoot, 'request-facts');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = path.join(dir, `${pid}.json`);
      const startTicks = readProcessStartTicks(pid);
      const effectiveTeciN = teciApiEnabled === false
        ? 0
        : (Number.isSafeInteger(teciNodes) && teciNodes >= 0 && teciNodes <= 256 ? teciNodes : undefined);
      const payload = {
        schema: 'ai.toolsenabled/tesi-request-facts/v1',
        pid,
        ...(startTicks !== undefined ? { startTicks } : {}),
        requestId: String(requestId),
        effortChoice: String(effortChoice),
        ...(typeof fleetLevel === 'string' && fleetLevel ? { fleetLevel } : {}),
        ...(maxAgents !== undefined ? { maxAgents } : {}),
        ...(typeof activationPreset === 'string' && activationPreset ? { activationPreset } : {}),
        ...(typeof teciApiEnabled === 'boolean' ? { teciApiEnabled } : {}),
        ...(effectiveTeciN !== undefined ? { teciNodes: effectiveTeciN } : {}),
      };
      replacePrivateFile(file, JSON.stringify(payload) + '\n', accessPath);
      return file;
    } catch {
      return null;
    }
  }

  function removeLeadRequestFacts(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 1) return;
    try {
      fs.rmSync(path.join(fleetStateRoot, 'request-facts', `${pid}.json`), { force: true });
    } catch {}
  }

  function sweepDeadRequestFacts() {
    const dir = path.join(fleetStateRoot, 'request-facts');
    let names;
    try { names = fs.readdirSync(dir); } catch { return; }
    for (const name of names) {
      const m = /^(\d+)\.json$/.exec(name);
      if (!m) continue;
      const pid = Number(m[1]);
      let alive = false;
      try { process.kill(pid, 0); alive = true; } catch (err) { alive = err?.code === 'EPERM'; }
      if (!alive) {
        try { fs.rmSync(path.join(dir, name), { force: true }); } catch {}
      }
    }
  }

  return {
    enabled: Boolean(enabled),
    localComputerId,
    fleetStateRoot,
    ownerContextFile,
    computersFile,
    getLocalAllowWorkers: () => workerPrefs.localAllowWorkers !== false,
    getWorkerOverrides: () => ({ ...workerPrefs.overrides }),
    ensureStarted,
    reconcileFraComputers,
    setComputerAllowWorkers,
    callTool,
    reviewContract,
    submitContract,
    inspectContract,
    cancelContract,
    findConnectWorkerComputer,
    recordPeerCapabilities,
    ensureLeadMcpCatalog,
    browserSignInCatalog,
    writeLeadRequestFacts,
    removeLeadRequestFacts,
    sweepDeadRequestFacts,
    getQuickSummary,
    getDetailedStatus,
    stop,
  };
}
