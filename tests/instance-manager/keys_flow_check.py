"""Lane check: press keys in the real picker loop and read the screen.

Nothing real is touched. The picker runs in its built-in simulation (--test-simulate-race) with a temporary
state folder, and stand-ins for ssh, systemctl, scp and tmux sit first on its PATH; any call to one of them
is recorded and fails this check. Usage: keys_flow_check.py <path to tesolo-instance-manager> [--show]
"""
import json, os, shutil, subprocess, sys, tempfile, time
from pathlib import Path

def resolve_picker_paths(arg: str | None = None) -> tuple[Path, Path]:
    base = Path(arg).resolve() if arg and not arg.startswith("-") else Path(__file__).resolve().parents[2]
    if base.is_file():
        exe = base
    elif (base / "instance-manager/cli/im_picker.py").is_file():
        exe = base / "instance-manager/cli/im_picker.py"
    elif (base / "cli/im_picker.py").is_file():
        exe = base / "cli/im_picker.py"
    else:
        exe = base / "bin/tesolo-instance-manager"
    env_td = os.environ.get("TEGPU_TESOLO_DIR", "").strip()
    candidates = [
        Path(env_td) if env_td else None,
        base / "tesolo",
        base.parent / "staging-tesolo/tesolo",
        base / "current",
        exe.parent,
    ]
    design = next((c for c in candidates if c and (c / "tesolo_design.py").is_file()), exe.parent)
    return exe, design


_pos = [a for a in sys.argv[1:] if not a.startswith("-")]
EXE, DESIGN_DIR = resolve_picker_paths(_pos[0] if _pos else None)
SHOW = "--show" in sys.argv
TMUX = shutil.which("tmux")
results = []


def check(name, ok, detail=""):
    results.append(bool(ok))
    print(("PASS " if ok else "FAIL ") + name + (f"   [{detail}]" if detail and not ok else ""))


class Picker:
    def __init__(self, name, desktop=False, colab=(), inside=True, cols=118, rows=34):
        self.name = name
        self.dir = Path(tempfile.mkdtemp(prefix="imkeys-"))
        self.sock = f"imkeys{os.getpid()}{len(results)}"
        home, hh, fake = self.dir / "home", self.dir / "hh", self.dir / "bin"
        self.rt = hh / "sim-state" / "runtime"
        for folder in (home, self.rt, fake):
            folder.mkdir(parents=True)
        self.calls = self.dir / "calls.log"
        for tool in ("ssh", "systemctl", "scp", "tmux"):
            script = fake / tool
            script.write_text(f"#!/bin/sh\necho \"{tool} $*\" >> '{self.calls}'\nexit 1\n")
            script.chmod(0o755)
        if desktop:
            self.desktop_file.write_text(json.dumps({"active": True, "target": "desktop", "instance_slots": 2, "slots": 4,
                                                     "ctx": 65536, "simulated": True}))
        for n in colab:
            self.colab_file(n).write_text(json.dumps({
                "slot": n, "allocation_id": f"alloc{n:02d}", "port": 19109 + n, "active": True, "healthy": True,
                "allocated_only": False, "target": "t4", "gpu": "T4 (Simulated)", "session_name": f"sim-t4-s{n}",
                "simulated": True, "instance_slots": 2}))
        # Fully isolated empty HOME: relies strictly on bundled picker, sibling preset_catalog, and TEGPU_TESOLO_DIR.
        env = {"HOME": str(home), "PATH": f"{fake}:{os.environ.get('PATH', '/usr/bin:/bin')}",
               "TERM": "xterm-256color", "COLORTERM": "truecolor", "PYTHONDONTWRITEBYTECODE": "1",
               "TEGPU_ROOT": str(EXE.parents[1]), "TEGPU_TESOLO_DIR": str(DESIGN_DIR),
               "PYTHONPATH": f"{EXE.parent}{os.pathsep}{DESIGN_DIR}",
               "TE_STANDALONE_IM": "1", "TEGPU_NATIVE_DISPATCH": "1", "LANG": os.environ.get("LANG", "C.UTF-8")}
        if inside:
            env.update(TE_IM_FOR_TEHARNESS="1", TESOLO_TUI_THEME="dark", TESOLO_TUI_LIGHT="0")
        self.result = self.dir / "result.json"
        command = ["env", "-i", *[f"{k}={v}" for k, v in env.items()], sys.executable, "-B", str(EXE), "--tesolo-home", str(hh),
                   "--action", "popup", "--test-simulate-race", "--result-file", str(self.result)]
        # A pane that ends stays readable, so a crash shows its message instead of an empty screen.
        conf = self.dir / "tmux.conf"
        conf.write_text("set -g status off\nset -g remain-on-exit on\n")
        self.tmux("-f", str(conf), "new-session", "-d", "-s", "w", "-x", str(cols), "-y", str(rows), *command)

    @property
    def desktop_file(self):
        return self.rt / "desktop-slot-0.json"

    def colab_file(self, n):
        return self.rt / f"colab-slot-{n}.json"

    def tmux(self, *args):
        return subprocess.run([TMUX, "-L", self.sock, *args], capture_output=True, text=True, timeout=15).stdout

    def screen(self):
        return self.tmux("capture-pane", "-t", "w", "-p")

    def wait(self, needle, timeout=12.0, gone=False):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            if (needle in self.screen()) != gone:
                return True
            time.sleep(0.25)
        return False

    def keys(self, *keys, pause=0.45):
        for key in keys:
            if len(key) == 1:
                self.tmux("send-keys", "-t", "w", "-l", key)
            else:
                self.tmux("send-keys", "-t", "w", key)
            time.sleep(pause)

    def show(self, title):
        if SHOW:
            print(f"----- {self.name}: {title}")
            print("\n".join("|" + line for line in self.screen().split("\n") if line.strip()))

    def close(self):
        self.tmux("kill-server")
        # The picker writes its result as it ends; wait for that before the folder goes, then drop the socket file.
        time.sleep(1.0)
        Path(f"/tmp/tmux-{os.getuid()}/{self.sock}").unlink(missing_ok=True)
        called = self.calls.read_text() if self.calls.exists() else ""
        check(f"{self.name}: no real ssh, systemctl, scp or tmux command was run", called == "", called[:200])
        shutil.rmtree(self.dir, ignore_errors=True)


