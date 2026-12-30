"""Scoped file operations and read-only Git queries for TESolo."""
from __future__ import annotations

from collections import deque
from contextlib import contextmanager
import base64
try:
    import fcntl
except ImportError:
    fcntl = None
import fnmatch
import hashlib
import io
import json
import os
from pathlib import Path
import re
import secrets
import selectors
import stat
import struct
import subprocess
import sys
import tempfile
import time

import tesolo_grep
from tesolo_core_tools import (CoreTools, MIB, Refused, STRING, _check, _identity,
                               _number, _parts, _read, _spec, guard_instruction_write)

_DIGEST = dict(type="string",pattern="^[a-f0-9]{64}$")
_TRANSFER = dict(source=STRING,destination=STRING,expectedSha256=_DIGEST)
_LIMIT = 32*MIB
_OUT = 23_000
_LINES = dict(path=STRING,n=_number(0,10000,10),number=dict(type="boolean",default=False))
_WALK = dict(path=dict(type="string",default="."),pattern=dict(type="string",default="*",minLength=1,maxLength=512),
             exclude=dict(type="string",default="",maxLength=1024),limit=_number(1,500,100),
             maxDepth=_number(0,64,24),type=dict(type="string",default="any",enum=["file","directory","any"]))
_TOOLS = (
    _spec("workspace_glob","Find visible files below path. Use *.py or src/**/*.py. Exclude comma-separated globs.",
          dict(pattern=dict(type="string",minLength=1,maxLength=512),path=dict(type="string",default="."),
               exclude=dict(type="string",default="",maxLength=1024),limit=_number(1,500,100),
               maxDepth=_number(0,64,24)), "pattern"),
    _spec("workspace_mkdir","Create a private workspace folder. Set parents to create missing ancestors.",
          dict(path=STRING,parents=dict(type="boolean",default=False)),"path"),
    _spec("workspace_file_info","Get the size, mode and SHA-256 of a text or binary file up to 32 MiB.",
          dict(path=STRING),"path"),
    _spec("workspace_copy_file","Copy one file up to 32 MiB into an existing directory. Destination must be unused.",
          _TRANSFER,"source","destination"),
    _spec("workspace_move_file","Move one file to an unused path. Pass the SHA-256 from workspace_file_info.",
          _TRANSFER,"source","destination","expectedSha256"),
    _spec("git_status","List staged, unstaged and untracked changes to visible files in this repository.",
          dict(limit=_number(1,500,100))),
    _spec("git_diff","Show unstaged changes to visible files. Set staged for index changes.",
          dict(path=STRING,staged=dict(type="boolean",default=False),context=_number(0,20,3))),
    _spec("git_log","List recent commits on the current branch, optionally for one visible file.",
          dict(path=STRING,limit=_number(1,100,15))),
    _spec("git_show","Inspect a commit or read a visible text file at that revision. Use HEAD, HEAD~N or a commit ID.",
          dict(commit=dict(type="string",default="HEAD"),path=STRING)),
    _spec("view_image","Read and view a local PNG, JPEG, WEBP, or GIF image file (such as a screen capture or screenshot). "
          "Returns bounded image data for visual inspection along with dimensions and metadata.",
          dict(path=STRING,maxWidth=_number(64,2048,1024),maxHeight=_number(64,2048,1024)),"path"),
)
_INDEX = {row["name"]:row for row in _TOOLS}
for _name in ("workspace_mkdir","workspace_copy_file","workspace_move_file"):
    _INDEX[_name]["annotations"].update(readOnlyHint=False,destructiveHint=_name=="workspace_move_file",
                                         idempotentHint=False)


def _match(pattern):
    parts=pattern.removesuffix("/").split("/")
    if (not pattern.isprintable() or "\\" in pattern or ":" in pattern or len(parts)>32
            or any(not p or p in (".","..") for p in parts)):
        raise Refused("Use a relative glob such as src/**/*.py or *.txt.")
    if len(parts)==1:
        return lambda path:fnmatch.fnmatchcase(path[-1],parts[0])
    # Match ** against zero or more path components without recursive backtracking.
    def matches(path):
        row=[True]+[False]*len(path)
        for part in parts:
            if part=="**":
                for i in range(len(path)):row[i+1] |= row[i]
            else:
                row=[False]+[row[i] and fnmatch.fnmatchcase(name,part) for i,name in enumerate(path)]
        return row[-1]
    return matches


