"""Choose TESolo, an integrated TEHarness workspace, or a standalone API."""

import base64
from concurrent.futures import ThreadPoolExecutor, Future
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from types import SimpleNamespace

if __package__:
    from . import tegpu_nebius as cloud
else:
    import tegpu_nebius as cloud

VENDORS = {"codex": "Codex", "grok": "Grok", "gemini": "Gemini", "claude": "Claude"}
OPTIONS = (
    ("1", "solo", "tools", "GPU Rentals", "ToolsEnabled GPU Rentals · Vendors: Nebius, Vast.ai"),
    ("2", "solo", "colab", "Your GPUs", "Local GPUs, desktop or Colab slots"),
    *((str(i), "solo", key, name, "Use the installed CLI") for i, (key, name) in enumerate(VENDORS.items(), 3)),
    ("7", "harness", "slots", "Open TEHarness", "Terminal UI + Desktop/Web GUI · leads & shared tools"),
    ("8", "harness", "tools", "GPU Rentals", "ToolsEnabled GPU Rentals for TEHarness · Nebius, Vast.ai"),
    ("9", "api", "tools", "Private API", "Rent a GPU from Nebius or Vast.ai for your own client"),
)
TITLES = {
    "solo": ("TESolo", "Single-agent Terminal UI"),
    "harness": ("TEHarness", "Multi-lead TUI + Desktop/Web GUI"),
    "api": ("API", "Private endpoint"),
}
PROGRAM = Path(__file__).resolve().with_name("te-instance-manager")
PREVIEW_HINT = "Browse live prices and save a setup"


def binary(name):
    local = Path.home() / ".local/bin" / name
    if local.is_file() and os.access(local, os.X_OK):
        return str(local)
    found = shutil.which(name)
    if found:
        return found
    if name == "tesolo":
        bundled = PROGRAM.with_name(name)
        if bundled.is_file() and os.access(bundled, os.X_OK):
            return str(bundled)
    return None


def _is_picker_exe(exe) -> bool:
    return bool(exe) and Path(exe).name in ("im_picker.py", "tesolo-instance-manager")


def native_manager():
    """Return the unified Agent Launcher picker path (bundled sibling im_picker.py first)."""
    if os.environ.get("TEGPU_NATIVE_DISPATCH") == "1":
        return None
    explicit = os.environ.get("TEGPU_PICKER_BIN", "").strip()
    if explicit:
        ep = Path(explicit).expanduser()
        if ep.is_file():
            return str(ep)
    sibling = Path(__file__).resolve().with_name("im_picker.py")
    if sibling.is_file():
        return str(sibling)
    for folder in (Path.home() / ".local/bin",):
        for candidate in ("te-colab-manager", "instance-manager"):
            path = folder / candidate
            try:
                if not path.is_file() or not os.access(path, os.X_OK) or path.resolve() == PROGRAM.resolve():
                    continue
                head = path.read_bytes()[:4096]
            except OSError:
                continue
            if b"TEGPU-NATIVE-COLAB-BACKEND" in head or b"im_picker.py" in head or b"tesolo-instance-manager" in head:
                return str(path)
    direct_picker = Path.home() / ".local/share/tesolo/bin/tesolo-instance-manager"
    try:
        if direct_picker.is_file() and os.access(direct_picker, os.X_OK):
            return str(direct_picker)
    except OSError:
        pass
    return None


def _exec_or_run(argv, env):
    """Cross-platform process handoff: uses subprocess on Windows and for .py/.mjs scripts."""
    cmd = list(argv)
    if cmd and str(cmd[0]).endswith(".py"):
        cmd = [sys.executable, "-EsB", *cmd]
    elif cmd and str(cmd[0]).endswith(".mjs"):
        node = shutil.which("node") or "node"
        cmd = [node, *cmd]
    if os.name == "nt":
        rc = subprocess.call(cmd, env=env)
        raise SystemExit(rc)
    getattr(os, "execve")(cmd[0], cmd, env)



def _has_rental_vendor():
    if binary("nebius"):
        return True
    try:
        return bool(cloud.vast_enabled() and cloud._vast_module().configured())
    except Exception:
        return False


def available():
    solo = binary("tesolo")
    client = binary("teharness")
    has_vendor = _has_rental_vendor()
    statuses = {}
    for number, app, source, _, _ in OPTIONS:
        missing = ""
        if app == "solo" and not solo:
            missing = "Install TESolo"
        elif app == "harness" and not client:
            missing = "Install TEHarness"
        elif source in VENDORS:
            names = ("agy", "gemini") if source == "gemini" else (source,)
            if not any(binary(name) for name in names):
                missing = "Install " + VENDORS[source]
        elif source == "colab" and not native_manager():
            missing = "Install the Colab client"
        elif source == "tools" and not has_vendor:
            missing = "Install the Nebius CLI or Vast key"
        statuses[number] = missing
    return statuses


def menu_options(mode):
    """Missing clients block renting, but never block the public picker."""
    status = available()
    rows = []
    for number, app, source, name, hint in OPTIONS:
        if mode == "solo" and app != mode:
            continue
        if source == "tools" and status[number]:
            status[number] = ""
            hint = PREVIEW_HINT
        rows.append((number, app, source, name, hint))
    return rows, status


