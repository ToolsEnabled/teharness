"""Choose a model, quick preset, fine-tune configuration and rental time for ToolsEnabled GPU Rentals (Nebius & Vast.ai Secure Cloud)."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import math
import re
import sys
import time

if __package__:
    from . import tegpu_rent as rental
else:
    import tegpu_rent as rental

cloud = rental.provider
model_tag = rental.model_tag
minutes = rental.minutes
plan_for = rental.plan_for
UPLOAD, TAG, PERSONAL = rental.UPLOAD, rental.TAG, rental.PERSONAL
OPTIONS, KEYS = rental.OPTIONS, rental.KEYS

CONTROLS = {
    "per_instance_ctx": "Context limit",
    "slots": "Concurrent slots",
    "idle_timeout": "Idle timeout",
    "output_limit": "Reply limit",
    "instance_slots": "Window count",
    "engine": "Engine",
    "quant": "Quantization",
    "engram": "Engram",
    "ctx": "KV pool",
    "kv_type": "KV precision",
    "ram_kv_cache_gib": "RAM KV cache",
    "subagents": "Subagents",
    "depth": "Depth",
    "spawn_depth": "Spawn depth",
    "parent_comp": "Parent budget",
    "child_comp": "Worker budget",
    "minutes": "Rental limit",
    "timeout": "Turn timeout",
    "open": "Open in",
}
LIMIT_KEYS = {
    "F2": "ctrl:per_instance_ctx",
    "F3": "ctrl:slots",
    "F4": "ctrl:idle_timeout",
    "F6": "ctrl:output_limit",
}
EDIT_KEYS = {**LIMIT_KEYS, "F5": "ctrl:instance_slots", "F7": "ctrl:per_instance_ctx"}
FINETUNE_GRID_KEYS = (
    "ctrl:engine",
    "ctrl:quant",
    "ctrl:engram",
    "ctrl:ctx",
    "ctrl:kv_type",
    "ctrl:subagents",
    "ctrl:depth",
    "ctrl:spawn_depth",
    "ctrl:parent_comp",
    "ctrl:child_comp",
    "ctrl:minutes",
    "ctrl:timeout",
    "ctrl:open",
    "ctrl:ram_kv_cache_gib",
)
CONTROL_NOTES = {
    "ctrl:per_instance_ctx": "Context limit per window/lead (prompt + reply tokens). Press V or F2 to type any value (e.g. 96K, 512K, 1M).",
    "ctrl:slots": "Concurrent requests processed in parallel on this GPU (-np / --max-num-seqs / OLLAMA_NUM_PARALLEL).",
    "ctrl:idle_timeout": "Auto-release the rented GPU after this many idle minutes. 0 keeps it running until rental limit.",
    "ctrl:output_limit": "Maximum reply tokens per model call (thinking + tool arguments + answer). Change anytime with /limit.",
    "ctrl:instance_slots": "Shared windows or TEHarness leads attached to this GPU at once. Press I or F5 to customize.",
    "ctrl:engine": "Inference engine. TESolo v3 is our own engine for Qwen 4: one paged KV pool shared by every agent, so dozens of agents fit on one 24–32 GB card.",
    "ctrl:quant": "Weight quantization variant. Lower bit-width frees VRAM for larger KV context and faster tok/s.",
    "ctrl:engram": "Engram / PLE placement on llama.cpp: CPU RAM uses lazy mmap; GPU VRAM preloads weights into device memory.",
    "ctrl:ctx": "Total unified KV cache token pool on the server (-c). Shared across windows on llama.cpp.",
    "ctrl:kv_type": "KV cache precision in VRAM (FP16, FP8 f8_e4m3, Q8_0, asymmetric K8/V4, or Q4_0 for 512K–1M+ context).",
    "ctrl:ram_kv_cache_gib": "Host RAM KV prefix/eviction cache size (Auto defaults to 4 GiB capped to host RAM; 0 disables; 2–64 GiB).",
    "ctrl:subagents": "Concurrent worker subagents each window may spawn. Raises recommended concurrent GPU slots.",
    "ctrl:depth": "Collective reasoning depth (auto or 1–16) passed to TESolo.",
    "ctrl:spawn_depth": "Maximum nested subagent spawn depth (0 disables nested worker spawning).",
    "ctrl:parent_comp": "Parent chat context compaction threshold in tokens before history summarizes.",
    "ctrl:child_comp": "Worker subagent context compaction threshold in tokens.",
    "ctrl:minutes": "Hard auto-stop rental ceiling in minutes (includes VM boot and weight download).",
    "ctrl:timeout": "Per-turn timeout in seconds for TESolo (0 disables the turn timer).",
    "ctrl:open": "Where to connect once the GPU endpoint is verified: TESolo chat, TEHarness slot, or private API.",
}


class ModelRates:
    """Refresh the exact host while model, presets, fine-tuning, duration and destination are edited."""
    def __init__(self, row, checked, expires, reload, *, observed=None):
        self.selected = self.current = row
        self.checked, self.expires = checked, expires
        self.observed = observed if observed is not None else datetime.fromisoformat(checked.replace("Z", "+00:00")).timestamp()
        self.reload = reload
        self.pool = ThreadPoolExecutor(max_workers=1)
        self.read = self.task = None
        self.refresh = self.next_read()
        self.asked_large = False

    def remaining(self):
        return cloud.price_time_left(self.expires, self.observed)

    def next_read(self):
        return time.monotonic() + max(3, self.remaining() - 8)

    def snapshot(self, cursor, force=False):
        if self.task and self.task.done():
            try:
                rows = self.task.result()
                self.current = next((r for r in rows if r.identity == self.selected.identity
                                     and r.region == self.selected.region and r.label == self.selected.label
                                     and r.vram == self.selected.vram and r.count > 0), None)
                self.checked, self.expires, self.observed = rows.checked, rows.expires, rows.observed
                self.refresh = self.next_read()
            except (OSError, ValueError):
                self.current = None
                self.refresh = time.monotonic() + 10
            self.task = self.read = None
        if self.current and not self.remaining():
            self.current = None
            self.refresh = 0
        target_model = (
            OPTIONS[cursor]
            if (isinstance(cursor, int) and 0 <= cursor < len(OPTIONS))
            else (cursor if isinstance(cursor, str) else None)
        )
        if (target_model is not None and rental.disk_size(target_model) > 100
                and self.current and not rental.model_issue(target_model, self.current.vram)
                and disk_rate(self.current, target_model) is None
                and not self.asked_large):
            # The first progressive frame can precede the larger disk quotes.
            self.asked_large = True
            force = True
        if not self.task and (force or time.monotonic() >= self.refresh):
            self.read = cloud.QuoteRead(
                include_large=True,
                tier=getattr(self.selected, "tier", "on_demand"),
            )
            self.task = self.pool.submit(self.reload, self.read)
        return self.current, self.checked, self.task is not None

    def close(self):
        if self.read:
            self.read.cancel()
        self.pool.shutdown(wait=True, cancel_futures=True)


def disk_rate(row, model):
    if not row or model == TAG or (model in rental.MODELS and rental.model_issue(model, row.vram)):
        return None
    value = row.rate_for_disk(rental.disk_size(model))
    return value if math.isfinite(value) and value > 0 else None


def model_name(item, room):
    """Keep parameter counts intact when a split is narrower than the title."""
    name = rental.model_label(item, room)
    if len(name) <= room:
        return name
    if item in rental.MODELS:
        _, family, params, *_ = rental.CATALOG[rental.MODELS.index(item)]
        if item == rental.FLASH:
            short = "Flash"
        elif item in (rental.DS41_IQ3, rental.DS41_IQ2, rental.DS41_IQ1_M, rental.DS41_IQ1_S):
            short = "DeepSeek 4.1"
        elif item in (rental.GLM53_NVFP4, rental.GLM53_IQ4):
            short = "GLM 5.3"
        else:
            short = family.split()[0]
        choices = (f"{short} {params}", params)
    elif item == PERSONAL:
        choices = ("Your own GGUF · unreviewed", "Your own GGUF", "My GGUF")
    elif item == UPLOAD:
        choices = ("Upload an exact catalog copy", "Listed GGUF", "Listed")
    else:
        choices = ("Enter a listed model tag", "Listed tag", "Tag")
    return next((label for label in choices if len(label) <= room), choices[-1])


def short_model_badge(model, path=None, room=32):
    if path is not None:
        base = path.name
        return base if len(base) <= room else base[:max(4, room - 1)] + "…"
    if model in rental.MODELS:
        _, family, params, *_ = rental.CATALOG[rental.MODELS.index(model)]
        full = f"{family} {params}"
        if len(full) <= room:
            return full
        return model_name(model, room)
    if model == rental.PERSONAL_MODEL:
        return "Personal GGUF" if room >= 13 else "My GGUF"
    return str(model or "Model")[:max(1, room)]


def _file_bytes(path):
    if path is None:
        return None
    try:
        return path.stat().st_size
    except OSError:
        return None


def _fit_for(row, item, settings, duration, *, file_bytes=None):
    if row is None or (item not in rental.MODELS and item != rental.PERSONAL_MODEL):
        return None
    return rental.assess_fit(
        item,
        row.vram,
        ram=rental.host_ram_gib(row),
        settings=settings,
        minutes_val=duration,
        tier=getattr(row, "tier", "on_demand"),
        evict_30d_pct=getattr(row, "evict_30d_pct", -1.0),
        file_bytes=file_bytes,
    )


def _gpu_tag(need_vram):
    return {80: "80G+", 141: "H200+", 180: "B200+", 270: "B300"}.get(need_vram, f"{need_vram}G+") if need_vram else "48G+"


def _effective_preview_settings(args, row, item, *, file_bytes=None):
    """Use GPU-scoped Balanced Pareto preset interactively unless user or CLI pinned settings."""
    if hasattr(args, "edited_settings") or rental.has_settings(args):
        return rental.runtime_settings(args)
    if item in rental.MODELS or item == rental.PERSONAL_MODEL:
        vram = getattr(row, "vram", None) if row is not None else None
        ram = rental.host_ram_gib(row) if row is not None else None
        if vram is None or item not in rental.MODELS or not rental.model_issue(item, vram):
            return dict(rental.default_nebius_preset_for(item, vram=vram, ram=ram, instance_slots=1, file_bytes=file_bytes)["settings"])
    return rental.runtime_settings(args)


def _setup_estimate(d, menu, cursor, duration, edit, settings):
    item = OPTIONS[cursor] if cursor is not None else None
    if item is None:
        menu.notice("Pick a model, then customize engine, slots, context and memory.", "dim", 1)
        return
    if item == TAG:
        menu.notice("Enter a reviewed model tag after pressing Enter.", "dim", 1)
        return
    if item in (UPLOAD, PERSONAL):
        msg = "Personal GGUF · unreviewed. GPU compatibility checked when you pick the file." if item == PERSONAL else "Exact catalog copy · 100 GiB SSD."
        menu.notice(msg, "dim", 1)
        return
    need = rental.estimate_model_need(item, settings)
    disk = rental.disk_size(item)
    try:
        count = minutes(edit or duration)
    except ValueError:
        menu.notice("Enter a valid number of minutes.", "warn", 1)
        return
    if need["known"] and (need["output_bad"] or "EXCEEDS ALL" in need["min_gpu"]):
        msg = (
            f"✕ INVALID LIMITS: Reply ({rental.setting_text('output_limit', need['output_limit'])}) >= Context ({rental.setting_text('context', need['context'])})"
            if need["output_bad"]
            else f"✕ WILL OOM EVERY GPU: ~{need['vram_used']:.0f}G VRAM + {need['ram_used']:.0f}G RAM — lower S settings!"
        )
        menu.row(menu.paint(d.fit(msg, menu.room).rstrip(), "bad", True), "bad_bg", "bad")
        return
    left = f"~{need['vram_used']:.0f}G VRAM · ~{need['ram_used']:.0f}G RAM · {disk} GiB SSD · {count}m"
    if d.cells(left) > menu.room - 14:
        left = f"~{need['vram_used']:.0f}G VRAM · {disk} GiB SSD"
    right = f"Needs {need['min_gpu']}"
    if d.cells(left) + d.cells(right) + 2 > menu.room:
        right = need["min_gpu"]
    menu.pair(menu.paint(left, "teal", True), menu.paint(right, "ink", True), "raised")


def estimate(d, menu, row, snapshot, cursor, duration, edit):
    current, checked, loading = snapshot
    model = OPTIONS[cursor] if cursor is not None else None
    price = disk_rate(current, model)
    disk = rental.disk_size(model)
    if model == TAG:
        text = "Price follows the selected tag."
    elif model in rental.MODELS and rental.model_issue(model, row.vram):
        need = rental.min_vram(model)
        risk_lbl = "CPU SPILL" if rental.runner_for_model(model) == "ollama" else "LIKELY OOM"
        rec_gpu = {
            80: "H100 / RTX PRO 6000 (80 GB+)",
            141: "H200 (141 GB+)",
            180: "B200+ (180 GB+)",
            270: "B300 (270 GB)",
        }.get(need, f"{need} GB+ GPU")
        text = f"{risk_lbl} · Recommended {rec_gpu} · override via RENT UNSAFE"
        menu.row(menu.paint(d.fit("✕ " + text, menu.room).rstrip(), "bad", True), "bad_bg", "bad")
        return
    elif price is None:
        text = "Checking prices…" if loading else f"{disk} GiB price unavailable · R to retry"
    else:
        try:
            count = minutes(edit or duration)
        except ValueError:
            text = "Enter a valid number of minutes."
        else:
            total = "$" + format(price * count / 60, ".2f")
            options = (f"${price:.4f}/h · {total} for {count} min", f"${price:.4f}/h · {total} est.",
                       f"${price:.2f}/h · {total}", f"{total} est.", total)
            text = next((v for v in options if d.cells(v) <= menu.room), "See review")
            room = menu.room - d.cells(text) - 2
            badge = "Refreshing" if loading else checked[11:19] + " UTC"
            right = next((v for v in (f"{disk} GiB SSD · {badge}", f"{disk} GiB SSD", f"{disk} GiB", "Live")
                          if d.cells(v) <= room), "")
            menu.pair(menu.paint(text, "teal", True), menu.paint(right, "body"), "raised")
            return
    menu.notice(text, "dim" if loading else "warn", 1)


def model_frame(d, row, nav, cursor, duration, ui, notice, edit=None, snapshot=None, settings=None, *, has_setup=False):
    duration = duration or 60
    cols, height = d.size()
    home = cloud.picker_home()
    setup_only = row is None
    menu = d.Menu(cols, height, d.preference(home), "Instance Manager", "Setup" if setup_only else "Model")
    menu.nav = nav
    p = menu.paint
    active_item = OPTIONS[cursor] if (cursor is not None and 0 <= cursor < len(OPTIONS)) else None
    row_vram = getattr(row, "vram", None) if row is not None else None
    row_ram = rental.host_ram_gib(row) if row is not None else None
    if settings is not None:
        data = settings
    elif active_item in rental.MODELS and (row_vram is None or not rental.model_issue(active_item, row_vram)):
        data = rental.default_nebius_preset_for(active_item, vram=row_vram, ram=row_ram)["settings"]
    else:
        data = rental.preset_settings("standard")
    if setup_only:
        detail = "Choose model before GPU" if menu.room >= 48 else "Before GPU"
        title = "Pre-configure setup" if menu.room >= 35 else "Setup"
    else:
        detail = f"{row.label} · {row.vram} GB" + (
            " · Spot" if getattr(row, "tier", "on_demand") == "preemptible" else ""
        )
        if menu.room > 53:
            detail += " · " + row.region
        if menu.room > 76:
            detail += " · " + row.preset.removeprefix("1gpu-")
        title = "Choose a model" if menu.room >= 31 else "Model"
        if d.cells(detail) + len(title) + 2 > menu.room:
            detail = row.label
    if height >= 8:
        menu.pair(
            p(title, "ink", True),
            p(detail, "teal", True),
            "raised",
        )
    active_fit = _fit_for(row, active_item, data, duration) if (not setup_only and active_item is not None) else None
    settings_row = height >= 10 and edit is None
    fit_row = (not setup_only and height >= 14 and edit is None and active_fit is not None and active_fit["known"])
    setup_bar = setup_only and edit is None and height >= 9
    capacity = max(1, height - (7 if height >= 8 else 6) - int(settings_row) - int(fit_row) - int(setup_bar))
    list_start = len(menu.lines)
    visible_opts = d.window(OPTIONS, cursor or 0, capacity)
    for i, item in visible_opts:
        on = i == cursor
        row_shade = "focus" if on else "panel"
        is_special = i >= len(rental.MODELS)
        item_cfg = (
            settings
            if settings is not None
            else (
                rental.default_nebius_preset_for(item, vram=row_vram, ram=row_ram)["settings"]
                if (not is_special and (row_vram is None or not rental.model_issue(item, row_vram)))
                else data
            )
        )
        item_fit = _fit_for(row, item, item_cfg, duration) if (not setup_only and not is_special) else None
        blocked = bool(item_fit and item_fit["level"] == "block")
        danger = bool(item_fit and item_fit["level"] == "danger")
        badge_txt = ""
        badge_tone = "dim"
        if not is_special and menu.room >= 52:
            if setup_only:
                need = rental.estimate_model_need(item, item_cfg)
                if need["known"] and (need["output_bad"] or "EXCEEDS ALL" in need["min_gpu"]):
                    badge_txt, badge_tone = "✕ OOM", "bad"
                else:
                    badge_txt, badge_tone = _gpu_tag(rental.min_vram(item)), "dim"
            elif blocked:
                badge_txt, badge_tone = "✕ " + _gpu_tag(rental.min_vram(item)), "bad"
            elif danger:
                badge_txt, badge_tone = "✕ OOM RISK", "bad"
            elif item_fit and item_fit["level"] == "warn":
                badge_txt, badge_tone = "▲ Tight", "warn"
        badge_room = (d.cells(badge_txt) + 4) if badge_txt else 0
        name_tone = (
            "bad" if (on and (blocked or danger))
            else "ink" if on
            else "dim" if blocked
            else "teal" if is_special
            else "body"
        )
        edge_tone = (
            ("bad" if (blocked or danger) else "teal" if is_special else "blue")
            if on else None
        )
        if hasattr(menu, "keycap") and menu.room >= 28:
            lead = (
                p("› " if on else "  ", "bad" if (on and (blocked or danger)) else ("blue" if on else "dim"), True)
                + menu.keycap(KEYS[i], active=on, back=row_shade, tone="bad" if (blocked or danger) else ("teal" if is_special else "blue"))
                + menu.bg[row_shade] + "  "
            )
            name_w = max(1, menu.room - 6 - badge_room)
            name_txt = model_name(item, name_w)
            left_body = lead + p(d.fit(name_txt, name_w).rstrip(), name_tone, on)
            if badge_txt:
                right_body = (
                    menu.pill(badge_txt, badge_tone, fill="pill_" + badge_tone, back=row_shade, bold=(badge_tone != "dim"), pad=False)
                    if hasattr(menu, "pill") and badge_tone in ("bad", "warn")
                    else p(badge_txt, badge_tone, badge_tone != "dim")
                )
                menu.pair(left_body, right_body, row_shade, edge_tone)
            else:
                menu.row(left_body, row_shade, edge_tone)
        else:
            label = ("› " if on else "  ") + KEYS[i] + "  " + model_name(item, menu.room - 5)
            menu.row(p(d.fit(label, menu.room), name_tone, on), row_shade, edge_tone)
        menu.bind("pick:" + str(i), anchor=on and edit is None)
    if hasattr(menu, "scroll_rail") and visible_opts:
        menu.scroll_rail(list_start, len(visible_opts), len(OPTIONS), visible_opts[0][0], capacity)
    if setup_bar:
        _setup_estimate(d, menu, cursor, duration, edit, data)
    elif snapshot and not setup_only:
        estimate(d, menu, row, snapshot, cursor, duration, edit)
    elif height >= 12:
        menu.rule()
    if fit_row:
        lvl = active_fit["level"]
        if lvl in ("block", "danger"):
            msg = "✕ " + active_fit["headline"]
            right_fix = "S  Customize" if (lvl == "danger" and menu.room >= 66) else ""
            if right_fix and d.cells(msg) + d.cells(right_fix) + 3 <= menu.room:
                menu.pair(p(msg, "bad", True), p(right_fix, "ink", True), "bad_bg", "bad")
                menu.links((right_fix, "s"))
            else:
                menu.row(p(d.fit(msg, menu.room).rstrip(), "bad", True), "bad_bg", "bad")
        elif lvl == "warn":
            menu.row(p(d.fit("▲ " + active_fit["headline"], menu.room).rstrip(), "warn", True), "warn_bg", "warn")
        else:
            ram_s = (
                f"RAM ~{active_fit['ram_used']:.0f}/{int(active_fit['ram_cap'])}G"
                if active_fit["ram_cap"]
                else f"RAM ~{active_fit['ram_used']:.0f}G"
            )
            menu.pair(p("● " + active_fit["headline"], "good", True), p(ram_s, "dim"), "panel")
    if edit is not None:
        prompt = "Minutes  " + edit + "▏" + ("" if edit else f"  ({duration} now)")
        if d.cells(prompt) > menu.room:
            prompt = d.fit("M " + (edit + "▏" if edit else f"({duration} min)"), menu.room, tail=True)
        menu.row(p(prompt, "ink", True), "focus", "blue")
        menu.bind("", anchor=True)
        if height >= 7 or notice:
            menu.notice(
                notice or "Type a new duration. Setup time is included.",
                "warn" if notice else "dim",
                1,
            )
        menu.footer("Enter  Save", ["Ctrl+U  Clear    Esc  Cancel", "Esc  Cancel"])
    else:
        mode = rental.DESTINATIONS[ui]
        if settings_row:
            name = rental.ENGINE_LABELS.get(rental.engine_for(active_item, data), "Custom") if active_item in rental.MODELS else "Custom"
            slots_lbl = "slot" if data["slots"] == 1 else "slots"
            kv_s = f" · {rental.KV_SHORT.get(data['kv_type'], data['kv_type'])}" if data.get("kv_type") else ""
            detail_full = f"{name} · {data['slots']} {slots_lbl} · {rental.setting_text('context', data['context'])} context{kv_s}"
            detail_mid = f"{name} · {data['slots']} {slots_lbl} · {rental.setting_text('context', data['context'])} context"
            title_s = "S  Customize" if menu.room >= 52 else ("S  Settings" if menu.room >= 12 else "S  Set")
            choices = (detail_full, detail_mid, name, "")
            shown_det = next((v for v in choices if d.cells(title_s + v) + 2 <= menu.room), "")
            menu.pair(p(title_s, "teal", True), p(shown_det, "ink"), "raised")
            menu.bind("s")
        label = ("M  Auto-stop  " if menu.room >= 36 else "M  ") + f"{duration} min"
        other = ("O  Open  " if menu.room >= 36 else "O  ") + mode
        if d.cells(label + other) + 2 > menu.room:
            label, other = f"M {duration}m", "O " + mode
        if d.cells(label + other) + 2 > menu.room:
            other = "O " + {"solo": "Solo", "harness": "Harness", "api": "API"}[ui]
        menu.pair(p(label, "teal", True), p(other, "teal", True), "raised")
        menu.links((label, "m"), (other, "o"))
        if capacity < len(OPTIONS):
            position = (
                f"{cursor + 1}/{len(OPTIONS)}"
                if cursor is not None
                else f"{len(OPTIONS)} options"
            )
            hint = "↑↓ " + position
            if d.cells(hint) + 12 <= menu.room:
                hint += " · P My GGUF"
        elif setup_only:
            hint = (
                "Pick a model, then customize engine, slots and memory before choosing a GPU."
                if menu.room >= 66
                else "Setup first, then pick a GPU."
            )
        else:
            hint = (
                "Enter opens Customize · VM + SSD, taxes extra"
                if menu.room >= 58
                else ("VM + SSD · traffic and taxes extra" if menu.room >= 34 else "VM + SSD · taxes extra")
            )
        notice_tone = "warn" if notice else "dim"
        if cursor is not None and not notice:
            if not setup_only and active_fit and active_fit["level"] in ("block", "danger"):
                notice = active_fit["reasons"][0]
                notice_tone = "bad"
            elif not setup_only and active_item in rental.MODELS:
                notice = rental.model_issue(active_item, row.vram, ui)
                if notice:
                    notice_tone = "bad"
            if active_item == PERSONAL:
                hint = "Use a single GGUF from a source you trust."
            elif active_item == UPLOAD:
                hint = "An exact copy of a listed model. P for other files."
        if not settings_row and not notice:
            hint = "S  Settings" if menu.room < 26 else "S  Settings · " + hint
        if height >= 7 or notice:
            if notice and notice_tone == "bad" and height >= 8:
                menu.row(p(d.fit("✕ " + notice, menu.room).rstrip(), "bad", True), "bad_bg", "bad")
            else:
                menu.notice(notice or hint, notice_tone if notice else "dim", 1)
            if not notice:
                menu.links(("S  Settings", "s"), ("P My GGUF", "p"), ("P for other files", "p"))
        clear_hint = "X  Clear    " if (setup_only and has_setup) else ""
        refresh_hint = "" if setup_only else "R  Refresh    "
        cta = ("Enter  Customize" if menu.room >= 38 else ("Enter  Use setup" if setup_only else "Enter  Setup")) if menu.room >= 29 else "Enter"
        menu.footer(
            cta,
            (["S  Settings    " + refresh_hint + "Esc  GPUs", "S  Settings    Esc", "S  Settings", "S Set"]
             if height < 7 or (notice and not settings_row) else []) + [
                f"{clear_hint}S  Fine-tune    U  Listed file    P  My GGUF    {refresh_hint}D  Theme    Esc  GPUs",
                f"{clear_hint}U  Listed file    P  My GGUF    {refresh_hint}D  Theme    Esc  GPUs",
                f"{clear_hint}↑↓  Move    P  My GGUF    {refresh_hint}D  Theme    Esc  GPUs",
                f"{clear_hint}P  My GGUF    {refresh_hint}D  Theme    Esc  GPUs",
                f"{clear_hint}{refresh_hint}D  Theme    Esc  GPUs",
                f"{clear_hint}D  Theme    Esc  GPUs",
                f"{clear_hint}Esc  GPUs",
                "Esc",
            ],
            blocked=False,
        )
        menu.links(("S  Settings", "s"), ("S  Fine-tune", "s"), ("S Set", "s"), ("U  Listed file", "u"),
                   ("P  My GGUF", "p"), ("X  Clear", "x"), ("D  Theme", "d"), ("Esc", "ESC"))
    return menu.finish()


# ---------------------------------------------------------------------------
# Unified Colab-Parity Step 2 Setup, Pareto Presets & 2-Column Fine-Tune UI
# ---------------------------------------------------------------------------

def _is_public_preview(d):
    return hasattr(d, "design")


def _vendor_label(row):
    if row is None:
        return "ToolsEnabled GPU Rentals"
    return "Vast.ai (Secure Cloud)" if getattr(row, "platform", "") == "vast" else "Nebius"


def _vendor_short(row):
    if row is None:
        return "GPU Rentals"
    return "Vast.ai" if getattr(row, "platform", "") == "vast" else "Nebius"


def _row_dims(row):
    vram = getattr(row, "vram", None) if row is not None else None
    ram = rental.host_ram_gib(row) if row is not None else None
    return vram, ram


def _effective_pool_for(model, cfg):
    raw_pool = int(cfg.get("kv_pool") or 0)
    if rental.shared_pool(model, cfg):
        return max(cfg["context"], raw_pool) if raw_pool > 0 else cfg["context"]
    return max(cfg["slots"] * cfg["context"], raw_pool) if raw_pool > 0 else cfg["slots"] * cfg["context"]


def _control_display(ctrl_key, state):
    cfg = state["settings"]
    model = state["model"]
    name = ctrl_key[5:]
    if name == "per_instance_ctx":
        return rental.setting_text("context", cfg["context"])
    if name == "slots":
        return str(cfg["slots"])
    if name == "idle_timeout":
        return "Off" if cfg["idle_timeout"] == 0 else f"{cfg['idle_timeout']}m"
    if name == "output_limit":
        return rental.setting_text("output_limit", cfg["output_limit"])
    if name == "instance_slots":
        return str(cfg["instance_slots"])
    if name == "engine":
        opts = rental.engine_options_for_model(model)
        lbl = rental.ENGINE_LABELS.get(rental.engine_for(model, cfg), "")
        return lbl if len(opts) > 1 else f"{lbl} [only option]"
    if name == "quant":
        if rental.engine_for(model, cfg) == "tesolo-v3":
            return "v3"
        variants = rental.model_variants_for(model)
        q = rental.model_quant_short(model)
        return q if len(variants) > 1 else f"{q} [locked]"
    if name == "engram":
        opts = rental.engram_options_for_model(model)
        cur = cfg.get("engram", "cpu" if "cpu" in opts else "gpu")
        lbl = "GPU VRAM" if cur == "gpu" else "CPU RAM"
        return lbl if len(opts) > 1 else f"{lbl} [locked]"
    if name == "ctx":
        return rental.setting_text("kv_pool", _effective_pool_for(model, cfg))
    if name == "kv_type":
        kt = cfg.get("kv_type", "auto")
        return rental.KV_LABELS.get(kt, kt)
    if name == "ram_kv_cache_gib":
        return rental.setting_text("ram_kv_cache_gib", cfg.get("ram_kv_cache_gib"))
    if name == "subagents":
        sub = int(cfg.get("subagents") or 0)
        return "0 (Solo)" if sub == 0 else f"{sub} concurrent"
    if name == "depth":
        dep = int(cfg.get("depth") or 0)
        return "auto (/reasoning)" if dep == 0 else f"Depth {dep}"
    if name == "spawn_depth":
        sd = int(cfg.get("spawn_depth") or 0)
        sub = int(cfg.get("subagents") or 0)
        return "0 (Solo)" if (sd == 0 or sub == 0) else f"Depth {sd}"
    if name == "parent_comp":
        pc = int(cfg.get("parent_comp") or 0)
        if pc <= 0:
            pc = max(12288, (int(cfg["context"] * 0.80) // 1024) * 1024)
        return f"{pc:,}"
    if name == "child_comp":
        sub = int(cfg.get("subagents") or 0)
        cc = int(cfg.get("child_comp") or 0)
        if sub == 0 or cc == 0:
            return "Off (Solo)"
        return f"{cc:,}"
    if name == "minutes":
        return f"{state['minutes']} min"
    if name == "timeout":
        t = int(cfg.get("timeout") or 0)
        return "Off" if t == 0 else f"{t}s"
    if name == "open":
        return rental.DESTINATIONS.get(state["open"], "API")
    return ""


def _grid_keys(state):
    """Engine shows only when the model has more than one engine to choose from."""
    if len(rental.engine_options_for_model(state["model"])) > 1:
        return FINETUNE_GRID_KEYS
    return tuple(k for k in FINETUNE_GRID_KEYS if k != "ctrl:engine")


def _setup_focus_rows(state):
    rows = [
        ("step:model", "Model"),
        ("step:instance_slots", "Windows"),
        *((k, CONTROLS[k[5:]]) for k in LIMIT_KEYS.values()),
    ]
    for cp in state["presets"]:
        rows.append((f"preset:{cp['id']}", cp["label"]))
    if state.get("finetune_expanded", True):
        for k in _grid_keys(state):
            rows.append((k, CONTROLS[k[5:]]))
    else:
        rows.append(("toggle:finetune", "Fine-tune"))
    rows.append(("btn:launch", "Launch"))
    return rows


def _focus_key(state):
    rows = _setup_focus_rows(state)
    idx = max(0, min(int(state.get("focus_idx") or 0), len(rows) - 1))
    state["focus_idx"] = idx
    return rows[idx][0]


def _set_focus(state, key):
    for i, (rk, _) in enumerate(_setup_focus_rows(state)):
        if rk == key:
            state["focus_idx"] = i
            return


def _start_settings(state, inst=None):
    """Fitted starting point for this GPU and model; everything after that is the user's customization."""
    vram, ram = _row_dims(state["row"])
    inst = max(1, int(inst or state["settings"].get("instance_slots") or 1))
    return dict(rental.default_nebius_preset_for(
        state["model"], vram=vram, ram=ram, instance_slots=inst, file_bytes=state.get("file_bytes"),
    )["settings"])


