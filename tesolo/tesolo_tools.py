"""TESolo's scoped ToolsEngine catalog. Optional toolsets live outside the application."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import select
import shutil
import signal
import stat
import struct
import subprocess
import sys
import threading
from urllib.parse import urlsplit
from tesolo_mcp import Client, Unavailable, VERSION, read_message, wire
import tesolo_harness_tools
from tesolo_context import arguments_by_schema, clip_tool_output, validate_tool_call

NAME=re.compile(r"[a-z][a-z0-9_-]{0,39}\Z")
MODES=("off","minimal","on","full")
DEFAULT_MAX_DIRECT=14
MINIMAL_CORE=("computer_exec","workspace_read_file","workspace_patch_file",
              "workspace_write_file","workspace_list","workspace_search")
CORE=("workspace_list","workspace_read_file","workspace_write_file","workspace_patch_file","workspace_search")
BROWSER_STANDARD=("browser_navigate","browser_snapshot","browser_click","browser_type",
                  "browser_fill_form","browser_take_screenshot","browser_tabs","browser_close")
SCREEN_STANDARD=("screen_capture","screen_read_capture","window_list")
ENGINE_STANDARD=(*CORE,"web_fetch","web_extract","system_status","capability_find",
    "code_status","code_document_symbols","code_workspace_symbols","code_diagnostics",
    "code_hover","code_find_references","code_goto_definition",
    "web_search","web_lookup","web_expand",
    *BROWSER_STANDARD,*SCREEN_STANDARD)
BASE_TOOLS=()
PROJECT_STANDARD=("workspace_glob","workspace_mkdir","workspace_copy_file","workspace_move_file",
    "git_status","git_diff","git_log","workspace_file_info","view_image")
ON_DIRECT_CORE=("computer_exec","workspace_read_file","workspace_patch_file","workspace_write_file",
    "workspace_list","workspace_search","workspace_glob","workspace_file_info",
    "git_status","git_diff","web_fetch","view_image","system_status","computer_status")
# Keep the everyday toolset useful on a machine without Node, Git or a card host.
# Every fallback is also present in Full.
STANDARD_READERS=("project_tree","file_compare","file_excerpt","file_digest","markdown_outline",
    "json_validate","table_summary","python_syntax","source_package_manifest","project_storage",
    "html_forms","html_links","python_signatures","markdown_section","python_imports","table_schema",
    "json_keys","file_text_health","python_test_inventory","project_duplicates","markdown_links",
    "json_diff","table_filter","source_requirements","python_entry_points","markdown_tasks",
    "json_pointer","html_outline","markdown_tables","table_compare")
READABLE={"workspace_list","workspace_read_file","workspace_search","system_status",
          "code_status","code_find_references","code_workspace_symbols","code_document_symbols",
          "capability_find","code_hover","code_goto_definition","web_fetch","web_extract",
          "browser_snapshot","browser_find","browser_find_control","browser_tabs",
          "browser_windows","browser_visibility","browser_session",
          "screen_list_monitors","screen_read_capture","window_list","view_image"}
TEXT_LIMIT=24000
_IMAGE_MIMES=frozenset({"image/png","image/jpeg","image/webp","image/gif"})
_MAX_IMAGE_B64=11*1024*1024  # ~8 MiB raw image
_SCREEN_DISPLAY_RE=re.compile(r"^:[1-9][0-9]{0,4}(?:\.[0-9]{1,2})?$")
_TOOLSENGINE_BROWSER_MODES=frozenset({"playwright","cdp","chrome-hidden","private-display","firefox-hidden","none"})
FIND="tesolo_find_tools"
CALL="tesolo_call_tool"


def _xdg(key,default):
    # Relative XDG values must never load connector definitions from the workspace.
    value=Path(os.environ.get(key) or "")
    return value if value.is_absolute() else Path.home()/default


def config_root():
    return _xdg("XDG_CONFIG_HOME",".config")/"tesolo"/"toolsets"


def data_root():
    return _xdg("XDG_DATA_HOME",".local/share")/"tesolo"


def state_root():
    return _xdg("XDG_STATE_HOME",".local/state")/"tesolo"


def _private(path,folder=False):
    try:
        s=path.lstat()
        return ((stat.S_ISDIR if folder else stat.S_ISREG)(s.st_mode)
                and s.st_uid==os.getuid() and not s.st_mode & 0o022)
    except OSError:
        return False


def _is_toolbuilder_file(path):
    try:
        fd=os.open(path,os.O_NOFOLLOW|os.O_RDONLY|os.O_NONBLOCK)
        with os.fdopen(fd,"rb") as f:
            if os.fstat(fd).st_size>256*1024:return False
            data=json.load(f)
        return isinstance(data,dict) and data.get("schemaVersion")==1 and "mcpServers" not in data
    except (OSError,ValueError):
        return False


def modes():
    folder=config_root()
    if not folder.is_absolute() or not _private(folder,True):return list(MODES)
    return list(MODES)+sorted(f.stem for f in folder.glob("*.json") if f.stem not in (*MODES,"list")
                               and NAME.fullmatch(f.stem) and _private(f) and not _is_toolbuilder_file(f))


def checked(mode):
    if not isinstance(mode,str) or not NAME.fullmatch(mode) or mode not in modes():
        raise ValueError("Choose /tools "+", ".join(modes())+".")
    return mode


def mcp_argv(mode,cwd,*,knowledge=False,knowledge_dir=None,knowledge_config=None,browser=None,fleet=False,fra=False,toolset=None,vision=False,raw=False):
    checked(mode)
    if mode=="off":return []
    program=Path(__file__).resolve().parent
    if program.is_file():
        command=[sys.executable,"-ISB",str(program)]
    else:
        command=[sys.executable,"-EsB",str(program/"tesolo_native.py")]
    argv=[*command,"--tools-mcp","--tools",mode,"--workspace",str(Path(cwd).resolve(strict=True))]
    if knowledge:argv.append("--knowledge")
    if knowledge_dir:argv+=["--knowledge-dir",str(knowledge_dir)]
    if knowledge_config:argv+=["--knowledge-config",str(knowledge_config)]
    if browser is True:argv.append("--browser")
    elif browser is False:argv.append("--no-browser")
    if fleet:argv.append("--fleet")
    if fra:argv.append("--fra")
    if vision:argv.append("--vision")
    if raw:argv.append("--raw")
    if toolset:argv+=["--toolset",str(toolset)]
    return argv


def _registration(path,cwd,storage):
    """Read explicit user settings only, never a checked-out project's definitions."""
    if not _private(path) or not _private(path.parent,True):
        raise ValueError("A toolset must be a local file writable only by you.")
    fd=os.open(path,os.O_NOFOLLOW|os.O_RDONLY|os.O_NONBLOCK)
    with os.fdopen(fd,"rb") as f:
        if os.fstat(fd).st_size>256*1024:raise ValueError("Toolset file too large.")
        source=json.load(f)
    if not isinstance(source,dict):raise ValueError("A toolset needs an mcpServers object.")
    rows=source.get("mcpServers",{})
    if not isinstance(rows,dict) or len(rows)>128:raise ValueError("Invalid connector list.")
    def expand(v):
        if not isinstance(v,str) or "\0" in v:raise ValueError("Expected a string setting.")
        return v.replace("{home}",str(Path.home())).replace("{data}",str(storage)).replace("{workspace}",str(cwd))
    specs={}
    for label,raw in rows.items():
        if not isinstance(raw,dict) or not NAME.fullmatch(label):raise ValueError("Invalid connector definition.")
        if raw.get("disabled") or raw.get("enabled") is False:continue
        exe=expand(raw.get("command"))
        args=raw.get("args",[])
        env=raw.get("env",{})
        if (not os.path.isabs(exe) or not isinstance(args,list) or not isinstance(env,dict)
                or any(not re.fullmatch(r"[A-Za-z_]\w*",key) for key in env)):
            raise ValueError("Use an absolute executable path, an argument list and named environment values.")
        spec=dict(command=exe,args=[expand(a) for a in args],env={key:expand(v) for key,v in env.items()})
        for key in ("include","exclude"):
            if key in raw:
                names=raw[key]
                if not isinstance(names,list) or any(not isinstance(a,str) for a in names):
                    raise ValueError("Expected an array of tool names.")
                spec[key]=names
        for key in ("timeout","startup"):
            if key in raw:
                v=raw[key]
                if type(v) is not int or v<1:raise ValueError("Use a positive timeout in seconds.")
                spec[key]=v
        specs[label]=spec
    return specs


