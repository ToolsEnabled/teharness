"""Read-only local project inspection for the extended ToolsEngine catalog."""
from __future__ import annotations

import collections
import difflib
import hashlib
import json
import unicodedata
from pathlib import PurePosixPath
from tesolo_core_tools import _spec, _number, MIB, Refused


FILE = dict(type="string", description="Visible file relative to the project root.", maxLength=4096)
FOLDER = dict(type="string", description="Visible project folder.", default=".", maxLength=4096)
PAGE = dict(offset=_number(0, 2**31-1, 0), limit=_number(1, 200, 50))
TOOLS = (
    _spec("project_tree", "Walk a folder recursively. Show directories and visible files with byte sizes, "
          "relative paths and scan coverage. Depth 1 lists immediate children.",
          dict(path=FOLDER, depth=_number(1, 24, 4), **PAGE)),
    _spec("project_storage", "Find large files and disk usage by extension and top-level folder in a project.",
          dict(path=FOLDER, largest=_number(1, 50, 10))),
    _spec("project_duplicates", "Find groups of identical files by size and SHA-256. "
          "Read only likely duplicates. Report skipped files and scan coverage.",
          dict(path=FOLDER, minimumBytes=_number(0, 32*MIB, 1), **PAGE)),
    _spec("file_digest", "Measure a file and compute SHA-256, including binary assets up to 32 MiB. "
          "Optionally verify a known digest without printing the content.",
          dict(path=FILE, expectedSha256=dict(type="string",pattern="[a-fA-F0-9]{64}")), "path"),
    _spec("file_excerpt", "Read numbered lines of a UTF-8 file with its SHA-256. "
          "Use a negative start to count back from the end. Use column to page a very long line.",
          dict(path=FILE, start=_number(-2**31, 2**31-1, 1), lines=_number(1, 200, 60),
               column=_number(1, MIB+1, 1)), "path"),
    _spec("file_compare", "Compare two project text files. Return a unified diff with line counts, "
          "file fingerprints and a continuation offset in diff lines.",
          dict(before=FILE, after=FILE, context=_number(0, 25, 3), **PAGE), "before", "after"),
    _spec("file_text_health", "Check a text file for mixed line endings, missing final newlines, "
          "trailing space, byte-order marks, invalid UTF-8, and invisible control or formatting characters.",
          dict(path=FILE, **PAGE), "path"),
)


def page(records, *, offset, limit, key="items", **meta):
    """Page complete records so model consumers always receive valid JSON."""
    selected = []
    left = 19_000 - len(json.dumps(meta, ensure_ascii=False))
    for item in records[offset:offset+limit]:
        used = len(json.dumps(item, ensure_ascii=False)) + 1
        if used > left:
            if selected:
                break
            raise Refused("One result is too large. Use a more specific selection or file_excerpt.")
        selected.append(item)
        left -= used
    meta.update(total=len(records), offset=offset)
    meta[key] = selected
    if offset + len(selected) < len(records):
        meta["nextOffset"] = offset + len(selected)
    return meta


def _walk(core, path, depth=24):
    queue = collections.deque([(path, 1)])
    rows = []
    failures = hidden = unscanned = folders = 0
    while queue and folders < 500 and len(rows) < 10_000:
        folder, level = queue.popleft()
        core._allowed(())
        try:
            batch = core._list(folder, limit=2000)
        except (ValueError, OSError):
            if folder == path:
                raise
            failures += 1
            continue
        folders += 1
        hidden += batch["skippedEntries"]
        unscanned += int(batch["truncated"])
        for item in batch["entries"]:
            if len(rows) >= 10_000:
                unscanned += 1
                break
            rel = item["name"] if folder == "." else folder + "/" + item["name"]
            entry = dict(path=rel, type=item["type"], depth=level)
            if item["type"] == "file":
                entry["bytes"] = item["size"]
            elif level < depth:
                queue.append((rel, level+1))
            rows.append(entry)
    at_boundary = sum(row["depth"] == depth and row["type"] == "directory" for row in rows)
    return rows, dict(path=path, foldersScanned=folders, hiddenOrSkipped=hidden,
                      unreadableFolders=failures, depth=depth, atDepthLimit=at_boundary,
                      incomplete=bool(queue or unscanned or failures or at_boundary))


def _storage(files, meta, largest):
    extensions = collections.Counter()
    folders = collections.Counter()
    for row in files:
        rel = PurePosixPath(row["path"]).relative_to(meta["path"])
        extensions[rel.suffix.casefold() or "(no extension)"] += row["bytes"]
        folders[rel.parts[0]+"/" if len(rel.parts)>1 else "."] += row["bytes"]
    ordered = sorted(files, key=lambda r: (-r["bytes"], r["path"]))
    def leaders(counts):
        return {name: amount for name, amount in counts.most_common(8)}
    return page(ordered, offset=0, limit=largest, key="largest", files=len(files),
                bytes=sum(extensions.values()), topExtensionsBytes=leaders(extensions),
                topFoldersBytes=leaders(folders), **meta)


