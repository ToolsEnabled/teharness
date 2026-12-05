import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';

import { createStateStreamReader, openStateStream } from '../web/state-stream.js';
import { launchCapacity, preferredLaunchComputerId } from '../web/launch-capacity.js';
import { allConnectedComputers } from '../web/workspaces.js';
import { bindFleetPanel } from '../web/fleet-panel.js';
import { createHarnessServer } from '../server/teharness-server.mjs';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const TUI_SCRIPT = path.join(ROOT, 'tui/teharness-tui.mjs');
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;

test('createStateStreamReader.seed resumes incremental patches and resyncs on base mismatch', () => {
  const states = [];
  let resyncs = 0;
  const reader = createStateStreamReader({
    onState: (s) => states.push(s),
    onResync: () => { resyncs += 1; },
  });
  reader.seed({ version: '0.1.0', count: 1, stateSeq: 10 }, 10);
  reader.push('event: patch\ndata: {"base":10,"seq":11,"serverTime":"2026-12-04T20:00:00Z","d":{"$o":{"count":{"$v":2}}}}\n\n');
  assert.equal(states.length, 1);
  assert.equal(states[0].count, 2);
  assert.equal(states[0].stateSeq, 11);
  assert.equal(resyncs, 0);

  // Mismatched patch base triggers resync
  reader.push('event: patch\ndata: {"base":99,"seq":100,"serverTime":"2026-12-04T20:00:01Z","d":{"$o":{"count":{"$v":3}}}}\n\n');
  assert.equal(resyncs, 1);
});

test('openStateStream emits connection state, resyncs on malformed frame, and reconnects on failed watchdog probe', async () => {
  const instances = [];
  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.closed = false;
      this.listeners = new Map();
      instances.push(this);
    }
    addEventListener(ev, fn) {
      const list = this.listeners.get(ev) || [];
      list.push(fn);
      this.listeners.set(ev, list);
    }
    emit(ev, payload) {
      for (const fn of this.listeners.get(ev) || []) fn(payload);
    }
    close() {
      this.closed = true;
      this.readyState = 2;
    }
  }

  const statuses = [];
  const received = [];
  let probeHealthy = true;
  let probeCount = 0;

  const handle = openStateStream('/api/events', (st) => received.push(st), {
    EventSourceImpl: FakeEventSource,
    onConnectionChange: (s) => statuses.push(s),
    inactivityTimeoutMs: 120,
    probeHealth: async () => {
      probeCount += 1;
      return probeHealthy;
    },
  });

  try {
    assert.equal(instances.length, 1);
    const first = instances[0];
    first.readyState = 1;
    first.emit('open');
    assert.equal(statuses.at(-1), 'connected');

    // Malformed patch JSON must trigger resync + reopen (not hang silently)
    first.emit('patch', { data: '{not-valid-json' });
    assert.equal(first.closed, true);
    assert.equal(statuses.at(-1), 'reconnecting');

    await new Promise((r) => setTimeout(r, 380));
    assert.equal(instances.length, 2, 'malformed frame should reopen a fresh EventSource');

    const second = instances[1];
    second.readyState = 1;
    second.emit('state', { data: JSON.stringify({ stateSeq: 1, ok: true }) });
    assert.equal(received.length, 1);
    assert.equal(statuses.at(-1), 'connected');

    // Healthy idle probe keeps the stream open without false disconnect
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(probeCount >= 1, 'watchdog should probe health after inactivity');
    assert.equal(second.closed, false, 'healthy idle probe must keep EventSource open');

    // Unhealthy probe triggers disconnected + close + reopen
    probeHealthy = false;
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(second.closed, true, 'failed health probe must close stalled EventSource');
    assert.ok(statuses.includes('disconnected'), 'failed health probe should report disconnected');
  } finally {
    handle.close();
  }
});