def _refresh_presets(state):
    # Presets are dropped from setup (owner, 2026-12-20): the screen is customization only.
    state["presets"] = []


def _active_preset_id(state, cfg=None):
    check_cfg = rental.checked_settings(cfg or state["settings"])
    for cp in state["presets"]:
        if cp["settings"] == check_cfg:
            return cp["id"]
    return None


def _apply_pareto_preset(state, pid):
    cp = next((p for p in state["presets"] if p["id"] == pid), None)
    if cp is None:
        return
    state["settings"] = dict(cp["settings"])
    state["toast"] = f"Selected {cp['label']} · fine-tune any setting below"
    state["toast_until"] = time.monotonic() + 2.5


def _cycle_pareto_preset(state, delta=1):
    plist = state["presets"]
    if not plist:
        return
    fk = _focus_key(state)
    cur_id = fk[7:] if fk.startswith("preset:") else _active_preset_id(state)
    cur_idx = next((i for i, p in enumerate(plist) if p["id"] == cur_id), -1)
    nxt = plist[(cur_idx + delta) % len(plist)]
    _apply_pareto_preset(state, nxt["id"])
    _set_focus(state, "preset:" + nxt["id"])


def _select_windows(state, count, *, keep_focus=False):
    count = max(1, int(count))
    old = state["settings"]
    prev_idle = old.get("idle_timeout", 15)
    prev_to = old.get("timeout", 0)
    state["settings"]["instance_slots"] = count
    if state["settings"]["slots"] < count:
        state["settings"]["slots"] = count
    state["settings"] = rental.checked_settings(state["settings"])
    _set_focus(state, "step:instance_slots")
    state["toast"] = f"{count} window{'s' if count != 1 else ''} · shared GPU"
    state["toast_until"] = time.monotonic() + 2.5


