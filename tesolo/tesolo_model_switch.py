"""Moves a running chat to the model chosen in the /model window.

The window keeps its transcript, drafts, queue, records, goals and folder. Only
what belongs to the model is exchanged, and it is taken from an App built for
the new model. So a moved chat is set up like a window opened on that model,
and a choice that cannot work changes nothing.
"""
from __future__ import annotations

import argparse
from dataclasses import replace
import os
from pathlib import Path
import re
import secrets
import sqlite3
import threading
import time

from tesolo_actions import Moved, _domain
from tesolo_cells import input_char
from tesolo_chat import EFFORTS, runtime, verify_gpu
from tesolo_context import _message_chars
from tesolo_instance import SLOT_PORTS, Window
from tesolo_lens_live import LiveSession
from tesolo_lens_ui import safe
from tesolo_logins import select_login
from tesolo_model_list import (GPU_PORTS, SOFT, VENDOR_OF, VENDORS, Here, ModelWindow, build, find, gpu_name, gpu_row,
                               named, named_slot)
from tesolo_model_sources import Catalog, RentalHold, answers, manager_program
from tesolo_providers import model_id

# What belongs to the model. The chat file and the lens are exchanged separately.
TAKEN = """args provider window simulation rental direct vision_override _direct_caps _direct_caps_pending
    rental_settings chat_only timeout agent commands _full_commands tool_mode port local_gpu allocation
    gpu_error gpu_stop_reason next_gpu_check _gpu_check_misses persistent_effort effort persistent
    _owned_persistent _persistent_error route model model_label model_family model_rows model_query model_descriptions
    phase stats last_call menu_query menu_hidden controls""".split()
WORDS = {"auto": "Auto", "none": "Off", "off": "Off", "minimal": "Min", "low": "Low", "medium": "Med", "high": "High",
         "xhigh": "XHigh", "max": "Max", "ultra": "Ultra", "persistent": "Persistent"}
_IDENTITY = ("TESOLO_WINDOW_PID", "TESOLO_WINDOW_TOKEN",
             "TE_WINDOW_TAG", "TESOLO_ALLOCATION_ID", "TESOLO_ADOPT_TOKEN", "TESOLO_HOME",
             *(f"{who}_INSTANCE_{part}" for who in ("TESOLO",)
               for part in ("SLOT", "TARGET", "ORIGIN", "ENDPOINT", "MODEL", "OUTPUT_LIMIT")))


def _later(work, *args):
    threading.Thread(target=work, args=args, daemon=True).start()


