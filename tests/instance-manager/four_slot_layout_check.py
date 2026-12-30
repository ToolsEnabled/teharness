#!/usr/bin/env python3
"""Permanent regression check (unit + real tmux PTY with TE_IM_FOR_TEHARNESS=1 in_host()=True):
1. Symmetric 4-slot dynamic layout: Local (Custom) 1..4, Colab 1..4, TEGPU · GPU Rentals 1..4
2. Dynamic 5th-slot expansion when all 4 slots in Local, Colab, or TEGPU Rentals are full
3. Bottom-jump bug FIXED in in_host() mode: highlighting the very last row (Rental 4) keeps it right below Rental 3 (delta=1), NOT jumped to bottom!
4. HPCC 2 external SLURM job (batch-eval-01) renders under Local (Custom) Local 3 + safe read-only Inspect modal
5. Enter on empty Rental 1..4 opens TEGPU Rentals (open_provider: "rentals")
6. Digit key '1' still focuses Colab 1
"""
import json, os, shlex, subprocess, sys, tempfile, time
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


def make_pool(*, colab_active=1, extra_rentals=0, extra_hpcc=0, desktop_active=True):
    slots = {}
    for n in range(1, 9):
        active = n <= colab_active
        slots[str(n)] = {
            "active": active, "healthy": active, "target": "g4" if active else "",
            "teOrch": active and n == 1, "windowCap": 1, "nSlots": 256 if active else 0,
            "instanceSlots": 1 if active else 0, "boundCount": 1 if active else 0,
            "freeInstanceSlots": 0 if active else 1, "full": active and n == 1,
            "modelLabel": "Qwen4-35B-Base" if active else "",
            "jobStatus": (f"Code review: Alpha · 12/256 active" if n == 1 else f"ColabJob{n} · working") if active else "",
            "jobState": "active" if active else "off",
            "boundLeads": ([{"id": f"lead-c{n}", "name": f"ColabLead{n}", "status": "working"}] if active else []),
            "extWindows": [],
        }
    hpcc = [
        {
            "slot": 1, "key": "hpcc:1", "label": "HPCC 1", "gpu": "RTX 6000 Ada (HPCC)",
            "vramGb": 48, "ramGb": 140, "active": True, "ready": True, "external": False,
            "status": "running", "managedId": "tegpu-000000000000000033629822",
            "model": "qwen4-35b-base", "defaultModel": "qwen4-35b-base", "engine": "llama.cpp",
            "nSlots": 48, "busySlots": 3, "ctx": 110000, "instanceSlots": 1, "windowCap": 1,
            "boundCount": 1, "holderCount": 1, "freeInstanceSlots": 0, "teOrch": True, "full": True,
            "launchable": True, "jobStatus": "HPCC-Ada6000-Worker-TEOrch · 6w · 3/48 active", "jobState": "active",
            "boundLeads": [{"id": "lead-b601f3", "name": "HPCC-Ada6000-Worker-TEOrch", "status": "ready"}],
            "models": [{"key": "qwen4-35b-base", "modelId": "qwen4-35b-base", "engine": "llama.cpp", "slots": 48, "ctx": 110000}],
        },
        {
            "slot": 2, "key": "hpcc:2", "label": "HPCC 2", "gpu": "RTX 6000 Ada (HPCC)",
            "vramGb": 48, "ramGb": 140, "active": True, "ready": False, "external": True,
            "status": "in_use", "managedId": None, "slurmJobId": "33629805", "slurmName": "batch-eval-01",
            "slurmState": "RUNNING", "slurmElapsed": "1:16:43", "slurmNode": "gpu09",
            "model": "batch-eval-01", "defaultModel": "qwen4-35b-base", "engine": "llama.cpp",
            "nSlots": 48, "busySlots": 0, "ctx": 110000, "instanceSlots": 1, "windowCap": 1,
            "boundCount": 0, "holderCount": 0, "freeInstanceSlots": 0, "teOrch": False, "full": True,
            "launchable": False, "jobStatus": "batch-eval-01 · running (1h16m)", "jobState": "external",
            "boundLeads": [],
            "models": [{"key": "qwen4-35b-base", "modelId": "qwen4-35b-base", "engine": "llama.cpp", "slots": 48, "ctx": 110000}],
        },
    ]
    for k in range(extra_hpcc):
        sn = 3 + k
        hpcc.append({
            "slot": sn, "key": f"hpcc:{sn}", "label": f"HPCC {sn}", "gpu": "RTX 6000 Ada (HPCC)",
            "vramGb": 48, "ramGb": 140, "active": True, "ready": True, "external": False,
            "status": "running", "managedId": f"tegpu-999{sn}", "model": "qwen4-35b-base",
            "defaultModel": "qwen4-35b-base", "engine": "llama.cpp", "nSlots": 48,
            "busySlots": 1, "ctx": 110000, "instanceSlots": 1, "windowCap": 1, "boundCount": 1,
            "holderCount": 1, "freeInstanceSlots": 0, "teOrch": False, "full": True, "launchable": True,
            "jobStatus": f"CustomJob{sn} · active", "jobState": "active", "boundLeads": [],
            "models": [{"key": "qwen4-35b-base", "modelId": "qwen4-35b-base", "engine": "llama.cpp", "slots": 48, "ctx": 110000}],
        })
    rentals = [
        {
            "id": "tegpu-000000000000000033629822", "vendor": "hpcc",
            "gpu": "RTX 6000 Ada (HPCC)", "model": "qwen4-35b-base",
            "ready": True, "status": "running", "teOrch": True, "nSlots": 48,
            "busySlots": 3, "instanceSlots": 1, "boundCount": 1, "holderCount": 1,
            "freeInstanceSlots": 0, "full": True,
            "jobStatus": "HPCC-Ada6000-Worker-TEOrch · 6w · 3/48 active", "jobState": "active",
            "boundLeads": [{"id": "lead-b601f3", "name": "HPCC-Ada6000-Worker-TEOrch", "status": "ready"}],
        }
    ]
    for k in range(extra_rentals):
        rentals.append({
            "id": f"vast-{k+1}", "vendor": "Vast", "gpu": "RTX 4090", "live": True, "ready": True,
            "status": "Running", "jobStatus": f"Worker-{k+1} · working", "jobState": "working",
        })
    return {
        "ok": True,
        "runner": {"status": {"ok": True}},
        "desktop": {
            "active": desktop_active, "healthy": desktop_active, "target": "desktop",
            "instanceSlots": 16, "nSlots": 16, "boundCount": 0, "freeInstanceSlots": 16,
            "busySlots": 10 if desktop_active else 0, "modelLabel": "Qwen4-35B-Base",
            "jobStatus": "10/16 reqs active" if desktop_active else "", "jobState": "active" if desktop_active else "off",
            "boundLeads": [], "extWindows": [],
        },
        "slots": slots,
        "rentals": {"active": rentals, "pending": [], "hpccSlots": hpcc},
    }


