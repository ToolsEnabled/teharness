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
import { reconcileRestart } from '../server/lib/restart-recovery.mjs';
import { findUncommittedSessionStartIndex } from '../server/lib/conversation-handoff.mjs';
import { readOperatorToken } from '../server/lib/operator-auth.mjs';
import { matchesStateFile, readHarnessState } from './fixture-state-path.mjs';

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

function makeFakeProc() {
  return Object.assign(new EventEmitter(), {
    pid: Math.floor(20_000 + Math.random() * 40_000),
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    kill() {
      if (this.exitCode !== null) return true;
      this.exitCode = 0;
      setImmediate(() => {
        this.emit('exit', 0, null);
        this.emit('close', 0, null);
      });
      return true;
    },
  });
}

test('Finding 1 Trigger 1A: mid-turn live steer and /stop after turn_accepted across Claude, Antigravity, Codex, and Grok (holding session/prompt, not session/load) preserve uncommitted prompt and watermark', async (t) => {
  const dir = makeTempDir('th-u-f1a-');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });

  let localCpu = 12;
  let holdAfterAccepted = false;
  const claudeTurns = [];
  const agyTurns = [];
  const codexTurns = [];
  const grokTurns = [];

  const claudeSess0 = '00000000-0000-4000-8000-000000001101';
  const agyConv0 = '00000000-0000-4000-8000-000000001202';
  const codexThr0 = 'thr-codex-00001303';
  const grokSess0 = 'grok-sess-00001404';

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
    detectCliOnPath: (bin) => ({ bin, installed: ['claude', 'agy', 'codex', 'grok'].includes(bin), healthy: true }),
    readResources: () => ({
      availableBytes: 24 * GiB,
      totalBytes: 48 * GiB,
      load1m: localCpu > 60 ? 30.0 : 0.5,
      cores: 16,
      cpuBusyPercent: localCpu,
    }),
    spawnImpl: (cmd, args) => {
      const proc = makeFakeProc();
      let buf = '';
      let codexResumedTid = null;
      let grokLoadedSid = null;
      proc.stdin.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let msg = null;
          try { msg = JSON.parse(line); } catch {}

          if (String(cmd).includes('claude')) {
            const prompt = extractStdinPrompt(line);
            const resumed = getFlagArg(args, '--resume');
            const idx = claudeTurns.length;
            claudeTurns.push({ idx, resumed, prompt });
            // Always emit system.init (turn_accepted) immediately at CLI startup!
            proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: claudeSess0 })}\n`);
            if (holdAfterAccepted) return;
            const replyText = prompt.includes('CLAUDE_STEER_2')
              ? `CLAUDE_DONE_${idx}`
              : `CLAUDE_REPLY_${idx}`;
            proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: claudeSess0, result: replyText })}\n`);
            proc.exitCode = 0;
            setImmediate(() => {
              proc.emit('exit', 0, null);
              proc.emit('close', 0, null);
            });
          } else if (String(cmd).includes('agy')) {
            const prompt = extractStdinPrompt(line);
            const resumed = getFlagArg(args, '--conversation') || getFlagArg(args, '--resume');
            const idx = agyTurns.length;
            agyTurns.push({ idx, resumed, prompt });
            // Always emit init (turn_accepted) immediately at CLI startup!
            proc.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: agyConv0, init: { model: 'gemini-4-neon' } })}\n`);
            if (holdAfterAccepted) return;
            proc.stdout.write(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: `AGY_REPLY_${idx}` } })}\n`);
            proc.exitCode = 0;
            setImmediate(() => {
              proc.emit('exit', 0, null);
              proc.emit('close', 0, null);
            });
          } else if (String(cmd).includes('codex') && msg) {
            if (msg.method === 'initialize') {
              proc.stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
            } else if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
              codexResumedTid = msg.params?.threadId || null;
              proc.stdout.write(`${JSON.stringify({ id: msg.id, result: { thread: { id: codexThr0 } } })}\n`);
            } else if (msg.method === 'turn/start') {
              const prompt = extractStdinPrompt(line);
              const idx = codexTurns.length;
              const turnId = `codex-turn-${idx}`;
              codexTurns.push({ idx, resumed: codexResumedTid, prompt });
              proc.stdout.write(`${JSON.stringify({ id: msg.id, result: { turn: { id: turnId } } })}\n`);
              proc.stdout.write(`${JSON.stringify({ method: 'turn/started', params: { threadId: codexThr0, turn: { id: turnId, status: 'inProgress' } } })}\n`);
              if (holdAfterAccepted) return;
              proc.stdout.write(`${JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: codexThr0, turnId, itemId: `item-${idx}`, delta: `CODEX_REPLY_${idx}` } })}\n`);
              proc.stdout.write(`${JSON.stringify({ method: 'turn/completed', params: { threadId: codexThr0, turn: { id: turnId, status: 'completed' } } })}\n`);
            } else if (msg.method === 'turn/steer') {
              // Reject native RPC steer so Codex falls back to forceSteerLeadMessage after turn_accepted!
              proc.stdout.write(`${JSON.stringify({ id: msg.id, error: { code: -32600, message: 'turn cannot be steered while waiting on upstream' } })}\n`);
            }
          } else if (String(cmd).includes('grok') && msg?.jsonrpc === '2.0') {
            if (msg.method === 'initialize') {
              proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })}\n`);
            } else if (msg.method === 'session/new' || msg.method === 'session/load') {
              // IMPORTANT: Never hold session/load! Respond immediately so engine-drivers.mjs:1321 emits turn_accepted!
              grokLoadedSid = msg.params?.sessionId || null;
              const sid = grokLoadedSid || grokSess0;
              proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid } })}\n`);
            } else if (msg.method === '_x.ai/interject') {
              proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } })}\n`);
            } else if (msg.method === 'session/prompt') {
              const prompt = extractStdinPrompt(line);
              const idx = grokTurns.length;
              grokTurns.push({ idx, resumed: grokLoadedSid, prompt });
              // Hold on session/prompt (AFTER session/load already emitted turn_accepted)!
              if (holdAfterAccepted) return;
              const replyText = prompt.includes('finish grok restart task')
                ? `GROK_GOAL_OK_${idx}\n<!-- GOAL_COMPLETE -->`
                : `GROK_REPLY_${idx}`;
              proc.stdout.write(`${JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/update',
                params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: replyText } } },
              })}\n`);
              proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })}\n`);
              proc.exitCode = 0;
              setImmediate(() => {
                proc.emit('exit', 0, null);
                proc.emit('close', 0, null);
              });
            }
          }
        }
      });
      return proc;
    },
  });

  let hub = makeHub();
  let { url } = await hub.listen();
  t.after(async () => {
    try { await hub?.close(); } catch {}
    removeTempDir(dir);
  });

  await fetch(`${url}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ maxCpuPercent: 60 }),
  });

  const createLead = async (name, provider) => (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, provider, workspace: workDir }),
  })).json()).lead;

  const claudeLead = await createLead('Claude F1A', 'claude');
  const agyLead = await createLead('Agy F1A', 'antigravity');
  const codexLead = await createLead('Codex F1A', 'codex');
  const grokLead = await createLead('Grok F1A', 'grok');
  const grokRestartLead = await createLead('Grok Restart F1A', 'grok');
  const stopLead = await createLead('Stop Watermark F1A', 'antigravity');

  const turn0Counts = new Map();
  for (const [lead, sid] of [
    [claudeLead, claudeSess0],
    [agyLead, agyConv0],
    [codexLead, codexThr0],
    [grokLead, grokSess0],
    [grokRestartLead, grokSess0],
    [stopLead, agyConv0],
  ]) {
    const res = await fetch(`${url}/api/leads/${lead.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: `TURN0_${lead.name}`, mode: 'ACT' }),
    });
    assert.equal(res.status, 200);
    const done0 = await until(async () => {
      const l = (await (await fetch(`${url}/api/leads/${lead.id}`)).json()).lead;
      return l?.status === 'ready' && l?.cliSession?.threadId === sid ? l : null;
    }, { label: `${lead.name} Turn 0 completion` });
    assert.equal(done0.cliSession.lastMessageCount, done0.messages.length);
    turn0Counts.set(lead.id, done0.messages.length);
  }

  // Send Turn 1 on all leads; every fake CLI emits turn_accepted and then holds before model output.
  holdAfterAccepted = true;
  for (const [lead, prompt1] of [
    [claudeLead, 'LOST_LIVE_CLAUDE_P1'],
    [agyLead, 'LOST_LIVE_AGY_P1'],
    [codexLead, 'LOST_LIVE_CODEX_P1'],
    [grokLead, 'LOST_LIVE_GROK_P1'],
    [grokRestartLead, 'LOST_RESTART_GROK_SESSION_PROMPT_P1'],
    [stopLead, 'STOPPED_AFTER_ACCEPTED_P1'],
  ]) {
    await fetch(`${url}/api/leads/${lead.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: prompt1, mode: 'ACT' }),
    });
  }

  await until(() =>
    claudeTurns.length === 2
    && agyTurns.length === 4
    && codexTurns.length === 2
    && grokTurns.length === 4,
  { label: 'all Turn 1 runs emitted turn_accepted and held at prompt' });
  // Allow turn_accepted handlers to flush state.
  await sleep(50);

  // Verify watermark did NOT advance past turn0Count on turn_accepted before turn_completed!
  const midTurnClaude = (await (await fetch(`${url}/api/leads/${claudeLead.id}`)).json()).lead;
  assert.equal(midTurnClaude.cliSession.lastMessageCount, turn0Counts.get(claudeLead.id), 'turn_accepted must not advance lastMessageCount before completion');

  // Verify /stop after turn_accepted leaves lastMessageCount at turn0Count.
  const stopRes = await fetch(`${url}/api/leads/${stopLead.id}/interrupt`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ reason: 'Operator /stop after turn_accepted' }),
  });
  assert.equal(stopRes.status, 200);
  const afterStop = (await (await fetch(`${url}/api/leads/${stopLead.id}`)).json()).lead;
  assert.equal(afterStop.cliSession.lastMessageCount, turn0Counts.get(stopLead.id), '/stop after turn_accepted must keep lastMessageCount at Turn 0 count');

  // Now release holdAfterAccepted and live-steer Claude (stale expectedReplyId -> forceSteer), Antigravity, Codex, and Grok!
  holdAfterAccepted = false;
  for (const [lead, steerText, extra] of [
    [claudeLead, 'CLAUDE_STEER_2', { expectedReplyId: 'stale-reply-id-forces-interrupt' }],
    [agyLead, 'AGY_STEER_2', {}],
    [codexLead, 'CODEX_STEER_2', {}],
    [grokLead, 'GROK_STEER_2', {}],
  ]) {
    const sRes = await (await fetch(`${url}/api/leads/${lead.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: steerText, busyAction: 'steer', mode: 'ACT', ...extra }),
    })).json();
    assert.equal(sRes.delivery, 'steered');
    await until(async () => {
      const l = (await (await fetch(`${url}/api/leads/${lead.id}`)).json()).lead;
      return l?.status === 'ready' ? l : null;
    }, { label: `${lead.name} live steer completion` });
  }

  assert.equal(claudeTurns.at(-1).resumed, claudeSess0);
  assert.ok(claudeTurns.at(-1).prompt.includes('LOST_LIVE_CLAUDE_P1'), `Claude live steer after turn_accepted dropped PROMPT_1: ${claudeTurns.at(-1).prompt}`);
  assert.equal(agyTurns.at(-1).resumed, agyConv0);
  assert.ok(agyTurns.at(-1).prompt.includes('LOST_LIVE_AGY_P1'), `Antigravity live steer after turn_accepted dropped PROMPT_1: ${agyTurns.at(-1).prompt}`);
  assert.equal(codexTurns.at(-1).resumed, codexThr0);
  assert.ok(codexTurns.at(-1).prompt.includes('LOST_LIVE_CODEX_P1'), `Codex live steer after turn_accepted dropped PROMPT_1: ${codexTurns.at(-1).prompt}`);
  assert.equal(grokTurns.at(-1).resumed, grokSess0);
  assert.ok(grokTurns.at(-1).prompt.includes('LOST_LIVE_GROK_P1'), `Grok live steer after session/load turn_accepted dropped PROMPT_1: ${grokTurns.at(-1).prompt}`);

  // Also test Grok hub-restart + /goal steer while grokRestartLead was holding session/prompt (after session/load emitted turn_accepted)!
  await hub.close();
  hub = null;

  localCpu = 90;
  holdAfterAccepted = false;
  hub = makeHub();
  ({ url } = await hub.listen());

  const gGoal = await fetch(`${url}/api/leads/${grokRestartLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '/goal finish grok restart task', busyAction: 'steer', mode: 'ACT' }),
  });
  assert.equal(gGoal.status, 200);
  await until(async () => {
    const l = (await (await fetch(`${url}/api/leads/${grokRestartLead.id}`)).json()).lead;
    return l?.status === 'ready' && l?.goal?.status === 'achieved' ? l : null;
  }, { label: 'Grok post-restart /goal steer after session/load turn_accepted' });

  const grokRestartTurn = grokTurns.at(-1);
  assert.equal(grokRestartTurn.resumed, grokSess0);
  assert.ok(
    grokRestartTurn.prompt.includes('LOST_RESTART_GROK_SESSION_PROMPT_P1'),
    `Grok post-restart /goal steer when holding session/prompt must include superseded prompt; got: ${grokRestartTurn.prompt}`,
  );
});

test('Finding 1 Trigger 1B: failed steer / handoff turn that exits non-zero before output restores pending handoff and preserves full prior conversation when cliSession is dropped', async (t) => {
  const dir = makeTempDir('th-u-f1b-');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });

  let localCpu = 12;
  let holdTurn = false;
  let failNextBeforeOutput = false;
  const claudeTurns = [];
  const sess0 = '00000000-0000-4000-8000-000000001505';
  const sessFresh = '00000000-0000-4000-8000-000000001506';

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
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', healthy: true }),
    readResources: () => ({
      availableBytes: 24 * GiB,
      totalBytes: 48 * GiB,
      load1m: localCpu > 60 ? 30.0 : 0.5,
      cores: 16,
      cpuBusyPercent: localCpu,
    }),
    spawnImpl: (_cmd, args) => {
      const proc = makeFakeProc();
      let rawIn = '';
      proc.stdin.on('data', (chunk) => {
        rawIn += chunk.toString('utf8');
        if (!rawIn.includes('\n')) return;
        const prompt = extractStdinPrompt(rawIn);
        const resumed = getFlagArg(args, '--resume');
        const idx = claudeTurns.length;
        claudeTurns.push({ idx, resumed, prompt });
        if (holdTurn) return;
        if (failNextBeforeOutput) {
          failNextBeforeOutput = false;
          proc.stderr.write('temporary upstream crash before output\n');
          proc.exitCode = 1;
          setImmediate(() => {
            proc.emit('exit', 1, null);
            proc.emit('close', 1, null);
          });
          return;
        }
        const sid = resumed || (idx === 0 ? sess0 : sessFresh);
        proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: sid })}\n`);
        proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: `F_REPLY_${idx}` })}\n`);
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
  let { url } = await hub.listen();
  t.after(async () => {
    try { await hub?.close(); } catch {}
    removeTempDir(dir);
  });

  await fetch(`${url}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ maxCpuPercent: 60 }),
  });

  const lead = (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Claude F1B Lead', provider: 'claude', workspace: workDir }),
  })).json()).lead;

  // 1. Complete Turn 0 (F_TURN_0_MARKER -> F_REPLY_0) on sess0.
  await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'F_TURN_0_MARKER', mode: 'ACT' }),
  });
  await until(async () => {
    const l = (await (await fetch(`${url}/api/leads/${lead.id}`)).json()).lead;
    return l?.status === 'ready' && l?.cliSession?.threadId === sess0 ? l : null;
  }, { label: 'F_TURN_0 completed' });

  // 2. Start Turn 1 (F_SUPERSEDED_1_MARKER) and steer before init with F_STEER_2_MARKER, which fails non-zero before output!
  holdTurn = true;
  await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'F_SUPERSEDED_1_MARKER', mode: 'ACT' }),
  });
  await until(() => claudeTurns.length === 2, { label: 'F_SUPERSEDED_1 spawned' });

  holdTurn = false;
  failNextBeforeOutput = true;
  const steerRes = await (await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'F_STEER_2_MARKER', busyAction: 'steer', expectedReplyId: 'stale-id', mode: 'ACT' }),
  })).json();
  assert.equal(steerRes.delivery, 'steered');

  const afterFailedSteer = await until(async () => {
    const l = (await (await fetch(`${url}/api/leads/${lead.id}`)).json()).lead;
    return claudeTurns.length >= 3 && l?.status === 'ready' ? l : null;
  }, { label: 'F_STEER_2 failed exit settled' });
  assert.ok(afterFailedSteer.pendingHandoffContext, 'pendingHandoffContext must be restored/populated after pre-output CLI crash deletes cliSession');

  // 3. Send F_TURN_3_MARKER: starts a fresh conversation and MUST receive F_TURN_0_MARKER, F_SUPERSEDED_1_MARKER, and F_STEER_2_MARKER!
  await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'F_TURN_3_MARKER', mode: 'ACT' }),
  });
  await until(async () => {
    const l = (await (await fetch(`${url}/api/leads/${lead.id}`)).json()).lead;
    return claudeTurns.length >= 4 && l?.status === 'ready' ? l : null;
  }, { label: 'F_TURN_3 completed' });

  const turn3 = claudeTurns[3];
  assert.equal(turn3.resumed, null);
  assert.ok(turn3.prompt.includes('F_TURN_0_MARKER'), `F_TURN_3 lost F_TURN_0_MARKER; got: ${turn3.prompt}`);
  assert.ok(turn3.prompt.includes('F_SUPERSEDED_1_MARKER'), `F_TURN_3 lost F_SUPERSEDED_1_MARKER; got: ${turn3.prompt}`);
  assert.ok(turn3.prompt.includes('F_STEER_2_MARKER'), `F_TURN_3 lost F_STEER_2_MARKER; got: ${turn3.prompt}`);
});

