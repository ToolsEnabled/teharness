import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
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

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  const str = String(haystack || '');
  while ((pos = str.indexOf(needle, pos)) !== -1) {
    count += 1;
    pos += needle.length;
  }
  return count;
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

test('Finding 1 Trigger 1A: recovered slash turn that already carried handoff (turn.handoffInjected) across hub restart onto another account delivers prior context once on T1 and does not repeat it on T2', async (t) => {
  const dir = makeTempDir('th-u6-f1a-');
  const workDir = path.join(dir, 'work');
  const skillDir = path.join(workDir, '.agents', 'skills', 'fix-bug');
  const profA = path.join(dir, 'claude-prof-a');
  const profB = path.join(dir, 'claude-prof-b');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.mkdirSync(profA, { recursive: true, mode: 0o700 });
  fs.mkdirSync(profB, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    '---\nname: fix-bug\ndescription: Diagnose and fix a bug with regression tests\n---\nFix the reported bug carefully.\n',
    'utf8',
  );

  let holdBeforeInit = false;
  let holdAfterInit = false;
  let claudeSeq = 0;
  let codexTurnSeq = 0;
  const claudeSpawns = [];
  const codexTurns = [];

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
    readResources: () => ({ availableBytes: 24 * GiB, totalBytes: 48 * GiB, load1m: 0.4, cores: 16, cpuBusyPercent: 10 }),
    spawnImpl: (bin, args = [], opts = {}) => {
      const proc = makeFakeProc();
      if (bin === 'claude') {
        let stdinBuf = '';
        const resumed = getFlagArg(args, '--resume');
        proc.stdin.on('data', (chunk) => {
          stdinBuf += chunk.toString('utf8');
          if (!stdinBuf.includes('\n')) return;
          const prompt = extractStdinPrompt(stdinBuf);
          claudeSeq += 1;
          const sid = resumed || `00000000-0000-4000-8000-00000000910${claudeSeq}`;
          const reply = `CLAUDE_F1A_REPLY_910${claudeSeq}`;
          claudeSpawns.push({
            args: [...args],
            resumed,
            sid,
            reply,
            configDir: opts.env?.CLAUDE_CONFIG_DIR || null,
            prompt,
          });
          if (holdBeforeInit) return;
          proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: sid })}\n`);
          if (holdAfterInit) return;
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

      // Codex JSON-RPC app-server
      let buf = '';
      let activeTid = null;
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
            activeTid = msg.params?.threadId || 'thr-codex-u6-f1a';
            proc.stdout.write(`${JSON.stringify({ id: msg.id, result: { thread: { id: activeTid } } })}\n`);
          } else if (msg.method === 'turn/start') {
            codexTurnSeq += 1;
            const text = (msg.params?.input || []).map((p) => p?.text || '').join('\n');
            const turnId = `ct-u6-f1a-${codexTurnSeq}`;
            const reply = `CODEX_F1A_REPLY_${codexTurnSeq}`;
            codexTurns.push({ threadId: activeTid, prompt: text, reply });
            proc.stdout.write(`${JSON.stringify({ id: msg.id, result: { turn: { id: turnId } } })}\n`);
            proc.stdout.write(`${JSON.stringify({ method: 'turn/started', params: { threadId: activeTid, turn: { id: turnId, status: 'inProgress' } } })}\n`);
            proc.stdout.write(`${JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: activeTid, turnId, itemId: `it-${turnId}`, delta: reply } })}\n`);
            proc.stdout.write(`${JSON.stringify({ method: 'turn/completed', params: { threadId: activeTid, turn: { id: turnId, status: 'completed' } } })}\n`);
          }
        }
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

  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-claude-local', profileDir: profA, enabled: true })).status, 200);
  assert.equal((await api('POST', '/api/telogins', { action: 'add', provider: 'claude', id: 'acc-claude-b', label: 'Claude B', profileDir: profB, enabled: false })).status, 200);

  // Lead 1: Codex Turn 0 -> switch to Claude -> /plan T1 (handoffInjected = true).
  const leadCross = (await api('POST', '/api/leads', {
    name: 'Finding 1A Cross-Vendor Slash Lead',
    provider: 'codex',
    workspace: workDir,
  })).json.lead;

  // Lead 2: Claude Account A Turn 0 -> steered unstarted P1 -> workspace skill /fix-bug T1 (handoffInjected = true).
  const leadSteer = (await api('POST', '/api/leads', {
    name: 'Finding 1A Steered Skill Lead',
    provider: 'claude',
    workspace: workDir,
  })).json.lead;

  // 1. Complete Turn 0 (P0 -> R0) on both leads.
  const P0_CROSS = 'F1A_CROSS_P0_9001';
  const P0_STEER = 'F1A_STEER_P0_9011';
  await api('POST', `/api/leads/${leadCross.id}/message`, { text: P0_CROSS, mode: 'ACT' });
  await api('POST', `/api/leads/${leadSteer.id}/message`, { text: P0_STEER, mode: 'ACT' });
  await until(async () => (
    codexTurns.length === 1
    && claudeSpawns.length === 1
    && (await api('GET', `/api/leads/${leadCross.id}`)).json.lead?.status === 'ready'
    && (await api('GET', `/api/leads/${leadSteer.id}`)).json.lead?.status === 'ready'
  ), { label: 'Turn 0 completed on both leads' });
  const R0_CROSS = codexTurns[0].reply;
  const R0_STEER = claudeSpawns[0].reply;

  // Switch leadCross from Codex to Claude so staging /plan attaches P0_CROSS -> R0_CROSS (handoffInjected = true).
  assert.equal((await api('PATCH', `/api/leads/${leadCross.id}`, { provider: 'claude' })).status, 200);

  // On leadSteer, start an uncommitted prompt P1 held before init so force-steering /fix-bug attaches P1 (handoffInjected = true).
  holdBeforeInit = true;
  const P1_STEER = 'F1A_UNCOMMITTED_STEERED_P1_9012';
  await api('POST', `/api/leads/${leadSteer.id}/message`, { text: P1_STEER, mode: 'ACT' });
  await until(() => claudeSpawns.length === 2, { label: 'uncommitted P1 spawned on leadSteer' });

  // 2. Send Turn 1 (T1) on both leads and hold AFTER init so turn_accepted persists T1.session on Account A with T1.handoffInjected === true.
  holdBeforeInit = false;
  holdAfterInit = true;
  const T1_CROSS = '/plan D1_SLASH_9002';
  const T1_STEER = '/fix-bug D1_SKILL_9013';
  await api('POST', `/api/leads/${leadCross.id}/message`, { text: T1_CROSS, mode: 'ACT' });
  await api('POST', `/api/leads/${leadSteer.id}/message`, {
    text: T1_STEER,
    busyAction: 'steer',
    expectedReplyId: 'force-interrupt',
    mode: 'ACT',
  });

  await until(() => {
    const persisted = readHarnessState(dir);
    const pCross = persisted.leads.find((l) => l.id === leadCross.id);
    const pSteer = persisted.leads.find((l) => l.id === leadSteer.id);
    return pCross?.inflight?.session?.accountId === 'acc-claude-local'
      && pCross?.inflight?.handoffInjected === true
      && pSteer?.inflight?.session?.accountId === 'acc-claude-local'
      && pSteer?.inflight?.handoffInjected === true;
  }, { label: 'handoff-injected T1 turns accepted on Account A' });

  // 3. Make Account A unusable while Account B is enabled, and restart the hub.
  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-claude-b', enabled: true })).status, 200);
  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-claude-local', enabled: false })).status, 200);

  await hub.close();
  hub = null;
  holdAfterInit = false;
  claudeSpawns.length = 0;

  hub = makeHub();
  listen = await hub.listen();
  token = readOperatorToken(dir);

  await until(async () => (
    claudeSpawns.length === 2
    && (await api('GET', `/api/leads/${leadCross.id}`)).json.lead?.status === 'ready'
    && (await api('GET', `/api/leads/${leadSteer.id}`)).json.lead?.status === 'ready'
  ), { label: 'recovered T1 turns completed on Account B' });

  const recCrossT1 = claudeSpawns.find((s) => s.prompt.includes('D1_SLASH_9002'));
  const recSteerT1 = claudeSpawns.find((s) => s.prompt.includes('D1_SKILL_9013'));
  assert.ok(recCrossT1, 'expected recovered /plan T1 on Account B');
  assert.ok(recSteerT1, 'expected recovered /fix-bug T1 on Account B');
  assert.equal(recCrossT1.configDir, profB);
  assert.equal(recCrossT1.resumed, null);
  assert.equal(recSteerT1.configDir, profB);
  assert.equal(recSteerT1.resumed, null);

  // 4. Send normal Turn 2 (T2) on Account B (--resume sidB) for both leads.
  claudeSpawns.length = 0;
  const T2_CROSS = 'F1A_CROSS_NORMAL_T2_9003';
  const T2_STEER = 'F1A_STEER_NORMAL_T2_9014';
  await api('POST', `/api/leads/${leadCross.id}/message`, { text: T2_CROSS, mode: 'ACT' });
  await api('POST', `/api/leads/${leadSteer.id}/message`, { text: T2_STEER, mode: 'ACT' });
  await until(async () => (
    claudeSpawns.length === 2
    && (await api('GET', `/api/leads/${leadCross.id}`)).json.lead?.status === 'ready'
    && (await api('GET', `/api/leads/${leadSteer.id}`)).json.lead?.status === 'ready'
  ), { label: 'normal T2 turns completed on Account B' });

  const t2Cross = claudeSpawns.find((s) => s.prompt.includes(T2_CROSS));
  const t2Steer = claudeSpawns.find((s) => s.prompt.includes(T2_STEER));
  assert.ok(t2Cross, 'expected T2 spawn for leadCross');
  assert.ok(t2Steer, 'expected T2 spawn for leadSteer');
  assert.equal(t2Cross.resumed, recCrossT1.sid, 'T2 on leadCross must resume Account B conversation sidB');
  assert.equal(t2Steer.resumed, recSteerT1.sid, 'T2 on leadSteer must resume Account B conversation sidB');

  // Verify P0 -> R0 on leadCross was delivered once on T1 (sidB) and 0 times on T2 (--resume sidB).
  const crossT1HasP0 = countOccurrences(recCrossT1.prompt, P0_CROSS);
  const crossT2HasP0 = countOccurrences(t2Cross.prompt, P0_CROSS);
  const crossTotalP0OnSameConv = crossT1HasP0 + crossT2HasP0;
  assert.equal(crossT1HasP0, 1, `Expected ${P0_CROSS} once on recovered T1 (got ${crossT1HasP0}):\n${recCrossT1.prompt}`);
  assert.equal(crossT2HasP0, 0, `Expected ${P0_CROSS} 0 times on T2 resuming ${recCrossT1.sid} (got ${crossT2HasP0}):\n${t2Cross.prompt}`);
  assert.equal(crossTotalP0OnSameConv, 1, `Expected totalP0OnSameConv === 1 on ${recCrossT1.sid}, got ${crossTotalP0OnSameConv}`);
  assert.equal(countOccurrences(recCrossT1.prompt, R0_CROSS) + countOccurrences(t2Cross.prompt, R0_CROSS), 1);

  // Verify P0 -> R0 and steered P1 on leadSteer were each delivered once on T1 (sidB) and 0 times on T2 (--resume sidB).
  const steerT1HasP0 = countOccurrences(recSteerT1.prompt, P0_STEER);
  const steerT2HasP0 = countOccurrences(t2Steer.prompt, P0_STEER);
  const steerT1HasP1 = countOccurrences(recSteerT1.prompt, P1_STEER);
  const steerT2HasP1 = countOccurrences(t2Steer.prompt, P1_STEER);
  assert.equal(steerT1HasP0, 1, `Expected ${P0_STEER} once on recovered T1 (got ${steerT1HasP0}):\n${recSteerT1.prompt}`);
  assert.equal(steerT2HasP0, 0, `Expected ${P0_STEER} 0 times on T2 resuming ${recSteerT1.sid} (got ${steerT2HasP0}):\n${t2Steer.prompt}`);
  assert.equal(steerT1HasP0 + steerT2HasP0, 1, `Expected totalP0OnSameConv === 1 on ${recSteerT1.sid}`);
  assert.equal(steerT1HasP1, 1, `Expected steered ${P1_STEER} once on recovered T1 (got ${steerT1HasP1}):\n${recSteerT1.prompt}`);
  assert.equal(steerT2HasP1, 0, `Expected steered ${P1_STEER} 0 times on T2 resuming ${recSteerT1.sid} (got ${steerT2HasP1}):\n${t2Steer.prompt}`);
  assert.equal(steerT1HasP1 + steerT2HasP1, 1, `Expected totalP1OnSameConv === 1 on ${recSteerT1.sid}`);
  assert.equal(countOccurrences(recSteerT1.prompt, R0_STEER) + countOccurrences(t2Steer.prompt, R0_STEER), 1);
});

test('Finding 1 Trigger 1B: slash turn that already carried handoff (turn.handoffInjected) hitting live missingConversationFailure on --resume delivers prior context once on recovered T1 and does not repeat it on T2', async (t) => {
  const dir = makeTempDir('th-u6-f1b-');
  const workDir = path.join(dir, 'work');
  const profA = path.join(dir, 'claude-prof-a');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(profA, { recursive: true, mode: 0o700 });

  let holdBeforeInit = false;
  let failResumeSid = null;
  let claudeSeq = 0;
  const claudeSpawns = [];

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
    readResources: () => ({ availableBytes: 24 * GiB, totalBytes: 48 * GiB, load1m: 0.4, cores: 16, cpuBusyPercent: 10 }),
    spawnImpl: (_bin, args = [], opts = {}) => {
      const proc = makeFakeProc();
      let stdinBuf = '';
      const resumed = getFlagArg(args, '--resume');
      proc.stdin.on('data', (chunk) => {
        stdinBuf += chunk.toString('utf8');
        if (!stdinBuf.includes('\n')) return;
        const prompt = extractStdinPrompt(stdinBuf);
        claudeSeq += 1;
        const sid = resumed || `00000000-0000-4000-8000-00000000912${claudeSeq}`;
        const reply = `CLAUDE_F1B_REPLY_912${claudeSeq}`;
        claudeSpawns.push({
          args: [...args],
          resumed,
          sid,
          reply,
          configDir: opts.env?.CLAUDE_CONFIG_DIR || null,
          prompt,
        });
        if (holdBeforeInit) return;
        if (resumed && failResumeSid && resumed === failResumeSid) {
          failResumeSid = null;
          proc.stdout.write(`${JSON.stringify({
            type: 'result',
            subtype: 'error_during_execution',
            is_error: true,
            session_id: resumed,
            result: `No conversation found with session ID: ${resumed}`,
          })}\n`);
          proc.exitCode = 1;
          setImmediate(() => {
            proc.emit('exit', 1, null);
            proc.emit('close', 1, null);
          });
          return;
        }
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

  const listen = await hub.listen();
  const token = readOperatorToken(dir);
  t.after(async () => {
    try { await hub.close(); } catch {}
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

  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-claude-local', profileDir: profA, enabled: true })).status, 200);

  const lead = (await api('POST', '/api/leads', {
    name: 'Finding 1B Live Missing Session Slash Lead',
    provider: 'claude',
    workspace: workDir,
  })).json.lead;

  // 1. Complete Turn 0 (P0 -> R0) on Account A (sidA).
  const P0 = 'F1B_LIVE_MISSING_P0_9021';
  await api('POST', `/api/leads/${lead.id}/message`, { text: P0, mode: 'ACT' });
  await until(async () => (
    claudeSpawns.length === 1
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'Turn 0 completed on sidA' });
  const sidA = claudeSpawns[0].sid;
  const R0 = claudeSpawns[0].reply;

  // 2. Start an unstarted prompt P1 held before init, then force-steer /plan T1 so T1.handoffInjected === true on --resume sidA.
  holdBeforeInit = true;
  const P1 = 'F1B_STEERED_UNCOMMITTED_P1_9022';
  await api('POST', `/api/leads/${lead.id}/message`, { text: P1, mode: 'ACT' });
  await until(() => claudeSpawns.length === 2, { label: 'uncommitted P1 spawned' });

  // 3. Arm missingConversationFailure on --resume sidA so continueAfterProviderError relaunches via recoveryHandoff.
  holdBeforeInit = false;
  failResumeSid = sidA;
  const T1 = '/plan D1B_LIVE_MISSING_SLASH_9023';
  await api('POST', `/api/leads/${lead.id}/message`, {
    text: T1,
    busyAction: 'steer',
    expectedReplyId: 'force-interrupt',
    mode: 'ACT',
  });
  await until(async () => (
    claudeSpawns.length === 4
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'T1 recovered from missingConversationFailure into fresh session' });

  const failedResumeAttempt = claudeSpawns[2];
  const recoveredFreshAttempt = claudeSpawns[3];
  assert.equal(failedResumeAttempt.resumed, sidA);
  assert.equal(recoveredFreshAttempt.resumed, null, 'recoveryHandoff attempt must start a fresh conversation');
  const freshSid = recoveredFreshAttempt.sid;

  // 4. Send normal Turn 2 (T2) on --resume freshSid.
  const T2 = 'F1B_NORMAL_FOLLOWUP_T2_9024';
  await api('POST', `/api/leads/${lead.id}/message`, { text: T2, mode: 'ACT' });
  await until(async () => (
    claudeSpawns.length === 5
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'T2 completed on freshSid' });
  const t2Spawn = claudeSpawns[4];
  assert.equal(t2Spawn.resumed, freshSid);

  const t1HasP0 = countOccurrences(recoveredFreshAttempt.prompt, P0);
  const t2HasP0 = countOccurrences(t2Spawn.prompt, P0);
  const t1HasP1 = countOccurrences(recoveredFreshAttempt.prompt, P1);
  const t2HasP1 = countOccurrences(t2Spawn.prompt, P1);
  assert.equal(t1HasP0, 1, `Expected ${P0} once on recovered fresh T1 (got ${t1HasP0}):\n${recoveredFreshAttempt.prompt}`);
  assert.equal(t2HasP0, 0, `Expected ${P0} 0 times on T2 resuming ${freshSid} (got ${t2HasP0}):\n${t2Spawn.prompt}`);
  assert.equal(t1HasP0 + t2HasP0, 1, `Expected totalP0OnSameConv === 1 on ${freshSid}`);
  assert.equal(t1HasP1, 1, `Expected ${P1} once on recovered fresh T1 (got ${t1HasP1}):\n${recoveredFreshAttempt.prompt}`);
  assert.equal(t2HasP1, 0, `Expected ${P1} 0 times on T2 resuming ${freshSid} (got ${t2HasP1}):\n${t2Spawn.prompt}`);
  assert.equal(t1HasP1 + t2HasP1, 1, `Expected totalP1OnSameConv === 1 on ${freshSid}`);
  assert.equal(countOccurrences(recoveredFreshAttempt.prompt, R0) + countOccurrences(t2Spawn.prompt, R0), 1);
});

test('Finding 2 Trigger 2A: recovered native slash turn whose restart-recovery attempt hits a subscription limit and fails over to another account clears pendingHandoff* so P0 is not repeated on T2', async (t) => {
  const dir = makeTempDir('th-u6-f2a-');
  const workDir = path.join(dir, 'work');
  const profA = path.join(dir, 'claude-prof-a');
  const profB = path.join(dir, 'claude-prof-b');
  const profC = path.join(dir, 'claude-prof-c');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(profA, { recursive: true, mode: 0o700 });
  fs.mkdirSync(profB, { recursive: true, mode: 0o700 });
  fs.mkdirSync(profC, { recursive: true, mode: 0o700 });

  let holdAfterInit = false;
  let limitNextSpawnAfterRestart = false;
  let claudeSeq = 0;
  const claudeSpawns = [];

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
    readResources: () => ({ availableBytes: 24 * GiB, totalBytes: 48 * GiB, load1m: 0.4, cores: 16, cpuBusyPercent: 10 }),
    spawnImpl: (_bin, args = [], opts = {}) => {
      const proc = makeFakeProc();
      let stdinBuf = '';
      const resumed = getFlagArg(args, '--resume');
      proc.stdin.on('data', (chunk) => {
        stdinBuf += chunk.toString('utf8');
        if (!stdinBuf.includes('\n')) return;
        const prompt = extractStdinPrompt(stdinBuf);
        claudeSeq += 1;
        const sid = resumed || `00000000-0000-4000-8000-00000000920${claudeSeq}`;
        const reply = `CLAUDE_F2A_REPLY_920${claudeSeq}`;
        const configDir = opts.env?.CLAUDE_CONFIG_DIR || null;
        const hitLimit = limitNextSpawnAfterRestart;
        if (hitLimit) limitNextSpawnAfterRestart = false;
        claudeSpawns.push({
          args: [...args],
          resumed,
          sid,
          reply,
          configDir,
          hitLimit,
          prompt,
        });
        proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: sid })}\n`);
        if (holdAfterInit) return;
        if (hitLimit) {
          proc.stdout.write(`${JSON.stringify({
            type: 'result',
            subtype: 'success',
            is_error: true,
            session_id: sid,
            apiError: 'usage_limit_reached',
            result: '5-hour usage limit reached. Resets in 2 hours.',
          })}\n`);
          proc.exitCode = 1;
          setImmediate(() => {
            proc.emit('exit', 1, null);
            proc.emit('close', 1, null);
          });
          return;
        }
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

  // Start with Account A enabled and Accounts B & C disabled so Turn 0 and Turn 1 bind to Account A.
  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-claude-local', profileDir: profA, enabled: true })).status, 200);
  assert.equal((await api('POST', '/api/telogins', { action: 'add', provider: 'claude', id: 'acc-claude-b', label: 'Claude B', profileDir: profB, enabled: false })).status, 200);
  assert.equal((await api('POST', '/api/telogins', { action: 'add', provider: 'claude', id: 'acc-claude-c', label: 'Claude C', profileDir: profC, enabled: false })).status, 200);

  const lead = (await api('POST', '/api/leads', {
    name: 'Finding 2A Subscription Limit Failover Lead',
    provider: 'claude',
    workspace: workDir,
  })).json.lead;

  // 1. Complete Turn 0 (P0 -> R0) on Account A (sidA).
  const P0 = 'F2A_PRIOR_P0_9101';
  await api('POST', `/api/leads/${lead.id}/message`, { text: P0, mode: 'ACT' });
  await until(async () => (
    claudeSpawns.length === 1
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'Turn 0 completed on Account A' });
  const sidA = claudeSpawns[0].sid;
  const R0 = claudeSpawns[0].reply;
  assert.equal(claudeSpawns[0].configDir, profA);

  // 2. Start native slash command T1 (/plan ...) on --resume sidA (!handoffInjected) and hold AFTER init.
  holdAfterInit = true;
  const T1 = '/plan D2_SLASH_9102';
  await api('POST', `/api/leads/${lead.id}/message`, { text: T1, mode: 'ACT' });
  await until(() => {
    const persisted = readHarnessState(dir);
    const pLead = persisted.leads.find((l) => l.id === lead.id);
    return pLead?.inflight?.session?.threadId === sidA
      && pLead?.inflight?.session?.accountId === 'acc-claude-local'
      && !pLead.inflight.handoffInjected;
  }, { label: 'T1 slash turn accepted on Account A' });

  // 3. Disable Account A, enable Accounts B and C, arm a subscription limit on Attempt 1 after restart, and restart hub.
  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-claude-b', enabled: true })).status, 200);
  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-claude-c', enabled: true })).status, 200);
  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-claude-local', enabled: false })).status, 200);

  await hub.close();
  hub = null;
  holdAfterInit = false;
  limitNextSpawnAfterRestart = true;
  claudeSpawns.length = 0;

  hub = makeHub();
  listen = await hub.listen();
  token = readOperatorToken(dir);

  await until(async () => (
    claudeSpawns.length === 2
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'recovered T1 failed over from Account B limit to Account C and completed' });

  const attempt1 = claudeSpawns[0];
  const attempt2 = claudeSpawns[1];
  assert.equal(attempt1.hitLimit, true);
  assert.equal(attempt1.prompt, T1, `Expected Attempt 1 recoveredSlash to run as typed:\n${attempt1.prompt}`);
  assert.notEqual(attempt1.configDir, profA);
  assert.notEqual(attempt2.configDir, profA);
  assert.notEqual(attempt2.configDir, attempt1.configDir, 'Attempt 2 must fail over onto the remaining enabled account');
  assert.equal(attempt2.resumed, null, 'Failover Attempt 2 on Account C must start a fresh conversation sidC');
  const sidC = attempt2.sid;

  // 4. Send normal Turn 2 (T2) on --resume sidC.
  const T2 = 'F2A_NORMAL_FOLLOWUP_T2_9103';
  await api('POST', `/api/leads/${lead.id}/message`, { text: T2, mode: 'ACT' });
  await until(async () => (
    claudeSpawns.length === 3
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'Turn 2 completed on Account C' });

  const t2Spawn = claudeSpawns[2];
  assert.equal(t2Spawn.configDir, attempt2.configDir);
  assert.equal(t2Spawn.resumed, sidC, 'Turn 2 must resume failover conversation sidC');

  const t1HasP0 = countOccurrences(attempt2.prompt, P0);
  const t2HasP0 = countOccurrences(t2Spawn.prompt, P0);
  const totalP0OnSameConv = t1HasP0 + t2HasP0;
  assert.equal(t1HasP0, 1, `Expected ${P0} once on failover Attempt 2 (sidC), got ${t1HasP0}:\n${attempt2.prompt}`);
  assert.equal(t2HasP0, 0, `Expected ${P0} 0 times on T2 resuming ${sidC}, got ${t2HasP0}:\n${t2Spawn.prompt}`);
  assert.equal(totalP0OnSameConv, 1, `Expected totalP0OnSameConv === 1 on failover conversation ${sidC}, got ${totalP0OnSameConv}`);
  assert.equal(countOccurrences(attempt2.prompt, R0) + countOccurrences(t2Spawn.prompt, R0), 1);
});

