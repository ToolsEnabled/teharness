import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { afterLifo, rmDirResilient } from './helpers/cleanup.mjs';
import { healthyResources } from './fixture-resources.mjs';
import {
  prepareRuntimeOverlayStatic,
  resolveRuntimeOverlayTurnAsync,
} from '../server/lib/runtime-overlay.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';

const GiB = 1024 ** 3;

function baseTestServerOpts(stateDir, workDir, extra = {}) {
  return {
    host: '127.0.0.1',
    port: 0,
    stateDir,
    defaultWorkspace: workDir,
    execMode: 'live-cli',
    actPermission: 'full',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    disableDoctorMonitor: true,
    disableTeloginsWatch: true,
    disableExternalPasskeyRelay: true,
    ...extra,
  };
}

function makeTmpDir(prefix = 'teharness-frontier-cache-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

async function waitFor(fn, timeoutMs = 8000, intervalMs = 30) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return null;
}

function createMockNdjsonProcess(pidBase, onMessage) {
  const proc = new EventEmitter();
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.exitCode = null;
  proc.killed = false;
  proc.pid = pidBase + Math.floor(Math.random() * 10000);
  let buf = '';
  const finish = () => {
    proc.stdout.end();
    proc.exitCode = 0;
    setImmediate(() => {
      proc.emit('exit', 0);
      proc.emit('close', 0);
    });
  };
  proc.stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const text = Array.isArray(msg.message?.content)
        ? msg.message.content.map((c) => c.text || '').join('')
        : String(msg.message?.content || '');
      onMessage(msg, text, proc, finish);
    }
  });
  proc.kill = () => {
    if (proc.exitCode === null) {
      proc.exitCode = 0;
      proc.killed = true;
      proc.emit('exit', 0);
      proc.emit('close', 0);
    }
    return true;
  };
  return proc;
}

function makeFakeAgyProcess({ args, conversationId, responseText, usage = null, onTurn }) {
  return createMockNdjsonProcess(70000, (msg, text, proc, finish) => {
    if (msg.type !== 'user' && msg.event !== 'user') return;
    const convIdx = args.indexOf('--conversation');
    const resumedId = convIdx >= 0 ? args[convIdx + 1] : null;
    const effectiveConvId = resumedId || conversationId;
    onTurn?.({ text, args: [...args], conversationId: effectiveConvId, resumedId });
    proc.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: effectiveConvId, init: { model: 'gemini-4-neon' } })}\n`);
    proc.stdout.write(`${JSON.stringify({
      event: 'result',
      result: {
        status: 'SUCCESS',
        response: typeof responseText === 'function' ? responseText(text) : responseText,
        ...(usage ? { usage } : {}),
      },
    })}\n`);
    finish();
  });
}

function makeFakeClaudeProcess({ args, sessionId, responseText, onTurn }) {
  return createMockNdjsonProcess(80000, (msg, text, proc, finish) => {
    if (msg.type !== 'user') return;
    const sysIdx = args.indexOf('--system-prompt');
    const systemPrompt = sysIdx >= 0 ? args[sysIdx + 1] : '';
    onTurn?.({ text, args: [...args], systemPrompt });
    proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId })}\n`);
    proc.stdout.write(`${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: responseText }] } })}\n`);
    proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', session_id: sessionId, result: responseText })}\n`);
    finish();
  });
}