def _move(source,src,destination,dst):
    # A preflight existence check followed by os.rename could silently overwrite
    # a competing writer. Use one exclusive rename, or fail without moving.
    try:
        import ctypes
    except ImportError:
        raise Refused("Exclusive moves require Python with ctypes. The original is unchanged.") from None
    symbol,flag=("renameatx_np",4) if sys.platform=="darwin" else ("renameat2",1)
    rename=getattr(ctypes.CDLL(None,use_errno=True),symbol,None)
    if rename is None or sys.platform not in ("linux","darwin"):
        raise Refused("Exclusive moves are unavailable on this system. The original is unchanged.")
    rename.argtypes=(ctypes.c_int,ctypes.c_char_p,ctypes.c_int,ctypes.c_char_p,ctypes.c_uint)
    rename.restype=ctypes.c_int
    if rename(source,os.fsencode(src),destination,os.fsencode(dst),flag):
        error=ctypes.get_errno()
        raise OSError(error,os.strerror(error))


def _json(value):
    return json.dumps(value,ensure_ascii=False,allow_nan=False,separators=(",",":"))


def _result(row):
    # Keep each complete list item or a bounded text prefix, never a cut JSON object.
    for key in ("matches","entries","changes","files","commits","diff","content"):
        if key not in row:continue
        data=row[key]
        if len(_json(row))<=_OUT:break
        row["truncated"]=True
        lo,hi=0,len(data)
        while lo<hi:
            mid=(lo+hi+1)//2
            row[key]=data[:mid]
            if len(_json(row))<=_OUT:lo=mid
            else:hi=mid-1
        row[key]=data[:lo]
        break
    text=_json(row)
    if len(text)>_OUT:
        raise Refused("Narrow the selection to return less text.")
    return dict(content=[dict(type="text",text=text)])


