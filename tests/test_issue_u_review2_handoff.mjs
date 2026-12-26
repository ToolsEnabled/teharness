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

test('Finding 1 Trigger 1A: zero-handoff Connect non-allowlisted slash commands keep overlays/reach and advance lastMessageCount (and Local/SSH deferred slash turns are not duplicated on subsequent steer)', async (t) => {
  const dir = makeTempDir('th-u2-f1a-');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const tokenFile = path.join(dir, 'connect.token');
  fs.writeFileSync(tokenFile, 'f1a-token\n', { mode: 0o600 });
  const overlayFile = path.join(dir, 'runtime-overlay.json');
  fs.writeFileSync(overlayFile, JSON.stringify({
    version: 1,
    skipIsolatedKnowledge: false,
    promptPrefix: 'OVERLAY_STATIC_MARKER_F1A',
  }));
  const peerPair = 'pair-' + '1'.repeat(32);

  const submitted = [];
  const contracts = new Map();
  let holdLocalClaude = false;
  const localClaudeTurns = [];
  const localSess0 = '00000000-0000-4000-8000-000000001111';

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
            providerSeats: { claude: 'seat-c1' },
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
            computerId: 'device-connect-f1a',
            name: 'Connect-Peer-F1A',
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
    runtimeOverlayPath: overlayFile,
    remoteProbeIntervalMs: 80,
    resourceCheckIntervalMs: 40,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', healthy: true }),
    readResources: () => ({ availableBytes: 24 * GiB, totalBytes: 48 * GiB, load1m: 0.4, cores: 16, cpuBusyPercent: 10 }),
    directConnectWorkTransport: {
      async call(_pairId, method, args = {}) {
        if (method === 'submit') {
          const contract = structuredClone(args.contract || {});
          submitted.push(contract);
          const cid = `fc_f1a_${submitted.length}`;
          const sid = contract.session?.threadId || 'sid-f1a-0';
          const rec = {
            contractId: cid,
            status: 'completed',
            revision: 1,
            sessionId: sid,
            execution: { sessionId: sid, seatKey: 'seat-c1' },
            reportedOutcome: { items: [{ text: `CONNECT_REPLY_${submitted.length}` }] },
          };
          contracts.set(cid, rec);
          return rec;
        }
        return contracts.get(args.contractId) || { contractId: args.contractId, status: 'completed', revision: 1 };
      },
    },
    connectConfig: {
      workspaceId: 'ws-f1a',
      workspaceIds: ['ws-f1a'],
      brokerUrl: `http://127.0.0.1:${broker.address().port}/`,
      tokenFile,
    },
    spawnImpl: (_cmd, args) => {
      const proc = makeFakeProc();
      let rawIn = '';
      proc.stdin.on('data', (chunk) => {
        rawIn += chunk.toString('utf8');
        if (!rawIn.includes('\n')) return;
        const prompt = extractStdinPrompt(rawIn);
        const resumed = getFlagArg(args, '--resume');
        localClaudeTurns.push({ resumed, prompt });
        if (holdLocalClaude) return;
        proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: localSess0 })}\n`);
        proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: localSess0, result: `LOCAL_R_${localClaudeTurns.length}` })}\n`);
        proc.exitCode = 0;
        setImmediate(() => {
          proc.emit('exit', 0, null);
          proc.emit('close', 0, null);
        });
      });
      return proc;
    },
  });

  let liveStateRef = null;
  let throwOnceInDrainSave = false;
  const origSaveSync = hub.store.saveSync.bind(hub.store);
  hub.store.saveSync = (st, opts) => {
    liveStateRef = st;
    if (throwOnceInDrainSave) {
      throwOnceInDrainSave = false;
      throw new Error('Simulated async dispatch failure after driver teardown');
    }
    return origSaveSync(st, opts);
  };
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
      headers: { 'content-type': 'application/json', origin: url, authorization: `Bearer ${operatorToken}` },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, json: await r.json() };
  };

  await api('GET', '/api/computers/resources?refresh=1');
  await api('POST', '/api/workspaces', {
    action: 'upsert',
    id: 'ws-f1a',
    name: 'Connect F1A Workspace',
    path: workDir,
    computerId: 'local',
    computers: [{ computerId: 'local', allowWorkers: true }, { computerId: peerPair, allowWorkers: true }],
    folders: [{ computerId: 'local', path: workDir }, { computerId: peerPair, path: '/home/user/Work' }],
  });

  const connectLead = (await api('POST', '/api/leads', {
    name: 'Connect Claude F1A',
    provider: 'claude',
    workspaceId: 'ws-f1a',
    computerId: peerPair,
    workspace: '/home/user/Work',
  })).json.lead;
  const waitConnectReady = () => until(async () => {
    const res = await api('GET', `/api/leads/${connectLead.id}`);
    return res.json.lead?.status === 'ready' ? res.json.lead : null;
  }, { label: 'Connect F1A lead ready' });

  // 1. Complete Turn 0 on Connect (`sid-f1a-0`, lastMessageCount = 2, zero unseen history).
  await api('POST', `/api/leads/${connectLead.id}/message`, { text: 'CONNECT_P0_CLEAN', mode: 'ACT' });
  await waitConnectReady();

  // 2. Send non-allowlisted `/context` with ZERO pending handoff / ZERO unseen history:
  // must keep overlay & reach (matching candidate.at-fix5-start) AND advance connectSessions[0].lastMessageCount to 4!
  await api('POST', `/api/leads/${connectLead.id}/message`, { text: '/context', nativeSlash: true, mode: 'ACT' });
  await waitConnectReady();
  const slashContract = submitted.at(-1);
  assert.ok(slashContract.objective.startsWith('/context'), `expected leading /context, got: ${slashContract.objective}`);
  assert.ok(slashContract.objective.includes('OVERLAY_STATIC_MARKER_F1A'), `zero-handoff Connect slash lost runtime overlay: ${slashContract.objective}`);
  assert.match(slashContract.scope?.prompt || '', /Other designated workstations/, 'zero-handoff Connect slash lost applyContractReach');
  const diskAfterSlash = readHarnessState(dir).leads.find((l) => l.id === connectLead.id);
  assert.equal(diskAfterSlash.connectSessions[0].lastMessageCount, diskAfterSlash.messages.length, 'zero-handoff Connect slash must advance connectSessions[0].lastMessageCount');

  // 3. Send normal prompt P2: must NOT re-send /context or CONNECT_REPLY_2 in [Context handoff]!
  await api('POST', `/api/leads/${connectLead.id}/message`, { text: 'CONNECT_P2_NORMAL', mode: 'ACT' });
  await waitConnectReady();
  const p2Obj = submitted.at(-1).objective;
  assert.equal(p2Obj.includes('[Context handoff'), false, `P2 unexpectedly re-sent completed slash history: ${p2Obj}`);
  assert.equal(p2Obj.includes('CONNECT_REPLY_2'), false, `P2 duplicated CONNECT_REPLY_2: ${p2Obj}`);

  // 4. Local/SSH parenthetical: deferred `/context` turn completes on `localSess0` while `LOCAL_UNCOMMITTED_P1` is pending,
  // and the next turn `LOCAL_P3` is steered before output with `LOCAL_P4`: `/context` and its reply must NOT be re-sent to `localSess0`!
  const localLead = (await api('POST', '/api/leads', {
    name: 'Local Claude F1A',
    provider: 'claude',
    workspaceId: 'ws-f1a',
    computerId: 'local',
    workspace: workDir,
  })).json.lead;
  const waitLocalReady = () => until(async () => {
    const res = await api('GET', `/api/leads/${localLead.id}`);
    return res.json.lead?.status === 'ready' ? res.json.lead : null;
  }, { label: 'Local F1A lead ready' });

  await api('POST', `/api/leads/${localLead.id}/message`, { text: 'LOCAL_P0', mode: 'ACT' });
  await waitLocalReady();

  holdLocalClaude = true;
  await api('POST', `/api/leads/${localLead.id}/message`, { text: 'LOCAL_UNCOMMITTED_P1', mode: 'ACT' });
  await until(() => localClaudeTurns.length === 2, { label: 'LOCAL_UNCOMMITTED_P1 spawned' });

  holdLocalClaude = false;
  await api('POST', `/api/leads/${localLead.id}/message`, { text: '/context', busyAction: 'steer', expectedReplyId: 'force-interrupt', mode: 'ACT' });
  await waitLocalReady();

  holdLocalClaude = true;
  await api('POST', `/api/leads/${localLead.id}/message`, { text: 'LOCAL_UNCOMMITTED_P3', mode: 'ACT' });
  await until(() => localClaudeTurns.length === 4, { label: 'LOCAL_UNCOMMITTED_P3 spawned' });

  holdLocalClaude = false;
  await api('POST', `/api/leads/${localLead.id}/message`, { text: 'LOCAL_FINAL_P4', busyAction: 'steer', expectedReplyId: 'force-interrupt', mode: 'ACT' });
  await waitLocalReady();

  const p4Prompt = localClaudeTurns.at(-1).prompt;
  assert.ok(p4Prompt.includes('LOCAL_UNCOMMITTED_P1'), `P4 lost LOCAL_UNCOMMITTED_P1: ${p4Prompt}`);
  assert.ok(p4Prompt.includes('LOCAL_UNCOMMITTED_P3'), `P4 lost LOCAL_UNCOMMITTED_P3: ${p4Prompt}`);
  assert.equal(p4Prompt.includes('USER: /context'), false, `P4 duplicated already-completed /context on localSess0: ${p4Prompt}`);
});

