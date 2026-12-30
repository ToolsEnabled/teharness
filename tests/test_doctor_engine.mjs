import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  DOCTOR_ROLES,
  resolveDoctorModelTier,
  resolveAllDoctorModelTiers,
  isDisallowedDoctorModel,
  partitionDoctorAlerts,
  decideWakeAction,
  accountTier,
  classifyDoctorFailure,
  parseDarwinVmStatAvailableBytes,
  createDoctorEngine,
} from '../server/lib/doctor-engine.mjs';
import { buildDriverLaunchSpec } from '../server/lib/engine-drivers.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';

test('strong TELogins Doctor model tiers map all 4 providers to current-gen models and refuse legacy/worker models', () => {
  const claude = resolveDoctorModelTier('claude', { availableModels: ['claude-opus-5', 'claude-opus-5-5', 'claude-sonnet-4-6'] });
  assert.equal(claude.model, 'claude-opus-5-5');
  assert.equal(claude.effort, 'xhigh');
  assert.equal(claude.verifiedInCatalog, true);

  const codex = resolveDoctorModelTier('codex', { availableModels: ['gpt-6.1-sol', 'gpt-6.2-sol', 'gpt-6-astra'] });
  assert.equal(codex.model, 'gpt-6.2-sol');
  assert.equal(codex.effort, 'xhigh');

  const gemini = resolveDoctorModelTier('gemini', { availableModels: ['gemini-3.8-flash', 'gemini-4-neon-xhigh'] });
  assert.equal(gemini.provider, 'antigravity');
  assert.equal(gemini.model, 'gemini-4-neon-xhigh');
  assert.equal(gemini.effort, null);

  const grok = resolveDoctorModelTier('grok', { availableModels: ['grok-4.6', 'grok-4.7'] });
  assert.equal(grok.model, 'grok-4.7');
  assert.equal(grok.effort, 'xhigh');

  for (const disallowed of [
    'claude-opus-5',
    'claude-sonnet-4-6',
    'claude-mythos-preview',
    'gpt-5.3-codex',
    'gpt-6-astra',
    'gpt-6.1-sol',
    'gpt-daybreak-preview',
    'gemini-3.8-flash',
    'grok-4.6',
  ]) {
    assert.equal(isDisallowedDoctorModel(disallowed), true, `Expected disallowed: ${disallowed}`);
  }

  // Verify custom override cannot downgrade to disallowed model
  const guarded = resolveDoctorModelTier('claude', {
    customTiers: { claude: { preferredModels: ['claude-opus-5', 'claude-sonnet-4-6'], fallbackModel: 'claude-opus-5' } },
  });
  assert.equal(guarded.model, 'claude-opus-5-5');

  const all = resolveAllDoctorModelTiers();
  assert.deepEqual(Object.keys(all).sort(), ['antigravity', 'claude', 'codex', 'grok']);

  // Verify CLI driver launch specs forward strong effort flags
  const claudeSpec = buildDriverLaunchSpec('claude', { model: 'claude-opus-5-5', effort: 'xhigh' });
  assert.ok(claudeSpec.args.includes('--model') && claudeSpec.args.includes('claude-opus-5-5'));
  assert.ok(claudeSpec.args.includes('--effort') && claudeSpec.args.includes('xhigh'));

  const grokSpec = buildDriverLaunchSpec('grok', { model: 'grok-4.7', effort: 'xhigh' });
  assert.ok(grokSpec.args.includes('--model') && grokSpec.args.includes('grok-4.7'));
  assert.ok(grokSpec.args.includes('--reasoning-effort') && grokSpec.args.includes('xhigh'));
});

test('all 3 Doctor roles have clear non-overlapping mandates, authority, and hard boundaries', () => {
  assert.equal(DOCTOR_ROLES.length, 3);
  const ids = DOCTOR_ROLES.map((r) => r.id);
  assert.deepEqual(ids, ['lead-doctor', 'route-doctor', 'host-doctor']);
  for (const r of DOCTOR_ROLES) {
    assert.ok(r.title.length >= 10);
    assert.ok(r.mandate.length >= 20);
    assert.ok(Array.isArray(r.authority) && r.authority.length >= 3);
    assert.ok(Array.isArray(r.hardBoundaries) && r.hardBoundaries.length >= 3);
  }
});

