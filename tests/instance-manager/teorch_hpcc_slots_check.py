#!/usr/bin/env python3
"""Verify TE Orch 1-window cap + HPCC/TEGPU slots in Instance Manager (unit + real non-simulate PTY).

Usage: teorch_hpcc_slots_check.py <lane-dir> [--show]
"""
import importlib.machinery
import importlib.util
import json
import os
import shlex
import subprocess
import sys
import tempfile
import time
from pathlib import Path

_pos = [a for a in sys.argv[1:] if not a.startswith("-")]
lane = Path(_pos[0]).resolve() if _pos else Path(__file__).resolve().parents[2]
show = "--show" in sys.argv
mgr_path = (
    lane / "instance-manager/cli/im_picker.py"
    if (lane / "instance-manager/cli/im_picker.py").is_file()
    else (lane / "cli/im_picker.py" if (lane / "cli/im_picker.py").is_file() else lane / "bin/tesolo-instance-manager")
)
_env_td = os.environ.get("TEGPU_TESOLO_DIR", "").strip()
design_dir = next(
    (c for c in (Path(_env_td) if _env_td else None, lane / "tesolo", lane.parent / "staging-tesolo/tesolo", lane / "current", mgr_path.parent)
     if c and (c / "tesolo_design.py").is_file()),
    mgr_path.parent,
)
os.environ["TEGPU_TESOLO_DIR"] = str(design_dir)
for _p in (str(mgr_path.parent), str(design_dir)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

# 1. Direct unit check of _pool_snapshot + _pool_slot on a realistic live pool payload
sys.path.insert(0, str(design_dir))
loader = importlib.machinery.SourceFileLoader("tesolo_im_mod", str(mgr_path))
spec = importlib.util.spec_from_loader(loader.name, loader)
mod = importlib.util.module_from_spec(spec)
loader.exec_module(mod)

SAMPLE_POOL = {
    "ok": True,
    "runner": {"status": {"ok": True}},
    "desktop": {
        "active": True, "healthy": True, "target": "desktop", "instanceSlots": 16,
        "boundCount": 0, "freeInstanceSlots": 16, "modelLabel": "Qwen4-35B-Base",
        "boundLeads": [], "extWindows": [],
    },
    "slots": {
        "1": {
            "active": True, "healthy": True, "target": "g4",
            "teOrch": True, "windowCap": 1, "nSlots": 256,
            "instanceSlots": 1, "boundCount": 1, "freeInstanceSlots": 0, "full": True,
            "modelLabel": "Qwen4-35B-Base",
            "boundLeads": [{"id": "lead-82a6a2", "name": "BugBounty-G4-TEOrch", "status": "working"}],
            "extWindows": [],
        },
        **{str(n): {"active": False, "healthy": False, "boundCount": 0, "freeInstanceSlots": 0, "boundLeads": [], "extWindows": []} for n in range(2, 9)},
    },
    "rentals": {
        "active": [
            {
                "id": "tegpu-000000000000000033625318",
                "vendor": "hpcc",
                "gpu": "RTX 6000 Ada (HPCC)",
                "model": "qwen4-35b-base",
                "ready": True,
                "status": "running",
                "teOrch": True,
                "nSlots": 48,
                "instanceSlots": 1,
                "boundCount": 1,
                "holderCount": 1,
                "freeInstanceSlots": 0,
                "full": True,
                "boundLeads": [{"id": "lead-b601f3", "name": "HPCC-Ada6000-Worker-TEOrch", "status": "working"}],
            },
            {
                "id": "tegpu-vast-5090-01",
                "vendor": "vast",
                "gpu": "RTX 5090",
                "model": "qwen4-35b-base",
                "ready": True,
                "status": "running",
                "teOrch": False,
                "nSlots": 16,
                "instanceSlots": 4,
                "boundCount": 0,
                "holderCount": 0,
                "freeInstanceSlots": 4,
                "full": False,
                "boundLeads": [],
            },
        ],
        "pending": [],
        "hpccSlots": [
            {
                "slot": 1, "key": "hpcc:1", "label": "HPCC 1",
                "gpu": "RTX 6000 Ada (HPCC)", "vramGb": 48, "ramGb": 140,
                "active": True, "ready": True, "status": "running",
                "managedId": "tegpu-000000000000000033625318",
                "model": "qwen4-35b-base", "defaultModel": "qwen4-35b-base",
                "engine": "llama.cpp", "nSlots": 48, "ctx": 110000,
                "instanceSlots": 1, "windowCap": 1, "boundCount": 1, "holderCount": 1,
                "freeInstanceSlots": 0, "teOrch": True, "full": True, "launchable": True,
                "boundLeads": [{"id": "lead-b601f3", "name": "HPCC-Ada6000-Worker-TEOrch", "status": "working"}],
                "models": [
                    {"key": "qwen4-35b-base", "modelId": "qwen4-35b-base", "engine": "llama.cpp", "slots": 48, "ctx": 110000},
                    {"key": "qwen4-35b-a3b", "modelId": "qwen4-35b-a3b", "engine": "llama.cpp", "slots": 16, "ctx": 131072},
                ],
            },
            {
                "slot": 2, "key": "hpcc:2", "label": "HPCC 2",
                "gpu": "RTX 6000 Ada (HPCC)", "vramGb": 48, "ramGb": 140,
                "active": False, "ready": False, "status": "off",
                "managedId": None,
                "model": "qwen4-35b-base", "defaultModel": "qwen4-35b-base",
                "engine": "llama.cpp", "nSlots": 48, "ctx": 110000,
                "instanceSlots": 1, "windowCap": 1, "boundCount": 0, "holderCount": 0,
                "freeInstanceSlots": 1, "teOrch": False, "full": False, "launchable": True,
                "boundLeads": [],
                "models": [
                    {"key": "qwen4-35b-base", "modelId": "qwen4-35b-base", "engine": "llama.cpp", "slots": 48, "ctx": 110000},
                    {"key": "qwen4-35b-a3b", "modelId": "qwen4-35b-a3b", "engine": "llama.cpp", "slots": 16, "ctx": 131072},
                ],
            },
        ],
    },
}

checks = []
def check(name, cond, detail=""):
    checks.append(bool(cond))
    print(("PASS" if cond else "FAIL"), name, (f": {detail}" if (not cond and detail) else ""))

rows, rentals, hpcc_slots = mod._pool_snapshot(SAMPLE_POOL)
check("unit: Colab 1 TE Orch clamped to 1 window (0 free)", rows[1]["teOrch"] is True and rows[1]["instanceSlots"] == 1 and rows[1]["freeInstanceSlots"] == 0 and rows[1]["full"] is True, repr(rows[1]))
check("unit: HPCC rental vendor is HPCC (not Nebius) and 1/1 window (full)", rentals[0]["vendor"] == "HPCC" and "1/1 window (full)" in rentals[0]["status"] and "47 more" not in rentals[0]["status"], repr(rentals[0]))
check("unit: hpccSlots exposes HPCC 1 (TE Orch full) + HPCC 2 (On demand)", len(hpcc_slots) == 2 and hpcc_slots[0]["teOrch"] is True and hpcc_slots[0]["full"] is True and hpcc_slots[1]["status"] == "off", repr(hpcc_slots))


class LivePathPicker:
    """Runs the real production non-simulate picker inside an isolated tmux PTY with stub teharnes/ssh/colab."""
    def __init__(self, name, td: Path, pool_payload: dict):
        self.name = name
        self.sess = f"imcheck_{os.getpid()}_{int(time.time()*1000)%100000}"
        self.dir = td / f"run_{self.sess}"
        self.bin = self.dir / "bin"
        self.home = self.dir / "home"
        self.xdg = self.dir / "xdg"
        self.result = self.dir / "result.json"
        for d in (self.bin, self.home, self.xdg):
            d.mkdir(mode=0o700, parents=True, exist_ok=True)
        pool_file = self.dir / "pool.json"
        pool_file.write_text(json.dumps(pool_payload), encoding="utf-8")
        # Stub teharnes -> returns SAMPLE_POOL for `teharness im status --json`
        (self.bin / "teharness").write_text(f"#!/usr/bin/env bash\ncat {shlex.quote(str(pool_file))}\n", encoding="utf-8")
        (self.bin / "teharness").chmod(0o700)
        # Stub ssh/scp/systemctl/te-colab-manager -> safe no-op offline stubs so zero network/host touch happens
        (self.bin / "ssh").write_text("#!/usr/bin/env bash\nexit 1\n", encoding="utf-8")
        (self.bin / "ssh").chmod(0o700)
        (self.bin / "te-colab-manager").write_text('#!/usr/bin/env bash\necho \'{"ok":true,"desktop":{"active":false,"healthy":false},"slots":{}}\'\n', encoding="utf-8")
        (self.bin / "te-colab-manager").chmod(0o700)
        for tool in ("systemctl", "scp", "tmux"):
            (self.bin / tool).write_text("#!/usr/bin/env bash\nexit 1\n", encoding="utf-8")
            (self.bin / tool).chmod(0o700)
        self.sock = f"imlive_{os.getpid()}_{int(time.time()*1000)%100000}"
        conf = self.dir / "tmux.conf"
        conf.write_text("set -g status off\nset -g remain-on-exit on\n", encoding="utf-8")
        env_args = [
            "env", "-i",
            f"HOME={self.home}", f"TEGPU_TESOLO_DIR={design_dir}", f"TEGPU_ROOT={mgr_path.parents[1]}", "PYTHONDONTWRITEBYTECODE=1",
            f"XDG_RUNTIME_DIR={self.xdg}",
            f"PATH={self.bin}:/usr/bin:/bin",
            f"PYTHONPATH={mgr_path.parent}{os.pathsep}{design_dir}",
            "TERM=xterm-256color", "COLORTERM=truecolor", "LANG=C.UTF-8",
            "TE_STANDALONE_IM=1", "TEGPU_NATIVE_DISPATCH=1",
            "TE_IM_FOR_TEHARNESS=1", "TESOLO_TUI_THEME=dark", "TESOLO_TUI_LIGHT=0",
            sys.executable, "-B", str(mgr_path),
            "--tesolo-home", str(self.home),
            "--action", "popup",
            "--result-file", str(self.result),
        ]
        subprocess.run(["tmux", "-L", self.sock, "-f", str(conf), "new-session", "-d", "-x", "120", "-y", "36", "-s", "w", *env_args], check=True)

    def screen(self):
        r = subprocess.run(["tmux", "-L", self.sock, "capture-pane", "-p", "-t", "w"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        return r.stdout

    def wait(self, needle, timeout=12.0):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            if needle in self.screen():
                return True
            time.sleep(0.15)
        return False

    def keys(self, *ks, pause=0.14):
        for k in ks:
            if len(k) == 1:
                subprocess.run(["tmux", "-L", self.sock, "send-keys", "-t", "w", "-l", k], check=False)
            else:
                subprocess.run(["tmux", "-L", self.sock, "send-keys", "-t", "w", k], check=False)
            time.sleep(pause)

    def read_result(self, timeout=8.0):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            if self.result.exists() and self.result.stat().st_size:
                return json.loads(self.result.read_text(encoding="utf-8"))
            time.sleep(0.12)
        return {}

    def show(self, title):
        if show:
            print(f"----- {self.name}: {title}")
            for line in self.screen().splitlines():
                if line.strip():
                    print("|", line)

    def close(self):
        subprocess.run(["tmux", "-L", self.sock, "kill-server"], stderr=subprocess.DEVNULL)


with tempfile.TemporaryDirectory(prefix="teorch-hpcc-livepath-", ignore_cleanup_errors=True) as td:
    td_path = Path(td)
    os.chmod(td_path, 0o700)

    # Scenario A: Compute slots home screen + TE Orch 1-window display + A refusal + V attached leads
    p = LivePathPicker("compute-slots-livepath", td_path, SAMPLE_POOL)
    try:
        ok = p.wait("HPCC 1", 12)
        time.sleep(0.35)
        scr = p.screen()
        p.show("Compute slots with G4 TE Orch + HPCC 1/2 + Vast")
        check("UI: Compute slots lists HPCC 1, HPCC 2 & Vast under TEGPU", ok and "TEGPU" in scr and "HPCC 1" in scr and "HPCC 2" in scr and "RTX 5090" in scr, scr)
        check("UI: NEVER shows '255 more can attach' or '47 more can attach'", "255 more" not in scr and "47 more" not in scr, scr)
        check("UI: Colab 1 and HPCC 1 show 'TE Orch' and '1/1 window (full)'", scr.count("1/1 window (full)") >= 2, scr)
        check("UI: HPCC 2 shows 'On demand'", "HPCC 2" in scr and "On demand" in scr, scr)

        # Press '1' (Colab 1) then 'a' -> refused with toast
        p.keys("1", pause=0.25)
        p.keys("a", pause=0.35)
        scr_a1 = p.screen()
        check("UI: A on Colab 1 TE Orch refused with 1-window toast", "TE Orch uses 1 attached window" in scr_a1 and not (p.result.exists() and p.result.stat().st_size), scr_a1)

        # From Colab 1 (index 1), Down x9 -> HPCC 1 (index 10)
        p.keys(*(["Up"] * 3), pause=0.08)
        time.sleep(0.2)
        p.keys("v", pause=0.35)
        scr_v = p.screen()
        check("UI: V on HPCC 1 displays attached lead HPCC-Ada6000-Worker-TEOrch", "HPCC-Ada6000-Worker-TEOrch" in scr_v, scr_v)
        p.keys("v", pause=0.2)
        p.keys("a", pause=0.35)
        scr_ah1 = p.screen()
        check("UI: A on HPCC 1 TE Orch refused with 1-window toast", "TE Orch uses 1 attached window" in scr_ah1 and not (p.result.exists() and p.result.stat().st_size), scr_ah1)
    finally:
        p.close()

    # Scenario B: Launch HPCC 2 with default Qwen4-35B-Base + TE Orch via Enter
    p = LivePathPicker("hpcc2-launch-teorch", td_path, SAMPLE_POOL)
    try:
        p.wait("HPCC 2", 12)
        p.keys(*(["Down"] * 2), pause=0.08)
        p.keys("Enter", pause=0.35)
        scr_h2 = p.screen()
        p.show("HPCC 2 launch dialog")
        check("UI: Enter on HPCC 2 opens launch dialog with Model + Windows + Launch HPCC 2",
              "Launch HPCC 2" in scr_h2 and "TE Orch" in scr_h2, scr_h2)
        p.keys("Down", "Enter", pause=0.15)
        r = p.read_result()
        check("UI: Launching HPCC 2 with TE Orch returns target:hpcc + hpcc_slot:2 + teOrch:true",
              r.get("ok") is True and r.get("teOrch") is True and (r.get("instance") or {}).get("target") == "hpcc"
              and (r.get("instance") or {}).get("hpcc_slot") == 2 and (r.get("instance") or {}).get("launch_new") is True
              and (r.get("instance") or {}).get("model") == "qwen4-35b-base",
              json.dumps(r))
    finally:
        p.close()

    # Scenario C: Launch HPCC 2 with Qwen4 + 2 windows (non-TE Orch)
    p = LivePathPicker("hpcc2-launch-qwen", td_path, SAMPLE_POOL)
    try:
        p.wait("HPCC 2", 12)
        p.keys(*(["Down"] * 2), pause=0.08)
        p.keys("Enter", pause=0.35)
        p.keys("Right", "Right", "Down", "Right", "Down", "Enter", pause=0.15)
        r = p.read_result()
        check("UI: Launching HPCC 2 with Qwen4 + 2 windows returns model:qwen4-35b-a3b, instance_slots:2, no teOrch",
              r.get("ok") is True and "teOrch" not in r and (r.get("instance") or {}).get("target") == "hpcc"
              and (r.get("instance") or {}).get("model") == "qwen4-35b-a3b"
              and (r.get("instance") or {}).get("instance_slots") == 2
              and (r.get("instance") or {}).get("slots") == 16,
              json.dumps(r))
    finally:
        p.close()

    # Scenario D: Attach to active non-HPCC Vast rental (index 12)
    p = LivePathPicker("vast-rental-attach", td_path, SAMPLE_POOL)
    try:
        p.wait("RTX 5090", 12)
        p.keys(*(["Down"] * 8), pause=0.08)
        p.keys("Enter", pause=0.3)
        r = p.read_result()
        check("UI: Enter on active Vast rental returns target:managed + managed_id",
              r.get("ok") is True and (r.get("instance") or {}).get("target") == "managed"
              and (r.get("instance") or {}).get("managed_id") == "tegpu-vast-5090-01",
              json.dumps(r))
    finally:
        p.close()

print(f"{sum(checks)}/{len(checks)} passed")
sys.exit(0 if all(checks) else 1)
