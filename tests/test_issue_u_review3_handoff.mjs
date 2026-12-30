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
import { readOperatorToken } from '../server/lib/operator-auth.mjs';
import { readHarnessState } from './fixture-state-path.mjs';

const GiB = 1024 ** 3;

function makeTempDir(prefix) {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function removeTempDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

async function until(probe, { timeoutMs = 15_000, intervalMs = 20, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}

function extractStdinPrompt(rawStdin) {
  const lines = String(rawStdin || '').split('\n').filter(Boolean);
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      const content = parsed?.message?.content;
      if (typeof content === 'string') return content;
      if (Array.isArray(content)) {
        return content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('\n');
      }
      if (parsed?.method === 'session/prompt' && Array.isArray(parsed?.params?.prompt)) {
        return parsed.params.prompt.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('\n');
      }
      if (parsed?.method === 'turn/start' && Array.isArray(parsed?.params?.input)) {
        return parsed.params.input.map((part) => (typeof part?.text === 'string' ? part.text : '')).filter(Boolean).join('\n');
      }
    } catch {}
  }
  return String(rawStdin || '');
}

function getFlagArg(args, flag) {
  const idx = Array.isArray(args) ? args.indexOf(flag) : -1;
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null;
}

function makeFakeProc({ killDelayMs = 0, onKill = null } = {}) {
  return Object.assign(new EventEmitter(), {
    pid: null,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    kill() {
      if (this.exitCode !== null) return true;
      onKill?.(this);
      const finish = () => {
        if (this.exitCode !== null) return;
        this.exitCode = 0;
        this.emit('exit', 0, null);
        this.emit('close', 0, null);
      };
      if (killDelayMs > 0) setTimeout(finish, killDelayMs);
      else setImmediate(finish);
      return true;
    },
  });
}

