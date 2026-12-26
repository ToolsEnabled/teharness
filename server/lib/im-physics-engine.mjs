// im-physics-engine.mjs — Single-Source-of-Truth Canonical Preset Catalog (~7 presets/model/card)
// & Physics/Warnings Evaluator mirrored 1:1 from TEGPUBusiness/cli/tegpu_presets.py.
// Loads all cards, models, physics constants, bandwidth rules, and tuned presets from
// ./im-presets-physics.v1.json (zero duplicated hardcoded tables; zero personal data per D165).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SPEC_PATH = path.join(__dirname, 'im-presets-physics.v1.json');
const SPEC = JSON.parse(fs.readFileSync(SPEC_PATH, 'utf8'));

export const CANONICAL_SCHEMA_VERSION = SPEC.schemaVersion || 1;
export const CANONICAL_DEFAULTS = Object.freeze({
  cloudIdleTimeoutMin: SPEC.defaults?.cloudIdleTimeoutMin ?? 15,
  localIdleTimeoutMin: SPEC.defaults?.localIdleTimeoutMin ?? 0,
  outputLimitDefault: SPEC.defaults?.outputLimitDefault ?? 8192,
});
export const CANONICAL_ARCHETYPES = Object.freeze(SPEC.archetypes || []);
export const CANONICAL_CARDS = Object.freeze(SPEC.cards || []);
export const CANONICAL_CARD_BY_ID = Object.freeze(Object.fromEntries(CANONICAL_CARDS.map((c) => [c.id, c])));
export const CANONICAL_BANDWIDTH_RULES = Object.freeze(SPEC.bandwidthRules || []);
export const CANONICAL_MODELS = Object.freeze(SPEC.models || []);
export const CANONICAL_MODEL_BY_ID = Object.freeze(Object.fromEntries(CANONICAL_MODELS.map((m) => [m.id, m])));
export const CANONICAL_PRESETS = Object.freeze(SPEC.presets || []);
export const CANONICAL_PRESET_BY_ID = Object.freeze(
  Object.fromEntries(CANONICAL_PRESETS.map((p) => [String(p.id).toLowerCase(), p])),
);

const _byCardModel = {};
for (const p of CANONICAL_PRESETS) {
  const k = `${p.card_id}:${p.model_id}`;
  if (!_byCardModel[k]) _byCardModel[k] = [];
  _byCardModel[k].push(p);
}
export const CANONICAL_PRESETS_BY_CARD_MODEL = Object.freeze(
  Object.fromEntries(Object.entries(_byCardModel).map(([k, v]) => [k, Object.freeze(v)])),
);

const P = SPEC.physicsConstants || {};
const QWEN4_KV_SIDE_KIB_PER_TOK = P.qwen4KvSideKibPerTok || { f16: 10.0, f8_e4m3: 5.0, q8_0: 5.3125, q4_0: 2.8125 };
const QWEN4_IDX_KIB_PER_TOK_CANON = P.qwen4IdxKibPerTok || { f16: 5.0, f8_e4m3: 5.0, q8_0: 2.65625, q4_0: 1.40625 };
const QWEN4_STOCK_IDX_KIB_PER_TOK = P.qwen4StockIdxKibPerTok || { f16: 5.0, f8_e4m3: 2.5, q8_0: 2.65625, q4_0: 1.40625 };
const TESOLO_V3_KV_KIB_PER_TOK = P.tesoloV3KvKibPerTok || { h_q4_0: 8.28125, q8_0: 13.28125, fp16: 22.65625 };
const FLASH_NEXT_KV_KIB = P.flashNextKvKibPerTok || { f16: 24.0, f8_e4m3: 12.0, q8_0: 12.0, 'q8_0/q4_0': 9.0, q4_0: 6.0 };
const DEEPSEEK41_KV_KIB = P.deepseek41KvKibPerTok || { f16: 36.0, f8_e4m3: 18.0, q8_0: 19.125, 'q8_0/q4_0': 14.625, q4_0: 10.125 };
const KV_SCALE = P.kvScale || { auto: 1.0, f16: 1.0, fp16: 1.0, f8_e4m3: 0.50, q8_0: 0.53125, 'q8_0/q4_0': 0.40625, q4_0: 0.28125, h_q4_0: 0.28125 };
const KV_QUALITY_DELTA = P.kvQualityDelta || { auto: 0.0, f16: 0.0, fp16: 0.0, f8_e4m3: -0.05, q8_0: -0.10, 'q8_0/q4_0': -0.15, q4_0: -0.80, h_q4_0: -0.80 };
const QWEN4_QUANTS = P.qwen4Quants || {};
const DESKTOP_QWEN4_GGUF_MIB = P.desktopQwen4GgufMib || {};
const FLASH_NEXT_QUANTS = P.flashNextQuants || {};
const FLASH_NEXT_PLE_QUANTS = P.flashNextPleQuants || {};
const DEEPSEEK41_QUANTS = P.deepseek41Quants || {};
const G4_VRAM_GIB = P.g4VramGib ?? (97887.0 / 1024.0);
const DESKTOP_VRAM_CAP_GIB = P.desktopVramCapGib ?? 15.48;
const DESKTOP_QWEN4_FIXED_BASE_MIB = P.desktopQwen4FixedBaseMib ?? 340.0;
const DESKTOP_QWEN4_COMPUTE_PER_TOK_MIB = P.desktopQwen4ComputePerTokMib ?? 0.00620;
const DESKTOP_QWEN4_PER_SLOT_MIB = P.desktopQwen4PerSlotMib ?? 136.0;
const DESKTOP_QWEN4_PEAK_BURST_BASE_MIB = P.desktopQwen4PeakBurstBaseMib ?? 100.0;
const DESKTOP_QWEN4_PEAK_BURST_PER_SLOT_MIB = P.desktopQwen4PeakBurstPerSlotMib ?? 39.0;
const DESKTOP_DEFAULT_MTP_KV_TYPE = 'q4_0';
const STOCK_LLAMA_KV_TYPES = new Set(['f16', 'q8_0', 'q8_0/q4_0', 'q4_0']);

const MODEL_ALIASES = Object.freeze({
  'qwen4-35b': 'qwen4-35b',
  'qwen-personal-1': 'qwen4-35b',
  'qwen4-35b-community': 'qwen4-35b',
  'qwen4-35b-teq1': 'qwen4-35b-teq1',
  'qwen4-teq1': 'qwen4-35b-teq1',
  teq1: 'qwen4-35b-teq1',
  teqwenquant: 'qwen4-35b-teq1',
  'qwen4-35b-base': 'qwen4-35b-base',
  'qwen4-base': 'qwen4-35b-base',
  'qwen3.8-flash-next': 'qwen3.8-flash-next',
  'flash-next': 'qwen3.8-flash-next',
  'deepseek-v4.1-flash': 'deepseek-v4.1-flash',
  'deepseek-v4.1-flash-1214': 'deepseek-v4.1-flash',
  ds41: 'deepseek-v4.1-flash',
});

// Python-compatible round-half-to-even for exact decimal parity.
function pyRound(n, digits = 0) {
  const factor = 10 ** digits;
  const scaled = n * factor;
  const floor = Math.floor(scaled);
  const diff = scaled - floor;
  let rounded;
  if (Math.abs(diff - 0.5) < 1e-12) {
    rounded = floor % 2 === 0 ? floor : floor + 1;
  } else {
    rounded = Math.round(scaled);
  }
  return rounded / factor;
}

function fmtTok(n) {
  const ni = Math.trunc(Number(n) || 0);
  if (ni >= 1048576 && ni % 524288 === 0) return `${ni / 1048576}M`;
  if (ni >= 1024 && ni % 1024 === 0) return `${Math.trunc(ni / 1024)}K`;
  return String(ni);
}

export function resolveCanonicalCard(cardId = null, { gpuLabel = '', vramGb = null, ramGb = null, bwGbs = null, vendor = '' } = {}) {
  const cid = String(cardId || '').trim().toLowerCase();
  let base = CANONICAL_CARD_BY_ID[cid] ? { ...CANONICAL_CARD_BY_ID[cid] } : null;
  if (!base) {
    const low = `${cid} ${gpuLabel || ''}`.trim().toLowerCase();
    const vHint = Number(vramGb) || 0;
    for (const rule of CANONICAL_BANDWIDTH_RULES) {
      if (low.includes(rule.match) && (vHint <= 0 || vHint >= rule.min_vram * 0.85)) {
        base = {
          ...CANONICAL_CARD_BY_ID[rule.card_id],
          bw_gbs: rule.bw_gbs,
          arch: rule.arch,
          fp8_native: rule.fp8_native,
          tesolo_v3_supported: rule.tesolo_v3_supported,
        };
        break;
      }
    }
    if (!base) {
      if (vHint >= 250) base = { ...CANONICAL_CARD_BY_ID['rental-b300'] };
      else if (vHint >= 170) base = { ...CANONICAL_CARD_BY_ID['rental-b200'] };
      else if (vHint >= 135) base = { ...CANONICAL_CARD_BY_ID['rental-h200'] };
      else if (vHint >= 90 && vHint <= 105) base = { ...CANONICAL_CARD_BY_ID['rental-rtx6000'] };
      else if (vHint >= 72) base = { ...CANONICAL_CARD_BY_ID['rental-h100'] };
      else if (vHint >= 44) base = { ...CANONICAL_CARD_BY_ID['rental-l40s'] };
      else if (vHint >= 30) base = { ...CANONICAL_CARD_BY_ID['vast-rtx5090'] };
      else if (vHint >= 20) base = { ...CANONICAL_CARD_BY_ID['vast-rtx4090'] };
      else base = { ...CANONICAL_CARD_BY_ID.desktop };
    }
  }
  if (vendor) {
    const vLow = String(vendor).trim().toLowerCase();
    base.vendor = vLow;
    if (vLow === 'local' || vLow === 'desktop') {
      base.is_cloud = false;
      base.default_idle_min = CANONICAL_DEFAULTS.localIdleTimeoutMin;
    } else if (['colab', 'nebius', 'vast', 'rental'].includes(vLow)) {
      base.is_cloud = true;
      base.default_idle_min = CANONICAL_DEFAULTS.cloudIdleTimeoutMin;
    }
  }
  if (gpuLabel && String(gpuLabel).trim()) base.name = String(gpuLabel).trim();
  if (vramGb != null && Number(vramGb) > 0) {
    const vf = Number(vramGb);
    base.vram_gib = pyRound(vf, 2);
    if (base.id === 'desktop' && vf >= 15.0 && vf <= 16.5) base.usable_vram_gib = DESKTOP_VRAM_CAP_GIB;
    else if ((base.id === 'g4' || base.id === 'rental-rtx6000') && vf >= 94.0 && vf <= 97.0) base.usable_vram_gib = pyRound(G4_VRAM_GIB, 2);
    else if ((base.id === 'l4' || base.id === 'vast-l4') && vf >= 22.0 && vf <= 24.5) base.usable_vram_gib = 22.5;
    else base.usable_vram_gib = pyRound(vf, 2);
  }
  if (ramGb != null && Number(ramGb) > 0) base.ram_gib = pyRound(Number(ramGb), 1);
  if (bwGbs != null && Number(bwGbs) > 0) base.bw_gbs = pyRound(Number(bwGbs), 1);
  return base;
}