def run_tmux_case(pool, keys, *, cols=128, rows=38, wait_for="Updated "):
    with tempfile.TemporaryDirectory(prefix="im-4slot-", ignore_cleanup_errors=True) as td:
        tdp = Path(td); os.chmod(tdp, 0o700)
        bdir, hdir, xdir = tdp/"bin", tdp/"home", tdp/"xdg"
        for d in (bdir, hdir, xdir): d.mkdir(mode=0o700)
        pf = tdp/"pool.json"; pf.write_text(json.dumps(pool))
        (bdir/"teharness").write_text(f"#!/usr/bin/env bash\ncat {shlex.quote(str(pf))}\n"); (bdir/"teharness").chmod(0o700)
        for t in ("ssh", "systemctl", "scp", "tmux"):
            (bdir/t).write_text("#!/usr/bin/env bash\nexit 1\n"); (bdir/t).chmod(0o700)
        (bdir/"te-colab-manager").write_text('#!/usr/bin/env bash\necho \'{"ok":true,"desktop":{"active":false,"healthy":false},"slots":{}}\'\n'); (bdir/"te-colab-manager").chmod(0o700)
        sock = f"im4s_{os.getpid()}_{int(time.monotonic()*1000)%100000}"
        conf = tdp/"tmux.conf"; conf.write_text("set -g status off\nset -g remain-on-exit on\n")
        res_file = tdp/"res.json"
        cmd = ["env", "-i", f"HOME={hdir}", f"TEGPU_TESOLO_DIR={design_dir}", f"TEGPU_ROOT={mgr_path.parents[1]}", "PYTHONDONTWRITEBYTECODE=1", f"XDG_RUNTIME_DIR={xdir}", f"PATH={bdir}:/usr/bin:/bin",
               f"PYTHONPATH={mgr_path.parent}{os.pathsep}{design_dir}", "TERM=xterm-256color", "COLORTERM=truecolor", "LANG=C.UTF-8",
               "TE_STANDALONE_IM=1", "TEGPU_NATIVE_DISPATCH=1", "TE_IM_FOR_TEHARNESS=1",
               "TESOLO_TUI_THEME=dark", "TESOLO_TUI_LIGHT=0",
               sys.executable, "-B", str(mgr_path), "--tesolo-home", str(hdir), "--action", "popup", "--result-file", str(res_file)]
        subprocess.run(["tmux", "-L", sock, "-f", str(conf), "new-session", "-d", "-x", str(cols), "-y", str(rows), "-s", "w", *cmd], check=True)
        try:
            end = time.monotonic() + 12
            scr = ""
            while time.monotonic() < end:
                scr = subprocess.run(["tmux", "-L", sock, "capture-pane", "-p", "-t", "w"], stdout=subprocess.PIPE, text=True).stdout
                if wait_for in scr:
                    time.sleep(0.35)
                    scr = subprocess.run(["tmux", "-L", sock, "capture-pane", "-p", "-t", "w"], stdout=subprocess.PIPE, text=True).stdout
                    break
                time.sleep(0.15)
            for k in keys:
                subprocess.run(["tmux", "-L", sock, "send-keys", "-t", "w", k], check=False)
                time.sleep(0.12)
            if keys:
                if keys[-1] == "Enter":
                    t_res = time.monotonic() + 4.0
                    while time.monotonic() < t_res and not (res_file.exists() and res_file.stat().st_size):
                        time.sleep(0.15)
                else:
                    time.sleep(0.4)
                scr = subprocess.run(["tmux", "-L", sock, "capture-pane", "-p", "-t", "w"], stdout=subprocess.PIPE, text=True).stdout
            res = json.loads(res_file.read_text("utf-8")) if res_file.exists() and res_file.read_text("utf-8").strip() else None
            return scr, res
        finally:
            subprocess.run(["tmux", "-L", sock, "kill-server"], stderr=subprocess.DEVNULL)
            time.sleep(0.25)