def _program(name):
    local=Path.home()/".local/bin"/name
    if local.is_file() and os.access(local,os.X_OK):return str(local)
    # Do not discover programs via a relative PATH entry supplied by the workspace.
    return shutil.which(name,path=os.pathsep.join(x for x in os.get_exec_path() if os.path.isabs(x)))


def _valid_loopback_cdp(value):
    if not isinstance(value,str) or not value.strip() or len(value)>512:return None
    try:parts=urlsplit(value.strip())
    except ValueError:return None
    if (parts.scheme not in ("http","ws") or parts.hostname not in ("127.0.0.1","localhost","::1")
            or parts.username is not None or parts.password is not None):
        return None
    return value.strip()


def _valid_screen_display(value):
    if not isinstance(value,str):return None
    v=value.strip()
    return v if _SCREEN_DISPLAY_RE.fullmatch(v) else None


def _valid_dir_override(value):
    if not isinstance(value,str):return None
    v=value.strip()
    if not v or len(v)>1024 or "\0" in v or not v.isprintable():return None
    p=Path(v)
    if not p.is_absolute() or ".." in p.parts or p==Path(p.anchor):return None
    return str(p)


def _toolsengine_supports_dir_flags(target_path):
    try:
        cfg_js=Path(target_path).resolve().parent.parent/"src"/"config.js"
        if cfg_js.is_file():
            text=cfg_js.read_text(encoding="utf-8",errors="ignore")
            return "--artifacts-dir" in text and "--runtime-dir" in text
    except OSError:
        pass
    return False


def _toolsengine_config(cwd):
    """Read optional private user ToolsEngine settings ($XDG_CONFIG_HOME/tesolo/toolsengine.json) and env."""
    cfg={}
    root=Path(cwd).resolve()
    xdg=_xdg("XDG_CONFIG_HOME",".config")
    folder=xdg/"tesolo"
    path=folder/"toolsengine.json"
    if (xdg.is_absolute() and not folder.is_relative_to(root)
            and _private(folder,True) and _private(path)):
        try:
            fd=os.open(path,os.O_NOFOLLOW|os.O_RDONLY|os.O_NONBLOCK)
            with os.fdopen(fd,"rb") as f:
                info=os.fstat(fd)
                if stat.S_ISREG(info.st_mode) and not (info.st_mode & 0o077) and info.st_size<=4096:
                    raw=json.loads(f.read(4097).decode("utf-8"))
                    if isinstance(raw,dict):cfg=raw
        except (OSError,ValueError):
            pass
    mode=(cfg.get("browser") or os.environ.get("TOOLSENGINE_BROWSER_MODE") or "playwright")
    mode=str(mode).strip().lower()
    if mode not in _TOOLSENGINE_BROWSER_MODES:mode="playwright"
    cdp=_valid_loopback_cdp(cfg.get("cdp_endpoint") or os.environ.get("TOOLSENGINE_CDP_ENDPOINT"))
    if cdp and mode=="playwright" and not cfg.get("browser") and not os.environ.get("TOOLSENGINE_BROWSER_MODE"):
        mode="cdp"
    screen=_valid_screen_display(
        cfg.get("screen_display")
        or os.environ.get("TOOLSENGINE_SCREEN_DISPLAY")
        or os.environ.get("TESI_OWN_DISPLAY")
    )
    exe=cfg.get("browser_executable") or os.environ.get("TOOLSENGINE_BROWSER_EXECUTABLE")
    exe=str(exe).strip() if isinstance(exe,str) and os.path.isabs(exe.strip()) and os.path.isfile(exe.strip()) else None
    chan=cfg.get("browser_channel") or os.environ.get("TOOLSENGINE_BROWSER_CHANNEL")
    chan=str(chan).strip() if isinstance(chan,str) and re.fullmatch(r"[A-Za-z0-9._-]{1,32}",chan.strip()) else None
    runtime=cfg.get("browser_view_runtime") or os.environ.get("TOOLSENGINE_BROWSER_VIEW_RUNTIME")
    runtime=str(runtime).strip() if isinstance(runtime,str) and os.path.isabs(runtime.strip()) and os.path.isdir(runtime.strip()) else None
    artifacts_dir=_valid_dir_override(cfg.get("artifacts_dir") or os.environ.get("TOOLSENGINE_ARTIFACTS_DIR"))
    runtime_dir=_valid_dir_override(cfg.get("runtime_dir") or os.environ.get("TOOLSENGINE_RUNTIME_DIR"))
    return dict(browser=mode,cdp=cdp,screen=screen,executable=exe,channel=chan,runtime=runtime,
                artifacts_dir=artifacts_dir,runtime_dir=runtime_dir)


