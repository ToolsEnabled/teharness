"""Read selected local OOXML documents as data, entirely in memory."""
from __future__ import annotations

import hashlib
import io
import json
import posixpath
import re
import stat
import struct
import unicodedata
import xml.etree.ElementTree as ET
import zipfile
import zlib

from tesolo_core_tools import _spec, _number, STRING, Refused


# XML vocabulary identifiers only. Never resolve a namespace or relationship over the network.
_NS = {
    "http://schemas.openxmlformats.org/package/2006/content-types": "ct",
    "http://schemas.openxmlformats.org/package/2006/relationships": "rel",
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships": "r",
    "http://schemas.openxmlformats.org/wordprocessingml/2006/main": "w",
    "http://schemas.openxmlformats.org/spreadsheetml/2006/main": "x",
    "http://schemas.openxmlformats.org/presentationml/2006/main": "p",
    "http://schemas.openxmlformats.org/drawingml/2006/main": "a",
    "http://schemas.microsoft.com/office/drawing/2017/decorative": "decor",
    "http://purl.oclc.org/ooxml/officeDocument/relationships": "r",
    "http://purl.oclc.org/ooxml/wordprocessingml/main": "w",
    "http://purl.oclc.org/ooxml/spreadsheetml/main": "x",
    "http://purl.oclc.org/ooxml/presentationml/main": "p",
    "http://purl.oclc.org/ooxml/drawingml/main": "a",
}
_MAIN = {
    "docx": ("word/document.xml", "{w}document", "wordprocessingml.document"),
    "xlsx": ("xl/workbook.xml", "{x}workbook", "spreadsheetml.sheet"),
    "pptx": ("ppt/presentation.xml", "{p}presentation", "presentationml.presentation"),
}
_MIB = 1024 * 1024
_MAX_ARCHIVE = 32 * _MIB
_MAX_PARTS = 4096
_INVALID = "Choose an intact, unencrypted DOCX, XLSX or PPTX file with standard document parts."
_LARGE = "The document exceeds the safe archive or XML processing limits. Choose a smaller file."


def _reader(name, description, *required, **options):
    fields = dict(path=dict(STRING, minLength=1, maxLength=1024,
                            description="Relative path in this workspace."),
                  offset=dict(_number(0, 2_000_000, 0), description="Zero-based result offset from nextOffset."),
                  limit=_number(1, 100, 25), **options)
    if name in {"docx_paragraphs", "docx_outline", "docx_tables", "docx_revisions", "docx_notes",
                "docx_headers_footers", "docx_comments", "xlsx_range", "xlsx_formulas", "xlsx_names",
                "xlsx_tables", "pptx_notes", "pptx_objects", "pptx_tables"}:
        fields["textOffset"] = dict(_number(0, 16 * _MIB, 0),
                                   description="For long text, value or formula use nextTextOffset on the same row.")
    return _spec(name, description, fields, "path", *required)