test('Finding 2 Trigger 2A: Connect leads defer handoff and do not advance connectSessions[].lastMessageCount on non-prompt / control native slash commands', async (t) => {
  const dir = makeTempDir('th-u-f2a-');
  const tokenFile = path.join(dir, 'connect.token');
  fs.writeFileSync(tokenFile, 'f2a-token\n', { mode: 0o600 });
  const peerPair = 'pair-' + '2'.repeat(32);

  let activeSeat = 'seat-one';
  let failCurrentSubmit = false;
  const submitted = [];
  const contracts = new Map();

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
            cliCapabilities: { codex: true, claude: true },
            providerSeats: { codex: activeSeat, claude: activeSeat },
            resources: {
              cpuCount: 16,
              cpuBusyPercent: 8,
              totalMemBytes: 32 * GiB,
              availMemBytes: 24 * GiB,
              freeDiskBytes: 200 * GiB,
            },
          },
        }));
        return;
      }
      res.end(JSON.stringify({
        ok: true,
        value: {
          computers: [{
            pairId: peerPair,
            computerId: 'device-connect-f2a',
            name: 'Connect-Peer-F2A',
            state: 'connected',
            status: 'online',
            folder: '/home/user/Work',
            platform: 'linux',
            allowWorkers: true,
            workAllowed: true,
            clis: ['codex', 'claude'],
          }],
        },
      }));
    });
  });
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));

  const directTransport = {
    async call(_pairId, method, args = {}) {
      if (method === 'submit') {
        const contract = structuredClone(args.contract || {});
        submitted.push(contract);
        const cid = `fc_f2a_${submitted.length}`;
        if (failCurrentSubmit) {
          const failed = {
            contractId: cid,
            status: 'failed',
            revision: 1,
            execution: { seatKey: activeSeat },
            failure: { code: 'SANDBOX_ERR', message: 'Non-session failure before commit' },
          };
          contracts.set(cid, failed);
          return failed;
        }
        const sid = contract.session?.threadId || `remote-sid-${activeSeat}`;
        const rec = {
          contractId: cid,
          status: 'completed',
          revision: 1,
          sessionId: sid,
          execution: { sessionId: sid, seatKey: activeSeat },
          reportedOutcome: { items: [{ text: `REMOTE_OK_${submitted.length}` }] },
        };
        contracts.set(cid, rec);
        return rec;
      }
      if (method === 'inspect') {
        return contracts.get(args.contractId) || { contractId: args.contractId, status: 'completed', revision: 1 };
      }
      return { ok: true };
    },
  };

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
    resourceCheckIntervalMs: 40,
    detectCliOnPath: (bin) => ({ bin, installed: ['codex', 'claude'].includes(bin), healthy: true }),
    readResources: () => ({
      availableBytes: 24 * GiB,
      totalBytes: 48 * GiB,
      load1m: 0.4,
      cores: 16,
      cpuBusyPercent: 10,
    }),
    directConnectWorkTransport: directTransport,
    connectConfig: {
      workspaceId: 'ws-f2a',
      workspaceIds: ['ws-f2a'],
      brokerUrl: `http://127.0.0.1:${broker.address().port}/`,
      tokenFile,
    },
  });
  const { url } = await hub.listen();
  const operatorToken = readOperatorToken(dir);
  t.after(async () => {
    try { await hub.close(); } catch {}
    broker.closeAllConnections?.();
    await new Promise((resolve) => broker.close(resolve));
    removeTempDir(dir);
  });

  const api = async (method, p, body) => {
    const r = await fetch(`${url}${p}`, {
      method,
      headers: {
        'content-type': 'application/json',
        origin: url,
        authorization: `Bearer ${operatorToken}`,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, json: await r.json() };
  };

  await api('GET', '/api/computers/resources?refresh=1');
  await api('POST', '/api/workspaces', {
    action: 'upsert',
    id: 'ws-f2a',
    name: 'Connect F2A Workspace',
    path: dir,
    computerId: 'local',
    computers: [
      { computerId: 'local', allowWorkers: true },
      { computerId: peerPair, allowWorkers: true },
    ],
    folders: [
      { computerId: 'local', path: dir },
      { computerId: peerPair, path: '/home/user/Work' },
    ],
  });

  const created = await api('POST', '/api/leads', {
    name: 'Connect Codex F2A',
    provider: 'codex',
    workspaceId: 'ws-f2a',
    computerId: peerPair,
    workspace: '/home/user/Work',
  });
  assert.equal(created.status, 201);
  const leadId = created.json.lead.id;
  const waitReady = () => until(async () => {
    const res = await api('GET', `/api/leads/${leadId}`);
    return res.json.lead?.status === 'ready' ? res.json.lead : null;
  }, { label: 'Connect F2A lead ready' });

  // 1. Turn 0 completes on seat-one.
  await api('POST', `/api/leads/${leadId}/message`, { text: 'CONNECT_CODEX_T0', mode: 'ACT' });
  const afterT0Connect = await waitReady();
  const connectTurn0Count = afterT0Connect.messages.length;

  // 2. Turn 1 fails mid-turn so savedConnectMsgCount (2) < priorMsgs.length (4); UNSEEN_CONNECT_PROMPT_1 is uncommitted!
  failCurrentSubmit = true;
  await api('POST', `/api/leads/${leadId}/message`, { text: 'UNSEEN_CONNECT_PROMPT_1', mode: 'ACT' });
  await waitReady();
  failCurrentSubmit = false;

  // 3. Send `/revert` (without nativeSlash flag) and `/review --base main` (with nativeSlash: true).
  await api('POST', `/api/leads/${leadId}/message`, { text: '/revert', mode: 'ACT' });
  await waitReady();
  const revertObj = submitted.at(-1).objective;
  assert.equal(revertObj, '/revert', `Connect /revert must run unchanged with zero handoff wrapper; got: ${revertObj}`);

  await api('POST', `/api/leads/${leadId}/message`, { text: '/review --base main', nativeSlash: true, mode: 'ACT' });
  await waitReady();
  const reviewObj = submitted.at(-1).objective;
  assert.equal(reviewObj, '/review --base main', `Connect /review --base main must run unchanged; got: ${reviewObj}`);

  const diskAfterControl = readHarnessState(dir).leads.find((l) => l.id === leadId);
  assert.equal(diskAfterControl.connectSessions[0].lastMessageCount, connectTurn0Count, 'control slash commands must not advance connectSessions[0].lastMessageCount');

  // 4. Rotate to brand-new seat-two (!savedConnectThread && priorMsgs.length > 0) and send `/compact`:
  // must run unchanged AND record lastMessageCount = 0 so the next turn on seat-two still receives full priorMsgs!
  activeSeat = 'seat-two';
  await api('GET', '/api/computers/resources?refresh=1');
  await api('POST', `/api/leads/${leadId}/message`, { text: '/compact', nativeSlash: true, mode: 'ACT' });
  await waitReady();
  assert.equal(submitted.at(-1).objective, '/compact');

  // 5. Now send a normal turn on seat-two: must deliver BOTH CONNECT_CODEX_T0 and UNSEEN_CONNECT_PROMPT_1!
  await api('POST', `/api/leads/${leadId}/message`, { text: 'CONNECT_CODEX_AFTER_CONTROL', mode: 'ACT' });
  await waitReady();
  const finalObj = submitted.at(-1).objective;
  assert.ok(finalObj.includes('CONNECT_CODEX_T0'), `Seat-two normal turn after /compact lost CONNECT_CODEX_T0: ${finalObj}`);
  assert.ok(finalObj.includes('UNSEEN_CONNECT_PROMPT_1'), `Seat-two normal turn after /compact lost UNSEEN_CONNECT_PROMPT_1: ${finalObj}`);
});

