"""Offline fixtures from scratch. No local documents, external packages or live services."""
from __future__ import annotations

import hashlib
import io
import json
import stat
import struct
import unittest
from unittest.mock import patch
import zipfile

import tesolo_core_tools as core
import tesolo_office_tools as office


NS = {short: uri for uri, short in reversed(list(office._NS.items()))}
STRICT = {short: uri for uri, short in office._NS.items()}
INDEX = {item["name"]: item for item in office.TOOLS}
TYPE = "application/vnd.openxmlformats-officedocument."
DECL = " ".join(f'xmlns:{key}="{uri}"' for key, uri in NS.items())
FAMILY = {"docx": ("word/document.xml", "wordprocessingml.document"),
          "xlsx": ("xl/workbook.xml", "spreadsheetml.sheet"),
          "pptx": ("ppt/presentation.xml", "presentationml.presentation")}


def doc(tag, body):
    return f"<{tag} {DECL}>{body}</{tag}>"


def links(*rows):
    return doc("rel:Relationships", "".join(
        f'<rel:Relationship Id="{rid}" Type="{NS["r"]}/{kind}" Target="{target}"'
        + (' TargetMode="External"' if external else '') + '/>'
        for rid, kind, target, *external in rows))


def package(extension, parts, *, compression=zipfile.ZIP_DEFLATED, overrides=None):
    part, kind = FAMILY[extension]
    types = doc("ct:Types", f'<ct:Override PartName="/{part}" ContentType="{TYPE}{kind}.main+xml"/>'
                '<ct:Default Extension="png" ContentType="image/png"/>')
    raw = io.BytesIO()
    with zipfile.ZipFile(raw, "w", compression=compression) as z:
        for key, value in ({"[Content_Types].xml": types} | parts | (overrides or {})).items():
            z.writestr(key, value)
    return raw.getvalue()


def word():
    return {
        "word/document.xml": doc("w:document", """
          <w:body>
            <w:p><w:pPr><w:pStyle w:val="Section"/></w:pPr><w:r><w:t>Title</w:t></w:r></w:p>
            <w:p><w:commentRangeStart w:id="7"/><w:r><w:t>A</w:t><w:tab/></w:r>
              <w:del w:author="Editor" w:id="2"><w:r><w:delText>removed</w:delText></w:r></w:del>
              <w:ins w:id="3"><w:r><w:t>new</w:t></w:r></w:ins>
              <w:r><w:instrText>hidden field</w:instrText><w:footnoteReference w:id="5"/></w:r></w:p>
            <w:tbl><w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/><w:vMerge w:val="restart"/></w:tcPr>
              <w:p><w:r><w:t>West</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>East</w:t><w:endnoteReference w:id="5"/></w:r></w:p></w:tc>
            </w:tr></w:tbl>
            <w:sectPr><w:headerReference r:id="h" w:type="first"/><w:footerReference r:id="f"/></w:sectPr>
          </w:body>"""),
        "word/_rels/document.xml.rels": links(
            ("s", "styles", "styles.xml"), ("c", "comments", "comments.xml"),
            ("n1", "footnotes", "footnotes.xml"), ("n2", "endnotes", "endnotes.xml"),
            ("h", "header", "header1.xml"), ("f", "footer", "footer1.xml")),
        "word/styles.xml": doc("w:styles", """
            <w:style w:type="paragraph" w:styleId="Section"><w:basedOn w:val="Level"/></w:style>
            <w:style w:type="paragraph" w:styleId="Level"><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style>"""),
        "word/comments.xml": doc("w:comments", '<w:comment w:id="7" w:author="Reader"><w:p>'
                                 '<w:r><w:t>Review</w:t></w:r></w:p></w:comment>'),
        "word/footnotes.xml": doc("w:footnotes", '<w:footnote w:id="0" w:type="separator"/><w:footnote '
                                  'w:id="5"><w:p><w:r><w:t>Foot</w:t></w:r></w:p></w:footnote>'),
        "word/endnotes.xml": doc("w:endnotes", '<w:endnote w:id="5"><w:p><w:r><w:t>End</w:t></w:r>'
                                 '</w:p></w:endnote>'),
        "word/header1.xml": doc("w:hdr", "<w:p><w:r><w:t>Top</w:t></w:r></w:p>"),
        "word/footer1.xml": doc("w:ftr", "<w:p><w:r><w:t>Bottom</w:t></w:r></w:p>"),
        "word/media/one.png": b"media bytes are never parsed",
    }


