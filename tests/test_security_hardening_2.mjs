// Security regressions, part 2: who may call the hub and the Connect proxy, a prompt that froze the hub,
// git option injection, links that leave a workspace, quoting for the other computer's shell.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { isLocalProgramRequest, isTrustedLocalRequest } from '../server/lib/local-request-guard.mjs';
import { isSelfContainedSaverTask } from '../server/lib/fx-contract.mjs';
import { isSafeGitBranchName, stageLeadPr, createLeadWorktree } from '../server/lib/git-worktree.mjs';
import { readSafeSingleCodeFile, collectSafeWorkspaceFiles } from '../server/lib/teci-workspace-assist.mjs';
import { shellQuote, sshArgv } from '../server/lib/remote-shell.mjs';
import { buildSshTunnelArgs } from '../server/lib/remote-tui.mjs';

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const req = (method, url, headers = {}) => ({ method, url, headers });

test('a page from another site cannot make API reads; pages and same-site calls still work', () => {
  const host = '127.0.0.1:45280';
  assert.equal(isTrustedLocalRequest(req('GET', '/api/state', { host }), '127.0.0.1'), true, 'a local program');
  assert.equal(isTrustedLocalRequest(req('GET', '/api/events', { host, 'sec-fetch-site': 'same-origin' }), '127.0.0.1'), true);
  assert.equal(isTrustedLocalRequest(req('GET', '/', { host, 'sec-fetch-site': 'cross-site' }), '127.0.0.1'), true, 'a link to the hub page');
  for (const url of ['/api/native-commands?refresh=1&cwd=/tmp/x', '/api/events', '/api/state', '/x/../api/state', '/api/']) {
    assert.equal(isTrustedLocalRequest(req('GET', url, { host, 'sec-fetch-site': 'cross-site' }), '127.0.0.1'), false, url);
    assert.equal(isTrustedLocalRequest(req('GET', url, { host, origin: 'https://attacker.example' }), '127.0.0.1'), false, url);
  }
  assert.equal(isTrustedLocalRequest(req('GET', '/api/state', { host, origin: 'http://127.0.0.1:45280' }), '127.0.0.1'), true);
  assert.equal(isTrustedLocalRequest(req('POST', '/api/leads', { host, 'sec-fetch-site': 'cross-site' }), '127.0.0.1'), false);
  assert.equal(isTrustedLocalRequest(req('POST', '/api/leads', { host, origin: 'https://attacker.example' }), '127.0.0.1'), false);
  assert.equal(isTrustedLocalRequest(req('POST', '/api/leads', { host }), '127.0.0.1'), true);
  assert.equal(isTrustedLocalRequest(req('GET', '/api/state', { host: 'attacker.example:45280' }), '127.0.0.1'), false);
});

test('a hub opened to the network still refuses a Host name an outside page controls', () => {
  for (const bound of ['0.0.0.0', '::']) {
    assert.equal(isTrustedLocalRequest(req('GET', '/api/state', { host: 'rebind.attacker.example:45280' }), bound), false);
    assert.equal(isTrustedLocalRequest(req('POST', '/api/leads', {
      host: 'rebind.attacker.example:45280', origin: 'http://rebind.attacker.example:45280',
    }), bound), false);
    assert.equal(isTrustedLocalRequest(req('GET', '/api/state', { host: '192.0.2.20:45280' }), bound), true, 'an address');
    assert.equal(isTrustedLocalRequest(req('GET', '/api/state', { host: '[fd00::1]:45280' }), bound), true);
    assert.equal(isTrustedLocalRequest(req('GET', '/api/state', { host: `${os.hostname().toLowerCase()}:45280` }), bound), true);
    assert.equal(isTrustedLocalRequest(req('GET', '/api/state', { host: 'localhost:45280' }), bound), true);
  }
});

