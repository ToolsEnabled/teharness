"""Direct Nebius GPU selector. Never starts the supplier HTTP service."""

import argparse
try:
    import fcntl
except ImportError:
    fcntl = None  # type: ignore[assignment]
import importlib.util
import ipaddress
import contextlib
import json
import math
import os
import re
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.request
from collections import deque
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import NamedTuple

TIERS = ("on_demand", "preemptible")


def normalize_tier(value, *, allow_all=False):
    key = str(value or "").strip().lower().replace("-", "_")
    if key == "spot":
        key = "preemptible"
    if allow_all and key in ("", "all", "both"):
        return "all"
    if key in TIERS:
        return key
    raise ValueError("Choose on-demand or preemptible.")


def spot_max_price(compute_usd, on_demand_usd=0):
    price = float(compute_usd or 0)
    if not math.isfinite(price) or price <= 0:
        return 0.0
    floor_milli = math.ceil(round(price * 1000, 6))
    target = max(price * 1.25, price + 0.25)
    od = float(on_demand_usd or 0)
    if math.isfinite(od) and od > price:
        target = min(target, max(price, od - 0.001))
    cap_milli = max(floor_milli, math.ceil(round(target * 1000, 6)))
    return round(cap_milli / 1000.0, 3)


class Offer(NamedTuple):
    label: str
    platform: str
    preset: str
    vram: int
    price: float
    region: str = ""
    count: int = 0
    project: str = ""
    disk: float = 0
    disk_gib: int = 100
    rate160: float = 0
    tier: str = "on_demand"
    on_demand_price: float = 0
    avg_30d: float = 0
    p95_30d: float = 0
    evict_30d_pct: float = -1.0
    flat_spot: bool = False
    extra_rates: tuple = ()
    inet_down_cost: float = 0.0

    @property
    def provider(self):
        return "vast" if self.platform == "vast" else "nebius"

    @property
    def ram_gb(self):
        match = re.fullmatch(r"1gpu-\d+vcpu-(\d+)gb", str(self.preset or ""))
        return int(match[1]) if match else 0

    @property
    def total(self):
        return self.price + self.disk

    def rate_for_disk(self, gib):
        if gib == self.disk_gib:
            return self.total
        if gib == 160:
            return self.rate160
        return dict(self.extra_rates).get(gib, 0)

    @property
    def on_demand_total(self):
        if self.on_demand_price > 0:
            return self.on_demand_price + self.disk
        return self.total if self.tier == "on_demand" else 0

    @property
    def avg_total(self):
        return (self.avg_30d + self.disk) if self.avg_30d > 0 else 0

    @property
    def p95_total(self):
        return (self.p95_30d + self.disk) if self.p95_30d > 0 else 0

    @property
    def savings_pct(self):
        od = self.on_demand_total
        if self.tier == "preemptible" and od > self.total > 0:
            return max(0, round((1.0 - self.total / od) * 100))
        return 0

    @property
    def spot_cap(self):
        if self.tier == "preemptible" and not self.flat_spot and self.price > 0:
            return spot_max_price(self.price, self.on_demand_price)
        return 0.0

    @property
    def identity(self):
        if self.tier == "on_demand":
            return self.project, self.platform, self.preset
        return self.project, self.platform, self.preset, self.tier


def default_profile():
    """A local installation can name its own CLI profile. Fresh installs use the provider default."""
    config = Path.home() / ".config/tegpu/nebius-profile"
    try:
        info = config.lstat()
    except FileNotFoundError:
        return None
    if (not config.is_file() or config.is_symlink() or info.st_uid != os.getuid()
            or info.st_mode & 0o022 or info.st_size > 256):
        raise ValueError("Check the private permissions of your Nebius profile setting.")
    name = config.read_text(encoding="utf8").strip()
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,126}", name):
        raise ValueError("Invalid Nebius CLI profile setting.")
    return name


PROFILE = None
# Connectivity tests are available in the operator source tree only.
_operator = Path(__file__).resolve().with_name("operator_models.json")
TRIAL_PINS = json.loads(_operator.read_text()) if _operator.is_file() else {}
TRIAL_MODELS = tuple(TRIAL_PINS)
MODEL = next(iter(TRIAL_PINS), None)
STATE = Path.home() / ".local/state/tegpu/nebius"
REFRESH_SECONDS = 30
DISPLAY_REFRESH_SECONDS = 120


def _offer_snapshot_key(items):
    return tuple(
        (
            getattr(r, "identity", None),
            getattr(r, "provider", "nebius"),
            getattr(r, "tier", "on_demand"),
            getattr(r, "label", ""),
            getattr(r, "region", ""),
            getattr(r, "vram", 0),
            getattr(r, "count", 0),
            round(float(getattr(r, "price", 0) or 0), 6),
            round(float(getattr(r, "disk", 0) or 0), 6),
            round(float(getattr(r, "on_demand_price", 0) or 0), 6),
            round(float(getattr(r, "rate160", 0) or 0), 6),
            round(float(getattr(r, "avg_30d", 0) or 0), 6),
            round(float(getattr(r, "evict_30d_pct", -1) or -1), 3),
        )
        for r in (items or ())
    )
RATE_URL = "https://docs.nebius.com/compute/resources/pricing"
AUTH = "Nebius CLI authorization required. Use te-instance-manager nebius --connect."
DURATION = 900


def price_time_left(deadline, observed=None, *, now=None, lifetime=REFRESH_SECONDS):
    """A sleeping machine or a wall-clock correction must not renew a quote."""
    remaining = deadline - (time.monotonic() if now is None else now)
    if observed is not None:
        age = time.time() - observed
        if not 0 <= age < lifetime:
            return 0
        remaining = min(remaining, lifetime - age)
    return max(0, remaining)


class CloudReadUnavailable(ValueError):
    """A failed inventory read. Never retry a create or delete on this signal."""