def frame(d, rows, nav, cursor, status, notice, home):
    cols, height = d.size()
    ui = d.Surface(max(12, min(108, cols - 2)), d.preference(home))
    ui.nav = nav
    p, room = ui.paint, ui.room
    active = rows[cursor]
    count = len({row[1] for row in rows})
    compact = height < len(rows) + count + 4
    if room >= 48:
        title_styled = p("◈ ", "teal", True) + p("ToolsEnabled", "ink", True) + p("   /   ", "dim") + p("Agent Launcher", "ink", True)
    elif room >= 16:
        title_styled = p("Agent Launcher", "ink", True)
    else:
        title_styled = p("TE", "ink", True)
    theme = ui.theme_label()
    ready_n = sum(1 for r in rows if not status[r[0]])
    right_hdr = p(theme, "blue", True)
    if room >= 68:
        q_glyph = ui.quorum(ready_n, len(rows), tone="good", shade="raised") if hasattr(ui, "quorum") else ""
        right_hdr = q_glyph + p(f" {ready_n}/{len(rows)} ready   ·   ", "dim") + p(theme, "blue", True)
    ui.pair(title_styled, right_hdr, "raised")
    ui.links((theme, "d"))
    if compact:
        ui.pair(p(TITLES[active[1]][0], "teal", True), p(f"{cursor+1}/{len(rows)}", "dim"), "raised")
    else:
        ui.rule("raised")
    # Wide dual-surface showcase banner highlighting both Terminal UI and Desktop/Web GUI (#52)
    if not compact and room >= 72 and height >= 26 and len({row[1] for row in rows}) > 1:
        half_w = (room - 2) // 2
        right_w = room - 2 - half_w
        solo_on = active[1] == "solo"
        harn_on = active[1] == "harness"
        s_bg = "focus" if solo_on else "raised"
        h_bg = "focus" if harn_on else "raised"
        s_bar = ui.fg["teal"] + "\033[1m┃\033[22m " if solo_on else ui.xfg["edge"] + "│ "
        h_bar = ui.fg["purple"] + "\033[1m┃\033[22m " if harn_on else ui.xfg["edge"] + "│ "
        s_top = ui.bg[s_bg] + s_bar + p("◈ TESolo", "teal", True) + p("  ·  Terminal UI", "ink" if solo_on else "dim", solo_on)
        h_top = ui.bg[h_bg] + h_bar + p("◆ TEHarness", "purple", True) + p("  ·  TUI + Desktop/Web GUI", "ink" if harn_on else "dim", harn_on)
        s_sub = ui.bg[s_bg] + s_bar + p(d.fit("Single-agent focus · Local & Cloud GPU · /jlens", half_w - 3).rstrip(), "body" if solo_on else "dim")
        h_sub = ui.bg[h_bg] + h_bar + p(d.fit("Multi-lead swarms · Diffs · Desktop/Web + TUI", right_w - 3).rstrip(), "body" if harn_on else "dim")
        def _pad_cell(styled, target_w, shade_k):
            rem = max(0, target_w - d.cells(styled))
            return styled + ui.bg[shade_k] + (" " * rem)
        div = ui.bg["base"] + "  "
        ui.row(_pad_cell(s_top, half_w, s_bg) + div + _pad_cell(h_top, right_w, h_bg), "base")
        ui.bind("focus:1", 0, half_w)
        ui.bind("focus:7", half_w + 2, right_w)
        ui.row(_pad_cell(s_sub, half_w, s_bg) + div + _pad_cell(h_sub, right_w, h_bg), "base")
        ui.bind("focus:1", 0, half_w)
        ui.bind("focus:7", half_w + 2, right_w)
        ui.gap()
    group = None
    spacious = height >= len(rows) + count * 2 + 7 and room >= 40
    source_tone = {
        "tools": "teal", "colab": "blue", "codex": "good",
        "grok": "warn", "gemini": "blue", "claude": "pink", "slots": "purple",
    }
    group_meta = {
        "solo": ("◈ ", "teal"),
        "harness": ("◆ ", "purple"),
        "api": ("⚡ ", "blue"),
    }
    for i, (number, app, source, name, hint) in enumerate(rows):
        if not compact and group != app:
            if group and spacious:
                ui.gap()
            group = app
            heading, subtitle = TITLES[app]
            g_icon, g_tone = group_meta.get(app, ("", "teal"))
            g_left = p((g_icon if room >= 36 else "") + heading, g_tone, True)
            ui.pair(g_left, p(subtitle, "dim"), "raised")
            ui.bind("focus:" + number)
        selected = i == cursor
        row_shade = "focus" if selected else "panel"
        accent = source_tone.get(source, "blue")
        prefix_lead = "› " if selected else "  "
        if hasattr(ui, "keycap") and room >= 28:
            prefix = ui.keycap(prefix_lead + number, active=selected, back=row_shade, tone=accent if selected else "blue") + ui.bg[row_shade] + "  "
        else:
            prefix = p(prefix_lead + number + "  ", "blue", True)
        if room < 24:
            name = {"Your GPUs": "GPUs", "GPU Rentals": "Rentals", "Colab or desktop":"Colab",
                    "Open TEHarness":"TEHarness", "Managed GPU":"Managed", "Private API":"API"}.get(name, name)
        dot = ""
        if room >= 46:
            dot = p("● ", "warn" if status[number] else accent, selected)
        left = prefix + dot + p(d.fit(name, max(1, room - 5 - (2 if dot else 0))).rstrip(), "ink" if selected else "body", selected)
        if status[number]:
            detail_txt = status[number]
            right = (ui.pill(detail_txt, "warn", fill="pill_warn", back=row_shade, bold=False, pad=False)
                     if hasattr(ui, "pill") and room >= 58 else p(detail_txt, "warn"))
        elif source in VENDORS:
            right = (ui.pill("● Installed", "good", fill="pill_good", back=row_shade, bold=True, pad=False)
                     if hasattr(ui, "pill") and room >= 52 else p("Installed", "good"))
        else:
            shown_hint = hint
            if d.cells(left) + d.cells(shown_hint) + 2 > room and app == "harness" and source == "slots":
                shown_hint = "TUI + Desktop/Web GUI · leads & tools"
            right = p(shown_hint, "body" if selected else "dim")
        ui.pair(left, right, row_shade, accent if selected else None)
        ui.bind("choose:" + number, anchor=selected)
    number, app, source, name, hint = rows[cursor]
    if spacious:
        ui.rule()
    message = notice or status[number] or hint
    if not notice and not status[number]:
        if source == "tools":
            if hint == PREVIEW_HINT:
                message = "No sign-in needed. Connect Nebius CLI or Vast.ai API key when ready to rent."
            else:
                message = "P  Public preview   ·   Enter for ToolsEnabled GPU Rentals (Vendors: Nebius, Vast.ai)"
        if room < 26:
            message = "D  Theme   Esc  Quit" if room >= 20 else "D Theme · Q"
    if not notice and not status[number] and message.startswith("P  Public preview") and hasattr(ui, "styled_shortcuts"):
        ui.row(ui.styled_shortcuts(message, back="panel", base_tone="body"), "panel")
    else:
        ui.notice(message, "warn" if notice or status[number] else "body", 1)
    ui.links(("D  Theme","d"), ("D Theme","d"), ("Esc  Quit","ESC"), ("P  Public preview","p"))
    ui.footer("Enter  Open" if room >= 29 else "Enter", [
        "↑↓  Move    1–9  Open    D  Theme    Esc  Quit" if len(rows) == len(OPTIONS)
        else "↑↓  Move    D  Theme    Esc  Quit",
        "↑↓  Move    D  Theme    Esc  Quit", "D  Theme    Esc  Quit", "Esc  Quit", "↑↓",
    ])
    ui.links(("D  Theme", "d"))
    return ui.frame(cols, height)


