/**
 * `teharness connect network` join/status/leave against a FAKE account API (loopback http) and a
 * FAKE tailscale binary (argv-recording /bin/sh script). The real Tailscale client is never
 * touched: every test pins --tailscale (or an empty PATH) and the child environment is rebuilt
 * from scratch. No paid API, no production endpoint, no writes outside temporary folders.
 *
 * The join key in these tests is a synthetic string, not a credential. The tests prove the CLI
 * never prints it: it may appear only inside the fake binary's private argv log.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'bin', 'teharness.mjs');
const onWindows = process.platform === 'win32';
const skip = onWindows ? 'POSIX sh fake-tailscale fixture' : false;

const FAKE_KEY = 'fake-join-key-5f9a7c31d2e64b08c71e';
const FAKE_TOKEN = 'dt_test' + '0'.repeat(40);
const tmp = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const EMPTY_PATH_DIR = tmp('thn-nobin-'); // a PATH with no tailscale in it, ever

function writeGrant(stateDir, origin, overrides = {}) {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const grant = {
    deviceToken: FAKE_TOKEN, origin, pairId: 'pair-' + '0f'.repeat(16), deviceId: 'dev-' + 'ab'.repeat(12),
    account: 'customer@example.net', name: 'Test Laptop', claimedAtMs: Date.now(), ...overrides,
  };
  fs.writeFileSync(path.join(stateDir, 'device.json'), JSON.stringify(grant), { mode: 0o600 });
  return grant;
}

/** The fake stock tailscale client: records argv, answers `status` from a file, fails on demand. */
function writeFakeTailscale(dir) {
  const bin = path.join(dir, 'tailscale');
  fs.writeFileSync(bin, `#!/bin/sh
{ for a in "$@"; do printf '%s\\n' "$a"; done; } >> "\${FAKE_TS_LOG:?}"
mode="\${FAKE_TS_MODE:-ok}"
case "$1" in
  status)
    if [ "$mode" = "dead" ]; then echo "failed to connect to local tailscaled" >&2; exit 1; fi
    while IFS= read -r line || [ -n "$line" ]; do printf '%s\\n' "$line"; done < "\${FAKE_TS_STATUS_FILE:?}"
    exit 0 ;;
  up)
    key_val=""
    for a in "$@"; do
      case "$a" in
        --auth-key=file:*)
          kf="\${a#--auth-key=file:}"
          if [ -n "\${FAKE_TS_KEY_META:-}" ] && [ -f "$kf" ]; then
            perms=$(/usr/bin/stat -c '%a' "$kf" 2>/dev/null || /bin/stat -c '%a' "$kf" 2>/dev/null || /usr/bin/stat -f '%Lp' "$kf" 2>/dev/null || echo unknown)
            IFS= read -r key_val < "$kf"
            printf '%s|%s|%s\n' "$kf" "$perms" "$key_val" > "$FAKE_TS_KEY_META"
          fi ;;
      esac
    done
    if [ "$mode" = "fail-up" ]; then echo "tailscale up failed: $* ($key_val)" >&2; exit 1; fi
    exit 0 ;;
esac
exit 0
`, { mode: 0o755 });
  return bin;
}

function startFakeAccount({ joinKey = FAKE_KEY, loginServer = null, status = 200, message = null } = {}) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', chunk => { data += chunk; });
    req.on('end', () => {
      calls.push({ method: req.method, url: req.url, auth: req.headers.authorization || null, body: data });
      res.writeHead(req.method === 'POST' && req.url === '/api/connect/network/join-key' ? status : 404,
        { 'content-type': 'application/json' });
      res.end(JSON.stringify(status === 200
        ? { joinKey, ...(loginServer ? { loginServer } : {}), expiresAtMs: Date.now() + 3_600_000 }
        : (message ? { message } : {})));
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    origin: `http://127.0.0.1:${server.address().port}`,
    calls,
    close: () => new Promise(done => server.close(done)),
  })));
}

/** Runs the real CLI (`teharness connect network …`) with a rebuilt, minimal environment. */
function runCli(args, env = {}, { timeoutMs = 20_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, 'connect', 'network', ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: EMPTY_PATH_DIR, HOME: env.HOME || EMPTY_PATH_DIR, ...env },
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('CLI run timed out')); }, timeoutMs);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

