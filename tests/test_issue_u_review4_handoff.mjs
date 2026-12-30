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

test('Finding 1: post-accept recovered turns without effectivePrompt do not inject post-accept pendingForTurn into resumed sessions or wipe pendingHandoff* for the switched account', async (t) => {
  const dir = makeTempDir('th-u4-f1-');
  const workDir = path.join(dir, 'work');
  const profA = path.join(dir, 'claude-prof-a');
  const profB = path.join(dir, 'claude-prof-b');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(profA, { recursive: true, mode: 0o700 });
  fs.mkdirSync(profB, { recursive: true, mode: 0o700 });

  let holdAfterInit = false;
  let sidCounter = 0;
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
    detectCliOnPath: (bin) => ({ bin, installed: ['claude', 'codex'].includes(bin), healthy: true }),
    readResources: () => ({ availableBytes: 24 * GiB, totalBytes: 48 * GiB, load1m: 0.4, cores: 16, cpuBusyPercent: 10 }),
    spawnImpl: (_bin, args = [], opts = {}) => {
      const proc = makeFakeProc();
      let stdinBuf = '';
      const resumed = getFlagArg(args, '--resume');
      proc.stdin.on('data', (chunk) => {
        stdinBuf += chunk.toString('utf8');
        if (!stdinBuf.includes('\n')) return;
        const prompt = extractStdinPrompt(stdinBuf);
        sidCounter += 1;
        const sid = resumed || `00000000-0000-4000-8000-00000000410${sidCounter}`;
        const reply = `REPLY_4F1_${sidCounter}`;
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
  assert.equal((await api('POST', '/api/telogins', { action: 'add', provider: 'claude', id: 'acc-claude-b', label: 'Claude B', profileDir: profB })).status, 200);

  const leadAcc = (await api('POST', '/api/leads', {
    name: 'Post-Accept Account Switch Lead',
    provider: 'claude',
    accountId: 'acc-claude-local',
    workspace: workDir,
  })).json.lead;
  const leadToggle = (await api('POST', '/api/leads', {
    name: 'Post-Accept Vendor Toggle Lead',
    provider: 'claude',
    accountId: 'acc-claude-local',
    workspace: workDir,
  })).json.lead;

  // 1. Complete Turn 0 (P0 -> R0) on both leads so cliSession is caught up (lastMessageCount = 2).
  await api('POST', `/api/leads/${leadAcc.id}/message`, { text: 'ACC_P0_POST_ACCEPT_4101', mode: 'ACT' });
  await api('POST', `/api/leads/${leadToggle.id}/message`, { text: 'TOG_P0_POST_ACCEPT_4201', mode: 'ACT' });
  await until(async () => (
    claudeSpawns.length === 2
    && (await api('GET', `/api/leads/${leadAcc.id}`)).json.lead?.status === 'ready'
    && (await api('GET', `/api/leads/${leadToggle.id}`)).json.lead?.status === 'ready'
  ), { label: 'Turn 0 completed on both leads' });

  const t0AccSpawn = claudeSpawns.find((s) => s.prompt.includes('ACC_P0_POST_ACCEPT_4101'));
  const t0TogSpawn = claudeSpawns.find((s) => s.prompt.includes('TOG_P0_POST_ACCEPT_4201'));
  const sidAcc0 = t0AccSpawn.sid;
  const sidTog0 = t0TogSpawn.sid;
  const accR0Reply = t0AccSpawn.reply;

  // 2. Start Turn 1 (T1) on --resume sid0 (unedited, !T1.effectivePrompt) and hold AFTER init (turn_accepted saves T1.session).
  holdAfterInit = true;
  await api('POST', `/api/leads/${leadAcc.id}/message`, { text: 'ACC_T1_POST_ACCEPT_4102', mode: 'ACT' });
  await api('POST', `/api/leads/${leadToggle.id}/message`, { text: 'TOG_T1_POST_ACCEPT_4202', mode: 'ACT' });
  await until(() => {
    const persisted = readHarnessState(dir);
    const pAcc = persisted.leads.find((l) => l.id === leadAcc.id);
    const pTog = persisted.leads.find((l) => l.id === leadToggle.id);
    return pAcc?.inflight?.session?.threadId === sidAcc0
      && pTog?.inflight?.session?.threadId === sidTog0
      && !pAcc.inflight.effectivePrompt
      && !pTog.inflight.effectivePrompt;
  }, { label: 'Turn 1 accepted and T1.session persisted on both leads' });

  // 3. While T1 is post-accept in-flight:
  //    (a) Switch leadAcc to Account B (acc-claude-b).
  //    (b) Toggle leadToggle vendor claude -> codex -> claude.
  assert.equal((await api('PATCH', `/api/leads/${leadAcc.id}`, { accountId: 'acc-claude-b' })).status, 200);
  assert.equal((await api('PATCH', `/api/leads/${leadToggle.id}`, { provider: 'codex' })).status, 200);
  assert.equal((await api('PATCH', `/api/leads/${leadToggle.id}`, { provider: 'claude', accountId: 'acc-claude-local' })).status, 200);

  // 4. Restart hub so both T1 turns recover at attempt = 1 with T1.session set and T1.effectivePrompt undefined.
  await hub.close();
  hub = null;
  holdAfterInit = false;
  claudeSpawns.length = 0;

  hub = makeHub();
  listen = await hub.listen();
  token = readOperatorToken(dir);

  await until(async () => (
    claudeSpawns.length === 2
    && (await api('GET', `/api/leads/${leadAcc.id}`)).json.lead?.status === 'ready'
    && (await api('GET', `/api/leads/${leadToggle.id}`)).json.lead?.status === 'ready'
  ), { label: 'recovered post-accept T1 turns completed' });

  const recAccSpawn = claudeSpawns.find((s) => s.prompt.includes('ACC_T1_POST_ACCEPT_4102'));
  const recTogSpawn = claudeSpawns.find((s) => s.prompt.includes('TOG_T1_POST_ACCEPT_4202'));
  assert.ok(recAccSpawn, 'expected recovered T1 spawn for leadAcc');
  assert.ok(recTogSpawn, 'expected recovered T1 spawn for leadToggle');
  const accR1Reply = recAccSpawn.reply;

  // 5. Send Turn 2 (T2) on leadAcc (now routed to acc-claude-b).
  claudeSpawns.length = 0;
  await api('POST', `/api/leads/${leadAcc.id}/message`, { text: 'ACC_T2_ON_ACCOUNT_B_4103', mode: 'ACT' });
  await until(async () => (
    claudeSpawns.length === 1
    && (await api('GET', `/api/leads/${leadAcc.id}`)).json.lead?.status === 'ready'
  ), { label: 'Turn 2 on Account B completed' });
  const t2AccSpawn = claudeSpawns[0];

  // Verify recovered T1 resumed sid0 without injecting [Context handoff] / P0 or duplicating T1.
  assert.equal(recAccSpawn.resumed, sidAcc0, 'recovered T1 on leadAcc should finish on recoveredSession sidAcc0');
  assert.equal(recAccSpawn.configDir, profA, 'recovered T1 on leadAcc should run on Account A');
  assert.equal(
    recAccSpawn.prompt.includes('ACC_P0_POST_ACCEPT_4101') || recAccSpawn.prompt.includes('[Context handoff from '),
    false,
    `Recovered post-accept T1 after account switch re-sent P0 / [Context handoff] into --resume ${sidAcc0}:\n${recAccSpawn.prompt}`,
  );
  assert.equal(
    (recAccSpawn.prompt.match(/ACC_T1_POST_ACCEPT_4102/g) || []).length,
    1,
    `Expected ACC_T1_POST_ACCEPT_4102 once in recovered T1, got duplicate:\n${recAccSpawn.prompt}`,
  );

  assert.equal(recTogSpawn.resumed, sidTog0, 'recovered T1 on leadToggle should finish on recoveredSession sidTog0');
  assert.equal(
    recTogSpawn.prompt.includes('TOG_P0_POST_ACCEPT_4201') || recTogSpawn.prompt.includes('[Context handoff from '),
    false,
    `Recovered post-accept T1 after A->B->A vendor toggle re-sent P0 / [Context handoff] into --resume ${sidTog0}:\n${recTogSpawn.prompt}`,
  );
  assert.equal(
    (recTogSpawn.prompt.match(/TOG_T1_POST_ACCEPT_4202/g) || []).length,
    1,
    `Expected TOG_T1_POST_ACCEPT_4202 once in recovered T1, got duplicate:\n${recTogSpawn.prompt}`,
  );

  // Verify Turn 2 on Account B starts a fresh session WITH full P0->R0 and T1->R1 handoff preserved.
  assert.equal(t2AccSpawn.resumed, null, 'Turn 2 on Account B must start a fresh conversation');
  assert.equal(t2AccSpawn.configDir, profB, 'Turn 2 must run on Account B profile');
  assert.ok(
    t2AccSpawn.prompt.includes('ACC_P0_POST_ACCEPT_4101')
      && t2AccSpawn.prompt.includes(accR0Reply)
      && t2AccSpawn.prompt.includes('ACC_T1_POST_ACCEPT_4102')
      && t2AccSpawn.prompt.includes(accR1Reply),
    `Turn 2 on Account B lost prior P0->R0 / T1->R1 history because recovered T1 wiped pendingHandoff*!\nPrompt:\n${t2AccSpawn.prompt}`,
  );
  assert.ok(t2AccSpawn.prompt.includes('ACC_T2_ON_ACCOUNT_B_4103'));
});

test('Finding 2: editing a handoff-carrying queued turn into a control slash command via PATCH /api/leads/:id/queue/:queueId clears handoffInjected so the control command runs unchanged and defers handoff', async (t) => {
  const dir = makeTempDir('th-u4-f2-');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });

  let cpuBusy = 10;
  let holdBeforeAccept = false;
  const agyRuns = [];
  const claudeSpawns = [];
  const codexRpcCalls = [];
  let codexSpawnCount = 0;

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
    detectCliOnPath: (bin) => ({ bin, installed: ['agy', 'claude', 'codex'].includes(bin), healthy: true }),
    readResources: () => ({ availableBytes: cpuBusy > 60 ? GiB : 24 * GiB, totalBytes: 48 * GiB, load1m: 0.4, cores: 16, cpuBusyPercent: cpuBusy }),
    spawnImpl: (bin, args = []) => {
      const proc = makeFakeProc();
      if (bin === 'agy') {
        if (args[0] === 'conversations') {
          agyRuns.push({ subcommand: true, args: [...args], prompt: null });
          setImmediate(() => {
            proc.stdout.write('Compacted conversation.\n');
            proc.exitCode = 0;
            proc.emit('exit', 0, null);
            proc.emit('close', 0, null);
          });
          return proc;
        }
        let stdinBuf = '';
        const resumed = getFlagArg(args, '--resume');
        proc.stdin.on('data', (chunk) => {
          stdinBuf += chunk.toString('utf8');
          if (!stdinBuf.includes('\n')) return;
          const prompt = extractStdinPrompt(stdinBuf);
          agyRuns.push({ subcommand: false, args: [...args], resumed, prompt });
          if (holdBeforeAccept) return;
          const sid = resumed || 'agy-f2-sid-0';
          proc.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: sid, init: { model: 'gemini-4-neon' } })}\n`);
          proc.stdout.write(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: `AGY_F2_REPLY_${agyRuns.length}` } })}\n`);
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
          claudeSpawns.push({ args: [...args], resumed, prompt });
          if (holdBeforeAccept) return;
          const sid = resumed || `00000000-0000-4000-8000-00000000520${claudeSpawns.length}`;
          const reply = `CLAUDE_F2_REPLY_${claudeSpawns.length}`;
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
      // Codex JSON-RPC app-server
      codexSpawnCount += 1;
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
            if (holdBeforeAccept) return;
            proc.stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
          } else if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
            activeTid = msg.params?.threadId || 'thr-codex-f2-0';
            proc.stdout.write(`${JSON.stringify({ id: msg.id, result: { thread: { id: activeTid } } })}\n`);
          } else if (msg.method === 'review/start' || msg.method === 'turn/start') {
            const text = msg.method === 'turn/start'
              ? (msg.params?.input || []).map((p) => p?.text || '').join('\n')
              : null;
            codexRpcCalls.push({ method: msg.method, params: msg.params, text });
            const turnId = `ct-f2-${codexRpcCalls.length}`;
            proc.stdout.write(`${JSON.stringify({ id: msg.id, result: { turn: { id: turnId } } })}\n`);
            proc.stdout.write(`${JSON.stringify({ method: 'turn/started', params: { threadId: activeTid, turn: { id: turnId, status: 'inProgress' } } })}\n`);
            proc.stdout.write(`${JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: activeTid, turnId, itemId: `it-${turnId}`, delta: `CODEX_F2_OUT_${codexRpcCalls.length}` } })}\n`);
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

  assert.equal((await api('POST', '/api/settings', { maxCpuPercent: 60 })).status, 200);

  const agyLead = (await api('POST', '/api/leads', {
    name: 'Agy Queue Edit Control Lead',
    provider: 'antigravity',
    workspace: workDir,
  })).json.lead;
  const claudeLead = (await api('POST', '/api/leads', {
    name: 'Claude Queue Edit Control Lead',
    provider: 'claude',
    workspace: workDir,
  })).json.lead;
  const codexLead = (await api('POST', '/api/leads', {
    name: 'Codex Queue Edit Control Lead',
    provider: 'codex',
    workspace: workDir,
  })).json.lead;

  // Complete Turn 0 on Antigravity and Codex so saved sessions exist (`agy-f2-sid-0` for `/compact`, `thr-codex-f2-0` for `/review`).
  await api('POST', `/api/leads/${agyLead.id}/message`, { text: 'AGY_F2_P0_BASE_5100', mode: 'ACT' });
  await api('POST', `/api/leads/${codexLead.id}/message`, { text: 'CODEX_F2_P0_BASE_5300', mode: 'ACT' });
  await until(async () => (
    agyRuns.length === 1
    && codexRpcCalls.length === 1
    && (await api('GET', `/api/leads/${agyLead.id}`)).json.lead?.status === 'ready'
    && (await api('GET', `/api/leads/${codexLead.id}`)).json.lead?.status === 'ready'
  ), { label: 'Antigravity and Codex Turn 0 done' });

  // 1. Hold spawns before turn_accepted, send P_sup on all three leads, then force-steer T1 so each T1 consumes P_sup (handoffInjected = true).
  holdBeforeAccept = true;
  const agyBefore = agyRuns.length;
  const claudeBefore = claudeSpawns.length;
  const codexBefore = codexSpawnCount;

  await api('POST', `/api/leads/${agyLead.id}/message`, { text: 'AGY_SUPERSEDED_PSUP_5101', mode: 'ACT' });
  await api('POST', `/api/leads/${claudeLead.id}/message`, { text: 'CLAUDE_SUPERSEDED_PSUP_5201', mode: 'ACT' });
  await api('POST', `/api/leads/${codexLead.id}/message`, { text: 'CODEX_SUPERSEDED_PSUP_5301', mode: 'ACT' });
  await until(() => (
    agyRuns.length === agyBefore + 1
    && claudeSpawns.length === claudeBefore + 1
    && codexSpawnCount === codexBefore + 1
  ), { label: 'P_sup spawned on all 3 leads' });

  await api('POST', `/api/leads/${agyLead.id}/message`, { text: 'AGY_NORMAL_T1_5102', busyAction: 'steer', expectedReplyId: 'force-interrupt', mode: 'ACT' });
  await api('POST', `/api/leads/${claudeLead.id}/message`, { text: 'CLAUDE_NORMAL_T1_5202', busyAction: 'steer', expectedReplyId: 'force-interrupt', mode: 'ACT' });
  await api('POST', `/api/leads/${codexLead.id}/message`, { text: 'CODEX_NORMAL_T1_5302', busyAction: 'steer', expectedReplyId: 'force-interrupt', mode: 'ACT' });
  await until(() => (
    agyRuns.length === agyBefore + 2
    && claudeSpawns.length === claudeBefore + 2
    && codexSpawnCount === codexBefore + 2
  ), { label: 'steered T1 spawned with handoffInjected on all 3 leads' });

  // 2. Restart hub with CPU = 95 (> 60%) so all three T1 turns recover into lead.queue (attempt = 1, handoffInjected = true).
  await hub.close();
  hub = null;
  cpuBusy = 95;
  agyRuns.length = 0;
  claudeSpawns.length = 0;
  codexRpcCalls.length = 0;

  hub = makeHub();
  listen = await hub.listen();
  token = readOperatorToken(dir);

  const queuedItems = await until(() => {
    const persisted = readHarnessState(dir);
    const qa = persisted.leads.find((l) => l.id === agyLead.id)?.queue?.[0];
    const qc = persisted.leads.find((l) => l.id === claudeLead.id)?.queue?.[0];
    const qx = persisted.leads.find((l) => l.id === codexLead.id)?.queue?.[0];
    return (qa && qc && qx) ? { qa, qc, qx } : null;
  }, { label: 'all 3 recovered T1 turns persisted in queue while CPU busy' });

  assert.equal(queuedItems.qa.handoffInjected, true);
  assert.equal(queuedItems.qc.handoffInjected, true);
  assert.equal(queuedItems.qx.handoffInjected, true);

  // 3. Edit each handoff-carrying queue item into a native control slash command via PATCH /api/leads/:id/queue/:queueId.
  assert.equal((await api('PATCH', `/api/leads/${agyLead.id}/queue/${queuedItems.qa.id}`, { text: '/compact' })).status, 200);
  assert.equal((await api('PATCH', `/api/leads/${claudeLead.id}/queue/${queuedItems.qc.id}`, { text: '/context' })).status, 200);
  assert.equal((await api('PATCH', `/api/leads/${codexLead.id}/queue/${queuedItems.qx.id}`, { text: '/review' })).status, 200);

  // 4. Lower CPU so all three edited control commands drain and complete.
  holdBeforeAccept = false;
  cpuBusy = 15;
  await until(async () => (
    agyRuns.length === 1
    && claudeSpawns.length === 1
    && codexRpcCalls.length === 1
    && (await api('GET', `/api/leads/${agyLead.id}`)).json.lead?.status === 'ready'
    && (await api('GET', `/api/leads/${claudeLead.id}`)).json.lead?.status === 'ready'
    && (await api('GET', `/api/leads/${codexLead.id}`)).json.lead?.status === 'ready'
  ), { label: 'edited control slash commands drained on all 3 leads' });

  // Send a follow-up normal prompt on Claude to confirm the deferred handoff was preserved for the next normal turn.
  await api('POST', `/api/leads/${claudeLead.id}/message`, { text: 'CLAUDE_FOLLOWUP_AFTER_CONTROL_5203', mode: 'ACT' });
  await until(async () => (
    claudeSpawns.length === 2
    && (await api('GET', `/api/leads/${claudeLead.id}`)).json.lead?.status === 'ready'
  ), { label: 'Claude follow-up after /context completed' });

  // Verify Antigravity `/compact` ran as `agy conversations compact --yes agy-f2-sid-0`, NOT as a rewritten print prompt.
  assert.equal(
    agyRuns[0].subcommand,
    true,
    `Edited Antigravity /compact skipped CLI compact subcommand and ran as rewritten LLM prompt:\n${agyRuns[0].prompt}`,
  );
  assert.deepEqual(agyRuns[0].args, ['conversations', 'compact', '--yes', 'agy-f2-sid-0']);

  // Verify Claude `/context` ran unchanged (no recoveryPrompt wrapper and no --append-system-prompt overlay).
  assert.equal(
    claudeSpawns[0].prompt,
    '/context',
    `Edited Claude /context was rewritten instead of running unchanged:\n${claudeSpawns[0].prompt}`,
  );
  assert.equal(
    getFlagArg(claudeSpawns[0].args, '--append-system-prompt'),
    null,
    `Edited Claude /context unexpectedly attached --append-system-prompt: ${claudeSpawns[0].args.join(' ')}`,
  );
  assert.ok(
    claudeSpawns[1].prompt.includes('CLAUDE_SUPERSEDED_PSUP_5201'),
    `Deferred handoff was lost on normal turn after edited /context:\n${claudeSpawns[1].prompt}`,
  );

  // Verify Codex `/review` dispatched via app-server RPC `review/start`, NOT plain-text `turn/start`.
  assert.equal(
    codexRpcCalls[0].method,
    'review/start',
    `Edited Codex /review dropped nativeCommand and fell back to ${codexRpcCalls[0].method} (${codexRpcCalls[0].text})`,
  );
});