def choose(rows, status):
    if not sys.stdin.isatty() or not sys.stdout.isatty():
        raise ValueError("Open instance-manager in a terminal or run instance-manager launch --json.")
    ui = cloud.menu_design()
    lookup = {item[0]: item for item in rows}
    if not ui:
        print("  ToolsEnabled / Agent Launcher")
        for number, app, _, name, hint in rows:
            print(f"  {number}  {TITLES[app][0]} · {name}   {status[number] or hint}")
        while True:
            key = input("  Choose a number, P for public prices or Q to exit  › ").strip().lower()
            if key in ("q", ""):
                return
            if key == "p":
                return ("1", "solo", "preview", "ToolsEnabled", PREVIEW_HINT)
            if key in lookup:
                if not status[key]:
                    return lookup[key]
                print("  " + status[key])
    try:
        import termios
        import tty
    except ImportError:
        termios = tty = None

    fd = sys.stdin.fileno()
    original = termios.tcgetattr(fd)
    home = cloud.picker_home()
    cursor, nav, last, notice = 0, {}, None, ""
    try:
        tty.setraw(fd)
        print("\033[?1049h\033[?25l" + ui.MOUSE_ON, end="", flush=True)
        painter = ui.FramePainter() if hasattr(ui, "FramePainter") else None
        while True:
            state = (cursor, notice)
            display_dirty = ui.display_changed(nav, home)
            if display_dirty or last != state:
                view = frame(ui, rows, nav, cursor, status, notice, home)
                if tuple(ui.size()) != nav["_size"]:
                    last = None
                    continue
                if painter is not None:
                    painter.write(view, size=nav.get("_size"), force_full=display_dirty)
                else:
                    print("\033[?2026h" + view + "\033[?2026l", end="", flush=True)
                last = state
            key = ui.read_key(fd, .1)
            if not key:
                continue
            key = ui.pointer(key, nav)
            if key in ("CTRL_C", "ESC", "EOF", "q", "Q"):
                return
            notice = ""
            if key in ui.MOVES:
                cursor = ui.move(cursor, len(rows), key)
            elif key.startswith("focus:") and key[6:] in lookup:
                cursor = rows.index(lookup[key[6:]])
            elif key.lower() == "p" and rows[cursor][2] == "tools":
                return (*rows[cursor][:2], "preview", *rows[cursor][3:])
            elif key.lower() == "d":
                try:
                    ui.save(home, ui.MODES[(ui.MODES.index(ui.preference(home)) + 1) % len(ui.MODES)])
                except OSError:
                    notice = "Could not save the theme."
            else:
                key = key.removeprefix("choose:")
                number = {"ENTER": rows[cursor][0], "h": "7", "s": "1", "c": "2"}.get(
                    key if key == "ENTER" else key.lower(), key
                )
                if number in lookup:
                    cursor = rows.index(lookup[number])
                    if not status[number]:
                        return rows[cursor]
                    notice = status[number] + " to use this option."
    finally:
        termios.tcsetattr(fd, termios.TCSADRAIN, original)
        print(ui.MOUSE_OFF + "\033[?25h\033[?1049l", end="", flush=True)


def _amount(value):
    # Must also be displayable as an estimate for any accepted duration.
    return type(value) in (float, int) and 0 < value < sys.float_info.max / (2**53)


def _reading(read):
    return read is None or (not read.cancelled and time.monotonic() < read.deadline)


def public_rows(read=None, *, selected=None):
    """ToolsEnabled's public Nebius prices plus Vast Secure Cloud offers read directly from Vast."""
    if selected and str(selected[0] if isinstance(selected, tuple) else "").startswith("vast:"):
        return cloud.live_rows(selected[0], None, read)
    if not cloud.vast_enabled():
        return _nebius_public_rows(read, selected=selected)
    pool = ThreadPoolExecutor(max_workers=1)
    vast = pool.submit(cloud.vast_rows, read)
    try:
        try:
            rows = _nebius_public_rows(read, selected=selected)
        except ValueError:
            if read is not None and read.cancelled:
                raise
            extra = cloud._vast_result(vast, read)
            if not extra:
                raise
            return cloud.with_vast(cloud.Offers(), extra)
        return cloud.with_vast(rows, cloud._vast_result(vast, read))
    finally:
        pool.shutdown(wait=False, cancel_futures=True)