test('Finding 1 Trigger 1A: pendingHandoffFor excludes completed deferred slash turns on active cliSession.threadId and in-place steered deferred turns stamp committedThreadId on all steer/segment messages', async (t) => {
  const dir = makeTempDir('th-u3-f1a-');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });

  const agySpawns = [];
  const claudeSpawns = [];
  const codexTurns = [];
  let claudeSeq = 0;
  let holdNextCodexSteerable = null;
  let holdForceSteerCodex = false;

  const hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    tesiProfile: null,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: (bin) => ({ bin, installed: ['agy', 'claude', 'codex'].includes(bin), healthy: true }),
    readResources: () => ({ availableBytes: 24 * GiB, totalBytes: 48 * GiB, load1m: 0.4, cores: 16, cpuBusyPercent: 10 }),
    spawnImpl: (bin, args = []) => {
      const proc = makeFakeProc();
      if (bin === 'agy') {
        let stdinBuf = '';
        proc.stdin.on('data', (chunk) => {
          stdinBuf += chunk.toString('utf8');
          const prompt = extractStdinPrompt(stdinBuf);
          agySpawns.push({ args: [...args], prompt });
          proc.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: 'agy-sid-0', init: { model: 'gemini-4-neon' } })}\n`);
          proc.stdout.write(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'AGY_R0_ANSWER_7100' } })}\n`);
          proc.exitCode = 0;
          setImmediate(() => {
            proc.emit('exit', 0, null);
            proc.emit('close', 0, null);
          });
        });
        return proc;
      }
      if (bin === 'claude') {
        let stdinBuf = '';
        const resumed = getFlagArg(args, '--resume');
        proc.stdin.on('data', (chunk) => {
          stdinBuf += chunk.toString('utf8');
          if (!stdinBuf.includes('\n')) return;
          const prompt = extractStdinPrompt(stdinBuf);
          claudeSeq += 1;
          const sid = resumed || `00000000-0000-4000-8000-00000000c10${claudeSeq}`;
          claudeSpawns.push({ args: [...args], resumed, sid, prompt });
          const reply = prompt.trim().startsWith('/context')
            ? 'CLAUDE_CONTEXT_CONTROL_REPLY_8811'
            : `CLAUDE_REPLY_${claudeSeq}`;
          proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: sid })}\n`);
          proc.stdout.write(`${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: reply }] } })}\n`);
          proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: reply })}\n`);
          proc.exitCode = 0;
          setImmediate(() => {
            proc.emit('exit', 0, null);
            proc.emit('close', 0, null);
          });
        });
        return proc;
      }
      // Codex JSON-RPC with in-place turn/steer support
      let buf = '';
      let activeTid = null;
      let activeTurnId = null;
      proc.stdin.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            proc.stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
          } else if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
            activeTid = msg.params?.threadId || 'thr-codex-1a';
            proc.stdout.write(`${JSON.stringify({ id: msg.id, result: { thread: { id: activeTid } } })}\n`);
          } else if (msg.method === 'turn/start') {
            const text = (msg.params?.input || []).map((p) => p?.text || '').join('\n');
            activeTurnId = `ct-1a-${codexTurns.length + 1}`;
            codexTurns.push({ threadId: activeTid, turnId: activeTurnId, text });
            if (holdForceSteerCodex) return;
            proc.stdout.write(`${JSON.stringify({ id: msg.id, result: { turn: { id: activeTurnId } } })}\n`);
            proc.stdout.write(`${JSON.stringify({ method: 'turn/started', params: { threadId: activeTid, turn: { id: activeTurnId, status: 'inProgress' } } })}\n`);
            proc.stdout.write(`${JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: activeTid, turnId: activeTurnId, itemId: `it-pre-${activeTurnId}`, delta: `PRE_STEER_OUT_${codexTurns.length}` } })}\n`);
            if (holdNextCodexSteerable) {
              const notify = holdNextCodexSteerable;
              holdNextCodexSteerable = null;
              notify({ proc, threadId: activeTid, turnId: activeTurnId });
              return;
            }
            proc.stdout.write(`${JSON.stringify({ method: 'turn/completed', params: { threadId: activeTid, turn: { id: activeTurnId, status: 'completed' } } })}\n`);
          } else if (msg.method === 'turn/steer') {
            const steeredText = (msg.params?.input || []).map((p) => p?.text || '').join('\n');
            proc.stdout.write(`${JSON.stringify({ id: msg.id, result: { turnId: activeTurnId } })}\n`);
            proc.stdout.write(`${JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: activeTid, turnId: activeTurnId, itemId: `it-post-${activeTurnId}`, delta: `POST_STEER_ACK:${steeredText}` } })}\n`);
            proc.stdout.write(`${JSON.stringify({ method: 'turn/completed', params: { threadId: activeTid, turn: { id: activeTurnId, status: 'completed' } } })}\n`);
          }
        }
      });
      return proc;
    },
  });

  const listen = await hub.listen();
  const token = readOperatorToken(dir);
  t.after(async () => {
    await hub.close();
    removeTempDir(dir);
  });

  const api = async (method, p, body) => {
    const r = await fetch(`${listen.url}${p}`, {
      method,
      headers: { 'content-type': 'application/json', origin: listen.url, authorization: `Bearer ${token}` },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, json: await r.json() };
  };

  // Part 1: Complete Turn 0 on Antigravity, switch to Claude, run deferred /context (creating sid1), then send P2 on --resume sid1.
  const lead = (await api('POST', '/api/leads', {
    name: 'Trigger 1A Lead',
    provider: 'antigravity',
    workspace: workDir,
  })).json.lead;

  await api('POST', `/api/leads/${lead.id}/message`, { text: 'AGY_P0_QUESTION_7100', mode: 'ACT' });
  await until(async () => (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready', { label: 'Antigravity Turn 0 done' });

  const patchRes = await api('PATCH', `/api/leads/${lead.id}`, { provider: 'claude' });
  assert.equal(patchRes.status, 200);

  await api('POST', `/api/leads/${lead.id}/message`, { text: '/context', mode: 'ACT' });
  await until(async () => claudeSpawns.length === 1 && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready', { label: 'Claude /context done' });
  const sid1 = claudeSpawns[0].sid;

  await api('POST', `/api/leads/${lead.id}/message`, { text: 'CLAUDE_P2_FOLLOWUP_7100', mode: 'ACT' });
  await until(async () => claudeSpawns.length === 2 && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready', { label: 'Claude P2 done' });

  assert.equal(claudeSpawns[1].resumed, sid1, 'P2 should resume sid1 created by /context');
  assert.ok(claudeSpawns[1].prompt.includes('AGY_P0_QUESTION_7100'), `P2 must receive Antigravity P0 handoff: ${claudeSpawns[1].prompt}`);
  assert.ok(claudeSpawns[1].prompt.includes('AGY_R0_ANSWER_7100'), `P2 must receive Antigravity R0 handoff: ${claudeSpawns[1].prompt}`);
  assert.equal(
    claudeSpawns[1].prompt.includes('/context') || claudeSpawns[1].prompt.includes('CLAUDE_CONTEXT_CONTROL_REPLY_8811'),
    false,
    `pendingHandoffFor re-sent /context and its reply to sid1 that already ran them! Prompt:\n${claudeSpawns[1].prompt}`,
  );

  // Part 2: In-place steered turn while pendingHandoffContext is held on Codex stamps committedThreadId on intermediate turnMessages and lastSteerMsg.
  const codexLead = (await api('POST', '/api/leads', {
    name: 'Trigger 1A Codex InPlace Steer',
    provider: 'codex',
    workspace: workDir,
  })).json.lead;

  // Complete Turn 0 on thr-codex-1a so lastMessageCount = 2.
  await api('POST', `/api/leads/${codexLead.id}/message`, { text: 'CODEX_T0_BASE', mode: 'ACT' });
  await until(async () => codexTurns.length === 1 && (await api('GET', `/api/leads/${codexLead.id}`)).json.lead?.status === 'ready', { label: 'Codex T0 done' });

  // Force-steer an unstarted turn before turn/start completes so pendingHandoffContext is populated while thr-codex-1a remains active.
  holdForceSteerCodex = true;
  await api('POST', `/api/leads/${codexLead.id}/message`, { text: 'UNCOMMITTED_CODEX_PROMPT_9001', mode: 'ACT' });
  await until(() => codexTurns.length === 2, { label: 'Codex uncommitted turn started' });

  let steerableHit = false;
  holdForceSteerCodex = false;
  holdNextCodexSteerable = () => { steerableHit = true; };

  // Force-steer with non-allowlisted `/diff` so pendingHandoffContext stays pending (handoffDeferred = true), then steer in-place mid-turn!
  await api('POST', `/api/leads/${codexLead.id}/message`, { text: '/diff', busyAction: 'steer', mode: 'ACT' });
  await until(() => steerableHit, { label: 'Codex /diff turn/start reached' });
  await until(async () => {
    const l = (await api('GET', `/api/leads/${codexLead.id}`)).json.lead;
    const m = (l?.messages || []).find((row) => row.role === 'assistant' && row.streaming);
    return m && String(m.text || '').includes('PRE_STEER_OUT_') ? m : null;
  }, { label: 'visible pre-steer output streamed on deferred Codex turn' });

  const inPlaceSteer = await api('POST', `/api/leads/${codexLead.id}/message`, {
    text: 'IN_PLACE_STEER_ON_DEFERRED_9002',
    busyAction: 'steer',
    mode: 'ACT',
  });
  assert.equal(inPlaceSteer.status, 200);
  assert.equal(inPlaceSteer.json.delivery, 'steered');
  assert.notEqual(inPlaceSteer.json.forced, true, 'expected native in-place turn/steer');

  await until(async () => (await api('GET', `/api/leads/${codexLead.id}`)).json.lead?.status === 'ready', { label: 'in-place steered deferred turn completed' });

  // Now start another turn and force-steer over it so delta handoff slices [lastMessageCount..]; none of the already-committed in-place steer messages on thr-codex-1a may be duplicated!
  holdForceSteerCodex = true;
  await api('POST', `/api/leads/${codexLead.id}/message`, { text: 'SECOND_UNCOMMITTED_9003', mode: 'ACT' });
  await until(() => codexTurns.length === 4, { label: 'Codex T3 started' });
  holdForceSteerCodex = false;
  await api('POST', `/api/leads/${codexLead.id}/message`, { text: 'FINAL_CHECK_PROMPT_9004', busyAction: 'steer', mode: 'ACT' });
  await until(async () => codexTurns.length === 5 && (await api('GET', `/api/leads/${codexLead.id}`)).json.lead?.status === 'ready', { label: 'Codex T4 completed' });

  const finalCodexPrompt = codexTurns[4].text;
  assert.ok(finalCodexPrompt.includes('UNCOMMITTED_CODEX_PROMPT_9001'), `Expected uncommitted 9001 in delta handoff: ${finalCodexPrompt}`);
  assert.equal(
    finalCodexPrompt.includes('IN_PLACE_STEER_ON_DEFERRED_9002') || finalCodexPrompt.includes('PRE_STEER_OUT_3'),
    false,
    `In-place steer / intermediate turnMessages already committed to thr-codex-1a were duplicated in delta handoff:\n${finalCodexPrompt}`,
  );
});

test('Finding 1 Trigger 1B: Connect /sign-in and /form-completion on an already-caught-up savedConnectThread do not re-send full history', async (t) => {
  const dir = makeTempDir('th-u3-f1b-');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const tokenFile = path.join(dir, 'connect.token');
  fs.writeFileSync(tokenFile, 'f1b-token\n', { mode: 0o600 });
  const peerPair = 'pair-' + 'b'.repeat(32);

  const connectSubmits = [];
  const connectContracts = new Map();
  const broker = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      const body = raw ? JSON.parse(raw) : {};
      if (body.op === 'probe') {
        res.end(JSON.stringify({
          ok: true,
          value: {
            platform: 'linux',
            arch: 'x64',
            cliCapabilities: { claude: true },
            providerSeats: { claude: 'seat-1b' },
            resources: { cpuCount: 16, cpuBusyPercent: 8, totalMemBytes: 32 * GiB, availMemBytes: 24 * GiB, freeDiskBytes: 200 * GiB },
          },
        }));
        return;
      }
      res.end(JSON.stringify({
        ok: true,
        value: {
          computers: [{
            pairId: peerPair,
            computerId: 'device-connect-1b',
            name: 'Connect-Peer-1B',
            state: 'connected',
            status: 'online',
            folder: '/home/user/Work',
            platform: 'linux',
            allowWorkers: true,
            workAllowed: true,
            clis: ['claude'],
          }],
        },
      }));
    });
  });
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));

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
    remoteProbeIntervalMs: 80,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', healthy: true }),
    readResources: () => ({ availableBytes: 24 * GiB, totalBytes: 48 * GiB, load1m: 0.4, cores: 16, cpuBusyPercent: 10 }),
    directConnectWorkTransport: {
      async call(_pairId, method, args = {}) {
        if (method === 'submit') {
          const contract = structuredClone(args.contract || {});
          connectSubmits.push(contract);
          const cid = `fc_1b_${connectSubmits.length}`;
          const rec = {
            contractId: cid,
            status: 'completed',
            revision: 1,
            sessionId: 'sid-conn-0',
            execution: { sessionId: 'sid-conn-0', seatKey: 'seat-1b' },
            reportedOutcome: { items: [{ text: `CONN_1B_REPLY_${connectSubmits.length}` }] },
          };
          connectContracts.set(cid, rec);
          return rec;
        }
        return connectContracts.get(args.contractId) || { contractId: args.contractId, status: 'completed', revision: 1 };
      },
    },
    connectConfig: {
      workspaceId: 'ws-1b',
      workspaceIds: ['ws-1b'],
      brokerUrl: `http://127.0.0.1:${broker.address().port}/`,
      tokenFile,
    },
  });

  let hub = makeHub();
  let listen = await hub.listen();
  let token = readOperatorToken(dir);
  t.after(async () => {
    try { await hub?.close(); } catch {}
    broker.closeAllConnections?.();
    await new Promise((resolve) => broker.close(resolve));
    removeTempDir(dir);
  });

  const api = async (method, p, body) => {
    const r = await fetch(`${listen.url}${p}`, {
      method,
      headers: { 'content-type': 'application/json', origin: listen.url, authorization: `Bearer ${token}` },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, json: await r.json() };
  };

  await api('GET', '/api/computers/resources?refresh=1');
  await api('POST', '/api/workspaces', {
    action: 'upsert',
    id: 'ws-1b',
    name: '1B Workspace',
    path: workDir,
    computerId: 'local',
    computers: [{ computerId: 'local', allowWorkers: true }, { computerId: peerPair, allowWorkers: true }],
    folders: [{ computerId: 'local', path: workDir }, { computerId: peerPair, path: '/home/user/Work' }],
  });

  const lead = (await api('POST', '/api/leads', {
    name: 'Connect Caught-Up SignIn Lead',
    provider: 'claude',
    workspaceId: 'ws-1b',
    computerId: peerPair,
    workspace: '/home/user/Work',
  })).json.lead;

  // 1. Complete Turn 0 (P0 -> R0) on sid-conn-0 so savedConnectMsgCount === 2.
  await api('POST', `/api/leads/${lead.id}/message`, { text: 'CONN_P0_ALREADY_SEEN_5501', mode: 'ACT' });
  await until(async () => connectSubmits.length === 1 && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready', { label: 'Connect Turn 0 done' });

  // 2. Simulate pendingHandoffFrom + pendingHandoffContext pending while sid-conn-0 is already caught up (lastMessageCount = 2).
  await hub.close();
  hub = null;
  const disk = readHarnessState(dir);
  const dLead = disk.leads.find((l) => l.id === lead.id);
  dLead.pendingHandoffFrom = 'Claude Code';
  dLead.pendingHandoffContext = '[Context handoff from Claude Code]\nUSER: CONN_P0_ALREADY_SEEN_5501\nASSISTANT: CONN_1B_REPLY_1';
  fs.writeFileSync(path.join(dir, 'harness-state.json'), JSON.stringify(disk, null, 2));

  hub = makeHub();
  listen = await hub.listen();
  token = readOperatorToken(dir);
  await api('GET', '/api/computers/resources?refresh=1');

  // 3. Send /sign-in <task> on caught-up sid-conn-0.
  await api('POST', `/api/leads/${lead.id}/message`, { text: '/sign-in check dashboard billing', mode: 'ACT' });
  await until(async () => connectSubmits.length === 2 && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready', { label: 'Connect /sign-in done' });

  assert.equal(connectSubmits[1].session?.threadId, 'sid-conn-0');
  assert.equal(
    connectSubmits[1].objective.includes('USER: CONN_P0_ALREADY_SEEN_5501') || connectSubmits[1].objective.includes('[Context handoff from '),
    false,
    `Connect /sign-in on caught-up sid-conn-0 re-sent [Context handoff] with P0/R0 history:\n${connectSubmits[1].objective}`,
  );

  // 4. Also verify /form-completion <task> on caught-up sid-conn-0 with pendingHandoffFrom set.
  await hub.close();
  hub = null;
  const disk2 = readHarnessState(dir);
  const dLead2 = disk2.leads.find((l) => l.id === lead.id);
  dLead2.pendingHandoffFrom = 'Claude Code';
  dLead2.pendingHandoffContext = '[Context handoff from Claude Code]\nUSER: CONN_P0_ALREADY_SEEN_5501\nASSISTANT: CONN_1B_REPLY_1';
  fs.writeFileSync(path.join(dir, 'harness-state.json'), JSON.stringify(disk2, null, 2));

  hub = makeHub();
  listen = await hub.listen();
  token = readOperatorToken(dir);
  await api('GET', '/api/computers/resources?refresh=1');

  await api('POST', `/api/leads/${lead.id}/message`, { text: '/form-completion fill vendor tax form', mode: 'ACT' });
  await until(async () => connectSubmits.length === 3 && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready', { label: 'Connect /form-completion done' });

  assert.equal(connectSubmits[2].session?.threadId, 'sid-conn-0');
  assert.equal(
    connectSubmits[2].objective.includes('USER: CONN_P0_ALREADY_SEEN_5501') || connectSubmits[2].objective.includes('[Context handoff from '),
    false,
    `Connect /form-completion on caught-up sid-conn-0 re-sent [Context handoff] with P0/R0 history:\n${connectSubmits[2].objective}`,
  );
});

test('Finding 1 Trigger 1C: post-restart restartPreSessionSwitch consumes pendingHandoffFrom and advances lastMessageCount after pre-accept account switch or A->B->A vendor toggle', async (t) => {
  const dir = makeTempDir('th-u3-f1c-');
  const workDir = path.join(dir, 'work');
  const profA = path.join(dir, 'claude-prof-a');
  const profB = path.join(dir, 'claude-prof-b');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(profA, { recursive: true, mode: 0o700 });
  fs.mkdirSync(profB, { recursive: true, mode: 0o700 });

  let holdBeforeInit = false;
  const claudeSpawns = [];
  let sidCounter = 0;

  const makeHub = () => createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    tesiProfile: null,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: (bin) => ({ bin, installed: ['claude', 'agy'].includes(bin), healthy: true }),
    readResources: () => ({ availableBytes: 24 * GiB, totalBytes: 48 * GiB, load1m: 0.4, cores: 16, cpuBusyPercent: 10 }),
    spawnImpl: (_bin, args = [], opts = {}) => {
      const proc = makeFakeProc();
      let stdinBuf = '';
      const resumed = getFlagArg(args, '--resume');
      proc.stdin.on('data', (chunk) => {
        stdinBuf += chunk.toString('utf8');
        if (!stdinBuf.includes('\n')) return;
        const prompt = extractStdinPrompt(stdinBuf);
        claudeSpawns.push({ args: [...args], resumed, configDir: opts.env?.CLAUDE_CONFIG_DIR || null, prompt });
        if (holdBeforeInit) return;
        sidCounter += 1;
        const sid = resumed || `00000000-0000-4000-8000-000000001c0${sidCounter}`;
        const reply = `REPLY_1C_${sidCounter}`;
        proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: sid })}\n`);
        proc.stdout.write(`${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: reply }] } })}\n`);
        proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: reply })}\n`);
        proc.exitCode = 0;
        setImmediate(() => {
          proc.emit('exit', 0, null);
          proc.emit('close', 0, null);
        });
      });
      return proc;
    },
  });

  let hub = makeHub();
  let listen = await hub.listen();
  let token = readOperatorToken(dir);
  t.after(async () => {
    try { await hub?.close(); } catch {}
    removeTempDir(dir);
  });

  const api = async (method, p, body) => {
    const r = await fetch(`${listen.url}${p}`, {
      method,
      headers: { 'content-type': 'application/json', origin: listen.url, authorization: `Bearer ${token}` },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, json: await r.json() };
  };

  await api('POST', '/api/telogins', { action: 'update', id: 'acc-claude-local', profileDir: profA, enabled: true });
  await api('POST', '/api/telogins', { action: 'add', provider: 'claude', id: 'acc-claude-b', label: 'Claude B', profileDir: profB });

  // Create two leads: Lead 1 tests pre-accept account switch; Lead 2 tests pre-accept A -> B -> A vendor toggle.
  const leadAcc = (await api('POST', '/api/leads', {
    name: 'Pre-Accept Account Switch Lead',
    provider: 'claude',
    accountId: 'acc-claude-local',
    workspace: workDir,
  })).json.lead;
  const leadToggle = (await api('POST', '/api/leads', {
    name: 'Pre-Accept Vendor Toggle Lead',
    provider: 'claude',
    accountId: 'acc-claude-local',
    workspace: workDir,
  })).json.lead;

  // Complete Turn 0 (P0) on both leads, then switch/seed so Turn 1 consumes pendingHandoffContext.
  await api('POST', `/api/leads/${leadAcc.id}/message`, { text: 'ACC_P0_HISTORY_3101', mode: 'ACT' });
  await api('POST', `/api/leads/${leadToggle.id}/message`, { text: 'TOG_P0_HISTORY_3201', mode: 'ACT' });
  await until(async () => (
    (await api('GET', `/api/leads/${leadAcc.id}`)).json.lead?.status === 'ready'
    && (await api('GET', `/api/leads/${leadToggle.id}`)).json.lead?.status === 'ready'
  ), { label: 'P0 completed on both leads' });

  // Hold Turn 1 BEFORE turn_accepted (before init event).
  holdBeforeInit = true;
  const beforeT1Count = claudeSpawns.length;
  await api('POST', `/api/leads/${leadAcc.id}/message`, { text: 'ACC_T1_INFLIGHT_3102', mode: 'ACT' });
  await api('POST', `/api/leads/${leadToggle.id}/message`, { text: 'TOG_T1_INFLIGHT_3202', mode: 'ACT' });
  await until(() => claudeSpawns.length === beforeT1Count + 2, { label: 'both T1 turns spawned before init' });

  // Before turn_accepted:
  // (a) Switch accountId on leadAcc to acc-claude-b
  assert.equal((await api('PATCH', `/api/leads/${leadAcc.id}`, { accountId: 'acc-claude-b' })).status, 200);
  // (b) Toggle vendor claude -> antigravity -> claude on leadToggle
  assert.equal((await api('PATCH', `/api/leads/${leadToggle.id}`, { provider: 'antigravity' })).status, 200);
  assert.equal((await api('PATCH', `/api/leads/${leadToggle.id}`, { provider: 'claude', accountId: 'acc-claude-local' })).status, 200);

  // Restart hub so both T1 turns recover at attempt = 1 without turn.session!
  await hub.close();
  hub = null;
  holdBeforeInit = false;
  claudeSpawns.length = 0;

  hub = makeHub();
  listen = await hub.listen();
  token = readOperatorToken(dir);

  await until(async () => (
    claudeSpawns.length === 2
    && (await api('GET', `/api/leads/${leadAcc.id}`)).json.lead?.status === 'ready'
    && (await api('GET', `/api/leads/${leadToggle.id}`)).json.lead?.status === 'ready'
  ), { label: 'recovered T1 turns completed after restart' });

  // Verify T1 ran on fresh sessions with P0 + T1 once each.
  const recAccSpawn = claudeSpawns.find((s) => s.prompt.includes('ACC_T1_INFLIGHT_3102'));
  const recTogSpawn = claudeSpawns.find((s) => s.prompt.includes('TOG_T1_INFLIGHT_3202'));
  assert.ok(recAccSpawn && recAccSpawn.resumed === null);
  assert.ok(recTogSpawn && recTogSpawn.resumed === null);
  assert.equal((recAccSpawn.prompt.match(/ACC_P0_HISTORY_3101/g) || []).length, 1, `Expected ACC_P0 once in T1:\n${recAccSpawn.prompt}`);
  assert.equal((recAccSpawn.prompt.match(/ACC_T1_INFLIGHT_3102/g) || []).length, 1, `Expected ACC_T1 once in T1:\n${recAccSpawn.prompt}`);
  assert.equal((recTogSpawn.prompt.match(/TOG_P0_HISTORY_3201/g) || []).length, 1, `Expected TOG_P0 once in T1:\n${recTogSpawn.prompt}`);
  assert.equal((recTogSpawn.prompt.match(/TOG_T1_INFLIGHT_3202/g) || []).length, 1, `Expected TOG_T1 once in T1:\n${recTogSpawn.prompt}`);

  // Send Turn 2 (T2) on both leads: must resume sid2 cleanly WITHOUT re-injecting P0 or T1!
  claudeSpawns.length = 0;
  await api('POST', `/api/leads/${leadAcc.id}/message`, { text: 'ACC_T2_CLEAN_3103', mode: 'ACT' });
  await api('POST', `/api/leads/${leadToggle.id}/message`, { text: 'TOG_T2_CLEAN_3203', mode: 'ACT' });
  await until(async () => (
    claudeSpawns.length === 2
    && (await api('GET', `/api/leads/${leadAcc.id}`)).json.lead?.status === 'ready'
    && (await api('GET', `/api/leads/${leadToggle.id}`)).json.lead?.status === 'ready'
  ), { label: 'T2 completed on both leads' });

  const t2Acc = claudeSpawns.find((s) => s.prompt.includes('ACC_T2_CLEAN_3103'));
  const t2Tog = claudeSpawns.find((s) => s.prompt.includes('TOG_T2_CLEAN_3203'));
  assert.ok(t2Acc?.resumed, 'T2 after account switch recovery should resume sid2');
  assert.ok(t2Tog?.resumed, 'T2 after A->B->A vendor toggle recovery should resume sid2');
  assert.equal(
    t2Acc.prompt.includes('ACC_P0_HISTORY_3101') || t2Acc.prompt.includes('ACC_T1_INFLIGHT_3102') || t2Acc.prompt.includes('[Context handoff from '),
    false,
    `T2 after pre-accept account switch re-sent P0/T1 to sid2:\n${t2Acc.prompt}`,
  );
  assert.equal(
    t2Tog.prompt.includes('TOG_P0_HISTORY_3201') || t2Tog.prompt.includes('TOG_T1_INFLIGHT_3202') || t2Tog.prompt.includes('[Context handoff from '),
    false,
    `T2 after pre-accept A->B->A vendor toggle re-sent P0/T1 to sid2:\n${t2Tog.prompt}`,
  );
});