export function resolveCanonicalModel(modelId) {
  const raw = String(modelId || '').trim();
  if (CANONICAL_MODEL_BY_ID[raw]) return CANONICAL_MODEL_BY_ID[raw];
  const low = raw.toLowerCase();
  if (MODEL_ALIASES[low]) return CANONICAL_MODEL_BY_ID[MODEL_ALIASES[low]] || null;
  for (const [mid, m] of Object.entries(CANONICAL_MODEL_BY_ID)) {
    if (mid.toLowerCase() === low) return m;
  }
  return null;
}

export function splitKvType(kvType) {
  const s = String(kvType || 'f8_e4m3').trim().toLowerCase();
  if (s === 'h_q4_0') return ['q4_0', 'q4_0'];
  if (s === 'fp16') return ['f16', 'f16'];
  if (s.includes('/')) {
    const [p0, p1] = s.split('/', 2);
    let tk = p0.trim();
    let tv = p1.trim();
    tk = tk === 'fp16' ? 'f16' : (tk === 'h_q4_0' ? 'q4_0' : tk);
    tv = tv === 'fp16' ? 'f16' : (tv === 'h_q4_0' ? 'q4_0' : tv);
    if (Object.hasOwn(QWEN4_KV_SIDE_KIB_PER_TOK, tk) && Object.hasOwn(QWEN4_KV_SIDE_KIB_PER_TOK, tv)) {
      return [tk, tv];
    }
  }
  const base = Object.hasOwn(QWEN4_KV_SIDE_KIB_PER_TOK, s) ? s : 'f8_e4m3';
  return [base, base];
}

export function stockLlamaKvType(kvType) {
  const s = String(kvType || 'q8_0').trim().toLowerCase();
  if (['auto', 'f8_e4m3', 'fp8', 'fp8_e4m3'].includes(s)) return 'q8_0';
  if (s === 'h_q4_0') return 'q4_0';
  if (s === 'fp16') return 'f16';
  if (s.includes('/')) {
    const [p0, p1] = s.split('/', 2);
    const norm = (x) => (['f8_e4m3', 'fp8', 'fp8_e4m3'].includes(x) ? 'q8_0' : (x === 'h_q4_0' ? 'q4_0' : (x === 'fp16' ? 'f16' : x)));
    const tk = norm(p0.trim());
    const tv = norm(p1.trim());
    if (tk === tv) return ['f16', 'q8_0', 'q4_0'].includes(tk) ? tk : 'q8_0';
    const combo = `${tk}/${tv}`;
    return STOCK_LLAMA_KV_TYPES.has(combo) ? combo : 'q8_0/q4_0';
  }
  return STOCK_LLAMA_KV_TYPES.has(s) ? s : 'q8_0';
}

export function normalizeTesoloV3Kv(kvType) {
  const s = String(kvType || 'h_q4_0').trim().toLowerCase();
  if (['h_q4_0', 'q4_0', 'q8_0/q4_0', 'f8_e4m3', 'fp8', 'fp8_e4m3'].includes(s)) return 'h_q4_0';
  if (s === 'fp16' || s === 'f16') return 'fp16';
  return 'q8_0';
}

export function qwen4KvKibPerTok(kvType) {
  const [tk, tv] = splitKvType(kvType);
  return QWEN4_KV_SIDE_KIB_PER_TOK[tk] + QWEN4_KV_SIDE_KIB_PER_TOK[tv];
}

export function qwen4QsaIdxKibPerTok(kvType, { stock = false } = {}) {
  const [tk] = splitKvType(kvType);
  const tbl = stock ? QWEN4_STOCK_IDX_KIB_PER_TOK : QWEN4_IDX_KIB_PER_TOK_CANON;
  return tbl[tk];
}

export function qwen4MtpKvKibPerTok(draftKvType = 'f16') {
  return 0.1 * (qwen4KvKibPerTok(draftKvType) + qwen4QsaIdxKibPerTok(draftKvType));
}

function prefillBatchesCanon(cardId, ctx, slots) {
  const tgt = String(cardId || '').trim().toLowerCase();
  const slotsN = Math.max(1, Math.trunc(Number(slots) || 1));
  const ctxN = Math.max(1, Math.trunc(Number(ctx) || 1));
  const largeGpu = ['a100', 'h100', 'g4', 'rental-h100', 'rental-rtx6000', 'rental-h200', 'rental-b200', 'rental-b300'].includes(tgt) && slotsN <= 2;
  let batch = largeGpu ? 4096 : 2048;
  let ubatch = largeGpu ? 2048 : 512;
  while (ubatch > 8 && ctxN * ubatch > 262144 * 1024) ubatch = Math.floor(ubatch / 2);
  if (ctxN > 262144 || ctxN * ubatch > 262144 * 512) batch = Math.min(batch, Math.max(slotsN, 4 * ubatch));
  return [batch, ubatch];
}

function qwen4TgtNSeq(cardId, slots, { vramCapGib = 0, includeMtp = true } = {}) {
  const slotsN = Math.max(1, Math.trunc(Number(slots) || 1));
  if (!includeMtp || slotsN < 2) return slotsN;
  const tgt = String(cardId || '').trim().toLowerCase();
  const extra = (['a100-40', 'a100', 'g4', 'h100'].includes(tgt) || vramCapGib >= 36.0) ? 2 : 1;
  return slotsN + extra;
}

function qwen4QsaComputeGib(ctx, nSeq, ubatch) {
  const ctxN = Math.max(0, Math.trunc(Number(ctx) || 0));
  const seqN = Math.max(1, Math.trunc(Number(nSeq) || 1));
  const ub = Math.max(8, Math.trunc(Number(ubatch) || 8));
  if (ctxN <= 0) return 0.0;
  const phase1 = (655.0 + 0.5 * ub) * ctxN * seqN;
  const phase2 = (143.0 + 1.5 * ub) * ctxN * seqN + 2.0 * ctxN * ub;
  return Math.max(phase1, phase2) / (1024.0 ** 3);
}

function qwen4DraftVramGib(ctx, slots = 1, { draftKvType = 'f16', draftUbatch = 64 } = {}) {
  const ctxN = Math.max(0, Math.trunc(Number(ctx) || 0));
  const slotsN = Math.max(1, Math.trunc(Number(slots) || 1));
  if (ctxN <= 0) return 0.0;
  const kvGib = (ctxN * qwen4MtpKvKibPerTok(draftKvType)) / (1024.0 * 1024.0);
  const computeGib = qwen4QsaComputeGib(ctxN, slotsN, draftUbatch);
  return kvGib + computeGib;
}

function longContextWorkspaceGibCanon(cardId, ctx, slots, { vramCapGib = 0, includeMtp = true, isFlashNext = false } = {}) {
  const tgt = String(cardId || '').trim().toLowerCase();
  if (tgt === 'desktop') return 0.0;
  if (isFlashNext) {
    if (ctx <= 262144) return 0.0;
    const [, ubatch] = prefillBatchesCanon(tgt, ctx, slots);
    const graphBytes = (ctx - 262144) * (2304 + 8 * ubatch);
    const extendedBytes = Math.max(0, ctx - 1048576) * 2048;
    return (graphBytes + extendedBytes) / (1024.0 ** 3);
  }
  const [, ubatch] = prefillBatchesCanon(tgt, ctx, slots);
  const nSeqTgt = qwen4TgtNSeq(tgt, slots, { vramCapGib, includeMtp });
  return qwen4QsaComputeGib(ctx, nSeqTgt, ubatch);
}

function offloadedMoeLayerSet(extraOt = '', nLayers = 40) {
  const s = String(extraOt || '').trim();
  if (!s || !s.toUpperCase().includes('=CPU')) return new Set();
  const layers = new Set();
  for (const partRaw of s.split(',')) {
    const part = partRaw.trim();
    if (!part.toUpperCase().includes('=CPU')) continue;
    const pat = part.split('=', 1)[0].trim();
    if (!pat) continue;
    let rx;
    try { rx = new RegExp(pat); } catch { continue; }
    for (let idx = 0; idx < nLayers; idx += 1) {
      if (rx.test(`blk.${idx}.ffn_gate_exps.weight`) || rx.test(`blk.${idx}.ffn_up_exps.weight`)) layers.add(idx);
    }
  }
  return layers;
}

function colabDynamicCacheRamGib(cardId, ramCapGib, slots, { isFlashNext = false, pleQuant = 'iq4_nl', baseRamGib = 0 } = {}) {
  const tgt = String(cardId || '').trim().toLowerCase();
  const slotsN = Math.max(1, Math.trunc(Number(slots) || 1));
  if (tgt === 'desktop') return slotsN > 1 ? 4.0 : 0.0;
  if (isFlashNext && ['t4', 'l4', 'a100-40'].includes(tgt)) return 0.0;
  const bigCard = ['a100', 'h100', 'g4', 'rental-h100', 'rental-rtx6000', 'rental-h200', 'rental-b200', 'rental-b300'].includes(tgt);
  if (!isFlashNext && !bigCard && slotsN <= 1) return 0.0;
  const freeEst = Math.max(0.0, Number(ramCapGib) - Number(baseRamGib) - 4.0);
  const halfFree = freeEst * 0.50;
  if (isFlashNext) {
    const cap = pleQuant !== 'q8_0' ? 16.0 : 8.0;
    return pyRound(Math.min(cap, halfFree), 2);
  }
  const cap = bigCard ? 80.0 : 16.0;
  const floor = (bigCard && freeEst >= 24.0) ? 16.0 : ((slotsN > 1 && freeEst >= 8.0) ? 4.0 : 0.0);
  return pyRound(Math.max(floor, Math.min(cap, halfFree)), 2);
}

