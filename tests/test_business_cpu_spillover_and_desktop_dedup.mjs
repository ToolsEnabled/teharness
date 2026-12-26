import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { realpath, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { PROBE_SENTINEL } from '../server/lib/remote-shell.mjs';
import { RUN_OUTCOME } from '../server/lib/safety-guard.mjs';
import { launchCapacity } from '../web/launch-capacity.js';

const GiB = 1024 ** 3;

async function startConnectFixture({ winPair, deskPair, getWinCpu, getDeskCpu, shouldFailGemini = () => false }) {
  const submitted = [];
  const contracts = new Map();
  const openStreams = new Set();
  let seq = 0;
  let failedOnce = false;

  const broker = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (req.url === '/v1/device/events') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write('\n');
        openStreams.add(res);
        return;
      }
      res.setHeader('content-type', 'application/json');
      const body = raw ? JSON.parse(raw) : {};
      if (req.url === '/v1/device/call' && (body.op === 'mcp.frame' || body.op === 'mcp.close')) {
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
                folder: '/srv/desktop/Work',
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
        const isWin = body.pairId === winPair;
        const cpu = isWin ? getWinCpu() : getDeskCpu();
        res.end(JSON.stringify({
          ok: true,
          value: {
            platform: isWin ? 'win32' : 'linux',
            arch: 'x64',
            cliCapabilities: { claude: true, codex: true, grok: true, gemini: true },
            resources: {
              cpuCount: isWin ? 16 : 8,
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
          seq += 1;
          const contractId = `fc_spill_${seq}`;
          submitted.push({ pairId: body.pairId, args: params.args, mcpServers: params.mcpServers, mcpRunId: params.mcpRunId, contractId });
          const failGem = shouldFailGemini() && !failedOnce;
          if (failGem) failedOnce = true;
          const rec = {
            contractId,
            status: 'in_progress',
            revision: 1,
            failure: failGem ? { code: 'ANTIGRAVITY_INCOMPLETE', message: 'ANTIGRAVITY_INCOMPLETE' } : null,
            reportedOutcome: failGem ? { items: [] } : { items: [{ text: `Completed on ${body.pairId === winPair ? 'Workstation-Win' : 'Linux-Desktop'} (${params.args?.contract?.provider}): ${String(params.args?.contract?.objective || '').slice(-120)}` }] },
            checkedOutcome: { status: failGem ? 'unknown' : 'verified', summary: failGem ? '' : `Verified on ${body.pairId}` },
          };
          contracts.set(contractId, rec);
          setTimeout(() => {
            rec.status = failGem ? 'paused' : 'completed';
            rec.revision = 2;
          }, 80);
          res.end(JSON.stringify({ ok: true, value: { disposition: 'submitted', contract: { contractId, status: 'in_progress', revision: 1 } } }));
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
    broker,
    brokerUrl: `http://127.0.0.1:${broker.address().port}/`,
    submitted,
    async close() {
      for (const s of openStreams) { try { s.end(); } catch {} }
      broker.closeAllConnections?.();
      await new Promise((resolve) => broker.close(resolve));
    },
  };
}

test('System Launch Capacity and Fleet placement show Desktop ONCE (merging SSH alias into Connect with rolled-up slots) and spill CPU-blocked Business leads & workers to idle Connect workstation', async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'teharness-biz-spill-dedup-')));
  const winPair = 'pair-' + 'a'.repeat(32);
  const deskPair = 'pair-' + 'b'.repeat(32);
  let localCpu = 18;
  let winCpu = 0;
  let deskCpu = 32;
  let failGemini = false;

  const fx = await startConnectFixture({
    winPair,
    deskPair,
    getWinCpu: () => winCpu,
    getDeskCpu: () => deskCpu,
    shouldFailGemini: () => failGemini,
  });

  const tokenFile = join(dir, 'bridge.token');
  await writeFile(tokenFile, 'fixture-token', { mode: 0o600 });

  const runImpl = async () => ({
    outcome: RUN_OUTCOME.SUCCESS,
    exitCode: 0,
    stdout: [
      PROBE_SENTINEL,
      'home=/srv/desktop',
      'cli=claude',
      'cli=codex',
      'cli=grok',
      'cli=agy',
      'folder=yes',
      `memAvailableKiB=${20 * 1024 * 1024}`,
      `memTotalKiB=${32 * 1024 * 1024}`,
      'load1m=1.2',
      'cores=8',
      `cpuBusyPercent=${deskCpu}`,
      `end=${PROBE_SENTINEL}`,
    ].join('\n'),
    stderr: '',
  });

  const holdProcs = [];
  const spawnImpl = () => {
    const proc = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null,
      killed: false,
      kill() {
        this.killed = true;
        this.exitCode = 0;
        queueMicrotask(() => {
          this.emit('exit', 0);
          this.emit('close', 0);
        });
      },
    });
    holdProcs.push(proc);
    return proc;
  };

  const srv = createHarnessServer({
    port: 0,
    stateDir: dir,
    tesiProfile: null,
    execMode: 'live-cli',
    enableFleetHub: false,
    sshCommand: 'fixture-ssh',
    detectCliOnPath: () => ({ installed: true }),
    readResources: () => ({
      availableBytes: 24 * GiB,
      totalBytes: 48 * GiB,
      load1m: 1.5,
      cores: 16,
      cpuBusyPercent: localCpu,
    }),
    resourceCheckIntervalMs: 40,
    connectConfig: {
      workspaceId: 'ws-biz',
      workspaceIds: ['ws-biz'],
      brokerUrl: fx.brokerUrl,
      tokenFile,
    },
    runImpl,
    spawnImpl,
  });
  const { url } = await srv.listen();
  t.after(async () => {
    for (const p of holdProcs) p.kill();
    try { await srv.close(); } finally {
      await fx.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  // Add legacy SSH computer with the exact same name as Connect's Linux-Desktop
  const addSsh = await (await fetch(`${url}/api/computers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'upsert', name: 'Linux-Desktop', sshTarget: 'linux-desktop', probe: true }),
  })).json();
  assert.equal(addSsh.ok, true);
  const sshDeskId = addSsh.computer.id;

  // Reconcile Connect peers and populate resources cache
  await fetch(`${url}/api/fleet`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-teharness-fleet': '1' },
    body: JSON.stringify({ action: 'reconcile' }),
  });

  // Create Business workspace containing local, Workstation-Win (Connect), Linux-Desktop (Connect + legacy SSH)
  const wsRes = await (await fetch(`${url}/api/workspaces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'upsert',
      id: 'ws-biz',
      name: 'Business',
      path: dir,
      computerId: 'local',
      folders: [
        { computerId: 'local', path: dir },
        { computerId: winPair, path: 'C:\\Users\\user\\Work' },
        { computerId: deskPair, path: '/srv/desktop/Work' },
        { computerId: sshDeskId, path: '/srv/desktop' },
      ],
      computers: [
        { computerId: 'local', allowWorkers: true },
        { computerId: winPair, allowWorkers: true },
        { computerId: deskPair, allowWorkers: true },
        { computerId: sshDeskId, allowWorkers: true },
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

  // 1. Verify Desktop shows up ONCE in state.launchStatus.computers, launchCapacity(), AND /api/fleet/placement
  const st = await (await fetch(`${url}/api/state`)).json();
  const desktopRows = st.launchStatus.computers.filter((c) => /linux-desktop/i.test(c.name));
  assert.equal(desktopRows.length, 1, `Expected 1 Linux-Desktop in launchStatus.computers, got ${JSON.stringify(desktopRows)}`);
  assert.equal(desktopRows[0].id, deskPair);
  assert.equal(desktopRows[0].route, 'Connect');
  assert.ok(Array.isArray(desktopRows[0].aliases) && desktopRows[0].aliases.includes(sshDeskId),
    `Expected aliases to include legacy SSH id ${sshDeskId}, got ${JSON.stringify(desktopRows[0])}`);

  // Simulate an active SSH slot on legacy sshDeskId -> launchCapacity shows Desktop ONCE and accounts for SSH usage cleanly
  const capState = structuredClone(st);
  capState.launchStatus.slots = [{ computerId: sshDeskId, workspaceId: 'ws-biz', kind: 'lead' }];
  const cap = launchCapacity(capState, { workspaceId: 'ws-biz' });
  const capDesk = cap.computers.filter((c) => /linux-desktop/i.test(c.name));
  assert.equal(capDesk.length, 1, `Expected 1 Linux-Desktop in launchCapacity, got ${JSON.stringify(capDesk)}`);
  assert.equal(capDesk[0].name, 'Linux-Desktop');
  assert.ok(capDesk[0].used === 1 || (cap.additionalUsage || []).some((line) => /1 running via SSH/i.test(line)),
    `Expected SSH lead slot accounted for on Desktop or additionalUsage, got desk=${JSON.stringify(capDesk[0])} extra=${JSON.stringify(cap.additionalUsage)}`);

  const placement = await (await fetch(`${url}/api/fleet/placement?workspaceId=ws-biz`)).json();
  const placementDesk = (placement.candidates || []).filter((c) => /linux-desktop/i.test(c.label || c.computerId || ''));
  assert.equal(placementDesk.length, 1, `Expected 1 Linux-Desktop in /api/fleet/placement, got ${JSON.stringify(placementDesk)}`);

  // 2. Existing Business lead on local: spike local CPU to 82% > 60% while Workstation-Win is 0% ->
  //    sending a turn MUST spill immediately to Workstation-Win (never held waiting on CPU!)
  const leadSpawn = await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Biz Local Lead', provider: 'antigravity', workspaceId: 'ws-biz', workspace: dir, computerId: 'local' }),
  })).json();
  assert.equal(leadSpawn.ok, true);
  assert.equal(leadSpawn.lead.computerId, 'local');

  localCpu = 82;
  winCpu = 0;
  const msgRes = await (await fetch(`${url}/api/leads/${leadSpawn.lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Generate Q4 business vendor summary' }),
  })).json();
  assert.equal(msgRes.ok, true, JSON.stringify(msgRes));
  assert.notEqual(msgRes.queued, true, `Lead turn should spill immediately to idle Workstation-Win instead of queueing on CPU: ${JSON.stringify(msgRes)}`);

  // Wait for Connect spillover turn to complete on Workstation-Win
  let completedLead = null;
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const cur = await (await fetch(`${url}/api/state`)).json();
    const found = cur.leads.find((l) => l.id === leadSpawn.lead.id);
    const lastAssistant = [...(found?.messages || [])].reverse().find((m) => m.role === 'assistant' && !m.streaming && /Completed on Workstation-Win/.test(m.text || ''));
    if (lastAssistant && found.status === 'ready') {
      completedLead = { lead: found, msg: lastAssistant };
      break;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(completedLead, `Expected spilled lead turn to complete on Workstation-Win; submitted=${JSON.stringify(fx.submitted)}`);
  assert.match(completedLead.msg.routeBadge || '', /CPU spillover/);
  assert.equal(fx.submitted[0].pairId, winPair);
  // Under #128 strict remote Knowledge, Windows skips blind Gemini and runs on a Knowledge-capable provider.
  assert.notEqual(fx.submitted[0].args.contract.provider, 'gemini');
  assert.deepEqual(fx.submitted[0].mcpServers, ['knowledge', 'computer', 'tevault', 'teharness-workers', 'workstations']);
  assert.match(fx.submitted[0].mcpRunId || '', /^wrun_/);
  assert.equal(fx.submitted[0].args.contract.scope.folder, 'C:\\Users\\user\\Work');

  // 3. Dispatching a worker with explicit computerId='local' + default local folder while local is CPU-blocked
  //    MUST spill directly onto idle Workstation-Win over direct Connect transport (even with Fleet Hub disabled!)
  const beforeWorkerSubs = fx.submitted.length;
  const wDisp = await (await fetch(`${url}/api/leads/${leadSpawn.lead.id}/dispatch-worker`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      computerId: 'local',
      provider: 'antigravity',
      folder: dir,
      objective: 'Audit business computer utilization across fleet',
    }),
  })).json();
  assert.equal(wDisp.ok, true, JSON.stringify(wDisp));
  assert.equal(wDisp.worker.computerId, winPair, `Expected worker to spill to Workstation-Win, got ${JSON.stringify(wDisp.worker)}`);
  assert.equal(wDisp.worker.folder, 'C:\\Users\\user\\Work');

  let finishedWorker = null;
  const wDeadline = Date.now() + 4000;
  while (Date.now() < wDeadline) {
    const cur = await (await fetch(`${url}/api/state`)).json();
    const found = cur.leads.find((l) => l.id === leadSpawn.lead.id);
    const w = (found?.workers || []).find((row) => row.id === wDisp.worker.id);
    if (w && (w.status === 'completed' || w.status === 'done')) {
      finishedWorker = w;
      break;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(finishedWorker, `Expected spilled Connect worker to complete; submitted=${JSON.stringify(fx.submitted.slice(beforeWorkerSubs))}`);
  assert.equal(fx.submitted[beforeWorkerSubs].pairId, winPair);
  assert.notEqual(fx.submitted[beforeWorkerSubs].args.contract.provider, 'gemini');
  assert.deepEqual(fx.submitted[beforeWorkerSubs].mcpServers, ['knowledge', 'computer', 'tevault', 'workstations']);
  assert.match(fx.submitted[beforeWorkerSubs].mcpRunId || '', /^wrun_/);

  // 4. Spawning a new Business lead with computerId='local' (no explicit local folder) while local is CPU-blocked
  //    MUST automatically place on idle Workstation-Win with its Windows folder!
  const newSpillLead = await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Spilled Biz Lead',
      provider: 'claude',
      workspaceId: 'ws-biz',
      computerId: 'local',
    }),
  })).json();
  assert.equal(newSpillLead.ok, true, JSON.stringify(newSpillLead));
  assert.equal(newSpillLead.lead.computerId, winPair);
  assert.equal(newSpillLead.lead.workspace, 'C:\\Users\\user\\Work');

  // 5. Queued lead turn (initially both local=82% and Workstation-Win=85% over limit) MUST drain onto
  //    Workstation-Win via drainLeadQueue/runResourceSweep as soon as Workstation-Win drops to 0% while local stays at 82%.
  winCpu = 85;
  deskCpu = 85;
  await fetch(`${url}/api/computers/resources?refresh=1`);
  const queuedMsg = await (await fetch(`${url}/api/leads/${leadSpawn.lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Run queued turn once workstation frees up' }),
  })).json();
  assert.equal(queuedMsg.ok, true);
  assert.equal(queuedMsg.queued, true, 'When all hosts are over CPU limit, turn should queue');

  // Also queue a local worker while all hosts are over CPU
  const queuedWorker = await (await fetch(`${url}/api/leads/${leadSpawn.lead.id}/dispatch-worker`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ computerId: 'local', provider: 'claude', folder: dir, objective: 'Run queued worker once workstation frees up' }),
  })).json();
  assert.equal(queuedWorker.ok, true, JSON.stringify(queuedWorker));
  assert.equal(queuedWorker.worker.status, 'waiting-for-resources', JSON.stringify(queuedWorker));

  const subsBeforeDrain = fx.submitted.length;
  winCpu = 0;
  await fetch(`${url}/api/computers/resources?refresh=1`);

  let drainedLead = false;
  let drainedWorker = false;
  const drainDeadline = Date.now() + 5000;
  while (Date.now() < drainDeadline && (!drainedLead || !drainedWorker)) {
    const cur = await (await fetch(`${url}/api/state`)).json();
    const found = cur.leads.find((l) => l.id === leadSpawn.lead.id);
    if ((found?.queue?.count ?? 0) === 0
      && (found?.messages || []).some((m) => m.role === 'assistant' && !m.streaming && /Run queued turn once workstation frees up/.test(m.text || ''))) {
      drainedLead = true;
    }
    if ((found?.workers || []).some((w) => w.computerId === winPair && (w.status === 'completed' || w.status === 'done')
      && /Run queued worker once workstation frees up/.test(w.output || ''))) {
      drainedWorker = true;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(drainedLead, true, `Expected queued Business lead turn to spill to Workstation-Win while local stayed at 82%; new subs=${JSON.stringify(fx.submitted.slice(subsBeforeDrain))}`);
  assert.equal(drainedWorker, true, `Expected queued Business worker to spill via resumeWorker to Workstation-Win while local stayed at 82%; new subs=${JSON.stringify(fx.submitted.slice(subsBeforeDrain))}`);

  // 6. Connect zero-output provider failover: if Gemini/Antigravity ends with ANTIGRAVITY_INCOMPLETE on Workstation-Win,
  //    the spilled turn automatically fails over to Codex on Workstation-Win and succeeds!
  failGemini = true;
  const subsBeforeFailover = fx.submitted.length;
  const foSend = await (await fetch(`${url}/api/leads/${leadSpawn.lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Run resilient spillover across provider failover' }),
  })).json();
  assert.equal(foSend.ok, true);
  assert.notEqual(foSend.queued, true);
  let failoverMsg = null;
  const foDeadline = Date.now() + 5000;
  while (Date.now() < foDeadline) {
    const cur = await (await fetch(`${url}/api/state`)).json();
    const found = cur.leads.find((l) => l.id === leadSpawn.lead.id);
    const m = [...(found?.messages || [])].reverse().find((row) => row.role === 'assistant' && !row.streaming && /Run resilient spillover across provider failover/.test(row.text || ''));
    if (m && found.status === 'ready') {
      failoverMsg = m;
      break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(failoverMsg, `Expected Connect failover to succeed; subs=${JSON.stringify(fx.submitted.slice(subsBeforeFailover))}`);
  const foProviders = fx.submitted.slice(subsBeforeFailover).map((s) => s.args?.contract?.provider);
  assert.ok(foProviders.length >= 2 && foProviders[1] !== foProviders[0], `Expected fallback provider after primary failure, got ${JSON.stringify(foProviders)}`);
  assert.match(failoverMsg.routeBadge || '', /CPU spillover/);
});