def _cycle_windows(state, delta=1, *, keep_focus=False):
    vram, _ = _row_dims(state["row"])
    opts = list(rental.valid_nebius_instance_slots(state["model"], vram))
    cur = state["settings"]["instance_slots"]
    idx = opts.index(cur) if cur in opts else (-1 if delta > 0 else 0)
    nxt = opts[(idx + delta) % len(opts)]
    _select_windows(state, nxt, keep_focus=keep_focus)


def _switch_model_inline(state, new_model, *, keep_focus=False):
    if new_model == state["model"] or new_model not in rental.MODELS:
        return
    row = state["row"]
    if row is not None and rental.model_issue(new_model, row.vram):
        need = rental.min_vram(new_model)
        state["toast"] = f"{short_model_badge(new_model, room=24)} requires {need} GB+ VRAM."
        state["toast_until"] = time.monotonic() + 3.0
        return
    state["model"] = new_model
    state["path"] = None
    state["file_bytes"] = None
    vram, ram = _row_dims(row)
    inst = state["settings"]["instance_slots"]
    valid_w = rental.valid_nebius_instance_slots(new_model, vram)
    if inst not in valid_w:
        inst = valid_w[-1]
    new_cfg = _start_settings(state, inst)
    new_cfg["idle_timeout"] = state["settings"].get("idle_timeout", 15)
    new_cfg["timeout"] = state["settings"].get("timeout", 0)
    state["settings"] = rental.checked_settings(new_cfg)
    _refresh_presets(state)
    _set_focus(state, "step:model" if keep_focus else "ctrl:engine")
    state["toast"] = f"Model → {short_model_badge(new_model, room=32)}"
    state["toast_until"] = time.monotonic() + 2.5


def _step_choice(seq, current, delta):
    if current in seq:
        return seq[(seq.index(current) + delta) % len(seq)]
    higher = [x for x in seq if x > current]
    lower = [x for x in seq if x < current]
    if delta > 0:
        return higher[0] if higher else seq[0]
    return lower[-1] if lower else seq[-1]


def _apply_engine(cfg, model, eng):
    """Switch engine and keep the pool meaning right: TESolo v3 shares one pool across all agents."""
    if eng == rental.runner_for_model(model):
        cfg.pop("engine", None)
        if rental.runner_for_model(model) != "llamacpp":
            cfg.pop("kv_pool", None)
        return
    cfg["engine"] = eng
    if eng == "tesolo-v3":
        cfg["kv_pool"] = max(cfg["context"], min(1048576, cfg["context"] * cfg["slots"]))
        if cfg.get("kv_type") not in ("q4_0", "q8_0", "f16"):
            cfg["kv_type"] = "q4_0"