checks = []
def check(name, cond, detail=""):
    checks.append(bool(cond))
    print(("PASS" if cond else "FAIL"), name, (f": {detail}" if (not cond and detail) else ""))


# 1. Standard 3 symmetric 4-slot sections (Local 1..4, Colab 1..4, Rental 1..4) + live HPCC 2 batch-eval-01
scr1, _ = run_tmux_case(make_pool(), [], rows=38)
if show:
    print("=== STANDARD 4-SLOT LAYOUT ===")
    for i, ln in enumerate(scr1.splitlines()):
        print(f"{i:02d}| {ln}")
check(
    "1. Three symmetric 4-slot sections (Local 1..4, Colab 1..4, Rental 1..4) with live HPCC 2 SLURM status",
    all(s in scr1 for s in [
        "Local (Custom)", "Local 1", "Local 2", "Local 3", "Local 4",
        "HPCC 1 · RTX 6000 Ada", "HPCC-Ada6000-Worker-TEOrch",
        "HPCC 2 · RTX 6000 Ada", "In use (SLURM)", "batch-eval-01 · running (1h16m)",
        "Colab", "Colab 1", "Colab 2", "Colab 3", "Colab 4",
        "TEGPU · GPU Rentals", "Rental 1", "Rental 2", "Rental 3", "Rental 4",
    ]) and "Colab 5" not in scr1 and "Rental 5" not in scr1 and "Local 5" not in scr1,
    scr1,
)

