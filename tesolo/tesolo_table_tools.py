"""Read-only data inspection for TESolo. All file access goes through CoreTools."""
from __future__ import annotations

import csv
import io
import json
import math
import re
from collections import Counter
from datetime import date, timedelta
from decimal import Decimal, InvalidOperation, localcontext
from operator import ge, gt, le, lt

from tesolo_core_tools import _spec, _number, STRING, Refused


# A source is already bounded to one MiB by the workspace reader. Also bound
# expansion (sparse tables, tiny JSON elements, long paths and repeated keys).
_ROWS, _COLUMNS, _CELLS = 10000, 128, 100000
_NODES, _DEPTH = 60000, 40
_OUTPUT, _DETAIL = 20000, 12000
_PATH = dict(STRING, minLength=1, maxLength=4096, description="Visible workspace file, up to 1 MiB.")
_COLUMN = dict(STRING, minLength=1, maxLength=256)
_LIMIT = _number(1, 100, 20)
_POINTER = dict(STRING, default="", maxLength=2048,
                description="JSON Pointer, e.g. /items/0. Empty selects the root.")
_PAGE = dict(offset=_number(0, _NODES * 2, 0), limit=_LIMIT)
_PAIR = dict(otherPath=_PATH, column=_COLUMN,
             otherColumn=dict(_COLUMN, description="Other table key. Defaults to column."))


def _tool(name, description, fields=None, *required):
    return _spec(name, description, dict(path=_PATH, **(fields or {})), "path", *required)


TOOLS = (
    _tool("table_schema", "Infer column types and show examples from CSV, TSV, JSON records or JSON Lines.",
          _PAGE),
    _tool("table_range", "Read a rectangle of valid table records. Row and column positions start at 1.",
          dict(firstRow=_number(1, _ROWS, 1), firstColumn=_number(1, _COLUMNS, 1),
               columnCount=_number(1, 16, 8), limit=_LIMIT)),
    _tool("table_filter", "Find rows by a literal text test or a numeric comparison.",
          dict(column=_COLUMN, value=dict(STRING, maxLength=512), **_PAGE,
               operator=dict(STRING, default="equals", maxLength=16,
                             enum=["equals", "not_equals", "contains", "starts_with", "gt", "gte", "lt", "lte"])),
          "column", "value"),
    _tool("table_summary", "Calculate numeric sum, mean, sample deviation and quartiles for one column.",
          dict(column=_COLUMN), "column"),
    _tool("table_frequencies", "Count distinct nonblank column values and rank the most common.",
          dict(column=_COLUMN, **_PAGE), "column"),
    _tool("table_key_violations", "Locate missing keys and repeated keys, optionally using two columns together.",
          dict(column=_COLUMN, secondColumn=_COLUMN, limit=_LIMIT), "column"),
    _tool("table_missing", "Measure nulls and blank cells by column and row. Optionally count a literal missing marker.",
          dict(marker=dict(STRING, maxLength=128), **_PAGE)),
    _tool("table_correlation", "Compute Pearson correlation from rows with a numeric pair.",
          dict(column=_COLUMN, otherColumn=_COLUMN), "column", "otherColumn"),
    _tool("table_group_by", "Group by one column and compute counts, sums and means of a numeric column.",
          dict(column=_COLUMN, valueColumn=_COLUMN, **_PAGE), "column", "valueColumn"),
    _tool("table_pivot", "Cross-tabulate two columns into a count matrix of their most common values.",
          dict(rowColumn=_COLUMN, column=_COLUMN, limit=_number(1, 12, 8)), "rowColumn", "column"),
    _tool("table_join_check", "Estimate inner join size, key cardinality and unmatched keys without materializing rows.",
          dict(_PAIR, limit=_LIMIT), "otherPath", "column"),
    _tool("table_compare", "Find added, removed and changed rows across tables with unique, nonblank keys.",
          dict(_PAIR, **_PAGE), "otherPath", "column"),
    _tool("table_invalid_rows", "Locate malformed records or check a column against a type and optional required constraint.",
          dict(column=_COLUMN, requiredValue=dict(type="boolean", default=False), limit=_LIMIT,
               expected=dict(STRING, maxLength=16, default="text",
                             enum=["text", "number", "integer", "boolean", "date"],
                             description="Dates use YYYY-MM-DD."))),
    _tool("table_convert_preview", "Preview conversion to csv, tsv, json or jsonl. Table cells are text or null.",
          dict(format=dict(STRING, enum=["csv", "tsv", "json", "jsonl"]), limit=_LIMIT), "format"),
    _tool("table_date_gaps", "Locate missing calendar days, duplicate dates and out-of-order dates in a YYYY-MM-DD column.",
          dict(column=_COLUMN, limit=_LIMIT), "column"),
    _tool("json_validate", "Validate JSON or JSON Lines, including duplicate keys. Report error locations.",
          dict(limit=_LIMIT)),
    _tool("json_pointer", "Read a JSON value at an RFC 6901 pointer. JSON Lines are a zero-based array.",
          dict(pointer=dict(STRING, maxLength=2048)), "pointer"),
    _tool("json_keys", "List the direct property names of a JSON object.",
          dict(pointer=_POINTER, **_PAGE)),
    _tool("json_shape", "Infer JSON field types and presence across records at the selected object or array.",
          dict(pointer=_POINTER, **_PAGE)),
    _tool("json_flatten", "List nested JSON leaves and empty containers with escaped JSON pointers.",
          dict(pointer=_POINTER, **_PAGE)),
    _tool("json_diff", "Compare two JSON documents by nested property and array index. Ignore object key order.",
          dict(otherPath=_PATH, pointer=_POINTER, **_PAGE), "otherPath"),
    _tool("json_find_key", "Find every occurrence of an exact JSON key, even inside arrays.",
          dict(key=dict(STRING, maxLength=256), **_PAGE), "key"),
)


