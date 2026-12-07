import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import {
  detectAgyLimit,
  detectAgyStderrLimit,
  parseAgyStderrError,
} from '../server/lib/subscription-limits.mjs';
import {
  agyModelCapacityFailure,
  nextSubscriptionModel,
  transientProviderFailure,
} from '../server/lib/subscription-continuation.mjs';
import { builtinCatalog } from '../server/lib/model-catalog.mjs';
import { provisionAgyHooks, provisionAgyMcp } from '../server/lib/operator-mcp.mjs';
import { buildDriverLaunchSpec, createCliDriver } from '../server/lib/engine-drivers.mjs';
import { createHarnessServer, resolveProviderModel } from '../server/teharness-server.mjs';
import { createLocalTeloginsStore } from '../server/lib/telogins-local.mjs';
import { healthyResources } from './fixture-resources.mjs';

test('Antigravity quota & capacity classification covers model quota, prepaid balance, standalone 5h/weekly, and stderr AGY_ERROR', () => {
  const nowMs = Date.parse('2026-12-06T18:00:00Z');

  const modelQuota = detectAgyLimit({
    event: 'result',
    result: {
      status: 'ERROR',
      error: 'You have exhausted your quota on this model. Resets in 2h.',
      error_code: 429,
    },
  }, { nowMs });
  assert.ok(modelQuota, 'detects exhausted your quota on this model');
  assert.equal(modelQuota.vendor, 'antigravity');
  assert.equal(modelQuota.modelScoped, true);
  assert.ok(modelQuota.resetsAt);

  const prepaid = detectAgyLimit({
    event: 'result',
    result: {
      status: 'ERROR',
      error: "Your organization's prepaid balance is insufficient. Contact your administrator to add funds.",
    },
  }, { nowMs });
  assert.ok(prepaid, 'detects empty organization prepaid balance');
  assert.equal(prepaid.rateLimitType, 'individual_quota');

  const standalone5h = detectAgyLimit({
    event: 'result',
    result: {
      status: 'SUCCESS',
      response: '5-hour usage limit reached. Resets in 3h.',
    },
  }, { nowMs });
  assert.ok(standalone5h, 'detects standalone 5-hour usage limit with SUCCESS status');

  const stderr429 = detectAgyStderrLimit(
    'Starting session...\nAGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"short_error":"Individual quota reached. Resets in 45m."}\n',
    { nowMs },
  );
  assert.ok(stderr429, 'detects AGY_ERROR 429 on stderr');
  assert.equal(stderr429.vendor, 'antigravity');
  assert.match(stderr429.reason, /Individual quota reached/);

  const capacityLine = 'AGY_ERROR: {"status":"MODEL_CAPACITY_EXHAUSTED","error_code":503,"short_error":"Overloaded prefill queue"}';
  assert.equal(detectAgyStderrLimit(capacityLine, { nowMs }), null, 'capacity overload is not account quota exhaustion');
  const parsedErr = parseAgyStderrError(capacityLine);
  assert.equal(parsedErr?.status, 'MODEL_CAPACITY_EXHAUSTED');
  const capEvent = { status: 'failed', text: 'MODEL_CAPACITY_EXHAUSTED: Overloaded prefill queue' };
  assert.equal(agyModelCapacityFailure(capEvent)?.kind, 'model-capacity');
  assert.ok(transientProviderFailure('antigravity', capEvent));
});

test('Antigravity model catalog exposes all 3 orchestrators (Neon, Carbon, Argon) without collapsing Carbon to Neon', () => {
  const cat = builtinCatalog();
  const ids = cat.antigravity.map((m) => m.id);
  assert.ok(ids.includes('gemini-pro-orchestrator-neon'));
  assert.ok(ids.includes('gemini-pro-orchestrator'));
  assert.ok(ids.includes('gemini-pro-orchestrator-argon'));

  const resolvedCarbon = resolveProviderModel('antigravity', 'gemini-pro-orchestrator');
  assert.equal(resolvedCarbon.id, 'gemini-pro-orchestrator');
  const resolvedNeon = resolveProviderModel('antigravity', 'gemini-pro-orchestrator-neon');
  assert.equal(resolvedNeon.id, 'gemini-pro-orchestrator-neon');
  const resolvedArgon = resolveProviderModel('antigravity', 'gemini-pro-orchestrator-argon');
  assert.equal(resolvedArgon.id, 'gemini-pro-orchestrator-argon');
});

test('Antigravity launch spec preserves real ~/.local/bin in PATH under isolated HOME and enforces disableSubagents via --settings', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-agy-path-'));
  const fakeRealHome = path.join(tmp, 'real-home');
  const fakeLocalBin = path.join(fakeRealHome, '.local', 'bin');
  const isolatedHome = path.join(tmp, 'isolated-gemini-home');
  fs.mkdirSync(fakeLocalBin, { recursive: true });
  fs.mkdirSync(isolatedHome, { recursive: true });

  const prevReal = process.env.TEHARNESS_REAL_HOME;
  process.env.TEHARNESS_REAL_HOME = fakeRealHome;
  try {
    const specNormal = buildDriverLaunchSpec('antigravity', {
      mode: 'ACT',
      actPermission: 'full',
      accountHome: isolatedHome,
      env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: fakeRealHome },
      disableSubagents: false,
    });
    assert.equal(specNormal.env.HOME, isolatedHome);
    assert.equal(specNormal.env.TEHARNESS_REAL_HOME, fakeRealHome);
    assert.ok(specNormal.env.PATH.split(path.delimiter).includes(fakeLocalBin));
    assert.equal(specNormal.args.includes('--settings'), false);

    const specNoSub = buildDriverLaunchSpec('antigravity', {
      mode: 'ACT',
      actPermission: 'full',
      accountHome: isolatedHome,
      env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: fakeRealHome },
      disableSubagents: true,
    });
    const sIdx = specNoSub.args.indexOf('--settings');
    assert.ok(sIdx >= 0);
    const parsed = JSON.parse(specNoSub.args[sIdx + 1]);
    assert.ok(parsed.permissions.deny.includes('invoke_subagent'));
    assert.ok(parsed.permissions.deny.includes('run_workflow'));
  } finally {
    if (prevReal === undefined) delete process.env.TEHARNESS_REAL_HOME;
    else process.env.TEHARNESS_REAL_HOME = prevReal;
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test('provisionAgyMcp and provisionAgyHooks succeed cleanly across concurrent updates and telogins catalog remainingPct populates quotaRemainingPct', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-agy-cas-'));
  try {
    const env = { HOME: tmp };
    provisionAgyMcp({ stdio: [{ name: 'knowledge', command: process.execPath, args: ['-e', '0'], env: {} }] }, env);
    provisionAgyMcp({ stdio: [{ name: 'tevault', command: process.execPath, args: ['-e', '0'], env: {} }] }, env);
    const mcpDoc = JSON.parse(fs.readFileSync(path.join(tmp, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
    assert.ok(mcpDoc.mcpServers.knowledge);
    assert.ok(mcpDoc.mcpServers.tevault);

    provisionAgyHooks({ PreToolUse: [{ matcher: 'run_command', hooks: [{ command: '/bin/true' }] }] }, env);
    const hooksDoc = JSON.parse(fs.readFileSync(path.join(tmp, '.gemini', 'config', 'hooks.json'), 'utf8'));
    assert.ok(hooksDoc['teharness-fleet']);

    const storeDir = path.join(tmp, 'state');
    fs.mkdirSync(storeDir, { recursive: true });
    const store = createLocalTeloginsStore({ stateDir: storeDir });
    const up = store.applyMutation({
      action: 'upsert',
      id: 'tl-antigravity-test',
      provider: 'antigravity',
      authKind: 'local-cli',
      label: 'Antigravity Test',
      catalog: { status: 'ready', remainingPct: 96.4 },
    });
    assert.equal(up.ok, true);
    const snap = store.getPublicSnapshot({});
    const row = snap.accounts.find((a) => a.id === 'tl-antigravity-test');
    assert.equal(Math.round(row.quotaRemainingPct), 96);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test('Antigravity driver settles within ~2s and reports subscription_limit_reached when CLI exits with AGY_ERROR on stderr while grandchild holds pipes open', async () => {
  const fakeChild = new EventEmitter();
  fakeChild.pid = 999991;
  fakeChild.exitCode = null;
  fakeChild.signalCode = null;
  fakeChild.killed = false;
  fakeChild.stdin = new PassThrough();
  fakeChild.stdout = new PassThrough();
  fakeChild.stderr = new PassThrough();
  fakeChild.kill = () => { fakeChild.killed = true; };

  let stdinEnded = false;
  fakeChild.stdin.on('finish', () => { stdinEnded = true; });

  const events = [];
  const driver = createCliDriver('antigravity', {
    cwd: os.tmpdir(),
    mode: 'ACT',
    actPermission: 'full',
    model: 'gemini-4-neon-xhigh',
    spawnImpl: () => fakeChild,
  });
  driver.onEvent((ev) => events.push(ev));

  await driver.startThread({ cwd: os.tmpdir(), model: 'gemini-4-neon-xhigh' });
  await driver.sendTurn('Check status');
  assert.equal(Boolean(fakeChild.stdin.writableEnded || stdinEnded), true, 'local Antigravity driver closes stdin after sending single-turn user message');

  // Simulate agy writing AGY_ERROR 429 on stderr and exiting while a grandchild keeps stdout/stderr open (no 'close' event emitted!).
  fakeChild.stderr.write('AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"short_error":"Individual quota reached. Resets in 1h."}\n');
  fakeChild.exitCode = 1;
  fakeChild.emit('exit', 1, null);

  const startedWait = Date.now();
  while (!events.some((e) => e.type === 'turn_completed') && Date.now() - startedWait < 4000) {
    await new Promise((r) => setTimeout(r, 50));
  }
  const doneEv = events.find((e) => e.type === 'turn_completed');
  assert.ok(doneEv, 'turn_completed fired via exit pipe-drain grace without waiting 6 hours for close');
  assert.equal(doneEv.limitReached, true);
  assert.equal(doneEv.stopReason, 'subscription_limit_reached');
  assert.match(doneEv.text, /Individual quota reached/);

  const closeRes = await driver.close({ waitForExit: true });
  assert.equal(closeRes.ok, true);
});

test('Hub Twin check never offloads to TECI chat, workstation_run kind=exec runs directly in 0 LLM tokens, and stale signInWorkflow/paused-goal state is reconciled', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-hub-fixes-'));
  const workDir = path.join(tmpDir, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(path.join(workDir, 'probe.txt'), 'HELLO_EXEC_FAST\n');

  let teciPlaceCalls = 0;
  let execJsonCaptured = null;
  const agyPrompts = [];

  const spawnImpl = (cmd, args, spawnOpts = {}) => {
    const capturedExecEnv = spawnOpts?.env || null;
    // Allow real /bin/sh for kind=exec while mocking agy CLI turns!
    if (cmd === '/bin/sh' || cmd.endsWith('/sh')) {
      const { spawn } = awaitImportChildProcess;
      return spawn(cmd, args, { cwd: workDir, stdio: ['ignore', 'pipe', 'pipe'] });
    }
    const proc = new EventEmitter();
    proc.pid = Math.floor(200000 + Math.random() * 50000);
    proc.exitCode = null;
    proc.killed = false;
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.kill = () => {
      proc.killed = true;
      proc.exitCode = 0;
      setImmediate(() => {
        proc.emit('exit', 0, null);
        proc.emit('close', 0, null);
      });
    };
    let inBuf = '';
    proc.stdin.on('data', (c) => {
      inBuf += c.toString('utf8');
      for (const line of inBuf.split('\n')) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          const txt = parsed?.message?.content?.[0]?.text || '';
          agyPrompts.push({ cmd, args, text: txt });
          inBuf = '';
          setImmediate(async () => {
            proc.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-twin-1', init: { model: 'gemini-4-neon-xhigh' } }) + '\n');
            const isReadOnlyMode = args.includes('plan');
            if (!isReadOnlyMode && capturedExecEnv?.TEHARNESS_HUB_URL && capturedExecEnv?.TEHARNESS_RUN_TOKEN && capturedExecEnv?.TEHARNESS_LEAD_ID) {
              const wStart = await (await fetch(`${capturedExecEnv.TEHARNESS_HUB_URL}/api/leads/${capturedExecEnv.TEHARNESS_LEAD_ID}/worker-command`, {
                method: 'POST',
                headers: {
                  'x-teharness-run-token': capturedExecEnv.TEHARNESS_RUN_TOKEN,
                  'content-type': 'application/json',
                },
                body: JSON.stringify({ task: 'Inspect probe.txt', computerId: 'local' }),
              })).json();
              const wid = wStart.worker?.id;
              for (let k = 0; k < 40 && wid; k += 1) {
                const stRes = await fetch(`${capturedExecEnv.TEHARNESS_HUB_URL}/api/leads/${capturedExecEnv.TEHARNESS_LEAD_ID}/worker-command/${wid}/result?consumed=1`, {
                  headers: { 'x-teharness-run-token': capturedExecEnv.TEHARNESS_RUN_TOKEN },
                });
                if (stRes.status === 200) {
                  execJsonCaptured = await stRes.json();
                  break;
                }
                await new Promise((r) => setTimeout(r, 40));
              }
            }
            const replyText = isReadOnlyMode
              ? 'TWIN: AGREE\nScope verified cleanly.'
              : 'Implemented requested fix.';
            proc.stdout.write(JSON.stringify({
              event: 'result',
              result: {
                status: 'SUCCESS',
                response: replyText,
                usage: { input_tokens: 1500, output_tokens: 120, cache_read_tokens: 45000 },
              },
            }) + '\n');
            proc.exitCode = 0;
            proc.emit('exit', 0, null);
            proc.emit('close', 0, null);
          });
        } catch {}
      }
    });
    return proc;
  };
  const awaitImportChildProcess = await import('node:child_process');

  // Seed state with a lead that has a stale unreferenced signInWorkflow AND a stale error-paused goal alongside active scheduler
  const seededState = {
    execMode: 'live-cli',
    actPermission: 'full',
    turnTimeoutSec: 300,
    leads: [
      {
        id: 'lead-stale1',
        name: 'StaleCheckLead',
        provider: 'antigravity',
        model: 'gemini-4-neon',
        effort: 'high',
        mode: 'ACT',
        workspace: workDir,
        computerId: 'local',
        status: 'ready',
        signInWorkflow: { phase: 'waiting', site: 'mail.google.com', url: 'https://mail.google.com/', messageId: null },
        goal: {
          id: 'goal-old',
          objective: 'Old goal',
          status: 'paused',
          lastCheckNote: 'Paused after turn error. Run /goal resume to retry.',
        },
        scheduler: {
          id: 'sched-active',
          objective: 'Active schedule',
          status: 'active',
          turnsCompleted: 3,
          nextWakeAt: new Date(Date.now() + 3600_000).toISOString(),
        },
        messages: [
          { id: 'm_u1', role: 'user', text: 'Done yet?', at: new Date().toISOString() },
          { id: 'm_a1', role: 'assistant', text: 'All done cleanly.', streaming: false, at: new Date().toISOString() },
        ],
        workers: [],
        queue: [],
      },
    ],
  };
  fs.writeFileSync(path.join(tmpDir, 'harness-state.json'), JSON.stringify(seededState, null, 2), { mode: 0o600 });

  const harness = createHarnessServer({
    stateDir: tmpDir,
    port: 0,
    host: '127.0.0.1',
    execMode: 'live-cli',
    readResources: healthyResources,
    detectCliOnPath: () => ({ installed: true }),
    spawnImpl,
  });
  const { url: baseUrl } = await harness.listen();
  const opToken = fs.readFileSync(path.join(tmpDir, 'operator-token'), 'utf8').trim();
  const headers = { authorization: `Bearer ${opToken}`, 'content-type': 'application/json' };

  t.after(async () => {
    await harness.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  });

  // 1. Verify stale unreferenced signInWorkflow and superseded paused goal were cleaned on load!
  const initStateRes = await fetch(`${baseUrl}/api/state`, { headers });
  const initState = await initStateRes.json();
  const staleLead = initState.leads.find((l) => l.id === 'lead-stale1');
  assert.equal(staleLead.status, 'ready', 'unreferenced signInWorkflow did not resurrect waiting-for-sign-in');
  assert.equal(staleLead.goal ?? null, null, 'superseded error-paused goal cleared alongside active scheduler');

  // 2. Enable Twin mode + TECI API offload, and prove Twin check runs on Antigravity (0 TECI hijack) + kind=exec runs directly!
  harness.apiClient.placeWorker = async () => {
    teciPlaceCalls += 1;
    return {
      ok: true,
      offload: true,
      fallback: false,
      escalateFrontier: false,
      output: 'Tool site-lead on T68894: 30 of the TECI is up; TECI can be down.',
      usage: { total_tokens: 42 },
    };
  };
  await fetch(`${baseUrl}/api/telogins`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action: 'set_teci_api', enabled: true, apiKey: 'teci_test_key_1234567890' }),
  });

  const createRes = await (await fetch(`${baseUrl}/api/leads`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'TwinParent', provider: 'antigravity', model: 'gemini-4-neon', mode: 'ACT', workspace: workDir }),
  })).json();
  const parentId = createRes.lead.id;

  const twinToggle = await (await fetch(`${baseUrl}/api/settings`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ fleetMode: 'twin' }),
  })).json();
  assert.equal(twinToggle.ok, true);

  await fetch(`${baseUrl}/api/leads/${parentId}/message`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ text: 'Fix the prefill bug in scope', mode: 'ACT' }),
  });

  const deadline = Date.now() + 10000;
  let finalParent = null;
  while (Date.now() < deadline) {
    const st = await (await fetch(`${baseUrl}/api/state`, { headers })).json();
    const p = st.leads.find((l) => l.id === parentId);
    if (p?.twinCycle?.status === 'done') {
      finalParent = p;
      break;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.ok(finalParent, 'Twin cycle completed');
  assert.equal(finalParent.twinCycle.outcome, 'agree', 'Real Antigravity Twin check ran and agreed');
  assert.equal(teciPlaceCalls, 0, 'Twin check was NEVER hijacked by hosted TECI chat offload');
  assert.ok(finalParent.cliTokensIn >= 1500, `cliTokensIn recorded uncached tokens (${finalParent.cliTokensIn}) instead of clamping to 0`);
  assert.equal(execJsonCaptured?.ok, true, 'synchronously consumed worker result returned cleanly');
  const dumpedWorkerMsgs = finalParent.messages.filter((m) => m.kind === 'worker-result');
  assert.equal(dumpedWorkerMsgs.length, 0, '?consumed=1 suppressed duplicate inline <worker-result> chat dump');
});

test('Windows PATH containing %LOCALAPPDATA%\\agy\\bin\\agy.cmd resolves via trusted cmd.exe wrapper instead of aborting lookup', async (t) => {
  const { resolveLocalCommand } = await import('../server/lib/local-command.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'th-win-path-agy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }));

  const localAppData = path.join(root, 'LocalAppData');
  const agyBinDir = path.join(localAppData, 'agy', 'bin');
  fs.mkdirSync(agyBinDir, { recursive: true });
  const agyCmd = path.join(agyBinDir, 'agy.cmd');
  fs.writeFileSync(agyCmd, '@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"%~dp0..\\Antigravity.exe" %*\r\n');

  // Even when agyBinDir is on PATH, lookupDetailed must NOT abort with null before reaching trusted fallback wrapping!
  const env = { PATH: agyBinDir, LOCALAPPDATA: localAppData, USERPROFILE: path.join(root, 'User'), APPDATA: path.join(root, 'AppData') };
  const resolved = resolveLocalCommand('agy', env, { platform: 'win32' });
  assert.ok(resolved, 'agy.cmd on Windows PATH resolved instead of returning null');
  assert.equal(resolved.executable, 'cmd.exe');
  assert.deepEqual(resolved.prefix, ['/d', '/s', '/c', agyCmd]);

  // Arbitrary unknown .cmd on PATH still returns null
  const untrustedDir = path.join(root, 'untrusted');
  fs.mkdirSync(untrustedDir, { recursive: true });
  fs.writeFileSync(path.join(untrustedDir, 'randomtool.cmd'), '@echo off\r\nset FOO=1\r\n');
  assert.equal(resolveLocalCommand('randomtool', { PATH: untrustedDir }, { platform: 'win32' }), null);
});

test('POST /api/telogins deduplicates periodic upsert observedAt ticks and idempotent update calls (0 churn in events.jsonl)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-telogins-obs-dedup-'));
  const hub = createHarnessServer({
    port: 0,
    host: '127.0.0.1',
    stateDir: dir,
    execMode: 'preview',
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    probeVersionsOnStart: false,
  });
  const { url } = await hub.listen();
  t.after(async () => {
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  });

  const post = async (body) => {
    const res = await fetch(`${url}/api/telogins`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: url },
      body: JSON.stringify(body),
    });
    return res.json();
  };

  const baseUpsert = {
    action: 'upsert',
    id: 'tl-antigravity-biz',
    provider: 'antigravity',
    authKind: 'local-cli',
    label: 'Gemini Biz',
    enabled: true,
    note: 'google-one-ai · active · 3.5% used',
    catalog: {
      status: 'ready',
      remainingPct: 96.5,
      resetAt: '2026-12-13T02:19:05Z',
      observedAt: '2026-12-06T20:00:00Z',
      windows: { sevenDay: { remainingPct: 96.5, resetAt: '2026-12-13T02:19:05Z', label: 'Gemini Models' } },
    },
  };
  const first = await post(baseUpsert);
  assert.equal(first.unchanged, undefined);

  // Ticking only catalog.observedAt (as periodic seat-sync pollers do every 60s) must be deduplicated!
  const second = await post({
    ...baseUpsert,
    catalog: { ...baseUpsert.catalog, observedAt: '2026-12-06T20:01:00Z' },
  });
  assert.equal(second.unchanged, true);

  // Repeating identical action: 'update' on placeholder account must also be deduplicated!
  const placeholderUpdate = {
    action: 'update',
    id: 'acc-antigravity-local',
    enabled: false,
    catalog: { status: 'unavailable', placeholder: true },
    note: 'Default CLI profile: switched off here.',
  };
  await post(placeholderUpdate);
  const repeatUpdate = await post(placeholderUpdate);
  assert.equal(repeatUpdate.unchanged, true);
});

