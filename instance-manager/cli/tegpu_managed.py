"""Make a selected rental available to the user's TEHarness workspace.

A registration lasts for one foreground rental. The catalog contains only model
route, settings and estimate metadata. Credentials and receipts stay with the renter.
"""

import argparse
from contextlib import contextmanager, ExitStack
try:
    import fcntl
except ImportError:
    fcntl = None  # type: ignore[assignment]
import http.client
import json
import math
import os
from pathlib import Path
import re
import secrets
import select
import shutil
import signal
import stat
import subprocess
import sys
import time


STATUS_INTERVAL = 5
STATUS_TIMEOUT = 5
STATUS_ATTEMPTS = 3
SETTINGS = ("slots", "instance_slots", "context", "output_limit", "timeout", "idle_timeout")
INT_FINETUNE = ("kv_pool", "subagents", "depth", "spawn_depth", "parent_comp", "child_comp")
KV_TYPES = ("auto", "f16", "f8_e4m3", "q8_0", "q8_0/q4_0", "q4_0", "h_q4_0")
ENGRAM_MODES = ("auto", "cpu", "gpu")
PROVIDERS = ("nebius", "vast", "hpcc")
ENGINES = ("auto", "ollama", "llamacpp", "vllm")


def _mkdir_private(path: Path) -> None:
    """Create a directory with mode 0o700 regardless of process umask."""
    if not path.exists():
        path.mkdir(mode=0o700, exist_ok=True)
        try:
            os.chmod(path, 0o700)
        except OSError:
            pass


def _ensure_private_chain(*parts: Path, error_msg: str) -> None:
    for part in parts:
        _mkdir_private(part)
        info = part.lstat()
        if stat.S_ISLNK(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError(error_msg)


def rental_id(value):
    if not isinstance(value, str) or not re.fullmatch(r"tegpu-[a-f0-9]{24}", value):
        raise ValueError("Invalid rental ID.")
    return value


def validate(data):
    if not isinstance(data, dict):
        raise ValueError("Invalid managed endpoint.")
    endpoint = data.get("endpoint_url")
    match = re.fullmatch(r"http://127\.0\.0\.1:([1-9][0-9]{3,4})/v1", str(endpoint))
    if not match or not 1024 <= int(match[1]) <= 65535:
        raise ValueError("Managed GPU endpoints require a private local tunnel.")
    gpu, model, expires = data.get("gpu_id"), data.get("model"), data.get("expires")
    if not isinstance(gpu, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9 ._()/+-]{0,95}", gpu):
        raise ValueError("Invalid GPU name.")
    if not isinstance(model, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9./_:-]{0,255}", model):
        raise ValueError("Invalid model ID.")
    if (type(expires) not in (float, int) or not 0 < expires < 10**20 or
            not math.isfinite(expires) or expires <= time.time()):
        raise ValueError("The rental has expired.")
    tools = data.get("tools", True)
    if type(tools) is not bool:
        raise ValueError("Invalid model tool capability.")
    row = dict(id=rental_id(data.get("id")), status="running", gpu_id=gpu, model=model,
               endpoint_url=endpoint, expires=expires)
    if "rate" in data:
        rate = data["rate"]
        if type(rate) not in (int, float) or not 0 < rate < sys.float_info.max / (2**53):
            raise ValueError("Invalid managed hourly rate.")
        row["rate"] = rate
    for key in SETTINGS:
        if key not in data:
            continue
        minimum = 0 if key in ("timeout", "idle_timeout") else 1
        if type(data[key]) is not int or not minimum <= data[key] <= 2**53 - 1:
            raise ValueError(f"Invalid managed setting {key}.")
        row[key] = data[key]
    for key in INT_FINETUNE:
        if key not in data:
            continue
        hi = 64 if key == "subagents" else 16 if key == "depth" else 8 if key == "spawn_depth" else 2**53 - 1
        if type(data[key]) is not int or not 0 <= data[key] <= hi:
            raise ValueError(f"Invalid managed setting {key}.")
        if data[key] > 0:
            row[key] = data[key]
    if "ram_kv_cache_gib" in data:
        rk = data["ram_kv_cache_gib"]
        if rk in (None, "auto", -1):
            pass
        elif type(rk) is int and 0 <= rk <= 512:
            row["ram_kv_cache_gib"] = rk
        else:
            raise ValueError("Invalid managed setting ram_kv_cache_gib.")
    if "kv_type" in data:
        if not isinstance(data["kv_type"], str) or data["kv_type"] not in KV_TYPES:
            raise ValueError("Invalid managed setting kv_type.")
        if data["kv_type"] != "auto":
            row["kv_type"] = data["kv_type"]
    if "engram" in data:
        if not isinstance(data["engram"], str) or data["engram"] not in ENGRAM_MODES:
            raise ValueError("Invalid managed setting engram.")
        if data["engram"] != "auto":
            row["engram"] = data["engram"]
    if "provider" in data and data["provider"] is not None:
        if not isinstance(data["provider"], str) or data["provider"] not in PROVIDERS:
            raise ValueError("Invalid managed provider.")
        row["provider"] = data["provider"]
    if "region" in data and data["region"] is not None:
        reg = data["region"]
        if not isinstance(reg, str) or not re.fullmatch(r"[A-Za-z0-9 ._·-]{1,64}", reg):
            raise ValueError("Invalid managed region.")
        row["region"] = reg
    if "preset_id" in data and data["preset_id"] is not None:
        pid = data["preset_id"]
        if not isinstance(pid, str) or not re.fullmatch(r"[A-Za-z0-9._:/-]{1,96}", pid):
            raise ValueError("Invalid managed preset_id.")
        row["preset_id"] = pid
    if "custom_modified" in data and data["custom_modified"] is not None:
        if type(data["custom_modified"]) is not bool:
            raise ValueError("Invalid managed custom_modified.")
        if data["custom_modified"]:
            row["custom_modified"] = True
    if "tier" in data and data["tier"] is not None:
        if data["tier"] not in ("on_demand", "preemptible"):
            raise ValueError("Invalid managed tier.")
        row["tier"] = data["tier"]
    if "vram_gb" in data and data["vram_gb"] is not None:
        if type(data["vram_gb"]) is not int or not 1 <= data["vram_gb"] <= 4096:
            raise ValueError("Invalid managed vram_gb.")
        row["vram_gb"] = data["vram_gb"]
    if "secure_cloud" in data and data["secure_cloud"] is not None:
        if type(data["secure_cloud"]) is not bool:
            raise ValueError("Invalid managed Secure Cloud flag.")
        row["secure_cloud"] = data["secure_cloud"]
    if row.get("provider") == "vast" and row.get("secure_cloud") is not True:
        raise ValueError("Vast rentals must use Secure Cloud datacenter hosts only.")
    if "engine" in data and data["engine"] is not None:
        if not isinstance(data["engine"], str) or data["engine"] not in ENGINES:
            raise ValueError("Invalid managed engine.")
        if data["engine"] != "auto":
            row["engine"] = data["engine"]
    if "slots" in row:
        row.setdefault("instance_slots", row["slots"])
    if not tools:
        row["tools"] = False
    return row


def remaining(row):
    return max(0, math.ceil(row["expires"] - time.time()))


def summary(row):
    hours, seconds = divmod(remaining(row), 3600)
    minutes, seconds = divmod(seconds, 60)
    details = [f"{hours:02}:{minutes:02}:{seconds:02} left"]
    if "rate" in row:
        details.append(f"Start estimate USD {row['rate']:.4f}/h")
    for field, label in (("slots", "concurrent requests"), ("instance_slots", "lead slots"),
                         ("context", "context tokens"), ("output_limit", "reply tokens")):
        if field in row:
            details.append(f"{row[field]:,} {label}")
    if row.get("kv_pool") and row["kv_pool"] > row.get("context", 0):
        details.append(f"{row['kv_pool']:,} KV pool")
    if row.get("kv_type") and row["kv_type"] != "auto":
        details.append(f"KV {row['kv_type']}")
    if "ram_kv_cache_gib" in row:
        details.append("RAM KV off" if row["ram_kv_cache_gib"] == 0 else f"RAM KV {row['ram_kv_cache_gib']}G")
    if row.get("subagents"):
        details.append(f"{row['subagents']} workers/window")
    for field, label, unit in (("timeout", "TESolo timeout", "s"), ("idle_timeout", "Idle", " min")):
        if field in row:
            value = f"{row[field]:,}{unit}" if row[field] else "off"
            details.append(f"{label} {value}")
    return " · ".join(details)


def model_ready(record):
    port = int(record["endpoint_url"].rsplit(":", 1)[1].split("/", 1)[0])
    left = record["expires"] - time.time()
    if left <= 0:
        return False
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=min(6, left))
    try:
        conn.request("GET", "/v1/models", headers={"Accept": "application/json"})
        with conn.getresponse() as response:
            if response.status == 200:
                raw = response.read(1024 * 1024 + 1)
                if len(raw) > 1024 * 1024:
                    return False
                data = json.loads(raw)
                if any(isinstance(row, dict) and row.get("id") == record["model"] for row in data["data"]):
                    return True
    except (OSError, http.client.HTTPException, TypeError, KeyError, ValueError):
        pass
    finally:
        conn.close()
    return False


