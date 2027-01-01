"""Generic SLURM / HPCC GPU instance provider for ToolsEnabled Agent Launcher.

Strictly generic public module (zero personal cluster names, usernames, accounts,
partitions, hostnames, or file paths). Every cluster-specific parameter lives in
the user's private 0600 config file (~/.config/tegpu/hpcc.json or $TEGPU_HPCC_CONFIG).

Standing compliance enforced by code:
  - Priority tiers & clean yield: 1 GPU per SLURM job, --signal=B:TERM@120,
    Priority #1 (nice 0..200, default 100), Priority #2 (nice 500..2000, default 1000),
    Priority #3 agent serving (nice 15000..100000, default 15000) with AssocGrpGRES
    and higher-priority pending yield.
  - Private loopback only: remote server binds 127.0.0.1:<port>; controller
    forwards to 127.0.0.1:<local_port> over private SSH tunnel only.
  - Pre-flight & confirmed teardown: checks artifacts, VRAM fit, and live SLURM
    quota BEFORE sbatch. A full node is queued, not refused. scancel polls squeue until the job is gone.
"""
from __future__ import annotations

import argparse
from contextlib import ExitStack
import datetime
import http.client
import json
import math
import os
from pathlib import Path
import re
import secrets
import shlex
import signal
import socket
import stat
import subprocess
import sys
import time
from typing import Any


JOB_NAME_PREFIX = "tegpu-hpcc-"
PRIORITY_TIERS: dict[str, tuple[int, int, int]] = {
    # canonical tier -> (min_nice, max_nice, default_nice)
    "priority1": (0, 200, 100),
    "priority2": (500, 2000, 1000),
    "agent": (15000, 100000, 15000),
}
TIER_ALIASES: dict[str, str] = {
    "p1": "priority1",
    "high": "priority1",
    "p2": "priority2",
    "bench": "priority2",
    "quant": "priority2",
    "p3": "agent",
    "priority3": "agent",
}
DEFAULT_YIELD_REASONS = ("AssocGrpGRES", "AssocGrpCpu", "AssocGrpMem", "AssocGrpBilling")
IGNORED_PENDING_REASONS = ("Dependency", "JobHeldUser", "JobHeldAdmin", "ReqNodeNotAvail", "BeginTime")
TERMINAL_SLURM_STATES = frozenset({
    "COMPLETED", "CANCELLED", "FAILED", "TIMEOUT", "NODE_FAIL",
    "PREEMPTED", "BOOT_FAIL", "DEADLINE", "OUT_OF_MEMORY",
})
SSH_BASE_OPTS = (
    "-o", "BatchMode=yes",
    "-o", "ControlMaster=no",
    "-o", "ControlPath=none",
    "-o", "GSSAPIAuthentication=no",
    "-o", "ForwardAgent=no",
    "-o", "ConnectTimeout=12",
    "-o", "ServerAliveInterval=20",
    "-o", "ServerAliveCountMax=3",
    "-o", "StrictHostKeyChecking=accept-new",
)
SSH_ALIAS_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$")
SLURM_TOKEN_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")
SLURM_JOB_ID_RE = re.compile(r"^[0-9]{1,16}(?:_[0-9]+)?$")
RENTAL_ID_RE = re.compile(r"^tegpu-[a-f0-9]{24}$")


class HpccError(ValueError):
    pass


def _utc_now() -> str:
    return datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")


def config_path() -> Path:
    custom = os.environ.get("TEGPU_HPCC_CONFIG", "").strip()
    if custom:
        return Path(custom).expanduser()
    return Path.home() / ".config" / "tegpu" / "hpcc.json"


def state_dir() -> Path:
    custom = os.environ.get("TEGPU_HPCC_STATE", "").strip()
    if custom:
        return Path(custom).expanduser()
    return Path.home() / ".local" / "state" / "tegpu" / "hpcc"


def _ensure_private_dir(path: Path) -> None:
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        os.chmod(path, 0o700)
    except OSError:
        pass
    info = path.lstat()
    if stat.S_ISLNK(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise HpccError(f"State directory must be private (0700) and owned by current user: {path}")


def _atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    _ensure_private_dir(path.parent)
    tmp = path.with_name(f".{path.name}.tmp-{secrets.token_hex(4)}")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, indent=2)
        fh.write("\n")
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, path)


def _read_private_json(path: Path) -> dict[str, Any]:
    info = path.lstat()
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
        raise HpccError(f"Config must be a regular file (not a symlink): {path}")
    if info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise HpccError(f"Config must be private (mode 0600) and owned by current user: {path}")
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise HpccError(f"Could not read HPCC config {path}: {exc}") from None
    if not isinstance(data, dict):
        raise HpccError(f"HPCC config must be a JSON object: {path}")
    return data


def _require_token(val: Any, name: str, regex: re.Pattern[str]) -> str:
    s = str(val or "").strip()
    if not s or not regex.fullmatch(s):
        raise HpccError(f"Invalid HPCC config field {name!r}.")
    return s


def load_config(*, required: bool = True) -> dict[str, Any] | None:
    path = config_path()
    if not path.exists():
        if required:
            raise HpccError(f"No HPCC cluster is configured on this computer ({path}).")
        return None
    raw = _read_private_json(path)
    if raw.get("controller_ssh"):
        ctrl_ssh = _require_token(raw.get("controller_ssh"), "controller_ssh", SSH_ALIAS_RE)
        ctrl_bin = str(raw.get("controller_bin") or "instance-manager").strip()
        if not ctrl_bin or not re.fullmatch(r"[A-Za-z0-9._/@-]+", ctrl_bin):
            raise HpccError("Invalid HPCC config field 'controller_bin'.")
        ssh_cfg = str(raw.get("ssh_config") or "").strip()
        if ssh_cfg and not re.fullmatch(r"[A-Za-z0-9._/@-]+", ssh_cfg):
            raise HpccError("Invalid HPCC config field 'ssh_config'.")
        return {
            "cluster_name": str(raw.get("cluster_name") or "hpcc").strip() or "hpcc",
            "controller_ssh": ctrl_ssh,
            "controller_bin": ctrl_bin,
            "ssh_config": ssh_cfg,
            "remote_controller": True,
        }
    ssh_alias = _require_token(raw.get("ssh_alias"), "ssh_alias", SSH_ALIAS_RE)
    user = _require_token(raw.get("user"), "user", SLURM_TOKEN_RE)
    account = _require_token(raw.get("account"), "account", SLURM_TOKEN_RE)
    gpu_part = _require_token(raw.get("gpu_partition"), "gpu_partition", SLURM_TOKEN_RE)
    cpu_part = str(raw.get("cpu_partition") or "").strip()
    if cpu_part and not SLURM_TOKEN_RE.fullmatch(cpu_part):
        raise HpccError("Invalid HPCC config field 'cpu_partition'.")
    gres = _require_token(raw.get("gres") or "gpu:1", "gres", SLURM_TOKEN_RE)
    if _parse_gpu_count(gres) != 1:
        raise HpccError(f"HPCC config gres must request strictly 1 GPU per job (got {gres!r}).")
    remote_root = str(raw.get("remote_root") or "").strip()
    if not remote_root or not remote_root.startswith("/"):
        raise HpccError("HPCC config 'remote_root' must be an absolute remote path.")
    remote_state = str(raw.get("remote_state_dir") or f"{remote_root.rstrip('/')}/tegpu-hpcc-state").strip()
    if not remote_state.startswith("/"):
        raise HpccError("HPCC config 'remote_state_dir' must be an absolute remote path.")
    tunnel_mode = str(raw.get("tunnel_mode") or "proxyjump").strip().lower()
    if tunnel_mode not in ("proxyjump", "bastion"):
        raise HpccError("HPCC config 'tunnel_mode' must be 'proxyjump' or 'bastion'.")
    models = raw.get("models")
    if not isinstance(models, dict) or not models:
        raise HpccError("HPCC config must define a non-empty 'models' mapping.")
    cfg = dict(raw)
    cfg.update({
        "cluster_name": str(raw.get("cluster_name") or "hpcc").strip() or "hpcc",
        "ssh_alias": ssh_alias,
        "user": user,
        "account": account,
        "gpu_partition": gpu_part,
        "cpu_partition": cpu_part,
        "gres": gres,
        "gpu_label": str(raw.get("gpu_label") or f"{raw.get('gpu_type') or 'GPU'} (HPCC)").strip(),
        "gpu_vram_gb": int(raw.get("gpu_vram_gb") or 48),
        "max_gpus": max(1, int(raw.get("max_gpus") or 1)),
        "cpus_per_gpu": max(1, int(raw.get("cpus_per_gpu") or 8)),
        "mem_gb": max(8, int(raw.get("mem_gb") or 64)),
        "remote_root": remote_root,
        "remote_state_dir": remote_state,
        "tunnel_mode": tunnel_mode,
        "default_nice": int(raw.get("default_nice") if raw.get("default_nice") is not None else 15000),
        "default_hours": float(raw.get("default_hours") or 4.0),
        "idle_minutes": int(raw.get("idle_minutes") if raw.get("idle_minutes") is not None else 20),
        "yield_on_reasons": list(raw.get("yield_on_reasons") or DEFAULT_YIELD_REASONS),
        "default_model": str(raw.get("default_model") or next(iter(models))).strip(),
        "models": models,
    })
    return cfg


def resolve_tier_nice(tier: str, nice_override: int | None = None, cfg: dict[str, Any] | None = None) -> tuple[str, int]:
    raw_t = str(tier or "agent").strip().lower()
    t = TIER_ALIASES.get(raw_t, raw_t)
    if t not in PRIORITY_TIERS:
        raise HpccError(f"Unknown priority tier {tier!r} (allowed: priority1, priority2, agent).")
    lo, hi, default_n = PRIORITY_TIERS[t]
    if nice_override is None:
        cfg_n = (cfg or {}).get("default_nice") if t == "agent" else None
        val = int(cfg_n) if (cfg_n is not None and lo <= int(cfg_n) <= hi) else default_n
    else:
        val = int(nice_override)
    if not lo <= val <= hi:
        raise HpccError(
            f"Priority tier {t!r} requires --nice in [{lo}, {hi}] (got {val})."
        )
    return t, val


def _tier_rank(nice: int) -> int:
    # Priority #1: nice 0..200; Priority #2: nice 500..2000 (<=2000); Priority #3: >2000 (default 15000).
    if nice <= 200:
        return 1
    if nice <= 2000:
        return 2
    return 3


def _parse_gpu_count(gres_str: str) -> int:
    if not gres_str or gres_str.upper() in ("N/A", "(NULL)", "NONE"):
        return 0
    total = 0
    for m in re.finditer(r"gpu(?::[^:,]+)?(?::(\d+))?", gres_str):
        total += int(m.group(1)) if m.group(1) else 1
    return total


def parse_mem_gb(mem: str) -> float:
    m = re.match(r"^([\d.]+)\s*([KMGT]?B?)$", str(mem or "").strip().upper())
    if not m:
        return 0.0
    val, unit = float(m.group(1)), m.group(2).rstrip("B")
    return {"": val / 1024.0, "K": val / (1024.0 ** 2), "M": val / 1024.0, "G": val, "T": val * 1024.0}.get(unit, val)