test('DoctorSupervisorPolicy alert filtering, wake decisions, and non-fallback account ranking', () => {
  const { actionable, suppressed } = partitionDoctorAlerts(
    ['DISK_LOW:90%', 'IO_PSI:12%', 'SINGLE_PROVIDER_UNAVAILABLE:codex', 'STALLED_LEAD:l1', 'STORE_ERROR:enoent'],
    { storageOffloadEnabled: false, leadRouteAvailable: true },
  );
  assert.deepEqual(actionable, ['STALLED_LEAD:l1', 'STORE_ERROR:enoent']);
  assert.equal(suppressed.length, 3);

  const whenOffloadOn = partitionDoctorAlerts(['DISK_LOW:90%'], { storageOffloadEnabled: true, leadRouteAvailable: true });
  assert.deepEqual(whenOffloadOn.actionable, ['DISK_LOW:90%']);

  assert.equal(decideWakeAction({ doctorAlive: true, doctorBusy: true, manualWakeRequested: true }), 'skipBusy');
  assert.equal(decideWakeAction({ doctorAlive: true, doctorBusy: false, manualWakeRequested: true, hasNewActionableAlert: true }), 'wakeManual');
  assert.equal(decideWakeAction({ doctorAlive: true, doctorBusy: false, hasNewActionableAlert: true }), 'wakeUrgentAlert');
  assert.equal(decideWakeAction({ doctorAlive: true, doctorBusy: false }), 'stayQuiet');

  assert.equal(accountTier({ healthy: true, usageKnown: true, isPersonalFallback: false }), 1);
  assert.equal(accountTier({ healthy: true, usageKnown: false, isPersonalFallback: false }), 2);
  assert.equal(accountTier({ healthy: true, usageKnown: true, isPersonalFallback: true }), 3);
  assert.equal(accountTier({ healthy: false, usageKnown: true, isPersonalFallback: false }), 0);
  assert.equal(accountTier({ healthy: true, limitReached: true }), 0);
});

test('progress-aware stall detection protects healthy long turns and only heals truly silent hung runs', async () => {
  let fakeNow = 1_800_000_000_000;
  const state = {
    execMode: 'live-cli',
    leads: [{ id: 'lead_long', asks: [], workers: [] }, { id: 'lead_hung', asks: [], workers: [] }],
  };
  let longCancelled = false;
  let hungCancelled = false;
  const runs = new Map([
    ['lead_long', {
      startedAt: fakeNow - 600_000,       // started 10 min ago
      lastActivityAt: fakeNow - 15_000,   // streamed 15s ago -> HEALTHY!
      cancel: () => { longCancelled = true; },
    }],
    ['lead_hung', {
      startedAt: fakeNow - 600_000,       // started 10 min ago
      lastActivityAt: fakeNow - 400_000,  // silent 400s (>300s threshold) -> HUNG!
      cancel: () => { hungCancelled = true; },
    }],
  ]);

  const fakeTelogins = {
    getPublicSnapshot: () => ({
      detectedClis: { claude: { installed: true, healthy: true, version: '2.1.334' } },
      accounts: [{ provider: 'claude', enabled: true, health: 'healthy' }],
    }),
  };

  const engine = createDoctorEngine({
    getState: () => state,
    teloginsStore: fakeTelogins,
    store: { getHealth: () => ({ healthy: true }) },
    getActiveRuns: () => runs,
    nowMsFn: () => fakeNow,
  });

  const snap = await engine.runDiagnostics({ trigger: 'diagnose', forceJournal: true });
  assert.equal(longCancelled, false, 'Healthy actively-streaming long turn MUST NOT be cancelled');
  assert.equal(hungCancelled, true, 'Truly silent hung run MUST be healed');
  assert.equal(runs.has('lead_long'), true);
  assert.equal(runs.has('lead_hung'), false);
  assert.equal(snap.stats.totalRemediations, 1);
  assert.equal(snap.roles.find((r) => r.id === 'lead-doctor').status, 'healthy');
});

test('Doctor measures a relative reset from the instant it received the quota notice', (t) => {
  let instant = Date.UTC(2026, 0, 1);
  t.mock.method(Date, 'now', () => {
    const sampled = instant;
    instant += 2000;
    return sampled;
  });
  assert.equal(classifyDoctorFailure('Individual quota reached. Resets in 8m 20s').cooldownSec, 515);
});

