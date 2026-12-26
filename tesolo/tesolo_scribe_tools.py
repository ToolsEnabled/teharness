"""Find the optional installed Scribe kit. Compatible with a stdlib zipapp."""
from pathlib import Path
import hashlib
import os
import sys


def specs(workspace: Path, data_dir: Path) -> dict[str, dict]:
    if os.name != "posix" or not hasattr(os, "O_NOFOLLOW") or not hasattr(os, "O_DIRECTORY"):
        return {}
    entry = data_dir / "toolkits/current/scribe/mcp.py"
    if not entry.is_file():
        return {}
    entry = entry.resolve()
    workspace = workspace.resolve()
    storage = data_dir / "workspaces" / hashlib.sha256(os.fsencode(workspace)).hexdigest()[:24] / "scribe"
    interpreter = Path(sys.executable).resolve()
    # The Linux dependency bundle is built for the system Python. On other
    # platforms a supported local interpreter can still serve the text tools.
    if sys.platform.startswith("linux") and (entry.parent / "vendor/lxml").is_dir() and Path("/usr/bin/python3").is_file():
        interpreter = Path("/usr/bin/python3")
    return {"scribe": {"command": str(interpreter),
                       "args": ["-I", "-B", str(entry), str(workspace), str(storage.absolute())],
                       "env": {}}}
