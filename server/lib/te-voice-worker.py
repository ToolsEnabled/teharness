"""Local zero-GPU CPU voice worker for TESolo and TEHarness.

Runs Whisper (faster-whisper int8 CPU) for speech-to-text and Piper ONNX
(default, faster-than-real-time on laptop CPUs) or Kokoro-82M ONNX int8
(optional higher-expressiveness engine) for text-to-speech with local client
audio I/O. Communicates over newline-delimited JSON on stdin/stdout so both
Python (TESolo) and Node.js (TEHarness TUI & Web) drive the exact same engine.
"""
from __future__ import annotations

import base64
import io
import json
import math
import os
import platform
import queue
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import wave
from pathlib import Path

SAMPLE_RATE_IN = 16000
SAMPLE_RATE_OUT_PIPER = 22050
SAMPLE_RATE_OUT_KOKORO = 24000
FRAME_MS = 30
FRAME_SAMPLES = int(SAMPLE_RATE_IN * FRAME_MS / 1000)  # 480 samples = 960 bytes
FRAME_BYTES = FRAME_SAMPLES * 2

DEFAULT_STT_MODEL = "tiny.en"
DEFAULT_TTS_ENGINE = "piper"  # piper (fast laptop CPU) | kokoro (higher expressiveness)
DEFAULT_PIPER_VOICE = "en_US-lessac-medium"
DEFAULT_KOKORO_VOICE = "af_heart"
DEFAULT_TTS_SPEED = 1.05

PIPER_VOICES = {
    "en_US-lessac-medium": (
        "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/lessac/medium/en_US-lessac-medium.onnx",
        "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/lessac/medium/en_US-lessac-medium.onnx.json",
    ),
    "en_US-amy-medium": (
        "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/amy/medium/en_US-amy-medium.onnx",
        "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/amy/medium/en_US-amy-medium.onnx.json",
    ),
    "en_US-ryan-medium": (
        "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/ryan/medium/en_US-ryan-medium.onnx",
        "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/ryan/medium/en_US-ryan-medium.onnx.json",
    ),
}

KOKORO_RELEASE_BASE = (
    "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0"
)
KOKORO_MODEL_FILENAME = "kokoro-v1.0.int8.onnx"
KOKORO_VOICES_FILENAME = "voices-v1.0.bin"

KNOWN_KOKORO_VOICES = (
    "af_heart", "af_bella", "af_sarah", "af_nicole", "af_nova", "af_sky",
    "af_alloy", "af_aoede", "af_jessica", "af_kore", "af_river",
    "am_adam", "am_michael", "am_echo", "am_eric", "am_fenrir", "am_liam", "am_onyx", "am_puck",
    "bf_emma", "bf_isabella", "bf_alice", "bf_lily",
    "bm_george", "bm_lewis", "bm_daniel", "bm_fable",
)

KNOWN_WHISPER_MODELS = (
    "tiny.en", "tiny", "base.en", "base", "small.en", "small", "medium.en", "medium",
)


def voice_home() -> Path:
    env = os.environ.get("TE_VOICE_HOME", "").strip()
    if env:
        return Path(env).expanduser()
    if platform.system() == "Windows":
        local = os.environ.get("LOCALAPPDATA", "").strip()
        if local:
            return Path(local) / "te-voice"
    return Path.home() / ".local" / "share" / "te-voice"


def packages_dir(root: Path | None = None) -> Path:
    return (root or voice_home()) / "packages"


def models_dir(root: Path | None = None) -> Path:
    return (root or voice_home()) / "models"


def inject_packages_path(root: Path | None = None) -> Path:
    pkg = packages_dir(root)
    pkg_str = str(pkg)
    if pkg.is_dir() and pkg_str not in sys.path:
        sys.path.insert(0, pkg_str)
    return pkg


