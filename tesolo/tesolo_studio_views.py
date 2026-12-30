"""Read-only Studio and Slides views backed by installed local products."""
from __future__ import annotations

import hashlib
import os
from pathlib import Path
import shutil
import stat


def _separate(a: Path, b: Path) -> bool:
    return not a.is_relative_to(b) and not b.is_relative_to(a)


def _plain(path: Path, directory: bool = False) -> bool:
    here = Path(path.anchor)
    if not path.is_absolute() or ".." in path.parts:
        return False
    try:
        for part in path.parts[1:]:
            here = here / part
            details = here.lstat()
            if here == path and not directory:
                return stat.S_ISREG(details.st_mode) and details.st_nlink == 1
            if not stat.S_ISDIR(details.st_mode):
                return False
    except OSError:
        return False
    return directory


def _release(home: Path) -> Path | None:
    if not _plain(home, True):
        return None
    current = home / "current"
    # This is the only permitted kit link. Inspect its path before following.
    if current.is_symlink():
        selected = Path(os.path.abspath(home / os.readlink(current)))
    else:
        selected = current
    if selected != home and selected.is_relative_to(home) and _plain(selected, True):
        return selected
    return None


_SITE = ("view-content.js", "web-import.js", "web-model.js", "web-publisher.js", "options.js",
         "sanitize.js", "state-lease.js", "patterns.js", "caseless-search.js", "css-rules.js",
         "case-fold.json", "html-entities.json", "html-legacy-entities.json", "preview-limits.js")
_SLIDES = ("view-projection.js", "deck-choices.js", "terminal-text.js", "quality.js")


def specs(workspace: Path, data_dir: Path, *, prepare=None, node=None) -> dict[str, dict]:
    """Resolve only the installer-selected release. No workspace or state writes."""
    try:
        workspace, data_dir = (Path(p).absolute() for p in (workspace, data_dir))
        if not _plain(workspace, True) or not _separate(workspace, data_dir):
            return {}
        if prepare is None:
            base = _release(data_dir / "toolkits")
        else:
            base = Path(prepare).absolute()
        if not base or not _plain(base, True):
            return {}
        start = base / "studio-views/mcp.cjs"
        if not _separate(base, workspace) or not _plain(start):
            return {}
        products = (
            ("site_studio", "site-studio/src", _SITE),
            ("slides", "slides/src/lib", _SLIDES),
        )
        active = [name for name, folder, files in products
                  if all(_plain(base / folder / file) for file in files)]
        if not active:
            return {}
        if node is None:
            local = Path.home() / ".local/bin/node"
            node = local if local.is_file() and os.access(local, os.X_OK) else shutil.which(
                "node", path=os.pathsep.join(x for x in os.get_exec_path() if os.path.isabs(x)))
        if not node or not Path(node).is_absolute():
            return {}
        binary = Path(node).resolve(strict=True)
        if not binary.is_file() or not os.access(binary, os.X_OK) or binary.is_relative_to(workspace):
            return {}
        key = hashlib.sha256(os.fsencode(workspace)).hexdigest()[:24]
        studio = data_dir / "workspaces" / key / "studio"
        if not _separate(base, studio):
            return {}
        return {"studioviews": dict(command=str(binary), args=[str(start), str(workspace), str(studio), *active], env={})}
    except (OSError, RuntimeError, ValueError):
        return {}
