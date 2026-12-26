import { healthyResources } from './fixture-resources.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import {
  DEFAULT_FLEET_LIMITS,
  PARALLELISM_CEILING,
  PARALLELISM_LEVELS,
  PARALLELISM_LABELS,
  PARALLELISM_COMPACT_LABELS,
  resolveParallelismAlias,
  normalizeParallelism,
  legacySpeedFor,
  parallelismLevels,
  normalizeFleetLimits,
  parseFleetLimitValue,
  parseFleetSelection,
  validateFleetLimitsPatch,
  fxSignalForFleet,
  offParallelGuidance,
  nativeParallelGuidance,
  fleetWorkflowGuidance,
} from '../server/lib/parallelism.mjs';
import { buildFleetHooksObject, writeLeadFleetContextFile } from '../server/lib/fleet-hooks.mjs';
import { buildCompactOutput } from '../server/lib/fleet-compact-hook.mjs';
import { builtinCatalog, effectiveSpeedTier, findModel, parseModelsJson } from '../server/lib/model-catalog.mjs';
import { buildDriverLaunchSpec } from '../server/lib/engine-drivers.mjs';
import { createLocalTeloginsStore } from '../server/lib/telogins-local.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';

const require = createRequire(import.meta.url);
const mkTempDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

test('Fleet modes define 5 f(x)-tuned modes: Off, Native, Standard, Efficient-Fast, Max-Ship with dynamic defaults and aliases', () => {
  assert.deepEqual(PARALLELISM_LEVELS, ['off', 'native', 'normal', 'extra', 'max', 'twin']);
  assert.equal(PARALLELISM_LABELS.off, 'Off');
  assert.equal(PARALLELISM_LABELS.native, 'Native');
  assert.equal(PARALLELISM_LABELS.normal, 'Standard');
  assert.equal(PARALLELISM_LABELS.extra, 'Efficient-Fast');
  assert.equal(PARALLELISM_LABELS.max, 'Max-Ship');
  assert.equal(PARALLELISM_COMPACT_LABELS.normal, 'Standard');
  assert.equal(PARALLELISM_COMPACT_LABELS.extra, 'Eff-Fast');
  assert.equal(PARALLELISM_COMPACT_LABELS.max, 'Max-Ship');
  assert.equal(PARALLELISM_CEILING, 22);

  assert.deepEqual(DEFAULT_FLEET_LIMITS, { normal: null, extra: null, max: null });
  assert.deepEqual(parallelismLevels(0), { off: 0, native: 1, normal: null, extra: null, max: null, twin: null });
  assert.deepEqual(parallelismLevels(40), { off: 0, native: 1, normal: null, extra: null, max: null, twin: null });

  // Untouched legacy 7-mode defaults migrate cleanly to pure f(x) dynamic defaults; custom caps are preserved.
  assert.deepEqual(normalizeFleetLimits({ auto: null, normal: 6, extra: 10, max: 22, unlimited: null }), {
    normal: null, extra: null, max: null,
  });
  assert.deepEqual(parallelismLevels(3, { normal: 8, extra: 14, max: 30 }), {
    off: 0, native: 1, normal: 8, extra: 14, max: 30, twin: 8,
  });

  // Aliases & legacy names map cleanly to the 5 modes
  assert.equal(resolveParallelismAlias('standard'), 'normal');
  assert.equal(resolveParallelismAlias('auto'), 'normal');
  assert.equal(resolveParallelismAlias('economy'), 'normal');
  assert.equal(resolveParallelismAlias('efficient-fast'), 'extra');
  assert.equal(resolveParallelismAlias('fast'), 'extra');
  assert.equal(resolveParallelismAlias('max-ship'), 'max');
  assert.equal(resolveParallelismAlias('unlimited'), 'max');
  assert.equal(resolveParallelismAlias('frenzy'), 'max');

  assert.equal(normalizeParallelism('normal'), 'normal');
  assert.equal(normalizeParallelism('unlimited'), 'max');
  assert.equal(normalizeParallelism('auto'), 'normal');
  assert.equal(normalizeParallelism('extra'), 'extra');
  assert.equal(normalizeParallelism('native', 'ultrafast'), 'native', 'an explicit level wins over a legacy speed');
  assert.equal(normalizeParallelism(undefined, 'normal'), 'normal');
  assert.equal(normalizeParallelism(undefined, 'fast'), 'extra');
  assert.equal(normalizeParallelism(undefined, 'ultrafast'), 'max');
  assert.equal(normalizeParallelism('bogus', 'bogus'), 'native');
  assert.equal(legacySpeedFor('max'), 'ultrafast');
  assert.equal(legacySpeedFor('unlimited'), 'ultrafast');
  assert.equal(legacySpeedFor('off'), 'normal');
  assert.equal(legacySpeedFor('native'), 'normal');

  // /fleet <N>f preserves active Fleet mode's f(x) tuning curve (or promotes off/native -> normal)
  assert.deepEqual(parseFleetSelection('12f', 'extra'), { fleetMode: 'extra', fleetCustomLimit: 12 });
  assert.deepEqual(parseFleetSelection('12f', 'max'), { fleetMode: 'max', fleetCustomLimit: 12 });
  assert.deepEqual(parseFleetSelection('12f', 'off'), { fleetMode: 'normal', fleetCustomLimit: 12 });
  assert.deepEqual(parseFleetSelection('max-ship', 'normal'), { fleetMode: 'max', fleetCustomLimit: null });
  assert.deepEqual(parseFleetSelection('standard', 'extra'), { fleetMode: 'normal', fleetCustomLimit: null });
  assert.equal(parseFleetSelection('0f', 'normal'), null);

  // All 3 Fleet modes allow null / 'f(x)' / 'auto' for dynamic sizing, or integer 1..512
  assert.equal(parseFleetLimitValue('normal', null), null);
  assert.equal(parseFleetLimitValue('normal', 'f(x)'), null);
  assert.equal(parseFleetLimitValue('extra', 'auto'), null);
  assert.equal(parseFleetLimitValue('max', 'unlimited'), null);
  assert.equal(parseFleetLimitValue('max', 48), 48);
  assert.equal(parseFleetLimitValue('normal', 0), undefined);
  assert.equal(parseFleetLimitValue('normal', 999), undefined);
  assert.equal(validateFleetLimitsPatch({ normal: 7, extra: 'f(x)', max: 28 }).ok, true);
  assert.equal(validateFleetLimitsPatch({ normal: 0 }).ok, false);
  assert.equal(validateFleetLimitsPatch({ bogus: 5 }).ok, false);
});