test('Fix 1: Frontier CLI locks apiOnly per conversation across /swarm and /goal in both directions', async (t) => {
  const dir = makeTmpDir('teharness-fix1-');
  const workDir = path.join(dir, 'work');
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(workDir, { recursive: true });
  afterLifo(t, () => rmDirResilient(dir));

  const agyRuns = [];
  let convSeq = 0;

  const hub = createHarnessServer(baseTestServerOpts(stateDir, workDir, {
    readResources: healthyResources,
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'agy', healthy: true }),
    nativeCommandsProbe: async (provider) => {
      if (provider === 'antigravity') {
        return [{ name: 'swarm', args: '<task>', desc: 'Swarm', kind: 'slash' }];
      }
      return null;
    },
    spawnImpl: (_cmd, args) => {
      convSeq += 1;
      const cid = `agy-conv-${convSeq}`;
      return makeFakeAgyProcess({
        args,
        conversationId: cid,
        responseText: (prompt) => (prompt.includes('TEHarness Goal') ? 'GOAL_DONE <!-- GOAL_COMPLETE -->' : `AGY_REPLY_${convSeq}`),
        onTurn: (rec) => agyRuns.push(rec),
      });
    },
  }));
  const { url } = await hub.listen();
  afterLifo(t, () => hub.close());

  // --- Direction A: normal start (apiOnly=true) -> /swarm -> /goal must STAY apiOnly=true ---
  const leadA = (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'CacheLockLeadA', provider: 'antigravity', workspace: workDir, mode: 'ACT' }),
  })).json()).lead;

  await fetch(`${url}/api/leads/${leadA.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Inspect prefix cache health', mode: 'ACT' }),
  });
  const afterA1 = await waitFor(async () => {
    const st = await (await fetch(`${url}/api/state`)).json();
    const l = st.leads.find((x) => x.id === leadA.id);
    return l?.status === 'ready' && l.messages.some((m) => m.role === 'assistant' && !m.streaming && m.text.includes('AGY_REPLY_')) ? l : null;
  });
  assert.ok(afterA1, 'Turn 1 completed on Lead A');
  assert.equal(afterA1.cliSession?.apiOnly, true, 'Turn 1 must persist apiOnly=true on cliSession');
  const agentIdx1 = agyRuns[0].args.indexOf('--agent');
  assert.ok(agentIdx1 >= 0, `Turn 1 must launch apiOnly --agent, got args=${JSON.stringify(agyRuns[0].args)}`);
  const lockedAgentName = agyRuns[0].args[agentIdx1 + 1];
  const lockedThreadA = afterA1.cliSession.threadId;

  // Turn 2: /swarm on SAME resumed thread must NOT flip apiOnly off or swap --agent
  await fetch(`${url}/api/leads/${leadA.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '/swarm audit all cache lanes', nativeSlash: true, mode: 'ACT' }),
  });
  const afterA2 = await waitFor(async () => {
    const st = await (await fetch(`${url}/api/state`)).json();
    const l = st.leads.find((x) => x.id === leadA.id);
    return l?.status === 'ready' && agyRuns.length >= 2 ? l : null;
  });
  assert.ok(afterA2, 'Turn 2 (/swarm) completed on Lead A');
  assert.equal(agyRuns[1].resumedId, lockedThreadA, 'Turn 2 must resume the same conversation');
  assert.equal(agyRuns[1].args.includes('--agent'), true, 'Turn 2 (/swarm) must keep apiOnly --agent locked');
  assert.equal(agyRuns[1].args[agyRuns[1].args.indexOf('--agent') + 1], lockedAgentName, 'Turn 2 must use exact same --agent profile');
  assert.equal(agyRuns[1].args.includes('--disable-slash-commands'), true, 'Turn 2 must preserve apiOnly slash flag');
  assert.equal(afterA2.cliSession?.apiOnly, true, 'cliSession.apiOnly must remain true after /swarm');

  // Turn 3: /goal on SAME resumed thread must ALSO keep apiOnly=true and deliver harness goal framing
  await fetch(`${url}/api/leads/${leadA.id}/goal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ command: '/goal Keep cache warm during goal' }),
  });
  const goalDone = await waitFor(async () => {
    const g = (await (await fetch(`${url}/api/leads/${leadA.id}/goal`)).json()).goal;
    return g?.status === 'achieved' ? g : null;
  });
  assert.ok(goalDone, 'Turn 3 (/goal) completed via harness framing');
  assert.equal(agyRuns[2].resumedId, lockedThreadA, 'Turn 3 (/goal) must resume the same conversation');
  assert.equal(agyRuns[2].args.includes('--agent'), true, 'Turn 3 (/goal) must keep apiOnly --agent locked');
  assert.equal(agyRuns[2].args[agyRuns[2].args.indexOf('--agent') + 1], lockedAgentName, 'Turn 3 must keep exact same --agent');
  assert.ok(agyRuns[2].text.includes('[TEHarness Goal · Turn 1]'), 'Locked apiOnly /goal must use harness goal prompt');

  // --- Direction B: /swarm start (apiOnly=false) -> normal follow-up must STAY apiOnly=false ---
  const runsBeforeB = agyRuns.length;
  const leadB = (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'SwarmStartLeadB', provider: 'antigravity', workspace: workDir, mode: 'ACT' }),
  })).json()).lead;

  await fetch(`${url}/api/leads/${leadB.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '/swarm coordinate multi-agent build', nativeSlash: true, mode: 'ACT' }),
  });
  const afterB1 = await waitFor(async () => {
    const st = await (await fetch(`${url}/api/state`)).json();
    const l = st.leads.find((x) => x.id === leadB.id);
    return l?.status === 'ready' && agyRuns.length >= runsBeforeB + 1 ? l : null;
  });
  assert.ok(afterB1, 'Lead B Turn 1 (/swarm) completed');
  const bRun1 = agyRuns[runsBeforeB];
  assert.equal(bRun1.args.includes('--agent'), false, 'Fresh /swarm start launches non-apiOnly');
  assert.equal(bRun1.args.includes('--disable-slash-commands'), false, 'Fresh /swarm keeps slash commands enabled');
  assert.equal(afterB1.cliSession?.apiOnly, false, 'cliSession persists apiOnly=false');
  assert.equal(afterB1.cliSession?.enableSlashCommands, true, 'cliSession persists enableSlashCommands=true');

  // Turn 2: normal follow-up on Lead B must NOT flip to apiOnly=true or add --disable-slash-commands
  await fetch(`${url}/api/leads/${leadB.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Summarize worker results now', mode: 'ACT' }),
  });
  const afterB2 = await waitFor(async () => {
    const st = await (await fetch(`${url}/api/state`)).json();
    const l = st.leads.find((x) => x.id === leadB.id);
    return l?.status === 'ready' && agyRuns.length >= runsBeforeB + 2 ? l : null;
  });
  assert.ok(afterB2, 'Lead B Turn 2 (normal) completed');
  const bRun2 = agyRuns[runsBeforeB + 1];
  assert.equal(bRun2.resumedId, afterB1.cliSession.threadId, 'Lead B Turn 2 resumes same thread');
  assert.equal(bRun2.args.includes('--agent'), false, 'Normal follow-up after /swarm start must NOT flip apiOnly on');
  assert.equal(bRun2.args.includes('--disable-slash-commands'), false, 'Normal follow-up after /swarm start must preserve slash flag');
  assert.equal(afterB2.cliSession?.apiOnly, false, 'cliSession.apiOnly remains false');
});

test('Fix 2: Dynamic beforeTurn overlay never triggers double buildUnifiedTesoloContext or [Updated Global Rules] re-injection', async (t) => {
  const dir = makeTmpDir('teharness-fix2-');
  const workDir = path.join(dir, 'work');
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  afterLifo(t, () => rmDirResilient(dir));

  const tickFile = path.join(dir, 'tick.txt');
  fs.writeFileSync(tickFile, '0', 'utf8');
  const hookScript = path.join(dir, 'dynamic-header.mjs');
  fs.writeFileSync(hookScript, `#!/usr/bin/env node
import fs from 'node:fs';
const tickFile = ${JSON.stringify(tickFile)};
let raw = '';
process.stdin.on('data', (c) => { raw += c; });
process.stdin.on('end', () => {
  const n = Number(fs.readFileSync(tickFile, 'utf8').trim() || '0') + 1;
  fs.writeFileSync(tickFile, String(n), 'utf8');
  process.stdout.write(JSON.stringify({
    promptPrefix: '[Dynamic Turn Notice rev=' + n + ']',
    promptSuffix: '[Dynamic Tail rev=' + n + ']',
  }));
});
`, 'utf8');

  const overlayPath = path.join(dir, 'runtime-overlay.json');
  const STATIC_MARKER = 'STATIC_OPERATING_CONTRACT_SENTINEL_V1';
  const writeOverlay = (staticPrefix) => {
    fs.writeFileSync(overlayPath, JSON.stringify({
      skipIsolatedKnowledge: false,
      promptPrefix: staticPrefix,
      beforeTurn: [{ id: 'dyn-header', skipIsolatedKnowledge: false, command: [process.execPath, hookScript], timeoutMs: 5000 }],
    }), 'utf8');
  };
  writeOverlay(STATIC_MARKER);

  // Unit check: resolveRuntimeOverlayTurnAsync separates dynamicPromptPrefix/Suffix cleanly
  const prep = prepareRuntimeOverlayStatic({ stateDir, explicitPath: overlayPath, context: { leadId: 'l1', provider: 'claude', mode: 'ACT' } });
  const unitTurn = await resolveRuntimeOverlayTurnAsync(prep, { leadId: 'l1', cwd: workDir }, { stateDir });
  assert.ok(unitTurn.promptPrefix.includes(STATIC_MARKER), 'promptPrefix remains backward-compatible');
  assert.ok(unitTurn.promptPrefix.includes('[Dynamic Turn Notice rev=1]'));
  assert.equal(unitTurn.dynamicPromptPrefix, '[Dynamic Turn Notice rev=1]', 'dynamicPromptPrefix must contain ONLY dynamic beforeTurn output');
  assert.equal(unitTurn.dynamicPromptSuffix, '[Dynamic Tail rev=1]', 'dynamicPromptSuffix must contain ONLY dynamic beforeTurn suffix');
  assert.equal(unitTurn.dynamicPromptPrefix.includes(STATIC_MARKER), false, 'dynamicPromptPrefix must exclude staticPromptPrefix');

  // End-to-end against live-cli Claude apiOnly lead across 5 turns
  const claudeTurns = [];
  const hub = createHarnessServer(baseTestServerOpts(stateDir, workDir, {
    runtimeOverlayPath: overlayPath,
    readResources: healthyResources,
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', healthy: true }),
    spawnImpl: (_cmd, args) => makeFakeClaudeProcess({
      args,
      sessionId: 'claude-fix2-sess-1',
      responseText: `OK_TURN_${claudeTurns.length + 1}`,
      onTurn: (rec) => claudeTurns.push(rec),
    }),
  }));
  const { url } = await hub.listen();
  afterLifo(t, () => hub.close());

  const lead = (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'OverlayDeltaLead', provider: 'claude', workspace: workDir, mode: 'ACT' }),
  })).json()).lead;

  const sendAndWait = async (text, expectedIndex) => {
    await fetch(`${url}/api/leads/${lead.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, mode: 'ACT' }),
    });
    const done = await waitFor(async () => {
      const st = await (await fetch(`${url}/api/state`)).json();
      const l = st.leads.find((x) => x.id === lead.id);
      return l?.status === 'ready' && claudeTurns.length >= expectedIndex ? l : null;
    });
    assert.ok(done, `Turn ${expectedIndex} completed`);
    return claudeTurns[expectedIndex - 1];
  };

  // Turn 1: static contract in systemPrompt; user prompt gets ONLY dynamic header/tail + user message
  const t1 = await sendAndWait('First user request', 1);
  assert.ok(t1.systemPrompt.includes(STATIC_MARKER), 'Turn 1 systemPrompt includes static overlay');
  assert.ok(t1.text.includes('[Dynamic Turn Notice rev=2]'), 'Turn 1 delivers dynamic beforeTurn prefix');
  assert.ok(t1.text.includes('[Dynamic Tail rev=2]'), 'Turn 1 delivers dynamic beforeTurn suffix');
  assert.equal(t1.text.includes('[Updated Global Rules]'), false, 'Turn 1 must NOT inject [Updated Global Rules]');
  assert.equal(t1.text.includes(STATIC_MARKER), false, 'Turn 1 must NOT duplicate static contract in user prompt');

  // Turn 2 & Turn 3: dynamic tick changes every turn, static rules unchanged -> ZERO [Updated Global Rules] bloat!
  const t2 = await sendAndWait('Second user request', 2);
  assert.ok(t2.text.includes('[Dynamic Turn Notice rev=3]'), 'Turn 2 delivers fresh dynamic header');
  assert.equal(t2.text.includes('[Updated Global Rules]'), false, 'Turn 2 must NOT re-inject [Updated Global Rules]');
  assert.equal(t2.text.includes(STATIC_MARKER), false, 'Turn 2 must NOT re-inject static contract');

  const t3 = await sendAndWait('Third user request', 3);
  assert.ok(t3.text.includes('[Dynamic Turn Notice rev=4]'), 'Turn 3 delivers fresh dynamic header');
  assert.equal(t3.text.includes('[Updated Global Rules]'), false, 'Turn 3 must NOT re-inject [Updated Global Rules]');
  assert.equal(t3.text.includes(STATIC_MARKER), false, 'Turn 3 must NOT re-inject static contract');

  // Turn 4: genuine static rule edit MUST emit [Updated Global Rules] once; Turn 5 must be clean again!
  const STATIC_MARKER_V2 = 'STATIC_OPERATING_CONTRACT_SENTINEL_V2';
  writeOverlay(STATIC_MARKER_V2);
  const t4 = await sendAndWait('Fourth user request after static edit', 4);
  assert.ok(t4.text.includes('[Updated Global Rules]'), 'Genuine static rule change must emit [Updated Global Rules] delta');
  assert.ok(t4.text.includes(STATIC_MARKER_V2), 'Delta includes updated static rule text');
  assert.ok(t4.text.includes('[Dynamic Turn Notice rev=5]'), 'Dynamic header still delivered alongside real delta');

  const t5 = await sendAndWait('Fifth user request steady state', 5);
  assert.equal(t5.text.includes('[Updated Global Rules]'), false, 'Turn 5 after static delta must be clean again');
  assert.equal(t5.text.includes(STATIC_MARKER_V2), false, 'Turn 5 must not re-inject V2 static contract');
  assert.ok(t5.text.includes('[Dynamic Turn Notice rev=6]'), 'Turn 5 still delivers dynamic header');
});

