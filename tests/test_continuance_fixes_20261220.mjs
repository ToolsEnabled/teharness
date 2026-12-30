import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { localFetch } from './fixture-http.mjs';
import { healthyResources } from './fixture-resources.mjs';
import { createFixtureChild } from './fixture-cli-child.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { fileURLToPath } from 'node:url';
import { runTesoloApiTurn } from '../server/lib/tesolo-api-turn.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const temporaryDirs = [];
after(async () => {
  for (const dir of temporaryDirs) {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryDirs.push(dir);
  return dir;
}

async function waitFor(read, ready, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await read();
    if (ready(last)) return last;
    await delay(40);
  }
  throw new Error(`Timed out waiting for ${label}; last=${JSON.stringify(last)?.slice(0, 400)}`);
}

function createScriptedSpawner(handler) {
  const launches = [];
  const spawnImpl = (cmd, args, options) => {
    const proc = createFixtureChild();
    const record = { cmd, args: [...args], env: options?.env || {}, inputs: [] };
    launches.push(record);
    let buf = '';
    proc.stdin.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const raw = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!raw) continue;
        let msg;
        try { msg = JSON.parse(raw); } catch { msg = raw; }
        record.inputs.push(msg);
        handler({ cmd, args: record.args, proc, msg, record, launches });
      }
    });
    return proc;
  };
  return { spawnImpl, launches };
}

function replyClaude(proc, text, sessionId = 'claude-s1') {
  proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId })}\n`);
  proc.stdout.write(`${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } })}\n`);
  proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', result: text, session_id: sessionId })}\n`);
  setImmediate(() => proc.emit('close', 0, null));
}

function failClaude(proc, errText = 'transient failure') {
  proc.stderr.write(`${errText}\n`);
  setImmediate(() => proc.emit('close', 1, null));
}

