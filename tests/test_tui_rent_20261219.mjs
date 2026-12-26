import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import test from 'node:test';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { readOperatorToken } from '../server/lib/operator-auth.mjs';

const exec = promisify(execFile);
const cli = path.resolve(import.meta.dirname, '../bin/teharness.mjs');
const RENTAL_ID = 'tegpu-' + 'a1'.repeat(12);

function findPython() {
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    const candidate = path.join(dir, 'python3');
    if (dir && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

// The hub starts rentals through Instance Manager. A stand-in records every call
// and answers the live list, models, quote, rental and stop requests.
async function rentFixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tui-rent-test-'));
  const log = path.join(home, 'calls.ndjson');
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  // No systemd-run on this PATH: the rental starts as a plain child, never a real user unit.
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  const runner = path.join(home, 'te-instance-manager');
  fs.writeFileSync(runner, `#!/usr/bin/env node
const fs = require('node:fs'), args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
const print = (d) => console.log(JSON.stringify(d));
const value = (k) => args.includes(k) ? args[args.indexOf(k) + 1] : null;
const rental = { id: ${JSON.stringify(RENTAL_ID)}, status: 'running', model: 'qwen4:35b-a3b', gpu_id: 'L40S', tools: true,
  endpoint_url: 'http://127.0.0.1:39999/v1', solo_windows: 1, stoppable: true, remaining_seconds: 1500, rate: 1.8269 };
if (args[0] === 'managed' && args[1] === 'list') print({ ok: true, instances: [rental] });
else if (args[0] === 'managed' && args[1] === 'status') print({ ok: true, instance: rental });
else if (args[0] === 'managed' && args[1] === 'models') print({ ok: true, models: [
  { tag: 'qwen4:35b-a3b', label: 'Qwen 4 35B everyday agents', fits: true },
  { tag: 'qwen3.8-flash-next:125b', label: 'Flash-Next 125B', fits: false, issue: 'Choose H200' }] });
else if (args[0] === 'managed' && args[1] === 'stop') print({ ok: true, stopping: true });
else if (args[0] === 'nebius' && args.includes('--live')) print({ ok: true, source: 'live', fetched_at: new Date().toISOString(),
  gpus: [{ name: 'L40S', platform: 'gpu-l40s-d', preset: '1gpu-16vcpu-96gb', region: 'eu-north1', tier: 'on_demand',
    vram: 48, available: 3, total_usd_hr: 1.8269 },
    { name: 'RTX 5090', provider: 'vast', platform: 'vast', preset: '1gpu-8vcpu-30gb', region: 'Vast \\u00b7 KR', tier: 'on_demand',
      vram: 32, available: 2, total_usd_hr: 0.61, hosting_type: 1, secure_cloud: true }] });
else if (args[0] === 'nebius' && args.includes('--quote')) print({ ok: true, source: 'live', checked_at: '2026-12-19T09:00:00Z',
  gpu: 'L40S', region: value('--region'), tier: 'on_demand', model: value('--model'), minutes: Number(value('--minutes')),
  rate_usd_hr: 1.8269, estimate_usd: Number((1.8269 * Number(value('--minutes')) / 60).toFixed(4)), fit: 'ok', confirm_word: 'RENT' });
else if (args[0] === 'nebius' && args.includes('--confirm')) console.log('Rental confirmed in TEHarness');
else process.exit(3);
`, { mode: 0o700 });
  const prev = { runner: process.env.TEHARNESS_MANAGED_RUNNER, path: process.env.PATH };
  process.env.TEHARNESS_MANAGED_RUNNER = runner;
  process.env.PATH = bin;
  const srv = createHarnessServer({ stateDir: home, host: '127.0.0.1', port: 0, workspaceDir: home,
    execMode: 'live-cli', probeVersionsOnStart: false, attachConnectors: false, quiet: true });
  const { url } = await srv.listen();
  t.after(async () => {
    await srv.close();
    for (const [k, v] of [['TEHARNESS_MANAGED_RUNNER', prev.runner], ['PATH', prev.path]]) {
      if (v == null) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { url, token: readOperatorToken(home), calls, bin, stateDir: home };
}

const terminalProbe = String.raw`
import sys, os, subprocess, pty, fcntl, select, struct, termios, re, json, time, signal
width, height = map(int, sys.argv[1:3])
events, expected = json.loads(sys.argv[3])
master, slave = pty.openpty()
fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH',height,width,0,0))
proc = subprocess.Popen(sys.argv[4:], stdin=slave,stdout=slave,stderr=slave,start_new_session=True)
os.close(slave)
def read_for(duration):
    data = b''
    deadline = time.monotonic()+duration
    while time.monotonic()<deadline:
        if select.select([master],[],[],.025)[0]:
            try: chunk = os.read(master,65536)
            except OSError: break
            if not chunk: break
            data += chunk
    return re.sub(r'\x1b\][^\x07]*?\x07|\x1b\[[0-9?;:>!<]*[ -/]*[@-~]','',data.decode('utf8','replace'))
def frame(index):
    deadline = time.monotonic()+15
    screen = read_for(.25)
    while expected[index] not in screen and proc.poll() is None and time.monotonic() < deadline:
        screen += read_for(.12)
    print(json.dumps(screen),flush=True)
    if expected[index] not in screen:
        raise AssertionError("Missing terminal frame "+str(index)+": "+expected[index])
try:
    frame(0)
    for i,item in enumerate(events,1):
        os.write(master,item.encode())
        frame(i)
finally:
    try: os.killpg(proc.pid, signal.SIGTERM)
    except ProcessLookupError: pass
    proc.wait(timeout=5)
    os.close(master)
`;

async function terminal(hub, width, height, events, expected) {
  const python = findPython.call(null) || '/usr/bin/python3';
  const res = await exec(python, ['-c', terminalProbe, String(width), String(height), JSON.stringify([events, expected]),
    process.execPath, cli, 'tui', '--url', hub.url, '--view', 'instances'],
  { env: { ...process.env, PATH: hub.bin, TEHARNESS_OPERATOR_TOKEN: hub.token, TEHARNESS_INSTANCE_MANAGER: 'builtin', TERM: 'xterm-256color' }, timeout: 240000 });
  return res.stdout.trim().split('\n').map((s) => JSON.parse(s));
}

async function waitFor(check, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = check();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  return check();
}

test('TUI rents a live Nebius GPU only after a live quote and the typed confirmation, then stops it', async (t) => {
  const python = findPython();
  if (!python) return t.skip('python3 is required for the terminal probe');
  const hub = await rentFixture(t);
  const frames = await terminal({ ...hub, python }, 140, 44,
    ['n', 'r', '\x1b', 'r', '+', '\r', 'REN', '\r', 'T', '\r', 's', '\x1b[D\r'],
    ['GPU INSTANCE MANAGER', 'L40S', 'TOOLSENABLED GPU RENTALS · NEBIUS', 'TOOLSENABLED GPU RENTALS', 'Qwen 4 35B everyday agents', '30 min',
      'Live $1.8269/h', 'REN▏', 'Type RENT to confirm.', 'RENT▏', 'Renting Nebius L40S at up to $1.8269/h', 'Turn this GPU off?', 'Releasing L40S.']);
  assert.match(frames[1], /Enter\s*\/\s*r Configure & Rent|r\/Enter Configure & Rent/);
  assert.match(frames[2], /Loading models|Qwen 4 35B/);
  assert.match(frames[4], /Flash-Next 125B.*Choose H200/);
  assert.match(frames[6], /(?:about |~)\$0\.91 for 30 min · fit ok/);
  assert.match(frames[10], /Attached \d+\/\d+ · 1 TESolo window · auto-stop in 25m · \$1\.83\/h/);
  assert.match(frames[10], /s Stop GPU/);
  assert.doesNotMatch(frames.join(' '), /undefined|NaN/);

  const rent = await waitFor(() => hub.calls().find((a) => a[0] === 'nebius' && a.includes('--confirm')));
  assert.ok(rent, 'rental call reached Instance Manager');
  const value = (k) => rent[rent.indexOf(k) + 1];
  assert.equal(value('--confirm'), 'RENT');
  assert.equal(value('--max-usd-hr'), '1.8269');
  assert.equal(value('--minutes'), '30');
  assert.equal(value('--model'), 'qwen4:35b-a3b');
  assert.equal(value('--gpu'), 'gpu-l40s-d');
  assert.equal(value('--host-preset'), '1gpu-16vcpu-96gb');
  assert.equal(value('--tier'), 'on-demand');
  assert.equal(value('--open'), 'harness');
  // Exactly one rental: Escape, the stale-word refusal and the quote never start one.
  assert.equal(hub.calls().filter((a) => a[0] === 'nebius' && a.includes('--confirm')).length, 1);
  assert.equal(hub.calls().filter((a) => a[0] === 'nebius' && a.includes('--quote')).length, 1);
  assert.ok(hub.calls().some((a) => a[0] === 'managed' && a[1] === 'stop' && a[2] === RENTAL_ID));
});

test('TUI rent sheet refuses an out-of-range auto-stop and warns clearly on a tight model without quoting early', async (t) => {
  const python = findPython();
  if (!python) return t.skip('python3 is required for the terminal probe');
  const hub = await rentFixture(t);
  const frames = await terminal({ ...hub, python }, 140, 44,
    ['n', 'r', 'e', '2\r', '\x7f90\r', '\x1b[B', '\x1b'],
    ['GPU INSTANCE MANAGER', 'L40S', 'Qwen 4 35B everyday agents', 'Auto-stop minutes', 'Invalid', '90 min', '› Flash-Next 125B', 'TOOLSENABLED GPU RENTALS']);
  assert.match(frames[5], /Auto-stop minutes · 90/);
  assert.match(frames[6], /Choose H200/);
  assert.equal(hub.calls().filter((a) => a[0] === 'nebius' && (a.includes('--quote') || a.includes('--confirm'))).length, 0);
});

test('teharness im managed quote/rent/rentals/stop rent only with a confirmed rate and stop by id or unit', async (t) => {
  const hub = await rentFixture(t);
  const env = { ...process.env, PATH: hub.bin, TEHARNESS_OPERATOR_TOKEN: hub.token };
  const im = async (...args) => {
    try {
      const { stdout } = await exec(process.execPath, [cli, 'im', ...args, '--url', hub.url], { env });
      return { code: 0, out: stdout };
    } catch (e) {
      return { code: e.code, out: String(e.stdout || '') + String(e.stderr || '') };
    }
  };
  const target = ['--gpu', 'gpu-l40s-d', '--host-preset', '1gpu-16vcpu-96gb', '--region', 'eu-north1', '--model', 'qwen4:35b-a3b', '--minutes', '30'];
  const offers = await im('nebius', '--on-demand');
  assert.match(offers.out, /rent: (?:--vendor nebius )?--gpu gpu-l40s-d --host-preset 1gpu-16vcpu-96gb --region eu-north1/);
  assert.match(offers.out, /RTX 5090/);
  assert.doesNotMatch(offers.out, /rent: --gpu vast/);
  assert.match(offers.out, /Vast(?:\.ai)? rows: Secure Cloud datacenter hosts/);
  const models = JSON.parse((await im('managed', 'models', '--vram', '48', '--json')).out);
  assert.deepEqual(models.models.map((m) => m.fits), [true, false]);
  const quote = await im('managed', 'quote', ...target);
  assert.equal(quote.code, 0);
  assert.match(quote.out, /Live \$1\.8269\/h · about \$0\.91 for 30 min · fit ok/);
  assert.match(quote.out, /--confirm "?RENT"? --max-usd-hr 1\.8269/);
  // Refused before reaching Instance Manager: no confirmation, no rate cap, wrong word.
  assert.match((await im('managed', 'rent', ...target)).out, /--confirm RENT --max-usd-hr/);
  assert.match((await im('managed', 'rent', ...target, '--confirm', 'RENT')).out, /--max-usd-hr/);
  assert.match((await im('managed', 'rent', ...target, '--confirm', 'yes', '--max-usd-hr', '2')).out, /--confirm RENT/);
  assert.equal(hub.calls().filter((a) => a[0] === 'nebius' && a.includes('--confirm')).length, 0);
  const rent = JSON.parse((await im('managed', 'rent', ...target, '--confirm', 'RENT', '--max-usd-hr', '1.8269', '--json')).out);
  assert.match(rent.unit, /^tegpu-rent-[0-9a-f]{16}$/);
  const call = await waitFor(() => hub.calls().find((a) => a[0] === 'nebius' && a.includes('--confirm')));
  assert.equal(call[call.indexOf('--max-usd-hr') + 1], '1.8269');
  assert.equal(call[call.indexOf('--minutes') + 1], '30');
  const rentals = JSON.parse((await im('managed', 'rentals', '--json')).out);
  assert.equal(rentals.rentals[0].unit, rent.unit);
  const list = await im('managed', 'list');
  assert.match(list.out, /L40S · running · \d+\/\d+ attached \(1 TESolo\) · auto-stop 25 min ·[\s│]+\$1\.83\/h/);
  assert.match(list.out, /stop: teharness im (?:managed|rentals) stop tegpu-a1a1/);
  assert.notEqual((await im('managed', 'stop', RENTAL_ID)).code, 0);
  assert.equal((await im('managed', 'stop', RENTAL_ID, '--delete-files')).code, 0);
  assert.ok(hub.calls().some((a) => a[0] === 'managed' && a[1] === 'stop' && a[2] === RENTAL_ID));
  assert.notEqual((await im('managed', 'stop', 'not-a-rental')).code, 0);
});

test('TUI refuses to rent a compare-only Vast row without an offer ID', async (t) => {
  const python = findPython();
  if (!python) return t.skip('python3 is required for the terminal probe');
  const hub = await rentFixture(t);
  const frames = await terminal({ ...hub, python }, 140, 44, ['n', '\x1b[B', 'r'],
    ['GPU INSTANCE MANAGER', 'RTX 5090', '(2/2)', 'This offer cannot be rented right now']);
  assert.doesNotMatch(frames[3], /TOOLSENABLED GPU RENTALS · VAST/);
  assert.equal(hub.calls().filter((a) => a[0] === 'managed' && a[1] === 'models').length, 0);
});
