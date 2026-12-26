"""Scoped text search with process-isolated, cancellable regular expressions."""
from __future__ import annotations

from collections import deque
from contextlib import contextmanager
import json
import os
import re
import select
import stat
import subprocess
import sys
import time

from tesolo_core_tools import MIB, Refused, _check, _number, _parts, _read, _spec


SPEC = _spec("grep",
    "Search visible UTF-8 files up to 1 MiB recursively. Python regex by default, one hit per matching "
    "line. Use literal for plain text, multiline to cross lines, include for a relative glob, "
    "and nextOffset as offset to continue. Line and column numbers start at one.",
    dict(pattern=dict(type="string", minLength=1, maxLength=2048),
         path=dict(type="string", default=".", maxLength=4096),
         include=dict(type="string", default="*", minLength=1, maxLength=512),
         literal=dict(type="boolean", default=False), ignoreCase=dict(type="boolean", default=False),
         multiline=dict(type="boolean", default=False), context=_number(0, 8, 0),
         limit=_number(1, 200, 100), offset=_number(0, 2147483647, 0)), "pattern")
_MAX_ENTRIES = 20000
_MAX_TOTAL = 16 * MIB
_LOCAL_MAX_TOTAL = 64 * MIB
_MAX_FILES = 3000
_REGEX_SECONDS = 1.0
_SCAN_SECONDS = 6.0
_OUTPUT = 22000

# Plain data only through anonymous pipes. A thread timeout cannot stop a
# backtracking regular expression while the interpreter lock is held.
_WORKER = r"""
import json, re, sys
try:
    import resource
    resource.setrlimit(resource.RLIMIT_AS, (256 << 20, 256 << 20))
except (ImportError, OSError, ValueError, AttributeError):
    pass
def emit(value):
    print(json.dumps(value, separators=(',', ':')), flush=True)
source = sys.stdin.buffer
pattern, literal, fold, multiline = json.loads(source.readline())
try:
    rx = re.compile(re.escape(pattern) if literal else pattern,
                    (re.I if fold else 0) | (re.M | re.S if multiline else 0))
except (re.error, OverflowError, ValueError, RecursionError):
    emit(False)
    sys.exit(0)
emit(True)
def hits(text):
    if not multiline:
        for n, line in enumerate(text.removesuffix('\n').split('\n'), 1):
            match = rx.search(line)
            if match:
                yield n, match.start()+1, n
        return
    prev, n, last = 0, 1, 0
    for m in rx.finditer(text):
        pos = m.start()
        if pos == len(text) and text.endswith('\n'):
            break
        n += text.count('\n', prev, pos)
        prev = pos
        if n != last:
            last = n
            yield n, pos - text.rfind('\n', 0, pos), n + text.count('\n', pos, max(pos, m.end()-1))
for raw in source:
    skip, count, text = json.loads(raw)
    rows = []
    seen = 0
    for span in hits(text):
        seen += 1
        if seen > skip:
            rows.append(span)
            if len(rows) >= count:
                break
    emit((seen, rows))
"""


@contextmanager
def _regex(core, opts):
    process = subprocess.Popen([sys.executable, "-I", "-B", "-S", "-c", _WORKER],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        cwd="/", env={}, close_fds=True, bufsize=0)
    try:
        writer, reader = process.stdin.fileno(), process.stdout.fileno()
        os.set_blocking(writer, False)
        os.set_blocking(reader, False)

        def exchange(message):
            end = time.monotonic() + _REGEX_SECONDS
            pending = memoryview((json.dumps(message, ensure_ascii=False) + "\n").encode())
            reply = bytearray()
            while True:
                core._allowed(())
                delay = min(.04, end - time.monotonic())
                if delay <= 0:
                    raise Refused("Search pattern took too long. Simplify it or use literal mode.")
                try:
                    if pending:
                        if select.select([], [writer], [], delay)[1]:
                            pending = pending[os.write(writer, pending[:65536]):]
                    elif select.select([reader], [], [], delay)[0]:
                        data = os.read(reader, 16384)
                        if not data or len(reply) + len(data) > 32768:
                            break
                        reply.extend(data)
                        if reply.endswith(b"\n"):
                            return json.loads(reply)
                except BlockingIOError:
                    continue
                except (BrokenPipeError, json.JSONDecodeError):
                    break
            raise Refused("Search pattern exceeded the regex worker limits. Try a simpler pattern.")
        if not exchange([opts[k] for k in ("pattern", "literal", "ignoreCase", "multiline")]):
            raise Refused("Invalid regular expression. Correct the pattern or use literal mode.")
        yield exchange
    finally:
        process.stdin.close()
        process.stdout.close()
        if process.poll() is None:
            process.kill()
        process.wait()