def _size(value):
    return len(json.dumps(value, allow_nan=False))


def _brief(value, width=160):
    if isinstance(value, str) and len(value) > width:
        return dict(preview=value[:width], length=len(value), truncated=True)
    if isinstance(value, (dict, list)):
        return dict(type=_kind(value), length=len(value))
    return value


def _page(iterable, limit, offset=None):
    """Consume the requested page only. A continuation starts at the first omitted item."""
    items, used = [], 0
    for index, item in enumerate(iterable):
        if index < (offset or 0):
            continue
        used += _size(item) + 2
        if len(items) == limit or used > _DETAIL:
            if not items:
                raise Refused("An item is too large to preview. Choose a narrower selection.")
            page = dict(items=items, truncated=True)
            if offset is not None:
                page["nextOffset"] = offset + len(items)
            return page
        items.append(item)
    return dict(items=items, truncated=False)


class _Source:
    def __init__(self, core, path, *, document=False):
        file = core._read_file(path)
        self.meta = {key: file[key] for key in ("path", "bytes", "sha256")}
        self.text = file["content"].removeprefix("\ufeff")
        ext = path.rsplit(".", 1)[-1].lower()
        if ext in ("jsonl", "ndjson"):
            self.format = "jsonl"
        elif document or ext == "json":
            self.format = "json"
        elif ext in ("tsv", "tab"):
            self.format = "tsv"
        else:
            self.format = "csv"
        self.errors = []
        self.notes = []
        self.limited = False

    def issue(self, row, reason, column=None):
        issue = dict(sourceRow=row, reason=reason)
        if column is not None:
            issue["column"] = column
        self.errors.append(issue)

    def stop(self, reason):
        self.limited = True
        self.notes.append(reason)

    def context(self):
        data = dict(self.meta, sourceFormat=self.format, complete=not (self.errors or self.limited))
        if self.errors:
            data.update(invalidRecords=len(self.errors), firstIssue=self.errors[0])
        if self.notes:
            data["warnings"] = self.notes
        return data


class _InvalidJson(ValueError):
    pass


class _ExactNumber(str):
    """Preserve decimal text when a floating-point round trip would change it."""


def _object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise _InvalidJson("Duplicate object key.")
        result[key] = value
    return result


def _json_number(raw):
    if len(raw) > 128:
        raise _InvalidJson("Number exceeds 128 characters.")
    if not any(c in raw for c in ".eE"):
        return int(raw)
    try:
        exact = Decimal(raw)
        value = float(raw)
        if math.isfinite(value) and (value or not exact):
            return value if Decimal(str(value)) == exact else _ExactNumber(raw)
    except InvalidOperation:
        pass
    raise _InvalidJson("Number is outside the supported finite range.")


def _constant(_):
    raise _InvalidJson("Nonstandard numeric constant.")


