"""TESolo /voice command controller (local zero-GPU Whisper + Piper/Kokoro CPU)."""
from __future__ import annotations

import json
import os
import queue
import subprocess
import sys
import threading
import time
from pathlib import Path

import importlib.util

def _resolve_voice_worker_path() -> Path:
    env_p = os.environ.get("TE_VOICE_WORKER_PATH", "").strip()
    if env_p:
        cand = Path(env_p).expanduser()
        if cand.is_file():
            return cand.resolve()
    here = Path(__file__).resolve().parent
    for cand in (
        here.parent / "server" / "lib" / "te-voice-worker.py",
        here.parent / "repo" / "server" / "lib" / "te-voice-worker.py",
        here.parent.parent / "repo" / "server" / "lib" / "te-voice-worker.py",
        here / "te-voice-worker.py",
        here / "te_voice_worker.py",
    ):
        if cand.is_file():
            return cand.resolve()
    return here.parent / "server" / "lib" / "te-voice-worker.py"


_VOICE_WORKER_MOD = None


def _load_voice_worker():
    global _VOICE_WORKER_MOD
    if _VOICE_WORKER_MOD is not None:
        return _VOICE_WORKER_MOD
    script = _resolve_voice_worker_path()
    if script.is_file():
        spec = importlib.util.spec_from_file_location("te_voice_worker", str(script))
        if spec and spec.loader:
            mod = importlib.util.module_from_spec(spec)
            sys.modules["te_voice_worker"] = mod
            spec.loader.exec_module(mod)
            _VOICE_WORKER_MOD = mod
            return mod
    return None


_vw = _load_voice_worker()
DEFAULT_KOKORO_VOICE = getattr(_vw, "DEFAULT_KOKORO_VOICE", "af_heart")
DEFAULT_PIPER_VOICE = getattr(_vw, "DEFAULT_PIPER_VOICE", "en_US-lessac-medium")
DEFAULT_STT_MODEL = getattr(_vw, "DEFAULT_STT_MODEL", "tiny.en")
DEFAULT_TTS_ENGINE = getattr(_vw, "DEFAULT_TTS_ENGINE", "piper")
DEFAULT_TTS_SPEED = getattr(_vw, "DEFAULT_TTS_SPEED", 1.0)
KNOWN_KOKORO_VOICES = getattr(_vw, "KNOWN_KOKORO_VOICES", ("af_heart",))
KNOWN_WHISPER_MODELS = getattr(_vw, "KNOWN_WHISPER_MODELS", ("tiny.en", "base.en", "small.en"))
PIPER_VOICES = getattr(_vw, "PIPER_VOICES", {"en_US-lessac-medium": "en_US-lessac-medium"})


def voice_home() -> Path:
    if _vw is not None and hasattr(_vw, "voice_home"):
        return _vw.voice_home()
    xdg = os.environ.get("XDG_DATA_HOME", "").strip()
    base = Path(xdg).expanduser() if xdg else (Path.home() / ".local" / "share")
    return base / "toolsenabled" / "voice"


def check_installation(*args, **kwargs):
    if _vw is not None and hasattr(_vw, "check_installation"):
        return _vw.check_installation(*args, **kwargs)
    return {"ok": False, "installed": False, "error": "Voice worker not found."}


def sanitize_for_speech(text: str) -> str:
    if _vw is not None and hasattr(_vw, "sanitize_for_speech"):
        return _vw.sanitize_for_speech(text)
    return " ".join(str(text or "").split())

VOICE_SLASH_COMMANDS = (
    "/voice",
    "/voice live",
    "/voice duplex",
    "/voice dictate",
    "/voice on",
    "/voice off",
    "/voice mute",
    "/voice unmute",
    "/voice tts on",
    "/voice tts off",
    "/voice engine piper",
    "/voice engine kokoro",
    "/voice barge-in on",
    "/voice barge-in off",
    "/voice voice ",
    "/voice speed ",
    "/voice model ",
    "/voice setup",
    "/voice status",
)


