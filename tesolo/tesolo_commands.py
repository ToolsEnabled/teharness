"""Native chat commands. The caller owns conversation state and applies successful changes."""

from __future__ import annotations

from dataclasses import dataclass, field
import hashlib
import os
from pathlib import Path
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
import time


COMMANDS = ("/agents.md", "/agentsmd", "/amend", "/project-list", "/project", "/proj", "/workspace")
COMMAND_HELP = (
    ("Workspace", "/workspace shows the current folder. /workspace PATH switches to an existing folder and starts a fresh chat. /workspace back returns to the previous folder."),
    ("Project", "/project-list shows available folders. /project NAME or /project 2 chooses one. /project off returns to the previous workspace."),
    ("Instructions", "/agents.md opens the instruction file in your editor. Use /agents.md view to read it here or /agents.md status to check the file."),
)
_LOCAL_HELP = (("System prompt", "/system-prompt shows the editable template. /system-prompt edit opens it in your editor. Changes apply on the next message."),
               ("Depth", "/depth 1 through /depth 16 chooses how many local passes to run. /depth auto lets the service choose. /depth preset follows the current preset."),)


def _private_services():
    from tesolo_command_services import Services
    return Services()


def available_commands(private=False, local=True):
    extra = _private_services() if private else None
    return COMMANDS + (("/depth","/system-prompt") if local else ()) + (extra.names(local) if extra else ())


def available_help(private=False, local=True):
    extra = _private_services() if private else None
    return COMMAND_HELP + (_LOCAL_HELP if local else ()) + (extra.help(local) if extra else ())


def service_menu(private=False, local=True):
    extra = _private_services() if private else None
    return extra.menu(local) if extra else (set(), {}, {})


@dataclass(frozen=True)
class CommandResult:
    message: str
    changes: dict = field(default_factory=dict)


def _plain(value):
    """Keep local output readable without letting file contents change the terminal."""
    text = str(value).replace("\r\n", "\n")
    return "".join(c for c in text if c in "\n\t" or c.isprintable())


def _require_idle(busy):
    if busy:
        raise ValueError("Finish the current turn or use /stop before changing this setting.")


class CommandJob:
    """One foreground child, polled by the app. A service result never becomes a chat message."""

    def __init__(self, argv, result, *, interactive=False, env=None, timeout=None):
        self.interactive = interactive
        self._finish = result
        self._deadline = time.monotonic() + timeout if timeout else None
        self._cancel = ""
        self._done = None
        self._tty = None
        self._output = None if interactive else tempfile.TemporaryFile(mode="w+b")
        try:
            if interactive:
                self._give_terminal()
            self.process = subprocess.Popen(
                [str(arg) for arg in argv], env=env, shell=False,
                stdin=None if interactive else subprocess.DEVNULL,
                stdout=self._output, stderr=None if interactive else subprocess.DEVNULL)
        except BaseException:
            self._release()
            raise

    def _give_terminal(self):
        if os.name != "posix" or not sys.stdin.isatty() or not sys.stdout.isatty():
            return
        try:
            import termios
        except ImportError:
            return
        fd = sys.stdin.fileno()
        self._tty = fd, termios.tcgetattr(fd)
        settings = termios.tcgetattr(fd)
        settings[0] |= termios.ICRNL
        settings[1] |= termios.OPOST | termios.ONLCR
        settings[3] |= termios.ICANON | termios.ECHO | termios.ISIG
        termios.tcsetattr(fd,termios.TCSADRAIN,settings)
        sys.stdout.write("\033[?1006l\033[?1002l\033[?1000l\033[?2004l\033[0m\033[?25h\033[2J\033[H")
        sys.stdout.flush()

    def _release(self):
        if self._output is not None:
            self._output.close()
            self._output = None
        if self._tty:
            try:
                import termios
            except ImportError:
                return
            fd, settings = self._tty
            self._tty = None
            try:
                termios.tcsetattr(fd,termios.TCSADRAIN,settings)
            except (OSError,termios.error):
                pass

    def cancel(self):
        if self.process.poll() is None:
            self._cancel = self._cancel or "Command cancelled. Check its status before trying again."
            self.process.terminate()
            self._deadline = time.monotonic() + 4

    def close(self):
        if self._done is None:
            self.cancel()
            try:
                self.process.wait(timeout=4)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
            finally:
                self._release()
            self._done = CommandResult("Command closed.")

    def poll(self):
        if self._done is not None:
            return self._done
        code = self.process.poll()
        if code is None:
            if self._deadline is not None and time.monotonic() >= self._deadline:
                if self._cancel:
                    self.process.kill()
                else:
                    self._cancel = "Command timed out. Check its status before trying again."
                    self.cancel()
            return None
        try:
            raw = ""
            if self._output:
                self._output.seek(0)
                raw = self._output.read().decode("utf-8", "replace")
            self._done = CommandResult(self._cancel) if self._cancel else self._finish(code,raw)
        except (ValueError, TypeError, KeyError, OSError, RecursionError, OverflowError):
            self._done = CommandResult("Could not verify this result. Check the current status before retrying.")
        finally:
            self._release()
        return self._done


