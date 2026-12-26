"""Local site preview with two read-only live quote sources. No vendor IDs in replies."""

import argparse
import json
import logging
import math
import os
import re
import shutil
import subprocess
import sys
import threading
from concurrent.futures import Future
from datetime import datetime, timezone
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "cli"))
import tegpu_nebius as gpu

if not os.environ.get("TEGPU_PRICE_PROFILE"):
    gpu.PROFILE = gpu.default_profile()

QUERIES = {
    "/quotes/nebius": None,
    "/quotes/colab": ("instance-manager", "colab", "pricing", "--json"),
}
GPU_NAMES = {
    "t4": "T4",
    "l4": "L4",
    "a100-40": "A100 40 GB",
    "a100": "A100 80 GB",
    "g4": "G4",
    "h100": "H100",
}
# A provider can need several seconds to check capacity. Tabs opened together
# can share that read. A later request must start a new provider check.
_reading_lock = threading.Lock()
_reading = {}


class _Reading:
    """Only the newest partial snapshot and the result of this in-flight read."""

    def __init__(self):
        self.final = Future()
        self.changed = threading.Condition()
        self.latest = None

    def publish(self, data):
        with self.changed:
            self.latest = data
            self.changed.notify_all()

    def fetch(self, path):
        try:
            result = query(path, self.publish)
        except BaseException as exc:
            self.final.set_exception(exc)
        else:
            self.final.set_result(result)
        finally:
            with _reading_lock:
                if _reading.get(path) is self:
                    del _reading[path]
            with self.changed:
                self.changed.notify_all()


def _shared_read(path):
    with _reading_lock:
        pending = _reading.get(path)
        if pending is None or pending.final.done():
            pending = _Reading()
            worker = threading.Thread(target=pending.fetch, args=(path,), daemon=True)
            worker.start()
            _reading[path] = pending
        return pending


def _current(result):
    return {**result, "ttl": min(result["ttl"], remaining(result["checked"]))}


def read_quotes(path):
    return _current(_shared_read(path).final.result(timeout=31))


def quote_events(path):
    """Stream fresh, fully priced snapshots. Normal JSON clients share the same work."""
    pending = _shared_read(path)
    last = None
    while not pending.final.done():
        with pending.changed:
            changed = pending.changed.wait_for(
                lambda: pending.final.done() or pending.latest is not last, timeout=31
            )
            if not changed:
                raise TimeoutError()
            if pending.final.done():
                break
            last = pending.latest
        yield {**_current(last), "loading": True}
    yield {**_current(pending.final.result()), "loading": False}


def remaining(stamp):
    if not isinstance(stamp, str):
        raise ValueError("Missing timestamp")
    age = (
        datetime.now(timezone.utc) - datetime.fromisoformat(stamp.replace("Z", "+00:00"))
    ).total_seconds()
    if not 0 <= age <= 29:
        raise ValueError("No current prices")
    return int(30 - age)


def number(v):
    if (
        not isinstance(v, (float, int))
        or isinstance(v, bool)
        or not math.isfinite(v)
        or v < 0
    ):
        raise ValueError("Invalid rate")
    return v


def public_quote(path, data):
    """Return only price, hardware, broad region and eligibility data."""
    ts = data["fetched_at"]
    if data.get("simulated"):
        raise ValueError("No current prices")
    if path == "/quotes/colab":
        info = data.get("accounts", {}).get(data.get("active_profile"), {})
        if "sampled_epoch" in info:
            # The selected account may have answered before other profiles.
            sampled = datetime.fromtimestamp(number(info["sampled_epoch"]), timezone.utc)
            if sampled < datetime.fromisoformat(ts.replace("Z", "+00:00")):
                ts = sampled.isoformat(timespec="seconds").replace("+00:00", "Z")
    response = {"checked": ts, "ttl": remaining(ts), "items": []}
    if path == "/quotes/nebius" and data.get("source") == "live":
        if data.get("partial"):
            response["partial"] = True
        for g in data["gpus"]:
            try:
                total = number(g["total_usd_hr"])
                capacity = number(g["available"])
                if not total or not capacity or capacity != int(capacity):
                    raise ValueError
                if not number(g["vram"]) or not all(
                    isinstance(g.get(k), str) and g[k].strip() for k in ("name", "region")
                ):
                    raise ValueError
            except (KeyError, TypeError, ValueError, OverflowError):
                response["partial"] = True
                continue
            preset = re.fullmatch(
                r"1gpu-(\d{1,4})vcpu-(\d{1,5})gb", str(g.get("preset", ""))
            )
            specs = {"vcpu": int(preset[1]), "ram": int(preset[2])} if preset else {}
            if g["vram"] >= 141 and g.get("rate160"):
                specs["rate160"] = number(g["rate160"])
            if g["vram"] >= 80 and isinstance(g.get("disk_rates"), dict):
                allowed = (
                    (224, 288, 352, 448) if g["vram"] >= 270
                    else (224, 288, 352) if g["vram"] >= 180
                    else (288, 352)
                )
                rates = {}
                for gib in allowed:
                    key = str(gib)
                    if key in g["disk_rates"] and g["disk_rates"][key]:
                        val = number(g["disk_rates"][key])
                        if val > 0:
                            rates[key] = val
                if rates:
                    specs["disk_rates"] = rates
            if g.get("tier") == "preemptible":
                specs["tier"] = "preemptible"
                if g.get("on_demand_usd_hr"):
                    specs["on_demand_rate"] = number(g["on_demand_usd_hr"])
                if g.get("avg_30d_usd_hr"):
                    specs["avg_30d"] = number(g["avg_30d_usd_hr"])
                if g.get("p95_30d_usd_hr"):
                    specs["p95_30d"] = number(g["p95_30d_usd_hr"])
                if "evict_30d_pct" in g and g["evict_30d_pct"] is not None:
                    ev = number(g["evict_30d_pct"])
                    if ev <= 100:
                        specs["evict_30d_pct"] = ev
                if g.get("flat_spot") is True:
                    specs["flat_spot"] = True
            response["items"].append(
                dict(
                    name=g["name"],
                    **specs,
                    region=g["region"],
                    vram=g["vram"],
                    available=g["available"],
                    rate=total,
                )
            )
    elif (
        path == "/quotes/colab" and data.get("source") == "colab_ccu" and data.get("ok")
    ):
        if not data.get("active_profile"):
            raise ValueError("No selected profile")
        response["usage"] = number(data["active_burn_cu_hr"])
        for key, label in GPU_NAMES.items():
            row = data["targets"][key]
            measured = (
                row.get("live_now")
                and row.get("source") == "live_ccu_info"
                and data.get("active_profile")
                and row.get("observed_account") == data["active_profile"]
            )
            if measured and row.get("observed_at"):
                try:
                    response["ttl"] = min(response["ttl"], remaining(row["observed_at"]))
                except (ValueError, TypeError):
                    measured = False
            rate = number(row["rate_cu_hr"]) if measured else None
            response["items"].append(
                dict(name=label, eligible=row.get("eligible"), rate=rate)
            )
    else:
        raise ValueError("Provider unavailable")
    return response


