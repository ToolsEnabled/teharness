#!/usr/bin/env python3
"""TEGPU business API server — local-first, stdlib-only (no pip dependencies).

Serves:
  GET  /health                 liveness + vendor info
  GET  /v1/catalog             GPU catalog with live vendor pricing + margin
  GET  /v1/pricing             raw vendor pricing payload
  POST /v1/pricing/refresh     force vendor pricing refresh
  GET  /v1/instances           list instances (reconciled against vendor)
  POST /v1/instances           provision {gpu_id} -> 202 + instance record
  GET  /v1/instances/<id>      one instance (reconciled)
  DELETE /v1/instances/<id>    terminate instance
  GET  /v1/accounts            vendor account summary (balances, no secrets)

PRE-PROD: binds loopback only unless TEGPU_ALLOW_PUBLIC_BIND=1.
See docs/GO-LIVE.md before exposing anything publicly.
"""

import argparse
import json
import math
import os
import sys
import threading
import tempfile
import time
import uuid
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.vendors import ProvisionError, VendorError, get_vendor  # noqa: E402

VERSION = "0.1.0"
CATALOG_FILE = ROOT / "catalog" / "gpus.json"


def now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def load_json(path: Path) -> dict:
    with open(path, "r", encoding="utf-8") as fh:
        return json.load(fh)


def resolve_config(explicit: str | None) -> dict:
    path = explicit or os.environ.get("TEGPU_SERVER_CONFIG") or os.environ.get("TEGPU_CONFIG")
    source = Path(path).expanduser() if path else ROOT / "config/business.json"
    return load_json(source)


def resolve_state_dir(cfg: dict) -> Path:
    """State dir from config, relative to ROOT; fall back to a writable user
    dir if the package directory is read-only (npm global installs)."""
    raw = cfg.get("state_dir") or "state"
    p = Path(raw).expanduser()
    if not p.is_absolute():
        p = ROOT / p
    try:
        p.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryFile(dir=p):
            pass
        return p
    except OSError:
        fallback = Path.home() / ".local" / "share" / "tegpu" / "state"
        fallback.mkdir(parents=True, exist_ok=True)
        return fallback


class State:
    """Persisted instance records with a lock + atomic writes."""

    def __init__(self, path: Path):
        self.path = path
        self.lock = threading.RLock()
        self.instances: dict[str, dict] = {}
        if path.is_file():
            self.instances = load_json(path)["instances"]
            if not isinstance(self.instances, dict):
                raise ValueError(f"Invalid instance registry at {path}")

    def save(self):
        tmp = self.path.with_suffix(".tmp")
        payload = {"updated_at": now_iso(), "instances": self.instances}
        tmp.write_text(json.dumps(payload, indent=2))
        tmp.replace(self.path)

    def upsert(self, rec: dict):
        with self.lock:
            rec["updated_at"] = now_iso()
            self.instances[rec["id"]] = rec
            self.save()

    def get(self, iid: str) -> dict | None:
        with self.lock:
            return self.instances.get(iid)

    def active_count(self) -> int:
        with self.lock:
            return sum(
                1 for r in self.instances.values()
                if r.get("status") in ("provisioning", "running", "unhealthy", "release_failed", "stopping")
            )