def _guard_json(text, remaining):
    # Count structural tokens outside strings before allocating containers.
    depth = 0
    quoted = escaped = False
    for c in text:
        if quoted:
            if escaped:
                escaped = False
            elif c == "\\":
                escaped = True
            elif c == '"':
                quoted = False
        elif c == '"':
            quoted = True
        elif c in "[{,":
            remaining -= 1
            if c != ",":
                depth += 1
            if remaining < 0 or depth > _DEPTH:
                raise Refused("JSON exceeds the nesting or element budget.")
        elif c in "]}":
            depth -= 1
    return remaining - 1


def _parse_json(source):
    lines = source.format == "jsonl"
    rows = []
    remaining = _NODES

    def number(raw):
        value = _json_number(raw)
        if isinstance(value, _ExactNumber) and not source.notes:
            source.notes.append("High-precision decimal values are shown as exact text.")
        return value

    chunks = io.StringIO(source.text) if lines else (source.text,)
    for line, chunk in enumerate(chunks, 1):
        if lines and not chunk.strip():
            continue
        if len(rows) + len(source.errors) >= _ROWS:
            source.stop("Only the first 10,000 JSON records were checked.")
            break
        try:
            remaining = _guard_json(chunk, remaining)
            value = json.loads(chunk, object_pairs_hook=_object, parse_constant=_constant,
                               parse_int=_json_number, parse_float=number)
            # Escaped, unpaired surrogates otherwise survive json.loads and break UTF-8 transport.
            if "\\u" in chunk:
                json.dumps(value, ensure_ascii=False).encode()
        except Refused as exc:
            source.stop(str(exc))
            break
        except json.JSONDecodeError as exc:
            source.issue(line + exc.lineno - 1, exc.msg, exc.colno)
        except _InvalidJson as exc:
            source.issue(line, str(exc))
        except UnicodeError:
            source.issue(line, "Invalid Unicode surrogate.")
        else:
            rows.append((line, value))
    if not rows and not source.errors and not source.limited:
        source.issue(1, "No JSON records.")
    return rows


def _text(value):
    if value is None or isinstance(value, str):
        return value
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True)


class _Table(_Source):
    def __init__(self, core, path):
        super().__init__(core, path)
        self.rows, self.columns = [], []
        if self.format in ("json", "jsonl"):
            self._records()
        else:
            self._delimited()

    def context(self):
        return dict(super().context(), rowCount=len(self.rows), columnCount=len(self.columns),
                    sourceRowUnit="array item" if self.format == "json" else "line")

    def check(self, *columns):
        if any(column not in self.columns for column in columns):
            raise Refused("Unknown column. Use table_schema to see the available names.")

    def _room(self, width):
        n = len(self.rows) + 1
        if n > _ROWS or width > _COLUMNS or n * width > _CELLS or len(self.errors) >= _ROWS:
            self.stop("Only a prefix fits the 10,000 row, 128 column and 100,000 cell limits.")
            return False
        return True

    def _records(self):
        records = _parse_json(self)
        if self.format == "json" and records and isinstance(records[0][1], list):
            records = enumerate(records[0][1], 1)
        for line, obj in records:
            if len(self.errors) >= _ROWS:
                self.stop("Stopped after 10,000 invalid records.")
                break
            if not isinstance(obj, dict):
                self.issue(line, "Expected an object record.")
                continue
            if any(not key or len(key) > 256 or "\0" in key for key in obj):
                self.issue(line, "Each field needs a nonempty key of at most 256 characters.")
                continue
            if not self._room(len(set(self.columns).union(obj))):
                break
            self.columns.extend(key for key in obj if key not in self.columns)
            self.rows.append((line, {key: _text(value) for key, value in obj.items()}))

    def _delimited(self):
        reader = csv.reader(io.StringIO(self.text, newline=""),
                            delimiter="\t" if self.format == "tsv" else ",", strict=True)
        while True:
            line = reader.line_num + 1
            try:
                row = next(reader)
            except StopIteration:
                break
            except csv.Error:
                self.issue(line, "Malformed quoting or oversized CSV field.")
                self.stop("Parsing stopped at a broken record boundary.")
                break
            if not row:
                continue
            if not self.columns:
                if len(row) > _COLUMNS:
                    raise Refused("Choose a table with at most 128 columns.")
                for number, raw in enumerate(row, 1):
                    name = raw.strip() or f"column_{number}"
                    if len(name) > 250:
                        raise Refused("Use header names of at most 250 characters.")
                    candidate = name
                    i = 2
                    while candidate in self.columns:
                        candidate = f"{name}_{i}"
                        i += 1
                    self.columns.append(candidate)
                if row != self.columns:
                    self.notes.append("Trimmed headers and assigned unique names to blank or repeated headings.")
            elif not self._room(len(self.columns)):
                break
            elif len(row) != len(self.columns):
                self.issue(line, f"Expected {len(self.columns)} cells, found {len(row)}.")
            else:
                self.rows.append((line, dict(zip(self.columns, row))))
        if not self.columns and not self.errors:
            self.issue(1, "No table header.")