test('Finding 2 Trigger 2A: Connect cross-vendor fallback (isFallback) preserves full prior conversation history on non-slash turns', async (t) => {
  const dir = makeTempDir('th-u3-f2a-');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const tokenFile = path.join(dir, 'connect.token');
  fs.writeFileSync(tokenFile, 'f2a-token\n', { mode: 0o600 });
  const peerPair = 'pair-' + '2'.repeat(32);

  let claudeQuotaExhausted = false;
  const connectSubmits = [];
  const connectContracts = new Map();

  const broker = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      const body = raw ? JSON.parse(raw) : {};
      if (body.op === 'probe') {
        res.end(JSON.stringify({
          ok: true,
          value: {
            platform: 'linux',
            arch: 'x64',
            cliCapabilities: { claude: true, codex: true },
            providerSeats: { claude: 'seat-claude-2a', codex: 'seat-codex-2a' },
            resources: { cpuCount: 16, cpuBusyPercent: 8, totalMemBytes: 32 * GiB, availMemBytes: 24 * GiB, freeDiskBytes: 200 * GiB },
          },
        }));
        return;
      }
      res.end(JSON.stringify({
        ok: true,
        value: {
          computers: [{
            pairId: peerPair,
            computerId: 'device-connect-2a',
            name: 'Connect-Peer-2A',
            state: 'connected',
            status: 'online',
            folder: '/home/user/Work',
            platform: 'linux',
            allowWorkers: true,
            workAllowed: true,
            clis: ['claude', 'codex'],
          }],
        },
      }));
    });
  });
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));

  const hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    tesiProfile: null,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    remoteKnowledgePolicy: 'notice',
    remoteProbeIntervalMs: 80,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: (bin) => ({ bin, installed: ['claude', 'codex'].includes(bin), healthy: true }),
    readResources: () => ({ availableBytes: 24 * GiB, totalBytes: 48 * GiB, load1m: 0.4, cores: 16, cpuBusyPercent: 10 }),
    directConnectWorkTransport: {
      async call(_pairId, method, args = {}) {
        if (method === 'submit') {
          const contract = structuredClone(args.contract || {});
          connectSubmits.push(contract);
          if (contract.provider === 'claude' && claudeQuotaExhausted) {
            return {
              ok: false,
              code: 'PROVIDER_QUOTA_EXHAUSTED',
              error: 'PROVIDER_QUOTA_EXHAUSTED',
              message: 'PROVIDER_QUOTA_EXHAUSTED: 5h usage limit reached',
            };
          }
          const cid = `fc_2a_${connectSubmits.length}`;
          const sid = contract.provider === 'claude' ? 'remote-sid-claude-1' : 'remote-sid-codex-1';
          const rec = {
            contractId: cid,
            status: 'completed',
            revision: 1,
            sessionId: sid,
            execution: { sessionId: sid, seatKey: `seat-${contract.provider}-2a` },
            reportedOutcome: { items: [{ text: `CONN_2A_REPLY_${contract.provider.toUpperCase()}_${connectSubmits.length}` }] },
          };
          connectContracts.set(cid, rec);
          return rec;
        }
        return connectContracts.get(args.contractId) || { contractId: args.contractId, status: 'completed', revision: 1 };
      },
    },
    connectConfig: {
      workspaceId: 'ws-2a',
      workspaceIds: ['ws-2a'],
      brokerUrl: `http://127.0.0.1:${broker.address().port}/`,
      tokenFile,
    },
  });

  const listen = await hub.listen();
  const token = readOperatorToken(dir);
  t.after(async () => {
    await hub.close();
    broker.closeAllConnections?.();
    await new Promise((resolve) => broker.close(resolve));
    removeTempDir(dir);
  });

  const api = async (method, p, body) => {
    const r = await fetch(`${listen.url}${p}`, {
      method,
      headers: { 'content-type': 'application/json', origin: listen.url, authorization: `Bearer ${token}` },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, json: await r.json() };
  };

  await api('GET', '/api/computers/resources?refresh=1');
  await api('POST', '/api/workspaces', {
    action: 'upsert',
    id: 'ws-2a',
    name: '2A Workspace',
    path: workDir,
    computerId: 'local',
    computers: [{ computerId: 'local', allowWorkers: true }, { computerId: peerPair, allowWorkers: true }],
    folders: [{ computerId: 'local', path: workDir }, { computerId: peerPair, path: '/home/user/Work' }],
  });

  const lead = (await api('POST', '/api/leads', {
    name: 'Connect Fallback Lead',
    provider: 'claude',
    workspaceId: 'ws-2a',
    computerId: peerPair,
    workspace: '/home/user/Work',
  })).json.lead;

  // 1. Complete Turn 0 (P0 -> R0) on Claude so savedConnectThread = 'remote-sid-claude-1' and savedConnectMsgCount = 2.
  await api('POST', `/api/leads/${lead.id}/message`, { text: 'CONN_2A_P0_PRIOR_CONTEXT_6101', mode: 'ACT' });
  await until(async () => connectSubmits.length === 1 && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready', { label: 'Connect 2A Turn 0 done' });

  // 2. Exhaust Claude on Connect so Turn 1 (normal prompt P1) fails over to Codex (session: null).
  claudeQuotaExhausted = true;
  await api('POST', `/api/leads/${lead.id}/message`, { text: 'CONN_2A_P1_NORMAL_PROMPT_6102', mode: 'ACT' });
  await until(async () => connectSubmits.length >= 3 && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready', { label: 'Connect 2A Turn 1 fallback done' });

  const codexFallbackSubmit = connectSubmits.find((c) => c.provider === 'codex');
  assert.ok(codexFallbackSubmit, `Expected fallback submit to codex; got providers: ${connectSubmits.map((c) => c.provider).join(',')}`);
  assert.equal(codexFallbackSubmit.session ?? null, null, 'Fallback provider must start a fresh session');
  assert.ok(
    codexFallbackSubmit.objective.includes('CONN_2A_P0_PRIOR_CONTEXT_6101')
      && codexFallbackSubmit.objective.includes('CONN_2A_REPLY_CLAUDE_1'),
    `Connect cross-vendor fallback to Codex dropped P0 -> R0 conversation history on non-slash turn!\nObjective:\n${codexFallbackSubmit.objective}`,
  );
  assert.ok(codexFallbackSubmit.objective.includes('CONN_2A_P1_NORMAL_PROMPT_6102'));
});

test('Finding 2 Trigger 2B: PATCH /api/leads/:id/queue/:queueId editing a recovered queue item preserves consumedHandoffContext and superseded prompts', async (t) => {
  const dir = makeTempDir('th-u3-f2b-');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });

  let cpuBusy = 10;
  let holdBeforeAccept = true;
  const agySpawns = [];

  const makeHub = () => createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    tesiProfile: null,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    resourceCheckIntervalMs: 40,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'agy', healthy: true }),
    readResources: () => ({ availableBytes: cpuBusy > 60 ? GiB : 24 * GiB, totalBytes: 48 * GiB, load1m: 0.4, cores: 16, cpuBusyPercent: cpuBusy }),
    spawnImpl: (_bin, args = []) => {
      const proc = makeFakeProc();
      let stdinBuf = '';
      const resumed = getFlagArg(args, '--resume');
      proc.stdin.on('data', (chunk) => {
        stdinBuf += chunk.toString('utf8');
        if (!stdinBuf.includes('\n')) return;
        const prompt = extractStdinPrompt(stdinBuf);
        agySpawns.push({ args: [...args], resumed, prompt });
        if (holdBeforeAccept) return;
        const sid = resumed || `agy-2b-sid-${agySpawns.length}`;
        const reply = `AGY_2B_DONE_${agySpawns.length}`;
        proc.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: sid, init: { model: 'gemini-4-neon' } })}\n`);
        proc.stdout.write(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: reply } })}\n`);
        proc.exitCode = 0;
        setImmediate(() => {
          proc.emit('exit', 0, null);
          proc.emit('close', 0, null);
        });
      });
      return proc;
    },
  });

  let hub = makeHub();
  let listen = await hub.listen();
  let token = readOperatorToken(dir);
  t.after(async () => {
    try { await hub?.close(); } catch {}
    removeTempDir(dir);
  });

  const api = async (method, p, body) => {
    const r = await fetch(`${listen.url}${p}`, {
      method,
      headers: { 'content-type': 'application/json', origin: listen.url, authorization: `Bearer ${token}` },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, json: await r.json() };
  };

  await api('POST', '/api/settings', { maxCpuPercent: 60 });
  const lead = (await api('POST', '/api/leads', {
    name: 'Queue Edit Recovery Lead',
    provider: 'antigravity',
    workspace: workDir,
  })).json.lead;

  // 1. Start P_sup, then force-steer T1 before turn_accepted so T1 consumes P_sup into T1.effectivePrompt and T1.consumedHandoffContext.
  await api('POST', `/api/leads/${lead.id}/message`, { text: 'SUPERSEDED_PROMPT_PSUP_4401', mode: 'ACT' });
  await until(() => agySpawns.length === 1, { label: 'P_sup spawned' });

  await api('POST', `/api/leads/${lead.id}/message`, { text: 'ORIGINAL_T1_BEFORE_EDIT_4402', busyAction: 'steer', mode: 'ACT' });
  await until(() => agySpawns.length === 2, { label: 'T1 spawned with consumed handoff' });

  // 2. Restart hub with CPU > 60% so T1 recovers into lead.queue (attempt = 1) and stays queued.
  await hub.close();
  hub = null;
  cpuBusy = 95;
  agySpawns.length = 0;

  hub = makeHub();
  listen = await hub.listen();
  token = readOperatorToken(dir);

  const queuedItem = await until(() => {
    const persisted = readHarnessState(dir);
    const persistedLead = persisted.leads.find((l) => l.id === lead.id);
    return persistedLead?.queue?.[0] || null;
  }, { label: 'recovered T1 persisted in queue while CPU busy' });

  // 3. Edit T1's text via PATCH /api/leads/:id/queue/:queueId (deletes edited.effectivePrompt).
  const editRes = await api('PATCH', `/api/leads/${lead.id}/queue/${queuedItem.id}`, {
    text: 'EDITED_T1_AFTER_PATCH_4403',
  });
  assert.equal(editRes.status, 200);

  // 4. Drop CPU so edited T1 drains and runs on a fresh session.
  holdBeforeAccept = false;
  cpuBusy = 15;
  await until(async () => agySpawns.length === 1 && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready', { label: 'edited T1 drained and completed' });

  const drainedPrompt = agySpawns[0].prompt;
  assert.ok(drainedPrompt.includes('EDITED_T1_AFTER_PATCH_4403'), `Expected edited prompt text: ${drainedPrompt}`);
  assert.ok(
    drainedPrompt.includes('SUPERSEDED_PROMPT_PSUP_4401'),
    `PATCH /api/leads/:id/queue/:id dropped consumedHandoffContext (SUPERSEDED_PROMPT_PSUP_4401 lost)!\nPrompt:\n${drainedPrompt}`,
  );
});