def directory():
    return Path.home() / ".local/state/tegpu/managed"


@contextmanager
def register(data):
    record = validate(data)
    if not model_ready(record):
        raise ValueError("The tunnel does not report the selected model.")
    root = directory()
    root.parent.mkdir(parents=True, exist_ok=True)
    _ensure_private_chain(root, error_msg="The managed endpoint directory must be private.")
    path = root / (record["id"] + ".json")
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    with os.fdopen(fd, "r+b") as handle:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                or info.st_nlink != 1 or info.st_mode & 0o077):
            raise ValueError("Invalid managed registration file.")
        try:
            (fcntl.flock if fcntl else (lambda *a, **k: None))(handle, getattr(fcntl, 'LOCK_EX', 2) | getattr(fcntl, 'LOCK_NB', 4))
        except BlockingIOError:
            raise ValueError("This rental already belongs to an active connection.") from None
        handle.truncate(0)
        handle.write(json.dumps(record).encode())
        handle.flush()
        try:
            yield record
        finally:
            # Remove only this session's disposable registration. Listing
            # also ignores unlocked files left by an uncatchable process exit.
            try:
                if os.path.samestat(info, path.lstat()):
                    path.unlink()
            except FileNotFoundError:
                pass


def active(name):
    root = directory()
    path = root / (rental_id(name) + ".json")
    try:
        if root.is_symlink() or root.stat().st_mode & 0o077 or root.stat().st_uid != os.getuid():
            return None
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as handle:
            info = os.fstat(fd)
            if (not stat.S_ISREG(info.st_mode) or info.st_size > 4096 or info.st_uid != os.getuid()
                    or info.st_nlink != 1 or info.st_mode & 0o077):
                return None
            try:
                (fcntl.flock if fcntl else (lambda *a, **k: None))(handle, getattr(fcntl, 'LOCK_SH', 1) | getattr(fcntl, 'LOCK_NB', 4))
                return None
            except BlockingIOError:
                record = validate(json.loads(handle.read(4096)))
                if record["id"] == name:
                    return record
    except (ValueError, OSError, RecursionError, OverflowError):
        pass
    return None


def records():
    root = directory()
    if not root.is_dir() or root.is_symlink():
        return []
    return [entry for p in sorted(root.glob("tegpu-*.json"))
            if re.fullmatch("tegpu-[a-f0-9]{24}", p.stem) and (entry := active(p.stem))]


def holders_dir(name):
    return directory() / "holders" / rental_id(name)


@contextmanager
def hold(name):
    """A TESolo window holds a rental while this lock exists.

    The rental's parent counts these locks together with TEHarness leads, so
    the GPU is released only after the last holder of either kind leaves.
    """
    root = directory()
    root.parent.mkdir(parents=True, exist_ok=True)
    folder = holders_dir(name)
    _ensure_private_chain(root, folder.parent, folder, error_msg="The managed holder directory must be private.")
    path = folder / f"solo-{secrets.token_hex(8)}.lock"
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "r+b") as handle:
        info = os.fstat(fd)
        (fcntl.flock if fcntl else (lambda *a, **k: None))(handle, getattr(fcntl, 'LOCK_EX', 2))
        try:
            yield path
        finally:
            try:
                if os.path.samestat(info, path.lstat()):
                    path.unlink()
            except FileNotFoundError:
                pass