def _auto_playwright_args(cfg):
    """Build ToolsEngine browser CLI flags for the selected mode (generic, no personal paths)."""
    mode=cfg["browser"]
    if mode=="none":return ["--no-browser"]
    if mode=="cdp" and cfg["cdp"]:return ["--cdp-endpoint",cfg["cdp"]]
    if mode=="chrome-hidden":return ["--chrome-hidden"]
    if mode=="firefox-hidden":
        args=["--firefox-hidden"]
        if cfg["runtime"]:args+=["--browser-view-runtime",cfg["runtime"]]
        return args
    if mode=="private-display":
        args=["--private-display"]
        if cfg["runtime"]:args+=["--browser-view-runtime",cfg["runtime"]]
        if cfg["executable"]:args+=["--browser-executable",cfg["executable"]]
        elif cfg["channel"]:args+=["--browser-channel",cfg["channel"]]
        return args
    # Default: Playwright Chromium (uses cached Playwright browser, or installed Chrome/Chromium).
    if cfg["executable"]:return ["--browser-executable",cfg["executable"]]
    if cfg["channel"]:return ["--browser-channel",cfg["channel"]]
    pw_cache=Path.home()/".cache/ms-playwright"
    has_pw=pw_cache.is_dir() and any(p.name.startswith("chromium") for p in pw_cache.iterdir())
    if not has_pw:
        if os.path.isfile("/usr/bin/google-chrome") or os.path.isfile("/opt/google/chrome/google-chrome"):
            return ["--browser-channel","chrome"]
        for cand in ("/usr/bin/chromium","/usr/bin/chromium-browser"):
            if os.path.isfile(cand) and os.access(cand,os.X_OK):
                return ["--browser-executable",cand]
    return []


def _standard(cwd,storage,expanded,*,browser=False):
    node=tesolo_harness_tools.node_path()
    if not node:return {}
    node=str(node)
    installed=data_root()/"toolkits/current/toolsengine/bin/toolsengine.js"
    cfg=_toolsengine_config(cwd)
    args=["--workspace",str(cwd),"--tool-names","underscore"]
    use_browser=bool(browser)
    if not use_browser:
        args.append("--no-browser")
    else:
        args+=_auto_playwright_args(cfg)
    if not expanded:
        enable_args=[]
    else:
        enable_args=["--enable","workspace-patch,screen,code,research,processes,sandbox"]
        if cfg["screen"]:
            enable_args+=["--screen-display",cfg["screen"]]
    extra_env={}
    if cfg.get("artifacts_dir"):extra_env["TOOLSENGINE_ARTIFACTS_DIR"]=cfg["artifacts_dir"]
    if cfg.get("runtime_dir"):extra_env["TOOLSENGINE_RUNTIME_DIR"]=cfg["runtime_dir"]
    def _with_dir_overrides(target, base_args):
        out_args=list(base_args)
        if extra_env and _toolsengine_supports_dir_flags(target):
            if cfg.get("artifacts_dir"):out_args+=["--artifacts-dir",cfg["artifacts_dir"]]
            if cfg.get("runtime_dir"):out_args+=["--runtime-dir",cfg["runtime_dir"]]
        spec=dict(command=node if target is installed else str(target),args=out_args)
        if extra_env:spec["env"]=dict(extra_env)
        return spec
    if installed.is_file():
        spec=_with_dir_overrides(installed,[str(installed.resolve()),*args,*enable_args])
        return {"toolsengine":spec}
    # Prefer a standalone toolsengine executable before any legacy TEHarness fallback.
    binary=_program("toolsengine")
    if binary:
        spec=_with_dir_overrides(binary,[*args,*enable_args])
        spec["command"]=binary
        return {"toolsengine":spec}
    # Optional legacy compatibility fallback when TEHarness is installed.
    root=tesolo_harness_tools.installation()
    harness=(root or Path.home()/".local/share/teharness-client/current")/"server/lib/bundled-connectors.mjs"
    if not harness.is_file():
        bundled=Path(__file__).resolve().parent.parent/"server/lib/bundled-connectors.mjs"
        if bundled.is_file():harness=bundled
    if not harness.is_file():
        for folder in ("teharness","teharness-client"):
            other=Path.home()/".local/share"/folder/"current/server/lib/bundled-connectors.mjs"
            if other.is_file():harness=other;break
    if harness.is_file():
        bootstrap=("import {pathToFileURL} from 'node:url';"
                   "const {engineProgram}=await import(pathToFileURL(process.argv[1]));"
                   "const file=engineProgram();process.argv[1]=file;await import(pathToFileURL(file));")
        spec=dict(command=node,args=["--input-type=module","-e",bootstrap,
                  str(harness.resolve()),*args])
        if extra_env:spec["env"]=dict(extra_env)
        return {"toolsengine":spec}
    return {}


def specs(mode,cwd,*,knowledge=False,knowledge_dir=None,knowledge_config=None,browser=False,fleet=False):
    checked(mode)
    if mode=="off":return {}
    storage=data_root()/"workspaces"/hashlib.sha256(os.fsencode(cwd)).hexdigest()[:24]
    chosen=_standard(cwd,storage,mode!="minimal",browser=bool(browser))
    hk_kw={}
    if knowledge_dir:hk_kw["knowledge_state_dir"]=knowledge_dir
    if knowledge_config:hk_kw["knowledge_config"]=knowledge_config
    if mode in ("minimal","on"):
        if knowledge or fleet:
            harness=tesolo_harness_tools.specs(cwd,data_root(),**hk_kw)
            if knowledge and "knowledge" in harness:
                chosen["knowledge"]=harness["knowledge"]
            if fleet and "fleet" in harness:
                chosen["fleet"]=harness["fleet"]
        return chosen
    harness=tesolo_harness_tools.specs(cwd,data_root(),**hk_kw)
    if not knowledge:
        harness.pop("knowledge",None)
    if not fleet:
        harness.pop("fleet",None)
    chosen.update(harness)
    import tesolo_scribe_tools
    import tesolo_development_tools
    import tesolo_studio_views
    import tesolo_toolkits
    chosen.update(tesolo_scribe_tools.specs(cwd,data_root()))
    chosen.update(tesolo_development_tools.specs(cwd,data_root(),node=tesolo_harness_tools.node_path()))
    chosen.update(tesolo_studio_views.specs(cwd,data_root(),node=tesolo_harness_tools.node_path()))
    chosen.update(tesolo_toolkits.specs(data_root(),cwd,storage,tesolo_harness_tools.node_path()))
    # Extensions are additive. The shared set is always resolved first. A
    # same-named extension cannot silently replace one of its connectors.
    layers=["full"]+([mode] if mode!="full" else [])
    for layer in layers:
        config=config_root()/(layer+".json")
        if layer=="full" and not config.exists():continue
        for name,spec in _registration(config,cwd,storage).items():
            if name in chosen:raise ValueError(f"Duplicate connector {name}. Use a unique name.")
            chosen[name]=dict(spec,extension=True)
    return chosen


def public_name(label,key,taken):
    clean=re.sub(r"[^A-Za-z0-9_-]","_",key)
    if not clean or not clean[0].isalpha():clean="tool_"+clean
    if clean in taken or clean in (FIND,CALL):clean=label+"_"+clean
    if len(clean)>64 or clean in taken:
        clean=clean[:52]+"_"+hashlib.sha256((label+"\0"+key).encode()).hexdigest()[:11]
    if clean in taken:raise ValueError("Ambiguous tool name.")
    return clean


def record(label,tool,taken,*,extension=False):
    key=tool["name"]
    name=public_name(label,key,taken)
    hints=tool.get("annotations")
    readonly=bool(isinstance(hints,dict) and hints.get("readOnlyHint") is True)
    if not extension and label=="toolsengine" and name in READABLE:readonly=True
    return dict(name=name,description=str(tool.get("description") or key)[:4096],
                inputSchema=tool["inputSchema"],annotations=dict(readOnlyHint=readonly))