test('Finding 1 Trigger 1B: resumed /sign-in continuation preserves promptOverride on Local/SSH and preserves overlay, reach, and handoff on Connect', async (t) => {
  const dir = makeTempDir('th-u2-f1b-');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const tokenFile = path.join(dir, 'connect.token');
  fs.writeFileSync(tokenFile, 'f1b-token\n', { mode: 0o600 });
  const overlayFile = path.join(dir, 'runtime-overlay.json');
  fs.writeFileSync(overlayFile, JSON.stringify({
    version: 1,
    skipIsolatedKnowledge: false,
    promptPrefix: 'OVERLAY_SIGNIN_CONTINUATION_F1B',
  }));
  const peerPair = 'pair-' + 'b'.repeat(32);

  const localPrompts = [];
  const connectSubmits = [];
  let localCallIdx = 0;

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
            providerSeats: { claude: 'seat-b1' },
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
            computerId: 'device-connect-f1b',
            name: 'Connect-Peer-F1B',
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
    runtimeOverlayPath: overlayFile,
    remoteProbeIntervalMs: 80,
    resourceCheckIntervalMs: 40,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', healthy: true }),
    readResources: () => ({ availableBytes: 24 * GiB, totalBytes: 48 * GiB, load1m: 0.4, cores: 16, cpuBusyPercent: 10 }),
    directConnectWorkTransport: {
      async call(_pairId, method, args = {}) {
        if (method === 'submit') {
          const contract = structuredClone(args.contract || {});
          connectSubmits.push(contract);
          return {
            contractId: `fc_f1b_${connectSubmits.length}`,
            status: 'completed',
            revision: 1,
            sessionId: 'sid-f1b-1',
            execution: { sessionId: 'sid-f1b-1', seatKey: 'seat-b1' },
            reportedOutcome: { items: [{ text: 'CONNECT_RESUMED_OK' }] },
          };
        }
        return { contractId: args.contractId, status: 'completed', revision: 1 };
      },
    },
    connectConfig: {
      workspaceId: 'ws-f1b',
      workspaceIds: ['ws-f1b'],
      brokerUrl: `http://127.0.0.1:${broker.address().port}/`,
      tokenFile,
    },
    spawnImpl: () => {
      const proc = makeFakeProc();
      let rawIn = '';
      proc.stdin.on('data', (chunk) => {
        rawIn += chunk.toString('utf8');
        if (!rawIn.includes('\n')) return;
        localCallIdx += 1;
        localPrompts.push(extractStdinPrompt(rawIn));
        const reply = localCallIdx === 1
          ? 'Portal requires sign-in.\n[TEHarness sign-in: portal.example.com]'
          : 'PORTAL_INVOICES_SUMMARIZED';
        proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: '00000000-0000-4000-8000-000000001212' })}\n`);
        proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: '00000000-0000-4000-8000-000000001212', result: reply })}\n`);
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
  let operatorToken = readOperatorToken(dir);
  t.after(async () => {
    try { await hub?.close(); } catch {}
    broker.closeAllConnections?.();
    await new Promise((resolve) => broker.close(resolve));
    removeTempDir(dir);
  });

  const api = async (method, p, body) => {
    const r = await fetch(`${listen.url}${p}`, {
      method,
      headers: { 'content-type': 'application/json', origin: listen.url, authorization: `Bearer ${operatorToken}` },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, json: await r.json() };
  };

  await api('GET', '/api/computers/resources?refresh=1');
  await api('POST', '/api/workspaces', {
    action: 'upsert',
    id: 'ws-f1b',
    name: 'F1B Workspace',
    path: workDir,
    computerId: 'local',
    computers: [{ computerId: 'local', allowWorkers: true }, { computerId: peerPair, allowWorkers: true }],
    folders: [{ computerId: 'local', path: workDir }, { computerId: peerPair, path: '/home/user/Work' }],
  });

  // Part A: Local lead runs `/sign-in summarize portal invoices` -> blocker -> acknowledgeBrowserStep verified continuation.
  const localLead = (await api('POST', '/api/leads', {
    name: 'Local SignIn F1B',
    provider: 'claude',
    workspaceId: 'ws-f1b',
    computerId: 'local',
    workspace: workDir,
  })).json.lead;

  const connectLead = (await api('POST', '/api/leads', {
    name: 'Connect SignIn F1B',
    provider: 'claude',
    workspaceId: 'ws-f1b',
    computerId: peerPair,
    workspace: '/home/user/Work',
  })).json.lead;

  await api('POST', `/api/leads/${localLead.id}/message`, {
    text: '/sign-in summarize portal invoices',
    mode: 'ACT',
  });
  await until(async () => {
    const l = (await api('GET', `/api/leads/${localLead.id}`)).json.lead;
    return l?.messages?.at(-1)?.signInBlocker ? l : null;
  }, { label: 'local sign-in blocker' });

  // Seed a flow starting with `/sign-in ...` in browser phase and verify via acknowledgeBrowserStep,
  // plus seed the Connect lead with a queued `localWebsiteTask: true` continuation and pending handoff!
  await hub.close();
  hub = null;

  const disk = readHarnessState(dir);
  const dLocal = disk.leads.find((l) => l.id === localLead.id);
  dLocal.signInWorkflow = null;
  dLocal.status = 'ready';
  dLocal.queue = [{
    id: 'q_f1b_local_resumed',
    at: '2026-12-16T00:00:02.000Z',
    text: '/sign-in summarize portal invoices',
    execMode: 'live-cli',
    opts: {
      mode: 'ACT',
      localWebsiteTask: true,
      promptOverride: 'Signed in at portal.example.com as ops@example.com. Continue the original task with that account.\n\n/sign-in summarize portal invoices',
    },
  }];
  const dConnect = disk.leads.find((l) => l.id === connectLead.id);
  dConnect.messages = [
    { id: 'cb_u0', role: 'user', text: 'PRIOR_CONNECT_F1B_CONTEXT', at: '2026-12-16T00:00:00.000Z' },
    { id: 'cb_a0', role: 'assistant', text: 'PRIOR_REPLY_F1B', streaming: false, at: '2026-12-16T00:00:01.000Z' },
  ];
  dConnect.pendingHandoffFrom = 'Antigravity';
  dConnect.pendingHandoffContext = '[Context handoff from Antigravity]\nUSER: PRIOR_CONNECT_F1B_CONTEXT';
  dConnect.queue = [{
    id: 'q_f1b_resumed',
    at: '2026-12-16T00:00:02.000Z',
    text: '/sign-in summarize remote portal invoices',
    execMode: 'live-cli',
    opts: {
      mode: 'ACT',
      localWebsiteTask: true,
      promptOverride: 'Signed in at portal.example.com as ops@example.com. Continue the original task with that account.\n\n/sign-in summarize remote portal invoices',
    },
  }];
  fs.writeFileSync(path.join(dir, 'harness-state.json'), JSON.stringify(disk, null, 2));

  hub = makeHub();
  listen = await hub.listen();
  operatorToken = readOperatorToken(dir);
  await api('GET', '/api/computers/resources?refresh=1');

  // Verify Local enqueueSignedInTask (`localWebsiteTask: true`) continuation delivers promptOverride (NOT raw '/sign-in summarize portal invoices').
  await until(() => localPrompts.length >= 2, { label: 'local resumed sign-in turn' });
  assert.match(localPrompts[1], /Signed in at portal\.example\.com as ops@example\.com/, `Local /sign-in continuation dropped promptOverride: ${localPrompts[1]}`);

  // Verify Connect queued `localWebsiteTask` continuation keeps overlay, reach, promptOverride, AND pending handoff!
  await until(() => connectSubmits.length >= 1, { label: 'Connect resumed sign-in turn' });
  const cContract = connectSubmits[0];
  assert.match(cContract.objective, /Signed in at portal\.example\.com as ops@example\.com/, `Connect continuation dropped promptOverride: ${cContract.objective}`);
  assert.ok(cContract.objective.includes('PRIOR_CONNECT_F1B_CONTEXT'), `Connect continuation dropped pending handoff: ${cContract.objective}`);
  assert.ok(cContract.objective.includes('OVERLAY_SIGNIN_CONTINUATION_F1B'), `Connect continuation stripped overlay: ${cContract.objective}`);
  assert.match(cContract.scope?.prompt || '', /Other designated workstations/, 'Connect continuation stripped applyContractReach');
});

