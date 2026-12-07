import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { rmDirResilient } from './helpers/cleanup.mjs';
import net from 'node:net';
import { once, EventEmitter } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import WebSocket from '../tui/computer/ws/index.js';
import { fileURLToPath } from 'node:url';
import { loadTui } from './ui-vm.mjs';

test('main and side computer cards launch only on activation, including after repaint', () => {
  const launches = [];
  const child = new EventEmitter();
  child.unref = () => {};
  const tui = loadTui({globals: {
    path, setTimeout: () => ({unref() {}}), setInterval: () => ({unref() {}}),
    spawn(command, args) { launches.push(args); return child; },
  }});
  Object.assign(tui.ui, {connected:true, view:'leads', showSideChats:true});
  const ids = ['a'.repeat(32), 'b'.repeat(32)];
  const leads = ['main', 'side'].map((name, i) => ({
    id:'lead-' + name, name, provider:'codex', model:'example', status:'ready', branch:'main',
    workspaceId:null, messages:[{id:'msg-' + name, role:'assistant', streaming:false,
      at:new Date().toISOString(), text:'Continue when ready.\n[TEHarness computer: '+ids[i]+']'}],
  }));
  tui.ui.server = {activeLeadId:leads[0].id, sideLeadIds:[leads[1].id], leads,
    execMode:'live-cli', providers:{codex:{id:'codex',name:'Codex',short:'CDX'}}};
  const draw = () => tui.buildFrame(140,34).map(tui.stripAnsi).join('\n');
  draw();
  assert.match(draw(), /Open browser · click or \/computer/);
  assert.equal(launches.length,0);
  const click = label => tui.ui.hitBoxes.find(item => item.label === label).action();
  click('OpenComputer');
  click('OpenComputer');
  assert.equal(launches.length,1);
  assert.equal(path.basename(launches[0][0]),'viewer.mjs');
  assert.equal(launches[0][1],ids[0]);
  click('OpenSideComputer');
  assert.equal(launches[1][1],ids[1]);
});

test('CLI prepare stores a private request and cancellation precedes launch', async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'th-card-'));
  const bus = net.createServer();
  bus.listen(path.join(temp,'bus'));
  await once(bus, 'listening');
  t.after(async () => {
    await new Promise(resolve => bus.close(resolve));
    rmDirResilient(temp);
  });
  const env = {...process.env, HOME:temp, XDG_CONFIG_HOME:temp, XDG_RUNTIME_DIR:temp};
  const cli = fileURLToPath(new URL('../bin/teharness.mjs',import.meta.url));
  const run = (...args) => spawnSync(process.execPath,[cli,'computer',...args],{env,encoding:'utf8',timeout:25_000});
  const prepared = run('prepare','https://example.test/');
  assert.equal(prepared.status,0,prepared.stderr);
  const [,id] = prepared.stdout.trim().match(/^\[TEHarness computer: ([a-f0-9]{32})\]$/);
  const dir = path.join(temp,'teharness-computer',id);
  assert.deepEqual(fs.readdirSync(dir),['request.json']);
  assert.equal(fs.statSync(path.join(dir,'request.json')).mode & 0o777,0o600);
  assert.equal(run('close',id).status,0);
  assert.notEqual(run('stream',id).status,0);
  assert.equal(fs.existsSync(path.join(dir,'rfb')),false);

  const badProfile = path.join(temp, 'empty-export');
  fs.mkdirSync(badProfile, { mode: 0o700 });
  assert.notEqual(run('prepare', 'https://example.test/', '--profile-dir', badProfile).status, 0);

  const goodProfile = path.join(temp, 'vault-export');
  fs.mkdirSync(goodProfile, { mode: 0o700 });
  fs.writeFileSync(path.join(goodProfile, 'cookies.sqlite'), 'synthetic-sqlite-fixture', { mode: 0o600 });
  const withProfile = run('prepare', 'https://example.test/inbox', '--profile-dir', goodProfile);
  assert.equal(withProfile.status, 0, withProfile.stderr);
  const [, profileCardId] = withProfile.stdout.trim().match(/^\[TEHarness computer: ([a-f0-9]{32})\]$/);
  const reqJson = JSON.parse(fs.readFileSync(path.join(temp, 'teharness-computer', profileCardId, 'request.json'), 'utf8'));
  assert.equal(reqJson.profileDir, fs.realpathSync(goodProfile));
  assert.equal(reqJson.profile, null);
  assert.equal(run('close', profileCardId).status, 0);
});

