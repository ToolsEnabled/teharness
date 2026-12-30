"""Separate direct local processes from disposable test runs."""
from __future__ import annotations

from functools import lru_cache
import json
import math
import os
from pathlib import Path
import re
import selectors
import shlex
import stat
import subprocess
import sys
import tempfile
import threading
import time

from tesolo_core_tools import CoreTools, MIB, PROTECTED_INSTRUCTIONS, Refused, _check, _number, _parts, _read, _spec, guard_instruction_write

TOOL=_spec("workspace_exec",
    "Run an isolated test in a disposable Linux copy. No network, hidden files, linked files "
    "or saved changes. This cannot check the real computer's files or permissions.",
    dict(command=dict(type="string",minLength=1,maxLength=16384),
         cwd=dict(type="string",default=".",description="Workspace-relative folder to copy and run in."),
         timeoutMs=dict(_number(0,2147483647,60000),description="Time limit in milliseconds. Zero disables it.")),
    "command")
TOOL["annotations"].update(readOnlyHint=False,destructiveHint=False,openWorldHint=False)
DIRECT=_spec("computer_exec",
    "Run a command directly on this computer as the current OS user. "
    "Pass either a shell command string (command, executed via /bin/sh -c) or an executable argument list (argv, no shell). "
    "Environment and filesystem changes are real. Use cwd to run in any accessible directory.",
    dict(command=dict(type="string",minLength=1,maxLength=32768,
                      description="Shell command string executed via /bin/sh -c, e.g. 'git status && pytest -q'."),
         argv=dict(type="array",items=dict(type="string"),minItems=1,
                   description="Program followed by literal arguments (no shell), e.g. ['git', 'status']."),
         cwd=dict(type="string",default=".",description="Absolute path, ~/ or relative to the starting directory."),
         timeoutMs=dict(_number(0,2147483647,0),description="Optional timeout in milliseconds. Zero waits until completion.")))
DIRECT["annotations"].update(readOnlyHint=False,destructiveHint=True,openWorldHint=True)
# Existing MCP clients and saved hooks keep their original disposable command.
TEST_SUITE=dict(TOOL,name="test_suite")
SCHEMA={item["name"]:item for item in (TOOL,TEST_SUITE)}
WRAPPER="/usr/bin/bwrap"
LIMIT="/usr/bin/prlimit"
OUTPUT=14_000
MAX_FILES=12000
MAX_TOTAL=64*MIB


def _options(cwd="/work"):
    # Never bind the workspace, home, display, local sockets, or host devices.
    options=[WRAPPER,"--unshare-all","--unshare-user","--disable-userns",
             "--new-session","--die-with-parent","--cap-drop","ALL","--clearenv"]
    for part in ("bin","lib","lib64","include","share/nodejs","share/python3",
                 "share/perl","share/perl5","share/cmake","share/pkgconfig"):
        path="/usr/"+part
        if os.path.isdir(path):
            options.extend(["--ro-bind",path,path])
            if part in ("bin","lib","lib64"):
                options.extend(["--symlink","usr/"+part,"/"+part])
    # Debian's awk points into /etc/alternatives. Resolve only these aliases
    # inside the isolated filesystem, keeping host configuration out of it.
    for name in ("awk","nawk"):
        link="/etc/alternatives/"+name
        target=os.path.realpath(link)
        if (target in ("/usr/bin/mawk","/usr/bin/gawk","/usr/bin/original-awk")
                and os.path.isfile(target)):
            options.extend(["--symlink",target,link])
    return [*options,"--dev","/dev","--proc","/proc",
            "--size",str(64*MIB),"--tmpfs","/tmp",
            "--size",str(160*MIB),"--tmpfs","/work","--chdir",cwd,
            "--setenv","HOME","/tmp","--setenv","PATH","/usr/bin:/bin",
            "--setenv","LANG","C.UTF-8","--setenv","TERM","dumb",
            "--setenv","CI","1","--setenv","OMP_NUM_THREADS","1",
            "--setenv","OPENBLAS_NUM_THREADS","1","--setenv","PYTHONDONTWRITEBYTECODE","1"]