def _pw_supports_raw(binary: str) -> bool:
    try:
        proc = subprocess.run(
            [binary, "--help"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=2.0,
            check=False,
        )
        return "--raw" in (proc.stdout + proc.stderr)
    except Exception:
        return False


def detect_capture_command(rate: int = SAMPLE_RATE_IN) -> tuple[str, list[str]] | None:
    system = platform.system()
    if system == "Linux":
        pw = shutil.which("pw-record")
        if pw:
            args = [pw, f"--rate={rate}", "--channels=1", "--format=s16"]
            if _pw_supports_raw(pw):
                args.append("--raw")
            args.append("-")
            return ("pw-record", args)
        parec = shutil.which("parec") or shutil.which("parecord")
        if parec:
            return (
                Path(parec).name,
                [parec, "--raw", f"--rate={rate}", "--channels=1", "--format=s16le"],
            )
        arecord = shutil.which("arecord")
        if arecord:
            return (
                "arecord",
                [arecord, "-q", "-t", "raw", "-f", "S16_LE", "-r", str(rate), "-c", "1", "-"],
            )
    elif system == "Darwin":
        rec = shutil.which("rec")
        if rec:
            return (
                "sox-rec",
                [rec, "-q", "-t", "raw", "-b", "16", "-e", "signed-integer", "-r", str(rate), "-c", "1", "-"],
            )
        ff = shutil.which("ffmpeg")
        if ff:
            return (
                "ffmpeg",
                [ff, "-nostdin", "-loglevel", "error", "-f", "avfoundation", "-i", ":0",
                 "-ac", "1", "-ar", str(rate), "-f", "s16le", "pipe:1"],
            )
    elif system == "Windows":
        ff = shutil.which("ffmpeg")
        if ff:
            return (
                "ffmpeg",
                [ff, "-nostdin", "-loglevel", "error", "-f", "dshow", "-i", "audio=default",
                 "-ac", "1", "-ar", str(rate), "-f", "s16le", "pipe:1"],
            )
    ff = shutil.which("ffmpeg")
    if ff and system == "Linux":
        return (
            "ffmpeg",
            [ff, "-nostdin", "-loglevel", "error", "-f", "pulse", "-i", "default",
             "-ac", "1", "-ar", str(rate), "-f", "s16le", "pipe:1"],
        )
    return None


def detect_playback_command(rate: int = SAMPLE_RATE_OUT_PIPER) -> tuple[str, list[str]] | None:
    system = platform.system()
    if system == "Linux":
        pw = shutil.which("pw-cat")
        if pw:
            args = [pw, "--playback", f"--rate={rate}", "--channels=1", "--format=s16"]
            if _pw_supports_raw(pw):
                args.append("--raw")
            args.append("-")
            return ("pw-cat", args)
        paplay = shutil.which("paplay")
        if paplay:
            return (
                "paplay",
                [paplay, "--raw", f"--rate={rate}", "--channels=1", "--format=s16le"],
            )
        aplay = shutil.which("aplay")
        if aplay:
            return (
                "aplay",
                [aplay, "-q", "-t", "raw", "-f", "S16_LE", "-r", str(rate), "-c", "1", "-"],
            )
    elif system == "Darwin":
        play = shutil.which("play")
        if play:
            return (
                "sox-play",
                [play, "-q", "-t", "raw", "-b", "16", "-e", "signed-integer", "-r", str(rate), "-c", "1", "-"],
            )
        afplay = shutil.which("afplay")
        if afplay:
            return ("afplay-wav", [afplay])
    elif system == "Windows":
        ffplay = shutil.which("ffplay")
        if ffplay:
            return (
                "ffplay",
                [ffplay, "-nodisp", "-autoexit", "-loglevel", "quiet",
                 "-f", "s16le", "-ar", str(rate), "-ac", "1", "-i", "pipe:0"],
            )
        ps = shutil.which("powershell") or shutil.which("pwsh")
        if ps:
            return ("powershell-wav", [ps])
    ffplay = shutil.which("ffplay")
    if ffplay:
        return (
            "ffplay",
            [ffplay, "-nodisp", "-autoexit", "-loglevel", "quiet",
             "-f", "s16le", "-ar", str(rate), "-ac", "1", "-i", "pipe:0"],
        )
    return None


_ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
_CODE_BLOCK_RE = re.compile(r"```[\s\S]*?```", re.MULTILINE)
_MD_LINK_RE = re.compile(r"\[([^\]]+)\]\(([^)]+)\)")
_URL_RE = re.compile(r"https?://\S+")
_FILE_URL_RE = re.compile(r"file://\S+")
_INLINE_CODE_RE = re.compile(r"`([^`]+)`")
_MD_HEADING_RE = re.compile(r"(?m)^\s{0,3}#{1,6}\s+")
_MD_BULLET_RE = re.compile(r"(?m)^\s*[-*•]\s+")
_MD_TABLE_SEP_RE = re.compile(r"(?m)^\s*\|?[\s:-]+\|[\s|:-]*$")
_MD_EMPH_RE = re.compile(r"(\*\*|__|~~|\*)")
_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?])\s+|\n+")


def sanitize_for_speech(text: str, max_chars: int = 1800) -> str:
    """Clean markdown, ANSI codes, URLs, and long code blocks for crisp spoken output."""
    if not text:
        return ""
    s = _ANSI_RE.sub("", str(text))
    code_count = 0

    def _replace_code(m: re.Match) -> str:
        nonlocal code_count
        code_count += 1
        return " " if code_count > 1 else " (code block shown on screen) "

    s = _CODE_BLOCK_RE.sub(_replace_code, s)
    s = _MD_TABLE_SEP_RE.sub(" ", s)
    s = _MD_LINK_RE.sub(r"\1", s)
    s = _FILE_URL_RE.sub("", s)
    s = _URL_RE.sub("", s)
    s = _INLINE_CODE_RE.sub(lambda m: m.group(1) if len(m.group(1)) <= 48 else "code snippet", s)
    s = _MD_HEADING_RE.sub("", s)
    s = _MD_BULLET_RE.sub("", s)
    s = _MD_EMPH_RE.sub("", s)
    s = s.replace("|", ", ")
    s = re.sub(r"\s+", " ", s).strip()
    if len(s) > max_chars:
        cut = s[:max_chars]
        end = max(cut.rfind(". "), cut.rfind("! "), cut.rfind("? "))
        if end > max_chars // 2:
            s = cut[: end + 1]
        else:
            s = cut.rstrip() + "."
    return s


def split_speech_chunks(text: str, max_chunk_chars: int = 240) -> list[str]:
    """Split cleaned text into low-latency chunks (short first chunk for fast TTFA)."""
    cleaned = sanitize_for_speech(text)
    if not cleaned:
        return []
    parts = [p.strip() for p in _SENTENCE_SPLIT_RE.split(cleaned) if p.strip()]
    chunks: list[str] = []
    cur = ""
    for part in parts:
        limit = 140 if not chunks else max_chunk_chars
        if len(part) > limit:
            if cur:
                chunks.append(cur)
                cur = ""
            words = part.split()
            buf = ""
            for w in words:
                if buf and len(buf) + 1 + len(w) > limit:
                    chunks.append(buf)
                    buf = w
                else:
                    buf = f"{buf} {w}".strip()
            if buf:
                chunks.append(buf)
            continue
        if cur and len(cur) + 1 + len(part) > limit:
            chunks.append(cur)
            cur = part
        else:
            cur = f"{cur} {part}".strip()
    if cur:
        chunks.append(cur)
    return chunks


