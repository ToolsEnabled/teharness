"""Rental guard: every GPU server on the account must belong to a lease that was granted before it was ordered.

One computer keeps the leases and sweeps the provider once a minute (`te-instance-manager guard sweep`). The others ask it
over SSH. Set up per computer in ~/.config/tegpu/cloud-machines.json:
  "ssh": null, "rentals": {"controller": ["/path/te-instance-manager", "guard"], "max_usd": 5, "max_hours": 12,
              "prepaid_only": true, "jobs_paused": "why, and where jobs run instead"}
max_usd and max_hours hold for jobs; a model server somebody starts keeps the time limit chosen for it. prepaid_only false lets the
provider's automatic top-up pay for model servers; a job always needs its whole cost as credit.
Without "rentals" nothing changes: rentals keep only their own timers.

What the sweep does with a server:
  ordered on the provider's website  left alone: a person did that, programs use an API key
  no lease                      stopped (GPU billing ends, the disk stays) and reported until somebody deletes it
  lease over, results saved     deleted
  lease over, results not saved stopped, and deleted KEEP_HOURS later
"""
from __future__ import annotations

import argparse
import contextlib
import datetime
try:
    import fcntl
except ImportError:
    fcntl = None  # type: ignore[assignment]
import json
import os
import re
import shlex
import subprocess
import sys
import time
from pathlib import Path

CONFIG = Path(os.environ.get("TEGPU_CLOUD_CONFIG") or Path.home() / ".config/tegpu/cloud-machines.json")
STATE = Path(os.environ.get("TEGPU_GUARD_STATE") or Path.home() / ".local/state/tegpu/guard")
KEEP_HOURS = 24      # how long unsaved results stay on a stopped server
UNSEEN = 600         # a lease whose server never appeared ends after this many seconds
SERVE_HOURS = 168    # the longest time Instance Manager offers for a model server
GRACE = 300          # the renting program deletes its own server at the end; the guard follows this much later
NAME = re.compile(r"[a-z0-9][a-z0-9-]{2,62}")


class GuardError(ValueError):
    pass


def settings() -> dict | None:
    try:
        cfg = json.loads(CONFIG.read_text())
    except FileNotFoundError:
        return None
    r = cfg.get("rentals")
    if r is None:
        return None
    ctl = r.get("controller")
    if not isinstance(ctl, list) or not ctl or not all(isinstance(x, str) and x for x in ctl):
        raise GuardError(f"{CONFIG}: rentals.controller must be a command list.")
    return dict(r, ssh=cfg.get("ssh"))


def ask(*args, timeout=90) -> dict:
    """Run a guard command on the computer that keeps the leases."""
    cfg = settings()
    if cfg is None:
        raise GuardError(f"No rental guard is set up on this computer ({CONFIG}).")
    cmd = [*cfg["controller"], *map(str, args)]
    if cfg["ssh"]:
        cmd = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "--", cfg["ssh"], shlex.join(cmd)]
    try:
        done = subprocess.run(cmd, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=timeout)
    except (subprocess.TimeoutExpired, OSError):
        raise GuardError("The rental guard did not answer. Nothing was rented.") from None
    if done.returncode:
        raise GuardError((done.stderr or "The rental guard refused.").strip().splitlines()[-1][-400:])
    return json.loads(done.stdout)


def request(name, *, rate, minutes, purpose, kind="serve") -> dict | None:
    """Called right before a server is ordered. None when this computer has no guard; raises when it refuses."""
    if settings() is None:
        return None
    if not minutes:
        raise GuardError("A rental needs a time limit. No GPU requested.")
    owner = os.environ.get("TEHARNESS_LEAD_ID") or os.environ.get("USER") or "unknown"
    return ask("lease", name, "--rate", f"{rate:.6f}", "--minutes", int(minutes), "--purpose", purpose or "model server",
               "--owner", owner, "--kind", kind)


# -- on the computer that keeps the leases --------------------------------------------------------------------------

@contextlib.contextmanager
def book():
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (STATE / "lock").open("a") as lock:
        (fcntl.flock if fcntl else (lambda *a, **k: None))(lock, getattr(fcntl, 'LOCK_EX', 2))
        path = STATE / "leases.json"
        leases = json.loads(path.read_text()) if path.exists() else {}
        yield leases
        tmp = STATE / "leases.new"
        with tmp.open("w") as f:
            json.dump(leases, f, indent=1)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)


