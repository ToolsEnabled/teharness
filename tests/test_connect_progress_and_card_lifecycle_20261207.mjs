import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { createHarnessServer } from '../server/teharness-server.mjs';

const healthyResources = () => ({
  cpuBusyPercent: 8,
  logicalProcessors: 8,
  physicalAvailableBytes: 24e9,
  physicalTotalBytes: 32e9,
  memoryUsedPercent: 25,
  load1m: 0.4,
});

test('Fix A: handleComputerCardTool tracks running -> done/error lifecycle, real durationMs, logs, and errors', async (t) => {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'th-cc-lifecycle-'));
  let hub = null;
  const prevEnv = {
    TEHARNESS_STRICT_RUNTIME_DIR: process.env.TEHARNESS_STRICT_RUNTIME_DIR,
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
    TEHARNESS_TEVAULT_BIN: process.env.TEHARNESS_TEVAULT_BIN,
    PATH: process.env.PATH,
  };
  t.after(async () => {
    if (hub) { try { await hub.close(); } catch {} }
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(rootTmp, { recursive: true, force: true });
  });

  const stateDir = path.join(rootTmp, 'state');
  const workDir = path.join(rootTmp, 'work');
  const binDir = path.join(rootTmp, 'bin');
  const runtimeDir = path.join(rootTmp, 'run');
  for (const d of [stateDir, workDir, binDir, runtimeDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });

  // Fake TEVault that sleeps 320ms on discover so we can observe computer_sign_in in 'running' state mid-flight.
  const fakeVault = path.join(binDir, 'tevault-fake');
  fs.writeFileSync(fakeVault, `#!/usr/bin/env node
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {} } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, site: 'portal.example.test', accounts: [{ label: 'acct_a', hasLogin: true }, { label: 'acct_b', hasLogin: true }] }) }] } }) + '\\n');
    }, 320);
  }
});
`, { mode: 0o755 });

  // Fake Claude CLI that invokes computer_sign_in while polling hub state mid-flight, then invokes an invalid URL (400 error).
  const fakeClaude = path.join(binDir, 'claude');
  fs.writeFileSync(fakeClaude, `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const mcpIdx = process.argv.indexOf('--mcp-config');
const cfgPath = (mcpIdx >= 0 ? process.argv[mcpIdx + 1] : null) || process.env.TEHARNESS_MCP_CONFIG;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  try {
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const compEnv = cfg.mcpServers.computer.env;
    const base = compEnv.TEHARNESS_HUB_URL;
    const leadId = compEnv.TEHARNESS_LEAD_ID;
    const toolUrl = base + '/api/leads/' + leadId + '/computer-card';
    const hdrs = { 'content-type': 'application/json', 'x-teharness-run-token': compEnv.TEHARNESS_RUN_TOKEN };

    // 1. Start slow sign_in call and inspect lead state while it is in flight.
    const slowPromise = fetch(toolUrl, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ action: 'sign_in', site_or_url: 'https://portal.example.test/login' }),
    }).then(async (r) => ({ status: r.status, body: await r.json() }));

    await new Promise((r) => setTimeout(r, 120));
    const midLead = (await (await fetch(base + '/api/leads/' + leadId)).json()).lead;
    const midAsst = midLead.messages.findLast((m) => m.role === 'assistant');
    const midEv = (midAsst?.toolEvents || []).find((e) => e.name === 'computer_sign_in');
    const midStatusLine = midAsst?.statusLine || '';
    const midLogs = midLead.workers?.[midLead.workers.length - 1]?.logs || [];

    const okRes = await slowPromise;
    const afterOkLead = (await (await fetch(base + '/api/leads/' + leadId)).json()).lead;
    const afterOkEv = (afterOkLead.messages.findLast((m) => m.role === 'assistant')?.toolEvents || []).find((e) => e.id === midEv?.id);

    // 2. Trigger an invalid URL error (HTTP 400) and verify status='error' + failure log.
    const errRes = await fetch(toolUrl, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ action: 'sign_in', site_or_url: 'ftp://not-https' }),
    }).then(async (r) => ({ status: r.status, body: await r.json() }));

    const afterErrLead = (await (await fetch(base + '/api/leads/' + leadId)).json()).lead;
    const afterErrEvents = afterErrLead.messages.findLast((m) => m.role === 'assistant')?.toolEvents || [];
    const errEv = afterErrEvents.find((e) => e.name === 'computer_sign_in' && e.id !== midEv?.id);
    const errLogs = afterErrLead.workers?.[afterErrLead.workers.length - 1]?.logs || [];

    process.stdout.write(JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: 'cc-life-1',
      result: 'CC_JSON:' + JSON.stringify({
        midEv,
        midStatusLine,
        midLogs,
        okStatus: okRes.status,
        afterOkEv,
        errStatus: errRes.status,
        errEv,
        errLogs,
      }),
    }) + '\\n');
  } catch (err) {
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'error', is_error: true, session_id: 'cc-life-1', result: String(err?.stack || err) }) + '\\n');
  } finally {
    process.exit(0);
  }
});
`, { mode: 0o755 });

  process.env.TEHARNESS_STRICT_RUNTIME_DIR = '1';
  process.env.XDG_RUNTIME_DIR = runtimeDir;
  process.env.TEHARNESS_TEVAULT_BIN = fakeVault;
  process.env.PATH = `${binDir}:${prevEnv.PATH || ''}`;

  hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    tesiProfile: null,
    execMode: 'live-cli',
    enableFleetHub: false,
    attachConnectors: true,
    disableExternalPasskeyRelay: true,
    operatorAuth: 'transition',
    probeVersionsOnStart: false,
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', healthy: true }),
    readResources: healthyResources,
    sampleResources: () => ({ availableBytes: 24e9, totalBytes: 32e9, load1m: 0.4, cores: 8, cpuBusyPercent: 8 }),
  });
  const { url } = await hub.listen();
  const req = async (p, method = 'GET', body = null) => {
    const r = await fetch(`${url}${p}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, data: await r.json() };
  };

  const spawned = await req('/api/leads', 'POST', { name: 'Card Lifecycle Lead', provider: 'claude', workspace: workDir });
  assert.equal(spawned.status, 201);
  const leadId = spawned.data.lead.id;

  const sent = await req(`/api/leads/${leadId}/message`, 'POST', { text: 'Exercise computer card lifecycle' });
  assert.equal(sent.status, 200);

  let finalLead = null;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    finalLead = (await req(`/api/leads/${leadId}`)).data.lead;
    if (finalLead?.status === 'ready' && finalLead.messages?.some((m) => m.role === 'assistant' && !m.streaming)) break;
    await new Promise((r) => setTimeout(r, 40));
  }
  const asst = finalLead.messages.findLast((m) => m.role === 'assistant');
  const idx = String(asst?.text || '').indexOf('CC_JSON:');
  assert.ok(idx >= 0, `expected CC_JSON payload in reply, got: ${asst?.text}`);
  const obs = JSON.parse(asst.text.slice(idx + 'CC_JSON:'.length).split('\n')[0]);

  // Mid-flight assertions: must be 'running' with null durationMs and logged in workerObj.logs.
  assert.equal(obs.midEv?.status, 'running', `expected running mid-flight, got ${JSON.stringify(obs.midEv)}`);
  assert.equal(obs.midEv?.durationMs, null, 'durationMs must remain null while running');
  assert.match(obs.midStatusLine, /Running computer_sign_in/);
  assert.ok(obs.midLogs.some((l) => l.includes('[tool] computer_sign_in')), `missing mid-flight log: ${JSON.stringify(obs.midLogs)}`);

  // Completion assertions: status transitions to 'done' with real durationMs >= 150 and scrubbed output.
  assert.equal(obs.okStatus, 200);
  assert.equal(obs.afterOkEv?.status, 'done');
  assert.ok(typeof obs.afterOkEv?.durationMs === 'number' && obs.afterOkEv.durationMs >= 150, `expected real durationMs >= 150, got ${obs.afterOkEv?.durationMs}`);
  assert.ok(obs.afterOkEv?.output?.length > 0, 'completed computer_sign_in must populate output summary');

  // Error assertions: HTTP 400 transitions to 'error' with durationMs >= 0 and failure log.
  assert.equal(obs.errStatus, 400);
  assert.equal(obs.errEv?.status, 'error');
  assert.ok(typeof obs.errEv?.durationMs === 'number' && obs.errEv.durationMs >= 0);
  assert.match(String(obs.errEv?.output || ''), /HTTPS/i);
  assert.ok(obs.errLogs.some((l) => l.includes('[tool] computer_sign_in failed')), `missing failure log: ${JSON.stringify(obs.errLogs)}`);
});

test('Fix B: Connect prog.thinkingTail sets thinkingStartedAt, ticks thinkingSec, and shows thinking statusLine', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-connect-think-'));
  const peerPair = 'pair-' + 'c'.repeat(32);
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
                pairId: peerPair,
                name: 'Workstation-Peer',
                platform: 'linux',
                arch: 'x64',
                state: 'connected',
                workAllowed: true,
                allowWorkers: true,
                folder: '/srv/work',
                clis: ['agy', 'claude', 'codex', 'grok'],
              }],
            },
          }));
          return;
        }
        if (body.op === 'probe') {
          res.end(JSON.stringify({
            ok: true,
            value: {
              platform: 'linux',
              arch: 'x64',
              available: true,
              cliCapabilities: { agy: true, gemini: true, claude: true, codex: true, grok: true },
              reverseMcpCapabilities: { gemini: true },
              resources: { cpuBusyPercent: 5, cpuCount: 8, totalMemBytes: 32e9, availMemBytes: 24e9, freeDiskBytes: 200e9 },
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
  fs.writeFileSync(tokenFile, 'tok-think-test', { mode: 0o600 });

  let midSnapshot = null;
  let srvUrl = '';
  let leadId = '';

  const directTransport = {
    async call(_pairId, action) {
      if (action === 'submit') {
        return { contract: { contractId: 'ct-think-1', status: 'in_progress', revision: 1 } };
      }
      if (action === 'inspect') {
        inspectCount += 1;
        if (inspectCount === 1) {
          return {
            contract: {
              contractId: 'ct-think-1',
              status: 'in_progress',
              revision: 1,
              execution: {
                sessionId: 'conv-think-1',
                progress: { sessionId: 'conv-think-1', thinkingTail: 'Inspecting project topology...' },
              },
            },
          };
        }
        if (inspectCount === 2) {
          await new Promise((r) => setTimeout(r, 1100));
          return {
            contract: {
              contractId: 'ct-think-1',
              status: 'in_progress',
              revision: 1,
              execution: {
                sessionId: 'conv-think-1',
                progress: { sessionId: 'conv-think-1', thinkingTail: 'Inspecting project topology and comparing diffs...' },
              },
            },
          };
        }
        if (inspectCount === 3 && srvUrl && leadId) {
          const r = await fetch(`${srvUrl}/api/leads/${leadId}`);
          const d = await r.json();
          midSnapshot = d.lead?.messages?.findLast((m) => m.role === 'assistant') || null;
        }
        return {
          contract: {
            contractId: 'ct-think-1',
            status: 'completed',
            revision: 2,
            execution: { sessionId: 'conv-think-1' },
            reportedOutcome: { items: [{ text: 'Thinking telemetry complete.' }] },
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
    attachConnectors: true,
    disableExternalPasskeyRelay: true,
    remoteKnowledgePolicy: 'notice',
    operatorAuth: 'transition',
    probeVersionsOnStart: false,
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'agy', healthy: true }),
    readResources: healthyResources,
    sampleResources: () => ({ availableBytes: 24e9, totalBytes: 32e9, load1m: 0.4, cores: 8, cpuBusyPercent: 5 }),
    directConnectWorkTransport: directTransport,
    connectConfig: {
      workspaceId: 'ws-think',
      workspaceIds: ['ws-think'],
      brokerUrl: `http://127.0.0.1:${broker.address().port}`,
      tokenFile,
    },
  });
  t.after(async () => {
    await srv.close();
    broker.closeAllConnections?.();
    await new Promise((r) => broker.close(r));
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const { url } = await srv.listen();
  srvUrl = url;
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
    action: 'upsert',
    id: 'ws-think',
    name: 'Think Test',
    path: stateDir,
    computerId: 'local',
    computers: [{ computerId: 'local', allowWorkers: true }, { computerId: peerPair, allowWorkers: true }],
    folders: [{ computerId: 'local', path: stateDir }, { computerId: peerPair, path: '/srv/work' }],
    knowledgeMode: 'isolated',
  });

  const spawned = await req('/api/leads', 'POST', {
    name: 'Connect Think Lead',
    provider: 'antigravity',
    workspaceId: 'ws-think',
    computerId: peerPair,
    workspace: '/srv/work',
  });
  assert.equal(spawned.status, 201);
  leadId = spawned.data.lead.id;

  const sent = await req(`/api/leads/${leadId}/message`, 'POST', { text: 'Think through remote build' });
  assert.equal(sent.status, 200);

  let lead = null;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    lead = (await req(`/api/leads/${leadId}`)).data.lead;
    if (lead?.status === 'ready' && lead.messages?.some((m) => m.role === 'assistant' && !m.streaming)) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(midSnapshot, 'expected mid-flight snapshot while thinking');
  assert.ok(Number(midSnapshot.thinkingStartedAt) > 0, `thinkingStartedAt not set: ${JSON.stringify(midSnapshot)}`);
  assert.ok(Number(midSnapshot.thinkingSec) >= 1, `thinkingSec did not advance: ${midSnapshot.thinkingSec}`);
  assert.match(String(midSnapshot.statusLine || ''), /is thinking on Workstation-Peer/);

  const finalAsst = lead.messages.findLast((m) => m.role === 'assistant');
  assert.ok(Number(finalAsst?.thinkingSec) >= 1, `final thinkingSec lost: ${finalAsst?.thinkingSec}`);
  assert.match(String(finalAsst?.thinking || ''), /comparing diffs/);
});

