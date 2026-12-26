#!/usr/bin/env node
// Account-bound & workspace-scoped native placement + remote-lead + reverse-MCP transport.
// Device credentials never enter the TESI engine or guest; all calls authenticate via the local broker (:4470).
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
import {scopeRelativePath} from './guest-connected-computer.mjs';
import {serveGuestMcp} from './guest-connected-computer.mjs';

const requireFromHere = createRequire(import.meta.url);
const DIRECT_WORK_METHODS = new Set([
  'exec',
  'linuxRuntimeProbe',
  'linuxWorktreeSync',
  'linuxWorktreeExec',
  'linuxWorktreeExport',
  'linuxWorktreeCleanup',
]);
const WORKER_MCP_METHODS = new Set(['submit', 'resume', 'amend', 'answer']);
const IDEMPOTENT_WORK_METHODS = new Set(['options', 'inspect', 'events', 'determinacy', 'review', 'library']);

const AGY_CONNECT_EFFORT_SUFFIX_RE = /^(.+)-(minimal|low|medium|high|xhigh|max|ultra)$/i;
const AGY_CONNECT_EFFORT_FAMILIES = Object.freeze({
  'gemini-4-neon': Object.freeze(['low', 'medium', 'high', 'xhigh']),
  'gemini-4-carbon': Object.freeze(['low', 'medium', 'high']),
  'gemini-4-hydrogen': Object.freeze(['low', 'medium', 'high', 'xhigh']),
});

/**
 * Keep Antigravity/Gemini Connect contracts free of `--model *-xhigh --effort medium` conflicts.
 * Returns the original object untouched when no adjustment is needed.
 */
function clampAgyFamilyEffort(familyEfforts, rawEffort) {
  let req = typeof rawEffort === 'string' ? rawEffort.trim().toLowerCase() : '';
  if (req === 'minimal') req = 'low';
  if (req === 'max' || req === 'ultra') req = 'xhigh';
  if (familyEfforts.includes(req)) return req;
  if (req === 'xhigh' && familyEfforts.includes('high')) return 'high';
  return familyEfforts.includes('high') ? 'high' : familyEfforts[0];
}

export function normalizeConnectWorkContract(contract) {
  if (!contract || typeof contract !== 'object' || Array.isArray(contract)) return contract;
  const prov = String(contract.provider || '').trim().toLowerCase();
  if (prov !== 'gemini' && prov !== 'antigravity' && prov !== 'agy') return contract;
  const normProv = prov === 'agy' ? 'antigravity' : contract.provider;
  const model = typeof contract.model === 'string' ? contract.model.trim() : '';
  if (!model) {
    return normProv !== contract.provider ? { ...contract, provider: normProv } : contract;
  }
  const suffix = AGY_CONNECT_EFFORT_SUFFIX_RE.exec(model);
  if (suffix) {
    const baseKey = suffix[1].toLowerCase();
    const familyEfforts = Object.hasOwn(AGY_CONNECT_EFFORT_FAMILIES, baseKey) ? AGY_CONNECT_EFFORT_FAMILIES[baseKey] : null;
    const alignedEffort = familyEfforts ? clampAgyFamilyEffort(familyEfforts, suffix[2]) : suffix[2].toLowerCase();
    const normalizedModel = familyEfforts ? `${baseKey}-${alignedEffort}` : model;
    if (contract.provider === normProv && contract.vendorEffort === alignedEffort && contract.model === normalizedModel) return contract;
    return { ...contract, provider: normProv, model: normalizedModel, vendorEffort: alignedEffort };
  }
  if (/^gemini-pro-orchestrator(?:$|-)/i.test(model)) {
    if (contract.provider === normProv && contract.vendorEffort === undefined && contract.model === model) return contract;
    const next = { ...contract, provider: normProv, model };
    delete next.vendorEffort;
    return next;
  }
  const lowerModel = model.toLowerCase();
  const familyEfforts = Object.hasOwn(AGY_CONNECT_EFFORT_FAMILIES, lowerModel) ? AGY_CONNECT_EFFORT_FAMILIES[lowerModel] : null;
  if (familyEfforts) {
    const eff = clampAgyFamilyEffort(familyEfforts, contract.vendorEffort);
    const fullModel = `${lowerModel}-${eff}`;
    if (contract.provider === normProv && contract.model === fullModel && contract.vendorEffort === eff) return contract;
    return { ...contract, provider: normProv, model: fullModel, vendorEffort: eff };
  }
  return normProv !== contract.provider ? { ...contract, provider: normProv } : contract;
}

function resolveLocalSibling(relFromTree) {
  const candidates = [];
  if (typeof process.env.TESI_PRODUCT_TREE === 'string' && process.env.TESI_PRODUCT_TREE.trim()) {
    candidates.push(path.resolve(process.env.TESI_PRODUCT_TREE.trim(), relFromTree));
  }
  candidates.push(
    path.resolve(MODULE_DIR, '..', relFromTree),
    path.resolve(MODULE_DIR, '..', '..', '..', '..', relFromTree),
    path.resolve(MODULE_DIR, '..', 'tree', relFromTree),
  );
  // Customer VM bootstrap fallback: /opt/tesi/bootstrap/guest-connected-work.mjs resolves the active product tree.
  const productsRoot = path.resolve(MODULE_DIR, '..', 'products');
  if (fs.existsSync(productsRoot)) {
    const currentTree = path.join(productsRoot, 'current', 'tree', relFromTree);
    candidates.push(currentTree);
    try {
      const entries = fs.readdirSync(productsRoot, { withFileTypes: true })
        .filter((e) => e.isDirectory() && /^[0-9a-f]{64}$/.test(e.name))
        .map((e) => {
          const full = path.join(productsRoot, e.name, 'tree', relFromTree);
          let mtimeMs = 0;
          try { mtimeMs = fs.statSync(full).mtimeMs; } catch { mtimeMs = 0; }
          return { full, mtimeMs };
        })
        .filter((e) => e.mtimeMs > 0)
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const e of entries) candidates.push(e.full);
    } catch { /* ignore unreadable products dir */ }
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

// ---- Knowledge attach (TEHarness, 2026-12-05) ----
// TEHarness ships this transport at server/vendor/fleet/connected-computer/ with its helpers in server/lib/. The TESI
// product-tree paths below never exist in a TEHarness build, which is why every remote turn ran without Knowledge
// from 2026-12-02 to 2026-12-05 and nothing said so. Helpers are now found in both layouts, every miss carries a
// reason, a submit that cannot attach Knowledge is refused by default, and knowledgeAttachSelfCheck() is a release
// gate that proves the path with a real Knowledge server.
const TEHARNESS_LIB_DIR = path.resolve(MODULE_DIR, '..', '..', '..', 'lib');
export const KNOWLEDGE_UNAVAILABLE_CODE = 'KNOWLEDGE_UNAVAILABLE';
export const KNOWLEDGE_MISS_NOTICE_PREFIX = '[SYSTEM NOTICE: KNOWLEDGE NOT ATTACHED';

function resolveBundledHelper(teharnessName, tesiRel) {
  const bundled = path.join(TEHARNESS_LIB_DIR, teharnessName);
  if (fs.existsSync(bundled)) return bundled;
  return tesiRel ? resolveLocalSibling(tesiRel) : null;
}

let workerMcpLoadError = null;
async function loadWorkerMcpSupport() {
  workerMcpLoadError = null;
  const muxPath = resolveBundledHelper('mcp-reverse-mux.mjs', path.join('src', 'mcp-reverse-mux.mjs'));
  if (!muxPath) {
    workerMcpLoadError = 'reverse_mcp_mux_missing_in_build';
    return null;
  }
  let createReverseMcpMux;
  try {
    createReverseMcpMux = (await import(pathToFileURL(muxPath).href))?.createReverseMcpMux;
  } catch (err) {
    workerMcpLoadError = `reverse_mcp_mux_unloadable:${String(err?.code || err?.message || 'error').slice(0, 80)}`;
    return null;
  }
  if (typeof createReverseMcpMux !== 'function') {
    workerMcpLoadError = 'reverse_mcp_mux_unloadable';
    return null;
  }
  // TESI layout only: instance-root resolver. TEHarness resolves catalogs per workspace in the hub instead.
  let resolveWorkerInstanceMcps = null;
  const resolverPath = resolveLocalSibling(path.join('vendor', 'fleet', 'runtime', 'src', 'lib', 'worker-instance-mcps.js'));
  if (resolverPath && !resolverPath.startsWith(path.resolve(MODULE_DIR, '..') + path.sep + 'runtime' + path.sep)) {
    try {
      const resolver = requireFromHere(resolverPath);
      if (typeof resolver?.resolveWorkerInstanceMcps === 'function') resolveWorkerInstanceMcps = resolver.resolveWorkerInstanceMcps;
    } catch { /* recorded as a miss at dispatch if no catalog is injected */ }
  }
  let remoteTurnKnowledge = null;
  const knowledgePath = resolveBundledHelper('remote-turn-knowledge.mjs', null);
  if (knowledgePath) {
    try { remoteTurnKnowledge = await import(pathToFileURL(knowledgePath).href); }
    catch (err) { workerMcpLoadError = `remote_turn_knowledge_unloadable:${String(err?.code || err?.message || 'error').slice(0, 80)}`; }
  }
  let workspaceKnowledge = null;
  const wsKnowledgePath = resolveBundledHelper('workspace-knowledge.mjs', null);
  if (wsKnowledgePath) {
    try { workspaceKnowledge = await import(pathToFileURL(wsKnowledgePath).href); }
    catch { /* optional unless --state-dir resolves workspace catalog */ }
  }
  return { createReverseMcpMux, resolveWorkerInstanceMcps, remoteTurnKnowledge, workspaceKnowledge, muxPath, knowledgePath };
}

// 'strict' (default) refuses a remote submit that cannot attach Knowledge. 'notice' is an explicit operator opt-out.
export function remoteKnowledgePolicy(value, env = process.env) {
  const raw = String(value ?? env?.TEHARNESS_REMOTE_KNOWLEDGE ?? '').trim().toLowerCase();
  return raw === 'notice' ? 'notice' : 'strict';
}

export function knowledgeMissNotice(reason) {
  return `${KNOWLEDGE_MISS_NOTICE_PREFIX} to this turn (reason: ${reason}). This is a delivery fault in the product, `
    + 'not your fault. In your first sentence to the user, say that Knowledge was unavailable for this turn, and do not '
    + 'claim to have read, checked or updated Knowledge.]\n\n';
}

export function withKnowledgeMissNotice(args, reason) {
  const objective = args?.contract?.objective;
  if (typeof objective !== 'string' || objective.startsWith(KNOWLEDGE_MISS_NOTICE_PREFIX)) return args;
  return { ...args, contract: { ...args.contract, objective: knowledgeMissNotice(reason) + objective } };
}

export function knowledgeUnavailableMessage(reason, where = 'the connected computer') {
  return `${KNOWLEDGE_UNAVAILABLE_CODE}: Knowledge could not be attached to this turn on ${where} (${reason}), so the turn `
    + 'was not started. Remote turns never run without Knowledge unless TEHARNESS_REMOTE_KNOWLEDGE=notice is set.';
}

const IGNORED_STDIO_PIPE_CODES = new Set([
  'EPIPE',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_WRITE_AFTER_END',
  'ECONNRESET',
]);

export function guardStdioBrokenPipe(stream) {
  if (!stream || typeof stream.on !== 'function' || stream.__tesiBrokenPipeGuarded) return;
  Object.defineProperty(stream, '__tesiBrokenPipeGuarded', { value: true, enumerable: false, configurable: true });
  const onStreamError = (err) => {
    if (IGNORED_STDIO_PIPE_CODES.has(err?.code)) return;
    const listeners = typeof stream.listeners === 'function' ? stream.listeners('error') : [];
    const hasExternal = listeners.some((fn) => !fn?.__teharnessPipeGuard);
    const guards = listeners.filter((fn) => fn?.__teharnessPipeGuard);
    if (!hasExternal && (guards.length === 0 || guards[guards.length - 1] === onStreamError)) {
      throw err;
    }
  };
  onStreamError.__teharnessPipeGuard = true;
  stream.on('error', onStreamError);
}

function safeStdioWrite(stream, text) {
  if (!stream || stream.destroyed || stream.writableEnded || stream.writable === false) return false;
  try {
    stream.write(text);
    return true;
  } catch (err) {
    if (IGNORED_STDIO_PIPE_CODES.has(err?.code)) return false;
    throw err;
  }
}

function reportKnowledgeMiss({ pairId, method, reason, policy }) {
  guardStdioBrokenPipe(process.stderr);
  try {
    safeStdioWrite(process.stderr, JSON.stringify({ event: 'knowledge_attach_failed', at: new Date().toISOString(), pairId, method, reason, policy }) + '\n');
  } catch { /* logging never blocks dispatch */ }
}

// ---- Knowledge for the Fleet-hub route ----
// Fleet reaches a Connect computer by running this file as a json-stdio command, once per call, with the calling
// lead's Fleet workspace scope in TESI_WORKSPACE_SCOPE_JSON. The hub publishes per-workspace catalogs in a private
// file named by --knowledge-catalogs: one entry per isolated workspace (keyed by Fleet scope spaceId) and one
// host entry for calls with no workspace scope.
export const REMOTE_KNOWLEDGE_SCHEMA = 'teharness/fleet-remote-knowledge/v1';
const WORKSPACE_KEY_RE = /^[A-Za-z0-9_-]{1,120}$/;

export function callerWorkspaceFromEnv(env = process.env) {
  let scope = null;
  const raw = env?.TESI_WORKSPACE_SCOPE_JSON;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      scope = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { malformed: true };
    } catch { scope = { malformed: true }; }
  }
  const id = [scope?.spaceId, scope?.workspaceId, env?.TESI_WORKSPACE_ID].find((v) => typeof v === 'string' && v.trim());
  return { workspaceId: id ? id.trim() : null, scope };
}

function validPublishedEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const catalog = entry.catalog;
  if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog) || !Object.keys(catalog).length) return false;
  for (const spec of Object.values(catalog)) {
    if (!spec || typeof spec.command !== 'string' || !spec.command || (spec.args !== undefined && !Array.isArray(spec.args))) return false;
  }
  return entry.scope === undefined || entry.scope === null || (typeof entry.scope === 'object' && !Array.isArray(entry.scope));
}

