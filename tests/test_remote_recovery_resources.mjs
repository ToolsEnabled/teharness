import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { createResourceGuard, readLocalResources } from '../server/lib/resource-admission.mjs';
import { parseRemoteLease, REMOTE_HEARTBEAT, REMOTE_LEASE_WRAPPER, REMOTE_STOP_SCRIPT } from '../server/lib/remote-lease.mjs';
import { PROBE_SENTINEL, parseProbeOutput, shellQuote, stopRemoteLease } from '../server/lib/remote-shell.mjs';
import { RUN_OUTCOME } from '../server/lib/safety-guard.mjs';
import { bootId } from './fake-proc.mjs';
import { matchesStateFile } from './fixture-state-path.mjs';

const GiB = 1024 ** 3;
const healthy = { availableBytes: 8 * GiB, totalBytes: 16 * GiB, cores: 8, load1m: 1 };
const leadPrefix = 'If website sign-in blocks this request, end with [TEHarness sign-in: actual.hostname]. Use a private tevault-card for sensitive answers.\n\n';
const critical = { ...healthy, availableBytes: 100 * 1024 ** 2 };
const identity = { token: 'a'.repeat(32), pid: 87123, startTime: '400', bootId, command: '/usr/bin/bash' };
const success = (stdout) => ({ outcome: RUN_OUTCOME.SUCCESS, exitCode: 0, stdout });
const failure = { outcome: RUN_OUTCOME.FAILURE, exitCode: 255, stdout: '', stderr: 'fixture offline' };

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-p3-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function until(fn) {
  for (let i = 0; i < 150; i++) {
    const result = await fn();
    if (result) return result;
    await sleep(20);
  }
  assert.fail('Timed out waiting for the expected fixture state');
}

test('fake /proc computes available memory and load, rejecting missing or malformed samples', () => {
  const readers = {
    '/proc/meminfo': 'MemTotal: 8388608 kB\nMemAvailable: 6291456 kB\n',
    '/proc/loadavg': '1.25 2.01 2.00 5/77 38\n',
  };
  const read = (file) => readers[file];
  assert.deepEqual(readLocalResources(read, 4), { availableBytes: 6 * GiB, totalBytes: 8 * GiB, load1m: 1.25, cores: 4 });
  readers['/proc/loadavg'] = 'invalid 2.00 2.00';
  assert.equal(readLocalResources(read, 4), null);
  delete readers['/proc/meminfo'];
  assert.equal(readLocalResources(read, 4), null);
});

test('admission shares a global cap and reserves memory per destination', () => {
  const samples = { local: { ...healthy, availableBytes: 2 * GiB }, box: healthy };
  const guard = createResourceGuard({ measure: (id) => samples[id], displayName: (id) => id, getMaxClis: () => 2 });
  const lead = guard.admit({ computerId: 'local', kind: 'lead' });
  assert.equal(lead.ok, true);
  assert.equal(guard.admit({ computerId: 'local', kind: 'worker' }).message, 'Waiting for memory on local');
  const worker = guard.admit({ computerId: 'box', kind: 'worker' });
  assert.equal(worker.ok, true);
  assert.equal(guard.admit({ computerId: 'box', kind: 'lead' }).code, 'capacity');
  lead.release();
  lead.release();
  samples.local = { ...healthy, load1m: 1.5 * healthy.cores };
  assert.equal(guard.admit({ computerId: 'local', kind: 'lead' }).code, 'load');
  samples.local = healthy;
  assert.equal(guard.admit({ computerId: 'local', kind: 'lead' }).ok, true);
  assert.equal(guard.observePressure('local', critical, 1), false);
  assert.equal(guard.observePressure('local', critical, 1), false);
  assert.equal(guard.observePressure('local', critical, 2), true);
  guard.markShed('local');
  assert.equal(guard.observePressure('local', critical, 3), false);
  assert.equal(guard.observePressure('local', healthy, 4), false);
  assert.equal(guard.observePressure('local', critical, 5), false);
});

test('probe metrics are framed and require complete, unambiguous numeric fields', () => {
  const lines = [PROBE_SENTINEL, 'memAvailableKiB=4000000', 'memTotalKiB=16000000', 'load1m=0.2', 'cores=8'];
  const frame = (...extra) => [...lines, ...extra, `end=${PROBE_SENTINEL}`].join('\n');
  assert.equal(parseProbeOutput(frame()).resources.availableBytes, 4_096_000_000);
  assert.equal(parseProbeOutput(frame('cores=9')).resources, undefined);
  assert.equal(parseProbeOutput(lines.join('\n')).ok, false);
});

test('lease parser requires its token and stop accepts only a successful exact receipt', async () => {
  const line = `TEHARNESS_REMOTE_ID=${identity.token}\t${identity.pid}\t${identity.startTime}\t${bootId}\t${identity.command}`;
  assert.deepEqual(parseRemoteLease(line, identity.token), identity);
  assert.equal(parseRemoteLease(line, 'b'.repeat(32)), null);
  assert.equal(parseRemoteLease(line + '\tnoise', identity.token), null);
  const options = { sshTarget: 'fixture', identity };
  const stop = (reply) => stopRemoteLease({ ...options, runImpl: async () => reply });
  assert.equal((await stop(success('teharness-stop=clean\n'))).result, 'clean');
  assert.equal((await stop(success('prefix teharness-stop=clean\n'))).result, 'could-not-check');
  assert.equal((await stop({ ...failure, stdout: 'teharness-stop=clean\n' })).result, 'could-not-check');
  assert.equal((await stopRemoteLease({ ...options, identity: null, runImpl: () => assert.fail('bare PID stop') })).result, 'identity-unknown');
});

