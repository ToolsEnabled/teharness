#!/usr/bin/env python3
"""Verify GPU Status + Job column on Instance Manager's Compute slots screen (unit + real PTY)."""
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

SAMPLE_POOL = {
    "ok": True,
    "runner": {"status": {"ok": True}},
    "desktop": {
        "active": True, "healthy": True, "target": "desktop", "instanceSlots": 16, "nSlots": 16,
        "boundCount": 0, "freeInstanceSlots": 16, "busySlots": 10, "modelLabel": "Qwen4-35B-Base",
        "jobStatus": "10/16 reqs active", "jobState": "active",
        "boundLeads": [], "extWindows": [],
    },
    "slots": {
        "1": {
            "active": True, "healthy": True, "target": "g4",
            "teOrch": True, "windowCap": 1, "nSlots": 256,
            "instanceSlots": 1, "boundCount": 1, "freeInstanceSlots": 0, "full": True,
            "modelLabel": "Qwen4-35B-Base",
            "jobStatus": "Code review: Alpha · 12/256 active", "jobState": "active",
            "boundLeads": [{"id": "lead-82a6a2", "name": "Code review: Alpha (TE Orch Local)", "status": "ready"}],
            "extWindows": [],
        },
        **{str(n): {"active": False, "healthy": False, "boundCount": 0, "freeInstanceSlots": 0, "jobStatus": "", "jobState": "off", "boundLeads": [], "extWindows": []} for n in range(2, 9)},
    },
    "rentals": {
        "active": [
            {
                "id": "tegpu-000000000000000033629822", "vendor": "hpcc",
                "gpu": "RTX 6000 Ada (HPCC)", "model": "qwen4-35b-base",
                "ready": True, "status": "running", "teOrch": True, "nSlots": 48,
                "busySlots": 3, "instanceSlots": 1, "boundCount": 1, "holderCount": 1,
                "freeInstanceSlots": 0, "full": True,
                "jobStatus": "HPCC-Ada6000-Worker-TEOrch · 3/48 active", "jobState": "active",
                "boundLeads": [{"id": "lead-b601f3", "name": "HPCC-Ada6000-Worker-TEOrch", "status": "ready"}],
            },
        ],
        "pending": [],
        "hpccSlots": [
            {
                "slot": 1, "key": "hpcc:1", "label": "HPCC 1",
                "gpu": "RTX 6000 Ada (HPCC)", "vramGb": 48, "ramGb": 140,
                "active": True, "ready": True, "external": False, "status": "running",
                "managedId": "tegpu-000000000000000033629822", "model": "qwen4-35b-base",
                "defaultModel": "qwen4-35b-base", "engine": "llama.cpp",
                "nSlots": 48, "busySlots": 3, "ctx": 110000,
                "instanceSlots": 1, "windowCap": 1, "boundCount": 1, "holderCount": 1,
                "freeInstanceSlots": 0, "teOrch": True, "full": True, "launchable": True,
                "jobStatus": "HPCC-Ada6000-Worker-TEOrch · 3/48 active", "jobState": "active",
                "boundLeads": [{"id": "lead-b601f3", "name": "HPCC-Ada6000-Worker-TEOrch", "status": "ready"}],
                "models": [{"key": "qwen4-35b-base", "modelId": "qwen4-35b-base", "engine": "llama.cpp", "slots": 48, "ctx": 110000}],
            },
            {
                "slot": 2, "key": "hpcc:2", "label": "HPCC 2",
                "gpu": "RTX 6000 Ada (HPCC)", "vramGb": 48, "ramGb": 140,
                "active": True, "ready": False, "external": True, "status": "in_use",
                "managedId": None, "slurmJobId": "33629805", "slurmName": "batch-eval-01",
                "slurmState": "RUNNING", "slurmElapsed": "0:54:12", "slurmNode": "gpu09",
                "model": "batch-eval-01", "defaultModel": "qwen4-35b-base",
                "engine": "llama.cpp", "nSlots": 48, "ctx": 110000,
                "instanceSlots": 1, "windowCap": 1, "boundCount": 0, "holderCount": 0,
                "freeInstanceSlots": 0, "teOrch": False, "full": True, "launchable": False,
                "jobStatus": "batch-eval-01 · running (54m)", "jobState": "external",
                "boundLeads": [],
                "models": [{"key": "qwen4-35b-base", "modelId": "qwen4-35b-base", "engine": "llama.cpp", "slots": 48, "ctx": 110000}],
            },
        ],
    },
}

checks = []
def check(name, cond, detail=""):
    checks.append(bool(cond))
    print(("PASS" if cond else "FAIL"), name, (f": {detail}" if (not cond and detail) else ""))

