// RED->GREEN regression suite for SAB-FLT-01..05 (Fleet V5/V6 batched coalesced delivery,
// pure reach-stub suppression, human /queue priority, loop-safe workerReachRewrite,
// restartDispatch flag preservation, explicit computer pinning + reachRouted on spillover,
// and hardened OS/host-bound noCrossOsCapacitySpill while preserving D354 portable spillover).
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';

import { selectAutoWorkerComputer } from '../server/lib/auto-worker-placement.mjs';
import { detectDeferral } from '../server/lib/workstation-reach.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { lifoCleanup, rmDirResilient } from './helpers/cleanup.mjs';

const PAIR_WIN = 'pair-f1e0000000000000000000000000aaaa';
const PAIR_LIN = 'pair-f1e0000000000000000000000000bbbb';
const LOCAL_ROOT = '/home/user/Work';
const PEER_LIN_ROOT = '/home/user/PeerWork';
const PEER_WIN_ROOT = 'C:\\Users\\user\\Work';

async function until(fn, label, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await sleep(30);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function makePlacementInputs({
  localBusy = true,
  linBusy = true,
  winBusy = false,
  objective = '',
  localPlatform = 'linux',
  workspaceRebaseRoots = [LOCAL_ROOT, PEER_LIN_ROOT, PEER_WIN_ROOT],
} = {}) {
  const winPeer = {
    computerId: 'device-win-01',
    connectedPairId: PAIR_WIN,
    label: 'Workstation-Win',
    platform: 'win32',
    folder: PEER_WIN_ROOT,
    allowWorkers: true,
    policyAllowWorkers: true,
    deviceWorkAllowed: true,
    status: 'connected',
    clis: ['claude', 'codex', 'agy'],
  };
  const linPeer = {
    computerId: 'device-lin-02',
    connectedPairId: PAIR_LIN,
    label: 'Workstation-Lin',
    platform: 'linux',
    folder: PEER_LIN_ROOT,
    allowWorkers: true,
    policyAllowWorkers: true,
    deviceWorkAllowed: true,
    status: 'connected',
    clis: ['claude', 'codex', 'agy'],
  };
  const resourcesSnapshot = {
    devices: [
      {
        id: 'local',
        name: 'Hub-Linux',
        platform: localPlatform,
        status: 'connected',
        transport: 'local',
        allowWorkers: true,
        workAllowed: true,
        resources: { cpuCount: 16, cpuBusyPercent: localBusy ? 95.0 : 12.0, totalMemBytes: 32e9, availMemBytes: 20e9, freeDiskBytes: 100e9 },
      },
      {
        id: PAIR_LIN,
        name: 'Workstation-Lin',
        platform: 'linux',
        status: 'connected',
        transport: 'ToolsEnabled Connect',
        allowWorkers: true,
        workAllowed: true,
        folder: PEER_LIN_ROOT,
        clis: ['claude', 'codex', 'agy'],
        resources: { cpuCount: 16, cpuBusyPercent: linBusy ? 88.0 : 15.0, totalMemBytes: 32e9, availMemBytes: 20e9, freeDiskBytes: 100e9 },
      },
      {
        id: PAIR_WIN,
        name: 'Workstation-Win',
        platform: 'win32',
        status: 'connected',
        transport: 'ToolsEnabled Connect',
        allowWorkers: true,
        workAllowed: true,
        folder: PEER_WIN_ROOT,
        clis: ['claude', 'codex', 'agy'],
        resources: { cpuCount: 16, cpuBusyPercent: winBusy ? 92.0 : 10.0, totalMemBytes: 32e9, availMemBytes: 24e9, freeDiskBytes: 150e9 },
      },
    ],
  };

  return {
    automaticComputeManagement: true,
    lead: { id: 'lead-1', workspaceId: 'ws-flt', workspace: LOCAL_ROOT },
    objective,
    effort: 'high',
    fleetMode: 'off',
    isFleetModeActive: false,
    ignoreFleetOff: true,
    requestedProvider: 'codex',
    localComputerId: 'hub-linux',
    localPlatform,
    localAllowWorkers: true,
    localFolder: LOCAL_ROOT,
    workspaceRebaseRoots,
    resourcesSnapshot,
    fleetDevices: [winPeer, linPeer],
    checkAdmission: (cid) => {
      if (cid === 'local' && localBusy) return { ok: false, code: 'cpu', message: 'CPU at 95%' };
      if ((cid === PAIR_LIN || cid === 'device-lin-02') && linBusy) return { ok: false, code: 'cpu', message: 'CPU at 88%' };
      if ((cid === PAIR_WIN || cid === 'device-win-01') && winBusy) return { ok: false, code: 'cpu', message: 'CPU at 92%' };
      return { ok: true };
    },
    isConnectWorkComputerEligible: (c) => Boolean(c && c.allowWorkers !== false && c.status === 'connected'),
    connectWorkerComputerAllowed: (_lead, comp) => ({ allowed: true, folder: comp.folder }),
    connectWorkerProviders: (comp) => new Set(comp.clis || ['codex', 'claude']),
    workerPlacementAllowed: () => true,
  };
}

// ---------------------------------------------------------------------------
// Test 1: SAB-FLT-05 — Linux/Windows system commands & explicit host-bound prose
//         NEVER spill cross-OS, while D354 portable workspace spillover still works
// ---------------------------------------------------------------------------
test('SAB-FLT-05: Linux/Windows system commands & host-bound prose NEVER spill cross-OS (D354 portable spillover preserved)', () => {
  const mustStayLinux = [
    'Run systemctl --user status demo-hub.service and report active state',
    'Inspect journalctl -u demo-hub.service -n 50 for errors',
    'Check cluster jobs via squeue -u dev and sacct -j 99123',
    'You ARE running directly on Hub-Linux right now; execute local bash and pinned ssh cluster commands directly and DO NOT emit any TEHarness reach lines',
    'You ARE running directly on Workstation-Lin right now and inspect local services',
    'Verify files under /bigdata/datasets/train.csv and /var/log/app.log',
    'Run bash -c "uname -a" and check /opt/tools/bin/check',
  ];
  for (const objective of mustStayLinux) {
    const res = selectAutoWorkerComputer(makePlacementInputs({ localBusy: true, linBusy: true, winBusy: false, objective }));
    assert.notEqual(res.computerId, PAIR_WIN, `Linux/host-bound task MUST NOT spill to Windows: "${objective}" -> got ${res.computerId} (${res.decision?.reason})`);
  }

  // Windows-only system commands must NEVER spill onto an idle Linux host when Windows is saturated.
  const winOnlyInputs = makePlacementInputs({
    localBusy: true,
    linBusy: false,
    winBusy: true,
    localPlatform: 'win32',
    objective: 'Run powershell -Command "Get-Service" and schtasks /query on this host',
  });
  const winRes = selectAutoWorkerComputer(winOnlyInputs);
  assert.notEqual(winRes.computerId, PAIR_LIN, `Windows system task MUST NOT spill to Linux: got ${winRes.computerId}`);

  // D354 preserved: genuinely portable / workspace-rebased task DOES spill to idle Windows peer.
  const portable = selectAutoWorkerComputer(makePlacementInputs({
    localBusy: true,
    linBusy: true,
    winBusy: false,
    objective: `Review ${LOCAL_ROOT}/src/router.mjs and summarize failing unit tests`,
  }));
  assert.equal(portable.computerId, PAIR_WIN, `D354 portable task must spill to idle Windows peer, got ${portable.computerId}`);
});

// ---------------------------------------------------------------------------
// Test 2: SAB-FLT-02 unit — detectDeferral rejects normal worker status narration
//         while preserving genuine deferrals
// ---------------------------------------------------------------------------
test('SAB-FLT-02 unit: detectDeferral ignores worker status narration & reach notices while catching real deferrals', () => {
  const names = ['Hub-Linux', 'Workstation-Lin', 'Workstation-Win'];
  const narrations = [
    'I am running the strictly read-only inspection on Hub-Linux right now.',
    'Running read-only inspection on Workstation-Lin to verify unit tests.',
    'You ARE running directly on Hub-Linux right now; execute local bash and pinned ssh cluster commands directly.',
    '[TEHarness reach] Started on Hub-Linux through ToolsEnabled Connect; its result follows as another worker result.',
    '- Check service status on Hub-Linux: active (running)',
    '- Verify build artifacts on Workstation-Win: passed',
  ];
  for (const line of narrations) {
    const det = detectDeferral(line, { names });
    assert.equal(det.deferral, false, `Status narration wrongly triggered detectDeferral (${det.family}): "${line}"`);
  }

  const realDeferrals = [
    'Please run `npm test` on Hub-Linux yourself and paste the output.',
    'Switch to a local lead on Hub-Linux to finish this.',
    'I cannot reach Hub-Linux from Workstation-Win.',
  ];
  for (const line of realDeferrals) {
    const det = detectDeferral(line, { names });
    assert.equal(det.deferral, true, `Genuine deferral missed: "${line}"`);
  }
});

// ---------------------------------------------------------------------------
// Shared live-hub fixture with controllable fake CLI + fake Connect broker
// ---------------------------------------------------------------------------
function makeFakeClaudeSpawner() {
  const calls = [];
  const spawnImpl = (program, argv = [], opts = {}) => {
    const bin = path.basename(String(program)).replace(/\.exe$/i, '');
    if (bin !== 'claude') throw Object.assign(new Error(`unexpected bin ${bin}`), { code: 'ENOENT' });
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.exitCode = null;
    proc.pid = 930000 + calls.length;
    const rec = {
      argv,
      cwd: opts?.cwd || null,
      env: opts?.env || {},
      prompt: '',
      finished: false,
      finish(text = 'DONE') {
        if (this.finished) return;
        this.finished = true;
        const emit = (o) => proc.stdout.write(`${JSON.stringify(o)}\n`);
        emit({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
        emit({ type: 'result', subtype: 'success', result: text });
        proc.stdout.end();
        proc.exitCode = 0;
        proc.emit('exit', 0, null);
        proc.emit('close', 0, null);
      },
    };
    proc.kill = () => {
      if (proc.exitCode !== null) return;
      proc.exitCode = 0;
      queueMicrotask(() => { proc.emit('exit', 0, null); proc.emit('close', 0, null); });
    };
    calls.push(rec);
    let buf = '';
    let gotPrompt = false;
    proc.stdin.on('data', (chunk) => {
      if (gotPrompt) return;
      buf += String(chunk);
      const line = buf.split('\n').find((l) => { try { return Boolean(JSON.parse(l)?.message?.content); } catch { return false; } });
      if (!line) return;
      gotPrompt = true;
      rec.prompt = JSON.parse(line).message.content.map((c) => c.text || '').join('\n');
      proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: `flt-${calls.length}` })}\n`);
      if (rec.onPrompt) rec.onPrompt(rec);
    });
    return proc;
  };
  return { calls, spawnImpl };
}

async function makeFakeBroker({ linCpu = 88, winCpu = 10, onSubmit = null } = {}) {
  const tokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-flt-tok-'));
  const tokenFile = path.join(tokenDir, 'bridge.token');
  const token = 'flt-test-broker-token-12345';
  fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });

  const submits = [];
  const contracts = new Map();
  const openStreams = new Set();
  let seq = 0;
  let curLinCpu = linCpu;
  let curWinCpu = winCpu;

  const devices = () => [
    {
      pairId: PAIR_LIN,
      name: 'Workstation-Lin',
      state: 'connected',
      allowWorkers: true,
      workAllowed: true,
      folder: PEER_LIN_ROOT,
      platform: 'linux',
      arch: 'x64',
      cliCapabilities: { claude: true, codex: true, grok: true, gemini: true },
      reverseMcpCapabilities: { claude: true, codex: true, grok: true, gemini: true },
      resources: { cpuCount: 16, cpuBusyPercent: curLinCpu, totalMemBytes: 32e9, availMemBytes: 20e9, freeDiskBytes: 150e9 },
    },
    {
      pairId: PAIR_WIN,
      name: 'Workstation-Win',
      state: 'connected',
      allowWorkers: true,
      workAllowed: true,
      folder: PEER_WIN_ROOT,
      platform: 'win32',
      arch: 'x64',
      cliCapabilities: { claude: true, codex: true, grok: true, gemini: true },
      reverseMcpCapabilities: { claude: true, codex: true, grok: true, gemini: true },
      resources: { cpuCount: 16, cpuBusyPercent: curWinCpu, totalMemBytes: 32e9, availMemBytes: 24e9, freeDiskBytes: 180e9 },
    },
  ];

  const send = (res, code, body) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if ((req.headers.authorization || '') !== `Bearer ${token}`) return send(res, 401, { error: 'unauthorized' });
      if (req.url === '/v1/device/events') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write('\n');
        openStreams.add(res);
        req.on('close', () => openStreams.delete(res));
        return;
      }
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      const { op, pairId, params = {} } = body;
      if (op === 'mcp.frame' || op === 'mcp.close') return send(res, 200, { ok: true, value: {} });
      if (op === 'status') return send(res, 200, { ok: true, value: { computers: devices() } });
      if (op === 'probe') {
        const d = devices().find((row) => row.pairId === pairId);
        if (!d) return send(res, 404, { ok: false, error: 'device_not_found' });
        return send(res, 200, { ok: true, value: { ...d, available: true } });
      }
      if (op === 'work' && params.method === 'submit') {
        const contract = params.args?.contract || {};
        const cid = `fc_flt_${++seq}`;
        const subRec = { pairId, contract, cid };
        submits.push(subRec);
        const custom = onSubmit ? onSubmit(subRec) : null;
        const rec = {
          contractId: cid,
          revision: 1,
          status: custom?.status || 'completed',
          failure: null,
          reportedOutcome: { items: [{ text: custom?.text ?? `REMOTE_OK ${cid}` }] },
          checkedOutcome: { status: 'verified' },
        };
        contracts.set(cid, rec);
        return send(res, 200, { ok: true, value: { ok: true, contractId: cid, contract: rec, revision: 1, status: rec.status } });
      }
      if (op === 'work' && params.method === 'inspect') {
        const rec = contracts.get(params.args?.contractId);
        return send(res, 200, { ok: true, value: rec ? { ok: true, contract: rec } : { ok: false, error: 'not_found' } });
      }
      return send(res, 200, { ok: true, value: {} });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    config: { brokerUrl: `http://127.0.0.1:${port}`, tokenFile, localName: 'Hub-Linux', workspaceId: 'ws-flt', workspaceIds: ['ws-flt'] },
    submits,
    contracts,
    setCpu({ lin, win } = {}) {
      if (lin !== undefined) curLinCpu = lin;
      if (win !== undefined) curWinCpu = win;
    },
    completeContract(cid, text) {
      const rec = contracts.get(cid);
      if (rec) {
        rec.status = 'completed';
        rec.revision += 1;
        rec.reportedOutcome = { items: [{ text }] };
      }
    },
    async close() {
      for (const s of openStreams) { try { s.end(); s.destroy?.(); } catch {} }
      openStreams.clear();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      rmDirResilient(tokenDir);
    },
  };
}

// ---------------------------------------------------------------------------
// Test 3: SAB-FLT-01 — 10 workers finishing while lead is busy produce EXACTLY 1
//         coalesced batch wake, pure reach stubs produce 0 wakes, human prompt
//         jumps ahead of automation batch, and /queue shows clean batch summary
// ---------------------------------------------------------------------------
test('SAB-FLT-01: 10 finished workers coalesce into ONE batch wake, pure reach stubs suppress wake, human queue stays prioritized', { timeout: 60_000 }, async (t) => {
  const defer = lifoCleanup(t);
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-flt01-state-'));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-flt01-work-'));
  const spawner = makeFakeClaudeSpawner();
  defer(() => { rmDirResilient(stateDir); rmDirResilient(workDir); });

  const hub = createHarnessServer({
    port: 0,
    host: '127.0.0.1',
    stateDir,
    defaultWorkspace: workDir,
    localLlmUrl: 'http://127.0.0.1:1',
    execMode: 'live-cli',
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    remoteKnowledgePolicy: 'notice',
    spawnImpl: spawner.spawnImpl,
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', path: bin === 'claude' ? '/usr/bin/claude' : null }),
    readResources: () => ({ cpuBusyPercent: 10, load1m: 0.5, cores: 16, totalBytes: 32e9, availableBytes: 24e9 }),
  });
  defer(() => hub.close());
  const { url } = await hub.listen();
  const api = async (ep, body, method = body === undefined ? 'GET' : 'POST') => {
    const res = await fetch(url + ep, {
      method,
      headers: { 'content-type': 'application/json', origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: await res.json() };
  };

  await api('/api/settings', { fleetMode: 'max', maxConcurrentClis: 20 });
  const leadRes = await api('/api/leads', { name: 'BatchLead', provider: 'claude', model: 'claude-sonnet-4-5', computerId: 'local', workspace: workDir });
  assert.equal(leadRes.status, 201);
  const leadId = leadRes.json.lead.id;

  // Start a busy lead turn and hold it open.
  const msgRes = await api(`/api/leads/${leadId}/message`, { text: 'Initial busy parent turn' });
  assert.equal(msgRes.status, 200);
  const parentTurn = await until(() => spawner.calls.find((c) => c.prompt.includes('Initial busy parent turn')), 'parent turn start');
  const runToken = parentTurn.env.TEHARNESS_RUN_TOKEN;
  assert.ok(runToken, 'parent turn must receive TEHARNESS_RUN_TOKEN');

  // Spawn 10 delegated workers + 1 pure handoff-stub worker while parent turn is busy.
  const workerIds = [];
  for (let i = 1; i <= 10; i++) {
    const r = await fetch(`${url}/api/leads/${leadId}/worker-command`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-teharness-run-token': runToken },
      body: JSON.stringify({ task: `BATCH_JOB_${i}: inspect shard ${i}`, computerId: 'local' }),
    });
    const b = await r.json();
    assert.equal(r.status, 201, JSON.stringify(b));
    workerIds.push(b.worker.id);
  }
  const stubR = await fetch(`${url}/api/leads/${leadId}/worker-command`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-teharness-run-token': runToken },
    body: JSON.stringify({ task: 'STUB_JOB: handoff only', computerId: 'local' }),
  });
  const stubB = await stubR.json();
  assert.equal(stubR.status, 201);

  // Wait for all 11 worker processes to receive their prompts and finish them.
  await until(() => spawner.calls.length >= 12, 'all 11 workers started');
  for (let i = 1; i <= 10; i++) {
    const wCall = spawner.calls.find((c) => c.prompt.includes(`BATCH_JOB_${i}:`));
    assert.ok(wCall, `worker ${i} call missing`);
    // Make workers 8, 9, 10 return identical output to test summary dedup inside batch.
    const outText = i >= 8 ? 'IDENTICAL_REPEATED_RESULT_BODY' : `RESULT_FOR_SHARD_${i}`;
    wCall.finish(outText);
  }
  const stubCall = spawner.calls.find((c) => c.prompt.includes('STUB_JOB:'));
  assert.ok(stubCall);
  stubCall.finish('[TEHarness reach] Started on Hub-Linux through ToolsEnabled Connect; its result follows as another worker result.');

  // Wait for all 10 substantive workers to land in the coalesced batch.
  const leadSnap = await until(async () => {
    const s = (await api('/api/state')).json;
    const l = s.leads.find((x) => x.id === leadId);
    return l && (l.pendingWorkerResults?.length || 0) >= 10 ? l : null;
  }, 'all 10 worker results coalesced');
  assert.equal(leadSnap.pendingWorkerResults.length, 10, `expected 10 pending results (excluding suppressed stub), got ${leadSnap.pendingWorkerResults.length}`);

  // MUST be EXACTLY 1 queued automation batch item — NEVER 10 or 11!
  assert.equal(leadSnap.queue.count, 1, `expected 1 coalesced queue item, got ${leadSnap.queue.count}: ${JSON.stringify(leadSnap.queue)}`);
  assert.match(leadSnap.queue.previews[0].preview, /10 worker results ready/i, JSON.stringify(leadSnap.queue.previews));

  const qApi = await api(`/api/leads/${leadId}/queue`);
  assert.equal(qApi.json.items.length, 1);
  assert.match(qApi.json.items[0].displayLabel || '', /10 worker results ready/i);
  assert.match(qApi.json.items[0].text, /\[1\/10\]/);
  assert.match(qApi.json.items[0].text, /\[10\/10\]/);
  assert.doesNotMatch(qApi.json.items[0].text, /STUB_JOB|Started on Hub-Linux/, 'pure reach handoff stub must not enter batch');

  // Now human sends a prompt while busy -> MUST jump AHEAD of the automation batch!
  const humanQ = await api(`/api/leads/${leadId}/message`, { text: 'URGENT_HUMAN_PROMPT: pause and answer me first' });
  assert.equal(humanQ.status, 202, JSON.stringify(humanQ.json));
  assert.equal(humanQ.json.position, 1, `human prompt must be prioritized at position 1 ahead of worker batch, got ${humanQ.json.position}`);

  const qAfterHuman = await api(`/api/leads/${leadId}/queue`);
  assert.equal(qAfterHuman.json.items.length, 2);
  assert.match(qAfterHuman.json.items[0].text, /URGENT_HUMAN_PROMPT/);
  assert.match(qAfterHuman.json.items[1].displayLabel || '', /10 worker results ready/i);

  // Release parent turn -> human prompt MUST run BEFORE the single coalesced worker batch!
  parentTurn.finish('Parent turn finished');
  const humanRun = await until(() => spawner.calls.find((c) => c.prompt.includes('URGENT_HUMAN_PROMPT')), 'human turn started first');
  assert.equal(spawner.calls.some((c) => c.prompt.includes('[1/10]')), false, 'worker batch must not overtake human prompt');
  humanRun.finish('Answered human first');

  const batchRun = await until(() => spawner.calls.find((c) => c.prompt.includes('[1/10]')), 'single coalesced batch turn started');
  assert.match(batchRun.prompt, /\[10\/10\]/);
  assert.match(batchRun.prompt, /RESULT_FOR_SHARD_1/);
  assert.match(batchRun.prompt, /RESULT_FOR_SHARD_7/);
  batchRun.finish('Synthesized all 10 workers in ONE turn');

  await until(async () => {
    const s = (await api('/api/state')).json;
    const l = s.leads.find((x) => x.id === leadId);
    return l && l.status === 'ready' && l.queue.count === 0;
  }, 'lead idle after 1 batch turn');

  // Verify ONLY 1 batch turn ran for all 10 workers.
  const batchCalls = spawner.calls.filter((c) => c.prompt.includes('<worker-result>'));
  assert.equal(batchCalls.length, 1, `expected EXACTLY 1 worker-result wake turn for 10 workers, got ${batchCalls.length}`);

  // Verify lead message + persisted state track all 10 coalesced workerResultIds so restarts never re-deliver them.
  const finalState = (await api('/api/state')).json;
  const finalLead = finalState.leads.find((x) => x.id === leadId);
  const batchMsg = (finalLead.messages || []).find((m) => m.kind === 'worker-result');
  const disk = await until(() => {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(stateDir, 'harness-state.json'), 'utf8'));
      const dl = d.leads.find((x) => x.id === leadId);
      return dl?.suppressedWorkerResultIds?.includes(stubB.worker.id) ? dl : null;
    } catch { return null; }
  }, 'disk state flushed with suppressed stub id');
  const diskLead = disk;
  assert.ok(batchMsg, 'persisted worker-result batch message missing');
  assert.equal(batchMsg.workerResultIds?.length, 10, `expected 10 persisted workerResultIds, got ${JSON.stringify(batchMsg.workerResultIds)}`);
  for (const wid of workerIds) {
    assert.ok(batchMsg.workerResultIds.includes(wid), `missing ${wid} in persisted workerResultIds`);
  }
  assert.ok(diskLead.suppressedWorkerResultIds?.includes(stubB.worker.id), 'suppressed stub worker id must be persisted');
});

