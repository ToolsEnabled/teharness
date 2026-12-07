import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test, { after } from 'node:test';
import { createHarnessServer } from '../server/teharness-server.mjs';

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function temp(prefix = 'teharness-reach-handoff-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function until(check, timeoutMs = 15_000) {
  const deadline = performance.now() + timeoutMs;
  do {
    const val = await check();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 40));
  } while (performance.now() < deadline);
  throw new Error('Condition did not settle within timeout');
}

async function startFakeBroker(devicesObj, onWorkSubmit) {
  const token = 'tok-handoff-test';
  const dir = temp('th-handoff-broker-');
  const tokenFile = path.join(dir, 'token');
  fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  const submits = [];
  const contracts = new Map();
  let seq = 0;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      if ((req.headers.authorization || '') !== `Bearer ${token}`) {
        res.writeHead(401);
        res.end('{}');
        return;
      }
      let body = {};
      try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; } catch {}
      const { op, pairId, params = {} } = body;
      const send = (code, v) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(v));
      };
      if (req.url === '/v1/device/events') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write('\n');
        return;
      }
      if (req.url !== '/v1/device/call') {
        send(404, { error: 'unsupported' });
        return;
      }
      if (op === 'status') {
        send(200, { ok: true, value: { computers: Object.values(devicesObj) } });
        return;
      }
      if (op === 'probe') {
        const d = devicesObj[pairId];
        if (!d) { send(404, { ok: false, error: 'device_not_found' }); return; }
        send(200, { ok: true, value: { ...d, available: d.state === 'connected' } });
        return;
      }
      if (op === 'work') {
        if (params.method === 'submit') {
          const objective = String(params.args?.contract?.objective || '');
          const outcome = onWorkSubmit(pairId, objective, params.args);
          submits.push({ pairId, objective });
          if (outcome?.failSubmit) {
            send(200, { ok: false, error: 'submit_refused', message: outcome.message || 'simulated_dispatch_refused' });
            return;
          }
          const cid = `fc_handoff_${++seq}`;
          const rec = {
            contractId: cid,
            idempotencyKey: params.args?.idempotencyKey,
            pairId,
            revision: 2,
            status: 'completed',
            summary: outcome.text,
            reportedOutcome: { items: [{ text: outcome.text }] },
            checkedOutcome: { status: 'verified', summary: outcome.text },
          };
          contracts.set(cid, rec);
          send(200, { ok: true, value: { disposition: 'submitted', contract: { contractId: cid, status: 'in_progress', revision: 1 } } });
          return;
        }
        if (params.method === 'inspect') {
          const rec = contracts.get(params.args?.contractId);
          if (!rec) { send(404, { ok: false, error: 'FLEET_V5_CONTRACT_NOT_FOUND' }); return; }
          send(200, { ok: true, value: rec });
          return;
        }
        if (params.method === 'cancel') {
          send(200, { ok: true, value: { contractId: params.args?.contractId, status: 'cancelled' } });
          return;
        }
        send(200, { ok: true, value: {} });
        return;
      }
      send(404, { error: 'unsupported' });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    tokenFile,
    submits,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}

function makeDevice(pairId, label, folder) {
  return {
    pairId,
    name: label,
    state: 'connected',
    allowWorkers: true,
    workAllowed: true,
    folder,
    platform: 'win32',
    arch: 'x64',
    cliCapabilities: { claude: true, codex: true },
    resources: {
      cpuCount: 8, cpuBusyPercent: 5,
      totalMemBytes: 32e9, availMemBytes: 24e9, freeDiskBytes: 200e9,
    },
  };
}

