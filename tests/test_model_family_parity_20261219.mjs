#!/usr/bin/env node
// Regression & parity test for public model families (qwen4-35b, qwen4-35b-base,
// qwen3.8-flash-next, deepseek-v4.1-flash), Qwen4 indexer memory math (5.0 KiB/tok F16),
// launch check verdicts, and Desktop slot formatting.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mi = await import(path.join(ROOT, 'server/lib/model-instances.mjs'));

// 1. Public model families & valid instance slots
for (const fam of ['qwen4-35b', 'qwen4-35b-base', 'qwen3.8-flash-next', 'deepseek-v4.1-flash']) {
  assert.ok(mi.MODEL_FAMILY_ORDER.includes(fam), `expected public family ${fam} in MODEL_FAMILY_ORDER`);
  assert.ok(mi.MODEL_FAMILIES[fam], `expected MODEL_FAMILIES[${fam}]`);
}
assert.equal(mi.MODEL_FAMILIES['qwen4-35b-base'].short, 'Qwen4 Base');
assert.equal(mi.MODEL_FAMILIES['qwen4-35b-base'].supportsLora, false);
assert.ok(mi.validInstanceSlotsFor('desktop', 'qwen4-35b').length > 0);
assert.ok(mi.validInstanceSlotsFor('l4', 'qwen4-35b').length > 0);
assert.ok(mi.validInstanceSlotsFor('g4', 'qwen4-35b').length > 0);

// 2. Qwen4 Base presets (pure stock GGUF)
const basePresets = mi.INSTANCE_MANAGER_PRESETS.filter((p) => p.modelFamily === 'qwen4-35b-base');
assert.equal(basePresets.length, 108, `expected 108 Qwen4 Base presets, got ${basePresets.length}`);
for (const p of basePresets) {
  assert.ok(['gguf', 'llamacpp', 'vllm', 'ollama'].includes(p.config.inferenceEngine), `stock engine expected, got ${p.config.inferenceEngine}`);
}

// 3. Qwen4 QSA indexer memory math (5.0 KiB/tok F16/FP8, 2.65625 Q8_0, 1.40625 Q4_0)
assert.equal(mi.QWEN4_IDX_KIB_PER_TOK.f16, 5.0);
assert.equal(mi.QWEN4_IDX_KIB_PER_TOK.f8_e4m3, 5.0);
assert.equal(mi.QWEN4_IDX_KIB_PER_TOK.q8_0, 2.65625);
assert.equal(mi.QWEN4_IDX_KIB_PER_TOK.q4_0, 1.40625);
const estGguf = mi.estimateInstanceResources({
  target: 'l4', modelFamily: 'qwen4-35b', quant: 'UD-IQ4_XS', ctx: 131072, slots: 2, kvType: 'f8_e4m3',
});
assert.ok(Math.abs(estGguf.qsaIndexerGib - (131072 * 5.0) / (1024 * 1024)) < 0.02, `got ${estGguf.qsaIndexerGib}`);

// 4. Launch check verdicts on public GGUF configs
const l4OkCfg = mi.normalizeInstanceState({
  target: 'l4', modelFamily: 'qwen4-35b', quant: 'UD-IQ4_XS', ctx: 65536, slots: 1, subagents: 0, kvType: 'q8_0',
});
const ggufRefuseCfg = mi.normalizeInstanceState({
  target: 'desktop', modelFamily: 'qwen4-35b', quant: 'UD-Q4_K_XL', ctx: 131072, slots: 4, kvType: 'f8_e4m3',
});
mi.setLaunchChecks({
  [mi.launchCheckKey(l4OkCfg)]: {
    verdict: 'ok', est_vram_gib: 14.0, cap_gib: 22.5, headroom_gib: 8.5, min_headroom_gib: 0.5,
    note: '~14.00 of 22.50 GiB on Colab L4 High-RAM (24 GB) · 8.50 GiB free.',
  },
  [mi.launchCheckKey(ggufRefuseCfg)]: {
    verdict: 'refuse', est_vram_gib: 25.4, cap_gib: 15.33, headroom_gib: -10.07, min_headroom_gib: 0.5,
    note: 'Needs ~25.40 GiB but Desktop has 15.33 GiB.',
  },
});
const okEst = mi.estimateInstanceResources(l4OkCfg);
assert.equal(okEst.maxVramGib, 14.0);
assert.equal(okEst.vramCapGib, 22.5);
assert.equal(okEst.riskLevel, 'safe');