class TeGPUService:
    def __init__(self, cfg: dict, vendor_name: str | None = None):
        self.cfg = cfg
        self.vendor_name = vendor_name or os.environ.get("TEGPU_VENDOR") or cfg.get("vendor") or "colab"
        self.vendor = get_vendor(self.vendor_name, cfg)
        self.state = State(resolve_state_dir(cfg) / "instances.json")
        self.catalog = load_json(CATALOG_FILE).get("gpus", []) if CATALOG_FILE.is_file() else []
        self._pricing_cache: dict = {}
        self._pricing_at = 0.0
        self._reconcile_at: dict[str, float] = {}
        self.started = time.time()
        self._launch_lock = threading.Lock()
        self._releases = set()

    # -- pricing ------------------------------------------------------------
    def get_pricing(self, refresh: bool = False) -> dict:
        if self.vendor_name == "colab":
            try:
                current = self.vendor.pricing(refresh=True)
                age = time.time() - float(current.get("fetched_epoch") or 0)
                if (current.get("ok") and current.get("source") == "colab_ccu"
                        and not current.get("simulated") and 0 <= age < 30):
                    return current
            except (VendorError, ValueError, TypeError):
                pass
            return {"ok": False, "error": "Live Colab CU usage unavailable", "targets": {}}
        ttl = int(self.cfg.get("pricing_cache_ttl_s", 120))
        now = time.time()
        with self.state.lock:
            if (
                not refresh
                and self._pricing_cache
                and (now - self._pricing_at) < ttl
            ):
                return self._pricing_cache
        try:
            data = self.vendor.pricing(refresh=refresh)
        except VendorError as exc:
            data = {"ok": False, "error": str(exc)}
        self._pricing_cache = data
        self._pricing_at = now
        return data

    def catalog_view(self, refresh: bool = False) -> list[dict]:
        pricing = self.get_pricing(refresh=refresh)
        targets = pricing.get("targets") or {}
        usd_per_cu = (pricing.get("usd_pricing") or {}).get("usd_per_cu")
        profile = self.cfg.get("colab_profile") if self.vendor_name == "colab" else None
        if self.vendor_name == "colab" and profile in (None, "auto"):
            profile = pricing.get("active_profile")
        account = (pricing.get("accounts") or {}).get(profile) or {}
        if self.vendor_name == "colab":
            targets = account.get("targets") or {}
        allowed = account.get("eligible_gpus")
        out = []
        for g in self.catalog:
            t = targets.get(g.get("vendor_target")) or {}
            eligible = t.get("eligible")
            if profile and profile != "auto":
                # Pool-wide eligibility may come from a different supplier.
                family = g["vendor_target"].split("-")[0].upper()
                eligible = family in allowed if isinstance(allowed, list) else None
            rate = t.get("rate_cu_hr")
            usd = t.get("usd_per_hr")
            if self.vendor_name == "colab":
                usd = usd_per_cu = None
                if not (profile and t.get("live_now") and t.get("source") == "live_ccu_info"
                        and t.get("observed_account") == profile and isinstance(rate, (int, float))
                        and math.isfinite(rate) and rate > 0):
                    rate = None
            if usd is None and rate is not None and usd_per_cu:
                usd = round(float(rate) * float(usd_per_cu), 4)
            margin = 0.0 if self.vendor_name == "colab" else float(g.get("margin_pct", 0))
            retail = round(float(usd) * (1 + margin / 100.0), 2) if usd is not None else None
            out.append({
                "id": g["id"],
                "name": g["name"],
                "vendor": self.vendor_name,
                "vram_gb": g.get("vram_gb"),
                "system_ram_gb": g.get("system_ram_gb"),
                "tagline": g.get("tagline"),
                "best_for": g.get("best_for", []),
                "cost_cu_hr": rate,
                "cost_usd_hr": usd,
                "retail_usd_hr": retail,
                "margin_pct": margin,
                "eligible": eligible,
                "pricing_source": t.get("source") if rate is not None else "unavailable",
                "account_cu_hr": account.get("rate_cu_hr"),
                "checked_at": pricing.get("fetched_at"),
                "observed_at": t.get("observed_at"),
            })
        return out

    # -- instances ----------------------------------------------------------
    def recover_interrupted(self):
        """Called once, after binding the port, before accepting client traffic."""
        for saved in list(self.state.instances.values()):
            if saved.get("vendor") != self.vendor_name:
                continue
            rec = {**saved, "endpoint_url": None}
            if rec["status"] == "stopping":
                rec.update(status="release_failed", error="Release interrupted. Retry delete to confirm.")
            elif rec["status"] == "provisioning":
                # Never claim a new slot or reuse an unverified URL after a crash.
                if not rec.get("vendor_ref"):
                    rec.update(status="error", error="Launch interrupted before allocation was recorded. Check vendor status before retrying.")
                else:
                    rec.update(status="release_failed", error="Readiness check interrupted. Delete this instance to release its allocation.")
            else:
                continue
            self.state.upsert(rec)

    def create_instance(self, gpu_id: str) -> tuple[int, dict]:
        gpu = next((g for g in self.catalog if g["id"] == gpu_id), None)
        if gpu is None:
            return 404, {"error": f"unknown gpu_id {gpu_id!r}"}
        max_inst = int(self.cfg.get("max_instances", 2))
        if self.state.active_count() >= max_inst:
            self.list_instances()
        with self.state.lock:
            if self.state.active_count() >= max_inst:
                return 409, {
                    "error": f"instance limit reached ({max_inst}); delete one first",
                    "active": self.state.active_count(),
                }
            rec = {
                "id": "tegpu-" + uuid.uuid4().hex[:10],
                "gpu_id": gpu_id,
                "vendor": self.vendor_name,
                "status": "provisioning",
                "endpoint_url": None,
                "vendor_ref": {},
                "error": None,
                "created_at": now_iso(),
            }
            self.state.upsert(rec)
        threading.Thread(
            target=self._provision_worker, args=(rec["id"], gpu), daemon=True
        ).start()
        return 202, rec

    def _provision_worker(self, iid: str, gpu: dict):
        rec = dict(self.state.get(iid))
        try:
            with self._launch_lock:
                ref = self.vendor.provision(gpu)
            rec["vendor_ref"] = ref
            self.state.upsert(dict(rec))
            if hasattr(self.vendor, "verify_ready"):
                rec["model"] = self.vendor.verify_ready(ref)
            rec.update(status="running", endpoint_url=ref["endpoint_url"], error=None)
        except Exception as exc:
            rec.update(status="error", error=str(exc)[:600])
            if rec.get("vendor_ref"):
                try:
                    self._release(rec)
                except Exception as release_error:
                    rec.update(status="release_failed", error=f"{exc}. Release failed: {release_error}"[:600])
        self.state.upsert(rec)

    def get_instance(self, iid: str) -> dict | None:
        with self.state.lock:
            saved = self.state.get(iid)
            if saved is None:
                return None
            rec = dict(saved)
            if rec["status"] not in ("running", "unhealthy", "stopped") or rec.get("vendor") != self.vendor_name:
                return rec
            now = time.monotonic()
            if now - self._reconcile_at.get(iid, -float("inf")) < float(self.cfg.get("reconcile_ttl_s", 20)):
                return rec
            self._reconcile_at[iid] = now
        try:
            live = self.vendor.instance_status(rec["vendor_ref"])
        except VendorError:
            return dict(self.state.get(iid))
        status = ("stopped" if not live["active"] else
                  "running" if live["healthy"] else "unhealthy")
        with self.state.lock:
            current = self.state.get(iid)
            if current is saved and status != rec["status"]:
                rec["status"] = status
                rec["error"] = "GPU allocated but the model endpoint is unavailable" if status == "unhealthy" else None
                rec["endpoint_url"] = rec["vendor_ref"].get("endpoint_url") if status == "running" else None
                self.state.upsert(rec)
                return rec
            return dict(current)

    def list_instances(self) -> list[dict]:
        with self.state.lock:
            ids = list(self.state.instances)
        return sorted((self.get_instance(iid) for iid in ids), key=lambda r: r["created_at"])

    def _release(self, rec):
        result = self.vendor.terminate(rec["vendor_ref"])
        if not result.get("ok") or result.get("active_after"):
            raise VendorError(result.get("error") or "Vendor has not confirmed release")
        rec["vendor_ref"] = {**rec["vendor_ref"], "terminate_result": result}

    def delete_instance(self, iid: str) -> tuple[int, dict]:
        with self.state.lock:
            saved = self.state.get(iid)
            if saved is None:
                return 404, {"error": f"no instance {iid!r}"}
            rec = dict(saved)
            if rec["status"] == "terminated":
                return 200, rec
            if rec.get("vendor") != self.vendor_name:
                return 409, {"error": "Instance belongs to a different vendor"}
            if rec["status"] == "provisioning":
                return 409, {"error": "Instance is still provisioning"}
            if rec["status"] == "stopping" and iid in self._releases:
                return 409, {"error": "Release in progress"}
            self._releases.add(iid)
            rec["endpoint_url"] = None
            self.state.upsert({**rec, "status": "stopping"})
        try:
            if rec.get("vendor_ref"):
                self._release(rec)
            rec.update(status="terminated", endpoint_url=None, error=None)
            self.state.upsert(rec)
            return 200, rec
        except Exception as exc:
            rec.update(status="release_failed", error=str(exc))
            self.state.upsert(rec)
            return 502, {"error": f"Vendor release failed: {exc}"}
        finally:
            with self.state.lock:
                self._releases.discard(iid)

    def accounts(self) -> dict:
        try:
            st = self.vendor.status()
        except VendorError as exc:
            return {"ok": False, "error": str(exc)}
        auth = st.get("colab_auth") or {}
        safe_keys = ("accounts", "profiles", "balances", "all_primary_sessions", "sessions",
                     "profile_mode", "effective_profile")
        return {k: auth.get(k) for k in safe_keys if k in auth} or {"ok": True, "raw_keys": sorted(auth.keys())}


