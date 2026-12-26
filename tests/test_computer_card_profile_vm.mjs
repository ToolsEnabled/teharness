// The saved browser VM for Computer Cards (owner, 2026-12-16): one MicroVM per workspace whose browser
// profile lives on an encrypted LUKS2 disk; sessions survive card close and VM restarts; one VM per profile;
// a second card reuses the running VM; sign-in cards drive their own tab in it.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  acquireProfileVmLock,
  attachedProfileCards,
  buildComputerMicroVmQemuArgs,
  computerProfileStoreDir,
  ensureComputerProfileDisk,
  ensureProfileVm,
  hasLuks2DiskHeader,
  markComputerProfileInitialized,
  openProfileVmTab,
  persistentProfileEnabled,
  persistentProfileSupported,
  profileVmExtraQemuArgs,
  profileVmKey,
  profileVmRuntimeDir,
  readProfileVmLock,
} from '../server/lib/computer-card-microvm.mjs';

const MICROVM = fileURLToPath(new URL('../server/lib/computer-card-microvm.mjs', import.meta.url));
const tmp = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const cryptsetup = ['/usr/sbin/cryptsetup', '/sbin/cryptsetup', '/usr/bin/cryptsetup'].find(p => fs.existsSync(p));

test('each workspace has its own saved profile key, store and runtime folder', t => {
  const state = tmp(t, 'th-profile-vm-');
  assert.equal(profileVmKey('ws-personal'), profileVmKey('ws-personal'));
  assert.notEqual(profileVmKey('ws-personal'), profileVmKey('ws-other'));
  assert.match(profileVmKey('ws-personal'), /^[a-f0-9]{24}$/);
  assert.equal(computerProfileStoreDir(state, 'ws-personal'), path.join(state, 'computer-profiles', profileVmKey('ws-personal')));
  assert.equal(profileVmRuntimeDir('/run/x/teharness-computer', 'ws-personal'),
    path.join('/run/x/teharness-computer', '.profile-vms', profileVmKey('ws-personal')));
  assert.equal(persistentProfileEnabled({ workspace: 'ws-personal' }, {}), true);
  assert.equal(persistentProfileEnabled({ workspace: 'ws-personal', persistentProfile: false }, {}), false);
  assert.equal(persistentProfileEnabled({ workspace: 'ws-personal' }, { TEHARNESS_COMPUTER_PERSISTENT_PROFILE: '0' }), false);
  assert.equal(persistentProfileEnabled({ workspace: '../x y' }, {}), false);
  assert.equal(persistentProfileSupported({ ready: true, manifest: { features: { persistentProfile: true } } }), true);
  assert.equal(persistentProfileSupported({ ready: true, manifest: {} }), false);
});

test('the profile VM attaches the encrypted disk as the third drive with private key and control ports', () => {
  const image = { vmlinuz: '/i/k', initramfs: '/i/r', rootfs: '/i/root.sqsh' };
  const args = [...buildComputerMicroVmQemuArgs({ image, configDisk: '/r/cfg', rfbPort: 5901, cdpPort: 9333, serialLogPath: '/r/log' }),
    ...profileVmExtraQemuArgs({ diskPath: '/s/profile.luks2', keySocketPath: '/r/key.sock', controlSocketPath: '/r/control.sock' })];
  const drives = args.filter((a, i) => args[i - 1] === '-drive');
  assert.equal(drives.length, 3);
  assert.match(drives[0], /^file=\/i\/root\.sqsh,.*readonly=on/);
  assert.match(drives[1], /^file=\/r\/cfg,.*readonly=on/);
  assert.match(drives[2], /^file=\/s\/profile\.luks2,format=raw,if=virtio/);
  assert.doesNotMatch(drives[2], /readonly/);
  assert.ok(args.includes('virtserialport,chardev=tekey,name=te.profile-key'));
  assert.ok(args.includes('virtserialport,chardev=tectl,name=te.control'));
  assert.ok(args.some(a => a === 'socket,id=tekey,path=/r/key.sock,server=on,wait=off'));
  assert.ok(args.some(a => /hostfwd=tcp:127\.0\.0\.1:9333-:9222/.test(a)));
});