def _files(core, path, include, result, deadline):
    # Reuse the same path-component and ** semantics as workspace_glob.
    from tesolo_workspace_tools import _match
    matches = _match(include)
    start = _parts(path, directory=True)
    core._allowed(start)
    if start:
        with core._folder(start[:-1]) as fd:
            info = os.stat(start[-1], dir_fd=fd, follow_symlinks=False)
        if not stat.S_ISDIR(info.st_mode):
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise Refused("Choose a visible file or directory without links.")
            if matches(start[-1:]) or matches(start):
                yield start, True, info.st_size
            return
    todo = deque([()])
    while todo:
        rel = todo.popleft()
        current = start + rel
        names = []
        try:
            with core._folder(current) as fd, os.scandir(fd) as children:
                for child in children:
                    core._allowed(())
                    if result["scannedEntries"] >= _MAX_ENTRIES or time.monotonic() > deadline:
                        result["truncationReasons"].append(
                            "maxScannedEntries" if result["scannedEntries"] >= _MAX_ENTRIES else "time")
                        break
                    result["scannedEntries"] += 1
                    names.append(child.name)
                for name in sorted(names):
                    core._allowed(())
                    if time.monotonic() > deadline:
                        if "time" not in result["truncationReasons"]:
                            result["truncationReasons"].append("time")
                        return
                    child_rel = rel + (name,)
                    try:
                        parts = _parts("/".join(start + child_rel))
                        core._allowed(parts)
                        info = os.stat(name, dir_fd=fd, follow_symlinks=False)
                    except (OSError, ValueError):
                        result["skippedEntries"] += 1
                        continue
                    if stat.S_ISDIR(info.st_mode):
                        todo.append(child_rel)
                    elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and matches(child_rel):
                        yield parts, False, info.st_size
        except OSError:
            if not rel:
                raise
            result["skippedEntries"] += 1
        if result["truncationReasons"]:
            return


