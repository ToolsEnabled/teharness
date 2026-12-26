"""instance-manager cloud: start, renew, list and stop cloud CPU machines under a lease.

The controller that holds the sign-in, the credit record and the lease sweep is configured per computer in
~/.config/tegpu/cloud-machines.json:
  {"controller": ["/path/to/controller"], "ssh": null, "machines": {"name": {"account": "", "project": "", "zone": ""}}}
"ssh" names a host when the controller runs on another computer."""
from __future__ import annotations

import argparse
import json
import os
import shlex
import subprocess
from pathlib import Path

CONFIG = Path(os.environ.get("TEGPU_CLOUD_CONFIG") or Path.home() / ".config/tegpu/cloud-machines.json")


def load() -> dict:
    try:
        cfg = json.loads(CONFIG.read_text())
    except FileNotFoundError:
        raise ValueError(f"No cloud machines are set up on this computer ({CONFIG}).") from None
    ctl = cfg.get("controller")
    if not isinstance(ctl, list) or not ctl or not all(isinstance(x, str) and x for x in ctl):
        raise ValueError(f"{CONFIG}: controller must be a command list.")
    return cfg


def call(cfg: dict, args: list[str], timeout: int = 600) -> dict:
    cmd = [*cfg["controller"], *args]
    if cfg.get("ssh"):
        cmd = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "--", cfg["ssh"], shlex.join(cmd)]
    try:
        done = subprocess.run(cmd, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        raise ValueError("The controller did not answer in time. Check `cloud list` before trying again.") from None
    if done.returncode:
        try:
            err = json.loads(done.stderr.strip().splitlines()[-1])
            raise ValueError(f"{err['code']}: {err.get('detail', '')}")
        except (IndexError, KeyError, TypeError, json.JSONDecodeError):
            raise ValueError((done.stderr or "The controller failed.").strip()[-400:]) from None
    return json.loads(done.stdout)


def target(cfg: dict, name: str) -> list[str]:
    for m in call(cfg, ["vm-list"])["machines"]:
        if m["name"] == name:
            return [name, "--account", m["account"], "--project", m["project"], "--zone", m["zone"]]
    raise ValueError(f"No cloud machine named {name}. See: instance-manager cloud list")


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(prog="instance-manager cloud", description=(
        "Cloud CPU machines. A machine runs only on a lease: it stops when the time is up, when it sits idle, or "
        "when the credit limit is reached. Machines started any other way are stopped within about a minute."))
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("list", help="machines, leases and credit left")
    p.add_argument("--json", action="store_true")
    for name, text in (("start", "start a machine on a lease"), ("renew", "extend a running lease"), ("stop", "stop a machine now")):
        p = sub.add_parser(name, help=text)
        p.add_argument("name")
        p.add_argument("--json", action="store_true")
        if name != "stop":
            p.add_argument("--hours", type=float, required=True, help="0.25 to 12")
            p.add_argument("--purpose", required=True, help="the job this machine is for")
            p.add_argument("--owner", default=os.environ.get("TEHARNESS_LEAD_ID") or os.environ.get("USER", ""), help="agent or lead")
            p.add_argument("--idle-minutes", type=int, help="10 to 60, default 30")
    a = ap.parse_args(argv)
    cfg = load()
    if a.cmd == "list":
        out = call(cfg, ["vm-list"])
        if a.json:
            print(json.dumps(out, indent=2))
            return 0
        for key, c in out["accounts"].items():
            print(f"  {key} · ${c['grossUsedUsd']:.2f} of ${c['ceilingUsd'] or 0:.2f} used · ${max(0, c['roomUsd'] or 0):.2f} free to lease · {c['status']}")
        for m in sorted(out["machines"], key=lambda m: (not m["leased"], m["name"])):
            tail = f"until {m['expiresAt']} · {m['owner']} · {m['purpose']}" if m["leased"] else (m["lastEnd"] or "")
            print(f"  {m['name']:<14} {m['machine']:<18} {m['status']:<12} {tail}")
        return 0
    args = target(cfg, a.name)
    if a.cmd == "stop":
        out = call(cfg, ["vm-stop", *args])
    else:
        args += ["--hours", str(a.hours), "--purpose", a.purpose, "--owner", a.owner]
        if a.idle_minutes is not None:
            args += ["--idle-minutes", str(a.idle_minutes)]
        out = call(cfg, ["vm-start", *args])
    print(json.dumps({"ok": True, **out}, indent=None if a.json else 2))
    return 0
