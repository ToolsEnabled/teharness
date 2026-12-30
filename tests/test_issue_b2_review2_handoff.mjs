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
import { readOperatorToken } from '../server/lib/operator-auth.mjs';
import { readHarnessState } from './fixture-state-path.mjs';

const GiB = 1024 ** 3;

function makeTempDir(prefix) {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function removeTempDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

async function until(probe, { timeoutMs = 15_000, intervalMs = 25, label = 'condition' } = {}) {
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
    } catch {}
  }
  return String(rawStdin || '');
}

function getFlagArg(args, flag) {
  const idx = Array.isArray(args) ? args.indexOf(flag) : -1;
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null;
}

test('Finding 1 Trigger A (/goal steer): post-restart /goal steer on Claude, Antigravity, and Grok delivers superseded prompt to the model while keeping zero-handoff native /goal unchanged', async (t) => {
  const dir = makeTempDir('th-b2r2-f1a-goal-');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });

  let localCpu = 12;
  let holdCurrentTurn = false;
  const claudeTurns = [];
  const agyTurns = [];
  const grokTurns = [];
  const claudeSess0 = '00000000-0000-4000-8000-000000000101';
  const agyConv0 = '00000000-0000-4000-8000-000000000202';
  const grokSess0 = 'grok-sess-00000303';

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
    detectCliOnPath: (bin) => ({ bin, installed: ['claude', 'agy', 'grok'].includes(bin), healthy: true }),
    readResources: () => ({
      availableBytes: 24 * GiB,
      totalBytes: 48 * GiB,
      load1m: localCpu > 60 ? 30.0 : 0.5,
      cores: 16,
      cpuBusyPercent: localCpu,
    }),
    spawnImpl: (cmd, args) => {
      const proc = Object.assign(new EventEmitter(), {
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
            const idx = claudeTurns.length;
            claudeTurns.push({ idx, resumed, args: [...args], prompt });
            if (holdCurrentTurn) return;
            const replyText = prompt.includes('finish claude task A')
              ? `CLAUDE_GOAL_DONE_${idx}\n<!-- GOAL_COMPLETE -->`
              : `CLAUDE_REPLY_${idx}`;
            proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: claudeSess0 })}\n`);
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
            agyTurns.push({ idx, resumed, args: [...args], prompt });
            if (holdCurrentTurn) return;
            const cid = resumed || (prompt.includes('PURE_AGY_GOAL') ? 'agy-pure-conv' : agyConv0);
            const replyText = (prompt.includes('finish agy task A') || prompt.includes('PURE_AGY_GOAL'))
              ? `AGY_GOAL_DONE_${idx}\n<!-- GOAL_COMPLETE -->`
              : `AGY_REPLY_${idx}`;
            proc.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: cid, init: { model: 'gemini-4-neon' } })}\n`);
            proc.stdout.write(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: replyText } })}\n`);
            proc.exitCode = 0;
            setImmediate(() => {
              proc.emit('exit', 0, null);
              proc.emit('close', 0, null);
            });
          } else if (String(cmd).includes('grok') && msg?.jsonrpc === '2.0') {
            if (msg.method === 'initialize') {
              proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })}\n`);
            } else if (msg.method === 'session/new' || msg.method === 'session/load') {
              if (holdCurrentTurn) return;
              const sid = msg.params?.sessionId || grokSess0;
              proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid } })}\n`);
            } else if (msg.method === 'session/prompt') {
              const prompt = extractStdinPrompt(line);
              const idx = grokTurns.length;
              grokTurns.push({ idx, args: [...args], prompt });
              if (holdCurrentTurn) return;
              const replyText = prompt.includes('finish grok task A')
                ? `GROK_GOAL_DONE_${idx}\n<!-- GOAL_COMPLETE -->`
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

  const claudeLead = await createLead('Claude Goal Handoff', 'claude');
  const agyLead = await createLead('Agy Goal Handoff', 'antigravity');
  const grokLead = await createLead('Grok Goal Handoff', 'grok');

  // Turn 0 establishes saved sessions on all three leads.
  for (const [lead, sid] of [[claudeLead, claudeSess0], [agyLead, agyConv0], [grokLead, grokSess0]]) {
    const res = await fetch(`${url}/api/leads/${lead.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: `TURN0_${lead.provider.toUpperCase()}`, mode: 'ACT' }),
    });
    assert.equal(res.status, 200);
    await until(async () => {
      const l = (await (await fetch(`${url}/api/leads/${lead.id}`)).json()).lead;
      return l?.status === 'ready' && l?.cliSession?.threadId === sid ? l : null;
    }, { label: `${lead.provider} Turn 0 completion` });
  }

  // Turn 1 starts on each lead and is interrupted by hub restart before committing to the saved session.
  holdCurrentTurn = true;
  await fetch(`${url}/api/leads/${claudeLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'SUPERSEDED_PROMPT_CLAUDE_A1', mode: 'ACT' }),
  });
  await fetch(`${url}/api/leads/${agyLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'SUPERSEDED_PROMPT_AGY_A1', mode: 'ACT' }),
  });
  await fetch(`${url}/api/leads/${grokLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'SUPERSEDED_PROMPT_GROK_A1', mode: 'ACT' }),
  });
  await until(() => claudeTurns.length === 2 && agyTurns.length === 2, { label: 'Claude & Agy Turn 1 spawned' });

  await hub.close();
  hub = null;

  // Reboot at 90% CPU so recovered items stay queued, then steer each lead with `/goal ...`.
  localCpu = 90;
  holdCurrentTurn = false;
  hub = makeHub();
  ({ url } = await hub.listen());

  for (const [lead, goalText] of [
    [claudeLead, '/goal finish claude task A'],
    [agyLead, '/goal finish agy task A'],
    [grokLead, '/goal finish grok task A'],
  ]) {
    const res = await fetch(`${url}/api/leads/${lead.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: goalText, busyAction: 'steer', mode: 'ACT' }),
    });
    assert.equal(res.status, 200);
  }

  for (const lead of [claudeLead, agyLead, grokLead]) {
    await until(async () => {
      const l = (await (await fetch(`${url}/api/leads/${lead.id}`)).json()).lead;
      return l?.status === 'ready' && l?.goal?.status === 'achieved' ? l : null;
    }, { label: `${lead.provider} /goal steer completion` });
  }

  const claudeGoalTurn = claudeTurns.at(-1);
  assert.equal(claudeGoalTurn.resumed, claudeSess0);
  assert.ok(
    claudeGoalTurn.prompt.includes('SUPERSEDED_PROMPT_CLAUDE_A1'),
    `Claude /goal steer must include superseded prompt; got: ${claudeGoalTurn.prompt}`,
  );
  assert.ok(claudeGoalTurn.prompt.includes('finish claude task A'));

  const agyGoalTurn = agyTurns.at(-1);
  assert.equal(agyGoalTurn.resumed, agyConv0);
  assert.ok(
    agyGoalTurn.prompt.includes('SUPERSEDED_PROMPT_AGY_A1'),
    `Antigravity /goal steer must include superseded prompt; got: ${agyGoalTurn.prompt}`,
  );
  assert.ok(agyGoalTurn.prompt.includes('finish agy task A'));
  assert.equal(
    agyGoalTurn.prompt.startsWith('/goal'),
    false,
    'Antigravity /goal with handoff context must use harness goal framing (D414), not leading /goal',
  );

  const grokGoalTurn = grokTurns.at(-1);
  assert.ok(
    grokGoalTurn.prompt.includes('SUPERSEDED_PROMPT_GROK_A1'),
    `Grok /goal steer must include superseded prompt; got: ${grokGoalTurn.prompt}`,
  );
  assert.ok(grokGoalTurn.prompt.includes('finish grok task A'));

  // Control check: when there is NO pending handoff context, native /goal still sends leading `/goal ...` as before.
  localCpu = 12;
  const pureAgyLead = await createLead('Pure Agy Goal', 'antigravity');
  const pureRes = await fetch(`${url}/api/leads/${pureAgyLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '/goal PURE_AGY_GOAL', mode: 'ACT' }),
  });
  assert.equal(pureRes.status, 200);
  await until(async () => {
    const l = (await (await fetch(`${url}/api/leads/${pureAgyLead.id}`)).json()).lead;
    return l?.status === 'ready' && l?.goal?.status === 'achieved' ? l : null;
  }, { label: 'pure Antigravity native /goal completion' });
  const pureTurn = agyTurns.at(-1);
  assert.ok(pureTurn.prompt.startsWith('/goal PURE_AGY_GOAL'), `Expected leading /goal without handoff, got: ${pureTurn.prompt}`);
  assert.equal(pureTurn.args.includes('--disable-slash-commands'), false);
});

test('Finding 1 Trigger A (native CLI slash steer): post-restart native CLI slash steer delivers or retains pending handoff context without dropping the superseded prompt', async (t) => {
  const dir = makeTempDir('th-b2r2-f1a-slash-');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });

  let localCpu = 12;
  let holdCurrentTurn = false;
  const claudeTurns = [];
  const agyTurns = [];
  const compactRuns = [];
  const claudeSess0 = '00000000-0000-4000-8000-000000000404';
  const agyConv0 = '00000000-0000-4000-8000-000000000505';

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
    readResources: () => ({
      availableBytes: localCpu > 60 ? GiB : 24 * GiB,
      totalBytes: 48 * GiB,
      load1m: localCpu > 60 ? 30.0 : 0.5,
      cores: 16,
      cpuBusyPercent: localCpu,
    }),
    runImpl: async (cmd, args) => {
      compactRuns.push({ cmd, args: [...args] });
      return { exitCode: 0, stdout: 'Compacted conversation', stderr: '' };
    },
    spawnImpl: (cmd, args) => {
      const proc = Object.assign(new EventEmitter(), {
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
      let rawIn = '';
      proc.stdin.on('data', (chunk) => {
        rawIn += chunk.toString('utf8');
        if (!rawIn.includes('\n')) return;
        const prompt = extractStdinPrompt(rawIn);
        if (String(cmd).includes('claude')) {
          const resumed = getFlagArg(args, '--resume');
          claudeTurns.push({ resumed, args: [...args], prompt });
          if (holdCurrentTurn) return;
          proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: claudeSess0 })}\n`);
          proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: claudeSess0, result: 'CLAUDE_SLASH_OK' })}\n`);
        } else {
          const resumed = getFlagArg(args, '--conversation') || getFlagArg(args, '--resume');
          agyTurns.push({ resumed, args: [...args], prompt });
          if (holdCurrentTurn) return;
          proc.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: agyConv0, init: { model: 'gemini-4-neon' } })}\n`);
          proc.stdout.write(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'AGY_AFTER_COMPACT_OK' } })}\n`);
        }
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

  const claudeLead = (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Claude Native Slash Steer', provider: 'claude', workspace: workDir }),
  })).json()).lead;
  const agyLead = (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Agy Compact Steer', provider: 'antigravity', workspace: workDir }),
  })).json()).lead;

  // Turn 0 establishes saved sessions.
  await fetch(`${url}/api/leads/${claudeLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'CLAUDE_SLASH_T0', mode: 'ACT' }),
  });
  await fetch(`${url}/api/leads/${agyLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'AGY_COMPACT_T0', mode: 'ACT' }),
  });
  await until(async () => {
    const c = (await (await fetch(`${url}/api/leads/${claudeLead.id}`)).json()).lead;
    const a = (await (await fetch(`${url}/api/leads/${agyLead.id}`)).json()).lead;
    return c?.status === 'ready' && c?.cliSession?.threadId === claudeSess0
      && a?.status === 'ready' && a?.cliSession?.threadId === agyConv0;
  }, { label: 'Turn 0 sessions established' });

  // Turn 1 starts on both leads and is interrupted by hub restart before commit.
  holdCurrentTurn = true;
  await fetch(`${url}/api/leads/${claudeLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'LOST_BEFORE_CODE_REVIEW', mode: 'ACT' }),
  });
  await fetch(`${url}/api/leads/${agyLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'LOST_BEFORE_AGY_COMPACT', mode: 'ACT' }),
  });
  await until(() => claudeTurns.length === 2 && agyTurns.length === 2, { label: 'Turn 1 spawned before restart' });

  await hub.close();
  hub = null;

  localCpu = 90;
  holdCurrentTurn = false;
  hub = makeHub();
  ({ url } = await hub.listen());

  // Steer Claude with native slash `/code-review --fix`.
  const rSlash = await (await fetch(`${url}/api/leads/${claudeLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '/code-review --fix', busyAction: 'steer', nativeSlash: true, mode: 'ACT' }),
  })).json();
  assert.equal(rSlash.delivery, 'steered');
  const claudeAfterSlash = await until(async () => {
    const l = (await (await fetch(`${url}/api/leads/${claudeLead.id}`)).json()).lead;
    return claudeTurns.length >= 3 && l?.status === 'ready' ? l : null;
  }, { label: 'Claude native slash steer finished' });

  const slashTurn = claudeTurns[2];
  assert.equal(slashTurn.resumed, claudeSess0);
  assert.ok(
    slashTurn.prompt.startsWith('/code-review --fix'),
    `Slash command must remain at char 0; got: ${slashTurn.prompt}`,
  );
  assert.ok(
    slashTurn.prompt.includes('LOST_BEFORE_CODE_REVIEW'),
    `Claude /code-review steer must include superseded prompt LOST_BEFORE_CODE_REVIEW; got: ${slashTurn.prompt}`,
  );
  assert.equal(claudeAfterSlash.pendingHandoffContext, null);

  // Steer Antigravity with `/compact` (a CLI subcommand that sends no prompt), then verify a second steer/turn still carries LOST_BEFORE_AGY_COMPACT.
  localCpu = 90;
  const rCompact = await (await fetch(`${url}/api/leads/${agyLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '/compact', busyAction: 'steer', nativeSlash: true, mode: 'ACT' }),
  })).json();
  assert.equal(rCompact.delivery, 'steered');
  await until(async () => {
    const l = (await (await fetch(`${url}/api/leads/${agyLead.id}`)).json()).lead;
    return compactRuns.length === 1 && l?.status === 'ready' ? l : null;
  }, { label: 'Agy /compact subcommand finished' });
  assert.deepEqual(compactRuns[0].args, ['conversations', 'compact', '--yes', agyConv0]);

  localCpu = 12;
  await fetch(`${url}/api/leads/${agyLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'TURN_AFTER_COMPACT', mode: 'ACT' }),
  });
  await until(async () => {
    const l = (await (await fetch(`${url}/api/leads/${agyLead.id}`)).json()).lead;
    return agyTurns.length >= 3 && l?.status === 'ready' ? l : null;
  }, { label: 'Turn after /compact finished' });
  assert.ok(
    agyTurns[2].prompt.includes('LOST_BEFORE_AGY_COMPACT'),
    `Turn after /compact subcommand must still carry superseded prompt; got: ${agyTurns[2].prompt}`,
  );
});

