import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { createHarnessServer } from '../server/teharness-server.mjs';
import {
  BASE_RESTART_BACKOFF_MS,
  HEALTHY_RUN_RESET_MS,
  MAX_RAPID_RECOVERY_ATTEMPTS,
  MAX_RESTART_BACKOFF_MS,
  MAX_TOTAL_RECOVERY_ATTEMPTS,
  reconcileRestart,
  restartBackoffMs,
  RESTART_NOTE,
  RESTART_STATUS,
} from '../server/lib/restart-recovery.mjs';
import { createDoctorEngine } from '../server/lib/doctor-engine.mjs';
import { stripHandoffBoilerplate } from '../server/lib/conversation-handoff.mjs';
import {
  checkCommandGuard,
  checkFileMutationGuard,
  detectOwnSystemdUnit,
  findSealedReleaseRoot,
} from '../server/lib/runtime-self-guard.mjs';
import { fileURLToPath } from 'node:url';
import { runTesoloApiTurn } from '../server/lib/tesolo-api-turn.mjs';
import { healthyResources } from './fixture-resources.mjs';
import { readHarnessState } from './fixture-state-path.mjs';

function makeTempDir(prefix) {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

async function until(probe, { timeoutMs = 15_000, intervalMs = 25, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await probe();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}

async function apiJson(url, route, body = null, expectedStatus = 200) {
  const res = await fetch(`${url}${route}`, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  assert.equal(res.status, expectedStatus, `${route} -> ${res.status}: ${JSON.stringify(data)}`);
  return { res, data };
}

function makeFakeClaudeSpawn(turns, { finish = false, sessionId = 'sess-durable' } = {}) {
  return (_cmd, args) => {
    const proc = Object.assign(new EventEmitter(), {
      killed: false,
      exitCode: null,
      signalCode: null,
      pid: 42000 + turns.length,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    const end = (code = 0, sig = null) => {
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      proc.exitCode = code;
      proc.signalCode = sig;
      proc.stdout.end();
      proc.stderr.end();
      proc.emit('exit', code, sig);
      proc.emit('close', code, sig);
    };
    proc.kill = (sig = 'SIGTERM') => {
      proc.killed = true;
      setImmediate(() => end(null, sig));
      return true;
    };
    proc.stdin.on('data', (chunk) => {
      turns.push({ args: [...args], text: String(chunk) });
      proc.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId }) + '\n');
      proc.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'working step' }] } }) + '\n');
      if (finish) {
        proc.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: 'done' }) + '\n');
        queueMicrotask(() => end(0, null));
      }
    });
    return proc;
  };
}

test('planned/doctor restarts never burn attempts or stop leads even with zero progress and <30s runtime', () => {
  let state = {
    execMode: 'live-cli',
    resumeOnRestart: true,
    board: [],
    restartEvents: [],
    leads: [{
      id: 'lead-planned',
      name: 'Overnight Guard',
      provider: 'custom',
      status: 'working',
      messages: [
        { id: 'u1', role: 'user', text: 'Keep watching live endpoints' },
        { id: 'm1', role: 'assistant', streaming: true, text: '' },
      ],
      workers: [],
      queue: [],
      inflight: {
        id: 'turn-1',
        prompt: 'Keep watching live endpoints',
        userId: 'u1',
        assistantId: 'm1',
        execMode: 'live-cli',
        attempt: 0,
        totalAttempts: 0,
        startedAt: new Date(Date.now() - 1_500).toISOString(),
        at: new Date(Date.now() - 1_500).toISOString(),
      },
    }],
  };

  for (let i = 1; i <= 12; i += 1) {
    reconcileRestart(state, 'live-cli', new Set(), { planned: true });
    const lead = state.leads[0];
    assert.equal(lead.queue.length, 1, `planned restart #${i} must re-queue`);
    assert.equal(lead.stoppedByRestart, undefined, `planned restart #${i} must never stop lead`);
    assert.equal(lead.queue[0].totalAttempts, 0, `planned restart #${i} must not burn totalAttempts`);
    assert.equal(lead.queue[0].notBeforeMs, undefined, `planned restart #${i} must not add crash cooldown`);
    // Simulate re-staging the turn right before the next planned restart (<2s, still zero output).
    const next = lead.queue.shift();
    const msgId = `m${i + 1}`;
    lead.status = 'working';
    lead.messages.push({ id: msgId, role: 'assistant', streaming: true, text: '' });
    lead.inflight = {
      id: next.id,
      prompt: next.text,
      userId: 'u1',
      assistantId: msgId,
      execMode: 'live-cli',
      attempt: next.attempt,
      totalAttempts: next.totalAttempts,
      startedAt: new Date(Date.now() - 1_000).toISOString(),
      at: new Date(Date.now() - 1_000).toISOString(),
    };
  }
});

