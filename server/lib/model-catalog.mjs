/**
 * model-catalog.mjs — the models and effort levels each vendor's CLI is offered with.
 *
 * The built-in list below ships with TEHarness. To replace it without changing code, put a
 * models.json in the harness state folder (see docs/COMPUTERS.md, "Model list"):
 *
 *   { "claude": [ { "id": "claude-opus-5-5", "label": "Claude Opus 5.5", "efforts": ["low", "high"] } ] }
 *
 * A vendor named in models.json replaces that vendor's built-in list; vendors not named keep theirs.
 * The file is read at start and on POST /api/models/reload. An invalid file changes nothing and its
 * problem is reported.
 *
 * Effort is passed to each CLI its own way: claude --effort, grok --reasoning-effort, codex as the
 * turn's "effort". Antigravity model ids carry the effort in the name (gemini-4-neon-high), so
 * those entries set "effortInModelId": true and the launched id is "<id>-<effort>".
 *
 * "speeds" lists the provider's own faster tiers for that model ("fast", "ultrafast"); Standard
 * is always available. Codex receives the tier as its service tier (Fast = "priority"); Claude Code
 * receives fast mode through --settings. A tier the model does not list falls back to Standard.
 */
import fs from 'node:fs';
import { parseLocalJson } from './local-json.mjs';
import path from 'node:path';