def excel():
    return {
        "xl/workbook.xml": doc("x:workbook", """
          <x:sheets><x:sheet name="Metrics" sheetId="42" r:id="k"/>
            <x:sheet name="Old" sheetId="7" r:id="q" state="veryHidden"/></x:sheets>
          <x:definedNames><x:definedName name="Input" localSheetId="0">Metrics!$B$2</x:definedName>
            <x:definedName name="Global">42</x:definedName></x:definedNames>"""),
        "xl/_rels/workbook.xml.rels": links(("k", "worksheet", "/xl/worksheets/sheet3.xml"),
                                             ("q", "worksheet", "worksheets/sheet1.xml"),
                                             ("s", "sharedStrings", "sharedStrings.xml")),
        "xl/sharedStrings.xml": doc("x:sst", "<x:si><x:r><x:t>Temp</x:t></x:r><x:r><x:t>erature</x:t></x:r>"
                                    "<x:rPh><x:t>phonetic</x:t></x:rPh></x:si>"),
        "xl/worksheets/sheet1.xml": doc("x:worksheet", "<x:sheetData/>"),
        "xl/worksheets/sheet3.xml": doc("x:worksheet", """
            <x:dimension ref="A1:AA3"/><x:sheetViews><x:sheetView>
              <x:pane ySplit="1" topLeftCell="A2" state="frozen"/></x:sheetView></x:sheetViews>
            <x:cols><x:col min="4" max="6" hidden="1"/></x:cols>
            <x:sheetData>
              <x:row r="1"><x:c r="A1" t="s"><x:v>0</x:v></x:c>
                <x:c r="B1" t="inlineStr"><x:is><x:t>Label</x:t></x:is></x:c></x:row>
              <x:row r="2" hidden="true"><x:c r="A2" t="b"><x:v>0</x:v></x:c>
                <x:c r="B2" s="2"><x:v>3.1400</x:v></x:c>
                <x:c r="C2"><x:f t="shared" ref="C2:C3" si="1">B2*2</x:f><x:v>6.28</x:v></x:c>
                <x:c r="AA2"><x:f>1/0</x:f></x:c></x:row>
              <x:row><x:c r="C3"><x:f t="shared" si="1"/></x:c></x:row>
            </x:sheetData>
            <x:mergeCells><x:mergeCell ref="D1:E1"/></x:mergeCells>
            <x:autoFilter ref="A1:B2"><x:filterColumn colId="0"><x:filters><x:filter val="0"/></x:filters>
              </x:filterColumn><x:sortState><x:sortCondition ref="A2:A3" descending="1"/></x:sortState></x:autoFilter>
            <x:dataValidations><x:dataValidation type="whole" sqref="B2:B9" operator="between">
              <x:formula1>1</x:formula1><x:formula2>20</x:formula2></x:dataValidation></x:dataValidations>
            <x:tableParts><x:tablePart r:id="a"/></x:tableParts>"""),
        "xl/worksheets/_rels/sheet3.xml.rels": links(("a", "table", "../tables/table9.xml")),
        "xl/tables/table9.xml": doc("x:table", '<x:autoFilter ref="A1:C3"/><x:tableColumns>'
                                    '<x:tableColumn name="Degrees" totalsRowFunction="average"/></x:tableColumns>')
                                .replace("<x:table ", '<x:table ref="A1:C4" displayName="Readings" '),
    }