test('limit-aware cooldown & automatic failover rotates cleanly from limited primary to next strong provider', async () => {
  const limitInfo = classifyDoctorFailure('Individual quota reached. Resets in 8m 20s');
  assert.equal(limitInfo.kind, 'usage-limit');
  assert.equal(limitInfo.cooldownSec, 515);

  const state = { execMode: 'live-cli', leads: [] };
  const fakeTelogins = {
    getPublicSnapshot: () => ({
      detectedClis: {
        claude: { installed: true, healthy: true, version: '2.1.334' },
        codex: { installed: true, healthy: true, version: '0.172.0' },
        antigravity: { installed: true, healthy: true, version: '1.5.21' },
        grok: { installed: true, healthy: true, version: '1.0.97' },
      },
      accounts: [
        { provider: 'claude', enabled: true, health: 'healthy' },
        { provider: 'codex', enabled: true, health: 'healthy' },
        { provider: 'antigravity', enabled: true, health: 'healthy' },
        { provider: 'grok', enabled: true, health: 'healthy' },
      ],
    }),
  };

  const tried = [];
  const engine = createDoctorEngine({
    getState: () => state,
    teloginsStore: fakeTelogins,
    store: { getHealth: () => ({ healthy: true }) },
    runDoctorAgent: async ({ route }) => {
      tried.push(`${route.provider}:${route.model}`);
      if (route.provider === 'claude') {
        return { ok: false, error: 'HTTP 429 usage limit reached, resets in 10m' };
      }
      return { ok: true, mode: 'live-cli', text: 'Codex strong-tier failover check passed.' };
    },
  });

  const res = await engine.wake({ reason: 'Test failover', escalate: true });
  assert.equal(res.ok, true);
  assert.equal(res.escalation.ok, true);
  assert.deepEqual(tried, ['claude:claude-opus-5-5', 'codex:gpt-6.2-sol']);
  assert.equal(res.doctor.activeRoute.provider, 'codex');
  assert.equal(res.doctor.activeRoute.model, 'gpt-6.2-sol');
  assert.ok(res.doctor.cooldowns.claude);
  assert.equal(res.doctor.cooldowns.claude.kind, 'usage-limit');

  const cleared = engine.clearCooldowns('claude');
  assert.equal(cleared.cooldowns.claude, undefined);
  assert.equal(cleared.activeRoute.provider, 'claude');
});

test('durable Doctor state persists journal, stats, and cooldowns across engine restarts', async () => {
  const sharedState = { execMode: 'preview', leads: [] };
  const fakeTelogins = {
    getPublicSnapshot: () => ({
      detectedClis: { claude: { installed: true, healthy: true, version: '2.1.334' } },
      accounts: [{ provider: 'claude', enabled: true, health: 'healthy' }],
    }),
  };

  const engine1 = createDoctorEngine({
    getState: () => sharedState,
    teloginsStore: fakeTelogins,
    store: { getHealth: () => ({ healthy: true }) },
  });
  await engine1.wake({ reason: 'Pre-restart audit' });
  engine1.recordProviderCooldown('grok', 'HTTP 429 rate limit');
  engine1.stop();

  // Simulate process restart with hydrated persisted state object
  const engine2 = createDoctorEngine({
    getState: () => sharedState,
    teloginsStore: fakeTelogins,
    store: { getHealth: () => ({ healthy: true }) },
  });
  const snap2 = engine2.getSnapshot();
  assert.equal(snap2.stats.totalWakes, 1);
  assert.equal(snap2.lastWakeReason, 'Pre-restart audit');
  assert.ok(snap2.recentJournal.some((j) => j.summary.includes('Pre-restart audit')));
  assert.ok(snap2.cooldowns.grok);
});