def parse_squeue_lines(raw: str) -> list[dict[str, Any]]:
    """Parse 10..13 pipe-delimited squeue lines (%i|%P|%j|%T|%M|%l|%b|%C|%m|%R|%u|%Q|%y)."""
    rows: list[dict[str, Any]] = []
    for line in (raw or "").splitlines():
        line = line.strip()
        if not line or line.startswith("JOBID|"):
            continue
        parts = line.split("|")
        if len(parts) < 10:
            continue
        jid, part, name, state, elapsed, tlim, gres, cpus_s, mem, reason = parts[:10]
        user = parts[10].strip() if len(parts) > 10 else ""
        prio_s = parts[11].strip() if len(parts) > 11 else ""
        nice_s = parts[12].strip() if len(parts) > 12 else ""
        try:
            cpus = int(cpus_s)
        except ValueError:
            cpus = 0
        try:
            prio = int(prio_s) if prio_s else None
        except ValueError:
            prio = None
        try:
            nice_val = int(nice_s) if nice_s else None
        except ValueError:
            nice_val = None
        clean_reason = reason.strip().strip("()")
        gpus = _parse_gpu_count(gres)
        rows.append({
            "job_id": jid.strip(),
            "partition": part.strip(),
            "name": name.strip(),
            "state": state.strip().upper(),
            "elapsed": elapsed.strip(),
            "time_limit": tlim.strip(),
            "gres": gres.strip(),
            "cpus": cpus,
            "mem": mem.strip(),
            "reason": clean_reason,
            "user": user,
            "priority": prio,
            "nice": nice_val,
            "gpus_requested": gpus,
            "gpus_allocated": gpus if state.strip().upper() == "RUNNING" else 0,
        })
    return rows


def parse_scontrol_nodes(raw: str) -> dict[str, Any]:
    """Parse one or more `scontrol show node` stanzas across all partition GPU nodes."""
    blocks = re.split(r"(?m)(?=^NodeName=)", raw or "")
    nodes: list[dict[str, Any]] = []
    total_cfg_gpus = 0
    total_alloc_gpus = 0
    total_free_cpus = 0
    total_free_mem_gb = 0.0
    for blk in blocks:
        m_name = re.search(r"NodeName=(\S+)", blk)
        if not m_name:
            continue
        cfg_g = re.search(r"CfgTRES=[^\s]*gres/gpu=(\d+)", blk)
        alloc_g = re.search(r"AllocTRES=[^\s]*gres/gpu=(\d+)", blk)
        cpu_ef = re.search(r"CPUEfctv=(\d+)", blk)
        cpu_al = re.search(r"CPUAlloc=(\d+)", blk)
        real_m = re.search(r"RealMemory=(\d+)", blk)
        alloc_m = re.search(r"AllocMem=(\d+)", blk)
        state_m = re.search(r"State=(\S+)", blk)
        cfg_gpus = int(cfg_g.group(1)) if cfg_g else 0
        alloc_gpus = int(alloc_g.group(1)) if alloc_g else 0
        free_gpus = max(0, cfg_gpus - alloc_gpus)
        free_cpus = max(0, (int(cpu_ef.group(1)) - int(cpu_al.group(1))) if (cpu_ef and cpu_al) else 0)
        free_mem_gb = max(0.0, ((int(real_m.group(1)) - int(alloc_m.group(1))) / 1024.0) if (real_m and alloc_m) else 0.0)
        state_s = state_m.group(1) if state_m else "UNKNOWN"
        idle_gpus = free_gpus
        # DOWN, FAIL and MAINT cannot take a new job. DRAIN cannot either, but the
        # idle count stays visible: a stuck drain still has GPUs that are not allocated.
        unschedulable = any(bad in state_s.upper() for bad in ("DOWN", "DRAIN", "FAIL", "MAINT"))
        if unschedulable:
            free_gpus = 0
        total_cfg_gpus += cfg_gpus
        total_alloc_gpus += alloc_gpus
        total_free_cpus += free_cpus
        total_free_mem_gb += free_mem_gb
        nodes.append({
            "node": m_name.group(1),
            "state": state_s,
            "cfg_gpus": cfg_gpus,
            "alloc_gpus": alloc_gpus,
            "free_gpus": free_gpus,
            "idle_gpus": idle_gpus,
            "schedulable": not unschedulable,
            "free_cpus": free_cpus,
            "free_mem_gb": round(free_mem_gb, 2),
        })
    return {
        "nodes": nodes,
        "physical_total_gpus": total_cfg_gpus,
        "physical_alloc_gpus": total_alloc_gpus,
        "physical_free_gpus": sum(n["free_gpus"] for n in nodes),
        "physical_free_cpus": total_free_cpus,
        "physical_free_mem_gb": round(total_free_mem_gb, 2),
    }


def _forward_to_controller(cfg: dict[str, Any], argv: list[str], *, runner=None) -> int:
    """Forward HPCC CLI commands from a thin client to the designated controller host over SSH."""
    remote_cmd = shlex.join([cfg["controller_bin"], "hpcc", *argv])
    ssh_cfg = os.environ.get("TEGPU_SSH_CONFIG", "").strip() or str(cfg.get("ssh_config") or "").strip()
    cmd = ["ssh", "-T", *SSH_BASE_OPTS]
    if ssh_cfg:
        cmd += ["-F", ssh_cfg]
    cmd += ["--", cfg["controller_ssh"], remote_cmd]
    if runner is not None:
        return int(runner(cmd))
    proc = subprocess.run(cmd, stdin=subprocess.DEVNULL)
    return int(proc.returncode)


def _ssh_run(cfg: dict[str, Any], remote_bash: str, *, timeout: int = 35, stdin_text: str | None = None) -> subprocess.CompletedProcess[str]:
    cmd = ["ssh", "-T", *SSH_BASE_OPTS, cfg["ssh_alias"], f"bash -lc {shlex.quote(remote_bash)}"]
    return subprocess.run(
        cmd,
        input=stdin_text,
        stdin=None if stdin_text is not None else subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=timeout,
    )


def parse_probe_bundle(cfg: dict[str, Any], stdout: str) -> dict[str, Any]:
    sections: dict[str, list[str]] = {}
    cur = None
    for line in (stdout or "").splitlines():
        m = re.fullmatch(r"===TEGPU_SEC:([A-Z_]+)===", line.strip())
        if m:
            cur = m.group(1)
            sections[cur] = []
        elif cur is not None:
            sections[cur].append(line)
    required_secs = ("SINFO", "USER_SQUEUE", "PART_SQUEUE", "SCONTROL", "END")
    missing = [s for s in required_secs if s not in sections]
    if missing:
        raise HpccError(f"Incomplete SLURM probe output (missing {missing}).")

    user_jobs = parse_squeue_lines("\n".join(sections["USER_SQUEUE"]))
    part_jobs = parse_squeue_lines("\n".join(sections["PART_SQUEUE"]))
    nodes_info = parse_scontrol_nodes("\n".join(sections["SCONTROL"]))
    if not nodes_info["nodes"]:
        raise HpccError(f"No GPU compute nodes discovered in partition {cfg['gpu_partition']!r}.")

    quota_gpus = int(cfg["max_gpus"])
    quota_cpus = int(cfg.get("max_cpus") or 32)
    sacct_txt = "\n".join(sections.get("SACCTMGR", []))
    m_g = re.search(r"gres/gpu=(\d+)", sacct_txt)
    if m_g:
        quota_gpus = int(m_g.group(1))
    m_c = re.search(r"cpu=(\d+)", sacct_txt)
    if m_c:
        quota_cpus = int(m_c.group(1))

    gpu_part = cfg["gpu_partition"]
    busy_user_gpus = sum(j["gpus_allocated"] for j in user_jobs if j["state"] == "RUNNING" and j["partition"] == gpu_part)
    user_quota_free_gpus = max(0, quota_gpus - busy_user_gpus)
    physical_free_gpus = int(nodes_info["physical_free_gpus"])
    available_gpus = min(user_quota_free_gpus, physical_free_gpus)
    node_rows = nodes_info["nodes"]
    node_draining = any("DRAIN" in str(n.get("state") or "").upper() for n in node_rows)
    idle_while_unschedulable = sum(
        int(n.get("idle_gpus") or 0) for n in node_rows if not n.get("schedulable", True)
    )

    return {
        "ok": True,
        "probe_ok": True,
        "checked_utc": _utc_now(),
        "cluster": cfg["cluster_name"],
        "gpu_partition": gpu_part,
        "quota_gpus": quota_gpus,
        "quota_cpus": quota_cpus,
        "busy_user_gpus": busy_user_gpus,
        "user_quota_free_gpus": user_quota_free_gpus,
        "physical_total_gpus": nodes_info["physical_total_gpus"],
        "physical_free_gpus": physical_free_gpus,
        "available_gpus": available_gpus,
        "node_draining": node_draining,
        "idle_gpus_while_unschedulable": idle_while_unschedulable,
        "nodes": nodes_info["nodes"],
        "user_jobs": user_jobs,
        "partition_jobs": part_jobs,
    }


def probe_live(cfg: dict[str, Any], *, runner=None) -> dict[str, Any]:
    """Single-RTT dual-quota + dynamic physical-node SLURM probe (fail-closed)."""
    gpu_part = cfg["gpu_partition"]
    user = cfg["user"]
    fmt = "%i|%P|%j|%T|%M|%l|%b|%C|%m|%R|%u|%Q|%y"
    script = (
        f"set -o pipefail\n"
        f"echo ===TEGPU_SEC:SINFO===\n"
        f"sinfo -p {shlex.quote(gpu_part)} -h -o '%N|%P|%a|%G|%c|%m'\n"
        f"echo ===TEGPU_SEC:USER_SQUEUE===\n"
        f"squeue -u {shlex.quote(user)} -h -o {shlex.quote(fmt)}\n"
        f"echo ===TEGPU_SEC:PART_SQUEUE===\n"
        f"squeue -p {shlex.quote(gpu_part)} -h -o {shlex.quote(fmt)}\n"
        f"echo ===TEGPU_SEC:SACCTMGR===\n"
        f"sacctmgr -n -P show assoc user={shlex.quote(user)} format=Account,User,GrpTRES,MaxTRESPerUser 2>/dev/null || true\n"
        f"echo ===TEGPU_SEC:SCONTROL===\n"
        f"NODES=$(sinfo -p {shlex.quote(gpu_part)} -h -o '%N' | paste -sd, -)\n"
        f"[ -n \"$NODES\" ] && scontrol show node \"$NODES\"\n"
        f"echo ===TEGPU_SEC:END===\n"
    )
    run_fn = runner or _ssh_run
    try:
        res = run_fn(cfg, script, timeout=40)
        if res.returncode != 0 or "command not found" in (res.stdout + res.stderr):
            raise HpccError(f"SLURM probe failed (rc={res.returncode}): {(res.stderr or res.stdout)[:300]}")
        return parse_probe_bundle(cfg, res.stdout)
    except Exception as exc:
        return {
            "ok": False,
            "probe_ok": False,
            "checked_utc": _utc_now(),
            "cluster": cfg["cluster_name"],
            "gpu_partition": gpu_part,
            "available_gpus": 0,
            "user_quota_free_gpus": 0,
            "physical_free_gpus": 0,
            "nodes": [],
            "user_jobs": [],
            "partition_jobs": [],
            "error": str(exc)[:400],
        }


def _is_higher_priority_pending(pending: dict[str, Any], running_nice: int, yield_reasons: tuple[str, ...]) -> tuple[bool, str]:
    reason = str(pending.get("reason") or "")
    if any(reason.startswith(ign) for ign in IGNORED_PENDING_REASONS):
        return False, ""
    r_rank = _tier_rank(running_nice)
    # Priority #1 (nice 0..200) is never displaced or auto-yielded.
    if r_rank == 1:
        return False, ""
    p_nice = pending.get("nice")
    p_rank = _tier_rank(int(p_nice)) if p_nice is not None else None
    higher_tier = (p_rank is not None and p_rank < r_rank)
    # Reason explicitly indicates user/association quota contention (e.g. AssocGrpGRES)
    if any(r.lower() in reason.lower() for r in yield_reasons):
        if higher_tier or (p_rank is None and r_rank == 3):
            return True, f"pending job {pending['job_id']} ({pending['name']}) waiting on {reason}"
    # Tier-3 (nice >= 15000) yields when a higher-priority tier job of the same user waits for GPU/Resources/Priority
    if r_rank == 3 and higher_tier and reason in ("Resources", "Priority", *yield_reasons):
        return True, f"higher-priority job {pending['job_id']} ({pending['name']}, nice={p_nice}) pending ({reason})"
    return False, ""


