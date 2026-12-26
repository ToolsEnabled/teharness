#!/usr/bin/python3
"""Native TESolo terminal. Chat and the Jacobian lens share one input and render loop."""
from __future__ import annotations

import argparse
import base64
import hashlib
import subprocess
import json
import os
import queue
import re
import secrets
import select
import shlex
import signal
import shutil
import sys
import tempfile
try:
    import termios
except ImportError:
    termios = None
import threading
import time
import traceback
try:
    import tty
except ImportError:
    tty = None
from collections import deque
from dataclasses import replace
from datetime import datetime, timezone
from itertools import count as sequence
from pathlib import Path
import tesolo_tools as toolsets

_FAST_MCP_FLAGS = frozenset({
    "--tools-mcp", "--tools", "--toolset", "--workspace", "--knowledge",
    "--knowledge-dir", "--knowledge-config", "--fra", "--fleet",
    "--browser", "--no-browser", "--raw", "--vision",
})
if (
    __name__ == "__main__"
    and "--tools-mcp" in sys.argv[1:]
    and all(not a.startswith("-") or a in _FAST_MCP_FLAGS for a in sys.argv[1:])
):
    os.umask(0o077)
    def _mcp_interrupted(signum, _frame):
        raise SystemExit(128 + signum)
    if hasattr(signal,"SIGHUP"): signal.signal(signal.SIGHUP, _mcp_interrupted)
    signal.signal(signal.SIGTERM, _mcp_interrupted)
    _fp = argparse.ArgumentParser(prog="tesolo")
    _fp.add_argument("--tools-mcp", action="store_true")
    _fp.add_argument("--tools", default=None)
    _fp.add_argument("--toolset", default=None)
    _fp.add_argument("--workspace", type=Path, default=None)
    _fp.add_argument("--knowledge", action="store_true")
    _fp.add_argument("--knowledge-dir", type=Path, default=None)
    _fp.add_argument("--knowledge-config", default=None)
    _fp.add_argument("--fra", action="store_true", default=False)
    _fp.add_argument("--fleet", action="store_true")
    _fbg = _fp.add_mutually_exclusive_group()
    _fbg.add_argument("--browser", dest="browser", action="store_true", default=None)
    _fbg.add_argument("--no-browser", dest="browser", action="store_false", default=None)
    _fp.add_argument("--raw", action="store_true")
    _fp.add_argument("--vision", action="store_true", default=None)
    _fargs = _fp.parse_args()
    try:
        raise SystemExit(toolsets.run_cli(_fargs) or 0)
    except ValueError as _exc:
        _fp.error(str(_exc))
    except OSError:
        _fp.error("Cannot open the requested workspace or toolset.")

import tesolo_teharness
from tesolo_controls import Controls
from tesolo_actions import queue_command
from tesolo_voice import VOICE_SLASH_COMMANDS, VoiceController

from tesolo_cells import cell_len, chop_cells, cursor_step, fits, input_char, tail_cells
from tesolo_persistent import PersistentStore
from tesolo_chat import Archive, CompletedTools, EFFORTS, PORTS, SESSION, Turn, Workspace, lens_request, normalize_priority, report_client_activity, request, resolve_default_priority, served, strip_persistent_tags
from tesolo_chat import GPUUnavailable, runtime, verify_gpu
from tesolo_context import _message_chars as _ctx_message_chars
from tesolo_instance import DirectEndpoint, RentalEndpoint, VALID_SLOTS, Window
from tesolo_logins import executable as login_executable, has_telogins, logins
from tesolo_model_list import backdrop_style
from tesolo_model_switch import Switcher
from tesolo_model_server import UNKNOWN_MODEL
from tesolo_models import ModelQuery, selected
from tesolo_providers import (PROVIDERS, Provider, ProviderTurn, handoff_draft, model_id,
                              native_input, provider_status, timeout_seconds)
from tesolo_lens_ui import _design
from tesolo_lens_controls import live_operation, read_key
from tesolo_lens_live import LiveSession, Snapshot, identity, observed, phase_name
from tesolo_lens_ui import (Menu, Row, ansi_styles, palette, appearance_mode, paint, safe, fit, padded, first_fit,
                            mass_text, compact, spell, choices, by_id, trend,
                            shift_spans, keycap_spans, _trend_spans, _detect_theme_from_style)

HOME=toolsets.state_root()
_IMPORT_HOME=HOME
_COLAB_SLOTS=tuple(str(i) for i in range(1,9))
HOTLOAD_API=1

def installed_release():
    """Resolve once so a concurrent install cannot mix two releases."""
    root=Path.home()/".local/share/tesolo"
    release=(root/"current").resolve(strict=True)
    if release.parent!=(root/"releases").resolve() or not re.fullmatch("[0-9a-f]{16}",release.name):
        raise ValueError("Invalid TESolo release path.")
    raw=(release/"manifest.json").read_bytes()
    if hashlib.sha256(raw).hexdigest()[:16]!=release.name:
        raise ValueError("TESolo release manifest mismatch.")
    manifest=json.loads(raw)
    if not isinstance(manifest,dict) or "tesolo_native.py" not in manifest:
        raise ValueError("Missing native entry point.")
    for name,digest in manifest.items():
        path=release/name
        if (Path(name).name!=name or path.is_symlink() or not path.is_file()
                or hashlib.sha256(path.read_bytes()).hexdigest()!=digest):
            raise ValueError("Incomplete TESolo release. This window is unchanged.")
    try:
        check=subprocess.run([sys.executable,"-EsB","-c",
            "import tesolo_native as n; assert n.HOTLOAD_API==1; n.parser().parse_args()"],
            cwd=release,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,timeout=10)
    except subprocess.TimeoutExpired:
        raise ValueError("TESolo reload check timed out.") from None
    if check.returncode:raise ValueError("This release did not pass the hotload startup check.")
    return release



def theme_home():
    """Resolve appearance storage. Prefer standalone TESolo state unless an explicit profile home is set."""
    if os.environ.get("TESOLO_STATE_HOME"):
        return Path(os.environ["TESOLO_STATE_HOME"]).expanduser()
    if os.environ.get("TESOLO_HOME"):
        return Path(os.environ["TESOLO_HOME"]).expanduser()
    return HOME


def _estimate_tokens(messages):
    if not messages:
        return 0
    chars = sum(_ctx_message_chars(m) for m in messages if isinstance(m, dict))
    return max(1, (chars + 2) // 3) if chars > 0 else 0


def terminal_size(fd):
    try:
        size=os.get_terminal_size(fd)
    except OSError:
        size=shutil.get_terminal_size()
    return max(1,size.columns-1),max(1,size.lines)

PAGES={"":"live","live":"live","menu":"quick","details":"details","trace":"trace","layers":"layers",
       "hook":"once","loop":"loops","hooks":"hooks","loops":"hooks","track":"track","tune":"tune",
       "vectors":"steer","rank":"rank","decoder":"decoder","depth":"depth","compare":"compare",
       "help":"guide","guide":"guide","tests":"tests","dose":"dose","learning":"learning","optimizer":"learning",
       "status":"details","inspect":"live","finder":"finder","presets":"presets","preset":"presets"}
COMMANDS=("/jlens","/jlens persist on","/jlens persist off","/jlens on","/jlens off","/jlens toggle","/thinking","/thinking on","/thinking off","/clear",
          "/jlens menu","/jlens edit ","/jlens pin ","/jlens gap ","/jlens clear","/jlens layer ","/jlens scope ",
          "/jlens trace","/jlens learning","/jlens details","/jlens inspect","/jlens guide","/jlens tests","/jlens dose","/jlens finder",
          "/jlens presets","/jlens preset use ","/jlens preset save ","/jlens preset load ",
          "/theme light","/theme dark","/theme tokyo night","/theme auto",
          "/jlens hooks","/jlens track","/jlens track verify","/jlens tune","/jlens tune target=","/jlens hook ","/jlens loop ","/jlens loop pause","/jlens loop resume","/jlens loop stop",
          "/effort ","/effort persistent","/budget ","/agent ","/limit ","/timeout ","/settings","/compact","/queue","/queue edit","/unqueue","/retry","/retry fresh","/new","/busy","/busy steer","/busy queue",
          "/model","/model list",
          "/knowledge","/knowledge on","/knowledge off","/knowledge temporary","/knowledge temp","/knowledge status",
          "/browser","/browser on","/browser off","/browser status",
          "/api-only","/api-only on","/api-only off","/api-only status",
          "/raw","/raw on","/raw off","/raw status",
          "/fast","/fast on","/fast off","/ultrafast","/ultrafast on","/ultrafast off",
          "/join-TEHarness","/join-TEHarness dock","/detach-TEHarness","/dock-TEHarness","/pop-in",
          *VOICE_SLASH_COMMANDS,
          "/stop","/help","/exit","/end")
MODEL_HELP=("Model", "/model or Alt+M lists everything this chat can run on: installed agents, GPUs, private servers and custom APIs. Type to filter, then use arrows and Enter. The conversation goes on with the new model. /model NAME chooses it directly. Alt+↑ and Alt+↓ change the effort.")
HELP=(
    MODEL_HELP,
    ("Chat", "Enter sends. While busy, messages stay visible above the composer and send in order. /queue shows all of them. /queue edit opens an unsent draft. Use the wheel to scroll and End to follow replies. Hold Shift to select text."),
    ("Voice", "/voice toggles local zero-GPU duplex voice (Whisper STT + Piper/Kokoro CPU TTS). /voice dictate inserts speech into the prompt draft. /voice mute | unmute | tts on|off | engine piper|kokoro | voice NAME | speed N | model NAME | barge-in on|off | setup | status."),
    ("Busy Enter", "Alt+Q switches what Enter does while a turn is running: steer sends your message into the current turn immediately, queue holds it for after the reply. /busy shows or sets the mode."),
    ("Appearance", "/theme light, /theme dark, /theme tokyo night or /theme auto changes chat, the inspector and Instance Manager."),
    ("Live controls", "/jlens off hides the viewer and stops polling. /jlens on restores it. F2 or /jlens opens the inspector. Alt+J cycles views. Esc or Q returns to chat."),
    ("Thinking", "/thinking on shows thinking text if the model sends it. /thinking off hides and clears it. It stays out of saved chats and the next prompt."),
    ("Steer", "Alt+E or /jlens edit +ocean -forest 3% changes this generation. /jlens clear resets it. Alt+V opens layer tests."),
    ("When to steer", "F2 then 2 then W sets thinking only, answer only or all decisions. Try /jlens scope answer before adding a vector."),
    ("Presets", "F2 then G previews signed tokens. Adjust with +/− and W. /jlens preset use verify 2% replaces this layer's vectors. U undoes it."),
    ("Hooks", "F2 then B schedules steering. /jlens loop verify on=8 every=32 times=4. /jlens loop pause pauses steering. Resume, restart or stop from B."),
    ("Feedback", "/jlens track verify learns a 16-decision baseline, then corrects low alignment up to 8 times per 32 decisions. B shows the actual changes."),
    ("Tune", "B then T or /jlens tune target=0.75 memory=4 cap=2.5% adjusts an active tracker and keeps its baseline and budget."),
    ("Explore", "In the inspector press 0 for the menu, / to search, P to pin, K for a target gap, 4 for trace, Z for depth and ? for the guide."),
    ("Replies", "/limit shows the current budget. /limit 16K sets tokens per model call. /limit auto follows the GPU preset. Thinking, answers and tool calls share this budget."),
    ("Reasoning", "/effort off, low, medium, high, xhigh or persistent. /budget 384 asks for up to 384 thinking tokens. /budget auto restores the model default."),
    ("Sandbox", "/sandbox off gives full host access. /sandbox restricted keeps work in this folder. /sandbox full uses a disposable copy. /sandbox shows the mode."),
    ("Agent", "/tools on gives the agent a compact everyday core with tool discovery. /tools minimal exposes the lean 5-6 core tools. /tools full loads the shared catalog. /tools off disconnects optional tools. /knowledge on|off and /browser on|off are opt-in (default off). /toolbuilder and /toolsengine manage custom toolsets. /retry uses completed tool results after a broken reply. /retry fresh starts the prompt over and may repeat actions."),
    ("Timeout", "/timeout 300 sets a five-minute turn timer. /timeout 0 turns it off. The GPU idle setting is separate."),
    ("Session", "/clear resets the screen and conversation. /new starts a chat. Use --list and --resume ID to return. /hotload loads the installed release after a turn. Ctrl+C stops a turn. /end or /exit closes this window."),
)

PRESET_COMMANDS=("/preset","/preset list","/preset --slots ","/preset --context ","/preset --windows ",
                 "/preset --idle-timeout ","/preset --output-limit ","/preset --kv-pool ")
ENGINE_COMMANDS=("/preset --engine ","/preset --engine gguf","/preset --engine tesolo-v2","/preset --engine cpu",
                 "/preset --engine mixed","/preset --device-budget-mib ","/preset --experts ")
PROVIDER_COMMANDS=("/settings","/account","/accounts","/clear","/compact","/native ","/use",*("/use "+cli for cli in PROVIDERS),
                   "/model","/model list","/effort ","/fast","/fast on","/fast off","/ultrafast","/ultrafast on","/ultrafast off",
                   "/api-only","/api-only on","/api-only off","/api-only status",
                   "/raw","/raw on","/raw off","/raw status",
                   "/knowledge","/knowledge on","/knowledge off","/knowledge temporary","/knowledge temp","/knowledge status",
                   "/browser","/browser on","/browser off","/browser status",
                   "/join-TEHarness","/join-TEHarness dock","/detach-TEHarness","/dock-TEHarness","/pop-in",
                   "/thinking on","/thinking off","/timeout ",
                   "/theme light","/theme dark","/theme tokyo night","/theme auto","/busy","/busy steer","/busy queue",
                   *VOICE_SLASH_COMMANDS,
                   "/queue","/queue edit","/unqueue","/retry","/retry fresh","/new","/stop","/help","/exit","/end")
PROVIDER_HELP=(
    *HELP[:3],
    ("Settings", "F2 shows your CLI and folder. /model followed by a space and /effort open this CLI's own choices. Type to filter, then use arrows and Enter. Choose auto for CLI defaults. /thinking on shows available reasoning summaries."),
    ("Timeout", "/timeout 300 gives each turn five minutes. /timeout 0 turns off the timer."),
    ("Native", "Use /native /command or //command to send a literal slash line to this CLI. Its input mode may treat commands as plain text. TESolo adds no project notes or attachments."),
    ("Login", "/account lists CLI and TELogins profiles. /account NAME starts a fresh chat. The whole team uses that login until you switch. /use NAME --account LOGIN changes provider and login together."),
    ("Switch CLI", "/use lists installed CLIs. /use codex, /use grok, /use gemini or /use claude starts a new chat here. Add a model ID if needed. Review the last exchange as a draft before pressing Enter. Add --fresh to skip the draft."),
    ("Permissions", "TESolo runs every CLI without permission prompts. Tool actions start at once. Ctrl+C or /stop interrupts them."),
    ("Tools", "/tools on connects a compact everyday ToolsEngine core. /tools minimal keeps the lean 5-6 core tools. /tools full adds the shared catalog. /tools off disconnects TESolo tools. /knowledge on|off, /browser on|off, and /raw on|off are opt-in toggles. /toolbuilder and /toolsengine manage custom toolsets."),
    ("Stop", "Ctrl+C or /stop interrupts the turn. /retry sends your last prompt again. If the CLI reported tool activity, review completed work first. /retry fresh can repeat actions."),
    ("Appearance", "/theme light, /theme dark, /theme tokyo night or /theme auto. PgUp and PgDn scroll."),
    ("Session", "/clear or /new starts another conversation. Use --list and --resume ID with the same --provider to return. /exit closes TESolo."),
)

def chat_root(provider):
    return HOME/"chats"/provider if provider else HOME/"chats"


def command_options(app):
    return dict(private=True,window=app.window,simulation=app.simulation,local=not (app.provider or app.rental))


COMMAND_INFO={
    "/sandbox":"Choose off, restricted to this folder, or full isolation",
    "/tools":"Choose which tools this agent can use",
    "/model":"Switch agent/model mid-chat (Alt+M)",
    "/preset":"Change the settings of this GPU",
    "/native":"Pass /command to this CLI, also //command",
    "/account":"Choose one login for this chat and its subagents",
    "/use":"Choose a CLI and review a handoff draft",
    "/settings":"Show model, limits and controls",
    "/toolsengine":"Switch, list, or set default custom toolset",
    "/toolbuilder":"Open interactive ToolBuilder to create custom toolsets",
    "/knowledge":"Toggle isolated workspace Knowledge MCP (default off)",
    "/browser":"Toggle browser automation tools (default off)",
    "/api-only":"Toggle stripped vendor CLI API-only adapter mode (default on)",
    "/raw":"Toggle bare-metal raw mode (strips CLI bloat, routes via lean MCP)",
    "/fra":"Toggle remote connected-computer FRA tools (default off)",
    "/join-TEHarness":"Link this window to shared TEHarness services (or 'dock' into TEHarness)",
    "/detach-TEHarness":"Unlink from TEHarness services while staying open in SOLO mode",
    "/dock-TEHarness":"Dock this TESolo session into TEHarness and close this window",
    "/pop-in":"Dock this TESolo session into TEHarness and close this window",
    "/fast":"Toggle fast speed tier (Codex/Claude)",
    "/ultrafast":"Toggle ultrafast speed tier (Codex)",
    "/accounts":"Alias for /account",
    "/thinking":"Show or hide thinking from this model",
    "/trace":"Expand or collapse activity · Ctrl+O",
    "/jlens":"View or steer live model decisions",
    "/limit":"Set reply tokens per model call",
    "/timeout":"Set the turn timer, or 0 for off",
    "/effort":"Change reasoning effort",
    "/budget":"Set thinking tokens per call",
    "/goal":"Set an objective for this chat",
    "/loop":"Repeat a prompt at an interval",
    "/scheduler":"Let this chat choose its next check",
    "/hillclimb":"Work toward a goal over several turns",
    "/monitor":"Live monitor that stays alive continuously without stopping",
    "/event-owner":"Own an event-driven workflow with triggers and living plan",
    "/task-owner":"Own a task end-to-end with living plan and wake checks",
    "/event-planner":"Plan and coordinate event-triggered workflows",
    "/queue":"Review queued prompts and held drafts",
    "/busy":"Enter while busy: steer now or queue · Alt+Q toggles",
    "/voice":"Local CPU voice control (duplex default, /voice dictate for draft)",
    "/workflows":"Save, inspect and run a series of prompts",
    "/hooks":"Manage agent lifecycle hooks",
    "/unqueue":"Remove the last queued message",
    "/hotload":"Load the installed TESolo release in this window after a turn",
    "/stop":"Interrupt the current turn",
    "/retry":"Retry the latest prompt",
    "/retry fresh":"Start over, even if tools already ran",
    "/compact":"Compact earlier conversation history to free context",
    "/clear":"Clear the screen and start fresh",
    "/new":"Start another conversation",
    "/theme":"Switch light, dark, Tokyo Night or automatic",
    "/agent":"Turn workspace tools on or off",
    "/allow":"Approve one requested action",
    "/deny":"Decline one requested action",
    "/attach":"Add a file to the next message",
    "/mention":"Insert a path into your message",
    "/interrupt":"Stop the current turn",
    "/rewind":"Edit an earlier message on a new branch",
    "/fork":"Continue in a separate chat from the latest reply",
    "/move":"Choose a parent conversation",
    "/cloud":"Draft a cloud task for review",
    "/request":"Save an instruction for this workspace",
    "/task":"Save a task",
    "/ask":"Save a question",
    "/requests":"Show saved instructions",
    "/asks":"Show saved questions",
    "/tasks":"Show saved tasks",
    "/system-prompt":"View or edit the native system prompt",
    "/agents.md":"View or edit project instructions",
    "/project-list":"List project folders",
    "/depth":"Set local model passes",
    "/project":"Show or select the working folder",
    "/copy":"Copy a response",
    "/messages":"Find and copy an individual message",
    "/resume":"List or reopen a saved chat",
    "/rename":"Name this chat",
    "/files":"Browse workspace files and mention one",
    "/workspace":"Show or change the current folder",
    "/help":"Show commands and shortcuts",
    "/end":"Close this window",
    "/exit":"Exit TESolo",
}
def command_help(cmd):
    name,_,option=cmd.strip().partition(" ")
    if name=="/use" and option in PROVIDERS:
        return "Start a new "+PROVIDERS[option][0]+" chat here"
    if name=="/queue" and option:
        return {"edit":"Review a draft or replace N with new text", "remove":"Remove message N",
                "clear":"Clear this queue and keep held drafts", "--":"Send a message beginning with edit, remove or clear"}.get(option,"Review the queue")
    if name=="/tools" and option:
        return {"minimal":"Core file and web tools","on":"Everyday tools for projects and research",
                "off":"Disconnect optional tools","full":"All shared tools",
                "list":"Browse the active tools"}.get(option,"Full catalog and local tools")
    if name=="/theme" and option:
        return {"light":"Light theme","dark":"Dark theme",
                "tokyo night":"Tokyo Night theme (AGY terminal palette)",
                "tokyo-night":"Tokyo Night theme (AGY terminal palette)",
                "auto":"Follow terminal light or dark mode"}.get(option,"Switch theme")
    for stem,label in (("task","Task"),("request","Instruction"),("ask","Question")):
        suffix=name[len(stem)+1:]
        if name.startswith("/"+stem) and suffix in ("session","tree","thread"):
            return label+" for "+{"session":"this session","tree":"this chat and branches","thread":"this chat only"}[suffix]
    if option:
        if name.lower()=="/join-teharness" and option.lower()=="dock":
            return "Dock this session into TEHarness and close this window"
        if name.lower()=="/knowledge" and option.lower() in ("temporary","temp"):
            return "Enable ephemeral temporary Knowledge store for this live window only"
        return {"on":"Enable","off":"Disable","toggle":"Switch on or off","edit":"Edit",
                "list":"List available options","clear":"Clear current changes",
                "menu":"Show menu","status":"Show current state"}.get(option,option.lstrip("-").replace("-"," ").capitalize())
    if name in COMMAND_INFO:
        return COMMAND_INFO[name]
    low_name = name.lower()
    for k, v in COMMAND_INFO.items():
        if k.lower() == low_name:
            return v
    return name.lstrip("/").replace("-"," ").capitalize()

def later(fn,*args,**kwargs):
    threading.Thread(target=fn,args=args,kwargs=kwargs,daemon=True).start()


_CRASH_LOG_MAX = 512 * 1024
_CRASH_LOG_KEEP = 256 * 1024


def _crash_log_path():
    return HOME / "crashes.log"


def _log_crash(kind, detail="", *, exc=None, app=None):
    """Append a bounded, private (0600) crash/exit record to crashes.log. Never raises."""
    try:
        path = _crash_log_path()
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        stamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
        meta = [f"pid={os.getpid()}", f"kind={kind}"]
        if app is not None:
            route = getattr(app, "route", "") or ""
            port = getattr(app, "port", "")
            port_s = port.base_url if isinstance(port, DirectEndpoint) else str(port)
            phase = getattr(app, "phase", "") or ""
            hop = getattr(app, "hop", 0)
            meta.extend([f"route={safe(route)}", f"port={safe(port_s)}", f"phase={safe(phase)}", f"hop={hop}"])
        lines = [f"[{stamp}] " + " ".join(meta)]
        if detail:
            lines.append("  detail: " + safe(str(detail))[:1000])
        if exc is not None:
            tb = "".join(traceback.format_exception(type(exc), exc, exc.__traceback__))
            if len(tb) > 8192:
                tb = tb[:8192] + "\n  ... (traceback truncated)\n"
            lines.append(tb.rstrip("\n"))
        entry = ("\n".join(lines) + "\n").encode("utf-8", errors="replace")
        # Bound log growth atomically while refusing symlinks.
        try:
            st = os.lstat(path)
            if os.path.islink(path):
                return
            if st.st_size + len(entry) > _CRASH_LOG_MAX:
                with os.fdopen(os.open(path, os.O_RDONLY | getattr(os,"O_NOFOLLOW",0)), "rb") as fp:
                    tail = fp.read()[-_CRASH_LOG_KEEP:]
                nl = tail.find(b"\n")
                if nl >= 0:
                    tail = tail[nl + 1:]
                with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".crashes-", delete=False) as tmp:
                    tmp.write(tail + entry)
                    tmp_path = tmp.name
                os.chmod(tmp_path, 0o600)
                os.replace(tmp_path, path)
                return
        except FileNotFoundError:
            pass
        fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT | getattr(os,"O_NOFOLLOW",0), 0o600)
        try:
            os.write(fd, entry)
        finally:
            os.close(fd)
    except Exception:
        pass


def _clipboard_read():
    """Read UTF-8 text from the local clipboard (Wayland/X11/macOS), bounded and non-blocking."""
    if os.environ.get("SSH_CONNECTION") or os.environ.get("SSH_TTY"):
        return ""
    if sys.platform == "darwin":
        candidates = (["pbpaste"],)
    elif os.environ.get("WAYLAND_DISPLAY"):
        candidates = (["wl-paste", "--no-newline"], ["xclip", "-o", "-selection", "clipboard"], ["xsel", "-ob"])
    else:
        candidates = (["xclip", "-o", "-selection", "clipboard"], ["xsel", "-ob"], ["wl-paste", "--no-newline"])
    for argv in candidates:
        if not shutil.which(argv[0]):
            continue
        try:
            res = subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                 stderr=subprocess.DEVNULL, timeout=1.5)
            if res.returncode == 0 and res.stdout:
                return res.stdout[:1048576].decode("utf-8", errors="replace").replace("\r\n", "\n").replace("\r", "\n")
        except (OSError, subprocess.SubprocessError):
            continue
    return ""


def _clipboard_copy(text):
    """Copy text via OSC-52 (works over SSH too) and local clipboard helpers when local."""
    if not text:
        return False
    raw = str(text)
    copied = False
    if sys.stdout.isatty():
        b64 = base64.b64encode(raw.encode("utf-8")).decode("ascii")
        seq = f"\033Ptmux;\033\033]52;c;{b64}\007\033\\" if os.environ.get("TMUX") else f"\033]52;c;{b64}\007"
        try:
            sys.stdout.write(seq)
            sys.stdout.flush()
            copied = True
        except OSError:
            pass
    if not os.environ.get("SSH_CONNECTION") and not os.environ.get("SSH_TTY"):
        if sys.platform == "darwin":
            candidates = (["pbcopy"],)
        elif os.environ.get("WAYLAND_DISPLAY"):
            candidates = (["wl-copy"], ["xclip", "-selection", "clipboard"], ["xsel", "--clipboard", "--input"])
        else:
            candidates = (["xclip", "-selection", "clipboard"], ["xsel", "--clipboard", "--input"], ["wl-copy"])
        encoded = raw.encode("utf-8")
        for argv in candidates:
            if not shutil.which(argv[0]):
                continue
            try:
                res = subprocess.run(argv, input=encoded, stdout=subprocess.DEVNULL,
                                     stderr=subprocess.DEVNULL, timeout=1.5)
                if res.returncode == 0:
                    copied = True
                    break
            except (OSError, subprocess.SubprocessError):
                continue
    return copied


def _slice_cells(text, c0, c1):
    """Extract characters overlapping 0-based cell range [c0, c1) (c1=None means end)."""
    out = []
    pos = 0
    first_cell = None
    for ch in text:
        cw = max(1, cell_len(ch))
        if c1 is not None and pos >= c1:
            break
        if pos + cw > c0:
            if first_cell is None:
                first_cell = pos
            out.append(ch)
        pos += cw
    return (c0 if first_cell is None else first_cell), "".join(out)


def _selection_bounds(rows, selection):
    if not rows or not selection:
        return None
    (x0, y0), (x1, y1) = selection["anchor"], selection["end"]
    if (x0, y0) == (x1, y1):
        return None
    if (y0, x0) > (y1, x1):
        x0, y0, x1, y1 = x1, y1, x0, y0
    r0 = max(0, min(len(rows) - 1, y0 - 1))
    r1 = max(0, min(len(rows) - 1, y1 - 1))
    return r0, max(0, x0 - 1), r1, max(0, x1)


def _extract_selection(rows, selection):
    bounds = _selection_bounds(rows, selection)
    if not bounds:
        return ""
    r0, c0, r1, c1 = bounds
    lines = []
    for r in range(r0, r1 + 1):
        text = rows[r].text
        sc = c0 if r == r0 else 0
        ec = c1 if r == r1 else None
        _, seg = _slice_cells(text, sc, ec)
        lines.append(seg.rstrip())
    joined = "\n".join(lines).strip("\n")
    return joined if joined.strip() else ""


def _selection_overlay(rows, selection):
    bounds = _selection_bounds(rows, selection)
    if not bounds:
        return ""
    r0, c0, r1, c1 = bounds
    out = []
    for r in range(r0, r1 + 1):
        text = rows[r].text
        sc = c0 if r == r0 else 0
        ec = c1 if r == r1 else None
        col, seg = _slice_cells(text, sc, ec)
        if seg:
            out.append(f"\033[{r + 1};{col + 1}H\033[7m{seg}\033[27m\033[0m")
    return "".join(out)

def wrapped(text,width,*,continued=False):
    """Prefer word breaks, preserving indentation, CJK widths and long tokens."""
    text=safe(text)
    width=max(1,width)
    if not continued and fits(text,width):return [text]
    words=re.findall(r"\s+|\S+",text)
    if len(words)==1:
        return chop_cells(text,width)
    lines=[]
    row=""
    used=0
    for word in words:
        cells=cell_len(word)
        if used and used+cells>width:
            lines.append(row.rstrip())
            row=""
            used=0
            if word.isspace():continue
        if cells>width:
            blocks=chop_cells(word,width)
            lines.extend(blocks[:-1])
            word=blocks[-1]
            cells=cell_len(word)
        row+=word
        used+=cells
    if row:lines.append(row)
    return lines or [""]


class Paragraph:
    """Reflow only the last row while a long paragraph grows."""
    def __init__(self):
        self.width=0
        self.source=""
        self.rows=[]

    def layout(self,text,width):
        previous=self.source
        if width==self.width and text==previous and self.rows:
            return self.rows
        if (width==self.width and previous and self.rows and self.rows[-1]
                and text.startswith(previous) and not safe(previous[-1]).isspace()
                and safe(previous[-len(self.rows[-1]):])==self.rows[-1]):
            # safe() replaces controls one character at a time. Word wrap
            # can discard whitespace between rows but the last row still
            # matches an exact suffix. Include it when a word or emoji grows.
            offset=len(previous)-len(self.rows[-1])
            self.rows[-1:]=wrapped(text[offset:],width,continued=offset>0)
        else:
            self.rows=wrapped(text,width)
        self.source=text
        self.width=width
        return self.rows

COMMAND_CATEGORIES = {
    "/model": "MODEL", "/preset": "MODEL", "/effort": "MODEL", "/budget": "MODEL",
    "/limit": "MODEL", "/depth": "MODEL", "/thinking": "MODEL", "/timeout": "MODEL",
    "/fast": "MODEL", "/ultrafast": "MODEL",
    "/tools": "TOOLS", "/agent": "TOOLS", "/sandbox": "TOOLS", "/allow": "TOOLS",
    "/toolsengine": "TOOLS", "/toolsenege": "TOOLS", "/toolbuilder": "TOOLS",
    "/knowledge": "TOOLS", "/browser": "TOOLS", "/raw": "TOOLS", "/api-only": "TOOLS",
    "/deny": "TOOLS", "/open-shell": "TOOLS",
    "/jlens": "LENS", "/trace": "LENS",
    "/pricing": "GPU", "/rentals": "GPU", "/nebius": "GPU", "/vast": "GPU", "/colab-account": "GPU", "/join-instance": "GPU",
    "/run-instance": "GPU", "/colab-bridge": "GPU", "/vmproject": "GPU",
    "/goal": "AUTO", "/loop": "AUTO", "/scheduler": "AUTO", "/hillclimb": "AUTO",
    "/monitor": "AUTO", "/event-owner": "AUTO", "/task-owner": "AUTO", "/event-planner": "AUTO",
    "/hooks": "AUTO", "/workflows": "AUTO", "/fleet": "AUTO", "/size": "AUTO", "/fra": "AUTO",
    "/queue": "CHAT", "/unqueue": "CHAT", "/busy": "CHAT", "/voice": "CHAT", "/compact": "CHAT", "/retry": "CHAT", "/new": "CHAT",
    "/clear": "CHAT", "/rewind": "CHAT", "/fork": "CHAT", "/move": "CHAT", "/resume": "CHAT",
    "/rename": "CHAT", "/copy": "CHAT", "/messages": "CHAT", "/stop": "CHAT", "/interrupt": "CHAT",
    "/workspace": "WORK", "/project": "WORK", "/project-list": "WORK", "/files": "WORK",
    "/attach": "WORK", "/mention": "WORK", "/agents.md": "WORK", "/system-prompt": "WORK",
    "/request": "WORK", "/task": "WORK", "/ask": "WORK", "/requests": "WORK",
    "/tasks": "WORK", "/asks": "WORK", "/cloud": "WORK",
    "/settings": "SYS", "/theme": "SYS", "/account": "SYS", "/accounts": "SYS", "/use": "SYS",
    "/join-teharness": "SYS", "/detach-teharness": "SYS", "/dock-teharness": "SYS", "/pop-in": "SYS",
    "/native": "SYS", "/hotload": "SYS", "/help": "SYS", "/exit": "SYS", "/end": "SYS",
}

_CARD_RAILS = {
    "Settings": "blue", "Display": "purple", "Tools": "good", "GPU preset": "teal",
    "Rental preset": "teal", "Local access": "warn", "Instance Manager": "teal",
    "Models": "blue", "API-only": "good", "TEHarness": "teal", "Knowledge": "purple", "Browser": "teal", "Raw": "warn",
    "Workflows": "purple", "Hooks": "purple", "Goal": "warn", "Loop": "warn",
    "Scheduler": "warn", "Hillclimb": "warn", "Continuation": "warn",
    "Busy Enter": "blue", "Compact": "teal", "GPU": "teal", "Preview": "blue", "Settings applied": "good",
    "Files": "teal", "Saved chats": "blue", "Queue": "warn", "Choose a CLI": "blue",
    "Commands": "blue", "Help": "blue", "Continue": "warn", "Workspace": "teal", "Replies": "purple",
    "Records": "blue", "Chat": "blue", "CLI": "blue", "Rental": "teal", "Chat only": "warn",
    "Last model call": "dim", "Pricing": "teal", "Nebius": "teal", "Colab": "teal",
    "Colab account": "teal", "Colab bridge": "teal", "Fleet": "good", "Fra": "teal",
    "System prompt": "purple", "Agents.md": "purple", "Project": "teal",
    "Project list": "teal", "Depth": "purple", "Open shell": "warn",
    "Vmproject": "teal", "Join instance": "teal", "Run instance": "teal",
}

_MD_INLINE = re.compile(r"(`[^`]+`|\*\*[^*]+\*\*|~~[^~]+~~|\*[^*\s][^*]*\*|/[a-z][a-z0-9._-]*)")
_TOOL_FILE_PAT = re.compile(
    r"(?:^|[\s'\"(])([A-Za-z0-9_./-]+\.(?:py|pyi|ts|tsx|js|mjs|cjs|jsx|rs|go|sh|bash|zsh|css|scss|html|htm|svg|json|toml|yaml|yml|sql|md|txt|log|csv|c|cpp|h|hpp|diff|png|jpg|jpeg|webp|pdf))\b"
)
_CARD_PAT = re.compile(
    r"(\[● [^\]]+\]|\[Spot\]|\[(?:DIR|PY|TS|TSX|JS|JSX|RS|GO|SH|CSS|HTML|SVG|JSON|TOML|YAML|SQL|MD|TXT|LOG|CSV|C|C\+\+|DIFF|IMG|PDF|FILE)\s*\]|"
    r"\[[a-z][a-z0-9_-]{1,14}\]|● Live|● active|● on|◐ paused|○ off|○ idle|"
    r"~\d+(?:\.\d+)?[hmd] left|Save \d+%|-\d+%|30d evict \d+(?:\.\d+)?%|30d avg \$\d+(?:\.\d+)?/h|\$\d+(?:\.\d+)?/h|"
    r"\d+(?:\.\d+)? tok/s/\$|\d+(?:\.\d+)? GB/\$|\d+(?:\.\d+)? CU/h|\d+(?:\.\d+)? CU\b|"
    r"\b\d+(?:\.\d+)?ms\b|\b\d+ avail\b|\b\d+/\d+(?: (?:windows|turns|steps))?\b|"
    r"<!-- [a-z]+ -->|\{\{[a-z_]+\}\}|=>|#[0-9]+\b|Colab [1-8]|(?:^|(?<=\s))/[a-zA-Z][a-zA-Z0-9._-]*(?=\s|$|[.,;:])|"
    r"\b(?:signed in|connected|live|active|enabled|ready|applied|running|on-demand|local|passed)\b|"
    r"\b(?:sign-in needed|external|paused|expired|stale|warning|held|waiting|restricted)\b|"
    r"\b(?:offline|failed|error|blocked|denied|stopped)\b|"
    r"╰─|├─|▸|›|·)"
)


def _command_category(cmd):
    base = str(cmd or "").strip().split(" ", 1)[0].lower()
    if base in COMMAND_CATEGORIES:
        return COMMAND_CATEGORIES[base]
    for stem in ("/task", "/request", "/ask"):
        if base.startswith(stem):
            return "WORK"
    return "SYS"