def _nebius_public_rows(read=None, *, selected=None):
    if read is None:
        return _public_snapshot()
    # DNS and TLS may block independently of the request timeout. Keep Esc
    # responsive while the read-only connection drains on its own thread.
    result = Future()

    def fetch():
        try:
            if not _reading(read):
                return
            try:
                rows = _public_snapshot(retry=True, read=read)
            except (TimeoutError, ConnectionError):
                pass
            else:
                if not _reading(read):
                    return
                # A stream already ended with the latest whole snapshot, even
                # when some hosts could not be priced. Poll only older JSON feeds.
                if getattr(rows, "streamed", False) or not rows.partial or (selected and any(
                        r.identity == selected and (r.vram < 141 or r.rate160) for r in rows)):
                    result.set_result(rows)
                    return
                if read.progress:
                    read.progress(cloud.Offers(rows))
                if read.stop.wait(1.25):
                    return
            if _reading(read):
                result.set_result(_public_snapshot(read=read))
        except Exception as exc:
            result.set_exception(exc)

    threading.Thread(target=fetch, daemon=True).start()
    while _reading(read):
        if result.done():
            return result.result()
        read.stop.wait(0.04)
    raise ValueError("The price check ended. Refresh for a new estimate.")


_STREAM = "application/x-ndjson"
_FRAME_LIMIT = 512 * 1024


def _unique_fields(pairs):
    row = dict(pairs)
    if len(row) != len(pairs):
        raise ValueError
    return row


def _invalid_number(_):
    raise ValueError


def _public_offers(data):
    """Deduplicate only within this snapshot. Prices and disks belong to the same host."""
    rows = cloud.Offers()
    rows.partial = data.get("partial", False)
    hosts = {}
    for item in data["items"]:
        if (not isinstance(item, dict)
                or not isinstance(item.get("name"), str)
                or not re.fullmatch(r"[A-Za-z0-9 .+()_-]{1,55}", item["name"])
                or not isinstance(item.get("region"), str)
                or not re.fullmatch(r"[a-z]{2}-[a-z]+[0-9]+", item["region"])
                or any(type(item.get(k)) is not int or not 0 < item[k] <= 2**53 - 1
                       for k in ("available", "vram", "vcpu", "ram"))
                or not _amount(item.get("rate"))):
            rows.partial = True
            continue
        label, region, vram = item["name"], item["region"], item["vram"]
        tier = item.get("tier", "on_demand")
        if tier not in ("on_demand", "preemptible"):
            rows.partial = True
            continue
        preset = f"1gpu-{item['vcpu']}vcpu-{item['ram']}gb"
        large = item.get("rate160")
        raw_disk_rates = item.get("disk_rates")
        extra_rates = ()
        if isinstance(raw_disk_rates, dict) and vram >= 80:
            allowed_disks = (
                (224, 288, 352, 448) if vram >= 270
                else (224, 288, 352) if vram >= 180
                else (288, 352)
            )
            extra_rates = tuple(
                (gib, raw_disk_rates[str(gib)])
                for gib in allowed_disks
                if str(gib) in raw_disk_rates and _amount(raw_disk_rates[str(gib)])
            )
        od_rate = item.get("on_demand_rate", 0)
        avg_30d = item.get("avg_30d", 0)
        p95_30d = item.get("p95_30d", 0)
        evict_raw = item.get("evict_30d_pct", -1.0)
        evict_pct = (
            float(evict_raw)
            if type(evict_raw) in (int, float) and 0 <= evict_raw <= 100
            else -1.0
        )
        flat_spot = item.get("flat_spot") is True
        # Public identities contain neither a private project ID nor an allocation target.
        offer = cloud.Offer(
            label, f"{region}/{label}/{vram}", preset, vram,
            item["rate"], region, item["available"],
            rate160=large if vram >= 141 and _amount(large) else 0,
            tier=tier,
            on_demand_price=od_rate if _amount(od_rate) else 0,
            avg_30d=avg_30d if _amount(avg_30d) else 0,
            p95_30d=p95_30d if _amount(p95_30d) else 0,
            evict_30d_pct=evict_pct,
            flat_spot=flat_spot,
            extra_rates=extra_rates,
        )
        previous = hosts.get(offer.identity)
        if (not previous or offer.total < previous.total
                or (offer.total == previous.total and (offer.rate160 and not previous.rate160
                    or len(offer.extra_rates) > len(previous.extra_rates)))):
            hosts[offer.identity] = offer
    rows.extend(hosts.values())
    return rows


