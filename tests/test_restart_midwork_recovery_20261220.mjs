import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { MAX_TOTAL_RECOVERY_ATTEMPTS } from '../server/lib/restart-recovery.mjs';
import { healthyResources } from './fixture-resources.mjs';
import { readHarnessState } from './fixture-state-path.mjs';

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

function makeFakeClaudeSpawn(turns, {
  finish = false,
  emitOutput = true,
  emitTool = false,
  sessionId = 'sess-midwork-1',
} = {}) {
  return (command, args) => {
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
      queueMicrotask(() => {
        proc.emit('exit', 0, null);
        proc.emit('close', 0, null);
      });
      return true;
    };
    proc.stdin.on('data', (data) => {
      const text = JSON.parse(String(data)).message.content[0].text;
      const resumed = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : null;
      turns.push({ text, resumed });
      const frames = [
        { type: 'system', subtype: 'init', session_id: resumed || sessionId },
      ];
      if (emitTool) {
        frames.push({
          type: 'assistant',
          message: {
            content: [{ type: 'tool_use', id: `tu_${turns.length}`, name: 'Bash', input: { command: 'echo ok' } }],
          },
        });
      }
      if (emitOutput) {
        frames.push({
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'working on task step 1' }] },
        });
      }
      if (finish) {
        frames.push({ type: 'result', is_error: false, result: 'turn finished cleanly' });
      }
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