test('Finding 4 Trigger 4A: CODEX_THREAD_RESUME_REJECTED after delta steer delivers steered prompt once instead of twice', async (t) => {
  const dir = makeTempDir('th-u2-f4a-');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });

  let holdCodexTurn = false;
  let rejectNextResume = false;
  const codexTurnInputs = [];
  let threadCounter = 0;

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
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'codex', healthy: true }),
    readResources: () => ({ availableBytes: 24 * GiB, totalBytes: 48 * GiB, load1m: 0.4, cores: 16, cpuBusyPercent: 10 }),
    spawnImpl: () => {
      const proc = makeFakeProc();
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
          } else if (msg.method === 'thread/resume') {
            if (rejectNextResume) {
              rejectNextResume = false;
              proc.stdout.write(`${JSON.stringify({ id: msg.id, error: { code: -32000, message: 'rollout not found for thread' } })}\n`);
            } else {
              activeTid = msg.params?.threadId || 'thr-codex-0';
              proc.stdout.write(`${JSON.stringify({ id: msg.id, result: { thread: { id: activeTid } } })}\n`);
            }
          } else if (msg.method === 'thread/start') {
            threadCounter += 1;
            activeTid = `thr-codex-${threadCounter}`;
            proc.stdout.write(`${JSON.stringify({ id: msg.id, result: { thread: { id: activeTid } } })}\n`);
          } else if (msg.method === 'turn/start') {
            const text = (msg.params?.input || []).map((p) => p?.text || '').join('\n');
            codexTurnInputs.push({ threadId: activeTid, text });
            if (holdCodexTurn) return;
            const turnId = `ct-${codexTurnInputs.length}`;
            proc.stdout.write(`${JSON.stringify({ id: msg.id, result: { turn: { id: turnId } } })}\n`);
            proc.stdout.write(`${JSON.stringify({ method: 'turn/started', params: { threadId: activeTid, turn: { id: turnId, status: 'inProgress' } } })}\n`);
            proc.stdout.write(`${JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: activeTid, turnId, itemId: `it-${turnId}`, delta: `CODEX_R_${codexTurnInputs.length}` } })}\n`);
            proc.stdout.write(`${JSON.stringify({ method: 'turn/completed', params: { threadId: activeTid, turn: { id: turnId, status: 'completed' } } })}\n`);
          }
        }
      });
      return proc;
    },
  });

  let liveStateRef = null;
  let throwOnceInDrainSave = false;
  const origSaveSync = hub.store.saveSync.bind(hub.store);
  hub.store.saveSync = (st, opts) => {
    liveStateRef = st;
    if (throwOnceInDrainSave) {
      throwOnceInDrainSave = false;
      throw new Error('Simulated async dispatch failure after driver teardown');
    }
    return origSaveSync(st, opts);
  };
  const { url } = await hub.listen();
  t.after(async () => {
    try { await hub.close(); } catch {}
    removeTempDir(dir);
  });

  const lead = (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Codex F4A Lead', provider: 'codex', workspace: workDir }),
  })).json()).lead;

  // 1. Complete Turn 0 (`CODEX_P0_MARKER`).
  await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'CODEX_P0_MARKER', mode: 'ACT' }),
  });
  await until(async () => {
    const l = (await (await fetch(`${url}/api/leads/${lead.id}`)).json()).lead;
    return l?.status === 'ready' && l?.cliSession?.threadId ? l : null;
  }, { label: 'Codex Turn 0 done' });

  // 2. Start Turn 1 (`CODEX_STEERED_P1_UNIQUE`) and hold before completion.
  holdCodexTurn = true;
  await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'CODEX_STEERED_P1_UNIQUE', mode: 'ACT' }),
  });
  await until(() => codexTurnInputs.length === 2, { label: 'Codex Turn 1 started' });

  // 3. Steer with `CODEX_FINAL_P2_UNIQUE` while forcing `thread/resume` to reject (`CODEX_THREAD_RESUME_REJECTED`)!
  holdCodexTurn = false;
  rejectNextResume = true;
  await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'CODEX_FINAL_P2_UNIQUE', busyAction: 'steer', expectedReplyId: 'force-interrupt', mode: 'ACT' }),
  });
  await until(async () => {
    const l = (await (await fetch(`${url}/api/leads/${lead.id}`)).json()).lead;
    return codexTurnInputs.length >= 3 && l?.status === 'ready' ? l : null;
  }, { label: 'Codex fresh-thread fallback turn done' });

  const fallbackInput = codexTurnInputs.at(-1).text;
  const p0Count = (fallbackInput.match(/CODEX_P0_MARKER/g) || []).length;
  const p1Count = (fallbackInput.match(/CODEX_STEERED_P1_UNIQUE/g) || []).length;
  const p2Count = (fallbackInput.match(/CODEX_FINAL_P2_UNIQUE/g) || []).length;
  assert.equal(p0Count, 1, `Expected CODEX_P0_MARKER once, got ${p0Count}: ${fallbackInput}`);
  assert.equal(p1Count, 1, `Expected CODEX_STEERED_P1_UNIQUE once (not duplicated!), got ${p1Count}: ${fallbackInput}`);
  assert.equal(p2Count, 1, `Expected CODEX_FINAL_P2_UNIQUE once, got ${p2Count}: ${fallbackInput}`);
});

