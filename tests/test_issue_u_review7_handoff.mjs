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

test('Section B Finding 1 Trigger 1A: subscription limit parking a recoveredSlash control turn (/context) via parkTurn preserves recoveryKeptPending across re-staging so resumed conversation receives P0 once', async (t) => {
  const dir = makeTempDir('th-u7-f1a-');
  const workDir = path.join(dir, 'work');
  const profA = path.join(dir, 'claude-prof-a');
  const profB = path.join(dir, 'claude-prof-b');
  const profC = path.join(dir, 'claude-prof-c');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(profA, { recursive: true, mode: 0o700 });
  fs.mkdirSync(profB, { recursive: true, mode: 0o700 });
  fs.mkdirSync(profC, { recursive: true, mode: 0o700 });

  let holdAfterInit = false;
  let limitNextSpawn = false;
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
        const sid = resumed || `00000000-0000-4000-8000-00000000710${claudeSeq}`;
        const reply = `CLAUDE_U7_F1A_REPLY_710${claudeSeq}`;
        const configDir = opts.env?.CLAUDE_CONFIG_DIR || null;
        const hitLimit = limitNextSpawn;
        if (hitLimit) limitNextSpawn = false;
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

  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-claude-local', profileDir: profA, enabled: true })).status, 200);
  assert.equal((await api('POST', '/api/telogins', { action: 'add', provider: 'claude', id: 'acc-claude-b', label: 'Claude B', profileDir: profB, enabled: false })).status, 200);
  assert.equal((await api('POST', '/api/telogins', { action: 'add', provider: 'claude', id: 'acc-claude-c', label: 'Claude C', profileDir: profC, enabled: false })).status, 200);

  const lead = (await api('POST', '/api/leads', {
    name: 'U7 Trigger 1A Parked Recovered Slash Lead',
    provider: 'claude',
    workspace: workDir,
  })).json.lead;

  // 1. Complete Turn 0 (P0 -> R0) on Account A (sidA).
  const P0 = 'U7_F1A_PRIOR_P0_7101';
  await api('POST', `/api/leads/${lead.id}/message`, { text: P0, mode: 'ACT' });
  await until(async () => (
    claudeSpawns.length === 1
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'Turn 0 completed on Account A' });
  const sidA = claudeSpawns[0].sid;
  const R0 = claudeSpawns[0].reply;
  assert.equal(claudeSpawns[0].configDir, profA);

  // 2. Start native control slash command T1 (/context) on --resume sidA (!handoffInjected) and hold AFTER init.
  holdAfterInit = true;
  const T1 = '/context';
  await api('POST', `/api/leads/${lead.id}/message`, { text: T1, mode: 'ACT' });
  await until(() => {
    const persisted = readHarnessState(dir);
    const pLead = persisted.leads.find((l) => l.id === lead.id);
    return pLead?.inflight?.session?.threadId === sidA
      && pLead?.inflight?.session?.accountId === 'acc-claude-local'
      && !pLead.inflight.handoffInjected;
  }, { label: 'T1 /context accepted on Account A' });

  // 3. Disable Account A, enable only Account B (no fallback free), arm subscription limit on Attempt 1, and restart hub.
  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-claude-b', enabled: true })).status, 200);
  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-claude-local', enabled: false })).status, 200);

  await hub.close();
  hub = null;
  holdAfterInit = false;
  limitNextSpawn = true;
  claudeSpawns.length = 0;

  hub = makeHub();
  listen = await hub.listen();
  token = readOperatorToken(dir);

  // Attempt 1 runs recoveredSlash as typed on Account B, hits usage limit, and parks T1 via parkTurn.
  await until(() => {
    const persisted = readHarnessState(dir);
    const pLead = persisted.leads.find((l) => l.id === lead.id);
    return claudeSpawns.length === 1
      && !pLead?.inflight
      && Boolean(pLead?.queue?.[0]?.wait);
  }, { label: 'recoveredSlash Attempt 1 hit subscription limit on Account B and parked T1' });

  const attempt1 = claudeSpawns[0];
  assert.equal(attempt1.configDir, profB);
  assert.equal(attempt1.hitLimit, true);
  assert.equal(attempt1.prompt, T1, `Expected Attempt 1 recoveredSlash to run as typed:\n${attempt1.prompt}`);

  // 4. Enable Account C so parked T1 drains through stageLeadTurn and launches via resume.wait on Account C (sidResumed).
  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-claude-c', enabled: true })).status, 200);
  await until(async () => (
    claudeSpawns.length === 2
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'parked T1 resumed and completed on Account C' });

  const resumedAttempt = claudeSpawns[1];
  assert.equal(resumedAttempt.configDir, profC);
  assert.equal(resumedAttempt.resumed, null, 'resumed failover attempt on Account C must start a fresh conversation');
  const sidResumed = resumedAttempt.sid;

  // 5. Send normal Turn 2 (T2) on --resume sidResumed.
  const T2 = 'U7_F1A_NORMAL_FOLLOWUP_T2_7103';
  await api('POST', `/api/leads/${lead.id}/message`, { text: T2, mode: 'ACT' });
  await until(async () => (
    claudeSpawns.length === 3
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'Turn 2 completed on Account C sidResumed' });

  const t2Spawn = claudeSpawns[2];
  assert.equal(t2Spawn.configDir, profC);
  assert.equal(t2Spawn.resumed, sidResumed, 'Turn 2 must resume sidResumed on Account C');

  const t1HasP0 = countOccurrences(resumedAttempt.prompt, P0);
  const t2HasP0 = countOccurrences(t2Spawn.prompt, P0);
  const totalP0OnSameConv = t1HasP0 + t2HasP0;
  assert.equal(t1HasP0, 1, `Expected ${P0} once on resumed T1 (${sidResumed}), got ${t1HasP0}:\n${resumedAttempt.prompt}`);
  assert.equal(t2HasP0, 0, `Expected ${P0} 0 times on T2 resuming ${sidResumed}, got ${t2HasP0}:\n${t2Spawn.prompt}`);
  assert.equal(totalP0OnSameConv, 1, `Expected totalP0OnSameConv === 1 on ${sidResumed}, got ${totalP0OnSameConv}`);
  assert.equal(countOccurrences(resumedAttempt.prompt, R0) + countOccurrences(t2Spawn.prompt, R0), 1);
});