export const KNOWN_EFFORTS = Object.freeze(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
export const TECI_EFFORTS = Object.freeze(['low', 'medium', 'high']);
export const TECI_DEFAULT_EFFORT = 'medium';
export const TECI_EFFORT_NODE_BUDGET = Object.freeze({
  low: 8,
  medium: 32,
  high: 256,
});

const TECI_EFFORT_CLAMP = Object.freeze({
  low: 'low',
  minimal: 'low',
  min: 'low',
  quick: 'low',
  fast: 'low',
  medium: 'medium',
  med: 'medium',
  balanced: 'medium',
  normal: 'medium',
  standard: 'medium',
  default: 'medium',
  auto: 'medium',
  high: 'high',
  xhigh: 'high',
  'extra-high': 'high',
  extra_high: 'high',
  extrahigh: 'high',
  max: 'high',
  maximum: 'high',
  ultra: 'high',
  unlimited: 'high',
  thorough: 'high',
});

/** True when a model entry represents the direct hosted/local TECI model (distinct from TE Orch). */
export function isTeciModel(model) {
  if (!model || typeof model !== 'object') return false;
  if (model.provider === 'teci') return true;
  const id = typeof model.id === 'string' ? model.id.trim().toLowerCase() : '';
  return id === 'teci-preview' || id === 'teci-local' || /^teci(?:-|$)/.test(id);
}

/**
 * Clamp/normalize any effort value strictly into TECI's supported set: low | medium | high.
 * Legacy/unsupported values clamp cleanly (xhigh/max/ultra -> high, minimal -> low, unknown -> fallback).
 */
export function normalizeTeciEffort(requested, fallback = TECI_DEFAULT_EFFORT) {
  const safeFallback = TECI_EFFORTS.includes(fallback) ? fallback : TECI_DEFAULT_EFFORT;
  if (typeof requested !== 'string') return safeFallback;
  const key = requested.trim().toLowerCase();
  if (!key) return safeFallback;
  return Object.hasOwn(TECI_EFFORT_CLAMP, key) ? TECI_EFFORT_CLAMP[key] : safeFallback;
}

/** Map TECI effort tier (low | medium | high) to its per-request reasoning node budget. */
export function teciNodesForEffort(requested, fallback = TECI_DEFAULT_EFFORT) {
  const norm = normalizeTeciEffort(requested, fallback);
  return TECI_EFFORT_NODE_BUDGET[norm] ?? TECI_EFFORT_NODE_BUDGET[TECI_DEFAULT_EFFORT];
}
export const CATALOG_VENDORS = Object.freeze(['claude', 'codex', 'antigravity', 'grok', 'ollama']);
export const SPEED_TIERS = Object.freeze(['standard', 'fast', 'ultrafast']);

/** What each faster tier costs, shown beside the choice. Sources: Codex speed docs and model/list; Claude Code fast-mode docs. */
export const SPEED_NOTES = Object.freeze({
  claude: Object.freeze({
    fast: 'Claude fast mode: up to 2.5x faster output from the same model. Billed to Claude usage credits at fast-mode prices, not to your plan. Turning it on mid-conversation re-reads the context without cache.',
  }),
  codex: Object.freeze({
    fast: 'Codex Fast: about 1.5-2x faster from the same model. Uses more of your ChatGPT plan allowance.',
    ultrafast: 'Codex Ultrafast: up to 4.5x faster from the same model. Uses your plan allowance first, then credits.',
  }),
});

const LOW_TO_MAX = ['low', 'medium', 'high', 'xhigh', 'max'];
const LOW_TO_ULTRA = [...LOW_TO_MAX, 'ultra'];

const BUILTIN = {
  claude: [
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', short: 'Opus 5.5', efforts: LOW_TO_MAX, defaultEffort: 'high', speeds: ['fast'] },
    { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', short: 'Sonnet 5.5', efforts: LOW_TO_MAX, defaultEffort: 'high' },
    { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', short: 'Haiku 5.5', efforts: LOW_TO_MAX, defaultEffort: 'medium' },
    { id: 'claude-fable-5-2', label: 'Claude Fable 5.2', short: 'Fable 5.2', efforts: LOW_TO_MAX, defaultEffort: 'high', speeds: ['fast'] },
  ],
  codex: [
    { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', short: 'GPT-6.2 Sol', efforts: LOW_TO_ULTRA, defaultEffort: 'high', speeds: ['fast', 'ultrafast'] },
    { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', short: 'GPT-6.2 Astra', efforts: LOW_TO_ULTRA, defaultEffort: 'high', speeds: ['fast'] },
    { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', short: 'GPT-6.1 Terra', efforts: LOW_TO_ULTRA, defaultEffort: 'high', speeds: ['fast'] },
    { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', short: 'GPT-6.1 Sol', efforts: LOW_TO_ULTRA, defaultEffort: 'high', speeds: ['fast'] },
  ],
  antigravity: [
    { id: 'gemini-4-neon', label: 'Gemini 4 Neon', short: 'Gem 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', effortInModelId: true },
    { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', short: 'Gem 4 Carbon', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', effortInModelId: true },
    { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', short: 'Gem 4 Hydro', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', effortInModelId: true },
    { id: 'gemini-pro-orchestrator-neon', label: 'Gemini Orchestrator Neon', short: 'Gem Orch Neon', efforts: [], defaultEffort: null },
    { id: 'gemini-pro-orchestrator', label: 'Gemini Orchestrator Carbon', short: 'Gem Orch Carbon', efforts: [], defaultEffort: null },
    { id: 'gemini-pro-orchestrator-argon', label: 'Gemini Orchestrator Argon', short: 'Gem Orch Argon', efforts: [], defaultEffort: null },
  ],
  grok: [
    { id: 'grok-4.7', label: 'Grok 4.7', short: 'Grok 4.7', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
    { id: 'grok-4.7-build-fast', label: 'Grok 4.7 Fast', short: 'Grok Fast', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
    { id: 'grok-4.6', label: 'Grok 4.6', short: 'Grok 4.6', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
  ],
  ollama: [
    { id: 'llama3.2', label: 'Ollama / OpenAI-Compatible (BYO)', short: 'BYO Local', efforts: [], defaultEffort: null },
    { id: 'qwen2.5-coder', label: 'Qwen 2.5 Coder (BYO)', short: 'Qwen Coder', efforts: [], defaultEffort: null },
    { id: 'deepseek-r1', label: 'DeepSeek R1 (BYO)', short: 'DeepSeek R1', efforts: [], defaultEffort: null },
  ],
};

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/;

function normalizeEntry(raw, where) {
  if (!raw || typeof raw !== 'object') throw new Error(`${where}: each model must be an object`);
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!ID_RE.test(id)) throw new Error(`${where}: "id" must be 1-80 characters (letters, digits, . _ : / -)`);
  const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim().slice(0, 60) : id;
  const short = typeof raw.short === 'string' && raw.short.trim() ? raw.short.trim().slice(0, 16) : label.slice(0, 16);
  const efforts = raw.efforts === undefined ? [] : raw.efforts;
  if (!Array.isArray(efforts)) throw new Error(`${where}: "efforts" must be a list`);
  for (const e of efforts) {
    if (!KNOWN_EFFORTS.includes(e)) throw new Error(`${where}: effort "${e}" is not one of ${KNOWN_EFFORTS.join(', ')}`);
  }
  const uniq = [...new Set(efforts)];
  let defaultEffort = raw.defaultEffort ?? null;
  if (defaultEffort !== null && !uniq.includes(defaultEffort)) throw new Error(`${where}: "defaultEffort" must be one of its efforts`);
  if (defaultEffort === null && uniq.length) defaultEffort = uniq.includes('high') ? 'high' : uniq[0];
  const speeds = raw.speeds === undefined ? [] : raw.speeds;
  if (!Array.isArray(speeds)) throw new Error(`${where}: "speeds" must be a list`);
  for (const s of speeds) {
    if (s !== 'fast' && s !== 'ultrafast') throw new Error(`${where}: speed "${s}" is not fast or ultrafast`);
  }
  return { id, label, short, efforts: uniq, defaultEffort, effortInModelId: raw.effortInModelId === true, speeds: [...new Set(speeds)] };
}

export function builtinCatalog() {
  return Object.fromEntries(Object.entries(BUILTIN).map(([k, list]) => [k, list.map((m) => normalizeEntry(m, `built-in ${k}`))]));
}

/** Validates a parsed models.json. Throws with a readable message; never returns half a catalog. */
export function parseModelsJson(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('models.json must be an object keyed by vendor');
  const out = {};
  for (const [vendor, list] of Object.entries(data)) {
    if (vendor.startsWith('$') || vendor === 'comment') continue;
    if (!CATALOG_VENDORS.includes(vendor)) throw new Error(`models.json: unknown vendor "${vendor}" (use ${CATALOG_VENDORS.join(', ')})`);
    if (!Array.isArray(list) || list.length === 0) throw new Error(`models.json: "${vendor}" must be a non-empty list`);
    const entries = list.map((m, i) => normalizeEntry(m, `models.json ${vendor}[${i}]`));
    const ids = new Set();
    for (const m of entries) {
      if (ids.has(m.id)) throw new Error(`models.json: "${vendor}" lists "${m.id}" twice`);
      ids.add(m.id);
    }
    out[vendor] = entries;
  }
  return out;
}

/** Loads the catalog: built-in, with vendors from <stateDir>/models.json replacing theirs. */
export function loadModelCatalog(stateDir) {
  const catalog = builtinCatalog();
  const filePath = stateDir ? path.join(stateDir, 'models.json') : null;
  const info = { source: 'built-in', file: 'models.json', loadedAt: new Date().toISOString(), error: null, replacedVendors: [] };
  if (!filePath) return { catalog, info };
  let raw;
  try {
    raw = fs.readFileSync(filePath);
  } catch (err) {
    if (err.code !== 'ENOENT') info.error = `models.json could not be read (${err.code || 'error'}); the built-in list is in use.`;
    return { catalog, info };
  }
  try {
    const parsed = parseModelsJson(parseLocalJson(raw));
    for (const [vendor, list] of Object.entries(parsed)) catalog[vendor] = list;
    info.source = 'models.json';
    info.replacedVendors = Object.keys(parsed);
  } catch (err) {
    info.error = `${err.message}. The built-in list is in use.`;
  }
  return { catalog, info };
}

export function findModel(catalog, vendor, modelId) {
  const list = catalog?.[vendor] || [];
  if (typeof modelId !== 'string' || !modelId.trim()) return null;
  const q = modelId.trim();
  const ql = q.toLowerCase();
  return list.find((m) => m.id === q)
    || list.find((m) => m.id.toLowerCase() === ql || m.label.toLowerCase() === ql || m.short.toLowerCase() === ql)
    || list.find((m) => m.effortInModelId && KNOWN_EFFORTS.some((e) => `${m.id.toLowerCase()}-${e}` === ql))
    || null;
}

/**
 * The effort a turn actually uses: the lead's choice when the model accepts it, otherwise the
 * model's default. `null` means the CLI is given no effort (the model has no effort setting).
 */
export function effectiveEffort(model, requested) {
  if (isTeciModel(model)) {
    return normalizeTeciEffort(requested, model.defaultEffort || TECI_DEFAULT_EFFORT);
  }
  if (!model || !Array.isArray(model.efforts) || model.efforts.length === 0) return null;
  if (requested && model.efforts.includes(requested)) return requested;
  return model.defaultEffort || model.efforts[0];
}

/** The provider speed tier a turn actually uses: the requested one when the model lists it, else standard. */
export function effectiveSpeedTier(model, requested) {
  if (requested !== 'fast' && requested !== 'ultrafast') return 'standard';
  return Array.isArray(model?.speeds) && model.speeds.includes(requested) ? requested : 'standard';
}

/** The model id handed to the CLI. For effortInModelId entries the effort is part of the id. */
export function launchModelId(model, effort) {
  if (!model) return null;
  if (model.effortInModelId && effort) return `${model.id}-${effort}`;
  return model.id;
}

export const AGY_MODEL_EFFORT_SUFFIX_RE = /^(.+)-(minimal|low|medium|high|xhigh|max|ultra)$/i;

/** Parse an effort suffix from an Antigravity model id ("gemini-4-neon-xhigh" -> { base, effort }). */
export function parseAgyModelEffortSuffix(modelId) {
  const text = typeof modelId === 'string' ? modelId.trim() : '';
  if (!text) return null;
  const m = AGY_MODEL_EFFORT_SUFFIX_RE.exec(text);
  if (!m) return null;
  return { base: m[1], effort: m[2].toLowerCase() };
}

/**
 * Normalize (model, effort) for outbound Connect contract payloads.
 *
 * Antigravity (`agy`) advertises effort-suffixed seat ids ("gemini-4-neon-xhigh"). Sending the exact
 * suffixed seat id preserves compatibility with Connect 2.1.25+ devices (which check exact model id
 * membership), while ALSO sending the matching effort as `vendorEffort` prevents older Connect runtimes
 * from defaulting missing `vendorEffort` to "medium" (which makes `agy` reject
 * `--model gemini-4-neon-xhigh --effort medium` with a conflict error).
 * Models without effort variants (e.g. `gemini-pro-orchestrator-neon`) emit `effort: null`.
 */
export function normalizeConnectLaunchModel(catalog, provider, requestedModel, requestedEffort, { resolveEntry } = {}) {
  const prov = String(provider || '').trim().toLowerCase();
  const text = typeof requestedModel === 'string' ? requestedModel.trim() : '';
  const normEffort = typeof requestedEffort === 'string' && KNOWN_EFFORTS.includes(requestedEffort.trim().toLowerCase())
    ? requestedEffort.trim().toLowerCase()
    : null;
  if (prov !== 'antigravity' && prov !== 'gemini') {
    return { model: text || null, effort: normEffort };
  }
  const suffix = parseAgyModelEffortSuffix(text);
  if (suffix) {
    return { model: text, effort: suffix.effort };
  }
  const entry = typeof resolveEntry === 'function'
    ? resolveEntry('antigravity', text || null)
    : (findModel(catalog, 'antigravity', text || null) || (Array.isArray(catalog?.antigravity) ? catalog.antigravity[0] : null));
  if (!entry) {
    return { model: text || null, effort: normEffort };
  }
  const resolvedEffort = effectiveEffort(entry, normEffort);
  const launchedModel = launchModelId(entry, resolvedEffort) || text || null;
  const launchedSuffix = parseAgyModelEffortSuffix(launchedModel);
  const finalEffort = launchedSuffix
    ? launchedSuffix.effort
    : (Array.isArray(entry.efforts) && entry.efforts.length > 0 ? resolvedEffort : null);
  return { model: launchedModel, effort: finalEffort };
}