class ToolOutput(str):
    """Tool text carrying optional failure flag and validated MCP image blocks."""
    failed=False
    images=()

    def __new__(cls, text, *, images=(), failed=False):
        obj=super().__new__(cls, text)
        obj.images=tuple(images)
        obj.failed=bool(failed)
        return obj


class ToolFailure(ToolOutput):
    """Tool text carrying its MCP failure flag without changing the returned content."""
    failed=True

    def __new__(cls, text, *, images=()):
        return super().__new__(cls, text, images=images, failed=True)


def extract_images(result, *, max_images=4):
    """Extract bounded, validated (mimeType, base64_data) tuples from an MCP tool result."""
    blocks=result.get("content") or []
    images=[]
    for block in blocks:
        if len(images)>=max_images:break
        if not isinstance(block,dict) or block.get("type")!="image":continue
        mime=block.get("mimeType")
        data=block.get("data")
        if (mime in _IMAGE_MIMES and isinstance(data,str) and 8<=len(data)<=_MAX_IMAGE_B64
                and "\n" not in data and "\r" not in data):
            images.append((mime,data))
    return tuple(images)


def _describe_image_b64(mime, data):
    try:
        raw=base64.b64decode(data,validate=True)
    except Exception:
        return f"{mime}"
    dims=""
    if mime=="image/png" and len(raw)>=24 and raw[:8]==b"\x89PNG\r\n\x1a\n" and raw[12:16]==b"IHDR":
        w,h=struct.unpack(">II",raw[16:24])
        dims=f", {w}x{h}"
    return f"{mime}{dims}, {len(raw):,} bytes"


def _local_ocr_image(data):
    """Best-effort local OCR fallback when a text-only model receives an image block."""
    tesseract="/usr/bin/tesseract"
    try:
        info=os.stat(tesseract)
        if not (stat.S_ISREG(info.st_mode) and info.st_uid==0 and not (info.st_mode & 0o022)
                and os.access(tesseract,os.X_OK)):
            return ""
        raw=base64.b64decode(data,validate=True)
        if len(raw)>4*1024*1024:return ""
        proc=subprocess.run([tesseract,"stdin","stdout","-l","eng","--psm","6"],
                            input=raw,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
                            env={"OMP_THREAD_LIMIT":"1","LANG":"C.UTF-8"},timeout=10,check=False)
        if proc.returncode!=0:return ""
        return " ".join(proc.stdout.decode("utf-8","replace").split())[:2000]
    except Exception:
        return ""


def as_text(result, *, limit=TEXT_LIMIT, include_images=False):
    blocks=result.get("content") or []
    parts=[block["text"] for block in blocks if isinstance(block,dict) and
           block.get("type")=="text" and isinstance(block.get("text"),str)]
    raw_images=extract_images(result)
    attached=raw_images if include_images else ()
    if not parts and "structuredContent" in result:parts=[json.dumps(result["structuredContent"],ensure_ascii=False)]
    if raw_images and not include_images:
        descs=[_describe_image_b64(m,d) for m,d in raw_images]
        note=f"[Image returned ({'; '.join(descs)}). Active model is text-only; pixels are delivered automatically to vision-capable models and MCP clients.]"
        ocr=_local_ocr_image(raw_images[0][1]) if not result.get("isError") else ""
        if ocr:note+=f"\n[OCR text (untrusted)]: {ocr}"
        parts.append(note)
    elif not parts and attached:
        descs=[_describe_image_b64(m,d) for m,d in attached]
        parts=[f"Image captured ({'; '.join(descs)})."]
    elif not parts and blocks:
        parts=["This tool returned non-text data. Use its saved output or workspace file."]
    text="\n".join(parts) or ("Tool failed." if result.get("isError") else "Completed.")
    if len(text)>limit:
        text=clip_tool_output(text,max_chars=limit)
    if result.get("isError") is True:
        return ToolFailure(text,images=attached)
    return ToolOutput(text,images=attached) if attached else text


class Catalog:
    """Search the same immutable tool descriptions in the chat menu and model API."""
    def __init__(self, rows, targets):
        self.rows = {row["name"]:row for row in rows}
        self.labels = {name:(targets[name][0] or "toolsengine") for name in self.rows}
        self.entries = [(key,key.casefold(),self.labels[key].casefold(),
                         " ".join((key,self.labels[key],row.get("description",""))).casefold())
                        for key,row in self.rows.items()]

    def search(self, query):
        query = query.strip().casefold()
        if not query:
            return list(self.rows)
        words = re.findall(r"\w+",query.replace("_"," "))[:12]
        if not words:
            return []
        found = []
        for key,name,label,content in self.entries:
            if name==query:
                return [key]
            if all(w in content for w in words):
                rank = (name.startswith(query),sum(w in name for w in words),sum(w in label for w in words))
                found.append((rank,key))
        found.sort(key=lambda pair:pair[0],reverse=True)
        return [key for _,key in found]

    def details(self, key):
        row = self.rows[key]
        schema = row["inputSchema"]
        output = [key+"  ·  "+self.labels[key], " ".join(row["description"].split())]
        if isinstance(schema.get("properties"),dict):
            required = schema.get("required")
            for name,field in list(schema["properties"].items())[:64]:
                field = field if isinstance(field,dict) else {}
                kind = str(field.get("type","value"))[:48]
                if isinstance(required,list) and name in required:
                    kind += ", required"
                note = " ".join(str(field.get("description") or "").split())[:180]
                output.append("  "+name+" ("+kind+")"+("  "+note if note else ""))
            if len(schema["properties"])>64:
                output.append("Additional inputs are available in the tool schema.")
        return "\n".join(output)[:12000]


from tesolo_core_tools import Refused, guard_instruction_write
from tesolo_execution import _check_instruction_write

_WRITE_TOOL_RE = re.compile(
    r"(?:write|patch|edit|move|copy|delete|remove|unlink|mkdir|export|save|create|append|replace|rename|author|build|set_file|put_file)",
    re.I,
)
_EXEC_TOOL_RE = re.compile(r"(?:^|_)(?:exec|run|shell|command|bash|sh|suite)$", re.I)
_PATH_KEYS = ("path", "file", "file_path", "filepath", "destination", "dest", "dst", "target", "output", "output_path", "out", "out_path")
_MOVE_SRC_KEYS = ("source", "src", "old_path", "from_path")


