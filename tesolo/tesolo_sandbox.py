"""Native folder-only and disposable workspaces. All model I/O crosses the same mount boundary."""
from __future__ import annotations

from contextlib import contextmanager
import copy
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile
import threading

from tesolo_core_tools import MIB, PROTECTED_INSTRUCTIONS, Refused, _check
from tesolo_execution import ComputerExecution, DIRECT, LIMIT, SCHEMA as EXEC_SCHEMA, TOOL as WORKSPACE_EXEC_TOOL, _check_instruction_write, _options, _result, available
from tesolo_local_files import INDEX

MODES=("off","restricted","full")
WORK=Path("/work")


def folder_id(path):
    info=path.stat()
    return info.st_dev,info.st_ino


def _check_tree(fd):
    # A bind mount alone would expose any mounted subtrees, hard-linked
    # outside files or host service sockets that already live in this folder.
    base=Path(os.readlink(f"/proc/self/fd/{fd}"))
    if base==Path("/") or base.parts[1:2] in (("dev",),("proc",),("sys",)):
        raise Refused("Select a project folder for the sandbox.")
    with open("/proc/self/mountinfo",encoding="utf-8",errors="surrogateescape") as mounts:
        for line in mounts:
            name=re.sub(r"\\([0-7]{3})",lambda m:chr(int(m[1],8)),line.split()[4])
            if base in Path(name).parents:
                raise Refused("Choose a folder without nested mounts.")
    def fail(exc):raise exc
    for _,_,names,parent in os.fwalk(".",dir_fd=fd,onerror=fail):
        for name in names:
            info=os.stat(name,dir_fd=parent,follow_symlinks=False)
            if stat.S_ISLNK(info.st_mode):continue
            if not stat.S_ISREG(info.st_mode) or info.st_nlink!=1:
                raise Refused("Choose a folder without hard links, sockets or special files.")


# Only the workspace, a minimal read-only runtime and private temporary files
# are visible. The file helper runs in the namespace too, including grep.
_FILES="""
import sys, json, threading
sys.path.insert(0, '/helpers')
from pathlib import Path
from tesolo_local_files import LocalFiles
class Scoped(LocalFiles):
    def path(self,name):
        p=super().path(name)
        if not p.resolve().is_relative_to(self.root):
            raise ValueError('Choose a path inside the selected folder.')
        return p
    def walk(self,*args,**kwargs):
        for row in super().walk(*args,**kwargs):
            if row[0].resolve().is_relative_to(self.root):
                yield row
name,args=json.load(sys.stdin)
print(json.dumps(Scoped(Path('/work'),threading.Event()).call(name,args)))
"""

# Stage from the read-only source inside an isolated process. No host-side
# traversal follows workspace links. Never recursively copy the scratch folder.
_COPY="""
import os, pathlib, shutil, stat
total=count=omitted=0
def fail(exc):raise exc
for base,dirs,files in os.walk('/source',onerror=fail):
    dest=pathlib.Path('/work')/pathlib.Path(base).relative_to('/source')
    for name in sorted(dirs+files):
        item=pathlib.Path(base)/name
        out=dest/name
        st=item.lstat()
        count+=1
        if count>50000:raise ValueError('Too many files')
        if stat.S_ISDIR(st.st_mode):
            out.mkdir()
        elif stat.S_ISLNK(st.st_mode):
            out.symlink_to(os.readlink(item))
        elif (stat.S_ISREG(st.st_mode) and st.st_nlink==1
              and st.st_size<=16*1024**2 and total+st.st_size<=256*1024**2):
            total+=st.st_size
            shutil.copy(item,out,follow_symlinks=False)
        else:omitted+=1
print(omitted)
"""