def _editor():
    for key in ("VISUAL", "EDITOR"):
        raw = os.environ.get(key, "").strip()
        if raw:
            args = shlex.split(raw, posix=os.name != "nt")
            if args and shutil.which(args[0]):
                return args
    for program in ("nano", "vim", "vi", "notepad.exe"):
        path = shutil.which(program)
        if path:
            return [path]
    raise ValueError("Set EDITOR or VISUAL to an installed text editor.")


def _instructions(path):
    if path.is_symlink():
        raise ValueError("Choose an instruction file inside the selected folder.")
    flags = os.O_RDONLY | getattr(os,"O_NOFOLLOW",0) | getattr(os,"O_NONBLOCK",0)
    try:
        with os.fdopen(os.open(path,flags),"rb") as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                raise ValueError("The instruction path must be a regular file.")
            return stream.read()
    except FileNotFoundError:
        return None
    except OSError as exc:
        raise ValueError("Cannot read the selected instruction file.") from exc


MAX_ONBOARDING_TOKENS = 12500
MAX_ONBOARDING_BYTES = 30000
MAX_WORKSPACE_AGENTS_BYTES = 12288
MAX_ANCESTOR_AGENTS_BYTES = 65536
_MAX_CONTEXT_BYTES = MAX_ONBOARDING_BYTES
_AGENTS_FILENAMES = ("AGENTS.override.md", "AGENTS.md", "agents.md")
_GLOBAL_FILENAMES = ("GLOBAL.md", "global.md")


def _find_named_file(folder, names):
    try:
        entries = {entry.name.casefold(): entry.name for entry in os.scandir(folder)}
    except OSError:
        return None
    for candidate in names:
        actual = entries.get(candidate.casefold())
        if actual:
            p = folder / actual
            try:
                if p.is_file() and not p.is_symlink():
                    return p
            except OSError:
                continue
    return None


def _git_root(start):
    cur = start
    for folder in (cur, *cur.parents):
        try:
            if (folder / ".git").exists():
                return folder
        except OSError:
            break
    return None


def agents_md_paths(workspace, *, sandbox="off"):
    """Discover AGENTS.md files TESolo-style: git root down to workspace when sandbox is off,
    or strictly inside workspace when sandbox is restricted/full."""
    if not workspace:
        return []
    ws = Path(workspace).expanduser().resolve()
    if sandbox != "off":
        hit = _find_named_file(ws, _AGENTS_FILENAMES)
        return [hit] if hit else []
    stop = _git_root(ws)
    chain = []
    home = Path.home().resolve()
    for folder in (ws, *ws.parents):
        chain.append(folder)
        if stop is not None and folder == stop:
            break
        if stop is None and (folder == home or folder == folder.parent or len(chain) >= 6):
            break
    found = []
    seen = set()
    for folder in reversed(chain):
        hit = _find_named_file(folder, _AGENTS_FILENAMES)
        if hit is not None:
            resolved_hit = hit.resolve()
            # Skip oversized (>64 KiB) historical ancestor AGENTS.md archives strictly above workspace.
            if folder != ws:
                try:
                    if resolved_hit.stat().st_size > MAX_ANCESTOR_AGENTS_BYTES:
                        continue
                except OSError:
                    continue
            key = str(resolved_hit)
            if key not in seen:
                seen.add(key)
                found.append(hit)
    return found