_SHEET = dict(STRING, minLength=1, maxLength=255, description="Worksheet name from xlsx_sheets.")
_RANGE = dict(STRING, minLength=2, maxLength=32, description="One A1 cell or rectangular range such as B2:D20.")
_SLIDE = dict(_number(1, 10000, 1), description="One-based presentation position from pptx_slides.")
TOOLS = (
    _reader("docx_paragraphs", "Read the Word body in document order, including table paragraphs. "
            "Inserted text is included and tracked deletions are omitted."),
    _reader("docx_outline", "Locate Word headings by outline level and paragraph, including inherited styles."),
    _reader("docx_tables", "Read Word table cells with row, grid column, horizontal span and vertical merges."),
    _reader("docx_revisions", "Review tracked insertions, deletions, moves and formatting changes without applying them."),
    _reader("docx_notes", "Read Word footnotes and endnotes with reference paragraphs."),
    _reader("docx_comments", "Read Word review comments with their paragraph anchors and dates."),
    _reader("docx_headers_footers", "Read Word header and footer variants and their section assignments."),
    _reader("xlsx_sheets", "List workbook tabs in order with names, visibility and sheet type."),
    _reader("xlsx_range", "Read stored Excel cells in an A1 range of at most 10,000 cells. "
            "Blank gaps are omitted. Numbers and date serials are raw. Cached results can be stale.",
            "sheet", "range", sheet=_SHEET, range=_RANGE),
    _reader("xlsx_formulas", "Inspect Excel formula source, shared formula references and array ranges. "
            "An optional A1 range narrows the search. No formulas are evaluated.",
            "sheet", sheet=_SHEET, range=_RANGE),
    _reader("xlsx_names", "List workbook and local defined names, scopes and stored expressions."),
    _reader("xlsx_tables", "Read named Excel tables, column headings and total definitions on a worksheet.",
            "sheet", sheet=_SHEET),
    _reader("xlsx_filters", "Inspect saved worksheet and table filters and sorting rules without applying them.",
            "sheet", sheet=_SHEET),
    _reader("xlsx_structure", "Locate worksheet dimensions, merged cells, hidden rows and columns, and frozen panes.",
            "sheet", sheet=_SHEET),
    _reader("xlsx_validations", "Inspect worksheet validation rules, target cells, constraints and error messages.",
            "sheet", sheet=_SHEET),
    _reader("pptx_slides", "List PowerPoint slides in presentation order with titles, hidden status and object counts."),
    _reader("pptx_notes", "Read a slide's speaker notes without template headers, dates or page numbers.",
            "slide", slide=_SLIDE),
    _reader("pptx_objects", "Read a slide's objects in saved shape-tree order with text, geometry and group membership. "
            "Assistive technology can use a different order.", "slide", slide=_SLIDE),
    _reader("pptx_tables", "Read a slide's table cells, row and column positions, spans and merged continuations.",
            "slide", slide=_SLIDE),
    _reader("pptx_links", "Inspect slide navigation and hyperlink bindings. External destinations stay hidden "
            "and no links are followed.", "slide", slide=_SLIDE),
    _reader("pptx_accessibility", "Check the deck for missing or repeated slide titles and visuals without "
            "alternative text. Limited to these structural checks."),
    _reader("office_media", "Inventory packaged Word, Excel or PowerPoint media by part name, declared type and size. "
            "Media and external resources are never opened."),
)
_NAMES = frozenset(item["name"] for item in TOOLS)


def _require(valid, message=_INVALID):
    if not valid:
        raise Refused(message)


def _name(key):
    if not key.startswith("{"):
        return key
    uri, _, local = key[1:].partition("}")
    return "{" + _NS.get(uri, "other") + "}" + local


class _Tree(ET.TreeBuilder):
    """Reject declarations before entity expansion and bound the whole document, not just one XML part."""

    def __init__(self, book):
        super().__init__()
        self.book = book
        self.depth = 0

    def doctype(self, *args):
        raise Refused("Document type and entity declarations are unsupported.")

    def start_ns(self, prefix, uri):
        self.book.attributes += 1
        _require(self.book.attributes <= 600_000 and len(uri or "") <= 512 and len(prefix or "") <= 128, _LARGE)

    def end_ns(self, prefix):
        pass

    def start(self, tag, attrs):
        self.depth += 1
        self.book.nodes += 1
        self.book.attributes += len(attrs)
        _require(self.book.attributes <= 600_000, _LARGE)
        _require(self.book.nodes <= 300_000 and self.depth <= 96 and len(attrs) <= 128, _LARGE)
        _require(len(tag) <= 768 and all(len(k) <= 768 and len(v) <= 65_536 for k, v in attrs.items()), _LARGE)
        return super().start(_name(tag), {_name(k): v for k, v in attrs.items()})

    def end(self, tag):
        self.depth -= 1
        return super().end(_name(tag))


def _archive(raw):
    # Check both declared and actual directory size before zipfile allocates a ZipInfo per member.
    _require(isinstance(raw, bytes) and len(raw) <= _MAX_ARCHIVE, _LARGE)
    end = raw.rfind(b"PK\x05\x06", max(0, len(raw) - 65557))
    _require(end >= 0 and end + 22 <= len(raw) and raw.startswith(b"PK\x03\x04"))
    disk, start, entries, total, size, pos, comment = struct.unpack_from("<4H2IH", raw, end + 4)
    _require(not disk and not start and entries == total and end + 22 + comment == len(raw))
    _require(end < 20 or raw[end-20:end-16] != b"PK\x06\x07")
    _require(0 < total <= _MAX_PARTS and pos + size == end and size <= 4 * _MIB, _LARGE)
    for _ in range(total):
        _require(pos + 46 <= end and raw.startswith(b"PK\x01\x02", pos))
        pos += 46 + sum(struct.unpack_from("<3H", raw, pos + 28))
    _require(pos == end)
    return zipfile.ZipFile(io.BytesIO(raw))


