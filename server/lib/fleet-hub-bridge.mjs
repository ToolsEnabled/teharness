import { LIVE_STATUSES, WAITING_STATUSES } from './contract-recovery-status.mjs';
/**
 * fleet-hub-bridge.mjs — First-Class Fleet V6 Hub + FRA / ToolsEnabled Connect Bridge for TEHarness.
 *
 * Responsibilities:
 *   - Manages a dedicated per-instance Fleet V6 Hub (`fleetV6.js hub run`) under `<stateDir>/fleet`.
 *     By default the hub runs on its own lifecycle (fleet-hub-supervisor.mjs): a TEHarness restart
 *     or release switch leaves the hub, its running workers and its contract queue alive, and the
 *     next TEHarness start attaches to it. A hub from an earlier release is replaced only when idle.
 *   - Dynamically reconciles `<stateDir>/computers.json` (mode 0600) with FRA / ToolsEnabled Connect
 *     (`TEHARNESS_CONNECT_BROKER_URL` + `TEHARNESS_CONNECT_TOKEN_FILE`) so connected workstations
 *     (including Windows `win32` and Linux peers with `allowWorkers !== false`) execute Fleet workers
 *     while thin-client devices (`allowWorkers: false`) are strictly excluded.
 *   - Enforces Fleet contract review (`fleet.contract.review` openPoints === 0) prior to contract submission.
 *   - Generates per-lead 0600 MCP catalogs attaching `tevault`, `toolsengine`, `telogins`, `knowledge`,
 *     `teci`, `computer`, and `microvm`, plus `fleet` ONLY for Contract-First tiers (`extra` / `max`).
 *     TEHarness Fleet Standard (`normal` / `twin`) uses TEHarness's native direct workers (`worker-runner.mjs`)
 *     without mounting standalone `mcpServers.fleet` (NEVER modify the canonical external Fleet V4 repository).
 */
import { agentServers, resolveStableReleasePath } from './operator-mcp.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { buildRemoteTurnMcpCatalog } from './remote-turn-knowledge.mjs';
import { defaultHostKnowledgeConfig } from './workspace-knowledge.mjs';
import { replacePrivateFileFast as replacePrivateFile, parseLocalJson } from './local-json.mjs';
import { setConnectedComputerAllowWorkers } from './connected-computers.mjs';
import { derivedPairComputerId, REMOTE_KNOWLEDGE_SCHEMA } from '../vendor/fleet/connected-computer/guest-connected-work.mjs';
import { createRateLimitedHubLogger } from './fleet-hub-log.mjs';
import {
  SUPERVISOR_SPEC_SCHEMA,
  buildSupervisorLaunch,
  checkSameProcessAlive,
  hubProcessState,
  hubSpecHash,
  pidAlive,
  readPrivateJson,
  resolveHubLifecycle,
  sameProcessAlive,
  scopeUnitName,
  stageFleetRuntime,
  stagedRuntimeRootOf,
  systemdScopePlan,
  writePrivateJson,
} from './fleet-hub-supervisor.mjs';
import { defaultHome as defaultTevaultHome } from '../vendor/connectors/tevault/src/store.js';

export { derivedPairComputerId };

function normalizeLoopbackChatUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) return null;
    let p = u.pathname.replace(/\/+$/, '');
    if (p === '' || p === '/') p = '/v1/chat/completions';
    else if (p.endsWith('/v1')) p = `${p}/chat/completions`;
    return { chatUrl: `${u.protocol}//${u.host}${p}`, port: u.port || (u.protocol === 'https:' ? '443' : '80') };
  } catch {
    return null;
  }
}

// Thinking counts toward the length of a reply. With 8192 a local reasoning model stopped in the middle of an answer.
const LOCAL_GPU_MAX_OUTPUT_TOKENS = 24_576;

export function ensureLocalGpuFleetConnection({ fleetStateRoot, fleetCliPath, endpointUrl, model, logger = null }) {
  const norm = normalizeLoopbackChatUrl(endpointUrl);
  const cleanModel = typeof model === 'string' ? model.trim() : '';
  if (!norm || !cleanModel || !fleetStateRoot || !fleetCliPath) return null;
  try {
    const connModPath = path.resolve(path.dirname(fleetCliPath), '../src/lib/openshell-model-connections.js');
    if (!fs.existsSync(connModPath)) return null;
    const requireCjs = createRequire(import.meta.url);
    const connMod = requireCjs(connModPath);
    const capRoot = path.join(fleetStateRoot, 'capability');
    fs.mkdirSync(capRoot, { recursive: true, mode: 0o700 });
    const existing = connMod.readConnections({ stateRoot: capRoot }) || [];
    const match = existing.find((c) => c && c.source === 'local' && c.model === cleanModel
      && normalizeLoopbackChatUrl(c.endpoint)?.chatUrl === norm.chatUrl);
    if (match && match.limits?.maxOutputTokens === LOCAL_GPU_MAX_OUTPUT_TOKENS) {
      try {
        connMod.assertHostConnectionAuthority(match, { stateRoot: capRoot, env: {} });
        return { name: match.name, model: match.model, endpoint: match.endpoint, reused: true };
      } catch { /* fall through to re-seal */ }
    }
    const connName = match?.name || `local-gpu-${norm.port}`.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 38);
    connMod.connectionCommand([
      'add', connName,
      '--transport', 'openai-chat',
      '--endpoint', norm.chatUrl,
      '--model', cleanModel,
      '--source', 'local',
      '--auth', 'none',
      '--tier', 'standard',
      '--token-parameter', 'max_tokens',
      '--max-output-tokens', String(LOCAL_GPU_MAX_OUTPUT_TOKENS),
    ], { stateRoot: capRoot, stdout: { write() {} } });
    return { name: connName, model: cleanModel, endpoint: norm.chatUrl, reused: false };
  } catch (err) {
    if (typeof logger === 'function') {
      logger(`[teharness] ensureLocalGpuFleetConnection warning: ${String(err?.message || err).slice(0, 200)}`);
    }
    return null;
  }
}



const execFileAsync = promisify(execFile);

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
export const BUNDLED_FLEET_CLI = path.resolve(LIB_DIR, '../vendor/fleet/runtime/bin/fleetV6.js');
export const BUNDLED_GUEST_CONNECTED_WORK = resolveStableReleasePath(path.resolve(LIB_DIR, '../vendor/fleet/connected-computer/guest-connected-work.mjs'));
export const BUNDLED_TEHARNESS_CLI = resolveStableReleasePath(path.resolve(LIB_DIR, '../../bin/teharness.mjs'));
export const DEFAULT_TREE_KEY = 'teaa';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);
// The broker workspace the configured Connect inventory is read from (TEHARNESS_CONNECT_WORKSPACE_ID).
const BROKER_SPACE_ID = /^[A-Za-z0-9_-]{1,80}$/;
const TERMINAL_CONTRACT_STATUSES = new Set(['completed', 'verified', 'failed', 'cancelled']);
const CANCEL_TERMINAL_STATUSES = new Set(['cancelled', 'closed', 'completed', 'verified', 'failed']);
const STALE_REVISION_CODES = new Set(['FLEET_V5_STALE_REVISION', 'FLEET_CONTROL_STALE_REVISION', 'STALE_REVISION', 'REVISION_CONFLICT']);

/** Extract structured code and message from a Fleet CLI callTool result without swallowing Fleet errors. */
function extractFleetError(out) {
  const d = out?.data;
  let code = typeof d?.code === 'string' && d.code.trim() ? d.code.trim() : null;
  let message = typeof d?.message === 'string' && d.message.trim() ? d.message.trim() : null;
  const raw = typeof d?.error === 'string' ? d.error.trim() : (typeof d?.rawStderr === 'string' ? d.rawStderr.trim() : '');
  if ((!code || !message) && raw) {
    for (const line of raw.split(/\r?\n/).reverse()) {
      const s = line.trim();
      if (!s) continue;
      if (s.startsWith('{') && s.endsWith('}')) {
        try {
          const parsed = JSON.parse(s);
          if (!code && typeof parsed?.code === 'string' && parsed.code.trim()) code = parsed.code.trim();
          if (!message && typeof parsed?.message === 'string' && parsed.message.trim()) message = parsed.message.trim();
          if (!message && typeof parsed?.error === 'string' && parsed.error.trim()) message = parsed.error.trim();
          if (code || message) break;
        } catch { /* non-JSON stderr line; fall back to raw text */ }
      }
      if (!message) {
        message = s.slice(0, 300);
        break;
      }
    }
  }
  return { code, message: message || code || null };
}

/** Why an unfinished job does not go on without its lead: an open question, or a hold. Null when it goes on by itself. */
export function contractStop(rec) {
  const open = (Array.isArray(rec?.asks) ? rec.asks : []).filter((ask) => ask?.status === 'open');
  if (open.length) {
    return { status: 'asks a question', summary: `${open.map((ask) => `Question ${ask.id}: ${ask.question}`).join('\n')}\n\nThe job waits for your answer: fleet_contract_answer.` };
  }
  if (String(rec?.status || '').toLowerCase() !== 'held') return null;
  const said = (rec.reportedOutcome?.items || []).map((item) => item?.workerReport || '').filter(Boolean).join('\n');
  return { status: 'is on hold', summary: `${said || 'The worker gave no reason.'}\n\nThe job stays on hold until you act. Look at what it wrote. If that is good, use it. If not, send a new contract.` };
}
const CONTRACT_INSPECT_TTL_MS = 5_000;
const OPTIONS_CACHE_TTL_MS = 10_000;
const RECONCILE_FRESH_MS = 2_000;
const CONTRACT_INSPECT_CONCURRENCY = 4;
// Independent hub lifecycle (see fleet-hub-supervisor.mjs).
const UPGRADE_CHECK_INTERVAL_MS = 60_000;
const HUB_READY_TIMEOUT_MS = 60_000;
const HUB_STARTING_GRACE_MS = 5 * 60_000;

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

// Worker states in which Fleet holds no running agent. Any other state keeps the hub busy.
const AT_REST_WORKER_STATES = new Set(['paused', 'stopped', 'failed', 'removed', 'cancelled', 'abandoned', 'idle', 'completed', 'done']);
/**
 * Idle: no worker is starting, has a running turn, a live process or background processes,
 * no non-one-shot lead holds an attachment, and no TEHarness bridge call is in flight (m1).
 */
export function fleetHubIsIdle(status, { inFlightCalls = 0 } = {}) {
  if ((Number(inFlightCalls) || 0) > 0) return false;
  if (!status || typeof status !== 'object' || status.ok === false) return false;
  if (status.workers !== undefined && !Array.isArray(status.workers)) return false;
  const workers = Array.isArray(status.workers) ? status.workers : [];
  for (const w of workers) {
    if (!w || typeof w !== 'object') return false;
    if (w.turn === 'running' || w.state === 'starting') return false;
    if (!AT_REST_WORKER_STATES.has(w.state)) return false;
    if (w.pid) return false;
    if ((Number(w.backgroundProcesses) || 0) > 0) return false;
  }
  const counts = status.orchestratorCounts;
  if (!counts || typeof counts !== 'object') return false;
  return (Number(counts.attached) || 0) - (Number(counts.oneShotAttached) || 0) <= 0;
}

