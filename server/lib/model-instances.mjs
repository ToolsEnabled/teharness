/**
 * model-instances.mjs — Generic local + cloud GPU instance catalog, per-GPU card presets,
 * VRAM/RAM/tok/s/quality estimator, 2-tier crash-risk validator, and optional host-configured
 * runner bridge.
 *
 * Strictly generic (zero personal emails, paths, or host IPs): optional host-specific runner
 * configuration lives outside the repo in `<stateDir>/instance-runner.json` or
 * `TEHARNESS_INSTANCE_RUNNER`.
 */
import fs from 'node:fs';
import { instanceToolMode, validToolMode } from './instance-tools.mjs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  CANONICAL_SCHEMA_VERSION,
  CANONICAL_DEFAULTS,
  CANONICAL_ARCHETYPES,
  CANONICAL_CARDS,
  CANONICAL_CARD_BY_ID,
  CANONICAL_MODELS,
  CANONICAL_MODEL_BY_ID,
  CANONICAL_PRESETS,
  CANONICAL_PRESET_BY_ID,
  CANONICAL_PRESETS_BY_CARD_MODEL,
  resolveCanonicalCard,
  resolveCanonicalModel,
  resolveCanonicalPreset,
  getCanonicalPresetsForCardModel,
  evaluateCanonicalConfig,
} from './im-physics-engine.mjs';
import {
  DEFAULT_MODEL_FAMILY,
  QWEN4_TEQ1_MODEL_FAMILY,
  QWEN4_BASE_MODEL_FAMILY,
  FLASH_NEXT_MODEL_FAMILY,
  DEEPSEEK41_MODEL_FAMILY,
  MUSE_GLIMMER15_MODEL_FAMILY,
  MODEL_FAMILY_ORDER,
  QWEN4_IDX_KIB_PER_TOK,
  FLASH_NEXT_KV_KIB_PER_TOK,
  DEEPSEEK41_KV_KIB_PER_TOK,
  MODEL_FAMILIES,
  QWEN4_35B_QUANTS,
  MUSE_GLIMMER15_QUANTS,
  QWEN4_TEQ1_QUANTS,
  FLASH_NEXT_QUANTS,
  FLASH_NEXT_PLE_QUANTS,
  DEEPSEEK41_QUANTS,
  QWEN4_35B_QUANT_BY_ID,
  MUSE_GLIMMER15_QUANT_BY_ID,
  QWEN4_TEQ1_QUANT_BY_ID,
  FLASH_NEXT_QUANT_BY_ID,
  FLASH_NEXT_PLE_BY_ID,
  DEEPSEEK41_QUANT_BY_ID,
  EXTENDED_CTX_OPTIONS,
  VALID_INSTANCE_SLOTS,
  LEGACY_PRESET_ALIASES,
  RAW_INSTANCE_MANAGER_PRESETS,
  knownModelFamily,
  normalizeModelFamily,
  normalizePleQuant,
  quantsForFamily,
  quantByIdForFamily,
  kvKibForFamily,
  validInstanceSlotsFor,
  ctxOptionsForFamily,
  prefillBatches,
  longContextWorkspaceGib,
  countOffloadedMoeLayers,
  makeFlashNextOt,
} from './model-instance-presets.mjs';

export {
  CANONICAL_SCHEMA_VERSION,
  CANONICAL_DEFAULTS,
  CANONICAL_ARCHETYPES,
  CANONICAL_CARDS,
  CANONICAL_CARD_BY_ID,
  CANONICAL_MODELS,
  CANONICAL_MODEL_BY_ID,
  CANONICAL_PRESETS,
  CANONICAL_PRESET_BY_ID,
  CANONICAL_PRESETS_BY_CARD_MODEL,
  resolveCanonicalCard,
  resolveCanonicalModel,
  resolveCanonicalPreset,
  getCanonicalPresetsForCardModel,
  evaluateCanonicalConfig,
  DEFAULT_MODEL_FAMILY,
  QWEN4_TEQ1_MODEL_FAMILY,
  QWEN4_BASE_MODEL_FAMILY,
  FLASH_NEXT_MODEL_FAMILY,
  DEEPSEEK41_MODEL_FAMILY,
  MUSE_GLIMMER15_MODEL_FAMILY,
  MODEL_FAMILY_ORDER,
  QWEN4_IDX_KIB_PER_TOK,
  FLASH_NEXT_KV_KIB_PER_TOK,
  DEEPSEEK41_KV_KIB_PER_TOK,
  MODEL_FAMILIES,
  QWEN4_35B_QUANTS,
  MUSE_GLIMMER15_QUANTS,
  QWEN4_TEQ1_QUANTS,
  FLASH_NEXT_QUANTS,
  FLASH_NEXT_PLE_QUANTS,
  DEEPSEEK41_QUANTS,
  QWEN4_35B_QUANT_BY_ID,
  MUSE_GLIMMER15_QUANT_BY_ID,
  QWEN4_TEQ1_QUANT_BY_ID,
  FLASH_NEXT_QUANT_BY_ID,
  FLASH_NEXT_PLE_BY_ID,
  DEEPSEEK41_QUANT_BY_ID,
  EXTENDED_CTX_OPTIONS,
  VALID_INSTANCE_SLOTS,
  LEGACY_PRESET_ALIASES,
  RAW_INSTANCE_MANAGER_PRESETS,
  knownModelFamily,
  normalizeModelFamily,
  normalizePleQuant,
  quantsForFamily,
  quantByIdForFamily,
  kvKibForFamily,
  validInstanceSlotsFor,
  ctxOptionsForFamily,
  prefillBatches,
  longContextWorkspaceGib,
  countOffloadedMoeLayers,
  makeFlashNextOt,
};

export const KV_KIB_PER_TOK = Object.freeze({
  f16: 20.625,
  fp16: 20.625,
  f8_e4m3: 10.3125,
  q8_0: 10.3125,
  'q8_0/q4_0': 8.125,
  q4_0: 5.15625,
  h_q4_0: 5.625,
});

export const MODEL_INSTANCE_MODELS = Object.freeze([
  Object.freeze({
    id: 'muse-glimmer-1.5-30b',
    label: 'Muse-Glimmer-1.5-30B · Fisher 2.91b · 1M · Zero-LoRA',
    family: MUSE_GLIMMER15_MODEL_FAMILY,
  }),
  Object.freeze({
    id: 'qwen4-35b-community',
    label: 'Qwen4-35B-A3B · Fast · LoRAs · 1M',
    family: DEFAULT_MODEL_FAMILY,
  }),
  Object.freeze({
    id: 'qwen4-35b-teq1',
    label: 'TEQwenQuant · TEQ1 · 1M · Zero-LoRA',
    family: QWEN4_TEQ1_MODEL_FAMILY,
  }),
  Object.freeze({
    id: 'qwen4-35b-base',
    label: 'Qwen4 Base · Stock GGUF · 1M · Zero-LoRA',
    family: QWEN4_BASE_MODEL_FAMILY,
  }),
  Object.freeze({
    id: 'qwen3.8-flash-next',
    label: 'Qwen3.8-Flash-Next · 125B-A6B + 51B PLE · Deep Brain',
    family: FLASH_NEXT_MODEL_FAMILY,
  }),
  Object.freeze({
    id: 'deepseek-v4.1-flash',
    label: 'DeepSeek-V4.1-Flash · 1214 MoE · Frontier',
    family: DEEPSEEK41_MODEL_FAMILY,
  }),
]);

export const MODEL_INSTANCE_QUANTS = QWEN4_35B_QUANTS;

export const QUANT_BY_ID = QWEN4_35B_QUANT_BY_ID;

export const CTX_CHOICES = Object.freeze([32768, 49152, 65536, 98304, 131072, 196608, 262144, 393216, 524288, 1048576]);
export const EXTENDED_CTX_CHOICES = Object.freeze(EXTENDED_CTX_OPTIONS.map((o) => o.value));
export const MAX_EXTENDED_CTX = 10485760;
export const KV_TYPES = Object.freeze(['f16', 'f8_e4m3', 'q8_0', 'q8_0/q4_0', 'q4_0', 'h_q4_0']);
export const DEFAULT_PARENT_COMPACT_PCT = 0.80;
export const MAX_SINGLE_SEQ_CTX = 262144;

export function computeDefaultParentCompTokens(ctx, customCompactPct = null) {
  const c = Number(ctx);
  const effCtx = Number.isFinite(c) && c > 0 ? Math.min(Math.round(c), MAX_SINGLE_SEQ_CTX) : 65536;
  const pctNum = Number(customCompactPct);
  const pct = Number.isFinite(pctNum) && pctNum >= 0.25 && pctNum <= 0.95 ? pctNum : DEFAULT_PARENT_COMPACT_PCT;
  return Math.floor(effCtx * pct);
}

export function computeCompactThresholdChars(ctx, customCompactPct = null) {
  return Math.max(32_000, computeDefaultParentCompTokens(ctx, customCompactPct) * 4);
}

export const COMP_CHOICES = Object.freeze([
  0, 7000, 8000, 10000, 12000, 14000, 16000, 18000, 20000, 22000, 24000, 26214, 28000,
  32000, 36000, 39000, 39321, 40000, 42000, 48000, 52000, 52428, 56000, 64000, 72000, 78000, 78643,
  96000, 104857, 112000, 120000, 128000, 140000, 157286, 160000, 180000, 192000, 209715, 240000, 256000,
]);
export const DEPTH_CHOICES = Object.freeze(['auto', '1', '2', '3', '4', '8', '16']);
export const IDLE_CHOICES = Object.freeze([0, 1, 5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 240]);
// The shared Instance Manager runtime has 8 Colab slots; slot n is served on 127.0.0.1:(18109+n).
export const COLAB_SLOT_COUNT = 8;
export const COLAB_SLOT_NUMS = Object.freeze(Array.from({ length: COLAB_SLOT_COUNT }, (_, i) => i + 1));
export const COLAB_SLOTS = Object.freeze(['auto', ...COLAB_SLOT_NUMS]);
export const ALL_GPU_SLOTS = Object.freeze([0, ...COLAB_SLOT_NUMS]);
export function colabSlotDefaultUrl(n) { return `http://127.0.0.1:${18109 + Number(n)}/v1`; }
export function colabSlotUrl(runnerCfg, n) {
  const num = Number(n);
  const mapped = runnerCfg?.colabSlotUrls?.[num] ?? runnerCfg?.colabSlotUrls?.[String(num)];
  if (typeof mapped === 'string' && mapped) return mapped;
  if (num === 1 && runnerCfg?.colabSlot1BaseUrl) return runnerCfg.colabSlot1BaseUrl;
  if (num === 2 && runnerCfg?.colabSlot2BaseUrl) return runnerCfg.colabSlot2BaseUrl;
  return colabSlotDefaultUrl(num);
}
function colabSlotNumber(raw) {
  const s = String(raw ?? '').trim().toLowerCase().replace(/^slot-?/, '');
  if (!/^[0-9]+$/.test(s)) return null;
  const n = Number(s);
  return COLAB_SLOT_NUMS.includes(n) ? n : null;
}
function colabSlotUrlMap(parsed) {
  const out = {};
  const src = parsed?.colabSlots && typeof parsed.colabSlots === 'object' ? parsed.colabSlots : {};
  for (const [k, v] of Object.entries(src)) {
    const n = colabSlotNumber(k);
    const url = typeof v === 'string' ? v : (typeof v?.baseUrl === 'string' ? v.baseUrl : null);
    if (n && url) out[n] = url;
  }
  return out;
}
export const DEFAULT_DESKTOP_URL = 'http://127.0.0.1:18100/v1';
export const DEFAULT_COLAB_SLOT1_URL = 'http://127.0.0.1:18110/v1';
export const DEFAULT_COLAB_SLOT2_URL = 'http://127.0.0.1:18111/v1';

export function normalizeColabSlot(raw, { allowAll = false, allowDesktop = false } = {}) {
  if (allowDesktop && (raw === 0 || raw === '0' || String(raw ?? '').trim().toLowerCase() === 'desktop' || String(raw ?? '').trim().toLowerCase() === 'slot0' || String(raw ?? '').trim().toLowerCase() === 'slot-0')) {
    return 0;
  }
  const num = colabSlotNumber(raw);
  if (num) return num;
  const s = String(raw ?? '').trim().toLowerCase();
  if (allowAll && (s === 'all' || s === '*')) return 'all';
  if (s === '' && allowAll) return 'all';
  if (!allowAll && (s === '' || s === 'auto')) return 'auto';
  return null;
}

const RAW_MODEL_INSTANCE_TARGETS = Object.freeze([
  Object.freeze({
    id: 'desktop',
    title: 'Local GPU (Desktop)',
    shortTitle: 'Local GPU (16G)',
    subtitle: '16 GB VRAM · Local GPU',
    costLabel: 'Local',
    costShort: 'Local',
    vramGib: 15.48,
    ramGib: 31.0,
    bwGbs: 448.0,
    cuLow: 0,
    cuHigh: 0,
    lockQuant: null,
    lockEngram: null,
    defaultPresetId: 'desktop-balanced',
    defaults: Object.freeze({
      quant: 'UD-IQ2_XS',
      engram: 'cpu',
      ctx: 98304,
      kvType: 'q8_0',
      slots: 4,
      subagents: 2,
      spawnDepth: 1,
      depth: '1',
      parentComp: 78643,
      childComp: 18000,
    }),
  }),
  Object.freeze({
    id: 't4',
    title: 'Colab · NVIDIA T4 (High-RAM)',
    shortTitle: 'Colab T4 High-RAM (15G)',
    subtitle: '15 GB GDDR6 · 51 GB RAM · 320 GB/s',
    costLabel: 'Live usage on assignment',
    costShort: 'No quote',
    vramGib: 15.0,
    ramGib: 51.0,
    bwGbs: 320.0,
    cuLow: null,
    cuHigh: null,
    lockQuant: null,
    lockEngram: null,
    defaultPresetId: 't4-balanced',
    defaults: Object.freeze({
      quant: 'UD-IQ2_XS',
      engram: 'cpu',
      ctx: 49152,
      kvType: 'q8_0',
      slots: 3,
      subagents: 2,
      spawnDepth: 1,
      depth: '1',
      parentComp: 39321,
      childComp: 12000,
    }),
  }),
  Object.freeze({
    id: 'l4',
    title: 'Colab · NVIDIA L4',
    shortTitle: 'Colab L4 (24G)',
    subtitle: '24 GB GDDR6 · 53 GB RAM · Ada FP8/BF16',
    costLabel: 'Live usage on assignment',
    costShort: 'No quote',
    vramGib: 22.5,
    ramGib: 53.0,
    bwGbs: 300.0,
    cuLow: null,
    cuHigh: null,
    lockQuant: null,
    lockEngram: null,
    defaultPresetId: 'l4-balanced-4bit',
    defaults: Object.freeze({
      quant: 'UD-IQ4_XS',
      engram: 'cpu',
      ctx: 65536,
      kvType: 'q8_0',
      slots: 4,
      subagents: 2,
      spawnDepth: 1,
      depth: '1',
      parentComp: 52428,
      childComp: 18000,
    }),
  }),
  Object.freeze({
    id: 'a100-40',
    title: 'Colab · NVIDIA A100 40GB (Standard)',
    shortTitle: 'Colab A100 40GB',
    subtitle: '40 GB HBM2e · 83.5 GB RAM · 1.56 TB/s SM80',
    costLabel: 'Live usage on assignment',
    costShort: 'No quote',
    vramGib: 40.0,
    ramGib: 83.5,
    bwGbs: 1555.0,
    cuLow: null,
    cuHigh: null,
    lockQuant: null,
    lockEngram: null,
    defaultPresetId: 'a100-40-balanced',
    defaults: Object.freeze({
      quant: 'UD-Q6_K_XL',
      engram: 'cpu',
      ctx: 262144,
      kvType: 'q8_0',
      slots: 4,
      subagents: 2,
      spawnDepth: 1,
      depth: '1',
      parentComp: 209715,
      childComp: 42000,
    }),
  }),
  Object.freeze({
    id: 'a100',
    title: 'Colab · NVIDIA A100 80GB High-RAM',
    shortTitle: 'Colab A100 80GB',
    subtitle: '80 GB HBM2e · 167 GB RAM · 2.04 TB/s SM80',
    costLabel: 'Live usage on assignment',
    costShort: 'No quote',
    vramGib: 80.0,
    ramGib: 167.0,
    bwGbs: 2039.0,
    cuLow: null,
    cuHigh: null,
    lockQuant: null,
    lockEngram: null,
    defaultPresetId: 'a100-squad-4',
    defaults: Object.freeze({
      quant: 'UD-Q6_K_XL',
      engram: 'gpu',
      ctx: 524288,
      kvType: 'f16',
      slots: 6,
      subagents: 4,
      spawnDepth: 2,
      depth: '1',
      parentComp: 209715,
      childComp: 52000,
    }),
  }),
  Object.freeze({
    id: 'g4',
    title: 'Colab · G4 RTX PRO 6000 Blackwell ★ Best Value',
    shortTitle: 'Colab G4 Blackwell (96G) ★',
    subtitle: '96 GB GDDR7 · 96-176 GB RAM · 1.8 TB/s SM120',
    costLabel: 'Live usage on assignment',
    costShort: 'No quote',
    vramGib: 95.59,
    ramGib: 96.0,
    bwGbs: 1800.0,
    cuLow: null,
    cuHigh: null,
    lockQuant: null,
    lockEngram: null,
    defaultPresetId: 'g4-squad-4',
    defaults: Object.freeze({
      quant: 'UD-Q6_K_XL',
      engram: 'gpu',
      ctx: 524288,
      kvType: 'f16',
      slots: 6,
      subagents: 4,
      spawnDepth: 2,
      depth: '1',
      parentComp: 209715,
      childComp: 64000,
    }),
  }),
  Object.freeze({
    id: 'h100',
    title: 'Colab · NVIDIA H100 Hopper',
    shortTitle: 'Colab H100 (80G HBM3)',
    subtitle: '80 GB HBM3 · 176 GB RAM · 3.35 TB/s Max Speed',
    costLabel: 'Live usage on assignment',
    costShort: 'No quote',
    vramGib: 80.0,
    ramGib: 176.0,
    bwGbs: 3350.0,
    cuLow: null,
    cuHigh: null,
    lockQuant: null,
    lockEngram: null,
    defaultPresetId: 'h100-squad-4',
    defaults: Object.freeze({
      quant: 'UD-Q6_K_XL',
      engram: 'gpu',
      ctx: 524288,
      kvType: 'f16',
      slots: 6,
      subagents: 4,
      spawnDepth: 2,
      depth: '1',
      parentComp: 209715,
      childComp: 52000,
    }),
  }),
]);

const RAW_TARGET_BY_ID = Object.freeze(
  Object.fromEntries(RAW_MODEL_INSTANCE_TARGETS.map((t) => [t.id, t])),
);