test('framed viewer exchanges its local launch file once and connects the selected card over SSH', async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'th-view-'));
  const watch = fs.watch(temp);
  const opened = new Promise(resolve => watch.on('change', (_,name) => {
    if (name === 'launch-ready') resolve();
  }));
  // Record only the launch file supplied to Firefox. Exercise the actual HTTP
  // server, packaged renderer, WebSocket and child-process bridge.
  fs.writeFileSync(path.join(temp,'firefox'),'#!/bin/sh\nprintf "%s" "$2" > "$HOME/opened"\ntouch "$HOME/launch-ready"\n',{mode:0o700});
  fs.writeFileSync(path.join(temp,'ssh'),'#!/bin/sh\nprintf "%s\\n" "$@" > "$HOME/routed"\nprintf "RFB 003.008\\n"\ncat >/dev/null\n',{mode:0o700});
  const id = 'c'.repeat(32);
  const child = spawn(process.execPath,[fileURLToPath(new URL('../tui/computer/viewer.mjs',import.meta.url)),id],
    {env:{...process.env,HOME:temp,TMPDIR:temp,PATH:temp+':'+process.env.PATH,TEHARNESS_COMPUTER_HOST:'test-host',SSH_TTY:'',SSH_CONNECTION:''},stdio:'ignore'});
  const exited = once(child,'exit');
  let socket, timeout;
  t.after(async () => {
    clearTimeout(timeout); watch.close(); socket?.terminate(); child.kill(); await exited;
    rmDirResilient(temp);
  });
  await Promise.race([opened,new Promise((_,reject) => {timeout=setTimeout(()=>reject(Error('Firefox launcher did not run')),5000);})]);
  const bootstrap = fileURLToPath(fs.readFileSync(path.join(temp,'opened'),'utf8'));
  const entry = fs.readFileSync(bootstrap,'utf8').match(/url=(http:[^"]+)/)[1];
  const initial = await fetch(entry);
  assert.equal(initial.status,200);
  assert.equal(fs.existsSync(bootstrap),false);
  assert.equal((await fetch(entry)).status,403);
  const mount = (await initial.text()).match(/location.replace\("([^"]+)"\)/)[1];
  const url = new URL(mount,entry);
  const cookie = initial.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(url)).status,403);
  for (const item of ['', 'frame.css','frame.js','novnc/view.html','novnc/core/rfb.js']) {
    assert.equal((await fetch(new URL(item,url),{headers:{cookie}})).status,200,item);
  }
  assert.equal(fs.existsSync(path.join(temp,'routed')),false);
  const endpoint = new URL('api/computer/socket',url);
  endpoint.protocol='ws:';
  socket=new WebSocket(endpoint,{origin:url.origin,headers:{cookie}});
  const [greeting] = await once(socket,'message');
  assert.equal(greeting.toString(),'RFB 003.008\n');
  assert.match(fs.readFileSync(path.join(temp,'routed'),'utf8'),new RegExp('computer stream ' + id));
});

test('an SSH terminal targets its paired viewer on activation and checks it without launching a browser', t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'th-paired-'));
  t.after(() => rmDirResilient(temp));
  const config = path.join(temp,'teharness');
  fs.mkdirSync(config);
  fs.writeFileSync(path.join(config,'computer-viewers.json'),JSON.stringify({'192.0.2.10':'terminal'}));
  fs.writeFileSync(path.join(temp,'ssh'),'#!/bin/sh\nprintf "%s\\n" "$@"\n',{mode:0o700});
  const cli = fileURLToPath(new URL('../tui/computer/viewer.mjs',import.meta.url));
  const env = {...process.env,XDG_CONFIG_HOME:temp,PATH:temp+':'+process.env.PATH,
    SSH_TTY:'/dev/pts/1',SSH_CONNECTION:'192.0.2.10 2222 192.0.2.20 22',DISPLAY:'',WAYLAND_DISPLAY:''};
  const run = arg => spawnSync(process.execPath,[cli,arg],{env,encoding:'utf8'});
  for (const arg of ['--check','e'.repeat(32)]) {
    const result = run(arg);
    assert.equal(result.status,0,result.stderr);
    assert.match(result.stdout,/StrictHostKeyChecking=yes/);
    assert.match(result.stdout,/\nterminal\n/);
    assert.ok(result.stdout.includes('teharness-view '+arg+';'));
  }
  env.SSH_CONNECTION='192.0.2.11 2222 192.0.2.20 22';
  assert.notEqual(run('--check').status,0);
});

