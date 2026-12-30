import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { createHarnessServer } from '../server/teharness-server.mjs';

const GiB = 1024 ** 3;

function createMockClaudeProcess({ hold = false, responseText = 'LOCAL_CLAUDE_OK' } = {}) {
  const proc = Object.assign(new EventEmitter(), {
    pid: Math.floor(20000 + Math.random() * 50000),
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    killed: false,
    finish(customText = responseText) {
      if (this.killed) return;
      const payload = JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: 'claude-sess-local-1',
        result: customText,
      });
      this.stdout.write(`${payload}\n`);
      setImmediate(() => {
        this.emit('exit', 0);
        this.emit('close', 0);
      });
    },
    kill() {
      this.killed = true;
      setImmediate(() => {
        this.emit('exit', 0);
        this.emit('close', 0);
      });
      return true;
    },
  });
  if (!hold) {
    proc.stdin.once('data', () => {
      setTimeout(() => proc.finish(), 25);
    });
  }
  return proc;
}

test('Issue 19: steering a post-restart queued lead drops superseded recovery turns, never spills restart continuations onto remote peers, and never splices newer replies above earlier steers', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-issue19-')));
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const tokenFile = path.join(dir, 'bridge.token');
  fs.writeFileSync(tokenFile, 'issue19-token\n', { mode: 0o600 });

  const deskPair = 'pair-' + 'c'.repeat(32);
  let localCpu = 12;
  let deskCpu = 12;
  const connectSubmits = [];

  const broker = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (req.url === '/v1/device/events') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write('\n');
        return;
      }
      res.setHeader('content-type', 'application/json');
      const body = raw ? JSON.parse(raw) : {};
      if (req.url === '/v1/device/call' && body.op === 'status') {
        res.end(JSON.stringify({
          ok: true,
          value: {
            computers: [{
              pairId: deskPair,
              computerId: 'device-linux-desktop',
              name: 'Linux-Desktop',
              platform: 'linux',
              folder: '/home/user/Work',
              state: 'connected',
              allowWorkers: true,
              workAllowed: true,
              clis: ['claude'],
            }],
          },
        }));
        return;
      }
      if (req.url === '/v1/device/call' && body.op === 'probe') {
        res.end(JSON.stringify({
          ok: true,
          value: {
            platform: 'linux',
            arch: 'x64',
            cliCapabilities: { claude: true },
            resources: {
              cpuCount: 16,
              cpuBusyPercent: deskCpu,
              totalMemBytes: 32 * GiB,
              availMemBytes: 24 * GiB,
              freeDiskBytes: 200 * GiB,
            },
          },
        }));
        return;
      }
      if (req.url === '/v1/device/call' && body.op === 'work') {
        const params = body.params || {};
        if (params.method === 'submit') {
          const cid = `fc_i19_${connectSubmits.length + 1}`;
          connectSubmits.push({ cid, pairId: body.pairId, contract: params.args?.contract });
          res.end(JSON.stringify({
            ok: true,
            value: {
              disposition: 'submitted',
              contract: {
                contractId: cid,
                status: 'completed',
                revision: 1,
                reportedOutcome: { items: [{ text: 'REMOTE_SPILL_REPLY' }] },
                checkedOutcome: { status: 'verified', summary: 'ok' },
              },
            },
          }));
          return;
        }
        if (params.method === 'inspect') {
          res.end(JSON.stringify({
            ok: true,
            value: {
              contractId: params.args?.contractId,
              status: 'completed',
              revision: 1,
              reportedOutcome: { items: [{ text: 'REMOTE_SPILL_REPLY' }] },
              checkedOutcome: { status: 'verified', summary: 'ok' },
            },
          }));
          return;
        }
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));

  let holdLocalSpawns = true;
  const spawnedLocal = [];
  const makeHub = () => createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    tesiProfile: null,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    remoteKnowledgePolicy: 'notice',
    resourceCheckIntervalMs: 40,
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', healthy: true }),
    readResources: () => ({
      availableBytes: localCpu > 60 ? GiB : 24 * GiB,
      totalBytes: 48 * GiB,
      load1m: localCpu > 60 ? 30.0 : 0.8,
      cores: 16,
      cpuBusyPercent: localCpu,
    }),
    connectConfig: {
      workspaceId: 'ws-i19',
      workspaceIds: ['ws-i19'],
      brokerUrl: `http://127.0.0.1:${broker.address().port}/`,
      tokenFile,
    },
    spawnImpl: () => {
      const p = createMockClaudeProcess({
        hold: holdLocalSpawns,
        responseText: `LOCAL_TURN_${spawnedLocal.length + 1}_DONE`,
      });
      spawnedLocal.push(p);
      return p;
    },
  });

  let hub = makeHub();
  let { url } = await hub.listen();
  t.after(async () => {
    try { await hub.close(); } catch {}
    broker.closeAllConnections?.();
    await new Promise((resolve) => broker.close(resolve));
  });

  await fetch(`${url}/api/computers/resources?refresh=1`);
  await fetch(`${url}/api/workspaces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'upsert',
      id: 'ws-i19',
      name: 'Fleet Push Workspace',
      path: workDir,
      computerId: 'local',
      computers: [
        { computerId: 'local', allowWorkers: true },
        { computerId: deskPair, allowWorkers: true },
      ],
      folders: [
        { computerId: 'local', path: workDir },
        { computerId: deskPair, path: '/home/user/Work' },
      ],
    }),
  });
  await fetch(`${url}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ maxCpuPercent: 60, automaticComputeManagement: true }),
  });

  // Lead A: will be steered after restart while local CPU is > 60%
  const leadA = (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Fleet Push Lead',
      provider: 'claude',
      workspaceId: 'ws-i19',
      computerId: 'local',
      workspace: workDir,
    }),
  })).json()).lead;

  // Lead B: will NOT be steered after restart; verifies restart-recovery continuation stays local instead of spilling to Linux-Desktop
  const leadB = (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Local Recovery Lead',
      provider: 'claude',
      workspaceId: 'ws-i19',
      computerId: 'local',
      workspace: workDir,
    }),
  })).json()).lead;

  const t1A = await (await fetch(`${url}/api/leads/${leadA.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Initial pre-restart deployment task', mode: 'ACT' }),
  })).json();
  assert.equal(t1A.ok, true);
  const interruptedMsgIdA = t1A.assistantMsg.id;

  // Explicitly queue an Alt+Q follow-up on Lead A so we prove steering drops only the superseded recovery item, NOT Alt+Q
  const queuedFollowUp = await (await fetch(`${url}/api/leads/${leadA.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Explicit Alt+Q follow-up', busyAction: 'queue', mode: 'ACT' }),
  })).json();
  assert.equal(queuedFollowUp.queued, true);

  const t1B = await (await fetch(`${url}/api/leads/${leadB.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Initial local task on Lead B', mode: 'ACT' }),
  })).json();
  assert.equal(t1B.ok, true);

  // Simulate hub restart while both Lead A and Lead B turns are in flight, with local CPU spiking to 85% and Linux-Desktop idle at 8%!
  await hub.close();
  localCpu = 85;
  deskCpu = 8;
  holdLocalSpawns = false;

  hub = makeHub();
  ({ url } = await hub.listen());
  await fetch(`${url}/api/computers/resources?refresh=1`);
  await new Promise((r) => setTimeout(r, 150));

  // 1. Even though Linux-Desktop is idle at 8% CPU while local is at 85% CPU, neither Lead A's nor Lead B's
  //    restart-recovery continuation may spill onto Linux-Desktop!
  assert.equal(connectSubmits.length, 0, 'Restart-recovery continuations of local leads must never spill onto a remote Connect peer');

  // 2. User sends a steer on Lead A while local is still 85% CPU (reproducing the 04:40:34Z steer after 04:25:18Z restart)
  holdLocalSpawns = true;
  const spawnedBeforeSteer = spawnedLocal.length;
  const steerRes = await (await fetch(`${url}/api/leads/${leadA.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Steer: switch to rollout verification', busyAction: 'steer', mode: 'ACT' }),
  })).json();
  assert.equal(steerRes.delivery, 'steered');
  assert.equal(steerRes.forced, true);
  assert.equal(steerRes.interruptedReplyId, interruptedMsgIdA);

  // Wait for the steer CLI process to spawn locally even under 85% local CPU, then lower local CPU to 15% before finishing it
  const steerSpawnDeadline = Date.now() + 4000;
  while (Date.now() < steerSpawnDeadline && spawnedLocal.length <= spawnedBeforeSteer) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(spawnedLocal.length > spawnedBeforeSteer, 'Steer must start immediately on local bypassing 85% CPU throttle');
  assert.equal(connectSubmits.length, 0, 'Steer must run on local, not spill to remote Connect peer');

  holdLocalSpawns = false;
  localCpu = 15;
  await fetch(`${url}/api/computers/resources?refresh=1`);
  for (const p of spawnedLocal.slice(spawnedBeforeSteer)) p.finish();

  let finalA = null;
  let finalB = null;
  const drainDeadline = Date.now() + 6000;
  while (Date.now() < drainDeadline) {
    const st = await (await fetch(`${url}/api/state`)).json();
    const a = st.leads.find((l) => l.id === leadA.id);
    const b = st.leads.find((l) => l.id === leadB.id);
    if (a?.status === 'ready' && a?.queue?.count === 0 && b?.status === 'ready' && b?.queue?.count === 0) {
      finalA = a;
      finalB = b;
      break;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(finalA && finalB, 'Expected both Lead A and Lead B queues to drain cleanly once local CPU dropped to 15%');
  assert.equal(connectSubmits.length, 0, 'Local leads must have zero remote Connect spillover badges on recovered or steered turns');

  // Verify Lead A transcript order:
  // [0] user: 'Initial pre-restart deployment task'
  // [1] assistant (interruptedMsgIdA): '... Superseded by newer steer.'
  // [2] user: 'Steer: switch to rollout verification'
  // [3] assistant: steer reply
  // [4] user: 'Explicit Alt+Q follow-up'
  // [5] assistant: Alt+Q reply
  // Crucially: NO zombie resumedFromMessageId reply resurrected after the steer or spliced at index 2 above the steer!
  assert.equal(
    finalA.messages.filter((m) => m.resumedFromMessageId === interruptedMsgIdA).length,
    0,
    `Superseded pre-restart turn must never resurrect after a steer: ${JSON.stringify(finalA.messages.map((m) => ({ id: m.id, role: m.role, at: m.at, text: m.text, resumedFromMessageId: m.resumedFromMessageId })))}`,
  );
  const preRestartMsg = finalA.messages.find((m) => m.id === interruptedMsgIdA);
  assert.match(preRestartMsg?.text || '', /Superseded by newer steer\./);

  const userTextsA = finalA.messages.filter((m) => m.role === 'user').map((m) => m.text);
  assert.deepEqual(userTextsA, [
    'Initial pre-restart deployment task',
    'Steer: switch to rollout verification',
    'Explicit Alt+Q follow-up',
  ]);

  // Verify strict chronological monotonicity of message timestamps in Lead A
  for (let i = 1; i < finalA.messages.length; i += 1) {
    const prevMs = Date.parse(finalA.messages[i - 1].at);
    const curMs = Date.parse(finalA.messages[i].at);
    assert.ok(curMs >= prevMs, `Message ${i} (${finalA.messages[i].at}) appeared out of chronological order after ${finalA.messages[i - 1].at}`);
  }
  for (const m of finalA.messages) {
    assert.doesNotMatch(String(m.routeBadge || ''), /CPU spillover/, 'No remote CPU spillover badge on local Lead A');
  }

  // Verify Lead B (unsteered) DID recover its interrupted turn locally on 'local' with zero remote spillover badge
  const resumedB = finalB.messages.filter((m) => m.resumedFromMessageId === t1B.assistantMsg.id);
  assert.equal(resumedB.length, 1, 'Unsteered Lead B must recover its interrupted turn locally once local CPU drops');
  assert.doesNotMatch(String(resumedB[0].routeBadge || ''), /CPU spillover/);

  // 3. Also verify stageLeadTurn chronological guard if disk state already contained [forcedSteer, recoveredItem] from a mid-steer crash
  const anchorId = finalB.messages[1].id;
  await hub.close();
  const statePath = hub.stateFile || path.join(dir, 'state.json');
  const rawState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const diskLeadB = rawState.leads.find((l) => l.id === leadB.id);
  diskLeadB.queue = [{
    id: 'q_synthetic_late_resume',
    text: 'Late resumed continuation',
    at: new Date().toISOString(),
    opts: { mode: 'ACT' },
    execMode: 'live-cli',
    attempt: 1,
    totalAttempts: 1,
    resumeFromMessageId: anchorId,
  }];
  fs.writeFileSync(statePath, JSON.stringify(rawState, null, 2));

  hub = makeHub();
  ({ url } = await hub.listen());
  const lateDeadline = Date.now() + 5000;
  let afterLate = null;
  while (Date.now() < lateDeadline) {
    const st = await (await fetch(`${url}/api/state`)).json();
    const b = st.leads.find((l) => l.id === leadB.id);
    if (b?.status === 'ready' && b?.queue?.count === 0 && b.messages.some((m) => m.resumedFromMessageId === anchorId && m.id !== resumedB[0].id)) {
      afterLate = b;
      break;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.ok(afterLate, 'Expected synthetic late resume item to finish');
  assert.equal(
    afterLate.messages.at(-1)?.resumedFromMessageId,
    anchorId,
    'When newer turns already exist after resumeFromMessageId, stageLeadTurn must append chronologically at the end instead of splicing backward',
  );
});
