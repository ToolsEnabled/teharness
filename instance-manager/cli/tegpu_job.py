"""Run a finished job on a rented GPU server: rent, upload, run, fetch the results, delete the server.

  instance-manager job template            an example plan
  instance-manager job check PLAN.json     check everything and show the price; rents nothing
  instance-manager job submit PLAN.json    check again, then do all of it in the background
  instance-manager job list | status ID | stop ID

Nothing is rented until the files, the command, the result paths, the free space here and the whole cost are checked.
The server is deleted once the results are here and their checksums match. When the job fails, hangs or runs out of time,
what it wrote so far is fetched first."""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import math
import os
import re
import secrets
import shlex
import shutil
import subprocess
import sys
import tarfile
import time
from pathlib import Path

import tegpu_guard as guard
import tegpu_vast as vast

ROOT = Path(os.environ.get("TEGPU_JOBS") or Path.home() / ".local/state/tegpu/jobs")
REMOTE = "/job"
TRIES = 3             # servers a job may try when one cannot start; the time limit and max_usd stay the same
FAULT = re.compile(r"Error response from daemon|failed to create|OCI runtime", re.I)
FAULT_WAIT = 45       # Vast repairs some of these by itself within seconds
SETUP = 8 * 60        # a server that is not reachable by then is given back
SAVE = 6 * 60         # kept free at the end of the time for fetching the results
POLL = 15
BUSY_GPU, BUSY_NET, BUSY_CPU = 5, 1, .5     # percent, MB/s, cores: below all of these the server is idle
FIELDS = {"name", "purpose", "gpu", "max_usd_per_hour", "minutes", "max_usd", "disk_gb", "image", "upload", "run",
          "results", "save_to", "idle_minutes", "max_results_gb"}
TEMPLATE = {
    "name": "my-job", "purpose": "one sentence: what this job finds out or makes",
    "gpu": "RTX 5090", "max_usd_per_hour": 0.60, "minutes": 60, "max_usd": 0.80, "disk_gb": 40,
    "image": "ubuntu:24.04", "upload": ["/absolute/path/run.sh", "/absolute/path/data"],
    "run": "bash in/run.sh", "results": ["out"], "save_to": "/absolute/path/results", "idle_minutes": 15, "max_results_gb": 5,
}


class JobError(ValueError):
    pass


class BadServer(JobError):
    """The rented server cannot start this job. Nothing ran on it, so another one can take its place."""


# -- the plan ----------------------------------------------------------------------------------------------------------