test('subsystem check exceptions are isolated per role and never crash the Doctor watchdog', async () => {
  const state = { execMode: 'preview', leads: [] };
  const fakeTelogins = {
    getPublicSnapshot: () => ({
      detectedClis: { claude: { installed: true, healthy: true } },
      accounts: [{ provider: 'claude', enabled: true, health: 'healthy' }],
    }),
  };
  const engine = createDoctorEngine({
    getState: () => state,
    teloginsStore: fakeTelogins,
    store: { getHealth: () => { throw new Error('simulated disk fault'); } },
  });
  const snap = await engine.runDiagnostics({ trigger: 'diagnose', forceJournal: true });
  assert.ok(snap.activeAlerts.some((a) => a.startsWith('STORE_CHECK_ERROR:')));
  assert.equal(snap.roles.find((r) => r.id === 'host-doctor').status, 'degraded');
  assert.equal(snap.roles.find((r) => r.id === 'lead-doctor').status, 'healthy');
});

test('TEHarness HTTP API exposes 3 clear Doctor roles, failover chain, wake/escalate, policy & clear-cooldowns', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-doctor-test-'));
  const server = createHarnessServer({
    port: 0,
    host: '127.0.0.1',
    stateDir: tmpDir,
    execMode: 'preview',
    quiet: true,
  });
  const bound = await server.listen();
  try {
    const base = bound.url;

    const health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.doctor.enabled, true);

    const docRes = await (await fetch(`${base}/api/doctor`)).json();
    assert.equal(docRes.ok, true);
    assert.equal(docRes.doctor.roles.length, 3);
    assert.equal(docRes.doctor.failoverChain.length, 4);
    assert.equal(docRes.doctor.modelTiers.claude.model, 'claude-opus-5-5');
    assert.equal(docRes.doctor.modelTiers.codex.model, 'gpt-6.2-sol');
    assert.equal(docRes.doctor.modelTiers.antigravity.model, 'gemini-4-neon-xhigh');
    assert.equal(docRes.doctor.modelTiers.grok.model, 'grok-4.7');

    const wakeRes = await (await fetch(`${base}/api/doctor/wake`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'Integration wake + escalate test', escalate: true }),
    })).json();
    assert.equal(wakeRes.ok, true);
    assert.ok(wakeRes.doctor.stats.totalWakes >= 1);
    // Driver discovery can finish between routing and the refreshed snapshot.
    const ready = wakeRes.escalation.readyProviders;
    assert.ok(Array.isArray(ready));
    assert.ok(ready.every(provider => wakeRes.doctor.failoverChain.some(route => route.provider === provider)));
    if (ready.length) {
      assert.equal(wakeRes.escalation.executed, true);
      assert.equal(wakeRes.escalation.route.ready, true);
      assert.equal(wakeRes.escalation.route.provider, ready[0]);
      assert.equal(wakeRes.escalation.ok, true);
      assert.equal(wakeRes.escalation.mode, 'preview-deterministic');
      assert.ok(wakeRes.doctor.stats.totalEscalations >= 1);
    } else {
      assert.equal(wakeRes.escalation.executed, false);
      assert.equal(wakeRes.escalation.mode, 'no-ready-cli');
      assert.equal(wakeRes.doctor.stats.totalEscalations, 0);
    }

    const diagRes = await (await fetch(`${base}/api/doctor/diagnose`, { method: 'POST' })).json();
    assert.equal(diagRes.ok, true);
    assert.ok(diagRes.doctor.stats.totalChecks >= 2);

    const clearRes = await (await fetch(`${base}/api/doctor/clear-cooldowns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })).json();
    assert.equal(clearRes.ok, true);

    const polRes = await (await fetch(`${base}/api/doctor/policy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preferredProvider: 'codex', autoHeal: true }),
    })).json();
    assert.equal(polRes.ok, true);
    assert.equal(polRes.doctor.preferredProvider, 'codex');
    assert.equal(polRes.doctor.failoverChain[0].provider, 'codex');
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('the doctor CLI reads shared settings without initializing, normalizing or replacing them', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-doctor-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateDir = path.join(root, 'state');
  const cli = fileURLToPath(new URL('../bin/teharness.mjs', import.meta.url));
  const options = { env: { HOME: root, PATH: root, TEHARNESS_STATE_DIR: stateDir } };
  const url = 'http://127.0.0.1:0';
  const diagnose = async () => {
    const { stdout } = await promisify(execFile)(process.execPath,
      [cli, 'doctor', '--json', '--url', url, '--llm-url', url], options);
    assert.equal(JSON.parse(stdout).ok, true);
  };
  await diagnose();
  assert.equal(fs.existsSync(stateDir), false);
  fs.mkdirSync(stateDir);
  const settings = path.join(stateDir, 'telogins-local.json');
  const saved = JSON.stringify({ futureSetting: 'preserve', teciApiEnabled: true }) + '\n';
  fs.writeFileSync(settings, saved);
  const before = fs.statSync(settings, { bigint: true });
  await diagnose();
  assert.equal(fs.readFileSync(settings, 'utf8'), saved);
  const after = fs.statSync(settings, { bigint: true });
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeNs, before.mtimeNs);
});