def _blank(value):
    return value is None or not value.strip()


# Only fixed decimal syntax is accepted. Long identifiers stay text, and decimal
# arithmetic preserves distinctions between adjacent large integer keys.
_DECIMAL = re.compile(r"[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?")


def _numeric(value):
    raw = (value or "").strip()
    if len(raw) > 96 or not _DECIMAL.fullmatch(raw):
        return None
    try:
        n = Decimal(raw)
    except InvalidOperation:
        return None
    return n if -308 <= n.adjusted() <= 308 else None


def _output(n):
    if n is None:
        return None
    if n == n.to_integral_value() and abs(n) < 10**20:
        return int(n)
    f = float(n)
    return f if math.isfinite(f) and (f or not n) else str(n)


def _date(value):
    if not value or len(value) != 10 or value[4] != "-" or value[7] != "-":
        return None
    try:
        return date.fromisoformat(value)
    except ValueError:
        return None


def _type(value):
    if _blank(value):
        return "missing"
    value = value.strip()
    if value.lower() in ("true", "false"):
        return "boolean"
    if _date(value):
        return "date"
    if _numeric(value) is None:
        return "text"
    return "integer" if re.fullmatch(r"[+-]?[0-9]+", value) else "number"


def _schema(t, offset, limit):
    def describe(c):
        counts, example = Counter(), None
        for _, row in t.rows:
            value = row.get(c)
            counts[_type(value)] += 1
            if example is None and not _blank(value):
                example = _brief(value)
        present = counts.keys() - {"missing"}
        if present == {"integer", "number"}:
            inferred = "number"
        elif len(present) > 1:
            inferred = "mixed"
        else:
            inferred = next(iter(present), "empty")
        return dict(column=c, inferred=inferred, counts=counts, example=example)

    return _page((describe(c) for c in t.columns), limit, offset)


def _slice(t, firstRow, firstColumn, columnCount, limit):
    cols = t.columns[firstColumn - 1:firstColumn - 1 + columnCount]
    if not cols and t.columns:
        raise Refused("The starting column is outside the table.")
    rows = (dict(sourceRow=line, cells=[_brief(row.get(c)) for c in cols]) for line, row in t.rows[firstRow - 1:])
    part = _page(rows, limit)
    if part["truncated"]:
        part["nextRow"] = firstRow + len(part["items"])
    return dict(columns=cols, moreColumns=firstColumn - 1 + len(cols) < len(t.columns), **part)


def _filter(t, column, value, operator, offset, limit):
    t.check(column)
    comparisons = {"gt": gt, "gte": ge, "lt": lt, "lte": le}
    if operator in comparisons:
        threshold = _numeric(value)
        if threshold is None:
            raise Refused("Numeric comparisons need a finite decimal value.")

        def matches(raw):
            n = _numeric(raw)
            return n is not None and comparisons[operator](n, threshold)
    else:
        matches = {"equals": lambda raw: raw == value, "not_equals": lambda raw: raw != value,
                   "contains": lambda raw: value in raw, "starts_with": lambda raw: raw.startswith(value)}.get(operator)
        if not matches:
            raise Refused("Choose a supported text or numeric operator.")
    cols = t.columns[:8]
    if column not in cols:
        cols[-1] = column
    selected = [(line, row) for line, row in t.rows if row.get(column) is not None and matches(row[column])]
    detail = (dict(sourceRow=line, cells=[_brief(row.get(c)) for c in cols]) for line, row in selected)
    return dict(columns=cols, moreColumns=len(cols) < len(t.columns), matched=len(selected),
                **_page(detail, limit, offset))