test('10 rapid unplanned crashes apply bounded exponential backoff and never permanently stop leads or workers', () => {
  assert.equal(restartBackoffMs(0), 0);
  assert.equal(restartBackoffMs(MAX_RAPID_RECOVERY_ATTEMPTS - 1), 0);
  assert.equal(restartBackoffMs(MAX_RAPID_RECOVERY_ATTEMPTS), BASE_RESTART_BACKOFF_MS);
  assert.equal(restartBackoffMs(MAX_RAPID_RECOVERY_ATTEMPTS + 1), BASE_RESTART_BACKOFF_MS * 2);
  assert.equal(restartBackoffMs(MAX_RAPID_RECOVERY_ATTEMPTS + 10), MAX_RESTART_BACKOFF_MS);

  const state = {
    execMode: 'live-cli',
    resumeOnRestart: true,
    board: [],
    restartEvents: [],
    leads: [{
      id: 'lead-crash-storm',
      name: 'Crash Storm',
      provider: 'claude',
      status: 'working',
      messages: [
        { id: 'u1', role: 'user', text: 'Stay alive overnight' },
        { id: 'm1', role: 'assistant', streaming: true, text: '' },
      ],
      workers: [{
        id: 'w1',
        name: 'Worker 1',
        status: 'running',
        placement: 'local',
        output: '',
        logs: [],
        startedAt: new Date().toISOString(),
        restartDispatch: {
          body: { task: 'check' },
          execMode: 'live-cli',
          attempt: 0,
          totalAttempts: 0,
          startedAt: new Date().toISOString(),
        },
      }],
      queue: [],
      inflight: {
        id: 't1',
        prompt: 'Stay alive overnight',
        userId: 'u1',
        assistantId: 'm1',
        execMode: 'live-cli',
        attempt: 0,
        totalAttempts: 0,
        startedAt: new Date().toISOString(),
        at: new Date().toISOString(),
      },
    }],
  };

  for (let i = 1; i <= 10; i += 1) {
    reconcileRestart(state, 'live-cli');
    const lead = state.leads[0];
    assert.equal(lead.queue.length, 1, `crash #${i} must keep lead queued`);
    assert.equal(lead.stoppedByRestart, undefined, `crash #${i} must never set stoppedByRestart`);
    assert.doesNotMatch(lead.messages.at(-1).text, /Automatic retry has ended/);
    if (i > MAX_RAPID_RECOVERY_ATTEMPTS) {
      assert.ok(Number(lead.queue[0].notBeforeMs) > Date.now(), `crash #${i} applies bounded cooldown`);
    }
    const w = lead.workers[0];
    assert.equal(w.restartDispatch.pending, true, `crash #${i} keeps worker pending`);
    if (i > MAX_RAPID_RECOVERY_ATTEMPTS) {
      assert.ok(Number(w.restartDispatch.notBeforeMs) > Date.now(), `crash #${i} applies worker cooldown`);
    }
    // Re-stage both for next crash iteration
    const next = lead.queue.shift();
    lead.status = 'working';
    const nextMsgId = `m${i + 1}`;
    lead.messages.push({ id: nextMsgId, role: 'assistant', streaming: true, text: '' });
    lead.inflight = {
      id: next.id,
      prompt: next.text,
      userId: 'u1',
      assistantId: nextMsgId,
      execMode: 'live-cli',
      attempt: next.attempt,
      totalAttempts: next.totalAttempts,
      startedAt: new Date().toISOString(),
      at: new Date().toISOString(),
    };
    w.status = 'running';
    w.startedAt = new Date().toISOString();
    w.restartDispatch = {
      body: { task: 'check' },
      execMode: 'live-cli',
      attempt: w.restartDispatch.nextAttempt,
      totalAttempts: w.restartDispatch.totalAttempts,
      startedAt: new Date().toISOString(),
    };
  }
});