def _member(name):
    return (name and len(name) <= 512 and name.isprintable() and not any(c in name for c in "\\:?#%")
            and all(part not in {"", ".", ".."} for part in name.split("/")))


class _Document:
    def __init__(self, archive, kind):
        self.archive = archive
        self.cache = {}
        self.relations = {}
        self.nodes = self.attributes = self.used = 0
        self.main, tag, family = _MAIN[kind]
        self.folder = self.main.split("/")[0] + "/"
        expanded = 0
        seen = set()
        for info in archive.infolist():
            name = info.filename.removesuffix("/")
            key = unicodedata.normalize("NFC", name).casefold()
            mode = stat.S_IFMT(info.external_attr >> 16)
            _require(info.orig_filename == info.filename and _member(name) and key not in seen)
            _require(mode in (0, stat.S_IFREG, stat.S_IFDIR) and not info.flag_bits & 1
                     and info.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED))
            _require(posixpath.basename(key) not in {"vbaproject.bin", "vbadata.xml"} and "activex" not in key.split("/"),
                     "Active Office content is unsupported. Choose a macro-free copy.")
            seen.add(key)
            expanded += info.file_size
            _require(expanded <= 128 * _MIB and info.file_size <= max(_MIB, info.compress_size * 200), _LARGE)

        types = self.xml("[Content_Types].xml", "{ct}Types")
        self.defaults = {}
        self.overrides = {}
        for part in types:
            media = part.get("ContentType", "")
            _require("macroenabled" not in media.lower() and "vbaproject" not in media.lower(),
                     "Active Office content is unsupported. Choose a macro-free copy.")
            if part.tag == "{ct}Override":
                path = part.get("PartName", "")
                _require(path.startswith("/") and path[1:] not in self.overrides)
                self.overrides[path[1:]] = media
            elif part.tag == "{ct}Default":
                self.defaults[part.get("Extension", "").lower()] = media
        _require(self.overrides.get(self.main) == "application/vnd.openxmlformats-officedocument." + family + ".main+xml")
        self.root = self.xml(self.main, tag)

    def xml(self, part, tag):
        if part not in self.cache:
            info = self.archive.getinfo(part)
            self.used += info.file_size
            _require(info.file_size <= 16 * _MIB and self.used <= 32 * _MIB, _LARGE)
            data = self.archive.read(info)
            _require(len(data) == info.file_size)
            self.cache[part] = ET.fromstring(data, parser=ET.XMLParser(target=_Tree(self)))
        root = self.cache[part]
        _require(root.tag == tag)
        return root

    def links(self, part):
        if part not in self.relations:
            folder, filename = posixpath.split(part)
            path = folder + "/_rels/" + filename + ".rels"
            links = {}
            if path in self.archive.NameToInfo:
                for item in self.xml(path, "{rel}Relationships").findall("{rel}Relationship"):
                    rid = item.get("Id")
                    _require(rid and rid not in links)
                    base, _, kind = item.get("Type", "").rpartition("/")
                    if _NS.get(base) == "r":
                        target = item.get("Target") if item.get("TargetMode", "Internal") == "Internal" else None
                        links[rid] = (kind, target)
            self.relations[part] = links
        return self.relations[part]

    def related(self, part, relation, rid=None):
        links = self.links(part)
        if rid is None:
            choices = [v for v in links.values() if v[0] == relation]
            if not choices:
                return None
            _require(len(choices) == 1)
            kind, target = choices[0]
        else:
            kind, target = links[rid]
        _require(kind == relation and target and len(target) <= 1024 and not target.startswith("//")
                 and not any(c in target for c in "\\:?#%"))
        # Resolve only internal package names. No filesystem resolution, URI decoding or external loads.
        name = posixpath.normpath(posixpath.join(posixpath.dirname(part), target)).removeprefix("/")
        _require(_member(name) and name.startswith(self.folder) and name.endswith(".xml"))
        return name

    def optional(self, part, relation, tag):
        name = self.related(part, relation)
        return self.xml(name, tag) if name is not None else None


def _true(value):
    return value in {"1", "true", "on"}