test('buildBwrapCliLaunchSpec mounts symlinked Antigravity HOME/.gemini (1-hop & 2-hop) RW while isolating sibling accounts', async (t) => {
  const { buildBwrapCliLaunchSpec, findBwrapBinary } = await import('../server/lib/portal-fence.mjs');
  const { spawnSync } = await import('node:child_process');
  if (!findBwrapBinary()) {
    t.skip('bwrap not available on this host');
    return;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'th-bwrap-agy-gem-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }));

  const wsDir = path.join(root, 'workspace');
  const sibWsDir = path.join(root, 'sibling-workspace');
  const isolatedHome = path.join(root, 'homes', 'gemini', 'acct-a');
  const hop1Dir = path.join(root, 'accounts', 'gemini');
  const hop1Link = path.join(hop1Dir, 'acct-a');
  const realGeminiA = path.join(root, 'private-store', 'acct-a', '.gemini');
  const realGeminiB = path.join(root, 'private-store', 'acct-b', '.gemini');
  for (const d of [wsDir, sibWsDir, isolatedHome, hop1Dir, path.join(realGeminiA, 'antigravity-cli'), realGeminiB]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.writeFileSync(path.join(sibWsDir, 'secret.txt'), 'SIBLING_WS_SECRET');
  fs.writeFileSync(path.join(realGeminiA, 'antigravity-cli', 'antigravity-oauth-token'), '{"token":"opaque"}');
  fs.writeFileSync(path.join(realGeminiB, 'secret-b.txt'), 'SIBLING_ACCT_SECRET');
  fs.symlinkSync(realGeminiA, hop1Link);
  fs.symlinkSync(hop1Link, path.join(isolatedHome, '.gemini'));

  const spec = buildBwrapCliLaunchSpec({
    command: '/bin/sh',
    args: [
      '-c',
      `cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token" && echo RW_OK > "$HOME/.gemini/antigravity-cli/rw-probe.txt" && (cat "${path.join(realGeminiB, 'secret-b.txt')}" 2>/dev/null || echo ACCT_B_BLOCKED) && (cat "${path.join(sibWsDir, 'secret.txt')}" 2>/dev/null || echo WS_B_BLOCKED)`,
    ],
    cwd: wsDir,
    env: { PATH: '/usr/bin:/bin', HOME: isolatedHome },
    allowedRoot: wsDir,
    shareNet: false,
    required: true,
  });
  const res = spawnSync(spec.command, spec.args, { env: spec.env, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /"token":"opaque"/);
  assert.match(res.stdout, /ACCT_B_BLOCKED/);
  assert.match(res.stdout, /WS_B_BLOCKED/);
  assert.equal(fs.readFileSync(path.join(realGeminiA, 'antigravity-cli', 'rw-probe.txt'), 'utf8').trim(), 'RW_OK');
});

test('native-commands resolves remote/nonexistent cwd to local fallback and preserves live commands across transient probe failure', async () => {
  const { createNativeCommandsRegistry, resolveLocalProbeCwd } = await import('../server/lib/native-commands.mjs');

  const remoteWinCwd = 'C:\\Users\\user\\Work';
  const remotePosixCwd = '/nonexistent/remote-peer/workspace-404';
  assert.equal(fs.existsSync(resolveLocalProbeCwd(remoteWinCwd)), true);
  assert.equal(fs.existsSync(resolveLocalProbeCwd(remotePosixCwd)), true);

  const probedCwds = [];
  let failNext = false;
  const reg = createNativeCommandsRegistry({
    isProviderInstalled: () => true,
    probeOverride: async (provider, { cwd }) => {
      probedCwds.push({ provider, cwd });
      if (failNext) return null;
      return [{ name: 'swarm', args: '<task>', desc: 'Live swarm', kind: 'slash' }, { name: 'custom-live-skill', args: '', desc: 'Live skill', kind: 'slash' }];
    },
  });

  const first = await reg.refreshProvider('antigravity', { cwd: remoteWinCwd, force: true });
  assert.equal(first.some((c) => c.name === 'custom-live-skill' && c.source === 'live'), true);
  assert.equal(fs.existsSync(probedCwds[0].cwd), true);

  // Switching to another remote lead whose workspace also maps to the same local fallback reuses TTL cache without re-spawning.
  const cached = await reg.refreshProvider('antigravity', { cwd: remotePosixCwd, force: false });
  assert.equal(probedCwds.length, 1);
  assert.equal(cached.some((c) => c.name === 'custom-live-skill'), true);

  // Transient null probe on forced refresh preserves previously discovered live commands instead of wiping to builtins.
  failNext = true;
  const afterTransientFail = await reg.refreshProvider('antigravity', { cwd: remotePosixCwd, force: true });
  assert.equal(afterTransientFail.some((c) => c.name === 'custom-live-skill' && c.source === 'live'), true);
});

test('telogins launchLogin wraps Windows .cmd Antigravity shims with prefix and handles missing CLI without crashing', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'th-login-win-agy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }));

  const store = createLocalTeloginsStore({ stateDir: root });
  const enrolled = store.applyMutation({
    action: 'enroll_profile',
    id: 'agy-win-seat',
    provider: 'antigravity',
    label: 'AGY Win Seat',
  });
  assert.equal(enrolled.ok, true);

  const winLocalAppData = path.join(root, 'AppData', 'Local');
  const agyBinDir = path.join(winLocalAppData, 'agy', 'bin');
  const sys32 = path.join(root, 'System32');
  fs.mkdirSync(agyBinDir, { recursive: true });
  fs.mkdirSync(sys32, { recursive: true });
  const agyCmdPath = path.join(agyBinDir, 'agy.cmd');
  const cmdExePath = path.join(sys32, 'cmd.exe');
  fs.writeFileSync(agyCmdPath, '@echo off\r\n"%~dp0\\agy-cli.exe" %*\r\n');
  fs.writeFileSync(cmdExePath, 'MZ');

  const spawned = [];
  const winEnv = {
    PATH: agyBinDir,
    LOCALAPPDATA: winLocalAppData,
    ComSpec: cmdExePath,
    SystemRoot: root,
  };
  const res = store.launchLogin('agy-win-seat', {
    spawn: true,
    platform: 'win32',
    env: winEnv,
    spawnImpl: (exe, args, opts) => {
      spawned.push({ exe, args, opts });
      const fake = new EventEmitter();
      fake.pid = 4242;
      fake.unref = () => {};
      return fake;
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.spawned, true);
  assert.equal(res.command, agyCmdPath, 'display command shows agy.cmd, not bare cmd.exe');
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].exe, cmdExePath);
  assert.deepEqual(spawned[0].args.slice(0, 4), ['/d', '/s', '/c', agyCmdPath]);

  // Missing CLI returns 404 cli_not_found instead of throwing/crashing the hub.
  const missing = store.launchLogin('agy-win-seat', {
    spawn: true,
    platform: 'win32',
    env: { PATH: sys32, ComSpec: cmdExePath, SystemRoot: root },
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 404);
  assert.equal(missing.error, 'cli_not_found');
});

test('contract-preflight hasAgyBypassAncestor detects Windows cmd.exe /c agy.cmd and python3 -I wrapper chains', async () => {
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const preflight = req('../server/vendor/fleet/runtime/tools/contract-preflight.js');

  assert.equal(
    preflight.hasAgyBypassAncestor([
      ['C:\\Windows\\System32\\cmd.exe', '/d', '/s', '/c', '""C:\\Users\\user\\AppData\\Local\\agy\\bin\\agy.cmd" "--dangerously-skip-permissions" "--output-format" "stream-json""'],
    ]),
    true,
  );
  assert.equal(
    preflight.hasAgyBypassAncestor([
      ['C:\\Windows\\System32\\cmd.exe', '/d', '/s', '/c', '"C:\\Users\\user\\AppData\\Local\\agy\\bin\\agy.cmd" "--output-format" "stream-json"'],
    ]),
    false,
  );
  assert.equal(
    preflight.hasAgyBypassAncestor([
      ['python3', '-I', '/opt/wrapper/entry.py', '/opt/wrapper/inner.py', 'agy', '--dangerously-skip-permissions'],
    ]),
    true,
  );
  // Nearest agy ancestor wins: a read-only/interactive child agy spawned from a bypass parent agy must NOT inherit bypass.
  assert.equal(
    preflight.hasAgyBypassAncestor([
      ['/usr/local/bin/agy', '--mode', 'plan'],
      ['/usr/local/bin/agy', '--dangerously-skip-permissions'],
    ]),
    false,
  );
});

test('resolveProviderModel and lead spawn/patch map all effort-suffixed Antigravity CLI model IDs without falling back to Neon', async (t) => {
  const cases = [
    ['gemini-4-neon-low', 'gemini-4-neon', 'low'],
    ['gemini-4-neon-medium', 'gemini-4-neon', 'medium'],
    ['gemini-4-neon-high', 'gemini-4-neon', 'high'],
    ['gemini-4-neon-xhigh', 'gemini-4-neon', 'xhigh'],
    ['gemini-4-carbon-low', 'gemini-4-carbon', 'low'],
    ['gemini-4-carbon-medium', 'gemini-4-carbon', 'medium'],
    ['gemini-4-carbon-high', 'gemini-4-carbon', 'high'],
    ['gemini-4-hydrogen-low', 'gemini-4-hydrogen', 'low'],
    ['gemini-4-hydrogen-medium', 'gemini-4-hydrogen', 'medium'],
    ['gemini-4-hydrogen-high', 'gemini-4-hydrogen', 'high'],
    ['gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen', 'xhigh'],
    ['gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator-neon', undefined],
    ['gemini-pro-orchestrator', 'gemini-pro-orchestrator', undefined],
    ['gemini-pro-orchestrator-carbon', 'gemini-pro-orchestrator', undefined],
    ['gemini-pro-orchestrator-argon', 'gemini-pro-orchestrator-argon', undefined],
  ];
  for (const [raw, expectedId, expectedEffort] of cases) {
    const resolved = resolveProviderModel('antigravity', raw);
    assert.equal(resolved.id, expectedId, `${raw} -> ${expectedId}`);
    assert.equal(resolved.inferredEffort, expectedEffort, `${raw} inferredEffort -> ${expectedEffort}`);
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-agy-suffixed-model-'));
  const srv = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    defaultWorkspace: dir,
    execMode: 'preview',
    operatorAuth: 'transition',
    readResources: healthyResources,
    sampleResources: () => healthyResources(),
  });
  const bound = await srv.listen();
  t.after(async () => {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  });

  const spawnRes = await fetch(`${bound.url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Hydro Low Lead', provider: 'antigravity', model: 'gemini-4-hydrogen-low', workspace: dir }),
  });
  const spawned = await spawnRes.json();
  assert.equal(spawned.ok, true);
  assert.equal(spawned.lead.model, 'gemini-4-hydrogen');
  assert.equal(spawned.lead.effort, 'low');

  const patchRes = await fetch(`${bound.url}/api/leads/${spawned.lead.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-4-carbon-medium' }),
  });
  const patched = await patchRes.json();
  assert.equal(patched.ok, true);
  assert.equal(patched.lead.model, 'gemini-4-carbon');
  assert.equal(patched.lead.effort, 'medium');

  // Verify nextSubscriptionModel fails over within same Antigravity family (gemini-4-neon -> gemini-4-carbon; orchestrator -> orchestrator)
  const agyCatalog = builtinCatalog().antigravity;
  const fakeAgyDriver = { provider: 'antigravity', listSubscriptionModels: async () => [] };
  const fromNeon = await nextSubscriptionModel(fakeAgyDriver, agyCatalog, 'gemini-4-neon');
  assert.equal(fromNeon?.id, 'gemini-4-carbon');
  const fromHydro = await nextSubscriptionModel(fakeAgyDriver, agyCatalog, 'gemini-4-hydrogen');
  assert.equal(fromHydro?.id, 'gemini-4-neon', 'does not jump into orchestrator when standard Gemini 4 models exist');
  const fromOrch = await nextSubscriptionModel(fakeAgyDriver, agyCatalog, 'gemini-pro-orchestrator-neon');
  assert.equal(fromOrch?.id, 'gemini-pro-orchestrator');
});

test('Doctor failover chain skips providers with 0 healthy accounts (all rate-limited) and selects healthy Antigravity route', async () => {
  const { createDoctorEngine } = await import('../server/lib/doctor-engine.mjs');
  const state = { execMode: 'live-cli', leads: [] };
  const fakeTelogins = {
    getPublicSnapshot: () => ({
      detectedClis: {
        claude: { installed: true, healthy: true, version: '2.1.337' },
        codex: { installed: true, healthy: true, version: '0.174.0' },
        antigravity: { installed: true, healthy: true, version: '1.5.25' },
        grok: { installed: true, healthy: true, version: '1.0.104' },
      },
      accounts: [
        { id: 'c1', provider: 'claude', enabled: true, health: 'rate-limited', isLimited: true, computerId: 'local' },
        { id: 'c2', provider: 'claude', enabled: true, health: 'rate-limited', isLimited: true, computerId: 'local' },
        { id: 'x1', provider: 'codex', enabled: true, health: 'rate-limited', isLimited: true, computerId: 'local' },
        { id: 'a1', provider: 'antigravity', enabled: true, health: 'healthy', isLimited: false, computerId: 'local' },
      ],
    }),
  };
  const engine = createDoctorEngine({
    getState: () => state,
    teloginsStore: fakeTelogins,
    store: { getHealth: () => ({ healthy: true }) },
  });
  const snap = await engine.runDiagnostics({ trigger: 'diagnose' });
  assert.equal(snap.activeRoute?.provider, 'antigravity', 'skips rate-limited claude & codex and selects healthy antigravity');
  assert.equal(snap.activeRoute?.model, 'gemini-4-neon-xhigh');
  const claudeLink = snap.failoverChain.find((r) => r.provider === 'claude');
  assert.equal(claudeLink?.ready, false);
  assert.equal(claudeLink?.reason, 'account-rate-limited');
});

test('provider aliases (agy/gemini -> antigravity) work across leads, fork, workers, remote-workers-mcp, and Connect claude=false peers', async (t) => {
  const { createHarnessServer, normalizeVendorAlias } = await import('../server/teharness-server.mjs');
  const { createRemoteWorkersHandler } = await import('../server/lib/remote-workers-mcp.mjs');
  const { effectiveUserHomeDir, userStateDirectory } = await import('../server/lib/state-migration.mjs');
  const { connectStateDir } = await import('../server/lib/connect-pairing.mjs');
  const http = await import('node:http');

  assert.equal(normalizeVendorAlias('agy'), 'antigravity');
  assert.equal(normalizeVendorAlias('Gemini'), 'antigravity');
  assert.equal(normalizeVendorAlias('missing-vendor'), 'missing-vendor');

  // Isolated seat HOME resolves TEHARNESS_REAL_HOME while normal /tmp test HOME stays untouched
  assert.equal(effectiveUserHomeDir({ HOME: '/tmp/unit-test-home', TEHARNESS_REAL_HOME: '/srv/real-user' }), '/tmp/unit-test-home');
  assert.equal(
    effectiveUserHomeDir({ HOME: '/srv/real-user/.local/share/teharness/homes/gemini/seat-a', TEHARNESS_REAL_HOME: '/srv/real-user' }),
    '/srv/real-user',
  );
  assert.equal(
    userStateDirectory({ HOME: '/srv/real-user/.telogins/accounts/gemini/seat-b', TEHARNESS_REAL_HOME: '/srv/real-user' }),
    path.join('/srv/real-user', '.local', 'state', 'teharness'),
  );
  assert.equal(
    connectStateDir({ HOME: '/srv/real-user/.local/share/teharness/homes/gemini/seat-a', TEHARNESS_REAL_HOME: '/srv/real-user' }, 'linux'),
    path.join('/srv/real-user', '.local', 'share', 'tesi-connect'),
  );

  // remote-workers-mcp normalizes agy/gemini -> antigravity and accepts effort=max
  const capturedBodies = [];
  const rwToken = `thrun_${'a'.repeat(43)}`;
  const rwHandle = createRemoteWorkersHandler({
    env: { TEHARNESS_HUB_URL: 'http://127.0.0.1:4199', TEHARNESS_LEAD_ID: 'lead-rw', TEHARNESS_RUN_TOKEN: rwToken },
    fetchImpl: async (_url, init) => {
      capturedBodies.push(JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => ({ ok: true, worker: { id: 'w_rw1', status: 'running' } }) };
    },
  });
  const agyStart = await rwHandle({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'worker_start', arguments: { task: 'Check alias', provider: 'agy', effort: 'max' } },
  });
  assert.equal(agyStart.result.isError, undefined);
  assert.deepEqual(capturedBodies[0], { task: 'Check alias', provider: 'antigravity', effort: 'max' });

  const gemStart = await rwHandle({
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'worker_start', arguments: { task: 'Check gemini alias', provider: 'gemini' } },
  });
  assert.equal(gemStart.result.isError, undefined);
  assert.deepEqual(capturedBodies[1], { task: 'Check gemini alias', provider: 'antigravity' });

  // Hub integration: Connect peer with claude=false, codex=true, gemini=true, grok=true
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-wave13-'));
  const winPair = 'pair-' + '9'.repeat(32);
  const broker = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/device/call') {
        const body = raw ? JSON.parse(raw) : {};
        if (body.op === 'status') {
          res.end(JSON.stringify({
            ok: true,
            value: {
              computers: [{
                pairId: winPair, name: 'NoClaudeWorkstation', state: 'connected',
                folder: 'C:\\Work\\proj', platform: 'win32', allowWorkers: true, workAllowed: true,
                clis: ['codex', 'grok', 'agy'],
              }],
            },
          }));
          return;
        }
        if (body.op === 'probe') {
          res.end(JSON.stringify({
            ok: true,
            value: {
              platform: 'win32', arch: 'x64',
              cliCapabilities: { claude: false, codex: true, grok: true, gemini: true },
              reverseMcpCapabilities: { gemini: true },
              resources: { cpuCount: 16, cpuBusyPercent: 5, totalMemBytes: 32e9, availMemBytes: 24e9, freeDiskBytes: 200e9 },
            },
          }));
          return;
        }
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise((r) => broker.listen(0, '127.0.0.1', r));
  const tokenFile = path.join(dir, 'bridge.token');
  fs.writeFileSync(tokenFile, 'tok-wave13', { mode: 0o600 });

  const srv = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    tesiProfile: null,
    execMode: 'preview',
    enableFleetHub: false,
    operatorAuth: 'transition',
    connectConfig: {
      workspaceId: 'ws-w13',
      workspaceIds: ['ws-w13'],
      brokerUrl: `http://127.0.0.1:${broker.address().port}/`,
      tokenFile,
    },
  });
  const bound = await srv.listen();
  t.after(async () => {
    await srv.close();
    broker.closeAllConnections?.();
    await new Promise((r) => broker.close(r));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  await fetch(`${bound.url}/api/fleet`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-teharness-fleet': '1' },
    body: JSON.stringify({ action: 'reconcile' }),
  });
  await fetch(`${bound.url}/api/workspaces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'upsert', id: 'ws-w13', name: 'W13', path: dir, computerId: 'local',
      computers: [{ computerId: 'local', allowWorkers: true }, { computerId: winPair, allowWorkers: true }],
    }),
  });

  // POST /api/leads with provider='agy' and 'gemini' normalizes to 'antigravity'; unknown still fails 400
  const agyLeadRes = await fetch(`${bound.url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Agy Alias Lead', provider: 'agy', model: 'gemini-4-hydrogen-low', workspaceId: 'ws-w13', workspace: dir }),
  });
  assert.equal(agyLeadRes.status, 201);
  const agyLead = (await agyLeadRes.json()).lead;
  assert.equal(agyLead.provider, 'antigravity');
  assert.equal(agyLead.model, 'gemini-4-hydrogen');
  assert.equal(agyLead.effort, 'low');

  const badProvRes = await fetch(`${bound.url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Bad Prov', provider: 'missing-vendor', workspaceId: 'ws-w13', workspace: dir }),
  });
  assert.equal(badProvRes.status, 400);

  // PATCH /api/leads/:id with provider='claude' then back via provider='gemini'
  const claudePatch = await fetch(`${bound.url}/api/leads/${agyLead.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'claude' }),
  });
  assert.equal((await claudePatch.json()).lead.provider, 'claude');

  // Dispatch Connect worker from claude lead onto NoClaudeWorkstation (claude=false) with no explicit provider -> picks available provider, NOT uninstalled claude!
  const autoFbRes = await fetch(`${bound.url}/api/leads/${agyLead.id}/dispatch-worker`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ computerId: winPair, objective: 'Fallback away from missing claude', effort: 'max' }),
  });
  assert.equal(autoFbRes.status, 201);
  const autoFbWorker = (await autoFbRes.json()).worker;
  assert.notEqual(autoFbWorker.provider, 'claude', 'must not fall back to uninstalled claude on Connect peer');
  assert.equal(autoFbWorker.effort, 'xhigh', 'effort=max clamps to xhigh instead of dropping to low');

  // Dispatch Connect worker with provider='gemini' and model='gemini-4-carbon' (no effort) -> antigravity + gemini-4-carbon-high (default high, not low)
  const gemDispRes = await fetch(`${bound.url}/api/leads/${agyLead.id}/dispatch-worker`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ computerId: winPair, provider: 'gemini', model: 'gemini-4-carbon', objective: 'Check default effort' }),
  });
  assert.equal(gemDispRes.status, 201);
  const gemWorker = (await gemDispRes.json()).worker;
  assert.equal(gemWorker.provider, 'antigravity');
  assert.equal(gemWorker.model, 'gemini-4-carbon-high');
  assert.equal(gemWorker.effort, 'high');
});

test('Antigravity native /goal transient retry preserves slash-prompt mode and multi-workstation Connect /goal + /swarm stay at index 0', async (t) => {
  const { providerGoalLoopCapability } = await import('../server/lib/goal-loop.mjs');
  const { createHarnessServer } = await import('../server/teharness-server.mjs');
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const http = await import('node:http');

  assert.equal(providerGoalLoopCapability('agy', 'live-cli').goalStyle, 'antigravity');
  assert.equal(providerGoalLoopCapability('gemini', 'live-cli').goalStyle, 'antigravity');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-wave14-'));
  const agyHome = path.join(dir, 'agy-home');
  fs.mkdirSync(agyHome, { recursive: true });
  const peerPair = 'pair-' + '7'.repeat(32);
  const submittedObjectives = [];

  const broker = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/device/call') {
        const body = raw ? JSON.parse(raw) : {};
        if (body.op === 'status') {
          res.end(JSON.stringify({
            ok: true,
            value: {
              computers: [{
                pairId: peerPair, name: 'RemoteLinuxPeer', state: 'connected',
                folder: '/srv/work/proj', platform: 'linux', allowWorkers: true, workAllowed: true,
                clis: ['codex', 'agy'],
              }],
            },
          }));
          return;
        }
        if (body.op === 'probe') {
          res.end(JSON.stringify({
            ok: true,
            value: {
              platform: 'linux', arch: 'x64',
              cliCapabilities: { codex: true, gemini: true },
              reverseMcpCapabilities: { gemini: true },
              resources: { cpuCount: 8, cpuBusyPercent: 5, totalMemBytes: 32e9, availMemBytes: 24e9, freeDiskBytes: 200e9 },
            },
          }));
          return;
        }
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise((r) => broker.listen(0, '127.0.0.1', r));
  const tokenFile = path.join(dir, 'connect.token');
  fs.writeFileSync(tokenFile, 'tok-wave14', { mode: 0o600 });

  const childProcess = await import('node:child_process');
  const { healthyResources } = await import('./fixture-resources.mjs');
  const localAgyRuns = [];
  const spawnImpl = (program, args, opts = {}) => {
    const base = path.basename(String(program || '')).replace(/\.(?:exe|cmd|bat)$/i, '');
    if (program === process.execPath || (base !== 'agy' && base !== 'bwrap')) {
      return childProcess.spawn(program, args, opts);
    }
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.exitCode = null;
    proc.kill = () => {
      if (proc.exitCode === null) {
        proc.exitCode = 0;
        queueMicrotask(() => proc.emit('close', 0, null));
      }
    };
    let buf = '';
    proc.stdin.on('data', (c) => {
      buf += c.toString('utf8');
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg?.event !== 'user') continue;
        const prompt = msg.message?.content?.[0]?.text || '';
        localAgyRuns.push({ args: [...args], prompt });
        if (localAgyRuns.length === 1) {
          setImmediate(() => {
            proc.stderr.write('transient transport hiccup\n');
            proc.exitCode = 1;
            proc.emit('exit', 1, null);
            proc.emit('close', 1, null);
          });
        } else {
          setImmediate(() => {
            const text = 'Goal finished cleanly.\n<!-- GOAL_COMPLETE -->';
            proc.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: 'agy-sess-w14', init: { model: 'gemini-4-neon' } })}\n`);
            proc.stdout.write(`${JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'agy-sess-w14', step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: text } })}\n`);
            proc.stdout.write(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: text } })}\n`);
            proc.exitCode = 0;
            proc.emit('exit', 0, null);
            proc.emit('close', 0, null);
          });
        }
      }
    });
    return proc;
  };

  const directTransport = {
    async call(pairId, method, args = {}) {
      if (method === 'submit') {
        submittedObjectives.push(String(args.contract?.objective || ''));
        return { contractId: `fc_w14_${submittedObjectives.length}`, status: 'completed', revision: 1, result: { summary: 'CONNECT_OK' } };
      }
      if (method === 'inspect') {
        return { contractId: args.contractId, status: 'completed', revision: 1, result: { summary: 'CONNECT_OK' } };
      }
      return { ok: true };
    },
  };

  const srv = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    tesiProfile: null,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    readResources: healthyResources,
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    remoteKnowledgePolicy: 'notice',
    operatorAuth: 'transition',
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'agy' || bin === 'codex', healthy: true }),
    spawnImpl,
    directConnectWorkTransport: directTransport,
    connectConfig: {
      workspaceId: 'ws-w14',
      workspaceIds: ['ws-w14'],
      brokerUrl: `http://127.0.0.1:${broker.address().port}`,
      tokenFile,
    },
    sampleResources: () => ({ availableBytes: 16e9, totalBytes: 32e9, load1m: 0.5, cores: 16, cpuBusyPercent: 5.0 }),
  });
  const bound = await srv.listen();
  t.after(async () => {
    await srv.close();
    broker.closeAllConnections?.();
    await new Promise((r) => broker.close(r));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  await fetch(`${bound.url}/api/telogins`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'update', id: 'acc-antigravity-local', enabled: true, profileDir: agyHome }),
  });
  await fetch(`${bound.url}/api/computers/resources?refresh=1`);
  await fetch(`${bound.url}/api/workspaces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'upsert', id: 'ws-w14', name: 'W14 Multi', path: dir, computerId: 'local',
      computers: [{ computerId: 'local', allowWorkers: true }, { computerId: peerPair, allowWorkers: true }],
      folders: [{ computerId: 'local', path: dir }, { computerId: peerPair, path: '/srv/work/proj' }],
      knowledgeMode: 'isolated',
    }),
  });

  // 1. Local Antigravity native /goal hits transient Turn-1 error and retries with /goal at index 0 and slash commands enabled
  const localLeadRes = await fetch(`${bound.url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Local Agy Goal', provider: 'antigravity', workspaceId: 'ws-w14', workspace: dir }),
  });
  const localLead = (await localLeadRes.json()).lead;
  await fetch(`${bound.url}/api/leads/${localLead.id}/goal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ command: '/goal Ship resilient retry' }),
  });
  const deadline = Date.now() + 10_000;
  let finalGoal = null;
  while (Date.now() < deadline) {
    const g = (await (await fetch(`${bound.url}/api/leads/${localLead.id}/goal`)).json()).goal;
    if (g?.status === 'achieved') { finalGoal = g; break; }
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(finalGoal?.status, 'achieved');
  assert.equal(localAgyRuns.length, 2, 'Turn 1 failed transiently and Turn 2 retried');
  assert.ok(localAgyRuns[1].prompt.startsWith('/goal Ship resilient retry'), `Retry must keep /goal at index 0, got: ${localAgyRuns[1].prompt.slice(0, 80)}`);
  assert.equal(localAgyRuns[1].args.includes('--disable-slash-commands'), false, 'Retry must keep slash commands enabled');

  // 2. Multi-workstation Connect Antigravity lead preserves /goal and /swarm at index 0 despite reach injection
  const connLeadRes = await fetch(`${bound.url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Connect Agy Lead', provider: 'antigravity', workspaceId: 'ws-w14', computerId: peerPair, workspace: '/srv/work/proj', pinComputer: true }),
  });
  assert.equal(connLeadRes.status, 201);
  const connLead = (await connLeadRes.json()).lead;

  await fetch(`${bound.url}/api/leads/${connLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '/swarm audit remote modules', mode: 'ACT' }),
  });
  const waitDone = async () => {
    const end = Date.now() + 10_000;
    while (Date.now() < end) {
      const l = (await (await fetch(`${bound.url}/api/leads/${connLead.id}`)).json()).lead;
      if (l && l.status !== 'working') return l;
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error('Timed out waiting for Connect turn');
  };
  await waitDone();
  assert.ok(submittedObjectives[0]?.startsWith('/swarm audit remote modules'), `Connect /swarm must stay at index 0, got: ${submittedObjectives[0]?.slice(0, 120)}`);
  assert.equal(submittedObjectives[0]?.includes('`teharness-workers` MCP server'), false, 'Connect /swarm omits conflicting worker_start guidance');

  await fetch(`${bound.url}/api/leads/${connLead.id}/goal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ command: '/goal Fix remote edge cases' }),
  });
  await waitDone();
  assert.ok(submittedObjectives[1]?.startsWith('/goal Fix remote edge cases'), `Connect /goal must stay at index 0, got: ${submittedObjectives[1]?.slice(0, 120)}`);
});

