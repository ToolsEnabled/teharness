import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parseVoiceCommand,
  sanitizeForSpeech,
  createLocalVoiceClient,
  defaultWorkerScript,
} from "../server/lib/local-voice.mjs";
import { createHarnessServer } from "../server/teharness-server.mjs";

test("parseVoiceCommand defaults to duplex and supports dictate, engine, voice, speed, model, barge-in, setup", () => {
  assert.deepEqual(parseVoiceCommand(""), { action: "toggle" });
  assert.deepEqual(parseVoiceCommand("live"), { action: "start", mode: "duplex" });
  assert.deepEqual(parseVoiceCommand("duplex"), { action: "start", mode: "duplex" });
  assert.deepEqual(parseVoiceCommand("on"), { action: "start", mode: "duplex" });
  assert.deepEqual(parseVoiceCommand("dictate"), { action: "start", mode: "dictate" });
  assert.deepEqual(parseVoiceCommand("off"), { action: "stop" });
  assert.deepEqual(parseVoiceCommand("mute"), { action: "mute", muted: true });
  assert.deepEqual(parseVoiceCommand("unmute"), { action: "mute", muted: false });
  assert.deepEqual(parseVoiceCommand("tts off"), { action: "tts", enabled: false });
  assert.deepEqual(parseVoiceCommand("engine piper"), { action: "set_engine", engine: "piper" });
  assert.deepEqual(parseVoiceCommand("engine kokoro"), { action: "set_engine", engine: "kokoro" });
  assert.deepEqual(parseVoiceCommand("barge-in on"), { action: "barge_in", enabled: true });
  assert.deepEqual(parseVoiceCommand("voice af_heart"), { action: "set_voice", voice: "af_heart" });
  assert.deepEqual(parseVoiceCommand("speed 1.2"), { action: "set_speed", speed: 1.2 });
  assert.equal(parseVoiceCommand("speed 9.9").action, "error");
  assert.deepEqual(parseVoiceCommand("model base.en"), { action: "set_model", sttModel: "base.en" });
  assert.deepEqual(parseVoiceCommand("setup"), { action: "setup", sttModel: null });
  assert.deepEqual(parseVoiceCommand("status"), { action: "status" });
});

test("sanitizeForSpeech strips markdown, code blocks, URLs, and ANSI escapes", () => {
  const input = "## Done\n\nUpdated **all modules** in [local-voice.mjs](file:///tmp/local-voice.mjs).\n```js\nconsole.log(123);\n```\n- Check `fooBar` at https://example.com/x\n";
  const out = sanitizeForSpeech(input);
  assert.match(out, /Updated all modules in local-voice\.mjs\./);
  assert.match(out, /code block shown on screen/);
  assert.doesNotMatch(out, /console\.log/);
  assert.doesNotMatch(out, /https?:\/\//);
  assert.doesNotMatch(out, /file:\/\//);
  assert.match(out, /fooBar/);
});

test("createLocalVoiceClient switches TTS engine automatically when picking Piper or Kokoro voice", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "teharness-voice-test-"));
  try {
    const vc = createLocalVoiceClient({ voiceHome: tmp });
    assert.equal(vc.badge(), "");
    assert.equal(vc.state.ttsEngine, "piper");
    const r1 = vc.handleCommand("voice af_heart");
    assert.equal(r1.ok, true);
    assert.equal(vc.state.ttsEngine, "kokoro");
    const r2 = vc.handleCommand("voice en_US-lessac-medium");
    assert.equal(r2.ok, true);
    assert.equal(vc.state.ttsEngine, "piper");
    const st = vc.handleCommand("status");
    assert.equal(st.ok, true);
    assert.match(st.message, /Whisper/);
    assert.ok(fs.existsSync(defaultWorkerScript()));
    vc.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("TEHarness server exposes /api/voice/status and validates /api/voice/stt and /api/voice/tts inputs", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "teharness-voice-srv-"));
  const inst = createHarnessServer({ host: "127.0.0.1", port: 0, stateDir, openBrowser: false });
  const { port } = await inst.listen();
  try {
    const base = `http://127.0.0.1:${port}`;
    const rStatus = await fetch(`${base}/api/voice/status`);
    assert.equal(rStatus.status, 200);
    const jStatus = await rStatus.json();
    assert.equal(jStatus.ok, true);
    assert.ok(Array.isArray(jStatus.models));
    assert.ok(jStatus.voices && Array.isArray(jStatus.voices.piper) && Array.isArray(jStatus.voices.kokoro));

    const rStt = await fetch(`${base}/api/voice/stt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(rStt.status, 400);

    const rTts = await fetch(`${base}/api/voice/tts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "   " }),
    });
    assert.equal(rTts.status, 400);
  } finally {
    await inst.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
