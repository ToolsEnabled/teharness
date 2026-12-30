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

function makeFakeProc({ killDelayMs = 0, getKillHoldPromise = null, onKill = null } = {}) {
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
      const holdPromise = typeof getKillHoldPromise === 'function' ? getKillHoldPromise(this) : null;
      if (holdPromise) {
        Promise.resolve(holdPromise).then(() => setImmediate(finish));
      } else if (killDelayMs > 0) {
        setTimeout(finish, killDelayMs);
      } else {
        setImmediate(finish);
      }
      return true;
    },
  });
}

test('Section B Finding 1 Trigger 1A: post-accept account switch across Restart #2 + CODEX_THREAD_RESUME_REJECTED replacementPrompt on old account does not wipe pendingHandoff* for the switched account', async (t) => {
  const dir = makeTempDir('th-u8-f1a-');
  const workDir = path.join(dir, 'work');
  const profA = path.join(dir, 'codex-prof-a');
  const profB = path.join(dir, 'codex-prof-b');
  const profC = path.join(dir, 'codex-prof-c');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(profA, { recursive: true, mode: 0o700 });
  fs.mkdirSync(profB, { recursive: true, mode: 0o700 });
  fs.mkdirSync(profC, { recursive: true, mode: 0o700 });

  let holdAfterTurnStarted = false;
  let rejectNextThreadResume = false;
  let codexThreadSeq = 0;
  let codexTurnSeq = 0;
  const codexResumeRejections = [];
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
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'codex', healthy: true }),
    readResources: () => ({ availableBytes: 24 * GiB, totalBytes: 48 * GiB, load1m: 0.4, cores: 16, cpuBusyPercent: 10 }),
    spawnImpl: (_bin, _args = [], opts = {}) => {
      const proc = makeFakeProc();
      const codexHome = opts.env?.CODEX_HOME || null;
      let buf = '';
      let activeTid = null;
      let wasResumed = false;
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
          } else if (msg.method === 'thread/start') {
            codexThreadSeq += 1;
            activeTid = `thr-u8-f1a-${codexThreadSeq}`;
            wasResumed = false;
            proc.stdout.write(`${JSON.stringify({ id: msg.id, result: { thread: { id: activeTid } } })}\n`);
          } else if (msg.method === 'thread/resume') {
            if (rejectNextThreadResume) {
              rejectNextThreadResume = false;
              const rejectedTid = msg.params?.threadId || null;
              codexResumeRejections.push({ threadId: rejectedTid, codexHome });
              proc.stdout.write(`${JSON.stringify({
                id: msg.id,
                error: { code: -32000, message: `Thread ${rejectedTid} could not be resumed` },
              })}\n`);
              continue;
            }
            activeTid = msg.params?.threadId || 'thr-u8-f1a-resumed';
            wasResumed = true;
            proc.stdout.write(`${JSON.stringify({ id: msg.id, result: { thread: { id: activeTid } } })}\n`);
          } else if (msg.method === 'turn/start') {
            codexTurnSeq += 1;
            const text = (msg.params?.input || []).map((p) => p?.text || '').join('\n');
            const turnId = `ct-u8-f1a-${codexTurnSeq}`;
            const reply = `CODEX_U8_F1A_REPLY_${codexTurnSeq}`;
            codexTurns.push({
              threadId: activeTid,
              wasResumed,
              codexHome,
              prompt: text,
              reply,
            });
            proc.stdout.write(`${JSON.stringify({ id: msg.id, result: { turn: { id: turnId } } })}\n`);
            proc.stdout.write(`${JSON.stringify({ method: 'turn/started', params: { threadId: activeTid, turn: { id: turnId, status: 'inProgress' } } })}\n`);
            if (holdAfterTurnStarted) continue;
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

  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-codex-local', profileDir: profA, enabled: true })).status, 200);
  assert.equal((await api('POST', '/api/telogins', { action: 'add', provider: 'codex', id: 'acc-codex-b', label: 'Codex B', profileDir: profB, enabled: false })).status, 200);
  assert.equal((await api('POST', '/api/telogins', { action: 'add', provider: 'codex', id: 'acc-codex-c', label: 'Codex C', profileDir: profC, enabled: false })).status, 200);

  const lead = (await api('POST', '/api/leads', {
    name: 'U8 Trigger 1A Double-Restart Switched-Account ReplacementPrompt Lead',
    provider: 'codex',
    workspace: workDir,
  })).json.lead;

  // 1. Complete Turn 0 (P0 -> R0) on Codex Account A (acc-codex-local, thrA).
  const P0 = 'U8_F1A_PRIOR_P0_8101';
  await api('POST', `/api/leads/${lead.id}/message`, { text: P0, mode: 'ACT' });
  await until(async () => (
    codexTurns.length === 1
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'Turn 0 completed on Codex Account A' });
  const thrA = codexTurns[0].threadId;
  const R0 = codexTurns[0].reply;
  assert.equal(codexTurns[0].codexHome, profA);
  assert.equal(codexTurns[0].wasResumed, false);

  // Start T1 = '/plan\nStep 1: design ...' on thread/resume thrA through turn_accepted and hold before completion.
  holdAfterTurnStarted = true;
  const T1_BODY = 'Step 1: design U8_F1A_PLAN_8102';
  const T1 = `/plan\n${T1_BODY}`;
  await api('POST', `/api/leads/${lead.id}/message`, { text: T1, mode: 'ACT' });
  await until(() => {
    const persisted = readHarnessState(dir);
    const pLead = persisted.leads.find((l) => l.id === lead.id);
    return codexTurns.length === 2
      && pLead?.inflight?.session?.threadId === thrA
      && pLead?.inflight?.session?.accountId === 'acc-codex-local'
      && !pLead.inflight.handoffInjected;
  }, { label: 'T1 /plan accepted on Codex Account A thrA' });
  assert.equal(codexTurns[1].codexHome, profA);
  assert.equal(codexTurns[1].wasResumed, true);
  assert.equal(codexTurns[1].threadId, thrA);

  // 2. Disable Account A while Accounts B and C are enabled, and restart the hub (Restart #1).
  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-codex-b', enabled: true })).status, 200);
  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-codex-c', enabled: true })).status, 200);
  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-codex-local', enabled: false })).status, 200);

  await hub.close();
  hub = null;
  codexTurns.length = 0;

  hub = makeHub();
  listen = await hub.listen();
  token = readOperatorToken(dir);

  // Attempt 1 on Account B runs recoveredSlash (lead.pendingHandoff* set, turn.recoveryKeptPending = true) and accepts thrB.
  await until(() => {
    const persisted = readHarnessState(dir);
    const pLead = persisted.leads.find((l) => l.id === lead.id);
    return codexTurns.length === 1
      && pLead?.inflight?.session?.accountId === 'acc-codex-b'
      && pLead?.inflight?.recoveryKeptPending === true;
  }, { label: 'Restart #1 Attempt 1 recoveredSlash accepted thrB on Account B with recoveryKeptPending' });

  const attempt1OnB = codexTurns[0];
  const thrB = attempt1OnB.threadId;
  assert.equal(attempt1OnB.codexHome, profB);
  assert.equal(attempt1OnB.wasResumed, false);
  assert.equal(countOccurrences(attempt1OnB.prompt, P0), 0, 'recoveredSlash Attempt 1 on Account B must not carry P0 yet');

  // 3. While T1 is running on acc-codex-b, switch the lead to Account C via PATCH /api/leads/:id.
  const patchRes = await api('PATCH', `/api/leads/${lead.id}`, { accountId: 'acc-codex-c' });
  assert.equal(patchRes.status, 200);
  assert.equal(patchRes.json.lead?.accountId, 'acc-codex-c');
  await until(() => {
    const persisted = readHarnessState(dir);
    const pLead = persisted.leads.find((l) => l.id === lead.id);
    return pLead?.accountId === 'acc-codex-c'
      && pLead?.cliSession === undefined
      && Boolean(pLead?.pendingHandoffContext && pLead?.pendingHandoffFrom);
  }, { label: 'PATCH to acc-codex-c persisted pendingHandoff* on disk' });

  // 4 & 5. Before T1 completes, restart the hub (Restart #2) with thread/resume on thrB rejecting with CODEX_THREAD_RESUME_REJECTED.
  await hub.close();
  hub = null;
  holdAfterTurnStarted = false;
  rejectNextThreadResume = true;
  codexTurns.length = 0;

  hub = makeHub();
  listen = await hub.listen();
  token = readOperatorToken(dir);

  await until(async () => (
    codexResumeRejections.length === 1
    && codexTurns.length === 1
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'Restart #2 thread/resume thrB rejected and replacementPrompt finished T1 on Account B' });

  assert.equal(codexResumeRejections[0].threadId, thrB);
  assert.equal(codexResumeRejections[0].codexHome, profB);
  const replacementTurnOnB = codexTurns[0];
  const R1 = replacementTurnOnB.reply;
  assert.equal(replacementTurnOnB.codexHome, profB, 'in-flight T1 replacementPrompt must finish on its prior account (Account B)');
  assert.equal(replacementTurnOnB.wasResumed, false);
  assert.notEqual(replacementTurnOnB.threadId, thrB);
  const t1HasP0 = countOccurrences(replacementTurnOnB.prompt, P0);
  assert.equal(t1HasP0, 1, `Expected ${P0} once on T1 replacementPrompt finishing on Account B, got ${t1HasP0}`);

  // Because T1 finished on acc-codex-b while lead.accountId is acc-codex-c, lead.cliSession was not saved.
  {
    const persisted = readHarnessState(dir);
    const pLead = persisted.leads.find((l) => l.id === lead.id);
    assert.equal(pLead?.cliSession, undefined, 'Account B replacement session must not overwrite switched Account C lead.cliSession');
  }

  // 6. Send Turn 2 (T2) on Account C: T2 opens a fresh conversation thrC on acc-codex-c and must carry P0 -> R0 and T1 -> R1.
  const T2 = 'U8_F1A_NORMAL_FOLLOWUP_T2_8103';
  await api('POST', `/api/leads/${lead.id}/message`, { text: T2, mode: 'ACT' });
  await until(async () => (
    codexTurns.length === 2
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'Turn 2 completed on switched Account C' });

  const t2TurnOnC = codexTurns[1];
  const thrC = t2TurnOnC.threadId;
  assert.equal(t2TurnOnC.codexHome, profC, 'Turn 2 must run on switched Account C');
  assert.equal(t2TurnOnC.wasResumed, false, 'Turn 2 on switched Account C must start a brand-new conversation');

  // Send Turn 3 (T3) on Account C resuming thrC to verify prior context is delivered once on thrC (totalP0OnSameConv === 1).
  const T3 = 'U8_F1A_SECOND_FOLLOWUP_T3_8104';
  await api('POST', `/api/leads/${lead.id}/message`, { text: T3, mode: 'ACT' });
  await until(async () => (
    codexTurns.length === 3
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'Turn 3 completed resuming thrC on Account C' });

  const t3TurnOnC = codexTurns[2];
  assert.equal(t3TurnOnC.codexHome, profC);
  assert.equal(t3TurnOnC.wasResumed, true, 'Turn 3 on Account C must resume thrC');
  assert.equal(t3TurnOnC.threadId, thrC);

  const t2HasP0 = countOccurrences(t2TurnOnC.prompt, P0);
  const t2HasT1 = countOccurrences(t2TurnOnC.prompt, T1_BODY);
  const t3HasP0 = countOccurrences(t3TurnOnC.prompt, P0);
  const t3HasT1 = countOccurrences(t3TurnOnC.prompt, T1_BODY);
  const totalP0OnSameConv = t2HasP0 + t3HasP0;

  assert.equal(t2HasP0, 1, `Expected ${P0} once on fresh Account C conversation T2 (${thrC}), got ${t2HasP0}:\n${t2TurnOnC.prompt}`);
  assert.equal(countOccurrences(t2TurnOnC.prompt, R0), 1, `Expected ${R0} once on T2 (${thrC}):\n${t2TurnOnC.prompt}`);
  assert.equal(t2HasT1, 1, `Expected T1 (${T1_BODY}) once on fresh Account C conversation T2 (${thrC}), got ${t2HasT1}:\n${t2TurnOnC.prompt}`);
  assert.equal(countOccurrences(t2TurnOnC.prompt, R1), 1, `Expected ${R1} once on T2 (${thrC}):\n${t2TurnOnC.prompt}`);
  assert.equal(t3HasP0, 0, `Expected ${P0} 0 times on T3 resuming ${thrC}, got ${t3HasP0}:\n${t3TurnOnC.prompt}`);
  assert.equal(t3HasT1, 0, `Expected T1 0 times on T3 resuming ${thrC}, got ${t3HasT1}:\n${t3TurnOnC.prompt}`);
  assert.equal(totalP0OnSameConv, 1, `Expected totalP0OnSameConv === 1 on Account C conversation ${thrC}, got ${totalP0OnSameConv}`);
});