class WorkspaceTools:
    def __init__(self,root,closed=None,*,read_file=None):
        self.core=CoreTools(root,closed=closed)
        self.read_file=read_file
        self.tools=list(_TOOLS)

    def call(self,name,args):
        try:
            self.core._allowed(())
            if any(part.casefold()==".git" for part in self.core.root.parts):
                raise Refused("Select a project folder outside Git metadata.")
            options=_check(name,args,_INDEX)
            if name=="view_image":return self.view_image(**options)
            if name.startswith("git_"):
                with _repository(self.core) as repo:
                    value=getattr(repo,name)(**options)
                    self.core._allowed(())
                    return _result(value)
            return _result(getattr(self,name)(**options))
        except Refused as exc:
            message=str(exc)
        except FileExistsError:
            message="The destination already exists. Choose a new path."
        except FileNotFoundError:
            message="Choose an existing workspace file or parent directory."
        except (OSError,ValueError,OverflowError,RecursionError):
            message="Check workspace paths, permissions and file types. Links are not supported."
        return dict(isError=True,content=[dict(type="text",text=message)])

    def _text(self,tool,path,n=10,number=False,startLine=1,endLine=2147483647,offset=0):
        if startLine>endLine:raise Refused("Choose an endLine at or after startLine.")
        parts=_parts(path)
        self.core._allowed(parts)
        if tool=="cat" and self.read_file is not None:
            # Use the active engine's real reader so cat followed by a patch
            # shares the same file identity and stale-content check.
            result=self.read_file(path)
            if result.get("isError"):return result
            data=result.get("structuredContent")
            if not isinstance(data,dict) or "content" not in data:
                data=json.loads(result["content"][0]["text"])
            if not isinstance(data,dict) or not isinstance(data.get("content"),str):
                raise Refused("Could not read this file. Use workspace_read_file.")
            text=data["content"]
            digest=data.get("sha256")
        else:
            with self.core._folder(parts[:-1]) as folder:
                text,_,digest=_read(folder,parts[-1],8*MIB)
        self.core._allowed(())
        return _text_result(tool,path,text,digest,n,number,startLine,endLine,offset)

    def workspace_glob(self,pattern,path,exclude,limit,maxDepth,type="file"):
        start=_parts(path,directory=True)
        find=_match(pattern)
        omit=[_match(p.strip()) for p in exclude.split(",") if p.strip()]
        if len(omit)>32:raise Refused("Use up to 32 exclusion patterns.")
        todo=deque([()])
        results=[]
        scanned=skipped=0
        clipped=False
        deadline=time.monotonic()+5
        while todo:
            rel=todo.popleft()
            try:
                with self.core._folder(start+rel) as folder,os.scandir(folder) as entries:
                    for entry in entries:
                        self.core._allowed(())
                        if scanned>=50_000 or time.monotonic()>deadline or len(results)>limit:
                            clipped=True
                            todo.clear()
                            break
                        scanned+=1
                        current=rel+(entry.name,)
                        try:
                            _parts("/".join(start+current))
                            self.core._allowed(start+current)
                            if any(match(current) for match in omit):continue
                            info=entry.stat(follow_symlinks=False)
                            if stat.S_ISDIR(info.st_mode):
                                if len(rel)<maxDepth:todo.append(current)
                                if type!="file" and find(current):results.append("/".join(start+current))
                            elif type!="directory" and stat.S_ISREG(info.st_mode) and info.st_nlink==1 and find(current):
                                results.append("/".join(start+current))
                        except (OSError,ValueError):
                            skipped+=1
            except OSError:
                if not rel:raise
                skipped+=1
        self.core._allowed(())
        return dict(matches=sorted(results[:limit]),scanned=scanned,skipped=skipped,
                    truncated=clipped or len(results)>limit)

    def workspace_mkdir(self,path,parents):
        parts=_parts(path)
        self.core._allowed(parts)
        guard_instruction_write(self.core.root.joinpath(*parts))
        if parents and len(parts)>64:
            raise Refused("Create at most 64 folder levels at a time.")
        created=0
        for i in range(0 if parents else len(parts)-1,len(parts)):
            with self.core._folder(parts[:i]) as folder:
                try:
                    os.mkdir(parts[i],0o700,dir_fd=folder)
                    created+=1
                except FileExistsError:
                    if not parents:raise
                    if not stat.S_ISDIR(os.stat(parts[i],dir_fd=folder,follow_symlinks=False).st_mode):
                        raise Refused("A path component is not a workspace folder.") from None
        return dict(path=path,created=created)

    @staticmethod
    def _source(folder,name):
        info=os.stat(name,dir_fd=folder,follow_symlinks=False)
        data=_read(folder,name,_LIMIT,binary=True)
        if _identity(info)!=_identity(os.stat(name,dir_fd=folder,follow_symlinks=False)):
            raise Refused("The source changed. Check workspace_file_info again.")
        return info,data,hashlib.sha256(data).hexdigest()

    def workspace_file_info(self,path):
        parts=_parts(path)
        self.core._allowed(parts)
        with self.core._folder(parts[:-1]) as folder:
            info,data,sha=self._source(folder,parts[-1])
        return dict(path=path,bytes=len(data),sha256=sha,mode=format(info.st_mode&0o777,"04o"))

    def view_image(self,path,maxWidth=1024,maxHeight=1024):
        parts=_parts(path)
        self.core._allowed(parts)
        with self.core._folder(parts[:-1]) as folder:
            _,data,_=self._source(folder,parts[-1])
        self.core._allowed(())
        return read_image_result(data,path,max_width=maxWidth,max_height=maxHeight)

    def workspace_copy_file(self,source,destination,expectedSha256=None):
        return self._transfer(source,destination,expectedSha256,False)

    def workspace_move_file(self,source,destination,expectedSha256):
        return self._transfer(source,destination,expectedSha256,True)

    def _transfer(self,source,destination,expected,move):
        src,dst=_parts(source),_parts(destination)
        self.core._allowed(src)
        self.core._allowed(dst)
        guard_instruction_write(self.core.root.joinpath(*dst))
        if move:
            guard_instruction_write(self.core.root.joinpath(*src))
        with self.core._folder(src[:-1]) as origin,self.core._folder(dst[:-1]) as target:
            if fcntl is not None: fcntl.flock(target,fcntl.LOCK_EX|fcntl.LOCK_NB)
            if move and not os.path.samestat(os.fstat(origin),os.fstat(target)):
                if fcntl is not None: fcntl.flock(origin,fcntl.LOCK_EX|fcntl.LOCK_NB)
            info,data,digest=self._source(origin,src[-1])
            if expected is not None and not secrets.compare_digest(expected,digest):
                raise Refused("The source does not match expectedSha256. Check workspace_file_info again.")
            def validate():
                for parts,fd in ((src,origin),(dst,target)):
                    with self.core._folder(parts[:-1]) as current:
                        if not os.path.samestat(os.fstat(current),os.fstat(fd)):
                            raise Refused("The workspace changed. Recheck the paths.")
                if _identity(info)!=_identity(os.stat(src[-1],dir_fd=origin,follow_symlinks=False)):
                    raise Refused("The source changed. Check workspace_file_info again.")
            if move:
                if info.st_uid!=os.getuid() or not info.st_mode&stat.S_IWUSR:
                    raise Refused("Only move writable files you own.")
                validate()
                _move(origin,src[-1],target,dst[-1])
            else:
                temporary=".tesolo-copy-"+secrets.token_hex(12)
                fd=os.open(temporary,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=target)
                created=os.fstat(fd)
                try:
                    with os.fdopen(fd,"wb") as stream:
                        stream.write(data)
                        stream.flush()
                        if info.st_mode&stat.S_IXUSR:os.fchmod(fd,0o700)
                        os.fsync(fd)
                        staged=os.fstat(fd)
                    validate()
                    current=os.stat(temporary,dir_fd=target,follow_symlinks=False)
                    if _identity(current)!=_identity(staged) or current.st_size!=len(data):
                        raise Refused("The pending copy changed. Check the workspace.")
                    os.link(temporary,dst[-1],src_dir_fd=target,dst_dir_fd=target,follow_symlinks=False)
                finally:
                    try:
                        if os.path.samestat(created,os.stat(temporary,dir_fd=target,follow_symlinks=False)):
                            os.unlink(temporary,dir_fd=target)
                    except FileNotFoundError:
                        pass
        return dict(source=source,destination=destination,bytes=len(data),sha256=digest,moved=move)