def read_plan(path) -> dict:
    plan = json.loads(Path(path).read_text())
    bad = []
    if not isinstance(plan, dict):
        raise JobError("The plan must be a JSON object. See: instance-manager job template")
    for k in sorted(set(plan) - FIELDS):
        bad.append(f"unknown field {k}")
    for k in sorted(FIELDS - set(plan) - {"idle_minutes", "max_results_gb"}):
        bad.append(f"{k} is missing")
    if bad:
        raise JobError("; ".join(bad))
    plan = {"idle_minutes": 15, "max_results_gb": 5, **plan}
    num = lambda k, lo, hi: type(plan[k]) in (int, float) and math.isfinite(plan[k]) and lo <= plan[k] <= hi or bad.append(f"{k} must be {lo} to {hi}")
    num("minutes", 20, 720), num("max_usd_per_hour", .01, 50), num("max_usd", .01, 500), num("disk_gb", 10, 1000)
    num("idle_minutes", 5, 60), num("max_results_gb", .001, 200)
    for k in ("name", "purpose", "gpu", "image", "run", "save_to"):
        if not isinstance(plan[k], str) or not plan[k].strip():
            bad.append(f"{k} must be text")
    if bad:
        raise JobError("; ".join(bad))
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{1,30}", plan["name"]):
        bad.append("name: lower-case letters, digits and dashes, at most 31")
    if not re.fullmatch(r"[A-Za-z0-9][\w./:@-]{1,200}", plan["image"]):
        bad.append("image is not a container image name")
    if plan["purpose"] == TEMPLATE["purpose"]:
        bad.append("purpose is still the example text")
    ups = plan["upload"]
    if not isinstance(ups, list) or not ups or not all(isinstance(x, str) for x in ups):
        bad.append("upload must list the files and folders the job needs")
    else:
        if len({Path(x).name for x in ups}) != len(ups):
            bad.append("two uploads have the same name")
        for x in ups:
            if not os.path.isabs(x) or not os.path.exists(x):
                bad.append(f"upload {x}: give an absolute path that exists")
    res = plan["results"]
    if not isinstance(res, list) or not res or not all(isinstance(x, str) and re.fullmatch(r"[\w][\w./-]*", x) and ".." not in x for x in res):
        bad.append("results must list paths inside the job folder, such as out")
    elif any(x == "in" or x.startswith("in/") for x in res):
        bad.append("results may not be the upload folder in/")
    if subprocess.run(["bash", "-n", "-c", plan["run"]], capture_output=True).returncode:
        bad.append("run is not a valid shell command")
    for x in ups if isinstance(ups, list) else []:
        if isinstance(x, str) and x.endswith(".sh") and os.path.isfile(x) and subprocess.run(["bash", "-n", x], capture_output=True).returncode:
            bad.append(f"{x} has a shell syntax error")
    for word in re.findall(r"(?<![\w/.-])in/[\w./-]+", plan["run"]):
        name, _, rest = word[3:].partition("/")
        src = next((x for x in ups if isinstance(x, str) and Path(x).name == name), None) if isinstance(ups, list) else None
        if src is None or rest and not (Path(src) / rest).exists():
            bad.append(f"run uses {word}, which is not in the uploads")
    to = Path(plan["save_to"])
    if not to.is_absolute():
        bad.append("save_to must be an absolute path")
    elif to.exists() and (not to.is_dir() or any(to.iterdir())):
        bad.append(f"save_to {to} already holds something; use a new folder")
    else:
        near = next(p for p in (to, *to.parents) if p.exists())
        if not os.access(near, os.W_OK):
            bad.append(f"save_to {to} cannot be written")
        elif shutil.disk_usage(near).free < (plan["max_results_gb"] + 5) * 1e9:
            bad.append(f"less than {plan['max_results_gb'] + 5:g} GB free for the results at {to}")
    if bad:
        raise JobError("; ".join(bad))
    return plan


def upload_bytes(plan) -> int:
    return sum(os.path.getsize(f) for f, _ in files_of(plan["upload"]))


def files_of(paths):
    """(file on this computer, path under in/) for every upload."""
    for x in map(Path, paths):
        if x.is_file():
            yield str(x), x.name
        else:
            for base, _, names in os.walk(x):
                for n in sorted(names):
                    f = Path(base) / n
                    if f.is_file():
                        yield str(f), str(Path(x.name) / f.relative_to(x))


def pick_offer(plan, skip=()) -> tuple[dict, float]:
    want = plan["gpu"].upper().replace(" ", "")
    fit = [(float(o["dph_base"]) + vast.disk_hourly(o, plan["disk_gb"]), o) for o in vast.search()
           if str(o.get("gpu_name", "")).upper().replace(" ", "") == want
           and (o.get("machine_id") or o["id"]) not in skip]
    fit = sorted(((r, o) for r, o in fit if r <= plan["max_usd_per_hour"]), key=lambda x: x[0])
    if not fit:
        raise JobError(f"No {plan['gpu']} in a datacenter at or below ${plan['max_usd_per_hour']}/h right now. Nothing was rented.")
    return fit[0][1], fit[0][0]


def check(path) -> dict:
    plan = read_plan(path)
    if guard.settings() is None:
        raise JobError(f"No rental guard is set up on this computer ({guard.CONFIG}). Jobs need one.")
    state = guard.ask("list")
    if state.get("jobs_paused"):
        raise JobError(state["jobs_paused"] + " Nothing was rented.")
    size = upload_bytes(plan)
    if size > plan["disk_gb"] * 0.8e9:
        raise JobError(f"The uploads are {size / 1e9:.1f} GB and disk_gb is {plan['disk_gb']}.")
    offer, rate = pick_offer(plan)
    cost = rate * (plan["minutes"] * 60 + guard.GRACE) / 3600
    if cost > plan["max_usd"]:
        raise JobError(f"{plan['minutes']} minutes at ${rate:.3f}/h could cost ${cost:.2f}, above max_usd {plan['max_usd']}.")
    free = state["free_usd"]
    ready = cost <= free
    return dict(plan=plan, offer=offer["id"], usd_per_hour=round(rate, 4), most_usd=round(cost, 2), upload_gb=round(size / 1e9, 3),
                free_credit_usd=free, ready=ready,
                **({} if ready else {"blocked": f"${cost:.2f} of prepaid credit is needed and ${free:.2f} is free"}))


