"""Static local Markdown and HTML readers. No browser, script execution or remote requests."""
from __future__ import annotations

from collections import Counter
from html.parser import HTMLParser
from pathlib import PurePosixPath
import posixpath
import re
import unicodedata
from urllib.parse import unquote, urlsplit

from tesolo_core_tools import Refused, _spec, _number, _parts
from tesolo_project_tools import FILE, PAGE, page


def spec(name, description, **options):
    return _spec(name,description,dict(path=FILE,**PAGE,**options),"path")


TABLE = _number(1,1000,1)
TOOLS = (
    spec("markdown_outline","List heading levels, anchors and line ranges in Markdown. Skip fenced examples."),
    spec("markdown_section","Read a Markdown section and its subsections by heading line from markdown_outline.",
         line=_number(1,2**31-1,1)),
    spec("markdown_tasks","Find checked and unchecked task list items with source lines and parent headings.",
         state=dict(type="string",enum=["all","open","done"],default="all")),
    spec("markdown_code_blocks","Find fenced Markdown examples by language and source lines. "
         "Use block to read an example without executing it. Zero lists all matching blocks.",
         language=dict(type="string",default="",maxLength=80),block=_number(0,10000,0)),
    spec("markdown_tables","Read a pipe-delimited Markdown table as rows with column labels. "
         "Table numbers start at 1. Includes the source lines of all tables.",table=TABLE),
    spec("markdown_links","Check local Markdown inline links, reference links, images and same-file heading anchors. "
         "Skip network requests. External addresses omit query strings and credentials."),
    spec("html_outline","List document landmarks and headings in source order with line numbers and IDs."),
    spec("html_metadata","Inspect title, language, description, canonical link, viewport and social preview metadata."),
    spec("html_accessibility","Check static HTML for missing alternative text, labels, landmark and heading issues, "
         "broken ARIA references and duplicate IDs. Does not evaluate scripts or rendered styles."),
    spec("html_links","Inspect static local document links and image, media, script or stylesheet references. "
         "Check same-file anchors and relative targets without making network requests."),
    spec("html_forms","List forms and their associated controls, field types, labels and requirements. No field values."),
    spec("html_tables","Read rows, spans and header cells from a selected HTML table in source order. "
         "Table numbers start at 1. Does not execute page scripts.",table=TABLE),
    spec("css_palette","Count literal hexadecimal CSS colors. Report their lines and custom property definitions."),
    _spec("color_contrast","Compute sRGB contrast for hexadecimal foreground and background colors. "
          "Report WCAG AA and AAA text thresholds. Supports alpha on the foreground.",
          {k:dict(type="string",pattern="#(?:[A-Fa-f0-9]{3,4}|[A-Fa-f0-9]{6}|[A-Fa-f0-9]{8})")
           for k in ("foreground","background")},"foreground","background"),
)


def _clip(text, limit=500):
    return text if len(text)<=limit else text[:limit-1]+"…"


def _normal(text):
    return _clip(" ".join(text.split()))


def _link(raw):
    try:
        url = urlsplit(raw)
        if url.scheme or url.netloc:
            if url.scheme in ("","http","https") and url.hostname:
                return dict(status="external", host=_clip(url.hostname), path=_clip(url.path))
            return dict(status="other scheme",scheme=_clip(url.scheme))
        return dict(target=_clip(unquote(url.path),1024),anchor=_clip(unquote(url.fragment)))
    except (ValueError,UnicodeError):
        return dict(status="invalid address")


def _check_links(core, items, path, anchors, paging, *, base=None):
    # Check only the requested page of links. An unseen directory entry is
    # unknown when a bounded scan stops before reaching it.
    start = paging["offset"]
    visited = {}
    rows = []
    for item in items[start:start+min(25,paging["limit"])]:
        row = dict(item)
        if "status" not in row:
            target = row["target"]
            if base:
                row["status"]="relative to document base"
            elif not target:
                anchor = row.get("anchor")
                row["status"]="current document" if not anchor or anchor in anchors else "missing anchor"
            elif target.startswith("/"):
                row["status"]="site root"
            elif target.endswith("…"):
                row["status"]="long target"
            else:
                rel = posixpath.normpath(posixpath.join(posixpath.dirname(path),target))
                parent = posixpath.dirname(rel) or "."
                try:
                    _parts(rel)
                    if parent not in visited:
                        listing = core._list(parent,limit=2000)
                        visited[parent] = ({r["name"]:r["type"] for r in listing["entries"]},listing["truncated"])
                    entries, partial = visited[parent]
                    row["status"]=entries.get(posixpath.basename(rel),"unknown" if partial else "missing")
                except FileNotFoundError:
                    row["status"]="missing"
                except (OSError,ValueError):
                    row["status"]="not accessible"
        rows.append(row)
    result = page(rows,offset=0,limit=len(rows),path=path)
    result.update(total=len(items), offset=start)
    if start+len(result["items"])<len(items):
        result["nextOffset"]=start+len(result["items"])
    return result


