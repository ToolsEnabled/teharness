import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import test from 'node:test';

import {
  effectiveRecoveryAttempt,
  HEALTHY_RUN_RESET_MS,
  MAX_RAPID_RECOVERY_ATTEMPTS,
  MAX_RETAINED_RESTART_WORKERS,
  MAX_TOTAL_RECOVERY_ATTEMPTS,
  reconcileRestart,
  RESTART_NOTE,
  RESTART_STATUS,
  trimWorkerHistory,
} from '../server/lib/restart-recovery.mjs';
import {
  parseRemoteLease,
  REMOTE_HEARTBEAT,
  REMOTE_LEASE_WRAPPER,
  REMOTE_STOP_SCRIPT,
} from '../server/lib/remote-lease.mjs';
import { createCliDriver } from '../server/lib/engine-drivers.mjs';
import { createFixtureChild } from './fixture-cli-child.mjs';

function mkTempDir(t, prefix = 'teharness-drv-fix-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('zero-progress restarts do not reset attempt counter, apply bounded backoff instead of stopping, and collapse empty restart bubbles', () => {
  const staleStart = new Date(Date.now() - HEALTHY_RUN_RESET_MS - 15_000).toISOString();
  assert.equal(effectiveRecoveryAttempt(2, staleStart, Date.now(), { hasProgress: false }), 2);
  assert.equal(effectiveRecoveryAttempt(2, staleStart, Date.now(), { hasProgress: true }), 0);

  const state = {
    execMode: 'live-cli',
    resumeOnRestart: true,
    board: [],
    restartEvents: [],
    leads: [{
      id: 'lead-zero',
      name: 'Zero Progress Lead',
      provider: 'claude',
      status: 'working',
      messages: [
        { id: 'u1', role: 'user', text: 'Do work' },
        { id: 'm0', role: 'assistant', streaming: false, turnStatus: RESTART_STATUS, text: `${RESTART_NOTE} Queued to continue once.` },
        { id: 'm1', role: 'assistant', streaming: true, text: '' },
      ],
      workers: [],
      queue: [],
      inflight: {
        id: 'q-zero',
        prompt: 'Do work',
        assistantId: 'm1',
        execMode: 'live-cli',
        attempt: MAX_RAPID_RECOVERY_ATTEMPTS,
        totalAttempts: MAX_RAPID_RECOVERY_ATTEMPTS,
        startedAt: staleStart,
      },
    }],
  };

  reconcileRestart(state, 'live-cli');
  const lead = state.leads[0];
  // Zero-progress rapid crash still continues with bounded exponential backoff instead of permanently stopping
  assert.equal(lead.queue.length, 1);
  assert.equal(lead.stoppedByRestart, undefined);
  assert.ok(Number(lead.queue[0].notBeforeMs) > Date.now(), 'rapid zero-progress restart applies cooldown');
  assert.equal(state.restartEvents.at(-1).willResume, true);
  assert.ok(state.restartEvents.at(-1).backoffMs > 0);
  // Consecutive empty restart bubble m0 was collapsed into m1
  const restartMsgs = lead.messages.filter((m) => m.role === 'assistant' && m.turnStatus === RESTART_STATUS);
  assert.equal(restartMsgs.length, 1);
  assert.equal(restartMsgs[0].id, 'm1');
  assert.equal(restartMsgs[0].restartCollapseCount, 2);
  assert.match(restartMsgs[0].text, /Queued to continue after a \d+s cooldown/);
  assert.doesNotMatch(restartMsgs[0].text, /Automatic retry has ended/);

  // A healthy turn WITH progress past MAX_TOTAL_RECOVERY_ATTEMPTS resets rapid attempts and continues with zero cooldown
  const stateTotal = {
    execMode: 'live-cli',
    resumeOnRestart: true,
    board: [],
    restartEvents: [],
    leads: [{
      id: 'lead-total',
      name: 'Total Cap Lead',
      provider: 'claude',
      status: 'working',
      messages: [{ id: 'm2', role: 'assistant', streaming: true, text: 'some partial text' }],
      workers: [],
      queue: [],
      inflight: {
        id: 'q-total',
        prompt: 'Long task',
        assistantId: 'm2',
        execMode: 'live-cli',
        attempt: 1,
        totalAttempts: MAX_TOTAL_RECOVERY_ATTEMPTS,
        startedAt: staleStart,
      },
    }],
  };
  reconcileRestart(stateTotal, 'live-cli');
  assert.equal(stateTotal.leads[0].queue.length, 1);
  assert.equal(stateTotal.leads[0].stoppedByRestart, undefined);
  assert.equal(stateTotal.leads[0].queue[0].notBeforeMs, undefined);
  assert.equal(stateTotal.restartEvents.at(-1).willResume, true);
  assert.doesNotMatch(stateTotal.leads[0].messages[0].text, /Automatic retry has ended/);
});