test('Finding 2 Trigger 2B: Local/SSH allowlist runs /advisor off, //model, /native pass-through, and unknown Codex slash commands unchanged while keeping pending handoff intact', async (t) => {
  const dir = makeTempDir('th-u-f2b-');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });

  let localCpu = 12;
  let holdCurrentTurn = false;
  const claudeTurns = [];
  const codexRpcCalls = [];
  const claudeSess0 = '00000000-0000-4000-8000-000000002202';
  const codexThr0 = 'thr-codex-f2b-0';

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
    detectCliOnPath: (bin) => ({ bin, installed: ['claude', 'codex'].includes(bin), healthy: true }),
    readResources: () => ({
      availableBytes: localCpu > 60 ? GiB : 24 * GiB,
      totalBytes: 48 * GiB,
      load1m: localCpu > 60 ? 30.0 : 0.5,
      cores: 16,
      cpuBusyPercent: localCpu,
    }),
    spawnImpl: (cmd, args) => {
      const proc = makeFakeProc();
      let buf = '';
      proc.stdin.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let msg = null;
          try { msg = JSON.parse(line); } catch {}
          if (String(cmd).includes('claude')) {
            const prompt = extractStdinPrompt(line);
            const resumed = getFlagArg(args, '--resume');
            claudeTurns.push({ resumed, args: [...args], prompt });
            if (holdCurrentTurn) return;
            proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: claudeSess0 })}\n`);
            proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: claudeSess0, result: 'CLAUDE_OK' })}\n`);
            proc.exitCode = 0;
            setImmediate(() => {
              proc.emit('exit', 0, null);
              proc.emit('close', 0, null);
            });
          } else if (String(cmd).includes('codex') && msg) {
            if (msg.method === 'initialize') {
              proc.stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
            } else if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
              proc.stdout.write(`${JSON.stringify({ id: msg.id, result: { thread: { id: codexThr0 } } })}\n`);
            } else if (msg.method === 'turn/start') {
              const idx = codexRpcCalls.length;
              const turnId = `ct-${idx}`;
              codexRpcCalls.push(msg);
              if (holdCurrentTurn) return;
              proc.stdout.write(`${JSON.stringify({ id: msg.id, result: { turn: { id: turnId } } })}\n`);
              proc.stdout.write(`${JSON.stringify({ method: 'turn/started', params: { threadId: codexThr0, turn: { id: turnId, status: 'inProgress' } } })}\n`);
              proc.stdout.write(`${JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: codexThr0, turnId, itemId: `it-${idx}`, delta: 'CODEX_OK' } })}\n`);
              proc.stdout.write(`${JSON.stringify({ method: 'turn/completed', params: { threadId: codexThr0, turn: { id: turnId, status: 'completed' } } })}\n`);
            }
          }
        }
      });
      return proc;
    },
  });

  let hub = makeHub();
  let { url } = await hub.listen();
  t.after(async () => {
    try { await hub?.close(); } catch {}
    removeTempDir(dir);
  });

  await fetch(`${url}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ maxCpuPercent: 60 }),
  });

  const claudeLead = (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Claude F2B', provider: 'claude', workspace: workDir }),
  })).json()).lead;
  const codexLead = (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Codex F2B', provider: 'codex', workspace: workDir }),
  })).json()).lead;

  // Turn 0 on both leads.
  const f2bTurn0Counts = new Map();
  for (const [lead, sid] of [[claudeLead, claudeSess0], [codexLead, codexThr0]]) {
    await fetch(`${url}/api/leads/${lead.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: `F2B_T0_${lead.provider}`, mode: 'ACT' }),
    });
    const done0 = await until(async () => {
      const l = (await (await fetch(`${url}/api/leads/${lead.id}`)).json()).lead;
      return l?.status === 'ready' && l?.cliSession?.threadId === sid ? l : null;
    }, { label: `${lead.provider} Turn 0` });
    f2bTurn0Counts.set(lead.id, done0.messages.length);
  }

  // Interrupt Turn 1 across restart on both leads.
  holdCurrentTurn = true;
  await fetch(`${url}/api/leads/${claudeLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'LOST_SLASH_PROMPT_1', mode: 'ACT' }),
  });
  await fetch(`${url}/api/leads/${codexLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'LOST_CODEX_SLASH_PROMPT_1', mode: 'ACT' }),
  });
  await until(() => claudeTurns.length === 2 && codexRpcCalls.length === 2, { label: 'F2B Turn 1 spawned' });

  await hub.close();
  hub = null;

  localCpu = 90;
  holdCurrentTurn = false;
  hub = makeHub();
  ({ url } = await hub.listen());

  // 1. Steer Claude with `/advisor off`, `//model sonnet`, and `/native /code-review --fix`:
  // ALL THREE must run unchanged without consuming pendingHandoffContext or advancing lastMessageCount!
  for (const [rawCmd, expectedPassThrough] of [
    ['/advisor off', '/advisor off'],
    ['//model sonnet', '/model sonnet'],
    ['/native /code-review --fix', '/code-review --fix'],
  ]) {
    const beforeCount = claudeTurns.length;
    await fetch(`${url}/api/leads/${claudeLead.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: rawCmd, busyAction: 'steer', mode: 'ACT' }),
    });
    const afterCmd = await until(async () => {
      const l = (await (await fetch(`${url}/api/leads/${claudeLead.id}`)).json()).lead;
      return claudeTurns.length > beforeCount && l?.status === 'ready' ? l : null;
    }, { label: `Claude ${rawCmd}` });
    assert.equal(claudeTurns.at(-1).prompt, expectedPassThrough, `${rawCmd} must run unchanged; got: ${claudeTurns.at(-1).prompt}`);
    assert.ok(afterCmd.pendingHandoffContext?.includes('LOST_SLASH_PROMPT_1'), `Handoff must stay pending after ${rawCmd}`);
    assert.equal(afterCmd.cliSession.lastMessageCount, f2bTurn0Counts.get(claudeLead.id), `lastMessageCount must stay at Turn 0 count after ${rawCmd}`);
  }

  // 2. Steer Codex with unknown `/custom-ctl arg1` -> runs unchanged and leaves handoff pending, then `/plan inspect auth` -> carries handoff!
  const beforeCodexCtl = codexRpcCalls.length;
  await fetch(`${url}/api/leads/${codexLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '/custom-ctl arg1', busyAction: 'steer', nativeSlash: true, mode: 'ACT' }),
  });
  const afterCodexCtl = await until(async () => {
    const l = (await (await fetch(`${url}/api/leads/${codexLead.id}`)).json()).lead;
    return codexRpcCalls.length > beforeCodexCtl && l?.status === 'ready' ? l : null;
  }, { label: 'Codex /custom-ctl' });
  assert.equal(codexRpcCalls.at(-1).params.input[0].text, '/custom-ctl arg1');
  assert.ok(afterCodexCtl.pendingHandoffContext?.includes('LOST_CODEX_SLASH_PROMPT_1'));

  localCpu = 12;
  const beforeCodexPlan = codexRpcCalls.length;
  await fetch(`${url}/api/leads/${codexLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '/plan inspect auth', nativeSlash: true, mode: 'ACT' }),
  });
  await until(async () => {
    const l = (await (await fetch(`${url}/api/leads/${codexLead.id}`)).json()).lead;
    return codexRpcCalls.length > beforeCodexPlan && l?.status === 'ready' ? l : null;
  }, { label: 'Codex /plan with handoff' });
  assert.deepEqual(codexRpcCalls.at(-1).params.sandboxPolicy, { type: 'readOnly' });
  assert.ok(codexRpcCalls.at(-1).params.input[0].text.includes('LOST_CODEX_SLASH_PROMPT_1'));

  // 3. Send AFTER_ADVISOR_PROMPT on Claude: MUST receive LOST_SLASH_PROMPT_1 and clear pendingHandoffContext!
  const beforeFinalClaude = claudeTurns.length;
  await fetch(`${url}/api/leads/${claudeLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'AFTER_ADVISOR_PROMPT', mode: 'ACT' }),
  });
  const finalClaudeLead = await until(async () => {
    const l = (await (await fetch(`${url}/api/leads/${claudeLead.id}`)).json()).lead;
    return claudeTurns.length > beforeFinalClaude && l?.status === 'ready' ? l : null;
  }, { label: 'Claude AFTER_ADVISOR_PROMPT' });
  assert.ok(
    claudeTurns.at(-1).prompt.includes('LOST_SLASH_PROMPT_1'),
    `AFTER_ADVISOR_PROMPT lost LOST_SLASH_PROMPT_1; got: ${claudeTurns.at(-1).prompt}`,
  );
  assert.equal(finalClaudeLead.pendingHandoffContext, null);
});