def _public_frames(response, started, stream, read):
    # The origin can spend 17 seconds finding the first GPU, then streams
    # changes at most five times per second for up to five seconds.
    received, wall = time.monotonic(), time.time()
    try:
        server = parsedate_to_datetime(response.getheader("Date", ""))
    except (TypeError, ValueError, OverflowError):
        server = None
    if server is not None and server.tzinfo is not None:
        cache_age = response.getheader("Age", "0") or "0"
        if not re.fullmatch(r"[0-9]{1,10}", cache_age):
            raise ValueError
        origin = server.timestamp()
    else:
        origin = None
    previous_stamp = previous_rows = published = None
    fields = {"items", "checked", "ttl", "partial", "source"}
    if stream:
        fields.add("loading")
    budget = 4 * 1024 * 1024
    for _ in range(32):
        if not _reading(read):
            raise ValueError
        raw = response.readline(_FRAME_LIMIT + 1) if stream else response.read(_FRAME_LIMIT + 1)
        budget -= len(raw)
        if (not raw or len(raw) > _FRAME_LIMIT or budget < 0 or (stream and not raw.endswith(b"\n"))
                or not _reading(read)):
            raise ValueError
        data = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_fields, parse_constant=_invalid_number)
        if (not isinstance(data, dict) or data.keys() - fields
                or data.get("source", "live") != "live" or type(data.get("partial", False)) is not bool
                or not isinstance(data["items"], list) or not 1 <= len(data["items"]) <= 300
                or not isinstance(data["checked"], str)
                or not _amount(data["ttl"]) or data["ttl"] > cloud.REFRESH_SECONDS):
            raise ValueError
        loading = data.get("loading", False)
        if stream and (type(data["loading"]) is not bool or type(data["partial"]) is not bool
                       or (loading and not data["partial"])):
            raise ValueError
        stamp = datetime.fromisoformat(data["checked"].replace("Z", "+00:00"))
        if stamp.tzinfo is None or (previous_stamp and stamp < previous_stamp):
            raise ValueError
        rows = _public_offers(data)
        rows.streamed = stream
        rows.checked = stamp.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        rows.observed = stamp.timestamp()
        now = time.monotonic()
        if origin is not None:
            # Date belongs to the headers. Later frames can legitimately have
            # been checked after that time. Translate to the local clock once.
            elapsed = now - received
            age = origin + elapsed - stamp.timestamp()
            if age <= -1:  # HTTP Date rounds down to whole seconds.
                raise ValueError
            rows.observed = wall + elapsed - max(0.0, age) - int(cache_age)
        # The stream recomputes TTL after waiting for hosts. Count first-frame
        # transfer time and never let another frame renew the same quote.
        issued = (now if previous_stamp else received) if stream else started
        rows.expires = issued + data["ttl"]
        if stamp == previous_stamp:
            rows.expires = min(rows.expires, previous_rows.expires)
            rows.observed = min(rows.observed, previous_rows.observed)
        previous_stamp, previous_rows = stamp, rows
        if not loading:
            if not rows or (stream and response.read(1)) or not _reading(read):
                raise ValueError
            return rows
        if not cloud.price_time_left(rows.expires, rows.observed):
            raise ValueError
        if rows and read and read.progress and _reading(read):
            update = (stamp, tuple(rows))
            if update != published:
                read.progress(cloud.Offers(rows))
                published = update
    raise ValueError


def _public_snapshot(*, retry=False, read=None):
    """The public feed has no profile, project, credential or arbitrary URL."""
    started = time.monotonic()
    conn = None
    stream = False
    try:
        conn = http.client.HTTPSConnection("toolsenabled.ai", timeout=24)
        conn.request("GET", "/quotes/nebius", headers={
            "Accept": _STREAM + ", application/json", "Cache-Control": "no-cache",
            "User-Agent": "ToolsEnabled Agent Launcher",
        })
        response = conn.getresponse()
        mime = response.getheader("Content-Type", "").split(";")[0].strip().lower()
        if response.status != 200 or mime not in ("application/json", _STREAM):
            raise ValueError
        stream = mime == _STREAM
        rows = _public_frames(response, started, stream, read)
    except (OSError, http.client.HTTPException, KeyError, TypeError, ValueError, OverflowError, RecursionError) as exc:
        if retry and not stream and isinstance(exc, (TimeoutError, ConnectionError)):
            raise
        raise ValueError("ToolsEnabled public prices are unavailable. Try again shortly.") from None
    finally:
        if conn:
            conn.close()

    if not cloud.price_time_left(rows.expires, rows.observed):
        raise ValueError("The public price check expired. Refresh for a new price.")
    return rows


class PublicDesign:
    """Use the same keyboard, pointer and model pickers as the project flow."""
    def __init__(self, design):
        self.design = design

    def __getattr__(self, name):
        return getattr(self.design, name)

    def Menu(self, cols, height, mode, title, command):
        both = cloud.vast_enabled()
        if both:
            name = "ToolsEnabled GPU Rentals" if cols >= 32 else "GPU Rentals"
        else:
            name = "ToolsEnabled · Nebius" if cols >= 40 else "Nebius · Preview"
        badge = {"Model": "Model preview", "Setup": "Setup preview", "Settings": "Settings"}.get(command, "Public preview")
        return self.design.Menu(cols, height, mode, name, badge)


def plain_prices(interactive):
    while True:
        print("\n  ToolsEnabled public preview · USD/h · No sign-in or reservation")
        try:
            rows = public_rows()
        except ValueError as exc:
            if not interactive:
                raise
            print(" ", exc)
            if input("  R to retry or Enter to leave  › ").strip().lower() == "r":
                continue
            return
        cloud.show_offers(rows, rows.checked)
        if not interactive:
            return
        key = input("  Choose a GPU, R to refresh or Q to leave  › ").strip().lower()
        if key in ("q", ""):
            return
        if key == "r":
            continue
        if not cloud.price_time_left(rows.expires, rows.observed):
            print("  Prices expired. Choose again after the refresh.")
        elif key.isascii() and key.isdecimal() and len(key) <= 6 and 1 <= int(key) <= len(rows):
            return rows[int(key) - 1]
        else:
            print("  Choose a number from the list.")


def save_setup(plan, app, checked):
    """Use the website's data-only format. Never write a runnable launcher."""
    folder = Path.home() / ".local/state/tegpu/setups"
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = folder / f"{app}-{secrets.token_hex(6)}.txt"
    if not str(path).isprintable():
        raise ValueError("Choose a home folder with a printable name to save this setup.")
    payload = base64.b64encode(json.dumps(plan, allow_nan=False).encode()).decode("ascii")
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="ascii") as out:
        out.write(f"# ToolsEnabled public estimate at {checked} | open {app}\n")
        out.write(f'SETUP_B64 = "{payload}"\n')
    return path