// ---------------------------------------------------------------------------
// Test 4: SAB-FLT-02 + SAB-FLT-03 + SAB-FLT-04 — restartDispatch preserves flags,
//         pinned/reach-routed/explicit-remote workers never spill, spillover sets
//         reachRouted: true, and workerReachRewrite cannot fork-bomb
// ---------------------------------------------------------------------------
test('SAB-FLT-02/03/04: restartDispatch preserves reach/pin flags, explicit remote stays pinned, spillover sets reachRouted=true, zero reach fork-bomb', { timeout: 60_000 }, async (t) => {
  const defer = lifoCleanup(t);
  const broker = await makeFakeBroker({
    linCpu: 88,
    winCpu: 10,
    onSubmit: ({ pairId, contract }) => {
      if (pairId === PAIR_WIN && /SPILL_NO_LOOP/.test(String(contract.objective || ''))) {
        return {
          status: 'completed',
          text: 'Ran portable check.\n[TEHarness on Hub-Linux: run loop check]\nPlease run this on Hub-Linux yourself.',
        };
      }
      return { status: 'completed', text: `OK on ${pairId}` };
    },
  });
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-flt234-state-'));
  const localDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-flt234-local-'));
  const spawner = makeFakeClaudeSpawner();
  let localCpu = 96;
  defer(async () => {
    await broker.close();
    rmDirResilient(stateDir);
    rmDirResilient(localDir);
  });

  const hub = createHarnessServer({
    port: 0,
    host: '127.0.0.1',
    stateDir,
    defaultWorkspace: localDir,
    localLlmUrl: 'http://127.0.0.1:1',
    execMode: 'live-cli',
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    remoteKnowledgePolicy: 'notice',
    connectConfig: broker.config,
    resourceCheckIntervalMs: 80,
    spawnImpl: spawner.spawnImpl,
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', path: bin === 'claude' ? '/usr/bin/claude' : null }),
    readResources: () => ({ cpuBusyPercent: localCpu, load1m: localCpu > 75 ? 18 : 0.5, cores: 16, totalBytes: 32e9, availableBytes: 20e9 }),
  });
  defer(() => hub.close());
  const { url } = await hub.listen();
  const api = async (ep, body, method = body === undefined ? 'GET' : 'POST') => {
    const res = await fetch(url + ep, {
      method,
      headers: { 'content-type': 'application/json', origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: await res.json() };
  };

  assert.equal((await api('/api/settings', { fleetMode: 'off', automaticComputeManagement: true, maxCpuPercent: 75 })).status, 200);
  assert.equal((await api('/api/computers/resources?refresh=1')).status, 200);
  const wsRes = await api('/api/workspaces', {
    action: 'upsert',
    id: 'ws-flt',
    name: 'Fleet Fix WS',
    computerId: 'local',
    computers: [
      { computerId: 'local', allowWorkers: true },
      { computerId: PAIR_LIN, allowWorkers: true },
      { computerId: PAIR_WIN, allowWorkers: true },
    ],
    folders: [
      { computerId: 'local', path: localDir },
      { computerId: PAIR_LIN, path: PEER_LIN_ROOT },
      { computerId: PAIR_WIN, path: PEER_WIN_ROOT },
    ],
    isolationMode: 'standard',
    knowledgeMode: 'host',
    isolatedVault: false,
  });
  assert.equal(wsRes.status, 200);

  const leadRes = await api('/api/leads', {
    name: 'SpillGuardLead',
    workspaceId: 'ws-flt',
    computerId: 'local',
    workspace: localDir,
    provider: 'claude',
  });
  assert.equal(leadRes.status, 201);
  const leadId = leadRes.json.lead.id;

  // (A) SAB-FLT-03: Waiting-for-resources worker with pinComputer+reachRouted+reachRound preserves ALL 4 flags
  //     in restartDispatch.body and NEVER spills onto idle PAIR_WIN during resource sweeps!
  const pinnedWait = await api(`/api/leads/${leadId}/dispatch-worker`, {
    computerId: 'local',
    pinComputer: true,
    reach: true,
    reachRouted: true,
    reachRound: 2,
    provider: 'claude',
    folder: localDir,
    objective: 'PINNED_LOCAL_WAIT: stay on local until CPU drops',
  });
  assert.ok([200, 201, 202].includes(pinnedWait.status), JSON.stringify(pinnedWait.json));
  assert.equal(pinnedWait.json.worker.computerId, 'local');
  assert.equal(pinnedWait.json.worker.status, 'waiting-for-resources');

  await sleep(300);
  const diskBefore = JSON.parse(fs.readFileSync(path.join(stateDir, 'harness-state.json'), 'utf8'));
  const waitingRow = diskBefore.leads.find((l) => l.id === leadId).workers.find((w) => w.id === pinnedWait.json.worker.id);
  assert.ok(waitingRow, 'waiting worker must still exist on local (must not spill to Windows)');
  assert.equal(waitingRow.computerId, 'local');
  assert.equal(waitingRow.restartDispatch?.body?.pinComputer, true, 'restartDispatch.body must preserve pinComputer');
  assert.equal(waitingRow.restartDispatch?.body?.reachRouted, true, 'restartDispatch.body must preserve reachRouted');
  assert.equal(waitingRow.restartDispatch?.body?.reachRound, 2, 'restartDispatch.body must preserve reachRound');
  assert.equal(waitingRow.restartDispatch?.body?.reach, true, 'restartDispatch.body must preserve reach');
  assert.equal(broker.submits.length, 0, 'pinned waiting worker must NEVER spill to PAIR_WIN');

  // (B) SAB-FLT-04a: Explicit remote computerId (PAIR_LIN, CPU-saturated) MUST NOT silently spill to PAIR_WIN!
  const explicitLin = await api(`/api/leads/${leadId}/dispatch-worker`, {
    computerId: PAIR_LIN,
    provider: 'claude',
    objective: 'Explicit remote Linux peer target must not be overridden onto Windows',
  });
  assert.notEqual(explicitLin.json?.worker?.computerId, PAIR_WIN, `explicit remote PAIR_LIN must NEVER spill onto PAIR_WIN: ${JSON.stringify(explicitLin.json)}`);

  // (C) SAB-FLT-04b + SAB-FLT-02 + D354: Portable auto worker spills to idle PAIR_WIN WITH reachRouted=true,
  //     and even when that spilled worker emits [TEHarness on Hub-Linux: ...] + deferral text,
  //     workerReachRewrite MUST NOT spawn a runaway follow-up worker!
  const spilled = await api(`/api/leads/${leadId}/dispatch-worker`, {
    computerId: 'auto',
    provider: 'claude',
    objective: 'SPILL_NO_LOOP: portable analysis task that spills to idle Windows peer',
  });
  assert.equal(spilled.status, 201, JSON.stringify(spilled.json));
  assert.equal(spilled.json.worker.computerId, PAIR_WIN, 'D354 portable auto worker must spill to idle PAIR_WIN');
  await until(() => broker.submits.length >= 1, 'spilled Connect submit');

  const spilledRow = await until(() => {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(stateDir, 'harness-state.json'), 'utf8'));
      return d.leads.find((l) => l.id === leadId)?.workers?.find((w) => w.id === spilled.json.worker.id) || null;
    } catch { return null; }
  }, 'spilled worker flushed to harness-state.json');
  assert.equal(spilledRow?.reachRouted, true, 'spilled Connect worker MUST carry reachRouted=true');
  if (spilledRow?.restartDispatch?.body) {
    assert.equal(spilledRow.restartDispatch.body.reachRouted, true, 'spilled Connect worker restartDispatch MUST preserve reachRouted=true');
  }

  await sleep(400);
  assert.equal(broker.submits.length, 1, `spilled worker must not trigger recursive reach submits, got ${broker.submits.length}`);
  assert.equal(spawner.calls.filter((c) => /run loop check/.test(c.prompt)).length, 0, 'spilled reachRouted worker must NEVER trigger workerReachRewrite auto-spawn');

  // (D) Lower local CPU so the pinned waiting worker launches cleanly on local (not spilled).
  localCpu = 12;
  const resumedCall = await until(() => spawner.calls.find((c) => c.prompt.includes('PINNED_LOCAL_WAIT')), 'pinned worker launches on local once CPU clears');
  resumedCall.finish('Local pinned work completed cleanly');
});