test('launchCapacity and preferredLaunchComputerId share conservative admission across duplicate physical host routes', () => {
  const pairDesk = 'pair-88f581918c11f9d7a91b697753a4c41c';
  const pairWin = 'pair-b0f7c9995961bfa8f8573a7082c63669';
  const state = {
    maxCpuPercent: 60,
    maxLoadPerCore: 1.5,
    automaticComputeManagement: false,
    workspaces: [
      { id: 'ws-dev', name: 'Dev', allowedWorkerComputers: ['local', 'workstation-linux', pairDesk, pairWin] },
    ],
    launchStatus: {
      used: 2,
      limit: 200,
      slots: [
        { workspaceId: 'ws-dev', computerId: 'local' },
        { workspaceId: 'ws-dev', computerId: 'workstation-linux' },
      ],
      waits: [],
      computers: [
        { id: 'local', name: 'Primary-Laptop', route: 'Local', status: 'online', cpuPercent: 45, loadPerCore: 0.7, cores: 16, admission: { '': { ok: true }, 'ws-dev': { ok: true } } },
        { id: 'workstation-linux', name: 'Workstation-Linux', route: 'SSH', status: 'online', cpuPercent: 21.7, loadPerCore: 0.4, cores: 8, admission: { '': { ok: true }, 'ws-dev': { ok: true } } },
        { id: pairDesk, name: 'Workstation-Linux', route: 'Connect', status: 'connected', cpuPercent: 79.9, loadPerCore: 0.8, cores: 8, admission: { '': { ok: false, code: 'cpu', message: 'Waiting for CPU usage on Workstation-Linux to reach 60% or lower (currently 79.9%)' }, 'ws-dev': { ok: false, code: 'cpu', message: 'Waiting for CPU usage on Workstation-Linux to reach 60% or lower (currently 79.9%)' } } },
        { id: pairWin, name: 'Workstation-Win', route: 'Connect', status: 'connected', cpuPercent: 0.4, loadPerCore: 0.01, cores: 16, admission: { '': { ok: true }, 'ws-dev': { ok: true } } },
      ],
    },
  };

  const cap = launchCapacity(state, { workspaceId: 'ws-dev' });
  // One deduplicated row per paired device (SSH hidden from table, accounted in additionalUsage)
  assert.equal(cap.computers.some((c) => c.id === 'workstation-linux'), false);
  const connRow = cap.computers.find((c) => c.id === pairDesk);
  assert.ok(connRow);
  assert.equal(connRow.name, 'Workstation-Linux');
  assert.equal(connRow.state, 'waiting');
  assert.equal(connRow.cpuPercent, 79.9);
  assert.match(connRow.reason, /79\.9%/);
  assert.deepEqual(cap.additionalUsage, ['1 running via SSH']);
  // Summary counts 3 physical hosts (Primary-Laptop, Workstation-Linux, Workstation-Win), not 4
  assert.equal(cap.summary.total, 3);
  assert.equal(cap.summary.ready, 2);
  assert.equal(cap.summary.text, '2 of 3 computers can take a launch now in Dev.');

  // Reverse direction: stale Connect route says Ready at 21.7%, while SSH sibling reports 84.5% CPU blocked
  const reverse = structuredClone(state);
  reverse.launchStatus.computers[1] = { id: 'workstation-linux', name: 'Workstation-Linux', route: 'SSH', status: 'online', cpuPercent: 84.5, loadPerCore: 1.9, cores: 8, admission: { '': { ok: false, code: 'cpu', message: 'Waiting for CPU usage on Workstation-Linux to reach 60% or lower (currently 84.5%)' }, 'ws-dev': { ok: false, code: 'cpu', message: 'Waiting for CPU usage on Workstation-Linux to reach 60% or lower (currently 84.5%)' } } };
  reverse.launchStatus.computers[2] = { id: pairDesk, name: 'Workstation-Linux', route: 'Connect', status: 'connected', cpuPercent: 21.7, loadPerCore: 0.4, cores: 8, admission: { '': { ok: true }, 'ws-dev': { ok: true } } };
  const revCap = launchCapacity(reverse, { workspaceId: 'ws-dev' });
  const revRow = revCap.computers.find((c) => c.id === pairDesk);
  assert.equal(revRow.state, 'waiting');
  assert.equal(revRow.cpuPercent, 84.5);
  assert.equal(revRow.loadPerCore, 1.9);
  assert.match(revRow.reason, /84\.5%/);
  assert.equal(revCap.summary.ready, 2);
  assert.equal(revCap.summary.total, 3);

  // preferredLaunchComputerId must NOT route onto CPU-blocked Workstation-Linux via stale SSH route
  const chosen = preferredLaunchComputerId(
    state,
    'ws-dev',
    [{ id: 'workstation-linux' }, { id: pairDesk }, { id: pairWin }, { id: 'local' }],
    'workstation-linux',
  );
  assert.equal(chosen, pairWin);

  // allConnectedComputers takes conservative max CPU% across dual routes for the same physical host
  const merged = allConnectedComputers({
    configured: [{ id: 'local', name: 'Primary-Laptop', local: true, status: 'online', reachable: true }],
    connectDevices: [
      { id: pairDesk, name: 'Workstation-Linux', status: 'connected', transport: 'ToolsEnabled Connect', workAllowed: true },
    ],
    launchComputers: [
      { id: 'workstation-linux', name: 'Workstation-Linux', route: 'SSH', status: 'online', cpuPercent: 21.7, cores: 8 },
      { id: pairDesk, name: 'Workstation-Linux', route: 'Connect', status: 'connected', cpuPercent: 79.9, cores: 8 },
    ],
  });
  const desk = merged.find((c) => c.id === pairDesk);
  assert.ok(desk);
  assert.equal(desk.resources.cpuBusyPercent, 79.9);
});