def _line(lines, number, column=1, width=150):
    line = lines[number-1]
    start = max(0, column-1 - width//3)
    row = dict(line=number, text=line[start:start+width])
    if start or len(line) > width:
        row.update(textTruncated=True, textStartColumn=start+1)
    return row


def _hit(path, lines, span, context):
    number, column, end = span
    row = _line(lines, number, column, 480)
    row.update(path=path, column=column)
    if end > number:
        row["endLine"] = end
        row["endText"] = lines[end-1][:150]
    if context:
        row["before"] = [_line(lines, n) for n in range(max(1, number-context), number)]
        row["after"] = [_line(lines, n) for n in range(end+1, min(end+context, len(lines))+1)]
    return row


def _size(obj):
    return len(json.dumps(obj, ensure_ascii=False, separators=(",", ":")))


@contextmanager
def _literal_matcher(core, opts):
    """In-process linear-time matcher for literal searches (cannot backtrack)."""
    pattern = opts["pattern"]
    fold = bool(opts["ignoreCase"])
    multiline = bool(opts["multiline"])
    rx = re.compile(re.escape(pattern), (re.I if fold else 0) | (re.M | re.S if multiline else 0))
    ascii_needle = pattern.lower() if (fold and pattern.isascii()) else (pattern if not fold else None)

    def exchange(message):
        core._allowed(())
        skip, count, text = message
        if ascii_needle is not None:
            hay = text.lower() if fold else text
            if ascii_needle not in hay:
                return 0, []
        rows = []
        seen = 0
        if not multiline:
            for n, line in enumerate(text.removesuffix("\n").split("\n"), 1):
                match = rx.search(line)
                if match:
                    seen += 1
                    if seen > skip:
                        rows.append((n, match.start() + 1, n))
                        if len(rows) >= count:
                            break
            return seen, rows
        prev, n, last = 0, 1, 0
        for m in rx.finditer(text):
            pos = m.start()
            if pos == len(text) and text.endswith("\n"):
                break
            n += text.count("\n", prev, pos)
            prev = pos
            if n != last:
                last = n
                seen += 1
                if seen > skip:
                    rows.append((n, pos - text.rfind("\n", 0, pos), n + text.count("\n", pos, max(pos, m.end() - 1))))
                    if len(rows) >= count:
                        break
        return seen, rows

    yield exchange


def search(core, *, local=False, maxFileBytes=None, maxFiles=None, **options):
    opts = _check("grep", options, {"grep":SPEC})
    root, offset, limit = opts["path"], opts["offset"], opts["limit"]
    core._allowed(())
    result = dict(path=root, offset=offset, matches=[], searchedFiles=0, searchedBytes=0,
                  scannedEntries=0, skippedEntries=0, truncated=False, truncationReasons=[])
    hits, reasons = result["matches"], result["truncationReasons"]
    remaining = _OUTPUT - _size(result) - 200
    skip = offset
    attempts = total = 0
    total_cap = _LOCAL_MAX_TOTAL if local else _MAX_TOTAL
    deadline = time.monotonic() + _SCAN_SECONDS
    matcher_ctx = _literal_matcher(core, opts) if opts["literal"] else _regex(core, opts)
    with matcher_ctx as exchange:
        files=(core.grep_files(root,opts["include"],result,deadline) if local
               else _files(core,root,opts["include"],result,deadline))
        for parts, direct, size in files:
            core._allowed(parts)
            if time.monotonic() > deadline or attempts >= (maxFiles or _MAX_FILES):
                reasons.append("maxFiles" if attempts >= (maxFiles or _MAX_FILES) else "time")
                break
            if size > (maxFileBytes or (_MAX_TOTAL if local else MIB)) and not direct:
                result["skippedEntries"] += 1
                result["oversizeFiles"] = result.get("oversizeFiles", 0) + 1
                continue
            if not local:
                # Bound bytes consumed even when a file turns out to be binary.
                if total + size > total_cap:
                    reasons.append("maxTotalBytes")
                    break
                attempts += 1
                total += size
            try:
                if local:
                    if total + size > total_cap:
                        reasons.append("maxTotalBytes")
                        break
                    with open(parts[0],"rb") as stream:
                        info=os.fstat(stream.fileno())
                        head=stream.read(min(4096, size + 1))
                        if b"\x00" in head:
                            result["skippedEntries"] += 1
                            continue
                        tail=stream.read(max(0, size - len(head) + 1))
                    raw=head+tail
                    if len(raw)>size or b"\x00" in raw:raise ValueError()
                    text=raw.decode()
                    attempts += 1
                    total += len(raw)
                else:
                    with core._folder(parts[:-1]) as folder:
                        text, info, _ = _read(folder, parts[-1], min(MIB, size))
            except (OSError, ValueError):
                core._allowed(())
                if direct:
                    raise
                result["skippedEntries"] += 1
                continue
            result["searchedFiles"] += 1
            result["searchedBytes"] += info.st_size
            if not text:
                continue
            text = text.replace("\r\n", "\n").replace("\r", "\n")
            seen, spans = exchange([skip, limit+1-len(hits), text])
            skip = max(0, skip-seen)
            if not spans:
                continue
            lines = text.removesuffix("\n").split("\n")
            for span in spans:
                if len(hits) == limit:
                    reasons.append("limit")
                    break
                row = _hit("/".join(parts), lines, span, opts["context"])
                if _size(row) + 1 > remaining and not hits:
                    row = _hit("/".join(parts), lines, span, 0)
                    row["contextTruncated"] = True
                cost = _size(row) + 1
                if cost > remaining:
                    reasons.append("output")
                    break
                remaining -= cost
                hits.append(row)
            if "output" in reasons or "limit" in reasons:
                result["nextOffset"] = offset + len(hits)
                break
    core._allowed(())
    result["truncated"] = bool(reasons)
    return result