@lru_cache(maxsize=1)
def available():
    if sys.platform!="linux" or not os.geteuid():
        return False
    try:
        for path in (WRAPPER,LIMIT,"/usr/bin/sh","/usr/bin/cp","/usr/bin/true"):
            info=os.stat(path)
            if not stat.S_ISREG(info.st_mode) or info.st_uid or info.st_mode&0o022:
                return False
        probe=subprocess.run([*_options(),"--",LIMIT,"--nofile=256","--","/usr/bin/true"],
            stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,
            cwd="/",env={},timeout=3)
        return probe.returncode==0
    except (OSError,subprocess.SubprocessError):
        return False


def _copy(core,parts,dest,check):
    count=total=omitted=0
    todo=[(parts,dest)]
    while todo:
        path,folder=todo.pop()
        check()
        with core._folder(path) as fd, os.scandir(fd) as entries:
            for entry in entries:
                check()
                count+=1
                if count>MAX_FILES or len(path)>80:
                    raise Refused("Choose a smaller project folder with cwd.")
                try:
                    next_path=path+_parts(entry.name)
                    core._allowed(next_path)
                except (Refused,UnicodeError):
                    omitted+=1
                    continue
                item=folder/entry.name
                info=entry.stat(follow_symlinks=False)
                if stat.S_ISDIR(info.st_mode):
                    item.mkdir(mode=0o700)
                    todo.append((next_path,item))
                elif stat.S_ISREG(info.st_mode) and info.st_nlink==1:
                    total+=info.st_size
                    if total>MAX_TOTAL or info.st_size>16*MIB:
                        raise Refused("Choose a smaller folder with cwd (64 MiB total, 16 MiB per file).")
                    data=_read(fd,entry.name,min(16*MIB,info.st_size),binary=True)
                    with item.open("xb") as output:
                        output.write(data)
                        os.fchmod(output.fileno(),0o700 if info.st_mode&0o111 else 0o600)
                else:
                    omitted+=1
    return omitted