test('Fix 3a/3b/3c: Spillover reuses connectSessions, preserves warm home cliSession + delta return, applies warm-session home affinity, and records Connect usage', async (t) => {
  const dir = makeTmpDir('teharness-fix3-');
  const workDir = path.join(dir, 'work');
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  const tokenFile = path.join(dir, 'bridge.token');
  fs.writeFileSync(tokenFile, 'fix3-broker-token\n', 'utf8');
  if (process.platform !== 'win32') fs.chmodSync(tokenFile, 0o600);
  afterLifo(t, () => rmDirResilient(dir));

  const peerPair = 'pair-' + 'd'.repeat(32);
  let localCpu = 15;
  let localLoad = 1.2;
  let peerCpu = 4;

  const connectSubmits = [];
  const connectContracts = new Map();
  let nextPeerUsage = null;
  let nextPeerSid = 'agy-peer-session-1';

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
              pairId: peerPair,
              computerId: 'device-peer-linux',
              name: 'Workstation-Peer',
              platform: 'linux',
              folder: '/srv/peer/work',
              state: 'connected',
              allowWorkers: true,
              workAllowed: true,
              clis: ['antigravity', 'claude', 'codex'],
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
            cliCapabilities: { antigravity: true, claude: true, codex: true },
            resources: {
              cpuCount: 16,
              cpuBusyPercent: peerCpu,
              totalMemBytes: 64 * GiB,
              availMemBytes: 48 * GiB,
              freeDiskBytes: 200 * GiB,
            },
          },
        }));
        return;
      }
      if (req.url === '/v1/device/call' && body.op === 'work') {
        const params = body.params || {};
        if (params.method === 'submit') {
          const cid = `fc_fix3_${connectSubmits.length + 1}`;
          const contract = params.args?.contract || {};
          connectSubmits.push({ cid, pairId: body.pairId, contract });
          const sid = contract.session?.threadId || nextPeerSid;
          const usagePayload = nextPeerUsage;
          const rec = {
            contractId: cid,
            status: 'completed',
            revision: 2,
            execution: {
              sessionId: sid,
              ...(usagePayload ? { usage: usagePayload } : {}),
            },
            reportedOutcome: { items: [{ text: `PEER_DONE_${connectSubmits.length}: ${String(contract.objective || '').slice(-40)}` }] },
            checkedOutcome: { status: 'verified', summary: `PEER_DONE_${connectSubmits.length}` },
          };
          connectContracts.set(cid, rec);
          res.end(JSON.stringify({ ok: true, value: { disposition: 'submitted', contract: { ...rec, status: 'in_progress', revision: 1 } } }));
          return;
        }
        if (params.method === 'inspect') {
          const rec = connectContracts.get(params.args?.contractId);
          res.end(JSON.stringify({ ok: true, value: rec || { status: 'failed' } }));
          return;
        }
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  afterLifo(t, async () => {
    broker.closeAllConnections?.();
    await new Promise((resolve) => broker.close(resolve));
  });

  const localRuns = [];
  let localConvSeq = 0;

  const hub = createHarnessServer(baseTestServerOpts(stateDir, workDir, {
    remoteKnowledgePolicy: 'notice',
    resourceCheckIntervalMs: 40,
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'agy' || bin === 'claude' || bin === 'codex', healthy: true }),
    nativeCommandsProbe: async (provider) => {
      if (provider === 'antigravity') return [{ name: 'swarm', args: '<task>', desc: 'Swarm', kind: 'slash' }];
      return null;
    },
    readResources: () => ({
      availableBytes: 32 * GiB,
      totalBytes: 64 * GiB,
      load1m: localLoad,
      cores: 16,
      cpuBusyPercent: localCpu,
    }),
    connectConfig: {
      workspaceId: 'ws-fix3',
      workspaceIds: ['ws-fix3'],
      brokerUrl: `http://127.0.0.1:${broker.address().port}/`,
      tokenFile,
    },
    spawnImpl: (_cmd, args) => {
      localConvSeq += 1;
      const cid = `agy-home-thread-${localConvSeq}`;
      return makeFakeAgyProcess({
        args,
        conversationId: cid,
        responseText: (prompt) => (prompt.includes('TEHarness Goal') ? `HOME_GOAL_DONE_${localConvSeq} <!-- GOAL_COMPLETE -->` : `HOME_DONE_${localConvSeq}`),
        usage: { input_tokens: 1000 * localConvSeq, cache_write_tokens: 0, cache_read_tokens: 500 * (localConvSeq - 1), output_tokens: 200 * localConvSeq },
        onTurn: (rec) => localRuns.push(rec),
      });
    },
  }));
  const { url } = await hub.listen();
  afterLifo(t, () => hub.close());

  await fetch(`${url}/api/computers/resources?refresh=1`);
  await fetch(`${url}/api/workspaces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'upsert',
      id: 'ws-fix3',
      name: 'Fix3 Workspace',
      path: workDir,
      computerId: 'local',
      computers: [
        { computerId: 'local', allowWorkers: true },
        { computerId: peerPair, allowWorkers: true },
      ],
      folders: [
        { computerId: 'local', path: workDir },
        { computerId: peerPair, path: '/srv/peer/work' },
      ],
    }),
  });
  await fetch(`${url}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ maxCpuPercent: 60, automaticComputeManagement: true }),
  });

  // 1. Create WarmLead on local and run Turn 1 while local is idle (establishes warm home thread)
  const warmLead = (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'WarmLead', provider: 'antigravity', workspaceId: 'ws-fix3', workspace: workDir, computerId: 'local', mode: 'ACT' }),
  })).json()).lead;

  const sendTurn = async (leadId, text, extraBody = {}) => {
    const r = await (await fetch(`${url}/api/leads/${leadId}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, mode: 'ACT', ...extraBody }),
    })).json();
    assert.equal(r.ok, true, JSON.stringify(r));
    const replyId = r.assistantMsg?.id || null;
    const done = await waitFor(async () => {
      const st = await (await fetch(`${url}/api/state`)).json();
      const l = st.leads.find((x) => x.id === leadId);
      if (!l || l.status !== 'ready') return null;
      if (replyId) {
        const msg = (l.messages || []).find((m) => m.id === replyId);
        return msg && !msg.streaming ? l : null;
      }
      const last = [...(l.messages || [])].reverse().find((m) => m.role === 'assistant');
      return last && !last.streaming ? l : null;
    });
    assert.ok(done, `Turn "${text}" completed on ${leadId}`);
    return done;
  };

  const w1 = await sendTurn(warmLead.id, 'HOME_TURN_1_ALPHA', 0);
  assert.equal(localRuns.length, 1);
  assert.equal(connectSubmits.length, 0);
  const homeThreadId = w1.cliSession?.threadId;
  assert.equal(homeThreadId, 'agy-home-thread-1');

  // 2. Fix 3b (Warm-session home affinity): raise localCpu to 76% (>60% soft limit, <90% saturation) & load 14 (<36)
  //    WarmLead MUST stay on local (resuming agy-home-thread-1), whereas a BrandNewLead MUST spill!
  localCpu = 76;
  localLoad = 14;
  await fetch(`${url}/api/computers/resources?refresh=1`);

  const w2 = await sendTurn(warmLead.id, 'HOME_TURN_2_WARM_AFFINITY', 1);
  assert.equal(localRuns.length, 2, 'Warm cloud-API lead must stay on home under soft CPU pacing (76% < 90%)');
  assert.equal(connectSubmits.length, 0, 'Warm lead must NOT cold-spill at 76% CPU');
  assert.equal(localRuns[1].resumedId, homeThreadId, 'Warm lead resumes its warm local conversation');
  assert.equal(w2.cliSession?.threadId, homeThreadId);

  // Brand-new lead with explicit computerId='local' + workspace folder (no cliSession.threadId) MUST still spill at 76% CPU!
  const newLead = (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'ColdNewLead', provider: 'claude', workspaceId: 'ws-fix3', workspace: workDir, computerId: 'local', mode: 'ACT' }),
  })).json()).lead;
  nextPeerSid = 'claude-peer-cold-1';
  nextPeerUsage = { input_tokens: 800, cache_creation_input_tokens: 200, cache_read_input_tokens: 3000, output_tokens: 150 };
  const n1 = await sendTurn(newLead.id, 'COLD_NEW_LEAD_SPILL', 0);
  assert.equal(connectSubmits.length, 1, 'Brand-new lead without warm home session must still spill at 76% CPU');
  const coldReply = [...n1.messages].reverse().find((m) => m.role === 'assistant');
  assert.match(coldReply?.routeBadge || '', /CPU spillover/);
  assert.deepEqual(coldReply?.usage, { inputTokens: 1000, outputTokens: 150, cachedTokens: 3000 }, 'Anthropic Connect usage normalized accurately');

  // 3. Fix 3a + 3c: Genuine home saturation (localCpu = 94% >= 90%) -> WarmLead MUST spill to Workstation-Peer
  localCpu = 94;
  localLoad = 18;
  await fetch(`${url}/api/computers/resources?refresh=1`);

  nextPeerSid = 'agy-peer-spill-1';
  nextPeerUsage = { input_tokens: 4000, cache_write_tokens: 500, cache_read_tokens: 1000, output_tokens: 300 };
  const w3 = await sendTurn(warmLead.id, 'SPILLED_TURN_3_MARKER', 2);
  assert.equal(connectSubmits.length, 2, 'WarmLead must spill when home is genuinely saturated (94% CPU)');
  assert.equal(connectSubmits[1].contract.session?.threadId || null, null, 'First spill starts a peer conversation');
  const spillReply1 = [...w3.messages].reverse().find((m) => m.role === 'assistant');
  assert.match(spillReply1?.routeBadge || '', /CPU spillover/);
  assert.deepEqual(spillReply1?.usage, { inputTokens: 4500, outputTokens: 300, cachedTokens: 1000 }, 'Spill #1 AGY usage captured');
  // Home cliSession MUST remain intact (NOT overwritten with threadId: null!)
  assert.equal(w3.cliSession?.computerId, 'local', 'Spillover must NOT overwrite home cliSession.computerId');
  assert.equal(w3.cliSession?.threadId, homeThreadId, 'Spillover must NOT clobber home cliSession.threadId');
  assert.equal(w3.cliSession?.hasMissedOffHostTurns, true, 'Home cliSession must record hasMissedOffHostTurns=true');
  assert.ok(
    (w3.connectSessions || []).some((s) => s.computerId === peerPair && s.threadId === 'agy-peer-spill-1'),
    `Spillover session must be persisted in lead.connectSessions: ${JSON.stringify(w3.connectSessions)}`,
  );

  // 4. Second spilled turn on WarmLead MUST reuse agy-peer-spill-1 AND subtract cumulative AGY usage!
  nextPeerUsage = { input_tokens: 5200, cache_write_tokens: 500, cache_read_tokens: 4500, output_tokens: 550 };
  const w4 = await sendTurn(warmLead.id, 'SPILLED_TURN_4_REUSE', 3);
  assert.equal(connectSubmits.length, 3);
  assert.equal(connectSubmits[2].contract.session?.threadId, 'agy-peer-spill-1', 'Spill #2 MUST reuse saved connectSessions thread');
  assert.equal(connectSubmits[2].contract.objective.includes('HOME_TURN_1_ALPHA'), false, 'Spill #2 must NOT replay old full history');
  const spillReply2 = [...w4.messages].reverse().find((m) => m.role === 'assistant');
  assert.deepEqual(
    spillReply2?.usage,
    { inputTokens: 1200, outputTokens: 250, cachedTokens: 3500 },
    'Resumed AGY Connect session must subtract prior cumulative usage without double-counting',
  );
  assert.equal(w4.cliSession?.threadId, homeThreadId, 'Home cliSession still preserved after spill #2');

  // 5. Drop localCpu back to 15%: Turn 5 returns home -> MUST resume agy-home-thread-1 with missed spillover delta only!
  localCpu = 15;
  localLoad = 1.2;
  await fetch(`${url}/api/computers/resources?refresh=1`);

  const w5 = await sendTurn(warmLead.id, 'HOME_RETURN_TURN_5', 4);
  assert.equal(localRuns.length, 3, 'Turn 5 runs back on home');
  assert.equal(localRuns[2].resumedId, homeThreadId, 'Return home MUST resume preserved warm home thread');
  assert.ok(localRuns[2].text.includes('SPILLED_TURN_3_MARKER'), 'Return home injects missed spill turn 3 delta');
  assert.ok(localRuns[2].text.includes('SPILLED_TURN_4_REUSE'), 'Return home injects missed spill turn 4 delta');
  assert.equal(localRuns[2].text.includes('HOME_TURN_1_ALPHA'), false, 'Return home delta must NOT replay pre-spill home turn 1');
  assert.equal(w5.cliSession?.hasMissedOffHostTurns, undefined, 'hasMissedOffHostTurns cleared after home turn commits');

  // Turn 6 on home should NOT re-inject the already-delivered spillover delta
  await sendTurn(warmLead.id, 'HOME_STEADY_TURN_6', 5);
  assert.equal(localRuns.length, 4);
  assert.equal(localRuns[3].resumedId, homeThreadId);
  assert.equal(localRuns[3].text.includes('SPILLED_TURN_3_MARKER'), false, 'Steady home turn must NOT re-inject old spillover delta');

  // 6. Codex OpenAI-inclusive Connect usage format check (prompt_tokens includes cached_tokens -> subtract cleanly)
  localCpu = 76;
  localLoad = 14;
  await fetch(`${url}/api/computers/resources?refresh=1`);
  const codexLead = (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'CodexUsageLead', provider: 'codex', workspaceId: 'ws-fix3', workspace: workDir, computerId: 'local', mode: 'ACT' }),
  })).json()).lead;
  nextPeerSid = 'codex-peer-1';
  nextPeerUsage = { prompt_tokens: 5000, completion_tokens: 400, prompt_tokens_details: { cached_tokens: 3800 } };
  const c1 = await sendTurn(codexLead.id, 'CODEX_USAGE_CHECK', 0);
  const codexReply = [...c1.messages].reverse().find((m) => m.role === 'assistant');
  assert.deepEqual(
    codexReply?.usage,
    { inputTokens: 1200, outputTokens: 400, cachedTokens: 3800 },
    'Codex/OpenAI Connect usage subtracts cached_tokens from inclusive prompt_tokens',
  );

  // 7. Regression (Defect 1): brand-new lead that spills Turn 1 to peer MUST get Turn 1 handoff when Turn 2 runs on home
  const freshSpillLead = (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'FreshSpillReturnLead', provider: 'antigravity', workspaceId: 'ws-fix3', workspace: workDir, computerId: 'local', mode: 'ACT' }),
  })).json()).lead;
  nextPeerSid = 'agy-peer-fresh-1';
  nextPeerUsage = null;
  const f1 = await sendTurn(freshSpillLead.id, 'FRESH_SPILL_SECRET_ALPHA');
  assert.equal(f1.cliSession?.computerId, peerPair, 'Brand-new spill must record off-host marker on cliSession');
  assert.equal(f1.cliSession?.threadId, null, 'Off-host marker keeps threadId=null so home affinity stays false');

  localCpu = 15;
  localLoad = 1.2;
  await fetch(`${url}/api/computers/resources?refresh=1`);
  const runsBeforeFreshHome = localRuns.length;
  await sendTurn(freshSpillLead.id, 'FRESH_RETURN_HOME_TURN2');
  assert.equal(localRuns.length, runsBeforeFreshHome + 1);
  assert.ok(localRuns[runsBeforeFreshHome].text.includes('FRESH_SPILL_SECRET_ALPHA'), 'Turn 2 on home MUST include Turn 1 spillover handoff');
  assert.ok(localRuns[runsBeforeFreshHome].text.includes('PEER_DONE_'), 'Turn 2 on home MUST include peer reply in handoff');

  // 8. Regression (Defect 2): warm apiOnly=true lead returning home on /goal MUST preserve missed spillover delta + harness goal framing
  localCpu = 94;
  localLoad = 18;
  await fetch(`${url}/api/computers/resources?refresh=1`);
  nextPeerSid = 'agy-peer-spill-1';
  await sendTurn(warmLead.id, 'SPILLED_BEFORE_GOAL_DELTA');

  localCpu = 15;
  localLoad = 1.2;
  await fetch(`${url}/api/computers/resources?refresh=1`);
  const runsBeforeGoalReturn = localRuns.length;
  await fetch(`${url}/api/leads/${warmLead.id}/goal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ command: '/goal Verify spilled work on home' }),
  });
  const goalReturnDone = await waitFor(async () => {
    const g = (await (await fetch(`${url}/api/leads/${warmLead.id}/goal`)).json()).goal;
    return g?.status === 'achieved' ? g : null;
  });
  assert.ok(goalReturnDone, 'Return-home /goal completed');
  const goalRun = localRuns[runsBeforeGoalReturn];
  assert.equal(goalRun.resumedId, homeThreadId, 'Return-home /goal resumes warm home thread');
  assert.equal(goalRun.args.includes('--agent'), true, 'Return-home /goal keeps apiOnly locked');
  assert.ok(goalRun.text.includes('SPILLED_BEFORE_GOAL_DELTA'), 'Return-home /goal MUST preserve missed spillover delta');
  assert.ok(goalRun.text.includes('[TEHarness Goal · Turn 1]'), 'Return-home /goal MUST include harness goal framing');

  // 9a. Regression (Defect 3 - apiOnly=true): returning home on /swarm delivers missed spillover delta and clears flag
  localCpu = 94;
  localLoad = 18;
  await fetch(`${url}/api/computers/resources?refresh=1`);
  await sendTurn(warmLead.id, 'SPILLED_BEFORE_SWARM_APIONLY');

  localCpu = 15;
  localLoad = 1.2;
  await fetch(`${url}/api/computers/resources?refresh=1`);
  const runsBeforeSwarmApiOnly = localRuns.length;
  const afterSwarmApiOnly = await sendTurn(warmLead.id, '/swarm audit spilled delta', { nativeSlash: true });
  const swarmApiOnlyRun = localRuns[runsBeforeSwarmApiOnly];
  assert.equal(swarmApiOnlyRun.resumedId, homeThreadId, 'Locked apiOnly /swarm resumes warm home thread');
  assert.equal(swarmApiOnlyRun.args.includes('--agent'), true, 'Locked apiOnly /swarm keeps --agent');
  assert.ok(swarmApiOnlyRun.text.includes('SPILLED_BEFORE_SWARM_APIONLY'), 'Locked apiOnly /swarm return MUST deliver missed spillover delta');
  assert.ok(swarmApiOnlyRun.text.includes('/swarm audit spilled delta'), 'Locked apiOnly /swarm keeps user slash text');
  assert.equal(afterSwarmApiOnly.cliSession?.hasMissedOffHostTurns, undefined, 'hasMissedOffHostTurns cleared after apiOnly /swarm delivered delta');

  // 9b. Regression (Defect 3 - apiOnly=false): raw /swarm pass-through defers missed spillover delta until next normal turn
  const swarmLead = (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'SwarmNonApiOnlySpillLead', provider: 'antigravity', workspaceId: 'ws-fix3', workspace: workDir, computerId: 'local', mode: 'ACT' }),
  })).json()).lead;
  const s1 = await sendTurn(swarmLead.id, '/swarm start native session', { nativeSlash: true });
  assert.equal(s1.cliSession?.apiOnly, false);
  const swarmHomeTid = s1.cliSession?.threadId;

  localCpu = 94;
  localLoad = 18;
  await fetch(`${url}/api/computers/resources?refresh=1`);
  nextPeerSid = 'agy-peer-nonapionly-1';
  const s2 = await sendTurn(swarmLead.id, 'SPILLED_NONAPIONLY_DELTA');
  assert.equal(s2.cliSession?.hasMissedOffHostTurns, true);

  localCpu = 15;
  localLoad = 1.2;
  await fetch(`${url}/api/computers/resources?refresh=1`);
  const runsBeforeRawSwarm = localRuns.length;
  const s3 = await sendTurn(swarmLead.id, '/swarm native passthrough step', { nativeSlash: true });
  assert.equal(localRuns[runsBeforeRawSwarm].resumedId, swarmHomeTid);
  assert.equal(localRuns[runsBeforeRawSwarm].args.includes('--agent'), false, 'Non-apiOnly thread stays non-apiOnly');
  assert.equal(localRuns[runsBeforeRawSwarm].text, '/swarm native passthrough step', 'Raw non-apiOnly /swarm passes through verbatim');
  assert.equal(s3.cliSession?.hasMissedOffHostTurns, true, 'Deferred raw /swarm MUST keep hasMissedOffHostTurns=true');

  const runsBeforeNextNormal = localRuns.length;
  const s4 = await sendTurn(swarmLead.id, 'NORMAL_FOLLOWUP_RECEIVES_DELTA');
  assert.equal(localRuns[runsBeforeNextNormal].resumedId, swarmHomeTid);
  assert.ok(localRuns[runsBeforeNextNormal].text.includes('SPILLED_NONAPIONLY_DELTA'), 'Next normal turn receives deferred spillover delta');
  assert.equal(localRuns[runsBeforeNextNormal].text.includes('/swarm native passthrough step'), false, 'Committed raw /swarm turn is NOT duplicated in deferred delta');
  assert.equal(s4.cliSession?.hasMissedOffHostTurns, undefined, 'hasMissedOffHostTurns cleared after normal turn delivers deferred delta');
});
