// A running ToolsEnabled GPU Rental belongs to Agent Launcher. TEHarness reads
// metadata, quotes live offers from ToolsEnabled GPU Rentals (Nebius & Vast.ai
// Secure Cloud), launches confirmed rentals in isolated background units, and
// uses already-open local tunnels. Never rent on join; never allow non-Secure-Cloud Vast.
import { instanceToolMode } from './instance-tools.mjs';
import { resolveCanonicalCard } from './im-physics-engine.mjs';
import { formatGpuJobStatus, rentalPlace, vendorDisplayLabel } from './model-instances.mjs';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync, mkdirSync, openSync, closeSync, readFileSync, readSync, readdirSync,
  writeFileSync, renameSync, statSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const run = promisify(execFile);
const VALID_ID = /^tegpu-[a-f0-9]{24}$/;
const safeLabel = (s) => (typeof s === 'string' && s.length <= 256 && !/[\u0000-\u001f\u007f-\u009f]/.test(s) ? s.trim() : '');

// Questions and refusals are whole sentences, longer than a label.
const safeText = (s) => (typeof s === 'string' ? s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim().slice(0, 2000) : '');

export const GPU_FILES_WARNING = 'Everything on this GPU server is deleted when it stops. Download what you want to keep first, or ask your agent to do it.';
export const RENTAL_ROOF_LABEL = 'ToolsEnabled GPU Rentals';
export const RENTAL_VENDORS = Object.freeze(['nebius', 'vast']);
export const MANAGED_PROVIDERS = Object.freeze(['nebius', 'vast', 'hpcc']);
export const VAST_SECURE_HOSTING_TYPE = 1;
export const RENTAL_OFFERS_TTL_MS = 120_000;
export const NEBIUS_OFFERS_TTL_MS = RENTAL_OFFERS_TTL_MS;

const REGION = /^[a-z]{2}-[a-z]+[0-9]+$/;
export const VAST_REGION = /^Vast \u00b7 [A-Za-z0-9?]{2,4}$/;
const VAST_COUNTRY_CODE = /^[A-Za-z0-9?]{2,4}$/;
const PLATFORM = /^[a-z0-9][a-z0-9-]{0,63}$/;
const HOST_PRESET = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MODEL_TAG = /^[A-Za-z0-9][A-Za-z0-9./_:-]{0,255}$/;
const PRESET_SLUG = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const QUANT_SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const UNIT = /^tegpu-rent-[0-9a-f]{16}$/;
const RENT_MINUTES = [5, 7 * 24 * 60];
const VALID_KV_TYPES = new Set(['auto', 'f16', 'fp16', 'f8_e4m3', 'q8_0', 'q8_0/q4_0', 'q4_0']);
const VALID_ENGRAM = new Set(['auto', 'cpu', 'gpu']);
const VALID_ENGINES = new Set(['auto', 'llama.cpp', 'ollama', 'vllm']);

// Keys that must NEVER be accepted anywhere on rental offer/quote/rent payloads.
const FORBIDDEN_INSECURE_KEYS = new Set([
  'community', 'insecure',
  'communityOnly', 'community_only',
  'insecureCloud', 'insecure_cloud',
  'allowCommunity', 'allow_community',
  'allowHomeHosts', 'allow_home_hosts',
  'allowInsecure', 'allow_insecure',
  'skipSecureCloud', 'skip_secure_cloud',
  'relaxSecureCloud', 'relax_secure_cloud',
  'nonSecureCloud', 'non_secure_cloud',
  'includeCommunity', 'include_community',
  'hostTypeOverride', 'host_type_override',
  'allowUnverified', 'allow_unverified',
  'communityCloud', 'community_cloud',
]);

function isStrictIntOne(v) {
  return typeof v === 'number' && Number.isInteger(v) && v === VAST_SECURE_HOSTING_TYPE;
}

export function hasForbiddenVastRelaxation(obj) {
  if (!obj || typeof obj !== 'object') return false;
  const stack = [obj];
  const seen = new Set();
  while (stack.length) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
    seen.add(cur);
    for (const [k, v] of Object.entries(cur)) {
      if (FORBIDDEN_INSECURE_KEYS.has(k) && v !== undefined && v !== false && v !== null && v !== '') return true;
      if ((k === 'datacenterOnly' || k === 'datacenter_only') && v !== undefined && v !== true) return true;
      if ((k === 'secureCloud' || k === 'secure_cloud') && v !== undefined && v !== true) return true;
      if ((k === 'hostingType' || k === 'hosting_type') && v !== undefined && !isStrictIntOne(v)) return true;
      if (v && typeof v === 'object') stack.push(v);
    }
  }
  return false;
}

/**
 * Unconditional Vast.ai Secure Cloud gate (D7 / G3).
 * Every Vast offer MUST be a vetted datacenter host with strict integer hosting_type === 1
 * AND explicit secure_cloud === true. No flag, env var, or missing-key fallback can relax this.
 */
export function isStrictVastSecureOffer(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
  if (hasForbiddenVastRelaxation(row)) return false;
  const isVastRow = row.provider === 'vast' || row.vendor === 'vast' || row.platform === 'vast';
  if (!isVastRow) return false;
  if (row.platform !== 'vast') return false;
  // Require strict integer hosting_type === 1 (rejects 0, 2, null, undefined, "1", true, false, NaN).
  const ht = Object.hasOwn(row, 'hosting_type') ? row.hosting_type : row.hostingType;
  if (!isStrictIntOne(ht)) return false;
  if (Object.hasOwn(row, 'hostingType') && !isStrictIntOne(row.hostingType)) return false;
  if (Object.hasOwn(row, 'hosting_type') && !isStrictIntOne(row.hosting_type)) return false;
  // Require explicit boolean secure_cloud === true (rejects omitted, false, 1, "true", null).
  const sc = Object.hasOwn(row, 'secure_cloud') ? row.secure_cloud : row.secureCloud;
  if (sc !== true) return false;
  if (Object.hasOwn(row, 'datacenter') && row.datacenter !== true) return false;
  if (Object.hasOwn(row, 'verified') && row.verified !== true) return false;
  const tier = row.tier === undefined ? 'on_demand' : row.tier;
  if (tier !== 'on_demand') return false;
  const reg = safeLabel(row.region);
  if (!VAST_REGION.test(reg)) return false;
  return true;
}

export function managedRunner(env = process.env) {
  const explicit = env?.TEHARNESS_MANAGED_RUNNER || env?.TE_INSTANCE_MANAGER_BIN || env?.TEGPU_BIN;
  if (explicit && String(explicit).trim()) return String(explicit).trim();
  if (env?.TEHARNESS_USE_EXTERNAL_IM !== '1') {
    const bundled = path.join(PKG_ROOT, 'bin', 'instance-manager.mjs');
    if (existsSync(bundled)) return bundled;
  }
  const local = path.join(os.homedir(), '.local', 'bin', 'te-instance-manager');
  return existsSync(local) ? local : 'te-instance-manager';
}

export function managedRunnerCommand(args = [], env = process.env) {
  const runner = managedRunner(env);
  if (/\.(?:mjs|cjs|js)$/i.test(runner)) {
    return { command: process.execPath, args: [runner, ...args] };
  }
  return { command: runner, args: [...args] };
}

function runManaged(args, opts = {}, env = process.env) {
  const inv = managedRunnerCommand(args, env);
  return run(inv.command, inv.args, opts);
}

// Older managers name no provider. Their rentals run on Vast.ai, which the GPU name says, or on Nebius.
const rentalVendor = (provider, gpu) => {
  const p = safeLabel(provider).toLowerCase();
  if (p === 'hpcc' || p === 'slurm') return 'hpcc';
  return p || (/\(Vast\)$/i.test(String(gpu || '')) ? 'vast' : 'nebius');
};

export function managedProvider(binding) {
  if (!VALID_ID.test(binding?.managedId || '') || binding.target !== 'managed') return null;
  const label = rentalPlace(binding, 'ToolsEnabled GPU');
  return {
    id: 'tools-enabled-managed',
    label,
    enabled: true,
    kind: 'api-key',
    preset: 'local',
    protocol: 'openai',
    baseUrl: binding.endpointUrl,
    model: binding.model,
    apiKey: '',
  };
}

/**
 * GPU candidates for the TE Orch local pool from ready managed rentals
 * (HPCC, Vast, Nebius). A rental is usable before any lead attaches to it;
 * only ready rentals with a live endpoint qualify.
 */
export function managedRentalGpuCandidates(records = []) {
  const out = [];
  for (const rec of Array.isArray(records) ? records : []) {
    if (!rec?.ready || !rec.endpointUrl || !rec.id) continue;
    const cp = managedProvider({ managedId: rec.id, target: 'managed', endpointUrl: rec.endpointUrl, model: rec.model });
    if (!cp) continue;
    out.push({
      customProvider: cp,
      baseUrl: rec.endpointUrl,
      model: rec.model || '',
      label: rec.vendorLabel || cp.label || '',
      fallbackSlots: rec.instanceSlots || 1,
    });
  }
  return out;
}

function finitePos(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
}