class Switcher:
    """One per App: the open model window, a choice that waits and what the window still holds."""

    def __init__(self, app, folder=None):
        self.app, self.folder = app, folder
        self.catalog = self.window = None
        self.next = None             # (row, effort) that waits for the running answer
        self.joining = None          # (row, effort, window) while Instance Manager works on it
        self.dropped = False         # the user cancelled that join
        self.ready = None            # a GPU joined while an answer was still running elsewhere
        self.flow = False            # send the queue after the switch
        self.parked = None           # a GPU left by the chat and still held by the window
        self.rentals = {}            # this window's shares in rented GPUs, by their ID
        self.sandbox = ("off", None)
        self.box = None              # open sandbox copy, kept for the next model with local tools
        self.tools = ""              # tool mode, kept over a model without tools
        self.books, self.accounts = [], {}
        self.token = secrets.token_hex(8)
        self.home = os.environ.get("TESOLO_HOME")

    # -- the window --------------------------------------------------------
    @property
    def busy(self):
        """A choice is waiting or being applied."""
        return self.next is not None or self.joining is not None

    @property
    def name(self):
        return self.app.chat_label or "This chat"

    def here(self):
        """What answers in this chat now."""
        app, parked = self.app, self.parked.slot if self.parked else None
        if app.gpu_error:
            return Here(parked=parked)
        if app.provider:
            return Here("agent", VENDOR_OF[app.provider], app.agent.model or "", account=app.agent.account,
                        parked=parked)
        if app.rental:
            return Here("rental", model=app.rental.model, url=f"http://127.0.0.1:{app.rental.port}/v1", parked=parked)
        if app.direct:
            return Here("endpoint", model=app.direct.model, url=app.direct.base_url, entry=app.direct.provider_id,
                        parked=parked)
        return Here("gpu", model=app.display_model(), slot=GPU_PORTS.get(app.port), parked=parked)

    def _shown(self, here):
        """As in TEHarness the list already marks the model that takes over after the running answer."""
        row = (self.next or self.joining or (None,))[0]
        kind, *target = row.target if row else ("",)
        if kind == "agent":
            pinned = self.accounts.get(target[0])
            if pinned:
                acct = pinned
            else:
                try:
                    tl = ((self.catalog.hub or {}).get("telogins") if self.catalog else None)
                    acct = select_login(target[0], None, model=row.model or None, hub_telogins=tl).account
                except ValueError:
                    acct = "cli"
            return replace(here, kind=kind, vendor=row.vendor, model=row.model, slot=None, url="", entry="",
                           account=acct)
        if kind == "gpu":
            return replace(here, kind=kind, vendor="", model=row.model, slot=target[0], url="", entry="")
        if kind in ("endpoint", "rental"):
            return replace(here, kind=kind, vendor="", model=row.model, slot=None, url=target[0]["url"],
                           entry=target[0].get("id") or "")
        return here

    def sources(self):
        if self.catalog is None:
            app = self.app
            self.catalog = Catalog(self.folder)
            if app.direct or app.rental:
                # The address this window was opened with stays in the list.
                self.catalog.started_on = dict(
                    kind="rental" if app.rental else "endpoint", id="start", label=app.route, model=app.model,
                    url=self.here().url, has_key=True, tools=not app.chat_only, settings=app.rental_settings,
                    args=app.args)
        return self.catalog

    def _source(self):
        here = self.here()
        return self.catalog.seen(here), self._shown(here)

    def _rows(self):
        here = self.here()
        seen = self.sources().seen(here)
        return here, seen, build(seen, here)[0]

    def _folder(self):
        holder = self.app.window or self.parked
        return holder.home if holder else None

    def open(self, *, force=False, row=None, message=""):
        app = self.app
        self.sources().refresh(self.here(), app.tool_root, force=force, home=self._folder())
        if self.window is None:
            self.window = ModelWindow(self._source, self.name)
        if row is not None:
            self.window.choose(row)              # it stays open and says why
        if message:
            self.window.message = message
        app.focus = app.search = None
        app.status, app.redraw = "", True

    def close_window(self):
        self.window, self.app.redraw = None, True

    def toggle(self):
        self.open() if self.window is None else self.close_window()

    def key(self, key):
        if self.app.pasting:
            if input_char(key):
                self.window.type(self.window.query + key)
            return
        self._answer(self.window.key(key.removeprefix("ALT_") if key in ("ALT_UP", "ALT_DOWN") else key))

    def paste(self, text):
        self.window.type(self.window.query + "".join(ch for ch in text.replace("\n", " ") if input_char(ch)))

    def pointer(self, button, x, y):
        self._answer(self.window.pointer(button, x, y))

    def _answer(self, result):
        if result and result[0] == "choose":
            try:
                self.choose(result[1])
            except (ValueError, OSError) as exc:
                self.failed(exc)
        elif result:
            self.close_window()

    def learned(self, rows):
        """The running agent has just given its model menu for another list."""
        self.sources().learned(self.app.provider, rows)

    # -- choosing ----------------------------------------------------------
    def command(self, rest):
        """/model opens the window, /model NAME chooses as in TEHarness."""
        app, rest = self.app, rest.strip()
        word = rest.lower()
        if word in ("", "list"):
            return self.open(force=bool(word))
        self.sources().load()
        here, seen, rows = self._rows()
        row, effort = find(rows, rest, here)
        slot = named_slot(word)
        if slot is not None and row is None:
            row = gpu_row(slot, seen, here)
        if app.provider:
            hub = ((seen.hub or {}).get("providers") or {}).get(here.vendor) or {}
            menu = [r.name.lower() for r in (*(app.model_rows or ()), *(seen.agents[app.provider].rows or ()))]
            listed = bool(hub.get("models") or menu)
            own = row is not None and row.vendor == here.vendor
            if word == "auto" or not own and (word in menu or not (row and (listed or named(row, word)))
                                              and (not listed or re.search(r"\d", word))):
                # An ID that only the agent itself can judge, as before.
                self.next = None
                app.provider_command("/model", rest)
                app.controls.carry = True
                return None
            model_id(rest)                       # not a model name at all
        mine = next((r for r in rows if r.current and r.target[:1] == ("endpoint",)), None)
        if row is None and mine and word != "auto":    # another model on the same server
            row = replace(mine, key=mine.key + " " + rest, model=model_id(rest), label=f"{mine.name} · {rest}",
                          current=False, target=("endpoint", dict(mine.target[1], model=rest)))
        if row is None:
            way = "pick here or use /preset" if app.window else "pick from list"
            return self.open(message=f'No agent/model matching "{rest}" — {way}')
        if row.note and row.note not in SOFT and not row.current:
            return self.open(row=row)
        return self.choose(row, effort)

    def choose(self, row, effort=""):
        """Apply a choice now, or as soon as the running answer is finished."""
        app = self.app
        self.window, app.redraw = None, True
        here, _, rows = self._rows()
        if self.joining:
            self._drop()
        mine = next((r for r in rows if r.key == row.key), row)
        if mine.current and row.target != ("manager",):
            waited, self.next = self.next, None
            if effort:
                self._set_effort(effort)
            else:
                app.notify(f"{'Staying on' if waited else 'Already on'} {row.title}")
            return self._settled() if waited else None
        if here.kind == "agent" and row.target[0] == "agent" and row.vendor == here.vendor:
            self.next = None
            return self._agent_model(row, effort)
        self.next, self.ready = (row, effort), None
        active = app.controls.active
        if app.turn and active and active.mode == "monitor":
            self._interrupt()                    # it has no end to wait for
        if self._waits(row):
            when = "current turn" if app.turn else "the running command"
            app.notify(f"Switched → {row.title} (context will hand off once {when} finishes)", 8)
        elif row.target[0] == "gpu":
            app.notify(f"Checking {gpu_name(row.target[1])}…", 60)
        return self.poll(asked=True)

    def _agent_model(self, row, effort):
        """Another model of the same agent keeps the agent's own session unless TELogins changes seat."""
        app, agent = self.app, self.app.agent
        tl = (self.sources().hub or {}).get("telogins")
        if getattr(agent, "auto_login", False) and agent.rebind_for_model(row.model or None, telogins_state=tl):
            return self.move(row, effort)
        agent.set_model(row.model or None)
        if effort:
            agent.set_effort(effort)
        elif agent.effort and agent.effort not in (*row.efforts, *(("none",) if "off" in row.efforts else ())):
            agent.set_effort(None)
        if not app.turn:
            app.model_label = agent.model or "CLI default"
        app.controls.carry = True
        app.notify(f"Model → {row.label} ({self.name})" + (" · next message" if app.turn else ""))
        return self._settled()

    def _waits(self, row):
        app = self.app
        if app.controls.job or app.editor or app.rebind_editor:
            return True
        # The GPU picker can open beside an answer that does not come from a GPU of this window.
        return bool(app.turn) and (row.target != ("manager",) or app.local_gpu)

    def poll(self, asked=False):
        """Called in every round of the main loop."""
        app = self.app
        if self.next is None or self.joining or app.closed or self._waits(self.next[0]):
            return
        row, effort = self.next
        if row.target[0] == "gpu" and not self.ready and not self._gpus_known():
            return
        if row.target == ("manager",) and app.text and not asked:
            return                               # it takes the whole screen, never while someone types
        self.next = None
        try:
            self._apply(row, effort)
        except (ValueError, OSError) as exc:
            self.failed(exc)

    def _gpus_known(self):
        """Joining would start a GPU that is off. So its state has to be a fresh one."""
        catalog = self.sources()
        if not manager_program().is_file():
            return True
        if "gpus" not in catalog.jobs:
            if time.monotonic() - catalog.gpus_at < 60:
                return True
            catalog.refresh_gpus(self._folder())
        return False

    def _apply(self, row, effort):
        app, kind = self.app, row.target[0]
        place = row.target[1] if len(row.target) > 1 else None
        if kind == "agent":
            self.move(row, effort)
        elif kind == "manager":
            self._join(row, effort, "popup")
        elif kind == "endpoint":
            if not answers(place["url"]):
                raise ValueError(f"Nothing answers at {place['url']}.")
            self.move(row, effort)
        elif kind == "rental":
            name = place["id"]
            new = name.startswith("tegpu-") and name not in self.rentals
            if new:
                self.rentals[name] = RentalHold(name)
            try:
                self.move(row, effort)
            except BaseException:
                if new:
                    self.rentals.pop(name).close()
                raise
        elif self.ready:
            window, self.ready = self.ready, None
            self.move(row, effort, window=window)
        elif not manager_program().is_file():
            port = SLOT_PORTS[place]
            if not runtime._slot(port) and not answers(f"http://127.0.0.1:{port}/v1"):
                raise ValueError(f"Nothing answers at the private address of {gpu_name(place)}.")
            self.move(row, effort)
        else:
            here = self.here()
            seen = self.sources().seen(here)
            if seen.gpus is None:
                raise ValueError("Instance Manager does not answer.")
            now = gpu_row(place, seen, here)
            if now.again and not row.note:       # it filled up in the meantime
                return self.open(row=replace(row, note=now.note, reason=now.reason, again=True))
            if now.note and not now.again:
                raise ValueError(now.reason)
            app.notify(f"Joining {gpu_name(place)}…", 60)
            self._join(row, effort, "attach", ["--slot", str(place), *(["--replace"] if now.note else [])])
        return None

    def cancel(self):
        """Drop a choice that is not applied yet. False when there is none."""
        if not self.busy:
            return False
        self.next = None
        if self.joining:
            self._drop()
        self.app.notify("Switch cancelled.")
        if not self.joining:
            self._settled()
        return True

    def failed(self, reason):
        app = self.app
        if self.catalog:
            self.catalog.states = {}             # look again before the list is shown next time
        text = "Switch model failed: " + safe(str(reason)).strip()
        app.add("Model", text)
        app.notify(text, 10)
        app.follow()
        app.redraw = True
        self._settled()

    def _settled(self):
        """The queue goes on with whatever answers now."""
        app, flow, self.flow = self.app, self.flow, False
        if flow and not (app.turn or self.busy or app.gpu_error):
            app.next_queued()

    def _interrupt(self):
        """End the running answer. What it has said and the queue are kept."""
        app = self.app
        waiting, app.waiting = app.waiting, []
        app.controls.release_active()
        app.cancel(pause=False)
        app.waiting = waiting

    def steer(self, text):
        """A message for the running answer while a choice waits: it goes to the new model at once."""
        app = self.app
        count = len(app.book.messages)
        self._interrupt()
        if app.active_prompt and len(app.book.messages) == count:
            try:
                app.book.append(app.active_prompt, "[Interrupted mid-turn by user steer.]", provider=app.book.provider)
            except OSError:
                pass                             # it stays in this chat and is written with the next reply
        app.waiting.insert(0, text)
        self.flow = True
        self.poll()

    # -- joining a GPU -----------------------------------------------------
    def _join(self, row, effort, action, flags=()):
        """Instance Manager binds this window to a GPU. The chat moves when that is confirmed."""
        app = self.app
        holder = app.window or self.parked or Window(0, SLOT_PORTS[0], self.token, None, "", "", "", "", None)
        app.rebind_editor = holder.rebind(action, flags, session_id=app.book.id)
        self.joining, self.dropped = (row, effort, holder), False
        app.redraw = True

    def _drop(self):
        self.dropped = True
        if self.app.rebind_editor:
            self.app.rebind_editor.cancel()

    def joined(self, result):
        """Instance Manager has finished."""
        try:
            self._joined(result)
        except (ValueError, OSError, TypeError, KeyError) as exc:
            self.failed(exc)

    def _joined(self, result):
        app = self.app
        (row, effort, holder), self.joining = self.joining, None
        dropped, self.dropped = self.dropped, False
        if result.get("cancelled") or dropped and not result.get("ok"):
            if not dropped:
                app.notify("Closed Instance Manager.")
            return self._settled()
        if not result.get("ok"):
            raise ValueError(result.get("error") or "Could not attach to a GPU.")
        if result.get("open_provider"):
            app.add("Model", "Rented GPUs open in a window of their own. Run instance-manager in a terminal and choose "
                             "the rental there. While it runs, /model lists it here as well.")
            app.follow()
            return self._settled()
        record = result.get("instance")
        if not isinstance(record, dict):
            raise ValueError("Instance Manager did not return a verified GPU binding.")
        if record.get("window_path"):
            holder = replace(holder, home=Path(record["window_path"]).parent.parent)
        if holder.home is None:
            raise ValueError("Instance Manager did not name the folder of this window.")
        window = Window.from_record(holder, record)
        if not app.window:
            self.parked = window                 # given back on exit even if the rest fails
        if dropped and (app.gpu_error or not app.window):
            # Too late to stop it. The window keeps the place, the chat its model.
            app.add("Model", self._stays(window))
            return self._settled()
        binding = window.record()
        verify_gpu(window.port, runtime.allocation_key(window.port), window)
        if (app.window and not app.gpu_error
                and (window.slot, window.allocation) == (app.window.slot, app.window.allocation)):
            app.window = app.controls.options["window"] = window
            app.refresh_model(binding)
            self.environment(app.window)
            app.notify(f"Already on {gpu_name(window.slot)} · {app.display_model()}")
            return self._settled()
        _, _, rows = self._rows()
        entry = next((r for r in rows if r.target == ("gpu", window.slot)), None)
        if entry is None:
            entry = replace(row, key=f"custom::gpu-{window.slot}", vendor="custom", name=gpu_name(window.slot),
                            short=gpu_name(window.slot), model=window.model, target=("gpu", window.slot),
                            label=f"{gpu_name(window.slot)} · {window.model}")
        if record.get("detach_warning"):
            app.add("Instance Manager", safe(str(record["detach_warning"])))
        if app.turn:
            self.next, self.ready = (entry, effort), window
            app.notify(f"Switched → {entry.title} (context will hand off once current turn finishes)", 8)
            return None
        return self.move(entry, effort, window=window)

    def environment(self, window=None):
        """What /hotload and programs started in this window learn about its GPU."""
        for name in _IDENTITY:
            os.environ.pop(name, None)
        home = self.home
        if window:
            home, pid = window.home, os.getpid()
            values = dict(TESOLO_WINDOW_PID=pid, TESOLO_WINDOW_TOKEN=window.token,
                          TE_WINDOW_TAG=window.token, TESOLO_INSTANCE_SLOT=window.slot,
                          TESOLO_INSTANCE_TARGET=window.target, TESOLO_INSTANCE_ORIGIN=window.origin,
                          TESOLO_INSTANCE_ENDPOINT=f"http://127.0.0.1:{window.port}/v1",
                          TESOLO_INSTANCE_MODEL=window.model, TESOLO_INSTANCE_OUTPUT_LIMIT=window.output,
                          TESOLO_ALLOCATION_ID=window.allocation)
            os.environ.update({name: str(value) for name, value in values.items() if value not in ("", None)})
        if home:
            os.environ["TESOLO_HOME"] = str(home)
        else:
            os.environ.pop("TESOLO_HOME", None)

    @staticmethod
    def _stays(window):
        return f"{gpu_name(window.slot)} stays attached to this window until you close it."

    # -- moving the chat ---------------------------------------------------
    def _effort(self, row, wanted):
        """The effort of the chat goes along when the new model has it."""
        app = self.app
        now = wanted or ("" if app.rental else (app.agent.effort or "") if app.provider else
                         "persistent" if app.persistent_effort else app.effort)
        if row.target[0] == "rental":
            return None
        if row.target[0] == "agent":
            names = {"off": "none", "none": "off"}
            return next((level for level in (now, names.get(now), "xhigh" if now == "persistent" else None)
                         if level and (level in row.efforts or level == wanted)), None)
        now = {"none": "off", "minimal": "low", "max": "xhigh", "ultra": "xhigh"}.get(now, now)
        return now if now in (*EFFORTS, "persistent") else None

    def _options(self, row, effort, window):
        """The options of a window opened on this model in the same folder."""
        app, kind = self.app, row.target[0]
        place = row.target[1] if kind in ("endpoint", "rental") else {}
        entry, start = place.get("entry") or {}, place.get("args")
        options = argparse.Namespace(**vars(app.args))
        values = dict(provider=None, login=None, account=None, port=None, endpoint=None, direct=None, window=window,
                      model=row.model or None, effort=self._effort(row, effort), resume=None, resume_last=False,
                      context_window=entry.get("context_window"), preserve_reasoning=False, vision=None,
                      api_key_env=entry.get("api_key_env") or "", provider_id=place.get("id") or "",
                      rental_settings=None, chat_only=False, toolset=None, workspace=app.tool_root)
        if start:                                # it was opened with this address
            values.update({name: getattr(start, name, None) for name in (
                "context_window", "preserve_reasoning", "vision", "api_key_env", "provider_id", "rental_settings",
                "chat_only")})
        elif kind == "rental":
            settings = place.get("settings") or {}
            values.update(rental_settings=settings if len(settings) == 6 else None, chat_only=not place.get("tools"))
        url = (place.get("url") or "").replace("://0.0.0.0", "://127.0.0.1", 1)
        if kind == "agent":
            tl = (self.sources().hub or {}).get("telogins")
            values.update(provider=row.target[1], account=self.accounts.get(row.target[1]), telogins_state=tl)
        elif kind == "gpu":
            values["port"] = SLOT_PORTS[row.target[1]]
            slot = {} if window else runtime._slot(values["port"])
            values["model"] = window.model if window else slot.get("model_id") or slot.get("model") or values["model"]
        else:
            values["endpoint" if kind == "rental" else "direct"] = url
        timer = app.agent.timeout if app.provider else app.timeout
        if app.rental_settings and timer == app.rental_settings["timeout"]:
            timer = 0                            # it was the rental's own timer
        if values["rental_settings"]:
            timer = timer or values["rental_settings"]["timeout"]
        values.update(timeout=timer, tools=self.tools or app.tool_mode)
        if values["chat_only"]:
            values.update(tools="off", workspace=None)
        vars(options).update(values)
        return options

    def _voice(self, row):
        return row.name if row.vendor in VENDORS else row.label

    def move(self, row, effort="", window=None):
        """Go on with this model. Nothing is touched before the new side is complete."""
        app = self.app
        here, _, rows = self._rows()
        speaking = [r for r in rows if r.current and r.target != ("manager",)]
        speaking += [r for r in rows if here.kind == "agent" and r.vendor == here.vendor]
        source = self._voice(speaking[0]) if speaking else app.route
        if not app.chat_only:
            self.tools = app.tool_mode
        if app.provider:
            if getattr(app.agent, "auto_login", False):
                self.accounts.pop(app.provider, None)
            else:
                self.accounts[app.provider] = app.agent.account
        fresh = type(app)(self._options(row, effort, window))

        notes, left, stopped = [], app.window, bool(app.gpu_error)
        old, domain, messages = app.book, _domain(app), app.book.messages
        fleet = app.controls.state.get("fleet")
        self._leave(fresh)
        for name in TAKEN:
            if hasattr(fresh, name):
                setattr(app, name, getattr(fresh, name))
            elif hasattr(app, name):
                delattr(app, name)
        if row.target[0] == "gpu" and not window:
            app.route = gpu_name(row.target[1]).upper()
        self._book(fresh.book, old, domain, messages, source, row)
        self._sandbox(row, notes)
        app.controls.carry = True
        app.controls.bind(app)

        if window:
            self.parked = None
        elif left:
            self.parked = left
            if not stopped:
                notes.append(self._stays(left))
        if here.kind == "rental":                # without a holder it would end at once, with the files on it
            notes.append("The rented GPU stays on until you close this window and is charged until then.")
            start = self.sources().started_on
            if start and start["url"] == here.url:
                notes.append("When its time runs out, this window closes too.")
        if fleet and app.local_gpu and not app.controls.state.get("fleet"):
            notes.append("Fleet workers stay with the previous GPU. /fleet on connects them here.")
        self.environment(app.window)
        if app.viewer and app.local_gpu:
            app.lens = LiveSession(app.lens_route(app.book.id))
            app.lens.boundary(False)
        if app.local_gpu:
            _later(app.online)
        if not app.provider and not app.rental:
            app._save_effort("persistent" if app.persistent_effort else app.effort)
        if app.persistent and messages:
            app.remember_turns()
        if app.controls.state.get("fleet") is False:
            app.controls._persist_fleet(app)
        moved = getattr(app, "chat_moved", None)
        if moved:
            moved(old.id)
        text = f"Switched → {row.title}" + (" (context handed off)" if messages else "")
        if app.transcript or notes:
            app.add("Model", "\n".join((text, *notes)))
        app.notify(text, 8)
        app.follow()
        app.redraw = True
        self._settled()

    def _leave(self, fresh):
        """Close what belongs to the old model."""
        app, old, new = self.app, self.app.controls, fresh.controls
        app._sync_client_activity(force_clear=True)
        if getattr(app, "model_query", None):
            app.model_query.stop()
        for lens in (app.lens, fresh.lens):
            if lens:
                lens.close()
        app.lens, app.lens_running, app.focus = None, False, None
        with app.events.mutex:
            app.events.queue.clear()             # late news of the old model
        if old.state.get("fleet_engine") == "v6":
            context = old.commands(app)
            _later(context.services.stop_v6_hub_sync, context)
        if not (app.provider or app.chat_only):
            self.sandbox = app.sandbox, app.sandbox_identity
        if app.sandbox != "off":
            self.box, app.workspace = app.workspace, None
        app.close_tools()
        if app._owned_persistent and app.persistent:
            app.persistent.close()
        # Goals, records and staged images belong to the chat, workers to its GPU.
        new.actions.close()
        new.actions, new.cycles, new.bound = old.actions, old.cycles, None
        kept = {name: value for name, value in old.state.items() if not name.startswith("fleet")}
        if old.state.get("fleet") is False:
            new.state = {"fleet": False, **kept}
        else:
            new.state = {**{name: value for name, value in new.state.items() if name.startswith("fleet")}, **kept}
        close = getattr(fresh, "close_session_resources", None)
        if close:
            close()                              # its entry among the open windows

    def _book(self, archive, old, domain, messages, source, row):
        """The conversation goes on in a file of the new model. The old file stays as it is."""
        app = self.app
        here = _domain(app)
        if messages:
            voices = getattr(old, "voices", ((0, source),))
            archive = Moved(archive, messages, here, (*voices, (len(messages), self._voice(row))))
            if app.provider and not app.persistent:
                # Back before anything was said: the agent still knows this chat.
                archive = next((b for d, b in reversed(self.books) if d == here and b.messages == messages), archive)
            self.books.append((domain, old))
        with app._fleet_alerts_lock:
            app.book = archive
            app._fleet_wake_pending.clear()
        app._fleet_badge, app._fleet_badge_at = "", -15.
        app._provider_ctx_hash = None
        app.metrics = {}
        if messages:
            app.metrics["prompt_tokens"] = (sum(map(_message_chars, messages)) + 2) // 3
        actions, status, expiry = app.controls.actions, app.status, app.expiry
        try:
            actions.carry(app, domain, old.id)
            if app.chat_label:
                actions._rename(app, app.chat_label)
        except (ValueError, OSError, sqlite3.Error):
            app.add("Model", "The saved requests, tasks and the name of this chat could not be carried over.")
        app.status, app.expiry = status, expiry

    def _sandbox(self, row, notes):
        """A sandbox limits TESolo's own tools. An agent brings its own rules."""
        app, mode = self.app, self.sandbox[0]
        app.sandbox, app.sandbox_identity = "off", None
        if mode == "off":
            return
        if app.provider or app.chat_only:
            if app.provider:
                notes.append(f"Sandbox {mode} applies to TESolo's own tools. {row.name} controls its access itself.")
            return
        app.sandbox, app.sandbox_identity = self.sandbox
        app.workspace, self.box = self.box, None
        try:
            app.save_sandbox(app.book, mode, app.tool_root)
        except OSError:
            pass

    # -- the rest of the window's life -------------------------------------
    def step_effort(self, delta):
        """Alt+Up and Alt+Down, as in TEHarness."""
        app = self.app
        _, _, rows = self._rows()
        row = next((r for r in rows if r.current and r.target != ("manager",)), None)
        if app.provider:
            levels, now = (row.efforts if row else ()), app.agent.effort
        else:
            levels, now = (() if app.rental else EFFORTS), app.effort
        if not levels or app.gpu_error:
            return app.notify(f"{row.short if row else app.display_model()} uses fixed default effort")
        if now not in levels:
            now = row.default_effort if row else ""
        if now in levels:
            level = levels[(levels.index(now) + delta) % len(levels)]
        else:
            level = levels[0 if delta > 0 else -1]
        return self._set_effort(level)

    def _set_effort(self, level):
        app = self.app
        if app.provider:
            app.agent.set_effort(level)
        else:
            app.set_effort(level)
        app.notify(f"Effort → {WORDS.get(level, level)}")

    def reset(self):
        """Another conversation starts in this window."""
        self.books.clear()
        box, self.box = self.box, None
        if box:
            _later(box.close)

    def held(self):
        """The GPU this window has to give back when it closes."""
        parked = self.parked
        if self.app.window or not parked:
            return self.app.window
        # Without its record the manager would act on whatever uses that GPU now.
        record = parked.home / "window-instances" / f"win-{parked.token}.json"
        return parked if record.is_file() else None

    def shares(self):
        """/hotload replaces the program in this window. What the window holds goes on in the new one."""
        for share in self.rentals.values():
            os.set_inheritable(share.file.fileno(), True)
        return {name: share.file.fileno() for name, share in self.rentals.items()}

    def take(self, shares):
        self.rentals = {name: RentalHold.handed_over(fd) for name, fd in shares.items()}

    def close(self):
        if self.catalog:
            self.catalog.close()
        if not self.app.reload_plan:
            for share in self.rentals.values():
                share.close()
        if self.box:
            self.box.close()