const RAW_CARD_PRESETS = Object.freeze([
  // 1. Local GPU 16 GB (4 profiles — Free Local, 100% q8_0 KV, 96K-128K pools)
  Object.freeze({
    id: 'desktop-solo',
    target: 'desktop',
    name: 'Solo Max (Free)',
    badge: 'Free Solo',
    description: 'Zero subagents, 1 dedicated slot — 128K q8_0 KV (80% / 105K auto-compact).',
    isDefault: false,
    config: Object.freeze({
      target: 'desktop', quant: 'UD-IQ2_XS', engram: 'cpu', ctx: 131072, kvType: 'q8_0',
      slots: 1, subagents: 0, depth: '1', spawnDepth: 0, parentComp: 104857, childComp: 0,
    }),
  }),
  Object.freeze({
    id: 'desktop-solo-deep',
    target: 'desktop',
    name: 'Solo Deep (4-Seat · 96K)',
    badge: 'Solo · Depth 4',
    description: 'Zero subagents with 4 collective seats (depth 4) and 96K q8_0 KV (80% / 79K compact) on free local GPU.',
    isDefault: false,
    config: Object.freeze({
      target: 'desktop', quant: 'UD-IQ2_XS', engram: 'cpu', ctx: 98304, kvType: 'q8_0',
      slots: 4, subagents: 0, depth: '4', spawnDepth: 0, parentComp: 78643, childComp: 0,
    }),
  }),
  Object.freeze({
    id: 'desktop-balanced',
    target: 'desktop',
    name: 'Daily Balanced (2 Agents · 96K)',
    badge: 'Free Default',
    description: 'Local GPU with 2 concurrent subagents and 96K q8_0 KV (80% / 79K compaction).',
    isDefault: true,
    config: Object.freeze({
      target: 'desktop', quant: 'UD-IQ2_XS', engram: 'cpu', ctx: 98304, kvType: 'q8_0',
      slots: 4, subagents: 2, depth: '1', spawnDepth: 1, parentComp: 78643, childComp: 18000,
    }),
  }),
  Object.freeze({
    id: 'desktop-squad',
    target: 'desktop',
    name: '3-Agent Light Team (96K)',
    badge: 'Free Team',
    description: 'Parent + 3 parallel subagents (4 active streams) with 96K q8_0 KV (80% / 79K parent) on free 16 GB GPU.',
    isDefault: false,
    config: Object.freeze({
      target: 'desktop', quant: 'UD-IQ2_XS', engram: 'cpu', ctx: 98304, kvType: 'q8_0',
      slots: 4, subagents: 3, depth: '1', spawnDepth: 1, parentComp: 78643, childComp: 18000,
    }),
  }),

  // 2. Colab T4 High-RAM 15 GB (4 profiles — Cheapest Colab, 100% q8_0 KV)
  Object.freeze({
    id: 't4-solo',
    target: 't4',
    name: 'Budget Solo Max (64K)',
    badge: 'Cheapest Solo',
    description: 'Zero subagents, 1 dedicated slot — 64K q8_0 KV (80% / 52K compact) at lowest cloud CU burn.',
    isDefault: false,
    config: Object.freeze({
      target: 't4', quant: 'UD-IQ2_XS', engram: 'cpu', ctx: 65536, kvType: 'q8_0',
      slots: 1, subagents: 0, depth: '1', spawnDepth: 0, parentComp: 52428, childComp: 0,
    }),
  }),
  Object.freeze({
    id: 't4-solo-deep',
    target: 't4',
    name: 'Budget Solo Deep (48K)',
    badge: 'Solo · Depth 3',
    description: 'Zero subagents with 4 collective seats (depth 3) and 48K q8_0 KV (80% / 39K compact) on Colab T4.',
    isDefault: false,
    config: Object.freeze({
      target: 't4', quant: 'UD-IQ2_XS', engram: 'cpu', ctx: 49152, kvType: 'q8_0',
      slots: 4, subagents: 0, depth: '3', spawnDepth: 0, parentComp: 39321, childComp: 0,
    }),
  }),
  Object.freeze({
    id: 't4-balanced',
    target: 't4',
    name: 'Budget 2-Agent (48K)',
    badge: 'Cheapest Cloud',
    description: 'Low-burn cloud backup with 2 concurrent subagents and 48K q8_0 unified KV (80% / 39K compaction).',
    isDefault: true,
    config: Object.freeze({
      target: 't4', quant: 'UD-IQ2_XS', engram: 'cpu', ctx: 49152, kvType: 'q8_0',
      slots: 3, subagents: 2, depth: '1', spawnDepth: 1, parentComp: 39321, childComp: 12000,
    }),
  }),
  Object.freeze({
    id: 't4-squad',
    target: 't4',
    name: 'Budget 3-Agent (48K)',
    badge: 'Budget Squad',
    description: 'Max parallel streams on entry-tier Colab T4 with 3 subagents and 48K q8_0 unified KV (80% parent).',
    isDefault: false,
    config: Object.freeze({
      target: 't4', quant: 'UD-IQ2_XS', engram: 'cpu', ctx: 49152, kvType: 'q8_0',
      slots: 4, subagents: 3, depth: '1', spawnDepth: 1, parentComp: 39321, childComp: 10000,
    }),
  }),

  // 3. Colab L4 24 GB (5 profiles — Cheapest Strong 4-Bit, 100% q8_0 KV)
  Object.freeze({
    id: 'l4-solo-4bit',
    target: 'l4',
    name: 'Solo Max (4-Bit · 96K q8_0)',
    badge: '4-Bit Solo',
    description: 'Zero subagents, 1 slot — strong 4-bit UD-IQ4_XS (~94.9%) + 96K q8_0 KV (80% / 79K compact).',
    isDefault: false,
    config: Object.freeze({
      target: 'l4', quant: 'UD-IQ4_XS', engram: 'cpu', ctx: 98304, kvType: 'q8_0',
      slots: 1, subagents: 0, depth: '1', spawnDepth: 0, parentComp: 78643, childComp: 0,
    }),
  }),
  Object.freeze({
    id: 'l4-solo-deep',
    target: 'l4',
    name: 'Solo Deep (4-Bit · 4-Seat)',
    badge: 'Solo · Depth 4',
    description: 'Zero subagents with 4 collective seats (depth 4) at 4-bit UD-IQ4_XS + 64K q8_0 KV (80% compact).',
    isDefault: false,
    config: Object.freeze({
      target: 'l4', quant: 'UD-IQ4_XS', engram: 'cpu', ctx: 65536, kvType: 'q8_0',
      slots: 4, subagents: 0, depth: '4', spawnDepth: 0, parentComp: 52428, childComp: 0,
    }),
  }),
  Object.freeze({
    id: 'l4-balanced-4bit',
    target: 'l4',
    name: 'Cheapest Strong (2 Agents, 4-Bit)',
    badge: 'Cheapest Strong',
    description: '4-bit UD-IQ4_XS + clean q8_0 KV with 2 parallel subagents and 80% (52K/64K) compaction.',
    isDefault: true,
    config: Object.freeze({
      target: 'l4', quant: 'UD-IQ4_XS', engram: 'cpu', ctx: 65536, kvType: 'q8_0',
      slots: 4, subagents: 2, depth: '1', spawnDepth: 1, parentComp: 52428, childComp: 18000,
    }),
  }),
  Object.freeze({
    id: 'l4-squad-3bit',
    target: 'l4',
    name: '4-Agent Squad (3-Bit · 128K)',
    badge: '4-Agent Squad',
    description: '3-bit dynamic quant unlocks 128K q8_0 unified KV (80% / 105K parent) and 4 concurrent subagents on L4.',
    isDefault: false,
    config: Object.freeze({
      target: 'l4', quant: 'UD-Q3_K_XL', engram: 'cpu', ctx: 131072, kvType: 'q8_0',
      slots: 6, subagents: 4, depth: '1', spawnDepth: 1, parentComp: 104857, childComp: 20000,
    }),
  }),
  Object.freeze({
    id: 'l4-swarm-2bit',
    target: 'l4',
    name: '6-Agent Swarm (512K Pool)',
    badge: '6-Agent Swarm',
    description: 'Massive 512K q8_0 unified KV pool (80% / 210K parent) + 6 parallel subagents with wide L4 headroom.',
    isDefault: false,
    config: Object.freeze({
      target: 'l4', quant: 'UD-IQ2_XS', engram: 'cpu', ctx: 524288, kvType: 'q8_0',
      slots: 8, subagents: 6, depth: '1', spawnDepth: 1, parentComp: 209715, childComp: 26000,
    }),
  }),

  // 4. Colab NVIDIA A100 40GB Standard (5 profiles — Ampere HBM2e, 1.56 TB/s, 100% q8_0/f16 KV)
  Object.freeze({
    id: 'a100-40-turbo-solo',
    target: 'a100-40',
    name: 'Turbo Solo (4-Bit · 256K GPU PLE)',
    badge: 'Turbo Solo',
    description: 'All-VRAM 4-bit XL + GPU Engram + 256K q8_0 KV (80% / 210K auto-compact) at full HBM2e speed.',
    isDefault: false,
    config: Object.freeze({
      target: 'a100-40', quant: 'UD-Q4_K_XL', engram: 'gpu', ctx: 262144, kvType: 'q8_0',
      slots: 1, subagents: 0, depth: '1', spawnDepth: 0, parentComp: 209715, childComp: 0,
    }),
  }),
  Object.freeze({
    id: 'a100-40-precision-solo',
    target: 'a100-40',
    name: 'Precision Solo (6-Bit · 256K f16)',
    badge: 'Precision f16',
    description: 'Near-lossless UD-Q6_K_XL (~99.5%) + CPU Engram + 256K lossless f16 KV (80% / 210K auto-compact).',
    isDefault: false,
    config: Object.freeze({
      target: 'a100-40', quant: 'UD-Q6_K_XL', engram: 'cpu', ctx: 262144, kvType: 'f16',
      slots: 1, subagents: 0, depth: '1', spawnDepth: 0, parentComp: 209715, childComp: 0,
    }),
  }),
  Object.freeze({
    id: 'a100-40-balanced',
    target: 'a100-40',
    name: 'Balanced 6-Bit (2 Subagents · 256K)',
    badge: 'Recommended',
    description: 'Near-lossless 6-bit UD-Q6_K_XL (~99.4%) + 256K q8_0 KV (80% / 210K parent) + 2 concurrent subagents.',
    isDefault: true,
    config: Object.freeze({
      target: 'a100-40', quant: 'UD-Q6_K_XL', engram: 'cpu', ctx: 262144, kvType: 'q8_0',
      slots: 4, subagents: 2, depth: '1', spawnDepth: 1, parentComp: 209715, childComp: 42000,
    }),
  }),
  Object.freeze({
    id: 'a100-40-squad-4',
    target: 'a100-40',
    name: '4-Agent Squad (5-Bit · 256K)',
    badge: '4-Agent Squad',
    description: 'High-precision 5-bit UD-Q5_K_XL (~98.9%) + 256K q8_0 unified KV (80% / 210K parent) + 4 parallel subagents.',
    isDefault: false,
    config: Object.freeze({
      target: 'a100-40', quant: 'UD-Q5_K_XL', engram: 'cpu', ctx: 262144, kvType: 'q8_0',
      slots: 6, subagents: 4, depth: '1', spawnDepth: 1, parentComp: 209715, childComp: 32000,
    }),
  }),
  Object.freeze({
    id: 'a100-40-team-6',
    target: 'a100-40',
    name: '6-Agent Team (4-Bit · 384K)',
    badge: '6-Agent Team',
    description: '4-bit UD-Q4_K_XL (~96.9%) + 384K q8_0 unified KV (80% / 210K parent) + 6 parallel subagents.',
    isDefault: false,
    config: Object.freeze({
      target: 'a100-40', quant: 'UD-Q4_K_XL', engram: 'cpu', ctx: 393216, kvType: 'q8_0',
      slots: 8, subagents: 6, depth: '1', spawnDepth: 1, parentComp: 209715, childComp: 28000,
    }),
  }),

  // 5. Colab NVIDIA A100 80GB High-RAM (7 profiles — Ampere HBM2e, 2.04 TB/s, 100% f16/q8_0 KV)
  Object.freeze({
    id: 'a100-turbo-solo',
    target: 'a100',
    name: 'Turbo Solo (4-Bit · 512K f16)',
    badge: 'Turbo Solo',
    description: 'Fastest single-stream A100 80GB: 4-bit XL + GPU Engram + 512K lossless f16 KV (80% compact).',
    isDefault: false,
    config: Object.freeze({
      target: 'a100', quant: 'UD-Q4_K_XL', engram: 'gpu', ctx: 524288, kvType: 'f16',
      slots: 1, subagents: 0, depth: '1', spawnDepth: 0, parentComp: 209715, childComp: 0,
    }),
  }),
  Object.freeze({
    id: 'a100-precision-solo',
    target: 'a100',
    name: 'Precision Solo (6-Bit · 384K f16)',
    badge: 'Precision f16',
    description: 'Near-lossless UD-Q6_K_XL (~99.5%) + GPU Engram + 384K lossless f16 KV (80% / 210K auto-compact).',
    isDefault: false,
    config: Object.freeze({
      target: 'a100', quant: 'UD-Q6_K_XL', engram: 'gpu', ctx: 393216, kvType: 'f16',
      slots: 1, subagents: 0, depth: '1', spawnDepth: 0, parentComp: 209715, childComp: 0,
    }),
  }),
  Object.freeze({
    id: 'a100-ref-q8-solo',
    target: 'a100',
    name: 'Reference 8-Bit Solo (256K f16)',
    badge: 'Ref 8-Bit f16',
    description: 'Reference UD-Q8_K_XL (~99.95%) + GPU Engram + 256K lossless f16 KV (80% / 210K auto-compact).',
    isDefault: false,
    config: Object.freeze({
      target: 'a100', quant: 'UD-Q8_K_XL', engram: 'gpu', ctx: 262144, kvType: 'f16',
      slots: 1, subagents: 0, depth: '1', spawnDepth: 0, parentComp: 209715, childComp: 0,
    }),
  }),
  Object.freeze({
    id: 'a100-solo-deep',
    target: 'a100',
    name: 'Solo Deep (4-Seat · 6-bit f16)',
    badge: 'Solo · Depth 4',
    description: 'Zero subagents with 4 collective seats (depth 4) at UD-Q6_K_XL + 384K lossless f16 KV (80% compact).',
    isDefault: false,
    config: Object.freeze({
      target: 'a100', quant: 'UD-Q6_K_XL', engram: 'gpu', ctx: 393216, kvType: 'f16',
      slots: 5, subagents: 0, depth: '4', spawnDepth: 0, parentComp: 209715, childComp: 0,
    }),
  }),
  Object.freeze({
    id: 'a100-squad-4',
    target: 'a100',
    name: '4-Agent Squad (6-Bit · 512K f16)',
    badge: 'Recommended',
    description: '6-bit UD-Q6_K_XL + GPU Engram + 512K lossless f16 unified KV (80% / 210K parent) + 4 parallel subagents.',
    isDefault: true,
    config: Object.freeze({
      target: 'a100', quant: 'UD-Q6_K_XL', engram: 'gpu', ctx: 524288, kvType: 'f16',
      slots: 6, subagents: 4, depth: '1', spawnDepth: 2, parentComp: 209715, childComp: 52000,
    }),
  }),
  Object.freeze({
    id: 'a100-team-8',
    target: 'a100',
    name: '8-Agent Team (6-Bit · 512K)',
    badge: '8-Agent Team',
    description: 'Near-lossless 6-bit UD-Q6_K_XL + GPU Engram + 512K q8_0 unified KV (80% / 210K parent) + 8 subagents.',
    isDefault: false,
    config: Object.freeze({
      target: 'a100', quant: 'UD-Q6_K_XL', engram: 'gpu', ctx: 524288, kvType: 'q8_0',
      slots: 10, subagents: 8, depth: '1', spawnDepth: 2, parentComp: 209715, childComp: 40000,
    }),
  }),
  Object.freeze({
    id: 'a100-swarm-12',
    target: 'a100',
    name: '12-Agent Swarm (5-Bit · 512K)',
    badge: '12-Agent Swarm',
    description: 'High-precision 5-bit UD-Q5_K_XL + GPU Engram + 512K q8_0 unified KV (80% / 210K parent) + 12 subagents.',
    isDefault: false,
    config: Object.freeze({
      target: 'a100', quant: 'UD-Q5_K_XL', engram: 'gpu', ctx: 524288, kvType: 'q8_0',
      slots: 14, subagents: 12, depth: '1', spawnDepth: 2, parentComp: 209715, childComp: 32000,
    }),
  }),

  // 6. Colab G4 RTX PRO 6000 Blackwell 96 GB (7 profiles — Best Value Big Memory & 1M Swarm)
  Object.freeze({
    id: 'g4-solo-max',
    target: 'g4',
    name: 'Solo Max (8-Bit · 512K f16)',
    badge: 'Solo Max 512K',
    description: 'Zero subagents, 1 slot — reference UD-Q8_K_XL (~99.95%) + GPU Engram + 512K lossless f16 KV (80% compact).',
    isDefault: false,
    config: Object.freeze({
      target: 'g4', quant: 'UD-Q8_K_XL', engram: 'gpu', ctx: 524288, kvType: 'f16',
      slots: 1, subagents: 0, depth: '1', spawnDepth: 0, parentComp: 209715, childComp: 0,
    }),
  }),
  Object.freeze({
    id: 'g4-solo-deep',
    target: 'g4',
    name: 'Solo Deep (8-Bit · 4-Seat f16)',
    badge: 'Solo · Depth 4',
    description: 'Zero subagents with 4 collective seats (depth 4) at reference UD-Q8_K_XL + 384K lossless f16 KV (80% compact).',
    isDefault: false,
    config: Object.freeze({
      target: 'g4', quant: 'UD-Q8_K_XL', engram: 'gpu', ctx: 393216, kvType: 'f16',
      slots: 5, subagents: 0, depth: '4', spawnDepth: 0, parentComp: 209715, childComp: 0,
    }),
  }),
  Object.freeze({
    id: 'g4-turbo-solo',
    target: 'g4',
    name: 'Solo Turbo (4-Bit · 512K f16)',
    badge: 'Solo Turbo',
    description: 'Zero subagents, 1 slot — fastest G4 single-stream speed (~535 tok/s) with 512K lossless f16 KV (80% compact).',
    isDefault: false,
    config: Object.freeze({
      target: 'g4', quant: 'UD-Q4_K_XL', engram: 'gpu', ctx: 524288, kvType: 'f16',
      slots: 1, subagents: 0, depth: '1', spawnDepth: 0, parentComp: 209715, childComp: 0,
    }),
  }),
  Object.freeze({
    id: 'g4-balanced-2',
    target: 'g4',
    name: '2-Agent Powerhouse (8-Bit · 512K f16)',
    badge: '8-Bit f16 2x',
    description: 'Reference 8-bit UD-Q8_K_XL in GPU VRAM + 512K lossless f16 KV with 2 parallel subagents (80% parent).',
    isDefault: false,
    config: Object.freeze({
      target: 'g4', quant: 'UD-Q8_K_XL', engram: 'gpu', ctx: 524288, kvType: 'f16',
      slots: 4, subagents: 2, depth: '1', spawnDepth: 1, parentComp: 209715, childComp: 64000,
    }),
  }),
  Object.freeze({
    id: 'g4-squad-4',
    target: 'g4',
    name: '4-Agent Squad (6-Bit · 512K f16)',
    badge: '4-Agent Squad ★',
    description: 'Near-lossless 6-bit UD-Q6_K_XL in full GPU VRAM + 512K lossless f16 KV with 4 parallel subagents.',
    isDefault: true,
    config: Object.freeze({
      target: 'g4', quant: 'UD-Q6_K_XL', engram: 'gpu', ctx: 524288, kvType: 'f16',
      slots: 6, subagents: 4, depth: '1', spawnDepth: 2, parentComp: 209715, childComp: 64000,
    }),
  }),
  Object.freeze({
    id: 'g4-swarm-8',
    target: 'g4',
    name: '8-Agent Swarm (6-Bit · 512K)',
    badge: '8-Agent Swarm',
    description: 'Near-lossless 6-bit UD-Q6_K_XL + 512K q8_0 unified KV pool (80% / 210K parent) driving 8 subagents.',
    isDefault: false,
    config: Object.freeze({
      target: 'g4', quant: 'UD-Q6_K_XL', engram: 'gpu', ctx: 524288, kvType: 'q8_0',
      slots: 10, subagents: 8, depth: '1', spawnDepth: 2, parentComp: 209715, childComp: 48000,
    }),
  }),
  Object.freeze({
    id: 'g4-big-swarm-16',
    target: 'g4',
    name: 'Big Swarm (16 Agents · 1M Pool)',
    badge: 'Big Swarm 16x',
    description: '96 GB VRAM holds 16 parallel subagents + 1M (1024K) q8_0 unified KV (80% / 210K parent) at 5-bit quality.',
    isDefault: false,
    config: Object.freeze({
      target: 'g4', quant: 'UD-Q5_K_XL', engram: 'gpu', ctx: 1048576, kvType: 'q8_0',
      slots: 18, subagents: 16, depth: '1', spawnDepth: 2, parentComp: 209715, childComp: 42000,
    }),
  }),

  // 7. Colab H100 Hopper 80 GB HBM3 (7 profiles — Max Speed, 100% f16/q8_0 KV)
  Object.freeze({
    id: 'h100-solo-beast',
    target: 'h100',
    name: 'Solo Max (8-Bit · 384K f16)',
    badge: 'Solo Max 384K',
    description: 'Zero subagents, 1 slot — reference UD-Q8_K_XL (~99.95%) + GPU Engram + 384K lossless f16 KV (80% compact).',
    isDefault: false,
    config: Object.freeze({
      target: 'h100', quant: 'UD-Q8_K_XL', engram: 'gpu', ctx: 393216, kvType: 'f16',
      slots: 1, subagents: 0, depth: '1', spawnDepth: 0, parentComp: 209715, childComp: 0,
    }),
  }),
  Object.freeze({
    id: 'h100-solo-deep',
    target: 'h100',
    name: 'Solo Deep (8-Bit · 4-Seat f16)',
    badge: 'Solo · Depth 4',
    description: 'Zero subagents with 4 collective seats (depth 4) at reference UD-Q8_K_XL in HBM3 + 256K lossless f16 KV.',
    isDefault: false,
    config: Object.freeze({
      target: 'h100', quant: 'UD-Q8_K_XL', engram: 'gpu', ctx: 262144, kvType: 'f16',
      slots: 5, subagents: 0, depth: '4', spawnDepth: 0, parentComp: 209715, childComp: 0,
    }),
  }),
  Object.freeze({
    id: 'h100-turbo-solo',
    target: 'h100',
    name: 'Solo Turbo (4-Bit · 512K f16)',
    badge: 'Solo Turbo',
    description: 'Zero subagents, 1 slot — maximum single-stream H100 HBM3 speed with 512K lossless f16 KV (80% compact).',
    isDefault: false,
    config: Object.freeze({
      target: 'h100', quant: 'UD-Q4_K_XL', engram: 'gpu', ctx: 524288, kvType: 'f16',
      slots: 1, subagents: 0, depth: '1', spawnDepth: 0, parentComp: 209715, childComp: 0,
    }),
  }),
  Object.freeze({
    id: 'h100-balanced-2',
    target: 'h100',
    name: '2-Agent Turbo (8-Bit · 384K)',
    badge: '8-Bit Turbo 2x',
    description: 'Reference 8-bit UD-Q8_K_XL in HBM3 driving 2 ultra-fast parallel subagents + 384K q8_0 KV (80% parent).',
    isDefault: false,
    config: Object.freeze({
      target: 'h100', quant: 'UD-Q8_K_XL', engram: 'gpu', ctx: 393216, kvType: 'q8_0',
      slots: 4, subagents: 2, depth: '1', spawnDepth: 1, parentComp: 209715, childComp: 56000,
    }),
  }),
  Object.freeze({
    id: 'h100-squad-4',
    target: 'h100',
    name: '4-Agent Turbo Squad (6-Bit · 512K f16)',
    badge: 'Turbo Squad ★',
    description: 'Near-lossless 6-bit UD-Q6_K_XL in HBM3 + 512K lossless f16 KV with 4 parallel subagents.',
    isDefault: true,
    config: Object.freeze({
      target: 'h100', quant: 'UD-Q6_K_XL', engram: 'gpu', ctx: 524288, kvType: 'f16',
      slots: 6, subagents: 4, depth: '1', spawnDepth: 2, parentComp: 209715, childComp: 52000,
    }),
  }),
  Object.freeze({
    id: 'h100-swarm-8',
    target: 'h100',
    name: 'Ultra-Fast Swarm (8 Agents · 6-Bit)',
    badge: 'Ultra Swarm 8x',
    description: 'Near-lossless 6-bit H100 swarm running 8 parallel subagents with 512K q8_0 unified KV (80% parent).',
    isDefault: false,
    config: Object.freeze({
      target: 'h100', quant: 'UD-Q6_K_XL', engram: 'gpu', ctx: 524288, kvType: 'q8_0',
      slots: 10, subagents: 8, depth: '1', spawnDepth: 2, parentComp: 209715, childComp: 40000,
    }),
  }),
  Object.freeze({
    id: 'h100-big-swarm-12',
    target: 'h100',
    name: 'Hyper Swarm (12 Agents · 5-Bit)',
    badge: 'Hyper Swarm 12x',
    description: 'High-precision 5-bit H100 swarm: 12 parallel subagents + 512K q8_0 unified KV at maximum HBM3 speed.',
    isDefault: false,
    config: Object.freeze({
      target: 'h100', quant: 'UD-Q5_K_XL', engram: 'gpu', ctx: 524288, kvType: 'q8_0',
      slots: 14, subagents: 12, depth: '1', spawnDepth: 2, parentComp: 209715, childComp: 32000,
    }),
  }),
]);

const ARCH_EFF = Object.freeze({
  desktop: 0.34,
  t4: 0.17,
  l4: 0.22,
  'a100-40': 0.31,
  a100: 0.34,
  g4: 0.38,
  h100: 0.37,
});

function round2(n) {
  return Math.round(n * 100) / 100;
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

const SAFE_EXTRA_OT_RE = /^[A-Za-z0-9._|*+?()[\]\\\-=^$,:]{0,240}$/;

function sanitizeExtraOt(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return s && SAFE_EXTRA_OT_RE.test(s) ? s : '';
}

function resolveCatalogMaps(catalogOverride = null, modelFamily = DEFAULT_MODEL_FAMILY) {
  const mf = normalizeModelFamily(modelFamily);
  const targetsById = catalogOverride?.targetsById || RAW_TARGET_BY_ID;
  const quantsById = catalogOverride?.quantsByFamily?.[mf]
    ? Object.fromEntries(catalogOverride.quantsByFamily[mf].map((q) => [q.id, q]))
    : (mf === MUSE_GLIMMER15_MODEL_FAMILY
        ? MUSE_GLIMMER15_QUANT_BY_ID
        : (mf === FLASH_NEXT_MODEL_FAMILY
            ? FLASH_NEXT_QUANT_BY_ID
            : (mf === QWEN4_TEQ1_MODEL_FAMILY
                ? QWEN4_TEQ1_QUANT_BY_ID
                : (mf === DEEPSEEK41_MODEL_FAMILY
                    ? DEEPSEEK41_QUANT_BY_ID
                    : (catalogOverride?.quantsById || QUANT_BY_ID)))));
  const fallbackTargetId = targetsById.desktop ? 'desktop' : Object.keys(targetsById)[0];
  const modelsList = Array.isArray(catalogOverride?.models) && catalogOverride.models.length
    ? catalogOverride.models
    : MODEL_INSTANCE_MODELS;
  const familyModel = modelsList.find((m) => normalizeModelFamily(m?.family || m?.id) === mf)
    || (mf === DEFAULT_MODEL_FAMILY
        ? modelsList.find((m) => normalizeModelFamily(m?.family || m?.id) === DEFAULT_MODEL_FAMILY)
        : null)
    || null;
  const defaultModelId = familyModel?.id || MODEL_FAMILIES[mf].modelId || modelsList[0].id;
  return { targetsById, quantsById, fallbackTargetId, defaultModelId, modelFamily: mf };
}

export function resolveModelIdForFamily(modelFamily = DEFAULT_MODEL_FAMILY, catalogOverride = null) {
  return resolveCatalogMaps(catalogOverride, modelFamily).defaultModelId;
}

export function normalizeInstanceState(raw, catalogOverride = null) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawFamilyInput = String(src.modelFamily ?? src.model_family ?? '').trim().toLowerCase();
  const isDs41Raw = rawFamilyInput === DEEPSEEK41_MODEL_FAMILY || rawFamilyInput === 'ds41'
    || (typeof src.model === 'string' && /deepseek[-_.]?v?4\.?1/i.test(src.model));
  const rawFamily = src.modelFamily ?? src.model_family ?? (
    typeof src.model === 'string' && /glimmer[-_.]?1\.?5|teglimmer/i.test(src.model)
      ? MUSE_GLIMMER15_MODEL_FAMILY
      : (typeof src.model === 'string' && /flash-next|flash_next|125b/i.test(src.model)
          ? FLASH_NEXT_MODEL_FAMILY
          : (typeof src.model === 'string' && /teq1|teqwenquant/i.test(src.model)
              ? QWEN4_TEQ1_MODEL_FAMILY
              : (typeof src.model === 'string' && /qwen4-35b-base|qwen4-base/i.test(src.model)
                  ? QWEN4_BASE_MODEL_FAMILY
                  : (isDs41Raw ? DEEPSEEK41_MODEL_FAMILY : DEFAULT_MODEL_FAMILY))))
  );
  const modelFamily = isDs41Raw ? DEEPSEEK41_MODEL_FAMILY : normalizeModelFamily(rawFamily);
  const isFn = modelFamily === FLASH_NEXT_MODEL_FAMILY;
  const isTeq1 = modelFamily === QWEN4_TEQ1_MODEL_FAMILY;
  const isGlimmer = modelFamily === MUSE_GLIMMER15_MODEL_FAMILY;
  const isDs41 = modelFamily === DEEPSEEK41_MODEL_FAMILY;
  const { targetsById, quantsById, fallbackTargetId, defaultModelId } = resolveCatalogMaps(catalogOverride, modelFamily);
  const rawTargetKey = String(src.target || '').toLowerCase();
  const target = targetsById[rawTargetKey] ? rawTargetKey : fallbackTargetId;
  const spec = targetsById[target];
  const d = spec.defaults;
  const firstQuantId = isGlimmer ? 'TEGLIMMER-FISHER-2.91B' : (isFn ? 'UD-IQ4_XS' : (isTeq1 ? 'TEQ1-ACTIVE' : (isDs41 ? 'UD-IQ1_S' : Object.keys(quantsById)[0])));
  const fallbackQuant = isGlimmer ? 'TEGLIMMER-FISHER-2.91B' : (isTeq1
    ? 'TEQ1-ACTIVE'
    : (isDs41
        ? 'UD-IQ1_S'
        : (isFn
            ? (target === 'desktop' ? 'UD-IQ1_S' : (target === 't4' ? 'UD-IQ1_M' : (target === 'l4' || target === 'a100-40' ? 'UD-IQ2_XS' : (target === 'g4' ? 'UD-Q4_K_XL' : 'UD-IQ4_XS'))))
            : (quantsById[d.quant] ? d.quant : firstQuantId))));
  const quant = isDs41
    ? (typeof src.quant === 'string' && src.quant.trim() ? src.quant.trim() : 'UD-IQ1_S')
    : (quantsById[src.quant] ? src.quant : (quantsById[fallbackQuant] ? fallbackQuant : Object.keys(quantsById)[0]));
  // D158/D5: never lock engram placement — honor explicit user override with transparent warnings.
  const engram = (src.engram === 'gpu' || src.engram === 'cpu')
    ? src.engram
    : ((isFn || isTeq1 || isDs41) ? 'cpu' : d.engram);
  const pleQuant = normalizePleQuant(src.pleQuant ?? src.ple_quant, isDs41 ? DEFAULT_MODEL_FAMILY : modelFamily);
  const extraOt = sanitizeExtraOt(src.extraOt ?? src.extra_ot ?? '');
  const ctx = parseInstanceTokens(src.ctx) ?? (isTeq1 ? (target === 'l4' ? 524288 : 1048576) : (isFn ? 65536 : d.ctx));
  const kvMap = kvKibForFamily(isDs41 ? DEFAULT_MODEL_FAMILY : modelFamily);
  const defaultKvForFamily = isTeq1 ? 'h_q4_0' : d.kvType;
  const rawKvVal = String(src.kvType ?? src.kv_type ?? '').trim().toLowerCase();
  const kvType = (rawKvVal && (kvMap[rawKvVal] || KV_TYPES.includes(rawKvVal) || rawKvVal === 'fp16' || rawKvVal === 'auto'))
    ? rawKvVal
    : (kvMap[defaultKvForFamily] ? defaultKvForFamily : Object.keys(kvMap)[0]);
  const rawEngine = String(src.inferenceEngine ?? src.inference_engine ?? src.engine ?? '').trim().toLowerCase();
  const inferenceEngine = isTeq1
    ? 'tesolo-v3'
    : (['gguf', 'llamacpp', 'llama.cpp', 'tesolo-v3', 'vllm', 'ollama'].includes(rawEngine)
        ? (rawEngine === 'llama.cpp' ? 'llamacpp' : rawEngine)
        : null);
  const rawInstSlots = Number(src.instanceSlots ?? src.instance_slots);
  const instanceSlots = parseInstanceCount(rawInstSlots) ?? 1;
  const rawPerInstCtx = Number(src.perInstanceCtx ?? src.per_instance_ctx);
  const perInstanceCtx = Math.min(ctx, parseInstanceTokens(rawPerInstCtx) ?? Math.max(1, Math.floor(ctx / instanceSlots)));
  const slotsNum = Number(src.slots ?? src.backend_slots);
  const slots = parseInstanceCount(slotsNum) ?? d.slots;
  const subRaw = src.subagents ?? src.subagents_per_instance;
  const subNum = (subRaw === undefined || subRaw === null || subRaw === '') ? NaN : Number(subRaw);
  const subagents = Number.isFinite(subNum) ? Math.max(0, Math.min(16, Math.round(subNum))) : d.subagents;
  const rawSp = src.spawnDepth ?? src.spawn_depth;
  const spNum = (rawSp === undefined || rawSp === null || rawSp === '') ? NaN : Number(rawSp);
  const spawnDepth = subagents === 0
    ? 0
    : (Number.isFinite(spNum) ? Math.max(0, Math.min(2, Math.round(spNum))) : d.spawnDepth);
  const rawDepth = String(src.depth ?? d.depth).trim().toLowerCase();
  const depth = rawDepth === 'auto' || (/^\d+$/.test(rawDepth) && Number(rawDepth) >= 1 && Number(rawDepth) <= 16)
    ? rawDepth
    : 'auto';
  const parentCompNum = Number(src.parentComp ?? src.parent_comp);
  const customPctRaw = Number(src.customCompactPct);
  const customCompactPct = Number.isFinite(customPctRaw) && customPctRaw >= 0.25 && customPctRaw <= 0.95
    ? customPctRaw
    : null;
  const parentComp = Number.isFinite(parentCompNum)
    ? Math.max(8000, Math.min(MAX_EXTENDED_CTX, Math.round(parentCompNum)))
    : computeDefaultParentCompTokens(instanceSlots > 1 ? perInstanceCtx : ctx, customCompactPct);
  const rawChildComp = src.childComp ?? src.child_comp;
  const childCompNum = (rawChildComp === undefined || rawChildComp === null || rawChildComp === '') ? NaN : Number(rawChildComp);
  const childComp = subagents === 0
    ? 0
    : (Number.isFinite(childCompNum) && childCompNum >= 0
        ? (childCompNum === 0 ? 0 : Math.max(4000, Math.min(MAX_EXTENDED_CTX, Math.round(childCompNum))))
        : d.childComp);
  // Runaway guard: a paid/cloud target (Colab, Vast, Nebius, managed) must
  // never normalize to idleTimeout 0 ("never stop when idle") — that is how
  // an unattended card burns the whole balance. Local desktop GPUs may keep
  // 0 explicitly; every other target coerces 0 / missing to the 15-minute
  // default. Callers that want a different bound set a positive value.
  const parsedIdleTimeout = parseInstanceCount(src.idleTimeout ?? src.idle_timeout, 0);
  const idleTimeout = parsedIdleTimeout === 0 && target !== 'desktop' ? 15 : (parsedIdleTimeout ?? (target === 'desktop' ? 0 : 15));
  const outputLimit = parseInstanceTokens(src.outputLimit ?? src.output_limit) ?? INSTANCE_OUTPUT_LIMIT;
  const explicitModel = typeof src.model === 'string' && src.model.trim() ? src.model.trim() : '';
  const model = isFn
    ? (explicitModel && /flash-next/i.test(explicitModel) ? explicitModel : defaultModelId)
    : (isTeq1
        ? (explicitModel && /teq1/i.test(explicitModel) ? explicitModel : defaultModelId)
        : (isDs41
            ? (explicitModel || DEEPSEEK41_MODEL_FAMILY)
            : (modelFamily === QWEN4_BASE_MODEL_FAMILY
                ? (explicitModel && /base/i.test(explicitModel) ? explicitModel : defaultModelId)
                : (explicitModel && !/flash-next|teq1|qwen4-35b-base/i.test(explicitModel) ? explicitModel : defaultModelId))));
  const baseUrl = typeof src.baseUrl === 'string' && src.baseUrl.trim()
    ? src.baseUrl.trim()
    : (typeof src.base_url === 'string' && src.base_url.trim() ? src.base_url.trim() : null);
  const presetId = typeof (src.presetId ?? src.preset_id) === 'string' && String(src.presetId ?? src.preset_id).trim()
    ? String(src.presetId ?? src.preset_id).trim()
    : null;
  const rawSlot = src.slot ?? src.colabSlot ?? src.colab_slot;
  const slot = target === 'desktop'
    ? null
    : (rawSlot === 1 || rawSlot === '1' ? 1 : (rawSlot === 2 || rawSlot === '2' ? 2 : 'auto'));
  const mmapPle = Boolean(src.mmapPle ?? src.mmap_ple ?? (isFn && ['desktop', 't4', 'l4', 'a100-40'].includes(target)));
  const useMtp = src.useMtp !== undefined
    ? Boolean(src.useMtp)
    : (src.use_mtp !== undefined ? Boolean(src.use_mtp) : !(isFn && ['desktop', 't4', 'l4'].includes(target)));

  return {
    model,
    modelFamily,
    ...(inferenceEngine ? { inferenceEngine } : {}),
    target,
    ...(typeof src.cardId === 'string' && src.cardId.trim() ? { cardId: src.cardId.trim().toLowerCase() } : {}),
    ...(slot !== null ? { slot } : {}),
    ...(presetId ? { presetId } : {}),
    instanceSlots,
    perInstanceCtx,
    quant,
    engram,
    ...(pleQuant ? { pleQuant } : {}),
    ...(extraOt ? { extraOt } : {}),
    mmapPle,
    useMtp,
    ctx,
    kvType,
    slots,
    subagents,
    spawnDepth,
    depth,
    parentComp,
    ...(src.parentCompOverride ? { parentCompOverride: true } : {}),
    ...(customCompactPct !== null ? { customCompactPct } : {}),
    childComp,
    idleTimeout,
    outputLimit,
    baseUrl,
    gpuLive: typeof src.gpuLive === 'string' ? src.gpuLive : (typeof src.gpu_live === 'string' ? src.gpu_live : null),
    updatedAt: typeof src.updatedAt === 'string' ? src.updatedAt : null,
  };
}