def pcm_rms(frame: bytes) -> float:
    n = len(frame) // 2
    if n <= 0:
        return 0.0
    samples = struct.unpack("<" + "h" * n, frame[: n * 2])
    acc = 0.0
    for s in samples:
        acc += s * s
    return math.sqrt(acc / n)


def float32_to_s16le(samples) -> bytes:
    import numpy as np

    arr = np.asarray(samples, dtype=np.float32)
    if arr.size == 0:
        return b""
    clipped = np.clip(arr, -1.0, 1.0)
    return (clipped * 32767.0).astype("<i2").tobytes()


def s16le_to_wav_bytes(pcm: bytes, sample_rate: int, channels: int = 1) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm)
    return buf.getvalue()


def wav_bytes_to_float32_16k(wav_bytes: bytes):
    import numpy as np

    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        channels = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        rate = wf.getframerate()
        raw = wf.readframes(wf.getnframes())
    if sampwidth != 2:
        raise ValueError(f"Unsupported WAV sample width: {sampwidth * 8}-bit (expected 16-bit PCM)")
    arr = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
    if channels > 1:
        arr = arr.reshape(-1, channels).mean(axis=1)
    if rate != SAMPLE_RATE_IN and arr.size > 1:
        new_len = max(1, int(round(arr.size * SAMPLE_RATE_IN / float(rate))))
        x_old = np.linspace(0.0, 1.0, arr.size, endpoint=False)
        x_new = np.linspace(0.0, 1.0, new_len, endpoint=False)
        arr = np.interp(x_new, x_old, arr).astype(np.float32)
    return arr


def _import_piper():
    try:
        import piper_tts as mod
        return mod
    except Exception:
        import piper as mod
        return mod


def check_installation(root: Path | None = None) -> dict:
    root = root or voice_home()
    inject_packages_path(root)
    m_dir = models_dir(root)
    piper_dir = m_dir / "piper"
    piper_model = piper_dir / f"{DEFAULT_PIPER_VOICE}.onnx"
    piper_cfg = piper_dir / f"{DEFAULT_PIPER_VOICE}.onnx.json"
    kokoro_model = m_dir / KOKORO_MODEL_FILENAME
    kokoro_voices = m_dir / KOKORO_VOICES_FILENAME
    pkgs = {}
    for mod in ("faster_whisper", "numpy", "onnxruntime", "kokoro_onnx"):
        try:
            __import__(mod)
            pkgs[mod] = True
        except Exception:
            pkgs[mod] = False
    try:
        _import_piper()
        pkgs["piper_tts"] = True
    except Exception:
        pkgs["piper_tts"] = False

    cap = detect_capture_command()
    play = detect_playback_command()
    stt_ok = bool(pkgs["faster_whisper"] and pkgs["numpy"] and pkgs["onnxruntime"])
    piper_ok = bool(
        pkgs["piper_tts"]
        and piper_model.is_file() and piper_model.stat().st_size > 10_000_000
        and piper_cfg.is_file() and piper_cfg.stat().st_size > 100
    )
    kokoro_ok = bool(
        pkgs["kokoro_onnx"]
        and kokoro_model.is_file() and kokoro_model.stat().st_size > 10_000_000
        and kokoro_voices.is_file() and kokoro_voices.stat().st_size > 1_000_000
    )
    return {
        "voice_home": str(root),
        "packages_dir": str(packages_dir(root)),
        "models_dir": str(m_dir),
        "packages": pkgs,
        "packages_ok": bool(stt_ok and (pkgs["piper_tts"] or pkgs["kokoro_onnx"])),
        "piper_ok": piper_ok,
        "kokoro_model_ok": kokoro_ok,
        "tts_engines": [e for e, ok in (("piper", piper_ok), ("kokoro", kokoro_ok)) if ok],
        "audio_in": cap[0] if cap else None,
        "audio_out": play[0] if play else None,
        "ready": bool(stt_ok and (piper_ok or kokoro_ok)),
    }


def _download_atomic(url: str, dst: Path, emit_cb=None, label: str = "", min_size: int = 100) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    if dst.is_file() and dst.stat().st_size >= min_size:
        return
    tmp = dst.with_name(dst.name + f".part.{os.getpid()}")
    req = urllib.request.Request(url, headers={"User-Agent": "TEHarness-Voice/1.0"})
    downloaded = 0
    last_emit = 0.0
    try:
        with urllib.request.urlopen(req, timeout=120) as resp, tmp.open("wb") as out:
            total = int(resp.headers.get("Content-Length") or 0)
            while True:
                chunk = resp.read(256 * 1024)
                if not chunk:
                    break
                out.write(chunk)
                downloaded += len(chunk)
                now = time.monotonic()
                if emit_cb and (now - last_emit >= 0.75 or (total and downloaded >= total)):
                    pct = int(round(100 * downloaded / total)) if total else None
                    emit_cb({
                        "event": "setup_progress",
                        "step": "download",
                        "label": label or dst.name,
                        "downloaded": downloaded,
                        "total": total,
                        "percent": pct,
                    })
                    last_emit = now
        os.replace(tmp, dst)
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


