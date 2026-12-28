import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test, { after } from 'node:test';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { createCliDriver } from '../server/lib/engine-drivers.mjs';
import {
  REMOTE_HEARTBEAT,
  REMOTE_LEASE_MS,
  REMOTE_LIVE_LEASE_MS,
  REMOTE_LEASE_WRAPPER,
  parseRemoteLease,
} from '../server/lib/remote-lease.mjs';
import { PROBE_SENTINEL, buildRemoteCliCommand, shellQuote } from '../server/lib/remote-shell.mjs';
import { RUN_OUTCOME } from '../server/lib/safety-guard.mjs';
import { isRetryableConnectionLoss } from '../server/lib/subscription-continuation.mjs';

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function temp(prefix = 'teharness-ssh-reconnect-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function until(check, timeoutMs = 5000) {
  const deadline = performance.now() + timeoutMs;
  do {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 10));
  } while (performance.now() < deadline);
  assert.fail('Expected fixture state did not arrive');
}

const bootId = '11111111-1111-4111-8111-111111111111';
const success = (stdout) => ({ outcome: RUN_OUTCOME.SUCCESS, code: 0, stdout, stderr: '', timedOut: false });
const failure = { outcome: RUN_OUTCOME.ERROR, code: 255, stdout: '', stderr: 'ssh: connect failed', timedOut: false };
const healthy = { availableBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, load1m: 0.2, cores: 8, cpuBusyPercent: 5 };

test('isRetryableConnectionLoss classifies transient remote SSH drops and rejects permanent/local errors', () => {
  assert.ok(isRetryableConnectionLoss({ status: 'failed', stopReason: 'connection_lost', text: 'The SSH connection was lost.' }, { isRemote: true }));
  assert.ok(isRetryableConnectionLoss({ code: 'REMOTE_CONNECTION_LOST', message: 'The SSH connection was lost.' }, { isRemote: true }));
  assert.ok(isRetryableConnectionLoss(new Error('kex_exchange_identification: Connection closed by remote host'), { isRemote: true }));
  assert.ok(isRetryableConnectionLoss({ status: 'failed', text: 'Connection reset by peer' }, { isRemote: true }));

  assert.equal(isRetryableConnectionLoss({ status: 'failed', stopReason: 'connection_lost', text: 'The SSH connection was lost.' }, { isRemote: false }), null);
  assert.equal(isRetryableConnectionLoss({ status: 'failed', stopReason: 'connection_lost', text: 'Permission denied (publickey).' }, { isRemote: true }), null);
  assert.equal(isRetryableConnectionLoss({ status: 'failed', text: 'Host key verification failed.' }, { isRemote: true }), null);
  assert.equal(isRetryableConnectionLoss({ status: 'failed', text: 'ssh: Could not resolve hostname badhost: Name or service not known' }, { isRemote: true }), null);
  assert.equal(isRetryableConnectionLoss({ status: 'failed', stopReason: 'connection_lost', limitReached: true, text: 'The SSH connection was lost.' }, { isRemote: true }), null);
  assert.equal(isRetryableConnectionLoss({ status: 'completed', stopReason: 'connection_lost', text: 'ok' }, { isRemote: true }), null);
  assert.equal(isRetryableConnectionLoss({ status: 'refusal', stopReason: 'connection_lost', text: 'refused' }, { isRemote: true }), null);
});