def _slug(text):
    return "".join(c for c in text.lower().strip()
                   if c in "_- " or unicodedata.category(c)[0] in "LMN").replace(" ","-")


def _cells(line):
    return [_normal(c.replace("\\|","|")) for c in re.split(r"(?<!\\)\|",line.strip().strip("|"))]


def _markdown(core, name, path, lines, paging, opts):
    headings, tasks, blocks, tables, links = [], [], [], [], []
    anchors, suffixes, definitions = set(), Counter(), {}
    pending = None
    previous = ""
    reading_table = False
    for n, raw in enumerate(lines,1):
        if len(raw)>32_768:
            raise Refused("A source line is very long. Use file_excerpt to inspect it.")
        line = raw.strip()
        last, previous = previous, ""
        if pending is not None:
            fence = pending["fence"]
            if len(line)>=len(fence) and not line.strip(fence[0]):
                pending.update(endLine=n, closed=True)
                pending = None
            continue
        match = re.match(r"^( {0,3})(\x60{3,}|~{3,})(.*)$",raw)
        if match:
            info = match[3].strip().split(None,1)
            pending=dict(block=len(blocks)+1,line=n,fence=match[2],language=_clip(info[0],80) if info else "",
                         endLine=len(lines)+1,closed=False)
            blocks.append(pending)
            reading_table=False
            continue
        match = re.match(r"^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)",raw)
        if match or (last and re.fullmatch(r"=+|-+",line)):
            if match:
                text = re.sub(r"[ \t]+#+$","",match[2] or "").strip()
                level, first = len(match[1]), n
            else:
                text, level, first = last, (1 if line.startswith("=") else 2), n-1
            stem = _slug(text)
            anchor = stem
            while anchor in anchors:
                suffixes[stem] += 1
                anchor = stem+"-"+str(suffixes[stem])
            anchors.add(anchor)
            headings.append(dict(line=first,level=level,title=_clip(text),anchor=_clip(anchor)))
        else:
            previous = line
        task = re.match(r"^(?:[-*+]|\d+[.)])\s+\[([ xX])\]\s+(.*)$",line)
        if task:
            tasks.append(dict(line=n,done=task[1]!=" ",text=_clip(task[2]),
                              heading=headings[-1]["title"] if headings else ""))
        if name == "markdown_tables":
            if "|" in line and "|" in last and all(re.fullmatch(":?-{3,}:?",part) for part in _cells(line)):
                tables.append(dict(line=n-1,columns=_cells(last),rows=[]))
                reading_table=True
            elif reading_table and "|" in line:
                tables[-1]["rows"].append(dict(line=n,cells=_cells(line)))
            else:
                reading_table=False
        if name == "markdown_links":
            definition = re.match(r"^\[([^\]]+)\]:\s*(?:<([^>]+)>|(\S+))",line)
            if definition:
                definitions[definition[1].casefold()] = _link(definition[2] or definition[3])
                continue
            for m in re.finditer(r"(!?)\[([^\]\[]{0,512})\](?:\((?:<([^>]+)>|([^\s)]*))(?:\s+[^)]*)?\)|\[([^\]]*)\])",line):
                link=dict(line=n,kind="image" if m[1] else "link",label=_clip(m[2]))
                if m[5] is not None:
                    link["reference"]=(m[5] or m[2]).casefold()
                else:
                    link.update(_link(m[3] or m[4] or ""))
                links.append(link)
    stack = []
    for h in headings:
        while stack and stack[-1]["level"] >= h["level"]:
            stack.pop()["endLine"]=h["line"]-1
        stack.append(h)
    for h in stack:
        h["endLine"]=len(lines)
    if name=="markdown_outline":
        return page(headings,path=path,**paging)
    if name=="markdown_tasks":
        state=opts["state"]
        rows=[r for r in tasks if state=="all" or r["done"]==(state=="done")]
        return page(rows,path=path,**paging)
    if name=="markdown_links":
        for link in links:
            if "reference" in link:
                link.update(definitions.get(link.pop("reference"),dict(status="undefined reference")))
        return _check_links(core,links,path,anchors,paging)
    if name=="markdown_tables":
        return _table_rows(path,tables,opts["table"],paging)
    if name=="markdown_code_blocks":
        language = opts["language"].casefold()
        for b in blocks:
            b.pop("fence")
            b["lines"]=b["endLine"]-b["line"]-1
        rows = [b for b in blocks if not language or b["language"].casefold()==language]
        if not opts["block"]:
            return page(rows,path=path,**paging)
        selected = next((b for b in rows if b["block"]==opts["block"]),None)
        if not selected:
            raise Refused("Choose a block number from markdown_code_blocks.")
        return page(lines[selected["line"]:selected["endLine"]-1], **paging, path=path,block=selected)
    h = next((item for item in headings if item["line"]==opts["line"]),None)
    if not h:
        raise Refused("Use a heading line from markdown_outline.")
    return page(lines[h["line"]-1:h["endLine"]], **paging, path=path,heading=h)


