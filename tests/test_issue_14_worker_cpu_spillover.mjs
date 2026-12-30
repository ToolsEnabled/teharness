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

async function startConnectBrokerFixture({ winPair, deskPair, getWinCpu, getDeskCpu, onLeadSubmit }) {
  const submitted = [];
  const contracts = new Map();
  const runs = new Map();
  const openStreams = new Set();
  let seq = 0;
  let chanSeq = 0;

  const runEntry = (id) => {
    if (!runs.has(id)) runs.set(id, { stream: null, waiters: [], channels: new Map() });
    return runs.get(id);
  };
  const waitStream = (id, ms = 8000) => {
    const r = runEntry(id);
    if (r.stream) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), ms);
      r.waiters.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  };
  const pushFrame = (runId, frame) => {
    runEntry(runId).stream?.write(`${JSON.stringify(frame)}\n`);
  };

  async function callReverseMcp(runId, serverName, toolCalls) {
    const okStream = await waitStream(runId, 8000);
    if (!okStream) throw new Error(`Reverse MCP stream ${runId} did not connect`);
    const r = runEntry(runId);
    const channelId = `ch_${++chanSeq}_${serverName}`;
    const ch = { buf: '', pending: new Map(), closed: null };
    r.channels.set(channelId, ch);
    const rpc = (id, method, params, ms = 10_000) => new Promise((resolve) => {
      const timer = setTimeout(() => {
        ch.pending.delete(id);
        resolve({ timeout: true, closed: ch.closed });
      }, ms);
      ch.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      pushFrame(runId, {
        t: 'mcp.frame',
        runId,
        channelId,
        data: `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`,
      });
    });
    pushFrame(runId, { t: 'mcp.open', runId, channelId, serverName });
    const init = await rpc(1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'fixture-remote-cli', version: '1.0.0' },
    });
    assert.ok(init?.result, `Expected initialize result for ${serverName}, got ${JSON.stringify(init)}`);
    pushFrame(runId, {
      t: 'mcp.frame',
      runId,
      channelId,
      data: `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
    });
    const out = [];
    let rpcId = 2;
    for (const [name, args] of toolCalls) {
      out.push(await rpc(rpcId++, 'tools/call', { name, arguments: args }));
    }
    pushFrame(runId, { t: 'mcp.close', runId, channelId, reason: 'done' });
    return out;
  }

  const broker = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      if (req.url === '/v1/device/events') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write('\n');
        openStreams.add(res);
        const r = runEntry(body.runId);
        r.stream = res;
        for (const w of r.waiters.splice(0)) w();
        return;
      }
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/device/call' && (body.op === 'mcp.frame' || body.op === 'mcp.close')) {
        const params = body.params || {};
        const ch = runs.get(params.runId)?.channels.get(params.channelId || params.connId);
        if (ch && body.op === 'mcp.frame') {
          ch.buf += typeof params.data === 'string'
            ? params.data
            : (typeof params.line === 'string' ? `${params.line}\n` : '');
          const lines = ch.buf.split('\n');
          ch.buf = lines.pop() || '';
          for (const line of lines) {
            if (!line.trim()) continue;
            let msg = null;
            try { msg = JSON.parse(line); } catch { continue; }
            const waiter = ch.pending.get(msg.id);
            if (waiter) {
              ch.pending.delete(msg.id);
              waiter(msg);
            }
          }
        }
        if (ch && body.op === 'mcp.close') {
          ch.closed = params.reason || 'closed';
          for (const [, waiter] of ch.pending) waiter({ closed: ch.closed });
        }
        res.end(JSON.stringify({ ok: true, value: {} }));
        return;
      }
      if (req.url === '/v1/device/call' && body.op === 'status') {
        res.end(JSON.stringify({
          ok: true,
          value: {
            computers: [
              {
                name: 'Workstation-Win',
                pairId: winPair,
                computerId: 'device-win-workstation',
                platform: 'win32',
                folder: 'C:\\Users\\user\\Work',
                state: 'connected',
                allowWorkers: true,
                workAllowed: true,
                clis: ['claude', 'codex', 'grok', 'agy'],
              },
              {
                name: 'Linux-Desktop',
                pairId: deskPair,
                computerId: 'device-linux-desktop',
                platform: 'linux',
                folder: '/home/user/Work',
                state: 'connected',
                allowWorkers: true,
                workAllowed: true,
                clis: ['claude', 'codex', 'grok', 'agy'],
              },
            ],
          },
        }));
        return;
      }
      if (req.url === '/v1/device/call' && body.op === 'probe') {
        const isWin = body.pairId === winPair || body.pairId === 'device-win-workstation';
        const cpu = isWin ? getWinCpu() : getDeskCpu();
        res.end(JSON.stringify({
          ok: true,
          value: {
            id: isWin ? 'device-win-workstation' : 'device-linux-desktop',
            connectedPairId: isWin ? winPair : deskPair,
            platform: isWin ? 'win32' : 'linux',
            arch: 'x64',
            cliCapabilities: { claude: true, codex: true, grok: true, gemini: true },
            ...(isWin ? { reverseMcpCapabilities: { gemini: true } } : {}),
            resources: {
              cpuCount: 16,
              cpuBusyPercent: cpu,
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
          const contractId = `fc_issue14_${++seq}`;
          const rec = {
            contractId,
            pairId: body.pairId,
            status: 'in_progress',
            revision: 1,
            reportedOutcome: { items: [] },
            checkedOutcome: { status: 'unknown', summary: '' },
          };
          contracts.set(contractId, rec);
          submitted.push({
            contractId,
            pairId: body.pairId,
            args: params.args,
            mcpServers: params.mcpServers || [],
            mcpRunId: params.mcpRunId || null,
          });
          const isLeadTurn = (params.mcpServers || []).includes('teharness-workers');
          if (isLeadTurn && typeof onLeadSubmit === 'function') {
            Promise.resolve(onLeadSubmit({ rec, params, callReverseMcp }))
              .then((replyText) => {
                rec.reportedOutcome = { items: [{ text: replyText || 'Remote lead turn complete.' }] };
                rec.checkedOutcome = { status: 'verified', summary: 'ok' };
                rec.status = 'completed';
                rec.revision = 2;
              })
              .catch((err) => {
                rec.status = 'failed';
                rec.failure = { code: 'LEAD_CALLBACK_ERROR', message: String(err?.message || err) };
                rec.revision = 2;
              });
          } else {
            setTimeout(() => {
              const hostName = body.pairId === winPair ? 'Workstation-Win' : 'Linux-Desktop';
              rec.reportedOutcome = {
                items: [{ text: `Worker finished on ${hostName}: ${String(params.args?.contract?.objective || '').slice(0, 120)}` }],
              };
              rec.checkedOutcome = { status: 'verified', summary: `Verified on ${hostName}` };
              rec.status = 'completed';
              rec.revision = 2;
            }, 50);
          }
          res.end(JSON.stringify({
            ok: true,
            value: { disposition: 'submitted', contract: { contractId, status: 'in_progress', revision: 1 } },
          }));
          return;
        }
        if (params.method === 'inspect') {
          const rec = contracts.get(params.args?.contractId);
          res.end(JSON.stringify({ ok: true, value: rec || { status: 'failed' } }));
          return;
        }
        if (params.method === 'cancel') {
          const rec = contracts.get(params.args?.contractId);
          if (rec) {
            rec.status = 'cancelled';
            rec.revision += 1;
          }
          res.end(JSON.stringify({ ok: true, value: { cancelled: true } }));
          return;
        }
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false }));
    });
  });

  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  return {
    brokerUrl: `http://127.0.0.1:${broker.address().port}/`,
    submitted,
    async close() {
      for (const s of openStreams) {
        try { s.end(); } catch {}
      }
      broker.closeAllConnections?.();
      await new Promise((resolve) => broker.close(resolve));
    },
  };
}