def parse_voice_command(arg: str) -> dict:
    raw = str(arg or "").strip()
    if not raw:
        return {"action": "toggle"}
    parts = raw.split()
    head = parts[0].lower()
    tail = " ".join(parts[1:]).strip()
    tail_l = tail.lower()

    if head in ("toggle",):
        return {"action": "toggle"}
    if head in ("on", "start", "live", "duplex"):
        return {"action": "start", "mode": "duplex"}
    if head in ("dictate", "dictation", "record"):
        return {"action": "start", "mode": "dictate"}
    if head in ("off", "stop", "end", "disable"):
        return {"action": "stop"}
    if head in ("mute",):
        return {"action": "mute", "muted": True}
    if head in ("unmute",):
        return {"action": "mute", "muted": False}
    if head in ("quiet", "shh", "silence", "skip"):
        return {"action": "cancel_speech"}
    if head in ("status", "info"):
        return {"action": "status"}
    if head in ("setup", "install"):
        return {"action": "setup", "stt_model": tail or None}
    if head in ("voices",):
        return {"action": "list_voices"}
    if head in ("engine", "tts-engine"):
        if tail_l in ("piper", "kokoro"):
            return {"action": "set_engine", "engine": tail_l}
        return {"action": "error", "message": "Use /voice engine piper (fast laptop CPU) | kokoro (Kokoro-82M)"}
    if head in ("tts", "speak", "output"):
        if tail_l in ("on", "true", "1", "enable"):
            return {"action": "tts", "enabled": True}
        if tail_l in ("off", "false", "0", "disable"):
            return {"action": "tts", "enabled": False}
        if not tail_l or tail_l == "toggle":
            return {"action": "tts", "enabled": None}
        return {"action": "error", "message": "Use /voice tts on | off | toggle"}
    if head in ("barge-in", "bargein", "barge", "interrupt-voice"):
        if tail_l in ("on", "true", "1", "enable"):
            return {"action": "barge_in", "enabled": True}
        if tail_l in ("off", "false", "0", "disable"):
            return {"action": "barge_in", "enabled": False}
        if not tail_l or tail_l == "toggle":
            return {"action": "barge_in", "enabled": None}
        return {"action": "error", "message": "Use /voice barge-in on | off"}
    if head in ("voice", "speaker"):
        if not tail:
            return {"action": "list_voices"}
        return {"action": "set_voice", "voice": tail}
    if head in ("speed", "rate"):
        try:
            spd = float(tail)
        except (TypeError, ValueError):
            return {"action": "error", "message": "Use /voice speed <0.5..2.0> (e.g. /voice speed 1.1)"}
        if not 0.5 <= spd <= 2.0:
            return {"action": "error", "message": "Voice speed must be between 0.5 and 2.0."}
        return {"action": "set_speed", "speed": round(spd, 2)}
    if head in ("model", "stt"):
        if not tail:
            return {"action": "error", "message": f"Whisper models: {', '.join(KNOWN_WHISPER_MODELS)}"}
        return {"action": "set_model", "stt_model": tail}
    return {
        "action": "error",
        "message": "Use /voice [live|duplex|dictate|off|mute|unmute|tts on|off|engine piper|kokoro|voice NAME|speed N|model NAME|barge-in on|off|setup|status]",
    }


def _worker_script_path() -> Path:
    return _resolve_voice_worker_path()


def _config_path(root: Path | None = None) -> Path:
    return (root or voice_home()) / "config.json"


def load_voice_prefs(root: Path | None = None) -> dict:
    p = _config_path(root)
    try:
        data = json.loads(p.read_text("utf-8"))
        if isinstance(data, dict):
            return data
    except Exception:
        pass
    return {}


def save_voice_prefs(prefs: dict, root: Path | None = None) -> None:
    p = _config_path(root)
    try:
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_name(f".config-{os.getpid()}-{time.time_ns()}.tmp")
        tmp.write_text(json.dumps(prefs, indent=2, sort_keys=True) + "\n", "utf-8")
        os.replace(tmp, p)
    except OSError:
        pass


