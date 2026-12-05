// A remote SSH lead keeps its lease in the saved turn. After a hub restart, or a stop that could not be confirmed,
// no second remote CLI starts for that lead on that computer until the old run is confirmed stopped.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { reconcileRestart } from '../server/lib/restart-recovery.mjs';
import { REMOTE_HEARTBEAT } from '../server/lib/remote-lease.mjs';
import { PROBE_SENTINEL } from '../server/lib/remote-shell.mjs';
import { RUN_OUTCOME } from '../server/lib/safety-guard.mjs';
import { readHarnessState } from './fixture-state-path.mjs';

const bootId = '11111111-1111-4111-8111-111111111111';
const success = (stdout) => ({ outcome: RUN_OUTCOME.SUCCESS, code: 0, stdout, stderr: '', timedOut: false });
const failure = { outcome: RUN_OUTCOME.ERROR, code: 255, stdout: '', stderr: 'ssh: connect failed', timedOut: false };
const healthy = { availableBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, load1m: 0.2, cores: 8, cpuBusyPercent: 5 };
const identity = { token: 'a'.repeat(32), pid: 4242, startTime: '400', bootId, command: '/usr/bin/bash' };

async function until(check, timeoutMs = 8000) {
  const deadline = performance.now() + timeoutMs;
  do {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 15));
  } while (performance.now() < deadline);
  assert.fail('timed out');
}

function fakeHub(t, dir, { stopResults = ['clean'], mode = 'succeed' } = {}) {
  const launches = [];
  const stops = [];
  const hub = createHarnessServer({
    port: 0,
    stateDir: dir,
    localLlmUrl: 'http://127.0.0.1:1',
    execMode: 'live-cli',
    sshCommand: 'fixture-ssh',
    remoteHeartbeatMs: 5000,
    remoteLeaseMs: 90_000,
    remoteStopRetryMs: 20,
    maxConnectionLostRetries: 0,
    detectCliOnPath: () => ({ installed: true }),
    readResources: () => healthy,
    runImpl: async (cmd, args) => {
      const script = args.at(-1);
      if (script.includes('teharness-stop=')) {
        const res = stopResults[Math.min(stops.length, stopResults.length - 1)];
        stops.push({ res, pid: /teharness-stop '(\d+)'/.exec(script)?.[1] || null, launchesBefore: launches.length });
        return res === 'could-not-check' ? failure : success(`teharness-stop=${res}\n`);
      }
      return success([
        PROBE_SENTINEL, 'home=/srv/work', 'cli=agy', 'folder=yes',
        `memAvailableKiB=${healthy.availableBytes / 1024}`, `memTotalKiB=${healthy.totalBytes / 1024}`,
        `load1m=${healthy.load1m}`, `cores=${healthy.cores}`, `cpuBusyPercent=${healthy.cpuBusyPercent}`,
        `end=${PROBE_SENTINEL}`,
      ].join('\n'));
    },
    spawnImpl: (_cmd, args) => {
      const remoteCmd = args.at(-1);
      const token = /teharness-lease '([a-f0-9]{32})'/.exec(remoteCmd)[1];
      const proc = Object.assign(new EventEmitter(), {
        killed: false, exitCode: null, signalCode: null, pid: undefined,
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      });
      proc.kill = () => {
        if (proc.exitCode !== null) return true;
        proc.killed = true;
        proc.exitCode = 0;
        setImmediate(() => { proc.emit('exit', 0); proc.emit('close', 0); });
        return true;
      };
      launches.push({ token });
      const remotePid = 5000 + launches.length;
      setImmediate(() => proc.stderr.write(`TEHARNESS_REMOTE_ID=${token}\t${remotePid}\t400\t${bootId}\t/usr/bin/bash\n`));
      proc.stdin.on('data', (chunk) => {
        for (const raw of String(chunk).split('\n')) {
          const line = raw.trim();
          if (!line || line === REMOTE_HEARTBEAT) continue;
          const send = (obj) => proc.stdout.write(`${JSON.stringify(obj)}\n`);
          send({ event: 'init', conversation_id: 'conv-lease-1', init: { model: 'gemini-4-neon-xhigh' } });
          if (mode === 'hang-first' && launches.length === 1) continue;
          send({ event: 'result', result: { status: 'SUCCESS', response: 'Done remotely.', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0 } } });
          proc.stderr.write(`TEHARNESS_REMOTE_EXIT=${token}\n`);
          setImmediate(() => {
            if (proc.exitCode !== null) return;
            proc.exitCode = 0;
            proc.emit('exit', 0);
            proc.emit('close', 0);
          });
        }
      });
      return proc;
    },
  });
  t.after(() => hub.close());
  return { hub, launches, stops };
}