def _ensure_gpu_list(p, empty_slot="1"):
    end = time.monotonic() + 12
    while time.monotonic() < end:
        s = p.screen()
        if "Choose a GPU" in s:
            return True
        if "Compute slots" in s:
            p.keys(empty_slot, "Enter")
            return p.wait("Choose a GPU", 12)
        time.sleep(0.2)
    return False


def scenario_desktop_only():
    p = Picker("desktop only", desktop=True)
    try:
        check("first screen opens", _ensure_gpu_list(p, "1"), p.screen()[-400:])
        p.wait("X  Stop", 6)
        p.show("first screen")
        s = p.screen()
        check("Desktop row offers X only while it runs", "X  Stop" in s and "S  Stop" not in s)
        check("inside TEHarness the way out is Close and New window is not offered", "Esc  Close" in s and "New window" not in s)
        p.keys("x")
        check("X opens Reset and recovery and asks", p.wait("Press X again to stop Desktop"), p.screen()[-600:])
        p.show("after X")
        check("X alone stops nothing", p.desktop_file.exists())
        check("the confirm button names X", "X   Confirm" in p.screen())
        p.keys("Escape")
        check("Esc cancels and returns to the GPUs", p.wait("Choose a GPU") and p.desktop_file.exists())
        p.keys("x", "3")
        check("a different key does not confirm", p.wait("Press 3 again to stop Desktop") and p.desktop_file.exists())
        p.keys("Down")
        check("moving away cancels the question", p.wait("again to", 5, gone=True) and p.desktop_file.exists())
        p.keys("Escape")
        p.wait("Choose a GPU")
        p.keys("x", "x")
        check("X twice stops the Desktop (simulated)", p.wait("Desktop stopped") and not p.desktop_file.exists(), p.screen()[-500:])
        p.wait("X  Stop", 8, gone=True)
        p.keys("x")
        check("X with the Desktop off says so and stays", p.wait("Desktop is not running.") and "Choose a GPU" in p.screen())
        p.keys("s")
        check("S with no Colab GPU says so and stays", p.wait("No Colab GPU is running here") and "Choose a GPU" in p.screen())
        p.keys("r")
        check("R opens Reset and recovery", p.wait("Reset and recovery"))
        p.show("reset, nothing running")
        s = p.screen()
        check("with nothing on Colab its row says so", "[4]  Stop Colab" in s and "no Colab GPU is running here" in s and "[0]  Stop everything" in s)
        p.keys("4")
        check("a row with nothing to stop is not armed", "again to" not in p.screen())
        p.keys("Escape")
        check("back on the first screen", p.wait("Choose a GPU"))
        p.keys("?")
        check("? lists keys in groups", p.wait("Keyboard shortcuts") and "Stop and reset" in p.screen() and "Accounts and rentals" in p.screen())
        p.show("keys")
        s = p.screen()
        check("the list has no key that does nothing inside TEHarness", "Open a new GPU window" not in s and "Cycle light" not in s)
        p.keys("x")
        check("a key pressed on the list only closes it", p.wait("Choose a GPU") and "again to" not in p.screen()
              and "[3]  Stop Desktop" not in p.screen() and p.desktop_file.exists() is False)
        p.keys("Escape")
        if p.wait("Compute slots", 2.0):
            p.keys("Escape")
        time.sleep(1.2)
        check("Esc on the first screen closes the picker with a cancelled result",
              p.result.exists() and json.loads(p.result.read_text()).get("cancelled") is True)
    finally:
        p.close()