test('Finding 1 Trigger B (i): second restart + steer before first steer commits to saved session preserves earliest lost prompt and worker result', async (t) => {
  const dir = makeTempDir('th-b2r2-f1b-restart-');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });

  let localCpu = 12;
  let holdCurrentTurn = false;
  const observedTurns = [];
  const sessionZero = '00000000-0000-4000-8000-000000000606';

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
      const proc = Object.assign(new EventEmitter(), {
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
      let rawIn = '';
      proc.stdin.on('data', (chunk) => {
        rawIn += chunk.toString('utf8');
        if (!rawIn.includes('\n')) return;
        const prompt = extractStdinPrompt(rawIn);
        const resumed = getFlagArg(args, '--resume');
        const idx = observedTurns.length;
        observedTurns.push({ idx, resumed, prompt });
        if (holdCurrentTurn) return;
        proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionZero })}\n`);
        proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: sessionZero, result: `REPLY_${idx}` })}\n`);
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
    body: JSON.stringify({ name: 'Chained Restart Steer Lead', provider: 'claude', workspace: workDir }),
  })).json()).lead;

  // Turn 0 commits sessionZero.
  await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'COMMITTED_TURN_0', mode: 'ACT' }),
  });
  await until(async () => {
    const l = (await (await fetch(`${url}/api/leads/${lead.id}`)).json()).lead;
    return l?.status === 'ready' && l?.cliSession?.threadId === sessionZero;
  }, { label: 'Turn 0 committed' });

  // Turn 1 starts and is interrupted by restart #1 before turn_accepted.
  holdCurrentTurn = true;
  await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'LOST_PROMPT_B1_EARLIEST', mode: 'ACT' }),
  });
  await until(() => observedTurns.length === 2, { label: 'Turn 1 spawned' });
  await hub.close();
  hub = null;

  // Boot #2 at 90% CPU; send STEER_B2 which embeds LOST_PROMPT_B1_EARLIEST and clears pendingHandoffContext,
  // but hold STEER_B2 before turn_accepted and restart #2.
  localCpu = 90;
  holdCurrentTurn = true;
  hub = makeHub();
  ({ url } = await hub.listen());

  const s2 = await (await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'STEER_B2_MIDDLE', busyAction: 'steer', mode: 'ACT' }),
  })).json();
  assert.equal(s2.delivery, 'steered');
  await until(() => observedTurns.length === 3, { label: 'STEER_B2 spawned before commit' });
  assert.ok(observedTurns[2].prompt.includes('LOST_PROMPT_B1_EARLIEST'));

  await hub.close();
  hub = null;

  // Boot #3 at 90% CPU; send STEER_B3_FINAL and let it complete.
  localCpu = 90;
  holdCurrentTurn = false;
  hub = makeHub();
  ({ url } = await hub.listen());

  const s3 = await (await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'STEER_B3_FINAL', busyAction: 'steer', mode: 'ACT' }),
  })).json();
  assert.equal(s3.delivery, 'steered');

  await until(async () => {
    const l = (await (await fetch(`${url}/api/leads/${lead.id}`)).json()).lead;
    return observedTurns.length >= 4 && l?.status === 'ready' ? l : null;
  }, { label: 'STEER_B3_FINAL completed' });

  const turn3 = observedTurns[3];
  assert.equal(turn3.resumed, sessionZero);
  assert.ok(
    turn3.prompt.includes('LOST_PROMPT_B1_EARLIEST'),
    `Turn 3 must still include earliest uncommitted prompt LOST_PROMPT_B1_EARLIEST; got: ${turn3.prompt}`,
  );
  assert.ok(
    turn3.prompt.includes('STEER_B2_MIDDLE'),
    `Turn 3 must also include uncommitted STEER_B2_MIDDLE; got: ${turn3.prompt}`,
  );
  assert.ok(turn3.prompt.includes('STEER_B3_FINAL'));
});

