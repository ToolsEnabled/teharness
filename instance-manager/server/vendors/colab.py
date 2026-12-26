"""Real Colab vendor adapter.

Drives the configured configured Colab manager used by Instance Manager
(VM allocation, model boot, tunnel/proxy,
watchdog, cancel/release safety paths). We reuse it instead of reimplementing.

SAFETY RULES (hard):
  * Only colab slots 1 and 2 are business-managed. Slot 0 (local GPU) is the
    local desktop backend and is never stopped or modified by this adapter.
  * Teardown always targets the exact slot recorded at provision time.
  * Credential material (tokens, ssh keys) is never read or printed here —
    only paths are passed through to the manager, which owns them.

ONE COLAB MANAGER: when this computer's private overlay
(~/.config/tegpu/local-gpus.json) names a controller in "ssh-manager" mode,
every manager command runs on that single manager, exactly as TESolo and
TEHarness do. It holds the Colab sign-ins and slot records, so all three
see the same accounts and slots. TEGPU_COLAB_MANAGER=local, or
"colab_controller": "local" in the server config, keeps the configured
local manager.
"""

import json
import os
import shlex
import stat
import subprocess
import threading
import time
import urllib.request
from pathlib import Path

from . import ProvisionError, VendorError
from .readiness import verify_chat

COLAB_SLOTS = (1, 2)
# After a client-side timeout, how long a remote launch may take to cancel and release its GPU.
REMOTE_CANCEL_GRACE_S = 300


def local_gpus_overlay_path() -> Path:
    custom = os.environ.get("TEGPU_LOCAL_GPUS_CONFIG", "").strip()
    if custom:
        return Path(custom).expanduser()
    return Path.home() / ".config" / "tegpu" / "local-gpus.json"