def _media(doc):
    for info in doc.archive.infolist():
        name = info.filename
        if name.startswith(doc.folder + "media/") and not info.is_dir():
            mime = doc.overrides.get(name, doc.defaults.get(posixpath.splitext(name)[1][1:].lower()))
            yield dict(part=name, bytes=info.file_size, contentType=mime)


def _text(node, *, changes=False):
    """Stored text only. Do not interpret field instructions, objects, hyperlinks or active content."""
    def values(parent):
        for child in parent:
            if child.tag in {"{w}t", "{a}t", "{x}t"} or (changes and child.tag == "{w}delText"):
                yield child.text or ""
            elif child.tag == "{w}tab":
                yield "\t"
            elif child.tag in {"{w}br", "{w}cr", "{a}br"}:
                yield "\n"
            elif child.tag in {"{w}tbl", "{x}rPh", "{p}grpSp"}:
                continue
            elif changes or child.tag not in {"{w}del", "{w}moveFrom"}:
                yield from values(child)
    return "".join(values(node))


def _value(parent, tag, attr="{w}val"):
    node = parent.find(tag) if parent is not None else None
    return node.get(attr) if node is not None else None


def _paragraph_text(node, tag="{w}p"):
    return "\n".join(_text(p) for p in node.iter(tag))


def _outline(doc):
    styles = doc.optional(doc.main, "styles", "{w}styles")
    levels = {}
    if styles is not None:
        for entry in styles.findall("{w}style"):
            if entry.get("{w}type") == "paragraph":
                levels[entry.get("{w}styleId")] = (
                    _value(entry.find("{w}pPr"), "{w}outlineLvl"), _value(entry, "{w}name"),
                    _value(entry, "{w}basedOn"),
                )

    def resolve(properties, style):
        level = _value(properties, "{w}outlineLvl")
        seen = set()
        while level is None and style and style not in seen:
            _require(len(seen) < 64, _LARGE)
            seen.add(style)
            level, label, base = levels.get(style, (None, None, None))
            match = re.fullmatch(r"heading\s*([1-9])", label or style, re.I)
            if level is None and match:
                return int(match[1])
            style = base
        return int(level) + 1 if level is not None and len(level) == 1 and level in "012345678" else None
    return resolve


def _word_tables(body):
    for table_id, table in enumerate(body.iter("{w}tbl"), 1):
        for row_id, row in enumerate(table.findall("{w}tr"), 1):
            col = 1 + int(_value(row.find("{w}trPr"), "{w}gridBefore") or "0")
            for cell in row.findall("{w}tc"):
                props = cell.find("{w}tcPr")
                span = int(_value(props, "{w}gridSpan") or "1")
                _require(1 <= col <= 65536 and 1 <= span <= 65536)
                merge = props.find("{w}vMerge") if props is not None else None
                yield dict(table=table_id, row=row_id, column=col, span=span,
                           verticalMerge=merge.get("{w}val", "continue") if merge is not None else None,
                           text="\n".join(_text(p) for p in cell.findall("{w}p")))
                col += span