test('Finding 2 Trigger 2B: recovered native slash turn whose restart-recovery attempt hits model capacity and retries via modelOverride clears pendingHandoff* so P0 is not repeated on T2', async (t) => {
  const dir = makeTempDir('th-u6-f2b-');
  const workDir = path.join(dir, 'work');
  const profA = path.join(dir, 'agy-prof-a');
  const profB = path.join(dir, 'agy-prof-b');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(profA, { recursive: true, mode: 0o700 });
  fs.mkdirSync(profB, { recursive: true, mode: 0o700 });

  let holdAfterInit = false;
  let capacityFailNextAfterRestart = false;
  let agySeq = 0;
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
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'agy', healthy: true }),
    readResources: () => ({ availableBytes: 24 * GiB, totalBytes: 48 * GiB, load1m: 0.4, cores: 16, cpuBusyPercent: 10 }),
    spawnImpl: (_bin, args = [], opts = {}) => {
      const proc = makeFakeProc();
      let stdinBuf = '';
      const resumed = getFlagArg(args, '--conversation') || getFlagArg(args, '--resume');
      const modelArg = getFlagArg(args, '--model');
      proc.stdin.on('data', (chunk) => {
        stdinBuf += chunk.toString('utf8');
        if (!stdinBuf.includes('\n')) return;
        const prompt = extractStdinPrompt(stdinBuf);
        agySeq += 1;
        const sid = resumed || `agy-u6-f2b-sid-${agySeq}`;
        const reply = `AGY_F2B_REPLY_${agySeq}`;
        const homeDir = opts.env?.HOME || null;
        const hitCapacity = capacityFailNextAfterRestart;
        if (hitCapacity) capacityFailNextAfterRestart = false;
        agySpawns.push({
          args: [...args],
          resumed,
          modelArg,
          sid,
          reply,
          homeDir,
          hitCapacity,
          prompt,
        });
        proc.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: sid, init: { model: modelArg || 'gemini-4-neon-high' } })}\n`);
        if (holdAfterInit) return;
        if (hitCapacity) {
          proc.stdout.write(`${JSON.stringify({
            event: 'result',
            result: {
              status: 'ERROR',
              error: 'MODEL_CAPACITY_EXHAUSTED: selected model is currently at capacity',
            },
          })}\n`);
          proc.exitCode = 1;
          setImmediate(() => {
            proc.emit('exit', 1, null);
            proc.emit('close', 1, null);
          });
          return;
        }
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

  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-antigravity-local', profileDir: profA, enabled: true })).status, 200);
  assert.equal((await api('POST', '/api/telogins', { action: 'add', provider: 'antigravity', id: 'acc-agy-b', label: 'Antigravity B', profileDir: profB, enabled: false })).status, 200);

  const lead = (await api('POST', '/api/leads', {
    name: 'Finding 2B Model Capacity Retry Lead',
    provider: 'antigravity',
    workspace: workDir,
  })).json.lead;

  // 1. Complete Turn 0 (P0 -> R0) on Antigravity Account A (sidA).
  const P0 = 'F2B_PRIOR_P0_9201';
  await api('POST', `/api/leads/${lead.id}/message`, { text: P0, mode: 'ACT' });
  await until(async () => (
    agySpawns.length === 1
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'Antigravity Turn 0 completed on Account A' });
  const sidA = agySpawns[0].sid;
  const R0 = agySpawns[0].reply;
  assert.equal(agySpawns[0].homeDir, profA);

  // 2. Start native slash command T1 (/plan ...) on --conversation sidA (!handoffInjected) and hold AFTER init.
  holdAfterInit = true;
  const T1 = '/plan D2B_SLASH_9202';
  await api('POST', `/api/leads/${lead.id}/message`, { text: T1, mode: 'ACT' });
  await until(() => {
    const persisted = readHarnessState(dir);
    const pLead = persisted.leads.find((l) => l.id === lead.id);
    return pLead?.inflight?.session?.threadId === sidA
      && pLead?.inflight?.session?.accountId === 'acc-antigravity-local'
      && !pLead.inflight.handoffInjected;
  }, { label: 'Antigravity T1 slash turn accepted on Account A' });

  // 3. Disable Account A, enable Account B, arm MODEL_CAPACITY_EXHAUSTED on Attempt 1, and restart hub.
  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-agy-b', enabled: true })).status, 200);
  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-antigravity-local', enabled: false })).status, 200);

  await hub.close();
  hub = null;
  holdAfterInit = false;
  capacityFailNextAfterRestart = true;
  agySpawns.length = 0;

  hub = makeHub();
  listen = await hub.listen();
  token = readOperatorToken(dir);

  await until(async () => (
    agySpawns.length === 2
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'recovered Antigravity T1 retried via modelOverride and completed on Account B' });

  const attempt1 = agySpawns[0];
  const attempt2 = agySpawns[1];
  assert.equal(attempt1.homeDir, profB);
  assert.equal(attempt1.hitCapacity, true);
  assert.equal(attempt1.prompt, T1, `Expected Attempt 1 recoveredSlash to run as typed:\n${attempt1.prompt}`);
  assert.equal(attempt2.homeDir, profB);
  assert.notEqual(attempt2.modelArg, attempt1.modelArg, 'Attempt 2 must run with modelOverride fallback model');
  assert.equal(attempt2.resumed, null, 'modelOverride Attempt 2 must start a fresh conversation sidB2');
  const sidB2 = attempt2.sid;

  // 4. Send normal Turn 2 (T2) on --conversation sidB2.
  const T2 = 'F2B_NORMAL_FOLLOWUP_T2_9203';
  await api('POST', `/api/leads/${lead.id}/message`, { text: T2, mode: 'ACT' });
  await until(async () => (
    agySpawns.length === 3
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'Turn 2 completed on Account B sidB2' });

  const t2Spawn = agySpawns[2];
  assert.equal(t2Spawn.homeDir, profB);
  assert.equal(t2Spawn.resumed, sidB2, 'Turn 2 must resume modelOverride conversation sidB2');

  const t1HasP0 = countOccurrences(attempt2.prompt, P0);
  const t2HasP0 = countOccurrences(t2Spawn.prompt, P0);
  const totalP0OnSameConv = t1HasP0 + t2HasP0;
  assert.equal(t1HasP0, 1, `Expected ${P0} once on modelOverride Attempt 2 (sidB2), got ${t1HasP0}:\n${attempt2.prompt}`);
  assert.equal(t2HasP0, 0, `Expected ${P0} 0 times on T2 resuming ${sidB2}, got ${t2HasP0}:\n${t2Spawn.prompt}`);
  assert.equal(totalP0OnSameConv, 1, `Expected totalP0OnSameConv === 1 on ${sidB2}, got ${totalP0OnSameConv}`);
  assert.equal(countOccurrences(attempt2.prompt, R0) + countOccurrences(t2Spawn.prompt, R0), 1);
});

test('Finding 3 Trigger 3A: normal prompts starting with "/" (Unix file paths, comments) recovered across hub restart onto another account are not misclassified as slash commands and receive P0 -> R0 on T1', async (t) => {
  const dir = makeTempDir('th-u6-f3a-');
  const workDir = path.join(dir, 'work');
  const profA = path.join(dir, 'claude-prof-a');
  const profB = path.join(dir, 'claude-prof-b');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(profA, { recursive: true, mode: 0o700 });
  fs.mkdirSync(profB, { recursive: true, mode: 0o700 });

  let holdAfterInit = false;
  let claudeSeq = 0;
  const claudeSpawns = [];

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
    readResources: () => ({ availableBytes: 24 * GiB, totalBytes: 48 * GiB, load1m: 0.4, cores: 16, cpuBusyPercent: 10 }),
    spawnImpl: (_bin, args = [], opts = {}) => {
      const proc = makeFakeProc();
      let stdinBuf = '';
      const resumed = getFlagArg(args, '--resume');
      proc.stdin.on('data', (chunk) => {
        stdinBuf += chunk.toString('utf8');
        if (!stdinBuf.includes('\n')) return;
        const prompt = extractStdinPrompt(stdinBuf);
        claudeSeq += 1;
        const sid = resumed || `00000000-0000-4000-8000-00000000930${claudeSeq}`;
        const reply = `CLAUDE_F3A_REPLY_930${claudeSeq}`;
        claudeSpawns.push({
          args: [...args],
          resumed,
          sid,
          reply,
          configDir: opts.env?.CLAUDE_CONFIG_DIR || null,
          prompt,
        });
        proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: sid })}\n`);
        if (holdAfterInit) return;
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

  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-claude-local', profileDir: profA, enabled: true })).status, 200);
  assert.equal((await api('POST', '/api/telogins', { action: 'add', provider: 'claude', id: 'acc-claude-b', label: 'Claude B', profileDir: profB, enabled: false })).status, 200);

  const leadPath = (await api('POST', '/api/leads', {
    name: 'Finding 3A Unix File Path Lead',
    provider: 'claude',
    workspace: workDir,
  })).json.lead;

  const leadComment = (await api('POST', '/api/leads', {
    name: 'Finding 3A Leading Slash Comment Lead',
    provider: 'claude',
    workspace: workDir,
  })).json.lead;

  // 1. Complete Turn 0 (P0 -> R0) on Account A for both leads.
  const P0_PATH = 'F3A_PATH_PRIOR_P0_9301';
  const P0_COMMENT = 'F3A_COMMENT_PRIOR_P0_9311';
  await api('POST', `/api/leads/${leadPath.id}/message`, { text: P0_PATH, mode: 'ACT' });
  await api('POST', `/api/leads/${leadComment.id}/message`, { text: P0_COMMENT, mode: 'ACT' });
  await until(async () => (
    claudeSpawns.length === 2
    && (await api('GET', `/api/leads/${leadPath.id}`)).json.lead?.status === 'ready'
    && (await api('GET', `/api/leads/${leadComment.id}`)).json.lead?.status === 'ready'
  ), { label: 'Turn 0 completed on Account A for both leads' });

  const t0Path = claudeSpawns.find((s) => s.prompt.includes(P0_PATH));
  const t0Comment = claudeSpawns.find((s) => s.prompt.includes(P0_COMMENT));

  // 2. Send normal prompts starting with "/" (Unix file path & C-style comment) on --resume sidA and hold AFTER init.
  holdAfterInit = true;
  const T1_PATH = '/home/user/src/auth.mjs throws TypeError — apply Turn 0 fix 9302';
  const T1_COMMENT = '/* auth.mjs:42 */ throws TypeError — apply Turn 0 fix 9312';
  await api('POST', `/api/leads/${leadPath.id}/message`, { text: T1_PATH, mode: 'ACT' });
  await api('POST', `/api/leads/${leadComment.id}/message`, { text: T1_COMMENT, mode: 'ACT' });
  await until(() => {
    const persisted = readHarnessState(dir);
    const pPath = persisted.leads.find((l) => l.id === leadPath.id);
    const pComment = persisted.leads.find((l) => l.id === leadComment.id);
    return pPath?.inflight?.session?.threadId === t0Path.sid
      && pComment?.inflight?.session?.threadId === t0Comment.sid;
  }, { label: 'leading-slash normal T1 turns accepted on Account A' });

  // 3. Disable Account A, enable Account B, and restart hub.
  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-claude-b', enabled: true })).status, 200);
  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-claude-local', enabled: false })).status, 200);

  await hub.close();
  hub = null;
  holdAfterInit = false;
  claudeSpawns.length = 0;

  hub = makeHub();
  listen = await hub.listen();
  token = readOperatorToken(dir);

  await until(async () => (
    claudeSpawns.length === 2
    && (await api('GET', `/api/leads/${leadPath.id}`)).json.lead?.status === 'ready'
    && (await api('GET', `/api/leads/${leadComment.id}`)).json.lead?.status === 'ready'
  ), { label: 'recovered T1 turns completed on Account B' });

  const recPathT1 = claudeSpawns.find((s) => s.prompt.includes('9302'));
  const recCommentT1 = claudeSpawns.find((s) => s.prompt.includes('9312'));
  assert.ok(recPathT1, 'expected recovered file-path T1 on Account B');
  assert.ok(recCommentT1, 'expected recovered comment T1 on Account B');
  assert.equal(recPathT1.configDir, profB);
  assert.equal(recPathT1.resumed, null);
  assert.equal(recCommentT1.configDir, profB);
  assert.equal(recCommentT1.resumed, null);

  // 4. Send normal Turn 2 (T2) on --resume sidB.
  claudeSpawns.length = 0;
  const T2_PATH = 'F3A_PATH_FOLLOWUP_T2_9303';
  const T2_COMMENT = 'F3A_COMMENT_FOLLOWUP_T2_9313';
  await api('POST', `/api/leads/${leadPath.id}/message`, { text: T2_PATH, mode: 'ACT' });
  await api('POST', `/api/leads/${leadComment.id}/message`, { text: T2_COMMENT, mode: 'ACT' });
  await until(async () => (
    claudeSpawns.length === 2
    && (await api('GET', `/api/leads/${leadPath.id}`)).json.lead?.status === 'ready'
    && (await api('GET', `/api/leads/${leadComment.id}`)).json.lead?.status === 'ready'
  ), { label: 'Turn 2 completed on Account B for both leads' });

  const t2Path = claudeSpawns.find((s) => s.prompt.includes(T2_PATH));
  const t2Comment = claudeSpawns.find((s) => s.prompt.includes(T2_COMMENT));
  assert.equal(t2Path.resumed, recPathT1.sid);
  assert.equal(t2Comment.resumed, recCommentT1.sid);

  // Verify T1 received P0 -> R0 in chronological order (t1HasP0 === 1, t2HasP0 === 0, totalP0OnSameConv === 1).
  const pathT1HasP0 = countOccurrences(recPathT1.prompt, P0_PATH);
  const pathT2HasP0 = countOccurrences(t2Path.prompt, P0_PATH);
  assert.equal(pathT1HasP0, 1, `Expected Unix-path T1 on Account B to receive ${P0_PATH} once (got ${pathT1HasP0}):\n${recPathT1.prompt}`);
  assert.equal(pathT2HasP0, 0, `Expected T2 not to receive delayed ${P0_PATH} (got ${pathT2HasP0}):\n${t2Path.prompt}`);
  assert.equal(pathT1HasP0 + pathT2HasP0, 1);
  assert.equal(countOccurrences(recPathT1.prompt, t0Path.reply), 1);
  assert.equal(countOccurrences(t2Path.prompt, t0Path.reply), 0);

  const commentT1HasP0 = countOccurrences(recCommentT1.prompt, P0_COMMENT);
  const commentT2HasP0 = countOccurrences(t2Comment.prompt, P0_COMMENT);
  assert.equal(commentT1HasP0, 1, `Expected comment T1 on Account B to receive ${P0_COMMENT} once (got ${commentT1HasP0}):\n${recCommentT1.prompt}`);
  assert.equal(commentT2HasP0, 0, `Expected T2 not to receive delayed ${P0_COMMENT} (got ${commentT2HasP0}):\n${t2Comment.prompt}`);
  assert.equal(commentT1HasP0 + commentT2HasP0, 1);
  assert.equal(countOccurrences(recCommentT1.prompt, t0Comment.reply), 1);
  assert.equal(countOccurrences(t2Comment.prompt, t0Comment.reply), 0);
});