test('Fleet guidance & f(x) signals cover Off, Native, Standard (auto), Efficient-Fast (fast), and Max-Ship (ultrafast)', () => {
  assert.match(offParallelGuidance(), /Fleet is Off: NO subagents, NO TEHarness workers, and NO Fleet contracts/);
  assert.match(nativeParallelGuidance('claude'), /^Fleet is Native: run parallel work with your Agent tool \(Claude Code subagents/);
  assert.match(nativeParallelGuidance('codex'), /multi-agent tools \(Codex subagents\)/);
  assert.match(nativeParallelGuidance('grok'), /built-in subagents \(Grok\)/);
  assert.match(nativeParallelGuidance('antigravity'), /invoke_subagent/);
  assert.match(nativeParallelGuidance('custom'), /spawn_subagent/);
  assert.match(nativeParallelGuidance('ollama'), /spawn_subagent/);

  const normSig = fxSignalForFleet('normal', { effort: 'high' });
  assert.equal(normSig.fleetEnabled, true);
  assert.equal(normSig.hooksEnabled, true);
  assert.equal(normSig.agentManaged, true);
  assert.equal(normSig.maxAgents, null);
  assert.equal(normSig.widthMode, 'auto');
  assert.equal(normSig.effortChoice, 'high-normal');
  assert.equal(normSig.executionStyle, 'v4-direct');
  assert.equal(normSig.fxSelectionProfile, 'direct');
  assert.equal(normSig.allowOpenPoints, true);

  const extraSig = fxSignalForFleet('extra', { effort: 'high' });
  assert.equal(extraSig.agentManaged, true);
  assert.equal(extraSig.maxAgents, null);
  assert.equal(extraSig.widthMode, 'fast');
  assert.equal(extraSig.effortChoice, 'high-fast');
  assert.equal(extraSig.executionStyle, 'fx-economical');
  assert.equal(extraSig.fxSelectionProfile, 'economical');
  assert.equal(extraSig.allowOpenPoints, false);

  const maxSig = fxSignalForFleet('max', { effort: 'high', computerCount: 3 });
  assert.equal(maxSig.agentManaged, true);
  assert.equal(maxSig.maxAgents, null);
  assert.equal(maxSig.maxOutDevices, true);
  assert.equal(maxSig.widthMode, 'ultrafast');
  assert.equal(maxSig.effortChoice, 'high-ultrafast');
  assert.equal(maxSig.executionStyle, 'fx-frenzy-light');
  assert.equal(maxSig.fxSelectionProfile, 'speed-first');
  assert.equal(maxSig.allowOpenPoints, true);

  // Legacy 'auto' -> normal, 'unlimited' -> max
  assert.equal(fxSignalForFleet('auto', { effort: 'high' }).fleetLevel, 'normal');
  assert.equal(fxSignalForFleet('unlimited', { effort: 'high' }).fleetLevel, 'max');
  assert.equal(fxSignalForFleet('extra', { effort: 'high', customLimit: 12 }).maxAgents, 12);
  assert.equal(fxSignalForFleet('extra', { effort: 'high', customLimit: 12 }).widthMode, 'fast');

  const offSig = fxSignalForFleet('off');
  assert.equal(offSig.fleetEnabled, false);
  assert.equal(offSig.nativeSubagentsAllowed, false);
  assert.equal(offSig.maxAgents, 0);

  // 3-tier split: TEHarness Fleet Standard = native direct parallel workers; Efficient-Fast = strict economical f(x) Contract-First; Max-Ship = frenzy + lightened f(x).
  const stdText = fleetWorkflowGuidance({ level: 'normal', maxAgents: null, widthMode: 'auto', hooksActive: true, fleetMcpEnabled: true });
  assert.match(stdText, /Fleet is Standard.*TEHarness Fleet Standard/);
  assert.doesNotMatch(stdText, /Contract-First Mode/, 'Standard uses V4-direct parallel workers rather than contract-first ceremony');
  assert.doesNotMatch(stdText, /\bg\(x\)|\bm\(x\)|\br\(x\)|gamma\(x\)/);

  const effText = fleetWorkflowGuidance({ level: 'extra', maxAgents: null, widthMode: 'fast', hooksActive: true, fleetMcpEnabled: true });
  assert.match(effText, /Contract-First Mode \(Fleet is ON\) — Efficient-Fast Economical f\(x\)/);
  assert.match(effText, /fleet_contract_review.*openPoints=0/);
  assert.match(effText, /fleet_contract_submit/);
  assert.match(effText, /Doctor oversight/);
  assert.doesNotMatch(effText, /waiting_capacity|widthMode|teharness worker/, 'Efficient-Fast contract-first leads must not see Fleet internals or manual worker polling');
  // Closed-core functions are strictly excluded from TEHarness guidance (D148/D168).
  assert.doesNotMatch(effText, /\bg\(x\)|\bm\(x\)|\br\(x\)|gamma\(x\)/);
  assert.match(fleetWorkflowGuidance({ level: 'extra', maxAgents: null, widthMode: 'fast' }), /Fleet is Efficient-Fast/);
  assert.match(fleetWorkflowGuidance({ level: 'max', maxAgents: null, widthMode: 'ultrafast' }), /Fleet is Max-Ship.*frenzy mode/);
});

test('Fleet V6 computer-ledger enforces the 3 f(x) widthMode curves (Standard/Efficient-Fast/Max-Ship) and explicit /fleet <N>f caps', () => {
  const ledger = require('../server/vendor/fleet/runtime/src/lib/fleet-computer-ledger');
  // Standard (widthMode='auto', maxAgents: null) on a 24-slot box -> min(24, 4) = 4
  const std3 = ledger.decideAdmission({ capacity: 24, computerRunning: 3, choice: 'high-normal', requestRunning: 3, fleetLevel: 'normal', maxAgents: null });
  assert.equal(std3.admit, true);
  assert.equal(std3.requestLimit, 4);
  const std4 = ledger.decideAdmission({ capacity: 24, computerRunning: 4, choice: 'high-normal', requestRunning: 4, fleetLevel: 'normal', maxAgents: null });
  assert.equal(std4.admit, false);
  assert.equal(std4.reason, 'request-full');
  assert.equal(std4.limit, 4);

  // Efficient-Fast (widthMode='fast', maxAgents: null) on a 24-slot box -> min(24, max(8, ceil(0.65 * 24))) = 16
  const fast15 = ledger.decideAdmission({ capacity: 24, computerRunning: 15, choice: 'high-fast', requestRunning: 15, fleetLevel: 'extra', maxAgents: null });
  assert.equal(fast15.admit, true);
  assert.equal(fast15.requestLimit, 16);
  const fast16 = ledger.decideAdmission({ capacity: 24, computerRunning: 16, choice: 'high-fast', requestRunning: 16, fleetLevel: 'extra', maxAgents: null });
  assert.equal(fast16.admit, false);
  assert.equal(fast16.reason, 'request-full');
  assert.equal(fast16.limit, 16);

  // Max-Ship (widthMode='ultrafast', maxAgents: null) on a 24-slot box -> full room M = 24
  const ship23 = ledger.decideAdmission({ capacity: 24, computerRunning: 23, choice: 'high-ultrafast', requestRunning: 23, fleetLevel: 'max', maxAgents: null });
  assert.equal(ship23.admit, true);
  assert.equal(ship23.requestLimit, 24);
  const ship24 = ledger.decideAdmission({ capacity: 24, computerRunning: 24, choice: 'high-ultrafast', requestRunning: 24, fleetLevel: 'max', maxAgents: null });
  assert.equal(ship24.admit, false);
  assert.equal(ship24.reason, 'computer-full');

  // Explicit /fleet 12f or Settings cap overrides the per-request curve up to room
  const cap11 = ledger.decideAdmission({ capacity: 24, computerRunning: 11, choice: 'high-normal', requestRunning: 11, fleetLevel: 'normal', maxAgents: 12 });
  assert.equal(cap11.admit, true);
  assert.equal(cap11.requestLimit, 12);
  const cap12 = ledger.decideAdmission({ capacity: 24, computerRunning: 12, choice: 'high-normal', requestRunning: 12, fleetLevel: 'normal', maxAgents: 12 });
  assert.equal(cap12.admit, false);
  assert.equal(cap12.reason, 'request-full');
  assert.equal(cap12.limit, 12);
});

test('Deterministic Fleet hooks: PreToolUse contract-preflight denies broken local submit and SessionStart(compact) re-delivers context', () => {
  const root = mkTempDir('teh-fleet-hooks-');
  try {
    const hooks = buildFleetHooksObject({ provider: 'claude' });
    assert.ok(Array.isArray(hooks?.PreToolUse) && hooks.PreToolUse.length === 1);
    assert.ok(Array.isArray(hooks?.SessionStart) && hooks.SessionStart[0].matcher === 'compact');

    // Run real PreToolUse hook on a broken non-git scope-only contract
    const preCmd = hooks.PreToolUse[0].hooks[0].command;
    const badPayload = {
      tool_name: 'mcp__fleet__fleet_contract_submit',
      tool_input: {
        contract: {
          objective: 'Edit files in scope.',
          scope: { mode: 'folder', access: 'read-write', folder: root, prompt: 'Edit.' },
          compose: [{ use: 'scope-only', params: { paths: 'src/' } }],
          checks: [{ id: 'bad', description: 'Run tests', command: 'node --test tests/' }],
        },
      },
    };
    const badRun = spawnSync('/bin/sh', ['-c', preCmd], { input: JSON.stringify(badPayload), encoding: 'utf8' });
    assert.equal(badRun.status, 0);
    const denied = JSON.parse(badRun.stdout);
    assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(denied.hookSpecificOutput.permissionDecisionReason, /SCOPE_ONLY_NON_GIT/);

    // Valid submit passes silently
    const okPayload = {
      tool_name: 'mcp__fleet__fleet_contract_submit',
      tool_input: {
        contract: {
          objective: 'Summarize repository structure.',
          scope: { mode: 'folder', access: 'read-write', folder: root, prompt: 'Summarize.' },
          compose: [{ use: 'pack-base-safety' }],
        },
      },
    };
    const okRun = spawnSync('/bin/sh', ['-c', preCmd], { input: JSON.stringify(okPayload), encoding: 'utf8' });
    assert.equal(okRun.status, 0);
    assert.equal(okRun.stdout.trim(), '');

    // SessionStart(compact) hook re-delivers active Fleet workflow context
    const ctxFile = writeLeadFleetContextFile({ stateDir: root, leadId: 'lead-1', contextText: 'Fleet is Extra (up to 10 max concurrent agents).' });
    const compactOut = buildCompactOutput({ raw: { source: 'compact' }, contextFile: ctxFile });
    const parsedCompact = JSON.parse(compactOut);
    assert.equal(parsedCompact.hookSpecificOutput.hookEventName, 'SessionStart');
    assert.match(parsedCompact.hookSpecificOutput.additionalContext, /Fleet is Extra \(up to 10 max concurrent agents\)/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('provider speed tiers, Fleet Off subagent suppression, and hooks reach each CLI cleanly', () => {
  const cat = builtinCatalog();
  const opus = findModel(cat, 'claude', 'claude-opus-5-5');
  const sonnet = findModel(cat, 'claude', 'claude-sonnet-5-5');
  const sol62 = findModel(cat, 'codex', 'gpt-6.2-sol');
  const grok = findModel(cat, 'grok', 'grok-4.7');
  assert.equal(effectiveSpeedTier(opus, 'fast'), 'fast');
  assert.equal(effectiveSpeedTier(opus, 'ultrafast'), 'standard');
  assert.equal(effectiveSpeedTier(sonnet, 'fast'), 'standard');
  assert.equal(effectiveSpeedTier(sol62, 'ultrafast'), 'ultrafast');
  assert.equal(effectiveSpeedTier(grok, 'fast'), 'standard');
  assert.equal(effectiveSpeedTier(sol62, 'standard'), 'standard');
  assert.throws(() => parseModelsJson({ codex: [{ id: 'x', speeds: ['warp'] }] }), /not fast or ultrafast/);

  const codexFast = buildDriverLaunchSpec('codex', { speedTier: 'fast' });
  assert.equal(codexFast.serviceTier, 'priority');
  assert.equal(buildDriverLaunchSpec('codex', { speedTier: 'ultrafast' }).serviceTier, 'ultrafast');
  assert.equal(buildDriverLaunchSpec('codex', {}).serviceTier, null);

  const claudeFast = buildDriverLaunchSpec('claude', { speedTier: 'fast' });
  const i = claudeFast.args.indexOf('--settings');
  assert.ok(i >= 0, 'claude fast passes --settings');
  assert.deepEqual(JSON.parse(claudeFast.args[i + 1]), { fastMode: true });
  assert.equal(buildDriverLaunchSpec('claude', {}).args.includes('--settings'), false);

  // Hooks merge cleanly with fastMode into one --settings payload
  const hooks = buildFleetHooksObject({ provider: 'claude' });
  const claudeBoth = buildDriverLaunchSpec('claude', { speedTier: 'fast', claudeHooks: hooks });
  const j = claudeBoth.args.indexOf('--settings');
  const merged = JSON.parse(claudeBoth.args[j + 1]);
  assert.equal(merged.fastMode, true);
  assert.ok(Array.isArray(merged.hooks?.PreToolUse));

  // Fleet Off disables native subagents per CLI
  const claudeOff = buildDriverLaunchSpec('claude', { disableSubagents: true });
  assert.ok(claudeOff.args.includes('--disallowedTools') && claudeOff.args.includes('Agent'));
  const grokOff = buildDriverLaunchSpec('grok', { disableSubagents: true });
  assert.ok(grokOff.args.includes('--no-subagents'));
  const codexOff = buildDriverLaunchSpec('codex', { disableSubagents: true });
  assert.ok(codexOff.args.includes('features.multi_agent=false'));
});

function storeWith(accounts) {
  const store = createLocalTeloginsStore({ stateDir: mkTempDir('teh-par-') });
  for (const a of accounts) {
    const r = store.applyMutation({ action: 'upsert', authKind: 'local-cli', ...a });
    assert.equal(r.ok, true, JSON.stringify(r));
  }
  for (const id of ['acc-claude-local', 'acc-codex-local', 'acc-grok-local', 'acc-antigravity-local']) {
    store.applyMutation({ action: 'toggle', id, enabled: false });
  }
  store.applyMutation({ action: 'reorder', order: accounts.map((a) => a.id) });
  return store;
}

test('subscriptions are shared out by priority, fallback-only waits, a lead keeps its conversation', () => {
  const store = storeWith([
    { id: 'cx-a', provider: 'codex', label: 'Codex A' },
    { id: 'cx-b', provider: 'codex', label: 'Codex B' },
    { id: 'gm-c', provider: 'antigravity', label: 'Gemini C' },
  ]);
  const counts = {};
  for (let k = 0; k < 6; k += 1) {
    const p = store.pickBalancedCliAccount('local', { reserve: true });
    counts[p.account.id] = (counts[p.account.id] || 0) + 1;
  }
  assert.deepEqual(counts, { 'cx-a': 3, 'cx-b': 2, 'gm-c': 1 });
  assert.deepEqual(store.providerPriority().slice(0, 2), ['codex', 'antigravity']);
  assert.equal(store.usableCliAccountCount(), 3);

  const within = {};
  for (let k = 0; k < 3; k += 1) {
    const p = store.pickCliAccount('codex', null, 'local', { reserve: true });
    within[p.account.id] = (within[p.account.id] || 0) + 1;
  }
  assert.deepEqual(within, { 'cx-a': 2, 'cx-b': 1 });

  const peek1 = store.pickCliAccount('codex', null, 'local').account.id;
  const peek2 = store.pickCliAccount('codex', null, 'local').account.id;
  assert.equal(peek1, peek2);

  for (let k = 0; k < 4; k += 1) {
    assert.equal(store.pickCliAccount('codex', null, 'local', { affinityId: 'cx-b', reserve: true }).account.id, 'cx-b');
  }

  store.applyMutation({ action: 'update', id: 'gm-c', fallbackOnly: true });
  for (let k = 0; k < 6; k += 1) {
    assert.notEqual(store.pickBalancedCliAccount('local', { reserve: true }).account.id, 'gm-c');
  }
  assert.equal(store.getPublicSnapshot().accounts.find((a) => a.id === 'gm-c').fallbackOnly, true);
  store.markAccountLimited('cx-a', { untilIso: new Date(Date.now() + 3600e3).toISOString(), reason: 'test' });
  store.markAccountLimited('cx-b', { untilIso: new Date(Date.now() + 3600e3).toISOString(), reason: 'test' });
  assert.equal(store.pickBalancedCliAccount('local', { reserve: true }).account.id, 'gm-c');

  store.applyMutation({ action: 'toggle', id: 'gm-c', enabled: false });
  assert.equal(store.pickBalancedCliAccount('local', { reserve: true }).account, null);
});

test('hub: 5 Fleet modes enforce Off=0, Native=1, f(x) dynamic defaults, custom Settings caps, /fleet <N>f, and legacy migration across restart', async () => {
  const stateDir = mkTempDir('teh-par-hub-');
  const makeServer = () => createHarnessServer({
    host: '127.0.0.1', port: 0, stateDir, execMode: 'live-cli',
    readResources: healthyResources,
    detectCliOnPath: () => ({ installed: true }),
    spawnImpl(command) {
      assert.equal(command, 'claude');
      return Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(),
        stderr: new PassThrough(), exitCode: null, kill() {},
      });
    },
  });
  let harness = makeServer();
  let { url } = await harness.listen();
  const j = async (p, method = 'GET', body) => (await fetch(`${url}${p}`, {
    method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  })).json();
  try {
    const added = await j('/api/leads', 'POST', { name: 'Fleet fixture', provider: 'claude', workspace: stateDir });
    assert.equal(added.ok, true, JSON.stringify(added).slice(0, 300));
    const leadId = added.lead.id;
    const st0 = await j('/api/state');
    assert.equal(st0.fleetMode, 'native');
    assert.deepEqual(st0.fleetLimits, { normal: null, extra: null, max: null });
    assert.deepEqual(st0.parallelismLevels, { off: 0, native: 1, normal: null, extra: null, max: null, twin: null });
    assert.ok(st0.speedNotes?.codex?.fast, 'speedNotes in state');
    assert.ok(Array.isArray(st0.providerPriority), 'providerPriority in state');

    // Legacy speed maps to extra (Efficient-Fast)
    await j(`/api/leads/${leadId}`, 'PATCH', { speed: 'fast' });
    let lead = (await j('/api/state')).leads.find((l) => l.id === leadId);
    assert.equal(lead.parallelism, 'extra', 'old speed value maps to Fleet extra');
    assert.equal(lead.speed, 'fast', 'legacy speed field still readable');

    // Fleet Off: 0 subagents/workers allowed (even the first worker is refused cleanly)
    await j(`/api/leads/${leadId}`, 'PATCH', { parallelism: 'off', speedTier: 'fast' });
    lead = (await j('/api/state')).leads.find((l) => l.id === leadId);
    assert.equal(lead.parallelism, 'off');
    assert.equal(lead.speedTier, 'fast');
    const offAttempt = await fetch(`${url}/api/leads/${leadId}/dispatch-worker`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ objective: 'Blocked when off', provider: 'claude', folder: stateDir, mode: 'READ' }),
    });
    const offBody = await offAttempt.json();
    assert.equal(offAttempt.status, 429);
    assert.equal(offBody.error, 'parallelism_limit');
    assert.match(offBody.message, /Fleet set to Off \(0 subagents\/workers\)/);

    // Fleet Native: allows 1 cross-vendor/computer worker at a time, refuses 2nd with Native reason
    await j(`/api/leads/${leadId}`, 'PATCH', { parallelism: 'native' });
    const first = await j(`/api/leads/${leadId}/dispatch-worker`, 'POST', { objective: 'Check repo one', provider: 'claude', folder: stateDir, mode: 'READ' });
    assert.equal(first.ok, true, JSON.stringify(first).slice(0, 300));
    const second = await fetch(`${url}/api/leads/${leadId}/dispatch-worker`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ objective: 'Check repo two', provider: 'claude', folder: stateDir, mode: 'READ' }),
    });
    const secondBody = await second.json();
    assert.equal(second.status, 429);
    assert.equal(secondBody.error, 'parallelism_limit');
    assert.match(secondBody.message, /Fleet has 1\/1 agents in use across this hub/);

    // Settings API validates atomically and updates custom Fleet caps
    const badSettings = await fetch(`${url}/api/settings`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fleetLimits: { normal: 8, extra: 0 } }),
    });
    assert.equal(badSettings.status, 400);
    assert.equal((await j('/api/settings')).settings.fleetLimits.normal, null, 'failed validation does not mutate state');

    const okSettings = await j('/api/settings', 'POST', {
      fleetLimits: { normal: 2, extra: 12, max: 'f(x)' },
    });
    assert.equal(okSettings.ok, true);
    assert.deepEqual(okSettings.state.fleetLimits, { normal: 2, extra: 12, max: null });
    assert.deepEqual(okSettings.state.parallelismLevels, { off: 0, native: 1, normal: 2, extra: 12, max: null, twin: 2 });

    // Explicit per-lead Fleet mode on POST /api/leads is respected without altering other leads; unpinned leads inherit hub default.
    const other = await j('/api/leads', 'POST', { name: 'Second Fleet fixture', provider: 'claude', workspace: stateDir });
    assert.equal(other.lead.parallelism, 'native', 'new lead without explicit parallelism inherits hub default');
    const otherId = other.lead.id;
    await j(`/api/leads/${leadId}`, 'PATCH', { parallelism: 'normal' });
    await j('/api/settings', 'POST', { fleetMode: 'normal' });
    const normSecond = await j(`/api/leads/${otherId}/dispatch-worker`, 'POST', { objective: 'Check repo normal 2', provider: 'claude', folder: stateDir, mode: 'READ' });
    assert.equal(normSecond.ok, true, JSON.stringify(normSecond).slice(0, 300));
    const normThird = await fetch(`${url}/api/leads/${leadId}/dispatch-worker`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ objective: 'Check repo normal 3', provider: 'claude', folder: stateDir, mode: 'READ' }),
    });
    const normThirdBody = await normThird.json();
    assert.equal(normThird.status, 202);
    assert.equal(normThirdBody.worker.status, 'waiting-for-resources');
    assert.match(normThirdBody.worker.statusLine, /Fleet has 2\/2 agents in use across this hub/);

    // Fleet Max-Ship (and legacy 'unlimited' alias) runs unbounded past the custom Standard cap on THAT lead only
    await j(`/api/leads/${leadId}`, 'PATCH', { parallelism: 'unlimited' });
    const maxThird = await j(`/api/leads/${leadId}/dispatch-worker`, 'POST', { objective: 'Check repo max-ship 3', provider: 'claude', folder: stateDir, mode: 'READ' });
    assert.equal(maxThird.ok, true, JSON.stringify(maxThird).slice(0, 300));
    assert.equal((await j('/api/state')).leads.find((l) => l.id === otherId).parallelism, 'normal');

    // A lead created with explicit parallelism:'off' keeps 'off' even when hub default is changed to 'max'
    await j('/api/settings', 'POST', { fleetMode: 'max' });
    const offLead = await j('/api/leads', 'POST', { name: 'Explicit Off lead', provider: 'codex', parallelism: 'off' });
    assert.equal((offLead.lead || offLead.state?.leads?.find((l) => l.name === 'Explicit Off lead')).parallelism, 'off');
    const inheritedMaxLead = await j('/api/leads', 'POST', { name: 'Inherited Max lead', provider: 'codex' });
    assert.equal((inheritedMaxLead.lead || inheritedMaxLead.state?.leads?.find((l) => l.name === 'Inherited Max lead')).parallelism, 'max');

    // /fleet <N>f via settings preserves hub default Fleet mode ('max') and sets default custom cap; invalid counts fail cleanly.
    const badCount = await j('/api/settings', 'POST', { fleetCustomLimit: -1 });
    assert.equal(badCount.ok, false);
    const numbered = await j('/api/settings', 'POST', { fleetCustomLimit: 777 });
    assert.equal(numbered.state.fleetMode, 'max');
    assert.equal(numbered.state.fleetCustomLimit, 777);
    assert.equal(numbered.state.leads.find((row) => row.id === offLead.lead.id).parallelism, 'off', 'pinned lead is unaffected by hub default change');

    // Fleet limits and selected mode survive hub restart.
    await harness.close();
    harness = makeServer();
    ({ url } = await harness.listen());
    const afterRestart = await j('/api/settings');
    assert.deepEqual(afterRestart.settings.fleetLimits, { normal: 2, extra: 12, max: null });
    assert.equal(afterRestart.settings.fleetMode, 'max');
    assert.equal(afterRestart.settings.fleetCustomLimit, 777);

    // Switching back to Standard (or legacy 'auto' alias) clears custom cap cleanly
    const std = await j('/api/settings', 'POST', { fleetMode: 'auto' });
    assert.equal(std.state.fleetMode, 'normal');
    assert.equal(std.state.fleetCustomLimit, null);
    await j('/api/settings', 'POST', { fleetLimits: { normal: 'f(x)', extra: 'f(x)', max: 'f(x)' } });
    assert.deepEqual((await j('/api/settings')).settings.fleetLimits, { normal: null, extra: null, max: null });

    // Legacy 7-mode hub-budget-policy.json on disk migrates cleanly on restart
    await harness.close();
    fs.writeFileSync(path.join(stateDir, 'fleet.budget', 'hub-budget-policy.json'), JSON.stringify({
      mode: 'auto',
      customLimit: null,
      maxAgents: null,
      limits: { auto: null, normal: 6, extra: 10, max: 22, unlimited: null },
    }));
    harness = makeServer();
    ({ url } = await harness.listen());
    const migrated = await j('/api/settings');
    assert.equal(migrated.settings.fleetMode, 'normal');
    assert.deepEqual(migrated.settings.fleetLimits, { normal: null, extra: null, max: null });
    const migratedPolicy = JSON.parse(fs.readFileSync(path.join(stateDir, 'fleet.budget', 'hub-budget-policy.json'), 'utf8'));
    assert.equal(migratedPolicy.mode, 'normal');
    assert.deepEqual(migratedPolicy.limits, { normal: null, extra: null, max: null });
  } finally {
    await harness.close();
  }
});