test('Section B Finding 1 Trigger 1B: second hub restart after recoveredSlash (/plan) reaches turn_accepted preserves recoveryKeptPending across stageLeadTurn so failover does not deliver P0 twice', async (t) => {
  const dir = makeTempDir('th-u7-f1b-');
  const workDir = path.join(dir, 'work');
  const profA = path.join(dir, 'claude-prof-a');
  const profB = path.join(dir, 'claude-prof-b');
  const profC = path.join(dir, 'claude-prof-c');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(profA, { recursive: true, mode: 0o700 });
  fs.mkdirSync(profB, { recursive: true, mode: 0o700 });
  fs.mkdirSync(profC, { recursive: true, mode: 0o700 });

  let holdAfterInit = false;
  let limitNextSpawn = false;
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
        const sid = resumed || `00000000-0000-4000-8000-00000000720${claudeSeq}`;
        const reply = `CLAUDE_U7_F1B_REPLY_720${claudeSeq}`;
        const configDir = opts.env?.CLAUDE_CONFIG_DIR || null;
        const hitLimit = limitNextSpawn;
        if (hitLimit) limitNextSpawn = false;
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

  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-claude-local', profileDir: profA, enabled: true })).status, 200);
  assert.equal((await api('POST', '/api/telogins', { action: 'add', provider: 'claude', id: 'acc-claude-b', label: 'Claude B', profileDir: profB, enabled: false })).status, 200);
  assert.equal((await api('POST', '/api/telogins', { action: 'add', provider: 'claude', id: 'acc-claude-c', label: 'Claude C', profileDir: profC, enabled: false })).status, 200);

  const lead = (await api('POST', '/api/leads', {
    name: 'U7 Trigger 1B Double Restart Failover Lead',
    provider: 'claude',
    workspace: workDir,
  })).json.lead;

  // 1. Complete Turn 0 (P0 -> R0) on Account A (sidA).
  const P0 = 'U7_F1B_PRIOR_P0_7201';
  await api('POST', `/api/leads/${lead.id}/message`, { text: P0, mode: 'ACT' });
  await until(async () => (
    claudeSpawns.length === 1
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'Turn 0 completed on Account A' });
  const sidA = claudeSpawns[0].sid;
  const R0 = claudeSpawns[0].reply;

  // 2. Start T1 = '/plan ...' (!handoffInjected) on --resume sidA through turn_accepted.
  holdAfterInit = true;
  const T1 = '/plan U7_F1B_SLASH_7202';
  await api('POST', `/api/leads/${lead.id}/message`, { text: T1, mode: 'ACT' });
  await until(() => {
    const persisted = readHarnessState(dir);
    const pLead = persisted.leads.find((l) => l.id === lead.id);
    return pLead?.inflight?.session?.threadId === sidA
      && pLead?.inflight?.session?.accountId === 'acc-claude-local'
      && !pLead.inflight.handoffInjected;
  }, { label: 'T1 /plan accepted on Account A' });

  // 3. Disable Account A, enable Account B, and restart the hub (Restart #1) while still holding after init.
  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-claude-b', enabled: true })).status, 200);
  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-claude-local', enabled: false })).status, 200);

  await hub.close();
  hub = null;
  claudeSpawns.length = 0;

  hub = makeHub();
  listen = await hub.listen();
  token = readOperatorToken(dir);

  // Attempt 1 on Account B runs recoveredSlash (setting pendingHandoff* and recoveryKeptPending = true) and accepts sidB.
  await until(() => {
    const persisted = readHarnessState(dir);
    const pLead = persisted.leads.find((l) => l.id === lead.id);
    return claudeSpawns.length === 1
      && pLead?.inflight?.session?.accountId === 'acc-claude-b'
      && pLead?.inflight?.recoveryKeptPending === true;
  }, { label: 'Attempt 1 recoveredSlash accepted sidB on Account B with recoveryKeptPending' });

  const attempt1 = claudeSpawns[0];
  const sidB = attempt1.sid;
  assert.equal(attempt1.configDir, profB);
  assert.equal(attempt1.resumed, null);
  assert.equal(attempt1.prompt, T1);

  // 4. Enable Account C, arm a subscription limit on --resume sidB, and restart the hub a second time (Restart #2).
  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-claude-c', enabled: true })).status, 200);

  await hub.close();
  hub = null;
  holdAfterInit = false;
  limitNextSpawn = true;
  claudeSpawns.length = 0;

  hub = makeHub();
  listen = await hub.listen();
  token = readOperatorToken(dir);

  await until(async () => (
    claudeSpawns.length === 2
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'Restart #2 resumed sidB hit limit and failed over to Account C sidC' });

  const resumedSidBAttempt = claudeSpawns[0];
  const failoverAttempt = claudeSpawns[1];
  assert.equal(resumedSidBAttempt.configDir, profB);
  assert.equal(resumedSidBAttempt.resumed, sidB);
  assert.equal(resumedSidBAttempt.hitLimit, true);
  assert.equal(failoverAttempt.configDir, profC);
  assert.equal(failoverAttempt.resumed, null, 'Failover to Account C must start a fresh conversation sidC');
  const sidC = failoverAttempt.sid;

  // 5. Send normal Turn 2 (T2) on --resume sidC.
  const T2 = 'U7_F1B_NORMAL_FOLLOWUP_T2_7203';
  await api('POST', `/api/leads/${lead.id}/message`, { text: T2, mode: 'ACT' });
  await until(async () => (
    claudeSpawns.length === 3
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'Turn 2 completed on Account C sidC' });

  const t2Spawn = claudeSpawns[2];
  assert.equal(t2Spawn.configDir, profC);
  assert.equal(t2Spawn.resumed, sidC);

  const t1HasP0 = countOccurrences(failoverAttempt.prompt, P0);
  const t2HasP0 = countOccurrences(t2Spawn.prompt, P0);
  const totalP0OnSameConv = t1HasP0 + t2HasP0;
  assert.equal(t1HasP0, 1, `Expected ${P0} once on failover T1 (${sidC}), got ${t1HasP0}:\n${failoverAttempt.prompt}`);
  assert.equal(t2HasP0, 0, `Expected ${P0} 0 times on T2 resuming ${sidC}, got ${t2HasP0}:\n${t2Spawn.prompt}`);
  assert.equal(totalP0OnSameConv, 1, `Expected totalP0OnSameConv === 1 on ${sidC}, got ${totalP0OnSameConv}`);
  assert.equal(countOccurrences(failoverAttempt.prompt, R0) + countOccurrences(t2Spawn.prompt, R0), 1);
});