test('computer viewer renders full-bleed fullscreen in Firefox without modal borders or backdrop', () => {
  const computerDir = fileURLToPath(new URL('../tui/computer/', import.meta.url));
  const html = fs.readFileSync(path.join(computerDir, 'frame.html'), 'utf8');
  const css = fs.readFileSync(path.join(computerDir, 'frame.css'), 'utf8');
  const hostPy = fs.readFileSync(path.join(computerDir, 'host.py'), 'utf8');

  assert.match(html, /src="novnc\/view\.html\?work=0"/);
  assert.doesNotMatch(html, /ws-backdrop|data-view="popup"|computer-toolbar/);
  assert.match(css, /\.computer-frame\s*\{[^}]*inset:\s*0;[^}]*width:\s*100%;[^}]*height:\s*100%;[^}]*border:\s*0;/s);
  assert.match(css, /\.computer-stage\s*\{[^}]*border:\s*0;[^}]*border-radius:\s*0;[^}]*box-shadow:\s*none;/s);
  assert.doesNotMatch(css, /92vw|84dvh|inset 0 0 0 2px/);
  assert.match(hostPy, /maximized_vert,maximized_horz/);
  assert.match(hostPy, /datareporting\.policy\.firstRunURL/);
  assert.match(hostPy, /'-url',url/);

  const pyCheck = spawnSync('python3', ['-B', '-c', 'import sys; compile(open(sys.argv[1], "rb").read(), sys.argv[1], "exec")', path.join(computerDir, 'host.py')], { encoding: 'utf8' });
  assert.equal(pyCheck.status, 0, pyCheck.stderr);
});

