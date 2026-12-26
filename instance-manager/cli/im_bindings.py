"""Read TESolo / Instance Manager window bindings consistently for routing, capacity and release."""

try:
    import fcntl
except ImportError:
    fcntl = None  # type: ignore[assignment]
import hashlib
import json
import os
import re
import tempfile
from pathlib import Path


class BindingChanged(Exception):
    pass


def binding_revision(paths) -> dict:
    """Capture replaced files even when timestamps and route values happen to match."""
    revision = {}
    for path in paths:
        try:
            stat = path.stat(follow_symlinks=False)
            revision[path] = (stat.st_dev, stat.st_ino, stat.st_mtime_ns, stat.st_ctime_ns, stat.st_size)
        except FileNotFoundError:
            revision[path] = None
    return revision


def write_binding_records(folder: Path, records: dict, expected: dict | None) -> None:
    """Publish a checked group of changes. None restores a previously absent alias."""
    if not records:
        return
    folder_fd = os.open(folder, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0)) if (fcntl is not None and hasattr(os, 'O_DIRECTORY')) else None
    try:
        with tempfile.TemporaryDirectory(dir=folder, prefix=".binding-") as work:
            staged = {}
            for path, record in records.items():
                if record is None:
                    if expected is None or not expected.get(path):
                        raise BindingChanged()
                    staged[path] = None
                    continue
                tmp = Path(work) / path.name
                with tmp.open("xb") as dst:
                    os.fchmod(dst.fileno(),0o600)
                    dst.write((json.dumps(record, indent=2) + "\n").encode())
                    dst.flush()
                    os.fsync(dst.fileno())
                staged[path] = tmp
            if fcntl is not None and folder_fd is not None:
                fcntl.flock(folder_fd, fcntl.LOCK_EX)
            if expected is not None and binding_revision(staged) != expected:
                raise BindingChanged()
            backups = {}
            for path in staged:
                previous = Path(work) / (path.name + ".previous")
                try:
                    os.link(path, previous, follow_symlinks=False)
                except FileNotFoundError:
                    continue
                backups[path] = previous
            written = []
            try:
                for path, tmp in staged.items():
                    if tmp is None:
                        path.unlink()
                    else:
                        tmp.replace(path)
                    written.append(path)
                if folder_fd is not None:
                    os.fsync(folder_fd)
            except BaseException:
                for path in reversed(written):
                    if path in backups:
                        os.replace(backups[path], path)
                    else:
                        os.replace(path, staged[path])
                if folder_fd is not None:
                    os.fsync(folder_fd)
                raise
    finally:
        if folder_fd is not None:
            os.close(folder_fd)


def launch_process_start(pid):
    """Read process start ticks so a reused PID cannot inherit a launch."""
    try:
        stat = Path(f"/proc/{int(pid)}/stat").read_text().rsplit(")", 1)[1].split()
        return None if stat[0] in ("Z", "X") else int(stat[19])
    except (OSError, ValueError, TypeError, IndexError):
        return None


def launch_pid_matches(marker):
    try:
        pid = int(marker.get("pid") or 0)
        current = launch_process_start(pid)
        if pid <= 1 or current is None:
            return False
        if marker.get("pid_start") is not None:
            return current == int(marker["pid_start"])
        args = Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0")
        return any(item.endswith(b"colab_manager.py") for item in args)
    except (OSError, TypeError, ValueError, AttributeError):
        return False


def launch_snapshot(record):
    """Identify the observed allocation, including legacy records and an empty slot."""
    if record is None:
        return "empty"
    fields = ("allocation_id", "launch_id", "session_name", "profile", "target", "started_at",
              "allocated_only", "gpu_live", "release_requested", "colab_vm_endpoint", "attached_windows")
    data = json.dumps([record.get(key) for key in fields], sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(data.encode()).hexdigest()


def _identity(path, rec):
    token = str(rec.get("window_token") or "").strip()
    if not token and path.stem.startswith("win-"):
        token = path.stem[4:]
    token = re.sub(r"[^A-Za-z0-9._-]", "_", token)[:80].strip(".")
    pid = str(rec.get("window_pid") or "").strip()
    return (token, pid) if token and pid.isdigit() and int(pid) > 1 else None


def window_records(folder: Path, *, keep_aliases=False):
    """Return (path, data, historical) for one profile, including launch stamps.

    New, branch and resume can leave several session files for one terminal.
    Only a matching physical PID *and* token make a window file authoritative.
    Unknown, gateway-only and older untagged windows keep their own records.
    Read both aliases under the writer's directory lock.
    """
    rows = []
    if not folder.is_dir():
        return []
    fd = None
    if fcntl is not None and hasattr(os, 'O_DIRECTORY'):
        try:
            fd = os.open(folder, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0))
        except FileNotFoundError:
            return []
    try:
        if fcntl is not None and fd is not None:
            fcntl.flock(fd, fcntl.LOCK_SH)
        for path in sorted(folder.glob("*.json")):
            try:
                with path.open(encoding="utf-8") as handle:
                    data = json.load(handle)
                    stamp = os.fstat(handle.fileno()).st_mtime_ns
            except (OSError, ValueError, RecursionError):
                continue
            if isinstance(data, dict):
                rows.append((path, data, _identity(path, data), (str(data.get("updated_at") or ""), stamp)))
    finally:
        if fd is not None:
            os.close(fd)

    primary = {}
    for path, data, key, stamp in rows:
        if key and path.stem == "win-" + key[0] and (
                str(data.get("slot")) in ("0", "1", "2") or data.get("base_url") or data.get("slot_released")):
            primary[key] = (path, str(data.get("session_id") or "").strip(), stamp)
    # A later edit to a past chat (such as a preset sync) never makes it
    # current. The two aliases of the current chat use the newest write.
    for path, data, key, stamp in rows:
        if key in primary:
            preferred, sid, at = primary[key]
            if sid and path.stem == sid and stamp > at:
                primary[key] = (path, sid, stamp)
    def superseded(path, key):
        if key not in primary:
            return False
        winner, sid, _ = primary[key]
        if keep_aliases and path.stem in ("win-" + key[0], sid):
            return False
        return winner != path

    return [(path, data, superseded(path, key)) for path, data, key, _ in rows]


def current_records(root: Path):
    """Include pending launches without reviving the old route of a past chat."""
    result = []
    for folder in sorted(root.glob("*/window-instances")):
        for path, rec, historical in window_records(folder):
            if historical:
                if str(rec.get("launching_slot")) not in ("1", "2"):
                    continue
                rec = dict(rec, slot_released=True)
            result.append((path, rec))
    return result