async function openHub(t, extra = {}) {
  const stateDir = tempDir('th-cont-state-');
  const srv = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    execMode: 'live-cli',
    readResources: healthyResources,
    probeVersionsOnStart: false,
    detectCliOnPath: (bin) => ({ bin, installed: true, location: `/fixture/${bin}` }),
    ...extra,
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await srv.close();
  };
  t.after(close);
  const { url: base } = await srv.listen();
  const req = async (p, method = 'GET', body = null) => {
    const r = await localFetch(`${base}${p}`, {
      method,
      headers: body ? { 'content-type': 'application/json', origin: base } : { origin: base },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await r.json().catch(() => ({}));
    return { status: r.status, data };
  };
  return { srv, base, stateDir, req, close };
}

test('1. Active /goal continues automatically after a plain user follow-up / steer message', async (t) => {
  let turnCount = 0;
  let releaseTurn1 = null;
  const turn1Seen = new Promise((res) => { releaseTurn1 = res; });
  let turn1Proc = null;

  const { spawnImpl } = createScriptedSpawner(({ cmd, proc, msg }) => {
    if (cmd === 'claude' && msg?.type === 'user') {
      turnCount += 1;
      if (turnCount === 1) {
        turn1Proc = proc;
        releaseTurn1();
        return;
      }
      if (turnCount === 2) {
        replyClaude(proc, 'Acknowledged steer message, pushing harder.');
        return;
      }
      replyClaude(proc, 'Finished the proof.\n\n<!-- GOAL_ACHIEVED -->');
    }
  });

  const { req } = await openHub(t, { spawnImpl });
  const ws = tempDir('th-cont-ws1-');
  const { data: created } = await req('/api/leads', 'POST', { name: 'GoalSteer', provider: 'claude', workspace: ws });
  const leadId = created.lead.id;

  await req(`/api/leads/${leadId}/message`, 'POST', { text: '/goal --harness finish the math proof' });
  await turn1Seen;

  // Send a plain user follow-up message (no /goal prefix -> no opts.goalTurn!)
  await req(`/api/leads/${leadId}/message`, 'POST', { text: 'KEEP GOING YOU GOT THIS', busyAction: 'queue' });
  replyClaude(turn1Proc, 'Turn 1 initial progress.');

  const finalState = await waitFor(
    async () => (await req('/api/state')).data,
    (st) => {
      const l = st.leads.find((x) => x.id === leadId);
      return l && l.goal && l.goal.status === 'achieved';
    },
    'active /goal continuing after plain user follow-up',
    8000,
  );
  const lead = finalState.leads.find((x) => x.id === leadId);
  assert.equal(lead.goal.status, 'achieved');
  assert.ok(turnCount >= 3, `expected >= 3 turns (goal1 + user follow-up + goal continuation), got ${turnCount}`);
});

test('2. Active /goal retries automatically when a plain user follow-up turn fails transiently', async (t) => {
  let turnCount = 0;
  let releaseTurn1 = null;
  const turn1Seen = new Promise((res) => { releaseTurn1 = res; });
  let turn1Proc = null;

  const { spawnImpl } = createScriptedSpawner(({ cmd, proc, msg }) => {
    if (cmd === 'claude' && msg?.type === 'user') {
      turnCount += 1;
      if (turnCount === 1) {
        turn1Proc = proc;
        releaseTurn1();
        return;
      }
      if (turnCount === 2) {
        // Plain user follow-up turn fails once!
        failClaude(proc, 'temporary worker error on follow-up');
        return;
      }
      replyClaude(proc, 'Recovered on automatic retry.\n\n<!-- GOAL_ACHIEVED -->');
    }
  });

  const { req } = await openHub(t, { spawnImpl });
  const ws = tempDir('th-cont-ws2-');
  const { data: created } = await req('/api/leads', 'POST', { name: 'GoalRetry', provider: 'claude', workspace: ws });
  const leadId = created.lead.id;

  await req(`/api/leads/${leadId}/message`, 'POST', { text: '/goal --harness recover cleanly' });
  await turn1Seen;

  await req(`/api/leads/${leadId}/message`, 'POST', { text: 'Continue from last step', busyAction: 'queue' });
  replyClaude(turn1Proc, 'Turn 1 done.');

  const finalState = await waitFor(
    async () => (await req('/api/state')).data,
    (st) => {
      const l = st.leads.find((x) => x.id === leadId);
      return l && l.goal && l.goal.status === 'achieved';
    },
    'active /goal retry after failed plain follow-up turn',
    8000,
  );
  const lead = finalState.leads.find((x) => x.id === leadId);
  assert.equal(lead.goal.status, 'achieved');
  assert.ok(turnCount >= 3, `expected automatic retry turn, got ${turnCount}`);
});

test('3. Connect host_restarted_during_work auto-resumes transparently instead of failing', async (t) => {
  const tokenDir = tempDir('th-cont-broker-');
  const tokenFile = path.join(tokenDir, 'bridge.token');
  fs.writeFileSync(tokenFile, 'test-token-123\n', { mode: 0o600 });

  const pairId = 'pair-22222222222222222222222222222222';
  const device = {
    pairId,
    name: 'REMOTEDESK',
    state: 'connected',
    allowWorkers: true,
    workAllowed: true,
    folder: '/srv/dev/Work',
    platform: 'linux',
    arch: 'x64',
    cliCapabilities: { claude: true, codex: true, gemini: true },
    resources: { cpuCount: 8, cpuBusyPercent: 10, totalMemBytes: 32e9, availMemBytes: 24e9, freeDiskBytes: 150e9 },
  };
  const submitKeys = [];
  const contracts = new Map();
  let seq = 0;

  const brokerServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    if (req.url === '/v1/device/call') {
      const { op, pairId: targetPair, params = {} } = body;
      if (op === 'status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, value: { computers: [device] } }));
        return;
      }
      if (op === 'probe') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, value: { ...device, available: true } }));
        return;
      }
      if (op === 'work') {
        if (params.method === 'submit') {
          seq += 1;
          const cid = `fc_restart_${seq}`;
          submitKeys.push(params.args?.idempotencyKey);
          const isFirst = seq === 1;
          const rec = {
            contractId: cid,
            idempotencyKey: params.args?.idempotencyKey,
            revision: 1,
            status: isFirst ? 'paused' : 'completed',
            failure: isFirst ? {
              code: 'host_restarted_during_work',
              message: 'Connector restarted while worker turn was in progress; ready to resume.',
            } : null,
            reportedOutcome: isFirst ? { items: [] } : {
              items: [{ text: 'Resumed cleanly after connector restart.' }],
            },
            checkedOutcome: { status: isFirst ? 'failed' : 'verified' },
          };
          contracts.set(cid, rec);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, value: { disposition: 'submitted', contract: { contractId: cid, status: 'in_progress', revision: 1 } } }));
          return;
        }
        if (params.method === 'inspect') {
          const rec = contracts.get(params.args?.contractId);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, value: rec }));
          return;
        }
      }
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => brokerServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => brokerServer.close(resolve)));
  const brokerUrl = `http://127.0.0.1:${brokerServer.address().port}`;

  const { req } = await openHub(t, {
    localLlmUrl: 'http://127.0.0.1:1',
    enableFleetHub: false,
    remoteKnowledgePolicy: 'notice',
    connectConfig: { brokerUrl, tokenFile, localName: 'LOCAL-LAPTOP' },
  });

  // Register workspace on the Connect workstation (mirrors test_connect_direct_lead)
  await req('/api/workspaces', 'POST', {
    action: 'upsert',
    id: 'ws-remote-restart',
    name: 'RemoteRestartWS',
    computerId: pairId,
    computers: [{ computerId: pairId, allowWorkers: true }],
    isolationMode: 'standard',
    knowledgeMode: 'host',
    isolatedVault: false,
    defaultProvider: 'claude',
  });
  const { data: created } = await req('/api/leads', 'POST', {
    name: 'RemoteRestartLead',
    provider: 'claude',
    workspaceId: 'ws-remote-restart',
    computerId: pairId,
  });
  const leadId = created.lead.id;

  await req(`/api/leads/${leadId}/message`, 'POST', { text: 'Execute work on remote computer' });

  const done = await waitFor(
    async () => (await req(`/api/leads/${leadId}`)).data.lead,
    (l) => {
      const a = (l?.messages || []).filter((m) => m.role === 'assistant').at(-1);
      return Boolean(l && l.status === 'ready' && a && !a.streaming && a.text);
    },
    'Connect turn auto-resuming after host_restarted_during_work',
    10000,
  );
  const last = done.messages.filter((m) => m.role === 'assistant').at(-1);
  assert.equal(seq, 2, `expected 2 Connect submits (initial + auto-resume), got ${seq}`);
  assert.notEqual(submitKeys[0], submitKeys[1], 'auto-resume must generate a fresh idempotencyKey');
  assert.match(last.text, /Resumed cleanly after connector restart/);
});