const RENTAL_VENDOR_LABELS = { vast: 'Vast.ai', nebius: 'Nebius', hpcc: 'HPCC',
  slurm: 'HPCC', toolsenabled: 'ToolsEnabled', local: 'This computer' };

/** The provider of a rented GPU, as Instance Manager reports it. */
export function vendorDisplayLabel(vendor) {
  return RENTAL_VENDOR_LABELS[vendor] || vendor || 'Nebius';
}

/** `ToolsEnabled · Vast.ai`, only `ToolsEnabled` for our own GPUs, and `This computer` for a model that runs there. */
export function rentalPlace({ vendor, provider }, ours = 'ToolsEnabled') {
  const by = vendor || provider;
  if (by === 'local') return vendorDisplayLabel(by);
  return by && by !== 'toolsenabled' ? `${ours} · ${vendorDisplayLabel(by)}` : ours;
}

export function normalizeLeadModelInstance(raw, catalogOverride = null) {
  if (!raw || typeof raw !== 'object') return null;
  const toolsMode = validToolMode(raw.toolsMode) ? raw.toolsMode : 'on';
  if (raw.target === 'managed' && /^tegpu-[a-f0-9]{24}$/.test(raw.managedId || '')) {
    const ctx = parseInstanceTokens(raw.ctx) ?? 65536;
    const outputLimit = parseInstanceTokens(raw.outputLimit) ?? INSTANCE_OUTPUT_LIMIT;
    const rawVendor = String(raw.vendor || raw.provider || '').trim().toLowerCase();
    const vendor = /^[a-z0-9][a-z0-9 ._-]{0,39}$/.test(rawVendor) ? rawVendor : null;
    return {
      toolsMode,
      target: 'managed',
      managedId: raw.managedId,
      ...(vendor ? { vendor, provider: vendor } : {}),
      ...(raw.secureCloud === true ? { secureCloud: true } : {}),
      ...(typeof raw.region === 'string' && raw.region ? { region: raw.region } : {}),
      ...(typeof raw.tier === 'string' && raw.tier ? { tier: raw.tier } : {}),
      ...(typeof raw.presetId === 'string' && raw.presetId ? { presetId: raw.presetId } : {}),
      ...(typeof raw.engine === 'string' && raw.engine ? { engine: raw.engine } : {}),
      slot: null,
      gpu: String(raw.gpu || 'GPU'),
      model: String(raw.model || ''),
      endpointUrl: raw.endpointUrl,
      tools: raw.tools !== false,
      attached: !raw.detached,
      ...(raw.detached ? { detached: true } : {}),
      instanceSlots: parseInstanceCount(raw.instanceSlots) ?? 1,
      ctx,
      perInstanceCtx: ctx,
      outputLimit,
      ...(raw.outputOverride ? { outputOverride: true } : {}),
      maxConcurrentSubagents: raw.tools === false ? 0 : (parseInstanceCount(raw.maxConcurrentSubagents, 0) ?? 2),
      compactThresholdChars: computeCompactThresholdChars(ctx),
      depth: raw.depth ?? 'auto',
      updatedAt: raw.updatedAt,
    };
  }
  if (raw.target === 'server') {
    // A model server that was started without TEHarness. What it serves and how it was set up, it says itself.
    const ctx = parseInstanceTokens(raw.ctx) ?? 65536;
    const name = (value, max = 80) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null);
    return {
      toolsMode,
      target: 'server',
      place: name(raw.place) || 'This computer',
      endpointUrl: name(raw.endpointUrl, 400),
      engine: name(raw.engine),
      gpu: name(raw.gpu),
      modelFamily: knownModelFamily(raw.modelFamily) || knownModelFamily(raw.model),
      model: name(raw.model, 400),
      instanceSlots: parseInstanceCount(raw.instanceSlots) ?? null,
      ctx,
      perInstanceCtx: ctx,
      outputLimit: parseInstanceTokens(raw.outputLimit) ?? INSTANCE_OUTPUT_LIMIT,
      ...(raw.outputOverride ? { outputOverride: true } : {}),
      maxConcurrentSubagents: parseInstanceCount(raw.maxConcurrentSubagents, 0) ?? 2,
      compactThresholdChars: computeCompactThresholdChars(ctx),
      depth: String(raw.depth ?? 'auto'),
      ...(raw.viaEntry ? { viaEntry: true } : {}),
      ...(raw.detached ? { detached: true } : { attached: true }),
      ...(typeof raw.updatedAt === 'string' && raw.updatedAt ? { updatedAt: raw.updatedAt } : {}),
    };
  }
  const saidFamily = raw.modelFamily ?? raw.model_family;
  const runningFamily = knownModelFamily(saidFamily) || knownModelFamily(raw.model) || (
    typeof raw.model === 'string' && /glimmer[-_.]?1\.?5|teglimmer/i.test(raw.model)
      ? MUSE_GLIMMER15_MODEL_FAMILY
      : (typeof raw.model === 'string' && /flash-next|flash_next|125b/i.test(raw.model) ? FLASH_NEXT_MODEL_FAMILY : null)
  );
  // The catalog of settings needs a family. The binding itself only keeps the one that is known.
  const modelFamily = runningFamily || DEFAULT_MODEL_FAMILY;
  const isFn = modelFamily === FLASH_NEXT_MODEL_FAMILY;
  const { targetsById, quantsById, fallbackTargetId, defaultModelId } = resolveCatalogMaps(catalogOverride, modelFamily);
  const rawTargetKey = String(raw.target || '').toLowerCase();
  const target = targetsById[rawTargetKey] ? rawTargetKey : fallbackTargetId;
  const spec = targetsById[target];
  const rawSlot = raw.slot ?? raw.colabSlot ?? raw.colab_slot;
  const slot = target === 'desktop'
    ? null
    : (colabSlotNumber(rawSlot) || 1);
  const endpointRaw = raw.endpointUrl ?? raw.endpoint_url ?? raw.baseUrl ?? raw.base_url;
  const endpointUrl = typeof endpointRaw === 'string' && endpointRaw.trim() ? endpointRaw.trim() : null;
  const presetRaw = raw.presetId ?? raw.preset_id ?? raw.lockedPresetId ?? raw.locked_preset_id;
  const presetId = typeof presetRaw === 'string' && presetRaw.trim() ? presetRaw.trim() : null;
  const presetSpec = presetId
    ? (catalogOverride?.presetById?.[presetId]
        || RAW_CARD_PRESETS.find((p) => p.id === presetId)
        || catalogOverride?.catalogPresetById?.[presetId]
        || RAW_INSTANCE_MANAGER_PRESETS.find((p) => p.id === presetId)
        || null)
    : null;
  const rawInstSlots = Number(raw.instanceSlots ?? raw.instance_slots ?? presetSpec?.instanceSlots ?? 1);
  const instanceSlots = parseInstanceCount(rawInstSlots) ?? 1;
  const ctx = parseInstanceTokens(raw.ctx) ?? presetSpec?.config?.ctx ?? spec.defaults.ctx;
  const rawPerInstCtx = Number(raw.perInstanceCtx ?? raw.per_instance_ctx ?? presetSpec?.config?.perInstanceCtx);
  const perInstanceCtx = Math.min(ctx, parseInstanceTokens(rawPerInstCtx) ?? Math.max(1, Math.floor(ctx / instanceSlots)));
  const firstQuantId = Object.keys(quantsById)[0];
  const quant = quantsById[raw.quant]
    ? raw.quant
    : (quantsById[presetSpec?.config?.quant]
        ? presetSpec.config.quant
        : !runningFamily ? null : (quantsById[spec.defaults.quant] ? spec.defaults.quant : firstQuantId));
  const pleQuant = normalizePleQuant(raw.pleQuant ?? raw.ple_quant ?? presetSpec?.config?.pleQuant, modelFamily);
  const subRaw = raw.maxConcurrentSubagents ?? raw.subagents ?? presetSpec?.config?.subagents;
  const subNum = (subRaw === undefined || subRaw === null || subRaw === '') ? NaN : Number(subRaw);
  const maxConcurrentSubagents = Number.isFinite(subNum)
    ? Math.max(0, Math.min(16, Math.round(subNum)))
    : spec.defaults.subagents;
  const customPctRaw = Number(raw.customCompactPct);
  const customCompactPct = Number.isFinite(customPctRaw) && customPctRaw >= 0.25 && customPctRaw <= 0.95
    ? customPctRaw
    : null;
  const explicitOverride = Boolean(raw.parentCompOverride);
  const compCharsNum = Number(raw.compactThresholdChars);
  const parentCompNum = Number(raw.parentComp ?? raw.parent_comp);
  const compCtxBase = instanceSlots > 1 ? perInstanceCtx : ctx;
  let compactThresholdChars;
  if (customCompactPct !== null) {
    compactThresholdChars = computeCompactThresholdChars(compCtxBase, customCompactPct);
  } else if (explicitOverride && Number.isFinite(compCharsNum) && compCharsNum >= 32_000) {
    compactThresholdChars = Math.round(compCharsNum);
  } else if (explicitOverride && Number.isFinite(parentCompNum) && parentCompNum >= 8000) {
    compactThresholdChars = Math.max(32_000, Math.round(parentCompNum) * 4);
  } else {
    compactThresholdChars = computeCompactThresholdChars(compCtxBase);
  }
  const rawDepth = String(raw.depth ?? presetSpec?.config?.depth ?? spec.defaults.depth).trim().toLowerCase();
  const depth = rawDepth === 'auto' || (/^\d+$/.test(rawDepth) && Number(rawDepth) >= 1 && Number(rawDepth) <= 16)
    ? rawDepth
    : 'auto';
  const model = typeof raw.model === 'string' && raw.model.trim()
    ? raw.model.trim()
    : (runningFamily ? (isFn ? 'qwen3.8-flash-next' : defaultModelId) : null);
  return {
    toolsMode,
    target,
    slot,
    endpointUrl,
    modelFamily: runningFamily,
    model,
    ...(pleQuant ? { pleQuant } : {}),
    instanceSlots,
    ...(instanceSlots > 1 ? { perInstanceCtx } : {}),
    slots: parseInstanceCount(raw.slots ?? raw.backend_slots) ?? presetSpec?.config?.slots ?? spec.defaults.slots,
    // Same runaway guard as normalizeInstanceState: cloud targets never 0.
    idleTimeout: (() => { const v = parseInstanceCount(raw.idleTimeout ?? raw.idle_timeout, 0); return v === 0 && target !== 'desktop' ? 15 : (v ?? (target === 'desktop' ? 0 : 15)); })(),
    outputLimit: parseInstanceTokens(raw.outputLimit ?? raw.output_limit) ?? INSTANCE_OUTPUT_LIMIT,
    ...(raw.outputOverride ? { outputOverride: true } : {}),
    ...(raw.viaEntry ? { viaEntry: true } : {}),
    ...(raw.detached ? { detached: true } : {}),
    ...(typeof raw.allocationId === 'string' && raw.allocationId ? { allocationId: raw.allocationId } : {}),
    ...(presetId ? { presetId } : {}),
    ctx,
    quant,
    maxConcurrentSubagents,
    compactThresholdChars,
    ...(customCompactPct !== null ? { customCompactPct } : {}),
    ...(explicitOverride ? { parentCompOverride: true } : {}),
    depth,
    ...(raw.reusedAllocation || raw.reused_allocation ? { reusedAllocation: true } : {}),
    ...(raw.attached ? { attached: true } : {}),
    ...(typeof raw.updatedAt === 'string' && raw.updatedAt ? { updatedAt: raw.updatedAt } : {}),
  };
}

export function resolveEffectiveLeadInstance(lead, globalModelInstance) {
  const leadBinding = normalizeLeadModelInstance(lead?.modelInstance);
  if (leadBinding) {
    return {
      source: 'lead',
      toolsMode: instanceToolMode(leadBinding),
      managedId: leadBinding.managedId,
      ...(leadBinding.managedId ? { tools: leadBinding.tools !== false } : {}),
      target: leadBinding.target,
      slot: leadBinding.slot,
      endpointUrl: leadBinding.endpointUrl,
      baseUrl: leadBinding.endpointUrl,
      modelFamily: leadBinding.modelFamily || null,
      model: leadBinding.model || null,
      pleQuant: leadBinding.pleQuant || '',
      instanceSlots: leadBinding.instanceSlots || 1,
      perInstanceCtx: leadBinding.perInstanceCtx || leadBinding.ctx,
      presetId: leadBinding.presetId || null,
      ctx: leadBinding.ctx,
      outputLimit: leadBinding.outputLimit,
      detached: Boolean(leadBinding.detached),
      quant: leadBinding.quant,
      subagents: leadBinding.maxConcurrentSubagents,
      maxConcurrentSubagents: leadBinding.maxConcurrentSubagents,
      compactThresholdChars: leadBinding.compactThresholdChars,
      depth: leadBinding.depth,
      reusedAllocation: Boolean(leadBinding.reusedAllocation),
      attached: Boolean(leadBinding.attached),
    };
  }
  const g = normalizeInstanceState(globalModelInstance);
  const globalCompactChars = globalModelInstance?.parentCompOverride
    ? Math.max(32_000, (g.parentComp || computeDefaultParentCompTokens(g.ctx)) * 4)
    : computeCompactThresholdChars(g.instanceSlots > 1 ? g.perInstanceCtx : g.ctx, globalModelInstance?.customCompactPct);
  return {
    source: 'global',
    target: g.target,
    slot: g.target === 'desktop' ? null : (colabSlotNumber(g.slot) || null),
    endpointUrl: g.baseUrl,
    baseUrl: g.baseUrl,
    modelFamily: g.modelFamily || DEFAULT_MODEL_FAMILY,
    model: g.model || null,
    pleQuant: g.pleQuant || '',
    instanceSlots: g.instanceSlots || 1,
    perInstanceCtx: g.perInstanceCtx || g.ctx,
    presetId: g.presetId || null,
    ctx: g.ctx,
    outputLimit: g.outputLimit,
    quant: g.quant,
    subagents: g.subagents,
    maxConcurrentSubagents: g.subagents,
    compactThresholdChars: globalCompactChars,
    depth: g.depth,
    reusedAllocation: false,
    attached: false,
  };
}

