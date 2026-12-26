/**
 * selftest.mjs — containment self-test for /screen-control.
 *
 * Runs entirely inside a temp state dir with a FAKE adapter: it verifies the
 * permission lifecycle, single-holder queue, revocation, protected-window rule
 * and coordinate bounds WITHOUT touching the real screen. Safe to run anywhere.
 *
 * `node bin/screen-control.mjs selftest` runs this and prints JSON.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createScreenHost } from '../lib/host.mjs';
import { createScreenPermissions } from '../lib/permissions.mjs';
import { windowPolicy } from '../lib/protected-window.mjs';

function fakeAdapter({ geo = { width: 1920, height: 1080 } } = {}) {
  const calls = [];
  return {
    kind: 'fake',
    calls,
    supported: () => ({ supported: true }),
    ruleText: 'fake rule',
    geometry: async () => geo,
    capture: async (input) => { calls.push(['capture', input]); return { path: '/tmp/fake.png', bytes: 1, screen: geo, image: geo, scale: 1 }; },
    listWindows: async () => { calls.push(['list_windows']); return [{ windowId: '0x1', title: 'Files', withheld: false }]; },
    windowGeometry: async (id) => ({ windowId: id, x: 0, y: 0, width: 100, height: 100, title: 'Files' }),
    activateWindow: async (id) => { calls.push(['activate', id]); return { activated: true, windowId: id, title: 'Files' }; },
    movePointer: async (x, y) => { calls.push(['move', x, y]); },
    click: async (a) => { calls.push(['click', a]); },
    drag: async (a) => { calls.push(['drag', a]); },
    scroll: async (a) => { calls.push(['scroll', a]); },
    typeText: async (t) => { calls.push(['type', t]); },
    pressKey: async (k) => { calls.push(['key', k]); },
  };
}

export async function runSelfTest({ stateDir } = {}) {
  const dir = stateDir || fs.mkdtempSync(path.join(os.tmpdir(), 'screen-control-test-'));
  const results = [];
  const check = (name, fn) => fn().then(
    () => results.push({ name, ok: true }),
    (err) => results.push({ name, ok: false, error: String(err?.message || err) }),
  );
  const assert = (cond, msg) => { if (!cond) throw new Error(msg || 'assertion failed'); };

  // 1. Permission store: fail-closed lifecycle.
  await check('permissions: add/has/remove/clear', async () => {
    const pdir = path.join(dir, 'perm1');
    const p = createScreenPermissions({ directory: pdir });
    p.add({ sessionId: 's1', agentId: 'a', label: 'l', grantedAt: new Date().toISOString() });
    assert(p.has('s1'), 's1 should be remembered');
    const mode = fs.statSync(p.file).mode & 0o777;
    assert(mode === 0o600, `store mode must be 0600, got 0${mode.toString(8)}`);
    p.remove('s1');
    assert(!p.has('s1'), 's1 should be gone');
    let threw = false;
    try { fs.writeFileSync(p.file, 'not json'); p.read(); } catch { threw = true; }
    assert(threw, 'corrupt store must fail closed');
  });

  // 2. Protected-window rule.
  await check('protected rule: withheld + browser exception', async () => {
    assert(windowPolicy({ title: 'Gmail - Sign in' }).allowed === false, 'sign-in must be withheld');
    assert(windowPolicy({ title: 'my password document' }).allowed === false, 'password must be withheld');
    const ok = windowPolicy({ title: 'Sign in', program: 'google-chrome' }, { allowSignIn: true });
    assert(ok.allowed === true, 'browser sign-in exception failed');
    assert(windowPolicy({ title: 'Sign in' }, { allowSignIn: true }).allowed === false, 'non-browser sign-in must stay withheld');
  });

  // 3. Host: off by default, grant, control, revoke.
  await check('host: off -> grant -> control -> revoke', async () => {
    const hdir = path.join(dir, 'host1');
    const host = createScreenHost({ adapter: fakeAdapter(), stateDir: hdir, idleReleaseMs: 60_000 });
    const st0 = host.status('sess-a');
    assert(st0.enabled === false && st0.state === 'off', 'must start off');
    host.grantAccess({ sessionId: 'sess-a', agentId: 'agent-a' });
    const st1 = host.status('sess-a');
    assert(st1.enabled === true, 'grant must enable');
    const shot = await host.control('sess-a', { action: 'screenshot' });
    assert(shot.status === 'completed' && shot.path === '/tmp/fake.png', 'screenshot must complete');
    host.revokeSession('sess-a');
    const st2 = host.status('sess-a');
    assert(st2.enabled === false, 'revoke must disable');
    let threw = false;
    try { await host.control('sess-a', { action: 'screenshot' }); } catch (e) { threw = e.code === 'SCREEN_ACCESS_OFF'; }
    assert(threw, 'control after revoke must fail with SCREEN_ACCESS_OFF');
    host.close();
  });

  // 4. Single holder: second session is refused while first controls.
  await check('host: single-holder enforcement', async () => {
    const hdir = path.join(dir, 'host2');
    const host = createScreenHost({ adapter: fakeAdapter(), stateDir: hdir, idleReleaseMs: 60_000 });
    host.grantAccess({ sessionId: 'a' });
    host.grantAccess({ sessionId: 'b' });
    await host.control('a', { action: 'screenshot' }); // a claims control
    const stB = host.status('b');
    assert(stB.ownsControl === false, 'b must not own control while a holds it');
    host.revokeAll();
    host.close();
  });

  // 5. Coordinate bounds.
  await check('host: coordinate bounds', async () => {
    const hdir = path.join(dir, 'host3');
    const host = createScreenHost({ adapter: fakeAdapter(), stateDir: hdir, idleReleaseMs: 60_000 });
    host.grantAccess({ sessionId: 'a' });
    let threw = false;
    try { await host.control('a', { action: 'click', x: 5000, y: 10 }); } catch (e) { threw = e.code === 'SCREEN_COORDS_OUT_OF_BOUNDS'; }
    assert(threw, 'out-of-bounds click must be rejected');
    host.close();
  });

  // 6. Containment: host writes only inside its state dir.
  await check('containment: writes stay inside stateDir', async () => {
    const hdir = path.join(dir, 'host4');
    fs.mkdirSync(hdir, { recursive: true, mode: 0o700 });
    const before = new Set(fs.readdirSync(hdir));
    const host = createScreenHost({ adapter: fakeAdapter(), stateDir: hdir });
    host.grantAccess({ sessionId: 'a' });
    await host.control('a', { action: 'screenshot' });
    host.revokeAll();
    const after = fs.readdirSync(hdir);
    for (const f of after) assert(f.startsWith('screen-permissions') || f.startsWith('screen-control-actions'), `unexpected file in stateDir: ${f}`);
    host.close();
  });

  const ok = results.every((r) => r.ok);
  return { ok, dir, passed: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results };
}

const isMain = Boolean(process.argv[1]) && (() => {
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(path.resolve(process.argv[1]));
  } catch {
    return false;
  }
})();
if (isMain) {
  runSelfTest().then((r) => { console.log(JSON.stringify(r, null, 2)); process.exitCode = r.ok ? 0 : 1; });
}