test('Finding 4 Trigger 1: post-restart steer of an already-committed recovery item does not re-send the committed prompt in Context handoff', async (t) => {
  const sampleMsgs = [
    { id: 'u0', role: 'user', text: 'P0' },
    { id: 'a0', role: 'assistant', text: 'R0' },
    { id: 'u1', role: 'user', text: 'P1' },
    { id: 'a1', role: 'assistant', text: 'R1' },
  ];
  const dir = makeTempDir('th-u-f41-');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  let localCpu = 90;
  const claudeTurns = [];
  const sess0 = '00000000-0000-4000-8000-000000004404';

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
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', healthy: true }),
    readResources: () => ({
      availableBytes: 24 * GiB,
      totalBytes: 48 * GiB,
      load1m: localCpu > 60 ? 30.0 : 0.5,
      cores: 16,
      cpuBusyPercent: localCpu,
    }),
    spawnImpl: (_cmd, args) => {
      const proc = makeFakeProc();
      let rawIn = '';
      proc.stdin.on('data', (chunk) => {
        rawIn += chunk.toString('utf8');
        if (!rawIn.includes('\n')) return;
        const prompt = extractStdinPrompt(rawIn);
        const resumed = getFlagArg(args, '--resume');
        claudeTurns.push({ resumed, prompt });
        proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: sess0 })}\n`);
        proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: sess0, result: 'OK' })}\n`);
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
  let { url } = await hub.listen();
  t.after(async () => {
    try { await hub?.close(); } catch {}
    removeTempDir(dir);
  });
  await fetch(`${url}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ maxCpuPercent: 60 }),
  });
  const lead41 = (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'F4.1 Committed Recovery', provider: 'claude', workspace: workDir }),
  })).json()).lead;
  await hub.close();
  hub = null;

  const disk = readHarnessState(dir);
  const d41 = disk.leads.find((l) => l.id === lead41.id);
  d41.cliSession = { computerId: 'local', provider: 'claude', accountId: 'acc-claude-local', cwd: workDir, threadId: sess0, lastMessageCount: 4 };
  d41.messages = [
    { id: 'm41_u0', role: 'user', text: 'COMMITTED_41_P0', at: '2026-12-16T00:00:00.000Z' },
    { id: 'm41_a0', role: 'assistant', text: 'R0', streaming: false, at: '2026-12-16T00:00:01.000Z' },
    { id: 'm41_u1', role: 'user', text: 'ALREADY_COMMITTED_41_P1', at: '2026-12-16T00:00:02.000Z' },
    { id: 'm41_a1', role: 'assistant', text: 'R1\n\nThe hub restarted during this turn (not completed). Queued to continue once.', turnStatus: 'interrupted: hub restarted', streaming: false, at: '2026-12-16T00:00:03.000Z' },
  ];
  d41.queue = [{
    id: 'q41_rec',
    userId: 'm41_u1',
    text: 'ALREADY_COMMITTED_41_P1',
    at: '2026-12-16T00:00:02.000Z',
    attempt: 1,
    totalAttempts: 1,
    resumeFromMessageId: 'm41_a1',
    execMode: 'live-cli',
    session: { computerId: 'local', provider: 'claude', accountId: 'acc-claude-local', cwd: workDir, threadId: sess0, lastMessageCount: 4, committed: true },
  }];
  fs.writeFileSync(path.join(dir, 'harness-state.json'), JSON.stringify(disk, null, 2));

  hub = makeHub();
  ({ url } = await hub.listen());

  await fetch(`${url}/api/leads/${lead41.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'STEER_41_NEW', busyAction: 'steer', mode: 'ACT' }),
  });
  await until(async () => {
    const l = (await (await fetch(`${url}/api/leads/${lead41.id}`)).json()).lead;
    return claudeTurns.length >= 1 && l?.status === 'ready' ? l : null;
  }, { label: 'Steer 4.1 finished' });
  assert.equal(claudeTurns[0].resumed, sess0);
  assert.equal(claudeTurns[0].prompt.includes('ALREADY_COMMITTED_41_P1'), false, `Committed recovery prompt sent twice: ${claudeTurns[0].prompt}`);
  assert.equal(claudeTurns[0].prompt.includes('COMMITTED_41_P0'), false);
  assert.equal(
    findUncommittedSessionStartIndex(sampleMsgs, { threadId: 'sess-0', lastMessageCount: 4 }, 2),
    4,
    'findUncommittedSessionStartIndex must never slice below cliSession.lastMessageCount',
  );
});

