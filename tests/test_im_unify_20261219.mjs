// End-to-end verification suite for TEHarness Unified Instance Manager (2026-12-19):
// Covers G1 (Unified IM & privacy boundary), G2 (ToolsEnabled GPU Rentals: Nebius + Vast.ai),
// G3 (Adversarial Vast.ai Secure Cloud hosting_type===1 && secure_cloud===true gate),
// G4 (~7 presets/model/card + 1,540-preset Python<->JS physics parity),
// G5 (Easy customization & zero unauthorized hard blockers), G6 (Accurate warnings & live-only pricing),
// and G8 (Zero paid spend, zero Qwen3/3.5 35B, zero profanity).
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

import {
  CANONICAL_CARDS,
  CANONICAL_MODELS,
  CANONICAL_PRESETS,
  MODEL_FAMILY_ORDER,
  NESTED_LOCAL_PRESETS_BY_CARD_MODEL,
  evaluateCanonicalConfig,
  estimateInstanceResources,
  getCanonicalPresetsForCardModel,
  resolveAnyPreset,
  resolveCanonicalCard,
} from '../server/lib/model-instances.mjs';
import {
  VAST_REGION,
  hasForbiddenVastRelaxation,
  isStrictVastSecureOffer,
  listRentalOffers,
  quoteRental,
  rentalArgs,
  rentalRequestError,
  startRental,
} from '../server/lib/managed-instances.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { readOperatorToken } from '../server/lib/operator-auth.mjs';

test('G1 & G8: public TEHarness IM files contain zero personal data and zero Qwen3/3.5 35B', () => {
  const files = [
    'server/lib/im-physics-engine.mjs',
    'server/lib/im-presets-physics.v1.json',
    'server/lib/managed-instances.mjs',
    'server/lib/instance-routes.mjs',
    'server/lib/model-instances.mjs',
    'bin/instance-manager-command.mjs',
  ];
  const forbidden = [
    /(?:\/home|\/Users)\/(?!user\b|YOU\b)[A-Za-z0-9._-]+/,
    /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/,
    /\.ts\.net\b/i,
    /qwen\s*3(?:\.5)?[-\s_:]*35b/i,
  ];
  for (const rel of files) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    for (const rx of forbidden) {
      assert.doesNotMatch(text, rx, `Forbidden pattern ${rx} found in ${rel}`);
    }
  }
});

test('G4: canonical catalog has 20 cards, 14 models, 1,540 globally unique presets with 100% Py<->JS parity', () => {
  assert.equal(CANONICAL_CARDS.length, 20);
  assert.equal(CANONICAL_MODELS.length, 14);
  assert.equal(CANONICAL_PRESETS.length, 1540);
  const seen = new Set();
  let maxVramDiff = 0;
  let maxRamDiff = 0;
  let maxSoloDiff = 0;
  let maxAggDiff = 0;
  for (const p of CANONICAL_PRESETS) {
    assert.ok(!seen.has(p.id), `duplicate preset id: ${p.id}`);
    seen.add(p.id);
    assert.ok(p.settings.output_limit > 0 && p.settings.output_limit < p.settings.ctx, `output_limit on ${p.id}`);
    const card = resolveCanonicalCard(p.card_id);
    assert.equal(p.default_idle_min, card.is_cloud ? 15 : 0, `default idle on ${p.id}`);
    const ev = evaluateCanonicalConfig(p.card_id, p.model_id, p.settings, { presetId: p.id });
    maxVramDiff = Math.max(maxVramDiff, Math.abs(ev.memory.vram_peak_gib - p.metrics.vram_peak_gib));
    maxRamDiff = Math.max(maxRamDiff, Math.abs(ev.memory.ram_gib - p.metrics.ram_gib));
    maxSoloDiff = Math.max(maxSoloDiff, Math.abs(ev.speed.solo_tps - p.metrics.solo_tps));
    maxAggDiff = Math.max(maxAggDiff, Math.abs(ev.speed.agg_tps - p.metrics.agg_tps));
    const jw = ev.warnings.map((w) => `${w.code}:${w.severity}`).join(',');
    const pw = (p.warnings || []).map((w) => `${w.code}:${w.severity}`).join(',');
    assert.equal(jw, pw, `warning parity drift on ${p.id}`);
  }
  assert.ok(maxVramDiff <= 0.05, `VRAM drift ${maxVramDiff} > 0.05`);
  assert.ok(maxRamDiff <= 0.2, `RAM drift ${maxRamDiff} > 0.2`);
  assert.ok(maxSoloDiff <= 1, `Solo tok/s drift ${maxSoloDiff} > 1`);
  assert.ok(maxAggDiff <= 1, `Agg tok/s drift ${maxAggDiff} > 1`);

  // Verify nested 7-preset structure for Local + Colab cards and rental cards
  assert.equal(NESTED_LOCAL_PRESETS_BY_CARD_MODEL.desktop['qwen4-35b'].length, 7);
  assert.equal(NESTED_LOCAL_PRESETS_BY_CARD_MODEL.desktop['qwen4-35b-base'].length, 7);
  assert.equal(getCanonicalPresetsForCardModel('rental-h100', 'qwen4:35b-a3b').length, 7);
  assert.equal(getCanonicalPresetsForCardModel('vast-rtx5090', 'qwen3.8:27b').length, 7);
  assert.ok(resolveAnyPreset('desktop-qwen4-35b-balanced'), 'canonical preset resolves via resolveAnyPreset');
});

