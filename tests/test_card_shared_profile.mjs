// One saved browser profile per workspace for Computer Cards (owner, 2026-12-16): sessions made in one card are
// present in the next, survive closing and restarts, and old per-site profiles are copied from, never changed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const hostPy = fileURLToPath(new URL('../tui/computer/host.py', import.meta.url));
const hostDir = path.dirname(hostPy);
const WS = 'ws-shared-test';

async function sandbox(t) {
  const temp = fs.mkdtempSync(path.join(process.platform === 'darwin' ? '/tmp' : os.tmpdir(), 'th-shared-profile-'));
  const bus = net.createServer();
  bus.listen(path.join(temp, 'bus'));
  await new Promise(resolve => bus.once('listening', resolve));
  t.after(async () => {
    await new Promise(resolve => bus.close(resolve));
    fs.rmSync(temp, { recursive: true, force: true });
  });
  const env = { ...process.env, HOME: temp, XDG_CONFIG_HOME: temp, XDG_DATA_HOME: path.join(temp, 'data'),
    XDG_RUNTIME_DIR: temp, TEHARNESS_WORKSPACE_ID: WS };
  const py = code => {
    const r = spawnSync('python3', ['-c', 'import sys, json, os, sqlite3\nsys.path.insert(0, sys.argv[1])\nimport host\n' + code, hostDir],
      { env, encoding: 'utf8', timeout: 20000 });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const prepare = (url, { signIn = false, extra = [] } = {}) => {
    const r = spawnSync('python3', [hostPy, 'prepare', url, ...extra],
      { env: signIn ? { ...env, TEHARNESS_COMPUTER_SIGN_IN: '1' } : env, encoding: 'utf8', timeout: 10000 });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim().match(/\[TEHarness computer: ([a-f0-9]{32})\]/)[1];
  };
  const request = id => JSON.parse(fs.readFileSync(path.join(temp, 'teharness-computer', id, 'request.json'), 'utf8'));
  const shared = py(`print(host.chromium_profile_for(${JSON.stringify(WS)}))`);
  return { temp, env, py, prepare, request, shared };
}

// A small cookie database with Chromium's column names.
const makeCookies = (py, file, rows) => py(`
p = ${JSON.stringify(file)}
os.makedirs(os.path.dirname(p), exist_ok=True)
db = sqlite3.connect(p)
db.execute('CREATE TABLE IF NOT EXISTS cookies (creation_utc INTEGER, host_key TEXT, top_frame_site_key TEXT, name TEXT, value TEXT, path TEXT, last_update_utc INTEGER, UNIQUE (host_key, top_frame_site_key, name, path))')
for row in json.loads(${JSON.stringify(JSON.stringify(rows))}):
    db.execute('INSERT OR REPLACE INTO cookies VALUES (?, ?, ?, ?, ?, ?, ?)', row)
db.commit(); db.close()`);
const cookieValue = (py, file, name) => py(`
db = sqlite3.connect(${JSON.stringify(file)})
row = db.execute('SELECT value FROM cookies WHERE name = ?', (${JSON.stringify(name)},)).fetchone()
print(row[0] if row else '')`);

test('every site of a workspace uses the same saved profile, kept on disk outside the card runtime', async t => {
  const { py, shared, temp } = await sandbox(t);
  assert.equal(py(`print(host.chromium_profile_for('ws-a', 'https://auth.tavily.com/u/login') == host.chromium_profile_for('ws-a', 'https://accounts.google.com/'))`), 'True');
  assert.equal(py(`print(host.chromium_profile_for('ws-a') == host.chromium_profile_for('ws-b'))`), 'False');
  assert.match(shared, /teharness\/sign-in\/[a-f0-9]{64}$/);
  assert.ok(shared.startsWith(path.join(temp, 'data')));
  assert.ok(!shared.includes('teharness-computer'));
});

test('first use copies the workspace Google profile, without its caches or locks, and leaves the old profile as it was', async t => {
  const { py, shared } = await sandbox(t);
  const legacy = py(`print(host.legacy_site_profile(${JSON.stringify(WS)}, 'accounts.google.com'))`);
  fs.mkdirSync(path.join(legacy, 'Default', 'Cache'), { recursive: true });
  fs.writeFileSync(path.join(legacy, 'Default', 'Preferences'), '{"marker":1}');
  fs.writeFileSync(path.join(legacy, 'Default', 'Cache', 'entry'), 'x');
  fs.symlinkSync('fixture-host-999999999', path.join(legacy, 'SingletonLock'));
  makeCookies(py, path.join(legacy, 'Default', 'Network', 'Cookies'), [[1, '.google.com', '', 'SID', 'google-session', '/', 10]]);
  const before = fs.readdirSync(legacy).sort();
  py(`host.ensure_browser_profile(host.chromium_profile_for(${JSON.stringify(WS)}), ${JSON.stringify(WS)})`);
  assert.equal(fs.readFileSync(path.join(shared, 'Default', 'Preferences'), 'utf8'), '{"marker":1}');
  assert.equal(cookieValue(py, path.join(shared, 'Default', 'Network', 'Cookies'), 'SID'), 'google-session');
  assert.equal(fs.existsSync(path.join(shared, 'Default', 'Cache')), false);
  assert.equal(fs.existsSync(path.join(shared, 'SingletonLock')), false);
  // The source is untouched.
  assert.deepEqual(fs.readdirSync(legacy).sort(), before);
  assert.equal(fs.readFileSync(path.join(legacy, 'Default', 'Cache', 'entry'), 'utf8'), 'x');
  assert.equal(fs.readlinkSync(path.join(legacy, 'SingletonLock')), 'fixture-host-999999999');
  // A profile that already exists is never replaced.
  fs.writeFileSync(path.join(shared, 'Default', 'Preferences'), '{"marker":2}');
  py(`host.ensure_browser_profile(host.chromium_profile_for(${JSON.stringify(WS)}), ${JSON.stringify(WS)})`);
  assert.equal(fs.readFileSync(path.join(shared, 'Default', 'Preferences'), 'utf8'), '{"marker":2}');
});

test('a card for another site beside an open card runs on a signed-in copy, and its newer cookies come back', async t => {
  const { py, prepare, request, shared, temp } = await sandbox(t);
  fs.mkdirSync(shared, { recursive: true });
  const sharedCookies = path.join(shared, 'Default', 'Network', 'Cookies');
  makeCookies(py, sharedCookies, [[1, '.google.com', '', 'SID', 'shared-session', '/', 10],
    [1, '.example.test', '', 'keep', 'shared-newer', '/', 50]]);
  const first = prepare('https://accounts.google.com/', { signIn: true });
  assert.equal(request(first).chromeProfileDir, undefined, 'the first card uses the shared profile itself');
  const second = prepare('https://auth.tavily.com/', { signIn: true });
  const copy = request(second).chromeProfileDir;
  assert.equal(copy, shared + '-' + second);
  assert.equal(fs.existsSync(path.join(temp, 'teharness-computer', first, 'closed')), false, 'the open card stays open');
  py(`host.ensure_browser_profile(${JSON.stringify(copy)}, ${JSON.stringify(WS)})`);
  const copyCookies = path.join(copy, 'Default', 'Network', 'Cookies');
  assert.equal(cookieValue(py, copyCookies, 'SID'), 'shared-session');
  // The card signs in to a new site and updates the Google cookie; one of its rows is older than the shared one.
  makeCookies(py, copyCookies, [[2, '.tavily.com', '', 'appSession', 'tavily-session', '/', 20],
    [1, '.google.com', '', 'SID', 'refreshed-session', '/', 30], [1, '.example.test', '', 'keep', 'copy-older', '/', 40]]);
  assert.ok(Number(py(`print(host.merge_cookies_back(${JSON.stringify(copy)}, ${JSON.stringify(WS)}))`)) >= 2);
  assert.equal(cookieValue(py, sharedCookies, 'appSession'), 'tavily-session');
  assert.equal(cookieValue(py, sharedCookies, 'SID'), 'refreshed-session');
  assert.equal(cookieValue(py, sharedCookies, 'keep'), 'shared-newer');
  assert.ok(fs.existsSync(copy), 'the copy is kept');
  // A form for a third site also leaves the open card running and gets its own copy.
  const form = prepare('https://portal.example.test/apply', { extra: ['--form'] });
  assert.equal(request(form).chromeProfileDir, shared + '-' + form);
  assert.equal(fs.existsSync(path.join(temp, 'teharness-computer', first, 'closed')), false);
});

test('the profile survives closing the card and a restart', async t => {
  const { py, prepare, request, shared, env, temp } = await sandbox(t);
  const id = prepare('https://accounts.google.com/', { signIn: true });
  py(`host.ensure_browser_profile(host.chromium_profile_for(${JSON.stringify(WS)}), ${JSON.stringify(WS)})`);
  fs.mkdirSync(path.join(shared, 'Default'), { recursive: true });
  fs.writeFileSync(path.join(shared, 'Default', 'Preferences'), '{"signedIn":true}');
  const closed = spawnSync('python3', [hostPy, 'close', id], { env, encoding: 'utf8', timeout: 10000 });
  assert.equal(closed.status, 0, closed.stderr);
  assert.equal(fs.existsSync(path.join(temp, 'teharness-computer', id, 'closed')), true);
  // A restart is a new process with the same data folder: it finds the same profile, unchanged.
  assert.equal(py(`print(host.chromium_profile_for(${JSON.stringify(WS)}, 'https://auth.tavily.com/'))`), shared);
  assert.equal(fs.readFileSync(path.join(shared, 'Default', 'Preferences'), 'utf8'), '{"signedIn":true}');
  // The next card for any site uses it directly once the first card is closed.
  const next = prepare('https://auth.tavily.com/', { signIn: true });
  assert.equal(request(next).chromeProfileDir, undefined);
});

test('a browser that already holds the profile is detected, and no second browser is started on it', async t => {
  const { py, prepare, request, shared } = await sandbox(t);
  fs.mkdirSync(shared, { recursive: true });
  fs.symlinkSync('fixture-host-' + process.pid, path.join(shared, 'SingletonLock'));
  assert.equal(py(`print(host.profile_in_use(${JSON.stringify(shared)}))`), 'True');
  const id = prepare('https://auth.tavily.com/', { signIn: true });
  assert.equal(request(id).chromeProfileDir, shared + '-' + id);
  // Merging back is refused while the shared profile is open.
  assert.equal(py(`print(host.merge_cookies_back(${JSON.stringify(shared + '-' + id)}, ${JSON.stringify(WS)}))`), '0');
  fs.unlinkSync(path.join(shared, 'SingletonLock'));
  fs.symlinkSync('fixture-host-999999999', path.join(shared, 'SingletonLock'));
  assert.equal(py(`print(host.profile_in_use(${JSON.stringify(shared)}))`), 'False');
});