class VoiceController:
    """Manages the local zero-GPU CPU voice worker for TESolo."""

    def __init__(self, *, worker_script: Path | None = None, root: Path | None = None):
        prefs = load_voice_prefs(root)
        self.root = root
        self.worker_script = worker_script or _worker_script_path()
        self.active = False
        self.mode = str(prefs.get("mode") or "duplex")
        if self.mode not in ("duplex", "dictate"):
            self.mode = "duplex"
        self.phase = "idle"
        self.muted = False
        self.tts_enabled = bool(prefs.get("tts_enabled", True))
        self.tts_engine = str(prefs.get("tts_engine") or DEFAULT_TTS_ENGINE)
        if self.tts_engine not in ("piper", "kokoro"):
            self.tts_engine = DEFAULT_TTS_ENGINE
        self.barge_in = bool(prefs.get("barge_in", False))
        default_voice = DEFAULT_KOKORO_VOICE if self.tts_engine == "kokoro" else DEFAULT_PIPER_VOICE
        self.voice = str(prefs.get("voice") or default_voice)
        self.speed = float(prefs.get("speed") or DEFAULT_TTS_SPEED)
        self.stt_model = str(prefs.get("stt_model") or DEFAULT_STT_MODEL)
        self.audio_in: str | None = None
        self.audio_out: str | None = None
        self.setup_running = False
        self.setup_note = ""
        self.last_error = ""

        self._proc: subprocess.Popen | None = None
        self._reader: threading.Thread | None = None
        self._setup_thread: threading.Thread | None = None
        self._events: queue.Queue = queue.Queue()
        self._lock = threading.Lock()
        self._start_after_setup: str | None = None

    def _save_prefs(self) -> None:
        save_voice_prefs({
            "mode": self.mode,
            "tts_enabled": self.tts_enabled,
            "tts_engine": self.tts_engine,
            "barge_in": self.barge_in,
            "voice": self.voice,
            "speed": self.speed,
            "stt_model": self.stt_model,
        }, self.root)

    def _spawn_worker(self) -> bool:
        with self._lock:
            if self._proc is not None and self._proc.poll() is None:
                return True
            env = dict(os.environ)
            if self.root is not None:
                env["TE_VOICE_HOME"] = str(self.root)
            try:
                proc = subprocess.Popen(
                    [sys.executable, "-EsB", str(self.worker_script)],
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                    bufsize=1,
                    env=env,
                )
            except Exception as exc:
                self.last_error = f"Could not launch voice worker: {exc}"
                return False
            self._proc = proc
            self._reader = threading.Thread(target=self._read_loop, args=(proc,), name="tesolo-voice-io", daemon=True)
            self._reader.start()
            return True

    def _read_loop(self, proc: subprocess.Popen) -> None:
        assert proc.stdout is not None
        for line in proc.stdout:
            s = line.strip()
            if not s:
                continue
            try:
                evt = json.loads(s)
            except json.JSONDecodeError:
                continue
            if isinstance(evt, dict):
                self._events.put(evt)
        rc = proc.wait()
        if self.active:
            err = ""
            try:
                err = (proc.stderr.read() or "").strip() if proc.stderr else ""
            except Exception:
                pass
            self._events.put({
                "event": "worker_exit",
                "returncode": rc,
                "stderr": err[-400:] if err else "",
            })

    def _send(self, payload: dict) -> bool:
        with self._lock:
            proc = self._proc
            if proc is None or proc.poll() is not None or proc.stdin is None:
                return False
            try:
                proc.stdin.write(json.dumps(payload, ensure_ascii=False) + "\n")
                proc.stdin.flush()
                return True
            except OSError:
                return False

    def start(self, mode: str = "duplex") -> str:
        mode = "dictate" if mode == "dictate" else "duplex"
        st = check_installation(self.root)
        if not st.get("ready"):
            self._start_after_setup = mode
            return self.start_setup()
        if not self._spawn_worker():
            return self.last_error or "Voice worker could not start."
        self.mode = mode
        self.active = True
        self.muted = False
        self.tts_enabled = True if mode == "duplex" else False
        self.phase = "loading"
        self.last_error = ""
        self._save_prefs()
        self._send({
            "cmd": "start",
            "mode": self.mode,
            "tts_engine": self.tts_engine,
            "voice": self.voice,
            "speed": self.speed,
            "stt_model": self.stt_model,
            "tts_enabled": self.tts_enabled,
            "barge_in": self.barge_in,
            "muted": self.muted,
        })
        if self.mode == "duplex":
            return f"Starting duplex voice (Whisper {self.stt_model} + {self.tts_engine} {self.voice}, CPU)…"
        return f"Starting voice dictation (Whisper {self.stt_model}, CPU)…"

    def stop(self) -> str:
        was_active = self.active
        self.active = False
        self.phase = "idle"
        self._start_after_setup = None
        self._send({"cmd": "stop"})
        self._terminate_worker()
        return "Voice mode off." if was_active else "Voice mode is already off."

    def _terminate_worker(self) -> None:
        with self._lock:
            proc = self._proc
            self._proc = None
        if proc is None:
            return
        try:
            if proc.stdin and not proc.stdin.closed:
                proc.stdin.write(json.dumps({"cmd": "shutdown"}) + "\n")
                proc.stdin.flush()
                proc.stdin.close()
        except OSError:
            pass
        try:
            proc.wait(timeout=1.2)
        except subprocess.TimeoutExpired:
            try:
                proc.terminate()
                proc.wait(timeout=0.8)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass

    def start_setup(self, stt_model: str | None = None) -> str:
        if self.setup_running:
            return self.setup_note or "Voice setup is already running…"
        target_model = stt_model or self.stt_model
        self.setup_running = True
        self.setup_note = f"Installing local CPU voice (Whisper {target_model} + Piper & Kokoro-82M)…"

        def _worker():
            env = dict(os.environ)
            if self.root is not None:
                env["TE_VOICE_HOME"] = str(self.root)
            try:
                proc = subprocess.Popen(
                    [sys.executable, "-EsB", str(self.worker_script), "--setup", "--stt-model", target_model],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    text=True,
                    bufsize=1,
                    env=env,
                )
                assert proc.stdout is not None
                for line in proc.stdout:
                    s = line.strip()
                    if not s:
                        continue
                    try:
                        evt = json.loads(s)
                        if isinstance(evt, dict):
                            self._events.put(evt)
                    except json.JSONDecodeError:
                        pass
                rc = proc.wait()
                if rc != 0:
                    self._events.put({"event": "setup_failed", "message": f"Voice setup failed (exit {rc})."})
            except Exception as exc:
                self._events.put({"event": "setup_failed", "message": f"Voice setup error: {exc}"})

        self._setup_thread = threading.Thread(target=_worker, name="tesolo-voice-setup", daemon=True)
        self._setup_thread.start()
        return self.setup_note

    def speak_reply(self, text: str, turn_id: str = "") -> None:
        if not self.active or self.mode != "duplex" or not self.tts_enabled:
            return
        cleaned = sanitize_for_speech(text)
        if not cleaned:
            return
        self._send({"cmd": "speak", "text": cleaned, "turn_id": turn_id})

    def cancel_speech(self) -> None:
        if self.active:
            self._send({"cmd": "cancel_speech"})

    def status_summary(self) -> str:
        st = check_installation(self.root)
        state_lbl = self.phase if self.active else ("installing" if self.setup_running else "off")
        mode_lbl = self.mode if self.active else f"default={self.mode}"
        tts_lbl = f"{self.tts_engine} ({self.voice} @ {self.speed:.2f}x)" if self.tts_enabled else "TTS off"
        ready_lbl = "ready" if st.get("ready") else "not installed (run /voice setup)"
        audio_lbl = f"in={st.get('audio_in') or 'none'}, out={st.get('audio_out') or 'none'}"
        return (
            f"Voice {state_lbl} · {mode_lbl} · STT Whisper {self.stt_model} (CPU) · {tts_lbl} · "
            f"barge-in {'on' if self.barge_in else 'off'} · {audio_lbl} · {ready_lbl}"
        )

    def badge(self) -> str:
        if self.setup_running:
            return "VOICE SETUP"
        if not self.active:
            return ""
        if self.muted or self.phase == "muted":
            return "VOICE MUTED"
        if self.phase == "speaking":
            return "SPEAKING"
        if self.phase == "speech":
            return "HEARING"
        if self.phase == "transcribing":
            return "TRANSCRIBING"
        if self.phase == "loading":
            return "VOICE LOADING"
        return "VOICE DICTATE" if self.mode == "dictate" else "VOICE LIVE"

    def handle_command(self, arg: str) -> str:
        parsed = parse_voice_command(arg)
        act = parsed["action"]
        if act == "error":
            return parsed["message"]
        if act == "toggle":
            return self.stop() if self.active else self.start("duplex")
        if act == "start":
            if self.active and self.mode == parsed["mode"]:
                return f"Voice {self.mode} is already active ({self.phase})."
            if self.active:
                self.mode = parsed["mode"]
                self.tts_enabled = self.mode == "duplex"
                self._save_prefs()
                self._send({"cmd": "set_mode", "mode": self.mode, "tts_enabled": self.tts_enabled})
                return f"Voice switched to {self.mode} mode."
            return self.start(parsed["mode"])
        if act == "stop":
            return self.stop()
        if act == "mute":
            self.muted = bool(parsed["muted"])
            if self.active:
                self._send({"cmd": "mute", "muted": self.muted})
            return "Voice microphone muted." if self.muted else "Voice microphone unmuted."
        if act == "cancel_speech":
            self.cancel_speech()
            return "Stopped speaking."
        if act == "set_engine":
            self.tts_engine = parsed["engine"]
            if self.tts_engine == "kokoro" and self.voice not in KNOWN_KOKORO_VOICES:
                self.voice = DEFAULT_KOKORO_VOICE
            elif self.tts_engine == "piper" and self.voice not in PIPER_VOICES:
                self.voice = DEFAULT_PIPER_VOICE
            self._save_prefs()
            if self.active:
                self._send({"cmd": "set_tts", "tts_engine": self.tts_engine, "voice": self.voice})
            return f"TTS engine set to {self.tts_engine} ({self.voice})."
        if act == "tts":
            self.tts_enabled = (not self.tts_enabled) if parsed["enabled"] is None else bool(parsed["enabled"])
            self._save_prefs()
            if self.active:
                self._send({"cmd": "set_tts", "enabled": self.tts_enabled})
            return f"Voice output ({self.tts_engine} TTS) on." if self.tts_enabled else "Voice output (TTS) off."
        if act == "barge_in":
            self.barge_in = (not self.barge_in) if parsed["enabled"] is None else bool(parsed["enabled"])
            self._save_prefs()
            if self.active:
                self._send({"cmd": "set_tts", "barge_in": self.barge_in})
            return (
                "Voice barge-in on (use headphones to avoid echo)."
                if self.barge_in
                else "Voice barge-in off (mic pauses while agent speaks)."
            )
        if act == "list_voices":
            return (
                f"Engine: {self.tts_engine} · voice: {self.voice} ({self.speed:.2f}x) · "
                f"Piper: {', '.join(PIPER_VOICES.keys())} · Kokoro: {', '.join(KNOWN_KOKORO_VOICES[:8])}…"
            )
        if act == "set_voice":
            v = parsed["voice"]
            self.voice = v
            if v in KNOWN_KOKORO_VOICES:
                self.tts_engine = "kokoro"
            elif v in PIPER_VOICES:
                self.tts_engine = "piper"
            self._save_prefs()
            if self.active:
                self._send({"cmd": "set_tts", "tts_engine": self.tts_engine, "voice": self.voice})
            return f"Voice set to {self.voice} ({self.tts_engine})."
        if act == "set_speed":
            self.speed = parsed["speed"]
            self._save_prefs()
            if self.active:
                self._send({"cmd": "set_tts", "speed": self.speed})
            return f"Voice speed set to {self.speed:.2f}x."
        if act == "set_model":
            self.stt_model = parsed["stt_model"]
            self._save_prefs()
            if self.active:
                return self.start(self.mode)
            return f"Whisper STT model set to {self.stt_model}."
        if act == "setup":
            return self.start_setup(parsed.get("stt_model"))
        if act == "status":
            return self.status_summary()
        return self.status_summary()

    def drain(self, app) -> bool:
        """Drain worker events into the TESolo app. Returns True if UI should redraw."""
        dirty = False
        while True:
            try:
                evt = self._events.get_nowait()
            except queue.Empty:
                break
            dirty = True
            kind = evt.get("event")
            if kind == "state":
                self.phase = str(evt.get("phase") or self.phase)
                self.mode = str(evt.get("mode") or self.mode)
                self.muted = bool(evt.get("muted", self.muted))
                if evt.get("tts_engine"):
                    self.tts_engine = str(evt["tts_engine"])
                if evt.get("voice"):
                    self.voice = str(evt["voice"])
            elif kind == "ready":
                self.audio_in = evt.get("audio_in")
                self.audio_out = evt.get("audio_out")
                if evt.get("tts_engine"):
                    self.tts_engine = str(evt["tts_engine"])
                if evt.get("voice"):
                    self.voice = str(evt["voice"])
                self.phase = "muted" if self.muted else "listening"
                label = "duplex (input+output)" if self.mode == "duplex" else "dictate (input→draft)"
                app.notify(
                    f"Voice ready · {label} · Whisper {self.stt_model} + {self.tts_engine} {self.voice} (CPU)",
                    5,
                )
            elif kind == "transcript":
                text = str(evt.get("text") or "").strip()
                mode = str(evt.get("mode") or self.mode)
                if not text:
                    continue
                if mode == "dictate":
                    before = app.text[: app.cursor]
                    after = app.text[app.cursor :]
                    sep_l = " " if before and not before[-1].isspace() else ""
                    sep_r = " " if after and not after[0].isspace() else ""
                    inserted = f"{sep_l}{text}{sep_r}"
                    app.text = before + inserted + after
                    app.cursor = len(before) + len(inserted)
                    app.notify(f"Dictated ({evt.get('stt_ms', 0)}ms) · review & press Enter", 4)
                else:
                    self.cancel_speech()
                    if hasattr(app, "submit_voice_prompt"):
                        app.submit_voice_prompt(text)
                    else:
                        app.command(text)
            elif kind == "barge_in":
                app.notify("Voice interrupted — listening…", 2)
            elif kind == "setup_progress":
                pct = evt.get("percent")
                label = evt.get("label") or evt.get("message") or "Downloading voice models…"
                self.setup_note = f"Voice setup: {label} ({pct}%)" if pct is not None else f"Voice setup: {label}"
                app.notify(self.setup_note, 6)
            elif kind == "setup_done":
                self.setup_running = False
                self.setup_note = ""
                if evt.get("ready"):
                    pending = self._start_after_setup
                    self._start_after_setup = None
                    if pending:
                        msg = self.start(pending)
                        app.notify(f"Voice setup complete. {msg}", 5)
                    else:
                        app.notify("Voice setup complete (Whisper + Piper/Kokoro CPU ready). Run /voice to start.", 5)
                else:
                    app.notify("Voice setup finished, but models or packages are still missing.", 6)
            elif kind == "setup_failed":
                self.setup_running = False
                self.setup_note = ""
                self._start_after_setup = None
                self.last_error = str(evt.get("message") or "Voice setup failed.")
                app.notify(self.last_error, 8)
            elif kind == "error":
                self.last_error = str(evt.get("message") or "Voice error.")
                app.notify(self.last_error, 6)
            elif kind == "worker_exit":
                if self.active:
                    self.active = False
                    self.phase = "idle"
                    detail = evt.get("stderr") or f"exit {evt.get('returncode')}"
                    self.last_error = f"Voice worker stopped: {detail}"
                    app.notify(self.last_error, 6)
        return dirty

    def close(self) -> None:
        self.active = False
        self.phase = "idle"
        self._terminate_worker()