def solo_windows(name):
    """Count live TESolo holders. Unlocked files left by a killed holder never count."""
    folder = holders_dir(name)
    try:
        info = folder.lstat()
        if stat.S_ISLNK(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            return 0
    except OSError:
        return 0
    count = 0
    for path in folder.glob("solo-*.lock"):
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except OSError:
            continue
        with os.fdopen(fd, "rb") as handle:
            try:
                (fcntl.flock if fcntl else (lambda *a, **k: None))(handle, getattr(fcntl, 'LOCK_SH', 1) | getattr(fcntl, 'LOCK_NB', 4))
            except BlockingIOError:
                count += 1
    return count


def with_holders(row):
    # `stoppable`: TEHarness on this computer started it and can release it.
    inferred_provider = row.get("provider") or ("vast" if str(row.get("gpu_id") or "").endswith(" (Vast)") else "nebius")
    out = dict(row,
               provider=inferred_provider,
               vendor=inferred_provider,
               solo_windows=solo_windows(row["id"]),
               stoppable=(directory() / "owners" / (row["id"] + ".json")).is_file())
    if inferred_provider == "vast":
        out["secure_cloud"] = True
    return out


def harness():
    path = Path.home() / ".local/bin/teharness"
    if path.is_file() and os.access(path, os.X_OK):
        return str(path)
    cmd = shutil.which("teharness")
    if not cmd:
        raise ValueError("Install TEHarness before renting or choose another destination.")
    return cmd


def hub_host():
    """An optional private SSH alias belongs to the existing user's hub configuration."""
    host = os.environ.get("TEGPU_HARNESS_SSH")
    if host is None:
        config = Path.home() / ".config/tegpu/harness.json"
        if not config.exists():
            return None
        if config.is_symlink() or config.stat().st_mode & 0o022 or config.stat().st_uid != os.getuid():
            raise ValueError("The TEHarness connection file is not private.")
        value = json.loads(config.read_text())
        if not isinstance(value, dict):
            raise ValueError("Check your TEHarness connection settings.")
        host = value.get("sshHost")
    if not host:
        return None
    if not isinstance(host, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,249}", host):
        raise ValueError("Use a configured SSH host alias for the TEHarness hub.")
    return host


def manager(*args, timeout=25):
    try:
        result = subprocess.run(
            [harness(), "im", *args, "--json"], capture_output=True, timeout=timeout,
            stdin=subprocess.DEVNULL, text=True, check=True,
        )
        reply = json.loads(result.stdout)
        if isinstance(reply, dict) and reply.get("ok") is True:
            return reply
    except (OSError, subprocess.SubprocessError, ValueError):
        pass
    raise ValueError("TEHarness could not confirm the managed slot. Check the workspace connection.")


def preflight():
    hub_host()
    # The IM commands are shipped separately from the hub. Check the local
    # feature set without creating a test lead or disconnecting any workspace.
    try:
        help_text = subprocess.run(
            [harness(), "im", "--help"], stdin=subprocess.DEVNULL, capture_output=True,
            text=True, timeout=8, check=True,
        ).stdout
    except (OSError, subprocess.SubprocessError, UnicodeError):
        help_text = ""
    if (not re.search(r"\bim managed join\b[^\n]*--instance-slots\b", help_text)
            or not re.search(r"\bim detach\b[^\n]*--if-managed\b", help_text)
            or "--ctx" not in help_text or "--output-limit" not in help_text):
        raise ValueError("Update TEHarness to support managed GPU sharing and scoped detach before renting.")
    if not isinstance(manager("managed", "list").get("instances"), list):
        raise ValueError("Open a TEHarness workspace with managed GPU support before renting.")


def stop(process):
    if process and process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


def receive():
    # One bounded line over the authenticated connection. EOF withdraws this
    # slot, even if the local process or the private relay was interrupted.
    if sys.stdin.isatty():
        raise ValueError("Start a managed GPU in Instance Manager.")
    line = sys.stdin.buffer.readline(4097)
    if len(line)>4096 or not line.endswith(b"\n"):
        raise ValueError("Invalid registration.")
    data = json.loads(line)
    # A rental opened in TESolo also counts its own window as a holder here,
    # until the opener sends one release line. Any other input or EOF withdraws.
    solo = isinstance(data, dict) and data.pop("hold_solo", False) is True
    with register(data) as record, ExitStack() as holder:
        if solo:
            holder.enter_context(hold(record["id"]))
        print(json.dumps({"ok": True, "id": record["id"]}), flush=True)
        deadline = time.monotonic() + record["expires"] - time.time()
        while (left := time_left(record, deadline)) > 0:
            if select.select([sys.stdin], [], [], min(2, left))[0]:
                extra = sys.stdin.buffer.readline(257)
                if solo and extra.strip() == b'{"release_solo":true}':
                    solo = False
                    holder.close()
                    continue
                break


def hold_remote(name):
    """Hold an existing rental for a joining TESolo window until standard input ends."""
    if sys.stdin.isatty():
        raise ValueError("Join a managed GPU from Instance Manager.")
    record = active(name)
    if not record:
        raise ValueError("No active managed GPU has this ID.")
    with hold(name):
        print(json.dumps({"ok": True, "instance": with_holders(record)}), flush=True)
        deadline = time.monotonic() + record["expires"] - time.time()
        while (left := time_left(record, deadline)) > 0:
            if select.select([sys.stdin], [], [], min(2, left))[0]:
                break
            if not active(name):
                break
    return 0


def time_left(row, deadline):
    # A workstation suspend or clock change must never renew a rental.
    return max(0, min(row["expires"] - time.time(), deadline - time.monotonic()))


def relay_ready(process, row, deadline):
    """A partial line from a stalled hub must not block expiry or cancellation."""
    deadline = min(deadline, time.monotonic() + 17)
    raw = b""
    while len(raw) < 512 and (left := time_left(row, deadline)) > 0:
        if not select.select([process.stdout], [], [], left)[0]:
            break
        chunk = os.read(process.stdout.fileno(), 512 - len(raw))
        if not chunk:
            break
        raw += chunk
        if b"\n" in raw:
            return json.loads(raw) == {"ok": True, "id": row["id"]}
    return False


SSH_OPTIONS = (
    "-T", "-o", "BatchMode=yes", "-o", "ControlPath=none", "-o", "ForwardAgent=no",
    "-o", "ForwardX11=no", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=8",
    "-o", "ServerAliveInterval=10", "-o", "ServerAliveCountMax=3",
)
REMOTE_MANAGER = 'exec "$HOME/.local/bin/te-instance-manager" managed '


@contextmanager
def relay(host, data, hold_solo=False):
    # The selected endpoint alone crosses the existing SSH boundary. No
    # authorization agent, credential, session cookie or public listener.
    port = int(data["endpoint_url"].split(":")[-1].split("/")[0])
    deadline = time.monotonic() + data["expires"] - time.time()
    for _ in range(3):
        if not time_left(data, deadline):
            raise ValueError("The rental has expired.")
        remote = 20000 + secrets.randbelow(42000)
        spec = f"127.0.0.1:{remote}:127.0.0.1:{port}"
        argv = [
            "ssh", "-T", "-o", "ExitOnForwardFailure=yes", "-o", "BatchMode=yes",
            "-o", "ControlPath=none", "-o", "ForwardAgent=no", "-o", "ForwardX11=no",
            "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=8",
            "-o", "ServerAliveInterval=10", "-o", "ServerAliveCountMax=3",
            "-R", spec, host, 'exec "$HOME/.local/bin/te-instance-manager" managed receive',
        ]
        process = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   stderr=subprocess.DEVNULL)
        try:
            remote_data = dict(data, endpoint_url=f"http://127.0.0.1:{remote}/v1")
            if hold_solo:
                remote_data["hold_solo"] = True
            try:
                process.stdin.write(json.dumps(remote_data).encode() + b"\n")
                process.stdin.flush()
                if not relay_ready(process, data, deadline):
                    continue
            except (OSError, ValueError):
                continue
            yield process
            return
        finally:
            try:
                process.stdin.close()
                process.wait(timeout=1)
            except (OSError, subprocess.TimeoutExpired):
                stop(process)
            process.stdout.close()
    raise ValueError("TEHarness could not reach this GPU through the configured private hub.")


