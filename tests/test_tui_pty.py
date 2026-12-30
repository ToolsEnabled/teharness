#!/usr/bin/env python3
"""
test_tui_pty.py — Real POSIX PTY and system wcwidth() verification suite for TEHarness TUI.
Proves:
  1. Zero line-width overflow and zero wide-emoji (wcwidth >= 2) chrome across
     4 real terminal sizes (144x40, 120x34, 100x28, 80x24) x
     (6 views + 5 modals + accounts-key + slash-popup = 52 frames).
  2. Zero flicker/wrap glitches (explicit DECAWM + cursor addressing + synchronized output).
  3. Live 1-tap empty-draft controls (Left/Right Effort, Up/Down Switch Lead/Worker/Offload,
     Alt+W Main<->Side + clearUnread, Shift+Tab Ask<->Work), non-empty draft Left/Right cursor
     isolation, Alt+E / 'e' execMode toggle + driverVersion in Alt+A Accounts modal, inline 'k'
     masked API key save / 'x' clear, '/' unified Action Menu, Alt+B broadcast, Alt+? Help,
     Alt+4/T/R/H, SGR mouse (zero leak), resize 144x40 -> 120x34 -> 80x24, and Ctrl+Esc exit 0.
"""
import atexit
from concurrent.futures import ThreadPoolExecutor
import ctypes
import fcntl
import json
import locale
import os
import pty
import re
import select
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time
import urllib.request
from tui_transcript_pty import check_transcript_scroll
from tui_job_control_pty import check_job_control

DEFAULT_TUI_PATH = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "tui", "teharness-tui.mjs"))
TUI_PATH = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_TUI_PATH
NODE_BIN = os.environ.get("NODE_BIN") or shutil.which("node") or "/usr/local/bin/node"
REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
_OWNED_HUB = None
_OWNED_STATE_DIR = None


def _start_ephemeral_preview_hub():
    global _OWNED_HUB, _OWNED_STATE_DIR
    state_dir = tempfile.mkdtemp(prefix="teharness-tui-pty-hub-")
    _OWNED_STATE_DIR = state_dir
    node_dir = os.path.dirname(os.path.abspath(NODE_BIN))
    clean_path = os.pathsep.join([node_dir, "/usr/bin", "/bin"])
    hub_env = {
        **os.environ,
        "HOME": state_dir,
        "USERPROFILE": state_dir,
        "PATH": clean_path,
        "NO_PROXY": "127.0.0.1",
        "PYTHONDONTWRITEBYTECODE": "1",
        "TEHARNESS_STATE_DIR": state_dir,
        "TEHARNESS_EXEC_MODE": "preview",
        "TECI_LOCAL_URL": "http://127.0.0.1:9",
        "TECI_API_URL": "http://127.0.0.1:9/api/v1/teci",
    }
    hub = subprocess.Popen(
        [NODE_BIN, os.path.join(REPO_ROOT, "bin", "teharness.mjs"), "serve", "--host", "127.0.0.1", "--port", "0", "--preview"],
        cwd=REPO_ROOT,
        env=hub_env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    _OWNED_HUB = hub

    def _cleanup_hub():
        if _OWNED_HUB is not None and _OWNED_HUB.poll() is None:
            _OWNED_HUB.terminate()
            try:
                _OWNED_HUB.wait(timeout=5)
            except subprocess.TimeoutExpired:
                _OWNED_HUB.kill()
                _OWNED_HUB.wait(timeout=5)
        if _OWNED_STATE_DIR:
            shutil.rmtree(_OWNED_STATE_DIR, ignore_errors=True)

    atexit.register(_cleanup_hub)
    deadline = time.monotonic() + 25.0
    url = None
    while time.monotonic() < deadline:
        line = hub.stdout.readline()
        if not line:
            if hub.poll() is not None:
                err = hub.stderr.read() if hub.stderr else ""
                raise RuntimeError(f"Ephemeral preview hub exited {hub.returncode}: {err[-500:]}")
            time.sleep(0.05)
            continue
        m = re.search(r"http://127\.0\.0\.1:\d+", line)
        if m:
            url = m.group(0)
            break
    if not url:
        raise RuntimeError("Ephemeral preview hub did not report listening URL within 25s")
    for _ in range(50):
        try:
            urllib.request.urlopen(f"{url}/health", timeout=1).read()
            break
        except Exception:
            time.sleep(0.1)
    os.environ["TEHARNESS_STATE_DIR"] = state_dir
    os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
    return url


BASE_URL = (os.environ.get("TEHARNESS_URL") or "").strip() or _start_ephemeral_preview_hub()

try:
    locale.setlocale(locale.LC_CTYPE, "C.UTF-8")
except locale.Error:
    locale.setlocale(locale.LC_CTYPE, "")

# Resolve the process's C library on both Darwin and Linux. Use ordinary CJK and
# combining characters to check locale support independently of emoji conventions.
wcwidth = ctypes.CDLL(None).wcwidth
wcwidth.argtypes = [ctypes.c_wchar]
wcwidth.restype = ctypes.c_int
if [wcwidth(ch) for ch in ("A", "界", "\u0301")] != [1, 2, 0]:
    raise RuntimeError(f"wcwidth needs a Unicode locale (active: {locale.setlocale(locale.LC_CTYPE)})")

ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")


def measure_cells(s: str):
    total = 0
    wide_chars = []
    for ch in s:
        w = wcwidth(ch)
        if w > 0:
            total += w
        if w >= 2:
            wide_chars.append(f"{ch!r}(U+{ord(ch):04X},w={w})")
    return total, wide_chars


def _operator_auth_headers():
    token = (os.environ.get("TEHARNESS_OPERATOR_TOKEN") or "").strip()
    if not token:
        state_dir = os.environ.get("TEHARNESS_STATE_DIR")
        if state_dir:
            try:
                cand = open(os.path.join(state_dir, "operator-token"), encoding="utf-8").read().strip()
                if re.fullmatch(r"thop_[A-Za-z0-9_-]{43}", cand):
                    token = cand
            except OSError:
                pass
    return {"Authorization": f"Bearer {token}"} if token else {}


def api_get(path: str):
    req = urllib.request.Request(f"{BASE_URL}{path}", headers=_operator_auth_headers())
    with urllib.request.urlopen(req, timeout=3) as r:
        return json.loads(r.read().decode("utf-8"))


def api_post(path: str, payload: dict):
    req = urllib.request.Request(
        f"{BASE_URL}{path}",
        data=json.dumps(payload).encode("utf-8"),
        headers={"content-type": "application/json", **_operator_auth_headers()},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=3) as r:
        return json.loads(r.read().decode("utf-8"))


errors = []

# ---------------------------------------------------------------------------
# Phase 1: Exact glibc wcwidth() audit across 5 sizes x 16 states (81 frames)
#          + Round 15-18 Collective Braille Field, Twin Spawn & Settings Modal
# ---------------------------------------------------------------------------
SIZES = [(144, 40), (120, 34), (100, 28), (96, 30), (80, 24)]
VIEWS = ["leads", "workers", "diffs", "offload", "system", "hero"]
MODALS = ["accounts", "help", "palette", "spawn", "offload", "model", "settings"]
frames_checked = 0
wide_glyph_hits = 0
hero_braille_counts = {}
hero_anim_syncs = 0
modal_click_through = False
history_recall_ok = False

api_post("/api/settings", {"resetDemo": True, "execMode": "preview"})


def count_braille(plain_text: str) -> int:
    return sum(1 for ch in plain_text if 0x2801 <= ord(ch) <= 0x28FF)


def _run_frame_job(job):
    w, h, label, extra_args = job
    proc = subprocess.run(
        [NODE_BIN, TUI_PATH, "--url", BASE_URL, "--snapshot-ansi", f"{w}x{h}", *extra_args],
        capture_output=True,
        text=True,
        timeout=15,
        check=True,
    )
    raw_lines = proc.stdout.splitlines()
    job_errors = []
    job_wide = 0
    if len(raw_lines) != h:
        job_errors.append(f"Frame {w}x{h} {label}: expected {h} rows, got {len(raw_lines)}")
    plain_rows = []
    for idx, line in enumerate(raw_lines, 1):
        plain = ANSI_RE.sub("", line)
        plain_rows.append(plain)
        lw, wide_chars = measure_cells(plain)
        if lw > w:
            job_errors.append(f"OVERFLOW {w}x{h} {label} row {idx}: width={lw} > {w} :: {plain[:60]!r}")
        if wide_chars:
            job_wide += len(wide_chars)
            job_errors.append(f"WIDE_EMOJI {w}x{h} {label} row {idx}: {','.join(wide_chars[:4])} :: {plain[:60]!r}")
    return (w, h, label, proc.stdout, "\n".join(plain_rows), job_errors, job_wide)


phase1_jobs = []
for (w, h) in SIZES:
    for v in VIEWS:
        phase1_jobs.append((w, h, f"view={v}", ["--view", v]))
        if v == "hero" and (w, h) == (144, 40):
            phase1_jobs.append((w, h, "view=hero(determinism)", ["--view", "hero"]))
        if v == "leads" and (w, h) in ((144, 40), (80, 24)):
            phase1_jobs.append((w, h, "view=leads(expand-trace)", ["--view", "leads", "--expand-trace"]))
    for m in MODALS:
        phase1_jobs.append((w, h, f"modal={m}", ["--view", "leads", "--modal", m]))
    phase1_jobs.append((w, h, "modal=accounts+edit-key", ["--view", "leads", "--modal", "accounts", "--edit-key"]))
    phase1_jobs.append((w, h, "slash-popup", ["--view", "leads", "--draft", "/"]))
    if (w, h) == (100, 28):
        phase1_jobs.append((w, h, "board command", ["--view", "leads", "--draft", "/board"]))
    phase1_jobs.append((w, h, "view=system+auto", ["--view", "system", "--auto-manage"]))
phase1_jobs.append((144, 40, "view=leads(light)", ["--view", "leads", "--theme", "light"]))
phase1_jobs.append((144, 40, "modal=settings(light)", ["--view", "leads", "--modal", "settings", "--theme", "light"]))

with ThreadPoolExecutor(max_workers=4) as pool:
    phase1_results = list(pool.map(_run_frame_job, phase1_jobs))

hero_144_raw = None
for (w, h, label, raw_out, plain_out, job_errors, job_wide) in phase1_results:
    frames_checked += 1
    wide_glyph_hits += job_wide
    errors.extend(job_errors)
    if label == "view=hero":
        hero_braille_counts[f"{w}x{h}"] = count_braille(plain_out)
        if not re.search("█{8}╗|ToolsEnabled", plain_out):
            errors.append(f"Hero {w}x{h} does not show the name")
        if "⣿⣿⣿" in plain_out:
            errors.append(f"Hero {w}x{h} still draws circles of dots")
        if (w, h) == (144, 40):
            hero_144_raw = raw_out
    elif label == "view=hero(determinism)":
        if raw_out != hero_144_raw:
            errors.append("Hero 144x40 --snapshot-ansi is not deterministic across consecutive runs")
    elif label == "view=leads" and (w, h) == (144, 40):
        if "⣿⣿" not in plain_out:
            errors.append("Leads 144x40 missing 4x4 Braille quorum glyph (⣿⣿) on contract receipts")
        if "feat/place-worker-v1" not in plain_out:
            errors.append("Leads 144x40 header truncated feat/place-worker-v1 branch name")
        if "Effort" not in plain_out or ("Parallel" not in plain_out and "Fleet" not in plain_out):
            errors.append("Leads 144x40 bottom dock missing Effort / Fleet steppers")
    elif label == "view=system" and (w, h) == (144, 40):
        if "Clear" not in plain_out or "PREVIEW" not in plain_out.upper():
            errors.append("System 144x40 missing Doctor Clear button or honest Preview status")
    elif label == "view=workers" and (w, h) == (144, 40):
        if "This computer" not in plain_out and "@local" not in plain_out:
            errors.append("Workers 144x40 missing multi-computer target label (This computer/@local)")
    elif label == "modal=spawn" and (w, h) == (144, 40):
        pos = [plain_out.find(k) for k in ("Computer:", "Vendor:", "Model:", "Effort:")]
        if any(p < 0 for p in pos) or not (pos[0] < pos[1] < pos[2] < pos[3]):
            errors.append(f"Spawn modal 144x40 missing or misordered twin fields: {pos}")
    elif label == "modal=model" and (w, h) == (144, 40):
        if "SWITCH LEAD MODEL" not in plain_out.upper() or "hands off context" not in plain_out.lower():
            errors.append("Model picker modal 144x40 missing cross-vendor handoff guidance")
    elif label == "modal=settings" and (w, h) == (144, 40):
        if "SETTINGS" not in plain_out.upper() or "TIMEOUT" not in plain_out.upper():
            errors.append("Settings modal 144x40 missing Settings / Timeout fields")
    elif label == "board command" and (w, h) == (100, 28):
        if re.findall(r"/board\s+(\[msg\]|<note>)", plain_out) != ["[msg]"]:
            errors.append("The Board command should offer one action to open the Board or post a note")
    elif label == "view=leads(light)":
        if "48;2;248;249;251" not in raw_out:
            errors.append("Light theme 144x40 leads snapshot missing #F8F9FB porcelain background")

# ---------------------------------------------------------------------------
# Phase 2: Real Interactive Linux PTY test
# ---------------------------------------------------------------------------
master_fd, slave_fd = pty.openpty()
fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 144, 0, 0))