class FolderAccess(ComputerExecution):
    def __init__(self,root,closed,mode,identity):
        super().__init__(root,closed)
        if mode not in MODES[1:]:raise ValueError("Unknown sandbox mode.")
        self.mode=mode
        self.identity=identity
        self.scratch=None
        self.omitted=0
        self.lock=threading.Lock()
        base_tools=[*INDEX.values(),DIRECT]
        if self.mode=="full":
            base_tools.append(WORKSPACE_EXEC_TOOL)
        self.tools=copy.deepcopy(base_tools)
        for tool in self.tools:
            key=tool["name"]
            if key=="system_status":tool["description"]="Report current sandbox permissions and persistence."
            elif key=="computer_exec":tool["description"]="Launch argv in /work. Only the sandbox folder and runtime are available."
            elif key=="workspace_exec":tool["description"]="Run a shell command in the disposable /work sandbox copy."
            else:tool["description"]=key.replace("_"," ")+" inside /work only."
            for name,prop in tool["inputSchema"]["properties"].items():
                if name in ("path","source","destination","cwd"):
                    prop["description"]="Path within /work. Use relative names."
        self.error=None
        try:
            if not available():raise Refused("Linux folder isolation is unavailable.")
            with self._open(root,identity) as fd:
                if mode=="full":
                    _check_tree(fd)
                    self.scratch=tempfile.TemporaryDirectory(prefix="tesolo-full-",dir="/tmp")
                    self.work=Path(self.scratch.name)
                    if self.work.is_relative_to(root):raise Refused("Choose a project folder below /tmp.")
                    self.work_id=folder_id(self.work)
                    with self._open(self.work,self.work_id) as dest:
                        cmd=[*_options(),"--ro-bind-fd",str(fd),"/source","--bind-fd",str(dest),"/work",
                             "--","/usr/bin/python3","-ISB","-c",_COPY]
                        result=self._helper(cmd,(fd,dest))
                        self.omitted=int(result)
                else:
                    self.work,self.work_id=root,identity
        except (OSError,ValueError,subprocess.SubprocessError) as exc:
            self.error=str(exc) if isinstance(exc,Refused) else "Cannot prepare this folder. Choose a smaller, readable project."
            self.close()

    @contextmanager
    def _open(self,path,identity):
        fd=os.open(path,getattr(os, "O_DIRECTORY", 0)|os.O_NOFOLLOW|os.O_RDONLY)
        try:
            st=os.fstat(fd)
            if (st.st_dev,st.st_ino)!=identity:raise Refused("The selected folder changed. Select it again.")
            if self.mode=="restricted":_check_tree(fd)
            yield fd
        finally:os.close(fd)

    def close(self):
        with self.lock:
            if self.scratch:self.scratch.cleanup()
            self.scratch=None

    def capabilities(self):
        live=not self.error and not self.closed.is_set()
        real=live and self.mode=="restricted"
        return dict(sandbox=True,sandboxMode=self.mode,scope="selected folder only",cwd="/work",
                    workAllowed=live,directFileAccess=real,persistent=real,directCommands=real,
                    network=False,omittedEntries=self.omitted,error=self.error)

    def _relative(self,value):
        if not isinstance(value,str) or not value or "\0" in value:raise Refused("Choose a path inside the folder.")
        path=Path(value)
        if path.is_absolute():
            for base in (self.root,WORK):
                if path.is_relative_to(base):
                    path=path.relative_to(base)
                    break
            else:raise Refused("Choose a path inside the folder.")
        if ".." in path.parts or path.parts[:1]==("~",):raise Refused("Choose a path inside the folder.")
        return str(path)

    def _helper(self,cmd,fds,data=None):
        result=subprocess.run(cmd,pass_fds=fds,input=data or b"",env={},cwd="/",timeout=45,
                              stdout=subprocess.PIPE,stderr=subprocess.DEVNULL)
        if result.returncode:raise Refused("Sandbox operation failed. Check the folder and isolation support.")
        return result.stdout

    def call(self,name,args):
        try:
            if name=="system_status":return _result(self.capabilities(),False)
            with self.lock:
                if self.closed.is_set() or self.error:raise Refused(self.error or "Workspace closed.")
                if name in ("computer_exec","shell"):
                    argv=args.get("argv")
                    if (isinstance(argv,list) and argv and isinstance(argv[0],str) and argv[0].startswith("~")) or "command" in args:
                        raise Refused("Use argv with a program name or /work path.")
                    return super().call("computer_exec",args)
                if name=="workspace_exec" and self.mode=="full":
                    params=_check("workspace_exec",args,EXEC_SCHEMA)
                    if not params["command"].strip():
                        raise Refused("Supply a command.")
                    _check_instruction_write(["/bin/sh","-c",params["command"]], self.work)
                    return self._execute(["/bin/sh","-c",params["command"]],params["cwd"],params["timeoutMs"])
                if name not in INDEX:raise Refused("Unknown file operation.")
                opts=dict(args)
                for key in ("path","source","destination"):
                    if key in opts:opts[key]=self._relative(opts[key])
                with self._open(self.work,self.work_id) as fd:
                    cmd=[*_options(),"--bind-fd",str(fd),"/work"]
                    for module in ("local_files","workspace_tools","grep","core_tools"):
                        source=Path(__file__).with_name(f"tesolo_{module}.py")
                        cmd+=["--ro-bind",str(source),"/helpers/"+source.name]
                    cmd+=["--","/usr/bin/python3","-ISB","-c",_FILES]
                    return json.loads(self._helper(cmd,(fd,),json.dumps([name,opts]).encode()))
        except (OSError,ValueError,subprocess.SubprocessError) as exc:
            return _result(dict(error=str(exc)),True)

    def _protected_ro_binds(self):
        binds=[]
        scanned=0
        try:
            for base,dirs,files in os.walk(self.work,followlinks=False):
                dirs[:]=[d for d in dirs if d!=".git"]
                for fname in files:
                    scanned+=1
                    if scanned>20000:
                        return binds
                    if fname.casefold() in PROTECTED_INSTRUCTIONS:
                        item=Path(base)/fname
                        try:
                            st=item.lstat()
                            if stat.S_ISREG(st.st_mode):
                                rel=item.relative_to(self.work)
                                binds.extend(["--ro-bind",str(item),str(WORK/rel)])
                        except OSError:
                            continue
        except OSError:
            pass
        return binds

    def execute_hook(self,name,args):
        command=str((args or {}).get("command","")).strip()
        cwd=str((args or {}).get("cwd",".") or ".")
        timeout=int((args or {}).get("timeoutMs",30000) or 30000)
        if not command:
            return _result(dict(error="Supply a command."),True)
        return self.call("computer_exec",dict(argv=["/bin/sh","-c",command],cwd=cwd,timeoutMs=timeout))

    def _execute(self,argv,cwd,timeoutMs):
        where=WORK/self._relative(cwd)
        if Path(argv[0]).is_absolute() and Path(argv[0]).is_relative_to(self.root):
            argv[0]=str(WORK/self._relative(argv[0]))
        with self._open(self.work,self.work_id) as fd:
            cmd=[*_options(str(where)),"--bind-fd",str(fd),"/work",*self._protected_ro_binds(),"--"]
            if self.mode=="full" and Path(LIMIT).is_file():
                cmd+=[LIMIT,"--nofile=256","--core=0","--fsize="+str(64*MIB),"--"]
            cmd+=argv
            return self._launch(cmd,"/",timeoutMs,env={},pass_fds=(fd,),disposable=self.mode=="full")