def run_setup(
    root: Path | None = None,
    stt_model: str = DEFAULT_STT_MODEL,
    include_kokoro: bool = True,
    emit_cb=None,
) -> dict:
    root = root or voice_home()
    pkg = packages_dir(root)
    m_dir = models_dir(root)
    pkg.mkdir(parents=True, exist_ok=True)
    m_dir.mkdir(parents=True, exist_ok=True)

    status = check_installation(root)
    need_pkgs = []
    if not status["packages"].get("faster_whisper"):
        need_pkgs.append("faster-whisper")
    if not status["packages"].get("piper_tts"):
        need_pkgs.append("piper-tts")
    if include_kokoro and not status["packages"].get("kokoro_onnx"):
        need_pkgs.append("kokoro-onnx")
    if not status["packages"].get("numpy"):
        need_pkgs.append("numpy")

    if need_pkgs:
        if emit_cb:
            emit_cb({"event": "setup_progress", "step": "pip", "message": f"Installing {', '.join(need_pkgs)} (CPU-only)..."})
        pip_cmd = shutil.which("pip3") or shutil.which("pip")
        if pip_cmd:
            cmd = [pip_cmd, "install", "--upgrade", "--target", str(pkg), *need_pkgs]
        else:
            cmd = [sys.executable, "-m", "pip", "install", "--upgrade", "--target", str(pkg), *need_pkgs]
        proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, check=False)
        if proc.returncode != 0:
            raise RuntimeError(f"pip install failed (exit {proc.returncode}): {(proc.stdout or '')[-600:]}")

    inject_packages_path(root)

    # Always download fast CPU Piper voice
    piper_dir = m_dir / "piper"
    model_url, cfg_url = PIPER_VOICES[DEFAULT_PIPER_VOICE]
    _download_atomic(model_url, piper_dir / f"{DEFAULT_PIPER_VOICE}.onnx", emit_cb, f"Piper {DEFAULT_PIPER_VOICE}", min_size=10_000_000)
    _download_atomic(cfg_url, piper_dir / f"{DEFAULT_PIPER_VOICE}.onnx.json", emit_cb, f"Piper {DEFAULT_PIPER_VOICE} config", min_size=100)

    if include_kokoro:
        kokoro_model = m_dir / KOKORO_MODEL_FILENAME
        kokoro_voices = m_dir / KOKORO_VOICES_FILENAME
        _download_atomic(f"{KOKORO_RELEASE_BASE}/{KOKORO_MODEL_FILENAME}", kokoro_model, emit_cb, "Kokoro-82M int8 ONNX", min_size=10_000_000)
        _download_atomic(f"{KOKORO_RELEASE_BASE}/{KOKORO_VOICES_FILENAME}", kokoro_voices, emit_cb, "Kokoro voices pack", min_size=1_000_000)

    if emit_cb:
        emit_cb({"event": "setup_progress", "step": "whisper", "message": f"Caching Whisper {stt_model} (int8 CPU)..."})
    from faster_whisper import WhisperModel

    WhisperModel(
        stt_model,
        device="cpu",
        compute_type="int8",
        download_root=str(m_dir / "whisper"),
        cpu_threads=min(4, max(1, os.cpu_count() or 2)),
    )
    final = check_installation(root)
    if emit_cb:
        emit_cb({"event": "setup_done", **final})
    return final