def evaluate_yield(cfg: dict[str, Any], probe: dict[str, Any], *, owned_job_ids: set[str] | None = None) -> dict[str, Any]:
    """Evaluate priority yield status: which running IM-owned HPCC jobs must yield."""
    if not probe.get("probe_ok"):
        return {"ok": False, "should_yield": False, "error": probe.get("error"), "victims": [], "blockers": []}
    gpu_part = cfg["gpu_partition"]
    user = cfg["user"]
    yield_reasons = tuple(cfg.get("yield_on_reasons") or DEFAULT_YIELD_REASONS)
    owned_ids = set(owned_job_ids or ())
    user_jobs = probe.get("user_jobs") or []
    pending_gpu = [
        j for j in user_jobs
        if j["state"] == "PENDING"
        and j["partition"] == gpu_part
        and j["gpus_requested"] > 0
        and (not j["user"] or j["user"] == user)
    ]
    our_running = [
        j for j in user_jobs
        if j["state"] in ("RUNNING", "CONFIGURING")
        and j["partition"] == gpu_part
        and (j["name"].startswith(JOB_NAME_PREFIX) or j["job_id"] in owned_ids)
    ]

    victims: list[dict[str, Any]] = []
    blockers: list[dict[str, Any]] = []
    for pj in pending_gpu:
        hit, why = _is_higher_priority_pending(pj, 15000, yield_reasons)
        if hit:
            blockers.append({"job_id": pj["job_id"], "name": pj["name"], "nice": pj["nice"], "reason": pj["reason"], "why": why})

    for rj in our_running:
        r_nice = rj["nice"] if rj["nice"] is not None else 15000
        for pj in pending_gpu:
            hit, why = _is_higher_priority_pending(pj, r_nice, yield_reasons)
            if hit:
                victims.append({
                    "job_id": rj["job_id"],
                    "name": rj["name"],
                    "nice": r_nice,
                    "trigger_job_id": pj["job_id"],
                    "trigger_name": pj["name"],
                    "trigger_reason": pj["reason"],
                    "why": why,
                })
                break

    return {
        "ok": True,
        "should_yield": bool(victims),
        "tier3_launch_blocked": bool(blockers),
        "victims": victims,
        "blockers": blockers,
    }


def list_state_records() -> list[dict[str, Any]]:
    root = state_dir()
    if not root.is_dir() or root.is_symlink():
        return []
    out: list[dict[str, Any]] = []
    for p in sorted(root.glob("tegpu-*.json")):
        if not RENTAL_ID_RE.fullmatch(p.stem):
            continue
        try:
            rec = _read_private_json(p)
            if rec.get("id") == p.stem:
                if str(rec.get("state") or "") == "running":
                    # A running GPU is never queued, even if it waited first.
                    rec["queued_for_gpu"] = False
                out.append(rec)
        except HpccError:
            continue
    return out


def has_active_instances() -> bool:
    return any(r.get("state") not in ("stopped", "yielded") for r in list_state_records())


def has_instance(rental_id: str) -> bool:
    if not RENTAL_ID_RE.fullmatch(str(rental_id or "")):
        return False
    return (state_dir() / f"{rental_id}.json").is_file()


def _resolve_model_entry(cfg: dict[str, Any], model_key: str | None) -> tuple[str, dict[str, Any]]:
    key = str(model_key or cfg["default_model"]).strip()
    models = cfg["models"]
    if key in models:
        return key, dict(models[key])
    for k, v in models.items():
        if isinstance(v, dict) and str(v.get("model_id") or "") == key:
            return k, dict(v)
    raise HpccError(f"Unknown HPCC model {key!r}. Configured: {', '.join(sorted(models))}")


def _parse_ram_kv_gib(raw: Any) -> int | None:
    if raw is None:
        return None
    if isinstance(raw, bool):
        raise HpccError("Invalid --ram-kv-cache-gib value.")
    if isinstance(raw, int):
        if raw == -1:
            return None
        if 0 <= raw <= 512:
            return raw
        raise HpccError("--ram-kv-cache-gib must be auto, 0 (off), or 1..512 GiB.")
    s = str(raw).strip().lower()
    if s in ("", "auto"):
        return None
    if s in ("off", "none"):
        return 0
    m = re.fullmatch(r"([0-9]{1,7})(?:\s*(g|gb|gib|m|mb|mib))?", s)
    if m:
        num = int(m.group(1))
        unit = m.group(2) or "g"
        gib = int(round(num / 1024.0)) if unit.startswith("m") else num
        if 0 <= gib <= 512:
            return gib
    raise HpccError("--ram-kv-cache-gib must be auto, 0 (off), or 1..512 GiB.")