test('Finding 4 Trigger 2: needFullHandoff does not promote delta pendingHandoffContext to full-history duplicate in reconcileRestart or forceSteerLeadMessage', async (t) => {
  const recState = {
    execMode: 'live-cli',
    resumeOnRestart: true,
    board: [],
    restartEvents: [],
    leads: [{
      id: 'lead-f4-rec',
      name: 'F4 Reconcile Delta',
      provider: 'claude',
      status: 'working',
      cliSession: { computerId: 'local', provider: 'claude', accountId: null, cwd: '/tmp', threadId: 'sess-f4-0', lastMessageCount: 2 },
      pendingHandoffContext: '[Context handoff from Claude Code on lead "F4 Reconcile Delta" (main)]\nUSER: DEFERRED_DELTA_U1\n[Continue helping the operator seamlessly from the prior conversation above.]',
      messages: [
        { id: 'u0', role: 'user', text: 'ALREADY_SEEN_TURN_0', at: '2026-12-16T00:00:00.000Z' },
        { id: 'a0', role: 'assistant', text: 'REPLY_0', streaming: false, at: '2026-12-16T00:00:01.000Z' },
        { id: 'u1', role: 'user', text: 'DEFERRED_DELTA_U1', at: '2026-12-16T00:00:02.000Z' },
        { id: 'a1', role: 'assistant', text: 'The hub restarted during this turn (not completed). Superseded by newer steer.', turnStatus: 'interrupted: hub restarted', streaming: false, at: '2026-12-16T00:00:03.000Z' },
        { id: 'u2', role: 'user', text: 'UNCOMMITTED_TURN_2', at: '2026-12-16T00:00:04.000Z' },
        { id: 'a2', role: 'assistant', text: '', streaming: true, at: '2026-12-16T00:00:04.100Z' },
      ],
      queue: [
        { id: 'q-s3', text: 'STEER_3', forcedSteer: true, at: '2026-12-16T00:00:05.000Z' },
      ],
      inflight: {
        id: 'q-t2',
        userId: 'u2',
        assistantId: 'a2',
        prompt: 'UNCOMMITTED_TURN_2',
        execMode: 'live-cli',
        startedAt: '2026-12-16T00:00:04.100Z',
        attempt: 0,
      },
      workers: [],
    }],
  };
  reconcileRestart(recState, 'live-cli');
  assert.equal(recState.leads[0].pendingHandoffFrom, undefined, 'reconcileRestart must not promote delta pendingHandoffContext to pendingHandoffFrom');
  assert.equal(recState.leads[0].pendingHandoffContext.includes('ALREADY_SEEN_TURN_0'), false, 'reconcileRestart must not re-include committed TURN_0');
  assert.ok(recState.leads[0].pendingHandoffContext.includes('DEFERRED_DELTA_U1'));
  assert.ok(recState.leads[0].pendingHandoffContext.includes('UNCOMMITTED_TURN_2'));

  const dir = makeTempDir('th-u-f42-');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const claudeTurns = [];
  const sess0 = '00000000-0000-4000-8000-000000004405';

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
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', healthy: true }),
    readResources: () => ({ availableBytes: 24 * GiB, totalBytes: 48 * GiB, load1m: 30.0, cores: 16, cpuBusyPercent: 90 }),
    spawnImpl: (_cmd, args) => {
      const proc = makeFakeProc();
      let rawIn = '';
      proc.stdin.on('data', (chunk) => {
        rawIn += chunk.toString('utf8');
        if (!rawIn.includes('\n')) return;
        const prompt = extractStdinPrompt(rawIn);
        const resumed = getFlagArg(args, '--resume');
        claudeTurns.push({ resumed, prompt });
        proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: sess0 })}\n`);
        proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: sess0, result: 'OK' })}\n`);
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
  let { url } = await hub.listen();
  t.after(async () => {
    try { await hub?.close(); } catch {}
    removeTempDir(dir);
  });
  await fetch(`${url}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ maxCpuPercent: 60 }),
  });
  const lead42 = (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'F4.2 Delta Handoff', provider: 'claude', workspace: workDir }),
  })).json()).lead;
  await hub.close();
  hub = null;

  const disk = readHarnessState(dir);
  const d42 = disk.leads.find((l) => l.id === lead42.id);
  d42.cliSession = { computerId: 'local', provider: 'claude', accountId: 'acc-claude-local', cwd: workDir, threadId: sess0, lastMessageCount: 2 };
  d42.pendingHandoffContext = '[Context handoff from Claude Code on lead "F4.2 Delta Handoff" (main)]\nUSER: DELTA_ONLY_42_P1\n[Continue helping the operator seamlessly from the prior conversation above.]';
  d42.messages = [
    { id: 'm42_u0', role: 'user', text: 'COMMITTED_42_P0_DO_NOT_REPEAT', at: '2026-12-16T00:00:00.000Z' },
    { id: 'm42_a0', role: 'assistant', text: 'R0', streaming: false, at: '2026-12-16T00:00:01.000Z' },
    { id: 'm42_u1', role: 'user', text: 'DELTA_ONLY_42_P1', at: '2026-12-16T00:00:02.000Z' },
    { id: 'm42_a1', role: 'assistant', text: 'The hub restarted during this turn (not completed). Superseded by newer steer.', turnStatus: 'interrupted: hub restarted', streaming: false, at: '2026-12-16T00:00:03.000Z' },
  ];
  d42.queue = [{
    id: 'q42_altq',
    text: 'ALTQ_LATER',
    at: '2026-12-16T00:00:04.000Z',
    execMode: 'live-cli',
  }];
  fs.writeFileSync(path.join(dir, 'harness-state.json'), JSON.stringify(disk, null, 2));

  hub = makeHub();
  ({ url } = await hub.listen());

  await fetch(`${url}/api/leads/${lead42.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'STEER_42_NEW', busyAction: 'steer', mode: 'ACT' }),
  });
  await until(() => claudeTurns.length >= 1, { label: 'Steer 4.2 finished' });
  assert.equal(claudeTurns[0].resumed, sess0);
  assert.ok(claudeTurns[0].prompt.includes('DELTA_ONLY_42_P1'), `Steer 4.2 lost delta prompt: ${claudeTurns[0].prompt}`);
  assert.equal(claudeTurns[0].prompt.includes('COMMITTED_42_P0_DO_NOT_REPEAT'), false, `Steer 4.2 duplicated committed Turn 0: ${claudeTurns[0].prompt}`);
});