def _word(doc, name):
    body = doc.root.find("{w}body")
    _require(body is not None)
    if name in {"docx_paragraphs", "docx_outline"}:
        outline = _outline(doc) if name == "docx_outline" else None
        for index, p in enumerate(body.iter("{w}p"), 1):
            props = p.find("{w}pPr")
            style = _value(props, "{w}pStyle")
            level = outline(props, style) if outline else None
            if not outline or level:
                row = dict(paragraph=index, style=style, text=_text(p))
                if outline:
                    row["level"] = level
                yield row
    elif name == "docx_tables":
        yield from _word_tables(body)
    elif name == "docx_revisions":
        paragraph = 0
        changes = {"{w}ins", "{w}del", "{w}moveFrom", "{w}moveTo", "{w}rPrChange", "{w}pPrChange",
                   "{w}tblPrChange", "{w}trPrChange", "{w}tcPrChange", "{w}sectPrChange"}
        for node in body.iter():
            if node.tag == "{w}p":
                paragraph += 1
            elif node.tag in changes:
                yield dict(kind=node.tag.split("}")[-1], id=node.get("{w}id"), author=node.get("{w}author"),
                           date=node.get("{w}date"), nearParagraph=paragraph or None, text=_text(node, changes=True))
    elif name == "docx_headers_footers":
        texts = {}
        for section, properties in enumerate(body.iter("{w}sectPr"), 1):
            for ref in properties:
                if ref.tag not in {"{w}headerReference", "{w}footerReference"}:
                    continue
                header = ref.tag == "{w}headerReference"
                kind, tag = ("header", "{w}hdr") if header else ("footer", "{w}ftr")
                part = doc.related(doc.main, kind, ref.attrib["{r}id"])
                if part not in texts:
                    texts[part] = _paragraph_text(doc.xml(part, tag))
                yield dict(section=section, kind=kind, variant=ref.get("{w}type", "default"), text=texts[part])
    elif name in {"docx_comments", "docx_notes"}:
        anchors = {}
        paragraph = 0
        refs = {"{w}commentRangeStart": "comment", "{w}commentReference": "comment",
                "{w}footnoteReference": "footnote", "{w}endnoteReference": "endnote"}
        for node in body.iter():
            if node.tag == "{w}p":
                paragraph += 1
            elif node.tag in refs and paragraph:
                anchors.setdefault((refs[node.tag], node.get("{w}id")), paragraph)
        for kind in (("comment",) if name == "docx_comments" else ("footnote", "endnote")):
            root = doc.optional(doc.main, kind + "s", "{w}" + kind + "s")
            if root is None:
                continue
            for note in root.findall("{w}" + kind):
                if note.get("{w}type", "normal") != "normal":
                    continue
                key = note.get("{w}id")
                row = dict(kind=kind, id=key, paragraph=anchors.get((kind, key)), text=_paragraph_text(note))
                if kind == "comment":
                    row.update(author=note.get("{w}author"), date=note.get("{w}date"))
                yield row


def _cell(label):
    match = re.fullmatch(r"\$?([A-Za-z]{1,3})\$?([1-9][0-9]{0,6})", label)
    _require(match, "Use an Excel A1 cell address such as B2.")
    col = 0
    for letter in match[1].upper():
        col = col * 26 + ord(letter) - 64
    row = int(match[2])
    _require(col <= 16384 and row <= 1048576, "The cell address is outside the worksheet.")
    return row, col


def _address(row, col):
    letters = ""
    while col:
        col, rem = divmod(col - 1, 26)
        letters = chr(65 + rem) + letters
    return letters + str(row)


def _rectangle(value, reading):
    first, sep, last = value.partition(":")
    top, left = _cell(first)
    bottom, right = _cell(last) if sep else (top, left)
    _require(top <= bottom and left <= right, "Specify the top-left cell first.")
    if reading:
        _require((bottom - top + 1) * (right - left + 1) <= 10000, "Request up to 10,000 cells at a time.")
    return top, left, bottom, right


def _cells(doc, sheet, name, args):
    values = name == "xlsx_range"
    bounds = _rectangle(args["range"], values) if "range" in args else (1, 1, 1048576, 16384)
    top, left, bottom, right = bounds
    shared = None
    data = sheet.find("{x}sheetData")
    _require(data is not None)
    row = 0
    for group in data.findall("{x}row"):
        row = int(group.get("r", row + 1))
        _require(1 <= row <= 1048576)
        if not top <= row <= bottom:
            continue
        col = 0
        for cell in group.findall("{x}c"):
            if "r" in cell.attrib:
                actual, col = _cell(cell.get("r"))
                _require(actual == row)
            else:
                col += 1
            if not left <= col <= right:
                continue
            ref = _address(row, col)
            formula = cell.find("{x}f")
            if not values:
                if formula is not None:
                    yield dict(cell=ref, formula=formula.text, kind=formula.get("t", "normal"),
                               sharedIndex=formula.get("si"), appliesTo=formula.get("ref"))
                continue
            value = cell.findtext("{x}v")
            kind = cell.get("t", "n")
            if kind == "s":
                if shared is None:
                    strings = doc.optional(doc.main, "sharedStrings", "{x}sst")
                    _require(strings is not None)
                    shared = [_text(item) for item in strings.findall("{x}si")]
                _require(value and re.fullmatch(r"[0-9]{1,8}", value) and int(value) < len(shared))
                value = shared[int(value)]
            elif kind == "inlineStr":
                value = _text(cell)
            elif kind == "b" and value is not None:
                _require(value in {"0", "1", "true", "false"})
                value = _true(value)
            if value is not None or formula is not None:
                yield dict(cell=ref, value=value, type=kind, style=cell.get("s"), formulaCell=formula is not None)


