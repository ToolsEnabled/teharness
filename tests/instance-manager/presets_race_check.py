"""Simulated checks for presets, race setup and Colab refusal retry. usage: presets_race_check.py [repo] [--show]"""
import json
import os
import sys
import tempfile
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
ORIG_EXE = ns["EXE"]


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


def started(p):
    return list(p.rt.glob("colab-slot-*.json"))


def wait_started(p, t=25):
    end = time.monotonic() + t
    while time.monotonic() < end:
        if started(p) or (p.result.exists() and p.result.stat().st_size):
            return True
        time.sleep(0.3)
    return False


def pick_race(p):
    to_gpus(p)
    p.keys("5", " ", "6", " ", "Enter")


def s_presets():
    p = Picker("presets")
    try:
        check("GPU list opens", to_gpus(p), p.screen()[-500:])
        p.keys("3", "Enter")
        ok = p.wait("no GPU requested yet", 10)
        s = p.screen()
        p.show("L4 setup")
        check("L4 setup opens before any GPU is requested", ok and not started(p), s)
        check("setup lists presets", "P  Presets" in s and "[1]" in s, s)
        p.keys("m", pause=0.8)
        s = p.screen()
        p.show("second model")
        check("another model lists its own presets", "P  Presets" in s, s)
        a = p.screen()
        p.keys("2", pause=0.8)
        b = p.screen()
        p.show("preset 2")
        check("2 picks the second preset", b.count("●") >= 1 and "Selected" in b and a != b, b)
        p.keys("p", pause=0.8)
        check("P goes to the next preset", p.screen() != b and "Selected" in p.screen())
        p.keys("e", pause=0.6)
        p.keys("Right", pause=0.8)
        check("settings stay editable after a preset", "Fine-tune" in p.screen())
        p.keys("Enter")
        check("Enter then starts the GPU (simulated)", p.wait("", 0.5) and wait_started(p), p.screen())
    finally:
        p.close()


def s_race():
    p = Picker("race setup")
    try:
        pick_race(p)
        ok = p.wait("Race 1 of 2", 6)
        p.show("race 1")
        check("race opens setup for its first GPU, nothing requested", ok and not started(p), p.screen())
        check("race setup lists presets", "P  Presets" in p.screen())
        p.keys("Enter")
        check("then the second GPU", p.wait("Race 2 of 2", 6) and "Start race" in p.screen() and not started(p), p.screen())
        p.show("race 2")
        p.keys("Escape")
        check("Esc goes back to the first", p.wait("Race 1 of 2", 6))
        p.keys("Enter")
        p.wait("Race 2 of 2", 6)
        p.keys("Enter")
        check("Enter on the last one starts the race; the winner starts with its setup", wait_started(p, 40), p.screen())
        time.sleep(2)
        p.show("after race")
        f = p.result
        end = time.monotonic() + 20
        while time.monotonic() < end and not (f.exists() and f.stat().st_size):
            time.sleep(0.3)
        r = json.loads(f.read_text(encoding="utf-8")) if f.exists() and f.stat().st_size else {}
        check("the picker finished with a running GPU, no second setup screen", r.get("ok") is True, json.dumps(r)[:300] + p.screen())
    finally:
        p.close()


def s_refused():
    with tempfile.TemporaryDirectory(prefix="im412-") as td:
        wrapper = Path(td) / "manager_412.py"
        wrapper.write_text(
            "#!/usr/bin/env python3\n"
            "import importlib.machinery, importlib.util, os, sys\n"
            "from pathlib import Path\n"
            f"src = Path({str(ORIG_EXE)!r})\n"
            "sys.path.insert(0, str(src.parent))\n"
            "ld = importlib.machinery.SourceFileLoader('im_412_mod', str(src))\n"
            "spec = importlib.util.spec_from_loader('im_412_mod', ld)\n"
            "m = importlib.util.module_from_spec(spec)\n"
            "sys.modules['im_412_mod'] = m\n"
            "ld.exec_module(m)\n"
            "m.LIMIT_RETRY_SECONDS = 3\n"
            "_orig_race = m.execute_race_flow\n"
            "def _wrapped_race(hh, *a, **kw):\n"
            "    log = Path(hh) / 'race-calls.log'\n"
            "    count = len(log.read_text().splitlines()) if log.exists() else 0\n"
            "    with log.open('a') as f: f.write(f'call-{count+1}\\n')\n"
            "    if count < 3:\n"
            "        return {'ok': False, 'code': 'COLAB_TOO_MANY_ASSIGNMENTS', 'profile': 'primary', 'error': '412 Precondition Failed'}\n"
            "    return _orig_race(hh, *a, **kw)\n"
            "m.execute_race_flow = _wrapped_race\n"
            "raise SystemExit(m.main())\n",
            encoding="utf-8",
        )
        wrapper.chmod(0o755)
        ns["EXE"] = wrapper
        p = Picker("refused", colab=(1,))
        log = p.dir / "hh/race-calls.log"
        try:
            end = time.monotonic() + 8
            while time.monotonic() < end and "Compute slots" not in p.screen() and "Choose a GPU" not in p.screen():
                time.sleep(0.2)
            if "Compute slots" in p.screen():
                p.keys("2", "Enter")
                p.wait("A100", 8)
                p.keys("5", " ", "6", " ", "Enter")
            else:
                p.keys("5", " ", "6", " ", "Enter")
            p.wait("Race 1 of 2", 6)
            p.keys("Enter")
            p.wait("Race 2 of 2", 6)
            p.keys("Enter")
            ok = p.wait("Refused 1x", 10)
            s = " ".join(p.screen().split())
            p.show("refused")
            check("a refusal is waited out in plain words", ok and "Google is not giving the primary account another GPU yet" in s and "POST" not in s, s)
            check("it names the GPU already running", "running: T4 in Colab 1" in s, s)
            p.keys("Escape")
            check("Esc stops waiting", p.wait("Refused", 6, gone=True), p.screen())
            n = len(log.read_text().split())
            time.sleep(4)
            check("nothing is requested after Esc", len(log.read_text().split()) == n)
            p.show("after Esc")
            p.keys("Enter")
            check("Enter opens the race setup again", p.wait("Race 1 of 2", 6), p.screen())
            p.keys("Enter")
            p.wait("Race 2 of 2", 6)
            p.keys("Enter")
            f = p.result
            end = time.monotonic() + 45
            while time.monotonic() < end and not (f.exists() and f.stat().st_size):
                time.sleep(0.3)
            r = json.loads(f.read_text(encoding="utf-8")) if f.exists() and f.stat().st_size else {}
            check("it keeps trying by itself and starts the GPU once Google allows it", r.get("ok") is True and len(log.read_text().split()) >= 4, json.dumps(r)[:200] + log.read_text())
        finally:
            ns["EXE"] = ORIG_EXE
            p.close()


if __name__ == "__main__":
    name = os.environ.get("ONLY")
    for f in (s_presets, s_race, s_refused):
        if name and f.__name__ != name:
            continue
        try:
            f()
        except Exception as e:
            check(f.__name__ + " ran to the end", False, repr(e))
    print("RESULT", f"{sum(results)}/{len(results)}")
    sys.exit(0 if results and all(results) else 1)
