#!/usr/bin/env node
// Regression & parity test for TEQwenQuant (qwen4-35b-teq1), Qwen4 Base (qwen4-35b-base),
// Qwen4 indexer memory math (5.0 KiB/tok F16), and Desktop slot "TEQwenQuant, desktop-q4-i8-teq1" rendering.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mi = await import(path.join(ROOT, 'server/lib/model-instances.mjs'));

// 1. Model families & valid instance slots
assert.deepEqual(
  [...mi.MODEL_FAMILY_ORDER],
  ['qwen4-35b', 'qwen4-35b-teq1', 'qwen4-35b-base', 'qwen3.8-flash-next', 'deepseek-v4.1-flash'],
);
assert.equal(mi.MODEL_FAMILIES['qwen4-35b-teq1'].short, 'TEQwenQuant');
assert.equal(mi.MODEL_FAMILIES['qwen4-35b-teq1'].supportsLora, false);
assert.equal(mi.MODEL_FAMILIES['qwen4-35b-base'].short, 'Qwen4 Base');
assert.equal(mi.MODEL_FAMILIES['qwen4-35b-base'].supportsLora, false);
assert.deepEqual([...mi.validInstanceSlotsFor('desktop', 'qwen4-35b-teq1')], [1, 2, 3, 4, 8]);
assert.deepEqual([...mi.validInstanceSlotsFor('l4', 'qwen4-35b-teq1')], [1]);
assert.deepEqual([...mi.validInstanceSlotsFor('g4', 'qwen4-35b-teq1')], [1]);

// 2. TEQwenQuant presets & short aliases
const teqPresets = mi.INSTANCE_MANAGER_PRESETS.filter((p) => p.modelFamily === 'qwen4-35b-teq1');
assert.equal(teqPresets.length, 10, `expected 10 TEQwenQuant presets, got ${teqPresets.length}`);
for (const p of teqPresets) {
  assert.equal(p.config.quant, 'TEQ1-ACTIVE');
  assert.equal(p.config.kvType, 'h_q4_0');
  assert.equal(p.config.inferenceEngine, 'tesolo-v3');
  assert.ok(['desktop', 'l4', 'g4'].includes(p.target), `unexpected TEQ1 target ${p.target}`);
}
for (const [alias, wantId] of [
  ['desktop-teq1-1m-8slot', 'desktop-teq1m-teq1-1m-8slot'],
  ['desktop-q4-i8-teq1', 'desktop-teq1m-q4-i8-teq1'],
  ['l4-tesolo-v3-8slot', 'l4-teq1m-tesolo-v3-8slot'],
  ['g4-tesolo-v3-16slot', 'g4-teq1m-tesolo-v3-16slot'],
]) {
  const resolved = mi.resolveAnyPreset(alias);
  assert.ok(resolved, `alias ${alias} failed to resolve`);
  assert.equal(resolved.id, wantId);
  assert.equal(resolved.modelFamily, 'qwen4-35b-teq1');
}

// 3. Qwen4 Base presets (pure stock GGUF, zero TEQ1)
const basePresets = mi.INSTANCE_MANAGER_PRESETS.filter((p) => p.modelFamily === 'qwen4-35b-base');
assert.equal(basePresets.length, 108, `expected 108 Qwen4 Base presets, got ${basePresets.length}`);
for (const p of basePresets) {
  assert.notEqual(p.config.quant, 'TEQ1-ACTIVE');
  assert.notEqual(p.config.inferenceEngine, 'tesolo-v3');
}

// 4. Plan C: Qwen4 QSA indexer memory math (5.0 KiB/tok F16/FP8, 2.65625 Q8_0, 1.40625 Q4_0)
assert.equal(mi.QWEN4_IDX_KIB_PER_TOK.f16, 5.0);
assert.equal(mi.QWEN4_IDX_KIB_PER_TOK.f8_e4m3, 5.0);
assert.equal(mi.QWEN4_IDX_KIB_PER_TOK.q8_0, 2.65625);
assert.equal(mi.QWEN4_IDX_KIB_PER_TOK.q4_0, 1.40625);
const estGguf = mi.estimateInstanceResources({
  target: 'l4', modelFamily: 'qwen4-35b', quant: 'UD-IQ4_XS', ctx: 131072, slots: 2, kvType: 'f8_e4m3',
});
assert.ok(Math.abs(estGguf.qsaIndexerGib - (131072 * 5.0) / (1024 * 1024)) < 0.02, `got ${estGguf.qsaIndexerGib}`);