def attached_leads(row, timeout):
    """A complete, scoped empty list means final detach. Missing data never does."""
    records = manager("managed", "list", timeout=timeout).get("instances")
    if isinstance(records, list):
        matches = [r for r in records if isinstance(r, dict) and r.get("id") == row["id"]]
        if len(matches) == 1:
            current = matches[0]
            leads = current.get("boundLeads")
            if (current.get("ready") is True and current.get("status") == "running"
                    and current.get("model") == row["model"] and isinstance(leads, list)
                    and type(current.get("boundCount")) is int and current["boundCount"] == len(leads)):
                ids = {lead["id"] for lead in leads if isinstance(lead, dict)
                       and isinstance(lead.get("id"), str) and lead["id"].strip()}
                if len(ids) == len(leads):
                    return ids
    raise ValueError("Could not confirm the attached leads for this rental.")


def hub_read(host, args, timeout):
    """Read one JSON reply from the hub's Instance Manager, or from this computer."""
    if host:
        argv = ["ssh", *SSH_OPTIONS, host, REMOTE_MANAGER + " ".join(args) + " --json"]
    else:
        argv = [sys.executable, "-I", "-B", str(Path(__file__).resolve()), *args, "--json"]
    try:
        result = subprocess.run(argv, stdin=subprocess.DEVNULL, capture_output=True,
                                timeout=timeout, text=True, check=True)
        reply = json.loads(result.stdout)
    except (OSError, subprocess.SubprocessError, ValueError):
        raise ValueError("Could not reach Instance Manager on the TEHarness hub.") from None
    if not isinstance(reply, dict) or reply.get("ok") is not True:
        raise ValueError("Instance Manager on the TEHarness hub did not confirm the rental.")
    return reply


def joined_solo_windows(row, host, timeout):
    if not host:
        return solo_windows(row["id"])
    instance = hub_read(host, ["status", row["id"]], timeout).get("instance")
    if not isinstance(instance, dict) or instance.get("id") != row["id"]:
        raise ValueError("Could not confirm the TESolo windows on this rental.")
    count = instance.get("solo_windows", 0)
    if type(count) is not int or count < 0:
        raise ValueError("Could not confirm the TESolo windows on this rental.")
    return count


def current_holders(row, host, timeout, leads=True):
    """TEHarness leads plus TESolo windows. Any unconfirmed part raises."""
    ids = set(attached_leads(row, timeout)) if leads else set()
    ids.update(f"tesolo-window-{i}" for i in range(joined_solo_windows(row, host, timeout)))
    return ids


def detach_original(row, lead):
    # The binding may have changed in another window. Never detach by lead alone.
    try:
        reply = manager("detach", lead, "--if-managed", row["id"], timeout=3)
        if reply.get("detached") is True and reply.get("leadId") == lead:
            return
    except ValueError:
        pass
    print("Could not confirm the original lead disconnected. Check TEHarness slots.", file=sys.stderr, flush=True)


def watch_workspace(row, lead, link, deadline, withdraw=None, host=None, headless=False):
    """Own only the original child. Other leads share the existing foreground lease."""
    ui = None
    own_lead = True
    closed = detaching = False
    checked_at = failures = 0
    last_count = None
    try:
        if not time_left(row, deadline):
            return 0
        if not headless:
            ui = subprocess.Popen([harness(), "tui", "--view", "leads", "--lead", lead])
        while time_left(row, deadline) > 0:
            if link is not None and link.poll() is not None:
                raise ValueError("The TEHarness connection ended. The rental will be released.")
            if ui is not None and not closed and ui.poll() is not None:
                if ui.returncode in (130, -signal.SIGINT):
                    return 130
                closed = True
                checked_at = 0
                if own_lead:
                    own_lead = False
                    detaching = True
                    detach_original(row, lead)
            if time.monotonic() >= checked_at:
                left = time_left(row, deadline)
                if not left:
                    break
                try:
                    attached = current_holders(row, host, min(STATUS_TIMEOUT, left))
                except (OSError, ValueError):
                    failures += 1
                    if failures >= STATUS_ATTEMPTS:
                        raise ValueError("TEHarness status remains unavailable. Releasing this GPU.") from None
                    print("Cannot confirm attached leads. Retrying before release. Ctrl+C releases now.",
                          file=sys.stderr, flush=True)
                    checked_at = time.monotonic() + 1
                else:
                    failures = 0
                    if lead not in attached:
                        own_lead = detaching = False
                    # An unconfirmed disconnect of our own lead cannot keep
                    # billing alive by itself after its window has closed.
                    if detaching:
                        attached.discard(lead)
                    if not attached:
                        break
                    if closed and last_count != len(attached):
                        last_count = len(attached)
                        print(f"  Shared GPU · {last_count} attached · {summary(row)}\n"
                              "  Billing continues until the last lead disconnects or time runs out.\n"
                              "  Press Ctrl+C here to release this GPU now.", flush=True)
                    checked_at = time.monotonic() + STATUS_INTERVAL
            time.sleep(min(.25, time_left(row, deadline)))
        return (ui.returncode if ui is not None else 0) or 0
    finally:
        # Close admission before waiting on UI teardown. A late join cannot
        # reverse the final disconnect, user cancellation or rental expiry.
        try:
            if withdraw:
                withdraw()
        finally:
            stop(ui)
            if own_lead:
                detach_original(row, lead)


def join_args(row):
    args = ["managed", "join", row["id"]]
    for key, flag in (("instance_slots", "--instance-slots"), ("context", "--ctx"),
                      ("output_limit", "--output-limit")):
        if key in row:
            if row[key] > 2**31 - 1:
                raise ValueError(f"TEHarness accepts {flag} up to 2,147,483,647.")
            args.extend([flag, str(row[key])])
    return args


OWNER_UNIT = re.compile(r"tegpu-rent-[0-9a-f]{16}\.service")


def owners_dir():
    return directory() / "owners"


def own_unit():
    """The systemd user unit this rental runs in, when TEHarness started it in one."""
    try:
        for line in Path("/proc/self/cgroup").read_text().splitlines():
            name = line.rsplit("/", 1)[-1]
            if OWNER_UNIT.fullmatch(name):
                return name
    except OSError:
        pass
    return None


def process_start(pid):
    try:
        return int(Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[19])
    except (OSError, IndexError, ValueError):
        return None


@contextmanager
def owner_record(row):
    """Let `managed stop` on this computer release a rental TEHarness started."""
    folder = owners_dir()
    directory().parent.mkdir(parents=True, exist_ok=True)
    _ensure_private_chain(directory(), folder, error_msg="The managed owner directory must be private.")
    parent = os.getppid()
    record = {"id": row["id"], "unit": own_unit(), "pid": parent, "start": process_start(parent)}
    path = folder / (row["id"] + ".json")
    tmp = folder / (".tmp-" + secrets.token_hex(6))
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w") as handle:
        json.dump(record, handle)
    os.replace(tmp, path)
    try:
        yield record
    finally:
        try:
            path.unlink()
        except FileNotFoundError:
            pass