function fixture({ account } = {}) {
  const dir = tmp('thn-net-');
  const stateDir = path.join(dir, 'state');
  const bin = writeFakeTailscale(dir);
  const log = path.join(dir, 'tailscale-argv.log');
  const keyMetaFile = path.join(dir, 'key-meta.txt');
  const statusFile = path.join(dir, 'status.json');
  const env = {
    TEHARNESS_CONNECT_STATE_DIR: stateDir,
    FAKE_TS_LOG: log,
    FAKE_TS_KEY_META: keyMetaFile,
    FAKE_TS_STATUS_FILE: statusFile,
    HOME: dir,
  };
  const grant = account ? writeGrant(stateDir, account.origin) : null;
  const argvLog = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
  const keyMeta = () => {
    if (!fs.existsSync(keyMetaFile)) return null;
    const [filePath, perms, keyValue] = fs.readFileSync(keyMetaFile, 'utf8').trim().split('|');
    return { filePath, perms, keyValue };
  };
  return { dir, stateDir, bin, log, keyMetaFile, statusFile, env, grant, argvLog, keyMeta };
}

// ---------------------------------------------------------------------------------------------
// join
// ---------------------------------------------------------------------------------------------

test('join: requests one key with the Device credential, runs tailscale up against the default login server, never prints the key', { skip }, async () => {
  const account = await startFakeAccount();
  try {
    const fx = fixture({ account });
    const run = await runCli(['join', '--tailscale', fx.bin], fx.env);
    assert.equal(run.code, 0, run.stderr);
    const argv = fx.argvLog();
    assert.equal(argv.length, 3);
    assert.equal(argv[0], 'up');
    assert.equal(argv[1], '--login-server=https://net.toolsenabled.ai');
    assert.match(argv[2], /^--auth-key=file:/, 'key must be passed via 0600 temp file, never raw argv');
    assert.ok(!argv.join(' ').includes(FAKE_KEY), 'raw join key must NEVER appear in child argv /proc/cmdline');
    const meta = fx.keyMeta();
    assert.ok(meta, 'fake tailscale read the auth-key file');
    assert.equal(meta.perms, '600', 'temp auth-key file must be mode 0600');
    assert.equal(meta.keyValue, FAKE_KEY);
    assert.ok(!fs.existsSync(meta.filePath), 'temp auth-key file must be shredded and removed after join');
    assert.ok(!fs.existsSync(path.dirname(meta.filePath)), 'temp auth-key directory must be removed after join');
    assert.equal(account.calls.length, 1);
    assert.equal(account.calls[0].auth, 'Device ' + FAKE_TOKEN);
    assert.deepEqual(JSON.parse(account.calls[0].body), { deviceId: 'dev-' + 'ab'.repeat(12), name: 'Test Laptop' });
    assert.ok(!run.stdout.includes(FAKE_KEY) && !run.stderr.includes(FAKE_KEY), 'the join key must never reach stdout or stderr');
    assert.ok(!run.stdout.includes(FAKE_TOKEN) && !run.stderr.includes(FAKE_TOKEN), 'the device token must never reach stdout or stderr');
    assert.match(run.stdout, /on your private ToolsEnabled network \(customer@example\.net\)/);
  } finally {
    await account.close();
  }
});

test('join: honors a server-chosen loopback login server and passes --hostname through', { skip }, async () => {
  const account = await startFakeAccount({ loginServer: 'http://127.0.0.1:39999' });
  try {
    const fx = fixture({ account });
    const run = await runCli(['join', '--tailscale', fx.bin, '--hostname', 'buildbox-2'], fx.env);
    assert.equal(run.code, 0, run.stderr);
    const argv = fx.argvLog();
    assert.equal(argv.length, 4);
    assert.equal(argv[0], 'up');
    assert.equal(argv[1], '--login-server=http://127.0.0.1:39999');
    assert.match(argv[2], /^--auth-key=file:/);
    assert.ok(!argv.join(' ').includes(FAKE_KEY));
    assert.equal(argv[3], '--hostname=buildbox-2');
    const meta = fx.keyMeta();
    assert.equal(meta?.keyValue, FAKE_KEY);
    assert.ok(!fs.existsSync(meta.filePath));
  } finally {
    await account.close();
  }
});