class QuoteRead:
    """A single cancellable discovery. Never used for allocation or release."""

    SUPPORTED_DISKS = (100, 160, 224, 288, 352, 448)

    def __init__(self, *, progress=None, disk_gib=100, include_large=False, tier="all"):
        if disk_gib not in self.SUPPORTED_DISKS:
            raise ValueError("Unsupported disk size.")
        self.disk_gib = disk_gib
        self.include_large = include_large
        self.tier = normalize_tier(tier, allow_all=True)
        # Allow time to serialize a partial reply before the preview's 29 s timeout.
        self.deadline = time.monotonic() + 25
        self.observed = time.time()
        self.progress = progress
        self.lock = threading.Lock()
        self.active = set()
        self.stop = threading.Event()
        self.stage = "tenant"

    @property
    def cancelled(self):
        return self.stop.is_set()

    def cancel(self):
        with self.lock:
            self.stop.set()
            for child in self.active:
                child.kill()

    def run(self, cmd):
        with self.lock:
            remaining = price_time_left(self.deadline, self.observed, lifetime=25)
            if self.cancelled or remaining <= 0:
                raise ValueError("The price check ended. Refresh for a new estimate.")
            child = subprocess.Popen(
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            self.active.add(child)
        try:
            try:
                out, err = child.communicate(timeout=remaining)
            except BaseException:
                child.kill()
                child.communicate()
                raise
            if self.cancelled:
                raise ValueError("Price check cancelled.")
            return subprocess.CompletedProcess(cmd, child.returncode, out, err)
        finally:
            with self.lock:
                self.active.discard(child)


def _requires_login(result):
    message = (result.stdout + result.stderr).lower()
    return any(
        w in message
        for w in (
            "https://auth.nebius.com/",
            "unauthenticated",
            "invalid_grant",
            "authorization code",
            "authentication process",
            "to complete the authentication",
        )
    )


def _temporary_read_error(result):
    """Narrowly recognize transport failures, including on calculator requests."""
    text = (result.stdout + result.stderr).lower()
    if _requires_login(result) or any(
        word in text
        for word in (
            "quota",
            "resourceexhausted",
            "permissiondenied",
            "permission_denied",
            "unauthenticated",
            "payment required",
            "rate limit",
            "invalid_grant",
        )
    ):
        return False
    return any(
        word in text
        for word in (
            "deadline exceeded",
            "deadlineexceeded",
            "i/o timeout",
            "tls handshake timeout",
            "connection reset",
            "connection refused",
            "temporary failure in name resolution",
            "transport is closing",
            "unexpected eof",
            "code = unavailable",
            "service unavailable",
            "bad gateway",
            "gateway timeout",
        )
    )


def _nebius_bin():
    found = shutil.which("nebius")
    if found:
        return "nebius"
    local = Path.home() / ".local/bin/nebius"
    if local.is_file() and os.access(local, os.X_OK):
        return str(local)
    return "nebius"


def cloud(*args, read=None):
    """All credentials remain with the CLI. Never echo OAuth URLs or CLI output."""
    cmd = [
        _nebius_bin(),
        *args,
        *(["--profile", PROFILE] if PROFILE else []),
        "--format",
        "json",
        "--no-browser",
        "--no-progress",
        "--no-check-update",
        "--auth-timeout",
        "8s",
        "--timeout",
        "45s",
        "--retries",
        "1",
    ]
    if args[-1] == "--all" or "estimate" in args:
        cmd[-4:] = ["--timeout", "16s", "--per-retry-timeout", "7s", "--retries", "2"]
    try:
        if read is not None:
            if not (
                ("list" in args and args[-1] == "--all")
                or args[:4] == ("billing", "v1alpha1", "calculator", "estimate")
                or args[:4] == ("billing", "v1alpha1", "spot-price", "list-series")
            ):
                raise ValueError("Expected a capacity or price query.")
            r = read.run(cmd)
            # One retry for a failed read within its original deadline. Never
            # replay a mutation, extend a quote, or wait through cancellation.
            if (
                r.returncode
                and _temporary_read_error(r)
                and price_time_left(read.deadline, read.observed, lifetime=25) > 2
                and not read.stop.wait(0.2)
            ):
                r = read.run(cmd)
        else:
            r = subprocess.run(
                cmd,
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=60,
            )
    except FileNotFoundError:
        raise ValueError("Install the Nebius CLI and sign in to your cloud project.")
    except subprocess.TimeoutExpired:
        if read is not None:
            raise ValueError(
                "Nebius did not respond in time. Refresh for a new estimate."
            )
        if args[-1] == "--all" and "list" in args:
            raise CloudReadUnavailable("Could not read the instance status in time.")
        raise ValueError("Nebius did not respond. Check the lease before retrying.")
    if r.returncode:
        msg = (r.stdout + r.stderr).lower()
        if _requires_login(r):
            raise ValueError(AUTH)
        if read is not None and _temporary_read_error(r):
            raise ValueError("Nebius is temporarily unavailable. Refresh to try again.")
        if args[-1] == "--all" and "list" in args and _temporary_read_error(r):
            raise CloudReadUnavailable(
                "Could not read instance status. Check the connection."
            )
        if any(
            x in msg
            for x in ("billing", "payment required", "balance", "contract is", "payer")
        ):
            raise ValueError(
                "Nebius requires active billing. Review your billing in the console."
            )
        if "permissiondenied" in msg or "permission_denied" in msg:
            raise ValueError(
                "Nebius denied access to this operation. Check tenant permissions and billing."
            )
        if any(
            term in msg
            for term in (
                "https://auth.",
                "unauthenticated",
                "configuration",
                "profile ",
                "authorization code",
                "login",
            )
        ):
            raise ValueError(AUTH)
        if "quota" in msg:
            raise ValueError("Nebius project quota unavailable.")
        if "deadline exceeded" in msg or "timeout" in msg or "unavailable" in msg:
            raise ValueError(
                "Nebius did not respond in time. Refresh to get a new estimate."
            )
        raise ValueError(
            "Nebius "
            + " ".join(args[:3])
            + " failed. Check sign-in, project access and capacity."
        )
    # Asynchronous mutations can print a plain operation ID even when
    # --format is json. Verify completion against the resource API below.
    if "--async" in args and args[:3] in (
        ("compute", "instance", "create"),
        ("compute", "instance", "delete"),
    ):
        return {}
    try:
        return json.loads(r.stdout or "{}")
    except ValueError:
        raise ValueError("Nebius returned an unexpected response.")


def items(response):
    # The CLI omits an empty protobuf repeated field when there are no resources.
    if response == {}:
        return []
    rows = response if isinstance(response, list) else response.get("items")
    if not isinstance(rows, list):
        raise ValueError("Incomplete provider list.")
    return rows


def available(advice, by_region, tier="all"):
    # Several fabrics may advertise the same quota. Never add their counts.
    kinds = TIERS if tier == "all" else (normalize_tier(tier),)
    found = {}
    for entry in items(advice):
        spec = entry["spec"]
        region = spec["region"]
        gpu = spec.get("compute_instance", {})
        preset = gpu.get("preset", {})
        if (
            region not in by_region
            or int(preset.get("resources", {}).get("gpu_count", 0)) != 1
        ):
            continue
        platform = gpu.get("platform", "")
        if not re.fullmatch("gpu-[a-z0-9-]+", platform) or not re.fullmatch(
            "[a-z0-9-]+", preset.get("name", "")
        ):
            continue
        label = platform[4:].split("-")[0].upper().replace("RTX6000", "RTX PRO 6000")
        entry_status = entry.get("status", {})
        for kind in kinds:
            status = entry_status.get(kind, {})
            qty = int(status.get("available", 0))
            if (
                status.get("data_state") != "DATA_STATE_FRESH"
                or qty < 1
                or status.get("availability_level", "").endswith("LIMIT_REACHED")
            ):
                continue
            flat = kind == "preemptible" and platform.startswith("gpu-l40s")
            for project in by_region[region]:
                key = (project, platform, preset["name"], kind)
                if key not in found or found[key].count < qty:
                    found[key] = Offer(
                        label,
                        platform,
                        preset["name"],
                        int(gpu["gpu_memory_gigabytes"]),
                        0,
                        region,
                        qty,
                        project,
                        tier=kind,
                        flat_spot=flat,
                    )
    return list(found.values())


def hourly_cost(response, part):
    raw = response["hourly_cost"]["general"]["total"]["cost"]
    if isinstance(raw, bool):
        raise ValueError(f"Missing {part} estimate.")
    value = float(raw)
    if not math.isfinite(value) or value <= 0:
        raise ValueError(f"Missing {part} estimate.")
    return value


def compute_price(row, read, tier=None):
    prefix = "--resource-spec-compute-instance-spec-"
    kind = normalize_tier(tier or row.tier)
    mode = (
        (prefix + "on-demand",)
        if kind == "on_demand"
        else (prefix + "preemptible-on-preemption", "STOP")
    )
    resp = cloud(
        "billing",
        "v1alpha1",
        "calculator",
        "estimate",
        prefix + "parent-id",
        row.project,
        prefix + "resources-platform",
        row.platform,
        prefix + "resources-preset",
        row.preset,
        *mode,
        read=read,
    )
    return hourly_cost(resp, "compute")


def spot_history(read):
    start = (datetime.now(timezone.utc) - timedelta(days=30)).strftime("%Y-%m-%dT%H:%M:%SZ")
    try:
        resp = cloud(
            "billing",
            "v1alpha1",
            "spot-price",
            "list-series",
            "--aggregation-granularity",
            "granularity_hour_1",
            "--aggregation-method",
            "method_last_price",
            "--filters-start-time",
            start,
            "--all",
            read=read,
        )
    except ValueError:
        return None
    series = {}
    for entry in items(resp):
        if not isinstance(entry, dict):
            continue
        reg = entry.get("region")
        plat = (entry.get("compute_instance") or {}).get("platform")
        raw_pts = entry.get("points") or entry.get("prices") or entry.get("values") or ()
        if not (isinstance(reg, str) and isinstance(plat, str) and isinstance(raw_pts, list)):
            continue
        pts = []
        for point in raw_pts:
            if not isinstance(point, dict):
                continue
            val = (point.get("price") or {}).get("value") if "price" in point else point.get("value")
            try:
                num = float(val)
            except (TypeError, ValueError):
                continue
            if not isinstance(val, bool) and math.isfinite(num) and num > 0:
                pts.append(num)
        if pts:
            series[(reg, plat)] = pts
    return series


def disk_price(project, read, size=100):
    prefix = "--resource-spec-compute-disk-spec-"
    disk = cloud(
        "billing",
        "v1alpha1",
        "calculator",
        "estimate",
        prefix + "parent-id",
        project,
        prefix + "size-gibibytes",
        str(size),
        prefix + "type",
        "network_ssd",
        read=read,
    )
    return hourly_cost(disk, "storage")


def priced(row):
    read = QuoteRead()
    return row._replace(
        price=compute_price(row, read), disk=disk_price(row.project, read)
    )


class Offers(list):
    """Fresh, fully costed configurations with the capacity read's time."""

    def __init__(self, snapshot=None):
        super().__init__(snapshot or ())
        self.checked = snapshot.checked if snapshot is not None else timestamp()
        self.observed = snapshot.observed if snapshot is not None else time.time()
        self.expires = (
            snapshot.expires
            if snapshot is not None
            else time.monotonic() + REFRESH_SECONDS
        )
        self.partial = bool(snapshot and snapshot.partial)
        self.loading = snapshot is not None


def _with_spot_stats(row, history):
    if row.tier != "preemptible":
        return row
    if row.flat_spot:
        return row._replace(avg_30d=row.price, p95_30d=row.price, evict_30d_pct=0.0)
    if not history:
        return row
    pts = history.get((row.region, row.platform))
    if not pts:
        return row
    ordered = sorted(pts)
    avg = round(sum(ordered) / len(ordered), 7)
    p95 = round(ordered[min(len(ordered) - 1, int(len(ordered) * 0.95))], 7)
    cap = spot_max_price(row.price, row.on_demand_price)
    evict = round(sum(1 for x in ordered if x > cap) / len(ordered) * 100, 1) if cap > 0 else -1.0
    return row._replace(avg_30d=avg, p95_30d=p95, evict_30d_pct=evict)


def _collect_costs(rows, candidates, pool, read):
    # All presets in a project share a live SSD estimate for the requested size.
    # A slow disk or compute call must not hold up unrelated verified rows.
    # Queue a complete configuration per project first. Even a provider
    # slowdown across multiple regions can yield a usable estimate early.
    has_spot = any(row.tier == "preemptible" for row in candidates)
    history_future = pool.submit(spot_history, read) if has_spot else None
    history_data = None
    disks = {}
    costs = {}
    od_refs = {}
    later = []
    for row in candidates:
        if row.project in disks:
            later.append(row)
            continue
        disks[row.project] = pool.submit(disk_price, row.project, read, read.disk_gib)
        fut = pool.submit(compute_price, row, read)
        costs[fut] = row
        if row.tier == "on_demand":
            od_refs[(row.project, row.platform, row.preset)] = fut
    # Give each region a first standard configuration, then price the second
    # disk size before working through long lists of alternate hosts.
    larger = {}
    extra_disks = {}
    if read.include_large and read.disk_gib == 100:
        for row in candidates:
            if row.vram >= 141 and row.project not in larger:
                larger[row.project] = pool.submit(disk_price, row.project, read, 160)
            if row.vram >= 80:
                for gib in (288, 352):
                    if (row.project, gib) not in extra_disks:
                        extra_disks[(row.project, gib)] = pool.submit(disk_price, row.project, read, gib)
            if row.vram >= 180 and (row.project, 224) not in extra_disks:
                extra_disks[(row.project, 224)] = pool.submit(disk_price, row.project, read, 224)
            if row.vram >= 270 and (row.project, 448) not in extra_disks:
                extra_disks[(row.project, 448)] = pool.submit(disk_price, row.project, read, 448)
    for row in later:
        fut = pool.submit(compute_price, row, read)
        costs[fut] = row
        if row.tier == "on_demand":
            od_refs[(row.project, row.platform, row.preset)] = fut
    ref_futures = {}
    if has_spot:
        for row in candidates:
            host_key = (row.project, row.platform, row.preset)
            if row.tier == "preemptible" and host_key not in od_refs:
                od_fut = pool.submit(compute_price, row, read, "on_demand")
                od_refs[host_key] = od_fut
                ref_futures[od_fut] = host_key
    projects = {future: p for p, future in disks.items()}
    upgrades = {future: p for p, future in larger.items()}
    extra_upgrades = {future: key for key, future in extra_disks.items()}
    large_prices = {}
    extra_prices = {}
    waiting = {p: [] for p in disks}
    waiting_od = {}

    def with_storage(row):
        if row.vram >= 141 and row.project in large_prices:
            row = row._replace(rate160=round(row.price + large_prices[row.project], 7))
        if row.vram >= 80:
            needed = (
                (224, 288, 352, 448) if row.vram >= 270
                else (224, 288, 352) if row.vram >= 180
                else (288, 352)
            )
            extras = tuple(
                (gib, round(row.price + extra_prices[(row.project, gib)], 7))
                for gib in needed
                if (row.project, gib) in extra_prices
            )
            if extras:
                row = row._replace(extra_rates=extras)
        return _with_spot_stats(row, history_data)

    def publish():
        if read.progress and price_time_left(rows.expires, rows.observed):
            read.progress(Offers(rows))

    def finalize_pair(row, cost, od_price=0.0):
        priced_val = cost.result()
        if row.tier == "preemptible" and od_price > 0 and priced_val >= od_price:
            return None
        priced_row = row._replace(
            price=priced_val,
            disk=disks[row.project].result(),
            disk_gib=read.disk_gib,
            on_demand_price=od_price if row.tier == "preemptible" else priced_val,
        )
        return with_storage(priced_row)

    tracked = [*projects, *costs, *upgrades, *extra_upgrades, *ref_futures]
    if history_future is not None:
        tracked.append(history_future)
    for done in as_completed(tracked):
        if read.cancelled:
            return
        if done is history_future:
            try:
                history_data = done.result()
            except (ValueError, KeyError, TypeError, IndexError, AttributeError, OverflowError):
                history_data = None
            if history_data:
                changed = False
                for i, row in enumerate(rows):
                    if row.tier == "preemptible":
                        updated = _with_spot_stats(row, history_data)
                        if updated != row:
                            rows[i] = updated
                            changed = True
                if changed:
                    publish()
            continue
        if done in upgrades:
            project = upgrades[done]
            try:
                large_prices[project] = done.result()
            except (ValueError, KeyError, TypeError, IndexError, AttributeError, OverflowError):
                rows.partial = True
                continue
            changed = False
            for i, row in enumerate(rows):
                if row.project == project and row.vram >= 141:
                    rows[i] = with_storage(row)
                    changed = True
            if changed:
                publish()
            continue
        if done in extra_upgrades:
            project, gib = extra_upgrades[done]
            try:
                extra_prices[(project, gib)] = done.result()
            except (ValueError, KeyError, TypeError, IndexError, AttributeError, OverflowError):
                rows.partial = True
                continue
            min_vram = 270 if gib == 448 else (180 if gib == 224 else 80)
            changed = False
            for i, row in enumerate(rows):
                if row.project == project and row.vram >= min_vram:
                    rows[i] = with_storage(row)
                    changed = True
            if changed:
                publish()
            continue
        ready = []
        if done in ref_futures:
            host_key = ref_futures[done]
            ready.extend(waiting_od.pop(host_key, ()))
        elif done in projects:
            for row, cost in waiting.pop(projects[done]):
                host_key = (row.project, row.platform, row.preset)
                if row.tier == "preemptible" and not od_refs[host_key].done():
                    waiting_od.setdefault(host_key, []).append((row, cost))
                else:
                    ready.append((row, cost))
        else:
            row = costs[done]
            host_key = (row.project, row.platform, row.preset)
            if row.tier == "on_demand" and host_key in waiting_od:
                for sp_row, sp_cost in waiting_od.pop(host_key):
                    if sp_row.project in waiting:
                        waiting[sp_row.project].append((sp_row, sp_cost))
                    else:
                        ready.append((sp_row, sp_cost))
            if row.project in waiting:
                waiting[row.project].append((row, done))
                continue
            if row.tier == "preemptible" and not od_refs[host_key].done():
                waiting_od.setdefault(host_key, []).append((row, done))
                continue
            ready = [(row, done)]
        before = len(rows)
        for row, cost in ready:
            try:
                od_val = 0.0
                if row.tier == "preemptible":
                    try:
                        od_val = od_refs[(row.project, row.platform, row.preset)].result()
                    except (ValueError, KeyError, TypeError, IndexError, AttributeError, OverflowError):
                        od_val = 0.0
                final_row = finalize_pair(row, cost, od_val)
                if final_row is not None:
                    rows.append(final_row)
            except (
                ValueError,
                KeyError,
                TypeError,
                IndexError,
                AttributeError,
                OverflowError,
            ):
                rows.partial = True
        if len(rows) > before:
            publish()


def fetch_offers(project=None, region=None, read=None):
    read = read or QuoteRead()
    candidates = []
    tenants = items(cloud("iam", "v2", "tenant", "list", "--all", read=read))
    rows = Offers()
    with ThreadPoolExecutor(max_workers=12) as pool:
        for tenant in tenants:
            tid = tenant["metadata"]["id"]
            by_region = {}
            read.stage = "projects"
            # These requests have the same tenant, deadline and cancellation
            # token. Filter the response by active projects before pricing.
            advice = pool.submit(list_resources, "capacity resource-advice", tid, read)
            try:
                for item in items(list_resources("iam v2 project", tid, read)):
                    meta = item["metadata"]
                    reg = item["spec"]["region"]
                    if (
                        meta.get("parent_id") == tid
                        and (not project or project == meta["id"])
                        and (not region or region == reg)
                        and item.get("status", {}).get("project_state") == "ACTIVE"
                    ):
                        by_region.setdefault(reg, []).append(meta["id"])
                if by_region:
                    read.stage = "capacity"
                    candidates.extend(available(advice.result(), by_region, read.tier))
                else:
                    advice.cancel()
            except BaseException:
                read.cancel()
                raise
        read.stage = "estimates"
        _collect_costs(rows, candidates, pool, read)
    if read.cancelled:
        raise ValueError("Price check cancelled.")
    if rows.partial and not rows:
        raise ValueError("No verified Nebius estimates. Refresh to try again.")
    rows.sort(
        key=lambda row: (row.tier != "on_demand", row.total, row.region, row.platform, row.preset, row.project)
    )
    return rows


def list_resources(kind, project, read=None):
    return cloud(*kind.split(), "list", "--parent-id", project, "--all", read=read)


def _vast_module():
    if __package__:
        from . import tegpu_vast
    else:
        import tegpu_vast
    return tegpu_vast


def _row_order(row):
    return (row.tier != "on_demand", row.total, row.region, row.platform, row.preset, row.project)


def vast_enabled():
    return os.environ.get("TEGPU_VAST", "1") != "0"


def vast_rows(read=None):
    """Vast Secure Cloud rows priced for the same disk as the Nebius read (on-demand only)."""
    if not vast_enabled():
        return []
    if read is not None and (read.cancelled or getattr(read, "tier", "all") not in ("all", "on_demand")):
        return []
    disk = getattr(read, "disk_gib", 100) or 100
    sizes = set(QuoteRead.SUPPORTED_DISKS) | set(_rental_module().MODEL_DISKS.values())
    return _vast_module().rows(Offer, disk, sizes, timeout=20)


def vast_offer_rows(project, read=None):
    """A recheck of one chosen Vast row reads exactly that offer again."""
    if not vast_enabled() or (read is not None and read.cancelled):
        return []
    vast = _vast_module()
    oid = str(project).split(":", 1)[1]
    if not oid.isdigit():
        return []
    disk = getattr(read, "disk_gib", 100) or 100
    sizes = set(QuoteRead.SUPPORTED_DISKS) | set(_rental_module().MODEL_DISKS.values())
    return vast.offer_rows(Offer, int(oid), disk, sizes, timeout=20)


def with_vast(rows, extra):
    """One list, Nebius and Vast together, ordered by price; keeps the Nebius read's timing."""
    if not extra:
        return rows
    merged = Offers()
    merged.extend(rows)
    merged.extend(extra)
    for attr in ("checked", "observed", "expires", "partial", "streamed"):
        if hasattr(rows, attr):
            setattr(merged, attr, getattr(rows, attr))
    merged.sort(key=_row_order)
    return merged


def _call_live_rows(project=None, region=None, read=None, vendor="all"):
    norm_vendor = str(vendor or "all").strip().lower()
    if norm_vendor == "all":
        return live_rows(project, region, read)
    return live_rows(project, region, read, vendor=norm_vendor)


def live_rows(project=None, region=None, read=None, *, vendor="all"):
    started = time.monotonic()
    observed = time.time()
    norm_vendor = str(vendor or "all").strip().lower()
    if norm_vendor not in ("all", "nebius", "vast"):
        raise ValueError("Choose vendor all, nebius, or vast.")
    if project and str(project).startswith("vast:"):
        # Refresh or recheck of a Vast row: only Vast Secure Cloud is read.
        rows = Offers()
        rows.extend(r for r in vast_offer_rows(project, read) if not region or r.region == region)
        rows.sort(key=_row_order)
        return rows
    is_vast_region = isinstance(region, str) and region.startswith("Vast · ")
    if norm_vendor == "vast" or is_vast_region:
        rows = Offers()
        extra = [r for r in vast_rows(read) if not region or r.region == region]
        rows.extend(sorted(extra, key=_row_order))
        rows.checked = timestamp()
        rows.observed = observed
        rows.expires = started + REFRESH_SECONDS
        return rows
    want_vast = norm_vendor == "all" and not project and not region and vast_enabled()
    vast_pool = ThreadPoolExecutor(max_workers=1) if want_vast else None
    orig_progress = getattr(read, "progress", None) if read is not None else None
    if want_vast and read is not None and orig_progress is not None:
        prog_lock = threading.Lock()
        stream_state = {"neb": None, "vast": []}

        def _emit_merged():
            neb = stream_state["neb"]
            vst = stream_state["vast"]
            if neb is None:
                base = Offers()
                base.checked = timestamp()
                base.observed = observed
                base.expires = started + REFRESH_SECONDS
                base.loading = True
                snap = with_vast(base, vst)
                snap.loading = True
            else:
                snap = with_vast(neb, vst)
                if getattr(neb, "loading", False):
                    snap.loading = True
            if snap and not read.cancelled:
                orig_progress(snap)

        def _on_neb_progress(neb_snap):
            with prog_lock:
                stream_state["neb"] = neb_snap
                _emit_merged()

        def _on_vast_done(fut):
            try:
                got = fut.result() or []
            except Exception:
                return
            if not got or read.cancelled:
                return
            with prog_lock:
                stream_state["vast"] = got
                _emit_merged()

        read.progress = _on_neb_progress
        vast_task = vast_pool.submit(vast_rows, read)
        vast_task.add_done_callback(_on_vast_done)
    else:
        vast_task = vast_pool.submit(vast_rows, read) if vast_pool else None
    try:
        try:
            rows = fetch_offers(project, region, read)
        except (TypeError, KeyError, IndexError, AttributeError, OverflowError) as exc:
            raise ValueError(
                "Incomplete provider response. No estimate or allocation."
            ) from exc
        except ValueError:
            if read is not None and read.cancelled:
                raise
            extra = _vast_result(vast_task, read)
            if not extra:
                raise
            # Nebius unavailable: still show Vast Secure Cloud, marked partial.
            rows = Offers()
            rows.partial = True
            rows.extend(sorted(extra, key=_row_order))
            return rows
        if not price_time_left(started + REFRESH_SECONDS, observed):
            raise ValueError("Provider quotes expired while loading. Refresh to continue.")
        return with_vast(rows, _vast_result(vast_task, read))
    finally:
        if read is not None and orig_progress is not None:
            read.progress = orig_progress
        if vast_pool:
            vast_pool.shutdown(wait=False, cancel_futures=True)


def _vast_result(task, read=None, limit=20):
    """Wait for the Vast read, but never past a cancel or the time limit."""
    if task is None:
        return []
    end = time.monotonic() + limit
    while not task.done():
        if (read is not None and read.cancelled) or time.monotonic() >= end:
            task.cancel()
            return []
        if read is not None:
            read.stop.wait(0.05)
        else:
            time.sleep(0.05)
    try:
        return task.result()
    except Exception:
        return []


def quote_payload(rows, as_of):
    """Share the read-only estimate format without exposing project identifiers."""
    vast = _vast_module()
    gpus = []
    for r in rows:
        is_vast = r.platform == "vast"
        ram_v = getattr(r, "ram_gb", None)
        if ram_v is None:
            m_ram = re.fullmatch(r"1gpu-\d+vcpu-(\d+)gb", str(getattr(r, "preset", "") or ""))
            ram_v = int(m_ram[1]) if m_ram else 0
        item = {
            "name": r.label,
            "provider": "vast" if is_vast else "nebius",
            "vendor": "vast" if is_vast else "nebius",
            "vendor_label": "Vast.ai" if is_vast else "Nebius",
            "card_id": vast.card_id(r.label, r.vram, ram_gb=ram_v or None, vendor="vast" if is_vast else "nebius"),
            "platform": r.platform,
            "preset": r.preset,
            "vram": r.vram,
            "ram_gb": ram_v,
            "region": r.region,
            "available": r.count,
            "tier": r.tier,
            "rentable": True,
            "compute_usd_hr": r.price,
            "disk_usd_hr": r.disk,
            "disk_gib": r.disk_gib,
            "total_usd_hr": round(r.total, 7),
        }
        if is_vast and str(r.project).startswith("vast:"):
            # A Vast offer number is public marketplace data, not an account identifier.
            item["offer"] = int(str(r.project)[5:])
            item["secure_cloud"] = True
            item["hosting_type"] = vast.SECURE_HOSTING_TYPE
            if getattr(r, "inet_down_cost", 0) > 0:
                item["inet_down_usd_gb"] = round(float(r.inet_down_cost), 7)
        if r.rate160:
            item["rate160"] = r.rate160
        if r.extra_rates:
            item["disk_rates"] = {str(g): v for g, v in r.extra_rates}
        if r.tier == "preemptible":
            if r.on_demand_total > 0:
                item["on_demand_usd_hr"] = round(r.on_demand_total, 7)
            if r.savings_pct > 0:
                item["savings_pct"] = r.savings_pct
            if r.avg_total > 0:
                item["avg_30d_usd_hr"] = round(r.avg_total, 7)
            if r.p95_total > 0:
                item["p95_30d_usd_hr"] = round(r.p95_total, 7)
            if r.evict_30d_pct >= 0:
                item["evict_30d_pct"] = r.evict_30d_pct
            if r.spot_cap > 0:
                item["spot_cap_usd_hr"] = round(r.spot_cap + r.disk, 7)
            if r.flat_spot:
                item["flat_spot"] = True
        gpus.append(item)
    return {
        "schema": 2,
        "roof_label": "ToolsEnabled GPU Rentals",
        "source": "live",
        "fetched_at": as_of,
        "partial": getattr(rows, "partial", False),
        "refresh_seconds": REFRESH_SECONDS,
        "display_refresh_seconds": DISPLAY_REFRESH_SECONDS,
        "reservation": False,
        "pricing": RATE_URL,
        "vendors": {
            "nebius": {"label": "Nebius"},
            "vast": {"label": "Vast.ai", "secure_cloud_only": True, "hosting_type": vast.SECURE_HOSTING_TYPE},
        },
        "gpus": gpus,
    }


def confirm_quote(row):
    for current in live_rows(
        row.project,
        row.region,
        QuoteRead(disk_gib=row.disk_gib, tier=row.tier),
    ):
        if (
            current.identity == row.identity
            and current.price == row.price
            and current.disk_gib == row.disk_gib
            and current.disk == row.disk
        ):
            return current
    raise ValueError("Capacity or price changed. Review the current offers.")


def timestamp():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def trial_network(project, purpose="trial"):
    """Find or create only a dedicated network and its verified subnet."""
    if purpose not in ("trial", "rental"):
        raise ValueError("Unknown network purpose.")

    def ensure(resource, name, *args):
        def matching():
            return [
                x
                for x in items(list_resources("vpc " + resource, project))
                if x["metadata"].get("name") == name
            ]

        found = matching()
        if not found:
            cloud(
                "vpc",
                resource,
                "create",
                "--name",
                name,
                "--parent-id",
                project,
                "--labels",
                "tegpu=" + purpose,
                *args,
            )
            found = matching()
        if len(found) != 1:
            raise ValueError("Unable to verify " + purpose + " " + resource + ".")
        meta = found[0]["metadata"]
        if (
            meta.get("parent_id") != project
            or meta.get("labels", {}).get("tegpu") != purpose
        ):
            raise ValueError(
                "Existing "
                + resource
                + " has different ownership. Choose an existing subnet."
            )
        return found[0]

    net = ensure("network", "tegpu-" + purpose)
    nid = net["metadata"]["id"]
    subnet = ensure("subnet", "tegpu-" + purpose + "-subnet", "--network-id", nid)
    if subnet["spec"].get("network_id") != nid:
        raise ValueError("Subnet is attached to a different network.")
    return subnet["metadata"]["id"]


def authorize():
    """The provider handles its own OAuth consent, callback, and token storage."""
    if not sys.stdin.isatty() or not sys.stderr.isatty():
        raise ValueError(
            "Connect from an interactive terminal on the computer signed in to Nebius."
        )
    nebius_exe = _nebius_bin()
    if not shutil.which("nebius") and nebius_exe == "nebius":
        raise ValueError("Install the official Nebius CLI before connecting.")
    print(
        f"  Authorize {PROFILE or 'the active profile'} in Nebius on this computer. No GPU will be created.",
        flush=True,
    )
    # OAuth prompts go straight to the operator's terminal, never through a log.
    r = subprocess.run(
        [
            nebius_exe,
            "iam",
            "whoami",
            *(["--profile", PROFILE] if PROFILE else []),
            "--no-browser",
            "--auth-timeout",
            "15m",
            "--no-check-update",
            "--format",
            "json",
        ],
        stdout=subprocess.DEVNULL,
        timeout=930,
    )
    if r.returncode:
        raise ValueError("CLI authorization did not complete.")
    print("  Nebius CLI connected.")


def projects():
    rows = []
    for tenant in items(cloud("iam", "v2", "tenant", "list", "--all")):
        key = tenant["metadata"]["id"]
        for project in items(list_resources("iam v2 project", key)):
            meta = project["metadata"]
            if meta.get("parent_id") == key:
                rows.append(
                    (project["spec"]["region"] + " · " + meta["name"], meta["id"])
                )
    if not rows:
        raise ValueError(
            "No accessible project found. Check tenant setup and billing in the Nebius console."
        )
    return rows


def menu_design():
    if (
        not (sys.stdin.isatty() and sys.stdout.isatty())
        or os.environ.get("TERM") == "dumb"
    ):
        return None
    td = os.environ.get("TEGPU_TESOLO_DIR", "").strip()
    candidates = [
        Path(td) / "tesolo_design.py" if td else None,
        Path(__file__).resolve().parents[2] / "tesolo" / "tesolo_design.py",
        Path(__file__).resolve().with_name("tegpu_terminal.py"),
        Path.home() / ".local/share/tesolo/current/tesolo_design.py",
    ]
    path = next((c for c in candidates if c and c.is_file()), Path(__file__).resolve().with_name("tegpu_terminal.py"))
    if not path.is_file():
        return None
    spec = importlib.util.spec_from_file_location("terminal_design", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def picker_home():
    if os.environ.get("TESOLO_STATE_HOME"):
        return Path(os.environ["TESOLO_STATE_HOME"]).expanduser()
    profile = Path.home() / ".local/share/tegpu/state/local-gpu"
    if profile.is_dir():
        return profile
    return Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state") / "tesolo"


def _tier_tabs(d, menu, paint, active_tier, counts):
    if counts is None or menu.room < 22:
        return False
    on_n = counts.get("on_demand", 0)
    sp_n = counts.get("preemptible", 0)
    is_spot = active_tier == "preemptible"
    if menu.room >= 56:
        left_txt = ("● " if not is_spot else "O ") + f"On-Demand ({on_n})"
        right_txt = ("● " if is_spot else "P ") + f"Preemptible · Spot ({sp_n})"
        hint = "   S  Tier" if menu.room >= 68 else ""
    elif menu.room >= 36:
        left_txt = ("● " if not is_spot else "O ") + f"On-Demand ({on_n})"
        right_txt = ("● " if is_spot else "P ") + f"Spot ({sp_n})"
        hint = ""
    else:
        left_txt = ("●" if not is_spot else "O") + f" On-Dem({on_n})"
        right_txt = ("●" if is_spot else "P") + f" Spot({sp_n})"
        hint = ""
    if hasattr(menu, "pill"):
        left = (menu.pill(left_txt, "teal", fill="pill_teal", back="raised", bold=True)
                if not is_spot else paint(left_txt, "dim"))
        right = (menu.pill(right_txt, "good", fill="pill_good", back="raised", bold=True)
                 if is_spot else paint(right_txt, "dim"))
    else:
        left = paint(left_txt, "teal" if not is_spot else "dim", not is_spot)
        right = paint(right_txt, "teal" if is_spot else "dim", is_spot)
    if hint:
        if hasattr(menu, "keycap"):
            right += paint("   ", "dim") + menu.keycap("S", back="raised", tone="blue") + paint("  Tier", "dim")
        else:
            right += paint(hint, "dim")
    menu.pair(left, right, "raised")
    menu.links((left_txt, "tier:on_demand"), (right_txt, "tier:preemptible"))
    return True


def _evict_badge(row):
    if row.flat_spot:
        return "Flat"
    if row.evict_30d_pct >= 0:
        return f"{row.evict_30d_pct:4.1f}%"
    return "  —  "


def _evict_tone(row):
    if row.flat_spot:
        return "good"
    if row.evict_30d_pct < 0:
        return "dim"
    if row.evict_30d_pct < 5.0:
        return "good"
    if row.evict_30d_pct < 15.0:
        return "warn"
    return "bad"


def _avg_badge(row):
    if row.flat_spot:
        return f"${row.total:.2f}"
    if row.avg_total > 0:
        return f"${row.avg_total:.2f}"
    return "  —  "


def _gpu_est_tps(label, vram):
    """Approximate single-GPU throughput reference (tok/s) for relative price-performance gauges."""
    low = str(label or "").lower()
    if "b200" in low:
        return 390.0
    if "h200" in low or vram >= 140:
        return 280.0
    if "h100" in low:
        return 210.0
    if "rtx" in low and ("6000" in low or vram >= 90):
        return 155.0
    if "a100" in low:
        return 140.0
    if "l40" in low or vram >= 48:
        return 92.0
    return 65.0


def _setup_fit(row, setup):
    if not setup or row is None:
        return None
    rental = _rental_module()
    return rental.assess_fit(
        setup.get("model"),
        row.vram,
        ram=rental.host_ram_gib(row),
        settings=setup.get("settings"),
        minutes_val=setup.get("minutes"),
        tier=getattr(row, "tier", "on_demand"),
        evict_30d_pct=getattr(row, "evict_30d_pct", -1.0),
        file_bytes=setup.get("file_bytes"),
    )


def _setup_row_rate(row, setup):
    if not setup:
        return row.total, True
    disk = int(setup.get("disk") or 100)
    if disk == row.disk_gib:
        return row.total, True
    val = row.rate_for_disk(disk)
    if math.isfinite(val) and val > 0:
        return val, True
    return row.total, False


def _setup_banner(d, menu, paint, setup):
    if not setup or menu.room < 26:
        return False
    rental = _rental_module()
    cfg = setup["settings"]
    preset_txt = rental.preset_label(cfg, model=setup.get("model"))
    ctx_txt = rental.setting_text("context", cfg["context"])
    kv_tag = f" {cfg['kv_type']}" if cfg.get("kv_type") and cfg.get("kv_type") != "auto" else ""
    dest = rental.DESTINATIONS.get(setup.get("open", "api"), "API")
    right_txt = "M Edit · X Clear" if menu.room >= 64 else "M · X"
    avail = max(10, menu.room - d.cells(right_txt) - 2)
    options = (
        f"◈ Setup · {setup['label']} · {preset_txt} ({cfg['slots']}×{ctx_txt}{kv_tag}) · {setup['minutes']}m · {dest}",
        f"◈ Setup · {setup['label']} · {cfg['slots']}×{ctx_txt} · {setup['minutes']}m",
        f"◈ {setup['label']} · {setup['minutes']}m",
        f"◈ {setup['label']}",
    )
    left_txt = next((v for v in options if d.cells(v) <= avail), d.fit(options[-1], avail).rstrip())
    menu.pair(paint(left_txt, "teal", True), paint(right_txt, "blue", True), "raised", "teal")
    menu.links(("M Edit", "m"), ("X Clear", "x"), ("M", "m"), ("X", "x"))
    return True


def _vendor_tabs(d, menu, paint, active_vendor, vendor_counts):
    if vendor_counts is None or menu.room < 32:
        return False
    all_n = vendor_counts.get("all", 0)
    neb_n = vendor_counts.get("nebius", 0)
    vast_n = vendor_counts.get("vast", 0)
    def _chip(lbl, active, tone):
        if active and hasattr(menu, "pill"):
            return menu.pill("● " + lbl, tone, fill="pill_" + tone, back="raised", bold=True)
        return paint(("● " if active else "  ") + lbl, tone if active else "dim", active)
    a_lbl = f"All Vendors ({all_n})" if menu.room >= 72 else f"All ({all_n})"
    n_lbl = f"Nebius ({neb_n})"
    v_lbl = f"Vast.ai · Secure Cloud ({vast_n})" if menu.room >= 80 else (f"Vast.ai SC ({vast_n})" if menu.room >= 56 else f"Vast ({vast_n})")
    left = _chip(a_lbl, active_vendor == "all", "teal") + menu.bg["raised"] + "  " + _chip(n_lbl, active_vendor == "nebius", "blue") + menu.bg["raised"] + "  " + _chip(v_lbl, active_vendor == "vast", "good")
    right = (menu.keycap("←→", back="raised", tone="blue") + paint(" Vendor", "dim")) if (hasattr(menu, "keycap") and menu.room >= 64) else (paint("←→ Vendor", "dim") if menu.room >= 48 else "")
    menu.pair(left, right, "raised")
    menu.links((a_lbl, "vendor:all"), (n_lbl, "vendor:nebius"), (v_lbl, "vendor:vast"), ("←→ Vendor", "v"))
    return True


def _row_vendor_and_region(row):
    if getattr(row, "platform", "") == "vast":
        reg = str(getattr(row, "region", "") or "")
        if reg.startswith("Vast · "):
            reg = reg[7:]
        return "Vast.ai", reg or "??"
    return "Nebius", str(getattr(row, "region", "") or "")


def gpu_frame(
    d,
    rows,
    idx,
    as_of,
    nav,
    *,
    reading=None,
    message="",
    tier="on_demand",
    counts=None,
    peer=None,
    setup=None,
    allow_setup=False,
    vendor="all",
    vendor_counts=None,
):
    cols, height = d.size()
    is_spot = tier == "preemptible"
    if vendor == "vast":
        name = "ToolsEnabled GPU Rentals › Vast.ai" if cols >= 68 else ("ToolsEnabled GPU Rentals" if cols >= 48 else "GPU Rentals")
        right_tag = "Vast.ai · Secure Cloud" if cols >= 48 else "GPU"
        scope_lbl = "Vast.ai · Secure Cloud"
    elif vendor == "nebius":
        name = "ToolsEnabled GPU Rentals › Nebius" if cols >= 68 else ("ToolsEnabled GPU Rentals" if cols >= 48 else "GPU Rentals")
        right_tag = ("Nebius · Spot" if is_spot else "Nebius") if cols >= 48 else "GPU"
        scope_lbl = "Nebius"
    else:
        name = "ToolsEnabled GPU Rentals" if cols >= 48 else "GPU Rentals"
        right_tag = ("Spot · All Vendors" if is_spot else "All Vendors") if cols >= 48 else "GPU"
        scope_lbl = "ToolsEnabled GPU Rentals"
    menu = d.Menu(
        cols,
        height,
        d.preference(picker_home()),
        name,
        right_tag,
    )
    menu.nav = nav
    paint = menu.paint
    if not rows:
        if reading is not None:
            spin = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[int(time.monotonic() * 8) % 10]
            menu.pair(
                paint(f"{spin} Checking ToolsEnabled GPU Rentals", "ink", True),
                paint(f"{reading}s", "teal", True),
                "raised",
            )
            _tier_tabs(d, menu, paint, tier, counts)
            _vendor_tabs(d, menu, paint, vendor, vendor_counts)
            if setup:
                _setup_banner(d, menu, paint, setup)
            menu.notice("Reading live capacity and prices from separate vendors (Nebius, Vast.ai Secure Cloud)…", "teal", 2)
        else:
            has_other = bool((counts and sum(counts.values()) > 0) or (vendor_counts and vendor_counts.get("all", 0) > 0))
            title = (
                ("No spot GPUs in view" if is_spot else f"No {scope_lbl} GPUs in view")
                if has_other
                else "Prices unavailable"
            )
            menu.row(paint(title, "warn", True), "raised", "warn")
            _tier_tabs(d, menu, paint, tier, counts)
            _vendor_tabs(d, menu, paint, vendor, vendor_counts)
            if setup:
                _setup_banner(d, menu, paint, setup)
            menu.bind("", anchor=True)
            empty_msg = (
                "Press ← or → to switch vendors or S to switch tiers."
                if has_other and not message
                else message
            )
            menu.notice(empty_msg, "body", 4)
        menu.notice("ToolsEnabled connects your separate vendor accounts (Nebius, Vast.ai Secure Cloud). Checking prices never reserves a GPU.", "dim", 2)
        setup_hint = ("M  Edit setup    " if setup else "M  Setup first    ") if allow_setup else ""
        menu.footer(
            "Esc  Back",
            [
                f"{setup_hint}V  Vendor    S  Tier    R  Refresh    D  Theme"
                if reading is None and counts is not None
                else (f"{setup_hint}D  Theme" if reading is not None else f"{setup_hint}V  Vendor    R  Refresh    D  Theme"),
                f"{setup_hint}R  Refresh" if reading is None else (setup_hint.strip() or ""),
            ],
        )
        menu.links(("M  Setup first", "m"), ("M  Edit setup", "m"), ("V  Vendor", "v"), ("D  Theme", "d"), ("S  Tier", "s"))
        return menu.finish()

    status = "● Live · " + as_of[11:19] + " UTC"
    status_tone = "good"
    if reading is not None:
        label = "More prices" if getattr(rows, "loading", False) else "Refreshing"
        status = f"◌ {label} · {reading}s"
        status_tone = "warn"
    title = ("Pick GPU for setup" if setup else "Select a GPU") if menu.room >= 36 else "GPU"
    if menu.room < 28:
        status = f"Read {reading}s" if reading is not None else "● Live"
    status_view = (
        menu.pill(status, status_tone, fill="pill_" + status_tone, back="raised", bold=True)
        if hasattr(menu, "pill") and menu.room >= 48
        else paint(status, status_tone if reading is None else "teal", True)
    )
    menu.pair(paint(title, "ink", True), status_view, "raised")
    has_tabs = _tier_tabs(d, menu, paint, tier, counts)
    has_vendor_tabs = _vendor_tabs(d, menu, paint, vendor, vendor_counts) if height >= 14 else False
    has_setup_bar = _setup_banner(d, menu, paint, setup) if height >= 12 else False
    # Keep the price visible even in vertical splits. More detail is always
    # available for the selected row, including its region and exact preset.
    count = len(str(len(rows)))
    eff_wide = menu.room >= 100
    ultra_wide = menu.room >= 92
    very_wide = menu.room >= 76
    wide = menu.room >= 60
    middle = menu.room >= 42
    short = height < (15 if (has_tabs and has_setup_bar) else 14 if (has_tabs or has_setup_bar) else 13)
    # Dynamically size GPU name column so full names (e.g. "H200 141GB SXM") never clip when space permits.
    max_lbl = max((d.cells(r.label) for r in rows), default=12)
    show_vendor_col = bool(vendor_counts is not None and menu.room >= 68)
    if very_wide:
        fixed_tail = ((46 if show_vendor_col else 37) if is_spot else (42 if show_vendor_col else 33)) + (15 if eff_wide else (7 if ultra_wide else 0)) + 13 + count + 3
        name_col = max(13, min(22, max_lbl + 1, max(13, menu.room - fixed_tail)))
    elif wide:
        fixed_tail = (32 if is_spot else 35) + 12 + count + 3
        name_col = max(12, min(18, max_lbl, max(12, menu.room - fixed_tail)))
    else:
        name_col = max(12, min(16, max_lbl))
    heading = " " * (count + 3) + d.fit("GPU", name_col)
    if is_spot:
        if middle:
            heading += "   VRAM"
        if very_wide:
            heading += ("  Vendor   Region      30d Avg  Evict" if show_vendor_col else "   Region       30d Avg  Evict")
            if eff_wide:
                heading += "   Eff (t/s/$)"
        elif wide:
            heading += ("  Vendor" if show_vendor_col else "") + "   30d Avg   Evict"
    else:
        if middle:
            heading += "   VRAM"
        if wide:
            heading += ("  Vendor   Region       Count" if show_vendor_col else "    Region       Count")
            if eff_wide:
                heading += "   Eff (t/s/$)"
    if not short:
        rate_hdr = f"{setup['disk']}G USD/h" if (setup and setup.get("disk", 100) > 100 and menu.room >= 60) else "USD/h"
        menu.pair(paint(heading, "dim", True), paint(rate_hdr, "dim", True), "base")
    partial = getattr(rows, "partial", False)
    selected_fit = _setup_fit(rows[idx], setup) if (setup and idx is not None and idx < len(rows)) else None
    has_fit_detail = bool(not short and setup and selected_fit is not None)
    extra_lines = int(has_tabs) + int(has_vendor_tabs) + int(has_setup_bar) + int(has_fit_detail) + int(not short and (is_spot or peer is not None))
    capacity = max(
        1,
        height - (7 if short else 10) - int(partial) - int(not wide and not short) - extra_lines,
    )
    list_start = len(menu.lines)
    visible_rows = d.window(rows, idx if idx is not None else 0, capacity)
    max_vram = max((r.vram for r in rows), default=80) or 80
    max_eff = max((_gpu_est_tps(r.label, r.vram) / max(0.01, r.total) for r in rows), default=100.0) or 100.0
    for i, row in visible_rows:
        on = i == idx
        row_shade = "focus" if on else "panel"
        row_fit = _setup_fit(row, setup) if setup else None
        row_blocked = bool(row_fit and row_fit["level"] == "block")
        row_danger = bool(row_fit and row_fit["level"] == "danger")
        row_warn = bool(row_fit and row_fit["level"] == "warn")
        row_rate, exact_disk = _setup_row_rate(row, setup)
        price_plain = f"${row_rate:.2f}/h" + ("" if exact_disk else "*")
        if row_blocked:
            badge_plain = "✕ WON'T FIT" if menu.room >= 48 else "✕ NO"
            price_cells = d.cells(badge_plain)
            price_styled = (
                menu.pill(badge_plain, "bad", fill="pill_bad", back=row_shade, bold=True, pad=False)
                if hasattr(menu, "pill")
                else paint(badge_plain, "bad", True)
            )
        else:
            tag_plain = ""
            tag_tone = "good"
            if row_danger and menu.room >= 52:
                tag_plain, tag_tone = "✕ OOM", "bad"
            elif row_warn and menu.room >= 56:
                tag_plain, tag_tone = "▲ Risk", "warn"
            elif is_spot and row.savings_pct > 0 and menu.room >= 66:
                tag_plain, tag_tone = f"-{row.savings_pct}%", "good"
            elif row_fit and row_fit["level"] == "ok" and menu.room >= 66:
                tag_plain, tag_tone = "● Fits", "good"
            price_cells = d.cells(price_plain) + (d.cells(tag_plain) + 2 if tag_plain else 0)
            if tag_plain:
                tag_view = (
                    menu.pill(tag_plain, tag_tone, fill="pill_" + tag_tone, back=row_shade, bold=True, pad=False)
                    if hasattr(menu, "pill")
                    else paint(tag_plain, tag_tone, True)
                )
                price_styled = tag_view + menu.bg[row_shade] + " " + paint(price_plain, "bad" if row_danger else "teal", True if (on or row_danger) else False)
            else:
                price_styled = paint(price_plain, "bad" if row_danger else "teal", on or row_danger)
        prefix_plain = f"{'›' if on else ' '} {i + 1:>{count}} "
        available = menu.room - price_cells - 2
        lbl_tone = (
            "bad" if (on and (row_blocked or row_danger))
            else "dim" if row_blocked
            else "ink" if on
            else "body"
        )
        if d.cells(prefix_plain + row.label) > available:
            tight = f"{'›' if on else ' '}{i + 1} "
            short_name = row.label.replace("RTX PRO ", "RTX")
            options = [tight + row.label, tight + short_name, short_name]
            plain_lbl = next((s for s in options if d.cells(s) <= available), str(i + 1))
            left_styled = paint(d.fit(plain_lbl, max(1, available)), lbl_tone, on)
        else:
            num_s = f"{i + 1:>{count}}"
            if hasattr(menu, "keycap") and menu.room >= 36:
                pfx_styled = (
                    paint("› " if on else "  ", "bad" if (on and (row_blocked or row_danger)) else ("blue" if on else "dim"), True)
                    + menu.keycap(num_s, active=on, back=row_shade, tone="bad" if (row_blocked or row_danger) else "blue")
                    + menu.bg[row_shade] + " "
                )
            else:
                pfx_styled = paint(prefix_plain, "bad" if (on and (row_blocked or row_danger)) else ("blue" if on else "dim"), on)
            name_pad = name_col if middle else max(1, available - len(prefix_plain))
            left_styled = pfx_styled + paint(d.fit(row.label, name_pad) if middle else row.label, lbl_tone, on)
            if middle:
                left_styled += paint(f" {row.vram:>3} GB", "body" if (on and not row_blocked) else "dim")
            r_vend, r_reg = _row_vendor_and_region(row)
            v_tone = "good" if r_vend == "Vast.ai" else "blue"
            if is_spot:
                ev_str = _evict_badge(row)
                ev_tone = _evict_tone(row)
                if very_wide:
                    if show_vendor_col:
                        left_styled += paint(f"  {r_vend:<7}", "dim" if row_blocked else v_tone) + paint(f"  {r_reg:<10} ", "dim") + paint(f"{_avg_badge(row):>7}  ", "dim" if row_blocked else "body") + paint(f"{ev_str:>5}", "dim" if row_blocked else ev_tone, ev_tone != "dim" and not row_blocked)
                    else:
                        left_styled += paint(f"  {r_reg:<11} ", "dim") + paint(f"{_avg_badge(row):>7}  ", "dim" if row_blocked else "body") + paint(f"{ev_str:>5}", "dim" if row_blocked else ev_tone, ev_tone != "dim" and not row_blocked)
                    if eff_wide and not row_blocked and hasattr(menu, "gpu_efficiency_gauge") and d.cells(left_styled) + 15 <= available:
                        left_styled += menu.bg[row_shade] + "   " + menu.gpu_efficiency_gauge(_gpu_est_tps(row.label, row.vram), row.total, max_eff, unit="$", width=6, shade=row_shade)
                    elif ultra_wide and not row_blocked and hasattr(menu, "grad_meter") and d.cells(left_styled) + 7 <= available:
                        ev_pct = 0.0 if row.flat_spot else max(0.0, min(100.0, row.evict_30d_pct * 3.0))
                        left_styled += menu.bg[row_shade] + "  " + menu.grad_meter(ev_pct, 5, tone="evict", shade=row_shade)
                elif wide:
                    v_part = paint(f"  {r_vend:<7}", "dim" if row_blocked else v_tone) if show_vendor_col else ""
                    left_styled += v_part + paint(f"  {_avg_badge(row):>7}   ", "dim" if row_blocked else "body") + paint(f"{ev_str:>5}", "dim" if row_blocked else ev_tone, ev_tone != "dim" and not row_blocked)
            else:
                if wide:
                    cnt_tone = "good" if row.count >= 4 else "warn"
                    if show_vendor_col:
                        left_styled += paint(f"  {r_vend:<7}", "dim" if row_blocked else v_tone) + paint(f"  {r_reg:<11} ", "dim") + paint(f"{row.count:>3}", "dim" if row_blocked else cnt_tone, not row_blocked)
                    else:
                        left_styled += paint(f"   {r_reg:<12} ", "dim") + paint(f"{row.count:>3}", "dim" if row_blocked else cnt_tone, not row_blocked)
                    if eff_wide and not row_blocked and hasattr(menu, "gpu_efficiency_gauge") and d.cells(left_styled) + 15 <= available:
                        left_styled += menu.bg[row_shade] + "   " + menu.gpu_efficiency_gauge(_gpu_est_tps(row.label, row.vram), row.total, max_eff, unit="$", width=6, shade=row_shade)
                    elif ultra_wide and not row_blocked and hasattr(menu, "grad_meter") and d.cells(left_styled) + 8 <= available:
                        left_styled += menu.bg[row_shade] + "  " + menu.grad_meter(100.0 * row.vram / max_vram, 6, tone="cobalt", shade=row_shade)
            if d.cells(left_styled) > available:
                left_styled = paint(d.fit(d.ANSI.sub("", left_styled), max(1, available)), lbl_tone, on)
        row_edge = ("bad" if (row_blocked or row_danger) else ("good" if is_spot else "blue")) if on else None
        menu.pair(
            left_styled,
            price_styled,
            row_shade,
            row_edge,
        )
        menu.bind("pick:" + str(i), anchor=on)
    if hasattr(menu, "scroll_rail") and visible_rows:
        menu.scroll_rail(list_start, len(visible_rows), len(rows), visible_rows[0][0], capacity)
    if idx is None:
        menu.notice(
            "Checking your selection…"
            if reading is not None
            else "Your selection is no longer available.",
            "warn",
            2,
        )
        menu.bind("", anchor=True)
        setup_hint = ("M  Edit setup    " if setup else "M  Setup first    ") if allow_setup else ""
        menu.footer("↑↓  Choose", [f"{setup_hint}S  Tier    D  Theme    Esc  Back", "S  Tier    D  Theme    Esc  Back", "D  Theme    Esc  Back", "Esc Back", "Esc"])
        menu.links(("M  Setup first", "m"), ("M  Edit setup", "m"), ("D  Theme", "d"), ("S  Tier", "s"))
        return menu.finish()
    selected = rows[idx]
    sel_rate, sel_exact = _setup_row_rate(selected, setup)
    if not short:
        menu.rule()
        badge = " · Spot" if is_spot else ""
        right_rate = f"${sel_rate:.4f}/h"
        if setup and sel_rate > 0:
            est_total = sel_rate * setup["minutes"] / 60.0
            sess_str = f" · ${est_total:.2f}/{setup['minutes']}m"
            if d.cells(f"{selected.label} · {selected.vram} GB{badge}") + d.cells(right_rate + sess_str) + 3 <= menu.room:
                right_rate += sess_str
        else:
            if is_spot and selected.savings_pct > 0 and menu.room >= 48:
                right_rate += f" (-{selected.savings_pct}%)"
            if menu.room >= 82 and selected.total > 0:
                sess_8h = f"  ·  ${selected.total * 8.0:.2f}/8h"
                if d.cells(f"{selected.label} · {selected.vram} GB{badge}") + d.cells(right_rate + sess_8h) + 3 <= menu.room:
                    right_rate += sess_8h
        sel_left = paint(f"{selected.label} · {selected.vram} GB", "ink", True)
        if badge:
            sel_left += paint(badge, "good", True)
        menu.pair(
            sel_left,
            paint(right_rate, "good" if (is_spot and selected.savings_pct > 0 and not setup) else "teal", True),
            "raised",
        )
    sel_vend, sel_reg = _row_vendor_and_region(selected)
    sel_vend_full = "Vast.ai · Secure Cloud" if sel_vend == "Vast.ai" else "Nebius"
    show_sel_vend = bool(vendor_counts is not None or sel_vend == "Vast.ai")
    if not wide:
        menu.pair(
            paint(f"{sel_vend} · {sel_reg}" if show_sel_vend else sel_reg, "teal"),
            paint(f"{selected.count} available", "good" if selected.count >= 4 else "warn"),
        )
        menu.notice(selected.preset, "body", 2)
    else:
        q_dot = menu.quorum(min(selected.count, 4), 4, tone="good", shade="panel") + " " if hasattr(menu, "quorum") else ""
        detail_txt = (
            f"{sel_vend_full}  ·  {sel_reg}  ·  {selected.preset}  ·  {selected.count} available now"
            if show_sel_vend
            else f"{sel_reg}  ·  {selected.preset}  ·  {selected.count} available now"
        )
        menu.row(q_dot + paint(detail_txt, "teal"), "panel")
    if has_fit_detail:
        lvl = selected_fit["level"]
        if lvl in ("block", "danger"):
            msg = "✕ " + (selected_fit["reasons"][0] if selected_fit["reasons"] else selected_fit["headline"])
            menu.row(paint(d.fit(msg, menu.room).rstrip(), "bad", True), "bad_bg", "bad")
        elif lvl == "warn":
            menu.row(paint(d.fit("▲ " + selected_fit["headline"], menu.room).rstrip(), "warn", True), "warn_bg", "warn")
        else:
            ssd_txt = f"{setup['disk']} GiB SSD" + ("" if sel_exact else " (quoting…)")
            menu.pair(paint("● " + selected_fit["headline"], "good", True), paint(ssd_txt, "dim"), "panel")
    if not short:
        if is_spot:
            if selected.flat_spot:
                spot_line = "Flat preemptible rate · 0.0% price-cap eviction · 60s notice"
            else:
                parts = []
                if selected.avg_total > 0:
                    parts.append(f"30d avg ${selected.avg_total:.2f}/h")
                if selected.evict_30d_pct >= 0:
                    parts.append(f"30d eviction {selected.evict_30d_pct:.1f}%")
                if selected.spot_cap > 0:
                    parts.append(f"cap ${selected.spot_cap + selected.disk:.2f}/h")
                parts.append("60s notice")
                spot_line = " · ".join(parts)
            ev_tone = "bad" if selected.evict_30d_pct >= 15 else ("warn" if selected.evict_30d_pct >= 10 else "good")
            if hasattr(menu, "grad_meter") and menu.room >= 86 and d.cells(spot_line) + 14 <= menu.room:
                ev_pct = 0.0 if selected.flat_spot else max(0.0, min(100.0, selected.evict_30d_pct * 3.5))
                bar_tone = "bad" if selected.evict_30d_pct >= 15 else ("warn" if selected.evict_30d_pct >= 10 else "evict")
                ev_bar = paint("Evict ", "dim") + menu.grad_meter(ev_pct, 6, tone=bar_tone, shade="panel")
                menu.pair(paint(spot_line, ev_tone), ev_bar, "panel")
            else:
                menu.notice(spot_line, ev_tone, 1)
        elif peer is not None:
            peer_parts = [f"Spot ${peer.total:.2f}/h"]
            if peer.savings_pct > 0:
                peer_parts[0] += f" (-{peer.savings_pct}%)"
            if peer.flat_spot:
                peer_parts.append("flat rate")
            else:
                if peer.avg_total > 0:
                    peer_parts.append(f"30d avg ${peer.avg_total:.2f}/h")
                if peer.evict_30d_pct >= 0:
                    peer_parts.append(f"evict {peer.evict_30d_pct:.1f}%")
            peer_parts.append("press S")
            peer_txt = " · ".join(peer_parts)
            if d.cells(peer_txt) + 2 <= menu.room:
                menu.row(paint("◆ ", "good", True) + paint(peer_txt, "good" if peer.savings_pct > 0 else "teal"), "panel")
            else:
                menu.notice(peer_txt, "dim", 1)
            menu.links(("press S", "s"))
    if partial:
        if vendor_counts and vendor_counts.get("nebius", 0) == 0 and vendor_counts.get("vast", 0) > 0:
            menu.notice("Nebius offers unavailable (sign in or refresh); showing Vast.ai · Secure Cloud.", "warn", 2)
        elif vendor_counts and vendor_counts.get("vast", 0) == 0 and vendor_counts.get("nebius", 0) > 0:
            menu.notice("Vast.ai offers unavailable; showing Nebius.", "warn", 2)
        else:
            menu.notice("Some vendor prices unavailable. Showing verified offers only.", "warn", 2)
    if message:
        if message.startswith("✕"):
            menu.row(paint(d.fit(message, menu.room).rstrip(), "bad", True), "bad_bg", "bad")
        else:
            menu.notice(message, "warn", 2)
    elif selected is not None and getattr(selected, "platform", "") == "vast":
        menu.notice(
            "ToolsEnabled GPU Rentals · Vendor: Vast.ai (Secure Cloud datacenter) · Enter to configure & launch"
            if menu.room >= 84 else "Vast.ai · Secure Cloud datacenter · Enter to launch",
            "teal", 1,
        )
    elif short:
        menu.row(paint("VM + SSD · taxes extra", "dim"))
    else:
        ssd_gib = setup["disk"] if setup else 100
        tail_note = (
            f"VM + {ssd_gib} GiB SSD · Dedicated (0% eviction). Traffic and taxes extra."
            if not is_spot and menu.room >= 62
            else f"VM + {ssd_gib} GiB SSD. Traffic and taxes extra."
        )
        menu.notice(tail_note, "dim", 1)
    tier_hint = "S  Tier    " if counts is not None else ""
    vendor_hint = "V  Vendor    " if vendor_counts is not None else ""
    setup_hint = ("M  Edit setup    X  Clear    " if setup else "M  Setup first    ") if allow_setup else ""
    setup_short = ("M  Setup    X  Clear    " if setup else "M  Setup    ") if allow_setup else ""
    sel_danger = bool(selected_fit and selected_fit["level"] in ("block", "danger"))
    if sel_danger:
        cta_lbl = "Enter  Review (OOM!)" if menu.room >= 38 else "Enter"
    elif setup:
        cta_lbl = "Enter  Review" if menu.room >= 36 else "Enter"
    else:
        cta_lbl = "Enter  Continue" if menu.room >= 36 else "Enter"
    menu.footer(
        cta_lbl,
        [
            f"{setup_hint}{vendor_hint}{tier_hint}D  Theme    Esc  Back",
            f"{setup_short}{vendor_hint}{tier_hint}D  Theme    Esc  Back",
            f"{vendor_hint}{tier_hint}D  Theme    Esc  Back",
            "D  Theme    Esc  Back",
            "Esc Back",
        ]
        if reading is not None
        else [
            f"{setup_hint}{vendor_hint}{tier_hint}R  Refresh    D  Theme    Esc  Back",
            f"{setup_short}{vendor_hint}{tier_hint}R  Refresh    D  Theme    Esc  Back",
            f"{vendor_hint}{tier_hint}R  Refresh    D  Theme    Esc  Back",
            "R  Refresh    D  Theme    Esc  Back",
            "R Refresh  Esc Back",
            "R  Esc Back",
            "Esc Back",
        ],
        blocked=False,
    )
    menu.links(
        ("M  Setup first", "m"), ("M  Edit setup", "m"), ("M  Setup", "m"), ("X  Clear", "x"),
        ("V  Vendor", "v"), ("S  Tier", "s"), ("D  Theme", "d"), ("R  Esc Back", "r"), ("Esc Back", "ESC"),
    )
    return menu.finish()


def _picker_order(rows, order, selected):
    """Retain row numbers for visible offers as more estimates arrive."""
    positions = {identity: i for i, identity in enumerate(order)}
    rows.sort(key=lambda row: positions.get(row.identity, len(order)))
    updated = [row.identity for row in rows]
    if selected is None:
        return updated, 0
    return updated, updated.index(selected) if selected in updated else None


def _filter_tier(all_rows, tier):
    filtered = [r for r in all_rows if getattr(r, "tier", "on_demand") == tier]
    if isinstance(all_rows, Offers):
        out = Offers(all_rows)
        out[:] = filtered
        return out
    return filtered


def _peer_offer(all_rows, current, target_tier):
    if current is None:
        return None
    candidates = [r for r in all_rows if getattr(r, "tier", "on_demand") == target_tier]
    exact = [
        r
        for r in candidates
        if (r.label, r.region, r.preset) == (current.label, current.region, current.preset)
    ]
    if exact:
        return min(exact, key=lambda r: r.total)
    same_gpu = [r for r in candidates if r.label == current.label]
    if same_gpu:
        return min(same_gpu, key=lambda r: r.total)
    return None


def _filter_vendor(all_rows, vendor):
    if vendor == "all":
        return all_rows
    filtered = [r for r in all_rows if ("vast" if getattr(r, "platform", "") == "vast" else "nebius") == vendor]
    if isinstance(all_rows, Offers):
        out = Offers(all_rows)
        out[:] = filtered
        return out
    return filtered


def gpu_picker(d, reload, selected=None, *, include_observed=False, initial_tier=None, setup=None, allow_setup=False, initial_vendor="all"):
    try:
        import termios
        import tty
    except ImportError:
        termios = tty = None

    fd = sys.stdin.fileno()
    original = termios.tcgetattr(fd)
    active_tier = (
        "preemptible"
        if (isinstance(selected, tuple) and len(selected) >= 4 and selected[3] == "preemptible")
        else normalize_tier(initial_tier)
        if initial_tier in TIERS
        else "on_demand"
    )
    pinned_tier = initial_tier in TIERS
    active_vendor = initial_vendor if initial_vendor in ("all", "nebius", "vast") else "all"
    idx = 0
    nav = {}
    all_rows = []
    rows = []
    orders = {"on_demand": [], "preemptible": []}
    message = as_of = ""
    started = expires = refresh = 0
    observed = None
    last = None
    task = read = None
    snapshots = deque(maxlen=1)
    incremental = False
    pool = ThreadPoolExecutor(max_workers=1)

    def _order_for_setup(items_list, order_list):
        if setup:
            def _key(r):
                fit = _setup_fit(r, setup)
                risky = 1 if (fit and fit["level"] in ("block", "danger")) else 0
                pos = order_list.index(r.identity) if r.identity in order_list else len(order_list)
                return (risky, pos)
            items_list.sort(key=_key)
            updated = [r.identity for r in items_list]
            if selected is None:
                return updated, 0
            return updated, updated.index(selected) if selected in updated else None
        return _picker_order(items_list, order_list, selected)

    def sync_tier():
        nonlocal rows, idx, active_tier, selected
        tier_filtered_all = _filter_vendor(all_rows, active_vendor)
        counts = {t: sum(1 for r in tier_filtered_all if getattr(r, "tier", "on_demand") == t) for t in TIERS}
        if tier_filtered_all and not counts[active_tier] and not pinned_tier:
            other = "preemptible" if active_tier == "on_demand" else "on_demand"
            if counts[other]:
                active_tier = other
        rows = _filter_tier(tier_filtered_all, active_tier)
        if rows:
            orders[active_tier], idx = _order_for_setup(rows, orders[active_tier])
        else:
            idx = 0
        return counts

    def compute_vendor_counts():
        tier_rows = _filter_tier(all_rows, active_tier)
        neb = sum(1 for r in tier_rows if getattr(r, "platform", "") != "vast")
        vst = sum(1 for r in tier_rows if getattr(r, "platform", "") == "vast")
        return {"all": len(tier_rows), "nebius": neb, "vast": vst}

    def _sentinel(tag):
        return (tag, None, None, None) if include_observed else (tag, None, None)

    try:
        tty.setraw(fd)
        print("\033[?1049h\033[?25l" + d.MOUSE_ON, end="", flush=True)
        counts = None
        painter = d.FramePainter() if hasattr(d, "FramePainter") else None
        rows_sig = None
        while True:
            now = time.monotonic()
            if task is not None and task.done():
                try:
                    fresh_rows = task.result()
                    if not fresh_rows:
                        raise ValueError("No ToolsEnabled GPU Rentals available right now.")
                    fresh_expires = getattr(fresh_rows, "expires", started + REFRESH_SECONDS)
                    fresh_observed = getattr(fresh_rows, "observed", None)
                    if not price_time_left(fresh_expires, fresh_observed, now=now):
                        raise ValueError(
                            "The price check expired. Refresh to try again."
                        )
                    fresh_sig = _offer_snapshot_key(fresh_rows)
                    changed = fresh_sig != rows_sig or not all_rows or bool(message)
                    all_rows = fresh_rows
                    expires = fresh_expires
                    observed = fresh_observed
                    if changed:
                        as_of = getattr(all_rows, "checked", None) or timestamp()
                        rows_sig = fresh_sig
                    has_tiers = any(getattr(r, "tier", "on_demand") == "preemptible" for r in all_rows) or pinned_tier
                    counts = sync_tier() if has_tiers else None
                    if not has_tiers:
                        rows = _filter_vendor(all_rows, active_vendor)
                        orders["on_demand"], idx = _order_for_setup(rows, orders["on_demand"])
                    # Idle display refreshes at most every 2 minutes; ENTER still re-checks >30s quotes.
                    refresh = max(now + 1, started + DISPLAY_REFRESH_SECONDS)
                    message = ""
                    if changed:
                        last = None
                except (ValueError, OSError) as exc:
                    message = (
                        str(exc)
                        if isinstance(exc, ValueError)
                        else "Could not read rental prices."
                    )
                    all_rows = []
                    rows = []
                    rows_sig = None
                    counts = None
                    refresh = float("inf") if message == AUTH else now + 10
                    last = None
                task = read = None
                snapshots.clear()
            # Keep an unexpired complete list during renewal. On first load
            # or expiry, let the user review offers as they become available.
            if snapshots and (not all_rows or incremental):
                current_all = snapshots.pop()
                if price_time_left(current_all.expires, current_all.observed, now=now):
                    all_rows = current_all
                    expires, as_of = all_rows.expires, all_rows.checked
                    observed = all_rows.observed
                    rows_sig = _offer_snapshot_key(all_rows)
                    has_tiers = any(getattr(r, "tier", "on_demand") == "preemptible" for r in all_rows) or pinned_tier
                    counts = sync_tier() if has_tiers else None
                    if not has_tiers:
                        rows = _filter_vendor(all_rows, active_vendor)
                        orders["on_demand"], idx = _order_for_setup(rows, orders["on_demand"])
                    if selected is None and rows and idx is not None:
                        selected = rows[idx].identity
                    last = None
                    incremental = True
            if task is None and now >= refresh:
                if rows and idx is not None and idx < len(rows):
                    selected = rows[idx].identity
                started = now
                incremental = False
                read = QuoteRead(progress=snapshots.append, include_large=bool(setup))
                task = pool.submit(reload, read)
                message = ""
            # Avoid 1s timer repaints during silent background refreshes once offers are already shown.
            reading = int(now - started) if (task is not None and (not rows or incremental)) else None
            cur_row = rows[idx] if (rows and idx is not None and idx < len(rows)) else None
            peer = (
                _peer_offer(all_rows, cur_row, "preemptible")
                if (counts is not None and active_tier == "on_demand" and cur_row is not None)
                else None
            )
            v_counts = compute_vendor_counts() if (vast_enabled() or active_vendor != "all") else None
            state = (bool(rows), len(rows), idx, reading, message, active_tier, active_vendor,
                     tuple(counts.items()) if counts else None,
                     tuple(v_counts.items()) if v_counts is not None else None)
            display_dirty = d.display_changed(nav, picker_home())
            if display_dirty or state != last:
                extra_kw = (
                    dict(tier=active_tier, counts=counts, peer=peer)
                    if counts is not None
                    else {}
                )
                if v_counts is not None:
                    extra_kw["vendor"] = active_vendor
                    extra_kw["vendor_counts"] = v_counts
                if allow_setup:
                    extra_kw["allow_setup"] = True
                if setup is not None:
                    extra_kw["setup"] = setup
                frame = gpu_frame(
                    d,
                    rows,
                    idx,
                    as_of,
                    nav,
                    reading=reading,
                    message=message,
                    **extra_kw,
                )
                # If a split changed during layout, drop this frame and its hit map.
                if "_size" in nav and tuple(d.size()) != nav["_size"]:
                    last = None
                    continue
                if painter is not None:
                    painter.write(frame, size=nav.get("_size"), force_full=display_dirty)
                else:
                    print("\033[?2026h" + frame + "\033[?2026l", end="", flush=True)
                last = state
            key = d.read_key(fd, 0.06)
            if key is None:
                continue
            key = d.pointer(key, nav)
            if key in ("ESC", "q", "Q", "CTRL_C", "EOF"):
                raise SystemExit(0)
            if allow_setup and key in ("m", "M", "c", "C"):
                return _sentinel("SETUP")
            if allow_setup and setup is not None and key in ("x", "X"):
                return _sentinel("CLEAR_SETUP")
            if key in ("r", "R"):
                if task is None:
                    refresh = 0
                continue
            vendor_arrow = v_counts is not None and key in ("LEFT", "RIGHT")
            if vendor_arrow or key in ("v", "V") or (isinstance(key, str) and key.startswith("vendor:")):
                if vendor_arrow or key in ("v", "V"):
                    order_v = ("all", "nebius", "vast")
                    delta = -1 if key == "LEFT" else 1
                    nxt_v = order_v[(order_v.index(active_vendor) + delta) % len(order_v)]
                else:
                    nxt_v = key.split(":", 1)[1]
                if nxt_v in ("all", "nebius", "vast") and nxt_v != active_vendor:
                    active_vendor = nxt_v
                    pinned_tier = True
                    cand_rows = _filter_vendor(all_rows, active_vendor)
                    if selected is not None and not any(r.identity == selected for r in cand_rows):
                        selected = None
                    message = ""
                    has_tiers = any(getattr(r, "tier", "on_demand") == "preemptible" for r in all_rows) or pinned_tier
                    counts = sync_tier() if has_tiers else None
                    if not has_tiers:
                        rows = cand_rows
                        orders["on_demand"], idx = _order_for_setup(rows, orders["on_demand"])
                    if rows and (idx is None or idx >= len(rows)):
                        idx = 0
                    selected = rows[idx].identity if (rows and idx is not None and idx < len(rows)) else None
                    last = None
                continue
            if key in ("d", "D"):
                home = picker_home()
                mode = d.MODES[(d.MODES.index(d.preference(home)) + 1) % len(d.MODES)]
                try:
                    d.save(home, mode)
                except OSError:
                    message = "Could not save this theme."
                continue
            target_tier = None
            if key in ("s", "S"):
                target_tier = "preemptible" if active_tier == "on_demand" else "on_demand"
            elif key in ("o", "O", "tier:on_demand"):
                target_tier = "on_demand"
            elif key in ("p", "P", "tier:preemptible"):
                target_tier = "preemptible"
            if target_tier is not None and all_rows:
                pinned_tier = True
                if target_tier != active_tier:
                    cur_row = rows[idx] if (rows and idx is not None and idx < len(rows)) else None
                    match = _peer_offer(all_rows, cur_row, target_tier)
                    active_tier = target_tier
                    selected = match.identity if match is not None else None
                    counts = sync_tier()
                    if rows and idx is not None and idx < len(rows):
                        selected = rows[idx].identity
                    last = None
                continue
            if not rows:
                continue
            if key == "ENTER" and idx is not None:
                if not price_time_left(expires, observed, now=now):
                    # Displayed quote is older than 30s; re-check live price before selecting.
                    if task is None:
                        refresh = now
                    continue
                picked = rows[idx]
                if include_observed:
                    return picked, as_of, expires, observed
                return picked, as_of, expires
            if key in d.MOVES:
                message = ""
                if idx is None:
                    # The highlighted offer disappeared. Pick a new row
                    # before Enter can review a different GPU.
                    idx = (
                        len(rows) - 1
                        if key in ("UP", "END", "k", "WHEEL_UP", "SHIFT_TAB")
                        else 0
                    )
                else:
                    idx = d.move(idx, len(rows), key)
            elif key.startswith("pick:"):
                message = ""
                idx = int(key[5:])
            elif len(key) == 1 and key in "123456789" and int(key) <= len(rows):
                message = ""
                idx = int(key) - 1
            if idx is not None and idx < len(rows):
                selected = rows[idx].identity
    finally:
        termios.tcsetattr(fd, termios.TCSADRAIN, original)
        print(d.MOUSE_OFF + "\033[?25h\033[?1049l", end="", flush=True)
        if read is not None:
            read.cancel()
        pool.shutdown(wait=True, cancel_futures=True)


def show_offers(rows, as_of):
    if not rows:
        raise ValueError("No single-GPU capacity available right now.")
    tiers_present = {getattr(r, "tier", "on_demand") for r in rows}
    mode_title = (
        "On demand + Preemptible (Spot)"
        if len(tiers_present) > 1
        else ("Preemptible (Spot)" if "preemptible" in tiers_present else "On demand")
    )
    has_neb = any(getattr(r, "platform", "") != "vast" for r in rows)
    has_vast = any(getattr(r, "platform", "") == "vast" for r in rows)
    v_tag = "Vendors: Nebius, Vast.ai Secure Cloud" if (has_neb and has_vast) else ("Vendor: Vast.ai Secure Cloud" if has_vast else "Vendor: Nebius")
    print(f"  Instance Manager   /   ToolsEnabled GPU Rentals ({v_tag})   ·   {mode_title}   ·   " + as_of)
    if getattr(rows, "partial", False):
        print("  Some prices unavailable. Showing verified offers only.")
    for i, r in enumerate(rows, 1):
        host = re.fullmatch(r"1gpu-(\d+)vcpu-(\d+)gb", r.preset)
        details = f" · {host[1]} vCPU · {host[2]} GB RAM" if host else ""
        tier_tag = " [Spot]" if getattr(r, "tier", "on_demand") == "preemptible" else ""
        extra = ""
        if getattr(r, "tier", "on_demand") == "preemptible":
            stats = []
            if r.savings_pct > 0:
                stats.append(f"-{r.savings_pct}%")
            if r.flat_spot:
                stats.append("flat rate")
            else:
                if r.avg_total > 0:
                    stats.append(f"30d avg ${r.avg_total:.2f}/h")
                if r.evict_30d_pct >= 0:
                    stats.append(f"30d evict {r.evict_30d_pct:.1f}%")
            if stats:
                extra = "  (" + " · ".join(stats) + ")"
        print(
            f"  [{i}] {(r.label + tier_tag):<20} {r.vram:>3} GB   {r.region:<12}  {r.count:>2} available   ${r.total:.4f}/h{extra}"
        )
        print(f"      {r.project}{details}")
    print(f"  VM and {rows[0].disk_gib if rows else 100} GiB SSD · traffic and taxes extra · no reservation")


def choose(rows, given=None, label="GPU"):
    if given:
        if sum(row[1] == given for row in rows) > 1:
            raise ValueError(
                "Multiple matches. Specify --region or select a row interactively."
            )
        for row in rows:
            if given == row[1]:
                return row
        raise ValueError("Selected " + label + " is not available in this list.")
    if not sys.stdin.isatty():
        raise ValueError("Choose a " + label + " interactively or specify its ID.")
    while True:
        key = input(f"  Select {label} [1–{len(rows)}]   ·   Q back   › ").strip()
        if key.lower() == "q":
            raise SystemExit(0)
        if key.isascii() and key.isdigit() and 1 <= int(key) <= len(rows):
            return rows[int(key) - 1]
        print("  Choose a listed number.")


def save(folder, record):
    tmp = folder / ("receipt-" + secrets.token_hex(6))
    with tmp.open("x") as f:
        json.dump(record, f)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, folder / "lease.json")


def current(folder):
    return json.loads((folder / "lease.json").read_text())


def exact_vm(rec):
    matches = [
        r
        for r in items(list_resources("compute instance", rec["project"]))
        if r["metadata"].get("name") == rec["name"]
    ]
    if not matches:
        return None
    meta = matches[0]["metadata"]
    if (
        len(matches) != 1
        or meta.get("parent_id") != rec["project"]
        or meta.get("labels", {}).get("tegpu") != rec["tag"]
        or not meta.get("id")
        or (rec.get("id") and meta["id"] != rec["id"])
    ):
        raise ValueError(
            "Allocation mismatch. Refusing to operate on a different instance."
        )
    return matches[0]


def release_lock(lock):
    if os.name == "nt":
        import msvcrt

        lock.seek(0)
        msvcrt.locking(lock.fileno(), msvcrt.LK_LOCK, 1)
    else:
        try:
            import fcntl
        except ImportError:
            fcntl = None

        (fcntl.flock if fcntl else (lambda *a, **k: None))(lock, getattr(fcntl, 'LOCK_EX', 2))


def ensure_spot_policy(rec):
    if normalize_tier(rec.get("tier", "on_demand")) != "preemptible" or rec.get("flat_spot"):
        return None
    cap = float(rec.get("spot_cap") or 0)
    if not math.isfinite(cap) or not 0 < cap < 1000:
        raise ValueError("Invalid spot price cap. Refresh quotes before renting.")
    pname = rec["name"] + "-cap"

    def matching_policies():
        return [
            p
            for p in items(list_resources("billing pricing-policy", rec["project"]))
            if p.get("metadata", {}).get("name") == pname
        ]

    found = matching_policies()
    if not found:
        cmd = [
            "billing",
            "pricing-policy",
            "create",
            "--name",
            pname,
            "--parent-id",
            rec["project"],
            "--labels",
            "tegpu=" + rec["tag"],
            "--compute-instance-spec-v1-platform",
            rec["platform"],
            "--pricing-max-price-v1-max-price",
            f"{cap:.3f}",
        ]
        if rec.get("region"):
            cmd.extend(["--region", rec["region"]])
        created = cloud(*cmd)
        pid = (created.get("metadata") or {}).get("id") or created.get("resource_id")
        if pid:
            rec["pricing_policy_id"] = pid
            return pid
        found = matching_policies()
    if len(found) != 1:
        raise ValueError("Unable to verify the spot price cap policy.")
    meta = found[0].get("metadata", {})
    if (
        meta.get("parent_id") != rec["project"]
        or meta.get("labels", {}).get("tegpu") != rec["tag"]
        or not meta.get("id")
    ):
        raise ValueError("Spot pricing policy mismatch. Refusing to allocate.")
    rec["pricing_policy_id"] = meta["id"]
    return meta["id"]


def delete_spot_policy(rec):
    if normalize_tier(rec.get("tier", "on_demand")) != "preemptible" and not rec.get("pricing_policy_id"):
        return
    if rec.get("flat_spot") and not rec.get("pricing_policy_id"):
        return
    pname = rec["name"] + "-cap"
    matches = [
        p
        for p in items(list_resources("billing pricing-policy", rec["project"]))
        if p.get("metadata", {}).get("id") == rec.get("pricing_policy_id")
        or (
            p.get("metadata", {}).get("name") == pname
            and p.get("metadata", {}).get("labels", {}).get("tegpu") == rec["tag"]
        )
    ]
    for pol in matches:
        pid = pol.get("metadata", {}).get("id")
        if pid:
            cloud("billing", "pricing-policy", "delete", "--id", pid)
    if matches:
        for _ in range(10):
            remaining_pols = [
                p
                for p in items(list_resources("billing pricing-policy", rec["project"]))
                if p.get("metadata", {}).get("id") == rec.get("pricing_policy_id")
                or p.get("metadata", {}).get("name") == pname
            ]
            if not remaining_pols:
                break
            time.sleep(2)
        else:
            raise ValueError("Spot pricing policy is still present. Check the Nebius console.")


def release(folder):
    with (folder / "release.lock").open("a") as lock:
        release_lock(lock)
        rec = current(folder)
        if rec["state"] == "released":
            print("  Release already verified · no further action needed")
            return
        vm = exact_vm(rec)
        if vm is None and not rec.get("id") and not rec.get("pricing_policy_id"):
            raise ValueError(
                "Allocation unresolved. Check the Nebius console before retrying."
            )
        if vm:
            rec.update(id=vm["metadata"]["id"], state="releasing")
            save(folder, rec)
            cloud("compute", "instance", "delete", "--id", rec["id"], "--async")
            for _ in range(50):
                if not exact_vm(rec):
                    break
                time.sleep(3)
            else:
                raise ValueError(
                    "Release pending. Verify instance and managed disk in Nebius."
                )
        for _ in range(12):
            disks = items(list_resources("compute disk", rec["project"]))
            if not any(
                disk["metadata"].get("name") == rec["name"] + "-boot" for disk in disks
            ):
                break
            time.sleep(3)
        else:
            raise ValueError("The boot disk is still present. Check Nebius billing.")
        delete_spot_policy(rec)
        rec["state"] = "released"
        save(folder, rec)
        print("  Release verified · instance and managed boot disk absent")


def reap(folder):
    """Independent of the client terminal or a disappearing SSH connection."""
    for attempt in range(20):
        try:
            release(folder)
            return
        except (OSError, ValueError, KeyError):
            if attempt == 19:
                raise
            time.sleep(15)


def arm(folder):
    cmd = [
        "systemd-run",
        "--user",
        "--quiet",
        "--on-active=" + str(DURATION) + "s",
        "--timer-property=AccuracySec=1s",
        "--unit=" + folder.name,
        sys.executable,
        str(Path(__file__).resolve()),
        "--reap",
        folder.name,
    ]
    if subprocess.run(cmd).returncode:
        raise ValueError("Cleanup timer unavailable. No launch attempted.")


def _rental_module():
    if __package__:
        from . import tegpu_rent
    else:
        import tegpu_rent
    return tegpu_rent


def userdata(pubkey, model=MODEL):
    if model not in TRIAL_MODELS:
        raise ValueError("Unsupported trial model.")
    rental = _rental_module()
    spec = dict(tag=model, pin=TRIAL_PINS[model], image=rental.IMAGE, upload=False)
    return rental.vm_config(pubkey, time.time() + DURATION - 60, spec)


def instance_request(rec, subnet, init):
    net = [
        {"name": "eth0", "ip_address": {}, "public_ip_address": {}, "subnet_id": subnet}
    ]
    tier = normalize_tier(rec.get("tier", "on_demand"))
    if tier == "preemptible":
        if rec.get("flat_spot"):
            billing_flags = ["--preemptible-on-preemption", "stop"]
        else:
            policy_id = rec.get("pricing_policy_id")
            if not policy_id:
                raise ValueError("Missing spot price cap policy. No GPU requested.")
            billing_flags = [
                "--preemptible-on-preemption",
                "stop",
                "--spot-pricing-policy-id",
                policy_id,
            ]
    else:
        billing_flags = ["--on-demand"]
    return [
        "compute",
        "instance",
        "create",
        "--name",
        rec["name"],
        "--parent-id",
        rec["project"],
        "--labels",
        "tegpu=" + rec["tag"],
        "--resources-platform",
        rec["platform"],
        "--resources-preset",
        rec["preset"],
        "--recovery-policy",
        "fail",
        *billing_flags,
        "--boot-disk-attach-mode",
        "READ_WRITE",
        "--boot-disk-managed-disk-name",
        rec["name"] + "-boot",
        "--boot-disk-managed-disk-size-gibibytes",
        str(rec.get("disk_gib", 100)),
        "--boot-disk-managed-disk-source-image-family-image-family",
        "ubuntu24.04-cuda13.0",
        "--boot-disk-managed-disk-type",
        "network_ssd",
        "--network-interfaces",
        json.dumps(net),
        "--cloud-init-user-data",
        init,
        "--async",
    ]


def creation(rec, subnet, key):
    return instance_request(rec, subnet, userdata(key, rec.get("model", MODEL)))


def check_api(endpoint, model=MODEL):
    request = urllib.request.Request(
        endpoint + "/chat/completions",
        data=json.dumps(
            {
                "model": model,
                "messages": [{"role": "user", "content": "Reply OK. /no_think"}],
                "stream": False,
                "max_tokens": 96,
            }
        ).encode(),
        headers={"Content-Type": "application/json"},
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(request, timeout=15) as response:
        result = json.load(response)
    if not (result["choices"][0]["message"].get("content") or "").strip():
        raise ValueError("Empty model output.")


def check_gpu(endpoint, model=MODEL):
    url = endpoint.removesuffix("/v1") + "/api/ps"
    with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(
        url, timeout=5
    ) as response:
        loaded = json.load(response).get("models", [])
    if not any(
        m.get("model") == model and int(m.get("size_vram", 0)) > 0 for m in loaded
    ):
        raise ValueError("Model has not loaded into GPU memory.")


def tunnel(folder, host, port):
    address = ipaddress.ip_interface(host).ip
    if address.version != 4 or not address.is_global:
        raise ValueError("Expected a public IPv4 VM address.")
    return subprocess.Popen(
        [
            "ssh",
            "-F",
            os.devnull,
            "-N",
            "-T",
            "-o",
            "BatchMode=yes",
            "-o",
            "ExitOnForwardFailure=yes",
            "-o",
            "IdentitiesOnly=yes",
            "-o",
            "ForwardAgent=no",
            "-o",
            "IdentityAgent=none",
            "-o",
            "ConnectTimeout=8",
            "-o",
            "ServerAliveInterval=10",
            "-o",
            "ServerAliveCountMax=2",
            "-o",
            "StrictHostKeyChecking=accept-new",
            "-o",
            "UserKnownHostsFile=" + str(folder / "known_hosts"),
            "-i",
            str(folder / "key"),
            "-L",
            f"127.0.0.1:{port}:127.0.0.1:11434",
            "tegpu@" + str(address),
        ],
        stdin=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


def solo_binary(check=False, settings=False):
    local = Path.home() / ".local/bin/tesolo"
    path = (str(local) if local.is_file() and os.access(local, os.X_OK) else shutil.which("tesolo"))
    if not path:
        repo_bin = Path(__file__).resolve().parents[2] / "bin" / "tesolo.mjs"
        if repo_bin.is_file() and os.access(repo_bin, os.X_OK):
            path = str(repo_bin)
    if not path:
        td = os.environ.get("TEGPU_TESOLO_DIR", "").strip()
        for cand in (
            Path(td) / "tesolo_native.py" if td else None,
            Path(__file__).resolve().parents[2] / "tesolo" / "tesolo_native.py",
        ):
            if cand and cand.is_file() and os.access(cand, os.X_OK):
                path = str(cand)
                break
    if not path:
        raise ValueError("Install TESolo or choose API before renting.")
    if check:
        try:
            help_text = subprocess.check_output(
                [path, "--help"], stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                timeout=8, text=True,
            )
        except (OSError, subprocess.SubprocessError):
            help_text = ""
        if "--endpoint" not in help_text or "--chat-only" not in help_text:
            raise ValueError("Update TESolo to use the private rental tunnel. No GPU requested.")
        if settings and "--rental-settings" not in help_text:
            raise ValueError("Update TESolo to use this rental preset. No GPU requested.")
    return path


def solo_command(endpoint, model, *, tools=True, settings=None):
    env = {
        k: v
        for k, v in os.environ.items()
        if not k.startswith(("TE_WINDOW_", "TESOLO_", "OPENAI_", "ANTHROPIC_", "NEBIUS_", "AWS_"))
        and not k.endswith(("_API_KEY", "_TOKEN", "_PASSWORD", "_SECRET", "_PRIVATE_KEY"))
        and k not in {"TESOLO_ALLOCATION_ID", "CUSTOM_BASE_URL", "TE_STANDALONE_IM", "SSH_AUTH_SOCK", "GOOGLE_APPLICATION_CREDENTIALS"}
    }
    args = [solo_binary(), "--endpoint", endpoint, "--model", model]
    if not tools:
        args.append("--chat-only")
    if settings is not None:
        core_keys = ("slots", "instance_slots", "context", "output_limit", "timeout", "idle_timeout")
        client_payload = {k: settings[k] for k in core_keys if k in settings}
        args.extend(["--rental-settings", json.dumps(client_payload, separators=(",", ":"), allow_nan=False)])
        for env_name, field in (
            ("TESOLO_SUBAGENTS", "subagents"),
            ("TESOLO_DEPTH", "depth"),
            ("TESOLO_SPAWN_DEPTH", "spawn_depth"),
            ("TESOLO_PARENT_COMP", "parent_comp"),
            ("TESOLO_CHILD_COMP", "child_comp"),
        ):
            val = settings.get(field)
            if type(val) is int and val > 0:
                env[env_name] = str(val)
    return args, env


def solo(endpoint, model, *, tools=True, rental_id=None, gpu=None, expires=None, rate=None, **settings):
    if rental_id is not None and gpu is not None and expires is not None:
        # A rental opened in TESolo is also published on the TEHarness hub, so
        # TEHarness leads and other TESolo windows can join and hold it.
        if __package__:
            from . import tegpu_managed as managed
        else:
            import tegpu_managed as managed
        return managed.start(endpoint, model, rental_id=rental_id, gpu=gpu, expires=expires,
                             tools=tools, rate=rate, open="solo", **settings)
    command, env = solo_command(endpoint, model, tools=tools, settings=settings or None)
    return subprocess.Popen(command, env=env)


def rental_client(mode, settings=False):
    if mode == "api":
        return None
    if mode == "solo":
        solo_binary(check=True, settings=settings)
        return solo
    if mode == "harness":
        if __package__:
            from . import tegpu_managed as managed
        else:
            import tegpu_managed as managed
        managed.preflight()
        return managed.start
    raise ValueError("Choose TESolo, TEHarness or a private API.")


def run_session(folder, ip, until, ui, *, model=MODEL, control=None):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    endpoint = f"http://127.0.0.1:{port}/v1"
    link = agent = None
    try:
        while time.monotonic() < until:
            if control and control.stopped():
                return
            if link is None or link.poll() is not None:
                link = tunnel(folder, ip, port)
            time.sleep(4)
            if link.poll() is not None:
                continue
            if control and (folder / "known_hosts").exists():
                control.progress(
                    "GPU connected. Loading the model and checking GPU memory…"
                )
            rental = _rental_module()
            try:
                progress = rental.call(port, "/v1/models", timeout=5)
            except (OSError, ValueError):
                continue
            if progress.get("stage") == "failed":
                raise ValueError("Trial verification or model startup failed.")
            if "stage" in progress:
                continue
            entries = rental.call(port, "/api/tags", timeout=5).get("models", [])
            rental.check_manifest(entries, model, TRIAL_PINS[model])
            try:
                check_api(endpoint, model)
                check_gpu(endpoint, model)
            except (ValueError, OSError, KeyError, IndexError):
                continue
            if link.poll() is not None or time.monotonic() >= until:
                break
            if ui == "solo":
                rental.check_tools(port, model)
            if control:
                control.ready(endpoint, model, until)
            else:
                print(
                    f"  API ready  {endpoint}   {model}  ·  Ctrl+C releases this trial",
                    flush=True,
                )
            if ui == "solo":
                agent = solo(endpoint, model)
            while time.monotonic() < until and link.poll() is None:
                if control and control.stopped():
                    return
                if agent and agent.poll() is not None:
                    if agent.returncode:
                        raise ValueError("TESolo exited with an error.")
                    return
                time.sleep(1)
            return
        raise ValueError("Model did not become ready during the trial.")
    finally:
        if control:
            control.disconnect()
        for p in (agent, link):
            if p and p.poll() is None:
                p.terminate()
                try:
                    p.wait(timeout=4)
                except subprocess.TimeoutExpired:
                    p.kill()
                    p.wait()


def start(project, subnet, row, ui, *, model=MODEL, control=None):
    if model not in TRIAL_MODELS:
        raise ValueError("Unsupported trial model.")
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (STATE / "launch.lock").open("a") as lock:
        (fcntl.flock if fcntl else (lambda *a, **k: None))(lock, getattr(fcntl, 'LOCK_EX', 2) | getattr(fcntl, 'LOCK_NB', 4))
        for item in STATE.glob("tegpu-*/lease.json"):
            if current(item.parent)["state"] != "released":
                raise ValueError("Resolve previous trial first: " + item.parent.name)
        tag = secrets.token_hex(12)
        name = "tegpu-" + tag
        folder = STATE / name
        folder.mkdir(mode=0o700)
        subprocess.run(
            [
                "ssh-keygen",
                "-q",
                "-t",
                "ed25519",
                "-N",
                "",
                "-C",
                "tegpu",
                "-f",
                str(folder / "key"),
            ],
            check=True,
        )
        rec = {
            "project": project,
            "profile": PROFILE,
            "model": model,
            "platform": row[1],
            "preset": row[2],
            "name": name,
            "tag": tag,
            "state": "pending",
            "started": int(time.time()),
        }
        cmd = creation(rec, subnet, (folder / "key.pub").read_text().strip())
        arm(folder)
        save(folder, rec)
        until = time.monotonic() + DURATION - 90
        print(
            "  Trial",
            name,
            "· shutdown timer armed · waiting for allocation",
            flush=True,
        )
        try:
            cloud(*cmd)
            while time.monotonic() < until:
                vm = exact_vm(rec)
                if vm:
                    raw_status = vm.get("status")
                    status = raw_status if isinstance(raw_status, dict) else {}
                    if not rec.get("id"):
                        rec.update(id=vm["metadata"]["id"], state="allocated")
                        save(folder, rec)
                    if control and control.stopped():
                        return
                    if str(status.get("state") or "").lower() == "running":
                        interfaces = status.get("network_interfaces") or ()
                        address = None
                        for nic in interfaces:
                            if isinstance(nic, dict):
                                pub = nic.get("public_ip_address")
                                if isinstance(pub, dict) and pub.get("address"):
                                    address = pub["address"]
                                    break
                        if address:
                            print(
                                "  GPU allocated · checking model through SSH",
                                flush=True,
                            )
                            if control:
                                control.progress(
                                    "GPU allocated. Waiting for the private connection…"
                                )
                            return run_session(
                                folder, address, until, ui, model=model, control=control
                            )
                time.sleep(4)
            raise ValueError("Timed out waiting for the VM.")
        finally:
            if control:
                control.disconnect()
            print("  Checking release…", flush=True)
            try:
                release(folder)
            except Exception:
                print(
                    "  RELEASE UNCONFIRMED · review the console now ·",
                    name,
                    file=sys.stderr,
                )
                raise


def main(argv):
    global PROFILE
    if __package__:
        from . import tegpu_picker as picker
    else:
        import tegpu_picker as picker

    p = argparse.ArgumentParser(prog="te-instance-manager rentals")
    p.add_argument(
        "--vendor", "--provider", dest="vendor",
        choices=("all", "nebius", "vast"), default="all",
        help="Filter offers by ToolsEnabled GPU Rentals vendor (all, nebius, vast)",
    )
    p.add_argument(
        "--connect",
        action="store_true",
        help="Authorize the CLI and list projects without allocating anything",
    )
    p.add_argument(
        "--projects", action="store_true", help="Choose from your signed-in projects"
    )
    p.add_argument("--region", help="Filter live capacity by region")
    tiers = p.add_mutually_exclusive_group()
    tiers.add_argument(
        "--tier",
        choices=("all", "on-demand", "preemptible", "spot"),
        default="all",
        help="Show on-demand, preemptible (spot), or all offers",
    )
    tiers.add_argument(
        "--preemptible",
        "--spot",
        dest="tier",
        action="store_const",
        const="preemptible",
        help="Show preemptible (spot) offers",
    )
    tiers.add_argument(
        "--on-demand",
        dest="tier",
        action="store_const",
        const="on-demand",
        help="Show on-demand offers only",
    )
    p.add_argument(
        "--live", action="store_true", help="Require current capacity and prices"
    )
    p.add_argument(
        "--setup-network",
        action="store_true",
        help="Prepare and verify a dedicated GPU network in one project",
    )
    p.add_argument("--project", default=os.environ.get("NEBIUS_PROJECT_ID"))
    p.add_argument("--subnet", default=os.environ.get("NEBIUS_SUBNET_ID"))
    p.add_argument("--gpu", help="Platform ID")
    p.add_argument(
        "--profile", help="Choose your Nebius CLI profile for a direct rental"
    )
    models = p.add_mutually_exclusive_group()
    models.add_argument("--model", metavar="TAG", help="Choose a reviewed catalog tag")
    models.add_argument(
        "--model-file", type=Path, metavar="PATH", help="Use an exact local copy of a listed 100 GiB setup model"
    )
    models.add_argument("--personal-gguf", type=Path, metavar="PATH",
                        help="Use your own unreviewed single-file GGUF")
    p.add_argument(
        "--minutes",
        type=picker.minutes,
        help="Auto-stop after this many minutes, including setup (default 60)",
    )
    p.add_argument(
        "--setup-first",
        action="store_true",
        help="Configure model, settings, duration and destination before selecting a GPU",
    )
    picker.rental.add_settings(p)
    p.add_argument(
        "--trial",
        action="store_true",
        help=argparse.SUPPRESS,
    )
    p.add_argument("--open", choices=["api", "solo", "harness"], default="api")
    p.add_argument(
        "--release",
        metavar="ID",
        help="Release a saved rental by its exact ID",
    )
    p.add_argument("--reap", help=argparse.SUPPRESS)
    p.add_argument("--json", action="store_true")
    p.add_argument("--headless", action="store_true",
                   help="Rent without prompts after a TEHarness confirmation (needs --confirm and --max-usd-hr)")
    p.add_argument("--confirm", help=argparse.SUPPRESS)
    p.add_argument("--max-usd-hr", type=float, help=argparse.SUPPRESS)
    p.add_argument("--host-preset", help="With --headless: the exact host preset of the chosen offer")
    p.add_argument("--quote", action="store_true",
                   help="With --headless: print the exact live rate for this model as JSON; rents nothing")
    a = p.parse_args(argv)
    previous = PROFILE
    if a.profile:
        if a.trial or a.reap or a.release or a.setup_network:
            raise ValueError("Use --profile for sign-in, direct pricing and rentals.")
        if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,126}",a.profile):
            raise ValueError("Invalid Nebius CLI profile.")
        PROFILE = a.profile
    elif not (a.release or a.reap):
        PROFILE = default_profile()
    try:
        return run(a, picker)
    finally:
        PROFILE = previous


def headless_rental(a, picker, explicit_minutes):
    """One explicitly confirmed rental with no prompts. TEHarness hosts its lease."""
    tier = normalize_tier(getattr(a, "tier", "all"), allow_all=True)
    if (a.trial or a.json or a.connect or a.setup_network or a.projects or a.model_file
            or a.personal_gguf or a.open != "harness"):
        raise ValueError("A headless rental opens in TEHarness with a listed model only.")
    if not (a.gpu and a.region and a.model and explicit_minutes and tier != "all"
            and (a.quote or (a.confirm is not None and a.max_usd_hr is not None))):
        raise ValueError("A headless rental needs --gpu, --region, --tier, --model, --minutes, "
                         "--confirm and --max-usd-hr. No GPU requested.")
    if a.quote and (a.confirm is not None or a.max_usd_hr is not None):
        raise ValueError("A quote never rents. Drop --confirm and --max-usd-hr.")
    if a.gpu == "vast" or str(a.project or "").startswith("vast:"):
        # A Vast Secure Cloud rental names its exact Secure Cloud offer and any verified catalog model.
        if not (a.gpu == "vast" and re.fullmatch(r"vast:[0-9]{1,12}", str(a.project or ""))):
            raise ValueError("Choose a listed Vast Secure Cloud offer. No GPU requested.")
        if tier != "on_demand":
            raise ValueError("Vast Secure Cloud offers are On-Demand only. No GPU requested.")
        if a.model not in picker.rental.MODELS:
            raise ValueError("Choose a listed verified catalog model for Vast Secure Cloud. No GPU requested.")
    rows = _call_live_rows(a.project, a.region, QuoteRead(tier=tier, include_large=True), getattr(a, "vendor", "all"))
    if a.host_preset:
        rows = [r for r in rows if r.preset == a.host_preset]
    row = choose(rows, a.gpu)
    a.project = row.project
    row_ram = picker.rental.host_ram_gib(row)
    if picker.rental.has_settings(a):
        eff_settings = picker.rental.runtime_settings(
            a, model=a.model, vram=row.vram, ram=row_ram, gpu_label=row.label,
        )
    else:
        eff_settings = dict(
            picker.rental.default_nebius_preset_for(a.model, vram=row.vram, ram=row_ram, gpu_label=row.label)["settings"]
        )
    plan = picker.rental.plan_for(row, a.minutes, a.model, None, eff_settings)
    if getattr(a, "preset_id", None):
        plan["preset_id"] = a.preset_id
    rate = picker.disk_rate(row, plan["model"])
    if rate:
        plan["rate"] = rate
    if a.quote:
        # The exact host with this model's disk, as review() will recheck it.
        exact = next((r for r in picker.rental.rental_rows(plan, row.project)
                      if r.identity == row.identity and picker.rental.matching(r, plan)), None)
        if exact is None:
            raise ValueError("This GPU is no longer available. Refresh the offers.")
        with contextlib.redirect_stdout(sys.stderr):
            fit = picker.rental.summary(plan, exact.total, row=exact)
        is_vast_row = getattr(row, "platform", "") == "vast"
        ev = picker.rental.evaluate_nebius_config(
            plan["model"], plan["settings"], vram=exact.vram, ram=picker.rental.host_ram_gib(exact),
            gpu_label=exact.label, minutes_val=plan["minutes"], tier=tier,
            vendor="vast" if is_vast_row else "nebius",
        )
        vast_mod = _vast_module()
        vast_offer = vast_mod.exact_offer(int(str(row.project)[5:])) if is_vast_row else None
        if is_vast_row and (vast_offer is None or not vast_mod.is_secure(vast_offer)):
            raise ValueError("This Vast Secure Cloud offer is no longer available. Refresh the offers.")
        dl_bytes = picker.rental.model_download_bytes(plan["model"])
        agg_tps = ev.get("agg_tps") or max(ev["solo_tps"], int(round(ev["concurrent_inst_tps"] * max(1, ev["instance_slots"]))))
        exact_ram = getattr(exact, "ram_gb", None)
        if exact_ram is None:
            exact_ram = picker.rental.host_ram_gib(exact) or 0
        print(json.dumps({
            "ok": True,
            "schema": 2,
            "source": "live",
            "checked_at": timestamp(),
            "provider": "vast" if is_vast_row else "nebius",
            "vendor": "vast" if is_vast_row else "nebius",
            "vendor_label": "Vast.ai" if is_vast_row else "Nebius",
            "card_id": ev.get("card_id") or vast_mod.card_id(row.label, row.vram, ram_gb=exact_ram or None, vendor="vast" if is_vast_row else "nebius"),
            "gpu": row.label,
            "vram_gb": exact.vram,
            "ram_gb": exact_ram,
            "disk_gib": picker.rental.disk_size(plan["model"]),
            "platform": a.gpu,
            "region": row.region,
            "tier": tier,
            "model": plan["model"],
            "minutes": plan["minutes"],
            "rate_usd_hr": exact.total,
            "estimate_usd": round(exact.total * plan["minutes"] / 60, 4),
            "fit": fit["level"],
            "engine_behavior": ev.get("engine_behavior", "safe"),
            "headline": ev.get("headline") or fit.get("headline") or "",
            "warnings": ev.get("warnings_structured") or list(fit.get("reasons") or []),
            "advisories": ev.get("advisories") or [],
            "teq_advisory": ev.get("teq_advisory"),
            "missing_files": [],
            "effective_settings": plan["settings"],
            "memory": {
                "vram_steady_gib": ev.get("vram_steady_gib", ev["max_vram_gib"]),
                "vram_peak_gib": ev.get("vram_peak_gib", ev["max_vram_gib"]),
                "vram_used_gib": ev["max_vram_gib"],
                "vram_cap_gib": ev["vram_cap_gib"],
                "vram_pct": ev["vram_pct"],
                "ram_used_gib": ev["host_ram_gib"],
                "ram_cap_gib": ev["ram_cap_gib"],
                "ram_pct": ev["ram_pct"],
            },
            "speed": {
                "solo_tps": ev["solo_tps"],
                "agg_tps": agg_tps,
                "per_window_tps": ev["concurrent_inst_tps"],
                "per_agent_tps": ev["per_agent_tps"],
                "agg_drops_from_peak": bool(ev.get("agg_drops_from_peak", False)),
            },
            "quality_pct": ev["quality_pct"],
            "confirm_word": "RENT UNSAFE" if fit["level"] == "danger" else "RENT",
            **({"secure_cloud": True, "hosting_type": vast_mod.SECURE_HOSTING_TYPE,
                "transfer_usd": vast_mod.transfer_usd(vast_offer, dl_bytes)}
               if is_vast_row else {}),
        }))
        return 0
    with contextlib.redirect_stdout(sys.stderr):
        picker.rental.client_for("harness", plan["settings"])
    if __package__:
        from . import tegpu_managed as managed
    else:
        import tegpu_managed as managed

    def client(*args, **kwargs):
        return managed.start(*args, open="hub", **kwargs)

    return picker.rental.review(plan, subnet_id=a.subnet, selected=row, start_client=client,
                                confirm=a.confirm, max_rate=a.max_usd_hr)


def run(a, picker):
    global PROFILE
    if a.trial and not TRIAL_MODELS:
        raise ValueError("Choose a GPU and a model in Instance Manager.")
    if a.trial and a.open == "harness":
        raise ValueError("Use a direct GPU rental for TEHarness.")
    if a.model is not None or a.model_file or a.personal_gguf or a.minutes is not None or picker.rental.has_settings(a):
        if a.trial or a.json or a.reap or a.release or a.connect or a.setup_network:
            raise ValueError("Use model, preset and duration options for a direct rental only.")
        if a.model is not None:
            a.model = picker.model_tag(a.model)
    explicit_minutes = a.minutes is not None
    a.minutes = a.minutes or 60
    if a.headless:
        return headless_rental(a, picker, explicit_minutes)
    if a.confirm is not None or a.max_usd_hr is not None:
        raise ValueError("Use --confirm and --max-usd-hr only with --headless.")
    if a.connect:
        if a.trial or a.release or a.reap or a.json:
            raise ValueError("Connect separately before reviewing a trial.")
        authorize()
    if a.release or a.reap:
        name = a.release or a.reap
        if not re.fullmatch("tegpu-[0-9a-f]{24}", name):
            raise ValueError("Invalid rental ID.")
        trial = STATE / name
        if a.release and (picker.rental.ROOT / name / "lease.json").is_file():
            if (trial / "lease.json").is_file():
                raise ValueError(
                    "More than one receipt has this ID. Check your project before retrying."
                )
            return release(picker.rental.folder_for(name))
        if trial.is_symlink() or not (trial / "lease.json").is_file():
            raise ValueError("Rental receipt not found on this computer.")
        receipt = current(trial)
        if (
            not isinstance(receipt, dict)
            or receipt.get("name") != name
            or receipt.get("tag") != name[6:]
        ):
            raise ValueError("Receipt does not match this rental.")
        PROFILE = receipt["profile"] if "profile" in receipt else default_profile()
        return (reap if a.reap else release)(trial)
    if a.trial and (a.json or not sys.stdin.isatty() or not sys.stdout.isatty()):
        raise ValueError(
            "Paid trials require live project discovery and interactive confirmation."
        )
    if a.setup_network and (a.connect or a.trial or a.json):
        raise ValueError("Set up the network separately from a launch.")
    if a.projects or (a.setup_network and not a.project):
        available = projects()
        if a.json:
            print(
                json.dumps(
                    {"projects": [{"name": name, "id": key} for name, key in available]}
                )
            )
            return
        for i, (name, key) in enumerate(available, 1):
            print(f"  [{i}] {name!r}   {key}")
        a.project = choose(available, a.project, "project")[1]
    if a.setup_network:
        trial_network(a.project, "rental")
        print("  GPU network and subnet verified.")
        return
    design = menu_design() if not a.json else None
    d = design if not a.gpu else None
    personal = (
        not (a.trial or a.connect or a.json)
        and sys.stdin.isatty()
        and sys.stdout.isatty()
    )

    tier_filter = normalize_tier(getattr(a, "tier", "all"), allow_all=True)
    vendor_filter = getattr(a, "vendor", "all")

    def load(read):
        if personal:
            read.include_large = True
        read.tier = tier_filter
        return _call_live_rows(a.project, a.region, read, vendor_filter)

    selected = None
    initial_tier = None if tier_filter == "all" else tier_filter
    preselected = None
    if personal and not a.gpu:
        if a.model:
            preselected = (a.model, None)
        elif a.model_file:
            preselected = (None, a.model_file)
        elif a.personal_gguf:
            preselected = (picker.rental.PERSONAL_MODEL, a.personal_gguf)
        elif getattr(a, "setup_first", False):
            action, chosen = picker.choose_setup(a, d)
            if action == "SET":
                preselected = chosen
    while True:
        setup_info = picker.setup_descriptor(preselected, a) if (personal and preselected) else None
        if d:
            picker_kw = {"initial_tier": initial_tier} if initial_tier else {}
            if vendor_filter != "all":
                picker_kw["initial_vendor"] = vendor_filter
            if personal:
                picker_kw["allow_setup"] = True
                if setup_info is not None:
                    picker_kw["setup"] = setup_info
            row, as_of, expires = gpu_picker(d, load, selected, **picker_kw)
            if row == "SETUP":
                action, chosen = picker.choose_setup(a, d, current=preselected)
                if action == "SET":
                    preselected = chosen
                    selected = None
                elif action == "CLEAR":
                    preselected = None
                continue
            if row == "CLEAR_SETUP":
                preselected = None
                continue
        else:
            if not a.json:
                print("  Checking live ToolsEnabled GPU Rentals (Vendors: Nebius, Vast.ai Secure Cloud)…", flush=True)
            expires = time.monotonic() + REFRESH_SECONDS
            rows = _call_live_rows(a.project, a.region, QuoteRead(tier=tier_filter, include_large=bool(preselected)), vendor_filter)
            as_of = getattr(rows, "checked", None) or timestamp()
            if a.json:
                print(json.dumps(quote_payload(rows, as_of)))
                return
            if preselected:
                rows = [r for r in rows if not picker.rental.model_issue(preselected[0], r.vram)] or rows
                print(f"  Pre-selected setup · {setup_info['label']} · {a.minutes} min · {picker.rental.DESTINATIONS[a.open]}")
            show_offers(rows, as_of)
            if not sys.stdin.isatty() and not a.gpu:
                return
            if personal and not a.gpu and not preselected:
                print("  Tip: type M to configure model & settings first, or select a GPU number.")
                raw = input(f"  Select GPU [1–{len(rows)}]   ·   M setup first   ·   Q back   › ").strip()
                if raw.lower() == "q":
                    return
                if raw.lower() in ("m", "c"):
                    action, chosen = picker.choose_setup(a, None)
                    if action == "SET":
                        preselected = chosen
                    continue
                if raw.isascii() and raw.isdigit() and 1 <= int(raw) <= len(rows):
                    row = rows[int(raw) - 1]
                else:
                    print("  Choose a listed number or M.")
                    continue
            else:
                row = choose(rows, a.gpu)
        if not personal:
            break
        if picker.configure(row, a, design, checked=as_of, expires=expires, preselected=preselected) or a.gpu:
            return
        selected = row.identity
    # The picker returns a live snapshot. Review does not provision anything.
    # The independent exact-price recheck after RENT remains mandatory.
    if (not d and not a.gpu) or time.monotonic() >= expires:
        row = confirm_quote(row)
        as_of = timestamp()
    a.project = row.project
    if not a.trial:
        print(f"  {row.label}  ·  {row.region}  ·  {row.preset}  ·  ${row.total:.4f}/h")
        print(
            "  No GPU requested. Open te-instance-manager nebius in a terminal to choose a model."
        )
        return
    print(f"  {row.label}  ·  {row.region}  ·  {row.preset}  ·  {MODEL}")
    print(
        f"  VM ${row.price:.4f}/h  +  SSD ${row.disk:.4f}/h   ·   15 min ≈ ${row.total / 4:.2f}"
    )
    print("  Live estimate as of " + as_of + "  ·  traffic and taxes extra")
    if not shutil.which("ssh-keygen") or not shutil.which("ssh"):
        raise ValueError("SSH client required.")
    if a.open == "solo":
        solo_binary(check=True)
    subnets = [
        (x["metadata"]["name"], x["metadata"]["id"])
        for x in items(list_resources("vpc subnet", a.project))
        if x["metadata"].get("parent_id") == a.project
    ]
    if not subnets:
        raise ValueError(
            "No subnet. Run te-instance-manager nebius --setup-network and select the project for "
            + row.region
            + "."
        )
    for i, (name, sid) in enumerate(subnets, 1):
        print(f"  [{i}] {name!r}   {sid}")
    subnet = choose(subnets, a.subnet, "subnet")[1]
    print(
        f"  Pay-as-you-go · {a.project} · {a.open} · local release timer, NOT a provider spending cap."
    )
    print(
        "  Confirm rates and billing first. Keep this machine online. A failed release can continue billing."
    )
    if input("  Type RENT to begin or press Enter to cancel   › ") != "RENT":
        return
    row = confirm_quote(row)

    def stop(*_):
        raise KeyboardInterrupt

    for sig in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, stop)
    start(a.project, subnet, row, a.open)


if __name__ == "__main__":
    main(sys.argv[1:])