def surface(text, role, w, *, spans=(), rail=None):
    fitted = fit(text, max(0, w - 2))
    lead = "▌" if (rail and w >= 2) else " "
    txt = lead + fitted
    out_spans = list(shift_spans(spans, 1, len(txt)))
    if rail and w >= 2:
        out_spans.insert(0, (0, 1, rail))
    return Row(txt, role, spans=tuple(out_spans))


def _with_scrollbar(row, w, sb_char, is_thumb):
    if w < 24:
        return row
    base = fit(row.text, w - 1)
    pad_n = max(0, (w - 1) - cell_len(base))
    txt = base + (" " * pad_n) + sb_char
    sp = list(shift_spans(row.spans, 0, len(base)))
    sp.append((len(txt) - 1, len(txt), "scroll_thumb" if is_thumb else "scroll_track"))
    return Row(txt, row.role, row.target, row.value, tuple(sp))


def _syntax_spans(line, offset, lang=""):
    """Delegate fenced code lines to the 10-language single-pass highlighter in tesolo_design."""
    return _design["highlight_code_spans"](line, offset, lang)


def _markdown_prose_spans(line, offset):
    """Apply clean-room markdown heading, callout, list, and inline formatting spans."""
    spans = []
    stripped = line.lstrip()
    indent = len(line) - len(stripped)
    if stripped.startswith("### "):
        return [(offset + indent, offset + len(line), "bold:purple")]
    if stripped.startswith("## "):
        return [(offset + indent, offset + len(line), "bold:teal")]
    if stripped.startswith("# "):
        return [(offset + indent, offset + len(line), "bold:blue")]
    if re.fullmatch(r"[-*_]{3,}", stripped):
        return [(offset + indent, offset + len(line), "dim")]
    if stripped.startswith(">"):
        upper = stripped.upper()
        tone = "blue"
        if "[!TIP]" in upper:
            tone = "good"
        elif "[!IMPORTANT]" in upper:
            tone = "purple"
        elif "[!WARNING]" in upper:
            tone = "warn"
        elif "[!CAUTION]" in upper:
            tone = "bad"
        spans.append((offset + indent, offset + indent + 1, "bold:" + tone))
        return spans
    m_list = re.match(r"^([-*•▸◦▪]|\d+\.)\s+(\[([ xX])\]\s+)?", stripped)
    if m_list:
        bullet_end = indent + len(m_list.group(1))
        spans.append((offset + indent, offset + bullet_end, "bold:blue"))
        if m_list.group(2):
            cb_start = bullet_end + 1
            cb_end = cb_start + 3
            checked = m_list.group(3) in ("x", "X")
            spans.append((offset + cb_start, offset + cb_end, "bold:good" if checked else "dim"))
    elif stripped.startswith("|") and stripped.endswith("|"):
        for idx, ch in enumerate(line):
            if ch == "|":
                spans.append((offset + idx, offset + idx + 1, "dim"))
        return spans
    for m in _MD_INLINE.finditer(line):
        tok = m.group(1)
        a, b = offset + m.start(), offset + m.end()
        if tok.startswith("`"):
            spans.append((a, b, "code"))
        elif tok.startswith("**"):
            spans.append((a, b, "bold:ink"))
        elif tok.startswith("~~"):
            spans.append((a, b, "strike:dim"))
        elif tok.startswith("*"):
            spans.append((a, b, "italic:body"))
        elif tok.startswith("/"):
            spans.append((a, b, "blue"))
    return spans


def _card_line_spans(line, offset):
    """Style structured sub-menu / service / pricing / telemetry output cards cleanly."""
    stripped = line.strip()
    if stripped and set(stripped) <= {"─", "━", " "}:
        return [(offset, offset + len(line), "dim")]
    if stripped.startswith("GPU ") and "VRAM" in stripped and "RATE" in stripped:
        return [(offset, offset + len(line), "dim")]
    m_tmode = re.match(r"^(\s*)([●○]) (/tools\s+\S+)(\s+)(.+)$", line)
    if m_tmode:
        is_on = m_tmode.group(2) == "●"
        return [
            (offset + m_tmode.start(2), offset + m_tmode.end(2), "bold:good" if is_on else "dim"),
            (offset + m_tmode.start(3), offset + m_tmode.end(3), "bold:good" if is_on else "bold:blue"),
            (offset + m_tmode.start(5), offset + m_tmode.end(5), "ink" if is_on else "dim"),
        ]
    spans = []
    if line.startswith("Total live burn"):
        spans.append((offset, offset + len("Total live burn"), "bold:ink"))
    if line.lstrip().startswith("● "):
        pos = line.find("●")
        spans.append((offset + pos, offset + pos + 1, "bold:good"))
    elif line.lstrip().startswith("○ "):
        pos = line.find("○")
        spans.append((offset + pos, offset + pos + 1, "dim"))
    for m in _CARD_PAT.finditer(line):
        tok = m.group(1)
        low = tok.lower()
        a, b = offset + m.start(), offset + m.end()
        if tok.startswith("[● ") or tok in ("● Live", "● active", "● on"):
            spans.append((a, b, "pill:good"))
        elif tok == "[Spot]":
            spans.append((a, b, "pill:teal"))
        elif tok.startswith("[") and tok.endswith("]") and tok[1:-1].strip() in _design["FILE_BADGE_CATS"]:
            spans.append((a, b, "fchip:" + tok[1:-1].strip()))
        elif tok.startswith("[") and tok.endswith("]"):
            spans.append((a, b, "keycap"))
        elif tok == "◐ paused":
            spans.append((a, b, "pill:warn"))
        elif tok in ("○ off", "○ idle", "╰─", "├─", "·"):
            spans.append((a, b, "dim"))
        elif tok in ("▸", "›"):
            spans.append((a, b, "bold:teal"))
        elif tok.startswith("~") and tok.endswith(" left"):
            num_part = tok[1:-5]
            if num_part.endswith("d"):
                spans.append((a, b, "pill:good"))
            elif num_part.endswith("m"):
                spans.append((a, b, "pill:bad"))
            else:
                try:
                    hrs = float(num_part.rstrip("h"))
                except ValueError:
                    hrs = 4.0
                spans.append((a, b, "pill:good" if hrs >= 4.0 else "pill:warn" if hrs >= 1.0 else "pill:bad"))
        elif (tok.startswith("-") or tok.startswith("Save ")) and tok.endswith("%"):
            spans.append((a, b, "pill:good"))
        elif tok.endswith(("tok/s/$", "GB/$")):
            spans.append((a, b, "bold:good"))
        elif tok.endswith("ms") and tok[0].isdigit():
            spans.append((a, b, "teal"))
        elif low.startswith("30d evict"):
            try:
                pct = float(low.split()[-1].rstrip("%"))
            except ValueError:
                pct = 0.0
            spans.append((a, b, "good" if pct <= 0.5 else "warn" if pct <= 15.0 else "bad"))
        elif low.startswith("30d avg") or tok.startswith("$") or "CU/h" in tok or tok.endswith(" CU"):
            spans.append((a, b, "bold:teal"))
        elif tok.startswith("Colab ") or "/" in tok and tok[0].isdigit():
            spans.append((a, b, "bold:teal"))
        elif low.endswith(" avail"):
            spans.append((a, b, "good"))
        elif tok.startswith("<!--") or tok.startswith("{{") or tok == "=>":
            spans.append((a, b, "bold:purple"))
        elif tok.startswith("#") or tok.startswith("/"):
            spans.append((a, b, "bold:blue"))
        elif low in ("signed in", "connected", "live", "active", "enabled", "ready", "applied", "running", "on-demand", "local", "passed"):
            spans.append((a, b, "good"))
        elif low in ("sign-in needed", "external", "paused", "expired", "stale", "warning", "held", "waiting", "restricted"):
            spans.append((a, b, "warn"))
        elif low in ("offline", "failed", "error", "blocked", "denied", "stopped"):
            spans.append((a, b, "bad"))
    return spans


def _tool_icon(text):
    low = str(text or "").lower()
    if any(k in low for k in ("exec", "bash", "shell", "run", "cmd", "test_suite")):
        return "$", "warn"
    if any(k in low for k in ("read", "grep", "find", "list", "search", "inspect", "view")):
        return "◎", "teal"
    if any(k in low for k in ("edit", "write", "patch", "replace", "create", "save")):
        return "✎", "good"
    if any(k in low for k in ("web", "fetch", "mcp", "fleet", "knowledge", "github")):
        return "◈", "purple"
    return "▸", "warn"


def bindings(label,w):
    return first_fit(w,label,"F2 Lens  Alt+E Edit  Alt+Q Busy  /help","F2 Lens  /help","F2")

def mark(f):
    rev=f.get("revision",0)
    if f.get("loop"):
        plan=f["loop"]
        return f"r{rev} "+("applied" if f.get("applied") else plan["state"])+f" · B {plan['hits']} hits"
    if f.get("applied"):return f"r{rev} applied"
    if f.get("vectors") and any(v.get("enabled") for v in f["vectors"]):return f"r{rev} armed"
    if f.get("edited_prefix"):return f"r{rev} clean now"
    return f"r{rev} clean" if rev else "clean"

def lens_rows(state,phase,w,n,live):
    """Render a stable watch list with explicit sample provenance, including on narrow screens."""
    f=state.current
    current=bool(live and observed(f))
    if not current:
        f=state.recent[-1] if state.recent and (not live or phase=="Tool") else None
    if not f or not isinstance(f,dict):
        last=state.current if isinstance(state.current,dict) else {}
        title=phase_name(last) or (phase if live else "Ready")
        label="◈ J-Lens   "+title
        if live and last.get("state")=="waiting":
            label+="  ·  awaiting first decision"
        hint="Edit now to queue for this generation." if last.get("completion") else "F2 opens the lens while chat continues."
        if not live:hint="Thinking, answer and tool decisions appear here."
        if live and last.get("error") and "Waiting for" not in str(last["error"]):
            hint=str(last["error"])
        h_sp = [(0, 8, "bold:teal"), (11, 11 + len(title), "bold:purple" if title == "Thinking" else "bold:blue")]
        return [surface(label,"section",w,spans=tuple(h_sp),rail="purple"),surface(hint,"muted",w,spans=keycap_spans(hint))]
    at=f.get("_at")
    age=time.monotonic()-(at if isinstance(at,(int,float)) else time.monotonic())
    tag=phase_name(f) or "Live"
    if not current: tag="Last "+tag.lower()
    elif age>2: tag="Stale sample"
    elif f.get("refreshing"):tag="Refreshing"
    scope=str(f.get("edit_phase") or "all")
    status=mark(f) if current else "read-only"
    prefix="edited prefix" if f.get("edited_prefix") and not f.get("applied") else ""
    window=scope+" only" if scope!="all" else ""
    layer_val=f.get("layer")
    pos_val=f.get("position")
    layer_s=f"L{layer_val}" if layer_val is not None else "L?"
    pos_s=f"pos {pos_val:,}" if isinstance(pos_val,int) else "pos ?"
    ckpt=str(f.get("checkpoint") or "")[:8]
    head=compact(["J-Lens",tag,layer_s,pos_s,status,window,prefix,
                  f"{int(max(0,age)*1000)} ms" if current else "",ckpt],w-2)
    if status not in head or (window and window not in head) or (prefix and prefix not in head):
        head=compact(["J-Lens",tag,status,scope if window else "",pos_s,prefix,layer_s],w-2," ")
    val=f.get("validation")
    if isinstance(val,dict) and val.get("provisional"):
        head="Weak · "+head
    h_spans = []
    for tok, sp in (("Weak", "pill:warn"), ("J-Lens", "bold:teal"), (layer_s, "bold:blue"),
                    ("applied", "pill:good"), ("armed", "pill:warn"), ("clean", "teal"), ("read-only", "dim")):
        idx = head.find(tok)
        if idx >= 0:
            h_spans.append((idx, idx + len(tok), sp))
    rows=[surface(head,"section" if current else "navtext",w,spans=tuple(h_spans),rail="purple" if current else "dim")]
    atoms=choices(f,0)
    if not atoms:
        return rows+[surface(str(f.get("calibration") or "Waiting for a fitted layer."),"warn",w)]
    if n<=2:
        words=[f"{spell(a.get('token',''),a.get('id',0))} {(a.get('coefficient') or 0):.2f}" for a in atoms[:4] if isinstance(a,dict)]
        if words:rows.append(surface(compact(words,w-2) or words[0],"text",w))
        return rows
    wide=w>=66
    label=max(6,min(23,w-(46 if wide else 29)))
    prefix="  "+padded("CONCEPT",label)
    rows.append(surface(prefix+"   COEF   J MASS"+("      RAW   TREND" if wide else "    RAW"),"muted",w))
    pins=f.get("pin_ids") or []
    for a in atoms[:n-2]:
        if not isinstance(a,dict):continue
        aid=a.get("id",0)
        pinned=aid in pins
        coef=a.get("coefficient")
        coef=coef if isinstance(coef,(int,float)) else 0
        text=("◆ " if pinned else "  ")+padded(spell(a.get("token",""),aid),label)
        c_off=len(text)
        coef_s=f" {coef:6.2f}"
        jmass_s=f" {mass_text(a.get('lens_probability')):>8}"
        raw_s=f" {mass_text(a.get('decoder_probability')):>8}"
        text+=coef_s+jmass_s+raw_s
        r_spans=[]
        if pinned:
            r_spans.append((0,1,"bold:pink"))
        r_spans.append((c_off+1,c_off+len(coef_s),"bold:ink"))
        r_spans.append((c_off+len(coef_s)+1,c_off+len(coef_s)+len(jmass_s),"teal"))
        r_spans.append((c_off+len(coef_s)+len(jmass_s)+1,len(text),"dim"))
        if wide:
            tr_str=trend(state.recent,f,aid,max(1,min(12,w-label-34)))
            tr_off=len(text)+3
            text+="   "+tr_str
            r_spans.extend(_trend_spans(tr_str,tr_off))
        rows.append(surface(text,"good" if pinned else "text",w,spans=tuple(r_spans),rail="pink" if pinned else None))
    return rows