def stop_rental(name):
    """Release a rental this computer's TEHarness started. Never touches other rentals."""
    path = owners_dir() / (rental_id(name) + ".json")
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(fd) as handle:
            info = os.fstat(handle.fileno())
            if info.st_uid != os.getuid() or info.st_mode & 0o077 or info.st_size > 4096:
                raise ValueError("Invalid managed owner record.")
            record = json.load(handle)
    except FileNotFoundError:
        try:
            if __package__:
                from . import tegpu_hpcc as hpcc_mod
            else:
                import tegpu_hpcc as hpcc_mod
            if hpcc_mod.has_instance(name):
                res = hpcc_mod.stop_instance(name)
                return {"ok": True, "id": name, "stopping": True, "provider": "hpcc", **res}
        except ImportError:
            pass
        raise ValueError("This rental was not started from TEHarness on this computer. "
                         "Stop it where it was started.") from None
    if not isinstance(record, dict) or record.get("id") != name:
        raise ValueError("Invalid managed owner record.")
    unit = record.get("unit")
    if isinstance(unit, str) and OWNER_UNIT.fullmatch(unit):
        subprocess.run(["systemctl", "--user", "stop", "--no-block", unit], stdin=subprocess.DEVNULL,
                       capture_output=True, timeout=20, check=True)
        return {"ok": True, "id": name, "stopping": True, "unit": unit}
    pid, start_time = record.get("pid"), record.get("start")
    if type(pid) is not int or pid <= 1 or type(start_time) is not int or process_start(pid) != start_time:
        raise ValueError("The rental process has already ended.")
    os.kill(pid, signal.SIGTERM)
    return {"ok": True, "id": name, "stopping": True}


def _presets_module():
    try:
        if __package__:
            from . import tegpu_presets as tp
        else:
            import tegpu_presets as tp
        return tp
    except ImportError:
        return None


def catalog_models(vram=None, *, ram=None, provider="nebius", gpu_label="", card_id=""):
    """Listed releases in recommended order, with fit advisory and ~7 presets for this GPU."""
    if __package__:
        from . import tegpu_rent as rental
    else:
        import tegpu_rent as rental
    tp = _presets_module()
    out = []
    for tag in rental.MODELS:
        prof = rental.MODEL_PROFILES.get(tag)
        runner = prof[4] if prof else "ollama"
        size_gb = prof[5] if prof else 0.0
        item = {
            "tag": tag,
            "label": rental.model_label(tag),
            "runner": runner,
            "disk_gib": rental.disk_size(tag),
            "download_gb": size_gb,
        }
        if vram is not None:
            issue = rental.model_issue(tag, vram)
            fit = rental.assess_fit(tag, vram, ram=ram)
            # No unauthorized hard blocks (policy/D5): fits marks recommended/safe fit; user may still override with warning.
            item["fits"] = not issue
            item["recommended"] = not issue and fit["level"] != "danger"
            item["fit_level"] = fit["level"]
            item["warnings"] = list(fit.get("reasons") or [])
            if issue:
                item["issue"] = str(issue)
            item["presets"] = rental.nebius_presets_for(
                tag, vram=vram, ram=ram, gpu_label=gpu_label, card_id=card_id, vendor=provider,
            )
        out.append(item)
    return out


def evaluate_config_payload(model, *, vram, ram=None, gpu_label="", card_id="", provider="nebius",
                            settings=None, minutes_val=None, tier="on_demand", engine=None):
    """Single-source-of-truth physics & warning evaluation for CLI/TEHarness/TUI."""
    if __package__:
        from . import tegpu_rent as rental
    else:
        import tegpu_rent as rental
    tp = _presets_module()
    cfg = rental.checked_settings(settings) if settings else dict(
        rental.default_nebius_preset_for(model, vram=vram, ram=ram)["settings"]
    )
    if tp is not None and hasattr(tp, "evaluate_config"):
        tp_s = dict(cfg, ctx=cfg["context"], per_instance_ctx=cfg["context"])
        if engine and engine != "auto":
            tp_s["inference_engine"] = engine
        ev = tp.evaluate_config(
            card_id or None,
            model,
            tp_s,
            vram_gb=float(vram) if vram is not None else None,
            ram_gb=float(ram) if ram else None,
            gpu_label=gpu_label,
            vendor=provider,
            minutes_val=minutes_val,
            tier=tier,
        )
        return {"ok": True, "schema": 2, "provider": provider, **ev}
    ev = rental.evaluate_nebius_config(
        model, cfg, vram=vram, ram=ram, gpu_label=gpu_label,
        minutes_val=minutes_val, tier=tier,
    )
    fit = ev["fit"]
    agg_tps = max(ev["solo_tps"], int(round(ev["concurrent_inst_tps"] * max(1, ev["instance_slots"]))))
    return {
        "ok": True,
        "schema": 2,
        "provider": provider,
        "card_id": card_id,
        "model": model,
        "engine": engine or ev["runner"],
        "settings": cfg,
        "memory": {
            "vram_used_gib": ev["max_vram_gib"],
            "vram_cap_gib": ev["vram_cap_gib"],
            "vram_pct": ev["vram_pct"],
            "vram_weights_gib": fit["vram_weights"],
            "vram_kv_gib": ev["kv_gib"],
            "vram_overhead_gib": fit["vram_overhead"],
            "ram_used_gib": ev["host_ram_gib"],
            "ram_cap_gib": ev["ram_cap_gib"],
            "ram_pct": ev["ram_pct"],
        },
        "speed": {
            "solo_tps": ev["solo_tps"],
            "agg_tps": agg_tps,
            "per_window_tps": ev["concurrent_inst_tps"],
            "per_agent_tps": ev["per_agent_tps"],
        },
        "quality_pct": ev["quality_pct"],
        "fit_level": fit["level"],
        "headline": ev["headline"],
        "warnings": list(fit.get("reasons") or []),
        "confirm_word": "RENT UNSAFE" if fit["level"] == "danger" else "RENT",
    }


def local_gpus_config_path() -> Path:
    custom = os.environ.get("TEGPU_LOCAL_GPUS_CONFIG", "").strip()
    if custom:
        return Path(custom).expanduser()
    primary = Path.home() / ".config" / "tegpu" / "local-gpus.json"
    return primary


