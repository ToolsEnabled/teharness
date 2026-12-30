import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { localFetch } from './fixture-http.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

function makeTempDir(t, prefix = 'teharness-ui-latency-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seedMultiLeadState(stateDir, leadCount = 6, msgCount = 24) {
  const hd = path.join(stateDir, 'lead-history');
  fs.mkdirSync(hd, { recursive: true });
  const leads = [];
  for (let i = 0; i < leadCount; i++) {
    const id = `lead-lat-${i}`;
    const msgs = [];
    for (let m = 0; m < msgCount; m++) {
      msgs.push(m % 2 === 0
        ? { id: `m_${i}_${m}`, role: 'user', at: new Date(Date.now() - (msgCount - m) * 60000).toISOString(), text: `Prompt ${i}-${m}` }
        : {
          id: `m_${i}_${m}`,
          role: 'assistant',
          at: new Date(Date.now() - (msgCount - m) * 55000).toISOString(),
          provider: 'antigravity',
          providerLabel: 'Antigravity',
          model: 'gemini-4-neon',
          modelLabel: 'Gemini 4 Neon',
          modelShort: 'Gem 4 Neon',
          thinking: `Checking render cache ${i}.${m}`,
          toolEvents: [{ id: `t_${i}_${m}`, kind: 'tool', name: 'read_file', input: 'web/app.js', output: 'ok', status: 'done', durationMs: 11 }],
          text: `### Turn ${i}.${m}\n\nVerified **cache** and \`fast path\`.\n\n\`\`\`js\nconst n = ${m};\n\`\`\``,
        });
    }
    fs.writeFileSync(path.join(hd, `${id}.json`), JSON.stringify({ historyFormat: 'split-v1', leadId: id, messages: msgs }));
    leads.push({
      id,
      name: `Latency Lead ${i}`,
      computerId: 'local',
      computerName: 'This computer',
      provider: 'antigravity',
      model: 'gemini-4-neon',
      modelLabel: 'Gemini 4 Neon',
      modelShort: 'Gem 4 Neon',
      workspaceId: 'ws-lat',
      workspace: ROOT,
      branch: `feat/lat-${i}`,
      status: 'ready',
      mode: 'ACT',
      effort: 'high',
      parallelism: 'normal',
      fleetModePinned: true,
      speedTier: 'standard',
      unread: 0,
      asks: [],
      workers: [],
      diffs: [],
      queue: [],
    });
  }
  Object.assign(leads[1], { provider: 'codex', model: 'gpt-6.2-sol', modelLabel: 'GPT-6.2 Sol', modelShort: 'GPT-6.2 Sol' });
  Object.assign(leads[2], { provider: 'codex', model: 'gpt-6.2-astra', modelLabel: 'GPT-6.2 Astra', modelShort: 'GPT-6.2 Astra' });
  fs.writeFileSync(path.join(stateDir, 'harness-state.json'), JSON.stringify({
    version: 3,
    historyFormat: 'split-v1',
    execMode: 'preview',
    fleetMode: 'normal',
    uiTheme: 'dark',
    activeLeadId: leads[0].id,
    sideLeadIds: [leads[1].id],
    sideChatsExplicit: true,
    defaultWorkspaceId: 'ws-lat',
    workspaces: [{
      id: 'ws-lat',
      name: 'Latency WS',
      path: ROOT,
      computerId: 'local',
      folders: [{ computerId: 'local', path: ROOT, name: 'teharness' }],
      computers: [{ computerId: 'local', allowWorkers: true }],
    }],
    leads,
    board: [],
  }));
}