def shape(identifier, placeholder, label):
    ph = f'<p:ph type="{placeholder}"/>' if placeholder else ""
    return (f'<p:sp><p:nvSpPr><p:cNvPr id="{identifier}" name="Shape {identifier}"/>'
            f'<p:nvPr>{ph}</p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>{label}</a:t>'
            '</a:r></a:p></p:txBody></p:sp>')


def slides():
    def tree(content):
        return f"<p:cSld><p:spTree>{content}</p:spTree></p:cSld>"
    objects = """
        <p:grpSp><p:nvGrpSpPr><p:cNvPr id="4" name="Group"/></p:nvGrpSpPr>
          <p:pic><p:nvPicPr><p:cNvPr id="8" name="Arrow"><a:hlinkClick r:id="next"/></p:cNvPr></p:nvPicPr>
            <p:spPr><a:xfrm><a:off x="200" y="100"/><a:ext cx="450" cy="900"/></a:xfrm></p:spPr></p:pic>
          <p:pic><p:nvPicPr><p:cNvPr id="9" name="Decoration"><decor:decorative val="1"/>
            <a:hlinkHover r:id="outside"/></p:cNvPr></p:nvPicPr></p:pic>
        </p:grpSp>
        <p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="7" name="Table" descr="Weekly figures"/>
          </p:nvGraphicFramePr><a:graphic><a:graphicData><a:tbl><a:tr><a:tc gridSpan="2">
            <a:txBody><a:p><a:r><a:t>One</a:t></a:r></a:p></a:txBody></a:tc>
            <a:tc hMerge="1"/></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>"""
    return {
        "ppt/presentation.xml": doc("p:presentation", '<p:sldIdLst><p:sldId id="12" r:id="b"/>'
                                    '<p:sldId id="5" r:id="a"/><p:sldId id="14" r:id="c"/></p:sldIdLst>'),
        "ppt/_rels/presentation.xml.rels": links(("a", "slide", "slides/slide1.xml"),
                                                  ("b", "slide", "slides/slide5.xml"),
                                                  ("c", "slide", "slides/slide7.xml")),
        "ppt/slides/slide5.xml": doc("p:sld", tree(shape(2, "title", "Deck") + objects)),
        "ppt/slides/slide1.xml": doc("p:sld", tree(shape(3, "ctrTitle", "DECK"))).replace(
            "<p:sld ", '<p:sld show="0" '),
        "ppt/slides/slide7.xml": doc("p:sld", tree(shape(2, None, "Body"))),
        "ppt/slides/_rels/slide5.xml.rels": links(("notes", "notesSlide", "../notesSlides/notesSlide2.xml"),
                                                  ("next", "slide", "slide1.xml"),
                                                  ("outside", "hyperlink", "omitted-external-destination", True)),
        "ppt/notesSlides/notesSlide2.xml": doc("p:notes", tree(shape(4, "body", "First point")
                                                + shape(5, "sldNum", "99"))),
    }


class Stub:
    def __init__(self, data):
        self.data, self.reads = data, []

    def read_bytes(self, path, limit):
        self.reads.append((path, limit))
        return self.data


def read(data, name, *, path=None, **fields):
    path = path or "fixtures/item." + name.split("_", 1)[0]
    args = core._check(name, dict(path=path, **fields), index=INDEX)
    stub = Stub(data)
    result = office.call(stub, name, args)
    assert stub.reads == [(path, 32 * 1024 * 1024)]
    assert len(json.dumps(result, ensure_ascii=False, allow_nan=False).encode()) < 24000
    assert result["path"] == path and result["sha256"] == hashlib.sha256(data).hexdigest()
    return result