def _guard_tool_instruction_write(name, args, root):
    if not isinstance(name, str) or not isinstance(args, dict):
        return
    if _WRITE_TOOL_RE.search(name):
        keys = list(_PATH_KEYS)
        if re.search(r"(?:move|rename|delete|remove|unlink)", name, re.I):
            keys.extend(_MOVE_SRC_KEYS)
        for key in keys:
            val = args.get(key)
            if isinstance(val, str) and val:
                guard_instruction_write(val, base_dir=root)
                try:
                    p = Path(os.path.expanduser(val))
                    if not p.is_absolute():
                        p = Path(root) / p
                    guard_instruction_write(p)
                    if p.is_symlink() or p.exists():
                        guard_instruction_write(p.resolve())
                except OSError:
                    pass
    if _EXEC_TOOL_RE.search(name):
        argv = args.get("argv")
        cmd = args.get("command")
        cwd = args.get("cwd")
        work_dir = (Path(root) / Path(cwd).expanduser()) if isinstance(cwd, str) and cwd else Path(root)
        if isinstance(argv, list) and argv and all(isinstance(v, str) for v in argv):
            _check_instruction_write(argv, work_dir)
        elif isinstance(cmd, str) and cmd.strip():
            _check_instruction_write(["/bin/sh", "-c", cmd], work_dir)