test('buildRemoteCliCommand exports TEHARNESS_REMOTE_LEASE_SEC and REMOTE_LEASE_WRAPPER honors it + NTP backward clock steps', async () => {
  assert.equal(REMOTE_LEASE_MS, 30_000);
  assert.equal(REMOTE_LIVE_LEASE_MS, 90_000);

  const cmd = buildRemoteCliCommand({ cwd: '~/work', command: 'agy', args: ['--print'], leaseSec: 90 });
  assert.ok(cmd.includes('export TEHARNESS_REMOTE_LEASE_SEC=90'));
  assert.match(cmd, /cd -- "\$HOME"\/'work' && exec setsid --wait bash -c /);
  if (process.platform !== 'linux') return;

  // Backward clock step (now < last) must NOT falsely expire the remote lease,
  // and TEHARNESS_REMOTE_LEASE_SEC=90 must prevent expiry at delta=45s (which expired at 30s before).
  const dir = temp('teharness-lease-ntp-');
  const token = 'e'.repeat(32);
  const trace = path.join(dir, 'trace');
  const script = `
    cat() {
      if [[ $1 == /proc/sys/kernel/random/boot_id ]]; then printf '%s\\n' '${bootId}';
      else printf '%s (fake shell) S 1 %s %s ${Array(15).fill(0).join(' ')} 400\\n' "$owner" "$owner" "$owner"; fi
    }
    readlink() { printf '%s\\n' '/usr/bin/bash'; }
    kill() { :; }
    stat() { echo 200; }
    date() {
      local c=0
      [[ -f ${shellQuote(trace)} ]] && c=$(command cat ${shellQuote(trace)})
      c=$((c + 1))
      printf '%s\\n' "$c" > ${shellQuote(trace)}
      if (( c == 1 )); then echo 198
      elif (( c == 2 )); then echo 245
      else echo 291
      fi
    }
    sleep() { command sleep 0.01; }
    ${REMOTE_LEASE_WRAPPER}
  `;
  const proc = spawn('/bin/bash', ['-c', script, 'fixture', token, '/bin/bash', '-c', 'read -r ignored'], {
    env: { ...process.env, TMPDIR: dir, TEHARNESS_REMOTE_LEASE_SEC: '90' },
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  let stderr = '';
  proc.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  try {
    await until(() => stderr.includes(`TEHARNESS_REMOTE_LEASE_EXPIRED=${token}`));
    const ticks = Number(fs.readFileSync(trace, 'utf8').trim());
    assert.ok(ticks >= 3, `expected lease to survive backward clock (198) and 45s delta (245) under 90s lease, expired on tick ${ticks}`);
  } finally {
    proc.stdin.end();
    await once(proc, 'close');
  }
});

test('engine-drivers filters setsid child-exit noise, tags lease_expired, and exports 90s live lease', async () => {
  const proc = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, killed: false, pid: 12345,
    kill() { this.killed = true; this.exitCode = 0; queueMicrotask(() => this.emit('close', 0)); return true; },
  });
  let capturedArgs = null;
  const driver = createCliDriver('antigravity', {
    cwd: '/srv/work',
    mode: 'ACT',
    remote: { sshTarget: 'remote-box', sshCommand: 'fixture-ssh' },
    spawnImpl: (_cmd, args) => { capturedArgs = args; return proc; },
    runImpl: async () => success('teharness-stop=clean\n'),
  });
  const events = [];
  driver.onEvent((ev) => events.push(ev));

  await driver.startThread({});
  const token = /teharness-lease '([a-f0-9]{32})'/.exec(capturedArgs.at(-1))[1];
  assert.ok(capturedArgs.at(-1).includes('export TEHARNESS_REMOTE_LEASE_SEC=90'));

  proc.stderr.write(`TEHARNESS_REMOTE_ID=${token}\t1948380\t400\t${bootId}\t/usr/bin/bash\n`);
  await driver.sendTurn('hello');
  proc.stderr.write(`TEHARNESS_REMOTE_LEASE_EXPIRED=${token}\n`);
  proc.stderr.write(`setsid: child 1948380 did not exit normally: Success\n`);
  proc.exitCode = 1;
  proc.emit('close', 1);

  const ended = events.find((e) => e.type === 'turn_completed');
  assert.ok(ended);
  assert.equal(ended.stopReason, 'connection_lost');
  assert.equal(ended.disconnectCause, 'lease_expired');
  assert.doesNotMatch(ended.text, /setsid: child/i);
  assert.equal(driver.getRemoteIdentity()?.pid, 1948380);
  const stop = await driver.stopRemote();
  assert.equal(stop.result, 'clean');
  await driver.close();
});