test('TUI /use and /model accept gemini/agy aliases and effort-suffixed Antigravity model IDs', async () => {
  const { loadTui } = await import('./ui-vm.mjs');
  const patches = [];
  const tui = loadTui({
    fetch: async (url, init = {}) => {
      const u = new URL(url, 'http://127.0.0.1:45280');
      if (init.method === 'PATCH' && u.pathname.startsWith('/api/leads/')) {
        patches.push(JSON.parse(init.body || '{}'));
        return new Response(JSON.stringify({ ok: true, lead: { id: 'lead-1' } }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  const lead = {
    id: 'lead-1',
    name: 'Test Lead',
    provider: 'claude',
    model: 'claude-opus-5-5',
    workspaceId: 'ws-1',
    computerId: 'local',
    status: 'ready',
    messages: [],
    workers: [],
  };
  tui.ui.connected = true;
  tui.ui.server = {
    activeLeadId: 'lead-1',
    execMode: 'live-cli',
    providers: {
      claude: {
        id: 'claude', name: 'Claude Code', short: 'CLD',
        models: [{ id: 'claude-opus-5-5', label: 'Claude Opus 5.5', short: 'Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' }],
      },
      antigravity: {
        id: 'antigravity', name: 'Antigravity', short: 'AGY',
        models: [
          { id: 'gemini-4-neon', label: 'Gemini 4 Neon', short: 'Gem 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
          { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', short: 'Gem 4 Carbon', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
          { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', short: 'Gem 4 Hydro', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
        ],
      },
    },
    leads: [lead],
  };

  await tui.handleSlashCommand('/use gemini');
  assert.equal(patches.at(-1)?.provider, 'antigravity');
  assert.equal(patches.at(-1)?.model, 'gemini-4-neon');

  await tui.handleSlashCommand('/model gemini:carbon');
  assert.equal(patches.at(-1)?.provider, 'antigravity');
  assert.equal(patches.at(-1)?.model, 'gemini-4-carbon');

  await tui.handleSlashCommand('/model gemini-4-hydrogen-low');
  assert.equal(patches.at(-1)?.provider, 'antigravity');
  assert.equal(patches.at(-1)?.model, 'gemini-4-hydrogen');
  assert.equal(patches.at(-1)?.effort, 'low');

  await tui.handleSlashCommand('/model agy:gemini-4-carbon-medium');
  assert.equal(patches.at(-1)?.provider, 'antigravity');
  assert.equal(patches.at(-1)?.model, 'gemini-4-carbon');
  assert.equal(patches.at(-1)?.effort, 'medium');
});

test('engineProgram shares host connectors cache under isolated Antigravity HOME, survives RO XDG_CACHE_HOME / bwrap, and auto-placement/knowledge accept agy alias', async () => {
  const { engineProgram } = await import('../server/lib/bundled-connectors.mjs');
  const { knowledgeCapableOnConnect } = await import('../server/lib/remote-turn-knowledge.mjs');
  const { selectAutoWorkerComputer } = await import('../server/lib/auto-worker-placement.mjs');
  const { buildBwrapCliLaunchSpec } = await import('../server/lib/portal-fence.mjs');
  const { defaultHostKnowledgeConfig } = await import('../server/lib/workspace-knowledge.mjs');

  assert.deepEqual(knowledgeCapableOnConnect('agy', 'win32', { reverseMcpCapabilities: null }), { ok: false, reason: 'win32_gemini_mcp_unsupported' });
  assert.deepEqual(knowledgeCapableOnConnect('agy', 'win32', { reverseMcpCapabilities: { gemini: true } }), { ok: true, reason: null });

  // selectAutoWorkerComputer normalizes requestedProvider='agy'/'gemini' -> 'antigravity'
  const peerId = 'pair-' + '8'.repeat(32);
  const autoPlaced = selectAutoWorkerComputer({
    lead: { id: 'l-ap', workspaceId: 'ws-ap', workspace: '/tmp/local-ws' },
    objective: 'Run remote check',
    requestedProvider: 'agy',
    automaticComputeManagement: true,
    fleetMode: 'normal',
    isFleetModeActive: true,
    localAllowWorkers: true,
    localFolder: '/tmp/local-ws',
    checkAdmission: (cid) => (cid === 'local' ? { ok: false, code: 'cpu' } : { ok: true }),
    resourcesSnapshot: {
      devices: [
        { id: 'local', name: 'LocalBox', platform: 'linux', resources: { cpuCount: 8, cpuBusyPercent: 95, totalMemBytes: 16e9, availMemBytes: 8e9 } },
        { id: peerId, name: 'RemoteBox', platform: 'linux', status: 'connected', allowWorkers: true, workAllowed: true, folder: '/srv/work', clis: ['agy'], resources: { cpuCount: 16, cpuBusyPercent: 5, totalMemBytes: 32e9, availMemBytes: 24e9 } },
      ],
    },
    isConnectWorkComputerEligible: () => true,
    connectWorkerComputerAllowed: () => ({ allowed: true, folder: '/srv/work' }),
    connectWorkerProviders: () => new Set(['antigravity']),
  });
  assert.equal(autoPlaced.computerId, peerId, 'requestedProvider=agy matches peer offering antigravity');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-w16-cache-'));
  try {
    const fakeRealHome = path.join(tmp, 'real-home');
    const seatHome = path.join(fakeRealHome, '.local', 'share', 'teharness', 'homes', 'gemini', 'seat-1');
    fs.mkdirSync(seatHome, { recursive: true, mode: 0o700 });
    const hostKbDir = path.join(fakeRealHome, '.local', 'share', 'knowledge-mcp', 'v1.9.5');
    fs.mkdirSync(hostKbDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(hostKbDir, 'LOCAL'), '1\n');
    const hostKbServerJson = path.join(hostKbDir, 'server.json');
    fs.writeFileSync(hostKbServerJson, '{}\n');
    assert.equal(
      defaultHostKnowledgeConfig({ HOME: seatHome, TEHARNESS_REAL_HOME: fakeRealHome }),
      hostKbServerJson,
      'defaultHostKnowledgeConfig discovers host Knowledge server.json from isolated Antigravity seat HOME',
    );

    const unpackedEntry = engineProgram({
      HOME: seatHome,
      TEHARNESS_REAL_HOME: fakeRealHome,
      XDG_CACHE_HOME: '',
    });
    const expectedCacheBase = process.platform === 'darwin'
      ? path.join(fakeRealHome, 'Library', 'Caches', 'teharness', 'connectors')
      : path.join(fakeRealHome, '.cache', 'teharness', 'connectors');
    assert.ok(unpackedEntry.startsWith(expectedCacheBase), `Expected shared real-home cache, got: ${unpackedEntry}`);
    assert.equal(fs.existsSync(unpackedEntry), true);
    assert.equal(fs.existsSync(path.join(seatHome, '.cache')), false, 'must not duplicate toolsengine cache inside isolated seat HOME');

    // Read-only XDG_CACHE_HOME falls back cleanly to os.tmpdir()/teharness/connectors without throwing EACCES/EROFS
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const roDir = path.join(tmp, 'ro-cache');
      fs.mkdirSync(roDir, { mode: 0o500 });
      try {
        const fbEntry = engineProgram({ HOME: fakeRealHome, XDG_CACHE_HOME: roDir });
        assert.equal(fs.existsSync(fbEntry), true);
      } finally {
        fs.chmodSync(roDir, 0o700);
      }
    }

    // bwrap launch spec includes shared connectors cache bind
    const wsRoot = path.join(tmp, 'ws');
    fs.mkdirSync(wsRoot, { recursive: true });
    const bwrapSpec = buildBwrapCliLaunchSpec({
      command: process.execPath,
      args: ['-e', 'process.exit(0)'],
      cwd: wsRoot,
      env: { ...process.env, HOME: os.homedir() },
      allowedRoot: wsRoot,
    });
    if (bwrapSpec) {
      assert.ok(bwrapSpec.args.some((a) => String(a).endsWith(path.join('.cache', 'teharness', 'connectors'))), 'bwrap mounts shared connectors cache');
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test('createReverseMcpMux adoptOrphanChannels restores multi-server Connect channels (knowledge, workstations, teharness-workers, computer) via tool-prefix routing', async () => {
  const { createReverseMcpMux } = await import('../server/lib/mcp-reverse-mux.mjs');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-w17-mux-'));
  let mux = null;
  try {
    const echoServerScript = path.join(tmp, 'mock-mcp.mjs');
    fs.writeFileSync(echoServerScript, `
      import readline from 'node:readline';
      const label = process.argv[2] || 'srv';
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on('line', (line) => {
        if (!line.trim().startsWith('{')) return;
        const msg = JSON.parse(line);
        if (msg.id === undefined || msg.id === null) return;
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { protocolVersion: msg.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: label, version: '1.0.0' } },
          }) + '\\n');
          return;
        }
        if (msg.method === 'tools/call') {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text: label + ':' + msg.params?.name }] },
          }) + '\\n');
        }
      });
    `);

    const makeSpec = (label) => ({ command: process.execPath, args: [echoServerScript, label] });
    const catalog = {
      knowledge: makeSpec('kb-srv'),
      computer: makeSpec('comp-srv'),
      'teharness-workers': makeSpec('workers-srv'),
      workstations: makeSpec('ws-srv'),
    };

    const waiters = new Map();
    const closes = [];
    const bufs = new Map();
    mux = createReverseMcpMux({
      runId: 'wrun_w17_orphan',
      lead: { name: 'w17-connect-lead' },
      serverCatalog: catalog,
      adoptOrphanChannels: true,
      backendIdleMs: 5000,
      sendFrame: ({ channelId, data }) => {
        const cur = (bufs.get(channelId) || '') + String(data || '');
        const lines = cur.split('\n');
        bufs.set(channelId, lines.pop());
        for (const l of lines) {
          if (!l.trim()) continue;
          const parsed = JSON.parse(l);
          const key = `${channelId}:${parsed.id}`;
          const w = waiters.get(key);
          if (w) { waiters.delete(key); w(parsed); }
        }
        return Promise.resolve();
      },
      sendClose: ({ channelId, reason }) => {
        closes.push({ channelId, reason });
        return Promise.resolve();
      },
    });

    const callOrphan = (channelId, id, method, params) => new Promise((resolve, reject) => {
      const key = `${channelId}:${id}`;
      const t = setTimeout(() => { waiters.delete(key); reject(new Error(`Timeout on ${key}`)); }, 5000);
      waiters.set(key, (msg) => { clearTimeout(t); resolve(msg); });
      mux.onPush({
        t: 'mcp.frame',
        channelId,
        data: `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`,
      });
    });

    // Without prior mcp.open on a 4-server catalog, each orphan channel adopts the exact matching backend!
    const rWs = await callOrphan('ch-ws', 101, 'tools/call', { name: 'workstation_status', arguments: { id: 'w_1' } });
    assert.equal(rWs?.result?.content?.[0]?.text, 'ws-srv:workstation_status');

    const rKb = await callOrphan('ch-kb', 102, 'tools/call', { name: 'project_brief', arguments: { slug: 'teharness' } });
    assert.equal(rKb?.result?.content?.[0]?.text, 'kb-srv:project_brief');

    const rWk = await callOrphan('ch-wk', 103, 'tools/call', { name: 'worker_status', arguments: {} });
    assert.equal(rWk?.result?.content?.[0]?.text, 'workers-srv:worker_status');

    const rComp = await callOrphan('ch-comp', 104, 'tools/call', { name: 'computer_status', arguments: {} });
    assert.equal(rComp?.result?.content?.[0]?.text, 'comp-srv:computer_status');

    assert.equal(mux.stats().adoptedCount, 4);

    // Ambiguous tools/list without serverName on a multi-server catalog still fails fast rather than hanging
    const rAmb = await callOrphan('ch-amb', 105, 'tools/list', {});
    assert.ok(rAmb?.error, 'Ambiguous orphan request returns structured JSON-RPC error immediately');
    assert.ok(closes.some((c) => c.channelId === 'ch-amb' && c.reason === 'MCP_CHANNEL_NOT_RESTORED'));
  } finally {
    try { mux?.closeAll('test_done'); await mux?.waitForReap(1500); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test('Doctor healthyLeadProviders excludes quota-limited accounts and self-update/microvm resolve real HOME under isolated seat HOME', async () => {
  const { createDoctorEngine } = await import('../server/lib/doctor-engine.mjs');
  const { detectInstallKind } = await import('../server/lib/self-update.mjs');
  const { resolveMicroVmGuestImage } = await import('../server/lib/workspace-microvm.mjs');

  const state = { execMode: 'live-cli', leads: [], doctorPolicy: { enabled: true, autoHeal: false } };
  const doc = createDoctorEngine({
    getState: () => state,
    teloginsStore: {
      getPublicSnapshot: () => ({
        detectedClis: {
          claude: { installed: true, healthy: true, version: '2.1.0' },
          antigravity: { installed: true, healthy: true, version: '1.5.25' },
        },
        accounts: [
          { id: 'tl-c', provider: 'claude', enabled: true, health: 'limited', isLimited: true },
          { id: 'tl-a', provider: 'antigravity', enabled: true, health: 'limited', isLimited: true },
        ],
      }),
    },
    store: { getHealth: () => ({ healthy: true }) },
    apiClient: { telemetry: {} },
  });

  await doc.runDiagnostics({ trigger: 'manual' });
  const snap = doc.getSnapshot();
  assert.deepEqual(snap.checks?.healthyLeadProviders, [], 'Quota-limited accounts must not count as healthyLeadProviders');
  assert.ok(
    (snap.activeAlerts || []).some((a) => String(a).startsWith('PROVIDER_EXHAUSTED:')),
    `Expected PROVIDER_EXHAUSTED alert when all installed providers are quota-limited, got: ${JSON.stringify(snap.activeAlerts)}`,
  );

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-w17-home-'));
  try {
    const realHome = path.join(tmp, 'real-home');
    const seatHome = path.join(realHome, '.local', 'share', 'teharness', 'homes', 'gemini', 'seat-a');
    const customBundle = path.join(tmp, 'opt-bundle', 'app');
    fs.mkdirSync(path.join(tmp, 'opt-bundle', 'bin'), { recursive: true });
    fs.mkdirSync(customBundle, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'opt-bundle', 'release-manifest.json'), '{}\n');
    fs.writeFileSync(path.join(tmp, 'opt-bundle', 'bin', 'teharness'), '#!/bin/sh\n');

    const info = detectInstallKind({
      packageRoot: customBundle,
      env: { HOME: seatHome, TEHARNESS_REAL_HOME: realHome },
      platform: 'linux',
    });
    assert.equal(info.kind, 'standalone');
    assert.equal(info.installPrefix, path.join(realHome, '.local'));

    // resolveMicroVmGuestImage finds guest image under realHome/.local/state/teharness/microvm-images from isolated seat HOME
    const imgDir = path.join(realHome, '.local', 'state', 'teharness', 'microvm-images');
    fs.mkdirSync(imgDir, { recursive: true });
    const dummy = Buffer.alloc(1024 * 1024 + 16, 0x41);
    fs.writeFileSync(path.join(imgDir, 'vmlinuz'), dummy);
    fs.writeFileSync(path.join(imgDir, 'initramfs-microvm.cpio.gz'), dummy);
    const resolvedImg = resolveMicroVmGuestImage(null, { HOME: seatHome, TEHARNESS_REAL_HOME: realHome });
    assert.equal(resolvedImg.ready, true);
    assert.equal(resolvedImg.dir, imgDir);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test('Antigravity missing/corrupted --conversation self-heals on Connect leads and local /compact resets missing conversation UUID cleanly', async (t) => {
  const http = await import('node:http');
  const childProcess = await import('node:child_process');
  const { corruptedSessionFailure } = await import('../server/lib/subscription-continuation.mjs');
  const { createHarnessServer } = await import('../server/teharness-server.mjs');
  const { healthyResources } = await import('./fixture-resources.mjs');

  assert.ok(corruptedSessionFailure('antigravity', { status: 'failed', text: 'conversation "00000000-0000-0000-0000-000000000000" not found' }));
  assert.ok(corruptedSessionFailure('agy', { status: 'failed', text: 'INVALID_ARGUMENT: Please ensure that function call turn comes immediately after a user turn' }));
  assert.ok(corruptedSessionFailure('gemini', { status: 'failed', text: 'failed to load conversation c1cb2c27' }));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-wave18-'));
  const agyHome = path.join(dir, 'agy-home');
  fs.mkdirSync(agyHome, { recursive: true });
  const peerPair = 'pair-' + '9'.repeat(32);

  const broker = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/device/call') {
        const body = raw ? JSON.parse(raw) : {};
        if (body.op === 'status') {
          res.end(JSON.stringify({
            ok: true,
            value: {
              computers: [{
                pairId: peerPair, name: 'RemotePeerW18', state: 'connected',
                folder: '/srv/work/w18', platform: 'linux', allowWorkers: true, workAllowed: true,
                clis: ['agy'],
              }],
            },
          }));
          return;
        }
        if (body.op === 'probe') {
          res.end(JSON.stringify({
            ok: true,
            value: {
              platform: 'linux', arch: 'x64',
              cliCapabilities: { gemini: true },
              reverseMcpCapabilities: { gemini: true },
              resources: { cpuCount: 8, cpuBusyPercent: 5, totalMemBytes: 32e9, availMemBytes: 24e9, freeDiskBytes: 200e9 },
            },
          }));
          return;
        }
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise((r) => broker.listen(0, '127.0.0.1', r));
  const tokenFile = path.join(dir, 'connect.token');
  fs.writeFileSync(tokenFile, 'tok-wave18', { mode: 0o600 });

  const submittedContracts = [];
  const contractStates = new Map();
  const directTransport = {
    async call(pairId, method, args = {}) {
      if (method === 'submit') {
        submittedContracts.push(structuredClone(args.contract));
        const cid = `fc_w18_${submittedContracts.length}`;
        if (submittedContracts.length === 1) {
          // Turn 1 establishes savedConnectThread = 'dead-conv-uuid-1234'
          const st = { contractId: cid, status: 'completed', revision: 1, sessionId: 'dead-conv-uuid-1234', result: { summary: 'TURN_1_DONE' } };
          contractStates.set(cid, st);
          return st;
        }
        if (submittedContracts.length === 2) {
          // Turn 2 attempt 1 tries --conversation dead-conv-uuid-1234 -> rotated remote seat no longer has it!
          const st = {
            contractId: cid,
            status: 'failed',
            revision: 1,
            failure: { code: 'CLI_EXIT', message: 'conversation "dead-conv-uuid-1234" not found' },
          };
          contractStates.set(cid, st);
          return st;
        }
        // Turn 2 attempt 2 self-heals with fresh conversation + handoff context!
        const st = { contractId: cid, status: 'completed', revision: 1, sessionId: 'fresh-conv-uuid-5678', result: { summary: 'TURN_2_RECOVERED' } };
        contractStates.set(cid, st);
        return st;
      }
      if (method === 'inspect') {
        return contractStates.get(args.contractId) || { contractId: args.contractId, status: 'completed', revision: 1 };
      }
      return { ok: true };
    },
  };

  const srv = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    tesiProfile: null,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    readResources: healthyResources,
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    remoteKnowledgePolicy: 'notice',
    operatorAuth: 'transition',
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'agy', healthy: true }),
    runImpl: async (cmd, cmdArgs) => {
      if (cmdArgs[0] === 'conversations' && cmdArgs[1] === 'compact') {
        return { exitCode: 1, stdout: '', stderr: `Error: conversation "${cmdArgs[3]}" not found` };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    spawnImpl: (program, args, opts = {}) => {
      const base = path.basename(String(program || '')).replace(/\.(?:exe|cmd|bat)$/i, '');
      if (program === process.execPath || base !== 'agy') return childProcess.spawn(program, args, opts);
      const proc = new EventEmitter();
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.exitCode = null;
      proc.stdin.on('data', () => {
        setImmediate(() => {
          proc.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: 'local-missing-9999', init: { model: 'gemini-4-neon' } })}\n`);
          proc.stdout.write(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'LOCAL_1_OK' } })}\n`);
          proc.exitCode = 0;
          proc.emit('exit', 0, null);
          proc.emit('close', 0, null);
        });
      });
      return proc;
    },
    directConnectWorkTransport: directTransport,
    connectConfig: {
      workspaceId: 'ws-w18',
      workspaceIds: ['ws-w18'],
      brokerUrl: `http://127.0.0.1:${broker.address().port}`,
      tokenFile,
    },
    sampleResources: () => ({ availableBytes: 16e9, totalBytes: 32e9, load1m: 0.5, cores: 16, cpuBusyPercent: 5.0 }),
  });
  const bound = await srv.listen();
  t.after(async () => {
    await srv.close();
    broker.closeAllConnections?.();
    await new Promise((r) => broker.close(r));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  await fetch(`${bound.url}/api/telogins`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'update', id: 'acc-antigravity-local', enabled: true, profileDir: agyHome }),
  });
  await fetch(`${bound.url}/api/computers/resources?refresh=1`);
  await fetch(`${bound.url}/api/workspaces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'upsert', id: 'ws-w18', name: 'W18 Multi', path: dir, computerId: 'local',
      computers: [{ computerId: 'local', allowWorkers: true }, { computerId: peerPair, allowWorkers: true }],
      folders: [{ computerId: 'local', path: dir }, { computerId: peerPair, path: '/srv/work/w18' }],
      knowledgeMode: 'isolated',
    }),
  });

  const connLead = (await (await fetch(`${bound.url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Connect Agy W18', provider: 'antigravity', workspaceId: 'ws-w18', computerId: peerPair, workspace: '/srv/work/w18', pinComputer: true }),
  })).json()).lead;

  const waitReady = async (leadId) => {
    const end = Date.now() + 10_000;
    while (Date.now() < end) {
      const l = (await (await fetch(`${bound.url}/api/leads/${leadId}`)).json()).lead;
      if (l && l.status !== 'working') return l;
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error('Timed out waiting for lead');
  };

  await fetch(`${bound.url}/api/leads/${connLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'First remote turn', mode: 'ACT' }),
  });
  const after1 = await waitReady(connLead.id);
  assert.equal(after1.threadId, 'dead-conv-uuid-1234');

  await fetch(`${bound.url}/api/leads/${connLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Second remote turn after seat rotation', mode: 'ACT' }),
  });
  const after2 = await waitReady(connLead.id);
  assert.equal(submittedContracts.length, 3, 'Turn 2 automatically retried once after missing conversation UUID');
  assert.equal(submittedContracts[1].session?.threadId, 'dead-conv-uuid-1234');
  assert.equal(submittedContracts[2].session, undefined, 'Self-healed retry omits stale session UUID');
  assert.ok(submittedContracts[2].objective.includes('TURN_1_DONE'), 'Self-healed retry injects prior conversation handoff context');
  assert.equal(after2.threadId, 'fresh-conv-uuid-5678');
  assert.ok(after2.messages.at(-1)?.text.includes('TURN_2_RECOVERED'));

  // Local Antigravity /compact resets stale threadId cleanly when conversation is missing on disk
  const locLead = (await (await fetch(`${bound.url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Local Agy W18', provider: 'antigravity', workspaceId: 'ws-w18', workspace: dir }),
  })).json()).lead;
  await fetch(`${bound.url}/api/leads/${locLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Hello local', mode: 'ACT' }),
  });
  const locAfter1 = await waitReady(locLead.id);
  assert.equal(locAfter1.threadId, 'local-missing-9999');

  await fetch(`${bound.url}/api/leads/${locLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '/compact', mode: 'ACT' }),
  });
  const locAfterCompact = await waitReady(locLead.id);
  assert.equal(locAfterCompact.threadId, null, 'Missing local conversation UUID cleared on /compact');
  assert.match(locAfterCompact.messages.at(-1)?.text || '', /no longer on disk; reset session/i);
});

test('nonSeatXdgDir unwraps isolated Antigravity seat XDG_*_HOME vars across state, connectors, Knowledge & MicroVM while normalizeConnectWorkContract clamps Carbon/max/agy contracts', async () => {
  const { userStateDirectory, nonSeatXdgDir } = await import('../server/lib/state-migration.mjs');
  const { engineProgram } = await import('../server/lib/bundled-connectors.mjs');
  const { defaultHostKnowledgeConfig } = await import('../server/lib/workspace-knowledge.mjs');
  const { resolveMicroVmGuestImage } = await import('../server/lib/workspace-microvm.mjs');
  const { normalizeConnectWorkContract } = await import('../server/vendor/fleet/connected-computer/guest-connected-work.mjs');
  const { filterArchivedChats } = await import('../server/lib/chat-archive.mjs');

  assert.equal(
    filterArchivedChats([{ id: 'lead-a1', provider: 'antigravity', providerLabel: 'Antigravity', model: 'gemini-pro-orchestrator-neon', title: 'Fix router' }], 'agy router').length,
    1,
    '/resume agy matches archived Antigravity chats',
  );

  // normalizeConnectWorkContract handles agy alias + family effort clamping
  assert.deepEqual(
    normalizeConnectWorkContract({ provider: 'agy', model: 'gemini-4-carbon-xhigh', vendorEffort: 'xhigh' }),
    { provider: 'antigravity', model: 'gemini-4-carbon-high', vendorEffort: 'high' },
  );
  assert.deepEqual(
    normalizeConnectWorkContract({ provider: 'antigravity', model: 'gemini-4-neon-max', vendorEffort: 'max' }),
    { provider: 'antigravity', model: 'gemini-4-neon-xhigh', vendorEffort: 'xhigh' },
  );
  assert.deepEqual(
    normalizeConnectWorkContract({ provider: 'gemini', model: 'gemini-4-hydrogen-minimal' }),
    { provider: 'gemini', model: 'gemini-4-hydrogen-low', vendorEffort: 'low' },
  );

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-w19-xdg-'));
  try {
    const realHome = path.join(tmp, 'real-home');
    const seatHome = path.join(realHome, '.local', 'share', 'teharness', 'homes', 'gemini', 'seat-xdg');
    const seatEnv = {
      HOME: seatHome,
      TEHARNESS_REAL_HOME: realHome,
      XDG_STATE_HOME: path.join(seatHome, '.local', 'state'),
      XDG_CACHE_HOME: path.join(seatHome, '.cache'),
      XDG_DATA_HOME: path.join(seatHome, '.local', 'share'),
      XDG_CONFIG_HOME: path.join(seatHome, '.config'),
    };
    fs.mkdirSync(seatHome, { recursive: true });

    assert.equal(nonSeatXdgDir(seatEnv.XDG_CACHE_HOME), '');
    assert.equal(nonSeatXdgDir(path.join(tmp, 'custom-xdg')), path.join(tmp, 'custom-xdg'));
    assert.equal(userStateDirectory(seatEnv), path.join(realHome, '.local', 'state', 'teharness'));

    const unpacked = engineProgram(seatEnv);
    const expectedRealCache = process.platform === 'darwin'
      ? path.join(realHome, 'Library', 'Caches', 'teharness', 'connectors')
      : path.join(realHome, '.cache', 'teharness', 'connectors');
    assert.ok(unpacked.startsWith(expectedRealCache), `Expected realHome cache, got: ${unpacked}`);
    assert.equal(fs.existsSync(path.join(seatHome, '.cache')), false, 'Seat XDG_CACHE_HOME must not receive duplicate toolsengine copy');

    // Even if an outdated seat-local knowledge-mcp exists in seat XDG_DATA_HOME, host install in realHome wins
    const staleSeatKb = path.join(seatHome, '.local', 'share', 'knowledge-mcp', 'v0.0.1');
    fs.mkdirSync(staleSeatKb, { recursive: true });
    fs.writeFileSync(path.join(staleSeatKb, 'LOCAL'), '1\n');
    fs.writeFileSync(path.join(staleSeatKb, 'server.json'), '{"stale":true}\n');
    const realKb = path.join(realHome, '.local', 'share', 'knowledge-mcp', 'v1.9.5');
    fs.mkdirSync(realKb, { recursive: true });
    fs.writeFileSync(path.join(realKb, 'LOCAL'), '1\n');
    fs.writeFileSync(path.join(realKb, 'server.json'), '{"real":true}\n');
    assert.equal(defaultHostKnowledgeConfig(seatEnv), path.join(realKb, 'server.json'));

    const imgDir = path.join(realHome, '.local', 'state', 'teharness', 'microvm-images');
    fs.mkdirSync(imgDir, { recursive: true });
    const dummy = Buffer.alloc(1024 * 1024 + 16, 0x42);
    fs.writeFileSync(path.join(imgDir, 'vmlinuz'), dummy);
    fs.writeFileSync(path.join(imgDir, 'initramfs-microvm.cpio.gz'), dummy);
    assert.equal(resolveMicroVmGuestImage(null, seatEnv).dir, imgDir);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test('23. Wave 20: probeAllDrivers honors >=8000ms cold-start floor for antigravity even when caller passes timeoutMs: 2500', async () => {
  const { probeAllDrivers } = await import('../server/lib/engine-drivers.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-w20-probe-'));
  try {
    const slowAgy = path.join(tmp, 'slow-agy');
    fs.writeFileSync(slowAgy, '#!/usr/bin/env node\nsetTimeout(() => { console.log("agy version 1.5.25"); process.exit(0); }, 2800);\n', { mode: 0o755 });
    const fastStub = path.join(tmp, 'fast-cli');
    fs.writeFileSync(fastStub, '#!/usr/bin/env node\nconsole.log("1.0.0");\n', { mode: 0o755 });
    const discovery = {
      results: {
        agy: { bin: 'agy', installed: true, location: slowAgy },
        claude: { bin: 'claude', installed: true, location: fastStub },
        codex: { bin: 'codex', installed: true, location: fastStub },
        grok: { bin: 'grok', installed: true, location: fastStub },
        gemini: { bin: 'gemini', installed: false, location: null },
      },
      launches: new Map([
        ['agy', { executable: slowAgy, prefix: [] }],
        ['claude', { executable: fastStub, prefix: [] }],
        ['codex', { executable: fastStub, prefix: [] }],
        ['grok', { executable: fastStub, prefix: [] }],
      ]),
    };
    const probes = await probeAllDrivers({ discovery, timeoutMs: 2500 });
    assert.equal(probes.antigravity?.healthy, true, 'antigravity must survive >2500ms cold start via >=8000ms floor');
    assert.equal(probes.antigravity?.version, '1.5.25');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test('24. Wave 20: Doctor inspectOpenTools parses JSON-stringified schedule DurationSeconds and Antigravity call_mcp_tool waits', async () => {
  const { createDoctorEngine } = await import('../server/lib/doctor-engine.mjs');
  let now = 1_700_000_000_000;
  const activeRuns = new Map();
  const cancelled = [];
  const state = {
    execMode: 'live-cli',
    doctorPolicy: {
      enabled: true,
      autoHeal: true,
      resumeStalledLeads: true,
      stallThresholdSec: 300,
      providerWaitTimeoutSec: 1200,
      openToolTimeoutSec: 1800,
    },
    leads: [
      {
        id: 'lead-agy-json-schedule',
        provider: 'antigravity',
        messages: [{
          role: 'assistant',
          toolEvents: [{
            id: 'agy:1',
            name: 'schedule',
            status: 'running',
            input: JSON.stringify({ DurationSeconds: 10800, Prompt: 'Scheduled 3h check' }),
          }],
        }],
      },
      {
        id: 'lead-agy-mcp-worker-wait',
        provider: 'antigravity',
        messages: [{
          role: 'assistant',
          toolEvents: [{
            id: 'agy:2',
            name: 'call_mcp_tool',
            status: 'running',
            input: JSON.stringify({
              ServerName: 'teharness-workers',
              ToolName: 'worker_start',
              Arguments: { task: 'Deep benchmark', wait: true, waitTimeoutMs: 1800000 },
            }),
          }],
        }],
      },
    ],
  };

  for (const id of ['lead-agy-json-schedule', 'lead-agy-mcp-worker-wait']) {
    const run = {
      driver: { id },
      provider: 'antigravity',
      startedAt: now,
      lastActivityAt: now,
      cancelled: false,
      settling: false,
      recovering: false,
      waitingForApproval: false,
      awaitingFirstOutput: false,
      providerWait: null,
      openTools: new Set([id]),
      refreshHeartbeat: async () => true,
      cancel: async (reason) => {
        run.cancelled = true;
        cancelled.push({ id, reason });
        activeRuns.delete(id);
        return { ok: true, resumed: true };
      },
    };
    activeRuns.set(id, run);
  }

  const doc = createDoctorEngine({
    getState: () => state,
    store: { getHealth: () => ({ healthy: true }) },
    teloginsStore: {
      getPublicSnapshot: () => ({
        detectedClis: { antigravity: { installed: true, healthy: true } },
        accounts: [{ id: 'tl-agy-1', provider: 'antigravity', enabled: true, state: 'healthy' }],
      }),
    },
    getActiveRuns: () => activeRuns,
    nowMs: () => now,
  });

  // Advance 2h15m (8100s): exceeds the old 7200s ceiling when JSON-stringified DurationSeconds:10800 was missed,
  // and exceeds the 1800s non-wait ceiling when call_mcp_tool worker_start(wait:true) wasn't recognized!
  // Wait: worker_start(wait:true) has 7200s explicit-wait ceiling, so check at 4000s first (both alive), then 8100s (schedule alive!).
  now += 4000 * 1000;
  let snap = await doc.runDiagnostics({ trigger: 'manual' });
  assert.equal(cancelled.length, 0, `Neither explicit wait should be cancelled at 4000s: ${JSON.stringify(cancelled)}`);
  const waits4000 = snap.checks.activeToolWaits;
  const schedWait = waits4000.find((w) => w.leadId === 'lead-agy-json-schedule');
  const mcpWait = waits4000.find((w) => w.leadId === 'lead-agy-mcp-worker-wait');
  assert.equal(schedWait?.isExplicitWait, true);
  assert.equal(schedWait?.ceilingSec, 11400, '10800s JSON schedule + 600s buffer = 11400s ceiling');
  assert.equal(mcpWait?.isExplicitWait, true);
  assert.equal(mcpWait?.ceilingSec, 7200, 'call_mcp_tool worker_start(wait:true) gets explicit-wait 7200s ceiling');

  // Advance to 8100s (2h15m): 3h JSON schedule must STILL be protected (< 11400s)!
  now += 4100 * 1000;
  await doc.runDiagnostics({ trigger: 'manual' });
  assert.equal(
    cancelled.some((c) => c.id === 'lead-agy-json-schedule'),
    false,
    '3h JSON-stringified schedule must not be killed at 2h15m',
  );
});

test('25. Wave 21: conversation-handoff preserves completed tool calls on textless interrupted AGY turns, operatorMcp honors opts.env exclusions, fleet-hooks pins compact hook to current/, and telogins_select_seat resolves effort-suffixed AGY models', async () => {
  const { buildConversationHandoff } = await import('../server/lib/conversation-handoff.mjs');
  const { operatorMcp } = await import('../server/lib/operator-mcp.mjs');
  const { buildCompactHookEntry, buildFleetHooksObject } = await import('../server/lib/fleet-hooks.mjs');
  const { createTeloginsMcpHandler } = await import('../server/lib/telogins-mcp.mjs');

  // 1. Textless Antigravity turn interrupted after running tool calls preserves ground-truth tool summary
  const handoff = buildConversationHandoff({
    id: 'lead-w21',
    name: 'AGY Router',
    branch: 'main',
    messages: [
      { role: 'user', text: 'Run checks and update router.mjs' },
      {
        role: 'assistant',
        provider: 'antigravity',
        text: 'The hub restarted during this turn (not completed). Queued to continue once.',
        toolEvents: [
          { id: 'agy:1', name: 'edit_file', status: 'done', input: '{"Path":"/repo/router.mjs"}' },
          { id: 'agy:2', name: 'run_command', status: 'done', input: '{"CommandLine":"npm test"}' },
          { id: 'agy:3', name: 'run_command', status: 'running', input: '{"CommandLine":"npm run lint"}' },
        ],
      },
    ],
  }, 'Antigravity', { maxTurns: 8, maxChars: 12000, includeMeta: true });
  assert.ok(handoff && handoff.includes('Completed 2 tool calls before interruption'), `Expected completed tool summary in handoff, got: ${handoff}`);
  assert.ok(handoff.includes('edit_file') && handoff.includes('run_command'));

  // 2. operatorMcp({ env }) honors opts.env.TEHARNESS_EXCLUDED_MCPS instead of ignoring opts.env
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-w21-'));
  try {
    const cfgPath = path.join(tmp, 'mcp.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
      mcpServers: {
        knowledge: { command: process.execPath, args: ['-e', ''] },
        tevault: { command: process.execPath, args: ['-e', ''] },
      },
    }));
    const filtered = operatorMcp({
      env: { TEHARNESS_MCP_CONFIG: cfgPath, TEHARNESS_EXCLUDED_MCPS: 'tevault' },
    });
    assert.deepEqual(filtered.stdio.map((s) => s.name), ['knowledge']);

    // 3. buildCompactHookEntry resolves /releases/<stamp>/server/lib/fleet-compact-hook.mjs -> /current/...
    const relHook = path.join(tmp, 'releases', '20261207T000930Z', 'server', 'lib', 'fleet-compact-hook.mjs');
    fs.mkdirSync(path.dirname(relHook), { recursive: true });
    fs.writeFileSync(relHook, '// compact stub\n');
    fs.symlinkSync(path.join(tmp, 'releases', '20261207T000930Z'), path.join(tmp, 'current'));
    const compactEntry = buildCompactHookEntry({ compactHookPath: relHook });
    assert.ok(
      compactEntry.hooks[0].command.includes(path.join(tmp, 'current', 'server', 'lib', 'fleet-compact-hook.mjs')),
      `Expected /current/ compact hook path, got: ${compactEntry.hooks[0].command}`,
    );
    const geminiHooks = buildFleetHooksObject({ provider: 'gemini' });
    assert.match(geminiHooks.PreToolUse[0].matcher, /call_mcp_tool/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }

  // 4. telogins_select_seat resolves effort-suffixed Antigravity model IDs against canonical presented models
  const mockStore = {
    presentAvailableModels: () => [
      { model: 'gemini-4-hydrogen', provider: 'antigravity', seatIds: ['tl-agy-biz'], selectedSeatId: 'tl-agy-biz', usingLastResort: false },
    ],
  };
  const callTelogins = createTeloginsMcpHandler(mockStore);
  const picked = await callTelogins('telogins_select_seat', { model: 'gemini-4-hydrogen-low', role: 'worker' });
  assert.equal(picked.ok, true);
  assert.equal(picked.model, 'gemini-4-hydrogen');
  assert.equal(picked.seatId, 'tl-agy-biz');
});

test('26. Wave 22: runtime-overlay normalizes agy/gemini provider aliases, merges hooks.agy/hooks.antigravity onto baseHooks, and real-savings-meter classifies argon & agy/gemini aliases', async () => {
  const { prepareRuntimeOverlayStatic, resetRuntimeOverlayCaches } = await import('../server/lib/runtime-overlay.mjs');
  const { resolveFrontierModelRates, FRONTIER_MODEL_RATES } = await import('../server/lib/real-savings-meter.mjs');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-w22-overlay-'));
  try {
    resetRuntimeOverlayCaches();
    const overlayFile = path.join(tmp, 'runtime-overlay.json');
    fs.writeFileSync(overlayFile, JSON.stringify({
      name: 'agy-overlay-parity',
      providers: ['agy', 'claude'],
      promptPrefix: 'Overlay active for AGY.',
      hooks: {
        agy: {
          PostToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: 'echo ok', timeout: 5 }] }],
        },
      },
      beforeTurn: [
        {
          id: 'gemini-scoped',
          providers: ['gemini'],
          command: [process.execPath, '-e', 'console.log("ok")'],
        },
      ],
    }));

    const baseAgyHooks = {
      PreToolUse: [{ matcher: 'call_mcp_tool', hooks: [{ type: 'command', command: 'echo pre', timeout: 5 }] }],
    };
    const prep = prepareRuntimeOverlayStatic({
      stateDir: tmp,
      explicitPath: overlayFile,
      context: { provider: 'antigravity', mode: 'ACT', leadId: 'lead-agy-1', isRemote: false },
      baseHooks: baseAgyHooks,
    });
    assert.equal(prep.active, true);
    assert.equal(prep.staticPromptPrefix, 'Overlay active for AGY.');
    assert.equal(prep.beforeTurn.length, 1, 'beforeTurn entry scoped to ["gemini"] must match context.provider="antigravity"');
    assert.equal(prep.hooks?.PreToolUse?.length, 1, 'baseHooks PreToolUse preserved');
    assert.equal(prep.hooks?.PostToolUse?.length, 1, 'overlay hooks.agy PostToolUse merged');

    // Remote turns still never receive hub-local hooks
    const remotePrep = prepareRuntimeOverlayStatic({
      stateDir: tmp,
      explicitPath: overlayFile,
      context: { provider: 'antigravity', mode: 'ACT', leadId: 'lead-agy-remote', isRemote: true },
      baseHooks: baseAgyHooks,
    });
    assert.equal(remotePrep.hooks?.PostToolUse, undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }

  assert.equal(resolveFrontierModelRates({ model: 'gemini-4-argon', provider: 'antigravity' }), FRONTIER_MODEL_RATES.fast);
  assert.equal(resolveFrontierModelRates({ model: 'gemini-pro-orchestrator-argon', provider: 'antigravity' }), FRONTIER_MODEL_RATES.fast);
  assert.equal(resolveFrontierModelRates(null, 'agy'), FRONTIER_MODEL_RATES.neon);
  assert.equal(resolveFrontierModelRates(null, 'gemini'), FRONTIER_MODEL_RATES.neon);
});

test('27. Wave 23: buildRemoteCliCommand exports TEHARNESS_REAL_HOME="$HOME" before overriding remote HOME, expands ~/ XDG/Gemini vars, and desktopProcessEnv unwraps isolated seat HOME/XDG', async () => {
  const { buildRemoteCliCommand } = await import('../server/lib/remote-shell.mjs');
  const { desktopProcessEnv, chooseAppLauncher } = await import('../server/lib/app-launcher.mjs');

  const cmd = buildRemoteCliCommand({
    cwd: '~/Work/project',
    env: {
      HOME: '~/.local/share/teharness/homes/gemini/seat-a',
      XDG_CONFIG_HOME: '~/.config-alt',
    },
    command: 'agy',
    args: ['--print', '--output-format', 'stream-json'],
  });
  assert.match(cmd, /^PATH=/, 'Remote CLI command must still begin with PATH= fallback');
  assert.ok(
    cmd.includes('export TEHARNESS_REAL_HOME="$HOME"'),
    `Expected TEHARNESS_REAL_HOME="$HOME" export before env HOME=... override, got: ${cmd}`,
  );
  assert.ok(cmd.includes('HOME="$HOME"/\'.local/share/teharness/homes/gemini/seat-a\''));
  assert.ok(cmd.includes('XDG_CONFIG_HOME="$HOME"/\'.config-alt\''));

  const seatEnv = {
    HOME: '/tmp/real/.local/share/teharness/homes/gemini/seat-b',
    TEHARNESS_REAL_HOME: '/tmp/real',
    XDG_CONFIG_HOME: '/tmp/real/.local/share/teharness/homes/gemini/seat-b/.config',
    XDG_CACHE_HOME: '/tmp/real/.local/share/teharness/homes/gemini/seat-b/.cache',
    DISPLAY: ':0',
  };
  const deskEnv = desktopProcessEnv(seatEnv);
  assert.equal(deskEnv.HOME, '/tmp/real');
  assert.equal(deskEnv.XDG_CONFIG_HOME, undefined);
  assert.equal(deskEnv.XDG_CACHE_HOME, undefined);

  const macChoice = chooseAppLauncher('http://127.0.0.1:45280/', {
    platform: 'darwin',
    env: seatEnv,
    onPath: () => null,
    exists: (p) => p === '/tmp/real/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    gjsWebKit: () => false,
  });
  assert.equal(macChoice.kind, 'chromium-app');
  assert.equal(macChoice.command, '/tmp/real/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
});

test('28. Wave 24: createPsActivitySampler traverses >32 descendant PIDs so Antigravity MCP server trees never starve tool subprocess CPU ticks', async () => {
  const { createPsActivitySampler, MAX_SAMPLED_TREE_PIDS } = await import('../server/lib/process-cpu.mjs');
  assert.ok(MAX_SAMPLED_TREE_PIDS >= 256);

  // Build synthetic ps output: root PID 100 -> 40 idle MCP shims/servers (101..140, 0:00.00) -> active test runner PID 141 (0:12.50 = 1250 ticks)
  const lines = ['  100     1 S 00:01.00 Sun Dec  6 16:00:00 2026'];
  for (let p = 101; p <= 140; p += 1) {
    lines.push(`  ${p}   100 S 00:00.00 Sun Dec  6 16:00:00 2026`);
  }
  lines.push('  141   140 R 00:12.50 Sun Dec  6 16:00:01 2026');
  const sample = createPsActivitySampler(async () => lines.join('\n'));
  const res = await sample(100);
  assert.equal(res?.hasLiveChildren, true);
  assert.equal(res?.cpuTicks, 100 + 1250, 'Active grandchild PID 141 past 40 MCP siblings must be counted in cpuTicks');
});

test('29. Wave 25: connect-hub devices() normalizes relay probe.clis object to string[] for Antigravity UI/Fleet visibility and connect-relay discovers Windows %LOCALAPPDATA%\\agy\\bin\\agy.cmd', async () => {
  const { createConnectHub } = await import('../server/lib/connect-hub.mjs');
  const { createMachineBridge } = await import('../server/lib/connect-relay.mjs');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-w25-connect-'));
  try {
    // 1. connect-hub normalizes probe.clis object -> string[] while preserving clisMap
    fs.writeFileSync(path.join(tmp, 'device.json'), JSON.stringify({
      pairId: 'pair-' + '1'.repeat(32),
      deviceId: 'dev-' + '1'.repeat(24),
      deviceToken: 'dt_' + 'a'.repeat(44),
      accountId: 'acc-w25',
    }), { mode: 0o600 });
    const fakeHost = {
      self: { relayUrl: 'wss://relay.example.test/v1/rendezvous' },
      async start() {},
      async stop() {},
      async refreshPeers() {},
      peers: () => [{ relayPairId: 'pair-relay-agy', peerDeviceId: 'dev-relay-1', state: 'connected' }],
      async probe() {
        return {
          name: 'Relay Workstation',
          allowWork: true,
          platform: 'win32',
          clis: { agy: true, codex: true, grok: false, claude: false },
          reverseMcpCapabilities: { gemini: true },
        };
      },
    };
    const hub = createConnectHub({
      stateDir: tmp,
      getConnectConfig: () => ({ enabled: true, mode: 'managed' }),
      hostFactory: () => fakeHost,
    });
    await hub.sync();
    const devs = await hub.devices();
    assert.equal(Array.isArray(devs[0]?.clis), true, 'connect-hub devices().clis must be Array<string>');
    assert.deepEqual(devs[0].clis.sort(), ['agy', 'codex']);
    assert.deepEqual(devs[0].clisMap, { agy: true, codex: true, grok: false, claude: false });
    await hub.stop();

    // 2. createMachineBridge discovers Windows %LOCALAPPDATA%\agy\bin\agy.cmd even when PATH is empty, and unwraps isolated seat HOME
    const localApp = path.join(tmp, 'LocalAppData');
    const agyBinDir = path.join(localApp, 'agy', 'bin');
    fs.mkdirSync(agyBinDir, { recursive: true });
    fs.writeFileSync(path.join(agyBinDir, 'agy.cmd'), '@echo off\r\n');
    const bridge = createMachineBridge({
      allowWork: false,
      name: 'WinBox',
      platform: 'win32',
      env: {
        PATH: '',
        LOCALAPPDATA: localApp,
        HOME: path.join(tmp, 'real', '.local', 'share', 'teharness', 'homes', 'gemini', 'seat-1'),
        TEHARNESS_REAL_HOME: path.join(tmp, 'real'),
      },
    });
    const probe = await (await bridge.fetch('/teharness/v1/probe')).json();
    assert.equal(probe.clis.agy, true, 'Windows %LOCALAPPDATA%\\agy\\bin\\agy.cmd must be detected by connect-relay probe');
    assert.equal(probe.home, path.join(tmp, 'real'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test('Wave 26: parseSchedulerOutcome honors Antigravity native schedule tool calls while ignoring elapsed mid-turn timers', async () => {
  const { parseSchedulerOutcome, extractToolSchedulerWake } = await import('../server/lib/goal-loop.mjs');
  const nowMs = Date.parse('2026-12-07T01:30:00.000Z');

  // 1. Live JSON-stringified schedule toolEvent with DurationSeconds (started 1s ago)
  const jsonWake = parseSchedulerOutcome('Completed Wave 1 checks; waiting 5m for soak.', nowMs, {
    minWakeMs: 1000,
    toolEvents: [
      { id: 't1', name: 'run_command', status: 'done', startedAt: nowMs - 8000, input: '{"CommandLine":"npm test"}' },
      { id: 't2', name: 'schedule', status: 'done', startedAt: nowMs - 1000, input: JSON.stringify({ DurationSeconds: 300, Prompt: 'Verify soak health' }) },
      { id: 't3', name: 'update_steps', status: 'done', startedAt: nowMs - 500, input: '{"steps":[]}' },
    ],
  });
  assert.equal(jsonWake.outcome, 'wake');
  assert.equal(jsonWake.reason, 'Verify soak health');
  assert.equal(jsonWake.wakeDelayMs, 299_000);
  assert.equal(jsonWake.wakeAtMs, nowMs + 299_000);

  // 2. Connect-truncated 240-char JSON input string recovers DurationSeconds and Prompt cleanly
  const longPrompt = 'Check long-running remote evaluation job and verify metrics '.repeat(6);
  const truncatedJson = JSON.stringify({ DurationSeconds: 180, Prompt: longPrompt }).slice(0, 240);
  const truncWake = extractToolSchedulerWake([
    { id: 'c1', name: 'schedule', status: 'done', startedAt: nowMs - 500, input: truncatedJson },
  ], nowMs, { minWakeMs: 1000 });
  assert.equal(truncWake?.ok, true);
  assert.equal(truncWake?.delayMs, 179_500);
  assert.ok(truncWake?.note?.startsWith('Check long-running remote evaluation job'));

  // 3. CronExpression tool call schedules next cron boundary
  const cronWake = parseSchedulerOutcome('Armed recurring check.', nowMs, {
    minWakeMs: 1000,
    toolEvents: [
      { id: 'cr1', name: 'schedule', status: 'done', startedAt: nowMs - 200, input: { CronExpression: '*/15 * * * *', Prompt: 'Quarter-hour sweep' } },
    ],
  });
  assert.equal(cronWake.outcome, 'wake');
  assert.equal(cronWake.reason, 'Quarter-hour sweep');
  assert.equal(cronWake.wakeAtIso, '2026-12-07T01:45:00.000Z');

  // 4. Already-elapsed mid-turn one-shot timer (startedAt + DurationSeconds <= nowMs) is NOT reused
  const elapsedWake = parseSchedulerOutcome('Finished post-timer check without re-arming.', nowMs, {
    minWakeMs: 1000,
    toolEvents: [
      { id: 'el1', name: 'schedule', status: 'done', startedAt: nowMs - 310_000, input: JSON.stringify({ DurationSeconds: 300, Prompt: 'Old timer' }) },
      { id: 'el2', name: 'run_command', status: 'done', startedAt: nowMs - 5000, input: '{"CommandLine":"curl /health"}' },
    ],
  });
  assert.equal(elapsedWake.outcome, null, 'elapsed mid-turn schedule timer must not suppress wake demand');

  // 5. Explicit SCHEDULER_DONE marker always overrides any schedule toolEvent
  const doneOverride = parseSchedulerOutcome('All done!\n<!-- SCHEDULER_DONE -->', nowMs, {
    minWakeMs: 1000,
    toolEvents: [
      { id: 'd1', name: 'schedule', status: 'done', startedAt: nowMs - 500, input: { DurationSeconds: 300, Prompt: 'Unused' } },
    ],
  });
  assert.equal(doneOverride.outcome, 'done');
});

test('Wave 26: Hub /scheduler honors Antigravity native schedule tool without demand retry and adds +30s print-timeout grace', async (t) => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const { createHarnessServer } = await import('../server/teharness-server.mjs');
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-w26-sched-'));
  let agyTurn = 0;
  const seenLaunchArgs = [];
  const seenPrompts = [];

  const spawnImpl = (cmd, args) => {
    const proc = new EventEmitter();
    proc.pid = 77000 + seenLaunchArgs.length;
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.exitCode = null;
    proc.kill = () => {
      proc.exitCode = 0;
      setImmediate(() => proc.emit('close', 0, null));
      return true;
    };
    if (cmd === 'agy') seenLaunchArgs.push([...args]);
    let buf = '';
    proc.stdin.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl = buf.indexOf('\n');
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        nl = buf.indexOf('\n');
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (cmd === 'agy' && msg?.event === 'user') {
          agyTurn += 1;
          const prompt = msg.message?.content?.[0]?.text || '';
          seenPrompts.push(prompt);
          const convId = 'agy-sched-w26';
          proc.stdout.write(JSON.stringify({ event: 'init', conversation_id: convId, init: { model: 'gemini-4-neon' } }) + '\n');
          if (agyTurn === 1) {
            // Turn 1: calls native `schedule` tool and omits <!-- SCHEDULER_WAKE --> in prose
            proc.stdout.write(JSON.stringify({
              event: 'step_update',
              step_update: {
                conversation_id: convId,
                step_index: 1,
                state: 'ACTIVE',
                step_type: 'tool',
                tool_name: 'schedule',
                tool_info: { name: 'schedule', parameters: { DurationSeconds: 1, Prompt: 'Check build artifacts' } },
              },
            }) + '\n');
            proc.stdout.write(JSON.stringify({
              event: 'step_update',
              step_update: {
                conversation_id: convId,
                step_index: 1,
                state: 'DONE',
                step_type: 'tool',
                tool_name: 'schedule',
                tool_info: { name: 'schedule', output: 'Scheduled timer in 1s.' },
              },
            }) + '\n');
            const text = 'Launched build; waiting for artifacts via native schedule.';
            proc.stdout.write(JSON.stringify({
              event: 'step_update',
              step_update: { conversation_id: convId, step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: text },
            }) + '\n');
            proc.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: text } }) + '\n');
          } else {
            const text = 'Artifacts verified cleanly.\n<!-- SCHEDULER_DONE -->';
            proc.stdout.write(JSON.stringify({
              event: 'step_update',
              step_update: { conversation_id: convId, step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: text },
            }) + '\n');
            proc.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: text } }) + '\n');
          }
          proc.exitCode = 0;
          setImmediate(() => proc.emit('close', 0, null));
        }
      }
    });
    return proc;
  };

  const srv = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    execMode: 'live-cli',
    turnTimeoutSec: 120,
    minSchedulerWakeMs: 80,
    schedulerSweepIntervalMs: 50,
    probeVersionsOnStart: false,
    detectCliOnPath: (bin) => ({ bin, installed: true, location: `/fixture/${bin}` }),
    readResources: () => ({ ok: true, memAvailableBytes: 8e9, memTotalBytes: 16e9, cpuBusyPercent: 10, load1m: 0.5, cores: 8 }),
    spawnImpl,
  });
  t.after(async () => {
    await srv.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  });
  const { url } = await srv.listen();
  const req = async (p, method = 'GET', body = null) => {
    const r = await fetch(`${url}${p}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, data: await r.json() };
  };

  const spawned = await req('/api/leads', 'POST', { name: 'Agy Sched Lead', provider: 'antigravity', workspace: stateDir });
  assert.equal(spawned.status, 201);
  const leadId = spawned.data.lead.id;

  const started = await req(`/api/leads/${leadId}/message`, 'POST', { text: '/scheduler Verify build pipeline' });
  assert.equal(started.status, 200);

  // Wait for Turn 2 scheduled wake to complete
  const deadline = Date.now() + 8000;
  let sched = null;
  while (Date.now() < deadline) {
    sched = (await req(`/api/leads/${leadId}/scheduler`)).data.scheduler;
    if (sched?.status === 'completed') break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(sched?.status, 'completed', `Expected scheduler completed, got ${JSON.stringify(sched)}`);
  assert.equal(sched?.turnsCompleted, 2);
  assert.equal(agyTurn, 2, 'Must complete in 2 turns without firing an extra scheduler-demand retry turn');
  assert.equal(seenPrompts.some((p) => p.includes('Wake-Up Required')), false, 'Must NOT fire scheduler-demand when native schedule tool was called');
  assert.match(seenPrompts[1] || '', /Check build artifacts/, 'Turn 2 wake prompt must carry the native schedule Prompt note');

  // Verify agy --print-timeout received the +30s grace margin beyond turnTimeoutSec (120s -> 150s)
  const ptIdx = seenLaunchArgs[0]?.indexOf('--print-timeout') ?? -1;
  assert.ok(ptIdx >= 0, 'agy launch args must include --print-timeout');
  assert.equal(seenLaunchArgs[0][ptIdx + 1], '150s', 'agy --print-timeout must include +30s grace beyond turnTimeoutSec=120');
});

test('Wave 27: local-command fences explicit empty PATH from host system/realHome dirs while preserving isolated-seat realHome fallback on normal PATH, and web/app.js maps gemini CLI accounts cleanly', async () => {
  const { platformCliFallbackCandidates } = await import('../server/lib/local-command.mjs');
  const tmpEmptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-w27-empty-'));
  try {
    // 1. Explicit empty PATH="" with empty HOME does NOT escape to host /usr/local/bin, /opt, /usr/share, or /Applications
    for (const plat of ['linux', 'darwin']) {
      for (const bin of ['agy', 'claude', 'codex', 'grok', 'gemini']) {
        const cands = platformCliFallbackCandidates(bin, { PATH: '', HOME: tmpEmptyHome }, { platform: plat });
        const paths = cands.map((c) => c.executable);
        assert.equal(
          paths.some((p) => p.startsWith('/usr/') || p.startsWith('/opt/') || p.startsWith('/Applications/')),
          false,
          `${plat}/${bin} with explicit empty PATH="" must not escape to host system dirs: ${paths.join(', ')}`,
        );
      }
    }

    // 2. Normal system PATH (/usr/bin:/bin) inside an isolated Antigravity seat HOME under realHome STILL discovers realHome/.local/bin/agy
    const realHome = os.userInfo().homedir;
    if (realHome && process.platform === 'linux') {
      const seatHome = path.join(realHome, '.local', 'share', 'teharness', 'homes', 'gemini', 'seat-w27-test');
      const seatCands = platformCliFallbackCandidates('agy', { PATH: '/usr/bin:/bin', HOME: seatHome }, { platform: 'linux' });
      assert.equal(
        seatCands.some((c) => c.executable === path.join(realHome, '.local', 'bin', 'agy')),
        true,
        'Isolated Antigravity seat HOME on normal system PATH must still include realHome/.local/bin/agy',
      );
      // Non-seat arbitrary subdirectory under realHome must NOT trigger nestedHostRealHome
      const nonSeatSub = path.join(realHome, 'tmp-not-a-seat-w27');
      const nonSeatCands = platformCliFallbackCandidates('agy', { PATH: '/usr/bin:/bin', HOME: nonSeatSub }, { platform: 'linux' });
      assert.equal(
        nonSeatCands.some((c) => c.executable === path.join(realHome, '.local', 'bin', 'agy')),
        false,
        'Non-seat directory under realHome must not escape to realHome/.local/bin',
      );
    }

    // 3. web/app.js providerMetaFromId maps gemini CLI accounts to local-cli gemini/antigravity rather than teci byok-api
    const appSrc = fs.readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
    const fnMatch = appSrc.match(/function providerMetaFromId\(rawId\)\s*\{[\s\S]*?\n\}/);
    assert.ok(fnMatch, 'providerMetaFromId must exist in web/app.js');
    const fn = new Function('rawId', `${fnMatch[0]}\nreturn providerMetaFromId(rawId);`);
    assert.equal(fn('gemini').provider, 'gemini');
    assert.equal(fn('gemini').cli, 'gemini');
    assert.equal(fn('agy').provider, 'antigravity');
  } finally {
    fs.rmSync(tmpEmptyHome, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test('Wave 28: Connect lead & worker tool progress tracks >40 sliding-window tool calls without freezing toolCallCount at MAX_TOOL_EVENTS', async (t) => {
  const http = await import('node:http');
  const { createHarnessServer } = await import('../server/teharness-server.mjs');
  const { healthyResources } = await import('./fixture-resources.mjs');
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-w28-connect-tools-'));
  const peerPair = 'pair-' + '8'.repeat(32);
  let inspectCount = 0;

  const broker = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/device/call') {
        const body = raw ? JSON.parse(raw) : {};
        if (body.op === 'status') {
          res.end(JSON.stringify({
            ok: true,
            value: {
              computers: [{
                pairId: peerPair, name: 'WinWorkstationW28', state: 'connected',
                folder: 'C:\\Work', platform: 'win32', allowWorkers: true, workAllowed: true,
                clis: ['agy', 'codex'],
              }],
            },
          }));
          return;
        }
        if (body.op === 'probe') {
          res.end(JSON.stringify({
            ok: true,
            value: {
              platform: 'win32', arch: 'x64',
              cliCapabilities: { gemini: true, codex: true, claude: false },
              reverseMcpCapabilities: { gemini: true },
              resources: { cpuCount: 16, cpuBusyPercent: 8, totalMemBytes: 32e9, availMemBytes: 24e9, freeDiskBytes: 200e9 },
            },
          }));
          return;
        }
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise((r) => broker.listen(0, '127.0.0.1', r));
  const tokenFile = path.join(stateDir, 'connect.token');
  fs.writeFileSync(tokenFile, 'tok-wave28', { mode: 0o600 });

  const directTransport = {
    async call(_pairId, action) {
      if (action === 'submit') {
        return { contract: { contractId: 'ct-w28-50tools', status: 'in_progress', revision: 1 } };
      }
      if (action === 'inspect') {
        inspectCount += 1;
        // Simulate TEConnect 2.1.38 24-event sliding window across 52 tool calls (exceeding MAX_TOOL_EVENTS = 40)
        if (inspectCount <= 3) {
          const endIdx = inspectCount === 1 ? 20 : (inspectCount === 2 ? 42 : 52);
          const startIdx = Math.max(1, endIdx - 23);
          const windowEvents = [];
          for (let k = startIdx; k <= endIdx; k += 1) {
            windowEvents.push({
              id: `conv-w28:${k}`,
              name: 'run_command',
              input: `{"CommandLine":"step ${k}"}`,
              status: k === endIdx ? 'running' : 'done',
              startedAt: Date.now() - 100,
            });
          }
          return {
            contract: {
              contractId: 'ct-w28-50tools',
              status: 'in_progress',
              revision: 1,
              execution: {
                sessionId: 'conv-w28',
                progress: { sessionId: 'conv-w28', toolEvents: windowEvents },
              },
            },
          };
        }
        return {
          contract: {
            contractId: 'ct-w28-50tools',
            status: 'completed',
            revision: 2,
            execution: { sessionId: 'conv-w28' },
            reportedOutcome: { items: [{ text: 'Finished all 52 tool steps.' }] },
          },
        };
      }
      return { ok: true };
    },
  };

  const srv = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    tesiProfile: null,
    execMode: 'live-cli',
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    remoteKnowledgePolicy: 'notice',
    operatorAuth: 'transition',
    probeVersionsOnStart: false,
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'agy', healthy: true }),
    readResources: healthyResources,
    sampleResources: () => ({ availableBytes: 16e9, totalBytes: 32e9, load1m: 0.5, cores: 16, cpuBusyPercent: 5.0 }),
    directConnectWorkTransport: directTransport,
    connectConfig: {
      workspaceId: 'ws-w28',
      workspaceIds: ['ws-w28'],
      brokerUrl: `http://127.0.0.1:${broker.address().port}`,
      tokenFile,
    },
  });
  t.after(async () => {
    await srv.close();
    broker.closeAllConnections?.();
    await new Promise((r) => broker.close(r));
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  });
  const { url } = await srv.listen();
  const req = async (p, method = 'GET', body = null) => {
    const r = await fetch(`${url}${p}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, data: await r.json() };
  };

  await req('/api/computers/resources?refresh=1');
  await req('/api/workspaces', 'POST', {
    action: 'upsert', id: 'ws-w28', name: 'W28 Multi', path: stateDir, computerId: 'local',
    computers: [{ computerId: 'local', allowWorkers: true }, { computerId: peerPair, allowWorkers: true }],
    folders: [{ computerId: 'local', path: stateDir }, { computerId: peerPair, path: 'C:\\Work' }],
    knowledgeMode: 'isolated',
  });

  const spawned = await req('/api/leads', 'POST', {
    name: 'Connect 52-Tool Lead',
    provider: 'antigravity',
    workspaceId: 'ws-w28',
    computerId: peerPair,
    workspace: 'C:\\Work',
  });
  assert.equal(spawned.status, 201);
  const leadId = spawned.data.lead.id;

  const sent = await req(`/api/leads/${leadId}/message`, 'POST', { text: 'Run 52 tool steps' });
  assert.equal(sent.status, 200);

  const deadline = Date.now() + 8000;
  let lead = null;
  while (Date.now() < deadline) {
    lead = (await req(`/api/leads/${leadId}`)).data.lead;
    if (lead?.status === 'ready' && lead.messages?.some((m) => m.role === 'assistant' && !m.streaming)) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const asst = lead.messages.findLast((m) => m.role === 'assistant');
  assert.equal(asst?.toolEvents?.length, 40, 'kept toolEvents list stays bounded at MAX_TOOL_EVENTS=40');
  assert.equal(asst?.toolCallCount, 52, 'toolCallCount must reach full 52 count instead of freezing near 40');
  const wLog = lead.workers?.[lead.workers.length - 1]?.logs || [];
  assert.ok(wLog.some((l) => l.startsWith('[tool] run_command')), 'Connect lead worker logs must record [tool] entries');
});

test('Wave 29: Fleet runtime discovery.js mirrors empty-PATH hermeticity & isolated-seat realHome fallback, and TE Orch normalizes agy/gemini aliases across installedVendors & TELogins rows', async () => {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const fleetDiscovery = require('../server/vendor/fleet/runtime/src/lib/agents/discovery.js');
  const { createLeadOrchestrator } = await import('../server/lib/te-orch/index.mjs');
  const { resolveProviderModel } = await import('../server/teharness-server.mjs');

  // 1. Fleet discovery.js explicit empty PATH="" stays hermetic (does not escape to /usr/local/bin or /opt)
  const tmpEmpty = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-w29-fleet-disc-'));
  try {
    for (const bin of ['agy', 'claude', 'codex', 'grok', 'gemini']) {
      assert.equal(fleetDiscovery.findOnPath(bin, { PATH: '', HOME: tmpEmpty }, { platform: 'linux' }), null);
    }
    const realHome = os.userInfo().homedir;
    if (realHome && process.platform === 'linux' && fs.existsSync(path.join(realHome, '.local', 'bin', 'agy'))) {
      const seatHome = path.join(realHome, '.local', 'share', 'teharness', 'homes', 'gemini', 'seat-w29');
      assert.equal(
        fleetDiscovery.findOnPath('agy', { PATH: '/nonexistent-bin', HOME: seatHome }, { platform: 'linux', optDirs: [tmpEmpty], usrShareDirs: [tmpEmpty], systemBinDirs: [tmpEmpty] }),
        path.join(realHome, '.local', 'bin', 'agy'),
      );
    }
  } finally {
    fs.rmSync(tmpEmpty, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }

  // 2. TE Orch createLeadOrchestrator normalizes agy/gemini across Array, Set, Object installedVendors & TELogins rows
  const fakeTelogins = {
    presentAvailableModels: () => [
      { provider: 'gemini', model: 'gemini-4-neon-xhigh' },
      { provider: 'agy', model: 'gemini-4-hydrogen-low' },
    ],
    providerPriority: () => ['antigravity', 'codex'],
    getApiUrl: () => '',
    getEffectiveApiKey: () => '',
  };
  for (const override of [['agy'], new Set(['gemini']), { gemini: true }]) {
    const orch = createLeadOrchestrator({
      teloginsStore: fakeTelogins,
      resolveModel: resolveProviderModel,
      installedVendors: () => override,
    });
    const avail = orch.available('pair-test');
    assert.equal(avail.length, 2, `Expected 2 normalized antigravity models for installedVendors=${JSON.stringify([...(override instanceof Set ? override : (Array.isArray(override) ? override : Object.keys(override)))])}`);
    assert.equal(avail[0].provider, 'antigravity');
    assert.equal(avail[0].model, 'gemini-4-neon');
    assert.equal(avail[1].provider, 'antigravity');
    assert.equal(avail[1].model, 'gemini-4-hydrogen');
  }
});

test('Wave 30: Antigravity driver, remote SSH command, and native-commands probe strip cross-seat XDG_*_HOME and normalize agy/gemini aliases', async () => {
  const { buildRemoteCliCommand } = await import('../server/lib/remote-shell.mjs');
  const { createNativeCommandsRegistry, probeAgyCommands, TEHARNESS_OWNED_COMMANDS } = await import('../server/lib/native-commands.mjs');

  const seatA = '/tmp/teharness-seat-test/.local/share/teharness/homes/gemini/seat-a';
  const seatB = '/tmp/teharness-seat-test/.local/share/teharness/homes/gemini/seat-b';
  const spec = buildDriverLaunchSpec('antigravity', {
    accountHome: seatB,
    env: {
      HOME: seatA,
      TEHARNESS_REAL_HOME: '/tmp/teharness-seat-test',
      XDG_CONFIG_HOME: `${seatA}/.config`,
      XDG_CACHE_HOME: `${seatA}/.cache`,
      XDG_DATA_HOME: `${seatA}/.local/share`,
      XDG_STATE_HOME: `${seatB}/.local/state`,
      PATH: '/usr/bin:/bin',
    },
  });
  assert.equal(spec.env.HOME, seatB);
  assert.equal(spec.env.XDG_CONFIG_HOME, undefined, 'cross-seat XDG_CONFIG_HOME stripped');
  assert.equal(spec.env.XDG_CACHE_HOME, undefined, 'cross-seat XDG_CACHE_HOME stripped');
  assert.equal(spec.env.XDG_DATA_HOME, undefined, 'cross-seat XDG_DATA_HOME stripped');
  assert.equal(spec.env.XDG_STATE_HOME, `${seatB}/.local/state`, 'same-seat XDG_STATE_HOME preserved');

  const remoteCmd = buildRemoteCliCommand({
    cwd: '~/Work',
    env: { HOME: '~/.local/share/teharness/homes/gemini/seat-b', AGY_CLI_DISABLE_AUTO_UPDATE: '1' },
    command: 'agy',
    args: ['--version'],
  });
  assert.match(remoteCmd, /-u XDG_CONFIG_HOME/);
  assert.match(remoteCmd, /-u XDG_DATA_HOME/);
  assert.match(remoteCmd, /-u XDG_STATE_HOME/);

  assert.equal(TEHARNESS_OWNED_COMMANDS.has('/scheduler'), true);
  const reg = createNativeCommandsRegistry({ isProviderInstalled: () => false });
  assert.ok(reg.getCommands('agy').some((c) => c.cmd === '/swarm'), 'getCommands("agy") resolves antigravity commands');
  assert.ok(reg.getCommands('gemini').some((c) => c.cmd === '/swarm'), 'getCommands("gemini") resolves antigravity commands');
  assert.equal(reg.resolveForProvider('gemini', '/swarm audit code')?.known, true);
  assert.ok(Array.isArray(reg.getSnapshot('agy').providers.antigravity));

  let capturedEnv = null;
  await probeAgyCommands({
    cwd: os.tmpdir(),
    profileDir: seatB,
    env: {
      HOME: seatA,
      TEHARNESS_REAL_HOME: '/tmp/teharness-seat-test',
      XDG_CONFIG_HOME: `${seatA}/.config`,
      XDG_DATA_HOME: `${seatA}/.local/share`,
      PATH: '/usr/bin:/bin',
    },
    timeoutMs: 150,
    spawnImpl: (_cmd, _args, spawnOpts) => {
      capturedEnv = spawnOpts?.env || null;
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stdin = new PassThrough();
      setImmediate(() => child.emit('close', 0));
      return child;
    },
  });
  assert.ok(capturedEnv, 'probeAgyCommands invoked spawn');
  assert.equal(capturedEnv.HOME, seatB);
  assert.equal(capturedEnv.XDG_CONFIG_HOME, undefined);
  assert.equal(capturedEnv.XDG_DATA_HOME, undefined);
});

test('Wave 30: unpinned dispatch-worker on CPU-blocked remote lead host spills to idle Connect peer while explicit cross-computer remote stays pinned', async () => {
  const http = await import('node:http');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teh-w30-spill-'));
  const tokenFile = path.join(tmpDir, 'bridge.token');
  fs.writeFileSync(tokenFile, 'tok-w30', { mode: 0o600 });
  const pairWin = 'pair-w3000000000000000000000000000001';
  const pairLin = 'pair-w3000000000000000000000000000002';
  const submitted = [];

  const mockComputers = [
    { pairId: pairWin, computerId: 'dev-win', name: 'WIN-IDLE', platform: 'win32', state: 'connected', allowWorkers: true, workAllowed: true, folder: 'C:\\Work', clis: ['claude', 'agy'] },
    { pairId: pairLin, computerId: 'dev-lin', name: 'LIN-BUSY', platform: 'linux', state: 'connected', allowWorkers: true, workAllowed: true, folder: '/srv/lin', clis: ['claude', 'agy'] },
  ];
  const probeByPair = {
    [pairWin]: {
      platform: 'win32',
      arch: 'x64',
      cliCapabilities: { claude: true, gemini: true },
      resources: { totalMemBytes: 32e9, availMemBytes: 24e9, cpuCount: 16, cpuBusyPercent: 4.0, load1m: 0.3, freeDiskBytes: 200e9 },
    },
    [pairLin]: {
      platform: 'linux',
      arch: 'x64',
      cliCapabilities: { claude: true, gemini: true },
      resources: { totalMemBytes: 32e9, availMemBytes: 20e9, cpuCount: 8, cpuBusyPercent: 92.0, load1m: 7.4, freeDiskBytes: 200e9 },
    },
  };

  const broker = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = {};
      try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; } catch {}
      res.setHeader('content-type', 'application/json');
      const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
      if (pathname === '/v1/device/call' && body.op === 'probe') {
        const probe = probeByPair[body.pairId];
        res.end(JSON.stringify(probe ? { ok: true, value: probe } : { ok: false, error: 'viewer_only' }));
        return;
      }
      res.end(JSON.stringify({ ok: true, value: { computers: mockComputers } }));
    });
  });
  await new Promise((r) => broker.listen(0, '127.0.0.1', r));
  const brokerUrl = `http://127.0.0.1:${broker.address().port}`;

  let hub = null;
  try {
    hub = createHarnessServer({
      host: '127.0.0.1',
      port: 0,
      stateDir: tmpDir,
      execMode: 'live-cli',
      enableFleetHub: false,
      disableExternalPasskeyRelay: true,
      connectConfig: { brokerUrl, tokenFile },
      tesiProfile: null,
      sampleResources: () => ({ availableBytes: 16e9, totalBytes: 32e9, load1m: 12.0, cores: 16, cpuBusyPercent: 90.0 }),
      probeRemoteResources: async () => ({ availableBytes: 16e9, totalBytes: 32e9, load1m: 7.2, cores: 8, cpuBusyPercent: 91.0 }),
      directConnectWorkTransport: {
        async call(pairId, method, args) {
          if (method === 'submit') {
            submitted.push({ pairId, args });
            return { contractId: `fc_w30_${submitted.length}`, status: 'running', revision: 1 };
          }
          if (method === 'inspect') {
            return {
              contractId: args?.contractId || 'fc_w30_1',
              status: 'completed',
              revision: 2,
              summary: 'Spill verified on WIN-IDLE',
              tasks: [{ id: 't1', status: 'completed', output: 'WIN_IDLE_OK' }],
            };
          }
          if (method === 'cancel') return { status: 'cancelled' };
          return {};
        },
      },
    });
    const { url } = await hub.listen();
    const post = async (p, b) => {
      const r = await fetch(`${url}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: url }, body: JSON.stringify(b) });
      return { status: r.status, json: await r.json() };
    };
    const get = async (p) => ({ json: await (await fetch(`${url}${p}`, { headers: { origin: url } })).json() });

    await post('/api/settings', { fleetMode: 'normal', automaticComputeManagement: true, maxCpuPercent: 60 });
    await get('/api/computers/resources?refresh=1');
    await post('/api/computers', { action: 'upsert', name: 'SSH-LIN', sshTarget: 'ssh-lin.invalid' });
    await post('/api/workspaces', {
      action: 'upsert',
      id: 'ws-w30',
      name: 'W30 Shared',
      computerId: 'local',
      path: tmpDir,
      computers: [
        { computerId: 'local', allowWorkers: true },
        { computerId: pairWin, allowWorkers: true },
        { computerId: pairLin, allowWorkers: true },
        { computerId: 'ssh-lin', allowWorkers: true },
      ],
      folders: [
        { computerId: 'local', path: tmpDir },
        { computerId: pairWin, path: 'C:\\Work' },
        { computerId: pairLin, path: '/srv/lin' },
      ],
    });

    const leadSsh = await post('/api/leads', {
      name: 'Remote SSH Lead',
      provider: 'antigravity',
      workspaceId: 'ws-w30',
      computerId: 'ssh-lin',
      workspace: '/srv/lin',
    });
    assert.equal(leadSsh.status, 201);

    // 1. Unpinned dispatch targeting lead's own saturated default host ('ssh-lin') spills onto idle pairWin
    const spilled = await post(`/api/leads/${leadSsh.json.lead.id}/dispatch-worker`, {
      objective: 'Portable audit from saturated remote lead host',
      provider: 'antigravity',
      computerId: 'ssh-lin',
      folder: '/srv/lin',
      mode: 'READ',
    });
    assert.equal(spilled.status, 201, JSON.stringify(spilled.json));
    assert.equal(spilled.json.worker.computerId, pairWin);
    assert.equal(spilled.json.worker.folder, 'C:\\Work');

    // 2. Explicit cross-computer remote target (pairLin !== lead.computerId 'ssh-lin') stays pinned to pairLin
    const crossRemote = await post(`/api/leads/${leadSsh.json.lead.id}/dispatch-worker`, {
      objective: 'Explicit cross-computer target on pairLin must stay pinned',
      provider: 'antigravity',
      computerId: pairLin,
      folder: '/srv/lin',
      mode: 'READ',
    });
    assert.notEqual(crossRemote.json?.worker?.computerId, pairWin, 'cross-computer remote target must not spill to pairWin');
  } finally {
    if (hub) await hub.close().catch(() => {});
    broker.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('Wave 32: Fleet-Off Antigravity reach worker passes disableSubagents (--settings permissions.deny) and sendTurn throw recovers via retryWorkerProviderError', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teh-w32-worker-'));
  const spawnedSpecs = [];
  let hub = null;
  try {
    hub = createHarnessServer({
      host: '127.0.0.1',
      port: 0,
      stateDir: tmpDir,
      execMode: 'live-cli',
      enableFleetHub: false,
      disableExternalPasskeyRelay: true,
      tesiProfile: null,
      detectCliOnPath: (bin) => ({ bin, installed: bin === 'agy' || bin === 'antigravity', path: '/usr/bin/agy', healthy: true }),
      readResources: healthyResources,
    sampleResources: () => healthyResources(),
      spawnImpl: (cmd, args, opts) => {
        spawnedSpecs.push({ cmd, args: [...args], env: { ...(opts?.env || {}) } });
        const child = new EventEmitter();
        child.pid = 40000 + spawnedSpecs.length;
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.stdin = new PassThrough();
        child.kill = () => { setImmediate(() => { child.emit('exit', 0); child.emit('close', 0); }); };
        setImmediate(() => {
          child.stdout.write(`${JSON.stringify({ event: 'session_start', session_id: 'w32-sess-1', model: 'gemini-4-neon-high' })}\n`);
          child.stdout.write(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'Reach check complete.' } })}\n`);
          child.stdout.end();
          child.emit('exit', 0);
          child.emit('close', 0);
        });
        return child;
      },
    });
    const { url } = await hub.listen();
    const post = async (p, b) => {
      const r = await fetch(`${url}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: url }, body: JSON.stringify(b) });
      return { status: r.status, json: await r.json() };
    };
    const get = async (p) => ({ json: await (await fetch(`${url}${p}`, { headers: { origin: url } })).json() });

    await post('/api/settings', { fleetMode: 'off' });
    const leadRes = await post('/api/leads', {
      name: 'Fleet Off Reach Lead',
      provider: 'antigravity',
      workspace: tmpDir,
      computerId: 'local',
      fleetMode: 'off',
    });
    assert.equal(leadRes.status, 201);
    const leadId = leadRes.json.lead.id;

    const disp = await post(`/api/leads/${leadId}/dispatch-worker`, {
      objective: 'Verify local build artifact in Fleet Off reach step',
      provider: 'antigravity',
      computerId: 'local',
      folder: tmpDir,
      mode: 'ACT',
      reach: true,
      reachRouted: true,
      pinComputer: true,
    });
    assert.equal(disp.status, 201, JSON.stringify(disp.json));
    const wId = disp.json.worker.id;

    for (let i = 0; i < 40; i += 1) {
      const st = (await get('/api/state')).json;
      const wRow = st.leads.find((l) => l.id === leadId)?.workers?.find((w) => w.id === wId);
      if (wRow?.status === 'done') break;
      await new Promise((r) => setTimeout(r, 50));
    }

    const agySpawn = spawnedSpecs.find((s) => s.args.includes('--output-format'));
    assert.ok(agySpawn, `expected agy worker spawn, got ${JSON.stringify(spawnedSpecs)}`);
    const settingsIdx = agySpawn.args.indexOf('--settings');
    assert.ok(settingsIdx >= 0, `Fleet-Off Antigravity worker must pass --settings to deny subagents: ${JSON.stringify(agySpawn.args)}`);
    const parsedSettings = JSON.parse(agySpawn.args[settingsIdx + 1]);
    assert.deepEqual(parsedSettings?.permissions?.deny, ['invoke_subagent', 'spawn_agent', 'run_workflow']);
  } finally {
    if (hub) await hub.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('Wave 35: parseAgyStreamLine & detectAgyLimit handle structured result.error objects, RESOURCE_EXHAUSTED 429, and capacity vs quota separation', async () => {
  const { parseAgyStreamLine } = await import('../server/lib/engine-drivers.mjs');

  const quotaEvents = parseAgyStreamLine({
    event: 'result',
    result: {
      status: 'ERROR',
      error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exhausted. Resets in 45m.' },
    },
  });
  const quotaDone = quotaEvents.find((e) => e.type === 'turn_completed');
  assert.ok(quotaDone?.limitReached, `expected limitReached on structured 429 error: ${JSON.stringify(quotaDone)}`);
  assert.equal(quotaDone.stopReason, 'subscription_limit_reached');

  const capEvents = parseAgyStreamLine({
    event: 'result',
    result: {
      status: 'ERROR',
      error: { code: 429, status: 'RESOURCE_EXHAUSTED', short_error: 'MODEL_CAPACITY_EXHAUSTED: selected model is at capacity' },
    },
  });
  const capDone = capEvents.find((e) => e.type === 'turn_completed');
  assert.equal(Boolean(capDone?.limitReached), false, 'MODEL_CAPACITY_EXHAUSTED must not poison account quota');
  assert.match(capDone.text, /MODEL_CAPACITY_EXHAUSTED/);
  assert.ok(agyModelCapacityFailure(capDone), 'agyModelCapacityFailure recognizes structured capacity error');

  const transEvents = parseAgyStreamLine({
    event: 'result',
    result: {
      status: 'ERROR',
      error: { code: 503, message: 'UNAVAILABLE (code 503): Backend temporarily unavailable.' },
    },
  });
  const transDone = transEvents.find((e) => e.type === 'turn_completed');
  assert.ok(transientProviderFailure('antigravity', transDone), 'transientProviderFailure recognizes structured 503 error');
});

test('Wave 36: symlinked /current/ direct entrypoints run fleet-compact-hook, remote-workers-mcp, and computer-card-mcp cleanly', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-w36-symlink-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }));

  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const releasesDir = path.join(tmpDir, 'releases', '20261207T999999Z');
  fs.mkdirSync(path.dirname(releasesDir), { recursive: true });
  fs.symlinkSync(repoRoot, releasesDir);
  const currentLink = path.join(tmpDir, 'current');
  fs.symlinkSync(releasesDir, currentLink);

  const fleetCtx = path.join(tmpDir, 'fleet-ctx.txt');
  fs.writeFileSync(fleetCtx, 'Fleet mode: efficient-fast (checked contracts active)', 'utf8');

  // 1. fleet-compact-hook.mjs invoked via /current/ symlink must run main() and emit SessionStart JSON
  const hookScript = path.join(currentLink, 'server', 'lib', 'fleet-compact-hook.mjs');
  const hookOut = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hookScript], {
      env: { ...process.env, TEHARNESS_FLEET_CONTEXT_FILE: fleetCtx },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify({ source: 'compact' }));
  });
  assert.equal(hookOut.code, 0, hookOut.stderr);
  assert.ok(hookOut.stdout.trim().length > 0, 'fleet-compact-hook must emit output when invoked via /current/ symlink');
  const parsedHook = JSON.parse(hookOut.stdout.trim());
  assert.equal(parsedHook.hookSpecificOutput?.hookEventName, 'SessionStart');
  assert.match(parsedHook.hookSpecificOutput?.additionalContext || '', /efficient-fast/);

  // 2. computer-card-mcp.mjs invoked via /current/ symlink answers MCP initialize
  const compMcpScript = path.join(currentLink, 'server', 'lib', 'computer-card-mcp.mjs');
  const compMcpOut = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [compMcpScript], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout }));
    child.stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
  });
  assert.equal(compMcpOut.code, 0);
  const parsedComp = JSON.parse(compMcpOut.stdout.trim());
  assert.equal(parsedComp.result?.serverInfo?.name, 'teharness-computer');

  // 3. remote-workers-mcp.mjs invoked via realpath OR /current/ symlink answers MCP initialize
  for (const rwPath of [
    path.join(currentLink, 'server', 'lib', 'remote-workers-mcp.mjs'),
    fs.realpathSync(path.join(repoRoot, 'server', 'lib', 'remote-workers-mcp.mjs')),
  ]) {
    const rwOut = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [rwPath], { stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout }));
      child.stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} })}\n`);
    });
    assert.equal(rwOut.code, 0);
    const parsedRw = JSON.parse(rwOut.stdout.trim());
    assert.equal(parsedRw.result?.serverInfo?.name, 'teharness-workers');
  }
});

test('Wave 36: Antigravity /compact strips mismatched cross-seat XDG_*_HOME locally and unsets XDG_*_HOME over remote SSH', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-w36-compact-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }));

  const seatA = path.join(tmpDir, '.local', 'share', 'teharness', 'homes', 'gemini', 'seat-a');
  const seatB = path.join(tmpDir, '.local', 'share', 'teharness', 'homes', 'gemini', 'seat-b');
  fs.mkdirSync(seatA, { recursive: true, mode: 0o700 });
  fs.mkdirSync(seatB, { recursive: true, mode: 0o700 });

  const savedEnv = {};
  for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME']) {
    savedEnv[k] = process.env[k];
    process.env[k] = path.join(seatA, `.${k.toLowerCase()}`);
  }
  t.after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const customAgyPath = path.join(tmpDir, 'custom-agy-bin');
  fs.writeFileSync(customAgyPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const capturedCalls = [];
  const srv = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: path.join(tmpDir, 'state'),
    tesiProfile: null,
    execMode: 'live-cli',
    operatorAuth: 'transition',
    probeVersionsOnStart: false,
    readResources: healthyResources,
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'agy', healthy: true }),
    runImpl: async (cmd, args, opts) => {
      if (args[0] === 'conversations' && args[1] === 'compact') {
        capturedCalls.push({ cmd, args, opts });
        return { exitCode: 0, stdout: 'Compacted conversation conv-123456 successfully.', stderr: '' };
      }
      if (args.includes('conversations compact --yes')) {
        capturedCalls.push({ cmd, args, opts });
        return { exitCode: 0, stdout: 'Remote compacted.', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    spawnImpl: (program, args, opts = {}) => {
      if (program === process.execPath) return spawn(program, args, opts);
      const proc = new EventEmitter();
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.exitCode = null;
      proc.stdin.on('data', () => {
        setImmediate(() => {
          proc.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: 'conv-123456', init: { model: 'gemini-4-neon' } })}\n`);
          proc.stdout.write(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'SEED_TURN_OK' } })}\n`);
          proc.exitCode = 0;
          proc.emit('exit', 0, null);
          proc.emit('close', 0, null);
        });
      });
      return proc;
    },
  });
  const bound = await srv.listen();
  t.after(() => srv.close());

  await fetch(`${bound.url}/api/telogins/add-cli`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'antigravity', path: customAgyPath }),
  });
  await fetch(`${bound.url}/api/telogins`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'update', id: 'acc-antigravity-local', enabled: true, profileDir: seatB }),
  });

  const wsDir = path.join(tmpDir, 'work');
  fs.mkdirSync(wsDir, { recursive: true });
  await fetch(`${bound.url}/api/workspaces`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'upsert',
      id: 'ws-w36',
      name: 'W36 Compact',
      path: wsDir,
      computerId: 'local',
      knowledgeMode: 'isolated',
    }),
  });
  const leadRes = await fetch(`${bound.url}/api/leads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Compact Seat B Lead',
      provider: 'antigravity',
      model: 'gemini-4-neon',
      workspaceId: 'ws-w36',
      accountId: 'acc-antigravity-local',
      workspace: wsDir,
    }),
  });
  const { lead } = await leadRes.json();

  // Turn 1: seed conv-123456 on the lead naturally
  await fetch(`${bound.url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'seed session' }),
  });
  const waitLeadReady = async () => {
    const end = Date.now() + 8000;
    while (Date.now() < end) {
      const cur = (await (await fetch(`${bound.url}/api/leads/${lead.id}`)).json()).lead;
      if (cur && cur.status !== 'working') return cur;
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error('Timed out waiting for lead turn');
  };
  await waitLeadReady();

  // Turn 2: /compact
  const compactRes = await fetch(`${bound.url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '/compact' }),
  });
  assert.equal(compactRes.status, 200);
  await waitLeadReady();

  assert.equal(capturedCalls.length, 1);
  const localCall = capturedCalls[0];
  assert.equal(localCall.cmd, customAgyPath, 'local /compact must honor TELogins antigravity CLI override');
  assert.deepEqual(localCall.args, ['conversations', 'compact', '--yes', 'conv-123456']);
  assert.equal(localCall.opts.env.HOME, seatB);
  for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME']) {
    assert.equal(localCall.opts.env[k], undefined, `local /compact must strip mismatched cross-seat ${k}`);
  }
});

test('Wave 36: TELogins launchLogin strips cross-seat XDG_*_HOME when spawning CLI login', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-w36-login-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }));

  const store = createLocalTeloginsStore({ stateDir: tmpDir, deferCliDiscovery: true });
  const enrolled = store.applyMutation({
    action: 'enroll_profile',
    id: 'w36-login-seat',
    provider: 'antigravity',
    label: 'Login Target Seat',
  });
  assert.equal(enrolled.ok, true);
  const seatDir = enrolled.result.profileDir;

  let spawnedOpts = null;
  const fakeSpawn = (_cmd, _args, opts) => {
    spawnedOpts = opts;
    const fake = new EventEmitter();
    fake.pid = 42424;
    fake.unref = () => {};
    return fake;
  };
  const res = store.launchLogin('w36-login-seat', {
    spawn: true,
    env: {
      PATH: process.env.PATH || '/usr/bin:/bin',
      HOME: '/tmp/other-seat',
      XDG_CONFIG_HOME: '/tmp/other-seat/.config',
      XDG_DATA_HOME: '/tmp/other-seat/.local/share',
      XDG_STATE_HOME: '/tmp/other-seat/.local/state',
      XDG_CACHE_HOME: '/tmp/other-seat/.cache',
    },
    spawnImpl: fakeSpawn,
  });
  assert.equal(res.ok, true);
  assert.equal(res.spawned, true);
  assert.equal(spawnedOpts.env.HOME, seatDir);
  assert.equal(spawnedOpts.env.XDG_CONFIG_HOME, undefined);
  assert.equal(spawnedOpts.env.XDG_DATA_HOME, undefined);
  assert.equal(spawnedOpts.env.XDG_STATE_HOME, undefined);
  assert.equal(spawnedOpts.env.XDG_CACHE_HOME, undefined);
});

test('Wave 36: providerHasModel, inferProviderFromModel, POST /api/leads model-only vendor inference, and teharness run cross-vendor --model isolation', async (t) => {
  const { providerHasModel, inferProviderFromModel } = await import('../server/teharness-server.mjs');
  assert.equal(providerHasModel('claude', 'gemini-4-carbon'), false);
  assert.equal(providerHasModel('claude', 'gemini-3-1-pro'), false);
  assert.equal(providerHasModel('antigravity', 'gemini-3-1-pro'), true);
  assert.equal(providerHasModel('antigravity', 'gemini-3-1-pro-high'), true);
  assert.equal(providerHasModel('antigravity', 'gemini-4-carbon'), true);
  assert.equal(inferProviderFromModel('gemini-3-1-pro'), 'antigravity');
  assert.equal(inferProviderFromModel('gemini-4-neon-xhigh'), 'antigravity');
  assert.equal(inferProviderFromModel('claude-opus-5-5'), 'claude');
  assert.equal(inferProviderFromModel('gpt-6.2-sol'), 'codex');
  assert.equal(inferProviderFromModel('grok-4.7'), 'grok');
  assert.equal(inferProviderFromModel('teci-preview'), 'teci');
  assert.equal(inferProviderFromModel('orch'), 'te');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-w36-model-infer-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }));

  const srv = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: path.join(tmpDir, 'state'),
    tesiProfile: null,
    execMode: 'preview',
    operatorAuth: 'transition',
    probeVersionsOnStart: false,
    readResources: healthyResources,
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
  });
  const bound = await srv.listen();
  t.after(() => srv.close());

  const wsDir = path.join(tmpDir, 'work');
  fs.mkdirSync(wsDir, { recursive: true });
  await fetch(`${bound.url}/api/workspaces`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'upsert',
      id: 'ws-w36-infer',
      name: 'W36 Infer',
      path: wsDir,
      computerId: 'local',
      knowledgeMode: 'isolated',
    }),
  });

  // Active lead 1: Claude Opus 5.5
  const claudeLeadRes = await fetch(`${bound.url}/api/leads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Claude Active', provider: 'claude', model: 'claude-opus-5-5', workspaceId: 'ws-w36-infer', workspace: wsDir }),
  });
  const claudeLead = (await claudeLeadRes.json()).lead;
  assert.equal(claudeLead.provider, 'claude');
  assert.equal(claudeLead.model, 'claude-opus-5-5');

  // POST /api/leads with model: 'gemini-3-1-pro' and NO provider must infer provider='antigravity' & resolve to gemini-4-carbon
  const agyLeadRes = await fetch(`${bound.url}/api/leads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Model Only Gemini', model: 'gemini-3-1-pro', workspaceId: 'ws-w36-infer', workspace: wsDir }),
  });
  const agyLead = (await agyLeadRes.json()).lead;
  assert.equal(agyLead.provider, 'antigravity');
  assert.equal(agyLead.model, 'gemini-4-carbon');

  // Re-activate Claude lead and run `teharness run "ping" --model gemini-4-carbon --json`
  await fetch(`${bound.url}/api/leads/${claudeLead.id}/select`, { method: 'POST' });
  const cliPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'teharness.mjs');
  const cliRun = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, 'run', 'ping cross vendor model', '--url', bound.url, '--model', 'gemini-4-carbon', '--json'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  assert.equal(cliRun.code, 0, cliRun.stderr || cliRun.stdout);
  const runPayload = JSON.parse(cliRun.stdout.trim());
  assert.equal(runPayload.ok, true);
  assert.notEqual(runPayload.leadId, claudeLead.id, 'teharness run --model gemini-4-carbon must not hijack the active Claude lead');
  assert.equal(runPayload.provider, 'antigravity');
  assert.equal(runPayload.model, 'gemini-4-carbon');
});

test('Wave 37: RESOURCE_EXHAUSTED 429 "No capacity available" and "experiencing high demand" classify as server capacity (not account quota exhaustion)', () => {
  for (const msg of [
    'No capacity available for model gemini-4-neon-high on the server.',
    'This model is currently experiencing high demand. Please try again later.',
    'Model is currently overloaded.',
    'Server is overloaded.',
  ]) {
    const stdoutObj = {
      event: 'result',
      result: {
        status: 'ERROR',
        error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: msg },
      },
    };
    assert.equal(detectAgyLimit(stdoutObj), null, `detectAgyLimit must NOT park account on server capacity: ${msg}`);
    const stderrLine = `AGY_ERROR: ${JSON.stringify({ code: 429, status: 'RESOURCE_EXHAUSTED', message: msg })}`;
    assert.equal(detectAgyStderrLimit(stderrLine), null, `detectAgyStderrLimit must NOT park account on server capacity: ${msg}`);

    const cap = agyModelCapacityFailure({ status: 'failed', text: `RESOURCE_EXHAUSTED (code 429): ${msg}` });
    assert.ok(cap, `agyModelCapacityFailure must recognize server capacity: ${msg}`);
    assert.equal(cap.kind, 'model-capacity');

    const trans = transientProviderFailure('antigravity', { status: 'failed', text: `RESOURCE_EXHAUSTED (code 429): ${msg}` });
    assert.ok(trans, `transientProviderFailure must also recognize capacity message: ${msg}`);
  }
});

test('Wave 37: Connect Antigravity lead fails over gemini-4-neon -> gemini-4-carbon on server capacity and retries once on transient 503', async (t) => {
  const http = await import('node:http');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-w37-connect-agy-'));
  const peerPair = 'pair-37373737373737373737373737373737';

  const broker = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/device/call') {
        const body = raw ? JSON.parse(raw) : {};
        if (body.op === 'status') {
          res.end(JSON.stringify({
            ok: true,
            value: {
              computers: [{
                pairId: peerPair, name: 'RemotePeerW37', state: 'connected',
                folder: '/srv/work/w37', platform: 'linux', allowWorkers: true, workAllowed: true,
                clis: ['agy'],
              }],
            },
          }));
          return;
        }
        if (body.op === 'probe') {
          res.end(JSON.stringify({
            ok: true,
            value: {
              platform: 'linux', arch: 'x64',
              cliCapabilities: { gemini: true },
              reverseMcpCapabilities: { gemini: true },
              resources: { cpuCount: 8, cpuBusyPercent: 5, totalMemBytes: 32e9, availMemBytes: 24e9, freeDiskBytes: 200e9 },
            },
          }));
          return;
        }
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise((r) => broker.listen(0, '127.0.0.1', r));
  const tokenFile = path.join(dir, 'connect.token');
  fs.writeFileSync(tokenFile, 'tok-wave37', { mode: 0o600 });

  const submittedContracts = [];
  const contractStates = new Map();
  const directTransport = {
    async call(_pairId, method, args = {}) {
      if (method === 'submit') {
        submittedContracts.push(structuredClone(args.contract));
        const cid = `fc_w37_${submittedContracts.length}`;
        if (submittedContracts.length === 1) {
          // Turn 1 attempt 1: gemini-4-neon hits server capacity ("No capacity available")
          const st = {
            contractId: cid,
            status: 'failed',
            revision: 1,
            failure: { code: 'CLI_EXIT', message: 'RESOURCE_EXHAUSTED (code 429): No capacity available for model gemini-4-neon-high on the server.' },
          };
          contractStates.set(cid, st);
          return st;
        }
        if (submittedContracts.length === 2) {
          // Turn 1 attempt 2: rotated to gemini-4-carbon -> succeeds!
          const st = {
            contractId: cid,
            status: 'completed',
            revision: 1,
            sessionId: 'w37-conv-1',
            result: { summary: 'CARBON_FAILOVER_OK' },
          };
          contractStates.set(cid, st);
          return st;
        }
        if (submittedContracts.length === 3) {
          // Turn 2 attempt 1: transient 503 UNAVAILABLE
          const st = {
            contractId: cid,
            status: 'failed',
            revision: 1,
            failure: { code: 'CLI_EXIT', message: 'UNAVAILABLE (code 503): The service is currently unavailable.' },
          };
          contractStates.set(cid, st);
          return st;
        }
        // Turn 2 attempt 2: transient retry resumes w37-conv-1 and succeeds!
        const st = {
          contractId: cid,
          status: 'completed',
          revision: 1,
          sessionId: 'w37-conv-1',
          result: { summary: 'TRANSIENT_503_RECOVERED' },
        };
        contractStates.set(cid, st);
        return st;
      }
      if (method === 'inspect') {
        return contractStates.get(args.contractId) || { contractId: args.contractId, status: 'completed', revision: 1 };
      }
      return { ok: true };
    },
  };

  const srv = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    tesiProfile: null,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    readResources: healthyResources,
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    remoteKnowledgePolicy: 'notice',
    operatorAuth: 'transition',
    directConnectWorkTransport: directTransport,
    connectConfig: {
      workspaceId: 'ws-w37',
      workspaceIds: ['ws-w37'],
      brokerUrl: `http://127.0.0.1:${broker.address().port}`,
      tokenFile,
    },
    sampleResources: () => ({ availableBytes: 16e9, totalBytes: 32e9, load1m: 0.5, cores: 16, cpuBusyPercent: 5.0 }),
  });
  const bound = await srv.listen();
  t.after(async () => {
    await srv.close();
    broker.closeAllConnections?.();
    await new Promise((r) => broker.close(r));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  await fetch(`${bound.url}/api/computers/resources?refresh=1`);
  await fetch(`${bound.url}/api/workspaces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'upsert', id: 'ws-w37', name: 'W37 Multi', path: dir, computerId: 'local',
      computers: [{ computerId: 'local', allowWorkers: true }, { computerId: peerPair, allowWorkers: true }],
      folders: [{ computerId: 'local', path: dir }, { computerId: peerPair, path: '/srv/work/w37' }],
      knowledgeMode: 'isolated',
    }),
  });

  const connLead = (await (await fetch(`${bound.url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Connect W37 Lead',
      provider: 'antigravity',
      model: 'gemini-4-neon',
      workspaceId: 'ws-w37',
      computerId: peerPair,
      workspace: '/srv/work/w37',
      pinComputer: true,
    }),
  })).json()).lead;

  const waitDone = async () => {
    const end = Date.now() + 10_000;
    while (Date.now() < end) {
      const l = (await (await fetch(`${bound.url}/api/leads/${connLead.id}`)).json()).lead;
      if (l && l.status !== 'working') return l;
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error('Timed out waiting for Connect W37 turn');
  };

  // Turn 1: capacity failover from gemini-4-neon -> gemini-4-carbon
  await fetch(`${bound.url}/api/leads/${connLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'test connect capacity failover', mode: 'ACT' }),
  });
  const afterTurn1 = await waitDone();
  assert.equal(submittedContracts.length, 2);
  assert.match(String(submittedContracts[0].worker?.model || submittedContracts[0].model || ''), /gemini-4-neon/);
  assert.match(String(submittedContracts[1].worker?.model || submittedContracts[1].model || ''), /gemini-4-carbon/);
  const reply1 = afterTurn1.messages.filter((m) => m.role === 'assistant').at(-1);
  assert.match(reply1.text, /CARBON_FAILOVER_OK/);
  assert.equal(reply1.modelFailover?.fromModel, 'gemini-4-neon');
  assert.equal(reply1.modelFailover?.toModel, 'gemini-4-carbon');

  // Turn 2: transient 503 retry preserves w37-conv-1 session and recovers
  await fetch(`${bound.url}/api/leads/${connLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'test connect transient 503 retry', mode: 'ACT' }),
  });
  const afterTurn2 = await waitDone();
  assert.equal(submittedContracts.length, 4);
  assert.equal(submittedContracts[3].session?.threadId, 'w37-conv-1', 'transient 503 retry must preserve savedConnectThread');
  const reply2 = afterTurn2.messages.filter((m) => m.role === 'assistant').at(-1);
  assert.match(reply2.text, /TRANSIENT_503_RECOVERED/);
});