def _excel_tables(doc, part, sheet):
    seen = set()
    for node in sheet.iter("{x}tablePart"):
        path = doc.related(part, "table", node.attrib["{r}id"])
        _require(path not in seen)
        seen.add(path)
        table = doc.xml(path, "{x}table")
        yield table.get("displayName") or table.get("name"), table


def _criteria(node):
    keep = {"val", "val1", "val2", "blank", "operator", "and", "type", "top", "percent", "iconSet",
            "iconId", "year", "month", "day", "hour", "minute", "second", "dateTimeGrouping", "dxfId"}
    return {key: value for key, value in node.items() if key in keep}


def _filter_rows(parent, table=None):
    for filters in parent.findall("{x}autoFilter"):
        area = filters.get("ref")
        yield dict(table=table, range=area, kind="autoFilter")
        for column in filters.findall("{x}filterColumn"):
            for rule in column:
                if rule.tag not in {"{x}filters", "{x}customFilters", "{x}top10", "{x}dynamicFilter",
                                    "{x}colorFilter", "{x}iconFilter"}:
                    continue
                common = dict(table=table, range=area, columnOffset=column.get("colId"),
                              kind=rule.tag.split("}")[-1], settings=_criteria(rule))
                if not len(rule):
                    yield common
                for choice in rule:
                    yield dict(common, criterion=_criteria(choice))
    for sort in parent.iter("{x}sortState"):
        for col in sort.findall("{x}sortCondition"):
            yield dict(table=table, kind="sort", range=col.get("ref"), descending=_true(col.get("descending")),
                       by=col.get("sortBy", "value"))


def _spreadsheet(doc, name, args):
    tabs = list(doc.root.iter("{x}sheet"))
    _require(len(tabs) <= _MAX_PARTS, _LARGE)
    if name == "xlsx_sheets":
        rels = doc.links(doc.main)
        for index, tab in enumerate(tabs, 1):
            kind, target = rels[tab.attrib["{r}id"]]
            yield dict(position=index, sheet=tab.get("name"), state=tab.get("state", "visible"),
                       type=kind, internal=bool(target))
        return
    if name == "xlsx_names":
        for n in doc.root.iter("{x}definedName"):
            index = n.get("localSheetId")
            if index is not None:
                _require(0 <= int(index) < len(tabs))
            yield dict(name=n.get("name"), sheet=tabs[int(index)].get("name") if index is not None else None,
                       hidden=_true(n.get("hidden")), formula=n.text)
        return
    selected = [t for t in tabs if t.get("name", "").casefold() == args["sheet"].casefold()]
    _require(len(selected) == 1, "Choose one worksheet by name from xlsx_sheets.")
    part = doc.related(doc.main, "worksheet", selected[0].attrib["{r}id"])
    sheet = doc.xml(part, "{x}worksheet")
    if name in {"xlsx_range", "xlsx_formulas"}:
        yield from _cells(doc, sheet, name, args)
    elif name == "xlsx_structure":
        for node in sheet.iter():
            if node.tag in {"{x}dimension", "{x}mergeCell"}:
                yield dict(kind=node.tag.split("}")[-1], range=node.get("ref"))
            elif node.tag == "{x}pane":
                yield dict(kind="pane", state=node.get("state"), firstCell=node.get("topLeftCell"),
                           x=node.get("xSplit"), y=node.get("ySplit"))
            elif node.tag == "{x}row" and _true(node.get("hidden")):
                yield dict(kind="hiddenRow", row=node.get("r"))
            elif node.tag == "{x}col" and _true(node.get("hidden")):
                yield dict(kind="hiddenColumns", first=node.get("min"), last=node.get("max"))
    elif name == "xlsx_validations":
        for rule in sheet.iter("{x}dataValidation"):
            yield dict(range=rule.get("sqref"), type=rule.get("type", "none"), operator=rule.get("operator"),
                       allowBlank=_true(rule.get("allowBlank")), formula1=rule.findtext("{x}formula1"),
                       formula2=rule.findtext("{x}formula2"), error=rule.get("error"))
    elif name == "xlsx_tables":
        for title, table in _excel_tables(doc, part, sheet):
            for col in table.iter("{x}tableColumn"):
                yield dict(table=title, range=table.get("ref"), column=col.get("name"),
                           totalsFunction=col.get("totalsRowFunction"), totalsLabel=col.get("totalsRowLabel"),
                           formula=col.findtext("{x}calculatedColumnFormula"))
    elif name == "xlsx_filters":
        yield from _filter_rows(sheet)
        for title, table in _excel_tables(doc, part, sheet):
            yield from _filter_rows(table, title)