test('startup and Doctor automatically recover legacy stoppedByRestart leads and kick idle queued leads', async (t) => {
  // 1. Unit test Doctor scan + auto-heal callbacks
  let recoveredIds = [];
  let kickedIds = [];
  const state = {
    execMode: 'live-cli',
    resumeOnRestart: true,
    leads: [
      {
        id: 'lead-legacy-stopped',
        name: 'Legacy Stopped',
        status: 'ready',
        messages: [
          { id: 'u1', role: 'user', text: 'Continue monitoring' },
          { id: 'm1', role: 'assistant', turnStatus: RESTART_STATUS, text: `${RESTART_NOTE} Automatic retry has ended.` },
        ],
        queue: [],
        workers: [],
        stoppedByRestart: { at: new Date().toISOString(), note: 'Automatic retry has ended.' },
      },
      {
        id: 'lead-intentional-off',
        name: 'Intentional Off',
        status: 'ready',
        messages: [],
        queue: [],
        workers: [],
        stoppedByRestart: { at: new Date().toISOString(), note: 'Automatic restart recovery is off.' },
      },
      {
        id: 'lead-orphan-unconfirmed',
        name: 'Orphan Unconfirmed',
        status: 'ready',
        messages: [],
        queue: [],
        workers: [],
        stoppedByRestart: { at: new Date().toISOString(), note: 'The old process could not be confirmed stopped. Automatic recovery was skipped.' },
      },
      {
        id: 'lead-external-api',
        name: 'External API Safety Stop',
        status: 'ready',
        messages: [],
        queue: [],
        workers: [],
        stoppedByRestart: { at: new Date().toISOString(), note: 'No safely replayable request was retained.' },
      },
      {
        id: 'lead-idle-queued',
        name: 'Idle Queued',
        status: 'ready',
        messages: [],
        queue: [{ id: 'q-stale', text: 'Next check', at: new Date(Date.now() - 30_000).toISOString() }],
        workers: [],
      },
    ],
  };
  const doc = createDoctorEngine({
    getState: () => state,
    teloginsStore: {
      getPublicSnapshot: () => ({ accounts: [], customProviders: [], cliAvailability: {} }),
      listAccounts: () => [],
      getCustomProviders: () => [],
    },
    store: { getHealth: () => ({ healthy: true }) },
    getActiveRuns: () => new Map(),
    recoverRestartStoppedLead: async (leadId) => {
      recoveredIds.push(leadId);
      return { ok: true, recovered: true };
    },
    kickStalledLeadQueue: async (leadId) => {
      kickedIds.push(leadId);
      return { ok: true, kicked: true };
    },
  });
  const snap = await doc.runDiagnostics({ trigger: 'diagnose', forceJournal: true });
  const alertList = snap?.lastScan?.alerts || snap?.alerts || [];
  assert.ok(
    alertList.includes('RESTART_STOPPED_LEAD:lead-legacy-stopped') || recoveredIds.includes('lead-legacy-stopped'),
    `expected RESTART_STOPPED_LEAD detection, snap=${JSON.stringify({ alertList, recoveredIds })}`,
  );
  assert.deepEqual(recoveredIds, ['lead-legacy-stopped']);
  assert.deepEqual(kickedIds, ['lead-idle-queued']);

  // 2. Real hub startup auto-recovers a legacy stoppedByRestart lead on boot
  const stateDir = makeTempDir('th-legacy-sbr-state-');
  const workDir = makeTempDir('th-legacy-sbr-work-');
  let hub = null;
  t.after(async () => {
    try { await hub?.close(); } catch {}
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  const turns1 = [];
  hub = createHarnessServer({
    stateDir,
    port: 0,
    execMode: 'live-cli',
    enableFleetHub: false,
    readResources: healthyResources,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: (bin) => ({ installed: bin === 'claude' }),
    spawnImpl: makeFakeClaudeSpawn(turns1, { finish: true }),
  });
  const { url: url1 } = await hub.listen();
  const { data: created } = await apiJson(url1, '/api/leads', {
    name: 'LegacyBootLead',
    provider: 'claude',
    mode: 'ACT',
    workspace: workDir,
  }, 201);
  const leadId = created.lead.id;
  await apiJson(url1, `/api/leads/${leadId}/message`, { text: 'Initial task', mode: 'ACT' });
  await until(() => turns1.length === 1, { label: 'initial turn' });
  await until(async () => (await apiJson(url1, '/api/state')).data.leads.find((l) => l.id === leadId)?.status === 'ready', { label: 'ready' });
  await hub.close();
  hub = null;

  // Inject legacy stoppedByRestart onto persisted state before rebooting
  const disk = readHarnessState(stateDir);
  const target = disk.leads.find((l) => l.id === leadId);
  target.stoppedByRestart = { at: new Date().toISOString(), note: 'Automatic retry has ended.' };
  fs.writeFileSync(path.join(stateDir, 'harness-state.json'), JSON.stringify(disk, null, 2));

  const turns2 = [];
  hub = createHarnessServer({
    stateDir,
    port: 0,
    execMode: 'live-cli',
    enableFleetHub: false,
    readResources: healthyResources,
    localLlmUrl: 'http://127.0.0.1:1',
    restartBaseBackoffMs: 20,
    restartMaxBackoffMs: 50,
    detectCliOnPath: (bin) => ({ installed: bin === 'claude' }),
    spawnImpl: makeFakeClaudeSpawn(turns2, { finish: true }),
  });
  const { url: url2 } = await hub.listen();
  await until(() => turns2.length === 1, { label: 'legacy stoppedByRestart lead resumed on boot' });
  const after = (await apiJson(url2, '/api/state')).data.leads.find((l) => l.id === leadId);
  assert.equal(after.stoppedByRestart, undefined);
});

test('runtime-self-guard blocks sealed release tampering and hub self-stop/self-kill while allowing git repos and read-only ops', async (t) => {
  const tmp = makeTempDir('th-self-guard-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const sealedDir = path.join(tmp, 'releases', 'v1');
  fs.mkdirSync(path.join(sealedDir, 'server'), { recursive: true });
  fs.writeFileSync(path.join(sealedDir, 'RELEASE-MANIFEST.sha256'), 'abc  server/app.mjs\n');
  fs.writeFileSync(path.join(sealedDir, 'RELEASE-RECEIPT.json'), '{"ok":true}\n');
  const sealedFile = path.join(sealedDir, 'server', 'app.mjs');
  fs.writeFileSync(sealedFile, 'export const ok = true;\n');
  const currentLink = path.join(tmp, 'current');
  fs.symlinkSync(sealedDir, currentLink);

  const repoDir = path.join(tmp, 'work-repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const repoFile = path.join(repoDir, 'app.mjs');
  fs.writeFileSync(repoFile, 'export const ok = true;\n');

  // Dynamic sealed root detection (direct and via symlink)
  assert.equal(findSealedReleaseRoot(sealedFile), sealedDir);
  assert.equal(findSealedReleaseRoot(path.join(currentLink, 'server', 'app.mjs')), sealedDir);
  assert.equal(findSealedReleaseRoot(repoFile), null);

  // File mutation guard
  assert.equal(checkFileMutationGuard(sealedFile).blocked, true);
  assert.equal(checkFileMutationGuard(path.join(currentLink, 'server', 'app.mjs')).blocked, true);
  assert.equal(checkFileMutationGuard(repoFile).blocked, false);

  // Systemd unit detection from cgroup text (with and without app.slice, no hardcoded unit names)
  assert.equal(detectOwnSystemdUnit({
    env: {},
    cgroupText: '0::/user.slice/user-1000.slice/user@1000.service/app.slice/my-custom-hub.service\n',
  }), 'my-custom-hub.service');
  assert.equal(detectOwnSystemdUnit({
    env: {},
    cgroupText: '0::/user.slice/user-1000.slice/user@1000.service/my-custom-hub.service\n',
  }), 'my-custom-hub.service');

  const guardOpts = {
    cwd: repoDir,
    runtimeRoot: sealedDir,
    hubPid: 98765,
    serviceUnit: 'my-custom-hub.service',
  };

  // Blocked commands including wrapped shells, FD redirections, cp -t, relative sealed cwd, --kill-who, negative PID
  for (const [cmd, opts] of [
    [`chmod u+w ${path.join(currentLink, 'server', 'app.mjs')}`, guardOpts],
    [`ln -sfn ${repoDir} ${currentLink}`, guardOpts],
    [`ln -sfn ${repoDir} current`, { ...guardOpts, cwd: tmp }],
    [`chmod u+w app.mjs`, { ...guardOpts, cwd: path.join(sealedDir, 'server') }],
    [`rm app.mjs`, { ...guardOpts, cwd: path.join(sealedDir, 'server') }],
    [`env -u FOO chmod u+w ${sealedFile}`, guardOpts],
    [`timeout 5 rm ${sealedFile}`, guardOpts],
    [`echo hack >> ${sealedFile}`, guardOpts],
    [`echo hack 1>${sealedFile}`, guardOpts],
    [`echo hack 2>>${sealedFile}`, guardOpts],
    [`cp -t ${path.join(sealedDir, 'server')} ${repoFile}`, guardOpts],
    [`sed -i 's/true/false/' ${sealedFile}`, guardOpts],
    [`python3 -c "from pathlib import Path; Path('${sealedFile}').write_text('x')"`, guardOpts],
    [`env -u DBUS_SESSION_BUS_ADDRESS systemctl --user stop my-custom-hub.service`, guardOpts],
    [`bash -lc "true; systemctl --user stop my-custom-hub"`, guardOpts],
    [`sh -c "true; ln -sfn ${repoDir} ${currentLink}"`, guardOpts],
    [`sh -c 'true && kill -9 98765'`, guardOpts],
    [`systemctl --user --kill-who main kill my-custom-hub.service`, guardOpts],
    [`systemctl --user mask my-custom-hub.service`, guardOpts],
    [`kill -TERM 98765`, guardOpts],
    [`kill -9 -98765`, guardOpts],
  ]) {
    const res = checkCommandGuard(cmd, opts);
    assert.equal(res.blocked, true, `expected command to be blocked: ${cmd}`);
  }

  // Allowed commands: read-only inspection (including > inside quotes in sealed cwd), kill -0 probe, systemctl status/restart, normal git repo
  for (const [cmd, opts] of [
    [`cat ${sealedFile}`, guardOpts],
    [`ls -la ${currentLink}`, guardOpts],
    [`awk 'NR > 1 {print}' app.mjs`, { ...guardOpts, cwd: path.join(sealedDir, 'server') }],
    [`python3 -c "def f() -> int: return 1"`, { ...guardOpts, cwd: path.join(sealedDir, 'server') }],
    [`kill -0 98765`, guardOpts],
    [`systemctl --user status my-custom-hub.service`, guardOpts],
    [`systemctl --user restart my-custom-hub.service`, guardOpts],
    [`chmod u+w ${repoFile}`, guardOpts],
    [`echo "// ok" >> ${repoFile}`, guardOpts],
  ]) {
    const res = checkCommandGuard(cmd, opts);
    assert.equal(res.blocked, false, `expected command to be allowed: ${cmd} (got: ${res.reason})`);
  }

  // End-to-end tool enforcement inside runTesoloApiTurn (Python loop, OpenAI SSE
  // mock server). Tools execute through the real tesolo-mcp-server.mjs via
  // mcpSpec, as in test_tesolo_api_turn_client_20261230.mjs. The Python loop
  // appends /v1/chat/completions to a bare-origin baseUrl, and the MCP server
  // learns the sealed root / own service unit only via TEHARNESS_* env
  // (detectOwnSystemdUnit / findSealedReleaseRoot read those), so pass them
  // in mcpSpec.env instead of the Node loop's runtimeRoot/hubPid/serviceUnit
  // options. The sealed-file guard also fires via the ancestor walk over the
  // sealed markers, independent of runtimeRoot.
  let step = 0;
  const toolResults = [];
  const server = http.createServer((req, res) => {
    if (!String(req.url || '').includes('/chat/completions')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      for (const m of (parsed.messages || [])) {
        if (m.role === 'tool' && typeof m.content === 'string') toolResults.push(m.content);
      }
      step += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (step === 1) {
        const calls = [
          { index: 0, id: 'c1', type: 'function', function: { name: 'edit_file', arguments: JSON.stringify({ path: sealedFile, old_string: 'true', new_string: 'false' }) } },
          { index: 1, id: 'c2', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'env -u DBUS_SESSION_BUS_ADDRESS systemctl --user stop my-custom-hub.service' }) } },
        ];
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant', tool_calls: calls } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
        res.end('data: [DONE]\n\n');
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant', content: 'Understood, both blocked.' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
        res.end('data: [DONE]\n\n');
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const port = server.address().port;

  const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const turnRes = await runTesoloApiTurn({
    protocol: 'openai',
    baseUrl: `http://127.0.0.1:${port}`,
    apiKey: 'test-key',
    model: 'test-model',
    prompt: 'Test self-guard',
    cwd: repoDir,
    runtimeRoot: ROOT,
    toolsEnabled: true,
    maxSteps: 8,
    maxTokens: 1024,
    mcpSpec: {
      command: process.execPath,
      args: [path.join(ROOT, 'server', 'lib', 'tesolo-mcp-server.mjs'), '--cwd', repoDir, '--mode', 'ACT'],
      env: {
        TEHARNESS_SERVICE_UNIT: 'my-custom-hub.service',
        TEHARNESS_SEALED_RELEASE_ROOT: sealedDir,
      },
      timeout: 60,
    },
  });
  assert.ok(!turnRes.error, `unexpected error: ${turnRes.error}`);
  assert.equal(fs.readFileSync(sealedFile, 'utf8'), 'export const ok = true;\n', 'sealed file remained untouched');
  assert.ok(toolResults.some((r) => /sealed release tree/i.test(r)), `expected sealed-release refusal in ${JSON.stringify(toolResults)}`);
  assert.ok(toolResults.some((r) => /host service|running hub service|my-custom-hub/i.test(r)), `expected host-service stop refusal in ${JSON.stringify(toolResults)}`);
});

test('stripHandoffBoilerplate strips restart cooldown note as well as immediate retry note', () => {
  const cleaned = stripHandoffBoilerplate(`Found root cause.\n\n${RESTART_NOTE} Queued to continue after a 30s cooldown.`);
  assert.equal(cleaned, 'Found root cause.');
});

test('waitsForModelServer / finishDrainLeadQueue does not leak loading slots when a turn exits early', async (t) => {
  const stateDir = makeTempDir('th-slot-leak-state-');
  const workDir = makeTempDir('th-slot-leak-work-');
  let hub = null;
  t.after(async () => {
    try { await hub?.close(); } catch {}
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  // Minimal OpenAI-compatible mock server that answers /v1/models and /v1/chat/completions
  let completions = 0;
  const llm = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-local' }] }));
      return;
    }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      completions += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: `ok #${completions}` } }],
      }));
    });
  });
  await new Promise((resolve) => llm.listen(0, '127.0.0.1', resolve));
  t.after(() => { llm.closeAllConnections?.(); llm.close(); });
  const llmUrl = `http://127.0.0.1:${llm.address().port}/v1`;

  let denyLeadId = null;
  hub = createHarnessServer({
    stateDir,
    port: 0,
    execMode: 'live-cli',
    enableFleetHub: false,
    localLlmUrl: llmUrl,
    readResources: () => (denyLeadId ? { availableBytes: 64 * 1024 * 1024, totalBytes: 16 * 1024 ** 3, load1m: 0, cores: 8 } : healthyResources()),
    detectCliOnPath: () => ({ installed: true }),
    restartReplayStaggerMs: 0,
  });
  const { url } = await hub.listen();
  await apiJson(url, '/api/telogins', {
    action: 'add_custom_provider',
    id: 'mocklocal',
    kind: 'api-key',
    label: 'Mock Local',
    preset: 'local',
    protocol: 'openai',
    baseUrl: llmUrl,
    model: 'mock-local',
  }, 200);
  const cpId = 'mocklocal';
  const leads = [];
  for (let i = 1; i <= 3; i += 1) {
    const { data } = await apiJson(url, '/api/leads', {
      name: `LocalLead${i}`,
      provider: 'custom',
      customProviderId: cpId,
      model: 'mock-local',
      mode: 'ACT',
      workspace: workDir,
    }, 201);
    leads.push(data.lead.id);
  }
  await hub.close();
  hub = null;

  // Persist all 3 leads with restart continuation items; deny resources briefly so early-return path fires, then restore resources.
  const disk = readHarnessState(stateDir);
  for (const lid of leads) {
    const l = disk.leads.find((r) => r.id === lid);
    l.queue = [{
      id: `q_${lid}`,
      text: 'Continue after restart',
      at: new Date().toISOString(),
      attempt: 1,
      resumeFromMessageId: 'm_prev',
      execMode: 'live-cli',
      route: { provider: 'custom', computerId: 'local', workspaceId: l.workspaceId, workspace: l.workspace, accountId: null, customProviderId: cpId },
      opts: { mode: 'ACT', model: 'mock-local' },
    }];
  }
  fs.writeFileSync(path.join(stateDir, 'harness-state.json'), JSON.stringify(disk, null, 2));

  let allowResources = false;
  hub = createHarnessServer({
    stateDir,
    port: 0,
    execMode: 'live-cli',
    enableFleetHub: false,
    localLlmUrl: llmUrl,
    resourceCheckIntervalMs: 40,
    readResources: () => (allowResources
      ? healthyResources()
      : { availableBytes: 64 * 1024 * 1024, totalBytes: 16 * 1024 ** 3, load1m: 0, cores: 8 }),
    detectCliOnPath: () => ({ installed: true }),
    restartReplayStaggerMs: 0,
  });
  await hub.listen();
  await new Promise((r) => setTimeout(r, 150));
  allowResources = true;
  // All 3 leads must finish cleanly without hitting the 4-minute serverReturns slot leak!
  await until(() => completions >= 3, { timeoutMs: 10_000, label: 'all 3 leads completed without slot leak' });
});