def _evaluate_model_vram(
    cfg: dict[str, Any],
    model_key: str,
    mcfg: dict[str, Any],
    slots: int,
    ctx: int,
    *,
    ram_kv_cache_gib: int | None = None,
) -> dict[str, Any]:
    if __package__:
        from . import tegpu_presets as presets
    else:
        import tegpu_presets as presets
    preset_model = str(mcfg.get("preset_model") or model_key)
    kv_pool = int(mcfg.get("kv_pool") or max(ctx, min(ctx * slots, 1048576)))
    eval_cfg: dict[str, Any] = {
        "inference_engine": mcfg.get("engine") or "llama.cpp",
        "slots": slots,
        "ctx": ctx,
        "kv_pool": kv_pool,
        "output_limit": min(8192, max(2048, ctx // 4)),
        "idle_timeout": int(cfg.get("idle_minutes", 20)),
    }
    if ram_kv_cache_gib is not None:
        eval_cfg["ram_kv_cache_gib"] = int(ram_kv_cache_gib)
    return presets.evaluate_config(
        None,
        preset_model,
        eval_cfg,
        vram_gb=float(cfg["gpu_vram_gb"]),
        ram_gb=float(cfg["mem_gb"]),
        gpu_label=cfg["gpu_label"],
        vendor="hpcc",
    )


def check_remote_artifacts(cfg: dict[str, Any], mcfg: dict[str, Any], *, runner=None) -> list[str]:
    """Verify required binary + model files exist on the cluster BEFORE sbatch."""
    checks: list[tuple[str, str]] = []
    bin_path = str(mcfg.get("bin") or "").strip()
    if not bin_path:
        return ["missing 'bin' path in hpcc.json model config"]
    checks.append(("-x", bin_path))
    for field in ("slab", "tokenizer", "checkpoint", "ple_file"):
        val = str(mcfg.get(field) or "").strip()
        if val:
            checks.append(("-r", val))
    for opt in ("sidecar", "drafter"):
        val = str(mcfg.get(opt) or "").strip()
        if val:
            checks.append(("-r", val))
    lines = []
    for flag, path in checks:
        lines.append(f"[ {flag} {shlex.quote(path)} ] || echo MISSING:{path}")
    lines.append("echo ARTIFACT_CHECK_DONE")
    run_fn = runner or _ssh_run
    res = run_fn(cfg, "\n".join(lines), timeout=25)
    if res.returncode != 0 or "ARTIFACT_CHECK_DONE" not in res.stdout:
        raise HpccError(f"Could not verify remote artifacts before sbatch: {(res.stderr or res.stdout)[:300]}")
    return [ln.split("MISSING:", 1)[1].strip() for ln in res.stdout.splitlines() if ln.startswith("MISSING:")]


def build_sbatch_script(
    cfg: dict[str, Any],
    *,
    rental_id: str,
    job_name: str,
    model_key: str,
    mcfg: dict[str, Any],
    nice: int,
    hours: float,
    slots: int,
    ctx: int,
    ram_kv_cache_mib: int | None = None,
) -> str:
    """Render a self-contained loopback-only 1-GPU SLURM serving script."""
    total_sec = max(300, int(round(hours * 3600)))
    hh, rem = divmod(total_sec, 3600)
    mm, ss = divmod(rem, 60)
    time_str = f"{hh:02d}:{mm:02d}:{ss:02d}"
    remote_state = cfg["remote_state_dir"].rstrip("/")
    ready_file = f"{remote_state}/{rental_id}.ready.json"
    log_file = f"{remote_state}/{rental_id}-slurm-%j.log"
    model_log = f"{remote_state}/{rental_id}-server.log"
    engine = str(mcfg.get("engine") or "llama.cpp").strip()
    engine_key = engine.lower().replace("_", "-")
    # TEServe is the HPCC serving engine. TESolo is the harness, not a second server.
    # Older config names that start with the harness prefix are the same engine.
    teserve = engine_key in {"teserve", "te-serve", "custom-slab"} or engine_key.startswith("tesolo-")
    bin_path = str(mcfg["bin"])
    model_id = str(mcfg.get("model_id") or model_key)
    base_port = int(mcfg.get("base_port") or 8080)
    ld_path = str(mcfg.get("ld_library_path") or "").strip()
    extra_args = [str(x) for x in (mcfg.get("extra_args") or [])]
    has_slab = bool(mcfg.get("slab") and mcfg.get("tokenizer"))
    has_checkpoint = bool(mcfg.get("checkpoint") and mcfg.get("ple_file"))

    if teserve and has_slab and not has_checkpoint:
        srv_cmd = [bin_path, "--slab", str(mcfg["slab"]), "--tokenizer", str(mcfg["tokenizer"]),
                   "--host", "127.0.0.1", "--port", "$PORT", "--slots", str(slots), "--ctx", str(ctx)]
        if mcfg.get("sidecar"):
            srv_cmd += ["--kv-sidecar", str(mcfg["sidecar"])]
        if mcfg.get("drafter"):
            srv_cmd += ["--drafter-v3", str(mcfg["drafter"])]
        if ram_kv_cache_mib is not None and "--ram-kv-cache-mib" not in extra_args:
            srv_cmd += ["--ram-kv-cache-mib", str(max(0, int(ram_kv_cache_mib)))]
        srv_cmd += extra_args
    elif teserve and has_checkpoint or (has_checkpoint and not has_slab):
        srv_cmd = [bin_path, "--checkpoint", str(mcfg["checkpoint"]), "--ple-file", str(mcfg["ple_file"]),
                   "--host", "127.0.0.1", "--port", "$PORT", "--slots", str(slots), "--context", str(ctx), "--serve"]
        srv_cmd += extra_args
    elif engine_key in ("llamacpp", "llama.cpp", "llama-server", "gguf"):
        srv_cmd = [bin_path, "-m", str(mcfg.get("model_path") or mcfg.get("slab") or model_id),
                   "--host", "127.0.0.1", "--port", "$PORT", "-np", str(slots), "-c", str(ctx)]
        if ram_kv_cache_mib is not None and "--ram-kv-cache-mib" not in extra_args:
            srv_cmd += ["--ram-kv-cache-mib", str(max(0, int(ram_kv_cache_mib)))]
        srv_cmd += extra_args
    else:
        raise HpccError(f"Unsupported HPCC serving engine {engine!r}.")

    quoted_cmd = " ".join("\"$PORT\"" if tok == "$PORT" else shlex.quote(tok) for tok in srv_cmd)
    ld_line = f"export LD_LIBRARY_PATH={shlex.quote(ld_path)}:${{LD_LIBRARY_PATH:-}}" if ld_path else ""

    return "\n".join([
        "#!/bin/bash",
        f"#SBATCH --job-name={job_name}",
        f"#SBATCH --account={cfg['account']}",
        f"#SBATCH --partition={cfg['gpu_partition']}",
        f"#SBATCH --gres={cfg['gres']}",
        f"#SBATCH --cpus-per-task={int(cfg['cpus_per_gpu'])}",
        f"#SBATCH --mem={int(cfg['mem_gb'])}G",
        f"#SBATCH --time={time_str}",
        f"#SBATCH --nice={int(nice)}",
        "#SBATCH --signal=B:TERM@120",
        f"#SBATCH --output={log_file}",
        "",
        "set -euo pipefail",
        "umask 077",
        f"mkdir -p {shlex.quote(remote_state)}",
        "export OMP_NUM_THREADS=4 MKL_NUM_THREADS=4 NUMEXPR_NUM_THREADS=4",
        ld_line,
        "SERVER_PID=\"\"",
        f"READY_FILE={shlex.quote(ready_file)}",
        "cleanup() {",
        "  rm -f \"$READY_FILE\" 2>/dev/null || true",
        "  if [ -n \"$SERVER_PID\" ] && kill -0 \"$SERVER_PID\" 2>/dev/null; then",
        "    kill -TERM \"$SERVER_PID\" 2>/dev/null || true",
        "    wait \"$SERVER_PID\" 2>/dev/null || true",
        "  fi",
        "}",
        "trap cleanup EXIT TERM INT",
        "",
        "PY=$(command -v python3.12 || command -v python3)",
        f"PORT=$(\"$PY\" - {base_port} <<'PYEOF'",
        "import socket, sys",
        "p = int(sys.argv[1])",
        "while p < 65000:",
        "    s = socket.socket()",
        "    try:",
        "        s.bind((\"127.0.0.1\", p)); s.close(); print(p); break",
        "    except OSError:",
        "        p += 1",
        "PYEOF",
        ")",
        f"MODEL_LOG={shlex.quote(model_log)}",
        f"{quoted_cmd} > \"$MODEL_LOG\" 2>&1 &",
        "SERVER_PID=$!",
        "",
        "READY=0",
        "for _ in $(seq 1 180); do",
        "  if ! kill -0 \"$SERVER_PID\" 2>/dev/null; then",
        "    tail -n 40 \"$MODEL_LOG\" >&2 || true",
        "    exit 3",
        "  fi",
        "  if curl -sf \"http://127.0.0.1:${PORT}/health\" >/dev/null 2>&1 || curl -sf \"http://127.0.0.1:${PORT}/v1/health\" >/dev/null 2>&1 || curl -sf \"http://127.0.0.1:${PORT}/v1/models\" >/dev/null 2>&1; then",
        "    READY=1",
        "    break",
        "  fi",
        "  sleep 2",
        "done",
        "[ \"$READY\" -eq 1 ] || { echo \"health check timeout\" >&2; exit 4; }",
        "",
        "HOST_SHORT=$(hostname -s)",
        f"\"$PY\" - \"$READY_FILE\" \"$HOST_SHORT\" \"$PORT\" \"${{SLURM_JOB_ID:-}}\" {shlex.quote(model_id)} <<'PYEOF'",
        "import json, os, sys",
        "dst, host, port, jid, model = sys.argv[1:6]",
        "tmp = dst + \".tmp\"",
        "with open(tmp, \"w\", encoding=\"utf-8\") as fh:",
        "    json.dump({\"host\": host, \"port\": int(port), \"slurm_job_id\": jid, \"model\": model}, fh)",
        "os.replace(tmp, dst)",
        "PYEOF",
        "wait \"$SERVER_PID\"",
        "",
    ])


def _alias_login(cfg: dict[str, Any]) -> list[str]:
    """Login for the compute node: the cluster user and the key of the ssh alias. `-J alias node` applies the alias to the jump host only,
    so without this the node is asked for the local user name and no key is offered."""
    user, keys = str(cfg.get("user") or ""), []
    try:
        out = subprocess.run(["ssh", "-G", cfg["ssh_alias"]], stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.SubprocessError):
        out = ""
    for ln in out.splitlines():
        k, _, v = ln.partition(" ")
        if k == "user" and not user:
            user = v.strip()
        elif k == "identityfile" and os.path.isfile(os.path.expanduser(v.strip())):
            keys.append(os.path.expanduser(v.strip()))
    return [*(["-l", user] if user else []), *(["-o", "IdentitiesOnly=yes"] if keys else []), *(x for k in keys for x in ("-i", k))]


def build_tunnel_cmd(cfg: dict[str, Any], *, local_port: int, compute_node: str, remote_port: int) -> list[str]:
    """Private loopback-only SSH tunnel to compute node."""
    if not SLURM_TOKEN_RE.fullmatch(compute_node):
        raise HpccError(f"Invalid compute node hostname {compute_node!r}.")
    if cfg["tunnel_mode"] == "bastion":
        return [
            "ssh", "-N", "-T", *SSH_BASE_OPTS,
            "-o", "ExitOnForwardFailure=yes",
            "-L", f"127.0.0.1:{int(local_port)}:{compute_node}:{int(remote_port)}",
            cfg["ssh_alias"],
        ]
    return [
        "ssh", "-N", "-T", *SSH_BASE_OPTS,
        "-o", "ExitOnForwardFailure=yes",
        "-J", cfg["ssh_alias"],
        *_alias_login(cfg),
        "-L", f"127.0.0.1:{int(local_port)}:127.0.0.1:{int(remote_port)}",
        compute_node,
    ]


def _pick_local_port() -> int:
    for _ in range(32):
        port = 24000 + secrets.randbelow(30000)
        s = socket.socket()
        try:
            s.bind(("127.0.0.1", port))
            return port
        except OSError:
            continue
        finally:
            s.close()
    raise HpccError("Could not allocate a free loopback port for SSH tunnel.")


# A full GPU node, or an account that already holds its GPU quota, is not a failed
# launch. SLURM accepts the job and starts it when a GPU frees. Launch HPCC keeps
# that queued job instead of failing the press.
LAUNCH_RETRY_ATTEMPTS = 4
LAUNCH_RETRY_PAUSE_S = 3.0
MIN_QUEUE_WAIT_S = 6 * 3600.0


def launch_wait_reason(probe: dict[str, Any]) -> str | None:
    """Return why submit must stop, or None when the job should be submitted.

    A full node or a full account quota still submits. SLURM queues the job and
    starts it when a GPU frees. Only a failed probe stops the press.
    """
    if not probe.get("probe_ok"):
        return f"HPCC SLURM probe failed (fail-closed): {probe.get('error')}"
    return None


def _needs_gpu_queue(probe: dict[str, Any]) -> bool:
    if not probe.get("probe_ok"):
        return False
    if "physical_free_gpus" in probe and int(probe.get("physical_free_gpus") or 0) < 1:
        return True
    if "user_quota_free_gpus" in probe and int(probe.get("user_quota_free_gpus") or 0) < 1:
        return True
    return False


# SLURM answers at once when a node is draining, even if most of its GPUs are idle.
# Launch must not turn that into an error. It keeps submitting until one is accepted.
SUBMIT_RETRY_PAUSE_S = 20.0


def _allocation_refused(text: str) -> bool:
    low = (text or "").lower()
    return "not available" in low or "requested node configuration" in low or "drained" in low


def _wait_message(probe: dict[str, Any]) -> str:
    idle = int(probe.get("idle_gpus_while_unschedulable") or 0)
    if probe.get("node_draining"):
        if idle == 1:
            return "Waiting for a GPU. 1 GPU is idle while the node drains. This keeps trying."
        if idle > 1:
            return f"Waiting for a GPU. {idle} GPUs are idle while the node drains. This keeps trying."
        return "Waiting for a GPU. The node is draining, so this keeps trying until one can start."
    return "Waiting for a GPU. This keeps trying until one can start."


def _public_record(rec: dict[str, Any]) -> dict[str, Any]:
    """Launch replies stay small. The script stays in the private state file."""
    out = {key: value for key, value in rec.items() if key != "sbatch_script"}
    if str(out.get("state") or "") == "running":
        # A running GPU is never queued, even if it waited for one first.
        out["queued_for_gpu"] = False
        out.pop("message", None)
    out["ok"] = True
    return out


def _supervisor_env() -> dict[str, str]:
    """Env for the detached supervisor. A missing session bus must not cancel the job."""
    env = os.environ.copy()
    uid = os.getuid()
    bus = f"/run/user/{uid}/bus"
    configured = str(env.get("DBUS_SESSION_BUS_ADDRESS") or "")
    socket = ""
    if configured.startswith("unix:path="):
        socket = configured.split("=", 1)[1].split(",", 1)[0]
    if (not socket or not os.path.exists(socket)) and os.path.exists(bus):
        env["DBUS_SESSION_BUS_ADDRESS"] = f"unix:path={bus}"
        env["XDG_RUNTIME_DIR"] = f"/run/user/{uid}"
    return env


def preflight_keeping_on(cfg: dict[str, Any], **kwargs: Any) -> dict[str, Any]:
    """Run preflight, and keep trying when the probe or the quota check blips."""
    attempts = int(kwargs.pop("attempts", LAUNCH_RETRY_ATTEMPTS))
    pause_s = float(kwargs.pop("pause_s", LAUNCH_RETRY_PAUSE_S))
    last: Exception | None = None
    for attempt in range(max(1, attempts)):
        try:
            return preflight(cfg, **kwargs)
        except HpccError as exc:
            last = exc
            text = str(exc)
            retryable = "quota free" in text or "probe failed" in text
            if not retryable or attempt + 1 >= max(1, attempts):
                raise
            time.sleep(max(0.0, pause_s))
    assert last is not None
    raise last


def preflight(
    cfg: dict[str, Any],
    *,
    model: str | None = None,
    tier: str = "agent",
    nice: int | None = None,
    hours: float | None = None,
    slots: int | None = None,
    ctx: int | None = None,
    ram_kv_cache_gib: Any = None,
    runner=None,
    skip_remote: bool = False,
) -> dict[str, Any]:
    """Pre-flight verification BEFORE sbatch."""
    tier_name, nice_val = resolve_tier_nice(tier, nice, cfg)
    hrs = float(hours if hours is not None else cfg["default_hours"])
    if not math.isfinite(hrs) or not 0.25 <= hrs <= 48.0:
        raise HpccError("hours must be between 0.25 and 48.")
    model_key, mcfg = _resolve_model_entry(cfg, model)
    slot_n = int(slots if slots is not None else (mcfg.get("slots") or 8))
    ctx_n = int(ctx if ctx is not None else (mcfg.get("ctx") or 131072))
    if slot_n < 1 or ctx_n < 1024:
        raise HpccError("Invalid slots or context length.")

    ram_kv_gib = _parse_ram_kv_gib(ram_kv_cache_gib if ram_kv_cache_gib is not None else mcfg.get("ram_kv_cache_gib"))
    vram_eval = _evaluate_model_vram(cfg, model_key, mcfg, slot_n, ctx_n, ram_kv_cache_gib=ram_kv_gib)
    if vram_eval.get("hard_block") or vram_eval.get("fit_level") == "danger":
        raise HpccError(f"Model configuration exceeds GPU budget: {vram_eval.get('headline')}")

    probe: dict[str, Any] = {"ok": True, "probe_ok": True, "available_gpus": cfg["max_gpus"], "user_jobs": [], "partition_jobs": []}
    yld: dict[str, Any] = {"ok": True, "should_yield": False, "tier3_launch_blocked": False, "victims": [], "blockers": []}
    missing_artifacts: list[str] = []
    if not skip_remote:
        probe = probe_live(cfg, runner=runner)
        if not probe.get("probe_ok"):
            raise HpccError(f"HPCC SLURM probe failed (fail-closed): {probe.get('error')}")
        yld = evaluate_yield(cfg, probe)
        # A higher-priority job stays ahead in SLURM. Launch still submits and waits.
        # Refusing the press produced an error and no GPU.
        # A full node, or an account already at its GPU quota, still accepts the job.
        # SLURM queues it and starts it when a GPU frees. Refusing here made Launch
        # HPCC fail the press.
        blocked = launch_wait_reason(probe)
        if blocked:
            raise HpccError(blocked)
        missing_artifacts = check_remote_artifacts(cfg, mcfg, runner=runner)
        if missing_artifacts:
            raise HpccError(f"Missing remote artifacts on cluster: {', '.join(missing_artifacts)}. Nothing was submitted.")

    return {
        "ok": True,
        "cluster": cfg["cluster_name"],
        "tier": tier_name,
        "nice": nice_val,
        "hours": hrs,
        "model_key": model_key,
        "model_id": str(mcfg.get("model_id") or model_key),
        "engine": str(mcfg.get("engine") or "llama.cpp"),
        "slots": slot_n,
        "ctx": ctx_n,
        "vram_eval": {
            "fit_level": vram_eval["fit_level"],
            "headline": vram_eval["headline"],
            "vram_peak_gib": vram_eval["memory"]["vram_peak_gib"],
            "vram_cap_gib": vram_eval["memory"]["vram_effective_cap_gib"],
            "swa_ring_gib": vram_eval["memory"].get("swa_ring_gib", 0.0),
            "cache_ram_gib": vram_eval["memory"].get("cache_ram_gib", 0.0),
            "ram_kv_cache_mib": vram_eval["memory"].get("ram_kv_cache_mib", 0),
        },
        "ram_kv_cache_gib": ram_kv_gib,
        "ram_kv_cache_mib": int(vram_eval["memory"].get("ram_kv_cache_mib", 0)),
        "available_gpus": probe.get("available_gpus"),
        "queued_for_gpu": _needs_gpu_queue(probe),
        "node_draining": bool(probe.get("node_draining")),
        "idle_gpus_while_unschedulable": int(probe.get("idle_gpus_while_unschedulable") or 0),
        "missing_artifacts": missing_artifacts,
        "model_cfg": mcfg,
    }


def cancel_and_confirm_slurm_job(cfg: dict[str, Any], slurm_job_id: str, *, runner=None, timeout_s: int = 60, poll_s: float = 2.0) -> dict[str, Any]:
    """Send scancel and confirm job is absent/terminal in squeue."""
    jid = str(slurm_job_id or "").strip()
    if not SLURM_JOB_ID_RE.fullmatch(jid):
        raise HpccError(f"Invalid SLURM job ID {slurm_job_id!r}.")
    run_fn = runner or _ssh_run
    res = run_fn(cfg, f"scancel {shlex.quote(jid)}", timeout=25)
    if res.returncode != 0 and "Invalid job id" not in (res.stderr or ""):
        raise HpccError(f"scancel {jid} failed: {(res.stderr or res.stdout)[:200]}")
    deadline = time.monotonic() + timeout_s
    last_state = "UNKNOWN"
    while True:
        q = run_fn(cfg, f"squeue -h -j {shlex.quote(jid)} -o '%T' 2>/dev/null || true", timeout=20)
        lines = [ln.strip().upper() for ln in (q.stdout or "").splitlines() if ln.strip()]
        if not lines or all(st in TERMINAL_SLURM_STATES for st in lines):
            return {"ok": True, "slurm_job_id": jid, "confirmed_off": True, "final_state": lines[0] if lines else "ABSENT"}
        last_state = lines[0]
        if time.monotonic() >= deadline:
            raise HpccError(f"SLURM job {jid} still in state {last_state} after scancel.")
        time.sleep(min(poll_s, max(0.05, deadline - time.monotonic())))


def _pid_alive(pid: int) -> bool:
    """True when a process with this pid exists (permission error counts)."""
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    return True


def _kill_pid(pid: int | None) -> None:
    if not isinstance(pid, int) or pid <= 1:
        return
    try:
        os.kill(pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    except OSError:
        return


def stop_instance(
    target: str,
    *,
    cfg: dict[str, Any] | None = None,
    runner=None,
    stop_reason: str = "manual",
) -> dict[str, Any]:
    """Stop one HPCC managed instance (by tegpu ID, SLURM job ID, or 'all') and confirm SLURM off."""
    c = cfg or load_config(required=True)
    assert c is not None
    recs = list_state_records()
    if target == "all":
        results = [
            stop_instance(r["id"], cfg=c, runner=runner, stop_reason=stop_reason)
            for r in recs if r.get("state") not in ("stopped", "yielded")
        ]
        return {"ok": True, "stopped": results}

    rec = next((r for r in recs if r.get("id") == target or str(r.get("slurm_job_id") or "") == target), None)
    if rec is None:
        if SLURM_JOB_ID_RE.fullmatch(str(target or "")):
            return cancel_and_confirm_slurm_job(c, target, runner=runner)
        raise HpccError(f"No HPCC instance matching {target!r}.")

    rid = rec["id"]
    stop_flag = state_dir() / f"{rid}.stop"
    try:
        stop_flag.touch()
    except OSError:
        pass
    _kill_pid(rec.get("tunnel_pid"))
    _kill_pid(rec.get("supervisor_pid"))

    confirm: dict[str, Any] = {"ok": True, "confirmed_off": True, "final_state": "NONE"}
    jid = rec.get("slurm_job_id")
    if jid and SLURM_JOB_ID_RE.fullmatch(str(jid)):
        confirm = cancel_and_confirm_slurm_job(c, str(jid), runner=runner)

    rec["stop_reason"] = stop_reason
    rec["state"] = "yielded" if stop_reason == "priority_yield" else "stopped"
    rec["stopped_utc"] = _utc_now()
    rec["confirmed_off"] = bool(confirm.get("confirmed_off"))
    rec["final_slurm_state"] = confirm.get("final_state")
    _atomic_write_json(state_dir() / f"{rid}.json", rec)
    return {"ok": True, "id": rid, "slurm_job_id": jid, **confirm}


def _endpoint_healthy(port: int, timeout: float = 4.0) -> bool:
    conn = http.client.HTTPConnection("127.0.0.1", int(port), timeout=timeout)
    try:
        conn.request("GET", "/v1/models", headers={"Accept": "application/json"})
        with conn.getresponse() as resp:
            return resp.status == 200
    except (OSError, http.client.HTTPException):
        return False
    finally:
        conn.close()


def _requests_total(port: int, timeout: float = 4.0) -> str:
    """The engine's own count of requests, or "" when it does not report one."""
    conn = http.client.HTTPConnection("127.0.0.1", int(port), timeout=timeout)
    try:
        conn.request("GET", "/metrics")
        with conn.getresponse() as resp:
            text = resp.read(200_000).decode("utf-8", "replace") if resp.status == 200 else ""
    except (OSError, http.client.HTTPException):
        return ""
    finally:
        conn.close()
    return " ".join(line for line in text.splitlines() if re.match(r"[A-Za-z0-9_:]*requests(_completed)?_total[ {]", line))


def in_use(managed: Any, row: dict[str, Any], port: int, seen: dict[str, str]) -> bool:
    """A TESolo window, an attached TEHarness lead or new requests hold the GPU.

    A hub that does not answer, for example while it restarts, proves nothing
    either way: the idle time then simply goes on counting.
    """
    if managed.with_holders(row).get("solo_windows"):
        return True
    count = _requests_total(port)
    if count and count != seen.get("requests"):
        seen["requests"] = count
        return True
    try:
        return bool(managed.attached_leads(row, managed.STATUS_TIMEOUT * 2))
    except (OSError, ValueError):
        return False


_COMMON_MANAGED_ENGINES = frozenset(("auto", "ollama", "llamacpp", "vllm"))


def _managed_engine(raw_engine: Any) -> str:
    """Map an HPCC server engine label to a cross-version managed-registry engine.

    Cluster configs (~/.config/tegpu/hpcc.json) may name custom cluster server
    binaries (or ``llama.cpp``). Returning ``"auto"`` for non-standard names
    lets ``tegpu_managed.validate()`` omit the optional ``engine`` field so
    both bundled and external Instance Manager runtimes accept registration
    while the HPCC state record keeps the exact cluster engine.
    """
    val = str(raw_engine or "").strip().lower()
    if val in ("llama.cpp", "llamacpp"):
        return "llamacpp"
    if val in _COMMON_MANAGED_ENGINES:
        return val
    return "auto"


def _start_tunnel(tunnel_cmd: list[str], stop_check) -> subprocess.Popen | None:
    """Start the loopback SSH tunnel, retrying transient spawn failures.

    A failed Popen (e.g. a momentary fork/resource error) must not kill
    the supervisor while the GPU job is still running. Retry until the
    process starts or a stop is requested.
    """
    while True:
        try:
            return subprocess.Popen(
                tunnel_cmd, stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
        except OSError:
            if stop_check():
                return None
            time.sleep(1)


def _supervise(rid: str) -> int:
    """Foreground/systemd supervisor: wait for SLURM ready, open loopback SSH tunnel, register in tegpu_managed, enforce TTL/idle/yield."""
    if __package__:
        from . import tegpu_managed as managed
    else:
        import tegpu_managed as managed

    cfg = load_config(required=True)
    assert cfg is not None
    rec_path = state_dir() / f"{rid}.json"
    stop_flag = state_dir() / f"{rid}.stop"
    rec = _read_private_json(rec_path)
    ready_remote = f"{cfg['remote_state_dir'].rstrip('/')}/{rid}.ready.json"

    stop_requested = False

    def _on_sig(*_):
        nonlocal stop_requested
        stop_requested = True

    signal.signal(signal.SIGTERM, _on_sig)
    signal.signal(signal.SIGINT, _on_sig)

    # Record the supervisor PID immediately, before any submit attempt:
    # quota and stop paths key off supervisor_pid, and a supervisor that
    # is still retrying a refused first submit must already be visible
    # as a live supervisor rather than a stale record.
    rec["supervisor_pid"] = os.getpid()
    _atomic_write_json(rec_path, rec)

    jid = str(rec.get("slurm_job_id") or "")
    if not SLURM_JOB_ID_RE.fullmatch(jid):
        # The first sbatch can be refused while a node drains. Keep submitting
        # here, outside the launch request, until SLURM accepts a job.
        accepted = _submit_until_accepted(
            cfg, rec, rec_path, stop_flag, stop_check=lambda: stop_requested,
        )
        if not accepted:
            return 0
        jid = accepted
        rec = _read_private_json(rec_path)

    rec["supervisor_pid"] = os.getpid()
    rec["state"] = "waiting_slurm"
    _atomic_write_json(rec_path, rec)

    tunnel_proc: subprocess.Popen | None = None
    registered = False
    job_ended_before_ready: dict[str, bool] = {"v": False}
    try:
        # Keep waiting through the queue until a GPU is allocated. A time
        # cap (15 minutes, then 6 hours) cancelled the pending job before
        # SLURM could start it on a busy node. Only a stop request ends
        # the wait; the rental clock starts once the model is ready.
        # A job that ends before ready (e.g. OOM because the only GPU is
        # already serving another instance) is NOT fatal: resubmit and
        # keep waiting instead of tearing the launch down.
        saved_script = str(rec.get("sbatch_script") or "")
        ready_info: dict[str, Any] | None = None
        while not stop_requested and not stop_flag.exists() and not ready_info:
            resubmit = False
            while not stop_requested and not stop_flag.exists() and not ready_info and not resubmit:
                try:
                    q = _ssh_run(
                        cfg,
                        f"ST=$(squeue -h -j {shlex.quote(jid)} -o '%T' 2>&1); RC=$?; "
                        f"echo STATE:$ST; echo SQUEUE_RC:$RC; "
                        f"[ -f {shlex.quote(ready_remote)} ] && cat {shlex.quote(ready_remote)} || true",
                        timeout=25,
                    )
                except (OSError, subprocess.SubprocessError):
                    # A short SSH outage must not end the wait. Keep polling
                    # until a stop request arrives or SLURM answers.
                    time.sleep(5)
                    continue
                if q.returncode != 0:
                    # The remote shell itself failed: SLURM did not answer.
                    # Never read this as "job gone".
                    time.sleep(5)
                    continue
                st_line = ""
                state_seen = False
                squeue_rc = None
                json_txt = ""
                for ln in (q.stdout or "").splitlines():
                    if ln.startswith("STATE:"):
                        state_seen = True
                        st_line = ln.split("STATE:", 1)[1].strip().upper()
                    elif ln.startswith("SQUEUE_RC:"):
                        try:
                            squeue_rc = int(ln.split("SQUEUE_RC:", 1)[1].strip())
                        except ValueError:
                            squeue_rc = None
                    elif ln.strip().startswith("{"):
                        json_txt = ln.strip()
                if not state_seen or squeue_rc is None:
                    # Garbled or empty SSH output: SLURM did not answer.
                    # Keep polling; only a successful query may end the wait.
                    time.sleep(5)
                    continue
                if squeue_rc != 0:
                    if "invalid job id" in (q.stdout or "").lower():
                        # SLURM purged the job: it ended before ready.
                        # Resubmit and keep waiting.
                        resubmit = True
                        break
                    # squeue itself failed (controller outage). The empty
                    # STATE is not evidence the job ended; keep polling.
                    time.sleep(5)
                    continue
                if not st_line:
                    # SLURM answered and the job is gone: it ended before
                    # ready. Resubmit and keep waiting.
                    resubmit = True
                    break
                if st_line in TERMINAL_SLURM_STATES:
                    resubmit = True
                    break
                if json_txt:
                    try:
                        parsed = json.loads(json_txt)
                    except (ValueError, TypeError):
                        # Partial write of the ready file: keep polling
                        # instead of killing the supervisor.
                        time.sleep(5)
                        continue
                    if isinstance(parsed, dict) and parsed.get("host") and parsed.get("port"):
                        ready_info = parsed
                        break
                    time.sleep(5)
                    continue
                time.sleep(5)
            if ready_info or stop_requested or stop_flag.exists() or not resubmit:
                break
            if not saved_script:
                break
            time.sleep(30)
            # The resubmitted job reuses the same ready-file path. Clear
            # the old file first so a stale ready record from the dead
            # job is never read as the new job's readiness.
            try:
                _ssh_run(cfg, f"rm -f {shlex.quote(ready_remote)}", timeout=25)
            except (OSError, subprocess.SubprocessError):
                pass
            rec["sbatch_script"] = saved_script
            _atomic_write_json(rec_path, rec)
            new_jid = _submit_until_accepted(
                cfg, rec, rec_path, stop_flag, stop_check=lambda: stop_requested,
            )
            if not new_jid:
                break
            jid = new_jid
            rec = _read_private_json(rec_path)
            rec["supervisor_pid"] = os.getpid()
            rec["state"] = "waiting_slurm"
            _atomic_write_json(rec_path, rec)
        if not ready_info:
            raise HpccError("Timed out or stopped while waiting for HPCC model server.")

        # The requested hours start when the model is up, not while the job waits.
        rec["expires"] = time.time() + float(rec.get("hours") or 1) * 3600.0
        compute_node = str(ready_info["host"])
        remote_port = int(ready_info["port"])
        local_port = _pick_local_port()
        tunnel_cmd = build_tunnel_cmd(cfg, local_port=local_port, compute_node=compute_node, remote_port=remote_port)
        tunnel_proc = _start_tunnel(tunnel_cmd, lambda: stop_requested or stop_flag.exists())
        if tunnel_proc is None:
            raise HpccError("Stopped while opening the loopback tunnel.")

        # Keep the tunnel coming up until a stop request arrives. A brief
        # SSH failure must not leave a running GPU unusable. If the SLURM
        # job itself ends before the tunnel comes up, stop instead of
        # waiting forever on a dead job.
        tunnel_ticks = 0
        while not stop_requested and not stop_flag.exists():
            if tunnel_proc.poll() is not None:
                tunnel_proc = _start_tunnel(tunnel_cmd, lambda: stop_requested or stop_flag.exists())
                if tunnel_proc is None:
                    break
            if _endpoint_healthy(local_port):
                break
            tunnel_ticks += 1
            if tunnel_ticks % 10 == 0:
                try:
                    q = _ssh_run(
                        cfg,
                        f"squeue -h -j {shlex.quote(jid)} -o '%T' 2>&1; echo RC:$?",
                        timeout=25,
                    )
                except (OSError, subprocess.SubprocessError):
                    q = None
                if q is not None and q.returncode == 0:
                    lines = [ln.strip() for ln in (q.stdout or "").splitlines() if ln.strip()]
                    state = lines[0].upper() if lines else ""
                    if not state or state in TERMINAL_SLURM_STATES or "INVALID JOB ID" in state:
                        job_ended_before_ready["v"] = True
                        raise HpccError("SLURM job ended before the loopback tunnel became healthy.")
            time.sleep(1)
        if stop_requested or stop_flag.exists():
            raise HpccError("Stopped while opening the loopback tunnel.")
        if not _endpoint_healthy(local_port):
            raise HpccError(f"Loopback tunnel 127.0.0.1:{local_port} did not become healthy.")

        endpoint_url = f"http://127.0.0.1:{local_port}/v1"
        rec.update({
            "state": "running",
            "queued_for_gpu": False,
            "compute_node": compute_node,
            "remote_port": remote_port,
            "local_port": local_port,
            "endpoint_url": endpoint_url,
            "tunnel_pid": tunnel_proc.pid,
            "ready_utc": _utc_now(),
        })
        rec.pop("registration_failed", None)
        rec.pop("stopped_utc", None)
        rec.pop("stop_reason", None)
        _atomic_write_json(rec_path, rec)

        managed_row = {
            "id": rid,
            "endpoint_url": endpoint_url,
            "gpu_id": cfg["gpu_label"],
            "model": rec["model_id"],
            "expires": rec["expires"],
            "provider": "hpcc",
            "region": cfg["cluster_name"],
            "engine": _managed_engine(rec.get("engine")),
            "vram_gb": int(cfg["gpu_vram_gb"]),
            "slots": int(rec["slots"]),
            "instance_slots": int(rec["slots"]),
            "context": int(rec["ctx"]),
            "idle_timeout": int(rec["idle_minutes"]),
            "tools": True,
        }

        last_busy = time.time()
        seen_use: dict[str, str] = {}
        with ExitStack() as stack:
            # Retry registration until a stop request arrives. A transient
            # registry failure must not leave the GPU running unusable.
            while not stop_requested and not stop_flag.exists() and not registered:
                try:
                    stack.enter_context(managed.register(managed_row))
                    registered = True
                except Exception:
                    time.sleep(5)
            if not registered:
                raise HpccError("Stopped before the instance could be registered.")
            while not stop_requested and not stop_flag.exists():
                now = time.time()
                if now >= rec["expires"]:
                    rec["stop_reason"] = "ttl_expired"
                    break
                if tunnel_proc.poll() is not None:
                    tunnel_proc = subprocess.Popen(tunnel_cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    rec["tunnel_pid"] = tunnel_proc.pid
                    _atomic_write_json(rec_path, rec)
                probe = probe_live(cfg)
                if probe.get("probe_ok"):
                    alive = any(j["job_id"] == jid and j["state"] not in TERMINAL_SLURM_STATES for j in probe["user_jobs"])
                    if not alive:
                        rec["stop_reason"] = "slurm_ended"
                        break
                    yld = evaluate_yield(cfg, probe, owned_job_ids={jid})
                    if any(v["job_id"] == jid for v in yld.get("victims", [])):
                        rec["stop_reason"] = "priority_yield"
                        break
                if in_use(managed, managed_row, local_port, seen_use):
                    last_busy = time.time()
                if rec["idle_minutes"] > 0 and (now - last_busy) > rec["idle_minutes"] * 60:
                    rec["stop_reason"] = "idle_timeout"
                    break
                time.sleep(15)
        return 0
    finally:
        if tunnel_proc is not None and tunnel_proc.poll() is None:
            tunnel_proc.terminate()
            try:
                tunnel_proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                tunnel_proc.kill()
        if registered or stop_requested or stop_flag.exists():
            # A registered instance owns teardown, and a stop request always
            # cancels the job. Registration is retried above until a stop,
            # so an unregistered exit here is a stop, not a healthy card
            # left running without a supervisor.
            try:
                cancel_and_confirm_slurm_job(cfg, jid)
                rec["confirmed_off"] = True
            except Exception as exc:
                rec["confirmed_off"] = False
                rec["teardown_error"] = str(exc)[:300]
        elif job_ended_before_ready["v"] and not registered:
            # The job died before the tunnel came up: nothing to cancel
            # and no registration was attempted. Record it as stopped,
            # not as a registration failure.
            rec["confirmed_off"] = True
            rec["stop_reason"] = "job_ended_before_ready"
        else:
            rec["confirmed_off"] = False
            rec["registration_failed"] = True
        rec["state"] = ("yielded" if rec.get("stop_reason") == "priority_yield"
                        else "stopped" if job_ended_before_ready["v"] and not registered
                        else "registration_failed" if not registered else "stopped")
        rec["stopped_utc"] = _utc_now()
        try:
            _atomic_write_json(rec_path, rec)
        except Exception:
            pass


def _extract_job_id(text: str) -> str:
    """First SLURM job ID token in sbatch output, or "".

    ``sbatch --parsable`` prints only the ID on success, but a login
    banner can precede it. Scan every whitespace/semicolon-separated
    token instead of trusting the first one.
    """
    for token in re.split(r"[\s;]+", text or ""):
        if SLURM_JOB_ID_RE.fullmatch(token):
            return token
    return ""


def _find_job_by_name(cfg: dict[str, Any], job_name: str, run_fn) -> str:
    """Find a live SLURM job by name, or "" if none is visible.

    Used after a submit whose result was lost (SSH timeout, exit 0 with
    no job ID): the job may already be queued even though the caller
    never saw its ID. Adopting it avoids submitting a duplicate.
    """
    if not job_name:
        return ""
    try:
        q = run_fn(
            cfg,
            f"squeue -u {shlex.quote(str(cfg.get('user') or ''))} -h -o '%i|%j|%T' 2>/dev/null",
            timeout=25,
        )
    except (OSError, subprocess.SubprocessError):
        return ""
    if q.returncode != 0:
        return ""
    for ln in (q.stdout or "").splitlines():
        parts = ln.strip().split("|")
        if len(parts) >= 2 and parts[1] == job_name and SLURM_JOB_ID_RE.fullmatch(parts[0].strip()):
            return parts[0].strip()
    return ""


def _submit_until_accepted(
    cfg: dict[str, Any],
    rec: dict[str, Any],
    rec_path: Path,
    stop_flag: Path,
    *,
    pause_s: float = SUBMIT_RETRY_PAUSE_S,
    runner=None,
    sleep_fn=None,
    stop_check=None,
) -> str | None:
    """Re-run sbatch until SLURM accepts the job or the launch is stopped.

    No time cap: a refused submit while the node drains must keep trying
    until SLURM accepts the job, not give up at a deadline.
    """
    run_fn = runner or _ssh_run
    sleeper = sleep_fn or time.sleep
    script = str(rec.get("sbatch_script") or "")

    def _stopped(reason: str, message: str) -> None:
        rec["state"] = "stopped"
        rec["stop_reason"] = reason
        rec["message"] = message
        rec["stopped_utc"] = _utc_now()
        rec.pop("sbatch_script", None)
        _atomic_write_json(rec_path, rec)

    if not script:
        _stopped("sbatch_failed", "Stopped waiting for a GPU. The launch script was missing.")
        return None

    def _adopt_existing() -> str | None:
        """Adopt a job already queued under this launch's name, if any.

        Returns the job ID when a previous submit landed but its result
        was lost, so the caller waits on that job instead of submitting
        a duplicate.
        """
        found = _find_job_by_name(cfg, str(rec.get("job_name") or ""), run_fn)
        if not found:
            return None
        rec["slurm_job_id"] = found
        rec["state"] = "submitted"
        rec["sbatch_script"] = script
        rec.pop("last_submit_error", None)
        _atomic_write_json(rec_path, rec)
        return found

    while True:
        if stop_flag.exists() or (stop_check is not None and stop_check()):
            _stopped("stopped", "Stopped waiting for a GPU.")
            return None
        try:
            sub = run_fn(cfg, "sbatch --parsable", timeout=30, stdin_text=script)
        except (OSError, subprocess.SubprocessError) as exc:
            # The submit may have landed even though the result was lost
            # (e.g. an SSH timeout). Adopt the queued job if one exists
            # under this launch's name instead of submitting a duplicate.
            adopted = _adopt_existing()
            if adopted:
                return adopted
            # SSH or controller errors are transient. Keep trying until a
            # stop request arrives; never give up on a connection blip.
            rec["state"] = "retrying_submit"
            rec["queued_for_gpu"] = True
            rec["last_submit_error"] = str(exc)[:300]
            rec["message"] = _wait_message(rec)
            _atomic_write_json(rec_path, rec)
            remaining = max(0.0, pause_s)
            slept = 0.0
            while slept < remaining:
                if stop_flag.exists() or (stop_check is not None and stop_check()):
                    break
                step = min(1.0, remaining - slept)
                sleeper(step)
                slept += step
            continue
        text = f"{sub.stderr or ''}\n{sub.stdout or ''}"
        if sub.returncode == 0:
            jid = _extract_job_id(sub.stdout or "")
            if not jid:
                # Exit 0 without a job ID: the submit may have landed
                # without printing its ID. Adopt the queued job if one
                # exists under this launch's name instead of submitting
                # a duplicate.
                adopted = _adopt_existing()
                if adopted:
                    return adopted
                rec["state"] = "retrying_submit"
                rec["queued_for_gpu"] = True
                rec["last_submit_error"] = f"sbatch returned no job id: {(sub.stdout or sub.stderr or '')[:200]}"
                rec["message"] = _wait_message(rec)
                _atomic_write_json(rec_path, rec)
                remaining = max(0.0, pause_s)
                slept = 0.0
                while slept < remaining:
                    if stop_flag.exists() or (stop_check is not None and stop_check()):
                        break
                    step = min(1.0, remaining - slept)
                    sleeper(step)
                    slept += step
                continue
            rec["slurm_job_id"] = jid
            rec["state"] = "submitted"
            # Keep the script: if this job ends before ready, the
            # supervisor resubmits from it instead of giving up.
            rec["sbatch_script"] = script
            rec.pop("last_submit_error", None)
            _atomic_write_json(rec_path, rec)
            if stop_flag.exists() or (stop_check is not None and stop_check()):
                # A stop arrived while sbatch was being accepted. Cancel
                # the just-accepted job instead of leaking it.
                try:
                    cancel_and_confirm_slurm_job(cfg, jid, runner=run_fn)
                    rec["confirmed_off"] = True
                except Exception as exc:
                    # Never hide a failed cancel: the job may still be live.
                    rec["confirmed_off"] = False
                    rec["cancel_failed"] = True
                    rec["teardown_error"] = str(exc)[:300]
                _stopped("stopped", "Stopped waiting for a GPU.")
                return None
            return jid
        # Every refusal is retried: node draining, controller errors, and
        # SSH failures all clear. Only a stop request ends the wait.
        rec["state"] = "retrying_submit"
        rec["queued_for_gpu"] = True
        rec["last_submit_error"] = text.strip()[:300]
        rec["message"] = _wait_message(rec)
        _atomic_write_json(rec_path, rec)
        remaining = max(0.0, pause_s)
        slept = 0.0
        while slept < remaining:
            if stop_flag.exists() or (stop_check is not None and stop_check()):
                break
            step = min(1.0, remaining - slept)
            sleeper(step)
            slept += step


def _detach_supervisor(rid: str, job_name: str) -> str:
    """Start the waiter outside this request. A missing session bus still detaches it."""
    log_path = state_dir() / f"{rid}.log"
    sup_cmd = [sys.executable, "-I", "-B", str(Path(__file__).resolve()), "--supervise", rid]
    sup_env = _supervisor_env()
    run_bg = subprocess.run(
        [
            "systemd-run", "--user", "--quiet", "--collect", f"--unit={job_name}",
            "--property=Nice=10",
            f"--property=StandardOutput=append:{log_path}",
            f"--property=StandardError=append:{log_path}",
            *sup_cmd,
        ],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        env=sup_env,
    )
    if run_bg.returncode == 0:
        return "systemd"
    try:
        log_fh = open(log_path, "a", encoding="utf-8")
        try:
            subprocess.Popen(
                sup_cmd,
                stdin=subprocess.DEVNULL,
                stdout=log_fh,
                stderr=subprocess.STDOUT,
                start_new_session=True,
                env=sup_env,
            )
        finally:
            log_fh.close()
    except OSError as exc:
        raise HpccError(f"Supervisor failed to start: {exc}") from None
    return "detached"


def _reusable_launch(cfg: dict[str, Any] | None = None) -> dict[str, Any] | None:
    """Return a live launch to reuse, only when the GPU quota is already full.

    A second press on a free slot must submit a new job: with quota 2 and one
    GPU running, reusing the running launch would never launch the second GPU.
    Reuse only when the number of live launches reaches the account quota.
    """
    root = state_dir()
    live = {"submitted", "waiting_slurm", "retrying_submit", "running", "starting"}
    live_recs: list[dict[str, Any]] = []
    for rec in list_state_records():
        state = str(rec.get("state") or "")
        if state not in live:
            continue
        rid = str(rec.get("id") or "")
        if (root / f"{rid}.stop").exists():
            continue
        # A record whose supervisor process is gone is stale: it must not
        # consume a quota slot and block a fresh launch. A submitted or
        # retrying_submit record has no supervisor_pid until the waiter
        # takes over; a fresh one may still be starting, but one that is
        # old with no live supervisor never will be.
        sup_pid = rec.get("supervisor_pid")
        pid_live = isinstance(sup_pid, int) and sup_pid > 1 and _pid_alive(sup_pid)
        if state in ("submitted", "retrying_submit"):
            if pid_live:
                pass
            elif isinstance(sup_pid, int) and sup_pid > 1:
                continue
            else:
                started = rec.get("started")
                if isinstance(started, (int, float)) and (time.time() - float(started)) > 120:
                    continue
        elif isinstance(sup_pid, int) and sup_pid > 1 and not pid_live:
            continue
        jid = str(rec.get("slurm_job_id") or "")
        if state not in ("retrying_submit", "submitted") and not SLURM_JOB_ID_RE.fullmatch(jid):
            continue
        live_recs.append(rec)
    quota = 1
    if cfg and cfg.get("max_gpus"):
        try:
            quota = max(1, int(cfg["max_gpus"]))
        except (TypeError, ValueError):
            quota = 1
    if len(live_recs) < quota:
        return None
    for rec in live_recs:
        if str(rec.get("state") or "") == "running":
            return rec
    return live_recs[-1]


def _launch_lock():
    """Exclusive lock serializing the reuse-check + submit of a press.

    Two presses racing past the quota check could both submit. The lock
    is held only for the check and the initial sbatch, never while a
    supervisor runs.
    """
    import contextlib
    import fcntl

    @contextlib.contextmanager
    def _locked():
        lock_path = state_dir() / ".launch.lock"
        lock_path.parent.mkdir(parents=True, exist_ok=True)
        fh = open(lock_path, "a+", encoding="utf-8")
        try:
            fcntl.flock(fh, fcntl.LOCK_EX)
            yield
        finally:
            try:
                fcntl.flock(fh, fcntl.LOCK_UN)
            except OSError:
                pass
            fh.close()

    return _locked()


def start_instance(
    cfg: dict[str, Any],
    *,
    model: str | None = None,
    tier: str = "agent",
    nice: int | None = None,
    hours: float | None = None,
    idle_minutes: int | None = None,
    slots: int | None = None,
    ctx: int | None = None,
    ram_kv_cache_gib: Any = None,
    dry_run: bool = False,
    foreground: bool = False,
    skip_remote: bool = False,
    runner=None,
) -> dict[str, Any]:
    # Every press takes the lock for the reuse-check + initial submit,
    # including foreground: two racing presses must not both submit.
    # The lock is released before any supervisor runs.
    with _launch_lock():
        prep = _prepare_launch(
            cfg, model=model, tier=tier, nice=nice, hours=hours,
            idle_minutes=idle_minutes, slots=slots, ctx=ctx,
            ram_kv_cache_gib=ram_kv_cache_gib, dry_run=dry_run,
            foreground=foreground, skip_remote=skip_remote, runner=runner,
        )
    if prep["dry_run"]:
        return prep["result"]
    if prep["reused"]:
        return prep["result"]
    if foreground:
        _supervise(prep["rid"])
        return _public_record(_read_private_json(prep["rec_path"]))
    try:
        supervisor = _detach_supervisor(prep["rid"], prep["job_name"])
    except HpccError as exc:
        if prep["slurm_job_id"]:
            cancel_and_confirm_slurm_job(cfg, prep["slurm_job_id"], runner=runner)
            raise HpccError(
                f"Supervisor failed to start; SLURM job {prep['slurm_job_id']} cancelled: {exc}"
            ) from None
        raise
    # The waiter may already have replaced this record with an accepted job id.
    latest = _read_private_json(prep["rec_path"])
    latest["supervisor"] = supervisor
    _atomic_write_json(prep["rec_path"], latest)
    return _public_record(latest)


def _prepare_launch(
    cfg: dict[str, Any],
    *,
    model: str | None = None,
    tier: str = "agent",
    nice: int | None = None,
    hours: float | None = None,
    idle_minutes: int | None = None,
    slots: int | None = None,
    ctx: int | None = None,
    ram_kv_cache_gib: Any = None,
    dry_run: bool = False,
    foreground: bool = False,
    skip_remote: bool = False,
    runner=None,
) -> dict[str, Any]:
    if not dry_run:
        existing = _reusable_launch(cfg)
        if existing:
            pub = _public_record(existing)
            if str(existing.get("state") or "") == "running":
                # A running GPU is not queued, even if it queued while waiting.
                pub["queued_for_gpu"] = False
            else:
                pub["queued_for_gpu"] = True
                pub["message"] = str(existing.get("message") or _wait_message({}))
            return {"dry_run": False, "reused": True, "result": pub}
    pf = preflight_keeping_on(
        cfg,
        model=model,
        tier=tier,
        nice=nice,
        hours=hours,
        slots=slots,
        ctx=ctx,
        ram_kv_cache_gib=ram_kv_cache_gib,
        runner=runner,
        skip_remote=skip_remote,
    )
    rid = "tegpu-" + secrets.token_hex(12)
    job_name = f"{JOB_NAME_PREFIX}{rid[6:14]}"
    idle_min = int(idle_minutes if idle_minutes is not None else cfg["idle_minutes"])
    script = build_sbatch_script(
        cfg,
        rental_id=rid,
        job_name=job_name,
        model_key=pf["model_key"],
        mcfg=pf["model_cfg"],
        nice=pf["nice"],
        hours=pf["hours"],
        slots=pf["slots"],
        ctx=pf["ctx"],
        ram_kv_cache_mib=pf["ram_kv_cache_mib"],
    )
    sample_tunnel = build_tunnel_cmd(cfg, local_port=24100, compute_node="COMPUTE_NODE", remote_port=8080)
    if dry_run:
        return {
            "dry_run": True,
            "reused": False,
            "result": {
                "ok": True,
                "dry_run": True,
                "id": rid,
                "job_name": job_name,
                "tier": pf["tier"],
                "nice": pf["nice"],
                "hours": pf["hours"],
                "idle_minutes": idle_min,
                "model_key": pf["model_key"],
                "model_id": pf["model_id"],
                "engine": pf["engine"],
                "slots": pf["slots"],
                "ctx": pf["ctx"],
                "vram_eval": pf["vram_eval"],
                "queued_for_gpu": bool(pf.get("queued_for_gpu")),
                "tunnel_cmd_template": sample_tunnel,
                "sbatch_script": script,
            },
        }

    run_fn = runner or _ssh_run
    try:
        sub = run_fn(cfg, "sbatch --parsable", timeout=30, stdin_text=script)
    except (OSError, subprocess.SubprocessError) as exc:
        # A transport or controller error on the first submit must not
        # fail the launch: record it as retrying and let the supervisor
        # keep submitting until SLURM accepts a job.
        sub = None
        submit_text = str(exc)
        refused = True
    else:
        submit_text = f"{sub.stderr or ''}\n{sub.stdout or ''}"
        # Any non-zero exit is a refusal, not a fatal error: node draining,
        # controller errors and SSH failures all clear. Record the launch
        # as retrying_submit and let the supervisor keep submitting until
        # SLURM accepts a job.
        refused = sub.returncode != 0
    slurm_job_id = ""
    if sub is not None and sub.returncode == 0:
        slurm_job_id = _extract_job_id(sub.stdout or "")
        if not slurm_job_id:
            # Exit 0 without a job ID: the submit did not land. Queue
            # the launch and let the supervisor keep trying.
            refused = True

    now = time.time()
    queued = bool(pf.get("queued_for_gpu")) or refused
    rec = {
        "id": rid,
        "provider": "hpcc",
        "cluster": cfg["cluster_name"],
        "job_name": job_name,
        "slurm_job_id": slurm_job_id,
        "tier": pf["tier"],
        "nice": pf["nice"],
        "model_key": pf["model_key"],
        "model_id": pf["model_id"],
        "engine": pf["engine"],
        "slots": pf["slots"],
        "ctx": pf["ctx"],
        "hours": pf["hours"],
        "idle_minutes": idle_min,
        "started": now,
        "expires": now + pf["hours"] * 3600.0,
        "queue_deadline": now + max(pf["hours"] * 3600.0, MIN_QUEUE_WAIT_S),
        "queued_for_gpu": queued,
        "node_draining": bool(pf.get("node_draining")),
        "idle_gpus_while_unschedulable": int(pf.get("idle_gpus_while_unschedulable") or 0),
        "state": "retrying_submit" if refused else "submitted",
        "created_utc": _utc_now(),
    }
    # Always keep the script: if the accepted job ends before ready,
    # the supervisor resubmits from it instead of giving up.
    rec["sbatch_script"] = script
    if refused:
        rec["last_submit_error"] = submit_text.strip()[:300]
        rec["message"] = _wait_message(pf)
    elif queued:
        rec["message"] = "Queued until a GPU frees. This launch stays up and starts when one is free."
    rec_path = state_dir() / f"{rid}.json"
    _atomic_write_json(rec_path, rec)
    return {
        "dry_run": False,
        "reused": False,
        "rid": rid,
        "job_name": job_name,
        "slurm_job_id": slurm_job_id,
        "rec_path": rec_path,
    }


def sweep(*, cfg: dict[str, Any] | None = None, now: float | None = None, runner=None) -> list[dict[str, Any]]:
    """Periodic guard sweep: enforce TTL, orphan tegpu-hpcc-* cleanup, and priority yield."""
    c = cfg or load_config(required=False)
    if not c or c.get("remote_controller"):
        return []
    now_t = float(now if now is not None else time.time())
    probe = probe_live(c, runner=runner)
    if not probe.get("probe_ok"):
        return [{"action": "hpcc_read_failed", "error": probe.get("error")}]

    actions: list[dict[str, Any]] = []
    recs = list_state_records()
    by_jid = {str(r.get("slurm_job_id")): r for r in recs if r.get("slurm_job_id")}
    live_our = [
        j for j in probe["user_jobs"]
        if j["state"] not in TERMINAL_SLURM_STATES
        and (j["name"].startswith(JOB_NAME_PREFIX) or j["job_id"] in by_jid)
    ]

    # 1. Stop expired or orphan tegpu-hpcc-* SLURM jobs
    for j in live_our:
        # A job still PENDING is never cancelled, whatever its record
        # state says. The rental clock starts only after the model is
        # ready, so a pending job must wait for a GPU, not expire.
        if j["state"] == "PENDING":
            continue
        rec = by_jid.get(j["job_id"])
        if rec is None:
            try:
                cancel_and_confirm_slurm_job(c, j["job_id"], runner=runner)
                actions.append({"action": "hpcc_cancelled", "id": j["job_id"], "label": j["name"], "why": "orphan_no_lease"})
            except Exception as exc:
                actions.append({"action": "hpcc_cancel_failed", "id": j["job_id"], "label": j["name"], "error": str(exc)[:200]})
            continue
        # A job still waiting for a GPU is held until a GPU is allocated or
        # the launch is stopped. The rental clock (expires) starts only
        # after the model is ready, so waiting jobs never TTL-expire.
        if rec.get("state") in ("submitted", "waiting_slurm", "queued", "retrying_submit"):
            continue
        lease_end = float(rec.get("expires") or 0)
        if now_t > lease_end:
            try:
                stop_instance(rec["id"], cfg=c, runner=runner, stop_reason="ttl_expired")
                actions.append({"action": "hpcc_cancelled", "id": j["job_id"], "label": rec["id"], "why": "ttl_expired"})
            except Exception as exc:
                actions.append({"action": "hpcc_cancel_failed", "id": j["job_id"], "label": rec["id"], "error": str(exc)[:200]})

    # A launch still retrying sbatch has no SLURM job yet. Its supervisor
    # owns the retry loop and ends only on a stop request, so the sweep
    # never cancels a waiting launch.

    # 2. Enforce priority yield on AssocGrpGRES / higher-priority pending jobs
    yld = evaluate_yield(c, probe, owned_job_ids=set(by_jid))
    cancelled_ids = {a["id"] for a in actions if a["action"] == "hpcc_cancelled"}
    for v in yld.get("victims", []):
        if v["job_id"] in cancelled_ids:
            continue
        target = by_jid[v["job_id"]]["id"] if v["job_id"] in by_jid else v["job_id"]
        try:
            stop_instance(target, cfg=c, runner=runner, stop_reason="priority_yield")
            actions.append({"action": "hpcc_yielded", "id": v["job_id"], "label": v["name"], "why": v["why"]})
        except Exception as exc:
            actions.append({"action": "hpcc_yield_failed", "id": v["job_id"], "label": v["name"], "error": str(exc)[:200]})
    return actions


def main(argv: list[str] | None = None) -> int:
    if argv and argv[:1] == ["--supervise"] and len(argv) == 2:
        _here = str(Path(__file__).resolve().parent)
        if _here not in sys.path:
            sys.path.insert(0, _here)
        return _supervise(argv[1])

    ap = argparse.ArgumentParser(
        prog="instance-manager hpcc",
        description="Manage SLURM/HPCC GPU instances with tiered nice priority, loopback SSH tunnel, and confirmed teardown.",
    )
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_st = sub.add_parser("status", help="Live dual-quota + physical-node SLURM status and yield state")
    p_st.add_argument("--json", action="store_true")

    p_ls = sub.add_parser("list", help="List tracked HPCC GPU instances")
    p_ls.add_argument("--json", action="store_true")

    p_start = sub.add_parser("start", help="Pre-flight check, submit 1-GPU SLURM serving job, and open loopback tunnel")
    p_start.add_argument("--model", default=None)
    p_start.add_argument(
        "--tier",
        choices=("agent", "priority2", "priority1", "bench", "quant", "p1", "p2", "p3"),
        default="agent",
    )
    p_start.add_argument("--nice", type=int, default=None)
    p_start.add_argument("--hours", type=float, default=None)
    p_start.add_argument("--idle-minutes", type=int, default=None)
    p_start.add_argument("--slots", type=int, default=None)
    p_start.add_argument("--ctx", type=int, default=None)
    p_start.add_argument("--ram-kv-cache-gib", default=None, help="Host RAM KV cache size in GiB (auto, 0, 2, 4, 8, 12, 16, ...)")
    p_start.add_argument("--dry-run", action="store_true")
    p_start.add_argument("--foreground", action="store_true")
    p_start.add_argument("--skip-remote-check", action="store_true", help="Offline dry-run only (skips SSH probe)")
    p_start.add_argument("--json", action="store_true")

    p_stop = sub.add_parser("stop", help="Stop an HPCC instance and confirm SLURM job termination")
    p_stop.add_argument("target", help="Instance ID (tegpu-...), SLURM job ID, or 'all'")
    p_stop.add_argument("--json", action="store_true")

    p_yc = sub.add_parser("yield-check", help="Check AssocGrpGRES / higher-priority pending jobs")
    p_yc.add_argument("--cancel", action="store_true", help="Cancel yielding lower-tier tegpu-hpcc-* jobs now")
    p_yc.add_argument("--json", action="store_true")

    args = ap.parse_args(argv)
    try:
        cfg = load_config(required=True)
        assert cfg is not None
        if cfg.get("remote_controller"):
            return _forward_to_controller(cfg, list(argv or []))
        if args.cmd == "status":
            probe = probe_live(cfg)
            recs = [r for r in list_state_records() if r.get("state") not in ("stopped", "yielded")]
            yld = evaluate_yield(cfg, probe, owned_job_ids={str(r.get("slurm_job_id")) for r in recs if r.get("slurm_job_id")})
            out = {**probe, "active_instances": recs, "yield": yld, "default_nice": cfg["default_nice"]}
            if args.json:
                print(json.dumps(out, indent=2))
            else:
                print(
                    f"HPCC {cfg['cluster_name']} ({cfg['gpu_partition']}) · "
                    f"available_gpus={probe.get('available_gpus')} "
                    f"(user_quota_free={probe.get('user_quota_free_gpus')}, physical_free={probe.get('physical_free_gpus')}) · "
                    f"active_im={len(recs)} · tier3_blocked={yld.get('tier3_launch_blocked')}"
                )
            return 0 if probe.get("probe_ok") else 1

        if args.cmd == "list":
            recs = list_state_records()
            if args.json:
                print(json.dumps({"ok": True, "instances": recs}, indent=2))
            else:
                if not recs:
                    print("No HPCC GPU instances recorded.")
                for r in recs:
                    print(f"{r['id']}  slurm={r.get('slurm_job_id')}  {r.get('state')}  nice={r.get('nice')}  {r.get('endpoint_url') or '-'}")
            return 0

        if args.cmd == "start":
            if args.skip_remote_check and not args.dry_run:
                raise HpccError("--skip-remote-check is only allowed with --dry-run.")
            out = start_instance(
                cfg,
                model=args.model,
                tier=args.tier,
                nice=args.nice,
                hours=args.hours,
                idle_minutes=args.idle_minutes,
                slots=args.slots,
                ctx=args.ctx,
                ram_kv_cache_gib=args.ram_kv_cache_gib,
                dry_run=args.dry_run,
                foreground=args.foreground,
                skip_remote=args.skip_remote_check,
            )
            print(json.dumps(out, indent=2))
            return 0

        if args.cmd == "stop":
            out = stop_instance(args.target, cfg=cfg)
            print(json.dumps(out, indent=2))
            return 0

        if args.cmd == "yield-check":
            probe = probe_live(cfg)
            recs = list_state_records()
            by_jid = {str(r.get("slurm_job_id")): r for r in recs if r.get("slurm_job_id")}
            yld = evaluate_yield(cfg, probe, owned_job_ids=set(by_jid))
            cancelled = []
            if args.cancel and yld.get("victims"):
                for v in yld["victims"]:
                    tgt = by_jid[v["job_id"]]["id"] if v["job_id"] in by_jid else v["job_id"]
                    cancelled.append(stop_instance(tgt, cfg=cfg, stop_reason="priority_yield"))
            out = {**yld, "cancelled": cancelled}
            print(json.dumps(out, indent=2))
            return 0 if yld.get("ok") else 1
    except (HpccError, ValueError, OSError, subprocess.SubprocessError) as exc:
        if getattr(args, "json", False):
            print(json.dumps({"ok": False, "error": str(exc)}))
        else:
            print(str(exc), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    _here = str(Path(__file__).resolve().parent)
    if _here not in sys.path:
        sys.path.insert(0, _here)
    sys.exit(main(sys.argv[1:]))