def _summary(t, column):
    t.check(column)
    data, missing = [], 0
    for _, row in t.rows:
        raw = row.get(column)
        if _blank(raw):
            missing += 1
        elif (n := _numeric(raw)) is not None:
            data.append(n)
    size = len(data)
    result = dict(column=column, numeric=size, missing=missing, nonNumeric=len(t.rows) - missing - size)
    if not size:
        return result
    data.sort()

    def quartile(k):
        i, part = divmod(k * (size - 1), 4)
        return _output(data[i] + (data[i + 1] - data[i]) * part / 4 if part else data[i])

    total = sum(data)
    mean = total / size
    stdev = (sum((x - mean)**2 for x in data) / (size - 1)).sqrt() if size > 1 else None
    return dict(result, sum=_output(total), mean=_output(mean), minimum=_output(data[0]),
                q1=quartile(1), median=quartile(2), q3=quartile(3), maximum=_output(data[-1]),
                sampleDeviation=_output(stdev))


def _counts(t, column):
    t.check(column)
    return Counter(row[column] for _, row in t.rows if not _blank(row.get(column)))


def _frequencies(t, column, limit, offset):
    counts = _counts(t, column)
    values = (dict(value=_brief(value), count=count) for value, count in counts.most_common())
    return dict(column=column, distinct=len(counts), missing=len(t.rows) - sum(counts.values()),
                **_page(values, limit, offset))


def _violations(t, column, limit, secondColumn=None):
    columns = [column] if secondColumn is None else [column, secondColumn]
    t.check(*columns)
    first, repeated, violations = {}, set(), []
    missing = 0
    for line, row in t.rows:
        key = tuple(row.get(c) for c in columns)
        if any(_blank(value) for value in key):
            missing += 1
            violations.append(dict(sourceRow=line, reason="missing key"))
        elif key in first:
            repeated.add(key)
            violations.append(dict(sourceRow=line, reason="duplicate", firstRow=first[key],
                                   key=[_brief(v) for v in key]))
        else:
            first[key] = line
    return dict(keys=columns, unique=not violations if t.context()["complete"] else None,
                missing=missing, duplicateKeys=len(repeated), repeatedRows=len(violations) - missing,
                **_page(violations, limit))


def _missing(t, offset, limit, marker=None):
    missing, affected = Counter(), 0
    for _, row in t.rows:
        gaps = [c for c in t.columns if _blank(row.get(c)) or row.get(c) == marker]
        affected += bool(gaps)
        missing.update(gaps)
    items = (dict(column=c, missing=missing[c], present=len(t.rows) - missing[c]) for c in t.columns)
    return dict(affectedRows=affected, missingCells=sum(missing.values()), **_page(items, limit, offset))


def _correlation(t, column, otherColumn):
    t.check(column, otherColumn)
    points = []
    for _, row in t.rows:
        x, y = _numeric(row.get(column)), _numeric(row.get(otherColumn))
        if x is not None and y is not None:
            points.append((x, y))
    n = len(points)
    result = dict(columns=[column, otherColumn], pairs=n, excluded=len(t.rows) - n, pearson=None)
    if n < 2:
        return dict(result, reason="At least two complete numeric pairs are required.")
    mx = sum(x for x, _ in points) / n
    my = sum(y for _, y in points) / n
    xx, xy, yy = Decimal(0), Decimal(0), Decimal(0)
    for x, y in points:
        dx, dy = x - mx, y - my
        xx += dx * dx
        xy += dx * dy
        yy += dy * dy
    if not xx or not yy:
        return dict(result, reason="One column is constant.")
    result["pearson"] = _output(xy / (xx * yy).sqrt())
    return result


def _group(t, column, valueColumn, offset, limit):
    t.check(column, valueColumn)
    totals, counts, numeric = {}, Counter(), Counter()
    for _, row in t.rows:
        key = row.get(column)
        if _blank(key):
            continue
        counts[key] += 1
        n = _numeric(row.get(valueColumn))
        if n is not None:
            totals[key] = totals.get(key, 0) + n
            numeric[key] += 1

    def groups():
        for key, count in counts.most_common():
            mean = totals[key] / numeric[key] if numeric[key] else None
            yield dict(group=_brief(key), count=count, numeric=numeric[key],
                       sum=_output(totals.get(key)), mean=_output(mean))

    return dict(groupCount=len(counts), missingGroup=len(t.rows) - sum(counts.values()),
                **_page(groups(), limit, offset))