test('stop shell verifies fake boot, start, executable and group before signalling', { skip: process.platform === 'win32' }, (t) => {
  const dir = temp(t);
  const proc = path.join(dir, 'proc');
  const pidDir = path.join(proc, String(identity.pid));
  fs.mkdirSync(path.join(proc, 'sys/kernel/random'), { recursive: true });
  fs.mkdirSync(pidDir);
  fs.writeFileSync(path.join(proc, 'sys/kernel/random/boot_id'), bootId);
  fs.symlinkSync(identity.command, path.join(pidDir, 'exe'));
  const writeStat = (start, group = identity.pid) => fs.writeFileSync(path.join(pidDir, 'stat'),
    `${identity.pid} (fixture ) bash) S 1 ${group} ${identity.pid} ${Array(15).fill(0).join(' ')} ${start}\n`);
  const signalsFile = path.join(dir, 'signals');
  const script = `
    retainedGroup=$5
    fakeCensus='${identity.pid} ${identity.pid} S'
    if [[ -n $retainedGroup ]]; then fakeCensus+=$'\\n'"$retainedGroup"; fi
    ps() { printf '%s\\n' "$fakeCensus"; }
    kill() {
      printf '%s\\n' "$*" >> ${shellQuote(signalsFile)}
      fakeCensus='1 1 S'
      if [[ -n $retainedGroup ]]; then fakeCensus+=$'\\n'"$retainedGroup"; fi
    }
    sleep() { :; }
    ${REMOTE_STOP_SCRIPT.replaceAll('/proc/', proc + '/')}
  `;
  const stop = (boot = bootId, command = identity.command, retainedGroup = '') => {
    fs.writeFileSync(signalsFile, '');
    const result = execFileSync('/bin/bash', ['-c', script, 'fixture', String(identity.pid), identity.startTime, boot, command, retainedGroup],
      { encoding: 'utf8' }).trim();
    return [result, fs.readFileSync(signalsFile, 'utf8').trim()];
  };
  writeStat('401');
  assert.deepEqual(stop(), ['teharness-stop=not-ours', '']);
  writeStat(identity.startTime, identity.pid + 1);
  assert.deepEqual(stop(), ['teharness-stop=not-ours', '']);
  writeStat(identity.startTime);
  assert.deepEqual(stop(bootId, '/other/bash'), ['teharness-stop=not-ours', '']);
  assert.deepEqual(stop('22222222-2222-4222-8222-222222222222'), ['teharness-stop=clean', '']);
  assert.deepEqual(stop(), ['teharness-stop=clean', `-KILL -- -${identity.pid}`]);
  assert.deepEqual(stop(bootId, identity.command, `${identity.pid + 1} ${identity.pid} S`),
    ['teharness-stop=left', `-KILL -- -${identity.pid}`]);
});

test('remote session wrapper forwards JSON, consumes heartbeats, and stops its group at EOF', { skip: process.platform === 'win32' }, (t) => {
  const dir = temp(t);
  const termination = path.join(dir, 'terminate');
  const trace = path.join(dir, 'stream');
  const stderr = path.join(dir, 'stderr');
  // The fixture substitutes only the kernel reads and signal delivery. The
  // wrapper runs its actual FIFO, relay, watchdog and EOF handling.
  const script = `
    cat() {
      if [[ $1 == /proc/sys/kernel/random/boot_id ]]; then printf '%s\\n' '${bootId}';
      else printf '%s (fake shell) S 1 %s %s ${Array(15).fill(0).join(' ')} ${identity.startTime}\\n' "$owner" "$owner" "$owner"; fi
    }
    readlink() { printf '%s\\n' '${identity.command}'; }
    kill() { printf '%s\\n' "$*" >> ${shellQuote(termination)}; }
    sleep() { command sleep 0.01; [[ -e "$stamp" ]]; }
    ${REMOTE_LEASE_WRAPPER}
  `;
  execFileSync('/bin/bash', ['-c', `{${script}\n} 2>${shellQuote(stderr)}`, 'fixture', identity.token,
    '/bin/bash', '-c', `IFS= read -r line; printf '%s\\n' "$line" > ${shellQuote(trace)}`],
  { input: `${REMOTE_HEARTBEAT}\n{"fixture":true}\n`, env: { ...process.env, TMPDIR: dir }, timeout: 5000 });
  assert.equal(fs.readFileSync(trace, 'utf8'), '{"fixture":true}\n');
  const text = fs.readFileSync(stderr, 'utf8');
  const receipt = text.split('\n').map((line) => parseRemoteLease(line, identity.token)).find(Boolean);
  assert.ok(receipt);
  assert.match(text, new RegExp(`TEHARNESS_REMOTE_LEASE_EXPIRED=${identity.token}`));
  assert.ok(fs.readFileSync(termination, 'utf8').includes(`-KILL -- -${receipt.pid}`));
});

test('a half-open remote session expires even while stdin stays open', { skip: process.platform === 'win32' }, async (t) => {
  const dir = temp(t);
  const signalFile = path.join(dir, 'signals');
  const script = `
    cat() {
      if [[ $1 == /proc/sys/kernel/random/boot_id ]]; then printf '%s\\n' '${bootId}';
      else printf '%s (fake shell) S 1 %s %s ${Array(15).fill(0).join(' ')} 400\\n' "$owner" "$owner" "$owner"; fi
    }
    readlink() { printf '%s\\n' '${identity.command}'; }
    kill() { printf '%s\\n' "$*" >> ${shellQuote(signalFile)}; }
    stat() { echo 100; }
    date() { echo 131; }
    ${REMOTE_LEASE_WRAPPER}
  `;
  const proc = spawn('/bin/bash', ['-c', script, 'fixture', identity.token, '/bin/bash', '-c', 'read -r ignored'],
    { env: { ...process.env, TMPDIR: dir }, stdio: ['pipe', 'ignore', 'pipe'] });
  const exited = once(proc, 'close');
  let stderr = '';
  proc.stderr.on('data', (chunk) => { stderr += chunk; });
  try {
    await until(() => fs.existsSync(signalFile) && stderr.includes('TEHARNESS_REMOTE_LEASE_EXPIRED='));
    assert.equal(proc.stdin.writableEnded, false);
    assert.ok(fs.readFileSync(signalFile, 'utf8').includes(`-KILL -- -${proc.pid}`));
    assert.match(stderr, new RegExp(`TEHARNESS_REMOTE_LEASE_EXPIRED=${identity.token}`));
  } finally {
    proc.stdin.end();
    await exited;
  }
});