env = dict(os.environ, TERM="xterm-256color", LC_ALL="C.UTF-8")
child = subprocess.Popen(
    [NODE_BIN, TUI_PATH, "--url", BASE_URL],
    stdin=slave_fd,
    stdout=slave_fd,
    stderr=slave_fd,
    env=env,
    close_fds=True,
    preexec_fn=os.setsid,
)
os.close(slave_fd)


def read_all(wait_sec=0.35) -> str:
    chunks = []
    deadline = time.time() + wait_sec
    while time.time() < deadline:
        r, _, _ = select.select([master_fd], [], [], max(0.02, deadline - time.time()))
        if r:
            try:
                data = os.read(master_fd, 65536)
                if not data:
                    break
                chunks.append(data.decode("utf-8", errors="replace"))
            except OSError:
                break
    return "".join(chunks)


def send(seq: bytes, wait_sec=0.25) -> str:
    os.write(master_fd, seq)
    return read_all(wait_sec)


r22_vendor_effort_ok = False
r22_fresh_boot_hist_ok = False
r22_sidebar_toggle_ok = False
r22_fork_and_altx_ok = False
r23_no_local_only_0_net = False
r23_teci_0n_pill_ok = False
r23_alt_nav_leads_ok = False
r23_tab_popout_side_ok = False
r23_alt_walk_tabs_ok = False
r23_osc52_copy_ok = False
r23_f2_mouse_select_ok = False
r25_ctrl_o_trace_ok = False
r26_real_savings_ok = False
r26_board_modal_ok = False
r26_model_palette_filter_ok = False
r26_doctor_hotkeys_ok = False