def scenario_three_colab():
    p = Picker("three Colab GPUs", desktop=True, colab=(1, 3, 6))
    try:
        check("first screen opens with Colab GPUs", _ensure_gpu_list(p, "2") and p.wait("S  Stop", 8), p.screen()[-400:])
        p.show("first screen")
        s = p.screen()
        check("every running Colab GPU is on the Colab row", all(f"Colab {n}  T4" in s for n in (1, 3, 6)) and ("5 more can start" in s or "5 of 8 slots open" in s), s[:900])
        p.keys("s")
        check("S with several Colab GPUs asks which one", p.wait("Choose which Colab GPU to stop"), p.screen()[-600:])
        p.show("after S")
        s = p.screen()
        check("rows are numbered as shown", all(row in s for row in ("[3]  Stop Desktop", "[4]  Stop Colab 1", "[5]  Stop Colab 3",
                                                                     "[6]  Stop Colab 6", "[0]  Stop everything")), s)
        p.keys("6")
        check("6 asks about Colab 6", p.wait("Press 6 again to stop Colab 6") and p.colab_file(6).exists())
        p.keys("5")
        check("another row's key asks about that row instead", p.wait("Press 5 again to stop Colab 3")
              and p.colab_file(6).exists() and p.colab_file(3).exists())
        p.keys("5")
        check("5 twice stops only Colab 3 (simulated; a slot past the old two)", p.wait("Stopped Colab 3")
              and not p.colab_file(3).exists() and p.colab_file(1).exists() and p.colab_file(6).exists() and p.desktop_file.exists(),
              p.screen()[-500:])
        p.wait("Choose a GPU")
        p.keys("r")
        p.wait("Reset and recovery")
        p.keys("Down", "Down", "Down", "Down", pause=0.3)
        p.keys("Enter")
        check("Enter on a row asks with Enter", p.wait("Press Enter again to stop Colab 6") and "Enter   Confirm" in p.screen(), p.screen()[-600:])
        p.keys("Enter")
        check("Enter twice stops Colab 6 (simulated)", p.wait("Stopped Colab 6") and not p.colab_file(6).exists() and p.colab_file(1).exists())
        p.wait("Choose a GPU")
        p.keys("s")
        check("S with one Colab GPU asks about it", p.wait("Press S again to stop Colab 1") and p.colab_file(1).exists(), p.screen()[-600:])
        p.keys("x")
        check("X after S asks about the Desktop and stops nothing", p.wait("Press X again to stop Desktop")
              and p.colab_file(1).exists() and p.desktop_file.exists())
        p.keys("Escape")
        p.wait("Choose a GPU")
        p.keys("r", "0")
        check("0 asks before stopping everything", p.wait("Press 0 again to stop every GPU") and p.colab_file(1).exists())
        p.show("stop everything asked")
        p.keys("Escape")
        p.wait("Choose a GPU")
        p.keys("s", "s")
        check("S twice stops Colab 1 (simulated)", p.wait("Stopped Colab 1") and not p.colab_file(1).exists() and p.desktop_file.exists())
        p.wait("Choose a GPU")
        p.keys("r", "0", "0")
        check("0 twice stops everything (simulated)", p.wait("X  Stop", 12, gone=True) and not p.desktop_file.exists(), p.screen()[-500:])
    finally:
        p.close()