test('join: without a Connect credential it explains `teharness connect` and asks nothing of the service', { skip }, async () => {
  const fx = fixture(); // no grant written
  const run = await runCli(['join', '--tailscale', fx.bin], fx.env);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /not connected to a ToolsEnabled account.*teharness connect/s);
  assert.deepEqual(fx.argvLog(), [], 'tailscale must not run');
});

test('join --system-tailscale: a missing Tailscale client is explained and never burns a join key', { skip }, async () => {
  const account = await startFakeAccount();
  try {
    const fx = fixture({ account });
    const run = await runCli(['join', '--system-tailscale'], fx.env); // PATH has no tailscale
    assert.equal(run.code, 1);
    assert.match(run.stderr, /no Tailscale client was found/);
    assert.match(run.stderr, /built-in network client and needs nothing else installed/);
    assert.equal(account.calls.length, 0, 'no single-use key may be requested when the client is missing');
  } finally {
    await account.close();
  }
});

test('join: a revoked device credential (401) is explained; tailscale never runs', { skip }, async () => {
  const account = await startFakeAccount({ status: 401 });
  try {
    const fx = fixture({ account });
    const run = await runCli(['join', '--tailscale', fx.bin], fx.env);
    assert.equal(run.code, 1);
    assert.match(run.stderr, /no longer accepted.*teharness connect/s);
    assert.deepEqual(fx.argvLog(), []);
  } finally {
    await account.close();
  }
});

test('join: a plan refusal (402) shows the service message', { skip }, async () => {
  const account = await startFakeAccount({ status: 402, message: 'Private networking needs the Pro plan.' });
  try {
    const fx = fixture({ account });
    const run = await runCli(['join', '--tailscale', fx.bin], fx.env);
    assert.equal(run.code, 1);
    assert.match(run.stderr, /Private networking needs the Pro plan\./);
  } finally {
    await account.close();
  }
});

test('join: when tailscale up fails, its output is shown redacted — the key never appears', { skip }, async () => {
  const account = await startFakeAccount();
  try {
    const fx = fixture({ account });
    const run = await runCli(['join', '--tailscale', fx.bin], { ...fx.env, FAKE_TS_MODE: 'fail-up' });
    assert.equal(run.code, 1);
    const all = run.stdout + run.stderr;
    assert.ok(!all.includes(FAKE_KEY), 'the join key must never appear even when tailscale echoes stderr');
    const meta = fx.keyMeta();
    assert.ok(meta, 'auth-key file existed during tailscale up');
    assert.ok(!all.includes(meta.filePath), 'temp key file path must also be redacted');
    assert.ok(!fs.existsSync(meta.filePath), 'temp auth-key file must be shredded and removed even when join fails');
    assert.ok(!fs.existsSync(path.dirname(meta.filePath)), 'temp auth-key directory must be removed even when join fails');
    assert.match(run.stderr, /\[redacted\]/);
    assert.match(run.stderr, /connect network leave/);
  } finally {
    await account.close();
  }
});

// ---------------------------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------------------------

test('status: joined — reports host, addresses and peer count; --json is machine readable', { skip }, async () => {
  const fx = fixture({ account: { origin: 'https://toolsenabled.ai' } });
  fs.writeFileSync(fx.statusFile, JSON.stringify({
    BackendState: 'Running',
    Self: { HostName: 'test-laptop', TailscaleIPs: ['192.0.2.7', '2001:db8::7'] },
    Peer: { k1: {}, k2: {} },
  }));
  const text = await runCli(['status', '--tailscale', fx.bin], fx.env);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /Private network: joined \(account customer@example\.net\)/);
  assert.match(text.stdout, /test-laptop — 192\.0\.2\.7, 2001:db8::7/);
  assert.match(text.stdout, /visible here: 2/);

  const json = await runCli(['status', '--tailscale', fx.bin, '--json'], fx.env);
  assert.equal(json.code, 0);
  assert.deepEqual(JSON.parse(json.stdout), {
    available: true, joined: true, backendState: 'Running',
    hostName: 'test-laptop', ips: ['192.0.2.7', '2001:db8::7'], peers: 2, account: 'customer@example.net',
  });
});