test('the same Fleet budget admits across processes and retains unresolved remote reservations', async () => {
  const root = mkTempDir('teh-fleet-budget-');
  const modulePath = fileURLToPath(new URL('../server/vendor/fleet/runtime/src/lib/fleet-hub-budget.js', import.meta.url));
  const { createHubBudget } = require(modulePath);
  const budget = createHubBudget(root);
  const launcher = `
    const [modulePath, root, key] = process.argv.slice(1);
    const budget = require(modulePath).createHubBudget(root);
    process.send(budget.claim(key));
    process.on('message', () => { budget.release(key); process.disconnect(); });
  `;
  const children = [];
  try {
    budget.configure({ mode: 'normal', maxAgents: 2 });
    budget.claim('routed:connected', { durable: true });
    const decisions = await Promise.all(['native:one', 'direct:two'].map(key => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', launcher, modulePath, root, key], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
      children.push(child);
      child.once('message', resolve);
      child.once('error', reject);
    })));
    assert.equal(decisions.filter(out => out.admit).length, 1);
    assert.equal(budget.preview().used, 2);
    budget.configure({ mode: 'auto', maxAgents: null });
    assert.equal(budget.claim('native:third').admit, true);
    budget.configure({ mode: 'normal', maxAgents: 1 });
    assert.equal(budget.claim('native:fourth').admit, false);
    budget.release('native:third');
    await Promise.all(children.map(child => new Promise(resolve => {
      child.once('exit', resolve);
      child.send('release');
    })));
    const restarted = createHubBudget(root);
    assert.equal(restarted.preview().used, 1);
    assert.equal(restarted.claim('direct:after-restart').admit, false);
    restarted.release('routed:connected');
    assert.equal(restarted.claim('direct:after-restart').admit, true);
  } finally {
    for (const child of children) if (child.connected) child.disconnect();
  }
});