test('Finding 4 Trigger 4B: post-restart recovered turn (attempt >= 1) injects Connect /sign-in handoff once and restores consumedHandoff* if subsequently stopped', async (t) => {
  const dir = makeTempDir('th-u2-f4b-');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const tokenFile = path.join(dir, 'connect.token');
  fs.writeFileSync(tokenFile, 'f4b-token\n', { mode: 0o600 });
  const peerPair = 'pair-' + '4'.repeat(32);

  let holdConnectSubmit = true;
  let holdLocalTurn = true;
  const connectSubmits = [];
  const localSpawns = [];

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
            providerSeats: { claude: 'seat-4b' },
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
            computerId: 'device-connect-f4b',
            name: 'Connect-Peer-F4B',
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
    resourceCheckIntervalMs: 40,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', healthy: true }),
    readResources: () => ({ availableBytes: 24 * GiB, totalBytes: 48 * GiB, load1m: 0.4, cores: 16, cpuBusyPercent: 10 }),
    directConnectWorkTransport: {
      async call(_pairId, method, args = {}) {
        if (method === 'submit') {
          const contract = structuredClone(args.contract || {});
          connectSubmits.push(contract);
          if (holdConnectSubmit) {
            await new Promise(() => {});
          }
          return {
            contractId: `fc_f4b_${connectSubmits.length}`,
            status: 'completed',
            revision: 1,
            sessionId: 'sid-f4b-1',
            execution: { sessionId: 'sid-f4b-1', seatKey: 'seat-4b' },
            reportedOutcome: { items: [{ text: 'RECOVERED_SIGNIN_OK' }] },
          };
        }
        return { ok: false, error: 'not_found' };
      },
    },
    connectConfig: {
      workspaceId: 'ws-f4b',
      workspaceIds: ['ws-f4b'],
      brokerUrl: `http://127.0.0.1:${broker.address().port}/`,
      tokenFile,
    },
    spawnImpl: () => {
      const proc = makeFakeProc();
      localSpawns.push(proc);
      proc.stdin.on('data', () => {
        if (holdLocalTurn) return;
      });
      return proc;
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
    id: 'ws-f4b',
    name: 'F4B Workspace',
    path: workDir,
    computerId: 'local',
    computers: [{ computerId: 'local', allowWorkers: true }, { computerId: peerPair, allowWorkers: true }],
    folders: [{ computerId: 'local', path: workDir }, { computerId: peerPair, path: '/home/user/Work' }],
  });

  const connectLead = (await api('POST', '/api/leads', {
    name: 'Connect SignIn F4B',
    provider: 'claude',
    workspaceId: 'ws-f4b',
    computerId: peerPair,
    workspace: '/home/user/Work',
  })).json.lead;
  const localLead = (await api('POST', '/api/leads', {
    name: 'Local Stop F4B',
    provider: 'claude',
    workspaceId: 'ws-f4b',
    computerId: 'local',
    workspace: workDir,
  })).json.lead;

  await hub.close();
  hub = null;

  const disk = readHarnessState(dir);
  const dConnect = disk.leads.find((l) => l.id === connectLead.id);
  dConnect.messages = [
    { id: 'f4b_cu0', role: 'user', text: 'F4B_CONNECT_PRIOR_ONCE_9911', at: '2026-12-16T00:00:00.000Z' },
    { id: 'f4b_ca0', role: 'assistant', text: 'F4B_CONNECT_REPLY_0', streaming: false, at: '2026-12-16T00:00:01.000Z' },
  ];
  dConnect.pendingHandoffFrom = 'Antigravity';
  dConnect.pendingHandoffContext = '[Context handoff from Antigravity]\nUSER: F4B_CONNECT_PRIOR_ONCE_9911';

  const dLocal = disk.leads.find((l) => l.id === localLead.id);
  dLocal.cliSession = { provider: 'claude', accountId: null, cwd: workDir, threadId: '00000000-0000-4000-8000-000000004b4b', lastMessageCount: 2 };
  dLocal.messages = [
    { id: 'f4b_lu0', role: 'user', text: 'F4B_LOCAL_T0', at: '2026-12-16T00:00:00.000Z' },
    { id: 'f4b_la0', role: 'assistant', text: 'F4B_LOCAL_R0', streaming: false, at: '2026-12-16T00:00:01.000Z' },
  ];
  dLocal.pendingHandoffContext = '[Context handoff from Claude]\nUSER: F4B_UNCOMMITTED_DELTA_RESTORE_8822';
  dLocal.pendingHandoffMissingTurns = [{ userId: 'f4b_missing_u', text: 'F4B_UNCOMMITTED_DELTA_RESTORE_8822', opts: {} }];
  fs.writeFileSync(path.join(dir, 'harness-state.json'), JSON.stringify(disk, null, 2));

  // Start hub #1: launch both turns so stageLeadTurn consumes pendingHandoffContext, then restart before completion!
  hub = makeHub();
  listen = await hub.listen();
  token = readOperatorToken(dir);
  await api('GET', '/api/computers/resources?refresh=1');

  await api('POST', `/api/leads/${connectLead.id}/message`, { text: '/sign-in check status after restart', mode: 'ACT' });
  await api('POST', `/api/leads/${localLead.id}/message`, { text: 'F4B_LOCAL_INFLIGHT_TURN', mode: 'ACT' });
  await until(() => connectSubmits.length === 1 && localSpawns.length === 1, { label: 'attempt 0 turns in flight' });

  // Restart hub so both turns become recovered `attempt = 1` turns!
  await hub.close();
  hub = null;
  holdConnectSubmit = false;
  holdLocalTurn = true;

  hub = makeHub();
  listen = await hub.listen();
  token = readOperatorToken(dir);
  await api('GET', '/api/computers/resources?refresh=1');

  // 1. Wait for recovered Connect `/sign-in` turn (connectSubmits[1]) and verify handoff injected ONCE!
  await until(() => connectSubmits.length >= 2, { label: 'recovered Connect /sign-in submitted' });
  const recoveredSignObj = connectSubmits[1].objective;
  const handoffCount = (recoveredSignObj.match(/\[Context handoff from /g) || []).length;
  const markerCount = (recoveredSignObj.match(/USER: F4B_CONNECT_PRIOR_ONCE_9911/g) || []).length;
  assert.equal(handoffCount, 1, `Recovered Connect /sign-in injected [Context handoff] ${handoffCount} times: ${recoveredSignObj}`);
  assert.equal(markerCount, 1, `Recovered Connect /sign-in injected USER marker ${markerCount} times: ${recoveredSignObj}`);

  // 2. Wait for recovered Local `attempt = 1` turn to spawn, then `/stop` it and verify consumedHandoff* is RESTORED!
  await until(() => localSpawns.length >= 2, { label: 'recovered Local attempt 1 spawned' });
  const stopRes = await api('POST', `/api/leads/${localLead.id}/interrupt`, {});
  assert.equal(stopRes.status, 200);
  const stoppedLocal = (await api('GET', `/api/leads/${localLead.id}`)).json.lead;
  assert.ok(
    stoppedLocal.pendingHandoffContext?.includes('F4B_UNCOMMITTED_DELTA_RESTORE_8822'),
    `Stopping recovered attempt=1 turn permanently lost prior handoff; got: ${stoppedLocal.pendingHandoffContext}`,
  );
});

