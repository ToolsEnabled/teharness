"""Bounded, read-only source analysis. Workspace data is never imported or run."""
from __future__ import annotations

import ast
from collections import Counter, defaultdict, deque
import io
import json
import re
import sys
import tokenize
import warnings

from tesolo_core_tools import _spec, _number, STRING, Refused


_PATH = dict(STRING, minLength=1, maxLength=512, description="Visible workspace-relative file.")
_DIR = dict(_PATH, default=".", description="Project or import root in the workspace.")
_PAGE = dict(limit=_number(1, 200, 60), offset=_number(0, 1_000_000, 0))
_PUBLIC = dict(type="boolean", default=True)
_FILE_LIMIT = 256 * 1024
_PROJECT_LIMIT = 1024 * 1024
_DEF = (ast.FunctionDef, ast.AsyncFunctionDef)
_DECL = _DEF + (ast.ClassDef,)


def _file(name, description, **options):
    return _spec(name, description, dict(_PAGE, path=_PATH, **options), "path")


def _project(name, description, *required, **options):
    return _spec(name, description, dict(_PAGE, path=_DIR, maxFiles=_number(1, 128, 80), **options),
                 *required)


TOOLS = (
    _spec("python_syntax", "Parse Python syntax without executing code. Report the first parse error.",
          dict(path=_PATH), "path"),
    _file("python_imports", "List Python import statements with relative levels, aliases and lexical scope."),
    _file("python_import_usage", "Count static reads and explicit exports of imported bindings. "
          "Dynamic use and side effects are not inferred."),
    _file("python_signatures", "Show classes, functions and methods with call signatures, annotations "
          "and export status. Default expressions are hidden.",
          publicOnly=dict(type="boolean", default=False)),
    _spec("python_api_diff", "Compare public Python declarations in two source files. Detect added, "
          "removed or changed signatures, defaults, decorators and bases.",
          dict(_PAGE, path=_PATH, after=dict(_PATH, description="Newer Python file.")), "path", "after"),
    _file("python_call_graph", "Group Python call sites by lexical caller and written callee. "
          "Dynamic dispatch is not resolved."),
    _file("python_complexity", "Rank Python functions by branch count, Boolean alternatives, "
          "comprehensions, handlers and nesting. Nested functions are measured separately."),
    _file("python_doc_coverage", "Measure Python docstring coverage by declaration and find missing docs.",
          publicOnly=_PUBLIC),
    _file("python_annotation_coverage", "Count parameter and return annotations per Python function. "
          "Identify missing names, excluding conventional method receivers.", publicOnly=_PUBLIC),
    _file("python_class_hierarchy", "Show declared Python bases, fields, methods and overrides "
          "of directly named local bases."),
    _file("python_exception_flow", "Map explicit raises, re-raises, exception chaining and "
          "catch clauses by Python scope."),
    _file("python_async_sites", "Locate Python coroutines, awaits, asynchronous iteration, "
          "context managers and generator yields."),
    _project("python_import_origins", "Classify imported roots as local, standard library, external "
             "or unresolved using Python files under an import root."),
    _project("python_dependency_graph", "Build local Python module import edges and their source lines. "
             "Includes conditional and function-local imports."),
    _project("python_dependents", "Find Python modules that import a module directly or transitively. "
             "Report distance and the next hop toward it.", "module",
             module=dict(STRING, minLength=1, maxLength=256, description="Dotted module name, e.g. app.io."),
             transitive=dict(type="boolean", default=True)),
    _project("python_import_cycles", "Find mutually importing Python module groups and self-imports "
             "without importing project code."),
    _project("python_test_inventory", "Discover Python test functions and methods, parametrization, "
             "async tests and skip decorators by naming convention."),
    _project("python_entry_points", "Find Python module entry points and __main__ guards with "
             "the calls they make."),
    _file("source_package_manifest", "Read npm package.json dependency ranges and script names. "
          "Script bodies and arbitrary references are omitted."),
    _file("source_package_lock", "Inspect npm lockfile versions 1 to 3. Group package versions and "
          "instances, optionally restricting results to packages locked at multiple versions.",
          duplicatesOnly=dict(type="boolean", default=False)),
    _file("source_requirements", "Inspect Python pip requirements, extras, pins and direct references. "
          "No includes or URLs are followed and markers are not evaluated."),
)
_NAMES = {tool["name"] for tool in TOOLS}
_PROJECTS = {tool["name"] for tool in TOOLS if "maxFiles" in tool["inputSchema"]["properties"]}


def _clip(value, size=180):
    return value if len(value) <= size else value[:size - 1] + "…"


