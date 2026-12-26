import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { createFleetHubBridge } from '../server/lib/fleet-hub-bridge.mjs';
import { readOperatorToken } from '../server/lib/operator-auth.mjs';
import {
  DEFAULT_MODEL_FAMILY,
  FLASH_NEXT_MODEL_FAMILY,
  MODEL_FAMILIES,
  QWEN4_35B_QUANTS,
  FLASH_NEXT_QUANTS,
  FLASH_NEXT_PLE_QUANTS,
  EXTENDED_CTX_OPTIONS,
  LEGACY_PRESET_ALIASES,
  INSTANCE_MANAGER_PRESETS,
  QUICK_PRESETS,
  getInstanceManagerPresets,
  defaultInstancePresetFor,
  resolveAnyPreset,
  estimateInstanceResources,
  longContextWorkspaceGib,
  countOffloadedMoeLayers,
  makeFlashNextOt,
} from '../server/lib/model-instances.mjs';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function writeMockRunnerScript(dir) {
  const logFile = path.join(dir, 'runner-calls.jsonl');
  const scriptPath = path.join(dir, 'mock-im-runner.mjs');
  fs.writeFileSync(scriptPath, `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
const cmd = args[0];
const argVal = (flag, def = null) => { const i = args.indexOf(flag); return i >= 0 && args[i + 1] ? args[i + 1] : def; };

const stateFile = ${JSON.stringify(path.join(dir, 'mock-runner-state.json'))};
const readState = () => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return { slots: {} }; } };
const writeState = (s) => fs.writeFileSync(stateFile, JSON.stringify(s));

if (cmd === 'status') {
  const st = readState();
  console.log(JSON.stringify({
    ok: true,
    desktop: { healthy: true, port: 19100, quant: 'UD-IQ2_XS', preset_id: 'desktop-solo-fp8kv', instance_slots: 1 },
    slots: {
      '1': st.slots['1'] || { slot: 1, port: 19110, active: false },
      '2': st.slots['2'] || { slot: 2, port: 18111, active: false },
    },
    colab_pricing: {
      ok: true,
      source: 'colab_ccu', active_profile: 'te', fetched_epoch: Date.now() / 1000,
      active_burn_cu_hr: 12.35,
      usd_pricing: { usd_per_cu: 0.0999, source: 'colab_signup_live' },
      accounts: { te: { account: 'acct-a', targets: { g4: { source: 'live_ccu_info', observed_account: 'te', rate_cu_hr: 12.35, live_now: true } }, balance_cu: 500.0, rate_cu_hr: 12.35, assignments_count: 1, eligible_gpus: ['T4', 'L4', 'A100', 'G4', 'H100'] } },
      targets: {
        g4: { rate_cu_hr: 12.35, usd_per_hr: 1.234, source: 'live_ccu_info', live_now: true, eligible: true },
        h100: { rate_cu_hr: 29.4, usd_per_hr: 2.937, source: 'estimate', live_now: false, eligible: true },
      },
    },
    supported_model_families: ['qwen4-35b', 'qwen3.8-flash-next'],
  }));
} else if (cmd === 'pricing') {
  console.log(JSON.stringify({
    ok: true,
    source: 'colab_ccu', active_profile: 'te', fetched_epoch: Date.now() / 1000,
    fetched_at: new Date().toISOString(),
    active_burn_cu_hr: 12.35,
    usd_pricing: { usd_per_cu: 0.0999, source: 'colab_signup_live' },
    accounts: { te: { account: 'acct-a', targets: { g4: { source: 'live_ccu_info', observed_account: 'te', rate_cu_hr: 12.35, live_now: true } }, balance_cu: 500.0, rate_cu_hr: 12.35, assignments_count: 1, eligible_gpus: ['T4', 'L4', 'A100', 'G4', 'H100'] } },
    targets: {
      t4: { rate_cu_hr: 2.17, usd_per_hr: 0.217, source: 'estimate', eligible: true },
      l4: { rate_cu_hr: 2.73, usd_per_hr: 0.273, source: 'estimate', eligible: true },
      'a100-40': { rate_cu_hr: 9.59, usd_per_hr: 0.958, source: 'estimate', eligible: true },
      a100: { rate_cu_hr: 13.1, usd_per_hr: 1.309, source: 'live_ccu_info', live_now: false, eligible: true },
      g4: { rate_cu_hr: 12.35, usd_per_hr: 1.234, source: 'live_ccu_info', live_now: true, eligible: true },
      h100: { rate_cu_hr: 29.4, usd_per_hr: 2.937, source: 'estimate', eligible: true },
    },
  }));
} else if (cmd === 'launch' || cmd === 'hot-swap') {
  const st = readState();
  const target = argVal('--target', 'g4');
  const rawSlot = argVal('--slot', '1');
  const slotNum = target === 'desktop' ? null : (rawSlot === '2' ? 2 : 1);
  const mf = argVal('--model-family', 'qwen4-35b');
  const instSlots = Number(argVal('--instance-slots', '1')) || 1;
  const presetId = argVal('--preset-id', '');
  const quant = argVal('--quant', 'UD-Q4_K_XL');
  const ctx = Number(argVal('--ctx', '262144')) || 262144;
  if (slotNum) {
    st.slots[String(slotNum)] = {
      slot: slotNum,
      port: 19109 + slotNum,
      active: true,
      healthy: true,
      target,
      model_family: mf,
      instance_slots: instSlots,
      preset_id: presetId,
      quant,
      ctx,
      endpoint_url: 'http://127.0.0.1:' + (19109 + slotNum) + '/v1',
    };
    writeState(st);
  }
  console.log(JSON.stringify({
    ok: true,
    target,
    slot: slotNum,
    modelFamily: mf,
    modelId: mf === 'qwen3.8-flash-next' ? 'qwen3.8-flash-next' : 'qwen4-35b-community',
    endpointUrl: slotNum ? ('http://127.0.0.1:' + (19109 + slotNum) + '/v1') : 'http://127.0.0.1:19100/v1',
    colab_slots: st.slots,
  }));
} else if (cmd === 'race') {
  const st = readState();
  const targets = (argVal('--targets', 'g4,a100,h100') || 'g4').split(',');
  const winner = targets[0] || 'g4';
  const slotNum = argVal('--slot', 'auto') === '2' ? 2 : 1;
  st.slots[String(slotNum)] = { slot: slotNum, port: 19109 + slotNum, active: true, allocated_only: true, target: winner };
  writeState(st);
  console.log(JSON.stringify({
    ok: true,
    winner_target: winner,
    target: winner,
    slot: slotNum,
    allocated_only: true,
    endpointUrl: 'http://127.0.0.1:' + (19109 + slotNum) + '/v1',
    slots: st.slots,
  }));
} else if (cmd === 'attach') {
  const slotNum = Number(argVal('--slot', '1')) || 1;
  console.log(JSON.stringify({ ok: true, attached: true, slot: slotNum, endpointUrl: 'http://127.0.0.1:' + (19109 + slotNum) + '/v1' }));
} else if (cmd === 'detach') {
  const slotNum = Number(argVal('--slot', '1')) || 1;
  console.log(JSON.stringify({ ok: true, detached: true, slot: slotNum }));
} else if (cmd === 'stop') {
  const st = readState();
  const s = argVal('--slot', 'all');
  if (s === 'all' || s === '1') delete st.slots['1'];
  if (s === 'all' || s === '2') delete st.slots['2'];
  writeState(st);
  console.log(JSON.stringify({ ok: true, slot: s, slots: st.slots }));
} else if (cmd === 'cancel') {
  console.log(JSON.stringify({ ok: true, cancelled: true, slot: argVal('--slot', 'all') }));
} else {
  console.log(JSON.stringify({ ok: true }));
}
`, { mode: 0o755 });
  return { scriptPath, logFile };
}