// Pick the published catalog for the calling workspace. Every miss carries a reason; nothing falls back to another
// workspace's store, and a scoped call that names no workspace (or carries ownerKnowledgeAllowed:false) never receives host.
export function selectPublishedKnowledgeCatalog(file, env = process.env) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return { ok: false, reason: 'knowledge_catalogs_path_invalid' };
  let doc;
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink() || (process.platform !== 'win32' && (st.mode & 0o077) !== 0)) {
      return { ok: false, reason: 'knowledge_catalogs_unsafe' };
    }
    doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return { ok: false, reason: err?.code === 'ENOENT' ? 'knowledge_catalogs_not_published' : 'knowledge_catalogs_unreadable' };
  }
  if (!doc || doc.schema !== REMOTE_KNOWLEDGE_SCHEMA || typeof doc.workspaces !== 'object' || doc.workspaces === null || Array.isArray(doc.workspaces)) {
    return { ok: false, reason: 'knowledge_catalogs_invalid' };
  }
  const { workspaceId, scope } = callerWorkspaceFromEnv(env);
  let entry;
  if (workspaceId) {
    if (!WORKSPACE_KEY_RE.test(workspaceId)) return { ok: false, reason: 'workspace_id_invalid' };
    entry = Object.hasOwn(doc.workspaces, workspaceId) ? doc.workspaces[workspaceId] : null;
    if (!entry) return { ok: false, reason: 'workspace_knowledge_not_published' };
  } else {
    if (scope?.malformed) return { ok: false, reason: 'workspace_scope_malformed' };
    if (scope && (scope.ownerKnowledgeAllowed === false || scope.fencedFolder)) return { ok: false, reason: 'workspace_knowledge_unidentified' };
    entry = doc.host || null;
    if (!entry) return { ok: false, reason: 'host_knowledge_not_published' };
  }
  if (typeof entry.reason === 'string' && entry.reason) return { ok: false, reason: entry.reason.slice(0, 120) };
  if (!validPublishedEntry(entry)) return { ok: false, reason: 'knowledge_catalog_entry_invalid' };
  const entryScope = entry.scope || null;
  if (workspaceId && entryScope?.spaceId && entryScope.spaceId !== workspaceId) return { ok: false, reason: 'knowledge_catalog_entry_mismatch' };
  if (!workspaceId && entryScope?.ownerKnowledgeAllowed === false) return { ok: false, reason: 'knowledge_catalog_entry_mismatch' };
  return { ok: true, reason: null, catalog: entry.catalog, scope: entryScope, workspaceId };
}

export function brokerSpaceForCall({ noSpace = false, spaceIdArg = undefined, mappedSpaces = [], env = process.env } = {}) {
  const { workspaceId } = callerWorkspaceFromEnv(env);
  if (workspaceId && Array.isArray(mappedSpaces) && mappedSpaces.includes(workspaceId)) return workspaceId;
  if (noSpace) return '';
  return spaceIdArg;
}

// Release gate: ok only if this build can carry a real Knowledge server to a remote turn end to end.
export async function knowledgeAttachSelfCheck({ timeoutMs = 45_000 } = {}) {
  const support = await loadWorkerMcpSupport();
  if (!support) return { ok: false, reason: workerMcpLoadError || 'reverse_mcp_mux_missing_in_build' };
  const probe = support.remoteTurnKnowledge?.probeKnowledgeAttach;
  if (typeof probe !== 'function') {
    return { ok: false, reason: workerMcpLoadError || 'remote_turn_knowledge_missing_in_build', muxPath: support.muxPath };
  }
  const result = await probe({ createReverseMcpMux: support.createReverseMcpMux, timeoutMs });
  return { ...result, policyDefault: remoteKnowledgePolicy(undefined, {}), muxPath: support.muxPath, knowledgePath: support.knowledgePath };
}

function parseWorkerScopeFromEnv(env, { spaceId = null, fencedFolder = null } = {}) {
  const raw = env?.TESI_WORKSPACE_SCOPE_JSON;
  let parsed = null;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) parsed = obj;
    } catch { /* ignore malformed env */ }
  }
  const effectiveSpace = parsed?.spaceId || spaceId || env?.TESI_WORKSPACE_ID || null;
  const effectiveFence = parsed?.fencedFolder || fencedFolder || env?.TESI_WORKSPACE_FENCED_FOLDER || null;
  if (!parsed && !effectiveSpace && !effectiveFence) return null;
  return {
    ...(parsed || {}),
    ...(effectiveSpace ? { spaceId: effectiveSpace } : {}),
    ...(effectiveFence ? { fencedFolder: effectiveFence } : {}),
  };
}

export async function runWorkerMcpMux({
  transport,
  pairId,
  runId,
  serverCatalog,
  instanceRoot,
  workspaceTargets = null,
  ownerKnowledgeAllowed = true,
  spaceIdOverride,
  accountIdOverride,
  idleMs = 15_000,
  noOpenTimeoutMs = 180_000,
  // 0 (or not finite) = no fixed lifetime: the mux then ends when its run's channels close, when its
  // event stream ends, or when its owner stops it (stopWorkerMcpMux at the end of the turn).
  maxLifetimeMs = 0,
  // Started for a run whose previous mux died (a hub restart): serve the channels that run's CLI
  // already has open. They send no mcp.open, so the no-open stop does not apply, and a close only
  // counts toward the idle stop for a channel this mux has served (others may still be open).
  adoptOrphanChannels = false,
  onReady = null,
  baseEnv = process.env,
}) {
  const support = await loadWorkerMcpSupport();
  if (!support) fail(workerMcpLoadError || 'reverse_mcp_mux_missing_in_build');
  const controller = new AbortController();
  let sawOpen = false;
  let closed = false;
  let stopReason = null;
  let idleTimer = null;
  let noOpenTimer = null;
  let maxTimer = null;

  const stop = (reason = 'worker_mux_done') => {
    if (closed) return;
    closed = true;
    stopReason = reason;
    clearTimeout(idleTimer);
    clearTimeout(noOpenTimer);
    clearTimeout(maxTimer);
    try { mux.closeAll(reason); } catch {}
    controller.abort();
  };

  const mux = support.createReverseMcpMux({
    runId,
    lead: { name: `worker-${String(pairId).slice(0, 12)}` },
    serverCatalog,
    instanceRoot,
    workspaceTargets,
    ownerKnowledgeAllowed,
    baseEnv,
    adoptOrphanChannels,
    sendFrame: ({ runId: rId, channelId, data, line }) => transport.request('mcp.frame', {
      runId: rId,
      channelId,
      connId: channelId,
      data,
      ...(line !== undefined ? { line } : {}),
    }, pairId, { spaceIdOverride, accountIdOverride }),
    sendClose: ({ runId: rId, channelId, reason }) => transport.request('mcp.close', {
      runId: rId,
      channelId,
      connId: channelId,
      reason,
    }, pairId, { spaceIdOverride, accountIdOverride }),
  });

  const sub = await transport.subscribeEvents({
    pairId,
    runId,
    spaceIdOverride,
    accountIdOverride,
    signal: controller.signal,
    onFrame: (frame) => {
      if (closed || !frame || typeof frame !== 'object') return;
      const kind = frame.t || frame.type;
      if (kind === 'mcp.open') {
        sawOpen = true;
        clearTimeout(noOpenTimer);
        clearTimeout(idleTimer);
      }
      if (Number.isFinite(maxLifetimeMs) && maxLifetimeMs > 0) {
        clearTimeout(maxTimer);
        maxTimer = setTimeout(() => stop('worker_max_lifetime'), maxLifetimeMs);
        maxTimer.unref?.();
      }
      const servedBefore = mux.activeCount();
      mux.onPush(frame);
      if (kind === 'mux.close') {
        stop(frame.reason || 'mux_close');
        return;
      }
      if (kind === 'mcp.frame' && adoptOrphanChannels && mux.activeCount() > 0) clearTimeout(idleTimer);
      const idleNow = adoptOrphanChannels
        ? kind === 'mcp.close' && mux.activeCount() < servedBefore && mux.activeCount() === 0
        : kind === 'mcp.close' && sawOpen && mux.activeCount() === 0;
      if (idleNow) {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => stop('worker_idle'), idleMs);
        idleTimer.unref?.();
      }
    },
  });

  if (!adoptOrphanChannels) {
    noOpenTimer = setTimeout(() => {
      if (!sawOpen) stop('worker_no_mcp_open');
    }, noOpenTimeoutMs);
    noOpenTimer.unref?.();
  }

  if (Number.isFinite(maxLifetimeMs) && maxLifetimeMs > 0) {
    maxTimer = setTimeout(() => stop('worker_max_lifetime'), maxLifetimeMs);
    maxTimer.unref?.();
  }

  try { onReady?.(); } catch {}

  const done = Promise.resolve(sub?.done)
    .catch(() => {})
    .finally(() => stop('worker_stream_ended'));

  return {
    close: () => stop('manual_close'),
    reapLocalBackends: (timeoutMs = 800) => {
      try { mux.closeAll('handover_reap'); } catch {}
      return typeof mux.waitForReap === 'function' ? mux.waitForReap(timeoutMs) : Promise.resolve(true);
    },
    done,
    report: () => ({ runId, adoptOrphanChannels, stopReason, ...(typeof mux.stats === 'function' ? mux.stats() : {}) }),
  };
}

const fail = (code, message = code) => {
  const err = new Error(message || code);
  err.code = code;
  throw err;
};

// Parse macOS `/bin/ps -ww -o stat=,command= -p <pid>` output for detached reverse-MCP mux identity.
export function parseDarwinPsOutput(output, runId) {
  if (typeof output !== 'string' || typeof runId !== 'string' || !runId) return false;
  const trimmed = output.trim();
  if (!trimmed) return false;
  const match = trimmed.match(/^(\S+)\s+([\s\S]+)$/);
  if (!match) return false;
  const [, stat, cmd] = match;
  if (stat.startsWith('Z')) return false;
  const tokens = cmd.split(/\s+/);
  return tokens.includes('--worker-mcp-mux') && tokens.includes(runId);
}

// Is `pid` the detached reverse-MCP mux of `runId`? true / false; null when the process is alive but
// its command line cannot be read on this platform (so a reused pid cannot be ruled out).
export function detachedMuxProcessMatches(pid, runId, { platform = process.platform, execPs = null, killCheck = null } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || typeof runId !== 'string' || !runId) return false;
  try {
    if (typeof killCheck === 'function') killCheck(pid);
    else process.kill(pid, 0);
  } catch (err) {
    if (err?.code !== 'EPERM') return false;
  }
  if (platform === 'linux') {
    if (processIsZombie(pid)) return false;
    try {
      const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
      return argv.includes('--worker-mcp-mux') && argv.includes(runId);
    } catch {
      return false;
    }
  }
  if (platform === 'darwin') {
    try {
      const out = typeof execPs === 'function'
        ? execPs(pid)
        : execFileSync('/bin/ps', ['-ww', '-o', 'stat=,command=', '-p', String(pid)], {
            encoding: 'utf8',
            timeout: 2000,
            stdio: ['ignore', 'pipe', 'ignore'],
          });
      return parseDarwinPsOutput(String(out ?? ''), runId);
    } catch (err) {
      if (err?.status === 1) return false;
      return null;
    }
  }
  return null;
}

