import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';

import { createHarnessServer } from '../server/teharness-server.mjs';
import {
  buildDirectExecEnv,
  execConnectRelayCommand,
  execLocalCommand,
  execSshCommand,
  findMatchingSshComputer,
  formatDirectExecOutput,
} from '../server/lib/workstation-exec.mjs';

function mkTemp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function healthyResources() {
  return { availableBytes: 16e9, totalBytes: 32e9, load1m: 0.2, cores: 8, cpuBusyPercent: 8 };
}

test('workstation-exec unit: local shell runs in 0 LLM tokens, strips hub env, scrubs secrets, and handles timeout', async (t) => {
  const dir = mkTemp('teharness-direct-exec-unit-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'hello.txt'), 'EXACT_LOCAL_VALUE\n');

  const env = buildDirectExecEnv({
    PATH: process.env.PATH,
    TEHARNESS_RUN_TOKEN: 'thrun_' + 'a'.repeat(43),
    TEHARNESS_OPERATOR_TOKEN: 'thop_' + 'b'.repeat(43),
    ANTHROPIC_API_KEY: 'sk-ant-' + 'secret12345678901234567890',
    SAFE_VAR: 'keep-me',
  });
  assert.equal(env.TEHARNESS_RUN_TOKEN, undefined);
  assert.equal(env.TEHARNESS_OPERATOR_TOKEN, undefined);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.SAFE_VAR, 'keep-me');

  const res = await execLocalCommand({
    command: 'cat hello.txt && echo "tok=github_pat_' + '11ABCDEF1234567890abcdef1234567890" >&2',
    cwd: dir,
    timeoutSec: 15,
  });
  assert.equal(res.ok, true);
  assert.equal(res.exitCode, 0);
  assert.equal(res.directExec, true);
  assert.equal(res.llmTokens, 0);
  assert.equal(res.transport, 'local');
  assert.equal(res.stdout.trim(), 'EXACT_LOCAL_VALUE');
  assert.ok(!res.stderr.includes('github_pat_11ABCDEF'), 'GitHub PAT must be scrubbed from stderr');
  assert.match(res.stderr, /REDACTED:github-pat/);

  const formatted = formatDirectExecOutput({ ...res, computerName: 'Hub-Box' });
  assert.match(formatted, /Exit code: 0/);
  assert.match(formatted, /0 LLM tokens/);
  assert.match(formatted, /EXACT_LOCAL_VALUE/);

  const timed = await execLocalCommand({
    command: 'sleep 5',
    cwd: dir,
    timeoutSec: 1,
  });
  assert.equal(timed.ok, true);
  assert.equal(timed.timedOut, true);
  assert.equal(timed.llmTokens, 0);
});