function finiteNonNeg(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

function finitePct(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100 ? v : null;
}

function posInt(v) {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null;
}

function nonNegInt(v) {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null;
}

function parseTokenInt(raw) {
  if (typeof raw === 'number') return Number.isInteger(raw) && raw > 0 && raw <= 0x7fffffff ? raw : null;
  const value = String(raw ?? '').trim();
  const match = value.length <= 32 && /^(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?([km]?)$/i.exec(value);
  if (!match || (match[2] && !match[3])) return null;
  const fraction = match[2] || '';
  const scale = ({ k: 1024n, m: 1048576n })[match[3].toLowerCase()] || 1n;
  const numerator = BigInt(match[1].replaceAll(',', '') + fraction) * scale;
  const divisor = 10n ** BigInt(fraction.length);
  if (numerator % divisor !== 0n) return null;
  const n = Number(numerator / divisor);
  return n > 0 && n <= 0x7fffffff ? n : null;
}

function parseCountInt(raw, min = 1, max = 0x7fffffff) {
  if (typeof raw === 'number') return Number.isInteger(raw) && raw >= min && raw <= max ? raw : null;
  const s = String(raw ?? '').trim();
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : null;
}

export function parsePresetRamGb(preset) {
  const m = /-(\d+)gb$/i.exec(String(preset || '').trim());
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export function inferRentalCardId(label, vramGb = null, platform = '', vendor = '') {
  const hintLabel = [label, platform && platform !== 'vast' ? platform : ''].filter(Boolean).join(' ');
  const resolved = resolveCanonicalCard(null, {
    gpuLabel: hintLabel,
    vramGb: Number(vramGb) > 0 ? Number(vramGb) : null,
    vendor: vendor || (platform === 'vast' ? 'vast' : 'nebius'),
  });
  return resolved?.id || (Number(vramGb) > 0 ? `gpu-${Math.round(Number(vramGb))}g` : 'gpu-generic');
}

function normalizedRecord(row) {
  if (!VALID_ID.test(row?.id || '')) return null;
  let endpointUrl = null;
  // The manager returns a dedicated, already-authenticated loopback forwarding
  // port. Never use a URL, key, or network destination from the client request.
  if (typeof row.endpoint_url === 'string' && /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):[1-9]\d{0,4}\/v1\/?$/.test(row.endpoint_url)) {
    try { endpointUrl = new URL(row.endpoint_url).href.replace(/\/$/, ''); } catch {}
  }
  const gpu = safeLabel(row.gpu_id) || 'GPU';
  const vendor = rentalVendor(row.provider || row.vendor, gpu);
  // Defense-in-depth: never expose a Vast rental whose host_type/secure_cloud contradicts Secure Cloud.
  if (vendor === 'vast') {
    if (Object.hasOwn(row, 'hosting_type') && !isStrictIntOne(row.hosting_type)) return null;
    if (Object.hasOwn(row, 'secure_cloud') && row.secure_cloud !== true) return null;
  }
  const remaining = nonNegInt(row.remaining_seconds);
  const settings = {};
  if (posInt(row.context)) settings.ctx = row.context;
  if (posInt(row.slots)) settings.slots = row.slots;
  if (posInt(row.instance_slots)) settings.instanceSlots = row.instance_slots;
  if (posInt(row.output_limit)) settings.outputLimit = row.output_limit;
  if (nonNegInt(row.idle_timeout) != null) settings.idleTimeout = row.idle_timeout;
  if (nonNegInt(row.timeout) != null) settings.timeout = row.timeout;
  if (posInt(row.kv_pool)) settings.kvPool = row.kv_pool;
  if (typeof row.kv_type === 'string' && VALID_KV_TYPES.has(row.kv_type)) settings.kvType = row.kv_type;
  if (typeof row.engram === 'string' && VALID_ENGRAM.has(row.engram)) settings.engram = row.engram;
  if (nonNegInt(row.subagents) != null) settings.subagents = row.subagents;
  if (nonNegInt(row.depth) != null) settings.depth = row.depth === 0 ? 'auto' : String(row.depth);
  if (nonNegInt(row.spawn_depth) != null) settings.spawnDepth = row.spawn_depth;
  if (posInt(row.parent_comp)) settings.parentComp = row.parent_comp;
  if (posInt(row.child_comp)) settings.childComp = row.child_comp;
  if (typeof row.engine === 'string' && VALID_ENGINES.has(row.engine)) settings.engine = row.engine;

  const vramGb = posInt(row.vram_gb ?? row.vram);
  return {
    id: row.id,
    status: safeLabel(row.status) || 'unknown',
    gpu,
    vendor,
    provider: vendor,
    vendorLabel: vendorDisplayLabel(vendor),
    secureCloud: vendor === 'vast' ? true : null,
    region: safeLabel(row.region) || null,
    tier: row.tier === 'preemptible' ? 'preemptible' : (row.tier === 'on_demand' ? 'on_demand' : null),
    vramGb,
    cardId: safeLabel(row.card_id || row.cardId) || inferRentalCardId(gpu, vramGb, '', vendor),
    model: safeLabel(row.model),
    presetId: safeLabel(row.preset_id || row.presetId) || null,
    customModified: row.custom_modified === true || row.customModified === true,
    engine: settings.engine || null,
    settings,
    endpointUrl,
    // Older managers only expose full tool-capable rentals.
    tools: row.tools === undefined || row.tools === true,
    ready: row.status === 'running' && Boolean(endpointUrl),
    // TESolo windows holding this rental (older managers report none).
    soloWindows: nonNegInt(row.solo_windows) ?? 0,
    stoppable: row.stoppable === true,
    // It turns off within this many seconds once its last lead or window has left. Only null says that it goes on without
    // one. Older managers do not say anything: there every rental ends then, and they look every five seconds.
    older: row.turns_off_after === undefined,
    turnsOffAfter: row.turns_off_after === null ? null : nonNegInt(row.turns_off_after) ?? 5,
    remainingSeconds: remaining,
    rateUsdHr: finitePos(row.rate),
    instanceSlots: settings.instanceSlots || null,
    ctx: settings.ctx || null,
    outputLimit: settings.outputLimit || null,
    idleTimeout: settings.idleTimeout ?? null,
  };
}

async function managerRead(args, { timeout = 20000 } = {}) {
  let data;
  try {
    const { stdout } = await runManaged(['managed', ...args, '--json'], {
      timeout, windowsHide: true, maxBuffer: 2 * 1024 * 1024,
    });
    data = JSON.parse(stdout);
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error('Install Agent Launcher on the TEHarness hub to connect ToolsEnabled GPU Rentals.');
    let answer = '';
    try { answer = safeText(JSON.parse(err.stdout).error); } catch {}
    throw Object.assign(new Error('Could not reach Agent Launcher. Refresh to reconnect.'), { answer });
  }
  if (data?.ok !== true) throw new Error(safeLabel(data?.error) || 'Agent Launcher could not confirm the rental status.');
  return data;
}

export async function getManagerSnapshot() {
  try {
    const { stdout } = await runManaged(['snapshot', '--json'], {
      timeout: 20000, windowsHide: true, maxBuffer: 2 * 1024 * 1024,
    });
    const data = JSON.parse(stdout);
    if (data && typeof data === 'object' && data.ok !== false) return data;
  } catch {}
  return null;
}

export function managedLeads(leads, id) {
  return leads.filter((l) => !l.twinOf && !l.archived && !l.modelInstance?.detached && l.modelInstance?.managedId === id);
}

function normalizeEndpointKey(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    const p = u.pathname.replace(/\/+$/, '').replace(/\/v1$/i, '');
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${p}`;
  } catch {
    return raw.replace(/\/+$/, '').replace(/\/v1$/i, '').toLowerCase();
  }
}

/**
 * When a managed GPU (e.g. an HPCC SLURM job) restarts with a new managedId on the exact same
 * live endpointUrl, rebind active leads holding the stale dead managedId onto the live instance
 * instead of spawning a ghost disconnected slot.
 */
export function reconcileStaleManagedLeads(leads = [], liveRecords = []) {
  if (!Array.isArray(leads) || !Array.isArray(liveRecords) || !liveRecords.length) return [];
  const liveIds = new Set(liveRecords.map((r) => r?.id).filter(Boolean));
  const byVendorEndpoint = new Map();
  for (const rec of liveRecords) {
    if (!rec?.ready || !rec?.endpointUrl) continue;
    const ep = normalizeEndpointKey(rec.endpointUrl);
    if (!ep) continue;
    const vendor = rentalVendor(rec.vendor || rec.provider, rec.gpu);
    const key = `${vendor}|${ep}`;
    const list = byVendorEndpoint.get(key) || [];
    list.push(rec);
    byVendorEndpoint.set(key, list);
  }
  const reconciled = [];
  for (const l of leads) {
    const mi = l?.modelInstance;
    if (!mi || mi.detached || l.archived || l.twinOf) continue;
    const oldId = mi.managedId || '';
    if (!VALID_ID.test(oldId) || liveIds.has(oldId)) continue;
    const ep = normalizeEndpointKey(mi.endpointUrl || l.te?.gpu?.endpointUrl);
    if (!ep) continue;
    const vendor = rentalVendor(mi.vendor || mi.provider, mi.gpu);
    const matches = byVendorEndpoint.get(`${vendor}|${ep}`) || [];
    if (matches.length !== 1) continue;
    const target = matches[0];
    mi.managedId = target.id;
    mi.endpointUrl = target.endpointUrl;
    if (target.gpu) mi.gpu = target.gpu;
    if (target.model) mi.model = target.model;
    mi.updatedAt = new Date().toISOString();
    if (l.te?.gpu && typeof l.te.gpu === 'object') {
      l.te.gpu.endpointUrl = target.endpointUrl;
    }
    if (typeof l.statusLine === 'string' && /waiting for a local gpu/i.test(l.statusLine)) {
      l.statusLine = '';
    }
    reconciled.push({ leadId: l.id, fromManagedId: oldId, toManagedId: target.id, endpointUrl: target.endpointUrl });
  }
  return reconciled;
}

export async function listManagedInstances(leads, { includeEndpointUrl = false, onReconciled = null } = {}) {
  const data = await managerRead(['list']);
  if (!Array.isArray(data.instances)) throw new Error('Agent Launcher returned no rental list.');
  // GPUs that are still starting have no address yet, but they can be turned off.
  const records = [...data.instances, ...(Array.isArray(data.starting) ? data.starting : [])].map(normalizedRecord).filter(Boolean);
  const reconciled = reconcileStaleManagedLeads(leads, records);
  if (reconciled.length > 0 && typeof onReconciled === 'function') {
    try { onReconciled(reconciled); } catch {}
  }
  const ids = new Set(records.map((row) => row.id));
  // Keep the original chats reachable even after a rental is released.
  for (const l of leads) {
    const mi = l.modelInstance || {};
    const { managedId, model, gpu, detached } = mi;
    if (!detached && !l.archived && !l.twinOf && VALID_ID.test(managedId || '') && !ids.has(managedId)) {
      const vendor = rentalVendor(mi.vendor || mi.provider, gpu);
      records.push({
        id: managedId, model, gpu, vendor, provider: vendor, vendorLabel: vendorDisplayLabel(vendor),
        secureCloud: vendor === 'vast' ? true : null, region: mi.region || null, tier: mi.tier || null,
        vramGb: mi.vramGb || null, cardId: inferRentalCardId(gpu, mi.vramGb), presetId: mi.presetId || null,
        customModified: Boolean(mi.customModified), engine: mi.engine || null, settings: {},
        tools: mi.tools !== false, status: 'disconnected', ready: false,
        soloWindows: 0, stoppable: false, remainingSeconds: null, rateUsdHr: null,
        instanceSlots: mi.instanceSlots || 1, ctx: mi.ctx || null, outputLimit: mi.outputLimit || null, idleTimeout: null,
      });
      ids.add(managedId);
    }
  }
  return records.map((rec) => {
    const attached = managedLeads(leads, rec.id);
    const boundLeads = attached.map(({ id, name, status, modelInstance, teOrchPool }) => ({
      id, name, status,
      tools: rec.tools && modelInstance?.tools !== false,
      toolsMode: rec.tools ? instanceToolMode(modelInstance) : 'off',
      ...(teOrchPool ? { teOrchPool } : {}),
    }));
    const teOrch = attached.some((l) => l.te?.kind === 'orch' && Boolean(l.te.gpu));
    const nSlots = Number(rec.settings?.slots || rec.instanceSlots || 1);
    const rawInstSlots = attached[0]?.modelInstance?.instanceSlots || rec.instanceSlots || 1;
    const instanceSlots = teOrch ? 1 : rawInstSlots;
    const holderCount = attached.length + rec.soloWindows;
    const freeInstanceSlots = rec.ready ? Math.max(0, instanceSlots - holderCount) : 0;
    // boundCount stays TEHarness leads only: Agent Launcher compares it with boundLeads.
    return {
      id: rec.id,
      model: rec.model,
      gpu: rec.gpu,
      vendor: rec.vendor,
      provider: rec.provider,
      vendorLabel: rec.vendorLabel,
      secureCloud: rec.secureCloud,
      region: rec.region,
      tier: rec.tier,
      vramGb: rec.vramGb,
      cardId: rec.cardId,
      presetId: rec.presetId,
      customModified: rec.customModified,
      engine: rec.engine,
      settings: rec.settings,
      ctx: rec.ctx,
      outputLimit: rec.outputLimit,
      idleTimeout: rec.idleTimeout,
      ...(includeEndpointUrl && rec.endpointUrl ? { endpointUrl: rec.endpointUrl } : {}),
      status: rec.status,
      ready: rec.ready,
      tools: rec.tools,
      boundLeads,
      boundCount: attached.length,
      soloWindows: rec.soloWindows,
      holderCount,
      stoppable: rec.stoppable,
      turnsOffAfter: rec.turnsOffAfter,
      remainingSeconds: rec.remainingSeconds,
      rateUsdHr: rec.rateUsdHr,
      nSlots,
      instanceSlots,
      windowCap: instanceSlots,
      freeInstanceSlots,
      teOrch,
      full: Boolean(teOrch && holderCount >= 1),
      busySlots: 0,
      waitingCount: 0,
      cachedSessionCount: null,
      ...formatGpuJobStatus({
        boundLeads,
        teOrchPool: attached[0]?.teOrchPool || null,
        busySlots: 0,
        nSlots,
        active: rec.status !== 'disconnected',
        healthy: rec.ready,
        rawStatus: rec.ready ? 'running' : rec.status,
      }),
    };
  });
}

const HPCC_PROBE_TTL_MS = 45_000;
const HPCC_PROBE_MAX_STALE_MS = 180_000;
let hpccProbeCache = { at: 0, jobs: [], inflight: null };

export function parseHpccExternalGpuJobs(raw, activeManagedIds = new Set()) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.user_jobs)) return [];
  // Our own servers are never outside jobs. A registered server carries its SLURM number in its id; one started by
  // Agent Launcher has a random id, and its job is named tegpu-hpcc-<first 8 characters of that id>.
  const managedJobIds = new Set();
  const managedJobNames = new Set();
  for (const id of activeManagedIds) {
    const m = /^tegpu-0*([1-9][0-9]*)$/i.exec(String(id || ''));
    if (m) managedJobIds.add(m[1]);
    const h = /^tegpu-([0-9a-f]{8})[0-9a-f]+$/i.exec(String(id || ''));
    if (h) managedJobNames.add(`tegpu-hpcc-${h[1].toLowerCase()}`);
  }
  const out = [];
  for (const j of raw.user_jobs) {
    if (!j || typeof j !== 'object') continue;
    const gres = String(j.gres || '');
    if (!/gpu/i.test(gres)) continue;
    const jid = String(j.job_id || '').trim();
    if (!jid || managedJobIds.has(jid) || managedJobNames.has(String(j.name || '').trim().toLowerCase())) continue;
    const state = String(j.state || '').toUpperCase();
    if (!['RUNNING', 'PENDING', 'CONFIGURING', 'COMPLETING'].includes(state)) continue;
    const niceNum = Number(j.nice);
    out.push({
      job_id: jid,
      name: safeLabel(j.name) || `SLURM ${jid}`,
      state,
      elapsed: safeLabel(j.elapsed) || '',
      time_limit: safeLabel(j.time_limit) || '',
      node_or_reason: safeLabel(j.node_or_reason || j.reason) || '',
      partition: safeLabel(j.partition) || '',
      gres,
      nice: Number.isFinite(niceNum) ? niceNum : null,
      work_dir: typeof j.work_dir === 'string' ? j.work_dir.trim().slice(0, 260) : '',
      command: typeof j.command === 'string' ? j.command.trim().slice(0, 260) : '',
    });
  }
  const stateRank = { RUNNING: 0, COMPLETING: 1, CONFIGURING: 2, PENDING: 3 };
  out.sort((a, b) => (stateRank[a.state] ?? 9) - (stateRank[b.state] ?? 9));
  return out;
}

export function invalidateHpccProbeCache() {
  hpccProbeCache.at = 0;
}

const SLURM_ATTR_TTL_MS = 60_000;
const slurmLeadAttrCache = new Map();
const GENERIC_JOB_BASENAMES = new Set(['job', 'run', 'train', 'eval', 'main', 'start', 'submit', 'slurm', 'batch', 'script', 'sbatch', 'work', 'logs']);

function readFileTailText(filePath, maxBytes = 220_000) {
  let fd = null;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size <= 0) return '';
    const size = Math.min(st.size, maxBytes);
    const buf = Buffer.allocUnsafe(size);
    fd = openSync(filePath, 'r');
    const n = readSync(fd, buf, 0, size, Math.max(0, st.size - size));
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== null) { try { closeSync(fd); } catch {} }
  }
}

function escapeRegExpStr(s) {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractDistinctTokens(str) {
  return [...new Set(
    String(str || '').toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 4 && !GENERIC_JOB_BASENAMES.has(t))
  )];
}

function pathTailName(p) {
  const clean = String(p || '').replace(/[\\/]+$/, '');
  const idx = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function hasNonTableMention(corpus, needle) {
  if (!needle || !corpus.includes(needle)) return false;
  const lines = corpus.split(/\r?\n/);
  for (const line of lines) {
    if (!line.includes(needle)) continue;
    // Ignore pure squeue table rows (which show every user job to any lead running `squeue`).
    if (/\b(?:RUNNING|PENDING|COMPLETING|CONFIGURING)\b.*(?:gpu\d+|AssocGrp|Dependency|gres\/gpu)/i.test(line)) continue;
    return true;
  }
  return false;
}

export function attributeExternalSlurmJobToLead(ext, leads = [], { stateDir = null, readHistoryTail = null, now = Date.now() } = {}) {
  if (!ext || typeof ext !== 'object' || !Array.isArray(leads) || !leads.length) return null;
  const jid = String(ext.job_id || '').trim();
  const jname = String(ext.name || '').trim();
  const workDirBase = pathTailName(ext.work_dir || '');
  const cmdBase = pathTailName(ext.command || '');
  const cmdStem = cmdBase.replace(/\.(?:sbatch|slurm|sh|py)$/i, '');
  const activeLeads = leads.filter((l) => l && l.id && !l.archived && !l.twinOf);
  if (!activeLeads.length) return null;

  const cacheKey = `${jid}|${jname}|${workDirBase}|${cmdBase}|${activeLeads.map((l) => l.id).join(',')}`;
  const cached = slurmLeadAttrCache.get(cacheKey);
  if (cached && (now - cached.at) < SLURM_ATTR_TTL_MS) {
    if (!cached.leadId) return null;
    const live = activeLeads.find((l) => l.id === cached.leadId);
    return live ? { id: live.id, name: safeLabel(live.name) || live.id, status: safeLabel(live.status) || '', workspaceId: live.workspaceId || null } : null;
  }

  const submittedRe = jid ? new RegExp(`Submitted\\s+batch\\s+job\\s+${escapeRegExpStr(jid)}\\b`, 'i') : null;
  const sbatchDirRe = (workDirBase.length >= 4 && !GENERIC_JOB_BASENAMES.has(workDirBase.toLowerCase()))
    ? new RegExp(`sbatch[^\\n]{0,180}${escapeRegExpStr(workDirBase)}`, 'i') : null;
  const sbatchCmdRe = (cmdBase.length >= 5 && !GENERIC_JOB_BASENAMES.has(cmdStem.toLowerCase()))
    ? new RegExp(`sbatch[^\\n]{0,180}${escapeRegExpStr(cmdBase)}`, 'i') : null;
  const sbatchNameRe = (jname.length >= 4 && !GENERIC_JOB_BASENAMES.has(jname.toLowerCase()))
    ? new RegExp(`sbatch[^\\n]{0,180}${escapeRegExpStr(jname)}`, 'i') : null;
  const jobTokens = extractDistinctTokens(`${jname} ${workDirBase} ${cmdStem}`);

  let best = null;
  let secondScore = 0;
  for (const lead of activeLeads) {
    let score = 0;
    const recentMsgs = Array.isArray(lead.messages) ? lead.messages.slice(-25) : [];
    let corpus = recentMsgs.map((m) => `${m?.text || ''} ${m?.content || ''}`).join('\n');
    if (Array.isArray(lead.workers) && lead.workers.length) {
      corpus += '\n' + lead.workers.slice(-8).map((w) => `${w?.summary || ''} ${w?.prompt || ''}`).join('\n');
    }
    if (typeof readHistoryTail === 'function') {
      corpus += '\n' + String(readHistoryTail(lead.id) || '');
    } else if (stateDir) {
      const hp = path.join(stateDir, 'lead-history', `${lead.id}.json`);
      if (existsSync(hp)) corpus += '\n' + readFileTailText(hp, 220_000);
    }

    if (submittedRe && submittedRe.test(corpus)) score += 120;
    if ((sbatchDirRe && sbatchDirRe.test(corpus)) || (sbatchCmdRe && sbatchCmdRe.test(corpus)) || (sbatchNameRe && sbatchNameRe.test(corpus))) score += 75;
    if (workDirBase.length >= 4 && !GENERIC_JOB_BASENAMES.has(workDirBase.toLowerCase()) && corpus.includes(workDirBase)) score += 55;
    if (cmdBase.length >= 5 && !GENERIC_JOB_BASENAMES.has(cmdStem.toLowerCase()) && corpus.includes(cmdBase)) score += 45;
    if (jid && hasNonTableMention(corpus, jid)) score += 25;
    if (jname.length >= 4 && !GENERIC_JOB_BASENAMES.has(jname.toLowerCase()) && hasNonTableMention(corpus, jname)) score += 15;

    const leadMetaTokens = extractDistinctTokens(`${lead.name || ''} ${pathTailName(lead.workspace || '')}`);
    let tokenMatches = 0;
    for (const jt of jobTokens) {
      if (leadMetaTokens.some((lt) => lt === jt || (lt.length >= 4 && jt.length >= 4 && (lt.includes(jt) || jt.includes(lt))))) {
        tokenMatches += 1;
      }
    }
    if (tokenMatches > 0) score += Math.min(30, tokenMatches * 15);

    if (score > (best?.score || 0)) {
      secondScore = best?.score || 0;
      best = { lead, score };
    } else if (score > secondScore) {
      secondScore = score;
    }
  }

  const winner = (best && best.score >= 20 && best.score > secondScore) ? best.lead : null;
  slurmLeadAttrCache.set(cacheKey, { at: now, leadId: winner?.id || null });
  if (slurmLeadAttrCache.size > 128) {
    for (const [k, v] of slurmLeadAttrCache) {
      if ((now - v.at) >= SLURM_ATTR_TTL_MS) slurmLeadAttrCache.delete(k);
    }
  }
  return winner ? { id: winner.id, name: safeLabel(winner.name) || winner.id, status: safeLabel(winner.status) || '', workspaceId: winner.workspaceId || null } : null;
}

export function getHpccExternalJobsCached({ env = process.env, force = false } = {}) {
  const cfg = readHpccConfig({ env });
  if (!cfg?.configured) return [];
  const now = Date.now();
  if ((force || now - hpccProbeCache.at > HPCC_PROBE_TTL_MS) && !hpccProbeCache.inflight) {
    hpccProbeCache.inflight = runManaged(['hpcc', 'status', '--json'], { timeout: 14_000, maxBuffer: 1024 * 1024, env }, env)
      .then(({ stdout }) => {
        try {
          const parsed = JSON.parse(String(stdout || '').trim());
          if (parsed && parsed.probe_ok === true && Array.isArray(parsed.user_jobs)) {
            hpccProbeCache.jobs = parsed.user_jobs;
            hpccProbeCache.at = Date.now();
          }
        } catch {}
      })
      .catch(() => {})
      .finally(() => { hpccProbeCache.inflight = null; });
  }
  if (hpccProbeCache.at && now - hpccProbeCache.at <= HPCC_PROBE_MAX_STALE_MS) {
    return hpccProbeCache.jobs;
  }
  return [];
}

export function applyReadingToManaged(rec, reading) {
  if (!rec || !reading?.answers) return rec;
  const busySlots = Number(reading.busy) || 0;
  const waitingCount = Number(reading.waiting) || 0;
  const cachedSessionCount = reading.cached ?? null;
  const aggregateTokPerSec = reading.aggregateTokPerSec ?? null;
  const promptTokPerSec = reading.promptTokPerSec ?? null;
  const tokensGeneratedTotal = reading.tokensGeneratedTotal ?? null;
  const nSlots = Math.max(Number(rec.nSlots || 0), Number(reading.slots || 0)) || 1;
  const js = formatGpuJobStatus({
    boundLeads: rec.boundLeads,
    teOrchPool: rec.boundLeads?.[0]?.teOrchPool || null,
    busySlots,
    nSlots,
    waitingCount,
    active: rec.status !== 'disconnected',
    healthy: rec.ready,
    rawStatus: rec.ready ? 'running' : rec.status,
    aggregateTokPerSec,
    promptTokPerSec,
  });
  return { ...rec, nSlots, busySlots, waitingCount, cachedSessionCount, aggregateTokPerSec, promptTokPerSec, tokensGeneratedTotal, jobStatus: js.jobStatus, jobState: js.jobState };
}


export function readHpccConfig({ env = process.env } = {}) {
  const custom = typeof env.TEGPU_HPCC_CONFIG === 'string' ? env.TEGPU_HPCC_CONFIG.trim() : '';
  const cfgPath = custom ? custom.replace(/^~(?=\/|$)/, os.homedir()) : path.join(os.homedir(), '.config', 'tegpu', 'hpcc.json');
  try {
    const st = statSync(cfgPath);
    if (!st.isFile() || (process.platform !== 'win32' && (st.mode & 0o077) !== 0)) return null;
    const raw = JSON.parse(readFileSync(cfgPath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const maxGpus = Math.max(0, Math.min(8, Number(raw.max_gpus) || 0));
    if (!maxGpus) return null;
    const rawModels = raw.models && typeof raw.models === 'object' ? raw.models : {};
    const models = {};
    for (const [k, m] of Object.entries(rawModels)) {
      if (!m || typeof m !== 'object') continue;
      models[k] = {
        key: k,
        modelId: safeLabel(m.model_id) || k,
        presetModel: safeLabel(m.preset_model) || k,
        engine: safeLabel(m.engine) || 'llama.cpp',
        slots: Number(m.slots) || 16,
        ctx: Number(m.ctx) || 110000,
        kvPool: Number(m.kv_pool) || 1048576,
        basePort: Number(m.base_port) || 8080,
      };
    }
    const defaultModel = safeLabel(raw.default_model) || Object.keys(models)[0] || null;
    return {
      configured: true,
      maxGpus,
      gpuLabel: safeLabel(raw.gpu_label) || 'HPCC GPU',
      gpuType: safeLabel(raw.gpu_type) || 'gpu',
      vramGb: Number(raw.gpu_vram_gb) || 48,
      ramGb: Number(raw.mem_gb) || 140,
      defaultModel,
      defaultTier: safeLabel(raw.default_tier) || 'agent',
      defaultHours: Number(raw.default_hours) || 4,
      idleMinutes: Number(raw.idle_minutes) || 20,
      models,
    };
  } catch {
    return null;
  }
}

export function buildHpccSlots(activeRentals = [], pendingRentals = [], { env = process.env, slurmJobs = null, leads = [], stateDir = null, forceProbe = false, readHistoryTail = null } = {}) {
  // Step 1: Read HPCC configuration and classify active vs queued SLURM GPU jobs.
  const cfg = readHpccConfig({ env });
  // Only real live/starting/pending HPCC jobs occupy HPCC GPU slots; disconnected ghost records never steal a GPU slot.
  const liveHpcc = [
    ...(Array.isArray(activeRentals) ? activeRentals : []),
    ...(Array.isArray(pendingRentals) ? pendingRentals : []),
  ].filter((r) => r && (r.vendor === 'hpcc' || r.provider === 'hpcc') && r.status !== 'disconnected');
  const managedIds = new Set(liveHpcc.map((r) => r.id).filter(Boolean));
  const rawJobs = Array.isArray(slurmJobs) ? slurmJobs : getHpccExternalJobsCached({ env, force: forceProbe });
  const extJobs = parseHpccExternalGpuJobs({ user_jobs: rawJobs }, managedIds);
  const activeExtJobs = extJobs.filter((j) => j.state !== 'PENDING');
  const pendingExtJobs = extJobs.filter((j) => j.state === 'PENDING');
  const gpuCount = Math.max(cfg?.maxGpus || 0, liveHpcc.length + activeExtJobs.length);
  if (!gpuCount && !pendingExtJobs.length) return [];
  const defModelKey = cfg?.defaultModel || null;
  const defModelCfg = cfg?.models?.[defModelKey] || Object.values(cfg?.models || {})[0] || null;
  const modelList = Object.values(cfg?.models || {});
  const slots = [];
  const pushSlot = ({ slotNum, label, rec = null, ext = null, queued = false }) => {
    const teOrch = Boolean(rec?.teOrch);
    const boundCount = Number(rec?.holderCount ?? rec?.boundCount ?? 0);
    const nSlots = Number(rec?.nSlots ?? rec?.settings?.slots ?? defModelCfg?.slots ?? 48);
    const windowCap = teOrch ? 1 : Number(rec?.instanceSlots ?? 1);
    const freeAttachments = rec?.ready ? Math.max(0, windowCap - boundCount) : ((rec || ext) ? 0 : windowCap);
    const busySlots = Number(rec?.busySlots || 0);
    const waitingCount = Number(rec?.waitingCount || 0);
    const statusStr = rec
      ? (rec.ready ? 'running' : (rec.status || 'starting'))
      : (ext ? (ext.state === 'PENDING' ? 'pending' : 'in_use') : 'off');
    const js = formatGpuJobStatus({
      boundLeads: Array.isArray(rec?.boundLeads) ? rec.boundLeads : [],
      teOrchPool: rec?.boundLeads?.[0]?.teOrchPool || null,
      busySlots,
      nSlots,
      waitingCount,
      active: Boolean((rec && rec.status !== 'disconnected') || ext),
      healthy: Boolean(rec?.ready),
      externalJob: ext,
      rawStatus: statusStr,
      aggregateTokPerSec: rec?.aggregateTokPerSec ?? null,
      promptTokPerSec: rec?.promptTokPerSec ?? null,
    });
    slots.push({
      slot: slotNum,
      key: `hpcc:${slotNum}`,
      label,
      queued: Boolean(queued),
      gpu: rec?.gpu || cfg?.gpuLabel || 'HPCC GPU',
      vramGb: Number(rec?.vramGb ?? cfg?.vramGb ?? 48),
      ramGb: Number(cfg?.ramGb ?? 140),
      active: Boolean((rec && rec.status !== 'disconnected') || ext),
      ready: Boolean(rec?.ready),
      external: Boolean(ext),
      status: statusStr,
      managedId: rec?.id || null,
      slurmJobId: ext?.job_id || null,
      slurmName: ext?.name || null,
      slurmState: ext?.state || null,
      slurmElapsed: ext?.elapsed || null,
      slurmNode: ext?.node_or_reason || null,
      slurmNice: ext?.nice ?? null,
      slurmTimeLimit: ext?.time_limit || null,
      slurmWorkDir: ext?.work_dir || null,
      slurmCommand: ext?.command || null,
      launchedByLead: ext
        ? attributeExternalSlurmJobToLead(ext, leads, { stateDir, readHistoryTail })
        : (Array.isArray(rec?.boundLeads) && rec.boundLeads[0]
            ? { id: rec.boundLeads[0].id || null, name: safeLabel(rec.boundLeads[0].name || rec.boundLeads[0].label) || 'Lead', status: safeLabel(rec.boundLeads[0].status) || '' }
            : null),
      model: rec?.model || (ext ? ext.name : defModelKey),
      defaultModel: defModelKey,
      engine: rec?.engine || defModelCfg?.engine || 'llama.cpp',
      nSlots,
      busySlots,
      waitingCount,
      cachedSessionCount: rec?.cachedSessionCount ?? null,
      ctx: Number(rec?.ctx ?? defModelCfg?.ctx ?? 110000),
      instanceSlots: windowCap,
      windowCap,
      boundCount,
      holderCount: boundCount,
      freeInstanceSlots: freeAttachments,
      teOrch,
      full: Boolean((teOrch && boundCount >= 1) || ext),
      boundLeads: Array.isArray(rec?.boundLeads) ? rec.boundLeads : [],
      aggregateTokPerSec: rec?.aggregateTokPerSec ?? null,
      promptTokPerSec: rec?.promptTokPerSec ?? null,
      jobStatus: js.jobStatus,
      jobState: js.jobState,
      models: modelList,
      launchable: Boolean(cfg?.configured && !ext && !queued),
    });
  };
  let extIdx = 0;
  for (let i = 0; i < gpuCount; i += 1) {
    const slotNum = i + 1;
    const rec = liveHpcc[i] || null;
    const ext = !rec && extIdx < activeExtJobs.length ? activeExtJobs[extIdx++] : null;
    pushSlot({ slotNum, label: `HPCC ${slotNum}`, rec, ext, queued: false });
  }
  for (let qi = 0; qi < pendingExtJobs.length; qi += 1) {
    pushSlot({
      slotNum: gpuCount + qi + 1,
      label: `HPCC Q${qi + 1}`,
      rec: null,
      ext: pendingExtJobs[qi],
      queued: true,
    });
  }
  return slots;
}

export function systemdRunEnv(env = process.env) {
  const next = { ...(env || {}) };
  const dbus = String(next.DBUS_SESSION_BUS_ADDRESS || '').trim();
  const m = /^unix:path=([^,]+)/.exec(dbus);
  if (m && !existsSync(m[1])) {
    delete next.DBUS_SESSION_BUS_ADDRESS;
  }
  return next;
}

async function runHpccJson(args, { env = process.env, timeout = 60_000, maxBuffer = 2 * 1024 * 1024 } = {}) {
  const runEnv = systemdRunEnv(env);
  let stdout = '';
  let stderr = '';
  let errMsg = '';
  try {
    ({ stdout, stderr } = await runManaged(args, { timeout, maxBuffer, env: runEnv, windowsHide: true }, runEnv));
  } catch (err) {
    stdout = String(err?.stdout || '');
    stderr = String(err?.stderr || '');
    errMsg = String(err?.message || '');
  }
  const text = String(stdout || '').trim();
  let parsed = null;
  const idx = text.indexOf('{');
  if (idx >= 0) {
    try { parsed = JSON.parse(text.slice(idx)); } catch { /* non-JSON CLI output handled by caller */ }
  }
  return { parsed, stdout: text, stderr: String(stderr || '').trim(), errMsg };
}

export async function launchHpccInstance(body = {}, { env = process.env } = {}) {
  const cfg = readHpccConfig({ env });
  if (!cfg?.configured) throw new Error('HPCC is not configured (~/.config/tegpu/hpcc.json missing).');
  const modelKey = safeLabel(body.model || body.modelKey || body.modelFamily || cfg.defaultModel) || cfg.defaultModel;
  const resolvedModel = cfg.models[modelKey]
    ? modelKey
    : (Object.values(cfg.models).find((m) => m.modelId === modelKey || m.presetModel === modelKey)?.key || cfg.defaultModel);
  const tierRaw = safeLabel(body.tier || cfg.defaultTier || 'agent').toLowerCase();
  const tier = ['agent', 'priority2', 'priority1', 'bench', 'quant', 'p1', 'p2', 'p3'].includes(tierRaw) ? tierRaw : 'agent';
  const args = ['hpcc', 'start', '--model', resolvedModel, '--tier', tier, '--json'];
  const slotsNum = Number(body.slots || body.nSlots);
  if (Number.isInteger(slotsNum) && slotsNum >= 1 && slotsNum <= 256) args.push('--slots', String(slotsNum));
  const ctxNum = Number(body.ctx);
  if (Number.isInteger(ctxNum) && ctxNum >= 4096 && ctxNum <= 2097152) args.push('--ctx', String(ctxNum));
  const hoursNum = Number(body.hours);
  if (Number.isFinite(hoursNum) && hoursNum > 0 && hoursNum <= 24) args.push('--hours', String(hoursNum));
  const idleNum = Number(body.idleMinutes ?? body.idleTimeout);
  if (Number.isInteger(idleNum) && idleNum >= 0 && idleNum <= 1440) args.push('--idle-minutes', String(idleNum));
  const { parsed, stdout: text, stderr, errMsg } = await runHpccJson(args, { env, timeout: 60_000, maxBuffer: 2 * 1024 * 1024 });
  if (!parsed || typeof parsed !== 'object' || parsed.ok === false || !VALID_ID.test(parsed.id || '')) {
    throw new Error(safeText(parsed?.error || stderr || text || errMsg || 'HPCC launch failed.'));
  }
  return parsed;
}

export async function stopHpccInstance(id, { env = process.env } = {}) {
  if (!VALID_ID.test(id || '')) throw new Error('Select a valid HPCC instance id.');
  const { parsed, stdout: text, stderr, errMsg } = await runHpccJson(['hpcc', 'stop', id, '--json'], { env, timeout: 45_000, maxBuffer: 1024 * 1024 });
  if (!parsed || parsed.ok === false) {
    throw new Error(safeText(parsed?.error || stderr || text || errMsg || 'Could not stop HPCC instance.'));
  }
  invalidateHpccProbeCache();
  return parsed;
}

export async function evictHpccJob({ slurmJobId = null, id = null } = {}, { env = process.env } = {}) {
  if (id && VALID_ID.test(String(id))) {
    const stopped = await stopHpccInstance(String(id), { env });
    return { ...stopped, ok: true, evicted: true, managedId: String(id) };
  }
  const jid = String(slurmJobId || '').trim();
  if (!/^[1-9][0-9]{0,15}$/.test(jid)) {
    throw new Error('Select a valid SLURM job ID or HPCC instance ID to evict.');
  }
  const { parsed, stdout: text, stderr, errMsg } = await runHpccJson(['hpcc', 'evict', jid, '--json'], { env, timeout: 65_000, maxBuffer: 1024 * 1024 });
  if (!parsed || parsed.ok === false) {
    throw new Error(safeText(parsed?.error || stderr || text || errMsg || 'Could not evict SLURM job on HPCC.'));
  }
  invalidateHpccProbeCache();
  return { ...parsed, ok: true, evicted: true, slurmJobId: jid };
}

export async function resolveManagedInstance(id, expectedModel = '') {
  if (!VALID_ID.test(id || '')) throw new Error('Select a valid ToolsEnabled rental.');
  const row = normalizedRecord((await managerRead(['status', id])).instance);
  if (!row?.ready || row.id !== id) throw new Error('The selected rental is unavailable. Check its status in Agent Launcher.');
  let models;
  try {
    const res = await fetch(row.endpointUrl + '/models', { redirect: 'error', signal: AbortSignal.timeout(5000) });
    if (res.ok) models = (await res.json()).data?.map((m) => safeLabel(m.id)).filter(Boolean);
  } catch {}
  if (!models?.length) throw new Error('No model is ready on this rental. Refresh after loading the model.');
  if (!row.model && models.length === 1) row.model = models[0];
  if (!row.model || !models.includes(row.model) || (expectedModel && row.model !== expectedModel)) {
    throw new Error('The running model differs from the selected model. Reconnect the correct rental in Agent Launcher.');
  }
  return row;
}

export function rentalOffersFresh(snapshot, now = Date.now()) {
  const age = now - Date.parse(snapshot?.checkedAt);
  return snapshot?.source === 'live' && Number.isFinite(age) && age >= -2000 && age < RENTAL_OFFERS_TTL_MS;
}
export const nebiusOffersFresh = rentalOffersFresh;

export function normalizeRentalVendor(raw, { allowAll = true, allowHpcc = true } = {}) {
  const s = String(raw ?? (allowAll ? 'all' : '')).trim().toLowerCase();
  if (!s && allowAll) return 'all';
  if (s === 'all' || s === 'both') return allowAll ? 'all' : null;
  if (s === 'nebius') return 'nebius';
  if (s === 'vast' || s === 'vast.ai' || s === 'vastai') return 'vast';
  if (allowHpcc && (s === 'hpcc' || s === 'slurm')) return 'hpcc';
  return null;
}

export function normalizeRentalTier(raw, { allowAll = true } = {}) {
  const s = String(raw ?? (allowAll ? 'all' : '')).trim().toLowerCase();
  if (!s && allowAll) return 'all';
  if (s === 'all' || s === 'both') return allowAll ? 'all' : null;
  if (s === 'on_demand' || s === 'on-demand' || s === 'ondemand') return 'on_demand';
  if (s === 'preemptible' || s === 'spot') return 'preemptible';
  return null;
}

export function normalizeRentalRegion(raw, vendor = 'all') {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (REGION.test(s.toLowerCase())) return s.toLowerCase();
  if (VAST_REGION.test(s)) return s;
  const vastMatch = /^vast\s*[·.:-]\s*([A-Za-z0-9?]{2,4})$/i.exec(s);
  if (vastMatch) return `Vast \u00b7 ${vastMatch[1].toUpperCase()}`;
  if (vendor === 'vast' && VAST_COUNTRY_CODE.test(s)) return `Vast \u00b7 ${s.toUpperCase()}`;
  return null;
}

export async function listRentalOffers(opts = {}) {
  if (hasForbiddenVastRelaxation(opts)) {
    throw new Error('Vast.ai offers are strictly Secure Cloud datacenter hosts (hosting_type == 1) only.');
  }
  const vendor = normalizeRentalVendor(opts.vendor ?? opts.provider ?? 'all', { allowAll: true });
  if (!vendor) throw new Error('Choose vendor all, nebius, or vast.');
  const tierFilter = normalizeRentalTier(opts.tier ?? 'all', { allowAll: true });
  if (!tierFilter) throw new Error('Choose tier all, on_demand, or preemptible.');
  const cleanRegion = normalizeRentalRegion(opts.region || '', vendor);
  if (cleanRegion === null) {
    throw new Error('Choose a valid Nebius region (e.g. eu-north1) or Vast Secure Cloud region (e.g. Vast · US).');
  }

  let data;
  const isVastRegion = Boolean(cleanRegion && VAST_REGION.test(cleanRegion));
  const execOffers = async (args) => {
    const { stdout } = await runManaged(args, {
      timeout: 35000, windowsHide: true, maxBuffer: 2 * 1024 * 1024,
    });
    return JSON.parse(stdout);
  };
  try {
    const baseArgs = ['nebius', '--live'];
    if (vendor !== 'all') baseArgs.push('--vendor', vendor);
    if (cleanRegion && (!isVastRegion || vendor === 'vast')) baseArgs.push('--region', cleanRegion);
    baseArgs.push('--json');
    try {
      data = await execOffers(baseArgs);
    } catch (firstErr) {
      // Backward compatibility if an older te-instance-manager does not yet accept --vendor or Vast --region.
      const detail = String(firstErr?.stderr || firstErr?.message || '');
      if (firstErr.code !== 'ENOENT' && /unrecognized arguments|invalid choice/i.test(detail) && (vendor !== 'all' || isVastRegion)) {
        const fallbackArgs = ['nebius', '--live', ...(cleanRegion && !isVastRegion ? ['--region', cleanRegion] : []), '--json'];
        data = await execOffers(fallbackArgs);
      } else {
        throw firstErr;
      }
    }
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new Error('Install Agent Launcher on the TEHarness hub to view live ToolsEnabled GPU Rentals.');
    }
    throw new Error('Live ToolsEnabled GPU Rentals capacity and prices are currently unavailable.');
  }
  if (!data || data.ok === false) {
    throw new Error(safeLabel(data?.error) || 'Live ToolsEnabled GPU Rentals capacity and prices are currently unavailable.');
  }
  const verifiedNow = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now();
  const checkedMs = Date.parse(data.fetched_at ?? data.checked_at);
  const ttlMs = Number.isFinite(data.refresh_seconds) && data.refresh_seconds > 0
    ? Math.min(RENTAL_OFFERS_TTL_MS, data.refresh_seconds * 1000)
    : RENTAL_OFFERS_TTL_MS;
  const ageMs = verifiedNow - checkedMs;
  if (data.source !== 'live' || data.simulated || !Number.isFinite(checkedMs) || ageMs < -2000 || ageMs >= ttlMs) {
    throw new Error('Live GPU rental pricing expired or was not verified.');
  }

  const allOffers = [];
  let nebiusCount = 0;
  let vastCount = 0;
  let vastDroppedInsecure = 0;

  for (const g of Array.isArray(data.gpus) ? data.gpus : []) {
    const label = safeLabel(g?.name || g?.label || g?.platform);
    const vast = g?.provider === 'vast' || g?.vendor === 'vast' || g?.platform === 'vast';
    if (vast) {
      if (!isStrictVastSecureOffer(g)) {
        vastDroppedInsecure += 1;
        continue;
      }
    }
    const offer = vast && Number.isInteger(g?.offer) && g.offer > 0 && g.offer < 1e12 ? g.offer : null;
    const reg = vast ? safeLabel(g?.region) : safeLabel(g?.region).toLowerCase();
    const vramGb = g?.vram ?? g?.vram_gb;
    const available = g?.available;
    const totalUsdHr = g?.total_usd_hr;
    const computeUsd = g?.compute_usd_hr ?? g?.vm_usd_hr;
    const tier = g?.tier === 'preemptible' ? 'preemptible' : 'on_demand';
    if (vast && (g?.platform !== 'vast' || tier !== 'on_demand')) continue;
    if (!label || !(vast ? VAST_REGION : REGION).test(reg)
        || !Number.isInteger(vramGb) || vramGb <= 0
        || !Number.isInteger(available) || available <= 0
        || typeof totalUsdHr !== 'number' || !Number.isFinite(totalUsdHr) || totalUsdHr <= 0) {
      continue;
    }
    const onDemandUsdHr = tier === 'preemptible' ? finitePos(g?.on_demand_usd_hr) : totalUsdHr;
    if (tier === 'preemptible' && onDemandUsdHr != null && totalUsdHr >= onDemandUsdHr) continue;
    const savingsPct = tier === 'preemptible' && onDemandUsdHr != null && onDemandUsdHr > totalUsdHr
      ? Math.round((1 - totalUsdHr / onDemandUsdHr) * 100)
      : null;

    const preset = safeLabel(g?.preset);
    const ramGb = posInt(g?.ram_gb ?? g?.ramGb) ?? parsePresetRamGb(preset);
    const platform = safeLabel(g?.platform) || label;
    const cardId = safeLabel(g?.card_id || g?.cardId) || inferRentalCardId(label, vramGb, platform, vast ? 'vast' : 'nebius');
    const diskRates = g?.disk_rates && typeof g.disk_rates === 'object' && !Array.isArray(g.disk_rates)
      ? Object.fromEntries(Object.entries(g.disk_rates)
          .filter(([k, v]) => /^\d{1,5}$/.test(k) && typeof v === 'number' && Number.isFinite(v) && v > 0))
      : null;
    const rowVendor = vast ? 'vast' : 'nebius';
    if (vast) vastCount += 1;
    else nebiusCount += 1;

    allOffers.push({
      offerKey: vast
        ? `vast:${offer ?? `${label}:${reg}:${preset}`}`
        : `nebius:${platform}:${preset}:${reg}:${tier}`,
      label,
      provider: rowVendor,
      vendor: rowVendor,
      vendorLabel: vendorDisplayLabel(rowVendor),
      secureCloud: vast ? true : null,
      hostingType: vast ? VAST_SECURE_HOSTING_TYPE : null,
      rentable: !vast || offer != null,
      offer,
      cardId,
      platform,
      preset,
      region: reg,
      tier,
      vramGb,
      ramGb,
      available,
      vmUsdHr: finiteNonNeg(computeUsd),
      diskUsdHr: finiteNonNeg(g?.disk_usd_hr),
      diskGib: Number.isInteger(g?.disk_gib) && g.disk_gib > 0 ? g.disk_gib : 100,
      ...(diskRates && Object.keys(diskRates).length ? { diskRates } : {}),
      inetDownUsdGb: finiteNonNeg(g?.inet_down_usd_gb),
      totalUsdHr,
      onDemandUsdHr,
      savingsPct,
      avg30dUsdHr: tier === 'preemptible' ? finitePos(g?.avg_30d_usd_hr) : null,
      p9530dUsdHr: tier === 'preemptible' ? finitePos(g?.p95_30d_usd_hr) : null,
      evict30dPct: tier === 'preemptible' ? finitePct(g?.evict_30d_pct) : 0,
      flatSpot: tier === 'preemptible' ? Boolean(g?.flat_spot) : false,
    });
  }

  const offers = allOffers.filter((o) => {
    if (vendor !== 'all' && o.vendor !== vendor) return false;
    if (tierFilter !== 'all' && o.tier !== tierFilter) return false;
    if (cleanRegion && o.region !== cleanRegion) return false;
    return true;
  });

  const rawVs = data.vendor_status && typeof data.vendor_status === 'object' ? data.vendor_status : {};
  const vendorStatus = {
    nebius: {
      ok: rawVs.nebius?.ok !== undefined ? Boolean(rawVs.nebius.ok) : nebiusCount > 0,
      count: nebiusCount,
      ...(safeLabel(rawVs.nebius?.reason || rawVs.nebius?.error) ? { reason: safeLabel(rawVs.nebius.reason || rawVs.nebius.error) } : {}),
    },
    vast: {
      ok: rawVs.vast?.ok !== undefined ? Boolean(rawVs.vast.ok) : vastCount > 0,
      count: vastCount,
      secureCloudOnly: true,
      ...(vastDroppedInsecure > 0 ? { droppedNonSecure: vastDroppedInsecure } : {}),
      ...(safeLabel(rawVs.vast?.reason || rawVs.vast?.error) ? { reason: safeLabel(rawVs.vast.reason || rawVs.vast.error) } : {}),
    },
  };

  return {
    ok: true,
    roofLabel: RENTAL_ROOF_LABEL,
    vendors: [...RENTAL_VENDORS],
    source: 'live',
    checkedAt: new Date(checkedMs).toISOString(),
    partial: Boolean(data.partial),
    refreshSeconds: Number.isInteger(data.refresh_seconds) && data.refresh_seconds > 0 ? data.refresh_seconds : 30,
    displayRefreshSeconds: Number.isInteger(data.display_refresh_seconds) && data.display_refresh_seconds > 0 ? data.display_refresh_seconds : 120,
    vendorStatus,
    offers,
  };
}
export const listNebiusOffers = listRentalOffers;

// ---------------------------------------------------------------------------
// Renting from TEHarness. Agent Launcher owns every rental: TEHarness only
// asks for a live quote, then starts one explicitly confirmed headless rental
// in its own background service, so restarting this hub never releases a GPU.
// The rental adds a lead here (its lease) and releases when the last TEHarness
// lead or TESolo window detaches, at its auto-stop timer, or on Stop.

export function extractRentalSettings(body) {
  const s = body?.settings && typeof body.settings === 'object' ? body.settings : {};
  const pick = (...keys) => {
    for (const k of keys) {
      if (body && body[k] !== undefined && body[k] !== null && body[k] !== '') return body[k];
      if (s && s[k] !== undefined && s[k] !== null && s[k] !== '') return s[k];
    }
    return undefined;
  };
  const out = {};
  const presetId = pick('presetId', 'preset_id', 'preset');
  if (presetId !== undefined && String(presetId).trim()) out.presetId = String(presetId).trim();
  const engine = pick('engine', 'inferenceEngine', 'inference_engine');
  if (engine !== undefined && String(engine).trim()) out.engine = String(engine).trim().toLowerCase();
  const quant = pick('quant');
  if (quant !== undefined && String(quant).trim()) out.quant = String(quant).trim();
  const ctx = pick('ctx', 'context');
  if (ctx !== undefined) out.ctx = ctx;
  const slots = pick('slots');
  if (slots !== undefined) out.slots = slots;
  const instanceSlots = pick('instanceSlots', 'instance_slots');
  if (instanceSlots !== undefined) out.instanceSlots = instanceSlots;
  const outputLimit = pick('outputLimit', 'output_limit');
  if (outputLimit !== undefined) out.outputLimit = outputLimit;
  const idleTimeout = pick('idleTimeout', 'idle_timeout');
  if (idleTimeout !== undefined) out.idleTimeout = idleTimeout;
  const timeout = pick('timeout');
  if (timeout !== undefined) out.timeout = timeout;
  const kvPool = pick('kvPool', 'kv_pool');
  const kvPoolStr = kvPool !== undefined ? String(kvPool).trim().toLowerCase() : '';
  if (kvPool !== undefined && kvPool !== 0 && kvPoolStr !== '' && kvPoolStr !== '0' && kvPoolStr !== 'auto') {
    out.kvPool = kvPool;
  }
  const kvType = pick('kvType', 'kv_type');
  if (kvType !== undefined && String(kvType).trim()) out.kvType = String(kvType).trim().toLowerCase();
  const engram = pick('engram');
  if (engram !== undefined && String(engram).trim()) out.engram = String(engram).trim().toLowerCase();
  const subagents = pick('subagents');
  if (subagents !== undefined) out.subagents = subagents;
  const depth = pick('depth');
  if (depth !== undefined) out.depth = depth;
  const spawnDepth = pick('spawnDepth', 'spawn_depth');
  if (spawnDepth !== undefined) out.spawnDepth = spawnDepth;
  const parentComp = pick('parentComp', 'parent_comp');
  if (parentComp !== undefined) out.parentComp = parentComp;
  const childComp = pick('childComp', 'child_comp');
  if (childComp !== undefined) out.childComp = childComp;
  return out;
}

// Runaway guard for paid rentals (Vast.ai / Nebius): every rental gets a
// positive idle auto-stop, even when the caller omits it. 0 means "never
// stop when idle" and is how an unattended card burns the whole balance.
// The default matches the Agent Launcher preset default (15 minutes).
export const RENTAL_DEFAULT_IDLE_TIMEOUT_MIN = 15;
export const RENTAL_MAX_IDLE_TIMEOUT_MIN = 10080; // 7 days, same bound as the hard stop

export function effectiveRentalIdleTimeout(body) {
  const cfg = extractRentalSettings(body || {});
  if (cfg.idleTimeout === undefined) return RENTAL_DEFAULT_IDLE_TIMEOUT_MIN;
  const parsed = parseCountInt(cfg.idleTimeout, 1, RENTAL_MAX_IDLE_TIMEOUT_MIN);
  return parsed;
}

export function rentalRequestError(body, { quote = false } = {}) {
  if (!body || typeof body !== 'object') return 'Provide a rental request.';
  if (hasForbiddenVastRelaxation(body)) {
    return 'Vast.ai rentals strictly require Secure Cloud datacenter hosts (hosting_type == 1).';
  }
  const rawVendor = String(body.vendor || body.provider || '').trim().toLowerCase();
  const isVast = body.platform === 'vast' || rawVendor === 'vast' || rawVendor === 'vast.ai' || rawVendor === 'vastai';
  if (isVast) {
    if (body.platform !== 'vast' || !Number.isInteger(body.offer) || body.offer <= 0 || body.offer >= 1e12) {
      return 'Choose a listed Vast Secure Cloud offer.';
    }
    if (!VAST_REGION.test(body.region || '')) return 'Choose a listed Vast Secure Cloud region.';
    if (body.tier !== 'on_demand') return 'Vast Secure Cloud offers are On-Demand only.';
  } else {
    if (rawVendor && rawVendor !== 'nebius') return 'Choose Nebius or Vast.ai as the rental vendor.';
    if (!PLATFORM.test(body.platform || '')) return 'Choose a listed GPU.';
    if (!REGION.test(body.region || '')) return 'Choose a listed region.';
  }
  if (!HOST_PRESET.test(body.hostPreset || '')) return 'Choose a listed GPU host.';
  if (body.tier !== 'on_demand' && body.tier !== 'preemptible') return 'Choose On-Demand or Preemptible.';
  if (!MODEL_TAG.test(body.model || '')) return 'Choose a listed model.';
  if (!Number.isInteger(body.minutes) || body.minutes < RENT_MINUTES[0] || body.minutes > RENT_MINUTES[1]) {
    return `Choose an auto-stop between ${RENT_MINUTES[0]} minutes and 7 days.`;
  }

  // Validate optional preset & custom fine-tune settings (syntactic safety only — zero arbitrary hardware blockers).
  const cfg = extractRentalSettings(body);
  if (cfg.presetId !== undefined && !PRESET_SLUG.test(cfg.presetId)) return 'Invalid preset ID.';
  if (cfg.engine !== undefined && !VALID_ENGINES.has(cfg.engine)) return 'Choose a supported engine (auto, llama.cpp, ollama, vllm).';
  if (cfg.quant !== undefined && !QUANT_SLUG.test(cfg.quant)) return 'Invalid quantization ID.';
  if (cfg.ctx !== undefined && parseTokenInt(cfg.ctx) == null) return 'Context must be a positive token count (e.g. 64K or 131072).';
  if (cfg.kvPool !== undefined && parseTokenInt(cfg.kvPool) == null) return 'KV pool must be a positive token count.';
  if (cfg.outputLimit !== undefined && parseTokenInt(cfg.outputLimit) == null) return 'Reply limit must be a positive token count (e.g. 8K or 16K).';
  if (cfg.slots !== undefined && parseCountInt(cfg.slots, 1, 256) == null) return 'Concurrent slots must be a whole number (1..256).';
  if (cfg.instanceSlots !== undefined && parseCountInt(cfg.instanceSlots, 1, 64) == null) return 'Lead slots must be a whole number (1..64).';
  if (cfg.idleTimeout !== undefined) {
    const idle = parseCountInt(cfg.idleTimeout, 1, RENTAL_MAX_IDLE_TIMEOUT_MIN);
    if (idle == null) return 'Idle auto-stop is required for a paid rental: whole minutes from 1 to 7 days (0 would run forever when idle).';
    if (idle > body.minutes) return 'Idle auto-stop must not exceed the rental hard stop (minutes).';
  }
  if (cfg.timeout !== undefined && parseCountInt(cfg.timeout, 0, 86400) == null) return 'Turn timeout must be 0 or whole seconds.';
  if (cfg.kvType !== undefined && !VALID_KV_TYPES.has(cfg.kvType)) return 'Choose a valid KV precision (auto, f16, f8_e4m3, q8_0, q8_0/q4_0, q4_0).';
  if (cfg.engram !== undefined && !VALID_ENGRAM.has(cfg.engram)) return 'Choose engram placement: auto, cpu, or gpu.';
  if (cfg.subagents !== undefined && parseCountInt(cfg.subagents, 0, 64) == null) return 'Subagents must be a whole number (0..64).';
  if (cfg.depth !== undefined) {
    const ds = String(cfg.depth).trim().toLowerCase();
    if (ds !== 'auto' && parseCountInt(ds, 0, 16) == null) return 'Depth must be auto or 0..16.';
  }
  if (cfg.spawnDepth !== undefined && parseCountInt(cfg.spawnDepth, 0, 8) == null) return 'Spawn depth must be 0..8.';
  if (cfg.parentComp !== undefined && parseCountInt(cfg.parentComp, 0, 0x7fffffff) == null) return 'Parent compaction must be a non-negative token count.';
  if (cfg.childComp !== undefined && parseCountInt(cfg.childComp, 0, 0x7fffffff) == null) return 'Child compaction must be a non-negative token count.';

  if (quote) return null;
  if (body.confirm !== 'RENT' && body.confirm !== 'RENT UNSAFE') return 'Type RENT to confirm this rental.';
  if (typeof body.maxUsdHr !== 'number' || !Number.isFinite(body.maxUsdHr) || body.maxUsdHr <= 0) {
    return 'Get a current quote before renting.';
  }
  return null;
}

const LEGACY_RENTAL_PRESETS = new Set(['standard', 'long', 'team', 'max', 'fast', 'solo', 'balanced']);

export function rentalArgs(body) {
  const args = [
    'nebius', '--headless', '--open', 'harness',
    '--gpu', body.platform,
    '--host-preset', body.hostPreset,
    '--region', body.region,
    ...(body.platform === 'vast' ? ['--project', 'vast:' + body.offer] : []),
    '--tier', body.tier === 'preemptible' ? 'preemptible' : 'on-demand',
    '--model', body.model,
    '--minutes', String(body.minutes),
  ];
  const cfg = extractRentalSettings(body);
  if (cfg.presetId && PRESET_SLUG.test(cfg.presetId)) {
    args.push(LEGACY_RENTAL_PRESETS.has(cfg.presetId.toLowerCase()) ? '--preset' : '--preset-id', cfg.presetId);
  }
  const pushInt = (flag, val) => { if (val != null) args.push(flag, String(val)); };
  if (cfg.ctx !== undefined) pushInt('--context', parseTokenInt(cfg.ctx));
  if (cfg.slots !== undefined) pushInt('--slots', parseCountInt(cfg.slots, 1, 256));
  if (cfg.instanceSlots !== undefined) pushInt('--instance-slots', parseCountInt(cfg.instanceSlots, 1, 64));
  if (cfg.outputLimit !== undefined) pushInt('--output-limit', parseTokenInt(cfg.outputLimit));
  // Always pass an idle auto-stop: omitted means the safe default, never
  // the runner's unbounded default. rentalRequestError rejects 0 / > minutes.
  pushInt('--idle-timeout', effectiveRentalIdleTimeout(body));
  if (cfg.timeout !== undefined) pushInt('--timeout', parseCountInt(cfg.timeout, 0, 86400));
  if (cfg.kvPool !== undefined) pushInt('--kv-pool', parseTokenInt(cfg.kvPool));
  if (cfg.kvType && VALID_KV_TYPES.has(cfg.kvType)) args.push('--kv-type', cfg.kvType);
  if (cfg.engram && VALID_ENGRAM.has(cfg.engram)) args.push('--engram', cfg.engram);
  if (cfg.subagents !== undefined) pushInt('--subagents', parseCountInt(cfg.subagents, 0, 64));
  if (cfg.depth !== undefined) {
    const ds = String(cfg.depth).trim().toLowerCase();
    const dn = ds === 'auto' ? 0 : parseCountInt(ds, 0, 16);
    if (dn != null) args.push('--depth', String(dn));
  }
  if (cfg.spawnDepth !== undefined) pushInt('--spawn-depth', parseCountInt(cfg.spawnDepth, 0, 8));
  if (cfg.parentComp !== undefined) pushInt('--parent-comp', parseCountInt(cfg.parentComp, 0, 0x7fffffff));
  if (cfg.childComp !== undefined) pushInt('--child-comp', parseCountInt(cfg.childComp, 0, 0x7fffffff));
  return args;
}

export async function quoteRental(body) {
  const invalid = rentalRequestError(body, { quote: true });
  if (invalid) throw new Error(invalid);
  let data;
  try {
    const { stdout } = await runManaged([...rentalArgs(body), '--quote'], {
      timeout: 60000, windowsHide: true, maxBuffer: 1024 * 1024,
    });
    data = JSON.parse(stdout);
  } catch (err) {
    const detail = String(err?.stderr || '').trim().split('\n').filter(Boolean).pop();
    throw new Error(safeLabel(detail) || 'Could not get a live quote for this GPU.');
  }
  const vendor = body.platform === 'vast' ? 'vast' : 'nebius';
  if (vendor === 'vast') {
    if (Object.hasOwn(data || {}, 'hosting_type') && !isStrictIntOne(data.hosting_type)) {
      throw new Error('Vast.ai rentals strictly require Secure Cloud datacenter hosts (hosting_type == 1).');
    }
    if (Object.hasOwn(data || {}, 'secure_cloud') && data.secure_cloud !== true) {
      throw new Error('Vast.ai rentals strictly require Secure Cloud datacenter hosts.');
    }
  }
  const rate = data?.rate_usd_hr;
  if (data?.source !== 'live' || typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) {
    throw new Error('A live quote was not available. Refresh the offers.');
  }
  const warnings = Array.isArray(data.warnings)
    ? data.warnings.map((w) => (typeof w === 'string' ? { severity: 'warn', code: 'RENTAL_WARN', detail: safeLabel(w) }
      : {
          severity: safeLabel(w?.severity || w?.level) || 'warn',
          code: safeLabel(w?.code) || 'RENTAL_WARN',
          title: safeLabel(w?.title || ''),
          detail: safeLabel(w?.detail || w?.message || ''),
          ...(safeLabel(w?.fix_hint || w?.fixHint) ? { fixHint: safeLabel(w.fix_hint || w.fixHint) } : {}),
        }))
    : [];
  const missingFiles = Array.isArray(data.missing_files)
    ? data.missing_files.map(safeLabel).filter(Boolean)
    : [];
  const gpu = safeLabel(data.gpu);
  const vramGb = posInt(data.vram_gb ?? data.vram ?? body.vramGb);
  return {
    ok: data.ok === true && missingFiles.length === 0,
    source: 'live',
    roofLabel: RENTAL_ROOF_LABEL,
    checkedAt: safeLabel(data.checked_at),
    vendor,
    vendorLabel: vendorDisplayLabel(vendor),
    provider: vendor,
    secureCloud: vendor === 'vast' ? true : null,
    hostingType: vendor === 'vast' ? VAST_SECURE_HOSTING_TYPE : null,
    gpu,
    cardId: safeLabel(data.card_id || data.cardId || body.cardId) || inferRentalCardId(gpu, vramGb, body.platform),
    vramGb,
    ramGb: posInt(data.ram_gb ?? data.ramGb ?? body.ramGb) ?? parsePresetRamGb(body.hostPreset),
    region: safeLabel(data.region),
    tier: data.tier === 'preemptible' ? 'preemptible' : 'on_demand',
    model: safeLabel(data.model),
    presetId: safeLabel(data.preset_id || data.presetId || extractRentalSettings(body).presetId) || null,
    minutes: Number.isInteger(data.minutes) ? data.minutes : body.minutes,
    rateUsdHr: rate,
    estimateUsd: typeof data.estimate_usd === 'number' ? data.estimate_usd : null,
    transferUsd: finiteNonNeg(data.transfer_usd),
    fit: safeLabel(data.fit),
    fitLevel: safeLabel(data.fit_level || data.fit) || 'ok',
    ...(safeLabel(data.headline) ? { headline: safeLabel(data.headline) } : {}),
    ...(typeof data.quality_pct === 'number' && Number.isFinite(data.quality_pct) ? { qualityPct: data.quality_pct } : {}),
    ...(posInt(data.disk_gib) ? { diskGib: data.disk_gib } : {}),
    warnings,
    advisories: Array.isArray(data.advisories) ? data.advisories : [],
    missingFiles,
    effectiveSettings: data.effective_settings && typeof data.effective_settings === 'object' ? data.effective_settings : extractRentalSettings(body),
    ...(data.memory && typeof data.memory === 'object' ? { memory: data.memory } : {}),
    ...(data.speed && typeof data.speed === 'object' ? { speed: data.speed } : {}),
    ...(safeLabel(data.engine_behavior) ? { engineBehavior: safeLabel(data.engine_behavior) } : {}),
    confirmWord: data.confirm_word === 'RENT UNSAFE' ? 'RENT UNSAFE' : 'RENT',
    ...(data.error ? { error: safeLabel(data.error) } : {}),
  };
}
export const quoteNebiusRental = quoteRental;

function rentalsDir(stateDir) {
  const dir = path.join(stateDir, 'managed-rentals');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function systemdRun(env) {
  if (process.platform !== 'linux') return null;
  for (const dir of String(env.PATH || '').split(path.delimiter)) {
    const candidate = path.join(dir || '.', 'systemd-run');
    if (path.isAbsolute(candidate) && existsSync(candidate)) return candidate;
  }
  return null;
}

export async function startRental(body, { stateDir, env = process.env, launcher = null } = {}) {
  const invalid = rentalRequestError(body);
  if (invalid) throw new Error(invalid);
  const unit = 'tegpu-rent-' + randomBytes(8).toString('hex');
  const dir = rentalsDir(stateDir);
  const log = path.join(dir, unit + '.log');
  const args = [...rentalArgs(body), '--confirm', body.confirm, '--max-usd-hr', String(body.maxUsdHr)];
  const vendor = body.platform === 'vast' ? 'vast' : 'nebius';
  const settings = extractRentalSettings(body);
  const record = {
    unit,
    startedAt: new Date().toISOString(),
    vendor,
    provider: vendor,
    vendorLabel: vendorDisplayLabel(vendor),
    secureCloud: vendor === 'vast' ? true : null,
    gpuLabel: safeLabel(body.gpuLabel || body.label) || null,
    platform: body.platform,
    hostPreset: body.hostPreset,
    ...(vendor === 'vast' ? { offer: body.offer } : {}),
    region: body.region,
    tier: body.tier,
    vramGb: posInt(body.vramGb),
    ramGb: posInt(body.ramGb) ?? parsePresetRamGb(body.hostPreset),
    model: body.model,
    presetId: settings.presetId || null,
    settings,
    minutes: body.minutes,
    maxUsdHr: body.maxUsdHr,
  };
  const tmp = path.join(dir, `.${unit}.json.tmp`);
  writeFileSync(tmp, JSON.stringify(record) + '\n', { mode: 0o600 });
  renameSync(tmp, path.join(dir, unit + '.json'));
  const fd = openSync(log, 'a', 0o600);
  try {
    if (launcher) {
      await launcher({ unit, runner: managedRunner(env), args, log });
    } else {
      const sdEnv = systemdRunEnv(env);
      const inv = managedRunnerCommand(args, sdEnv);
      const sd = systemdRun(sdEnv);
      let startedViaSystemd = false;
      if (sd) {
        // Its own user service: a hub restart or update never stops a running rental.
        const sdArgs = ['--user', '--quiet', '--collect', '--unit', unit, '--property=KillMode=mixed',
          '--property=TimeoutStopSec=900', `--property=StandardOutput=append:${log}`,
          `--property=StandardError=append:${log}`, `--setenv=PATH=${sdEnv.PATH || ''}`,
          `--setenv=HOME=${sdEnv.HOME || os.homedir()}`, '--', inv.command, ...inv.args];
        const child = spawn(sd, sdArgs, {
          detached: false, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, env: sdEnv,
        });
        let err = '';
        child.stderr.on('data', (d) => { err += d; });
        const code = await new Promise((resolve) => child.on('close', resolve).on('error', () => resolve(-1)));
        if (code === 0) startedViaSystemd = true;
      }
      if (!startedViaSystemd) {
        const child = spawn(inv.command, inv.args, {
          detached: true, stdio: ['ignore', fd, fd], windowsHide: true, env: sdEnv,
        });
        child.unref();
        record.pid = child.pid;
        writeFileSync(path.join(dir, unit + '.json'), JSON.stringify(record) + '\n', { mode: 0o600 });
      }
    }
  } finally {
    closeSync(fd);
  }
  return { ok: true, unit, vendor, vendorLabel: vendorDisplayLabel(vendor), secureCloud: vendor === 'vast' ? true : null, log: path.basename(log) };
}
export const startNebiusRental = startRental;

function lastLines(file, n = 6) {
  try {
    const size = statSync(file).size;
    const text = readFileSync(file, 'utf8').slice(Math.max(0, size - 8192));
    return text.split(/\r?\n/).map((l) => l.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').trimEnd())
      .filter((l) => l && !/[\u0000-\u0008\u000e-\u001f]/.test(l)).slice(-n);
  } catch {
    return [];
  }
}

async function unitState(unit) {
  try {
    const { stdout } = await run('systemctl', ['--user', 'show', unit, '-p', 'ActiveState', '-p', 'Result', '--value'],
      { timeout: 8000, windowsHide: true });
    const [active, result] = stdout.trim().split('\n');
    return { active: safeLabel(active) || 'unknown', result: safeLabel(result) };
  } catch {
    return { active: 'unknown', result: '' };
  }
}

export async function listPendingRentals({ stateDir, recentMs = 6 * 3600 * 1000, now = Date.now() } = {}) {
  const dir = rentalsDir(stateDir);
  const out = [];
  for (const name of readdirSync(dir).filter((n) => /^tegpu-rent-[0-9a-f]{16}\.json$/.test(n)).sort()) {
    let rec;
    try { rec = JSON.parse(readFileSync(path.join(dir, name), 'utf8')); } catch { continue; }
    if (!UNIT.test(rec?.unit || '')) continue;
    const started = Date.parse(rec.startedAt);
    if (!Number.isFinite(started) || now - started > recentMs) continue;
    const state = rec.pid ? { active: 'unknown', result: '' } : await unitState(rec.unit);
    const vendor = rec.vendor === 'vast' || rec.provider === 'vast' || rec.platform === 'vast' ? 'vast' : 'nebius';
    out.push({
      unit: rec.unit,
      startedAt: rec.startedAt,
      vendor,
      provider: vendor,
      vendorLabel: vendorDisplayLabel(vendor),
      secureCloud: vendor === 'vast' ? true : null,
      gpuLabel: safeLabel(rec.gpuLabel) || null,
      platform: safeLabel(rec.platform),
      hostPreset: safeLabel(rec.hostPreset) || null,
      offer: posInt(rec.offer),
      region: safeLabel(rec.region),
      tier: rec.tier === 'preemptible' ? 'preemptible' : 'on_demand',
      vramGb: posInt(rec.vramGb),
      ramGb: posInt(rec.ramGb),
      model: safeLabel(rec.model),
      presetId: safeLabel(rec.presetId) || null,
      settings: rec.settings && typeof rec.settings === 'object' ? rec.settings : {},
      minutes: rec.minutes,
      maxUsdHr: rec.maxUsdHr,
      state: state.active,
      result: state.result,
      log: lastLines(path.join(dir, rec.unit + '.log')).map(safeLabel),
    });
  }
  return out;
}
export const listNebiusRentals = listPendingRentals;

// An older Agent Launcher does not know every option of `managed stop`. Its help says which ones it knows.
async function stopLacks(option) {
  try {
    const { stdout } = await runManaged(['managed', 'stop', '--help'], { timeout: 20000, windowsHide: true });
    return /usage/i.test(stdout) && !stdout.includes(option);
  } catch {
    return false;
  }
}

// Null: this Agent Launcher is older than the option, so nothing happened.
async function managerStop(id, option) {
  try {
    return await managerRead(['stop', id, ...(option ? [option] : [])], { timeout: 60_000 });
  } catch (err) {
    if (err.answer) throw new Error(err.answer);
    if (option && await stopLacks(option)) return null;
    throw err;
  }
}

function checkRental(id, unit, stateDir) {
  if (id ? !VALID_ID.test(id) : !UNIT.test(unit || '') || !existsSync(path.join(rentalsDir(stateDir), unit + '.json'))) {
    throw new Error(id ? 'Select a valid ToolsEnabled rental.' : 'Select a rental that TEHarness started.');
  }
}

/**
 * What to say before a rental is turned off. This stops nothing. `text` is empty when nothing is deleted and nothing is
 * charged for the stop. When the rental site has its own question, with the price, `text` is that question.
 */
export async function rentalStopQuestion({ id, unit } = {}, { stateDir } = {}) {
  checkRental(id, unit, stateDir);
  const answer = (more) => ({ ok: true, id: id || null, deletesFiles: false, text: '', downloadCommand: '', filesFolder: '', ...more });
  const warning = { deletesFiles: true, text: GPU_FILES_WARNING };
  if (!id) {
    // A rental that TEHarness started gets an id as soon as its model runs. Before that there are no files on it.
    let rows;
    try {
      rows = (await managerRead(['list'])).instances;
      id = rows.find((row) => row?.unit === unit)?.id;
    } catch { return answer(warning); }
    if (!id) return answer(rows.some((row) => row?.stoppable === true && row.unit === undefined) ? warning : {});
  }
  const data = await managerStop(id, '--ask');
  if (typeof data?.deletes_files !== 'boolean') return answer(warning);
  return answer({
    deletesFiles: data.deletes_files,
    text: safeText(data.message) || (data.deletes_files ? GPU_FILES_WARNING : ''),
    downloadCommand: safeText(data.download_command),
    filesFolder: safeText(data.files_folder),
  });
}

/** The same question for the command line and for agents, which have to repeat their request with a yes. */
export function askFirst({ text, downloadCommand }, action) {
  return [text, ...(downloadCommand ? [`\`${downloadCommand}\` downloads the files.`] : []),
    `To ${action}, repeat this with deleteFiles: true, or with --delete-files on the command line.`].join(' ');
}