test('the profile disk is LUKS2, private, created once, and its key is stored only wrapped', { skip: !cryptsetup && 'cryptsetup not installed' }, t => {
  const state = tmp(t, 'th-profile-disk-');
  const env = { ...process.env, PATH: `${process.env.PATH}:/usr/sbin:/sbin` };
  const first = ensureComputerProfileDisk({ stateDir: state, workspaceId: 'ws-disk-test', env, sizeMiB: 64 });
  try {
    assert.equal(first.fresh, true);
    assert.equal(hasLuks2DiskHeader(first.diskPath), true);
    assert.equal(fs.statSync(first.diskPath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(first.storeDir).mode & 0o777, 0o700);
    const envelope = fs.readFileSync(path.join(first.storeDir, 'key-envelope.json'), 'utf8');
    assert.equal(envelope.includes(first.key.toString('hex')), false);
    assert.equal(envelope.includes(first.key.toString('base64')), false);
    const header = fs.readFileSync(first.diskPath).subarray(0, 4 << 20);
    assert.equal(header.includes(Buffer.from(first.key.toString('hex'))), false);
    // The key opens the disk; a wrong key does not.
    const ok = spawnSync(cryptsetup, ['open', '--test-passphrase', '--type', 'luks2', '--key-file', '-', first.diskPath], { input: first.key.toString('hex') });
    assert.equal(ok.status, 0, String(ok.stderr));
    const bad = spawnSync(cryptsetup, ['open', '--test-passphrase', '--type', 'luks2', '--key-file', '-', first.diskPath], { input: 'f'.repeat(64) });
    assert.notEqual(bad.status, 0);
    const ino = fs.statSync(first.diskPath).ino;
    markComputerProfileInitialized(first.storeDir, first.diskPath);
    const again = ensureComputerProfileDisk({ stateDir: state, workspaceId: 'ws-disk-test', env, sizeMiB: 64 });
    assert.equal(fs.statSync(again.diskPath).ino, ino, 'an existing disk is never replaced');
    assert.equal(again.fresh, false);
    assert.equal(again.key.equals(first.key), true);
    again.key.fill(0);
  } finally {
    first.key.fill(0);
  }
});

test('only one VM can hold a saved profile; a lock left by a stopped VM is taken over', t => {
  const store = tmp(t, 'th-profile-lock-');
  const lock = acquireProfileVmLock(store);
  assert.equal(readProfileVmLock(store).alive, true);
  assert.throws(() => acquireProfileVmLock(store), err => err.code === 'profile_vm_busy');
  lock.release();
  assert.equal(readProfileVmLock(store).exists, false);
  let boot = '';
  try { boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch {}
  fs.writeFileSync(path.join(store, 'vm.lock'), JSON.stringify({ pid: 999999999, boot }));
  const taken = acquireProfileVmLock(store);
  assert.equal(JSON.parse(fs.readFileSync(path.join(store, 'vm.lock'), 'utf8')).pid, process.pid);
  taken.release();
  fs.writeFileSync(path.join(store, 'vm.lock'), JSON.stringify({ pid: process.pid, boot: 'an-earlier-boot' }));
  const afterReboot = acquireProfileVmLock(store);
  afterReboot.release();
});

test('the VM counts only open cards whose runner is alive as attached', t => {
  const base = tmp(t, 'th-profile-cards-');
  const key = profileVmKey('ws-count');
  const card = (id, { profileVm = key, closed = false, pid = process.pid } = {}) => {
    const dir = path.join(base, id);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'request.json'), JSON.stringify({ workspace: 'ws-count', microvm: { profileVm } }));
    fs.writeFileSync(path.join(dir, 'pid'), String(pid));
    if (closed) fs.writeFileSync(path.join(dir, 'closed'), '');
  };
  card('a'.repeat(32));
  card('b'.repeat(32), { closed: true });
  card('c'.repeat(32), { pid: 999999999 });
  card('d'.repeat(32), { profileVm: profileVmKey('ws-elsewhere') });
  assert.equal(attachedProfileCards(base, key), 1);
});