test('Finding 1 Trigger B (ii) & (iii): live second steer before first steer emits turn_accepted and reconcileRestart supersededByQueuedSteer both preserve earliest uncommitted prompt', async (t) => {
  // Part (ii): Live force-steer on Antigravity before first post-restart steer emits init.
  const dir = makeTempDir('th-b2r2-f1b-live-');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });

  let localCpu = 12;
  let holdCurrentTurn = false;
  const observedTurns = [];
  const agySess0 = '00000000-0000-4000-8000-000000000707';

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
    readResources: () => ({
      availableBytes: 24 * GiB,
      totalBytes: 48 * GiB,
      load1m: localCpu > 60 ? 30.0 : 0.5,
      cores: 16,
      cpuBusyPercent: localCpu,
    }),
    spawnImpl: (_cmd, args) => {
      const proc = Object.assign(new EventEmitter(), {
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
      let rawIn = '';
      proc.stdin.on('data', (chunk) => {
        rawIn += chunk.toString('utf8');
        if (!rawIn.includes('\n')) return;
        const prompt = extractStdinPrompt(rawIn);
        const resumed = getFlagArg(args, '--conversation') || getFlagArg(args, '--resume');
        const idx = observedTurns.length;
        observedTurns.push({ idx, resumed, prompt });
        if (holdCurrentTurn) return;
        proc.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: agySess0, init: { model: 'gemini-4-neon' } })}\n`);
        proc.stdout.write(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: `AGY_LIVE_${idx}` } })}\n`);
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
    body: JSON.stringify({ name: 'Live Second Steer Lead', provider: 'antigravity', workspace: workDir }),
  })).json()).lead;

  await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'LIVE_TURN_0_COMMITTED', mode: 'ACT' }),
  });
  await until(async () => {
    const l = (await (await fetch(`${url}/api/leads/${lead.id}`)).json()).lead;
    return l?.status === 'ready' && l?.cliSession?.threadId === agySess0;
  }, { label: 'Live Turn 0 committed' });

  // Turn 1 interrupted by hub restart before init.
  holdCurrentTurn = true;
  await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'LOST_LIVE_PROMPT_1', mode: 'ACT' }),
  });
  await until(() => observedTurns.length === 2, { label: 'Live Turn 1 spawned' });
  await hub.close();
  hub = null;

  // Boot #2 at 90% CPU; send STEER_LIVE_2 and hold it before init (no turn_accepted yet).
  localCpu = 90;
  holdCurrentTurn = true;
  hub = makeHub();
  ({ url } = await hub.listen());

  await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'STEER_LIVE_2', busyAction: 'steer', mode: 'ACT' }),
  });
  await until(() => observedTurns.length === 3, { label: 'STEER_LIVE_2 spawned before init' });

  // Immediately send STEER_LIVE_3 live (without restarting) while STEER_LIVE_2 is still uncommitted!
  holdCurrentTurn = false;
  const r3 = await (await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'STEER_LIVE_3', busyAction: 'steer', mode: 'ACT' }),
  })).json();
  assert.equal(r3.delivery, 'steered');

  await until(async () => {
    const l = (await (await fetch(`${url}/api/leads/${lead.id}`)).json()).lead;
    return observedTurns.length >= 4 && l?.status === 'ready' ? l : null;
  }, { label: 'STEER_LIVE_3 completed' });

  const liveTurn3 = observedTurns[3];
  assert.equal(liveTurn3.resumed, agySess0);
  assert.ok(
    liveTurn3.prompt.includes('LOST_LIVE_PROMPT_1'),
    `Live second steer must preserve LOST_LIVE_PROMPT_1; got: ${liveTurn3.prompt}`,
  );
  assert.ok(
    liveTurn3.prompt.includes('STEER_LIVE_2'),
    `Live second steer must preserve STEER_LIVE_2; got: ${liveTurn3.prompt}`,
  );
  assert.ok(liveTurn3.prompt.includes('STEER_LIVE_3'));

  // Part (iii): reconcileRestart with supersededByQueuedSteer on legacy state without lastMessageCount walks back to earliest uncommitted turn.
  const reconcileState = {
    execMode: 'live-cli',
    resumeOnRestart: true,
    board: [],
    restartEvents: [],
    leads: [{
      id: 'lead-reconcile-chain',
      name: 'Reconcile Chain Lead',
      provider: 'claude',
      status: 'working',
      cliSession: { computerId: 'local', provider: 'claude', accountId: null, cwd: workDir, threadId: 'sess-reconcile-0' },
      messages: [
        { id: 'u0', role: 'user', text: 'COMMITTED_U0', at: '2026-12-16T00:00:00.000Z' },
        { id: 'a0', role: 'assistant', text: 'COMMITTED_A0', streaming: false, at: '2026-12-16T00:00:01.000Z' },
        { id: 'u1', role: 'system', kind: 'worker-result', text: '<worker-result>EARLIEST_WORKER_RESULT_U1</worker-result>', at: '2026-12-16T00:00:02.000Z' },
        { id: 'a1', role: 'assistant', text: 'The hub restarted during this turn (not completed). Superseded by newer steer.', turnStatus: 'interrupted: hub restarted', streaming: false, at: '2026-12-16T00:00:03.000Z' },
        { id: 'u2', role: 'user', text: 'UNCOMMITTED_STEER_U2', steering: 'steered', at: '2026-12-16T00:00:04.000Z' },
        { id: 'a2', role: 'assistant', text: '', streaming: true, at: '2026-12-16T00:00:04.100Z' },
      ],
      queue: [
        { id: 'q-steer-3', text: 'QUEUED_FORCED_STEER_U3', forcedSteer: true, at: '2026-12-16T00:00:05.000Z' },
      ],
      inflight: {
        id: 'q-turn-2',
        userId: 'u2',
        assistantId: 'a2',
        prompt: 'UNCOMMITTED_STEER_U2',
        execMode: 'live-cli',
        startedAt: '2026-12-16T00:00:04.100Z',
        attempt: 0,
      },
      workers: [],
    }],
  };
  reconcileRestart(reconcileState, 'live-cli');
  const recLead = reconcileState.leads[0];
  assert.ok(
    typeof recLead.pendingHandoffContext === 'string'
      && recLead.pendingHandoffContext.includes('EARLIEST_WORKER_RESULT_U1')
      && recLead.pendingHandoffContext.includes('UNCOMMITTED_STEER_U2'),
    `reconcileRestart delta handoff must include EARLIEST_WORKER_RESULT_U1 and UNCOMMITTED_STEER_U2; got: ${recLead.pendingHandoffContext}`,
  );
  assert.equal(recLead.pendingHandoffContext.includes('COMMITTED_U0'), false);
});