def next_steps(app, path):
    print("\n  Setup saved locally. No GPU reserved.")
    if app == "harness" and not binary("teharness"):
        print("  Install TEHarness for this slot, or change --open to api.")
    if app == "solo" and not binary("tesolo"):
        print("  Install TESolo for chat, or change --open to api.")
    print("  Install the Nebius CLI and OpenSSH client if needed, then sign in to your project.")
    print("    instance-manager nebius --connect")
    print("  When ready, check availability and your project's current price.")
    print("    " + shlex.join(["instance-manager", "rent", "--setup", str(path), "--open", app]))
    print("  Starting a billable GPU requires typing RENT at that review.")


def preview(app):
    if __package__:
        from . import tegpu_picker as picker
    else:
        import tegpu_picker as picker
    rental = picker.rental
    if not (sys.stdin.isatty() and sys.stdout.isatty()):
        plain_prices(False)
        print("  Open instance-manager launch --preview in a terminal to choose a model and save.")
        return 0
    args = SimpleNamespace(open=app, minutes=60, model=None, model_file=None)
    design = cloud.menu_design()
    ui = PublicDesign(design) if design else None
    selected = None
    preselected = None
    while True:
        setup_info = picker.setup_descriptor(preselected, args) if preselected else None
        if ui:
            row, checked, expires, observed = cloud.gpu_picker(
                ui, public_rows, selected, include_observed=True,
                allow_setup=True, setup=setup_info,
            )
            if row == "SETUP":
                action, chosen = picker.choose_setup(args, ui, current=preselected)
                if action == "SET":
                    preselected = chosen
                    selected = None
                elif action == "CLEAR":
                    preselected = None
                continue
            if row == "CLEAR_SETUP":
                preselected = None
                continue
            selected = row.identity
            rates = picker.ModelRates(row, checked, expires, lambda read: public_rows(read, selected=selected),
                                      observed=observed)
        else:
            row, rates = plain_prices(True), None
        if not row:
            return 0
        if preselected is not None:
            if rates:
                rates.close()
            selection = preselected
        else:
            selection = picker.choose_weights(row, args, ui, rates)
            if not selection:
                continue
        model, path = selection
        plan = rental.plan_for(row, args.minutes, model, path, rental.runtime_settings(args))
        if path:
            print("  Local verification only. No files are uploaded in preview.")
            weights = rental.checked_model(plan, None, path)
            weights[0].close()
            # Catalog copies stay file selections in a portable setup, even
            # after the verifier identifies their exact release.
            plan["model"] = model or "local-gguf"
        while True:
            print("  Checking ToolsEnabled public prices…", flush=True)
            try:
                rows = public_rows()
            except ValueError as exc:
                print(" ", exc)
                if input("  R to retry or Enter to leave  › ").strip().lower() == "r":
                    continue
                return 0
            current = next((r for r in rows if rental.matching(r, plan)), None)
            disk = rental.disk_size(plan["model"])
            quoted = current.rate_for_disk(disk) if current else 0
            if not current or not quoted:
                print("  No current price for that GPU and disk.")
                if input("  R to retry or Enter to return to GPUs  › ").strip().lower() == "r":
                    continue
                break
            plan["rate"] = quoted
            vendor_name = "Vast.ai (Secure Cloud)" if getattr(current, "platform", "") == "vast" else "Nebius"
            print(f"\n  ToolsEnabled GPU Rentals · Preview · {vendor_name} · USD/h · checked {rows.checked}")
            rental.summary(plan, plan["rate"], row=current)
            print("  Open in", rental.DESTINATIONS[args.open])
            print("  Saving is local only. Your project price and capacity may differ.")
            key = input("  S to save, R to refresh, Q to exit or Enter to go back  › ").strip().lower()
            if key == "q":
                return 0
            if key == "r":
                continue
            if key != "s":
                break
            if not cloud.price_time_left(rows.expires, rows.observed):
                print("  This estimate expired. Review the refreshed price before saving.")
                continue
            try:
                saved = save_setup(plan, args.open, rows.checked)
            except OSError:
                raise ValueError("Could not save the setup. Check your home folder permissions.") from None
            next_steps(args.open, saved)
            return 0


def command(app, source, tail):
    if app == "solo" and source in VENDORS:
        exe = binary("tesolo")
        if not exe:
            raise ValueError("Install TESolo to open this provider.")
        return [exe, "--provider", source, *tail]
    if source == "tools":
        if any(a == "--open" or a.startswith("--open=") for a in tail):
            raise ValueError("Choose solo, harness or api once when opening a rental.")
        # The saved-setup reader accepts exactly the same data as a downloaded
        # launcher. Keep --setup-network on the provider's own picker.
        route = "rent" if any(a.partition("=")[0] == "--setup" for a in tail) else "nebius"
        return [str(PROGRAM), route, "--open", app, *tail]
    if app == "harness":
        exe = binary("teharness")
        if not exe:
            raise ValueError("Install TEHarness to open a workspace.")
        if source == "slots":
            return [exe, "tui", "--view", "instances", *tail]
        if source == "workspace":
            return [exe, "tui", *tail]
        if source in ("gui", "app"):
            return [exe, "app", *tail]
        return [exe, "im", *([source] if source != "im" else []), *tail]
    if app == "solo":
        if source.startswith("-") or source == "chat":
            exe = binary("tesolo")
            if not exe:
                raise ValueError("Install TESolo before starting a chat.")
            return [exe, *([source] if source != "chat" else []), *tail]
        exe = native_manager()
        if not exe:
            raise ValueError("Install the native Colab client to use this GPU.")
        if _is_picker_exe(exe):
            return [exe, "--action", "popup", *tail]
        return [exe, source, *tail]
    raise ValueError("Choose solo, harness or api.")