def _page(args, rows, **meta):
    """Keep each JSON page below the terminal's message limit, even for Unicode."""
    offset = args.get("offset", 0)
    limit = args.get("limit", 60)
    if type(offset) is not int or type(limit) is not int or not 0 <= offset <= 1_000_000 or not 1 <= limit <= 200:
        raise Refused("Choose a valid result offset and limit.")
    result = dict(meta, offset=offset, total=len(rows), rows=[])
    size = len(json.dumps(result))
    for row in rows[offset:offset + limit]:
        size += len(json.dumps(row)) + 2
        if size > 22_000:
            if not result["rows"]:
                raise Refused("A result is too large. Select a smaller source.")
            break
        result["rows"].append(row)
    index = offset + len(result["rows"])
    result["truncated"] = index < len(rows)
    if result["truncated"]:
        result["nextOffset"] = index
    return result


def _read(core, path, limit=_FILE_LIMIT):
    data = core._read_file(path)
    if data["bytes"] > limit:
        raise Refused(f"Choose a file up to {limit // 1024} KiB for this analysis.")
    return data["content"].removeprefix("\ufeff"), {
        key: data[key] for key in ("path", "sha256", "bytes")
    }


def _parse(text, stats=None):
    # Bound the parser's input before constructing a tree. A short file can still
    # contain an arbitrarily long chain of unary operators or nested expressions.
    logical = nesting = 0
    try:
        for count, token in enumerate(tokenize.generate_tokens(io.StringIO(text).readline), 1):
            logical = 0 if token.type == tokenize.NEWLINE else logical + 1
            if token.type == tokenize.OP:
                if token.string in ("(", "[", "{"):
                    nesting += 1
                elif token.string in (")", "]", "}"):
                    nesting = max(0, nesting - 1)
            if (count > 40_000 or logical > 1024 or nesting > 128 or len(token.string) > 32_768
                    or (token.type == tokenize.NUMBER and len(token.string) > 1024)):
                raise Refused("The Python source is too complex to parse here.")
    except (MemoryError, RecursionError, OverflowError):
        raise Refused("The Python source is too complex to parse here.") from None
    except (tokenize.TokenError, SyntaxError):
        pass  # The parser below provides the precise syntax location.
    try:
        with warnings.catch_warnings():
            warnings.filterwarnings("ignore", category=SyntaxWarning, module=r"^<source>$")
            tree = ast.parse(text, filename="<source>")
    except SyntaxError as error:
        return None, dict(kind=type(error).__name__, message=_clip(error.msg),
                          line=error.lineno, column=error.offset)
    except (MemoryError, RecursionError, ValueError, OverflowError):
        raise Refused("The Python source is too complex to parse here.") from None
    pending = [(tree, 0)]
    count = 0
    while pending:
        node, depth = pending.pop()
        count += 1
        if depth > 70 or count > 40_000:
            raise Refused("The Python syntax tree exceeds the analysis budget.")
        pending.extend((child, depth + 1) for child in ast.iter_child_nodes(node))
    if stats is not None:
        stats["nodes"] += count
    return tree, None


def _require_tree(text):
    tree, error = _parse(text)
    if error:
        raise Refused(f"Python syntax error on line {error['line']}. Use python_syntax for details.")
    return tree


def _nodes(tree, scope=()):
    """Yield lexical scopes. Defaults, bases and decorators belong to the enclosing scope."""
    yield tree, scope
    definition = isinstance(tree, _DECL + (ast.Lambda,))
    for field, value in ast.iter_fields(tree):
        owner = scope + (tree,) if definition and field == "body" else scope
        for child in value if isinstance(value, list) else (value,):
            if isinstance(child, ast.AST):
                yield from _nodes(child, owner)


def _owner(scope):
    return _clip(".".join(_clip(getattr(n, "name", f"<lambda@{n.lineno}>")) for n in scope)) or "<module>"


def _qualified(node, scope):
    return _owner(scope + (node,))


def _expr(node, depth=0):
    """Format names and common type expressions without reproducing literal values."""
    if depth >= 10:
        return "…"
    def sub(child):
        return _expr(child, depth + 1)
    if isinstance(node, ast.Name):
        return _clip(node.id, 100)
    if isinstance(node, ast.Attribute):
        return _clip(sub(node.value) + "." + node.attr)
    if isinstance(node, ast.Call):
        return _clip(sub(node.func) + "(…)")
    if isinstance(node, ast.Subscript):
        return _clip(sub(node.value) + "[" + sub(node.slice) + "]")
    if isinstance(node, (ast.Tuple, ast.List)):
        body = ", ".join(sub(child) for child in node.elts[:8])
        return _clip(body + (", …" if len(node.elts) > 8 else ""))
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr):
        return _clip(sub(node.left) + " | " + sub(node.right))
    if isinstance(node, ast.Constant) and node.value is None:
        return "None"
    if isinstance(node, ast.Constant) and node.value is Ellipsis:
        return "..."
    return "…"