def _duplicates(core, files, meta, minimumBytes, **paging):
    by_size = collections.defaultdict(list)
    for row in files:
        if row["bytes"] >= minimumBytes:
            by_size[row["bytes"]].append(row["path"])
    groups = collections.defaultdict(list)
    remaining = 128 * MIB
    skipped = count = 0
    for size, paths in sorted(by_size.items()):
        if len(paths) < 2:
            continue
        for path in paths:
            core._allowed(())
            if size > min(remaining, 32*MIB) or count >= 2000:
                skipped += 1
                continue
            try:
                raw = core.read_bytes(path, limit=max(1, size))
                if len(raw) != size:
                    skipped += 1
                    continue
            except (Refused, OSError):
                skipped += 1
                continue
            remaining -= size
            count += 1
            groups[(size,hashlib.sha256(raw).hexdigest())].append(path)
    items = []
    for (size, digest), paths in sorted(groups.items(), reverse=True):
        if len(paths) > 1:
            for path in paths[1:]:
                items.append(dict(path=path, identicalTo=paths[0], bytes=size, sha256=digest))
    meta["incomplete"] |= bool(skipped)
    return page(items, **paging, **meta, hashed=count, skippedCandidates=skipped,
                duplicateBytes=sum(row["bytes"] for row in items), minimumBytes=minimumBytes)


def _excerpt(core, path, start, lines, column):
    if not start:
        raise Refused("Line numbers start at 1. Use -1 for the last line.")
    data = core._read_file(path)
    source = data.pop("content").splitlines()
    first = max(len(source) + start, 0) if start < 0 else start - 1
    data.update(totalLines=len(source), lines=[])
    budget = 16_000
    for i in range(first, min(first+lines, len(source))):
        if budget < 128:
            data["nextStart"] = i+1
            break
        line = source[i]
        col = column if i == first else 1
        part = line[col-1:col-1+budget-2]
        if len(json.dumps(part,ensure_ascii=False)) > budget:
            low, high = 0, len(part)
            while low < high:
                mid = (low+high+1)//2
                if len(json.dumps(part[:mid],ensure_ascii=False)) <= budget:
                    low = mid
                else:
                    high = mid-1
            part = part[:low]
        data["lines"].append(dict(line=i+1, column=col, text=part))
        budget -= len(json.dumps(part,ensure_ascii=False)) + 45
        if col-1+len(part) < len(line):
            data.update(nextStart=i+1, nextColumn=col+len(part))
            break
    else:
        if first+lines < len(source):
            data["nextStart"] = first+lines+1
    return data


def _compare(core, before, after, context, **paging):
    a, b = core._read_file(before), core._read_file(after)
    x, y = (r["content"].splitlines(keepends=True) for r in (a, b))
    if a["sha256"] != b["sha256"] and len(x)*len(y)>32_000_000:
        raise Refused("This diff would be too large. Compare shorter excerpts.")
    diff = [] if a["sha256"] == b["sha256"] else list(
        difflib.unified_diff(x,y,fromfile=before,tofile=after,n=context))
    return page(diff, **paging, key="diff", identical=not diff,
                before=dict(path=before,lines=len(x),sha256=a["sha256"]),
                after=dict(path=after,lines=len(y),sha256=b["sha256"]))


def _health(core, path, **paging):
    raw = core.read_bytes(path, limit=MIB)
    try:
        text = raw.decode()
    except UnicodeDecodeError as exc:
        return dict(path=path, utf8=False, firstInvalidByte=exc.start)
    crlf = text.count("\r\n")
    endings = dict(CRLF=crlf, LF=text.count("\n")-crlf, CR=text.count("\r")-crlf)
    anomalies = []
    for i,line in enumerate(text.splitlines(),1):
        if line.rstrip(" \t") != line:
            anomalies.append(dict(line=i, kind="trailing whitespace"))
        for j,ch in enumerate(line,1):
            if ch != "\t" and unicodedata.category(ch) in ("Cf","Cc"):
                anomalies.append(dict(line=i,column=j,kind=unicodedata.name(ch,"control"),
                                      code=f"U+{ord(ch):04X}"))
                break
        if len(anomalies) >= 2000:
            break
    return page(anomalies, **paging, path=path,utf8=True,bom=text.startswith("\ufeff"),
                endings=endings, mixed=sum(bool(v) for v in endings.values())>1,
                finalNewline=text.endswith(("\r","\n")), incomplete=len(anomalies)>=2000)


def call(core, name, args):
    if name.startswith("project_"):
        rows, meta = _walk(core, args["path"], args.get("depth",24))
        paging = {k:v for k,v in args.items() if k not in ("path","depth")}
        if name == "project_tree":
            return page(rows, **meta, **paging)
        files = [row for row in rows if row["type"] == "file"]
        if name == "project_storage":
            return _storage(files, meta, **paging)
        if name == "project_duplicates":
            return _duplicates(core, files, meta, **paging)
    if name == "file_digest":
        raw = core.read_bytes(args["path"])
        result = dict(path=args["path"], bytes=len(raw), sha256=hashlib.sha256(raw).hexdigest())
        if "expectedSha256" in args:
            result["matches"] = result["sha256"] == args["expectedSha256"].lower()
        return result
    return {"file_excerpt":_excerpt, "file_compare":_compare, "file_text_health":_health}[name](core, **args)