class App:
    def __init__(self,args):
        self.args=args
        self.appearance=theme_home()
        self.sandbox="off"
        self.sandbox_identity=None
        self.provider=args.provider
        self.window=getattr(args,"window",None)
        self.simulation=bool(self.window and os.environ.get("QWEN4_TEST_SIMULATE")=="1")
        self.rental=RentalEndpoint.parse(args.endpoint,args.model) if args.endpoint else None
        self.direct=(
            DirectEndpoint.parse(
                args.direct, args.model,
                context_window=getattr(args, "context_window", None),
                preserve_reasoning=bool(getattr(args, "preserve_reasoning", False)),
                api_key_env=getattr(args, "api_key_env", "") or "",
                provider_id=getattr(args, "provider_id", "") or "",
            ) if getattr(args, "direct", None) else None
        )
        self.vision_override=getattr(args,"vision",None)
        self._direct_caps=None
        self._direct_caps_pending=False
        self.rental_settings=getattr(args,"rental_settings",None) or {}
        if self.rental_settings and not self.rental:
            raise ValueError("Rental settings require a private rental endpoint.")
        self.chat_only=bool(getattr(args,"chat_only",False))
        if self.chat_only and (not self.rental or args.workspace):
            raise ValueError("Chat only requires a rental endpoint without workspace tools.")
        self.timeout=args.timeout
        self.show_cot=self.preference("cot",True)
        self.cot=[]
        self.cot_size=0
        self.trace_open=self.preference("trace",False)
        self.timeline=sequence()
        self.trace_events=deque(maxlen=256)
        self.last_call=""
        self.viewer=self.preference("viewer",True)
        # Enter while busy: "steer" (default, immediate steering) or "queue". Alt+Q toggles.
        self.enter_busy_mode=self.text_preference("busy","steer")
        if self.enter_busy_mode not in ("queue","steer"):self.enter_busy_mode="steer"
        self.agent=Provider.from_args(args) if self.provider else None
        self.commands=PROVIDER_COMMANDS if self.provider else COMMANDS
        if self.window:
            self.commands=PRESET_COMMANDS+self.commands
            if self.window.target=="desktop":self.commands+=ENGINE_COMMANDS
        if self.rental:
            self.commands=tuple(c for c in COMMANDS if not c.startswith(("/jlens","/budget","/effort")))
            if self.rental_settings:
                self.commands=("/preset",*self.commands,"/limit auto","/timeout auto","/timeout 0")
        elif self.direct:
            # Direct standalone endpoints keep /effort and /budget; hide only J-Lens inspector.
            self.commands=tuple(c for c in COMMANDS if not c.startswith("/jlens"))
        self.commands=tuple(c for c in self.commands if not c.startswith("/agent"))
        self.commands+=("/trace","/trace on","/trace off")
        self.tool_root=Path(self.agent.cwd if self.agent else args.workspace or Path.cwd()).expanduser().resolve()
        self.active_toolset=None
        self.toolset_filter=None
        self._toolset_needs_browser=False
        self._toolset_needs_knowledge=False
        self._toolset_needs_fleet=False
        self.api_only=bool(getattr(args,"api_only",True))
        self.fra_enabled=bool(getattr(args,"fra",False))
        self._knowledge_temp_dir=None
        self._cli_knowledge_dir=getattr(args,"knowledge_dir",None)
        self.teharness_knowledge_config=getattr(args,"knowledge_config",None)
        self.teharness_link=None
        self._active_window_sid=None
        self._next_dock_poll=0.0
        self._provider_ctx_hash=None
        self.knowledge_mode="on" if bool(getattr(args,"knowledge",False)) else "off"
        self.knowledge_enabled=self.knowledge_mode!="off"
        self.browser_mode=getattr(args,"browser",None)
        if self.browser_mode is None:
            self.browser_mode=False
        self.fleet_cli_enabled=bool(getattr(args,"fleet",False))
        self.raw_mode=bool(getattr(args,"raw",False))
        if self.chat_only:
            self.tool_mode="off"
        elif getattr(args,"toolset",None):
            import tesolo_toolbuilder as tb
            resolved=tb.resolve_toolset(args.toolset,workspace=self.tool_root,vision=bool(self.vision_override))
            self.active_toolset=resolved.name
            self.tool_mode=resolved.toolbox_mode
            self.toolset_filter=tb.make_toolbox_filter(resolved)
            self._toolset_needs_browser=resolved.needs_browser
            self._toolset_needs_knowledge=resolved.needs_knowledge
            self._toolset_needs_fleet=resolved.needs_fleet
        elif getattr(args,"tools",None) is not None:
            self.tool_mode=toolsets.checked(args.tools)
        else:
            self.tool_mode="on"
            try:
                import tesolo_toolbuilder as tb
                default_ts=tb.get_default_toolset(workspace=self.tool_root)
            except Exception:
                default_ts="default"
            if default_ts and default_ts!="default":
                try:
                    resolved=tb.resolve_toolset(default_ts,workspace=self.tool_root,vision=bool(self.vision_override))
                    self.active_toolset=resolved.name if resolved.custom is not None else None
                    self.tool_mode=resolved.toolbox_mode
                    self.toolset_filter=tb.make_toolbox_filter(resolved)
                    self._toolset_needs_browser=resolved.needs_browser
                    self._toolset_needs_knowledge=resolved.needs_knowledge
                    self._toolset_needs_fleet=resolved.needs_fleet
                except Exception:
                    self.tool_mode="on"
            else:
                saved_tools=self.text_preference("tools","")
                if saved_tools:
                    try:self.tool_mode=toolsets.checked(saved_tools)
                    except ValueError:self.tool_mode="on"
        if self.agent is not None:
            self.agent.api_only=self.api_only
            self.agent.raw=self.raw_mode
            self.agent.knowledge=self.knowledge_enabled or self._toolset_needs_knowledge
            self.agent.knowledge_dir=self._active_knowledge_dir()
            self.agent.knowledge_config=self._active_knowledge_config()
            self.agent.fra=self.fra_enabled
            self.agent.browser=self.browser_mode or self._toolset_needs_browser
            self.agent.fleet=self.fleet_cli_enabled or self._toolset_needs_fleet
            self.agent.toolset=self.active_toolset
        self.tools_label=""
        self.tools_pending=None
        self.tool_catalog=None
        self.tool_results=None
        if not self.chat_only:
            if not self.provider:self.commands+=("/sandbox","/sandbox off","/sandbox restricted","/sandbox full","/sandbox status")
            self.commands+=("/tools","/tools list",*("/tools "+m for m in toolsets.modes()),
                            "/toolsengine","/toolsengine list","/toolsengine default","/toolsengine status","/toolsengine set-default ",
                            "/toolbuilder","/toolbuilder list","/toolbuilder catalog","/toolbuilder show ","/toolbuilder save ","/toolbuilder delete ","/toolbuilder set-default ")
        self.port=self.direct or self.rental or args.port or 18100
        self.local_gpu=not (self.rental or self.direct or self.provider or self.simulation)
        self.allocation=runtime.allocation_key(self.port) if self.local_gpu else None
        self.gpu_error=""
        self.gpu_stop_reason=""
        self.reload_plan=None
        if self.local_gpu and not args.ephemeral:self.commands+=("/hotload",)
        self.next_gpu_check=0.
        self._gpu_check_misses=0
        self.hop_start=0.
        self.keepalive_at=0.
        self.workspace=None
        raw_effort=(args.effort or "").strip().lower()
        self.persistent_effort=not self.provider and raw_effort in ("persistent","autonomous+")
        self.effort="xhigh" if self.persistent_effort else (raw_effort or "high")
        self.limit_override=args.limit
        self.budget=args.budget
        self.events=queue.Queue()
        self.voice=VoiceController()
        self.turn=None
        self.focus=None
        self.tier=1
        self.status=""
        self.expiry=0.
        self.scroll=0
        self.scroll_history=None
        self.scroll_step=8
        self.history=[]
        self.history_index=0
        self.text=""
        self.cursor=0
        self.waiting=[]
        self.held_drafts=[]
        self.editing_queue=None
        self._inline_queue_idx=None
        self._inline_queue_draft=None
        self._steered_prefix=[]
        self.closed=False
        self._owned_persistent=False
        # Persistent mode is enabled by /effort persistent, --persistent, or preference 'persistent'.
        if self.persistent_effort or getattr(args,"persistent",False) or (not args.ephemeral and self.preference("persistent",False)):
            try:
                self.persistent=PersistentStore()
                self._owned_persistent=True
            except OSError as exc:self.persistent=False;self._persistent_error=str(exc)
        else:self.persistent=False
        self.phase="Ready"
        self.route=(self.agent.label if self.provider else "ToolsEnabled" if self.rental else
                    ("Direct unix" if self.direct.unix_socket else
                     f"Direct {self.direct.host}:{self.direct.port}" if self.direct.is_remote else
                     f"Direct {self.direct.port}") if self.direct else
                    self.window.target.upper() if self.window else f"Local {self.port}")
        self.model=(self.agent.model or "CLI default") if self.provider else (args.model or "")
        self.model_label=self.model or UNKNOWN_MODEL
        self.model_family=""
        self.active_prompt=""
        self.answer=""
        self._continued_segments=[]
        self.hop=0
        self.reason=0
        self.total=0
        self.step=0
        self.metrics={}
        self.pasting=False
        self.lens=None
        self._fleet_badge=""
        self._fleet_badge_at=-15.
        self._fleet_badge_busy=False
        # Fleet completion alerts: fleet-alert-watcher.service appends NDJSON to
        # <state>/alerts/fleet-alerts.ndjson; drain() surfaces new lines here.
        self._fleet_alerts_at=-15.
        self._fleet_alerts_busy=False
        self._fleet_alerts_seen=set()
        self._fleet_alerts_booted=False
        self._fleet_alerts_lock=threading.Lock()
        self._fleet_wake_pending=[]
        self._fleet_wake_at=0.
        self._activity_active=False
        self._activity_next=0.
        self._screen_rows=[]
        self._selection=None
        self.theme="dark"
        self.models=Switcher(self,None if args.ephemeral else HOME)
        self.approvals=set()
        self.editor=None
        self.rebind_editor=None
        self.redraw=False
        self.search=None
        self.command_row=0
        self.menu_query=None
        self.menu_index=0
        self.menu_hidden=None
        self.pick_prefix=""
        self.menu_mouse={}
        self.focus_top=0
        self.saved_draft=None
        self.controls=Controls(HOME,**command_options(self))
        if self.fra_enabled:
            self.controls.state["fra"]=True
        else:
            self.controls.state.pop("fra",None)
        if self.rental_settings:
            self.controls.descriptions.update({
                "/preset":"Show rental capacity and chat limits",
                "/limit auto":"Restore the preset reply limit",
                "/timeout auto":"Restore the preset turn timer",
                "/timeout 0":"Turn off the timer for this chat",
            })
        if self.window:
            self.controls.descriptions["/preset"]="Open the current GPU’s model settings"
            self.controls.descriptions.setdefault("/gpu","Pick or start a GPU in Instance Manager")
            self.controls.descriptions.setdefault("/join-instance","Attach this chat to a running GPU")
            self.controls.descriptions.setdefault("/join-instance status","List running GPUs ready to join")
            self.controls.descriptions.setdefault("/join-instance desktop","Attach this chat to Desktop GPU")
            for _slot in _COLAB_SLOTS:
                self.controls.descriptions.setdefault(f"/join-instance {_slot}",f"Attach this chat to Colab slot {_slot}")
            self.controls.descriptions.setdefault("/join-instance auto","Attach this chat to an available Colab GPU")
        self.commands=tuple(dict.fromkeys((*self.commands,*self.controls.choices)))
        self._full_commands=self.commands
        self.new(args.resume)
        # Opt-in toggles (/knowledge, /browser, /fleet, /raw) default OFF unless explicitly enabled.

    @property
    def limit(self):
        return self.limit_override or self.preset_limit() or 8192

    def preset_limit(self):
        if self.rental_settings:return self.rental_settings["output_limit"]
        if self.rental or self.direct or self.provider:return None
        return runtime.output_limit(self.port) or (self.window.output if self.window else None)

    def hold_followups(self):
        self.held_drafts.extend(self.waiting)
        self.waiting.clear()

    def preference(self,key,default):
        if self.args.ephemeral:return default
        try:
            raw=(HOME/"preferences"/key).read_text().strip()
            return {"on":True,"off":False}.get(raw,default)
        except (OSError,UnicodeError):
            return default

    def text_preference(self,key,default):
        """Read a free-form preference value (e.g. the busy Enter mode: steer or queue)."""
        if self.args.ephemeral:return default
        try:
            raw=(HOME/"preferences"/key).read_text().strip()
            return raw or default
        except (OSError,UnicodeError):
            return default

    def save_mode(self,key,value):
        if self.args.ephemeral:return ""
        try:
            root=HOME/"preferences"
            root.mkdir(parents=True,exist_ok=True,mode=0o700)
            with tempfile.NamedTemporaryFile(dir=root,delete=False,mode="w") as f:
                f.write(value+"\n")
            os.replace(f.name,root/key)
        except OSError:
            return " · Could not save for next time"
        return ""

    def toggle_trace(self,option):
        if option not in ("on","off","toggle",""):
            raise ValueError("Use /trace on or /trace off.")
        self.trace_open=not self.trace_open if option in ("","toggle") else option=="on"
        mode="on" if self.trace_open else "off"
        self.follow()
        self.redraw=True
        self.notify("Activity details "+mode+"  ·  Ctrl+O to toggle"+self.save_mode("trace",mode))

    def trace(self,label,body):
        # Trace details stay in the current view. They are never submitted to a
        # provider, copied with the transcript, or added to a saved conversation.
        self.trace_events.append((len(self.transcript),next(self.timeline),label,body))

    def call_info(self,hop,seconds,usage):
        usage=usage if isinstance(usage,dict) else {}
        pieces=[f"{seconds:.2f}s" if isinstance(seconds,(int,float)) else "?s"]
        for key,label in (("prompt_tokens","input"),("completion_tokens","output")):
            val=usage.get(key)
            if isinstance(val,(int,float)) and not isinstance(val,bool):
                pieces.append(f"{int(val):,} {label} tokens")
        details=usage.get("prompt_tokens_details")
        cached=details.get("cached_tokens") if isinstance(details,dict) else None
        if isinstance(cached,(int,float)) and not isinstance(cached,bool) and cached:
            pieces.append(f"{int(cached):,} cached")
        rate=usage.get("decode_rate")
        if isinstance(rate,(int,float)) and not isinstance(rate,bool) and rate:
            pieces.append(f"{rate:,.1f} tok/s decode")
        self.last_call="  ·  ".join(pieces)
        self.trace(f"Model call {hop+1}",self.last_call)

    def toggle_cot(self,option):
        if option not in ("on","off","toggle",""):
            raise ValueError("Use /thinking on or /thinking off.")
        self.show_cot=not self.show_cot if option in ("","toggle") else option=="on"
        if self.turn:self.turn.show_cot=self.show_cot
        if not self.show_cot:
            self.cot.clear()
            self.cot_size=0
        message="Thinking display on · Shows text sent by the model" if self.show_cot else "Thinking display off"
        self.notify(message+self.save_mode("cot","on" if self.show_cot else "off"),6)
        self.redraw=True

    def toggle_lens(self,option):
        enabled=not self.viewer if option=="toggle" else option=="on"
        self.viewer=enabled
        self.focus=None
        self.redraw=True
        if enabled and not self.lens:
            self.lens=LiveSession(self.lens_route(self.book.id))
            self.lens.boundary(False)
            if self.turn and self.phase!="Tool":
                self.lens.boundary(True,self.lens_route(self.turn.route(self.hop),self.book.id))
                self.lens.start()
                self.lens_running=True
        if not enabled and self.lens:
            self.lens.close()
            self.lens=None
            self.lens_running=False
        mode="on" if enabled else "off"
        self.notify("J-Lens "+mode+self.save_mode("viewer",mode))

    def new(self,sid=None,*,workspace=None,before_switch=None,switch=None):
        # Validate the archive and its original CLI before leaving this chat.
        # An unavailable chat must leave drafts, connections and settings intact.
        if sid and workspace is not None:
            raise ValueError("Switch workspaces before opening a saved chat.")
        if sid and not self.args.ephemeral:
            self.controls.actions.check_resume(self,sid)
        if switch:
            client=Provider.from_args(switch)
            if client.cwd!=self.tool_root:
                raise ValueError("The workspace changed. Check /workspace before switching CLIs.")
        destination=switch.provider if switch else "direct" if self.direct else "rentals" if self.rental else self.provider
        next_book=Archive(None if self.args.ephemeral else chat_root(destination),sid)
        if self.provider:
            if sid and not next_book.provider:
                raise ValueError("Missing provider session details. Start a fresh conversation.")
            if not switch:client=replace(self.agent)
            restore = not hasattr(self, "book") and getattr(self.args, "account", None) is None
            client.resume_id(next_book.provider, restore_login=restore)
            if sid:
                # Explicit flags override the saved selections on startup.
                saved=next_book.provider
                starting=not hasattr(self,"book")
                if not starting or self.args.model is None:
                    value=saved.get("model")
                    client.model=model_id(value) if isinstance(value,str) else None
                if not starting or self.args.effort is None:
                    client.set_effort(None if starting and self.args.model is not None else saved.get("effort"))
            if workspace is not None:client.cwd=workspace
        mode=self.sandbox
        selected=workspace or self.tool_root
        if not (self.provider or switch or self.chat_only):
            if sid and next_book.root:
                setting=next_book.root/(next_book.id+".sandbox")
                try:saved=json.loads(setting.read_text())
                except FileNotFoundError:pass
                else:
                    if not isinstance(saved,dict) or not isinstance(saved.get("folder"),str) or saved.get("mode") not in ("restricted","full","off"):
                        raise ValueError("Cannot restore this chat's sandbox.")
                    if saved["mode"]!="off" and Path(saved["folder"])!=selected:
                        raise ValueError("Return to the saved sandbox folder first: "+saved["folder"])
                    mode=saved["mode"]
            if mode!="off":
                from tesolo_sandbox import folder_id
                identity=folder_id(selected)
                self.save_sandbox(next_book,mode,selected)
        if before_switch:before_switch(next_book)
        if switch and self.book.root and self.book._pending:
            try:self.book._flush()
            except OSError:
                raise ValueError("Could not save the previous reply. Check the TESolo state folder and try again.") from None
        # A fresh chat must never inherit a card, edit receipts or connector
        # state, even when it opens in the previous project's directory.
        self.close_tools()
        self.controls.new_chat()
        self.models.reset()
        if switch:
            self.provider=switch.provider
            self.args=switch
            self.route=client.label
            self.model=client.model or "CLI default"
            self.timeout=client.timeout
            self.controls.actions.images.clear()
            for key in ("project","project_root","project_previous"):
                self.controls.state.pop(key,None)
        self.hold_followups()
        # Ctrl+P and history navigation can temporarily replace an unsent draft
        # with a command. Keep it for explicit review outside the new composer.
        drafts=(self.saved_draft[0] if self.saved_draft else self.text,getattr(self,"history_draft",""))
        for draft in dict.fromkeys(drafts):
            if draft.strip() and (not draft.startswith("/") or self.native_draft(draft)):
                self.held_drafts.append(draft)
                if not switch:break
        self.text=""
        self.cursor=0
        self.saved_draft=None
        self.status=""
        if self.held_drafts:self.notify("Drafts held. Use /queue edit to review.")
        self.cot.clear()
        self.cot_size=0
        self.trace_events.clear()
        self.last_call=""
        self.active_prompt=""
        self.answer=""
        self._continued_segments=[]
        self._steered_prefix=[]
        self.editing_queue=None
        self._inline_queue_idx=None
        self._inline_queue_draft=None
        self.metrics={}
        self.history_draft=""
        self.token=None
        self.limit_override=self.args.limit
        if self.lens:self.lens.close()
        starting=not hasattr(self,"book")
        prev_sid=self.book.id if not starting and getattr(self.book,"id",None) else None
        self._provider_ctx_hash=None
        with self._fleet_alerts_lock:
            self.book=next_book
            self._fleet_wake_pending.clear()
        if not (self.provider or self.chat_only):
            self.sandbox=mode
            self.sandbox_identity=identity if mode!="off" else None
        if workspace is not None:self.tool_root=workspace
        if not starting and getattr(self,"knowledge_mode","off")=="temporary":
            self._cleanup_temp_knowledge()
            self.knowledge_mode="off"
            self.knowledge_enabled=False
        if not starting and not self.teharness_link and not getattr(self.args,"fra",False):
            self.fra_enabled=False
            self.controls.state.pop("fra",None)
        if sid and self.book.root is not None:
            if not self.provider:
                self.controls.restore_fleet(self,sid)
            self._restore_knowledge(sid)
            if not self.provider and not self.rental and (not starting or not self.args.effort):
                epath=self.book.root/(self.book.id+".effort")
                try:saved_eff=epath.read_text().strip().lower()
                except OSError:saved_eff=""
                if saved_eff in ("persistent","autonomous+"):
                    self.persistent_effort=True
                    self.effort="xhigh"
                elif saved_eff in EFFORTS:
                    self.persistent_effort=False
                    self.effort=saved_eff
        elif not sid and not starting and not getattr(self.args,"knowledge",False) and not self.teharness_link:
            self._cleanup_temp_knowledge()
            self.knowledge_mode="off"
            self.knowledge_enabled=False
        if self.persistent_effort or getattr(self.args,"persistent",False) or (not self.args.ephemeral and self.preference("persistent",False)):
            if not getattr(self,"persistent",False) or getattr(self,"_owned_persistent",False):
                old_p=getattr(self,"persistent",False)
                if getattr(self,"_owned_persistent",False) and old_p and old_p is not False:
                    if getattr(old_p,"session",None)!=self.book.id:
                        try:old_p.close()
                        except Exception:pass
                        try:
                            self.persistent=PersistentStore(session=self.book.id)
                            self._owned_persistent=True
                        except OSError as exc:self.persistent=False;self._persistent_error=str(exc)
                elif not old_p or old_p is False:
                    try:
                        self.persistent=PersistentStore(session=self.book.id)
                        self._owned_persistent=True
                    except OSError as exc:self.persistent=False;self._persistent_error=str(exc)
        self.chat_label=self.controls.actions.title(self) if sid else ""
        self.redraw=True
        if self.provider:
            if getattr(self,"model_query",None):self.model_query.stop()
            client.api_only=self.api_only
            client.raw=self.raw_mode
            client.knowledge=bool(self.knowledge_enabled or self._toolset_needs_knowledge)
            client.knowledge_dir=self._active_knowledge_dir()
            client.knowledge_config=self._active_knowledge_config()
            client.fra=bool(self.fra_enabled)
            client.browser=bool(self.browser_mode or self._toolset_needs_browser)
            client.fleet=bool(self.controls.state.get("fleet") or self.fleet_cli_enabled or self._toolset_needs_fleet)
            client.toolset=self.active_toolset
            self.agent=client
            self.model_rows=None
            self.model_query=None
            self.model_descriptions={}
            self.menu_hidden=self.menu_query=None
            self.model_label=self.agent.model or "CLI default"
        elif not self.rental and not self.direct and not self.simulation and self.viewer:
            self.lens=LiveSession(self.lens_route(self.book.id))
            self.lens.boundary(False)
        self.lens_running=False
        self.transcript=[("You" if x["role"]=="user" else "TESolo",x["content"]) for x in self.book.messages]
        if sid and self.book.messages:
            est=_estimate_tokens(self.book.messages)
            if est>0:self.metrics={"prompt_tokens":est}
        self.history=[m["content"] for m in self.book.messages if m["role"]=="user"]
        self.history_index=len(self.history)
        self.follow()
        self.retry_at=None
        self.retry_tools=None
        self.retry_needs_fresh=False
        self.stats=""
        self.focus=None
        self.controls.bind(self)
        if prev_sid and prev_sid!=self.book.id:
            tesolo_teharness.remove_active_window(prev_sid,self._active_state_home())
        self._sync_active_window()

    def lens_route(self,*args):
        fetch=lens_request(self.port,*args)
        def guarded(**params):
            self.check_allocation()
            return fetch(**params)
        return guarded

    def online(self):
        port=self.port
        def tell(kind,value=None):
            if self.port is port:self.events.put((None,kind,value))
        try:
            self.check_allocation()
            health=request(port,"/health",timeout=7)
            if health.get("ok") is not True:
                tell("unready")
                return
            tell("health",served(port,health))
        except Exception:
            tell("offline")
            return
        # Warm numerical imports and the readout while the user writes the
        # first message. This request has no shared identity with real turns.
        if not self.viewer:return
        try:
            self.lens_route(secrets.token_hex(24))(warmup=True)
        except (ValueError,OSError):
            pass  # The first live read independently reports availability.

    def notify(self,message,seconds=4):
        self.status=message
        self.expiry=time.monotonic()+seconds

    def add(self,speaker,text):
        self.transcript.append((speaker,text))

    def follow(self):
        self.scroll=0
        self.scroll_history=None
        self.paragraphs={}

    @property
    def native_access(self):
        return not (self.provider or self.chat_only or (self.rental and self.tool_mode=="off"))

    def tools_detail(self):
        if self.tool_mode=="off" and not self.native_access:return "ToolsEngine off"
        return (self.tools_label or "ToolsEngine · "+self.tool_mode)+"\n"+str(self.tool_root)

    def close_tools(self,wait=False):
        self.controls.revoke_tools()
        box,self.workspace=self.workspace,None
        if getattr(self,"retry_tools",None) is not None or self.tool_actions():
            self.retry_needs_fresh=True
        self.retry_tools=None
        self.tools_pending=None
        self.tools_label=""
        self.tool_catalog=None
        self.tool_results=None
        if box:
            # Revoke synchronously. Reap connector processes outside the UI loop.
            box.closed.set()
            if wait or not box.loading:box.close()
            else:later(box.close)

    @staticmethod
    def save_sandbox(book,mode,folder):
        if not getattr(book,"root",None):return
        path=book.root/(book.id+".sandbox")
        with tempfile.NamedTemporaryFile(dir=book.root,delete=False,mode="w") as f:
            json.dump({"mode":mode,"folder":str(folder)},f)
        os.replace(f.name,path)

    def connect_tools(self,discover=False):
        if self.tool_mode=="off" and not self.native_access:return
        if not self.workspace:
            vision_on=bool(self.vision_override) if self.vision_override is not None else False
            eff_knowledge=bool(self.knowledge_enabled or self._toolset_needs_knowledge)
            eff_browser=bool(self.browser_mode or self._toolset_needs_browser)
            eff_fleet=bool(self.controls.state.get("fleet") or self.fleet_cli_enabled or self._toolset_needs_fleet)
            self.workspace=toolsets.ToolBox(self.tool_root,self.tool_mode,attached=self.controls.extra_tools(self) if self.sandbox=="off" else (),
                                            native=self.native_access,direct=self.native_access and self.sandbox=="off",
                                            sandbox=self.sandbox,identity=self.sandbox_identity,
                                            approve=None if self.provider else self.tool_approval,
                                            knowledge=eff_knowledge,
                                            knowledge_dir=self._active_knowledge_dir() if eff_knowledge else None,
                                            knowledge_config=self._active_knowledge_config() if eff_knowledge else None,
                                            fra=bool(self.fra_enabled),
                                            browser=eff_browser,fleet=eff_fleet,
                                            vision=vision_on,toolset_filter=self.toolset_filter)
            box=self.workspace
            if not eff_fleet:
                if hasattr(box,"specs"):
                    box.specs.pop("fleet",None)
                    box.specs.pop("fleet6",None)
                if hasattr(box,"clients"):
                    box.clients.pop("fleet",None)
                    box.clients.pop("fleet6",None)
            elif (self.local_gpu or self.direct) and self.sandbox=="off" and self.tool_mode not in ("off","minimal") and self.controls.state.get("fleet_engine")=="v6":
                context=self.controls.commands(self)
                spec=context.services.fleet_connector(context)
                if spec:
                    from tesolo_mcp import Client
                    box.specs.pop("fleet",None)
                    box.clients.pop("fleet",None)
                    box.specs["fleet6"]=spec
                    box.clients["fleet6"]=Client("fleet6",spec,self.tool_root)
        if discover:self.workspace.prepare()

    def tool_approval(self,title,description):
        turn=self.turn
        if not turn or self.provider or turn.workspace is not self.workspace:return False
        return turn.review(title,description)

    def tools_command(self,rest):
        if self.chat_only:
            self.notify("Chat only. This model did not pass the tool check.")
            return
        mode=rest.lower()
        if not mode:
            modes = toolsets.modes()
            pills = "  ".join(f"[● {m}]" if m == self.tool_mode else f"[{m}]" for m in modes)
            mode_desc = {
                "off": "Disconnect optional tools · local files & chat stay active",
                "minimal": "Lean 5-6 core tools · exec, read/write/patch/list/search",
                "on": "Compact everyday core · discovery caps direct schemas <=16",
                "full": "Shared catalog · full cross-domain workspace tools",
                "personal": "Personal catalog · full suite + local personal tools",
            }
            cat_rows = [
                f"  {'●' if m == self.tool_mode else '○'} /tools {m:<10}  {mode_desc.get(m, 'Custom toolset · user-configured connector bundle')}"
                for m in modes
            ]
            live_cat = ""
            if self.workspace and self.workspace.ready.is_set() and getattr(self.workspace, "catalog", None):
                tool_names = list(self.workspace.catalog.rows)
                if tool_names:
                    buckets = {"Files": 0, "Code": 0, "Web": 0, "Fleet": 0, "Other": 0}
                    for tn in tool_names:
                        low = str(tn).lower()
                        if any(k in low for k in ("file", "read", "write", "patch", "dir", "path", "doc", "table", "office")):
                            buckets["Files"] += 1
                        elif any(k in low for k in ("exec", "shell", "cmd", "grep", "git", "code", "source", "test", "diff")):
                            buckets["Code"] += 1
                        elif any(k in low for k in ("web", "http", "fetch", "search", "browser", "computer", "screen", "vault")):
                            buckets["Web"] += 1
                        elif any(k in low for k in ("fleet", "task", "agent", "worker", "memory", "ledger", "knowledge")):
                            buckets["Fleet"] += 1
                        else:
                            buckets["Other"] += 1
                    b_summary = " · ".join(f"{k} {v}" for k, v in buckets.items() if v > 0)
                    live_cat = f"\nActive catalog · ● {len(tool_names)} live tools connected" + (f" ({b_summary})" if b_summary else "")
            self.add("Tools", self.tools_detail() + live_cat + "\nModes  " + pills + "\n" + "\n".join(cat_rows) +
                     "\n/tools list opens the catalog. Type a name or keywords to filter it.")
            return
        if mode.startswith("list "):
            mode="list"
        saved_note=""
        if mode!="list":
            toolsets.checked(mode)
            self.active_toolset=None
            self.toolset_filter=None
            self._toolset_needs_browser=False
            self._toolset_needs_knowledge=False
            self._toolset_needs_fleet=False
            if self.agent is not None:self.agent.toolset=None
            saved_note=self.save_mode("tools",mode)
            if self.sandbox!="off" and not self.rental:
                self.tool_mode=mode
                self.notify(f"Sandbox {self.sandbox} keeps connectors off. /tools {mode} applies with /sandbox off."+saved_note)
                return
            if self.turn and mode!=self.tool_mode and (self.tool_mode!="off" or self.native_access):
                self.cancel()
                hint="/retry fresh may repeat actions." if self.retry_needs_fresh else "/retry resends your prompt."
                self.add("Tools","Stopped the turn to disconnect its tools. "+hint)
            if mode!=self.tool_mode:
                lost_receipt=self.retry_tools is not None
                self.close_tools()
                self.tool_mode=mode
                if lost_receipt:
                    self.add("Tools","Tool results disconnected. Review completed actions before /retry fresh.")
        if self.tool_mode=="off" and (not self.native_access or mode!="list"):
            if self.native_access:
                self.notify("Optional tools off. Local files and command settings remain active."+saved_note)
                return
            self.notify(("ToolsEngine off. The CLI controls its own built-ins." if self.provider else "Tools off.")+saved_note)
            return
        if mode=="list":
            query=rest[4:].strip()
            if self.workspace and self.workspace.ready.is_set():
                self.tool_catalog=self.workspace.catalog
                self.tool_results=None
            if self.tool_catalog is not None:
                if query in self.tool_catalog.rows:
                    info=self.tool_catalog.details(query)
                    self.add("Tools","\n".join(safe(line) for line in info.splitlines()))
                    self.status=""
                    return
                self.status=""
                if not self.tool_catalog.search(query):
                    self.notify("No matches. Shorten the search or change toolsets.")
            else:
                self.connect_tools(discover=True)
                self.tools_pending="list"
                self.notify("Loading "+self.tool_mode+" tools…")
            return "/tools list "+query
        self.connect_tools(discover=True)
        self.tools_pending=mode
        self.notify("Loading "+self.tool_mode+" tools…")

    def _active_state_home(self):
        if HOME!=_IMPORT_HOME:
            return HOME
        return toolsets.state_root()

    def _active_knowledge_dir(self):
        if getattr(self,"knowledge_mode","off")=="temporary" and getattr(self,"_knowledge_temp_dir",None) is not None:
            return Path(self._knowledge_temp_dir.name)
        if getattr(self,"_cli_knowledge_dir",None):
            return Path(self._cli_knowledge_dir)
        return None

    def _active_knowledge_config(self):
        if (getattr(self,"knowledge_enabled",False) or getattr(self,"_toolset_needs_knowledge",False)) and getattr(self,"knowledge_mode","off")!="temporary":
            return getattr(self,"teharness_knowledge_config",None)
        return None

    def _cleanup_temp_knowledge(self):
        td=getattr(self,"_knowledge_temp_dir",None)
        self._knowledge_temp_dir=None
        if td is not None:
            try:td.cleanup()
            except OSError:pass

    def _unlink_knowledge_state(self,sid=None):
        target_sid=sid or (self.book.id if getattr(self,"book",None) else None)
        if not target_sid or self.args.ephemeral:return
        try:
            self._knowledge_state_path(target_sid).unlink(missing_ok=True)
        except OSError:
            pass

    def _sync_active_window(self):
        state_home=self._active_state_home()
        tesolo_teharness.write_active_window(self,state_home)
        if getattr(self,"book",None) and getattr(self.book,"id",None) and not self.args.ephemeral:
            self._active_window_sid=self.book.id

    def chat_moved(self,old):
        """/model moved this chat to another model and file."""
        if self.book.id!=old:tesolo_teharness.remove_active_window(old,self._active_state_home())
        self._persist_knowledge()
        self._sync_active_window()

    def close_session_resources(self):
        self._cleanup_temp_knowledge()
        state_home=self._active_state_home()
        old_sid=getattr(self,"_active_window_sid",None)
        cur_sid=self.book.id if getattr(self,"book",None) else None
        for s in {old_sid,cur_sid}:
            if s:
                tesolo_teharness.remove_active_window(s,state_home)
        self._active_window_sid=None

    def _knowledge_state_path(self,sid):
        root=getattr(getattr(self,"book",None),"root",None)
        if root is not None:
            base=root.parent.parent if root.parent.name=="chats" else root.parent
        else:
            base=self._active_state_home()
        return base/"knowledge"/(str(sid)+".json")

    def _persist_knowledge(self):
        if self.args.ephemeral or not getattr(self,"book",None):return
        if getattr(self,"knowledge_mode","off")=="temporary":
            self._unlink_knowledge_state(self.book.id)
            return
        if not self.knowledge_enabled:
            self._unlink_knowledge_state(self.book.id)
            return
        try:
            path=self._knowledge_state_path(self.book.id)
            path.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
            with tempfile.NamedTemporaryFile(dir=path.parent,delete=False,mode="w") as f:
                os.chmod(f.name,0o600)
                json.dump({"knowledge":True},f)
            os.replace(f.name,path)
        except OSError:
            pass

    def _restore_knowledge(self,sid):
        if self.args.ephemeral or getattr(self.args,"knowledge",False):return
        try:
            path=self._knowledge_state_path(sid)
            if path.is_file() and not path.is_symlink():
                data=json.loads(path.read_text(encoding="utf-8"))
                if isinstance(data,dict) and isinstance(data.get("knowledge"),bool):
                    self.knowledge_enabled=data["knowledge"]
                    self.knowledge_mode="on" if self.knowledge_enabled else "off"
                    if self.agent is not None:
                        self.agent.knowledge=self.knowledge_enabled
                        self.agent.knowledge_dir=self._active_knowledge_dir()
                        self.agent.knowledge_config=self._active_knowledge_config()
        except (OSError,ValueError):
            pass

    def knowledge_command(self,rest):
        option=rest.strip().lower()
        if option in ("","status"):
            if self.knowledge_mode=="temporary" and self._knowledge_temp_dir is not None:
                state="temporary (ephemeral window-scoped directory)"
            elif self.knowledge_enabled and self.teharness_knowledge_config:
                state="on · shared TEHarness"
            else:
                state="on" if self.knowledge_enabled else "off"
            self.add("Knowledge",f"Knowledge MCP · {state} (per-session opt-in, default off).\nUse /knowledge on, /knowledge temporary (temp), /knowledge off, or /knowledge status.")
            return
        if option not in ("on","off","temporary","temp"):
            raise ValueError("Use /knowledge on, /knowledge temporary, /knowledge off or /knowledge status.")
        if option in ("temporary","temp"):
            self._cleanup_temp_knowledge()
            self._knowledge_temp_dir=tempfile.TemporaryDirectory(prefix="tesolo-knowledge-temp-")
            try:os.chmod(self._knowledge_temp_dir.name,0o700)
            except OSError:pass
            self.knowledge_mode="temporary"
            self.knowledge_enabled=True
            self._unlink_knowledge_state()
            if self.agent is not None:
                self.agent.knowledge=True
                self.agent.knowledge_dir=self._active_knowledge_dir()
                self.agent.knowledge_config=None
            self.close_tools()
            if not self.provider and self.tool_mode!="off" and self.sandbox=="off":
                self.connect_tools(discover=True)
            self._sync_active_window()
            self.notify("Knowledge MCP temporary (ephemeral store for this window only).",5)
            return
        enabled=option=="on"
        was_temp=self.knowledge_mode=="temporary"
        self._cleanup_temp_knowledge()
        self.knowledge_mode="on" if enabled else "off"
        if enabled!=self.knowledge_enabled or was_temp:
            self.knowledge_enabled=enabled
            if self.agent is not None:
                self.agent.knowledge=bool(enabled or self._toolset_needs_knowledge)
                self.agent.knowledge_dir=self._active_knowledge_dir()
                self.agent.knowledge_config=self._active_knowledge_config()
            self._persist_knowledge()
            self.close_tools()
            if not self.provider and self.tool_mode!="off" and self.sandbox=="off":
                self.connect_tools(discover=True)
            self._sync_active_window()
        else:
            self._persist_knowledge()
        self.notify(f"Knowledge MCP {'on' if enabled else 'off'} for this session.",5)

    def api_only_command(self,rest):
        option=rest.strip().lower()
        if option in ("","status"):
            state="on" if self.api_only else "off"
            self.add("API-only",f"API-only CLI adapter mode · {state} (default on).\n"
                                "Strips vendor CLI built-in file/shell/subagent tools and routes tools through TESolo's unified MCP server.\n"
                                "Use /api-only on, /api-only off, or /raw for minimal 6-tool bare-metal mode.")
            return
        if option=="toggle":
            enabled=not self.api_only
        elif option in ("on","off"):
            enabled=option=="on"
        else:
            raise ValueError("Use /api-only on, /api-only off or /api-only status.")
        self.api_only=enabled
        if self.agent is not None:
            self.agent.api_only=enabled
        self._provider_ctx_hash=None
        self._sync_active_window()
        self.notify(f"API-only adapter mode {'on' if enabled else 'off'}.",5)

    def fra_command(self,rest):
        mode=rest.strip().casefold() or "status"
        if mode not in ("status","list","on","off","toggle","enable","disable","0","1"):
            raise ValueError("Use /fra status, /fra on or /fra off.")
        import tesolo_fra_access
        has_cfg=tesolo_fra_access.configured()
        if mode in ("status","list"):
            if self.fra_enabled and has_cfg and not self.simulation:
                return False
            if not self.fra_enabled:
                note="configured in ~/.config/tesolo/fra.json; use /fra on to enable for this session" if has_cfg else "no ~/.config/tesolo/fra.json configured"
                self.add("Fra",f"FRA · Remote tools off ({note}).")
            elif self.teharness_link and not has_cfg:
                self.add("Fra","FRA · Enabled via linked TEHarness session.")
            else:
                self.add("Fra","FRA · Enabled for this session (configure ~/.config/tesolo/fra.json or /join-TEHarness to connect peers).")
            return True
        if self.turn:
            raise ValueError("Finish this turn or use /stop before changing FRA access.")
        next_fra=(not self.fra_enabled) if mode=="toggle" else (mode in ("on","enable","1"))
        changed=next_fra!=self.fra_enabled
        self.fra_enabled=next_fra
        if next_fra:
            self.controls.state["fra"]=True
        else:
            self.controls.state.pop("fra",None)
        if self.agent is not None:
            self.agent.fra=next_fra
        if changed:
            self.close_tools()
            if not self.provider and self.tool_mode!="off" and self.sandbox=="off":
                self.connect_tools(discover=True)
            self._sync_active_window()
        state_word="on" if next_fra else "off"
        cfg_note=("" if has_cfg or not next_fra or self.teharness_link
                  else " (no ~/.config/tesolo/fra.json detected yet)")
        self.add("Fra",f"FRA · Remote tools {state_word} for this session{cfg_note}.")
        self.notify(f"FRA {state_word} for this session.",5)
        return True

    def join_teharness_command(self):
        resp=tesolo_teharness.join_teharness(self,self._active_state_home())
        self.teharness_link=resp
        self._cleanup_temp_knowledge()
        self.teharness_knowledge_config=tesolo_teharness.extract_knowledge_config(resp)
        self.knowledge_mode="on"
        self.knowledge_enabled=True
        self.fra_enabled=tesolo_teharness.extract_fra_enabled(resp)
        if self.fra_enabled:
            self.controls.state["fra"]=True
        else:
            self.controls.state.pop("fra",None)
        self._provider_ctx_hash=None
        if self.agent is not None:
            self.agent.knowledge=True
            self.agent.knowledge_dir=None
            self.agent.knowledge_config=self._active_knowledge_config()
            self.agent.fra=self.fra_enabled
        self.close_tools()
        if not self.provider and self.tool_mode!="off" and self.sandbox=="off":
            self.connect_tools(discover=True)
        self._sync_active_window()
        lead_label=resp.get("leadName") or resp.get("leadId") or "linked"
        self.add("TEHarness",f"Joined TEHarness ({lead_label}).\n"
                             f"Shared Knowledge · {'on' if self.knowledge_enabled else 'off'}  ·  "
                             f"FRA · {'on' if self.fra_enabled else 'off'}\n"
                             "Window remains open in linked mode. Use /detach-TEHarness to unlink or /join-TEHarness dock (/pop-in) to dock.")
        self.notify(f"Linked to TEHarness ({lead_label}).",6)

    def detach_teharness_command(self):
        try:
            tesolo_teharness.detach_teharness(self,self._active_state_home())
        except ValueError:
            if not self.teharness_link:
                raise ValueError("This window is not currently linked to TEHarness.") from None
            raise
        self.teharness_link=None
        self.teharness_knowledge_config=getattr(self.args,"knowledge_config",None)
        self._cleanup_temp_knowledge()
        self.knowledge_mode="on" if bool(getattr(self.args,"knowledge",False)) else "off"
        self.knowledge_enabled=self.knowledge_mode!="off"
        if not self.knowledge_enabled:
            self._unlink_knowledge_state()
        self.fra_enabled=bool(getattr(self.args,"fra",False))
        if self.fra_enabled:
            self.controls.state["fra"]=True
        else:
            self.controls.state.pop("fra",None)
        self.fleet_cli_enabled=bool(getattr(self.args,"fleet",False))
        self.controls.state.pop("fleet",None)
        self.controls.state.pop("fleet_scope",None)
        self.controls.state.pop("fleet_size",None)
        self._provider_ctx_hash=None
        if self.agent is not None:
            self.agent.knowledge=bool(self.knowledge_enabled or self._toolset_needs_knowledge)
            self.agent.knowledge_dir=self._active_knowledge_dir()
            self.agent.knowledge_config=self._active_knowledge_config()
            self.agent.fra=self.fra_enabled
            self.agent.fleet=bool(self.fleet_cli_enabled or self._toolset_needs_fleet)
        self.close_tools()
        if not self.provider and self.tool_mode!="off" and self.sandbox=="off":
            self.connect_tools(discover=True)
        self._sync_active_window()
        self.add("TEHarness","Detached from TEHarness. Reverted Knowledge, FRA, and Fleet to standalone SOLO defaults.\n"
                             "Conversation and runtime binding remain open.")
        self.notify("Detached from TEHarness · SOLO mode.",6)

    def dock_teharness_command(self):
        if self.turn:
            self.cancel()
        resp=tesolo_teharness.dock_teharness(self,self._active_state_home())
        self._cleanup_temp_knowledge()
        self._active_window_sid=None
        lead_label=resp.get("leadName") or resp.get("leadId") or ""
        suffix=f" ({lead_label})" if lead_label else ""
        self.add("TEHarness",f"Docked session {self.book.id} into TEHarness{suffix}. Closing standalone window.")
        self.notify("Docked into TEHarness. Closing window…",5)
        self.closed=True

    def browser_command(self,rest):
        option=rest.strip().lower()
        if option in ("","status"):
            state="on" if self.browser_mode else "off"
            self.add("Browser",f"Browser tools · {state} (opt-in, default off).\nUse /browser on or /browser off.")
            return
        if option not in ("on","off"):
            raise ValueError("Use /browser on, /browser off or /browser status.")
        enabled=option=="on"
        if enabled!=bool(self.browser_mode):
            self.browser_mode=enabled
            if self.agent is not None:self.agent.browser=enabled
            self.close_tools()
            if not self.provider and self.tool_mode!="off" and self.sandbox=="off":
                self.connect_tools(discover=True)
        self.notify(f"Browser tools {'on' if enabled else 'off'}.",5)

    def raw_command(self,rest):
        option=rest.strip().lower()
        if option in ("","status"):
            state="on" if self.raw_mode else "off"
            detail=(f"Raw mode · {state}" +
                    (" · strips CLI harness bloat and routes through TESolo lean MCP" if self.provider
                     else " · lean 5-6 core tools, browser/knowledge off"))
            self.add("Raw",detail+"\nUse /raw on or /raw off.")
            return
        if option not in ("on","off"):
            raise ValueError("Use /raw on, /raw off or /raw status.")
        enabled=option=="on"
        self.raw_mode=enabled
        if self.agent is not None:
            self.agent.raw=enabled
        if enabled:
            self.browser_mode=False
            self._cleanup_temp_knowledge()
            self.knowledge_mode="off"
            self.knowledge_enabled=False
            self.active_toolset=None
            self.toolset_filter=None
            self._toolset_needs_browser=False
            self._toolset_needs_knowledge=False
            self._toolset_needs_fleet=False
            if self.agent is not None:
                self.agent.browser=False
                self.agent.knowledge=False
                self.agent.knowledge_dir=None
                self.agent.knowledge_config=None
                self.agent.fleet=False
                self.agent.toolset=None
                if self.tool_mode=="off":
                    self.tool_mode="minimal"
            else:
                self.tool_mode="minimal"
            self.close_tools()
            if not self.provider and self.sandbox=="off":
                self.connect_tools(discover=True)
            self.notify("Raw mode on · lean bare-metal core active.",6)
        else:
            self.close_tools()
            self.notify("Raw mode off.",5)

    def speed_command(self,kind,rest):
        option=rest.strip().lower()
        if not self.provider:
            self.add("Speed",f"/{kind} applies to supported CLI providers (Codex supports /fast and /ultrafast; Claude supports /fast).")
            return
        if option=="status":
            cur=self.agent.speed or "standard"
            self.add("Speed",f"Speed tier · {cur} ({self.agent.label})")
            return
        if option in ("off","normal","standard","auto"):
            self.agent.set_speed("off")
            self.notify("Speed tier · standard",5)
            return
        if option in ("","on"):
            target="off" if (option=="" and self.agent.speed==kind) else kind
            chosen=self.agent.set_speed(target)
            self.notify("Speed tier · "+(chosen or "standard"),5)
            return
        raise ValueError(f"Use /{kind}, /{kind} on, /{kind} off or /{kind} status.")

    def _apply_toolsengine_target(self,target):
        import tesolo_toolbuilder as tb
        vision_on=bool(self.vision_override) if self.vision_override is not None else False
        clean=tb.normalize_name(target)
        if clean=="default":
            clean=tb.get_default_toolset(workspace=self.tool_root)
        resolved=tb.resolve_toolset(clean,workspace=self.tool_root,vision=vision_on)
        if self.turn and (self.tool_mode!="off" or self.native_access):
            self.cancel()
        self.close_tools()
        self.tool_mode=resolved.toolbox_mode
        self.active_toolset=resolved.name if resolved.custom is not None else None
        self.toolset_filter=tb.make_toolbox_filter(resolved)
        self._toolset_needs_browser=resolved.needs_browser
        self._toolset_needs_knowledge=resolved.needs_knowledge
        self._toolset_needs_fleet=resolved.needs_fleet
        if self.agent is not None:
            self.agent.toolset=self.active_toolset
            self.agent.browser=bool(self.browser_mode or self._toolset_needs_browser)
            self.agent.knowledge=bool(self.knowledge_enabled or self._toolset_needs_knowledge)
            self.agent.knowledge_dir=self._active_knowledge_dir()
            self.agent.knowledge_config=self._active_knowledge_config()
            self.agent.fra=bool(self.fra_enabled)
            self.agent.fleet=bool(self.controls.state.get("fleet") or self.fleet_cli_enabled or self._toolset_needs_fleet)
        if not self.provider and self.sandbox=="off" and (self.tool_mode!="off" or self.native_access):
            self.connect_tools(discover=True)
        return resolved

    def toolsengine_command(self,rest):
        import tesolo_toolbuilder as tb
        if self.chat_only:
            self.notify("Chat only. This model did not pass the tool check.")
            return
        parts=rest.strip().split(None,1)
        sub=parts[0].lower() if parts else ""
        arg=parts[1].strip() if len(parts)>1 else ""
        if sub in ("","status"):
            active=self.active_toolset or ("default" if self.tool_mode=="on" else self.tool_mode)
            default_ts=tb.get_default_toolset(workspace=self.tool_root)
            resolved=tb.resolve_toolset(active,workspace=self.tool_root,vision=bool(self.vision_override))
            saved=tb.list_toolsets(workspace=self.tool_root)
            saved_names=", ".join(item["name"] for item in saved) if saved else "none"
            lines=[
                f"Active toolset · {active} ({len(resolved.wired_ids)} wired"
                +(f", {len(resolved.catalog_only_ids)} catalog-only" if resolved.catalog_only_ids else "")+")",
                f"Default toolset · {default_ts}",
                f"Saved custom toolsets · {saved_names}",
                "Use /toolsengine list, /toolsengine <name>, /toolsengine default, /toolsengine set-default <name>, or /toolbuilder.",
            ]
            self.add("ToolsEngine","\n".join(lines))
            return
        if sub=="list":
            active=self.active_toolset or ("default" if self.tool_mode=="on" else self.tool_mode)
            default_ts=tb.get_default_toolset(workspace=self.tool_root)
            rows=["Built-in presets"]
            for preset in tb.BUILTINS:
                badges=[]
                if preset==active or (preset=="default" and active=="on"):badges.append("[active]")
                if preset==default_ts:badges.append("[default]")
                ids=tb.preset_tool_ids(preset)
                rows.append(f"  {preset:<14} {len(ids):>3} tools  {' '.join(badges)}".rstrip())
            saved=tb.list_toolsets(workspace=self.tool_root)
            rows.append("Custom toolsets (~/.config/toolsenabled/toolsets/)")
            if not saved:
                rows.append("  (none yet — open /toolbuilder to create one)")
            for item in saved:
                badges=[]
                if item["name"]==active:badges.append("[active]")
                if item["name"]==default_ts:badges.append("[default]")
                delta=f"+{len(item['enabledTools'])}/-{len(item['disabledTools'])}"
                desc=f" · {item['description']}" if item.get("description") else ""
                rows.append(f"  {item['name']:<14} base={item['base']:<7} {delta:<8} {' '.join(badges)}{desc}".rstrip())
            self.add("ToolsEngine","\n".join(rows))
            return
        if sub=="set-default":
            if not arg:
                raise ValueError("Use /toolsengine set-default <name>.")
            chosen=tb.set_default_toolset(arg,workspace=self.tool_root)
            resolved=self._apply_toolsengine_target(chosen)
            self.notify(f"Default toolset -> {chosen} ({len(resolved.wired_ids)} wired tools).",6)
            return
        if sub=="default":
            resolved=self._apply_toolsengine_target("default")
            self.notify(f"ToolsEngine -> {resolved.name} ({len(resolved.wired_ids)} wired tools).",5)
            return
        if arg:
            raise ValueError("Use /toolsengine [status|list|default|<name>|set-default <name>].")
        resolved=self._apply_toolsengine_target(sub)
        self.notify(f"ToolsEngine -> {resolved.name} ({len(resolved.wired_ids)} wired tools).",5)

    def toolbuilder_command(self,rest):
        import shlex
        import tesolo_toolbuilder as tb
        if self.chat_only:
            self.notify("Chat only. This model did not pass the tool check.")
            return
        raw=rest.strip()
        if raw:
            try:
                tokens=shlex.split(raw)
            except ValueError as exc:
                raise ValueError(f"Invalid /toolbuilder arguments: {exc}") from None
            sub=tokens[0].lower()
            tail=tokens[1:]
            if sub=="list":
                return self.toolsengine_command("list")
            if sub=="catalog":
                q=" ".join(tail)
                hits=tb.search_catalog(q)
                total=len(tb.load_catalog().get("tools",()))
                lines=[f"ToolBuilder catalog · {len(hits)}/{total} tools" + (f" matching '{q}'" if q else "")]
                for item in hits[:30]:
                    tag="live" if item.get("availableNow") else "1.0.50"
                    lines.append(f"  {item['id']:<28} [{tag:<6}] {item.get('category',''):<14} {item.get('description','')}")
                if len(hits)>30:
                    lines.append(f"  … {len(hits)-30} more (use /toolbuilder catalog <keyword> or open /toolbuilder)")
                self.add("ToolBuilder","\n".join(lines))
                return
            if sub=="show":
                if not tail:
                    raise ValueError("Use /toolbuilder show <name>.")
                resolved=tb.resolve_toolset(tail[0],workspace=self.tool_root,vision=bool(self.vision_override))
                lines=[
                    f"Toolset · {resolved.name} (base={resolved.base}, mode={resolved.toolbox_mode})",
                    f"Effective · {len(resolved.effective)} ({len(resolved.wired_ids)} wired, {len(resolved.catalog_only_ids)} catalog-only)",
                ]
                if resolved.custom:
                    if resolved.custom.get("description"):
                        lines.append(f"Description · {resolved.custom['description']}")
                    lines.append(f"Delta · +{len(resolved.custom['enabledTools'])} / -{len(resolved.custom['disabledTools'])}")
                sample=", ".join(sorted(resolved.effective)[:30])
                if len(resolved.effective)>30:
                    sample+=f" … (+{len(resolved.effective)-30} more)"
                lines.append("Tools · "+(sample or "(none)"))
                self.add("ToolBuilder","\n".join(lines))
                return
            if sub=="save":
                spec=tb.parse_save_tokens(tail)
                doc=tb.save_toolset(workspace=self.tool_root,**spec)
                self.notify(f"Saved toolset '{doc['name']}' (base={doc['base']}, +{len(doc['enabledTools'])}/-{len(doc['disabledTools'])}).",6)
                return
            if sub=="delete":
                if len(tail)!=1:
                    raise ValueError("Use /toolbuilder delete <name>.")
                deleted,new_def=tb.delete_toolset(tail[0],workspace=self.tool_root)
                if not deleted:
                    raise ValueError(f"Custom toolset '{tail[0]}' was not found.")
                if self.active_toolset==tb.normalize_name(tail[0]):
                    self._apply_toolsengine_target("default")
                self.notify(f"Deleted toolset '{tail[0]}'. Default is '{new_def}'.",5)
                return
            if sub=="set-default":
                if len(tail)!=1:
                    raise ValueError("Use /toolbuilder set-default <name>.")
                return self.toolsengine_command("set-default "+tail[0])
            if sub=="open":
                raw=tail[0] if tail else ""
        initial=raw or self.active_toolset or ("default" if self.tool_mode=="on" else self.tool_mode)
        self.focus=tb.ToolBuilderModal(
            self.tool_root,
            active_name=initial,
            on_apply=lambda name:self._apply_toolsengine_target(name),
            on_notify=lambda msg:self.notify(msg,5),
        )
        self.redraw=True

    def native_draft(self,text):
        return self.provider and (text.startswith("//") or text[:8].lower() in ("/native ","/native\t"))

    def begin(self,prompt,retry=False,cycle=None,fresh=False,resume=None,steer_base=None,after_stop=None):
        if self.models.busy and not self.turn:
            raise ValueError("The model is changing. Send this again in a moment, or use /stop.")
        if retry and not fresh and self.retry_needs_fresh:
            raise ValueError("Tools may have run. Review their effects before using /retry fresh.")
        if self.simulation:
            self.notify("Simulation only. No model call was made.")
            if not cycle:self.held_drafts.insert(0,prompt)
            return
        try:binding=self.check_allocation()
        except GPUUnavailable as exc:
            if not cycle and not retry:self.held_drafts.insert(0,prompt)
            self.stop_gpu(str(exc))
            return
        if self.window:self.refresh_model(binding)
        if not self.provider:self.connect_tools()
        sid=secrets.token_hex(24)
        if resume is None:
            resume=self.book.provider
            if self.turn is not None and not retry:
                # Steering mid-turn: hand the interrupted CLI conversation to the next
                # turn instead of starting a fresh one. The same agent keeps working.
                if isinstance(self.turn,ProviderTurn) and self.turn.thread:
                    resume=self.turn.provider.pointer(self.turn.thread)
        is_monitor=bool(cycle and cycle.mode=="monitor")
        if is_monitor and len(self.transcript)>2000:
            del self.transcript[:-1000]
        if retry:
            history=self.book.messages[:self.retry_at]
        elif steer_base is not None:
            # Mid-turn steering: continue the interrupted turn's live conversation,
            # including the tool rows it streamed so far. book.messages only gains
            # those rows when the turn finishes, so rebuilding from it alone would
            # rewind the model to the start of the last saved turn.
            history=list(steer_base)
        else:
            history=list(self.book.messages)
            if is_monitor:
                cap=self._context_capacity() if not self.provider else None
                max_hist=80 if (type(cap) is int and cap>=1024) else 24
                if len(history)>max_hist:
                    history=history[-max_hist:]
        # Persistent mode: when this chat has no saved book rows yet (fresh
        # harness, same durable store), continue from the recorded turns so
        # context survives restarts.
        if (not history and not retry and steer_base is None
                and getattr(self,"persistent",False) and self.persistent is not False):
            try:
                prior=self.persistent.resume_context()
                if prior:history=list(prior)
            except Exception:pass
        shown=prompt.partition("\n\n")[2] if cycle else prompt
        token=object()
        def emit(kind,value):
            self.events.put((token,kind,value))
        literal=native_input(prompt) if self.provider and not cycle else None
        if self.provider:
            self.agent.api_only=self.api_only
            self.agent.raw=self.raw_mode
            self.agent.knowledge=bool(self.knowledge_enabled or self._toolset_needs_knowledge)
            self.agent.knowledge_dir=self._active_knowledge_dir()
            self.agent.knowledge_config=self._active_knowledge_config()
            self.agent.fra=bool(self.fra_enabled)
            self.agent.browser=bool(self.browser_mode or self._toolset_needs_browser)
            self.agent.fleet=bool(self.controls.state.get("fleet") or self.fleet_cli_enabled or self._toolset_needs_fleet)
            self.agent.toolset=self.active_toolset
            if getattr(self.agent,"auto_login",False) and self.models.catalog and self.models.catalog.hub:
                tl=(self.models.catalog.hub or {}).get("telogins")
                self.agent.telogins_state=tl
                if resume is None:
                    self.agent.rebind_for_model(telogins_state=tl)
            turn=ProviderTurn(self.agent,resume,literal or prompt,emit)
            turn.show_cot=self.show_cot
            turn.tools_mode=self.tool_mode
            turn.fallback_messages=list(self.book.messages)
        else:
            extra_kw={}
            capacity=self._context_capacity()
            if type(capacity) is int and capacity>=1024:
                extra_kw["context_window"]=capacity
                if self.local_gpu:
                    try:
                        rec=self.window.record() if self.window else runtime._slot(self.port)
                        preset=rec.get("locked_preset_config") or {}
                        extra_kw["threshold_tokens"]=rec.get("parent_comp",preset.get("parent_comp"))
                    except (OSError,ValueError,TypeError,AttributeError):
                        pass
            if self.vision_override is not None:
                extra_kw["supports_vision"]=self.vision_override
            if getattr(self,"persistent",False) and self.persistent is not False:
                extra_kw["persistent_store"]=self.persistent
                extra_kw["turn_cache_id"]=f"t{len(self.book.messages)}"
            if getattr(self,"persistent_effort",False):
                extra_kw["persistent_mode"]=True
            if is_monitor:
                extra_kw["monitor_mode"]=True
            extra_kw["priority"]=resolve_default_priority(getattr(self.args,"priority",None))
            if self.book.root is None:
                extra_kw["persist_prompt_auth"]=False
            turn=Turn(self.port,sid,self.model,self.effort,self.limit,self.workspace,history,prompt,emit,budget=self.budget,**extra_kw)
            turn.show_cot=self.show_cot
            if self.local_gpu:
                turn.allocation=self.allocation
                turn.window=self.window
                if not self.simulation:threading.Thread(target=self.read_served,daemon=True).start()
            turn.read_limit=lambda:self.limit
            turn.use_turn_timer=True
        previous=self.active_prompt
        self.active_prompt=shown
        progress=self.retry_tools if retry and not fresh and not self.provider else None
        try:
            if literal is None:self.controls.prepare(self,turn)
            if progress:turn.resume_tools(progress)
        except (OSError,ValueError):
            self.active_prompt=previous
            raise
        self.retry_tools=None
        self.retry_needs_fresh=False
        if self.lens:
            self.lens.boundary(True,self.lens_route(sid,self.book.id))
            if not self.lens_running:
                self.lens.start()
                self.lens_running=True
        self.turn=turn
        # retry_at always indexes book.messages, never the request history: a
        # steer adds live rows that the book does not hold, and counting them
        # here would make /retry replay the finished turn's own saved pair.
        if not retry:self.retry_at=len(self.book.messages)
        self.add(cycle.label if cycle else "Retry" if retry else "You",shown)
        if progress:self.add("Tools","Continuing with completed tool results.")
        self.answer=""
        self._continued_segments=[]
        self.cot.clear()
        self.cot_size=0
        self.trace_events.clear()
        self.last_call=""
        self.start=time.monotonic()
        self.hop_start=self.start
        self.keepalive_at=0.
        self.reason=self.total=self.step=self.hop=0
        self.phase="Connecting"
        self.stats=""
        self.status=""
        self.metrics={k:v for k,v in self.metrics.items() if k in ("prompt_tokens","context_window")}
        self.token=token
        self.approvals.clear()
        if self.lens:self.lens.wake()
        if after_stop is not None:
            def _run_after(prev=after_stop,nxt=self.turn):
                fin=getattr(prev,"finished",None)
                if fin is not None:fin.wait(1.2)
                nxt.run()
            later(_run_after)
        else:
            later(self.turn.run)

    def completed_tools(self):
        if self.provider:return None
        progress=getattr(self.turn,"progress",None)
        return progress if isinstance(progress,CompletedTools) else None

    def tool_actions(self):
        if not self.turn:return False
        if self.provider:return getattr(self.turn,"reported_tool",False) is True
        # A partial batch can already have effects but lacks a complete receipt.
        messages=getattr(self.turn,"messages",None)
        rejected=getattr(self.turn,"rejected_steps",set())
        return self.completed_tools() is not None or (
            isinstance(messages,(list,tuple)) and any(
                i not in rejected and isinstance(row,dict) and row.get("tool_calls")
                for i,row in enumerate(messages)))

    def _sync_client_activity(self, *, force_clear=False):
        if not self.local_gpu or self.rental or self.simulation or self.provider or self.port not in PORTS:
            return
        monitoring=self.controls.monitor_active()
        active_cycle=self.controls.has_active_cycle()
        busy=(not force_clear and not self.gpu_error and (
            (self.turn is not None and (getattr(self.turn, "executing_tool", False) or getattr(self.turn, "persistent_mode", False)))
            or self.controls.job is not None
            or (active_cycle and (self.window is not None or self.allocation is not None))))
        token=getattr(self.window, "token", "") if self.window else ""
        alloc=self.allocation if isinstance(self.allocation, str) else ""
        now=time.monotonic()
        if busy:
            if not self._activity_active or now>=self._activity_next:
                self._activity_active=True
                self._activity_next=now+30.0
                active_phase=(self.phase if self.turn else
                              "Live monitor" if monitoring else
                              "Active continuation" if active_cycle else self.phase)
                later(report_client_activity,self.port,True,
                      window_token=token,allocation_id=alloc,phase=active_phase)
        elif self._activity_active:
            self._activity_active=False
            self._activity_next=0.0
            later(report_client_activity,self.port,False,
                  window_token=token,allocation_id=alloc)

    def cancel(self,pause=True,*,timeout=False):
        if self.turn:
            self.turn.stop()
            self.controls.turn_notice(self,"error" if timeout else "stopped")
        had_cycle=self.controls.active is not None
        if pause:
            self.controls.capture_actions(self)
            self.controls.cycles.pause("Turn stopped.")
        self.controls.active=None
        if self.turn:
            keep_receipt=timeout or not had_cycle
            self.retry_tools=self.completed_tools() if keep_receipt else None
            self.retry_needs_fresh=self.retry_tools is None and self.tool_actions()
            if not self.retry_tools:self.close_tools()
            if self.lens:self.lens.boundary(False)
            self.approvals.clear()
            self.token=None
            # Preserve provider thread when cancelled mid-turn so the next message resumes.
            if (self.provider and isinstance(self.turn,ProviderTurn) and self.turn.thread and not self.turn.complete):
                saved=self.turn.provider.pointer(self.turn.thread)
                try:self.book.append(self.active_prompt,self.answer or "",provider=saved)
                except OSError:pass
            elif not self.provider and not had_cycle and self.active_prompt:
                segs=[*self._continued_segments,*([self.answer.strip()] if self.answer.strip() else [])]
                saved_partial="\n\n".join(segs).strip()
                if saved_partial:
                    saved_partial=strip_persistent_tags(saved_partial)
                    note_body=saved_partial+"\n\n[Turn interrupted before completion.]"
                    try:self.book.append(self.active_prompt,note_body,prefix=self._steered_prefix)
                    except OSError:pass
                    if getattr(self,"persistent",False) and self.persistent is not False:
                        try:self.persistent.record_turn(self.active_prompt,note_body,book=self.book.id)
                        except Exception:pass
            if self.answer:self.add("Stopped",strip_persistent_tags(self.answer))
            self._continued_segments=[]
            self._steered_prefix=[]
            self.turn=None
            self.hold_followups()
            self.phase="Ready"
            self._sync_client_activity(force_clear=True)
            self.notify("Turn stopped." + (" /queue edit to review unsent drafts." if self.held_drafts else ""))
            if self.lens:self.lens.wake()

    def steer(self,text):
        """Force text into the running turn now. One agent, one conversation.

        The in-flight call is interrupted at once and the message goes straight to the
        model that was already working. Local turns keep their whole live message
        history — including this turn's streamed assistant and completed tool rows,
        which book.messages never holds until the turn finishes — and carry the
        interrupted reply as a partial note. CLI turns resume the live conversation
        thread, so its own context is never replayed or flattened. Completed tools,
        other queued follow-ups and saved history are untouched, and late events stay
        ignored by token.
        """
        if not text or not text.strip():
            raise ValueError("Type a message to steer with.")
        turn=self.turn
        partial="" if self.provider else "\n\n".join([*self._continued_segments,*([self.answer.strip()] if self.answer.strip() else [])]).strip()
        partial=strip_persistent_tags(partial) if partial else ""
        resume=None
        steer_base=None
        kept_receipt=None
        prior_turn=None
        if turn:
            if isinstance(turn,ProviderTurn) and turn.thread:
                resume=turn.provider.pointer(turn.thread)
            elif not self.provider:
                # Snapshot the live conversation. book.messages only gains this
                # turn's rows when it completes, so rebuilding from it here would
                # rewind the model to the start of the last saved turn.
                steer_base=self._steer_context(turn)
                if self.active_prompt:
                    summary=partial or "[Interrupted mid-turn by user steer.]"
                    self._steered_prefix.extend([dict(role="user",content=self.active_prompt),dict(role="assistant",content=summary)])
            if isinstance(turn,ProviderTurn):
                turn.stop(wait=False)
                prior_turn=turn
            else:
                turn.stop()
            self.controls.turn_notice(self,"stopped")
            self.controls.release_active()
            self.approvals.clear()
            self.token=None
            if partial:self.add("Steered",partial)
            if not self.provider:
                receipt=getattr(turn,"progress",None)
                if isinstance(receipt,CompletedTools) and not self.retry_tools:
                    kept_receipt=receipt
            self.turn=None
            self.phase="Ready"
            if self.lens:self.lens.boundary(False)
        note=self._steer_note(text,partial) if partial else text
        try:
            self.begin(note,resume=resume,steer_base=steer_base,after_stop=prior_turn)
        except (OSError,ValueError) as exc:
            self.waiting.append(text)
            self.hold_followups()
            self.add("Draft held",str(exc)+" Use /queue edit to send it again.")
            return
        finally:
            if kept_receipt is not None and self.retry_tools is None:self.retry_tools=kept_receipt
        self.notify("Steering this conversation." if self.provider else "Steered into the current turn.",4)

    @staticmethod
    def _steer_context(turn):
        """The interrupted turn's live history, minus the system prompt.

        Completed assistant/tool exchanges are kept so the next call sees the work
        already done. A trailing assistant row with tool_calls but no matching tool
        outputs is dropped: resending it would leave the conversation invalid.
        """
        snap=getattr(turn,"snapshot_messages",None)
        rows=snap() if callable(snap) else getattr(turn,"messages",None)
        if not isinstance(rows,(list,tuple)):return None
        # Turn.messages already starts with the same saved history the book
        # holds, so it alone is the live conversation. Taking book.messages
        # too would duplicate every earlier turn.
        base=[dict(row) for row in rows if row.get("role")!="system"]
        # Drop only an unfinished trailing batch: an assistant message whose
        # tool calls lack matching tool rows would make the next request
        # invalid. Complete assistant+tool exchanges are kept so the steered
        # call still sees the work already done.
        end=len(base)
        at=end-1
        while at>=0 and base[at].get("role")=="tool":at-=1
        if at>=0 and base[at].get("role")=="assistant" and base[at].get("tool_calls"):
            want={row.get("id") for row in base[at]["tool_calls"]}
            got={base[j].get("tool_call_id") for j in range(at+1,end)}
            if not want<=got:del base[at:]
        return base

    @staticmethod
    def _steer_note(text,partial):
        """Keep the interrupted reply in context above a steer instead of dropping it."""
        tail=partial[-4000:].strip()
        if len(partial)>4000:tail="… "+tail
        return (f"{text}\n\n[Steered mid-turn. The interrupted reply ran to "
                f"{len(partial):,} characters and ends here.]\n\n{tail}")

    def toggle_busy_mode(self):
        # Alt+Q: switch what Enter does while a turn is running, between steering and queueing.
        self.enter_busy_mode="queue" if self.enter_busy_mode=="steer" else "steer"
        label=("Enter while busy → Steer (Alt+Q for Queue)" if self.enter_busy_mode=="steer"
               else "Enter while busy → Queue (Alt+Q for Steer)")
        self.notify(label+self.save_mode("busy",self.enter_busy_mode),5)
        self.redraw=True

    def drain(self):
        if getattr(self,"voice",None) and self.voice.drain(self):
            self.redraw=True
        now_dock=time.monotonic()
        if not self.closed and now_dock>=self._next_dock_poll:
            self._next_dock_poll=now_dock+0.25
            docked=tesolo_teharness.poll_docked_marker(self,self._active_state_home())
            if docked is not None:
                if self.turn:
                    self.cancel()
                self._cleanup_temp_knowledge()
                self._active_window_sid=None
                lead_id=docked.get("leadName") or docked.get("leadId") or ""
                suffix=f" ({lead_id})" if lead_id else ""
                self.add("TEHarness",f"Session docked into TEHarness{suffix}. Closing standalone window.")
                self.closed=True
                return
        if self.rebind_editor:
            result=self.rebind_editor.poll()
            if result is not None:
                interactive=self.rebind_editor.interactive
                action=self.rebind_editor.action
                self.rebind_editor=None
                if interactive:
                    self.redraw=True
                    sys.stdout.write("\033[?1049h\033[?25l\033[?2004h\033[?1000h\033[?1002h\033[?1006h\033[2J")
                    sys.stdout.flush()
                try:
                    if self.models.joining:self.models.joined(result)
                    else:self.rebind_result(action,result)
                except (ValueError,OSError,TypeError,KeyError) as exc:
                    self.add("Instance Manager",safe(str(exc)))
                    self.follow()
                    self.redraw=True
        self.models.poll()
        if self.gpu_error:return
        # Releasing a GPU does not have to close the terminal or wake a
        # blocked HTTP read. Observe the lease while idle and during a call.
        if self.local_gpu and (self.window or self.allocation is not None) and not self.editor and not self.rebind_editor:
            now=time.monotonic()
            if now>=self.next_gpu_check:
                self.next_gpu_check=now+.5
                try:
                    self.check_allocation()
                    self._gpu_check_misses=0
                except GPUUnavailable as exc:
                    if getattr(exc,"transient",False):
                        self._gpu_check_misses+=1
                        if self._gpu_check_misses<2:
                            _log_crash("gpu_poll_transient",str(exc),app=self)
                            return
                    self.stop_gpu(str(exc))
                    return
        if self.tools_pending and self.workspace and self.workspace.ready.is_set():
            box=self.workspace
            self.tools_label=box.status
            self.tool_catalog=box.catalog
            self.tool_results=None
            if self.tools_pending=="list" and self.text.lower().startswith("/tools list "):
                self.status=""
                if not self.tool_catalog.search(self.text[12:]):
                    self.notify("No matches. Shorten the search or change toolsets.")
            else:
                self.notify(box.status,6)
            self.tools_pending=None
            if self.provider:
                # The CLI owns the actual bridge. Release our discovery-only connection.
                self.workspace=None
                later(box.close)
        if self.editor:
            result=self.editor.poll()
            if result is not None:
                interactive=self.editor.interactive
                self.editor=None
                if interactive:
                    self.redraw=True
                    sys.stdout.write("\033[?1049h\033[?25l\033[?2004h\033[?1000h\033[?1002h\033[?1006h\033[2J")
                    sys.stdout.flush()
                try:
                    self.preset_result(result)
                except (ValueError,OSError,TypeError,KeyError) as exc:
                    self.add("Instance Manager",safe(str(exc)))
        is_monitor_turn=bool(self.controls.active and self.controls.active.mode=="monitor")
        if self.turn and not self.provider and self.timeout and not is_monitor_turn and not getattr(self,"persistent_effort",False):
            finished=getattr(self.turn,"finished_at",None)
            if (finished if isinstance(finished,float) else time.monotonic())-self.start>=self.timeout:
                self.cancel(timeout=True)
                self.add("Timeout",f"Stopped after {self.timeout:,} seconds. /timeout 0 turns the timer off.")
        for _ in range(1024):
            try: token,kind,val=self.events.get_nowait()
            except queue.Empty: break
            if kind=="catalog":
                if token is self.model_query:
                    self.model_query=None
                    self.model_rows,error=val
                    self.models.learned(self.model_rows)
                    self.menu_index=0
                    if error:self.notify(error,8)
                    elif self.status.startswith("Reading models from "):self.status=""
                continue
            if kind=="health":
                self.serves(val)
                continue
            if kind in ("offline","unready"):
                if not self.turn:
                    self.notify("Instance Manager · Waiting for the model to be ready." if kind=="unready" else
                                "Private slot offline. Start it in instance-manager and send again.",10)
                continue
            if not self.turn or token is not self.token:continue
            if kind=="phase":
                self.phase=val
                if self.provider and val in ("Thinking","Reconnecting"):
                    self.trace(self.agent.label,f"{time.monotonic()-self.start:.1f}s  ·  {val}")
            elif kind=="tools_fallback":
                self.trace("Tools",str(val or "Endpoint rejected tool schemas; switched to chat-only fallback."))
                self.notify("Endpoint rejected tool schemas · continuing in chat-only mode.",6)
            elif kind=="provider_tool":
                self.trace(self.agent.label,f"{time.monotonic()-self.start:.1f}s  ·  {val}")
            elif kind=="call_info":
                self.call_info(*val)
            elif kind=="tool_status":
                if self.tools_label!=val and "unavailable" in val:self.add("Tools",val)
                self.tools_label=val
            elif kind=="model":
                self.model_label=val
            elif kind=="account":
                if self.provider and self.agent:
                    prog=login_executable(val.command)
                    self.agent.login=val
                    self.agent.command=val.command
                    if prog:self.agent.executable=prog
                    self.model_rows=None
                    self.notify(f"TELogins → {val.account}",5)
            elif kind in ("append","reply"):
                self.phase="Answering"
                self.answer=val if kind=="reply" else self.answer+val
            elif kind=="approval":
                number,action=val
                self.approvals.add(number)
                self.add("Permission "+number,f"{action}\n/allow {number} once    /deny {number}")
            elif kind=="start":
                self.hop=val
                self.hop_start=time.monotonic()
                self.keepalive_at=0.
                self.metrics={k:v for k,v in self.metrics.items() if k in ("prompt_tokens","context_window")}
                if not self.answer.strip():self.answer=""
                if val and self.lens:
                    self.lens.boundary(True,self.lens_route(self.turn.route(val),self.book.id))
                self.phase="Reading prompt"
                self.total+=self.reason
                self.reason=0
                if self.lens:self.lens.wake()
            elif kind=="keepalive":
                self.keepalive_at=time.monotonic()
            elif kind=="context":
                if isinstance(val,dict):
                    for k in ("prompt_tokens","context_window","completion_tokens","decode_rate"):
                        if isinstance(val.get(k),(int,float)) and not isinstance(val.get(k),bool) and val[k]>0:
                            self.metrics[k]=val[k]
            elif kind=="compacted":
                if isinstance(val,dict):
                    after=val.get("after",val.get("estimated_tokens"))
                    if isinstance(after,int) and after>0:
                        self.metrics["prompt_tokens"]=after
                    before=val.get("before")
                    if isinstance(before,int) and isinstance(after,int):
                        self.trace("Context",f"Compacted {before:,} → {after:,} estimated tokens")
            elif kind=="reconnect":
                self.phase="Reconnecting"
                self.trace("Connection","Rechecking the model before sending.")
            elif kind=="tools_fallback":
                self.trace("Tools",str(val or "Endpoint rejected tool schemas; switched to chat-only fallback."))
                self.notify("Endpoint rejected tool schemas · continuing in chat-only mode.",6)
            elif kind=="monitor_continue":
                if self.answer.strip():
                    seg=strip_persistent_tags(self.answer.strip())
                    if seg:
                        self.add("TESolo",seg)
                        self._continued_segments.append(seg)
                self.answer=""
                self.phase=val or "Monitoring"
                self.trace("Monitor",val or "Continuing live monitor")
            elif kind=="auto_continue":
                if self.answer.strip():
                    seg=strip_persistent_tags(self.answer.strip())
                    if seg:
                        self.add("TESolo",seg)
                        self._continued_segments.append(seg)
                self.answer=""
                self.phase=val or "Continuing"
                self.trace("Continuation",val or "Continuing after token limit")
            elif kind=="thinking":
                if self.show_cot and isinstance(val,str) and val:
                    # Keep display fragments out of the transcript, history and tool results.
                    if not self.cot or self.cot[-1][0]!=self.hop:
                        self.cot.append((self.hop,len(self.transcript),[],next(self.timeline)))
                    data=self.cot[-1][2]
                    data.append(val)
                    self.cot_size+=len(val)
                    if self.cot_size>1_048_576:
                        # Bound the display cache, independently of generation length.
                        while len(self.cot)>1 and self.cot_size>786432:
                            self.cot_size-=sum(map(len,self.cot.pop(0)[2]))
                        if self.cot_size>1_048_576:
                            data[:]=["… "+"".join(data)[-786432:]]
                            self.cot_size=len(data[0])
            elif kind=="delta":
                phase,self.reason,new,raw_metrics=val
                if isinstance(raw_metrics,dict) and raw_metrics:
                    merged={k:v for k,v in self.metrics.items() if k in ("prompt_tokens","context_window")}
                    merged.update(raw_metrics)
                    self.metrics=merged
                if phase:
                    title={"answer":"Answering","tool":"Tool call","thinking":"Thinking","receiving":"Generating"}.get(phase,str(phase).capitalize())
                    if title!=self.phase:
                        self.phase=title
                        if self.lens:self.lens.wake()
                if isinstance(new,str):self.answer+=new
            elif kind=="tool":
                name,path,count=val[:3]
                duration,failed=val[3:] if len(val)>3 else (None,False)
                if self.lens:self.lens.boundary(False)
                self.phase="Tool"
                if self.answer.strip():
                    seg=strip_persistent_tags(self.answer.strip())
                    if seg:
                        self.add("TESolo",seg)
                        self._continued_segments.append(seg)
                self.answer=""
                label="Tool error" if failed else "Tool"
                self.add(label,str(name)+("  "+path if path else ""))
                elapsed=f"{duration:.2f}s  ·  " if duration is not None else ""
                self.trace("Tool result",f"{elapsed}{count:,} characters returned")
            elif kind in ("error","done","cancelled","length","partial"):
                if self.local_gpu and kind=="error" and getattr(self.turn,"gpu_error",""):
                    self.stop_gpu(self.turn.gpu_error)
                    return
                if self.lens:self.lens.boundary(False)
                was_monitor=bool(self.controls.active and self.controls.active.mode=="monitor")
                was_cycle=self.controls.active is not None
                if (kind!="done" and self.provider
                        and isinstance(self.turn,ProviderTurn) and self.turn.thread and not self.book.provider):
                    self.book.provider=self.turn.provider.pointer(self.turn.thread)
                notice=self.controls.finish(self,kind)
                finished=getattr(self.turn,"finished_at",None)
                elapsed=max(0,(finished if isinstance(finished,float) else time.monotonic())-self.start)
                self.retry_tools=self.completed_tools() if kind in ("error","length","partial") else None
                self.retry_needs_fresh=self.retry_tools is None and self.tool_actions()
                retry="/retry fresh" if self.retry_needs_fresh else "/retry"
                self.turn=None
                self.approvals.clear()
                self.phase="Ready"
                if self.lens:self.lens.wake()
                clean_tail=strip_persistent_tags(self.answer.strip()) if self.answer.strip() else ""
                if clean_tail:
                    self.add("TESolo",clean_tail)
                    if kind=="done" and getattr(self,"voice",None):
                        self.voice.speak_reply(clean_tail)
                saved_answer=("\n\n".join([*self._continued_segments,*([clean_tail] if clean_tail else [])])
                              if self._continued_segments else strip_persistent_tags(self.answer))
                self._continued_segments=[]
                steered_prefix=list(self._steered_prefix)
                self._steered_prefix=[]
                if notice:self.add("Continuation",notice)
                if kind=="done":
                    if not (was_monitor and not saved_answer.strip()):
                        try:
                            self.book.append(self.active_prompt,saved_answer,provider=val.get("provider"),prefix=steered_prefix)
                        except OSError:
                            self.notify("Could not save this reply. The conversation remains in memory.",10)
                        else:
                            if self.book.root and not self.controls.actions.index_chat(self):
                                self.notify("Chat saved. The saved chat list could not be updated.",8)
                        if getattr(self,"persistent",False) and self.persistent is not False:
                            try:
                                if not self.persistent.record_turn(self.active_prompt,saved_answer,book=self.book.id):
                                    self.notify("Persistent mode: this turn was not saved ("+(self.persistent.last_error or "write failed")+").",8)
                            except Exception as exc:self.notify("Persistent mode: could not save this turn: "+str(exc),8)
                    hits=((val.get("prompt_tokens_details") or {}).get("cached_tokens") or 0)
                    count=val.get("completion_tokens")
                    if type(count) is not int or not 0<count<=2**63-1:count=None
                    if isinstance(val,dict):
                        cw=val.get("context_window")
                        if type(cw) is int and cw>=1024:
                            self.metrics["context_window"]=cw
                        pt=val.get("prompt_tokens")
                        if type(pt) is int and pt>0:
                            self.metrics["prompt_tokens"]=pt
                        elif not self.metrics.get("prompt_tokens") and self.book.messages:
                            est=_estimate_tokens(self.book.messages)
                            if est>0:self.metrics["prompt_tokens"]=est
                        dr=val.get("decode_rate")
                        if isinstance(dr,(int,float)) and not isinstance(dr,bool) and dr>0:
                            self.metrics["decode_rate"]=dr
                    rate=val.get("decode_rate")
                    speed=(f"{rate:,.1f} tok/s decode" if rate else
                           f"{count/elapsed:,.1f} tok/s avg" if count and elapsed>=.1 and not val.get("last_step_only") else "")
                    amount=f"{count:,} tokens" if count else ""
                    if amount and val.get("last_step_only"):amount+=" in final step"
                    self.stats=compact([f"Finished in {elapsed:.1f}s",speed,amount,
                        f"{self.hop} tool steps" if self.hop else ""],108)
                    if self.waiting and self.models.busy:self.models.flow=True
                    elif self.waiting:
                        self.next_queued()
                        if not self.turn:
                            note=self.controls.cycles.pause("A queued draft could not be sent.",include_monitor=False)
                            if note:self.add("Continuation",note)
                elif kind=="partial":
                    self.add("Partial reply","The stream ended early without confirming a complete answer. Review the text above.")
                elif kind=="length":
                    self.add("Reply limit",f"Output stopped at the model call limit (up to {val:,} tokens) "
                             f"or the end of available context. Use /limit to check it.")
                else:
                    if self.retry_needs_fresh and not was_monitor:
                        self.add("Tools","Some actions may have run. Review completed work before sending the prompt again.")
                    self.add("Error",str(val or "Stream interrupted."))
                if kind!="done" and self.waiting:
                    if was_monitor and self.models.busy:self.models.flow=True
                    elif was_monitor:self.next_queued()
                    else:
                        self.notify(f"{len(self.waiting)} follow-ups held. Send the prompt again to continue, or /unqueue to remove one.",10)
        if self.editor or self.gpu_error:return
        # Provider teams belong to the selected CLI. GPU worker alerts from
        # other sessions must never wake or inject a prompt into a CLI chat.
        if not self.provider:
            self._fleet_alerts_poll()
            self._drain_fleet_wake()
        self._sync_client_activity()
        self.controls.drain(self)

    def next_queued(self):
        """Send the next waiting message. One that cannot go now is held for review."""
        if not self.waiting:return
        prompt=self.waiting.pop(0)
        try:self.begin(prompt)
        except (OSError,ValueError) as exc:
            self.waiting.insert(0,prompt)
            self.hold_followups()
            self.add("Draft held",str(exc)+" Use /queue edit.")

    def _fleet_alerts_dirs(self):
        """Alert dirs the fleet watcher writes to, most recently written first."""
        th=theme_home()
        base=th/"fleet-v4"
        roots=[base]
        sessions=base.with_name(base.name+"-sessions")
        state=self.controls.state
        scope=state.get("fleet_scope") if state.get("fleet") else None
        if isinstance(scope,str) and re.fullmatch(r"[0-9a-f]{32}",scope):
            if state.get("fleet_engine")=="v6":
                root=Path.home()/".local/state/fleet-v6-tesolo"/("state-"+scope)
                return [root] if (root/"contract-events.jsonl").is_file() else []
            ctx=self.controls.commands(self)
            home=Path(ctx.window.home) if ctx.window else getattr(ctx.services,"home",th)
            for profile in (home,th):
                folder=profile/"fleet-v4-sessions"/("tesolo-"+scope)
                if folder.is_dir():
                    alerts=folder/"alerts"
                    return [alerts] if alerts.is_dir() else []
        try:
            roots+=sorted((p for p in sessions.iterdir() if p.is_dir() and not p.name.startswith("tesolo-")),
                          key=lambda p:p.stat().st_mtime,reverse=True)
        except OSError:
            pass
        dirs=[p/"alerts" for p in roots]
        if not self.args.ephemeral and th==toolsets.state_root():
            legacy=Path.home()/".local/state/tesolo/fleet-v4/alerts"
            if legacy.is_dir() and legacy not in dirs:
                dirs.append(legacy)
            v6_root=Path.home()/".local/state/fleet-v6-tesolo"
            if not scope and v6_root.is_dir():
                try:
                    for sub in sorted((p for p in v6_root.iterdir() if p.is_dir()),
                                      key=lambda p:p.stat().st_mtime,reverse=True):
                        if (sub/"contract-events.jsonl").is_file():
                            dirs.append(sub)
                except OSError:
                    pass
        dirs=[d for d in dirs if d.is_dir()]
        dirs.sort(key=lambda d:d.stat().st_mtime,reverse=True)
        return dirs

    def _fleet_alerts_poll(self):
        """Surface fleet worker completed/failed/held alerts in the chat stream
        and queue an autonomous wake for the Chief agent when idle."""
        now=time.monotonic()
        if self._fleet_alerts_busy or now-self._fleet_alerts_at<5.:return
        self._fleet_alerts_at=now
        self._fleet_alerts_busy=True
        was_booted=self._fleet_alerts_booted
        book=self.book
        scope=self.controls.state.get("fleet_scope")
        def _refresh():
            try:
                fresh=self._read_fleet_alerts()
            except Exception:
                fresh=[]
            finally:
                self._fleet_alerts_busy=False
            if fresh:
                with self._fleet_alerts_lock:
                    if self.book is not book or self.controls.state.get("fleet_scope")!=scope:return
                    for line in fresh:
                        self.add("Fleet",line)
                    if was_booted and not self.args.ephemeral and not self.simulation:
                        self._fleet_wake_pending.extend(fresh)
                        self._fleet_wake_at=time.monotonic()
                self.follow()
                self.redraw=True
        threading.Thread(target=_refresh,daemon=True,name="fleet-alerts").start()

    def _drain_fleet_wake(self):
        """Wake the Chief agent on the UI thread when post-boot Fleet workers settle."""
        if not self._fleet_wake_pending:
            return
        if self.args.ephemeral or self.simulation or not self.controls.state.get("fleet"):
            with self._fleet_alerts_lock:
                self._fleet_wake_pending.clear()
            return
        if (self.closed or self.turn or self.waiting or self.text or self.focus
                or self.search is not None or self.pasting or self.approvals
                or self.controls.active or self.controls.job or self.models.busy):
            return
        if time.monotonic()-self._fleet_wake_at<2.0:
            return
        with self._fleet_alerts_lock:
            items=list(self._fleet_wake_pending)
            self._fleet_wake_pending.clear()
        if not items:
            return
        wake_prompt=(
            "[TEHarness wake: fleet-alert]\n"
            "Fleet worker transitions arrived:\n"
            + "\n".join(f"- {item}" for item in items[-16:])
            + "\n\nRead the finished worker reports/deliverables, synthesize verified findings, "
            "and continue or dispatch the next wave if work remains."
        )
        try:
            self.begin(wake_prompt)
        except (OSError,ValueError):
            pass

    def _read_fleet_alerts(self):
        """New alert lines since the last poll, oldest first. Never raises."""
        glyph={"completed":"✅","failed":"❌","held":"⏸️"}
        fresh=[]
        for alerts in self._fleet_alerts_dirs():
            for fname in ("fleet-alerts.ndjson","contract-events.jsonl"):
                path=alerts/fname
                try:
                    if path.stat().st_size==0:continue
                    with path.open("r",encoding="utf-8",errors="replace") as handle:
                        for line in handle:
                            line=line.strip()
                            if not line or line in self._fleet_alerts_seen:continue
                            self._fleet_alerts_seen.add(line)
                            try:
                                record=json.loads(line)
                                if fname=="contract-events.jsonl":
                                    status=str(record.get("status") or record.get("state") or record.get("event") or "")
                                    if status not in ("completed","failed","held","cancelled"):continue
                                    node=str(record.get("contractId") or record.get("nodeId") or record.get("id") or "?")
                                    name=record.get("title") or record.get("name")
                                else:
                                    node=str(record.get("nodeId") or "?")
                                    status=str(record.get("status") or "")
                                    name=record.get("name")
                                mark=glyph.get(status,"•")
                                parts=[mark,node]
                                if name:parts.append(str(name))
                                parts.append(status)
                                fresh.append(" ".join(parts))
                            except (ValueError,AttributeError):
                                fresh.append("• fleet alert: "+line[:200])
                except OSError:
                    continue
        # Bound memory only past a hard cap; the retained tail must stay larger
        # than any realistic alert file so live lines are never re-announced.
        if len(self._fleet_alerts_seen)>65536:
            self._fleet_alerts_seen=set(list(self._fleet_alerts_seen)[-32768:])
        if not self._fleet_alerts_booted:
            # First poll after launch: never flood the chat with the whole
            # backlog. Mark everything seen and show only the 10 newest.
            self._fleet_alerts_booted=True
            return fresh[-10:]
        return fresh

    def inspector(self,page="live",key=None):
        if self.rental or self.direct or self.simulation:
            self.settings()
            return
        if self.provider:
            self.provider_command("/settings","")
            return
        if not self.lens:self.toggle_lens("on")
        self.focus=Menu(self.lens,live_operation,self.route,page)
        self.focus.state=self.lens.snapshot()
        if key:
            self.focus.key(key)
        self.status=""

    def account_command(self, rest):
        if not rest:
            rows = ([f"auto  ·  TELogins  ·  automatic seat selection & rotation"]
                    if has_telogins(self.provider) else [])
            rows += [f"{key}  ·  {item.source}  ·  {item.command}  ·  {item.status()}"
                     for key, item in logins(self.provider).items()]
            mode = "auto → " + self.agent.account if getattr(self.agent, "auto_login", False) else self.agent.account
            self.add("Team login · "+mode, "\n".join(rows)+
                     "\n/account NAME pins one login (/account auto uses TELogins). Opens a fresh chat.")
            return
        if self.turn or self.controls.job:
            raise ValueError("Finish the current turn or use /stop before switching logins.")
        options = argparse.Namespace(**vars(self.args))
        options.account, options.resume, options.workspace = rest, None, self.tool_root
        options.telogins_state = (self.models.catalog.hub or {}).get("telogins") if self.models.catalog else None
        options.timeout = self.agent.timeout
        same = rest == self.agent.account or (rest in ("auto", "telogins") and getattr(self.agent, "auto_login", False))
        options.model, options.effort = ((self.agent.model,self.agent.effort)
                                         if same else (None,None))
        self.new(switch=options)
        self.notify(f"{self.agent.label} · {self.agent.account} · Fresh chat. No message sent.")

    def use_cli(self,rest):
        if not self.provider:raise ValueError("Switching CLIs requires a CLI chat.")
        if not rest:
            rows=[info["label"]+"  ·  "+(info["command"]+" installed" if info["available"]
                  else "install "+info["command"]) for info in provider_status().values()]
            self.add("Choose a CLI","\n".join(rows)+"\n/use NAME [MODEL] [--account LOGIN] [--fresh]  ·  Review the draft before sending.")
            return
        if self.turn or self.controls.job:
            raise ValueError("Finish the current turn or use /stop before switching CLIs.")
        parts=rest.split()
        account=None
        if "--account" in parts:
            index=parts.index("--account")
            if index+1==len(parts) or parts[index+1].startswith("-"):
                raise ValueError("Choose a login after --account.")
            account=parts[index+1]
            del parts[index:index+2]
        fresh="--fresh" in parts
        if fresh:parts.remove("--fresh")
        if (len(parts) not in (1,2) or parts[0].lower() not in PROVIDERS or
                not rest.isprintable() or any(part.startswith("-") for part in parts)):
            raise ValueError("Use /use codex, grok, gemini or claude, optionally followed by a model ID and --fresh.")
        options=argparse.Namespace(**vars(self.args))
        options.provider=parts[0].lower()
        options.account=account or (None if options.provider!=self.provider or getattr(self.agent,"auto_login",False) else self.agent.account)
        options.telogins_state=(self.models.catalog.hub or {}).get("telogins") if self.models.catalog else None
        options.model=model_id(parts[1]) if len(parts)==2 else None
        options.effort=options.resume=None
        options.workspace=self.tool_root
        options.timeout=self.agent.timeout
        options.tools=self.tool_mode
        old=self.book
        draft="" if fresh else handoff_draft(old.messages)
        self.new(switch=options)
        note=self.route+"  ·  "+self.agent.account+"  ·  "
        if draft:note+="Review draft. Enter sends it. Esc discards it."
        elif old.messages and not fresh:note+="Previous exchange omitted. Start a new message."
        else:note+="New chat. No message sent."
        if self.held_drafts:note+=" /queue edit reviews held drafts."
        self.notify(note,12)
        return draft or None

    def read_models(self,refresh=False):
        if self.model_query or (self.model_rows is not None and not refresh):return
        query=self.model_query=ModelQuery(self.agent)
        self.model_rows=None
        self.notify("Reading models from "+self.agent.label+"…",20)
        def read():
            try:result=query.read(),""
            except ValueError as exc:result=(),str(exc)
            self.events.put((query,"catalog",result))
        later(read)

    def model_choices(self,name,prefix):
        self.read_models()
        if not self.model_rows:return []
        rows=self.model_rows
        active=selected(rows,self.agent.model)
        choices={}
        if name=="/model":
            for row in rows:
                detail=", ".join(row.efforts) or "CLI controls effort"
                if row.default:detail="Default · "+detail
                if self.agent.model and row==active:detail="Selected · "+detail
                choices[row.name]=detail
            current=self.agent.model
        else:
            if active:
                for level in active.efforts:
                    detail="Default · " if level==active.default_effort else ""
                    if level==self.agent.effort:detail="Selected · "+detail
                    choices[level]=detail+active.name
            current=self.agent.effort
        choices["auto"]=("Selected · " if not current else "")+"Follow CLI default"
        self.model_descriptions={name+" "+key:value for key,value in choices.items()}
        if prefix in (key.lower() for key in choices):return []
        return [name+" "+key for key in choices if key.lower().startswith(prefix)]

    def provider_command(self,name,rest):
        agent=self.agent
        if name=="/settings":
            timer=f"{agent.timeout}s" if agent.timeout else "off"
            self.add(agent.label,f"Team login  {agent.account}    /account\nCLI  {agent.command}    Folder  {agent.cwd}\n"
                     f"Model  {self.model_label}    Effort  {agent.effort or 'auto'}    Timeout  {timer}\n"
                     f"Tools  {self.tools_label or self.tool_mode}    /tools list\n"
                     f"Activity  /trace {'on' if self.trace_open else 'off'}    Ctrl+O\n"
                     f"/model or Alt+M    /effort or Alt+↑↓    /thinking {'on' if self.show_cot else 'off'}    /timeout SECONDS")
        elif name in ("/model","/effort","/timeout"):
            when="Next turn  ·  " if self.turn else ""
            if name=="/model":
                if rest:
                    agent.set_model(rest)
                    row=selected(self.model_rows or (),agent.model)
                    if row and agent.effort and agent.effort not in row.efforts:
                        agent.set_effort(None)
                    if not self.turn:self.model_label=agent.model or "CLI default"
                self.notify(f"{when}{agent.label}  ·  {agent.model or 'CLI default'}  ·  Effort {agent.effort or 'auto'}")
            elif name=="/effort":
                row=selected(self.model_rows or (),agent.model)
                value=rest.lower()
                if row and value not in ("", "auto") and value not in row.efforts:
                    raise ValueError(f"Choose a supported level from /effort for {row.name}.")
                if rest:agent.set_effort(value)
                self.notify(f"{when}Effort  {agent.effort or 'auto'}  ·  /effort LEVEL or /effort auto")
            else:
                if rest:
                    agent.timeout=timeout_seconds(rest)
                    if self.turn:self.turn.provider.timeout=agent.timeout
                timer=f"{agent.timeout}s per turn" if agent.timeout else "off"
                self.notify(f"Timeout  {timer}  ·  /timeout SECONDS or /timeout 0")
        elif name in ("/jlens","/lens","/j"):
            self.notify("J-Lens needs a compatible GPU running through Instance Manager.")
        elif name in ("/limit","/budget"):
            self.notify(f"{agent.label} controls its token budget. Use /settings for agent controls.")
        else:
            return False
        return True

    def serves(self,said):
        """The server names the model. A name from an earlier start or from another window counts only if it has it."""
        if self.rental or self.direct:
            self.model_label=said["alias"] or self.model
            return
        if said["model"] and self.model not in said["offers"]:
            self.model=said["model"]
            if self.window:
                self.window=replace(self.window,model=self.model)
                if getattr(self,"controls",None) and self.controls.options.get("window") is not None:
                    self.controls.options["window"]=self.window
            if getattr(self,"controls",None):
                self.controls.sync_discovered_model(self)
        self.model_family=said["family"] or ""
        self.model_label=(said["personal"] if self.model=="qwen-personal-1" else "") or said["offers"].get(self.model) or \
                         said["name"] or said["alias"] or UNKNOWN_MODEL

    def read_served(self):
        """The server may run another model since the last message."""
        port=self.port
        try:said=served(port,request(port,"/health",timeout=7))
        except Exception:return
        if self.port is port:self.events.put((None,"health",said))

    def display_model(self):
        if self.rental and re.fullmatch(r"personal-[0-9a-f]{64}:latest",self.model):
            return "Personal GGUF · "+self.model[9:19]
        return self.model_label

    def rental_preset(self):
        """Show the selected launch configuration separately from chat overrides."""
        record=self.rental_settings
        timer=f"{record['timeout']:,}s" if record["timeout"] else "off"
        idle=f"{record['idle_timeout']:,} min" if record["idle_timeout"] else "off"
        rows=[f"Concurrent model slots   {record['slots']:,}   ·   TEHarness lead capacity   {record['instance_slots']:,}",
              f"Context   {record['context']:,} tokens   ·   GPU idle timeout   {idle}",
              f"Output   {record['output_limit']:,} tokens per call   ·   Turn timeout   {timer}"]
        if self.limit_override or self.timeout!=record["timeout"]:
            current=f"{self.timeout:,}s" if self.timeout else "off"
            rows.append(f"This chat   {self.limit:,} tokens per call   ·   Turn timeout   {current}")
        rows.extend(("Try /limit 16K or /timeout 300. /timeout 0 turns the timer off.",
                     "/limit auto and /timeout auto restore the preset.",
                     "Edit slots, context or idle time in Instance Manager. This may reload the model."))
        self.follow()
        self.add("Rental preset","\n".join(rows))

    def settings(self):
        timer=f"{self.timeout:,}s" if self.timeout else "off"
        self.add("Settings",f"{self.route} · {self.display_model()}    /model or Alt+M\n/limit  {self.limit:,} tokens per call   /timeout  {timer}")
        if self.last_call:self.add("Last model call",self.last_call)
        states=["/thinking  "+("on" if self.show_cot else "off"),
                "/trace  "+("on" if self.trace_open else "off"),
                "/theme  "+appearance_mode(self.appearance)]
        if not self.rental and not self.direct:
            states.append("/jlens  "+("on" if self.viewer else "off"))
        self.add("Display","    ".join(states))
        if self.chat_only:
            self.add("Chat only","This model did not pass the tool check. Workspace tools are off.")
        else:self.add("Tools",self.tools_detail())
        if self.rental_settings:self.rental_preset()
        if self.window:
            self.add("GPU preset",self.preset_text(self.window.record())+
                     "\n/preset opens these settings. /preset list shows presets.")

    def check_allocation(self):
        if self.gpu_error:raise GPUUnavailable(self.gpu_error)
        if self.local_gpu:return verify_gpu(self.port,self.allocation,self.window)
        if self.window:return self.window.record()

    def _restore_commands(self):
        base=tuple(c for c in self._full_commands if c not in ENGINE_COMMANDS)
        if self.window and self.window.target=="desktop":
            base=tuple(dict.fromkeys((*base,*ENGINE_COMMANDS)))
        self.commands=base

    def stop_gpu(self,reason):
        if self.gpu_error:return
        had_activity=bool(self.turn or self.transcript or self.book.messages)
        self.gpu_stop_reason=str(reason or "").strip().rstrip(".")
        self.gpu_error=f"{self.route} agent stopped. {reason} No work was transferred."
        self._sync_client_activity(force_clear=True)
        self.cancel()
        self.hold_followups()
        self.close_tools()
        if self.controls.job:
            self.controls.job.close()
            self.controls.job=None
        if self.editor:
            self.editor.close()
            self.editor=None
        if self.rebind_editor and not self.models.joining:
            self.rebind_editor.close()
            self.rebind_editor=None
        if self.lens:self.lens.close()
        self.lens=self.focus=self.search=None
        self.lens_running=False
        self.retry_at=None
        self.phase="Stopped"
        self.commands=("/model","/model list","/queue","/queue edit","/exit","/end")
        if self.window:
            self.commands=("/join-instance","/join-instance status","/join-instance desktop",
                           *(f"/join-instance {_s}" for _s in _COLAB_SLOTS),"/join-instance auto",
                           "/gpu","/run-instance",*self.commands)
        self.status=""
        card=self.gpu_error
        if self.window:
            card+="\nUse /join-instance [desktop|1..8|auto] to attach to a live GPU, /gpu to pick or start one, or /exit."
        card+="\n/model goes on with another model."
        self.add("GPU",card)
        self.follow()
        self.redraw=True
        # Keep active turns, transcripts, and unsent text open for review, with no automatic reconnect.
        if not (had_activity or self.held_drafts or self.text or self.saved_draft
                or self.models.window or self.models.busy):self.closed=True
        _log_crash("stop_gpu",self.gpu_error,app=self)

    def rebind_command(self,name,rest):
        if not self.window:
            raise ValueError("This stopped window has no Instance Manager binding.")
        if self.rebind_editor:
            raise ValueError("Instance Manager is already open. Wait or press Ctrl+C.")
        try:
            words=[w.lower() for w in shlex.split(rest)]
        except ValueError:
            raise ValueError("Check quotes in the command and try again.") from None
        if name in ("/gpu","/run-instance","/instance","/im"):
            if words in ([],["popup"],["pick"],["start"]):
                self.rebind_editor=self.window.rebind("popup",(),session_id=self.book.id)
                self.status=""
                self.redraw=True
                return
            if words in (["status"],["list"]):
                self.rebind_editor=self.window.rebind("join-status",(),session_id=self.book.id)
                self.status=""
                self.redraw=True
                return
            if words[0]=="join":
                words=words[1:]
            else:
                raise ValueError("Use /gpu to pick or start a GPU, /gpu status, or /join-instance [desktop|1..8|auto].")
        if words in (["status"],["list"]):
            self.rebind_editor=self.window.rebind("join-status",(),session_id=self.book.id)
            self.status=""
            self.redraw=True
            return
        if not words:
            self.rebind_editor=self.window.rebind("join-popup",(),session_id=self.book.id)
            self.status=""
            self.redraw=True
            return
        if words[:1]==["--slot"]:
            if len(words)<2:
                raise ValueError("Choose a slot: desktop, 1..8 or auto.")
            words=words[1:]
        replace_flag="--replace" in words
        words=[w for w in words if w!="--replace"]
        if len(words)!=1 or words[0] not in ("0","desktop",*_COLAB_SLOTS,"auto"):
            raise ValueError("Use /join-instance [desktop|1..8|auto|status] [--replace] or /gpu.")
        target=words[0]
        flags=[]
        if target in ("0","desktop"):
            flags.extend(["--slot","0"])
        elif target in _COLAB_SLOTS:
            flags.extend(["--slot",target])
        if replace_flag:
            flags.append("--replace")
        self.rebind_editor=self.window.rebind("attach",flags,session_id=self.book.id)
        self.status=""
        self.redraw=True

    @staticmethod
    def _join_status_text(data):
        rows=[]
        routes=data.get("slots") or data.get("colab_slots") or {}
        if not isinstance(routes,dict):routes={}
        for slot,info in [("desktop",data.get("desktop")),*routes.items()]:
            if not isinstance(info,dict) or not info.get("active") or not info.get("healthy"):
                continue
            if info.get("launch_active") or info.get("allocated_only"):
                continue
            if str(slot) not in ("desktop",*_COLAB_SLOTS):
                continue
            cap=max(1,int(info.get("instance_slots") or 1))
            attached=info.get("bound_window_count")
            if type(attached) is not int:
                attached=len(info.get("bound_windows") or info.get("attached_windows") or [])
            model=safe(str(info.get("model_label") or info.get("model") or info.get("model_family") or info.get("preset_id") or "Ready"))
            rows.append(f"/join-instance {slot}  ·  {model}  ·  {max(0,attached)}/{cap} windows")
        return "\n".join(rows) if rows else "No running GPU is ready to join. Use /gpu to pick or start one."

    def rebind_result(self,action,result):
        if result.get("cancelled"):
            self.notify("Closed Instance Manager. Chat remains stopped.")
            return
        if action=="join-status":
            self.add("Instance Manager",self._join_status_text(result))
            self.follow()
            self.redraw=True
            return
        if not result.get("ok"):
            self.add("Instance Manager",safe(str(result.get("error") or "Could not attach to a GPU.")))
            self.follow()
            self.redraw=True
            return
        inst=result.get("instance")
        if not isinstance(inst,dict):
            raise ValueError("Instance Manager did not return a verified GPU binding. Chat remains stopped.")
        candidate=Window.from_record(self.window,inst)
        record=candidate.record()
        alloc=runtime.allocation_key(candidate.port)
        verify_gpu(candidate.port,alloc,candidate)
        self.window=candidate
        self.port=candidate.port
        self.allocation=alloc
        self.route=candidate.target.upper()
        self.refresh_model(record)
        os.environ["TESOLO_INSTANCE_SLOT"]=str(self.window.slot)
        os.environ["TESOLO_INSTANCE_TARGET"]=self.window.target
        os.environ["TESOLO_INSTANCE_ORIGIN"]=self.window.origin
        os.environ["TESOLO_INSTANCE_ENDPOINT"]=f"http://127.0.0.1:{self.window.port}/v1"
        os.environ["TESOLO_INSTANCE_MODEL"]=self.window.model
        if self.window.allocation:
            os.environ["TESOLO_ALLOCATION_ID"]=self.window.allocation
        else:
            os.environ.pop("TESOLO_ALLOCATION_ID",None)
        if self.window.output:
            os.environ["TESOLO_INSTANCE_OUTPUT_LIMIT"]=str(self.window.output)
        else:
            os.environ.pop("TESOLO_INSTANCE_OUTPUT_LIMIT",None)
        self.controls.options["window"]=self.window
        self.controls.bind(self)
        self.gpu_error=""
        self.gpu_stop_reason=""
        self._gpu_check_misses=0
        self.next_gpu_check=0.0
        self.phase="Ready"
        self._restore_commands()
        if not self.rental and not self.direct and not self.simulation and self.viewer:
            self.lens=LiveSession(self.lens_route(self.book.id))
            self.lens.boundary(False)
        self.lens_running=False
        later(self.online)
        note=f"Connected to {self.route} (:{self.port}) · {self.display_model()}. History preserved."
        if self.held_drafts:
            note+=f"\n{len(self.held_drafts)} held draft(s) kept for review (/queue edit). Nothing was sent automatically."
        self.add("GPU",note)
        if isinstance(inst.get("detach_warning"),str) and inst["detach_warning"].strip():
            self.add("Instance Manager",safe(inst["detach_warning"]))
        self.follow()
        self.redraw=True

    def refresh_model(self,record):
        requested=record.get("model_id") or record.get("model")
        if requested and requested!=self.model:
            self.model=requested
            self.model_label=str(record.get("model_label") or requested)
        self.window=replace(self.window,model=self.model,output=_design["reply_limit"](record))

    def preset_text(self,record):
        title="Custom" if record.get("custom_modified") else record.get("preset_id") or "Current"
        count=int(record.get("instance_slots") or 1)
        return f"{title}  ·  {count} {'window' if count==1 else 'windows'}\n"+_design["capacity_text"](record)

    def preset_command(self,rest):
        if not self.window:
            self.notify("Choose a GPU in Instance Manager to edit its preset. /limit changes this chat.",8)
            return
        if self.editor:
            raise ValueError("The preset editor is already open.")
        listing=rest.lower()=="list"
        if self.turn and not listing:
            raise ValueError("Finish the turn or use /stop, then open /preset. /preset list is available now.")
        self.check_allocation()
        action="model-presets-list" if listing else "model-preset-apply" if rest else "model-presets"
        flags=[] if listing or not rest else _design["model_options"](rest)
        self.editor=self.window.configure(action,flags)
        self.status=""

    def preset_result(self,result):
        if result.get("cancelled"):
            self.notify("Closed Instance Manager.")
            return
        if not result.get("ok"):
            self.add("Instance Manager",safe(result.get("error") or "Could not update the preset."))
            return
        if result.get("slot")!=self.window.slot or result.get("target")!=self.window.target:
            raise ValueError("This GPU changed. Check /settings before continuing.")
        if result.get("action")=="model-presets-list":
            self.add("Instance Manager","\n".join(_design["model_list"](result)[0]))
            return
        if not result.get("zero_new_allocation") or not isinstance(result.get("instance"),dict):
            raise ValueError("Instance Manager could not verify this GPU. Check /settings.")
        if result.get("dry_run"):
            self.add("Preview",self.preset_text(result["instance"])+"\nNo changes applied.")
            return
        record=self.check_allocation()
        self.refresh_model(record)
        suffix=(f"\nChat override · {self.limit_override:,} tokens. /limit auto follows the preset."
                if self.limit_override else "")
        self.add("Settings applied",self.preset_text(record)+suffix)
        for warning in result.get("allocation_warnings") or []:
            self.add("Instance Manager",safe(str(warning)))

    def prepare_hotload(self):
        if not self.local_gpu or self.args.ephemeral:
            raise ValueError("Hotload requires a native GPU chat with saved history.")
        if (self.turn or self.controls.job or self.controls.active or self.editor or self.approvals
                or self.rebind_editor or self.models.busy):
            raise ValueError("Wait for the turn or command to finish before /hotload.")
        if self.retry_tools is not None or self.waiting or self.controls.actions.images:
            raise ValueError("Finish the pending retry, messages or attachments before /hotload.")
        if self.controls.cycles and any(job.state=="active" for job in self.controls.cycles._jobs.values()):
            raise ValueError("Pause automatic turns before /hotload.")
        self.check_allocation()
        release=installed_release()
        if self.book._pending:self.book._flush()
        if getattr(self.book,"before",None):self.book.replace_messages(self.book.messages)
        if not self.book.messages and self.sandbox!="off":
            raise ValueError("Save a turn in this sandbox before /hotload.")
        argv=[sys.executable,"-EsB",str(release/"tesolo_native.py"),"--port",str(self.port),
              "--model",self.model,"--workspace",str(self.tool_root),"--tools",self.tool_mode,
              "--effort","persistent" if getattr(self,"persistent_effort",False) else self.effort,"--timeout",str(self.timeout)]
        if self.fra_enabled:argv.append("--fra")
        if self.knowledge_mode=="on":argv.append("--knowledge")
        if not self.api_only:argv.append("--no-api-only")
        if self.limit_override:argv+=["--limit",str(self.limit_override)]
        if self.budget:argv+=["--budget",str(self.budget)]
        if self.book.messages:
            self.controls.actions.check_resume(self,self.book.id)
            if Archive(self.book.root,self.book.id).messages!=self.book.messages:
                raise ValueError("Saved chat differs from this window. Hotload cancelled.")
            argv+=["--resume",self.book.id]
        state=dict(pid=os.getpid(),sid=self.book.id,allocation=self.allocation,
                   held=self.held_drafts,sandbox=self.sandbox,tier=self.tier,
                   fleet={key:v for key,v in self.controls.state.items() if key.startswith("fleet")},
                   rentals=self.models.shares())
        if self.lens:state["lens"]=self.lens.loop_state()
        self.check_allocation()
        self.reload_plan=(argv,json.dumps(state).encode())
        self.closed=True

    def hotload(self):
        # exec replaces the UI in this PID without releasing its manager lease.
        # The anonymous descriptor carries only this window's handoff.
        argv,data=self.reload_plan
        self.check_allocation()
        with os.fdopen(os.memfd_create("tesolo-hotload"),"w+b") as fp:
            fp.write(data)
            fp.seek(0)
            os.set_inheritable(fp.fileno(),True)
            env=dict(os.environ,TESOLO_HOTLOAD_FD=str(fp.fileno()))
            if sys.platform != "win32":
                os.execve(sys.executable,argv,env)
            raise SystemExit(subprocess.call(argv,env=env))

    def restore_hotload(self,state):
        if (state["pid"]!=os.getpid() or not self.local_gpu or
                json.loads(json.dumps(self.allocation))!=state["allocation"]):
            raise GPUUnavailable("GPU binding changed during hotload.")
        self.models.take(state.get("rentals") or {})
        self.check_allocation()
        if not self.args.resume:
            if not SESSION.fullmatch(state["sid"]):raise ValueError("Invalid hotload chat.")
            self.book.id=state["sid"]
            self.book.path=self.book.root/(self.book.id+".jsonl")
            self.controls.bind(self)
        if self.book.id!=state["sid"] or self.sandbox!=state["sandbox"]:
            raise ValueError("Chat or sandbox changed during hotload.")
        self.held_drafts=state["held"]
        self.tier=state["tier"]
        if state.get("fleet"):
            self.controls.state.update(state["fleet"])
            self.controls._persist_fleet(self)
        if self.lens and "lens" in state:self.lens.restore_loop(state["lens"])
        if self.controls.state.get("fleet"):self.connect_tools(discover=True)
        self.notify("Hotloaded "+Path(__file__).resolve().parent.name+" · same chat and GPU",8)

    def command(self,line):
        if not line.strip():return
        words=line.strip().split(None,1)
        name=words[0].lower()
        if name=="/close":name="/exit"
        rest=words[1] if len(words)>1 else ""
        if self.gpu_error:
            if name in ("/exit","/end","/quit"):
                self.closed=True
                return
            if name=="/model" and not rest.startswith("-"):return self.models.command(rest)
            if name=="/stop":
                if self.models.cancel():pass
                elif self.rebind_editor:
                    self.rebind_editor.cancel()
                    self.notify("Cancelling Instance Manager…")
                else:
                    self.notify("Agent is already stopped.")
                return
            if name=="/queue" and (not rest or rest.split()[0].lower()=="edit"):
                draft=queue_command(self,rest)
                if draft is not None:self.notify("Unsent draft. Copy it before closing this window.")
                return draft
            if self.window and name in ("/join-instance","/attach-instance","/rebind","/reconnect","/gpu","/run-instance","/instance","/im"):
                self.rebind_command(name,rest)
                return
            raise GPUUnavailable(self.gpu_error)
        if line.startswith("/") and name in ("/account","/accounts"):
            if self.provider:return self.account_command(rest)
            self.add("Account","Account switching applies to CLI providers (/use claude, codex, gemini, or grok).")
            return
        if line.startswith("/") and name=="/use":return self.use_cli(rest)
        literal=native_input(line)
        if literal is not None and not self.provider:raise ValueError("Native commands require a CLI chat.")
        self.history.append(line)
        self.history_index=len(self.history)
        self.follow()
        if self.editor and (not name.startswith("/") or name in ("/retry","/new","/clear","/model","/preset")):
            raise ValueError("Finish the settings change first. Your draft is still here.")
        if self.editor and name not in ("/stop","/settings","/help","/end","/exit","/quit","/queue","/unqueue","/theme"):
            raise ValueError("Finish the settings change before running this command.")
        if name=="/hotload":
            if rest:raise ValueError("Use /hotload without arguments.")
            self.prepare_hotload()
            return
        if name=="/fra":
            if self.fra_command(rest):
                return
        if name in ("/join-teharness","/dock-teharness","/pop-in","/detach-teharness"):
            sub=rest.strip().lower()
            if name=="/detach-teharness":
                if sub:
                    raise ValueError("Use /detach-TEHarness without arguments.")
                self.detach_teharness_command()
                return
            if name in ("/dock-teharness","/pop-in") or (name=="/join-teharness" and sub in ("dock","pop-in")):
                if name in ("/dock-teharness","/pop-in") and sub:
                    raise ValueError(f"Use {words[0]} without arguments.")
                self.dock_teharness_command()
                return
            if sub=="status":
                if self.teharness_link:
                    lead_lbl=self.teharness_link.get("leadName") or self.teharness_link.get("leadId") or "linked"
                    self.add("TEHarness",f"TEHarness · linked ({lead_lbl}) · Knowledge {self.knowledge_mode} · FRA {'on' if self.fra_enabled else 'off'}.")
                else:
                    self.add("TEHarness","TEHarness · standalone SOLO mode (not linked). Use /join-TEHarness to link or /join-TEHarness dock to dock.")
                return
            if sub in ("","link"):
                self.join_teharness_command()
                return
            raise ValueError("Use /join-TEHarness, /join-TEHarness dock, /join-TEHarness status, or /detach-TEHarness.")
        handled,draft=self.controls.command(self,line,name,rest)
        if handled:return draft
        if literal is not None or not line.startswith("/"):
            if getattr(self,"voice",None):
                self.voice.cancel_speech()
            if self.turn and self.enter_busy_mode=="steer":
                # Alt+Q steer mode: force this message into the running turn now, no delay.
                if self.models.next:self.models.steer(line)
                else:self.steer(line)
            elif self.turn or self.models.busy:
                self.waiting.append(line)
                if not self.turn:self.models.flow=True
                self.notify(f"Queued {len(self.waiting)}  ·  Sends "+("after this reply" if self.turn else "to the new model")+
                            "  ·  /queue edit")
            else:
                # Only /retry continues a failed turn's follow-ups. An unrelated
                # prompt should never send an old queue, even within this chat.
                self.hold_followups()
                self.begin(line)
            return
        if name in ("/thinking","/cot"):
            self.toggle_cot(rest.lower())
            return
        if name=="/trace":
            self.toggle_trace(rest.lower())
            return
        if name=="/voice":
            msg=self.voice.handle_command(rest)
            self.notify(msg,6)
            self.redraw=True
            return
        if name=="/busy":
            option=rest.lower().strip()
            if option in ("","status","toggle"):
                mode=self.enter_busy_mode
                label=("steers into the current turn immediately" if mode=="steer"
                       else "queues for after the current reply")
                self.add("Busy Enter",f"Enter while busy {label}. Alt+Q toggles")
            elif option in ("steer","queue"):
                if option!=self.enter_busy_mode:
                    self.enter_busy_mode=option
                    self.notify(("Enter while busy → Steer (Alt+Q for Queue)" if option=="steer"
                                  else "Enter while busy → Queue (Alt+Q for Steer)")
                                 +self.save_mode("busy",option),5)
                    self.redraw=True
                else:
                    self.notify("Enter while busy already steers." if option=="steer"
                                else "Enter while busy already queues.",4)
            else:
                raise ValueError("Use /busy, /busy steer or /busy queue.")
            return
        if name=="/compact":
            self.compact_conversation(rest)
            return
        if name=="/sandbox" and not self.provider and not self.chat_only:
            from tesolo_sandbox import MODES,folder_id
            option=rest.lower()
            if option=="on":option="full"
            if option not in ("","status",*MODES):
                raise ValueError("Use /sandbox off, restricted or full.")
            if option in MODES and option!=self.sandbox:
                if self.turn:raise ValueError("Stop the active turn before changing local access.")
                identity=folder_id(self.tool_root) if option!="off" else None
                self.close_tools()
                self.sandbox=option
                self.sandbox_identity=identity
                self.save_sandbox(self.book,option,self.tool_root)
            message={"off":"Full access as the current OS user. Changes persist.",
                     "restricted":f"Only {self.tool_root} is available as /work. Changes persist there.",
                     "full":f"Disposable copy of {self.tool_root} in /work. No changes are saved to the original."}[self.sandbox]
            if self.sandbox!="off":
                message+=" Network and connectors are off."
                if self.workspace and self.workspace.native_files:
                    state=self.workspace.native_files.capabilities()
                    if state["error"]:message+=" Blocked. "+state["error"]
                    if state["omittedEntries"]:message+=f" {state['omittedEntries']} files omitted."
            if self.sandbox=="full":message+=" The copy resets when the chat or workspace closes. Large files may be omitted."
            self.add("Local access",f"Sandbox {self.sandbox} · {message}\n/sandbox off | restricted | full")
            return
        if name in ("/tools","/agent"):
            return self.tools_command(rest)
        if name in ("/toolsengine","/toolsenege","/toolengine"):
            self.toolsengine_command(rest)
            return
        if name=="/toolbuilder":
            self.toolbuilder_command(rest)
            return
        if name=="/knowledge":
            self.knowledge_command(rest)
            return
        if name=="/api-only":
            self.api_only_command(rest)
            return
        if name=="/browser":
            self.browser_command(rest)
            return
        if name=="/raw":
            self.raw_command(rest)
            return
        if name in ("/fast","/ultrafast"):
            self.speed_command(name[1:],rest)
            return
        if name=="/clear":
            if rest:raise ValueError("Use /clear to start a fresh conversation.")
            if self.turn:self.cancel()
            self.controls.cycles.clear()
            self.close_tools()
            saved=self.limit_override
            self.new()
            self.limit_override=saved
            self.text=""
            self.cursor=0
            self.saved_draft=None
            self.redraw=True
            self.notify("Conversation cleared." + (" /queue edit to review unsent drafts." if self.held_drafts else ""))
            return
        if name in ("/allow","/deny"):
            if not self.turn or rest not in self.approvals:
                raise ValueError("Choose the number from a pending permission request.")
            self.approvals.remove(rest)
            self.turn.decide(rest,name=="/allow")
            self.notify("Approved once." if name=="/allow" else "Declined.")
            return
        if name=="/model":
            if self.provider or not rest.startswith("-"):return self.models.command(rest)
            name="/preset"                       # settings typed the old way
        if self.provider and name=="/effort" and rest.strip().lower() in ("","list"):
            self.read_models(refresh=rest.strip().lower()=="list" or self.model_rows==())
            return name+" "
        if self.provider and self.provider_command(name,rest):
            return
        if name=="/preset" and self.rental_settings:
            self.rental_preset()
            if rest:self.notify("Showing the selected preset. Edit setup in Instance Manager.",7)
            return
        if name=="/preset":
            self.preset_command(rest)
            return
        if name=="/settings":
            self.settings()
            return
        if name=="/timeout":
            if self.rental_settings and rest.lower()=="auto":
                self.timeout=self.rental_settings["timeout"]
            elif rest:self.timeout=timeout_seconds(rest)
            suffix=""
            if self.rental_settings:
                suffix=("   ·   Preset" if self.timeout==self.rental_settings["timeout"]
                        else "   ·   /timeout auto restores the preset")
            self.notify("Turn timer   ·   "+(f"{self.timeout:,} seconds" if self.timeout else "off")+suffix,6)
            return
        if self.simulation and name in ("/jlens","/lens","/j"):
            self.notify("Simulation only. J-Lens requires a running model.")
            return
        if self.rental and name in ("/jlens","/lens","/j","/budget","/effort"):
            self.notify("This model uses its own reasoning settings. /limit changes the reply length.",7)
            return
        if self.direct and name in ("/jlens","/lens","/j"):
            self.notify("J-Lens requires a local J-Lens GPU slot.",6)
            return
        if name in ("/jlens","/lens","/j"):
            if rest.lower() in ("on","off","toggle"):
                self.toggle_lens(rest.lower())
                return
            if not self.lens:self.toggle_lens("on")
            if rest.lower() in ("persist on","persist off","persist"):
                if rest.lower()!="persist":self.lens.mode(rest.lower()=="persist on")
                self.notify("Steer once · Loops "+("across generations" if self.lens.persistent else "for one generation"))
                return
            if rest.lower() in ("clear","loop stop","hook stop","track stop"):
                self.lens.forget()
                if not self.turn or not self.lens.snapshot().current.get("completion"):
                    self.notify("Steering cleared.")
                    return
            if rest.lower() in PAGES:
                self.inspector(PAGES[rest.lower()])
            elif rest.lower()=="cancel":
                self.status=""
                if not self.lens.cancel():self.notify("No pending edit.")
            else:
                if rest.lower().startswith("live "):rest="layer "+rest[5:]
                op=live_operation(rest)
                state=self.lens.snapshot()
                f=state.current
                if not self.turn:
                    self.notify("No active turn. Start a chat to apply an edit.")
                elif not f.get("completion"):
                    self.status=""
                    self.lens.first_decision(op,state.step)
                else:
                    self.status=""
                    self.lens.submit(op,identity(f))
            return
        if name in ("/exit","/quit","/end"):
            if rest and (name!="/end" or rest.lower()!="--keep-sandbox"):
                raise ValueError("Use /end to close this window and keep its saved history.")
            self.closed=True
        elif name=="/theme":
            mode=appearance_mode(self.appearance,rest)
            self.notify(f"Theme  {mode}   ·   /theme light, dark, tokyo night or auto")
        elif name=="/help":
            topics=[("Activity","Ctrl+O or /trace expands or collapses activity for the latest turn. "
                     "Use /trace on for details or /trace off for a shorter view. "
                     "Only reported timings and counts are shown. Tool results stay out of the display.")]
            if self.rental_settings:
                topics.append(("Rental preset","F2, /settings or /preset shows the launch settings. "
                               "/limit auto and /timeout auto restore the selected preset. "
                               "Edit capacity, context and GPU idle time in Instance Manager."))
            if self.window:
                topics.append(("GPU preset","/preset opens the settings of this GPU. /preset list shows its presets. Try /preset --slots 4 --idle-timeout 0 --dry-run to preview changes."))
                if self.window.target=="desktop":
                    topics.append(("Desktop engine","/preset --engine tesolo-v2 selects TESolo's independent llama.cpp engine. "
                        "/preset --engine cpu --dry-run previews the CPU engine. "
                        "For CPU + GPU, try /preset --engine mixed --device-budget-mib 2048 --experts auto --dry-run. "
                        "Applying a change reloads the model for all windows. /preset --engine gguf restores the standard engine."))
            for topic,body in (PROVIDER_HELP if self.provider else HELP):
                if self.chat_only and topic=="Agent":
                    topics.append(("Chat only","This model did not pass the tool check. /retry reruns the latest prompt."))
                    continue
                if not self.rental or topic in ("Model","Chat","Appearance","Replies","Timeout","Agent","Session","Thinking"):
                    topics.append((topic,body))
            self.show_help(topics,rest)
        elif name=="/stop":
            if getattr(self,"voice",None):
                self.voice.cancel_speech()
            if self.turn:self.cancel()
            elif self.models.cancel():pass
            elif self.editor:self.editor.cancel()
            else:self.notify(self.controls.cycles.pause() or "No turn in progress.")
        elif name=="/queue":
            return queue_command(self,rest)
        elif name=="/unqueue":
            if self.waiting:
                self.waiting.pop()
                self.notify(f"Removed last follow-up. {len(self.waiting)} left.")
            else:self.notify("Queue empty.")
        elif name=="/effort":
            choice=rest.strip().lower()
            if not choice:return "/effort "
            self.set_effort(choice)
        elif name=="/limit":
            key=rest.strip().lower()
            if key in ("auto","reset","default"):
                self.limit_override=None
            elif key not in ("","status"):
                value=_design["parse_reply_tokens"](key)
                if not value:raise ValueError("Use /limit 16K, another positive token count, or /limit auto.")
                self.limit_override=value
            selected=self.preset_limit()
            label="Chat" if self.limit_override else "Preset" if selected else "Model default"
            limit=self.limit_override or selected or 8192
            suffix=(" · Thinking budget paused while it exceeds the limit" if self.budget and self.budget>=limit
                    else " · /limit auto follows the preset" if self.limit_override and selected
                    else " · /limit auto restores 8,192" if self.limit_override else " · /limit 16K to change")
            self.notify(f"{label} · {limit:,} tokens per call"+suffix,8)
        elif name=="/budget":
            if rest=="auto":
                self.budget=None
            elif rest.isascii() and rest.isdigit() and 0<int(rest)<self.limit:
                self.budget=int(rest)
            else:raise ValueError(f"Use /budget auto or 1 through {self.limit-1} thinking tokens.")
            self.notify("Next turn   ·   thinking budget "+(f"{self.budget:,}" if self.budget else "auto")+
                        ("   ·   /effort off disables thinking" if self.effort=="off" else ""))
        elif self.turn and name in ("/new","/retry"):
            self.notify("Wait for the current turn or stop it with Ctrl+C.")
        elif name=="/new":
            self.controls.cycles.clear()
            self.new()
            self.notify("New conversation." + (" /queue edit to review unsent drafts." if self.held_drafts else ""))
        elif name=="/retry":
            if self.retry_at is None:raise ValueError("Send a message first.")
            if rest and rest.lower()!="fresh":
                raise ValueError("Use /retry or /retry fresh.")
            self.begin(self.active_prompt,retry=True,fresh=bool(rest))
        else:
            self.notify("Unknown command. Type /help for commands.")

    def set_effort(self,choice):
        if choice in ("persistent","autonomous+"):
            self.persistent_effort=True
            self.effort="xhigh"
            if not getattr(self,"persistent",False):
                try:
                    self.persistent=PersistentStore(session=self.book.id)
                    self._owned_persistent=True
                    self.remember_turns()
                except OSError as exc:self.persistent=False;self._persistent_error=str(exc)
            self._save_effort("persistent")
            self.notify("Reasoning set to persistent (autonomous+ · xhigh + durable context) for the next turn.")
            return
        if choice not in EFFORTS:
            raise ValueError("Choose /effort off, low, medium, high, xhigh or persistent.")
        self.persistent_effort=False
        self.effort=choice
        self._save_effort(choice)
        if (getattr(self,"_owned_persistent",False) and getattr(self,"persistent",False)
                and not getattr(self.args,"persistent",False)
                and not (not self.args.ephemeral and self.preference("persistent",False))):
            try:self.persistent.close()
            except Exception:pass
            self.persistent=False
            self._owned_persistent=False
        self.notify(f"Reasoning set to {choice} for the next turn.")

    def remember_turns(self):
        """A durable store that starts in the middle of a chat gets its earlier turns."""
        rows=self.book.messages
        if rows and not self.persistent.turns():
            for idx in range(0,len(rows)-1,2):
                self.persistent.record_turn(rows[idx]["content"],rows[idx+1]["content"],book=self.book.id)

    def _save_effort(self, value):
        if not getattr(self.book, "root", None):
            return
        try:
            path = self.book.root / (self.book.id + ".effort")
            with tempfile.NamedTemporaryFile(dir=self.book.root, delete=False, mode="w") as f:
                f.write(value + "\n")
            os.replace(f.name, path)
        except OSError:
            pass

    def compact_conversation(self, focus=""):
        if self.turn:
            raise ValueError("Wait for the current turn or use /stop before /compact.")
        if self.provider:
            cmd = "//compact" + (" " + focus.strip() if focus.strip() else "")
            self.begin(cmd)
            self.notify("Requested CLI compaction.")
            return
        msgs = list(self.book.messages)
        if len(msgs) < 4:
            self.notify("Conversation is already compact.")
            return
        before_tokens = _estimate_tokens(msgs)
        keep_pairs = 2 if len(msgs) >= 6 else 1
        keep_count = keep_pairs * 2
        older = msgs[:-keep_count]
        recent = msgs[-keep_count:]
        lines = []
        for idx in range(0, len(older) - 1, 2):
            u = " ".join(older[idx]["content"].split())
            a = " ".join(older[idx + 1]["content"].split())
            u_short = (u[:220] + "…") if len(u) > 220 else u
            a_short = (a[:280] + "…") if len(a) > 280 else a
            lines.append(f"- User: {u_short}\n  Assistant: {a_short}")
        focus_note = f" Focus: {focus.strip()}." if focus.strip() else ""
        summary_user = f"[Compacted {len(older) // 2} earlier turn(s).{focus_note}]"
        summary_asst = "Summary of earlier turns:\n" + "\n".join(lines[-24:])
        compacted = [dict(role="user", content=summary_user), dict(role="assistant", content=summary_asst), *recent]
        try:
            self.book.replace_messages(compacted)
        except OSError as exc:
            raise ValueError(f"Could not save compacted conversation: {exc}") from None
        after_tokens = _estimate_tokens(compacted)
        self.metrics["prompt_tokens"] = after_tokens
        self.retry_at = None
        self.retry_tools = None
        self.controls.fire_hook_event(self, "compact", f"{before_tokens}->{after_tokens}")
        self.add("Compact", f"Compacted {len(older) // 2} earlier turn(s) (kept {keep_pairs} recent).\n"
                            f"Estimated context: ~{before_tokens:,} → ~{after_tokens:,} tokens.")
        self.notify(f"Compacted ~{before_tokens:,} → ~{after_tokens:,} tokens.", 5)


    def show_help(self,topics,query):
        if query:
            word=query.lower().lstrip("/")
            entries=(*topics,*self.controls.help)
            selected=[(title,body) for title,body in entries
                      if word=="all" or word in title.lower() or "/"+word in body.lower()]
            if not selected:self.notify("No matching help. Type / to browse commands.")
            for title,body in selected:self.add(title,body)
            return
        chat_items = [
            ("/settings", "Show model, limits and active controls"),
            ("/theme", "Switch dark, light, Tokyo Night or auto"),
            ("/queue", "Inspect queued prompts & held drafts"),
            ("/retry", "Retry last prompt (/retry fresh resets)"),
            ("/clear", "Clear screen and start a fresh chat"),
            ("/stop", "Interrupt current turn (/exit closes)"),
        ]
        if self.chat_only:
            tools_items = [("chat only", "This model did not pass the tool check")]
        else:
            tools_items = [
                ("/tools on", "Everyday files, code & Computer Cards"),
                ("/tools minimal", "Core 8 file and web essentials"),
                ("/tools full", "Complete shared workspace catalog"),
                ("/tools off", "Disconnect optional tool connectors"),
                ("/tools list", "Search and inspect active tools"),
            ]
        if self.provider:
            model_title = "CLI & Model"
            model_items = [
                ("/model", "Switch agent/model mid-chat (Alt+M)"),
                ("/effort", "Set reasoning effort for this CLI (Alt+↑↓)"),
                ("/use", "Switch installed CLI with handoff"),
                ("/account", "Switch single-login team account"),
                ("/native", "Pass literal /command to CLI (//cmd)"),
            ]
        elif self.rental_settings or self.rental:
            model_title = "Rental & Replies"
            model_items = [
                ("/model", "Switch agent/model mid-chat (Alt+M)"),
                ("/preset", "Inspect or switch GPU rental preset"),
                ("/limit auto", "Follow preset reply token budget"),
                ("/timeout auto", "Follow preset turn timer"),
                ("/thinking", "Show or hide reasoning summaries"),
                ("/rentals", "ToolsEnabled GPU Rentals (Vendors: Nebius, Vast.ai Secure Cloud)"),
                ("/nebius", "Live Nebius GPU On-Demand & Spot rates"),
                ("/vast", "Live Vast.ai Secure Cloud GPU rates"),
            ]
        else:
            model_title = "Model & Replies"
            model_items = [
                ("/limit", "Set reply token budget per call"),
                ("/timeout", "Set turn timer (0 disables timer)"),
                ("/thinking", "Show or hide live thinking trace"),
                ("/budget", "Set thinking token budget"),
                ("/depth", "Set local model passes"),
            ]
            if not self.direct:
                model_items.insert(0, ("/jlens", "Live Jacobian activation lens & steering"))
            if self.window:
                model_items.insert(0, ("/preset", "Change the settings of this GPU"))
            model_items.insert(0, ("/model", "Switch agent/model mid-chat (Alt+M)"))
        auto_items = [
            ("/goal", "Set persistent multi-turn objective"),
            ("/loop", "Repeat a prompt on a schedule"),
            ("/scheduler", "Let chat choose its next check"),
            ("/hillclimb", "Iterate toward a target metric"),
            ("/monitor", "Watch a live target continuously"),
            ("/hooks", "Manage lifecycle automation hooks"),
            ("/workflows", "Save and run multi-step prompt chains"),
        ]
        work_items = [
            ("/files", "Browse workspace with file-type badges"),
            ("/project", "Show or change working folder"),
            ("/agents.md", "View or edit project instructions"),
            ("/attach", "Stage image (/mention inserts path)"),
            ("/copy", "Copy latest reply (/rewind branches)"),
            ("/task · /ask", "Save tasks, requests and questions"),
        ]
        f2_desc = "Open CLI settings" if (self.provider or self.rental) else "Open live J-Lens inspector"
        keys_items = [
            ("Ctrl+P", "Command palette search"),
            ("Ctrl+O", "Expand or collapse /trace activity"),
            ("Alt+Q", "Toggle Enter-while-busy steer/queue"),
            ("F2", f2_desc),
            ("PgUp / End", "Scroll transcript / jump to live"),
            ("/help <topic>", "Deep guide (/help all for full manual)"),
        ]
        groups = [
            ("CHAT", "Chat & Session", chat_items),
            ("TOOLS", "Tools & Access", tools_items),
            ("MODEL", model_title, model_items),
            ("AUTO", "Continue & Automation", auto_items),
            ("WORK", "Workspace & Records", work_items),
            ("SYS", "Keys & Shortcuts", keys_items),
        ]
        serialized = []
        for cat, title, items in groups:
            serialized.append(f"[{cat}] {title}")
            for k, d in items:
                serialized.append(f"  {k} — {d}")
        self.add("Help", "\n".join(serialized))

    def scroll_chat(self,delta):
        if delta>0 and not self.scroll:
            self.scroll_history=self.visible_history()
        self.scroll=max(0,self.scroll+delta)
        if not self.scroll:self.follow()

    def pointer(self,key):
        if self.pasting:return
        try:
            _,button,x,y=key.split(",")
            button,x,y=int(button),int(x),int(y)
        except (ValueError,TypeError):
            return
        button=button & ~28 if button & 64 else button
        delta={64:-1,65:1}.get(button,0)
        if self.models.window:return self.models.pointer(button,x,y)
        if self.search is not None:
            hits=self.matches()
            if delta:
                self.command_row=max(0,min(len(hits)-1,self.command_row+delta))
            elif button==0 and 3<=y<getattr(self,"geometry",(80,24))[1]:
                index=getattr(self,"search_top",0)+y-3
                if index<len(hits):
                    self.command_row=index
                    self.search_key("TAB")
            return
        if self.focus:
            if getattr(self,"too_small",False):return
            if getattr(self,"last_view",None) is not self.focus.view:
                self.draw(*getattr(self,"geometry",(80,24)))
            if y>self.focus_top:
                self.focus.key(f"MOUSE,{button},{x},{y-self.focus_top}")
                if self.focus.closed:self.focus=None
                return
        elif self.menu_mouse and self.menu_items():
            if delta and y>=min(self.menu_mouse)-1:
                self.menu_index=max(0,min(len(self.menu_items())-1,self.menu_index+delta))
                return
            if button==0:
                self.menu_key(key)
                return
        if delta:
            if self._selection:
                self._selection=None
                self.redraw=True
            self.scroll_chat(-delta*min(3,self.scroll_step))
            return
        if button==32 and self._selection and self._selection.get("dragging"):
            self._selection["end"]=(x,y)
            self.redraw=True
            return
        if button==0:
            self._selection={"anchor":(x,y),"end":(x,y),"dragging":True}
            self.redraw=True

    def pointer_up(self,key):
        if self.pasting or not self._selection:return
        try:
            _,button,x,y=key.split(",")
            button,x,y=int(button),int(x),int(y)
        except (ValueError,TypeError):
            self._selection=None
            return
        if not self._selection.get("dragging"):return
        self._selection["end"]=(x,y)
        self._selection["dragging"]=False
        text=_extract_selection(self._screen_rows,self._selection)
        if text:
            _clipboard_copy(text)
            self.notify(f"Copied selection ({len(text)} chars)",3)
        else:
            self._selection=None
        self.redraw=True

    def key(self,key):
        if self._selection and not key.startswith(("MOUSE,","MOUSE_UP,")):
            self._selection=None
            self.redraw=True
        if self.pick_prefix and (self.text!=self.pick_prefix or
                key in ("ESC","CTRL_C","BACKSPACE","CTRL_U","DELETE","LEFT","RIGHT","HOME","TAB","ENTER","\x10")):
            if key=="\x10" and self.text==self.pick_prefix:
                self.text,self.cursor=self.saved_draft or ("",0)
                self.saved_draft=None
            self.pick_prefix=""
        if key=="EOF":
            self.closed=True
            return
        if key=="PASTE":
            self.pasting=True
            return
        if key=="PASTE_END":
            self.pasting=False
            return
        if self.gpu_error and key in ("F2","\x07","ALT_J","ALT_E","ALT_V","\x10","ALT_UP","ALT_DOWN"):return
        if key.startswith("MOUSE_UP,"):
            self.pointer_up(key)
            return
        if key.startswith("MOUSE,"):
            self.pointer(key)
            return
        if key=="CTRL_V" and not self.pasting:
            clip=_clipboard_read()
            if not clip:
                self.notify("Clipboard is empty.",3)
                return
            if self.models.window:self.models.paste(clip)
            elif self.focus and self.focus.view.kind in ("field","search"):
                for ch in clip:
                    ch=" " if ch in ("\n","\t") else ch
                    if input_char(ch):self.focus.key(ch)
            elif not self.focus and self.search is None:
                prev=self.pasting
                self.pasting=True
                try:self.insert(clip)
                finally:self.pasting=prev
            return
        if self.models.window:
            self.models.key(key)
            return
        if key=="ALT_M":
            self.models.toggle()
            return
        if self.search is not None:
            self.search_key(key)
            return
        if self.pasting:
            text="\n" if key=="ENTER" else " " if key=="TAB" else key if input_char(key) else ""
            if self.focus and self.focus.view.kind in ("field","search"):
                if text:self.focus.key(" " if text=="\n" else text)
            elif not self.focus:
                self.insert(text)
            return
        if key in ("F2","\x07","ALT_J"):
            if self.focus:
                self.focus=None
                self.tier=0 if key=="ALT_J" else 1
            elif key=="ALT_J" and self.tier==0:self.tier=1
            else:self.inspector()
            return
        if key=="ALT_E":self.inspector(key="e");return
        if key=="ALT_V":self.inspector("tests");return
        if key=="ALT_Q":self.toggle_busy_mode();return
        if key in ("ALT_UP","ALT_DOWN"):
            try:self.models.step_effort(1 if key=="ALT_UP" else -1)
            except (ValueError,OSError) as exc:self.notify(str(exc))
            return
        if self.focus:
            if key=="CTRL_C":self.focus=None
            else:
                if getattr(self,"too_small",False) and key not in ("ESC","q","Q"):return
                if getattr(self,"last_view",None) is not self.focus.view:
                    self.draw(*getattr(self,"geometry",(80,24)))
                self.focus.key(key)
                if self.focus.closed:self.focus=None
            return
        if key=="\x0f":
            self.toggle_trace("")
            return
        if self.menu_key(key):return
        if key=="\x10":
            self.search=self.text[1:] if self.text.startswith("/") else ""
            self.command_row=0
        elif key=="CTRL_C":
            if self.controls.job:self.controls.job.cancel()
            elif not self.turn and self.models.cancel():pass
            elif self.rebind_editor:self.rebind_editor.cancel()
            elif self.editor:self.editor.cancel()
            elif self.saved_draft is not None:
                self.text,self.cursor=self.saved_draft
                self.saved_draft=None
            elif self.text:self.text="";self.cursor=0
            elif self.turn:self.cancel()
            else:self.closed=True
        elif key=="\x04" and not self.text:self.closed=True
        elif key=="ESC":
            if getattr(self,"voice",None) and self.voice.phase=="speaking":
                self.voice.cancel_speech()
            if self._inline_queue_idx is not None:
                self.text,self.cursor=self._inline_queue_draft or ("",0)
                self._inline_queue_idx=None
                self._inline_queue_draft=None
                self.notify("Cancelled queue edit.",3)
                return
            if self.editing_queue is not None:
                is_held,idx_saved,orig_text=self.editing_queue
                bucket=self.held_drafts if is_held else self.waiting
                bucket.insert(min(idx_saved,len(bucket)),orig_text)
                self.editing_queue=None
                self.text,self.cursor=self.saved_draft or ("",0)
                self.saved_draft=None
                self.notify("Restored queued draft.",3)
                return
            self.text,self.cursor=self.saved_draft or ("",0)
            self.saved_draft=None
            self.follow()
            self.status=""
        elif key=="ENTER":
            if self._inline_queue_idx is not None:
                idx_q=self._inline_queue_idx
                updated=self.text.strip()
                if 0<=idx_q<len(self.waiting):
                    if updated:
                        self.waiting[idx_q]=updated
                        self.notify(f"Updated queued message #{idx_q+1}.",3)
                    else:
                        self.waiting.pop(idx_q)
                        self.notify(f"Removed queued message #{idx_q+1}.",3)
                self.text,self.cursor=self._inline_queue_draft or ("",0)
                self._inline_queue_idx=None
                self._inline_queue_draft=None
                return
            self.editing_queue=None
            line=self.text
            previous=self.controls.actions.picks.get("menu")
            try:draft=self.command(line)
            except (ValueError,OSError) as exc:
                self.notify(str(exc))
                return
            self.text=str(draft) if isinstance(draft,str) else ""
            self.cursor=getattr(draft,"cursor",len(self.text))
            menu=self.controls.actions.picks.get("menu")
            if menu and menu is not previous and not self.text and self.menu_fits():
                self.text=next(iter(menu)).partition(" ")[0]+" #"
                self.pick_prefix=self.text
                self.cursor=len(self.text)
                self.menu_query=None
                self.menu_index=0
            if self.saved_draft is not None and not self.text:
                self.text,self.cursor=self.saved_draft
                self.saved_draft=None
            # Up saves the current draft when history browsing starts. A
            # completed command must not resurrect a draft later discarded.
            self.history_draft=""
            self.menu_hidden=None
        elif key=="TAB":
            if self.text.startswith("/") and not self.menu_fits():return
            hits=[cmd for cmd in self.commands if cmd.lower().startswith(self.text.lower())]
            if hits:
                self.text=hits[0];self.cursor=len(self.text)
        elif key in ("UP","DOWN"):
            if self._inline_queue_idx is not None:
                if not self.waiting:
                    self.text,self.cursor=self._inline_queue_draft or ("",0)
                    self._inline_queue_idx=None
                    self._inline_queue_draft=None
                elif key=="UP":
                    self._inline_queue_idx=max(0,self._inline_queue_idx-1)
                    self.text=self.waiting[self._inline_queue_idx]
                    self.cursor=len(self.text)
                else:
                    if self._inline_queue_idx+1<len(self.waiting):
                        self._inline_queue_idx+=1
                        self.text=self.waiting[self._inline_queue_idx]
                        self.cursor=len(self.text)
                    else:
                        self.text,self.cursor=self._inline_queue_draft or ("",0)
                        self._inline_queue_idx=None
                        self._inline_queue_draft=None
                return
            if key=="UP" and self.turn and self.waiting and not self.text:
                self._inline_queue_draft=(self.text,self.cursor)
                self._inline_queue_idx=len(self.waiting)-1
                self.text=self.waiting[self._inline_queue_idx]
                self.cursor=len(self.text)
                return
            if self.history_index==len(self.history):
                self.history_draft=self.text
            self.history_index=max(0,min(len(self.history),self.history_index+(-1 if key=="UP" else 1)))
            self.text=self.history[self.history_index] if self.history_index<len(self.history) else self.history_draft
            self.cursor=len(self.text)
        elif key in ("PAGEUP","PAGEDOWN"):
            self.scroll_chat(self.scroll_step if key=="PAGEUP" else -self.scroll_step)
        elif key=="END" and self.scroll and not self.text:self.follow()
        elif key=="BACKSPACE" and self.cursor:
            before=cursor_step(self.text,self.cursor,-1)
            self.text=self.text[:before]+self.text[self.cursor:]
            self.cursor=before
        elif key=="DELETE":
            self.text=self.text[:self.cursor]+self.text[cursor_step(self.text,self.cursor,1):]
        elif key in ("HOME","\x01"):self.cursor=0
        elif key in ("END","\x05"):self.cursor=len(self.text)
        elif key=="LEFT":self.cursor=cursor_step(self.text,self.cursor,-1)
        elif key=="RIGHT":self.cursor=cursor_step(self.text,self.cursor,1)
        elif key=="CTRL_U":self.text=self.text[self.cursor:];self.cursor=0
        elif key=="\x17":
            n=self.text[:self.cursor].rstrip().rfind(" ")+1
            self.text=self.text[:n]+self.text[self.cursor:];self.cursor=n
        elif input_char(key):
            self.insert(key)

    def insert(self,text):
        if self.pick_prefix and self.text==self.pick_prefix:
            # The selection prefix is a convenience, never part of a
            # subsequent command, message or bracketed paste.
            self.pick_prefix=""
            if text.startswith("#"):
                text=text[1:]
            elif self.pasting or not text[:1].isascii() or not text[:1].isdigit():
                self.text,self.cursor=("",0)
                if self.saved_draft and not text.startswith("/"):
                    self.text,self.cursor=self.saved_draft
                    self.saved_draft=None
        if not self.text and text=="/":self.status=""
        self.text=self.text[:self.cursor]+text+self.text[self.cursor:]
        self.cursor+=len(text)

    def menu_fits(self):
        width,height=getattr(self,"geometry",(80,24))
        return width>=10 and height>=4

    def menu_items(self):
        if self.text!=self.menu_query:
            self.menu_query=self.text
            self.menu_index=0
            self.menu_hidden=None
        if (self.pasting or self.menu_hidden==self.text or not self.text.startswith("/")
                or "\n" in self.text or self.search is not None or self.focus or self.models.window
                or not self.menu_fits()):
            return []
        needle=self.text.lower()
        if needle in ("/files #","/resume #"):
            prefix=needle[:-1]
            return [entry for entry in self.controls.actions.picks.get("menu",{}) if entry.startswith(prefix)]
        name,_,prefix=needle.partition(" ")
        if self.provider and (name=="/effort" or name=="/model" and " " in needle):
            return self.model_choices(name,prefix.strip())
        if name=="/effort" and not self.rental:
            levels=(*EFFORTS,"persistent")
            if prefix in levels:return []
            return ["/effort "+v for v in levels if v.startswith(prefix)]
        if self.provider and (needle.startswith("/account ") or needle.startswith("/accounts ")):
            cmd_prefix="/accounts " if needle.startswith("/accounts ") else "/account "
            keys = (["auto"] if has_telogins(self.provider) else []) + list(logins(self.provider))
            typed = self.text[len(cmd_prefix):]
            if typed in keys:
                return []
            return [cmd_prefix+key for key in keys if key.lower().startswith(typed.lower())]
        if needle.startswith(("/toolsengine ","/toolsenege ")):
            cmd_prefix="/toolsenege " if needle.startswith("/toolsenege ") else "/toolsengine "
            sub_prefix=needle[len(cmd_prefix):]
            import tesolo_toolbuilder as tb
            cands=["status","list","default","set-default ",*tb.BUILTINS,*(item["name"] for item in tb.list_toolsets(workspace=self.tool_root))]
            seen=list(dict.fromkeys(cands))
            if sub_prefix.startswith("set-default "):
                name_pref=sub_prefix[len("set-default "):]
                targets=[*tb.BUILTINS,*(item["name"] for item in tb.list_toolsets(workspace=self.tool_root))]
                return [cmd_prefix+"set-default "+t for t in targets if t.startswith(name_pref) and t!=name_pref]
            return [cmd_prefix+c for c in seen if c.startswith(sub_prefix) and c.strip()!=sub_prefix.strip()]
        if needle.startswith("/tools list ") and self.tool_catalog is not None:
            if self.tool_results is None or self.tool_results[0]!=needle:
                self.tool_results=needle,["/tools list "+name for name in self.tool_catalog.search(needle[12:])]
            return self.tool_results[1]
        if " " in needle:
            return [s for s in self.commands if s.lower().startswith(needle) and s.strip().lower()!=needle.rstrip()]
        # Keep a single row per command at the top level. Options appear
        # after a space instead of burying chat controls below long submenus.
        names={}
        for cmd in self.commands:
            base=cmd.split(" ",1)[0]
            if base.lower().startswith(needle):
                names.setdefault(base,base if base in self.commands else base+" ")
        order=(*COMMAND_INFO,*self.controls.descriptions)
        return [names.pop(n) for n in order if n in names]+list(names.values())

    def menu_key(self,key):
        hits=self.menu_items()
        if not hits:return False
        browsing=hits[0].startswith("/tools list ")
        picking=hits[0] in self.controls.actions.picks.get("menu",{})
        i=self.menu_index%len(hits)
        if key=="ESC" or (picking and key=="CTRL_C"):
            self.menu_hidden=self.text
            self.status=""
            if self.text=="/" or browsing or picking:
                self.text,self.cursor=self.saved_draft or ("",0)
                self.saved_draft=None
            return True
        if key.startswith("MOUSE,"):
            _,button,_,row=key.split(",")
            if button in ("64","65"):
                key="UP" if button=="64" else "DOWN"
            elif button=="0" and self.menu_mouse.get(int(row)) in hits:
                i=hits.index(self.menu_mouse[int(row)])
                key="TAB"
            else:return True
        if key in ("UP","DOWN","PAGEUP","PAGEDOWN","SHIFT_TAB"):
            delta=1 if key in ("UP","DOWN","SHIFT_TAB") else max(1,len(self.menu_mouse))
            self.menu_index=(i+(delta if key in ("DOWN","PAGEDOWN") else -delta))%len(hits)
            return True
        if key not in ("ENTER","TAB"):return False
        choosing=hits[i] in getattr(self,"model_descriptions",{}) or (
            not self.provider and self.text.lower().partition(" ")[0]=="/effort")
        if choosing and key=="ENTER" and " " not in self.text and not i:
            self.text=hits[i].split()[0]+" "
            self.cursor=len(self.text)
            return True
        if (browsing or picking or choosing) and key=="ENTER":
            # Dispatch only the selected internal command. File names, chat
            # labels and tool descriptions never become command arguments.
            self.text=hits[i]
            self.cursor=len(self.text)
            return False
        if key=="ENTER" and hits[i].strip()==self.text.strip():
            return False
        self.text=hits[i]
        self.cursor=len(self.text)
        self.menu_index=0
        self.menu_query=None
        self.status=""
        return True

    @staticmethod
    def option_text(text,width):
        """Keep distinguishing arguments visible when options share a long command."""
        if cell_len(text)<=width:return text
        command,space,option=text.partition(" ")
        if space:
            room=width-cell_len(option)-1
            if room>=2:return fit(command,room)+" "+option
            return tail_cells(option,width)
        return fit(text,width) if text.startswith("/") else tail_cells(text,width)

    def menu_rows(self,w,h,hits):
        browsing=hits[0].startswith("/tools list ")
        choices=self.controls.actions.picks.get("menu",{})
        picking=hits[0] in choices
        def item(cmd):
            if picking:return choices[cmd][0]
            return cmd[12:] if browsing else cmd.rstrip()
        def describe(cmd):
            if picking:return choices[cmd][1]
            if browsing:
                return " ".join(self.tool_catalog.rows[item(cmd)]["description"].split())
            if self.provider and cmd in self.model_descriptions:return self.model_descriptions[cmd]
            return self.controls.descriptions.get(cmd.strip()) or command_help(cmd)
        cursor=self.menu_index%len(hits)
        narrow=w<29 or h<9
        count=min(len(hits),max(1,min(9,h-4 if narrow else h-7 if h<15 else h//2-2)))
        # Keep the selected spelling visible, including the tail of options
        # sharing a long prefix. Every wrapped row selects the same command.
        width=max(1,w-4)
        selected=item(hits[cursor])
        chunks=chop_cells(selected,width)
        available=max(1,h-(3 if narrow else 5)-int(h>=8))
        extra=min(len(chunks)-1,available-1)
        count=min(count,available-extra)
        start=max(0,min(cursor-count//2,len(hits)-count))
        page=hits[start:start+count]
        label=max(10,max(cell_len(item(cmd)) for cmd in page)+1)
        position=f"{cursor+1}/{len(hits)}"
        title=(first_fit(w-2,"Tools  ·  "+self.tool_mode+"   "+position,"Tools "+position,position)
               if browsing else first_fit(w-2,"Commands   "+position,"Commands "+position,position))
        if self.provider and hits[0] in self.model_descriptions:
            section="Models" if hits[0].startswith("/model ") else "Effort"
            title=first_fit(w-2,section+" · "+self.agent.label+" / ◆ "+self.agent.account+"   "+position,
                            section+" · "+self.agent.label+" / "+self.agent.account+"   "+position,
                            section+" "+position,position)
        if picking:
            section="Files" if hits[0].startswith("/files ") else "Saved chats"
            title=first_fit(w-2,section+"   "+position,section+" "+position,position)
        t_spans = []
        p_idx = title.rfind(position)
        if p_idx >= 0:
            t_spans.append((p_idx, p_idx + len(position), "teal"))
        if "◆" in title:
            d_idx = title.find("◆")
            t_spans.append((d_idx, d_idx + 1, "bold:good"))
        rows=[surface(title,"title",w,spans=tuple(t_spans),rail="blue")]
        short=w<label+26 or extra>0
        show_chips = (not short) and (not browsing) and (not picking) and (w >= label + 38) and not (self.provider and hits[0] in self.model_descriptions)
        explain=short and h>=8
        first=h-count-extra-int(explain)-1
        self.menu_mouse={}
        typed_q = self.text[12:].strip() if browsing else self.text.strip().lstrip("/")
        sb = _design["scrollbar_marks"](count, len(hits), start, count) if (len(hits) > count and w >= 34 and extra == 0) else None
        for offset,cmd in enumerate(page):
            current=offset+start==cursor
            if current and extra:
                parts=chunks[:extra]+[tail_cells("".join(chunks[extra:]),width)]
            else:
                parts=[fit(item(cmd),width) if picking else self.option_text(item(cmd),width)]
            for part,piece in enumerate(parts):
                left=("› " if current and not part else "  ")+piece
                r_spans = []
                if current and not part:
                    r_spans.append((0, 1, "bold:teal"))
                elif piece.startswith("/"):
                    r_spans.append((2, 2 + len(piece), "bold:blue"))
                if typed_q and not part:
                    for ma, mb in _design["highlight_match_spans"](piece, typed_q):
                        if ma == 1 and piece.startswith("/"):
                            ma = 0
                        r_spans.append((2 + ma, 2 + mb, "match"))
                if short:
                    line = left
                else:
                    left_pad = padded(fit(left, label + 2), label + 2)
                    desc = describe(cmd)
                    if show_chips and not part:
                        cat = _command_category(cmd)
                        chip = f" {cat:<5} "
                        c_off = len(left_pad) + 1
                        d_off = c_off + len(chip) + 2
                        line = left_pad + " " + chip + "  " + desc
                        r_spans.append((c_off, c_off + len(chip), "chip:" + cat))
                    else:
                        d_off = len(left_pad) + 1
                        line = left_pad + " " + desc
                    # Semantic polish for effort/theme/model/tools descriptions
                    if self.provider and cmd in self.model_descriptions:
                        for badge_k, b_sp in (("Selected", "pill:good"), ("Default", "pill:blue")):
                            bi = desc.find(badge_k)
                            if bi >= 0:
                                r_spans.append((d_off + bi, d_off + bi + len(badge_k), b_sp))
                    elif cmd.startswith("/effort ") and cmd[8:].strip():
                        lvl = cmd[8:].strip()
                        lvl_tone = {"off": "dim", "low": "teal", "medium": "blue", "high": "purple", "xhigh": "pink", "persistent": "pill:good"}.get(lvl, "blue")
                        r_spans.append((2 + len("/effort "), 2 + len(piece), lvl_tone))
                        r_spans.append((d_off, len(line), "dim" if not current else "ink"))
                    elif cmd.startswith("/theme ") and cmd[7:].strip():
                        tm = cmd[7:].strip()
                        tm_tone = {"light": "warn", "dark": "blue", "tokyo night": "purple", "auto": "teal"}.get(tm, "blue")
                        r_spans.append((2 + len("/theme "), 2 + len(piece), tm_tone))
                        r_spans.append((d_off, len(line), "dim" if not current else "ink"))
                    elif cmd.startswith("/tools ") and not browsing and cmd[7:].strip():
                        tm = cmd[7:].strip()
                        if tm == self.tool_mode:
                            r_spans.append((2 + len("/tools "), 2 + len(piece), "pill:good"))
                        r_spans.append((d_off, len(line), "dim" if not current else "ink"))
                    else:
                        r_spans.append((d_off, len(line), "dim" if not current else "ink"))
                self.menu_mouse[first+len(rows)-1]=cmd
                row = surface(line,"focus" if current else "text",w,spans=tuple(r_spans),rail="blue" if current else None)
                if sb and not part:
                    sb_ch, sb_th = sb[offset]
                    row = _with_scrollbar(row, w, sb_ch, sb_th)
                rows.append(row)
        if explain:
            rows.append(surface(describe(hits[cursor]),"accent",w,rail="teal"))
        return rows

    def matches(self):
        words=self.search.lower().lstrip("/").split()
        return [cmd for cmd in self.commands if all(word in cmd.lower() for word in words)]

    def search_key(self,key):
        hits=self.matches()
        if not self.pasting and key in ("ESC","\x10","CTRL_C"):
            self.search=None
        elif not self.pasting and key in ("ENTER","TAB"):
            if hits and self.menu_fits():
                if self.text and (not self.text.startswith("/") or self.native_draft(self.text)) and self.saved_draft is None:
                    self.saved_draft=(self.text,self.cursor)
                self.text=hits[self.command_row]
                self.cursor=len(self.text)
                self.menu_query=self.menu_hidden=self.text
                self.search=None
                self.status=""
        elif not self.pasting and key in ("UP","DOWN","PAGEUP","PAGEDOWN","HOME","END"):
            step=max(1,getattr(self,"geometry",(80,24))[1]-4)
            if key in ("UP","DOWN"):
                self.command_row=(self.command_row+(-1 if key=="UP" else 1))%max(1,len(hits))
            else:
                target={"HOME":0,"END":len(hits)-1,"PAGEUP":self.command_row-step,"PAGEDOWN":self.command_row+step}
                self.command_row=max(0,min(len(hits)-1,target[key]))
        else:
            if key=="BACKSPACE":self.search=self.search[:cursor_step(self.search,len(self.search),-1)]
            elif key=="CTRL_U":self.search=""
            elif input_char(key):self.search+=key
            else:return
            self.command_row=0

    def command_rows(self,w,h):
        if not self.menu_fits():
            return ([surface(tail_cells(self.search,w-3)+"▏","focus",w),
                     surface("Enlarge to select","warn",w)]+[Row("","space")]*h)[:h]
        hits=self.matches()
        count=max(1,h-3)
        start=max(0,min(len(hits)-count,self.command_row-count//2))
        self.search_top=start
        position=f"{self.command_row+1}/{len(hits)}" if hits else "0 results"
        label="⌕ Find  " if w>=20 else "Find  " if w>=18 else ""
        title=first_fit(w-2,"◈ Commands    "+position,"Commands    "+position,"Commands "+position,"Find "+position,position)
        t_sp = []
        if title.startswith("◈"):
            t_sp.append((0, 1, "bold:teal"))
        p_idx = title.rfind(position)
        if p_idx >= 0:
            t_sp.append((p_idx, p_idx + len(position), "teal"))
        f_txt = label + tail_cells(self.search, w - 3 - cell_len(label)) + "▏"
        f_sp = []
        if label:
            f_sp.append((0, len(label.rstrip()), "bold:teal"))
        f_sp.append((len(f_txt) - 1, len(f_txt), "bold:blue"))
        rows=[surface(title,"title",w,spans=tuple(t_sp),rail="blue"),
              surface(f_txt,"focus",w,spans=tuple(f_sp),rail="teal")]
        if not hits:rows.append(surface("No match. Ctrl+U clears search.","muted",w,spans=keycap_spans("No match. Ctrl+U clears search.")))
        sb = _design["scrollbar_marks"](count, len(hits), start, count) if (len(hits) > count and w >= 34) else None
        q_str = self.search.strip().lstrip("/")
        cmd_col = min(28, max(14, w // 3)) if w >= 58 else 0
        for row_i, (number, cmd) in enumerate(enumerate(hits[start:start+count], start)):
            selected=number==self.command_row
            hint=" …" if cmd.endswith(" ") else ""
            raw_cmd = cmd.rstrip()
            if cmd_col:
                text = self.option_text(raw_cmd, cmd_col - len(hint))
                cat = _command_category(cmd)
                chip = f" {cat:<5} "
                desc = self.controls.descriptions.get(raw_cmd) or command_help(cmd)
                left_s = ("› " if selected else "  ") + text + hint
                left_pad = padded(fit(left_s, cmd_col + 2), cmd_col + 2)
                c_off = len(left_pad) + 1
                d_off = c_off + len(chip) + 2
                full = left_pad + " " + chip + "  " + desc
                r_sp = []
                if selected:
                    r_sp.append((0, 1, "bold:teal"))
                if q_str:
                    for ma, mb in _design["highlight_match_spans"](text, q_str):
                        if ma == 1 and text.startswith("/"):
                            ma = 0
                        r_sp.append((2 + ma, 2 + mb, "match"))
                r_sp.append((c_off, c_off + len(chip), "chip:" + cat))
                r_sp.append((d_off, len(full), "ink" if selected else "dim"))
                row = surface(full, "focus" if selected else "text", w, spans=tuple(r_sp), rail="blue" if selected else None)
            else:
                text=self.option_text(raw_cmd,w-4-len(hint))
                r_sp = []
                if selected:
                    r_sp.append((0, 1, "bold:teal"))
                if q_str:
                    for ma, mb in _design["highlight_match_spans"](text, q_str):
                        if ma == 1 and text.startswith("/"):
                            ma = 0
                        r_sp.append((2 + ma, 2 + mb, "match"))
                row = surface(("› " if selected else "  ")+text+hint,
                              "accent" if selected else "text",w,spans=tuple(r_sp),rail="blue" if selected else None)
            if sb:
                sb_ch, sb_th = sb[row_i]
                row = _with_scrollbar(row, w, sb_ch, sb_th)
            rows.append(row)
        rows+=[Row("","space")]*max(0,h-1-len(rows))
        footer=first_fit(w-2,"↑↓ Select    Enter Insert    Esc Back","Enter Insert   Esc Back","Esc")
        return (rows+[surface(footer,"muted",w,spans=keycap_spans(footer))])[:h]

    def visible_history(self):
        history=list(self.transcript)
        extra=[]
        if self.show_cot:
            extra.extend((position,order,"Thinking","".join(parts)) for _,position,parts,order in self.cot)
        if self.trace_open:extra.extend(self.trace_events)
        # Insert later items first to preserve positions and event order.
        for position,_,label,body in sorted(extra,reverse=True):
            history.insert(position,(label,body))
        if self.turn and self.answer:history.append(("TESolo",self.answer))
        return history

    def _decorate_speaker_head(self, name, head_role, w):
        if name == "You":
            lbl = "▸ You"
            return surface(lbl, head_role, w, spans=((0, 1, "bold:blue"), (2, 5, "bold:blue")), rail="blue")
        if name == "TESolo":
            lbl = "◈ TESolo"
            return surface(lbl, head_role, w, spans=((0, 1, "bold:teal"), (2, 8, "bold:good")), rail="good")
        if name == "Thinking":
            rule_n = max(0, min(28, w - 18))
            lbl = "╭─ ◆ Thinking" + (" " + "─" * rule_n if rule_n >= 4 else "")
            sp = [(0, 2, "purple"), (3, 13, "bold:purple")]
            if rule_n >= 4:
                sp.append((14, len(lbl), "dim"))
            return surface(lbl, head_role, w, spans=tuple(sp), rail="purple")
        if name in ("Tool", "Tool error"):
            err = name == "Tool error"
            lbl = ("✕ " if err else "⚙ ") + name
            tone = "bad" if err else "warn"
            return surface(lbl, head_role, w, spans=((0, len(lbl), "bold:" + tone),), rail=tone)
        if name == "Error":
            lbl = "✕ Error"
            return surface(lbl, head_role, w, spans=((0, len(lbl), "bold:bad"),), rail="bad")
        rail = _CARD_RAILS.get(name) or ("teal" if name.startswith(("Team login", "Colab", "Nebius")) else "purple" if name.startswith("Workflow ") else "blue")
        rule_n = max(0, min(24, w - cell_len(name) - 10))
        lbl = "◈ " + name + ("  " + "─" * rule_n if rule_n >= 4 else "")
        sp = [(0, 1, "bold:" + rail), (2, 2 + len(name), "bold:" + rail)]
        if rule_n >= 4:
            sp.append((4 + len(name), len(lbl), "dim"))
        return surface(lbl, head_role, w, spans=tuple(sp), rail=rail)

    def _hero_welcome_rows(self, w, n):
        """Render the flagship 24-bit TE ◈ SOLO welcome hero card across dark/light/tokyo-night."""
        if w < 62 or n < 12:
            # Compact fallback for narrow/tiny terminals preserving exact test & PTY markers.
            if self.provider:
                head_t = "◈ " + self.agent.label + " in TESolo" if w >= 32 else self.agent.label + " in TESolo"
                h_sp = [(0, 1, "bold:teal")] if head_t.startswith("◈") else []
                tl_t = "◆ Team login  ·  " + self.agent.account + "    /account to change"
                tl_sp = [(0, 12, "bold:good"), (17, 17 + len(self.agent.account), "bold:ink"),
                         (tl_t.find("/account"), tl_t.find("/account") + 8, "bold:blue")]
                sh_t = "F2  Settings    Ctrl+P  Commands    /model    /effort"
                rows = [surface("", "space", w), surface(head_t, "title", w, spans=tuple(h_sp), rail="blue"),
                        surface(tl_t, "text", w, spans=tuple(tl_sp), rail="good"),
                        surface(sh_t, "accent", w, spans=keycap_spans(sh_t))]
                if n >= 7:
                    rows += [surface("", "space", w), surface("Working folder  ·  " + str(self.agent.cwd), "muted", w),
                             surface("Uses your " + self.agent.command + " CLI login. No permission prompts.", "muted", w)]
                return rows
            if self.rental:
                head_t = "◈ " + self.display_model() + " on ToolsEnabled" if w >= 38 else self.display_model() + " on ToolsEnabled"
                h_sp = [(0, 1, "bold:teal")] if head_t.startswith("◈") else []
                sh_t = "F2  Settings    Ctrl+P  Commands    /limit"
                return [surface("", "space", w), surface(head_t, "title", w, spans=tuple(h_sp), rail="teal"),
                        surface("Chat only · This model did not pass the tool check." if self.chat_only
                                else "The private tunnel checks your model before sending.", "text", w, rail="warn" if self.chat_only else "teal"),
                        surface(sh_t, "accent", w, spans=keycap_spans(sh_t))]
            head_t = "◈ What are we working on?" if w >= 32 else "What are we working on?"
            h_sp = [(0, 1, "bold:teal")] if head_t.startswith("◈") else []
            sub_t = ("Simulation only. No model connected." if self.simulation else
                     "Send a message. J-Lens follows each decision." if self.viewer else
                     "J-Lens is off. Type /jlens on to restore it.")
            sh_t = "F2  Inspect    Ctrl+P  Commands    /model" + ("    /preset" if self.window else "    Alt+E  Steer")
            rows = [surface("", "space", w), surface(head_t, "title", w, spans=tuple(h_sp), rail="blue"),
                    surface(sub_t, "text", w, spans=_card_line_spans(sub_t, 0), rail="teal"),
                    surface(sh_t, "accent", w, spans=keycap_spans(sh_t))]
            if n >= 8:
                tool_line = ("Tools " + self.tool_mode + "  ·  " + str(self.tool_root) if self.tool_mode != "off" else
                             ("Local files · " + str(self.tool_root) if self.native_access else "Chat mode   ·   /tools on connects ToolsEngine"))
                rows += [surface("", "space", w), surface(tool_line, "muted", w, spans=_card_line_spans(tool_line, 0)),
                         surface("Temporary conversation" if self.args.ephemeral else "Session  " + self.book.id, "muted", w)]
            return rows

        logo = (
            "██████  ██████       ▄█████  ▄█████▄  ██      ▄█████▄",
            "  ██    ██▄▄▄   ─◈─  ██▄▄▄   ██   ██  ██      ██   ██",
            "  ██    ██▀▀▀         ▀▀▀██  ██   ██  ██      ██   ██",
            "  ██    ██████       █████▀  ▀█████▀  ██████  ▀█████▀",
        )
        card_w = min(w - 2, 82)
        inner_w = card_w - 2
        pad_l = max(0, (w - card_w) // 2)
        indent = " " * pad_l

        def card_row(content, rel_spans=()):
            """Render one centered interior card row on elevated panel surface inside crisp borders."""
            fitted = fit(content, inner_w)
            pad_r = max(0, inner_w - cell_len(fitted))
            inner = fitted + (" " * pad_r)
            txt = indent + "│" + inner + "│"
            base_off = pad_l + 1
            # Partition interior [0, len(inner)) with hero_card on gaps so panel bg is 100% seamless!
            clamped = sorted(
                ((max(0, a), min(len(inner), b), sp) for a, b, sp in rel_spans if a < b and a < len(inner) and b > 0),
                key=lambda x: (x[0], -x[1]),
            )
            spans = [(pad_l, pad_l + 1, "hero_border")]
            cur = 0
            for a, b, sp in clamped:
                if a < cur:
                    if b <= cur:
                        continue
                    a = cur
                if a > cur:
                    spans.append((base_off + cur, base_off + a, "hero_card"))
                spans.append((base_off + a, base_off + b, sp))
                cur = b
            if cur < len(inner):
                spans.append((base_off + cur, base_off + len(inner), "hero_card"))
            spans.append((pad_l + 1 + len(inner), pad_l + 2 + len(inner), "hero_border"))
            return Row(txt, "space", spans=tuple(spans))

        def centered_card_row(text, span_fn=None):
            trimmed = fit(text, inner_w - 2)
            lp = max(0, (inner_w - cell_len(trimmed)) // 2)
            full = (" " * lp) + trimmed
            rel = span_fn(trimmed, lp) if span_fn else ()
            return card_row(full, rel)

        # Mode-specific copy, badge, pills & quick-start keycaps
        if self.provider:
            mode_badge = "CLI · TEAM LOCK"
            tagline = f"{self.agent.label} in TESolo  ·  ◆ Team login: {self.agent.account}"
            sub_line = f"Uses your {self.agent.command} CLI login  ·  no permission prompts  ·  /account to switch"
            pills = [
                (f" ◆ Team Lock: {fit(self.agent.account, 16)} ", "pill:good"),
                (f" ● Tools: {self.tool_mode} ", "pill:blue" if self.tool_mode != "off" else "pill:dim"),
                (f" ⌘ {self.agent.command} ", "pill:purple"),
                (" ✦ /nebius ", "pill:teal"),
            ]
            keys_txt = "/ Commands   Ctrl+P Palette   F2 Settings   /model   /effort   /account"
            cwd_p = Path(self.agent.cwd)
            cwd_bc = _design["format_breadcrumb"](cwd_p.name, cwd_p.parent.name or "Workspace", 44)
            foot_txt = f"{cwd_bc}   ·   {self.agent.command} CLI"
        elif self.rental:
            mode_badge = "TOOLSENABLED GPU"
            tagline = f"{self.display_model()} on ToolsEnabled"
            sub_line = ("Chat only · This model did not pass the tool check." if self.chat_only
                        else "Private encrypted tunnel verified before sending.")
            pills = [
                (" ● ToolsEnabled ", "pill:teal"),
                (" ✦ Private Tunnel ", "pill:good" if not self.chat_only else "pill:warn"),
                (f" ● Tools: {'chat only' if self.chat_only else self.tool_mode} ", "pill:warn" if self.chat_only else "pill:blue"),
            ]
            keys_txt = "/ Commands   Ctrl+P Palette   F2 Settings   /limit   /timeout"
            foot_txt = "Temporary conversation" if self.args.ephemeral else f"Session  {self.book.id}"
        else:
            mode_badge = "SIMULATION" if self.simulation else ("LOCAL + J-LENS" if self.viewer else "LOCAL FOCUS")
            tagline = "What are we working on?"
            sub_line = ("Simulation only · No model connected." if self.simulation else
                        "Standalone Single-Agent Terminal UI  ·  J-Lens tracks every live decision" if self.viewer else
                        "Standalone Single-Agent Terminal UI  ·  Type /jlens on to restore J-Lens")
            pills = [
                (f" ● Tools: {self.tool_mode} ", "pill:good" if self.tool_mode != "off" else "pill:dim"),
                (" ◈ J-Lens: live " if self.viewer else " ○ J-Lens: off ", "pill:purple" if self.viewer else "pill:dim"),
                (" ✦ GPU / Nebius ", "pill:teal"),
                (" ◆ Single-Focus ", "pill:blue"),
            ]
            keys_txt = "/ Commands   Ctrl+P Palette   F2 J-Lens   /model   " + ("/preset" if self.window else "/nebius Rates")
            if self.tool_mode != "off" or self.native_access:
                rt_p = Path(self.tool_root)
                root_s = _design["format_breadcrumb"](rt_p.name, rt_p.parent.name or "Workspace", 44)
            else:
                root_s = "Chat mode · /tools on"
            sess_s = "Temporary conversation" if self.args.ephemeral else f"Session {self.book.id}"
            foot_txt = f"{root_s}   ·   {sess_s}"

        # Top illuminated active-lighting border: ╭━ ◈ TESOLO ────── MODE BADGE ━╮
        left_cap = "╭━ ◈ TESOLO "
        badge_pill = f" {mode_badge} "
        right_cap = f" {badge_pill} ━╮"
        fill_n = max(1, card_w - len(left_cap) - len(right_cap))
        top_txt = indent + left_cap + ("─" * fill_n) + right_cap
        b_start = pad_l + len(left_cap) + fill_n + 1
        top_spans = [
            (pad_l, pad_l + 2, "hero_accent"),
            (pad_l + 3, pad_l + 4, "bold:teal"),
            (pad_l + 5, pad_l + 11, "bold:ink"),
            (pad_l + len(left_cap), pad_l + len(left_cap) + fill_n, "hero_border"),
            (b_start, b_start + len(badge_pill), "pill:teal" if not self.simulation else "pill:warn"),
            (pad_l + card_w - 2, pad_l + card_w, "hero_accent"),
        ]
        hero_rows = [Row(top_txt, "space", spans=tuple(top_spans))]
        if n >= 15:
            hero_rows.append(card_row(""))

        # 4-row 24-bit gradient TE ◈ SOLO architectural monogram!
        logo_w = max(cell_len(r) for r in logo)
        logo_lp = max(0, (inner_w - logo_w) // 2)
        for lr in logo:
            rel_sp = []
            for ci, ch in enumerate(lr):
                if ch == "◈":
                    rel_sp.append((logo_lp + ci, logo_lp + ci + 1, "hero_card_teal"))
                elif ch == "─":
                    rel_sp.append((logo_lp + ci, logo_lp + ci + 1, "hero_card_dim"))
                elif ch != " ":
                    ratio = ci / max(1, logo_w - 1)
                    rel_sp.append((logo_lp + ci, logo_lp + ci + 1, ("hero_grad", ratio, "cobalt")))
            hero_rows.append(card_row((" " * logo_lp) + lr, rel_sp))

        if n >= 16:
            hero_rows.append(card_row(""))

        # Tagline & concise subtitle
        def _tag_spans(t, off):
            sp = [(off, off + len(t), "hero_card_ink")]
            if "◆ Team login:" in t:
                di = t.find("◆ Team login:")
                sp = [(off, off + di, "hero_card_ink"), (off + di, off + di + 13, "hero_card_good"), (off + di + 13, off + len(t), "hero_card_ink")]
            return sp

        hero_rows.append(centered_card_row(tagline, _tag_spans))
        hero_rows.append(centered_card_row(sub_line, lambda t, off: [(off, off + len(t), "hero_card_dim")]))

        # Hairline divider inside Bento card
        div_txt = indent + "├" + ("─" * inner_w) + "┤"
        hero_rows.append(Row(div_txt, "space", spans=((pad_l, pad_l + card_w, "hero_border"),)))

        # Bento capability pills row (trim cleanly if needed)
        fitted_pills = []
        used_pw = 0
        for p_txt, p_role in pills:
            gap_w = 2 if fitted_pills else 0
            if used_pw + gap_w + cell_len(p_txt) <= inner_w - 2:
                fitted_pills.append((p_txt, p_role))
                used_pw += gap_w + cell_len(p_txt)
        pills_plain = "  ".join(pt for pt, _ in fitted_pills)
        pills_lp = max(0, (inner_w - cell_len(pills_plain)) // 2)
        pills_sp = []
        p_cur = pills_lp
        for pt, pr in fitted_pills:
            pills_sp.append((p_cur, p_cur + len(pt), pr))
            p_cur += len(pt) + 2
        hero_rows.append(card_row((" " * pills_lp) + pills_plain, pills_sp))

        # Keycap quick-start deck row
        k_trimmed = first_fit(inner_w - 2, keys_txt, "/ Commands   Ctrl+P Palette   F2 J-Lens   /model", "/ Commands   Ctrl+P Palette")
        k_lp = max(0, (inner_w - cell_len(k_trimmed)) // 2)
        k_rel = [(k_lp, k_lp + len(k_trimmed), "hero_card_dim")]
        # Partition keycaps cleanly on top of hero_card_dim
        kc_spans = list(keycap_spans(k_trimmed))
        if k_trimmed.startswith("/ "):
            kc_spans.insert(0, (0, 1, "keycap"))
        k_final = []
        kc_cur = 0
        for a, b, sp in sorted(kc_spans):
            if a < kc_cur:
                continue
            if a > kc_cur:
                k_final.append((k_lp + kc_cur, k_lp + a, "hero_card_dim"))
            k_final.append((k_lp + a, k_lp + b, sp))
            kc_cur = b
        if kc_cur < len(k_trimmed):
            k_final.append((k_lp + kc_cur, k_lp + len(k_trimmed), "hero_card_dim"))
        hero_rows.append(card_row((" " * k_lp) + k_trimmed, k_final or k_rel))

        # Bottom machined border
        bot_txt = indent + "╰" + ("─" * inner_w) + "╯"
        hero_rows.append(Row(bot_txt, "space", spans=((pad_l, pad_l + card_w, "hero_border"),)))

        # Subtle centered workspace / session breadcrumb below card
        if n >= len(hero_rows) + 1:
            ft_trim = fit(foot_txt, max(10, w - 4))
            ft_lp = max(0, (w - cell_len(ft_trim)) // 2)
            ft_sp = [(ft_lp, ft_lp + len(ft_trim), "dim")]
            if ft_trim.startswith("▸ "):
                # Style breadcrumb: teal chevrons, dim ancestor, bright active leaf folder.
                ft_sp = [(ft_lp, ft_lp + 1, "bold:teal")]
                sep_i = ft_trim.find("   ·   ")
                bc_end = sep_i if sep_i >= 0 else len(ft_trim)
                bc_seg = ft_trim[:bc_end]
                last_chev = bc_seg.rfind(" › ")
                if last_chev >= 0:
                    ft_sp.append((ft_lp + 2, ft_lp + last_chev, "dim"))
                    ft_sp.append((ft_lp + last_chev + 1, ft_lp + last_chev + 2, "bold:teal"))
                    ft_sp.append((ft_lp + last_chev + 3, ft_lp + bc_end, "ink"))
                else:
                    ft_sp.append((ft_lp + 2, ft_lp + bc_end, "ink"))
                if sep_i >= 0:
                    ft_sp.append((ft_lp + sep_i, ft_lp + len(ft_trim), "dim"))
            hero_rows.append(Row((" " * ft_lp) + ft_trim, "space", spans=tuple(ft_sp)))

        top_pad = max(0, (n - len(hero_rows)) // 2)
        return ([Row("", "space") for _ in range(top_pad)] + hero_rows)[:n]

    def transcript_rows(self,w,n):
        if n<1:return []
        lines=[]
        previous,self.paragraphs=self.paragraphs,{}
        self.scroll_step=max(1,min(8,n-1))
        # Hold only references to visible messages while reading. Incoming
        # tokens, tool replies and completion should never drag this viewport.
        history=self.scroll_history if self.scroll and self.scroll_history is not None else self.visible_history()
        if not history:
            lines = self._hero_welcome_rows(w, n)
        else:
            _user_speakers = ("You", "Retry", "Steered", "Goal", "Loop", "Scheduler", "Hillclimb", "Monitor")
            _chat_speakers = ("TESolo", "Stopped", "Partial reply")
            for item,(name,body) in enumerate(reversed(history)):
                head_role=("user_head" if name in _user_speakers else
                           "chat_head" if name in _chat_speakers else
                           "think_head" if name=="Thinking" else
                           "warn" if name=="Tool" else "bad" if name in ("Error","Tool error") else "tag")
                body_role=("user_text" if name in _user_speakers else
                           "chat_text" if name in _chat_speakers else
                           "think_text" if name=="Thinking" else "text")
                body_rail=("blue" if name in _user_speakers else "good" if name in _chat_speakers else
                           "purple" if name=="Thinking" else "warn" if name=="Tool" else
                           "bad" if name in ("Error","Tool error") else
                           _CARD_RAILS.get(name, "dim"))
                block=[self._decorate_speaker_head(name, head_role, w)]
                # Work back from the viewport. Do not lay out a 10k-line
                # answer again on every token, edit or menu movement.
                want=n+self.scroll-len(lines)
                raw_stripped = body.rstrip()
                # Render structured grouped Help cards as a crisp 2-column Bento keycap cheat-sheet!
                if name == "Help" and raw_stripped.startswith("[") and w >= 30:
                    h_groups = []
                    cur_g = None
                    for hl in raw_stripped.splitlines():
                        hm = re.match(r"^\[([A-Z]+)\]\s+(.+)$", hl)
                        if hm:
                            cur_g = (hm.group(1), hm.group(2), [])
                            h_groups.append(cur_g)
                        elif cur_g is not None and " — " in hl:
                            hk, hd = hl.strip().split(" — ", 1)
                            cur_g[2].append((hk.strip(), hd.strip()))
                    if h_groups:
                        rendered_h = _design["render_help_cheatsheet_rows"](h_groups, w - 3, offset=1)
                        for hs, hsp in rendered_h[-want:]:
                            block.append(surface(" " + hs, body_role, w, spans=hsp, rail=body_rail))
                        lines = block + [Row("", "space")] + lines
                        if len(lines) >= n + self.scroll:
                            break
                        continue
                has_fences = (name == "TESolo") and ("```" in raw_stripped)
                parts_slice = raw_stripped.rsplit("\n", want)[-want:]
                # Compute initial code-fence state cheaply for visible slice only.
                fence_states = None
                if has_fences:
                    prefix_len = len(raw_stripped) - sum(len(x) + 1 for x in parts_slice) + 1
                    in_code = False
                    code_lang = ""
                    if prefix_len > 0:
                        for fm in re.finditer(r"(?m)^[ \t]*```([A-Za-z0-9_+.-]*)", raw_stripped[:prefix_len]):
                            if in_code:
                                in_code, code_lang = False, ""
                            else:
                                in_code, code_lang = True, fm.group(1).strip().lower()
                    fence_states = []
                    for part in parts_slice:
                        s_part = part.lstrip()
                        if s_part.startswith("```"):
                            if in_code:
                                fence_states.append(("close", code_lang))
                                in_code, code_lang = False, ""
                            else:
                                code_lang = s_part[3:].strip().split(None, 1)[0].lower() if s_part[3:].strip() else ""
                                fence_states.append(("open", code_lang))
                                in_code = True
                        elif in_code:
                            fence_states.append(("code", code_lang))
                        else:
                            fence_states.append(("prose", ""))
                table_spans_by_idx = {}
                table_skip = set()
                if name == "TESolo" and w >= 34 and any("|" in p for p in parts_slice):
                    p_len = len(parts_slice)
                    pi = 0
                    while pi + 2 < p_len:
                        is_p0 = (fence_states is None) or (fence_states[pi][0] == "prose")
                        is_p1 = (fence_states is None) or (fence_states[pi + 1][0] == "prose")
                        if is_p0 and is_p1 and ("|" in parts_slice[pi]) and _design["is_md_table_sep"](parts_slice[pi + 1]):
                            pj = pi + 2
                            while pj < p_len:
                                if fence_states is not None and fence_states[pj][0] != "prose":
                                    break
                                if not parts_slice[pj].strip() or "|" not in parts_slice[pj]:
                                    break
                                pj += 1
                            if pj > pi + 2:
                                boxed = _design["render_boxed_md_table_rows"](parts_slice[pi:pj], w - 3, offset=1)
                                if boxed:
                                    table_spans_by_idx[pj - 1] = boxed
                                    for sk in range(pi, pj - 1):
                                        table_skip.add(sk)
                                    pi = pj
                                    continue
                        pi += 1
                tail=[]
                for i,part in enumerate(reversed(parts_slice)):
                    orig_idx = len(parts_slice) - 1 - i
                    if orig_idx in table_skip:
                        continue
                    if orig_idx in table_spans_by_idx:
                        boxed = table_spans_by_idx[orig_idx]
                        take_b = boxed[-(want - len(tail)):]
                        for b_plain, b_spans in reversed(take_b):
                            tail.append((b_plain, ("table", b_spans)))
                        if len(tail) >= want:
                            break
                        continue
                    f_state = fence_states[orig_idx] if fence_states is not None else None
                    is_quote = (name == "TESolo" and (f_state is None or f_state[0] == "prose")
                                and part.lstrip().startswith(">"))
                    row_state = ("quote", "") if is_quote else f_state
                    wrap_w = max(12, w - 7) if (f_state and f_state[0] == "code") else (w - 3)
                    if len(part)>=1024 and len(self.paragraphs)<4:
                        key=(item,i)
                        paragraph=previous.get(key) or Paragraph()
                        self.paragraphs[key]=paragraph
                        rows=paragraph.layout(part,wrap_w)
                    else:
                        rows=wrapped(part,wrap_w)
                    take = rows[-(want-len(tail)):]
                    for r_s in reversed(take):
                        tail.append((r_s, row_state))
                    if len(tail)>=want:break
                ordered_tail = list(reversed(tail[:want]))
                # Compute per-fenced-block max width & line count so Ray.so borders align evenly with code lines.
                code_metrics = {}
                if name == "TESolo" and has_fences:
                    blk_id = 0
                    in_blk = False
                    blk_indices = []
                    blk_max = 0
                    blk_lines = 0
                    for bi, (bs, bf) in enumerate(ordered_tail):
                        kind = bf[0] if bf else "prose"
                        if kind == "open":
                            if in_blk:
                                for idx_b in blk_indices:
                                    code_metrics[idx_b] = (blk_max, blk_lines)
                            blk_id += 1
                            in_blk = True
                            blk_indices = [bi]
                            blk_max = 0
                            blk_lines = 0
                        elif kind == "code":
                            if not in_blk:
                                blk_id += 1
                                in_blk = True
                                blk_indices = []
                                blk_max = 0
                                blk_lines = 0
                            blk_indices.append(bi)
                            blk_max = max(blk_max, cell_len(bs))
                            blk_lines += 1
                        elif kind == "close":
                            blk_indices.append(bi)
                            for idx_b in blk_indices:
                                code_metrics[idx_b] = (blk_max, blk_lines)
                            in_blk = False
                            blk_indices = []
                        elif in_blk:
                            for idx_b in blk_indices:
                                code_metrics[idx_b] = (blk_max, blk_lines)
                            in_blk = False
                            blk_indices = []
                    if in_blk:
                        for idx_b in blk_indices:
                            code_metrics[idx_b] = (blk_max, blk_lines)
                for idx_line, (s, f_state) in enumerate(ordered_tail):
                    if name == "TESolo":
                        if f_state and f_state[0] in ("open", "close", "code"):
                            blk_max, blk_lines = code_metrics.get(idx_line, (cell_len(s), 1))
                            card_w = max(12, min(w - 5, max(36, blk_max + 4)))
                        if f_state and f_state[0] == "open":
                            lbl, _ = _design["lang_meta"](f_state[1], "dark")
                            lead = f"╭─ ● {lbl}"
                            meta_t = f" {blk_lines} line{'s' if blk_lines != 1 else ''} " if (blk_lines and card_w >= len(lead) + 16) else ""
                            rule_n = max(1, card_w - len(lead) - len(meta_t) - 2)
                            hdr = lead + " " + ("─" * rule_n) + meta_t + "╮"
                            sp = [(0, 2, "code_border"), (3, 5 + len(lbl), ("lang", f_state[1]))]
                            r_start = len(lead) + 1
                            sp.append((r_start, r_start + rule_n, "code_border"))
                            if meta_t:
                                sp.append((r_start + rule_n, r_start + rule_n + len(meta_t), "dim"))
                            sp.append((len(hdr) - 1, len(hdr), "code_border"))
                            block.append(surface(" " + hdr, body_role, w, spans=tuple(shift_spans(sp, 1)), rail="teal"))
                        elif f_state and f_state[0] == "close":
                            bar = "╰" + ("─" * max(1, card_w - 2)) + "╯"
                            block.append(surface(" " + bar, body_role, w, spans=((1, 1 + len(bar), "code_border"),), rail="dim"))
                        elif f_state and f_state[0] == "code":
                            padded_code = s + (" " * max(0, card_w - cell_len(s)))
                            sp = _syntax_spans(padded_code, 1, f_state[1])
                            block.append(surface(" " + padded_code, body_role, w, spans=tuple(sp), rail="teal"))
                        elif f_state and f_state[0] == "table":
                            block.append(surface(" " + s, body_role, w, spans=f_state[1], rail=body_rail))
                        elif f_state and f_state[0] == "quote":
                            sp = _markdown_prose_spans(s, 1)
                            block.append(surface(" " + s, "quote_text", w, spans=tuple(sp), rail="blue"))
                        else:
                            sp = _markdown_prose_spans(s, 1)
                            block.append(surface(" " + s, body_role, w, spans=tuple(sp), rail=body_rail))
                    elif name == "Thinking":
                        block.append(surface(" " + s, body_role, w, rail="purple"))
                    elif name in ("Tool", "Tool error"):
                        is_last = idx_line == len(ordered_tail) - 1
                        branch = "╰─ " if is_last else "├─ "
                        icon, itone = _tool_icon(s)
                        fm = _TOOL_FILE_PAT.search(s) if w >= 54 else None
                        if fm:
                            ftag, _ = _design["file_type_badge"](fm.group(1))
                            badge = f"[{ftag}] "
                            disp = branch + icon + " " + badge + s
                            sp = [
                                (0, 2, "dim"),
                                (3, 4, "bold:" + ("bad" if name == "Tool error" else itone)),
                                (5, 5 + len(badge) - 1, "fchip:" + ftag),
                            ]
                            sp.extend(_card_line_spans(s, 5 + len(badge)))
                        else:
                            disp = branch + icon + " " + s
                            sp = [(0, 2, "dim"), (3, 4, "bold:" + ("bad" if name == "Tool error" else itone))]
                            sp.extend(_card_line_spans(s, 5))
                        block.append(surface(disp, body_role, w, spans=tuple(sp), rail=body_rail))
                    elif name != "You":
                        sp = _card_line_spans(s, 1)
                        block.append(surface(" " + s, body_role, w, spans=tuple(sp), rail=body_rail))
                    else:
                        block.append(surface(" " + s, body_role, w, rail="blue"))
                lines=block+[Row("","space")]+lines
                if len(lines)>=n+self.scroll:break
        total_lines = len(lines)
        self.scroll=min(self.scroll,max(0,total_lines-n))
        if not self.scroll:self.scroll_history=None
        end=total_lines-self.scroll
        start_idx=max(0,end-n)
        visible=lines[start_idx:end]
        if total_lines > n and w >= 30 and visible:
            sb = _design["scrollbar_marks"](len(visible), total_lines, start_idx, len(visible))
            if sb:
                visible = [_with_scrollbar(row, w, ch, th) for row, (ch, th) in zip(visible, sb)]
        return visible+[Row("","space") for _ in range(n-len(visible))]

    def header(self,w):
        model=self.display_model()
        brand = "◈ TESolo"
        heading=compact([brand,fit(self.chat_label,w//2)],w-2)
        if self.rental:
            text = compact([heading,"ToolsEnabled",model],w-2)
        elif self.provider:
            active=self.turn.provider if self.turn else self.agent
            text = compact([heading,self.agent.label+" / ◆ "+active.account,model,active.effort or "",
                            "No TESolo history" if self.args.ephemeral and not self.chat_label else ""],w-2)
        else:
            frame=self.lens.snapshot().current if self.lens else {}
            if observed(frame) and isinstance(frame.get("active_adapters"),list):
                names=[str(a["name"]) for a in frame["active_adapters"] if isinstance(a,dict) and a.get("name")]
                kind="Qwen" if (self.model_family or self.model).startswith("qwen") else model
                if not names:model="Qwen · base" if kind=="Qwen" else model
                elif names!=["qwen_personal_1"]:model=kind+" · "+fit(" + ".join(names),28)
            elif self.workspace and self.model=="qwen-personal-1" and self.model_family.startswith("qwen"):
                model="Qwen · agent"
            mode="chat only" if self.chat_only else "tools "+self.tool_mode
            effort="persistent" if getattr(self,"persistent_effort",False) else (self.turn.effort if self.turn and hasattr(self.turn,"effort") else self.effort)
            budget=getattr(self.turn,"budget",self.budget)
            label=f"{effort} · {budget:,} think" if budget and effort!="off" else effort
            text = compact([heading,self.route if (self.window or self.direct) else "",model,mode,
                            self.fleet_badge(),label],w-2)
        h_spans = []
        if "◈ TESolo" in text:
            bi = text.index("◈ TESolo")
            h_spans.append((bi, bi + 1, "bold:teal"))
            h_spans.append((bi + 2, bi + 8, "bold:ink"))
        for sep_m in re.finditer(r"  ·  ", text):
            h_spans.append((sep_m.start(), sep_m.end(), "dim"))
        if "◆" in text:
            di = text.find("◆")
            h_spans.append((di, di + 1, "bold:good"))
        for badge_s, sp_k in (
            ("ToolsEnabled", "pill:teal"),
            ("tools full", "pill:purple"),
            ("tools on", "pill:good"),
            ("tools minimal", "pill:teal"),
            ("tools off", "dim"),
            ("chat only", "pill:warn"),
            ("persistent", "pill:good"),
            ("xhigh", "bold:pink"),
            ("high", "bold:blue"),
            ("DESKTOP", "bold:pink"),
        ):
            idx = text.find(badge_s)
            if idx >= 0:
                h_spans.append((idx, idx + len(badge_s), sp_k))
        fb = self._fleet_badge
        if fb and fb in text:
            fi = text.find(fb)
            h_spans.append((fi, fi + len(fb), "warn" if "offline" in fb else "dim" if "off" in fb else "pill:teal"))
        return surface(text,"title",w,spans=tuple(h_spans),rail="blue")

    def context_bar(self,cells_n=6):
        """Slim 1-row context bar '[▮▮▯▯▯▯]' — bottom strip above the composer."""
        try:
            used=self.metrics.get("prompt_tokens") if isinstance(self.metrics,dict) else None
            if not isinstance(used,int) or isinstance(used,bool) or used<=0:
                return ""
            total=self._context_capacity()
            if not isinstance(total,(int,float)) or total<=0:
                return ""
            filled=min(cells_n,max(0,round(used*cells_n/total)))
            return f"[{'▮'*filled}{'▯'*(cells_n-filled)}]"
        except (ValueError,TypeError,KeyError,ZeroDivisionError):
            return ""

    def _context_strip_row(self, w, cbar):
        """Rich telemetry ribbon wrapping the exact context_bar() glyph string."""
        used = self.metrics.get("prompt_tokens") if isinstance(self.metrics, dict) else None
        total = self._context_capacity()
        pct = min(100, round(used * 100 / total)) if (isinstance(used, int) and isinstance(total, (int, float)) and total > 0) else 0
        tok_s = f"{_design['tokens'](used)}/{_design['tokens'](int(total))}" if (isinstance(used, int) and isinstance(total, (int, float)) and total > 0) else ""
        busy_tag = "Alt+Q Steer" if self.enter_busy_mode == "steer" else "Alt+Q Queue"
        rate = self.metrics.get("decode_rate") if isinstance(self.metrics, dict) else None
        speed_tag = f"{rate:,.1f} tok/s" if rate else ""
        lat_tag, lat_tone = "", "teal"
        m_lat = re.search(r"Finished in (\d+(?:\.\d+)?)s", self.stats or "")
        if m_lat:
            lat_v = float(m_lat.group(1))
            lat_tag = f"◷ {lat_v:.1f}s"
            lat_tone = "good" if lat_v < 3.0 else ("teal" if lat_v < 15.0 else "warn")
        left = f"Context {cbar} {pct}%" + (f" · {tok_s}" if tok_s else "")
        right = compact([lat_tag, speed_tag, busy_tag], max(0, w - cell_len(left) - 6)) if w >= 52 else ""
        if cell_len(left) > w - 2:
            left = f"{cbar} {pct}%" if cell_len(f"{cbar} {pct}%") <= w - 2 else cbar
            right = ""
        if right:
            gap = max(2, (w - 2) - cell_len(left) - cell_len(right))
            text = left + (" " * gap) + right
        else:
            text = left
        sp = []
        if text.startswith("Context"):
            sp.append((0, 7, "dim"))
        bi = text.find(cbar)
        if bi >= 0:
            tone = "bad" if pct >= 85 else "warn" if pct >= 65 else "teal"
            sp.append((bi, bi + 1, "dim"))
            for ci, ch in enumerate(cbar[1:-1], bi + 1):
                if ch == "▮":
                    sp.append((ci, ci + 1, "bold:" + tone if pct >= 65 else ("grad", (ci - bi) / max(1, len(cbar) - 2), "cobalt")))
                else:
                    sp.append((ci, ci + 1, "track"))
            sp.append((bi + len(cbar) - 1, bi + len(cbar), "dim"))
        pct_s = f"{pct}%"
        pi = text.find(pct_s, bi + len(cbar) if bi >= 0 else 0)
        if pi >= 0:
            sp.append((pi, pi + len(pct_s), "bold:" + ("bad" if pct >= 85 else "warn" if pct >= 65 else "teal")))
        if lat_tag and lat_tag in text:
            li = text.find(lat_tag)
            sp.append((li, li + len(lat_tag), "bold:" + lat_tone))
        if speed_tag and speed_tag in text:
            si = text.find(speed_tag)
            sp.append((si, si + len(speed_tag), "teal"))
        if busy_tag and busy_tag in text:
            qi = text.find(busy_tag)
            sp.append((qi, qi + len(busy_tag), "pill:teal" if self.enter_busy_mode == "steer" else "pill:warn"))
        return surface(text, "muted", w, spans=tuple(sp), rail="bad" if pct >= 85 else "warn" if pct >= 65 else "teal")

    def fleet_badge(self):
        """One-line Fleet indicator for the header, refreshed asynchronously at most every 15s."""
        import time
        now=time.monotonic()
        if not self._fleet_badge_busy and now-self._fleet_badge_at>=15:
            self._fleet_badge_at=now
            self._fleet_badge_busy=True
            try:
                context=self.controls.commands(self)
                services=context.services
            except Exception:
                services=None
            if services and getattr(context,"local",True):
                def _refresh():
                    try:
                        value=services.fleet_status(context)
                    except Exception:
                        value=""
                    finally:
                        self._fleet_badge_at=time.monotonic()
                        self._fleet_badge_busy=False
                    if value!=self._fleet_badge:
                        self._fleet_badge=value
                        self.redraw=True
                threading.Thread(target=_refresh,daemon=True,name="fleet-badge").start()
            else:
                self._fleet_badge=""
                self._fleet_badge_busy=False
        return self._fleet_badge

    def _context_capacity(self):
        """The live per-window context ceiling, preferring provider, rental, direct endpoint, window, or local config."""
        if self.provider:
            cw=self.metrics.get("context_window") if isinstance(self.metrics,dict) else None
            if type(cw) is int and cw>=1024:
                return cw
            label=str(self.model_label or getattr(self.agent,"model","") or "").lower()
            if self.provider=="gemini" or "gemini" in label:
                return 1_000_000
            if self.provider=="claude" or "claude" in label:
                return 200_000
            if self.provider=="grok" or "grok" in label:
                return 256_000
            if "gpt-4" in label:
                return 128_000
            return 200_000
        if self.rental_settings:
            cap=self.rental_settings.get("context")
            if type(cap) is int and cap>=1024:
                return cap
        if self.direct:
            if self.direct.context_window:
                return self.direct.context_window
            if self._direct_caps is None:
                try:self._direct_caps=self.direct.probe_capabilities(timeout=2.0)
                except Exception:self._direct_caps={}
            return self._direct_caps.get("n_ctx")
        if self.window:
            try:
                record = self.window.record()
                capacity = _design["limits"](record)[0] if record else 0
            except (ValueError, TypeError, KeyError, OSError):
                capacity = 0
            if capacity:
                return capacity
        # Fall back to the slot file, sharing the pool math with terminal_design.limits.
        try:
            slot = runtime._slot(self.port)
            return _design["limits"](slot)[0] if slot else None
        except (OSError, ValueError, TypeError, KeyError):
            return None

    def context_meter(self):
        """A compact 'ctx used/total pct' readout, or '' when either side is unknown."""
        try:
            used = self.metrics.get("prompt_tokens") if isinstance(self.metrics, dict) else None
            if not isinstance(used, int) or isinstance(used, bool) or used <= 0:
                return ""
            total = self._context_capacity()
            if not isinstance(total, (int, float)) or total <= 0:
                return ""
            percent = min(100, round(used * 100 / total))
            return f"ctx {_design['tokens'](used)}/{_design['tokens'](int(total))} {percent}%"
        except (ValueError, TypeError, KeyError, ZeroDivisionError):
            return ""

    def activity(self,w,state):
        if self.rebind_editor:
            txt = "Instance Manager  ·  Connecting GPU  ·  Ctrl+C cancel"
            return surface(txt,"accent",w,spans=keycap_spans(txt),rail="blue")
        if self.gpu_error:
            low=self.gpu_stop_reason.lower()
            short=(" (idle watchdog)" if "idle watchdog" in low else
                   " (released)" if ("stopped" in low or "released" in low) else
                   " (changed)" if "changed" in low else "")
            head=f"{self.route} stopped{short}"
            if self.window:
                txt = first_fit(w-2,
                    f"{head}  ·  /join-instance  ·  /gpu  ·  /exit",
                    f"{head}  ·  /join-instance  ·  /exit",
                    f"{self.route} stopped  ·  /join-instance  ·  /exit",
                    f"{self.route} stopped  ·  /exit")
                return surface(txt,"bad",w,spans=_card_line_spans(txt, 0),rail="bad")
            txt = first_fit(w-2,f"{head}  ·  /queue edit  ·  /exit",f"{self.route} stopped  ·  /exit")
            return surface(txt,"bad",w,spans=_card_line_spans(txt, 0),rail="bad")
        if self.controls.job:
            txt = self.controls.label+"  ·  Running  ·  Ctrl+C cancel"
            return surface(txt,"accent",w,spans=keycap_spans(txt),rail="blue")
        if self.editor:
            txt = "Instance Manager  ·  Checking preset settings  ·  Ctrl+C cancel"
            return surface(txt,"accent",w,spans=keycap_spans(txt),rail="blue")
        if self.approvals:
            number=next(iter(self.approvals))
            txt = f"/allow {number} once  ·  /deny {number}  ·  Permission requested"
            return surface(txt,"warn",w,spans=_card_line_spans(txt, 0),rail="warn")
        if self.scroll:
            phase=self.phase if self.turn else "Ready"
            live_hist=self.visible_history()
            frozen=self.scroll_history if self.scroll_history is not None else ()
            unseen=max(0,len(live_hist)-len(frozen))
            if not unseen and frozen and live_hist and live_hist[-1]!=frozen[-1]:
                unseen=1
            if unseen:
                tag=f"{unseen} new below"
                txt = first_fit(w-2,f"▲ Scrolled up  ·  {tag}  ·  {phase}  ·  PgDn or End to follow",
                                f"{tag}  ·  End to follow","End to follow","End")
                sp = list(keycap_spans(txt))
                ti = txt.find(tag)
                if ti >= 0:
                    sp.append((ti, ti + len(tag), "pill:warn"))
                return surface(txt,"warn",w,spans=tuple(sp),rail="warn")
            txt = first_fit(w-2,f"▲ Scrolled up  ·  {phase}  ·  PgDn or End to follow",
                            "Scrolled up  ·  End to follow","End to follow","End")
            return surface(txt,"accent",w,spans=keycap_spans(txt),rail="blue")
        if self.turn:
            phase=phase_name(state.current) if observed(state.current) else ""
            # The stream can move on before a sample's round trip finishes.
            # Keep the inspector phase tied to that exact sample.
            if not phase or self.phase in ("Answering","Tool call","Tool","Connecting","Reconnecting"):phase=self.phase
            elapsed=max(0.0, time.monotonic()-self.start)
            spin="⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[int(elapsed*8)%10]
            rate=self.metrics.get("decode_rate")
            received=self.metrics.get("received_chars") or len(self.answer)
            now_act=time.monotonic()
            hop_wait=max(0.0, now_act-getattr(self,"hop_start",self.start))
            ka_at=getattr(self,"keepalive_at",0.0)
            wait_note=""
            if phase in ("Reading prompt","Connecting") and hop_wait>=5.0:
                wait_note=f"waiting {hop_wait:.0f}s · alive" if (ka_at and now_act-ka_at<35.0) else f"waiting {hop_wait:.0f}s"
            progress=(f"{rate:,.1f} tok/s" if rate else f"{received:,} chars" if received and phase in ("Generating","Answering") else wait_note)
            live=state.current
            strength=live.get("net_strength")
            steering=""
            if self.lens and observed(live) and isinstance(strength,(float,int)) and (strength or live.get("loop") or live.get("vectors")):
                mode="loop" if self.lens.looping else "once"
                steering=f"Steer {strength:.2%} {mode}" if live.get("applied") else f"Steer armed {mode}"
            is_mon = bool(self.controls.active and self.controls.active.mode == "monitor")
            q_lbl = f"↑ {len(self.waiting)} queued" if self.waiting else ""
            lead = f"{spin} LIVE MONITOR · {phase}" if is_mon else f"{spin} {phase}"
            meter=self.context_meter()
            v_badge=self.voice.badge() if getattr(self,"voice",None) else ""
            pieces=[lead,f"● {v_badge}" if v_badge else "",steering,f"{elapsed:.1f}s",progress,meter,f"step {self.hop+1}" if self.workspace else "",
                    f"{self.reason:,} reasoning chars" if self.reason and phase=="Thinking" else "",
                    q_lbl, "/monitor stop · Ctrl+C stop" if is_mon else "Ctrl+C stop"]
            txt = compact(pieces,w-2)
            a_sp = []
            phase_tone = "purple" if phase == "Thinking" else "warn" if phase in ("Tool", "Tool call") else "blue" if phase in ("Connecting", "Reconnecting") else "good"
            if txt.startswith(lead):
                a_sp.append((0, 1, "bold:teal"))
                a_sp.append((2, len(lead), "bold:" + phase_tone))
            if steering and steering in txt:
                si = txt.find(steering)
                a_sp.append((si, si + len(steering), "pill:purple"))
            if progress and progress in txt:
                pi = txt.find(progress)
                a_sp.append((pi, pi + len(progress), "bold:teal"))
            if q_lbl and q_lbl in txt:
                qi = txt.find(q_lbl)
                a_sp.append((qi, qi + len(q_lbl), "pill:warn"))
            if meter and meter in txt:
                mi = txt.find(meter)
                a_sp.append((mi, mi + len(meter), "teal"))
            return surface(txt,"good",w,spans=tuple(a_sp),rail=phase_tone)
        if self.waiting:
            txt = f"{len(self.waiting)} paused  ·  send the prompt again to resume  ·  /queue edit"
            return surface(txt,"warn",w,spans=_card_line_spans(txt, 0),rail="warn")
        if self.held_drafts:
            txt = compact([f"{len(self.held_drafts)} held  ·  /queue edit",self.stats],w-2)
            return surface(txt,"muted",w,spans=_card_line_spans(txt, 0),rail="warn")
        ready=("● Ready  ·  " if self.sandbox=="off" else f"◆ Sandbox {self.sandbox}  ·  ")+(self.agent.label+"  ·  " if self.provider else "")+("chat only" if self.chat_only else self.tools_label or "tools "+self.tool_mode)
        stats=compact(self.stats.split("  ·  "),w-2)
        line=self.controls.cycles.summary() or stats or ready
        v_badge=self.voice.badge() if getattr(self,"voice",None) else ""
        if v_badge:
            line=compact([f"● {v_badge}",line],w-2)
        meter=self.context_meter()
        if meter:line=compact([line,meter],w-2)
        r_sp = []
        if line.startswith("● Ready"):
            r_sp.append((0, 7, "bold:good"))
        elif line.startswith("◆ Sandbox"):
            r_sp.append((0, line.find("  ·  ") if "  ·  " in line else len(line), "bold:warn"))
        if meter and meter in line:
            mi = line.find(meter)
            r_sp.append((mi, mi + len(meter), "teal"))
        for m_tps in re.finditer(r"\d+(?:\.\d+)? tok/s", line):
            r_sp.append((m_tps.start(), m_tps.end(), "teal"))
        for m_fin in re.finditer(r"Finished in (\d+(?:\.\d+)?)s", line):
            fv = float(m_fin.group(1))
            ft = "good" if fv < 3.0 else ("teal" if fv < 15.0 else "warn")
            r_sp.append((m_fin.start(), m_fin.end(), ft))
        return surface(line,"muted",w,spans=tuple(r_sp),rail="good" if self.sandbox=="off" else "warn")

    def composer(self,w,state):
        if self._inline_queue_idx is not None and w>=12:
            prefix=f"✎#{self._inline_queue_idx+1} "
        else:
            prefix="› " if w>=7 else ""
        left=safe(self.text[:self.cursor].replace("\n","↵"))
        right=safe(self.text[self.cursor:].replace("\n","↵"))
        cap=max(0,w-3-len(prefix))
        left=tail_cells(left,cap-min(cell_len(right),cap//3))
        content=left+"▏"+fit(right,cap-cell_len(left))
        placeholder = ""
        if not self.text:
            if self.gpu_error:
                if self.window:
                    placeholder = ("/join-instance or /gpu to reconnect, /model, /queue edit, or /exit" if self.held_drafts
                                   else "/join-instance or /gpu to reconnect, /model, or /exit")
                else:
                    placeholder = ("/model to go on, /queue edit or /exit" if self.held_drafts
                                   else "Agent stopped — /model to go on or /exit to close")
            else:
                placeholder = "Message TESolo or type /"
            content += placeholder
        hint=bindings("F2 Lens   Ctrl+P Commands   Alt+E Edit   Alt+J View   Alt+Q Busy   PgUp Scroll   /help",w-2)
        if self.provider:
            hint=first_fit(w-2,"F2 Settings   Ctrl+P Commands   Alt+Q Busy   /model   /effort   /timeout   /help","F2 Settings   Ctrl+P   Alt+Q Busy","Ctrl+P   /help","/help")
        elif self.rental:
            hint=first_fit(w-2,"F2 Settings   Ctrl+P Commands   Alt+Q Busy   /limit   /timeout   PgUp Scroll   /help","F2 Settings   Ctrl+P   Alt+Q Busy","Ctrl+P   /help","/help")
        if self._inline_queue_idx is not None:
            hint=first_fit(w-2,
                "Enter Save edit   ↑↓ Prev/Next   Esc Cancel" if len(self.waiting)>1 else "Enter Save edit   ↓/Esc Cancel",
                "Enter Save   Esc Cancel","Esc")
        elif self.turn and not self.gpu_error:
            if self.enter_busy_mode=="steer":
                hint=first_fit(w-2,
                    "Enter Steer [Alt+Q→Queue]   ↑ Edit queued   /queue" if self.waiting else "Enter Steer [Alt+Q→Queue]   /queue   Ctrl+C Stop",
                    "Enter Steer [Alt+Q→Queue]","Alt+Q→Queue")
            else:
                hint=first_fit(w-2,
                    "Enter Queue [Alt+Q→Steer]   ↑ Edit queued   /queue" if self.waiting else "Enter Queue [Alt+Q→Steer]   /queue   Ctrl+C Stop",
                    "Enter Queue [Alt+Q→Steer]","Alt+Q→Steer")
        if not self.text and self.transcript and not self.scroll:
            pick={"Saved chats":"/resume","Files":"/files"}.get(self.transcript[-1][0])
            if pick and self.controls.actions.picks.get(pick):
                hint=first_fit(w-2,pick+" #1 selects   PgUp scrolls",pick+" #1  ·  PgUp scrolls",pick+" #1")
        if self.menu_items():
            hint=first_fit(w-2,"↑↓ Move   Tab Insert   Enter Select   Esc Close","↑↓ Move   Tab Insert   Esc Close","↑↓  Tab  Esc","Esc")
            if self.text.lower() in ("/files #","/resume #"):
                hint=first_fit(w-2,"↑↓ Move   Enter Select   Esc Back","↑↓  Enter  Esc","Enter")
        if self.text.lower().startswith("/tools list ") and self.tool_catalog is not None:
            hint=(first_fit(w-2,"Type to filter   ↑↓ Move   Enter Details   Esc Close","↑↓  Enter Details  Esc",
                            "Enter Details","Enter") if self.menu_items()
                  else first_fit(w-2,"No matching tools. Try fewer words.","No matches","None"))
        notice=self.status if self.status and time.monotonic()<self.expiry else state.notice
        if self.gpu_error:
            if self.rebind_editor:
                hint=first_fit(w-2,"Instance Manager  ·  Ctrl+C cancel","Ctrl+C cancel")
            elif self.window:
                hint=(first_fit(w-2,"Agent stopped  ·  /join-instance  ·  /gpu  ·  /model  ·  /queue edit N  ·  /exit",
                                "Agent stopped  ·  /join-instance  ·  /gpu  ·  /model  ·  /exit",
                                "/join-instance  ·  /gpu  ·  /model  ·  /exit","/gpu  ·  /model  ·  /exit")
                      if self.held_drafts else
                      first_fit(w-2,"Agent stopped  ·  /join-instance  ·  /gpu  ·  /model  ·  /exit",
                                "/join-instance  ·  /gpu  ·  /model  ·  /exit","/gpu  ·  /model  ·  /exit"))
            else:
                hint=first_fit(w-2,"Agent stopped  ·  /model  ·  /queue edit N  ·  /exit" if self.held_drafts else
                               "Agent stopped  ·  /model  ·  /exit","Agent stopped  ·  /model  ·  /exit")
        in_text = prefix + content
        in_spans = []
        if prefix:
            in_spans.append((0, 1, "bold:bad" if self.gpu_error else "bold:teal"))
        cur_pos = len(prefix) + len(left)
        in_spans.append((cur_pos, cur_pos + 1, "bold:blue"))
        if placeholder:
            in_spans.append((cur_pos + 1, len(in_text), "dim"))
        elif self.text.startswith("/"):
            cmd_end = len(prefix) + len(left.split(" ", 1)[0])
            if cmd_end > len(prefix):
                in_spans.append((len(prefix), min(cur_pos, cmd_end), "bold:blue"))
        comp_rail = ("bad" if self.gpu_error else
                     "good" if (self.turn and self.enter_busy_mode == "steer") else
                     "warn" if (self.turn and self.enter_busy_mode == "queue") else "blue")
        bottom_txt = notice or hint
        bottom_role = "bad" if notice and state.error else "warn" if notice else "muted"
        bottom_spans = (tuple(_card_line_spans(bottom_txt, 0)) if (notice and not state.error)
                        else () if notice else keycap_spans(bottom_txt))
        return [surface(in_text,"focus",w,spans=tuple(in_spans),rail=comp_rail),
                surface(bottom_txt,bottom_role,w,spans=bottom_spans)]

    def queue_rows(self,w,room):
        if not self.waiting or room<1:return []
        # Keep the most recently submitted text in view while tokens arrive.
        # The queue is rendered from its current contents, so edits, removals
        # and delivery can never leave a stale copy in the transcript.
        count=len(self.waiting)
        visible=min(count,room,3)
        lines=[]
        for index in range(count-visible,count):
            label=("↑ Queued" if self.turn else "◐ Paused") if w >= 28 else ("Queued" if self.turn else "Paused")
            if count>1:label+=f" {index+1}/{count}"
            if w<24:label=f"{index+1}/{count}"
            text=" ".join(self.waiting[index].split())
            sp = ((0, len(label), "pill:blue" if self.turn else "pill:warn"),)
            lines.append(surface(label+"  "+text,"accent" if self.turn else "warn",w,spans=sp,rail="blue" if self.turn else "warn"))
        return lines

    def draw(self,w,h):
        rows=self._draw_rows(w,h)
        self._screen_rows=rows
        return rows

    def _draw_rows(self,w,h):
        w,h=max(1,w),max(1,h)
        if self.models.window:
            # The chat stays visible behind it. Unlike the chat it uses the last column, as in TEHarness.
            window,self.models.window=self.models.window,None
            try:behind=self._draw_rows(w,h)
            finally:self.models.window=window
            self.menu_mouse={}
            return window.draw(behind,w+1,h,self.theme)
        self.geometry=(w,h)
        state=self.lens.snapshot() if self.lens else Snapshot({})
        self.too_small=h<9 or w<29
        if self.search is not None:return self.command_rows(w,h)
        if self.too_small:
            self.menu_mouse={}
            if self.focus:
                return ([surface("J-Lens · enlarge terminal","warn",w),surface("Esc returns to chat","muted",w)]
                        +[Row("","space")]*h)[:h]
            composer=self.composer(w,state)
            if not self.menu_fits():
                return (composer+[surface("Enlarge to browse commands","warn",w)]+[Row("","space")]*h)[:h]
            hits=self.menu_items()
            middle=self.menu_rows(w,h,hits) if hits else [self.activity(w,state)]
            room=h-len(middle)-len(composer)
            pending=self.queue_rows(w,room-1)
            return self.transcript_rows(w,room-len(pending))+pending+middle+composer
        if self.focus:
            # The inspector is a different view of the live session, never another client.
            # Leave the answer and activity visible above it at every usable height.
            keep=min(7,h-17) if h>=20 else min(3,max(0,h-15))
            self.focus_top=keep
            if keep:
                rows=self.transcript_rows(w,keep-1)+[self.activity(w,state)]
            else: rows=[]
            menu=self.focus.draw(state,w,h-keep)
            self.last_view=self.focus.view
            return rows+menu
        n=2 if self.tier==0 or h<18 else min(7,max(4,h//4))
        dock=[] if not self.lens else lens_rows(state,self.phase,w,n,self.turn is not None)
        hits=self.menu_items()
        if hits:dock=self.menu_rows(w,h,hits)
        else:self.menu_mouse={}
        cbar=self.context_bar()
        extra=[self._context_strip_row(w,cbar)] if (cbar and h-len(dock)>=8) else []
        room=h-len(dock)-4-len(extra)
        pending=self.queue_rows(w,room-2)
        lines=self.transcript_rows(w,room-len(pending))
        bottom=pending+dock if hits else dock+pending
        return [self.header(w)]+lines+[self.activity(w,state)]+bottom+extra+self.composer(w,state)

    def run(self):
        if not sys.stdin.isatty() or not sys.stdout.isatty():
            raise ValueError("TESolo needs an interactive terminal.")
        fd=sys.stdin.fileno()
        old=termios.tcgetattr(fd) if termios else None
        def styles(colors):
            style=ansi_styles(colors)
            self.theme=_detect_theme_from_style(style)
            style["navtext"]=style["muted"]
            style["backdrop"]=backdrop_style(self.theme)
            return style
        colors=palette(self.appearance)
        style=styles(colors)
        oldrows=[]
        last=None
        if self.lens or (not self.rental and not self.direct and not self.provider and not self.simulation):later(self.online)
        try:self.controls.fire_hook_event(self,"session_start",self.book.id)
        except Exception:pass
        try:
            if tty:tty.setraw(fd)
            sys.stdout.write("\033[?1049h\033[?25l\033[?2004h\033[?1000h\033[?1002h\033[?1006h\033[2J")
            sys.stdout.flush()
            render=True
            had_sel=False
            consecutive_errors=0
            deadline=0.0
            while not self.closed:
                try:
                    self.drain()
                    if self.closed:break
                    if self.controls.interactive:
                        time.sleep(.05)
                        consecutive_errors=0
                        continue
                    if (self.editor and self.editor.interactive) or (self.rebind_editor and self.rebind_editor.interactive):
                        time.sleep(.05)
                        consecutive_errors=0
                        continue
                    now=time.monotonic()
                    dim=terminal_size(fd)
                    sel_active=bool(self._selection)
                    dirty=dim!=last or self.redraw or sel_active or had_sel
                    self.redraw=False
                    if dirty:oldrows=[]
                    if dirty or render or now>=deadline:
                        latest=palette(self.appearance)
                        if latest is not colors:
                            colors=latest
                            style=styles(colors)
                            oldrows=[]
                        rows=self.draw(*dim)
                        margin=self.focus.margin if self.focus and hasattr(self.focus,"margin") else 0
                        out=paint(rows,oldrows,margin,style)
                        if self._selection:
                            out+=_selection_overlay(rows,self._selection)
                        if out:
                            sys.stdout.write("\033[?2026h"+("\033[2J" if dirty else "")+out+"\033[?2026l")
                            sys.stdout.flush()
                        had_sel=bool(self._selection)
                        oldrows=rows
                        last=dim
                        render=False
                        deadline=now+(.12 if self.turn or self.focus else .35)
                    key=read_key(fd,timeout_s=.035 if self.turn else .08)
                    if key:
                        self.key(key)
                        render=not self.pasting
                        # Coalesce fast input (including terminal pastes) into one repaint.
                        for _ in range(256):
                            if (self.closed or self.controls.interactive or (self.editor and self.editor.interactive)
                                    or (self.rebind_editor and self.rebind_editor.interactive)
                                    or (self.focus and not self.pasting) or not select.select([fd],[],[],0)[0]):break
                            key=read_key(fd,timeout_s=0)
                            if not key:break
                            self.key(key)
                            render=not self.pasting
                    consecutive_errors=0
                except Exception as exc:
                    consecutive_errors+=1
                    _log_crash("loop_error",str(exc),exc=exc,app=self)
                    if consecutive_errors>=5:
                        _log_crash("fatal_loop","Too many consecutive UI errors",exc=exc,app=self)
                        raise
                    self._selection=None
                    self.models.window=None
                    if self.focus is not None:
                        self.focus=None
                    oldrows=[]
                    self.redraw=True
                    render=True
                    self.notify("Recovered from a display error (details saved to crashes.log).",8)
                    time.sleep(.05)
        finally:
            try:
                self._sync_client_activity(force_clear=True)
            except Exception:
                pass
            sys.stdout.write("\033[?1006l\033[?1002l\033[?1000l")
            if self.editor:self.editor.close()
            if self.rebind_editor:self.rebind_editor.close()
            if self.turn:
                self.turn.stop()
                self.controls.capture_actions(self)
            if getattr(self,"model_query",None):self.model_query.stop()
            try:
                self.controls.fire_hook_event(self,"session_end",self.book.id)
            except Exception:
                pass
            if self.controls.state.get("fleet_engine")=="v6":
                try:
                    ctx=self.controls.commands(self)
                    ctx.services.stop_v6_hub_sync(ctx)
                except Exception:
                    pass
            if getattr(self,"voice",None):
                try:self.voice.close()
                except Exception:pass
            self.controls.close()
            self.close_tools(wait=True)
            self.close_session_resources()
            self.models.close()
            if self.lens:self.lens.close()
            try:
                if termios and old is not None:termios.tcsetattr(fd,termios.TCSADRAIN,old)
            except Exception:
                pass
            try:
                sys.stdout.write("\033[?2026l\033[?2004l\033[0m\033[?25h\033[?1049l")
                sys.stdout.flush()
            except OSError:
                pass

def rental_settings(raw):
    """Validate the six values supplied by Instance Manager without coercion."""
    capacities=("slots","instance_slots","context","output_limit")
    fields=(*capacities,"timeout","idle_timeout")
    def unique(pairs):
        result=dict(pairs)
        if len(result)!=len(pairs):raise ValueError
        return result
    try:
        values=json.loads(raw,object_pairs_hook=unique)
    except (ValueError,RecursionError):
        raise argparse.ArgumentTypeError("Use one JSON object with no duplicate keys.") from None
    if not isinstance(values,dict) or set(values)!=set(fields):
        raise argparse.ArgumentTypeError("Rental settings require exactly "+", ".join(fields)+".")
    for field in fields:
        value=values[field]
        minimum=1 if field in capacities else 0
        if type(value) is not int or not minimum<=value<=2**53-1:
            raise argparse.ArgumentTypeError(f"{field} must be a whole number from {minimum} through {2**53-1}.")
    return values


class SoloParser(argparse.ArgumentParser):
    def parse_args(self,args=None,namespace=None):
        options=super().parse_args(args,namespace)
        selected = (options.account or []) + ([options.login] if options.login is not None else [])
        if len(selected)>1:self.error("Choose one login.")
        options.account=selected[0] if selected else None
        if options.account is not None and not options.provider:
            self.error("Choose a provider for this login.")
        if options.rental_settings:
            if len(options.rental_settings)!=1:
                self.error("Pass --rental-settings once.")
            if (not options.endpoint or options.provider or options.list or options.list_providers
                    or options.tools_list or options.tools_mcp):
                self.error("--rental-settings is for a rental chat with --endpoint and --model.")
            try:RentalEndpoint.parse(options.endpoint,options.model)
            except ValueError as exc:self.error(str(exc))
            options.rental_settings=options.rental_settings[0]
        if options.timeout is None:
            options.timeout=options.rental_settings["timeout"] if options.rental_settings else 0
        return options


def parser():
    p=SoloParser(prog="tesolo",description="Native TESolo. Use a GPU or a single installed CLI. Ctrl+P shows commands. F2 opens J-Lens or agent settings.")
    p.add_argument("--provider",choices=PROVIDERS,help="Run a single CLI agent without a GPU slot")
    p.add_argument("login",nargs="?",help="Account for the selected CLI")
    p.add_argument("--account",action="append",help="Use one TELogins account or cli for the entire team")
    p.add_argument("--list-models",action="store_true",help="Ask the selected CLI for models and effort levels")
    p.add_argument("--list-accounts",action="store_true",help="Show local CLI and TELogins profiles without starting them")
    p.add_argument("--list-providers",action="store_true",help="Check which CLI programs are installed without starting them")
    p.add_argument("--json",action="store_true",help="Machine-readable provider or tool listing")
    p.add_argument("--tools",metavar="MODE",help="off, minimal, on (default), full or a custom toolset")
    p.add_argument("--toolset",metavar="NAME",help="Select a ToolBuilder custom toolset by name")
    p.add_argument("--knowledge",action="store_true",help="Enable opt-in isolated workspace Knowledge MCP")
    p.add_argument("--knowledge-dir",type=Path,default=None,help=argparse.SUPPRESS)
    p.add_argument("--knowledge-config",default=None,help=argparse.SUPPRESS)
    p.add_argument("--fra",action="store_true",default=False,help="Enable opt-in remote connected-computer FRA tools")
    p.add_argument("--fleet",action="store_true",help="Enable opt-in isolated workspace Fleet connector")
    browser_group=p.add_mutually_exclusive_group()
    browser_group.add_argument("--browser",dest="browser",action="store_true",default=None,help="Enable opt-in browser tools")
    browser_group.add_argument("--no-browser",dest="browser",action="store_false",default=None,help="Disable browser tools")
    api_only_group=p.add_mutually_exclusive_group()
    api_only_group.add_argument("--api-only",dest="api_only",action="store_true",default=True,
                                help="Run CLI providers in stripped API-only mode with TESolo unified MCP tools (default)")
    api_only_group.add_argument("--no-api-only",dest="api_only",action="store_false",
                                help="Allow vendor CLI native built-in tools and project auto-loaders")
    p.add_argument("--raw",action="store_true",help="Enable bare-metal raw mode (strips CLI bloat, routes via lean MCP)")
    listing=p.add_mutually_exclusive_group()
    listing.add_argument("--tools-list",action="store_true",help="Show modes, or list the tools of --tools MODE")
    listing.add_argument("--tools-mcp",action="store_true",help="Serve the selected toolset over stdio")
    p.add_argument("--timeout",type=timeout_seconds,metavar="SECONDS",help="Turn timeout in seconds. Overrides the preset. Use 0 for no timer.")
    endpoint=p.add_mutually_exclusive_group()
    endpoint.add_argument("--port",type=int,choices=PORTS,help="Private local inference slot")
    endpoint.add_argument("--endpoint",help="Private rental tunnel, http://127.0.0.1:PORT/v1")
    endpoint.add_argument("--direct","--api-url",dest="direct",
                          help="Standalone or remote OpenAI-compatible URL (https://host/v1, http://host:port/v1, or unix:///path.sock)")
    p.add_argument("--api-key-env",default="",metavar="ENV_VAR",
                   help="Environment variable holding the Bearer API key for --direct / --api-url")
    p.add_argument("--context-window",type=int,help="Context window token limit for --direct endpoints (auto-probed via /props if omitted)")
    p.add_argument("--preserve-reasoning",action="store_true",help="Preserve intra-turn reasoning_content across tool calls on --direct endpoints")
    p.add_argument("--vision",action="store_true",default=None,help="Force multimodal image attachment delivery on direct/local model endpoints (auto-detected via /props otherwise)")
    p.add_argument("--rental-settings",action="append",type=rental_settings,metavar="JSON",
                   help="Instance Manager launch settings for this rental. F2 shows the selected preset.")
    p.add_argument("--chat-only",action="store_true",help="Use a rental without workspace tools")
    p.add_argument("--model",help="Model ID. A CLI uses its own default if omitted")
    p.add_argument("--workspace",type=Path,help="Working directory for CLI agents and ToolsEngine")
    p.add_argument("--effort",help="Reasoning effort. A CLI uses its own default if omitted")
    def _priority_arg(raw):
        try:return normalize_priority(raw)
        except ValueError as exc:raise argparse.ArgumentTypeError(str(exc)) from None
    p.add_argument("--priority",type=_priority_arg,default=None,
                   help="GPU scheduling priority tier: user (default), doctor, or fleet")
    def count(raw):
        value=_design["parse_reply_tokens"](raw)
        if value is None:raise argparse.ArgumentTypeError("Choose a positive token count such as 16K.")
        return value
    p.add_argument("--limit","--output-limit",type=count,help="Reply tokens per call. Defaults to the GPU preset.")
    p.add_argument("--budget",type=int,help="Optional thinking token budget within the total limit")
    group=p.add_mutually_exclusive_group()
    group.add_argument("--ephemeral",action="store_true",help="Do not save a TESolo transcript. Provider CLIs may retain their own history")
    group.add_argument("--resume",metavar="ID",help="Continue a native chat")
    p.add_argument("--persistent",action="store_true",help="Persistent mode: save turns to a durable store, cache tool receipts by content hash, and resume prior context across restarts. Opt-in; default behavior is unchanged.")
    group.add_argument("--list",action="store_true",help="List native chat IDs")
    return p

def main():
    os.umask(0o077)
    def interrupted(signum,frame):
        raise SystemExit(128+signum)
    if hasattr(signal,"SIGHUP"): signal.signal(signal.SIGHUP,interrupted)
    signal.signal(signal.SIGTERM,interrupted)
    if len(sys.argv)>1 and sys.argv[1] in ("--toolbuilder","toolbuilder"):
        import tesolo_toolbuilder as tb
        try:
            rc,out=tb.run_cli(sys.argv[2:])
            if out:print(out)
            raise SystemExit(rc)
        except ValueError as exc:
            print(f"error: {exc}",file=sys.stderr)
            raise SystemExit(2)
    if any(arg in ("--tools-mcp","--tools-list") for arg in sys.argv[1:]):
        return run_cli(None)
    try:
        window=Window.current()
    except ValueError as exc:
        parser().error(str(exc))
    window_ref=[window]
    try:
        return run_cli(window,window_ref=window_ref)
    finally:
        current=window_ref[0]
        if current and not current.release():
            print("Instance Manager could not confirm release. Check instance-manager status.",file=sys.stderr)

def pick_login(provider):
    choices = logins(provider)
    if len(choices) == 1:
        return "cli"
    default = "auto" if has_telogins(provider) else "cli"
    print(f"◈ TESolo  ·  {PROVIDERS[provider][0]}  ·  Choose one login (or auto for TELogins)")
    for number, (key, item) in enumerate(choices.items(), 1):
        print(f"  {number}  {key:<24}  {item.source}  ·  {item.command}  ·  {item.status()}")
    while True:
        try:
            answer = input(f"Login name or number [{default}]  ·  q to cancel  › ").strip() or default
        except (KeyboardInterrupt, EOFError):
            return None
        if answer in ("auto", "telogins") and has_telogins(provider):
            return "auto"
        if answer in choices:
            return answer
        if answer == "q":
            return None
        if re.fullmatch("[0-9]{1,4}", answer) and 1 <= int(answer) <= len(choices):
            return list(choices)[int(answer)-1]
        print("Choose a listed login.")


def run_cli(window,*,window_ref=None):
    p=parser()
    args=p.parse_args()
    try:
        if args.tools_list or args.tools_mcp:
            try:return toolsets.run_cli(args)
            except OSError:p.error("Cannot open the requested workspace or toolset.")
        if args.list_models:
            if not args.provider:p.error("Choose --provider for --list-models.")
            rows=ModelQuery(Provider.from_args(args)).read()
            if args.json:print(json.dumps([vars(row) for row in rows]))
            else:
                for row in rows:
                    print("*" if row.default else " ",row.name," · ",", ".join(row.efforts) or "auto")
            return
        if args.list_accounts:
            rows=[dict(provider=name,account=key,source=item.source,command=item.command,status=item.status())
                  for name in ([args.provider] if args.provider else PROVIDERS)
                  for key,item in logins(name).items()]
            if args.json:
                print(json.dumps(rows))
            else:
                for row in rows:
                    print("{provider:<8} {account:<24} {source:<10} {command:<8} {status}".format(**row))
            return
        if window:window.bind(args)
        elif (not (args.provider or args.endpoint or args.direct or args.list or args.list_providers)
              and any(os.environ.get(k) for k in ("TESOLO_WINDOW_PID","TESOLO_ALLOCATION_ID",
                                                  "TESOLO_INSTANCE_SLOT","TESOLO_INSTANCE_TARGET","TESOLO_INSTANCE_ENDPOINT"))):
            p.error("Missing or inherited GPU binding. Open a new TESolo window for the selected GPU.")
        if args.endpoint:
            RentalEndpoint.parse(args.endpoint,args.model)
            if args.effort or args.budget:
                p.error("Use --limit for a rental model. It controls its own reasoning settings.")
        if args.direct:
            DirectEndpoint.parse(args.direct,args.model,context_window=args.context_window,
                                 preserve_reasoning=args.preserve_reasoning,api_key_env=args.api_key_env)
    except ValueError as exc:
        p.error(str(exc))
    if args.provider and (args.port or args.endpoint or args.direct):
        p.error("Choose a CLI provider or a GPU endpoint.")
    if args.chat_only and (not args.endpoint or args.workspace):
        p.error("Chat only requires a rental endpoint without workspace tools.")
    if args.list_providers:
        entries=provider_status()
        if args.json:
            print(json.dumps(entries))
        else:
            for name,value in entries.items():
                print(f"{name:<8} {value['command']:<8} {'installed' if value['available'] else 'missing'}")
        return
    if args.json:p.error("Use --json with --list-models, --list-accounts, --list-providers or --tools-list.")
    if args.provider:
        if args.budget is not None or args.limit is not None:
            p.error("The selected CLI controls its token budget. Use --effort for reasoning effort.")
    elif args.effort and args.effort.lower() not in (*EFFORTS,"persistent","autonomous+"):
        p.error("Choose off, low, medium, high, xhigh or persistent for a GPU slot.")
    default_limit=8192 if (args.direct or args.endpoint) else (runtime.output_limit(args.port or 18100) or 8192)
    if args.budget is not None and not 0<args.budget<(args.limit or default_limit):
        p.error("Choose a positive budget below the reply limit.")
    if args.list:
        for key,date in Archive.saved(chat_root("direct" if args.direct else "rentals" if args.endpoint else args.provider)):
            print(key,date)
        return
    app=None
    try:
        if (args.provider and args.account is None and not args.resume
                and sys.stdin.isatty() and sys.stdout.isatty()):
            args.account=pick_login(args.provider)
            if not args.account:return
        app=App(args)
        handoff=os.environ.pop("TESOLO_HOTLOAD_FD",None)
        if handoff is not None:
            with os.fdopen(int(handoff),"rb") as fp:app.restore_hotload(json.load(fp))
        def close(signum,frame):
            app._signal_received=signum
            app.closed=True
        if hasattr(signal,"SIGHUP"): signal.signal(signal.SIGHUP,close)
        signal.signal(signal.SIGTERM,close)
        app.run()
        if getattr(app,"_signal_received",None):
            _log_crash("signal",f"Received signal {app._signal_received}",app=app)
        if getattr(app,"reload_plan",None):app.hotload()
        if app.gpu_error:
            _log_crash("gpu_exit",app.gpu_error,app=app)
            p.exit(1,"TESolo · "+safe(app.gpu_error)+"\n")
    except (ValueError,OSError) as exc:
        _log_crash("fatal_exit",str(exc),exc=exc,app=app)
        p.error(safe(exc))
    except Exception as exc:
        _log_crash("fatal_exit",str(exc),exc=exc,app=app)
        p.exit(1,"TESolo · Unexpected error ("+safe(type(exc).__name__)+"; see crashes.log).\n")
    finally:
        if window_ref is not None and app is not None:window_ref[0]=app.models.held()

if __name__=="__main__":
    main()