test('Section B Finding 1 Trigger 1B: single-restart replacementPrompt on single-line /plan when PATCH /api/leads/:id switches account during prepareRetry() preserves pendingHandoff* for the switched account', async (t) => {
  const dir = makeTempDir('th-u8-f1b-');
  const workDir = path.join(dir, 'work');
  const profA = path.join(dir, 'codex-prof-a');
  const profB = path.join(dir, 'codex-prof-b');
  const profC = path.join(dir, 'codex-prof-c');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(profA, { recursive: true, mode: 0o700 });
  fs.mkdirSync(profB, { recursive: true, mode: 0o700 });
  fs.mkdirSync(profC, { recursive: true, mode: 0o700 });

  let holdAfterTurnStarted = false;
  let transientFailNextTurn = false;
  let rejectNextThreadResume = false;
  let holdRejectedResumeClose = false;
  let notifyRejectedResumeClosing = null;
  let releaseRejectedResumeClose = null;
  const rejectedResumeClosingPromise = new Promise((resolve) => {
    notifyRejectedResumeClosing = resolve;
  });
  const rejectedResumeHoldPromise = new Promise((resolve) => {
    releaseRejectedResumeClose = resolve;
  });

  let codexThreadSeq = 0;
  let codexTurnSeq = 0;
  const codexResumeRejections = [];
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
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'codex', healthy: true }),
    readResources: () => ({ availableBytes: 24 * GiB, totalBytes: 48 * GiB, load1m: 0.4, cores: 16, cpuBusyPercent: 10 }),
    spawnImpl: (_bin, _args = [], opts = {}) => {
      let rejectedResumeOnThisProc = false;
      const proc = makeFakeProc({
        getKillHoldPromise: () => {
          if (rejectedResumeOnThisProc && holdRejectedResumeClose) {
            holdRejectedResumeClose = false;
            notifyRejectedResumeClosing();
            return rejectedResumeHoldPromise;
          }
          return null;
        },
      });
      const codexHome = opts.env?.CODEX_HOME || null;
      let buf = '';
      let activeTid = null;
      let wasResumed = false;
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
          } else if (msg.method === 'thread/start') {
            codexThreadSeq += 1;
            activeTid = `thr-u8-f1b-${codexThreadSeq}`;
            wasResumed = false;
            proc.stdout.write(`${JSON.stringify({ id: msg.id, result: { thread: { id: activeTid } } })}\n`);
          } else if (msg.method === 'thread/resume') {
            if (rejectNextThreadResume) {
              rejectNextThreadResume = false;
              rejectedResumeOnThisProc = true;
              const rejectedTid = msg.params?.threadId || null;
              codexResumeRejections.push({ threadId: rejectedTid, codexHome });
              proc.stdout.write(`${JSON.stringify({
                id: msg.id,
                error: { code: -32000, message: `Thread ${rejectedTid} could not be resumed` },
              })}\n`);
              continue;
            }
            activeTid = msg.params?.threadId || 'thr-u8-f1b-resumed';
            wasResumed = true;
            proc.stdout.write(`${JSON.stringify({ id: msg.id, result: { thread: { id: activeTid } } })}\n`);
          } else if (msg.method === 'turn/start') {
            codexTurnSeq += 1;
            const text = (msg.params?.input || []).map((p) => p?.text || '').join('\n');
            const turnId = `ct-u8-f1b-${codexTurnSeq}`;
            const reply = `CODEX_U8_F1B_REPLY_${codexTurnSeq}`;
            const failTransient = transientFailNextTurn;
            if (failTransient) transientFailNextTurn = false;
            codexTurns.push({
              threadId: activeTid,
              wasResumed,
              codexHome,
              failTransient,
              prompt: text,
              reply,
            });
            proc.stdout.write(`${JSON.stringify({ id: msg.id, result: { turn: { id: turnId } } })}\n`);
            proc.stdout.write(`${JSON.stringify({ method: 'turn/started', params: { threadId: activeTid, turn: { id: turnId, status: 'inProgress' } } })}\n`);
            if (holdAfterTurnStarted) continue;
            if (failTransient) {
              proc.stdout.write(`${JSON.stringify({
                method: 'turn/completed',
                params: {
                  threadId: activeTid,
                  turn: {
                    id: turnId,
                    status: 'failed',
                    error: { message: 'HTTP 503 Service Unavailable' },
                  },
                },
              })}\n`);
              continue;
            }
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
    releaseRejectedResumeClose?.();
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

  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-codex-local', profileDir: profA, enabled: true })).status, 200);
  assert.equal((await api('POST', '/api/telogins', { action: 'add', provider: 'codex', id: 'acc-codex-b', label: 'Codex B', profileDir: profB, enabled: false })).status, 200);
  assert.equal((await api('POST', '/api/telogins', { action: 'add', provider: 'codex', id: 'acc-codex-c', label: 'Codex C', profileDir: profC, enabled: false })).status, 200);

  const lead = (await api('POST', '/api/leads', {
    name: 'U8 Trigger 1B Single-Restart PrepareRetry Switch Lead',
    provider: 'codex',
    workspace: workDir,
  })).json.lead;

  // 1. Complete Turn 0 (P0 -> R0) on Codex Account A (thrA), then accept single-line T1 = '/plan Single line plan ...' on thrA.
  const P0 = 'U8_F1B_PRIOR_P0_8201';
  await api('POST', `/api/leads/${lead.id}/message`, { text: P0, mode: 'ACT' });
  await until(async () => (
    codexTurns.length === 1
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'Turn 0 completed on Codex Account A' });
  const thrA = codexTurns[0].threadId;
  const R0 = codexTurns[0].reply;
  assert.equal(codexTurns[0].codexHome, profA);

  holdAfterTurnStarted = true;
  const T1_BODY = 'Single line plan U8_F1B_PLAN_8202';
  const T1 = `/plan ${T1_BODY}`;
  await api('POST', `/api/leads/${lead.id}/message`, { text: T1, mode: 'ACT' });
  await until(() => {
    const persisted = readHarnessState(dir);
    const pLead = persisted.leads.find((l) => l.id === lead.id);
    return codexTurns.length === 2
      && pLead?.inflight?.session?.threadId === thrA
      && pLead?.inflight?.session?.accountId === 'acc-codex-local'
      && !pLead.inflight.handoffInjected;
  }, { label: 'single-line T1 /plan accepted on Codex Account A thrA' });

  // Disable Account A while Accounts B and C are enabled, arm HTTP 503 + thread/resume rejection + prepareRetry close hold, and restart once.
  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-codex-b', enabled: true })).status, 200);
  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-codex-c', enabled: true })).status, 200);
  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-codex-local', enabled: false })).status, 200);

  await hub.close();
  hub = null;
  holdAfterTurnStarted = false;
  transientFailNextTurn = true;
  rejectNextThreadResume = true;
  holdRejectedResumeClose = true;
  codexTurns.length = 0;

  hub = makeHub();
  listen = await hub.listen();
  token = readOperatorToken(dir);

  // 2 & 3. Wait until Attempt 1 hits HTTP 503, thread/resume thrB rejects, and await prepareRetry() is closing the rejected driver.
  {
    let closeHoldTimer = null;
    try {
      await Promise.race([
        rejectedResumeClosingPromise,
        new Promise((_, reject) => {
          closeHoldTimer = setTimeout(() => {
            reject(new Error('Timed out waiting for rejected thread/resume driver close in prepareRetry()'));
          }, 15_000);
        }),
      ]);
    } finally {
      clearTimeout(closeHoldTimer);
    }
  }

  assert.equal(codexTurns.length, 1);
  assert.equal(codexResumeRejections.length, 1);
  const attempt1OnB = codexTurns[0];
  const thrB = attempt1OnB.threadId;
  assert.equal(attempt1OnB.codexHome, profB);
  assert.equal(attempt1OnB.wasResumed, false);
  assert.equal(attempt1OnB.failTransient, true);
  assert.equal(countOccurrences(attempt1OnB.prompt, P0), 0, 'Attempt 1 recoveredSlash must not carry P0');
  assert.equal(codexResumeRejections[0].threadId, thrB);
  assert.equal(codexResumeRejections[0].codexHome, profB);

  // While prepareRetry() is closing the rejected driver, switch the lead to Account C via PATCH /api/leads/:id.
  const patchRes = await api('PATCH', `/api/leads/${lead.id}`, { accountId: 'acc-codex-c' });
  assert.equal(patchRes.status, 200);
  assert.equal(patchRes.json.lead?.accountId, 'acc-codex-c');

  // Release the rejected driver close so launchAttempt(picked /* acc-codex-b */, null, null, null, replacementPrompt) runs.
  releaseRejectedResumeClose();

  await until(async () => (
    codexTurns.length === 2
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'replacementPrompt completed T1 on Account B after PATCH to Account C' });

  const replacementTurnOnB = codexTurns[1];
  const R1 = replacementTurnOnB.reply;
  assert.equal(replacementTurnOnB.codexHome, profB, 'replacementPrompt retry launches on picked Account B');
  assert.equal(replacementTurnOnB.wasResumed, false);
  assert.notEqual(replacementTurnOnB.threadId, thrB);
  const t1HasP0 = countOccurrences(replacementTurnOnB.prompt, P0);
  assert.equal(t1HasP0, 1, `Expected ${P0} once on T1 replacementPrompt finishing on Account B, got ${t1HasP0}`);

  // Send Turn 2 (T2) on Account C: T2 opens a fresh conversation thrC on acc-codex-c and must carry P0 -> R0 and T1 -> R1.
  const T2 = 'U8_F1B_NORMAL_FOLLOWUP_T2_8203';
  await api('POST', `/api/leads/${lead.id}/message`, { text: T2, mode: 'ACT' });
  await until(async () => (
    codexTurns.length === 3
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'Turn 2 completed on switched Account C' });

  const t2TurnOnC = codexTurns[2];
  const thrC = t2TurnOnC.threadId;
  assert.equal(t2TurnOnC.codexHome, profC, 'Turn 2 must run on switched Account C');
  assert.equal(t2TurnOnC.wasResumed, false, 'Turn 2 on switched Account C must start a brand-new conversation');

  // Send Turn 3 (T3) on Account C resuming thrC to verify prior context is delivered once on thrC (totalP0OnSameConv === 1).
  const T3 = 'U8_F1B_SECOND_FOLLOWUP_T3_8204';
  await api('POST', `/api/leads/${lead.id}/message`, { text: T3, mode: 'ACT' });
  await until(async () => (
    codexTurns.length === 4
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'Turn 3 completed resuming thrC on Account C' });

  const t3TurnOnC = codexTurns[3];
  assert.equal(t3TurnOnC.codexHome, profC);
  assert.equal(t3TurnOnC.wasResumed, true, 'Turn 3 on Account C must resume thrC');
  assert.equal(t3TurnOnC.threadId, thrC);

  const t2HasP0 = countOccurrences(t2TurnOnC.prompt, P0);
  const t2HasT1 = countOccurrences(t2TurnOnC.prompt, T1_BODY);
  const t3HasP0 = countOccurrences(t3TurnOnC.prompt, P0);
  const t3HasT1 = countOccurrences(t3TurnOnC.prompt, T1_BODY);
  const totalP0OnSameConv = t2HasP0 + t3HasP0;

  assert.equal(t2HasP0, 1, `Expected ${P0} once on fresh Account C conversation T2 (${thrC}), got ${t2HasP0}:\n${t2TurnOnC.prompt}`);
  assert.equal(countOccurrences(t2TurnOnC.prompt, R0), 1, `Expected ${R0} once on T2 (${thrC}):\n${t2TurnOnC.prompt}`);
  assert.equal(t2HasT1, 1, `Expected T1 (${T1_BODY}) once on fresh Account C conversation T2 (${thrC}), got ${t2HasT1}:\n${t2TurnOnC.prompt}`);
  assert.equal(countOccurrences(t2TurnOnC.prompt, R1), 1, `Expected ${R1} once on T2 (${thrC}):\n${t2TurnOnC.prompt}`);
  assert.equal(t3HasP0, 0, `Expected ${P0} 0 times on T3 resuming ${thrC}, got ${t3HasP0}:\n${t3TurnOnC.prompt}`);
  assert.equal(t3HasT1, 0, `Expected T1 0 times on T3 resuming ${thrC}, got ${t3HasT1}:\n${t3TurnOnC.prompt}`);
  assert.equal(totalP0OnSameConv, 1, `Expected totalP0OnSameConv === 1 on Account C conversation ${thrC}, got ${totalP0OnSameConv}`);
});