test('G3: adversarial Vast.ai Secure Cloud gate rejects every non-Secure-Cloud / spoofed offer and relaxation flag', () => {
  const validBase = {
    name: 'RTX 5090',
    provider: 'vast',
    platform: 'vast',
    preset: '1gpu-8vcpu-32gb',
    vram: 32,
    region: 'Vast \u00b7 US',
    available: 3,
    tier: 'on_demand',
    compute_usd_hr: 0.45,
    disk_usd_hr: 0.02,
    total_usd_hr: 0.47,
    offer: 123456,
    hosting_type: 1,
    secure_cloud: true,
  };
  assert.equal(isStrictVastSecureOffer(validBase), true);
  // Broadened VAST_REGION supports 2-char, 3-char, and ?? country codes
  for (const okRegion of ['Vast \u00b7 US', 'Vast \u00b7 USA', 'Vast \u00b7 KR', 'Vast \u00b7 DEU', 'Vast \u00b7 ??']) {
    assert.equal(VAST_REGION.test(okRegion), true, `should allow ${okRegion}`);
    assert.equal(isStrictVastSecureOffer({ ...validBase, region: okRegion }), true, okRegion);
  }

  // Adversarial spoofs MUST ALL be rejected unconditionally
  const spoofs = [
    { ...validBase, hosting_type: 0 },                    // home PC
    { ...validBase, hosting_type: 2 },                    // unknown tier
    { ...validBase, hosting_type: -1 },                   // negative
    { ...validBase, hosting_type: null },                 // null
    { ...validBase, hosting_type: undefined },            // omitted
    (() => { const x = { ...validBase }; delete x.hosting_type; return x; })(), // truly omitted key
    { ...validBase, hosting_type: '1' },                  // string "1"
    { ...validBase, hosting_type: true },                 // boolean true
    { ...validBase, hosting_type: 1.5 },                  // float
    { ...validBase, secure_cloud: false },                // secure_cloud false
    (() => { const x = { ...validBase }; delete x.secure_cloud; return x; })(), // omitted secure_cloud
    { ...validBase, secure_cloud: 1 },                    // truthy non-bool
    { ...validBase, secure_cloud: 'true' },               // string "true"
    { ...validBase, datacenter: false },                  // datacenter false
    { ...validBase, verified: false },                    // unverified
    { ...validBase, tier: 'preemptible' },                // spot on Vast
    { ...validBase, platform: 'gpu-h100-sxm' },           // platform mismatch
    { ...validBase, region: 'eu-north1' },                // non-Vast region
    { ...validBase, meta: { hosting_type: 0 } },          // nested spoof
    { ...validBase, host: { allow_community: true } },    // nested relaxation
  ];
  for (const bad of spoofs) {
    assert.equal(isStrictVastSecureOffer(bad), false, `MUST reject spoof: ${JSON.stringify(bad)}`);
  }

  // Request-level relaxation spoofs
  for (const relax of [
    { community: true },
    { insecure: true },
    { communityOnly: true },
    { insecureCloud: true },
    { allowCommunity: true },
    { allow_community: 1 },
    { allowHomeHosts: true },
    { skipSecureCloud: true },
    { hostingType: 0 },
    { hosting_type: '1' },
    { secureCloud: false },
    { datacenterOnly: false },
    { settings: { hosting_type: 0 } },
    { options: { allow_insecure: true } },
  ]) {
    assert.equal(hasForbiddenVastRelaxation(relax), true, `MUST reject relaxation: ${JSON.stringify(relax)}`);
    assert.ok(rentalRequestError({
      platform: 'vast', vendor: 'vast', offer: 123456, hostPreset: '1gpu-8vcpu-32gb',
      region: 'Vast \u00b7 US', tier: 'on_demand', model: 'qwen4:35b-a3b', minutes: 15, ...relax,
    }, { quote: true }), `rentalRequestError must refuse ${JSON.stringify(relax)}`);
  }
  // Regression (#32): non-numeric depth strings must NEVER emit literal '--depth null' in rentalArgs
  const badDepthArgv = rentalArgs({
    platform: 'vast', vendor: 'vast', offer: 777001, hostPreset: '1gpu-12vcpu-64gb',
    region: 'Vast \u00b7 USA', tier: 'on_demand', model: 'qwen4:35b-a3b', minutes: 15,
    settings: { depth: 'deep', ctx: 'bad', slots: 'bad' },
  });
  assert.ok(!badDepthArgv.includes('null'), `rentalArgs must never emit literal null: ${JSON.stringify(badDepthArgv)}`);
  assert.ok(!badDepthArgv.includes('--depth'), 'invalid non-numeric depth must be omitted from argv');

  // Regression (#73): TUI default kvPool=0 / '0' / 'auto' and blank quant must be treated as unset, never rejecting quotes
  const zeroKvBody = {
    platform: 'vast', vendor: 'vast', offer: 777001, hostPreset: '1gpu-12vcpu-64gb',
    region: 'Vast \u00b7 USA', tier: 'on_demand', model: 'qwen4:35b-a3b', minutes: 15,
    settings: { ctx: 65536, slots: 2, kvPool: 0, quant: '  ', kvType: 'auto' },
  };
  assert.equal(rentalRequestError(zeroKvBody, { quote: true }), null, 'kvPool: 0 must not fail quote validation');
  assert.equal(rentalRequestError({ ...zeroKvBody, settings: { ...zeroKvBody.settings, kvPool: '0' } }, { quote: true }), null);
  const zeroKvArgv = rentalArgs(zeroKvBody);
  assert.ok(!zeroKvArgv.includes('--kv-pool'), 'kvPool: 0 must omit --kv-pool from argv');
});