async function api(url) {
  return async (p, body, method) => {
    const res = await fetch(`${url}${p}`, body === undefined
      ? { method: method || 'GET' }
      : { method: method || 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const json = await res.json();
    assert.ok(res.ok, `${p} -> ${res.status}: ${JSON.stringify(json)}`);
    return json;
  };
}

async function remoteLead(call) {
  const { computer } = await call('/api/computers', { action: 'upsert', name: 'Remote Box', sshTarget: 'remote-box', probe: true });
  const { defaultWorkspaceId, workspaces } = await call('/api/workspaces');
  const workspace = workspaces.find((row) => row.id === defaultWorkspaceId);
  await call(`/api/workspaces/${defaultWorkspaceId}`, {
    allowedWorkerComputers: [...new Set([...(workspace.allowedWorkerComputers || []), computer.id])],
  }, 'PATCH');
  const { lead } = await call('/api/leads', { name: 'Remote Lead', provider: 'antigravity', computerId: computer.id, workspace: '/srv/work', mode: 'ACT' });
  return { computer, lead };
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-lead-lease-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('restart recovery turns a saved remote lead lease into a pending stop and keeps it out of the replayed turn', () => {
  const state = {
    execMode: 'live-cli', resumeOnRestart: true, board: [],
    leads: [{
      id: 'l1', name: 'Remote Lead', status: 'working', computerId: 'c1', workers: [], queue: [],
      messages: [{ id: 'u1', role: 'user', text: 'go' }, { id: 'a1', role: 'assistant', text: 'partial', streaming: true }],
      inflight: {
        id: 'q1', prompt: 'go', assistantId: 'a1', execMode: 'live-cli', attempt: 0, startedAt: new Date().toISOString(),
        opts: {}, remoteLease: { computerId: 'c1', sshTarget: 'remote-box', identity, leaseMs: 90_000, at: new Date().toISOString() },
      },
    }],
  };
  reconcileRestart(state, 'live-cli', new Set());
  const lead = state.leads[0];
  assert.equal(lead.inflight, undefined);
  assert.equal(lead.pendingRemoteStops.length, 1);
  assert.deepEqual(lead.pendingRemoteStops[0].identity, identity);
  assert.equal(lead.pendingRemoteStops[0].lastStop, 'hub-restarted');
  assert.equal(lead.queue.length, 1, 'the interrupted turn is still queued to continue');
  assert.equal(lead.queue[0].remoteLease, undefined, 'the old lease is not copied into the new attempt');

  // A lease already confirmed stopped needs no further check.
  const settled = structuredClone(state);
  settled.leads[0].pendingRemoteStops = undefined;
  settled.leads[0].status = 'working';
  settled.leads[0].inflight = { ...state.leads[0].queue[0], prompt: 'go', remoteLease: { computerId: 'c1', sshTarget: 'remote-box', identity, stoppedAt: new Date().toISOString() } };
  reconcileRestart(settled, 'live-cli', new Set());
  assert.equal(settled.leads[0].pendingRemoteStops, undefined);
});

test('the running remote lead saves its lease identity, and an unconfirmed stop holds the next turn until confirmed', async (t) => {
  const dir = tempDir(t);
  const { hub, launches, stops } = fakeHub(t, dir, { mode: 'hang-first', stopResults: ['could-not-check', 'could-not-check', 'clean'] });
  const { url } = await hub.listen();
  const call = await api(url);
  const { lead, computer } = await remoteLead(call);

  await call(`/api/leads/${lead.id}/message`, { text: 'long remote job', mode: 'ACT' });
  const saved = await until(() => {
    const row = readHarnessState(dir).leads.find((item) => item.id === lead.id);
    return row?.inflight?.remoteLease?.identity ? row.inflight.remoteLease : null;
  });
  assert.equal(saved.computerId, computer.id);
  assert.equal(saved.sshTarget, 'remote-box');
  assert.equal(saved.identity.pid, 5001);

  // The operator stops the turn while the computer cannot be reached: the stop is kept, not dropped.
  await call(`/api/leads/${lead.id}/interrupt`, { reason: 'Operator stop' });
  const pending = await until(() => readHarnessState(dir).leads.find((item) => item.id === lead.id)?.pendingRemoteStops?.[0]);
  assert.equal(pending.identity.pid, 5001);
  assert.equal((await call('/api/state')).leads.find((item) => item.id === lead.id).remoteStopPending, true);

  await call(`/api/leads/${lead.id}/message`, { text: 'next job', mode: 'ACT' });
  await until(() => stops.some((stop) => stop.res === 'clean'));
  await until(() => launches.length === 2);
  await until(async () => (await call('/api/state')).leads.find((item) => item.id === lead.id).status === 'ready');
  assert.ok(stops.filter((stop) => stop.res === 'could-not-check').length >= 2);
  const confirmed = stops.find((stop) => stop.res === 'clean');
  assert.equal(confirmed.pid, '5001', 'the retained identity is the one stopped');
  assert.equal(confirmed.launchesBefore, 1, 'confirmed before the next launch');
  const row = readHarnessState(dir).leads.find((item) => item.id === lead.id);
  assert.equal(row.pendingRemoteStops, undefined);
});

test('after a hub restart the recovered remote turn waits for the old run to be confirmed stopped', async (t) => {
  const dir = tempDir(t);
  let leadId;
  let computerId;
  {
    const first = fakeHub(t, dir);
    const { url } = await first.hub.listen();
    const call = await api(url);
    const made = await remoteLead(call);
    leadId = made.lead.id;
    computerId = made.computer.id;
    await first.hub.close();
  }
  // What a crash leaves behind: the lead's saved pending stop from restart recovery.
  const file = path.join(dir, 'harness-state.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const saved = raw.leads.find((item) => item.id === leadId);
  saved.pendingRemoteStops = [{ computerId, sshTarget: 'remote-box', identity, leaseMs: 90_000, at: new Date().toISOString(),
    lostAt: new Date().toISOString(), turnId: 'q_old', lastStop: 'hub-restarted' }];
  fs.writeFileSync(file, JSON.stringify(raw));

  const second = fakeHub(t, dir, { stopResults: ['could-not-check', 'clean'] });
  const { url } = await second.hub.listen();
  const call = await api(url);
  const sent = await call(`/api/leads/${leadId}/message`, { text: 'continue', mode: 'ACT' });
  assert.equal(sent.queued, true);
  assert.match(sent.statusLine || '', /confirm the previous run/);
  await until(() => second.launches.length === 1);
  // The first two checks are for the old run; a later one is the new turn's own normal cleanup.
  const old = second.stops.filter((stop) => stop.pid === '4242');
  assert.deepEqual(old.map((stop) => stop.res), ['could-not-check', 'clean']);
  assert.ok(old.every((stop) => stop.launchesBefore === 0), 'no launch before the confirmed stop');
  const events = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8');
  assert.match(events, /lead_remote_stop_confirmed/);
});
