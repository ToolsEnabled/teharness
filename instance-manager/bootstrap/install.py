"""Install a local ToolsEnabled package, verify it, or restore the previous launchers."""
from __future__ import annotations

import argparse
try:
    import fcntl
except ImportError:
    fcntl = None  # type: ignore[assignment]
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import subprocess
import sys
import tempfile
import zipfile


RUNTIME = (
    "bootstrap/install.sh", "bootstrap/install.py",
    "cli/te-instance-manager", "cli/im_picker.py", "cli/preset_catalog.py", "cli/im_bindings.py", "cli/im_prefill.py", "cli/tegpu_terminal.py",
    "cli/tegpu_launcher.py", "cli/tegpu_presets.py", "cli/tegpu_hpcc.py", "cli/tegpu_vast.py", "cli/tegpu_cloud.py", "cli/tegpu_guard.py", "cli/tegpu_job.py", "cli/tegpu_managed.py", "cli/tegpu_nebius.py",
    "cli/tegpu_picker.py", "cli/tegpu_rent.py", "cli/tegpu_host.py",
    "server/tegpu_server.py", "server/vendors/__init__.py", "server/vendors/colab.py",
    "server/vendors/readiness.py", "server/vendors/simulator.py",
    "catalog/gpus.json", "config/business.json",
)
PROGRAMS = {"bootstrap/install.sh", "cli/te-instance-manager", "cli/im_picker.py"}
COMMANDS = {"te-instance-manager":"te-instance-manager", "instance-manager":"te-instance-manager",
            }
DIRECTORIES = ("cli", "server", "catalog", "config")


def contents(root):
    """Only listed application files can enter a release."""
    payload = {}
    for name in RUNTIME:
        path = root/name
        if path.is_symlink() or not path.is_file() or path.resolve() != root.resolve()/name:
            raise ValueError("Missing or indirect package file " + name)
        payload[name] = path.read_bytes()
        if name.endswith(".py") or name == "cli/te-instance-manager":
            compile(payload[name], name, "exec", dont_inherit=True)
    cfg = json.loads(payload["config/business.json"])
    if not isinstance(cfg,dict) or cfg.get("api_token"):
        raise ValueError("The packaged configuration must use an empty API token.")
    if not isinstance(json.loads(payload["catalog/gpus.json"]).get("gpus"), list):
        raise ValueError("Invalid GPU catalog.")
    return payload


def identity(payload):
    hashes = {key: hashlib.sha256(data).hexdigest() for key,data in payload.items()}
    return hashlib.sha256(json.dumps(hashes, sort_keys=True).encode()).hexdigest()


def smoke(root):
    """Exercise only offline parser and executable discovery routes in an empty home."""
    manager = root/"cli/te-instance-manager"
    picker = root/"cli/im_picker.py"
    with tempfile.TemporaryDirectory() as home:
        env = dict(HOME=home, PATH=str(root/"cli")+os.pathsep+os.defpath, TERM="dumb", LANG="C.UTF-8",
                   TEGPU_ROOT=str(root), PYTHONDONTWRITEBYTECODE="1")
        def run(script, *args):
            result = subprocess.run([sys.executable, "-EsSB", str(script), *args], env=env, cwd=home,
                                    stdin=subprocess.DEVNULL, capture_output=True, timeout=15, text=True)
            if result.returncode:
                raise ValueError(f"Offline check failed for {script.name} {' '.join(args)}.")
            return result.stdout

        choices = json.loads(run(manager, "launch", "--json"))["choices"]
        if not {"solo", "harness", "api"} <= {row["app"] for row in choices}:
            raise ValueError("The Instance Manager launcher choices are incomplete.")
        run(manager, "--help")
        if "--model" not in run(manager, "rent", "--help"):
            raise ValueError("The rental command could not load its model selector.")
        run(picker, "--help")


def verify(root, expected, *, launch=True):
    if root.is_symlink() or identity(contents(root)) != expected:
        raise ValueError("Installed release differs from its recorded SHA-256.")
    if not all(os.access(root/name,os.X_OK) for name in PROGRAMS):
        raise ValueError("Installed entry point is not executable.")
    state = root/"state"
    if not state.is_symlink() or os.readlink(state) != "../../state":
        raise ValueError("The release state directory changed.")
    if launch:
        smoke(root)