# -- the job -----------------------------------------------------------------------------------------------------------

class Job:
    def __init__(self, jid):
        if not re.fullmatch(r"job-[a-z0-9-]+", jid) or not (ROOT / jid / "job.json").exists():
            raise JobError(f"No job {jid} on this computer.")
        self.id, self.dir = jid, ROOT / jid
        self.rec = json.loads((self.dir / "job.json").read_text())
        self.plan = self.rec["plan"]

    def save(self, **kw):
        if kw.get("state") and kw["state"] != self.rec.get("state"):
            print(time.strftime("%H:%M:%SZ", time.gmtime()), kw["state"], kw.get("note", ""), flush=True)
        self.rec.update(kw, updated=time.time())
        tmp = self.dir / "job.new"
        tmp.write_text(json.dumps(self.rec, indent=1))
        os.replace(tmp, self.dir / "job.json")

    def ssh(self):
        a = self.rec["address"]
        return ["ssh", "-F", os.devnull, "-T", "-i", str(self.dir / "key"), "-p", str(a["port"]), "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes",
                "-o", "IdentityAgent=none", "-o", "ForwardAgent=no", "-o", "StrictHostKeyChecking=accept-new",
                "-o", f"UserKnownHostsFile={self.dir / 'known_hosts'}", "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=15",
                "-o", "ServerAliveCountMax=4", "-o", "LogLevel=ERROR", f"root@{a['host']}"]

    def sh(self, script, *, timeout=60, stdin=None) -> str:
        done = subprocess.run([*self.ssh(), script], stdin=stdin or subprocess.DEVNULL, capture_output=True, text=True, timeout=timeout)
        if done.returncode:
            raise JobError(f"server command failed ({done.returncode}): {done.stderr.strip()[-300:]}")
        return done.stdout

    def left(self, keep=SAVE) -> float:
        return self.rec["expires"] - keep - time.time()

    # one step after the other -----------------------------------------------------------------------------------------
    def rent(self):
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "job", "-f", str(self.dir / "key")], check=True)
        self.save(state="renting", expires=time.time() + self.plan["minutes"] * 60, requested_at=time.time())
        bad = []
        while True:
            try:
                self.rent_one(bad)
                return
            except BadServer as e:
                if len(bad) >= TRIES:
                    raise
                self.give_back(True)
                (self.dir / "requested").unlink()
                self.save(server=None, deleted=None, bad_servers=[*self.rec.get("bad_servers", []), str(e)[:300]])
                print("  broken server given back, taking another:", str(e)[:200], flush=True)
            except JobError as e:
                if not self.rec.get("bad_servers"):
                    raise
                raise JobError(f"{self.rec['bad_servers'][-1]} No other server could be taken: {e}") from None

    def rent_one(self, bad):
        """The time limit and max_usd cover all servers of the job together."""
        offer, rate = pick_offer(self.plan, bad)
        minutes = math.ceil((self.rec["expires"] - time.time()) / 60)
        spent = sum(self.rec.get("spent", []))
        if spent + rate * (minutes * 60 + guard.GRACE) / 3600 > self.plan["max_usd"]:
            raise JobError("The price rose above max_usd. Nothing was rented.")
        bad.append(offer.get("machine_id") or offer["id"])
        self.save(label=self.id if len(bad) == 1 else f"{self.id}-{len(bad)}")
        (self.dir / "requested").touch()
        begun = time.time()
        iid, rate = vast.create(offer["id"], image=self.plan["image"], start=f"mkdir -p {REMOTE}/in", disk_gib=self.plan["disk_gb"], label=self.rec["label"],
                                price=rate, minutes=minutes, purpose=self.plan["purpose"], kind="job", runtype="ssh_direc ssh_proxy")
        self.save(server=iid, rate=rate)
        try:
            vast.attach_key(iid, (self.dir / "key.pub").read_text().strip())
            self.connect(time.time() + SETUP)
        except BadServer:
            self.save(spent=[*self.rec.get("spent", []), rate * (time.time() - begun + 60) / 3600])
            raise

    def connect(self, until):
        refused, broken = 0, None
        while time.time() < until:
            if (self.dir / "stop").exists():
                raise JobError("Stopped before the command ran.")
            inst = vast.instance(self.rec["server"])
            if inst is None or inst.get("actual_status") in ("exited", "offline"):
                raise BadServer("The server did not start.")
            said = str(inst.get("status_msg") or "")
            if inst.get("actual_status") != "running" and FAULT.search(said):
                broken = broken or time.time()
                if time.time() - broken >= FAULT_WAIT:
                    raise BadServer("The server cannot start its container: " + " ".join(said.split())[:200])
            else:
                broken = None
            if inst.get("actual_status") == "running":
                direct = ((inst.get("ports") or {}).get("22/tcp") or [{}])[0].get("HostPort")
                ways = [(str(inst.get("public_ipaddr") or "").strip(), direct), (inst.get("ssh_host"), inst.get("ssh_port"))]
                for host, port in ways:
                    if not host or not port or not re.fullmatch(r"[\w.:-]+", host):
                        continue
                    self.rec["address"] = {"host": host, "port": int(port)}
                    try:
                        self.sh(f"mkdir -p {REMOTE}/in", timeout=30)
                        self.save(address=self.rec["address"])
                        return
                    except (JobError, subprocess.TimeoutExpired) as e:
                        refused += "Permission denied" in str(e)
                        if "Permission denied" in str(e) and refused in (3, 15, 40):
                            try:
                                vast.reattach_key(self.rec["server"], (self.dir / "key.pub").read_text().strip())
                            except (vast.VastError, OSError, ValueError, KeyError):
                                pass
            time.sleep(5)
        raise BadServer("The server could not be reached in time.")

    def upload(self):
        self.save(state="uploading")
        files = list(files_of(self.plan["upload"]))
        sums = "".join(f"{sha(f)}  {rel}\n" for f, rel in files)
        for attempt in range(3):
            try:
                p = subprocess.Popen([*self.ssh(), f"tar -C {REMOTE}/in -xf - --no-same-owner"], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                try:
                    with tarfile.open(fileobj=p.stdin, mode="w|", dereference=True) as t:
                        for f, rel in files:
                            t.add(f, rel, recursive=False)
                            if self.left() < 0:
                                raise JobError("The time ran out during the upload.")
                    p.stdin.close()
                    if p.wait(timeout=120):
                        raise OSError("upload cut off")
                finally:
                    if p.poll() is None:
                        p.kill()
                with (self.dir / "in.sha256").open("w+") as f:
                    f.write(sums)
                    f.seek(0)
                    self.sh(f"cd {REMOTE}/in && sha256sum --quiet -c -", timeout=max(60, self.left()), stdin=f)
                return
            except (OSError, subprocess.TimeoutExpired):
                if attempt == 2:
                    raise JobError("The upload failed three times.") from None
                time.sleep(5)

    def run(self):
        """Start the command, then watch it. Returns how it ended."""
        seconds = int(self.left())
        if seconds < 60:
            raise JobError("No time is left to run the command.")
        inner = f"cd {REMOTE}; timeout -k 20 {seconds} bash -c {shlex.quote(self.plan['run'])} > job.log 2>&1 & echo $! > .pid; wait $!; echo $? > .exit.new; mv .exit.new .exit"
        self.sh(f"cd {REMOTE} && rm -f .exit && (setsid nohup bash -c {shlex.quote(inner)} </dev/null >/dev/null 2>&1 &)")
        self.save(state="running", started=time.time())
        probe = (f"cat {REMOTE}/.exit 2>/dev/null || echo -; nvidia-smi --query-gpu=utilization.gpu --format=csv,noheader,nounits 2>/dev/null | sort -n | tail -1; echo; "
                 "echo net $(awk '/:/{sub(/.*:/,\"\");r+=$1;t+=$9}END{print r+t}' /proc/net/dev); "
                 "echo cpu $(awk '/^cpu /{print $2+$3+$4+$7+$8}' /proc/stat)")
        busy, last, lost = time.time(), None, None
        while True:
            time.sleep(POLL)
            if (self.dir / "stop").exists():
                return "stopped"
            if self.left() < 0:
                return "out_of_time"
            try:
                out = self.sh(probe, timeout=45).split("\n")
                lost = None
            except (JobError, subprocess.TimeoutExpired, OSError):
                lost = lost or time.time()
                if time.time() - lost > 600:
                    return "connection_lost"
                continue
            if out[0].strip() != "-":
                return "finished" if out[0].strip() == "0" else f"failed_{out[0].strip()}"
            gpu = next((int(x) for x in out[1:] if x.strip().isdigit()), 0)
            val = {l.split()[0]: float(l.split()[1]) for l in out if l.startswith(("net ", "cpu ")) and len(l.split()) == 2}
            now = time.time()
            if last:
                t = max(1e-3, now - last[0])
                cores, mbs = (val.get("cpu", 0) - last[1].get("cpu", 0)) / 100 / t, (val.get("net", 0) - last[1].get("net", 0)) / 1e6 / t
                # a container sees the CPU of the whole machine, so CPU alone counts as work only on a server without a GPU reading
                if gpu >= BUSY_GPU or mbs >= BUSY_NET or (gpu == 0 and not any(x.strip().isdigit() for x in out[1:]) and cores >= BUSY_CPU):
                    busy = now
            last = (now, val)
            self.save(gpu_percent=gpu, idle_since=busy)
            if now - busy > self.plan["idle_minutes"] * 60:
                return "idle"

    def fetch(self):
        """Bring the results here. Nothing counts as saved until every checksum matches."""
        self.save(state="fetching")
        self.sh(f"[ -f {REMOTE}/.exit ] || {{ P=$(cat {REMOTE}/.pid); kill -TERM $P; sleep 3; kill -KILL -- -$P; }} 2>/dev/null; true")
        want = " ".join(map(shlex.quote, self.plan["results"]))
        have = self.sh(f"cd {REMOTE} && for x in {want} job.log; do [ -e $x ] && echo $x; done; true").split()
        q = " ".join(map(shlex.quote, have))
        size = int(self.sh(f"cd {REMOTE} && du -sbc {q} | tail -1 | cut -f1") or 0) if have else 0
        if size > self.plan["max_results_gb"] * 1e9:
            raise JobError(f"The results are {size / 1e9:.1f} GB, above max_results_gb.")
        to = Path(self.plan["save_to"])
        part = to.with_name(to.name + ".part-" + self.id)
        for attempt in range(4):
            try:
                shutil.rmtree(part, ignore_errors=True)
                part.mkdir(parents=True)
                sums = self.sh(f"cd {REMOTE} && find {q} -type f -print0 | sort -z | xargs -0r sha256sum -z | base64 -w0", timeout=600) if have else ""
                p = subprocess.Popen([*self.ssh(), f"tar -C {REMOTE} -cf - {q}"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
                try:
                    with tarfile.open(fileobj=p.stdout, mode="r|") as t:
                        t.extractall(part, filter=lambda m, to: tarfile.data_filter(m, to) if m.isreg() or m.isdir() else None)
                    p.wait(timeout=60)
                finally:
                    p.stdout.close()
                    if p.poll() is None:
                        p.kill()
                        p.wait()
                rows = [r.split("  ", 1) for r in base64.b64decode(sums).decode().split("\0") if r]
                wrong = [n for h, n in rows if not (part / n).is_file() or sha(part / n) != h]
                if wrong:
                    raise OSError(f"{len(wrong)} files differ")
                break
            except (OSError, tarfile.TarError, subprocess.TimeoutExpired, JobError) as e:
                if attempt == 3:
                    raise JobError(f"The results could not be fetched: {e}") from None
                time.sleep(10)
        (part / "SHA256SUMS").write_text("".join(f"{h}  {n}\n" for h, n in rows))
        if to.exists():
            to.rmdir()           # read_plan allowed only an empty folder
        os.replace(part, to)
        missing = [x for x in self.plan["results"] if x not in have]
        self.save(saved_to=str(to), files=len(rows), bytes=size, missing=missing)
        return missing

    def give_back(self, saved: bool):
        iid = self.rec.get("server")
        if iid is None and (self.dir / "requested").exists():
            for _ in range(8):       # the order may have gone through although the answer was lost
                iid = next((i["id"] for i in vast.instances() if i.get("label") == self.rec.get("label", self.id)), None)
                if iid:
                    break
                time.sleep(5)
        if iid is None:
            return
        if not saved:
            vast.stop(iid)
            return
        try:
            guard.ask("saved", self.rec.get("label", self.id))
        except guard.GuardError as e:
            print("  guard:", e, flush=True)
        for _ in range(40):
            if vast.instance(iid) is None:
                self.save(deleted=time.time())
                return
            vast.destroy(iid)
            time.sleep(3)
        raise JobError(f"Server {iid} is still listed after deleting it.")

    def work(self):
        end, note, ran, saved = "error", "", False, False
        try:
            self.rent()
            self.upload()
            ran = True
            end = self.run()
        except BaseException as e:
            note = str(e)[:300] or type(e).__name__
        if ran:
            try:
                missing = self.fetch()
                saved = True
                if missing and end == "finished":
                    end, note = "finished_without_results", "missing: " + ", ".join(missing)
            except BaseException as e:
                note = (note + " " + str(e)).strip()[:400]
        else:
            saved = True             # nothing ran, so the server holds nothing but copies of files that are here
        try:
            self.give_back(saved)
            if not saved:
                note += f" · server {self.rec.get('server')} is stopped with the results on its disk; it is deleted {guard.KEEP_HOURS} h after the time limit"
        except BaseException as e:
            note = (note + f" · RELEASE NOT CONFIRMED: {e}. The rental guard deletes or stops it.").strip()
        self.save(state=end, note=note, ended=time.time())
        return 0 if end == "finished" else 1


def sha(path) -> str:
    with open(path, "rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def submit(path) -> dict:
    c = check(path)
    if not c["ready"]:
        raise JobError(c["blocked"] + ". Nothing was rented.")
    jid = f"job-{c['plan']['name']}-{secrets.token_hex(4)}"
    d = ROOT / jid
    d.mkdir(mode=0o700, parents=True)
    (d / "job.json").write_text(json.dumps(dict(id=jid, plan=c["plan"], state="submitted", most_usd=c["most_usd"], submitted=time.time()), indent=1))
    run = subprocess.run(["systemd-run", "--user", "--quiet", "--collect", f"--unit={jid}", "--property=Nice=10", "--property=IOWeight=20",
                          f"--property=StandardOutput=append:{d / 'log'}", f"--property=StandardError=append:{d / 'log'}",
                          sys.executable, str(Path(__file__).resolve()), "--work", jid], capture_output=True, text=True)
    if run.returncode:
        raise JobError("The background service did not start. Nothing was rented. " + run.stderr.strip()[-200:])
    return dict(id=jid, usd_per_hour=c["usd_per_hour"], most_usd=c["most_usd"], results=c["plan"]["save_to"])


def main(argv) -> int:
    ap = argparse.ArgumentParser(prog="instance-manager job", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("template")
    sub.add_parser("list")
    for c, m in (("check", "plan"), ("submit", "plan"), ("status", "id"), ("stop", "id")):
        sub.add_parser(c).add_argument(m)
    a = ap.parse_args(argv)
    try:
        if a.cmd == "template":
            out = TEMPLATE
        elif a.cmd == "check":
            out = check(a.plan)
        elif a.cmd == "submit":
            if (guard.settings() or {}).get("jobs") is False:
                raise JobError("Jobs are not run from this computer. Submit the plan on the computer that keeps the rental guard.")
            out = submit(a.plan)
        elif a.cmd == "list":
            out = [{k: j.get(k) for k in ("id", "state", "server", "most_usd", "saved_to", "note")}
                   for j in (json.loads(p.read_text()) for p in sorted(ROOT.glob("job-*/job.json"), key=os.path.getmtime))]
        else:
            job = Job(a.id)
            if a.cmd == "stop":
                (job.dir / "stop").touch()
            out = dict(job.rec, log=(job.dir / "log").read_text()[-1500:] if (job.dir / "log").exists() else "")
        print(json.dumps(out, indent=2))
        return 0
    except (ValueError, OSError, StopIteration) as e:
        print(f"{e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    if sys.argv[1:2] == ["--work"]:
        sys.exit(Job(sys.argv[2]).work())
    sys.exit(main(sys.argv[1:]))