const ggufEst = mi.estimateInstanceResources(ggufRefuseCfg);
assert.equal(ggufEst.hardBlock, false, 'Launch check refuse must surface warnings without a hard block');
assert.equal(ggufEst.maxVramGib, 25.4);

// 5. Live Desktop slot display parity
const normPool = mi.normalizeRunnerSlots({
  desktop: {
    active: true,
    healthy: true,
    engine: 'gguf',
    model_family: 'qwen4-35b',
    model: 'qwen4-35b-community',
    model_label: 'Qwen4 35B',
    quant: 'UD-Q4_K_XL',
    preset_id: 'desktop-qwen4-35b-balanced',
    instance_slots: 4,
    slots: 4,
    ctx: 131072,
    kv_type: 'q8_0',
  },
  slots: {},
});
assert.equal(normPool.desktop.modelFamily, 'qwen4-35b');
assert.equal(normPool.desktop.modelLabel, 'Qwen4 35B');
assert.equal(normPool.desktop.presetId, 'desktop-qwen4-35b-balanced');
assert.equal(mi.formatSlotModelPreset(normPool.desktop), 'Qwen4 35B, desktop-qwen4-35b-balanced');

// 6. No engine switch appears in UI source files
for (const rel of ['tui/teharness-tui.mjs', 'bin/instance-manager-command.mjs']) {
  const txt = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  assert.ok(!/data-im-field="inferenceEngine"|Inference Engine/i.test(txt), `unexpected engine switch in ${rel}`);
}

// 7. Optional 1-to-1 parity check against TESolo preset_catalog.py when PRESET_CATALOG_PATH is provided
const catPath = process.env.PRESET_CATALOG_PATH;
if (catPath && fs.existsSync(catPath)) {
  const pyOut = execFileSync('python3', ['-c', `
import json, sys, pathlib
p = pathlib.Path(sys.argv[1])
sys.path.insert(0, str(p.parent))
import preset_catalog as pc
def snap(fam):
    out = []
    for pr in pc.CATALOG_PRESETS:
        if pr["model_family"] != fam:
            continue
        out.append({
            "id": pr["id"],
            "target": pr["target"],
            "modelFamily": pr["model_family"],
            "instanceSlots": int(pr["instance_slots"]),
            "quant": pr["quant"],
            "engram": pr.get("engram") or "cpu",
            "ctx": int(pr["ctx"]),
            "slots": int(pr["slots"]),
            "kvType": pr["kv_type"],
            "isDefault": bool(pr.get("default", False)),
            "inferenceEngine": pr.get("inference_engine") or "gguf",
        })
    return out
valid = {f"{t}:{f}": list(v) for (t, f), v in pc.VALID_INSTANCE_SLOTS.items() if f == "qwen4-35b-base"}
print(json.dumps({"base": snap("qwen4-35b-base"), "valid": valid}))
`, catPath], { encoding: 'utf8' });
  const ref = JSON.parse(pyOut);
  const toSnap = (list) => list.map((p) => ({
    id: p.id,
    target: p.target,
    modelFamily: p.modelFamily,
    instanceSlots: p.instanceSlots,
    quant: p.config.quant,
    engram: p.config.engram || 'cpu',
    ctx: p.config.ctx,
    slots: p.config.slots,
    kvType: p.config.kvType,
    isDefault: Boolean(p.isDefault),
    inferenceEngine: p.config.inferenceEngine || 'gguf',
  }));
  assert.deepEqual(toSnap(basePresets), ref.base, 'qwen4-35b-base presets drifted from preset_catalog.py');
}

console.log('test_model_family_parity_20261219 PASS');