_SHAPES = {"{p}sp": "shape", "{p}pic": "picture", "{p}graphicFrame": "graphic",
           "{p}cxnSp": "connector", "{p}grpSp": "group"}


def _shapes(slide):
    def walk(tree, group):
        for obj in tree:
            if obj.tag not in _SHAPES:
                continue
            kind = _SHAPES[obj.tag]
            props = next(obj.iter("{p}cNvPr"), None)
            _require(props is not None)
            ph = next(obj.iter("{p}ph"), None) if kind == "shape" else None
            placeholder = ph.get("type", "obj") if ph is not None else None
            if kind == "graphic" and next(obj.iter("{a}tbl"), None) is not None:
                kind = "table"
            yield obj, props, kind, placeholder, group
            if kind == "group":
                yield from walk(obj, props.get("id"))

    tree = next(slide.iter("{p}spTree"), None)
    _require(tree is not None)
    return walk(tree, None)


def _geometry(obj):
    for parent in obj:
        if parent.tag in {"{p}spPr", "{p}grpSpPr", "{p}xfrm"}:
            xfrm = parent if parent.tag == "{p}xfrm" else parent.find("{a}xfrm")
            if xfrm is not None:
                return dict(x=_value(xfrm, "{a}off", "x"), y=_value(xfrm, "{a}off", "y"),
                            width=_value(xfrm, "{a}ext", "cx"), height=_value(xfrm, "{a}ext", "cy"))
    return None


def _decorative(props):
    return any(_true(n.get("val")) for n in props.iter("{decor}decorative"))


def _summaries(doc, positions, name):
    titles = {}
    for path, position in positions.items():
        root = doc.xml(path, "{p}sld")
        title = ""
        objects = 0
        for obj, props, kind, ph, _ in _shapes(root):
            objects += 1
            if ph in {"title", "ctrTitle"} and not title:
                title = _paragraph_text(obj, "{a}p").strip()
            if (name == "pptx_accessibility" and kind in {"picture", "graphic", "table"}
                    and not _decorative(props) and not props.get("descr", "").strip()):
                yield dict(slide=position, issue="missingAlternativeText", object=props.get("id"), type=kind)
        if name == "pptx_slides":
            yield dict(slide=position, title=title, hidden=root.get("show") in {"0", "false", "off"}, objects=objects)
        elif not title:
            yield dict(slide=position, issue="missingTitle")
        else:
            key = " ".join(title.casefold().split())
            if key in titles:
                yield dict(slide=position, issue="repeatedTitle", firstSlide=titles[key], title=title)
            else:
                titles[key] = position


def _slide_links(doc, path, positions, obj, object_id):
    for link in obj.iter():
        if link.tag not in {"{a}hlinkClick", "{a}hlinkHover", "{a}hlinkMouseOver"}:
            continue
        rid = link.get("{r}id")
        kind, target = doc.links(path).get(rid, (None, None))
        row = dict(object=object_id, trigger="click" if link.tag == "{a}hlinkClick" else "hover")
        if kind == "slide" and target:
            destination = doc.related(path, "slide", rid)
            row.update(kind="slide", slide=positions.get(destination))
        elif kind is not None and target is None:
            row["kind"] = "external"
        elif rid:
            row["kind"] = "internal" if target else "unresolved"
        else:
            jump = re.search(r"[?&]jump=(firstslide|lastslide|nextslide|previousslide|lastslideviewed|endshow)$",
                             link.get("action", ""))
            row["kind"] = jump[1] if jump else "action"
        yield row