test('openshell-agent-host honors f(x) Standard/Efficient-Fast/Max-Ship curves even when hubBudget is active', () => {
  const root = mkTempDir('teh-openshell-fx-');
  const budgetDir = path.join(root, 'budget');
  const ledgerDir = path.join(root, 'ledger');
  fs.mkdirSync(budgetDir, { recursive: true });
  fs.mkdirSync(ledgerDir, { recursive: true });
  const { createHubBudget } = require('../server/vendor/fleet/runtime/src/lib/fleet-hub-budget.js');
  const { createOpenShellAgentHost } = require('../server/vendor/fleet/runtime/src/lib/openshell-agent-host.js');
  const requestFacts = require('../server/vendor/fleet/runtime/src/lib/fleet-request-facts.js');
  const budget = createHubBudget(budgetDir);
  const host = createOpenShellAgentHost({
    hubBudget: budget,
    mode: 'host',
    rootSessionId: 'fx-curve-test',
    workspaceRoot: root,
    env: { ...process.env, TOOLSENABLED_RUNTIME_MODE: 'host', TOOLSENABLED_HOST_WORKERS: '1', TOOLSENABLED_COMPUTER_LEDGER_DIR: ledgerDir },
    launcher: { start() { throw new Error('unused'); } },
    watchIntervalMs: 0,
    // 24-slot headroom: 24 * 384 MiB + 2 GiB reserve = 11.2 GiB -> give 11264 MiB free, 8 CPUs idle, 40 GiB disk free
    readComputerHeadroom: () => ({
      memoryAvailableBytes: (2048 + 24 * 384) * 1024 * 1024,
      cpus: 8,
      busyProcessors: 0,
      load1: 0,
      diskFreeBytes: 40 * 1024 * 1024 * 1024,
    }),
  });
  try {
    requestFacts.rememberScope('fc_std', { requestId: 'req_std', effortChoice: 'high-normal', fleetLevel: 'normal', maxAgents: null });
    requestFacts.rememberScope('fc_fast', { requestId: 'req_fast', effortChoice: 'high-fast', fleetLevel: 'extra', maxAgents: null });
    requestFacts.rememberScope('fc_ship', { requestId: 'req_ship', effortChoice: 'high-ultrafast', fleetLevel: 'max', maxAgents: null });

    budget.configure({ mode: 'normal', customLimit: null, maxAgents: null, limits: { normal: null, extra: null, max: null } });
    const std = host.previewAdmission('fc_std');
    assert.equal(std.admit, true);
    assert.equal(std.capacity, 24);
    assert.equal(std.requestLimit, 4, 'Standard tunes f(x) to min(M, 4) even with hubBudget active');

    budget.configure({ mode: 'extra', customLimit: null, maxAgents: null, limits: { normal: null, extra: null, max: null } });
    const fast = host.previewAdmission('fc_fast');
    assert.equal(fast.admit, true);
    assert.equal(fast.requestLimit, 16, 'Efficient-Fast tunes f(x) to min(M, max(8, ceil(0.65*M))) = 16');

    budget.configure({ mode: 'max', customLimit: null, maxAgents: null, limits: { normal: null, extra: null, max: null } });
    const ship = host.previewAdmission('fc_ship');
    assert.equal(ship.admit, true);
    assert.equal(ship.requestLimit, 24, 'Max-Ship tunes f(x) to full computer headroom M = 24');

    // Explicit /fleet 12f overrides per-request limit to 12 and enforces shared hub ceiling
    budget.configure({ mode: 'normal', customLimit: 12, maxAgents: 12, limits: { normal: null, extra: null, max: null } });
    const cap12 = host.previewAdmission('fc_std');
    assert.equal(cap12.admit, true);
    assert.equal(cap12.requestLimit, 12);
    budget.claim('direct:fill-12', { count: 12 });
    const blocked = host.previewAdmission('fc_std');
    assert.equal(blocked.admit, false);
    assert.deepEqual(blocked.capacity.limitedBy, ['hub-fleet']);
  } finally {
    host.close?.();
    requestFacts.resetScopes();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