class OfficeTests(unittest.TestCase):
    def test_catalog(self):
        self.assertEqual(len(INDEX), 22)
        self.assertEqual(len(INDEX), len(office.TOOLS))
        for name, spec in INDEX.items():
            self.assertRegex(name, r"^(?:docx|xlsx|pptx|office)_[a-z_]+$")
            self.assertLess(len(name), 40)
            self.assertTrue(spec["annotations"]["readOnlyHint"])
            self.assertFalse(spec["annotations"]["openWorldHint"])
            self.assertFalse(spec["annotations"]["destructiveHint"])
            with self.assertRaises(core.Refused):
                core._check(name, {"limit": 0, "path": "a"}, index=INDEX)

    def test_word_structure_review_and_media(self):
        data = package("docx", word())
        rows = read(data, "docx_paragraphs")["items"]
        self.assertEqual([r["text"] for r in rows], ["Title", "A\tnew", "West", "East"])
        outline = read(data, "docx_outline")["items"]
        self.assertEqual([(i["paragraph"], i["level"]) for i in outline], [(1, 2)])
        cells = read(data, "docx_tables")["items"]
        self.assertEqual([r["column"] for r in cells], [1, 3])
        self.assertEqual(cells[0]["verticalMerge"], "restart")
        self.assertEqual([r["text"] for r in read(data, "docx_revisions")["items"]], ["removed", "new"])
        self.assertEqual([r["paragraph"] for r in read(data, "docx_notes")["items"]], [2, 4])
        comment = read(data, "docx_comments")["items"][0]
        self.assertEqual((comment["author"], comment["paragraph"], comment["text"]), ("Reader", 2, "Review"))
        self.assertEqual([r["text"] for r in read(data, "docx_headers_footers")["items"]], ["Top", "Bottom"])
        media = read(data, "office_media", path="paper.DOCX")["items"]
        self.assertEqual(media, [dict(bytes=28, part="word/media/one.png", contentType="image/png")])

    def test_excel_values_and_formulas(self):
        data = package("xlsx", excel())
        tabs = read(data, "xlsx_sheets")["items"]
        self.assertEqual([r["state"] for r in tabs], ["visible", "veryHidden"])
        values = read(data, "xlsx_range", sheet="metrics", range="$A$1:C2")["items"]
        self.assertEqual([r["value"] for r in values], ["Temperature", "Label", False, "3.1400", "6.28"])
        self.assertTrue(values[-1]["formulaCell"])
        self.assertEqual(read(data, "xlsx_range", sheet="Metrics", range="AA2")["items"][0]["value"], None)
        formulas = read(data, "xlsx_formulas", sheet="Metrics")["items"]
        self.assertEqual([r["formula"] for r in formulas], ["B2*2", "1/0", None])
        self.assertEqual(formulas[2]["sharedIndex"], "1")
        self.assertEqual(read(data, "xlsx_formulas", sheet="Metrics", range="AA2")["items"], [formulas[1]])
        self.assertEqual(read(data, "xlsx_range", sheet="Old", range="A1")["items"], [])

    def test_excel_metadata(self):
        data = package("xlsx", excel())
        names = read(data, "xlsx_names")["items"]
        self.assertEqual([n["sheet"] for n in names], ["Metrics", None])
        def rows(name):
            return read(data, name, sheet="Metrics")["items"]
        self.assertEqual(rows("xlsx_tables")[0]["totalsFunction"], "average")
        filters = rows("xlsx_filters")
        self.assertEqual(filters[1]["criterion"], {"val": "0"})
        self.assertTrue(filters[2]["descending"])
        self.assertEqual(filters[3]["table"], "Readings")
        self.assertEqual({r["kind"] for r in rows("xlsx_structure")},
                         {"dimension", "pane", "hiddenColumns", "hiddenRow", "mergeCell"})
        self.assertEqual(rows("xlsx_validations")[0]["formula2"], "20")

    def test_excel_bounds(self):
        data = package("xlsx", excel())
        for address in ("A0", "A1:", "D5:A2", "A1:XFD1048576", "XFE1", "A1048577", "A1,A3", "Sheet!B2"):
            with self.subTest(address=address), self.assertRaises(core.Refused):
                read(data, "xlsx_range", sheet="Metrics", range=address)
        with self.assertRaises(core.Refused):
            read(data, "xlsx_structure", sheet="Missing")

    def test_presentation_sequence_notes_and_navigation(self):
        data = package("pptx", slides())
        summary = read(data, "pptx_slides")["items"]
        self.assertEqual([r["title"] for r in summary], ["Deck", "DECK", ""])
        self.assertTrue(summary[1]["hidden"])
        notes = read(data, "pptx_notes", slide=1)["items"]
        self.assertEqual([r["text"] for r in notes], ["First point"])
        self.assertFalse(read(data, "pptx_notes", slide=2)["items"])
        objects = read(data, "pptx_objects", slide=1)["items"]
        self.assertEqual([r["object"] for r in objects], ["2", "4", "8", "9", "7"])
        self.assertEqual((objects[2]["group"], objects[2]["boxEMU"]["width"]), ("4", "450"))
        tables = read(data, "pptx_tables", slide=1)["items"]
        self.assertEqual((tables[0]["text"], tables[0]["columnSpan"], tables[1]["continuation"]), ("One", "2", True))
        links = read(data, "pptx_links", slide=1)["items"]
        self.assertEqual([(r["object"], r["kind"]) for r in links], [("8", "slide"), ("9", "external")])
        self.assertEqual(links[0]["slide"], 2)
        self.assertNotIn("omitted-external-destination", str(links))
        issues = read(data, "pptx_accessibility")["items"]
        self.assertEqual([r["issue"] for r in issues], ["missingAlternativeText", "repeatedTitle", "missingTitle"])
        with self.assertRaises(core.Refused):
            read(data, "pptx_notes", slide=4)

    def test_strict_namespaces_and_optional_parts(self):
        parts = {"word/document.xml": doc("w:document",
                 '<w:body><w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr>'
                 '<w:r><w:t>Body</w:t></w:r></w:p></w:body>').replace(NS["w"], STRICT["w"])}
        data = package("docx", parts)
        self.assertEqual(read(data, "docx_outline")["items"][0]["level"], 1)
        self.assertEqual(read(data, "docx_comments")["items"], [])
        self.assertEqual(read(data, "docx_notes")["items"], [])

    def test_paging_and_long_unicode_text(self):
        label = "Ω🍊" * 1400
        body = "<w:body>" + "".join(f"<w:p><w:r><w:t>{i}{label}</w:t></w:r></w:p>" for i in range(24)) + "</w:body>"
        data = package("docx", {"word/document.xml": doc("w:document", body)}, compression=zipfile.ZIP_STORED)
        first = read(data, "docx_paragraphs", limit=50)
        self.assertLess(len(first["items"]), 24)
        self.assertEqual(first["nextOffset"], len(first["items"]))
        item = first["items"][0]
        rest = read(data, "docx_paragraphs", limit=1, textOffset=item["nextTextOffset"])
        self.assertEqual(item["text"] + rest["items"][0]["text"], "0" + label)
        self.assertEqual(rest["items"][0]["nextTextOffset"], None)
        collected = first["items"]
        offset = first["nextOffset"]
        while offset is not None:
            page = read(data, "docx_paragraphs", offset=offset, limit=6)
            collected.extend(page["items"])
            offset = page["nextOffset"]
        self.assertEqual([i["paragraph"] for i in collected], list(range(1, 25)))

    def test_guarded_read_and_inert_links(self):
        data = package("pptx", slides())
        fields = core._check("pptx_links", {"path": "example.pptx", "slide": 1}, index=INDEX)
        stub = Stub(data)
        with patch("builtins.open", side_effect=AssertionError("filesystem access")), \
                patch("socket.getaddrinfo", side_effect=AssertionError("network access")), \
                patch("subprocess.Popen", side_effect=AssertionError("process launch")):
            self.assertEqual(len(office.call(stub, "pptx_links", fields)["items"]), 2)
        self.assertEqual(len(stub.reads), 1)
        with patch.object(stub, "read_bytes", side_effect=core.Refused("Outside workspace")):
            with self.assertRaisesRegex(core.Refused, "Outside workspace"):
                office.call(stub, "pptx_links", fields)

    def test_reject_duplicate_members_traversal_special_files_and_active_content(self):
        symlink = zipfile.ZipInfo("word/media/fake.png")
        symlink.external_attr = (stat.S_IFLNK | 0o777) << 16
        for path in ("../wrong", "/absolute", "word/../wrong", "word\\other", "WORD/DOCUMENT.xml",
                     "word/media/%2e%2e/hidden", "word/vbaProject.bin", "word/activeX/activeX1.bin", symlink):
            with self.subTest(member=str(path)), self.assertRaises(core.Refused):
                read(package("docx", word(), overrides={path: b"extra"}), "docx_paragraphs")
        with self.assertRaises(core.Refused):
            read(package("docx", word()), "docx_paragraphs", path="wrong.docm")
        with self.assertRaises(core.Refused):
            read(package("xlsx", excel()), "docx_paragraphs")

    def test_no_external_or_cross_family_package_reads(self):
        main = "xl/_rels/workbook.xml.rels"
        for destination in ("../../other.xml", "../../xl/other.xml", "/outside/foo.xml",
                            "//server/name.xml", "file:outside.xml", "..\\outside.xml", "worksheets/external.xml"):
            with self.subTest(target=destination), self.assertRaises(core.Refused):
                rels = links(("k", "worksheet", destination))
                if destination.endswith("external.xml"):
                    rels = links(("k", "worksheet", destination, True))
                data = package("xlsx", excel(), overrides={main: rels})
                read(data, "xlsx_range", sheet="Metrics", range="A1")

    def test_declared_and_actual_archive_limits(self):
        raw = package("docx", word())
        end = raw.rindex(b"PK\x05\x06")
        central = struct.unpack_from("<I", raw, end + 16)[0]
        def changed(at, fmt, *values):
            buf = bytearray(raw)
            struct.pack_into(fmt, buf, at, *values)
            return bytes(buf)
        for data in (
                b"non-zip data", raw[:-4], changed(end + 8, "<HH", 1, 1),
                changed(end + 8, "<HH", 5000, 5000), changed(central + 8, "<H", 1),
                changed(central + 24, "<I", 200 * 1024 * 1024),
                changed(central + 16, "<I", 0),
                package("docx", word(), overrides={"word/media/compressed.bin": b"a" * (2 * 1024 * 1024)}),
        ):
            with self.subTest(size=len(data)), self.assertRaises(core.Refused):
                read(data, "docx_paragraphs")

    def test_declared_entities_depth_and_bad_xml(self):
        entity = '<!DOCTYPE doc [<!ENTITY text "hidden">]>'
        body = doc("w:document", "<w:body><w:p><w:r><w:t>&text;</w:t></w:r></w:p></w:body>")
        for xml in (entity + body, (entity + body).encode("utf-16"),
                    '<!DOCTYPE doc SYSTEM "never-read">' + body,
                    '<w:document></wrong>', doc("w:document", "<w:body>" * 100 + "</w:body>" * 100),
                    doc("w:document", '<w:body bad="' + "z" * 70000 + '"/>')):
            with self.subTest(length=len(xml)), self.assertRaises(core.Refused):
                read(package("docx", {"word/document.xml": xml}), "docx_paragraphs")

    def test_missing_wrong_or_invalid_parts_refuse_without_traces(self):
        for data in (package("docx", {}), package("docx", {"word/document.xml": doc("x:worksheet", "")}),
                     package("docx", word(), overrides={"[Content_Types].xml": "<bad/>"})):
            with self.assertRaises(core.Refused) as failed:
                read(data, "docx_paragraphs")
            self.assertNotIn("word/document.xml", str(failed.exception))
        broken = excel()
        broken["xl/worksheets/sheet3.xml"] = broken["xl/worksheets/sheet3.xml"].replace("<x:v>0", "<x:v>-1", 1)
        with self.assertRaises(core.Refused):
            read(package("xlsx", broken), "xlsx_range", sheet="Metrics", range="A1")


if __name__ == "__main__":
    unittest.main()