def load_local_gpu_overlay() -> dict:
    """Load optional private per-machine local GPU & Colab overlay (~/.config/tegpu/local-gpus.json).

    Zero personal hostnames, IPs, accounts, or paths live in public code.
    """
    path = local_gpus_config_path()
    try:
        info = path.lstat()
    except FileNotFoundError:
        return {}
    if stat.S_ISLNK(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def detect_local_gpus() -> list[dict]:
    """Return customer local GPUs from private overlay if configured, plus generic nvidia-smi detection."""
    overlay = load_local_gpu_overlay()
    configured = overlay.get("local_gpus")
    out = []
    seen_ids = set()
    if isinstance(configured, list):
        for entry in configured:
            if isinstance(entry, dict) and entry.get("id"):
                gid = str(entry["id"])
                seen_ids.add(gid)
                out.append({
                    "id": gid,
                    "label": str(entry.get("label") or entry.get("gpu_name") or gid),
                    "gpu_name": str(entry.get("gpu_name") or entry.get("label") or gid),
                    "vram_gib": float(entry.get("vram_gib") or 0),
                    "ram_gib": float(entry.get("ram_gib") or 0),
                    "slot": entry.get("slot", 0),
                    "port": entry.get("port"),
                    "endpoint_url": entry.get("endpoint_url"),
                    "source": "overlay",
                })
    nvsmi = shutil.which("nvidia-smi")
    if nvsmi:
        try:
            res = subprocess.run(
                [nvsmi, "--query-gpu=index,name,memory.total", "--format=csv,noheader,nounits"],
                stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=4,
            )
            if res.returncode == 0:
                for line in (res.stdout or "").splitlines():
                    parts = [p.strip() for p in line.split(",")]
                    if len(parts) >= 3 and parts[0].isdigit():
                        gid = f"local-{parts[0]}"
                        if gid in seen_ids:
                            continue
                        try:
                            vram_gib = round(float(parts[2]) / 1024.0, 2)
                        except ValueError:
                            vram_gib = 0.0
                        out.append({
                            "id": gid,
                            "label": parts[1],
                            "gpu_name": parts[1],
                            "vram_gib": vram_gib,
                            "ram_gib": 0.0,
                            "slot": int(parts[0]),
                            "source": "nvidia-smi",
                        })
        except (OSError, subprocess.SubprocessError):
            pass
    return out


def _hpcc_snapshot_summary() -> dict:
    try:
        if __package__:
            from . import tegpu_hpcc as hpcc_mod
        else:
            import tegpu_hpcc as hpcc_mod
        cfg = hpcc_mod.load_config(required=False)
        return {"configured": bool(cfg), "cluster": (cfg or {}).get("cluster_name") if cfg else None}
    except Exception:
        return {"configured": False}


def unified_snapshot() -> dict:
    """Unified customer GPU inventory shared across Terminal, TESolo, and TEHarness."""
    overlay = load_local_gpu_overlay()
    colab_cfg = overlay.get("colab") if isinstance(overlay.get("colab"), dict) else {}
    local_recs = [dict(with_holders(r), remaining_seconds=remaining(r)) for r in records()]
    hub_recs = []
    host = None
    try:
        host = hub_host()
        if host:
            hub_recs = hub_list()
    except ValueError:
        hub_recs = []
    merged_by_id = {r["id"]: r for r in local_recs}
    for hr in hub_recs:
        if isinstance(hr, dict) and hr.get("id") and hr["id"] not in merged_by_id:
            merged_by_id[hr["id"]] = hr
    if __package__:
        from . import tegpu_vast as vast
    else:
        import tegpu_vast as vast
    nebius_bin = shutil.which("nebius") or (
        str(Path.home() / ".local/bin/nebius")
        if (Path.home() / ".local/bin/nebius").is_file()
        else None
    )
    return {
        "ok": True,
        "schema": 2,
        "roof_label": "ToolsEnabled GPU Rentals",
        "local_gpus": detect_local_gpus(),
        "colab": {"configured": bool(colab_cfg.get("enabled"))},
        "hpcc": _hpcc_snapshot_summary(),
        "rentals": {
            "vendors": {
                "nebius": {"label": "Nebius", "configured": bool(nebius_bin)},
                "vast": {"label": "Vast.ai", "secure_cloud_only": True, "configured": vast.configured()},
            },
            "hub_ssh_host": bool(host),
            "active": list(merged_by_id.values()),
        },
    }


def open_workspace(data, headless=False):
    """Open the new lead while the rental parent retains its independent auto-stop."""
    row = validate(data)
    args = join_args(row)
    deadline = time.monotonic() + row["expires"] - time.time()
    host = hub_host()
    with ExitStack() as stack:
        if host:
            link = stack.enter_context(relay(host, row))
        else:
            stack.enter_context(register(row))
            link = None
        if headless:
            stack.enter_context(owner_record(row))
        left = time_left(row, deadline)
        if not left:
            raise ValueError("The rental has expired.")
        joined = manager(*args, timeout=min(55, left))
        lead = joined.get("leadId")
        if (joined.get("managedId") != row["id"] or not isinstance(lead, str)
                or not re.fullmatch(r"lead-[0-9a-f]{6}", lead)):
            raise ValueError("TEHarness reported an unexpected managed lead.")
        return watch_workspace(row, lead, link, deadline, stack.close, host, headless)


def solo_client(row, endpoint):
    if __package__:
        from . import tegpu_nebius as cloud
    else:
        import tegpu_nebius as cloud
    settings = {key: row[key] for key in SETTINGS if key in row}
    if settings and len(settings) != len(SETTINGS):
        raise ValueError("Incomplete TESolo rental settings. Reopen the setup in Instance Manager.")
    if settings:
        settings.update({key: row[key] for key in INT_FINETUNE if key in row})
    command, env = cloud.solo_command(endpoint, row["model"], tools=row.get("tools", True),
                                      **({"settings": settings} if settings else {}))
    return command, env


def has_harness():
    try:
        harness()
        return True
    except ValueError:
        return False


def hold_after_solo(row, host, deadline, leads):
    """Keep the rental for TEHarness leads or other TESolo windows still using it."""
    failures = 0
    last_count = None
    while (left := time_left(row, deadline)) > 0:
        try:
            attached = current_holders(row, host, min(STATUS_TIMEOUT, left), leads=leads)
        except (OSError, ValueError):
            failures += 1
            if failures >= STATUS_ATTEMPTS:
                print("Holder status remains unavailable. Releasing this GPU.", file=sys.stderr, flush=True)
                return
            time.sleep(min(1, time_left(row, deadline)))
            continue
        failures = 0
        if not attached:
            return
        if last_count != len(attached):
            last_count = len(attached)
            print(f"  Shared GPU · {last_count} attached · {summary(row)}\n"
                  "  Billing continues until the last lead or window disconnects or time runs out.\n"
                  "  Press Ctrl+C here to release this GPU now.", flush=True)
        time.sleep(min(STATUS_INTERVAL, time_left(row, deadline)))


def open_solo(data):
    """Open TESolo and publish the rental on the hub so TEHarness can join it."""
    row = validate(data)
    command, env = solo_client(row, row["endpoint_url"])
    deadline = time.monotonic() + row["expires"] - time.time()
    host = None
    link = None
    shared = False
    leads = False
    with ExitStack() as stack:
        holder = stack.enter_context(ExitStack())
        try:
            host = hub_host()
            if host:
                link = stack.enter_context(relay(host, row, hold_solo=True))
            else:
                # Local registration confirms the model itself.
                stack.enter_context(register(row))
                holder.enter_context(hold(row["id"]))
            shared = True
            leads = has_harness()
        except (OSError, ValueError) as exc:
            print(f"  Not shared with TEHarness: {exc}", file=sys.stderr, flush=True)
        if (host or not shared) and not model_ready(row):
            raise ValueError("The tunnel does not report the selected model.")
        ui = subprocess.Popen(command, env=env)
        try:
            while ui.poll() is None and time_left(row, deadline) > 0:
                time.sleep(min(.25, time_left(row, deadline)))
        finally:
            stop(ui)
        code = ui.returncode or 0
        if code in (130, -signal.SIGINT) or not shared:
            return code
        if link is not None:
            if link.poll() is not None:
                return code
            try:
                link.stdin.write(b'{"release_solo":true}\n')
                link.stdin.flush()
            except OSError:
                return code
        else:
            holder.close()
        time.sleep(.5)
        hold_after_solo(row, host, deadline, leads)
        return code


def join_solo(name):
    """Join a running hub rental from TESolo. The window holds the rental until it closes."""
    host = hub_host()
    with ExitStack() as stack:
        if host:
            status = hub_read(host, ["status", rental_id(name)], 25).get("instance")
            row = validate(status)
            port = int(row["endpoint_url"].split(":")[-1].split("/")[0])
            for _ in range(3):
                local = 20000 + secrets.randbelow(42000)
                argv = ["ssh", *SSH_OPTIONS, "-o", "ExitOnForwardFailure=yes",
                        "-L", f"127.0.0.1:{local}:127.0.0.1:{port}", host,
                        REMOTE_MANAGER + "hold " + row["id"]]
                process = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                           stderr=subprocess.DEVNULL)
                stack.callback(stop, process)
                ready = select.select([process.stdout], [], [], 20)[0]
                line = process.stdout.readline(4096) if ready else b""
                try:
                    reply = json.loads(line)
                except ValueError:
                    reply = None
                if isinstance(reply, dict) and reply.get("ok") is True:
                    break
                stop(process)
            else:
                raise ValueError("TESolo could not reach this GPU through the configured private hub.")
            endpoint = f"http://127.0.0.1:{local}/v1"
            row = dict(row, endpoint_url=endpoint)
        else:
            row = active(rental_id(name))
            if not row:
                raise ValueError("No active managed GPU has this ID.")
            stack.enter_context(hold(row["id"]))
            endpoint = row["endpoint_url"]
            process = None
        if not model_ready(row):
            raise ValueError("The tunnel does not report the selected model.")
        command, env = solo_client(row, endpoint)
        ui = subprocess.Popen(command, env=env)
        deadline = time.monotonic() + row["expires"] - time.time()
        try:
            while ui.poll() is None and time_left(row, deadline) > 0:
                if process is not None and process.poll() is not None:
                    print("The connection to this GPU ended.", file=sys.stderr, flush=True)
                    break
                time.sleep(min(.25, time_left(row, deadline)))
        finally:
            stop(ui)
        return ui.returncode or 0


