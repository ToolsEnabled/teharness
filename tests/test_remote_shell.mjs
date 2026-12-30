import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { resolveLocalCommand } from '../server/lib/local-command.mjs';
import { execFileSync } from 'node:child_process';

import {
  shellQuote,
  validateSshTarget,
  remotePathWord,
  sshArgv,
  buildRemoteCliCommand,
  parseRemotePid,
  buildRemoteStopCommand,
  buildProbeCommand,
  parseProbeOutput,
  PROBE_SENTINEL,
} from '../server/lib/remote-shell.mjs';

test('shellQuote preserves argv when executed by the remote POSIX shell', () => {
  const git = process.platform === 'win32' && resolveLocalCommand('git');
  // Git for Windows' bash translates embedded CRLF in shell source. Its
  // POSIX dash binary preserves the exact bytes that the remote host receives.
  const shell = process.platform === 'win32'
    ? (process.env.TEHARNESS_TEST_SH || (git && path.resolve(path.dirname(git.executable), '..', 'usr', 'bin', 'dash.exe')))
    : '/bin/sh';
  assert.ok(shell, 'Install Git for Windows or set TEHARNESS_TEST_SH to a POSIX shell');
  const hostileValues = [
    '',
    'plain',
    'folder with spaces',
    "it's a trap",
    'double "quotes" inside',
    '$(touch /tmp/should-not-exist-teharness)',
    '`uname -a`',
    'foo; echo INJECTED; #',
    'a | b && c || d &',
    'line1\nline2\r\nline3',
    '$HOME ${PATH} * ? [a-z] \\backslash',
    "'''mixed'\"$(id)\"`pwd`'''",
  ];
  for (const val of hostileValues) {
    const quoted = shellQuote(val);
    const out = execFileSync(shell, ['-c', `printf '%s' ${quoted}`], { encoding: 'utf8' });
    assert.equal(out, val, `Expected shellQuote to preserve exact literal value for: ${JSON.stringify(val)}`);
  }
  assert.throws(() => shellQuote('bad\0nul'), /NUL byte/);
});

test('validateSshTarget accepts aliases and user@host and rejects options or shell metacharacters', () => {
  for (const ok of ['buildbox', 'dev-01.internal', 'ops_user@buildbox-2', 'a1']) {
    const res = validateSshTarget(ok);
    assert.equal(res.ok, true, `Should accept ${ok}`);
    assert.equal(res.target, ok);
  }
  for (const bad of ['', '   ', '-oProxyCommand=id', '-Jjump', 'host;id', 'host name', 'a@b@c', '@host', 'user@', 'host\nid']) {
    const res = validateSshTarget(bad);
    assert.equal(res.ok, false, `Should reject ${JSON.stringify(bad)}`);
  }
});

test('remotePathWord expands remote ~ safely while quoting hostile folder names literally', () => {
  assert.equal(remotePathWord(''), '"$HOME"');
  assert.equal(remotePathWord('~'), '"$HOME"');
  assert.equal(remotePathWord('~/'), '"$HOME"');
  assert.equal(remotePathWord("~/my repo/sub's $(id)"), `"$HOME"/'my repo/sub'\\''s $(id)'`);
  assert.equal(remotePathWord('/srv/data; rm -rf /'), `'/srv/data; rm -rf /'`);
});

test('sshArgv uses non-interactive BatchMode and passes the remote command as one arg after --', () => {
  const argv = sshArgv('buildbox', 'echo ok; echo $(id)');
  assert.deepEqual(argv.slice(0, -1), [
    '-T',
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=10',
    '-o', 'ForwardAgent=no',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=4',
    '-x',
    'buildbox',
    '--',
  ]);
  assert.equal(argv[argv.length - 1], 'echo ok; echo $(id)');
  assert.throws(() => sshArgv('-oProxyCommand=id', 'echo hi'));
});