// Linux/macOS: a process that exited but was not yet reaped by its parent still answers kill(pid, 0).
function processIsZombie(pid) {
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) === 'Z';
    } catch {
      return false;
    }
  }
  if (process.platform === 'darwin') {
    try {
      const stat = execFileSync('/bin/ps', ['-o', 'stat=', '-p', String(pid)], {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      return stat.startsWith('Z');
    } catch {
      return false;
    }
  }
  return false;
}
const PAIR_RE = /^pair-[a-f0-9]{32}$/;
const MAX_RESPONSE_BYTES = 1048576;
const MAX_REQUEST_BYTES = 1048576;

export const WORK_METHODS = Object.freeze([
  'options',
  'submit',
  'inspect',
  'events',
  'amend',
  'answer',
  'pause',
  'resume',
  'cancel',
  'determinacy',
  'review',
  'library',
]);

const TRANSPORT_FAILURE_CODES = new Set([
  'device_offline',
  'device_timeout',
  'relay_closed',
  'device_disconnected',
  'device_reconnected',
  'device_unconfigured',
  'device_unavailable',
  'device_response_size',
  'vm_capability_unavailable',
  'loopback_broker_required',
  'computer_not_ready',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
]);

export function isTransportFailureCode(rawCode) {
  const code = String(rawCode || '').trim();
  if (!code) return true;
  if (TRANSPORT_FAILURE_CODES.has(code) || TRANSPORT_FAILURE_CODES.has(code.toLowerCase())) return true;
  if (/^UND_ERR_/i.test(code)) return true;
  return false;
}

// Ensure probed resources carry BOTH the complete Fleet v1 host-resource-sampler schema
// (required by fleet-host-resources.js normalizeResources & fleet-computer-transport.js measureOne)
// AND the v2 flat metrics, with measuredAtMs clamped <= nowMs against peer NTP skew.
export function normalizeProbeResources(raw = {}, fallbackHost = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const fb = fallbackHost && typeof fallbackHost === 'object' && !Array.isArray(fallbackHost) ? fallbackHost : {};
  const nowMs = Date.now();
  const cpuCount = Number.isInteger(r.cpuCount) && r.cpuCount >= 1 && r.cpuCount <= 4096 ? r.cpuCount
    : (Number.isInteger(r.cpu?.logicalProcessors) && r.cpu.logicalProcessors >= 1 && r.cpu.logicalProcessors <= 4096 ? r.cpu.logicalProcessors : null);
  const rawBusy = typeof r.cpuBusyPercent === 'number' && Number.isFinite(r.cpuBusyPercent) ? r.cpuBusyPercent
    : (typeof r.cpu?.busyPercent === 'number' && Number.isFinite(r.cpu.busyPercent) ? r.cpu.busyPercent : null);
  const cpuBusyPercent = rawBusy !== null ? Math.min(100, Math.max(0, rawBusy)) : null;
  const totalMemBytes = typeof r.totalMemBytes === 'number' && Number.isFinite(r.totalMemBytes) && r.totalMemBytes > 0 ? Math.trunc(r.totalMemBytes)
    : (typeof r.memory?.physicalTotalBytes === 'number' && Number.isFinite(r.memory.physicalTotalBytes) && r.memory.physicalTotalBytes > 0 ? Math.trunc(r.memory.physicalTotalBytes) : null);
  const rawAvail = typeof r.availMemBytes === 'number' && Number.isFinite(r.availMemBytes) && r.availMemBytes >= 0 ? Math.trunc(r.availMemBytes)
    : (typeof r.memory?.physicalAvailableBytes === 'number' && Number.isFinite(r.memory.physicalAvailableBytes) && r.memory.physicalAvailableBytes >= 0 ? Math.trunc(r.memory.physicalAvailableBytes) : null);
  const availMemBytes = rawAvail !== null && totalMemBytes !== null ? Math.min(rawAvail, totalMemBytes) : rawAvail;
  const freeDiskBytes = typeof r.freeDiskBytes === 'number' && Number.isFinite(r.freeDiskBytes) && r.freeDiskBytes >= 0 ? Math.trunc(r.freeDiskBytes)
    : (typeof r.disk?.freeBytes === 'number' && Number.isFinite(r.disk.freeBytes) && r.disk.freeBytes >= 0 ? Math.trunc(r.disk.freeBytes) : null);
  const idleProcessors = typeof r.idleProcessors === 'number' && Number.isFinite(r.idleProcessors) ? r.idleProcessors
    : (cpuCount !== null && cpuBusyPercent !== null ? Math.round(cpuCount * (100 - cpuBusyPercent)) / 100 : null);
  const rawMeasured = typeof r.measuredAtMs === 'number' && Number.isFinite(r.measuredAtMs) && r.measuredAtMs >= 0
    ? Math.trunc(r.measuredAtMs)
    : nowMs;
  const measuredAtMs = Math.min(rawMeasured, nowMs);
  const maxAgeMs = typeof r.maxAgeMs === 'number' && Number.isFinite(r.maxAgeMs) ? r.maxAgeMs : 30000;
  const host = r.host && typeof r.host === 'object' && !Array.isArray(r.host)
    ? {
        ...r.host,
        hostname: typeof r.host.hostname === 'string' && r.host.hostname ? r.host.hostname : (fb.computerId || fb.name || 'connected-computer'),
        platform: typeof r.host.platform === 'string' && r.host.platform ? r.host.platform : (fb.platform || 'linux'),
        arch: typeof r.host.arch === 'string' && r.host.arch ? r.host.arch : (fb.arch || 'x64'),
      }
    : {
        hostname: fb.computerId || fb.name || 'connected-computer',
        platform: fb.platform || 'linux',
        arch: fb.arch || 'x64',
      };
  const ioWaitRaw = typeof r.cpu?.ioWaitPercent === 'number' && Number.isFinite(r.cpu.ioWaitPercent) && r.cpu.ioWaitPercent >= 0
    ? r.cpu.ioWaitPercent
    : null;
  const ioWaitPercent = ioWaitRaw !== null && cpuBusyPercent !== null && cpuBusyPercent + ioWaitRaw <= 100.01
    ? ioWaitRaw
    : null;
  const windowMs = typeof r.cpu?.windowMs === 'number' && Number.isFinite(r.cpu.windowMs) && r.cpu.windowMs >= 250 && r.cpu.windowMs <= 2000
    ? r.cpu.windowMs
    : 500;
  const cpuSource = ['node:os.cpus', 'linux:/proc/stat'].includes(r.cpu?.source)
    ? r.cpu.source
    : (host.platform === 'linux' ? 'linux:/proc/stat' : 'node:os.cpus');
  const cpuKnown = cpuCount !== null && cpuBusyPercent !== null;

  const memSource = ['node:os.freemem', 'linux:/proc/meminfo:MemAvailable', 'darwin:vm_stat'].includes(r.memory?.source)
    ? r.memory.source
    : (host.platform === 'linux' ? 'linux:/proc/meminfo:MemAvailable' : 'node:os.freemem');
  const memKnown = totalMemBytes !== null && availMemBytes !== null && availMemBytes <= totalMemBytes;
  const commit = r.memory?.commit && typeof r.memory.commit === 'object' && !Array.isArray(r.memory.commit)
    ? r.memory.commit
    : {usedBytes: null, limitBytes: null, reason: 'NOT_MEASURED'};

  const state = r.state === 'unavailable'
    ? 'unavailable'
    : (cpuKnown && memKnown ? 'available' : (cpuKnown || memKnown ? 'partial' : 'unknown'));

  return {
    schemaVersion: 1,
    state,
    reason: state === 'available' ? null : (r.reason || 'MEASUREMENT_UNAVAILABLE'),
    measuredAtMs,
    maxAgeMs,
    host,
    cpu: {
      logicalProcessors: cpuKnown ? cpuCount : null,
      busyPercent: cpuKnown ? cpuBusyPercent : null,
      ioWaitPercent: cpuKnown ? ioWaitPercent : null,
      windowMs: cpuKnown ? windowMs : null,
      source: cpuKnown ? cpuSource : null,
      reason: cpuKnown ? null : 'CPU_UNAVAILABLE',
    },
    memory: {
      physicalTotalBytes: memKnown ? totalMemBytes : null,
      physicalAvailableBytes: memKnown ? availMemBytes : null,
      source: memKnown ? memSource : null,
      reason: memKnown ? null : 'PHYSICAL_MEMORY_UNAVAILABLE',
      commit,
    },
    ...(freeDiskBytes !== null ? {disk: {freeBytes: freeDiskBytes}} : {}),
    cpuCount,
    idleProcessors,
    cpuBusyPercent,
    totalMemBytes,
    availMemBytes,
    freeDiskBytes,
  };
}

export function derivedPairComputerId(pairId) {
  if (typeof pairId !== 'string') return null;
  const trimmed = pairId.trim();
  if (!/^pair-[a-f0-9]{32}$/.test(trimmed)) return null;
  return `device-${crypto.createHash('sha256').update(trimmed).digest('hex').slice(0, 24)}`;
}

function normalizeRegistryPlatform(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return null;
  if (s === 'win32' || s.startsWith('win')) return 'win32';
  if (s === 'darwin' || s === 'macos' || s === 'mac' || s === 'osx') return 'darwin';
  if (s === 'linux' || s.includes('ubuntu') || s.includes('debian')) return 'linux';
  return null;
}

export function isCliEntrypoint(argv1, metaUrl) {
  if (!argv1 || typeof argv1 !== 'string') return false;
  const resolved = path.resolve(argv1);
  if (metaUrl === pathToFileURL(resolved).href) return true;
  try {
    return metaUrl === pathToFileURL(fs.realpathSync(resolved)).href;
  } catch {
    return false;
  }
}

export function resolveStableSelfScript(resolvedPath = path.resolve(MODULE_DIR, 'guest-connected-work.mjs')) {
  const raw = String(resolvedPath || '');
  const m = raw.match(/^(.*\/(?:releases|products))\/([0-9a-f]{64})\/(tree\/connected-computer\/guest-connected-work\.mjs)$/);
  if (m) {
    const viaCurrent = path.join(m[1], 'current', m[3]);
    try {
      if (fs.existsSync(viaCurrent) && fs.realpathSync(viaCurrent) === fs.realpathSync(resolvedPath)) {
        const canonicalCurrent = path.join(m[1], 'current', 'tree', 'connected-computer', 'guest-connected-work.mjs');
        if (m[3] !== 'tree/connected-computer/guest-connected-work.mjs' && fs.existsSync(canonicalCurrent)) {
          return canonicalCurrent;
        }
        return viaCurrent;
      }
    } catch { /* fallback to resolvedPath */ }
  }
  const thMatch = /^(.*)[/\\]releases[/\\][^/\\]+[/\\](.+)$/.exec(raw);
  if (thMatch) {
    const viaCurrent = path.join(thMatch[1], 'current', thMatch[2]);
    try {
      if (fs.statSync(viaCurrent).isFile()) return viaCurrent;
    } catch { /* fallback to resolvedPath */ }
  }
  return resolvedPath;
}

const REGISTRY_PLACEHOLDER_LOCAL = new Set(['local', 'tesi-guest']);
const SAFE_REGISTRY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

export function reconcileConnectedComputersRegistry({
  registryFile,
  localComputerId = null,
  rows = [],
  brokerUrl = process.env.TESI_CONNECTED_COMPUTER_URL || 'http://127.0.0.1:4470',
  tokenFile = process.env.TESI_CONNECTED_COMPUTER_TOKEN_FILE || '/etc/tesi/model-token',
  command = process.execPath,
  script = resolveStableSelfScript(),
  isWorkspaceScoped = false,
} = {}) {
  if (!registryFile || typeof registryFile !== 'string' || !registryFile.trim()) {
    return { updated: false, created: false, computers: [] };
  }
  const base = new URL(brokerUrl);
  if (base.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)
    || base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
    fail('loopback_broker_required');
  }
  if (typeof tokenFile !== 'string' || !path.isAbsolute(tokenFile) || tokenFile.includes('\0')) {
    fail('vm_capability_unavailable');
  }
  const cleanLocalId = typeof localComputerId === 'string' && SAFE_REGISTRY_ID.test(localComputerId.trim())
    ? localComputerId.trim()
    : null;
  const candidateRows = Array.isArray(rows) ? rows : [];
  const fileExists = fs.existsSync(registryFile);
  let previous;
  let currentRaw = '';
  if (fileExists) {
    const st = fs.lstatSync(registryFile);
    if (!st.isFile() || st.isSymbolicLink() || (process.platform !== 'win32' && ((st.mode & 0o077) !== 0 || st.nlink !== 1)) || st.size > 65536) {
      fail('registry_unsafe');
    }
    currentRaw = fs.readFileSync(registryFile, 'utf8');
    previous = JSON.parse(currentRaw);
  } else {
    const hasPairedPeer = candidateRows.some(r => r && typeof r.pairId === 'string' && (r.computerId || derivedPairComputerId(r.pairId)));
    if (!cleanLocalId || !hasPairedPeer) {
      return { updated: false, created: false, computers: [] };
    }
    fs.mkdirSync(path.dirname(registryFile), { recursive: true, mode: 0o700 });
    previous = {
      version: 1,
      localComputerId: cleanLocalId,
      computers: [{ computerId: cleanLocalId, local: true, enrolled: true }],
    };
  }

  const prevLocal = typeof previous.localComputerId === 'string' && SAFE_REGISTRY_ID.test(previous.localComputerId)
    ? previous.localComputerId
    : null;
  const effectiveLocalId = cleanLocalId && (!prevLocal || REGISTRY_PLACEHOLDER_LOCAL.has(prevLocal))
    ? cleanLocalId
    : (prevLocal || cleanLocalId);
  if (!effectiveLocalId) {
    return { updated: false, created: false, computers: [] };
  }

  const prevRows = Array.isArray(previous.computers) ? previous.computers : [];
  const prevByPair = new Map();
  const byPair = new Map();
  const staticRows = [];
  for (const existing of prevRows) {
    if (!existing || typeof existing !== 'object') continue;
    if (!existing.connectedPairId) {
      const isPlaceholderLocal = (existing.local || (!existing.dispatch && !existing.probe))
        && REGISTRY_PLACEHOLDER_LOCAL.has(existing.computerId);
      if (isPlaceholderLocal && effectiveLocalId) {
        if (!staticRows.some(r => r.computerId === effectiveLocalId)) {
          staticRows.push({ ...existing, computerId: effectiveLocalId, local: true });
        }
      } else if (!staticRows.some(r => r.computerId === existing.computerId)) {
        staticRows.push(existing);
      }
    } else {
      prevByPair.set(existing.connectedPairId, existing);
      if (isWorkspaceScoped) {
        byPair.set(existing.connectedPairId, existing);
      }
    }
  }
  if (!staticRows.some(r => r.computerId === effectiveLocalId)) {
    staticRows.unshift({ computerId: effectiveLocalId, local: true, enrolled: true });
  }

  const seenComputerIds = new Set(staticRows.map(r => r.computerId).filter(Boolean));
  for (const row of candidateRows) {
    if (!row || typeof row.pairId !== 'string' || !row.pairId) continue;
    const prior = prevByPair.get(row.pairId) || null;
    const resolvedComputerId = (typeof row.computerId === 'string' && SAFE_REGISTRY_ID.test(row.computerId) ? row.computerId : null)
      || (typeof prior?.computerId === 'string' && SAFE_REGISTRY_ID.test(prior.computerId) ? prior.computerId : null)
      || derivedPairComputerId(row.pairId);
    if (!resolvedComputerId || seenComputerIds.has(resolvedComputerId)) continue;
    seenComputerIds.add(resolvedComputerId);

    const args = [
      '--pair', row.pairId,
      '--broker', base.href,
      '--token-file', tokenFile,
    ];
    const hasFreshProbe = Boolean(row.computerId);
    const enrolled = hasFreshProbe
      ? (row.available !== false && row.connected !== false)
      : (prior ? prior.enrolled !== false : true);
    const allowWorkers = row.allowWorkers !== false && row.workAllowed !== false && prior?.allowWorkers !== false;
    const workspaces = Array.isArray(row.workspaces)
      ? row.workspaces
      : (Array.isArray(prior?.workspaces) ? prior.workspaces : null);
    const platform = normalizeRegistryPlatform(row.platform || row.os || row.resources?.host?.platform || prior?.platform);
    const folder = typeof row.folder === 'string' && row.folder
      ? row.folder
      : (typeof prior?.folder === 'string' && prior.folder ? prior.folder : null);
    byPair.set(row.pairId, {
      computerId: resolvedComputerId,
      connectedPairId: row.pairId,
      enrolled,
      ...(allowWorkers === false ? { allowWorkers: false } : {}),
      ...(workspaces && workspaces.length ? { workspaces } : {}),
      ...(platform ? { platform } : {}),
      ...(folder ? { folder } : {}),
      runtimeRevision: row.runtimeRevision || prior?.runtimeRevision || 'tesi-connect-v2',
      ...(allowWorkers === false
        ? (prior?.probe ? { probe: prior.probe } : {})
        : {
            probe: { kind: 'json-stdio', command, args: [script, ...args, '--probe'] },
            dispatch: { kind: 'json-stdio', command, args: [script, ...args, '--dispatch'], timeoutMs: 620000 },
          }),
    });
  }

  const computers = [...staticRows, ...byPair.values()];
  const nextDoc = { ...previous, version: 1, localComputerId: effectiveLocalId, computers };
  const serialized = JSON.stringify(nextDoc) + '\n';
  if (fileExists && serialized === currentRaw) {
    return { updated: false, created: false, computers };
  }
  const tmp = `${registryFile}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, serialized, { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, registryFile);
  return { updated: true, created: !fileExists, computers };
}

export function createGuestWorkTransport({
  brokerUrl = process.env.TESI_CONNECTED_COMPUTER_URL || 'http://127.0.0.1:4470',
  tokenFile = process.env.TESI_CONNECTED_COMPUTER_TOKEN_FILE || '/etc/tesi/model-token',
  token: explicitToken = process.env.TESI_CONNECTED_COMPUTER_TOKEN || null,
  accountId = process.env.TESI_WORKSPACE_ACCOUNT_ID || null,
  spaceId = process.env.TESI_WORKSPACE_ID || process.env.TESI_WORKSPACE_SPACE_ID || null,
  fencedFolder = process.env.TESI_WORKSPACE_FENCED_FOLDER || null,
  allowedPairIds = null,
  fetchImpl = fetch,
  registryFile = process.env.TOOLSENABLED_COMPUTERS_CONFIG,
  command = process.execPath,
  script = resolveStableSelfScript(),
  spawnImpl = spawn,
  knowledgePolicy = undefined,
  stateDir = null,
  knowledgeCatalogFile = null,
  muxReadyTimeoutMs = undefined,
} = {}) {
  const base = new URL(brokerUrl);
  if (base.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)
    || base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
    fail('loopback_broker_required');
  }
  const pairAllow = Array.isArray(allowedPairIds) ? new Set(allowedPairIds) : null;
  const cleanAccountId = typeof accountId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(accountId.trim())
    ? accountId.trim()
    : null;
  const envMuxReadyTimeout = Number(process.env.TEHARNESS_MUX_READY_TIMEOUT_MS);
  const rawMuxReadyTimeout = Number.isFinite(Number(muxReadyTimeoutMs))
    ? Number(muxReadyTimeoutMs)
    : (Number.isFinite(envMuxReadyTimeout) && envMuxReadyTimeout > 0 ? envMuxReadyTimeout : 10_000);
  const effectiveMuxReadyTimeoutMs = Math.min(30_000, Math.max(500, Math.trunc(rawMuxReadyTimeout)));

  function readToken() {
    if (typeof explicitToken === 'string' && explicitToken.trim()) {
      const trimmed = explicitToken.trim();
      if (/[\r\n]/.test(trimmed)) fail('vm_capability_unavailable');
      return trimmed;
    }
    const st = fs.lstatSync(tokenFile);
    if (!st.isFile() || st.isSymbolicLink() || (process.platform !== 'win32' && (st.mode & 0o077) !== 0) || st.size > 4096) {
      fail('vm_capability_unavailable');
    }
    const token = fs.readFileSync(tokenFile, 'utf8').trim();
    if (!token || /[\r\n]/.test(token)) fail('vm_capability_unavailable');
    return token;
  }

  function authHeaders(token, accountIdOverride) {
    const acct = accountIdOverride !== undefined ? accountIdOverride : cleanAccountId;
    return {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json',
      ...(typeof acct === 'string' && acct ? {'x-tesi-account-id': acct} : {}),
    };
  }

  async function requestOnce(op, params, pairId, {timeoutMs, spaceIdOverride, accountIdOverride}) {
    if (pairId && pairAllow && !pairAllow.has(pairId)) fail('device_workspace_not_attached');
    if (op !== 'status' && pairAllow && pairAllow.size === 0) fail('device_workspace_not_attached');
    const token = readToken();
    const effectiveSpace = spaceIdOverride !== undefined ? spaceIdOverride : spaceId;
    let response;
    try {
      response = await fetchImpl(new URL('/v1/device/call', base), {
        method: 'POST',
        redirect: 'error',
        headers: authHeaders(token, accountIdOverride),
        body: JSON.stringify({
          op,
          params,
          ...(pairId ? {pairId} : {}),
          ...(effectiveSpace ? {spaceId: effectiveSpace} : {}),
          ...(timeoutMs !== undefined ? {timeoutMs} : {}),
        }),
      });
    } catch (err) {
      fail(err?.code || 'device_unavailable', err?.message || 'device_unavailable');
    }
    let bytes = 0, chunks = [];
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > MAX_RESPONSE_BYTES) fail('device_response_size');
      chunks.push(Buffer.from(chunk));
    }
    const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!response.ok) {
      const errCode = typeof result.error === 'string' ? result.error : result.error?.code || 'device_unavailable';
      const errMsg = typeof result.message === 'string'
        ? result.message
        : (typeof result.error?.message === 'string' ? result.error.message : errCode);
      fail(errCode, errMsg);
    }
    return result && Object.hasOwn(result, 'value') ? result.value : result;
  }

  async function request(op, params = {}, pairId, opts = {}) {
    const canRetryReconnect = op === 'status' || op === 'probe'
      || (op === 'work' && IDEMPOTENT_WORK_METHODS.has(params?.method));
    try {
      return await requestOnce(op, params, pairId, opts);
    } catch (err) {
      if (!canRetryReconnect || err?.code !== 'device_reconnected') throw err;
      await new Promise((resolve) => setTimeout(resolve, 120));
      return requestOnce(op, params, pairId, opts);
    }
  }

  async function subscribeEvents({
    pairId,
    runId,
    spaceIdOverride,
    accountIdOverride,
    onFrame,
    signal,
    reconnectInitialDelayMs = 250,
    reconnectMaxDelayMs = 5000,
    reconnectMaxFailures = 8,
    reconnectMaxRapidEmpty = 6,
  } = {}) {
    if (!PAIR_RE.test(pairId || '') || typeof runId !== 'string' || !runId || typeof onFrame !== 'function') {
      fail('work_request_invalid');
    }
    if (pairAllow && !pairAllow.has(pairId)) fail('device_workspace_not_attached');
    const effectiveSpace = spaceIdOverride !== undefined ? spaceIdOverride : spaceId;
    const eventsUrl = new URL('/v1/device/events', base);
    const payload = JSON.stringify({
      pairId,
      runId,
      ...(effectiveSpace ? {spaceId: effectiveSpace} : {}),
    });
    const TERMINAL_STATUSES = new Set([401, 403, 404, 410]);
    const TERMINAL_CODES = new Set([
      'unauthorized',
      'device_not_found',
      'run_closed',
      'run_ended',
      'unsupported',
      'work_request_invalid',
      'vm_capability_unavailable',
      'device_workspace_not_attached',
      'redirect_not_allowed',
    ]);
    const useNativeHttp = fetchImpl === globalThis.fetch
      && (eventsUrl.protocol === 'http:' || eventsUrl.protocol === 'https:');

    function makeStatusError(code, status) {
      const err = new Error(code || 'device_unavailable');
      err.code = code || 'device_unavailable';
      err.status = status;
      err.terminal = TERMINAL_STATUSES.has(status) || TERMINAL_CODES.has(err.code);
      return err;
    }

    function openStreamNative() {
      return new Promise((resolve, reject) => {
        if (signal?.aborted) {
          const abortErr = new Error('aborted');
          abortErr.name = 'AbortError';
          return reject(abortErr);
        }
        const token = readToken();
        const bodyBuf = Buffer.from(payload, 'utf8');
        const mod = eventsUrl.protocol === 'https:' ? https : http;
        let settled = false;
        let activeRes = null;
        const req = mod.request(eventsUrl, {
          method: 'POST',
          headers: {
            ...authHeaders(token, accountIdOverride),
            'content-length': String(bodyBuf.length),
          },
          timeout: 0,
        });
        req.setTimeout(0);
        const onAbort = () => {
          try { req.destroy(); } catch {}
          try { activeRes?.destroy(); } catch {}
          if (!settled) {
            settled = true;
            const abortErr = new Error('aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
          }
        };
        const cleanup = () => {
          signal?.removeEventListener('abort', onAbort);
          try { activeRes?.destroy(); } catch {}
          try { req.destroy(); } catch {}
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        req.on('socket', (sock) => {
          try { sock.setKeepAlive(true, 30_000); } catch {}
          try { sock.setTimeout(0); } catch {}
        });
        req.on('error', (err) => {
          if (!settled) {
            settled = true;
            signal?.removeEventListener('abort', onAbort);
            reject(err);
          }
        });
        req.on('response', (res) => {
          activeRes = res;
          res.setTimeout?.(0);
          const status = Number(res.statusCode || 0);
          if (status >= 300 && status < 400) {
            settled = true;
            cleanup();
            reject(makeStatusError('redirect_not_allowed', status));
            return;
          }
          if (status < 200 || status >= 300) {
            const chunks = [];
            let size = 0;
            res.on('data', (c) => {
              if (size < 8192) {
                chunks.push(Buffer.from(c));
                size += c.length;
              }
            });
            res.on('end', () => {
              let errCode = 'device_unavailable';
              try {
                const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                if (typeof parsed?.error === 'string') errCode = parsed.error;
              } catch {}
              settled = true;
              cleanup();
              reject(makeStatusError(errCode, status));
            });
            res.on('error', () => {
              if (!settled) {
                settled = true;
                cleanup();
                reject(makeStatusError('device_unavailable', status));
              }
            });
            return;
          }
          settled = true;
          resolve({ stream: res, cleanup });
        });
        req.end(bodyBuf);
      });
    }

    async function openStreamFetch() {
      const token = readToken();
      const response = await fetchImpl(eventsUrl, {
        method: 'POST',
        redirect: 'error',
        headers: authHeaders(token, accountIdOverride),
        body: payload,
        signal,
      });
      if (!response.ok) {
        let errCode = 'device_unavailable';
        try {
          const body = await response.json();
          if (typeof body?.error === 'string') errCode = body.error;
        } catch {}
        throw makeStatusError(errCode, Number(response.status || 0));
      }
      return {
        stream: response.body,
        cleanup: () => {
          try { response.body?.cancel?.(); } catch {}
        },
      };
    }

    const openOnce = () => (useNativeHttp ? openStreamNative() : openStreamFetch());

    function sleepAbortable(ms) {
      if (signal?.aborted || ms <= 0) return Promise.resolve();
      return new Promise((resolve) => {
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        timer.unref?.();
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }

    async function pumpStream(stream) {
      const startedAt = Date.now();
      let framesReceived = 0;
      let pending = Buffer.alloc(0);
      for await (const chunk of stream) {
        if (signal?.aborted) break;
        pending = Buffer.concat([pending, Buffer.from(chunk)]);
        for (;;) {
          const nl = pending.indexOf(10);
          if (nl < 0) break;
          if (nl > MAX_RESPONSE_BYTES) fail('device_response_size');
          const line = pending.subarray(0, nl).toString('utf8').trim();
          pending = pending.subarray(nl + 1);
          if (line) {
            framesReceived += 1;
            onFrame(JSON.parse(line));
            if (signal?.aborted) return { framesReceived, durationMs: Date.now() - startedAt };
          }
        }
        if (pending.length > MAX_RESPONSE_BYTES) fail('device_response_size');
      }
      if (!signal?.aborted) {
        const tail = pending.toString('utf8').trim();
        if (tail) {
          framesReceived += 1;
          onFrame(JSON.parse(tail));
        }
      }
      return { framesReceived, durationMs: Date.now() - startedAt };
    }

    const initial = await openOnce();
    const initialDelay = Math.max(10, Number(reconnectInitialDelayMs) || 250);
    const maxDelay = Math.max(initialDelay, Number(reconnectMaxDelayMs) || 5000);
    const maxFailures = Math.max(0, Number.isFinite(Number(reconnectMaxFailures)) ? Number(reconnectMaxFailures) : 8);
    const maxRapidEmpty = Math.max(1, Number.isFinite(Number(reconnectMaxRapidEmpty)) ? Number(reconnectMaxRapidEmpty) : 6);

    const RECONNECT_TERMINAL_STATUSES = new Set([401, 403, 410]);
    const RECONNECT_TERMINAL_CODES = new Set([
      'unauthorized',
      'run_closed',
      'run_ended',
      'unsupported',
      'work_request_invalid',
      'vm_capability_unavailable',
      'device_workspace_not_attached',
      'redirect_not_allowed',
    ]);
    const done = (async () => {
      let current = initial;
      let consecutiveFailures = 0;
      let consecutiveRapidEmpty = 0;
      for (;;) {
        let pumpErr = null;
        let stats = { framesReceived: 0, durationMs: 0 };
        try {
          stats = await pumpStream(current.stream);
        } catch (err) {
          pumpErr = err;
        } finally {
          current.cleanup();
        }
        if (signal?.aborted) return;
        if (pumpErr?.code === 'device_response_size') throw pumpErr;
        if (!pumpErr && (stats.framesReceived > 0 || stats.durationMs >= 1000)) {
          consecutiveFailures = 0;
          consecutiveRapidEmpty = 0;
        } else if (!pumpErr) {
          consecutiveRapidEmpty += 1;
          if (consecutiveRapidEmpty >= maxRapidEmpty) return;
        }
        if (maxFailures <= 0) return;

        let reconnected = null;
        while (!signal?.aborted) {
          const delayMs = Math.min(maxDelay, initialDelay * (2 ** Math.min(consecutiveFailures, 6)));
          await sleepAbortable(delayMs);
          if (signal?.aborted) return;
          try {
            reconnected = await openOnce();
            break;
          } catch (err) {
            if (signal?.aborted || err?.name === 'AbortError') return;
            if (RECONNECT_TERMINAL_STATUSES.has(err?.status) || RECONNECT_TERMINAL_CODES.has(err?.code)) return;
            consecutiveFailures += 1;
            if (consecutiveFailures >= maxFailures) return;
          }
        }
        if (!reconnected || signal?.aborted) {
          reconnected?.cleanup?.();
          return;
        }
        current = reconnected;
      }
    })();
    done.catch(() => {});
    return {done};
  }

  async function refresh() {
    let status;
    try {
      status = await request('status');
    } catch {
      return [];
    }
    const devices = (Array.isArray(status?.computers) ? status.computers : [])
      .filter((device) => !pairAllow || pairAllow.has(device.pairId));
    const rows = await Promise.all(devices.map(async (device) => {
      if (device.state !== 'connected') {
        return {...device, available: false};
      }
      try {
        const probed = await request('probe', {}, device.pairId);
        const resources = normalizeProbeResources(probed?.resources, {...device, ...probed});
        return {...device, ...probed, resources, available: probed?.available !== false};
      } catch (e) {
        return {...device, available: false, reason: e.code || 'device_unavailable'};
      }
    }));
    if (registryFile) {
      reconcileConnectedComputersRegistry({
        registryFile,
        rows,
        brokerUrl: base.href,
        tokenFile,
        command,
        script,
        isWorkspaceScoped: Boolean(spaceId || pairAllow),
      });
    }
    return rows;
  }

  let discovering;
  function list() {
    return discovering ??= (refresh().finally(() => { discovering = null; }));
  }

  function inferLocalInstanceRoot() {
    for (const candidate of [process.env.TESI_INSTANCE_ROOT, process.env.TEAA_INSTANCE_ROOT]) {
      if (typeof candidate === 'string' && candidate.trim() && path.isAbsolute(candidate.trim())) return candidate.trim();
    }
    for (const probePath of [script, tokenFile, registryFile]) {
      if (typeof probePath !== 'string' || !probePath) continue;
      const m = path.resolve(probePath).match(/^(\/.+?)\/releases\/(?:[0-9a-f]{64}|current)\/tree\//);
      if (m) return m[1];
    }
    if (typeof tokenFile === 'string' && path.isAbsolute(tokenFile)) {
      const dir = path.dirname(tokenFile);
      if (fs.existsSync(path.join(dir, 'knowledge')) || fs.existsSync(path.join(dir, 'vault')) || fs.existsSync(path.join(dir, 'fleet'))) {
        return dir;
      }
    }
    return null;
  }

  // Detached reverse-MCP mux children started by this transport, by run, so their owner can stop them.
  const detachedMuxChildren = new Map();
  // Exit promises for detached muxes that were explicitly stopped, so hub.close() can wait briefly
  // for them to exit and flush reports before tearing down state directories.
  const stoppingMuxExits = new Set();
  const trackStoppingMuxExit = (promise) => {
    if (!promise || typeof promise.then !== 'function') return;
    const tracked = Promise.resolve(promise).catch(() => {});
    stoppingMuxExits.add(tracked);
    tracked.finally(() => stoppingMuxExits.delete(tracked));
  };
  const waitForPidExit = (pid, timeoutMs = 2000) => {
    if (!Number.isSafeInteger(pid) || pid <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const deadline = Date.now() + Math.max(50, timeoutMs);
      const check = () => {
        try {
          process.kill(pid, 0);
          if (processIsZombie(pid)) return resolve();
        } catch (err) {
          if (err?.code !== 'EPERM') return resolve();
        }
        if (Date.now() >= deadline) return resolve();
        const t = setTimeout(check, 25);
        t.unref?.();
      };
      check();
    });
  };

  const NON_RETRYABLE_MUX_ERRORS = new Set([
    'device_revoked',
    'device_binding',
    'device_workspace_not_attached',
    'unauthorized',
    'account_scope',
    'connect_not_enabled',
    'loopback_broker_required',
  ]);

  // Single attempt to start a detached reverse-MCP mux child and wait for {"ready":true}.
  async function spawnDetachedWorkerMuxOnce({ pairId, runId, spaceIdOverride, accountIdOverride, fence, instanceRootOverride = null, catalog = null, scope = null, adopt = false, maxLifetimeMs = null, ownerPid = null, reportDir = null, allowSystemdScope = true }, readyTimeoutMs) {
    let catalogFile = null;
    let catalogDir = null;
    const cleanupCatalogDir = () => {
      if (!catalogDir) return;
      try { fs.rmSync(catalogDir, { recursive: true, force: true }); } catch {}
      catalogDir = null;
    };
    if (catalog && typeof catalog === 'object') {
      // Hand the hub-resolved per-workspace catalog to the detached mux through a private one-shot file
      // (0700 dir, 0600 file); the child reads and removes it before it subscribes.
      try {
        catalogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-mux-'));
        if (process.platform !== 'win32') fs.chmodSync(catalogDir, 0o700);
        catalogFile = path.join(catalogDir, 'catalog.json');
        fs.writeFileSync(catalogFile, JSON.stringify({ mcpServers: catalog, scope: scope || null }), { mode: 0o600, flag: 'wx' });
      } catch {
        cleanupCatalogDir();
        return { ready: false, retryable: false, detail: 'catalog_write_failed' };
      }
    }
    const muxArgs = [
      script,
      '--worker-mcp-mux',
      '--pair', pairId,
      '--run', runId,
      '--broker', base.href,
      '--token-file', tokenFile,
      // An account-scoped transport (spaceId '') keeps its mux child account-scoped too; the child
      // inherits TESI_WORKSPACE_ID and would otherwise send it as the broker space.
      ...(spaceIdOverride || spaceId ? ['--space-id', spaceIdOverride || spaceId] : spaceId === '' ? ['--no-space'] : []),
      ...(accountIdOverride || cleanAccountId ? ['--account-id', accountIdOverride || cleanAccountId] : []),
      ...(fence ? ['--fenced-folder', fence] : []),
      ...(catalogFile ? ['--catalog-file', catalogFile] : []),
      ...(adopt ? ['--adopt-channels'] : []),
      ...(Number.isSafeInteger(maxLifetimeMs) && maxLifetimeMs >= 0 ? ['--max-lifetime-ms', String(maxLifetimeMs)] : []),
      ...(Number.isSafeInteger(ownerPid) && ownerPid > 0 ? ['--owner-pid', String(ownerPid)] : []),
      ...(typeof reportDir === 'string' && path.isAbsolute(reportDir) ? ['--report-dir', reportDir] : []),
    ];
    const childEnv = {
      ...process.env,
      ...(instanceRootOverride && !process.env.TESI_INSTANCE_ROOT && !process.env.TEAA_INSTANCE_ROOT
        ? { TESI_INSTANCE_ROOT: instanceRootOverride } : {}),
      ...(tokenFile && !process.env.TESI_CONNECTED_COMPUTER_TOKEN_FILE ? { TESI_CONNECTED_COMPUTER_TOKEN_FILE: tokenFile } : {}),
      ...(explicitToken ? { TESI_CONNECTED_COMPUTER_TOKEN: explicitToken } : {}),
      ...(pairAllow ? { TESI_ALLOWED_PAIR_IDS: [...pairAllow].join(',') } : {}),
    };
    const buildScopedMuxLaunch = () => {
      if (!allowSystemdScope) return null;
      if (process.platform !== 'linux') return null;
      if (spawnImpl !== spawn) return null;
      const forceSystemd = process.env.TEHARNESS_MCP_MUX_FORCE_SYSTEMD === '1';
      if (process.env.NODE_TEST_CONTEXT && !forceSystemd) return null;
      if (process.env.TEHARNESS_MCP_MUX_SYSTEMD === '0') return null;
      let systemdRun = null;
      for (const dir of String(childEnv.PATH || '/usr/bin:/bin').split(':')) {
        if (!dir) continue;
        const cand = path.join(dir, 'systemd-run');
        try { if (fs.existsSync(cand)) { systemdRun = cand; break; } } catch {}
      }
      if (!systemdRun) return null;
      const uid = typeof process.getuid === 'function' ? process.getuid() : null;
      const defaultSystemRuntimeDir = uid !== null ? `/run/user/${uid}` : '';
      const runtimeDir = childEnv.XDG_RUNTIME_DIR || defaultSystemRuntimeDir;
      if (!runtimeDir) return null;
      // Never point systemd-run --user at a synthetic /tmp runtime dir holding a non-D-Bus test socket.
      if (!forceSystemd && defaultSystemRuntimeDir && path.resolve(runtimeDir) !== defaultSystemRuntimeDir) return null;
      const busPath = path.join(runtimeDir, 'bus');
      try { if (!fs.statSync(busPath).isSocket()) return null; } catch { return null; }
      const origBus = childEnv.DBUS_SESSION_BUS_ADDRESS;
      const safeRun = String(runId || 'mux').replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 48);
      const unitName = `teharness-mcp-mux-${safeRun}-${Date.now().toString(36).slice(-5)}`;
      const scopeArgs = [
        '--user', '--scope', '--quiet', '--collect',
        `--unit=${unitName}`,
        '--description=TEHarness Connect reverse-MCP mux (independent of TEHarness service)',
      ];
      if (origBus) scopeArgs.push(`--setenv=DBUS_SESSION_BUS_ADDRESS=${origBus}`);
      scopeArgs.push('--', command, ...muxArgs);
      return {
        bin: systemdRun,
        args: scopeArgs,
        env: { ...childEnv, XDG_RUNTIME_DIR: runtimeDir, DBUS_SESSION_BUS_ADDRESS: `unix:path=${busPath}` },
      };
    };
    const scopedLaunch = buildScopedMuxLaunch();
    let child;
    try {
      child = spawnImpl(scopedLaunch ? scopedLaunch.bin : command, scopedLaunch ? scopedLaunch.args : muxArgs, {
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: scopedLaunch ? scopedLaunch.env : childEnv,
        windowsHide: true,
      });
    } catch (err) {
      cleanupCatalogDir();
      return { ready: false, retryable: false, detail: String(err?.code || err?.message || 'spawn_failed').slice(0, 80) };
    }
    return new Promise((resolve) => {
      let buf = '';
      let errBuf = '';
      let settled = false;
      let timedOut = false;
      const alive = () => child.exitCode === null && child.signalCode === null;
      const finish = (ready, failReason = null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdout?.removeListener('data', onData);
        child.stderr?.removeListener('data', onErr);
        child.removeListener('error', onExit);
        child.removeListener('exit', onExit);
        child.removeListener('close', onExit);
        try { child.stdout?.destroy(); } catch {}
        try { child.stderr?.destroy(); } catch {}
        if (ready) {
          try { child.unref(); } catch {}
          detachedMuxChildren.set(runId, child);
          child.__muxExitPromise = new Promise((done) => {
            const onDone = () => {
              if (detachedMuxChildren.get(runId) === child) detachedMuxChildren.delete(runId);
              done();
            };
            if (child.exitCode !== null || child.signalCode !== null) return onDone();
            child.once('exit', onDone);
            child.once('close', onDone);
          });
          resolve({ ready: true, pid: Number.isSafeInteger(child.pid) ? child.pid : null });
          return;
        }
        cleanupCatalogDir();
        try { child.kill('SIGTERM'); } catch {}
        if (timedOut) {
          setTimeout(() => { try { if (alive()) child.kill('SIGKILL'); } catch {} }, 1500).unref?.();
        }
        const errCode = errBuf.trim().split(/\s+/)[0] || '';
        const detail = failReason || errCode || (timedOut ? `timeout_${readyTimeoutMs}ms` : 'exited_before_ready');
        const retryable = !NON_RETRYABLE_MUX_ERRORS.has(errCode);
        resolve({ ready: false, retryable, timedOut, detail, usedSystemdScope: Boolean(scopedLaunch) });
      };
      const onExit = () => finish(false);
      const onErr = (chunk) => {
        if (errBuf.length < 512) errBuf += chunk.toString('utf8');
      };
      const onData = (chunk) => {
        buf += chunk.toString('utf8');
        while (buf.includes('\n')) {
          const nl = buf.indexOf('\n');
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let parsed;
          try {
            parsed = JSON.parse(line);
          } catch {
            finish(false, 'invalid_ready_json');
            return;
          }
          if (parsed?.ready === true) {
            setImmediate(() => finish(alive()));
            return;
          }
          if (parsed && typeof parsed === 'object') {
            finish(false, 'ready_false');
            return;
          }
        }
      };
      const timer = setTimeout(() => {
        timedOut = true;
        finish(false, `timeout_${readyTimeoutMs}ms`);
      }, readyTimeoutMs);
      timer.unref?.();
      child.once('error', onExit);
      child.once('exit', onExit);
      child.once('close', onExit);
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onErr);
    });
  }

  // Resolves false, or { ready: true, pid } once the child reports it is subscribed.
  // Uses a CPU-load-tolerant ready budget (default 10s) and one bounded retry on transient startup failure.
  async function spawnDetachedWorkerMux(opts) {
    const first = await spawnDetachedWorkerMuxOnce(opts, effectiveMuxReadyTimeoutMs);
    if (first.ready) return { ready: true, pid: first.pid };
    if (!first.retryable) return false;
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 200);
      t.unref?.();
    });
    const retryTimeoutMs = first.timedOut
      ? Math.max(3000, Math.min(effectiveMuxReadyTimeoutMs, 6000))
      : effectiveMuxReadyTimeoutMs;
    const second = await spawnDetachedWorkerMuxOnce(first.usedSystemdScope ? { ...opts, allowSystemdScope: false } : opts, retryTimeoutMs);
    return second.ready ? { ready: true, pid: second.pid } : false;
  }

  const contractScopeFile = stateDir ? path.join(stateDir, 'fleet-contract-knowledge-scope.json') : null;

  function readContractKnowledgeScopes() {
    if (!contractScopeFile) return {};
    try {
      const raw = JSON.parse(fs.readFileSync(contractScopeFile, 'utf8'));
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    } catch {
      return {};
    }
  }

  function recordContractKnowledgeScope(contractId, idempotencyKey, binding) {
    if (!contractScopeFile || !binding || typeof binding !== 'object') return;
    const keys = [
      typeof contractId === 'string' && contractId.trim() ? `cid:${contractId.trim()}` : null,
      typeof idempotencyKey === 'string' && idempotencyKey.trim() ? `idem:${idempotencyKey.trim()}` : null,
    ].filter(Boolean);
    if (!keys.length) return;
    try {
      const cur = readContractKnowledgeScopes();
      const entry = {
        workspaceId: binding.workspaceId || null,
        spaceId: binding.spaceId || null,
        ownerKnowledgeAllowed: binding.ownerKnowledgeAllowed !== false,
        fencedFolder: binding.fencedFolder || null,
        pairId: binding.pairId || null,
        recordedAt: new Date().toISOString(),
      };
      for (const k of keys) cur[k] = entry;
      const entries = Object.entries(cur);
      const bounded = entries.length > 500 ? Object.fromEntries(entries.slice(-500)) : cur;
      fs.mkdirSync(path.dirname(contractScopeFile), { recursive: true, mode: 0o700 });
      const tmp = `${contractScopeFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(bounded, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, contractScopeFile);
    } catch { /* best-effort persistence */ }
  }

  function lookupContractKnowledgeScope(args) {
    if (!contractScopeFile || !args || typeof args !== 'object') return null;
    const map = readContractKnowledgeScopes();
    if (typeof args.contractId === 'string' && args.contractId.trim()) {
      const byCid = map[`cid:${args.contractId.trim()}`];
      if (byCid) return byCid;
    }
    if (typeof args.idempotencyKey === 'string' && args.idempotencyKey.trim()) {
      const byIdem = map[`idem:${args.idempotencyKey.trim()}`];
      if (byIdem) return byIdem;
    }
    return null;
  }

  async function ensureWorkerMcpMux(pairId, {
    runId,
    workerMcpCatalog = null,
    workerMcpScope = null,
    spaceIdOverride,
    accountIdOverride,
    fencedFolderOverride,
    detachedWorkerMux = true,
  } = {}) {
    if (!PAIR_RE.test(pairId || '') || typeof runId !== 'string' || !runId.trim()) {
      return { ok: false, reason: 'invalid_mux_args' };
    }
    if (pairAllow && !pairAllow.has(pairId)) {
      return { ok: false, reason: 'device_workspace_not_attached' };
    }
    const support = await loadWorkerMcpSupport();
    if (!support) return { ok: false, reason: workerMcpLoadError || 'reverse_mcp_mux_missing_in_build' };
    const catalog = workerMcpCatalog && typeof workerMcpCatalog === 'object' && Object.keys(workerMcpCatalog).length
      ? workerMcpCatalog
      : null;
    if (!catalog) return { ok: false, reason: 'workspace_knowledge_catalog_missing' };
    const names = Object.keys(catalog);
    const fence = fencedFolderOverride !== undefined ? fencedFolderOverride : fencedFolder;
    const scope = workerMcpScope && typeof workerMcpScope === 'object' ? workerMcpScope : null;
    try {
      if (detachedWorkerMux) {
        const muxReady = await spawnDetachedWorkerMux({
          pairId,
          runId: runId.trim(),
          spaceIdOverride,
          accountIdOverride,
          fence,
          instanceRootOverride: null,
          catalog,
          scope,
          adopt: true,
        });
        return muxReady
          ? { ok: true, runId: runId.trim(), pid: muxReady.pid ?? null, mcpServers: names }
          : { ok: false, reason: 'mcp_mux_not_ready' };
      }
      await runWorkerMcpMux({
        transport: transportApi,
        pairId,
        runId: runId.trim(),
        serverCatalog: catalog,
        instanceRoot: null,
        workspaceTargets: scope,
        ownerKnowledgeAllowed: scope?.ownerKnowledgeAllowed !== false,
        spaceIdOverride,
        accountIdOverride,
      });
      return { ok: true, runId: runId.trim(), mcpServers: names };
    } catch (err) {
      return { ok: false, reason: `mcp_mux_failed:${String(err?.code || err?.message || 'error').slice(0, 80)}` };
    }
  }

  const RUN_ID_RE = /^wrun_[a-f0-9]{20}$/;

  const transportApi = {
    list,
    request,
    ensureWorkerMcpMux,
    // Serve Knowledge again for a run whose mux died while its CLI kept working on the computer (the
    // hub that started it restarted: under systemd the mux is in the hub's cgroup and is stopped with
    // it). Same run id, so the computer's MCP frames for that run reach the new mux, which adopts the
    // channels the CLI already has open (runWorkerMcpMux adoptOrphanChannels).
    async attachWorkerMcpMux(pairId, {
      runId,
      workerMcpCatalog,
      workerMcpScope = null,
      spaceIdOverride,
      accountIdOverride,
      fencedFolderOverride,
      maxLifetimeMs = null,
      ownerPid = null,
      reportDir = null,
    } = {}) {
      if (!PAIR_RE.test(pairId || '') || !RUN_ID_RE.test(String(runId || ''))) fail('work_request_invalid');
      if (pairAllow && !pairAllow.has(pairId)) fail('device_workspace_not_attached');
      if (!workerMcpCatalog || typeof workerMcpCatalog !== 'object' || !Object.keys(workerMcpCatalog).length) {
        return { ok: false, reason: 'workspace_knowledge_catalog_missing' };
      }
      if (!await loadWorkerMcpSupport()) return { ok: false, reason: workerMcpLoadError || 'reverse_mcp_mux_missing_in_build' };
      const fence = fencedFolderOverride !== undefined ? fencedFolderOverride : fencedFolder;
      const ready = await spawnDetachedWorkerMux({
        pairId, runId, spaceIdOverride, accountIdOverride, fence,
        catalog: workerMcpCatalog,
        scope: workerMcpScope && typeof workerMcpScope === 'object' ? workerMcpScope : null,
        adopt: true,
        maxLifetimeMs,
        ownerPid,
        reportDir,
      });
      return ready ? { ok: true, runId, pid: ready.pid ?? null } : { ok: false, reason: 'mcp_mux_not_ready' };
    },
    // true: that run's mux process is alive; false: it is not; null: alive but not verifiable here.
    workerMcpMuxAlive({ runId, pid } = {}) {
      const child = detachedMuxChildren.get(runId);
      if (child && child.exitCode === null && child.signalCode === null && (!pid || child.pid === pid)) return true;
      return detachedMuxProcessMatches(pid, runId);
    },
    // Stop a run's mux. At the end of its turn (SIGTERM) the mux closes the run's channels. A handover
    // (SIGUSR2, where the platform has it) ends a previous mux that a new one replaces: it exits without
    // closing the channels, which the new mux adopts. A mux this transport did not start is signalled only
    // when its process is verified to be that run's mux.
    stopWorkerMcpMux({ runId, pid, handover = false } = {}) {
      const signal = handover && process.platform !== 'win32' ? 'SIGUSR2' : 'SIGTERM';
      const child = detachedMuxChildren.get(runId);
      if (child && child.exitCode === null && child.signalCode === null) {
        try {
          trackStoppingMuxExit(child.__muxExitPromise || waitForPidExit(child.pid));
          child.kill(signal);
          return true;
        } catch {
          return false;
        }
      }
      if (detachedMuxProcessMatches(pid, runId) !== true) return false;
      try {
        trackStoppingMuxExit(waitForPidExit(pid));
        process.kill(pid, signal);
        return true;
      } catch {
        return false;
      }
    },
    async waitForDetachedMuxesStopped({ timeoutMs = 1500 } = {}) {
      if (stoppingMuxExits.size === 0) return true;
      const pending = [...stoppingMuxExits];
      let timer = null;
      try {
        return await Promise.race([
          Promise.allSettled(pending).then(() => true),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(false), Math.max(50, timeoutMs));
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
    readFile(pairId, filePath, maxBytes = 131072, { spaceIdOverride, accountIdOverride } = {}) {
      return request('read', { path: filePath, maxBytes }, pairId, { spaceIdOverride, accountIdOverride });
    },
    subscribeEvents,
    async probe(pairId) {
      const probed = await request('probe', {}, pairId);
      return {...probed, resources: normalizeProbeResources(probed?.resources, probed)};
    },
    async writeInput(pairId, relativePath, bytes, { fencedSubpath = null, maxBytes = 131072, spaceIdOverride, accountIdOverride } = {}) {
      if (!PAIR_RE.test(pairId || '')) fail('work_request_invalid');
      if (pairAllow && !pairAllow.has(pairId)) fail('device_workspace_not_attached');
      if (typeof relativePath !== 'string' || !relativePath.trim()) fail('work_request_invalid');
      const clean = relativePath.replace(/\\/g, '/').replace(/^\/+/, '').trim();
      if (!clean || clean.split('/').some(seg => !seg || seg === '.' || seg === '..')) fail('work_request_invalid');
      let scopedPath;
      try { scopedPath = scopeRelativePath(clean, fencedSubpath ?? fencedFolder); }
      catch (err) { fail(err?.message === 'path_escape' ? 'path_escape' : 'work_request_invalid'); }
      if (!scopedPath) fail('work_request_invalid');
      const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes ?? ''), 'utf8');
      const boundedMax = Math.max(1, Math.min(Number.isSafeInteger(maxBytes) ? maxBytes : 131072, 131072));
      if (buf.byteLength > boundedMax) fail('work_request_size');
      const base64 = buf.toString('base64');
      try {
        return await request('write', { path: scopedPath, base64 }, pairId, { spaceIdOverride, accountIdOverride });
      } catch (err) {
        if (err?.code !== 'path_missing') throw err;
        const effectiveFence = fencedSubpath ?? fencedFolder ?? null;
        return request('work', {
          method: 'stageInput',
          args: { path: clean, base64 },
          ...(effectiveFence ? { fencedFolder: effectiveFence } : {}),
        }, pairId, { spaceIdOverride, accountIdOverride });
      }
    },
    async readOutput(pairId, relPath, {fencedSubpath = null, maxBytes = 131072, spaceIdOverride, accountIdOverride} = {}) {
      if (!PAIR_RE.test(pairId || '')) fail('work_request_invalid');
      if (pairAllow && !pairAllow.has(pairId)) fail('device_workspace_not_attached');
      let scopedPath;
      try { scopedPath = scopeRelativePath(relPath, fencedSubpath ?? fencedFolder); }
      catch (err) { fail(err?.message === 'path_escape' ? 'path_escape' : 'work_request_invalid'); }
      if (!scopedPath) fail('work_request_invalid');
      const boundedMax = Math.max(1, Math.min(Number.isSafeInteger(maxBytes) ? maxBytes : 131072, 131072));
      const res = await request('read', {path: scopedPath, maxBytes: boundedMax}, pairId, {spaceIdOverride, accountIdOverride});
      if (!res || typeof res.base64 !== 'string') fail('device_unavailable');
      return {path: scopedPath, base64: res.base64};
    },
    async call(pairId, method, args, {
      fencedFolderOverride,
      spaceIdOverride,
      accountIdOverride,
      timeoutMs,
      detachedWorkerMux = false,
      workerMcpCatalog = null,
      workerMcpScope = null,
      mcpRunId: requestedMcpRunId = null,
      knowledgeUnavailableReason = null,
      knowledgePolicy: callPolicy = undefined,
      knowledgeWhere = null,
      // Told { runId, servers, pid } once a reverse-MCP mux serves this call's run, so the caller can
      // keep the run id (a reattach after a hub restart re-serves the same run) and stop the mux.
      onWorkerMcpRun = null,
      // Lifetime of a detached mux; 0 = none (see runWorkerMcpMux). Omitted: the mux default.
      workerMcpMaxLifetimeMs = null,
      // A long-running owner (the TEHarness hub) binds the detached mux to its own process: the mux ends
      // when the owner is gone, so a run outliving its hub never leaves an unowned mux behind. One-shot
      // callers (the --dispatch CLI) leave it unset so the mux outlives them.
      workerMcpOwnerPid = null,
      // Absolute directory where a detached mux writes `<runId>.json` (or `<runId>-adopted.json`) when it
      // exits: why it stopped and how many channels/calls it served. Only written if the directory already
      // exists (never recreated after shutdown/uninstall). Nothing is written when unset.
      workerMcpReportDir = null,
      // The computer's freshly probed reverseMcpCapabilities (for example { gemini: true } from a
      // Windows runtime that carries MCP for Antigravity). Never inferred for an older runtime.
      remoteMcpCapabilities = null,
    } = {}) {
      if (!PAIR_RE.test(pairId || '') || !WORK_METHODS.includes(method)) fail('work_request_invalid');
      if (pairAllow && !pairAllow.has(pairId)) fail('device_workspace_not_attached');
      if (method === 'library') {
        const p = await request('probe', {}, pairId, {spaceIdOverride, accountIdOverride});
        if (p?.available === false) fail(p.reason || 'work_unavailable');
        return {bundles: [], complete: true};
      }
      const fence = fencedFolderOverride !== undefined ? fencedFolderOverride : fencedFolder;
      const contract = args?.contract;
      if (method === 'submit' && contract?.provider === 'claude' && contract.claudeSeatRefs?.length) {
        // Earlier devices accept this contract but silently ignore its account selection.
        const options = await request('work', {
          method: 'options', args: {request: {provider: 'claude'}},
          ...(fence ? {fencedFolder: fence} : {}),
        }, pairId, {timeoutMs, spaceIdOverride, accountIdOverride});
        if (options?.claudeSeatRouting !== 1) {
          fail('claude_seat_routing_unavailable', 'This computer cannot select the Claude subscription enabled in Alt+A. Update Connect or choose a computer with subscription routing.');
        }
      }
      let mcpServers;
      let mcpRunId;
      let knowledgeMiss = null;
      const callerChoseRun = typeof args?.mcpRunId === 'string';
      const callerSuppressed = Boolean(args) && args.mcpRunId === null;
      const isWin32GeminiSubmit = method === 'submit'
        && (args?.contract?.provider === 'gemini' || args?.contract?.provider === 'antigravity' || args?.contract?.provider === 'agy')
        && remoteMcpCapabilities?.gemini !== true
        && registryFile
        && (() => {
          try {
            const reg = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
            const entry = (Array.isArray(reg?.computers) ? reg.computers : []).find((c) => c?.connectedPairId === pairId);
            return entry?.platform === 'win32';
          } catch {
            return false;
          }
        })();
      const hasInjectedCatalog = Boolean(
        workerMcpCatalog && typeof workerMcpCatalog === 'object' && Object.keys(workerMcpCatalog).length > 0
      );
      if (WORKER_MCP_METHODS.has(method) && !callerChoseRun) {
        if (callerSuppressed) knowledgeMiss = 'caller_suppressed_mcp';
        else if (knowledgeUnavailableReason && !hasInjectedCatalog) knowledgeMiss = String(knowledgeUnavailableReason);
        else if (isWin32GeminiSubmit) knowledgeMiss = 'win32_gemini_mcp_unsupported';
        else {
          const support = await loadWorkerMcpSupport();
          if (!support) knowledgeMiss = workerMcpLoadError || 'reverse_mcp_mux_missing_in_build';
          else {
            let catalog = null;
            let scope = null;
            let instanceRoot = null;
            let catalogInjected = false;
            if (workerMcpCatalog && typeof workerMcpCatalog === 'object' && Object.keys(workerMcpCatalog).length) {
              catalog = workerMcpCatalog;
              scope = workerMcpScope && typeof workerMcpScope === 'object' ? workerMcpScope : null;
              catalogInjected = true;
            } else if (knowledgeCatalogFile) {
              const objective = args?.contract?.objective;
              if (typeof objective === 'string' && objective.startsWith(KNOWLEDGE_MISS_NOTICE_PREFIX)) {
                knowledgeMiss = 'submitter_marked_knowledge_unattached';
              } else {
                const published = selectPublishedKnowledgeCatalog(knowledgeCatalogFile, process.env);
                if (published.ok) {
                  catalog = published.catalog;
                  scope = published.scope;
                  catalogInjected = true;
                } else {
                  knowledgeMiss = published.reason;
                }
              }
            } else if (support.resolveWorkerInstanceMcps) {
              scope = parseWorkerScopeFromEnv(process.env, { spaceId: spaceIdOverride ?? spaceId, fencedFolder: fence });
              const fallbackInstRoot = inferLocalInstanceRoot();
              const muxResolveEnv = fallbackInstRoot && !process.env.TESI_INSTANCE_ROOT && !process.env.TEAA_INSTANCE_ROOT
                ? { ...process.env, TESI_INSTANCE_ROOT: fallbackInstRoot }
                : process.env;
              try {
                const resolved = support.resolveWorkerInstanceMcps({
                  env: muxResolveEnv,
                  workspaceScope: scope,
                  nodeId: `remote-${pairId.slice(0, 12)}`,
                  includeToolkits: true,
                });
                instanceRoot = resolved.instanceRoot || null;
                if (!instanceRoot) knowledgeMiss = 'instance_root_not_found';
                else catalog = resolved.mcpServers || null;
              } catch (err) {
                knowledgeMiss = `worker_mcp_resolve_failed:${String(err?.code || err?.message || 'error').slice(0, 80)}`;
              }
            } else if (stateDir && support.remoteTurnKnowledge && support.workspaceKnowledge) {
              // Fleet json-stdio CLI dispatch (--state-dir): resolve the contract's own workspace Knowledge
              // store. On resume/amend/answer, strictly bind to the originating contract's saved workspace
              // scope — never leak the caller's workspace Knowledge into another workspace's contract!
              try {
                const isContinuation = method === 'resume' || method === 'amend' || method === 'answer';
                const contractBinding = isContinuation ? lookupContractKnowledgeScope(args) : null;
                if (isContinuation && !contractBinding) {
                  knowledgeMiss = 'contract_knowledge_scope_unknown';
                } else {
                  const envScope = parseWorkerScopeFromEnv(process.env, { spaceId: spaceIdOverride ?? null, fencedFolder: fence });
                  const wsId = contractBinding
                    ? (contractBinding.workspaceId || contractBinding.spaceId || null)
                    : (envScope?.workspaceId || envScope?.spaceId
                        || process.env.TEHARNESS_WORKSPACE_ID || process.env.TESI_WORKSPACE_ID || null);
                  const effectiveOwnerAllowed = contractBinding
                    ? contractBinding.ownerKnowledgeAllowed !== false
                    : envScope?.ownerKnowledgeAllowed !== false;
                  const effectiveFence = contractBinding ? (contractBinding.fencedFolder || null) : fence;
                  let workspaces = [];
                  try {
                    const stPath = path.join(stateDir, 'harness-state.json');
                    if (fs.existsSync(stPath)) {
                      const saved = JSON.parse(fs.readFileSync(stPath, 'utf8'));
                      if (Array.isArray(saved?.workspaces)) workspaces = saved.workspaces;
                    }
                  } catch { /* fall back to synthetic workspace row from scope */ }
                  if (wsId && !workspaces.some((w) => w?.id === wsId)) {
                    workspaces = [...workspaces, {
                      id: wsId,
                      name: wsId,
                      knowledgeMode: effectiveOwnerAllowed === false ? 'isolated' : 'host',
                      ...(effectiveFence ? { fencedFolder: effectiveFence } : {}),
                    }];
                  }
                  const effectiveWsId = wsId || (workspaces.length ? null : 'ws-default');
                  if (effectiveWsId && !workspaces.some((w) => w?.id === effectiveWsId)) {
                    workspaces = [...workspaces, {
                      id: effectiveWsId,
                      name: 'Default Workspace',
                      knowledgeMode: effectiveOwnerAllowed === false ? 'isolated' : 'host',
                    }];
                  }
                  const knowledgeScope = support.workspaceKnowledge.resolveWorkspaceKnowledge({
                    stateDir,
                    workspaces,
                    workspaceId: effectiveWsId,
                    ensure: true,
                  });
                  const built = support.remoteTurnKnowledge.buildRemoteTurnMcpCatalog({
                    knowledgeScope,
                    workspaceId: effectiveWsId,
                  });
                  if (built.ok) {
                    catalog = built.catalog;
                    scope = {
                      ...(built.scope || {}),
                      workspaceId: effectiveWsId,
                      ownerKnowledgeAllowed: effectiveOwnerAllowed && (built.scope?.ownerKnowledgeAllowed !== false),
                    };
                  } else {
                    knowledgeMiss = built.reason || 'workspace_knowledge_catalog_missing';
                  }
                }
              } catch (err) {
                knowledgeMiss = `workspace_knowledge_resolve_failed:${String(err?.code || err?.message || 'error').slice(0, 80)}`;
              }
            } else {
              knowledgeMiss = 'workspace_knowledge_catalog_missing';
            }
            const names = catalog ? Object.keys(catalog) : [];
            if (!knowledgeMiss && !names.includes('knowledge')) {
              knowledgeMiss = knowledgeUnavailableReason ? String(knowledgeUnavailableReason) : 'knowledge_config_not_resolved';
            }
            const effectiveMcpPolicy = remoteKnowledgePolicy(callPolicy ?? knowledgePolicy);
            if (names.length > 0 && (names.includes('knowledge') || effectiveMcpPolicy === 'notice')) {
              mcpServers = names;
              mcpRunId = (typeof requestedMcpRunId === 'string' && requestedMcpRunId.trim())
                ? requestedMcpRunId.trim()
                : `wrun_${crypto.randomBytes(10).toString('hex')}`;
              try {
                if (detachedWorkerMux) {
                  const muxReady = await spawnDetachedWorkerMux({
                    pairId, runId: mcpRunId, spaceIdOverride, accountIdOverride, fence,
                    instanceRootOverride: instanceRoot,
                    catalog: (catalogInjected || !instanceRoot) ? catalog : null,
                    scope: (catalogInjected || !instanceRoot) ? scope : null,
                    maxLifetimeMs: workerMcpMaxLifetimeMs,
                    ownerPid: workerMcpOwnerPid,
                    reportDir: workerMcpReportDir,
                  });
                  if (!muxReady) {
                    knowledgeMiss = 'mcp_mux_not_ready';
                    mcpServers = undefined;
                    mcpRunId = undefined;
                  } else if (typeof onWorkerMcpRun === 'function') {
                    try { onWorkerMcpRun({ runId: mcpRunId, servers: [...names], pid: muxReady.pid ?? null }); } catch {}
                  }
                } else {
                  await runWorkerMcpMux({
                    transport: transportApi,
                    pairId,
                    runId: mcpRunId,
                    serverCatalog: catalog,
                    instanceRoot,
                    workspaceTargets: scope,
                    ownerKnowledgeAllowed: scope?.ownerKnowledgeAllowed !== false,
                    spaceIdOverride,
                    accountIdOverride,
                  });
                }
              } catch (err) {
                // Event subscription unavailable: this turn has no reverse-MCP. Recorded, never silent.
                knowledgeMiss = `mcp_mux_failed:${String(err?.code || err?.message || 'error').slice(0, 80)}`;
                mcpServers = undefined;
                mcpRunId = undefined;
              }
            }
          }
        }
      }
      if (WORKER_MCP_METHODS.has(method) && !callerChoseRun && !(mcpServers || []).includes('knowledge')) {
        const reason = knowledgeMiss || 'knowledge_not_attached';
        const policy = remoteKnowledgePolicy(callPolicy ?? knowledgePolicy);
        reportKnowledgeMiss({ pairId, method, reason, policy });
        if (policy !== 'notice') fail(KNOWLEDGE_UNAVAILABLE_CODE, knowledgeUnavailableMessage(reason, knowledgeWhere || pairId));
        if (method === 'submit') args = withKnowledgeMissNotice(args, reason);
      }
      if (method === 'submit' && args && typeof args === 'object' && args.contract && typeof args.contract === 'object') {
        const normalizedContract = normalizeConnectWorkContract(args.contract);
        if (normalizedContract !== args.contract) args = { ...args, contract: normalizedContract };
      }
      const res = await request(
        'work',
        {
          method,
          args,
          ...(fence ? {fencedFolder: fence} : {}),
          ...(mcpServers ? {mcpServers, mcpRunId} : {}),
        },
        pairId,
        {
          timeoutMs: timeoutMs ?? (method === 'events' || method === 'inspect' || method === 'submit' ? 620000 : 120000),
          spaceIdOverride,
          accountIdOverride,
        },
      );
      if (method === 'submit' && stateDir) {
        const recContractId = res?.contract?.contractId || res?.contractId || null;
        const recIdemKey = args?.idempotencyKey || null;
        const envScope = parseWorkerScopeFromEnv(process.env, { spaceId: spaceIdOverride ?? null, fencedFolder: fence });
        const effectiveScope = (workerMcpScope && typeof workerMcpScope === 'object' ? workerMcpScope : null) || envScope || {};
        const wsId = effectiveScope.workspaceId || effectiveScope.spaceId
          || process.env.TEHARNESS_WORKSPACE_ID || process.env.TESI_WORKSPACE_ID || null;
        recordContractKnowledgeScope(recContractId, recIdemKey, {
          workspaceId: wsId,
          spaceId: spaceIdOverride ?? spaceId ?? null,
          ownerKnowledgeAllowed: effectiveScope.ownerKnowledgeAllowed !== false,
          fencedFolder: fence || null,
          pairId,
        });
      }
      return res;
    },
    async directWork(pairId, method, args = {}, { spaceIdOverride, accountIdOverride, timeoutMs } = {}) {
      if (!PAIR_RE.test(pairId || '') || !DIRECT_WORK_METHODS.has(method)) fail('work_request_invalid');
      if (pairAllow && !pairAllow.has(pairId)) fail('device_workspace_not_attached');
      return request('work', { method, args: args && typeof args === 'object' ? args : {} }, pairId, {
        spaceIdOverride,
        accountIdOverride,
        timeoutMs,
      });
    },
    async directExec(pairId, args = {}, opts = {}) {
      return transportApi.directWork(pairId, 'exec', args, opts);
    },
  };
  return transportApi;
}