def scenario_setup():
    p = Picker("setup keys", desktop=False)
    try:
        check("first screen opens", _ensure_gpu_list(p, "1"))
        p.keys("2", "Enter")
        check("Enter on a cloud GPU opens Setup without starting it", p.wait("Back to GPUs", 12), p.screen()[-700:])
        p.show("setup")
        s = p.screen()
        check("Setup names the Colab account and its key in the heading",
              any("Selected Colab" in line and "C  Account" in line for line in s.split("\n")), s[:500])
        p.keys("c")
        check("C opens the Colab account screen", p.wait("Colab account", 8) and "Esc  Back" in p.screen(), p.screen()[-600:])
        check("the account screen uses the same words as the rest", p.wait("No Colab runtime is active on", 6)
              and "VM" not in p.screen() and "external" not in p.screen().lower(), p.screen()[-700:])
        p.show("after C")
        p.keys("Escape")
        check("Esc returns to Setup", p.wait("Back to GPUs", 8))
        p.keys("e")
        time.sleep(0.8)
        s = p.screen()
        check("E stays in Setup (jumps to the limits)", "Back to GPUs" in s and "Reset and recovery" not in s)
        p.show("after E")
        p.keys("x")
        check("X in Setup with the Desktop off says so and stays", p.wait("Desktop is not running.") and "Back to GPUs" in p.screen())
        p.keys("?")
        check("? in Setup lists its groups", p.wait("Keyboard shortcuts") and all(g in p.screen() for g in ("Model and windows", "Limits", "Fine-tune")))
        p.show("setup keys")
        s = p.screen()
        check("Setup list: C is the account, E the limits, no window keys inside TEHarness",
              "Switch Colab account" in s and "Jump to the limits" in s and "Warm without opening chat" not in s and "Open a new GPU window" not in s)
        p.keys("Escape")
        p.wait("Back to GPUs")
        p.keys("r")
        check("R in Setup opens Reset and recovery", p.wait("Reset and recovery"))
        p.keys("Escape")
        check("Esc returns to Setup from Reset", p.wait("Back to GPUs"))
        p.keys("Escape")
        check("Esc in Setup goes back to the GPUs", p.wait("Choose a GPU"))
        check("nothing was started", not list(p.rt.glob("colab-slot-*.json")) and not p.desktop_file.exists())
    finally:
        p.close()


def scenario_own_window():
    p = Picker("own window", desktop=True, inside=False)
    try:
        check("first screen opens in its own window", _ensure_gpu_list(p, "1") and p.wait("X  Stop", 8))
        p.show("first screen")
        s = p.screen()
        check("on its own the way out is Quit and New window is offered", "Esc  Quit" in s and "N  New window" in s and "Theme" in s)
        p.keys("?")
        check("its key list has the window keys", p.wait("Keyboard shortcuts") and "Open a new GPU window" in p.screen() and "Cycle light" in p.screen())
        p.keys("Escape")
        p.wait("Choose a GPU")
        p.keys("x")
        check("X asks first here too", p.wait("Press X again to stop Desktop") and p.desktop_file.exists())
        p.keys("Escape")
    finally:
        p.close()


if __name__ == "__main__":
    ONLY = next((arg.split("=", 1)[1] for arg in sys.argv if arg.startswith("--only=")), "")
    for scenario in (scenario_desktop_only, scenario_three_colab, scenario_setup, scenario_own_window):
        if ONLY and ONLY not in scenario.__name__:
            continue
        try:
            scenario()
        except Exception as error:  # a crashed scenario is a failed check, and the others still run
            check(f"{scenario.__name__} ran to the end", False, repr(error))
    print("RESULT", "ok" if results and all(results) else "FAILED", f"{sum(results)}/{len(results)}")
    sys.exit(0 if results and all(results) else 1)