test('bindFleetPanel syncFra sends CSRF header and displays HTTP failures cleanly', async () => {
  const prevDoc = globalThis.document;
  const prevFetch = globalThis.fetch;
  const makeEl = (tag) => ({
    tag,
    attrs: {},
    children: [],
    listeners: {},
    textContent: '',
    disabled: false,
    setAttribute(k, v) { this.attrs[k] = v; },
    addEventListener(ev, fn) { this.listeners[ev] = fn; },
    replaceChildren() { this.children = []; },
    appendChild(c) { this.children.push(c); return c; },
    append(...xs) { for (const x of xs) this.appendChild(x); },
  });
  const elements = {
    'btn-fleet-hub': makeEl('button'),
    'fleet-backdrop': makeEl('div'),
    'fleet-close': makeEl('button'),
    'fleet-refresh': makeEl('button'),
    'fleet-sync-fra': makeEl('button'),
    'fleet-status-summary': makeEl('div'),
    'fleet-computers-list': makeEl('div'),
    'fleet-contracts-list': makeEl('div'),
  };
  const seenRequests = [];

  globalThis.document = {
    cookie: 'teharness_csrf=tok%2F123',
    getElementById: (id) => elements[id] || null,
    createElement: makeEl,
  };
  globalThis.fetch = async (url, opts) => {
    seenRequests.push({ url, opts });
    return {
      ok: false,
      status: 503,
      json: async () => ({ ok: false, error: 'fleet_busy', message: 'Fleet hub restarting' }),
    };
  };

  try {
    bindFleetPanel({ openDialog: () => {}, closeDialog: () => {} });
    elements['fleet-sync-fra'].listeners.click();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(seenRequests.length, 1);
    assert.equal(seenRequests[0].url, '/api/fleet');
    assert.equal(seenRequests[0].opts.headers['x-teharness-csrf'], 'tok/123');
    assert.equal(elements['fleet-sync-fra'].disabled, false);
    assert.ok(
      elements['fleet-status-summary'].children.some((c) => String(c.textContent).includes('Fleet hub restarting')),
      'syncFra failure must surface error message in statusBox',
    );
  } finally {
    globalThis.document = prevDoc;
    globalThis.fetch = prevFetch;
  }
});