export function normalizeRunnerSlots(runnerStatus, runnerCfg = null) {
  const desktopUrl = runnerCfg?.desktopBaseUrl || DEFAULT_DESKTOP_URL;
  const rawSlots = runnerStatus && typeof runnerStatus === 'object' && runnerStatus.slots && typeof runnerStatus.slots === 'object'
    ? runnerStatus.slots
    : null;
  const legacyActive = runnerStatus?.colab_active || runnerStatus?.active_colab || null;

  const parseBoundWindows = (rawList) => (Array.isArray(rawList) ? rawList : [])
    .filter((w) => w && typeof w === 'object')
    .map((w) => ({
      windowId: typeof (w.windowId ?? w.window_id ?? w.session_id ?? w.id) === 'string' ? String(w.windowId ?? w.window_id ?? w.session_id ?? w.id) : '',
      pid: Number.isFinite(Number(w.windowPid ?? w.window_pid ?? w.pid)) ? Number(w.windowPid ?? w.window_pid ?? w.pid) : null,
      attachedAt: typeof (w.attachedAt ?? w.attached_at) === 'string' ? String(w.attachedAt ?? w.attached_at) : null,
      label: typeof w.label === 'string' && w.label.trim() ? w.label.trim() : null,
      kind: typeof w.kind === 'string' && w.kind.trim() ? w.kind.trim() : null,
      owner: typeof w.owner === 'string' && w.owner.trim() ? w.owner.trim() : null,
      status: typeof w.status === 'string' && w.status.trim() ? w.status.trim() : null,
      presetId: typeof (w.presetId ?? w.preset_id) === 'string' && String(w.presetId ?? w.preset_id).trim() ? String(w.presetId ?? w.preset_id).trim() : null,
    }));

  const buildSlot = (slotNum, defaultPort, defaultUrl) => {
    const raw = rawSlots?.[String(slotNum)] || rawSlots?.[slotNum]
      || (slotNum === 1 && legacyActive && typeof legacyActive === 'object' ? legacyActive : null);
    const active = Boolean(raw?.active);
    const allocatedOnly = Boolean(raw?.allocatedOnly ?? raw?.allocated_only);
    const target = typeof raw?.target === 'string' && RAW_TARGET_BY_ID[raw.target.toLowerCase()]
      ? raw.target.toLowerCase()
      : null;
    const portNum = Number(raw?.port);
    const port = Number.isFinite(portNum) && portNum > 0 ? Math.round(portNum) : defaultPort;
    const epRaw = raw?.endpointUrl ?? raw?.endpoint_url;
    const endpointUrl = typeof epRaw === 'string' && epRaw.trim() ? epRaw.trim() : defaultUrl;
    const instSlotsNum = Number(raw?.instanceSlots ?? raw?.instance_slots);
    const instanceSlots = active
      ? (Number.isFinite(instSlotsNum) && instSlotsNum >= 1 ? Math.round(instSlotsNum) : 1)
      : null;
    const boundWindows = active ? parseBoundWindows(raw?.boundWindows ?? raw?.bound_windows ?? raw?.attached_windows) : [];
    const boundWindowCount = active
      ? Math.max(boundWindows.length, Number.isFinite(Number(raw?.boundWindowCount ?? raw?.bound_window_count)) ? Number(raw.boundWindowCount ?? raw.bound_window_count) : 0)
      : 0;
    const lockedPresetId = active && typeof (raw?.lockedPresetId ?? raw?.locked_preset_id ?? raw?.presetId ?? raw?.preset_id) === 'string'
      ? String(raw.lockedPresetId ?? raw.locked_preset_id ?? raw.presetId ?? raw.preset_id).trim() || null
      : null;
    const lockedPresetConfig = active && (raw?.lockedPresetConfig || raw?.locked_preset_config) && typeof (raw.lockedPresetConfig || raw.locked_preset_config) === 'object'
      ? (raw.lockedPresetConfig || raw.locked_preset_config)
      : null;
    const mfRaw = raw?.modelFamily ?? raw?.model_family;
    const modelFamily = active ? knownModelFamily(mfRaw) : null;
    return {
      slot: slotNum,
      allocationId: String(raw?.allocation_id || raw?.allocationId || ''),
      port,
      endpointUrl,
      active,
      allocatedOnly,
      healthy: Boolean(raw?.healthy),
      target,
      gpu: typeof raw?.gpu === 'string' && raw.gpu.trim() ? raw.gpu.trim() : null,
      gpuLive: typeof (raw?.gpuLive ?? raw?.gpu_live) === 'string' && String(raw.gpuLive ?? raw.gpu_live).trim()
        ? String(raw.gpuLive ?? raw.gpu_live).trim()
        : null,
      profile: typeof raw?.profile === 'string' && raw.profile.trim() ? raw.profile.trim() : null,
      account: typeof raw?.account === 'string' && raw.account.trim() ? raw.account.trim() : null,
      modelFamily,
      pleQuant: typeof (raw?.pleQuant ?? raw?.ple_quant) === 'string' && String(raw.pleQuant ?? raw.ple_quant).trim()
        ? String(raw.pleQuant ?? raw.ple_quant).trim()
        : null,
      model: typeof (raw?.modelId ?? raw?.model_id ?? raw?.model) === 'string' && String(raw.modelId ?? raw.model_id ?? raw.model).trim()
        ? String(raw.modelId ?? raw.model_id ?? raw.model).trim()
        : null,
      modelLabel: typeof (raw?.modelLabel ?? raw?.model_label) === 'string' && String(raw.modelLabel ?? raw.model_label).trim()
        ? String(raw.modelLabel ?? raw.model_label).trim()
        : null,
      quant: typeof raw?.quant === 'string' && raw.quant.trim() ? raw.quant.trim() : null,
      engram: typeof raw?.engram === 'string' && raw.engram.trim() ? raw.engram.trim() : null,
      extraOt: typeof (raw?.extraOt ?? raw?.extra_ot) === 'string' ? String(raw.extraOt ?? raw.extra_ot).trim() : '',
      ctx: Number.isFinite(Number(raw?.ctx)) ? Number(raw.ctx) : null,
      nSlots: Number.isFinite(Number(raw?.nSlots ?? raw?.n_slots ?? raw?.slots)) ? Number(raw.nSlots ?? raw.n_slots ?? raw.slots) : null,
      kvType: typeof (raw?.kvType ?? raw?.kv_type) === 'string' && String(raw.kvType ?? raw.kv_type).trim()
        ? String(raw.kvType ?? raw.kv_type).trim()
        : null,
      presetId: typeof (raw?.presetId ?? raw?.preset_id) === 'string' ? String(raw.presetId ?? raw.preset_id).trim() || null : null,
      lockedPresetId,
      lockedPresetConfig,
      instanceSlots,
      boundWindows,
      boundWindowCount,
      boundLeads: [],
      boundCount: boundWindowCount,
      freeInstanceSlots: active && !allocatedOnly ? Math.max(0, (instanceSlots || 1) - boundWindowCount) : 0,
      sessionName: typeof (raw?.sessionName ?? raw?.session_name) === 'string' ? String(raw.sessionName ?? raw.session_name).trim() || null : null,
      idleTimeoutMin: Number.isFinite(Number(raw?.idleTimeoutMin ?? raw?.idle_timeout_min)) ? Number(raw.idleTimeoutMin ?? raw.idle_timeout_min) : null,
      startedAt: typeof (raw?.startedAt ?? raw?.started_at) === 'string' ? String(raw.startedAt ?? raw.started_at) : null,
      launchActive: Boolean(raw?.launchActive ?? raw?.launch_active),
    };
  };

  const slots = {};
  for (const n of COLAB_SLOT_NUMS) {
    slots[n] = buildSlot(n, 18109 + n, n === 1 && runnerCfg?.colabBaseUrl && !runnerCfg?.colabSlot1BaseUrl
      ? runnerCfg.colabBaseUrl : colabSlotUrl(runnerCfg, n));
  }
  const rawDesk = runnerStatus?.desktop && typeof runnerStatus.desktop === 'object' ? runnerStatus.desktop : {};
  const deskHealthy = Boolean(rawDesk.healthy);
  const deskActive = rawDesk.active !== undefined ? Boolean(rawDesk.active) : deskHealthy;
  const deskInstSlots = Number.isFinite(Number(rawDesk.instanceSlots ?? rawDesk.instance_slots))
    ? Math.max(1, Math.round(Number(rawDesk.instanceSlots ?? rawDesk.instance_slots)))
    : 1;
  const deskBoundWindows = deskActive ? parseBoundWindows(rawDesk.boundWindows ?? rawDesk.bound_windows) : [];
  const deskBoundWinCount = deskActive
    ? Math.max(deskBoundWindows.length, Number.isFinite(Number(rawDesk.boundWindowCount ?? rawDesk.bound_window_count)) ? Number(rawDesk.boundWindowCount ?? rawDesk.bound_window_count) : 0)
    : 0;
  const deskEnv = rawDesk.backend_env && typeof rawDesk.backend_env === 'object' ? rawDesk.backend_env : null;
  const deskEngine = String(rawDesk.inferenceEngine ?? rawDesk.inference_engine ?? rawDesk.engine ?? deskEnv?.QWEN4_ENGINE ?? '').trim().toLowerCase();
  const deskModelStr = String(deskEnv?.QWEN4_MODEL || rawDesk.model || '').trim();
  const deskModelFamily = rawDesk.modelFamily ?? rawDesk.model_family
    ? knownModelFamily(rawDesk.modelFamily ?? rawDesk.model_family)
    : (deskEngine === 'tesolo-glimmer' || /glimmer[-_.]?1\.?5|teglimmer/i.test(deskModelStr)
        ? MUSE_GLIMMER15_MODEL_FAMILY
        : (deskEngine === 'tesolo-v3' || deskEngine === 'tesolo-v2'
            ? QWEN4_TEQ1_MODEL_FAMILY
            : (/flash-next/i.test(deskModelStr) ? FLASH_NEXT_MODEL_FAMILY : null)));
  const deskModelLabel = typeof (rawDesk.modelLabel ?? rawDesk.model_label) === 'string' && String(rawDesk.modelLabel ?? rawDesk.model_label).trim()
    ? String(rawDesk.modelLabel ?? rawDesk.model_label).trim()
    : (MODEL_FAMILIES[deskModelFamily]?.short || null);
  const deskQuant = typeof rawDesk.quant === 'string' && rawDesk.quant.trim()
    ? rawDesk.quant.trim()
    : (deskModelFamily === MUSE_GLIMMER15_MODEL_FAMILY
        ? 'TEGLIMMER-FISHER-2.91B'
        : (deskModelFamily === QWEN4_TEQ1_MODEL_FAMILY ? 'TEQ1-ACTIVE' : null));
  const desktop = {
    slot: 0,
    active: deskActive,
    healthy: deskHealthy,
    endpointUrl: desktopUrl,
    port: 18100,
    target: 'desktop',
    gpu: rawDesk.gpu && typeof rawDesk.gpu === 'object' ? rawDesk.gpu : null,
    gpuLive: typeof rawDesk.gpu?.name === 'string' ? rawDesk.gpu.name : (typeof rawDesk.gpu_name === 'string' ? rawDesk.gpu_name : null),
    inferenceEngine: deskEngine || null,
    modelFamily: deskModelFamily,
    modelLabel: deskModelLabel,
    quant: deskQuant,
    model: typeof rawDesk.model === 'string' && rawDesk.model.trim()
      ? rawDesk.model.trim()
      : (MODEL_FAMILIES[deskModelFamily]?.modelId || null),
    ctx: Number.isFinite(Number(rawDesk.ctx ?? deskEnv?.QWEN4_CTX)) ? Number(rawDesk.ctx ?? deskEnv?.QWEN4_CTX) : null,
    perInstanceCtx: Number.isFinite(Number(rawDesk.perInstanceCtx ?? rawDesk.per_instance_ctx)) ? Number(rawDesk.perInstanceCtx ?? rawDesk.per_instance_ctx) : null,
    nSlots: Number.isFinite(Number(rawDesk.slots ?? rawDesk.n_slots ?? deskEnv?.QWEN4_SLOTS)) ? Number(rawDesk.slots ?? rawDesk.n_slots ?? deskEnv?.QWEN4_SLOTS) : null,
    kvType: typeof (rawDesk.kvType ?? rawDesk.kv_type ?? deskEnv?.QWEN4_KV_TYPE) === 'string' ? String(rawDesk.kvType ?? rawDesk.kv_type ?? deskEnv?.QWEN4_KV_TYPE) : null,
    presetId: typeof (rawDesk.lockedPresetId ?? rawDesk.locked_preset_id ?? rawDesk.presetId ?? rawDesk.preset_id) === 'string'
      ? String(rawDesk.lockedPresetId ?? rawDesk.locked_preset_id ?? rawDesk.presetId ?? rawDesk.preset_id).trim() || null
      : null,
    lockedPresetId: typeof (rawDesk.lockedPresetId ?? rawDesk.locked_preset_id ?? rawDesk.presetId ?? rawDesk.preset_id) === 'string'
      ? String(rawDesk.lockedPresetId ?? rawDesk.locked_preset_id ?? rawDesk.presetId ?? rawDesk.preset_id).trim() || null
      : null,
    windowCapReported: rawDesk.instanceSlots != null || rawDesk.instance_slots != null,
    instanceSlots: deskInstSlots,
    boundWindows: deskBoundWindows,
    boundWindowCount: deskBoundWinCount,
    boundLeads: [],
    boundCount: deskBoundWinCount,
    freeInstanceSlots: deskActive ? Math.max(0, deskInstSlots - deskBoundWinCount) : deskInstSlots,
  };
  const rawComm = runnerStatus?.community && typeof runnerStatus.community === 'object'
    ? runnerStatus.community
    : null;
  const community = rawComm
    ? {
        version: typeof (rawComm.version ?? rawComm.community_version) === 'string'
          ? String(rawComm.version ?? rawComm.community_version).trim()
          : null,
        bankGeneration: typeof (rawComm.bankGeneration ?? rawComm.bank_generation) === 'string'
          ? String(rawComm.bankGeneration ?? rawComm.bank_generation).trim()
          : null,
        adapterCount: Number.isFinite(Number(rawComm.adapterCount ?? rawComm.adapter_count))
          ? Number(rawComm.adapterCount ?? rawComm.adapter_count)
          : null,
        manifestSha256: typeof (rawComm.manifestSha256 ?? rawComm.manifest_sha256) === 'string'
          ? String(rawComm.manifestSha256 ?? rawComm.manifest_sha256).trim()
          : null,
        quantAgnosticVerified: Boolean(rawComm.quantAgnosticVerified ?? rawComm.quant_agnostic_verified),
        desktopReloadPending: Boolean(rawComm.desktopReloadPending ?? rawComm.desktop_reload_pending),
      }
    : null;
  const pricing = extractLivePricing(runnerStatus);
  return { desktop, slots, community, pricing };
}

export function normalizeInstanceEndpointUrl(raw) {
  const value = String(raw || '').trim();
  if (!value) return null;
  try {
    const u = new URL(value);
    const proto = u.protocol.toLowerCase();
    let host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host === '::1') host = '127.0.0.1';
    const port = u.port ? `:${u.port}` : '';
    const pathname = u.pathname.replace(/\/+$/, '');
    return `${proto}//${host}${port}${pathname}`;
  } catch {
    return value.replace(/\/+$/, '').toLowerCase();
  }
}

export function mergeBoundLeadsIntoPool(pool, leads = [], options = {}) {
  if (!pool || typeof pool !== 'object') return pool;
  const bySlot = Object.fromEntries(ALL_GPU_SLOTS.map((n) => [n, []]));
  const desktopEndpointUrl = normalizeInstanceEndpointUrl(options?.desktopEndpointUrl || pool.desktop?.endpointUrl);
  const customProviders = Array.isArray(options?.customProviders) ? options.customProviders : [];
  const customProviderById = customProviders.length
    ? new Map(customProviders.filter((c) => c && c.id).map((c) => [c.id, c]))
    : null;
  for (const l of Array.isArray(leads) ? leads : []) {
    if (!l || l.twinOf || l.archived) continue;
    const mi = l.modelInstance;
    if (mi && typeof mi === 'object') {
      if (mi.detached || mi.managedId || mi.target === 'server') continue;
      const isDesktop = String(mi.target || '').toLowerCase() === 'desktop' || mi.slot === 0 || mi.slot === null;
      const slotNum = isDesktop ? 0 : (colabSlotNumber(mi.slot) || 1);
      // Count local/custom leads (or explicitly Colab-bound leads) toward slot occupancy.
      if (isDesktop && l.provider !== 'custom' && !l.customProviderId) continue;
      bySlot[slotNum].push({
        id: l.id,
        name: l.name || l.id,
        model: mi.model || l.model || null,
        modelFamily: mi.modelFamily || null,
        presetId: mi.presetId || null,
        toolsMode: instanceToolMode(mi),
        status: l.status || 'idle',
      });
      continue;
    }
    // Count custom leads targeting the Desktop instance endpoint even when modelInstance is absent
    // (e.g., leads forked before modelInstance inheritance or switched directly to the local provider).
    if (desktopEndpointUrl && l.provider === 'custom' && l.customProviderId && customProviderById) {
      const cp = customProviderById.get(l.customProviderId);
      if (cp && cp.kind !== 'custom-cli' && normalizeInstanceEndpointUrl(cp.baseUrl) === desktopEndpointUrl) {
        bySlot[0].push({
          id: l.id,
          name: l.name || l.id,
          model: l.model || cp.model || null,
          modelFamily: pool.desktop?.modelFamily || null,
          presetId: pool.desktop?.presetId || null,
          toolsMode: 'on',
          status: l.status || 'idle',
        });
      }
    }
  }
  const applyTo = (entry, slotNum) => {
    if (!entry || typeof entry !== 'object') return;
    const boundLeads = bySlot[slotNum] || [];
    const leadIds = new Set(boundLeads.map((b) => b.id));
    const extWindows = (Array.isArray(entry.boundWindows) ? entry.boundWindows : [])
      .filter((w) => !w.windowId || !leadIds.has(w.windowId));
    const totalBound = Math.max(boundLeads.length + extWindows.length, entry.boundWindowCount || 0);
    // Legacy runners report desktop health but no window limit. Keep the
    // current TEHarness configuration when there is no runner allocation.
    if (slotNum === 0 && !entry.windowCapReported && boundLeads.length) {
      const current = boundLeads.map((b) => leads.find((l) => l.id === b.id)?.modelInstance).find(Boolean);
      if (current) {
        entry.instanceSlots = current.instanceSlots || 1;
        entry.lockedPresetId = current.presetId || null;
        entry.lockedPresetConfig = presetToLockedConfig({ ...current, subagents: current.maxConcurrentSubagents });
      }
    }
    const teOrch = boundLeads.some((b) => {
      const lead = leads.find((l) => l.id === b.id);
      return lead?.te?.kind === 'orch' && Boolean(lead.te.gpu);
    });
    const rawSlots = Math.max(1, Number(entry.nSlots || entry.instanceSlots) || 1);
    const cap = teOrch ? 1 : rawSlots;
    entry.nSlots = rawSlots;
    entry.teOrch = teOrch;
    entry.windowCap = cap;
    if (teOrch) {
      entry.instanceSlots = 1;
    }
    entry.boundLeads = boundLeads;
    entry.extWindows = extWindows;
    entry.boundCount = totalBound;
    entry.freeInstanceSlots = (entry.active && !entry.allocatedOnly) ? Math.max(0, cap - totalBound) : (slotNum === 0 ? cap : 0);
    entry.full = Boolean(teOrch && totalBound >= 1);
    const primaryLead = boundLeads.length ? leads.find((l) => l.id === boundLeads[0].id) : null;
    const js = formatGpuJobStatus({
      boundLeads,
      extWindows,
      teOrchPool: primaryLead?.teOrchPool || null,
      busySlots: entry.busySlots,
      nSlots: entry.nSlots || entry.maxSlots || entry.instanceSlots,
      waitingCount: entry.waitingCount ?? entry.queuedRequests,
      active: entry.active,
      healthy: entry.healthy,
      launchActive: entry.launchActive,
      reconnecting: entry.reconnecting,
      allocatedOnly: entry.allocatedOnly,
      aggregateTokPerSec: entry.aggregateTokPerSec ?? null,
      promptTokPerSec: entry.promptTokPerSec ?? null,
    });
    entry.jobStatus = js.jobStatus;
    entry.jobState = js.jobState;
  };
  applyTo(pool.desktop, 0);
  if (pool.slots) {
    for (const n of COLAB_SLOT_NUMS) applyTo(pool.slots[n] || pool.slots[String(n)], n);
  }
  return pool;
}

export const INSTANCE_OUTPUT_LIMIT = 8192;
export const INSTANCE_PRICING_TTL_MS = 120_000;

// Parse exact token counts. 1.5K is 1536, never rounded to the nearest menu item.
export function parseInstanceTokens(raw) {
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

export function parseInstanceCount(raw, min = 1) {
  const value = String(raw ?? '').trim();
  const n = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(n) && n >= min && n <= 0x7fffffff ? n : null;
}

export function formatInstanceTokens(raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) return '—';
  if (n >= 1048576 && n % 524288 === 0) return String(n / 1048576) + 'M';
  return n % 1024 === 0 ? String(n / 1024) + 'K' : n.toLocaleString('en-US');
}

export function instanceSettingsError(raw) {
  for (const [field, min] of [['instanceSlots', 1], ['slots', 1], ['idleTimeout', 0]]) {
    if (raw?.[field] != null && parseInstanceCount(raw[field], min) == null) {
      return field + ' must be a whole number of at least ' + min + '.';
    }
  }
  // Runaway guard: idleTimeout 0 ("never stop when idle") is only allowed
  // for a local desktop GPU. A cloud/paid target with an explicit target
  // must set a positive idle timeout.
  if (raw?.target && raw.target !== 'desktop' && parseInstanceCount(raw.idleTimeout ?? raw.idle_timeout, 0) === 0) {
    return 'idleTimeout must be a positive number of minutes for a cloud instance (0 would run forever when idle).';
  }
  for (const field of ['ctx', 'outputLimit']) {
    if (raw?.[field] != null && parseInstanceTokens(raw[field]) == null) {
      return field + ' needs a positive whole token count, for example 16K.';
    }
  }
  return null;
}

export function instanceLaunchConfig(body, preset, catalog) {
  const base = preset?.config || {};
  const merged = { ...base, ...body, ...(preset ? { presetId: preset.id } : {}) };
  if (preset && ((body.ctx != null && parseInstanceTokens(body.ctx) !== base.ctx)
      || (body.instanceSlots != null && Number(body.instanceSlots) !== base.instanceSlots))) {
    // Tuning a preset must recompute the context each lead can actually use.
    if (body.perInstanceCtx == null) delete merged.perInstanceCtx;
    if (!body.parentCompOverride) delete merged.parentComp;
  }
  return normalizeInstanceState(merged, catalog);
}

// Some private runners expose current usage through account-status and
// include cached or historical prices alongside it. Use the current reading
// only, without importing previous rates, estimated hours, or dollar values.
export function pricingFromActiveAccount(status, sampledAt = Date.now()) {
  const auth = status?.colab_auth || status;
  const active = auth?.profile;
  const data = { source: 'colab_ccu', fetched_epoch: sampledAt / 1000, active_profile: active, targets: {}, accounts: {} };
  if (!auth?.authenticated || !active || auth?.simulated || status?.simulated || status?.ok === false) return data;
  const account = Array.isArray(auth.accounts) && auth.accounts.find((row) => row.key === active);
  const row = {
    rate_cu_hr: auth.rate_cu_hr,
    balance_cu: auth.balance_cu,
    assignments_count: auth.active_assignments,
    targets: {},
  };
  const eligRaw = Array.isArray(account?.eligible_gpus) ? account.eligible_gpus
    : (Array.isArray(auth.eligible_gpus) ? auth.eligible_gpus : null);
  const ineligRaw = Array.isArray(account?.ineligible_gpus) ? account.ineligible_gpus
    : (Array.isArray(auth.ineligible_gpus) ? auth.ineligible_gpus : null);
  const eligSet = eligRaw ? new Set(eligRaw.map((g) => String(g || '').trim().toUpperCase())) : null;
  const ineligSet = ineligRaw ? new Set(ineligRaw.map((g) => String(g || '').trim().toUpperCase())) : null;
  for (const [tid, fam] of [['t4', 'T4'], ['l4', 'L4'], ['a100-40', 'A100'], ['a100', 'A100'], ['g4', 'G4'], ['h100', 'H100']]) {
    const elig = ineligSet?.has(fam) ? false : (eligSet ? eligSet.has(fam) : null);
    if (typeof elig === 'boolean') row.targets[tid] = { eligible: elig };
  }
  const items = account?.session_details;
  if (row.assignments_count === 1 && items?.length === 1 && account.authenticated && account.active !== false) {
    const hardware = String(items[0].hardware || '').trim().toLowerCase();
    const shape = String(items[0].shape ?? '').trim().toLowerCase();
    const id = /(?:^|\W)a100(?:\W|$)/.test(hardware)
      ? (/\b40\s*g(?:i?b)?\b/.test(hardware) || shape === '0' || shape === 'standard' ? 'a100-40'
          : (/\b80\s*g(?:i?b)?\b/.test(hardware) || shape === '1' || shape === 'high_ram' || shape === 'high-ram' ? 'a100' : ''))
      : hardware.match(/(?:^|\W)(t4|l4|g4|h100)(?:\W|$)/)?.[1];
    if (id) row.targets[id] = { ...row.targets[id], source: 'live_ccu_info', live_now: true, observed_account: active, rate_cu_hr: row.rate_cu_hr };
  }
  data.accounts[active] = row;
  return data;
}

export function instancePricingFresh(pricing, now = Date.now()) {
  const age = now - Date.parse(pricing?.fetchedAt);
  return pricing?.source === 'live_colab' && Number.isFinite(age) && age >= 0 && age < INSTANCE_PRICING_TTL_MS;
}

// True when Colab reports this GPU's CU/h right now (it does so only for an assigned GPU).
export function instanceRateLive(pricing, target, now = Date.now()) {
  if (target === 'desktop') return true;
  const entry = pricing?.targets?.[target];
  return instancePricingFresh(pricing, now) && entry?.liveNow === true && Number.isFinite(entry.cuPerHour);
}

// Between assignments the hub keeps the last CU/h it measured for each GPU (pricing.measured).
export function instanceMeasuredRate(pricing, target) {
  const m = pricing?.measured?.[target];
  return m && Number.isFinite(m.cuPerHour) && m.cuPerHour > 0 && Number.isFinite(Date.parse(m.measuredAt)) ? m : null;
}

export function instanceRateLabel(pricing, target, now = Date.now()) {
  if (target === 'desktop') return 'Local';
  if (instanceRateLive(pricing, target, now)) return pricing.targets[target].cuPerHour.toFixed(2) + ' CU/h';
  if (instancePricingFresh(pricing, now) && pricing?.targets?.[target]?.eligible === false) return 'Needs CU';
  const m = instanceMeasuredRate(pricing, target);
  if (m) return '~' + m.cuPerHour.toFixed(2) + ' CU/h · measured ' + String(m.measuredAt).slice(5, 10);
  if (instancePricingFresh(pricing, now) && target === 't4' && pricing?.targets?.t4?.eligible === true
      && Number.isFinite(pricing.activeBalanceCu) && pricing.activeBalanceCu < COLAB_LOW_BALANCE_CU) return 'Free tier';
  return 'No quote';
}

// Record every CU/h Colab reports for an assigned GPU. Returns the updated store and whether it changed.
export function recordMeasuredRates(pricing, store = {}, now = Date.now()) {
  const next = { ...(store && typeof store === 'object' ? store : {}) };
  let changed = false;
  if (!instancePricingFresh(pricing, now)) return { store: next, changed };
  for (const [id, entry] of Object.entries(pricing.targets || {})) {
    if (id === 'desktop' || entry?.liveNow !== true || !Number.isFinite(entry.cuPerHour) || entry.cuPerHour <= 0) continue;
    const prev = next[id];
    const at = pricing.fetchedAt || new Date(now).toISOString();
    if (!prev || prev.cuPerHour !== entry.cuPerHour || Date.parse(at) - Date.parse(prev.measuredAt) > 3_600_000) {
      next[id] = { cuPerHour: entry.cuPerHour, measuredAt: at };
      changed = true;
    }
  }
  return { store: next, changed };
}

export function instanceUsageLabel(pricing, now = Date.now()) {
  if (!instancePricingFresh(pricing, now)) return 'Colab usage unavailable';
  const account = pricing.activeBurnCuPerHour;
  const balance = pricing.activeBalanceCu;
  const shared = pricing.assignmentsCount > 1 && Array.isArray(pricing.activeTargets) && pricing.activeTargets.length > 0
    ? ' (' + pricing.activeTargets.join('+') + ')'
    : '';
  const parts = [];
  if (Number.isFinite(account)) parts.push('Account ' + account.toFixed(2) + ' CU/h' + shared);
  if (Number.isFinite(balance)) parts.push(balance.toFixed(1) + ' CU left');
  return parts.join(' · ') || 'Colab usage unavailable';
}

// Colab reports combined usage by account. Attribute it to a GPU only for one
// freshly observed assignment on the selected profile. Never combine profiles.
export function extractLivePricing(raw, prev = null, now = Date.now()) {
  const src = raw?.colab_pricing ?? (raw?.targets && !Array.isArray(raw.targets) ? raw : null);
  if (!src) return instancePricingFresh(prev, now) ? prev : null;
  const amount = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
  const auth = raw?.colab_auth;
  const profile = auth?.profile ?? src.active_profile ?? src.activeAccount;
  const selected = typeof profile === 'string' && profile && Object.hasOwn(src.accounts || {}, profile)
    ? src.accounts[profile] : null;
  const checked = amount(src.fetched_epoch) != null ? src.fetched_epoch * 1000 : Date.parse(src.fetched_at ?? src.fetchedAt);
  const sample = selected?.sampled_epoch != null ? amount(selected.sampled_epoch) * 1000 : checked;
  const validDate = (n) => Number.isFinite(n) && now >= n && now - n < INSTANCE_PRICING_TTL_MS;
  const bill = amount(selected?.rate_cu_hr ?? selected?.rateCuHr);
  const count = amount(selected?.assignments_count ?? selected?.assignmentsCount);
  const valid = Boolean(selected && src.source === 'colab_ccu' && auth?.authenticated !== false
    && (!src.active_profile || src.active_profile === profile) && !src.simulated && src.ok !== false
    && bill != null && Number.isInteger(count) && validDate(checked) && validDate(sample));
  const balance = valid ? amount(selected.balance_cu ?? selected.balanceCu) : null;
  const targets = { desktop: { source: 'local', liveNow: false, eligible: true, rateCuHr: 0, cuPerHour: 0 } };
  const rawAssign = valid && Array.isArray(selected.assignments) ? selected.assignments : [];
  const assignTids = rawAssign.map((a) => String(a?.target || '').trim().toLowerCase()).filter(Boolean);
  let multiVerified = false;
  if (valid && count >= 2 && rawAssign.length === count && assignTids.length === count) {
    let sumRates = 0;
    let allOk = true;
    for (const atid of assignTids) {
      const aRow = selected.targets?.[atid];
      const aVal = amount(aRow?.rate_cu_hr);
      if (!aRow || aRow.source !== 'live_ccu_info' || aRow.live_now !== true || aRow.observed_account !== profile || aVal == null) {
        allOk = false;
        break;
      }
      sumRates += aVal;
    }
    if (allOk && Math.abs(sumRates - bill) <= 0.05) multiVerified = true;
  }
  const activeAssignSet = new Set(assignTids);
  const singleMeasured = [];
  for (const id of ['t4', 'l4', 'a100-40', 'a100', 'g4', 'h100']) {
    const row = valid ? selected.targets?.[id] : null;
    const rowRate = amount(row?.rate_cu_hr);
    const isSingleLive = count === 1 && row?.source === 'live_ccu_info' && row.live_now === true
      && row.observed_account === profile && rowRate === bill;
    if (isSingleLive) singleMeasured.push(id);
    const isMultiLive = multiVerified && activeAssignSet.has(id) && rowRate != null;
    targets[id] = isMultiLive
      ? {
          source: 'live_ccu_info', liveNow: true, eligible: typeof row?.eligible === 'boolean' ? row.eligible : null,
          cuPerHour: rowRate, rateCuHr: rowRate,
          hoursOnBalance: balance != null && bill > 0 ? round2(balance / bill) : null,
        }
      : {
          source: 'unavailable', liveNow: false, eligible: typeof row?.eligible === 'boolean' ? row.eligible : null,
          cuPerHour: null, rateCuHr: null, hoursOnBalance: null,
        };
  }
  if (singleMeasured.length === 1) Object.assign(targets[singleMeasured[0]], {
    source: 'live_ccu_info', liveNow: true, cuPerHour: bill, rateCuHr: bill,
    hoursOnBalance: balance != null && bill > 0 ? round2(balance / bill) : null,
  });
  const activeTargets = valid && Array.isArray(selected.active_targets)
    ? selected.active_targets.map((t) => String(t || '').trim().toUpperCase()).filter(Boolean)
    : [];
  const otherBurning = [];
  if (valid && src.accounts && typeof src.accounts === 'object') {
    for (const [k, other] of Object.entries(src.accounts)) {
      if (k === profile || !other || typeof other !== 'object') continue;
      const oSample = other.sampled_epoch != null ? amount(other.sampled_epoch) * 1000 : checked;
      const oBill = amount(other.rate_cu_hr ?? other.rateCuHr);
      const oCnt = amount(other.assignments_count ?? other.assignmentsCount);
      if (oBill != null && oBill > 0 && Number.isInteger(oCnt) && validDate(oSample)) {
        otherBurning.push({
          profile: k,
          rateCuHr: oBill,
          assignmentsCount: oCnt,
          activeTargets: Array.isArray(other.active_targets)
            ? other.active_targets.map((t) => String(t || '').trim().toUpperCase()).filter(Boolean)
            : [],
        });
      }
    }
  }
  const fetchedAt = valid ? new Date(Math.min(checked, sample)).toISOString() : null;
  return {
    source: valid ? 'live_colab' : 'unavailable', fetchedAt, refreshedAt: fetchedAt,
    activeAccount: valid ? profile : null, activeBalanceCu: balance,
    activeBurnCuPerHour: valid ? bill : null, activeBurnCuHr: valid ? bill : null,
    assignmentsCount: valid ? count : null, activeTargets, otherBurning, targets,
    accounts: validDate(checked) ? colabAccountsFromPricing(src, profile) : [],
  };
}