test('Section B Finding 1 Trigger 1C: same-process replacementPrompt session replacement after CODEX_THREAD_RESUME_REJECTED on recoveredSlash (/plan) clears pendingHandoff* so P0 is not delivered twice', async (t) => {
  const dir = makeTempDir('th-u7-f1c-');
  const workDir = path.join(dir, 'work');
  const profA = path.join(dir, 'codex-prof-a');
  const profB = path.join(dir, 'codex-prof-b');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(profA, { recursive: true, mode: 0o700 });
  fs.mkdirSync(profB, { recursive: true, mode: 0o700 });

  let holdAfterTurnStarted = false;
  let transientFailNextTurn = false;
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
            activeTid = `thr-u7-f1c-${codexThreadSeq}`;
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
            activeTid = msg.params?.threadId || 'thr-u7-f1c-resumed';
            wasResumed = true;
            proc.stdout.write(`${JSON.stringify({ id: msg.id, result: { thread: { id: activeTid } } })}\n`);
          } else if (msg.method === 'turn/start') {
            codexTurnSeq += 1;
            const text = (msg.params?.input || []).map((p) => p?.text || '').join('\n');
            const turnId = `ct-u7-f1c-${codexTurnSeq}`;
            const reply = `CODEX_U7_F1C_REPLY_${codexTurnSeq}`;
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

  const lead = (await api('POST', '/api/leads', {
    name: 'U7 Trigger 1C Codex ReplacementPrompt Lead',
    provider: 'codex',
    workspace: workDir,
  })).json.lead;

  // 1. Complete Turn 0 (P0 -> R0) on Codex Account A (thrA).
  const P0 = 'U7_F1C_PRIOR_P0_7301';
  await api('POST', `/api/leads/${lead.id}/message`, { text: P0, mode: 'ACT' });
  await until(async () => (
    codexTurns.length === 1
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'Turn 0 completed on Codex Account A' });
  const thrA = codexTurns[0].threadId;
  const R0 = codexTurns[0].reply;
  assert.equal(codexTurns[0].codexHome, profA);

  // 2. Start T1 = '/plan ...' on thrA through turn_accepted and hold before turn/completed.
  holdAfterTurnStarted = true;
  const T1 = '/plan U7_F1C_SLASH_7302';
  await api('POST', `/api/leads/${lead.id}/message`, { text: T1, mode: 'ACT' });
  await until(() => {
    const persisted = readHarnessState(dir);
    const pLead = persisted.leads.find((l) => l.id === lead.id);
    return pLead?.inflight?.session?.threadId === thrA
      && pLead?.inflight?.session?.accountId === 'acc-codex-local'
      && !pLead.inflight.handoffInjected;
  }, { label: 'T1 /plan accepted on Codex Account A thrA' });

  // 3. Disable Account A, enable Account B, arm transient 503 on Attempt 1 + thread/resume rejection on thrB, and restart hub.
  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-codex-b', enabled: true })).status, 200);
  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-codex-local', enabled: false })).status, 200);

  await hub.close();
  hub = null;
  holdAfterTurnStarted = false;
  transientFailNextTurn = true;
  rejectNextThreadResume = true;
  codexTurns.length = 0;

  hub = makeHub();
  listen = await hub.listen();
  token = readOperatorToken(dir);

  await until(async () => (
    codexTurns.length === 2
    && codexResumeRejections.length === 1
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'Attempt 1 hit transient 503, thread/resume thrB rejected, and replacementPrompt completed on thrB2' });

  const attempt1Turn = codexTurns[0];
  const replacementTurn = codexTurns[1];
  assert.equal(attempt1Turn.codexHome, profB);
  assert.equal(attempt1Turn.wasResumed, false);
  assert.equal(attempt1Turn.failTransient, true);
  assert.equal(countOccurrences(attempt1Turn.prompt, P0), 0, 'Attempt 1 recoveredSlash must not carry P0');
  assert.equal(codexResumeRejections[0].threadId, attempt1Turn.threadId);
  assert.equal(replacementTurn.codexHome, profB);
  assert.equal(replacementTurn.wasResumed, false, 'replacementPrompt retry must open a fresh thread thrB2');
  assert.notEqual(replacementTurn.threadId, attempt1Turn.threadId);
  const thrB2 = replacementTurn.threadId;

  // 4. Send normal Turn 2 (T2) on thread/resume thrB2.
  const T2 = 'U7_F1C_NORMAL_FOLLOWUP_T2_7303';
  await api('POST', `/api/leads/${lead.id}/message`, { text: T2, mode: 'ACT' });
  await until(async () => (
    codexTurns.length === 3
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'Turn 2 completed on Codex thrB2' });

  const t2Turn = codexTurns[2];
  assert.equal(t2Turn.codexHome, profB);
  assert.equal(t2Turn.wasResumed, true);
  assert.equal(t2Turn.threadId, thrB2, 'Turn 2 must resume replacement thread thrB2');

  const t1HasP0 = countOccurrences(replacementTurn.prompt, P0);
  const t2HasP0 = countOccurrences(t2Turn.prompt, P0);
  const totalP0OnSameConv = t1HasP0 + t2HasP0;
  assert.equal(t1HasP0, 1, `Expected ${P0} once on replacementPrompt T1 (${thrB2}), got ${t1HasP0}:\n${replacementTurn.prompt}`);
  assert.equal(t2HasP0, 0, `Expected ${P0} 0 times on T2 resuming ${thrB2}, got ${t2HasP0}:\n${t2Turn.prompt}`);
  assert.equal(totalP0OnSameConv, 1, `Expected totalP0OnSameConv === 1 on ${thrB2}, got ${totalP0OnSameConv}`);
  assert.equal(countOccurrences(replacementTurn.prompt, R0) + countOccurrences(t2Turn.prompt, R0), 1);
});