def hub_list():
    return hub_read(hub_host(), ["list"], 25).get("instances") or []


def start(endpoint, name, *, rental_id, gpu, expires, tools=True, rate=None, slots=None,
          instance_slots=None, timeout=None, idle_timeout=None, output_limit=None, context=None,
          kv_pool=None, kv_type=None, ram_kv_cache_gib=None, engram=None, subagents=None, depth=None,
          spawn_depth=None, parent_comp=None, child_comp=None, provider=None, region=None,
          preset_id=None, custom_modified=None, tier=None, vram_gb=None, secure_cloud=None,
          engine=None, open="harness"):
    settings = dict(
        rate=rate, slots=slots, instance_slots=instance_slots, timeout=timeout,
        idle_timeout=idle_timeout, output_limit=output_limit, context=context,
        kv_pool=kv_pool, kv_type=kv_type, ram_kv_cache_gib=ram_kv_cache_gib, engram=engram, subagents=subagents,
        depth=depth, spawn_depth=spawn_depth, parent_comp=parent_comp, child_comp=child_comp,
        provider=provider, region=region, preset_id=preset_id, custom_modified=custom_modified,
        tier=tier, vram_gb=vram_gb, secure_cloud=secure_cloud, engine=engine,
    )
    row = validate(dict(id=rental_id, endpoint_url=endpoint, gpu_id=gpu, model=name,
                        expires=expires, tools=tools, **{k: v for k, v in settings.items() if v is not None}))
    return subprocess.Popen([
        sys.executable, "-I", "-B", str(Path(__file__).resolve()), "workspace",
        "--open", open, "--route", json.dumps(row, separators=(",", ":")),
    ])


def _rental_pins():
    if __package__:
        from . import tegpu_rent
    else:
        import tegpu_rent
    return tegpu_rent.PINS