const ACTIVE_WORKER_STATES = new Set(['running', 'starting', 'resuming', 'pending', 'launching', 'stopping', 'busy']);
const ACTIVE_TURN_STATES = new Set(['running', 'starting', 'pending', 'in_progress', 'resuming', 'launching']);
const ACTIVE_CONTRACT_STATES = new Set(['running', 'in_progress', 'launching', 'preparing', 'verifying', 'waiting_capacity', 'queued', 'pending', 'resuming']);

/**
 * Pure idle predicate for an independent Fleet hub (mirrors vendored openshell-agent-host.js).
 * A hub is idle ONLY when every worker is at rest (no pid, no background processes, state not
 * starting/resuming/running/pending/launching/stopping, turn not running), no non-one-shot
 * orchestrator is attached, and no contract/queue item is active or waiting_capacity.
 */
export function isHubStatusIdle(status, workSummary = null) {
  if (!status || status.ok === false) return false;
  const workers = Array.isArray(status.workers) ? status.workers : [];
  for (const w of workers) {
    if (!w) continue;
    if (w.pid || (Number(w.backgroundProcesses) || 0) > 0) return false;
    if (ACTIVE_WORKER_STATES.has(String(w.state || '').trim().toLowerCase())) return false;
    const turnVal = typeof w.turn === 'object' && w.turn !== null ? (w.turn.status || w.turn.state || '') : w.turn;
    if (ACTIVE_TURN_STATES.has(String(turnVal || '').trim().toLowerCase())) return false;
  }
  const counts = status.orchestratorCounts || {};
  if ((Number(counts.attached) || 0) - (Number(counts.oneShotAttached) || 0) > 0) return false;
  const qs = workSummary?.queueSummary || status.queueSummary || null;
  if (qs && typeof qs === 'object') {
    if ((Number(qs.waitingContractsCount) || 0) > 0) return false;
    if ((Number(qs.queuedItemsCount) || 0) > 0) return false;
    if ((Number(qs.slots?.active) || 0) > 0) return false;
    if ((Number(qs.placement?.routedActiveContractsCount) || 0) > 0) return false;
    if (Array.isArray(qs.waitingContracts) && qs.waitingContracts.length > 0) return false;
  }
  const contracts = Array.isArray(workSummary?.contracts)
    ? workSummary.contracts
    : (Array.isArray(status.contracts) ? status.contracts : []);
  if (contracts.some((c) => c && ACTIVE_CONTRACT_STATES.has(String(c.status || c.state || '').trim().toLowerCase()))) {
    return false;
  }
  return true;
}