def log(event, **facts):
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (STATE / "events.jsonl").open("a") as f:
        f.write(json.dumps({"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "event": event, **facts}) + "\n")


def _vast():
    import tegpu_vast
    return tegpu_vast


def committed(leases, now) -> float:
    """What the open leases may still cost."""
    return sum(max(0.0, l["expires"] + GRACE - now) / 3600 * l["rate"] for n, l in leases.items() if n != "_website" and not l.get("ended"))


def grant(name, rate, minutes, purpose, owner, kind, *, vast=None, now=None) -> dict:
    vast, now, cfg = vast or _vast(), now or time.time(), settings() or {}
    if not NAME.fullmatch(name):
        raise GuardError("Use lower-case letters, digits and dashes for the rental name.")
    if not (0 < rate < 100) or minutes < 5:
        raise GuardError("A lease needs a price and at least 5 minutes.")
    if kind == "job" and cfg.get("jobs_paused"):
        raise GuardError(str(cfg["jobs_paused"]) + " Nothing was rented.")
    longest = float(cfg.get("max_hours", 12)) if kind == "job" else SERVE_HOURS
    if minutes > longest * 60:
        raise GuardError(f"The longest rental here is {longest:g} hours.")
    if not purpose.strip():
        raise GuardError("Say what the rental is for.")
    cost, most = rate * (minutes * 60 + GRACE) / 3600, float(cfg.get("max_usd", 5))
    if kind == "job" and cost > most:
        raise GuardError(f"This rental could cost ${cost:.2f}. The limit for one rental is ${most:.2f}.")
    credit = float(vast.balance()["credit"])
    with book() as leases:
        if name in leases:
            raise GuardError("This rental name was already used.")
        free = credit - committed(leases, now)
        if cost > free and (kind == "job" or cfg.get("prepaid_only", True)):
            raise GuardError(f"This rental could cost ${cost:.2f} and ${max(0, free):.2f} of prepaid credit is free. "
                             "The whole cost must be there first: at 0 the provider stops the server in the middle of its work. Nothing was rented.")
        leases[name] = lease = dict(rate=rate, minutes=minutes, purpose=purpose[:200], owner=owner[:80], kind=kind,
                                    granted=now, expires=now + minutes * 60, max_usd=round(cost, 4), saved=kind != "job")
    log("granted", name=name, **lease)
    return dict(lease, name=name)


def mark_saved(name):
    with book() as leases:
        if name not in leases:
            raise GuardError("No such lease.")
        leases[name]["saved"] = True
    return {"name": name, "saved": True}


def orders(vast) -> dict:
    """Server number -> True when a signed-in person ordered it on the website, False when an API key did."""
    reply = vast.call("GET", "/audit_logs/", base=vast.API_V1)
    rows = reply if isinstance(reply, list) else next(x for x in reply.values() if isinstance(x, list))
    out = {}
    for r in rows:
        if r.get("api_route") != "api.ask_PUT":
            continue
        a = r.get("args")
        a = json.loads(a) if isinstance(a, str) else a or {}
        if a.get("contract_id"):
            out[int(a["contract_id"])] = r.get("key_type") == "session"
    return out


def sweep(*, vast=None, now=None) -> list[dict]:
    vast, now, done = vast or _vast(), now or time.time(), []
    servers = vast.instances()       # raises when the provider cannot be read; then nothing is changed

    def act(what, fn, s, why):
        try:
            fn(s["id"])
            row = dict(action=what, id=s["id"], label=s.get("label"), why=why)
        except Exception as e:       # one failure must not keep the others running; the next minute tries again
            row = dict(action=what + "_failed", id=s["id"], label=s.get("label"), why=why, error=str(e)[:200])
        done.append(row)
        log(row["action"], **{k: v for k, v in row.items() if k != "action"})

    with book() as leases:
        seen, known = set(), None
        personal = leases.setdefault("_website", {})
        for s in servers:
            label = s.get("label") or ""
            lease = leases.get(label) if label != "_website" else None
            stopped = "stopped" in (s.get("intended_status"), s.get("cur_state"))
            if lease and lease.get("id") not in (None, s["id"]):
                lease = None         # a second server under a used name has no lease of its own
            if lease is None:
                if stopped or str(s["id"]) in personal:
                    continue
                if known is None:
                    try:
                        known = orders(vast)
                    except Exception as e:   # who ordered it cannot be read: change nothing, ask again next minute
                        log("order_log_failed", error=str(e)[:200])
                        known = {}
                        unread = True
                    else:
                        unread = False
                if known.get(s["id"]):
                    personal[str(s["id"])] = now
                    log("website_order", id=s["id"], label=s.get("label"))
                elif not unread and (s["id"] in known or now - float(s.get("start_date") or 0) > 180):
                    act("stopped", vast.stop, s, "no lease")
                continue
            seen.add(label)
            lease.update(id=s["id"], rate=max(lease["rate"], float(s.get("dph_total") or 0) if not stopped else 0))
            over = now > lease["expires"] + GRACE
            if not over:
                continue
            if lease["saved"] or now > lease["expires"] + KEEP_HOURS * 3600:
                act("deleted", vast.destroy, s, "lease over" if lease["saved"] else f"lease over, results not fetched within {KEEP_HOURS} h")
            elif not stopped:
                act("stopped", vast.stop, s, "lease over, results not saved yet")
        for name, lease in leases.items():
            if name == "_website" or lease.get("ended") or name in seen:
                continue
            if lease.get("id") or now > lease["granted"] + UNSEEN:
                lease["ended"] = now
                log("ended", name=name, id=lease.get("id"))
    return done


def sweep_nebius(projects, *, now=None, run=subprocess.run) -> list[dict]:
    """Nebius rentals of Instance Manager carry their own timers and shut themselves down. Anything else is stopped."""
    now, done, most = now or time.time(), [], SERVE_HOURS * 3600 + GRACE
    cli = (settings() or {}).get("nebius_cli") or "nebius"
    jobs = [(p, subprocess.Popen([cli, "compute", "instance", "list", "--parent-id", p, "--format", "json"], stdin=subprocess.DEVNULL,
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)) for p in projects]
    for p, job in jobs:
        try:
            out, err = job.communicate(timeout=60)
            if job.returncode:
                raise ValueError(err.strip()[-200:])
            rows = json.loads(out or "{}").get("items", [])
        except (ValueError, subprocess.TimeoutExpired) as e:
            job.kill()
            done.append(dict(action="nebius_read_failed", project=p, error=str(e)[-200:]))
            log("nebius_read_failed", project=p, error=str(e)[-200:])
            continue
        for i in rows:
            m, state = i.get("metadata", {}), str((i.get("status") or {}).get("state", "")).upper()
            if state not in ("RUNNING", "STARTING", "CREATING"):
                continue
            made = datetime.datetime.fromisoformat(re.sub(r"(\.\d{6})\d*", r"\1", m["created_at"]).replace("Z", "+00:00")).timestamp()
            ours = re.fullmatch(r"tegpu-[a-f0-9]{24}", m.get("name", ""))
            if ours and now - made <= most:
                continue
            ok = run([cli, "compute", "instance", "stop", "--id", m["id"], "--async"], stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60).returncode == 0
            row = dict(action="stopped" if ok else "stopped_failed", id=m["id"], label=m.get("name"), why="too old" if ours else "no lease")
            done.append(row)
            log(row["action"], **{k: v for k, v in row.items() if k != "action"})
    return done


def sweep_hpcc(*, now=None, force: bool = False, runner=None) -> list[dict]:
    """Enforce HPCC TTL, orphan cleanup, and priority / AssocGrpGRES yield when ~/.config/tegpu/hpcc.json exists."""
    try:
        if __package__:
            from . import tegpu_hpcc as hpcc_mod
        else:
            import tegpu_hpcc as hpcc_mod
        if not hpcc_mod.load_config(required=False):
            return []
        now_t = float(now if now is not None else time.time())
        if not force and not hpcc_mod.has_active_instances() and int(now_t // 60) % 5 != 0:
            return []
        rows = hpcc_mod.sweep(now=now_t, runner=runner)
        for row in rows:
            log(row.get("action", "hpcc_sweep"), **{k: v for k, v in row.items() if k != "action"})
        return rows
    except Exception as exc:
        row = dict(action="hpcc_sweep_failed", error=str(exc)[:200])
        log("hpcc_sweep_failed", error=row["error"])
        return [row]


def overview(*, vast=None, now=None) -> dict:
    vast, now = vast or _vast(), now or time.time()
    servers, credit = vast.instances(), vast.balance()["credit"]
    with book() as leases:
        rows = []
        for s in servers:
            l = leases.get(s.get("label") or "") or {}
            stopped = "stopped" in (s.get("intended_status"), s.get("cur_state"))
            rows.append(dict(id=s["id"], name=s.get("label"), gpu=s.get("gpu_name"), status=s.get("actual_status"), leased=bool(l), website=str(s["id"]) in leases.get("_website", {}),
                             usd_per_hour=round(float((s.get("storage_total_cost") if stopped else s.get("dph_total")) or 0), 4),
                             purpose=l.get("purpose"), owner=l.get("owner"),
                             until=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(l["expires"])) if l else None))
        return dict(credit_usd=round(float(credit), 2), free_usd=round(max(0.0, float(credit) - committed(leases, now)), 2),
                    prepaid_only=bool((settings() or {}).get("prepaid_only", True)), jobs_paused=(settings() or {}).get("jobs_paused"), servers=rows)


def main(argv) -> int:
    ap = argparse.ArgumentParser(prog="instance-manager guard", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("lease")
    p.add_argument("name")
    p.add_argument("--rate", type=float, required=True)
    p.add_argument("--minutes", type=int, required=True)
    p.add_argument("--purpose", required=True)
    p.add_argument("--owner", required=True)
    p.add_argument("--kind", choices=("serve", "job"), default="serve")
    sub.add_parser("saved").add_argument("name")
    sub.add_parser("sweep")
    sub.add_parser("list")
    a = ap.parse_args(argv)
    try:
        if a.cmd == "list":
            print(json.dumps(ask("list") if (settings() or {}).get("ssh") else overview(), indent=2))
        elif a.cmd == "lease":
            print(json.dumps(grant(a.name, a.rate, a.minutes, a.purpose, a.owner, a.kind)))
        elif a.cmd == "saved":
            print(json.dumps(mark_saved(a.name)))
        else:
            cfg = settings() or {}
            rows = sweep()
            if cfg.get("nebius_projects") and int(time.time() // 60) % 5 == 0:
                rows += sweep_nebius(cfg["nebius_projects"])
            rows += sweep_hpcc()
            print(json.dumps(rows))
            return any(r["action"].endswith("_failed") for r in rows)
    except (ValueError, OSError) as e:
        print(str(e), file=sys.stderr)
        return 1
    return 0