test('Finding 4 Trigger 4C: caught-up Connect thread skips consumedHandoffContext fallback, repeated custom-prefix steers do not duplicate handoff blocks, and pre-output session loss preserves consumedHandoffMissingTurns', async (t) => {
  const dir = makeTempDir('th-u2-f4c-');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const tokenFile = path.join(dir, 'connect.token');
  fs.writeFileSync(tokenFile, 'f4c-token\n', { mode: 0o600 });
  const peerPair = 'pair-' + 'c'.repeat(32);

  const connectSubmits = [];
  let holdLocalClaude = false;
  let failNextLocalBeforeOutput = false;
  const localClaudeTurns = [];
  const localSess0 = '00000000-0000-4000-8000-000000004c4c';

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
            providerSeats: { claude: 'seat-4c', codex: 'seat-4c' },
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
            computerId: 'device-connect-f4c',
            name: 'Connect-Peer-F4C',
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
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: (bin) => ({ bin, installed: ['claude', 'codex'].includes(bin), healthy: true }),
    readResources: () => ({ availableBytes: 24 * GiB, totalBytes: 48 * GiB, load1m: 0.4, cores: 16, cpuBusyPercent: 10 }),
    directConnectWorkTransport: {
      async call(_pairId, method, args = {}) {
        if (method === 'submit') {
          const contract = structuredClone(args.contract || {});
          connectSubmits.push(contract);
          const sid = contract.session?.threadId || 'sid-4c-claude-0';
          return {
            contractId: `fc_f4c_${connectSubmits.length}`,
            status: 'completed',
            revision: 1,
            sessionId: sid,
            execution: { sessionId: sid, seatKey: 'seat-4c' },
            reportedOutcome: { items: [{ text: `C4C_OK_${connectSubmits.length}` }] },
          };
        }
        return { contractId: args.contractId, status: 'completed', revision: 1 };
      },
    },
    connectConfig: {
      workspaceId: 'ws-f4c',
      workspaceIds: ['ws-f4c'],
      brokerUrl: `http://127.0.0.1:${broker.address().port}/`,
      tokenFile,
    },
    spawnImpl: (_cmd, args) => {
      const proc = makeFakeProc();
      let rawIn = '';
      proc.stdin.on('data', (chunk) => {
        rawIn += chunk.toString('utf8');
        if (!rawIn.includes('\n')) return;
        const prompt = extractStdinPrompt(rawIn);
        const resumed = getFlagArg(args, '--resume');
        localClaudeTurns.push({ resumed, prompt });
        if (holdLocalClaude) return;
        if (failNextLocalBeforeOutput) {
          failNextLocalBeforeOutput = false;
          proc.stderr.write('Fatal session load crash\n');
          proc.exitCode = 1;
          setImmediate(() => {
            proc.emit('exit', 1, null);
            proc.emit('close', 1, null);
          });
          return;
        }
        proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: localSess0 })}\n`);
        proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: localSess0, result: `L4C_R_${localClaudeTurns.length}` })}\n`);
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
    id: 'ws-f4c',
    name: 'F4C Workspace',
    path: workDir,
    computerId: 'local',
    computers: [{ computerId: 'local', allowWorkers: true }, { computerId: peerPair, allowWorkers: true }],
    folders: [{ computerId: 'local', path: workDir }, { computerId: peerPair, path: '/home/user/Work' }],
  });

  // Part 1: Caught-up Connect thread fallback.
  const cLead = (await api('POST', '/api/leads', {
    name: 'Connect CaughtUp F4C',
    provider: 'claude',
    workspaceId: 'ws-f4c',
    computerId: peerPair,
    workspace: '/home/user/Work',
  })).json.lead;
  await api('POST', `/api/leads/${cLead.id}/message`, { text: 'CAUGHT_UP_TURN0_MARKER', mode: 'ACT' });
  await until(async () => (await api('GET', `/api/leads/${cLead.id}`)).json.lead?.status === 'ready', { label: 'Connect T0 ready' });

  // Seed pendingHandoffContext + pendingHandoffFrom (e.g. restored after a failed cross-vendor attempt) while connectSessions[0] is already caught up at priorMsgs.length!
  await hub.close();
  hub = null;
  const cDisk4c = readHarnessState(dir);
  const dConnect4c = cDisk4c.leads.find((l) => l.id === cLead.id);
  const caughtUpCount = dConnect4c.messages.length;
  dConnect4c.cliSession = {
    computerId: peerPair,
    provider: 'claude',
    accountId: null,
    seatKey: 'seat-4c',
    cwd: '/home/user/Work',
    threadId: 'sid-4c-claude-0',
    lastMessageCount: caughtUpCount,
  };
  dConnect4c.connectSessions = [{
    computerId: peerPair,
    provider: 'claude',
    cwd: '/home/user/Work',
    threadId: 'sid-4c-claude-0',
    seatKey: 'seat-4c',
    lastMessageCount: caughtUpCount,
    updatedAt: '2026-12-16T00:00:01.000Z',
  }];
  dConnect4c.pendingHandoffFrom = 'OpenAI Codex';
  dConnect4c.pendingHandoffContext = '[Context handoff from OpenAI Codex]\nUSER: CAUGHT_UP_TURN0_MARKER\nASSISTANT: C4C_OK_1';
  fs.writeFileSync(path.join(dir, 'harness-state.json'), JSON.stringify(cDisk4c, null, 2));

  hub = makeHub();
  listen = await hub.listen();
  token = readOperatorToken(dir);
  await api('GET', '/api/computers/resources?refresh=1');

  await api('POST', `/api/leads/${cLead.id}/message`, { text: 'CAUGHT_UP_TURN1_FOLLOWUP', mode: 'ACT' });
  await until(async () => connectSubmits.length >= 2 && (await api('GET', `/api/leads/${cLead.id}`)).json.lead?.status === 'ready', { label: 'Connect T1 ready' });

  assert.equal(connectSubmits[1].session?.threadId, 'sid-4c-claude-0');
  assert.equal(
    connectSubmits[1].objective.includes('CAUGHT_UP_TURN0_MARKER'),
    false,
    `Caught-up Connect thread re-sent CAUGHT_UP_TURN0_MARKER via consumedHandoffContext fallback: ${connectSubmits[1].objective}`,
  );

  // Part 2: Repeated steers with a custom prefix in pendingHandoffContext + Part 3: pre-output session reset preserving consumedHandoffMissingTurns.
  const lLead = (await api('POST', '/api/leads', {
    name: 'Local CustomPrefix F4C',
    provider: 'claude',
    workspaceId: 'ws-f4c',
    computerId: 'local',
    workspace: workDir,
  })).json.lead;
  await api('POST', `/api/leads/${lLead.id}/message`, { text: 'LOCAL_4C_T0', mode: 'ACT' });
  await until(async () => (await api('GET', `/api/leads/${lLead.id}`)).json.lead?.status === 'ready', { label: 'Local 4C T0 ready' });

  await hub.close();
  hub = null;
  const disk = readHarnessState(dir);
  const dLocal = disk.leads.find((l) => l.id === lLead.id);
  dLocal.pendingHandoffContext = 'CUSTOM_SEED_PREFIX_4C';
  dLocal.pendingHandoffMissingTurns = [{ userId: 'u_unstaged_missing_4c', text: 'UNSTAGED_MISSING_TURN_4C', opts: {} }];
  fs.writeFileSync(path.join(dir, 'harness-state.json'), JSON.stringify(disk, null, 2));

  hub = makeHub();
  listen = await hub.listen();
  token = readOperatorToken(dir);

  // Start P1 (consumes CUSTOM_SEED_PREFIX_4C + UNSTAGED_MISSING_TURN_4C), hold, force-steer with P2 (hold), force-steer again with P3 (which fails pre-output deleting cliSession!).
  holdLocalClaude = true;
  await api('POST', `/api/leads/${lLead.id}/message`, { text: 'STEER_CHAIN_P1_4C', mode: 'ACT' });
  await until(() => localClaudeTurns.length === 2, { label: 'P1 spawned' });

  await api('POST', `/api/leads/${lLead.id}/message`, { text: 'STEER_CHAIN_P2_4C', busyAction: 'steer', expectedReplyId: 'force-interrupt', mode: 'ACT' });
  await until(() => localClaudeTurns.length === 3, { label: 'P2 spawned' });

  holdLocalClaude = false;
  failNextLocalBeforeOutput = true;
  await api('POST', `/api/leads/${lLead.id}/message`, { text: 'STEER_CHAIN_P3_4C', busyAction: 'steer', expectedReplyId: 'force-interrupt', mode: 'ACT' });
  await until(async () => localClaudeTurns.length >= 4 && (await api('GET', `/api/leads/${lLead.id}`)).json.lead?.status === 'ready', { label: 'P3 failed pre-output' });

  // Verify P3 (before failing) did NOT have duplicate `[Context handoff from ...]` blocks from customPriorPrefix!
  const p3SentPrompt = localClaudeTurns[3].prompt;
  const p3HandoffBlocks = (p3SentPrompt.match(/\[Context handoff from /g) || []).length;
  assert.equal(p3HandoffBlocks, 1, `Repeated custom-prefix steer duplicated [Context handoff] (${p3HandoffBlocks} blocks): ${p3SentPrompt}`);
  assert.ok(p3SentPrompt.includes('CUSTOM_SEED_PREFIX_4C'), `Custom seed prefix lost: ${p3SentPrompt}`);

  // Verify pre-output session loss rebuilt pendingHandoffContext WITH UNSTAGED_MISSING_TURN_4C preserved!
  const afterCrashLead = (await api('GET', `/api/leads/${lLead.id}`)).json.lead;
  assert.ok(
    afterCrashLead.pendingHandoffContext?.includes('UNSTAGED_MISSING_TURN_4C'),
    `Pre-output session reset dropped consumedHandoffMissingTurns: ${afterCrashLead.pendingHandoffContext}`,
  );
});