// Real KVM run: TEHARNESS_TEST_PROFILE_VM_IMAGE_DIR names a Computer Card image with saved-profile support.
const imageDir = process.env.TEHARNESS_TEST_PROFILE_VM_IMAGE_DIR || '';
test('saved browser VM: sessions survive a VM restart, a second card reuses it, one VM per profile, sign-in drives its tab',
  { skip: !imageDir && 'set TEHARNESS_TEST_PROFILE_VM_IMAGE_DIR to run the KVM test', timeout: 300_000 }, async t => {
    // Short folder (UNIX socket paths are limited to 108 bytes). One cleanup hook stops every VM this test
    // started before removing the folder.
    const root = fs.mkdtempSync('/tmp/thvm-');
    const runners = new Set();
    const waitGone = async pid => {
      for (let i = 0; i < 400; i++) {
        try { process.kill(pid, 0); } catch { return true; }
        await new Promise(r => setTimeout(r, 100));
      }
      return false;
    };
    t.after(async () => {
      for (const pid of runners) {
        try { process.kill(pid, 'SIGTERM'); } catch {}
        await waitGone(pid);
      }
      fs.rmSync(root, { recursive: true, force: true });
    });
    const base = path.join(root, 'teharness-computer');
    const state = path.join(root, 'state');
    fs.mkdirSync(base, { mode: 0o700 });
    fs.mkdirSync(state, { mode: 0o700 });
    const ws = 'ws-kvm-test';
    const env = { ...process.env, XDG_RUNTIME_DIR: root, TEHARNESS_STRICT_RUNTIME_DIR: '1', TEHARNESS_STATE_DIR: state,
      TEHARNESS_COMPUTER_MICROVM_IMAGE_DIR: imageDir, TEHARNESS_COMPUTER_NO_SYSTEMD: '1', PATH: `${process.env.PATH}:/usr/sbin:/sbin`,
      TEHARNESS_COMPUTER_PROFILE_DISK_MIB: '512' };
    const vmDir = profileVmRuntimeDir(base, ws);
    const stopVm = async () => {
      const pid = Number(fs.readFileSync(path.join(vmDir, 'pid'), 'utf8'));
      process.kill(pid, 'SIGTERM');
      assert.ok(await waitGone(pid), 'the saved browser VM did not stop');
    };
    const cdp = async (port, method, params = {}) => {
      const info = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
      const u = new URL(info.webSocketDebuggerUrl);
      u.hostname = '127.0.0.1';
      u.port = String(port);
      const sock = new WebSocket(u.href);
      await new Promise((resolve, reject) => { sock.onopen = resolve; sock.onerror = reject; });
      const reply = await new Promise(resolve => {
        sock.onmessage = ev => { const m = JSON.parse(String(ev.data)); if (m.id === 1) resolve(m); };
        sock.send(JSON.stringify({ id: 1, method, params }));
      });
      sock.close();
      assert.equal(reply.error, undefined, JSON.stringify(reply.error));
      return reply.result;
    };

    const vm1 = await ensureProfileVm({ workspaceId: ws, runtimeRoot: base, stateDir: state, env, timeoutMs: 90_000 });
    runners.add(vm1.pid);
    const marker = 'saved-session-' + Date.now();
    await cdp(vm1.cdpPort, 'Storage.setCookies', { cookies: [{ name: 'th_saved', value: marker, domain: 'example.test', path: '/',
      secure: true, expires: Math.floor(Date.now() / 1000) + 86400 * 30 }] });

    // A second card reuses the running VM and gets its own tab.
    const vm2 = await ensureProfileVm({ workspaceId: ws, runtimeRoot: base, stateDir: state, env });
    assert.equal(vm2.pid, vm1.pid);
    assert.equal(vm2.qemuPid, vm1.qemuPid);
    const tab = await openProfileVmTab(vm1.cdpPort, 'about:blank');
    assert.match(tab, /^[A-F0-9]{32}$/i);

    // One VM per profile: a second runner for the same workspace refuses.
    const second = spawnSync(process.execPath, [MICROVM, 'profile-run', ws, base, state], { env, encoding: 'utf8', timeout: 60_000 });
    assert.notEqual(second.status, 0);
    assert.match(second.stderr, /already open in another VM/);

    // A sign-in card drives only its own tab in the VM through the bounded sign-in socket.
    const cardId = 'f'.repeat(32);
    const card = path.join(base, cardId);
    fs.mkdirSync(card, { mode: 0o700 });
    fs.writeFileSync(path.join(card, 'request.json'), JSON.stringify({ url: 'https://example.com/', workspace: ws, backend: 'microvm', assisted: true, stateDir: state }));
    const attach = spawn(process.execPath, [MICROVM, 'attach', cardId, base, state], { env, stdio: 'ignore' });
    t.after(() => { try { attach.kill('SIGTERM'); } catch {} });
    for (let i = 0; i < 300 && !fs.existsSync(path.join(card, 'ready')); i++) await new Promise(r => setTimeout(r, 100));
    assert.ok(fs.existsSync(path.join(card, 'ready')));
    assert.ok(fs.lstatSync(path.join(card, 'rfb')).isSocket());
    const req = JSON.parse(fs.readFileSync(path.join(card, 'request.json'), 'utf8'));
    assert.equal(req.microvm.profileVm, profileVmKey(ws));
    assert.equal(req.microvm.qemuPid, vm1.qemuPid);
    const reply = await new Promise((resolve, reject) => {
      const s = net.createConnection(path.join(card, 'sign-in.sock'));
      let out = '';
      s.on('data', d => { out += d; });
      s.on('end', () => resolve(JSON.parse(out)));
      s.on('error', reject);
      s.write(JSON.stringify({ action: 'observe' }) + '\n');
    });
    assert.equal(typeof reply.state, 'string');
    assert.equal(attachedProfileCards(base, profileVmKey(ws)), 1);
    fs.writeFileSync(path.join(card, 'closed'), '');
    await new Promise(resolve => attach.once('exit', resolve));
    assert.ok(fs.existsSync(path.join(vmDir, 'ready')), 'closing a card leaves the VM running');

    // Stop the VM (as on host shutdown) and start it again: the session is still there.
    await stopVm();
    const serial = fs.readFileSync(path.join(vmDir, 'microvm-serial.log'), 'utf8');
    assert.match(serial, /COMPUTER_MICROVM_PROFILE_CLOSED/);
    const disk = path.join(computerProfileStoreDir(state, ws), 'profile.luks2');
    assert.equal(hasLuks2DiskHeader(disk), true);
    const vm3 = await ensureProfileVm({ workspaceId: ws, runtimeRoot: base, stateDir: state, env, timeoutMs: 90_000 });
    runners.add(vm3.pid);
    assert.notEqual(vm3.qemuPid, vm1.qemuPid);
    const { cookies } = await cdp(vm3.cdpPort, 'Storage.getCookies');
    assert.equal(cookies.find(c => c.name === 'th_saved')?.value, marker);
    await stopVm();
    // Encrypted at rest: the session value is not readable in the disk file.
    const fd = fs.openSync(disk, 'r');
    try {
      const chunk = Buffer.alloc(8 << 20);
      const needle = Buffer.from(marker);
      for (let pos = 0; ; pos += chunk.length - needle.length) {
        const n = fs.readSync(fd, chunk, 0, chunk.length, pos);
        if (n <= 0) break;
        assert.equal(chunk.subarray(0, n).includes(needle), false);
        if (n < chunk.length) break;
      }
    } finally {
      fs.closeSync(fd);
    }
  });