# 2. BOTTOM-JUMP BUG FIXED: arrow down 11 times to highlight the VERY LAST row (Rental 4) in tall host pane (38 rows)!
scr2, _ = run_tmux_case(make_pool(), ["Down"] * 11, rows=38)
lines2 = scr2.splitlines()
r3_idx = next((i for i, l in enumerate(lines2) if "Rental 3" in l), -1)
r4_idx = next((i for i, l in enumerate(lines2) if "Rental 4" in l), -1)
foot_idx = next((i for i, l in enumerate(lines2) if "Enter   Rent a GPU" in l), -1)
if show:
    print("=== FOCUSED LAST ROW (Rental 4) ===")
    for i, ln in enumerate(lines2):
        print(f"{i:02d}| {ln}")
check(
    f"2. Bottom-jump bug FIXED (Rental 4 stays immediately below Rental 3: r3={r3_idx}, r4={r4_idx}, foot={foot_idx})",
    r3_idx > 0 and r4_idx == r3_idx + 1 and "▸ Rental 4" in lines2[r4_idx] and foot_idx - r4_idx >= 5,
    "\n".join(f"{i:02d}| {l}" for i, l in enumerate(lines2)),
)

# 3. Dynamic 5th-slot expansion when all 4 Colab slots AND 4 Rentals are full!
scr3, _ = run_tmux_case(make_pool(colab_active=4, extra_rentals=4), [], rows=44, wait_for="Rental 5")
check(
    "3. Dynamic 5th slot expansion (Colab 5 + Rental 5 appear when 4 are full)",
    "Colab 5" in scr3 and "Rental 5" in scr3 and "Worker-4 · working" in scr3,
    scr3,
)

# 4. Dynamic Local 5 expansion when all 4 Local (Custom) slots are active!
scr4, _ = run_tmux_case(make_pool(extra_hpcc=1, desktop_active=True), [], rows=44, wait_for="Local 5")
check(
    "4. Dynamic Local 5 expansion when 4/4 Local (Custom) slots are full",
    "Local 5" in scr4 and "CustomJob3 · active" in scr4,
    scr4,
)

# 5. Enter on Local 3 (HPCC 2 external SLURM, index 2) opens safe read-only SLURM dialog
scr5, _ = run_tmux_case(make_pool(), ["Down", "Down", "Enter"], rows=38)
check(
    "5. Enter on Local 3 (HPCC 2 external SLURM) opens safe read-only SLURM dialog",
    "SLURM 33629805" in scr5 and "batch-eval-01" in scr5 and "Launch HPCC 2" not in scr5,
    scr5,
)

# 6. Enter on empty Rental 1 (index 8) strictly returns {"ok": True, "open_provider": "rentals"}
scr6, res6 = run_tmux_case(make_pool(), ["Down"] * 8 + ["Enter"], rows=38)
check(
    f"6. Enter on empty Rental 1 strictly emits open_provider='rentals' (got {res6})",
    res6 == {"ok": True, "open_provider": "rentals"},
    f"res={res6}\n{scr6}",
)

# 7. Digit key '1' still focuses Colab 1 directly
scr7, _ = run_tmux_case(make_pool(), ["1"], rows=38)
check("7. Digit key '1' still focuses Colab 1 directly", "▸ Colab 1" in scr7, scr7)

print(f"FOUR_SLOT_LAYOUT_CHECK {sum(checks)}/{len(checks)} passed")
sys.exit(0 if all(checks) else 1)
