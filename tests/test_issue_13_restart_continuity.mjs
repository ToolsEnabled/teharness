import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { healthyResources } from './fixture-resources.mjs';

function makeTempDir(prefix) {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

async function until(probe, { timeoutMs = 15000, intervalMs = 30, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await probe();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}

async function apiJson(url, endpoint, body = undefined, expectedStatus = 200) {
  const res = await fetch(url + endpoint, body === undefined ? {} : {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (expectedStatus !== null) {
    assert.equal(res.status, expectedStatus, `${endpoint} -> ${res.status}: ${JSON.stringify(data).slice(0, 400)}`);
  }
  return { status: res.status, data };
}

function makeFakeClaudeSpawn(turns, { finish = false, partialText = 'partial progress' } = {}) {
  return (command, args, opts = {}) => {
    assert.equal(command, 'claude');
    const proc = new EventEmitter();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.stdin = new PassThrough();
    proc.exitCode = null;
    proc.signalCode = null;
    proc.kill = () => {
      if (proc.exitCode !== null) return true;
      proc.killed = true;
      proc.exitCode = 0;
      queueMicrotask(() => proc.emit('close', 0, null));
      return true;
    };
    proc.stdin.on('data', (data) => {
      const text = JSON.parse(String(data)).message.content[0].text;
      const resumed = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : null;
      turns.push({ text, resumed, configDir: opts.env?.CLAUDE_CONFIG_DIR || null });
      const frames = [
        { type: 'system', subtype: 'init', session_id: resumed || `sess-${turns.length}` },
        { type: 'assistant', message: { content: [{ type: 'text', text: partialText }] } },
        ...(finish ? [{ type: 'result', is_error: false, result: 'completed cleanly' }] : []),
      ];
      for (const frame of frames) proc.stdout.write(JSON.stringify(frame) + '\n');
      if (finish) {
        proc.exitCode = 0;
        queueMicrotask(() => {
          proc.emit('exit', 0, null);
          proc.emit('close', 0, null);
        });
      }
    });
    return proc;
  };
}

test('Issue 13: restart cleans superseded dead interrupted workers, recovers workers across account rotation and CPU waits without false alerts, and preserves open Computer Card viewer mounts', async (t) => {
  const stateDir = makeTempDir('th-issue13-state-');
  const workDir = makeTempDir('th-issue13-work-');
  const profA = path.join(stateDir, 'claude-acct-a');
  const profB = path.join(stateDir, 'claude-acct-b');
  fs.mkdirSync(profA, { recursive: true, mode: 0o700 });
  fs.mkdirSync(profB, { recursive: true, mode: 0o700 });

  const cardId = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  const turns1 = [];
  let cpuBusy = 10;
  const readDynamicResources = () => ({
    ...healthyResources(),
    cpuBusyPercent: cpuBusy,
  });

  let hub1 = createHarnessServer({
    stateDir,
    port: 0,
    execMode: 'live-cli',
    enableFleetHub: false,
    readResources: readDynamicResources,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: (bin) => ({ installed: bin === 'claude' }),
    spawnImpl: makeFakeClaudeSpawn(turns1, { finish: false, partialText: `partial progress\n[TEHarness computer: ${cardId}]` }),
    computerCardExists: (id) => id === cardId,
    workerVerifyIntervalMs: 40,
    workerVerifyMaxAttempts: 3,
  });
  t.after(async () => {
    try { await hub1?.close(); } catch {}
  });
  const { url: url1 } = await hub1.listen();

  await apiJson(url1, '/api/telogins', {
    action: 'update',
    id: 'acc-claude-local',
    profileDir: profA,
    enabled: true,
  });
  await apiJson(url1, '/api/telogins', {
    action: 'add',
    provider: 'claude',
    id: 'acct-b',
    label: 'Claude Seat B',
    profileDir: profB,
  });
  await apiJson(url1, '/api/settings', { maxCpuPercent: 60 });

  const { data: created } = await apiJson(url1, '/api/leads', {
    name: 'RestartContinuityLead',
    provider: 'claude',
    mode: 'READ',
    workspace: workDir,
    parallelism: 'max',
  }, 201);
  const leadId = created.lead.id;

  // Mint and redeem a Computer Card viewer session before restart.
  const { data: ticket } = await apiJson(url1, '/api/computer/viewer-ticket', { cardId });
  assert.equal(ticket.ok, true);
  const bootRes = await fetch(url1 + ticket.openPath);
  assert.equal(bootRes.status, 200);
  const setCookie = bootRes.headers.get('set-cookie') || '';
  const cookiePair = setCookie.split(';')[0];
  assert.ok(cookiePair.startsWith('teharness_comp_'), `expected card session cookie, got ${setCookie}`);

  // Start an in-flight lead turn AND an operator worker on Seat A.
  await apiJson(url1, `/api/leads/${leadId}/message`, { text: 'Lead turn active across restart', mode: 'READ' });
  const { data: wRes } = await apiJson(url1, `/api/leads/${leadId}/workers`, {
    provider: 'claude',
    accountId: 'acc-claude-local',
    mode: 'READ',
    folder: workDir,
    objective: 'Operator worker active across restart',
  }, 201);
  const origWorkerId = wRes.worker.id;
  await until(() => turns1.length === 2, { label: 'lead turn and worker both started on hub1' });

  // Wait until the streaming lead reply has flushed the Computer Card directive before restart.
  const streamingReply = await until(async () => {
    const { data } = await apiJson(url1, '/api/state');
    const l = data.leads.find((row) => row.id === leadId);
    const m = (l?.messages || []).find((row) => row.role === 'assistant' && row.streaming);
    return m && String(m.text || '').includes(`[TEHarness computer: ${cardId}]`) ? m : null;
  }, { label: 'streaming Computer Card directive visible in state' });

  const stateFilePath = hub1.stateFile || path.join(stateDir, 'state.json');
  await hub1.close();
  hub1 = null;

  // Disable Seat A while hub is down (simulating account rotation) and raise CPU above 60% so recovery queues on CPU first.
  for (const tlName of ['telogins.json', 'telogins-local.json']) {
    const savedTeloginsPath = path.join(stateDir, tlName);
    if (fs.existsSync(savedTeloginsPath)) {
      const tlDoc = JSON.parse(fs.readFileSync(savedTeloginsPath, 'utf8'));
      for (const acc of tlDoc.accounts || []) {
        if (acc.id === 'acc-claude-local') acc.enabled = false;
      }
      fs.writeFileSync(savedTeloginsPath, JSON.stringify(tlDoc, null, 2));
    }
  }
  // Also clear explicit accountId on the worker's saved restartDispatch to emulate an auto-routed worker whose prior cliSession was on acc-claude-local.
  const persisted = JSON.parse(fs.readFileSync(stateFilePath, 'utf8'));
  const savedLead = persisted.leads.find((l) => l.id === leadId);
  const savedWorker = savedLead.workers.find((w) => w.id === origWorkerId);
  delete savedWorker.restartDispatch.body.accountId;
  savedWorker.restartDispatch.explicitAccountId = false;
  fs.writeFileSync(stateFilePath, JSON.stringify(persisted, null, 2));

  cpuBusy = 95;
  const turns2 = [];
  let hub2 = createHarnessServer({
    stateDir,
    port: 0,
    execMode: 'live-cli',
    enableFleetHub: false,
    readResources: readDynamicResources,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: (bin) => ({ installed: bin === 'claude' }),
    spawnImpl: makeFakeClaudeSpawn(turns2, { finish: true }),
    computerCardExists: (id) => id === cardId,
    resourceCheckIntervalMs: 60,
    workerVerifyIntervalMs: 35,
    workerVerifyMaxAttempts: 3,
  });
  t.after(async () => {
    try { await hub2?.close(); } catch {}
  });
  const { url: url2 } = await hub2.listen();
  await apiJson(url2, '/api/telogins', {
    action: 'update',
    id: 'acc-claude-local',
    enabled: false,
  });

  // 0. Verify the interrupted message preserved its trailing Computer Card directive line across restart.
  const { data: postBootState } = await apiJson(url2, '/api/state');
  const postBootLead = postBootState.leads.find((l) => l.id === leadId);
  const interruptedMsg = (postBootLead?.messages || []).find((m) => m.id === streamingReply.id);
  assert.ok(
    interruptedMsg?.text?.trimEnd().endsWith(`[TEHarness computer: ${cardId}]`),
    `expected trailing Computer Card directive after restart notice, got: ${interruptedMsg?.text}`,
  );

  // 1. Open Computer Card viewer mount still serves HTTP 200 with the pre-restart cookie (no 403 disconnect).
  const frameRes = await fetch(`${url2}${ticket.mount}/`, { headers: { Cookie: cookiePair } });
  assert.equal(frameRes.status, 200, 'persisted Computer Card viewer mount must survive hub restart');

  // 2. While CPU is 95% (> 60%), post-restart verification sees the worker queued on CPU and does NOT emit false worker_restart_unrecovered.
  const verifiedWhileQueued = await until(async () => {
    const { data } = await apiJson(url2, '/api/doctor');
    return data.doctor.workerRecovery?.completedAt ? data.doctor.workerRecovery : null;
  }, { label: 'startup worker verification while CPU busy' });
  assert.equal(verifiedWhileQueued.status, 'verified', JSON.stringify(verifiedWhileQueued));
  assert.equal(verifiedWhileQueued.unrecoveredWorkers.length, 0);

  // 3. Lower CPU to 15%: both the recovered lead turn AND the recovered worker (rotating from Seat A session to Seat B fresh session) complete cleanly, and historical interrupted rows carry no pending recovery and are not re-collected on later restarts.
  cpuBusy = 15;
  let debugLastLead = null;
  const finalLead = await until(async () => {
    const { data } = await apiJson(url2, '/api/state');
    const l = data.leads.find((row) => row.id === leadId);
    debugLastLead = l;
    const hasCompletedWorker = l?.workers?.some((w) => w.objective === 'Operator worker active across restart' && (w.status === 'done' || w.status === 'completed'));
    const qCount = typeof l?.queue?.count === 'number' ? l.queue.count : (l?.queue?.length ?? 0);
    return l?.status === 'ready' && qCount === 0 && hasCompletedWorker ? l : null;
  }, { timeoutMs: 6000, label: 'lead turn and rotated worker finish after CPU drops' }).catch((err) => {
    throw new Error(`${err.message}; turns2=${turns2.length}; lead=${JSON.stringify({ status: debugLastLead?.status, queue: debugLastLead?.queue, workers: debugLastLead?.workers })}`);
  });

  const completedReplacement = finalLead.workers.find((w) => w.objective === 'Operator worker active across restart' && (w.status === 'done' || w.status === 'completed'));
  assert.equal(completedReplacement?.resumedFromWorkerId, origWorkerId);
  assert.ok(finalLead.messages.some((m) => m.role === 'assistant' && m.resumedFromMessageId === streamingReply.id));
  const pendingInterrupted = finalLead.workers.filter((w) => w.status === 'interrupted' && (w.restartDispatch?.pending || w.connectReattach?.pending));
  assert.deepEqual(pendingInterrupted, [], `expected no interrupted workers to retain pending recovery, got: ${JSON.stringify(pendingInterrupted)}`);
  assert.equal(turns2.length, 3, `expected recovered lead turn, rotated worker turn, and worker-result delivery turn; got ${JSON.stringify(turns2)}`);
  assert.ok(turns2.every((turn) => turn.configDir === profB), `expected all post-restart turns to run on Seat B, got ${JSON.stringify(turns2)}`);
  assert.ok(turns2.some((turn) => turn.text.includes('Lead turn active across restart')), 'expected recovered lead turn');
  assert.ok(
    turns2.some((turn) => turn.text.includes('Operator worker active across restart') && turn.resumed === null && turn.configDir === profB),
    'expected rotated worker to continue in a fresh conversation on Seat B',
  );
  assert.ok(turns2.some((turn) => /<worker-result>/i.test(turn.text)), 'expected completed worker result delivery turn on lead');

  await hub2.close();
  hub2 = null;

  // 4. Restarting once more does not re-collect historical superseded interrupted rows.
  const turns3 = [];
  let hub3 = createHarnessServer({
    stateDir,
    port: 0,
    execMode: 'live-cli',
    enableFleetHub: false,
    readResources: readDynamicResources,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: (bin) => ({ installed: bin === 'claude' }),
    spawnImpl: makeFakeClaudeSpawn(turns3, { finish: true }),
    computerCardExists: (id) => id === cardId,
    workerVerifyIntervalMs: 35,
    workerVerifyMaxAttempts: 2,
  });
  t.after(async () => {
    try { await hub3?.close(); } catch {}
  });
  const { url: url3 } = await hub3.listen();
  const { data: thirdBootDoctor } = await apiJson(url3, '/api/doctor');
  assert.equal(thirdBootDoctor.doctor.workerRecovery?.status, 'idle', JSON.stringify(thirdBootDoctor.doctor.workerRecovery));
  const { data: manualVerify } = await apiJson(url3, '/api/doctor/verify-workers', { includeFleet: false });
  assert.equal(manualVerify.ok, true, JSON.stringify(manualVerify.report));
  assert.equal(manualVerify.report.trackedCount, 0, JSON.stringify(manualVerify.report));
  assert.equal(manualVerify.report.unrecoveredWorkers.length, 0, JSON.stringify(manualVerify.report));
  assert.equal(turns3.length, 0);
  await hub3.close();
  hub3 = null;
});