test('276-preset catalog, 4 public model families (Qwen4 + Qwen4 Base + Flash-Next 125B PLE/-ot + DeepSeek), legacy aliases & YaRN 10M physics', () => {
  assert.equal(INSTANCE_MANAGER_PRESETS.length, 276, 'expected exact 276 hand-crafted public Pareto presets');
  assert.equal(QUICK_PRESETS.length, 39, 'backward-compatible 39 quick presets must remain intact');
  assert.equal(Object.keys(MODEL_FAMILIES).length, 4);
  assert.ok(QWEN4_35B_QUANTS.some((q) => q.id === 'BF16'), 'Qwen4-35B includes BF16');
  assert.equal(QWEN4_35B_QUANTS.length, 11);
  assert.equal(FLASH_NEXT_QUANTS.length, 9);
  assert.equal(FLASH_NEXT_PLE_QUANTS.length, 3);
  assert.equal(EXTENDED_CTX_OPTIONS.length, 19);
  assert.equal(Object.keys(LEGACY_PRESET_ALIASES).length, 24);

  // Legacy preset resolution stays backward-compatible while v2 IDs & aliases resolve cleanly
  assert.equal(resolveAnyPreset('desktop-solo')?.id, 'desktop-solo');
  assert.equal(resolveAnyPreset('desktop-solo-fp8kv')?.id, 'desktop-solo-fp8kv');
  assert.equal(resolveAnyPreset('g4-fn-i2-max')?.modelFamily, FLASH_NEXT_MODEL_FAMILY);
  assert.equal(resolveAnyPreset('g4-fn-i2-max')?.instanceSlots, 2);

  // Flash-Next -ot helper & MoE layer offload physics
  const ot = makeFlashNextOt(36, 47);
  assert.equal(countOffloadedMoeLayers(ot), 12);
  const g4Fn = defaultInstancePresetFor('g4', FLASH_NEXT_MODEL_FAMILY, 2);
  assert.ok(g4Fn, 'G4 Flash-Next 2-lead default preset exists');
  const estFn = estimateInstanceResources(g4Fn.config);
  assert.equal(estFn.modelFamily, FLASH_NEXT_MODEL_FAMILY);
  assert.equal(estFn.instanceSlots, 2);
  assert.ok(['ok', 'possible_crash'].includes(estFn.riskTier), 'expected ok or warn for 512K YaRN g4-fn-i2-max, got ' + estFn.riskTier);

  // YaRN 10M workspace scales cleanly and triggers hard OOM on small VRAM
  assert.ok(longContextWorkspaceGib('g4', 10_485_760, 1) > 10, '10M YaRN workspace exceeds 10 GiB');
  const oomYarn = estimateInstanceResources({
    target: 't4',
    modelFamily: DEFAULT_MODEL_FAMILY,
    quant: 'UD-IQ2_XS',
    engram: 'cpu',
    ctx: 10_485_760,
    kvType: 'q4_0',
    slots: 1,
    subagents: 0,
  });
  assert.equal(oomYarn.hardOom, true, '10M YaRN on 15G T4 must hard-block OOM');
});