test('Wave 38: TUI Connect spawn vendor list includes Antigravity before resource probe and TUI /model resolves legacy Gemini 3.x/3.8 aliases', async () => {
  const { loadTui } = await import('./ui-vm.mjs');
  const patches = [];
  const tui = loadTui({
    fetch: async (url, init = {}) => {
      const u = new URL(url, 'http://127.0.0.1:45280');
      if (init.method === 'PATCH' && u.pathname.startsWith('/api/leads/')) {
        patches.push(JSON.parse(init.body || '{}'));
        return new Response(JSON.stringify({ ok: true, lead: { id: 'lead-w38' } }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  const lead = {
    id: 'lead-w38',
    name: 'W38 Lead',
    provider: 'claude',
    model: 'claude-opus-5-5',
    workspaceId: 'ws-1',
    computerId: 'local',
    status: 'ready',
    messages: [],
    workers: [],
  };
  tui.ui.connected = true;
  tui.ui.server = {
    activeLeadId: 'lead-w38',
    execMode: 'live-cli',
    providers: {
      antigravity: {
        id: 'antigravity', name: 'Antigravity', short: 'AGY',
        models: [
          { id: 'gemini-4-neon', label: 'Gemini 4 Neon', short: 'Gem 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
          { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', short: 'Gem 4 Carbon', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
          { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', short: 'Gem 4 Hydro', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
        ],
      },
      claude: {
        id: 'claude', name: 'Claude Code', short: 'CLD',
        models: [{ id: 'claude-opus-5-5', label: 'Claude Opus 5.5', short: 'Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' }],
      },
      codex: {
        id: 'codex', name: 'Codex', short: 'CDX',
        models: [{ id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', short: 'GPT-6.2 Sol', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' }],
      },
      grok: {
        id: 'grok', name: 'Grok', short: 'GRK',
        models: [{ id: 'grok-4.7', label: 'Grok 4.7', short: 'Grok 4.7', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' }],
      },
    },
    leads: [lead],
  };

  // Unprobed Connect computer (no clis yet) must offer antigravity alongside claude/codex/grok
  const unprobedVendors = tui.getSpawnVendorsForComputer({ id: 'pair-00000000000000000000000000000001', isConnectComputer: true });
  assert.ok(unprobedVendors.some((v) => v.provider === 'antigravity'), 'unprobed Connect computer must include antigravity');

  // Probed Windows Connect computer with clis: ['grok', 'agy'] offers antigravity + grok (+ TE Orch) and excludes claude/codex
  const joyVendors = tui.getSpawnVendorsForComputer({ id: 'pair-00000000000000000000000000000002', isConnectComputer: true, clis: ['grok', 'agy'] });
  assert.deepEqual(Array.from(joyVendors, (v) => v.provider).sort(), ['antigravity', 'grok', 'te']);

  // Web UI computerProviders also includes antigravity on unprobed Connect computers and filters probed ones
  const { loadFunctions } = await import('./ui-vm.mjs');
  const webFns = loadFunctions('web/app.js', ['computerProviders'], { state: tui.ui.server });
  const webUnprobed = webFns.computerProviders({ id: 'pair-00000000000000000000000000000001' }, true, true);
  assert.ok(webUnprobed.builtin.some((p) => p.id === 'antigravity'), 'Web computerProviders must include antigravity on unprobed Connect peer');
  const webJoy = webFns.computerProviders({ id: 'pair-00000000000000000000000000000002', clis: ['grok', 'agy'] }, true, true);
  assert.deepEqual(Array.from(webJoy.builtin, (p) => p.id).sort(), ['antigravity', 'grok']);

  // TUI /model resolves legacy gemini-3-1-pro and gemini-3-1-pro-medium aliases cleanly
  await tui.handleSlashCommand('/model gemini-3-1-pro');
  assert.equal(patches.at(-1)?.provider, 'antigravity');
  assert.equal(patches.at(-1)?.model, 'gemini-4-carbon');

  await tui.handleSlashCommand('/model gemini-3-1-pro-medium');
  assert.equal(patches.at(-1)?.provider, 'antigravity');
  assert.equal(patches.at(-1)?.model, 'gemini-4-carbon');
  assert.equal(patches.at(-1)?.effort, 'medium');
});

test('Wave 38: buildDriverLaunchSpec remote SSH resolves existing localSshCwd under missing isolated seat HOME and claude-subscription-models unwraps TEHARNESS_REAL_HOME', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-w38-realhome-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }));

  const missingSeatHome = path.join(tmpDir, 'nonexistent', '.local', 'share', 'teharness', 'homes', 'gemini', 'dead-seat');
  const spec = buildDriverLaunchSpec('antigravity', {
    remote: { sshTarget: 'user@remote-host' },
    cwd: '/remote/work',
    env: {
      PATH: process.env.PATH || '/usr/bin:/bin',
      HOME: missingSeatHome,
      TEHARNESS_REAL_HOME: tmpDir,
    },
  });
  assert.equal(spec.cwd, tmpDir, 'remote SSH launch spec must use existing TEHARNESS_REAL_HOME instead of missing isolated seat HOME');
  assert.equal(fs.existsSync(spec.cwd), true);

  // Verify claude-subscription-models resolves real ~/.claude under isolated seat HOME
  const { createClaudeModelLookup } = await import('../server/lib/claude-subscription-models.mjs');
  const savedHome = process.env.HOME;
  const savedReal = process.env.TEHARNESS_REAL_HOME;
  const savedClaudeCfg = process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  process.env.HOME = missingSeatHome;
  process.env.TEHARNESS_REAL_HOME = tmpDir;
  t.after(() => {
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedReal === undefined) delete process.env.TEHARNESS_REAL_HOME; else process.env.TEHARNESS_REAL_HOME = savedReal;
    if (savedClaudeCfg === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = savedClaudeCfg;
  });
  const claudeDir = path.join(tmpDir, '.claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  const lookup = createClaudeModelLookup();
  // Returns null (not throwing) when no cached model file exists, proving realHome/.claude was probed safely
  const verdict = lookup({ provider: 'claude', computerId: 'local' }, 'claude-opus-5-5', Date.now());
  assert.equal(verdict, null);
});

test('Wave 39: Fleet account continuation supports agy/gemini seats, parses reset after 3h14m22s, ignores 429 server capacity overloads, and ACP launchesFleet detects fleetV6 & teharness connector fleet', async () => {
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const fleetCont = req('../server/vendor/fleet/runtime/src/lib/fleet-account-continuation.js');
  const acpProc = req('../server/vendor/fleet/runtime/src/lib/agent-engine/acp-process.js');
  const resumeGuard = req('../server/vendor/fleet/runtime/src/lib/agent-engine/resume-provider-guard.js');

  assert.ok(fleetCont.CONTINUABLE_PROVIDERS.includes('agy'));
  assert.ok(fleetCont.CONTINUABLE_PROVIDERS.includes('gemini'));

  const nowMs = Date.UTC(2026, 11, 7, 4, 0, 0);
  // 1. Transient Google 429 RESOURCE_EXHAUSTED server capacity overload is NOT account exhaustion
  assert.equal(fleetCont.accountExhaustion({
    code: 'RESOURCE_EXHAUSTED',
    reason: 'No capacity available for model gemini-4-neon on the server',
  }, nowMs), null);
  assert.equal(fleetCont.accountExhaustion({
    code: 'RESOURCE_EXHAUSTED',
    reason: 'This model is currently experiencing high demand. Please try again later.',
  }, nowMs), null);

  // 2. Real Antigravity TerminalQuotaError with concatenated "reset after 3h14m22s" IS account exhaustion with exact resetAt
  const quotaExh = fleetCont.accountExhaustion({
    reason: 'TerminalQuotaError: You have exhausted your capacity on this model. Your quota will reset after 3h14m22s.',
  }, nowMs);
  assert.ok(quotaExh && quotaExh.exhausted === true);
  assert.equal(quotaExh.kind, 'quota');
  const expectedResetMs = nowMs + (3 * 3600 + 14 * 60 + 22) * 1000;
  assert.equal(quotaExh.resetAt, new Date(expectedResetMs).toISOString());

  // 3. chooseAccount rotates from exhausted agy seat to next healthy agy seat supporting the worker model
  const chosen = fleetCont.chooseAccount({
    accounts: [
      { provider: 'agy', account: 'seat-alpha', seats: ['fleet-worker'], models: ['gemini-4-neon', 'gemini-4-carbon'] },
      { provider: 'agy', account: 'seat-beta', seats: ['fleet-worker'], models: ['gemini-4-neon', 'gemini-4-carbon'] },
    ],
  }, {
    providers: ['agy'],
    exhausted: { provider: 'agy', account: 'seat-alpha' },
    model: 'gemini-4-neon',
    currentProvider: 'agy',
  });
  assert.equal(chosen?.provider, 'agy');
  assert.equal(chosen?.account, 'seat-beta');

  // 4. ACP launchesFleet recognizes fleetV5.js, fleetV6.js, and teharness connector fleet
  assert.equal(acpProc.launchesFleet({
    command: '/usr/local/bin/node',
    args: ['/opt/other-release/server/vendor/fleet/runtime/bin/fleetV6.js', 'serve', '--attach'],
  }), true);
  assert.equal(acpProc.launchesFleet({
    command: '/usr/local/bin/node',
    args: ['/opt/other-release/bin/teharness.mjs', 'connector', 'fleet'],
  }), true);
  assert.equal(acpProc.launchesFleet({
    command: '/usr/local/bin/node',
    args: ['/opt/other-release/bin/teharness.mjs', 'connector', 'knowledge'],
  }), false);

  // 5. resumeRefusalFor names Gemini / Antigravity / Grok accurately instead of RESUME_PROVIDER_UNKNOWN
  const mismatch = resumeGuard.resumeRefusalFor({ adapterProvider: 'claude', threadProvider: 'agy' });
  assert.equal(mismatch?.code, resumeGuard.RESUME_PROVIDER_MISMATCH);
  assert.match(mismatch?.message || '', /belongs to Antigravity/);
});

test('Wave 40: PATCH /api/leads/:id, worker dispatch, and telogins_select_seat infer cross-vendor provider from model-only requests and legacy Gemini 3.x/3.8 aliases', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-w40-'));
  const srv = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    tesiProfile: null,
    execMode: 'preview',
    probeVersionsOnStart: false,
    readResources: healthyResources,
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    operatorAuth: 'transition',
  });
  const bound = await srv.listen();
  t.after(async () => {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  });
  const base = `http://127.0.0.1:${bound.port}`;
  const headers = { 'content-type': 'application/json', 'x-teharness-client': '1' };

  // 1. Spawn a Claude lead, then PATCH it with { model: 'gemini-3-1-pro-medium' } WITHOUT provider
  const createRes = await fetch(`${base}/api/leads`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'W40 Cross-Vendor Lead', provider: 'claude', model: 'claude-opus-5-5' }),
  }).then((r) => r.json());
  assert.equal(createRes.ok, true);
  const leadId = createRes.lead.id;
  assert.equal(createRes.lead.provider, 'claude');

  const patchRes = await fetch(`${base}/api/leads/${leadId}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ model: 'gemini-3-1-pro-medium' }),
  }).then((r) => r.json());
  assert.equal(patchRes.ok, true);
  assert.equal(patchRes.lead.provider, 'antigravity', 'PATCH /api/leads/:id { model } must infer antigravity across vendors');
  assert.equal(patchRes.lead.model, 'gemini-4-carbon');
  assert.equal(patchRes.lead.effort, 'medium');

  // Switch back to Claude, then dispatch a worker with { model: 'gemini-4-carbon' } WITHOUT provider
  await fetch(`${base}/api/leads/${leadId}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ provider: 'claude', model: 'claude-opus-5-5', fleetMode: 'normal' }),
  });
  // Enroll a preview Antigravity + Claude account so preview worker dispatch has usable subscriptions
  await fetch(`${base}/api/telogins`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action: 'enroll_profile', provider: 'antigravity', label: 'W40 AGY Seat', health: 'healthy', enabled: true }),
  });
  await fetch(`${base}/api/telogins`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action: 'enroll_profile', provider: 'claude', label: 'W40 Claude Seat', health: 'healthy', enabled: true }),
  });

  const workerRes = await fetch(`${base}/api/leads/${leadId}/workers`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ objective: 'Verify Antigravity worker model inference', model: 'gemini-4-carbon' }),
  }).then((r) => r.json());
  assert.equal(workerRes.ok, true, JSON.stringify(workerRes));
  assert.equal(workerRes.worker.provider, 'antigravity', 'worker dispatch { model: gemini-4-carbon } must infer antigravity instead of hijacking Claude');
  assert.equal(workerRes.worker.model, 'gemini-4-carbon');

  // Also verify provider: 'auto' + model: 'gemini-4-neon-xhigh' infers antigravity
  const autoWorkerRes = await fetch(`${base}/api/leads/${leadId}/workers`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ objective: 'Verify auto + model inference', provider: 'auto', model: 'gemini-4-neon-xhigh' }),
  }).then((r) => r.json());
  assert.equal(autoWorkerRes.ok, true, JSON.stringify(autoWorkerRes));
  assert.equal(autoWorkerRes.worker.provider, 'antigravity');
  assert.equal(autoWorkerRes.worker.model, 'gemini-4-neon');
  assert.equal(autoWorkerRes.worker.effort, 'xhigh');

  // Forking the Claude lead with { model: 'gemini-4-hydrogen-low' } WITHOUT provider infers antigravity
  const forkRes = await fetch(`${base}/api/leads/${leadId}/fork`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ model: 'gemini-4-hydrogen-low' }),
  }).then((r) => r.json());
  assert.equal(forkRes.ok, true, JSON.stringify(forkRes));
  assert.equal(forkRes.lead.provider, 'antigravity');
  assert.equal(forkRes.lead.model, 'gemini-4-hydrogen');
  assert.equal(forkRes.lead.effort, 'low');

  // 2. Verify telogins_select_seat resolves legacy Gemini 3.x/3.8 aliases and -ultra suffix
  const { createTeloginsMcpHandler } = await import('../server/lib/telogins-mcp.mjs');
  const handler = createTeloginsMcpHandler({
    presentAvailableModels: () => [
      { model: 'gemini-4-neon', provider: 'antigravity', selectedSeatId: 'seat-neon', usingLastResort: false },
      { model: 'gemini-4-carbon', provider: 'antigravity', selectedSeatId: 'seat-carbon', usingLastResort: false },
      { model: 'gemini-4-hydrogen', provider: 'antigravity', selectedSeatId: 'seat-hydrogen', usingLastResort: false },
    ],
    getPublicSnapshot: () => ({ accounts: [] }),
  });
  const legacyCarbon = await handler('telogins_select_seat', { model: 'gemini-3-1-pro-medium' });
  assert.equal(legacyCarbon?.ok, true);
  assert.equal(legacyCarbon?.model, 'gemini-4-carbon');
  assert.equal(legacyCarbon?.seatId, 'seat-carbon');

  const ultraNeon = await handler('telogins_select_seat', { model: 'gemini-4-neon-ultra' });
  assert.equal(ultraNeon?.ok, true);
  assert.equal(ultraNeon?.model, 'gemini-4-neon');
  assert.equal(ultraNeon?.seatId, 'seat-neon');

  const legacyFlash = await handler('telogins_select_seat', { model: 'gemini-3-flash' });
  assert.equal(legacyFlash?.ok, true);
  assert.equal(legacyFlash?.model, 'gemini-4-hydrogen');

  // 3. Verify safety-guard redacts thop_* operator tokens and strips GOOGLE_GENAI_USE_VERTEXAI
  const { scrubSecrets, containsSecret, scrubEnvForSubscriptionCli } = await import('../server/lib/safety-guard.mjs');
  const fakeOpTok = `thop_${'A'.repeat(43)}`;
  assert.equal(containsSecret(`Authorization token ${fakeOpTok}`), true);
  assert.match(scrubSecrets(`token=${fakeOpTok}`), /\[REDACTED:teharness-operator-token\]/);
  const scrubbedEnv = scrubEnvForSubscriptionCli({
    PATH: '/usr/bin',
    GOOGLE_GENAI_USE_VERTEXAI: 'true',
    CODEX_API_KEY: 'sk-123',
    GROK_AUTH_TOKEN: 'tok',
  });
  assert.equal(scrubbedEnv.GOOGLE_GENAI_USE_VERTEXAI, undefined);
  assert.equal(scrubbedEnv.CODEX_API_KEY, undefined);
  assert.equal(scrubbedEnv.GROK_AUTH_TOKEN, undefined);
});