class VoiceWorker:
    def __init__(self, emit_cb, root: Path | None = None):
        self.emit = emit_cb
        self.root = root or voice_home()
        self.lock = threading.Lock()
        self.mode = "duplex"  # duplex | dictate
        self.running = False
        self.muted = False
        self.tts_enabled = True
        self.barge_in = False
        self.stt_model_name = DEFAULT_STT_MODEL
        self.tts_engine = DEFAULT_TTS_ENGINE  # piper | kokoro
        self.tts_voice = DEFAULT_PIPER_VOICE
        self.tts_speed = DEFAULT_TTS_SPEED
        self.phase = "idle"
        self.shutdown_event = threading.Event()

        self._stt = None
        self._stt_loaded_name = None
        self._piper = None
        self._piper_loaded_name = None
        self._kokoro = None
        self._models_lock = threading.Lock()

        self._capture_proc: subprocess.Popen | None = None
        self._capture_thread: threading.Thread | None = None
        self._capture_stop = threading.Event()
        self._audio_in_name: str | None = None
        self._audio_out_name: str | None = None

        self._tts_queue: queue.Queue = queue.Queue()
        self._tts_thread: threading.Thread | None = None
        self._tts_proc: subprocess.Popen | None = None
        self._tts_gen = 0
        self._speaking = threading.Event()
        self._last_spoke_until = 0.0

        self._stt_queue: queue.Queue = queue.Queue(maxsize=4)
        self._stt_thread: threading.Thread | None = None

    def _effective_voice(self, engine: str, requested: str | None = None) -> str:
        v = str(requested or self.tts_voice or "").strip()
        if engine == "kokoro":
            return v if v in KNOWN_KOKORO_VOICES else DEFAULT_KOKORO_VOICE
        return v if v in PIPER_VOICES else DEFAULT_PIPER_VOICE

    def _set_phase(self, phase: str, rms: float | None = None) -> None:
        self.phase = phase
        payload = {
            "event": "state",
            "phase": phase,
            "mode": self.mode,
            "muted": self.muted,
            "tts": self.tts_enabled,
            "tts_engine": self.tts_engine,
            "barge_in": self.barge_in,
            "voice": self._effective_voice(self.tts_engine),
            "speed": self.tts_speed,
            "stt_model": self.stt_model_name,
        }
        if rms is not None:
            payload["rms"] = round(rms, 1)
        self.emit(payload)

    def _ensure_models(self, need_stt: bool = True, need_tts: bool = True, engine: str | None = None) -> None:
        with self._models_lock:
            status = check_installation(self.root)
            eng = (engine or self.tts_engine or DEFAULT_TTS_ENGINE).lower()
            if eng not in ("piper", "kokoro"):
                eng = DEFAULT_TTS_ENGINE
            # Auto-fallback if only one TTS engine is installed
            if need_tts:
                if eng == "piper" and not status.get("piper_ok") and status.get("kokoro_model_ok"):
                    eng = "kokoro"
                    self.tts_engine = "kokoro"
                elif eng == "kokoro" and not status.get("kokoro_model_ok") and status.get("piper_ok"):
                    eng = "piper"
                    self.tts_engine = "piper"
            if not status["packages_ok"] or (need_tts and not (status.get("piper_ok") or status.get("kokoro_model_ok"))):
                raise RuntimeError(
                    "Local voice runtime is not installed yet. Run /voice setup to download Whisper + Piper/Kokoro (CPU, zero GPU)."
                )
            inject_packages_path(self.root)
            m_dir = models_dir(self.root)
            threads = min(4, max(1, (os.cpu_count() or 2) // 2))
            if need_stt and (self._stt is None or self._stt_loaded_name != self.stt_model_name):
                from faster_whisper import WhisperModel

                self._stt = WhisperModel(
                    self.stt_model_name,
                    device="cpu",
                    compute_type="int8",
                    download_root=str(m_dir / "whisper"),
                    cpu_threads=threads,
                )
                self._stt_loaded_name = self.stt_model_name
            if need_tts and eng == "piper":
                pv = self._effective_voice("piper")
                if self._piper is None or self._piper_loaded_name != pv:
                    piper_dir = m_dir / "piper"
                    m_path = piper_dir / f"{pv}.onnx"
                    c_path = piper_dir / f"{pv}.onnx.json"
                    if not m_path.is_file() and pv in PIPER_VOICES:
                        _download_atomic(PIPER_VOICES[pv][0], m_path, min_size=10_000_000)
                        _download_atomic(PIPER_VOICES[pv][1], c_path, min_size=100)
                    piper_mod = _import_piper()
                    self._piper = piper_mod.PiperVoice.load(str(m_path), config_path=str(c_path))
                    self._piper_loaded_name = pv
            elif need_tts and eng == "kokoro" and self._kokoro is None:
                import onnxruntime as ort
                from kokoro_onnx import Kokoro

                so = ort.SessionOptions()
                so.intra_op_num_threads = threads
                so.inter_op_num_threads = 1
                so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
                sess = ort.InferenceSession(
                    str(m_dir / KOKORO_MODEL_FILENAME),
                    sess_options=so,
                    providers=["CPUExecutionProvider"],
                )
                self._kokoro = Kokoro.from_session(sess, str(m_dir / KOKORO_VOICES_FILENAME))

    def _synthesize_chunk(self, text: str, engine: str | None = None, voice: str | None = None, speed: float | None = None) -> tuple[bytes, int]:
        eng = (engine or self.tts_engine or DEFAULT_TTS_ENGINE).lower()
        if eng not in ("piper", "kokoro"):
            eng = DEFAULT_TTS_ENGINE
        self._ensure_models(need_stt=False, need_tts=True, engine=eng)
        eng = self.tts_engine if (eng == "piper" and self._piper is None and self._kokoro is not None) else eng
        spd = max(0.5, min(2.0, float(self.tts_speed if speed is None else speed)))
        if eng == "kokoro" and self._kokoro is not None:
            v = self._effective_voice("kokoro", voice)
            samples, sr = self._kokoro.create(text, voice=v, speed=spd, lang="en-us")
            return float32_to_s16le(samples), int(sr)
        assert self._piper is not None
        syn_cfg = None
        try:
            piper_mod = _import_piper()
            if hasattr(piper_mod, "SynthesisConfig"):
                syn_cfg = piper_mod.SynthesisConfig(length_scale=round(1.0 / max(0.5, spd), 3))
        except Exception:
            syn_cfg = None
        pcm_parts = []
        sr_out = SAMPLE_RATE_OUT_PIPER
        it = self._piper.synthesize(text, syn_config=syn_cfg) if syn_cfg is not None else self._piper.synthesize(text)
        for ch in it:
            sr_out = int(getattr(ch, "sample_rate", SAMPLE_RATE_OUT_PIPER))
            pcm_parts.append(ch.audio_int16_bytes)
        return b"".join(pcm_parts), sr_out

    def start(self, opts: dict) -> None:
        self.mode = "dictate" if str(opts.get("mode", "duplex")).lower() == "dictate" else "duplex"
        if opts.get("stt_model"):
            self.stt_model_name = str(opts["stt_model"]).strip()
        if opts.get("tts_engine"):
            eng = str(opts["tts_engine"]).strip().lower()
            if eng in ("piper", "kokoro"):
                self.tts_engine = eng
        if opts.get("voice"):
            v = str(opts["voice"]).strip()
            self.tts_voice = v
            if v in KNOWN_KOKORO_VOICES:
                self.tts_engine = "kokoro"
            elif v in PIPER_VOICES:
                self.tts_engine = "piper"
        if opts.get("speed") is not None:
            self.tts_speed = max(0.5, min(2.0, float(opts["speed"])))
        if "tts_enabled" in opts:
            self.tts_enabled = bool(opts["tts_enabled"])
        else:
            self.tts_enabled = self.mode == "duplex"
        if "barge_in" in opts:
            self.barge_in = bool(opts["barge_in"])
        self.muted = bool(opts.get("muted", False))

        self._set_phase("loading")
        try:
            self._ensure_models(need_stt=True, need_tts=self.tts_enabled or self.mode == "duplex")
        except Exception as exc:
            self._set_phase("idle")
            self.emit({"event": "error", "message": str(exc), "needs_setup": True})
            return

        cap = detect_capture_command()
        play = detect_playback_command()
        self._audio_in_name = cap[0] if cap else None
        self._audio_out_name = play[0] if play else None
        if not cap:
            self._set_phase("idle")
            self.emit({
                "event": "error",
                "message": "No microphone capture tool found (install pipewire-bin, pulseaudio-utils, alsa-utils, sox, or ffmpeg).",
                "needs_setup": False,
            })
            return

        if not self._stt_thread or not self._stt_thread.is_alive():
            self._stt_thread = threading.Thread(target=self._stt_loop, name="te-voice-stt", daemon=True)
            self._stt_thread.start()
        if not self._tts_thread or not self._tts_thread.is_alive():
            self._tts_thread = threading.Thread(target=self._tts_loop, name="te-voice-tts", daemon=True)
            self._tts_thread.start()

        self._stop_capture()
        self.running = True
        self._capture_stop.clear()
        self._capture_thread = threading.Thread(target=self._capture_loop, args=(cap,), name="te-voice-cap", daemon=True)
        self._capture_thread.start()
        self.emit({
            "event": "ready",
            "mode": self.mode,
            "stt_model": self.stt_model_name,
            "tts_engine": self.tts_engine,
            "tts_model": "kokoro-82m-int8" if self.tts_engine == "kokoro" else self._effective_voice("piper"),
            "voice": self._effective_voice(self.tts_engine),
            "speed": self.tts_speed,
            "tts": self.tts_enabled,
            "barge_in": self.barge_in,
            "audio_in": self._audio_in_name,
            "audio_out": self._audio_out_name,
        })
        self._set_phase("muted" if self.muted else "listening")

    def _stop_capture(self) -> None:
        self._capture_stop.set()
        proc = self._capture_proc
        self._capture_proc = None
        if proc is not None:
            try:
                proc.terminate()
                proc.wait(timeout=1.0)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
        t = self._capture_thread
        self._capture_thread = None
        if t is not None and t.is_alive() and t is not threading.current_thread():
            t.join(timeout=1.5)

    def stop(self) -> None:
        self.running = False
        self.cancel_speech()
        self._stop_capture()
        self._set_phase("idle")

    def cancel_speech(self) -> None:
        with self.lock:
            self._tts_gen += 1
        while not self._tts_queue.empty():
            try:
                self._tts_queue.get_nowait()
            except queue.Empty:
                break
        proc = self._tts_proc
        if proc is not None:
            try:
                proc.terminate()
            except Exception:
                pass
        was_speaking = self._speaking.is_set()
        self._speaking.clear()
        if was_speaking:
            self.emit({"event": "speaking_done", "interrupted": True})
            if self.running:
                self._set_phase("muted" if self.muted else "listening")

    def speak(self, text: str, turn_id: str = "") -> None:
        if not self.tts_enabled:
            return
        chunks = split_speech_chunks(text)
        if not chunks:
            return
        if not self._tts_thread or not self._tts_thread.is_alive():
            self._tts_thread = threading.Thread(target=self._tts_loop, name="te-voice-tts", daemon=True)
            self._tts_thread.start()
        with self.lock:
            gen = self._tts_gen
        for idx, chunk in enumerate(chunks):
            self._tts_queue.put((gen, chunk, turn_id, idx == 0, idx == len(chunks) - 1))

    def _play_pcm(self, pcm: bytes, rate: int, gen: int) -> bool:
        play = detect_playback_command(rate)
        if not play or not pcm:
            return False
        name, cmd = play
        if name == "afplay-wav":
            with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tf:
                tf.write(s16le_to_wav_bytes(pcm, rate))
                wav_path = tf.name
            try:
                proc = subprocess.Popen([cmd[0], wav_path], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                self._tts_proc = proc
                proc.wait()
            finally:
                self._tts_proc = None
                try:
                    os.unlink(wav_path)
                except OSError:
                    pass
            return self._tts_gen == gen
        if name == "powershell-wav":
            with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tf:
                tf.write(s16le_to_wav_bytes(pcm, rate))
                wav_path = tf.name
            try:
                ps_script = f"(New-Object Media.SoundPlayer '{wav_path}').PlaySync()"
                proc = subprocess.Popen([cmd[0], "-NoProfile", "-Command", ps_script], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                self._tts_proc = proc
                proc.wait()
            finally:
                self._tts_proc = None
                try:
                    os.unlink(wav_path)
                except OSError:
                    pass
            return self._tts_gen == gen

        proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self._tts_proc = proc
        try:
            assert proc.stdin is not None
            step = 4800
            for off in range(0, len(pcm), step):
                if self._tts_gen != gen or self.shutdown_event.is_set():
                    proc.terminate()
                    return False
                proc.stdin.write(pcm[off : off + step])
                proc.stdin.flush()
            proc.stdin.close()
            proc.wait()
        except BrokenPipeError:
            return False
        finally:
            self._tts_proc = None
        return self._tts_gen == gen

    def _tts_loop(self) -> None:
        while not self.shutdown_event.is_set():
            try:
                gen, chunk, turn_id, is_first, is_last = self._tts_queue.get(timeout=0.2)
            except queue.Empty:
                continue
            if gen != self._tts_gen or not self.tts_enabled:
                continue
            if is_first:
                self._speaking.set()
                self._set_phase("speaking")
                self.emit({"event": "speaking_start", "text": chunk, "turn_id": turn_id})
            try:
                pcm, sr = self._synthesize_chunk(chunk)
                if gen != self._tts_gen:
                    continue
                self._play_pcm(pcm, sr, gen)
                self._last_spoke_until = time.monotonic() + 0.30
            except Exception as exc:
                self.emit({"event": "error", "message": f"TTS error: {exc}", "needs_setup": False})
            if is_last and self._tts_queue.empty():
                self._speaking.clear()
                self.emit({"event": "speaking_done", "interrupted": False, "turn_id": turn_id})
                if self.running:
                    self._set_phase("muted" if self.muted else "listening")

    def _capture_loop(self, cap: tuple[str, list[str]]) -> None:
        _, cmd = cap
        try:
            proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            self._capture_proc = proc
        except Exception as exc:
            self.emit({"event": "error", "message": f"Failed to start microphone capture: {exc}", "needs_setup": False})
            return

        ambient_samples: list[float] = []
        in_speech = False
        speech_frames: list[bytes] = []
        pre_roll: list[bytes] = []
        silence_frames = 0
        speech_start_frames = 0
        barge_frames = 0
        max_speech_frames = int(30_000 / FRAME_MS)
        end_silence_frames = int(750 / FRAME_MS)
        min_speech_frames = int(240 / FRAME_MS)

        assert proc.stdout is not None
        while not self._capture_stop.is_set() and not self.shutdown_event.is_set():
            frame = proc.stdout.read(FRAME_BYTES)
            if not frame or len(frame) < FRAME_BYTES:
                break
            now = time.monotonic()
            rms = pcm_rms(frame)

            if self.muted:
                in_speech = False
                speech_frames.clear()
                pre_roll.clear()
                silence_frames = 0
                continue

            if self._speaking.is_set() or now < self._last_spoke_until:
                if not self.barge_in:
                    in_speech = False
                    speech_frames.clear()
                    pre_roll.clear()
                    silence_frames = 0
                    continue
                floor = sorted(ambient_samples)[len(ambient_samples) // 5] if len(ambient_samples) >= 10 else 300.0
                if rms > max(floor * 3.5, 1600.0):
                    barge_frames += 1
                    if barge_frames >= 5:
                        barge_frames = 0
                        self.cancel_speech()
                        self.emit({"event": "barge_in"})
                else:
                    barge_frames = 0
                continue

            if not in_speech:
                ambient_samples.append(rms)
                if len(ambient_samples) > 65:
                    ambient_samples.pop(0)

            floor = sorted(ambient_samples)[len(ambient_samples) // 5] if len(ambient_samples) >= 10 else 250.0
            threshold = max(min(floor * 2.4, 6500.0), 380.0)
            is_voiced = rms > threshold and rms < 32760.0

            pre_roll.append(frame)
            if len(pre_roll) > 10:
                pre_roll.pop(0)

            if not in_speech:
                if is_voiced:
                    speech_start_frames += 1
                    if speech_start_frames >= 3:
                        in_speech = True
                        speech_frames = list(pre_roll)
                        silence_frames = 0
                        speech_start_frames = 0
                        self._set_phase("speech", rms=rms)
                else:
                    speech_start_frames = 0
            else:
                speech_frames.append(frame)
                if is_voiced:
                    silence_frames = 0
                else:
                    silence_frames += 1
                if silence_frames >= end_silence_frames or len(speech_frames) >= max_speech_frames:
                    voiced_len = len(speech_frames) - silence_frames
                    if voiced_len >= min_speech_frames:
                        pcm_blob = b"".join(speech_frames)
                        try:
                            self._stt_queue.put_nowait((pcm_blob, self.mode))
                        except queue.Full:
                            pass
                    in_speech = False
                    speech_frames = []
                    silence_frames = 0
                    if self.running and not self._speaking.is_set():
                        self._set_phase("muted" if self.muted else "listening")

        if self.running and not self._capture_stop.is_set():
            err_text = ""
            try:
                err_text = (proc.stderr.read() or b"").decode("utf-8", "replace").strip() if proc.stderr else ""
            except Exception:
                pass
            self.emit({
                "event": "error",
                "message": f"Microphone stream ended unexpectedly{': ' + err_text if err_text else ''}",
                "needs_setup": False,
            })

    def _transcribe_float32(self, audio_f32) -> tuple[str, int]:
        self._ensure_models(need_stt=True, need_tts=False)
        t0 = time.monotonic()
        segments, _info = self._stt.transcribe(
            audio_f32,
            language="en" if self.stt_model_name.endswith(".en") else None,
            beam_size=1,
            vad_filter=True,
            vad_parameters={"min_silence_duration_ms": 400},
            condition_on_previous_text=False,
        )
        text = " ".join(seg.text.strip() for seg in segments if seg.text and seg.text.strip()).strip()
        stt_ms = int(round((time.monotonic() - t0) * 1000))
        return text, stt_ms

    def _stt_loop(self) -> None:
        import numpy as np

        while not self.shutdown_event.is_set():
            try:
                pcm_blob, mode = self._stt_queue.get(timeout=0.2)
            except queue.Empty:
                continue
            if not self.running:
                continue
            self._set_phase("transcribing")
            try:
                audio_f32 = np.frombuffer(pcm_blob, dtype="<i2").astype(np.float32) / 32768.0
                duration_ms = int(round(len(audio_f32) * 1000 / SAMPLE_RATE_IN))
                text, stt_ms = self._transcribe_float32(audio_f32)
                if text and text.lower() not in (".", "thank you.", "thanks.", "you"):
                    self.emit({
                        "event": "transcript",
                        "text": text,
                        "mode": mode,
                        "duration_ms": duration_ms,
                        "stt_ms": stt_ms,
                    })
            except Exception as exc:
                self.emit({"event": "error", "message": f"STT error: {exc}", "needs_setup": False})
            finally:
                if self.running and not self._speaking.is_set():
                    self._set_phase("muted" if self.muted else "listening")

    def handle_command(self, msg: dict) -> None:
        cmd = str(msg.get("cmd") or "").strip().lower()
        req_id = msg.get("id")
        if cmd == "status":
            st = check_installation(self.root)
            self.emit({
                "event": "status",
                "id": req_id,
                "running": self.running,
                "phase": self.phase,
                "mode": self.mode,
                "muted": self.muted,
                "tts": self.tts_enabled,
                "tts_engine": self.tts_engine,
                "barge_in": self.barge_in,
                "voice": self._effective_voice(self.tts_engine),
                "speed": self.tts_speed,
                "stt_model": self.stt_model_name,
                **st,
            })
        elif cmd == "setup":
            try:
                res = run_setup(
                    self.root,
                    stt_model=str(msg.get("stt_model") or self.stt_model_name),
                    include_kokoro=bool(msg.get("include_kokoro", True)),
                    emit_cb=self.emit,
                )
                self.emit({"event": "response", "id": req_id, "ok": True, **res})
            except Exception as exc:
                self.emit({"event": "response", "id": req_id, "ok": False, "error": str(exc)})
        elif cmd == "start":
            self.start(msg)
        elif cmd == "stop":
            self.stop()
        elif cmd == "set_mode":
            self.mode = "dictate" if str(msg.get("mode", "duplex")).lower() == "dictate" else "duplex"
            if "tts_enabled" in msg:
                self.tts_enabled = bool(msg["tts_enabled"])
            else:
                self.tts_enabled = self.mode == "duplex"
            if not self.tts_enabled:
                self.cancel_speech()
            self._set_phase("muted" if self.muted else ("listening" if self.running else "idle"))
        elif cmd == "mute":
            self.muted = bool(msg.get("muted", not self.muted))
            if self.running and not self._speaking.is_set():
                self._set_phase("muted" if self.muted else "listening")
        elif cmd == "set_tts":
            if "enabled" in msg:
                self.tts_enabled = bool(msg["enabled"])
                if not self.tts_enabled:
                    self.cancel_speech()
            if msg.get("tts_engine") in ("piper", "kokoro"):
                self.tts_engine = str(msg["tts_engine"])
            if msg.get("voice"):
                v = str(msg["voice"]).strip()
                self.tts_voice = v
                if v in KNOWN_KOKORO_VOICES:
                    self.tts_engine = "kokoro"
                elif v in PIPER_VOICES:
                    self.tts_engine = "piper"
            if msg.get("speed") is not None:
                self.tts_speed = max(0.5, min(2.0, float(msg["speed"])))
            if "barge_in" in msg:
                self.barge_in = bool(msg["barge_in"])
            self._set_phase(self.phase)
        elif cmd == "speak":
            self.speak(str(msg.get("text") or ""), turn_id=str(msg.get("turn_id") or ""))
        elif cmd == "cancel_speech":
            self.cancel_speech()
        elif cmd == "transcribe_wav_b64":
            try:
                wav_bytes = base64.b64decode(str(msg.get("wav_b64") or ""))
                audio_f32 = wav_bytes_to_float32_16k(wav_bytes)
                text, stt_ms = self._transcribe_float32(audio_f32)
                self.emit({"event": "response", "id": req_id, "ok": True, "text": text, "stt_ms": stt_ms})
            except Exception as exc:
                self.emit({"event": "response", "id": req_id, "ok": False, "error": str(exc)})
        elif cmd == "synthesize_wav_b64":
            try:
                raw_text = str(msg.get("text") or "")
                cleaned = sanitize_for_speech(raw_text)
                if not cleaned:
                    self.emit({"event": "response", "id": req_id, "ok": True, "wav_b64": "", "sample_rate": SAMPLE_RATE_OUT_PIPER, "tts_ms": 0})
                    return
                eng = str(msg.get("tts_engine") or self.tts_engine)
                voice = msg.get("voice")
                speed = msg.get("speed")
                t0 = time.monotonic()
                pcm_parts = []
                sr_out = SAMPLE_RATE_OUT_PIPER
                for chunk in split_speech_chunks(cleaned):
                    pcm, sr_out = self._synthesize_chunk(chunk, engine=eng, voice=voice, speed=speed)
                    pcm_parts.append(pcm)
                wav_bytes = s16le_to_wav_bytes(b"".join(pcm_parts), sr_out)
                tts_ms = int(round((time.monotonic() - t0) * 1000))
                self.emit({
                    "event": "response",
                    "id": req_id,
                    "ok": True,
                    "wav_b64": base64.b64encode(wav_bytes).decode("ascii"),
                    "sample_rate": sr_out,
                    "tts_ms": tts_ms,
                    "tts_engine": self.tts_engine,
                    "voice": self._effective_voice(self.tts_engine, voice),
                })
            except Exception as exc:
                self.emit({"event": "response", "id": req_id, "ok": False, "error": str(exc)})
        elif cmd == "shutdown":
            self.stop()
            self.shutdown_event.set()


def main(argv: list[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    write_lock = threading.Lock()

    def emit(obj: dict) -> None:
        line = json.dumps(obj, ensure_ascii=False)
        with write_lock:
            sys.stdout.write(line + "\n")
            sys.stdout.flush()

    if "--status" in argv:
        emit(check_installation())
        return 0
    if "--setup" in argv:
        stt = DEFAULT_STT_MODEL
        include_kokoro = "--no-kokoro" not in argv
        for i, a in enumerate(argv):
            if a == "--stt-model" and i + 1 < len(argv):
                stt = argv[i + 1]
        try:
            res = run_setup(stt_model=stt, include_kokoro=include_kokoro, emit_cb=emit)
            return 0 if res.get("ready") else 1
        except Exception as exc:
            emit({"event": "error", "message": str(exc)})
            return 1

    worker = VoiceWorker(emit)
    emit({"event": "boot", **check_installation()})
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except json.JSONDecodeError as exc:
            emit({"event": "error", "message": f"Invalid JSON command: {exc}"})
            continue
        if isinstance(msg, dict):
            worker.handle_command(msg)
        if worker.shutdown_event.is_set():
            break
    worker.stop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
