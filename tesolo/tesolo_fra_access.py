"""Guard the private connected-computer toolset separately from model settings."""
from __future__ import annotations

import json
import os
from pathlib import Path
import stat
import sys
import tempfile

import tesolo_fra


def folder():
    path=Path(os.environ.get("XDG_CONFIG_HOME") or "")
    return (path if path.is_absolute() else Path.home()/".config")/"tesolo"


def _private(path,directory=False):
    try:
        st=path.lstat()
        return ((stat.S_ISDIR if directory else stat.S_ISREG)(st.st_mode)
                and st.st_uid==os.getuid() and not st.st_mode&(0o022 if directory else 0o077))
    except OSError:
        return False


def configured():
    base=folder()
    return _private(base,True) and _private(base/"fra.json")


def enabled(session=None):
    if not configured():return False
    if session is not None:
        return bool(session)
    if "TESOLO_FRA_SESSION" in os.environ:
        return os.environ["TESOLO_FRA_SESSION"].strip().lower() in ("1","on","true","enable")
    return False


def set_enabled(value):
    if not configured():
        raise ValueError("FRA has no connected-computer configuration for this account.")
    destination=folder()/"fra-access"
    if os.path.lexists(destination) and not _private(destination):
        raise ValueError("FRA access preferences need to be private.")
    with tempfile.NamedTemporaryFile(dir=folder(),prefix=".fra-access-",delete=False) as tmp:
        tmp.write(b"on\n" if value else b"off\n")
        tmp.flush()
        os.fsync(tmp.fileno())
    os.replace(tmp.name,destination)


def service(root,closed,*,enabled_flag=None):
    if not enabled(enabled_flag):return None
    return tesolo_fra.FraTools(root,closed)


def command(raw=""):
    mode=raw.strip().casefold() or "status"
    if mode not in ("status","list","on","off","enable","disable","toggle","1","0"):
        raise ValueError("Use /fra status, /fra on or /fra off.")
    session_scoped="TESOLO_FRA_SESSION" in os.environ
    active=enabled()
    if mode not in ("status","list"):
        target=(not active) if mode=="toggle" else (mode in ("on","enable","1"))
        if session_scoped:
            active=target and configured()
        else:
            if target or configured():
                set_enabled(target)
            active=target and configured()
    if not configured():
        if mode in ("off","disable","0"):
            return "FRA · Remote tools off. No computers configured in ~/.config/tesolo/fra.json."
        return "FRA · Off (default). No computers configured in ~/.config/tesolo/fra.json."
    if not active:
        return "FRA · Remote tools off (default off for standalone windows; use /fra on to enable)."
    state=tesolo_fra.status()
    flag="on" if active else "off"
    lines=[f"FRA · All computers ({flag} · active when /sandbox off)"]
    if not state.get("ok"):
        return "\n".join([*lines, state.get("error") or "Cannot reach configured computers. Local tools still work."])
    items=state.get("computers") or []
    for entry in items:
        name="".join(c for c in str(entry.get("name") or "Computer") if c.isprintable())[:80]
        cid="".join(c for c in str(entry.get("id") or entry.get("pairId") or "") if c.isprintable())[:40]
        status="".join(c for c in str(entry.get("state") or "unknown") if c.isprintable())[:32]
        tag=f" ({cid})" if cid and cid != name else ""
        lines.append(f"  {name}{tag}  ·  {status}")
    if not items:lines.append("No computers configured.")
    return "\n".join(lines)


if __name__=="__main__":
    try:print(command(sys.argv[1] if len(sys.argv)==2 else "status"))
    except (ValueError,OSError,RuntimeError):
        print("Could not open the connected-computer configuration. Use /fra status.")
        raise SystemExit(1)