test('status: NeedsLogin means not joined (exit 1) with the join hint', { skip }, async () => {
  const fx = fixture();
  fs.writeFileSync(fx.statusFile, JSON.stringify({ BackendState: 'NeedsLogin', Self: {}, Peer: null }));
  const run = await runCli(['status', '--tailscale', fx.bin], fx.env);
  assert.equal(run.code, 1);
  assert.match(run.stdout, /not joined \(client state NeedsLogin\)/);
  assert.match(run.stdout, /teharness connect network join/);
});

test('status: a dead tailscaled is reported as unavailable', { skip }, async () => {
  const fx = fixture();
  const run = await runCli(['status', '--tailscale', fx.bin], { ...fx.env, FAKE_TS_MODE: 'dead' });
  assert.equal(run.code, 1);
  assert.match(run.stderr, /could not report a state.*failed to connect to local tailscaled/s);
  const json = await runCli(['status', '--tailscale', fx.bin, '--json'], { ...fx.env, FAKE_TS_MODE: 'dead' });
  assert.equal(json.code, 1);
  assert.equal(JSON.parse(json.stdout).reason, 'tailscale_not_running');
});

// ---------------------------------------------------------------------------------------------
// leave + help
// ---------------------------------------------------------------------------------------------

test('leave: runs tailscale logout and explains the fresh-key rejoin', { skip }, async () => {
  const fx = fixture({ account: { origin: 'https://toolsenabled.ai' } });
  const run = await runCli(['leave', '--tailscale', fx.bin], fx.env);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(fx.argvLog(), ['logout']);
  assert.match(run.stdout, /left the private network/);
  assert.match(run.stdout, /fresh single-use key/);
});

test('leave --system-tailscale: a missing Tailscale client is explained', { skip }, async () => {
  const fx = fixture();
  const run = await runCli(['leave', '--system-tailscale'], fx.env);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /no Tailscale client was found/);
});

test('built-in client: join never asks for a Tailscale install and burns no key when the client cannot be downloaded', { skip }, async () => {
  const account = await startFakeAccount();
  const downloads = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  await new Promise(done => downloads.listen(0, '127.0.0.1', done));
  try {
    const fx = fixture({ account });
    const run = await runCli(['join'], { ...fx.env, TEHARNESS_NET_DOWNLOAD_ORIGIN: `http://127.0.0.1:${downloads.address().port}` });
    assert.equal(run.code, 1);
    assert.doesNotMatch(run.stdout + run.stderr, /Tailscale is not installed|tailscale\.com\/download/);
    assert.equal(account.calls.length, 0, 'no single-use key may be requested before the client is verified and running');
  } finally {
    await account.close();
    await new Promise(done => downloads.close(done));
  }
});

test('built-in client: leave and status on a computer that never joined say so plainly', { skip }, async () => {
  const fx = fixture();
  const left = await runCli(['leave'], fx.env);
  assert.equal(left.code, 0, left.stderr);
  assert.match(left.stdout, /not on the private network/);
  const status = await runCli(['status', '--json'], fx.env);
  assert.equal(status.code, 1);
  assert.equal(JSON.parse(status.stdout).reason, 'not_joined');
});

test('help and dispatch: `teharness connect network --help` documents join, status, leave and the default server', { skip }, async () => {
  const fx = fixture();
  const help = await runCli(['--help'], fx.env);
  assert.equal(help.code, 0);
  for (const expected of ['join', 'status', 'leave', 'https://net.toolsenabled.ai', 'never printed']) {
    assert.ok(help.stdout.includes(expected), `help mentions ${expected}`);
  }
  const bare = await runCli([], fx.env);
  assert.equal(bare.code, 1, 'a missing subcommand shows the help and fails');
  assert.match(bare.stdout, /Usage:/);
  const unknown = await runCli(['float', '--tailscale', fx.bin], fx.env);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /Unknown subcommand/);
});

test('key file helper: creates 0700 dir + 0600 authkey file and shreds/removes both cleanly', { skip }, async () => {
  const { _test } = await import('../bin/connect-network-command.mjs');
  const h = _test.writeTempAuthKeyFile(FAKE_KEY);
  try {
    assert.equal(fs.statSync(h.dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(h.file).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(h.file, 'utf8').trim(), FAKE_KEY);
  } finally {
    _test.shredTempAuthKeyFile(h);
  }
  assert.ok(!fs.existsSync(h.file));
  assert.ok(!fs.existsSync(h.dir));
});