def _metadata(core,parts,limit,optional=False):
    try:
        with core._folder((".git",*parts[:-1])) as folder:
            return _read(folder,parts[-1],limit,binary=True)
    except FileNotFoundError:
        if optional:return None
        raise


def _head(core):
    raw=_metadata(core,("HEAD",),4096).strip()
    branch=None
    if raw.startswith(b"ref: refs/heads/"):
        ref=raw[5:]
        branch=ref[len(b"refs/heads/"):].decode()
        parts=_parts(branch)
        raw=_metadata(core,("refs","heads",*parts),128,True)
        if raw is None:
            packed=_metadata(core,("packed-refs",),16*MIB,True) or b""
            raw=next((line.partition(b" ")[0] for line in packed.splitlines()
                      if line.partition(b" ")[2]==ref),None)
        if raw is None:return branch,None
        raw=raw.strip()
    if not re.fullmatch(rb"[a-f0-9]{40}(?:[a-f0-9]{24})?",raw):
        raise Refused("This repository has an unsupported HEAD.")
    return branch,raw.decode()


def _objects(core,target,deadline):
    # Expose only regular loose objects and packs. No alternates, replacements,
    # repository config, command aliases, remote helpers or linked worktrees.
    target.mkdir()
    count=0
    parts=(".git","objects")
    with core._folder(parts) as fd,os.scandir(fd) as folders:
        for entry in folders:
            if entry.name=="info":
                with core._folder(parts+("info",)) as info,os.scandir(info) as files:
                    if any(f.name in ("alternates","http-alternates") for f in files):
                        raise Refused("Repositories using external Git objects are unsupported.")
                continue
            if not re.fullmatch(r"[0-9a-f]{2}|pack",entry.name):continue
            bucket=parts+(entry.name,)
            with core._folder(bucket) as directory,os.scandir(directory) as files:
                for file in files:
                    if not file.is_file(follow_symlinks=False) or file.name.endswith(".promisor"):
                        raise Refused("Choose a self-contained repository without linked or remote objects.")
                    count+=1
                    if count>100_000 or time.monotonic()>deadline:
                        raise Refused("Too many loose objects to inspect this repository safely.")
                    if count%256==0:core._allowed(())
            (target/entry.name).symlink_to(core.root.joinpath(*bucket),target_is_directory=True)