// 5. Launch check verdicts: TEQwenQuant scored by its own model; GGUF gets "Fits as TEQwenQuant" pointer
const l4TeqCfg = mi.normalizeInstanceState(mi.resolveAnyPreset('l4-tesolo-v3-8slot').config);
const ggufRefuseCfg = mi.normalizeInstanceState({
  target: 'desktop', modelFamily: 'qwen4-35b', quant: 'UD-Q4_K_XL', ctx: 131072, slots: 4, kvType: 'f8_e4m3',
});
mi.setLaunchChecks({
  [mi.launchCheckKey(l4TeqCfg)]: {
    verdict: 'ok', est_vram_gib: 19.27, cap_gib: 22.5, headroom_gib: 3.23, min_headroom_gib: 0.5,
    note: '~19.27 of 22.50 GiB on Colab L4 High-RAM (24 GB) · 3.23 GiB free.',
  },
  [mi.launchCheckKey(ggufRefuseCfg)]: {
    verdict: 'refuse', est_vram_gib: 25.4, cap_gib: 15.33, headroom_gib: -10.07, min_headroom_gib: 0.5,
    note: 'Needs ~25.40 GiB but Desktop has 15.33 GiB.',
    teq: { verdict: 'tight', est_vram_gib: 14.95, cap_gib: 15.33 },
  },
});
const teqEst = mi.estimateInstanceResources(l4TeqCfg);
assert.equal(teqEst.maxVramGib, 19.27);
assert.equal(teqEst.vramCapGib, 22.5);
assert.equal(teqEst.riskLevel, 'safe');
assert.ok(!teqEst.headline.includes('GGUF'));

const ggufEst = mi.estimateInstanceResources(ggufRefuseCfg);
assert.equal(ggufEst.hardOom, false, 'Fits as TEQwenQuant must be a pointer, not a hard block');
assert.match(ggufEst.possibleWarnings[0], /Fits as TEQwenQuant/i);

// 6. Live Desktop slot display parity ("TEQwenQuant, desktop-q4-i8-teq1")
const normPool = mi.normalizeRunnerSlots({
  desktop: {
    active: true,
    healthy: true,
    engine: 'tesolo-v3',
    model_family: 'qwen4-35b-teq1',
    model: 'qwen4-35b-teq1',
    model_label: 'TEQwenQuant',
    quant: 'TEQ1-ACTIVE',
    preset_id: 'desktop-q4-i8-teq1',
    instance_slots: 8,
    slots: 8,
    ctx: 1048576,
    kv_type: 'h_q4_0',
  },
  slots: {},
});
assert.equal(normPool.desktop.modelFamily, 'qwen4-35b-teq1');
assert.equal(normPool.desktop.modelLabel, 'TEQwenQuant');
assert.equal(normPool.desktop.presetId, 'desktop-q4-i8-teq1');
assert.equal(mi.formatSlotModelPreset(normPool.desktop), 'TEQwenQuant, desktop-q4-i8-teq1');

// 7. No engine switch appears in UI source files
for (const rel of ['tui/teharness-tui.mjs', 'bin/instance-manager-command.mjs']) {
  const txt = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  assert.ok(!/data-im-field="inferenceEngine"|Inference Engine/i.test(txt), `unexpected engine switch in ${rel}`);
}

// 8. Live 1-to-1 parity check against TESolo preset_catalog.py when PRESET_CATALOG_PATH is provided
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
valid = {f"{t}:{f}": list(v) for (t, f), v in pc.VALID_INSTANCE_SLOTS.items() if f in ("qwen4-35b-teq1", "qwen4-35b-base")}
print(json.dumps({"teq1": snap("qwen4-35b-teq1"), "base": snap("qwen4-35b-base"), "valid": valid}))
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
  assert.deepEqual(toSnap(teqPresets), ref.teq1, 'qwen4-35b-teq1 presets drifted from preset_catalog.py');
  assert.deepEqual(toSnap(basePresets), ref.base, 'qwen4-35b-base presets drifted from preset_catalog.py');
  for (const [k, want] of Object.entries(ref.valid)) {
    assert.deepEqual([...(mi.VALID_INSTANCE_SLOTS[k] || [])], want, `VALID_INSTANCE_SLOTS drift on ${k}`);
  }
  console.log(`PARITY VERIFIED against ${path.basename(catPath)}: teq1=${ref.teq1.length}, base=${ref.base.length}, cells=${Object.keys(ref.valid).length}`);
}

console.log('PASS test_teq1_model_parity_20261219');