test('Wave 41: nativeParallelGuidance normalizes agy/gemini aliases and thteci_*/thop_* internal tokens are scrubbed across safety-guard, store serialization, and owner-message-capture', async () => {
  const { nativeParallelGuidance } = await import('../server/lib/parallelism.mjs');
  assert.match(nativeParallelGuidance('agy'), /invoke_subagent/);
  assert.match(nativeParallelGuidance('gemini'), /invoke_subagent/);
  assert.match(nativeParallelGuidance('antigravity'), /invoke_subagent/);

  const { scrubSecrets, containsSecret, scrubWorkerRunTokens } = await import('../server/lib/safety-guard.mjs');
  const { classifyOwnerCaptureEligibility } = await import('../server/lib/owner-message-capture.mjs');
  const fakeTeciTok = `thteci_${'B'.repeat(43)}`;
  const fakeOpTok = `thop_${'C'.repeat(43)}`;
  const fakeRunTok = `thrun_${'D'.repeat(43)}`;

  assert.equal(containsSecret(`hdr=${fakeTeciTok}`), true);
  assert.match(scrubSecrets(`hdr=${fakeTeciTok}`), /\[REDACTED:teharness-teci-token\]/);
  const storeScrubbed = scrubWorkerRunTokens(`${fakeRunTok} ${fakeOpTok} ${fakeTeciTok}`);
  assert.equal(storeScrubbed.includes('thrun_'), false);
  assert.equal(storeScrubbed.includes('thop_'), false);
  assert.equal(storeScrubbed.includes('thteci_'), false);

  const captureCheck = classifyOwnerCaptureEligibility({
    text: `Check token ${fakeTeciTok}`,
    authenticatedOperator: true,
    mode: 'ACT',
    knowledgeMode: 'host',
  });
  assert.equal(captureCheck.eligible, false);
  assert.equal(captureCheck.reason, 'internal_token_forbidden');
});