test('Section B Finding 1 Trigger 1D: immediate failover of a deferred control slash command (/context) clears turn.handoffDeferred so sidC advances lastMessageCount and a force-steered uncommitted turn does not re-inject P0', async (t) => {
  const dir = makeTempDir('th-u7-f1d-');
  const workDir = path.join(dir, 'work');
  const profA = path.join(dir, 'claude-prof-a');
  const profB = path.join(dir, 'claude-prof-b');
  const profC = path.join(dir, 'claude-prof-c');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(profA, { recursive: true, mode: 0o700 });
  fs.mkdirSync(profB, { recursive: true, mode: 0o700 });
  fs.mkdirSync(profC, { recursive: true, mode: 0o700 });

  let holdBeforeInit = false;
  let holdAfterInit = false;
  let limitNextSpawn = false;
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
          const sid = resumed || `00000000-0000-4000-8000-00000000740${claudeSeq}`;
          const reply = `CLAUDE_U7_F1D_REPLY_740${claudeSeq}`;
          const configDir = opts.env?.CLAUDE_CONFIG_DIR || null;
          const hitLimit = limitNextSpawn;
          if (hitLimit) limitNextSpawn = false;
          claudeSpawns.push({
            args: [...args],
            resumed,
            sid,
            reply,
            configDir,
            hitLimit,
            prompt,
          });
          if (holdBeforeInit) return;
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
      }

      // Codex JSON-RPC app-server for Turn 0 before vendor switch to Claude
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
            activeTid = msg.params?.threadId || 'thr-u7-f1d-0';
            proc.stdout.write(`${JSON.stringify({ id: msg.id, result: { thread: { id: activeTid } } })}\n`);
          } else if (msg.method === 'turn/start') {
            codexTurnSeq += 1;
            const text = (msg.params?.input || []).map((p) => p?.text || '').join('\n');
            const turnId = `ct-u7-f1d-${codexTurnSeq}`;
            const reply = `CODEX_U7_F1D_REPLY_${codexTurnSeq}`;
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
  assert.equal((await api('POST', '/api/telogins', { action: 'add', provider: 'claude', id: 'acc-claude-c', label: 'Claude C', profileDir: profC, enabled: false })).status, 200);

  const lead = (await api('POST', '/api/leads', {
    name: 'U7 Trigger 1D Deferred Slash Immediate Failover Lead',
    provider: 'codex',
    workspace: workDir,
  })).json.lead;

  // 1. Complete Turn 0 (P0 -> R0) on Codex, then switch vendor to Claude so T1 = '/context' stages with turn.handoffDeferred = true.
  const P0 = 'U7_F1D_PRIOR_P0_7401';
  await api('POST', `/api/leads/${lead.id}/message`, { text: P0, mode: 'ACT' });
  await until(async () => (
    codexTurns.length === 1
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'Codex Turn 0 completed' });
  const R0 = codexTurns[0].reply;

  assert.equal((await api('PATCH', `/api/leads/${lead.id}`, { provider: 'claude' })).status, 200);

  // 2. Start deferred control slash command T1 = '/context' on Claude Account A and hold AFTER init.
  holdAfterInit = true;
  const T1 = '/context';
  await api('POST', `/api/leads/${lead.id}/message`, { text: T1, mode: 'ACT' });
  await until(() => {
    const persisted = readHarnessState(dir);
    const pLead = persisted.leads.find((l) => l.id === lead.id);
    return pLead?.inflight?.session?.accountId === 'acc-claude-local'
      && pLead?.inflight?.handoffDeferred === true
      && !pLead.inflight.handoffInjected;
  }, { label: 'deferred /context T1 accepted on Claude Account A with handoffDeferred === true' });

  // 3. Disable Account A, enable Accounts B and C, arm immediate subscription limit on Attempt 1, and restart hub.
  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-claude-b', enabled: true })).status, 200);
  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-claude-c', enabled: true })).status, 200);
  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-claude-local', enabled: false })).status, 200);

  await hub.close();
  hub = null;
  holdAfterInit = false;
  limitNextSpawn = true;
  claudeSpawns.length = 0;

  hub = makeHub();
  listen = await hub.listen();
  token = readOperatorToken(dir);

  await until(async () => (
    claudeSpawns.length === 2
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'deferred /context T1 hit limit on Attempt 1 and failed over immediately to sidC' });

  const attempt1 = claudeSpawns[0];
  const failoverAttempt = claudeSpawns[1];
  assert.equal(attempt1.hitLimit, true);
  assert.equal(attempt1.prompt, T1);
  assert.notEqual(failoverAttempt.configDir, attempt1.configDir);
  assert.equal(failoverAttempt.resumed, null);
  const sidC = failoverAttempt.sid;

  // 4. Start an uncommitted turn on --resume sidC held BEFORE init, then force-steer T2 on sidC (:15378).
  holdBeforeInit = true;
  const P_UNCOMMITTED = 'U7_F1D_UNCOMMITTED_STEERED_7402';
  await api('POST', `/api/leads/${lead.id}/message`, { text: P_UNCOMMITTED, mode: 'ACT' });
  await until(() => claudeSpawns.length === 3, { label: 'uncommitted prompt spawned on --resume sidC' });
  assert.equal(claudeSpawns[2].resumed, sidC);

  holdBeforeInit = false;
  const T2 = 'U7_F1D_STEER_FOLLOWUP_T2_7403';
  await api('POST', `/api/leads/${lead.id}/message`, {
    text: T2,
    busyAction: 'steer',
    expectedReplyId: 'force-interrupt',
    mode: 'ACT',
  });
  await until(async () => (
    claudeSpawns.length === 4
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'force-steered T2 completed on --resume sidC' });

  const t2Spawn = claudeSpawns[3];
  assert.equal(t2Spawn.configDir, failoverAttempt.configDir);
  assert.equal(t2Spawn.resumed, sidC, 'force-steered T2 must resume sidC');
  assert.equal(countOccurrences(t2Spawn.prompt, P_UNCOMMITTED), 1, `Expected uncommitted steered prompt once on T2:\n${t2Spawn.prompt}`);

  const t1HasP0 = countOccurrences(failoverAttempt.prompt, P0);
  const t2HasP0 = countOccurrences(t2Spawn.prompt, P0);
  const totalP0OnSameConv = t1HasP0 + t2HasP0;
  assert.equal(t1HasP0, 1, `Expected ${P0} once on immediate failover T1 (${sidC}), got ${t1HasP0}:\n${failoverAttempt.prompt}`);
  assert.equal(t2HasP0, 0, `Expected ${P0} 0 times on force-steered T2 resuming ${sidC}, got ${t2HasP0}:\n${t2Spawn.prompt}`);
  assert.equal(totalP0OnSameConv, 1, `Expected totalP0OnSameConv === 1 on ${sidC}, got ${totalP0OnSameConv}`);
  assert.equal(countOccurrences(failoverAttempt.prompt, R0) + countOccurrences(t2Spawn.prompt, R0), 1);
});