test('Finding 4 Trigger 3: Connect /sign-in [prompt] with pending handoff delivers prior messages exactly once', async (t) => {
  const cDir = makeTempDir('th-u-f43-');
  const tokenFile = path.join(cDir, 'connect.token');
  fs.writeFileSync(tokenFile, 'f43-token\n', { mode: 0o600 });
  const peerPair = 'pair-' + '4'.repeat(32);
  const connectSubmits = [];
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
            providerSeats: { claude: 'seat-s1' },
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
            computerId: 'device-connect-f43',
            name: 'Connect-Peer-F43',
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

  const makeConnectHub = () => createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: cDir,
    tesiProfile: null,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    remoteKnowledgePolicy: 'notice',
    remoteProbeIntervalMs: 80,
    resourceCheckIntervalMs: 40,
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', healthy: true }),
    readResources: () => ({ availableBytes: 24 * GiB, totalBytes: 48 * GiB, load1m: 0.4, cores: 16, cpuBusyPercent: 10 }),
    directConnectWorkTransport: {
      async call(_pairId, method, args = {}) {
        if (method === 'submit') {
          const contract = structuredClone(args.contract || {});
          connectSubmits.push(contract);
          return {
            contractId: `fc_f43_${connectSubmits.length}`,
            status: 'completed',
            revision: 1,
            sessionId: 'sid-f43-1',
            execution: { sessionId: 'sid-f43-1', seatKey: 'seat-s1' },
            reportedOutcome: { items: [{ text: 'SIGNIN_OK' }] },
          };
        }
        return { contractId: args.contractId, status: 'completed', revision: 1 };
      },
    },
    connectConfig: {
      workspaceId: 'ws-f43',
      workspaceIds: ['ws-f43'],
      brokerUrl: `http://127.0.0.1:${broker.address().port}/`,
      tokenFile,
    },
  });

  let cHub = makeConnectHub();
  let cListen = await cHub.listen();
  let cToken = readOperatorToken(cDir);
  t.after(async () => {
    try { await cHub?.close(); } catch {}
    broker.closeAllConnections?.();
    await new Promise((resolve) => broker.close(resolve));
    removeTempDir(cDir);
  });
  const cApi = async (method, p, body) => {
    const r = await fetch(`${cListen.url}${p}`, {
      method,
      headers: { 'content-type': 'application/json', origin: cListen.url, authorization: `Bearer ${cToken}` },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, json: await r.json() };
  };
  await cApi('GET', '/api/computers/resources?refresh=1');
  await cApi('POST', '/api/workspaces', {
    action: 'upsert',
    id: 'ws-f43',
    name: 'Connect F43 Workspace',
    path: cDir,
    computerId: 'local',
    computers: [{ computerId: 'local', allowWorkers: true }, { computerId: peerPair, allowWorkers: true }],
    folders: [{ computerId: 'local', path: cDir }, { computerId: peerPair, path: '/home/user/Work' }],
  });
  const cLead = (await cApi('POST', '/api/leads', {
    name: 'Connect SignIn F43',
    provider: 'claude',
    workspaceId: 'ws-f43',
    computerId: peerPair,
    workspace: '/home/user/Work',
  })).json.lead;

  await cHub.close();
  cHub = null;
  const cDisk = readHarnessState(cDir);
  const cSavedLead = cDisk.leads.find((l) => l.id === cLead.id);
  cSavedLead.messages = [
    { id: 'c_u0', role: 'user', text: 'UNIQUE_SIGNIN_PRIOR_MARKER_7744', at: '2026-12-16T00:00:00.000Z' },
    { id: 'c_a0', role: 'assistant', text: 'PRIOR_REPLY_7744', streaming: false, at: '2026-12-16T00:00:01.000Z' },
  ];
  cSavedLead.pendingHandoffFrom = 'Antigravity';
  cSavedLead.pendingHandoffContext = '[Context handoff from Antigravity]\nUSER: UNIQUE_SIGNIN_PRIOR_MARKER_7744';
  fs.writeFileSync(path.join(cDir, 'harness-state.json'), JSON.stringify(cDisk, null, 2));

  cHub = makeConnectHub();
  cListen = await cHub.listen();
  cToken = readOperatorToken(cDir);
  await cApi('GET', '/api/computers/resources?refresh=1');

  const signRes = await cApi('POST', `/api/leads/${cLead.id}/message`, {
    text: '/sign-in check portal billing status and summarize open invoices',
    mode: 'ACT',
  });
  assert.equal(signRes.status, 200);
  await until(() => connectSubmits.length >= 1, { label: 'Connect /sign-in submitted' });
  const signObj = connectSubmits[0].objective;
  const handoffBlocks = (signObj.match(/\[Context handoff from /g) || []).length;
  const userHandoffLines = (signObj.match(/USER: UNIQUE_SIGNIN_PRIOR_MARKER_7744/g) || []).length;
  assert.equal(handoffBlocks, 1, `Connect /sign-in with pending handoff must inject [Context handoff] ONCE, got ${handoffBlocks}: ${signObj}`);
  assert.equal(userHandoffLines, 1, `Connect /sign-in with pending handoff must inject USER: marker ONCE, got ${userHandoffLines}: ${signObj}`);
});

