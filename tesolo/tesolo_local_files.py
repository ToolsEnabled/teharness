"""Native TESolo file operations on the local computer, independent of Connect."""
from __future__ import annotations
from collections import deque
from contextlib import contextmanager
import copy
try:
    import fcntl
except ImportError:
    fcntl = None
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import tempfile
import time

import tesolo_grep
from tesolo_core_tools import TOOLS, PATCH_TOOL, Refused, _check, _identity, _number, guard_instruction_write
from tesolo_workspace_tools import _TOOLS, _match, _result, _move, _text_result, read_image_result


def _catalog():
    descriptions={
        "system_status":"Check THIS computer's local identity, user folders and direct read/write access. Use first for questions about working on this machine. Independent of remote workers.",
        "workspace_list":"List any local directory, including hidden entries and links. Defaults to the current directory.",
        "workspace_read_file":"Read a local UTF-8 text file. Use nextOffset as offset for more text.",
        "workspace_write_file":"Create or replace a local UTF-8 file directly. Changes persist. Optional expectedSha256 checks for competing changes.",
        "workspace_patch_file":"Edit a local file by replacing one exact unique text span. Optional expectedSha256 guards against concurrent changes.",
        "workspace_search":"Search local files for literal text or regular expressions (set regex=true), including hidden files.",
        "workspace_mkdir":"Create a local directory. Use parents for missing ancestors.",
        "workspace_file_info":"Inspect a local file or directory, its permissions, size and file digest.",
        "workspace_move_file":"Move a local file to an unused name. Optional expectedSha256 checks the source.",
        "workspace_copy_file":"Copy a local file to an unused name.",
        "workspace_glob":"Find local files recursively by glob.",
        "view_image":"Read and view any local PNG, JPEG, WEBP, or GIF image (such as a screen capture or screenshot) for visual inspection."
    }
    rows={}
    for original in (*TOOLS,PATCH_TOOL,*_TOOLS):
        name=original["name"]
        if name not in descriptions:continue
        item=copy.deepcopy(original)
        item["description"]=descriptions.get(name,item["description"])
        schema=item["inputSchema"]
        props=schema["properties"]
        for key in ("path","source","destination"):
            if key in props:
                props[key]=dict(props[key],description="Local path. Absolute, relative, ../, ~/ and links are supported.")
        if name in ("workspace_list","workspace_read_file"):
            props["offset"]=_number(0,2147483647,0)
        if name=="workspace_move_file":schema["required"]=["source","destination"]
        if name=="workspace_search":
            props["maxFileBytes"]=_number(1,2147483647,1024*1024)
            props["maxFiles"]=_number(1,10000,2000)
        for key in ("oldText","newText","content"):
            if key in props:props[key]=dict(props[key],maxLength=2147483647)
        rows[name]=item
    return rows


INDEX=_catalog()