def _adjust_control(state, ctrl_key, delta):
    cfg = dict(state["settings"])
    model = state["model"]
    if ctrl_key == "ctrl:per_instance_ctx":
        nxt = _step_choice(rental.CTX_STEPS, cfg["context"], delta)
        cfg["context"] = nxt
        if cfg.get("kv_pool", 0) and cfg["kv_pool"] < nxt:
            cfg["kv_pool"] = nxt
        if cfg["output_limit"] >= nxt:
            cfg["output_limit"] = max(4096, nxt // 2)
    elif ctrl_key == "ctrl:ctx":
        cur_pool = _effective_pool_for(model, cfg)
        nxt_pool = _step_choice(rental.CTX_STEPS, cur_pool, delta)
        if rental.shared_pool(model, cfg):
            cfg["kv_pool"] = nxt_pool
            if cfg["context"] > nxt_pool:
                cfg["context"] = nxt_pool
                if cfg["output_limit"] >= nxt_pool:
                    cfg["output_limit"] = max(4096, nxt_pool // 2)
        else:
            per_slot = max(4096, nxt_pool // max(1, cfg["slots"]))
            cfg["context"] = per_slot
            cfg.pop("kv_pool", None)
            if cfg["output_limit"] >= per_slot:
                cfg["output_limit"] = max(2048, per_slot // 2)
    elif ctrl_key == "ctrl:output_limit":
        allowed = [r for r in rental.REPLY_STEPS if r < cfg["context"]] or [max(1024, cfg["context"] // 2)]
        cfg["output_limit"] = _step_choice(tuple(allowed), cfg["output_limit"], delta)
    elif ctrl_key == "ctrl:slots":
        cfg["slots"] = max(1, min(256, cfg["slots"] + delta))
    elif ctrl_key == "ctrl:instance_slots":
        _cycle_windows(state, delta, keep_focus=True)
        return
    elif ctrl_key == "ctrl:idle_timeout":
        cfg["idle_timeout"] = _step_choice(rental.IDLE_STEPS, cfg["idle_timeout"], delta)
    elif ctrl_key == "ctrl:timeout":
        cfg["timeout"] = _step_choice(rental.TIMEOUT_STEPS, cfg["timeout"], delta)
    elif ctrl_key == "ctrl:minutes":
        state["minutes"] = _step_choice(rental.MINUTE_STEPS, state["minutes"], delta)
        return
    elif ctrl_key == "ctrl:open":
        modes = tuple(rental.DESTINATIONS)
        state["open"] = modes[(modes.index(state["open"]) + delta) % len(modes)]
        return
    elif ctrl_key == "ctrl:kv_type":
        opts = rental.kv_options_for_model(model)
        cur = cfg.get("kv_type", "auto")
        nxt = opts[(opts.index(cur) + delta) % len(opts)] if cur in opts else opts[0]
        rental.change_setting(cfg, "kv_type", nxt)
    elif ctrl_key == "ctrl:ram_kv_cache_gib":
        steps = rental.RAM_KV_CACHE_STEPS
        cur_v = cfg.get("ram_kv_cache_gib", -1)
        nxt = steps[(steps.index(cur_v) + delta) % len(steps)] if cur_v in steps else _step_choice(steps, cur_v, delta)
        rental.change_setting(cfg, "ram_kv_cache_gib", nxt)
    elif ctrl_key == "ctrl:engine":
        opts = rental.engine_options_for_model(model)
        if len(opts) <= 1:
            state["toast"] = "This model has one engine."
            state["toast_until"] = time.monotonic() + 2.2
            return
        cur = rental.engine_for(model, cfg)
        _apply_engine(cfg, model, opts[(opts.index(cur) + delta) % len(opts)])
    elif ctrl_key == "ctrl:engram":
        opts = rental.engram_options_for_model(model)
        if len(opts) <= 1:
            state["toast"] = "Weight placement is fixed to GPU VRAM for this runtime."
            state["toast_until"] = time.monotonic() + 2.2
            return
        cur = cfg.get("engram", "cpu")
        if cur == "auto":
            cur = "cpu"
        nxt = opts[(opts.index(cur) + delta) % len(opts)] if cur in opts else opts[0]
        rental.change_setting(cfg, "engram", nxt)
    elif ctrl_key == "ctrl:quant":
        variants = rental.model_variants_for(model)
        if len(variants) <= 1:
            state["toast"] = "Pinned release quantization · press M to switch models."
            state["toast_until"] = time.monotonic() + 2.4
            return
        nxt_m = variants[(variants.index(model) + delta) % len(variants)]
        _switch_model_inline(state, nxt_m, keep_focus=False)
        _set_focus(state, "ctrl:quant")
        return
    elif ctrl_key == "ctrl:subagents":
        cur_sub = int(cfg.get("subagents") or 0)
        nxt_sub = _step_choice(rental.SUBAGENT_STEPS, cur_sub, delta)
        rental.change_setting(cfg, "subagents", nxt_sub)
        need_slots = cfg["instance_slots"] * (1 + nxt_sub)
        if nxt_sub > 0:
            cfg["slots"] = max(cfg["slots"], need_slots)
            if not cfg.get("spawn_depth"):
                cfg["spawn_depth"] = 1
            if not cfg.get("child_comp"):
                cfg["child_comp"] = max(8192, (cfg["context"] // 2 // 1024) * 1024)
        else:
            cfg.pop("spawn_depth", None)
            cfg.pop("child_comp", None)
    elif ctrl_key == "ctrl:depth":
        cur_d = int(cfg.get("depth") or 0)
        rental.change_setting(cfg, "depth", _step_choice(rental.DEPTH_STEPS, cur_d, delta))
    elif ctrl_key == "ctrl:spawn_depth":
        if not int(cfg.get("subagents") or 0):
            state["toast"] = "Raise Subagents above 0 first to enable nested spawn depth."
            state["toast_until"] = time.monotonic() + 2.4
            return
        cur_sd = int(cfg.get("spawn_depth") or 0)
        rental.change_setting(cfg, "spawn_depth", _step_choice(rental.SPAWN_DEPTH_STEPS, cur_sd, delta))
    elif ctrl_key == "ctrl:parent_comp":
        comp_steps = tuple(sorted({max(8192, int(c * r) // 1024 * 1024) for c in (cfg["context"],) for r in (0.5, 0.65, 0.75, 0.8, 0.85, 0.9)} | {s for s in rental.CTX_STEPS if s < cfg["context"]})) or (16384,)
        cur_pc = int(cfg.get("parent_comp") or max(12288, (int(cfg["context"] * 0.80) // 1024) * 1024))
        rental.change_setting(cfg, "parent_comp", _step_choice(comp_steps, cur_pc, delta))
    elif ctrl_key == "ctrl:child_comp":
        if not int(cfg.get("subagents") or 0):
            state["toast"] = "Raise Subagents above 0 first to set worker compaction budget."
            state["toast_until"] = time.monotonic() + 2.4
            return
        c_steps = (0, *(s for s in rental.CTX_STEPS if s <= cfg["context"]))
        cur_cc = int(cfg.get("child_comp") or 0)
        rental.change_setting(cfg, "child_comp", _step_choice(c_steps, cur_cc, delta))
    state["settings"] = rental.checked_settings(cfg)


def _open_value_chooser(state, field):
    """Build Colab-identical Menu.choices state (list + live type-any-value)."""
    cfg = state["settings"]
    model = state["model"]
    title = CONTROLS.get(field[5:], "Value")
    note = CONTROL_NOTES.get(field, "")
    numbers = None
    values = []
    cur_val = None

    if field == "ctrl:per_instance_ctx":
        cur_val = cfg["context"]
        numbers = list(rental.CTX_STEPS)
        if cur_val not in numbers:
            numbers = sorted(set(numbers) | {cur_val})
        values = [(f"{rental.setting_text('context', v)}   ·   {v:,} tokens", v) for v in numbers]
    elif field == "ctrl:ctx":
        cur_val = _effective_pool_for(model, cfg)
        numbers = list(rental.CTX_STEPS)
        if cur_val not in numbers:
            numbers = sorted(set(numbers) | {cur_val})
        values = [(f"{rental.setting_text('kv_pool', v)}   ·   {v:,} pool tokens", v) for v in numbers]
    elif field == "ctrl:output_limit":
        cur_val = cfg["output_limit"]
        numbers = list(rental.REPLY_STEPS)
        if cur_val not in numbers:
            numbers = sorted(set(numbers) | {cur_val})
        values = [(f"{rental.setting_text('output_limit', v)}   ·   {v:,} tokens / call", v) for v in numbers]
    elif field == "ctrl:slots":
        cur_val = cfg["slots"]
        numbers = sorted({1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 50, 64, 96, 128, 256, cur_val})
        values = [(f"{v} concurrent {'slot' if v == 1 else 'slots'}", v) for v in numbers]
    elif field == "ctrl:instance_slots":
        cur_val = cfg["instance_slots"]
        vram, _ = _row_dims(state["row"])
        numbers = sorted(set(rental.valid_nebius_instance_slots(model, vram)) | {1, 2, 3, 4, 6, 8, 12, 16, cur_val})
        values = [(f"{v} shared {'window / lead' if v == 1 else 'windows / leads'}", v) for v in numbers]
    elif field == "ctrl:idle_timeout":
        cur_val = cfg["idle_timeout"]
        numbers = list(rental.IDLE_STEPS)
        if cur_val not in numbers:
            numbers = [*sorted(set(n for n in numbers if n > 0) | ({cur_val} if cur_val > 0 else set())), 0]
        values = [("Off   ·   Keep running until rental auto-stop" if v == 0 else f"{v} min idle auto-stop", v) for v in numbers]
    elif field == "ctrl:timeout":
        cur_val = cfg["timeout"]
        numbers = list(rental.TIMEOUT_STEPS)
        if cur_val not in numbers:
            numbers = [0, *sorted(set(n for n in numbers if n > 0) | ({cur_val} if cur_val > 0 else set()))]
        values = [("Off   ·   No per-turn timer" if v == 0 else f"{v} seconds per turn", v) for v in numbers]
    elif field == "ctrl:minutes":
        cur_val = state["minutes"]
        numbers = sorted(set(rental.MINUTE_STEPS) | {cur_val})
        values = [(f"{v} minutes ({v / 60.0:g}h)" if v >= 60 else f"{v} minutes", v) for v in numbers]
    elif field == "ctrl:subagents":
        cur_val = int(cfg.get("subagents") or 0)
        numbers = sorted(set(rental.SUBAGENT_STEPS) | {cur_val})
        values = [("0   ·   Solo (no subagents)" if v == 0 else f"{v} concurrent worker{'s' if v != 1 else ''} / window", v) for v in numbers]
    elif field == "ctrl:depth":
        cur_val = int(cfg.get("depth") or 0)
        numbers = sorted(set(rental.DEPTH_STEPS) | {cur_val})
        values = [("Auto   ·   Follow /reasoning", 0) if v == 0 else (f"Depth {v}", v) for v in numbers]
    elif field == "ctrl:spawn_depth":
        cur_val = int(cfg.get("spawn_depth") or 0)
        numbers = sorted(set(rental.SPAWN_DEPTH_STEPS) | {cur_val})
        values = [("0   ·   No nested worker spawns", 0) if v == 0 else (f"Depth {v}", v) for v in numbers]
    elif field == "ctrl:parent_comp":
        cur_val = int(cfg.get("parent_comp") or max(12288, (int(cfg["context"] * 0.80) // 1024) * 1024))
        numbers = sorted({s for s in rental.CTX_STEPS if s <= max(cfg["context"], cur_val)} | {cur_val})
        values = [(f"{rental.setting_text('parent_comp', v)}   ·   {v:,} tokens", v) for v in numbers]
    elif field == "ctrl:child_comp":
        cur_val = int(cfg.get("child_comp") or 0)
        numbers = [0, *sorted({s for s in rental.CTX_STEPS if s <= max(cfg["context"], cur_val)} | ({cur_val} if cur_val > 0 else set()))]
        values = [("Off   ·   Solo / automatic", 0) if v == 0 else (f"{rental.setting_text('child_comp', v)}   ·   {v:,} tokens", v) for v in numbers]
    elif field == "ctrl:kv_type":
        cur_val = cfg.get("kv_type", "auto")
        opts = rental.kv_options_for_model(model)
        values = [(rental.KV_LABELS.get(k, k), k) for k in opts]
    elif field == "ctrl:ram_kv_cache_gib":
        cur_val = cfg.get("ram_kv_cache_gib", -1)
        numbers = list(rental.RAM_KV_CACHE_STEPS)
        if cur_val not in numbers:
            numbers = [-1, *sorted(set(v for v in numbers if v >= 0) | {int(cur_val)})]
        values = [
            ("Auto   ·   4 GiB default (honors host RAM cap)", -1) if v == -1 else (
                ("0 GiB   ·   Off (disable host RAM KV cache)", 0) if v == 0 else
                (f"{v} GiB   ·   {v * 1024:,} MiB host RAM KV cache", v)
            )
            for v in numbers
        ]
    elif field == "ctrl:engine":
        opts = rental.engine_options_for_model(model)
        cur_val = rental.engine_for(model, cfg)
        values = [
            (f"{rental.ENGINE_LABELS[k]}   ·   " + ("our paged-KV engine · many agents per GPU" if k == "tesolo-v3" else "stock runtime"), k)
            for k in opts
        ]
    elif field == "ctrl:engram":
        opts = rental.engram_options_for_model(model)
        cur_val = cfg.get("engram", opts[0])
        if cur_val == "auto":
            cur_val = opts[0]
        values = [
            ("CPU RAM   ·   Lazy mmap (keeps Engram table in host RAM)" if k == "cpu" else "GPU VRAM   ·   Preload full weights (--no-mmap)", k)
            for k in opts
        ]
    elif field == "ctrl:quant":
        variants = rental.model_variants_for(model)
        if len(variants) > 1:
            cur_val = model
            values = [(f"{rental.model_quant_short(m)}   ·   {rental.model_label(m, 56)}", m) for m in variants]
        else:
            cur_val = model
            values = [(f"{rental.model_quant_short(model)}   ·   Pinned release (press M for all models)", model)]
    elif field == "ctrl:open":
        cur_val = state["open"]
        values = [(f"{lbl}   ·   --open {k}", k) for k, lbl in rental.DESTINATIONS.items()]
    else:
        return

    idx = next((i for i, (_, v) in enumerate(values) if v == cur_val), 0)
    state["chooser"] = {
        "field": field,
        "title": title,
        "note": note,
        "base_values": values,
        "values": list(values),
        "numbers": numbers,
        "current": cur_val,
        "index": idx,
        "query": "",
        "miss": False,
    }


def _parse_chooser_query(field, query):
    q = query.strip()
    if not q:
        return None
    map_key = {
        "ctrl:per_instance_ctx": "context",
        "ctrl:ctx": "kv_pool",
        "ctrl:ram_kv_cache_gib": "ram_kv_cache_gib",
        "ctrl:output_limit": "output_limit",
        "ctrl:slots": "slots",
        "ctrl:instance_slots": "instance_slots",
        "ctrl:idle_timeout": "idle_timeout",
        "ctrl:timeout": "timeout",
        "ctrl:subagents": "subagents",
        "ctrl:depth": "depth",
        "ctrl:spawn_depth": "spawn_depth",
        "ctrl:parent_comp": "parent_comp",
        "ctrl:child_comp": "child_comp",
    }.get(field)
    if field == "ctrl:minutes":
        return minutes(q)
    if map_key:
        return rental.setting_value(map_key, q)
    return None


def _sync_chooser_query(chooser):
    base = chooser["base_values"]
    q = chooser["query"].strip()
    chooser["miss"] = False
    if not q:
        chooser["values"] = list(base)
        chooser["index"] = next((i for i, (_, v) in enumerate(base) if v == chooser["current"]), 0)
        return
    if chooser["numbers"] is not None:
        try:
            typed_v = _parse_chooser_query(chooser["field"], q)
        except ValueError:
            typed_v = None
        if typed_v is not None:
            exact_idx = next((i for i, (_, v) in enumerate(base) if v == typed_v), None)
            if exact_idx is not None:
                chooser["values"] = list(base)
                chooser["index"] = exact_idx
            else:
                lbl = (
                    f"Custom   ·   {rental.setting_text('context', typed_v)} ({typed_v:,})"
                    if chooser["field"] in ("ctrl:per_instance_ctx", "ctrl:ctx", "ctrl:output_limit", "ctrl:parent_comp", "ctrl:child_comp")
                    else (
                        f"Custom   ·   {rental.setting_text('ram_kv_cache_gib', typed_v)} ({max(0, typed_v) * 1024:,} MiB)"
                        if chooser["field"] == "ctrl:ram_kv_cache_gib"
                        else f"Custom   ·   {typed_v:,}"
                    )
                )
                chooser["values"] = [*base, (lbl, typed_v)]
                chooser["index"] = len(chooser["values"]) - 1
            return
    matches = [(lbl, val) for lbl, val in base if q.lower() in lbl.lower()]
    if matches:
        chooser["values"] = matches
        chooser["index"] = 0
    else:
        chooser["values"] = list(base)
        chooser["miss"] = True


def _apply_chooser_value(state, field, val):
    cfg = dict(state["settings"])
    if field == "ctrl:minutes":
        state["minutes"] = int(val)
        return
    if field == "ctrl:open":
        state["open"] = str(val)
        return
    if field == "ctrl:quant":
        if val in rental.MODELS and val != state["model"]:
            _switch_model_inline(state, val, keep_focus=False)
            _set_focus(state, "ctrl:quant")
        return
    if field == "ctrl:instance_slots":
        if int(val) in rental.valid_nebius_instance_slots(state["model"], _row_dims(state["row"])[0]):
            _select_windows(state, int(val), keep_focus=True)
        else:
            cfg["instance_slots"] = int(val)
            state["settings"] = rental.checked_settings(cfg)
            _refresh_presets(state)
        return
    if field == "ctrl:per_instance_ctx":
        cfg["context"] = int(val)
        if cfg.get("kv_pool", 0) and cfg["kv_pool"] < int(val):
            cfg["kv_pool"] = int(val)
    elif field == "ctrl:ctx":
        if rental.runner_for_model(state["model"]) == "llamacpp":
            cfg["kv_pool"] = int(val)
        else:
            cfg["context"] = max(1024, int(val) // max(1, cfg["slots"]))
            cfg.pop("kv_pool", None)
    elif field == "ctrl:subagents":
        rental.change_setting(cfg, "subagents", int(val))
        if int(val) > 0:
            cfg["slots"] = max(cfg["slots"], cfg["instance_slots"] * (1 + int(val)))
    else:
        key_name = field[5:]
        rental.change_setting(cfg, key_name, val)
    state["settings"] = rental.checked_settings(cfg)


def _preview_state_for_chooser(state):
    chooser = state["chooser"]
    if chooser.get("miss") or not chooser["values"]:
        return state["model"], state["settings"], state["minutes"]
    _, val = chooser["values"][min(chooser["index"], len(chooser["values"]) - 1)]
    clone = {
        "row": state["row"],
        "model": state["model"],
        "path": state["path"],
        "file_bytes": state.get("file_bytes"),
        "settings": dict(state["settings"]),
        "minutes": state["minutes"],
        "open": state["open"],
        "presets": state["presets"],
    }
    try:
        _apply_chooser_value(clone, chooser["field"], val)
    except ValueError:
        pass
    return clone["model"], clone["settings"], clone["minutes"]


def _evaluate_state(state, *, model_override=None, settings_override=None, minutes_override=None):
    row = state["row"]
    vram, ram = _row_dims(row)
    m = model_override or state["model"]
    cfg = settings_override or state["settings"]
    mins = minutes_override if minutes_override is not None else state["minutes"]
    return rental.evaluate_nebius_config(
        m,
        cfg,
        vram=vram,
        ram=ram,
        gpu_label=getattr(row, "label", "") if row is not None else "",
        minutes_val=mins,
        tier=getattr(row, "tier", "on_demand") if row is not None else "on_demand",
        evict_30d_pct=getattr(row, "evict_30d_pct", -1.0) if row is not None else -1.0,
        file_bytes=state.get("file_bytes"),
    )


def _keycap_chords(ui, chords, active=False, back="panel", tone="blue"):
    if hasattr(ui, "keycap_chords"):
        return ui.keycap_chords(chords, active=active, back=back, tone=tone)
    parts = [s.strip() for s in str(chords).split(" / ") if s.strip()]
    if not parts:
        return ""
    sep = ui.bg[back] + ui.fg["dim"] + "\033[22m / "
    caps = [
        ui.keycap(pt, active=active, back=back, tone=tone) if hasattr(ui, "keycap") else ui.paint(pt, tone, True)
        for pt in parts
    ]
    return sep.join(caps) + ui.bg[back]


def _highlight_query(ui, text, query, tone="body", bold=False, match_tone="blue", back="panel"):
    if hasattr(ui, "highlight_query"):
        try:
            return ui.highlight_query(text, query, tone=tone, bold=bold, match_tone=match_tone, back=back)
        except TypeError:
            # Older terminal modules take no match_tone; typing a value must never crash setup.
            return ui.highlight_query(text, query, tone=tone, bold=bold, back=back)
    q = (query or "").strip().lower()
    if not q:
        return ui.paint(text, tone, bold)
    low = text.lower()
    pos = low.find(q)
    if pos < 0:
        return ui.paint(text, tone, bold)
    end = pos + len(q)
    out = ""
    if pos > 0:
        out += ui.paint(text[:pos], tone, bold)
    out += ui.bg.get("chip_on", ui.bg[back]) + ui.paint(text[pos:end], match_tone, True) + ui.bg[back]
    if end < len(text):
        out += ui.paint(text[end:], tone, bold)
    return out


def choices_frame(d, state, nav):
    """Colab-identical Menu.choices value picker with live type-any-value and VRAM/RAM bars."""
    cols, height = d.size()
    mode = d.preference(cloud.picker_home())
    menu = d.Menu(cols, height, mode, "Tuning", "Values")
    menu.nav = nav
    p, w = menu.paint, menu.room
    chooser = state["chooser"]
    vals = chooser["values"]
    index = min(chooser["index"], max(0, len(vals) - 1))
    chooser["index"] = index
    menu.pair(p(chooser["title"], "ink", True), p(f"{index + 1} / {len(vals)}", "teal", True), "raised")
    query = chooser.get("query") or ""
    if query:
        custom = chooser["numbers"] is not None and index >= len(chooser["base_values"])
        hint = "No match" if chooser.get("miss") else ("Set" if custom else "Find")
        ctrl_u = menu.styled_shortcuts("Ctrl+U  Clear", back="base", base_tone="dim") if hasattr(menu, "styled_shortcuts") else p("Ctrl+U  Clear", "dim")
        menu.pair(p(d.fit(f"{hint}   {query}▏", max(8, w - 16)), "warn" if chooser.get("miss") else "blue", True), ctrl_u, "base")
        menu.links(("Ctrl+U  Clear", "CTRL_U"))
    elif height >= 15 and chooser.get("note"):
        menu.notice(chooser["note"], "body", min(2, max(1, height - 12)))
    field = chooser["field"]
    if chooser["numbers"] is not None and height >= 11:
        is_tok = field in ("ctrl:per_instance_ctx", "ctrl:ctx", "ctrl:output_limit", "ctrl:parent_comp", "ctrl:child_comp")
        guide = (
            "Type tokens (e.g. 96K, 256K, 1M)" if is_tok
            else "Type minutes · 0 = Off" if field == "ctrl:idle_timeout"
            else "Type seconds · 0 = Off" if field == "ctrl:timeout"
            else "Type rental minutes" if field == "ctrl:minutes"
            else "Type a whole number"
        )
        if d.cells(guide) > w:
            guide = "Type value"
        unit_hint = p("K = 1,024   M = 1,048,576", "dim") if (is_tok and w >= 56) else ""
        menu.pair(p(guide, "blue", True), unit_hint, "base")

    pm, pcfg, pmins = _preview_state_for_chooser(state)
    est = _evaluate_state(state, model_override=pm, settings_override=pcfg, minutes_override=pmins)
    show_mem = est["known"] and field not in ("ctrl:timeout", "ctrl:open") and height >= 14
    reserve = 3 + (3 if show_mem else 0) + int(bool(est["hard_oom"]) and show_mem)
    count = max(1, height - len(menu.lines) - reserve)
    chooser["page"] = count
    vis_opts = d.window(vals, index, count)
    opt_start = len(menu.lines)
    for i, (label, val) in vis_opts:
        on = i == index
        row_shade = "focus" if on else "panel"
        is_cur = val == chooser["current"]
        shown_lbl = label
        if d.cells(shown_lbl) > max(1, w - 4) and "   ·   " in shown_lbl:
            shown_lbl = shown_lbl.replace("   ·   ", " · ")
        fitted = d.fit(shown_lbl, max(1, w - 4))
        lbl_view = (
            _highlight_query(menu, fitted, query, tone="ink" if on else "body", bold=on, back=row_shade)
            if query
            else p(fitted, "ink" if on else "body", on)
        )
        menu.row(
            p("▸ " if on else "  ", "blue", True) + p("● " if is_cur else "  ", "good", True) + lbl_view,
            row_shade,
            "blue" if on else ("good" if is_cur else None),
        )
        menu.bind(f"pick:{i}", anchor=on)
    if hasattr(menu, "scroll_rail") and vis_opts:
        menu.scroll_rail(opt_start, len(vis_opts), len(vals), vis_opts[0][0], count)
    if show_mem:
        c_risk = "bad" if est["hard_oom"] else ("warn" if est["risk_level"] == "possible_crash" else "good")
        c_pill = (
            menu.pill("✕ OOM" if c_risk == "bad" else ("▲ Tight" if c_risk == "warn" else "● Safe"),
                      c_risk, fill="pill_" + c_risk, back="raised", bold=True)
            if (hasattr(menu, "pill") and w >= 52)
            else ""
        )
        m_hdr = p("Memory estimate", "ink", True) + (menu.bg["raised"] + "  " + c_pill if c_pill else "")
        menu.pair(m_hdr, p(f"⚡ ~{est['solo_tps']} tok/s", "teal", True), "raised")
        for m_lbl, m_key, g_tone in (("VRAM", "vram_pct", "thermal"), ("RAM", "ram_pct", "ram")):
            val_pct = est[m_key]
            b_tone = "bad" if val_pct > 100 else ("warn" if val_pct >= 96 else g_tone)
            p_tone = "bad" if val_pct > 100 else ("warn" if val_pct >= 96 else "ink")
            bar_w = max(2, w - 15)
            bar_s = menu.grad_meter(val_pct, bar_w, tone=b_tone, shade="panel", tick=95) if hasattr(menu, "grad_meter") else menu.meter(val_pct, bar_w, b_tone)
            menu.row(p(f"{m_lbl:<6}", "ink", True) + bar_s + p(f"{val_pct:8.1f}%", p_tone, True))
        if est["hard_oom"]:
            menu.row(p(d.fit("✕ Over memory capacity · try FP8/Q8_0/Q4_0 KV, fewer slots or smaller context", w).rstrip(), "bad", True), "bad_bg", "bad")
    action = "Type a value" if chooser["numbers"] is not None else "Type to filter"
    menu.footer(
        "Check value" if chooser.get("miss") else "Enter  Set value",
        [f"{action}    ↑↓  Browse    Esc  Cancel", f"{action}    Esc  Cancel", "Esc  Cancel", "Esc"],
        blocked=bool(chooser.get("miss")),
    )
    return menu.finish()


def memory_frame(d, state, nav):
    """Colab-identical Menu.memory critical OOM gate before proceeding to Review."""
    cols, height = d.size()
    mode = d.preference(cloud.picker_home())
    menu = d.Menu(cols, height, mode, "Memory estimate", "Setup")
    menu.nav = nav
    p, w = menu.paint, menu.room
    e = _evaluate_state(state)
    menu.row(p(d.fit("✕ CRITICAL OOM WARNING — THIS SETUP WILL LIKELY CRASH", w).rstrip(), "bad", True), "bad_bg", "bad")
    menu.pair(p("Memory", "ink", True), p("Estimated use / capacity", "dim"), "raised")
    for label, used, total, g_tone in (
        ("GPU VRAM", e["max_vram_gib"], e["vram_cap_gib"], "thermal"),
        ("System RAM", e["host_ram_gib"], e["ram_cap_gib"], "ram"),
    ):
        role = "bad" if used > total else "good"
        pct = (100.0 * used / total) if total else 0.0
        if w >= 54 and hasattr(menu, "grad_meter"):
            bar_w = min(24, max(6, w - 34))
            bar = menu.grad_meter(pct, bar_w, tone="bad" if used > total else g_tone, shade="panel", tick=95)
            menu.pair(p(f"{label:<12}", "ink", True) + bar, p(f"{used:.1f} / {total:.1f} GiB", role, True))
        else:
            menu.pair(p(label, "ink", True), p(f"{used:.1f} / {total:.1f} GiB", role, True))
    menu.row(p(d.fit(
        f"{d.tokens(e['per_instance_ctx'])} per window · {d.tokens(e['effective_pool'])} pool · {e['slots']} concurrent slots",
        w,
    ).rstrip(), "teal", True))
    if height >= 16:
        menu.gap()
    for reason in (e["critical_warnings"] or ["Estimated memory exceeds GPU/RAM capacity."])[:2]:
        menu.notice(reason, "bad" if height < 14 else "body", 2)
    menu.notice(f"▲ {_vendor_short(state.get('row'))} bills GPU & SSD time from boot even if the model crashes on load.", "warn", 2)
    menu.footer(
        "Enter  Edit settings",
        ["F  Try anyway (risk crash)    Esc  Back", "F  Try anyway", "Esc  Back"],
    )
    menu.links(("F  Try anyway (risk crash)", "f"), ("F  Try anyway", "f"), ("Esc  Back", "ESC"))
    return menu.finish()


def help_frame(d, state, nav):
    """Colab-identical 2-column grouped keyboard shortcuts cheat-sheet."""
    cols, height = d.size()
    mode = d.preference(cloud.picker_home())
    ui = d.Surface(max(12, min(cols - 2, 126)), mode)
    ui.nav = nav
    p, w = ui.paint, ui.room
    ui.header(2, "Instance Manager › Shortcuts" if w >= 76 else "Instance Manager")
    groups = [
        ("Model & Limits", "teal", [
            ("M", "Switch model or GGUF"),
            ("I", "Cycle shared windows / leads"),
            ("F2", "Context limit per window"),
            ("F3", "Concurrent GPU requests"),
            ("F4", "Idle auto-stop minutes · 0 off"),
            ("F5", "Custom window / lead count"),
            ("F6", "Reply token limit per call"),
            ("U", "Reset to fitted starting point"),
        ]),
        ("Fine-Tune & Review", "blue", [
            ("T", "Show or fold 2-column fine-tune"),
            ("← →", "Adjust focused tuning value"),
            ("V / click", "Open value picker or type exact"),
            ("Tab", "Jump to next section"),
            ("O", "Cycle TESolo / TEHarness / API"),
            ("R", "Refresh live vendor USD/h quote"),
            ("D", "Cycle light / dark / auto theme"),
            ("Enter", "Apply setup and continue"),
            ("Esc", "Return to model list"),
        ]),
    ]
    entries = [(k, desc, gn, gt) for gn, gt, items in groups for k, desc in items]
    pos = int(state.get("help_index") or 0) % len(entries)
    state["help_count"] = len(entries)
    ui.pair(p("Keyboard shortcuts · Step 2 Setup", "ink", True), p(ui.theme_label(), "blue", True), "base")
    if w >= 86 and height >= 19:
        left_rows = [("hdr", groups[0][0], groups[0][1], -1)] + [("item", k, desc, idx) for idx, (k, desc) in enumerate(groups[0][2])]
        right_rows = [("hdr", groups[1][0], groups[1][1], -1)] + [("item", k, desc, len(groups[0][2]) + idx) for idx, (k, desc) in enumerate(groups[1][2])]
        total_grid = max(len(left_rows), len(right_rows))
        half_w = (w - 3) // 2
        right_w = w - 3 - half_w
        div = ui.bg["panel"] + ui.xfg["edge"] + " │ "

        def _cell(rec, cw):
            if not rec:
                return ui.bg["panel"] + (" " * cw), None
            kind, a, b, idx_i = rec
            if kind == "hdr":
                hl = p("▍ " + a + " ", b, True)
                return ui.bg["raised"] + hl + ui.xfg["edge"] + ("─" * max(0, cw - d.cells(hl))) + ui.bg["raised"], None
            on = idx_i == pos
            sh = "focus" if on else "panel"
            kv = _keycap_chords(ui, a, active=on, back=sh, tone="blue")
            kv_pad = kv + ui.bg[sh] + (" " * max(1, 11 - d.cells(kv)))
            dv = p(d.fit(b, max(4, cw - d.cells(kv_pad) - 1)).rstrip(), "ink" if on else "body", on)
            body = ui.bg[sh] + kv_pad + dv
            return body + ui.bg[sh] + (" " * max(0, cw - d.cells(body))), (idx_i, on)

        for ri in range(min(total_grid, max(1, height - 6))):
            ls, lb = _cell(left_rows[ri] if ri < len(left_rows) else None, half_w)
            rs, rb = _cell(right_rows[ri] if ri < len(right_rows) else None, right_w)
            ui.row(ls + div + rs, "panel")
            if lb is not None:
                ui.bind(f"help:{lb[0]}", 0, half_w, anchor=lb[1])
            if rb is not None:
                ui.bind(f"help:{rb[0]}", half_w + 3, right_w, anchor=rb[1])
    else:
        vis_n = max(1, height - 5)
        for i, (k, desc, _, _) in d.window(entries, pos, vis_n):
            on = i == pos
            sh = "focus" if on else "panel"
            kc = (ui.keycap(k, active=on, back=sh, tone="blue") if hasattr(ui, "keycap") else p(k, "blue", True))
            pad = max(1, 11 - d.cells(k))
            ui.row(kc + ui.bg[sh] + (" " * pad) + p(d.fit(desc, max(1, w - 11)), "ink" if on else "body", on), sh, "blue" if on else None)
            ui.bind(f"help:{i}", anchor=on)
    ui.footer("Esc  Return", ["?  Close help", "Esc"])
    return ui.frame(cols, height)


def _render_capacity_tiles(d, ui, state, est, focus_key):
    """Exact 4-tile Colab capacity bar: F2 Context | F3 Slots | F4 Idle | F6 Reply."""
    p, w = ui.paint, ui.room
    cfg = state["settings"]
    ctx = cfg["context"]
    pool = est["effective_pool"]
    slots = cfg["slots"]
    idle = cfg["idle_timeout"]
    reply = cfg["output_limit"]
    windows = max(1, cfg["instance_slots"])
    demand = windows * (1 + int(cfg.get("subagents") or 0))
    waiting = slots < demand
    metered = idle == 0
    stop_full = "Off · Metered" if idle == 0 else f"{idle}m auto-stop"
    stop_mid = "Off" if idle == 0 else f"{idle} min"
    slot_full = f"{slots} · {demand - slots} may wait" if waiting else f"{slots} request{'s' if slots != 1 else ''} at once"
    values = [
        ("Context limit", "Context", "Ctx", [f"{ctx:,} tokens / window", f"{d.tokens(ctx)} / window", f"{ctx:,} tokens", d.tokens(ctx)]),
        ("Concurrent slots", "Slots", "Req", [slot_full, f"{slots} · queue" if waiting else f"{slots} slots", str(slots)]),
        ("Idle timeout", "Idle", "Min", [stop_full, stop_mid, f"{idle}m" if idle else "Off"]),
        ("Reply limit", "Reply", "Out", [f"{d.tokens(reply)} / call", d.tokens(reply)]),
    ]
    roles = (
        "warn" if ctx > pool else "teal",
        "warn" if waiting else "ink",
        "warn" if metered else "ink",
        "warn" if reply >= ctx else "teal",
    )
    fields = list(LIMIT_KEYS.items())
    if w < 46 and d.size()[1] < 17 and w >= 20:
        shorts = (("Ctx", d.tokens(ctx)), ("Slots", str(slots)), ("Idle", f"{idle}m" if idle else "Off"), ("Reply", d.tokens(reply)))
        for offset in (0, 2):
            parts = []
            spans = ((w - 1) // 2, w // 2)
            for i, span in enumerate(spans, offset):
                k_lbl, fld = fields[i]
                st, num = shorts[i]
                nm = k_lbl + " " + st if (4 + d.cells(st) + d.cells(num) <= span) else k_lbl
                on = focus_key == fld
                parts.append(ui.bg["focus" if on else "raised"] + p(d.fit(nm, max(2, span - d.cells(num))), "blue", True) + p(d.fit(num, min(span, d.cells(num))), roles[i], True))
            ui.row((ui.bg["raised"] + p("│", "rule")).join(parts), "raised")
            ui.bind(fields[offset][0], 0, spans[0], anchor=(focus_key == fields[offset][1]))
            ui.bind(fields[offset + 1][0], spans[0] + 1, spans[1], anchor=(focus_key == fields[offset + 1][1]))
        return
    if w >= 74:
        extra = w - 74
        spans = [18 + int(extra * 0.4), 21 + int(extra * 0.24), 17 + int(extra * 0.2)]
        spans.append(w - 3 - sum(spans))
    elif w >= 46:
        spans = [int(w * 0.29), int(w * 0.23), int(w * 0.21)]
        spans.append(w - 3 - sum(spans))
    else:
        spans = [(w - 1) // 2, w // 2]
    for offset in range(0, len(fields), len(spans)):
        for detail in (False, True):
            parts = []
            for i, span in enumerate(spans, offset):
                k_lbl, fld = fields[i]
                on = focus_key == fld
                tile_bg = "focus" if on else "raised"
                space = max(1, span - 2)
                choices = values[i][3] if detail else values[i][:3]
                room = space if detail else max(0, space - 3)
                tail = " "
                if not detail and room + 1 == d.cells(choices[0]):
                    room += 1
                    tail = ""
                txt = next((s for s in choices if d.cells(s) <= room), choices[-1])
                if detail:
                    val_s = p(d.fit(txt, space), roles[i], True)
                else:
                    kc = ui.keycap(k_lbl, active=on, back=tile_bg, tone="blue") if hasattr(ui, "keycap") else p(k_lbl, "blue", True)
                    val_s = kc + ui.bg[tile_bg] + " " + p(d.fit(txt, room), "ink" if on else "body", on)
                parts.append(ui.bg[tile_bg] + " " + val_s + tail)
            ui.row((ui.bg["raised"] + ui.xfg["edge"] + "│").join(parts), "raised")
            start_x = 0
            for span, (k_lbl, fld) in zip(spans, fields[offset:]):
                ui.bind(k_lbl, start_x, span, anchor=(focus_key == fld))
                start_x += span + 1


def setup_frame(d, state, nav, *, snapshot=None):
    """Render Nebius Step 2 Setup with Colab's exact Preset & Fine-Tune layout."""
    if state.get("memory_review"):
        return memory_frame(d, state, nav)
    if state.get("chooser"):
        return choices_frame(d, state, nav)
    if state.get("key_help"):
        return help_frame(d, state, nav)

    cols, height = d.size()
    mode = d.preference(cloud.picker_home())
    ui = d.Surface(max(12, min(cols - 2, 126)), mode)
    ui.nav = nav
    f = _focus_key(state)
    ui.focus = f
    p, w = ui.paint, ui.room
    row = state["row"]
    setup_only = row is None
    public_prev = _is_public_preview(d)

    # Preview focused Pareto preset live while arrowing through the preset table (Colab parity).
    active_pid = _active_preset_id(state)
    preview_cp = None
    if f.startswith("preset:") and f[7:] != active_pid:
        preview_cp = next((cp for cp in state["presets"] if cp["id"] == f[7:]), None)
    eff_state = dict(state, settings=preview_cp["settings"]) if preview_cp else state
    cfg = eff_state["settings"]
    est = _evaluate_state(eff_state)
    fit = est["fit"]

    tight = height <= 15
    v_label = _vendor_label(row)
    v_short = _vendor_short(row)
    section = "ToolsEnabled GPU Rentals · Preview" if public_prev else f"ToolsEnabled GPU Rentals › {v_short}"
    if tight:
        hdr_l = f"{row.label} · {row.vram}G" if not setup_only else "Pre-setup · GPU Rentals"
        ui.pair(p(hdr_l, "blue", True), p("Setup preview" if public_prev else "Setup", "teal", True), "raised")
    else:
        ui.header(2, section if w >= 68 else "Instance Manager")
        disk = rental.disk_size(state["model"])
        if setup_only:
            left_t = "Pre-setup GPU Rentals   ·   No GPU allocated yet" if w >= 52 else "Pre-setup Rentals"
            need = rental.estimate_model_need(state["model"], cfg, file_bytes=state.get("file_bytes"))
            right_t = f"Rec. {need['min_gpu']} · {disk} GiB SSD" if w >= 64 else need["min_gpu"]
            ui.pair(p(left_t, "blue", True), p(right_t, "teal", True), "base")
        else:
            spot_tag = " · Spot" if getattr(row, "tier", "on_demand") == "preemptible" else ""
            left_t = f"{v_label} · {row.label} · {row.vram} GB{spot_tag}"
            current_row = snapshot[0] if snapshot else row
            loading = bool(snapshot[2]) if snapshot else False
            checked = snapshot[1] if snapshot else ""
            price = disk_rate(current_row, state["model"])
            if price is not None:
                tot_usd = price * state["minutes"] / 60.0
                stamp = f" · {checked[11:19]} UTC" if (checked and not loading and w >= 98) else (" · Refreshing" if loading and w >= 88 else "")
                cands_r = (
                    f"${price:.4f}/h · ${tot_usd:.2f} for {state['minutes']} min · {disk} GiB SSD{stamp}",
                    f"${price:.4f}/h · ${tot_usd:.2f} est. · {disk} GiB SSD",
                    f"${price:.4f}/h · ${tot_usd:.2f} est.",
                    f"${price:.2f}/h · ${tot_usd:.2f}",
                )
                right_t = next((c for c in cands_r if d.cells(left_t) + d.cells(c) + 3 <= w), f"${tot_usd:.2f} est.")
            else:
                right_t = "Checking prices…" if loading else f"{disk} GiB price unavailable · R"
            if d.cells(left_t) + d.cells(right_t) + 2 > w:
                left_t = f"{row.label} · {row.vram}G"
            ui.pair(p(left_t, "blue", True), p(right_t, "teal" if price is not None else "warn", True), "base")

    roomy = height >= 31
    if roomy:
        ui.gap()

    def _pill_opt(text, on, back):
        if on:
            return ui.badge(text, "button", "button_ink", back)
        return ui.xbg["key_bg"] + p(f" {text} ", "dim", False) + ui.bg[back]

    cur_win = max(1, cfg["instance_slots"])
    vram_dim, _ = _row_dims(row)
    win_options = sorted(set(rental.valid_nebius_instance_slots(state["model"], vram_dim)) | {cur_win})
    variants = rental.model_variants_for(state["model"])

    for step_key, label in (("step:model", "M  Model"), ("step:instance_slots", "I  Windows")):
        is_foc = (f == step_key or (step_key == "step:instance_slots" and f == "ctrl:instance_slots"))
        shade = "focus" if is_foc else "panel"
        pref_w = 14 if w >= 55 else 11
        k_ch, k_rest = label.split("  ", 1)
        if hasattr(ui, "keycap") and w >= 26:
            prefix = ui.keycap(k_ch, active=is_foc, back=shade, tone="blue") + ui.bg[shade] + p(d.fit("  " + k_rest, pref_w - d.cells(k_ch)), "ink" if is_foc else "blue", True)
        else:
            prefix = p(d.fit(label, pref_w), "blue", True)
        if step_key == "step:model":
            m_badge = short_model_badge(state["model"], state["path"], max(8, w - pref_w - 22))
            if len(variants) > 1 and w >= 64:
                pills = []
                for vm in variants:
                    ql = rental.model_quant_short(vm)
                    pills.append(_pill_opt(f"{m_badge.split()[0]} {ql}" if vm == state["model"] else ql, vm == state["model"], shade))
                line = " ".join(pills)
            else:
                line = _pill_opt(m_badge, True, shade)
            dest_lbl = rental.DESTINATIONS[state["open"]]
            hint_cands = (
                f"M all models · {state['minutes']}m · {dest_lbl}",
                f"{state['minutes']}m · {dest_lbl}",
                dest_lbl,
            )
            hint = next((hc for hc in hint_cands if d.cells(prefix + line) + d.cells(hc) + 3 <= w), "")
            ui.pair(prefix + line, p(hint, "dim"), shade, "blue" if is_foc else None)
            ui.bind("m", anchor=(f == step_key))
        else:
            line = " ".join(_pill_opt(str(n), n == cur_win, shade) for n in win_options)
            pool_tok = est["effective_pool"]
            hint = f"{d.tokens(pool_tok)} shared pool" if (rental.runner_for_model(state["model"]) == "llamacpp" and cur_win > 1) else f"{d.tokens(cfg['context'])} / window"
            if d.cells(prefix + line) + 6 > w:
                line = p(f"‹  {cur_win}  ›", "ink", True)
            f5_tag = "F5 Custom" if d.cells(prefix + line) + d.cells(hint) + 14 <= w else "F5"
            if hasattr(ui, "keycap"):
                line += ui.bg[shade] + "   " + ui.keycap("F5", active=is_foc, back=shade, tone="blue") + ui.bg[shade] + (p(" Custom", "blue", True) if f5_tag == "F5 Custom" else "")
            if d.cells(prefix + line) + d.cells(hint) + 2 > w:
                hint = ""
            ui.pair(prefix + line, p(hint, "dim"), shade, "blue" if is_foc else None)
            ui.bind("focus:step:instance_slots", anchor=is_foc)
            start_x = d.cells(prefix)
            plain_ln = d.ANSI.sub("", line)
            if "‹" not in plain_ln:
                for n in win_options:
                    cap_s = str(n)
                    ln_w = len(cap_s) + 2
                    ui.bind(f"windows:{cap_s}", start_x, ln_w)
                    start_x += ln_w + 1
            ui.links((f5_tag, "F5"))

    if height >= 12:
        _render_capacity_tiles(d, ui, eff_state, est, f)

    # Calculate dynamic row budget for Presets table + 2-column Fine-tune grid (Colab parity).
    presets_eval = [(cp, _evaluate_state(state, settings_override=cp["settings"])) for cp in state["presets"]]
    expanded = bool(state.get("finetune_expanded", True))
    controls = [(k, _control_display(k, eff_state)) for k in _grid_keys(eff_state)] if expanded else []
    half = (len(controls) + 1) // 2
    columns = 2 if w >= 59 else 1
    total_ctrl = half if columns == 2 else len(controls)
    alerts = est["critical_warnings"] + est["possible_warnings"]
    extra = min(len(alerts), 1) if height >= 28 else 0
    reserve_bottom = 5 if tight else (9 if height >= 24 else 6)
    free = max(2, height - len(ui.lines) - reserve_bottom - extra)
    if not controls:
        n_tune = 0
    else:
        n_tune = min(total_ctrl, max(1, free - min(len(presets_eval), max(1, free // 2))))
    n_presets = min(len(presets_eval), max(1, free - n_tune))

    anchor_p = next((i for i, (cp, _) in enumerate(presets_eval) if f == "preset:" + cp["id"]), -1)
    if anchor_p < 0:
        anchor_p = next((i for i, (cp, _) in enumerate(presets_eval) if cp["id"] == active_pid), 0)
    nav["_page"] = n_presets
    vis_presets = d.window(presets_eval, anchor_p, n_presets)
    p_count = f"  {vis_presets[0][0] + 1}–{vis_presets[-1][0] + 1}/{len(presets_eval)}" if (vis_presets and n_presets < len(presets_eval)) else ""

    def _stats(ctx_s, speed_s, qual_s, vram_s, sub_s, reply_s, hdr=False):
        items = [(ctx_s, 10, "body"), (speed_s, 9, "teal"), (vram_s, 8, "body")]
        if w >= 63:
            items.insert(2, (qual_s, 9, "body"))
        if w >= 86:
            items.insert(1, (str(sub_s), 9, "dim"))
        if w >= 73:
            items.insert(1, (reply_s, 8, "teal"))
        if w < 54:
            items = [(ctx_s if w >= 35 else ("Ctx" if hdr else ctx_s), 10 if w >= 35 else 6, "body")]
        return "".join(p(d.fit(str(txt), ln, right=True), "dim" if hdr else role) for txt, ln, role in items)

    tbl_left = (
        (ui.keycap("P", back="raised", tone="blue") + ui.bg["raised"] + p("  Presets" + p_count, "ink", True))
        if (hasattr(ui, "keycap") and presets_eval)
        else p(("P  Presets" if presets_eval else "Custom") + p_count, "ink", True)
    )
    ui.pair(tbl_left, _stats("Per window", "Est t/s", "Quality", "VRAM", "Workers", "Reply", True), "raised")
    ui.links(("P", "p"))

    preset_start = len(ui.lines)
    for i, (cp, cost) in vis_presets:
        is_sel = cp["id"] == active_pid
        is_foc = f == "preset:" + cp["id"]
        row_shade = "focus" if is_foc else "panel"
        p_ctx = cost["per_instance_ctx"]
        p_spd = cost["concurrent_inst_tps"] if cur_win > 1 else cost["solo_tps"]
        nums = _stats(
            d.tokens(p_ctx),
            f"~{p_spd}",
            f"{cost['quality_pct']:.1f}%",
            f"{cost['vram_pct']:.0f}%" if cost["known"] else "—",
            cp["settings"].get("subagents", 0),
            d.tokens(cp["settings"]["output_limit"]),
        )
        marker = "● " if is_sel else "  "
        if i < 9 and w >= 36 and hasattr(ui, "keycap"):
            pfx = p("▸ " if is_foc else "  ", "blue" if is_foc else "dim", True) + ui.keycap(f"[{i + 1}]", active=is_foc, back=row_shade, tone="blue") + ui.bg[row_shade] + " "
            pfx_w = 7
        else:
            raw_pfx = ("▸ " if is_foc else "  ") + (f"[{i + 1}] " if i < 9 else "    ")
            pfx = p(raw_pfx, "blue" if is_foc else "dim", is_foc)
            pfx_w = len(raw_pfx)
        lbl_space = max(4, w - d.cells(nums) - pfx_w - d.cells(marker) - 2)
        ui.pair(
            pfx + p(marker, "good", True) + p(d.fit(cp["label"], lbl_space).rstrip(), "ink" if (is_foc or is_sel) else "body", is_foc),
            nums,
            row_shade,
            "blue" if is_foc else ("good" if is_sel else None),
        )
        ui.bind("preset:" + cp["id"], anchor=is_foc)
    if hasattr(ui, "scroll_rail") and vis_presets:
        ui.scroll_rail(preset_start, len(vis_presets), len(presets_eval), vis_presets[0][0], n_presets)

    # Fine-tune header + 2-column grid (Colab parity).
    t_foc = f == "toggle:finetune"
    tune_left = (
        (ui.keycap("T", active=t_foc, back="raised", tone="blue") + ui.bg["raised"] + p("  Fine-tune", "ink", True))
        if hasattr(ui, "keycap")
        else p("T  Fine-tune", "ink", True)
    )
    if not active_pid:
        base_lbl = state.get("base_preset_label")
        c_tag = f"Custom (from {base_lbl})" if base_lbl and w >= 72 else "Custom"
        cust_pill = ui.pill(c_tag, "warn", fill="pill_warn", back="raised", bold=True) if hasattr(ui, "pill") else p(c_tag, "warn", True)
        tune_left += ui.bg["raised"] + p("  ·  ", "dim") + cust_pill
        if w >= 86:
            tune_left += ui.bg["raised"] + p("  U Reset", "blue", True)
    if not controls:
        tune_left += ui.bg["raised"] + p("   ▸   Show settings", "teal", True)
    t_hint = "↑↓  Move     ←→  Edit     V  Values     T  Fold" if (controls and w >= 78) else ("↑↓  Move     ←→  Edit     T  Fold" if controls else "T  Expand")
    t_right = ui.styled_shortcuts(t_hint, back="raised", base_tone="dim") if hasattr(ui, "styled_shortcuts") else p(t_hint, "dim")
    ui.pair(tune_left, t_right, "raised", "blue" if t_foc else None)
    ui.bind("t", anchor=t_foc)

    if controls:
        c_anchor = next((i for i, (ck, _) in enumerate(controls) if ck == f), 0) % total_ctrl
        cell_w = (w - 3) // 2 if columns == 2 else w

        def _ctrl_cell(idx_c):
            if idx_c >= len(controls):
                return " " * cell_w
            ck, raw_v = controls[idx_c]
            on_c = ck == f
            c_bg = "focus" if on_c else "panel"
            lbl_c = CONTROLS[ck[5:]]
            val_c = str(raw_v).strip()
            locked = "[locked]" in val_c or (ck in ("ctrl:child_comp", "ctrl:spawn_depth") and not cfg.get("subagents"))
            if locked:
                val_c = val_c.replace(" [locked]", "").replace(" (Solo)", "")
            max_val_len = max(4, cell_w - len(lbl_c) - 5)
            if len(val_c) > max_val_len:
                val_c = re.sub(r"\s*\([^)]*\)", "", val_c).strip()
            txt_l = p("▸ " if on_c else "  ", "blue", True) + p(lbl_c, "ink" if on_c else "dim", on_c)
            if locked and cell_w >= d.cells(txt_l) + 10:
                txt_l += p(" off", "dim")
            txt_r = p(d.fit(val_c, max(1, cell_w - d.cells(txt_l) - 2), right=True), "blue" if on_c else ("teal" if not locked else "dim"), on_c) + " "
            return ui.bg[c_bg] + d.join(txt_l, txt_r, cell_w) + ui.bg["panel"]

        ctrl_start = len(ui.lines)
        vis_ctrl = d.window(range(total_ctrl), c_anchor, n_tune)
        for idx_r, _ in vis_ctrl:
            line_c = _ctrl_cell(idx_r) + (ui.xfg["edge"] + " │ " + _ctrl_cell(idx_r + half) if columns == 2 else "")
            ui.row(line_c)
            for col in range(columns):
                n_idx = idx_r + col * half
                if n_idx < len(controls):
                    ck = controls[n_idx][0]
                    ui.bind("choose:" + ck, col * (cell_w + 3), cell_w, anchor=(ck == f))
        if hasattr(ui, "scroll_rail") and vis_ctrl:
            ui.scroll_rail(ctrl_start, len(vis_ctrl), total_ctrl, vis_ctrl[0][0], n_tune)

    # Resource estimate, Braille sparkline & Dual VRAM / RAM gradient meters (Colab parity).
    rem_rows = height - len(ui.lines) - extra
    if est["known"] and rem_rows >= 7:
        hdr_risk = "bad" if est["hard_oom"] else ("warn" if est["risk_level"] == "possible_crash" else "good")
        hdr_txt = "✕ WILL OOM" if hdr_risk == "bad" else ("▲ Tight" if hdr_risk == "warn" else "● Safe")
        hdr_pill = ui.pill(hdr_txt, hdr_risk, fill="pill_" + hdr_risk, back="raised", bold=True) if hasattr(ui, "pill") else p(hdr_txt, hdr_risk, True)
        est_left = p("Resource estimate  ", "ink", True) + hdr_pill
        est_right = p(f"Core  {est['core_gib']:.1f} GiB    KV  {est['kv_gib']:.1f} GiB", "dim")
        if w >= 96 and len(presets_eval) >= 2 and hasattr(ui, "dual_braille"):
            p_tps = [float(c["concurrent_inst_tps"] if cur_win > 1 else c["solo_tps"]) for _, c in presets_eval]
            p_vram = [float(c["vram_pct"]) for _, c in presets_eval]
            p_top, _ = ui.dual_braille(p_tps, p_vram, cols=10, top_tone="cobalt", bot_tone="thermal", shade="raised")
            est_right = p("▲t/s ", "teal") + p_top + p("  ", "dim") + est_right
        ui.pair(est_left, est_right, "raised")
        if height - len(ui.lines) - extra >= 6:
            spd = f"⚡ ~{est['solo_tps']} solo" if w >= 54 else f"~{est['solo_tps']} tok/s"
            agg_tps = int(est.get("agg_tps") or max(est["solo_tps"], int(round(est["concurrent_inst_tps"] * cur_win))))
            if cur_win > 1:
                spd += f"  ·  ~{agg_tps} agg (~{est['concurrent_inst_tps']}/win)"
            elif agg_tps > est["solo_tps"] and w >= 64:
                spd += f"  ·  ~{agg_tps} agg tok/s"
            elif est["subagents"] and w >= 66:
                spd += f"  ·  ~{est['per_agent_tps']}/agent"
            else:
                spd += " tok/s" if w >= 54 else ""
            kv_badge = rental.KV_SHORT.get(cfg.get("kv_type", "auto"), "Auto")
            spd_r = p(f"Quality ~{est['quality_pct']:.1f}%   ·   KV {kv_badge}   ·   {est['quant_total_gib']:.1f} GiB", "body")
            ui.pair(p(spd, "teal", True), spd_r)
        for kind, m_key, g_tone in (("VRAM", "vram", "thermal"), ("RAM", "ram", "ram")):
            pct = est[m_key + "_pct"]
            used = est["max_vram_gib"] if m_key == "vram" else est["host_ram_gib"]
            cap = est[m_key + "_cap_gib"]
            col = "bad" if pct > 100 else ("warn" if pct >= 96 else ("blue" if m_key == "vram" else "purple"))
            b_tone = "bad" if pct > 100 else ("warn" if pct >= 96 else g_tone)
            readout = f"{used:.1f} / {cap:.1f} GiB" if w >= 48 else f"{used:.1f}G"
            bars = min(35, max(3, w - 37))
            meter_s = ui.grad_meter(pct, bars, tone=b_tone, shade="panel", tick=95) if hasattr(ui, "grad_meter") else ui.meter(pct, bars, b_tone)
            val_l = p(f"{kind:<6}", "ink", True) + meter_s + p(f"{pct:6.1f}%  ", col if pct >= 95 else "ink", True) + p(readout, "body")
            more = f"{cap - used:+.1f} GiB free" if used <= cap else f"{used - cap:.1f} GiB over"
            ui.pair(val_l, p(more, "good" if (used <= cap and pct < 90) else col, True))

    # Risk / Status Banner & Contextual Note (Colab parity — always unified with Resource estimate).
    risk = "bad" if est["hard_oom"] else ("warn" if (est["risk_level"] == "possible_crash" or cfg["idle_timeout"] == 0) else "good")
    if est["hard_oom"] and est["critical_warnings"]:
        msg = est["critical_warnings"][0]
    elif est["possible_warnings"]:
        msg = est["possible_warnings"][0]
    elif cfg["idle_timeout"] == 0:
        msg = f"Idle stop is off · {v_short} bills up to {state['minutes'] or 60}m unless closed or stopped"
    else:
        msg = est["headline"] + f" · {cfg['idle_timeout']}m idle stop · {rental.DESTINATIONS[state['open']]}"
    glyph = "✕ " if risk == "bad" else ("▲ " if risk == "warn" else "● ")
    if not msg.lstrip().startswith(("✕", "▲", "●")):
        msg = glyph + msg
    if height - len(ui.lines) >= 3:
        ui.row(p(d.fit(msg, w).rstrip(), risk, True), risk + "_bg", risk)

    toast = state.get("toast") if time.monotonic() < state.get("toast_until", 0) else ""
    if height - len(ui.lines) >= 3:
        note = CONTROL_NOTES.get(f, "") if (f.startswith("ctrl:") and not toast) else ""
        if note:
            ui.row(p(d.fit("◈ " + note, w).rstrip(), "dim"), "base")

    if height - len(ui.lines) >= 2:
        if f.startswith("ctrl:"):
            hint_l = "←→  Edit    V / click  Values    U  Reset    Tab  Section"
        elif f.startswith("preset:"):
            hint_l = "1–7 / Space  Set preset    C  Customize    Tab  Fine-tune"
        else:
            hint_l = "↑↓  Move    ←→  Edit    C  Customize    M  Model    I  Windows"
        left_h = (
            p(d.fit(toast, w).rstrip(), "warn", True)
            if toast
            else (ui.styled_shortcuts(d.fit(hint_l, w).rstrip(), back="base", base_tone="body") if hasattr(ui, "styled_shortcuts") else p(d.fit(hint_l, w).rstrip(), "body"))
        )
        right_h = ui.styled_shortcuts("D  Theme    ?  Keys", back="base", base_tone="dim") if hasattr(ui, "styled_shortcuts") else p("D  Theme    ?  Keys", "dim")
        ui.pair(left_h, right_h, "base")
        ui.links(("D  Theme", "d"), ("?  Keys", "?"), ("V / click", "v"), ("C  Customize", "c"), ("U  Reset", "u"), ("M  Model", "m"), ("I  Windows", "i"), ("Tab  Fine-tune", "TAB"), ("Tab  Section", "TAB"))

    if f == "toggle:finetune":
        cta = "Enter   Show settings"
    elif est["hard_oom"] and not setup_only:
        cta = "Enter   Review memory" if w >= 32 else "Enter"
    elif state.get("modal_only"):
        cta = "Enter   Apply setup  →" if w >= 34 else "Enter"
    elif setup_only:
        cta = "Enter   Save & pick GPU  →" if w >= 36 else "Enter"
    else:
        cta = "Enter   Review rental  →" if w >= 34 else "Enter"
    clear_h = "X  Clear    " if (setup_only and state.get("has_setup")) else ""
    ref_h = "" if setup_only else "R  Refresh    "
    back_lbl = "Esc  Models" if not state.get("direct_model") else "Esc  GPUs"
    ui.footer(
        cta,
        [
            f"{clear_h}O  {rental.DESTINATIONS[state['open']]}    {ref_h}{back_lbl}",
            f"{clear_h}{ref_h}{back_lbl}",
            back_lbl,
            "Esc",
        ],
        blocked=False,
    )
    ui.links((f"O  {rental.DESTINATIONS[state['open']]}", "o"), ("T  Fine-tune", "t"), ("X  Clear", "x"), ("R  Refresh", "r"), (back_lbl, "ESC"))
    return ui.frame(cols, height)


def _handle_chooser_key(d, state, key):
    chooser = state["chooser"]
    vals = chooser["values"]
    if key == "ESC":
        state["chooser"] = None
        return True
    if key == "CTRL_U":
        chooser["query"] = ""
        _sync_chooser_query(chooser)
        return True
    if key == "BACKSPACE":
        chooser["query"] = chooser["query"][:-1]
        _sync_chooser_query(chooser)
        return True
    if key.startswith("pick:"):
        idx = int(key.split(":")[1])
        if 0 <= idx < len(vals):
            chooser["index"] = idx
            key = "ENTER"
    if key == "ENTER":
        if not chooser.get("miss") and vals:
            _, val = vals[min(chooser["index"], len(vals) - 1)]
            _apply_chooser_value(state, chooser["field"], val)
            state["chooser"] = None
        return True
    if key in d.MOVES and len(key) > 1:
        chooser["index"] = d.move(chooser["index"], max(1, len(vals)), key, chooser.get("page", 5))
        return True
    if len(key) == 1 and key.isprintable():
        chooser["query"] = (chooser["query"] + key)[:24]
        _sync_chooser_query(chooser)
        return True
    return True


def configure_setup(d, row, args, chosen, *, rates=None, has_setup=False, modal_only=False, direct_model=False, fd=None):
    """Interactive Colab-parity Step 2 Preset & Fine-Tune configurator.

    Returns:
        ("OK", (model, path)) when confirmed,
        ("PICK_MODEL", (model, path)) when user presses M to switch models in full catalog,
        ("CLEAR", None) when clearing Setup-First pre-selection,
        ("BACK", None) when user presses Esc to return.
    """
    try:
        import termios
        import tty
    except ImportError:
        termios = tty = None

    own_tty = fd is None
    if own_tty:
        fd = sys.stdin.fileno()
        original = termios.tcgetattr(fd)
    model, path = chosen
    fbytes = _file_bytes(path)
    vram, ram = _row_dims(row)
    if hasattr(args, "edited_settings") or rental.has_settings(args):
        init_cfg = rental.runtime_settings(args)
    else:
        init_cfg = dict(rental.default_nebius_preset_for(model, vram=vram, ram=ram, instance_slots=1, file_bytes=fbytes)["settings"])
    state = {
        "row": row,
        "model": model,
        "path": path,
        "file_bytes": fbytes,
        "settings": rental.checked_settings(init_cfg),
        "minutes": getattr(args, "minutes", None) or 60,
        "open": getattr(args, "open", "api"),
        "finetune_expanded": True,
        "presets": [],
        "focus_idx": 0,
        "chooser": None,
        "memory_review": False,
        "key_help": False,
        "help_index": 0,
        "toast": "",
        "toast_until": 0.0,
        "has_setup": has_setup,
        "modal_only": modal_only,
        "direct_model": direct_model,
    }
    _refresh_presets(state)
    act_id = _active_preset_id(state)
    act_cp = next((p for p in state["presets"] if p["id"] == act_id), state["presets"][0] if state["presets"] else None)
    state["base_preset_id"] = act_cp["id"] if act_cp else None
    state["base_preset_label"] = act_cp["label"].replace(" ★", "") if act_cp else ""
    if act_id:
        _set_focus(state, "preset:" + act_id)
    else:
        _set_focus(state, "ctrl:per_instance_ctx")

    nav = {}
    last = None
    try:
        if own_tty:
            tty.setraw(fd)
            print("\033[?1049h\033[?25l" + d.MOUSE_ON, end="", flush=True)
        painter = d.FramePainter() if hasattr(d, "FramePainter") else None
        while True:
            snapshot = rates.snapshot(state["model"]) if rates else None
            toast_active = state["toast"] if time.monotonic() < state["toast_until"] else ""
            snap_key = (
                state["model"],
                tuple(sorted(state["settings"].items())),
                state["minutes"],
                state["open"],
                state["finetune_expanded"],
                state["focus_idx"],
                bool(state["memory_review"]),
                bool(state["key_help"]),
                state.get("help_index", 0),
                (
                    state["chooser"]["field"],
                    state["chooser"]["index"],
                    state["chooser"]["query"],
                    state["chooser"]["miss"],
                ) if state["chooser"] else None,
                toast_active,
                snapshot,
            )
            display_dirty = d.display_changed(nav, cloud.picker_home())
            if display_dirty or snap_key != last:
                frame = setup_frame(d, state, nav, snapshot=snapshot)
                if "_size" in nav and tuple(d.size()) != nav["_size"]:
                    last = None
                    continue
                if painter is not None:
                    painter.write(frame, size=nav.get("_size"), force_full=display_dirty)
                else:
                    print("\033[?2026h" + frame + "\033[?2026l", end="", flush=True)
                last = snap_key
            key = d.read_key(fd, 0.08)
            if key is None:
                continue
            key = d.pointer(key, nav)
            if key in ("CTRL_C", "EOF"):
                raise SystemExit(0)

            if state["memory_review"]:
                if key in ("f", "F"):
                    state["memory_review"] = False
                    args.minutes = state["minutes"]
                    args.open = state["open"]
                    args.edited_settings = rental.checked_settings(state["settings"])
                    args.step2_configured = True
                    return "OK", (state["model"], state["path"])
                if key in ("ENTER", "ESC", "q", "Q"):
                    state["memory_review"] = False
                continue

            if state["chooser"] is not None:
                _handle_chooser_key(d, state, key)
                continue

            if state["key_help"]:
                if key in d.MOVES:
                    state["help_index"] = d.move(state.get("help_index", 0), max(1, state.get("help_count", 1)), key)
                elif key.startswith("help:"):
                    state["help_index"] = int(key.split(":")[1])
                else:
                    state["key_help"] = False
                continue

            if key == "?":
                state["key_help"] = True
                state["help_index"] = 0
                continue
            if key in ("ESC", "q", "Q"):
                return "BACK", None
            if row is None and has_setup and key in ("x", "X"):
                return "CLEAR", None
            if key in ("d", "D"):
                home = cloud.picker_home()
                mode = d.MODES[(d.MODES.index(d.preference(home)) + 1) % len(d.MODES)]
                try:
                    d.save(home, mode)
                except OSError:
                    state["toast"] = "Could not save this theme."
                    state["toast_until"] = time.monotonic() + 2.5
                continue
            if key in ("r", "R") and rates:
                rates.snapshot(state["model"], force=True)
                continue
            if key in ("u", "U") or (key in ("r", "R") and not rates):
                state["settings"] = rental.checked_settings(_start_settings(state))
                state["toast"] = "Reset to the fitted starting point for this GPU."
                state["toast_until"] = time.monotonic() + 2.5
                continue
            if key in ("o", "O"):
                state["open"] = rental.next_destination(state["open"])
                continue
            if key in ("m", "M"):
                args.minutes = state["minutes"]
                args.open = state["open"]
                args.edited_settings = rental.checked_settings(state["settings"])
                if modal_only:
                    return "OK", (state["model"], state["path"])
                return "PICK_MODEL", (state["model"], state["path"])
            if key in ("i", "I"):
                _cycle_windows(state, +1, keep_focus=(_focus_key(state) == "step:instance_slots"))
                continue
            if key in ("c", "C", "e", "E"):
                fk_now = _focus_key(state)
                if fk_now.startswith("preset:") and fk_now[7:] != _active_preset_id(state):
                    _apply_pareto_preset(state, fk_now[7:])
                cur_ap = _active_preset_id(state)
                if cur_ap:
                    cp_obj = next((p for p in state["presets"] if p["id"] == cur_ap), None)
                    if cp_obj:
                        state["base_preset_id"] = cp_obj["id"]
                        state["base_preset_label"] = cp_obj["label"].replace(" ★", "")
                state["finetune_expanded"] = True
                _set_focus(state, "ctrl:per_instance_ctx")
                state["toast"] = "Customizing preset — use ←→ / F2–F6 / V, or U to reset."
                state["toast_until"] = time.monotonic() + 3.0
                continue
            if key in ("t", "T"):
                state["finetune_expanded"] = not state["finetune_expanded"]
                _set_focus(state, "ctrl:quant" if state["finetune_expanded"] else "toggle:finetune")
                continue
            if key in ("p", "P"):
                _cycle_pareto_preset(state, +1)
                cur_ap = _active_preset_id(state)
                cp_obj = next((p for p in state["presets"] if p["id"] == cur_ap), None)
                if cp_obj:
                    state["base_preset_id"] = cp_obj["id"]
                    state["base_preset_label"] = cp_obj["label"].replace(" ★", "")
                continue
            if modal_only and key in ("s", "S"):
                args.minutes = state["minutes"]
                args.open = state["open"]
                args.edited_settings = rental.checked_settings(state["settings"])
                args.step2_configured = True
                return "OK", (state["model"], state["path"])
            if len(key) == 1 and "1" <= key <= "9":
                p_idx = int(key) - 1
                if p_idx < len(state["presets"]):
                    picked = state["presets"][p_idx]["id"]
                    _apply_pareto_preset(state, picked)
                    state["base_preset_id"] = picked
                    state["base_preset_label"] = state["presets"][p_idx]["label"].replace(" ★", "")
                    _set_focus(state, "preset:" + picked)
                continue
            if key in EDIT_KEYS:
                fld = EDIT_KEYS[key]
                _set_focus(state, "step:instance_slots" if fld == "ctrl:instance_slots" else fld)
                _open_value_chooser(state, fld)
                continue
            if key.startswith("windows:"):
                _select_windows(state, int(key.split(":")[1]), keep_focus=True)
                continue
            if key.startswith("focus:"):
                _set_focus(state, key[6:])
                continue
            if key.startswith("preset:"):
                _apply_pareto_preset(state, key[7:])
                _set_focus(state, key)
                continue
            if key.startswith("choose:"):
                fld = key[7:]
                _set_focus(state, fld)
                _open_value_chooser(state, fld)
                continue

            fk = _focus_key(state)
            if key in ("v", "V"):
                target_fld = "ctrl:instance_slots" if fk == "step:instance_slots" else fk
                if target_fld.startswith("ctrl:"):
                    _open_value_chooser(state, target_fld)
                elif fk == "step:model" and not modal_only:
                    return "PICK_MODEL", (state["model"], state["path"])
                continue
            if key in ("TAB", "SHIFT_TAB"):
                focus_rows = _setup_focus_rows(state)
                ids = [rk for rk, _ in focus_rows]
                groups = ("step:model", "step:instance_slots", "ctrl:per_instance_ctx", "preset:", "ctrl:quant", "toggle:", "btn:")
                starts = [next(i for i, v in enumerate(ids) if v.startswith(g)) for g in groups if any(v.startswith(g) for v in ids)]
                pos = state["focus_idx"]
                cur_g = max(i for i, st in enumerate(starts) if st <= pos)
                nxt_i = starts[(cur_g + (1 if key == "TAB" else -1)) % len(starts)]
                if fk.startswith("preset:") and key == "TAB" and fk[7:] != _active_preset_id(state):
                    _apply_pareto_preset(state, fk[7:])
                state["focus_idx"] = nxt_i
                continue
            if key in d.MOVES:
                focus_rows = _setup_focus_rows(state)
                state["focus_idx"] = d.move(state["focus_idx"], len(focus_rows), key, nav.get("_page", 5))
                continue
            if key in ("LEFT", "RIGHT", "[", "]", "-", "+"):
                delta = -1 if key in ("LEFT", "[", "-") else 1
                if fk == "step:model":
                    compat = [m for m in rental.MODELS if (row is None or not rental.model_issue(m, row.vram))]
                    if state["model"] in compat and len(compat) > 1:
                        nxt_m = compat[(compat.index(state["model"]) + delta) % len(compat)]
                        _switch_model_inline(state, nxt_m, keep_focus=True)
                elif fk == "step:instance_slots":
                    _cycle_windows(state, delta, keep_focus=True)
                elif fk.startswith("preset:"):
                    _cycle_pareto_preset(state, delta)
                elif fk.startswith("ctrl:"):
                    _adjust_control(state, fk, delta)
                continue
            if key == " ":
                if fk == "step:model" and not modal_only:
                    return "PICK_MODEL", (state["model"], state["path"])
                elif fk == "step:instance_slots":
                    _cycle_windows(state, +1, keep_focus=True)
                elif fk == "toggle:finetune":
                    state["finetune_expanded"] = True
                    _set_focus(state, "ctrl:quant")
                elif fk.startswith("preset:"):
                    _apply_pareto_preset(state, fk[7:])
                elif fk in LIMIT_KEYS.values():
                    _open_value_chooser(state, fk)
                elif fk.startswith("ctrl:"):
                    _adjust_control(state, fk, +1)
                elif fk == "btn:launch":
                    key = "ENTER"
                else:
                    continue
            if key in ("ENTER", "l", "L"):
                if key == "ENTER" and fk == "toggle:finetune":
                    state["finetune_expanded"] = True
                    _set_focus(state, "ctrl:quant")
                    continue
                if key == "ENTER" and fk == "step:model" and not modal_only:
                    args.minutes = state["minutes"]
                    args.open = state["open"]
                    args.edited_settings = rental.checked_settings(state["settings"])
                    return "PICK_MODEL", (state["model"], state["path"])
                if key == "ENTER" and fk.startswith("ctrl:") and fk not in LIMIT_KEYS.values():
                    _open_value_chooser(state, fk)
                    continue
                if fk.startswith("preset:") and fk[7:] != _active_preset_id(state):
                    _apply_pareto_preset(state, fk[7:])
                eval_now = _evaluate_state(state)
                if row is not None and eval_now["hard_oom"] and not modal_only:
                    state["memory_review"] = True
                    continue
                args.minutes = state["minutes"]
                args.open = state["open"]
                args.edited_settings = rental.checked_settings(state["settings"])
                args.step2_configured = True
                return "OK", (state["model"], state["path"])
    finally:
        if own_tty:
            termios.tcsetattr(fd, termios.TCSADRAIN, original)
            print(d.MOUSE_OFF + "\033[?25h\033[?1049l", end="", flush=True)


# Backward-compatible compact settings exports for direct callers & tests.
SETTING_ROWS = ("preset", *rental.SETTING_NAMES, "apply")
SETTING_HINTS = {
    "preset": "Change the preset or press T in Step 2 Setup for full 2-column fine-tuning.",
    "slots": "Model requests that can run at once. More slots use more GPU memory.",
    "instance_slots": "Number of shared windows / TEHarness leads on this GPU.",
    "context": "Tokens per window / slot, including prompt and reply. K = 1,024 tokens.",
    "output_limit": "Tokens per reply in TESolo or TEHarness. K = 1,024 tokens.",
    "timeout": "Seconds per TESolo turn. 0 turns off the timer.",
    "idle_timeout": "Release the GPU after this many idle minutes. 0 turns it off.",
    "apply": "Use these settings and return.",
}


def settings_frame(d, nav, data, index, edit, notice, *, row=None, model=None):
    cols, height = d.size()
    menu = d.Menu(cols, height, d.preference(cloud.picker_home()), "Instance Manager", "Settings")
    menu.nav = nav
    p = menu.paint
    current = SETTING_ROWS[index]
    vram, ram = _row_dims(row)
    p_lbl = rental.preset_label(data, model=model, vram=vram, ram=ram)
    if height >= 10:
        menu.pair(p("Model settings", "ink", True), p(p_lbl, "teal", True), "raised")
    fit = _fit_for(row, model, data, None) if (row is not None and model in rental.MODELS) else None
    need = rental.estimate_model_need(model, data) if (row is None and model in rental.MODELS) else None
    mem_row = height >= 14 and edit is None and (fit is not None or (need is not None and need["known"]))
    short = ("Preset", "Slots", "Leads", "Context", "Reply", "Turn s", "Idle m", "Apply")
    set_start = len(menu.lines)
    set_cap = max(1, height - (5 if height >= 10 else 4) - int(mem_row))
    vis_set = d.window(SETTING_ROWS, index, set_cap)
    for i, name in vis_set:
        on = i == index
        if name == "preset":
            title, value = "Preset", "‹ " + p_lbl + " ›"
        elif name == "apply":
            title, value = "Apply settings", ""
        else:
            title, value = rental.SETTING_NAMES[name], rental.setting_text(name, data[name])
        if on and edit is not None:
            value = edit + "▏"
        if d.cells(title + value) + 4 > menu.room:
            title = short[i]
            if name == "preset" and d.cells(title + value) + 4 > menu.room:
                value = p_lbl
        if d.cells(title + value) + 4 > menu.room:
            title = title[:max(0, menu.room - d.cells(value) - 4)]
        shade, edge = ("focus", "blue") if on else ("panel", None)
        if title:
            lead = "▸ " if on else "  "
            val_styled = (
                menu.pill(value, "teal", fill="pill_teal", back=shade, bold=True)
                if name == "preset" and hasattr(menu, "pill") and d.cells(title + value) + 6 <= menu.room
                else p(value, "ink" if on else "teal", True)
            )
            menu.pair(p(lead + title, "ink" if on else "good" if name == "apply" else "body", on),
                      val_styled, shade, ("good" if name == "apply" else "blue") if on else None)
        else:
            menu.row(p(d.fit(value, menu.room, tail=True), "ink", True), shade, edge)
        menu.bind("setting:" + str(i), anchor=on)
        if name == "preset":
            menu.links(("‹", "LEFT"), ("›", "RIGHT"))
    if hasattr(menu, "scroll_rail") and vis_set:
        menu.scroll_rail(set_start, len(vis_set), len(SETTING_ROWS), vis_set[0][0], set_cap)
    if mem_row:
        if fit is not None:
            if fit["level"] in ("block", "danger"):
                menu.row(p(d.fit("✕ " + fit["headline"], menu.room).rstrip(), "bad", True), "bad_bg", "bad")
            elif fit["level"] == "warn":
                menu.row(p(d.fit("▲ " + fit["headline"], menu.room).rstrip(), "warn", True), "warn_bg", "warn")
            else:
                menu.pair(p("● " + fit["headline"], "good", True), p(row.label, "dim"), "panel")
        elif need is not None and need["known"]:
            if need["output_bad"] or "EXCEEDS ALL" in need["min_gpu"]:
                msg = "✕ INVALID: Reply >= Context" if need["output_bad"] else f"✕ WILL OOM EVERY GPU · ~{need['vram_used']:.0f}G VRAM"
                menu.row(p(d.fit(msg, menu.room).rstrip(), "bad", True), "bad_bg", "bad")
            else:
                menu.pair(p(f"Est. ~{need['vram_used']:.0f}G VRAM · ~{need['ram_used']:.0f}G RAM", "teal", True),
                          p("Needs " + need["min_gpu"], "ink", True), "panel")
    hint = SETTING_HINTS[current]
    if menu.room < 41:
        hint = {"preset": "← → Change preset", "slots": "Parallel requests", "instance_slots": "TEHarness leads",
                "context": "Prompt + reply tokens", "output_limit": "Reply tokens · K = 1024",
                "timeout": "TESolo seconds · 0 off", "idle_timeout": "Idle minutes · 0 off",
                "apply": "Return to models"}[current]
    bad_notice = False
    if edit is None and not notice:
        if data["output_limit"] >= data["context"]:
            notice = "BROKEN LIMITS: Reply limit >= Context — zero room left for your prompt!"
            bad_notice = True
        elif fit is not None and fit["level"] in ("block", "danger"):
            notice = fit["reasons"][0]
            bad_notice = True
        elif need is not None and need["known"] and "EXCEEDS ALL" in need["min_gpu"]:
            notice = f"CRITICAL OOM: Est. ~{need['vram_used']:.0f}G VRAM exceeds every single GPU!"
            bad_notice = True
    if bad_notice and height >= 9:
        menu.row(p(d.fit("✕ " + notice, menu.room).rstrip(), "bad", True), "bad_bg", "bad")
    else:
        menu.notice(notice or hint, "bad" if bad_notice else ("warn" if notice else "body"), 1)
    if edit is not None:
        menu.footer("Enter  Save" if menu.room >= 25 else "Enter",
                    ["Ctrl+U  Clear    Esc  Cancel", "Esc  Cancel", "Esc"])
    else:
        title = "Change" if current == "preset" else "Apply" if current == "apply" else "Edit"
        menu.footer("Enter  " + title if menu.room >= 30 else "Enter",
                    ["↑↓  Move    S  Apply    Esc  Cancel", "S  Apply    Esc  Cancel",
                     "S  Apply    Esc", "S  Apply", "S OK"])
        menu.links(("S  Apply", "s"), ("S OK", "s"))
    menu.links(("Esc", "ESC"))
    return menu.finish()


def edit_settings(d, fd, args, rates, cursor, *, row=None):
    """Open the unified Colab-style Preset & Fine-Tune configurator from the model list."""
    if cursor is not None and 0 <= cursor < len(rental.MODELS):
        active_model = OPTIONS[cursor]
    else:
        active_model = next(
            (m for m in rental.MODELS if row is None or not rental.model_issue(m, row.vram)),
            rental.MODELS[0],
        )
    action, chosen = configure_setup(
        d, row, args, (active_model, None), rates=rates, modal_only=True, fd=fd,
    )
    if action == "OK" and chosen and chosen[0] in rental.MODELS:
        return rental.MODELS.index(chosen[0])
    return cursor


CLEAR_SETUP = object()


def choose_model(d, row, args, cursor=None, notice="", *, rates=None, has_setup=False):
    """Never treat the initial list order as a model selection."""
    try:
        import termios
        import tty
    except ImportError:
        termios = tty = None

    fd = sys.stdin.fileno()
    original = termios.tcgetattr(fd)
    nav = {}
    last = edit = None
    try:
        tty.setraw(fd)
        print("\033[?1049h\033[?25l" + d.MOUSE_ON, end="", flush=True)
        painter = d.FramePainter() if hasattr(d, "FramePainter") else None
        while True:
            snapshot = rates.snapshot(cursor) if rates else None
            explicit_cfg = rental.runtime_settings(args) if (hasattr(args, "edited_settings") or rental.has_settings(args)) else None
            state = (cursor, args.minutes, args.open, edit, notice, snapshot, tuple(sorted(explicit_cfg.items())) if explicit_cfg else None)
            display_dirty = d.display_changed(nav, cloud.picker_home())
            if display_dirty or state != last:
                frame = model_frame(
                    d, row, nav, *state[:3], notice, edit, snapshot,
                    explicit_cfg, has_setup=has_setup,
                )
                if tuple(d.size()) != nav["_size"]:
                    last = None
                    continue
                if painter is not None:
                    painter.write(frame, size=nav.get("_size"), force_full=display_dirty)
                else:
                    print("\033[?2026h" + frame + "\033[?2026l", end="", flush=True)
                last = state
            key = d.read_key(fd, 0.08)
            if key is None:
                continue
            key = d.pointer(key, nav)
            if key in ("CTRL_C", "EOF"):
                raise SystemExit(0)
            notice = ""
            if edit is not None:
                if key == "ESC":
                    edit = None
                elif key == "ENTER":
                    try:
                        args.minutes = minutes(edit or args.minutes)
                        edit = None
                    except ValueError as exc:
                        notice = str(exc)
                elif key == "BACKSPACE":
                    edit = edit[:-1]
                elif key == "CTRL_U":
                    edit = ""
                elif len(key) == 1 and key in "0123456789":
                    if len(edit) < 16:
                        edit += key
                    else:
                        notice = "Number is too large."
                continue
            if key in ("ESC", "q", "Q"):
                return None
            if row is None and has_setup and key in ("x", "X"):
                return CLEAR_SETUP
            if key == "ENTER":
                if cursor is not None:
                    return cursor
                notice = "Pick a model or press P for your own GGUF."
            elif key in ("m", "M"):
                edit = ""
            elif key in ("s", "S"):
                cursor = edit_settings(d, fd, args, rates, cursor, row=row)
                if painter is not None:
                    painter.reset()
                last = None
            elif key in ("r", "R") and rates:
                rates.snapshot(cursor, force=True)
            elif key in ("o", "O"):
                args.open = rental.next_destination(args.open)
            elif key in ("d", "D"):
                home = cloud.picker_home()
                mode = d.MODES[(d.MODES.index(d.preference(home)) + 1) % len(d.MODES)]
                try:
                    d.save(home, mode)
                except OSError:
                    notice = "Could not save this theme."
            elif key in d.MOVES:
                if cursor is None:
                    cursor = (
                        len(OPTIONS) - 1
                        if key in ("UP", "k", "WHEEL_UP", "END", "SHIFT_TAB")
                        else 0
                    )
                else:
                    cursor = d.move(cursor, len(OPTIONS), key)
            elif key.startswith("pick:"):
                cursor = int(key[5:])
            elif len(key) == 1 and key.upper() in KEYS:
                cursor = KEYS.index(key.upper())
                if OPTIONS[cursor] in (UPLOAD, TAG, PERSONAL):
                    return cursor
    finally:
        termios.tcsetattr(fd, termios.TCSADRAIN, original)
        print(d.MOUSE_OFF + "\033[?25h\033[?1049l", end="", flush=True)


def _prompt_special_source(item, row):
    """Prompt for GGUF path or listed release tag outside raw mode."""
    if item in (UPLOAD, PERSONAL):
        raw = input("  Path to a GGUF file or Enter to go back: ").strip()
        if not raw:
            return None, ""
        candidate = rental.model_path(raw)
        if candidate.is_file() and candidate.suffix.lower() == ".gguf":
            return (rental.PERSONAL_MODEL if item == PERSONAL else None, candidate), ""
        return None, "Choose an existing GGUF file."
    if item == TAG:
        tag = input("  Model tag or Enter to go back: ").strip()
        if not tag:
            return None, ""
        try:
            resolved = model_tag(tag)
        except ValueError as exc:
            return None, str(exc)
        if row is not None:
            issue = rental.model_issue(resolved, row.vram)
            if issue:
                return None, issue
        return (resolved, None), ""
    return None, ""


def choose_setup(args, d=None, *, current=None):
    """Select full model, Colab-parity Pareto preset, fine-tuning, duration and destination BEFORE picking a GPU."""
    if not d:
        chosen = rental.choose_plain(None, args, "")
        if chosen is None:
            return "CANCEL", None
        item = OPTIONS[chosen]
        if item in (UPLOAD, PERSONAL, TAG):
            pair, _ = _prompt_special_source(item, None)
            return ("SET", pair) if pair else ("CANCEL", None)
        return "SET", (item, None)

    cursor = rental.MODELS.index(current[0]) if (current and current[0] in rental.MODELS) else 0
    notice = ""
    if current:
        # Editing an existing Setup-First configuration jumps straight into Step 2 Preset & Fine-tune!
        action, updated = configure_setup(d, None, args, current, has_setup=True)
        if action == "OK":
            return "SET", updated
        if action == "CLEAR":
            return "CLEAR", None
        if action == "BACK":
            return "CANCEL", None
        if action == "PICK_MODEL" and updated and updated[0] in rental.MODELS:
            cursor = rental.MODELS.index(updated[0])

    while True:
        args.step2_configured = False
        choice = choose_model(d, None, args, cursor, notice, has_setup=bool(current))
        if choice is None:
            return "CANCEL", None
        if choice is CLEAR_SETUP:
            return "CLEAR", None
        cursor = choice
        notice = ""
        item = OPTIONS[cursor]
        if item in (UPLOAD, PERSONAL, TAG):
            pair, err = _prompt_special_source(item, None)
            if err or not pair:
                notice = err
                continue
        else:
            pair = (item, None)
        if getattr(args, "step2_configured", False):
            return "SET", pair
        action, configured = configure_setup(d, None, args, pair, has_setup=bool(current))
        if action == "OK":
            return "SET", configured
        if action == "CLEAR":
            return "CLEAR", None
        if action == "PICK_MODEL" and configured and configured[0] in rental.MODELS:
            cursor = rental.MODELS.index(configured[0])


def setup_descriptor(chosen, args):
    """Build a read-only setup summary dict for gpu_picker & gpu_frame."""
    if not chosen:
        return None
    model, path = chosen
    fbytes = _file_bytes(path)
    cfg = _effective_preview_settings(args, None, model, file_bytes=fbytes)
    return {
        "model": model,
        "path": path,
        "label": (path.name if path is not None else model_name(model, 26)),
        "minutes": getattr(args, "minutes", None) or 60,
        "open": args.open,
        "settings": cfg,
        "disk": rental.disk_size(model),
        "file_bytes": fbytes,
    }


def choose_weights(row, args, d, rates):
    try:
        if not d:
            return rental.pick_weights(row, args, None)
        # If --model / --model-file / --personal-gguf was passed on CLI, jump straight into Step 2 Setup!
        if args.model or args.model_file or getattr(args, "personal_gguf", None):
            direct = rental.pick_weights(row, args, None)
            if direct is None:
                return None
            if rental.has_settings(args):
                return direct
            action, configured = configure_setup(d, row, args, direct, rates=rates, direct_model=True)
            return configured if action == "OK" else None

        cursor = next(
            (i for i, m in enumerate(rental.MODELS) if not rental.model_issue(m, row.vram)),
            0,
        )
        notice = ""
        while True:
            args.step2_configured = False
            choice = choose_model(d, row, args, cursor, notice, rates=rates)
            if choice is None:
                return None
            cursor = choice
            notice = ""
            item = OPTIONS[cursor]
            if item in (UPLOAD, PERSONAL, TAG):
                pair, err = _prompt_special_source(item, row)
                if err or not pair:
                    notice = err
                    continue
            else:
                pair = (item, None)
            if getattr(args, "step2_configured", False):
                return pair
            action, configured = configure_setup(d, row, args, pair, rates=rates)
            if action == "OK":
                return configured
            if action == "PICK_MODEL" and configured and configured[0] in rental.MODELS:
                cursor = rental.MODELS.index(configured[0])
    finally:
        if rates:
            rates.close()


def configure(row, args, d=None, *, checked=None, expires=None, preselected=None):
    rates = None
    if preselected is not None:
        model, path = preselected
        if model and model in rental.MODELS:
            rental.require_fit(model, row.vram, args.open)
        chosen = (model, path)
    else:
        if d and checked and expires:
            rates = ModelRates(row, checked, expires, lambda read: cloud.live_rows(row.project, row.region, read))
        chosen = choose_weights(row, args, d, rates)
        if chosen is None:
            return False
    model, path = chosen
    fbytes = _file_bytes(path)
    eff_cfg = _effective_preview_settings(args, row, model, file_bytes=fbytes) if d else rental.runtime_settings(args)
    plan = plan_for(row, args.minutes, model, path, eff_cfg)
    client = rental.client_for(args.open, plan["settings"])
    if rates and rates.remaining():
        rate = disk_rate(rates.current, model)
        if rate:
            plan["rate"] = rate
    else:
        rate = disk_rate(row, model)
        if rate:
            plan["rate"] = rate
    rental.review(
        plan, subnet_id=args.subnet, path=path, selected=row, start_client=client
    )
    return True
