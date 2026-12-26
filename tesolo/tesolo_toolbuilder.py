"""Shared ToolBuilder catalog and custom-toolset storage for TESolo & TEHarness (SPEC v1).

Reads the bundled D165-clean ToolsEnabled 1.0.50 + ToolsEngine/TESolo catalog
(`toolbuilder-catalog.v1.json`) and manages named custom toolsets in the shared
`~/.config/toolsenabled/toolsets/` store (with compatibility fallback read of
`~/.config/tesolo/toolsets/` without touching legacy `mcpServers` connector files).
"""
from __future__ import annotations

from dataclasses import dataclass
from functools import lru_cache
import json
import os
from pathlib import Path
import re
import stat
import time


CATALOG_FILENAME = "toolbuilder-catalog.v1.json"
NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,39}\Z")
BUILTINS = ("default", "minimal", "on", "full", "off")
BASES = ("default", "minimal", "on", "full", "empty")
RESERVED_NAMES = frozenset({
    "default", "off", "minimal", "on", "full", "list", "set-default",
    "status", "default-toolset", "empty", "help", "reset",
})
MAX_TOOLSET_BYTES = 256 * 1024
MAX_TOOL_LIST = 1000
MAX_DESCRIPTION = 240


def _xdg_config() -> Path:
    raw = os.environ.get("XDG_CONFIG_HOME") or ""
    p = Path(raw)
    return p if p.is_absolute() else Path.home() / ".config"


def primary_dir() -> Path:
    return _xdg_config() / "toolsenabled" / "toolsets"


def compat_dir() -> Path:
    return _xdg_config() / "tesolo" / "toolsets"


def default_pointer_path() -> Path:
    return primary_dir() / "default-toolset.json"


def _is_safe_dir(folder: Path, workspace: Path | None = None) -> bool:
    try:
        st = folder.lstat()
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or (st.st_mode & 0o022):
            return False
        if workspace is not None:
            ws = Path(workspace).resolve()
            if folder.resolve().is_relative_to(ws):
                return False
        return True
    except OSError:
        return False


def _is_safe_file(path: Path) -> bool:
    try:
        st = path.lstat()
        return (
            stat.S_ISREG(st.st_mode)
            and st.st_uid == os.getuid()
            and not (st.st_mode & 0o022)
            and st.st_size <= MAX_TOOLSET_BYTES
        )
    except OSError:
        return False


def _ensure_private_dir(folder: Path, workspace: Path | None = None) -> Path:
    if workspace is not None:
        ws = Path(workspace).resolve()
        try:
            if folder.resolve().is_relative_to(ws):
                raise ValueError("Toolset storage cannot live inside the active workspace.")
        except OSError:
            pass
    folder.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if not folder.exists():
        folder.mkdir(mode=0o700, exist_ok=True)
        try:
            os.chmod(folder, 0o700)
        except OSError:
            pass
    if not _is_safe_dir(folder, workspace=workspace):
        raise ValueError("Toolset directory must be a private owner-only folder.")
    return folder


def _read_json_safe(path: Path) -> dict | None:
    if not _is_safe_file(path):
        return None
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    try:
        fd = os.open(path, flags)
        with os.fdopen(fd, "rb") as fp:
            info = os.fstat(fd)
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                    or (info.st_mode & 0o022) or info.st_size > MAX_TOOLSET_BYTES):
                return None
            raw = fp.read(MAX_TOOLSET_BYTES + 1)
            if len(raw) > MAX_TOOLSET_BYTES:
                return None
            obj = json.loads(raw.decode("utf-8"))
            return obj if isinstance(obj, dict) else None
    except (OSError, ValueError, UnicodeError):
        return None