def _decorators(node):
    return [_expr(d.func if isinstance(d, ast.Call) else d) for d in node.decorator_list]


def _parameters(node):
    a = node.args
    positional = a.posonlyargs + a.args
    start = len(positional) - len(a.defaults)
    for index, arg in enumerate(positional):
        yield arg, "", index >= start
        if index + 1 == len(a.posonlyargs):
            yield None, "/", False
    if a.vararg:
        yield a.vararg, "*", False
    elif a.kwonlyargs:
        yield None, "*", False
    for arg, default in zip(a.kwonlyargs, a.kw_defaults):
        yield arg, "", default is not None
    if a.kwarg:
        yield a.kwarg, "**", False


def _signature(node):
    if isinstance(node, ast.ClassDef):
        bases = ", ".join(map(_expr, node.bases))
        return _clip("class " + node.name + ("(" + bases + ")" if bases else ""), 420)
    tokens = []
    for arg, prefix, default in _parameters(node):
        text = prefix
        if arg:
            text += arg.arg
            if arg.annotation:
                text += ": " + _expr(arg.annotation)
            if default:
                text += "=…"
        tokens.append(text)
    prefix = "async def " if isinstance(node, ast.AsyncFunctionDef) else "def "
    ret = (" -> " + _expr(node.returns)) if node.returns else ""
    return _clip(prefix + node.name + "(" + ", ".join(tokens) + ")" + ret, 420)