def _pivot(t, rowColumn, column, limit):
    t.check(rowColumn, column)
    rows, cols, cells = Counter(), Counter(), Counter()
    for _, row in t.rows:
        r, c = row.get(rowColumn), row.get(column)
        if not (_blank(r) or _blank(c)):
            rows[r] += 1
            cols[c] += 1
            cells[(r, c)] += 1
    rkeys = [r for r, _ in rows.most_common(limit)]
    ckeys = [c for c, _ in cols.most_common(limit)]
    return dict(rowLabels=[_brief(r, 48) for r in rkeys], columnLabels=[_brief(c, 48) for c in ckeys],
                counts=[[cells[(r, c)] for c in ckeys] for r in rkeys],
                rowGroups=len(rows), columnGroups=len(cols), excluded=len(t.rows) - sum(rows.values()),
                truncated=len(rows) > limit or len(cols) > limit)


def _join(a, b, column, limit, otherColumn=None):
    left, right = _counts(a, column), _counts(b, otherColumn or column)
    shared = left.keys() & right.keys()
    inner = sum(left[k] * right[k] for k in shared)

    def side(t, counts):
        matched = sum(counts[k] for k in shared)
        return dict(distinctKeys=len(counts), missingKeys=len(t.rows) - sum(counts.values()),
                    matchedRows=matched, unmatchedRows=len(t.rows) - matched,
                    repeatedKeys=sum(n > 1 for n in counts.values()))

    examples = (dict(key=_brief(k), side=side_name)
                for counts, side_name in ((left, "left"), (right, "right")) for k in counts if k not in shared)
    return dict(innerRows=inner, matchedKeys=len(shared),
                manyToManyKeys=sum(left[k] > 1 and right[k] > 1 for k in shared),
                left=side(a, left), right=side(b, right), unmatched=_page(examples, limit))


def _unique_index(t, key):
    t.check(key)
    index = {}
    for _, row in t.rows:
        value = row.get(key)
        if _blank(value) or value in index:
            raise Refused("Use a nonblank, unique key in each table. Check table_key_violations.")
        index[value] = row
    return index


def _compare(a, b, column, limit, offset, otherColumn=None):
    other = otherColumn or column
    left, right = _unique_index(a, column), _unique_index(b, other)
    old_fields = [c for c in a.columns if c != column]
    new_fields = [c for c in b.columns if c != other]
    columns = [c for c in old_fields if c in new_fields]
    changes = []
    for key, row in left.items():
        if key not in right:
            changes.append((key, "removed", []))
        else:
            fields = [c for c in columns if row.get(c) != right[key].get(c)]
            if fields:
                changes.append((key, "changed", fields))
    changes.extend((key, "added", []) for key in right if key not in left)

    def describe():
        for key, kind, fields in changes:
            detail = [dict(column=c, before=_brief(left[key].get(c)), after=_brief(right[key].get(c)))
                      for c in fields[:3]]
            yield dict(key=_brief(key), kind=kind, changedFields=len(fields), examples=detail)

    counts = Counter(kind for _, kind, _ in changes)
    return dict(added=counts["added"], removed=counts["removed"], changed=counts["changed"],
                addedColumns=[c for c in new_fields if c not in old_fields],
                removedColumns=[c for c in old_fields if c not in new_fields],
                **_page(describe(), limit, offset))


def _invalid(t, limit, expected, requiredValue, column=None):
    if expected not in ("text", "number", "integer", "boolean", "date"):
        raise Refused("Choose text, number, integer, boolean or date.")
    if column is None and (requiredValue or expected != "text"):
        raise Refused("Choose a column to validate.")
    issues = list(t.errors)
    if column is not None:
        t.check(column)
        for line, row in t.rows:
            kind = _type(row.get(column))
            if kind == "missing":
                if requiredValue:
                    issues.append(dict(sourceRow=line, reason="Required value missing."))
            elif expected != "text" and kind != expected and not (expected == "number" and kind == "integer"):
                issues.append(dict(sourceRow=line, reason=f"Expected {expected}, found {kind}."))
    issues.sort(key=lambda issue: issue["sourceRow"])
    return dict(invalid=len(issues), **_page(issues, limit))


def _convert(t, format, limit):
    if format not in ("csv", "tsv", "json", "jsonl"):
        raise Refused("Choose csv, tsv, json or jsonl.")
    delimited = format in ("csv", "tsv")

    def line(cells):
        if delimited:
            out = io.StringIO(newline="")
            csv.writer(out, delimiter="," if format == "csv" else "\t").writerow(cells)
            return out.getvalue()
        return json.dumps(dict(zip(t.columns, cells)), ensure_ascii=False, allow_nan=False)

    preview = line(t.columns) if delimited else ""
    included = 0
    for _, row in t.rows[:limit]:
        item = line([row.get(c) for c in t.columns])
        sep = "" if delimited or not included else ("," if format == "json" else "\n")
        if _size(preview) + _size(item) > _DETAIL:
            break
        preview += sep + item
        included += 1
    if format == "json":
        preview = "[" + preview + "]"
    if (not included and t.rows) or _size(preview) > _DETAIL + 8:
        raise Refused("The first record exceeds the preview budget. Use table_range.")
    return dict(format=format, preview=preview, included=included, truncated=included < len(t.rows))