function tesoloV3MemoryPhysics(card, ctx, slots, kvType, { includeLoras = true, gpuHotKvMib = null } = {}) {
  const tgt = String(card.id).trim().toLowerCase();
  const vramCapGib = Number(card.usable_vram_gib);
  const ramCapGib = Number(card.ram_gib);
  const slotsN = Math.max(1, Math.trunc(Number(slots) || 1));
  const ctxN = Math.max(1024, Math.trunc(Number(ctx) || 1024));
  const v3Kv = normalizeTesoloV3Kv(kvType);
  const kvKib = TESOLO_V3_KV_KIB_PER_TOK[v3Kv];
  const totalKvGib = (ctxN * kvKib) / (1024.0 * 1024.0);

  let slabGib; let deltanetGib; let overheadGib; let hotKvGib; let burstGib;
  if (tgt === 'desktop' && vramCapGib <= 16.5) {
    slabGib = includeLoras ? 14.16 : 13.90;
    const gdnPerSlot = (slotsN >= 12 || includeLoras) ? 0.025 : 0.032;
    deltanetGib = pyRound(gdnPerSlot * slotsN, 2);
    overheadGib = includeLoras ? (slotsN >= 12 ? 0.34 : 0.44) : (slotsN >= 12 ? 0.50 : 0.62);
    const fixedVramGib = slabGib + deltanetGib + overheadGib;
    const defaultHotMib = (slotsN >= 12 || includeLoras) ? 64 : 96;
    const effHotMib = (gpuHotKvMib && Number(gpuHotKvMib) > 0) ? Math.min(defaultHotMib, Math.trunc(Number(gpuHotKvMib))) : defaultHotMib;
    hotKvGib = Math.min(totalKvGib, effHotMib / 1024.0);
    burstGib = 0.08;
    const coldKvGib = Math.max(0.0, totalKvGib - hotKvGib);
    const hotRatio = totalKvGib <= 1e-6 ? 1.0 : Math.max(0.0, Math.min(1.0, hotKvGib / totalKvGib));
    const steadyVramGib = pyRound(fixedVramGib + hotKvGib, 2);
    const maxVramGib = pyRound(steadyVramGib + burstGib, 2);
    const pleRamGib = 11.0;
    const prefixCacheGib = ramCapGib <= 36.0 ? 1.0 : pyRound(Math.min(48.0, Math.max(2.0, (ramCapGib - 18.0 - coldKvGib) * 0.35)), 1);
    const hostRamGib = pyRound(2.8 + pleRamGib + coldKvGib + prefixCacheGib, 1);
    return {
      kv_type: v3Kv, slab_gib: pyRound(slabGib, 2), deltanet_gib: deltanetGib, overhead_gib: overheadGib, burst_gib: burstGib,
      total_kv_gib: pyRound(totalKvGib, 2), gpu_hot_kv_gib: pyRound(hotKvGib, 2), gpu_hot_kv_mib: Math.trunc(pyRound(hotKvGib * 1024.0, 0)),
      cold_kv_gib: pyRound(coldKvGib, 2), hot_ratio: pyRound(hotRatio, 3), spills_to_cpu: coldKvGib > 0.05,
      steady_vram_gib: steadyVramGib, max_vram_gib: maxVramGib, ple_ram_gib: pleRamGib, prefix_cache_gib: prefixCacheGib,
      host_ram_gib: hostRamGib, arch_supported: Boolean(card.tesolo_v3_supported),
    };
  }
  slabGib = includeLoras ? 14.65 : 14.38;
  deltanetGib = pyRound(0.032 * slotsN, 2);
  overheadGib = pyRound(0.10 + 0.005 * Math.min(slotsN, 32), 2);
  const fixedVramGib = slabGib + deltanetGib + overheadGib;
  if (gpuHotKvMib && Number(gpuHotKvMib) > 0) {
    hotKvGib = Math.min(totalKvGib, Math.trunc(Number(gpuHotKvMib)) / 1024.0);
  } else {
    const availForKv = Math.max(0.11, vramCapGib - fixedVramGib - 1.50);
    hotKvGib = Math.min(totalKvGib, availForKv);
  }
  burstGib = 0.35;
  const coldKvGib = Math.max(0.0, totalKvGib - hotKvGib);
  const hotRatio = totalKvGib <= 1e-6 ? 1.0 : Math.max(0.0, Math.min(1.0, hotKvGib / totalKvGib));
  const steadyVramGib = pyRound(fixedVramGib + hotKvGib, 2);
  const maxVramGib = pyRound(steadyVramGib + burstGib, 2);
  const pleRamGib = 11.0;
  const prefixCacheGib = (tgt === 'desktop' && ramCapGib <= 36.0)
    ? 1.0
    : pyRound(Math.min(48.0, Math.max(2.0, (ramCapGib - 18.0 - coldKvGib) * 0.35)), 1);
  const hostRamGib = pyRound(2.8 + pleRamGib + coldKvGib + prefixCacheGib, 1);
  return {
    kv_type: v3Kv, slab_gib: pyRound(slabGib, 2), deltanet_gib: deltanetGib, overhead_gib: overheadGib, burst_gib: burstGib,
    total_kv_gib: pyRound(totalKvGib, 2), gpu_hot_kv_gib: pyRound(hotKvGib, 2), gpu_hot_kv_mib: Math.trunc(pyRound(hotKvGib * 1024.0, 0)),
    cold_kv_gib: pyRound(coldKvGib, 2), hot_ratio: pyRound(hotRatio, 3), spills_to_cpu: coldKvGib > 0.05,
    steady_vram_gib: steadyVramGib, max_vram_gib: maxVramGib, ple_ram_gib: pleRamGib, prefix_cache_gib: prefixCacheGib,
    host_ram_gib: hostRamGib, arch_supported: Boolean(card.tesolo_v3_supported),
  };
}

function moeOffloadPlanDs41(quantId, vramCap, vramKv, vramOvh, engram = 'auto') {
  const q = DEEPSEEK41_QUANTS[quantId];
  if (!q || engram === 'gpu') return null;
  const vramF = Number(vramCap);
  if (vramF < 78.0 || vramF >= Number(q.full_gpu_thresh_gib)) return null;
  const denseGib = Number(q.dense_gib);
  const moeGib = Number(q.moe_gib);
  const nLayers = 40;
  const safety = Math.max(8.5, vramF * 0.09);
  const remBase = vramF - safety - (denseGib + vramKv + vramOvh);
  const cacheMib = remBase >= 12.0 ? 4096 : (remBase >= 6.0 ? 2048 : 0);
  const availMoe = remBase - (cacheMib / 1024.0);
  const layerBudget = (moeGib / nLayers) * 1.05;
  const gpuLayers = availMoe > 0 ? Math.max(0, Math.min(nLayers - 1, Math.floor(availMoe / layerBudget))) : 0;
  const nCpuMoe = nLayers - gpuLayers;
  const gpuMoeGib = (gpuLayers / nLayers) * moeGib;
  const cpuMoeGib = moeGib - gpuMoeGib;
  return {
    n_cpu_moe: nCpuMoe,
    gpu_layers: gpuLayers,
    n_layers: nLayers,
    moe_cache_mib: cacheMib,
    vram_weights: pyRound(denseGib + gpuMoeGib + (cacheMib / 1024.0), 2),
    ram_used: pyRound(cpuMoeGib + Number(q.engram_hot_ram_gib) + 12.0, 1),
    cpu_moe_gib: pyRound(cpuMoeGib, 2),
  };
}

function estimateStockLlamaThroughput(cardId, bwGbs, activeGb, {
  engram, offloadedLayers, useMtp, activeStreams, instSlots, isFlashNext = false, isDeepseek41 = false, moeCacheMib = 0,
}) {
  const tgt = String(cardId || '').trim().toLowerCase();
  const streams = Math.max(1, Math.trunc(Number(activeStreams) || 1));
  const instN = Math.max(1, Math.trunc(Number(instSlots) || 1));

  let baseSolo; let soloMtp;
  if (isDeepseek41) {
    const cpuFrac = (offloadedLayers / 40.0) * ((moeCacheMib >= 2048 || offloadedLayers > 0) ? 0.65 : 1.0);
    const gpuAct = Number(activeGb) * (1.0 - cpuFrac * 0.90);
    const cpuAct = Number(activeGb) * (cpuFrac * 0.90);
    const memMs = (gpuAct * 1000.0) / Math.max(400.0, Number(bwGbs)) + (cpuAct * 1000.0) / 160.0 + 6.5;
    baseSolo = Math.max(12.0, Math.min(95.0, 1000.0 / (3.0 + memMs)));
    soloMtp = 1.0;
  } else if (isFlashNext) {
    const effActive = Number(activeGb) + 1.50;
    const archMap = {
      desktop: 0.34, t4: 0.22, l4: 0.26, 'vast-l4': 0.26, 'a100-40': 0.20,
      a100: 0.20, g4: 0.30, h100: 0.30, 'rental-h100': 0.30,
      'rental-rtx6000': 0.30, 'rental-h200': 0.31, 'rental-b200': 0.32, 'rental-b300': 0.32,
    };
    const archEff = archMap[tgt] ?? 0.27;
    const otMult = offloadedLayers > 0 ? (1.0 / (1.0 + 0.125 * offloadedLayers)) : 1.0;
    baseSolo = Math.max(offloadedLayers > 0 ? 5.0 : 15.0, (Number(bwGbs) / effActive) * archEff * 0.82 * otMult);
    const mtpMap = {
      desktop: 1.30, t4: 1.25, l4: 1.30, 'a100-40': 1.35, a100: 1.38,
      g4: 1.40, h100: 1.45, 'rental-h100': 1.45, 'rental-h200': 1.48,
    };
    soloMtp = useMtp ? (mtpMap[tgt] ?? 1.35) : 1.0;
  } else {
    const effActive = Number(activeGb) + 0.85;
    const archMap = {
      desktop: 0.44, t4: 0.27, l4: 0.31, 'vast-l4': 0.31, 'a100-40': 0.22,
      a100: 0.22, g4: 0.33, h100: 0.33, 'rental-h100': 0.33,
      'rental-rtx6000': 0.33, 'rental-l40s': 0.31, 'vast-rtx4090': 0.33,
      'vast-rtx5090': 0.36, 'rental-h200': 0.33, 'rental-b200': 0.34, 'rental-b300': 0.34,
    };
    const archEff = archMap[tgt] ?? 0.29;
    const engramPen = engram === 'cpu' ? 0.86 : 1.0;
    const otMult = offloadedLayers > 0 ? (1.0 / (1.0 + 0.125 * offloadedLayers)) : 1.0;
    baseSolo = Math.max(14.0, (Number(bwGbs) / effActive) * archEff * engramPen * otMult);
    const mtpMap = {
      desktop: 1.42, t4: 1.28, l4: 1.36, 'a100-40': 1.44, a100: 1.44,
      g4: 1.48, h100: 1.52, 'rental-h100': 1.52, 'rental-h200': 1.52,
    };
    soloMtp = useMtp ? (mtpMap[tgt] ?? 1.40) : 1.0;
  }

  const rawSolo = baseSolo * soloMtp;
  const soloCap = isFlashNext ? 420.0 : 580.0;
  const soloTps = Math.max(5, Math.trunc(pyRound(rawSolo / Math.sqrt(1.0 + ((rawSolo / soloCap) ** 2)), 0)));
  const effBaseSolo = soloTps / Math.max(1.0, soloMtp);
  const aggForN = (n) => {
    if (n <= 1) return soloTps;
    let baseMult;
    if (engram === 'cpu' || isFlashNext || isDeepseek41) {
      const climb = 1.0 + 0.42 * (1.0 - (0.72 ** (n - 1)));
      const pen = n <= 8 ? 1.0 : Math.max(0.84, 1.0 - 0.018 * (n - 8));
      baseMult = climb * pen;
    } else {
      const climb = 1.0 + 1.55 * (1.0 - (0.70 ** (n - 1)));
      const pen = n <= 8 ? 1.0 : Math.max(0.78, 1.0 - 0.024 * (n - 8));
      baseMult = climb * pen;
    }
    const concMtp = soloMtp > 1.0 ? (1.0 + (soloMtp - 1.0) * Math.max(0.18, 1.0 / (1.0 + 0.28 * (n - 1)))) : 1.0;
    return Math.max(5, Math.trunc(pyRound(effBaseSolo * baseMult * concMtp, 0)));
  };

  const aggTps = aggForN(streams);
  let peakAggTps = soloTps;
  for (let k = 1; k <= Math.min(streams, 9); k += 1) peakAggTps = Math.max(peakAggTps, aggForN(k));
  const perAgentTps = Math.max(3, Math.trunc(pyRound(aggTps / streams, 0)));
  const aggInstTps = aggForN(instN);
  const concurrentInstTps = Math.max(3, Math.trunc(pyRound(aggInstTps / instN, 0)));
  return {
    solo_tps: soloTps,
    agg_tps: aggTps,
    peak_agg_tps: peakAggTps,
    per_agent_tps: perAgentTps,
    concurrent_inst_tps: concurrentInstTps,
    agg_drops_from_peak: Boolean(streams > 8 && aggTps < peakAggTps),
  };
}