test('G6: accurate physics warnings — Ollama CPU-spill vs vLLM/llama.cpp OOM, AGG_TPS_DROP, GGUF->TEQ advisory, missingFiles hardBlock', () => {
  // 1. Ollama VRAM overflow -> OLLAMA_CPU_SPILL (not OOM crash!)
  const ollSpill = estimateInstanceResources({
    cardId: 'vast-rtx4090', vramGb: 24, ramGb: 64, vendor: 'vast',
    model: 'qwen4:35b-a3b', engine: 'ollama', ctx: 262144, slots: 4, kvType: 'f16',
  });
  assert.equal(ollSpill.engineBehavior, 'cpu_spill');
  assert.equal(ollSpill.hardBlock, false);
  assert.ok(ollSpill.warnings.some((w) => w.code === 'OLLAMA_CPU_SPILL'));
  assert.ok(ollSpill.teqAdvisory, 'GGUF/Ollama on sm_89 4090 emits TEQwenQuant advisory');

  // 2. vLLM startup OOM -> VRAM_OOM_CRASH (0.88 cap), hardBlock still false (warning + override)
  const vllmOom = estimateInstanceResources({
    cardId: 'rental-h100', vramGb: 80, ramGb: 200, vendor: 'nebius',
    model: 'nvidia/GLM-5.3-Flash-NVFP4', engine: 'vllm', ctx: 65536, slots: 2,
  });
  assert.equal(vllmOom.engineBehavior, 'likely_oom');
  assert.equal(vllmOom.hardBlock, false);
  assert.ok(vllmOom.warnings.some((w) => w.code === 'NON_BLACKWELL_NVFP4'));
  assert.ok(vllmOom.warnings.some((w) => w.code === 'VRAM_OOM_CRASH'));

  // 3. Stock llama.cpp >8 active streams -> AGG_TPS_DROP warning
  const aggDrop = estimateInstanceResources({
    target: 'h100', modelFamily: 'qwen4-35b', quant: 'UD-Q4_K_XL', ctx: 262144,
    slots: 14, instanceSlots: 1, subagents: 12, kvType: 'q8_0',
  });
  assert.equal(aggDrop.speed.aggDropWarning, true);
  assert.ok(aggDrop.warnings.some((w) => w.code === 'AGG_TPS_DROP'));

  // 4. Engram override allowed on desktop (no unauthorized lockEngram!)
  const customDesktop = estimateInstanceResources({
    target: 'desktop', modelFamily: 'qwen4-35b', presetId: 'desktop-qwen4-35b-balanced',
    quant: 'UD-IQ2_XS', engram: 'gpu', ctx: 65536, slots: 2, kvType: 'q8_0',
  });
  assert.equal(customDesktop.config.engram, 'gpu', 'engram override must not be silently forced back to cpu');
  assert.equal(customDesktop.customized, true);
  assert.ok(customDesktop.changedFields.includes('engram'));
  assert.equal(customDesktop.hardBlock, false);

  // 5. Regression (#36/#39): explicit ollama & vllm overrides on kind==='family' models MUST NOT silently revert to gguf
  const famOllama = estimateInstanceResources({
    target: 'desktop', modelFamily: 'qwen4-35b', quant: 'UD-IQ2_XS',
    engine: 'ollama', ctx: 524288, slots: 2,
  });
  assert.equal(famOllama.engine, 'ollama');
  assert.equal(famOllama.engineBehavior, 'cpu_spill');
  assert.ok(famOllama.warnings.some((w) => w.code === 'OLLAMA_CPU_SPILL'));

  const famVllm = estimateInstanceResources({
    target: 'desktop', modelFamily: 'qwen4-35b', quant: 'UD-IQ2_XS',
    engine: 'vllm', ctx: 524288, slots: 2,
  });
  assert.equal(famVllm.engine, 'vllm');
  assert.equal(famVllm.engineBehavior, 'likely_oom');
  assert.ok(famVllm.warnings.some((w) => w.code === 'VRAM_OOM_CRASH'));

  // 6. Regression (#38): legacy presetId lookup merges preset config (desktop-solo -> ctx=131072, slots=1, subagents=0, isSolo=true, changedFields=[])
  const legSolo = estimateInstanceResources({ target: 'desktop', presetId: 'desktop-solo' });
  assert.equal(legSolo.config.ctx, 131072);
  assert.equal(legSolo.config.slots, 1);
  assert.equal(legSolo.isSolo, true);
  assert.deepEqual(legSolo.changedFields, []);

  // 7. Missing launch files -> ONLY hardBlock condition
  const missing = estimateInstanceResources({
    target: 'desktop', modelFamily: 'qwen4-35b', missingFiles: ['model.gguf'],
  });
  assert.equal(missing.hardBlock, true);
  assert.equal(missing.fitLevel, 'hard_block');
  assert.ok(missing.warnings.some((w) => w.code === 'MISSING_LAUNCH_FILES' && w.severity === 'hard_block'));
});

