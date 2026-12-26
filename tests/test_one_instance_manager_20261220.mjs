// One Instance Manager (tegpu-business:D126, owner 2026-12-20): the terminal `instance-manager` and TEHarness
// are two windows onto the same Instance Manager and runtime. TEHarness embeds the shared manager
// (`te-instance-manager pick --for teharness`) INSIDE its Instances tab via a POSIX PTY (never suspending
// or leaving TEHarness), connects its lead to the GPU chosen there, sees all 8 Colab slots, races the
// instance-manager way (winner first, then setup) and shows no presets.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { loadTui, readSource } from './ui-vm.mjs';
import { VTScreen } from '../tui/lib/vt-screen.mjs';
import { createEmbeddedInstanceManager, encodeKeyToPty, encodeMouseToPty } from '../tui/lib/embedded-im.mjs';
import {
  COLAB_SLOTS, ALL_GPU_SLOTS, normalizeColabSlot, normalizeRunnerSlots, colabSlotUrl, findReusableSlotForTarget,
} from '../server/lib/model-instances.mjs';

test('hub sees all 8 Colab slots of the shared runtime (slot n on :18109+n)', () => {
  assert.deepEqual([...COLAB_SLOTS], ['auto', 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual([...ALL_GPU_SLOTS], [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(normalizeColabSlot('8'), 8);
  assert.equal(normalizeColabSlot('slot-5'), 5);
  assert.equal(normalizeColabSlot(9), null);
  assert.equal(colabSlotUrl({}, 6), 'http://127.0.0.1:18115/v1');
  assert.equal(colabSlotUrl({ colabSlotUrls: { 7: 'http://127.0.0.1:29000/v1' } }, 7), 'http://127.0.0.1:29000/v1');
  assert.equal(colabSlotUrl({ colabSlot2BaseUrl: 'http://127.0.0.1:28000/v1' }, 2), 'http://127.0.0.1:28000/v1');
  const status = { ok: true, slots: { 5: { slot: 5, active: true, healthy: true, target: 'l4', instance_slots: 2, bound_window_count: 1 } } };
  const pool = normalizeRunnerSlots(status, { configured: true });
  for (let n = 1; n <= 8; n++) {
    assert.ok(pool.slots[n], `slot ${n} present`);
    assert.match(String(pool.slots[n].endpointUrl || pool.slots[n].baseUrl || ''), new RegExp(`:${18109 + n}/v1$`));
  }
  assert.equal(pool.slots[5].active, true);
  assert.equal(findReusableSlotForTarget(pool.slots, 'l4', 'auto')?.slot, 5);
});

function fakeTerminalProcess(env) {
  const writes = [];
  const stream = {
    isTTY: true,
    pause() {},
    resume() {},
    setRawMode() {},
    on() {},
    off() {},
    write(chunk) { writes.push(String(chunk)); return true; },
  };
  return {
    argv: ['node', 'tui', '--url', 'http://fixture.invalid'],
    env,
    stdin: { ...stream },
    stdout: { ...stream, columns: 120, rows: 36 },
    platform: 'linux',
    _writes: writes,
  };
}

// The TUI under test starts toast and cleanup timers; they must not keep the test process alive.
const unrefd = (fn) => (cb, ms, ...rest) => { const h = fn(cb, ms, ...rest); h?.unref?.(); return h; };

function makeFakePipe() {
  const chunks = [];
  const ee = new EventEmitter();
  ee.writable = true;
  ee.chunks = chunks;
  ee.write = (data) => { chunks.push(String(data)); return true; };
  ee.end = (data) => { if (data) chunks.push(String(data)); ee.writable = false; };
  return ee;
}

function tuiWithSharedManager({ env, pickResult, calls, autoEmitResult = true, initialFrame = null }) {
  const fd1Writes = [];
  const quietFs = {
    ...fs,
    writeSync: (fd, data, ...rest) => (fd === 1 ? (fd1Writes.push(String(data)), 0) : fs.writeSync(fd, data, ...rest)),
  };
  const spawned = [];
  const fakeSpawn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdin = makeFakePipe();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    const ctrl = makeFakePipe();
    child.stdio = [child.stdin, child.stdout, child.stderr, ctrl];
    child.ctrl = ctrl;
    child.kill = () => { child.killed = true; };
    const sep = args.indexOf('--');
    const targetCmd = sep >= 0 ? args[sep + 1] : cmd;
    const targetArgs = sep >= 0 ? args.slice(sep + 2) : args;
    spawned.push({ cmd, args, opts, targetCmd, targetArgs, child });
    const rfIdx = targetArgs.indexOf('--result-file');
    const file = rfIdx >= 0 ? targetArgs[rfIdx + 1] : null;
    if (initialFrame) {
      setTimeout(() => child.stdout.emit('data', Buffer.from(initialFrame)), 5);
    }
    if (autoEmitResult && file) {
      setTimeout(() => {
        if (pickResult) fs.writeFileSync(file, JSON.stringify(pickResult));
        const wait = setInterval(() => {
          if (!pickResult || !pickResult.instance || fs.existsSync(`${file}.done`) || !fs.existsSync(file)) {
            clearInterval(wait);
            child.emit('exit', 0);
          }
        }, 20);
      }, 30);
    }
    return child;
  };
  const proc = fakeTerminalProcess(env);
  const tui = loadTui({
    createAwayView: () => ({ banner: null, dismiss() {}, saveExit() {}, scroll() { return false; } }),
    fetch: async (url, init) => {
      calls.push({ url: String(url), method: init?.method || 'GET', body: init?.body ? JSON.parse(init.body) : null });
      return { ok: true, status: 200, json: async () => ({ ok: true, leadId: 'lead-new', lead: { id: 'lead-new', name: 'GPU lead' }, summary: 'Connected' }) };
    },
    globals: {
      fs: quietFs,
      path,
      process: proc,
      spawn: fakeSpawn,
      setInterval: unrefd(setInterval),
      clearInterval,
      setTimeout: unrefd(setTimeout),
      clearTimeout,
    },
  });
  tui.applyHubState({ execMode: 'live-cli', activeLeadId: 'lead-1', leads: [{ id: 'lead-1', name: 'Lead1', provider: 'claude', status: 'ready', messages: [] }] });
  return { tui, spawned, fd1Writes, proc };
}

function fakeManager() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'one-im-'));
  const exe = path.join(dir, 'te-instance-manager');
  fs.writeFileSync(exe, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return { dir, exe };
}

test('TUI /im embeds the shared Instance Manager inside the Instances tab without leaving TEHarness, then attaches and releases', async (t) => {
  const { dir, exe } = fakeManager();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const sampleFrame = '\x1b[?2026h\x1b[?1049h\x1b[2J\x1b[H\x1b[48;2;15;15;20m\x1b[38;2;245;246;250m  ◈ TEHarness / Instance Manager  Choose a GPU\x1b[0m\x1b[?2026l';
  const { tui, spawned, fd1Writes } = tuiWithSharedManager({
    env: { HOME: dir, TEHARNESS_INSTANCE_MANAGER: exe, TMPDIR: dir, PATH: process.env.PATH },
    pickResult: { ok: true, instance: { target: 'l4', slot: 3, allocation_id: 'alloc-3', model_family: 'qwen4-35b' } },
    calls,
    autoEmitResult: false,
    initialFrame: sampleFrame,
  });
  await tui.handleSlashCommand('/im');
  assert.equal(spawned.length, 1, 'exactly one shared manager embedded');
  assert.equal(spawned[0].targetCmd, exe);
  assert.deepEqual(spawned[0].targetArgs.slice(0, 3), ['pick', '--for', 'teharness']);
  assert.equal(tui.ui.view, 'instances', 'stays inside the TEHarness Instances tab');
  assert.equal(tui.terminalSuspended, false, 'NEVER suspends or leaves TEHarness terminal');
  assert.ok(!fd1Writes.some((w) => w.includes('\x1b[?1049l')), 'NEVER exits TEHarness alt-screen');

  // Wait for initial embedded frame and verify it renders INSIDE the TEHarness tab chrome.
  await new Promise((r) => setTimeout(r, 25));
  const frame = tui.buildFrame(120, 36);
  assert.equal(frame.length, 36);
  const plainRows = frame.map((l) => tui.stripAnsi(l));
  assert.match(plainRows[0], /TEHarness/, 'TEHarness top chrome stays visible');
  assert.match(plainRows[0], /Instances/, 'Instances tab remains visible in top tab bar');
  assert.ok(plainRows.some((r) => r.includes('Choose a GPU')), 'shared Instance Manager renders inside the Instances tab pane');
  for (let i = 0; i < frame.length; i++) {
    assert.equal(tui.cellLen(frame[i]), 120, `row ${i + 1} width stays strictly 120 cells`);
  }

  // Forward keys inside Instances tab -> embedded PTY stdin; TEHarness shortcuts stay owned by TEHarness.
  tui.handleKey('', { name: 'down' });
  tui.handleKey('', { name: 'f2' });
  tui.handleKey('', { name: 'tab', shift: true });
  tui.handleKey('\x03', { name: 'c', ctrl: true });
  assert.deepEqual(spawned[0].child.stdin.chunks, ['\x1b[B', '\x1bOQ', '\x1b[Z', '\x03']);

  // Mouse click inside embedded pane translates to 1-based pane-local SGR coordinates.
  const leftW = tui.ui.lastRailWidth;
  assert.ok(leftW > 0, 'left rail visible at 120 cols');
  assert.equal(tui.handleMouseClick(leftW + 5, 4), true);
  assert.equal(spawned[0].child.stdin.chunks.at(-1), '\x1b[<0;2;1M', 'inside the card: three columns and one row in from the page');

  // Mouse wheel over embedded pane forwards wheel to embedded PTY.
  tui.handleKey('', { name: 'scroll-down', sequence: `\x1b[<65;${leftW + 10};6M` });
  assert.equal(spawned[0].child.stdin.chunks.at(-1), '\x1b[<65;7;3M');

  // Switching tabs via Alt+1 leaves the embedded session alive; Alt+7 returns to the SAME session.
  tui.handleKey('1', { name: '1', meta: true });
  assert.equal(tui.ui.view, 'leads');
  assert.equal(tui.embeddedIm?.alive, true, 'embedded session stays alive when checking other tabs');
  tui.handleKey('7', { name: '7', meta: true });
  assert.equal(tui.ui.view, 'instances');
  assert.equal(spawned.length, 1, 'reuses the live embedded session on tab switch');

  // Toggling left sidebar resizes the embedded PTY dynamically via control pipe.
  tui.handleKey('b', { name: 'b', ctrl: true });
  tui.buildFrame(120, 36);
  assert.ok(spawned[0].child.ctrl.chunks.some((c) => /^R 114 27\n$/.test(c)), 'resize command sent to PTY host');

  // Completing a pick attaches the lead, switches to Leads, and writes FILE.done only after attach.
  const resultFile = spawned[0].targetArgs[spawned[0].targetArgs.indexOf('--result-file') + 1];
  const donePromise = tui.embeddedIm.done;
  fs.writeFileSync(resultFile, JSON.stringify({ ok: true, instance: { target: 'l4', slot: 3, allocation_id: 'alloc-3', model_family: 'qwen4-35b' } }));
  const keepAlive = setTimeout(() => {}, 2000);
  try { await donePromise; } finally { clearTimeout(keepAlive); }
  const attach = calls.find((c) => c.url.endsWith('/api/instances/attach'));
  assert.ok(attach, 'lead connected through /api/instances/attach');
  assert.equal(attach.method, 'POST');
  assert.equal(attach.body.slot, 3);
  assert.equal(attach.body.target, 'l4');
  assert.equal(attach.body.allocationId, 'alloc-3');
  assert.equal(attach.body.leadAction, 'spawn');
  assert.ok(!calls.some((c) => /\/api\/instances\/(launch|race)/.test(c.url)), 'TEHarness does not start its own GPU');
  assert.ok(fs.existsSync(`${resultFile}.done`), 'TEHarness tells the manager to stop holding the GPU only after the lead holds it');
  assert.equal(tui.ui.view, 'leads', 'switches to connected lead after attach');
});

test('Cancelling the embedded Instance Manager connects nothing and returns to Leads', async (t) => {
  const { dir, exe } = fakeManager();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const { tui, spawned } = tuiWithSharedManager({
    env: { HOME: dir, TEHARNESS_INSTANCE_MANAGER: exe, TMPDIR: dir, PATH: process.env.PATH },
    pickResult: { ok: false, cancelled: true },
    calls,
  });
  await tui.handleSlashCommand('/im');
  assert.equal(spawned.length, 1);
  assert.equal(tui.ui.view, 'instances');
  await tui.embeddedIm.done;
  assert.ok(!calls.some((c) => c.url.includes('/api/instances/')), 'no instance call after cancel');
  assert.equal(tui.ui.view, 'leads', 'returns cleanly to Leads tab after cancel');
});

test('Without the shared Instance Manager (or with TEHARNESS_INSTANCE_MANAGER=builtin) the built-in view opens at once', () => {
  const calls = [];
  const noTty = loadTui({ fetch: async (url) => { calls.push(String(url)); return { ok: true, status: 200, json: async () => ({ ok: true }) }; } });
  noTty.handleSlashCommand('/im');
  assert.equal(noTty.ui.view, 'instances');
  const { dir, exe } = fakeManager();
  try {
    const { tui, spawned } = tuiWithSharedManager({ env: { HOME: dir, TEHARNESS_INSTANCE_MANAGER: 'builtin', PATH: process.env.PATH }, pickResult: null, calls: [] });
    tui.handleSlashCommand('/im');
    assert.equal(spawned.length, 0);
    assert.equal(tui.ui.view, 'instances');
    assert.ok(exe);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('VTScreen handles 24-bit color, synchronized frames, alt-screen, and exact pane widths', () => {
  const vt = new VTScreen(20, 4);
  assert.equal(vt.write('\x1b[?2026h\x1b[?1049h\x1b[2J\x1b[H\x1b[48;2;15;15;20m\x1b[38;2;87;222;200m◈ GPU\x1b[0m'), false, 'waits until ?2026l');
  assert.equal(vt.write('\r\nLine 2\x1b[?2026l'), true, 'signals repaint on ?2026l');
  const rendered = vt.renderLines(20, 4, '\x1b[48;2;7;7;9m', '\x1b[38;2;205;212;226m');
  assert.equal(rendered.length, 4);
  assert.match(rendered[0], /38;2;87;222;200/);
  assert.match(rendered[0], /48;2;15;15;20/);
  assert.equal(vt.plainLines()[0].trim(), '◈ GPU');
  assert.equal(vt.plainLines()[1].trim(), 'Line 2');
  assert.equal(encodeKeyToPty('', { name: 'f5' }), '\x1b[15~');
  assert.equal(encodeMouseToPty(0, 12, 5, 'down'), '\x1b[<0;12;5M');
});

test('Real POSIX PTY host embeds interactive TUI with exact winsize, SIGWINCH resize, input forwarding, and clean exit', async (t) => {
  if (process.platform === 'win32') return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pty-embed-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, 'mini_tui.py');
  fs.writeFileSync(script, [
    '#!/usr/bin/env python3',
    'import os, select, signal, sys, termios, tty',
    'fd = sys.stdin.fileno()',
    'old = termios.tcgetattr(fd)',
    'resized = [False]',
    'signal.signal(signal.SIGWINCH, lambda *_: resized.__setitem__(0, True))',
    'def draw(note=""):',
    '    cols, rows = os.get_terminal_size(1)',
    '    sys.stdout.write(f"\\x1b[?2026h\\x1b[2J\\x1b[H\\x1b[38;2;72;224;158mSIZE={cols}x{rows} {note}\\x1b[0m\\x1b[?2026l")',
    '    sys.stdout.flush()',
    'try:',
    '    tty.setraw(fd)',
    '    sys.stdout.write("\\x1b[?1049h\\x1b[?25l")',
    '    draw("INIT")',
    '    while True:',
    '        if resized[0]:',
    '            resized[0] = False',
    '            draw("RESIZED")',
    '        r, _, _ = select.select([fd], [], [], 0.05)',
    '        if not r: continue',
    '        data = os.read(fd, 64)',
    '        if data == b"q": break',
    '        draw("GOT:" + data.decode("latin1").replace("\\x1b", "ESC"))',
    'finally:',
    '    sys.stdout.write("\\x1b[?25h\\x1b[?1049l")',
    '    sys.stdout.flush()',
    '    termios.tcsetattr(fd, termios.TCSADRAIN, old)',
  ].join('\n'), { mode: 0o755 });

  const frames = [];
  let stage = 0;
  const im = createEmbeddedInstanceManager({
    exe: script,
    args: [],
    cols: 72,
    rows: 18,
    onFrame() {
      const top = im.screen.plainLines()[0].trim();
      frames.push(top);
      if (stage === 0 && top.includes('SIZE=72x18 INIT')) {
        stage = 1;
        im.resize(90, 24);
      } else if (stage === 1 && top.includes('SIZE=90x24 RESIZED')) {
        stage = 2;
        im.sendMouse(0, 15, 7, 'down');
      } else if (stage === 2 && top.includes('GOT:ESC[<0;15;7M')) {
        stage = 3;
        im.sendKey('q', { name: 'q' });
      }
    },
  });
  const timer = setTimeout(() => im.close(), 5000);
  timer.unref();
  const res = await im.done;
  clearTimeout(timer);
  assert.equal(res.code, 0, 'real PTY child exited cleanly');
  assert.ok(frames.some((f) => f.includes('SIZE=72x18 INIT')), `initial winsize verified: ${JSON.stringify(frames)}`);
  assert.ok(frames.some((f) => f.includes('SIZE=90x24 RESIZED')), `SIGWINCH resize verified: ${JSON.stringify(frames)}`);
  assert.equal(stage, 3, `mouse event reached PTY child and quit cleanly: ${JSON.stringify(frames)}`);
});

test('TUI command text no longer advertises presets for Instance Manager', () => {
  const src = readSource('tui/teharness-tui.mjs');
  assert.doesNotMatch(src, /168 Presets/);
  assert.match(src, /the same instance-manager as the terminal/);
});

test('Only explicit shared Desktop joins opt into queued attachment', async (t) => {
  for (const [target, slot, shareDesktop, allowed] of [['desktop',0,true,true], ['desktop',0,false,false], ['g4',1,true,false]]) {
    const {dir,exe} = fakeManager();
    t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
    const calls = [];
    const {tui} = tuiWithSharedManager({
      env: {HOME:dir,TEHARNESS_INSTANCE_MANAGER:exe,TMPDIR:dir,PATH:process.env.PATH},
      pickResult: {ok:true,shareDesktop,instance:{target,slot}}, calls,
    });
    await tui.handleSlashCommand('/im');
    await tui.embeddedIm.done;
    const joins = calls.filter(c => c.url.endsWith('/api/instances/attach'));
    assert.equal(joins.length,1);
    assert.equal(joins[0].body.slot,slot);
    assert.equal(joins[0].body.replace,allowed ? true : undefined);
    assert.ok(!calls.some(c=>/instances[/](launch|stop|detach)/.test(c.url)));
  }
});