const COLAB_TARGET_IDS = ['t4', 'l4', 'a100-40', 'a100', 'g4', 'h100'];
// Accounts under this balance can still run the GPUs Colab lists as eligible at no charge (free-tier T4).
export const COLAB_LOW_BALANCE_CU = 1;

// One row per configured Colab account from the runner's pricing payload: balance, running GPUs and
// which GPUs Colab says the account may start now. Order follows the runner's account order.
export function colabAccountsFromPricing(src, selectedKey = null) {
  const accts = src?.accounts && typeof src.accounts === 'object' ? src.accounts : {};
  const order = Array.isArray(src?.account_order) ? src.account_order.map(String) : [];
  const keys = [...order.filter((k) => Object.hasOwn(accts, k)), ...Object.keys(accts).filter((k) => !order.includes(k))];
  const num = (n) => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null);
  return keys.map((key) => {
    const a = accts[key] || {};
    const eligible = COLAB_TARGET_IDS.filter((id) => a.targets?.[id]?.eligible === true);
    return {
      key,
      balanceCu: num(a.balance_cu ?? a.balanceCu),
      rateCuHr: num(a.rate_cu_hr ?? a.rateCuHr),
      running: num(a.assignments_count ?? a.assignmentsCount) ?? 0,
      eligible,
      selected: key === selectedKey,
    };
  });
}

// Short, plain status for one account: what it can run right now.
export function colabAccountShortStatus(row) {
  if (!row) return '';
  if (row.authenticated === false) return 'sign in';
  const bal = row.balanceCu;
  const run = row.running > 0 ? ` · ${row.running} on` : '';
  if (typeof bal === 'number' && bal >= COLAB_LOW_BALANCE_CU) return `${Math.round(bal)} CU${run}`;
  const el = Array.isArray(row.eligible) ? row.eligible : [];
  if (el.length) return `${el.map((id) => (id === 'a100-40' ? 'A100 40' : id.toUpperCase())).join('/')} free${run}`;
  return typeof bal === 'number' ? `0 CU${run}` : `checking${run}`;
}

// Merge pricing rows with the account-status summary (emails, sign-in state) and the chosen mode.
export function colabAccountRows(pricing, cloudAccounts = null) {
  const rows = Array.isArray(pricing?.accounts) ? pricing.accounts.map((r) => ({ ...r })) : [];
  const list = Array.isArray(cloudAccounts?.accounts) ? cloudAccounts.accounts : [];
  for (const a of list) {
    const key = String(a?.key || '');
    if (!key) continue;
    let row = rows.find((r) => r.key === key);
    if (!row) {
      row = { key, balanceCu: null, rateCuHr: null, running: 0, eligible: [], selected: false };
      rows.push(row);
    }
    if (a.account) row.account = String(a.account);
    if (a.authenticated === false) row.authenticated = false;
    if (row.balanceCu == null && typeof a.balance_cu === 'number') row.balanceCu = a.balance_cu;
    if (!row.eligible.length && Array.isArray(a.eligible_gpus)) {
      row.eligible = COLAB_TARGET_IDS.filter((id) => a.eligible_gpus.map((g) => String(g).toLowerCase()).includes(id === 'a100-40' ? 'a100' : id));
    }
    if (Number.isFinite(Number(a.active_assignments)) && !row.running) row.running = Number(a.active_assignments);
    if (a.active === true) for (const r of rows) r.selected = r.key === key;
  }
  if (list.length) {
    const pos = (k) => { const i = list.findIndex((a) => String(a?.key || '') === k); return i < 0 ? 1e9 : i; };
    rows.sort((x, y) => pos(x.key) - pos(y.key));
  }
  return rows;
}

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

export function findReusableSlotForTarget(slots, targetId, requestedSlot = 'auto') {
  const t = String(targetId || '').toLowerCase();
  if (!t || t === 'desktop' || !slots || typeof slots !== 'object') return null;
  const req = normalizeColabSlot(requestedSlot);
  const candidates = (typeof req === 'number' ? [req] : COLAB_SLOT_NUMS).map((n) => slots[n] || slots[String(n)]);
  for (const s of candidates) {
    if (s && s.active && String(s.target || '').toLowerCase() === t) {
      return s;
    }
  }
  return null;
}

export function defaultInstanceState() {
  return normalizeInstanceState({ target: 'desktop' });
}

// Memory verdicts from the GPU manager's own launch check (runner `preflight`), keyed by the
// settings that decide memory. When one exists it replaces this file's VRAM estimate, so every
// view shows what launch will actually do. The hub fills it; the TUI and CLI copy it from the catalog.
const LAUNCH_CHECKS = new Map();
const LAUNCH_VERDICTS = new Set(['ok', 'tight', 'refuse']);

export function launchCheckKey(cfg) {
  const c = cfg || {};
  const fam = c.modelFamily || DEFAULT_MODEL_FAMILY;
  return [
    c.target, fam, c.quant, c.engram || 'cpu', c.ctx, c.slots, c.kvType, c.instanceSlots || 1,
    fam === FLASH_NEXT_MODEL_FAMILY ? (c.pleQuant || '') : '', c.extraOt || '', c.useMtp === false ? 'no-mtp' : 'mtp',
  ].join('|');
}

export function setLaunchChecks(map) {
  if (!map || typeof map !== 'object') return 0;
  let n = 0;
  for (const [key, v] of Object.entries(map)) {
    if (v && typeof v === 'object' && LAUNCH_VERDICTS.has(v.verdict)
        && Number.isFinite(v.est_vram_gib) && Number.isFinite(v.cap_gib)) {
      LAUNCH_CHECKS.set(key, Object.freeze({
        verdict: v.verdict, estVramGib: v.est_vram_gib, capGib: v.cap_gib,
        headroomGib: Number.isFinite(v.headroom_gib) ? v.headroom_gib : round2(v.cap_gib - v.est_vram_gib),
        minHeadroomGib: Number.isFinite(v.min_headroom_gib) ? v.min_headroom_gib : 0.5,
        note: String(v.note || ''),
        teq: v.teq && LAUNCH_VERDICTS.has(v.teq.verdict) && Number.isFinite(v.teq.est_vram_gib)
          ? Object.freeze({ verdict: v.teq.verdict, estVramGib: v.teq.est_vram_gib, capGib: v.teq.cap_gib })
          : null,
      }));
      n += 1;
    }
  }
  return n;
}

export function launchCheckFor(cfg) {
  return LAUNCH_CHECKS.get(launchCheckKey(cfg)) || null;
}

// The runner `preflight` item for a normalized config: the same fields launch sends.
export function preflightItem(cfg, id = launchCheckKey(cfg)) {
  const fam = cfg.modelFamily || DEFAULT_MODEL_FAMILY;
  return {
    id, target: cfg.target, modelFamily: fam, quant: cfg.quant, engram: cfg.engram || 'cpu',
    ctx: cfg.ctx, slots: cfg.slots, kvType: cfg.kvType, instanceSlots: cfg.instanceSlots || 1,
    ...(fam === FLASH_NEXT_MODEL_FAMILY && cfg.pleQuant ? { pleQuant: cfg.pleQuant } : {}),
    ...(cfg.extraOt ? { extraOt: cfg.extraOt } : {}),
    ...(cfg.useMtp === false ? { noMtp: true } : {}),
  };
}

// A catalog preset with its risk fields recomputed from the launch check, when one exists.
export function withLaunchCheck(preset) {
  if (!preset?.config || !LAUNCH_CHECKS.size) return preset;
  const cfg = normalizeInstanceState(preset.config);
  const check = launchCheckFor(cfg);
  if (!check) return preset;
  const est = estimateInstanceResources(cfg);
  return {
    ...preset, maxVramGib: est.maxVramGib, vramCapGib: est.vramCapGib, vramPct: est.vramPct,
    riskLevel: est.riskLevel, riskTier: est.riskTier, launchCheck: check,
  };
}

export function slotModelDisplayLabel(info) {
  if (!info || typeof info !== 'object') return '';
  if (typeof info.modelLabel === 'string' && info.modelLabel.trim()) return info.modelLabel.trim();
  if (info.modelFamily) {
    const fam = knownModelFamily(info.modelFamily);
    if (MODEL_FAMILIES[fam]?.short) return MODEL_FAMILIES[fam].short;
  }
  return typeof info.quant === 'string' ? info.quant.trim() : '';
}

export function formatSlotModelPreset(info) {
  if (!info || typeof info !== 'object') return '';
  const label = slotModelDisplayLabel(info);
  const preset = String(info.presetId || info.lockedPresetId || '').trim();
  if (label && preset) return `${label}, ${preset}`;
  return preset || String(info.quant || label || '').trim();
}

export function canonicalPresetToCompat(p) {
  if (!p || typeof p !== 'object') return null;
  const s = p.settings || {};
  const m = p.metrics || {};
  const cfg = Object.freeze({
    target: p.card_id,
    cardId: p.card_id,
    modelFamily: p.model_id,
    model: p.model_id,
    presetId: p.id,
    quant: s.quant || 'UD-IQ4_XS',
    inferenceEngine: s.inference_engine || 'gguf',
    engine: s.inference_engine || 'gguf',
    kvType: s.kv_type || 'q8_0',
    ...(s.kv_pool ? { kvPool: s.kv_pool } : {}),
    ctx: s.ctx || 65536,
    perInstanceCtx: s.per_instance_ctx || s.ctx || 65536,
    slots: s.slots || 2,
    instanceSlots: s.instance_slots || p.instance_slots || 1,
    subagents: s.subagents ?? 0,
    depth: String(s.depth || '1'),
    parentComp: s.parent_comp,
    childComp: s.child_comp ?? 0,
    outputLimit: s.output_limit || CANONICAL_DEFAULTS.outputLimitDefault,
    idleTimeout: s.idle_timeout ?? p.default_idle_min ?? 15,
    engram: s.engram || 'cpu',
    extraOt: s.extra_ot || '',
    pleQuant: s.ple_quant || '',
    ...(s.mmap_ple !== undefined ? { mmapPle: Boolean(s.mmap_ple) } : {}),
    useMtp: s.use_mtp !== false,
  });
  return {
    id: p.id,
    shortId: p.short_id,
    cardId: p.card_id,
    modelId: p.model_id,
    target: p.card_id,
    modelFamily: p.model_id,
    name: p.name,
    shortLabel: p.short_label,
    shortGoal: p.short_goal,
    badge: p.badge,
    recommended: Boolean(p.recommended),
    isDefault: Boolean(p.is_default),
    bestFor: p.best_for,
    customizable: p.customizable !== false,
    engines: p.engines || [],
    defaultIdleMin: p.default_idle_min,
    instanceSlots: p.instance_slots || 1,
    perLeadCtx: m.per_lead_ctx ?? cfg.perInstanceCtx,
    soloTps: m.solo_tps,
    aggTps: m.agg_tps,
    perSlotTps: m.per_slot_tps,
    aggDropsFromPeak: Boolean(m.agg_drops_from_peak),
    estimatedTokPerSec: m.solo_tps,
    estimatedAggTokPerSec: m.agg_tps,
    estimatedPerAgentTokPerSec: m.per_slot_tps,
    qualityPct: m.quality_pct,
    vramPct: m.vram_pct,
    ramPct: m.ram_pct,
    maxVramGib: m.vram_peak_gib,
    vramCapGib: m.vram_cap_gib,
    engineBehavior: p.engine_behavior,
    fitLevel: p.fit_level,
    confirmWord: p.confirm_word,
    headline: p.headline,
    warnings: p.warnings || [],
    advisories: p.advisories || [],
    teqAdvisory: p.teq_advisory || null,
    riskLevel: p.fit_level === 'danger' || p.fit_level === 'hard_block' ? 'very_likely_crash' : (p.fit_level === 'warn' ? 'possible_crash' : 'safe'),
    riskTier: p.fit_level === 'ok' ? 'ok' : (p.fit_level === 'warn' ? 'possible_crash' : 'very_likely_crash'),
    config: cfg,
  };
}

const LOCAL_AND_COLAB_CARD_IDS = Object.freeze(['desktop', 't4', 'l4', 'a100-40', 'a100', 'g4', 'h100']);
const FAMILY_MODEL_IDS = Object.freeze([
  DEFAULT_MODEL_FAMILY,
  QWEN4_TEQ1_MODEL_FAMILY,
  QWEN4_BASE_MODEL_FAMILY,
  FLASH_NEXT_MODEL_FAMILY,
  DEEPSEEK41_MODEL_FAMILY,
]);

export const NESTED_LOCAL_PRESETS_BY_CARD_MODEL = Object.freeze(
  Object.fromEntries(LOCAL_AND_COLAB_CARD_IDS.map((cid) => [
    cid,
    Object.freeze(Object.fromEntries(FAMILY_MODEL_IDS.map((mid) => [
      mid,
      Object.freeze((CANONICAL_PRESETS_BY_CARD_MODEL[`${cid}:${mid}`] || []).map(canonicalPresetToCompat)),
    ]))),
  ])),
);

function diffAgainstPreset(effective, preset) {
  if (!preset) return { customized: false, changedFields: [] };
  const base = preset.config || preset.settings || {};
  const checks = [
    ['quant', effective.quant, base.quant],
    ['engine', effective.engine, base.inferenceEngine ?? base.inference_engine ?? base.engine],
    ['ctx', effective.ctx, base.ctx ?? base.context],
    ['slots', effective.slots, base.slots],
    ['instanceSlots', effective.instanceSlots, base.instanceSlots ?? base.instance_slots],
    ['kvType', effective.kvType, base.kvType ?? base.kv_type],
    ['engram', effective.engram, base.engram],
    ['outputLimit', effective.outputLimit, base.outputLimit ?? base.output_limit],
    ['idleTimeout', effective.idleTimeout, base.idleTimeout ?? base.idle_timeout],
    ['subagents', effective.subagents, base.subagents],
    ['depth', String(effective.depth ?? ''), String(base.depth ?? '')],
  ];
  const changed = [];
  for (const [k, cur, orig] of checks) {
    if (orig !== undefined && cur !== undefined && String(cur) !== String(orig)) changed.push(k);
  }
  return { customized: changed.length > 0, changedFields: changed };
}