test('G2, G3, G5: full REST + CLI integration for Unified Pool, ToolsEnabled GPU Rentals (Nebius + Vast.ai), custom fine-tune forwarding & no OOM hard block', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teh-unify-'));
  const stateDir = path.join(tmp, 'state');
  const workDir = path.join(tmp, 'work');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  const callsLog = path.join(tmp, 'manager-calls.jsonl');
  const managedIdVast = 'tegpu-' + 'cd'.repeat(12);
  const managedIdNebius = 'tegpu-' + 'ef'.repeat(12);

  // Mock te-instance-manager (zero network/cloud spend)
  const mockMgr = path.join(tmp, 'te-instance-manager');
  fs.writeFileSync(mockMgr, `#!${process.execPath}
const fs = require('node:fs');
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify(a) + '\\n');
const out = (x) => { process.stdout.write(JSON.stringify(x)); process.exit(0); };
if (a[0] === 'nebius' && a.includes('--live')) {
  const now = new Date().toISOString();
  out({
    schema: 2, source: 'live', fetched_at: now, refresh_seconds: 30, display_refresh_seconds: 120,
    gpus: [
      { name: 'H100', provider: 'nebius', platform: 'gpu-h100-sxm', preset: '1gpu-16vcpu-200gb', vram: 80, ram_gb: 200, region: 'eu-north1', available: 4, tier: 'on_demand', compute_usd_hr: 2.80, disk_usd_hr: 0.15, total_usd_hr: 2.95 },
      { name: 'RTX 5090', provider: 'vast', platform: 'vast', preset: '1gpu-12vcpu-64gb', vram: 32, ram_gb: 64, region: 'Vast \\u00b7 USA', available: 5, tier: 'on_demand', compute_usd_hr: 0.50, disk_usd_hr: 0.02, total_usd_hr: 0.52, offer: 777001, hosting_type: 1, secure_cloud: true },
      { name: 'HOME-PC-BAD', provider: 'vast', platform: 'vast', preset: '1gpu-8vcpu-32gb', vram: 24, ram_gb: 32, region: 'Vast \\u00b7 US', available: 2, tier: 'on_demand', compute_usd_hr: 0.20, disk_usd_hr: 0.01, total_usd_hr: 0.21, offer: 999001, hosting_type: 0, secure_cloud: false },
      { name: 'OMITTED-HT-BAD', provider: 'vast', platform: 'vast', preset: '1gpu-8vcpu-32gb', vram: 24, ram_gb: 32, region: 'Vast \\u00b7 US', available: 2, tier: 'on_demand', compute_usd_hr: 0.22, disk_usd_hr: 0.01, total_usd_hr: 0.23, offer: 999002 },
    ],
  });
}
if (a[0] === 'nebius' && a.includes('--quote')) {
  const isVast = a.includes('vast');
  out({
    schema: 2, ok: true, source: 'live', checked_at: new Date().toISOString(),
    gpu: isVast ? 'RTX 5090' : 'H100', platform: isVast ? 'vast' : 'gpu-h100-sxm',
    provider: isVast ? 'vast' : 'nebius', vendor: isVast ? 'vast' : 'nebius',
    ...(isVast ? { hosting_type: 1, secure_cloud: true, transfer_usd: 0.08 } : {}),
    region: isVast ? 'Vast \\u00b7 USA' : 'eu-north1', tier: 'on_demand',
    model: a[a.indexOf('--model') + 1], minutes: Number(a[a.indexOf('--minutes') + 1]),
    vram_gb: isVast ? 32 : 80, ram_gb: isVast ? 64 : 200,
    rate_usd_hr: isVast ? 0.52 : 2.95, estimate_usd: isVast ? 0.13 : 0.74,
    fit: 'ok', confirm_word: 'RENT', warnings: [], missing_files: [],
  });
}
if (a[0] === 'managed' && a[1] === 'models') {
  out({ ok: true, models: [
    { tag: 'qwen4:35b-a3b', label: 'Qwen 4 35B-A3B', fits: true },
    { tag: 'qwen3.8:27b', label: 'Qwen 3.8 27B', fits: true },
  ] });
}
if (a[0] === 'managed' && a[1] === 'list') {
  out({ ok: true, instances: [
    { id: ${JSON.stringify(managedIdVast)}, status: 'running', provider: 'vast', secure_cloud: true, hosting_type: 1, region: 'Vast \\u00b7 USA', gpu_id: 'RTX 5090', model: 'qwen4:35b-a3b', preset_id: 'vast-rtx5090-qwen4-35b-a3b-balanced', context: 65536, slots: 4, instance_slots: 2, output_limit: 16384, idle_timeout: 15, endpoint_url: 'http://127.0.0.1:43219/v1', expires: 9e9, rate: 0.52, remaining_seconds: 900, solo_windows: 1, stoppable: true },
    { id: ${JSON.stringify(managedIdNebius)}, status: 'running', provider: 'nebius', region: 'eu-north1', gpu_id: 'H100', model: 'qwen4:35b-a3b', context: 131072, slots: 4, instance_slots: 2, output_limit: 16384, idle_timeout: 15, endpoint_url: 'http://127.0.0.1:43220/v1', expires: 9e9, rate: 2.95, remaining_seconds: 1800, solo_windows: 0, stoppable: true },
  ] });
}
if (a[0] === 'managed' && a[1] === 'stop') out({ ok: true, id: a[2], stopping: true });
process.stderr.write('unexpected ' + JSON.stringify(a)); process.exit(2);
`, { mode: 0o755 });

  // Mock local/Colab instance runner so launch with aggressive memory settings verifies no HARD_OOM_BLOCKED!
  const mockRunner = path.join(tmp, 'mock-runner.mjs');
  fs.writeFileSync(mockRunner, `#!${process.execPath}
const a = process.argv.slice(2);
if (a[0] === 'status') {
  console.log(JSON.stringify({ ok: true, desktop: { active: true, healthy: true, port: 19100 }, slots: {} }));
  process.exit(0);
}
if (a[0] === 'preflight') {
  console.log(JSON.stringify({ ok: true, results: {} }));
  process.exit(0);
}
if (a[0] === 'launch') {
  console.log(JSON.stringify({ ok: true, slot: null, target: 'desktop', endpointUrl: 'http://127.0.0.1:19100/v1', receivedForce: a.includes('--force'), receivedOutputLimit: a.includes('--output-limit') ? a[a.indexOf('--output-limit') + 1] : null }));
  process.exit(0);
}
console.log(JSON.stringify({ ok: true }));
`, { mode: 0o755 });
  fs.writeFileSync(path.join(stateDir, 'instance-runner.json'), JSON.stringify({
    command: process.execPath,
    argsPrefix: [mockRunner],
    desktopBaseUrl: 'http://127.0.0.1:19100/v1',
  }));

  const prevMgr = process.env.TEHARNESS_MANAGED_RUNNER;
  process.env.TEHARNESS_MANAGED_RUNNER = mockMgr;
  const srv = createHarnessServer({ stateDir, port: 0, host: '127.0.0.1', execMode: 'preview', probeVersionsOnStart: false, attachConnectors: false, quiet: true });
  const { url: base } = await srv.listen();
  const tok = readOperatorToken(stateDir);
  const headers = { Authorization: `Bearer ${tok}`, 'content-type': 'application/json', Connection: 'close' };

  try {
    // 1. Unified /api/instances/pool returns Your GPUs + ToolsEnabled GPU Rentals (Nebius + Vast) + nested ~7 presets + digest
    const pool = await (await fetch(`${base}/api/instances/pool`, { headers })).json();
    assert.equal(pool.ok, true);
    assert.ok(pool.digest && pool.digest.length === 16);
    assert.equal(pool.yourGpus.colab.configured, true);
    assert.equal(pool.rentals.roofLabel, 'ToolsEnabled GPU Rentals');
    assert.deepEqual(pool.rentals.vendors, ['nebius', 'vast']);
    assert.equal(pool.rentals.active.length, 2);
    const vastActive = pool.rentals.active.find((x) => x.id === managedIdVast);
    assert.equal(vastActive.vendor, 'vast');
    assert.equal(vastActive.secureCloud, true);
    assert.equal(vastActive.region, 'Vast \u00b7 USA');
    assert.equal(vastActive.outputLimit, 16384);
    assert.equal(pool.catalog.presetsByCardModel.desktop['qwen4-35b'].length, 7);
    assert.ok(pool.catalog.models.some((m) => m.id === 'deepseek-v4.1-flash'), 'pool.catalog.models exposes deepseek-v4.1-flash');
    assert.equal(pool.catalog.models.length, 5);

    // 2. /api/instances/presets on-demand for ANY rental card
    const h100Presets = await (await fetch(`${base}/api/instances/presets?cardId=rental-h100&model=qwen4:35b-a3b`, { headers })).json();
    assert.equal(h100Presets.ok, true);
    assert.equal(h100Presets.count, 7);

    // 3. /api/instances/rentals/offers filters out BOTH home-PC & omitted hosting_type Vast spoofs, supports vendor filter & 3-char Vast region!
    const allOffers = await (await fetch(`${base}/api/instances/rentals/offers?refresh=1`, { headers })).json();
    assert.equal(allOffers.ok, true);
    assert.equal(allOffers.roofLabel, 'ToolsEnabled GPU Rentals');
    assert.equal(allOffers.offers.length, 2, 'only Nebius H100 + Secure Cloud Vast RTX 5090 survive');
    const vastOffer = allOffers.offers.find((o) => o.vendor === 'vast');
    assert.equal(vastOffer.label, 'RTX 5090');
    assert.equal(vastOffer.secureCloud, true);
    assert.equal(vastOffer.hostingType, 1);
    assert.equal(vastOffer.cardId, 'vast-rtx5090');
    assert.equal(vastOffer.region, 'Vast \u00b7 USA');
    assert.equal(allOffers.vendorStatus.vast.droppedNonSecure, 2);

    const vastOnly = await (await fetch(`${base}/api/instances/rentals/offers?vendor=vast`, { headers })).json();
    assert.equal(vastOnly.offers.length, 1);
    assert.equal(vastOnly.offers[0].vendor, 'vast');

    // 4. Adversarial HTTP query param relaxation MUST return 400 SECURE_CLOUD_REQUIRED
    const badQ = await fetch(`${base}/api/instances/rentals/offers?allowCommunity=1`, { headers });
    assert.equal(badQ.status, 400);
    assert.equal((await badQ.json()).code, 'SECURE_CLOUD_REQUIRED');

    // 5. /api/instances/rentals/models enriches with ~7 canonical presets
    const vastModels = await (await fetch(`${base}/api/instances/rentals/models?vram=32&ram=64&vendor=vast&cardId=vast-rtx5090`, { headers })).json();
    assert.equal(vastModels.ok, true);
    assert.equal(vastModels.models[0].presets.length, 7);

    // 6. /api/instances/rentals/quote forwards FULL preset + custom fine-tune flags for Vast & Nebius
    const quoteRes = await (await fetch(`${base}/api/instances/rentals/quote`, {
      method: 'POST', headers,
      body: JSON.stringify({
        vendor: 'vast', platform: 'vast', offer: 777001, hostPreset: '1gpu-12vcpu-64gb',
        region: 'Vast \u00b7 USA', tier: 'on_demand', model: 'qwen4:35b-a3b', minutes: 15,
        presetId: 'vast-rtx5090-qwen4-35b-a3b-balanced',
        settings: { ctx: 98304, slots: 4, instanceSlots: 2, kvType: 'q8_0', outputLimit: 16384, idleTimeout: 15, subagents: 2, depth: '2' },
      }),
    })).json();
    assert.equal(quoteRes.ok, true);
    assert.equal(quoteRes.quote.vendor, 'vast');
    assert.equal(quoteRes.quote.secureCloud, true);
    assert.equal(quoteRes.quote.transferUsd, 0.08);
    assert.ok(quoteRes.quote.estimate?.memory?.maxVramGib > 0);
    const quoteCall = fs.readFileSync(callsLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((a) => a.includes('--quote'));
    assert.ok(quoteCall.includes('--preset-id') && quoteCall.includes('vast-rtx5090-qwen4-35b-a3b-balanced'));
    assert.ok(quoteCall.includes('--context') && quoteCall.includes('98304'));
    assert.ok(quoteCall.includes('--slots') && quoteCall.includes('4'));
    assert.ok(quoteCall.includes('--instance-slots') && quoteCall.includes('2'));
    assert.ok(quoteCall.includes('--kv-type') && quoteCall.includes('q8_0'));
    assert.ok(quoteCall.includes('--output-limit') && quoteCall.includes('16384'));
    assert.ok(quoteCall.includes('--idle-timeout') && quoteCall.includes('15'));

    // 7. Adversarial quote relaxation MUST return 400 SECURE_CLOUD_REQUIRED
    const badQuote = await fetch(`${base}/api/instances/rentals/quote`, {
      method: 'POST', headers,
      body: JSON.stringify({
        vendor: 'vast', platform: 'vast', offer: 777001, hostPreset: '1gpu-12vcpu-64gb',
        region: 'Vast \u00b7 USA', tier: 'on_demand', model: 'qwen4:35b-a3b', minutes: 15, hostingType: 0,
      }),
    });
    assert.equal(badQuote.status, 400);

    // 8. POST /api/instances/launch NEVER returns HARD_OOM_BLOCKED — warns & launches with --force + --output-limit
    const launchRes = await (await fetch(`${base}/api/instances/launch`, {
      method: 'POST', headers,
      body: JSON.stringify({
        target: 'desktop', modelFamily: 'qwen4-35b', quant: 'UD-Q4_K_XL', engram: 'gpu',
        ctx: 131072, slots: 4, kvType: 'f16', outputLimit: 16384, leadAction: 'warm',
      }),
    })).json();
    assert.equal(launchRes.ok, true, 'must allow user override without HARD_OOM_BLOCKED');
    assert.equal(launchRes.backend.receivedForce, true);
    assert.equal(launchRes.backend.receivedOutputLimit, '16384');

    // 9. CLI `teharness im rentals offers --vendor vast --json` and `im status --json`
    const { stdout: cliVast } = await execFileAsync(process.execPath, [
      path.join(ROOT, 'bin/teharness.mjs'), 'im', 'rentals', 'offers', '--vendor', 'vast', '--url', base, '--token', tok, '--json',
    ]);
    const cliVastObj = JSON.parse(cliVast);
    assert.equal(cliVastObj.ok, true);
    assert.equal(cliVastObj.offers.length, 1);
    assert.equal(cliVastObj.offers[0].vendor, 'vast');

    const { stdout: cliStat } = await execFileAsync(process.execPath, [
      path.join(ROOT, 'bin/teharness.mjs'), 'im', 'status', '--url', base, '--token', tok, '--json',
    ]);
    assert.ok(cliStat.length < 512 * 1024, `im status --json stayed compact (${cliStat.length} bytes)`);
    assert.equal(JSON.parse(cliStat).rentals.active.length, 2);

    // 10. Regression (#40): CLI status/presets/quote human output uses canonical catalog & wraps cleanly without clipping dollars
    const { stdout: cliStatTxt } = await execFileAsync(process.execPath, [
      path.join(ROOT, 'bin/teharness.mjs'), 'im', 'status', '--url', base, '--token', tok,
    ]);
    assert.match(cliStatTxt, /1,540 canonical presets/);
    assert.match(cliStatTxt, new RegExp(`${MODEL_FAMILY_ORDER.length} model families`));
    assert.doesNotMatch(cliStatTxt, /286 Pareto presets/);

    const { stdout: cliPresTxt } = await execFileAsync(process.execPath, [
      path.join(ROOT, 'bin/teharness.mjs'), 'im', 'presets', 'desktop', '--model-family', 'qwen4-35b', '--url', base, '--token', tok,
    ]);
    assert.match(cliPresTxt, /desktop-qwen4-35b-balanced/);
    assert.doesNotMatch(cliPresTxt, /unchecked \(hub offline\)/);

    const { stdout: cliQuoteTxt } = await execFileAsync(process.execPath, [
      path.join(ROOT, 'bin/teharness.mjs'), 'im', 'rentals', 'quote',
      '--vendor', 'vast', '--gpu', 'vast', '--offer', '777001', '--host-preset', '1gpu-12vcpu-64gb',
      '--region', 'Vast \u00b7 USA', '--on-demand', '--model', 'qwen4:35b-a3b', '--minutes', '15',
      '--url', base, '--token', tok,
    ]);
    assert.match(cliQuoteTxt, /\$0\.08/, 'est. download dollar amount must not be clipped at box border');

    const { stdout: cliOffersTxt } = await execFileAsync(process.execPath, [
      path.join(ROOT, 'bin/teharness.mjs'), 'im', 'rentals', 'offers', '--url', base, '--token', tok,
    ]);
    assert.match(cliOffersTxt, /ToolsEnabled GPU Rentals · All Vendors/);
    assert.match(cliOffersTxt, /Vendors: Nebius \(1\)\s+\|\s+Vast\.ai · Secure Cloud \(1\)/);
    assert.doesNotMatch(cliOffersTxt, /Nebius · Vast|Nebius Spot/i, 'must keep Nebius and Vast.ai separate and never smush Vendor/Tier');
  } finally {
    if (prevMgr === undefined) delete process.env.TEHARNESS_MANAGED_RUNNER;
    else process.env.TEHARNESS_MANAGED_RUNNER = prevMgr;
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