test('host.py places per-session Xauthority at $XDG_RUNTIME_DIR/xauth_* for snap/AppArmor browsers and uses stable current path', async () => {
  const hostPy = fileURLToPath(new URL('../tui/computer/host.py', import.meta.url));
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-host-xauth-')));
  const busSock = path.join(temp, 'bus');
  const bus = net.createServer();
  await new Promise((resolve) => bus.listen(busSock, resolve));
  try {
    const relDir = path.join(temp, 'releases', '20261204T220056Z', 'tui', 'computer');
    const oldDir = path.join(temp, 'releases', '20261204T182746Z', 'tui', 'computer');
    fs.mkdirSync(relDir, { recursive: true });
    fs.mkdirSync(oldDir, { recursive: true });
    fs.writeFileSync(path.join(relDir, 'host.py'), '# active\n');
    fs.writeFileSync(path.join(oldDir, 'host.py'), '# stale\n');
    fs.symlinkSync(path.join(temp, 'releases', '20261204T220056Z'), path.join(temp, 'current'));

    const sessionId = 'a'.repeat(32);
    const runtimeDir = path.join(temp, 'teharness-computer', sessionId);
    fs.mkdirSync(runtimeDir, { recursive: true });
    const expectedXauth = path.join(temp, 'xauth_teharness_' + sessionId);
    fs.writeFileSync(expectedXauth, 'cookie', { mode: 0o600 });

    const py = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('host', sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
sid = sys.argv[2]
xp = str(mod.xauth_path(sid))
active_stable = mod.stable_host_script(sys.argv[3])
stale_stable = mod.stable_host_script(sys.argv[4])
mod.close_session(sid)
print(json.dumps({'xauth': xp, 'active': active_stable, 'stale': stale_stable}))
`;
    const res = spawnSync(
      'python3',
      ['-B', '-c', py, hostPy, sessionId, path.join(relDir, 'host.py'), path.join(oldDir, 'host.py')],
      { env: { ...process.env, XDG_RUNTIME_DIR: temp }, encoding: 'utf8' },
    );
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout.trim());
    assert.equal(out.xauth, expectedXauth);
    assert.match(path.basename(out.xauth), /^xauth_teharness_[a-f0-9]{32}$/);
    assert.equal(fs.existsSync(expectedXauth), false, 'close_session must remove per-session xauth file');
    assert.equal(out.active, path.join(temp, 'current', 'tui', 'computer', 'host.py'));
    assert.equal(out.stale, fs.realpathSync(path.join(oldDir, 'host.py')));
  } finally {
    await new Promise((resolve) => bus.close(resolve));
    rmDirResilient(temp);
  }
});

test('host.py isolates native Firefox D-Bus and disables xdg-desktop-portal in env and user.js', () => {
  const hostPy = fileURLToPath(new URL('../tui/computer/host.py', import.meta.url));
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-host-dbus-')));
  try {
    const freshProfile = path.join(temp, 'fresh-profile');
    const existingProfile = path.join(temp, 'existing-profile');
    fs.mkdirSync(freshProfile, { recursive: true });
    fs.mkdirSync(existingProfile, { recursive: true });
    fs.writeFileSync(path.join(existingProfile, 'user.js'), 'user_pref("custom.keep", true);\nuser_pref("browser.aboutwelcome.enabled", false);\n');
    const fakeSnapShim = path.join(temp, 'firefox-snap-shim');
    const fakeNativeBin = path.join(temp, 'firefox-native');
    const fakeSnapTarget = path.join(temp, 'snap-firefox');
    fs.writeFileSync(fakeSnapShim, '#!/bin/sh\nexec /snap/bin/firefox "$@"\n');
    fs.writeFileSync(fakeNativeBin, '#!/bin/sh\necho native\n');
    fs.writeFileSync(fakeSnapTarget, '');

    const py = `
import importlib.util, json, pathlib, sys
spec = importlib.util.spec_from_file_location('host', sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
fresh = pathlib.Path(sys.argv[2])
existing = pathlib.Path(sys.argv[3])
mod.write_firefox_user_js(fresh)
mod.write_firefox_user_js(existing)
mod.write_firefox_user_js(existing)  # idempotent
base_env = {
    'DISPLAY': ':101',
    'DBUS_SESSION_BUS_ADDRESS': 'unix:path=/tmp/private-dbus-123',
    'DBUS_STARTER_ADDRESS': 'unix:path=/tmp/th-fixture-host-bus',
    'DBUS_STARTER_BUS_TYPE': 'session',
    'AT_SPI_BUS_ADDRESS': 'unix:path=/tmp/th-fixture-atspi-bus',
}
native_env = mod.firefox_browser_env(base_env, is_chrome=False, is_snap=False, host_bus_path='/tmp/th-fixture-host-bus')
snap_env = mod.firefox_browser_env(base_env, is_chrome=False, is_snap=True, host_bus_path='/tmp/th-fixture-host-bus')
chrome_env = mod.firefox_browser_env(base_env, is_chrome=True, is_snap=True, host_bus_path='/tmp/th-fixture-host-bus')
print(json.dumps({
    'fresh': (fresh / 'user.js').read_text(encoding='utf-8'),
    'existing': (existing / 'user.js').read_text(encoding='utf-8'),
    'nativeEnv': native_env,
    'snapEnv': snap_env,
    'chromeEnv': chrome_env,
    'shimDetected': mod.is_snap_firefox(sys.argv[4], sys.argv[6]),
    'nativeDetected': mod.is_snap_firefox(sys.argv[5], sys.argv[6]),
    'noSnapDetected': mod.is_snap_firefox(sys.argv[4], sys.argv[6] + '.missing'),
}))
`;
    const res = spawnSync(
      'python3',
      ['-B', '-c', py, hostPy, freshProfile, existingProfile, fakeSnapShim, fakeNativeBin, fakeSnapTarget],
      { encoding: 'utf8', timeout: 25_000 },
    );
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout.trim());

    for (const key of [
      'widget.use-xdg-desktop-portal.file-picker',
      'widget.use-xdg-desktop-portal.mime-handler',
      'widget.use-xdg-desktop-portal.open-uri',
      'widget.use-xdg-desktop-portal.settings',
      'widget.use-xdg-desktop-portal.location',
      'widget.use-xdg-desktop-portal.native-messaging',
      'alerts.useSystemBackend',
      'print.prefer_system_dialog',
    ]) {
      assert.ok(out.fresh.includes(`"${key}"`), `fresh user.js missing ${key}`);
      assert.ok(out.existing.includes(`"${key}"`), `existing user.js migration missing ${key}`);
    }
    assert.ok(out.existing.includes('user_pref("custom.keep", true);'), 'existing custom prefs must be preserved');
    assert.equal((out.existing.match(/browser\.aboutwelcome\.enabled/g) || []).length, 1, 'write_firefox_user_js must be idempotent');

    // Native Firefox and Chrome MUST keep dbus-run-session private bus and never inherit host bus or AT-SPI.
    assert.equal(out.nativeEnv.DBUS_SESSION_BUS_ADDRESS, 'unix:path=/tmp/private-dbus-123');
    assert.equal(out.chromeEnv.DBUS_SESSION_BUS_ADDRESS, 'unix:path=/tmp/private-dbus-123');
    assert.equal(out.snapEnv.DBUS_SESSION_BUS_ADDRESS, 'unix:path=/tmp/th-fixture-host-bus');
    for (const envObj of [out.nativeEnv, out.snapEnv, out.chromeEnv]) {
      assert.equal(envObj.GTK_USE_PORTAL, '0');
      assert.equal(envObj.GIO_USE_PORTALS, '0');
      assert.equal(envObj.GDK_DEBUG, 'no-portals');
      assert.equal('DBUS_STARTER_ADDRESS' in envObj, false);
      assert.equal('DBUS_STARTER_BUS_TYPE' in envObj, false);
      assert.equal('AT_SPI_BUS_ADDRESS' in envObj, false);
    }
    assert.equal(out.shimDetected, true);
    assert.equal(out.nativeDetected, false);
    assert.equal(out.noSnapDetected, false);
  } finally {
    rmDirResilient(temp);
  }
});