test('Finding 5 Trigger 5A: handleLeadGoalCommand rollback restores subscription-parked wait user prompts and post-restart recovery prompts removed by forceSteerLeadMessage', async (t) => {
  const dir = makeTempDir('th-u3-f5a-');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });

  let cpuBusy = 10;
  let failWithAuthOnce = false;
  let holdRecoverySpawn = false;
  let spawnedRec = 0;

  const makeHub = () => createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    tesiProfile: null,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    duplicateCommandWindowMs: 0,
    resourceCheckIntervalMs: 60_000,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', healthy: true }),
    readResources: () => ({ availableBytes: cpuBusy > 60 ? GiB : 24 * GiB, totalBytes: 48 * GiB, load1m: 0.4, cores: 16, cpuBusyPercent: cpuBusy }),
    spawnImpl: () => {
      const proc = makeFakeProc();
      let rawIn = '';
      proc.stdin.on('data', (chunk) => {
        rawIn += chunk.toString('utf8');
        if (!rawIn.includes('\n')) return;
        if (failWithAuthOnce) {
          failWithAuthOnce = false;
          proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'error', is_error: true, result: 'Not logged in · Please run /login' })}\n`);
          proc.exitCode = 1;
          setImmediate(() => { proc.emit('exit', 1, null); proc.emit('close', 1, null); });
          return;
        }
        if (holdRecoverySpawn) {
          spawnedRec += 1;
          return;
        }
      });
      return proc;
    },
  });

  let activeHub = makeHub();
  let liveStateRef = null;
  let throwOnDrainSave = false;
  const wrapSave = (h) => {
    const orig = h.store.saveSync.bind(h.store);
    h.store.saveSync = (st, opts) => {
      liveStateRef = st;
      if (throwOnDrainSave && st && st.leads?.some((l) => Boolean(l?.inflight?.opts?.goalTurn))) {
        throwOnDrainSave = false;
        cpuBusy = 95;
        throw new Error('Simulated async storage failure during goal drain');
      }
      return orig(st, opts);
    };
  };
  wrapSave(activeHub);

  let listen = await activeHub.listen();
  let token = readOperatorToken(dir);
  t.after(async () => {
    try { await activeHub?.close(); } catch {}
    removeTempDir(dir);
  });

  const api = async (method, p, body) => {
    const r = await fetch(`${listen.url}${p}`, {
      method,
      headers: { 'content-type': 'application/json', origin: listen.url, authorization: `Bearer ${token}` },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, json };
  };

  await api('POST', '/api/settings', { maxCpuPercent: 60 });
  const leadWait = (await api('POST', '/api/leads', {
    name: 'Parked Wait Rollback Lead',
    provider: 'claude',
    workspace: workDir,
  })).json.lead;
  const leadRec = (await api('POST', '/api/leads', {
    name: 'Recovery Prompt Rollback Lead',
    provider: 'claude',
    workspace: workDir,
  })).json.lead;

  // 1. Start in-flight user prompt P on leadRec and restart the hub with CPU = 95 so P recovers into leadRec.queue with resumeFromMessageId!
  holdRecoverySpawn = true;
  await api('POST', `/api/leads/${leadRec.id}/message`, { text: 'RECOVERED_USER_PROMPT_P_5522', mode: 'ACT' });
  await until(() => spawnedRec === 1, { label: 'P spawned before restart' });

  await activeHub.close();
  activeHub = null;
  cpuBusy = 95;
  holdRecoverySpawn = false;

  const hub2 = makeHub();
  wrapSave(hub2);
  activeHub = hub2;
  listen = await hub2.listen();
  token = readOperatorToken(dir);

  const recBefore = readHarnessState(dir).leads.find((l) => l.id === leadRec.id);
  assert.equal(recBefore.queue?.length, 1);
  assert.ok(recBefore.queue[0].resumeFromMessageId);
  const recMsgId = recBefore.queue[0].resumeFromMessageId;

  // (a) Test P (`supersededRecoveryItems`): forceSteerLeadMessage bypasses maxCpuPercent (forceSteer: true) so `/goal` stages and hits throwOnDrainSave!
  throwOnDrainSave = true;
  const failRecRes = await api('POST', `/api/leads/${leadRec.id}/goal`, {
    command: '/goal Failing goal over recovery turn',
    busyAction: 'steer',
    mode: 'ACT',
  });
  assert.equal(failRecRes.status >= 500, true, `Expected failing /goal HTTP 5xx, got ${failRecRes.status}`);

  const memRecLead = liveStateRef.leads.find((l) => l.id === leadRec.id);
  assert.equal(memRecLead.goal ?? null, null, 'Failed /goal must revert leadRec.goal to null');
  assert.equal(
    (memRecLead.queue || []).some((q) => q.text === 'RECOVERED_USER_PROMPT_P_5522' && q.resumeFromMessageId === recMsgId),
    true,
    `Rollback dropped post-restart recovery prompt P from lead.queue: ${JSON.stringify(memRecLead.queue)}`,
  );
  const restoredRecMsg = memRecLead.messages.find((m) => m.id === recMsgId);
  assert.equal(
    String(restoredRecMsg?.text || '').includes('Queued to continue once.'),
    true,
    `Recovery message text was not restored after rollback: ${restoredRecMsg?.text}`,
  );
  assert.equal(Boolean(memRecLead.pendingHandoffContext), false);

  // (b) Test U (`supersededWaitItems`): clear leadRec queue, lower CPU to 10, park a real user prompt U on leadWait, then trigger failing `/goal` steer!
  await api('POST', `/api/leads/${leadRec.id}/queue/clear`, {});
  cpuBusy = 10;
  failWithAuthOnce = true;
  hub2.teloginsStore.markAccountNeedsSignIn('acc-claude-local');
  await api('POST', `/api/leads/${leadWait.id}/message`, { text: 'PARKED_USER_PROMPT_U_5511', mode: 'ACT' });
  const parkedBefore = await until(async () => {
    const l = (await api('GET', `/api/leads/${leadWait.id}`)).json.lead;
    return l?.status === 'ready' && l?.parkedTurns?.length === 1 ? l : null;
  }, { label: 'U parked on subscription wait' });
  const parkedReplyId = parkedBefore.parkedTurns[0].replyId;
  const parkedWorkerId = parkedBefore.parkedTurns[0].workerId;

  await api('POST', '/api/telogins', { action: 'update', id: 'acc-claude-local', enabled: true });
  throwOnDrainSave = true;
  const failWaitRes = await api('POST', `/api/leads/${leadWait.id}/goal`, {
    command: '/goal Failing goal over parked wait turn',
    busyAction: 'steer',
    mode: 'ACT',
  });
  assert.equal(failWaitRes.status >= 500, true, `Expected failing /goal HTTP 5xx, got ${failWaitRes.status}`);

  const memWaitLead = liveStateRef.leads.find((l) => l.id === leadWait.id);
  assert.equal(memWaitLead.goal ?? null, null, 'Failed /goal must revert lead.goal to null');
  assert.equal(
    (memWaitLead.queue || []).some((q) => q.text === 'PARKED_USER_PROMPT_U_5511' && Boolean(q.wait)),
    true,
    `Rollback dropped subscription-parked user prompt U from lead.queue: ${JSON.stringify(memWaitLead.queue)}`,
  );
  const restoredWaitMsg = memWaitLead.messages.find((m) => m.id === parkedReplyId);
  const restoredWaitWorker = memWaitLead.workers.find((w) => w.id === parkedWorkerId);
  assert.equal(restoredWaitMsg?.contract?.status, 'waiting-for-reset', `Parked message contract remained interrupted after rollback: ${JSON.stringify(restoredWaitMsg)}`);
  assert.equal(String(restoredWaitMsg?.text || '').includes('Superseded by newer steer.'), false);
  assert.equal(restoredWaitWorker?.status, 'waiting-for-reset', `Parked worker remained interrupted after rollback: ${JSON.stringify(restoredWaitWorker)}`);
  assert.equal(Boolean(memWaitLead.pendingHandoffContext), false, `Rollback left stale pendingHandoffContext duplicating restored wait turn: ${memWaitLead.pendingHandoffContext}`);

  await hub2.close();
  activeHub = null;
});

test('Finding 5 Trigger 5B: concurrent /goal dispatches that both fail across driver teardown leave neither failed goal nor failed queue item behind', async (t) => {
  const dir = makeTempDir('th-u3-f5b-');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });

  let spawnedCount = 0;
  let notifyKilling = null;
  const killingStarted = new Promise((resolve) => { notifyKilling = resolve; });

  const hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    tesiProfile: null,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    duplicateCommandWindowMs: 0,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', healthy: true }),
    readResources: () => ({ availableBytes: 24 * GiB, totalBytes: 48 * GiB, load1m: 0.4, cores: 16, cpuBusyPercent: 10 }),
    spawnImpl: () => {
      spawnedCount += 1;
      return makeFakeProc({
        killDelayMs: 220,
        onKill: () => notifyKilling?.(),
      });
    },
  });

  let liveStateRef = null;
  let failGoalDrainSaves = false;
  const origSaveSync = hub.store.saveSync.bind(hub.store);
  hub.store.saveSync = (st, opts) => {
    liveStateRef = st;
    if (failGoalDrainSaves && st && st.leads?.some((l) => Boolean(l?.inflight?.opts?.goalTurn))) {
      throw new Error('Simulated storage failure during concurrent goal drain');
    }
    return origSaveSync(st, opts);
  };

  const { url } = await hub.listen();
  let closed = false;
  t.after(async () => {
    if (!closed) {
      try { await hub.close(); } catch {}
    }
    removeTempDir(dir);
  });

  const lead = (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Concurrent Goal Failure Lead', provider: 'claude', workspace: workDir }),
  })).json()).lead;

  // Start an active turn on lead so both /goal steers suspend awaiting closeLeadDriver (220ms).
  await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'ACTIVE_TURN_BEFORE_CONCURRENT_GOALS', mode: 'ACT' }),
  });
  await until(() => spawnedCount === 1, { label: 'initial CLI turn spawned' });

  // Call #1: /goal FailedGoalOne
  const goal1Promise = fetch(`${url}/api/leads/${lead.id}/goal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ command: '/goal FailedGoalOne', busyAction: 'steer', mode: 'ACT' }),
  });

  await killingStarted;

  // Call #2 during driver teardown: /goal FailedGoalTwo (strips item1, sets goal2, awaits closeLeadDriver)
  const goal2Promise = fetch(`${url}/api/leads/${lead.id}/goal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ command: '/goal FailedGoalTwo', busyAction: 'steer', mode: 'ACT' }),
  });

  // Ensure Call #2 has entered handleLeadGoalCommand and recorded goal2 before driver teardown finishes.
  await until(() => {
    const l = liveStateRef?.leads?.find((row) => row.id === lead.id);
    return l?.goal?.objective === 'FailedGoalTwo';
  }, { label: 'Call #2 set goal2 while awaiting teardown' });

  failGoalDrainSaves = true;
  const [res1, res2] = await Promise.all([goal1Promise, goal2Promise]);
  assert.equal(res1.status >= 500, true, `Expected Call #1 HTTP 5xx, got ${res1.status}`);
  assert.equal(res2.status >= 500, true, `Expected Call #2 HTTP 5xx, got ${res2.status}`);

  const memLead = liveStateRef.leads.find((l) => l.id === lead.id);
  assert.equal(
    memLead.goal ?? null,
    null,
    `Concurrent failed /goal dispatches left uncommitted goal active in memory: ${JSON.stringify(memLead.goal)}`,
  );
  assert.deepEqual(
    (memLead.queue || []).map((q) => q.text),
    [],
    `Concurrent failed /goal dispatches left failed goal item in memory queue: ${JSON.stringify(memLead.queue)}`,
  );

  closed = true;
  await hub.close();

  const diskAfter = readHarnessState(dir);
  const diskLead = diskAfter.leads.find((l) => l.id === lead.id);
  assert.equal(
    diskLead.goal ?? null,
    null,
    `Concurrent failed /goal dispatches left uncommitted goal on disk: ${JSON.stringify(diskLead.goal)}`,
  );
  assert.deepEqual(
    (diskLead.queue || []).map((q) => q.text),
    [],
    `Concurrent failed /goal dispatches left failed goal item on disk queue: ${JSON.stringify(diskLead.queue)}`,
  );
});