test('trimWorkerHistory bounds retained terminal interrupted-by-restart workers', () => {
  const workers = [];
  for (let i = 0; i < 16; i += 1) {
    workers.push({
      id: `w_${i}`,
      status: 'interrupted',
      interruptionReason: RESTART_STATUS,
    });
  }
  // Put an active/pending-recovery worker past index 8 to ensure it is STILL retained
  workers.push({
    id: 'w_pending_recovery',
    status: 'interrupted',
    interruptionReason: RESTART_STATUS,
    restartDispatch: { pending: true },
  });
  const lead = { workers };
  trimWorkerHistory(lead);
  assert.ok(lead.workers.length <= 10, `expected bounded worker list, got ${lead.workers.length}`);
  assert.ok(lead.workers.some((w) => w.id === 'w_pending_recovery'), 'pending restartDispatch worker must be preserved');
  // Beyond top 8, only active/pending workers should remain once MAX_RETAINED_RESTART_WORKERS is already met inside top 8
  const beyondEightTerminal = lead.workers.slice(8).filter((w) => !w.restartDispatch?.pending);
  assert.equal(beyondEightTerminal.length, 0);
  assert.ok(MAX_RETAINED_RESTART_WORKERS >= 1);
});

test('reconcileRestart preserves forcedSteer priority and reconciles stale waiting-for-sign-in / waiting-for-resources workers', () => {
  const state = {
    execMode: 'live-cli',
    resumeOnRestart: true,
    board: [],
    restartEvents: [],
    leads: [{
      id: 'lead-steer',
      name: 'Steer Priority Lead',
      provider: 'claude',
      status: 'working',
      messages: [{ id: 'm1', role: 'assistant', streaming: true, text: 'halfway' }],
      queue: [
        { id: 'q-steer-1', text: 'STOP and do X instead', forcedSteer: true },
        { id: 'q-normal-2', text: 'Later normal follow-up' },
      ],
      inflight: {
        id: 'q-interrupted',
        prompt: 'Original interrupted request',
        assistantId: 'm1',
        execMode: 'live-cli',
        attempt: 0,
      },
      workers: [
        { id: 'w_signin', status: 'waiting-for-sign-in', statusLine: 'Waiting for login', logs: [] },
        { id: 'w_stale_res', status: 'waiting-for-resources', statusLine: 'Waiting for CPU', logs: [] },
        {
          id: 'w_resumable_res',
          status: 'waiting-for-resources',
          statusLine: 'Queued for CPU',
          restartDispatch: { pending: true, execMode: 'live-cli', body: { objective: 'ok' } },
          logs: [],
        },
      ],
    }],
  };

  reconcileRestart(state, 'live-cli');
  const lead = state.leads[0];
  assert.deepEqual(
    lead.queue.map((item) => item.id),
    ['q-steer-1', 'q-interrupted', 'q-normal-2'],
    'forcedSteer must stay ahead of recovered interrupted turn',
  );
  assert.equal(lead.workers.find((w) => w.id === 'w_signin').status, 'stopped');
  assert.equal(lead.workers.find((w) => w.id === 'w_stale_res').status, 'stopped');
  assert.equal(lead.workers.find((w) => w.id === 'w_resumable_res').status, 'waiting-for-resources');
});