test('Finding 3 Trigger 3B: normal prompt starting with "/" (API route path) hitting live missingConversationFailure on --resume receives P0 -> R0 on recovered T1 rather than deferring out of order to T2', async (t) => {
  const dir = makeTempDir('th-u6-f3b-');
  const workDir = path.join(dir, 'work');
  const profA = path.join(dir, 'claude-prof-a');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(profA, { recursive: true, mode: 0o700 });

  let failResumeSid = null;
  let claudeSeq = 0;
  const claudeSpawns = [];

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
    readResources: () => ({ availableBytes: 24 * GiB, totalBytes: 48 * GiB, load1m: 0.4, cores: 16, cpuBusyPercent: 10 }),
    spawnImpl: (_bin, args = [], opts = {}) => {
      const proc = makeFakeProc();
      let stdinBuf = '';
      const resumed = getFlagArg(args, '--resume');
      proc.stdin.on('data', (chunk) => {
        stdinBuf += chunk.toString('utf8');
        if (!stdinBuf.includes('\n')) return;
        const prompt = extractStdinPrompt(stdinBuf);
        claudeSeq += 1;
        const sid = resumed || `00000000-0000-4000-8000-00000000932${claudeSeq}`;
        const reply = `CLAUDE_F3B_REPLY_932${claudeSeq}`;
        claudeSpawns.push({
          args: [...args],
          resumed,
          sid,
          reply,
          configDir: opts.env?.CLAUDE_CONFIG_DIR || null,
          prompt,
        });
        if (resumed && failResumeSid && resumed === failResumeSid) {
          failResumeSid = null;
          proc.stdout.write(`${JSON.stringify({
            type: 'result',
            subtype: 'error_during_execution',
            is_error: true,
            session_id: resumed,
            result: `No conversation found with session ID: ${resumed}`,
          })}\n`);
          proc.exitCode = 1;
          setImmediate(() => {
            proc.emit('exit', 1, null);
            proc.emit('close', 1, null);
          });
          return;
        }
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

  const listen = await hub.listen();
  const token = readOperatorToken(dir);
  t.after(async () => {
    try { await hub.close(); } catch {}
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

  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-claude-local', profileDir: profA, enabled: true })).status, 200);

  const lead = (await api('POST', '/api/leads', {
    name: 'Finding 3B API Route Missing Session Lead',
    provider: 'claude',
    workspace: workDir,
  })).json.lead;

  // 1. Complete Turn 0 (P0 -> R0) on Account A (sidA).
  const P0 = 'F3B_API_PATH_PRIOR_P0_9321';
  await api('POST', `/api/leads/${lead.id}/message`, { text: P0, mode: 'ACT' });
  await until(async () => (
    claudeSpawns.length === 1
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'Turn 0 completed on sidA' });
  const sidA = claudeSpawns[0].sid;
  const R0 = claudeSpawns[0].reply;

  // 2. Send API-path normal prompt T1 on --resume sidA while arming missingConversationFailure.
  failResumeSid = sidA;
  const T1 = '/api/v1/leads/session returns HTTP 500 — apply Turn 0 fix 9322';
  await api('POST', `/api/leads/${lead.id}/message`, { text: T1, mode: 'ACT' });
  await until(async () => (
    claudeSpawns.length === 3
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'API-path T1 recovered from missingConversationFailure into fresh session' });

  const failedResume = claudeSpawns[1];
  const recoveredT1 = claudeSpawns[2];
  assert.equal(failedResume.resumed, sidA);
  assert.equal(recoveredT1.resumed, null);
  const freshSid = recoveredT1.sid;

  // 3. Send normal Turn 2 (T2) on --resume freshSid.
  const T2 = 'F3B_API_PATH_FOLLOWUP_T2_9323';
  await api('POST', `/api/leads/${lead.id}/message`, { text: T2, mode: 'ACT' });
  await until(async () => (
    claudeSpawns.length === 4
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'Turn 2 completed on freshSid' });
  const t2Spawn = claudeSpawns[3];
  assert.equal(t2Spawn.resumed, freshSid);

  const t1HasP0 = countOccurrences(recoveredT1.prompt, P0);
  const t2HasP0 = countOccurrences(t2Spawn.prompt, P0);
  assert.equal(t1HasP0, 1, `Expected recovered API-path T1 to receive ${P0} once (got ${t1HasP0}):\n${recoveredT1.prompt}`);
  assert.equal(t2HasP0, 0, `Expected T2 not to receive delayed ${P0} (got ${t2HasP0}):\n${t2Spawn.prompt}`);
  assert.equal(t1HasP0 + t2HasP0, 1);
  assert.equal(countOccurrences(recoveredT1.prompt, R0), 1);
  assert.equal(countOccurrences(t2Spawn.prompt, R0), 0);
});