test('Finding 5 (a): Connect rotation to a brand-new seat followed by mid-turn failure records priorMsgs.length so the next turn on that seat does not re-inject prior history', async (t) => {
  const dir = makeTempDir('th-b2r2-f5a-');
  const tokenFile = path.join(dir, 'connect.token');
  fs.writeFileSync(tokenFile, 'f5a-token\n', { mode: 0o600 });
  const peerPair = 'pair-' + '5'.repeat(32);

  let activeSeat = 'seat-alpha';
  const submitted = [];
  const contracts = new Map();

  const broker = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      const body = raw ? JSON.parse(raw) : {};
      if (req.url === '/v1/device/call' && body.op === 'status') {
        res.end(JSON.stringify({
          ok: true,
          value: {
            computers: [{
              pairId: peerPair,
              computerId: 'device-connect-f5a',
              name: 'Connect-Peer-F5A',
              state: 'connected',
              folder: '/home/user/Work',
              platform: 'linux',
              allowWorkers: true,
              workAllowed: true,
              clis: ['agy'],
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
            cliCapabilities: { gemini: true },
            providerSeats: { gemini: activeSeat },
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
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));

  const inspectCounts = new Map();
  const directTransport = {
    async call(_pairId, method, args = {}) {
      if (method === 'submit') {
        const contract = structuredClone(args.contract || {});
        submitted.push(contract);
        const cid = `fc_f5a_${submitted.length}`;
        if (submitted.length === 1) {
          const rec = {
            contractId: cid,
            status: 'completed',
            revision: 1,
            sessionId: 'conv-alpha-1',
            execution: { sessionId: 'conv-alpha-1', seatKey: 'seat-alpha' },
            reportedOutcome: { items: [{ text: 'ALPHA_TURN1_REPLY' }] },
          };
          contracts.set(cid, rec);
          return rec;
        }
        if (submitted.length === 2) {
          // Brand-new seat-beta emits progress.sessionId = 'conv-beta-1' while in_progress, then fails mid-turn.
          const inProg = {
            contractId: cid,
            status: 'in_progress',
            revision: 1,
            execution: {
              seatKey: 'seat-beta',
              progress: { sessionId: 'conv-beta-1', seatKey: 'seat-beta', textTail: 'partial...' },
            },
          };
          contracts.set(cid, inProg);
          return inProg;
        }
        const tid = contract.session?.threadId || 'conv-beta-unexpected';
        const rec = {
          contractId: cid,
          status: 'completed',
          revision: 1,
          sessionId: tid,
          execution: { sessionId: tid, seatKey: 'seat-beta' },
          reportedOutcome: { items: [{ text: 'BETA_TURN3_REPLY' }] },
        };
        contracts.set(cid, rec);
        return rec;
      }
      if (method === 'inspect') {
        const cid = args.contractId;
        const count = (inspectCounts.get(cid) || 0) + 1;
        inspectCounts.set(cid, count);
        if (cid === 'fc_f5a_2' && count >= 2) {
          const failed = {
            contractId: cid,
            status: 'failed',
            revision: 2,
            execution: {
              seatKey: 'seat-beta',
              progress: { sessionId: 'conv-beta-1', seatKey: 'seat-beta' },
            },
            failure: { code: 'TOOL_SANDBOX_ABORT', message: 'Mid-turn non-session failure on seat-beta' },
          };
          contracts.set(cid, failed);
          return failed;
        }
        return contracts.get(cid) || { contractId: cid, status: 'completed', revision: 1 };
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
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'agy', healthy: true }),
    readResources: () => ({
      availableBytes: 24 * GiB,
      totalBytes: 48 * GiB,
      load1m: 0.4,
      cores: 16,
      cpuBusyPercent: 10,
    }),
    directConnectWorkTransport: directTransport,
    connectConfig: {
      workspaceId: 'ws-f5a',
      workspaceIds: ['ws-f5a'],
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
    id: 'ws-f5a',
    name: 'Connect F5A Workspace',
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
    name: 'Connect F5A Lead',
    provider: 'antigravity',
    workspaceId: 'ws-f5a',
    computerId: peerPair,
    workspace: '/home/user/Work',
  });
  assert.equal(created.status, 201);
  const leadId = created.json.lead.id;
  const waitReady = () => until(async () => {
    const res = await api('GET', `/api/leads/${leadId}`);
    return res.json.lead?.status === 'ready' ? res.json.lead : null;
  }, { label: 'Connect F5A lead ready' });

  // Turn 1 on seat-alpha completes.
  await api('POST', `/api/leads/${leadId}/message`, { text: 'TURN1_ON_SEAT_ALPHA_ONLY_ONCE', mode: 'ACT' });
  await waitReady();

  // Rotate to brand-new seat-beta; Turn 2 receives full priorMsgs, emits progress.sessionId='conv-beta-1', then fails mid-turn.
  activeSeat = 'seat-beta';
  await api('GET', '/api/computers/resources?refresh=1');
  await api('POST', `/api/leads/${leadId}/message`, { text: 'TURN2_ON_SEAT_BETA_FAILS_MID_TURN', mode: 'ACT' });
  await waitReady();
  assert.equal(submitted[1].session, undefined);
  assert.ok(submitted[1].objective.includes('TURN1_ON_SEAT_ALPHA_ONLY_ONCE'));

  // Turn 3 on seat-beta resumes conv-beta-1: must include failed Turn 2 delta, but MUST NOT re-inject Turn 1 history a second time.
  await api('POST', `/api/leads/${leadId}/message`, { text: 'TURN3_ON_SEAT_BETA_CONTINUES', mode: 'ACT' });
  await waitReady();

  assert.equal(submitted[2].session?.threadId, 'conv-beta-1');
  assert.ok(
    submitted[2].objective.includes('TURN2_ON_SEAT_BETA_FAILS_MID_TURN'),
    `Turn 3 on conv-beta-1 should include failed Turn 2 delta; got: ${submitted[2].objective}`,
  );
  assert.equal(
    submitted[2].objective.includes('TURN1_ON_SEAT_ALPHA_ONLY_ONCE'),
    false,
    `Turn 3 on conv-beta-1 must NOT re-inject Turn 1 priorMsgs that conv-beta-1 already received; got: ${submitted[2].objective}`,
  );
});

test('Finding 5 (b): Connect recovered turn spliced ahead of a trailing unread <worker-result> records assistantMsg index + 1 so later delta handoff does not skip the <worker-result>', async (t) => {
  const dir = makeTempDir('th-b2r2-f5b-');
  const tokenFile = path.join(dir, 'connect.token');
  fs.writeFileSync(tokenFile, 'f5b-token\n', { mode: 0o600 });
  const peerPair = 'pair-' + '6'.repeat(32);

  let activeSeat = 'seat-alpha';
  let holdSubmit2 = false;
  const seatThreads = {
    'seat-alpha': new Set(),
    'seat-beta': new Set(),
  };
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
            cliCapabilities: { gemini: true },
            providerSeats: { gemini: activeSeat },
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
            computerId: 'device-connect-f5b',
            name: 'Connect-Peer-F5B',
            state: 'connected',
            status: 'online',
            folder: '/home/user/Work',
            platform: 'linux',
            allowWorkers: true,
            workAllowed: true,
            clis: ['agy'],
          }],
        },
      }));
    });
  });
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));

  let seq = 0;
  let alphaConvForInspect = null;
  const directTransport = {
    async call(_pairId, method, args = {}) {
      if (method === 'submit') {
        const contract = structuredClone(args.contract || {});
        submitted.push(contract);
        const cid = `fc_f5b_${submitted.length}`;
        if (holdSubmit2 && submitted.length === 2) {
          const inProg = {
            contractId: cid,
            status: 'in_progress',
            revision: 1,
            execution: { seatKey: activeSeat },
          };
          contracts.set(cid, inProg);
          return inProg;
        }
        const requestedTid = contract.session?.threadId || null;
        if (requestedTid && !seatThreads[activeSeat].has(requestedTid)) {
          const miss = {
            contractId: cid,
            status: 'failed',
            revision: 1,
            execution: { seatKey: activeSeat },
            failure: { code: 'ANTIGRAVITY_EXIT', message: `ANTIGRAVITY_EXIT conversation "${requestedTid}" not found (exit code 1)` },
          };
          contracts.set(cid, miss);
          return miss;
        }
        const tid = requestedTid || `conv-f5b-${activeSeat}-${++seq}`;
        seatThreads[activeSeat].add(tid);
        const isRecoveredTurn2 = contract.objective.includes('CONNECT_5B_TURN2_INTERRUPTED');
        const rec = {
          contractId: cid,
          status: 'completed',
          revision: 1,
          sessionId: tid,
          execution: { sessionId: tid, seatKey: activeSeat },
          reportedOutcome: { items: [{ text: `OK_${activeSeat}_${submitted.length}` }] },
        };
        contracts.set(cid, rec);
        if (isRecoveredTurn2) {
          // Immediately rotate peer to seat-beta before the queued <worker-result> turn runs!
          activeSeat = 'seat-beta';
        }
        return rec;
      }
      if (method === 'inspect') {
        const cur = contracts.get(args.contractId);
        if (!holdSubmit2 && cur?.status === 'in_progress') {
          const tid = alphaConvForInspect;
          seatThreads['seat-alpha'].add(tid);
          const done = {
            contractId: args.contractId,
            status: 'completed',
            revision: 2,
            sessionId: tid,
            execution: { sessionId: tid, seatKey: 'seat-alpha' },
            reportedOutcome: { items: [{ text: 'RECOVERED_TURN2_DONE_ON_ALPHA' }] },
          };
          contracts.set(args.contractId, done);
          activeSeat = 'seat-beta';
          return done;
        }
        return cur || { contractId: args.contractId, status: 'completed', revision: 1 };
      }
      return { ok: true };
    },
  };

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
    resourceCheckIntervalMs: 40,
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'agy', healthy: true }),
    readResources: () => ({
      availableBytes: 24 * GiB,
      totalBytes: 48 * GiB,
      load1m: 0.4,
      cores: 16,
      cpuBusyPercent: 10,
    }),
    directConnectWorkTransport: directTransport,
    connectConfig: {
      workspaceId: 'ws-f5b',
      workspaceIds: ['ws-f5b'],
      brokerUrl: `http://127.0.0.1:${broker.address().port}/`,
      tokenFile,
    },
  });

  let hub = makeHub();
  let { url } = await hub.listen();
  let operatorToken = readOperatorToken(dir);
  t.after(async () => {
    try { await hub?.close(); } catch {}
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
    id: 'ws-f5b',
    name: 'Connect F5B Workspace',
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
    name: 'Connect F5B Lead',
    provider: 'antigravity',
    workspaceId: 'ws-f5b',
    computerId: peerPair,
    workspace: '/home/user/Work',
  });
  assert.equal(created.status, 201);
  const leadId = created.json.lead.id;
  const waitReady = () => until(async () => {
    const res = await api('GET', `/api/leads/${leadId}`);
    return res.json.lead?.status === 'ready' && res.json.lead?.queue?.count === 0 ? res.json.lead : null;
  }, { label: 'Connect F5B lead ready' });

  // Turn 1 completes on seat-alpha, establishing conv-f5b-seat-alpha-1.
  await api('POST', `/api/leads/${leadId}/message`, { text: 'CONNECT_5B_TURN1', mode: 'ACT' });
  const after1 = await waitReady();
  const alphaConv = after1.threadId;
  alphaConvForInspect = alphaConv;
  assert.match(alphaConv, /^conv-f5b-seat-alpha-/);

  // Turn 2 starts on seat-alpha and is held when the hub shuts down.
  holdSubmit2 = true;
  await api('POST', `/api/leads/${leadId}/message`, { text: 'CONNECT_5B_TURN2_INTERRUPTED', mode: 'ACT' });
  await until(() => submitted.length === 2, { label: 'Turn 2 submitted before restart' });
  await hub.close();
  hub = null;

  // Persist the exact post-holdQueuedTurn layout: recoveredTurn2 ahead of a queued <worker-result>
  // whose unread worker-result bubble is already appended at the end of lead.messages.
  const saved = readHarnessState(dir);
  const savedLead = saved.leads.find((l) => l.id === leadId);
  const wrMsgId = 'm_wr_f5b_trailing';
  const wrText = 'Worker audit (w_f5b) completed:\n\n<worker-result>\nTRAILING_WORKER_RESULT_5B_PAYLOAD\n</worker-result>';
  savedLead.messages.push({
    id: wrMsgId,
    role: 'system',
    kind: 'worker-result',
    workspaceId: 'ws-f5b',
    at: new Date().toISOString(),
    text: wrText,
  });
  savedLead.queue.push({
    id: wrMsgId,
    userId: wrMsgId,
    text: wrText,
    at: new Date().toISOString(),
    execMode: 'live-cli',
    route: savedLead.queue[0]?.route,
    opts: {
      mode: 'ACT',
      automationOrigin: 'worker-batch',
      ownerAuthority: false,
      workerResult: { workerId: 'w_f5b', name: 'audit', summary: 'TRAILING_WORKER_RESULT_5B_PAYLOAD' },
      workerResults: [{ workerId: 'w_f5b', name: 'audit', summary: 'TRAILING_WORKER_RESULT_5B_PAYLOAD' }],
      workerResultIds: ['w_f5b'],
    },
  });
  fs.writeFileSync(path.join(dir, 'harness-state.json'), JSON.stringify(saved, null, 2));

  // Boot hub #2: recoveredTurn2 splices assistantMsg ahead of m_wr_f5b_trailing and finishes on seat-alpha,
  // then seat rotates to seat-beta for the <worker-result> turn.
  holdSubmit2 = false;
  hub = makeHub();
  ({ url } = await hub.listen());
  operatorToken = readOperatorToken(dir);
  await api('GET', '/api/computers/resources?refresh=1');
  await waitReady();

  // Rotate peer back to seat-alpha and send Turn 4: conv-f5b-seat-alpha-1 must receive TRAILING_WORKER_RESULT_5B_PAYLOAD in delta handoff!
  activeSeat = 'seat-alpha';
  await api('GET', '/api/computers/resources?refresh=1');
  await api('POST', `/api/leads/${leadId}/message`, { text: 'CONNECT_5B_BACK_ON_ALPHA', mode: 'ACT' });
  await waitReady();

  const finalAlphaContract = submitted.at(-1);
  assert.equal(finalAlphaContract.session?.threadId, alphaConv);
  assert.ok(
    finalAlphaContract.objective.includes('TRAILING_WORKER_RESULT_5B_PAYLOAD'),
    `Seat A delta handoff must include TRAILING_WORKER_RESULT_5B_PAYLOAD; got: ${finalAlphaContract.objective}`,
  );
});