def _write_json_atomic(path: Path, payload: dict, workspace: Path | None = None) -> None:
    folder = _ensure_private_dir(path.parent, workspace=workspace)
    if path.is_symlink():
        raise ValueError("Refusing to write through a symbolic link.")
    tmp = folder / f".{path.stem}.{os.getpid()}.{time.time_ns()}.tmp"
    encoded = (json.dumps(payload, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
    if len(encoded) > MAX_TOOLSET_BYTES:
        raise ValueError("Toolset file exceeds maximum allowed size.")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
    try:
        with os.fdopen(fd, "wb") as fp:
            fp.write(encoded)
            fp.flush()
            os.fsync(fp.fileno())
        os.replace(tmp, path)
    finally:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass


def normalize_name(raw: str) -> str:
    if not isinstance(raw, str):
        raise ValueError("Choose a toolset name.")
    return raw.strip().lower()


def validate_custom_name(raw: str) -> str:
    if not isinstance(raw, str):
        raise ValueError("Choose a toolset name.")
    name = raw.strip()
    if not name or not NAME_RE.fullmatch(name):
        raise ValueError("Use 1-40 lowercase letters, digits, hyphens or underscores starting with a letter or digit.")
    if name in RESERVED_NAMES:
        raise ValueError(f"'{name}' is a reserved toolset name. Choose another name.")
    return name


def _catalog_path() -> Path:
    here = Path(__file__).resolve().with_name(CATALOG_FILENAME)
    if here.is_file():
        return here
    # Fallback for tests or zipapp layouts
    alt = Path(__file__).resolve().parent / CATALOG_FILENAME
    return alt


@lru_cache(maxsize=1)
def load_catalog() -> dict:
    path = _catalog_path()
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or not isinstance(data.get("tools"), list):
        raise ValueError("Invalid ToolBuilder catalog.")
    return data


def legacy_map(catalog: dict | None = None) -> dict[str, str]:
    cat = catalog or load_catalog()
    mapping: dict[str, str] = {}
    for entry in cat.get("tools", ()):
        cid = entry.get("id")
        if not isinstance(cid, str) or not cid:
            continue
        mapping[cid] = cid
        for alias in entry.get("legacyIds") or ():
            if isinstance(alias, str) and alias and alias not in mapping:
                mapping[alias] = cid
    return mapping


def _normalize_tool_ids(items, lmap: dict[str, str]) -> list[str]:
    if items is None:
        return []
    if not isinstance(items, (list, tuple, set)):
        raise ValueError("Tool lists must be arrays of tool IDs.")
    out: set[str] = set()
    for raw in items:
        if not isinstance(raw, str):
            continue
        cleaned = raw.strip()
        if not cleaned or len(cleaned) > 128 or "\0" in cleaned:
            continue
        out.add(lmap.get(cleaned, cleaned))
        if len(out) > MAX_TOOL_LIST:
            raise ValueError(f"Too many tool entries (max {MAX_TOOL_LIST}).")
    return sorted(out)


def is_toolbuilder_doc(doc: dict | None) -> bool:
    if not isinstance(doc, dict):
        return False
    if doc.get("schemaVersion") != 1:
        return False
    if "mcpServers" in doc and "base" not in doc:
        return False
    if doc.get("base") not in BASES:
        return False
    if not isinstance(doc.get("enabledTools", []), list):
        return False
    if not isinstance(doc.get("disabledTools", []), list):
        return False
    return True


def _parse_toolset_doc(doc: dict, expected_name: str, lmap: dict[str, str]) -> dict | None:
    if not is_toolbuilder_doc(doc):
        return None
    name = doc.get("name")
    if name != expected_name or not isinstance(name, str) or not NAME_RE.fullmatch(name) or name in RESERVED_NAMES:
        return None
    disabled = _normalize_tool_ids(doc.get("disabledTools", []), lmap)
    disabled_set = set(disabled)
    enabled = [t for t in _normalize_tool_ids(doc.get("enabledTools", []), lmap) if t not in disabled_set]
    desc = " ".join(str(doc.get("description") or "").split())[:MAX_DESCRIPTION]
    updated = str(doc.get("updatedAt") or "")
    return {
        "schemaVersion": 1,
        "name": name,
        "description": desc,
        "base": doc["base"],
        "enabledTools": enabled,
        "disabledTools": disabled,
        "updatedAt": updated,
    }


def list_toolsets(*, workspace: Path | None = None, catalog: dict | None = None) -> list[dict]:
    lmap = legacy_map(catalog)
    found: dict[str, dict] = {}
    for folder in (primary_dir(), compat_dir()):
        if not _is_safe_dir(folder, workspace=workspace):
            continue
        try:
            entries = sorted(folder.glob("*.json"))
        except OSError:
            continue
        for file in entries:
            stem = file.stem
            if stem in found or stem in RESERVED_NAMES or not NAME_RE.fullmatch(stem):
                continue
            doc = _read_json_safe(file)
            parsed = _parse_toolset_doc(doc, stem, lmap) if doc is not None else None
            if parsed is not None:
                found[stem] = parsed
    return [found[k] for k in sorted(found)]


def load_toolset(name: str, *, workspace: Path | None = None, catalog: dict | None = None) -> dict | None:
    clean = normalize_name(name)
    if clean in RESERVED_NAMES or not NAME_RE.fullmatch(clean):
        return None
    lmap = legacy_map(catalog)
    for folder in (primary_dir(), compat_dir()):
        if not _is_safe_dir(folder, workspace=workspace):
            continue
        candidate = folder / f"{clean}.json"
        doc = _read_json_safe(candidate)
        if doc is None:
            continue
        parsed = _parse_toolset_doc(doc, clean, lmap)
        if parsed is not None:
            return parsed
    return None


def save_toolset(
    name: str,
    *,
    base: str = "default",
    description: str = "",
    enabled_tools=(),
    disabled_tools=(),
    workspace: Path | None = None,
    catalog: dict | None = None,
) -> dict:
    clean = validate_custom_name(name)
    base_clean = normalize_name(base)
    if base_clean not in BASES:
        raise ValueError(f"Base preset must be one of: {', '.join(BASES)}.")
    lmap = legacy_map(catalog)
    disabled = _normalize_tool_ids(list(disabled_tools), lmap)
    disabled_set = set(disabled)
    enabled = [t for t in _normalize_tool_ids(list(enabled_tools), lmap) if t not in disabled_set]
    desc = " ".join(str(description or "").split())[:MAX_DESCRIPTION]
    stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    doc = {
        "schemaVersion": 1,
        "name": clean,
        "description": desc,
        "base": base_clean,
        "enabledTools": enabled,
        "disabledTools": disabled,
        "updatedAt": stamp,
    }
    target = primary_dir() / f"{clean}.json"
    _write_json_atomic(target, doc, workspace=workspace)
    return doc


def get_default_toolset(*, workspace: Path | None = None, catalog: dict | None = None) -> str:
    folder = primary_dir()
    if not _is_safe_dir(folder, workspace=workspace):
        return "default"
    doc = _read_json_safe(default_pointer_path())
    if not isinstance(doc, dict):
        return "default"
    val = doc.get("default")
    if not isinstance(val, str):
        return "default"
    clean = normalize_name(val)
    if clean in BUILTINS:
        return clean
    if load_toolset(clean, workspace=workspace, catalog=catalog) is not None:
        return clean
    return "default"


def set_default_toolset(name: str, *, workspace: Path | None = None, catalog: dict | None = None) -> str:
    clean = normalize_name(name)
    if clean not in BUILTINS:
        if load_toolset(clean, workspace=workspace, catalog=catalog) is None:
            raise ValueError(f"Unknown toolset '{clean}'. Save it in /toolbuilder or choose a built-in preset.")
    _write_json_atomic(default_pointer_path(), {"default": clean}, workspace=workspace)
    return clean


def delete_toolset(name: str, *, workspace: Path | None = None, catalog: dict | None = None) -> tuple[bool, str]:
    clean = validate_custom_name(name)
    folder = primary_dir()
    deleted = False
    if _is_safe_dir(folder, workspace=workspace):
        target = folder / f"{clean}.json"
        if _is_safe_file(target):
            doc = _read_json_safe(target)
            if is_toolbuilder_doc(doc):
                target.unlink()
                deleted = True
    current_default = get_default_toolset(workspace=workspace, catalog=catalog)
    raw_doc = _read_json_safe(default_pointer_path())
    raw_default = normalize_name(raw_doc.get("default", "")) if isinstance(raw_doc, dict) and isinstance(raw_doc.get("default"), str) else ""
    if raw_default == clean:
        _write_json_atomic(default_pointer_path(), {"default": "default"}, workspace=workspace)
        current_default = "default"
    return deleted, current_default


def preset_tool_ids(preset: str, *, catalog: dict | None = None, vision: bool = False) -> set[str]:
    cat = catalog or load_catalog()
    tools = cat.get("tools", ())
    name = normalize_name(preset)
    if name in ("off", "empty"):
        return set()
    if name == "minimal":
        ids = {t["id"] for t in tools if t.get("rawCore") is True}
        if vision:
            ids.add("view_image")
        return ids
    if name in ("default", "on"):
        return {t["id"] for t in tools if t.get("defaultEnabled") is True}
    if name == "full":
        return {
            t["id"] for t in tools
            if t.get("availableNow") is True and t.get("optInGroup") not in ("knowledge", "fleet", "sandbox")
        }
    raise ValueError(f"Unknown preset '{preset}'.")


@dataclass(frozen=True)
class ResolvedToolset:
    name: str
    toolbox_mode: str
    base: str
    effective: frozenset[str]
    wired_ids: frozenset[str]
    catalog_only_ids: frozenset[str]
    needs_browser: bool
    needs_knowledge: bool
    needs_fleet: bool = False
    custom: dict | None = None


def resolve_toolset(
    target: str,
    *,
    workspace: Path | None = None,
    catalog: dict | None = None,
    vision: bool = False,
) -> ResolvedToolset:
    cat = catalog or load_catalog()
    by_id = {t["id"]: t for t in cat.get("tools", ()) if isinstance(t.get("id"), str)}
    lmap = legacy_map(cat)
    name = normalize_name(target)
    if name == "default":
        effective = preset_tool_ids("default", catalog=cat, vision=vision)
        wired = frozenset(t for t in effective if by_id.get(t, {}).get("availableNow") is True)
        cat_only = frozenset(t for t in effective if t not in wired)
        return ResolvedToolset(
            name="default", toolbox_mode="on", base="default",
            effective=frozenset(effective), wired_ids=wired, catalog_only_ids=cat_only,
            needs_browser=False, needs_knowledge=False, needs_fleet=False, custom=None,
        )
    if name in BUILTINS:
        effective = preset_tool_ids(name, catalog=cat, vision=vision)
        wired = frozenset(t for t in effective if by_id.get(t, {}).get("availableNow") is True)
        cat_only = frozenset(t for t in effective if t not in wired)
        return ResolvedToolset(
            name=name, toolbox_mode=name, base=name,
            effective=frozenset(effective), wired_ids=wired, catalog_only_ids=cat_only,
            needs_browser=False, needs_knowledge=False, needs_fleet=False, custom=None,
        )
    custom = load_toolset(name, workspace=workspace, catalog=cat)
    if custom is None:
        raise ValueError(f"Unknown toolset '{name}'. Use /toolsengine list or /toolbuilder.")
    base_set = preset_tool_ids(custom["base"], catalog=cat, vision=vision)
    enabled = {lmap.get(t, t) for t in custom["enabledTools"]}
    disabled = {lmap.get(t, t) for t in custom["disabledTools"]}
    effective = (base_set | enabled) - disabled
    wired = frozenset(t for t in effective if by_id.get(t, {}).get("availableNow") is True)
    cat_only = frozenset(t for t in effective if t not in wired)
    needs_browser = any(by_id.get(t, {}).get("optInGroup") == "browser" or t.startswith("browser_") for t in effective)
    needs_knowledge = any(by_id.get(t, {}).get("optInGroup") == "knowledge" for t in effective)
    needs_fleet = any(by_id.get(t, {}).get("optInGroup") == "fleet" for t in effective)
    # Choose the smallest ToolBox connector mode capable of supplying all requested wired tools.
    if not effective:
        tb_mode = "off"
    else:
        minimal_ids = preset_tool_ids("minimal", catalog=cat, vision=True)
        default_ids = preset_tool_ids("default", catalog=cat, vision=True)
        if effective <= minimal_ids and not needs_browser and not needs_knowledge and not needs_fleet:
            tb_mode = "minimal"
        elif effective <= (default_ids | {t for t in effective if t.startswith("browser_")}) and not needs_fleet:
            tb_mode = "on"
        else:
            tb_mode = "full"
    return ResolvedToolset(
        name=clean_name(custom["name"]), toolbox_mode=tb_mode, base=custom["base"],
        effective=frozenset(effective), wired_ids=wired, catalog_only_ids=cat_only,
        needs_browser=needs_browser, needs_knowledge=needs_knowledge, needs_fleet=needs_fleet, custom=custom,
    )


def clean_name(value: str) -> str:
    return normalize_name(value)


def make_toolbox_filter(resolved: ResolvedToolset, *, catalog: dict | None = None):
    """Build a ToolBox.toolset_filter callback enforcing resolved.effective."""
    if resolved.custom is None:
        return None
    lmap = legacy_map(catalog)
    allowed = resolved.effective

    def _filter(tools, _targets):
        keep = set()
        for row in tools:
            tname = row["name"]
            canonical = lmap.get(tname, tname)
            if tname in allowed or canonical in allowed:
                keep.add(tname)
        return keep

    return _filter


class _ModalView:
    def __init__(self, kind: str = "list"):
        self.kind = kind


class ToolBuilderModal:
    """Interactive TUI overlay for browsing the 1.0.50 catalog and managing custom toolsets."""

    def __init__(self, workspace: Path | None, *, active_name: str = "default",
                 on_apply=None, on_notify=None, catalog: dict | None = None):
        self.workspace = workspace
        self.catalog = catalog or load_catalog()
        self.all_tools: list[dict] = list(self.catalog.get("tools", ()))
        self.by_id: dict[str, dict] = {t["id"]: t for t in self.all_tools}
        self.categories: list[str] = ["All", *self.catalog.get("categories", ())]
        self.cat_index = 0
        self.avail_filter = "all"  # "all" | "wired" | "imported"
        self.search_text = ""
        self.on_apply = on_apply
        self.on_notify = on_notify
        self.closed = False
        self.view = _ModalView("list")
        self.input_mode: str | None = None
        self.input_buf = ""
        self.cursor = 0
        self.scroll = 0
        self.message = ""
        self._load_cycle_index = -1
        self.base = "default"
        self.custom_name = ""
        self.description = ""
        self.enabled_set: set[str] = set()
        self._load_named(active_name or "default")

    def _load_named(self, name: str):
        clean = normalize_name(name)
        custom = load_toolset(clean, workspace=self.workspace, catalog=self.catalog)
        if custom is not None:
            resolved = resolve_toolset(clean, workspace=self.workspace, catalog=self.catalog)
            self.custom_name = custom["name"]
            self.base = custom["base"]
            self.description = custom.get("description", "")
            self.enabled_set = set(resolved.effective)
            self.message = f"Loaded custom toolset '{self.custom_name}' (base {self.base})."
        else:
            preset = clean if clean in BASES else "default"
            self.custom_name = ""
            self.base = preset
            self.description = ""
            self.enabled_set = set(preset_tool_ids(preset, catalog=self.catalog))
            self.message = f"Loaded preset '{preset}'."
        self.cursor = 0
        self.scroll = 0

    def filtered_tools(self) -> list[dict]:
        cat = self.categories[self.cat_index]
        q = self.search_text.strip().casefold()
        words = [w for w in re.findall(r"[a-z0-9_.-]+", q) if w] if q else []
        out = []
        for t in self.all_tools:
            if cat != "All" and t.get("category") != cat:
                continue
            if self.avail_filter == "wired" and not t.get("availableNow"):
                continue
            if self.avail_filter == "imported" and t.get("availableNow"):
                continue
            if words:
                hay = " ".join((
                    t.get("id", ""),
                    t.get("category", ""),
                    t.get("description", ""),
                    " ".join(t.get("legacyIds") or ()),
                )).casefold()
                if not all(w in hay for w in words):
                    continue
            out.append(t)
        return out

    def _clamp(self, count: int):
        if count <= 0:
            self.cursor = 0
            self.scroll = 0
        else:
            self.cursor = max(0, min(self.cursor, count - 1))

    def _save_as(self, raw_name: str):
        base_ids = preset_tool_ids(self.base, catalog=self.catalog)
        enabled_delta = sorted(self.enabled_set - base_ids)
        disabled_delta = sorted(base_ids - self.enabled_set)
        doc = save_toolset(
            raw_name,
            base=self.base,
            description=self.description,
            enabled_tools=enabled_delta,
            disabled_tools=disabled_delta,
            workspace=self.workspace,
            catalog=self.catalog,
        )
        self.custom_name = doc["name"]
        self.message = (f"Saved '{self.custom_name}' ({len(self.enabled_set)} tools, "
                        f"+{len(enabled_delta)}/-{len(disabled_delta)} vs {self.base}).")
        if self.on_notify:
            self.on_notify(self.message)

    def key(self, key: str):
        if self.closed:
            return
        if isinstance(key, str) and key.startswith("MOUSE,"):
            parts = key.split(",")
            if len(parts) == 4:
                btn = parts[1]
                if btn in ("64", "wheel_up"):
                    self.cursor = max(0, self.cursor - 3)
                elif btn in ("65", "wheel_down"):
                    items = self.filtered_tools()
                    self.cursor = min(max(0, len(items) - 1), self.cursor + 3)
            return
        if self.input_mode is not None:
            if key == "ESC":
                if self.input_mode == "search":
                    self.search_text = ""
                self.input_mode = None
                self.input_buf = ""
                self.view = _ModalView("list")
                self.cursor = 0
                return
            if key in ("ENTER", "\r", "\n"):
                mode, buf = self.input_mode, self.input_buf.strip()
                self.input_mode = None
                self.input_buf = ""
                self.view = _ModalView("list")
                if mode == "search":
                    self.search_text = buf
                    self.cursor = 0
                    self.scroll = 0
                elif mode == "save":
                    if not buf:
                        self.message = "Save cancelled."
                        return
                    try:
                        self._save_as(buf)
                    except ValueError as exc:
                        self.message = str(exc)
                return
            if key in ("BACKSPACE", "\x7f", "\x08"):
                self.input_buf = self.input_buf[:-1]
                if self.input_mode == "search":
                    self.search_text = self.input_buf
                    self.cursor = 0
                return
            if len(key) == 1 and key.isprintable():
                self.input_buf += key
                if self.input_mode == "search":
                    self.search_text = self.input_buf
                    self.cursor = 0
            return

        items = self.filtered_tools()
        self._clamp(len(items))
        if key in ("ESC", "q", "Q"):
            self.closed = True
            return
        if key in ("UP", "k"):
            self.cursor = max(0, self.cursor - 1)
        elif key in ("DOWN", "j"):
            self.cursor = min(max(0, len(items) - 1), self.cursor + 1)
        elif key == "PGUP":
            self.cursor = max(0, self.cursor - 10)
        elif key == "PGDN":
            self.cursor = min(max(0, len(items) - 1), self.cursor + 10)
        elif key in ("LEFT", "["):
            self.cat_index = (self.cat_index - 1) % len(self.categories)
            self.cursor = 0
            self.scroll = 0
        elif key in ("RIGHT", "]", "TAB"):
            self.cat_index = (self.cat_index + 1) % len(self.categories)
            self.cursor = 0
            self.scroll = 0
        elif key == "a":
            order = ("all", "wired", "imported")
            self.avail_filter = order[(order.index(self.avail_filter) + 1) % len(order)]
            self.cursor = 0
            self.scroll = 0
            self.message = f"Filter: {self.avail_filter}"
        elif key == "/":
            self.input_mode = "search"
            self.input_buf = self.search_text
            self.view = _ModalView("search")
        elif key in (" ", "ENTER", "\r", "\n"):
            if items:
                tid = items[self.cursor]["id"]
                if tid in self.enabled_set:
                    self.enabled_set.remove(tid)
                    self.message = f"Disabled {tid}"
                else:
                    self.enabled_set.add(tid)
                    self.message = f"Enabled {tid}"
        elif key == "t":
            if items:
                ids = {t["id"] for t in items}
                if ids <= self.enabled_set:
                    self.enabled_set -= ids
                    self.message = f"Disabled {len(ids)} shown tools."
                else:
                    self.enabled_set |= ids
                    self.message = f"Enabled {len(ids)} shown tools."
        elif key == "b":
            nxt = BASES[(BASES.index(self.base) + 1) % len(BASES)]
            self.base = nxt
            self.enabled_set = set(preset_tool_ids(nxt, catalog=self.catalog))
            self.message = f"Base preset -> {nxt} ({len(self.enabled_set)} tools)."
        elif key == "l":
            saved = list_toolsets(workspace=self.workspace, catalog=self.catalog)
            if not saved:
                self.message = "No saved custom toolsets yet. Press s to save one."
            else:
                self._load_cycle_index = (self._load_cycle_index + 1) % len(saved)
                self._load_named(saved[self._load_cycle_index]["name"])
        elif key == "s":
            self.input_mode = "save"
            self.input_buf = self.custom_name or "custom1"
            self.view = _ModalView("field")
        elif key == "D":
            target = self.custom_name or (self.base if self.base in BUILTINS else "default")
            try:
                if self.custom_name:
                    self._save_as(self.custom_name)
                chosen = set_default_toolset(target, workspace=self.workspace, catalog=self.catalog)
                self.message = f"Default toolset set to '{chosen}'."
                if self.on_apply:
                    self.on_apply(chosen)
            except ValueError as exc:
                self.message = str(exc)
        elif key == "A":
            target = self.custom_name or (self.base if self.base in BUILTINS else "default")
            try:
                if self.custom_name:
                    self._save_as(self.custom_name)
                if self.on_apply:
                    self.on_apply(target)
                self.message = f"Applied toolset '{target}'."
            except ValueError as exc:
                self.message = str(exc)
        elif key in ("x", "DEL"):
            if not self.custom_name:
                self.message = "Load a saved custom toolset (l) before deleting."
            else:
                try:
                    name = self.custom_name
                    deleted, new_def = delete_toolset(name, workspace=self.workspace, catalog=self.catalog)
                    if deleted:
                        self._load_named("default")
                        self.message = f"Deleted '{name}'. Default is '{new_def}'."
                    else:
                        self.message = f"Toolset '{name}' was not found in primary store."
                except ValueError as exc:
                    self.message = str(exc)

    def draw(self, _state, w: int, h: int):
        from tesolo_lens_ui import Row, fit

        def _row(text: str, role: str, *, rail: str | None = None):
            fitted = fit(text, max(0, w - 2))
            lead = "▌" if (rail and w >= 2) else " "
            txt = lead + fitted
            spans = ((0, 1, rail),) if (rail and w >= 2) else ()
            return Row(txt, role, spans=spans)

        w = max(1, w)
        h = max(1, h)
        items = self.filtered_tools()
        self._clamp(len(items))
        wired_on = sum(1 for tid in self.enabled_set if self.by_id.get(tid, {}).get("availableNow"))
        label = self.custom_name or f"preset:{self.base}"
        cat = self.categories[self.cat_index]
        default_name = get_default_toolset(workspace=self.workspace, catalog=self.catalog)
        hdr = f"ToolBuilder · {label} · {len(self.enabled_set)} on ({wired_on} wired) · default:{default_name}"
        sub = f"Category: {cat} ({len(items)}) · View: {self.avail_filter}"
        if self.search_text and self.input_mode != "search":
            sub += f" · Search: {self.search_text}"
        rows = [
            _row(hdr, "bold:blue", rail="blue"),
            _row(sub, "muted"),
        ]
        if self.input_mode == "search":
            rows.append(_row(f"/ Search: {self.input_buf}_", "warn"))
        elif self.input_mode == "save":
            rows.append(_row(f"Save toolset name: {self.input_buf}_  (Enter saves, Esc cancels)", "good"))
        elif self.message:
            rows.append(_row(self.message, "good"))
        else:
            rows.append(_row("Space toggle · t all · / search · ←/→ cat · a avail · b base", "muted"))

        footer_rows = 1
        body_h = max(1, h - len(rows) - footer_rows)
        if self.cursor < self.scroll:
            self.scroll = self.cursor
        elif self.cursor >= self.scroll + body_h:
            self.scroll = self.cursor - body_h + 1
        visible = items[self.scroll:self.scroll + body_h]
        for idx, item in enumerate(visible):
            abs_idx = self.scroll + idx
            selected = abs_idx == self.cursor
            checked = item["id"] in self.enabled_set
            mark = "●" if checked else "○"
            tag = "live" if item.get("availableNow") else "1.0.50"
            line = f"{'>' if selected else ' '} [{mark}] {item['id']:<28} {tag:<6} {item.get('description', '')}"
            tone = "bold:text" if selected else ("text" if checked else "muted")
            rows.append(_row(line, tone, rail="pink" if selected else None))
        if not visible:
            rows.append(_row("No tools match this filter. Press / or a or ←/→.", "muted"))
        while len(rows) < h - footer_rows:
            rows.append(Row("", "space"))
        footer = "s save · l load · D set-default · A apply · x delete · q/Esc close"
        rows.append(_row(footer, "muted"))
        return rows[:h]


def _split_csv_tools(values) -> list[str]:
    out: list[str] = []
    for raw in values or ():
        for part in str(raw).split(","):
            item = part.strip()
            if item:
                out.append(item)
    return out


def parse_save_tokens(tokens: list[str]) -> dict:
    """Parse `<name> [--base B] [--enable t1,t2] [--disable t3,t4] [--desc TEXT]` tokens."""
    if not tokens:
        raise ValueError("Use save <name> [--base default|minimal|on|full|empty] [--enable a,b] [--disable c,d] [--desc text].")
    name = tokens[0]
    base = "default"
    description = ""
    enabled: list[str] = []
    disabled: list[str] = []
    idx = 1
    while idx < len(tokens):
        tok = tokens[idx]
        if tok == "--base" and idx + 1 < len(tokens):
            base = tokens[idx + 1]
            idx += 2
        elif tok.startswith("--base="):
            base = tok.split("=", 1)[1]
            idx += 1
        elif tok in ("--enable", "--add") and idx + 1 < len(tokens):
            enabled.extend(_split_csv_tools([tokens[idx + 1]]))
            idx += 2
        elif tok.startswith("--enable="):
            enabled.extend(_split_csv_tools([tok.split("=", 1)[1]]))
            idx += 1
        elif tok in ("--disable", "--remove") and idx + 1 < len(tokens):
            disabled.extend(_split_csv_tools([tokens[idx + 1]]))
            idx += 2
        elif tok.startswith("--disable="):
            disabled.extend(_split_csv_tools([tok.split("=", 1)[1]]))
            idx += 1
        elif tok in ("--desc", "--description") and idx + 1 < len(tokens):
            description = tokens[idx + 1]
            idx += 2
        elif tok.startswith("--desc="):
            description = tok.split("=", 1)[1]
            idx += 1
        elif tok.startswith("--description="):
            description = tok.split("=", 1)[1]
            idx += 1
        else:
            raise ValueError(f"Unknown option for toolbuilder save: {tok!r}")
    return {
        "name": name,
        "base": base,
        "description": description,
        "enabled_tools": enabled,
        "disabled_tools": disabled,
    }


def search_catalog(query: str = "", *, category: str | None = None, wired_only: bool = False,
                   catalog: dict | None = None) -> list[dict]:
    cat = catalog or load_catalog()
    q = (query or "").strip().casefold()
    words = [w for w in re.findall(r"[a-z0-9_.-]+", q) if w] if q else []
    out = []
    for t in cat.get("tools", ()):
        if category and t.get("category", "").casefold() != category.strip().casefold():
            continue
        if wired_only and not t.get("availableNow"):
            continue
        if words:
            hay = " ".join((
                t.get("id", ""),
                t.get("category", ""),
                t.get("description", ""),
                " ".join(t.get("legacyIds") or ()),
            )).casefold()
            if not all(w in hay for w in words):
                continue
        out.append(t)
    return out


def run_cli(argv: list[str] | None = None, *, workspace: Path | None = None) -> tuple[int, str]:
    """Execute ToolBuilder CLI subcommands and return (exit_code, output_text)."""
    import argparse

    parser = argparse.ArgumentParser(prog="toolbuilder", description="Manage shared ToolsEnabled ToolBuilder custom toolsets.")
    parser.add_argument("--json", action="store_true", dest="as_json", help="Emit JSON output")
    sub = parser.add_subparsers(dest="cmd")

    sub.add_parser("list", help="List built-in presets and saved custom toolsets")
    p_cat = sub.add_parser("catalog", help="Search or inspect the bundled 453-tool catalog")
    p_cat.add_argument("query", nargs="*", help="Optional search keywords")
    p_cat.add_argument("--category", default=None, help="Filter by category")
    p_cat.add_argument("--wired", action="store_true", help="Only show wired availableNow tools")

    p_show = sub.add_parser("show", help="Show details of a built-in preset or saved custom toolset")
    p_show.add_argument("name", help="Toolset or preset name")

    p_save = sub.add_parser("save", help="Create or update a custom toolset in ~/.config/toolsenabled/toolsets/")
    p_save.add_argument("name", help="Custom toolset name")
    p_save.add_argument("--base", default="default", choices=BASES, help="Base preset")
    p_save.add_argument("--enable", action="append", default=[], help="Comma-separated tool IDs to enable")
    p_save.add_argument("--disable", action="append", default=[], help="Comma-separated tool IDs to disable")
    p_save.add_argument("--desc", "--description", dest="desc", default="", help="Short description")

    p_del = sub.add_parser("delete", help="Delete a custom toolset")
    p_del.add_argument("name", help="Custom toolset name")

    p_def = sub.add_parser("set-default", help="Set the shared default toolset pointer")
    p_def.add_argument("name", help="Preset or custom toolset name")

    sub.add_parser("get-default", help="Print the current shared default toolset")

    p_res = sub.add_parser("resolve", help="Resolve effective tools for a preset or custom toolset")
    p_res.add_argument("name", help="Preset or custom toolset name")
    p_res.add_argument("--vision", action="store_true", help="Include vision tools for minimal preset")

    args = parser.parse_args(argv)
    cat = load_catalog()
    if not args.cmd or args.cmd == "list":
        saved = list_toolsets(workspace=workspace, catalog=cat)
        default_name = get_default_toolset(workspace=workspace, catalog=cat)
        if args.as_json:
            return 0, json.dumps({"ok": True, "default": default_name, "builtIns": list(BUILTINS), "toolsets": saved}, indent=2)
        lines = [f"Default toolset: {default_name}", "Built-in presets: " + ", ".join(BUILTINS), "Custom toolsets:"]
        if not saved:
            lines.append("  (none)")
        for item in saved:
            delta = f"+{len(item['enabledTools'])}/-{len(item['disabledTools'])}"
            mark = " [default]" if item["name"] == default_name else ""
            lines.append(f"  {item['name']:<16} base={item['base']:<7} {delta}{mark}")
        return 0, "\n".join(lines)
    if args.cmd == "catalog":
        q = " ".join(args.query)
        hits = search_catalog(q, category=args.category, wired_only=args.wired, catalog=cat)
        if args.as_json:
            return 0, json.dumps({"ok": True, "total": len(cat["tools"]), "matched": len(hits), "tools": hits}, indent=2)
        lines = [f"Catalog: {len(hits)}/{len(cat['tools'])} tools"]
        for t in hits[:40]:
            tag = "live" if t.get("availableNow") else "1.0.50"
            lines.append(f"  {t['id']:<30} [{tag:<6}] {t.get('category', ''):<14} {t.get('description', '')}")
        if len(hits) > 40:
            lines.append(f"  ... ({len(hits) - 40} more; pass a search query or --category)")
        return 0, "\n".join(lines)
    if args.cmd in ("show", "resolve"):
        resolved = resolve_toolset(args.name, workspace=workspace, catalog=cat, vision=bool(getattr(args, "vision", False)))
        payload = {
            "ok": True,
            "name": resolved.name,
            "base": resolved.base,
            "toolboxMode": resolved.toolbox_mode,
            "effectiveCount": len(resolved.effective),
            "wiredCount": len(resolved.wired_ids),
            "catalogOnlyCount": len(resolved.catalog_only_ids),
            "needsBrowser": resolved.needs_browser,
            "needsKnowledge": resolved.needs_knowledge,
            "needsFleet": resolved.needs_fleet,
            "effective": sorted(resolved.effective),
            "custom": resolved.custom,
        }
        if args.as_json:
            return 0, json.dumps(payload, indent=2)
        lines = [
            f"Toolset: {resolved.name} (base={resolved.base}, mode={resolved.toolbox_mode})",
            f"Effective: {len(resolved.effective)} ({len(resolved.wired_ids)} wired, {len(resolved.catalog_only_ids)} catalog-only)",
            "Tools: " + (", ".join(sorted(resolved.effective)[:30]) + (" ..." if len(resolved.effective) > 30 else "") if resolved.effective else "(none)"),
        ]
        return 0, "\n".join(lines)
    if args.cmd == "save":
        doc = save_toolset(
            args.name,
            base=args.base,
            description=args.desc,
            enabled_tools=_split_csv_tools(args.enable),
            disabled_tools=_split_csv_tools(args.disable),
            workspace=workspace,
            catalog=cat,
        )
        if args.as_json:
            return 0, json.dumps({"ok": True, "toolset": doc}, indent=2)
        return 0, f"Saved custom toolset '{doc['name']}' (base={doc['base']}, +{len(doc['enabledTools'])}/-{len(doc['disabledTools'])})."
    if args.cmd == "delete":
        deleted, cur_default = delete_toolset(args.name, workspace=workspace, catalog=cat)
        if args.as_json:
            return 0, json.dumps({"ok": True, "deleted": deleted, "name": args.name, "default": cur_default}, indent=2)
        if not deleted:
            return 1, f"Custom toolset '{args.name}' not found."
        return 0, f"Deleted custom toolset '{args.name}'. Default is '{cur_default}'."
    if args.cmd == "set-default":
        chosen = set_default_toolset(args.name, workspace=workspace, catalog=cat)
        if args.as_json:
            return 0, json.dumps({"ok": True, "default": chosen}, indent=2)
        return 0, f"Default toolset set to '{chosen}'."
    if args.cmd == "get-default":
        chosen = get_default_toolset(workspace=workspace, catalog=cat)
        if args.as_json:
            return 0, json.dumps({"ok": True, "default": chosen}, indent=2)
        return 0, chosen
    return 2, "Unknown subcommand."


if __name__ == "__main__":
    import sys
    try:
        rc, out = run_cli(sys.argv[1:])
        if out:
            print(out)
        raise SystemExit(rc)
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        raise SystemExit(2)