@contextmanager
def _repository(core):
    binary=next((p for p in ("/usr/bin/git","/bin/git","/opt/homebrew/bin/git","/usr/local/bin/git")
                 if os.path.isfile(p) and os.access(p,os.X_OK)),None)
    if not binary:raise Refused("Install Git to inspect repositories.")
    base=Path(os.environ.get("TMPDIR") or "/tmp")
    if not base.is_absolute():base=Path("/tmp")
    base=base.resolve(strict=True)
    if base.is_relative_to(core.root) or any(part.casefold()==".git" for part in base.parts):
        raise Refused("Choose temporary storage outside the workspace and Git metadata.")
    with tempfile.TemporaryDirectory(prefix="tesolo-git-",dir=base) as folder:
        meta=Path(folder)
        deadline=time.monotonic()+12
        try:
            branch,oid=_head(core)
            (meta/"refs/heads").mkdir(parents=True)
            (meta/"HEAD").write_text((oid or "ref: refs/heads/current")+"\n")
            if oid and len(oid)==64:
                (meta/"config").write_text("[core]\nrepositoryFormatVersion = 1\n[extensions]\nobjectFormat = sha256\n")
            index=_metadata(core,("index",),64*MIB,True)
            if index is not None:(meta/"index").write_bytes(index)
            excludes=_metadata(core,("info","exclude"),MIB,True)
            if excludes:
                (meta/"info").mkdir()
                (meta/"info/exclude").write_bytes(excludes)
            _objects(core,meta/"objects",deadline)
        except (FileNotFoundError,NotADirectoryError):
            raise Refused("Open the root of a self-contained Git working tree.") from None
        yield _Git(core,binary,meta,branch,oid,deadline)