export function estimateInstanceResources(rawCfg, catalogOverride = null) {
  const rawSrc = rawCfg && typeof rawCfg === 'object' ? rawCfg : {};
  const rawPresetId = rawSrc.presetId ?? rawSrc.preset_id ?? null;
  const matchedPreset = rawPresetId ? resolveAnyPreset(rawPresetId, catalogOverride) : null;
  const src = matchedPreset?.config ? { ...matchedPreset.config, ...rawSrc } : rawSrc;
  const rawCardId = String(src.cardId || src.card_id || src.target || '').trim().toLowerCase();
  const explicitModelStr = typeof src.model === 'string' && src.model.trim() ? src.model.trim() : '';
  const canonicalModelByStr = explicitModelStr ? resolveCanonicalModel(explicitModelStr) : null;
  const isRentalModel = Boolean(canonicalModelByStr && canonicalModelByStr.kind === 'rental');
  const isNonLegacyCard = Boolean(
    (rawCardId && !RAW_TARGET_BY_ID[rawCardId] && !catalogOverride?.targetsById?.[rawCardId])
    || src.vramGb != null || src.ramGb != null || src.bwGbs != null
    || src.vendor === 'nebius' || src.vendor === 'vast'
    || isRentalModel,
  );

  const cfg = normalizeInstanceState(src, catalogOverride);
  const mf = cfg.modelFamily || DEFAULT_MODEL_FAMILY;
  const isFn = mf === FLASH_NEXT_MODEL_FAMILY;
  const isTeq1 = mf === QWEN4_TEQ1_MODEL_FAMILY;
  const { targetsById, quantsById } = resolveCatalogMaps(catalogOverride, mf);
  const t = targetsById[cfg.target] || RAW_TARGET_BY_ID.desktop;
  const q = quantsById[cfg.quant] || Object.values(quantsById)[0];

  // Custom user-defined instance-runner.json overlay (custom target, quant, or model absent from built-in catalog):
  // evaluate directly from the customer's catalog specs instead of coercing to canonical Qwen4 defaults.
  const isCustomTarget = Boolean(catalogOverride?.targetsById?.[cfg.target] && !RAW_TARGET_BY_ID[cfg.target]);
  const isCustomQuant = Boolean(
    quantsById[cfg.quant]
    && !QWEN4_35B_QUANT_BY_ID[cfg.quant]
    && !QWEN4_TEQ1_QUANT_BY_ID[cfg.quant]
    && !FLASH_NEXT_QUANT_BY_ID[cfg.quant]
    && !DEEPSEEK41_QUANT_BY_ID[cfg.quant],
  );
  const matchedCustomModelRow = Array.isArray(catalogOverride?.models) && explicitModelStr
    ? catalogOverride.models.find((mm) => mm && mm.id === explicitModelStr)
    : null;
  const customModelHasBuiltinFamily = Boolean(
    matchedCustomModelRow?.family && Object.hasOwn(MODEL_FAMILIES, matchedCustomModelRow.family),
  );
  const isCustomModel = Boolean(
    catalogOverride?.customCatalogApplied
    && explicitModelStr
    && !canonicalModelByStr
    && !MODEL_INSTANCE_MODELS.some((mm) => mm.id === explicitModelStr)
    && !customModelHasBuiltinFamily,
  );
  if (!isRentalModel && !isNonLegacyCard && (isCustomTarget || isCustomQuant || isCustomModel)) {
    const engRaw = String(src.engine ?? src.inferenceEngine ?? src.inference_engine ?? cfg.inferenceEngine ?? 'gguf').trim().toLowerCase();
    const eng = engRaw === 'llama.cpp' ? 'llamacpp' : (engRaw || 'gguf');
    const vramCapGib = round2(Number(t?.vramGib || 24));
    const ramCapGib = round1(Number(t?.ramGib || 64));
    const bw = Math.max(100, Number(t?.bwGbs || 800));
    const coreGib = Number(q?.coreGib ?? 12);
    const engramTotalGib = Number(q?.engramGib ?? 0);
    const engramVramGib = cfg.engram === 'gpu' ? round2(engramTotalGib) : 0;
    const engramRamGib = cfg.engram === 'gpu' ? 0 : round2(engramTotalGib);
    const weightsGib = round2(coreGib + engramVramGib);
    const kvKib = KV_KIB_PER_TOK[cfg.kvType] ?? 10.3125;
    const effPool = (eng === 'ollama' || eng === 'vllm') ? Math.max(cfg.slots * cfg.ctx, cfg.ctx) : cfg.ctx;
    const kvGib = round2((effPool * kvKib) / (1024 * 1024));
    const ovhGib = round2((eng === 'vllm' ? 3.0 : 1.0) + 0.04 * Math.min(cfg.slots, 32));
    const burstGib = 0.25;
    const steadyVramGib = round2(weightsGib + kvGib + ovhGib);
    const maxVramGib = round2(steadyVramGib + burstGib);
    const vramFreeGib = round2(vramCapGib - maxVramGib);
    const vramPct = vramCapGib > 0 ? round1((maxVramGib / vramCapGib) * 100) : 999;
    const hostRamGib = round1(2.8 + engramRamGib + 0.08 * cfg.slots);
    const ramPct = ramCapGib > 0 ? round1((hostRamGib / ramCapGib) * 100) : 0;
    const instSlots = Math.max(1, cfg.instanceSlots || 1);
    const activeStreams = Math.max(1, instSlots * Math.max(1, 1 + (cfg.subagents || 0)));
    const activeGb = Math.max(1.0, Number(q?.activeGb ?? Math.min(coreGib, Math.max(2.0, coreGib * 0.25))));
    const soloTps = Math.max(5, Math.round((bw / (activeGb + 0.85)) * Number(t?.archEff || 0.35)));
    const aggMult = 1 + 1.15 * (1 - (0.72 ** Math.max(0, activeStreams - 1)));
    const aggTps = Math.max(soloTps, Math.round(soloTps * aggMult));
    const perSlotTps = Math.max(3, Math.round(aggTps / activeStreams));
    const perInstanceTps = Math.max(3, Math.round((soloTps * (1 + 1.15 * (1 - (0.72 ** Math.max(0, instSlots - 1))))) / instSlots));
    const qualityPct = Number(q?.qualityPct ?? 95);
    const missingFiles = Array.isArray(src.missingFiles) ? src.missingFiles : (Array.isArray(src.missing_files) ? src.missing_files : []);
    const warnings = [];
    const possibleWarnings = [];
    const criticalWarnings = [];
    let hardBlock = false;
    let engineBehavior = 'safe';
    if (missingFiles.length > 0) {
      hardBlock = true;
      engineBehavior = 'hard_block';
      const msg = 'Missing required model/runtime files: ' + missingFiles.map(String).join('; ');
      warnings.push({ code: 'MISSING_LAUNCH_FILES', severity: 'hard_block', message: msg, detail: msg });
      criticalWarnings.push(msg);
    }
    if (maxVramGib > vramCapGib) {
      const over = round1(maxVramGib - vramCapGib);
      const code = eng === 'ollama' ? 'OLLAMA_CPU_SPILL' : 'VRAM_OOM_CRASH';
      const msg = eng === 'ollama'
        ? `VRAM overflow — Ollama will spill layers to CPU RAM (~${maxVramGib.toFixed(1)}G vs ${vramCapGib.toFixed(1)}G, +${over}G).`
        : `CUDA OOM crash likely (${eng}): ~${maxVramGib.toFixed(1)}G peak vs ${vramCapGib.toFixed(1)}G VRAM (+${over}G).`;
      warnings.push({ code, severity: 'danger', message: msg, detail: msg });
      criticalWarnings.push(msg);
      if (!hardBlock) engineBehavior = eng === 'ollama' ? 'cpu_spill' : 'likely_oom';
    } else if (vramFreeGib < Math.max(0.25, Math.min(2.5, vramCapGib * 0.03))) {
      const msg = `Extreme VRAM pressure: ${vramFreeGib.toFixed(2)} GiB free (${vramPct}% full).`;
      warnings.push({ code: 'VRAM_TIGHT_CRITICAL', severity: 'danger', message: msg, detail: msg });
      criticalWarnings.push(msg);
      if (!hardBlock) engineBehavior = 'likely_oom';
    } else if (vramFreeGib < Math.max(0.45, Math.min(5.0, vramCapGib * 0.065))) {
      const msg = `Tight GPU VRAM: ${vramFreeGib.toFixed(2)} GiB free (${vramPct}% full).`;
      warnings.push({ code: 'VRAM_TIGHT', severity: 'warn', message: msg, detail: msg });
      possibleWarnings.push(msg);
      if (!hardBlock && engineBehavior === 'safe') engineBehavior = 'tight';
    }
    if (hostRamGib > ramCapGib) {
      const msg = `Host RAM overflow: ~${hostRamGib}G needed vs ${ramCapGib}G host RAM.`;
      warnings.push({ code: 'HOST_RAM_OOM', severity: 'danger', message: msg, detail: msg });
      criticalWarnings.push(msg);
      if (!hardBlock && engineBehavior === 'safe') engineBehavior = 'likely_oom';
    }
    const riskLevel = hardBlock || criticalWarnings.length ? 'very_likely_crash' : (possibleWarnings.length ? 'possible_crash' : 'safe');
    const riskTier = riskLevel === 'safe' ? 'ok' : riskLevel;
    const fitLevel = hardBlock ? 'hard_block' : (criticalWarnings.length ? 'danger' : (possibleWarnings.length ? 'warn' : 'ok'));
    const severity = hardBlock || maxVramGib > vramCapGib || hostRamGib > ramCapGib ? 'oom' : (criticalWarnings.length ? 'tight' : (possibleWarnings.length ? 'warn' : 'ok'));
    const headline = criticalWarnings[0] || possibleWarnings[0] || `SAFE — Healthy headroom (${round2(vramFreeGib)} GiB VRAM free)`;
    const hardOom = maxVramGib > vramCapGib * 1.03 || hostRamGib > ramCapGib * 1.03;
    const worstCtxTokens = cfg.subagents === 0
      ? Math.round(instSlots * cfg.parentComp)
      : Math.round(instSlots * (cfg.parentComp * 0.65 + cfg.subagents * cfg.childComp * 0.45));
    const { customized, changedFields } = diffAgainstPreset({
      quant: cfg.quant, engine: eng, ctx: cfg.ctx, slots: cfg.slots, instanceSlots: instSlots,
      kvType: cfg.kvType, engram: cfg.engram, outputLimit: cfg.outputLimit, idleTimeout: cfg.idleTimeout,
      subagents: cfg.subagents, depth: cfg.depth,
    }, matchedPreset);
    const memory = {
      weightsGib, kvGib, qsaIndexerGib: 0, mtpVramGib: 0, deltanetGib: 0,
      overheadGib: ovhGib, burstGib, steadyVramGib, maxVramGib, vramCapGib, vramFreeGib,
      vramPct, hostRamGib, ramCapGib, ramPct, cacheRamGib: 0, offloadedLayers: 0,
      totalLayers: 40, spillsToCpu: engineBehavior === 'cpu_spill', gpuHotKvGib: kvGib, coldKvGib: 0,
    };
    const speed = {
      soloTps, aggTps, peakAggTps: aggTps, perSlotTps, perInstanceTps,
      aggDropWarning: false, aggDropsFromPeak: false,
    };
    const resolvedModel = explicitModelStr || cfg.model;
    return {
      cardId: cfg.target, cardName: t?.title || cfg.target, vendor: 'local',
      config: { ...cfg, cardId: cfg.target, model: resolvedModel, inferenceEngine: eng, engine: eng },
      modelFamily: mf, model: resolvedModel, engine: eng, engineBehavior, fitLevel,
      confirmWord: fitLevel === 'danger' ? 'RENT UNSAFE' : 'RENT',
      hardBlock, missingFiles, customized, changedFields,
      memory, speed, quality: { pct: qualityPct, tier: q?.qualityTier || `${qualityPct}%` },
      warnings, advisories: [], teqAdvisory: null,
      instanceSlots: instSlots, perInstanceCtx: cfg.perInstanceCtx, offloadedLayers: 0,
      offloadRamGib: round2(Math.max(0, hostRamGib - 2.8)), coreGib: weightsGib,
      engramTotalGib: round2(engramTotalGib), quantTotalGib: round2(coreGib + engramTotalGib),
      quantBpw: q?.bpw || 'custom', qualityPct, qualityTier: q?.qualityTier || `${qualityPct}%`,
      engramVramGib, engramRamGib, kvGib, qsaIndexerGib: 0, mtpVramGib: 0,
      longCtxWorkspaceGib: 0, deltanetGib: 0, overheadGib: round2(ovhGib + burstGib),
      steadyVramGib, maxVramGib, vramCapGib, vramPct, vramFreeGib, hostRamGib, ramCapGib, ramPct,
      worstCtxTokens, ctxPool: effPool, ctxOk: cfg.parentComp <= effPool && worstCtxTokens <= effPool,
      slotsOk: cfg.slots >= activeStreams, isSolo: cfg.subagents === 0 && instSlots === 1,
      soloTps, perInstanceTps, aggTps, perAgentTps: perSlotTps,
      cuLow: t?.cuLow ?? null, cuHigh: t?.cuHigh ?? null, usdPerHr: null, hoursPer2kLow: null, hoursPer2kHigh: null,
      riskLevel, riskTier, severity, headline, possibleWarnings, criticalWarnings, hardOom, launchCheck: null,
    };
  }

  const cardArg = isNonLegacyCard ? (rawCardId || null) : cfg.target;
  const modelArg = isRentalModel
    ? canonicalModelByStr.id
    : (explicitModelStr && !resolveCanonicalModel(explicitModelStr) && isNonLegacyCard ? explicitModelStr : mf);

  // Preserve custom FP8 KV indexer semantics when caller explicitly sets kvType='f8_e4m3' without forcing engine='gguf'.
  const explicitEngine = String(src.engine ?? src.inferenceEngine ?? src.inference_engine ?? '').trim().toLowerCase();
  const effEngineArg = explicitEngine
    ? (explicitEngine === 'llama.cpp' ? 'llamacpp' : explicitEngine)
    : (isTeq1
        ? 'tesolo-v3'
        : (!isRentalModel && (mf === DEFAULT_MODEL_FAMILY || mf === QWEN4_BASE_MODEL_FAMILY) && cfg.kvType === 'f8_e4m3'
            ? 'llamacpp'
            : undefined));

  const canonicalSettings = {
    quant: src.quant ?? cfg.quant,
    ...(effEngineArg ? { inference_engine: effEngineArg } : {}),
    kv_type: src.kvType ?? src.kv_type ?? (isRentalModel ? 'auto' : cfg.kvType),
    ...(src.kvPool ?? src.kv_pool ? { kv_pool: parseInstanceTokens(src.kvPool ?? src.kv_pool) ?? Number(src.kvPool ?? src.kv_pool) } : {}),
    ctx: parseInstanceTokens(src.ctx ?? src.context) ?? cfg.ctx,
    per_instance_ctx: parseInstanceTokens(src.perInstanceCtx ?? src.per_instance_ctx) ?? cfg.perInstanceCtx,
    slots: parseInstanceCount(src.slots) ?? cfg.slots,
    instance_slots: parseInstanceCount(src.instanceSlots ?? src.instance_slots) ?? cfg.instanceSlots,
    subagents: src.subagents !== undefined ? Math.max(0, Number(src.subagents) || 0) : cfg.subagents,
    depth: String(src.depth ?? cfg.depth ?? '1'),
    parent_comp: src.parentComp ?? src.parent_comp ?? cfg.parentComp,
    child_comp: src.childComp ?? src.child_comp ?? cfg.childComp,
    output_limit: parseInstanceTokens(src.outputLimit ?? src.output_limit) ?? cfg.outputLimit,
    idle_timeout: src.idleTimeout ?? src.idle_timeout ?? (isNonLegacyCard && src.vendor !== 'local' ? 15 : cfg.idleTimeout),
    engram: src.engram ?? (isRentalModel ? 'auto' : cfg.engram),
    extra_ot: src.extraOt ?? src.extra_ot ?? cfg.extraOt,
    ...(cfg.pleQuant ? { ple_quant: cfg.pleQuant } : {}),
    ...(src.mmapPle !== undefined || src.mmap_ple !== undefined ? { mmap_ple: Boolean(src.mmapPle ?? src.mmap_ple) } : (isFn ? { mmap_ple: cfg.mmapPle } : {})),
    use_mtp: src.useMtp !== undefined || src.use_mtp !== undefined ? Boolean(src.useMtp ?? src.use_mtp) : cfg.useMtp,
  };

  const ev = evaluateCanonicalConfig(cardArg, modelArg, canonicalSettings, {
    vramGb: src.vramGb ?? src.vram_gb ?? (!isNonLegacyCard && catalogOverride?.customCatalogApplied ? t.vramGib : null),
    ramGb: src.ramGb ?? src.ram_gb ?? (!isNonLegacyCard && catalogOverride?.customCatalogApplied ? t.ramGib : null),
    bwGbs: src.bwGbs ?? src.bw_gbs ?? (!isNonLegacyCard && catalogOverride?.customCatalogApplied ? t.bwGbs : null),
    gpuLabel: src.gpuLabel ?? src.gpu_label ?? '',
    vendor: src.vendor ?? src.provider ?? (isNonLegacyCard ? '' : (cfg.target === 'desktop' ? 'local' : 'colab')),
    minutesVal: Number.isInteger(src.minutes) ? src.minutes : null,
    tier: src.tier === 'preemptible' ? 'preemptible' : 'on_demand',
    evict30dPct: Number.isFinite(Number(src.evict30dPct)) ? Number(src.evict30dPct) : -1.0,
    fileBytes: Number.isFinite(Number(src.fileBytes)) ? Number(src.fileBytes) : null,
    missingFiles: Array.isArray(src.missingFiles) ? src.missingFiles : (Array.isArray(src.missing_files) ? src.missing_files : null),
    presetId: src.presetId ?? src.preset_id ?? cfg.presetId ?? null,
  });

  const launchCheck = (!isNonLegacyCard && LAUNCH_CHECKS.size) ? launchCheckFor(cfg) : null;
  const teqFromCheck = isTeq1 ? null : (launchCheck?.teq || null);
  const teqCheckFits = Boolean(teqFromCheck && teqFromCheck.verdict !== 'refuse');
  const teqText = teqFromCheck ? `TEQwenQuant (TEQ1) needs ~${teqFromCheck.estVramGib} of ${teqFromCheck.capGib} GiB${teqFromCheck.verdict === 'tight' ? ' (tight)' : ''}.` : '';

  const maxVramGib = launchCheck ? launchCheck.estVramGib : ev.memory.vram_peak_gib;
  const vramCapGib = launchCheck ? launchCheck.capGib : ev.memory.vram_effective_cap_gib;
  const vramPct = vramCapGib > 0 ? round1((maxVramGib / vramCapGib) * 100) : 999;
  const vramFreeGib = round2(vramCapGib - maxVramGib);
  const hostRamGib = ev.memory.ram_gib;
  const ramCapGib = ev.memory.ram_cap_gib;
  const ramPct = ev.memory.ram_pct;

  let warnings = ev.warnings.map((w) => ({ ...w }));
  const possibleWarnings = [];
  const criticalWarnings = [];

  if (launchCheck) {
    // Drop local VRAM warnings in favor of the live runner's preflight verdict.
    warnings = warnings.filter((w) => !['VRAM_OOM_CRASH', 'VRAM_TIGHT_CRITICAL', 'VRAM_TIGHT', 'OLLAMA_CPU_SPILL', 'VLLM_KV_QUEUE_PRESSURE'].includes(w.code));
    if (launchCheck.verdict === 'refuse' && teqCheckFits) {
      const msg = `Won't fit as GGUF (~${launchCheck.estVramGib} of ${launchCheck.capGib} GiB). Fits as TEQwenQuant: ${teqText}`;
      warnings.unshift({ code: 'GGUF_FITS_AS_TEQ', severity: 'warn', message: msg, detail: msg });
    } else if (launchCheck.verdict === 'refuse') {
      const msg = `DOES NOT FIT THIS GPU — ${isTeq1 ? 'TEQwenQuant' : 'GGUF'} needs ~${launchCheck.estVramGib} of ${launchCheck.capGib} GiB. ${teqText}`.trim();
      warnings.unshift({ code: 'VRAM_OOM_CRASH', severity: 'danger', message: msg, detail: msg });
    } else if (launchCheck.verdict === 'tight') {
      const msg = `Tight GPU memory — ${launchCheck.note}${teqCheckFits && teqFromCheck.verdict === 'ok' ? ` Fits as TEQwenQuant: ${teqText}` : ''}`;
      warnings.unshift({ code: 'VRAM_TIGHT', severity: 'warn', message: msg, detail: msg });
    }
  }

  for (const w of warnings) {
    if (w.severity === 'danger' || w.severity === 'hard_block') criticalWarnings.push(w.message);
    else if (w.severity === 'warn') possibleWarnings.push(w.message);
  }

  let riskLevel = 'safe';
  let severity = 'ok';
  let headline = ev.headline;
  let fitLevel = ev.fit_level;
  let engineBehavior = ev.engine_behavior;
  if (ev.hard_block) {
    riskLevel = 'very_likely_crash';
    severity = 'oom';
    fitLevel = 'hard_block';
    engineBehavior = 'hard_block';
    headline = criticalWarnings[0] || ev.headline;
  } else if (criticalWarnings.length > 0) {
    riskLevel = 'very_likely_crash';
    severity = (maxVramGib > vramCapGib || hostRamGib > ramCapGib) ? 'oom' : 'tight';
    fitLevel = 'danger';
    if (launchCheck?.verdict === 'refuse' && !teqCheckFits) {
      headline = isTeq1 ? 'DOES NOT FIT THIS GPU (TEQwenQuant)' : 'DOES NOT FIT THIS GPU (GGUF or TEQwenQuant)';
    } else {
      headline = criticalWarnings[0] || 'EXTRA WARNING — VERY LIKELY TO CRASH / OOM';
    }
  } else if (possibleWarnings.length > 0) {
    riskLevel = 'possible_crash';
    severity = 'warn';
    fitLevel = 'warn';
    if (launchCheck?.verdict === 'refuse' && teqCheckFits) {
      headline = 'FITS AS TEQWENQUANT — PICK TEQWENQUANT MODEL';
    } else if (launchCheck?.verdict === 'tight') {
      severity = 'tight';
      headline = `TIGHT — under ${launchCheck.minHeadroomGib} GiB GPU memory left`;
    } else {
      headline = possibleWarnings[0] || ev.headline;
    }
  } else {
    fitLevel = 'ok';
    engineBehavior = 'safe';
    headline = `SAFE — Healthy headroom (${round2(vramFreeGib)} GiB VRAM free)`;
  }
  const riskTier = riskLevel === 'safe' ? 'ok' : riskLevel;

  // Informative OOM indicator (never used to hard-block launch in instance-routes.mjs; only hardBlock / missingFiles blocks!).
  const hardOom = (launchCheck ? (launchCheck.verdict === 'refuse' && !teqCheckFits) : maxVramGib > vramCapGib * 1.03)
    || hostRamGib > ramCapGib * 1.03;

  const instSlots = ev.settings.instance_slots;
  const activeStreams = Math.max(1, instSlots * Math.max(1, 1 + ev.settings.subagents));
  const worstCtxTokens = ev.settings.subagents === 0
    ? Math.round(instSlots * ev.settings.parent_comp)
    : Math.round(instSlots * (ev.settings.parent_comp * 0.65 + ev.settings.subagents * ev.settings.child_comp * 0.45));
  const ctxOk = ev.settings.parent_comp <= ev.settings.kv_pool && worstCtxTokens <= ev.settings.kv_pool;
  const slotsOk = ev.settings.slots >= activeStreams;

  const presetRef = (src.presetId || cfg.presetId) ? resolveAnyPreset(src.presetId || cfg.presetId, catalogOverride) : null;
  const { customized, changedFields } = diffAgainstPreset({
    quant: ev.quant,
    engine: ev.engine,
    ctx: ev.settings.ctx,
    slots: ev.settings.slots,
    instanceSlots: ev.settings.instance_slots,
    kvType: ev.kv_type,
    engram: ev.engram,
    outputLimit: ev.settings.output_limit,
    idleTimeout: ev.settings.idle_timeout,
    subagents: ev.settings.subagents,
    depth: ev.settings.depth,
  }, presetRef);

  const memory = {
    weightsGib: ev.memory.weights_gib,
    kvGib: ev.memory.kv_gib,
    qsaIndexerGib: ev.memory.qsa_indexer_gib,
    mtpVramGib: ev.memory.mtp_vram_gib,
    deltanetGib: ev.memory.deltanet_gib,
    overheadGib: ev.memory.overhead_gib,
    burstGib: ev.memory.burst_gib,
    steadyVramGib: ev.memory.vram_steady_gib,
    maxVramGib,
    vramCapGib,
    vramFreeGib,
    vramPct,
    hostRamGib,
    ramCapGib,
    ramPct,
    cacheRamGib: ev.memory.cache_ram_gib,
    offloadedLayers: ev.memory.offloaded_layers,
    totalLayers: ev.memory.total_layers,
    spillsToCpu: ev.memory.spills_to_cpu,
    gpuHotKvGib: ev.memory.gpu_hot_kv_gib,
    coldKvGib: ev.memory.cold_kv_gib,
  };
  const speed = {
    soloTps: ev.speed.solo_tps,
    aggTps: ev.speed.agg_tps,
    peakAggTps: ev.speed.peak_agg_tps,
    perSlotTps: ev.speed.per_slot_tps,
    perInstanceTps: ev.speed.per_instance_tps,
    aggDropWarning: ev.speed.agg_drops_from_peak,
    aggDropsFromPeak: ev.speed.agg_drops_from_peak,
  };

  return {
    cardId: ev.card_id,
    cardName: ev.card_name,
    vendor: ev.vendor,
    config: {
      ...cfg,
      cardId: ev.card_id,
      model: ev.model,
      inferenceEngine: ev.engine,
      engine: ev.engine,
      quant: ev.quant,
      kvType: ev.kv_type,
      engram: ev.engram,
      ctx: ev.settings.ctx,
      slots: ev.settings.slots,
      instanceSlots: ev.settings.instance_slots,
      outputLimit: ev.settings.output_limit,
      idleTimeout: ev.settings.idle_timeout,
    },
    modelFamily: mf,
    model: ev.model,
    engine: ev.engine,
    engineBehavior,
    fitLevel,
    confirmWord: ev.confirm_word,
    hardBlock: ev.hard_block,
    missingFiles: ev.missing_files,
    customized,
    changedFields,
    memory,
    speed,
    quality: { pct: ev.quality_pct, tier: q?.qualityTier || `${ev.quality_pct}%` },
    warnings,
    advisories: ev.advisories,
    teqAdvisory: ev.teq_advisory,
    // Backward-compatible legacy flat fields:
    instanceSlots: instSlots,
    perInstanceCtx: ev.settings.per_instance_ctx,
    offloadedLayers: ev.memory.offloaded_layers,
    offloadRamGib: round2(Math.max(0, hostRamGib - 2.8)),
    coreGib: ev.memory.weights_gib,
    engramTotalGib: round2(q?.engramGib ?? 0),
    quantTotalGib: round2((q?.coreGib ?? ev.memory.weights_gib) + (q?.engramGib ?? 0)),
    quantBpw: q?.bpw || 'custom',
    qualityPct: ev.quality_pct,
    qualityTier: q?.qualityTier || `${ev.quality_pct}%`,
    engramVramGib: (!isFn && !isTeq1 && ev.engram === 'gpu') ? round2(q?.engramGib ?? 0) : 0,
    engramRamGib: (!isFn && !isTeq1 && ev.engram === 'gpu') ? 0 : round2(q?.engramGib ?? 0),
    kvGib: ev.memory.kv_gib,
    qsaIndexerGib: ev.memory.qsa_indexer_gib,
    mtpVramGib: ev.memory.mtp_vram_gib,
    longCtxWorkspaceGib: round2(longContextWorkspaceGib(cfg.target, ev.settings.ctx, ev.settings.slots)),
    deltanetGib: ev.memory.deltanet_gib,
    overheadGib: round2(ev.memory.overhead_gib + ev.memory.burst_gib),
    steadyVramGib: ev.memory.vram_steady_gib,
    maxVramGib,
    vramCapGib,
    vramPct,
    vramFreeGib,
    hostRamGib,
    ramCapGib,
    ramPct,
    worstCtxTokens,
    ctxPool: ev.settings.kv_pool,
    ctxOk,
    slotsOk,
    isSolo: ev.settings.subagents === 0 && instSlots === 1,
    soloTps: ev.speed.solo_tps,
    perInstanceTps: ev.speed.per_instance_tps,
    aggTps: ev.speed.agg_tps,
    perAgentTps: ev.speed.per_slot_tps,
    cuLow: t?.cuLow ?? null,
    cuHigh: t?.cuHigh ?? null,
    usdPerHr: null,
    hoursPer2kLow: null,
    hoursPer2kHigh: null,
    riskLevel,
    riskTier,
    severity,
    headline,
    possibleWarnings,
    criticalWarnings,
    hardOom,
    launchCheck,
  };
}

function formatCuPerHr(cuLow, cuHigh) {
  if (cuLow === 0 && cuHigh === 0) return 'Local';
  return 'Live usage on assignment';
}

export const QUICK_PRESETS = Object.freeze(
  RAW_CARD_PRESETS.map((p) => {
    const est = estimateInstanceResources(p.config);
    const cuPerHr = formatCuPerHr(est.cuLow, est.cuHigh);
    return Object.freeze({
      id: p.id,
      target: p.target,
      name: p.name,
      badge: p.badge,
      description: p.description,
      isDefault: Boolean(p.isDefault),
      config: p.config,
      estimatedTokPerSec: est.soloTps,
      estimatedAggTokPerSec: est.aggTps,
      estimatedPerAgentTokPerSec: est.perAgentTps,
      qualityPct: est.qualityPct,
      vramPct: est.vramPct,
      maxVramGib: est.maxVramGib,
      vramCapGib: est.vramCapGib,
      cuPerHr,
      riskLevel: est.riskLevel,
      riskTier: est.riskTier,
    });
  }),
);

export const PRESET_BY_ID = Object.freeze(
  Object.fromEntries(QUICK_PRESETS.map((p) => [p.id, p])),
);

export const INSTANCE_MANAGER_PRESETS = Object.freeze(
  RAW_INSTANCE_MANAGER_PRESETS.map((p) => {
    const est = estimateInstanceResources(p.config);
    const cuPerHr = formatCuPerHr(est.cuLow, est.cuHigh);
    return Object.freeze({
      id: p.id,
      aliases: p.aliases,
      target: p.target,
      modelFamily: p.modelFamily,
      instanceSlots: p.instanceSlots,
      name: p.name,
      badge: p.badge,
      tier: p.tier,
      isDefault: Boolean(p.isDefault),
      config: Object.freeze({ ...est.config }),
      estimatedTokPerSec: est.soloTps,
      estimatedPerInstanceTokPerSec: est.perInstanceTps,
      estimatedAggTokPerSec: est.aggTps,
      estimatedPerAgentTokPerSec: est.perAgentTps,
      qualityPct: est.qualityPct,
      vramPct: est.vramPct,
      maxVramGib: est.maxVramGib,
      vramCapGib: est.vramCapGib,
      ramPct: est.ramPct,
      cuPerHr,
      usdPerHr: est.usdPerHr,
      riskLevel: est.riskLevel,
      riskTier: est.riskTier,
    });
  }),
);

const _imPresetMap = {};
for (const p of INSTANCE_MANAGER_PRESETS) {
  _imPresetMap[p.id] = p;
  for (const al of p.aliases || []) {
    if (!_imPresetMap[al]) _imPresetMap[al] = p;
  }
}
for (const [alias, canonical] of Object.entries(LEGACY_PRESET_ALIASES)) {
  if (_imPresetMap[canonical] && !_imPresetMap[alias]) {
    _imPresetMap[alias] = _imPresetMap[canonical];
  }
}
export const INSTANCE_MANAGER_PRESET_BY_ID = Object.freeze(_imPresetMap);

const _imByKey = {};
for (const p of INSTANCE_MANAGER_PRESETS) {
  const k = `${p.target}:${p.modelFamily}:${p.instanceSlots}`;
  if (!_imByKey[k]) _imByKey[k] = [];
  _imByKey[k].push(p);
}
export const INSTANCE_MANAGER_PRESETS_BY_KEY = Object.freeze(
  Object.fromEntries(Object.entries(_imByKey).map(([k, v]) => [k, Object.freeze(v)])),
);

export function getInstanceManagerPresets(targetId, modelFamily = DEFAULT_MODEL_FAMILY, instanceSlots = null) {
  const tid = String(targetId || 'desktop').trim().toLowerCase();
  const mf = normalizeModelFamily(modelFamily);
  if (instanceSlots !== null && instanceSlots !== undefined && Number(instanceSlots) > 0) {
    const k = `${tid}:${mf}:${Math.round(Number(instanceSlots))}`;
    if (INSTANCE_MANAGER_PRESETS_BY_KEY[k]) return INSTANCE_MANAGER_PRESETS_BY_KEY[k].map(withLaunchCheck);
  }
  return INSTANCE_MANAGER_PRESETS.filter((p) => p.target === tid && p.modelFamily === mf).map(withLaunchCheck);
}

export function defaultInstancePresetFor(targetId, modelFamily = DEFAULT_MODEL_FAMILY, instanceSlots = 1) {
  const list = getInstanceManagerPresets(targetId, modelFamily, instanceSlots);
  if (list.length) return list.find((p) => p.isDefault) || list[0];
  const anyForFam = getInstanceManagerPresets(targetId, modelFamily, null);
  return anyForFam.find((p) => p.isDefault) || anyForFam[0] || QUICK_PRESETS[0];
}

export function resolveAnyPreset(presetId, catalogOverride = null) {
  const pid = String(presetId || '').trim().toLowerCase();
  if (!pid) return null;
  const canon = resolveCanonicalPreset(pid);
  if (canon) return canonicalPresetToCompat(canon);
  if (catalogOverride?.presetById?.[pid]) return catalogOverride.presetById[pid];
  if (PRESET_BY_ID[pid]) return PRESET_BY_ID[pid];
  if (catalogOverride?.catalogPresetById?.[pid]) return catalogOverride.catalogPresetById[pid];
  if (INSTANCE_MANAGER_PRESET_BY_ID[pid]) return INSTANCE_MANAGER_PRESET_BY_ID[pid];
  return null;
}

export function presetToLockedConfig(preset, { instanceSlotsOverride = null } = {}) {
  const c = preset?.config || preset || {};
  const instSlots = Number.isFinite(Number(instanceSlotsOverride)) && Number(instanceSlotsOverride) >= 1
    ? Math.round(Number(instanceSlotsOverride))
    : Math.max(1, Number(c.instanceSlots ?? preset?.instanceSlots ?? 1) || 1);
  return {
    preset_id: preset?.id || c.presetId || null,
    target: c.target || preset?.target || 'desktop',
    model_family: normalizeModelFamily(c.modelFamily || preset?.modelFamily),
    instance_slots: instSlots,
    idle_timeout: parseInstanceCount(c.idleTimeout, 0) ?? ((c.target || preset?.target) === 'desktop' ? 0 : 15),
    output_limit: parseInstanceTokens(c.outputLimit) ?? INSTANCE_OUTPUT_LIMIT,
    quant: c.quant || 'UD-IQ2_XS',
    engram: c.engram || 'cpu',
    ple_quant: c.pleQuant || '',
    extra_ot: c.extraOt || '',
    ctx: Number(c.ctx || 65536),
    per_instance_ctx: Number(c.perInstanceCtx || Math.floor(Number(c.ctx || 65536) / instSlots)),
    kv_type: c.kvType || 'q8_0',
    slots: Number(c.slots || 4),
    subagents: Number(c.subagents ?? 2),
    spawn_depth: Number(c.spawnDepth ?? 1),
    depth: String(c.depth || '1'),
    parent_comp: Number(c.parentComp || computeDefaultParentCompTokens(c.ctx || 65536)),
    child_comp: Number(c.childComp ?? 0),
    mmap_ple: Boolean(c.mmapPle),
    use_mtp: c.useMtp !== false,
  };
}