class Handler(BaseHTTPRequestHandler):
    service: TeGPUService = None  # set by serve()
    server_version = f"tegpu/{VERSION}"

    def log_message(self, fmt, *args):
        sys.stderr.write(f"[tegpu] {self.address_string()} {fmt % args}\n")

    # -- helpers -------------------------------------------------------------
    def _send(self, code: int, payload: dict):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _authorized(self) -> bool:
        token = (self.service.cfg.get("api_token") or "").strip()
        if not token:
            return True
        auth = self.headers.get("Authorization", "")
        return auth == f"Bearer {token}"

    def _read_body(self) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > 64 * 1024:
            return {}
        try:
            return json.loads(self.rfile.read(length) or b"{}")
        except json.JSONDecodeError:
            return {}

    # -- routes ----------------------------------------------------------------
    def do_GET(self):
        if not self._authorized():
            return self._send(401, {"error": "unauthorized"})
        path = self.path.split("?", 1)[0].rstrip("/") or "/"
        svc = self.service
        try:
            if path == "/health":
                return self._send(200, {
                    "ok": True,
                    "service": "tegpu-business",
                    "version": VERSION,
                    "vendor": svc.vendor_name,
                    "uptime_s": round(time.time() - svc.started, 1),
                    "active_instances": svc.state.active_count(),
                })
            if path == "/v1/catalog":
                return self._send(200, {"ok": True, "gpus": svc.catalog_view()})
            if path == "/v1/pricing":
                return self._send(200, svc.get_pricing())
            if path == "/v1/instances":
                return self._send(200, {"ok": True, "instances": svc.list_instances()})
            if path.startswith("/v1/instances/"):
                iid = path.rsplit("/", 1)[-1]
                rec = svc.get_instance(iid)
                if rec is None:
                    return self._send(404, {"error": f"no instance {iid!r}"})
                return self._send(200, {"ok": True, "instance": rec})
            if path == "/v1/accounts":
                return self._send(200, {"ok": True, **svc.accounts()})
            return self._send(404, {"error": "not found"})
        except Exception as exc:  # noqa: BLE001
            return self._send(500, {"error": f"{type(exc).__name__}: {exc}"})

    def do_POST(self):
        if not self._authorized():
            return self._send(401, {"error": "unauthorized"})
        path = self.path.split("?", 1)[0].rstrip("/") or "/"
        svc = self.service
        try:
            if path == "/v1/instances":
                body = self._read_body()
                gpu_id = body.get("gpu_id") or body.get("gpu")
                if not gpu_id:
                    return self._send(400, {"error": "gpu_id required"})
                code, payload = svc.create_instance(str(gpu_id))
                if code == 202:
                    return self._send(202, {"ok": True, "instance": payload})
                return self._send(code, payload)
            if path == "/v1/pricing/refresh":
                pricing = svc.get_pricing(refresh=True)
                return self._send(200, {"ok": bool(pricing.get("ok", True)), "pricing": pricing})
            return self._send(404, {"error": "not found"})
        except Exception as exc:  # noqa: BLE001
            return self._send(500, {"error": f"{type(exc).__name__}: {exc}"})

    def do_DELETE(self):
        if not self._authorized():
            return self._send(401, {"error": "unauthorized"})
        path = self.path.split("?", 1)[0].rstrip("/") or "/"
        svc = self.service
        try:
            if path.startswith("/v1/instances/"):
                iid = path.rsplit("/", 1)[-1]
                code, payload = svc.delete_instance(iid)
                return self._send(code, payload)
            return self._send(404, {"error": "not found"})
        except Exception as exc:  # noqa: BLE001
            return self._send(500, {"error": f"{type(exc).__name__}: {exc}"})