async function harness(t, initialTarget = null, retained = null) {
  const dir = retained?.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-p3-hub-'));
  const computers = retained?.computers || new Map();
  const calls = [];
  let currentResources = retained?.resources || healthy;
  let clockOffset = 0;
  const hub = createHarnessServer({
    stateDir: dir, host: '127.0.0.1', port: 0, execMode: 'live-cli',
    attachConnectors: true,
    localLlmUrl: 'http://127.0.0.1:1', sshCommand: 'fixture-ssh',
    detectCliOnPath: () => ({ installed: true }),
    readResources: () => currentResources,
    resourceNow: () => Date.now() + clockOffset,
    resourceCheckIntervalMs: 35, remoteProbeIntervalMs: 65,
    runImpl: async (cmd, args) => {
      assert.equal(cmd, 'fixture-ssh');
      assert.ok(args.includes('ServerAliveInterval=15'));
      assert.ok(args.includes('StrictHostKeyChecking=yes'));
      const target = args.at(-3);
      const comp = computers.get(target);
      const script = args.at(-1);
      if (script.includes('teharness-stop=')) {
        calls.push({ type: 'stop', target, script });
        comp?.onStop?.();
        if (comp?.stopGate) await comp.stopGate;
        return comp?.reachable && success(`teharness-stop=${comp.stop || 'clean'}\n`) || failure;
      }
      calls.push({ type: 'probe', target });
      if (!comp?.reachable) return failure;
      const r = comp.resources || healthy;
      return success([PROBE_SENTINEL, 'home=/fixture', 'cli=claude', 'folder=yes',
        `memAvailableKiB=${r.availableBytes / 1024}`, `memTotalKiB=${r.totalBytes / 1024}`,
        `load1m=${r.load1m}`, `cores=${r.cores}`,
        ...(r.cpuBusyPercent == null ? [] : [`cpuBusyPercent=${r.cpuBusyPercent}`]), `end=${PROBE_SENTINEL}`].join('\n'));
    },
    spawnImpl(cmd, args) {
      assert.ok(['claude', 'fixture-ssh'].includes(cmd));
      const remote = cmd === 'fixture-ssh';
      const target = remote ? args.at(-3) : 'local';
      // The simulated SSH process has no local PID. Only the remote lease uses the synthetic ID.
      const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(),
        stderr: new PassThrough(), exitCode: null, killed: false });
      proc.kill = () => {
        if (proc.exitCode !== null) return;
        proc.killed = true;
        proc.exitCode = 0;
        queueMicrotask(() => { proc.emit('exit', 0); proc.emit('close', 0); });
      };
      const run = { type: 'launch', target, proc, remotePid: 910000 + calls.length, messages: [] };
      calls.push(run);
      if (remote) {
        assert.ok(args.includes('ServerAliveCountMax=4'));
        const token = /teharness-lease '([a-f0-9]{32})'/.exec(args.at(-1))[1];
        const receipt = `TEHARNESS_REMOTE_ID=${token}\t${run.remotePid}\t400\t${bootId}\t/usr/bin/bash\n`;
        queueMicrotask(() => {
          proc.stderr.write(receipt.slice(0, 28));
          proc.stderr.write(receipt.slice(28));
        });
      }
      const send = (frame) => proc.stdout.write(JSON.stringify(frame) + '\n');
      proc.stdin.on('data', (data) => {
        const line = String(data).trim();
        if (line === REMOTE_HEARTBEAT) {
          run.heartbeat = true;
          return;
        }
        run.messages.push(JSON.parse(line).message.content[0].text);
        send({ type: 'system', subtype: 'init', session_id: `session-${target}` });
        send({ type: 'assistant', message: { content: [{ type: 'text', text: `partial from ${target}` }] } });
      });
      run.drop = () => { proc.exitCode = 255; proc.emit('close', 255); };
      run.limit = () => send({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'weekly' } });
      run.finish = () => send({ type: 'result', is_error: false, result: 'finished' });
      return proc;
    },
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await hub.close();
  };
  t.after(async () => {
    try { await close(); } finally { if (!retained) fs.rmSync(dir, { recursive: true, force: true }); }
  });
  if (initialTarget) {
    computers.set(initialTarget, { reachable: true });
    assert.equal(hub.computersStore.upsert({ name: initialTarget, sshTarget: initialTarget }).ok, true);
  }
  const { url } = await hub.listen();
  async function request(endpoint, body, status = 200, method = 'POST') {
    const res = await fetch(url + endpoint, body === undefined ? {} : {
      method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const json = await res.json();
    assert.equal(res.status, status, JSON.stringify(json).slice(0, 400));
    return json;
  }
  const add = async (target) => {
    const comp = { reachable: true };
    computers.set(target, comp);
    const result = await request('/api/computers', { action: 'upsert', name: target, sshTarget: target, probe: true });
    const {defaultWorkspaceId, workspaces} = await request('/api/workspaces');
    const workspace = workspaces.find(row => row.id === defaultWorkspaceId);
    await request('/api/workspaces/' + defaultWorkspaceId, {
      allowedWorkerComputers: [...new Set([...workspace.allowedWorkerComputers, result.computer.id])],
    }, 200, 'PATCH');
    return { id: result.computer.id, comp };
  };
  const state = () => request('/api/state');
  const lead = async () => {
    const { lead } = await request('/api/leads', { name: 'Package 3 fixture', provider: 'claude', mode: 'READ', workspace: dir }, 201);
    return lead.id;
  };
  return { calls, request, state, lead, add, close, dir, computers, store: hub.store, launches: () => calls.filter((item) => item.type === 'launch'),
    resources(next) { currentResources = next; }, advance(ms) { clockOffset = ms; } };
}

test('HTTP launch guard queues lead and worker, then drains both through the shared slot', async (t) => {
  const h = await harness(t);
  const id = await h.lead();
  assert.equal((await h.request('/api/settings')).maxConcurrentClis, 8);
  assert.equal((await h.request('/api/settings')).remoteFallbackSec, 600);
  assert.equal((await h.request('/api/settings')).maxLoadPerCore, 1.5);
  await h.request('/api/settings', { maxLoadPerCore: -1, maxConcurrentClis: 3 }, 400);
  assert.equal((await h.request('/api/settings')).maxConcurrentClis, 8);
  await h.request('/api/settings', { maxLoadPerCore: 2 });
  assert.equal((await h.request('/api/settings')).maxLoadPerCore, 2);
  await h.request('/api/settings', { maxConcurrentClis: 0 }, 400);
  await h.request('/api/settings', { maxConcurrentClis: 1 });
  h.resources({ ...healthy, availableBytes: GiB });
  const reply = await h.request(`/api/leads/${id}/message`, { text: 'queued lead request' }, 202);
  assert.equal(reply.statusLine, 'Waiting for memory on This computer');
  const queued = await h.request(`/api/leads/${id}/dispatch-worker`, { objective: 'queued worker', folder: h.dir, mode: 'READ' }, 202);
  assert.equal(queued.worker.statusLine, 'Waiting for memory on This computer');
  assert.equal(h.launches().length, 0);
  const waiting = await h.state();
  const name = waiting.leads.find(lead => lead.id === id).name;
  const scope = { workspaceId: waiting.leads.find(lead => lead.id === id).workspaceId, computerId: 'local' };
  assert.equal(waiting.launchStatus.used, 0);
  assert.equal(waiting.launchStatus.limit, 1);
  assert.deepEqual(waiting.launchStatus.waits, [
    { leadId: id, name, reason: reply.statusLine, ...scope },
    { leadId: id, workerId: queued.worker.id, name: queued.worker.name, reason: queued.worker.statusLine, ...scope },
  ]);
  const durable = JSON.parse(fs.readFileSync(path.join(h.dir, 'harness-state.json'), 'utf8')).leads.find((lead) => lead.id === id);
  assert.equal(durable.queue.length, 1);
  assert.equal(durable.workers.find(({ id }) => id === queued.worker.id).restartDispatch.pending, true);
  h.resources(healthy);
  await until(() => h.launches()[0]?.messages.length);
  assert.equal(h.launches().length, 1);
  const active = (await h.state()).launchStatus;
  assert.equal(active.used, 1);
  assert.ok(active.waits.every(wait => wait.workerId === queued.worker.id));
  assert.deepEqual(h.launches()[0].messages, [leadPrefix + 'queued lead request']);
  h.launches()[0].finish();
  await until(() => h.launches()[1]?.messages.length);
  assert.deepEqual(h.launches()[1].messages, ['queued worker']);
  h.launches()[1].finish();
  await until(async () => (await h.state()).leads.find((lead) => lead.id === id).workers.find((w) => w.id === queued.worker.id).status === 'done');
  const continuation = await until(() => h.launches()[2]?.messages.length && h.launches()[2]);
  assert.match(continuation.messages[0], /Worker .*finished:/);
  assert.equal((await h.state()).launchStatus.used, 1);
  continuation.finish();
  const released = await until(async () => {
    const launch = (await h.state()).launchStatus;
    return launch.used === 0 && launch;
  });
  assert.deepEqual(released.waits, []);
  assert.deepEqual(released.slots, []);
  assert.equal(released.limit, 1);
});

test('saved CPU limit queues a lead across restart and wakes its original request at the limit', async (t) => {
  const h = await harness(t);
  const id = await h.lead();
  const route = `/api/leads/${id}`;
  const busy = { ...healthy, cpuBusyPercent: 87.5 };
  h.resources(busy);
  const defaults = await h.request('/api/settings');
  assert.equal(defaults.currentCpuPercent, 87.5);
  assert.equal(defaults.maxCpuPercent, 100);
  assert.equal(defaults.settings.currentCpuPercent, 87.5);
  for (const value of [0, 101, 70.5, null, '70']) {
    assert.equal((await h.request('/api/settings', { maxCpuPercent: value, maxConcurrentClis: 1 }, 400)).error,
      'invalid_resource_setting');
  }
  assert.equal((await h.request('/api/settings')).maxConcurrentClis, 8);
  await h.request('/api/settings', { maxCpuPercent: 70 });
  const waiting = await h.request(route + '/message', { text: 'resume at the CPU limit' }, 202);
  assert.match(waiting.statusLine, /This computer.*70%.*87.5%/);
  assert.equal(h.launches().length, 0);
  await h.close();
  const restored = await harness(t, null, { ...h, resources: busy });
  try {
    assert.equal((await restored.request('/api/settings')).maxCpuPercent, 70);
    assert.equal((await restored.request(route + '/queue')).items[0].id, waiting.queueId);
    restored.resources(healthy);
    await until(async () => (await restored.request(route + '/queue')).items[0]?.statusLine?.includes('CPU usage reading'));
    assert.equal((await restored.request('/api/settings')).currentCpuPercent, null);
    assert.equal(restored.launches().length, 0);
    restored.resources({ ...healthy, cpuBusyPercent: 70 });
    const run = await until(() => restored.launches()[0]?.messages.length && restored.launches()[0]);
    assert.equal(run.messages[0], leadPrefix + 'resume at the CPU limit');
    run.finish();
    await until(async () => (await restored.state()).leads.find(lead => lead.id === id)?.status === 'ready');
    assert.equal(restored.launches().length, 1);
  } finally {
    await restored.close();
  }
});

test('local and SSH workers queue independently on target CPU and run once after headroom or a setting change', async (t) => {
  const h = await harness(t);
  const id = await h.lead();
  const route = `/api/leads/${id}/dispatch-worker`;
  const { id: box, comp } = await h.add('cpu-box');
  comp.resources = { ...healthy, cpuBusyPercent: 90 };
  h.resources({ ...healthy, cpuBusyPercent: 81 });
  // Independent queues: automatic compute management off, so the local waiter stays on this computer
  // (with it on, a waiting local worker may spill to an idle peer; test_issue_14 covers that).
  await h.request('/api/settings', { fleetMode: 'normal', automaticComputeManagement: false, maxCpuPercent: 75 });
  const local = await h.request(route, { computerId: 'local', objective: 'local CPU waiter', folder: h.dir, mode: 'READ' }, 202);
  assert.match(local.worker.statusLine, /This computer.*75%.*81%/);
  const remote = await h.request(route,
    { computerId: box, provider: 'claude', objective: 'remote CPU waiter', folder: '~/repo', mode: 'READ' }, 202);
  assert.match(remote.worker.statusLine, /cpu-box.*75%.*90%/);
  assert.equal(h.launches().length, 0);
  comp.resources = { ...healthy, cpuBusyPercent: 75 };
  const first = await until(() => h.launches()[0]?.messages.length && h.launches()[0]);
  assert.equal(first.target, 'cpu-box');
  await h.request('/api/settings', { maxCpuPercent: 82 });
  const second = await until(() => h.launches()[1]?.messages.length && h.launches()[1]);
  assert.equal(second.target, 'local');
  await h.request('/api/settings', { maxCpuPercent: 1 });
  assert.equal(first.proc.killed, false);
  assert.equal(second.proc.killed, false);
  first.finish();
  second.finish();
  await until(async () => (await h.state()).leads.find(lead => lead.id === id)?.workers
    .filter(w => w.id === remote.worker.id || w.id === local.worker.id).every(w => w.status === 'done'));
  assert.equal(h.launches().length, 2);
});

test('workspace and computer launch limits govern target CPU and scoped slots across restart', async t => {
  const h = await harness(t);
  const leadA = await h.lead();
  const { defaultWorkspaceId: alpha } = await h.state();
  const { id: box, comp } = await h.add('scoped-host');
  await h.request('/api/workspaces', {
    action: 'upsert', id: 'ws-beta', name: 'Beta', computerId: 'local',
    path: h.dir, computers: [{ computerId: 'local', allowWorkers: true }, { computerId: box, allowWorkers: true }],
  });
  const { lead: leadB } = await h.request('/api/leads', {
    name: 'Beta fixture', provider: 'claude', mode: 'READ', workspace: h.dir, workspaceId: 'ws-beta',
  }, 201);
  const profile = (workspaceId, computerId) => '/api/launch-limits?' + new URLSearchParams({ workspaceId, computerId });
  const workspace = profile(alpha, '');
  const computer = profile('', box);
  const pair = profile(alpha, box);
  await h.request(profile('unknown', box), { maxCpuPercent: 25 }, 404);
  await h.request(profile(alpha, 'unknown'), { maxCpuPercent: 25 }, 404);
  await h.request(pair, { maxCpuPercent: 30, maxConcurrentClis: -1 }, 400);
  assert.deepEqual((await h.request(pair)).overrides, {});
  await h.request(workspace, { maxCpuPercent: 60, maxLoadPerCore: 2 });
  await h.request(computer, { maxCpuPercent: 75, maxConcurrentClis: 2 });
  await h.request(pair, { maxCpuPercent: 50, maxConcurrentClis: 1 });
  const configured = await h.request(pair);
  assert.equal(configured.inherited.maxCpuPercent, 75);
  assert.equal(configured.limits.maxLoadPerCore, 2);
  assert.equal((await h.request(profile('ws-beta', box))).limits.maxCpuPercent, 75);
  assert.equal((await h.request(profile(alpha, 'local'))).limits.maxCpuPercent, 60);

  comp.resources = { ...healthy, cpuBusyPercent: 65 };
  h.resources({ ...healthy, cpuBusyPercent: 45 });
  await until(async () => (await h.state()).launchStatus.computers.find(c => c.id === box)?.cpuPercent === 65);
  // The System view reads the scheduler's own check for each scope: the Alpha pair limit (50%) holds launches at 65%;
  // the computer limit (75%) alone and the Beta workspace do not.
  const target = (await h.state()).launchStatus.computers.find(c => c.id === box);
  assert.equal(target.route, 'SSH');
  assert.equal(target.admission[alpha].ok, false);
  assert.equal(target.admission[alpha].code, 'cpu');
  assert.match(target.admission[alpha].message, /^Waiting for CPU usage on scoped-host to reach 50% or lower \(currently 65%\)$/);
  assert.deepEqual(target.admission[''], { ok: true });
  assert.deepEqual(target.admission['ws-beta'], { ok: true });
  const dispatch = (id, target, task, status) => h.request(`/api/leads/${id}/dispatch-worker`, {
    objective: task, computerId: target, provider: 'claude', mode: 'READ', folder: target === box ? '~/repo' : h.dir,
  }, status);
  const waiting = await dispatch(leadA, box, 'Alpha remote waits', 202);
  assert.match(waiting.worker.statusLine, /scoped-host.*50%.*65%/);
  await dispatch(leadB.id, box, 'Beta remote runs', 201);
  const lead = await h.request(`/api/leads/${leadA}/message`, { text: 'Alpha local runs' });
  assert.equal(lead.ok, true);
  await until(() => h.launches().length === 2 && h.launches().every(run => run.messages.length));
  assert.deepEqual(h.launches().map(run => run.target).sort(), ['local', 'scoped-host']);
  for (const run of h.launches()) run.finish();
  const betaContinuation = await until(() => h.launches()[2]?.messages.length && h.launches()[2]);
  assert.equal(betaContinuation.target, 'local');
  assert.match(betaContinuation.messages[0], /Worker .*finished:/);
  betaContinuation.finish();
  await until(async () => (await h.state()).launchStatus.used === 0);
  await h.close();

  const restored = await harness(t, null, { ...h, resources: { ...healthy, cpuBusyPercent: 45 } });
  try {
    assert.deepEqual((await restored.request(pair)).overrides, { maxCpuPercent: 50, maxConcurrentClis: 1 });
    assert.equal((await restored.request('/api/settings')).maxCpuPercent, 100);
    assert.equal(restored.launches().length, 0);
    await restored.request(pair, { maxCpuPercent: null });
    const resumed = await until(() => restored.launches()[0]?.messages.length && restored.launches()[0]);
    assert.equal(resumed.target, 'scoped-host');
    const second = await restored.request(`/api/leads/${leadA}/dispatch-worker`, {
      objective: 'Wait for Alpha remote slot', computerId: box, provider: 'claude', folder: '~/repo', mode: 'READ',
    }, 202);
    assert.match(second.worker.statusLine, /CLI slot in .*scoped-host.*1\/1/);
    assert.equal((await restored.request(pair)).limits.maxCpuPercent, 75);
    resumed.finish();
    const next = await until(() => restored.launches().find(run => run.messages.includes('Wait for Alpha remote slot')));
    assert.equal(next.target, 'scoped-host');
    next.finish();
  } finally {
    await restored.close();
  }
});

test('two low-memory samples stop only the newest independent worker and retry it once after recovery', async (t) => {
  const h = await harness(t);
  await h.request('/api/settings', { fleetMode: 'normal' });
  const id = await h.lead();
  await h.request(`/api/leads/${id}/message`, { text: 'active lead' });
  const older = await h.request(`/api/leads/${id}/dispatch-worker`, { objective: 'older worker', folder: h.dir, mode: 'READ' }, 201);
  const newer = await h.request(`/api/leads/${id}/dispatch-worker`, { objective: 'newer worker', folder: h.dir, mode: 'READ' }, 201);
  await until(() => h.launches().length === 3 && h.launches()[2].messages.length);
  h.resources(critical);
  await until(async () => (await h.state()).leads.find((lead) => lead.id === id)
    .workers.find((w) => w.id === newer.worker.id).status === 'resource-paused');
  assert.equal(h.launches()[0].proc.killed, false);
  assert.equal(h.launches()[1].proc.killed, false);
  assert.equal(h.launches()[2].proc.killed, true);
  assert.ok((await h.state()).board.some(({ text }) => text.includes('memory stayed below 3%')));
  h.resources(healthy);
  await until(() => h.launches()[3]?.messages.length);
  assert.match(h.launches()[3].messages[0], /newer worker$/);
  h.launches()[3].finish();
  await sleep(100);
  const lead = (await h.state()).leads.find((lead) => lead.id === id);
  assert.equal(lead.workers.find((w) => w.id === older.worker.id).status, 'running');
  assert.equal(lead.workers.filter((w) => w.resumedFromWorkerId === newer.worker.id).length, 1);
});

test('fake SSH drop preserves partial output and retries only after the returning lease is verified stopped', async (t) => {
  const h = await harness(t);
  const { id: machine, comp } = await h.add('buildbox');
  const id = await h.lead();
  const original = await h.request(`/api/leads/${id}/dispatch-worker`,
    { objective: 'remote objective', provider: 'claude', computerId: machine, folder: '~/repo', mode: 'READ' }, 201);
  await until(() => h.launches()[0]?.messages.length);
  const first = h.launches()[0];
  assert.equal(first.heartbeat, true);
  first.limit();
  comp.reachable = false;
  first.drop();
  const lost = await until(async () => (await h.state()).leads.find((lead) => lead.id === id)
    .workers.find((worker) => worker.id === original.worker.id && worker.status === 'connection-lost'));
  assert.equal(lost.output, 'partial from buildbox');
  assert.match(lost.statusLine, /Will retry when buildbox is back/);
  assert.ok((await h.state()).board.some(({ text }) => text.includes('Connection lost on buildbox')));
  await until(async () => (await h.state()).computers.find((item) => item.id === machine)?.probe?.reachable === false);
  assert.equal(h.calls.filter((c) => c.type === 'stop').length, 0);
  assert.equal(h.launches().length, 1);
  comp.stop = 'not-ours';
  comp.reachable = true;
  await until(async () => (await h.state()).leads.find((lead) => lead.id === id)
    .workers.find((worker) => worker.id === original.worker.id)?.remoteStop?.result === 'not-ours');
  assert.equal(h.launches().length, 1);
  comp.stop = 'clean';
  await until(() => h.launches()[1]?.messages.length);
  const second = h.launches()[1];
  assert.equal(second.target, 'buildbox');
  assert.match(second.messages[0], /Check the current state of the folder first/);
  assert.ok(second.messages[0].endsWith('remote objective'));
  const stop = h.calls.find((c) => c.type === 'stop');
  assert.ok(h.calls.indexOf(stop) < h.calls.indexOf(second));
  assert.ok(stop.script.includes(`teharness-stop '${first.remotePid}' '400'`));
  second.drop();
  await sleep(220);
  assert.equal(h.launches().filter((launch) => launch.target === 'buildbox').length, 2);
});

test('explicit remote stop is saved before cleanup and keeps one cleanup owner through a probe', async (t) => {
  const h = await harness(t);
  const { id: machine, comp } = await h.add('stop-box');
  const id = await h.lead();
  const { worker } = await h.request('/api/leads/' + id + '/dispatch-worker',
    { objective: 'stop this worker', provider: 'claude', computerId: machine, folder: '~/repo', mode: 'READ' }, 201);
  const launches = () => h.launches().filter((run) => run.target === 'stop-box');
  await until(() => launches()[0]?.messages.length);
  const stateFile = path.join(h.dir, 'harness-state.json');
  const stopPath = '/api/leads/' + id + '/workers/' + worker.id + '/stop';
  function savedWorker() {
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    return state.leads.find((lead) => lead.id === id).workers.find((row) => row.id === worker.id);
  }
  const stops = () => h.calls.filter((c) => c.type === 'stop' && c.target === 'stop-box');
  const rename = fs.renameSync;
  let refused = 0;
  fs.renameSync = (from, to) => {
    if (matchesStateFile(to, stateFile)) {
      refused++;
      throw Object.assign(new Error('Fixture stop write failed'), { code: 'EIO' });
    }
    return rename(from, to);
  };
  try {
    const result = await h.request(stopPath, {}, 503);
    assert.equal(result.error, 'worker_stop_not_saved');
  } finally {
    fs.renameSync = rename;
  }
  assert.equal(refused, 1);
  assert.equal(stops().length, 0);
  assert.equal(savedWorker().status, 'running');
  assert.ok(savedWorker().restartDispatch);
  assert.equal((await h.state()).leads.find((lead) => lead.id === id).workers.find((row) => row.id === worker.id).status, 'running');

  let atCleanup;
  comp.onStop = () => { atCleanup ??= savedWorker(); };
  let release;
  comp.stopGate = new Promise((resolve) => { release = resolve; });
  // A slow buffered save must not leave a restartable worker on disk once cleanup begins.
  await h.store.flush();
  const enqueue = h.store.enqueueSave;
  let resumeWrites;
  const heldWrites = new Promise((resolve) => { resumeWrites = resolve; });
  const delayed = t.mock.method(h.store, 'enqueueSave', async (state) => {
    await heldWrites;
    return enqueue(state);
  });
  const stopping = h.request(stopPath, {});
  const probes = () => h.calls.filter((c) => c.type === 'probe' && c.target === 'stop-box');
  try {
    await until(() => stops().length);
    assert.equal(atCleanup.status, 'stopped');
    assert.equal(atCleanup.restartDispatch, undefined);
    assert.ok(atCleanup.remoteRecovery.identity);
    const count = probes().length;
    await until(() => probes().length > count + 1);
    const saved = savedWorker();
    assert.equal(saved.status, 'stopped');
    assert.equal(saved.restartDispatch, undefined);
    assert.ok(saved.remoteRecovery.identity);
    assert.equal(stops().length, 1);
  } finally {
    delayed.mock.restore();
    resumeWrites();
    release();
    const result = await stopping;
    assert.equal(result.remoteStop.result, 'clean');
  }
  assert.equal(launches().length, 1);
});

test('a failed local worker Stop write still closes its driver and retry persists without another launch', async (t) => {
  const h = await harness(t);
  const id = await h.lead();
  const { worker } = await h.request('/api/leads/' + id + '/dispatch-worker',
    { objective: 'stop across a failed save', provider: 'claude', computerId: 'local', folder: h.dir, mode: 'READ' }, 201);
  await until(() => h.launches()[0]?.messages.length);
  await h.store.flush();
  const stop = '/api/leads/' + id + '/workers/' + worker.id + '/stop';
  const file = path.join(h.dir, 'harness-state.json');
  const saved = () => JSON.parse(fs.readFileSync(file, 'utf8')).leads.find((lead) => lead.id === id)
    .workers.find((item) => item.id === worker.id);
  assert.equal(saved().status, 'running');
  const rename = fs.renameSync;
  let rejectedWrites = 0;
  const failing = t.mock.method(fs, 'renameSync', (from, to) => {
    if (matchesStateFile(to, file)) {
      rejectedWrites++;
      throw Object.assign(new Error('State volume unavailable'), { code: 'EIO' });
    }
    return rename(from, to);
  });
  try {
    const reply = await h.request(stop, {}, 503);
    assert.ok(rejectedWrites > 0);
    assert.equal(reply.error, 'worker_stop_not_saved');
    assert.equal(reply.worker.status, 'stopped');
    assert.equal(h.launches()[0].proc.killed, true);
    assert.equal(saved().status, 'running');
  } finally {
    failing.mock.restore();
  }
  await h.request(stop, {});
  assert.equal(saved().status, 'stopped');
  assert.equal(saved().restartDispatch, undefined);
  assert.equal(h.launches().length, 1);
});

test('long outage falls back once to an explicitly allowed machine while retaining original cleanup', async (t) => {
  const h = await harness(t);
  const original = await h.add('original');
  await h.add('unlisted');
  const alternate = await h.add('alternate');
  const id = await h.lead();
  const lead = (await h.state()).leads.find((lead) => lead.id === id);
  await h.request(`/api/workspaces/${lead.workspaceId}`, { allowedWorkerComputers: [original.id, alternate.id, 'local'] }, 200, 'PATCH');
  await h.request('/api/settings', { remoteFallbackSec: 60 });
  const initial = await h.request(`/api/leads/${id}/dispatch-worker`,
    { objective: 'move after outage', provider: 'claude', computerId: original.id, folder: '~/repo', mode: 'READ' }, 201);
  await until(() => h.launches()[0]?.messages.length);
  original.comp.reachable = false;
  h.launches()[0].drop();
  await until(async () => (await h.state()).computers.find((item) => item.id === original.id)?.probe?.reachable === false);
  h.advance(59_000);
  await sleep(90);
  assert.equal(h.launches().length, 1);
  h.advance(61_000);
  await until(() => h.launches()[1]?.messages.length);
  assert.equal(h.launches()[1].target, 'alternate');
  original.comp.reachable = true;
  await until(async () => (await h.state()).leads.find((lead) => lead.id === id)
    .workers.find((worker) => worker.id === initial.worker.id)?.remoteStop?.result === 'clean');
  assert.equal(h.launches().length, 2);
  assert.ok(h.calls.some((c) => c.type === 'stop' && c.target === 'original'));
});

test('startup measures saved machines and remote worker admission waits for their own memory', async (t) => {
  const h = await harness(t, 'saved-box');
  await until(() => h.calls.some((call) => call.type === 'probe' && call.target === 'saved-box'));
  const { id: machine, comp } = await h.add('memory-box');
  const id = await h.lead();
  comp.resources = { ...healthy, availableBytes: GiB };
  const waiting = await h.request(`/api/leads/${id}/dispatch-worker`,
    { computerId: machine, provider: 'claude', objective: 'wait remotely', folder: '~/repo', mode: 'READ' }, 202);
  assert.equal(waiting.worker.statusLine, 'Waiting for memory on memory-box');
  assert.equal(h.launches().length, 0);
  comp.resources = healthy;
  await until(() => h.launches()[0]?.messages.length);
  h.launches()[0].finish();
  await until(async () => (await h.state()).leads.find((lead) => lead.id === id)
    .workers.find((worker) => worker.id === waiting.worker.id)?.status === 'done');
});


test('a persisted delegated remote worker recovers under the same id and returns one result', async (t) => {
  const h = await harness(t);
  const original = await h.add('retained-original');
  const alt = await h.add('retained-alternate');
  const id = await h.lead();
  const lead = (await h.state()).leads.find((entry) => entry.id === id);
  await h.request(`/api/workspaces/${lead.workspaceId}`, { allowedWorkerComputers: [original.id, alt.id, 'local'] }, 200, 'PATCH');
  await h.request('/api/settings', { remoteFallbackSec: 60 });
  const { worker } = await h.request(`/api/leads/${id}/dispatch-worker`,
    { computerId: original.id, provider: 'claude', objective: 'Retained delegated remote objective', folder: '~/repo', mode: 'READ' }, 201);
  await until(() => h.launches()[0]?.messages.length);
  original.comp.reachable = false;
  h.launches()[0].drop();
  await until(async () => (await h.state()).leads.find((entry) => entry.id === id)
    .workers.find((entry) => entry.id === worker.id && entry.status === 'connection-lost'));
  await h.close();
  const file = path.join(h.dir, 'harness-state.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  const record = saved.leads.find((entry) => entry.id === id).workers.find((entry) => entry.id === worker.id);
  // The public scoped worker command can launch locally. Seed a retained remote
  // delegated dispatch to qualify the common recovery path without changing it.
  Object.assign(record, { dispatchSource: 'lead', parentReplyId: 'fixture-parent-reply' });
  fs.writeFileSync(file, JSON.stringify(saved));
  const next = await harness(t, null, h);
  try {
    next.advance(61_000);
    const replacement = await until(() => next.launches().find((launch) => launch.target === 'retained-alternate' && launch.messages.length));
    let current = (await next.state()).leads.find((entry) => entry.id === id).workers.find((entry) => entry.id === worker.id);
    assert.equal(current.parentReplyId, 'fixture-parent-reply');
    assert.equal(current.previousAttemptOutput, 'partial from retained-original');
    assert.equal(current.remoteStopPending, true);
    original.comp.reachable = true;
    current = await until(async () => (await next.state()).leads.find((entry) => entry.id === id)
      .workers.find((entry) => entry.id === worker.id && entry.remoteStop?.result === 'clean' && !entry.remoteStopPending));
    assert.equal(current.status, 'running');
    replacement.finish();
    await until(() => next.launches().find((launch) => launch.target === 'local' && launch.messages[0]?.includes(worker.id)));
    const recovered = (await next.state()).leads.find((entry) => entry.id === id);
    assert.equal(recovered.messages.filter((msg) => msg.workerResult?.workerId === worker.id).length, 1);
    assert.equal(next.launches().filter((launch) => launch.target === 'retained-alternate').length, 1);
  } finally {
    await next.close();
  }
});


test('a resource-blocked lead queue preserves position and request ids through a hub restart', async (t) => {
  const h = await harness(t);
  const id = await h.lead();
  const low = { ...healthy, availableBytes: GiB };
  h.resources(low);
  const route = `/api/leads/${id}`;
  const one = await h.request(`${route}/message`, { text: 'first resource waiter' }, 202);
  const two = await h.request(`${route}/message`, { text: 'second resource waiter' }, 202);
  assert.equal(one.position, 1);
  assert.equal(two.position, 2);
  await h.close();
  const restored = await harness(t, null, { ...h, resources: low });
  try {
    const { items } = await restored.request(`${route}/queue`);
    assert.deepEqual(items.map(({ id }) => id), [one.queueId, two.queueId]);
    assert.equal(items[0].statusLine, 'Waiting for memory on This computer');
    assert.equal(restored.launches().length, 0);
    restored.resources(healthy);
    const first = await until(() => restored.launches()[0]?.messages.length && restored.launches()[0]);
    assert.equal(first.messages[0], leadPrefix + 'first resource waiter');
    first.finish();
    const second = await until(() => restored.launches()[1]?.messages.length && restored.launches()[1]);
    assert.equal(second.messages[0], leadPrefix + 'second resource waiter');
    second.finish();
    const lead = await until(async () => {
      const current = (await restored.state()).leads.find((lead) => lead.id === id);
      return current.status === 'ready' && current;
    });
    for (const queueId of [one.queueId, two.queueId]) {
      assert.equal(lead.messages.filter((message) => message.queueId === queueId && message.role === 'user').length, 1);
    }
  } finally {
    await restored.close();
  }
});

test('a lost SSH stderr reader cannot prevent lease cleanup', { skip: process.platform !== 'linux' }, () => {
  // Use actual Unix pipes. Node's socket-backed stdio can report EPIPE differently from sshd.
  execFileSync('python3', ['-c', `
import os, signal, subprocess, sys, tempfile
with tempfile.TemporaryDirectory() as tmp:
    proc = subprocess.Popen(['bash', '-c', sys.argv[1], 'fixture', 'a' * 32, 'sleep', '60'],
                            start_new_session=True, stdin=subprocess.PIPE, stderr=subprocess.PIPE,
                            stdout=subprocess.DEVNULL, env=dict(os.environ, TMPDIR=tmp))
    try:
        assert proc.stderr.readline().startswith(b'TEHARNESS_REMOTE_PID=')
        assert proc.stderr.readline().startswith(b'TEHARNESS_REMOTE_ID=')
        proc.stderr.close()
        proc.stdin.close()
        proc.wait(timeout=4)
        assert not os.listdir(tmp), 'remote lease files still present'
    finally:
        if proc.poll() is None:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
`, REMOTE_LEASE_WRAPPER], { timeout: 7000 });
});