test('Fix C: Connect delegated worker (workstation_run) mirrors wk_<id> running -> done onto parent Connect lead toolEvents and logs', async (t) => {
  const savedEnv = {};
  for (const k of Object.keys(process.env)) {
    if (/^(TEHARNESS_|TESI_|TEAA_|KNOWLEDGE_|FLEET_)/.test(k)) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  }
  process.env.TEHARNESS_FLEET_HUB = '0';
  const prevPath = process.env.PATH;
  t.after(() => {
    process.env.PATH = prevPath;
    for (const k of Object.keys(savedEnv)) process.env[k] = savedEnv[k];
    if (!Object.hasOwn(savedEnv, 'TEHARNESS_FLEET_HUB')) delete process.env.TEHARNESS_FLEET_HUB;
  });

  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'th-connect-wk-mirror-'));
  const stateDir = path.join(rootTmp, 'state');
  const workDir = path.join(rootTmp, 'work');
  const binDir = path.join(rootTmp, 'bin');
  for (const d of [stateDir, workDir, binDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });

  // Mock local claude CLI that sleeps 700ms so parent Connect lead observes wk_<id> running across poll ticks before done.
  const mockClaude = path.join(binDir, 'claude');
  fs.writeFileSync(mockClaude, `#!/usr/bin/env node
let responded = false;
const finish = () => {
  if (responded) return;
  responded = true;
  setTimeout(() => {
    process.stdout.write(JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: 'wk-local-1',
      result: 'LOCAL_WORKER_VERIFIED_OK',
    }) + '\\n', () => process.exit(0));
  }, 700);
};
process.stdin.resume();
process.stdin.on('data', () => finish());
process.stdin.on('end', () => finish());
setTimeout(() => finish(), 150);
`, { mode: 0o755 });
  process.env.PATH = `${binDir}:${prevPath || ''}`;

  const peerPair = 'pair-' + 'd'.repeat(32);
  const tokenFile = path.join(rootTmp, 'broker.token');
  const token = 'wk-mirror-tok-' + Math.random().toString(16).slice(2);
  fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });

  const runs = new Map();
  const streams = new Set();
  const runEntry = (id) => {
    if (!runs.has(id)) runs.set(id, { stream: null, waiters: [], channels: new Map() });
    return runs.get(id);
  };
  const waitStream = (id, ms) => {
    const r = runEntry(id);
    if (r.stream) return Promise.resolve(true);
    return new Promise((resolve) => {
      const tm = setTimeout(() => resolve(false), ms);
      r.waiters.push(() => { clearTimeout(tm); resolve(true); });
    });
  };
  const push = (id, frame) => runEntry(id).stream?.write(`${JSON.stringify(frame)}\n`);
  let chanSeq = 0;
  async function callMcp(runId, serverName, toolName, toolArgs) {
    const r = runEntry(runId);
    const channelId = `ch-${++chanSeq}`;
    const ch = { buf: '', pending: new Map(), closed: null };
    r.channels.set(channelId, ch);
    const rpc = (id, method, params, ms = 25_000) => new Promise((resolve) => {
      const tm = setTimeout(() => { ch.pending.delete(id); resolve({ timeout: true }); }, ms);
      ch.pending.set(id, (msg) => { clearTimeout(tm); resolve(msg); });
      push(runId, { t: 'mcp.frame', runId, channelId, data: `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n` });
    });
    push(runId, { t: 'mcp.open', runId, channelId, serverName });
    const init = await rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fake-remote', version: '0' } });
    if (!init?.result) return { ok: false, init };
    push(runId, { t: 'mcp.frame', runId, channelId, data: `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n` });
    const res = await rpc(2, 'tools/call', { name: toolName, arguments: toolArgs });
    push(runId, { t: 'mcp.close', runId, channelId, reason: 'done' });
    return { ok: true, res };
  }

  let srvUrl = '';
  let leadId = '';
  let midRunSnap = null;
  let afterWorkerSnap = null;
  const contracts = new Map();

  const broker = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      let body = {};
      try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; } catch {}
      if (req.url === '/v1/device/events') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-cache' });
        res.write('\n');
        const r = runEntry(body.runId);
        r.stream = res;
        streams.add(res);
        for (const fn of r.waiters.splice(0)) fn();
        res.on('close', () => { streams.delete(res); if (r.stream === res) r.stream = null; });
        return;
      }
      if (req.url !== '/v1/device/call') return send(404, { error: 'unsupported' });
      const { op, params = {} } = body;
      const peerDev = {
        pairId: peerPair,
        name: 'Remote-Win-Box',
        platform: 'win32',
        arch: 'x64',
        state: 'connected',
        workAllowed: true,
        allowWorkers: true,
        folder: 'C:\\Work',
        cliCapabilities: { claude: true, codex: true, grok: true, gemini: true },
        reverseMcpCapabilities: { gemini: true },
        resources: { cpuBusyPercent: 5, cpuCount: 8, totalMemBytes: 32e9, availMemBytes: 24e9, freeDiskBytes: 200e9 },
      };
      if (op === 'status') return send(200, { ok: true, value: { computers: [peerDev] } });
      if (op === 'probe') return send(200, { ok: true, value: { ...peerDev, available: true } });
      if (op === 'mcp.frame' || op === 'mcp.close') {
        const ch = runs.get(params.runId)?.channels.get(params.channelId || params.connId);
        if (ch && op === 'mcp.frame') {
          ch.buf += typeof params.data === 'string' ? params.data : (typeof params.line === 'string' ? `${params.line}\n` : '');
          const parts = ch.buf.split('\n');
          ch.buf = parts.pop();
          for (const line of parts) {
            let msg; try { msg = JSON.parse(line); } catch { continue; }
            const fn = msg?.id !== undefined ? ch.pending.get(msg.id) : null;
            if (fn) { ch.pending.delete(msg.id); fn(msg); }
          }
        }
        if (ch && op === 'mcp.close') { ch.closed = params.reason || 'closed'; for (const [, fn] of ch.pending) fn({ closed: ch.closed }); }
        return send(200, { ok: true, value: {} });
      }
      if (op === 'work') {
        if (params.method === 'submit') {
          const cid = 'fc_wk_mirror_1';
          const rec = {
            contractId: cid,
            status: 'in_progress',
            revision: 1,
            execution: {
              sessionId: 'remote-sess-wk',
              progress: {
                sessionId: 'remote-sess-wk',
                toolEvents: [{ id: 'rem-t1', name: 'read_file', input: 'a.txt', status: 'done', startedAt: Date.now() }],
              },
            },
            reportedOutcome: { items: [] },
          };
          contracts.set(cid, rec);
          // Drive reverse-MCP workstations -> workstation_run on local hub while Connect lead stays in_progress.
          (async () => {
            const ready = await waitStream(params.mcpRunId, 15_000);
            if (ready) {
              const mcpPromise = callMcp(params.mcpRunId, 'workstations', 'workstation_run', {
                computer: 'HUB-LAPTOP',
                command: 'echo hello',
              });
              // Observe wk_* in 'running' state while workstation_run is in flight (and across a Connect revision tick).
              const midDeadline = Date.now() + 5000;
              while (Date.now() < midDeadline && srvUrl && leadId) {
                const cur = (await (await fetch(`${srvUrl}/api/leads/${leadId}`)).json()).lead;
                const asst = cur?.messages?.findLast((m) => m.role === 'assistant');
                const wkEv = (asst?.toolEvents || []).find((e) => String(e?.id || '').startsWith('wk_'));
                if (wkEv) {
                  rec.revision += 1;
                  midRunSnap = cur;
                  break;
                }
                await new Promise((r) => setTimeout(r, 40));
              }
              await mcpPromise;
              // Wait for delegated local worker completion to settle wk_* -> done before finishing Connect lead.
              const wDeadline = Date.now() + 8000;
              while (Date.now() < wDeadline && srvUrl && leadId) {
                const cur = (await (await fetch(`${srvUrl}/api/leads/${leadId}`)).json()).lead;
                const asst = cur?.messages?.findLast((m) => m.role === 'assistant');
                const wkEv = (asst?.toolEvents || []).find((e) => String(e?.id || '').startsWith('wk_'));
                if (wkEv && wkEv.status !== 'running') {
                  afterWorkerSnap = cur;
                  break;
                }
                await new Promise((r) => setTimeout(r, 60));
              }
            }
            rec.status = 'completed';
            rec.revision += 1;
            rec.reportedOutcome = { items: [{ text: 'Delegated workstation step complete.' }] };
          })().catch(() => { rec.status = 'failed'; });
          return send(200, { ok: true, value: { contract: rec } });
        }
        if (params.method === 'inspect') {
          const rec = contracts.get(params.args?.contractId);
          setTimeout(() => send(200, { ok: true, value: { contract: rec } }), rec?.status === 'in_progress' ? 120 : 0);
          return;
        }
      }
      return send(200, { ok: true, value: { ok: true } });
    });
  });
  await new Promise((r) => broker.listen(0, '127.0.0.1', r));

  const hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    tesiProfile: null,
    execMode: 'live-cli',
    enableFleetHub: false,
    attachConnectors: true,
    disableExternalPasskeyRelay: true,
    remoteKnowledgePolicy: 'notice',
    operatorAuth: 'transition',
    probeVersionsOnStart: false,
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', path: bin === 'claude' ? mockClaude : null, healthy: true }),
    readResources: healthyResources,
    sampleResources: () => ({ availableBytes: 24e9, totalBytes: 32e9, load1m: 0.4, cores: 8, cpuBusyPercent: 5 }),
    connectConfig: {
      workspaceId: 'ws-wk',
      workspaceIds: ['ws-wk'],
      brokerUrl: `http://127.0.0.1:${broker.address().port}`,
      tokenFile,
      localName: 'HUB-LAPTOP',
    },
  });
  t.after(async () => {
    for (const s of streams) { try { s.end(); } catch {} }
    await hub.close();
    broker.closeAllConnections?.();
    await new Promise((r) => broker.close(r));
    fs.rmSync(rootTmp, { recursive: true, force: true });
  });
  const { url } = await hub.listen();
  srvUrl = url;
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
    action: 'upsert',
    id: 'ws-wk',
    name: 'WK Mirror WS',
    path: workDir,
    computerId: 'local',
    computers: [{ computerId: 'local', allowWorkers: true }, { computerId: peerPair, allowWorkers: true }],
    folders: [{ computerId: 'local', path: workDir }, { computerId: peerPair, path: 'C:\\Work' }],
    knowledgeMode: 'isolated',
  });

  const spawned = await req('/api/leads', 'POST', {
    name: 'Remote Connect Lead',
    provider: 'claude',
    workspaceId: 'ws-wk',
    computerId: peerPair,
    workspace: 'C:\\Work',
  });
  assert.equal(spawned.status, 201);
  leadId = spawned.data.lead.id;

  const sent = await req(`/api/leads/${leadId}/message`, 'POST', { text: 'Run a step on This computer' });
  assert.equal(sent.status, 200);

  let finalLead = null;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    finalLead = (await req(`/api/leads/${leadId}`)).data.lead;
    if (finalLead?.status === 'ready' && finalLead.messages?.some((m) => m.role === 'assistant' && !m.streaming)) break;
    await new Promise((r) => setTimeout(r, 80));
  }

  assert.ok(midRunSnap, 'expected mid-flight snapshot while delegated local worker was running');
  const midAsst = midRunSnap.messages.findLast((m) => m.role === 'assistant');
  const midWkEv = (midAsst?.toolEvents || []).find((e) => String(e?.id || '').startsWith('wk_'));
  assert.ok(midWkEv, `expected mirrored wk_* toolEvent mid-flight, got: ${JSON.stringify(midAsst?.toolEvents)}`);
  assert.equal(midWkEv.name, 'workstation_step');
  assert.equal(midWkEv.status, 'running');
  assert.equal(midWkEv.durationMs, null);
  const midConnectWorker = (midRunSnap.workers || []).find((w) => w.placement === 'connect');
  assert.ok((midConnectWorker?.logs || []).some((l) => l.includes('[worker] Started')), `missing [worker] Started log: ${JSON.stringify(midConnectWorker?.logs)}`);

  assert.ok(afterWorkerSnap, 'expected mirrored wk_* toolEvent to transition out of running once delegated worker finished');
  const doneAsst = afterWorkerSnap.messages.findLast((m) => m.role === 'assistant');
  const doneWkEv = (doneAsst?.toolEvents || []).find((e) => e.id === midWkEv.id);
  assert.equal(doneWkEv?.status, 'done');
  assert.ok(typeof doneWkEv?.durationMs === 'number' && doneWkEv.durationMs >= 100, `expected real worker durationMs >= 100, got ${doneWkEv?.durationMs}`);
  assert.match(String(doneWkEv?.output || ''), /LOCAL_WORKER_VERIFIED_OK/);
  const doneConnectWorker = (afterWorkerSnap.workers || []).find((w) => w.placement === 'connect');
  assert.ok((doneConnectWorker?.logs || []).some((l) => l.includes(' done')), `missing worker completion log: ${JSON.stringify(doneConnectWorker?.logs)}`);
});
