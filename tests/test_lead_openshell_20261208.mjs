import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  OPENSHELL_DEFAULT_WORKDIR,
  sanitizeSandboxName,
  probeOpenShell,
  ensureLeadOpenShell,
  stopLeadOpenShell,
  buildOpenShellExecArgs,
  normalizeLeadOpenShell,
  parseOpenShellArgs,
} from '../server/lib/lead-openshell.mjs';
import { runTesoloTurn } from '../server/lib/tesolo-agent.mjs';
import { buildDriverLaunchSpec } from '../server/lib/engine-drivers.mjs';
import { localFetch } from './fixture-http.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

test('sanitizeSandboxName enforces [a-z0-9-], no underscores, teh- prefix, uniqueness, and max 19 chars (openshell 0.1.2 limit)', () => {
  assert.equal(sanitizeSandboxName('Lead_Alpha__01'), 'teh-lead-alpha-01');
  assert.equal(sanitizeSandboxName('teh-abc123'), 'teh-abc123');
  assert.equal(sanitizeSandboxName('___'), 'teh-default');
  const longA = sanitizeSandboxName('workspace_alpha_lead_very_long_identifier_001');
  const longB = sanitizeSandboxName('workspace_alpha_lead_very_long_identifier_002');
  assert.ok(longA.length <= 19, `length ${longA.length} > 19`);
  assert.ok(longB.length <= 19, `length ${longB.length} > 19`);
  assert.notEqual(longA, longB, 'long lead IDs with same prefix must not collide');
  assert.match(longA, /^[a-z0-9][a-z0-9-]{0,18}$/);
  assert.ok(!longA.includes('_'));
});

test('probeOpenShell detects connected 0.1.2 gateway, disconnected state, and SSH -n transport', async () => {
  const seen = [];
  const execOk = async (cmd, args) => {
    seen.push({ cmd, args });
    if (args.includes('--version')) return { ok: true, exitCode: 0, stdout: 'openshell 0.1.2\n', stderr: '' };
    return { ok: true, exitCode: 0, stdout: 'Gateway: https://127.0.0.1:17670\nStatus: Connected\n', stderr: '' };
  };
  const res = await probeOpenShell({ execImpl: execOk });
  assert.equal(res.available, true);
  assert.equal(res.connected, true);
  assert.equal(res.version, '0.1.2');
  assert.equal(res.host, 'local');
  assert.equal(seen[0].cmd, 'openshell');

  const remoteSeen = [];
  const resRemote = await probeOpenShell({
    sshTarget: 'user@remote-host.example',
    execImpl: async (cmd, args) => {
      remoteSeen.push({ cmd, args });
      if (args.at(-1).includes('--version')) return { ok: true, exitCode: 0, stdout: 'openshell 0.1.2', stderr: '' };
      return { ok: true, exitCode: 0, stdout: 'Connected', stderr: '' };
    },
  });
  assert.equal(resRemote.available, true);
  assert.equal(remoteSeen[0].cmd, 'ssh');
  assert.ok(remoteSeen[0].args.includes('-n'), 'remote SSH must pass -n to close stdin');

  const resMissing = await probeOpenShell({
    execImpl: async () => ({ ok: false, exitCode: 127, stdout: '', stderr: 'ENOENT', error: 'ENOENT' }),
  });
  assert.equal(resMissing.available, false);
});

