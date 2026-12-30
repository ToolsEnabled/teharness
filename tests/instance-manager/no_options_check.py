"""TE Orch shows no options and starts with --te-orch. usage: no_options_check.py [repo] [--show]"""
import importlib.machinery
import importlib.util
import json
import os
import sys
import tempfile
from pathlib import Path

_pos = [a for a in sys.argv[1:] if not a.startswith("-")]
lane = Path(_pos[0]).resolve() if _pos else Path(__file__).resolve().parents[2]
show = "--show" in sys.argv
base = Path(__file__).with_name("teorch_window_check.py").read_text(encoding="utf-8").split('if __name__ == "__main__":')[0]
ns = {"__name__": "tw", "__file__": str(Path(__file__).with_name("teorch_window_check.py"))}
sys.argv = ["x", str(lane)] + (["--show"] if show else [])
exec(compile(base, "tw", "exec"), ns)
check, Picker, results, to_gpus, result, windows_row = (
    ns[k] for k in ("check", "Picker", "results", "to_gpus", "result", "windows_row")
)
EXE, DESIGN_DIR = ns["EXE"], ns["DESIGN_DIR"]


def choose(p):
    for _ in range(12):
        if "TE Orch sets this GPU up by itself" in p.screen():
            return True
        p.keys("i", pause=0.6)
    return False


for key, name in (("3", "L4"),):
    p = Picker("no options " + name)
    try:
        to_gpus(p)
        p.keys(key, "Enter")
        p.wait("no GPU requested yet", 10)
        before = p.screen()
        check("without TE Orch the options are there", "Model" in before and ("Presets" in before or "Fine-tune" in before), before[-600:])
        check("TE Orch can be chosen", choose(p), p.screen())
        s = p.screen()
        if show:
            print(s)
        left = [x for x in ("M  Model", "Presets", "Fine-tune", "Quant", "VRAM", "Context", "Workers") if x in s]
        check("TE Orch shows no options", not left, str(left) + s)
        p.keys("m", "t", "p", pause=0.4)
        s = p.screen()
        check("option keys open nothing", not [x for x in ("M  Model", "Presets", "Fine-tune") if x in s], s[-900:])
        choose(p)
        p.keys("i", pause=0.7)
        s = p.screen()
        check("I leaves TE Orch and the options come back", "M  Model" in s and "by itself" not in s, s[-600:])
        choose(p)
        p.keys("Enter")
        r = result(p)
        check("Enter starts TE Orch at once", r.get("ok") is True and r.get("teOrch") is True, json.dumps(r)[:300])
    finally:
        p.close()

# Direct start command verification
os.environ["TEGPU_TESOLO_DIR"] = str(DESIGN_DIR)
for p_dir in (str(EXE.parent), str(DESIGN_DIR)):
    if p_dir not in sys.path:
        sys.path.insert(0, p_dir)
ld = importlib.machinery.SourceFileLoader("im_lane", str(EXE))
spec = importlib.util.spec_from_loader("im_lane", ld)
m = importlib.util.module_from_spec(spec)
sys.modules["im_lane"] = m
ld.exec_module(m)
seen = []
m.call_local_colab_manager = lambda a, **k: (seen.append(list(a)), {"ok": False, "error": "check only"})[1]
with tempfile.TemporaryDirectory(prefix="noopt-") as td:
    for t in ("g4", "l4"):
        for te in (True, False):
            seen.clear()
            params = m.preset_params_dict(m.resolve_preset(m.TARGET_BY_ID[t]["default_preset"]), idle_timeout=15, colab_slot="auto")
            params.update(target=t, te_orch=te)
            try:
                m.execute_launch_flow(Path(td), params, cancel_event=None)
            except Exception as e:
                print("   note", type(e).__name__, str(e)[:120])
            la = [a for a in seen if a[:1] == ["launch"]]
            check(f"{t} start {'has' if te else 'has no'} --te-orch", bool(la) and (("--te-orch" in la[0]) == te), str(seen)[:300])

print(f"{sum(results)}/{len(results)} passed")
sys.exit(0 if results and all(results) else 1)
