"""Local ToolsEnabled development tools for an installed TESolo toolkit."""
from pathlib import Path
import hashlib
import os
import shutil
import sys


def specs(workspace: Path, data_dir: Path, *, node=None) -> dict[str, dict]:
    entry = data_dir / "toolkits/current/development/mcp.cjs"
    if sys.platform != "linux" or not entry.is_file():
        return {}
    local = Path.home() / ".local/bin/node"
    node = node or (str(local.resolve()) if local.is_file() and os.access(local, os.X_OK)
            else shutil.which("node", path=os.pathsep.join(x for x in os.get_exec_path() if os.path.isabs(x))))
    if not node:
        return {}
    workspace = workspace.resolve()
    storage = data_dir / "workspaces" / hashlib.sha256(os.fsencode(workspace)).hexdigest()[:24] / "development"
    return {"development": {"command": str(node), "args": [str(entry.resolve()), str(workspace), str(storage.absolute())],
                            "env": {}}}