def colab_controller(cfg: dict) -> dict | None:
    """Where this computer's single Colab manager runs, from its private overlay.

    Returns None to use the configured local manager, {"manager": path} when the
    controller is this computer, or the ssh route ({"ssh_target", "ssh_key",
    "known_hosts", "wrapper", "manager"}) when it is another computer. The overlay
    is ignored unless it is a regular file owned by this user and private (0600).
    """
    if (str(cfg.get("colab_controller") or "").strip().lower() == "local"
            or os.environ.get("TEGPU_COLAB_MANAGER", "").strip().lower() == "local"):
        return None
    path = local_gpus_overlay_path()
    try:
        info = path.lstat()
    except OSError:
        return None
    if stat.S_ISLNK(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    colab = data.get("colab") if isinstance(data.get("colab"), dict) else {}
    candidates = [colab.get("controller")]
    gpus = data.get("local_gpus") if isinstance(data.get("local_gpus"), list) else []
    candidates.extend(g.get("controller") for g in gpus if isinstance(g, dict))
    for ctrl in candidates:
        if not isinstance(ctrl, dict) or ctrl.get("mode") != "ssh-manager":
            continue
        manager = str(ctrl.get("remote_manager") or "").strip()
        wrapper = str(ctrl.get("remote_wrapper") or "").strip()
        target = str(ctrl.get("ssh_target") or "").strip()
        if manager and Path(manager).is_file():
            return {"manager": manager}
        if target and (wrapper or manager):
            units = ctrl.get("slot_tunnel_units") if isinstance(ctrl.get("slot_tunnel_units"), dict) else {}
            return {
                "ssh_target": target,
                "ssh_key": str(ctrl.get("ssh_key") or "").strip(),
                "known_hosts": str(ctrl.get("known_hosts") or "").strip(),
                "wrapper": wrapper,
                "manager": manager,
                "slot_tunnel_units": {str(k): str(v) for k, v in units.items() if str(v).strip()},
            }
    return None


class ColabVendor:
    name = "colab"

    def __init__(self, cfg: dict):
        self.cfg = cfg
        self.manager = Path(cfg.get("colab_manager") or "").expanduser()
        self.python = cfg.get("python") or "python3"
        self.launch_timeout = int(cfg.get("launch_timeout_s", 1200))
        self.idle_timeout_min = int(cfg.get("idle_timeout_min", 15))
        self.remote = None
        ctrl = colab_controller(cfg)
        if ctrl and ctrl.get("ssh_target"):
            self.remote = ctrl
            return
        if ctrl and ctrl.get("manager"):
            self.manager = Path(ctrl["manager"])
        if not self.manager.is_file():
            raise VendorError(f"colab manager not found: {self.manager}")

    @property
    def manager_location(self) -> str:
        if self.remote:
            return f"Instance Manager's Colab manager on {self.remote['ssh_target'].rpartition('@')[2]}"
        return str(self.manager)

    # -- plumbing ----------------------------------------------------------
    def _ssh_cmd(self, args, *, cancellable: bool) -> list[str]:
        r = self.remote
        cmd = ["ssh", "-F", "/dev/null"]
        if not cancellable:
            cmd.append("-n")
        cmd += ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=10",
                "-o", "ServerAliveInterval=20", "-o", "ServerAliveCountMax=3", "-o", "IdentitiesOnly=yes"]
        if r.get("ssh_key"):
            cmd += ["-i", r["ssh_key"]]
        if r.get("known_hosts"):
            cmd += ["-o", f"UserKnownHostsFile={r['known_hosts']}"]
        if r.get("wrapper"):
            opts = ["--cancel-on-eof"] if cancellable else []
            remote = shlex.join(["python3", r["wrapper"], *opts, "--", *args])
        else:
            remote = shlex.join(["python3", r["manager"], *args])
        return cmd + [r["ssh_target"], remote]

    def _exec_remote(self, args, timeout, cancellable: bool) -> tuple[int, str]:
        """Run one command on the controller's manager.

        A cancellable command (launch) keeps the connection's input open: on a
        client timeout it sends TERM, so the manager's own cancel handler releases
        and verifies the GPU, and the result of that release still arrives.
        """
        cmd = self._ssh_cmd(args, cancellable=cancellable and bool(self.remote.get("wrapper")))
        if not cancellable or not self.remote.get("wrapper"):
            try:
                proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
            except subprocess.TimeoutExpired:
                raise VendorError(f"manager timed out after {timeout}s: {' '.join(args)}")
            return proc.returncode, proc.stdout
        proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, text=True)
        chunks: list[str] = []
        reader = threading.Thread(target=lambda: chunks.append(proc.stdout.read()), daemon=True)
        reader.start()
        try:
            proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            try:
                proc.stdin.write("TERM\n")
                proc.stdin.flush()
                proc.wait(timeout=REMOTE_CANCEL_GRACE_S)
            except (OSError, ValueError, subprocess.TimeoutExpired):
                proc.kill()
                proc.wait()
            raise VendorError(f"manager timed out after {timeout}s and was asked to cancel: {' '.join(args)}")
        finally:
            try:
                proc.stdin.close()
            except (OSError, ValueError):
                pass
        reader.join(timeout=10)
        return proc.returncode, "".join(chunks)

    def _run(self, args, timeout):
        """Run the manager and parse its final JSON result line.

        The manager prints human progress lines to stdout, then exactly one
        JSON object as the last JSON-ish line (same contract instance-manager
        relies on).
        """
        if self.remote:
            returncode, stdout = self._exec_remote(list(args), timeout, cancellable=args[:1] == ["launch"])
        else:
            cmd = [self.python, str(self.manager), *args]
            try:
                proc = subprocess.run(
                    cmd, capture_output=True, text=True, timeout=timeout
                )
            except subprocess.TimeoutExpired:
                raise VendorError(f"manager timed out after {timeout}s: {' '.join(args)}")
            returncode, stdout = proc.returncode, proc.stdout
        data = None
        for line in reversed(stdout.splitlines()):
            line = line.strip()
            if not line.startswith("{"):
                continue
            try:
                data = json.loads(line)
                break
            except json.JSONDecodeError:
                continue
        if data is None:
            raise VendorError(f"Colab manager returned no result (rc={returncode})")
        return returncode, data

    def _ensure_slot_tunnel(self, slot: int, endpoint: str | None) -> None:
        """Reach a remote manager's slot endpoint through this computer's tunnel unit for it, if one is named."""
        unit = (self.remote or {}).get("slot_tunnel_units", {}).get(str(slot))
        if not unit or not endpoint:
            return
        health = endpoint.rstrip("/").removesuffix("/v1") + "/health"

        def healthy() -> bool:
            try:
                with urllib.request.urlopen(health, timeout=2) as resp:
                    return resp.status == 200
            except Exception:
                return False

        if healthy():
            return
        subprocess.run(["systemctl", "--user", "restart", unit], stdin=subprocess.DEVNULL,
                       capture_output=True, text=True, timeout=15)
        for _ in range(30):
            if healthy():
                return
            time.sleep(0.5)

    # -- catalog/pricing ---------------------------------------------------
    def status(self) -> dict:
        rc, data = self._run(["status"], timeout=180)
        if rc or not data.get("ok"):
            raise VendorError(data.get("error") or "Could not read Colab status")
        return data

    def pricing(self, refresh: bool = False) -> dict:
        rc, data = self._run(["pricing", "--refresh"], timeout=30)
        if rc or not data.get("ok") or data.get("source") != "colab_ccu" or data.get("simulated"):
            raise VendorError("Live Colab CU usage unavailable")
        return data

    def _slot_state(self, slot: int) -> dict:
        slots = self.status().get("slots") or {}
        if str(slot) not in slots:
            raise VendorError(f"Missing status for Colab slot {slot}")
        return slots[str(slot)]

    def verify_ready(self, ref):
        return verify_chat(ref["endpoint_url"])

    # -- lifecycle ----------------------------------------------------------
    def provision(self, gpu: dict, slot_pref: str = "auto") -> dict:
        target = gpu.get("vendor_target")
        if not target:
            raise ProvisionError(f"gpu {gpu.get('id')!r} has no vendor_target")
        if slot_pref not in ("auto", "1", "2"):
            raise ProvisionError(f"invalid slot preference {slot_pref!r}")
        args = [
            "launch", "--no-reuse-same-gpu",
            "--target", target,
            "--slot", str(slot_pref),
            "--idle-timeout", str(self.idle_timeout_min),
        ]
        if self.cfg.get("colab_profile"):
            args.extend(["--profile", self.cfg["colab_profile"]])
        if not self.cfg.get("retry_on_503", True):
            args.append("--no-retry-on-503")
        try:
            rc, data = self._run(args, timeout=self.launch_timeout)
        except VendorError as exc:
            raise ProvisionError(str(exc)) from exc
        if rc or not data.get("ok"):
            raise ProvisionError(str(data.get("error") or f"launch failed rc={rc}"))
        slot = data.get("slot")
        if slot not in COLAB_SLOTS:
            raise ProvisionError(f"launch returned unexpected slot {slot!r}")
        endpoint = data.get("endpoint_url")
        if not endpoint and data.get("endpoint_port"):
            endpoint = f"http://127.0.0.1:{data['endpoint_port']}/v1"
        if self.remote:
            self._ensure_slot_tunnel(int(slot), endpoint)
        return {
            "slot": int(slot),
            "session_name": data.get("session_name"),
            "allocation_id": data.get("allocation_id"),
            "profile": data.get("profile"),
            "account": data.get("account"),
            "target": data.get("target") or target,
            "endpoint_url": endpoint,
            "quant": data.get("quant"),
            "ctx": data.get("ctx"),
        }

    def instance_status(self, ref: dict) -> dict:
        slot = ref.get("slot")
        if slot not in COLAB_SLOTS:
            return {"active": False, "healthy": False, "error": f"bad slot {slot!r}"}
        s = self._slot_state(slot)
        if s.get("active"):
            if not ref.get("allocation_id"):
                return {"active": False, "healthy": False}
            if not s.get("allocation_id"):
                raise VendorError("Colab manager did not report its allocation ID")
            if s["allocation_id"] != ref["allocation_id"]:
                return {"active": False, "healthy": False}
        return {
            "active": bool(s.get("active")),
            "healthy": bool(s.get("healthy")),
            "tunnel_pid": s.get("tunnel_pid"),
            "proxy_pid": s.get("proxy_pid"),
        }

    def terminate(self, ref: dict) -> dict:
        slot = ref.get("slot")
        if slot not in COLAB_SLOTS:
            return {
                "ok": False,
                "error": f"refusing to stop slot {slot!r} (only colab slots 1/2 "
                "are managed by this adapter. Slot 0 is reserved for the desktop)",
            }
        allocation = ref.get("allocation_id")
        if not allocation:
            raise VendorError("Missing allocation ID. Cannot verify which VM to stop.")
        rc, data = self._run(["stop", "--slot", str(slot), "--expected-allocation-id", allocation], timeout=300)
        if rc or not data.get("ok") or data.get("still_assigned"):
            raise VendorError(data.get("error") or f"Colab did not confirm release of slot {slot}")
        return {"ok": True, "slot": slot, "active_after": False,
                "allocation_changed": bool(data.get("allocation_changed"))}