def _table_rows(path,tables,index,paging):
    positions=[t["line"] for t in tables[:1000]]
    if not tables:
        return page([],path=path,tableLines=[],**paging)
    if index>len(tables):
        raise Refused(f"Choose a table from 1 to {len(tables)}.")
    table = tables[index-1]
    return page(table["rows"],**paging,path=path,table=index,tableLines=positions,
                tableCount=len(tables),columns=table.get("columns",[]))


HEADINGS = {f"h{i}" for i in range(1,7)}
LANDMARKS = {"header","nav","main","section","aside","footer","article"}
CONTROLS = {"input","button","textarea","select"}
VOID = {"area","base","br","col","embed","hr","img","input","link","meta","param","source","track","wbr"}
CAPTURE = HEADINGS | {"title","label","button","th","td","a"}


class Document(HTMLParser):
    """Inspect source markup without fetching resources or running scripts."""
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.stack = []
        self.captures = []
        self.ids = Counter()
        self.references = []
        self.links = []
        self.tables = []
        self.outline = []
        self.issues = []
        self.forms = []
        self.labels = {}
        self.meta = []
        self.lang = ""
        self.base = False
        self.count = self.hidden = self.form_count = 0

    def _current(self,tag):
        return next((n for n in reversed(self.stack) if n["tag"]==tag),None)

    def handle_data(self,data):
        if self.hidden:
            return
        for node in self.captures:
            if node["tag"]!="label" or not self._current("textarea"):
                if len(node["text"])<512:
                    node["text"] += data[:512-len(node["text"])]

    def _issue(self,node,reason):
        self.issues.append(dict(line=node["line"],tag=node["tag"],reason=reason))

    def handle_starttag(self,tag,attrs):
        self.count += 1
        if self.count>30_000 or len(self.stack)>128:
            raise Refused("This HTML file is very large or deeply nested. Inspect a smaller section.")
        if tag in ("template","script","style"):
            if not self.hidden and tag=="script":
                src=dict(attrs).get("src")
                if src:
                    self.links.append(dict(tag=tag,line=self.getpos()[0],attr="src",**_link(src)))
            self.hidden += 1
            return
        if self.hidden:
            return
        if tag in ("tr","th","td","option","li") and self.stack:
            if tag=="tr" and self.stack[-1]["tag"] in ("th","td"):
                self.handle_endtag(self.stack[-1]["tag"])
            if self.stack and (self.stack[-1]["tag"]==tag or
                               (self.stack[-1]["tag"] in ("th","td") and tag in ("th","td"))):
                self.handle_endtag(self.stack[-1]["tag"])
        a={k:v or "" for k,v in attrs}
        node=dict(tag=tag,line=self.getpos()[0])
        if ("hidden" in a or "inert" in a or a.get("aria-hidden")=="true" or
                (self.stack and self.stack[-1].get("hidden"))):
            node["hidden"]=True
        if tag=="html":
            self.lang = _normal(a.get("lang",""))
        if a.get("id"):
            self.ids[a["id"]]+=1
            node["id"]=_clip(a["id"])
            if self.ids[a["id"]]==2:
                self._issue(node,"Duplicate id")
        if a.get("aria-label"):
            node["label"]=_normal(a["aria-label"])
        for attr in ("aria-labelledby","aria-describedby","aria-controls","aria-owns","for"):
            if a.get(attr):
                self.references.append((node,attr,a[attr].split()))
        if tag in CAPTURE:
            node["text"]=""
            self.captures.append(node)
        if (tag in HEADINGS or tag in LANDMARKS) and not node.get("hidden"):
            self.outline.append(node)
        if tag=="base" and a.get("href"):
            self.base=True
        if tag in ("a","area","img","link","iframe","source","video","audio","track"):
            for key in ("src","href","poster"):
                if key in a:
                    self.links.append(dict(tag=tag,line=node["line"],attr=key,**_link(a[key])))
        if tag=="title":
            self.meta.append(node)
        if tag=="meta":
            prop=(a.get("name") or a.get("property","")).lower()
            if prop in ("description","viewport","robots","theme-color") or prop.startswith(("og:","twitter:")):
                value=a.get("content","")
                self.meta.append({**node,"property":_clip(prop),
                                  "content":_link(value) if "url" in prop or "image" in prop else _normal(value)})
        if tag=="link" and "canonical" in a.get("rel","").casefold().split():
            self.meta.append({**node,"canonical":_link(a.get("href",""))})
        if tag=="img" and "alt" not in a and a.get("role") not in ("none","presentation") and not node.get("hidden"):
            self._issue(node,"Image has no alt attribute")
        if tag=="iframe" and not (a.get("title") or node.get("label") or a.get("aria-labelledby") or node.get("hidden")):
            self._issue(node,"Frame has no title")
        if tag=="label" and a.get("for"):
            self.labels[a["for"]]=node
        if tag=="form":
            self.form_count+=1
            node.update(form=self.form_count,
                        method=_clip(a.get("method","get").lower(),32))
            self.forms.append((node,None))
        if tag in CONTROLS and a.get("type","").lower()!="hidden":
            parent=self._current("form")
            form=a.get("form") or (parent["form"] if parent else None)
            kind=a.get("type","text" if tag=="input" else tag).lower()
            node.update(form=_clip(form) if isinstance(form,str) else form, type=_clip(kind,32),
                        required="required" in a or a.get("aria-required")=="true")
            if a.get("aria-labelledby"):
                node["labelledBy"]=_normal(a["aria-labelledby"])
            if a.get("name"):
                node["name"]=_clip(a["name"])
            self.forms.append((node,self._current("label")))
        table=self._current("table")
        if tag=="table":
            node["rows"]=[]
            self.tables.append(node)
        elif tag=="tr" and table:
            node["cells"]=[]
            table["rows"].append(node)
        elif tag in ("th","td") and table and table["rows"]:
            for key in ("colspan","rowspan"):
                if a.get(key):
                    node[key]=_clip(a[key],10)
            table["rows"][-1]["cells"].append(node)
        if tag not in VOID:
            self.stack.append(node)

    def handle_endtag(self,tag):
        if tag in ("template","style","script"):
            self.hidden=max(0,self.hidden-1)
        elif not self.hidden and tag not in VOID:
            for idx in reversed(range(len(self.stack))):
                if self.stack[idx]["tag"] == tag:
                    while len(self.stack)>idx:
                        row=self.stack.pop()
                        if row["tag"] in CAPTURE:
                            row["text"]=_normal(row["text"])
                            self.captures.pop()
                    return

    def review(self):
        top=dict(tag="html",line=1)
        if not self.lang:
            self._issue(top,"Page language is missing")
        if not any(r["tag"]=="title" and r["text"] for r in self.meta):
            self._issue(top,"Page title is missing")
        if sum(r["tag"]=="main" for r in self.outline)!=1:
            self._issue(top,"Expected one main landmark")
        rank=0
        for row in self.outline:
            if row["tag"] in HEADINGS:
                level=int(row["tag"][1])
                if level>rank+1:
                    self._issue(row,"Skipped heading level")
                rank=level
                if not (row["text"] or row.get("label")):
                    self._issue(row,"Heading has no text")
        for row,key,ids in self.references:
            if any(i not in self.ids for i in ids):
                self._issue(row,"Unresolved "+key+" reference")
        for row,nested in self.forms:
            if row["tag"]=="form" or row.get("hidden"):
                continue
            label=self.labels.get(row.get("id")) or nested
            if label and not row.get("label"):
                row["label"]=_normal(label["text"])
            if not (row.get("label") or row.get("labelledBy") or row.get("text")
                    or (row["tag"]=="input" and row["type"] in ("submit","reset","button"))):
                self._issue(row,"Check the accessible name of this control")
        self.issues.sort(key=lambda row:row["line"])