test('Wave 42: archived-chat /resume normalizes agy/gemini & infers cross-vendor models, telogins-local accepts provider="agy", Doctor rejects gemini-4-hydrogen, and isolated-seat local-command discovers TEHARNESS_REAL_HOME CLIs', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-w42-'));
  let hub = null;
  t.after(async () => {
    if (hub) await hub.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1. Doctor model filter rejects gemini-4-hydrogen & legacy flash models
  const { isDisallowedDoctorModel } = await import('../server/lib/doctor-engine.mjs');
  assert.equal(isDisallowedDoctorModel('gemini-4-hydrogen'), true);
  assert.equal(isDisallowedDoctorModel('gemini-4-flash'), true);
  assert.equal(isDisallowedDoctorModel('gemini-3-flash'), true);
  assert.equal(isDisallowedDoctorModel('gemini-4-neon-xhigh'), false);

  // 2. telogins-local normalizes provider="agy" across add/upsert, enroll_profile, list/pick/validate/describe
  const { createLocalTeloginsStore } = await import('../server/lib/telogins-local.mjs');
  const tlDir = path.join(tmpDir, 'telogins');
  fs.mkdirSync(tlDir, { recursive: true, mode: 0o700 });
  const tl = createLocalTeloginsStore({ stateDir: tlDir });
  const addedAgy = tl.applyMutation({
    action: 'add',
    id: 'acc-agy-seat-1',
    provider: 'agy',
    label: 'AGY Seat 1',
    quotaRemainingPct: 91,
  });
  assert.equal(addedAgy.ok, true, JSON.stringify(addedAgy));
  const listedAgy = tl.listCliAccounts('agy', 'local');
  assert.ok(listedAgy.some((a) => a.id === 'acc-agy-seat-1' && a.provider === 'antigravity'));
  const validatedAgy = tl.validateCliAccount('agy', 'acc-agy-seat-1', 'local');
  assert.equal(validatedAgy.ok, true, JSON.stringify(validatedAgy));
  assert.equal(validatedAgy.accountId, 'acc-agy-seat-1');
  const enrolledAgy = tl.applyMutation({
    action: 'enroll_profile',
    provider: 'agy',
    slug: 'work-seat',
    label: 'AGY Work Seat',
  });
  assert.equal(enrolledAgy.ok, true, JSON.stringify(enrolledAgy));
  assert.equal(enrolledAgy.result?.provider, 'antigravity');

  // 3. local-command discovers Claude Desktop & nvm CLIs from TEHARNESS_REAL_HOME under isolated Antigravity seat HOME
  const { discoverVendorClis, resolveLocalCommand } = await import('../server/lib/local-command.mjs');
  const realHome = path.join(tmpDir, 'real-home');
  const seatHome = path.join(realHome, '.local', 'share', 'teharness', 'homes', 'gemini', 'seat-1');
  const claudeVerDir = path.join(realHome, '.config', 'Claude', 'claude-code', '2.1.337');
  const nvmBinDir = path.join(realHome, '.nvm', 'versions', 'node', 'v22.9.0', 'bin');
  fs.mkdirSync(seatHome, { recursive: true, mode: 0o700 });
  fs.mkdirSync(claudeVerDir, { recursive: true });
  fs.mkdirSync(nvmBinDir, { recursive: true });
  const fakeClaude = path.join(claudeVerDir, 'claude');
  const fakeGrok = path.join(nvmBinDir, 'grok');
  fs.writeFileSync(fakeClaude, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(fakeGrok, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const seatEnv = {
    HOME: seatHome,
    TEHARNESS_REAL_HOME: realHome,
    PATH: '/nonexistent/bin',
  };
  assert.equal(resolveLocalCommand('claude', seatEnv, { platform: 'linux', systemBinDirs: [], optDirs: [], usrShareDirs: [] })?.executable, fakeClaude);
  assert.equal(resolveLocalCommand('grok', seatEnv, { platform: 'linux', systemBinDirs: [], optDirs: [], usrShareDirs: [] })?.executable, fakeGrok);
  const discClaude = discoverVendorClis('claude', { platform: 'linux', env: seatEnv, systemBinDirs: [], optDirs: [], usrShareDirs: [] });
  assert.ok(discClaude.some((c) => c.path === fakeClaude));

  // 4. Hub POST /api/archived-leads/:id/resume normalizes agy/gemini, infers cross-vendor model, and preserves fleetModePinned
  const stateDir = path.join(tmpDir, 'hub-state');
  const wsDir = path.join(tmpDir, 'ws');
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(wsDir, { recursive: true });
  hub = createHarnessServer({
    port: 0,
    stateDir,
    defaultWorkspace: wsDir,
    tesiProfile: null,
    execMode: 'preview',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    operatorAuth: 'transition',
  });
  const started = await hub.listen();
  const api = async (method, p, body) => {
    const res = await fetch(`http://127.0.0.1:${started.port}${p}`, {
      method,
      headers: {
        'x-teharness-client': '1',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json() };
  };

  // Spawn a Claude lead with pinned fleetMode + customLimit, archive it, then resume with model-only Antigravity model
  const spawned = await api('POST', '/api/leads', {
    name: 'W42 Resume Test',
    provider: 'claude',
    model: 'claude-opus-5-5',
    workspace: wsDir,
    fleetMode: 'max-ship',
    fleetCustomLimit: 6,
  });
  assert.equal(spawned.status, 201, JSON.stringify(spawned.json));
  const leadId = spawned.json.lead.id;

  const del1 = await api('DELETE', `/api/leads/${leadId}`);
  assert.equal(del1.status, 200);

  const resModelOnly = await api('POST', `/api/archived-leads/${leadId}/resume`, {
    model: 'gemini-4-carbon-high',
  });
  assert.equal(resModelOnly.status, 200, JSON.stringify(resModelOnly.json));
  assert.equal(resModelOnly.json.lead.provider, 'antigravity');
  assert.equal(resModelOnly.json.lead.model, 'gemini-4-carbon');
  assert.equal(resModelOnly.json.lead.effort, 'high');
  assert.equal(resModelOnly.json.lead.fleetMode, 'max');
  assert.equal(resModelOnly.json.lead.fleetModePinned, true);
  assert.equal(resModelOnly.json.lead.fleetCustomLimit, 6);

  // Archive again and resume explicitly with provider: 'agy'
  const del2 = await api('DELETE', `/api/leads/${leadId}`);
  assert.equal(del2.status, 200);
  const resAgyAlias = await api('POST', `/api/archived-leads/${leadId}/resume`, {
    provider: 'agy',
    model: 'gemini-3-1-pro-medium',
  });
  assert.equal(resAgyAlias.status, 200, JSON.stringify(resAgyAlias.json));
  assert.equal(resAgyAlias.json.lead.provider, 'antigravity');
  assert.equal(resAgyAlias.json.lead.model, 'gemini-4-carbon');
  assert.equal(resAgyAlias.json.lead.effort, 'medium');

  // GET /api/native-commands?provider=agy filters cleanly to antigravity
  const natAgy = await api('GET', '/api/native-commands?provider=agy');
  assert.equal(natAgy.status, 200);
  assert.ok(Object.hasOwn(natAgy.json.providers || {}, 'antigravity'));
  assert.equal(Object.hasOwn(natAgy.json.providers || {}, 'claude'), false);
});

test('Wave 43: teharness savings authenticates via operator token & TEHARNESS_URL, workspace/microvm/auth honor TEHARNESS_URL, and worker-command infers cross-vendor provider from model-only requests', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-w43-'));
  const wsDir = path.join(tmpDir, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  let hub = null;
  t.after(async () => {
    if (hub) await hub.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // Start a hub with operatorAuth: 'policy' (strict token required on /api/savings & /api/state)
  hub = createHarnessServer({
    port: 0,
    stateDir: tmpDir,
    defaultWorkspace: wsDir,
    tesiProfile: null,
    execMode: 'preview',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    operatorAuth: 'policy',
  });
  const bound = await hub.listen();
  const hubUrl = `http://127.0.0.1:${bound.port}`;

  // Verify unauthenticated /api/savings returns 401 under policy mode
  const unauthRes = await fetch(`${hubUrl}/api/savings`);
  assert.equal(unauthRes.status, 401);

  // Verify `teharness savings --json` and `teharness workspace list --json` succeed via TEHARNESS_URL + TEHARNESS_STATE_DIR
  const cliScript = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'teharness.mjs');
  const runCli = (cliArgs) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliScript, ...cliArgs], {
      env: {
        ...process.env,
        TEHARNESS_URL: hubUrl,
        TEHARNESS_STATE_DIR: tmpDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });

  const savOut = await runCli(['savings', '--json']);
  assert.equal(savOut.code, 0, savOut.stderr);
  const savJson = JSON.parse(savOut.stdout.trim());
  assert.equal(savJson.schema, 'teharness.savings.snapshot.v1');

  const wsOut = await runCli(['workspace', 'list', '--json']);
  assert.equal(wsOut.code, 0, wsOut.stderr);
  const wsJson = JSON.parse(wsOut.stdout.trim());
  assert.equal(wsJson.ok, true);
  assert.ok(Array.isArray(wsJson.workspaces) && wsJson.workspaces.length >= 1);

  const authOut = await runCli(['auth', 'status']);
  assert.equal(authOut.code, 0, authOut.stderr);
});

test('Wave 44: buildBwrapCliLaunchSpec executes ~/.local/bin & ~/bin CLIs under isolated seat HOME without mounting ~/.local/share/knowledge, ~/.local/state, or sibling seats', async (t) => {
  const { buildBwrapCliLaunchSpec, findBwrapBinary } = await import('../server/lib/portal-fence.mjs');
  const { spawnSync } = await import('node:child_process');
  if (!findBwrapBinary()) {
    t.skip('bwrap not available on this host');
    return;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'th-bwrap-w44-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }));

  const fakeRealHome = path.join(root, 'user-home');
  const wsDir = path.join(fakeRealHome, 'ws-isolated');
  const sibWsDir = path.join(fakeRealHome, 'ws-sibling');
  const localBinDir = path.join(fakeRealHome, '.local', 'bin');
  const userBinDir = path.join(fakeRealHome, 'bin');
  const hostKnowledgeDir = path.join(fakeRealHome, '.local', 'share', 'knowledge');
  const hostStateDir = path.join(fakeRealHome, '.local', 'state', 'teharness');
  const seatA = path.join(fakeRealHome, '.local', 'share', 'teharness', 'homes', 'gemini', 'seat-a');
  const seatB = path.join(fakeRealHome, '.local', 'share', 'teharness', 'homes', 'gemini', 'seat-b');
  for (const d of [wsDir, sibWsDir, localBinDir, userBinDir, hostKnowledgeDir, hostStateDir, seatA, seatB]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  fs.writeFileSync(path.join(hostKnowledgeDir, 'brief.md'), 'HOST_KNOWLEDGE_SECRET');
  fs.writeFileSync(path.join(hostStateDir, 'operator-token'), 'HOST_OPERATOR_SECRET');
  fs.writeFileSync(path.join(seatB, 'oauth.json'), 'SEAT_B_SECRET');
  fs.writeFileSync(path.join(sibWsDir, 'secret.txt'), 'SIBLING_WS_SECRET');
  fs.writeFileSync(path.join(wsDir, 'allowed.txt'), 'ALLOWED_WS_OK');

  const scriptBody = [
    '#!/bin/sh',
    `cat "${path.join(wsDir, 'allowed.txt')}"`,
    `(cat "${path.join(hostKnowledgeDir, 'brief.md')}" 2>/dev/null || echo KNOWLEDGE_BLOCKED)`,
    `(cat "${path.join(hostStateDir, 'operator-token')}" 2>/dev/null || echo STATE_BLOCKED)`,
    `(cat "${path.join(seatB, 'oauth.json')}" 2>/dev/null || echo SEAT_B_BLOCKED)`,
    `(cat "${path.join(sibWsDir, 'secret.txt')}" 2>/dev/null || echo SIBLING_WS_BLOCKED)`,
    '',
  ].join('\n');
  fs.writeFileSync(path.join(localBinDir, 'probe-local-cli'), scriptBody, { mode: 0o755 });
  fs.writeFileSync(path.join(userBinDir, 'probe-home-cli'), scriptBody, { mode: 0o755 });

  for (const [cliName, binDir] of [['probe-local-cli', localBinDir], ['probe-home-cli', userBinDir]]) {
    const spec = buildBwrapCliLaunchSpec({
      command: cliName,
      args: [],
      cwd: wsDir,
      env: {
        PATH: `${binDir}:/usr/bin:/bin`,
        HOME: seatA,
        TEHARNESS_REAL_HOME: fakeRealHome,
      },
      allowedRoot: wsDir,
      shareNet: false,
      required: true,
    });
    const res = spawnSync(spec.command, spec.args, { env: spec.env, encoding: 'utf8' });
    assert.equal(res.status, 0, `${cliName} failed: ${res.stderr}`);
    assert.match(res.stdout, /ALLOWED_WS_OK/);
    assert.match(res.stdout, /KNOWLEDGE_BLOCKED/, `${cliName} leaked host ~/.local/share/knowledge`);
    assert.match(res.stdout, /STATE_BLOCKED/, `${cliName} leaked host ~/.local/state`);
    assert.match(res.stdout, /SEAT_B_BLOCKED/, `${cliName} leaked sibling Antigravity seat`);
    assert.match(res.stdout, /SIBLING_WS_BLOCKED/, `${cliName} leaked sibling workspace`);
  }
});

test('Wave 46: presentAvailableModels unblocks healthy seats with expired pre-reset quotaWindows.resetAt and POST /api/telogins deduplicates ±3s future resetAt countdown jitter', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-w46-'));
  let hub = null;
  t.after(async () => {
    if (hub) await hub.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1. Expired pre-reset quotaWindows.resetAt does not block presentAvailableModels
  const { createLocalTeloginsStore } = await import('../server/lib/telogins-local.mjs');
  const tlDir = path.join(tmpDir, 'tl');
  fs.mkdirSync(tlDir, { recursive: true, mode: 0o700 });
  const tl = createLocalTeloginsStore({ stateDir: tlDir });
  const nowMs = Date.parse('2026-12-07T05:35:00Z');
  tl.applyMutation({
    action: 'upsert',
    id: 'tl-grok-stale-window',
    provider: 'grok',
    label: 'Grok Seat (stale pre-reset display window)',
    enabled: true,
    catalog: {
      status: 'ready',
      remainingPct: null,
      windows: {
        sevenDay: { remainingPct: 0, resetAt: '2026-12-06T23:11:37Z' }, // expired >6h ago
      },
    },
  });
  const availAfterReset = tl.presentAvailableModels({ role: 'both', nowMs });
  assert.ok(
    availAfterReset.some((m) => Array.isArray(m.seatIds) && m.seatIds.includes('tl-grok-stale-window')),
    `expected seat with expired quotaWindows.resetAt to be available, got ${JSON.stringify(availAfterReset)}`
  );

  // When resetAt is still in the future, 100% sevenDayPct MUST still block availability
  tl.applyMutation({
    action: 'upsert',
    id: 'tl-grok-active-limit',
    provider: 'grok',
    label: 'Grok Seat (active 7d exhaustion)',
    enabled: true,
    catalog: {
      status: 'ready',
      remainingPct: 0,
      windows: {
        sevenDay: { remainingPct: 0, resetAt: '2026-12-10T23:11:37Z' },
      },
    },
  });
  const availFuture = tl.presentAvailableModels({ role: 'both', nowMs });
  const grokRow = availFuture.find((m) => m.provider === 'grok');
  assert.equal(grokRow?.seatIds?.includes('tl-grok-active-limit'), false);

  // 2. POST /api/telogins deduplicates ±3s relative-countdown jitter on multi-day future resetAt
  const hubDir = path.join(tmpDir, 'hub');
  const wsDir = path.join(tmpDir, 'ws');
  fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(wsDir, { recursive: true });
  hub = createHarnessServer({
    port: 0,
    stateDir: hubDir,
    defaultWorkspace: wsDir,
    tesiProfile: null,
    execMode: 'preview',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    operatorAuth: 'transition',
  });
  const bound = await hub.listen();
  const baseFutureMs = Math.floor((Date.now() + 5 * 86_400_000) / 60_000) * 60_000;
  const resetT1 = new Date(baseFutureMs + 2000).toISOString();
  const resetT2 = new Date(baseFutureMs + 5000).toISOString();

  const postTelogins = async (resetIso, obsIso) => {
    const r = await fetch(`http://127.0.0.1:${bound.port}/api/telogins`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-teharness-client': '1' },
      body: JSON.stringify({
        action: 'upsert',
        id: 'tl-agy-jitter',
        provider: 'antigravity',
        label: 'AGY Jitter Test',
        catalog: {
          status: 'ready',
          observedAt: obsIso,
          remainingPct: 83.9,
          windows: { sevenDay: { remainingPct: 83.9, resetAt: resetIso } },
        },
      }),
    });
    return r.json();
  };

  const first = await postTelogins(resetT1, '2026-12-07T05:25:00Z');
  assert.equal(first.ok, true);
  assert.equal(Boolean(first.unchanged), false);

  const second = await postTelogins(resetT2, '2026-12-07T05:35:00Z');
  assert.equal(second.ok, true);
  assert.equal(second.unchanged, true, '±3s future resetAt countdown jitter must mark mutation unchanged');
});

test('Wave 47: Fleet accountAcceptsModel accepts effort-suffixed Gemini models against base slugs, fleet-account-continuation unifies agy/gemini/antigravity seats & resets, and web/app.js normalizes provider="agy"', async () => {
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const width = req('../server/vendor/fleet/runtime/src/lib/fleet-tree-width.js');
  const cont = req('../server/vendor/fleet/runtime/src/lib/fleet-account-continuation.js');

  // 1. fleet-tree-width accountAcceptsModel & presentedModelRefusal handle effort-suffixed Gemini models against readAgyWorkers base slugs
  const agyBaseEntry = {
    provider: 'agy',
    account: 'alpha-seat',
    seats: ['fleet-worker'],
    models: ['gemini-4-neon', 'gemini-4-carbon'],
  };
  assert.equal(width.accountAcceptsModel(agyBaseEntry, 'gemini-4-neon-high'), true);
  assert.equal(width.accountAcceptsModel(agyBaseEntry, 'gemini-4-neon-ultra'), true);
  assert.equal(width.accountAcceptsModel(agyBaseEntry, 'gemini-4-carbon-medium'), true);
  assert.equal(width.accountAcceptsModel(agyBaseEntry, 'gemini-4-argon-high'), false);
  assert.equal(width.presentedModelRefusal([agyBaseEntry], 'agy', 'gemini-4-neon-high'), null);
  assert.notEqual(width.presentedModelRefusal([agyBaseEntry], 'agy', 'gemini-4-argon-high'), null);

  // Explicit effort-narrowed entries must NOT widen to unauthorized higher efforts
  const agyNarrowEntry = {
    provider: 'agy',
    account: 'narrow-seat',
    seats: ['fleet-worker'],
    models: ['gemini-4-neon-medium'],
  };
  assert.equal(width.accountAcceptsModel(agyNarrowEntry, 'gemini-4-neon-medium'), true);
  assert.equal(width.accountAcceptsModel(agyNarrowEntry, 'gemini-4-neon-ultra'), false);

  // 2. fleet-account-continuation bridges agy <-> gemini <-> antigravity seat lists, effort-suffixed models, and excluded resets
  const nowMs = Date.parse('2026-12-07T05:50:00Z');
  const availableListFromRawTelogins = {
    accounts: [
      { provider: 'gemini', account: 'exhausted-seat', seats: ['fleet-worker'], models: ['gemini-4-neon'] },
      { provider: 'gemini', account: 'healthy-business-seat', seats: ['fleet-worker'], models: ['gemini-4-neon', 'gemini-4-carbon'] },
    ],
    excluded: [
      { provider: 'gemini', account: 'exhausted-seat', until: '2026-12-07T08:00:00Z' },
    ],
  };

  const chosen = cont.chooseAccount(availableListFromRawTelogins, {
    providers: ['agy'],
    exhausted: { provider: 'agy', account: 'exhausted-seat' },
    model: 'gemini-4-neon-high',
    currentProvider: 'agy',
  });
  assert.ok(chosen, 'chooseAccount must match gemini list entries for an agy worker');
  assert.equal(chosen.account, 'healthy-business-seat');
  assert.equal(chosen.provider, 'agy', 'chosen entry must normalize provider to agy so verifyAgyLaunch succeeds');

  const earliest = cont.earliestReset(availableListFromRawTelogins, null, nowMs, ['agy']);
  assert.equal(earliest, '2026-12-07T08:00:00.000Z');

  assert.equal(
    cont.ownAccountListed(availableListFromRawTelogins, {
      provider: 'agy',
      account: 'healthy-business-seat',
      model: 'gemini-4-carbon-high',
    }),
    true
  );

  // 3. web/app.js normalizeTeloginsPayload normalizes item.provider === "agy" to "antigravity"
  const webAppSrc = fs.readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  assert.match(webAppSrc, /const normItemProv = rawProv\.toLowerCase\(\) === 'agy' \? 'antigravity' : rawProv;/);
});

test('Wave 48: buildBwrapCliLaunchSpec exposes <base>/current symlink for release roots, isolates sibling mcp-leads/*.json capability tokens, and POST /api/telogins deduplicates limitedResetText countdown jitter', async (t) => {
  const { spawnSync } = await import('node:child_process');
  const { buildBwrapCliLaunchSpec, findBwrapBinary } = await import('../server/lib/portal-fence.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-w48-'));
  let hub = null;
  t.after(async () => {
    if (hub) await hub.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1. Real bwrap test: <base>/current symlink works inside fence while sibling mcp-leads/*.json stays unmounted
  if (process.platform === 'linux' && findBwrapBinary()) {
    const releaseDir = path.join(tmpDir, 'teharness-install', 'releases', '20261207T060000Z');
    const currentLink = path.join(tmpDir, 'teharness-install', 'current');
    const stateRoot = path.join(tmpDir, 'state');
    const mcpLeadsDir = path.join(stateRoot, 'mcp-leads');
    const wsDir = path.join(tmpDir, 'ws-fenced');
    fs.mkdirSync(path.join(releaseDir, 'server', 'lib'), { recursive: true });
    fs.mkdirSync(mcpLeadsDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(releaseDir, 'server', 'lib', 'operator-mcp.mjs'), '// OPERATOR_MCP_LIVE_OK\n');
    fs.symlinkSync(releaseDir, currentLink);

    const leadACatalog = path.join(mcpLeadsDir, 'lead-a-act.json');
    const leadBCatalog = path.join(mcpLeadsDir, 'lead-b-act.json');
    const opTokenFile = path.join(stateRoot, 'operator-token');
    fs.writeFileSync(leadACatalog, '{"lead":"A_OWN_CATALOG"}', { mode: 0o600 });
    fs.writeFileSync(leadBCatalog, '{"lead":"B_SIBLING_TOKEN_SECRET"}', { mode: 0o600 });
    fs.writeFileSync(opTokenFile, 'thop_secret_operator_token_value', { mode: 0o600 });

    const spec = buildBwrapCliLaunchSpec({
      command: '/bin/sh',
      args: [
        '-c',
        [
          `cat "${path.join(currentLink, 'server', 'lib', 'operator-mcp.mjs')}"`,
          `cat "${leadACatalog}"`,
          `echo ""`,
          `(cat "${leadBCatalog}" 2>/dev/null || echo SIBLING_MCP_CATALOG_BLOCKED)`,
          `(cat "${opTokenFile}" 2>/dev/null || echo OPERATOR_TOKEN_BLOCKED)`,
        ].join(' && '),
      ],
      cwd: wsDir,
      env: {
        PATH: '/usr/bin:/bin',
        HOME: wsDir,
        TEHARNESS_MCP_CONFIG: leadACatalog,
      },
      allowedRoot: wsDir,
      extraRoBinds: [releaseDir],
      shareNet: false,
      required: true,
    });
    const res = spawnSync(spec.command, spec.args, { env: spec.env, encoding: 'utf8' });
    assert.equal(res.status, 0, `bwrap failed: ${res.stderr}`);
    assert.match(res.stdout, /OPERATOR_MCP_LIVE_OK/, 'expected <base>/current/server/lib/operator-mcp.mjs to be readable inside bwrap');
    assert.match(res.stdout, /A_OWN_CATALOG/, 'expected active lead TEHARNESS_MCP_CONFIG to be readable');
    assert.match(res.stdout, /SIBLING_MCP_CATALOG_BLOCKED/, 'sibling lead mcp-leads/*.json leaked into bwrap!');
    assert.doesNotMatch(res.stdout, /B_SIBLING_TOKEN_SECRET/);
    assert.match(res.stdout, /OPERATOR_TOKEN_BLOCKED/);
  }

  // 2. POST /api/telogins deduplicates limitedResetText countdown jitter on limited accounts
  const hubDir = path.join(tmpDir, 'hub');
  const wsHub = path.join(tmpDir, 'ws-hub');
  fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(wsHub, { recursive: true });
  hub = createHarnessServer({
    port: 0,
    stateDir: hubDir,
    defaultWorkspace: wsHub,
    tesiProfile: null,
    execMode: 'preview',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    operatorAuth: 'transition',
  });
  const bound = await hub.listen();
  const baseFutureMs = Math.floor((Date.now() + 4 * 86_400_000) / 60_000) * 60_000;
  const limT1 = new Date(baseFutureMs + 1000).toISOString();
  const limT2 = new Date(baseFutureMs + 4000).toISOString();

  const postLimited = async (resetIso, obsIso) => {
    const r = await fetch(`http://127.0.0.1:${bound.port}/api/telogins`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-teharness-client': '1' },
      body: JSON.stringify({
        action: 'upsert',
        id: 'tl-codex-lim-jitter',
        provider: 'codex',
        label: 'Codex Limited Jitter Test',
        catalog: {
          status: 'limited',
          resetAt: resetIso,
          observedAt: obsIso,
          remainingPct: 0,
          windows: { sevenDay: { remainingPct: 0, resetAt: resetIso } },
        },
      }),
    });
    return r.json();
  };

  const firstLim = await postLimited(limT1, '2026-12-07T05:50:00Z');
  assert.equal(firstLim.ok, true);
  assert.equal(Boolean(firstLim.unchanged), false);

  const secondLim = await postLimited(limT2, '2026-12-07T06:00:00Z');
  assert.equal(secondLim.ok, true);
  assert.equal(secondLim.unchanged, true, 'limitedResetText ±3s future ISO jitter must mark mutation unchanged');
});

test('Wave 49: remote SSH Antigravity delivers clean stdin EOF via TEHARNESS_REMOTE_SINGLE_LINE_STDIN while SSH heartbeats continue, and parseAgyStreamLine handles session_start', async (t) => {
  const { spawn } = await import('node:child_process');
  const { buildDriverLaunchSpec, parseAgyStreamLine } = await import('../server/lib/engine-drivers.mjs');
  const { REMOTE_HEARTBEAT, REMOTE_LEASE_WRAPPER } = await import('../server/lib/remote-lease.mjs');

  // 1. parseAgyStreamLine parses session_start as turn_accepted with session_id / model
  const accepted = parseAgyStreamLine({
    event: 'session_start',
    session_id: 'agy-sess-49',
    model: 'gemini-4-neon-high',
  });
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0].type, 'turn_accepted');
  assert.equal(accepted[0].threadId, 'agy-sess-49');
  assert.equal(accepted[0].model, 'gemini-4-neon-high');

  // 2. buildDriverLaunchSpec('antigravity', { remote }) exports TEHARNESS_REMOTE_SINGLE_LINE_STDIN=1 for wrapper & unsets for child CLI
  const agyRemoteSpec = buildDriverLaunchSpec('antigravity', {
    cwd: '~/Work',
    remote: { sshTarget: 'peer-host' },
  });
  const remoteCmdStr = agyRemoteSpec.args.at(-1);
  assert.match(remoteCmdStr, /export TEHARNESS_REMOTE_SINGLE_LINE_STDIN=1/);
  assert.match(remoteCmdStr, /-u TEHARNESS_REMOTE_SINGLE_LINE_STDIN/);

  const claudeRemoteSpec = buildDriverLaunchSpec('claude', {
    cwd: '~/Work',
    remote: { sshTarget: 'peer-host' },
  });
  assert.doesNotMatch(claudeRemoteSpec.args.at(-1), /export TEHARNESS_REMOTE_SINGLE_LINE_STDIN=1/);

  // 3. Real setsid + REMOTE_LEASE_WRAPPER execution: remote single-line CLI waiting for stdin EOF finishes cleanly while SSH pipe stays open
  if (process.platform === 'linux') {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-w49-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }));
    const token = 'a'.repeat(32);
    // Child CLI reads ALL of stdin until EOF (`cat`) before printing output — hangs forever if FIFO stays open!
    const childCliScript = 'payload=$(cat); printf "GOT_EOF:%s\\n" "$payload"; printf "ENV_LEAK:%s\\n" "${TEHARNESS_REMOTE_SINGLE_LINE_STDIN:-CLEAN}"';
    const proc = spawn(
      'setsid',
      ['--wait', '/bin/bash', '-c', REMOTE_LEASE_WRAPPER, 'teharness-lease', token, 'env', '-u', 'TEHARNESS_REMOTE_SINGLE_LINE_STDIN', '/bin/bash', '-c', childCliScript],
      {
        env: { ...process.env, TMPDIR: tmpDir, TEHARNESS_REMOTE_SINGLE_LINE_STDIN: '1', TEHARNESS_REMOTE_LEASE_SEC: '10' },
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    );

    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    proc.stderr.on('data', (c) => { stderr += c.toString('utf8'); });

    proc.stdin.write(`${REMOTE_HEARTBEAT}\n`);
    proc.stdin.write('{"event":"user","prompt":"hello-ssh-agy"}\n');
    // Keep proc.stdin OPEN (sending heartbeats, never calling proc.stdin.end())!
    const hb = setInterval(() => {
      if (proc.stdin.writable) proc.stdin.write(`${REMOTE_HEARTBEAT}\n`);
    }, 100);

    const closedOutcome = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        clearInterval(hb);
        try { proc.kill('SIGKILL'); } catch {}
        reject(new Error(`REMOTE_LEASE_WRAPPER hung waiting for stdin EOF! stdout=${stdout} stderr=${stderr}`));
      }, 4000);
      proc.on('close', (code, signal) => {
        clearTimeout(timer);
        clearInterval(hb);
        resolve({ code, signal });
      });
    });

    assert.match(stdout, /GOT_EOF:\{"event":"user","prompt":"hello-ssh-agy"\}/);
    assert.match(stdout, /ENV_LEAK:CLEAN/);
    assert.match(stderr, new RegExp(`TEHARNESS_REMOTE_EXIT=${token}\\t0`));
    assert.doesNotMatch(stderr, /TEHARNESS_REMOTE_LEASE_EXPIRED/);
    assert.ok(closedOutcome.code !== null || closedOutcome.signal === 'SIGKILL');
  }
});

test('Wave 50: nextSubscriptionModel fails over gemini-4-carbon -> gemini-4-neon (never degrading to Flash first) & resolves effort-suffixed IDs, and POST /api/telogins ignores rolling 5h resetAt drift on idle 100% windows', async (t) => {
  const { nextSubscriptionModel } = await import('../server/lib/subscription-continuation.mjs');
  const { builtinCatalog } = await import('../server/lib/model-catalog.mjs');

  const agyModels = builtinCatalog().antigravity;
  const fromCarbon = await nextSubscriptionModel({ provider: 'antigravity' }, agyModels, 'gemini-4-carbon');
  assert.equal(fromCarbon?.id, 'gemini-4-neon', 'gemini-4-carbon capacity failover must prefer flagship gemini-4-neon over gemini-4-hydrogen Flash');

  const fromNeonSuffixed = await nextSubscriptionModel({ provider: 'agy' }, agyModels, 'gemini-4-neon-xhigh');
  assert.equal(fromNeonSuffixed?.id, 'gemini-4-carbon');

  // Rolling now+5h fiveHour.resetAt on idle remainingPct===100 windows must not trigger churn
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-w50-'));
  let hub = null;
  t.after(async () => {
    if (hub) await hub.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const hubDir = path.join(tmpDir, 'hub');
  const wsDir = path.join(tmpDir, 'ws');
  fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(wsDir, { recursive: true });
  hub = createHarnessServer({
    port: 0,
    stateDir: hubDir,
    defaultWorkspace: wsDir,
    tesiProfile: null,
    execMode: 'preview',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    operatorAuth: 'transition',
  });
  const bound = await hub.listen();
  const base7d = new Date(Math.floor((Date.now() + 5 * 86_400_000) / 300_000) * 300_000).toISOString();
  const rolling5hT1 = new Date(Date.now() + 5 * 3600_000).toISOString();
  const rolling5hT2 = new Date(Date.now() + 5 * 3600_000 + 10 * 60_000).toISOString(); // +10m later!

  const upsertIdleSeat = async (fiveHourReset, fiveHourRem = 100) => {
    const r = await fetch(`http://127.0.0.1:${bound.port}/api/telogins`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-teharness-client': '1' },
      body: JSON.stringify({
        action: 'upsert',
        id: 'tl-agy-idle-5h',
        provider: 'antigravity',
        label: 'Idle 5h Rolling Seat',
        catalog: {
          status: 'ready',
          remainingPct: 83.9,
          windows: {
            fiveHour: { remainingPct: fiveHourRem, resetAt: fiveHourReset },
            sevenDay: { remainingPct: 83.9, resetAt: base7d },
          },
        },
      }),
    });
    return r.json();
  };

  const r1 = await upsertIdleSeat(rolling5hT1, 100);
  assert.equal(r1.ok, true);
  assert.equal(Boolean(r1.unchanged), false);

  const r2 = await upsertIdleSeat(rolling5hT2, 100);
  assert.equal(r2.ok, true);
  assert.equal(r2.unchanged, true, '+10m rolling fiveHour.resetAt on idle remainingPct===100 window must be deduplicated');

  const r3 = await upsertIdleSeat(rolling5hT2, 95);
  assert.equal(r3.ok, true);
  assert.equal(Boolean(r3.unchanged), false, 'real usage change (100 -> 95) must still record mutation');
});

test('Wave 51: Doctor Antigravity tier excludes Flash from preferredModels, matches base-slug availableModels, normalizes agy accounts, and honors run_command NotificationTimeoutSeconds', async () => {
  const {
    DOCTOR_MODEL_TIERS,
    resolveDoctorModelTier,
    resolveAllDoctorModelTiers,
    createDoctorEngine,
  } = await import('../server/lib/doctor-engine.mjs');
  const { EXTRA_CLI_CATALOG } = await import('../server/lib/telogins-local.mjs');

  // 1. DOCTOR_MODEL_TIERS.antigravity.preferredModels contains zero Flash/hydrogen models and ranks Carbon ahead of Neon-high
  assert.deepEqual(
    DOCTOR_MODEL_TIERS.antigravity.preferredModels,
    ['gemini-4-neon-xhigh', 'gemini-4-carbon-high', 'gemini-4-neon-high']
  );
  const gemExtra = EXTRA_CLI_CATALOG.find((c) => c.id === 'gemini');
  assert.equal(gemExtra?.defaultModel, 'gemini-4-neon');

  // 2. resolveDoctorModelTier matches base-slug availableModels (e.g. ['gemini-4-carbon']) to 'gemini-4-carbon-high'
  const carbonTier = resolveDoctorModelTier('agy', { availableModels: ['gemini-4-carbon'] });
  assert.equal(carbonTier.provider, 'antigravity');
  assert.equal(carbonTier.model, 'gemini-4-carbon-high');
  assert.equal(carbonTier.verifiedInCatalog, true);

  // 3. resolveAllDoctorModelTiers normalizes provider: 'agy' accounts & detectedClis.agy
  const allTiers = resolveAllDoctorModelTiers({
    teloginsSnapshot: {
      detectedClis: { agy: { installed: true, healthy: true, version: '1.5.25' } },
      accounts: [{ id: 'tl-agy-1', provider: 'agy', enabled: true, health: 'healthy' }],
    },
  });
  assert.equal(allTiers.antigravity.cliInstalled, true);
  assert.equal(allTiers.antigravity.accountEnabled, true);
  assert.equal(allTiers.antigravity.accountHealth, 'healthy');

  // 4. Doctor inspectOpenTools / evaluateRunStall honors Antigravity run_command NotificationTimeoutSeconds > 1800s without false stall
  const nowMs = Date.parse('2026-12-07T06:25:00Z');
  const startedAt = nowMs - 2400 * 1000; // 40m elapsed (> 1800s default openToolTimeoutSec, < 3600s NotificationTimeoutSeconds)
  const lead = {
    id: 'lead-agy-long-cmd',
    name: 'AGY Long Cmd Lead',
    provider: 'antigravity',
    status: 'working',
    messages: [
      {
        id: 'm1',
        role: 'assistant',
        streaming: true,
        toolEvents: [
          {
            id: 'tc1',
            name: 'run_command',
            status: 'running',
            input: JSON.stringify({ CommandLine: 'make full-bench', NotificationTimeoutSeconds: 3600, WaitMsBeforeAsync: 10000 }),
          },
        ],
      },
    ],
  };
  let cancelled = false;
  const activeRuns = new Map([
    ['lead-agy-long-cmd', {
      startedAt,
      lastActivityAt: startedAt,
      openTools: new Set(['tc1']),
      cancel: () => { cancelled = true; },
    }],
  ]);
  const stateObj = { leads: [lead], doctorPolicy: { enabled: true, autoHeal: true, openToolTimeoutSec: 1800 } };
  const doc = createDoctorEngine({
    getState: () => stateObj,
    teloginsStore: {
      getPublicSnapshot: () => ({
        detectedClis: { antigravity: { installed: true, healthy: true } },
        accounts: [{ id: 'tl-agy-1', provider: 'antigravity', enabled: true, health: 'healthy' }],
      }),
    },
    store: { getHealth: () => ({ healthy: true }), appendEvent: () => {} },
    apiClient: { telemetry: { hostCpuCount: 16, hostLoad1m: 1.0, hostRamUsedGiB: 8, hostRamTotalGiB: 32 } },
    getActiveRuns: () => activeRuns,
    nowMsFn: () => nowMs,
  });
  const diag = await doc.runDiagnostics();
  assert.equal(cancelled, false, 'Doctor must not cancel Antigravity run_command within its NotificationTimeoutSeconds');
  assert.equal(diag.checks?.activeToolWaits?.[0]?.requestedWaitSec, 3600);
});