test('the Connect hub proxy accepts local programs and nothing a browser sends', () => {
  const host = '127.0.0.1:45990';
  assert.equal(isLocalProgramRequest(req('POST', '/api/leads', { host, 'content-type': 'application/json' })), true);
  assert.equal(isLocalProgramRequest(req('GET', '/api/state', { host: 'localhost:45990', 'sec-fetch-mode': 'cors' })), true);
  assert.equal(isLocalProgramRequest(req('POST', '/api/leads', { host, origin: 'https://attacker.example' })), false);
  assert.equal(isLocalProgramRequest(req('POST', '/api/leads', { host, origin: 'null' })), false);
  assert.equal(isLocalProgramRequest(req('POST', '/api/leads', { host, 'sec-fetch-site': 'cross-site' })), false);
  assert.equal(isLocalProgramRequest(req('GET', '/api/state', { host, 'sec-fetch-site': 'same-origin' })), false, 'the proxy serves no pages');
  assert.equal(isLocalProgramRequest(req('GET', '/api/state', { host: 'rebind.attacker.example:45990' })), false);
  assert.equal(isLocalProgramRequest(req('GET', '/api/state', {})), false);
});

test('the live hub answers its own callers and refuses a cross-site API read', async (t) => {
  const stateDir = path.join(tempDir(t, 'teharness-guard-'), 'state');
  const oldMask = process.umask(0o022);
  t.after(() => process.umask(oldMask));
  const hub = createHarnessServer({ stateDir, host: '127.0.0.1', port: 0, execMode: 'preview' });
  t.after(() => hub.close());
  const { url } = await hub.listen();
  assert.equal((await fetch(url + '/api/state')).status, 200);
  assert.equal((await fetch(url + '/api/state', { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.equal((await fetch(url + '/api/native-commands?refresh=1&cwd=/tmp', { headers: { origin: 'https://attacker.example' } })).status, 403);
  assert.equal((await fetch(url + '/', { headers: { 'sec-fetch-site': 'cross-site' } })).status, 200);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(stateDir).mode & 0o777, 0o700, 'a new state folder is private to this account');
  }
});

test('two-body JSON prompts are recognised in one pass and cannot stall the hub', () => {
  assert.equal(isSelfContainedSaverTask('diff json: {"a":1} vs {"a":2}'), true);
  assert.equal(isSelfContainedSaverTask('compare these two json objects: {"a":1}\nand\n{"a":2}'), true);
  assert.equal(isSelfContainedSaverTask('check json: {"a":1} against schema: {"type":"object"}'), true);
  assert.equal(isSelfContainedSaverTask('verify this json [1,2] against this json schema {"type":"array"}'), true);
  assert.equal(isSelfContainedSaverTask('diff json: {} vs {"a":2}'), false, 'an empty first body was never accepted');
  assert.equal(isSelfContainedSaverTask('diff json: {"a":1} vs {'), false);
  assert.equal(isSelfContainedSaverTask('diff json: {"a":1} then {"a":2}'), false);
  assert.equal(isSelfContainedSaverTask('check json: {"a":1} against schema: x'), false);
  const hostile = [
    'diff json: {' + '} vs {'.repeat(100_000) + 'x',
    'compare json: {' + '}   '.repeat(150_000),
    'check json: {' + ' against schema: {'.repeat(40_000) + 'x',
    'check json: {' + ' '.repeat(600_000),
    'verify json: [' + ' against'.repeat(80_000),
  ];
  for (const prompt of hostile) {
    const started = process.hrtime.bigint();
    assert.equal(isSelfContainedSaverTask(prompt), false);
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(ms < 1500, `classifier took ${ms.toFixed(0)} ms on a ${prompt.length}-character prompt`);
  }
});

test('git refs and base branches from the API cannot be read as git options', async (t) => {
  for (const name of ['main', 'release/1.2', 'feat_x-1']) assert.equal(isSafeGitBranchName(name), true, name);
  for (const name of ['--all', '-f', 'a..b', 'x y', 'a;b', '$(id)', '', null, 'main\n--force']) {
    assert.equal(isSafeGitBranchName(name), false, String(name));
  }
  const dir = tempDir(t, 'teharness-git-');
  await assert.rejects(stageLeadPr({ workspace: dir, branch: 'main', baseBranch: '--all' }), { code: 'WORKTREE_REFUSED' });
  execFileSync('git', ['init', '-q', dir]);
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init']);
  for (const ref of ['--force', '-b', '--orphan=x', 'HEAD --force', 'a..b']) {
    await assert.rejects(createLeadWorktree('lead-test01', { repoRoot: dir, ref }), { code: 'WORKTREE_REFUSED' }, ref);
  }
});

test('a link inside the workspace cannot pull in a file from outside it', (t) => {
  const base = tempDir(t, 'teharness-assist-');
  const workspace = path.join(base, 'ws');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(workspace, 'src', 'real.json'), '{"inside":true}');
  fs.writeFileSync(path.join(outside, 'private.json'), '{"outside":"PRIVATE-MARKER"}');
  fs.symlinkSync(path.join(outside, 'private.json'), path.join(workspace, 'src', 'settings.json'));
  fs.symlinkSync(outside, path.join(workspace, 'linked'));

  assert.match(readSafeSingleCodeFile('src/real.json', workspace).content, /inside/);
  assert.equal(readSafeSingleCodeFile('src/settings.json', workspace), null);
  assert.equal(readSafeSingleCodeFile('linked/private.json', workspace), null);
  assert.equal(readSafeSingleCodeFile(path.join(outside, 'private.json'), workspace), null);
  const gathered = collectSafeWorkspaceFiles(workspace, { query: 'look at src/settings.json and linked/private.json and src/real.json' });
  assert.ok(!JSON.stringify(gathered).includes('PRIVATE-MARKER'), 'outside content must not be collected');
  assert.ok(JSON.stringify(gathered).includes('inside'), 'the real workspace file is still collected');
});

test('values quoted for another computer never leave a backslash inside the quotes', () => {
  const values = ["\\'(id)\\'", 'C:\\repo & calc', "it's", 'a\\', '\\', "'", "\\\\'$(id)`id`", 'plain', '', 'two\nlines', 'tab\there'];
  for (const value of values) {
    const quoted = shellQuote(value);
    let inQuote = false;
    for (let i = 0; i < quoted.length; i++) {
      const c = quoted[i];
      if (inQuote) {
        assert.notEqual(c, '\\', `backslash inside quotes for ${JSON.stringify(value)}: ${quoted}`);
        if (c === "'") inQuote = false;
      } else if (c === '\\') {
        i++; // an escaped character outside quotes
      } else if (c === "'") {
        inQuote = true;
      } else {
        assert.fail(`unquoted character ${JSON.stringify(c)} in ${quoted}`);
      }
    }
    assert.equal(inQuote, false);
    for (const shell of ['sh', 'bash', 'dash']) {
      let out;
      try {
        out = execFileSync(shell, ['-c', `printf '%s' ${quoted}`], { encoding: 'utf8' });
      } catch (err) {
        if (err.code === 'ENOENT') continue;
        throw err;
      }
      assert.equal(out, value, `${shell} must read back ${JSON.stringify(value)}`);
    }
  }
});

test('ssh calls ignore forwards from the user configuration; the tunnel keeps only its own', () => {
  const argv = sshArgv('buildbox', 'true');
  assert.ok(argv.includes('ClearAllForwardings=yes'));
  assert.ok(argv.includes('-x'));
  const tunnel = buildSshTunnelArgs({ sshHost: 'buildbox', localPort: 45901, remotePort: 45289 });
  assert.ok(tunnel.includes('-x'));
  assert.ok(!tunnel.includes('ClearAllForwardings=yes'), 'the tunnel is itself a forward');
});