def main(argv):
    parser = argparse.ArgumentParser(prog="te-instance-manager managed")
    sub = parser.add_subparsers(dest="action", required=True)
    for op in ("list", "status"):
        part = sub.add_parser(op)
        if op == "status":
            part.add_argument("id", type=rental_id)
        part.add_argument("--json", action="store_true")
    sub.add_parser("receive", help="Accept a private registration on standard input")
    check = sub.add_parser("check", help="Check the destination before requesting a GPU")
    check.add_argument("--open", choices=("solo","harness"), required=True)
    check.add_argument("--rental-settings", action="store_true",
                       help="Require a client that supports custom rental settings")
    check.add_argument("--json", action="store_true")
    workspace = sub.add_parser("workspace", help="Open a verified rental tunnel")
    workspace.add_argument("--open", choices=("solo", "harness", "hub"), default="harness")
    workspace.add_argument("--route", required=True)
    sub.add_parser("hold", help="Hold a running rental for a TESolo window (hub side)").add_argument("id", type=rental_id)
    join = sub.add_parser("join", help="Open TESolo on a running rental from the TEHarness hub")
    join.add_argument("id", type=rental_id)
    join.add_argument("--open", choices=("solo",), default="solo")
    sub.add_parser("hub-list", help="List running rentals on the TEHarness hub").add_argument("--json", action="store_true")
    stop_cmd = sub.add_parser("stop", help="Release a rental this computer's TEHarness started")
    stop_cmd.add_argument("id", type=rental_id)
    stop_cmd.add_argument("--json", action="store_true")
    models = sub.add_parser("models", help="List rental models in recommended order")
    models.add_argument("--vram", type=int)
    models.add_argument("--ram", type=int)
    models.add_argument("--provider", choices=("nebius", "vast", "local", "colab", "hpcc"), default="nebius")
    models.add_argument("--gpu-label", default="")
    models.add_argument("--card-id", default="")
    models.add_argument("--json", action="store_true")
    ev_cmd = sub.add_parser("evaluate", help="Evaluate memory, speed and warnings for a model + GPU")
    ev_cmd.add_argument("--gpu-vram", type=float, default=None)
    ev_cmd.add_argument("--gpu-ram", type=float)
    ev_cmd.add_argument("--gpu-label", default="")
    ev_cmd.add_argument("--card-id", default="")
    ev_cmd.add_argument("--provider", choices=("nebius", "vast", "local", "colab", "hpcc"), default="nebius")
    ev_cmd.add_argument("--model", required=True)
    ev_cmd.add_argument("--engine", choices=ENGINES)
    ev_cmd.add_argument("--tier", choices=("on_demand", "preemptible"), default="on_demand")
    ev_cmd.add_argument("--minutes", type=int)
    if __package__:
        from . import tegpu_rent as _rental_cli
    else:
        import tegpu_rent as _rental_cli
    _rental_cli.add_settings(ev_cmd)
    ev_cmd.add_argument("--json", action="store_true")
    snap_cmd = sub.add_parser("snapshot", help="Show unified customer GPU and active rentals snapshot")
    snap_cmd.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)
    if args.action == "check":
        if __package__:
            from . import tegpu_nebius as cloud
        else:
            import tegpu_nebius as cloud
        if args.action == "check":
            if args.open == "solo" and args.rental_settings:
                cloud.solo_binary(check=True, settings=True)
            else:
                cloud.rental_client(args.open)
            print(json.dumps(dict(ok=True, open=args.open)) if args.json else "Ready to open " + args.open)
            return 0
    if args.action in ("workspace", "join"):
        def interrupt(*_):
            raise KeyboardInterrupt()
        signal.signal(signal.SIGHUP, interrupt)
        signal.signal(signal.SIGTERM, interrupt)
        try:
            if args.action == "join":
                return join_solo(args.id)
            if args.open == "solo":
                return open_solo(json.loads(args.route))
            return open_workspace(json.loads(args.route), headless=args.open == "hub")
        except KeyboardInterrupt:
            return 130
    if args.action == "receive":
        return receive()
    if args.action == "hold":
        return hold_remote(args.id)
    if args.action == "stop":
        result = stop_rental(args.id)
        print(json.dumps(result) if args.json else "Releasing " + args.id)
        return 0
    if args.action == "models":
        items = catalog_models(
            args.vram, ram=args.ram, provider=args.provider,
            gpu_label=args.gpu_label, card_id=args.card_id,
        )
        if args.json:
            print(json.dumps({"ok": True, "schema": 2, "provider": args.provider, "models": items}))
        else:
            for item in items:
                note = "" if item.get("fits", True) else "   (tight/warning)"
                print(item["tag"] + "   " + item["label"] + note)
        return 0
    if args.action == "evaluate":
        if args.gpu_vram is None and not args.card_id:
            raise ValueError("Specify --gpu-vram or --card-id to evaluate a configuration.")
        settings = _rental_cli.runtime_settings(args) if _rental_cli.has_settings(args) else None
        payload = evaluate_config_payload(
            _rental_cli.model_tag(args.model) if args.model in _rental_cli.MODELS else args.model,
            vram=args.gpu_vram, ram=args.gpu_ram, gpu_label=args.gpu_label,
            card_id=args.card_id, provider=args.provider, settings=settings,
            minutes_val=args.minutes, tier=args.tier, engine=args.engine,
        )
        if args.json:
            print(json.dumps(payload))
        else:
            print(f"{payload['model']}  ·  {payload['headline']}")
            for w in payload.get("warnings") or ():
                print("  !", w)
        return 0
    if args.action == "snapshot":
        snap = unified_snapshot()
        if args.json:
            print(json.dumps(snap, indent=2))
        else:
            print(f"ToolsEnabled Instance Manager · {len(snap['local_gpus'])} local GPU(s) · {len(snap['rentals']['active'])} active rental(s)")
        return 0
    if args.action == "hub-list":
        items = hub_list()
        if args.json:
            print(json.dumps({"ok": True, "instances": items}))
        else:
            if not items:
                print("No running ToolsEnabled GPUs on the TEHarness hub.")
            for row in items:
                print(f"{row.get('id')}   {row.get('gpu_id')}   {row.get('model')}   "
                      f"{row.get('solo_windows', 0)} TESolo windows")
        return 0
    if args.action == "status":
        record = active(args.id)
        if not record:
            raise ValueError("No active managed GPU has this ID.")
        result = {"ok": True, "instance": with_holders(record)}
    else:
        result = {"ok": True, "instances": [with_holders(row) for row in records()]}
    if args.json:
        for row in result.get("instances", [result.get("instance")]):
            row["remaining_seconds"] = remaining(row)
        print(json.dumps(result))
    else:
        items = result.get("instances", [result.get("instance")])
        if sys.stdout.isatty() and "NO_COLOR" not in os.environ:
            try:
                if __package__:
                    from . import tegpu_terminal as term
                else:
                    import tegpu_terminal as term
                if __package__:
                    from . import tegpu_nebius as cloud
                else:
                    import tegpu_nebius as cloud
                cols = term.size().columns
                ui = term.Surface(max(12, min(110, cols - 2)), term.preference(cloud.picker_home()))
                p = ui.paint
                ui.heading("Managed GPUs", f"{len(items)} active" if items else "Idle")
                if not items:
                    ui.row(p("No managed GPUs. Run instance-manager harness rent to add one.", "dim"))
                for row in items:
                    cap = "   Chat only" if row.get("tools") is False else ""
                    dot = ui.quorum(1, 1, tone="good", shade="raised")
                    ui.pair(
                        dot + " " + p(f"{row['id']}   {row['gpu_id']}", "ink", True) + p(f"   {row['model']}{cap}", "teal"),
                        p(row["endpoint_url"], "blue", True),
                        "raised",
                        "good",
                    )
                    ui.notice(summary(row), "body", 2)
                print("\n".join(" " + ln for ln in ui.lines))
                return 0
            except Exception:
                pass
        if not items:
            print("No managed GPUs. Run instance-manager harness rent to add one.")
        for row in items:
            cap = "   Chat only" if row.get("tools") is False else ""
            print(f"{row['id']}   {row['gpu_id']}   {row['model']}   {row['endpoint_url']}{cap}")
            print("  " + summary(row))
    return 0


if __name__ == "__main__":
    # Started with -I, Python omits this script's own release folder. The
    # TESolo route needs its sibling modules from that same private folder.
    _here = str(Path(__file__).resolve().parent)
    if _here not in sys.path:
        sys.path.insert(0, _here)
    try:
        sys.exit(main(sys.argv[1:]))
    except (EOFError, KeyboardInterrupt):
        sys.exit(130)
    except (ValueError, OSError, subprocess.SubprocessError) as exc:
        sys.exit(str(exc))