test('ensureLeadOpenShell creates new sandbox, verifies Ready, creates /sandbox/work, and reuses existing', async () => {
  const calls = [];
  let created = false;
  const mockExec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (args[0] === 'sandbox' && args[1] === 'get') {
      if (!created) return { ok: false, exitCode: 1, stdout: '', stderr: 'not found' };
      return { ok: true, exitCode: 0, stdout: JSON.stringify({ phase: 'Ready' }), stderr: '' };
    }
    if (args[0] === 'sandbox' && args[1] === 'create') {
      created = true;
      return { ok: true, exitCode: 0, stdout: 'Phase: Ready\n', stderr: '' };
    }
    if (args[0] === 'sandbox' && args[1] === 'exec') {
      return { ok: true, exitCode: 0, stdout: '', stderr: '' };
    }
    return { ok: false, exitCode: 1, stdout: '', stderr: 'unexpected' };
  };

  const first = await ensureLeadOpenShell({ leadId: 'lead_1', execImpl: mockExec });
  assert.equal(first.ok, true);
  assert.equal(first.enabled, true);
  assert.equal(first.sandbox, 'teh-lead-1');
  assert.equal(first.workdir, OPENSHELL_DEFAULT_WORKDIR);
  assert.equal(first.reused, false);
  assert.ok(calls.some((c) => c.includes('create') && c.includes('--detach') && c.includes('--color')));
  assert.ok(calls.some((c) => c.includes('exec') && c.includes('--no-tty') && c.at(-1).includes('mkdir -p /sandbox/work')));

  // Second call reuses existing Ready sandbox without calling create again
  calls.length = 0;
  const second = await ensureLeadOpenShell({ leadId: 'lead_1', execImpl: mockExec });
  assert.equal(second.ok, true);
  assert.equal(second.reused, true);
  assert.ok(!calls.some((c) => c.includes('create')));
});

test('stopLeadOpenShell supports stop vs delete and buildOpenShellExecArgs builds verified 0.1.2 CLI flags', async () => {
  const calls = [];
  const mockExec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    return { ok: true, exitCode: 0, stdout: '', stderr: '' };
  };
  const stopped = await stopLeadOpenShell({ sandbox: 'teh-a', deleteSandbox: false, execImpl: mockExec });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.deleted, false);
  assert.deepEqual(calls[0], ['openshell', 'sandbox', 'stop', 'teh-a', '--color', 'never']);

  const deleted = await stopLeadOpenShell({ sandbox: 'teh-a', deleteSandbox: true, execImpl: mockExec });
  assert.equal(deleted.ok, true);
  assert.equal(deleted.deleted, true);
  assert.deepEqual(calls[1], ['openshell', 'sandbox', 'delete', 'teh-a', '--color', 'never']);

  const wrapped = buildOpenShellExecArgs({
    sandbox: 'teh-alpha',
    workdir: '/sandbox/work',
    command: '/bin/sh',
    args: ['-c', 'echo hi'],
    timeoutSec: 30,
    env: { FOO: 'bar', 'BAD-KEY': 'ignored' },
  });
  assert.equal(wrapped.command, 'openshell');
  assert.deepEqual(wrapped.stdio, ['ignore', 'pipe', 'pipe']);
  assert.deepEqual(wrapped.args, [
    'sandbox', 'exec', '--name', 'teh-alpha', '--no-tty',
    '--workdir', '/sandbox/work', '--timeout', '30',
    '--env', 'FOO=bar', '--color', 'never', '--', '/bin/sh', '-c', 'echo hi',
  ]);

  assert.deepEqual(parseOpenShellArgs(''), { ok: true, action: 'confirm', mode: 'enable', deleteSandbox: false });
  assert.deepEqual(parseOpenShellArgs('status'), { ok: true, action: 'status' });
  assert.deepEqual(parseOpenShellArgs('off'), { ok: true, action: 'confirm', mode: 'disable', deleteSandbox: false });
  assert.deepEqual(parseOpenShellArgs('delete'), { ok: true, action: 'confirm', mode: 'disable', deleteSandbox: true });
  assert.equal(parseOpenShellArgs('invalid-arg').ok, false);
});