// ---------------------------------------------------------------------------
// Test 5: SAB-FLT-02 + SAB-FLT-01 — 3 non-reach workers emitting identical
//         [TEHarness on Workstation-Win: ...] step produce EXACTLY 1 pinned
//         reach worker at reachRound=1 (deduped!), and ZERO pure-stub queue wakes
// ---------------------------------------------------------------------------
test('SAB-FLT-02/01: duplicate workerReachRewrite steps dedup to 1 pinned round=1 worker with 0 stub queue wakes', { timeout: 60_000 }, async (t) => {
  const defer = lifoCleanup(t);
  const broker = await makeFakeBroker({
    linCpu: 15,
    winCpu: 10,
    onSubmit: () => ({ status: 'in_progress', text: 'working' }),
  });
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-flt02-dedup-state-'));
  const localDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-flt02-dedup-local-'));
  const spawner = makeFakeClaudeSpawner();
  defer(async () => {
    await broker.close();
    rmDirResilient(stateDir);
    rmDirResilient(localDir);
  });

  const hub = createHarnessServer({
    port: 0,
    host: '127.0.0.1',
    stateDir,
    defaultWorkspace: localDir,
    localLlmUrl: 'http://127.0.0.1:1',
    execMode: 'live-cli',
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    remoteKnowledgePolicy: 'notice',
    connectConfig: broker.config,
    spawnImpl: spawner.spawnImpl,
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', path: bin === 'claude' ? '/usr/bin/claude' : null }),
    readResources: () => ({ cpuBusyPercent: 10, load1m: 0.5, cores: 16, totalBytes: 32e9, availableBytes: 24e9 }),
  });
  defer(() => hub.close());
  const { url } = await hub.listen();
  const api = async (ep, body, method = body === undefined ? 'GET' : 'POST') => {
    const res = await fetch(url + ep, {
      method,
      headers: { 'content-type': 'application/json', origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: await res.json() };
  };

  assert.equal((await api('/api/settings', { fleetMode: 'max', maxConcurrentClis: 20 })).status, 200);
  assert.equal((await api('/api/computers/resources?refresh=1')).status, 200);
  assert.equal((await api('/api/workspaces', {
    action: 'upsert',
    id: 'ws-flt',
    name: 'Reach Dedup WS',
    computerId: 'local',
    computers: [
      { computerId: 'local', allowWorkers: true },
      { computerId: PAIR_WIN, allowWorkers: true },
    ],
    folders: [
      { computerId: 'local', path: localDir },
      { computerId: PAIR_WIN, path: PEER_WIN_ROOT },
    ],
    isolationMode: 'standard',
    knowledgeMode: 'host',
    isolatedVault: false,
  })).status, 200);

  const leadRes = await api('/api/leads', {
    name: 'DedupLead',
    workspaceId: 'ws-flt',
    computerId: 'local',
    workspace: localDir,
    provider: 'claude',
  });
  const leadId = leadRes.json.lead.id;

  // Keep parent lead turn busy while 3 local non-reach workers finish with the identical reach directive.
  await api(`/api/leads/${leadId}/message`, { text: 'Hold parent turn open during reach dedup test' });
  const parentTurn = await until(() => spawner.calls.find((c) => c.prompt.includes('Hold parent turn open')), 'parent turn');
  const runToken = parentTurn.env.TEHARNESS_RUN_TOKEN;

  for (let i = 1; i <= 3; i++) {
    const r = await fetch(`${url}/api/leads/${leadId}/worker-command`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-teharness-run-token': runToken },
      body: JSON.stringify({ task: `DUP_REACH_SRC_${i}: check remote`, computerId: 'local' }),
    });
    assert.equal(r.status, 201);
  }
  await until(() => spawner.calls.length >= 4, 'all 3 local workers started');
  for (let i = 1; i <= 3; i++) {
    const w = spawner.calls.find((c) => c.prompt.includes(`DUP_REACH_SRC_${i}:`));
    assert.ok(w);
    w.finish('[TEHarness on Workstation-Win: inspect duplicate target step]');
  }

  await until(() => broker.submits.length >= 1, 'first deduplicated reach submit');
  await sleep(300);

  // MUST spawn EXACTLY 1 deduplicated reach worker on PAIR_WIN (NOT 3)!
  assert.equal(broker.submits.length, 1, `expected EXACTLY 1 deduplicated reach submit, got ${broker.submits.length}`);

  const reachWorker = await until(() => {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(stateDir, 'harness-state.json'), 'utf8'));
      return d.leads.find((l) => l.id === leadId)?.workers?.find((w) => w.computerId === PAIR_WIN) || null;
    } catch { return null; }
  }, 'routed worker flushed to disk');
  assert.equal(reachWorker.reachRouted, true, 'routed reach worker must set reachRouted=true');
  assert.equal(reachWorker.reachRound, 1, `workerReachRewrite must increment reachRound to 1, got ${reachWorker.reachRound}`);
  assert.equal(reachWorker.pinComputer, true, 'routeReachStep must set pinComputer=true');
  assert.equal(reachWorker.restartDispatch?.body?.pinComputer, true, 'routed worker restartDispatch must preserve pinComputer=true');
  assert.equal(reachWorker.restartDispatch?.body?.reachRound, 1, 'routed worker restartDispatch must preserve reachRound=1');

  // Verify the pure handoff stub did NOT queue a stub wake onto lead.queue!
  const qSnap = (await api(`/api/leads/${leadId}/queue`)).json;
  const stubItems = (qSnap.items || []).filter((item) => /Started on Workstation-Win/.test(item.text || ''));
  assert.equal(stubItems.length, 0, `pure handoff stubs must NEVER be queued, got ${JSON.stringify(stubItems)}`);

  parentTurn.finish('Parent done');
});