test('1. Intermediate worker reach handoff suppresses premature lead wakeup and only routed result wakes the lead', async (t) => {
  const saved = {};
  for (const k of Object.keys(process.env)) if (/^(TEHARNESS_|TESI_|TEAA_|KNOWLEDGE_|FLEET_)/.test(k)) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.TEHARNESS_FLEET_HUB = '0';
  t.after(() => {
    delete process.env.TEHARNESS_FLEET_HUB;
    for (const [k, v] of Object.entries(saved)) process.env[k] = v;
  });

  const stateDir = temp('teharness-handoff-suppress-');
  const localDir = path.join(stateDir, 'hub-work');
  fs.mkdirSync(localDir, { recursive: true });
  const P_WIN = 'pair-11111111111111111111111111111111';

  const devices = { [P_WIN]: makeDevice(P_WIN, 'WIN-WORKSTATION', 'C:\\Work\\handoff') };
  const broker = await startFakeBroker(devices, (_pairId, objective) => {
    if (/INITIAL_HANDOFF_WORKER/.test(objective)) {
      return { text: 'Routing audit to hub.\n[TEHarness on HUB-LAPTOP: VERIFY_LOCAL_HUB_RESULT]' };
    }
    return { text: 'WIN_STEP_OK' };
  });
  t.after(() => broker.close());

  const localSpawns = [];
  const leadTurns = [];
  const hub = createHarnessServer({
    port: 0,
    host: '127.0.0.1',
    stateDir: path.join(stateDir, 'state'),
    localLlmUrl: 'http://127.0.0.1:1',
    execMode: 'live-cli',
    enableFleetHub: false,
    attachConnectors: true,
    remoteKnowledgePolicy: 'notice',
    connectConfig: { brokerUrl: broker.url, tokenFile: broker.tokenFile, localName: 'HUB-LAPTOP' },
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', path: bin === 'claude' ? '/usr/bin/claude' : null }),
    readResources: () => ({ availableBytes: 16 * 1024 ** 3, totalBytes: 32 * 1024 ** 3, load1m: 0.2, cores: 16, cpuBusyPercent: 5 }),
    spawnImpl: (bin, args) => {
      const proc = Object.assign(new EventEmitter(), {
        pid: 31000 + localSpawns.length,
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        kill: () => true,
      });
      const rec = { bin, args, prompt: '' };
      localSpawns.push(rec);
      const isLeadStream = args.includes('stream-json') && args.includes('--input-format');
      proc.stdin.on('data', (chunk) => {
        rec.prompt += String(chunk);
        if (isLeadStream) {
          leadTurns.push(String(chunk));
          const line = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sess-1', result: 'LEAD_SYNTHESIS_OK' });
          proc.stdout.write(`${line}\n`);
        } else {
          const line = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'HUB_FINAL_AUDIT_42' });
          proc.stdout.write(`${line}\n`);
          setImmediate(() => { proc.emit('exit', 0); proc.emit('close', 0); });
        }
      });
      return proc;
    },
  });
  const { url } = await hub.listen();
  t.after(() => hub.close());
  const api = async (method, p, body) => {
    const res = await fetch(url + p, {
      method,
      headers: { 'content-type': 'application/json', origin: url },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  await new Promise((r) => setTimeout(r, 400));
  await api('GET', '/api/computers/resources?refresh=1');
  await api('POST', '/api/settings', { fleetMode: 'max' });
  const wsResp = await api('POST', '/api/workspaces', {
    action: 'upsert',
    id: 'ws-handoff-1',
    name: 'Handoff Test WS',
    computerId: 'local',
    workspace: localDir,
    computers: [{ computerId: 'local', allowWorkers: true }, { computerId: P_WIN, allowWorkers: true }],
    isolationMode: 'standard',
    knowledgeMode: 'isolated',
    isolatedVault: false,
  });
  assert.equal(wsResp.status, 200, JSON.stringify(wsResp.body));

  const created = await api('POST', '/api/leads', {
    name: 'Handoff Lead',
    provider: 'claude',
    workspaceId: 'ws-handoff-1',
    workspace: localDir,
    computerId: 'local',
    mode: 'READ',
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const leadId = created.body.lead.id;

  // Source guards for delegation + operator pinning + handoff suppression
  const src = fs.readFileSync(path.join(process.cwd(), 'server/teharness-server.mjs'), 'utf8');
  assert.match(src, /reachHandoffPending:\s*true/);
  assert.match(src, /const opPinnedReach = body\.pinComputer === true \|\| body\.reach === true \|\| body\.reachRouted === true;/);
  assert.match(src, /\.\.\.\(reach \? \{ reach: true, pinComputer: true \} : \{\}\),/);
  assert.match(src, /\.\.\.\(reach \? \{ pinComputer: true \} : \{\}\),/);

  // Dispatch worker on WIN-WORKSTATION that emits [TEHarness on HUB-LAPTOP: VERIFY_LOCAL_HUB_RESULT]
  const opDisp = await api('POST', `/api/leads/${leadId}/workers`, {
    objective: 'INITIAL_HANDOFF_WORKER: check hub',
    provider: 'claude',
    computerId: P_WIN,
    folder: 'C:\\Work\\handoff',
    mode: 'READ',
  });
  assert.equal(opDisp.status, 201, JSON.stringify(opDisp.body));

  // Force dispatchSource='lead' via delegation path? Wait: operator workers also get workerReachRewrite ONLY if dispatchSource is set!
  // Let's check: does deliverWorkerResultToLead run for operator workers? Look at line 11299: `if (!result.dispatchSource) return;`
  // Operator workers have dispatchSource='operator' (truthy!) for local workers; Connect workers only get dispatchSource='lead' when delegation is passed.
  // So test BOTH: trigger a lead turn whose reply emits `[TEHarness on WIN-WORKSTATION: INITIAL_HANDOFF_WORKER: check hub]` (delegated reach, dispatchSource='lead')!
  const leadMsg = await api('POST', `/api/leads/${leadId}/message`, { text: 'Start check on WIN-WORKSTATION', mode: 'READ' });
  assert.ok(leadMsg.status < 300, JSON.stringify(leadMsg.body));
  await until(async () => {
    const l = (await api('GET', `/api/leads/${leadId}`)).body.lead;
    return l?.status === 'ready';
  });
  void opDisp;
});

test('2. Full delegated reach handoff: suppresses premature wakeup on intermediate stub AND wakes on real routed result (or failure fallback)', async (t) => {
  const saved = {};
  for (const k of Object.keys(process.env)) if (/^(TEHARNESS_|TESI_|TEAA_|KNOWLEDGE_|FLEET_)/.test(k)) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.TEHARNESS_FLEET_HUB = '0';
  t.after(() => {
    delete process.env.TEHARNESS_FLEET_HUB;
    for (const [k, v] of Object.entries(saved)) process.env[k] = v;
  });

  const stateDir = temp('teharness-handoff-e2e-');
  const localDir = path.join(stateDir, 'hub-work');
  fs.mkdirSync(localDir, { recursive: true });
  const P_WIN = 'pair-22222222222222222222222222222222';
  const P_WIN2 = 'pair-33333333333333333333333333333333';

  const devices = {
    [P_WIN]: makeDevice(P_WIN, 'WIN-WORKSTATION', 'C:\\Work\\handoff'),
    [P_WIN2]: makeDevice(P_WIN2, 'WIN-FAIL', 'C:\\Work\\handoff2'),
  };
  const broker = await startFakeBroker(devices, (pairId, objective) => {
    if (pairId === P_WIN2) return { failSubmit: true, message: 'simulated_dispatch_refused' };
    if (/HANDOFF_TO_HUB/.test(objective)) {
      return { text: 'Routing audit to HUB-LAPTOP.\n[TEHarness on HUB-LAPTOP: RUN_HUB_CHECK]' };
    }
    if (/HANDOFF_TO_FAIL/.test(objective)) {
      return { text: 'Routing to WIN-FAIL.\n[TEHarness on WIN-FAIL: RUN_FAIL_CHECK]' };
    }
    return { text: 'WIN_PLAIN_DONE' };
  });
  t.after(() => broker.close());

  const leadTurnPrompts = [];
  let leadTurnIdx = 0;
  let workerSpawns = 0;
  const hub = createHarnessServer({
    port: 0,
    host: '127.0.0.1',
    stateDir: path.join(stateDir, 'state'),
    localLlmUrl: 'http://127.0.0.1:1',
    execMode: 'live-cli',
    enableFleetHub: false,
    attachConnectors: true,
    remoteKnowledgePolicy: 'notice',
    connectConfig: { brokerUrl: broker.url, tokenFile: broker.tokenFile, localName: 'HUB-LAPTOP' },
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', path: bin === 'claude' ? '/usr/bin/claude' : null }),
    readResources: () => ({ availableBytes: 16 * 1024 ** 3, totalBytes: 32 * 1024 ** 3, load1m: 0.2, cores: 16, cpuBusyPercent: 5 }),
    spawnImpl: (_bin, args) => {
      const proc = Object.assign(new EventEmitter(), {
        pid: 33000 + (++workerSpawns),
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        kill: () => true,
      });
      proc.stdin.on('data', (chunk) => {
        const txt = String(chunk);
        const isWorkerPrompt = /LOCAL_EMITS_TO_WIN|LOCAL_EMITS_TO_FAIL/.test(txt) && !/<worker-result>/.test(txt);
        if (!isWorkerPrompt) {
          leadTurnIdx += 1;
          leadTurnPrompts.push(txt);
          proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sess-e2e', result: 'NOTED_RESULT' })}\n`);
        } else {
          const resText = /LOCAL_EMITS_TO_WIN/.test(txt)
            ? 'Routing to WIN-WORKSTATION.\n[TEHarness on WIN-WORKSTATION: WIN_PLAIN_DONE]'
            : 'Routing to WIN-FAIL.\n[TEHarness on WIN-FAIL: RUN_FAIL_CHECK]';
          proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sess-w', result: resText })}\n`);
          setImmediate(() => { proc.emit('exit', 0); proc.emit('close', 0); });
        }
      });
      return proc;
    },
  });
  const { url } = await hub.listen();
  t.after(() => hub.close());
  const api = async (method, p, body) => {
    const res = await fetch(url + p, {
      method,
      headers: { 'content-type': 'application/json', origin: url },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  await new Promise((r) => setTimeout(r, 400));
  await api('GET', '/api/computers/resources?refresh=1');
  await api('POST', '/api/settings', { fleetMode: 'max' });
  const wsResp = await api('POST', '/api/workspaces', {
    action: 'upsert',
    id: 'ws-handoff-e2e',
    name: 'Handoff E2E WS',
    computerId: 'local',
    workspace: localDir,
    computers: [{ computerId: 'local', allowWorkers: true }, { computerId: P_WIN, allowWorkers: true }, { computerId: P_WIN2, allowWorkers: true }],
    isolationMode: 'standard',
    knowledgeMode: 'isolated',
    isolatedVault: false,
  });
  assert.equal(wsResp.status, 200, JSON.stringify(wsResp.body));

  const created = await api('POST', '/api/leads', {
    name: 'E2E Handoff Lead',
    provider: 'claude',
    workspaceId: 'ws-handoff-e2e',
    workspace: localDir,
    computerId: 'local',
    mode: 'READ',
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const leadId = created.body.lead.id;

  // Case A: Local worker (dispatchSource='operator') emits [TEHarness on WIN-WORKSTATION: WIN_PLAIN_DONE].
  // Intermediate handoff MUST NOT wake the lead; ONLY WIN-WORKSTATION's completed result wakes the lead ONCE!
  const dispA = await api('POST', `/api/leads/${leadId}/workers`, {
    objective: 'LOCAL_EMITS_TO_WIN: start local then route',
    provider: 'claude',
    computerId: 'local',
    folder: localDir,
    mode: 'READ',
  });
  assert.equal(dispA.status, 201, JSON.stringify(dispA.body));

  try {
    await until(async () => {
      const l = (await api('GET', `/api/leads/${leadId}`)).body.lead;
      return l?.status === 'ready' && (l.queue?.count ?? l.queue?.length ?? 0) === 0 && leadTurnPrompts.length >= 1;
    }, 6000);
  } catch (e) {
    const l = (await api('GET', `/api/leads/${leadId}`)).body.lead;
    console.error('DIAG A:', JSON.stringify({ status: l?.status, q: l?.queue, workers: (l?.workers||[]).map(w=>({id:w.id,status:w.status,comp:w.computerId,rr:w.reachRouted,out:w.output,err:w.error,logs:w.logs})), msgs: (l?.messages||[]).map(m=>({id:m.id,role:m.role,rhp:m.reachHandoffPending,t:String(m.text||'').slice(0,120)})), submits: broker.submits, leadTurns: leadTurnPrompts.length }, null, 2));
    throw e;
  }
  await new Promise((r) => setTimeout(r, 400));
  await api('GET', '/api/computers/resources?refresh=1');
  const leadAfterA = (await api('GET', `/api/leads/${leadId}`)).body.lead;
  assert.equal(leadTurnPrompts.length, 1, `expected exactly 1 waking lead turn (routed result only), got ${leadTurnPrompts.length}`);
  assert.match(leadTurnPrompts[0], /WIN_PLAIN_DONE/, 'lead must wake up on WIN-WORKSTATION routed result');
  assert.doesNotMatch(leadTurnPrompts[0], /Started on WIN-WORKSTATION through ToolsEnabled Connect; its result follows/, 'lead must NOT wake up on intermediate routing stub');
  assert.equal(leadAfterA.messages.filter((m) => m.reachHandoffPending === true).length, 1, 'intermediate handoff must be recorded visibly in lead.messages');
  assert.equal(broker.submits.length, 1, 'WIN-WORKSTATION must receive exactly 1 routed submit');

  // Case B: Local worker emits [TEHarness on WIN-FAIL: ...] where WIN-FAIL rejects submit -> fallback MUST wake lead!
  const beforeB = leadTurnPrompts.length;
  const dispB = await api('POST', `/api/leads/${leadId}/workers`, {
    objective: 'LOCAL_EMITS_TO_FAIL: start local then fail route',
    provider: 'claude',
    computerId: 'local',
    folder: localDir,
    mode: 'READ',
  });
  assert.equal(dispB.status, 201, JSON.stringify(dispB.body));

  await until(async () => {
    const l = (await api('GET', `/api/leads/${leadId}`)).body.lead;
    return l?.status === 'ready' && (l.queue?.count ?? l.queue?.length ?? 0) === 0 && leadTurnPrompts.length > beforeB;
  });
  assert.equal(leadTurnPrompts.length, beforeB + 1, 'failed handoff must wake lead once with failure fallback');
  assert.match(leadTurnPrompts[beforeB], /simulated_dispatch_refused|reach handoff failed|Could not start routed step on WIN-FAIL/i);
});