export function createConnectedWorkClient(envOrOpts = process.env) {
  const isEnv = envOrOpts && typeof envOrOpts === 'object' && !Object.hasOwn(envOrOpts, 'request') && (
    Object.hasOwn(envOrOpts, 'TESI_CONNECTED_COMPUTER_URL') ||
    Object.hasOwn(envOrOpts, 'TESI_CONNECTED_COMPUTER_TOKEN') ||
    Object.hasOwn(envOrOpts, 'TESI_CONNECTED_COMPUTER_TOKEN_FILE') ||
    Object.hasOwn(envOrOpts, 'TESI_WORKSPACE_ACCOUNT_ID') ||
    Object.hasOwn(envOrOpts, 'PATH')
  );
  if (!isEnv && envOrOpts && typeof envOrOpts.request === 'function') return envOrOpts;
  const rawPairs = isEnv
    ? (envOrOpts.TESI_WORKSPACE_PAIR_IDS !== undefined ? envOrOpts.TESI_WORKSPACE_PAIR_IDS : envOrOpts.TESI_ALLOWED_PAIR_IDS)
    : undefined;
  const parsedPairs = rawPairs !== undefined ? String(rawPairs).split(',').map(s => s.trim()).filter(Boolean) : null;
  return createGuestWorkTransport(isEnv ? {
    brokerUrl: envOrOpts.TESI_CONNECTED_COMPUTER_URL || 'http://127.0.0.1:4470',
    tokenFile: envOrOpts.TESI_CONNECTED_COMPUTER_TOKEN_FILE || '/etc/tesi/model-token',
    token: envOrOpts.TESI_CONNECTED_COMPUTER_TOKEN || null,
    accountId: envOrOpts.TESI_WORKSPACE_ACCOUNT_ID || null,
    spaceId: envOrOpts.TESI_WORKSPACE_ID || envOrOpts.TESI_WORKSPACE_SPACE_ID || null,
    fencedFolder: envOrOpts.TESI_WORKSPACE_FENCED_FOLDER || null,
    allowedPairIds: parsedPairs,
    registryFile: envOrOpts.TOOLSENABLED_COMPUTERS_CONFIG,
  } : envOrOpts);
}