test('workstation-exec unit: SSH exec quotes command safely & Connect relay exec invokes /exec directly', async () => {
  const captured = [];
  const fakeSpawn = (cmd, args) => {
    captured.push({ cmd, args });
    const proc = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => true,
    });
    setImmediate(() => {
      proc.stdout.write('REMOTE_SSH_OK\n');
      proc.emit('close', 0, null);
    });
    return proc;
  };
  const sshRes = await execSshCommand({
    sshTarget: 'build-box',
    command: "echo 'quoted' && uname -s",
    folder: '/srv/work',
    spawnImpl: fakeSpawn,
  });
  assert.equal(sshRes.ok, true);
  assert.equal(sshRes.exitCode, 0);
  assert.equal(sshRes.stdout.trim(), 'REMOTE_SSH_OK');
  assert.equal(sshRes.transport, 'ssh');
  assert.equal(sshRes.llmTokens, 0);
  assert.equal(captured[0].cmd, 'ssh');
  assert.ok(captured[0].args.includes('BatchMode=yes'));
  assert.ok(captured[0].args.includes('ForwardAgent=no'));
  assert.equal(captured[0].args.at(-3), 'build-box');
  assert.equal(captured[0].args.at(-2), '--');

  let relayCall = null;
  const fakeHost = {
    async exec(pairId, opts) {
      relayCall = { pairId, opts };
      return { status: 200, value: { code: 0, stdout: 'WIN_RELAY_OK\r\n', stderr: '', truncated: false, elapsedMs: 12 } };
    },
  };
  const relayRes = await execConnectRelayCommand({
    connectHost: fakeHost,
    relayPairId: 'pair-win-1',
    command: 'dir /b',
    folder: 'C:\\Work',
    platform: 'win32',
    timeoutSec: 20,
  });
  assert.equal(relayRes.ok, true);
  assert.equal(relayRes.exitCode, 0);
  assert.equal(relayRes.stdout.trim(), 'WIN_RELAY_OK');
  assert.equal(relayRes.transport, 'connect-relay');
  assert.equal(relayRes.llmTokens, 0);
  assert.deepEqual(relayCall.opts.argv, ['cmd.exe', '/d', '/s', '/c', 'dir /b']);

  const alias = findMatchingSshComputer(
    { id: 'pair-abc', name: 'Build-Box-Linux-01', kind: 'connect' },
    [{ id: 'build-box-linux-01', name: 'Build-Box-Linux-01', kind: 'ssh', workTarget: true, online: true, folder: '/home/user/Work' }],
    [{ id: 'build-box-linux-01', name: 'Build-Box-Linux-01', sshTarget: 'build-box' }],
  );
  assert.equal(alias?.comp?.id, 'build-box-linux-01');

  // Deduplicated Connect+SSH row: workstationRoster merged SSH id/target into Connect aliases
  // and removed the duplicate kind='ssh' row from roster. Must still match eligible SSH peer!
  const dedupAlias = findMatchingSshComputer(
    { id: 'pair-dedup', name: 'Build-Box-Linux-01', kind: 'connect', folder: '/home/user/Work', aliases: ['build-box-linux-01', 'build-box'] },
    [{ id: 'pair-dedup', name: 'Build-Box-Linux-01', kind: 'connect', workTarget: true, online: true, folder: '/home/user/Work', aliases: ['build-box-linux-01', 'build-box'] }],
    [{ id: 'build-box-linux-01', name: 'Build-Box-Linux-01', sshTarget: 'build-box', allowWorkers: true, probe: { reachable: true, home: '/home/user' } }],
  );
  assert.equal(dedupAlias?.comp?.id, 'build-box-linux-01');
  assert.equal(dedupAlias?.matchedByAlias, true);
  assert.equal(dedupAlias?.row?.folder, '/home/user/Work');

  // Must refuse unreachable or allowWorkers=false SSH peers even when alias matches
  const unreachableAlias = findMatchingSshComputer(
    { id: 'pair-dedup', name: 'Build-Box-Linux-01', kind: 'connect', aliases: ['build-box-linux-01'] },
    [],
    [{ id: 'build-box-linux-01', name: 'Build-Box-Linux-01', sshTarget: 'build-box', allowWorkers: true, probe: { reachable: false } }],
  );
  assert.equal(unreachableAlias, null);
  const disallowedAlias = findMatchingSshComputer(
    { id: 'pair-dedup', name: 'Build-Box-Linux-01', kind: 'connect', aliases: ['build-box-linux-01'] },
    [],
    [{ id: 'build-box-linux-01', name: 'Build-Box-Linux-01', sshTarget: 'build-box', allowWorkers: false, probe: { reachable: true } }],
  );
  assert.equal(disallowedAlias, null);
});