class ToolBox:
    """Single-workspace snapshot, closed on changes to the workspace or toolset."""
    def __init__(self,workspace,mode="on",connectors=None,attached=(),*,approve=None,direct=False,native=False,
                 sandbox="off",identity=None,knowledge=False,knowledge_dir=None,knowledge_config=None,
                 browser=False,fleet=False,fra=False,vision=False,toolset_filter=None):
        self.mode=checked(mode)
        self.root=Path(workspace).expanduser().resolve(strict=True)
        if sandbox not in ("off","restricted","full"):raise ValueError("Invalid sandbox mode.")
        self.sandbox=sandbox
        self.scoped=sandbox!="off"
        if self.scoped:
            from tesolo_sandbox import folder_id
            self.identity=identity or folder_id(self.root)
            native,direct,attached=True,False,()
        self.native=native or direct
        self.knowledge=bool(knowledge or knowledge_dir or knowledge_config)
        self.knowledge_dir=knowledge_dir
        self.knowledge_config=knowledge_config
        self.browser=bool(browser)
        self.fleet=bool(fleet)
        self.fra=bool(fra)
        self.vision=bool(vision)
        self.toolset_filter=toolset_filter
        if not self.native and any(part.casefold()==".git" for part in self.root.parts):
            raise ValueError("Choose a workspace outside repository metadata.")
        if not self.root.is_dir() or (not self.native and self.root==Path(self.root.anchor)):
            raise ValueError("Choose a project folder.")
        self.specs=({} if self.scoped or self.mode=="off"
                    else specs(self.mode,self.root,knowledge=self.knowledge,knowledge_dir=self.knowledge_dir,
                               knowledge_config=self.knowledge_config,browser=self.browser,fleet=self.fleet)
                    if connectors is None else connectors)
        self.clients={name:Client(name,spec,self.root) for name,spec in self.specs.items()}
        self.targets={}
        self.tools=[]
        self.handlers={}
        for tool,handle in attached if self.mode not in ("off","minimal") else ():
            key=tool["name"]
            self.tools.append(record("session",tool,self.targets))
            self.handlers[key]=handle
            self.targets[key]=("session",key)
        self.errors=[]
        self.closed=threading.Event()
        self.ready=threading.Event()
        self.lock=threading.Lock()
        self.loading=False
        self.local=None
        self.services={}
        self.computer=None
        self.computer_form=None
        self.remote=None
        self.approve=approve
        self.direct=direct
        self.native_files=None
        self.computer_exec=None
        self.execution=None
        self.hooks=None
        self._cancel=None
        self.standard=set()
        self.readers=None
        self.reader_names=set()
        self.catalog=None
        if self.mode in ("off","minimal"):
            self.data_operations=None
        else:
            import tesolo_data_operations
            self.data_operations=tesolo_data_operations.Adapter()

    @property
    def status(self):
        if not self.ready.is_set():return "Connecting tools…"
        label=f"{len(self.tools)} tools · {self.mode}"
        if self.scoped:
            label=f"Sandbox {self.sandbox} · /work"
            if not self.native_files or self.native_files.error:
                label+=" · access blocked"
            elif self.native_files.omitted:label+=f" · {self.native_files.omitted} omitted"
        elif self.native_files:label+=(" · direct local access" if self.direct else " · direct files · sandboxed commands")
        if self.local is not None:label+=" · portable core"
        if self.errors:label+=" · unavailable: "+", ".join(self.errors)
        return label

    def _read(self,name):
        if self.specs[name].get("installed"):return self.specs[name]["installed"]
        try:return list(self.clients[name].list().values())
        except (Unavailable,OSError):return []

    def prepare(self):
        with self.lock:
            if self.ready.is_set():return self
            if not self.loading:
                self.loading=True
                threading.Thread(target=self._connect,daemon=True,name="tools-discovery").start()
        return self

    def _minimal_allowed(self):
        allowed=set(MINIMAL_CORE)
        if self.vision:allowed.add("view_image")
        if self.browser is True:allowed.update(BROWSER_STANDARD)
        return allowed

    def _portable(self,files_only=False):
        from tesolo_core_tools import CoreTools, TOOLS, PATCH_TOOL
        self.local=CoreTools(self.root,catalog=self.tools,closed=self.closed)
        minimal_allowed=self._minimal_allowed() if self.mode=="minimal" else None
        for item in (*TOOLS,PATCH_TOOL):
            key=item["name"]
            if files_only and key not in ("workspace_read_file","workspace_write_file","workspace_patch_file"):
                continue
            if minimal_allowed is not None and key not in minimal_allowed:
                continue
            if key not in self.targets:
                self.targets[key]=(None,key)
                self.tools.append(item)
                if key in ON_DIRECT_CORE:self.standard.add(key)

    def _add(self,label,item,*,extension=False):
        meta=record(label,item,self.targets,extension=extension)
        self.targets[meta["name"]]=(label,item["name"])
        self.tools.append(meta)
        return meta["name"]

    def _connector(self,label,rows):
        spec=self.specs[label]
        if not rows:self.errors.append(label)
        if (spec.get("data_operations") and "tedata_data" not in spec.get("exclude",())
                and ("include" not in spec or "tedata_data" in spec["include"])):
            rows=self.data_operations.expand(rows,entry=spec["data_operations"])
        engine=label=="toolsengine" and not spec.get("extension")
        if engine and "include" not in spec and "exclude" not in spec:
            if not rows:
                self._portable()
            elif not any(t["name"]=="workspace_patch_file" for t in rows):
                # A patch must consume a receipt from the same reader/writer.
                # An older engine can supply its other capabilities unchanged.
                self._portable(files_only=True)
        minimal_allowed=self._minimal_allowed() if self.mode=="minimal" else None
        for item in rows:
            key=item["name"]
            if key in spec.get("exclude",()):continue
            if "include" in spec and key not in spec["include"]:continue
            if self.sandbox=="off" and (key in ("workspace_exec","test_suite") or (engine and key.startswith("sandbox_"))):
                continue
            if not self.browser and key.startswith("browser_"):continue
            if minimal_allowed is not None:
                if (label=="knowledge" and self.knowledge) or (label in ("fleet","fleet6") and self.fleet):
                    pass
                elif not engine or key not in minimal_allowed:
                    continue
            if engine:
                if self.native_files and self.services.get(key) is self.native_files:continue
                if key in self.targets and self.targets[key][0] is None:continue
                if self.mode=="on" and key not in ENGINE_STANDARD:continue
            if spec.get("workspace_sim"):
                import tesolo_toolkits
                item=tesolo_toolkits.simulation_schema(item)
            if label=="fleet6" and key.startswith("fleet_"):
                existing=self.targets.get(key)
                if existing and existing[0]=="toolsengine":
                    self.targets.pop(key,None)
                    self.tools[:]=[t for t in self.tools if t["name"]!=key]
            added=self._add(label,item,extension=spec.get("extension",False))
            if added in ON_DIRECT_CORE:self.standard.add(added)

    def _service(self,label,service,*,always=False,direct_core=None):
        minimal_allowed=self._minimal_allowed() if (self.mode=="minimal" and not self.scoped) else None
        for item in service.tools:
            raw_name=item["name"]
            if minimal_allowed is not None and raw_name not in minimal_allowed:continue
            everyday=always or raw_name in PROJECT_STANDARD
            if self.mode=="on" and not everyday:continue
            key=self._add(label,item)
            self.services[key]=service
            if (direct_core is True) or (direct_core is None and (self.scoped or label=="connected" or raw_name in ON_DIRECT_CORE)):
                self.standard.add(key)

    def set_cancel(self, event):
        self._cancel = event
        for svc in (self.execution, self.native_files, self.computer_exec, self.remote):
            if svc is not None and hasattr(svc, "cancel"):
                svc.cancel = event
        for client in self.clients.values():
            client.cancel = event

    def _native_access(self):
        from tesolo_local_files import LocalFiles
        from tesolo_execution import ComputerExecution
        self.native_files=LocalFiles(self.root,self.closed,direct_commands=self.direct)
        self._service("local",self.native_files,always=True)
        if self.direct:
            self.computer_exec=ComputerExecution(self.root,self.closed)
            self.computer_exec.cancel=self._cancel
            self._service("computer",self.computer_exec,always=True)

    def _hook_check(self,name,args):
        # Only a configured verification hook can request its own disposable copy.
        if self.execution is None:
            from tesolo_execution import Execution
            self.execution=Execution(self.root,self.closed,native=True)
        return self.execution.call(name,args)

    def _shared(self):
        from tesolo_full_tools import Readers, INDEX
        from tesolo_workspace_tools import WorkspaceTools
        from tesolo_computer_tools import ComputerFormTools, ComputerTools
        from tesolo_commands import _private_services
        self.standard.update(key for key in ON_DIRECT_CORE if key in self.targets)
        read=None
        if "workspace_read_file" in self.targets:
            read=lambda path:self._dispatch("workspace_read_file",{"path":path})
        project=WorkspaceTools(self.root,self.closed,read_file=read)
        if self.native_files:
            project.tools=[row for row in project.tools if row["name"] not in self.services]
        self._service("workspace",project)
        host=_private_services()
        if host and not self.scoped and self.fra:
            self.remote=host.remote_service(self.root,self.closed,enabled=True)
            if self.remote:
                self.remote.cancel=self._cancel
                self._service("connected",self.remote,always=True)
        if self.mode!="on":
            from tesolo_github_tools import GitHubTools
            self._service("github",GitHubTools(self.root,self.closed,approve=self.approve))
            self.readers=Readers(self.root,self.closed)
            for key,item in INDEX.items():
                name=self._add(key.split("_",1)[0],item)
                self.reader_names.add(name)
        self.computer=ComputerTools(self.root,self.closed)
        self._service("computer",self.computer,always=True)
        if self.mode!="on":
            self.computer_form=ComputerFormTools(self.root,self.closed,card=self.computer)
            if self.computer_form.tools:
                self._service("computer_form",self.computer_form)

    def _apply_toolset_filter(self):
        if self.toolset_filter is None:return
        keep=self.toolset_filter(self.tools,self.targets)
        if keep is None:return
        keep=set(keep)
        self.tools[:]=[row for row in self.tools if row["name"] in keep]
        for key in list(self.targets):
            if key not in keep:
                self.targets.pop(key,None)
                self.services.pop(key,None)
                self.handlers.pop(key,None)
                self.reader_names.discard(key)
                self.standard.discard(key)

    def _connect(self):
        try:
            if self.scoped:
                from tesolo_sandbox import FolderAccess
                self.native_files=FolderAccess(self.root,self.closed,self.sandbox,self.identity)
                if self.closed.is_set():
                    self.native_files.close()
                    return
                self._service("sandbox",self.native_files,always=True)
                return
            if self.native:self._native_access()
            if self.mode=="off" or self.root==Path(self.root.anchor):
                self._apply_toolset_filter()
                return
            # A user connector named toolsengine is additive too. It cannot
            # impersonate the built-in engine or displace portable tools.
            engine=self.specs.get("toolsengine")
            builtin=engine is not None and not engine.get("extension")
            with ThreadPoolExecutor(max_workers=5,thread_name_prefix="tools-list") as pool:
                pending={name:pool.submit(self._read,name) for name in self.clients}
                if builtin:
                    self._connector("toolsengine",pending.pop("toolsengine").result())
                else:self._portable()
                if self.closed.is_set():return
                if self.mode=="minimal":
                    if self.vision and not self.native_files and "view_image" not in self.targets:
                        from tesolo_workspace_tools import WorkspaceTools
                        ws_tools=WorkspaceTools(self.root,self.closed)
                        ws_tools.tools=[r for r in ws_tools.tools if r["name"]=="view_image"]
                        self._service("workspace",ws_tools,always=True)
                else:
                    self._shared()
                for label,result in pending.items():
                    if self.closed.is_set():return
                    self._connector(label,result.result())
            self._apply_toolset_filter()
        except Exception:
            self.errors.append("catalog")
        finally:
            self.catalog = Catalog(self.tools, self.targets)
            self.ready.set()

    def wait(self,cancelled=None):
        self.prepare()
        while not self.ready.wait(.1):
            if self.closed.is_set() or (cancelled and cancelled.is_set()):raise Unavailable("Toolset closed.")
        if self.closed.is_set():raise Unavailable("Toolset closed.")
        return self.tools

    def close(self):
        self.closed.set()
        if self.scoped and self.native_files:self.native_files.close()
        Client.close_all(self.clients.values())
        if self.computer is not None:self.computer.close()
        if self.computer_form is not None:self.computer_form.close()

    def call(self,name,args,*,text_only=False):
        if name=="shell" and "shell" not in self.targets and "computer_exec" in self.targets:
            name="computer_exec"
        if self.closed.is_set() or not isinstance(name,str) or name not in self.targets or not isinstance(args,dict):
            raise Unavailable("Choose an enabled tool and supply its arguments as an object.")
        try:
            _guard_tool_instruction_write(name, args, self.root)
        except Refused as exc:
            return dict(isError=True, content=[dict(type="text", text=str(exc))])
        dispatch=self._dispatch
        if (text_only and name=="computer_screenshot" and "computer_snapshot" in self.services
                and self.computer is not None and self.services.get(name) is self.computer):
            dispatch=lambda key,params:self._dispatch("computer_snapshot",params)
        if self.hooks:
            if self.scoped and self.native_files is not None and hasattr(self.native_files, "execute_hook"):
                run=self.native_files.execute_hook
            elif self.execution and self.execution.tools:
                run=self.execution.call
            elif self.native and self.direct and self.root!=Path(self.root.anchor):
                run=self._hook_check
            else:
                run=None
            return self.hooks.wrap(name,args,dispatch,execute=run)
        return dispatch(name,args)

    def _dispatch(self,name,args):
        if self.closed.is_set():raise Unavailable("Toolset closed.")
        label,key=self.targets[name]
        if name in self.handlers:
            return dict(content=[dict(type="text",text=self.handlers[name](key,args))])
        if label is None:
            return self.local.call(key,args)
        if name in self.services:
            if self.services[name] is self.remote:
                from tesolo_commands import _private_services
                if not self.fra or _private_services().remote_service(self.root,self.closed,enabled=self.fra) is None:
                    raise Unavailable("Remote tools were disconnected.")
                if self.native_files and key=="connected_computer_status":
                    result=self.remote.call(key,args)
                    if not result.get("isError"):
                        block=result["content"][0]
                        block["text"]=json.dumps(dict(localComputer=self.native_files.capabilities(),
                                                     remoteConnect=json.loads(block["text"])))
                    return result
            return self.services[name].call(key,args)
        if name in self.reader_names:
            return self.readers.call(key,args)
        if self.specs[label].get("workspace_sim"):
            import tesolo_toolkits
            args=tesolo_toolkits.simulation_args(self.root,args)
        if self.specs[label].get("data_operations") and self.data_operations is not None:
            key,args=self.data_operations.route(key,args)
        return self.clients[label].call(key,args)

    def run(self,name,args,*,vision=False):
        try:
            if self.closed.is_set() or not isinstance(args,dict):raise Unavailable("Supply the tool arguments as an object.")
            if name==FIND:return self._find(args)
            text_only=not bool(vision)
            if name==CALL:
                if set(args)-{"name","arguments"}:raise Unavailable("Use name and arguments.")
                row=self.catalog.rows.get(args.get("name")) if self.catalog and isinstance(args.get("name"),str) else None
                if row:args=dict(args,arguments=arguments_by_schema(args.get("arguments",{}),row.get("inputSchema")))
                return as_text(self.call(args.get("name"),args.get("arguments",{}),text_only=text_only),
                               include_images=bool(vision))
            target_name=("computer_exec" if (name=="shell" and "shell" not in getattr(self,"targets",{})
                         and "computer_exec" in getattr(self,"targets",{})) else name)
            row=self.catalog.rows.get(target_name) if self.catalog and isinstance(target_name,str) else None
            if row:args=arguments_by_schema(args,row.get("inputSchema"))
            return as_text(self.call(name,args,text_only=text_only),include_images=bool(vision))
        except Unavailable as exc:return ToolFailure("Tool unavailable: "+str(exc))
        except (TypeError,ValueError,KeyError,OverflowError):
            # A connector may raise on an argument mismatch instead of returning
            # an MCP error. Provide schema hints without exposing raw secrets/tracebacks.
            target_name=args.get("name") if (name==CALL and isinstance(args,dict)) else name
            target_args=args.get("arguments",{}) if (name==CALL and isinstance(args,dict)) else args
            row=(self.catalog.rows.get(target_name) if self.catalog and isinstance(target_name,str) else None)
            if row and isinstance(row.get("inputSchema"),dict):
                errs=validate_tool_call(target_name,target_args,{target_name:row["inputSchema"]})
                if errs:
                    return ToolFailure("Tool error ("+target_name+"): "+" ".join(errs[:3]))
            return ToolFailure("Tool error. Check the argument names and types against the tool schema. "
                               "Verify any effects before repeating an action.")
        except (OSError,RuntimeError) as exc:
            return ToolFailure(f"Tool execution error ({type(exc).__name__}). Verify workspace state and continue.")

    def _find(self,args):
        query=args.get("query","")
        offset=args.get("offset",0)
        schema_offset=args.get("schemaOffset",0)
        if (set(args)-{"query","offset","schemaOffset"} or not isinstance(query,str)
                or type(offset) is not int or offset<0 or type(schema_offset) is not int or schema_offset<0):
            raise Unavailable("Use a search phrase and an optional nonnegative offset.")
        self.wait()
        words = query.strip()
        found = self.catalog.search(query)
        if schema_offset and not (len(found)==1 and query.strip()==found[0] and offset==0):
            raise Unavailable("Use the exact tool name and schemaOffset for the next part of a large schema.")
        items=[]
        length=0
        for key in found[offset:offset+(5 if words else 24)]:
            row = self.catalog.rows[key]
            value=dict(name=row["name"],description=row["description"][:250])
            if words:
                encoded=json.dumps(row["inputSchema"],ensure_ascii=False,separators=(",",":"))
                if len(encoded)>20_000 or schema_offset:
                    if schema_offset>=len(encoded):
                        raise Unavailable("Schema offset is outside this tool's definition.")
                    # Schema text can contain JSON escape sequences. Size the
                    # serialized part, keeping enough room for the result envelope.
                    chunk=encoded[schema_offset:schema_offset+8500]
                    value.update(schemaText=chunk,schemaOffset=schema_offset)
                    end=schema_offset+len(chunk)
                    if end<len(encoded):
                        value.update(nextSchemaOffset=end,
                                     hint="Search this exact name with schemaOffset=nextSchemaOffset. Join schemaText parts.")
                else:
                    value["inputSchema"]=row["inputSchema"]
            length+=len(json.dumps(value))
            if items and length>8000:break
            items.append(value)
        page=dict(total=len(found),tools=items)
        if offset+len(items)<len(found):page["nextOffset"]=offset+len(items)
        if not words:page["hint"]="Search the exact name for its input schema."
        return json.dumps(page,ensure_ascii=False,separators=(",",":"))

    def model_functions(self, *, max_direct=None):
        """Keep large tool definitions out of the model's context until requested."""
        rows=self.wait()
        cap=max_direct if (type(max_direct) is int and max_direct>0) else DEFAULT_MAX_DIRECT
        use_discovery=(
            (self.mode not in ("off","minimal") and len(rows)>cap)
            or (type(max_direct) is int and max_direct>0 and len(rows)>max_direct)
        )
        if not use_discovery:return self.functions()
        by_name={row["name"]:row for row in rows}
        direct=[]
        seen=set()
        for key in ON_DIRECT_CORE:
            if key in by_name and (key in self.standard or key in self.handlers):
                direct.append(by_name[key])
                seen.add(key)
        for row in rows:
            key=row["name"]
            if key not in seen and (key in self.standard or key in self.handlers):
                direct.append(row)
                seen.add(key)
        if len(direct)>cap:
            direct=direct[:cap]
        topics=", ".join(dict.fromkeys(label or "toolsengine" for label,_ in self.targets.values()))
        helpers=[
            dict(name=FIND,description=f"Search all {len(rows)} installed tools by words, connector or exact name. "
                 "Use an empty query to browse. Search an exact tool name to inspect its arguments. "
                 "Connectors include "+topics[:340]+".",
                 inputSchema=dict(type="object",additionalProperties=False,properties=dict(
                     query=dict(type="string"),offset=dict(type="integer",minimum=0),
                     schemaOffset=dict(type="integer",minimum=0,description="Continue a large schema on request.")))),
            dict(name=CALL,description=f"Call a tool found with {FIND}. Supply its exact name and the arguments object matching its input schema.",
                 inputSchema=dict(type="object",required=["name","arguments"],additionalProperties=False,
                 properties=dict(name=dict(type="string"),arguments=dict(type="object",additionalProperties=True))))
        ]
        return self._functions([*direct,*helpers])

    def functions(self):
        return self._functions(self.wait())

    @staticmethod
    def _functions(rows):
        return [dict(type="function",function=dict(name=t["name"],description=t["description"][:800],
            parameters=t["inputSchema"])) for t in rows]


