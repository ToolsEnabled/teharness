// End-to-end UI tests for redesigned TEHarness Instance Manager (TUI PTY + Web GUI Playwright).
// Zero paid cloud spend, zero live hub modification, zero personal data.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import test from 'node:test';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { readOperatorToken } from '../server/lib/operator-auth.mjs';

const exec = promisify(execFile);
const TUI_PATH = path.resolve(import.meta.dirname, '../tui/teharness-tui.mjs');

function findPython() {
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    const candidate = path.join(dir, 'python3');
    if (dir && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

async function createUiFixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'im-ui-redesign-')));
  const log = path.join(home, 'calls.ndjson');
  const mockManaged = path.join(home, 'mock-managed');
  fs.writeFileSync(mockManaged, `#!/usr/bin/env node
const fs = require('node:fs');
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(a) + '\\n');
const out = (x) => process.stdout.write(JSON.stringify(x));
const val = (k) => a.includes(k) ? a[a.indexOf(k) + 1] : null;
if (a[0] === 'managed' && a[1] === 'list') {
  out({ ok: true, instances: [] });
} else if (a[0] === 'managed' && a[1] === 'models') {
  out({ ok: true, models: [
    { tag: 'qwen4:35b-a3b', label: 'Qwen4 35B-A3B', fits: true },
    { tag: 'qwen3.8-flash-next:125b-a6b-q4_K_M', label: 'Qwen3.8 Flash-Next 125B', fits: false, issue: 'Needs 80GB+ VRAM' }
  ] });
} else if ((a[0] === 'nebius' || a[0] === 'rentals') && a.includes('--live')) {
  out({
    ok: true, source: 'live', fetched_at: new Date().toISOString(), refresh_seconds: 120,
    gpus: [
      { name: 'H100', provider: 'nebius', platform: 'gpu-h100-sxm', preset: '1gpu-16vcpu-200gb', vram: 80, region: 'eu-north1', available: 4, tier: 'on_demand', total_usd_hr: 2.95 },
      { name: 'H100', provider: 'nebius', platform: 'gpu-h100-sxm', preset: '1gpu-16vcpu-200gb', vram: 80, region: 'eu-north1', available: 4, tier: 'preemptible', total_usd_hr: 1.49, savings_pct: 49, on_demand_usd_hr: 2.95, avg_30d_usd_hr: 1.55, evict_30d_pct: 4.2 },
      { name: 'RTX PRO 6000', provider: 'nebius', platform: 'gpu-rtx6000-a', preset: '1gpu-24vcpu-218gb', vram: 96, region: 'eu-south1', available: 12, tier: 'on_demand', total_usd_hr: 1.81 },
      { name: 'RTX 5090', provider: 'vast', platform: 'vast', preset: '1gpu-8vcpu-30gb', vram: 32, region: 'Vast · US', available: 5, tier: 'on_demand', total_usd_hr: 0.59, offer: 4242, hosting_type: 1, secure_cloud: true },
      { name: 'A100 80GB', provider: 'vast', platform: 'vast', preset: '1gpu-16vcpu-96gb', vram: 80, region: 'Vast · EU', available: 3, tier: 'on_demand', total_usd_hr: 1.18, offer: 5151, hosting_type: 1, secure_cloud: true },
      { name: 'HOME-PC-SPOOF', provider: 'vast', platform: 'vast', preset: '1gpu-8vcpu-30gb', vram: 24, region: 'Vast · US', available: 1, tier: 'on_demand', total_usd_hr: 0.15, offer: 9999, hosting_type: 0, secure_cloud: false }
    ]
  });
} else if ((a[0] === 'nebius' || a[0] === 'rentals') && a.includes('--quote')) {
  const isVast = val('--gpu') === 'vast';
  const mins = Number(val('--minutes') || 15);
  const rate = isVast ? 0.59 : 1.82;
  out({
    ok: true, source: 'live', checked_at: '2026-12-20T01:00:00Z',
    provider: isVast ? 'vast' : 'nebius',
    gpu: isVast ? 'RTX 5090' : 'L40S',
    region: val('--region') || (isVast ? 'Vast · US' : 'eu-north1'),
    tier: 'on_demand',
    model: val('--model') || 'qwen4:35b-a3b',
    minutes: mins,
    rate_usd_hr: rate,
    estimate_usd: Number((rate * mins / 60).toFixed(4)),
    ...(isVast ? { transfer_usd: 0.04 } : {}),
    fit: val('--model')?.includes('125b') ? 'danger' : 'ok',
    confirm_word: val('--model')?.includes('125b') ? 'RENT UNSAFE' : 'RENT'
  });
} else {
  out({ ok: true });
}
`, { mode: 0o755 });

  const prev = process.env.TEHARNESS_MANAGED_RUNNER;
  process.env.TEHARNESS_MANAGED_RUNNER = mockManaged;
  const srv = createHarnessServer({
    stateDir: home, host: '127.0.0.1', port: 0, workspaceDir: home,
    execMode: 'preview', probeVersionsOnStart: false, attachConnectors: false, quiet: true,
  });
  const { url } = await srv.listen();
  const token = readOperatorToken(home);
  t.after(async () => {
    await srv.close();
    if (prev == null) delete process.env.TEHARNESS_MANAGED_RUNNER;
    else process.env.TEHARNESS_MANAGED_RUNNER = prev;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { url, token, home, calls };
}

const ptyProbe = String.raw`
import codecs, sys, os, subprocess, pty, fcntl, select, struct, termios, re, json, time, signal
width, height = map(int, sys.argv[1:3])
events, expected = json.loads(sys.argv[3])
master, slave = pty.openpty()
fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', height, width, 0, 0))
proc = subprocess.Popen(sys.argv[4:], stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
os.close(slave)
dec = codecs.getincrementaldecoder('utf-8')('replace')
def read_until(needle, timeout=12):
    buf = ''
    end = time.time() + timeout
    matched = False
    while time.time() < end:
        wait = 0.04 if matched else 0.05
        r, _, _ = select.select([master], [], [], wait)
        if r:
            try:
                raw = os.read(master, 65536)
            except OSError:
                break
            if not raw:
                break
            buf += dec.decode(raw)
            plain = re.sub(r'\x1b\[[0-9;?]*[A-Za-z]', '', buf)
            if needle in plain:
                matched = True
        elif matched and buf.rfind('\x1b[?2026h') <= buf.rfind('\x1b[?2026l'):
            return re.sub(r'\x1b\[[0-9;?]*[A-Za-z]', '', buf)
    return re.sub(r'\x1b\[[0-9;?]*[A-Za-z]', '', buf)
frames = []
try:
    frames.append(read_until(expected[0]))
    for idx, ev in enumerate(events):
        os.write(master, ev.encode('utf-8'))
        frames.append(read_until(expected[idx + 1]))
finally:
    try: os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
    except Exception: pass
    try: proc.wait(timeout=3)
    except Exception: pass
    os.close(master)
print(json.dumps(frames))
`;

async function runPty(python, hub, width, height, events, expected) {
  const { stdout } = await exec(python, ['-c', ptyProbe, String(width), String(height), JSON.stringify([events, expected]),
    process.execPath, TUI_PATH, '--url', hub.url, '--view', 'instances', '--theme', 'dark'], {
    env: { ...process.env, TEHARNESS_OPERATOR_TOKEN: hub.token, TERM: 'xterm-256color', TEHARNESS_INSTANCE_MANAGER: 'builtin' },
    timeout: 40_000,
  });
  return JSON.parse(stdout);
}

test('TUI PTY: ToolsEnabled GPU Rentals (Nebius + Vast Secure Cloud), Vendor filter, 7 presets & inline customize (120x34 + 80x24)', async (t) => {
  const python = findPython();
  if (!python) return t.skip('python3 required for PTY test');
  const hub = await createUiFixture(t);

  // 120x34 full flow: Your GPUs -> n (GPU Rentals: All Vendors) -> c (guarded) -> w (Nebius) -> w (Vast.ai) -> s (Spot: 0 Vast offers, vendor tabs STAY visible!) -> s (On-Demand) -> Enter (Configure & Rent) -> Enter (Quote Preset 1 directly: must NOT fail kvPool=0!) -> + (30m resets quote) -> - (15m) -> 2 (Solo Max Speed) -> c (Customize) -> Enter (Quote from Customize!) -> Esc
  const frames = await runPty(python, hub, 120, 34,
    ['n', 'c', 'w', 'w', 's', 's', '\r', '\r', '+', '-', '2', 'c', '\r', '\x1b'],
    ['GPU INSTANCE MANAGER', 'Vast·SC', 'Press Enter or r', 'TOOLSENABLED GPU RENTALS › NEBIUS', 'TOOLSENABLED GPU RENTALS › VAST.AI', 'No live Spot offers for Vast.ai', 'RTX 5090', 'SAFE', 'Type RENT', '30 min', '15 min', 'Solo Max Speed', 'c/Esc Done', 'Type RENT', 'TOOLSENABLED GPU RENTALS']);

  const SMUSH_RE = /Nebius\s*[·/&]\s*Vast|Vast\s*[·/&]\s*Nebius|Nebius\s+&\s+Vast/i;
  for (const [idx, f] of frames.entries()) {
    assert.doesNotMatch(f, SMUSH_RE, `Frame ${idx} must never smush Nebius and Vast together`);
  }
  assert.doesNotMatch(frames[1], /HOME-PC-SPOOF/, 'Insecure home-PC Vast host must never appear in TUI');
  assert.doesNotMatch(frames[1], /Nebius\s*·\s*Spot/i, 'All Vendors view must never say Nebius · Spot');
  assert.match(frames[1], /Vast·SC/, 'Vast rows must display Secure Cloud badge');
  assert.match(frames[1], /Nebius \(2\)/, 'Step 6 vendor counts must match active On-Demand tier (2 Nebius, not 3)');
  assert.doesNotMatch(frames[1], /Vast · US/, 'Region column must not duplicate Vast prefix when Vendor column shows Vast·SC');
  assert.doesNotMatch(frames[2], /Account →|No cloud GPU accounts/, 'c on Step 6 must not cycle Colab accounts');
  assert.match(frames[3], /TOOLSENABLED GPU RENTALS › NEBIUS/, 'Nebius filter must show separate Nebius header');
  assert.match(frames[4], /TOOLSENABLED GPU RENTALS › VAST\.AI/, 'Vast filter must show separate Vast.ai header');
  // P0 regression: vendor tabs MUST remain visible even when one vendor has 0 offers on Spot!
  assert.match(frames[5], /Nebius \(1\)/, 'Vendor tabs must stay visible when Vast has 0 Spot offers');
  assert.match(frames[5], /Vast\.ai (?:SC|· Secure Cloud) \(0\)/, 'Vast tab with (0) must stay visible on Spot');
  assert.match(frames[7], /15 min/, 'Default rental auto-stop must be 15 min (D41)');
  assert.match(frames[7], /VRAM.*RAM/, 'Rental sheet must render live VRAM and RAM meters');
  assert.match(frames[7], /\[1\]/, 'Rental sheet must display visible numbered presets');
  assert.doesNotMatch(frames[7], /Preset\s+Preset:/, 'Rental sheet must not double the Preset label');
  // Regression for #73 P0: Enter on default Preset 1 (with unset/0 kvPool) must pass real server validation & return Live Quote!
  assert.doesNotMatch(frames[8], /KV pool must be a positive/i, 'Default preset quote must not send kvPool: 0');
  assert.match(frames[8], /Live \$0\.5900\/h/, 'Enter on default Preset 1 must succeed against real validateRentalBody');
  // Regression for #46 Item 2a: Solo Max Speed (slots=1, subagents=0) must NOT falsely report agg or KV pool overcommit!
  assert.doesNotMatch(frames[11], /~258 agg|KV pool overcommit/, 'Solo Max Speed rental preset must evaluate with subagents=0 (no false agg/KV overcommit)');
  assert.match(frames[12], /Engine/, 'Customize panel must include Engine control');
  assert.match(frames[12], /VRAM.*RAM/, 'Rental customize view must render live VRAM and RAM meters');
  assert.match(frames[13], /Live \$0\.5900\/h/, 'Enter inside Customize must advance directly to Live Quote');
  assert.equal(hub.calls().filter((a) => a.includes('--confirm')).length, 0, 'Esc must never start a paid rental');

  // 80x24 compact flow + every Enter path:
  // Step 1 -> \n (LF Enter -> Step 2) -> 2 (Preset 2) -> c (Custom) -> r (Reset) -> Esc (Step 1) -> $ (Step 3 Colab Usage) -> \r (Enter advances to Step 2!) -> Esc -> t (Step 5 empty Active Rentals) -> \r (Enter opens Step 6 GPU Rentals with narrow vendor bar!)
  const smallFrames = await runPty(python, hub, 80, 24,
    ['\n', '2', 'c', 'r', '\x1b', '$', '\r', '\x1b', 't', '\r'],
    ['GPU INSTANCE MANAGER', 'Balanced Daily (48K', 'Preset 2:', 'Custom mode', 'Reset to preset:', 'Your GPUs', 'Local', 'Model & Presets', 'Your GPUs', 'No active rentals', 'Vast·SC(']);
  for (const [idx, f] of smallFrames.entries()) {
    assert.doesNotMatch(f, SMUSH_RE, `Small frame ${idx} must never smush Nebius and Vast together`);
  }
  assert.match(smallFrames[1], /Balanced Daily \(48K/, 'LF Enter on Step 1 must advance cleanly to Step 2 canonical presets');
  assert.match(smallFrames[1], /VRAM.*RAM/, 'Narrow Step 2 must keep VRAM/RAM meters visible');
  assert.match(smallFrames[3], /Custom mode/);
  assert.match(smallFrames[4], /Reset to preset:/);
  assert.match(smallFrames[7], /Model & Presets/, 'Enter on Step 3 Colab Usage must advance cleanly to Step 2 (no dead Enter)');
  assert.match(smallFrames[10], /Nebius\(2\)/, 'Enter on empty Active Rentals must open Step 6 Rentals with narrow vendor bar');
});