def _html(core,name,path,source,paging,opts):
    doc=Document()
    doc.feed(source)
    doc.close()
    doc.review()
    if name=="html_links":
        return _check_links(core, doc.links, path, set(doc.ids), paging, base=doc.base)
    if name=="html_tables":
        return _table_rows(path,doc.tables,opts["table"],paging)
    rows={"html_outline":doc.outline, "html_metadata":doc.meta,
          "html_forms":[r for r,_ in doc.forms],"html_accessibility":doc.issues}[name]
    return page(rows,path=path,language=doc.lang,**paging)


def _hex(value):
    body=value[1:].lower()
    if len(body) in (3,4):
        body="".join(c+c for c in body)
    return "#"+body.removesuffix("ff") if len(body)==8 else "#"+body


def _contrast(foreground,background):
    def channels(text):
        return [x/255 for x in bytes.fromhex(_hex(text)[1:])]
    def luminance(rgb):
        linear=[v/12.92 if v<=0.04045 else ((v+0.055)/1.055)**2.4 for v in rgb]
        return sum(k*v for k,v in zip((0.2126,0.7152,0.0722),linear))
    fg,bg=channels(foreground),channels(background)
    if len(bg)!=3:
        raise Refused("Supply an opaque background color.")
    if len(fg)==4:
        fg=[fg[3]*a + (1-fg[3])*b for a,b in zip(fg[:3],bg)]
    dark,light=sorted((luminance(fg),luminance(bg)))
    ratio=(light+0.05)/(dark+0.05)
    return dict(foreground=foreground,background=background,ratio=round(ratio,6),
                normalText=dict(AA=ratio>=4.5, AAA=ratio>=7),largeText=dict(AA=ratio>=3, AAA=ratio>=4.5))