def handoff(argv, *, shared_menu=False):
    env = {key: value for key, value in os.environ.items()
           if not key.startswith(("TE_WINDOW_", "TESOLO_WINDOW_"))
           and key not in ("TE_STANDALONE_IM", "TE_IM_WARM_ONLY","TESOLO_ALLOCATION_ID")}
    local = Path.home()/".local/bin"
    if local.is_dir() and str(local) not in os.get_exec_path(env):
        env["PATH"] = os.pathsep.join([*os.get_exec_path(env), str(local)])
    if shared_menu:
        env["TE_IM_FOR_TEHARNESS"] = "1"
        env["TE_FORCE_TEHARNESS_THEME"] = "1"
        env.setdefault("TEHARNESS_THEME", "dark")
    if argv[0] == native_manager():
        env["TEGPU_NATIVE_DISPATCH"] = "1"
    _exec_or_run(argv, env)


def pick(args):
    """One Agent Launcher (owner, 2026-12-20): open the shared Agent Launcher in this terminal
    and write what was chosen to --result-file, so TEHarness can use the same program and runtime as
    the terminal command. Usage: te-instance-manager pick [--for teharness] --result-file FILE."""
    want_for, result_file, rest = "", "", list(args)
    while rest:
        a = rest.pop(0)
        if a == "--for" and rest:
            want_for = rest.pop(0)
        elif a.startswith("--for="):
            want_for = a.split("=", 1)[1]
        elif a == "--result-file" and rest:
            result_file = rest.pop(0)
        elif a.startswith("--result-file="):
            result_file = a.split("=", 1)[1]
        else:
            raise ValueError("Use: te-instance-manager pick [--for teharness] --result-file FILE")
    if want_for not in ("", "teharness"):
        raise ValueError("Choose --for teharness or leave it out.")
    if not result_file or not os.path.isabs(result_file):
        raise ValueError("Give --result-file as an absolute path.")
    exe = native_manager()
    if not exe:
        raise ValueError("Install the native Colab client to open Agent Launcher here.")
    tail = [*(["--for", want_for] if want_for else []), "--result-file", result_file]
    if _is_picker_exe(exe):
        env = {key: value for key, value in os.environ.items()
               if not key.startswith(("TE_WINDOW_", "TESOLO_WINDOW_"))
               and key not in ("TE_IM_WARM_ONLY", "TESOLO_ALLOCATION_ID")}
        env["TE_STANDALONE_IM"] = "1"
        env["TEGPU_NATIVE_DISPATCH"] = "1"
        if want_for == "teharness":
            env["TE_IM_FOR_TEHARNESS"] = "1"
        argv = [exe, "--action", "popup", "--result-file", result_file]
        return _exec_or_run(argv, env)
    return handoff([exe, "pick", *tail])


def _clean_env():
    """Environment for a child process: drop window/lease vars that must not leak."""
    return {key: value for key, value in os.environ.items()
            if not key.startswith(("TE_WINDOW_", "TESOLO_WINDOW_", "HERMES_INSTANCE_", "HERMES_WINDOW_"))
            and key not in ("TE_STANDALONE_IM", "TE_IM_WARM_ONLY", "TESOLO_ALLOCATION_ID")}


def _picker_env(*, shared_menu=False):
    env = _clean_env()
    local = Path.home() / ".local/bin"
    if local.is_dir() and str(local) not in os.get_exec_path(env):
        env["PATH"] = os.pathsep.join([*os.get_exec_path(env), str(local)])
    env["TE_STANDALONE_IM"] = "1"
    env["TE_IM_APPS"] = "1"
    env["TEGPU_NATIVE_DISPATCH"] = "1"
    if shared_menu:
        env["TE_IM_FOR_TEHARNESS"] = "1"
        env["TE_FORCE_TEHARNESS_THEME"] = "1"
        env.setdefault("TEHARNESS_THEME", "dark")
    return env


def _run_picker(exe, tail, env, result_file=None):
    """Run the bundled picker once and return its --result-file JSON.

    Unlike handoff() this returns instead of execve-ing, so the caller can
    act on open_app / open_provider / instance results instead of dumping
    raw JSON and exiting.
    """
    fd, rf_path = tempfile.mkstemp(prefix="te-picker-", suffix=".json")
    os.close(fd)
    os.chmod(rf_path, 0o600)
    if result_file:
        rf_path = result_file
    if str(exe).endswith(".py"):
        cmd = [sys.executable, "-EsB", exe, "--action", "popup", "--result-file", rf_path, *tail]
    else:
        cmd = [exe, "--action", "popup", "--result-file", rf_path, *tail]
    try:
        rc = subprocess.call(cmd, env=env)
        path = Path(rf_path)
        if path.is_file():
            raw = path.read_text(encoding="utf-8").strip()
            if raw:
                try:
                    return json.loads(raw)
                except ValueError:
                    pass
        return {"ok": False, "error": f"picker exited {rc} without a result"}
    finally:
        if not result_file:
            try:
                Path(rf_path).unlink(missing_ok=True)
            except OSError:
                pass


def _open_app(app):
    if app == "solo":
        return handoff(command("solo", "chat", []))
    if app == "harness":
        return handoff(command("harness", "workspace", []))
    raise ValueError("Choose solo or harness.")