def global_md_path(workspace=None, *, sandbox="off"):
    """Resolve owner-managed GLOBAL.md, respecting sandbox boundaries."""
    if sandbox != "off":
        if not workspace:
            return None
        return _find_named_file(Path(workspace).expanduser().resolve(), _GLOBAL_FILENAMES)
    candidates = []
    env = os.environ.get("TESOLO_GLOBAL_MD", "").strip()
    if env:
        candidates.append(Path(env).expanduser())
    if workspace is not None:
        ws = Path(workspace).expanduser().resolve()
        home = Path.home().resolve()
        for folder in (ws, *ws.parents):
            hit = _find_named_file(folder, _GLOBAL_FILENAMES)
            if hit is not None:
                candidates.append(hit)
                break
            if folder == home or folder == folder.parent:
                break
    candidates.append(Path.home() / "agents" / "GLOBAL.md")
    xdg = os.environ.get("XDG_CONFIG_HOME", "").strip()
    cfg = Path(xdg).expanduser() if xdg.startswith("/") else Path.home() / ".config"
    candidates.append(cfg / "tesolo" / "GLOBAL.md")
    tesolo = os.environ.get("TESOLO_HOME", "").strip()
    if tesolo:
        candidates.append(Path(tesolo).expanduser() / "GLOBAL.md")
    candidates.append(Path.home() / ".tesolo" / "GLOBAL.md")
    for path in candidates:
        try:
            if path.is_file() and not path.is_symlink():
                return path
        except OSError:
            continue
    return None


def read_context_file(path, *, max_bytes=_MAX_CONTEXT_BYTES):
    """Read one instruction file as text, or '' when absent/unreadable. Never follows links."""
    try:
        if path.is_symlink() or not path.is_file():
            return ""
        raw = _instructions(path)
    except (ValueError, OSError):
        return ""
    if not raw:
        return ""
    truncated = False
    if max_bytes and len(raw) > max_bytes:
        raw = raw[:max_bytes]
        truncated = True
    text = _plain(raw.decode("utf-8", "replace")).strip()
    if truncated and text:
        text += "\n[... truncated to context file limit ...]"
    return text