def serve(box):
    """Expose only the tools of this process's workspace and selected profile."""
    inp,out=sys.stdin.buffer,sys.stdout.buffer
    try:
        while True:
            try:req=read_message(inp)
            except (ValueError,RecursionError):
                out.write(wire(dict(jsonrpc="2.0",id=None,error=dict(code=-32700,message="Invalid message."))))
                out.flush()
                continue
            if not isinstance(req,dict) or "id" not in req:continue
            response=dict(jsonrpc="2.0",id=req["id"])
            try:
                method=req.get("method")
                params=req.get("params") or {}
                if not isinstance(params,dict):raise ValueError
                if method=="initialize":
                    requested=params.get("protocolVersion")
                    version=requested if requested in ("2024-11-05","2025-03-26",VERSION,"2025-11-25") else VERSION
                    result=dict(protocolVersion=version,capabilities=dict(tools={}),
                                serverInfo=dict(name="ToolsEngine",version="1.0"))
                    box.prepare()
                elif method=="ping":result={}
                elif method=="tools/list":
                    offset=int(params.get("cursor","0"))
                    rows=box.wait()
                    if offset<0 or offset>len(rows):raise ValueError
                    result=dict(tools=rows[offset:offset+100])
                    if offset+100<len(rows):result["nextCursor"]=str(offset+100)
                elif method=="tools/call":
                    box.wait()
                    try:result=box.call(params.get("name",""),params.get("arguments",{}))
                    except Unavailable as exc:
                        result=dict(content=[dict(type="text",text=str(exc))],isError=True)
                else:raise LookupError
                response["result"]=result
            except LookupError:
                response["error"]=dict(code=-32601,message="Unknown method.")
            except (ValueError,TypeError):
                response["error"]=dict(code=-32602,message="Invalid arguments.")
            out.write(wire(response))
            out.flush()
    except EOFError:pass