/** What becomes of a rental without a lead, for the person who connects one. */
export function withoutALead({ turnsOffAfter }) {
  return turnsOffAfter === null
    ? 'Without a lead this GPU keeps running until you turn it off or its time is over.'
    : `When its last lead or window disconnects, this GPU turns off within about ${turnsOffAfter} seconds, and everything on it is deleted.`;
}

/**
 * A lead is about to leave its rental. `question` is what a person has to confirm first, because the GPU turns off then
 * and everything on it is deleted. Otherwise `note` says what the GPU does without this lead. `others` returns the leads
 * that stay. This changes nothing.
 */
export async function leadLeavesRental(lead, others, { stateDir, deleteFiles, automatic } = {}) {
  const { managedId: id, gpu, model } = lead?.modelInstance || {};
  if (!managedLeads([lead], id).length) return {};
  let row;
  try {
    row = (await managerRead(['list'])).instances.map(normalizedRecord).find((r) => r?.id === id);
    if (!row) return { note: 'This rental has ended.' };
  } catch {}   // Nobody can say what happens, so a person has to.
  if (row?.turnsOffAfter === null || row?.soloWindows || managedLeads(others(), id).length) return { note: 'The GPU keeps running.' };
  const soon = `within about ${row?.turnsOffAfter} seconds`;
  // An older manager disconnects its own lead when the window has closed. Nobody is there to answer.
  if (deleteFiles === true || (automatic === true && row?.older)) return { note: row ? `The GPU turns off ${soon}.` : '' };
  const stop = (row && await rentalStopQuestion({ id }, { stateDir }).catch(() => null)) || { id, deletesFiles: true, text: GPU_FILES_WARNING };
  const when = row
    ? `${lead.name} is the last lead or window on this GPU. When it disconnects, the GPU turns off ${soon}.`
    : `Agent Launcher does not answer now. ${lead.name} may be the last lead or window on this GPU, and then the GPU turns off without it.`;
  return { question: {
    ...stop, text: [when, stop.text].filter(Boolean).join(' '), gpu, model,
    lead: { id: lead.id, name: lead.name, tools: lead.modelInstance.tools !== false, toolsMode: instanceToolMode(lead.modelInstance) },
  } };
}