def _presentation(doc, name, args):
    listing = doc.root.find("{p}sldIdLst")
    _require(listing is None or len(listing) <= _MAX_PARTS, _LARGE)
    paths = [doc.related(doc.main, "slide", entry.attrib["{r}id"])
             for entry in listing.findall("{p}sldId")] if listing is not None else []
    positions = {p: i for i, p in enumerate(paths, 1)}
    _require(len(positions) == len(paths))
    if name in {"pptx_slides", "pptx_accessibility"}:
        yield from _summaries(doc, positions, name)
        return
    position = args["slide"]
    _require(1 <= position <= len(paths), "Choose an existing slide number from pptx_slides.")
    path = paths[position - 1]
    slide = doc.xml(path, "{p}sld")
    if name == "pptx_notes":
        notes = doc.optional(path, "notesSlide", "{p}notes")
        if notes is not None:
            for obj, props, kind, ph, _ in _shapes(notes):
                if kind == "shape" and ph in {"body", None}:
                    for index, p in enumerate(obj.iter("{a}p"), 1):
                        yield dict(object=props.get("id"), paragraph=index, text=_text(p))
        return

    for index, (obj, props, kind, ph, group) in enumerate(_shapes(slide), 1):
        key = props.get("id")
        if name == "pptx_objects":
            yield dict(order=index, object=key, name=props.get("name"), type=kind, group=group,
                       placeholder=ph, boxEMU=_geometry(obj), alt=props.get("descr"),
                       decorative=_decorative(props), text="" if kind == "group" else _paragraph_text(obj, "{a}p"))
        elif name == "pptx_tables" and kind == "table":
            for row, tr in enumerate(obj.iter("{a}tr"), 1):
                for column, tc in enumerate(tr.findall("{a}tc"), 1):
                    yield dict(object=key, row=row, column=column, rowSpan=tc.get("rowSpan", "1"),
                               columnSpan=tc.get("gridSpan", "1"), continuation=_true(tc.get("vMerge"))
                               or _true(tc.get("hMerge")), text=_paragraph_text(tc, "{a}p"))
        elif name == "pptx_links":
            # A group owns its own properties. Its child links belong to the child shapes.
            yield from _slide_links(doc, path, positions, props if kind == "group" else obj, key)


def _bounded(row, start):
    result = {}
    for key, value in row.items():
        if isinstance(value, dict):
            result[key] = _bounded(value, 0)
        elif isinstance(value, str):
            if key in {"text", "formula", "value"}:
                result[key] = value[start:start + 2000]
                if start or len(value) > 2000:
                    result.update(characters=len(value), nextTextOffset=start + 2000 if len(value) > start + 2000 else None)
            else:
                result[key] = value[:320]
                if len(value) > 320:
                    result.setdefault("clipped", []).append(key)
        else:
            result[key] = value
    return result


def _page(rows, name, args, raw):
    offset = args.get("offset", 0)
    result = dict(tool=name, path=args["path"], sha256=hashlib.sha256(raw).hexdigest(),
                  offset=offset, nextOffset=None, items=[])
    for key in ("sheet", "range", "slide", "textOffset"):
        if key in args:
            result[key] = args[key]
    # Leave room for the transport envelope and a continuation cursor.
    remaining = 21000 - len(json.dumps(result, ensure_ascii=False).encode())
    for i, row in enumerate(rows):
        if i < offset:
            continue
        item = _bounded(row, args.get("textOffset", 0))
        cost = len(json.dumps(item, ensure_ascii=False).encode()) + 2
        if len(result["items"]) >= args.get("limit", 25) or cost > remaining:
            _require(result["items"], "A result exceeds the display limit. Choose a smaller selection.")
            result["nextOffset"] = i
            break
        result["items"].append(item)
        remaining -= cost
    return result


def call(core, name, args):
    """Use the same verified workspace read as the portable core. Input arguments have passed _check."""
    _require(name in _NAMES, "Choose an available Office reader.")
    path = args["path"]
    kind = posixpath.splitext(path)[1].lstrip(".").lower()
    _require(kind in _MAIN and (name == "office_media" or name.startswith(kind + "_")), _INVALID)
    try:
        raw = core.read_bytes(path, limit=_MAX_ARCHIVE)
        with _archive(raw) as source:
            doc = _Document(source, kind)
            if name == "office_media":
                rows = _media(doc)
            elif kind == "docx":
                rows = _word(doc, name)
            elif kind == "xlsx":
                rows = _spreadsheet(doc, name, args)
            else:
                rows = _presentation(doc, name, args)
            return _page(rows, name, args, raw)
    except Refused:
        raise
    except (ET.ParseError, zipfile.BadZipFile, zipfile.LargeZipFile, zlib.error, struct.error,
            LookupError, ValueError, OverflowError, OSError,
            NotImplementedError, RecursionError, EOFError):
        raise Refused(_INVALID) from None