with tempfile.TemporaryDirectory(prefix="im-jobstatus-") as td:
    tdp = Path(td); os.chmod(tdp, 0o700)
    bdir, hdir, xdir = tdp/"bin", tdp/"home", tdp/"xdg"
    for d in (bdir, hdir, xdir): d.mkdir(mode=0o700)
    pf = tdp/"pool.json"; pf.write_text(json.dumps(SAMPLE_POOL))
    (bdir/"teharness").write_text(f"#!/usr/bin/env bash\ncat {shlex.quote(str(pf))}\n"); (bdir/"teharness").chmod(0o700)
    for t in ("ssh","systemctl","scp","tmux"):
        (bdir/t).write_text("#!/usr/bin/env bash\nexit 1\n"); (bdir/t).chmod(0o700)
    (bdir/"te-colab-manager").write_text('#!/usr/bin/env bash\necho \'{"ok":true,"desktop":{"active":false,"healthy":false},"slots":{}}\'\n'); (bdir/"te-colab-manager").chmod(0o700)
    sock = f"imjs_{os.getpid()}"
    conf = tdp/"tmux.conf"; conf.write_text("set -g status off\nset -g remain-on-exit on\n")
    cmd = ["env","-i",f"HOME={hdir}", f"TEGPU_TESOLO_DIR={design_dir}", f"TEGPU_ROOT={mgr_path.parents[1]}", "PYTHONDONTWRITEBYTECODE=1",f"XDG_RUNTIME_DIR={xdir}",f"PATH={bdir}:/usr/bin:/bin",f"PYTHONPATH={mgr_path.parent}{os.pathsep}{design_dir}",
           "TERM=xterm-256color","COLORTERM=truecolor","LANG=C.UTF-8","TE_STANDALONE_IM=1","TEGPU_NATIVE_DISPATCH=1",
           "TE_IM_FOR_TEHARNESS=1","TESOLO_TUI_THEME=dark","TESOLO_TUI_LIGHT=0",
           sys.executable,"-B",str(mgr_path),"--tesolo-home",str(hdir),"--action","popup","--result-file",str(tdp/"res.json")]
    subprocess.run(["tmux","-L",sock,"-f",str(conf),"new-session","-d","-x","128","-y","36","-s","w",*cmd], check=True)
    try:
        end = time.monotonic() + 12
        scr = ""
        while time.monotonic() < end:
            scr = subprocess.run(["tmux","-L",sock,"capture-pane","-p","-t","w"], stdout=subprocess.PIPE, text=True).stdout
            if "batch-eval-01" in scr:
                time.sleep(0.35)
                scr = subprocess.run(["tmux","-L",sock,"capture-pane","-p","-t","w"], stdout=subprocess.PIPE, text=True).stdout
                break
            time.sleep(0.15)
        if show:
            print("=== COMPUTE SLOTS WITH STATUS + JOB COLUMN ===")
            for ln in scr.splitlines():
                if ln.strip():
                    print("|", ln)
        check("Header row displays Slot, GPU, Status, Job columns", "Slot" in scr and "Status" in scr and "Job" in scr, scr)
        check("Local Desktop displays short job status '10/16 reqs active'", "10/16 reqs active" in scr, scr)
        check("Colab 1 G4 displays short job status 'Code review: Alpha'", "Code review: Alpha" in scr and "255 more" not in scr, scr)
        check("HPCC 1 displays short job status 'HPCC-Ada6000-Worker-TEOrch · 3/48 active'", "HPCC-Ada6000-Worker-TEOrch" in scr and "3/48 active" in scr, scr)
        check("HPCC 2 displays external SLURM status 'In use (SLURM)' + 'batch-eval-01 · running (54m)'", "In use (SLURM)" in scr and "batch-eval-01 · running (54m)" in scr, scr)

        # Navigate down to HPCC 2 (index 11) and press Enter -> safe read-only SLURM info modal
        for _ in range(2):
            subprocess.run(["tmux","-L",sock,"send-keys","-t","w","Down"], check=False)
            time.sleep(0.06)
        subprocess.run(["tmux","-L",sock,"send-keys","-t","w","Enter"], check=False)
        time.sleep(0.35)
        scr2 = subprocess.run(["tmux","-L",sock,"capture-pane","-p","-t","w"], stdout=subprocess.PIPE, text=True).stdout
        check("Enter on external SLURM HPCC 2 opens safe read-only SLURM job dialog", "SLURM 33629805" in scr2 and "batch-eval-01" in scr2 and "Launch HPCC 2" not in scr2, scr2)
    finally:
        subprocess.run(["tmux","-L",sock,"kill-server"], stderr=subprocess.DEVNULL)

print(f"{sum(checks)}/{len(checks)} passed")
sys.exit(0 if all(checks) else 1)