test('Issue 14: remote Connect lead worker_start(computerId="local") spills immediately and drains waiting workers when an allowed peer is idle, while workstation_task stays pinned', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-issue14-')));
  const localWorkDir = path.join(dir, 'work');
  const subDir = path.join(localWorkDir, 'project-sub');
  fs.mkdirSync(subDir, { recursive: true });
  const tokenFile = path.join(dir, 'bridge.token');
  fs.writeFileSync(tokenFile, 'issue14-token\n', { mode: 0o600 });

  const winPair = 'pair-' + '1'.repeat(32);
  const deskPair = 'pair-' + '2'.repeat(32);
  let localCpu = 98.9;
  let winCpu = 8.0;
  let deskCpu = 88.0;
  let hubUrlForHook = '';
  const leadActionResults = [];

  const fx = await startConnectBrokerFixture({
    winPair,
    deskPair,
    getWinCpu: () => winCpu,
    getDeskCpu: () => deskCpu,
    onLeadSubmit: async ({ params, callReverseMcp }) => {
      const objText = String(params.args?.contract?.objective || '');
      const latestMarker = '\n\nLatest user request:\n';
      const latestIdx = objText.lastIndexOf(latestMarker);
      const latestRequest = (latestIdx >= 0 ? objText.slice(latestIdx + latestMarker.length) : objText).trim();
      if (/<worker-result>/i.test(latestRequest)) {
        return 'Noted delegated worker completion.';
      }
      if (/Delegate immediate-spill worker/i.test(latestRequest)) {
        // 1. Remote Connect lead calls teharness-workers worker_start with computerId='local', subpath folder, and effort='max'
        const workerCalls = await callReverseMcp(params.mcpRunId, 'teharness-workers', [
          ['worker_start', {
            task: 'Run audit worker 1',
            computerId: 'local',
            provider: 'codex',
            effort: 'max',
            folder: subDir,
            wait: false,
          }],
        ]);
        leadActionResults.push({ phase: 'immediate-spill', workerCalls });
        return 'Delegated immediate-spill worker.';
      }
      if (/Delegate three workers while peers are busy/i.test(latestRequest)) {
        // Spike Linux-Desktop CPU to 88% now that the lead turn itself has started, so ALL computers are > 60% CPU
        deskCpu = 88.0;
        if (hubUrlForHook) {
          await fetch(`${hubUrlForHook}/api/computers/resources?refresh=1`);
        }
        const workerCalls = await callReverseMcp(params.mcpRunId, 'teharness-workers', [
          ['worker_start', { task: 'Queued worker A', computerId: 'local', provider: 'claude', effort: 'high', folder: subDir, wait: false }],
          ['worker_start', { task: 'Queued worker B', computerId: 'local', provider: 'codex', effort: 'high', folder: subDir, wait: false }],
          ['worker_start', { task: 'Queued worker C', computerId: 'local', provider: 'grok', effort: 'medium', folder: subDir, wait: false }],
        ]);
        leadActionResults.push({ phase: 'park-then-drain', workerCalls });
        return 'Queued 3 workers while all hosts busy.';
      }
      if (/Run pinned workstation_task on local/i.test(latestRequest)) {
        const reachCalls = await callReverseMcp(params.mcpRunId, 'workstations', [
          ['workstation_task', {
            computer: 'local',
            task: 'Pinned workstation reach step',
            provider: 'claude',
          }],
        ]);
        leadActionResults.push({ phase: 'pinned-workstation-task', reachCalls });
        return 'Completed pinned workstation_task.';
      }
      if (/Run scheduled premarket verification/i.test(latestRequest)) {
        return 'Premarket verification completed on spilled workstation.';
      }
      return 'Done.';
    },
  });

  let localSpawnSeq = 0;
  const srv = createHarnessServer({
    port: 0,
    stateDir: dir,
    tesiProfile: null,
    execMode: 'live-cli',
    enableFleetHub: false,
    detectCliOnPath: () => ({ installed: true }),
    readResources: () => ({
      availableBytes: 24 * GiB,
      totalBytes: 48 * GiB,
      load1m: localCpu > 60 ? 34.0 : 1.0,
      cores: 16,
      cpuBusyPercent: localCpu,
    }),
    resourceCheckIntervalMs: 40,
    connectConfig: {
      workspaceId: 'ws-multi',
      workspaceIds: ['ws-multi'],
      brokerUrl: fx.brokerUrl,
      tokenFile,
    },
    spawnImpl: (cmd) => {
      const pid = 41000 + (++localSpawnSeq);
      const proc = Object.assign(new EventEmitter(), {
        pid,
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null,
        signalCode: null,
        kill() {
          if (this.exitCode !== null) return true;
          this.exitCode = 0;
          queueMicrotask(() => {
            this.emit('exit', 0, null);
            this.emit('close', 0, null);
          });
          return true;
        },
      });
      if (/(?:^|[\\/])claude(?:\.exe)?$/i.test(String(cmd || ''))) {
        proc.stdin.once('data', () => {
          const frames = [
            { type: 'system', subtype: 'init', session_id: `local-sess-${pid}` },
            { type: 'assistant', message: { content: [{ type: 'text', text: 'Executed on local host.' }] } },
            { type: 'result', is_error: false, result: 'Executed on local host.' },
          ];
          for (const frame of frames) proc.stdout.write(`${JSON.stringify(frame)}\n`);
          proc.exitCode = 0;
          queueMicrotask(() => {
            proc.emit('exit', 0, null);
            proc.emit('close', 0, null);
          });
        });
      }
      return proc;
    },
  });

  const { url } = await srv.listen();
  hubUrlForHook = url;
  t.after(async () => {
    try { await srv.close(); } finally { await fx.close(); }
  });

  await fetch(`${url}/api/fleet`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-teharness-fleet': '1' },
    body: JSON.stringify({ action: 'reconcile' }),
  });

  const wsRes = await (await fetch(`${url}/api/workspaces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'upsert',
      id: 'ws-multi',
      name: 'Research',
      path: localWorkDir,
      computerId: 'local',
      folders: [
        { computerId: 'local', path: localWorkDir },
        { computerId: winPair, path: 'C:\\Users\\user\\Work' },
        { computerId: deskPair, path: '/home/user/Work' },
      ],
      computers: [
        { computerId: 'local', allowWorkers: true },
        { computerId: winPair, allowWorkers: true },
        { computerId: deskPair, allowWorkers: true },
      ],
    }),
  })).json();
  assert.equal(wsRes.ok, true);

  await fetch(`${url}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ maxCpuPercent: 60, fleetMode: 'native', automaticComputeManagement: true }),
  });
  await fetch(`${url}/api/computers/resources?refresh=1`);

  // Create a remote Connect lead on Linux-Desktop (deskPair)
  const remoteLeadRes = await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Topology Lead',
      provider: 'codex',
      workspaceId: 'ws-multi',
      computerId: deskPair,
      workspace: '/home/user/Work',
    }),
  })).json();
  assert.equal(remoteLeadRes.ok, true, JSON.stringify(remoteLeadRes));
  const remoteLeadId = remoteLeadRes.lead.id;

  // Phase 1: local=98.9%, Linux-Desktop=15% (so lead turn runs), Workstation-Win=8% ->
  // worker_start(computerId='local', effort='max', folder=subDir) MUST spill immediately to Workstation-Win!
  deskCpu = 15.0;
  winCpu = 8.0;
  await fetch(`${url}/api/computers/resources?refresh=1`);

  const turn1 = await (await fetch(`${url}/api/leads/${remoteLeadId}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Delegate immediate-spill worker' }),
  })).json();
  assert.equal(turn1.ok, true, JSON.stringify(turn1));

  let spilledWorker1 = null;
  const deadline1 = Date.now() + 8000;
  while (Date.now() < deadline1) {
    const st = await (await fetch(`${url}/api/state`)).json();
    const lead = st.leads.find((l) => l.id === remoteLeadId);
    const w = (lead?.workers || []).find((row) => row.dispatchSource === 'lead');
    const hasFollowUp = (lead?.messages || []).some((m) => m.role === 'assistant' && !m.streaming && /Noted delegated worker completion/.test(m.text || ''));
    if (w && (w.status === 'completed' || w.status === 'done') && hasFollowUp && lead.status === 'ready' && (lead.queue?.count ?? 0) === 0) {
      spilledWorker1 = w;
      break;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(spilledWorker1, `Expected worker_start(computerId="local") from remote Connect lead to spill and finish; results=${JSON.stringify(leadActionResults)}`);
  assert.equal(spilledWorker1.computerId, winPair, 'Delegated worker must spill onto idle Workstation-Win instead of pinning to local');
  assert.notEqual(spilledWorker1.pinComputer, true);

  // Phase 2: All hosts are > 60% CPU when workers are delegated (local=98.9%, Workstation-Win=85%, Linux-Desktop spikes to 88% inside turn) ->
  // 3 workers park on local (202 waiting-for-resources, NOT 429 and NOT pinned as reach=true), then automatically spill to Workstation-Win once winCpu drops to 10%!
  winCpu = 85.0;
  deskCpu = 45.0;
  await fetch(`${url}/api/computers/resources?refresh=1`);

  const turn2 = await (await fetch(`${url}/api/leads/${remoteLeadId}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Delegate three workers while peers are busy' }),
  })).json();
  assert.equal(turn2.ok, true, JSON.stringify(turn2));

  let parkedWorkers = [];
  const parkDeadline = Date.now() + 8000;
  while (Date.now() < parkDeadline) {
    const st = await (await fetch(`${url}/api/state`)).json();
    const lead = st.leads.find((l) => l.id === remoteLeadId);
    const waiting = (lead?.workers || []).filter((w) => /Queued worker [ABC]/.test(w.objective || ''));
    if (waiting.length === 3 && lead.status === 'ready') {
      parkedWorkers = waiting;
      break;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(parkedWorkers.length, 3, `Expected 3 queued workers when all computers > 60% CPU, got ${JSON.stringify(parkedWorkers)}`);
  for (const w of parkedWorkers) {
    assert.equal(w.status, 'waiting-for-resources');
    assert.notEqual(w.reach, true, 'worker_start(computerId="local") from remote lead must NOT set reach=true');
    assert.notEqual(w.pinComputer, true, 'worker_start(computerId="local") from remote lead must NOT set pinComputer=true');
  }

  // Now drop Workstation-Win CPU to 10% while local stays at 98.9% and Linux-Desktop stays at 88%!
  winCpu = 10.0;
  await fetch(`${url}/api/computers/resources?refresh=1`);

  let drainedAllThree = false;
  const drainDeadline = Date.now() + 8000;
  while (Date.now() < drainDeadline) {
    const st = await (await fetch(`${url}/api/state`)).json();
    const lead = st.leads.find((l) => l.id === remoteLeadId);
    const targetWorkers = (lead?.workers || []).filter((w) => /Queued worker [ABC]/.test(w.objective || ''));
    if (targetWorkers.length === 3 && targetWorkers.every((w) => w.computerId === winPair && (w.status === 'completed' || w.status === 'done'))) {
      drainedAllThree = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(drainedAllThree, true, 'All 3 waiting workers must automatically spill to idle Workstation-Win while local stays at 98.9% CPU');

  // Let the worker-result follow-up turns on remoteLeadId settle before testing pinned workstation_task.
  deskCpu = 15.0;
  await fetch(`${url}/api/computers/resources?refresh=1`);
  const settleDeadline = Date.now() + 8000;
  while (Date.now() < settleDeadline) {
    const st = await (await fetch(`${url}/api/state`)).json();
    const lead = st.leads.find((l) => l.id === remoteLeadId);
    if (lead?.status === 'ready' && (lead.queue?.count ?? 0) === 0) break;
    await new Promise((r) => setTimeout(r, 40));
  }

  // Phase 2b: Intentional cross-computer `workstation_task` targeting `local` stays strictly pinned to `local`
  // even while `local` is at 98.9% CPU and `Workstation-Win` is idle at 10% CPU.
  localCpu = 98.9;
  winCpu = 10.0;
  deskCpu = 15.0;
  await fetch(`${url}/api/computers/resources?refresh=1`);

  const reachTurn = await (await fetch(`${url}/api/leads/${remoteLeadId}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Run pinned workstation_task on local' }),
  })).json();
  assert.equal(reachTurn.ok, true, JSON.stringify(reachTurn));

  let pinnedReachWorker = null;
  const reachParkDeadline = Date.now() + 8000;
  while (Date.now() < reachParkDeadline) {
    const st = await (await fetch(`${url}/api/state`)).json();
    const lead = st.leads.find((l) => l.id === remoteLeadId);
    const w = (lead?.workers || []).find((row) => /Pinned workstation reach step/.test(row.objective || ''));
    if (w) {
      pinnedReachWorker = w;
      break;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(pinnedReachWorker, 'Expected workstation_task worker to be created on local');
  assert.equal(pinnedReachWorker.computerId, 'local');
  assert.equal(pinnedReachWorker.status, 'waiting-for-resources');
  assert.equal(pinnedReachWorker.reach, true, 'workstation_task targeting local must set reach=true');
  assert.equal(pinnedReachWorker.pinComputer, true, 'workstation_task targeting local must set pinComputer=true');

  // Across multiple resource sweeps while Workstation-Win is idle (10%), the pinned reach step must stay on local.
  await fetch(`${url}/api/computers/resources?refresh=1`);
  await new Promise((r) => setTimeout(r, 200));
  {
    const st = await (await fetch(`${url}/api/state`)).json();
    const lead = st.leads.find((l) => l.id === remoteLeadId);
    const w = (lead?.workers || []).find((row) => row.id === pinnedReachWorker.id);
    assert.equal(w?.computerId, 'local', 'Pinned workstation_task must not spill onto idle Workstation-Win');
    assert.equal(w?.status, 'waiting-for-resources');
  }

  // Drop local CPU briefly so the pinned workstation_task executes on local and the remote lead turn completes.
  localCpu = 10.0;
  let completedPinnedWorker = null;
  const reachDoneDeadline = Date.now() + 8000;
  while (Date.now() < reachDoneDeadline) {
    const st = await (await fetch(`${url}/api/state`)).json();
    const lead = st.leads.find((l) => l.id === remoteLeadId);
    const w = (lead?.workers || []).find((row) => row.id === pinnedReachWorker.id);
    if (w && (w.status === 'done' || w.status === 'completed') && lead?.status === 'ready' && (lead.queue?.count ?? 0) === 0) {
      completedPinnedWorker = w;
      break;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(completedPinnedWorker, 'Pinned workstation_task must execute on local once local CPU drops');
  assert.equal(completedPinnedWorker.computerId, 'local');

  // Phase 3: Local Antigravity lead woken while local=98.9% and Linux-Desktop=88% spills onto idle Workstation-Win
  // (verifying device-id -> pairId reverseMcpCapabilities indexing for win32 Antigravity Knowledge capability)
  localCpu = 98.9;
  deskCpu = 88.0;
  winCpu = 10.0;
  await fetch(`${url}/api/computers/resources?refresh=1`);

  const localAgyLead = await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Scheduled Checker',
      provider: 'antigravity',
      workspaceId: 'ws-multi',
      computerId: 'local',
      workspace: localWorkDir,
    }),
  })).json();
  assert.equal(localAgyLead.ok, true);
  const agyTurn = await (await fetch(`${url}/api/leads/${localAgyLead.lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Run scheduled premarket verification' }),
  })).json();
  assert.equal(agyTurn.ok, true, JSON.stringify(agyTurn));
  assert.notEqual(agyTurn.queued, true, 'Local Antigravity lead should spill immediately to idle Workstation-Win instead of waiting 30+ min on local CPU');

  let agySpilledDone = false;
  const agyDeadline = Date.now() + 8000;
  while (Date.now() < agyDeadline) {
    const st = await (await fetch(`${url}/api/state`)).json();
    const agyLead = st.leads.find((l) => l.id === localAgyLead.lead.id);
    const hasReply = (agyLead?.messages || []).some(
      (m) => m.role === 'assistant' && !m.streaming && /Premarket verification completed on spilled workstation/.test(m.text || ''),
    );
    if (agyLead?.status === 'ready' && hasReply) {
      agySpilledDone = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(agySpilledDone, true, 'Spilled local Antigravity lead turn must run with Knowledge and complete on Workstation-Win');
  assert.ok(
    fx.submitted.some((s) => s.pairId === winPair && /Run scheduled premarket verification/.test(s.args?.contract?.objective || '')),
    'Expected spilled Antigravity lead contract to be submitted to Workstation-Win',
  );
});