def query(path, progress=None):
    if path == "/quotes/nebius":

        def snapshot(rows):
            return public_quote(path, gpu.quote_payload(rows, rows.checked))

        def update(rows):
            current = snapshot(rows)
            if current["items"]:
                progress(current)

        read = gpu.QuoteRead(progress=update if progress else None, include_large=True)
        try:
            return snapshot(gpu.live_rows(read=read))
        except (
            ValueError,
            TypeError,
            OSError,
            OverflowError,
            LookupError,
            subprocess.SubprocessError,
        ):
            logging.getLogger(__name__).warning(
                "Nebius price read failed during %s", read.stage
            )
            raise
    argv = QUERIES[path]
    cli = shutil.which(argv[0])
    if not cli:
        raise ValueError("Install Instance Manager")
    env = dict(os.environ)
    for name in (
        "TEGPU_VENDOR",
        "TEGPU_CONFIG",
        "QWEN4_TEST_SIMULATE",
        "NEBIUS_PROJECT_ID",
        "NEBIUS_SUBNET_ID",
    ):
        env.pop(name, None)
    proc = subprocess.run(
        [cli, *argv[1:]],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        timeout=29,
        env=env,
        check=True,
    )
    return public_quote(path, json.loads(proc.stdout))


class Preview(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def list_directory(self, path):
        self.send_error(404)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        super().end_headers()

    def stream_prices(self):
        started = False
        try:
            for event in quote_events(self.path):
                data = json.dumps(event, allow_nan=False).encode() + b"\n"
                if not started:
                    self.send_response(200)
                    self.send_header("Content-Type", "application/x-ndjson")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.close_connection = True
                    started = True
                self.wfile.write(data)
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
        except (
            ValueError,
            TypeError,
            OSError,
            OverflowError,
            LookupError,
            subprocess.SubprocessError,
        ):
            if not started:
                return self.send_error(503, "Live reading unavailable")
            # EOF without a final snapshot signals an interrupted discovery.
            self.close_connection = True

    def do_GET(self):
        host = "127.0.0.1:" + str(self.server.server_port)
        if self.headers.get("Host") != host:
            return self.send_error(403)
        if self.path not in QUERIES:
            local = Path(self.translate_path(urlsplit(self.path).path)).resolve()
            if not local.is_relative_to(Path(self.directory).resolve()):
                return self.send_error(403)
            return super().do_GET()
        if (
            self.headers.get("X-Preview-Quote") != "read"
            or self.headers.get("Sec-Fetch-Site", "same-origin") != "same-origin"
            or self.headers.get("Origin", "http://" + host) != "http://" + host
        ):
            return self.send_error(403)
        if (
            self.path == "/quotes/nebius"
            and self.headers.get("Accept") == "application/x-ndjson"
        ):
            return self.stream_prices()
        try:
            reply = json.dumps(read_quotes(self.path), allow_nan=False).encode()
        except (
            ValueError,
            TypeError,
            OSError,
            OverflowError,
            LookupError,
            subprocess.SubprocessError,
        ):
            return self.send_error(503, "Live reading unavailable")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(reply)))
        self.end_headers()
        try:
            self.wfile.write(reply)
        except (BrokenPipeError, ConnectionResetError):
            pass


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("site", type=Path)
    ap.add_argument("--port", type=int, default=18376)
    args = ap.parse_args()
    if not (args.site / "index.html").is_file():
        ap.error("A built preview folder is required")
    ThreadingHTTPServer(
        ("127.0.0.1", args.port), partial(Preview, directory=str(args.site.resolve()))
    ).serve_forever()