def stage(dest, payload):
    version = identity(payload)
    releases = dest/"releases"
    if releases.is_symlink():
        raise ValueError("Choose a local release directory.")
    releases.mkdir(exist_ok=True)
    target = releases/version
    if not target.exists() and not target.is_symlink():
        copy = Path(tempfile.mkdtemp(dir=releases, prefix=".prepare-"))
        for name,data in payload.items():
            path = copy/name
            path.parent.mkdir(parents=True,exist_ok=True)
            with path.open("xb") as out:
                out.write(data)
                os.fchmod(out.fileno(),0o700 if name in PROGRAMS else 0o600)
        # The server sees the same state across upgrades and rollbacks.
        (copy/"state").symlink_to("../../state")
        verify(copy,version)
        copy.rename(target)
    else:
        verify(target,version)
    return "releases/"+version


def link_value(path):
    if path.is_symlink():
        return os.readlink(path)
    return False if path.exists() else None


def replace_link(path, old, new):
    if link_value(path) != old or old is False or new is False:
        raise ValueError(f"Preserved a changed launch path at {path}.")
    if new is None:
        # Rollback removes only an exact symlink created by this installer.
        path.unlink()
    elif old is None:
        path.symlink_to(new)
    else:
        temp = path.with_name(".tegpu-switch-"+secrets.token_hex(8))
        temp.symlink_to(new)
        os.replace(temp, path)


class Install:
    """Record just owned symlinks. Unrelated wrappers, user settings and data are never copied."""

    def __init__(self, dest, bindir):
        self.dest, self.bindir = dest, bindir
        self.paths = {"current":dest/"current", **{name:dest/name for name in DIRECTORIES},
                      **{name:bindir/name for name in COMMANDS}}
        self.record = dest/".installer.json"
        if self.record.is_symlink():
            raise ValueError("Unexpected installer receipt link.")
        self.state = (json.loads(self.record.read_text()) if self.record.exists()
                      else {"bin":str(bindir), "history":[]})
        if self.state["bin"] != str(bindir):
            raise ValueError(f"Use the original TEGPU_BINDIR for this installation ({self.state['bin']}).")
        if self.state.get("pending"):
            self.recover()

    def save(self):
        path = self.record.with_name(".receipt-"+secrets.token_hex(8))
        with path.open("x") as stream:
            json.dump(self.state,stream,sort_keys=True)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(path,self.record)

    def recover(self):
        for key, old, new in reversed(self.state["pending"]):
            path = self.paths[key]
            if link_value(path) == new:
                replace_link(path, new, old)
        del self.state["pending"]
        self.save()

    def current(self):
        value = link_value(self.paths["current"])
        if value is not None and (not value or not re.fullmatch(r"releases/[a-f0-9]{64}", value)):
            raise ValueError("An unrelated current path exists. Choose a different TEGPU_DEST.")
        return value

    def check(self, *, launch=True):
        active = self.current()
        if not active:
            raise ValueError("No active release.")
        verify(self.dest/active, active.split("/")[1], launch=launch)
        for key in COMMANDS:
            path = self.paths[key]
            if link_value(path) is None:
                raise ValueError(f"Missing command {path}. Run the installer again.")
        print("Verified", self.dest/active)

    def install(self, source):
        before = self.current()
        if before:
            verify(self.dest/before,before.split("/")[1],launch=False)
        active = stage(self.dest,contents(source))
        (self.dest/"state").mkdir(exist_ok=True)
        self.bindir.mkdir(parents=True,exist_ok=True)
        changes = [("current",before,active)] if before != active else []
        for name in DIRECTORIES:
            if link_value(self.paths[name]) is None:
                changes.append((name,None,"current/"+name))
        for name, entry in COMMANDS.items():
            value = link_value(self.paths[name])
            target = str(self.dest/"current"/"cli"/entry)
            if value == target:
                continue
            legacy = (entry=="te-instance-manager" and value == str(self.dest/"cli"/entry)
                      and not (self.dest/"cli").is_symlink()
                      and (self.dest/"cli"/entry).is_file()
                      and not (self.dest/"cli"/entry).is_symlink()
                      and (self.dest/"cli/tegpu_nebius.py").is_file()
                      and (self.dest/"server/tegpu_server.py").is_file()
                      and b"ToolsEnabled Instance Manager" in (self.dest/"cli"/entry).read_bytes()[:512])
            if value is None or legacy:
                changes.append((name,value,target))
            else:
                print("Keeping existing command",self.paths[name])
        if changes:
            self.apply(changes)
        else:
            self.check(launch=False)
        print("Instance Manager",self.dest/"current/cli/te-instance-manager")
        if str(self.bindir) not in os.get_exec_path():
            print("To add these commands to this shell, run")
            print(shell_path(self.bindir))

    def rollback(self):
        if not self.state["history"]:
            raise ValueError("No earlier installation to restore.")
        changes = []
        for k,before,after in reversed(self.state["history"][-1]):
            if k != "current" and link_value(self.paths[k]) != after:
                print("Keeping a subsequent change at",self.paths[k])
                continue
            changes.append((k,after,before))
        for key, old, new in changes:
            if key == "current" and new:
                if not re.fullmatch(r"releases/[a-f0-9]{64}",new):
                    raise ValueError("Invalid rollback receipt.")
                verify(self.dest/new,new.split("/")[1])
        self.apply(changes, rollback=True)
        print("Restored previous launchers. Installed releases and user data were retained.")

    def apply(self, changes, rollback=False):
        for key,old,new in changes:
            if link_value(self.paths[key]) != old:
                raise ValueError(f"Preserved a changed launch path at {self.paths[key]}.")
        pending = self.state = {**self.state, "pending":changes}
        self.save()
        try:
            for key,old,new in changes:
                replace_link(self.paths[key],old,new)
            if not rollback:
                self.check(launch=False)
            if not all(link_value(self.paths[key]) == new for key,old,new in changes):
                raise ValueError("A launch path changed during activation.")
            history = self.state["history"]
            self.state = {"bin":str(self.bindir), "history":history[:-1] if rollback else [*history,changes]}
            self.save()
        except BaseException:
            self.state = pending
            self.recover()
            raise


