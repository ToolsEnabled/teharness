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

test('(a) Finding 2: post-accept normal turn on Claude switched to a custom CLI provider across hub restart delivers P0 once on the recovered turn and does not repeat it on the following turn', async (t) => {
  const dir = makeTempDir('th-u5-f2-');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });

  let holdAfterInit = false;
  let claudeSeq = 0;
  let customSeq = 0;
  const claudeSpawns = [];
  const customCliRuns = [];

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
    detectCliOnPath: (bin) => ({ bin, installed: ['claude', 'u5-custom-cli'].includes(bin), healthy: true }),
    readResources: () => ({ availableBytes: 24 * GiB, totalBytes: 48 * GiB, load1m: 0.4, cores: 16, cpuBusyPercent: 10 }),
    spawnImpl: (bin, args = []) => {
      const proc = makeFakeProc();
      if (bin === 'u5-custom-cli') {
        customSeq += 1;
        const prompt = getFlagArg(args, '--prompt') ?? String(args[0] || '');
        const reply = `CUSTOM_CLI_REPLY_810${customSeq}`;
        customCliRuns.push({ args: [...args], prompt, reply });
        setImmediate(() => {
          proc.stdout.write(reply);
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
        claudeSeq += 1;
        const sid = resumed || `00000000-0000-4000-8000-00000000810${claudeSeq}`;
        const reply = `CLAUDE_F2_R0_810${claudeSeq}`;
        claudeSpawns.push({ args: [...args], resumed, sid, reply, prompt });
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

  assert.equal((await api('POST', '/api/telogins', {
    action: 'add_custom_provider',
    id: 'cp-u5-cli',
    kind: 'custom-cli',
    label: 'U5 Custom CLI',
    command: 'u5-custom-cli',
    argsTemplate: ['--prompt', '{prompt}'],
    model: 'u5-custom-model-1',
  })).status, 200);

  const lead = (await api('POST', '/api/leads', {
    name: 'Finding 2 Custom CLI Switch Lead',
    provider: 'claude',
    workspace: workDir,
  })).json.lead;

  // 1. Complete Turn 0 (P0 -> R0) on Claude so sid0 is saved and caught up.
  const P0 = 'F2_CLAUDE_PRIOR_P0_8101';
  await api('POST', `/api/leads/${lead.id}/message`, { text: P0, mode: 'ACT' });
  await until(async () => (
    claudeSpawns.length === 1
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'Claude Turn 0 completed' });
  const sid0 = claudeSpawns[0].sid;
  const R0 = claudeSpawns[0].reply;

  // 2. Start normal Turn 1 (T1) on --resume sid0 and hold AFTER init so turn_accepted persists T1.session.
  holdAfterInit = true;
  const T1 = 'F2_NORMAL_TURN1_SUMMARIZE_8102';
  await api('POST', `/api/leads/${lead.id}/message`, { text: T1, mode: 'ACT' });
  await until(() => {
    const persisted = readHarnessState(dir);
    const pLead = persisted.leads.find((l) => l.id === lead.id);
    return pLead?.inflight?.session?.threadId === sid0 && !pLead.inflight.effectivePrompt;
  }, { label: 'Turn 1 accepted on Claude sid0' });

  // 3. Switch the lead to the custom CLI provider while T1 is post-accept in-flight, then restart the hub.
  assert.equal((await api('PATCH', `/api/leads/${lead.id}`, {
    provider: 'custom',
    customProviderId: 'cp-u5-cli',
  })).status, 200);

  await hub.close();
  hub = null;
  holdAfterInit = false;
  claudeSpawns.length = 0;
  customCliRuns.length = 0;

  hub = makeHub();
  listen = await hub.listen();
  token = readOperatorToken(dir);

  await until(async () => (
    customCliRuns.length === 1
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'recovered Turn 1 completed on custom CLI' });

  // 4. Send Turn 2 (T2) on the custom CLI provider.
  const T2 = 'F2_CUSTOM_FOLLOWUP_TURN2_8103';
  await api('POST', `/api/leads/${lead.id}/message`, { text: T2, mode: 'ACT' });
  await until(async () => (
    customCliRuns.length === 2
    && (await api('GET', `/api/leads/${lead.id}`)).json.lead?.status === 'ready'
  ), { label: 'Turn 2 completed on custom CLI' });

  assert.equal(claudeSpawns.length, 0, 'recovered T1 and T2 must execute on custom CLI, not Claude');
  const recoveredT1Prompt = customCliRuns[0].prompt;
  const followupT2Prompt = customCliRuns[1].prompt;

  assert.equal(
    countOccurrences(recoveredT1Prompt, P0),
    1,
    `Expected recovered custom-CLI turn prompt to contain P0 (${P0}) exactly once:\n${recoveredT1Prompt}`,
  );
  assert.equal(
    countOccurrences(recoveredT1Prompt, R0),
    1,
    `Expected recovered custom-CLI turn prompt to contain R0 (${R0}) exactly once:\n${recoveredT1Prompt}`,
  );
  assert.equal(
    countOccurrences(recoveredT1Prompt, T1),
    1,
    `Expected recovered custom-CLI turn prompt to contain T1 (${T1}) exactly once:\n${recoveredT1Prompt}`,
  );

  assert.ok(followupT2Prompt.includes(T2), `Expected T2 prompt to contain ${T2}:\n${followupT2Prompt}`);
  assert.equal(
    countOccurrences(followupT2Prompt, P0),
    0,
    `Expected following turn T2 on custom CLI not to receive P0 again:\n${followupT2Prompt}`,
  );
  assert.equal(
    countOccurrences(followupT2Prompt, R0),
    0,
    `Expected following turn T2 on custom CLI not to receive R0 again:\n${followupT2Prompt}`,
  );
  assert.equal(
    followupT2Prompt.includes('[Context handoff from '),
    false,
    `Expected no stale [Context handoff] block on T2:\n${followupT2Prompt}`,
  );
});

test('(b) Finding 1, vendor switch: post-accept prompt-accepting slash commands (/plan, workspace skill, /code-review) switched to another vendor across hub restart do not lose prior context', async (t) => {
  const dir = makeTempDir('th-u5-f1b-');
  const workDir = path.join(dir, 'work');
  const skillDir = path.join(workDir, '.agents', 'skills', 'fix-bug');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    '---\nname: fix-bug\ndescription: Diagnose and fix a bug with regression tests\n---\nFix the reported bug carefully.\n',
    'utf8',
  );

  let holdAfterInit = false;
  let claudeSeq = 0;
  let agySeq = 0;
  let codexThreadSeq = 0;
  let codexTurnSeq = 0;
  const claudeSpawns = [];
  const agySpawns = [];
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
    detectCliOnPath: (bin) => ({ bin, installed: ['claude', 'codex', 'agy'].includes(bin), healthy: true }),
    readResources: () => ({ availableBytes: 24 * GiB, totalBytes: 48 * GiB, load1m: 0.4, cores: 16, cpuBusyPercent: 10 }),
    spawnImpl: (bin, args = []) => {
      const proc = makeFakeProc();
      if (bin === 'claude') {
        let stdinBuf = '';
        const resumed = getFlagArg(args, '--resume');
        proc.stdin.on('data', (chunk) => {
          stdinBuf += chunk.toString('utf8');
          if (!stdinBuf.includes('\n')) return;
          const prompt = extractStdinPrompt(stdinBuf);
          claudeSeq += 1;
          const sid = resumed || `00000000-0000-4000-8000-00000000820${claudeSeq}`;
          const reply = `CLAUDE_F1B_REPLY_820${claudeSeq}`;
          claudeSpawns.push({ args: [...args], resumed, sid, reply, prompt });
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

      if (bin === 'agy') {
        let stdinBuf = '';
        const resumed = getFlagArg(args, '--resume');
        proc.stdin.on('data', (chunk) => {
          stdinBuf += chunk.toString('utf8');
          if (!stdinBuf.includes('\n')) return;
          const prompt = extractStdinPrompt(stdinBuf);
          agySeq += 1;
          const sid = resumed || `agy-u5-sid-821${agySeq}`;
          const reply = `AGY_F1B_REPLY_821${agySeq}`;
          agySpawns.push({ args: [...args], resumed, sid, reply, prompt });
          proc.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: sid, init: { model: 'gemini-4-neon' } })}\n`);
          proc.stdout.write(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: reply } })}\n`);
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
            activeTid = `thr-codex-u5-${codexThreadSeq}`;
            wasResumed = false;
            proc.stdout.write(`${JSON.stringify({ id: msg.id, result: { thread: { id: activeTid } } })}\n`);
          } else if (msg.method === 'thread/resume') {
            activeTid = msg.params?.threadId || 'thr-codex-u5-resumed';
            wasResumed = true;
            proc.stdout.write(`${JSON.stringify({ id: msg.id, result: { thread: { id: activeTid } } })}\n`);
          } else if (msg.method === 'turn/start' || msg.method === 'review/start') {
            codexTurnSeq += 1;
            const text = msg.method === 'turn/start'
              ? (msg.params?.input || []).map((p) => p?.text || '').join('\n')
              : JSON.stringify(msg.params?.target || {});
            const turnId = `ct-u5-${codexTurnSeq}`;
            const reply = `CODEX_F1B_REPLY_${codexTurnSeq}`;
            codexTurns.push({ method: msg.method, threadId: activeTid, wasResumed, prompt: text, reply });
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

  // Lead B1: Claude `/plan ...` -> switched to Codex (prompt-accepting on both vendors).
  const leadPlan = (await api('POST', '/api/leads', {
    name: 'Claude Plan to Codex Lead',
    provider: 'claude',
    workspace: workDir,
  })).json.lead;

  // Lead B2: Claude workspace skill `/fix-bug ...` -> switched to Antigravity (workspace skill on both vendors).
  const leadSkill = (await api('POST', '/api/leads', {
    name: 'Claude Skill to Antigravity Lead',
    provider: 'claude',
    workspace: workDir,
  })).json.lead;

  // Lead B3: Claude `/code-review ...` -> switched to Codex (prompt-accepting on Claude, deferred to T2 on Codex).
  const leadReview = (await api('POST', '/api/leads', {
    name: 'Claude CodeReview to Codex Lead',
    provider: 'claude',
    workspace: workDir,
  })).json.lead;

  // 1. Complete Turn 0 (P0 -> R0) on all three Claude leads.
  const P0_PLAN = 'F1B_PLAN_PRIOR_P0_8201';
  const P0_SKILL = 'F1B_SKILL_PRIOR_P0_8211';
  const P0_REV = 'F1B_REVIEW_PRIOR_P0_8221';
  await api('POST', `/api/leads/${leadPlan.id}/message`, { text: P0_PLAN, mode: 'ACT' });
  await api('POST', `/api/leads/${leadSkill.id}/message`, { text: P0_SKILL, mode: 'ACT' });
  await api('POST', `/api/leads/${leadReview.id}/message`, { text: P0_REV, mode: 'ACT' });
  await until(async () => (
    claudeSpawns.length === 3
    && (await api('GET', `/api/leads/${leadPlan.id}`)).json.lead?.status === 'ready'
    && (await api('GET', `/api/leads/${leadSkill.id}`)).json.lead?.status === 'ready'
    && (await api('GET', `/api/leads/${leadReview.id}`)).json.lead?.status === 'ready'
  ), { label: 'Turn 0 completed on all 3 Claude leads' });

  const t0Plan = claudeSpawns.find((s) => s.prompt.includes(P0_PLAN));
  const t0Skill = claudeSpawns.find((s) => s.prompt.includes(P0_SKILL));
  const t0Rev = claudeSpawns.find((s) => s.prompt.includes(P0_REV));

  // 2. Start post-accept prompt-accepting slash commands on --resume sid0 and hold AFTER init.
  holdAfterInit = true;
  await api('POST', `/api/leads/${leadPlan.id}/message`, { text: '/plan B1_KEY_ROTATION_8202', mode: 'ACT' });
  await api('POST', `/api/leads/${leadSkill.id}/message`, { text: '/fix-bug B2_AUTH_RACE_8212', mode: 'ACT' });
  await api('POST', `/api/leads/${leadReview.id}/message`, { text: '/code-review B3_DIFF_CHECK_8222', mode: 'ACT' });

  await until(() => {
    const persisted = readHarnessState(dir);
    const pPlan = persisted.leads.find((l) => l.id === leadPlan.id);
    const pSkill = persisted.leads.find((l) => l.id === leadSkill.id);
    const pRev = persisted.leads.find((l) => l.id === leadReview.id);
    return pPlan?.inflight?.session?.threadId === t0Plan.sid
      && pSkill?.inflight?.session?.threadId === t0Skill.sid
      && pRev?.inflight?.session?.threadId === t0Rev.sid
      && !pPlan.inflight.effectivePrompt
      && !pSkill.inflight.effectivePrompt
      && !pRev.inflight.effectivePrompt;
  }, { label: 'all 3 prompt-accepting slash turns accepted on Claude' });

  // 3. Switch vendors while T1 is post-accept in-flight, then restart the hub.
  assert.equal((await api('PATCH', `/api/leads/${leadPlan.id}`, { provider: 'codex' })).status, 200);
  assert.equal((await api('PATCH', `/api/leads/${leadSkill.id}`, { provider: 'antigravity' })).status, 200);
  assert.equal((await api('PATCH', `/api/leads/${leadReview.id}`, { provider: 'codex' })).status, 200);

  await hub.close();
  hub = null;
  holdAfterInit = false;
  claudeSpawns.length = 0;
  agySpawns.length = 0;
  codexTurns.length = 0;

  hub = makeHub();
  listen = await hub.listen();
  token = readOperatorToken(dir);

  await until(async () => (
    codexTurns.length === 2
    && agySpawns.length === 1
    && (await api('GET', `/api/leads/${leadPlan.id}`)).json.lead?.status === 'ready'
    && (await api('GET', `/api/leads/${leadSkill.id}`)).json.lead?.status === 'ready'
    && (await api('GET', `/api/leads/${leadReview.id}`)).json.lead?.status === 'ready'
  ), { label: 'recovered T1 turns completed on Codex and Antigravity' });

  const recPlanT1 = codexTurns.find((c) => c.prompt.includes('B1_KEY_ROTATION_8202'));
  const recRevT1 = codexTurns.find((c) => c.prompt.includes('B3_DIFF_CHECK_8222'));
  const recSkillT1 = agySpawns[0];
  assert.ok(recPlanT1, 'expected recovered /plan T1 on Codex');
  assert.ok(recRevT1, 'expected recovered /code-review T1 on Codex');
  assert.ok(recSkillT1?.prompt.includes('B2_AUTH_RACE_8212'), 'expected recovered /fix-bug T1 on Antigravity');
  assert.equal(recPlanT1.wasResumed, false, 'Codex must start a new thread, not carry over Claude sid0');
  assert.equal(recRevT1.wasResumed, false, 'Codex must start a new thread, not carry over Claude sid0');
  assert.equal(recSkillT1.resumed, null, 'Antigravity must start a new conversation, not carry over Claude sid0');

  // 4. Send next normal Turn 2 (T2) on all three switched leads.
  await api('POST', `/api/leads/${leadPlan.id}/message`, { text: 'B1_CODEX_NORMAL_T2_8203', mode: 'ACT' });
  await api('POST', `/api/leads/${leadSkill.id}/message`, { text: 'B2_AGY_NORMAL_T2_8213', mode: 'ACT' });
  await api('POST', `/api/leads/${leadReview.id}/message`, { text: 'B3_CODEX_NORMAL_T2_8223', mode: 'ACT' });

  await until(async () => (
    codexTurns.length === 4
    && agySpawns.length === 2
    && (await api('GET', `/api/leads/${leadPlan.id}`)).json.lead?.status === 'ready'
    && (await api('GET', `/api/leads/${leadSkill.id}`)).json.lead?.status === 'ready'
    && (await api('GET', `/api/leads/${leadReview.id}`)).json.lead?.status === 'ready'
  ), { label: 'follow-up normal T2 turns completed on all 3 switched leads' });

  const t2Plan = codexTurns.find((c) => c.prompt.includes('B1_CODEX_NORMAL_T2_8203'));
  const t2Rev = codexTurns.find((c) => c.prompt.includes('B3_CODEX_NORMAL_T2_8223'));
  const t2Skill = agySpawns[1];

  // Lead B1 (`/plan` -> Codex): P0 & R0 delivered exactly once across (T1, T2) — attached to T1, not repeated on T2.
  const planP0Count = countOccurrences(recPlanT1.prompt, P0_PLAN) + countOccurrences(t2Plan.prompt, P0_PLAN);
  const planR0Count = countOccurrences(recPlanT1.prompt, t0Plan.reply) + countOccurrences(t2Plan.prompt, t0Plan.reply);
  assert.equal(
    planP0Count,
    1,
    `Expected ${P0_PLAN} exactly once across Codex recovered /plan T1 and T2 (got ${planP0Count}).\nT1:\n${recPlanT1.prompt}\nT2:\n${t2Plan.prompt}`,
  );
  assert.equal(planR0Count, 1, `Expected ${t0Plan.reply} exactly once across Codex T1 and T2 (got ${planR0Count})`);

  // Lead B2 (workspace skill `/fix-bug` -> Antigravity): P0 & R0 delivered exactly once across (T1, T2).
  const skillP0Count = countOccurrences(recSkillT1.prompt, P0_SKILL) + countOccurrences(t2Skill.prompt, P0_SKILL);
  const skillR0Count = countOccurrences(recSkillT1.prompt, t0Skill.reply) + countOccurrences(t2Skill.prompt, t0Skill.reply);
  assert.equal(
    skillP0Count,
    1,
    `Expected ${P0_SKILL} exactly once across Antigravity recovered /fix-bug T1 and T2 (got ${skillP0Count}).\nT1:\n${recSkillT1.prompt}\nT2:\n${t2Skill.prompt}`,
  );
  assert.equal(skillR0Count, 1, `Expected ${t0Skill.reply} exactly once across Antigravity T1 and T2 (got ${skillR0Count})`);

  // Lead B3 (`/code-review` -> Codex, deferred on Codex): P0 & R0 delivered exactly once across (T1, T2) — on T2.
  const revP0Count = countOccurrences(recRevT1.prompt, P0_REV) + countOccurrences(t2Rev.prompt, P0_REV);
  const revR0Count = countOccurrences(recRevT1.prompt, t0Rev.reply) + countOccurrences(t2Rev.prompt, t0Rev.reply);
  assert.equal(
    revP0Count,
    1,
    `Expected ${P0_REV} exactly once across Codex recovered /code-review T1 and T2 (got ${revP0Count}).\nT1:\n${recRevT1.prompt}\nT2:\n${t2Rev.prompt}`,
  );
  assert.equal(revR0Count, 1, `Expected ${t0Rev.reply} exactly once across Codex /code-review T1 and T2 (got ${revR0Count})`);
});

test('(c) Finding 1, same vendor with saved account unusable: recovered native slash command runs as typed and next normal turn receives the prior conversation once', async (t) => {
  const dir = makeTempDir('th-u5-f1c-');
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
        const sid = resumed || `00000000-0000-4000-8000-00000000830${claudeSeq}`;
        const reply = `CLAUDE_F1C_REPLY_830${claudeSeq}`;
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

  // Start with Account A enabled and Account B disabled so both leads deterministically bind Turn 0 & Turn 1 to Account A.
  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-claude-local', profileDir: profA, enabled: true })).status, 200);
  assert.equal((await api('POST', '/api/telogins', { action: 'add', provider: 'claude', id: 'acc-claude-b', label: 'Claude B', profileDir: profB, enabled: false })).status, 200);

  // Lead C1: unpinned auto-account lead (`accountId: null`) — pendingHandoffContext is null before restart recovery moves T1.
  const leadAuto = (await api('POST', '/api/leads', {
    name: 'Unusable Saved Account Auto Lead',
    provider: 'claude',
    workspace: workDir,
  })).json.lead;

  // Lead C2: pinned to Account A initially, then switched to Account B when Account A is disabled — pendingHandoffContext is set before restart.
  const leadSwitched = (await api('POST', '/api/leads', {
    name: 'Unusable Saved Account Switched Lead',
    provider: 'claude',
    accountId: 'acc-claude-local',
    workspace: workDir,
  })).json.lead;

  // 1. Complete Turn 0 (P0 -> R0) on Account A for both leads.
  const P0_AUTO = 'F1C_AUTO_PRIOR_P0_8301';
  const P0_SW = 'F1C_SWITCHED_PRIOR_P0_8311';
  await api('POST', `/api/leads/${leadAuto.id}/message`, { text: P0_AUTO, mode: 'ACT' });
  await api('POST', `/api/leads/${leadSwitched.id}/message`, { text: P0_SW, mode: 'ACT' });
  await until(async () => (
    claudeSpawns.length === 2
    && (await api('GET', `/api/leads/${leadAuto.id}`)).json.lead?.status === 'ready'
    && (await api('GET', `/api/leads/${leadSwitched.id}`)).json.lead?.status === 'ready'
  ), { label: 'Turn 0 completed on Account A for both leads' });

  const t0Auto = claudeSpawns.find((s) => s.prompt.includes(P0_AUTO));
  const t0Sw = claudeSpawns.find((s) => s.prompt.includes(P0_SW));
  assert.equal(t0Auto.configDir, profA);
  assert.equal(t0Sw.configDir, profA);

  // 2. Start native slash commands on --resume sid0 and hold AFTER init so turn_accepted persists T1.session on Account A.
  holdAfterInit = true;
  const SLASH_AUTO = '/plan C1_AUTO_SLASH_PLAN_8302';
  const SLASH_SW = '/plan C2_SWITCHED_SLASH_PLAN_8312';
  await api('POST', `/api/leads/${leadAuto.id}/message`, { text: SLASH_AUTO, mode: 'ACT' });
  await api('POST', `/api/leads/${leadSwitched.id}/message`, { text: SLASH_SW, mode: 'ACT' });
  await until(() => {
    const persisted = readHarnessState(dir);
    const pAuto = persisted.leads.find((l) => l.id === leadAuto.id);
    const pSw = persisted.leads.find((l) => l.id === leadSwitched.id);
    return pAuto?.inflight?.session?.threadId === t0Auto.sid
      && pAuto?.inflight?.session?.accountId === 'acc-claude-local'
      && pSw?.inflight?.session?.threadId === t0Sw.sid
      && pSw?.inflight?.session?.accountId === 'acc-claude-local'
      && !pAuto.inflight.effectivePrompt
      && !pSw.inflight.effectivePrompt;
  }, { label: 'native slash T1 accepted on Account A for both leads' });

  // 3. Enable Account B, make saved Account A unusable (disabled), and move pinned leadSwitched to Account B.
  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-claude-b', enabled: true })).status, 200);
  assert.equal((await api('POST', '/api/telogins', { action: 'update', id: 'acc-claude-local', enabled: false })).status, 200);
  assert.equal((await api('PATCH', `/api/leads/${leadSwitched.id}`, { accountId: 'acc-claude-b' })).status, 200);

  // 4. Restart the hub so both recovered slash turns move off unusable Account A onto Account B via recoveryHandoff.
  await hub.close();
  hub = null;
  holdAfterInit = false;
  claudeSpawns.length = 0;

  hub = makeHub();
  listen = await hub.listen();
  token = readOperatorToken(dir);

  await until(async () => (
    claudeSpawns.length === 2
    && (await api('GET', `/api/leads/${leadAuto.id}`)).json.lead?.status === 'ready'
    && (await api('GET', `/api/leads/${leadSwitched.id}`)).json.lead?.status === 'ready'
  ), { label: 'recovered native slash turns completed on Account B' });

  const recAuto = claudeSpawns.find((s) => s.prompt.includes('C1_AUTO_SLASH_PLAN_8302'));
  const recSw = claudeSpawns.find((s) => s.prompt.includes('C2_SWITCHED_SLASH_PLAN_8312'));
  assert.ok(recAuto, 'expected recovered slash spawn for leadAuto');
  assert.ok(recSw, 'expected recovered slash spawn for leadSwitched');

  // Verify each recovered native slash command ran on Account B in a fresh session EXACTLY as typed (no prior-context wrapper).
  assert.equal(recAuto.configDir, profB, 'recovered slash on leadAuto must run on Account B');
  assert.equal(recAuto.resumed, null, 'recovered slash on Account B must start a fresh conversation');
  assert.equal(
    recAuto.prompt,
    SLASH_AUTO,
    `Expected recovered native slash command on leadAuto to run as typed without prior-context wrapper:\n${recAuto.prompt}`,
  );
  assert.equal(getFlagArg(recAuto.args, '--append-system-prompt'), null);

  assert.equal(recSw.configDir, profB, 'recovered slash on leadSwitched must run on Account B');
  assert.equal(recSw.resumed, null, 'recovered slash on Account B must start a fresh conversation');
  assert.equal(
    recSw.prompt,
    SLASH_SW,
    `Expected recovered native slash command on leadSwitched to run as typed without prior-context wrapper:\n${recSw.prompt}`,
  );
  assert.equal(getFlagArg(recSw.args, '--append-system-prompt'), null);

  // 5. Send the next normal turn (T2) on both leads: each must resume Account B's new session and receive P0 -> R0 once.
  claudeSpawns.length = 0;
  const T2_AUTO = 'F1C_AUTO_NORMAL_T2_8303';
  const T2_SW = 'F1C_SWITCHED_NORMAL_T2_8313';
  await api('POST', `/api/leads/${leadAuto.id}/message`, { text: T2_AUTO, mode: 'ACT' });
  await api('POST', `/api/leads/${leadSwitched.id}/message`, { text: T2_SW, mode: 'ACT' });
  await until(async () => (
    claudeSpawns.length === 2
    && (await api('GET', `/api/leads/${leadAuto.id}`)).json.lead?.status === 'ready'
    && (await api('GET', `/api/leads/${leadSwitched.id}`)).json.lead?.status === 'ready'
  ), { label: 'next normal Turn 2 completed on both leads' });

  const t2Auto = claudeSpawns.find((s) => s.prompt.includes(T2_AUTO));
  const t2Sw = claudeSpawns.find((s) => s.prompt.includes(T2_SW));
  assert.ok(t2Auto, 'expected T2 spawn for leadAuto');
  assert.ok(t2Sw, 'expected T2 spawn for leadSwitched');

  assert.equal(t2Auto.configDir, profB);
  assert.equal(t2Auto.resumed, recAuto.sid, 'T2 on leadAuto should resume the Account B conversation created by T1');
  assert.equal(
    countOccurrences(t2Auto.prompt, P0_AUTO),
    1,
    `Expected T2 on leadAuto to receive prior P0 (${P0_AUTO}) once:\n${t2Auto.prompt}`,
  );
  assert.equal(
    countOccurrences(t2Auto.prompt, t0Auto.reply),
    1,
    `Expected T2 on leadAuto to receive prior R0 (${t0Auto.reply}) once:\n${t2Auto.prompt}`,
  );
  assert.equal(
    t2Auto.prompt.includes(SLASH_AUTO) || t2Auto.prompt.includes(recAuto.reply),
    false,
    `T2 on leadAuto should not duplicate T1 slash command/reply already committed to ${recAuto.sid}:\n${t2Auto.prompt}`,
  );

  assert.equal(t2Sw.configDir, profB);
  assert.equal(t2Sw.resumed, recSw.sid, 'T2 on leadSwitched should resume the Account B conversation created by T1');
  assert.equal(
    countOccurrences(t2Sw.prompt, P0_SW),
    1,
    `Expected T2 on leadSwitched to receive prior P0 (${P0_SW}) once:\n${t2Sw.prompt}`,
  );
  assert.equal(
    countOccurrences(t2Sw.prompt, t0Sw.reply),
    1,
    `Expected T2 on leadSwitched to receive prior R0 (${t0Sw.reply}) once:\n${t2Sw.prompt}`,
  );
  assert.equal(
    t2Sw.prompt.includes(SLASH_SW) || t2Sw.prompt.includes(recSw.reply),
    false,
    `T2 on leadSwitched should not duplicate T1 slash command/reply already committed to ${recSw.sid}:\n${t2Sw.prompt}`,
  );

  // 6. Send Turn 3 (T3) on leadAuto to confirm pendingHandoffContext was consumed on T2 and is not repeated.
  claudeSpawns.length = 0;
  const T3_AUTO = 'F1C_AUTO_CLEAN_T3_8304';
  await api('POST', `/api/leads/${leadAuto.id}/message`, { text: T3_AUTO, mode: 'ACT' });
  await until(async () => (
    claudeSpawns.length === 1
    && (await api('GET', `/api/leads/${leadAuto.id}`)).json.lead?.status === 'ready'
  ), { label: 'Turn 3 on leadAuto completed' });
  assert.equal(countOccurrences(claudeSpawns[0].prompt, P0_AUTO), 0, `T3 must not repeat P0:\n${claudeSpawns[0].prompt}`);
});