export function createGuestWorkAdapter(transport) {
  const tools = [
    {
      name: 'connected_computer_work_list',
      description: 'Discover this workspace’s connected computers, measured resources, chosen work scope and native availability; sync native placement.',
      inputSchema: {type: 'object', properties: {}, additionalProperties: false},
    },
    ...WORK_METHODS.map(method => ({
      name: 'connected_computer_work_' + method,
      description: `${method} a retained native Fleet contract on this workspace’s connected computer. Retain idempotencyKey and contractId; inspect uncertain effects before resuming.`,
      inputSchema: {
        type: 'object',
        required: ['pairId', 'args'],
        properties: {
          pairId: {type: 'string', pattern: '^pair-[a-f0-9]{32}$'},
          args: {type: 'object'},
        },
        additionalProperties: false,
      },
    })),
  ];
  return {
    tools,
    async call(name, args = {}) {
      try {
        let value;
        if (name === 'connected_computer_work_list') {
          if (Object.keys(args).length) fail('work_request_invalid');
          value = await transport.list();
        } else {
          const method = name.replace('connected_computer_work_', '');
          if (!tools.some(t => t.name === name) || Object.keys(args).some(k => !['pairId', 'args'].includes(k))) {
            fail('work_request_invalid');
          }
          value = await transport.call(args.pairId, method, args.args);
        }
        return {isError: false, content: [{type: 'text', text: JSON.stringify(value)}]};
      } catch (e) {
        return {isError: true, content: [{type: 'text', text: JSON.stringify({error: e.code || 'device_unavailable', replayAllowed: false})}]};
      }
    },
  };
}