class LocalFiles:
    """The starting folder is a default directory, not a filesystem boundary."""
    def __init__(self,root,closed,*,direct_commands=True):
        self.direct_commands=direct_commands
        self.root=Path(root)
        self.closed=closed
        self.cancel=None
        self.tools=list(INDEX.values())
        # Digests produced by this session's own patches, per file, newest last.
        self._patched={}

    def _allowed(self,parts=()):
        if self.closed.is_set():raise Refused("Local file tools are closed.")
        if self.cancel is not None and self.cancel.is_set():raise Refused("Local file operation stopped.")

    def path(self,name):
        if not name:raise Refused("Choose a path.")
        return self.root/Path(name).expanduser()

    def capabilities(self):
        self._allowed()
        return dict(scope="local computer running TESolo",workAllowed=True,directFileAccess=True,
                    persistent=True,directCommands=self.direct_commands,sandbox=not self.direct_commands,
                    sandboxMode="off" if self.direct_commands else "isolated checks",
                    cwdReadable=os.access(self.root,os.R_OK|os.X_OK),
                    cwdWritable=os.access(self.root,os.W_OK|os.X_OK))

    def call(self,name,args):
        try:
            self._allowed()
            opts=_check(name,args,INDEX)
            if name=="system_status":
                return _result(dict(self.capabilities(),hostname=os.uname().nodename,
                    platform=os.uname().sysname,home=str(Path.home()),cwd=str(self.root),uid=os.geteuid(),
                    paths="Any path accessible to the current OS user. Remote worker settings are independent."))
            if name=="workspace_list":return self.listing(**opts)
            if name in ("workspace_write_file","workspace_patch_file"):return self.write(**opts)
            if name=="workspace_read_file":return self.text(name,**opts)
            if name in ("workspace_copy_file","workspace_move_file"):
                return self.transfer(name=="workspace_move_file",**opts)
            if name=="workspace_mkdir":
                raw_path=self.path(opts["path"])
                guard_instruction_write(opts["path"], base_dir=self.root)
                guard_instruction_write(raw_path)
                guard_instruction_write(raw_path.resolve())
                raw_path.mkdir(parents=opts["parents"],mode=0o700)
                return _result(dict(path=opts["path"],created=True))
            if name=="workspace_file_info":
                path=self.path(opts["path"])
                info=path.stat()
                value=dict(path=str(path),mode=oct(stat.S_IMODE(info.st_mode)),bytes=info.st_size,
                           directory=path.is_dir(),link=path.is_symlink(),writable=os.access(path,os.W_OK))
                if path.is_file():value["sha256"]=self.digest(path)
                return _result(value)
            if name=="workspace_glob":return self.find(**opts)
            if name=="view_image":return self.view_image(**opts)
            if name=="workspace_search":
                opts=dict(path=opts["path"],pattern=opts["query"],literal=not opts.get("regex",False),
                          include=opts.get("include","*"),ignoreCase=not opts["caseSensitive"],
                          limit=opts["maxResults"],maxFiles=opts["maxFiles"],maxFileBytes=opts["maxFileBytes"])
                return _result(tesolo_grep.search(self,local=True,**opts))
            raise Refused(f"Unknown local file tool: {name}")
        except (OSError,ValueError,RuntimeError,OverflowError) as exc:
            return dict(isError=True,content=[dict(type="text",text=str(exc))])

    def listing(self,path=".",limit=200,offset=0):
        folder=self.path(path)
        names=sorted(os.listdir(folder))
        rows=[]
        size=0
        for name in names[offset:offset+limit]:
            self._allowed()
            child=folder/name
            try:st=child.lstat()
            except FileNotFoundError:continue
            kind=("link" if stat.S_ISLNK(st.st_mode) else "directory" if stat.S_ISDIR(st.st_mode)
                  else "file" if stat.S_ISREG(st.st_mode) else "other")
            row=dict(name=name,type=kind,size=st.st_size)
            size+=len(json.dumps(row,ensure_ascii=False))+1
            if size>17400:break
            rows.append(row)
        out=dict(path=str(folder),entries=rows,total=len(names),truncated=offset+len(rows)<len(names))
        if out["truncated"]:out["nextOffset"]=offset+len(rows)
        return _result(out)

    def digest(self,path):
        sha=hashlib.sha256()
        with path.open("rb") as f:
            for chunk in iter(lambda:f.read(1024*1024),b""):
                self._allowed()
                sha.update(chunk)
        return sha.hexdigest()

    def text(self,name,path,offset=0,**opts):
        target=self.path(path)
        if not target.is_file():raise Refused(f"Choose a local file: {target}")
        if name=="workspace_read_file":
            with target.open("r",encoding="utf-8",newline="") as f:
                left=offset
                while left:
                    self._allowed()
                    block=f.read(min(left,65536))
                    if not block:raise Refused("Offset is beyond the end of the file.")
                    left-=len(block)
                text=f.read(18001)
            chunk=text[:18000]
            while len(json.dumps(chunk,ensure_ascii=False))>18000:chunk=chunk[:len(chunk)*3//4]
            out=dict(path=path,content=chunk,offset=offset,bytes=target.stat().st_size,truncated=len(chunk)<len(text))
            if out["truncated"]:out["nextOffset"]=offset+len(chunk)
            elif not offset:out["sha256"]=hashlib.sha256(chunk.encode()).hexdigest()
            return _result(out)
        data=target.read_bytes()
        return _text_result(name,path,data.decode(),hashlib.sha256(data).hexdigest(),offset=offset,**opts)

    def _protected_inodes(self, extra_dir=None):
        inodes=set()
        dirs=[self.root]
        if extra_dir is not None:
            dirs.append(extra_dir)
        for cur in list(dirs):
            for p in (cur, *cur.parents):
                if p not in dirs:
                    dirs.append(p)
        home=Path.home()
        for candidate_dir in (home/"agents", home/".config"/"tesolo"):
            if candidate_dir not in dirs:
                dirs.append(candidate_dir)
        for folder in dirs:
            try:
                for entry in os.scandir(folder):
                    if entry.name.casefold() in ("agents.md","global.md"):
                        try:
                            st=entry.stat(follow_symlinks=True)
                            inodes.add((st.st_dev,st.st_ino))
                        except OSError:
                            pass
            except OSError:
                continue
        return inodes

    def _expected_matches(self,target,expected,current,oldText):
        # Patches planned from one read may all carry that read's digest. Accept it
        # while the file is still exactly what this session's last patch left
        # (oldText must still occur once). Whole-file writes need the exact digest.
        if current==expected:return True
        chain=self._patched.get(str(target))
        return oldText is not None and bool(chain) and chain[-1]==current and expected in chain

    def _record_patch(self,target,oldText,before,after):
        key=str(target)
        if oldText is None or before is None:
            self._patched.pop(key,None)
            return
        chain=self._patched.get(key)
        if not chain or chain[-1]!=before:chain=[before]
        chain.append(after)
        self._patched[key]=chain[-32:]
        if len(self._patched)>10_000:self._patched.pop(next(iter(self._patched)))

    def write(self,path,content=None,oldText=None,newText=None,expectedSha256=None):
        raw_target=self.path(path)
        guard_instruction_write(path, base_dir=self.root)
        guard_instruction_write(raw_target)
        target=raw_target.resolve()
        guard_instruction_write(target)
        with folder_fd(target.parent) as parent:
            if fcntl is not None: fcntl.flock(parent,fcntl.LOCK_EX|fcntl.LOCK_NB)
            try:previous=target.stat()
            except FileNotFoundError:previous=None
            if previous:
                if not stat.S_ISREG(previous.st_mode) or not os.access(target,os.W_OK):
                    raise Refused("Choose a writable regular file.")
                if previous.st_nlink>1 and (previous.st_dev,previous.st_ino) in self._protected_inodes(target.parent):
                    raise Refused("Target shares an inode with an owner-managed instruction file (AGENTS.md or GLOBAL.md).")
            before=self.digest(target) if previous else None
            if expectedSha256 and (not previous or not self._expected_matches(target,expectedSha256,before,oldText)):
                raise Refused("The current file does not match expectedSha256.")
            if oldText is not None:
                text=target.read_bytes().decode()
                at=text.find(oldText)
                if at<0 or text.find(oldText,at+1)>=0:raise Refused("Choose text that occurs exactly once.")
                content=text[:at]+newText+text[at+len(oldText):]
            data=content.encode()
            if previous and previous.st_nlink>1:
                # An atomic pathname swap would silently split the hard links.
                with target.open("r+b") as out:
                    if fcntl is not None: fcntl.flock(out,fcntl.LOCK_EX|fcntl.LOCK_NB)
                    if _identity(os.fstat(out.fileno()))!=_identity(previous):raise Refused("File changed during edit.")
                    original=out.read()
                    def update(value):
                        out.seek(0)
                        out.write(value)
                        out.truncate()
                        out.flush()
                        os.fsync(out.fileno())
                    self._allowed()
                    try:update(data)
                    except OSError:
                        update(original)
                        raise
                self._record_patch(target,oldText,before,hashlib.sha256(data).hexdigest())
                return _result(dict(path=path,bytes=len(data),created=False,sha256=hashlib.sha256(data).hexdigest()))
            with tempfile.NamedTemporaryFile(dir=target.parent,prefix=".tesolo-",delete=False) as f:
                tmp=Path(f.name)
                try:
                    f.write(data)
                    f.flush()
                    if previous:os.fchmod(f.fileno(),stat.S_IMODE(previous.st_mode)&0o777)
                    os.fsync(f.fileno())
                    self._allowed()
                    if previous:
                        if _identity(target.lstat())!=_identity(previous):raise Refused("File changed during this edit.")
                        os.replace(tmp,target)
                    else:os.link(tmp,target)
                finally:tmp.unlink(missing_ok=True)
            self._record_patch(target,oldText,before,hashlib.sha256(data).hexdigest())
        return _result(dict(path=path,bytes=len(data),created=previous is None,sha256=hashlib.sha256(data).hexdigest()))

    def transfer(self,move,source,destination,expectedSha256=None):
        src,dst=self.path(source),self.path(destination)
        if not src.is_file():raise Refused("Choose a regular file.")
        guard_instruction_write(destination, base_dir=self.root)
        guard_instruction_write(dst)
        guard_instruction_write(dst.resolve())
        if move:
            guard_instruction_write(source, base_dir=self.root)
            guard_instruction_write(src)
            guard_instruction_write(src.resolve())
            try:
                st=src.stat()
                if st.st_nlink>1 and (st.st_dev,st.st_ino) in self._protected_inodes(src.parent):
                    raise Refused("Source shares an inode with an owner-managed instruction file (AGENTS.md or GLOBAL.md).")
            except OSError:
                pass
        digest=self.digest(src)
        if expectedSha256 and digest!=expectedSha256:raise Refused("The source changed.")
        if move:
            with folder_fd(src.parent) as a,folder_fd(dst.parent) as b:_move(a,src.name,b,dst.name)
        else:
            with src.open("rb") as inp,dst.open("xb") as out:shutil.copyfileobj(inp,out)
        return _result(dict(source=source,destination=destination,sha256=digest,moved=move))

    def walk(self,path,deadline,result,depth=None,omit=(),*,skip_dirs=(),yield_size=False,include_symlinks=False):
        self._allowed()
        base=self.path(path)
        try:
            st=base.stat()
        except OSError:
            raise Refused("Choose a local file or folder.") from None
        if not stat.S_ISDIR(st.st_mode):
            if not stat.S_ISREG(st.st_mode):raise Refused("Choose a local file or folder.")
            yield (base,(base.name,),False,st.st_size) if yield_size else (base,(base.name,),False)
            return
        todo=deque([(base,())])
        while todo:
            parent,rel=todo.popleft()
            self._allowed()
            if time.monotonic()>deadline or result["scannedEntries"]>=50000:
                if "scan limit" not in result["truncationReasons"]:
                    result["truncationReasons"].append("scan limit")
                return
            entries=[]
            try:
                with os.scandir(parent) as it:
                    for entry in it:
                        self._allowed()
                        result["scannedEntries"]+=1
                        if time.monotonic()>deadline or result["scannedEntries"]>50000:
                            if "scan limit" not in result["truncationReasons"]:
                                result["truncationReasons"].append("scan limit")
                            return
                        entries.append(entry)
            except OSError:
                if not rel:
                    raise
                continue
            entries.sort(key=lambda e:e.name)
            for entry in entries:
                self._allowed()
                if time.monotonic()>deadline:
                    if "scan limit" not in result["truncationReasons"]:
                        result["truncationReasons"].append("scan limit")
                    return
                name=entry.name
                parts=rel+(name,)
                if any(m(parts) for m in omit):
                    continue
                try:
                    if entry.is_symlink():
                        if include_symlinks:
                            yield (Path(entry.path),parts,False,0) if yield_size else (Path(entry.path),parts,False)
                        continue
                    directory=entry.is_dir(follow_symlinks=False)
                    regular=False if directory else entry.is_file(follow_symlinks=False)
                except OSError:
                    continue
                if not directory and not regular:
                    continue
                target=Path(entry.path)
                if directory:
                    if name in skip_dirs:
                        continue
                    if depth is None or len(rel)<depth:
                        todo.append((target,parts))
                    yield (target,parts,True,0) if yield_size else (target,parts,True)
                else:
                    if yield_size:
                        try:size=entry.stat(follow_symlinks=False).st_size
                        except OSError:continue
                        yield target,parts,False,size
                    else:
                        yield target,parts,False

    def find(self,path,pattern,exclude,limit,maxDepth,type="file"):
        match=_match(pattern)
        omit=[_match(x.strip()) for x in exclude.split(",") if x.strip()]
        result=dict(scannedEntries=0,truncationReasons=[],matches=[])
        for target,parts,directory in self.walk(path,time.monotonic()+6,result,maxDepth,omit,include_symlinks=(type=="any")):
            if type!="any" and directory!=(type=="directory"):continue
            if match(parts):
                if len(result["matches"])>=limit:
                    result["truncationReasons"].append("limit")
                    break
                result["matches"].append(str(Path(path).joinpath(*parts)))
        result["truncated"]=bool(result["truncationReasons"])
        return _result(result)

    def view_image(self,path,maxWidth=1024,maxHeight=1024):
        target=self.path(path)
        if not target.is_file():raise Refused(f"Choose a local image file: {target}")
        info=target.stat()
        if info.st_size>20*1024*1024:raise Refused("Choose an image file up to 20 MiB.")
        data=target.read_bytes()
        self._allowed()
        return read_image_result(data,str(target),max_width=maxWidth,max_height=maxHeight)

    _BINARY_EXTS=frozenset({
        ".png",".jpg",".jpeg",".gif",".webp",".ico",".bmp",".tiff",".pdf",
        ".zip",".gz",".tar",".xz",".bz2",".7z",".rar",".whl",".jar",".deb",".rpm",
        ".sqlite",".sqlite3",".db",".db-wal",".db-shm",".pyc",".pyo",".so",".o",".a",
        ".bin",".gguf",".pt",".pth",".safetensors",".onnx",".wasm",".class",
        ".mp4",".mkv",".avi",".mov",".mp3",".wav",".ogg",".flac",".ttf",".otf",".woff",".woff2",
    })

    def grep_files(self,path,include,result,deadline):
        match=_match(include)
        skip=(".git","node_modules","__pycache__",".venv","venv")
        explicit_ext=os.path.splitext(include)[1].lower() if include not in ("*","**","**/*") else ""
        for target,parts,directory,size in self.walk(path,deadline,result,skip_dirs=skip,yield_size=True):
            if directory or not match(parts):continue
            ext=target.suffix.lower()
            if ext in self._BINARY_EXTS and ext!=explicit_ext:
                result["skippedEntries"]+=1
                continue
            yield (str(target),),False,size


@contextmanager
def folder_fd(path):
    fd=os.open(path,os.O_RDONLY|getattr(os,"O_DIRECTORY",0))
    try:yield fd
    finally:os.close(fd)