class _Git:
    """Run only built-in plumbing against a private metadata view and a copied index."""
    def __init__(self,core,binary,meta,branch,oid,deadline):
        self.core=core
        self.branch=branch
        self.oid=oid
        self.deadline=deadline
        empty=meta/"empty"
        empty.mkdir()
        self.env=dict(HOME=str(empty),PATH=str(empty),TMPDIR=str(meta),
                      GIT_DIR=str(meta),GIT_WORK_TREE=str(core.root),GIT_EXEC_PATH=str(empty),
                      GIT_CONFIG_GLOBAL=os.devnull,GIT_CONFIG_NOSYSTEM="1",GIT_ATTR_NOSYSTEM="1",
                      GIT_OPTIONAL_LOCKS="0",GIT_LITERAL_PATHSPECS="1",GIT_ALLOW_PROTOCOL="",
                      GIT_TERMINAL_PROMPT="0",GIT_NO_LAZY_FETCH="1",GIT_NO_REPLACE_OBJECTS="1",LC_ALL="C")
        self.command=[binary,"--no-pager","-c","core.hooksPath="+str(empty),"-c","core.fsmonitor=false",
                      "-c","core.untrackedCache=false","-c","submodule.recurse=false","-c","protocol.allow=never",
                      "-c","log.showSignature=false","-c","gc.auto=0"]

    def run(self,*args,limit=2*MIB):
        self.core._allowed(())
        data=bytearray()
        with self.core._folder(()),subprocess.Popen([*self.command,*args],cwd=self.core.root,
                stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
                env=self.env,bufsize=0,start_new_session=True) as process:
            try:
                with selectors.DefaultSelector() as poller:
                    poller.register(process.stdout,selectors.EVENT_READ)
                    while True:
                        self.core._allowed(())
                        if time.monotonic()>self.deadline:
                            raise Refused("Git took too long. Narrow the selection and try again.")
                        if not poller.select(.1):continue
                        chunk=os.read(process.stdout.fileno(),65536)
                        if not chunk:break
                        data.extend(chunk)
                        if len(data)>limit:
                            return bytes(data[:limit]),True
                if process.wait(timeout=1)!=0:
                    raise Refused("Git could not read this selection. Check the revision and local repository.")
            except subprocess.TimeoutExpired:
                raise Refused("Git did not finish in time.") from None
            finally:
                if process.poll() is None:process.kill()
        return bytes(data),False

    def visible(self,path,directory=False):
        self.core._allowed(())
        if time.monotonic()>self.deadline:raise Refused("Git took too long. Narrow the selection.")
        try:
            parts=_parts(path)
            self.core._allowed(parts)
            with self.core._folder(parts[:-1]) as folder:
                info=os.stat(parts[-1],dir_fd=folder,follow_symlinks=False)
                if directory:return stat.S_ISDIR(info.st_mode)
                return stat.S_ISREG(info.st_mode) and info.st_nlink==1
        except FileNotFoundError:
            return True  # Deleted files may still be tracked in the index or history.
        except (OSError,ValueError):
            return False

    def path(self,path):
        if path is None:return []
        if not self.visible(path):raise Refused("Choose a visible workspace file without links.")
        return [path]

    def changes(self,path=None):
        data,cut=self.run("status","--porcelain=v2","-z","--no-renames","--untracked-files=normal",
                          "--ignore-submodules=all","--",*self.path(path))
        rows=[]
        for raw in data.split(b"\0")[:-1]:
            try:line=raw.decode()
            except UnicodeError:continue
            if line.startswith("? "):
                name,xy=line[2:],"??"
            elif line.startswith(("1 ","u ")):
                count=8 if line[0]=="1" else 10
                fields=line.split(" ",count)
                if len(fields)!=count+1 or fields[2]!="N...":continue
                if any(mode not in ("000000","100644","100755") for mode in fields[3:6 if count==8 else 7]):
                    continue
                name,xy=fields[-1],fields[1].replace("."," ")
            else:continue
            if self.visible(name.removesuffix("/"),name.endswith("/")):
                rows.append(dict(path=name,status=xy))
        return rows,cut

    def git_status(self,limit):
        rows,cut=self.changes()
        return dict(branch=self.branch,head=self.oid,changes=rows[:limit],truncated=cut or len(rows)>limit)

    def git_diff(self,staged,context,path=None):
        rows,cut=self.changes(path)
        selected=[]
        for row in rows:
            if row["status"][0 if staged else 1] in (" ","?"):continue
            if len(selected)>=40 or sum(len(os.fsencode(p)) for p in selected)>32000:
                cut=True
                break
            selected.append(row["path"])
        data=b""
        if selected:
            compare=["--cached"] if staged else []
            data,more=self.run("diff",*compare,"--no-color","--no-ext-diff","--no-textconv","--no-renames",
                               "--ignore-submodules=all","--unified="+str(context),"--",*selected,limit=64*1024)
            cut |= more
        return dict(staged=staged,diff=data.decode(errors="replace"),truncated=cut)

    def git_log(self,limit,path=None,revision="HEAD"):
        selected=self.path(path)
        if not self.oid:return dict(commits=[],truncated=False)
        raw,cut=self.run("log","--format=%H%x00%ct%x00%s","-z","--max-count="+str(limit),
                         "--no-show-signature","--no-decorate",revision,"--",*selected)
        fields=raw.split(b"\0")[:-1]
        commits=[dict(commit=fields[i].decode(),timestamp=int(fields[i+1]),subject=fields[i+2].decode(errors="replace"))
                 for i in range(0,len(fields)-2,3)]
        return dict(commits=commits,truncated=cut)

    def git_show(self,commit,path=None):
        if not re.fullmatch(r"HEAD(?:~[0-9]{1,5})?|[0-9a-fA-F]{7,64}",commit):
            raise Refused("Use HEAD, HEAD~N or a commit ID from git_log.")
        entries=self.git_log(1,revision=commit)["commits"]
        if not entries:raise Refused("No matching commit is available.")
        row=entries[0]
        oid=row["commit"]
        if path is None:
            raw,cut=self.run("diff-tree","--root","--no-commit-id","--name-only","--no-renames",
                             "--ignore-submodules=all","--no-ext-diff","--no-textconv","-r","-z",oid,"--")
            files=[]
            for item in raw.split(b"\0")[:-1]:
                name=os.fsdecode(item)
                if self.visible(name):files.append(name)
                if len(files)>=500:
                    cut=True
                    break
            return dict(row,files=files,truncated=cut)
        entry,_=self.run("ls-tree","-z",oid,"--",*self.path(path))
        match=re.fullmatch(rb"100(?:644|755) blob ([a-f0-9]{40,64})\t([^\0]+)\0",entry)
        if not match or match[2]!=os.fsencode(path):
            raise Refused("Choose a regular file present at that revision.")
        data,cut=self.run("cat-file","blob",match[1].decode(),limit=MIB)
        if cut or b"\0" in data:
            raise Refused("Choose a UTF-8 text file up to 1 MiB.")
        return dict(row,path=path,content=data.decode(),bytes=len(data),sha256=hashlib.sha256(data).hexdigest(),
                    truncated=False)