def _dates(t, column, limit):
    t.check(column)
    counts, previous = Counter(), None
    out_of_order = 0
    for _, row in t.rows:
        day = _date((row.get(column) or "").strip())
        if day is not None:
            out_of_order += previous is not None and day < previous
            counts[day] += 1
            previous = day
    days = sorted(counts)
    gaps = []
    for before, after in zip(days, days[1:]):
        length = (after - before).days - 1
        if length:
            gaps.append(dict(start=(before + timedelta(days=1)).isoformat(),
                             end=(after - timedelta(days=1)).isoformat(), days=length))
    return dict(days=len(days), missingDays=sum(gap["days"] for gap in gaps),
                repeats=sum(counts.values()) - len(days), outOfOrder=out_of_order,
                excluded=len(t.rows) - sum(counts.values()), **_page(gaps, limit))


def _kind(value):
    if isinstance(value, dict):
        return "object"
    if isinstance(value, list):
        return "array"
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    return "number" if isinstance(value, (int, float, _ExactNumber)) else "string"


def _document(source):
    records = _parse_json(source)
    if source.limited or source.errors:
        raise Refused("Incomplete JSON. Use json_validate to locate invalid or oversized input.")
    return [v for _, v in records] if source.format == "jsonl" else records[0][1]


def _at(value, pointer):
    if not pointer:
        return value
    if not pointer.startswith("/") or re.search(r"~(?![01])", pointer):
        raise Refused("Use a JSON Pointer starting with / and escape ~ as ~0 and / as ~1.")
    for token in pointer[1:].split("/"):
        key = token.replace("~1", "/").replace("~0", "~")
        if isinstance(value, dict) and key in value:
            value = value[key]
        elif isinstance(value, list) and re.fullmatch(r"0|[1-9][0-9]{0,7}", key) and int(key) < len(value):
            value = value[int(key)]
        else:
            raise Refused("The selected JSON Pointer does not exist.")
    return value


def _path(pointer, tokens):
    # A long shared key can appear in thousands of paths. Never expand that
    # prefix without a bound, even if only skipping to a requested offset.
    for token in tokens:
        key = str(token)
        pointer += "/" + key[:512].replace("~", "~0").replace("/", "~1")
        if len(pointer) > 512:
            return dict(preview=pointer[:512], truncated=True)
    return pointer


def _walk(value, tokens=()):
    yield tokens, value
    if isinstance(value, (dict, list)):
        children = value.items() if isinstance(value, dict) else enumerate(value)
        for key, child in children:
            yield from _walk(child, tokens + (key,))


def _validate(source, limit):
    records = _parse_json(source)
    valid = False if source.errors else (None if source.limited else True)
    return dict(valid=valid, parsed=len(records), **_page(source.errors, limit))


def _pointer(value, pointer):
    selected = _at(value, pointer)
    large = _size(selected) > _DETAIL
    result = dict(pointer=pointer, type=_kind(selected), truncated=large)
    if large:
        result.update(preview=_brief(selected), hint="Use json_flatten for a paged list of values.")
    else:
        result["value"] = selected
    return result


def _keys(value, pointer, offset, limit):
    selected = _at(value, pointer)
    if not isinstance(selected, dict):
        raise Refused("Choose an object with named properties.")
    return dict(pointer=pointer, keys=len(selected), **_page((_brief(k, 512) for k in selected), limit, offset))


def _shape(value, pointer, offset, limit):
    selected = _at(value, pointer)
    records = selected if isinstance(selected, list) else [selected]
    types, fields = Counter(), {}
    for row in records:
        types[_kind(row)] += 1
        if isinstance(row, dict):
            for key, item in row.items():
                fields.setdefault(key, Counter())[_kind(item)] += 1
    detail = (dict(key=_brief(key), types=kinds, present=sum(kinds.values()),
                   missing=types["object"] - sum(kinds.values())) for key, kinds in fields.items())
    return dict(pointer=pointer, types=types, records=len(records), fields=len(fields), **_page(detail, limit, offset))