test('TUI Offload view at 120x34 does not truncate 100% wakeRate or -515.5K savings, and Settings aligns Auto compute', async () => {
  const state = {
    version: '0.1.0',
    brand: 'TEHarness',
    execMode: 'live-cli',
    activeLeadId: 'l1',
    sideLeadIds: [],
    uiTheme: 'dark',
    automaticComputeManagement: true,
    leads: [{ id: 'l1', name: 'Main', provider: 'antigravity', model: 'gemini-4-neon', mode: 'ACT', status: 'ready', messages: [] }],
    providers: { antigravity: { short: 'AGY', name: 'Antigravity', quotaRemainingPct: 80 } },
    workspaces: [{ id: 'ws-personal', name: 'Personal', computerId: 'local' }],
    activationLayer: {
      preset: 'saver',
      riskContext: 'standard',
      units: [
        { id: 'u1', name: 'f(x) Contract & Fail-Closed', state: 'AWAKE', a_u: 0.96, t_wake: 0.25, t_sleep: 0.17, wakeRatePct: 100, sleepSavedK: 0 },
        { id: 'u2', name: 'OpenAI Codex Local CLI', state: 'SLEEP', a_u: 0.58, t_wake: 0.84, t_sleep: 0.76, wakeRatePct: 0, sleepSavedK: 515.5 },
        { id: 'u3', name: 'Claude Code Local CLI', state: 'SLEEP', a_u: 0.60, t_wake: 0.82, t_sleep: 0.74, wakeRatePct: 13, sleepSavedK: 1250 },
      ],
    },
    offloadPolicy: { mode: 'auto', teciApiEnabled: true, metrics: { offloadPct: 12.3, dollarsSavedToday: 1.5, quotaMultiplierX: 1.1 } },
    telemetry: { hostCpuCount: 16, hostLoad1m: 1.2, hostRamUsedGiB: 10, hostRamTotalGiB: 32 },
    doctor: { enabled: true, alive: true, state: 'watching', policy: { maxTurnTimeoutContinuations: 2 } },
  };
  const body = JSON.stringify(state);
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(req.url?.startsWith('/health') ? '{"ok":true}' : body);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  try {
    const { stdout: offOut } = await execFileAsync(process.execPath, [
      TUI_SCRIPT, '--url', url, '--snapshot-ansi', '120x34', '--view', 'offload',
    ], { timeout: 15000 });
    const offPlain = offOut.replace(ANSI_RE, '');
    assert.match(offPlain, /\[0\.17\.\.0\.25\] 100%/, '100% wake rate must not truncate to 10…');
    assert.doesNotMatch(offPlain, /\[0\.17\.\.0\.25\] 10…/);
    assert.match(offPlain, /-516K/, '515.5K savings must format cleanly with K suffix');
    assert.match(offPlain, /-1\.3M/, '1250K savings must format cleanly with M suffix');

    const { stdout: setOut } = await execFileAsync(process.execPath, [
      TUI_SCRIPT, '--url', url, '--snapshot-ansi', '120x34', '--modal', 'settings',
    ], { timeout: 15000 });
    const setPlain = setOut.replace(ANSI_RE, '');
    const execLine = setPlain.split('\n').find((l) => l.includes('Exec Mode'));
    const autoLine = setPlain.split('\n').find((l) => l.includes('Auto compute'));
    assert.ok(execLine && autoLine, 'Settings modal should render both Exec Mode and Auto compute rows');
    assert.equal(
      execLine.indexOf(' preview '),
      autoLine.indexOf(' on '),
      'Auto compute pills must align to the exact same column as Exec Mode pills',
    );
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('TUI System view allows typing /doctor clear without letter l hijacking into CLI Limits modal', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-tui-sys-'));
  const srv = createHarnessServer({ port: 0, stateDir, execMode: 'preview' });
  const bound = await srv.listen();
  const py = [
    'import os, pty, select, subprocess, time, re, json',
    'm, s = pty.openpty()',
    `p = subprocess.Popen([${JSON.stringify(process.execPath)}, ${JSON.stringify(TUI_SCRIPT)}, '--url', ${JSON.stringify(bound.url)}], stdin=s, stdout=s, stderr=s, close_fds=True)`,
    'os.close(s)',
    'ansi = re.compile(r"\\x1b\\[[0-9;?]*[ -/]*[@-~]|\\x1b\\][^\\x07]*\\x07")',
    'def rd_until(pat, timeout=5.0, min_wait=0.15):',
    '    start = time.time()',
    '    end = start + timeout',
    '    buf = b""',
    '    while time.time() < end:',
    '        r, _, _ = select.select([m], [], [], min(0.05, max(0.01, end - time.time())))',
    '        if m in r:',
    '            try: buf += os.read(m, 65536)',
    '            except OSError: break',
    '        text = ansi.sub("", buf.decode("utf-8", "replace"))',
    '        if pat and (time.time() - start) >= min_wait and re.search(pat, text, re.I):',
    '            return text',
    '    return ansi.sub("", buf.decode("utf-8", "replace"))',
    'rd_until(r"TEHarness|System|Chat|Leads", timeout=5.0, min_wait=0.4)',
    'os.write(m, b"\\x1b5")',
    'rd_until(r"Doctor|System|Computers", timeout=4.0, min_wait=0.25)',
    'os.write(m, b"/doctor clear\\r")',
    'o_clear = rd_until(r"cooldown|cleared", timeout=5.0, min_wait=0.2)',
    'os.write(m, b"w")',
    'o_wake = rd_until(r"doctor wake", timeout=5.0, min_wait=0.2)',
    'p.terminate()',
    'p.wait(timeout=5)',
    'print(json.dumps({"clear": o_clear, "wake": o_wake}))',
  ].join('\n');
  try {
    const { stdout } = await execFileAsync('python3', ['-c', py], { timeout: 20000 });
    const parsed = JSON.parse(stdout.trim().split('\n').pop());
    assert.match(parsed.clear.toLowerCase(), /cooldown|cleared/, '/doctor clear on System view should clear cooldowns');
    assert.doesNotMatch(parsed.clear, /LAUNCH LIMITS|CLI LIMITS/, 'letter l in /doctor clear must not open CLI Limits modal');
    assert.match(parsed.wake.toLowerCase(), /doctor wake/, 'empty-draft w hotkey on System view should still trigger Doctor wake');
  } finally {
    await srv.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('web/app.js and tui/teharness-tui.mjs contain required reliability guards and preserve D171 Hero byte parity', () => {
  const appSrc = fs.readFileSync(path.join(ROOT, 'web/app.js'), 'utf8');
  const tuiSrc = fs.readFileSync(path.join(ROOT, 'tui/teharness-tui.mjs'), 'utf8');

  assert.doesNotMatch(appSrc, /applyIncomingState\(next\);\s*\}\s*catch\s*\{\s*\}/, 'web/app.js must not silently swallow applyIncomingState errors');
  assert.match(appSrc, /console\.error\('\[TEHarness UI\] applyIncomingState failed:'/);
  assert.match(appSrc, /function isUiBusyForReload\(\)/);
  assert.match(appSrc, /function scheduleDeferredUiReload\(/);
  assert.match(appSrc, /DEFAULT_API_TIMEOUT_MS/);
  assert.match(appSrc, /onConnectionChange:/);

  assert.match(tuiSrc, /SSE_CONNECT_TIMEOUT_MS/);
  assert.match(tuiSrc, /SSE_INACTIVITY_TIMEOUT_MS/);
  assert.match(tuiSrc, /sinceSeq/);
  assert.match(tuiSrc, /sinceInstance/);
  assert.match(tuiSrc, /DEFAULT_API_TIMEOUT_MS/);

  // D171 Hero regions must match BASE (20261204T204920Z) byte-for-byte
  const regions = [
    ['quorum glyph', /^\/\/ 4x4 Quorum Glyph/, /^function quorumGlyph\(/, 'c7ddd8e9bbed96dc5704f134802abb48ad2445bdbc40602ae5953795954733d8'],
    ['collective field', /^\/\/ Braille Collective Wave-Interference Field/, /^function renderBrailleCollectiveField\(/, '43fd86eba8a0506f6c35e2d2559ebc914dcf13da714038d43f43e01ebfaad9d7'],
    ['hero view', /^function renderHeroNarrowMark\(/, /^function renderHeroView\(/, '105d9dfc79ca4b42b839af843e703e6c59880a2b9c87a47f008ba7f18e8bf732'],
    ['hero animation', /^let heroAnimTimer = null;/, /^function syncHeroTimer\(/, 'db6cbd05a5cdd1c79b21327187370e1e4401fef318470c9e28a7daa04e7d82b5'],
  ];
  const lines = tuiSrc.split('\n');
  for (const [name, fromRe, endRe, expectedSha] of regions) {
    const s = lines.findIndex((l) => fromRe.test(l));
    const fn = lines.findIndex((l, i) => i >= s && endRe.test(l));
    const e = lines.findIndex((l, i) => i > fn && l === '}');
    assert.ok(s >= 0 && fn >= 0 && e >= 0, `Hero region ${name} missing`);
    const actualSha = crypto.createHash('sha256').update(lines.slice(s, e + 1).join('\n'), 'utf8').digest('hex');
    assert.equal(actualSha, expectedSha, `D171 Hero region "${name}" changed!`);
  }
});
