"""TE Orch in the Windows row, checked in the picker's own simulation. usage: teorch_window_check.py [repo] [--show]"""
import json
import sys
import time
from pathlib import Path

_pos = [a for a in sys.argv[1:] if not a.startswith("-")]
lane = Path(_pos[0]).resolve() if _pos else Path(__file__).resolve().parents[2]
show = "--show" in sys.argv
src = Path(__file__).with_name("keys_flow_check.py").read_text(encoding="utf-8").split("def scenario_desktop_only")[0]
sys.argv = ["x", str(lane)] + (["--show"] if show else [])
ns = {"__name__": "kf", "__file__": str(Path(__file__).with_name("keys_flow_check.py"))}
exec(compile(src, "kf", "exec"), ns)
check, Picker, results = ns["check"], ns["Picker"], ns["results"]
EXE, DESIGN_DIR = ns["EXE"], ns["DESIGN_DIR"]


def to_gpus(p):
    end = time.monotonic() + 10
    while time.monotonic() < end:
        s = p.screen()
        if "Choose a GPU" in s:
            return True
        if "Compute slots" in s:
            p.keys("1", "Enter")
            return p.wait("A100", 8)
        time.sleep(0.2)
    return False


def windows_row(s):
    return next((l for l in s.splitlines() if "Windows" in l), "")


def result(p, t=30):
    end = time.monotonic() + t
    while time.monotonic() < end:
        if p.result.exists() and p.result.stat().st_size:
            return json.loads(p.result.read_text(encoding="utf-8"))
        time.sleep(0.3)
    return {}


def s_inside():
    p = Picker("inside TEHarness")
    try:
        check("GPU list opens", to_gpus(p), p.screen()[-400:])
        p.keys("3", "Enter")
        ok = p.wait("no GPU requested yet", 10)
        s = p.screen()
        p.show("L4 setup")
        check("L4 setup opens", ok, s)
        check("Windows row offers TE Orch", "TE Orch" in windows_row(s), windows_row(s))
        for _ in range(12):
            if "TE Orch · whole GPU" in p.screen():
                break
            p.keys("i", pause=0.6)
        s = p.screen()
        p.show("TE Orch chosen")
        check("I reaches TE Orch, one window with the whole GPU", "TE Orch · whole GPU" in s, windows_row(s))
        p.keys("i", pause=0.6)
        s = p.screen()
        check("I again leaves TE Orch for a window count", "TE Orch · whole GPU" not in s, windows_row(s))
        for _ in range(12):
            if "TE Orch · whole GPU" in p.screen():
                break
            p.keys("i", pause=0.6)
        p.keys("Enter")
        r = result(p)
        p.show("after start")
        check(
            "the simulated start reports TE Orch with one window",
            r.get("ok") is True and r.get("teOrch") is True and int((r.get("instance") or r).get("instance_slots") or 0) in (0, 1),
            json.dumps(r)[:400],
        )
    finally:
        p.close()


def s_numbers():
    p = Picker("numbers only")
    try:
        to_gpus(p)
        p.keys("3", "Enter")
        p.wait("no GPU requested yet", 10)
        p.keys("Enter")
        r = result(p)
        p.show("plain start")
        check("a plain start carries no TE Orch", r.get("ok") is True and "teOrch" not in r, json.dumps(r)[:300])
    finally:
        p.close()


def s_outside():
    p = Picker("standalone", inside=False)
    try:
        to_gpus(p)
        p.keys("3", "Enter")
        p.wait("no GPU requested yet", 10)
        s = p.screen()
        p.show("standalone setup")
        check("outside TEHarness the Windows row has no TE Orch", "Windows" in s and "TE Orch" not in s, windows_row(s))
    finally:
        p.close()


if __name__ == "__main__":
    for f in (s_inside, s_numbers, s_outside):
        try:
            f()
        except Exception as e:
            check(f.__name__ + " ran", False, repr(e))
    print(f"{sum(results)}/{len(results)} passed")
    sys.exit(0 if results and all(results) else 1)