function estimateTesoloV3Throughput(cardId, bwGbs, { activeStreams, instSlots, hotRatio }) {
  const tgt = String(cardId || '').trim().toLowerCase();
  const streams = Math.max(1, Math.trunc(Number(activeStreams) || 1));
  const instN = Math.max(1, Math.trunc(Number(instSlots) || 1));
  const bwMap = {
    desktop: 1.00, l4: 0.58, 'vast-l4': 0.58, g4: 2.55, 'rental-rtx6000': 2.55,
    'vast-rtx4090': 1.65, 'local-24g': 1.65, 'vast-rtx5090': 2.55, 'local-32g': 2.55,
    'rental-l40s': 1.45, 'local-48g': 1.45,
  };
  const bwScale = bwMap[tgt] ?? Math.max(0.45, Math.min(2.60, Number(bwGbs) / 448.0 * 0.70));
  const gpuHotAgg = (n) => {
    if (n <= 1) return 135.0 * bwScale;
    if (n <= 4) return (135.0 + (380.0 - 135.0) * ((n - 1) / 3.0)) * bwScale;
    if (n <= 8) return (380.0 + (620.0 - 380.0) * ((n - 4) / 4.0)) * bwScale;
    if (n <= 16) return (620.0 + (830.0 - 620.0) * ((n - 8) / 8.0)) * bwScale;
    return (830.0 + 20.0 * Math.min(n - 16, 16)) * bwScale;
  };
  let soloMult; let spillMult;
  if (hotRatio >= 0.85) { soloMult = 1.0; spillMult = 1.0; }
  else if (tgt === 'desktop') { soloMult = 1.0; spillMult = 0.72 + 0.28 * (Math.max(0.0, hotRatio) / 0.85); }
  else if (hotRatio >= 0.35) {
    soloMult = 0.85 + 0.15 * ((hotRatio - 0.35) / 0.50);
    spillMult = 0.72 + 0.28 * ((hotRatio - 0.35) / 0.50);
  } else { soloMult = 0.85; spillMult = 0.72; }
  const soloTps = Math.max(10, Math.trunc(pyRound(gpuHotAgg(1) * soloMult, 0)));
  const aggTps = Math.max(10, Math.trunc(pyRound(gpuHotAgg(streams) * (streams === 1 ? soloMult : spillMult), 0)));
  const perAgentTps = Math.max(5, Math.trunc(pyRound(aggTps / streams, 0)));
  const aggInstTps = Math.max(10, Math.trunc(pyRound(gpuHotAgg(instN) * (instN === 1 ? soloMult : spillMult), 0)));
  const concurrentInstTps = Math.max(5, Math.trunc(pyRound(aggInstTps / instN, 0)));
  return {
    solo_tps: soloTps, agg_tps: aggTps, peak_agg_tps: aggTps, per_agent_tps: perAgentTps,
    concurrent_inst_tps: concurrentInstTps, spills_to_cpu: hotRatio < 0.85, agg_drops_from_peak: false,
  };
}

function estimateDesktopQwen4Vram(quant, engram, ctx, slots, kvType, {
  extraOt = '', idxKvType = null, mtpKvType = DESKTOP_DEFAULT_MTP_KV_TYPE,
  batch = 2048, ubatch = 512, tightRs = false, includeMtp = true,
} = {}) {
  const effCtx = (quant === 'UD-IQ2_XS' && kvType === 'f8_e4m3' && !String(extraOt || '').trim())
    ? Math.min(Math.trunc(ctx), 118784)
    : Math.trunc(ctx);
  const slotsN = Math.max(1, Math.trunc(slots));
  const q = QWEN4_QUANTS[quant];
  const layout = DESKTOP_QWEN4_GGUF_MIB[quant];
  let offMib; let coreVramMib;
  if (layout) {
    const offSet = offloadedMoeLayerSet(extraOt, 40);
    offMib = 0;
    for (const i of offSet) offMib += Number(layout.experts[i]);
    coreVramMib = Math.max(0.0, Number(layout.total) - Number(layout.token_embd) - offMib);
  } else {
    const offN = offloadedMoeLayerSet(extraOt, 40).size;
    const tailMult = quant.startsWith('UD-') ? 1.12 : 0.90;
    offMib = offN > 0 ? Number(q.core_gib) * 1024.0 * (offN / 40.0) * tailMult : 0.0;
    coreVramMib = Math.max(0.0, Number(q.core_gib) * 1024.0 - offMib);
  }
  const engramVramMib = String(engram) === 'gpu' ? Number(q.engram_gib) * 1024.0 : 0.0;
  const kvMib = (effCtx * qwen4KvKibPerTok(kvType)) / 1024.0;
  const effIdxKv = idxKvType ? String(idxKvType).trim().toLowerCase() : kvType;
  const qsaIdxMib = (effCtx * qwen4QsaIdxKibPerTok(effIdxKv)) / 1024.0;
  const mtpKvMib = includeMtp ? (effCtx * qwen4MtpKvKibPerTok(mtpKvType)) / 1024.0 : 0.0;
  const ub = Math.max(64, Math.trunc(Number(ubatch) || 512));
  const bVal = Math.max(64, Math.trunc(Number(batch) || 2048));
  let computePerTokMib; let ubAdjMib;
  if (ub <= 128) { computePerTokMib = 0.00400; ubAdjMib = 28.0; }
  else if (ub <= 256) { computePerTokMib = 0.00520; ubAdjMib = 32.0; }
  else { computePerTokMib = DESKTOP_QWEN4_COMPUTE_PER_TOK_MIB; ubAdjMib = 0.0; }
  const bSaveMib = bVal <= 256 ? 56.0 : 0.0;
  const tightSaveMib = (tightRs && slotsN === 2) ? 45.0 : 0.0;
  const deltanetMib = slotsN * 61.44;
  const nonKvSteadyMib = Math.max(
    256.0,
    DESKTOP_QWEN4_FIXED_BASE_MIB + ubAdjMib + computePerTokMib * effCtx + DESKTOP_QWEN4_PER_SLOT_MIB * slotsN - tightSaveMib - bSaveMib,
  );
  const overheadMib = Math.max(256.0, nonKvSteadyMib - deltanetMib);
  const peakBurstMib = DESKTOP_QWEN4_PEAK_BURST_BASE_MIB + DESKTOP_QWEN4_PEAK_BURST_PER_SLOT_MIB * slotsN;
  const steadyMib = coreVramMib + engramVramMib + kvMib + qsaIdxMib + mtpKvMib + deltanetMib + overheadMib;
  const maxMib = steadyMib + peakBurstMib;
  return {
    effective_pool: effCtx,
    weights_gib: pyRound((coreVramMib + engramVramMib) / 1024.0, 2),
    offload_ram_gib: pyRound(offMib / 1024.0, 2),
    kv_gib: pyRound(kvMib / 1024.0, 2),
    qsa_indexer_gib: pyRound(qsaIdxMib / 1024.0, 2),
    mtp_vram_gib: pyRound(mtpKvMib / 1024.0, 2),
    deltanet_gib: pyRound(deltanetMib / 1024.0, 2),
    overhead_gib: pyRound(overheadMib / 1024.0, 2),
    peak_burst_gib: pyRound(peakBurstMib / 1024.0, 2),
    steady_vram_gib: pyRound(steadyMib / 1024.0, 2),
    max_vram_gib: pyRound(maxMib / 1024.0, 2),
  };
}