test('Finding 6: custom skills on Claude, Antigravity, and Grok plus built-in prompt commands (/init, /recap, /insights, /learn) receive pending handoff context', async (t) => {
  const dir = makeTempDir('th-u2-f6-');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(path.join(workDir, '.claude', 'commands'), { recursive: true });
  fs.writeFileSync(path.join(workDir, '.claude', 'commands', 'fix-bug.md'), '# Fix Bug Skill\nFix the reported bug.\n');

  const captured = { claude: [], agy: [], grok: [] };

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
    detectCliOnPath: (bin) => ({ bin, installed: ['claude', 'agy', 'grok'].includes(bin), healthy: true }),
    readResources: () => ({ availableBytes: 24 * GiB, totalBytes: 48 * GiB, load1m: 0.4, cores: 16, cpuBusyPercent: 10 }),
    nativeCommandsProbe: async (provider) => {
      if (provider === 'antigravity') {
        return [
          { name: 'learn', args: '[notes]', desc: 'Learn from recent work', kind: 'slash' },
          { name: 'agy-custom-skill', args: '<task>', desc: 'Custom AGY skill', kind: 'slash' },
        ];
      }
      if (provider === 'claude') {
        return [
          { name: 'init', args: '', desc: 'Init CLAUDE.md', kind: 'slash' },
          { name: 'recap', args: '', desc: 'Recap session', kind: 'slash' },
          { name: 'insights', args: '', desc: 'Session insights', kind: 'slash' },
          { name: 'advisor', args: '[off]', desc: 'Advisor toggle', kind: 'slash' },
          { name: 'probed-claude-skill', args: '[target]', desc: 'Custom Claude skill', kind: 'slash' },
        ];
      }
      if (provider === 'grok') {
        return [
          { name: 'learn', args: '', desc: 'Learn from Grok work', kind: 'slash' },
          { name: 'memory', args: '', desc: 'Manage Grok memory', kind: 'slash' },
          { name: 'grok-custom-skill', args: '<spec>', desc: 'Custom Grok skill', kind: 'slash' },
        ];
      }
      return null;
    },
    spawnImpl: (cmd) => {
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
            captured.claude.push(extractStdinPrompt(line));
            proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: '00000000-0000-4000-8000-000000006601', slash_commands: ['passive-claude-skill', 'context'] })}\n`);
            proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: '00000000-0000-4000-8000-000000006601', result: 'CLAUDE_SKILL_OK' })}\n`);
            proc.exitCode = 0;
            setImmediate(() => { proc.emit('exit', 0, null); proc.emit('close', 0, null); });
          } else if (String(cmd).includes('agy')) {
            captured.agy.push(extractStdinPrompt(line));
            proc.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: '00000000-0000-4000-8000-000000006602', init: { model: 'gemini-4-neon-xhigh' } })}\n`);
            proc.stdout.write(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'AGY_SKILL_OK' } })}\n`);
            proc.exitCode = 0;
            setImmediate(() => { proc.emit('exit', 0, null); proc.emit('close', 0, null); });
          } else if (String(cmd).includes('grok') && msg) {
            if (msg.method === 'initialize') {
              proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })}\n`);
            } else if (msg.method === 'session/new' || msg.method === 'session/load') {
              proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'grok-sess-6603' } })}\n`);
            } else if (msg.method === 'session/prompt') {
              captured.grok.push(extractStdinPrompt(line));
              proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })}\n`);
            }
          }
        }
      });
      return proc;
    },
  });

  let liveStateRef = null;
  let throwOnceInDrainSave = false;
  const origSaveSync = hub.store.saveSync.bind(hub.store);
  hub.store.saveSync = (st, opts) => {
    liveStateRef = st;
    if (throwOnceInDrainSave) {
      throwOnceInDrainSave = false;
      throw new Error('Simulated async dispatch failure after driver teardown');
    }
    return origSaveSync(st, opts);
  };
  const { url } = await hub.listen();
  t.after(async () => {
    try { await hub.close(); } catch {}
    removeTempDir(dir);
  });

  await fetch(`${url}/api/native-commands?refresh=1`);

  const runSlashWithSeededHandoff = async (provider, bucket, slashCmd, marker) => {
    const created = (await (await fetch(`${url}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: `F6 ${provider} ${slashCmd}`, provider, workspace: workDir }),
    })).json()).lead;
    // Seed pending handoff via vendor toggle -> back
    const otherProv = provider === 'claude' ? 'antigravity' : 'claude';
    await fetch(`${url}/api/leads/${created.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: marker, mode: 'ACT' }),
    });
    await until(async () => (await (await fetch(`${url}/api/leads/${created.id}`)).json()).lead?.status === 'ready', { label: `${provider} seed T0` });
    await fetch(`${url}/api/leads/${created.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: otherProv }),
    });
    await fetch(`${url}/api/leads/${created.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider }),
    });
    const beforeLen = captured[bucket].length;
    await fetch(`${url}/api/leads/${created.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: slashCmd, mode: 'ACT' }),
    });
    const finalLead = await until(async () => {
      const l = (await (await fetch(`${url}/api/leads/${created.id}`)).json()).lead;
      return captured[bucket].length > beforeLen && l?.status === 'ready' ? l : null;
    }, { label: `${provider} ${slashCmd} done` });
    return { prompt: captured[bucket].at(-1), lead: finalLead };
  };

  for (const [prov, bucket, cmd, marker] of [
    ['claude', 'claude', '/fix-bug auth crash', 'MARKER_CLAUDE_FS_SKILL'],
    ['claude', 'claude', '/init', 'MARKER_CLAUDE_INIT'],
    ['claude', 'claude', '/recap', 'MARKER_CLAUDE_RECAP'],
    ['claude', 'claude', '/insights', 'MARKER_CLAUDE_INSIGHTS'],
    ['antigravity', 'agy', '/learn capture invariant', 'MARKER_AGY_LEARN'],
    ['grok', 'grok', '/learn', 'MARKER_GROK_LEARN'],
  ]) {
    const res = await runSlashWithSeededHandoff(prov, bucket, cmd, marker);
    assert.ok(
      res.prompt.includes(marker),
      `${prov} "${cmd}" failed to carry pending handoff marker ${marker}; got: ${res.prompt}`,
    );
    assert.equal(res.lead.pendingHandoffContext, null, `${prov} "${cmd}" should consume pendingHandoffContext on completion`);
  }
  // A command the CLI lists without any sign that it is a skill may be a control command: it runs unchanged.
  for (const [prov, bucket, cmd, marker] of [
    ['claude', 'claude', '/passive-claude-skill module-a', 'MARKER_CLAUDE_PASSIVE_SKILL'],
    ['antigravity', 'agy', '/agy-custom-skill target-x', 'MARKER_AGY_CUSTOM_SKILL'],
    ['grok', 'grok', '/grok-custom-skill spec-1', 'MARKER_GROK_CUSTOM_SKILL'],
  ]) {
    const res = await runSlashWithSeededHandoff(prov, bucket, cmd, marker);
    assert.ok(!res.prompt.includes(marker), `${prov} "${cmd}" must run unchanged; got: ${res.prompt}`);
  }
});