test('Finding 3 Trigger 3A: rolling back a failed /goal chat dispatch clears state.messageReceipts[request.id] so retrying with the same requestId executes instead of replaying', async (t) => {
  const dir = makeTempDir('th-u4-f3a-');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });

  let holdInitialTurn = true;
  let spawnedCount = 0;
  const goalPrompts = [];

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
    spawnImpl: () => {
      spawnedCount += 1;
      const proc = makeFakeProc();
      let rawIn = '';
      proc.stdin.on('data', (chunk) => {
        rawIn += chunk.toString('utf8');
        if (!rawIn.includes('\n')) return;
        const prompt = extractStdinPrompt(rawIn);
        if (holdInitialTurn) return;
        goalPrompts.push(prompt);
        const sid = '00000000-0000-4000-8000-000000007301';
        proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: sid })}\n`);
        proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: 'GOAL_3A_FINISHED\n<!-- GOAL_COMPLETE -->' })}\n`);
        proc.exitCode = 0;
        setImmediate(() => {
          proc.emit('exit', 0, null);
          proc.emit('close', 0, null);
        });
      });
      return proc;
    },
  });

  let throwOnceOnGoalDrainSave = false;
  const origSaveSync = hub.store.saveSync.bind(hub.store);
  hub.store.saveSync = (st, opts) => {
    if (throwOnceOnGoalDrainSave && st && st.leads?.some((l) => Boolean(l?.inflight?.opts?.goalTurn))) {
      throwOnceOnGoalDrainSave = false;
      throw new Error('Simulated async storage failure during /goal drain');
    }
    return origSaveSync(st, opts);
  };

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
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, json };
  };

  const lead = (await api('POST', '/api/leads', {
    name: 'Rolled-Back Goal Retry Lead',
    provider: 'claude',
    workspace: workDir,
  })).json.lead;

  // 1. Start an active turn so POST /api/leads/:id/message with `/goal ...` and busyAction: 'steer' enters forceSteerLeadMessage.
  await api('POST', `/api/leads/${lead.id}/message`, { text: 'ACTIVE_TURN_BEFORE_GOAL_7301', mode: 'ACT' });
  await until(() => spawnedCount === 1, { label: 'initial active turn spawned' });

  // 2. Send `/goal ...` via POST /api/leads/:id/message with a client requestId while arming an async failure on goal drain.
  const requestId = 'req-goal-retry-3a-0001';
  const goalPayload = {
    text: '/goal 2t Deliver verified regression suite',
    requestId,
    busyAction: 'steer',
    mode: 'ACT',
  };
  throwOnceOnGoalDrainSave = true;
  const firstRes = await api('POST', `/api/leads/${lead.id}/message`, goalPayload);
  assert.equal(firstRes.status >= 500, true, `Expected initial /goal dispatch failure HTTP 5xx, got ${firstRes.status}`);

  const diskAfterRollback = readHarnessState(dir);
  const rolledBackLead = diskAfterRollback.leads.find((l) => l.id === lead.id);
  assert.equal(rolledBackLead?.goal ?? null, null, 'Rolled-back /goal must leave lead.goal null');

  // 3. Retry the unacknowledged `/goal` chat message with the SAME requestId (matching TUI promptAttempts / Web UI draftRequests).
  holdInitialTurn = false;
  const retryRes = await api('POST', `/api/leads/${lead.id}/message`, goalPayload);
  assert.equal(retryRes.status, 200, `Expected retried /goal HTTP 200, got ${retryRes.status}: ${JSON.stringify(retryRes.json)}`);
  assert.notEqual(
    retryRes.json?.replayed,
    true,
    `Retried /goal with same requestId short-circuited as replayed receipt instead of running handleLeadGoalCommand: ${JSON.stringify(retryRes.json)}`,
  );
  assert.equal(
    Boolean(diskAfterRollback.messageReceipts?.[requestId]),
    false,
    `snap.restore() left state.messageReceipts[${requestId}] persisted after rollback`,
  );
  assert.equal(retryRes.json?.action, 'set');

  const settledLead = await until(async () => {
    const l = (await api('GET', `/api/leads/${lead.id}`)).json.lead;
    return l?.status === 'ready' && l?.goal?.status === 'achieved' ? l : null;
  }, { label: 'retried /goal turn ran and completed' });

  assert.equal(settledLead.goal.objective, 'Deliver verified regression suite');
  assert.equal(goalPrompts.length, 1);
  assert.ok(goalPrompts[0].includes('Deliver verified regression suite'));
});