test('4. runTesoloApiTurn nudges local model instead of exiting empty after tool calls', async (t) => {
  const workspace = tempDir('th-cont-tesolo-');
  fs.writeFileSync(path.join(workspace, 'hello.txt'), 'world\n');
  let callNum = 0;

  // Real HTTP SSE server (the Python loop only speaks SSE over real HTTP):
  // serves the same three scripted responses the fetchImpl mock used to
  // return, in order. Bare-origin baseUrl; the Python loop appends
  // /v1/chat/completions itself.
  const server = http.createServer((req, res) => {
    req.resume();
    if (!req.url.endsWith('/v1/chat/completions')) { res.writeHead(404); res.end(); return; }
    callNum += 1;
    const chunks = callNum === 1 ? [
      {
        choices: [{
          index: 0,
          delta: {
            tool_calls: [{
              index: 0,
              id: 'call_1',
              type: 'function',
              function: { name: 'list_dir', arguments: '{"path":"."}' },
            }],
          },
          finish_reason: null,
        }],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    ] : callNum === 2 ? [
      { choices: [{ index: 0, delta: { reasoning_content: 'Thinking through the listing...' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: '' }, finish_reason: 'stop' }] },
    ] : [
      { choices: [{ index: 0, delta: { content: 'Found hello.txt in workspace.' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    ];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const obj of chunks) res.write(`data: ${JSON.stringify(obj)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const res = await runTesoloApiTurn({
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    protocol: 'openai',
    model: 'qwen-personal-1',
    prompt: 'List files in the workspace and report.',
    cwd: workspace,
    toolsEnabled: true,
    runtimeRoot: ROOT,
    maxSteps: 8,
    maxTokens: 1024,
    timeoutMs: 20_000,
    mcpSpec: {
      command: process.execPath,
      args: [path.join(ROOT, 'server', 'lib', 'tesolo-mcp-server.mjs'), '--cwd', workspace, '--mode', 'READ'],
      env: {},
      timeout: 60,
    },
  });

  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(callNum, 3, `expected 3 model calls (tool + empty stop + nudge reply), got ${callNum}`);
  assert.match(res.text, /Found hello\.txt in workspace/);
});