test('runTesoloTurn routes run_command into openshell sandbox exec ONLY when lead openShell is enabled', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-os-harness-'));
  try {
    const spawns = [];
    const fakeSpawn = (cmd, args, opts) => {
      spawns.push({ cmd, args, opts });
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.pid = 42424;
      child.kill = () => {};
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.from('uid=1000(ubuntu)\n'));
        child.emit('close', 0, null);
      });
      return child;
    };

    const makeFetch = () => {
      let step = 0;
      return async () => {
        step += 1;
        if (step === 1) {
          const payload = [
            `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'id' }) } }] }, finish_reason: null }] })}`,
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}`,
            'data: [DONE]',
          ].join('\n\n') + '\n\n';
          return new Response(payload, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        const payload = [
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'Done inside sandbox.' }, finish_reason: null }] })}`,
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}`,
          'data: [DONE]',
        ].join('\n\n') + '\n\n';
        return new Response(payload, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      };
    };

    // Lead A WITH openShell enabled -> MUST wrap run_command in openshell sandbox exec
    const resA = await runTesoloTurn({
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:18100/v1',
      model: 'qwen4-35b-community',
      prompt: 'Check uid',
      cwd: tmpDir,
      mode: 'ACT',
      openShell: normalizeLeadOpenShell({ enabled: true, sandbox: 'teh-alpha', workdir: '/sandbox/work', host: 'local' }),
      fetchImpl: makeFetch(),
      spawnImpl: fakeSpawn,
    });
    assert.equal(resA.ok, true);
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0].cmd, 'openshell');
    assert.ok(spawns[0].args.includes('--name') && spawns[0].args.includes('teh-alpha'));
    assert.ok(spawns[0].args.includes('--no-tty'));
    assert.equal(spawns[0].opts.stdio[0], 'ignore', 'stdin must be ignored for openshell exec');

    // Sibling Lead B WITHOUT openShell -> MUST run normal host shell, NOT openshell
    spawns.length = 0;
    const resB = await runTesoloTurn({
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:18100/v1',
      model: 'qwen4-35b-community',
      prompt: 'Check uid',
      cwd: tmpDir,
      mode: 'ACT',
      openShell: null,
      fetchImpl: makeFetch(),
      spawnImpl: fakeSpawn,
    });
    assert.equal(resB.ok, true);
    assert.equal(spawns.length, 1);
    assert.notEqual(spawns[0].cmd, 'openshell');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('buildDriverLaunchSpec injects per-lead OpenShell env and optional CLI wrapper only when enabled', () => {
  const plain = buildDriverLaunchSpec('claude', { cwd: process.cwd(), mode: 'ACT' });
  assert.equal(plain.env?.TEHARNESS_OPENSHELL_SANDBOX, undefined);

  const isolated = buildDriverLaunchSpec('claude', {
    cwd: process.cwd(),
    mode: 'ACT',
    openShell: { enabled: true, sandbox: 'teh-a', workdir: '/sandbox/work', host: 'local' },
  });
  assert.equal(isolated.env.TEHARNESS_OPENSHELL_SANDBOX, 'teh-a');
  assert.equal(isolated.env.TEHARNESS_OPENSHELL_WORKDIR, '/sandbox/work');

  const wrapped = buildDriverLaunchSpec('claude', {
    cwd: process.cwd(),
    mode: 'ACT',
    openShell: { enabled: true, sandbox: 'teh-a', workdir: '/sandbox/work', host: 'local', wrapCli: true },
  });
  assert.equal(wrapped.command, 'openshell');
  assert.equal(wrapped.openShellWrapped, true);
  assert.ok(wrapped.args.includes('teh-a'));
});

test('REST API /api/leads/:id/open-shell isolates ONLY that active lead, preserves conversation, leaves siblings untouched', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-os-srv-'));
  const execCalls = [];
  const createdSandboxes = new Set();
  const mockOpenShellExec = async (cmd, args) => {
    execCalls.push([cmd, ...args]);
    if (args.includes('--version')) return { ok: true, exitCode: 0, stdout: 'openshell 0.1.2\n', stderr: '' };
    if (args[0] === 'status') return { ok: true, exitCode: 0, stdout: 'Status: Connected\n', stderr: '' };
    if (args[0] === 'sandbox' && args[1] === 'get') {
      const name = args[2];
      return createdSandboxes.has(name)
        ? { ok: true, exitCode: 0, stdout: JSON.stringify({ phase: 'Ready' }), stderr: '' }
        : { ok: false, exitCode: 1, stdout: '', stderr: 'not found' };
    }
    if (args[0] === 'sandbox' && args[1] === 'create') {
      const idx = args.indexOf('--name');
      if (idx >= 0) createdSandboxes.add(args[idx + 1]);
      return { ok: true, exitCode: 0, stdout: 'Phase: Ready\n', stderr: '' };
    }
    if (args[0] === 'sandbox' && args[1] === 'exec') return { ok: true, exitCode: 0, stdout: '', stderr: '' };
    if (args[0] === 'sandbox' && (args[1] === 'stop' || args[1] === 'delete')) {
      if (args[1] === 'delete') createdSandboxes.delete(args[2]);
      return { ok: true, exitCode: 0, stdout: '', stderr: '' };
    }
    return { ok: false, exitCode: 1, stdout: '', stderr: 'unknown mock cmd' };
  };

  const srv = createHarnessServer({
    stateDir,
    port: 0,
    host: '127.0.0.1',
    execMode: 'preview',
    probeVersionsOnStart: false,
    attachConnectors: false,
    openShellExecImpl: mockOpenShellExec,
  });
  const { url: base } = await srv.listen();
  try {
    const headers = { 'Content-Type': 'application/json' };

    const st0 = await (await localFetch(`${base}/api/state`, { headers })).json();
    assert.ok(st0.leads.length >= 2, 'preview state needs at least 2 sibling leads');
    const leadA = st0.leads[0];
    const leadB = st0.leads[1];
    const leadAMsgCountBefore = leadA.messageCount;

    // Probe lead A
    const getA = await (await localFetch(`${base}/api/leads/${encodeURIComponent(leadA.id)}/open-shell`, { headers })).json();
    assert.equal(getA.ok, true);
    assert.equal(getA.openShell, null);
    assert.equal(getA.probe.available, true);
    assert.equal(getA.proposedSandbox, sanitizeSandboxName(leadA.id));

    // Enable OpenShell ONLY on lead A
    const enA = await (await localFetch(`${base}/api/leads/${encodeURIComponent(leadA.id)}/open-shell`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'enable' }),
    })).json();
    assert.equal(enA.ok, true);
    assert.equal(enA.openShell.enabled, true);
    assert.equal(enA.openShell.sandbox, sanitizeSandboxName(leadA.id));
    assert.equal(enA.openShell.workdir, '/sandbox/work');

    // Verify full state: Lead A is isolated + transcript preserved; Lead B is completely untouched!
    const st1 = await (await localFetch(`${base}/api/state`, { headers })).json();
    const afterA = st1.leads.find((l) => l.id === leadA.id);
    const afterB = st1.leads.find((l) => l.id === leadB.id);
    assert.equal(afterA.openShell?.enabled, true);
    assert.equal(afterA.openShell?.sandbox, sanitizeSandboxName(leadA.id));
    assert.equal(afterA.messageCount, leadAMsgCountBefore, 'Lead A conversation preserved seamlessly');
    assert.equal(afterB.openShell, undefined, 'Sibling Lead B must remain completely untouched');

    // Disable OpenShell on Lead A with deleteSandbox: true
    const disA = await (await localFetch(`${base}/api/leads/${encodeURIComponent(leadA.id)}/open-shell`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'disable', deleteSandbox: true }),
    })).json();
    assert.equal(disA.ok, true);
    assert.equal(disA.openShell, null);
    assert.equal(disA.stopResult.deleted, true);

    const st2 = await (await localFetch(`${base}/api/state`, { headers })).json();
    const finalA = st2.leads.find((l) => l.id === leadA.id);
    const finalB = st2.leads.find((l) => l.id === leadB.id);
    assert.equal(finalA.openShell, undefined);
    assert.equal(finalA.messageCount, leadAMsgCountBefore);
    assert.equal(finalB.openShell, undefined);
  } finally {
    await srv.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('the TUI wires the /open-shell confirm dialog and per-lead ⬡ OPENSHELL badge', () => {
  const tui = fs.readFileSync(path.join(ROOT, 'tui/teharness-tui.mjs'), 'utf8');

  assert.match(tui, /cmd: '\/open-shell'/);
  assert.match(tui, /ui\.modal === 'open-shell-confirm'/);
  assert.match(tui, /Only this lead moves into an isolated OpenShell container/);
  assert.match(tui, /⬡ OPENSHELL/);
});