export function evaluateCanonicalConfig(card, model, settings = {}, opts = {}) {
  const {
    vramGb = null, ramGb = null, bwGbs = null, gpuLabel = '', vendor = '',
    minutesVal = null, tier = 'on_demand', evict30dPct = -1.0,
    fileBytes = null, missingFiles = null, presetId = null, _skipTeqAdvisory = false,
  } = opts;

  let c = (card && typeof card === 'object')
    ? { ...card }
    : resolveCanonicalCard(card, { gpuLabel, vramGb, ramGb, bwGbs, vendor });
  if (card && typeof card === 'object') {
    if (vramGb != null && Number(vramGb) > 0) {
      c = resolveCanonicalCard(c.id, {
        gpuLabel: gpuLabel || c.name || '', vramGb,
        ramGb: ramGb ?? c.ram_gib, bwGbs: bwGbs ?? c.bw_gbs, vendor: vendor || c.vendor || '',
      });
    } else if (ramGb != null && Number(ramGb) > 0) {
      c.ram_gib = pyRound(Number(ramGb), 1);
    }
  }

  const m = resolveCanonicalModel(model);
  const cfg = { ...(settings || {}) };
  const cardId = String(c.id).toLowerCase();
  const vramCap = Number(c.usable_vram_gib);
  const ramCap = Number(c.ram_gib);
  const bw = Number(c.bw_gbs);
  const isCloud = Boolean(c.is_cloud ?? true);

  const instSlots = Math.max(1, Math.trunc(Number(cfg.instance_slots ?? cfg.instanceSlots ?? 1) || 1));
  const subagents = Math.max(0, Math.trunc(Number(cfg.subagents ?? 0) || 0));
  const depthRaw = String(cfg.depth ?? '1').trim();
  const depthInt = /^\d+$/.test(depthRaw) ? Number(depthRaw) : 1;
  const ctx = Math.max(1024, Math.trunc(Number(cfg.ctx ?? cfg.context ?? 65536) || 65536));
  const perInstCtx = Math.trunc(Number(cfg.per_instance_ctx ?? cfg.perInstanceCtx ?? ctx) || ctx);
  const kvPool = Math.trunc(Number(cfg.kv_pool ?? cfg.kvPool ?? 0) || 0);
  const slots = Math.max(1, Math.trunc(Number(cfg.slots ?? Math.max(instSlots, instSlots * (1 + subagents))) || 1));
  const outputLimit = Math.max(1, Math.trunc(Number(cfg.output_limit ?? cfg.outputLimit ?? Math.min(CANONICAL_DEFAULTS.outputLimitDefault, Math.max(1024, Math.floor(ctx / 4)))) || 8192));
  const idleRaw = cfg.idle_timeout ?? cfg.idleTimeout;
  const idleTimeout = idleRaw != null ? Math.trunc(Number(idleRaw)) : Math.trunc(Number(c.default_idle_min ?? (isCloud ? CANONICAL_DEFAULTS.cloudIdleTimeoutMin : 0)));
  const parentComp = Math.trunc(Number(cfg.parent_comp ?? cfg.parentComp ?? Math.trunc(perInstCtx * 0.80)) || 0);
  const childComp = subagents === 0 ? 0 : Math.trunc(Number(cfg.child_comp ?? cfg.childComp ?? Math.max(8192, Math.floor(perInstCtx / 4))) || 0);
  const extraOt = String(cfg.extra_ot ?? cfg.extraOt ?? '');
  const engramRaw = String(cfg.engram ?? 'auto').trim().toLowerCase();
  let useMtp = Boolean(cfg.use_mtp ?? cfg.useMtp ?? true);

  let known; let engine; let wGib; let kvType; let effPool; let kvGib; let ovhGib; let steadyVram; let burstVram; let peakVram;
  let hostRam; let activeGb; let baseQ; let quantLbl; let sizeGb; let setupMin; let nativeCtx; let effEngram;
  let offloaded = 0; let totalLayers = 40; let qsaIdxGib = 0; let mtpVramGib = 0; let deltanetGib = 0; let cacheRamGib = 0;
  let v3Phys = null; let offloadDs41 = null; let vramMinBoot = 0; let isQwen4 = false; let isFn = false; let isDs41 = false;
  let pleQualDelta = 0.0;

  if (!m) {
    engine = String(cfg.inference_engine || cfg.engine || 'ollama').trim().toLowerCase();
    wGib = (fileBytes && Number(fileBytes) > 0) ? pyRound(Number(fileBytes) / (1024.0 ** 3), 2) : 0.0;
    known = wGib > 0.0;
    kvType = String(cfg.kv_type || cfg.kvType || 'auto').trim().toLowerCase();
    const kvKib = 96.0 * (KV_SCALE[kvType] ?? 1.0);
    effPool = (engine === 'llamacpp' && kvPool > 0) ? Math.max(ctx, kvPool) : (engine === 'llamacpp' ? ctx : Math.max(slots * ctx, kvPool));
    kvGib = known ? pyRound((effPool * kvKib) / (1024.0 * 1024.0), 2) : 0.0;
    ovhGib = known ? pyRound(3.0 + 0.35 * Math.max(0, slots - 1), 2) : 0.0;
    steadyVram = pyRound(wGib + kvGib + ovhGib, 2);
    burstVram = known ? 0.25 : 0.0;
    peakVram = pyRound(steadyVram + burstVram, 2);
    hostRam = pyRound(known ? 12.0 : 0.0, 1);
    activeGb = known ? Math.max(2.0, wGib) : 8.0;
    baseQ = 98.0;
    quantLbl = 'GGUF [file]';
    sizeGb = known ? pyRound(Number(fileBytes) / 1e9, 1) : 0.0;
    setupMin = known ? Math.max(1, Math.trunc(sizeGb / 25.0) + 1) : 1;
    nativeCtx = 131072;
    effEngram = 'cpu';
    vramMinBoot = known ? pyRound(wGib + (ctx * kvKib) / (1024.0 * 1024.0) + ovhGib, 2) : 0.0;
  } else if (m.kind === 'family') {
    known = true;
    const mid = m.id;
    isQwen4 = Boolean(m.is_qwen4);
    isFn = mid === 'qwen3.8-flash-next';
    isDs41 = mid === 'deepseek-v4.1-flash';
    nativeCtx = Math.trunc(Number(m.native_ctx));
    totalLayers = Math.trunc(Number(m.n_layers));
    let rawEng = String(cfg.inference_engine || cfg.engine || '').trim().toLowerCase();
    if (rawEng === 'llama.cpp' || rawEng === 'llama-cpp') rawEng = 'gguf';
    else if (rawEng === 'v3') rawEng = 'tesolo-v3';
    if (['gguf', 'llamacpp', 'tesolo-v3', 'ollama', 'vllm'].includes(rawEng)) {
      engine = rawEng;
    } else {
      engine = m.default_engine;
    }
    const isV3 = engine === 'tesolo-v3';
    const rawKv = String(cfg.kv_type || cfg.kvType || (isV3 ? 'h_q4_0' : 'q8_0')).trim().toLowerCase();
    kvType = isV3 ? normalizeTesoloV3Kv(rawKv) : (engine === 'gguf' ? stockLlamaKvType(rawKv) : rawKv);
    if (engine === 'ollama' || engine === 'vllm') {
      effPool = kvPool > 0 ? Math.max(slots * ctx, kvPool) : slots * ctx;
    } else {
      effPool = kvPool > 0 ? Math.max(ctx, kvPool) : ctx;
    }

    const qTbl = isDs41 ? DEEPSEEK41_QUANTS : (isFn ? FLASH_NEXT_QUANTS : QWEN4_QUANTS);
    const defaultQ = isV3 ? 'TEQ1-ACTIVE' : (isDs41 ? 'UD-IQ1_S' : 'UD-IQ4_XS');
    quantLbl = String(cfg.quant || defaultQ);
    if (!qTbl[quantLbl]) quantLbl = defaultQ;
    const q = qTbl[quantLbl];
    activeGb = Number(q.active_gb);
    baseQ = Number(q.quality_pct);
    sizeGb = pyRound(Number(q.core_gib) + Number(q.engram_gib), 1);
    setupMin = Math.max(1, Math.trunc(sizeGb / 30.0) + 1);
    let pleQuant = String(cfg.ple_quant || cfg.pleQuant || (isFn ? 'iq4_nl' : '')).trim().toLowerCase();
    if (isFn && !FLASH_NEXT_PLE_QUANTS[pleQuant]) pleQuant = 'iq4_nl';
    const pleInfo = isFn ? FLASH_NEXT_PLE_QUANTS[pleQuant] : null;
    pleQualDelta = pleInfo ? Number(pleInfo.quality_delta) : 0.0;
    effEngram = (isFn || isDs41 || isV3) ? 'cpu' : (engramRaw === 'gpu' ? 'gpu' : 'cpu');
    offloaded = (isV3 || engine === 'ollama' || engine === 'vllm') ? 0 : offloadedMoeLayerSet(extraOt, totalLayers).size;

    if (engine === 'ollama' || engine === 'vllm') {
      const engramVram = (effEngram === 'gpu' && isQwen4) ? Number(q.engram_gib) : 0.0;
      const engramRam = engramVram > 0 ? 0.0 : Number(pleInfo ? pleInfo.ram_gib : q.engram_gib);
      wGib = pyRound(Number(q.core_gib) + engramVram, 2);
      let singleKvGib;
      if (isQwen4) {
        const effKvKey = kvType === 'auto' ? 'f16' : kvType;
        kvGib = pyRound((effPool * qwen4KvKibPerTok(effKvKey)) / (1024.0 * 1024.0), 2);
        qsaIdxGib = pyRound((effPool * qwen4QsaIdxKibPerTok(effKvKey)) / (1024.0 * 1024.0), 2);
        singleKvGib = pyRound((ctx * (qwen4KvKibPerTok(effKvKey) + qwen4QsaIdxKibPerTok(effKvKey))) / (1024.0 * 1024.0), 2);
      } else if (isFn) {
        const kvKib = FLASH_NEXT_KV_KIB[kvType] ?? FLASH_NEXT_KV_KIB.q8_0;
        kvGib = pyRound((effPool * kvKib) / (1024.0 * 1024.0), 2);
        qsaIdxGib = pyRound(0.75 * (effPool / 262144.0), 2);
        singleKvGib = pyRound((ctx * kvKib) / (1024.0 * 1024.0) + 0.75 * (ctx / 262144.0), 2);
      } else {
        const kvKib = DEEPSEEK41_KV_KIB[kvType] ?? DEEPSEEK41_KV_KIB.q8_0;
        kvGib = pyRound((effPool * kvKib) / (1024.0 * 1024.0), 2);
        qsaIdxGib = 0.0;
        singleKvGib = pyRound((ctx * kvKib) / (1024.0 * 1024.0), 2);
      }
      mtpVramGib = 0.0;
      deltanetGib = 0.0;
      const ovhBase = engine === 'vllm' ? 4.5 : 2.5;
      ovhGib = pyRound(ovhBase + 0.35 * Math.max(0, slots - 1), 2);
      burstVram = engine === 'vllm' ? 0.35 : 0.25;
      steadyVram = pyRound(wGib + kvGib + qsaIdxGib + ovhGib, 2);
      peakVram = pyRound(steadyVram + burstVram, 2);
      vramMinBoot = pyRound(wGib + singleKvGib + ovhGib, 2);
      hostRam = pyRound(2.8 + (isDs41 ? 16.0 : engramRam) + 0.08 * slots, 1);
      useMtp = false;
    } else if (isV3) {
      const rawHot = cfg.gpu_hot_kv_mib ?? cfg.v2_gpu_hot_kv_mib;
      const hotOv = (rawHot != null && /^\d+$/.test(String(rawHot).trim())) ? Number(rawHot) : null;
      v3Phys = tesoloV3MemoryPhysics(c, effPool, slots, kvType, { includeLoras: mid === 'qwen4-35b', gpuHotKvMib: hotOv });
      wGib = v3Phys.slab_gib;
      kvGib = v3Phys.gpu_hot_kv_gib;
      deltanetGib = v3Phys.deltanet_gib;
      ovhGib = v3Phys.overhead_gib;
      burstVram = v3Phys.burst_gib;
      steadyVram = v3Phys.steady_vram_gib;
      peakVram = v3Phys.max_vram_gib;
      hostRam = v3Phys.host_ram_gib;
      vramMinBoot = steadyVram;
    } else if (isDs41) {
      const kvKib = DEEPSEEK41_KV_KIB[kvType] ?? DEEPSEEK41_KV_KIB.q8_0;
      kvGib = pyRound((effPool * kvKib) / (1024.0 * 1024.0), 2);
      ovhGib = pyRound(3.2 + 0.35 * Math.max(0, slots - 1), 2);
      if (offloaded === 0) offloadDs41 = moeOffloadPlanDs41(quantLbl, vramCap, kvGib, ovhGib, effEngram);
      if (offloadDs41) {
        offloaded = offloadDs41.n_cpu_moe;
        wGib = offloadDs41.vram_weights;
        hostRam = offloadDs41.ram_used;
      } else {
        const gpuMoe = Number(q.moe_gib) * (Math.max(0, 40 - offloaded) / 40.0);
        wGib = pyRound(Number(q.dense_gib) + gpuMoe + (offloaded > 0 ? 2.0 : 0.0), 2);
        const offRam = pyRound(Number(q.moe_gib) * (offloaded / 40.0), 2);
        hostRam = pyRound(2.8 + 16.0 + offRam + 0.12 * slots, 1);
      }
      burstVram = 0.25;
      steadyVram = pyRound(wGib + kvGib + ovhGib, 2);
      peakVram = pyRound(steadyVram + burstVram, 2);
      vramMinBoot = steadyVram;
    } else if (isFn) {
      const effUseMtp = Boolean(cfg.use_mtp ?? cfg.useMtp ?? !['desktop', 't4', 'l4', 'vast-l4', 'a100-40'].includes(cardId));
      const effMmapPle = Boolean(cfg.mmap_ple ?? cfg.mmapPle ?? (['desktop', 't4', 'l4', 'vast-l4'].includes(cardId) || ramCap < 48.0));
      const offRam = offloaded > 0 ? pyRound(Number(q.core_gib) * (offloaded / 48.0) * 0.91, 2) : 0.0;
      wGib = pyRound(Math.max(0.5, Number(q.core_gib) - offRam), 2);
      const kvKib = FLASH_NEXT_KV_KIB[kvType] ?? FLASH_NEXT_KV_KIB.q8_0;
      kvGib = pyRound((effPool * kvKib) / (1024.0 * 1024.0), 2);
      qsaIdxGib = pyRound(0.75 * (effPool / 262144.0), 2);
      mtpVramGib = effUseMtp ? 2.60 : 0.0;
      deltanetGib = pyRound(slots * 0.12, 2);
      const wsGib = longContextWorkspaceGibCanon(cardId, effPool, slots, { vramCapGib: vramCap, isFlashNext: true });
      const ovhBase = ['desktop', 't4', 'l4', 'vast-l4'].includes(cardId) ? 1.10 : 1.40;
      ovhGib = pyRound(ovhBase + 0.04 * Math.min(slots, 32) + wsGib, 2);
      burstVram = slots <= 8 ? 0.25 : 0.45;
      steadyVram = pyRound(wGib + kvGib + qsaIdxGib + mtpVramGib + deltanetGib + ovhGib, 2);
      peakVram = pyRound(steadyVram + burstVram, 2);
      const pleRes = effMmapPle ? 0.50 : Number(pleInfo.ram_gib);
      const baseRam = pleRes + offRam + 0.10 * slots;
      cacheRamGib = colabDynamicCacheRamGib(cardId, ramCap, slots, { isFlashNext: true, pleQuant, baseRamGib: baseRam + 2.8 });
      hostRam = pyRound(2.8 + baseRam + cacheRamGib, 1);
      vramMinBoot = steadyVram;
      useMtp = effUseMtp;
    } else if (cardId === 'desktop' && vramCap <= 16.5) {
      const db = estimateDesktopQwen4Vram(quantLbl, effEngram, effPool, slots, kvType, {
        extraOt, idxKvType: cfg.idx_kv_type ?? null,
        mtpKvType: String(cfg.mtp_kv_type || DESKTOP_DEFAULT_MTP_KV_TYPE),
        batch: Number(cfg.batch || 2048), ubatch: Number(cfg.ubatch || 512),
        tightRs: Boolean(cfg.tight_rs), includeMtp: useMtp,
      });
      effPool = Math.trunc(db.effective_pool);
      wGib = db.weights_gib;
      kvGib = db.kv_gib;
      qsaIdxGib = db.qsa_indexer_gib;
      mtpVramGib = db.mtp_vram_gib;
      deltanetGib = db.deltanet_gib;
      ovhGib = db.overhead_gib;
      burstVram = db.peak_burst_gib;
      steadyVram = db.steady_vram_gib;
      peakVram = db.max_vram_gib;
      const engramRam = effEngram === 'gpu' ? 0.0 : Number(q.engram_gib);
      const baseRam = engramRam + db.offload_ram_gib + 0.08 * slots;
      cacheRamGib = colabDynamicCacheRamGib(cardId, ramCap, slots, { baseRamGib: baseRam + 2.8 });
      hostRam = pyRound(2.8 + baseRam + cacheRamGib, 1);
      vramMinBoot = steadyVram;
    } else {
      const offRam = offloaded > 0 ? pyRound(Number(q.core_gib) * 0.88 * (offloaded / 40.0), 2) : 0.0;
      const engramVram = effEngram === 'gpu' ? Number(q.engram_gib) : 0.0;
      const engramRam = effEngram === 'gpu' ? 0.0 : Number(q.engram_gib);
      wGib = pyRound(Math.max(0.5, Number(q.core_gib) - offRam) + engramVram, 2);
      kvGib = pyRound((effPool * qwen4KvKibPerTok(kvType)) / (1024.0 * 1024.0), 2);
      qsaIdxGib = pyRound((effPool * qwen4QsaIdxKibPerTok(kvType)) / (1024.0 * 1024.0), 2);
      const nSeqTgt = qwen4TgtNSeq(cardId, slots, { vramCapGib: vramCap, includeMtp: useMtp });
      deltanetGib = pyRound(nSeqTgt * 0.060, 2);
      const wsGib = longContextWorkspaceGibCanon(cardId, effPool, slots, { vramCapGib: vramCap, includeMtp: useMtp });
      ovhGib = pyRound(0.95 + 0.035 * Math.min(slots, 32) + wsGib, 2);
      burstVram = slots <= 8 ? 0.20 : 0.35;
      mtpVramGib = useMtp ? pyRound(qwen4DraftVramGib(effPool, slots), 2) : 0.0;
      steadyVram = pyRound(wGib + kvGib + qsaIdxGib + mtpVramGib + deltanetGib + ovhGib, 2);
      peakVram = pyRound(steadyVram + burstVram, 2);
      const baseRam = engramRam + offRam + 0.08 * slots;
      cacheRamGib = colabDynamicCacheRamGib(cardId, ramCap, slots, { baseRamGib: baseRam + 2.8 });
      hostRam = pyRound(2.8 + baseRam + cacheRamGib, 1);
      vramMinBoot = steadyVram;
    }
  } else {
    // Rental catalog verified release model
    known = true;
    const mid = m.id;
    isQwen4 = Boolean(m.is_qwen4);
    isFn = mid.startsWith('qwen3.8-flash-next');
    isDs41 = Boolean(m.ds41_quant);
    nativeCtx = Math.trunc(Number(m.native_ctx));
    totalLayers = Math.trunc(Number(m.n_layers));
    let rawEng = String(cfg.inference_engine || cfg.engine || '').trim().toLowerCase();
    if (rawEng === 'gguf' || rawEng === 'llama.cpp' || rawEng === 'llama-cpp') rawEng = 'llamacpp';
    else if (rawEng === 'v3') rawEng = 'tesolo-v3';
    if (['ollama', 'llamacpp', 'vllm'].includes(rawEng) || (rawEng === 'tesolo-v3' && isQwen4)) {
      engine = rawEng;
    } else {
      engine = m.default_engine;
    }
    const rawKv = String(cfg.kv_type || cfg.kvType || (engine === 'tesolo-v3' ? 'h_q4_0' : 'auto')).trim().toLowerCase();
    kvType = engine === 'tesolo-v3' ? normalizeTesoloV3Kv(rawKv) : (Object.hasOwn(KV_SCALE, rawKv) ? rawKv : 'auto');
    quantLbl = engine === 'tesolo-v3' ? 'TEQ1-ACTIVE' : String(m.quant_short);
    activeGb = engine === 'tesolo-v3' ? 1.35 : Number(m.active_gb);
    baseQ = engine === 'tesolo-v3' ? 94.8 : Number(m.quality_pct);
    sizeGb = Number(m.size_gb);
    setupMin = Math.trunc(Number(m.est_setup_min));
    effEngram = (engine === 'llamacpp' && (engramRaw === 'cpu' || engramRaw === 'gpu'))
      ? engramRaw
      : (engine === 'tesolo-v3' ? 'cpu' : 'auto');

    if (engine === 'tesolo-v3' && isQwen4) {
      effPool = kvPool > 0 ? Math.max(ctx, kvPool) : ctx;
      v3Phys = tesoloV3MemoryPhysics(c, effPool, slots, kvType, { includeLoras: false });
      wGib = v3Phys.slab_gib;
      kvGib = v3Phys.gpu_hot_kv_gib;
      deltanetGib = v3Phys.deltanet_gib;
      ovhGib = v3Phys.overhead_gib;
      burstVram = v3Phys.burst_gib;
      steadyVram = v3Phys.steady_vram_gib;
      peakVram = v3Phys.max_vram_gib;
      hostRam = v3Phys.host_ram_gib;
      vramMinBoot = steadyVram;
    } else {
      wGib = Number(m.weight_vram_gib);
      let ramBase = Number(m.host_ram_gib);
      const ovhBase = Number(m.overhead_gib);
      if (engine === 'llamacpp' && effEngram === 'gpu') {
        const engramPreload = Math.max(0.0, ramBase - 16.0);
        wGib += engramPreload;
        ramBase = Math.min(ramBase, 16.0);
      }
      effPool = engine === 'llamacpp'
        ? (kvPool > 0 ? Math.max(ctx, kvPool) : ctx)
        : (kvPool > 0 ? Math.max(slots * ctx, kvPool) : slots * ctx);
      const kvTokens = effPool;
      let singleKvGib;
      if (isQwen4) {
        const effKvKey = kvType === 'auto' ? 'f16' : kvType;
        kvGib = pyRound((kvTokens * qwen4KvKibPerTok(effKvKey)) / (1024.0 * 1024.0), 2);
        qsaIdxGib = pyRound((kvTokens * qwen4QsaIdxKibPerTok(effKvKey)) / (1024.0 * 1024.0), 2);
        singleKvGib = pyRound((ctx * (qwen4KvKibPerTok(effKvKey) + qwen4QsaIdxKibPerTok(effKvKey))) / (1024.0 * 1024.0), 2);
      } else if (m.default_kv_fp8) {
        const effKvKib = kvType === 'f16' ? 64.0 : 32.0;
        kvGib = pyRound((kvTokens * effKvKib) / (1024.0 * 1024.0), 2);
        singleKvGib = pyRound((ctx * effKvKib) / (1024.0 * 1024.0), 2);
      } else {
        const effKvKib = Number(m.base_kv_kib_f16) * (KV_SCALE[kvType] ?? 1.0);
        kvGib = pyRound((kvTokens * effKvKib) / (1024.0 * 1024.0), 2);
        singleKvGib = pyRound((ctx * effKvKib) / (1024.0 * 1024.0), 2);
      }
      const slotScratch = Math.max(0, slots - 1) * (engine === 'llamacpp' ? 1.2 : 0.35);
      ovhGib = pyRound(ovhBase + slotScratch, 2);
      if (isDs41) {
        offloadDs41 = moeOffloadPlanDs41(String(m.ds41_quant), vramCap, kvGib, ovhGib, effEngram);
        if (offloadDs41) {
          offloaded = offloadDs41.n_cpu_moe;
          wGib = offloadDs41.vram_weights;
          ramBase = offloadDs41.ram_used;
        }
      }
      steadyVram = pyRound(wGib + kvGib + qsaIdxGib + ovhGib, 2);
      burstVram = engine === 'vllm' ? 0.35 : (slots <= 8 ? 0.20 : 0.35);
      peakVram = pyRound(steadyVram + burstVram, 2);
      vramMinBoot = pyRound(wGib + singleKvGib + ovhGib, 2);
      hostRam = pyRound(ramBase, 1);
    }
  }

  const effCap = engine === 'vllm' ? pyRound(vramCap * 0.88, 2) : pyRound(vramCap, 2);
  const vramFree = known ? pyRound(effCap - peakVram, 2) : pyRound(effCap, 2);
  const vramPct = (known && effCap > 0) ? pyRound((peakVram / effCap) * 100.0, 1) : 0.0;
  const ramPct = (known && ramCap > 0) ? pyRound((hostRam / ramCap) * 100.0, 1) : 0.0;

  const activeStreams = Math.max(1, instSlots * Math.max(1 + subagents, depthInt));
  let tp;
  if (engine === 'tesolo-v3' && v3Phys) {
    tp = estimateTesoloV3Throughput(cardId, bw, { activeStreams, instSlots, hotRatio: Number(v3Phys.hot_ratio) });
  } else if (engine === 'gguf' || engine === 'llamacpp') {
    tp = estimateStockLlamaThroughput(cardId, bw, activeGb, {
      engram: effEngram, offloadedLayers: offloaded, useMtp: useMtp && !isDs41,
      activeStreams, instSlots, isFlashNext: isFn, isDeepseek41: isDs41,
      moeCacheMib: offloadDs41 ? offloadDs41.moe_cache_mib : 0,
    });
  } else if (engine === 'vllm') {
    const ctxPen = ctx > 32768 ? Math.max(0.68, 1.0 - 0.05 * Math.log2(Math.max(1.0, ctx / 32768.0))) : 1.0;
    const memMs = (activeGb * 1000.0) / Math.max(250.0, bw);
    const soloTps = Math.max(8, Math.min(420, Math.trunc(pyRound((1000.0 / (2.6 + memMs)) * ctxPen, 0))));
    const aggMult = 1.0 + 2.6 * (1.0 - (0.78 ** Math.max(0, activeStreams - 1)));
    const aggTps = Math.max(soloTps, Math.trunc(pyRound(soloTps * aggMult, 0)));
    const instMult = 1.0 + 2.6 * (1.0 - (0.78 ** Math.max(0, instSlots - 1)));
    tp = {
      solo_tps: soloTps, agg_tps: aggTps, peak_agg_tps: aggTps,
      per_agent_tps: Math.max(4, Math.trunc(pyRound(aggTps / activeStreams, 0))),
      concurrent_inst_tps: Math.max(4, Math.trunc(pyRound((soloTps * instMult) / instSlots, 0))),
      agg_drops_from_peak: false,
    };
  } else {
    const ctxPen = ctx > 32768 ? Math.max(0.65, 1.0 - 0.05 * Math.log2(Math.max(1.0, ctx / 32768.0))) : 1.0;
    const memMs = (activeGb * 1000.0) / Math.max(250.0, bw);
    const gpuSolo = Math.max(8.0, Math.min(320.0, (1000.0 / (2.8 + memMs)) * ctxPen));
    let spillMult = 1.0;
    if (known && peakVram > effCap) {
      const spillFrac = Math.min(0.95, (peakVram - effCap) / Math.max(1.0, wGib));
      spillMult = Math.max(0.12, 1.0 / (1.0 + 5.5 * spillFrac));
    }
    const soloTps = Math.max(3, Math.trunc(pyRound(gpuSolo * spillMult, 0)));
    const aggMult = 1.0 + 0.38 * (1.0 - (0.72 ** Math.max(0, activeStreams - 1)));
    const aggTps = Math.max(soloTps, Math.trunc(pyRound(soloTps * aggMult, 0)));
    const instMult = 1.0 + 0.38 * (1.0 - (0.72 ** Math.max(0, instSlots - 1)));
    tp = {
      solo_tps: soloTps, agg_tps: aggTps, peak_agg_tps: aggTps,
      per_agent_tps: Math.max(2, Math.trunc(pyRound(aggTps / activeStreams, 0))),
      concurrent_inst_tps: Math.max(2, Math.trunc(pyRound((soloTps * instMult) / instSlots, 0))),
      agg_drops_from_peak: false,
    };
  }

  let kvQDelta = KV_QUALITY_DELTA[kvType] ?? 0.0;
  if ((kvType === 'q4_0' || kvType === 'h_q4_0') && quantLbl === 'UD-IQ2_XS') kvQDelta = -2.5;
  const qualityPct = pyRound(Math.max(65.0, Math.min(100.0, baseQ + pleQualDelta + kvQDelta)), 1);

  const warnings = [];
  const advisories = [];
  const warn = (code, severity, message, fix = '') => {
    const item = { code, severity, message, detail: message };
    if (fix) { item.fix = fix; item.fixHint = fix; }
    warnings.push(item);
  };
  const adv = (code, message, extra = {}) => advisories.push({ code, message, ...extra });

  let hardBlock = false;
  if (Array.isArray(missingFiles) && missingFiles.length > 0) {
    hardBlock = true;
    warn('MISSING_LAUNCH_FILES', 'hard_block',
      'Missing required model/runtime files: ' + missingFiles.map(String).join('; '),
      'Stage or verify required model files before requesting a GPU.');
  }

  let engineBehavior = 'safe';
  const BLACKWELL_ARCHS = new Set(['sm_100', 'sm_120a', 'sm_120']);
  if (known) {
    if (engine === 'tesolo-v3' && !c.tesolo_v3_supported) {
      warn('TESOLO_V3_ARCH_UNSUPPORTED', 'danger',
        `TESolo v3 requires Ada (sm_89) or Blackwell (sm_120a) silicon; ${c.name} (${c.arch}) is incompatible.`,
        'Switch engine to llama.cpp (GGUF) or pick an L4/L40S/RTX 4090/5090/5060 Ti/G4/RTX PRO 6000 card.');
      engineBehavior = 'likely_oom';
    }
    if (m && m.quant_short === 'NVFP4' && !BLACKWELL_ARCHS.has(String(c.arch || '').toLowerCase())) {
      warn('NON_BLACKWELL_NVFP4', 'danger',
        `Native NVFP4 requires Blackwell (sm_100/sm_120a) Tensor Cores; ${c.name} (${c.arch}) lacks native FP4 hardware.`,
        'Pick a Blackwell GPU (B200/B300/RTX PRO 6000) or switch to the GGUF UD-IQ4_XS release.');
      if (engineBehavior === 'safe') engineBehavior = 'likely_oom';
    }
    if (engine === 'vllm' && vramMinBoot > effCap) {
      const over = pyRound(vramMinBoot - effCap, 1);
      warn('VRAM_OOM_CRASH', 'danger',
        `vLLM startup OOM crash: ~${vramMinBoot.toFixed(1)} GiB needed vs ${effCap.toFixed(1)} GiB usable cap (0.88x ${vramCap.toFixed(0)}G, +${over.toFixed(1)} GiB over).`,
        'Lower context/slots or choose a larger GPU.');
      engineBehavior = 'likely_oom';
    } else if (peakVram > effCap) {
      const over = pyRound(peakVram - effCap, 1);
      if (engine === 'vllm' && over <= Math.max(8.0, effCap * 0.12)) {
        warn('VLLM_KV_QUEUE_PRESSURE', 'warn',
          `vLLM KV pressure: peak ${slots}x${fmtTok(ctx)} (~${peakVram.toFixed(1)} GiB) exceeds ${effCap.toFixed(1)} GiB budget — concurrent turns will queue/preempt.`,
          'Reduce slots or context for zero-queue latency.');
        engineBehavior = 'tight';
      } else if (engine === 'ollama') {
        warn('OLLAMA_CPU_SPILL', 'danger',
          `VRAM overflow — Ollama will spill layers to CPU RAM and run far slower (~${tp.solo_tps} tok/s): ~${peakVram.toFixed(1)} GiB needed vs ${effCap.toFixed(1)} GiB VRAM (+${over.toFixed(1)} GiB over).`,
          'Lower context/slots, use Q8_0/Q4_0 KV, or pick a larger GPU.');
        engineBehavior = 'cpu_spill';
      } else {
        warn('VRAM_OOM_CRASH', 'danger',
          `CUDA OOM crash likely (${engine}): ~${peakVram.toFixed(1)} GiB peak (${steadyVram.toFixed(1)}G steady) vs ${effCap.toFixed(1)} GiB VRAM (+${over.toFixed(1)} GiB over).`,
          'Lower context, quant, or slots, or pick a larger GPU.');
        engineBehavior = 'likely_oom';
      }
    } else {
      const marginDanger = (engine === 'tesolo-v3' && vramCap <= 16.5)
        ? 0.20
        : (vramCap <= 16.5 ? 0.20 : pyRound(Math.max(0.25, Math.min(3.5, vramCap * 0.03)), 2));
      const marginWarn = (engine === 'tesolo-v3' && vramCap <= 16.5)
        ? 0.42
        : pyRound(Math.max(0.45, Math.min(6.5, vramCap * 0.065)), 2);
      if (vramFree < marginDanger) {
        warn('VRAM_TIGHT_CRITICAL', 'danger',
          `Extreme VRAM pressure: only ${vramFree.toFixed(2)} GiB free (${vramPct.toFixed(1)}% full) — prefill or CUDA graph spike may OOM.`,
          'Reduce context or slots for safe headroom.');
        engineBehavior = 'likely_oom';
      } else if (vramFree < marginWarn) {
        warn('VRAM_TIGHT', 'warn',
          `Tight GPU VRAM: ${vramFree.toFixed(2)} GiB free (${vramPct.toFixed(1)}% full) — long prompts or parallel prefill may spike.`,
          'Use compact KV or slightly smaller context for extra margin.');
        engineBehavior = 'tight';
      }
    }

    if (hostRam > ramCap) {
      const overR = pyRound(hostRam - ramCap, 1);
      warn('HOST_RAM_OOM', 'danger',
        `Host RAM overflow: ~${hostRam.toFixed(1)} GiB needed vs ${ramCap.toFixed(1)} GiB host RAM (+${overR.toFixed(1)} GiB over — OS OOM-killer risk).`,
        'Pick a host with more RAM, reduce cold KV/offload, or choose a smaller quant.');
      if (engineBehavior === 'safe') engineBehavior = 'likely_oom';
    } else if (ramPct >= 88.0) {
      warn('HOST_RAM_HIGH', 'warn',
        `High host CPU RAM: ~${hostRam.toFixed(1)}/${ramCap.toFixed(1)} GiB (${Math.round(ramPct)}%) — swap/paging risk under load.`);
    }

    if (engine === 'tesolo-v3' && v3Phys && v3Phys.spills_to_cpu) {
      const sev = v3Phys.hot_ratio < 0.35 ? 'warn' : 'info';
      warn('TESOLO_V3_COLD_KV_SPILL', sev,
        `TESolo v3 paged KV spans GPU (${v3Phys.gpu_hot_kv_gib.toFixed(2)}G hot) + CPU RAM (${v3Phys.cold_kv_gib.toFixed(2)}G cold, ${Math.trunc(pyRound(v3Phys.hot_ratio * 100, 0))}% GPU-hot).`);
      if (engineBehavior === 'safe' && sev === 'warn') engineBehavior = 'cpu_spill';
    }

    if (tp.agg_drops_from_peak) {
      warn('AGG_TPS_DROP', 'warn',
        `Aggregate throughput drops at ${activeStreams} concurrent streams (~${tp.agg_tps} tok/s vs ~${tp.peak_agg_tps} peak at 6–8 streams) due to MoE fanout contention on stock llama.cpp.`,
        'Lower concurrent slots or switch to TESolo v3 (TEQwenQuant) for linear high-slot scaling.');
    }

    if ((engine === 'gguf' || engine === 'llamacpp') && slots > 1 && Math.floor(effPool / slots) < 16384) {
      warn('SHARED_KV_POOL_SPLIT', 'warn',
        `Shared KV pool: ${fmtTok(effPool)} split across ${slots} slots (~${fmtTok(Math.floor(effPool / slots))}/slot).`,
        'Raise KV pool/context or lower concurrent slots.');
    }

    const worstParentCtx = instSlots * parentComp;
    const worstDynCtx = subagents === 0
      ? worstParentCtx
      : Math.max(worstParentCtx, Math.trunc(instSlots * (parentComp + subagents * childComp) * 0.55));
    if (parentComp > effPool) {
      warn('KV_POOL_OVERCOMMIT_SEVERE', 'danger',
        `Parent compaction (${fmtTok(parentComp)}) exceeds total KV pool (${fmtTok(effPool)}).`,
        'Raise KV pool or lower parent compaction threshold.');
    } else if (worstDynCtx > Math.trunc(effPool * 1.25)) {
      warn('KV_POOL_OVERCOMMIT_SEVERE', 'danger',
        `Severe KV pool overcommit: active peak (~${fmtTok(worstDynCtx)}) >> ${fmtTok(effPool)} pool.`,
        'Increase KV pool or reduce subagents/compaction.');
    } else if (worstDynCtx > effPool) {
      warn('KV_POOL_OVERCOMMIT', 'warn',
        `KV pool overcommit: active peak (~${fmtTok(worstDynCtx)}) > ${fmtTok(effPool)} pool.`);
    }

    if (slots < activeStreams) {
      warn('SLOTS_UNDERPROVISIONED', 'warn',
        `Server slots (${slots}) < active streams (${activeStreams}) — extra leads/subagents will queue.`);
    }

    if (ctx > nativeCtx) {
      warn('YARN_EXTRAPOLATION', 'warn',
        `Context ${fmtTok(ctx)} exceeds native ${fmtTok(nativeCtx)} (YaRN x${(ctx / nativeCtx).toFixed(2)}) — long-range recall may degrade.`);
    }

    if ((kvType === 'q4_0' || kvType === 'h_q4_0') && quantLbl === 'UD-IQ2_XS') {
      warn('DOUBLE_EXTREME_QUANT', 'warn',
        'Double extreme quantization (UD-IQ2_XS + Q4 KV) — elevated risk of tool-call JSON or reasoning errors.');
    }

    if (kvType === 'f8_e4m3' && !c.fp8_native) {
      warn('NON_NATIVE_FP8', 'warn',
        `${c.short_name} (${c.arch}) lacks native FP8 Tensor Cores — prefer Q8_0 or Q4_0 KV.`);
    }

    if (minutesVal != null && sizeGb >= 120.0 && minutesVal < setupMin * 3) {
      warn('SHORT_RENTAL_LARGE_DOWNLOAD', 'warn',
        `Short rental (${minutesVal}m) for ~${sizeGb.toFixed(0)} GB download (~${setupMin}-${setupMin + 5}m setup).`);
    }

    if (tier === 'preemptible' && evict30dPct >= 20.0 && sizeGb >= 120.0) {
      warn('SPOT_HIGH_EVICTION', 'warn',
        `High spot eviction (${evict30dPct.toFixed(1)}% 30d) on ~${sizeGb.toFixed(0)} GB model — may be reclaimed during load.`);
    }
  }

  if (outputLimit >= ctx) {
    warn('INVALID_TOKEN_LIMITS', 'danger',
      `Reply token limit (${fmtTok(outputLimit)}) >= Context (${fmtTok(ctx)}) — zero room left for prompt.`,
      'Lower reply limit or raise context.');
  }

  if (isCloud && idleTimeout === 0) {
    adv('IDLE_AUTO_STOP_OFF', 'Idle auto-stop is OFF (default is 15 min) — GPU continues billing until stopped manually.');
  }
  if (offloadDs41 || offloaded > 0) {
    adv('HYBRID_MOE_OFFLOAD', `Hybrid MoE offload active: ${offloaded}/${totalLayers} MoE layers in host RAM.`);
  }

  let teqAdvisory = null;
  if (!_skipTeqAdvisory && isQwen4 && engine !== 'tesolo-v3' && c.tesolo_v3_supported) {
    const teqCtx = Math.min(ctx, 1048576);
    const teqEval = evaluateCanonicalConfig(c, 'qwen4-35b-teq1', {
      ctx: teqCtx,
      slots: Math.max(slots, activeStreams >= 4 ? 8 : slots),
      instance_slots: instSlots,
      subagents,
      kv_type: 'h_q4_0',
      output_limit: Math.min(outputLimit, Math.max(4096, Math.floor(teqCtx / 2))),
      idle_timeout: idleTimeout,
      inference_engine: 'tesolo-v3',
    }, { _skipTeqAdvisory: true });
    const teqFits = (teqEval.fit_level === 'ok' || teqEval.fit_level === 'warn') && !teqEval.hard_block;
    if (teqFits && (['likely_oom', 'cpu_spill', 'tight'].includes(engineBehavior) || teqEval.speed.agg_tps > tp.agg_tps * 1.4)) {
      teqAdvisory = {
        recommended_model: 'qwen4-35b-teq1',
        engine: 'tesolo-v3',
        vram_peak_gib: teqEval.memory.vram_peak_gib,
        vram_cap_gib: teqEval.memory.vram_cap_gib,
        solo_tps: teqEval.speed.solo_tps,
        agg_tps: teqEval.speed.agg_tps,
        fit_level: teqEval.fit_level,
        message: `Fits better as TEQwenQuant (TESolo v3): ~${teqEval.memory.vram_peak_gib.toFixed(1)}/${teqEval.memory.vram_cap_gib.toFixed(1)} GiB VRAM, ~${teqEval.speed.solo_tps} solo / ${teqEval.speed.agg_tps} agg tok/s.`,
      };
      adv('GGUF_FITS_AS_TEQ', teqAdvisory.message, { teq: teqAdvisory });
    }
  }

  let fitLevel; let confirmWord;
  if (hardBlock) {
    fitLevel = 'hard_block';
    engineBehavior = 'hard_block';
    confirmWord = null;
  } else if (warnings.some((w) => w.severity === 'danger')) {
    fitLevel = 'danger';
    confirmWord = isCloud ? 'RENT UNSAFE' : 'CONFIRM OVERRIDE';
  } else if (warnings.some((w) => w.severity === 'warn')) {
    fitLevel = 'warn';
    confirmWord = isCloud ? 'RENT' : 'LAUNCH';
  } else {
    fitLevel = 'ok';
    confirmWord = isCloud ? 'RENT' : 'LAUNCH';
  }

  let headline;
  if (fitLevel === 'hard_block') headline = warnings[0].message;
  else if (fitLevel === 'danger') headline = warnings.find((w) => w.severity === 'danger').message;
  else if (fitLevel === 'warn') headline = warnings.find((w) => w.severity === 'warn').message;
  else headline = `Fits cleanly · ~${peakVram.toFixed(1)}/${effCap.toFixed(1)} GiB VRAM (${vramFree.toFixed(1)}G free)`;

  return {
    card_id: c.id,
    card_name: c.name,
    vendor: c.vendor,
    model: m ? m.id : String(model),
    preset_id: presetId,
    engine,
    quant: quantLbl,
    kv_type: kvType,
    engram: effEngram,
    known,
    hard_block: hardBlock,
    fit_level: fitLevel,
    risk_level: (fitLevel === 'danger' || fitLevel === 'hard_block') ? 'very_likely_crash' : (fitLevel === 'warn' ? 'possible_crash' : 'safe'),
    engine_behavior: engineBehavior,
    confirm_word: confirmWord,
    headline,
    memory: {
      weights_gib: pyRound(wGib, 2),
      kv_gib: pyRound(kvGib, 2),
      qsa_indexer_gib: pyRound(qsaIdxGib, 2),
      mtp_vram_gib: pyRound(mtpVramGib, 2),
      deltanet_gib: pyRound(deltanetGib, 2),
      overhead_gib: pyRound(ovhGib, 2),
      burst_gib: pyRound(burstVram, 2),
      vram_steady_gib: pyRound(steadyVram, 2),
      vram_peak_gib: pyRound(peakVram, 2),
      vram_cap_gib: pyRound(vramCap, 2),
      vram_effective_cap_gib: pyRound(effCap, 2),
      vram_free_gib: pyRound(vramFree, 2),
      vram_pct: vramPct,
      ram_gib: pyRound(hostRam, 1),
      ram_cap_gib: pyRound(ramCap, 1),
      ram_pct: ramPct,
      cache_ram_gib: pyRound(cacheRamGib, 2),
      offloaded_layers: offloaded,
      total_layers: totalLayers,
      n_cpu_moe: offloaded,
      moe_cache_mib: offloadDs41 ? offloadDs41.moe_cache_mib : 0,
      spills_to_cpu: Boolean((v3Phys && v3Phys.spills_to_cpu) || engineBehavior === 'cpu_spill'),
      gpu_hot_kv_gib: v3Phys ? v3Phys.gpu_hot_kv_gib : pyRound(kvGib, 2),
      cold_kv_gib: v3Phys ? v3Phys.cold_kv_gib : 0.0,
    },
    speed: {
      solo_tps: tp.solo_tps,
      agg_tps: tp.agg_tps,
      peak_agg_tps: tp.peak_agg_tps ?? tp.agg_tps,
      per_slot_tps: tp.per_agent_tps,
      per_instance_tps: tp.concurrent_inst_tps,
      agg_drops_from_peak: Boolean(tp.agg_drops_from_peak),
    },
    quality_pct: qualityPct,
    settings: {
      quant: quantLbl,
      inference_engine: engine,
      kv_type: kvType,
      kv_pool: effPool,
      ctx,
      per_instance_ctx: perInstCtx,
      slots,
      instance_slots: instSlots,
      subagents,
      depth: depthRaw,
      parent_comp: parentComp,
      child_comp: childComp,
      output_limit: outputLimit,
      idle_timeout: idleTimeout,
      engram: effEngram,
      extra_ot: extraOt,
      ...(isFn ? { ple_quant: String(cfg.ple_quant || cfg.pleQuant || 'iq4_nl').trim().toLowerCase(), mmap_ple: Boolean(cfg.mmap_ple ?? cfg.mmapPle ?? (['desktop', 't4', 'l4', 'vast-l4'].includes(cardId) || ramCap < 48.0)) } : {}),
      ...(cfg.spawn_depth != null || cfg.spawnDepth != null ? { spawn_depth: Math.trunc(Number(cfg.spawn_depth ?? cfg.spawnDepth)) } : {}),
      use_mtp: useMtp,
    },
    warnings,
    advisories,
    teq_advisory: teqAdvisory,
    missing_files: Array.isArray(missingFiles) ? [...missingFiles] : [],
  };
}

export function getCanonicalPresetsForCardModel(cardId, modelId, opts = {}) {
  const c = resolveCanonicalCard(cardId, opts);
  const m = resolveCanonicalModel(modelId);
  const cid = c.id;
  const mid = m ? m.id : String(modelId || '');
  return CANONICAL_PRESETS_BY_CARD_MODEL[`${cid}:${mid}`] || [];
}

export function resolveCanonicalPreset(presetId) {
  const key = String(presetId || '').trim().toLowerCase();
  return key ? (CANONICAL_PRESET_BY_ID[key] || null) : null;
}