export async function stopManagedRental({ id, unit, deleteFiles } = {}, { stateDir } = {}) {
  checkRental(id, unit, stateDir);
  if (deleteFiles !== true) {
    const question = await rentalStopQuestion({ id, unit }, { stateDir });
    if (question.text) {
      if (!question.text.startsWith('Nothing ')) question.text = `Nothing was stopped. ${question.text}`;
      throw Object.assign(new Error(askFirst(question, 'turn it off')), { code: 'CONFIRM_DELETE' });
    }
  }
  if (id) {
    const data = (deleteFiles === true && await managerStop(id, '--delete-files')) || await managerStop(id);
    return { ok: true, id, stopping: data.stopping === true };
  }
  try {
    await run('systemctl', ['--user', 'stop', '--no-block', unit], { timeout: 15000, windowsHide: true });
  } catch {
    throw new Error('Could not stop this rental service. Stop it in Agent Launcher.');
  }
  return { ok: true, unit, stopping: true };
}

export async function listManagedModels(vram, providerOrOpts = 'nebius') {
  const opts = typeof providerOrOpts === 'object' && providerOrOpts !== null
    ? providerOrOpts
    : { vendor: providerOrOpts };
  const vendor = normalizeRentalVendor(opts.vendor ?? opts.provider ?? 'nebius', { allowAll: false }) || 'nebius';
  const ramGb = posInt(opts.ramGb ?? opts.ram);
  const gpuLabel = safeLabel(opts.gpuLabel || opts.label || '');
  const baseArgs = [
    'models',
    ...(Number.isInteger(vram) && vram > 0 && vram < 4096 ? ['--vram', String(vram)] : []),
    ...(vendor === 'vast' ? ['--provider', 'vast'] : []),
  ];
  const richArgs = [
    ...baseArgs,
    ...(ramGb ? ['--ram', String(ramGb)] : []),
    ...(gpuLabel ? ['--gpu-label', gpuLabel] : []),
  ];
  let data;
  try {
    data = await managerRead(richArgs);
  } catch (err) {
    if (richArgs.length > baseArgs.length) {
      data = await managerRead(baseArgs);
    } else {
      throw err;
    }
  }
  return (Array.isArray(data.models) ? data.models : [])
    .filter((m) => MODEL_TAG.test(m?.tag || ''))
    .map((m) => ({
      tag: m.tag,
      id: m.tag,
      label: safeLabel(m.label) || m.tag,
      family: safeLabel(m.family || '') || null,
      fits: m.fits !== false,
      fitLevel: safeLabel(m.fit_level || m.fitLevel) || (m.fits === false ? 'danger' : 'ok'),
      issue: safeLabel(m.issue || ''),
      ...(Array.isArray(m.engines) ? { engines: m.engines.map(safeLabel).filter(Boolean) } : {}),
      ...(Array.isArray(m.presets) ? { presets: m.presets } : {}),
      ...(Array.isArray(m.warnings) ? { warnings: m.warnings } : {}),
    }));
}