test('Finding 7: async restoreGoalState() in handleLeadGoalCommand preserves newer queue, goal, and hillclimb mutations across await dispatchOperatorCommandTurn', async (t) => {
  const dir = makeTempDir('th-u2-f7-');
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
        killDelayMs: 250,
        onKill: () => notifyKilling?.(),
      });
    },
  });

  let liveStateRef = null;
  let throwOnceInDrainSave = false;
  const origSaveSync = hub.store.saveSync.bind(hub.store);
  hub.store.saveSync = (st, opts) => {
    liveStateRef = st;
    if (throwOnceInDrainSave) {
      throwOnceInDrainSave = false;
      throw new Error('Simulated async dispatch failure after driver teardown');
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
    body: JSON.stringify({ name: 'Async Goal Rollback Lead', provider: 'claude', workspace: workDir }),
  })).json()).lead;

  // Start an active turn that stays running, and start an active hillclimb so `/goal` pauses it before awaiting driver teardown.
  await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'ACTIVE_RUNNING_TURN_F7', mode: 'ACT' }),
  });
  await until(() => spawnedCount === 1, { label: 'F7 CLI spawned' });

  await fetch(`${url}/api/leads/${lead.id}/hillclimb`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ command: '/hillclimb 30m Optimize throughput', busyAction: 'queue', mode: 'ACT' }),
  });

  // Fire `/goal` in steer mode: forceSteerLeadMessage writes `lead.queue` synchronously and suspends inside `interruptLead` (250ms killDelayMs).
  const goalReqPromise = fetch(`${url}/api/leads/${lead.id}/goal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ command: '/goal Failing async shutdown goal', busyAction: 'steer', mode: 'ACT' }),
  }).catch(() => null);

  await killingStarted;

  // While driver teardown is suspended:
  // 1. User enqueues an explicit Alt+Q message (`busyAction: 'queue'`).
  const qRes = await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'QUEUED_DURING_TEARDOWN_USER_MSG', busyAction: 'queue', mode: 'ACT' }),
  });
  assert.equal(qRes.status, 202);

  // 2. Concurrent hillclimb command stops/clears hillclimb intentionally.
  const hcStopRes = await fetch(`${url}/api/leads/${lead.id}/hillclimb`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ command: '/hillclimb stop' }),
  });
  assert.equal(hcStopRes.status, 200);

  // 3. Arm an async failure when `launchForcedSteerNow` -> `drainLeadQueue` stages and saves the steered `/goal` turn after driver teardown finishes,
  // triggering `catch (err) { restoreGoalState(); throw err; }` in `handleLeadGoalCommand`!
  throwOnceInDrainSave = true;
  await goalReqPromise;
  closed = true;
  await hub.close();

  const memLead = liveStateRef.leads.find((l) => l.id === lead.id);
  const memQueuedTexts = (memLead.queue || []).map((q) => q.text);
  assert.ok(
    memQueuedTexts.includes('QUEUED_DURING_TEARDOWN_USER_MSG'),
    `Async restoreGoalState() wiped user prompt queued during driver teardown in memory! Queue: ${JSON.stringify(memQueuedTexts)}`,
  );
  assert.equal(
    memLead.hillclimb?.status === 'active',
    false,
    `Async restoreGoalState() clobbered concurrent /hillclimb stop back to active: ${JSON.stringify(memLead.hillclimb)}`,
  );

  const diskAfterClose = readHarnessState(dir);
  const savedLead = diskAfterClose.leads.find((l) => l.id === lead.id);
  const queuedTexts = (savedLead.queue || []).map((q) => q.text);
  assert.ok(
    queuedTexts.includes('QUEUED_DURING_TEARDOWN_USER_MSG'),
    `Async restoreGoalState() wiped user prompt queued during driver teardown on disk! Queue on disk: ${JSON.stringify(queuedTexts)}`,
  );
  assert.equal(
    queuedTexts.some((txt) => String(txt || '').includes('Failing async shutdown goal')),
    false,
    `Failed goal turn should be removed from queue on rollback: ${JSON.stringify(queuedTexts)}`,
  );
  assert.equal(
    savedLead.hillclimb?.status === 'active',
    false,
    `Async restoreGoalState() clobbered concurrent /hillclimb stop back to active on disk: ${JSON.stringify(savedLead.hillclimb)}`,
  );
});

test('Finding 8 Trigger 8A: steering over a subscription-parked turn (supersededWaitItems) sets completedAt and updates contract.status from waiting-for-reset to interrupted', async (t) => {
  const dir = makeTempDir('th-u2-f8a-');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });

  let failFirstWithAuth = true;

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
      const proc = makeFakeProc();
      let rawIn = '';
      proc.stdin.on('data', (chunk) => {
        rawIn += chunk.toString('utf8');
        if (!rawIn.includes('\n')) return;
        if (failFirstWithAuth) {
          failFirstWithAuth = false;
          proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'error', is_error: true, result: 'Not logged in · Please run /login' })}\n`);
          proc.exitCode = 1;
          setImmediate(() => { proc.emit('exit', 1, null); proc.emit('close', 1, null); });
          return;
        }
        proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: '00000000-0000-4000-8000-000000008a8a' })}\n`);
        proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: '00000000-0000-4000-8000-000000008a8a', result: 'STEER_8A_DONE' })}\n`);
        proc.exitCode = 0;
        setImmediate(() => { proc.emit('exit', 0, null); proc.emit('close', 0, null); });
      });
      return proc;
    },
  });

  let liveStateRef = null;
  let throwOnceInDrainSave = false;
  const origSaveSync = hub.store.saveSync.bind(hub.store);
  hub.store.saveSync = (st, opts) => {
    liveStateRef = st;
    if (throwOnceInDrainSave) {
      throwOnceInDrainSave = false;
      throw new Error('Simulated async dispatch failure after driver teardown');
    }
    return origSaveSync(st, opts);
  };
  const { url } = await hub.listen();
  t.after(async () => {
    try { await hub.close(); } catch {}
    removeTempDir(dir);
  });

  const lead = (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Parked 8A Lead', provider: 'claude', workspace: workDir }),
  })).json()).lead;

  // 1. Mark acc-claude-local needs-sign-in so assistantMsg.contract.status === 'waiting-for-reset' and completedAt === undefined.
  hub.teloginsStore.markAccountNeedsSignIn('acc-claude-local');
  await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'PARKED_8A_PROMPT', mode: 'ACT' }),
  });
  const parkedLead = await until(async () => {
    const l = (await (await fetch(`${url}/api/leads/${lead.id}`)).json()).lead;
    return l?.status === 'ready' && l?.parkedTurns?.length === 1 ? l : null;
  }, { label: '8A turn parked' });
  const parkedReplyId = parkedLead.parkedTurns[0].replyId;
  const parkedMsgBefore = parkedLead.messages.find((m) => m.id === parkedReplyId);
  assert.equal(parkedMsgBefore.contract?.status, 'waiting-for-reset');
  assert.equal(parkedMsgBefore.completedAt, undefined);

  // 2. Steer while the first turn is still parked in lead.queue (supersededWaitItems), then clear sign-in so the steer completes!
  failFirstWithAuth = false;
  await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'STEER_OVER_8A', busyAction: 'steer', mode: 'ACT' }),
  });
  await fetch(`${url}/api/telogins`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'clear_sign_in', id: 'acc-claude-local' }),
  });
  const afterSteer = await until(async () => {
    const l = (await (await fetch(`${url}/api/leads/${lead.id}`)).json()).lead;
    return l?.status === 'ready' && !l?.parkedTurns?.length && l.messages.some((m) => m.text?.includes('STEER_8A_DONE')) ? l : null;
  }, { label: '8A steer completed' });

  const supersededMsg = afterSteer.messages.find((m) => m.id === parkedReplyId);
  assert.equal(supersededMsg.turnStatus, 'interrupted');
  assert.equal(supersededMsg.contract?.status, 'interrupted', `superseded parked message left contract.status=${supersededMsg.contract?.status}`);
  assert.equal(typeof supersededMsg.completedAt, 'string', 'superseded parked message left completedAt undefined');
});