export { createRateLimitedHubLogger } from './fleet-hub-log.mjs';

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
export function mapLeadProviderToFleetActor(provider, { allowLocal = false } = {}) {
  const p = String(provider || '').trim().toLowerCase();
  if (allowLocal && (p === 'local' || p === 'custom' || p === 'ollama')) return 'local';
  if (p === 'claude') return 'claude';
  if (p === 'grok') return 'grok';
  if (p === 'antigravity' || p === 'agy' || p === 'gemini') return 'gemini';
  if (p === 'opencode') return 'opencode';
  if (p === 'pi') return 'pi';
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
  brokerSpaceId = null,
  allowedBrokerSpaces = null,
  mappedBrokerSpaceIds = null,
  stateDir = null,
  knowledgeCatalogFile = '',
}) {
  const rawMapped = Array.isArray(mappedBrokerSpaceIds) ? mappedBrokerSpaceIds : (Array.isArray(allowedBrokerSpaces) ? allowedBrokerSpaces : []);
  const allowedSpaces = [...new Set(rawMapped.map((s) => String(s || '').trim()).filter((s) => BROKER_SPACE_ID.test(s)))];
  const scopeArgs = [
    ...(typeof brokerSpaceId === 'string' && BROKER_SPACE_ID.test(brokerSpaceId)
      ? ['--space-id', brokerSpaceId] : ['--no-space']),
    ...(allowedSpaces.length ? ['--allowed-spaces', allowedSpaces.join(','), '--mapped-spaces', allowedSpaces.join(',')] : []),
  ];
  const knowledgeArgs = typeof knowledgeCatalogFile === 'string' && path.isAbsolute(knowledgeCatalogFile)
    ? ['--knowledge-catalogs', knowledgeCatalogFile] : [];
  const stateDirArgs = typeof stateDir === 'string' && stateDir.trim() ? ['--state-dir', stateDir.trim()] : [];
  const connectDescriptor = (pairId, mode) => ({
    kind: 'json-stdio',
    command: nodePath,
    args: [
      guestWorkScript, '--pair', pairId, '--broker', brokerUrl, '--token-file', tokenFile,
      ...scopeArgs,
      ...(mode === 'dispatch' ? knowledgeArgs : []),
      ...(mode === 'dispatch' ? stateDirArgs : []),
      mode === 'dispatch' ? '--dispatch' : '--probe',
    ],
    ...(mode === 'dispatch' ? { timeoutMs: 620000 } : {}),
  });
  // A descriptor this bridge wrote earlier (possibly from an older release path or without a broker
  // scope) is rewritten in the current form; a descriptor an operator wrote by hand is left alone.
  const guestScriptNames = new Set([path.basename(guestWorkScript), 'guest-connected-work.mjs']);
  const bridgeOwned = (descriptor, pairId) => {
    if (!descriptor || descriptor.kind !== 'json-stdio' || !Array.isArray(descriptor.args)) return false;
    const at = descriptor.args.indexOf('--pair');
    return at >= 0 && descriptor.args[at + 1] === pairId && guestScriptNames.has(path.basename(String(descriptor.args[0] || '')));
  };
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
            nextPrev.dispatch = connectDescriptor(nextPrev.connectedPairId, 'dispatch');
          }
        } else {
          nextPrev.allowWorkers = false;
          delete nextPrev.dispatch;
        }
      }
      if (nextPrev.connectedPairId && brokerUrl && tokenFile) {
        for (const mode of ['probe', 'dispatch']) {
          if (bridgeOwned(nextPrev[mode], nextPrev.connectedPairId)) {
            const timeoutMs = nextPrev[mode].timeoutMs;
            nextPrev[mode] = { ...connectDescriptor(nextPrev.connectedPairId, mode), ...(Number.isSafeInteger(timeoutMs) ? { timeoutMs } : {}) };
          }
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
      entry.probe = connectDescriptor(row.pairId, 'probe');
      if (allowWorkers) {
        entry.dispatch = connectDescriptor(row.pairId, 'dispatch');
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
        entry.probe = connectDescriptor(entry.connectedPairId, 'probe');
      }
      if (!entry.dispatch && entry.connectedPairId && brokerUrl && tokenFile) {
        entry.dispatch = connectDescriptor(entry.connectedPairId, 'dispatch');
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
  fleetCli: releaseFleetCli = BUNDLED_FLEET_CLI,
  guestWorkScript = BUNDLED_GUEST_CONNECTED_WORK,
  teharnessCli = BUNDLED_TEHARNESS_CLI,
  nodePath = process.execPath,
  treeKey = DEFAULT_TREE_KEY,
  fetchImpl = fetch,
  operatorMcpConfigFile = process.env.TEHARNESS_OPERATOR_MCP_CONFIG || process.env.TEHARNESS_MCP_CONFIG || '',
  getTeciStatus = null,
  // 'independent' (default outside tests): the hub runs on its own lifecycle and survives
  // TEHarness restarts; 'child': legacy, the hub is a child of TEHarness and stops with it.
  hubLifecycle = undefined,
  hubUpgradeCheckMs = UPGRADE_CHECK_INTERVAL_MS,
  env: launchEnv = process.env,
  platform = process.platform,
  processStartIdentity = null,
  onContractCompleted = null,
  contractWatchIntervalMs = 5000,
} = {}) {
  const lifecycle = resolveHubLifecycle(hubLifecycle, launchEnv);
  let fleetCli = releaseFleetCli;
  const runtimeStagingRoot = path.join(stateDir, 'fleet-runtimes');
  let stagedFor = null;
  // J1: per-(pid, startTime) identity verdict cache (positive + 30s negative TTL) so hot paths never stall on Windows PowerShell.
  const hubIdentityCache = new Map();
  const HUB_IDENTITY_NEG_TTL_MS = 30_000;
  // m1: track in-flight bridge tool calls so idle replacement never stops the hub mid-submit.
  let inFlightBridgeCalls = 0;
  // J2: contract-completion wake state for lead-submitted Fleet contracts (0 timers when empty).
  const watchedLeadContracts = new Map();
  const notifiedLeadContracts = new Set();
  let contractWatchTimer = null;
  let contractWatchInFlight = false;
  const fleetStateRoot = path.join(stateDir, 'fleet');
  const remoteKnowledgeFile = path.join(stateDir, 'fleet-remote-knowledge.json');

  function stageOwnRuntime() {
    let key;
    try {
      const st = fs.statSync(releaseFleetCli);
      const pkg = fs.statSync(path.join(path.dirname(path.dirname(releaseFleetCli)), 'package.json'));
      key = `${fs.realpathSync(releaseFleetCli)}:${st.size}:${st.mtimeMs}:${pkg.size}:${pkg.mtimeMs}`;
    } catch { key = null; }
    if (key && stagedFor?.key === key && fs.existsSync(stagedFor.cli)) return stagedFor.cli;
    let installRoot = null;
    try { installRoot = JSON.parse(fs.readFileSync(path.join(fleetStateRoot, 'host-mode.json'), 'utf8')).installRoot || null; } catch {}
    try {
      const cli = stageFleetRuntime({
        fleetCli: releaseFleetCli,
        stagingRoot: runtimeStagingRoot,
        inUse: [
          stagedRuntimeRootOf(readServingHub()?.entry, runtimeStagingRoot),
          stagedRuntimeRootOf(installRoot ? path.join(installRoot, 'bin', 'x') : null, runtimeStagingRoot),
        ],
      });
      stagedFor = key ? { key, cli } : null;
      return cli;
    } catch (err) {
      // m4 fallback: if staging fails (e.g. disk full or AV rename lock), run from releaseFleetCli.
      hubLog(`[teharness] Fleet runtime staging failed (${String(err?.message || err).slice(0, 160)}); falling back to release runtime.`);
      return releaseFleetCli;
    }
  }
  const fleetWorkspaceDir = path.join(stateDir, 'fleet-workspace');
  const ownerContextFile = path.join(stateDir, 'fleet-owner.json');
  const computersFile = path.join(stateDir, 'fleet-computers.json');
  const workerPrefsFile = path.join(stateDir, 'fleet-worker-prefs.json');
  const legacyComputersFile = path.join(stateDir, 'computers.json');
  const contractsIndexFile = path.join(stateDir, 'fleet-contracts-index.json');
  const mcpLeadsDir = path.join(stateDir, 'mcp-leads');
  const hubLogFile = path.join(stateDir, 'fleet-hub.log');
  // Fleet's own record of the live hub (fleet-hub.js treeFolderOf/hubFile). Only identity fields
  // (pid, startTime, entry, treeKey, routingComputerId) are read from it; the token never is.
  const hubRecordFile = path.join(fleetStateRoot, 'workers', 'openshell-tree', treeKey, 'hub.json');
  const supervisorSpecFile = path.join(stateDir, 'fleet-hub-supervisor-spec.json');
  const supervisorRecordFile = path.join(stateDir, 'fleet-hub-supervisor.json');

  let hubProc = null;
  let attachedHub = null;
  let hubIsolation = null;
  let pendingUpgrade = null;
  let lastUpgradeCheckMs = 0;
  let upgradeTimer = null;
  let hubPid = null;
  let lastKnownHubPid = null;
  let lastRecoveryReport = null;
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

  function updateTrackedContract(contractId, patch = {}) {
    if (!contractId) return;
    invalidateContractCache(contractId, patch?.idempotencyKey || null);
    const list = readTrackedContracts();
    let mutated = false;
    const updated = list.map((item) => {
      if (item.contractId !== contractId) return item;
      mutated = true;
      return { ...item, ...patch, updatedAt: patch.updatedAt || new Date().toISOString() };
    });
    if (mutated) {
      try {
        replacePrivateFile(contractsIndexFile, JSON.stringify({ contracts: updated.slice(0, 100) }, null, 2) + '\n', accessPath);
      } catch {}
    }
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
    if (workspaceId && BROKER_SPACE_ID.test(workspaceId)) body.spaceId = workspaceId;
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

  function readRemoteKnowledge() {
    try {
      const doc = JSON.parse(fs.readFileSync(remoteKnowledgeFile, 'utf8'));
      if (doc?.schema === REMOTE_KNOWLEDGE_SCHEMA && doc.workspaces && typeof doc.workspaces === 'object' && !Array.isArray(doc.workspaces)) {
        return { host: doc.host || null, workspaces: { ...doc.workspaces } };
      }
    } catch {}
    return { host: null, workspaces: {} };
  }

  function remoteKnowledgeEntry(knowledgeScope, workspaceId) {
    let built;
    try {
      built = buildRemoteTurnMcpCatalog({ knowledgeScope, workspaceId, nodePath, teharnessCli });
    } catch (err) {
      built = { ok: false, reason: `workspace_knowledge_failed:${String(err?.code || err?.message || err).slice(0, 80)}` };
    }
    return built.ok ? { catalog: built.catalog, scope: built.scope } : { reason: built.reason };
  }

  function writeRemoteKnowledge(next) {
    const keys = Object.keys(next.workspaces).sort();
    const serialized = JSON.stringify({
      schema: REMOTE_KNOWLEDGE_SCHEMA,
      host: next.host || null,
      workspaces: Object.fromEntries(keys.map((k) => [k, next.workspaces[k]])),
    }, null, 2) + '\n';
    let current = '';
    try { current = fs.readFileSync(remoteKnowledgeFile, 'utf8'); } catch {}
    if (current !== serialized) replacePrivateFile(remoteKnowledgeFile, serialized, accessPath);
  }

  function publishRemoteKnowledge({ knowledgeScope = null, workspaceId = null, activeWorkspaceIds = null } = {}) {
    try {
      const doc = readRemoteKnowledge();
      if (Array.isArray(activeWorkspaceIds)) {
        const keep = new Set(activeWorkspaceIds.map((id) => String(id || '').trim()).filter(Boolean));
        for (const k of Object.keys(doc.workspaces)) {
          if (!keep.has(k)) delete doc.workspaces[k];
        }
      }
      if (knowledgeScope?.isolated) {
        const key = String(workspaceId || knowledgeScope.workspaceId || '');
        if (!/^[A-Za-z0-9_-]{1,120}$/.test(key)) return false;
        doc.workspaces[key] = remoteKnowledgeEntry(knowledgeScope, key);
      } else {
        const configFile = knowledgeScope?.configFile || defaultHostKnowledgeConfig();
        doc.host = configFile
          ? remoteKnowledgeEntry({ isolated: false, configFile, knowledgeScope: 'host' }, null)
          : { reason: 'host_knowledge_config_missing' };
      }
      writeRemoteKnowledge(doc);
      return true;
    } catch {
      return false;
    }
  }

  async function reconcileFraComputers() {
    workerPrefs = readWorkerPrefs();
    publishRemoteKnowledge({});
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
      // The same broker scope queryFraBrokerRaw listed these computers in.
      brokerSpaceId: connectConfig?.workspaceId || null,
      allowedBrokerSpaces: connectConfig?.workspaceIds || null,
      mappedBrokerSpaceIds: Array.isArray(connectConfig?.workspaceIds) ? connectConfig.workspaceIds : null,
      knowledgeCatalogFile: remoteKnowledgeFile,
      stateDir,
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
    const baseEnv = launchEnv || process.env;
    const env = {
      ...baseEnv,
      FLEET_AUTOMATIC_MODEL_SELECTION: baseEnv.FLEET_AUTOMATIC_MODEL_SELECTION || '1',
      FLEET_ROUTED_EVENT_RELAY: baseEnv.FLEET_ROUTED_EVENT_RELAY || '1',
      TOOLSENABLED_COMPUTERS_CONFIG: computersFile,
    };
    return env;
  }

  // The live hub verifies every caller against its own runtime entry (fleet-hub.js
  // orchestratorLead), so calls and lead connections use the runtime that serves the hub. With an
  // independent hub that can be an earlier release's runtime until the hub is idle and upgraded.
  function invalidateHubIdentity(hub) {
    if (!hub || !Number.isSafeInteger(hub.pid)) return;
    hubIdentityCache.delete(`${hub.pid}\0${hub.startTime ?? ''}`);
  }

  // J1: hot-path reads (getQuickSummary, activeFleetCli, ensureLeadMcpCatalog) pass verifyIdentity:false
  // so Windows never runs synchronous PowerShell inside the server event loop. Strong identity is verified
  // on attach/start/inspectHub (verifyIdentity:true) and cached per (pid, startTime) with a negative cache.
  function readServingHub({ verifyIdentity = false } = {}) {
    const rec = readPrivateJson(hubRecordFile);
    if (!rec || rec.treeKey !== treeKey || !Number.isSafeInteger(rec.pid)) return null;
    if (!pidAlive(rec.pid)) {
      hubIdentityCache.delete(`${rec.pid}\0${rec.startTime ?? ''}`);
      return null;
    }
    const cacheKey = `${rec.pid}\0${rec.startTime ?? ''}`;
    const now = Date.now();
    const cached = hubIdentityCache.get(cacheKey);
    let identity = null;
    if (cached) {
      if (cached.state === 'same') identity = 'same';
      else if (now - cached.at < HUB_IDENTITY_NEG_TTL_MS) identity = cached.state;
      else hubIdentityCache.delete(cacheKey);
    }
    if (identity === null) {
      if (!verifyIdentity && platform === 'win32') {
        identity = 'unverifiable';
      } else {
        identity = hubProcessState(rec.pid, rec.startTime, { platform, readStart: processStartIdentity });
        if (identity === 'same' || identity === 'different' || identity === 'unverifiable') {
          hubIdentityCache.set(cacheKey, { state: identity, at: now });
        }
      }
    }
    if (identity !== 'same' && identity !== 'unverifiable') return null;
    const verified = identity === 'same';
    return {
      pid: rec.pid,
      startTime: rec.startTime ?? null,
      verified,
      identityVerified: verified,
      entry: typeof rec.entry === 'string' ? rec.entry : null,
      since: typeof rec.since === 'string' ? rec.since : null,
      routingComputerId: typeof rec.routingComputerId === 'string' ? rec.routingComputerId : null,
    };
  }

  function activeFleetCli() {
    if (lifecycle !== 'independent') return fleetCli;
    const hub = readServingHub();
    return hub?.entry && fs.existsSync(hub.entry) ? hub.entry : fleetCli;
  }

  async function runFleetAdminCmd(args, { input = null, timeoutMs = 45000, cli = activeFleetCli(), node = nodePath } = {}) {
    const isTrackedCall = Array.isArray(args) && args[0] === 'call';
    if (isTrackedCall) inFlightBridgeCalls += 1;
    try {
      return await new Promise((resolve, reject) => {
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
        child.stdin?.on('error', () => {});
        if (input !== null) child.stdin.write(input);
        child.stdin.end();
      });
    } finally {
      if (isTrackedCall) inFlightBridgeCalls = Math.max(0, inFlightBridgeCalls - 1);
    }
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
    const res = await runFleetAdminCmd(['rebind', '--state-root', fleetStateRoot], { timeoutMs: 30000, cli: fleetCli });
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

  function hubLog(line) {
    try { fs.appendFileSync(hubLogFile, `${line}\n`, { mode: 0o600 }); } catch {}
  }

  function hubRunArgs() {
    return ['hub', 'run', '--state-root', fleetStateRoot, '--actor', 'codex', '--tree-key', treeKey];
  }

  function currentHubSpecHash() {
    return hubSpecHash({ nodePath, fleetCli, args: hubRunArgs(), cwd: stateDir, env: hubChildEnv() });
  }

  function cliFor(hub) {
    return hub?.entry && fs.existsSync(hub.entry) ? hub.entry : fleetCli;
  }

  // A running hub is replaced only when it is idle: when it runs an earlier release's runtime, was
  // launched differently (node, arguments, cwd, hub environment) or under another routing identity.
  function upgradeReason(hub) {
    const reasons = [];
    if (hub.entry && !sameFile(hub.entry, fleetCli)) reasons.push('runtime');
    const sup = readPrivateJson(supervisorRecordFile);
    if (sup && sup.hubPid === hub.pid && typeof sup.specHash === 'string' && sup.specHash !== currentHubSpecHash()) reasons.push('launch');
    const registry = readPrivateJson(computersFile);
    const localId = typeof registry?.localComputerId === 'string' ? registry.localComputerId : null;
    if (hub.routingComputerId && localId && hub.routingComputerId !== localId) reasons.push('routing');
    return reasons.length ? reasons.join('+') : null;
  }

  function appendHubLifecycleLog(message) {
    if (!hubLogFile || !message) return;
    try {
      fs.mkdirSync(path.dirname(hubLogFile), { recursive: true, mode: 0o700 });
      const evLog = createRateLimitedHubLogger(hubLogFile);
      try { evLog.writeEvent(message); } finally { evLog.close(); }
    } catch {}
  }

  let lastLoggedAttachedPid = null;
  function noteAttached(hub) {
    const prevPid = lastLoggedAttachedPid;
    attachedHub = hub;
    hubPid = hub.pid;
    if (Number.isSafeInteger(hub?.pid) && hub.pid > 0) lastKnownHubPid = hub.pid;
    const sup = readPrivateJson(supervisorRecordFile);
    hubIsolation = sup && sup.hubPid === hub.pid ? (sup.isolation || 'session') : 'external';
    pendingUpgrade = upgradeReason(hub);
    if (Number.isSafeInteger(hub?.pid) && hub.pid > 0 && prevPid !== hub.pid) {
      lastLoggedAttachedPid = hub.pid;
      appendHubLifecycleLog(`[teharness] attached to Fleet hub pid=${hub.pid} isolation=${hubIsolation}${pendingUpgrade ? ` pendingUpgrade=${pendingUpgrade}` : ''}`);
    }
    if (pendingUpgrade && !upgradeTimer && !stopping) {
      upgradeTimer = setInterval(() => { if (!stopping) upgradeTick().catch(() => {}); }, Math.max(1000, hubUpgradeCheckMs));
      upgradeTimer.unref?.();
    } else if (!pendingUpgrade && upgradeTimer) {
      clearInterval(upgradeTimer);
      upgradeTimer = null;
    }
  }

  async function readHubStatus(cli = activeFleetCli()) {
    const res = await runFleetAdminCmd(['hub', 'status', '--state-root', fleetStateRoot, '--actor', 'codex', '--tree-key', treeKey],
      { timeoutMs: 15_000, cli });
    if (res.code !== 0) return null;
    const line = res.stdout.split(/\r?\n/).filter(Boolean).pop();
    try { return JSON.parse(line); } catch { return null; }
  }

  async function readHubWorkSummary(cli = activeFleetCli()) {
    if (!fs.existsSync(ownerContextFile)) return null;
    const coordName = `th-idle-${crypto.randomBytes(3).toString('hex')}`;
    const res = await runFleetAdminCmd([
      'call', '--admin',
      '--state-root', fleetStateRoot,
      '--owner-context', ownerContextFile,
      '--actor', 'codex',
      '--name', coordName,
      '--tree-key', treeKey,
      '--timeout', '10',
      'fleet.work', '-',
    ], { input: JSON.stringify({ action: 'read' }), timeoutMs: 15_000, cli });
    if (res.code !== 0) return { _unavailable: true };
    const line = res.stdout.split(/\r?\n/).filter(Boolean).pop();
    try { return JSON.parse(line); } catch { return { _unavailable: true }; }
  }

  // Idle: no worker is running/starting/resuming/pending (even without a pid yet), no lead holds
  // an attachment, and no contract/queue item is active or waiting_capacity.
  function hubIsIdle(status, workSummary = null) {
    if (inFlightBridgeCalls > 0) return false;
    if (workSummary && workSummary._unavailable) return false;
    return fleetHubIsIdle(status, { inFlightCalls: inFlightBridgeCalls }) && isHubStatusIdle(status, workSummary);
  }

  let upgradeTickRunning = false;
  async function upgradeTick() {
    if (stopping || startingPromise || upgradeTickRunning || !pendingUpgrade || !attachedHub) return false;
    upgradeTickRunning = true;
    try {
      const live = readServingHub();
      if (!live || live.pid !== attachedHub.pid) return false;
      lastUpgradeCheckMs = Date.now();
      const status = await readHubStatus(cliFor(live));
      if (!hubIsIdle(status) || status.hub?.pid !== live.pid) return false;
      lastUpgradeCheckMs = 0;
      return await ensureStarted();
    } finally {
      upgradeTickRunning = false;
    }
  }

  function unverifiedRecordIsStale(hub) {
    if (!hub || hub.verified) return false;
    const sinceMs = Date.parse(hub.since || '');
    if (Number.isFinite(sinceMs) && Date.now() - sinceMs < HUB_STARTING_GRACE_MS) return false;
    return true;
  }

  async function stopServingHub(hub, reason) {
    const res = await runFleetAdminCmd(['hub', 'stop', '--state-root', fleetStateRoot, '--actor', 'codex', '--tree-key', treeKey],
      { timeoutMs: 90_000, cli: cliFor(hub) });
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && readServingHub()?.pid === hub.pid) {
      await new Promise((r) => setTimeout(r, 200));
    }
    if (readServingHub()?.pid === hub.pid) {
      throw new Error(`Fleet hub ${hub.pid} did not stop (${reason}): ${fleetOutput(res)}`);
    }
    if (attachedHub?.pid === hub.pid) { attachedHub = null; hubPid = null; }
    hubLog(`[teharness] Fleet hub ${hub.pid} stopped (${reason})`);
    return true;
  }

  async function maybeUpgradeIdleHub(hub) {
    if (!pendingUpgrade) return false;
    lastUpgradeCheckMs = Date.now();
    const hubCli = cliFor(hub);
    const first = await readHubStatus(hubCli);
    const firstWork = isHubStatusIdle(first) ? await readHubWorkSummary(hubCli) : null;
    if (!hubIsIdle(first, firstWork) || first.hub?.pid !== hub.pid) return false;
    // Look again immediately before stopping, so a worker, queued contract, or lead turn that just started is kept.
    const second = await readHubStatus(hubCli);
    const secondWork = isHubStatusIdle(second) ? await readHubWorkSummary(hubCli) : null;
    if (!hubIsIdle(second, secondWork) || second.hub?.pid !== hub.pid) return false;
    const reason = pendingUpgrade;
    await stopServingHub(hub, `idle; replacing for ${reason}`);
    pendingUpgrade = null;
    if (upgradeTimer) { clearInterval(upgradeTimer); upgradeTimer = null; }
    return true;
  }

  async function answersStatus(hub, attempts = 5) {
    for (let i = 0; i < attempts; i++) {
      if (await hubServing({ cli: cliFor(hub) })) return true;
      if (readServingHub()?.pid !== hub.pid) return false;
      await new Promise((r) => setTimeout(r, 1000));
    }
    return false;
  }

  async function waitForIndependentReady(launch) {
    const deadline = Date.now() + HUB_READY_TIMEOUT_MS;
    let lastStatusAt = 0;
    for (;;) {
      const hub = readServingHub();
      if (hub && (launch.exit || Date.now() - lastStatusAt >= 500)) {
        lastStatusAt = Date.now();
        if (await hubServing({ cli: cliFor(hub) })) return { ready: true, hub };
      }
      if (launch.exit) {
        const { code, signal, error } = launch.exit;
        const why = error ? `error: ${error.message}` : (code ?? signal);
        return { ready: false, error: new Error(`Fleet hub exited (${why}) before it was ready: ${hubLogTail()}`) };
      }
      if (Date.now() >= deadline) return { ready: false, timedOut: true };
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  let currentLaunch = null;

  // Start the hub through the supervisor in its own session, and on Linux with a systemd user
  // manager in its own transient scope, so no TEHarness stop or restart can signal it.
  async function launchIndependentHub({ ignoreUnverifiedHub = false, staleRecord = null } = {}) {
    if (stopping || !fs.existsSync(path.dirname(supervisorSpecFile))) {
      return { ready: false, closed: true };
    }
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const args = hubRunArgs();
    const env = hubChildEnv();
    const scope = systemdScopePlan({ env: launchEnv, platform });
    let scopeFailure = null;
    for (const plan of scope ? [scope, null] : [null]) {
      const unit = plan ? scopeUnitName(fleetStateRoot, treeKey) : null;
      const launchCmd = buildSupervisorLaunch({ nodePath, specFile: supervisorSpecFile, scope: plan, unit });
      writePrivateJson(supervisorSpecFile, {
        schema: SUPERVISOR_SPEC_SCHEMA,
        nodePath,
        fleetCli,
        args,
        cwd: stateDir,
        logFile: hubLogFile,
        recordFile: supervisorRecordFile,
        hubRecordFile,
        specHash: currentHubSpecHash(),
        isolation: launchCmd.isolation,
        unit,
        ignoreUnverifiedHub,
        staleRecord,
        restoreEnv: plan ? plan.restoreEnv : {},
      });
      let logFd = null;
      try { logFd = fs.openSync(hubLogFile, 'a', 0o600); } catch {}
      let child;
      try {
        child = spawn(launchCmd.command, launchCmd.args, {
          cwd: stateDir,
          env: { ...env, ...launchCmd.envOverrides },
          detached: true,
          stdio: ['ignore', logFd ?? 'ignore', logFd ?? 'ignore'],
          shell: false,
          windowsHide: true,
        });
      } finally {
        if (logFd !== null) { try { fs.closeSync(logFd); } catch {} }
      }
      const launch = { child, exit: null, isolation: launchCmd.isolation, unit, startedAt: Date.now() };
      child.once('exit', (code, signal) => { launch.exit = { code, signal }; });
      child.once('error', (error) => { launch.exit = { code: null, signal: null, error }; });
      child.unref();
      hubProc = child;
      currentLaunch = launch;
      const outcome = await waitForIndependentReady(launch);
      if (outcome.ready) {
        noteAttached(outcome.hub);
        return;
      }
      if (outcome.timedOut) return; // still starting under load; the next call attaches once it serves
      const sup = readPrivateJson(supervisorRecordFile);
      const supervisorRan = sup && sup.pid === child.pid;
      if (plan && !supervisorRan) {
        // systemd-run could not create the scope (no user bus, policy): fall back to a session.
        scopeFailure = outcome.error;
        hubLog(`[teharness] systemd scope unavailable for the Fleet hub; starting it in its own session instead (${String(outcome.error?.message || '').slice(0, 200)})`);
        continue;
      }
      throw outcome.error;
    }
    throw scopeFailure || new Error('Fleet hub could not be started.');
  }

  async function ensureIndependentHub() {
    let serving = readServingHub({ verifyIdentity: true });
    if (!serving && currentLaunch && !currentLaunch.exit && Date.now() - currentLaunch.startedAt < HUB_STARTING_GRACE_MS) {
      const outcome = await waitForIndependentReady(currentLaunch);
      if (outcome.ready) { noteAttached(outcome.hub); return; }
      if (outcome.timedOut) return;
      serving = readServingHub({ verifyIdentity: true });
    }
    let ignoreUnverifiedHub = false;
    let staleRecord = null;
    if (serving) {
      if (await answersStatus(serving)) {
        noteAttached(serving);
        if (!(await maybeUpgradeIdleHub(serving))) return;
      } else {
        invalidateHubIdentity(serving);
        const rechecked = readServingHub({ verifyIdentity: true });
        if (rechecked?.pid === serving.pid) {
          if (!rechecked.verified && unverifiedRecordIsStale(rechecked)) {
            hubLog(`[teharness] Fleet hub record pid=${rechecked.pid} has unverified start identity and did not answer status; treating as stale.`);
            ignoreUnverifiedHub = true;
            staleRecord = { pid: rechecked.pid, startTime: rechecked.startTime };
          } else {
            throw new Error(`Fleet hub ${rechecked.pid} is running but does not answer status; it was left running (log ${hubLogFile}).`);
          }
        }
      }
    }
    await rebindIfRuntimeMoved();
    await launchIndependentHub({ ignoreUnverifiedHub, staleRecord });
  }

  async function ensureStarted() {
    if (!enabled || stopping) return false;
    if (lifecycle === 'child' && hubProc && hubProc.exitCode === null && fs.existsSync(ownerContextFile)) return true;
    if (lifecycle === 'independent' && attachedHub && fs.existsSync(ownerContextFile)) {
      const live = readServingHub();
      const sameHub = live && live.pid === attachedHub.pid && String(live.startTime) === String(attachedHub.startTime);
      if (sameHub && !(pendingUpgrade && Date.now() - lastUpgradeCheckMs >= hubUpgradeCheckMs)) return true;
    }
    if (startingPromise) return startingPromise;

    startingPromise = (async () => {
      try {
        if (!fs.existsSync(releaseFleetCli)) {
          throw new Error(`Bundled Fleet V6 runtime missing at ${releaseFleetCli}`);
        }
        if (lifecycle === 'independent') fleetCli = stageOwnRuntime();
        fs.mkdirSync(fleetWorkspaceDir, { recursive: true, mode: 0o700 });
        await reconcileFraComputers();

        if (!fs.existsSync(path.join(fleetStateRoot, 'host-mode.json'))) {
          let canonicalFleetWs = fleetWorkspaceDir;
          try { canonicalFleetWs = fs.realpathSync.native(fleetWorkspaceDir); } catch { /* fallback */ }
          const setupRes = await runFleetAdminCmd([
            'setup',
            '--workspace', canonicalFleetWs,
            '--state-root', fleetStateRoot,
            '--actor', 'codex',
          ], { timeoutMs: 30000, cli: fleetCli });
          if (setupRes.code !== 0) {
            throw new Error(`Fleet setup failed (${setupRes.code}): ${setupRes.stderr || setupRes.stdout}`);
          }
        }

        if (lifecycle === 'independent') {
          await ensureIndependentHub();
        } else if (!hubProc || hubProc.exitCode !== null) {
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

  async function callTool(toolName, args = {}, { timeoutSec = 90, existingOnly = false } = {}) {
    if (!existingOnly) await ensureStarted();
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

  async function submitContract({ idempotencyKey, contract, timeoutSec = 180, allowOpenPoints = undefined, fleetLevel = null }) {
    if (!idempotencyKey || typeof idempotencyKey !== 'string') {
      return { ok: false, exitCode: 2, data: { code: 'INVALID_IDEMPOTENCY_KEY', message: 'idempotencyKey is required.' } };
    }
    // Enforce contract review before submission: Efficient-Fast requires 0 openPoints, while
    // Max-Ship (lightened f(x)) and conversational Connect/worker turns allow advisory openPoints.
    const effectiveAllowOpen = allowOpenPoints !== undefined
      ? Boolean(allowOpenPoints)
      : Boolean(fleetLevel === 'max' || contract?.fxSelectionProfile === 'speed-first' || process.env.TEHARNESS_FLEET_LEVEL === 'max');
    const review = await reviewContract(contract);
    if (!review.ok) return review;
    const openPoints = Array.isArray(review.data?.openPoints) ? review.data.openPoints : [];
    if (!effectiveAllowOpen && openPoints.length > 0) {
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
        provider: c.selection?.provider || contract?.provider || (['local', 'turbo'].includes(contract?.modelPolicy) ? 'local' : 'codex'),
        model: c.selection?.model || contract?.model || null,
        status: c.status || sub.data?.disposition || 'submitted',
      });
    }
    return sub;
  }

  async function readRecoveryContract(contractId) {
    if (stopping || !enabled || !contractId) return null;
    // Never start the hub or update the tracker from a background observation.
    const response = await callTool('fleet.contract.inspect', { contractId }, { timeoutSec: 5, existingOnly: true });
    const envelope = response.data;
    const record = unwrapContractRecord(envelope);
    if (!response.ok || !record || record.contractId !== contractId) return null;
    // Fleet annotates routed replies on the outside, even for nested contracts.
    // A stale inner record or a conflicting route cannot resolve this alert.
    for (const item of [envelope, record]) {
      if (item.ok === false || item.error || (item.contractId != null && item.contractId !== contractId)) return null;
      if (item.reachability && item.reachability.state !== 'reachable') return null;
    }
    if (record !== envelope && (envelope.status != null && envelope.status !== record.status)) return null;
    if (record.computerId != null && envelope.computerId != null && record.computerId !== envelope.computerId) return null;
    return { contractId, computerId: envelope.computerId ?? record.computerId, status: record.status };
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

  async function cancelContract({ contractId = '', reason = 'Stopped by operator', timeoutSec = 20, expectedRevision = null, expectedControlRevision = null, maxAttempts = 3 } = {}) {
    const cid = String(contractId || '').trim();
    if (!cid) return { ok: false, exitCode: 2, code: 'MISSING_CONTRACT_ID', message: 'contractId is required.', error: 'MISSING_CONTRACT_ID', data: { code: 'MISSING_CONTRACT_ID' } };
    const cleanReason = String(reason || 'Stopped by operator');
    const attempts = Math.max(1, Math.min(5, Number(maxAttempts) || 3));
    let nextRev = Number.isSafeInteger(expectedRevision) && expectedRevision >= 1 ? expectedRevision : null;
    let nextControlRev = Number.isSafeInteger(expectedControlRevision) && expectedControlRevision >= 0 ? expectedControlRevision : null;
    let lastOut = null;

    for (let attempt = 0; attempt < attempts; attempt += 1) {
      invalidateContractCache(cid, null);
      if (nextRev === null) {
        const insp = await inspectContract({ contractId: cid, timeoutSec });
        if (!insp?.ok) {
          const err = extractFleetError(insp);
          return {
            ok: false,
            exitCode: insp?.exitCode ?? 1,
            code: err.code || 'FLEET_INSPECT_FAILED',
            message: err.message || 'Could not inspect Fleet contract before cancellation.',
            error: err.message || err.code || 'FLEET_INSPECT_FAILED',
            data: insp?.data || null,
          };
        }
        const rec = unwrapContractRecord(insp.data);
        const st = String(rec?.status || '').toLowerCase();
        if (CANCEL_TERMINAL_STATUSES.has(st)) {
          return { ok: true, alreadyTerminal: true, status: st, data: rec };
        }
        if (Number.isSafeInteger(rec?.revision) && rec.revision >= 1) {
          nextRev = rec.revision;
        } else {
          return {
            ok: false,
            exitCode: 1,
            code: 'MISSING_CONTRACT_REVISION',
            message: `Fleet contract ${cid} did not report a valid revision.`,
            error: 'MISSING_CONTRACT_REVISION',
            data: rec || insp.data || null,
          };
        }
      }
      const args = {
        contractId: cid,
        expectedRevision: nextRev,
        ...(nextControlRev !== null ? { expectedControlRevision: nextControlRev } : {}),
        reason: cleanReason,
      };
      const out = await callTool('fleet.contract.cancel', args, { timeoutSec });
      lastOut = out;
      if (out?.ok) {
        invalidateContractCache(cid, null);
        return out;
      }
      const err = extractFleetError(out);
      const isConflict = (err.code && STALE_REVISION_CODES.has(err.code))
        || /stale[_\s-]?revision|changed before cancellation/i.test(String(err.message || ''));
      if (isConflict && attempt + 1 < attempts) {
        nextRev = null;
        nextControlRev = null;
        continue;
      }
      return {
        ok: false,
        exitCode: out?.exitCode ?? 1,
        code: err.code || 'FLEET_CANCEL_FAILED',
        message: err.message || 'Fleet did not cancel this contract.',
        error: err.message || err.code || 'FLEET_CANCEL_FAILED',
        data: out?.data || null,
      };
    }
    const err = extractFleetError(lastOut);
    return {
      ok: false,
      exitCode: lastOut?.exitCode ?? 1,
      code: err.code || 'FLEET_CANCEL_FAILED',
      message: err.message || 'Fleet did not cancel this contract after retrying revision conflicts.',
      error: err.message || err.code || 'FLEET_CANCEL_FAILED',
      data: lastOut?.data || null,
    };
  }

  function recordPeerCapabilities(devices = []) {
    let changed = false;
    for (const d of Array.isArray(devices) ? devices : []) {
      if (!d || d.id === 'local' || d.transport === 'local') continue;
      const candidateIds = [d.id, d.connectedPairId, d.pairId, d.computerId]
        .filter((v) => typeof v === 'string' && v.trim() && v.trim() !== 'local')
        .map((v) => v.trim());
      if (!candidateIds.length) continue;
      const rawClis = Array.isArray(d.clis) ? [...d.clis] : [];
      if (d.cliCapabilities && typeof d.cliCapabilities === 'object') {
        for (const [k, ok] of Object.entries(d.cliCapabilities)) {
          if (ok) rawClis.push(k === 'gemini' ? 'agy' : k);
        }
      }
      const clis = [...new Set(rawClis.map((x) => String(x).trim().toLowerCase()).filter(Boolean))];
      if (clis.length) {
        for (const cid of candidateIds) peerClisById.set(cid, clis);
      }
      for (const row of lastFraDevices) {
        if (!row || row.transport === 'local') continue;
        const matched = candidateIds.some((cid) => row.connectedPairId === cid || row.computerId === cid);
        if (!matched) continue;
        if (clis.length) {
          if (row.connectedPairId) peerClisById.set(row.connectedPairId, clis);
          if (row.computerId) peerClisById.set(row.computerId, clis);
          if (JSON.stringify(row.clis || []) !== JSON.stringify(clis)) {
            row.clis = clis;
            changed = true;
          }
        }
        if (d.platform && row.platform !== d.platform) {
          row.platform = d.platform;
          changed = true;
        }
        if (d.capabilities && typeof d.capabilities === 'object') {
          const nextCaps = { ...(row.capabilities || {}), ...d.capabilities };
          if (JSON.stringify(row.capabilities || {}) !== JSON.stringify(nextCaps)) {
            row.capabilities = nextCaps;
            changed = true;
          }
        }
        if (d.folder && !row.folder) {
          row.folder = d.folder;
          changed = true;
        }
        if (typeof d.status === 'string' && d.status && row.status !== d.status) {
          row.status = d.status;
          changed = true;
        }
        if (typeof d.allowWorkers === 'boolean' || typeof d.workAllowed === 'boolean') {
          const nextPolicy = (typeof row.policyAllowWorkers === 'boolean' ? row.policyAllowWorkers : true) && d.allowWorkers !== false;
          const nextWork = typeof d.workAllowed === 'boolean' ? d.workAllowed : row.deviceWorkAllowed !== false;
          const nextAllow = nextPolicy && nextWork;
          if (row.policyAllowWorkers !== nextPolicy || row.deviceWorkAllowed !== nextWork || row.allowWorkers !== nextAllow) {
            row.policyAllowWorkers = nextPolicy;
            row.deviceWorkAllowed = nextWork;
            row.allowWorkers = nextAllow;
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
    vaultDisabled = false,
    knowledgeScope = null,
    workspaceId = null,
    fencedFolder = null,
    passkeyAllowed = true,
    boardSharing = 'shared',
    hostMcps = 'shared',
    teciApiEnabled = false,
    teciHubUrl = null,
    teciToken = null,
    teciNodes = 0,
    offloadHubUrl = null,
    offloadToken = null,
    activationPreset = 'auto',
    fleetEnabled = true,
    microVmPortalSocket = null,
    microVmContained = false,
    computerCardCapability = null,
    screenControlCapability = null,
    workstationsMcp = null,
    engineOnly = false,
    modelPolicy = null,
    allowLocalActor = false,
    localGpuEndpoint = null,
    localGpuModel = null,
  }) {
    fs.mkdirSync(mcpLeadsDir, { recursive: true, mode: 0o700 });
    const safeId = String(leadId || 'default').replace(/[^A-Za-z0-9_-]/g, '_');
    const catalogPath = path.join(mcpLeadsDir, `${safeId}-${mode.toLowerCase()}.json`);
    const resolvedCwd = path.resolve(cwd || workspaceDir);
    const workspaceEngine = {
      command: nodePath,
      args: [teharnessCli, 'connector', 'toolsengine', resolvedCwd],
    };
    const writeCatalog = (servers) => {
      const serialized = JSON.stringify({ mcpServers: servers }, null, 2) + '\n';
      let existing = '';
      try { existing = fs.readFileSync(catalogPath, 'utf8'); } catch {}
      if (existing !== serialized) replacePrivateFile(catalogPath, serialized, accessPath);
      return { catalogPath, serverNames: Object.keys(servers) };
    };
    if (engineOnly) {
      if (!fs.existsSync(teharnessCli)) throw new Error('The bundled ToolsEngine connector is missing. Reinstall TEHarness.');
      return writeCatalog({ toolsengine: workspaceEngine });
    }
    const servers = hostMcps === 'workspace' ? {} : { ...loadOperatorExtraMcps() };
    const effectiveFleetEnabled = microVmContained ? false : fleetEnabled;
    if (mode !== 'ACT' || effectiveFleetEnabled === false) delete servers.fleet;
    if (microVmContained) {
      delete servers.fleet;
      delete servers.workstations;
    }
    if (boardSharing === 'workspace' || fencedFolder) {
      const boardStrip = ['board', 'lead-board', 'shared-board',
        ...String(process.env.TEHARNESS_ISOLATED_STRIP_MCPS || '').split(',').map((x) => x.trim()).filter(Boolean)];
      for (const boardName of boardStrip) delete servers[boardName];
    }
    if (knowledgeScope?.isolated) {
      delete servers.knowledge;
      for (const b of ['board', 'lead-board', 'shared-board']) delete servers[b];
      const extraStrip = String(process.env.TEHARNESS_ISOLATED_STRIP_MCPS || '')
        .split(',').map((s) => s.trim()).filter(Boolean);
      for (const name of extraStrip) delete servers[name];
    }

    if (fs.existsSync(teharnessCli)) {
      if (servers.toolsengine?.disabled !== true && servers.toolsengine?.enabled !== false) {
        servers.toolsengine = workspaceEngine;
      }
      const hostVaultDir = process.env.TEVAULT_HOME || process.env.TEAA_VAULT_HOME || process.env.TEVAULT_DIR
        || defaultTevaultHome(process.env);
      const effectiveVaultDir = isolatedVaultDir || hostVaultDir;
      const vaultEnv = {
        TEVAULT_HOME: effectiveVaultDir,
        TEAA_VAULT_HOME: effectiveVaultDir,
        TEVAULT_DIR: effectiveVaultDir,
        ...(passkeyAllowed === false ? { TEVAULT_HARDWARE_SECURITY_KEY: '0' } : {}),
      };
      if (!vaultDisabled) {
        servers.tevault = {
          command: nodePath,
          args: [teharnessCli, 'connector', 'tevault'],
          env: vaultEnv,
        };
      }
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
      } else if (!servers.knowledge && knowledgeScope?.configFile && fs.existsSync(knowledgeScope.configFile)) {
        // Host-mode workspace with no operator-supplied Knowledge server: serve the host store through the bundled
        // connector. Leads run with --strict-mcp-config, so without this entry they had no Knowledge at all.
        servers.knowledge = {
          command: nodePath,
          args: [teharnessCli, 'connector', 'knowledge', '--config', knowledgeScope.configFile],
          env: {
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
            // This lead's TECI capability: authorizes only /api/teci/mcp-call for this lead. The catalog file
            // is written 0600 (replacePrivateFile below).
            ...(typeof teciToken === 'string' && teciToken ? { TEHARNESS_TECI_TOKEN: teciToken } : {}),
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
      if (computerCardCapability && typeof computerCardCapability === 'object'
          && computerCardCapability.hubUrl && computerCardCapability.leadId && computerCardCapability.runToken) {
        servers.computer = {
          command: nodePath,
          args: [teharnessCli, 'connector', 'computer'],
          env: {
            TEHARNESS_HUB_URL: String(computerCardCapability.hubUrl),
            TEHARNESS_LEAD_ID: String(computerCardCapability.leadId),
            TEHARNESS_RUN_TOKEN: String(computerCardCapability.runToken),
            ...(workspaceId ? { TEHARNESS_WORKSPACE_ID: String(workspaceId) } : {}),
          },
        };
      }
      if (!microVmContained && screenControlCapability && typeof screenControlCapability === 'object'
          && screenControlCapability.sessionId) {
        const scEnv = {
          TE_SCREEN_SESSION: String(screenControlCapability.sessionId),
        };
        if (screenControlCapability.stateDir) scEnv.TE_SCREEN_STATE_DIR = String(screenControlCapability.stateDir);
        if (screenControlCapability.display) scEnv.TE_SCREEN_DISPLAY = String(screenControlCapability.display);
        if (screenControlCapability.allowSignIn) scEnv.TE_SCREEN_ALLOW_SIGN_IN = '1';
        servers['screen-control'] = {
          command: nodePath,
          args: [teharnessCli, 'connector', 'screen-control'],
          env: scEnv,
        };
      }
      if (!microVmContained && workstationsMcp && typeof workstationsMcp === 'object' && workstationsMcp.command) {
        servers.workstations = {
          command: String(workstationsMcp.command),
          args: Array.isArray(workstationsMcp.args) ? workstationsMcp.args.map(String) : [],
          env: workstationsMcp.env && typeof workstationsMcp.env === 'object' ? { ...workstationsMcp.env } : {},
        };
      }
    }

    // The runtime that serves the hub: the hub admits a lead only through its own entry file.
    const leadFleetCli = activeFleetCli();
    if (enabled && mode === 'ACT' && effectiveFleetEnabled !== false && fs.existsSync(leadFleetCli) && fs.existsSync(ownerContextFile)) {
      const effectiveAllowLocal = Boolean(allowLocalActor || ['local', 'turbo'].includes(modelPolicy) || modelPolicy === 'mixed');
      if ((['local', 'turbo'].includes(modelPolicy) || modelPolicy === 'mixed') && localGpuEndpoint && localGpuModel) {
        ensureLocalGpuFleetConnection({
          fleetStateRoot,
          fleetCliPath: leadFleetCli,
          endpointUrl: localGpuEndpoint,
          model: localGpuModel,
          logger: hubLog,
        });
      }
      const actor = mapLeadProviderToFleetActor(provider, { allowLocal: effectiveAllowLocal });
      const fleetEnv = {
        TOOLSENABLED_COMPUTERS_CONFIG: computersFile,
        FLEET_AUTOMATIC_MODEL_SELECTION: '1',
        TEHARNESS_TECI_NODES: String(['local', 'turbo'].includes(modelPolicy) ? 0 : (teciApiEnabled && Number.isSafeInteger(teciNodes) && teciNodes > 0 ? teciNodes : 0)),
        TEHARNESS_ACTIVATION_PRESET: String(activationPreset || 'auto'),
        ...(modelPolicy ? { TEHARNESS_MODEL_POLICY: String(modelPolicy) } : {}),
        ...(localGpuEndpoint ? { TEHARNESS_LOCAL_GPU_ENDPOINT: String(localGpuEndpoint) } : {}),
        ...(localGpuModel ? { TEHARNESS_LOCAL_GPU_MODEL: String(localGpuModel) } : {}),
        ...(!microVmContained && !['local', 'turbo'].includes(modelPolicy) && offloadHubUrl && offloadToken ? {
          TEHARNESS_OFFLOAD_URL: `${String(offloadHubUrl).replace(/\/+$/, '')}/api/offload/claim`,
          TEHARNESS_OFFLOAD_TOKEN: String(offloadToken),
          TEHARNESS_OFFLOAD_LEAD_ID: String(leadId || ''),
        } : {}),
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
      publishRemoteKnowledge({ knowledgeScope, workspaceId });
      servers.fleet = {
        command: nodePath,
        args: [
          leadFleetCli, 'serve', '--attach',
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

    return writeCatalog(servers);
  }

  function browserSignInCatalog(leadId, env) {
    fs.mkdirSync(mcpLeadsDir, { recursive: true, mode: 0o700 });
    const safeId = String(leadId).replace(/[^A-Za-z0-9_-]/g, '_');
    const file = path.join(mcpLeadsDir, safeId + '-browser-sign-in.json');
    const command = resolveStableReleasePath(fileURLToPath(new URL('./browser-sign-in-mcp.mjs', import.meta.url)));
    replacePrivateFile(file, JSON.stringify({ mcpServers: { browser: { command: nodePath, args: [command], env } } }), accessPath);
    return file;
  }

  function readSupervisorStatus() {
    if (lifecycle !== 'independent') return null;
    const sup = readPrivateJson(supervisorRecordFile);
    return sup && typeof sup === 'object' ? sup : null;
  }

  function wasHubStarted() {
    if (lastKnownHubPid !== null || hubPid !== null) return true;
    if (lifecycle === 'independent') {
      if (fs.existsSync(hubRecordFile) || fs.existsSync(supervisorRecordFile)) return true;
    }
    return readTrackedContracts().some((c) => !['completed', 'failed', 'cancelled'].includes(String(c?.status || '').toLowerCase()));
  }

  function getQuickSummary() {
    const liveHub = lifecycle === 'independent' ? readServingHub() : null;
    const running = lifecycle === 'independent' ? Boolean(liveHub) : Boolean(hubProc && hubProc.exitCode === null);
    const currentPid = lifecycle === 'independent' ? (liveHub?.pid ?? null) : hubPid;
    const sup = readSupervisorStatus();
    const hubPidChanged = Boolean(lastKnownHubPid && currentPid && currentPid !== lastKnownHubPid);
    const wasStarted = wasHubStarted();
    const fraPeers = lastFraDevices.filter((d) => d.computerId !== localComputerId);
    const winPeers = fraPeers.filter((d) => d.platform === 'win32' && d.allowWorkers);
    const teciInfo = typeof getTeciStatus === 'function' ? getTeciStatus() : null;
    return {
      enabled: Boolean(enabled),
      running,
      hubPid: currentPid,
      hubLifecycle: lifecycle,
      wasStarted,
      hubPidChanged,
      supervisorRestartCount: Number(sup?.restartCount || 0) || 0,
      lastRecoveryReport: lastRecoveryReport ? {
        ok: Boolean(lastRecoveryReport.ok),
        trigger: lastRecoveryReport.trigger,
        at: lastRecoveryReport.at,
        hubPid: lastRecoveryReport.hubPid,
        hubRestarted: Boolean(lastRecoveryReport.hubRestarted),
        verifiedCount: lastRecoveryReport.verifiedContracts?.length || 0,
        resumedCount: lastRecoveryReport.resumedContracts?.length || 0,
        waitingCount: lastRecoveryReport.waitingContracts?.length || 0,
        unrecoveredCount: lastRecoveryReport.unrecoveredContracts?.length || 0,
        error: lastRecoveryReport.error || null,
      } : null,
      ...(lifecycle === 'independent' ? {
        hubIsolation: liveHub ? (hubIsolation || 'external') : null,
        hubSince: liveHub?.since || null,
        pendingHubUpgrade: liveHub ? pendingUpgrade : null,
      } : {}),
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

  // TEHarness shutdown. An independent hub keeps running with its workers and contracts and the
  // next TEHarness start attaches to it; only an explicit stopHub request stops it.
  async function stop({ stopHub = false } = {}) {
    stopping = true;
    if (upgradeTimer) { clearInterval(upgradeTimer); upgradeTimer = null; }
    if (contractWatchTimer) { clearInterval(contractWatchTimer); contractWatchTimer = null; }
    if (lifecycle === 'independent') {
      hubProc = null;
      currentLaunch = null;
      const live = readServingHub();
      if (stopHub && live) await stopServingHub(live, 'explicit stop');
      attachedHub = null;
      hubPid = null;
      return;
    }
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
    fxSelectionProfile = undefined,
    allowOpenPoints = undefined,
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
        ...(typeof fxSelectionProfile === 'string' && fxSelectionProfile ? { fxSelectionProfile } : {}),
        ...(typeof allowOpenPoints === 'boolean' ? { allowOpenPoints } : {}),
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

  function extractWorkContractIds(workSummary) {
    const ids = new Set();
    if (!workSummary || typeof workSummary !== 'object') return ids;
    const scanList = (list) => {
      if (!Array.isArray(list)) return;
      for (const item of list) {
        const cid = item?.contractId || item?.contract?.contractId || item?.id;
        if (typeof cid === 'string' && cid.trim()) ids.add(cid.trim());
      }
    };
    scanList(workSummary.contracts);
    scanList(workSummary.active);
    scanList(workSummary.waiting);
    scanList(workSummary.queued);
    scanList(workSummary.items);
    scanList(workSummary.recoveryRequired);
    scanList(workSummary.work);
    if (workSummary.contracts && typeof workSummary.contracts === 'object' && !Array.isArray(workSummary.contracts)) {
      for (const [k, v] of Object.entries(workSummary.contracts)) {
        const cid = v?.contractId || k;
        if (typeof cid === 'string' && cid.trim()) ids.add(cid.trim());
      }
    }
    return ids;
  }

  async function reconcileAfterRestart({ trigger = 'hub-restart', resumeInterrupted = true, previousHubPid = null } = {}) {
    const at = new Date().toISOString();
    if (!enabled) {
      lastRecoveryReport = {
        ok: true,
        skipped: true,
        trigger,
        at,
        hubPid: null,
        previousHubPid: null,
        hubRestarted: false,
        supervisorRestartCount: 0,
        verifiedContracts: [],
        resumedContracts: [],
        waitingContracts: [],
        unrecoveredContracts: [],
        error: null,
      };
      return lastRecoveryReport;
    }

    const prevPid = Number.isSafeInteger(previousHubPid) ? previousHubPid : lastKnownHubPid;
    let startErr = null;
    try {
      await ensureStarted();
    } catch (err) {
      startErr = String(err?.message || err).slice(0, 240);
    }

    const liveHub = lifecycle === 'independent' ? readServingHub() : null;
    const currentPid = lifecycle === 'independent' ? (liveHub?.pid ?? null) : (hubProc && hubProc.exitCode === null ? hubPid : null);
    const serving = currentPid ? await hubServing().catch(() => false) : false;
    if (serving && currentPid) lastKnownHubPid = currentPid;
    const sup = readSupervisorStatus();
    const hubRestarted = Boolean(prevPid && currentPid && prevPid !== currentPid);

    if (!serving || !currentPid) {
      lastRecoveryReport = {
        ok: false,
        trigger,
        at,
        hubPid: currentPid,
        previousHubPid: prevPid,
        hubRestarted,
        supervisorRestartCount: Number(sup?.restartCount || 0) || 0,
        verifiedContracts: [],
        resumedContracts: [],
        waitingContracts: [],
        unrecoveredContracts: [],
        error: startErr || 'Fleet hub is not serving after restart.',
      };
      return lastRecoveryReport;
    }

    const tracked = readTrackedContracts();
    const workSummary = await readHubWorkSummary().catch(() => null);
    const candidateMap = new Map();
    const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled']);
    for (const item of tracked) {
      const cid = typeof item?.contractId === 'string' ? item.contractId.trim() : '';
      if (!cid) continue;
      const st = String(item.status || '').toLowerCase();
      if (!TERMINAL_STATUSES.has(st)) {
        candidateMap.set(cid, { contractId: cid, idempotencyKey: item.idempotencyKey || '', priorStatus: st || 'unknown' });
      }
    }
    const activeWorkIds = new Set(extractWorkContractIds(workSummary));
    for (const cid of activeWorkIds) {
      if (!candidateMap.has(cid)) {
        candidateMap.set(cid, { contractId: cid, idempotencyKey: '', priorStatus: 'active' });
      }
    }

    const verifiedContracts = [];
    const resumedContracts = [];
    const waitingContracts = [];
    const unrecoveredContracts = [];
    const RESUMABLE_STATUSES = new Set(['recovery_required', 'interrupted', 'stalled', 'paused', 'quiescent']);

    for (const candidate of candidateMap.values()) {
      const insp = await inspectContract({ contractId: candidate.contractId, idempotencyKey: candidate.idempotencyKey, timeoutSec: 20 }).catch(() => ({ ok: false }));
      let d = insp.ok ? unwrapContractRecord(insp.data) : null;
      let st = String(d?.status || '').toLowerCase();

      if (!insp.ok || !st) {
        const inspectErrText = `${insp.data?.code || ''} ${insp.data?.error || ''} ${insp.data?.message || ''}`;
        const definitivelyMissing = /\b(contract_not_found|not_found|not found|unknown contract|404)\b/i.test(inspectErrText);
        if (definitivelyMissing && !activeWorkIds.has(candidate.contractId)) {
          updateTrackedContract(candidate.contractId, { status: 'cancelled', checkedStatus: 'missing_on_hub' });
          verifiedContracts.push({ contractId: candidate.contractId, status: 'cancelled', hubPid: currentPid, prunedStale: true });
          continue;
        }
        unrecoveredContracts.push({
          contractId: candidate.contractId,
          status: 'unreachable',
          reason: String(insp.data?.message || insp.data?.error || 'contract_inspect_failed').slice(0, 180),
        });
        continue;
      }

      if (RESUMABLE_STATUSES.has(st) && resumeInterrupted) {
        // A V6 hub reports the task revision under `execution`; without it every resume is refused.
        const taskRevision = d?.execution?.taskRevision ?? d?.taskRevision;
        const resumeArgs = {
          contractId: candidate.contractId,
          ...(Number.isSafeInteger(d?.revision) ? { expectedRevision: d.revision } : {}),
          ...(Number.isSafeInteger(taskRevision) ? { expectedTaskRevision: taskRevision } : {}),
          ...(Number.isSafeInteger(d?.controlRevision) ? { expectedControlRevision: d.controlRevision } : {}),
        };
        const res = await callTool('fleet.contract.resume', resumeArgs, { timeoutSec: 30 }).catch(() => ({ ok: false }));
        const reinsp = await inspectContract({ contractId: candidate.contractId, timeoutSec: 20 }).catch(() => ({ ok: false }));
        const rd = reinsp.ok ? unwrapContractRecord(reinsp.data) : d;
        const rst = String(rd?.status || st).toLowerCase();
        if (res.ok || LIVE_STATUSES.has(rst) || WAITING_STATUSES.has(rst) || rst === 'completed' || rst === 'cancelled') {
          resumedContracts.push({ contractId: candidate.contractId, previousStatus: st, status: rst, hubPid: currentPid });
          if (WAITING_STATUSES.has(rst)) {
            waitingContracts.push({ contractId: candidate.contractId, status: rst, hubPid: currentPid });
          } else {
            verifiedContracts.push({ contractId: candidate.contractId, status: rst, hubPid: currentPid });
          }
          continue;
        }
        // A contract that was already paused prior to this hub restart and is not listed
        // as active work on the hub was not broken by this restart; keep it tracked as waiting
        // instead of permanently poisoning lastRecoveryReport across every future restart.
        if (st === 'paused' && rst === 'paused' && candidate.priorStatus === 'paused' && !activeWorkIds.has(candidate.contractId)) {
          waitingContracts.push({ contractId: candidate.contractId, status: rst, hubPid: currentPid, priorPaused: true });
          verifiedContracts.push({ contractId: candidate.contractId, status: rst, hubPid: currentPid, priorPaused: true });
          continue;
        }
        unrecoveredContracts.push({
          contractId: candidate.contractId,
          status: rst,
          reason: String(res.data?.message || res.data?.error || `resume_failed_from_${st}`).slice(0, 180),
        });
        continue;
      }

      if (st === 'completed' || LIVE_STATUSES.has(st)) {
        if (st === 'completed') updateTrackedContract(candidate.contractId, { status: 'completed', checkedStatus: st });
        verifiedContracts.push({ contractId: candidate.contractId, status: st, hubPid: currentPid });
      } else if (WAITING_STATUSES.has(st)) {
        waitingContracts.push({ contractId: candidate.contractId, status: st, hubPid: currentPid });
        verifiedContracts.push({ contractId: candidate.contractId, status: st, hubPid: currentPid });
      } else if (st === 'failed') {
        updateTrackedContract(candidate.contractId, { status: 'failed', checkedStatus: st });
        if (!hubRestarted) {
          verifiedContracts.push({ contractId: candidate.contractId, status: st, hubPid: currentPid, settledOnSurvivingHub: true });
        } else {
          unrecoveredContracts.push({
            contractId: candidate.contractId,
            status: st,
            reason: String(d?.failure?.message || d?.error?.message || d?.checkedOutcome?.reason || 'contract_failed_across_restart').slice(0, 180),
          });
        }
      } else if (st === 'cancelled') {
        updateTrackedContract(candidate.contractId, { status: 'cancelled', checkedStatus: st });
        verifiedContracts.push({ contractId: candidate.contractId, status: st, hubPid: currentPid });
      } else {
        unrecoveredContracts.push({
          contractId: candidate.contractId,
          status: st,
          ...(st === 'unreachable' && d?.reachability?.code === 'FLEET_V5_COMPUTER_UNREACHABLE'
              && d.contractId === candidate.contractId && typeof d.computerId === 'string' && d.computerId
            ? { computerId: d.computerId, reason: 'remote_computer_unreachable' }
            : { reason: `unrecognized_contract_status_${st}` }),
        });
      }
    }

    lastRecoveryReport = {
      ok: unrecoveredContracts.length === 0,
      trigger,
      at,
      hubPid: currentPid,
      previousHubPid: prevPid,
      hubRestarted,
      supervisorRestartCount: Number(sup?.restartCount || 0) || 0,
      verifiedContracts,
      resumedContracts,
      waitingContracts,
      unrecoveredContracts,
      error: unrecoveredContracts.length ? `${unrecoveredContracts.length} Fleet contract(s) did not recover` : null,
    };
    return lastRecoveryReport;
  }

  async function checkHealthAndRecover({ trigger = 'doctor-watchdog' } = {}) {
    if (!enabled || stopping || !wasHubStarted()) return { ok: true, skipped: true, recovered: false, hubRestarted: false };
    const prevPid = lastKnownHubPid;
    const liveHub = lifecycle === 'independent' ? readServingHub() : null;
    const currentPid = lifecycle === 'independent' ? (liveHub?.pid ?? null) : (hubProc && hubProc.exitCode === null ? hubPid : null);
    const serving = currentPid ? await hubServing().catch(() => false) : false;
    const pidChanged = Boolean(prevPid && currentPid && prevPid !== currentPid);
    const sup = readSupervisorStatus();
    if (serving && currentPid && !pidChanged) {
      if (!lastKnownHubPid) lastKnownHubPid = currentPid;
      return {
        ok: true,
        recovered: false,
        hubRestarted: false,
        hubPid: currentPid,
        supervisorRestartCount: Number(sup?.restartCount || 0) || 0,
      };
    }
    const report = await reconcileAfterRestart({
      trigger: !serving ? `${trigger}:fleet-crash-recovery` : `${trigger}:fleet-supervisor-restart`,
      resumeInterrupted: true,
      previousHubPid: prevPid,
    });
    return {
      ...report,
      recovered: true,
      hubRestarted: Boolean(report.hubRestarted || !serving || pidChanged),
    };
  }

  async function restartHubAndVerify({ reason = 'doctor-fleet-restart', resumeInterrupted = true } = {}) {
    if (!enabled) {
      return { ok: false, error: 'fleet_disabled', message: 'Fleet hub is disabled on this TEHarness instance.' };
    }
    const liveBefore = lifecycle === 'independent' ? readServingHub() : null;
    const previousHubPid = lifecycle === 'independent' ? (liveBefore?.pid ?? lastKnownHubPid) : (hubPid ?? lastKnownHubPid);
    if (lifecycle === 'independent') {
      if (liveBefore) {
        await stopServingHub(liveBefore, reason);
      }
      attachedHub = null;
      hubPid = null;
    } else if (hubProc && hubProc.exitCode === null) {
      await stopServingHub({ pid: hubProc.pid, entry: fleetCli }, reason).catch(() => {
        try { hubProc.kill('SIGTERM'); } catch {}
      });
      hubProc = null;
      hubPid = null;
    }
    const report = await reconcileAfterRestart({
      trigger: reason,
      resumeInterrupted,
      previousHubPid,
    });
    return {
      ...report,
      previousHubPid,
      restarted: Boolean(report.hubPid && report.hubPid !== previousHubPid),
    };
  }

  const bridge = {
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
    getLastFraSyncMs: () => lastFraSyncMs,
    recordPeerCapabilities,
    ensureLeadMcpCatalog,
    ensureLocalGpuConnection: ({ endpointUrl, model }) => ensureLocalGpuFleetConnection({
      fleetStateRoot,
      fleetCliPath: activeFleetCli(),
      endpointUrl,
      model,
      logger: hubLog,
    }),
    browserSignInCatalog,
    writeLeadRequestFacts,
    removeLeadRequestFacts,
    sweepDeadRequestFacts,
    getQuickSummary,
    getDetailedStatus,
    reconcileAfterRestart,
    readRecoveryContract,
    checkHealthAndRecover,
    restartHubAndVerify,
    getLastRecoveryReport: () => (lastRecoveryReport ? structuredClone(lastRecoveryReport) : null),
    stop,
    remoteKnowledgeFile,
    publishRemoteKnowledge,
    // J2: contract-completion wake subscription for lead-submitted Fleet contracts (0 idle timers when empty).
    watchLeadContract({ leadId, contractId, title = '', parentRoute = null } = {}) {
      const cid = String(contractId || '').trim();
      const lid = String(leadId || '').trim();
      if (!cid || !lid || notifiedLeadContracts.has(cid)) return false;
      if (watchedLeadContracts.get(cid)?.leadId === lid) return true;
      watchedLeadContracts.set(cid, { leadId: lid, contractId: cid, title: String(title || '').slice(0, 160), parentRoute, addedAt: Date.now() });
      if (!contractWatchTimer && !stopping && typeof onContractCompleted === 'function') {
        contractWatchTimer = setInterval(() => { if (!stopping) void bridge.pollWatchedContracts().catch(() => {}); }, Math.max(50, Number(contractWatchIntervalMs) || 5000));
        contractWatchTimer.unref?.();
      }
      return true;
    },
    countLeadContracts(leadId) {
      return [...watchedLeadContracts.values()].filter((entry) => entry.leadId === leadId).length;
    },
    unwatchLeadContracts(leadId) {
      const lid = String(leadId || '').trim();
      for (const [cid, entry] of watchedLeadContracts.entries()) {
        if (entry.leadId === lid) watchedLeadContracts.delete(cid);
      }
      if (watchedLeadContracts.size === 0 && contractWatchTimer) {
        clearInterval(contractWatchTimer);
        contractWatchTimer = null;
      }
    },
    async pollWatchedContracts() {
      if (stopping || contractWatchInFlight || watchedLeadContracts.size === 0) return [];
      contractWatchInFlight = true;
      const completed = [];
      try {
        for (const [cid, entry] of [...watchedLeadContracts.entries()]) {
          if (stopping) break;
          const insp = await inspectContract({ contractId: cid, timeoutSec: 15 }).catch(() => null);
          const rec = insp?.ok ? unwrapContractRecord(insp.data) : null;
          const status = String(rec?.status || '').toLowerCase();
          if (!rec) continue;
          if (!TERMINAL_CONTRACT_STATUSES.has(status)) {
            const stop = contractStop(rec);
            if (stop && stop.summary !== entry.toldStop && typeof onContractCompleted === 'function') {
              entry.stops = (entry.stops || 0) + 1;
              const noticeId = `${cid}:stop-${entry.stops}:${crypto.createHash('sha256').update(stop.summary).digest('hex').slice(0, 12)}`;
              try { await onContractCompleted({ ...entry, ...stop, noticeId, contract: rec }); } catch { /* callback error isolated from watcher poll */ }
            }
            entry.toldStop = stop?.summary || null;
            continue;
          }
          watchedLeadContracts.delete(cid);
          if (notifiedLeadContracts.has(cid)) continue;
          notifiedLeadContracts.add(cid);
          const items = Array.isArray(rec.reportedOutcome?.items) ? rec.reportedOutcome.items : [];
          const summary = items.map((i) => i?.text || i?.summary || '').filter(Boolean).join('\n').trim()
            || String(rec.failure?.message || rec.failure?.reason || '').trim()
            || `Contract ${cid} reached status ${status}.`;
          const ev = { ...entry, status, summary, contract: rec };
          completed.push(ev);
          if (typeof onContractCompleted === 'function') {
            try { await onContractCompleted(ev); } catch {}
          }
        }
        if (watchedLeadContracts.size === 0 && contractWatchTimer) {
          clearInterval(contractWatchTimer);
          contractWatchTimer = null;
        }
        return completed;
      } finally {
        contractWatchInFlight = false;
      }
    },
    hubLifecycle: lifecycle,
    stateRoot: fleetStateRoot,
    get fleetCli() { return activeFleetCli(); },
    getActiveFleetCli: () => activeFleetCli(),
    refreshCatalogFleetEntry(catalogPath) {
      if (!catalogPath || !fs.existsSync(catalogPath)) return false;
      const liveCli = activeFleetCli();
      if (!liveCli || !fs.existsSync(liveCli)) return false;
      try {
        const doc = parseLocalJson(fs.readFileSync(accessPath(catalogPath)));
        const args = doc?.mcpServers?.fleet?.args;
        if (!Array.isArray(args) || !args.length || args[0] === liveCli) return false;
        if (!/(?:^|[\\/])fleetV[0-9]+\.js$/.test(String(args[0] || ''))) return false;
        args[0] = liveCli;
        replacePrivateFile(catalogPath, JSON.stringify(doc, null, 2) + '\n', accessPath);
        return true;
      } catch {
        return false;
      }
    },
    async inspectHub() {
      const live = readServingHub({ verifyIdentity: true });
      if (!live) return { running: false };
      const status = await readHubStatus(cliFor(live));
      const sup = readPrivateJson(supervisorRecordFile);
      const workers = Array.isArray(status?.workers) ? status.workers : [];
      return {
        running: true,
        pid: live.pid,
        verified: live.verified,
        answersStatus: Boolean(status),
        since: live.since,
        entry: live.entry,
        isolation: sup && sup.hubPid === live.pid ? (sup.isolation || 'session') : 'external',
        unit: sup && sup.hubPid === live.pid ? (sup.unit || null) : null,
        idle: hubIsIdle(status),
        workers: workers.length,
        activeWorkers: workers.filter(w => w && (w.turn === 'running' || w.state === 'starting' || w.pid)).length,
        attachedLeads: Math.max(0, (Number(status?.orchestratorCounts?.attached) || 0) - (Number(status?.orchestratorCounts?.oneShotAttached) || 0)),
        upgradeReason: upgradeReason(live),
      };
    },
    async stopHub() {
      const live = readServingHub({ verifyIdentity: true });
      return live ? stopServingHub(live, 'explicit stop') : false;
    },
  };
  return bridge;
}