def _exports(tree):
    """Return explicit literal exports, or use conventional visibility when dynamic."""
    names = None
    mode = "convention"
    for node in tree.body:
        if not isinstance(node, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
            continue
        targets = node.targets if isinstance(node, ast.Assign) else [node.target]
        if not any(isinstance(t, ast.Name) and t.id == "__all__" for t in targets):
            continue
        value = node.value
        if (not isinstance(value, (ast.List, ast.Tuple, ast.Set))
                or not all(isinstance(e, ast.Constant) and isinstance(e.value, str)
                           and e.value.isidentifier() for e in value.elts)):
            names, mode = None, "dynamic"
            continue
        more = {item.value for item in value.elts}
        if isinstance(node, ast.AugAssign):
            if names is None or not isinstance(node.op, ast.Add):
                names, mode = None, "dynamic"
                continue
            names.update(more)
        else:
            names, mode = more, "explicit"
    return names, mode


def _public(node, scope, exports):
    path = scope + (node,)
    if any(not isinstance(p, ast.ClassDef) for p in scope):
        return False
    first = path[0].name
    if not (first in exports if exports is not None else not first.startswith("_")):
        return False
    return all(not p.name.startswith("_") or p.name.startswith("__") and p.name.endswith("__")
               for p in path[1:])


def _declarations(tree, public_only):
    exports, _ = _exports(tree)
    for node, scope in _nodes(tree):
        if isinstance(node, _DECL):
            public = _public(node, scope, exports)
            if public or not public_only:
                yield node, scope, public


def _signature_row(node, scope, public):
    kind = "class" if isinstance(node, ast.ClassDef) else "function"
    if kind == "function" and scope and isinstance(scope[-1], ast.ClassDef):
        kind = "method"
    return dict(name=_qualified(node, scope), kind=kind, line=node.lineno,
                public=public, signature=_signature(node),
                decorators=[_clip(d, 80) for d in _decorators(node)[:8]])


def _imports(tree):
    for node, scope in _nodes(tree):
        if isinstance(node, ast.Import):
            for item in node.names:
                yield scope, item.lineno, 0, item.name, None, item.asname or item.name.split(".")[0]
        if isinstance(node, ast.ImportFrom):
            for item in node.names:
                yield scope, item.lineno, node.level, node.module or "", item.name, item.asname or item.name


def _usage(tree):
    bindings, masks = defaultdict(set), defaultdict(set)
    for scope, _, _, _, _, name in _imports(tree):
        bindings[scope].add(name)
    reads = Counter()
    for node, scope in _nodes(tree):
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
            masks[scope].add(node.id)
        if isinstance(node, _DECL):
            masks[scope].add(node.name)
        if isinstance(node, _DEF + (ast.Lambda,)):
            masks[scope + (node,)].update(a.arg for a, _, _ in _parameters(node) if a)
    for node, scope in _nodes(tree):
        if not isinstance(node, ast.Name) or not isinstance(node.ctx, ast.Load):
            continue
        for i in range(len(scope), -1, -1):
            owner = scope[:i]
            if i < len(scope) and owner and isinstance(owner[-1], ast.ClassDef):
                continue
            if node.id in bindings.get(owner, ()):
                reads[owner, node.id] += 1
                break
            if node.id in masks.get(owner, ()):
                break
    return reads


def _import_rows(tree, usage):
    reads = _usage(tree) if usage else None
    exports, _ = _exports(tree)
    for scope, line, level, source, member, name in _imports(tree):
        row = dict(scope=_owner(scope), line=line, module=_clip("." * level + source),
                   level=level, member=_clip(member) if member else None, binding=_clip(name))
        if usage:
            row.update(reads=reads[scope, name] if name != "*" else None,
                       explicitlyExported=bool(not scope and exports and name in exports),
                       directive=(source == "__future__" and not level))
        yield row


def _api(tree):
    # Compare structural data internally. Never emit default values or decorators' arguments.
    def shape(values):
        return tuple(ast.dump(x) if x is not None else None for x in values)
    result = defaultdict(list)
    for node, scope, _ in _declarations(tree, True):
        key = tuple(p.name for p in scope + (node,))
        fields = dict(kind=type(node).__name__, decorators=shape(node.decorator_list),
                      typeParameters=shape(getattr(node, "type_params", ())))
        if isinstance(node, ast.ClassDef):
            fields["bases"] = shape(node.bases + node.keywords)
        else:
            fields["parameters"] = tuple((prefix, ast.dump(arg) if arg else None, default)
                                         for arg, prefix, default in _parameters(node))
            fields["defaults"] = shape(node.args.defaults + node.args.kw_defaults)
            fields["returns"] = shape([node.returns])
        result[key].append((_signature(node), node.lineno, fields))
    exports, _ = _exports(tree)
    if exports is not None:
        for scope, line, level, source, member, binding in _imports(tree):
            if not scope and binding in exports and (binding,) not in result:
                result[(binding,)].append((_clip("export " + binding), line,
                                           dict(kind="import", origin=(level, source, member))))
    return result


def _api_changes(old, new):
    before, after = _api(old), _api(new)
    for key in sorted(before.keys() | after.keys()):
        left, right = before.get(key, []), after.get(key, [])
        if [r[2] for r in left] == [r[2] for r in right]:
            continue
        change = "added" if not left else "removed" if not right else "changed"
        result = dict(name=_clip(".".join(key)), change=change)
        if left and right:
            differences = {"variants"} if len(left) != len(right) else set()
            for (_, _, a), (_, _, b) in zip(left, right):
                differences.update(k for k in a.keys() | b.keys() if a.get(k) != b.get(k))
            result["differences"] = sorted(differences)
        for label, values in (("before", left), ("after", right)):
            if values:
                result[label] = dict(signature=values[0][0], line=values[0][1], variants=len(values))
        yield result


def _coverage(tree, annotations, public_only):
    rows = []
    if not annotations:
        rows.append(dict(name="<module>", line=1, documented=bool((ast.get_docstring(tree, clean=False) or "").strip())))
    total = covered = 0
    for node, scope, _ in _declarations(tree, public_only):
        row = dict(name=_qualified(node, scope), line=node.lineno)
        if annotations:
            if isinstance(node, ast.ClassDef):
                continue
            args = [a for a, _, _ in _parameters(node) if a]
            if (scope and isinstance(scope[-1], ast.ClassDef) and args
                    and args[0].arg in ("self", "cls") and "staticmethod" not in _decorators(node)):
                args = args[1:]
            missing = [_clip(a.arg, 60) for a in args if not a.annotation]
            row.update(parameters=len(args), annotated=len(args) - len(missing),
                       missing=missing[:12], missingCount=len(missing), returnAnnotated=bool(node.returns))
            total += len(args) + 1
            covered += row["annotated"] + row["returnAnnotated"]
        else:
            row["documented"] = bool((ast.get_docstring(node, clean=False) or "").strip())
        rows.append(row)
    if not annotations:
        total, covered = len(rows), sum(row["documented"] for row in rows)
    return rows, dict(covered=covered, possible=total, percent=round(100 * covered / total, 1) if total else None)


def _complexity(tree):
    rows = []
    decisions = (ast.If, ast.IfExp, ast.For, ast.AsyncFor, ast.While, ast.ExceptHandler)
    for node, scope, _ in _declarations(tree, False):
        if not isinstance(node, _DEF):
            continue
        score, nesting, returns = 1, 0, 0
        stack = [(child, 0) for child in node.body]
        while stack:
            child, depth = stack.pop()
            if isinstance(child, _DECL + (ast.Lambda,)):
                continue
            if isinstance(child, decisions):
                score += 1
                depth += 1
            elif isinstance(child, ast.BoolOp):
                score += len(child.values) - 1
            elif isinstance(child, ast.comprehension):
                score += 1 + len(child.ifs)
            elif isinstance(child, ast.match_case):
                wildcard = isinstance(child.pattern, ast.MatchAs) and child.pattern.pattern is None
                score += int(not wildcard) + int(child.guard is not None)
                depth += 1
            elif isinstance(child, ast.Return):
                returns += 1
            nesting = max(nesting, depth)
            stack.extend((inner, depth) for inner in ast.iter_child_nodes(child))
        rows.append(dict(name=_qualified(node, scope), line=node.lineno, decisions=score - 1,
                         complexity=score, nesting=nesting, returns=returns,
                         lines=node.end_lineno - node.lineno + 1))
    return sorted(rows, key=lambda row: (-row["complexity"], row["line"]))


def _calls(tree):
    rows = {}
    for node, scope in _nodes(tree):
        if not isinstance(node, ast.Call):
            continue
        key = _owner(scope), _expr(node.func)
        row = rows.setdefault(key, dict(caller=key[0], callee=key[1], line=node.lineno, count=0))
        row["line"] = min(row["line"], node.lineno)
        row["count"] += 1
    return list(rows.values())


def _classes(tree):
    classes = [(n, s) for n, s in _nodes(tree) if isinstance(n, ast.ClassDef)]
    methods = {(s, n.name): {m.name for m in n.body if isinstance(m, _DEF)} for n, s in classes}
    for node, scope in classes:
        own = methods[scope, node.name]
        overridden = set()
        for base in node.bases:
            if isinstance(base, ast.Name):
                overridden.update(own.intersection(methods.get((scope, base.id), set())))
        fields = [n.target.id for n in node.body if isinstance(n, ast.AnnAssign)
                  and isinstance(n.target, ast.Name)]
        yield dict(name=_qualified(node, scope), line=node.lineno,
                   bases=[_clip(_expr(n), 64) for n in node.bases[:6]], baseCount=len(node.bases),
                   methods=len(own), annotatedFields=len(fields), overrideCount=len(overridden),
                   overrides=[_clip(key, 64) for key in sorted(overridden)[:10]])


def _sites(tree, async_sites):
    for node, scope in _nodes(tree):
        target = None
        if async_sites:
            if isinstance(node, ast.AsyncFunctionDef):
                kind, target = "async def", node.name
            elif isinstance(node, ast.Await):
                kind, target = "await", _expr(node.value)
            elif isinstance(node, ast.AsyncFor) or isinstance(node, ast.comprehension) and node.is_async:
                kind, target = "async for", _expr(node.iter)
            elif isinstance(node, ast.AsyncWith):
                kind, target = "async with", _expr(node.items[0].context_expr)
            elif isinstance(node, ast.Yield) and scope and isinstance(scope[-1], ast.AsyncFunctionDef):
                kind = "async yield"
            else:
                continue
        elif isinstance(node, ast.Raise):
            kind = "raise from" if node.cause else "raise" if node.exc else "re-raise"
            if node.exc:
                target = _expr(node.exc.func if isinstance(node.exc, ast.Call) else node.exc)
        elif isinstance(node, ast.ExceptHandler):
            kind, target = "except", _expr(node.type) if node.type else "<all>"
        else:
            continue
        line = node.target.lineno if isinstance(node, ast.comprehension) else node.lineno
        yield dict(scope=_owner(scope), line=line, kind=kind, target=_clip(target) if target else None)


def _python_file(name, tree, args):
    meta = {}
    if name in ("python_imports", "python_import_usage"):
        rows = list(_import_rows(tree, name == "python_import_usage"))
    elif name == "python_signatures":
        meta["exports"] = _exports(tree)[1]
        rows = [_signature_row(*decl) for decl in _declarations(tree, args.get("publicOnly", False))]
    elif name in ("python_doc_coverage", "python_annotation_coverage"):
        rows, meta = _coverage(tree, name == "python_annotation_coverage", args.get("publicOnly", True))
    elif name == "python_complexity":
        rows = _complexity(tree)
    elif name == "python_call_graph":
        rows = _calls(tree)
    elif name == "python_class_hierarchy":
        rows = list(_classes(tree))
    elif name in ("python_exception_flow", "python_async_sites"):
        rows = list(_sites(tree, name == "python_async_sites"))
    else:
        raise Refused("Choose a source analysis tool.")
    if name != "python_complexity":
        rows.sort(key=lambda row: row["line"])
    return rows, meta


def _discover(core, root, max_files):
    """Use the same visible-file boundary as the workspace tools for every step."""
    if type(max_files) is not int or not 1 <= max_files <= 128:
        raise Refused("Choose 1 to 128 Python files.")
    todo = deque([(root, "")])
    paths, reasons = {}, set()
    stats = dict(directories=0, scannedEntries=0, files=0, bytes=0, nodes=0,
                 skipped=0, syntaxErrors=0, examples=[])
    while todo:
        if stats["directories"] >= 80 or stats["scannedEntries"] >= 5000:
            reasons.add("directory budget")
            break
        path, prefix = todo.popleft()
        try:
            data = core._list(path=path, limit=1000)
        except (OSError, Refused):
            if path == root:
                raise
            reasons.add("unreadable directory")
            continue
        stats["directories"] += 1
        stats["scannedEntries"] += data.get("scannedEntries", len(data["entries"]))
        if data.get("truncated"):
            reasons.add("directory listing")
        for row in data["entries"]:
            name = row["name"]
            if name.startswith(".") or "/" in name or name in ("__pycache__", "node_modules", "venv", "site-packages"):
                continue
            item = name if path == "." else path + "/" + name
            if len(item) > 1024:
                reasons.add("path length")
                continue
            if row["type"] == "directory":
                todo.append((item, prefix + name + "/"))
            elif row["type"] == "file" and name.endswith(".py"):
                if row.get("size", 0) > _FILE_LIMIT:
                    stats["skipped"] += 1
                    reasons.add("unreadable or oversized source")
                    continue
                if len(paths) >= max_files:
                    reasons.add("maxFiles")
                    todo.clear()
                    break
                paths[prefix + name] = item
    prefix = [] if root == "." or "__init__.py" not in paths else [root.rsplit("/", 1)[-1]]
    modules = {}
    for relative, path in sorted(paths.items()):
        pieces = relative[:-3].split("/")
        if len(pieces) > 1 and pieces[0] == "src" and "src/__init__.py" not in paths:
            pieces.pop(0)
        package = pieces[-1] == "__init__"
        parts = prefix + (pieces[:-1] if package else pieces)
        module = ".".join(parts) or "__init__"
        if module in modules:
            reasons.add("duplicate module")
            continue
        modules[module] = (path, ".".join(parts if package else parts[:-1]))
    return modules, stats, reasons


def _resolve(parent, level, source, member, local):
    if level:
        bits = parent.split(".") if parent else []
        if level > max(1, len(bits)):
            return "unresolved", "." * level + source
        source = ".".join(bits[:len(bits) - level + 1] + ([source] if source else []))
    if member and member != "*":
        candidate = source + "." + member if source else member
        if candidate in local:
            return "local", candidate
    if source in local:
        return "local", source
    root = source.split(".", 1)[0]
    if level or root in local:
        return "unresolved", source or member or "."
    return ("stdlib" if root in sys.stdlib_module_names else "external"), source


def _dependents(graph, target, transitive):
    reverse = defaultdict(set)
    for module, imports in graph.items():
        for dep in imports:
            reverse[dep].add(module)
    seen, todo = {target}, deque([(target, 1)])
    while todo:
        dep, distance = todo.popleft()
        for module in sorted(reverse[dep] - seen):
            seen.add(module)
            yield dict(module=_clip(module), distance=distance, via=_clip(dep))
            if transitive:
                todo.append((module, distance + 1))


def _cycles(graph):
    # Strongly connected components by finishing order, bounded by maxFiles.
    order, seen, reverse = [], set(), defaultdict(set)
    def visit(node):
        seen.add(node)
        for other in sorted(graph.get(node, ())):
            reverse[other].add(node)
            if other not in seen:
                visit(other)
        order.append(node)
    for node in sorted(graph):
        if node not in seen:
            visit(node)
    seen.clear()
    group = 0
    for node in reversed(order):
        if node in seen:
            continue
        component, stack = {node}, [node]
        while stack:
            for other in reverse[stack.pop()] - component - seen:
                component.add(other)
                stack.append(other)
        seen.update(component)
        if len(component) == 1 and node not in graph.get(node, ()):
            continue
        group += 1
        for member in sorted(component):
            within = graph[member] & component
            yield dict(group=group, module=_clip(member), size=len(component),
                       imports=[_clip(s, 80) for s in sorted(within)[:8]], importCount=len(within))


def _tests(tree):
    for node, scope, _ in _declarations(tree, False):
        if not isinstance(node, _DEF):
            continue
        framework = "function"
        if scope:
            if len(scope) != 1 or not isinstance(scope[0], ast.ClassDef):
                continue
            cls = scope[0]
            if any(_expr(b).split(".")[-1] in ("TestCase", "IsolatedAsyncioTestCase") for b in cls.bases):
                framework = "unittest"
            elif cls.name.startswith("Test"):
                framework = "class"
            else:
                continue
        if not node.name.startswith("test" if framework == "unittest" else "test_"):
            continue
        markers = {s.split(".")[-1].lower() for s in _decorators(node)}
        if scope:
            markers.update(s.split(".")[-1].lower() for s in _decorators(scope[0]))
        yield dict(name=_qualified(node, scope), kind=framework, line=node.lineno,
                   isAsync=isinstance(node, ast.AsyncFunctionDef), parametrized="parametrize" in markers,
                   skipMarker=bool(markers.intersection({"skip", "skipif", "skipunless"})))


def _entry_points(tree, module):
    if module.split(".")[-1] == "__main__":
        yield dict(kind="module", line=1)
    for statement in tree.body:
        if not isinstance(statement, ast.If) or not isinstance(statement.test, ast.Compare):
            continue
        test = statement.test
        if len(test.ops) != 1 or not isinstance(test.ops[0], ast.Eq):
            continue
        one, two = test.left, test.comparators[0]
        if isinstance(one, ast.Constant):
            one, two = two, one
        if (not isinstance(one, ast.Name) or one.id != "__name__"
                or not isinstance(two, ast.Constant) or two.value != "__main__"):
            continue
        calls = [_clip(_expr(n.func), 70) for child in statement.body for n, scope in _nodes(child)
                 if isinstance(n, ast.Call) and not scope]
        yield dict(kind="guard", line=statement.lineno, calls=calls[:10], callCount=len(calls))


def _project_rows(core, name, args):
    root = args.get("path", ".")
    modules, stats, reasons = _discover(core, root, args.get("maxFiles", 80))
    local = set(modules)
    for module in modules:
        local.add(module.split(".")[0])
    graph = {mod: set() for mod in modules}
    rows, edges, origins = [], {}, {}
    for module, (path, parent) in modules.items():
        try:
            text, info = _read(core, path)
            if stats["bytes"] + info["bytes"] > _PROJECT_LIMIT:
                reasons.add("source bytes")
                break
            stats["bytes"] += info["bytes"]
            tree, error = _parse(text, stats)
            if stats["nodes"] > 100_000:
                reasons.add("syntax tree budget")
                break
        except (Refused, OSError):
            stats["skipped"] += 1
            reasons.add("unreadable or oversized source")
            continue
        if error:
            stats["syntaxErrors"] += 1
            reasons.add("syntax errors")
            if len(stats["examples"]) < 4:
                stats["examples"].append(dict(path=_clip(path, 80), line=error["line"]))
            continue
        stats["files"] += 1
        if name in ("python_test_inventory", "python_entry_points"):
            found = _tests(tree) if name == "python_test_inventory" else _entry_points(tree, module)
            rows.extend(dict(row, path=_clip(path), module=_clip(module)) for row in found)
            continue
        for _, line, level, source, member, _ in _imports(tree):
            kind, target = _resolve(parent, level, source, member, local)
            if target == module and level and not source and member:
                kind, target = "unresolved", "." * level + member
            if name == "python_import_origins":
                key = kind, target if kind == "unresolved" else target.split(".", 1)[0]
                count, via = origins.setdefault(key, (0, set()))
                via.add(module)
                origins[key] = count + 1, via
            elif kind == "local":
                graph[module].add(target)
                if name == "python_dependency_graph":
                    edge = edges.setdefault((module, target), dict(module=_clip(module), imports=_clip(target),
                                                                   path=_clip(path), line=line, count=0))
                    edge["count"] += 1
    if name == "python_import_origins":
        rows = [dict(module=_clip(key), origin=kind, imports=count, importers=len(via))
                for (kind, key), (count, via) in sorted(origins.items())]
    elif name == "python_dependency_graph":
        rows = list(edges.values())
    elif name == "python_import_cycles":
        rows = list(_cycles(graph))
    elif name == "python_dependents":
        target = args["module"]
        if target not in local:
            raise Refused("That module was not found in the selected Python import root.")
        rows = list(_dependents(graph, target, args.get("transitive", True)))
    stats.update(complete=not reasons, limitations=sorted(reasons))
    return _page(args, rows, path=root, scan=stats)


_PACKAGE = re.compile(r"(?:@[\w.-]+/)?[\w.-]{1,180}", re.ASCII)
_VERSION = re.compile(r"(?:[~^<>=*|() !.-]*[0-9xX*][a-zA-Z0-9 .*+<>=|,~^!()_-]*|latest|next|beta)")


def _version(value):
    if isinstance(value, str) and len(value) <= 120 and _VERSION.fullmatch(value):
        return value
    return "<reference>"


def _package(value):
    return isinstance(value, str) and len(value) <= 200 and _PACKAGE.fullmatch(value)


def _object(value):
    if not isinstance(value, dict):
        raise Refused("Choose a valid JSON package manifest or lockfile.")
    return value


def _manifest(data):
    rows = []
    for section in ("dependencies", "devDependencies", "peerDependencies", "optionalDependencies", "engines"):
        for key, value in sorted(_object(data.get(section, {})).items()):
            if _package(key):
                rows.append(dict(kind=section, name=key, requirement=_version(value)))
    for key in sorted(_object(data.get("scripts", {}))):
        if re.fullmatch(r"[a-zA-Z0-9_:.-]{1,100}", key):
            rows.append(dict(kind="script", name=key))
    name = data.get("name")
    return rows, dict(package=name if _package(name) else None, version=_version(data.get("version")))


def _locked(data, duplicates):
    version = data.get("lockfileVersion")
    if type(version) is not int or version not in (1, 2, 3):
        raise Refused("Choose an npm lockfile in format 1, 2 or 3.")
    grouped = Counter()
    versions = defaultdict(set)
    if version == 1:
        todo = [_object(data.get("dependencies"))]
        while todo:
            for name, entry in todo.pop().items():
                item = _object(entry)
                if _package(name):
                    value = _version(item.get("version"))
                    grouped[name, value] += 1
                    versions[name].add(value)
                if "dependencies" in item:
                    todo.append(_object(item["dependencies"]))
    else:
        for key, entry in _object(data.get("packages")).items():
            if not key or not (key.startswith("node_modules/") or "/node_modules/" in key):
                continue
            name = key.rsplit("node_modules/", 1)[1]
            item = _object(entry)
            if _package(name) and not item.get("link"):
                value = _version(item.get("version"))
                grouped[name, value] += 1
                versions[name].add(value)
    rows = [dict(name=name, version=value, instances=count, versions=len(versions[name]))
            for (name, value), count in sorted(grouped.items())
            if not duplicates or len(versions[name]) > 1]
    return rows, dict(lockfileVersion=version, packages=len(versions),
                      multipleVersions=sum(len(v) > 1 for v in versions.values()))


def _requirements(text):
    rows, options, ignored = [], 0, 0
    line = ""
    for number, raw in enumerate(text.splitlines(), 1):
        part = raw.strip()
        if not part or part.startswith("#"):
            continue
        if not line:
            start = number
        line += " " + part.removesuffix("\\")
        if part.endswith("\\"):
            continue
        content, line = line.strip(), ""
        if content.startswith("-"):
            options += 1
            continue
        content = content.split("#", 1)[0].split(" --", 1)[0]
        req, _, marker = content.partition(";")
        match = re.fullmatch(r"([A-Za-z0-9][A-Za-z0-9_.-]{0,179})(?:\[([\w., -]{1,160})\])?(.*)",
                             req.strip(), re.ASCII)
        if not match:
            ignored += 1
            continue
        package, extras, spec = match.groups()
        spec = spec.strip()
        direct = spec.startswith("@")
        if spec and not direct and (not spec.startswith(("=", "<", ">", "~", "!", "("))
                                    or _version(spec) == "<reference>"):
            ignored += 1
            continue
        rows.append(dict(name=package, extras=(extras or "").replace(" ", ""),
                         requirement="<direct>" if direct else spec or "*",
                         pinned=not direct and spec.startswith("==") and "*" not in spec and "," not in spec,
                         conditional=bool(marker.strip()), line=start))
    return rows, dict(options=options, unparsed=ignored + int(bool(line)))


def _package_rows(name, text, args):
    if name == "source_requirements":
        return _requirements(text)
    def number(value):
        if len(value) > 64:
            raise ValueError
        return int(value)
    try:
        data = json.loads(text, parse_int=number)
    except (ValueError, RecursionError, OverflowError):
        raise Refused("Choose a valid JSON package manifest or lockfile.") from None
    if name == "source_package_manifest":
        return _manifest(_object(data))
    return _locked(_object(data), args.get("duplicatesOnly", False))


def call(core, name, args):
    """Analyze a checked request through an existing workspace-scoped CoreTools."""
    if not isinstance(name, str) or name not in _NAMES or not isinstance(args, dict):
        raise Refused("Choose a source analysis tool and supply an argument object.")
    if not isinstance(args.get("path", "."), str) or not isinstance(args.get("after", ""), str):
        raise Refused("Choose visible paths in the selected workspace.")
    try:
        if name in _PROJECTS:
            return _project_rows(core, name, args)
        text, meta = _read(core, args["path"], 512 * 1024 if name.startswith("source_") else _FILE_LIMIT)
        if name == "python_syntax":
            _, error = _parse(text)
            return dict(meta, valid=error is None, error=error, parser="Python AST")
        if name == "python_api_diff":
            newer, target = _read(core, args["after"])
            rows = list(_api_changes(_require_tree(text), _require_tree(newer)))
            details = dict(after=target, changes=dict(Counter(row["change"] for row in rows)))
        elif name.startswith("source_"):
            rows, details = _package_rows(name, text, args)
        else:
            rows, details = _python_file(name, _require_tree(text), args)
        return _page(args, rows, **meta, **details)
    except Refused:
        raise
    except (OSError, UnicodeError, RecursionError, OverflowError, ValueError, TypeError, KeyError):
        raise Refused("Check the source format and choose visible files in this workspace.") from None