test('Doctor records readiness at escalation even if a CLI drops before the fresh snapshot', async () => {
  const state = { execMode: 'preview', leads: [] };
  let healthy = true;
  const engine = createDoctorEngine({
    getState: () => state,
    teloginsStore: {
      getPublicSnapshot: () => ({
        detectedClis: { codex: { installed: true, healthy } },
        accounts: [{ provider: 'codex', enabled: true, health: 'healthy' }],
      }),
    },
    store: { getHealth: () => ({ healthy: true }) },
    runDoctorAgent: async ({ route }) => {
      assert.equal(route.provider, 'codex');
      healthy = false;
      return { ok: true, mode: 'preview-deterministic', text: 'Check complete.' };
    },
  });
  const first = await engine.wake({ reason: 'Changing CLI health', escalate: true });
  assert.equal(first.escalation.executed, true);
  assert.equal(first.doctor.failoverChain.some(route => route.ready), false);
  assert.deepEqual(first.escalation.readyProviders, ['codex']);
  const next = await engine.wake({ reason: 'CLI still unavailable', escalate: true });
  assert.deepEqual(next.escalation.readyProviders, []);
  assert.equal(next.escalation.executed, false);
  assert.equal(next.escalation.mode, 'no-ready-cli');
  assert.equal(next.doctor.stats.totalEscalations, 1);
});

test('parseDarwinVmStatAvailableBytes counts reclaimable inactive/purgeable pages so healthy Macs do not false-alert', async () => {
  const sample = [
    'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
    'Pages free:                               20000.',
    'Pages active:                            200000.',
    'Pages inactive:                          350000.',
    'Pages speculative:                        10000.',
    'Pages throttled:                              0.',
    'Pages wired down:                        180000.',
    'Pages purgeable:                          40000.',
  ].join('\n');
  const totalBytes = 16 * 1024 ** 3;
  const avail = parseDarwinVmStatAvailableBytes(sample, totalBytes);
  assert.equal(avail, (20000 + 350000 + 10000 + 40000) * 16384);
  const freePct = (avail / totalBytes) * 100;
  assert.ok(freePct > 40, `expected >40% available memory on healthy Mac sample, got ${freePct.toFixed(1)}%`);

  const engine = createDoctorEngine({
    getState: () => ({ execMode: 'preview', leads: [] }),
    teloginsStore: {
      getPublicSnapshot: () => ({
        detectedClis: { codex: { installed: true, healthy: true } },
        accounts: [{ provider: 'codex', enabled: true, health: 'healthy' }],
      }),
    },
    store: { getHealth: () => ({ healthy: true }) },
    readHostMemory: () => ({ totalBytes, availableBytes: avail }),
  });
  const res = await engine.diagnose();
  assert.equal(res.ok, true);
  assert.ok(!res.doctor.activeAlerts.some((a) => a.startsWith('HIGH_MEMORY_PRESSURE:')));
});

test('diagnose waits for chained lead-failure diagnostic passes instead of returning doctor_busy', async () => {
  let checks = 0;
  const engine = createDoctorEngine({
    getState: () => ({ execMode: 'preview', leads: [] }),
    teloginsStore: {
      getPublicSnapshot: () => ({
        detectedClis: { codex: { installed: true, healthy: true } },
        accounts: [{ provider: 'codex', enabled: true, health: 'healthy' }],
      }),
    },
    store: {
      getHealth: () => {
        checks += 1;
        if (checks === 1) engine.notifyLeadFailure();
        return { healthy: true };
      },
    },
    readHostMemory: () => ({ totalBytes: 32 * 1024 ** 3, availableBytes: 24 * 1024 ** 3 }),
  });
  const first = await engine.diagnose();
  const second = await engine.diagnose();
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.ok(checks >= 3, `expected initial diagnose + chained lead-failure + second diagnose, got ${checks}`);
});