export const CARD_PRESETS_BY_TARGET = Object.freeze(
  Object.fromEntries(
    RAW_MODEL_INSTANCE_TARGETS.map((t) => [
      t.id,
      Object.freeze(QUICK_PRESETS.filter((p) => p.target === t.id)),
    ]),
  ),
);

export function getPresetsForTarget(targetId) {
  const key = String(targetId || 'desktop').toLowerCase();
  return (CARD_PRESETS_BY_TARGET[key] || CARD_PRESETS_BY_TARGET.desktop).map(withLaunchCheck);
}

export const MODEL_INSTANCE_TARGETS = Object.freeze(
  RAW_MODEL_INSTANCE_TARGETS.map((t) => {
    const est = estimateInstanceResources({ target: t.id, ...t.defaults });
    const defaultEstimate = Object.freeze({
      soloTps: est.soloTps,
      perAgentTps: est.perAgentTps,
      aggTps: est.aggTps,
      qualityPct: est.qualityPct,
      quantTotalGib: est.quantTotalGib,
      coreGib: est.coreGib,
      engramTotalGib: est.engramTotalGib,
      maxVramGib: est.maxVramGib,
      vramCapGib: est.vramCapGib,
      vramPct: est.vramPct,
      vramFreeGib: est.vramFreeGib,
      hostRamGib: est.hostRamGib,
      ramCapGib: est.ramCapGib,
      ramPct: est.ramPct,
      riskLevel: est.riskLevel,
      riskTier: est.riskTier,
      cuLow: est.cuLow,
      cuHigh: est.cuHigh,
      hoursPer2kLow: est.hoursPer2kLow,
      hoursPer2kHigh: est.hoursPer2kHigh,
    });
    return Object.freeze({
      ...t,
      estimatedTokPerSec: est.soloTps,
      estimatedAggTokPerSec: est.aggTps,
      estimatedPerAgentTokPerSec: est.perAgentTps,
      estimatedQualityPct: est.qualityPct,
      menuLabel: `${t.title} · ~${est.soloTps} tok/s`,
      presetIds: Object.freeze((CARD_PRESETS_BY_TARGET[t.id] || []).map((p) => p.id)),
      defaultEstimate,
    });
  }),
);

export const TARGET_BY_ID = Object.freeze(
  Object.fromEntries(MODEL_INSTANCE_TARGETS.map((t) => [t.id, t])),
);

export function parseRunInstanceArgs(rawArg = '') {
  const raw = String(rawArg || '').trim();
  const s = raw.toLowerCase();
  if (!s) return { ok: true, action: 'open' };
  if (s === 'status' || s === 'info') return { ok: true, action: 'status' };
  if (s === 'pricing' || s === 'price' || s === 'rates' || s.startsWith('pricing ')) {
    const refresh = /\b--refresh\b|\brefresh\b/.test(s);
    return { ok: true, action: 'pricing', refresh };
  }
  if (s === 'presets' || s.startsWith('presets ')) {
    const rest = s.slice('presets'.length).trim();
    const target = TARGET_BY_ID[rest] ? rest : null;
    return { ok: true, action: 'presets', ...(target ? { target } : {}) };
  }
  if (s === 'join' || s === 'attach' || s.startsWith('join ') || s.startsWith('attach ')) {
    const parts = s.split(/\s+/).slice(1);
    const slotTok = parts.find((p) => !p.startsWith('-')) || '';
    const slot = slotTok
      ? (['0', 'desktop', 'slot0', 'slot-0'].includes(slotTok) ? 0 : (['1', '2', 'slot1', 'slot2', 'slot-1', 'slot-2'].includes(slotTok) ? normalizeColabSlot(slotTok) : null))
      : null;
    if (slotTok && slot === null && slotTok !== 'auto') {
      return { ok: false, error: 'Usage: /instance-manager join [0|1|2|desktop] [--new-lead]' };
    }
    return { ok: true, action: 'attach', slot: slot === null ? 'auto' : slot, newLead: parts.includes('--new-lead') || parts.includes('--new') };
  }
  if (s === 'detach' || s.startsWith('detach ')) {
    const stopIfLast = s.includes('--stop-if-last');
    return { ok: true, action: 'detach', stopIfLast };
  }
  if (s === 'race' || s.startsWith('race ')) {
    const rest = s.slice('race'.length).trim();
    const toks = rest.split(/\s+/).filter(Boolean);
    const tList = [];
    for (const tok of toks) {
      if (tok.startsWith('-')) continue;
      for (const piece of tok.split(',')) {
        const clean = piece.trim();
        if (TARGET_BY_ID[clean] && clean !== 'desktop') tList.push(clean);
      }
    }
    return {
      ok: true,
      action: 'race',
      targets: tList.length ? [...new Set(tList)] : ['g4', 'a100', 'h100'],
      newLead: toks.includes('--new-lead') || toks.includes('--new'),
    };
  }
  if (s === 'stop' || s === 'off') return { ok: true, action: 'stop', slot: 'all' };
  if (s.startsWith('stop ')) {
    const parts = s.slice('stop '.length).trim().split(/\s+/).filter(Boolean);
    const force = parts.includes('--force');
    const slotArg = parts.find((p) => !p.startsWith('-')) || 'all';
    if (['0', 'desktop', 'slot0', 'slot-0', '1', '2', 'all', 'slot1', 'slot2', 'slot-1', 'slot-2'].includes(slotArg)) {
      return {
        ok: true,
        action: 'stop',
        slot: normalizeColabSlot(slotArg, { allowAll: true, allowDesktop: true }),
        ...(force ? { force: true } : {}),
      };
    }
    return { ok: false, error: 'Usage: /run-instance stop [0|desktop|1|2|all] [--force]' };
  }
  if (s.startsWith('hot-swap ') || s.startsWith('hotswap ')) {
    const parts = s.split(/\s+/).slice(1);
    const pid = parts.find((p) => !p.startsWith('-')) || '';
    const preset = resolveAnyPreset(pid);
    if (!preset) {
      return { ok: false, error: `Unknown preset "${pid}".` };
    }
    return { ok: true, action: 'hot-swap', presetId: preset.id, preset, force: parts.includes('--force') };
  }
  if (s.startsWith('preset ')) {
    const pid = s.slice('preset '.length).trim().split(/\s+/)[0];
    const preset = resolveAnyPreset(pid);
    if (preset) {
      return { ok: true, action: 'preset', presetId: preset.id, preset };
    }
    return {
      ok: false,
      error: `Unknown preset "${pid}". Valid presets: ${QUICK_PRESETS.map((p) => p.id).join(', ')}`,
    };
  }
  const directPreset = resolveAnyPreset(s);
  if (directPreset) {
    return { ok: true, action: 'preset', presetId: directPreset.id, preset: directPreset };
  }
  if (TARGET_BY_ID[s]) return { ok: true, action: 'quick', target: s };
  return {
    ok: false,
    error: 'Usage: /instance-manager [status|pricing|join [0|1|2]|race [g4,a100,h100]|stop [0|1|2|all]|desktop|t4|l4|a100-40|a100|g4|h100|preset <id>]',
  };
}

export function loadInstanceRunnerConfig(stateDir) {
  const envCmd = String(process.env.TEHARNESS_INSTANCE_RUNNER || '').trim();
  let fileCatalogOverrides = null;
  if (stateDir) {
    try {
      const cfgPath = path.join(stateDir, 'instance-runner.json');
      if (fs.existsSync(cfgPath)) {
        const parsedFile = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        if (parsedFile && typeof parsedFile === 'object') {
          const ov = {};
          if (parsedFile.model && typeof parsedFile.model === 'object') ov.model = parsedFile.model;
          if (Array.isArray(parsedFile.models)) ov.models = parsedFile.models;
          if (Array.isArray(parsedFile.targets)) ov.targets = parsedFile.targets;
          if (Array.isArray(parsedFile.quants)) ov.quants = parsedFile.quants;
          if (parsedFile.presetsByTarget && typeof parsedFile.presetsByTarget === 'object') ov.presetsByTarget = parsedFile.presetsByTarget;
          if (Object.keys(ov).length) fileCatalogOverrides = ov;
        }
      }
    } catch {
      fileCatalogOverrides = null;
    }
  }
  if (envCmd) {
    const slot1Url = String(process.env.TEHARNESS_COLAB_LLM_URL || DEFAULT_COLAB_SLOT1_URL);
    const slot2Url = String(process.env.TEHARNESS_COLAB_SLOT2_LLM_URL || DEFAULT_COLAB_SLOT2_URL);
    return {
      configured: true,
      command: envCmd,
      argsPrefix: [],
      accountLabel: String(process.env.TEHARNESS_INSTANCE_ACCOUNT || 'Configured Colab'),
      desktopBaseUrl: String(process.env.TEHARNESS_DESKTOP_LLM_URL || DEFAULT_DESKTOP_URL),
      colabBaseUrl: slot1Url,
      colabSlot1BaseUrl: slot1Url,
      colabSlot2BaseUrl: slot2Url,
      colabSlotUrls: {},
      ...(fileCatalogOverrides ? { catalogOverrides: fileCatalogOverrides } : {}),
    };
  }
  if (!stateDir) return { configured: false };
  const cfgPath = path.join(stateDir, 'instance-runner.json');
  try {
    if (!fs.existsSync(cfgPath)) return { configured: false };
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return { configured: false };
    const hasCommand = typeof parsed.command === 'string' && Boolean(parsed.command.trim());
    const slot1Url = typeof parsed.colabSlot1BaseUrl === 'string'
      ? parsed.colabSlot1BaseUrl
      : (typeof parsed.colabBaseUrl === 'string' ? parsed.colabBaseUrl : DEFAULT_COLAB_SLOT1_URL);
    const slot2Url = typeof parsed.colabSlot2BaseUrl === 'string'
      ? parsed.colabSlot2BaseUrl
      : (typeof parsed.colabBaseUrl2 === 'string'
          ? parsed.colabBaseUrl2
          : (typeof parsed.colabSlots?.['2']?.baseUrl === 'string' ? parsed.colabSlots['2'].baseUrl : DEFAULT_COLAB_SLOT2_URL));
    const catalogOverrides = {};
    if (parsed.model && typeof parsed.model === 'object') catalogOverrides.model = parsed.model;
    if (Array.isArray(parsed.models)) catalogOverrides.models = parsed.models;
    if (Array.isArray(parsed.targets)) catalogOverrides.targets = parsed.targets;
    if (Array.isArray(parsed.quants)) catalogOverrides.quants = parsed.quants;
    if (parsed.presetsByTarget && typeof parsed.presetsByTarget === 'object') catalogOverrides.presetsByTarget = parsed.presetsByTarget;
    return {
      configured: hasCommand,
      command: hasCommand ? parsed.command.trim() : null,
      argsPrefix: Array.isArray(parsed.argsPrefix) ? parsed.argsPrefix.map(String) : [],
      accountLabel: typeof parsed.accountLabel === 'string' ? parsed.accountLabel : 'Cloud GPU',
      desktopBaseUrl: typeof parsed.desktopBaseUrl === 'string' ? parsed.desktopBaseUrl : DEFAULT_DESKTOP_URL,
      colabBaseUrl: slot1Url,
      colabSlot1BaseUrl: slot1Url,
      colabSlot2BaseUrl: slot2Url,
      colabSlotUrls: colabSlotUrlMap(parsed),
      customProviderId: typeof parsed.customProviderId === 'string' ? parsed.customProviderId : null,
      ...(Object.keys(catalogOverrides).length ? { catalogOverrides } : {}),
    };
  } catch {
    return { configured: false };
  }
}

/**
 * Resolve the effective user-configurable `/run-instance` catalog from `<stateDir>/instance-runner.json`
 * plus optional live `runnerStatus` (e.g. detected local GPU name in `runnerStatus.desktop.gpu.name`).
 * Falls back 100% cleanly to the shipped generic defaults when no overrides are configured.
 */