async function remoteAgyHub(t, scripts, { stopResults = null, maxConnectionLostRetries = 3, connectionRetryDelaysMs = [15, 25, 35] } = {}) {
  const dir = temp('teharness-remote-agy-hub-');
  const launches = [];
  const stopCalls = [];
  let stopIdx = 0;

  const hub = createHarnessServer({
    port: 0,
    stateDir: dir,
    localLlmUrl: 'http://127.0.0.1:1',
    execMode: 'live-cli',
    sshCommand: 'fixture-ssh',
    maxConnectionLostRetries,
    connectionRetryDelaysMs,
    remoteHeartbeatMs: 5000,
    remoteLeaseMs: 90_000,
    detectCliOnPath: () => ({ installed: true }),
    readResources: () => healthy,
    runImpl: async (cmd, args) => {
      assert.equal(cmd, 'fixture-ssh');
      const script = args.at(-1);
      if (script.includes('teharness-stop=')) {
        const res = stopResults ? (stopResults[Math.min(stopIdx, stopResults.length - 1)]) : 'clean';
        stopIdx += 1;
        stopCalls.push(res);
        if (res === 'could-not-check') return failure;
        return success(`teharness-stop=${res}\n`);
      }
      return success([
        PROBE_SENTINEL, 'home=/srv/work', 'cli=agy', 'cli=claude', 'folder=yes',
        `memAvailableKiB=${healthy.availableBytes / 1024}`, `memTotalKiB=${healthy.totalBytes / 1024}`,
        `load1m=${healthy.load1m}`, `cores=${healthy.cores}`, `cpuBusyPercent=${healthy.cpuBusyPercent}`,
        `end=${PROBE_SENTINEL}`,
      ].join('\n'));
    },
    spawnImpl: (cmd, args) => {
      assert.equal(cmd, 'fixture-ssh');
      const remoteCmd = args.at(-1);
      const token = /teharness-lease '([a-f0-9]{32})'/.exec(remoteCmd)[1];
      const spec = scripts[launches.length] || { mode: 'succeed', response: 'default ok' };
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
      const convMatch = /'--conversation'\s+'([^']+)'/.exec(remoteCmd);
      const conversation = convMatch ? convMatch[1] : (spec.conversation || 'conv-remote-1');
      const launch = { proc, remoteCmd, token, conversation, resumedConversation: convMatch ? convMatch[1] : null, prompts: [] };
      launches.push(launch);

      if (spec.mode === 'drop_before_id') {
        setImmediate(() => {
          proc.stderr.write('ssh: connect to host remote-box: Connection timed out\n');
          proc.exitCode = 255;
          proc.emit('close', 255);
        });
        return proc;
      }

      const remotePid = 1948380 + launches.length;
      setImmediate(() => {
        proc.stderr.write(`TEHARNESS_REMOTE_ID=${token}\t${remotePid}\t400\t${bootId}\t/usr/bin/bash\n`);
      });

      proc.stdin.on('data', (chunk) => {
        for (const raw of String(chunk).split('\n')) {
          const line = raw.trim();
          if (!line || line === REMOTE_HEARTBEAT) continue;
          const msg = JSON.parse(line);
          launch.prompts.push(msg.message.content[0].text);
          const send = (obj) => proc.stdout.write(`${JSON.stringify(obj)}\n`);

          if (spec.mode === 'hang_then_drop') {
            send({ event: 'init', conversation_id: conversation, init: { model: 'gemini-4-neon-xhigh' } });
            send({ event: 'step_update', step_update: { conversation_id: conversation, step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { output: 'ok' } } });
            setTimeout(() => {
              if (proc.exitCode !== null) return;
              proc.stderr.write(`TEHARNESS_REMOTE_LEASE_EXPIRED=${token}\n`);
              proc.stderr.write(`setsid: child ${remotePid} did not exit normally: Success\n`);
              proc.exitCode = 1;
              proc.emit('close', 1);
            }, spec.dropDelayMs ?? 15);
            return;
          }

          send({ event: 'init', conversation_id: conversation, init: { model: 'gemini-4-neon-xhigh' } });
          send({ event: 'step_update', step_update: { conversation_id: conversation, step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { output: 'ok' } } });
          send({ event: 'result', result: { status: 'SUCCESS', response: spec.response || 'Recovered cleanly.', usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0 } } });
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
  const { url } = await hub.listen();
  const call = async (p, body, method) => {
    const res = await fetch(`${url}${p}`, body === undefined
      ? { method: method || 'GET' }
      : { method: method || 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const json = await res.json();
    assert.ok(res.ok, `${p} -> ${res.status}: ${JSON.stringify(json)}`);
    return json;
  };
  const { computer } = await call('/api/computers', { action: 'upsert', name: 'Remote Box', sshTarget: 'remote-box', probe: true });
  const { defaultWorkspaceId, workspaces } = await call('/api/workspaces');
  const workspace = workspaces.find((row) => row.id === defaultWorkspaceId);
  await call(`/api/workspaces/${defaultWorkspaceId}`, {
    allowedWorkerComputers: [...new Set([...(workspace.allowedWorkerComputers || []), computer.id])],
  }, 'PATCH');
  const { lead } = await call('/api/leads', {
    name: 'Remote Lead',
    provider: 'antigravity',
    computerId: computer.id,
    workspace: '/srv/work',
    mode: 'ACT',
  });
  const readLead = async () => (await call('/api/state')).leads.find((item) => item.id === lead.id);
  const send = (text) => call(`/api/leads/${lead.id}/message`, { text, mode: 'ACT' });
  const stopLead = () => call(`/api/leads/${lead.id}/interrupt`, { reason: 'Operator stop' });
  const settled = async (count) => until(async () => {
    const cur = await readLead();
    const replies = cur.messages.filter((m) => m.role === 'assistant' && !m.streaming);
    return !cur.status?.startsWith?.('work') && replies.length >= count && replies.at(-1);
  });
  return { launches, stopCalls, readLead, send, stopLead, settled };
}

test('remote Antigravity SSH lease loss + setsid error auto-reconnects, resumes same conversation, and completes', async (t) => {
  const { launches, stopCalls, readLead, send, settled } = await remoteAgyHub(t, [
    { mode: 'hang_then_drop', conversation: 'conv-remote-42' },
    { mode: 'succeed', response: 'Hillclimb round finished cleanly.' },
  ]);

  await send('continue to hillclimb TEHarness');
  const reply = await settled(1);

  assert.equal(launches.length, 2, 'expected automatic reconnect retry');
  assert.equal(launches[1].resumedConversation, 'conv-remote-42', 'must resume the exact same conversation');
  assert.match(launches[1].prompts[0], /temporary SSH connection drop/i);
  assert.ok(stopCalls.length >= 1, 'must confirm remote lease stopped before retrying');
  assert.notEqual(reply.turnFailed, true, 'recovered turn must not fail');
  assert.match(reply.text, /Hillclimb round finished cleanly\./);
  assert.doesNotMatch(reply.text, /setsid: child/i);
  assert.doesNotMatch(reply.text, /Live CLI \(Antigravity\) failed/);
  assert.equal((await readLead()).cliSession?.threadId, 'conv-remote-42');
});

test('transiently unreachable host during remote-stop confirmation waits and recovers once SSH returns', async (t) => {
  const { launches, stopCalls, send, settled } = await remoteAgyHub(t, [
    { mode: 'hang_then_drop', conversation: 'conv-flap-1' },
    { mode: 'succeed', response: 'Back online and done.' },
  ], { stopResults: ['could-not-check', 'could-not-check', 'clean'] });

  await send('check status');
  const reply = await settled(1);

  assert.equal(launches.length, 2);
  assert.equal(stopCalls.filter((r) => r === 'could-not-check').length, 2);
  assert.equal(stopCalls.at(-1), 'clean');
  assert.equal(launches[1].resumedConversation, 'conv-flap-1');
  assert.notEqual(reply.turnFailed, true);
  assert.match(reply.text, /Back online and done\./);
});

test('launch-stage SSH connect drop (before remote lease ID) retries automatically and succeeds', async (t) => {
  const { launches, send, settled } = await remoteAgyHub(t, [
    { mode: 'drop_before_id' },
    { mode: 'drop_before_id' },
    { mode: 'succeed', conversation: 'conv-fresh-3', response: 'Connected on attempt 3.' },
  ]);

  await send('run fresh check');
  const reply = await settled(1);

  assert.equal(launches.length, 3);
  assert.notEqual(reply.turnFailed, true);
  assert.match(reply.text, /Connected on attempt 3\./);
});

test('exhausted SSH retries fail cleanly without setsid noise and preserve saved cliSession for next turn', async (t) => {
  const { launches, readLead, send, settled } = await remoteAgyHub(t, [
    { mode: 'succeed', conversation: 'conv-keep-me', response: 'Turn 1 complete.' },
    { mode: 'drop_before_id' },
    { mode: 'drop_before_id' },
    { mode: 'drop_before_id' },
    { mode: 'drop_before_id' },
    { mode: 'succeed', response: 'Turn 3 resumed intact.' },
  ], { maxConnectionLostRetries: 3 });

  await send('turn 1');
  await settled(1);
  assert.equal((await readLead()).cliSession?.threadId, 'conv-keep-me');

  await send('turn 2');
  const failedReply = await settled(2);
  assert.equal(launches.length, 5, '1 initial + 3 retries for turn 2');
  assert.equal(failedReply.turnFailed, true);
  assert.doesNotMatch(failedReply.text, /setsid: child/i);
  assert.equal((await readLead()).cliSession?.threadId, 'conv-keep-me', 'SSH drop must NOT wipe saved remote cliSession');

  await send('turn 3');
  const recoveredReply = await settled(3);
  assert.equal(launches[5].resumedConversation, 'conv-keep-me');
  assert.notEqual(recoveredReply.turnFailed, true);
  assert.match(recoveredReply.text, /Turn 3 resumed intact\./);
});

test('operator Stop during reconnect backoff cancels immediately without launching a retry', async (t) => {
  const { launches, send, stopLead, readLead } = await remoteAgyHub(t, [
    { mode: 'hang_then_drop', conversation: 'conv-stop-1', dropDelayMs: 10 },
    { mode: 'succeed', response: 'Should never run.' },
  ], { connectionRetryDelaysMs: [1500, 1500, 1500] });

  await send('long work');
  await until(async () => {
    const cur = await readLead();
    const last = cur.messages.at(-1);
    return last?.statusLine?.includes('reconnecting');
  });
  await stopLead();
  await until(async () => !(await readLead()).status?.startsWith?.('work'));
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(launches.length, 1, 'Stop during reconnect wait must prevent retry launch');
});

test('active /goal on a remote SSH lead stays active (not paused) when an SSH drop auto-recovers', async (t) => {
  const { launches, readLead, send, stopLead } = await remoteAgyHub(t, [
    { mode: 'hang_then_drop', conversation: 'conv-goal-1' },
    { mode: 'succeed', response: 'Cycle 30 completed cleanly.' },
  ]);

  await send('/goal keep hillclimbing TEHarness');
  const reply = await until(async () => {
    const cur = await readLead();
    return cur.messages.find((m) => m.role === 'assistant' && !m.streaming && m.text?.includes('Cycle 30 completed cleanly.'));
  });

  assert.ok(launches.length >= 2, `expected reconnect retry inside active /goal turn, got ${launches.length}`);
  assert.equal(launches[1].resumedConversation, 'conv-goal-1');
  assert.notEqual(reply.turnFailed, true);
  assert.match(reply.text, /Cycle 30 completed cleanly\./);
  const cur = await readLead();
  assert.notEqual(cur.goal?.status, 'paused', 'auto-recovered SSH drop must NOT pause active /goal');
  await send('/goal stop');
  await stopLead();
});