test('First-class REST API: /catalog (276 presets), /pricing, /launch (spawn/bind/warm), /attach, /detach, /hot-swap shrink guard, /race, /stop, and single-agent custom parity', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teh-im-v2-'));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teh-im-work-'));
  const { scriptPath } = writeMockRunnerScript(stateDir);
  fs.writeFileSync(path.join(stateDir, 'instance-runner.json'), JSON.stringify({
    command: process.execPath,
    argsPrefix: [scriptPath],
    accountLabel: 'test-cloud',
    desktopBaseUrl: 'http://127.0.0.1:19100/v1',
    colabBaseUrl: 'http://127.0.0.1:19110/v1',
    colabBaseUrl2: 'http://127.0.0.1:18111/v1',
  }));
  const srv = createHarnessServer({ stateDir, port: 0, host: '127.0.0.1', execMode: 'preview', probeVersionsOnStart: false, attachConnectors: false, quiet: true });
  const { url: base } = await srv.listen();
  const opToken = readOperatorToken(stateDir);
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` };
  try {
    // 1. Catalog exposes 276 public presets + 4 model families + pricing while keeping 39 legacy presets
    const cat = await (await fetch(`${base}/api/instances/catalog`, { headers })).json();
    assert.equal(cat.ok, true);
    assert.equal(cat.presets.length, 39);
    assert.equal(cat.catalogPresets.length, 276);
    assert.equal(Object.keys(cat.modelFamilies).length, 4);
    assert.ok(cat.pricing && cat.pricing.targets.g4.cuPerHour === 12.35);

    // 2. Live Pricing endpoint
    const pr = await (await fetch(`${base}/api/instances/pricing?refresh=1`, { headers })).json();
    assert.equal(pr.ok, true);
    assert.equal(pr.pricing.targets.g4.cuPerHour, 12.35);
    assert.equal(pr.pricing.activeBalanceCu, 500);

    // 3. Launch with leadAction='spawn' creates a first-class TEHarness single-agent custom lead with Flash-Next & 'off' effort support!
    const launchRes = await (await fetch(`${base}/api/instances/launch`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        presetId: 'g4-fn-i2-max',
        slot: 1,
        leadAction: 'spawn',
        leadName: 'Flash Lead 1',
      }),
    })).json();
    assert.equal(launchRes.ok, true);
    assert.equal(launchRes.leadAction, 'spawn');
    assert.equal(launchRes.lead.provider, 'custom');
    assert.equal(launchRes.lead.name, 'Flash Lead 1');
    assert.equal(launchRes.lead.modelInstance.modelFamily, FLASH_NEXT_MODEL_FAMILY);
    assert.equal(launchRes.lead.modelInstance.instanceSlots, 2);
    assert.equal(launchRes.lead.modelInstance.slot, 1);

    // Verify 'off' effort works cleanly on custom lead via PATCH
    const patchOff = await (await fetch(`${base}/api/leads/${launchRes.lead.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ effort: 'off' }),
    })).json();
    assert.equal(patchOff.ok, true);
    assert.equal(patchOff.lead.effort, 'off');

    // 4. 1-Click Attach/Join spawns a second single-agent lead on Slot 1 (2/2 leads, 0 restart!)
    const join2 = await (await fetch(`${base}/api/instances/attach`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ slot: 1, leadAction: 'spawn', leadName: 'Flash Lead 2' }),
    })).json();
    assert.equal(join2.ok, true);
    assert.equal(join2.attached, true);
    assert.equal(join2.slot, 1);
    assert.equal(join2.lead.name, 'Flash Lead 2');
    assert.equal(join2.lead.provider, 'custom');

    // 3rd attach to 2-lead slot should be blocked with INSTANCE_SLOTS_FULL (409)
    const join3Res = await fetch(`${base}/api/instances/attach`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ slot: 1, leadAction: 'spawn', leadName: 'Flash Lead 3' }),
    });
    assert.equal(join3Res.status, 409);
    const join3Json = await join3Res.json();
    assert.equal(join3Json.code, 'INSTANCE_SLOTS_FULL');

    // 5. Hot-Swap shrink protection: shrinking 2-lead Slot 1 down to 1-lead preset MUST return 409 SHRINK_BLOCKED unless force=true!
    const hsBlock = await fetch(`${base}/api/instances/hot-swap`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ slot: 1, presetId: 'g4-fn-solo-max' }),
    });
    assert.equal(hsBlock.status, 409);
    const hsBlockJson = await hsBlock.json();
    assert.equal(hsBlockJson.code, 'SHRINK_BLOCKED');

    // Force Hot-Swap succeeds and syncs both bound leads on Slot 1!
    const hsForce = await (await fetch(`${base}/api/instances/hot-swap`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ slot: 1, presetId: 'g4-fn-solo-max', force: true }),
    })).json();
    assert.equal(hsForce.ok, true);
    assert.equal(hsForce.syncedLeads, 2);

    // 6. Detach resets only that lead to Desktop while keeping Slot 1 intact
    const det = await (await fetch(`${base}/api/instances/detach`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ leadId: join2.lead.id }),
    })).json();
    assert.equal(det.ok, true);
    assert.equal(det.detached, true);

    // 7. Parallel GPU Race (allocateOnly + full auto-boot spawn)
    const raceAlloc = await (await fetch(`${base}/api/instances/race`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ targets: ['g4', 'a100', 'h100'], slot: 2, allocateOnly: true }),
    })).json();
    assert.equal(raceAlloc.ok, true);
    assert.equal(raceAlloc.winnerTarget, 'g4');
    assert.equal(raceAlloc.slot, 2);
    assert.equal(raceAlloc.allocatedOnly, true);

    const raceFull = await (await fetch(`${base}/api/instances/race`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ targets: ['g4', 'h100'], slot: 2, leadAction: 'spawn', leadName: 'Race Winner Lead' }),
    })).json();
    assert.equal(raceFull.ok, true);
    assert.equal(raceFull.allocatedOnly, false);
    assert.equal(raceFull.lead.name, 'Race Winner Lead');
    assert.equal(raceFull.lead.provider, 'custom');
    assert.equal(raceFull.lead.modelInstance.slot, 2);

    // 8. Stop Slot 2 leaves Slot 1 untouched
    const stop2 = await (await fetch(`${base}/api/instances/stop`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ slot: 2 }),
    })).json();
    assert.equal(stop2.ok, true);

    // 9. CLI `teharness im status --json` and `pricing --json` work against live hub!
    const { stdout: cliStatus } = await execFileAsync(process.execPath, [
      path.join(ROOT, 'bin/teharness.mjs'), 'im', 'status', '--url', base, '--token', opToken, '--json',
    ]);
    const cliStatusObj = JSON.parse(cliStatus);
    assert.equal(cliStatusObj.ok, true);
    assert.equal(cliStatusObj.catalogPresets.length, 276);

    const { stdout: cliPricing } = await execFileAsync(process.execPath, [
      path.join(ROOT, 'bin/teharness.mjs'), 'im', 'pricing', '--url', base, '--token', opToken, '--json',
    ]);
    const cliPricingObj = JSON.parse(cliPricing);
    assert.equal(cliPricingObj.ok, true);
    assert.equal(cliPricingObj.pricing.targets.g4.cuPerHour, 12.35);

    const { stdout: cliStatusText } = await execFileAsync(process.execPath, [
      path.join(ROOT, 'bin/teharness.mjs'), 'im', 'status', '--url', base, '--token', opToken,
    ]);
    assert.match(cliStatusText, /1,540 canonical presets.*4 model families/);
    assert.doesNotMatch(cliStatusText, /undefined/i);
    assert.doesNotMatch(cliStatusText, /hermes|☤/i);

    // 11. TUI --view instances --snapshot-ansi renders cleanly with zero overflow and zero Hermes branding
    const { stdout: tuiFrame } = await execFileAsync(process.execPath, [
      path.join(ROOT, 'tui/teharness-tui.mjs'), '--url', base, '--snapshot-ansi', '128x38', '--view', 'instances',
    ], { env: { ...process.env, TEHARNESS_OPERATOR_TOKEN: opToken } });
    const plain = tuiFrame.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
    assert.match(plain, /GPU INSTANCE MANAGER/);
    assert.match(plain, /YOUR GPUS|GPU Rentals|276 Presets/);
    assert.match(plain, /Instances/);
    assert.doesNotMatch(plain, /hermes|caduceus|☤/i, 'TUI Instances view must contain zero Hermes logos or branding');
    const lines = plain.split('\n').filter(Boolean);
    assert.equal(lines.length, 38);
    assert.ok(Math.max(...lines.map((l) => l.length)) <= 128);
  } finally {
    await srv.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('Custom single-agent MCP catalog mounts workstations + computer + knowledge + tevault for full TEHarness parity', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teh-im-mcp-'));
  try {
    const bridge = createFleetHubBridge({ stateDir: dir, quiet: true });
    const res = bridge.ensureLeadMcpCatalog({
      leadId: 'lead-custom-1',
      provider: 'custom',
      cwd: dir,
      workstationsMcp: {
        command: process.execPath,
        args: ['/tmp/mock-workstations-mcp.mjs'],
        env: { TEHARNESS_HUB_URL: 'http://127.0.0.1:45280', TEHARNESS_LEAD_ID: 'lead-custom-1' },
      },
      computerCardCapability: {
        hubUrl: 'http://127.0.0.1:45280',
        leadId: 'lead-custom-1',
        runToken: 'tok_test_12345',
      },
    });
    assert.ok(res && res.catalogPath, 'ensureLeadMcpCatalog returned catalogPath');
    const catalog = JSON.parse(fs.readFileSync(res.catalogPath, 'utf8'));
    assert.ok(catalog.mcpServers.workstations, 'workstations MCP mounted for single-agent custom lead');
    assert.ok(catalog.mcpServers.computer, 'computer MCP mounted for single-agent custom lead');
    assert.ok(catalog.mcpServers.toolsengine, 'toolsengine MCP mounted');
    assert.ok(catalog.mcpServers.tevault, 'tevault MCP mounted');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