export function resolveInstanceCatalog(stateDir = null, runnerStatus = null) {
  const runnerCfg = stateDir ? loadInstanceRunnerConfig(stateDir) : { configured: false };
  const ov = runnerCfg?.catalogOverrides || null;
  const detectedGpuName = typeof runnerStatus?.desktop?.gpu?.name === 'string' && runnerStatus.desktop.gpu.name.trim()
    ? runnerStatus.desktop.gpu.name.trim()
    : (typeof runnerStatus?.desktop?.gpu_name === 'string' && runnerStatus.desktop.gpu_name.trim()
        ? runnerStatus.desktop.gpu_name.trim()
        : null);

  if (!ov && !detectedGpuName) {
    return {
      schemaVersion: CANONICAL_SCHEMA_VERSION,
      customCatalogApplied: false,
      cards: CANONICAL_CARDS,
      canonicalModels: CANONICAL_MODELS,
      archetypes: CANONICAL_ARCHETYPES,
      engines: ['gguf', 'llamacpp', 'tesolo-v3', 'vllm', 'ollama'],
      presetsByCardModel: NESTED_LOCAL_PRESETS_BY_CARD_MODEL,
      models: MODEL_INSTANCE_MODELS,
      modelFamilies: MODEL_FAMILIES,
      pleQuants: FLASH_NEXT_PLE_QUANTS,
      quantsByFamily: {
        [DEFAULT_MODEL_FAMILY]: QWEN4_35B_QUANTS,
        [MUSE_GLIMMER15_MODEL_FAMILY]: MUSE_GLIMMER15_QUANTS,
    [QWEN4_TEQ1_MODEL_FAMILY]: QWEN4_TEQ1_QUANTS,
        [QWEN4_BASE_MODEL_FAMILY]: QWEN4_35B_QUANTS,
        [FLASH_NEXT_MODEL_FAMILY]: FLASH_NEXT_QUANTS,
        [DEEPSEEK41_MODEL_FAMILY]: DEEPSEEK41_QUANTS,
      },
      validInstanceSlots: VALID_INSTANCE_SLOTS,
      targets: MODEL_INSTANCE_TARGETS,
      targetsById: RAW_TARGET_BY_ID,
      quants: MODEL_INSTANCE_QUANTS,
      quantsById: QUANT_BY_ID,
      presetsByTarget: CARD_PRESETS_BY_TARGET,
      presets: QUICK_PRESETS,
      presetById: PRESET_BY_ID,
      catalogPresets: INSTANCE_MANAGER_PRESETS,
      catalogPresetsByKey: INSTANCE_MANAGER_PRESETS_BY_KEY,
      catalogPresetById: INSTANCE_MANAGER_PRESET_BY_ID,
    };
  }

  // 1. Models
  let models = [...MODEL_INSTANCE_MODELS];
  if (Array.isArray(ov?.models) && ov.models.length > 0) {
    models = ov.models
      .filter((m) => m && typeof m.id === 'string' && m.id.trim())
      .map((m) => ({
        id: m.id.trim(),
        label: typeof m.label === 'string' && m.label.trim() ? m.label.trim() : m.id.trim(),
        family: typeof m.family === 'string' ? m.family : (typeof m.architecture === 'string' ? m.architecture : m.id.trim()),
        ...(Number.isFinite(Number(m.nativeCtx)) ? { nativeCtx: Number(m.nativeCtx) } : {}),
        ...(typeof m.defaultEndpoint === 'string' ? { defaultEndpoint: m.defaultEndpoint } : {}),
      }));
  } else if (ov?.model && typeof ov.model.id === 'string' && ov.model.id.trim()) {
    const m = ov.model;
    models = [{
      id: m.id.trim(),
      label: typeof m.label === 'string' && m.label.trim() ? m.label.trim() : m.id.trim(),
      family: typeof m.family === 'string' ? m.family : (typeof m.architecture === 'string' ? m.architecture : m.id.trim()),
      ...(Number.isFinite(Number(m.nativeCtx)) ? { nativeCtx: Number(m.nativeCtx) } : {}),
      ...(typeof m.defaultEndpoint === 'string' ? { defaultEndpoint: m.defaultEndpoint } : {}),
    }];
  }

  // 2. Quants
  const quantsMap = new Map(MODEL_INSTANCE_QUANTS.map((q) => [q.id, q]));
  if (Array.isArray(ov?.quants) && ov.quants.length > 0) {
    for (const q of ov.quants) {
      if (!q || typeof q.id !== 'string' || !q.id.trim()) continue;
      const coreGib = Number(q.coreGib ?? q.sizeGib ?? 12);
      const engramGib = Number(q.engramGib ?? 0);
      const totalGib = Number(q.totalGib ?? round2(coreGib + engramGib));
      const activeGb = Math.max(0.5, Number(q.activeGb ?? Math.min(coreGib, Math.max(1.5, coreGib * 0.25))));
      const qualityPct = Number.isFinite(Number(q.qualityPct)) ? Number(q.qualityPct) : 95;
      quantsMap.set(q.id.trim(), {
        id: q.id.trim(),
        label: typeof q.label === 'string' && q.label.trim() ? q.label.trim() : `${q.id.trim()} (${totalGib}G · ~${qualityPct}% qual)`,
        bpw: typeof q.bpw === 'string' ? q.bpw : 'custom',
        coreGib,
        engramGib,
        totalGib,
        activeGb,
        qualityPct,
        qualityTier: typeof q.qualityTier === 'string' ? q.qualityTier : `Custom (${qualityPct}% qual)`,
      });
    }
  }
  const quants = Array.isArray(ov?.quants) && ov.quants.length > 0
    ? ov.quants.map((q) => quantsMap.get(String(q?.id || '').trim())).filter(Boolean)
    : [...quantsMap.values()];
  const quantsById = Object.fromEntries(quants.map((q) => [q.id, q]));
  const firstQuantId = quants[0]?.id || 'UD-IQ2_XS';

  // 3. Targets (merge/override shipped targets or append custom targets + live local GPU name)
  const rawTargetsList = RAW_MODEL_INSTANCE_TARGETS.map((t) => {
    const nextLockQuant = t.lockQuant && quantsById[t.lockQuant] ? t.lockQuant : null;
    const nextDefaults = quantsById[t.defaults.quant]
      ? t.defaults
      : { ...t.defaults, quant: firstQuantId };
    if (t.id === 'desktop' && detectedGpuName) {
      const shortGpu = detectedGpuName.replace(/^NVIDIA\s+GeForce\s+/i, '').replace(/^NVIDIA\s+/i, '').slice(0, 22);
      return {
        ...t,
        lockQuant: nextLockQuant,
        defaults: nextDefaults,
        title: `Local GPU · ${detectedGpuName}`,
        shortTitle: `${shortGpu} (${Math.round(t.vramGib)}G)`,
      };
    }
    return { ...t, lockQuant: nextLockQuant, defaults: nextDefaults };
  });
  const targetMap = new Map(rawTargetsList.map((t) => [t.id, t]));
  if (Array.isArray(ov?.targets) && ov.targets.length > 0) {
    for (const rawT of ov.targets) {
      if (!rawT || typeof rawT.id !== 'string' || !rawT.id.trim()) continue;
      const tid = rawT.id.trim().toLowerCase();
      const base = targetMap.get(tid);
      const vramGib = Number.isFinite(Number(rawT.vramGib)) ? Number(rawT.vramGib) : (base?.vramGib ?? 24);
      const ramGib = Number.isFinite(Number(rawT.ramGib)) ? Number(rawT.ramGib) : (base?.ramGib ?? 64);
      const bwGbs = Number.isFinite(Number(rawT.bwGbs)) ? Number(rawT.bwGbs) : (base?.bwGbs ?? 800);
      const cuLow = tid === 'desktop' ? 0 : null;
      const cuHigh = cuLow;
      const defQ = (rawT.defaults?.quant && quantsById[rawT.defaults.quant])
        ? rawT.defaults.quant
        : (base?.defaults?.quant && quantsById[base.defaults.quant] ? base.defaults.quant : firstQuantId);
      targetMap.set(tid, {
        ...(base || {}),
        id: tid,
        title: typeof rawT.title === 'string' && rawT.title.trim() ? rawT.title.trim() : (base?.title || tid.toUpperCase()),
        shortTitle: typeof rawT.shortTitle === 'string' && rawT.shortTitle.trim() ? rawT.shortTitle.trim() : (typeof rawT.title === 'string' ? rawT.title.trim().slice(0, 24) : (base?.shortTitle || tid.toUpperCase())),
        subtitle: typeof rawT.subtitle === 'string' ? rawT.subtitle : (base?.subtitle || `${vramGib} GB VRAM · ${bwGbs} GB/s`),
        costLabel: tid === 'desktop' ? 'Local' : 'Live usage on assignment',
        costShort: tid === 'desktop' ? 'Local' : 'No quote',
        vramGib,
        ramGib,
        bwGbs,
        cuLow,
        cuHigh,
        lockQuant: rawT.lockQuant !== undefined ? rawT.lockQuant : (base?.lockQuant ?? null),
        lockEngram: rawT.lockEngram !== undefined ? rawT.lockEngram : (base?.lockEngram ?? null),
        defaultPresetId: typeof rawT.defaultPresetId === 'string' ? rawT.defaultPresetId : (base?.defaultPresetId || null),
        ...(Number.isFinite(Number(rawT.archEff)) ? { archEff: Number(rawT.archEff) } : {}),
        ...(Number.isFinite(Number(rawT.mtpBoost)) ? { mtpBoost: Number(rawT.mtpBoost) } : {}),
        defaults: (() => {
          const defCtx = Number(rawT.defaults?.ctx ?? base?.defaults?.ctx ?? 65536);
          return {
            quant: defQ,
            engram: rawT.defaults?.engram || base?.defaults?.engram || 'gpu',
            ctx: defCtx,
            kvType: rawT.defaults?.kvType || base?.defaults?.kvType || 'q8_0',
            slots: Number(rawT.defaults?.slots ?? base?.defaults?.slots ?? 4),
            subagents: Number(rawT.defaults?.subagents ?? base?.defaults?.subagents ?? 2),
            spawnDepth: Number(rawT.defaults?.spawnDepth ?? base?.defaults?.spawnDepth ?? 1),
            depth: String(rawT.defaults?.depth ?? base?.defaults?.depth ?? '1'),
            parentComp: Number(rawT.defaults?.parentComp ?? base?.defaults?.parentComp ?? computeDefaultParentCompTokens(defCtx)),
            childComp: Number(rawT.defaults?.childComp ?? base?.defaults?.childComp ?? 16000),
          };
        })(),
      });
    }
  }
  const rawTargets = [...targetMap.values()];
  const targetsById = Object.fromEntries(rawTargets.map((t) => [t.id, t]));
  const partialCatalog = { models, targetsById, quantsById };

  // 4. Presets
  const presetsByTarget = {};
  const allPresets = [];
  for (const t of rawTargets) {
    const customList = Array.isArray(ov?.presetsByTarget?.[t.id]) ? ov.presetsByTarget[t.id] : null;
    const baseList = customList || RAW_CARD_PRESETS.filter((p) => p.target === t.id);
    const hydrated = baseList.map((p) => {
      const cfg = normalizeInstanceState({ target: t.id, ...(p.config || {}) }, partialCatalog);
      const est = estimateInstanceResources(cfg, partialCatalog);
      return {
        id: String(p.id || `${t.id}-preset`).trim().toLowerCase(),
        target: t.id,
        name: String(p.name || p.id || 'Preset'),
        badge: String(p.badge || 'Custom'),
        description: String(p.description || ''),
        isDefault: Boolean(p.isDefault),
        config: cfg,
        estimatedTokPerSec: est.soloTps,
        estimatedAggTokPerSec: est.aggTps,
        estimatedPerAgentTokPerSec: est.perAgentTps,
        qualityPct: est.qualityPct,
        vramPct: est.vramPct,
        maxVramGib: est.maxVramGib,
        vramCapGib: est.vramCapGib,
        cuPerHr: formatCuPerHr(est.cuLow, est.cuHigh),
        riskLevel: est.riskLevel,
        riskTier: est.riskTier,
      };
    });
    presetsByTarget[t.id] = hydrated;
    allPresets.push(...hydrated);
  }
  const presetById = Object.fromEntries(allPresets.map((p) => [p.id, p]));

  // 5. Hydrate target estimates
  const targets = rawTargets.map((t) => {
    const est = estimateInstanceResources({ target: t.id, ...t.defaults }, partialCatalog);
    return {
      ...t,
      estimatedTokPerSec: est.soloTps,
      estimatedAggTokPerSec: est.aggTps,
      estimatedPerAgentTokPerSec: est.perAgentTps,
      estimatedQualityPct: est.qualityPct,
      menuLabel: `${t.title} · ~${est.soloTps} tok/s`,
      presetIds: (presetsByTarget[t.id] || []).map((p) => p.id),
      defaultEstimate: {
        soloTps: est.soloTps,
        perAgentTps: est.perAgentTps,
        aggTps: est.aggTps,
        qualityPct: est.qualityPct,
        quantTotalGib: est.quantTotalGib,
        coreGib: est.coreGib,
        engramTotalGib: est.engramTotalGib,
        maxVramGib: est.maxVramGib,
        vramCapGib: est.vramCapGib,
        vramPct: est.vramPct,
        vramFreeGib: est.vramFreeGib,
        hostRamGib: est.hostRamGib,
        ramCapGib: est.ramCapGib,
        ramPct: est.ramPct,
        riskLevel: est.riskLevel,
        riskTier: est.riskTier,
        cuLow: est.cuLow,
        cuHigh: est.cuHigh,
        hoursPer2kLow: est.hoursPer2kLow,
        hoursPer2kHigh: est.hoursPer2kHigh,
      },
    };
  });

  // Build family descriptors reflecting any custom labels in instance-runner.json
  const resolvedFamilies = Object.fromEntries(MODEL_FAMILY_ORDER.map((fam) => {
    const baseFam = MODEL_FAMILIES[fam];
    const match = models.find((m) => normalizeModelFamily(m.family || m.id) === fam);
    return [fam, {
      ...baseFam,
      ...(match
        ? {
            modelId: match.id,
            title: match.label,
            short: match.label.split(/[·(]/)[0].trim() || baseFam.short,
          }
        : {}),
    }];
  }));

  return {
    schemaVersion: CANONICAL_SCHEMA_VERSION,
    customCatalogApplied: Boolean(ov),
    cards: CANONICAL_CARDS,
    canonicalModels: CANONICAL_MODELS,
    archetypes: CANONICAL_ARCHETYPES,
    engines: ['gguf', 'llamacpp', 'tesolo-v3', 'vllm', 'ollama'],
    presetsByCardModel: NESTED_LOCAL_PRESETS_BY_CARD_MODEL,
    models,
    modelFamilies: resolvedFamilies,
    pleQuants: FLASH_NEXT_PLE_QUANTS,
    quantsByFamily: {
      [DEFAULT_MODEL_FAMILY]: quants,
      [MUSE_GLIMMER15_MODEL_FAMILY]: MUSE_GLIMMER15_QUANTS,
    [QWEN4_TEQ1_MODEL_FAMILY]: QWEN4_TEQ1_QUANTS,
      [QWEN4_BASE_MODEL_FAMILY]: quants,
      [FLASH_NEXT_MODEL_FAMILY]: FLASH_NEXT_QUANTS,
      [DEEPSEEK41_MODEL_FAMILY]: DEEPSEEK41_QUANTS,
    },
    validInstanceSlots: VALID_INSTANCE_SLOTS,
    targets,
    targetsById,
    quants,
    quantsById,
    presetsByTarget,
    presets: allPresets,
    presetById,
    catalogPresets: INSTANCE_MANAGER_PRESETS,
    catalogPresetsByKey: INSTANCE_MANAGER_PRESETS_BY_KEY,
    catalogPresetById: INSTANCE_MANAGER_PRESET_BY_ID,
  };
}

export function parseRunnerProgressLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return null;
  let jsonStr = null;
  if (trimmed.startsWith('PROGRESS:')) {
    jsonStr = trimmed.slice('PROGRESS:'.length).trim();
  } else if (trimmed.startsWith('{') && trimmed.includes('"progress"')) {
    jsonStr = trimmed;
  } else {
    return null;
  }
  try {
    const obj = JSON.parse(jsonStr);
    if (!obj || typeof obj !== 'object') return null;
    if (!trimmed.startsWith('PROGRESS:') && obj.event !== 'progress') return null;
    const attemptNum = Number(obj.attempt);
    const waitNum = Number(obj.wait_sec ?? obj.waitSec);
    const slotNum = Number(obj.slot);
    return {
      stage: typeof obj.stage === 'string' && obj.stage.trim() ? obj.stage.trim() : 'working',
      attempt: Number.isFinite(attemptNum) && attemptNum >= 0 ? Math.round(attemptNum) : null,
      target: typeof obj.target === 'string' && obj.target.trim() ? obj.target.trim() : null,
      slot: ((Number.isInteger(slotNum) && slotNum >= 1 && slotNum <= 8)) ? slotNum : null,
      waitSec: Number.isFinite(waitNum) && waitNum >= 0 ? Math.round(waitNum) : null,
      message: typeof obj.message === 'string' && obj.message.trim()
        ? obj.message.trim().slice(0, 280)
        : (typeof obj.stage === 'string' ? obj.stage : 'Working…'),
      updatedAt: new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export async function invokeInstanceRunner(
  stateDir,
  args,
  { stdinText = null, timeoutMs = 45000, onProgress = null, signal = null, onChild = null } = {},
) {
  const runner = loadInstanceRunnerConfig(stateDir);
  if (!runner.configured) {
    return { ok: false, unconfigured: true, error: 'No external cloud instance runner configured in <stateDir>/instance-runner.json.' };
  }
  if (signal?.aborted) {
    return { ok: false, cancelled: true, code: 'CANCELLED', error: 'Instance runner cancelled.' };
  }
  return new Promise((resolve) => {
    const child = spawn(runner.command, [...runner.argsPrefix, ...args], {
      stdio: [stdinText !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      env: process.env,
    });
    try { onChild?.(child); } catch {}
    let stdout = '';
    let stderr = '';
    let stdoutBuf = '';
    let stderrBuf = '';
    let settled = false;
    let cancelled = false;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(payload);
    };

    const killChild = () => {
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => {
        try { if (child.exitCode === null && !child.killed) child.kill('SIGKILL'); } catch {}
      }, 2500).unref?.();
    };

    const onAbort = () => {
      cancelled = true;
      killChild();
      finish({ ok: false, cancelled: true, code: 'CANCELLED', error: 'Instance launch cancelled.' });
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const hasTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0;
    const timer = hasTimeout
      ? setTimeout(() => {
          killChild();
          finish({ ok: false, error: `Instance runner timed out after ${Math.round(Number(timeoutMs) / 1000)}s.` });
        }, Number(timeoutMs))
      : null;
    timer?.unref?.();

    const feedLines = (chunkStr, isErr) => {
      if (isErr) {
        stderr += chunkStr;
        stderrBuf += chunkStr;
        const parts = stderrBuf.split(/\r?\n/);
        stderrBuf = parts.pop() || '';
        for (const ln of parts) {
          const prog = parseRunnerProgressLine(ln);
          if (prog) { try { onProgress?.(prog); } catch {} }
        }
      } else {
        stdout += chunkStr;
        stdoutBuf += chunkStr;
        const parts = stdoutBuf.split(/\r?\n/);
        stdoutBuf = parts.pop() || '';
        for (const ln of parts) {
          const prog = parseRunnerProgressLine(ln);
          if (prog) { try { onProgress?.(prog); } catch {} }
        }
      }
    };

    child.stdout.on('data', (chunk) => feedLines(chunk.toString('utf8'), false));
    child.stderr.on('data', (chunk) => feedLines(chunk.toString('utf8'), true));
    child.on('error', (err) => {
      finish({ ok: false, error: err?.message || String(err) });
    });
    child.on('close', (code) => {
      if (stderrBuf) {
        const prog = parseRunnerProgressLine(stderrBuf);
        if (prog) { try { onProgress?.(prog); } catch {} }
      }
      if (stdoutBuf) {
        const prog = parseRunnerProgressLine(stdoutBuf);
        if (prog) { try { onProgress?.(prog); } catch {} }
      }
      if (cancelled) {
        finish({ ok: false, cancelled: true, code: 'CANCELLED', error: 'Instance launch cancelled.' });
        return;
      }
      let lastObj = null;
      for (const ln of stdout.split(/\r?\n/)) {
        const t = ln.trim();
        if (!t.startsWith('{')) continue;
        try {
          const obj = JSON.parse(t);
          if (obj && obj.event !== 'progress') lastObj = obj;
        } catch {}
      }
      if (!lastObj) {
        const whole = stdout.trim();
        if (whole.startsWith('{') && whole.endsWith('}')) {
          try {
            const parsed = JSON.parse(whole);
            if (parsed && typeof parsed === 'object' && parsed.event !== 'progress') lastObj = parsed;
          } catch {}
        }
      }
      if (lastObj && typeof lastObj === 'object') {
        finish(lastObj);
      } else {
        finish({
          ok: false,
          error: (stderr || stdout || `Runner exited with code ${code}`).trim().slice(0, 400),
        });
      }
    });
    if (stdinText !== null && child.stdin) {
      child.stdin.write(stdinText);
      child.stdin.end();
    }
  });
}

export function formatInstanceSummary(inst, est = null, catalogOverride = null) {
  const n = normalizeInstanceState(inst, catalogOverride);
  const { targetsById } = resolveCatalogMaps(catalogOverride, n.modelFamily);
  const e = est || estimateInstanceResources(n, catalogOverride);
  const t = targetsById[n.target] || TARGET_BY_ID[n.target] || { shortTitle: n.target };
  const isFn = n.modelFamily === FLASH_NEXT_MODEL_FAMILY;
  const famTag = isFn
    ? 'Flash-Next 125B · '
    : (n.modelFamily === QWEN4_TEQ1_MODEL_FAMILY
        ? 'TEQwenQuant · '
        : (n.modelFamily === QWEN4_BASE_MODEL_FAMILY
            ? 'Qwen4 Base · '
            : (n.modelFamily === DEEPSEEK41_MODEL_FAMILY ? 'DeepSeek V4.1 · ' : '')));
  const sharedTag = n.instanceSlots > 1 ? ` · ${n.instanceSlots} shared leads` : '';
  const agentTag = n.subagents === 0 ? 'Solo (0 subagents)' : `${n.subagents} subagents`;
  const speedTag = (n.subagents === 0 && n.instanceSlots <= 1)
    ? `~${e.soloTps} tok/s (Solo)`
    : `~${e.soloTps} tok/s (~${e.aggTps} agg · ~${e.perAgentTps}/ag)`;
  const pleTag = isFn
    ? `${(n.pleQuant || 'iq4_nl').toUpperCase()} PLE`
    : `${n.engram.toUpperCase()} PLE`;
  return `${t.shortTitle} · ${famTag}${n.quant} (${pleTag}) · ${formatInstanceTokens(n.ctx)} ${n.kvType} · ${formatInstanceTokens(n.outputLimit)} reply · ${n.slots} concurrent${sharedTag} · ${agentTag} · ${speedTag} · ~${e.qualityPct}% qual · ${e.maxVramGib}/${e.vramCapGib}G VRAM [${e.riskLevel}]`;
}

export const CLOUD_PROFILE_KEY_RE = /^[a-z0-9_-]{1,32}$/;
export const CLOUD_SESSION_NAME_RE = /^[a-zA-Z0-9._:-]{1,96}$/;

export function isValidCloudProfileKey(value) {
  return typeof value === 'string' && CLOUD_PROFILE_KEY_RE.test(value.trim().toLowerCase());
}

export function isValidCloudSessionName(value) {
  return typeof value === 'string' && CLOUD_SESSION_NAME_RE.test(value.trim());
}

export function parseColabAccountArgs(rawText = '') {
  const s = String(rawText || '').trim();
  if (!s || s.toLowerCase() === 'status' || s.toLowerCase() === 'list') {
    return { ok: true, action: 'status' };
  }
  const parts = s.split(/\s+/).filter(Boolean);
  const head = parts[0].toLowerCase();
  if (head === 'free' || head === 'free-slot') {
    const profile = (parts[1] || '').toLowerCase();
    if (!isValidCloudProfileKey(profile) || profile === 'auto') {
      return { ok: false, error: 'Usage: /colab-account free <account-key> [session]' };
    }
    const session = parts[2] ? parts[2].trim() : null;
    if (session && !isValidCloudSessionName(session)) {
      return { ok: false, error: 'Invalid session name (use letters, digits, ., _, :, -).' };
    }
    if (parts.length > 3) {
      return { ok: false, error: 'Usage: /colab-account free <account-key> [session]' };
    }
    return { ok: true, action: 'free', profile, ...(session ? { session } : {}) };
  }
  if (head === 'use') {
    const profile = (parts[1] || '').toLowerCase();
    if (parts.length !== 2 || !isValidCloudProfileKey(profile)) {
      return { ok: false, error: 'Usage: /colab-account [status | <account-key|auto> | free <account-key> [session]]' };
    }
    return { ok: true, action: 'use', profile };
  }
  if (parts.length === 1 && isValidCloudProfileKey(head)) {
    return { ok: true, action: 'use', profile: head };
  }
  return { ok: false, error: 'Usage: /colab-account [status | <account-key|auto> | free <account-key> [session]]' };
}

export function formatCloudAccountsSummary(data) {
  if (!data || data.configured === false) {
    return 'Cloud GPU accounts: not configured (<stateDir>/instance-runner.json).';
  }
  const mode = String(data.mode || 'auto');
  const eff = data.effective_profile ? String(data.effective_profile) : 'none';
  const list = Array.isArray(data.accounts) ? data.accounts : [];
  if (!list.length) {
    return `Cloud GPU accounts [mode=${mode}, active=${eff}]: none reported by runner.`;
  }
  const rows = list.map((a) => {
    const key = String(a?.key || '?');
    const acct = a?.account ? ` (${a.account})` : '';
    const auth = a?.authenticated === false
      ? 'sign-in needed'
      : (typeof a?.balance_cu === 'number' ? `${a.balance_cu.toFixed(1)} CU` : 'authed');
    const act = a?.active_assignments != null && Number.isFinite(Number(a.active_assignments)) ? Number(a.active_assignments) : 0;
    const hasMax = a?.max_assignments != null && Number.isFinite(Number(a.max_assignments)) && Number(a.max_assignments) > 0;
    const use = hasMax ? `${act}/${Number(a.max_assignments)} GPUs on` : (act > 0 ? `${act} GPU${act === 1 ? '' : 's'} on` : 'idle');
    const el = Array.isArray(a?.eligible_gpus) ? a.eligible_gpus.map((g) => String(g).toUpperCase()) : [];
    const lowBal = typeof a?.balance_cu === 'number' && a.balance_cu < COLAB_LOW_BALANCE_CU;
    const can = a?.authenticated === false ? '' : (lowBal ? (el.length ? `, ${el.join('/')} free only` : ', needs CU') : '');
    const sess = Array.isArray(a?.sessions) && a.sessions.length
      ? ` [${a.sessions.map((x) => (typeof x === 'string' ? x : (x?.name || x?.id || '?'))).join(', ')}]`
      : '';
    const mark = key === eff ? '*' : '';
    return `${mark}${key}${acct}: ${auth}${can}, ${use}${sess}`;
  });
  return `Cloud Accounts [mode=${mode} → ${eff}]: ${rows.join(' | ')} · /colab-account <key|auto> | free <key>`;
}

export function extractCloudAccountSummary(raw, prev = null) {
  if (!raw || typeof raw !== 'object') return prev || null;
  const src = raw.colab_auth && typeof raw.colab_auth === 'object' ? raw.colab_auth : raw;
  const accounts = Array.isArray(raw.accounts)
    ? raw.accounts
    : (Array.isArray(src.accounts) ? src.accounts : []);
  const modeRaw = raw.mode ?? src.profile_mode ?? src.mode ?? prev?.mode;
  const mode = typeof modeRaw === 'string' && modeRaw.trim() ? modeRaw.trim() : null;
  const profRaw = raw.effective_profile ?? src.profile ?? src.effective_profile ?? raw.profile ?? prev?.profile;
  const profile = typeof profRaw === 'string' && profRaw.trim() ? profRaw.trim() : null;
  const matched = profile ? accounts.find((a) => String(a?.key || '') === profile) : null;
  const sameProfileAsPrev = Boolean(prev && profile && prev.profile === profile);
  const authenticated = src.authenticated !== undefined
    ? Boolean(src.authenticated)
    : (matched?.authenticated !== undefined
        ? Boolean(matched.authenticated)
        : (sameProfileAsPrev && prev.authenticated !== undefined ? prev.authenticated : null));
  const account = (typeof src.account === 'string' && src.account.trim())
    ? src.account.trim()
    : (typeof matched?.account === 'string' && matched.account.trim()
        ? matched.account.trim()
        : (sameProfileAsPrev && prev.account ? prev.account : null));
  const balRaw = src.balance_cu ?? matched?.balance_cu ?? (sameProfileAsPrev ? prev.balanceCu : null);
  const balanceCu = (balRaw !== null && balRaw !== undefined && Number.isFinite(Number(balRaw)))
    ? Math.round(Number(balRaw) * 100) / 100
    : null;
  const maxRaw = src.max_assignments ?? matched?.max_assignments ?? (sameProfileAsPrev ? prev.maxAssignments : null);
  const maxAssignments = (maxRaw !== null && maxRaw !== undefined && Number.isFinite(Number(maxRaw)) && Number(maxRaw) > 0)
    ? Math.round(Number(maxRaw))
    : 2;
  const actRaw = raw.remaining_assignments ?? src.active_assignments ?? matched?.active_assignments ?? (sameProfileAsPrev ? prev.activeAssignments : null);
  const activeAssignments = (actRaw !== null && actRaw !== undefined && Number.isFinite(Number(actRaw)) && Number(actRaw) >= 0)
    ? Math.round(Number(actRaw))
    : null;
  const freeRaw = (raw.remaining_assignments !== undefined && raw.remaining_assignments !== null)
    ? Math.max(0, maxAssignments - Number(raw.remaining_assignments))
    : (src.free_slots ?? matched?.free_slots);
  const freeSlots = (freeRaw !== null && freeRaw !== undefined && Number.isFinite(Number(freeRaw)) && Number(freeRaw) >= 0)
    ? Math.round(Number(freeRaw))
    : (activeAssignments !== null ? Math.max(0, maxAssignments - activeAssignments) : null);
  if (!mode && !profile && authenticated === null && balanceCu === null && freeSlots === null) {
    return prev || null;
  }
  return {
    ...(mode ? { mode } : {}),
    ...(profile ? { profile } : {}),
    ...(account ? { account } : {}),
    ...(authenticated !== null ? { authenticated } : {}),
    ...(balanceCu !== null ? { balanceCu } : {}),
    ...(activeAssignments !== null ? { activeAssignments } : {}),
    maxAssignments,
    ...(freeSlots !== null ? { freeSlots } : {}),
  };
}

export function formatCloudAccountCorner(summary, { configured = true, accountLabel = 'Cloud', includeSignInHint = false } = {}) {
  if (!configured) return 'Local-only (no cloud runner configured)';
  const s = summary && typeof summary === 'object' ? summary : null;
  const tag = s?.profile ? `[${s.profile}]` : `(${accountLabel || 'account'})`;
  if (!s || s.authenticated === false) {
    return `Cloud ${tag}: sign-in needed${includeSignInHint ? ' [o]' : ''}`;
  }
  const parts = [];
  if (s.account) parts.push(s.account);
  else if (accountLabel) parts.push(accountLabel);
  if (typeof s.balanceCu === 'number') parts.push(`${s.balanceCu.toFixed(1)} CU`);
  else parts.push('Connected');
  if (Number.isFinite(Number(s.activeAssignments)) && Number(s.activeAssignments) > 0) {
    parts.push(`${Number(s.activeAssignments)} GPU${Number(s.activeAssignments) === 1 ? '' : 's'} on`);
  }
  return `Cloud ${tag} ${parts.join(' · ')}`;
}

export function formatLeadInstanceBadge(lead, globalModelInstance = null, cloudAccount = null) {
  if (!lead || typeof lead !== 'object') return null;
  const hasLeadInst = Boolean(lead.modelInstance && typeof lead.modelInstance === 'object');
  const isLocalOrCustom = hasLeadInst
    || lead.provider === 'custom'
    || Boolean(lead.customProviderId)
    || /qwen/i.test(String(lead.model || ''));
  if (!isLocalOrCustom) return null;
  const inst = hasLeadInst ? lead.modelInstance : (globalModelInstance || null);
  const target = String(inst?.target || 'desktop').toLowerCase();
  const slot = colabSlotNumber(inst?.slot) || 1;
  if (inst?.detached) return { text: 'GPU detached', target, tone: 'amber', freeSlots: null };
  const toolMode = instanceToolMode(inst);
  const toolStatus = inst?.tools === false ? ' · Chat only' : toolMode === 'on' ? '' : ' · Tools ' + toolMode;
  if (inst?.managedId) {
    return { text: rentalPlace(inst) + toolStatus + ' · ' + (inst.gpu || 'GPU'), target, tone: 'cyan', freeSlots: null };
  }
  if (target === 'server') return { text: [inst.place, inst.gpu].filter(Boolean).join(' · ') + toolStatus, target, tone: 'mint', freeSlots: null };
  const targetBadgeName = target === 'desktop'
    ? 'Desktop'
    : (target === 'a100' ? 'A100 80GB'
      : (target === 'a100-40' ? 'A100 40GB'
        : target.toUpperCase()));
  const targetLabel = target === 'desktop'
    ? 'Desktop'
    : `Colab#${slot} ${targetBadgeName}`;
  const freeSlots = typeof cloudAccount?.freeSlots === 'number' ? cloudAccount.freeSlots : null;
  const tone = freeSlots === 0 ? 'amber' : (target !== 'desktop' ? 'cyan' : 'mint');
  return { text: targetLabel + toolStatus, tone, target, freeSlots };   // the account and its balance are on the Instances page
}


function shortenJobLabel(raw) {
  const s = String(raw || '').replace(/\s*\(TE Orch(?: Local)?\)\s*$/i, '').replace(/\s+/g, ' ').trim();
  return s || 'Lead';
}

function shortElapsed(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const parts = s.split(':');
  if (parts.length === 3) {
    const h = Number(parts[0]);
    const m = Number(parts[1]);
    if (Number.isFinite(h) && Number.isFinite(m)) return h > 0 ? `${h}h${m}m` : `${m}m`;
  } else if (parts.length === 2) {
    const m = Number(parts[0]);
    if (Number.isFinite(m)) return m > 0 ? `${m}m` : `${parts[1]}s`;
  }
  return s;
}

export function formatAggregateTokPerSec(tps) {
  const n = Number(tps);
  if (!Number.isFinite(n) || n < 0.5) return '';
  return n >= 100 ? `${Math.round(n)} tok/s` : `${n.toFixed(1)} tok/s`;
}

export function formatPromptTokPerSec(tps) {
  const n = Number(tps);
  if (!Number.isFinite(n) || n < 100) return '';
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k read/s` : `${Math.round(n)} read/s`;
}

export function formatGpuJobStatus({
  boundLeads = [],
  extWindows = [],
  teOrchPool = null,
  busySlots = 0,
  nSlots = 0,
  waitingCount = 0,
  active = false,
  healthy = false,
  launchActive = false,
  reconnecting = false,
  allocatedOnly = false,
  externalJob = null,
  rawStatus = '',
  aggregateTokPerSec = null,
  promptTokPerSec = null,
} = {}) {
  const leads = Array.isArray(boundLeads) ? boundLeads.filter(Boolean) : [];
  const exts = Array.isArray(extWindows) ? extWindows.filter(Boolean) : [];
  const busy = Math.max(0, Number(busySlots) || 0);
  const total = Math.max(0, Number(nSlots) || 0);
  const waiting = Math.max(0, Number(waitingCount) || 0);
  const busyTag = busy > 0 ? `${busy}${total ? `/${total}` : ''} active${waiting > 0 ? ` · ${waiting}q` : ''}` : '';
  const genTag = formatAggregateTokPerSec(aggregateTokPerSec);
  const readTag = formatPromptTokPerSec(promptTokPerSec);
  const tpsTag = [genTag, readTag].filter(Boolean).join(' · ');
  const withTps = (base) => (tpsTag ? `${tpsTag} · ${base}` : base);

  if (leads.length === 1) {
    const lead = leads[0];
    const name = shortenJobLabel(lead.name || lead.id);
    const st = String(lead.status || '').toLowerCase();
    const pool = teOrchPool && typeof teOrchPool === 'object' ? teOrchPool : null;
    if (pool && pool.activeCount > 0) {
      const bits = [`${pool.activeCount} leads`];
      if (busyTag) bits.push(busyTag);
      else if (pool.busyCount > 0) bits.push(`${pool.busyCount} busy`);
      return { jobStatus: withTps(`${name} · ${bits.join(' · ')}`), jobState: (busy > 0 || pool.busyCount > 0 || Boolean(tpsTag)) ? 'active' : 'ready' };
    }
    if (busy > 0) return { jobStatus: withTps(`${name} · ${busyTag}`), jobState: 'active' };
    if (st === 'working' || st === 'running') return { jobStatus: withTps(`${name} · working`), jobState: 'working' };
    if (launchActive) return { jobStatus: `${name} · starting`, jobState: 'starting' };
    return { jobStatus: withTps(`${name} · ${st || 'ready'}`), jobState: tpsTag ? 'active' : 'ready' };
  }
  if (leads.length > 1) {
    const working = leads.filter((l) => ['working', 'running'].includes(String(l.status || '').toLowerCase())).length;
    const leadPart = working > 0
      ? `${leads.length} leads (${working} working)`
      : `${leads.length} leads · ${shortenJobLabel(leads[0].name || leads[0].id)} +${leads.length - 1}`;
    if (busy > 0) return { jobStatus: withTps(`${leadPart} · ${busyTag}`), jobState: 'active' };
    return { jobStatus: withTps(leadPart), jobState: (working > 0 || Boolean(tpsTag)) ? 'working' : 'ready' };
  }
  if (externalJob && typeof externalJob === 'object') {
    const jName = String(externalJob.name || (externalJob.job_id ? `SLURM ${externalJob.job_id}` : 'External job')).trim();
    const jState = String(externalJob.state || '').toUpperCase();
    const el = shortElapsed(externalJob.elapsed);
    if (jState === 'RUNNING') return { jobStatus: `${jName} · running${el ? ` (${el})` : ''}`, jobState: 'external' };
    if (jState === 'PENDING') {
      const why = String(externalJob.node_or_reason || '').replace(/^\(|\)$/g, '').trim();
      return { jobStatus: `${jName} · pending${why ? ` (${why})` : ''}`, jobState: 'starting' };
    }
    return { jobStatus: `${jName} · ${(jState || 'in use').toLowerCase()}`, jobState: 'external' };
  }
  if (busy > 0) {
    return { jobStatus: withTps(`${busy}${total ? `/${total}` : ''} reqs active${waiting > 0 ? ` · ${waiting}q` : ''}`), jobState: 'active' };
  }
  if (exts.length > 0) {
    const label = shortenJobLabel(exts[0].label || exts[0].name || 'External window');
    return { jobStatus: withTps(exts.length === 1 ? `${label} · attached` : `${exts.length} external windows`), jobState: 'active' };
  }
  if (launchActive) return { jobStatus: 'Starting GPU…', jobState: 'starting' };
  if (reconnecting) return { jobStatus: 'Reconnecting…', jobState: 'starting' };
  if (allocatedOnly) return { jobStatus: 'Reserved', jobState: 'starting' };
  const raw = String(rawStatus || '').trim();
  if (raw && !['off', 'idle', 'running', 'ready', 'empty'].includes(raw.toLowerCase())) {
    return { jobStatus: raw, jobState: 'starting' };
  }
  if (tpsTag) return { jobStatus: tpsTag, jobState: 'active' };
  if (healthy || active) return { jobStatus: 'Idle', jobState: 'idle' };
  return { jobStatus: '', jobState: 'off' };
}