def assert_bindable(host: str):
    if host in ("127.0.0.1", "localhost", "::1"):
        return
    if os.environ.get("TEGPU_ALLOW_PUBLIC_BIND") == "1":
        return
    raise SystemExit(
        f"refusing to bind non-loopback host {host!r}: this build is PRE-PROD/local.\n"
        "For public exposure work through docs/GO-LIVE.md first (auth, TLS, rate limits,\n"
        "billing, reseller disclosure), then set TEGPU_ALLOW_PUBLIC_BIND=1 intentionally."
    )


def main():
    ap = argparse.ArgumentParser(description="TEGPU business API server (local/pre-prod)")
    ap.add_argument("--config", default=None)
    ap.add_argument("--host", default=None)
    ap.add_argument("--port", type=int, default=None)
    ap.add_argument("--vendor", default=None, choices=["colab", "sim"])
    args = ap.parse_args()

    cfg = resolve_config(args.config)
    host = args.host or cfg.get("host") or "127.0.0.1"
    port = args.port or int(cfg.get("port", 8787))
    assert_bindable(host)

    svc = TeGPUService(cfg, vendor_name=args.vendor)
    Handler.service = svc

    httpd = ThreadingHTTPServer((host, port), Handler)
    svc.recover_interrupted()
    httpd.daemon_threads = True
    sys.stderr.write(
        f"[tegpu] serving vendor={svc.vendor_name} on http://{host}:{port} "
        f"(state: {svc.state.path}) pid={os.getpid()}\n"
    )
    try:
        httpd.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