try:
    init_out = ""
    init_deadline = time.time() + 6.0
    while time.time() < init_deadline:
        init_out += read_all(0.30)
        if "\x1b[?2026h" in init_out and "SIDE CHAT" in ANSI_RE.sub("", init_out):
            init_out += read_all(0.20)
            break
    plain_init = ANSI_RE.sub("", init_out)
    if "\x1b[?7l" not in init_out or "\x1b[?2026h" not in init_out:
        errors.append("PTY initial paint missing DECAWM/SyncOutput guard")
    if "TEHarness" not in plain_init:
        errors.append("PTY initial paint did not render TEHarness chrome")
    if "Personal" not in plain_init:
        errors.append("Left rail missing the named Personal workspace for the demo leads")
    for m_short in ("Gem 4 Neon", "GPT-6.2 Sol", "Grok 4.7", "TECI"):
        if m_short not in plain_init:
            errors.append(f"Left rail missing exact current-gen model label: {m_short}")
    for r19_str in ("API & Offload Bridge", "TECI Offload Pool", "Wire the unified", "SIDE CHAT"):
        if r19_str not in plain_init:
            errors.append(f"Round 19/26 144x40 zero-clip/real-savings check missing expected string: {r19_str!r}")
    if "$0.00" not in plain_init and "Preview" not in plain_init:
        errors.append("Round 19/26 144x40 zero-clip/real-savings check missing honest '$0.00' or 'Preview' top pill")
    st_init = api_get("/api/state")
    if len(st_init.get("sideLeadIds", [])) != 1:
        errors.append(f"Demo did not boot with exactly 1 side chat: {st_init.get('sideLeadIds')}")
    m_init = st_init.get("offloadPolicy", {}).get("metrics", {})
    fake_tokens_init = [tok for tok in ("18.42", "41.9%", "1.72x", "532/1269", "28.6x") if tok in plain_init]
    init_savings_ok = (
        m_init.get("measured") is True
        and m_init.get("dollarsSavedToday") == 0
        and m_init.get("offloadPct") == 0
        and m_init.get("quotaMultiplierX") == 1
        and ("$0.00" in plain_init or "Preview" in plain_init)
        and len(fake_tokens_init) == 0
    )
    if not init_savings_ok:
        errors.append(f"Real Savings Meter boot check failed (metrics={m_init}, fake={fake_tokens_init})")

    # 1. Controls: bare Left/Right at empty draft MUST NOT change Effort; Alt+Up/Left steps vendor-accurate Effort; fresh-boot bare Up/Down prior-prompt history; Shift+Down/Up lead switch; Shift+Tab Ask<->Work
    send(b"\x1b[C", 0.25)  # bare Right on empty draft must NOT mutate Effort
    send(b"\x1b[D", 0.25)  # bare Left on empty draft must NOT mutate Effort
    st_bare_lr = api_get("/api/state")
    ld_bare_lr = next((l for l in st_bare_lr["leads"] if l["id"] == st_bare_lr["activeLeadId"]), None)
    if not ld_bare_lr or ld_bare_lr.get("effort") != "high":
        errors.append(f"Bare Left/Right on empty draft erroneously mutated Effort (got {ld_bare_lr.get('effort') if ld_bare_lr else None})")

    r22_effort_seen = []
    r22_effort_bad = False
    for step_i in range(5):
        out_eff_step = send(b"\x1b[1;3A", 0.30)  # 5x Alt+Up on Antigravity gemini-4-neon: xhigh->low->medium->high->xhigh
        if "invalid" in ANSI_RE.sub("", out_eff_step).lower() and "effort" in ANSI_RE.sub("", out_eff_step).lower():
            r22_effort_bad = True
            errors.append(f"Round 22 vendor-accurate Effort step {step_i + 1} triggered invalid effort toast!")
        st_e = api_get("/api/state")
        ld_e = next((l for l in st_e["leads"] if l["id"] == st_e["activeLeadId"]), None)
        ev = ld_e.get("effort") if ld_e else None
        r22_effort_seen.append(ev)
        if ev not in ("low", "medium", "high", "xhigh"):
            r22_effort_bad = True
            errors.append(f"Antigravity gemini-4-neon stepped outside vendor efforts: got {ev!r}")
    if r22_effort_seen[0] != "xhigh" or set(r22_effort_seen) != {"low", "medium", "high", "xhigh"}:
        r22_effort_bad = True
        errors.append(f"Antigravity 5x Alt+Up Effort cycle unexpected: {r22_effort_seen}")
    r22_vendor_effort_ok = not r22_effort_bad

    send(b"\x1b[1;3B", 0.35)  # Alt+Down -> back to high
    st_eff2 = api_get("/api/state")
    lead0b = next((l for l in st_eff2["leads"] if l["id"] == st_eff2["activeLeadId"]), None)
    if not lead0b or lead0b.get("effort") != "high":
        errors.append(f"Alt+Down did not step Effort xhigh->high (got {lead0b.get('effort') if lead0b else None})")

    # Round 22 (#143): Fresh-boot bare Up/Down ALWAYS scrolls prior prompts (NEVER switches leads!)
    active_before = st_eff2["activeLeadId"]
    prior_user_msgs = [m.get("text", "") for m in (lead0b.get("messages", []) if lead0b else []) if m.get("role") == "user" and m.get("text")]
    last_prior_text = prior_user_msgs[-1].strip() if prior_user_msgs else ""
    expected_head = last_prior_text[:18]
    expected_tail = last_prior_text[-18:]
    out_fresh_up = send(b"\x1b[A", 0.35)
    active_after_bare_up = api_get("/api/state")["activeLeadId"]
    plain_fresh_up = ANSI_RE.sub("", out_fresh_up)
    recalled_prior = bool(last_prior_text and (expected_head in plain_fresh_up or expected_tail in plain_fresh_up))
    r22_fresh_boot_hist_ok = (active_after_bare_up == active_before) and recalled_prior
    if active_after_bare_up != active_before:
        errors.append(f"Fresh-boot bare Up hijacked lead switch ({active_before} -> {active_after_bare_up})")
    elif last_prior_text and not recalled_prior:
        errors.append(f"Fresh-boot bare Up did not recall active lead prior user prompt ({expected_head!r} / {expected_tail!r})")
    send(b"\x1b[B", 0.30)  # Bare Down restores empty draft and MUST NOT switch leads
    active_after_bare_down = api_get("/api/state")["activeLeadId"]
    if active_after_bare_down != active_before:
        r22_fresh_boot_hist_ok = False
        errors.append(f"Bare Down past newest prompt hijacked lead switch ({active_before} -> {active_after_bare_down})")

    # Lead switching via Alt+Down / Alt+Up (per #143/#145)
    send(b"\x1b[1;2B", 0.35)
    active_after_alt_down = api_get("/api/state")["activeLeadId"]
    if active_after_alt_down == active_before:
        errors.append(f"Shift+Down did not switch active lead (stayed {active_before})")
    send(b"\x1b[1;2A", 0.35)
    active_after_alt_up = api_get("/api/state")["activeLeadId"]
    if active_after_alt_up != active_before:
        errors.append(f"Shift+Up did not restore active lead ({active_after_alt_up} != {active_before})")

    # Shift+Tab toggles Work (ACT) <-> Ask (READ)
    send(b"\x1b[Z", 0.35)
    st_mode1 = api_get("/api/state")
    m1 = next((l["mode"] for l in st_mode1["leads"] if l["id"] == active_before), None)
    if m1 not in ("READ", "ask"):
        errors.append(f"Shift+Tab did not toggle mode ACT->READ (got {m1})")
    send(b"\x1b[Z", 0.35)  # restore to ACT

    # 2. Non-empty draft typing + Left arrow moves cursor (MUST NOT change Effort!) + SGR mouse (zero leak)
    out_type = send(b"hello_te", 0.25)
    if "hello_te" not in ANSI_RE.sub("", out_type):
        errors.append("Typing did not reach composer (createTerminalInput wiring broken!)")
    send(b"\x1b[D", 0.25)  # cursor left inside non-empty draft
    eff_with_draft = next((l["effort"] for l in api_get("/api/state")["leads"] if l["id"] == active_before), None)
    if eff_with_draft != "high":
        errors.append(f"Non-empty draft Left arrow erroneously mutated Effort to {eff_with_draft}")

    out_mouse = send(b"\x1b[<0;20;1M\x1b[<0;20;1m", 0.30)
    if "[<0;20;1" in ANSI_RE.sub("", out_mouse):
        errors.append("Raw SGR mouse sequence leaked into terminal output")

    # Return to Leads (Alt+1) and clear composer draft with Ctrl+U
    send(b"\x1b1", 0.30)
    send(b"\x15", 0.15)

    # 3. Round 19 ONE full-height Side Chat: /pin replaces active side chat, Tab Main<->Side clears unread, /unpin drops to []
    out_pin = send(b"/pin Harness\r", 0.40)
    st_pin = api_get("/api/state")
    if st_pin.get("sideLeadIds") != ["lead-ui"]:
        errors.append(f"/pin Harness did not replace single sideLeadIds with ['lead-ui'] (got {st_pin.get('sideLeadIds')})")
    send(b"\x1bw", 0.35)  # Focus single Side Chat (lead-ui) -> clears unread
    st_unread = api_get("/api/state")
    lead_ui = next((l for l in st_unread.get("leads", []) if l.get("id") == "lead-ui"), None)
    if not lead_ui or lead_ui.get("unread", 1) != 0:
        errors.append(f"Empty-draft Alt+W to single Side Chat (lead-ui) did not clear unread (got {lead_ui.get('unread') if lead_ui else None})")
    send(b"\x1bw", 0.25)  # back to Main
    out_unpin = send(b"/unpin\r", 0.35)
    if api_get("/api/state").get("sideLeadIds") != []:
        errors.append(f"/unpin did not clear sideLeadIds to [] (got {api_get('/api/state').get('sideLeadIds')})")
    if "No side chat pinned" not in ANSI_RE.sub("", out_unpin):
        errors.append("/unpin did not render calm 'No side chat pinned' empty state")
    send(b"/pin Contract\r", 0.35)
    if api_get("/api/state").get("sideLeadIds") != ["lead-dag"]:
        errors.append(f"/pin Contract did not restore single sideLeadIds ['lead-dag'] (got {api_get('/api/state').get('sideLeadIds')})")

    # 4. Alt+A Accounts modal (driverVersion + 'e' execMode toggle + 'k' masked key save + 'x' clear + zero stale URL + Esc)
    out_accounts = send(b"\x1ba", 0.75)
    plain_accts = ANSI_RE.sub("", out_accounts)
    if "zero vendor OAuth token reads" not in plain_accts:
        errors.append("Alt+A did not open Accounts/TELogins modal")
    accounts = api_get("/api/telogins")["accounts"]
    clis = [
        a for a in accounts if a.get("cliBin") and a.get("authKind") != "byok-api"
        and a.get("provider") != "teci" and a.get("enabled")
        and (a.get("catalog") or {}).get("status") != "unavailable"]
    versions = []
    for account in clis:
        if account.get("cliDetected"):
            version = re.search(r"\d+\.\d+(?:\.\d+)?", account.get("driverVersion") or "")
            if version:
                versions.append(version.group())
    if versions and not any(version in plain_accts for version in versions):
        errors.append(f"Alt+A Accounts modal missing a detected driver version from {versions}")
    if clis and all(not a.get("cliDetected") for a in clis) and "missing" not in plain_accts:
        errors.append("Alt+A Accounts modal did not report the missing CLI installations")
    if "api.toolsenabled.ai" in plain_accts:
        errors.append("Stale api.toolsenabled.ai URL still displayed in Alt+A Accounts modal")

    out_exec_confirm = send(b"e", 0.30)
    ec_deadline = time.time() + 2.0
    while "LIVE CLI" not in ANSI_RE.sub("", out_exec_confirm).upper() and time.time() < ec_deadline:
        out_exec_confirm += read_all(0.15)
    if api_get("/api/state").get("execMode") != "preview":
        errors.append("Pressing 'e' in Accounts modal skipped change confirmation before live-cli")
    if "LIVE CLI" not in ANSI_RE.sub("", out_exec_confirm).upper():
        errors.append("Pressing 'e' in Accounts modal did not show Live CLI confirmation modal")
    send(b"y", 0.35)
    em_deadline = time.time() + 2.0
    while api_get("/api/state").get("execMode") != "live-cli" and time.time() < em_deadline:
        read_all(0.15)
    if api_get("/api/state").get("execMode") != "live-cli":
        errors.append("Confirming 'e' in Accounts modal did not toggle execMode to live-cli")
    send(b"e", 0.35)
    em_deadline = time.time() + 2.0
    while api_get("/api/state").get("execMode") != "preview" and time.time() < em_deadline:
        read_all(0.15)
    if api_get("/api/state").get("execMode") != "preview":
        errors.append("Pressing 'e' again in Accounts modal did not restore execMode to preview")

    synth_key = "_".join(["teci", "test", "tuipty", "4321"])
    send(b"k", 0.25)
    out_key_type = send(synth_key.encode("utf-8"), 0.25)
    if synth_key in ANSI_RE.sub("", out_key_type):
        errors.append("Inline TUI API key input echoed raw secret into PTY output!")
    send(b"\r", 0.45)
    tl_saved = api_get("/api/telogins")
    if not tl_saved.get("teciApiKey", {}).get("configured") or "4321" not in str(tl_saved.get("teciApiKey", {}).get("masked", "")):
        errors.append(f"In-TUI API key save did not persist masked key: {tl_saved.get('teciApiKey')}")
    if synth_key in json.dumps(tl_saved) or synth_key in json.dumps(api_get("/api/state")):
        errors.append("Raw TECI API key leaked in /api/telogins or /api/state after TUI save!")

    send(b"x", 0.40)
    if api_get("/api/telogins").get("teciApiKey", {}).get("configured"):
        errors.append("In-TUI 'x' did not clear saved TECI API key")

    # Round 21: In-TUI TELogins priority reorder with ']' (down) and '[' (up)
    tl_ord0 = [a["id"] for a in sorted(api_get("/api/telogins").get("accounts", []), key=lambda a: a.get("priority", 99))]
    if len(tl_ord0) >= 2:
        send(b"]", 0.40)
        tl_ord1 = [a["id"] for a in sorted(api_get("/api/telogins").get("accounts", []), key=lambda a: a.get("priority", 99))]
        if tl_ord1[0] != tl_ord0[1]:
            errors.append(f"Alt+A ']' did not move #1 account down ({tl_ord0[:2]} -> {tl_ord1[:2]})")
        send(b"[", 0.40)
        tl_ord2 = [a["id"] for a in sorted(api_get("/api/telogins").get("accounts", []), key=lambda a: a.get("priority", 99))]
        if tl_ord2[0] != tl_ord0[0]:
            errors.append(f"Alt+A '[' did not restore #1 account ({tl_ord1[:2]} -> {tl_ord2[:2]})")

    out_accounts_esc = send(b"\x1b", 0.40)
    last_accounts_esc = ANSI_RE.sub("", out_accounts_esc.split("\x1b[?2026h")[-1])
    if len(last_accounts_esc.strip()) < 40 or "zero vendor OAuth token reads" in last_accounts_esc:
        errors.append("Esc did not close Accounts/TELogins modal cleanly")

    # 5. Alt+E direct execMode toggle (Preview -> Live CLI requires confirmation)
    out_alte_confirm = send(b"\x1be", 0.30)
    ac_deadline = time.time() + 2.0
    while "LIVE CLI" not in ANSI_RE.sub("", out_alte_confirm).upper() and time.time() < ac_deadline:
        out_alte_confirm += read_all(0.15)
    if api_get("/api/state").get("execMode") != "preview":
        errors.append("Alt+E skipped change confirmation before live-cli")
    if "LIVE CLI" not in ANSI_RE.sub("", out_alte_confirm).upper():
        errors.append("Alt+E did not show Live CLI confirmation modal")
    send(b"y", 0.35)
    em_deadline = time.time() + 2.0
    while api_get("/api/state").get("execMode") != "live-cli" and time.time() < em_deadline:
        read_all(0.15)
    if api_get("/api/state").get("execMode") != "live-cli":
        errors.append("Confirming Alt+E did not toggle execMode to live-cli")
    send(b"\x1be", 0.35)
    em_deadline = time.time() + 2.0
    while api_get("/api/state").get("execMode") != "preview" and time.time() < em_deadline:
        read_all(0.15)
    if api_get("/api/state").get("execMode") != "preview":
        errors.append("Alt+E did not restore execMode to preview")

    # 6. '/' unified Action Menu popover + Esc dismiss
    out_slash = send(b"/", 0.30)
    if "ACTION MENU" not in ANSI_RE.sub("", out_slash).upper() and "SLASH COMMANDS" not in ANSI_RE.sub("", out_slash).upper():
        errors.append("Typing '/' did not open floating Action Menu / Slash Commands popover")
    send(b"\x1b", 0.25)
    send(b"\x15", 0.15)

    # 7. Alt+2 Interactive Worker DAG Inspector + Down arrow selection
    out_workers = send(b"\x1b2", 0.35)
    if "WORKER INSPECTOR" not in ANSI_RE.sub("", out_workers):
        errors.append("Alt+2 did not render WORKER INSPECTOR card")
    out_w_down = send(b"\x1b[B", 0.30)
    if "(2/" not in ANSI_RE.sub("", out_w_down):
        errors.append("Down arrow in Workers view did not advance selected worker to (2/N)")
    send(b"\x1b1", 0.30)

    # 8. Round 20-21: /theme light/dark + Alt+, Settings + /parallel cycle + conditional /fast tier
    out_light = send(b"/theme light\r", 0.45)
    if api_get("/api/state").get("uiTheme") != "light":
        errors.append(f"/theme light did not persist uiTheme='light' (got {api_get('/api/state').get('uiTheme')})")
    if "48;2;248;249;251" not in out_light:
        errors.append("/theme light did not paint Porcelain Light #F8F9FB canvas")
    out_alt_comma = send(b"\x1b,", 0.35)
    plain_alt_comma = ANSI_RE.sub("", out_alt_comma)
    if "SETTINGS" not in plain_alt_comma.upper() or "THEME" not in plain_alt_comma.upper():
        errors.append("Alt+, did not open Settings modal with Theme row")
    send(b"\x1b", 0.25)
    out_dark = send(b"/theme dark\r", 0.45)
    if api_get("/api/state").get("uiTheme") != "dark":
        errors.append(f"/theme dark did not restore uiTheme='dark' (got {api_get('/api/state').get('uiTheme')})")
    if "48;2;7;7;9" not in out_dark:
        errors.append("/theme dark did not restore Obsidian Dark #070709 canvas")

    # Round 21: /parallel off|native|standard|efficient-fast|max-ship (and legacy auto -> normal)
    for cmd_lvl, expected_lvl in (("extra", "extra"), ("max-ship", "max"), ("off", "off"), ("native", "native"), ("auto", "normal")):
        send(f"/parallel {cmd_lvl}\r".encode("utf-8"), 0.35)
        st_p = api_get("/api/state")
        lead_p = next((l for l in st_p["leads"] if l["id"] == st_p["activeLeadId"]), None)
        if not lead_p or lead_p.get("parallelism") != expected_lvl:
            errors.append(f"/parallel {cmd_lvl} did not update lead.parallelism to {expected_lvl} (got {lead_p.get('parallelism') if lead_p else None})")

    # Round 21: Conditional provider /fast (hidden on Antigravity; Fast/Ultrafast + billing note on Codex GPT-6.2 Sol)
    out_agy_fast = send(b"/fast fast\r", 0.35)
    st_af = api_get("/api/state")
    lead_af = next((l for l in st_af["leads"] if l["id"] == st_af["activeLeadId"]), None)
    if lead_af and lead_af.get("speedTier", "standard") != "standard":
        errors.append(f"Antigravity lead erroneously accepted /fast fast: {lead_af.get('speedTier')}")
    # Switch to Codex lead (lead-dag) via Shift+Down and check both explicit speed commands.
    send(b"\x1b[1;2B", 0.35)
    out_cdx_fast = send(b"/fast fast\r", 0.50)
    if "fast" not in ANSI_RE.sub("", out_cdx_fast).lower():
        out_cdx_fast += read_all(0.45)
    st_cf = api_get("/api/state")
    lead_cf = next((l for l in st_cf["leads"] if l["id"] == st_cf["activeLeadId"]), None)
    if not lead_cf or lead_cf.get("speedTier") != "fast":
        errors.append(f"Codex /fast fast did not set speedTier='fast' (got {lead_cf.get('speedTier') if lead_cf else None})")
    if "fast" not in ANSI_RE.sub("", out_cdx_fast).lower():
        errors.append("Codex /fast fast did not render Fast indicator/billing note")
    send(b"/fast\r", 0.35)
    st_std = api_get("/api/state")
    lead_std = next((l for l in st_std["leads"] if l["id"] == st_std["activeLeadId"]), None)
    if not lead_std or lead_std.get("speedTier") != "standard":
        errors.append("Codex /fast did not toggle Fast back to Standard")
    send(b"/ultrafast\r", 0.35)
    st_cu = api_get("/api/state")
    lead_cu = next((l for l in st_cu["leads"] if l["id"] == st_cu["activeLeadId"]), None)
    if not lead_cu or lead_cu.get("speedTier") != "ultrafast":
        errors.append(f"Codex /ultrafast did not set speedTier='ultrafast' (got {lead_cu.get('speedTier') if lead_cu else None})")
    send(b"/ultrafast off\r", 0.35)
    send(b"\x1b[1;2A", 0.35)

    # 8b. Round 11: /spawn modal confirm + /close lifecycle and /stop interrupt
    leads_before_r11 = len(api_get("/api/state").get("leads", []))
    send(b"/spawn Temp PTY Close Lead\r", 0.25)  # opens Spawn Lead modal pre-filled
    send(b"\r", 0.45)                           # submits Spawn Lead modal
    leads_after_spawn = len(api_get("/api/state").get("leads", []))
    if leads_after_spawn != leads_before_r11 + 1:
        errors.append(f"/spawn did not create lead ({leads_before_r11} -> {leads_after_spawn})")
    send(b"/close\r", 0.45)
    leads_after_close = len(api_get("/api/state").get("leads", []))
    if leads_after_close != leads_before_r11:
        errors.append(f"/close did not remove spawned lead ({leads_after_spawn} -> {leads_after_close})")
    send(b"Start turn to interrupt\r", 0.08)
    send(b"/stop\r", 0.35)
    active_after_stop = None
    stop_deadline = time.monotonic() + 3.0
    while time.monotonic() < stop_deadline:
        st_stop = api_get("/api/state")
        active_after_stop = next((l for l in st_stop["leads"] if l["id"] == st_stop["activeLeadId"]), None)
        if active_after_stop and active_after_stop.get("status") == "ready":
            break
        time.sleep(0.05)
    if not active_after_stop or active_after_stop.get("status") != "ready":
        errors.append(f"/stop did not set active lead ready (got {active_after_stop.get('status') if active_after_stop else None})")

    # 8b2. Round 22: Ctrl+B / Alt+L left-rail toggle + Alt+F conversation fork + Alt+X close forked lead
    out_sb_hide = send(b"\x02", 0.30)  # Ctrl+B hides left sidebar rail
    out_sb_show = send(b"\x1bl", 0.30)  # Alt+L restores left sidebar rail
    r22_sidebar_toggle_ok = ("sidebar hidden" in ANSI_RE.sub("", out_sb_hide).lower()) and ("sidebar shown" in ANSI_RE.sub("", out_sb_show).lower())
    if not r22_sidebar_toggle_ok:
        errors.append("Round 22 Ctrl+B / Alt+L left-rail toggle did not show expected hide/show confirmation")

    st_fk0 = api_get("/api/state")
    leads_before_fk = len(st_fk0.get("leads", []))
    parent_fk_id = st_fk0.get("activeLeadId")
    send(b"\x1bf", 0.50)  # Alt+F forks active lead via POST /api/leads/:id/fork
    st_fk1 = api_get("/api/state")
    leads_after_fk = len(st_fk1.get("leads", []))
    forked_lead = next((l for l in st_fk1.get("leads", []) if l["id"] == st_fk1.get("activeLeadId")), None)
    fork_ok = (
        leads_after_fk == leads_before_fk + 1
        and forked_lead is not None
        and forked_lead["id"] != parent_fk_id
        and forked_lead.get("forkedFromLeadId") == parent_fk_id
        and any(m.get("kind") == "handoff" for m in forked_lead.get("messages", []))
    )
    if not fork_ok:
        errors.append(f"Round 22 Alt+F fork failed ({leads_before_fk}->{leads_after_fk}, forkedFrom={forked_lead.get('forkedFromLeadId') if forked_lead else None})")
    send(b"\x1bx", 0.50)  # Alt+X closes forked active lead cleanly
    leads_after_altx = len(api_get("/api/state").get("leads", []))
    altx_ok = leads_after_altx == leads_before_fk
    if not altx_ok:
        errors.append(f"Round 22 Alt+X did not close forked lead ({leads_after_fk}->{leads_after_altx})")
    r22_fork_and_altx_ok = fork_ok and altx_ok

    # 8b3. Round 23 (#149-#151, #156, #159): Direct CLIs copy, TECI 0n pill, Shift+Up/Down leads,
    #      Alt+W pops out closed Side Chat, Alt+Right/Left walks Main<->Side<->Workers, Alt+C & /copy OSC-52, F2 mouse-select toggle
    tui_src = open(TUI_PATH, "r", encoding="utf-8").read()
    r23_no_local_only_0_net = ("Local Only (0 net)" not in plain_init) and ("Local Only (0 net)" not in tui_src) and ("Direct CLIs" in tui_src)
    if not r23_no_local_only_0_net:
        errors.append("Round 23 Direct CLIs copy check failed ('Local Only (0 net)' still present or 'Direct CLIs' missing)")

    # Raw TECI n pill moved out of Leads composer into Quota Saver / Offload (Alt+4); composer omits TECI 0n
    api_post("/api/settings", {"offloadMode": "frontier-only"})
    out_offload_0n = read_all(0.30) + send(b"\x1b4", 0.35)
    plain_offload_0n = ANSI_RE.sub("", out_offload_0n)
    r23_teci_0n_pill_ok = ("TECI 0n" not in plain_init) and ("0n (off)" in plain_offload_0n)
    send(b"\x1b1", 0.25)
    api_post("/api/settings", {"offloadMode": "local-only"})
    read_all(0.25)
    if not r23_teci_0n_pill_ok:
        errors.append("Round 23 Offload 0n (off) cap did not render (or raw TECI 0n still appeared in composer)")

    lead_s0 = api_get("/api/state")["activeLeadId"]
    send(b"\x1b[1;2B", 0.35)  # Shift+Down walks to next lead
    lead_s1 = api_get("/api/state")["activeLeadId"]
    send(b"\x1b[1;2A", 0.35)  # Shift+Up walks back to original lead
    lead_s2 = api_get("/api/state")["activeLeadId"]
    r23_alt_nav_leads_ok = (lead_s1 != lead_s0) and (lead_s2 == lead_s0)
    if not r23_alt_nav_leads_ok:
        errors.append(f"Round 23 Shift+Down/Up did not walk leads cleanly ({lead_s0} -> {lead_s1} -> {lead_s2})")

    out_hide_side = send(b"\x1bv", 0.30)  # Alt+V hides Side Chat
    out_tab_pop = send(b"\x1bw", 0.35)     # Alt+W pops Side Chat back OUT
    plain_tab_pop = ANSI_RE.sub("", out_tab_pop)
    r23_tab_popout_side_ok = ("side chat" in plain_tab_pop.lower()) or ("SIDE CHAT" in plain_tab_pop)
    if not r23_tab_popout_side_ok:
        errors.append("Round 23 Alt+W did not pop out closed Side Chat")
    send(b"\x1bw", 0.25)  # return focus to Main (leads:main)

    out_sr1 = send(b"\x1b[1;2C", 0.30)  # Shift+Right: leads:main -> leads:side
    out_sr2 = send(b"\x1b[1;2C", 0.35)  # Shift+Right: leads:side -> workers
    out_sl1 = send(b"\x1b[1;2D", 0.30)  # Shift+Left: workers -> leads:side
    out_sl2 = send(b"\x1b[1;2D", 0.30)  # Shift+Left: leads:side -> leads:main
    r23_alt_walk_tabs_ok = ("WORKER DAG" in ANSI_RE.sub("", out_sr2).upper()) and ("SIDE CHAT" in ANSI_RE.sub("", out_sl1 + out_sl2))
    if not r23_alt_walk_tabs_ok:
        errors.append("Round 23 Alt+Right/Left did not walk Leads(Main) <-> Side Chat <-> Workers cleanly")

    out_altc = send(b"\x1bc", 0.50)        # Alt+C emits OSC-52
    send(b"\x15", 0.15)
    out_slash_copy = send(b"/copy\r", 0.60)  # /copy emits OSC-52
    osc_altc = "\x1b]52;c;" in out_altc
    osc_slash = "\x1b]52;c;" in out_slash_copy
    r23_osc52_copy_ok = osc_altc and osc_slash
    if not r23_osc52_copy_ok:
        errors.append(f"Round 23 Alt+C / /copy did not emit OSC-52 clipboard sequence (altc={osc_altc}, slash={osc_slash})")

    out_f2_on = send(b"\x1bOQ", 0.30)   # F2 enables native mouse-select (mouse reporting OFF)
    out_f2_off = send(b"\x1bOQ", 0.30)  # F2 restores mouse clicks (mouse reporting ON)
    r23_f2_mouse_select_ok = ("\x1b[?1000l\x1b[?1006l" in out_f2_on) and ("\x1b[?1000h\x1b[?1006h" in out_f2_off)
    if not r23_f2_mouse_select_ok:
        errors.append("Round 23 F2 did not toggle mouse reporting OFF (?1000l?1006l) and back ON (?1000h?1006h)")

    # 8b4. Round 25 (#168): Ctrl+O & /trace toggle expanded tool/thinking trace cleanly
    out_co_on = send(b"\x0f", 0.30)
    out_co_off = send(b"\x0f", 0.30)
    out_tr_on = send(b"/trace\r", 0.30)
    out_tr_off = send(b"/trace\r", 0.30)
    r25_ctrl_o_trace_ok = (
        "tool trace expanded" in ANSI_RE.sub("", out_co_on).lower()
        and "tool trace collapsed" in ANSI_RE.sub("", out_co_off).lower()
        and "tool trace expanded" in ANSI_RE.sub("", out_tr_on).lower()
        and "tool trace collapsed" in ANSI_RE.sub("", out_tr_off).lower()
    )
    if not r25_ctrl_o_trace_ok:
        errors.append("Round 25 Ctrl+O / /trace did not toggle tool/thinking trace expanded <-> collapsed cleanly")

    # 8b5. Round 26: the /board menu entry and both interactive command paths
    board_menu = subprocess.run(
        [NODE_BIN, TUI_PATH, "--url", BASE_URL, "--snapshot-ansi", "100x30",
         "--view", "leads", "--draft", "/board"],
        capture_output=True, text=True, timeout=8, check=True,
    ).stdout
    board_choices = re.findall(r"/board[ \t]+(?:\[msg\]|<note>)", ANSI_RE.sub("", board_menu))
    board_slash_menu_single = len(board_choices) == 1
    if not board_slash_menu_single:
        errors.append(f"/board menu shows {len(board_choices)} entries instead of one")

    out_board_modal = send(b"/board\r")
    deadline = time.monotonic() + 3
    while "SHARED CROSS-LEAD BOARD" not in ANSI_RE.sub("", out_board_modal).upper() and time.monotonic() < deadline:
        out_board_modal += read_all(0.15)
    r26_board_modal_ok = "SHARED CROSS-LEAD BOARD" in ANSI_RE.sub("", out_board_modal).upper()
    if not r26_board_modal_ok:
        errors.append("Bare /board did not open the Shared Board")
    else:
        send(b"\x1b", 0.25)

    note = f"R26 PTY shared note {time.monotonic_ns()}"
    out_board_post = send(f"/board {note}\r".encode("utf-8"))
    deadline = time.monotonic() + 3
    while "Posted to shared board" not in ANSI_RE.sub("", out_board_post) and time.monotonic() < deadline:
        out_board_post += read_all(0.15)
    board_q = api_get("/api/board?q=R26")
    matching = [entry for entry in board_q.get("entries", []) if entry.get("text") == note]
    board_posted_once = board_q.get("ok") is True and len(matching) == 1 and (
        "Posted to shared board" in ANSI_RE.sub("", out_board_post)
    )
    if not board_posted_once:
        errors.append(f"/board note was not acknowledged once (matching notes={len(matching)})")

    send(b"\x1bm", 0.30)            # Alt+M Model Picker
    out_mf = send(b"Opus", 0.30)    # live type-to-filter
    plain_mf = ANSI_RE.sub("", out_mf)
    send(b"\x1b", 0.20)             # Esc clears filter
    send(b"\x1b", 0.25)             # Esc closes modal
    send(b"\x10", 0.30)             # Ctrl+P Command Palette
    out_pf = send(b"Board", 0.30)   # live type-to-filter
    plain_pf = ANSI_RE.sub("", out_pf)
    send(b"\x1b", 0.20)             # Esc clears filter
    send(b"\x1b", 0.25)             # Esc closes modal
    r26_model_palette_filter_ok = bool(
        (re.search(r"\d+/\d+ matched", plain_mf) and "Opus 5.5" in plain_mf)
        and (re.search(r"\d+/\d+ matched", plain_pf) and "Board" in plain_pf)
    )
    if not r26_model_palette_filter_ok:
        errors.append("Round 26 Alt+M / Ctrl+P live type-to-filter check failed")

    # 8c. Round 12: Alt+M Model Picker & /model fast switch (provider-aware)
    st_m0 = api_get("/api/state")
    lead_m0 = next((l for l in st_m0["leads"] if l["id"] == st_m0["activeLeadId"]), None)
    prov_models = st_m0.get("providers", {}).get(lead_m0["provider"], {}).get("models", []) if lead_m0 else []
    want_second = prov_models[1]["short"] if len(prov_models) > 1 else None
    want_first_id = prov_models[0]["id"] if prov_models else None
    want_first_short = prov_models[0]["short"] if prov_models else None

    out_model_modal = send(b"\x1bm", 0.35)
    if "SWITCH LEAD MODEL" not in ANSI_RE.sub("", out_model_modal).upper():
        errors.append("Alt+M did not open SWITCH LEAD MODEL picker modal")
    send(b"\x1b[B\r", 0.45)  # select 2nd model for active lead's provider
    st_m1 = api_get("/api/state")
    lead_m1 = next((l for l in st_m1["leads"] if l["id"] == st_m1["activeLeadId"]), None)
    if not lead_m1 or (want_second and lead_m1.get("modelShort") != want_second):
        errors.append(f"Alt+M picker did not switch active lead to {want_second} (got {lead_m1.get('modelShort') if lead_m1 else None})")
    if want_first_id:
        send(f"/model {want_first_id}\r".encode("utf-8"), 0.45)
        st_m2 = api_get("/api/state")
        lead_m2 = next((l for l in st_m2["leads"] if l["id"] == st_m2["activeLeadId"]), None)
        if not lead_m2 or lead_m2.get("modelShort") != want_first_short:
            errors.append(f"/model {want_first_id} did not restore {want_first_short} (got {lead_m2.get('modelShort') if lead_m2 else None})")

    # 8d. Round 17: Cross-vendor mid-chat switch (/use claude) -> handoff divider + /add-api masked custom key
    orig_prov = lead_m0["provider"] if lead_m0 else "antigravity"
    target_prov = "claude" if orig_prov != "claude" else "codex"
    out_handoff = send(f"/use {target_prov}\r".encode("utf-8"), 0.50)
    st_ho = api_get("/api/state")
    lead_ho = next((l for l in st_ho["leads"] if l["id"] == st_ho["activeLeadId"]), None)
    if not lead_ho or lead_ho.get("provider") != target_prov:
        errors.append(f"/use {target_prov} did not switch lead provider cross-vendor (got {lead_ho.get('provider') if lead_ho else None})")
    if not any(m.get("kind") == "handoff" for m in (lead_ho.get("messages", []) if lead_ho else [])):
        errors.append(f"/use {target_prov} did not record kind='handoff' message in lead history")
    if "Switched lead" not in ANSI_RE.sub("", out_handoff) and "handoff" not in ANSI_RE.sub("", out_handoff).lower():
        errors.append(f"/use {target_prov} did not render handoff divider in TUI chat stream")
    if orig_prov:
        send(f"/use {orig_prov}\r".encode("utf-8"), 0.45)

    custom_key = "_".join(["te", "tui", "custom", "8877"])
    send(f"/add-api OpenRouterVerify https://openrouter.ai/api/v1 deepseek/deepseek-r1 {custom_key}\r".encode("utf-8"), 0.50)
    tl_cp = api_get("/api/telogins")
    added_cp = next((cp for cp in tl_cp.get("customProviders", []) if cp.get("label") == "OpenRouterVerify"), None)
    if not added_cp or not added_cp.get("hasApiKey") or "8877" not in str(added_cp.get("apiKeyMasked", "")):
        errors.append(f"/add-api did not register masked custom provider: {added_cp}")
    if custom_key in json.dumps(tl_cp) or custom_key in json.dumps(api_get("/api/state")):
        errors.append("Raw custom provider API key leaked in /api/telogins or /api/state!")
    if added_cp:
        api_post("/api/telogins", {"action": "remove_custom_provider", "id": added_cp["id"]})

    # 8e. Round 18: SGR mouse modal click-through isolation + empty-draft Up prompt history + /settings + /feedback + /worker + /doctor clear
    send(b"\x1ba", 0.40)  # open Accounts modal
    out_mclick = send(b"\x1b[<0;20;1M\x1b[<0;20;1m", 0.35)  # click Workers tab in background while modal is open
    if "WORKER INSPECTOR" in ANSI_RE.sub("", out_mclick):
        modal_click_through = True
        errors.append("SGR mouse click while Accounts modal open clicked through to background Workers view!")
    send(b"\x1b", 0.25)  # ensure modal closed cleanly

    # Empty-draft Up recalls prompt history first (must NOT hijack Up to switch active lead!)
    send(b"\x15", 0.15)  # clear draft
    lead_before_up = api_get("/api/state")["activeLeadId"]
    out_up_hist = send(b"\x1b[A", 0.30)
    lead_after_up = api_get("/api/state")["activeLeadId"]
    plain_up_hist = ANSI_RE.sub("", out_up_hist)
    history_recall_ok = (lead_after_up == lead_before_up) and (
        "Start turn" in plain_up_hist or "Verify multi-lead" in plain_up_hist or "/add-api" in plain_up_hist or "/use" in plain_up_hist or "/model" in plain_up_hist
    )
    if not history_recall_ok:
        errors.append(f"Empty-draft Up arrow failed history recall or hijacked lead ({lead_before_up}->{lead_after_up})")
    send(b"\x15", 0.15)  # clear recalled draft

    out_set = send(b"/settings\r", 0.35)
    if "SETTINGS" not in ANSI_RE.sub("", out_set).upper():
        errors.append("/settings did not open Settings modal")
    send(b"\x1b", 0.25)

    out_fb = send(b"/feedback Round 18 anonymous TUI verification check\r", 0.35)
    fb_deadline = time.time() + 3.0
    while (
        "support@toolsenabled.ai" not in ANSI_RE.sub("", out_fb).lower()
        and "feedback" not in ANSI_RE.sub("", out_fb).lower()
        and time.time() < fb_deadline
    ):
        out_fb += read_all(0.20)
    plain_fb = ANSI_RE.sub("", out_fb).lower()
    if "support@toolsenabled.ai" not in plain_fb and "feedback" not in plain_fb:
        errors.append("/feedback did not show local save confirmation toast")

    st_w0 = api_get("/api/state")
    lead_w0 = next((l for l in st_w0["leads"] if l["id"] == st_w0["activeLeadId"]), None)
    w_before = len(lead_w0.get("workers", [])) if lead_w0 else 0
    out_w_cmd = send(b"/worker local Verify R18 preview worker placement\r", 0.50)
    st_w1 = api_get("/api/state")
    lead_w1 = next((l for l in st_w1["leads"] if l["id"] == st_w1["activeLeadId"]), None)
    w_after = len(lead_w1.get("workers", [])) if lead_w1 else 0
    if w_after <= w_before:
        errors.append(f"/worker did not dispatch worker ({w_before} -> {w_after})")
    else:
        newest_w = lead_w1["workers"][0]
        if not newest_w.get("preview") or newest_w.get("placement") != "preview":
            errors.append(f"Preview /worker was not honestly marked preview-only: {newest_w.get('placement')}")
    out_w_r18 = out_w_cmd + send(b"\x1b2", 0.35)
    plain_w_r18 = ANSI_RE.sub("", out_w_r18)
    if "PREVIEW" not in plain_w_r18.upper() or "This computer" not in plain_w_r18:
        errors.append("Workers Alt+2 view missing honest PREVIEW badge or This computer target")
    send(b"\x1b1", 0.30)

    # 9. Alt+? Keyboard Help overlay + Esc close
    out_help = send(b"\x1b?", 0.40)
    if "KEYBOARD SHORTCUTS" not in ANSI_RE.sub("", out_help):
        errors.append("Alt+? did not open Keyboard Shortcuts Help overlay")
    out_help_esc = send(b"\x1b", 0.40)
    last_help_esc = ANSI_RE.sub("", out_help_esc.split("\x1b[?2026h")[-1])
    if len(last_help_esc.strip()) < 40 or "KEYBOARD SHORTCUTS" in last_help_esc:
        errors.append("Esc did not close Keyboard Shortcuts Help overlay cleanly")

    # 10. System & Autonomous Doctor (Alt+5), /doctor wake & diagnose, Offload (Alt+4), Alt+T, Alt+R, Hero (Alt+H) + Esc
    out_sys = send(b"\x1b5", 0.35)
    plain_sys = ANSI_RE.sub("", out_sys)
    if "AUTONOMOUS DOCTOR" not in plain_sys.upper() or "LEAD DOCTOR" not in plain_sys.upper():
        errors.append("Alt+5 did not render System & Autonomous Doctor 3-role console")
    def wait_doctor_idle(timeout_s=4.0, predicate=None):
        deadline = time.monotonic() + timeout_s
        snap = {}
        while time.monotonic() < deadline:
            snap = api_get("/api/doctor").get("doctor", {})
            if not snap.get("busy") and (predicate is None or predicate(snap)):
                return snap
            time.sleep(0.12)
        return snap

    doc_before = wait_doctor_idle(3.0)
    wakes_before = doc_before.get("stats", {}).get("totalWakes", 0)
    checks_before = doc_before.get("stats", {}).get("totalChecks", 0)
    send(b"/doctor wake\r", 0.45)
    wait_doctor_idle(4.0, lambda d: d.get("stats", {}).get("totalWakes", 0) > wakes_before)
    send(b"/doctor diagnose\r", 0.50)
    wait_doctor_idle(4.0, lambda d: d.get("stats", {}).get("totalChecks", 0) > checks_before)
    out_doc_clear = send(b"/doctor clear\r", 0.50)
    if "cooldown" not in ANSI_RE.sub("", out_doc_clear).lower() and "cleared" not in ANSI_RE.sub("", out_doc_clear).lower():
        errors.append("/doctor clear did not confirm cooldown clear")
    doc_after = api_get("/api/doctor")
    wakes_after = doc_after.get("doctor", doc_after).get("stats", {}).get("totalWakes", 0)
    checks_after = doc_after.get("doctor", doc_after).get("stats", {}).get("totalChecks", 0)
    diag_deadline = time.monotonic() + 3.0
    while (wakes_after <= wakes_before or checks_after <= checks_before) and time.monotonic() < diag_deadline:
        time.sleep(0.10)
        doc_after = api_get("/api/doctor")
        wakes_after = doc_after.get("doctor", doc_after).get("stats", {}).get("totalWakes", 0)
        checks_after = doc_after.get("doctor", doc_after).get("stats", {}).get("totalChecks", 0)
    if wakes_after <= wakes_before:
        errors.append(f"/doctor wake did not increment totalWakes ({wakes_before} -> {wakes_after})")
    if checks_after <= checks_before:
        errors.append(f"/doctor diagnose did not increment totalChecks ({checks_before} -> {checks_after})")

    # Round 26: Alt+5 Doctor single-key hotkeys (w Wake, d Diagnose, c Clear) on empty draft
    send(b"\x15", 0.15)
    wait_doctor_idle(3.0)
    send(b"w", 0.40)
    wait_doctor_idle(4.0, lambda d: d.get("stats", {}).get("totalWakes", 0) > wakes_after)
    send(b"d", 0.40)
    wait_doctor_idle(4.0, lambda d: d.get("stats", {}).get("totalChecks", 0) > checks_after)
    out_hk_clear = send(b"c", 0.45)
    doc_hk = api_get("/api/doctor")
    wakes_hk = doc_hk.get("doctor", doc_hk).get("stats", {}).get("totalWakes", 0)
    checks_hk = doc_hk.get("doctor", doc_hk).get("stats", {}).get("totalChecks", 0)
    r26_doctor_hotkeys_ok = (
        wakes_hk > wakes_after
        and checks_hk > checks_after
        and ("cooldown" in ANSI_RE.sub("", out_hk_clear).lower() or "cleared" in ANSI_RE.sub("", out_hk_clear).lower())
    )
    if not r26_doctor_hotkeys_ok:
        errors.append(f"Round 26 Alt+5 Doctor single-key hotkeys w/d/c failed (wakes {wakes_after}->{wakes_hk}, checks {checks_after}->{checks_hk})")

    out_offload = send(b"\x1b4", 0.30)
    plain_offload = ANSI_RE.sub("", out_offload)
    if "TECI FUNCTION t(x)" not in plain_offload and "AUTOMATIC WAKE / SLEEP THRESHOLDS" not in plain_offload and "ENGINE — ROUTING & OFFLOAD" not in plain_offload:
        errors.append("Alt+4 did not open Offload / t(x) view")
    fake_tokens_offload = [tok for tok in ("18.42", "41.9%", "1.72x", "532/1269", "28.6x") if tok in plain_offload]
    r26_real_savings_ok = init_savings_ok and ("$0.00" in plain_offload) and ("1.00x" in plain_offload or "0% quota saved" in plain_offload) and (len(fake_tokens_offload) == 0)
    if not r26_real_savings_ok:
        errors.append(f"Real Savings Meter Alt+4 check failed (fake={fake_tokens_offload}, hasZero={'$0.00' in plain_offload}, has1x={'1.00x' in plain_offload})")
    send(b"\x1bt", 0.35)
    if api_get("/api/state")["activationLayer"]["preset"] != "frontier":
        errors.append("Alt+T did not cycle t(x) preset auto->frontier")
    send(b"\x1br", 0.35)
    if api_get("/api/state")["activationLayer"]["riskContext"] != "high-stakes":
        errors.append("Alt+R did not toggle riskContext to high-stakes")

    out_hero = send(b"\x1bh", 0.45)
    if "OPEN MULTI-LEAD HARNESS" not in ANSI_RE.sub("", out_hero):
        out_hero += read_all(0.80)
    plain_hero = ANSI_RE.sub("", out_hero)
    if "OPEN MULTI-LEAD HARNESS" not in plain_hero:
        errors.append("Alt+H did not open Hero overview")
    # Nothing on the page moves by itself.
    hero_still = read_all(0.50).count("\x1b[?2026h")
    if hero_still > 2:
        errors.append(f"Hero keeps drawing while nothing happens (frames={hero_still})")
    out_back = send(b"\x1b", 0.45)
    if "SIDE CHAT" not in ANSI_RE.sub("", out_back):
        out_back += read_all(0.80)
    if "SIDE CHAT" not in ANSI_RE.sub("", out_back):
        errors.append("Esc from Hero did not return to Leads view with single Side Chat")
    # 11. Live resize 144x40 -> 120x34 -> 80x24 + Ctrl+Esc clean exit 0
    fcntl.ioctl(master_fd, termios.TIOCSWINSZ, struct.pack("HHHH", 34, 120, 0, 0))
    os.kill(child.pid, signal.SIGWINCH)
    if "\x1b[2J" not in read_all(0.35):
        errors.append("Resize 144x40->120x34 SIGWINCH did not trigger clean full repaint")

    fcntl.ioctl(master_fd, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
    os.kill(child.pid, signal.SIGWINCH)
    if "\x1b[2J" not in read_all(0.35):
        errors.append("Resize 120x34->80x24 SIGWINCH did not trigger clean full repaint")

    exit_out = send(b"\x1b[27;5u", 0.45)
    rc = child.wait(timeout=3)
    if rc != 0:
        errors.append(f"Ctrl+Esc did not exit cleanly with code 0 (rc={rc})")
    if "\x1b[?1049l" not in exit_out or "\x1b[?7h" not in exit_out:
        errors.append("Exit did not restore alternate screen and DECAWM cleanly")
finally:
    if child.poll() is None:
        child.kill()
    os.close(master_fd)
    api_post("/api/settings", {"resetDemo": True, "execMode": "preview"})


def check_launcher_shutdown(args, stop_signal, signal_on_raw=False, paused_output=False):
    cli = os.path.join(os.path.dirname(TUI_PATH), "..", "bin", "teharness.mjs")
    master, slave = pty.openpty()
    shell_flags = termios.tcgetattr(slave)[3]
    reader, writer = master, slave
    if paused_output:
        # A recording program can pause its pipe while terminal input still works.
        reader, writer = os.pipe()
        os.set_blocking(writer, False)
        try:
            while True:
                os.write(writer, b" " * 4096)
        except BlockingIOError:
            pass
        os.set_blocking(writer, True)
    state_dir = tempfile.mkdtemp(prefix="teharness-tui-pty-")
    try:
        # Disable independent Fleet hub auto-start so shutdown tests never spawn a detached Fleet
        # supervisor outside proc's process group (which would otherwise keep writing to state_dir).
        isolated = dict(env, TEHARNESS_STATE_DIR=state_dir, TECI_LOCAL_URL="http://127.0.0.1:9",
                        TECI_API_URL="http://127.0.0.1:9", TEHARNESS_EXEC_MODE="preview",
                        TEHARNESS_FLEET_HUB="0")
        isolated.pop("TEHARNESS_OPERATOR_TOKEN", None)
        if signal_on_raw:
            # Deliver a real signal at the first instant shell input changes, even on fast hosts.
            preload = os.path.join(state_dir, "signal-on-raw.cjs")
            with open(preload, "w") as f:
                f.write("""const tty = require('node:tty');
const setRawMode = tty.ReadStream.prototype.setRawMode;
tty.ReadStream.prototype.setRawMode = function (enabled) {
  const result = setRawMode.call(this, enabled);
  if (enabled) process.kill(process.pid, process.env.TEST_TUI_SIGNAL);
  return result;
};
""")
            isolated["NODE_OPTIONS"] = isolated.get("NODE_OPTIONS", "") + " --require " + json.dumps(preload)
            isolated["TEST_TUI_SIGNAL"] = stop_signal.name
        proc = subprocess.Popen([NODE_BIN, cli, "tui", *args], stdin=slave, stdout=writer,
                                stderr=slave, env=isolated, start_new_session=True)
        output = bytearray()

        def wait_until(ready, drain=True):
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                if ready():
                    return True
                if not drain:
                    time.sleep(0.01)
                elif select.select([reader], [], [], 0.05)[0]:
                    output.extend(os.read(reader, 65536))
            return False

        try:
            if not signal_on_raw:
                if not wait_until(lambda: (paused_output or b"\x1b[?1049h" in output)
                                  and not termios.tcgetattr(slave)[3] & termios.ICANON, drain=not paused_output):
                    raise AssertionError(f"Terminal did not enter interactive mode before {stop_signal.name}")
                proc.send_signal(stop_signal)
                if paused_output and not wait_until(lambda: termios.tcgetattr(slave)[3] == shell_flags, drain=False):
                    raise AssertionError(f"Terminal input stayed raw while output was paused after {stop_signal.name}")
            if not wait_until(lambda: proc.poll() is not None):
                raise AssertionError(f"Launcher did not exit after {stop_signal.name}")
            while select.select([reader], [], [], 0)[0]:
                output.extend(os.read(reader, 65536))
            # An initialized title stack is restored just after leaving the alternate screen.
            title_restore = b"\x1b[23;2t" if b"\x1b[22;2t" in output else b""
            if b"\x1b[?1049h" not in output or not output.endswith(b"\x1b[?1049l" + title_restore):
                raise AssertionError(f"Launcher left the terminal in alternate-screen mode after {stop_signal.name} (exit {proc.returncode})")
            if termios.tcgetattr(slave)[3] != shell_flags:
                raise AssertionError(f"Launcher failed to restore shell input after {stop_signal.name}")
            expected_exit = 129 if stop_signal == signal.SIGHUP else 0
            if proc.returncode != expected_exit:
                raise AssertionError(f"Launcher returned {proc.returncode} after {stop_signal.name}, expected {expected_exit}")
        finally:
            # This process group belongs to this test's new session, including its TUI child.
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            proc.wait()
            os.close(master)
            os.close(slave)
            if paused_output:
                os.close(reader)
                os.close(writer)
    finally:
        for _attempt in range(20):
            try:
                shutil.rmtree(state_dir)
                break
            except FileNotFoundError:
                break
            except OSError:
                time.sleep(0.05)
        else:
            shutil.rmtree(state_dir, ignore_errors=True)


check_launcher_shutdown(["--url", BASE_URL], signal.SIGTERM)
check_launcher_shutdown(["--port", "0"], signal.SIGHUP)
check_launcher_shutdown(["--port", "0"], signal.SIGHUP, signal_on_raw=True)
check_launcher_shutdown(["--url", BASE_URL], signal.SIGTERM, paused_output=True)
check_job_control(NODE_BIN, TUI_PATH, env, BASE_URL)
check_transcript_scroll(NODE_BIN, TUI_PATH, env, BASE_URL, api_get, api_post)

print(json.dumps({
    "ok": len(errors) == 0,
    "framesCheckedGlibcWcwidth": frames_checked,
    "wideEmojiChromeHits": wide_glyph_hits,
    "heroBrailleCounts": hero_braille_counts,
    "heroLiveAnimSyncs": hero_anim_syncs,
    "modalClickThrough": modal_click_through,
    "historyRecallOk": history_recall_ok,
    "r22Verified": {
        "vendorEffortOk": r22_vendor_effort_ok,
        "freshBootHistoryOk": r22_fresh_boot_hist_ok,
        "sidebarToggleOk": r22_sidebar_toggle_ok,
        "forkAndAltXCloseOk": r22_fork_and_altx_ok,
    },
    "r23Verified": {
        "noLocalOnly0Net": r23_no_local_only_0_net,
        "teci0nPillOk": r23_teci_0n_pill_ok,
        "altNavLeadsOk": r23_alt_nav_leads_ok,
        "tabPopOutSideOk": r23_tab_popout_side_ok,
        "altWalkTabsOk": r23_alt_walk_tabs_ok,
        "osc52CopyOk": r23_osc52_copy_ok,
        "f2MouseSelectOk": r23_f2_mouse_select_ok,
    },
    "r25Verified": {
        "ctrlOTraceToggleOk": r25_ctrl_o_trace_ok,
    },
    "r26Verified": {
        "realSavingsMeterOk": r26_real_savings_ok,
        "boardModalOk": r26_board_modal_ok,
        "boardSlashMenuSingle": board_slash_menu_single,
        "boardPostedOnce": board_posted_once,
        "modelPaletteFilterOk": r26_model_palette_filter_ok,
        "doctorHotkeysOk": r26_doctor_hotkeys_ok,
    },
    "ptyInteractiveVerified": len(errors) == 0,
    "errors": errors,
}, indent=2))
if errors:
    sys.exit(1)