test('mid-work native CLI progress commits session watermark so restart + steer never dumps duplicate Context handoff', async (t) => {
  const stateDir = makeTempDir('th-midwork-commit-state-');
  const workDir = makeTempDir('th-midwork-commit-work-');
  t.after(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  let cpuBusy = 10;
  let lowMem = false;
  const readDynamicResources = () => ({
    ...healthyResources(),
    cpuBusyPercent: cpuBusy,
    ...(lowMem ? { availableBytes: 128 * 1024 * 1024 } : {}),
  });
  const turns1 = [];
  let hub = createHarnessServer({
    stateDir,
    port: 0,
    execMode: 'live-cli',
    enableFleetHub: false,
    readResources: readDynamicResources,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: (bin) => ({ installed: bin === 'claude' }),
    spawnImpl: makeFakeClaudeSpawn(turns1, { finish: false, emitOutput: true, sessionId: 'sess-live-commit' }),
  });
  t.after(async () => { try { await hub?.close(); } catch {} });
  const { url: url1 } = await hub.listen();
  await apiJson(url1, '/api/settings', { maxCpuPercent: 60 });

  const { data: created } = await apiJson(url1, '/api/leads', {
    name: 'MidworkCommitLead',
    provider: 'claude',
    mode: 'ACT',
    workspace: workDir,
  }, 201);
  const leadId = created.lead.id;

  await apiJson(url1, `/api/leads/${leadId}/message`, { text: 'Run long mid-work build', mode: 'ACT' });
  await until(async () => {
    const { data } = await apiJson(url1, `/api/leads/${leadId}`);
    const last = data.lead.messages?.at(-1);
    return turns1.length === 1 && last?.text?.includes('working on task step 1');
  }, { label: 'mid-work output visible before restart' });

  await hub.close();
  hub = null;

  // Verify persisted session watermark advanced (> 0) and recovered queue item kept session.committed=true.
  const disk = readHarnessState(stateDir);
  const savedLead = disk.leads.find((l) => l.id === leadId);
  assert.equal(savedLead.cliSession?.threadId, 'sess-live-commit');
  assert.ok(
    Number.isInteger(savedLead.cliSession?.lastMessageCount) && savedLead.cliSession.lastMessageCount >= 2,
    `expected lastMessageCount >= 2 after mid-work output, got ${JSON.stringify(savedLead.cliSession)}`,
  );
  assert.equal(savedLead.queue?.[0]?.session?.committed, true, 'recovered mid-work turn must retain session.committed=true');

  // Reboot under memory pressure so recovered item stays queued (skipLoad still enforces memory),
  // then steer with "continue" (forceSteer bypasses admission).
  cpuBusy = 90;
  lowMem = true;
  const turns2 = [];
  hub = createHarnessServer({
    stateDir,
    port: 0,
    execMode: 'live-cli',
    enableFleetHub: false,
    readResources: readDynamicResources,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: (bin) => ({ installed: bin === 'claude' }),
    spawnImpl: makeFakeClaudeSpawn(turns2, { finish: true, emitOutput: true, sessionId: 'sess-live-commit' }),
  });
  const { url: url2 } = await hub.listen();

  await apiJson(url2, `/api/leads/${leadId}/message`, { text: 'continue', busyAction: 'steer', mode: 'ACT' });
  await until(async () => {
    const { data } = await apiJson(url2, `/api/leads/${leadId}`);
    return turns2.length === 1 && data.lead.status === 'ready';
  }, { label: 'steer turn completes cleanly' });

  assert.equal(turns2[0].resumed, 'sess-live-commit');
  assert.equal(
    turns2[0].text.includes('[Context handoff'),
    false,
    `Steer into already-committed live session must NOT inject duplicate Context handoff: ${turns2[0].text}`,
  );
  assert.equal(
    turns2[0].text.includes('Run long mid-work build'),
    false,
    `Steer must NOT re-send already-committed pre-restart prompt: ${turns2[0].text}`,
  );
  assert.ok(turns2[0].text.includes('continue'));
  await hub.close();
  hub = null;
});

test('resuming an already-accepted native CLI session after restart strips stale Context handoff from retainedTurn.effectivePrompt', async (t) => {
  const stateDir = makeTempDir('th-stale-handoff-state-');
  const workDir = makeTempDir('th-stale-handoff-work-');
  t.after(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  const turns1 = [];
  let hub = createHarnessServer({
    stateDir,
    port: 0,
    execMode: 'live-cli',
    enableFleetHub: false,
    readResources: healthyResources,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: (bin) => ({ installed: bin === 'claude' }),
    spawnImpl: makeFakeClaudeSpawn(turns1, { finish: false, emitOutput: true, sessionId: 'sess-stale-handoff' }),
  });
  t.after(async () => { try { await hub?.close(); } catch {} });
  const { url: url1 } = await hub.listen();

  const { data: created } = await apiJson(url1, '/api/leads', {
    name: 'StaleHandoffLead',
    provider: 'claude',
    mode: 'ACT',
    workspace: workDir,
  }, 201);
  const leadId = created.lead.id;
  await hub.close();
  hub = null;

  // Seed prior conversation messages + pendingHandoffContext as if this lead switched from another vendor.
  const diskBefore = readHarnessState(stateDir);
  const seeded = diskBefore.leads.find((l) => l.id === leadId);
  const staleMarker = 'STALE_HANDOFF_BODY_FROM_THREE_HOURS_AGO_MARKER_9911';
  seeded.messages = [
    ...(seeded.messages || []),
    { id: 'm_old_u', role: 'user', at: '2026-12-20T03:00:00.000Z', text: 'old task from prior vendor' },
    { id: 'm_old_a', role: 'assistant', at: '2026-12-20T03:01:00.000Z', text: staleMarker, streaming: false },
  ];
  seeded.pendingHandoffFrom = 'Local Model';
  seeded.pendingHandoffContext = `[Context handoff from Local Model on lead "StaleHandoffLead" (main)]\nUSER: old task from prior vendor\nASSISTANT: ${staleMarker}\n[End of handed-off conversation]`;
  fs.writeFileSync(path.join(stateDir, 'harness-state.json'), JSON.stringify(diskBefore, null, 2));

  // Boot hub1: first turn delivers the handoff into sess-stale-handoff and starts mid-work output, then hub restarts.
  hub = createHarnessServer({
    stateDir,
    port: 0,
    execMode: 'live-cli',
    enableFleetHub: false,
    readResources: healthyResources,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: (bin) => ({ installed: bin === 'claude' }),
    spawnImpl: makeFakeClaudeSpawn(turns1, { finish: false, emitOutput: true, sessionId: 'sess-stale-handoff' }),
  });
  const { url: url1b } = await hub.listen();
  await apiJson(url1b, `/api/leads/${leadId}/message`, { text: 'nice keep going', mode: 'ACT' });
  await until(async () => {
    const { data } = await apiJson(url1b, `/api/leads/${leadId}`);
    return turns1.length === 1 && data.lead.messages?.at(-1)?.text?.includes('working on task step 1');
  }, { label: 'initial handed-off turn accepted and mid-work' });
  assert.ok(turns1[0].text.includes(staleMarker), 'first turn on new session must deliver the handoff once');

  await hub.close();
  hub = null;

  // Boot hub2: automatic restart recovery resumes sess-stale-handoff and MUST NOT re-inject staleMarker.
  const turns2 = [];
  hub = createHarnessServer({
    stateDir,
    port: 0,
    execMode: 'live-cli',
    enableFleetHub: false,
    readResources: healthyResources,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: (bin) => ({ installed: bin === 'claude' }),
    spawnImpl: makeFakeClaudeSpawn(turns2, { finish: true, emitOutput: true, sessionId: 'sess-stale-handoff' }),
  });
  const { url: url2 } = await hub.listen();
  await until(async () => {
    const { data } = await apiJson(url2, `/api/leads/${leadId}`);
    return turns2.length === 1 && data.lead.status === 'ready';
  }, { label: 'resumed turn finishes without stale handoff' });

  assert.equal(turns2[0].resumed, 'sess-stale-handoff');
  assert.ok(turns2[0].text.includes('nice keep going'), 'resumed turn still names the request');
  assert.equal(
    turns2[0].text.includes(staleMarker),
    false,
    `Resumed native session must NOT re-inject stale handoff: ${turns2[0].text.slice(0, 400)}`,
  );
  assert.equal(
    turns2[0].text.includes('[Context handoff from Local Model'),
    false,
    'Resumed native session must NOT re-inject [Context handoff header',
  );
  await hub.close();
  hub = null;
});

test('totalAttempts persists across consecutive restarts and stops automatic retry at MAX_TOTAL_RECOVERY_ATTEMPTS', async (t) => {
  const stateDir = makeTempDir('th-total-attempts-state-');
  const workDir = makeTempDir('th-total-attempts-work-');
  t.after(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  let hub = null;
  t.after(async () => { try { await hub?.close(); } catch {} });

  const startHub = async (turns) => {
    hub = createHarnessServer({
      stateDir,
      port: 0,
      execMode: 'live-cli',
      enableFleetHub: false,
      readResources: healthyResources,
      localLlmUrl: 'http://127.0.0.1:1',
      detectCliOnPath: (bin) => ({ installed: bin === 'claude' }),
      spawnImpl: makeFakeClaudeSpawn(turns, { finish: false, emitOutput: true, sessionId: 'sess-loop-bound' }),
    });
    return hub.listen();
  };

  const turns0 = [];
  const { url: url0 } = await startHub(turns0);
  const { data: created } = await apiJson(url0, '/api/leads', {
    name: 'TotalAttemptsLead',
    provider: 'claude',
    mode: 'ACT',
    workspace: workDir,
  }, 201);
  const leadId = created.lead.id;
  await apiJson(url0, `/api/leads/${leadId}/message`, { text: 'Bounded recovery task', mode: 'ACT' });
  await until(() => turns0.length === 1, { label: 'initial turn launched' });
  await hub.close();
  hub = null;

  // Verify consecutive restarts increment totalAttempts monotonically (1..MAX_TOTAL_RECOVERY_ATTEMPTS)
  // even when each run was healthy (>30s) so rapid effectiveAttempt resets to 0 on each restart.
  const observedTotals = [];
  for (let i = 1; i <= MAX_TOTAL_RECOVERY_ATTEMPTS; i += 1) {
    const disk = readHarnessState(stateDir);
    const l = disk.leads.find((row) => row.id === leadId);
    observedTotals.push(l.queue?.[0]?.totalAttempts ?? null);
    assert.equal(l.queue.length, 1, `restart #${i} should still queue until cap (${MAX_TOTAL_RECOVERY_ATTEMPTS})`);
    assert.equal(l.queue[0].totalAttempts, i, `expected totalAttempts=${i} after restart #${i}`);

    // Simulate a healthy long-running turn (>30s) that was in flight when the hub crashed/restarted:
    // stage via live hub, wait for launch, then persist an aged inflight snapshot to test the healthy-run path.
    const turns = [];
    await startHub(turns);
    await until(() => turns.length === 1, { label: `recovery launch #${i}` });
    await hub.close();
    hub = null;

    // Reset only the rapid counter (`attempt: 0`) on the queued item AFTER verifying `totalAttempts` survived
    // stageLeadTurn -> reconcileRestart (simulating >30s healthy execution where effectiveAttempt resets to 0
    // while totalAttempts continues incrementing up to MAX_TOTAL_RECOVERY_ATTEMPTS).
    if (i < MAX_TOTAL_RECOVERY_ATTEMPTS) {
      const afterDisk = readHarnessState(stateDir);
      const al = afterDisk.leads.find((row) => row.id === leadId);
      assert.equal(al.queue.length, 1, `expected queued item after restart #${i + 1}`);
      assert.equal(al.queue[0].totalAttempts, i + 1, `stageLeadTurn must preserve totalAttempts across restart #${i + 1}`);
      al.queue[0].attempt = 1;
      fs.writeFileSync(path.join(stateDir, 'harness-state.json'), JSON.stringify(afterDisk, null, 2));
    }
  }

  assert.deepEqual(observedTotals, [1, 2, 3, 4, 5, 6]);
  const finalDisk = readHarnessState(stateDir);
  const finalLead = finalDisk.leads.find((row) => row.id === leadId);
  assert.equal(finalLead.queue.length, 0, 'after MAX_TOTAL_RECOVERY_ATTEMPTS the turn must stop auto-retrying');
  assert.match(
    finalLead.messages.at(-1)?.text || '',
    /Automatic retry has ended/,
    `expected terminal cap message, got: ${finalLead.messages.at(-1)?.text}`,
  );
});

test('gracefully detached Connect lead reattaches immediately across hub restart even when Connect peer CPU exceeds maxCpuPercent', async (t) => {
  const tokenDir = makeTempDir('th-conn-reattach-broker-');
  const stateDir = makeTempDir('th-conn-reattach-state-');
  const PAIR = 'pair-88888888888888888888888888888888';
  const NAME = 'PEER-BUSY-REATTACH';
  const FOLDER = '/srv/work/reattach';
  const tokenFile = path.join(tokenDir, 'bridge.token');
  const token = 'reattach-broker-token-0123456789abcdef';
  fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });

  const device = {
    pairId: PAIR,
    name: NAME,
    state: 'connected',
    allowWorkers: true,
    workAllowed: true,
    folder: FOLDER,
    platform: 'linux',
    arch: 'x64',
    cliCapabilities: { claude: true, codex: true, grok: true, gemini: true },
    resources: { cpuCount: 8, cpuBusyPercent: 12, totalMemBytes: 32e9, availMemBytes: 24e9, freeDiskBytes: 150e9 },
  };
  const submits = [];
  const contracts = new Map();
  let seq = 0;

  const send = (res, code, body) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const brokerServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if ((req.headers.authorization || '') !== `Bearer ${token}`) return send(res, 401, { error: 'unauthorized' });
      if (req.url === '/v1/device/events') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write('\n');
        return;
      }
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      const { op, pairId, params = {} } = body;
      if (op === 'status') return send(res, 200, { ok: true, value: { computers: [{ ...device }] } });
      if (op === 'probe') return send(res, 200, { ok: true, value: { ...device, available: true } });
      if (op === 'work') {
        if (params.method === 'submit') {
          const contractId = `fc_reattach_${++seq}`;
          submits.push({ pairId, contractId });
          contracts.set(contractId, {
            contractId,
            revision: 1,
            status: 'in_progress',
            failure: null,
            reportedOutcome: { items: [] },
            checkedOutcome: { status: 'unknown' },
          });
          return send(res, 200, {
            ok: true,
            value: { ok: true, contractId, contract: contracts.get(contractId), revision: 1, status: 'in_progress' },
          });
        }
        if (params.method === 'inspect') {
          const rec = contracts.get(params.args?.contractId);
          return send(res, 200, { ok: true, value: rec ? { ok: true, contract: { ...rec } } : { ok: false, error: 'not_found' } });
        }
        if (params.method === 'cancel') {
          const rec = contracts.get(params.args?.contractId);
          if (rec) rec.status = 'cancelled';
          return send(res, 200, { ok: true, value: { ok: true } });
        }
      }
      return send(res, 200, { ok: true, value: {} });
    });
  });
  await new Promise((resolve) => brokerServer.listen(0, '127.0.0.1', resolve));
  const { port: brokerPort } = brokerServer.address();
  let hub = null;
  t.after(async () => {
    try { await hub?.close(); } catch {}
    brokerServer.closeAllConnections?.();
    await new Promise((resolve) => brokerServer.close(resolve));
    fs.rmSync(tokenDir, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  const makeHub = () => createHarnessServer({
    port: 0,
    host: '127.0.0.1',
    stateDir,
    localLlmUrl: 'http://127.0.0.1:1',
    execMode: 'live-cli',
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    connectConfig: { brokerUrl: `http://127.0.0.1:${brokerPort}`, tokenFile, workspaceId: 'ws-reattach' },
  });

  hub = makeHub();
  const { url: url1 } = await hub.listen();
  await apiJson(url1, '/api/computers/resources?refresh=1');
  await apiJson(url1, '/api/settings', { maxCpuPercent: 35 });

  const { data: wsRes } = await apiJson(url1, '/api/workspaces', {
    name: 'Reattach WS',
    allowedWorkerComputers: ['local', PAIR],
    folders: [{ computerId: PAIR, path: FOLDER }],
  }, 200);
  const wsId = wsRes.workspace.id;

  const { data: created } = await apiJson(url1, '/api/leads', {
    name: 'ConnectReattachLead',
    provider: 'claude',
    mode: 'ACT',
    workspaceId: wsId,
    computerId: PAIR,
    workspace: FOLDER,
  }, 201);
  const leadId = created.lead.id;

  await apiJson(url1, `/api/leads/${leadId}/message`, { text: 'Long running remote contract', mode: 'ACT' });
  await until(() => submits.length === 1, { label: 'initial Connect contract submitted' });
  const contractId = submits[0].contractId;

  // Gracefully restart hub while Connect peer CPU spikes to 92% (above maxCpuPercent=35) AND peer memory
  // is below floor (where skipLoad alone would still hold admission, proving isConnectContractReattach force-admits).
  await hub.close();
  hub = null;
  device.resources.cpuBusyPercent = 92;
  device.resources.availMemBytes = 256 * 1024 * 1024;

  hub = makeHub();
  const { url: url2 } = await hub.listen();
  await apiJson(url2, '/api/computers/resources?refresh=1');

  // Verify the lead immediately reattaches (status becomes working, queue drains) WITHOUT waiting on 92% CPU
  // and WITHOUT submitting a duplicate second contract!
  await until(async () => {
    const { data } = await apiJson(url2, `/api/leads/${leadId}`);
    return data.lead.status === 'working' && (data.lead.queue?.count || 0) === 0;
  }, { timeoutMs: 20000, label: 'Connect lead reattaches despite 92% peer CPU' });
  assert.equal(submits.length, 1, 'reattach must follow the already-running contract, never submit a duplicate');

  // Complete the remote contract and verify the reattached lead harvests the result cleanly.
  const rec = contracts.get(contractId);
  rec.status = 'completed';
  rec.revision = 2;
  rec.reportedOutcome = { items: [{ text: 'REATTACHED_CONTRACT_DONE' }] };
  rec.checkedOutcome = { status: 'verified' };

  const finishedLead = await until(async () => {
    const { data } = await apiJson(url2, `/api/leads/${leadId}`);
    return data.lead.status === 'ready' && data.lead.messages.some((m) => m.text?.includes('REATTACHED_CONTRACT_DONE'))
      ? data.lead
      : null;
  }, { timeoutMs: 8000, label: 'reattached Connect lead harvests completion' });

  assert.equal(submits.length, 1, 'still only 1 contract submitted end-to-end');
  assert.ok(finishedLead.messages.some((m) => m.text?.includes('REATTACHED_CONTRACT_DONE')));
  await hub.close();
  hub = null;
});