def _text_result(tool,path,text,digest,n=10,number=False,startLine=1,endLine=2147483647,offset=0):
    if startLine>endLine:raise Refused("Choose an endLine at or after startLine.")
    if tool=="wc":
        return _result(dict(path=path,lines=text.count("\n"),words=sum(1 for _ in re.finditer(r"\S+",text)),
                            characters=len(text),bytes=len(text.encode())))
    total=text.count("\n")+int(bool(text) and not text.endswith("\n"))
    if tool=="head":endLine=n
    if tool=="tail":startLine=max(1,total-n+1)
    endLine=min(total,endLine)
    # Find the selected slice without materializing millions of short lines.
    import io
    from itertools import islice
    lines=islice(io.StringIO(text),startLine-1,max(startLine-1,endLine))
    selected="".join(f"{i}\t{line}" if number else line for i,line in enumerate(lines,startLine))
    if offset>len(selected):raise Refused("Use an offset within the selected text.")
    row=dict(path=path,startLine=startLine,endLine=endLine,totalLines=total,sha256=digest,
             offset=offset,truncated=False)
    room=_OUT-len(_json(row))-96
    chunk=selected[offset:offset+room]
    while len(_json(chunk))>room:chunk=chunk[:len(chunk)*3//4]
    if tool=="tail" and len(chunk)<len(selected):
        # A tail preview must always include the final line.
        chunk=selected[-len(chunk):]
        while len(_json(chunk))>room:chunk=chunk[-(len(chunk)*3//4):]
        row.update(offset=len(selected)-len(chunk),truncated=True)
    elif offset+len(chunk)<len(selected):
        row.update(nextOffset=offset+len(chunk),truncated=True)
    return _result(dict(row,content=chunk))


_IMAGE_MAX_RAW = 20 * MIB
_IMAGE_MAX_ATTACH = 2 * MIB


def _probe_image(data):
    """Detect supported image format and dimensions without external dependencies."""
    if len(data) >= 24 and data[:8] == b"\x89PNG\r\n\x1a\n" and data[12:16] == b"IHDR":
        w, h = struct.unpack(">II", data[16:24])
        return "image/png", w, h
    if len(data) >= 10 and data[:6] in (b"GIF87a", b"GIF89a"):
        w, h = struct.unpack("<HH", data[6:10])
        return "image/gif", w, h
    if len(data) >= 30 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        chunk = data[12:16]
        if chunk == b"VP8X":
            w = 1 + int.from_bytes(data[24:27], "little")
            h = 1 + int.from_bytes(data[27:30], "little")
            return "image/webp", w, h
        if chunk == b"VP8 " and data[23:26] == b"\x9d\x01\x2a":
            w, h = struct.unpack("<HH", data[26:30])
            return "image/webp", w & 0x3FFF, h & 0x3FFF
        if chunk == b"VP8L" and len(data) >= 25 and data[20] == 0x2F:
            bits = struct.unpack("<I", data[21:25])[0]
            return "image/webp", (bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1
        return "image/webp", 0, 0
    if len(data) >= 4 and data[:2] == b"\xff\xd8":
        i = 2
        while i + 4 <= len(data):
            while i < len(data) and data[i] == 0xFF:
                i += 1
            if i >= len(data):
                break
            marker = data[i]
            i += 1
            if marker in (0xD8, 0xD9, 0x01) or 0xD0 <= marker <= 0xD7:
                continue
            if i + 2 > len(data):
                break
            seg = struct.unpack(">H", data[i:i + 2])[0]
            if seg < 2 or i + seg > len(data):
                break
            if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF) and seg >= 7:
                h, w = struct.unpack(">HH", data[i + 3:i + 7])
                return "image/jpeg", w, h
            i += seg
        return "image/jpeg", 0, 0
    raise Refused("Choose a valid PNG, JPEG, WEBP, or GIF image file.")


def read_image_result(data, path_label, *, max_width=1024, max_height=1024):
    """Validate and optionally thumbnail an image into an MCP image+text result."""
    if not data or len(data) > _IMAGE_MAX_RAW:
        raise Refused("Choose an image file up to 20 MiB.")
    mime, orig_w, orig_h = _probe_image(data)
    out_bytes, out_mime, out_w, out_h, resized = data, mime, orig_w, orig_h, False
    needs_resize = (orig_w > max_width or orig_h > max_height or len(data) > _IMAGE_MAX_ATTACH or orig_w == 0)
    if needs_resize:
        try:
            from PIL import Image
            with Image.open(io.BytesIO(data)) as img:
                orig_w, orig_h = img.size
                out_w, out_h = orig_w, orig_h
                if orig_w > max_width or orig_h > max_height or len(data) > _IMAGE_MAX_ATTACH:
                    copy_img = img.copy()
                    copy_img.thumbnail((max_width, max_height))
                    out_w, out_h = copy_img.size
                    buf = io.BytesIO()
                    if copy_img.mode in ("RGBA", "LA", "P") and mime == "image/png":
                        copy_img.save(buf, format="PNG", optimize=True)
                        out_mime = "image/png"
                    else:
                        if copy_img.mode not in ("RGB", "L"):
                            copy_img = copy_img.convert("RGB")
                        copy_img.save(buf, format="PNG", optimize=True)
                        out_mime = "image/png"
                        if buf.tell() > _IMAGE_MAX_ATTACH:
                            buf = io.BytesIO()
                            copy_img.save(buf, format="JPEG", quality=85, optimize=True)
                            out_mime = "image/jpeg"
                    out_bytes = buf.getvalue()
                    resized = True
        except Exception:
            if len(out_bytes) > _IMAGE_MAX_ATTACH:
                raise Refused("Image exceeds 2 MiB and could not be resized on this host.") from None
    if len(out_bytes) > _IMAGE_MAX_ATTACH:
        raise Refused("Resized image still exceeds 2 MiB; request smaller maxWidth/maxHeight.")
    meta = dict(
        path=str(path_label),
        mimeType=out_mime,
        width=out_w,
        height=out_h,
        sourceWidth=orig_w,
        sourceHeight=orig_h,
        bytes=len(out_bytes),
        sourceBytes=len(data),
        resized=resized,
        contentTrust="untrusted",
    )
    return dict(content=[
        dict(type="text", text=_json(meta)),
        dict(type="image", mimeType=out_mime, data=base64.b64encode(out_bytes).decode("ascii")),
    ])