def _flatten(value, pointer, offset, limit):
    selected = _at(value, pointer)
    leaves = (dict(pointer=_path(pointer, tokens), type=_kind(item), value=_brief(item))
              for tokens, item in _walk(selected) if not isinstance(item, (dict, list)) or not item)
    return _page(leaves, limit, offset)


def _find(value, key, offset, limit):
    occurrences = (dict(pointer=_path("", tokens), type=_kind(item), value=_brief(item))
                   for tokens, item in _walk(value) if tokens and tokens[-1] == key)
    return _page(occurrences, limit, offset)


_ABSENT = object()


def _differences(a, b, tokens=()):
    if a is _ABSENT:
        yield tokens, "added", a, b
    elif b is _ABSENT:
        yield tokens, "removed", a, b
    elif isinstance(a, dict) and isinstance(b, dict):
        for k in a:
            yield from _differences(a[k], b.get(k, _ABSENT), tokens + (k,))
        for k in b:
            if k not in a:
                yield tokens + (k,), "added", _ABSENT, b[k]
    elif isinstance(a, list) and isinstance(b, list):
        for i in range(max(len(a), len(b))):
            yield from _differences(a[i] if i < len(a) else _ABSENT,
                                    b[i] if i < len(b) else _ABSENT, tokens + (i,))
    elif _kind(a) == _kind(b) == "number":
        if Decimal(str(a)) != Decimal(str(b)):
            yield tokens, "changed", a, b
    elif _kind(a) != _kind(b) or a != b:
        yield tokens, "changed", a, b


def _diff(a, b, pointer, offset, limit):
    counts, page = Counter(), []
    for i, (tokens, kind, old, new) in enumerate(_differences(_at(a, pointer), _at(b, pointer))):
        counts[kind] += 1
        if offset <= i <= offset + limit:
            change = dict(pointer=_path(pointer, tokens), kind=kind)
            if old is not _ABSENT:
                change["before"] = _brief(old)
            if new is not _ABSENT:
                change["after"] = _brief(new)
            page.append(change)
    result = _page(page, limit)
    if result["truncated"]:
        result["nextOffset"] = offset + len(result["items"])
    return dict(equal=not counts, added=counts["added"], removed=counts["removed"],
                changed=counts["changed"], **result)


_TABLE = {
    "table_schema": _schema, "table_range": _slice, "table_filter": _filter,
    "table_summary": _summary, "table_frequencies": _frequencies,
    "table_key_violations": _violations, "table_missing": _missing,
    "table_correlation": _correlation, "table_group_by": _group, "table_pivot": _pivot,
    "table_join_check": _join, "table_compare": _compare, "table_invalid_rows": _invalid,
    "table_convert_preview": _convert, "table_date_gaps": _dates,
}
_JSON = {
    "json_validate": _validate, "json_pointer": _pointer, "json_keys": _keys,
    "json_shape": _shape, "json_flatten": _flatten, "json_diff": _diff, "json_find_key": _find,
}


def _run(core, name, path, otherPath=None, **options):
    if name in _TABLE:
        load = _Table
        handler = _TABLE[name]
    elif name in _JSON:
        def load(core, path):
            return _Source(core, path, document=True)
        handler = _JSON[name]
    else:
        raise Refused("Choose an available data tool.")
    sources = [load(core, path)]
    if otherPath is not None:
        sources.append(load(core, otherPath))
    if name in _JSON and name != "json_validate":
        inputs = [_document(source) for source in sources]
    else:
        inputs = sources
    if len(sources) == 2 and not all(s.context()["complete"] for s in sources):
        raise Refused("Comparisons need two complete sources. Inspect both with table_invalid_rows.")
    data = handler(*inputs, **options)
    result = dict(sources[0].context(), **data)
    if len(sources) == 2:
        result["other"] = sources[1].context()
    return result


def call(core, name, args):
    """The caller validates arguments and applies schema defaults with _check."""
    try:
        with localcontext() as context:
            context.prec = 110
            result = _run(core, name, **args)
        if _size(result) > _OUTPUT:
            raise Refused("The result exceeds the response budget. Choose a smaller selection.")
        return result
    except Refused:
        raise
    except (OSError, ValueError, ArithmeticError, RecursionError):
        raise Refused("Cannot inspect this file. Check the workspace path and data format.") from None