def _watch_peer(box):
    # If the caller disappears during a blocking tool, the next write could
    # be minutes away. Watch only the reply pipe. A closed stdin alone is
    # normal when a caller sends a complete batch of requests and waits.
    if not hasattr(select,"poll"):return
    try:
        fd=sys.stdout.fileno()
        mode=os.fstat(fd).st_mode
        if not (stat.S_ISFIFO(mode) or stat.S_ISSOCK(mode)):return
        poller=select.poll()
        poller.register(fd,select.POLLHUP|select.POLLERR)
    except (OSError,ValueError):return
    def watch():
        while not box.closed.wait(.1):
            if poller.poll(0):
                box.close()
                return
    thread=threading.Thread(target=watch,daemon=True,name="tools-pipe")
    thread.start()
    return thread


def run_cli(args):
    """Keep cancellation local to both the standalone and bundled tool commands."""
    previous={}
    stopping=False
    box=watcher=None
    def interrupt(signum,_frame):
        nonlocal stopping
        if not stopping:
            stopping=True
            raise SystemExit(128+signum)
    try:
        if threading.current_thread() is threading.main_thread():
            for sig in tuple(s for s in (signal.SIGINT,getattr(signal,"SIGHUP",None),signal.SIGTERM) if s is not None):
                previous[sig]=signal.signal(sig,interrupt)
        if args.tools_mcp or args.tools is not None:
            sb = getattr(args, "sandbox", "off") or "off"
            kb_dir = getattr(args, "knowledge_dir", None)
            kb_cfg = getattr(args, "knowledge_config", None)
            kb = bool(getattr(args, "knowledge", False) or kb_dir or kb_cfg)
            br = getattr(args, "browser", None)
            fl = bool(getattr(args, "fleet", False))
            fr = bool(getattr(args, "fra", False))
            vis = bool(getattr(args, "vision", False))
            raw_mode = bool(getattr(args, "raw", False))
            ws_dir = args.workspace or Path.cwd()
            mode_val = args.tools or "on"
            ts_filter = None
            ts_name = getattr(args, "toolset", None)
            if ts_name:
                import tesolo_toolbuilder as tb
                resolved = tb.resolve_toolset(ts_name, workspace=ws_dir, vision=vis)
                mode_val = resolved.toolbox_mode
                ts_filter = tb.make_toolbox_filter(resolved)
                if resolved.needs_browser and br is None:br = True
                if resolved.needs_knowledge:kb = True
                if resolved.needs_fleet:fl = True
            is_direct = raw_mode or (not args.tools_mcp and not getattr(args,"provider",None) and not (getattr(args,"endpoint",None) and mode_val=="off"))
            box=ToolBox(ws_dir,mode_val,
                        direct=is_direct,native=raw_mode or is_direct,
                        sandbox=sb,knowledge=kb,knowledge_dir=kb_dir,knowledge_config=kb_cfg,
                        browser=bool(br),fleet=fl,fra=fr,vision=vis,toolset_filter=ts_filter)
        if args.tools_mcp:
            from tesolo_hooks import bridge_hooks
            box.hooks=bridge_hooks(box.root)
            watcher=_watch_peer(box)
            return serve(box)
        _list_tools(args,box)
        sys.stdout.flush()
    except BrokenPipeError:
        # Prevent a second flush at shutdown from printing a traceback.
        try:sys.stdout.close()
        except BrokenPipeError:pass
    finally:
        stopping=True
        try:
            if box is not None:box.close()
            if watcher is not None:watcher.join()
        finally:
            for sig,old in previous.items():signal.signal(sig,old)


def _list_tools(args,box):
    """Listing profile names never launches a connector or opens a saved session."""
    result={"modes":modes()}
    if box is not None:
        result.update(mode=box.mode,tools=box.wait(),status=box.status,unavailable=box.errors)
    if args.json:print(json.dumps(result,ensure_ascii=False))
    else:
        print("Toolsets  ·  "+"  ".join(result["modes"]))
        if "tools" in result:
            print(result["status"])
            for row in result["tools"]:print(row["name"])
