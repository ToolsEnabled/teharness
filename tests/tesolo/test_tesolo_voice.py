"""Unit tests for TESolo /voice local CPU voice control."""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import tesolo_voice as tv
vw = tv._load_voice_worker()
if vw is None:
    raise unittest.SkipTest("optional shared te-voice-worker.py not present")


class DummyApp:
    def __init__(self):
        self.text = ""
        self.cursor = 0
        self.notifications = []
        self.submitted = []

    def notify(self, msg, duration=5):
        self.notifications.append(msg)

    def command(self, line):
        self.submitted.append(line)


class TestVoiceParsingAndSanitizer(unittest.TestCase):
    def test_parse_voice_command_defaults_and_modes(self):
        self.assertEqual(tv.parse_voice_command(""), {"action": "toggle"})
        self.assertEqual(tv.parse_voice_command("live"), {"action": "start", "mode": "duplex"})
        self.assertEqual(tv.parse_voice_command("duplex"), {"action": "start", "mode": "duplex"})
        self.assertEqual(tv.parse_voice_command("on"), {"action": "start", "mode": "duplex"})
        self.assertEqual(tv.parse_voice_command("dictate"), {"action": "start", "mode": "dictate"})
        self.assertEqual(tv.parse_voice_command("off"), {"action": "stop"})
        self.assertEqual(tv.parse_voice_command("mute"), {"action": "mute", "muted": True})
        self.assertEqual(tv.parse_voice_command("unmute"), {"action": "mute", "muted": False})
        self.assertEqual(tv.parse_voice_command("tts off"), {"action": "tts", "enabled": False})
        self.assertEqual(tv.parse_voice_command("engine kokoro"), {"action": "set_engine", "engine": "kokoro"})
        self.assertEqual(tv.parse_voice_command("engine piper"), {"action": "set_engine", "engine": "piper"})
        self.assertEqual(tv.parse_voice_command("barge-in on"), {"action": "barge_in", "enabled": True})
        self.assertEqual(tv.parse_voice_command("voice af_heart"), {"action": "set_voice", "voice": "af_heart"})
        self.assertEqual(tv.parse_voice_command("speed 1.25"), {"action": "set_speed", "speed": 1.25})
        self.assertEqual(tv.parse_voice_command("speed 5.0")["action"], "error")
        self.assertEqual(tv.parse_voice_command("model base.en"), {"action": "set_model", "stt_model": "base.en"})
        self.assertEqual(tv.parse_voice_command("setup"), {"action": "setup", "stt_model": None})
        self.assertEqual(tv.parse_voice_command("status"), {"action": "status"})

    def test_sanitize_for_speech_strips_markdown_and_code_blocks(self):
        raw = (
            "## Summary\n\n"
            "Fixed **all tests** in [tesolo_voice.py](file:///tmp/tesolo_voice.py)!\n"
            "```python\nprint('should not be read aloud verbatim')\n```\n"
            "- Second bullet with `inline_var` and https://example.com/foo\n"
        )
        cleaned = vw.sanitize_for_speech(raw)
        self.assertIn("Fixed all tests in tesolo_voice.py!", cleaned)
        self.assertIn("code block shown on screen", cleaned)
        self.assertNotIn("should not be read aloud verbatim", cleaned)
        self.assertNotIn("https://example.com", cleaned)
        self.assertNotIn("file://", cleaned)
        self.assertIn("inline_var", cleaned)

    def test_split_speech_chunks_produces_short_first_chunk(self):
        text = "First short sentence. " + " ".join(["Second sentence word"] * 30) + "."
        chunks = vw.split_speech_chunks(text)
        self.assertGreaterEqual(len(chunks), 2)
        self.assertLessEqual(len(chunks[0]), 145)

    def test_controller_duplex_vs_dictate_transcript_routing(self):
        with tempfile.TemporaryDirectory() as td:
            ctrl = tv.VoiceController(root=Path(td))
            app = DummyApp()

            # Dictate mode inserts into composer draft without submitting
            ctrl.active = True
            ctrl.mode = "dictate"
            app.text = "Check"
            app.cursor = 5
            ctrl._events.put({"event": "transcript", "text": "the tests now", "mode": "dictate", "stt_ms": 120})
            self.assertTrue(ctrl.drain(app))
            self.assertEqual(app.text, "Check the tests now")
            self.assertEqual(app.submitted, [])

            # Duplex mode submits directly
            ctrl.mode = "duplex"
            ctrl._events.put({"event": "transcript", "text": "run unit tests", "mode": "duplex", "stt_ms": 95})
            self.assertTrue(ctrl.drain(app))
            self.assertEqual(app.submitted, ["run unit tests"])

    def test_controller_badges_and_voice_engine_auto_switch(self):
        with tempfile.TemporaryDirectory() as td:
            ctrl = tv.VoiceController(root=Path(td))
            self.assertEqual(ctrl.badge(), "")
            ctrl.active = True
            ctrl.mode = "duplex"
            ctrl.phase = "listening"
            self.assertEqual(ctrl.badge(), "VOICE LIVE")
            ctrl.phase = "speaking"
            self.assertEqual(ctrl.badge(), "SPEAKING")
            ctrl.muted = True
            self.assertEqual(ctrl.badge(), "VOICE MUTED")
            ctrl.muted = False
            ctrl.mode = "dictate"
            ctrl.phase = "listening"
            self.assertEqual(ctrl.badge(), "VOICE DICTATE")

            # Picking a Kokoro voice switches engine to kokoro; picking Piper voice switches back
            msg = ctrl.handle_command("voice af_heart")
            self.assertIn("kokoro", msg)
            self.assertEqual(ctrl.tts_engine, "kokoro")
            msg2 = ctrl.handle_command("voice en_US-lessac-medium")
            self.assertIn("piper", msg2)
            self.assertEqual(ctrl.tts_engine, "piper")

    def test_controller_speak_reply_only_in_duplex_with_tts(self):
        with tempfile.TemporaryDirectory() as td:
            ctrl = tv.VoiceController(root=Path(td))
            sent = []
            ctrl._send = lambda payload: sent.append(payload) or True
            ctrl.active = True
            ctrl.mode = "dictate"
            ctrl.tts_enabled = True
            ctrl.speak_reply("Hello world")
            self.assertEqual(sent, [])

            ctrl.mode = "duplex"
            ctrl.tts_enabled = False
            ctrl.speak_reply("Hello world")
            self.assertEqual(sent, [])

            ctrl.tts_enabled = True
            ctrl.speak_reply("Hello **world**!")
            self.assertEqual(len(sent), 1)
            self.assertEqual(sent[0]["cmd"], "speak")
            self.assertEqual(sent[0]["text"], "Hello world!")

    def test_worker_audio_pcm_and_wav_roundtrip(self):
        pcm = b"\x00\x10\x00\xf0" * 100
        self.assertGreater(vw.pcm_rms(pcm), 0)
        wav_bytes = vw.s16le_to_wav_bytes(pcm, 16000)
        self.assertTrue(wav_bytes.startswith(b"RIFF"))


if __name__ == "__main__":
    unittest.main()