test('buildRemoteCliCommand strips API keys, expands ~/ profile env vars, and quotes hostile args', () => {
  const cmd = buildRemoteCliCommand({
    cwd: "~/work/app's $(id)",
    env: {
      CLAUDE_CONFIG_DIR: '~/.claude-alt',
      AGY_CLI_DISABLE_AUTO_UPDATE: '1',
      CUSTOM_HOSTILE: "$(id); 'quoted'",
    },
    command: 'claude',
    args: ['--model', 'claude-sonnet-5-5', '--effort', 'max', "prompt with 'quotes' & $(id)"],
  });
  assert.match(cmd, /^PATH=/);
  assert.ok(cmd.includes('TEHARNESS_REMOTE_ID='));
  assert.match(cmd, /cd -- "\$HOME"\/'work\/app'\\''s \$\(id\)' && exec setsid --wait bash -c /);
  assert.ok(cmd.includes('-u ANTHROPIC_API_KEY'));
  assert.ok(cmd.includes('-u OPENAI_API_KEY'));
  assert.ok(cmd.includes('CLAUDE_CONFIG_DIR="$HOME"/\'.claude-alt\''));
  assert.ok(cmd.includes(`'CUSTOM_HOSTILE=$(id); '\\''quoted'\\'''`));
  assert.ok(cmd.includes(`'prompt with '\\''quotes'\\'' & $(id)'`));
  assert.throws(() => buildRemoteCliCommand({ cwd: '~', env: { 'BAD-NAME': '1' }, command: 'claude' }), /Invalid environment variable name/);
});

test('parseRemotePid extracts valid positive pid > 1 and ignores invalid markers', () => {
  assert.equal(parseRemotePid('warning\nTEHARNESS_REMOTE_PID=48219\nmore'), 48219);
  assert.equal(parseRemotePid('TEHARNESS_REMOTE_PID=1\n'), null);
  assert.equal(parseRemotePid('TEHARNESS_REMOTE_PID=0\n'), null);
  assert.equal(parseRemotePid('TEHARNESS_REMOTE_PID=abc\n'), null);
  assert.equal(parseRemotePid('no marker here'), null);
});

test('buildRemoteStopCommand accepts a complete lease and refuses a bare PID', () => {
  const lease = { pid: 54321, token: 'a'.repeat(32), startTime: '844',
    bootId: '11111111-1111-4111-8111-111111111111', command: '/usr/bin/bash' };
  const cmd = buildRemoteStopCommand(lease);
  assert.ok(cmd.includes('teharness-stop=clean'));
  assert.ok(cmd.includes("teharness-stop '54321' '844' '11111111-1111-4111-8111-111111111111' '/usr/bin/bash'"));
  assert.throws(() => buildRemoteStopCommand(54321));
  assert.throws(() => buildRemoteStopCommand({ ...lease, pid: 1 }));
});

test('remote stop verifies the executable and owns the process group and session before cleanup', () => {
  const lease = { pid: 54321, token: 'a'.repeat(32), startTime: '844',
    bootId: '11111111-1111-4111-8111-111111111111', command: '/usr/bin/bash' };
  const cmd = buildRemoteStopCommand(lease);
  const identity = cmd.indexOf('if [[ "$exe" != "$expectedExe"');
  const signal = cmd.indexOf('kill -KILL -- "-$p"');
  assert.ok(identity >= 0 && signal > identity);
  assert.match(cmd, /ps -eo pgid=,sid=,stat=/);
  assert.match(cmd, /teharness-stop=left/);
  assert.throws(() => buildRemoteStopCommand(-5, 'claude'));
});

test('buildProbeCommand and parseProbeOutput handle sentinel framing, CLIs, and folder check', () => {
  const cmd = buildProbeCommand('~/proj; $(id)');
  assert.ok(cmd.includes(PROBE_SENTINEL));
  assert.ok(cmd.includes(`"$HOME"/'proj; $(id)'`));

  const parsed = parseProbeOutput([
    'motd banner line',
    PROBE_SENTINEL,
    'home=/srv/dev',
    'cli=claude',
    'cli=agy',
    'cli=unknown-bin',
    'folder=yes',
    `end=${PROBE_SENTINEL}`,
  ].join('\n'));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.home, '/srv/dev');
  assert.deepEqual(parsed.clis, { claude: true, codex: false, grok: false, agy: true });
  assert.equal(parsed.folderExists, true);

  assert.deepEqual(parseProbeOutput('home=/srv/dev\ncli=claude\n'), { ok: false });
});

test('Linux resource probe measures CPU even with elevated load and pipefail enabled', { skip: process.platform !== 'linux' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-proc-stat-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cmd = buildProbeCommand('.');
  const run = (command, env = process.env) => execFileSync('/bin/bash', ['-euo', 'pipefail', '-c', command], {
    encoding: 'utf8', cwd: dir, env: { ...env, BASH_ENV: '/dev/null' },
  });
  const actual = parseProbeOutput(run(cmd));
  assert.ok(Number.isFinite(actual.resources.cpuBusyPercent));
  assert.ok(actual.resources.cpuBusyPercent >= 0 && actual.resources.cpuBusyPercent <= 100);
  assert.equal(actual.folderExists, true);

  // Feed the same awk program controlled kernel snapshots on each side of its sleep.
  fs.writeFileSync(path.join(dir, 'sleep'), '#!/bin/sh\ncp after stat\n', { mode: 0o700 });
  const env = { ...process.env, PATH: dir + path.delimiter + process.env.PATH };
  const fixtureCommand = cmd.replaceAll('"/proc/stat"', '"stat"').replace('/proc/loadavg', 'loadavg');
  fs.writeFileSync(path.join(dir, 'loadavg'), '70.00 50.00 40.00 1/400 999\n');
  const before = 'cpu 100 0 10 200 10 15 10 5 0 0\n';
  function probeWith(after) {
    fs.writeFileSync(path.join(dir, 'stat'), before);
    fs.writeFileSync(path.join(dir, 'after'), after);
    return parseProbeOutput(run(fixtureCommand, env)).resources;
  }
  // 30 active ticks, 50 idle, 20 I/O wait. The final two guest counters are already included.
  const measured = probeWith('cpu 120 0 15 250 30 18 12 5 20 0\n');
  assert.equal(measured.load1m, 70);
  assert.equal(measured.cpuBusyPercent, 30);
  for (const invalid of [before, 'cpu 90 0 15 250 30 18 12 5\n', 'cpu x 0 15 250 30 18 12 5\n']) {
    const resources = probeWith(invalid);
    assert.ok(resources.availableBytes >= 0);
    assert.ok(resources.cpuBusyPercent == null);
  }
});

test('remote probe excludes duplicate and invalid CPU percentages and preserves genuine zero', () => {
  const parse = (...cpuLines) => parseProbeOutput([
    PROBE_SENTINEL, 'memAvailableKiB=1024', 'memTotalKiB=4096', 'load1m=10', 'cores=4',
    ...cpuLines, `end=${PROBE_SENTINEL}`,
  ].join('\n')).resources;
  assert.equal(parse('cpuBusyPercent=0').cpuBusyPercent, 0);
  assert.equal(parse('cpuBusyPercent=100').cpuBusyPercent, 100);
  for (const invalid of [[], ['cpuBusyPercent='], ['cpuBusyPercent=101'], ['cpuBusyPercent=-1'],
    ['cpuBusyPercent=5', 'cpuBusyPercent=10']]) {
    assert.ok(parse(...invalid).cpuBusyPercent == null);
  }
});
