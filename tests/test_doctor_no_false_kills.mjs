#!/usr/bin/env node
/**
 * test_doctor_no_false_kills.mjs — P0 verification tests for:
 *   (a) engine-drivers.mjs emits throttled `activity` events on raw stdout/stderr bytes
 *       without affecting Codex/Claude/ACP protocol parsing;
 *   (b) teharnes-server.mjs defaults `doctorPolicy.stallThresholdSec` to 900s (upgrading
 *       legacy 300s default while preserving user-customized values >= 60s), preserves
 *       TEHARNESS_TURN_TIMEOUT_SEC (default 1800s), and `readProcessTreeCpuTicks(process.pid)`
 *       returns a positive number on Linux;
 *   (c) desktop/teharness-window.js enables WebKitGTK clipboard access and configures
 *       seamless dark Gtk.HeaderBar window chrome.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFixtureChild } from './fixture-cli-child.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createCliDriver, ENGINE_EVENT_TYPES } from '../server/lib/engine-drivers.mjs';
import { createPsActivitySampler, createPsCpuSampler } from '../server/lib/process-cpu.mjs';
import { createHarnessServer, readProcessTreeCpuTicks } from '../server/teharness-server.mjs';
import { installFakeProc, processes } from './fake-proc.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(prefix = 'teharness-p0-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('engine-drivers emits throttled activity events on raw stdout/stderr without breaking protocol parsing', async () => {
  assert.ok(ENGINE_EVENT_TYPES.includes('activity'), 'ENGINE_EVENT_TYPES must allow activity events');

  const proc = createFixtureChild();
  const driver = createCliDriver('claude', { cwd: process.cwd(), mode: 'READ', spawnImpl: () => proc });
  const events = [];
  driver.onEvent((ev) => events.push(ev));

  await driver.startThread({});
  // Emit a burst of raw stderr & non-text stdout progress lines
  proc.stderr.write('compiling target crate...\n');
  proc.stderr.write('running step 2...\n');
  proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'progress', note: 'working' })}\n`);
  await new Promise((r) => setTimeout(r, 25));

  const activityEvents = events.filter((e) => e.type === 'activity');
  assert.equal(activityEvents.length, 1, 'activity events must be throttled to at most once per 2000ms');
  assert.equal(activityEvents[0].source, 'stderr');

  // Verify normal protocol events still parse cleanly alongside activity events
  proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', result: 'all checks passed' })}\n`);
  await new Promise((r) => setTimeout(r, 25));
  const done = events.find((e) => e.type === 'turn_completed');
  assert.ok(done);
  assert.equal(done.status, 'completed');
  assert.equal(done.text, 'all checks passed');

  await driver.close();
});

test('teharness-server defaults stallThresholdSec to 900 (upgrading legacy 300), preserves custom values & 1800s turnTimeoutSec, and reads Linux CPU ticks', async () => {
  if (process.platform === 'linux') {
    // Burn a tiny bit of CPU so utime + stime is guaranteed > 0
    let acc = 0;
    for (let i = 0; i < 500_000; i += 1) acc += (i * 13) % 7;
    assert.ok(acc >= 0);
    const ticks = readProcessTreeCpuTicks(process.pid);
    assert.equal(typeof ticks, 'number');
    assert.ok(ticks > 0, `expected positive CPU ticks for current process, got ${ticks}`);
    assert.equal(readProcessTreeCpuTicks(999_999_999), null);
    const restoreProc = installFakeProc();
    processes.set(900_050, { parent: 1, group: 900_050, session: 900_050, startTime: '10', cpuTicks: 22 });
    processes.set(900_051, { parent: 900_050, group: 900_050, session: 900_050, startTime: '11', cpuTicks: 5 });
    try {
      assert.equal(readProcessTreeCpuTicks(900_050), 27);
    } finally {
      processes.delete(900_050);
      processes.delete(900_051);
      restoreProc();
    }
  }

  // 1. Fresh state defaults to stallThresholdSec=900 and turnTimeoutSec=1800
  const stateDir = makeTempDir('teharness-p0-fresh-');
  const srv = createHarnessServer({ port: 0, stateDir, execMode: 'preview' });
  try {
    const { url } = await srv.listen();
    const st = await (await fetch(`${url}/api/state`)).json();
    assert.equal(st.doctorPolicy.stallThresholdSec, 900);
    assert.equal(st.doctor.policy.stallThresholdSec, 900);
    assert.equal(st.turnTimeoutSec, 1800);

    // Customize stallThresholdSec to 600 and confirm it persists across restart
    const polRes = await fetch(`${url}/api/doctor/policy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stallThresholdSec: 600 }),
    });
    assert.equal(polRes.status, 200);
  } finally {
    await srv.close();
  }

  const srvCustom = createHarnessServer({ port: 0, stateDir, execMode: 'preview' });
  try {
    const { url } = await srvCustom.listen();
    const st = await (await fetch(`${url}/api/state`)).json();
    assert.equal(st.doctorPolicy.stallThresholdSec, 600, 'user-customized stallThresholdSec must be preserved');
  } finally {
    await srvCustom.close();
  }

  // 2. Persisted legacy default 300 upgrades cleanly to 900 on boot
  const stateFile = path.join(stateDir, 'harness-state.json');
  const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  persisted.doctorPolicy.stallThresholdSec = 300;
  fs.writeFileSync(stateFile, JSON.stringify(persisted, null, 2));

  const srvUpgraded = createHarnessServer({ port: 0, stateDir, execMode: 'preview' });
  try {
    const { url } = await srvUpgraded.listen();
    const st = await (await fetch(`${url}/api/state`)).json();
    assert.equal(st.doctorPolicy.stallThresholdSec, 900, 'legacy 300s default must auto-upgrade to 900s');
    assert.equal(st.doctor.policy.stallThresholdSec, 900);
  } finally {
    await srvUpgraded.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('desktop/teharness-window.js enables WebKitGTK clipboard access and dark HeaderBar chrome', () => {
  const src = fs.readFileSync(path.join(ROOT_DIR, 'desktop/teharness-window.js'), 'utf8');
  assert.match(src, /settings\.javascript_can_access_clipboard\s*=\s*true/);
  assert.match(src, /settings\.javascript_can_access_clipboard_for_paste\s*=\s*true/);
  // Dark by default; the title bar follows a light page (data-te-theme), 2026-12-02.
  assert.match(src, /gtk_application_prefer_dark_theme\s*=\s*next === 'dark'/);
  assert.match(src, /return t === 'light' \? 'light' : 'dark';/);
  assert.match(src, /headerbar\.teharness-headerbar \{ background-color: #0a0a0d;/);
  assert.match(src, /headerbar\.teharness-headerbar\.teharness-light \{/);
  assert.match(src, /register_script_message_handler\('teharnessTheme'/);
  assert.match(src, /attributeFilter: \['data-te-theme'\]/);
  assert.match(src, /new\s+Gtk\.HeaderBar\(/);
  assert.match(src, /win\.set_titlebar\(/);
});

test('Darwin CPU heartbeat shares a sample, counts silent descendants, and excludes unrelated processes', async () => {
  let calls = 0;
  const identity = 'Wed Dec  2 05:00:00 2026';
  const sample = createPsActivitySampler(async () => {
    calls++;
    return [
      '100   1 S    0:00.12',
      '101 100 S    1:02.34',
      '102 101 S   20:00.01',
      '103   1 S   15:00.00',
      '104 100 S    0:00.00',
      '105   1 S          -',
      '106 104 Z+   1:00.00',
    ].map(line => line + ' ' + identity).join('\n');
  });
  assert.deepEqual(await Promise.all([sample(100), sample(101)]), [
    { cpuTicks: 126247, identity, hasLiveChildren: true },
    { cpuTicks: 126235, identity, hasLiveChildren: true },
  ]);
  assert.equal(calls, 1);
  assert.deepEqual(await sample(104), { cpuTicks: 0, identity, hasLiveChildren: false });
  assert.equal(await sample(106), null);
  assert.equal(await sample(105), null);
  assert.equal(await sample(0), null);
  const unavailable = createPsCpuSampler(async () => { throw new Error('ps unavailable'); });
  assert.equal(await unavailable(100), null);
});

test('native macOS ps can read this hub process', {skip: process.platform !== 'darwin'}, async () => {
  const ticks = await createPsCpuSampler()(process.pid);
  assert.equal(typeof ticks, 'number');
  assert.ok(ticks > 0);
});