class Commands:
    def __init__(self, sid, *, workspace=None, window=None, state=None, private=False,
                 local=True, simulation=False, services=None, project_root=None, port=None, tools_enabled=False):
        self.sid = str(sid)
        self.workspace = Path(workspace).expanduser().resolve() if workspace else None
        self.window = window
        self.state = dict(state or {})
        self.local = local
        self.port = port if port is not None else getattr(window,"port",None)
        self.tools_enabled = tools_enabled
        self.simulation = simulation
        self.services = services if services is not None else (_private_services() if private else None)
        self._root = project_root or self.state.get("project_root") or os.environ.get("TESOLO_PROJECT_ROOT")

    def depth(self):
        """Resolve local request depth. None means the service chooses its own default."""
        if not self.local:
            return None
        raw = self.state.get("depth")
        if raw in (None,"preset"):
            raw = self.window.record().get("depth") if self.window and not self.simulation else None
            if raw is None or raw=="":
                return 1
        if str(raw).strip().lower()=="auto":
            return None
        if str(raw).isdecimal() and 1<=int(raw)<=16:
            return int(raw)
        return 1

    def _depth(self, arg):
        if not self.local:
            raise ValueError("Depth applies to a local model.")
        value = arg.lower()
        if value in ("", "status"):
            actual = self.depth()
            source = "preset" if self.state.get("depth") in ("preset",None) else "chat"
            return CommandResult(f"Depth · {actual or 'auto'} · {source}")
        if value in ("off","auto","none","reset","default"):
            value = "auto"
        elif value in ("preset","inherit"):
            value = "preset"
        elif value.isdecimal() and 1<=int(value)<=16:
            value = int(value)
        else:
            raise ValueError("Use /depth 1 through 16, /depth auto or /depth preset.")
        return CommandResult(f"Depth · {value} from the next turn.", {"depth":value})

    def _project_root(self):
        if self._root:
            return Path(self._root).expanduser().resolve()
        folders = Path.home()/"agents"
        return folders if folders.is_dir() else self.workspace or Path.cwd()

    def _project_file(self, folder):
        names = getattr(self.services,"instructions",("AGENTS.md",))
        return next((folder/name for name in names if (folder/name).is_file()),folder/"AGENTS.md")

    def _projects(self, root):
        if not root.is_dir():
            return []
        try:
            return sorted((d for d in root.iterdir() if not d.name.startswith(".") and
                           not d.is_symlink() and d.is_dir() and self._project_file(d).is_file()
                           and not self._project_file(d).is_symlink()),key=lambda p:(p.name.casefold(),p.name))
        except OSError as exc:
            raise ValueError("Cannot list this project directory.") from exc

    def _project(self, arg, busy):
        root = self._project_root()
        current = self.state.get("project")
        if arg.lower() in ("list","ls"):
            paths = self._projects(root)
            rows = [f"Projects · {_plain(root)}"]
            for i,path in enumerate(paths,1):
                rows.append(f"{i}. {_plain(path.name)}" + ("  ·  current" if path.name==current else ""))
            if not paths:
                rows.append("No folders with an AGENTS.md file here yet.")
            return CommandResult("\n".join(rows))
        if arg.lower() in ("", "status"):
            return CommandResult(f"Project · {_plain(current or 'none')}\nFolder · {_plain(self.workspace or root)}")
        _require_idle(busy)
        if arg.lower() in ("off","root","none","back"):
            original = self.state.get("project_previous", str(self.workspace) if self.workspace else None)
            return CommandResult("Project closed. Previous workspace restored.",
                                 dict(project=None, workspace=original, project_root=str(root),project_previous=original))
        name = arg[1:-1] if len(arg)>1 and arg[0] in ("'",'"') and arg[-1]==arg[0] else arg
        if not name or any(ord(c)<32 for c in name):
            raise ValueError("Choose a project from /project-list.")
        dest = Path(name).expanduser()
        if not dest.is_absolute():
            if dest.name != name or name in (".",".."):
                raise ValueError("Use a project name, number or absolute directory path.")
            dest = root/name
            if not dest.is_dir() and name.isdecimal():
                candidates = self._projects(root)
                if not 1<=int(name)<=len(candidates):
                    raise ValueError("Choose a number from /project-list.")
                dest = candidates[int(name)-1]
        if dest.is_symlink() or not dest.is_dir() or dest.resolve()==Path(dest.resolve().anchor):
            raise ValueError("Choose an existing project directory.")
        dest = dest.resolve(strict=True)
        instructions = _instructions(self._project_file(dest))
        changes = dict(project=dest.name,workspace=str(dest),project_root=str(root),
                       project_previous=(self.state.get("project_previous") if current else
                                         str(self.workspace) if self.workspace else None))
        note = "Instructions available for the next turn." if instructions and instructions.strip() else "No instructions in this folder."
        return CommandResult(f"Project · {_plain(dest)}\n{note}",changes)

    def instructions(self):
        """Only a project the user explicitly selected supplies project context."""
        if not self.workspace or self.workspace.name != self.state.get("project"):
            return ""
        if str(self.workspace) != self.state.get("workspace"):
            return ""
        return read_context_file(self._project_file(self.workspace))

    def context_files(self, *, sandbox="off"):
        """Read AGENTS.md first (TESolo directory chain), then GLOBAL.md, respecting sandbox."""
        from tesolo_context import _utf8_clip, deduplicate_markdown_sections
        raw_local: list[str] = []
        raw_anc: list[str] = []
        ws = self.workspace
        for path in agents_md_paths(ws, sandbox=sandbox):
            text = read_context_file(path, max_bytes=MAX_WORKSPACE_AGENTS_BYTES)
            if not text:
                continue
            is_local = (ws is not None and path.parent.resolve() == ws)
            if is_local:
                raw_local.append(text)
            else:
                raw_anc.append(text)
        seen_hashes: set[str] = set()
        local_parts = [d for t in raw_local if (d := deduplicate_markdown_sections(t, seen_hashes))]
        local_joined = _utf8_clip("\n\n".join(local_parts), MAX_WORKSPACE_AGENTS_BYTES) if local_parts else ""
        rem = MAX_WORKSPACE_AGENTS_BYTES - len(local_joined.encode("utf-8")) - (2 if local_joined else 0)
        anc_parts = [d for t in raw_anc if (d := deduplicate_markdown_sections(t, seen_hashes))] if rem > 64 else []
        if anc_parts and rem > 64:
            anc_joined = _utf8_clip("\n\n".join(anc_parts), rem)
            agents = (anc_joined + ("\n\n" + local_joined if local_joined else "")).strip()
        else:
            agents = local_joined
        owner = global_md_path(self.workspace, sandbox=sandbox)
        global_text = read_context_file(owner, max_bytes=MAX_ONBOARDING_BYTES) if owner else ""
        return agents, global_text

    def _system_prompt(self,arg,busy):
        from tesolo_chat import prompt_path, prompt_text, prompt_sections, DEFAULT_TEMPLATE
        path=prompt_path().resolve()
        option=arg.lower() or "view"
        if option in ("path","status"):return CommandResult(_plain(path))
        if option=="view":return CommandResult(_plain(path)+"\n\n"+_plain(prompt_text()))
        if option!="edit":raise ValueError("Use /system-prompt view, edit or path.")
        _require_idle(busy)
        if self.simulation:return CommandResult("Simulation only. The editor stayed closed.")
        editor=_editor()
        path.parent.mkdir(parents=True,mode=0o700,exist_ok=True)
        if not path.exists():
            with os.fdopen(os.open(path,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600),"w",encoding="utf-8") as f:
                f.write(DEFAULT_TEMPLATE)
        if not path.is_file():raise ValueError("Choose a regular system prompt file.")
        def edited(code,raw):
            if code:return CommandResult("Editor failed. Check your prompt file.")
            try:prompt_sections(prompt_text())
            except ValueError as exc:return CommandResult(str(exc))
            return CommandResult("TESolo will read this prompt on the next message.")
        return CommandJob([*editor,str(path)],edited,interactive=True)

    def _agents(self, arg, busy):
        args = arg.lower().split()
        scope = self.workspace or Path.home()
        if "home" in args:
            args.remove("home")
            scope = Path.home()
        action = args[0] if len(args)==1 else ("edit" if not args else "invalid")
        path = scope/"AGENTS.md"
        if action not in ("status","view","edit","open"):
            raise ValueError("Use /agents.md edit, view or status. Add home for your home folder.")
        if action in ("edit","open"):
            _require_idle(busy)
            if path.is_symlink() or ((path.exists() and not path.is_file()) or not scope.is_dir()):
                raise ValueError("Choose a regular instruction file in an existing folder.")
            if self.simulation:
                return CommandResult("Simulation only. The editor stayed closed.")
            def edited(code, _raw):
                return CommandResult("Editor closed." if code==0 else "The editor could not finish. Check your file.")
            return CommandJob([*_editor(),str(path)],edited,interactive=True)
        raw = _instructions(path)
        if raw is None:
            return CommandResult(f"No instruction file at {_plain(path)}.")
        if action=="view":
            return CommandResult(_plain(raw.decode("utf-8","replace")) or "The instruction file is empty.")
        return CommandResult(f"{_plain(path)}\n{len(raw):,} bytes · SHA-256 {hashlib.sha256(raw).hexdigest()[:12]}")

    def command(self,line,*,busy=False):
        match = re.fullmatch(r"/([\w.-]+)(?:\s+([\s\S]*))?", line.strip())
        if not match:
            return None
        name, arg = match[1].lower(), (match[2] or "").strip()
        if name=="system-prompt" and self.local:
            return self._system_prompt(arg,busy)
        if name in ("agents.md","agentsmd","amend"):
            return self._agents(arg,busy)
        if name=="workspace":
            current=self.workspace or Path.cwd()
            previous=self.state.get("workspace_previous")
            if arg.lower() in ("","status","list","ls"):
                return CommandResult("Workspace  "+_plain(current)+("\nPrevious  "+_plain(previous) if previous else "")+
                    "\n/workspace PATH switches folders and starts a fresh chat.")
            if busy:raise ValueError("Finish this turn or use /stop before switching folders.")
            if arg.lower()=="back":
                if not previous:raise ValueError("There is no previous workspace in this session.")
                arg=previous
            elif arg.lower().startswith("add "):
                arg=arg[4:].strip()
            if len(arg)>1 and arg[0] in ("'",'"') and arg[-1]==arg[0]:arg=arg[1:-1]
            if not arg or not arg.isprintable():raise ValueError("Use /workspace with an existing folder.")
            try:dest=(current/Path(arg).expanduser()).resolve(strict=True)
            except (OSError,RuntimeError):
                raise ValueError("Choose an existing workspace folder.") from None
            if not dest.is_dir() or (not self.local and dest==Path(dest.anchor)):
                raise ValueError("Choose an existing project folder.")
            if dest==current:return CommandResult("Already in "+_plain(dest))
            return CommandResult("New chat in "+_plain(dest),dict(
                workspace=str(dest),workspace_previous=str(current),project=None,project_previous=None,project_root=None))
        if name in ("project","proj","project-list"):
            if name=="project-list" and arg:
                raise ValueError("Use /project-list to list project folders.")
            return self._project("list" if name=="project-list" else arg,busy)
        if name=="depth":
            return self._depth(arg)
        if self.services is not None and "/"+name in self.services.names(self.local):
            if self.simulation:
                return CommandResult("Simulation only. No service was contacted.")
            return self.services.dispatch(self,name,arg,busy=busy)
        return None
