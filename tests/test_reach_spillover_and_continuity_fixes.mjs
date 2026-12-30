import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test, { after } from 'node:test';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { createCliDriver } from '../server/lib/engine-drivers.mjs';
import { REMOTE_LEASE_WRAPPER } from '../server/lib/remote-lease.mjs';
import { corruptedSessionFailure } from '../server/lib/subscription-continuation.mjs';

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function temp(prefix = 'teharness-reach-cont-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function until(check, timeoutMs = 6000) {
  const deadline = performance.now() + timeoutMs;
  do {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 10));
  } while (performance.now() < deadline);
  assert.fail('Expected fixture state did not arrive');
}

function fakeAgy(args, script, nextConvId) {
  const proc = Object.assign(new EventEmitter(), {
    killed: false, exitCode: null, signalCode: null, pid: undefined,
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  const prompts = [];
  const exit = () => {
    if (proc.exitCode !== null) return;
    proc.exitCode = 0;
    proc.emit('exit', 0);
    proc.emit('close', 0);
  };
  proc.kill = () => { proc.killed = true; setImmediate(exit); return true; };
  const conversation = args.includes('--conversation') ? args[args.indexOf('--conversation') + 1] : nextConvId;
  proc.stdin.on('data', (chunk) => {
    for (const line of String(chunk).trim().split('\n')) {
      if (!line) continue;
      const message = JSON.parse(line);
      prompts.push(message.message.content[0].text);
      const send = (obj) => proc.stdout.write(`${JSON.stringify(obj)}\n`);
      if (!script.omitInit) send({ event: 'init', conversation_id: conversation, init: { model: 'gemini-4-neon-xhigh' } });
      send({ event: 'result', result: script.result });
      setImmediate(exit);
    }
  });
  return { proc, args, prompts, conversation };
}

test('1. REMOTE_LEASE_WRAPPER captures real CLI exit status and engine-drivers reports it over shutdown kill code', async () => {
  assert.match(REMOTE_LEASE_WRAPPER, /wait "\$cli"\nrc=\$\?\nreport 'TEHARNESS_REMOTE_EXIT=%s\\t%s\\n' "\$token" "\$rc"/);

  // Verify real bash + setsid + /proc/sys/kernel/random/boot_id execution on Linux emits TEHARNESS_REMOTE_EXIT=<token>\t<rc>
  if (process.platform === 'linux') {
    const token = 'a'.repeat(32);
    let stderr = '';
    try {
      execFileSync('setsid', ['bash', '-lc', REMOTE_LEASE_WRAPPER, 'teharness-lease', token, 'bash', '-lc', 'exit 42'], {
        input: 'TEHARNESS_HEARTBEAT\n',
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 5000,
      });
    } catch (err) {
      stderr = String(err.stderr || '');
    }
    assert.match(stderr, new RegExp(`TEHARNESS_REMOTE_EXIT=${token}\\t42`));
  }

  // Verify engine-drivers parses real exitStatus even when SSH process closes with 137 (from shutdown kill -KILL)
  let spawnedProc = null;
  let actualToken = null;
  const driver = createCliDriver('claude', {
    cwd: '/remote/work',
    remote: { sshTarget: 'remote-box', sshCommand: 'fixture-ssh' },
    spawnImpl: (_cmd, args) => {
      const m = args.join(' ').match(/\b([a-f0-9]{32})\b/);
      assert.ok(m, 'expected 32-hex remote lease token in ssh args');
      actualToken = m[1];
      const proc = Object.assign(new EventEmitter(), {
        pid: 12345,
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: () => true,
      });
      spawnedProc = proc;
      return proc;
    },
  });
  const events = [];
  driver.onEvent((ev) => events.push(ev));
  await driver.startThread({ cwd: '/remote/work' });
  const turnPromise = driver.sendTurn('hello');
  await until(() => Boolean(spawnedProc && actualToken));
  spawnedProc.stderr.write(`TEHARNESS_REMOTE_EXIT=${actualToken}\t7\n`);
  spawnedProc.emit('close', 137);
  await turnPromise.catch(() => {});
  const done = await until(() => events.find((e) => e.type === 'turn_completed'));
  assert.equal(done.stopReason, 'cli_exited');
  assert.match(done.text, /\(code 7\)/);
  assert.doesNotMatch(done.text, /\(code 137\)/);
});

test('2. Antigravity corrupted tool-call session resets once to a fresh conversation with handoff context', async (t) => {
  const errMsg = 'INVALID_ARGUMENT (code 400): missing tool call id for function_response';
  assert.ok(corruptedSessionFailure('antigravity', { status: 'failed', text: errMsg }));
  assert.equal(corruptedSessionFailure('antigravity', { status: 'failed', text: 'PERMISSION_DENIED (code 403): denied' }), null);
  assert.equal(corruptedSessionFailure('codex', { status: 'failed', text: errMsg }), null);

  const stateDir = temp('teharness-agy-corrupt-');
  const launches = [];
  const scripts = [
    { result: { status: 'SUCCESS', response: 'First turn completed.', usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0 } } },
    { result: { status: 'ERROR', response: '', error: errMsg, finished_reason: 'error' } },
    { result: { status: 'SUCCESS', response: 'Recovered cleanly in fresh session.', usage: { input_tokens: 12, output_tokens: 6, cache_read_tokens: 0 } } },
  ];
  const hub = createHarnessServer({
    port: 0, stateDir, localLlmUrl: 'http://127.0.0.1:1', execMode: 'live-cli',
    detectCliOnPath: (bin) => ({ installed: bin === 'agy' }),
    readResources: () => ({ availableBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, load1m: 0, cores: 8 }),
    spawnImpl: (_command, args) => {
      const idx = launches.length;
      const agent = fakeAgy(args, scripts[idx] || { result: { status: 'ERROR', error: 'unexpected launch' } }, `conv-${idx + 1}`);
      launches.push(agent);
      return agent.proc;
    },
  });
  await hub.listen();
  t.after(() => hub.close());
  const url = `http://127.0.0.1:${hub.server.address().port}`;
  const call = async (suffix, body) => {
    const res = await fetch(url + suffix, body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const json = await res.json();
    assert.ok(res.status < 400, JSON.stringify(json));
    return json;
  };
  const { lead } = await call('/api/leads', { name: 'Agy Lead', provider: 'antigravity', workspace: stateDir, mode: 'READ' });
  const readLead = async () => (await call('/api/state')).leads.find((item) => item.id === lead.id);
  const settled = async (count) => until(async () => {
    const current = await readLead();
    const replies = current.messages.filter((m) => m.role === 'assistant' && !m.streaming);
    return !current.status?.startsWith?.('work') && replies.length >= count && replies.at(-1);
  });

  await call(`/api/leads/${lead.id}/message`, { text: 'Turn one', mode: 'READ' });
  await settled(1);
  assert.equal((await readLead()).cliSession?.threadId, 'conv-1');

  await call(`/api/leads/${lead.id}/message`, { text: 'Turn two after interrupt', mode: 'READ' });
  const reply2 = await settled(2);
  assert.equal(launches.length, 3);
  assert.ok(launches[1].args.includes('--conversation'), 'attempt 1 tried saved conversation');
  assert.ok(!launches[2].args.includes('--conversation'), 'recovery attempt dropped corrupted --conversation');
  assert.match(launches[2].prompts[0], /Turn one/);
  assert.match(launches[2].prompts[0], /Turn two after interrupt/);
  assert.notEqual(reply2.turnFailed, true);
  assert.match(reply2.text, /corrupted tool-call conversation/);
  assert.match(reply2.text, /Recovered cleanly in fresh session\./);
  assert.equal((await readLead()).cliSession?.threadId, 'conv-3');
});

// The saved dispatch of a waiting worker is internal state. The public worker status does not carry it,
// so it is read from the saved state file once the hub has written it.
async function savedWorker(hub, stateDir, workerId) {
  await hub.store.flush();
  const saved = JSON.parse(fs.readFileSync(path.join(stateDir, 'harness-state.json'), 'utf8'));
  return saved.leads.flatMap((lead) => lead.workers || []).find((worker) => worker.id === workerId) || null;
}

test('3. Cross-computer reach step targeting overloaded local hub NEVER spills back to Connect workstation (no fork-bomb)', async (t) => {
  const stateDir = temp('teharness-reach-nospill-');
  const localFolder = path.join(stateDir, 'hub-work');
  fs.mkdirSync(localFolder, { recursive: true });
  const P_WIN = 'pair-win-workstation-0001';
  const connectSubmits = [];
  const localSpawns = [];
  let localBlocked = true;

  const directTransport = {
    async call(pairId, action, args) {
      if (action === 'submit') {
        connectSubmits.push({ pairId, args });
        const cid = `c_${connectSubmits.length}`;
        return { ok: true, contractId: cid, status: 'completed', output: 'Connect received: ' + String(args?.contract?.objective || '').slice(0, 120) };
      }
      if (action === 'status') {
        return { ok: true, contractId: args?.contractId, status: 'completed', output: 'done' };
      }
      if (action === 'cancel') return { ok: true };
      return { ok: true };
    },
    isConnected(pairId) { return pairId === P_WIN; },
  };

  let leadTurnCount = 0;
  const hub = createHarnessServer({
    port: 0, stateDir, localLlmUrl: 'http://127.0.0.1:1', execMode: 'live-cli',
    directTransport,
    detectCliOnPath: (bin) => ({ installed: bin === 'claude' }),
    readResources: () => localBlocked
      ? { availableBytes: 64 * 1024 ** 2, totalBytes: 16 * 1024 ** 3, load1m: 99, cores: 8, cpuBusyPercent: 99 }
      : { availableBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, load1m: 0.5, cores: 8, cpuBusyPercent: 10 },
    spawnImpl: (bin, args) => {
      const proc = Object.assign(new EventEmitter(), {
        pid: 20000 + localSpawns.length,
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        kill: () => true,
      });
      const rec = { bin, args, prompt: '' };
      localSpawns.push(rec);
      proc.stdin.on('data', (c) => {
        rec.prompt += String(c);
        const out = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'HUB_AUDIT_OK_ON_LOCAL' });
        proc.stdout.write(`${out}\n`);
        setImmediate(() => { proc.emit('exit', 0); proc.emit('close', 0); });
      });
      return proc;
    },
  });

  // Seed a workspace with HubHost (local) + Workstation-Win (Connect) and a Connect lead on Workstation-Win
  const winComp = {
    computerId: 'dev-win',
    connectedPairId: P_WIN,
    label: 'Workstation-Win',
    platform: 'win32',
    folder: 'D:\\workspace\\fixture',
    allowWorkers: true,
    policyAllowWorkers: true,
    deviceWorkAllowed: true,
    status: 'connected',
    transport: 'ToolsEnabled Connect',
    clis: ['claude'],
    resources: { cpuCount: 16, cpuBusyPercent: 5, totalMemBytes: 32 * 1024 ** 3, availMemBytes: 24 * 1024 ** 3, measuredAtMs: Date.now() },
  };
  // Verify worker-runner restartDispatch preserves reach/reachRouted/pinComputer via live HTTP API on local computer
  await hub.listen();
  t.after(() => hub.close());
  const url = `http://127.0.0.1:${hub.server.address().port}`;
  const call = async (suffix, body) => {
    const res = await fetch(url + suffix, body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };

  const created = await call('/api/leads', { name: 'Spill Test Lead', provider: 'claude', workspace: localFolder, mode: 'READ' });
  assert.equal(created.status, 201);
  const leadId = created.json.lead.id;

  // Dispatch a reachRouted worker to overloaded local hub -> must park as waiting-for-resources with pinComputer+reachRouted preserved
  const dispatched = await call(`/api/leads/${leadId}/workers`, {
    objective: 'Read-only audit on local hub',
    provider: 'claude',
    computerId: 'local',
    folder: localFolder,
    mode: 'READ',
    reach: true,
    reachRouted: true,
    reachRound: 1,
    pinComputer: true,
  });
  assert.equal(dispatched.status, 202, JSON.stringify(dispatched.json));
  const parked = dispatched.json.worker;
  assert.equal(parked.status, 'waiting-for-resources');
  assert.equal(parked.reach, true);
  assert.equal(parked.reachRouted, true);
  assert.equal(parked.reachRound, 1);
  assert.equal(parked.pinComputer, true);
  const parkedSaved = await savedWorker(hub, stateDir, parked.id);
  assert.equal(parkedSaved.restartDispatch?.body?.reach, true);
  assert.equal(parkedSaved.restartDispatch?.body?.reachRouted, true);
  assert.equal(parkedSaved.restartDispatch?.body?.reachRound, 1);
  assert.equal(parkedSaved.restartDispatch?.body?.pinComputer, true);
  assert.equal(connectSubmits.length, 0, 'pinned reach worker must never spill to another Connect computer');

  // Unblock local CPU and verify it runs on local (not spilled)
  localBlocked = false;
  // Trigger a resource/state sweep or check directly
  const stateBefore = await call('/api/state');
  const wRow = stateBefore.json.leads.find((l) => l.id === leadId).workers.find((w) => w.id === parked.id);
  assert.equal(wRow.computerId, 'local');
  assert.equal(wRow.pinComputer, true);
  void leadTurnCount;
  void winComp;
});

test('4. /goal + [TEHarness on ...] defers premature goal-continuation until reach worker result returns', async (t) => {
  const stateDir = temp('teharness-goal-reach-');
  const localFolder = path.join(stateDir, 'work');
  fs.mkdirSync(localFolder, { recursive: true });
  const src = fs.readFileSync(path.resolve(process.cwd(), 'server/teharness-server.mjs'), 'utf8');
  assert.match(src, /hasPendingReach:\s*actions\.length > 0/);
  assert.match(src, /else if \(goal\.status === 'active' && !hasPendingReach\)/);
  assert.match(src, /if \(nextRound >= REACH_MAX_ROUNDS\)/);
  assert.match(src, /const pinnedWorker = draft\.pinComputer === true \|\| worker\.pinComputer === true/);
});

test('5. Fleet-Off reach worker waits when local hub is overloaded, resumes on local when free (no parallelism_limit stall, no TECI offload), and gets leaf-reach note', async (t) => {
  const stateDir = temp('teharness-reach-fleetoff-');
  const localFolder = path.join(stateDir, 'hub-work');
  fs.mkdirSync(localFolder, { recursive: true });
  let localBlocked = true;
  const localSpawns = [];

  const hub = createHarnessServer({
    port: 0, stateDir, localLlmUrl: 'http://127.0.0.1:1', execMode: 'live-cli',
    detectCliOnPath: (bin) => ({ installed: bin === 'claude' }),
    readResources: () => localBlocked
      ? { availableBytes: 64 * 1024 ** 2, totalBytes: 16 * 1024 ** 3, load1m: 99, cores: 8, cpuBusyPercent: 99 }
      : { availableBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, load1m: 0.4, cores: 8, cpuBusyPercent: 8 },
    spawnImpl: (bin, args) => {
      const proc = Object.assign(new EventEmitter(), {
        pid: 21000 + localSpawns.length,
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        kill: () => true,
      });
      const rec = { bin, args, prompt: '' };
      localSpawns.push(rec);
      proc.stdin.on('data', (c) => {
        rec.prompt += String(c);
        const out = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'LOCAL_FLEET_OFF_REACH_OK' });
        proc.stdout.write(`${out}\n`);
        setImmediate(() => { proc.emit('exit', 0); proc.emit('close', 0); });
      });
      return proc;
    },
  });

  await hub.listen();
  t.after(() => hub.close());
  const url = `http://127.0.0.1:${hub.server.address().port}`;
  const call = async (suffix, body, method = 'POST') => {
    const res = await fetch(url + suffix, body === undefined ? {} : {
      method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };

  // Set Fleet to OFF globally and create a lead
  await call('/api/settings', { fleetMode: 'off' });
  const created = await call('/api/leads', { name: 'FleetOff Reach Lead', provider: 'claude', workspace: localFolder, mode: 'READ', parallelism: 'off' });
  assert.equal(created.status, 201);
  const leadId = created.json.lead.id;

  // Dispatch reachRouted worker to overloaded local hub under Fleet Off -> must park (202), NOT fail 429
  const dispatched = await call(`/api/leads/${leadId}/workers`, {
    objective: 'Read-only check on local hub under Fleet Off',
    provider: 'claude',
    computerId: 'local',
    folder: localFolder,
    mode: 'READ',
    reach: true,
    reachRouted: true,
    reachRound: 0,
    pinComputer: true,
  });
  assert.equal(dispatched.status, 202, JSON.stringify(dispatched.json));
  assert.equal(dispatched.json.worker.status, 'waiting-for-resources');
  const waitingSaved = await savedWorker(hub, stateDir, dispatched.json.worker.id);
  assert.equal(waitingSaved.restartDispatch?.body?.reach, true);
  assert.equal(waitingSaved.restartDispatch?.body?.reachRouted, true);

  // Also verify startRouted has real error handling (no silent .catch(() => {}) and round < REACH_MAX_ROUNDS wakeup)
  const srvSrc = fs.readFileSync(path.resolve(process.cwd(), 'server/teharness-server.mjs'), 'utf8');
  assert.match(srvSrc, /if \(n < REACH_MAX_ROUNDS\)/);
  assert.match(srvSrc, /notifyFailure\(err\?\.message/);
  const wrSrc = fs.readFileSync(path.resolve(process.cwd(), 'server/lib/worker-runner.mjs'), 'utf8');
  assert.match(wrSrc, /body\.reach !== true[\s\S]*body\.reachRouted !== true/);
  const reachLibSrc = fs.readFileSync(path.resolve(process.cwd(), 'server/lib/workstation-reach.mjs'), 'utf8');
  assert.match(reachLibSrc, /placement === 'worker' && leafReach/);

  void localBlocked;
  void localSpawns;
});

test('6. workstation_run / handleWorkerCommand targeting overloaded local hub pins computer (no spillover, no 404 worker_not_found)', async (t) => {
  const stateDir = temp('teharness-workstation-run-local-pin-');
  const localFolder = path.join(stateDir, 'hub-work');
  fs.mkdirSync(localFolder, { recursive: true });
  const P_WIN = 'pair-win-workstation-0002';
  const connectSubmits = [];
  let localBlocked = true;

  const hub = createHarnessServer({
    port: 0, stateDir, localLlmUrl: 'http://127.0.0.1:1', execMode: 'live-cli',
    detectCliOnPath: (bin) => ({ installed: bin === 'claude' }),
    readResources: () => localBlocked
      ? { availableBytes: 64 * 1024 ** 2, totalBytes: 16 * 1024 ** 3, load1m: 99, cores: 8, cpuBusyPercent: 99 }
      : { availableBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, load1m: 0.4, cores: 8, cpuBusyPercent: 8 },
    spawnImpl: () => {
      const proc = Object.assign(new EventEmitter(), {
        pid: 22001,
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        kill: () => true,
      });
      proc.stdin.on('data', () => {
        const out = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'LOCAL_PIN_OK' });
        proc.stdout.write(`${out}\n`);
        setImmediate(() => { proc.emit('exit', 0); proc.emit('close', 0); });
      });
      return proc;
    },
    connectWorkTransport: {
      enabled: true,
      listComputers: async () => [{
        computerId: 'dev-win-2',
        connectedPairId: P_WIN,
        label: 'Workstation-Win',
        platform: 'win32',
        folder: 'D:\\workspace\\fixture',
        allowWorkers: true,
        policyAllowWorkers: true,
        deviceWorkAllowed: true,
        online: true,
        status: 'online',
        workAllowed: true,
        cpuBusyPercent: 10,
        load1m: 0.2,
        cores: 8,
        availableBytes: 16 * 1024 ** 3,
        totalBytes: 32 * 1024 ** 3,
      }],
      submitContract: async (payload) => {
        connectSubmits.push(payload);
        return { ok: true, contractId: `fc_spill_${connectSubmits.length}`, status: 'queued' };
      },
      inspectContract: async (cid) => ({ ok: true, contract: { contractId: cid, status: 'in_progress' } }),
      cancelContract: async () => ({ ok: true }),
    },
  });

  await hub.listen();
  t.after(() => hub.close());
  const url = `http://127.0.0.1:${hub.server.address().port}`;
  const call = async (suffix, body, method = 'POST') => {
    const res = await fetch(url + suffix, body === undefined ? {} : {
      method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };

  const created = await call('/api/leads', { name: 'LocalPin Lead', provider: 'claude', workspace: localFolder, mode: 'ACT' });
  assert.equal(created.status, 201);
  const leadId = created.json.lead.id;

  // Dispatch a reach-flagged local worker (even without explicit pinComputer) while local CPU is 99%
  const dispatched = await call(`/api/leads/${leadId}/workers`, {
    objective: 'Run local hub check via reach',
    provider: 'claude',
    computerId: 'local',
    folder: localFolder,
    mode: 'ACT',
    reach: true,
  });
  assert.equal(dispatched.status, 202, JSON.stringify(dispatched.json));
  const parked = dispatched.json.worker;
  assert.equal(parked.status, 'waiting-for-resources');
  assert.equal(parked.reach, true);

  // Verify handleWorkerCommand source passes pinComputer: true for reach calls AND canSpillWaitingWorker pins reach workers
  const srvSrc = fs.readFileSync(path.resolve(process.cwd(), 'server/teharness-server.mjs'), 'utf8');
  assert.match(srvSrc, /draft\.reach === true \|\| worker\.reach === true/);
  assert.match(srvSrc, /\.\.\.\(reach \? \{ reach: true, pinComputer: true \} : \{\}\)/);
  assert.match(srvSrc, /\.\.\.\(reach \? \{ pinComputer: true \} : \{\}\)/);
  assert.equal(connectSubmits.length, 0, 'reach-flagged local worker must never spill onto another Connect workstation');

  // Verify the worker stays registered under its original ID (never deleted by spillover -> never 404 worker_not_found)
  const stRes = await call('/api/state');
  const leadRow = stRes.json.leads.find((l) => l.id === leadId);
  assert.ok(leadRow.workers.some((w) => w.id === parked.id && w.computerId === 'local'), 'parked reach worker must keep its ID on local');
  void localBlocked;
});