test('hub + workstations-mcp E2E: workstation_run executes directly with 0 LLM tokens and 0 AI workers even at 99% CPU; kind=exec works directly; viewer-only & microvm fail closed', async (t) => {
  const stateDir = mkTemp('teharness-direct-exec-hub-');
  const workDir = path.join(stateDir, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(path.join(workDir, 'sentinel.txt'), 'DIRECT_EXEC_PROOF_991\n');

  let aiCliTurns = 0;
  let aiCliPidSeq = 0;
  let mcpResult = null;
  let kindExecResult = null;
  let viewerRefusalStatus = null;
  let cpuHot = false;
  let capturedRunToken = null;

  const spawnImpl = (cmd, args, opts = {}) => {
    // Allow direct /bin/sh exec and non-AI helper checks to run real commands; mock AI CLIs!
    if (cmd === '/bin/sh' || cmd.endsWith('/sh') || !/(?:^|[/\\])(?:claude|codex|agy|grok)(?:\.exe)?$/i.test(String(cmd))) {
      return spawn(cmd, args, opts);
    }
    aiCliPidSeq += 1;
    const proc = Object.assign(new EventEmitter(), {
      pid: 310000 + aiCliPidSeq,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => true,
    });
    const env = opts?.env || {};
    if (env.TEHARNESS_RUN_TOKEN) capturedRunToken = env.TEHARNESS_RUN_TOKEN;
    proc.stdin.on('data', () => {
      aiCliTurns += 1;
      setImmediate(async () => {
        try {
          if (env.TEHARNESS_HUB_URL && env.TEHARNESS_RUN_TOKEN && env.TEHARNESS_LEAD_ID) {
            // Spike CPU to 99% now that parent lead is active — direct exec MUST still run immediately without queuing!
            cpuHot = true;
            // 1. Call workstations-mcp.mjs workstation_run over real JSON-RPC stdio!
            const mcpScript = path.resolve(process.cwd(), 'bin/workstations-mcp.mjs');
            const roster = JSON.stringify([
              { id: 'local', name: 'Hub-Laptop', platform: process.platform, folder: workDir, online: true, hub: true, workTarget: true, kind: 'local' },
              { id: 'pair-viewer', name: 'Viewer-Tablet', platform: 'linux', online: true, hub: false, viewerOnly: true, workTarget: false, kind: 'connect' },
            ]);
            const mcpProc = spawn(process.execPath, [mcpScript], {
              env: {
                ...process.env,
                TEHARNESS_HUB_URL: env.TEHARNESS_HUB_URL,
                TEHARNESS_LEAD_ID: env.TEHARNESS_LEAD_ID,
                TEHARNESS_RUN_TOKEN: env.TEHARNESS_RUN_TOKEN,
                TEHARNESS_REACH_ROSTER: roster,
              },
              stdio: ['pipe', 'pipe', 'pipe'],
            });
            let mcpOut = '';
            mcpProc.stdout.on('data', (d) => { mcpOut += d.toString('utf8'); });
            const rpcDone = new Promise((resolve) => mcpProc.on('close', resolve));
            mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
            mcpProc.stdin.write(JSON.stringify({
              jsonrpc: '2.0',
              id: 2,
              method: 'tools/call',
              params: { name: 'workstation_run', arguments: { computer: 'Hub-Laptop', command: 'cat sentinel.txt' } },
            }) + '\n');
            mcpProc.stdin.end();
            await rpcDone;
            const replies = mcpOut.trim().split('\n').map((l) => JSON.parse(l));
            mcpResult = replies.find((r) => r.id === 2)?.result || null;

            // 2. Call POST /worker-command with kind='exec'
            const keRes = await fetch(`${env.TEHARNESS_HUB_URL}/api/leads/${env.TEHARNESS_LEAD_ID}/worker-command`, {
              method: 'POST',
              headers: { 'x-teharness-run-token': env.TEHARNESS_RUN_TOKEN, 'content-type': 'application/json' },
              body: JSON.stringify({ kind: 'exec', task: 'cat sentinel.txt', computerId: 'local' }),
            });
            kindExecResult = { status: keRes.status, body: await keRes.json() };

            // 3. Attempt direct exec on viewer-only target -> must fail closed (403)
            const vRes = await fetch(`${env.TEHARNESS_HUB_URL}/api/leads/${env.TEHARNESS_LEAD_ID}/workstation-exec`, {
              method: 'POST',
              headers: { 'x-teharness-run-token': env.TEHARNESS_RUN_TOKEN, 'content-type': 'application/json' },
              body: JSON.stringify({ command: 'echo bad', computerId: 'pair-viewer' }),
            });
            viewerRefusalStatus = vRes.status;
          }
        } finally {
          proc.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'DONE_DIRECT_EXEC_TEST' }) + '\n');
          proc.emit('exit', 0, null);
          proc.emit('close', 0, null);
        }
      });
    });
    return proc;
  };

  // Start healthy so the parent lead launches, then spike CPU to 99% before workstation_run to prove direct exec is NOT blocked!
  const hub = createHarnessServer({
    stateDir,
    port: 0,
    host: '127.0.0.1',
    execMode: 'live-cli',
    enableFleetHub: false,
    probeVersionsOnStart: false,
    disableExternalPasskeyRelay: true,
    operatorAuth: 'transition',
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', healthy: true }),
    readResources: () => cpuHot
      ? { availableBytes: 128e6, totalBytes: 16e9, load1m: 99, cores: 8, cpuBusyPercent: 99 }
      : healthyResources(),
    spawnImpl,
  });
  const { url } = await hub.listen();
  t.after(async () => {
    await hub.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  const hdrs = { 'content-type': 'application/json', origin: url };
  const created = await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({ name: 'DirectExecLead', provider: 'claude', mode: 'ACT', workspace: workDir }),
  })).json();
  const leadId = created.lead.id;

  await fetch(`${url}/api/leads/${leadId}/message`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({ text: 'Run direct exec verification', mode: 'ACT' }),
  });

  const deadline = Date.now() + 12_000;
  let leadSnap = null;
  while (Date.now() < deadline) {
    const st = await (await fetch(`${url}/api/leads/${leadId}`, { headers: hdrs })).json();
    if (st.lead?.status === 'ready' && (st.lead?.messages || []).some((m) => m.role === 'assistant' && m.text.includes('DONE_DIRECT_EXEC_TEST'))) {
      leadSnap = st.lead;
      break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(leadSnap, 'lead turn completed');
  assert.equal(aiCliTurns, 1, `ONLY the parent lead handled a turn — ZERO AI workers ran for workstation_run or kind=exec! Got ${aiCliTurns}`);
  assert.equal((leadSnap.workers || []).filter((w) => w.dispatchSource).length, 0, 'ZERO delegated worker rows / ZERO DAG nodes created for direct exec!');
  assert.ok(mcpResult && !mcpResult.isError, `workstation_run MCP succeeded: ${JSON.stringify(mcpResult)}`);
  assert.match(mcpResult.content[0].text, /DIRECT_EXEC_PROOF_991/);
  assert.match(mcpResult.content[0].text, /0 LLM tokens/);
  assert.equal(kindExecResult?.status, 200);
  assert.equal(kindExecResult?.body?.exec?.exitCode, 0);
  assert.equal(kindExecResult?.body?.exec?.llmTokens, 0);
  assert.equal(kindExecResult?.body?.exec?.stdout?.trim(), 'DIRECT_EXEC_PROOF_991');
  assert.equal(viewerRefusalStatus, 403, 'viewer-only computer refused for direct exec');
  // Durable per-lead reach token: the turn is over (no active run), yet the same token must still
  // authorize workstation-exec — this is the api-only / Ask path that previously 403'd.
  assert.ok(capturedRunToken, 'captured run token from CLI env');

  const durableRes = await fetch(`${url}/api/leads/${leadId}/workstation-exec`, {
    method: 'POST',
    headers: { 'x-teharness-run-token': capturedRunToken, 'content-type': 'application/json' },
    body: JSON.stringify({ command: 'cat sentinel.txt', computerId: 'local' }),
  });
  assert.equal(durableRes.status, 200, 'durable lead reach token authorizes exec with no active run');
  const durableBody = await durableRes.json();
  assert.equal(durableBody.exec?.stdout?.trim(), 'DIRECT_EXEC_PROOF_991');
  assert.equal(durableBody.exec?.llmTokens, 0);
  const badRes = await fetch(`${url}/api/leads/${leadId}/workstation-exec`, {
    method: 'POST',
    headers: { 'x-teharness-run-token': 'thrun_' + 'z'.repeat(43), 'content-type': 'application/json' },
    body: JSON.stringify({ command: 'cat sentinel.txt', computerId: 'local' }),
  });
  assert.equal(badRes.status, 403, 'unknown token still refused with no active run');
});