def _palette(path,source,paging):
    # Include only declaration values. IDs in selectors and colors in quoted
    # strings or comments must not add fictitious entries to the palette.
    colors={}
    prop=None
    begin=0
    line=1
    tokens=re.compile(r'''/\*[\s\S]*?(?:\*/|\Z)|"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|url\([^)]*\)?|#[a-f0-9]{3,8}(?![\w-])|[{};:\n]''',re.I)
    for m in tokens.finditer(source):
        token=m[0]
        if token in ("{","}",";"):
            begin=m.end()
            prop=None
        elif token==":" and prop is None:
            prop=source[begin:m.start()].strip().splitlines()
            prop=_clip(prop[-1],100) if prop else ""
        elif token.startswith("#") and len(token) in (4,5,7,9) and prop:
            color=_hex(token)
            item=colors.setdefault(color,dict(color=color,count=0,lines=[],variables=[]))
            item["count"]+=1
            if len(item["lines"])<20 and line not in item["lines"]:
                item["lines"].append(line)
            if prop.startswith("--") and len(item["variables"])<10 and prop not in item["variables"]:
                item["variables"].append(prop)
        line+=token.count("\n")
    return page(sorted(colors.values(),key=lambda r:(-r["count"],r["color"])),path=path,**paging)


def call(core,name,args):
    if name=="color_contrast":
        return _contrast(**args)
    opts=dict(args)
    path=opts.pop("path")
    paging={key:opts.pop(key) for key in PAGE}
    data=core._read_file(path)
    source=data["content"]
    if name.startswith("markdown_"):
        lines=source.splitlines()
        if len(lines)>80_000:
            raise Refused("Use file_excerpt to inspect a document with this many lines.")
        result=_markdown(core,name,path,lines,paging,opts)
    elif name.startswith("html_"):
        result=_html(core,name,path,source,paging,opts)
    else:
        result=_palette(path,source,paging)
    result["sha256"]=data["sha256"]
    return result