def shell_path(bindir):
    return 'export PATH='+shlex.quote(str(bindir))+':"$PATH"'


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group()
    action.add_argument("--verify-source",action="store_true",help="Check package files and run offline discovery")
    action.add_argument("--check",action="store_true",help="Check installed files and commands")
    action.add_argument("--rollback",action="store_true",help="Restore the previous launchers")
    action.add_argument("--env",action="store_true",help="Print the PATH line for this shell")
    args = parser.parse_args()
    if sys.version_info < (3,10) or sys.platform not in ("linux","darwin"):
        parser.error("Use Python 3.10 or later on Linux or macOS.")
    source = Path(os.environ.get("TEGPU_SOURCE") or Path(__file__).resolve().parents[1]).resolve()
    dest = Path(os.environ.get("TEGPU_DEST") or Path.home()/".local/share/tegpu").resolve()
    bindir = Path(os.environ.get("TEGPU_BINDIR") or Path.home()/".local/bin").resolve()
    try:
        if args.env:
            print(shell_path(bindir))
            return
        if args.verify_source:
            version = identity(contents(source))
            smoke(source)
            print("Verified source",version)
            return
        if not args.check and not args.rollback:
            dest.mkdir(parents=True,exist_ok=True)
        fd = os.open(dest/".install.lock",os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW,0o600)
        with os.fdopen(fd,"r+") as lock:
            (fcntl.flock if fcntl else (lambda *a, **k: None))(lock,getattr(fcntl, 'LOCK_EX', 2))
            install = Install(dest,bindir)
            if args.check:
                install.check()
            elif args.rollback:
                install.rollback()
            else:
                install.install(source)
    except (OSError, SyntaxError, ValueError, KeyError, TypeError, zipfile.BadZipFile, subprocess.SubprocessError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