test('TUI PTY cache coherence across typing, PageUp/PageDown from cold bottom-up render, lead switching, and Escape', {
  skip: process.platform === 'win32',
}, async (t) => {
  const dir = makeTempDir(t);
  seedMultiLeadState(dir);
  const srv = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    execMode: 'preview',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    attachConnectors: false,
    localLlmUrl: 'http://127.0.0.1:9',
    apiUrl: 'http://127.0.0.1:9',
    teciApiEnabled: true,
  });
  const { url } = await srv.listen();
  try {
    const py = `
import os, pty, select, subprocess, sys, time, json, struct, fcntl, termios, re, urllib.request
node_bin, tui_path, url = sys.argv[1], sys.argv[2], sys.argv[3]
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 36, 132, 0, 0))
env = os.environ.copy()
env["TERM"] = "xterm-256color"
env["NO_COLOR"] = ""
proc = subprocess.Popen([node_bin, tui_path, "--url", url], stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True)
os.close(slave)

def strip_ansi(b):
    return re.sub(rb"\\x1b\\[[0-9;?]*[A-Za-z]", b"", b).decode("utf-8", "ignore")

def drain_pty(wait_s=0.05):
    end = time.monotonic() + wait_s
    while time.monotonic() < end:
        r, _, _ = select.select([master], [], [], max(0.005, end - time.monotonic()))
        if not r: break
        if not os.read(master, 65536): break

def read_until(pred, timeout_s=4.0):
    buf = b""
    t_end = time.monotonic() + timeout_s
    while time.monotonic() < t_end:
        r, _, _ = select.select([master], [], [], max(0.01, t_end - time.monotonic()))
        if not r: continue
        c = os.read(master, 65536)
        if not c: break
        buf += c
        if pred(buf): return buf
    return buf

def has_synced(buf, needle):
    idx = buf.find(needle)
    return idx >= 0 and b"\\x1b[?2026l" in buf[idx:]

init = read_until(lambda b: b"Latency Lead 0" in b and has_synced(b, b"Turn 0.23"), 10.0)
assert b"Turn 0.23" in init, "newest reply did not render"
assert b"Turn 0.1 " not in init, "first frame must show the tail"
drain_pty(0.05)

# Type into composer and verify echo
os.write(master, b"fast-tui-check")
typed = read_until(lambda b: has_synced(b, b"fast-tui-check"), 2.0)
assert b"fast-tui-check" in typed, "typed draft did not echo"
os.write(master, b"\\x15")
read_until(lambda b: b"\\x1b[?2026l" in b, 1.0)
drain_pty(0.02)

# PageUp once from cold bottom-up render: verify Paused scroll bar appears with reasonable offset (not jumping to top!)
os.write(master, b"\\x1b[5~")
pgup = strip_ansi(read_until(lambda b: has_synced(b, b"Paused") or has_synced(b, b"above bottom"), 2.0))
assert "Paused" in pgup or "above bottom" in pgup, f"PageUp did not pause scroll: {pgup[-300:]}"
m = re.search(r"(\\d+)L", pgup)
assert m and int(m.group(1)) <= 40, f"PageUp offset jumped unexpectedly: {pgup[-200:]}"

for _ in range(26):
    os.write(master, b"\\x1b[5~")
    older = read_until(lambda b: b"\\x1b[?2026l" in b, 1.0)
    if "Turn 0.1 " in strip_ansi(older):
        break
else:
    raise AssertionError("older retained reply could not be reached")

# End key returns to bottom
drain_pty(0.02)
os.write(master, b"\\x1b[F")
end_frame = read_until(lambda b: has_synced(b, b"Turn 0.23"), 2.0)
assert b"Turn 0.23" in end_frame, "End key did not return to bottom"
drain_pty(0.05)

def shortcut(sequence, evidence):
    drain_pty(0.05)
    os.write(master, sequence)
    frame = read_until(lambda b: has_synced(b, evidence), 6.0)
    assert evidence in frame, f"shortcut {sequence!r} did not show {evidence!r}"

shortcut(b"\\x1b[1;2B", b"Turn 1.23")
shortcut(b"\\x1b[1;2A", b"Turn 0.23")
shortcut(b"\\x1b[1;3A", "Effort → XHigh".encode())
shortcut(b"\\x1b[1;3B", "Effort → High".encode())
shortcut(b"\\x1b[1;4C", "Fleet → Efficient-Fast".encode())
shortcut(b"\\x1b[1;4D", "Fleet → TEHarness Fleet Standard".encode())
shortcut(b"\\x1bs", b"16n global")
shortcut(b"\\x1b[1;2C", "Side Chat →".encode())
shortcut(b"\\x1b[1;2C", b"WORKER DAG")
shortcut(b"\\x1b[1;2D", "Side Chat →".encode())
shortcut(b"\\x1b[1;2D", b"Turn 0.23")

# Speed slash commands use the normal composer and persist the chosen tier.
def check_speed(command, lead_id, tier, feedback):
    os.write(master, b"\\x15")
    time.sleep(0.05)
    drain_pty(0.05)
    os.write(master, command.encode())
    read_until(lambda b: command in strip_ansi(b), 3.0)
    os.write(master, b"\\r")
    frame = read_until(lambda b: feedback in strip_ansi(b), 5.0)
    assert feedback in strip_ansi(frame), f"shortcut {command!r} did not show {feedback!r}"
    with urllib.request.urlopen(url + "/api/state", timeout=3) as response:
        lead = next(row for row in json.load(response)["leads"] if row["id"] == lead_id)
    assert lead["speedTier"] == tier, (command, lead["speedTier"])

check_speed("/ultrafast", "lead-lat-0", "standard", "does not support Ultrafast")
shortcut(b"\\x1b[1;2B", b"Turn 1.23")
check_speed("/fast", "lead-lat-1", "fast", "Tier → Fast")
check_speed("/fast", "lead-lat-1", "standard", "Tier → Standard")
check_speed("/ultrafast", "lead-lat-1", "ultrafast", "Tier → Ultra")
check_speed("/ultrafast", "lead-lat-1", "standard", "Tier → Standard")
check_speed("/fast ultrafast", "lead-lat-1", "standard", "Use /fast [on|off]")
shortcut(b"\\x1b[1;2B", b"Turn 2.23")
check_speed("/ultrafast", "lead-lat-2", "standard", "does not support Ultrafast")

# Open Command Palette (Ctrl+P) and close with Escape
drain_pty(0.02)
os.write(master, b"\\x10")
pal = read_until(lambda b: has_synced(b, b"Palette"), 2.0)
assert b"Palette" in pal, "Ctrl+P did not open palette"
os.write(master, b"\\x1b")
esc = read_until(lambda b: b"\\x1b[?2026l" in b, 2.0)
assert b"\\x1b[?2026l" in esc, "Escape did not close palette"

os.write(master, b"\\x1b[27;5u")
try: proc.wait(timeout=2)
except Exception: proc.kill()
os.close(master)
print("OK")
`;
    const out = await new Promise((resolve, reject) => {
      const child = spawn('python3', ['-c', py, process.execPath, path.join(ROOT, 'tui/teharness-tui.mjs'), url], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '', stderr = '';
      child.stdout.on('data', (c) => { stdout += c; });
      child.stderr.on('data', (c) => { stderr += c; });
      child.on('close', (code) => code === 0 ? resolve(stdout.trim()) : reject(new Error(stderr || `exit ${code}`)));
    });
    assert.equal(out, 'OK');
  } finally {
    await srv.close();
  }
});