if (isCliEntrypoint(process.argv[1], import.meta.url)) {
  guardStdioBrokenPipe(process.stdout);
  guardStdioBrokenPipe(process.stderr);
  const argv = process.argv.slice(2), get = key => argv[argv.indexOf(key) + 1];
  const isDispatch = argv.includes('--dispatch');
  const rawAllowed = process.env.TESI_ALLOWED_PAIR_IDS !== undefined
    ? process.env.TESI_ALLOWED_PAIR_IDS
    : process.env.TESI_WORKSPACE_PAIR_IDS;
  const allowed = rawAllowed !== undefined ? rawAllowed.split(',').map(s => s.trim()).filter(Boolean) : null;
  // --no-space: this descriptor reaches the broker in its own account scope. The caller's workspace
  // (TESI_WORKSPACE_ID, or a per-call --space-id such as the one Fleet adds for declared outputs) is
  // then never sent as a broker space. An installation whose workspaces are not broker spaces (TEHarness
  // ws-personal, ws-business) was otherwise refused device_workspace_not_attached on every call. The
  // workspace scope still selects the remote worker's reverse-MCP servers (TESI_WORKSPACE_SCOPE_JSON).
  const noSpace = argv.includes('--no-space');
  const rawAllowedSpaces = argv.includes('--allowed-spaces') ? String(get('--allowed-spaces') || '') : '';
  const rawMappedSpaces = argv.includes('--mapped-spaces') ? String(get('--mapped-spaces') || '') : '';
  const mappedSpacesList = [...new Set([rawAllowedSpaces, rawMappedSpaces].join(',').split(',').map((s) => s.trim()).filter((s) => /^[A-Za-z0-9_-]{1,80}$/.test(s)))];
  const firstSpaceIdx = argv.indexOf('--space-id');
  const lastSpaceIdx = argv.lastIndexOf('--space-id');
  const configuredSpace = !noSpace && firstSpaceIdx >= 0 ? argv[firstSpaceIdx + 1] : undefined;
  const trailingSpace = lastSpaceIdx >= 0 && (noSpace || lastSpaceIdx !== firstSpaceIdx) ? argv[lastSpaceIdx + 1] : null;
  const envBrokerSpace = brokerSpaceForCall({ noSpace, spaceIdArg: configuredSpace, mappedSpaces: mappedSpacesList });
  const trailingMapped = trailingSpace && mappedSpacesList.includes(trailingSpace) ? trailingSpace : null;
  const resolvedCliSpace = trailingMapped !== null ? trailingMapped : envBrokerSpace;
  const transport = createGuestWorkTransport({
    brokerUrl: argv.includes('--broker') ? get('--broker') : undefined,
    tokenFile: argv.includes('--token-file') ? get('--token-file') : undefined,
    accountId: argv.includes('--account-id') ? get('--account-id') : undefined,
    spaceId: resolvedCliSpace,
    fencedFolder: argv.includes('--fenced-folder') ? get('--fenced-folder') : undefined,
    allowedPairIds: allowed,
    stateDir: argv.includes('--state-dir') ? get('--state-dir') : undefined,
    knowledgeCatalogFile: argv.includes('--knowledge-catalogs') ? get('--knowledge-catalogs') : null,
  });
  try {
    if (argv.includes('--worker-mcp-mux')) {
      const pairId = get('--pair');
      const runId = get('--run');
      const support = await loadWorkerMcpSupport();
      const catalogFile = argv.includes('--catalog-file') ? get('--catalog-file') : null;
      let injected = null;
      if (catalogFile) {
        try {
          const parsed = JSON.parse(fs.readFileSync(catalogFile, 'utf8'));
          if (parsed?.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)) injected = parsed;
        } catch { injected = null; }
        try { fs.rmSync(path.dirname(catalogFile), { recursive: true, force: true }); } catch {}
      }
      if (!support || !pairId || !runId || (catalogFile && !injected)) {
        process.stdout.write('{"ready":false}\n');
      } else if (injected) {
        const scope = injected.scope && typeof injected.scope === 'object' ? injected.scope : null;
        // --max-lifetime-ms: the turn's own limit, from the hub (0 = an Unlimited turn: no fixed lifetime;
        // the hub stops this mux when the turn ends).
        const lifetimeArg = argv.includes('--max-lifetime-ms') ? Number(get('--max-lifetime-ms')) : NaN;
        const reportDir = argv.includes('--report-dir') ? get('--report-dir') : null;
        let handle = null;
        let reportWritten = false;
        let stoppedBySignal = false;
        let pendingSignalAction = null;
        // M1 fix: write once, and only if the hub-created report directory already exists; never recreate a
        // deleted stateDir after hub shutdown, uninstall, or test cleanup (skip silently on ENOENT).
        const writeReport = (reason) => {
          if (reportWritten || !reportDir || !path.isAbsolute(reportDir)) return;
          reportWritten = true;
          try {
            if (!fs.existsSync(reportDir)) return;
            const name = `${runId}${argv.includes('--adopt-channels') ? '-adopted' : ''}.json`;
            const stats = typeof handle?.report === 'function' ? handle.report() : {};
            fs.writeFileSync(path.join(reportDir, name), `${JSON.stringify({ at: new Date().toISOString(), exit: reason, ...stats })}\n`, { mode: 0o600 });
          } catch {}
        };
        // Stopped by its owner at the end of the turn: close the channels and the backends it started.
        const stopMux = () => {
          stoppedBySignal = true;
          if (!handle) {
            pendingSignalAction = 'stop';
            return;
          }
          handle.close();
          writeReport('stopped');
          setTimeout(() => process.exit(0), 2000).unref();
        };
        // Owner gone, or replaced by a new mux for the same run (handover): leave the run's channels open
        // on the computer so the next mux can adopt them; closing them would end the CLI's Knowledge
        // session. Backends see their stdin close and exit with this process.
        let leavingChannelsOpen = false;
        const leaveChannelsOpen = (reason) => {
          if (leavingChannelsOpen) return;
          if (!handle) {
            pendingSignalAction = reason;
            return;
          }
          leavingChannelsOpen = true;
          writeReport(reason);
          const doneTimer = setTimeout(() => process.exit(0), 900);
          doneTimer.unref?.();
          Promise.resolve(handle.reapLocalBackends?.(750))
            .catch(() => {})
            .finally(() => {
              clearTimeout(doneTimer);
              process.exit(0);
            });
        };
        // Register signal handlers BEFORE onReady announces {"ready":true} so an immediate SIGTERM/SIGUSR2
        // from the hub can never hit Node's default signal handler before stopMux is installed.
        process.once('SIGTERM', stopMux);
        if (process.platform !== 'win32') process.once('SIGUSR2', () => leaveChannelsOpen('handover'));
        handle = await runWorkerMcpMux({
          transport,
          pairId,
          runId,
          serverCatalog: injected.mcpServers,
          instanceRoot: null,
          workspaceTargets: scope,
          ownerKnowledgeAllowed: scope?.ownerKnowledgeAllowed !== false,
          maxLifetimeMs: Number.isSafeInteger(lifetimeArg) && lifetimeArg >= 0
            ? lifetimeArg
            : (Number(process.env.TEHARNESS_REMOTE_MCP_MAX_MS) > 0 ? Number(process.env.TEHARNESS_REMOTE_MCP_MAX_MS) : 0),
          adoptOrphanChannels: argv.includes('--adopt-channels'),
          onReady: () => { process.stdout.write('{"ready":true}\n'); },
        });
        if (pendingSignalAction === 'stop') stopMux();
        else if (pendingSignalAction) leaveChannelsOpen(pendingSignalAction);
        const ownerPid = argv.includes('--owner-pid') ? Number(get('--owner-pid')) : NaN;
        if (Number.isSafeInteger(ownerPid) && ownerPid > 0) {
          const ownerWatch = setInterval(() => {
            let gone = false;
            try {
              process.kill(ownerPid, 0);
              gone = processIsZombie(ownerPid);
            } catch (err) {
              gone = err?.code !== 'EPERM';
            }
            if (!gone) return;
            clearInterval(ownerWatch);
            leaveChannelsOpen('owner_gone');
          }, 2000);
          ownerWatch.unref();
        }
        await handle.done;
        writeReport('ended');
        if (stoppedBySignal) process.exit(0);
      } else {
        const scope = parseWorkerScopeFromEnv(process.env, {
          spaceId: argv.includes('--space-id') ? get('--space-id') : null,
          fencedFolder: argv.includes('--fenced-folder') ? get('--fenced-folder') : null,
        });
        const cliTokenFile = argv.includes('--token-file') ? get('--token-file') : null;
        const baseEnv = cliTokenFile && !process.env.TESI_CONNECTED_COMPUTER_TOKEN_FILE
          ? { ...process.env, TESI_CONNECTED_COMPUTER_TOKEN_FILE: cliTokenFile }
          : process.env;
        const selfInstMatch = path.resolve(process.argv[1] || '').match(/^(\/.+?)\/releases\/(?:[0-9a-f]{64}|current)\/tree\//);
        const muxEnv = selfInstMatch && !baseEnv.TESI_INSTANCE_ROOT && !baseEnv.TEAA_INSTANCE_ROOT
          ? { ...baseEnv, TESI_INSTANCE_ROOT: selfInstMatch[1] }
          : baseEnv;
        const resolved = support.resolveWorkerInstanceMcps({
          env: muxEnv,
          workspaceScope: scope,
          nodeId: `remote-${pairId.slice(0, 12)}`,
          includeToolkits: true,
        });
        if (!resolved.instanceRoot || !Object.keys(resolved.mcpServers || {}).length) {
          process.stdout.write('{"ready":false}\n');
        } else {
          const handle = await runWorkerMcpMux({
            transport,
            pairId,
            runId,
            serverCatalog: resolved.mcpServers,
            instanceRoot: resolved.instanceRoot,
            workspaceTargets: scope,
            ownerKnowledgeAllowed: scope?.ownerKnowledgeAllowed !== false,
            onReady: () => { process.stdout.write('{"ready":true}\n'); },
          });
          await handle.done;
        }
      }
    } else if (argv.includes('--read-output')) {
      const out = await transport.readOutput(get('--pair'), get('--read-output'), {
        fencedSubpath: argv.includes('--fenced-subpath') ? get('--fenced-subpath') : null,
      });
      process.stdout.write(JSON.stringify(out) + '\n');
    } else if (argv.includes('--write-input')) {
      let stdinRaw = '';
      for await (const chunk of process.stdin) {
        stdinRaw += chunk;
        if (Buffer.byteLength(stdinRaw) > MAX_REQUEST_BYTES) fail('work_request_size');
      }
      const parsedIn = JSON.parse(stdinRaw || '{}');
      if (!parsedIn || typeof parsedIn.base64 !== 'string') fail('work_request_invalid');
      const out = await transport.writeInput(get('--pair'), get('--write-input'), Buffer.from(parsedIn.base64, 'base64'), {
        fencedSubpath: argv.includes('--fenced-subpath') ? get('--fenced-subpath') : null,
        maxBytes: argv.includes('--max-bytes') ? Number(get('--max-bytes')) : 131072,
      });
      process.stdout.write(JSON.stringify(out) + '\n');
    } else if (argv.includes('--probe')) {
      const row = await transport.probe(get('--pair'));
      if (row.available === false) fail('work_unavailable');
      process.stdout.write(JSON.stringify(row.resources) + '\n');
    } else if (isDispatch) {
      let bytes = '';
      for await (const chunk of process.stdin) {
        bytes += chunk;
        if (Buffer.byteLength(bytes) > MAX_REQUEST_BYTES) fail('work_request_size');
      }
      const tool = argv.at(-1), method = tool.replace(/^fleet\.contract\./, '');
      process.stdout.write(JSON.stringify(await transport.call(get('--pair'), method, JSON.parse(bytes || '{}'), { detachedWorkerMux: true })) + '\n');
    } else {
      transport.list().catch(() => {});
      const timer = setInterval(() => transport.list().catch(() => {}), 15000);
      timer.unref();
      serveGuestMcp(createGuestWorkAdapter(transport));
    }
  } catch (e) {
    const rawCode = String(e?.code || 'device_unavailable');
    if (isDispatch && !isTransportFailureCode(rawCode)) {
      const upperCode = rawCode.toUpperCase().replace(/[^A-Z0-9_]/g, '_').replace(/^[^A-Z]+/, 'ERR_') || 'DEVICE_ERROR';
      const safeCode = upperCode.length < 2 ? `${upperCode}_ERR` : upperCode.slice(0, 128);
      safeStdioWrite(process.stderr, JSON.stringify({error: {code: safeCode, message: String(e?.message || safeCode)}}) + '\n');
    } else {
      safeStdioWrite(process.stderr, rawCode + '\n');
    }
    process.exitCode = 1;
  }
}