test('Finding 8 Trigger 8B: handleLeadGoalCommand replacing subscription-parked /goal or /hillclimb turns does not orphan waiting-for-reset worker or message rows', async (t) => {
  const dir = makeTempDir('th-u2-f8b-');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });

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
      const proc = makeFakeProc();
      let rawIn = '';
      proc.stdin.on('data', (chunk) => {
        rawIn += chunk.toString('utf8');
        if (!rawIn.includes('\n')) return;
        proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: '00000000-0000-4000-8000-000000008b8b' })}\n`);
        proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: '00000000-0000-4000-8000-000000008b8b', result: 'NEW_GOAL_OK\n<!-- GOAL_COMPLETE -->' })}\n`);
        proc.exitCode = 0;
        setImmediate(() => { proc.emit('exit', 0, null); proc.emit('close', 0, null); });
      });
      return proc;
    },
  });

  let liveStateRef = null;
  let throwOnceInDrainSave = false;
  const origSaveSync = hub.store.saveSync.bind(hub.store);
  hub.store.saveSync = (st, opts) => {
    liveStateRef = st;
    if (throwOnceInDrainSave) {
      throwOnceInDrainSave = false;
      throw new Error('Simulated async dispatch failure after driver teardown');
    }
    return origSaveSync(st, opts);
  };
  const { url } = await hub.listen();
  t.after(async () => {
    try { await hub.close(); } catch {}
    removeTempDir(dir);
  });

  const lead = (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Parked Goal 8B Lead', provider: 'claude', accountId: 'acc-claude-local', workspace: workDir }),
  })).json()).lead;

  // Rate-limit acc-claude-local so starting `/goal Old parked goal` parks in `lead.queue` with `item.wait` and `item.opts.goalTurn`!
  hub.teloginsStore.markAccountLimited('acc-claude-local', {
    resetsAt: new Date(Date.now() + 3600_000).toISOString(),
    resetsAtText: 'in 1h',
    reason: '5-hour limit reached',
  });

  await fetch(`${url}/api/leads/${lead.id}/goal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ command: '/goal 2t Old parked goal objective', mode: 'ACT' }),
  });
  const parkedGoalLead = await until(async () => {
    const l = (await (await fetch(`${url}/api/leads/${lead.id}`)).json()).lead;
    return l?.status === 'ready' && l?.parkedTurns?.length === 1 ? l : null;
  }, { label: 'Old goal parked' });

  const parkedWorkerId = parkedGoalLead.parkedTurns[0].workerId;
  const parkedReplyId = parkedGoalLead.parkedTurns[0].replyId;
  assert.equal(parkedGoalLead.workers.find((w) => w.id === parkedWorkerId)?.status, 'waiting-for-reset');
  assert.equal(parkedGoalLead.messages.find((m) => m.id === parkedReplyId)?.turnStatus, 'waiting-for-reset');

  // Clear limit and run `/goal 2t Replacement goal objective`!
  hub.teloginsStore.clearAccountLimit('acc-claude-local');
  const replaceRes = await fetch(`${url}/api/leads/${lead.id}/goal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ command: '/goal 2t Replacement goal objective', busyAction: 'steer', mode: 'ACT' }),
  });
  assert.equal(replaceRes.status, 200);

  const settledLead = await until(async () => {
    const l = (await (await fetch(`${url}/api/leads/${lead.id}`)).json()).lead;
    return l?.status === 'ready' && !l?.parkedTurns?.length && l?.goal?.status !== 'active' ? l : null;
  }, { label: 'Replacement goal finished' });

  const oldWorker = settledLead.workers.find((w) => w.id === parkedWorkerId);
  const oldMsg = settledLead.messages.find((m) => m.id === parkedReplyId);
  assert.notEqual(oldWorker?.status, 'waiting-for-reset', `Parked goal worker was orphaned in waiting-for-reset: ${JSON.stringify(oldWorker)}`);
  assert.equal(oldWorker?.status, 'interrupted');
  assert.notEqual(oldMsg?.turnStatus, 'waiting-for-reset', `Parked goal message was orphaned in waiting-for-reset: ${JSON.stringify(oldMsg)}`);
  assert.equal(oldMsg?.turnStatus, 'interrupted');
  assert.equal(oldMsg?.contract?.status, 'interrupted');
  assert.equal(typeof oldMsg?.completedAt, 'string');
});