test('Finding 6: failed /goal start or resume leaves lead.goal, lead.hillclimb, and lead.queue unchanged', async (t) => {
  const dir = makeTempDir('th-u-f6-');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });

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
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', healthy: true }),
    readResources: () => ({
      availableBytes: 24 * GiB,
      totalBytes: 48 * GiB,
      load1m: 30.0,
      cores: 16,
      cpuBusyPercent: 95,
    }),
    spawnImpl: () => makeFakeProc(),
  });

  let hub = makeHub();
  let { url } = await hub.listen();
  const realRenameSync = fs.renameSync;
  t.after(async () => {
    fs.renameSync = realRenameSync;
    try { await hub?.close(); } catch {}
    removeTempDir(dir);
  });

  await fetch(`${url}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ maxCpuPercent: 60 }),
  });

  const lead = (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Goal Rollback Lead', provider: 'claude', workspace: workDir }),
  })).json()).lead;
  await hub.close();
  hub = null;

  // Seed paused provider goal + active hillclimb + pendingHandoffContext + queued goal/hillclimb/user items.
  const disk = readHarnessState(dir);
  const dLead = disk.leads.find((l) => l.id === lead.id);
  const origGoal = {
    id: 'goal_orig_f6',
    objective: 'Original paused provider goal',
    mode: 'provider',
    providerStyle: 'claude',
    transport: 'slash-prompt',
    forceHarness: false,
    status: 'paused',
    maxTurns: null,
    turnsCompleted: 1,
    safetyCapTurns: 5,
    lastCheckNote: 'Paused by operator.',
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:01:00.000Z',
    completedAt: '2026-12-16T00:01:00.000Z',
  };
  const origHillclimb = {
    id: 'hc_orig_f6',
    objective: 'Active hillclimb run',
    status: 'active',
    turnsCompleted: 2,
    elapsedBeforePauseMs: 1200,
    lastResumedAt: '2026-12-16T00:02:00.000Z',
    nextTurnAt: new Date(Date.now() + 120_000).toISOString(),
    deferredFire: false,
    lastNote: 'Running hillclimb',
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:02:00.000Z',
  };
  dLead.goal = structuredClone(origGoal);
  dLead.hillclimb = structuredClone(origHillclimb);
  dLead.pendingGoalClear = { provider: 'codex', threadId: 'thr-old' };
  dLead.pendingHandoffContext = '[Context handoff]\nUSER: PENDING_FOR_F6';
  dLead.queue = [
    { id: 'q_hc_item', text: 'hc turn', at: '2026-12-16T00:02:01.000Z', execMode: 'live-cli', opts: { hillclimbRun: { hillclimbId: 'hc_orig_f6' } } },
    { id: 'q_goal_item', text: 'old goal turn', at: '2026-12-16T00:02:02.000Z', execMode: 'live-cli', opts: { goalTurn: { goalId: 'goal_orig_f6' } } },
    { id: 'q_user_item', text: 'queued user turn', at: '2026-12-16T00:02:03.000Z', execMode: 'live-cli', opts: {} },
  ];
  const statePath = path.join(dir, 'harness-state.json');
  fs.writeFileSync(statePath, JSON.stringify(disk, null, 2));

  hub = makeHub();
  ({ url } = await hub.listen());

  // Block state saves so both `/goal resume` and `/goal Brand new objective` fail with 503 queue_save_failed.
  let failStateSaves = true;
  fs.renameSync = (from, to) => {
    if (failStateSaves && matchesStateFile(String(to), statePath)) {
      throw Object.assign(new Error('ENOSPC: simulated disk full'), { code: 'ENOSPC' });
    }
    return realRenameSync(from, to);
  };

  const resumeRes = await fetch(`${url}/api/leads/${lead.id}/goal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ command: '/goal resume', busyAction: 'steer', mode: 'ACT' }),
  });
  assert.equal(resumeRes.status, 503);

  const afterFailedResume = (await (await fetch(`${url}/api/leads/${lead.id}`)).json()).lead;
  assert.equal(afterFailedResume.goal.id, origGoal.id);
  assert.equal(afterFailedResume.goal.status, 'paused', 'failed /goal resume must leave goal.status paused');
  assert.equal(afterFailedResume.goal.mode, 'provider', 'failed /goal resume must not leave goal downgraded to harness mode');
  assert.equal(afterFailedResume.goal.transport, 'slash-prompt');
  assert.equal(afterFailedResume.hillclimb.status, 'active', 'failed /goal resume must leave hillclimb active');
  assert.equal(afterFailedResume.queue.count, 3, 'failed /goal resume must not strip queued items');

  const setRes = await fetch(`${url}/api/leads/${lead.id}/goal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ command: '/goal Brand new objective that fails to save', busyAction: 'steer', mode: 'ACT' }),
  });
  assert.equal(setRes.status, 503);

  const afterFailedSet = (await (await fetch(`${url}/api/leads/${lead.id}`)).json()).lead;
  assert.equal(afterFailedSet.goal.id, origGoal.id, 'failed /goal set must restore previous goal');
  assert.equal(afterFailedSet.goal.objective, origGoal.objective);
  assert.equal(afterFailedSet.goal.status, 'paused');
  assert.equal(afterFailedSet.hillclimb.status, 'active', 'failed /goal set must restore active hillclimb');
  assert.equal(afterFailedSet.queue.count, 3, 'failed /goal set must restore stripped queue items');
  fs.renameSync = realRenameSync;
});

test('Finding 7: steering while a subscription-parked turn (item.wait) sits in lead.queue preserves chronological prompt order and cliSession.lastMessageCount', async (t) => {
  const dir = makeTempDir('th-u-f7-');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });

  const claudeTurns = [];
  const sess0 = '00000000-0000-4000-8000-000000007707';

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
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', healthy: true }),
    readResources: () => ({
      availableBytes: 24 * GiB,
      totalBytes: 48 * GiB,
      load1m: 0.4,
      cores: 16,
      cpuBusyPercent: 10,
    }),
    spawnImpl: (_cmd, args) => {
      const proc = makeFakeProc();
      let rawIn = '';
      proc.stdin.on('data', (chunk) => {
        rawIn += chunk.toString('utf8');
        if (!rawIn.includes('\n')) return;
        const prompt = extractStdinPrompt(rawIn);
        const resumed = getFlagArg(args, '--resume');
        const idx = claudeTurns.length;
        claudeTurns.push({ idx, resumed, prompt });
        proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: sess0 })}\n`);
        proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: sess0, result: `F7_REPLY_${idx}` })}\n`);
        proc.exitCode = 0;
        setImmediate(() => {
          proc.emit('exit', 0, null);
          proc.emit('close', 0, null);
        });
      });
      return proc;
    },
  });

  const { url } = await hub.listen();
  t.after(async () => {
    try { await hub.close(); } catch {}
    removeTempDir(dir);
  });

  const lead = (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Parked Steer Lead', provider: 'claude', accountId: 'acc-claude-local', workspace: workDir }),
  })).json()).lead;

  // 1. Complete Turn 0 (cliSession.lastMessageCount = 2).
  await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'F7_TURN_0', mode: 'ACT' }),
  });
  await until(async () => {
    const l = (await (await fetch(`${url}/api/leads/${lead.id}`)).json()).lead;
    return l?.status === 'ready' && l?.cliSession?.threadId === sess0 ? l : null;
  }, { label: 'F7 Turn 0 completed' });
  assert.equal(claudeTurns.length, 1);

  // 2. Mark acc-claude-local rate-limited and send PARKED_PROMPT_1 so it parks in lead.queue[0] with q.wait (!q.wait.attempted).
  hub.teloginsStore.markAccountLimited('acc-claude-local', {
    resetsAt: new Date(Date.now() + 3600_000).toISOString(),
    resetsAtText: 'in 1h',
    reason: '5-hour limit reached',
  });
  await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'PARKED_PROMPT_1_FIRST', mode: 'ACT' }),
  });
  await until(async () => {
    const l = (await (await fetch(`${url}/api/leads/${lead.id}`)).json()).lead;
    return l?.status === 'ready' && l?.parkedTurns?.length === 1 ? l : null;
  }, { label: 'PARKED_PROMPT_1 parked with wait' });
  assert.equal(claudeTurns.length, 1, 'parked turn must not have spawned CLI while rate-limited');

  // 3. Capacity returns (clear limit in store without triggering auto-drain yet), and operator sends STEER_PROMPT_2_SECOND with busyAction: 'steer'!
  hub.teloginsStore.clearAccountLimit('acc-claude-local');
  const steerRes = await (await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'STEER_PROMPT_2_SECOND', busyAction: 'steer', mode: 'ACT' }),
  })).json();
  assert.equal(steerRes.delivery, 'steered');

  const finalLead = await until(async () => {
    const l = (await (await fetch(`${url}/api/leads/${lead.id}`)).json()).lead;
    return l?.status === 'ready' && (l?.queue?.count ?? 0) === 0 && !l?.parkedTurns?.length ? l : null;
  }, { label: 'F7 steer + queue drained' });

  // Verify chronological order: STEER_PROMPT_2_SECOND MUST NOT have run ahead of PARKED_PROMPT_1_FIRST without carrying PARKED_PROMPT_1_FIRST!
  const firstPostParkTurn = claudeTurns[1];
  assert.ok(firstPostParkTurn, 'expected post-park CLI turn');
  assert.equal(firstPostParkTurn.resumed, sess0);
  assert.ok(
    firstPostParkTurn.prompt.includes('PARKED_PROMPT_1_FIRST'),
    `First executed turn after park must include PARKED_PROMPT_1_FIRST (never run Prompt 2 ahead of Prompt 1); got: ${firstPostParkTurn.prompt}`,
  );
  if (firstPostParkTurn.prompt.includes('STEER_PROMPT_2_SECOND')) {
    assert.ok(
      firstPostParkTurn.prompt.indexOf('PARKED_PROMPT_1_FIRST') < firstPostParkTurn.prompt.indexOf('STEER_PROMPT_2_SECOND'),
      'PARKED_PROMPT_1_FIRST must precede STEER_PROMPT_2_SECOND in context',
    );
    assert.equal(claudeTurns.length, 2, 'superseded parked turn must not execute a second time after steer');
  }
  assert.equal(finalLead.cliSession.lastMessageCount, finalLead.messages.length);
});