def _drain(child,check,*,stop_on_exit=False):
    head=bytearray()
    tail=bytearray()
    total=0
    exited_at=None
    with child.stdout as stream, selectors.DefaultSelector() as signals:
        signals.register(stream,selectors.EVENT_READ)
        while True:
            check()
            if stop_on_exit and exited_at is None and child.poll() is not None:
                exited_at=time.monotonic()
            ready=signals.select(.08 if exited_at is None else .02)
            if not ready:
                if stop_on_exit:
                    if exited_at is None:
                        if child.poll() is not None:
                            exited_at=time.monotonic()
                    elif time.monotonic()-exited_at>=.05:
                        break
                continue
            chunk=os.read(stream.fileno(),65536)
            if not chunk:break
            total+=len(chunk)
            take=max(0,OUTPUT//2-len(head))
            head.extend(chunk[:take])
            tail.extend(chunk[take:])
            if len(tail)>OUTPUT//2:del tail[:-OUTPUT//2]
            if exited_at is not None and time.monotonic()-exited_at>=.20:
                break
        while child.poll() is None:
            check()
            try:child.wait(timeout=.08)
            except subprocess.TimeoutExpired:pass
    cut=total-len(head)-len(tail)
    return (head+(b"\n[output omitted]\n" if cut else b"")+tail).decode("utf-8","replace"),cut


def _result(data,failed):
    # A command that ran and exited non-zero is a result (its exitCode says so),
    # not a tool error. isError is kept for refusals and commands that never ran.
    # Budget the serialized text, including escaped controls from a compiler.
    encode=lambda:json.dumps(data,ensure_ascii=False,separators=(",",":"))
    text=encode()
    while len(text)>23000:
        s=data["output"]
        data["output"]=s[:len(s)//3]+"\n[output omitted]\n"+s[-(len(s)//3):]
        data["truncated"]=True
        text=encode()
    return dict(isError=failed,content=[dict(type="text",text=text)])


class Execution:
    schema=SCHEMA
    def __init__(self,root,closed,*,native=False):
        self.core=CoreTools(root,closed=closed)
        self.tools=[TEST_SUITE if native else TOOL] if available() else []
        self.lock=threading.Lock()
        self.cancel=None

    def call(self,name,args):
        try:
            if not self.tools or name not in self.schema:
                raise Refused("Local isolated execution is unavailable on this computer.")
            params=_check(name,args,self.schema)
            if not params["command"].strip():
                raise Refused("Supply a command.")
            _check_instruction_write(["/bin/sh","-c",params["command"]], self.core.root)
            if not self.lock.acquire(False):
                raise Refused("A project command is still running.")
            try:return self._execute(**params)
            finally:self.lock.release()
        except Refused as exc:
            return _result(dict(error=str(exc)),True)
        except (OSError,ValueError,subprocess.SubprocessError):
            return _result(dict(error="Could not start the command. Check cwd and retry."),True)

    def _execute(self,command,cwd,timeoutMs):
        start=time.monotonic()
        deadline=start+timeoutMs/1000 if timeoutMs else math.inf

        def check():
            if self.core.closed.is_set() or (self.cancel is not None and self.cancel.is_set()):
                raise Refused("Project command stopped.")
            if time.monotonic()>=deadline:
                raise Refused("Project command timed out. Increase timeoutMs or pass 0 for no timeout.")

        parts=_parts(cwd,directory=True)
        with tempfile.TemporaryDirectory(prefix="tesolo-run-",dir="/tmp") as tmp:
            staging=Path(tmp)
            # Do not copy a broad home or system folder when invoked outside a project.
            selected=self.core.root.joinpath(*parts)
            home=Path.home().resolve()
            if selected in (home,*home.parents,Path("/tmp"),*staging.parents):
                raise Refused("Choose a project folder with cwd.")
            omitted=_copy(self.core,parts,staging,check)
            check()
            argv=[*_options(),"--ro-bind",tmp,"/source","--",LIMIT,
                  "--nofile=256","--core=0","--fsize="+str(64*MIB),"--",
                  "/bin/sh","-c",'cp -R /source/. /work/ && exec /bin/sh -c "$1"',"tesolo",command]
            with subprocess.Popen(argv,cwd="/",env={},stdin=subprocess.DEVNULL,
                                  stdout=subprocess.PIPE,stderr=subprocess.STDOUT,
                                  close_fds=True,start_new_session=True) as child:
                try:output,cut=_drain(child,check)
                finally:
                    if child.poll() is None:
                        # Terminating the namespace supervisor tears down every
                        # child in its private PID namespace, including new groups.
                        child.kill()
                        child.wait()
                if child.returncode and output.startswith("bwrap:"):
                    raise Refused("The local command sandbox could not start.")
                return _result(dict(exitCode=child.returncode,output=output,truncated=bool(cut),
                    omittedEntries=omitted,disposable=True,durationMs=round((time.monotonic()-start)*1000)),
                    False)


_WRAPPER_CMDS=frozenset(("env","nohup","setsid","nice","ionice","stdbuf","command","exec","time","sudo"))
_SHELL_CMDS=frozenset(("sh","bash","zsh","dash","ash","ksh","fish"))
_AUTO_FIREFOX_FLAGS=re.compile(r"(?:^|\s)--?(?:headless|marionette|remote-debugging-(?:port|pipe)|webdriver)(?:=|\s|$)")
_INLINE_AUTO_BROWSER=re.compile(
    r"(?:webdriver\s*\.\s*Firefox|playwright[^\n;]{0,80}firefox|\bgeckodriver\b|\blaunchFirefox\b|"
    r"\bfirefox(?:-[a-z0-9._-]+)?\b[^\n;]{0,160}--?(?:headless|marionette|remote-debugging-(?:port|pipe)|webdriver))",
    re.I,
)


def _strip_wrappers(tokens):
    i=0
    n=len(tokens)
    while i<n:
        tok=tokens[i]
        if "=" in tok and not tok.startswith("-") and re.match(r"^[A-Za-z_][A-Za-z0-9_]*=",tok):
            i+=1
            continue
        base=os.path.basename(tok).lower()
        if base in _WRAPPER_CMDS:
            i+=1
            while i<n and tokens[i].startswith("-"):
                flag=tokens[i]
                i+=1
                if base in ("nice","timeout","env") and flag in ("-n","-u","-C","-S","-s","-k") and i<n:
                    i+=1
            continue
        if base=="timeout":
            i+=1
            while i<n and tokens[i].startswith("-"):
                flag=tokens[i]
                i+=1
                if flag in ("-k","-s","--kill-after","--signal") and i<n:
                    i+=1
            if i<n:
                i+=1
            continue
        break
    return tokens[i:]


def _check_tokens_automated_browser(tokens):
    rest=_strip_wrappers(tokens)
    if not rest:
        return
    base=os.path.basename(rest[0]).lower()
    if base in ("geckodriver","geckodriver.exe"):
        raise Refused("Automated Firefox and geckodriver are disabled. Use the Computer Card tools (computer_open, computer_screenshot, etc.) instead.")
    if base.startswith("firefox") and any(
            re.match(r"^--?(?:headless|marionette|remote-debugging-(?:port|pipe)|webdriver)(?:=|$)",a)
            for a in rest[1:]):
        raise Refused("Automated Firefox is disabled. Use the Computer Card tools (computer_open, computer_screenshot, etc.) instead.")


def _check_automated_browser(argv):
    _check_tokens_automated_browser(argv)
    rest=_strip_wrappers(argv)
    if not rest:
        return
    base=os.path.basename(rest[0]).lower()
    if base in _SHELL_CMDS:
        script=None
        for idx,arg in enumerate(rest[1:],1):
            if arg=="--":
                break
            if re.match(r"^-[A-Za-z]*c[A-Za-z]*$",arg) and idx+1<len(rest):
                script=rest[idx+1]
                break
        if script:
            for seg in re.split(r"(?:&&|\|\||[;\n|&])+",script):
                seg=seg.strip()
                if not seg:
                    continue
                try:
                    parts=shlex.split(seg,comments=True)
                except ValueError:
                    parts=seg.split()
                if parts:
                    _check_tokens_automated_browser(parts)
                    if (os.path.basename(_strip_wrappers(parts)[0]).lower().startswith("firefox")
                            if _strip_wrappers(parts) else False) and _AUTO_FIREFOX_FLAGS.search(seg):
                        raise Refused("Automated Firefox is disabled. Use the Computer Card tools (computer_open, computer_screenshot, etc.) instead.")
    elif re.match(r"^(?:python(?:\d+(?:\.\d+)*)?|node|nodejs)$",base):
        for idx,arg in enumerate(rest[1:],1):
            if arg in ("-c","-e","--eval") and idx+1<len(rest):
                if _INLINE_AUTO_BROWSER.search(rest[idx+1]):
                    raise Refused("Automated Firefox and geckodriver are disabled. Use the Computer Card tools (computer_open, computer_screenshot, etc.) instead.")
                break


_PROTECTED_REDIR = re.compile(
    r"(?:[0-9&]*>>?\|?|<>)\s*['\"]?[^\s;|&'\"]*?(?:^|[/\\\s'\"])(?:agents|global)\.md(?:['\"]|\s|$|[;|&)])",
    re.I,
)
_PROTECTED_FILE_RE = re.compile(r"(?:^|[/\\'\"\s,])(?:agents|global)\.md(?:[/\\'\"\s,)]|$)", re.I)
_INLINE_WRITE_RE = re.compile(
    r"(?:\bwrite_text\b|\bwrite_bytes\b|\bunlink\b|\brename\b|\breplace\b|\bremove\b|\btruncate\b|"
    r"\bshutil\.(?:copy|copy2|copyfile|move|rmtree)\b|"
    r"\bos\.(?:open|remove|unlink|rename|replace|truncate|chmod|symlink|link)\b|"
    r"\bPath\s*\([^)]*\)\.chmod\b|\bchmodSync\b|\bsymlinkSync\b|"
    r"\bopen\s*\([^)]*(?:['\"][a-z]*[wax+][a-z]*['\"]|mode\s*=\s*['\"][a-z]*[wax+][a-z]*['\"])|"
    r"\bfs\.(?:writeFile|writeFileSync|appendFile|appendFileSync|rm|rmSync|unlink|unlinkSync|"
    r"rename|renameSync|copyFile|copyFileSync|truncate|truncateSync|chmod|chmodSync|symlink|symlinkSync|open|openSync|createWriteStream)\b|"
    r"\bFile\.(?:write|delete|unlink|rename|truncate)\b)",
    re.I,
)
_MUTATE_ALL_ARGS = frozenset(("rm", "unlink", "mv", "tee", "truncate", "shred", "chmod", "chown", "chgrp", "touch", "mkdir", "rmdir", "install"))
_GIT_MUTATE_SUBS = frozenset(("checkout", "restore", "reset", "rm", "mv", "apply", "am"))


_SYSTEMCTL_STOP_ACTIONS = frozenset({"stop", "kill", "disable", "mask", "halt", "poweroff"})
_INLINE_PATH_RE = re.compile(r"""(?:'([^'\n]{1,512})'|"([^"\n]{1,512})")""")


def _split_shell_segments_quote_aware(script: str) -> list[str]:
    """Split a shell script on unquoted ;, \n, &&, ||, |, & without splitting inside quotes."""
    segments: list[str] = []
    cur: list[str] = []
    quote = None
    escape = False
    i = 0
    n = len(script)
    while i < n:
        ch = script[i]
        if escape:
            cur.append(ch)
            escape = False
            i += 1
            continue
        if ch == "\\" and quote != "'":
            cur.append(ch)
            escape = True
            i += 1
            continue
        if quote:
            cur.append(ch)
            if ch == quote:
                quote = None
            i += 1
            continue
        if ch in ("'", '"'):
            quote = ch
            cur.append(ch)
            i += 1
            continue
        if ch in (";", "\n"):
            seg = "".join(cur).strip()
            if seg:
                segments.append(seg)
            cur = []
            i += 1
            continue
        if ch in ("&", "|"):
            prev = cur[-1] if cur else ""
            nxt = script[i + 1] if i + 1 < n else ""
            if ch == "&" and (prev == ">" or nxt == ">"):
                cur.append(ch)
                i += 1
                continue
            if ch == "|" and prev == ">":
                cur.append(ch)
                i += 1
                continue
            seg = "".join(cur).strip()
            if seg:
                segments.append(seg)
            cur = []
            i += 2 if nxt == ch else 1
            continue
        cur.append(ch)
        i += 1
    seg = "".join(cur).strip()
    if seg:
        segments.append(seg)
    return segments


def _extract_shell_redirection_targets(script: str) -> list[str]:
    """Quote-aware shell output redirection target extractor (handles 1>f, 2>>f, &>f, >|f, <>f)."""
    targets: list[str] = []
    quote = None
    escape = False
    i = 0
    n = len(script)
    while i < n:
        ch = script[i]
        if escape:
            escape = False
            i += 1
            continue
        if ch == "\\" and quote != "'":
            escape = True
            i += 1
            continue
        if quote:
            if ch == quote:
                quote = None
            i += 1
            continue
        if ch in ("'", '"'):
            quote = ch
            i += 1
            continue
        is_redir = (
            ch == ">"
            or (ch == "<" and i + 1 < n and script[i + 1] == ">")
            or (ch == "&" and i + 1 < n and script[i + 1] == ">")
        )
        if not is_redir:
            i += 1
            continue
        if ch == "<" and i + 1 < n and script[i + 1] == ">":
            i += 2
        elif ch == "&" and i + 1 < n and script[i + 1] == ">":
            i += 2
            if i < n and script[i] == ">":
                i += 1
        else:
            i += 1
            if i < n and script[i] in (">", "|"):
                i += 1
            elif i < n and script[i] == "&":
                j = i + 1
                while j < n and script[j].isspace():
                    j += 1
                k = j
                while k < n and script[k] not in " \t\r\n;|&<>()":
                    k += 1
                dup = script[j:k]
                if dup == "-" or dup.isdigit():
                    i = k
                    continue
                i += 1
        while i < n and script[i].isspace():
            i += 1
        tok: list[str] = []
        tq = None
        tesc = False
        while i < n:
            c = script[i]
            if tesc:
                tok.append(c)
                tesc = False
                i += 1
                continue
            if c == "\\" and tq != "'":
                tesc = True
                i += 1
                continue
            if tq:
                if c == tq:
                    tq = None
                else:
                    tok.append(c)
                i += 1
                continue
            if c in ("'", '"'):
                tq = c
                i += 1
                continue
            if c in " \t\r\n;|&<>()":
                break
            tok.append(c)
            i += 1
        val = "".join(tok)
        if val and val != "/dev/null":
            targets.append(val)
    return targets


def detect_own_service_unit(*, pid=None, env=None, cgroup_text=None):
    """Dynamically detect the systemd service unit hosting this process (zero hardcoded names)."""
    env_map = os.environ if env is None else env
    env_unit = str(env_map.get("TEHARNESS_SERVICE_UNIT") or "").strip()
    if env_unit:
        return env_unit if env_unit.endswith(".service") else f"{env_unit}.service"
    raw = cgroup_text
    if raw is None and sys.platform.startswith("linux"):
        try:
            target_pid = os.getpid() if pid is None else int(pid)
            raw = Path(f"/proc/{target_pid}/cgroup").read_text(encoding="utf-8", errors="ignore")
        except OSError:
            raw = ""
    if not raw:
        return None
    matches = re.findall(r"/([A-Za-z0-9@._:-]+\.service)(?=/|$|\s)", raw)
    for unit in reversed(matches):
        if not re.match(r"^user@\d+\.service$", unit):
            return unit
    return None


def _check_tokens_hub_self_stop(rest, *, env=None, cgroup_text=None):
    if not rest:
        return
    base = os.path.basename(rest[0]).lower()
    args = rest[1:]
    own_unit = detect_own_service_unit(env=env, cgroup_text=cgroup_text)
    if base == "systemctl":
        non_flags = []
        skip_next = False
        for a in args:
            if skip_next:
                skip_next = False
                continue
            if a in ("-H", "--host", "-M", "--machine", "-s", "--signal", "--kill-who", "-p", "--property"):
                skip_next = True
                continue
            if a.startswith("-"):
                continue
            non_flags.append(a)
        if non_flags and non_flags[0].lower() in _SYSTEMCTL_STOP_ACTIONS and own_unit:
            own_bare = own_unit[:-8] if own_unit.endswith(".service") else own_unit
            for target in non_flags[1:]:
                t = target.strip().strip("'\"")
                t_bare = t[:-8] if t.endswith(".service") else t
                if t == own_unit or t_bare == own_bare:
                    raise Refused(
                        f"Permission denied: an agent cannot run 'systemctl {non_flags[0]} {own_unit}' against its own host service."
                    )
        return
    if base == "kill":
        protected_pids = {str(os.getpid())}
        env_map = os.environ if env is None else env
        hub_pid = str(env_map.get("TEHARNESS_HUB_PID") or "").strip()
        if hub_pid.isdigit():
            protected_pids.add(hub_pid)
        signal_is_zero = False
        after_dd = False
        i = 0
        while i < len(args):
            a = args[i].strip().strip("'\"")
            if not after_dd and a == "--":
                after_dd = True
                i += 1
                continue
            if not after_dd and (a in ("-0", "--signal=0") or (a in ("-s", "-n", "--signal") and i + 1 < len(args) and args[i + 1].strip() == "0")):
                signal_is_zero = True
                if a in ("-s", "-n", "--signal"):
                    i += 1
                i += 1
                continue
            target_pid = a[1:] if (a.startswith("-") and a[1:].isdigit()) else a
            if target_pid.isdigit() and target_pid in protected_pids:
                if not signal_is_zero:
                    raise Refused(f"Permission denied: an agent cannot signal its own host process (PID {target_pid}).")
                i += 1
                continue
            if not after_dd and a.startswith("-"):
                if a in ("-s", "-n", "--signal"):
                    i += 1
                i += 1
                continue
            i += 1
        return


def _arg_targets_protected(arg, cwd=None):
    if not isinstance(arg, str) or not arg:
        return
    cleaned = arg.strip().strip("'\"")
    if not cleaned:
        return
    guard_instruction_write(cleaned, base_dir=cwd)
    if cwd is not None and not cleaned.startswith("-"):
        try:
            candidate = Path(cwd) / Path(cleaned).expanduser()
            guard_instruction_write(candidate)
            if candidate.is_symlink():
                guard_instruction_write(candidate.resolve())
        except OSError:
            pass


def _check_tokens_instruction_write(tokens, cwd=None):
    rest = _strip_wrappers(tokens)
    if not rest:
        return
    _check_tokens_hub_self_stop(rest)
    base = os.path.basename(rest[0]).lower()
    args = rest[1:]
    non_flags = []
    after_dd = False
    for a in args:
        if not after_dd and a == "--":
            after_dd = True
            continue
        if after_dd or not a.startswith("-"):
            non_flags.append(a)
    if base in _MUTATE_ALL_ARGS:
        for a in non_flags:
            _arg_targets_protected(a, cwd)
        return
    if base in ("cp", "ln"):
        target_dir = None
        for idx, a in enumerate(args):
            if a in ("-t", "--target-directory") and idx + 1 < len(args):
                target_dir = args[idx + 1]
            elif a.startswith("--target-directory="):
                target_dir = a.split("=", 1)[1]
        if target_dir:
            _arg_targets_protected(target_dir, cwd)
            for a in non_flags:
                if a != target_dir:
                    _arg_targets_protected(a, cwd)
        elif len(non_flags) >= 2:
            _arg_targets_protected(non_flags[-1], cwd)
            if base == "ln":
                _arg_targets_protected(non_flags[0], cwd)
        return
    if base == "dd":
        for a in args:
            if a.startswith("of="):
                _arg_targets_protected(a[3:], cwd)
        return
    if base in ("sed", "gsed"):
        in_place = any(a == "--in-place" or a.startswith("--in-place=")
                       or (a.startswith("-") and not a.startswith("--") and "i" in a[1:]) for a in args)
        if in_place:
            for a in non_flags:
                _arg_targets_protected(a, cwd)
        return
    if base in ("perl", "ruby"):
        in_place = any(a == "-i" or a.startswith("-i") for a in args if a.startswith("-") and not a.startswith("--"))
        if in_place:
            for a in non_flags:
                _arg_targets_protected(a, cwd)
        for idx, a in enumerate(args):
            if a in ("-e", "-E") and idx + 1 < len(args):
                code = args[idx + 1]
                if _INLINE_WRITE_RE.search(code) or in_place:
                    if _PROTECTED_FILE_RE.search(code):
                        raise Refused("agents.md and global.md are owner-managed and cannot be modified by commands.")
                    for m in _INLINE_PATH_RE.finditer(code):
                        raw_p = m.group(1) or m.group(2) or ""
                        if raw_p and not raw_p.startswith("-"):
                            _arg_targets_protected(raw_p, cwd)
        return
    if base in ("awk", "gawk"):
        if any(a == "inplace" or a.startswith("-i") for a in args):
            for a in non_flags:
                _arg_targets_protected(a, cwd)
        return
    if base == "patch":
        for idx, a in enumerate(args):
            if a == "-o" and idx + 1 < len(args):
                _arg_targets_protected(args[idx + 1], cwd)
        for a in non_flags:
            _arg_targets_protected(a, cwd)
        return
    if base == "git":
        sub_idx = 0
        while sub_idx < len(args) and args[sub_idx].startswith("-"):
            flag = args[sub_idx]
            sub_idx += 1
            if flag in ("-C", "-c", "--git-dir", "--work-tree") and sub_idx < len(args):
                sub_idx += 1
        if sub_idx < len(args) and args[sub_idx].lower() in _GIT_MUTATE_SUBS:
            for a in args[sub_idx + 1:]:
                if a != "--":
                    _arg_targets_protected(a, cwd)
        return
    if re.match(r"^(?:python(?:\d+(?:\.\d+)*)?|node|nodejs)$", base):
        for idx, a in enumerate(args):
            if a in ("-c", "-e", "--eval") and idx + 1 < len(args):
                code = args[idx + 1]
                if _INLINE_WRITE_RE.search(code):
                    if _PROTECTED_FILE_RE.search(code):
                        raise Refused("agents.md and global.md are owner-managed and cannot be modified by commands.")
                    for m in _INLINE_PATH_RE.finditer(code):
                        raw_p = m.group(1) or m.group(2) or ""
                        if raw_p and not raw_p.startswith("-") and not re.fullmatch(r"[waxrbt+]+", raw_p):
                            _arg_targets_protected(raw_p, cwd)
                break


def _check_instruction_write(argv, cwd=None):
    _check_tokens_instruction_write(argv, cwd)
    rest = _strip_wrappers(argv)
    if not rest:
        return
    base = os.path.basename(rest[0]).lower()
    if base in _SHELL_CMDS:
        script = None
        for idx, arg in enumerate(rest[1:], 1):
            if arg == "--":
                break
            if re.match(r"^-[A-Za-z]*c[A-Za-z]*$", arg) and idx + 1 < len(rest):
                script = rest[idx + 1]
                break
        if script:
            for redir_target in _extract_shell_redirection_targets(script):
                _arg_targets_protected(redir_target, cwd)
            for seg in _split_shell_segments_quote_aware(script):
                if not seg:
                    continue
                try:
                    parts = shlex.split(seg, comments=True)
                except ValueError:
                    parts = seg.split()
                if parts:
                    _check_tokens_instruction_write(parts, cwd)


class ComputerExecution:
    """Run an executable with the native session's identity, filesystem and environment."""
    def __init__(self,root,closed):
        self.root=Path(root)
        self.closed=closed
        self.cancel=None
        self.tools=[DIRECT]

    def call(self,name,args):
        try:
            if name not in ("computer_exec","shell") or not isinstance(args,dict) or set(args)-{"argv","command","cwd","timeoutMs"}:
                raise Refused("Supply command or argv.")
            has_cmd="command" in args and args["command"] is not None
            has_argv="argv" in args and args["argv"] is not None
            if has_cmd and has_argv:
                raise Refused("Supply either command or argv, not both.")
            if not has_cmd and not has_argv:
                raise Refused("Provide command (shell string) or argv (list of strings).")
            cwd=args.get("cwd",".")
            timeout=args.get("timeoutMs",0)
            if not isinstance(cwd,str) or type(timeout) is not int or timeout<0:
                raise Refused("Use a directory and a nonnegative timeoutMs.")
            work_dir = self.root / Path(cwd).expanduser()
            if has_cmd:
                cmd=args["command"]
                if not isinstance(cmd,str) or not cmd.strip() or "\0" in cmd or len(cmd)>32768:
                    raise Refused("Provide a non-empty shell command string.")
                shell_argv=["/bin/sh","-c",cmd]
                _check_automated_browser(shell_argv)
                _check_instruction_write(shell_argv, work_dir)
                return self._launch(shell_argv,work_dir,timeout)
            argv=args.get("argv")
            if not isinstance(argv,list) or not argv or not all(isinstance(v,str) and "\0" not in v for v in argv) or not argv[0]:
                raise Refused("Provide argv with an executable followed by literal string arguments.")
            _check_automated_browser(argv)
            _check_instruction_write(argv, work_dir)
            return self._execute([os.path.expanduser(argv[0]),*argv[1:]],cwd,timeout)
        except (OSError,ValueError,RuntimeError,subprocess.SubprocessError) as exc:
            return _result(dict(error=str(exc)),True)

    def _execute(self,argv,cwd,timeoutMs):
        expanded=[os.path.expanduser(a) if a=="~" or a.startswith("~/") else a for a in argv]
        return self._launch(expanded,self.root / Path(cwd).expanduser(),timeoutMs)

    def _launch(self,argv,directory,timeoutMs,*,env=None,pass_fds=(),disposable=False):
        start=time.monotonic()
        def check():
            if self.closed.is_set() or (self.cancel is not None and self.cancel.is_set()):
                raise Refused("Computer command stopped.")
            if timeoutMs and (time.monotonic()-start)*1000>=timeoutMs:
                raise Refused("Computer command timed out. Earlier changes may persist.")

        check()
        with subprocess.Popen(argv,cwd=directory,shell=False,env=env,pass_fds=pass_fds,
                stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,
                start_new_session=True) as child:
            try:
                output,cut=_drain(child,check,stop_on_exit=not disposable)
            except BaseException:
                try:os.killpg(child.pid,9)
                except ProcessLookupError:pass
                raise
            return _result(dict(exitCode=child.returncode,output=output,truncated=bool(cut),
                disposable=disposable,durationMs=round((time.monotonic()-start)*1000)),False)