def _launch_instance(instance):
    target = str(instance.get("target") or "").lower()
    managed_id = str(instance.get("managed_id") or "").strip()
    if target in ("hpcc", "managed") and managed_id:
        return handoff([str(PROGRAM), "managed", "join", managed_id, "--open", "solo"])
    exe = binary("tesolo")
    if not exe:
        raise ValueError("Install TESolo to open this GPU.")
    try:
        slot = int(instance.get("slot") or 0)
    except (TypeError, ValueError):
        slot = 0
    port = instance.get("port") or (18109 + slot if 1 <= slot <= 8 else 18100)
    env = _clean_env()
    env["TESOLO_WINDOW_PID"] = str(os.getpid())
    if instance.get("allocation_id"):
        env["TESOLO_ALLOCATION_ID"] = str(instance["allocation_id"])
    env["HERMES_INSTANCE_ENDPOINT"] = str(instance.get("base_url") or f"http://127.0.0.1:{port}/v1")
    env["HERMES_INSTANCE_SLOT"] = str(slot)
    env["HERMES_INSTANCE_TARGET"] = str(instance.get("target") or ("desktop" if slot == 0 else "g4"))
    if instance.get("preset_id") or instance.get("locked_preset_id"):
        env["HERMES_INSTANCE_PRESET"] = str(instance.get("preset_id") or instance.get("locked_preset_id"))
    if instance.get("origin"):
        env["HERMES_INSTANCE_ORIGIN"] = str(instance["origin"])
    if instance.get("model"):
        env["HERMES_INSTANCE_MODEL"] = str(instance["model"])
    if instance.get("model_family"):
        env["HERMES_INSTANCE_MODEL_FAMILY"] = str(instance["model_family"])
    if instance.get("instance_slots"):
        env["HERMES_INSTANCE_WINDOWS"] = str(instance["instance_slots"])
    if instance.get("ctx"):
        env["HERMES_INSTANCE_CTX"] = str(instance["ctx"])
    if instance.get("slots"):
        env["HERMES_INSTANCE_SLOTS"] = str(instance["slots"])
    if instance.get("idle_timeout") is not None:
        env["HERMES_INSTANCE_IDLE_TIMEOUT"] = str(instance["idle_timeout"])
    if instance.get("output_limit"):
        env["HERMES_INSTANCE_OUTPUT_LIMIT"] = str(instance["output_limit"])
    return _exec_or_run([exe], env)


def run_picker_loop(exe, tail=(), *, shared_menu=False):
    """Interactive picker loop: keep the parent alive to act on the result.

    The bundled im_picker.py writes its choice to --result-file and exits;
    execve-ing it directly (the old no-args shortcut) dumped raw JSON and
    lost B/Rentals, the app chooser, and the GPU handoff. This loop sets
    TE_STANDALONE_IM / TE_IM_APPS, passes --result-file, and handles
    cancelled / open_app / open_provider / instance results.
    """
    env = _picker_env(shared_menu=shared_menu)
    while True:
        res = _run_picker(exe, list(tail), env)
        if not isinstance(res, dict):
            print("Instance Manager returned no result.", file=sys.stderr)
            return 1
        if res.get("cancelled"):
            return 0
        if res.get("open_app") in ("solo", "harness"):
            return _open_app(res["open_app"])
        prov = res.get("open_provider")
        if prov in ("nebius", "rentals", "vast"):
            argv = [str(PROGRAM), "rentals", "--open", "solo"]
            if prov == "vast":
                argv.extend(["--vendor", "vast"])
            status = subprocess.call(argv, env=env)
            if status and status != 130 and sys.stdin.isatty():
                input("  Press Enter for Instance Manager   › ")
            continue
        if isinstance(res.get("instance"), dict):
            return _launch_instance(res["instance"])
        if res.get("ok"):
            return 0
        print(res.get("error") or "Instance selection failed.", file=sys.stderr)
        return 1


def open_route(app, source, args):
    if source == "preview" or (source == "tools" and "--preview" in args):
        if args not in ([], ["--preview"]):
            raise ValueError("Open --preview on its own to browse without signing in.")
        return preview(app)
    if source == "tools" and not args:
        if not _has_rental_vendor() or (app == "harness" and not binary("teharness")):
            return preview(app)
    if app == "solo" and source == "colab":
        exe = native_manager()
        if exe and _is_picker_exe(exe):
            return run_picker_loop(exe, args)
    return handoff(command(app, source, args))


def main(argv):
    args = list(argv)
    mode = args.pop(0) if args else "launch"
    mode = {"tesolo": "solo", "teharness": "harness"}.get(mode, mode)
    if mode == "launch" and args in (["-h"], ["--help"]):
        print("instance-manager [solo [tools|colab|codex|grok|gemini|claude] | harness [workspace|rent] | api]")
        print("Browse live public prices and save a setup without signing in.")
        print("  instance-manager launch --preview   or   tesolo tools --preview")
        print("Review a saved setup offline with instance-manager solo tools --setup FILE --inspect.")
        print("Use instance-manager launch --apps for the application chooser.")
        print("Run instance-manager launch --json to check installed clients.")
        return 0
    if mode in ("launch", "solo", "harness") and args == ["--preview"]:
        return preview("solo" if mode == "launch" else mode)
    if mode == "pick":
        return pick(args)
    if mode in VENDORS:
        return handoff(command("solo", mode, args))
    if mode == "api":
        return open_route("api", "tools", args)
    if mode == "launch" and not args:
        exe = native_manager()
        if exe and _is_picker_exe(exe):
            return run_picker_loop(exe, [], shared_menu=True)
        if exe:
            return handoff(command("solo", "colab", []), shared_menu=True)
    if mode == "launch" and args == ["--apps"]:
        args = []
    if mode == "launch" and args and args != ["--json"]:
        raise ValueError("Run instance-manager launch, or use --json to check installed clients.")
    if mode == "harness" or (mode == "solo" and args and args != ["--json"]):
        source = args.pop(0) if args else "slots"
        if source in ("rent", "rentals", "nebius", "vast", "toolsenabled"):
            source = "tools"
        return open_route(mode, source, args)
    if mode != "solo" and mode != "launch":
        raise ValueError("Run instance-manager solo, harness, or api.")
    options, statuses = menu_options(mode)
    if args == ["--json"]:
        print(json.dumps({"choices": [
            dict(id=i, app=app, source=src, label=label, available=not statuses[i],
                 reason=statuses[i], preview=hint == PREVIEW_HINT)
            for i, app, src, label, hint in options
        ]}))
        return 0
    item = choose(options, statuses)
    if item:
        return open_route(item[1], "preview" if item[4] == PREVIEW_HINT else item[2], [])
    return 0