test('REMOTE_LEASE_WRAPPER decouples heartbeats from >128KB blocked FIFO writes', { skip: process.platform !== 'linux' }, async (t) => {
  const dir = mkTempDir(t, 'teharness-lease-fifo-');
  const token = 'a'.repeat(32);
  const outFile = path.join(dir, 'cli-read.txt');
  const cliScript = `sleep 0.6; wc -c > ${JSON.stringify(outFile)}`;

  const proc = spawn('setsid', ['--wait', '/bin/bash', '-c', REMOTE_LEASE_WRAPPER, 'teharness-lease', token, '/bin/bash', '-c', cliScript], {
    env: { ...process.env, TMPDIR: dir },
    stdio: ['pipe', 'ignore', 'pipe'],
  });

  let stderr = '';
  proc.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  try {
    // Wait for lease receipt
    const deadline = Date.now() + 5000;
    let lease = null;
    while (Date.now() < deadline) {
      lease = stderr.split('\n').map((l) => parseRemoteLease(l.trim(), token)).find(Boolean);
      if (lease) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(lease, `expected lease receipt, got stderr: ${stderr}`);
    const leaseDirs = fs.readdirSync(dir).filter((n) => n.startsWith('teharness-lease.'));
    assert.equal(leaseDirs.length, 1);
    const stampPath = path.join(dir, leaseDirs[0], 'heartbeat');
    const oldTime = new Date(Date.now() - 10_000);
    fs.utimesSync(stampPath, oldTime, oldTime);
    const beforeMtime = fs.statSync(stampPath).mtimeMs;

    // Flood >128 KB (exceeds Linux 64 KB pipe buffer) while CLI is still sleeping and NOT reading stdin,
    // followed immediately by a heartbeat line.
    const bigLine = 'X'.repeat(131072);
    proc.stdin.write(`${bigLine}\n${REMOTE_HEARTBEAT}\n`);

    // Heartbeat stamp MUST advance within 350ms even while the CLI is still asleep for 600ms
    const hbDeadline = Date.now() + 450;
    let updated = false;
    while (Date.now() < hbDeadline) {
      if (fs.existsSync(stampPath) && fs.statSync(stampPath).mtimeMs > beforeMtime + 1000) {
        updated = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(updated, true, 'TEHARNESS_HEARTBEAT must update stamp even while >128KB FIFO write is blocked');

    proc.stdin.end();
    await new Promise((r) => proc.once('close', r));
    const bytesRead = Number(fs.readFileSync(outFile, 'utf8').trim());
    assert.equal(bytesRead, 131073, 'CLI must receive the entire 128KB payload + newline intact');
    // Lease dir cleaned up on normal exit
    const leftover = fs.readdirSync(dir).filter((n) => n.startsWith('teharness-lease.'));
    assert.equal(leftover.length, 0, 'lease directory must be removed on exit');
  } finally {
    try { proc.kill('SIGKILL'); } catch {}
  }
});

test('REMOTE_STOP_SCRIPT kills setsid detached grandchildren and removes leaked lease dirs', { skip: process.platform !== 'linux' }, async (t) => {
  const dir = mkTempDir(t, 'teharness-lease-stop-');
  const token = 'b'.repeat(32);
  const detachedPidFile = path.join(dir, 'detached.pid');
  // CLI spawns a setsid grandchild that escapes both pgid and sid!
  const cliScript = `setsid /bin/sleep 60 </dev/null >/dev/null 2>&1 & echo $! > ${JSON.stringify(detachedPidFile)}; sleep 60`;

  const proc = spawn('setsid', ['--wait', '/bin/bash', '-c', REMOTE_LEASE_WRAPPER, 'teharness-lease', token, '/bin/bash', '-c', cliScript], {
    env: { ...process.env, TMPDIR: dir },
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  let stderr = '';
  proc.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  let detachedPid = 0;
  try {
    const deadline = Date.now() + 5000;
    let lease = null;
    while (Date.now() < deadline) {
      lease = stderr.split('\n').map((l) => parseRemoteLease(l.trim(), token)).find(Boolean);
      if (lease && fs.existsSync(detachedPidFile) && fs.readFileSync(detachedPidFile, 'utf8').trim()) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(lease, `expected lease receipt, got stderr: ${stderr}`);
    detachedPid = Number(fs.readFileSync(detachedPidFile, 'utf8').trim());
    assert.ok(Number.isSafeInteger(detachedPid) && detachedPid > 1);
    // Confirm detached grandchild is alive before stop
    process.kill(detachedPid, 0);

    const stopOut = execFileSync('/bin/bash', [
      '-c', REMOTE_STOP_SCRIPT, 'teharness-stop',
      String(lease.pid), lease.startTime, lease.bootId, lease.command,
    ], { encoding: 'utf8', env: { ...process.env, TMPDIR: dir }, timeout: 10_000 }).trim();

    assert.equal(stopOut, 'teharness-stop=clean');
    // Detached setsid grandchild must be dead
    let stillAlive = true;
    try { process.kill(detachedPid, 0); } catch (e) { if (e.code === 'ESRCH') stillAlive = false; }
    assert.equal(stillAlive, false, `setsid detached grandchild PID ${detachedPid} must be terminated`);
    // Temp lease dir must be removed (zero leaks)
    const leftover = fs.readdirSync(dir).filter((n) => n.startsWith('teharness-lease.'));
    assert.equal(leftover.length, 0, `expected 0 leaked lease dirs, found ${leftover.join(', ')}`);
  } finally {
    try { proc.kill('SIGKILL'); } catch {}
    if (detachedPid > 1) { try { process.kill(detachedPid, 'SIGKILL'); } catch {} }
  }
});

test('engine-drivers detects sustained SSH writableNeedDrain backpressure and filters non-progress stderr chatter', async () => {
  // 1. Sustained writableNeedDrain triggers connection_lost instead of silently skipping heartbeats forever
  const proc = createFixtureChild();
  Object.defineProperty(proc.stdin, 'writableNeedDrain', { get: () => true, configurable: true });
  const events = [];
  const driver = createCliDriver('claude', {
    cwd: process.cwd(),
    mode: 'READ',
    remote: { sshTarget: 'remote-host', token: 'c'.repeat(32) },
    remoteHeartbeatMs: 25,
    remoteLeaseMs: 80,
    spawnImpl: () => proc,
  });
  driver.onEvent((ev) => events.push(ev));

  await driver.startThread({});
  await driver.sendTurn('hello');
  await new Promise((r) => setTimeout(r, 220));

  const lost = events.find((e) => e.type === 'turn_completed' && e.stopReason === 'connection_lost');
  assert.ok(lost, `expected connection_lost on sustained heartbeat backpressure, got ${JSON.stringify(events)}`);
  assert.match(lost.text, /backpressure|stalled/i);
  await driver.close();

  // 2. Stderr chatter & remote lease control markers must NOT emit activity; novel progress stderr still does
  const proc2 = createFixtureChild();
  const events2 = [];
  const driver2 = createCliDriver('claude', {
    cwd: process.cwd(),
    mode: 'READ',
    remote: { sshTarget: 'remote-host', token: 'd'.repeat(32) },
    remoteHeartbeatMs: 5000,
    remoteLeaseMs: 30000,
    spawnImpl: () => proc2,
  });
  driver2.onEvent((ev) => events2.push(ev));

  await driver2.startThread({});
  proc2.stderr.write(`TEHARNESS_REMOTE_PID=12345\n`);
  proc2.stderr.write(`(node:123) DeprecationWarning: noisy\n`);
  proc2.stderr.write(`ssh: keepalive notice\n`);
  proc2.stderr.write(`   \n`);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(events2.filter((e) => e.type === 'activity').length, 0, 'control/chatter stderr must not emit activity');

  proc2.stderr.write('compiling target crate...\n');
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(events2.filter((e) => e.type === 'activity').length, 1, 'genuine stderr progress should still emit activity');
  assert.equal(events2.filter((e) => e.type === 'activity')[0].source, 'stderr');

  await driver2.close();
});
