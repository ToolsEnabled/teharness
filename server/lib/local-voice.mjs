/**
 * local-voice.mjs — Local zero-GPU CPU voice controller for TEHarness (TUI + Web + Server).
 *
 * Shares the exact same Whisper (faster-whisper int8 CPU) + Piper/Kokoro ONNX CPU worker
 * (`te-voice-worker.py`) as TESolo. Runs 100% locally on the client machine in TUI mode,
 * and powers `/api/voice/*` for the TEHarness Web UI with zero GPU and zero API cost.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_STT_MODEL = 'tiny.en';
export const DEFAULT_TTS_ENGINE = 'piper';
export const DEFAULT_PIPER_VOICE = 'en_US-lessac-medium';
export const DEFAULT_KOKORO_VOICE = 'af_heart';
export const DEFAULT_TTS_SPEED = 1.05;

export const KNOWN_WHISPER_MODELS = Object.freeze([
  'tiny.en', 'tiny', 'base.en', 'base', 'small.en', 'small', 'medium.en', 'medium',
]);

export const KNOWN_PIPER_VOICES = Object.freeze([
  'en_US-lessac-medium', 'en_US-amy-medium', 'en_US-ryan-medium',
]);

export const KNOWN_KOKORO_VOICES = Object.freeze([
  'af_heart', 'af_bella', 'af_sarah', 'af_nicole', 'af_nova', 'af_sky',
  'af_alloy', 'af_aoede', 'af_jessica', 'af_kore', 'af_river',
  'am_adam', 'am_michael', 'am_echo', 'am_eric', 'am_fenrir', 'am_liam', 'am_onyx', 'am_puck',
  'bf_emma', 'bf_isabella', 'bf_alice', 'bf_lily',
  'bm_george', 'bm_lewis', 'bm_daniel', 'bm_fable',
]);

export const VOICE_SUBCOMMANDS = Object.freeze([
  { sub: 'live', desc: 'Start two-way duplex voice (CPU Whisper STT + Piper/Kokoro TTS)' },
  { sub: 'duplex', desc: 'Start two-way duplex voice (default)' },
  { sub: 'dictate', desc: 'Speech-to-text into composer draft only (no auto-send, no TTS)' },
  { sub: 'off', desc: 'Stop voice mode and release microphone' },
  { sub: 'mute', desc: 'Mute microphone while keeping voice session open' },
  { sub: 'unmute', desc: 'Unmute microphone' },
  { sub: 'tts on', desc: 'Enable spoken agent replies' },
  { sub: 'tts off', desc: 'Disable spoken agent replies (keep voice input)' },
  { sub: 'engine piper', desc: 'Use Piper ONNX TTS (fast real-time on laptop CPUs)' },
  { sub: 'engine kokoro', desc: 'Use Kokoro-82M int8 ONNX TTS (expressive voice)' },
  { sub: 'barge-in on', desc: 'Allow interrupting agent speech by talking (best with headphones)' },
  { sub: 'barge-in off', desc: 'Pause mic while agent speaks (prevents speaker echo)' },
  { sub: 'voice', desc: 'Choose or list TTS voices' },
  { sub: 'speed', desc: 'Set TTS playback speed (0.5 to 2.0)' },
  { sub: 'model', desc: 'Set Whisper CPU model (tiny.en, base.en, small.en)' },
  { sub: 'setup', desc: 'Install local CPU Whisper + Piper/Kokoro voice models' },
  { sub: 'status', desc: 'Show local voice status, models, and audio devices' },
]);

export function resolveVoiceHome(override = '') {
  const env = String(override || process.env.TE_VOICE_HOME || '').trim();
  if (env) return path.resolve(env);
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, 'te-voice');
  }
  return path.join(os.homedir(), '.local', 'share', 'te-voice');
}

export function defaultWorkerScript() {
  return path.join(__dirname, 'te-voice-worker.py');
}

export function resolvePythonBin() {
  if (process.platform === 'win32') return process.env.TE_VOICE_PYTHON || 'python';
  if (process.env.TE_VOICE_PYTHON) return process.env.TE_VOICE_PYTHON;
  for (const cand of ['/usr/bin/python3', 'python3', 'python']) {
    if (cand.startsWith('/')) {
      try {
        fs.accessSync(cand, fs.constants.X_OK);
        return cand;
      } catch {}
    } else {
      return cand;
    }
  }
  return 'python3';
}

export function sanitizeForSpeech(text, maxChars = 1800) {
  if (!text) return '';
  let s = String(text).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
  let codeCount = 0;
  s = s.replace(/```[\s\S]*?```/gm, () => {
    codeCount += 1;
    return codeCount > 1 ? ' ' : ' (code block shown on screen) ';
  });
  s = s.replace(/^\s*\|?[\s:-]+\|[\s|:-]*$/gm, ' ');
  s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1');
  s = s.replace(/file:\/\/\S+/g, '');
  s = s.replace(/https?:\/\/\S+/g, '');
  s = s.replace(/`([^`]+)`/g, (_, inner) => (inner.length <= 48 ? inner : 'code snippet'));
  s = s.replace(/^\s{0,3}#{1,6}\s+/gm, '');
  s = s.replace(/^\s*[-*•]\s+/gm, '');
  s = s.replace(/(\*\*|__|~~|\*)/g, '');
  s = s.replace(/\|/g, ', ');
  s = s.replace(/\s+/g, ' ').trim();
  if (s.length > maxChars) {
    const cut = s.slice(0, maxChars);
    const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
    s = end > maxChars / 2 ? cut.slice(0, end + 1) : `${cut.trimEnd()}.`;
  }
  return s;
}

export function parseVoiceCommand(arg = '') {
  const raw = String(arg || '').trim();
  if (!raw) return { action: 'toggle' };
  const parts = raw.split(/\s+/);
  const head = parts[0].toLowerCase();
  const tail = parts.slice(1).join(' ').trim();
  const tailL = tail.toLowerCase();

  if (head === 'toggle') return { action: 'toggle' };
  if (['on', 'start', 'live', 'duplex'].includes(head)) return { action: 'start', mode: 'duplex' };
  if (['dictate', 'dictation', 'record'].includes(head)) return { action: 'start', mode: 'dictate' };
  if (['off', 'stop', 'end', 'disable'].includes(head)) return { action: 'stop' };
  if (head === 'mute') return { action: 'mute', muted: true };
  if (head === 'unmute') return { action: 'mute', muted: false };
  if (['quiet', 'shh', 'silence', 'skip'].includes(head)) return { action: 'cancel_speech' };
  if (['status', 'info'].includes(head)) return { action: 'status' };
  if (['setup', 'install'].includes(head)) return { action: 'setup', sttModel: tail || null };
  if (head === 'voices') return { action: 'list_voices' };
  if (head === 'engine' || head === 'tts-engine') {
    if (tailL === 'piper' || tailL === 'kokoro') return { action: 'set_engine', engine: tailL };
    return { action: 'error', message: 'Use /voice engine piper (fast laptop CPU) | kokoro (Kokoro-82M)' };
  }
  if (['tts', 'speak', 'output'].includes(head)) {
    if (['on', 'true', '1', 'enable'].includes(tailL)) return { action: 'tts', enabled: true };
    if (['off', 'false', '0', 'disable'].includes(tailL)) return { action: 'tts', enabled: false };
    if (!tailL || tailL === 'toggle') return { action: 'tts', enabled: null };
    return { action: 'error', message: 'Use /voice tts on | off | toggle' };
  }
  if (['barge-in', 'bargein', 'barge', 'interrupt-voice'].includes(head)) {
    if (['on', 'true', '1', 'enable'].includes(tailL)) return { action: 'barge_in', enabled: true };
    if (['off', 'false', '0', 'disable'].includes(tailL)) return { action: 'barge_in', enabled: false };
    if (!tailL || tailL === 'toggle') return { action: 'barge_in', enabled: null };
    return { action: 'error', message: 'Use /voice barge-in on | off' };
  }
  if (head === 'voice' || head === 'speaker') {
    if (!tail) return { action: 'list_voices' };
    return { action: 'set_voice', voice: tail };
  }
  if (head === 'speed' || head === 'rate') {
    const spd = Number(tail);
    if (!Number.isFinite(spd) || spd < 0.5 || spd > 2.0) {
      return { action: 'error', message: 'Use /voice speed <0.5..2.0> (e.g. /voice speed 1.1)' };
    }
    return { action: 'set_speed', speed: Math.round(spd * 100) / 100 };
  }
  if (head === 'model' || head === 'stt') {
    if (!tail) return { action: 'error', message: `Whisper models: ${KNOWN_WHISPER_MODELS.join(', ')}` };
    return { action: 'set_model', sttModel: tail };
  }
  return {
    action: 'error',
    message: 'Use /voice [live|duplex|dictate|off|mute|unmute|tts on|off|engine piper|kokoro|voice NAME|speed N|model NAME|barge-in on|off|setup|status]',
  };
}

function loadPrefs(homeDir) {
  try {
    const raw = fs.readFileSync(path.join(homeDir, 'config.json'), 'utf8');
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' ? obj : {};
  } catch {
    return {};
  }
}

function savePrefs(homeDir, prefs) {
  try {
    fs.mkdirSync(homeDir, { recursive: true });
    const dst = path.join(homeDir, 'config.json');
    const tmp = path.join(homeDir, `.config-${process.pid}-${Date.now()}.tmp`);
    fs.writeFileSync(tmp, `${JSON.stringify(prefs, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, dst);
  } catch {}
}

export function createLocalVoiceClient({
  workerScript = defaultWorkerScript(),
  voiceHome = '',
  onEvent = null,
} = {}) {
  const homeDir = resolveVoiceHome(voiceHome);
  const prefs = loadPrefs(homeDir);

  const state = {
    active: false,
    mode: prefs.mode === 'dictate' ? 'dictate' : 'duplex',
    phase: 'idle',
    muted: false,
    ttsEnabled: prefs.tts_enabled !== undefined ? Boolean(prefs.tts_enabled) : true,
    ttsEngine: prefs.tts_engine === 'kokoro' ? 'kokoro' : DEFAULT_TTS_ENGINE,
    bargeIn: Boolean(prefs.barge_in),
    voice: String(prefs.voice || (prefs.tts_engine === 'kokoro' ? DEFAULT_KOKORO_VOICE : DEFAULT_PIPER_VOICE)),
    speed: Number.isFinite(Number(prefs.speed)) ? Math.max(0.5, Math.min(2.0, Number(prefs.speed))) : DEFAULT_TTS_SPEED,
    sttModel: String(prefs.stt_model || DEFAULT_STT_MODEL),
    audioIn: null,
    audioOut: null,
    ready: false,
    setupRunning: false,
    setupNote: '',
    lastError: '',
  };

  let proc = null;
  let setupProc = null;
  let rpcSeq = 1;
  const pendingRpc = new Map();
  let startAfterSetup = null;

  function persistPrefs() {
    savePrefs(homeDir, {
      mode: state.mode,
      tts_enabled: state.ttsEnabled,
      tts_engine: state.ttsEngine,
      barge_in: state.bargeIn,
      voice: state.voice,
      speed: state.speed,
      stt_model: state.sttModel,
    });
  }

  function emit(evt) {
    if (typeof onEvent === 'function') {
      try { onEvent(evt); } catch {}
    }
  }

  function handleWorkerEvent(evt) {
    if (!evt || typeof evt !== 'object') return;
    const kind = evt.event;
    if (kind === 'response' && evt.id != null) {
      const waiter = pendingRpc.get(String(evt.id));
      if (waiter) {
        pendingRpc.delete(String(evt.id));
        clearTimeout(waiter.timer);
        waiter.resolve(evt);
      }
      return;
    }
    if (kind === 'status' && evt.id != null) {
      state.ready = Boolean(evt.ready);
      state.audioIn = evt.audio_in || state.audioIn;
      state.audioOut = evt.audio_out || state.audioOut;
      const waiter = pendingRpc.get(String(evt.id));
      if (waiter) {
        pendingRpc.delete(String(evt.id));
        clearTimeout(waiter.timer);
        waiter.resolve(evt);
      }
      return;
    }
    if (kind === 'boot') {
      state.ready = Boolean(evt.ready);
      state.audioIn = evt.audio_in || null;
      state.audioOut = evt.audio_out || null;
      emit(evt);
      return;
    }
    if (kind === 'state') {
      if (evt.phase) state.phase = String(evt.phase);
      if (evt.mode) state.mode = evt.mode === 'dictate' ? 'dictate' : 'duplex';
      if (typeof evt.muted === 'boolean') state.muted = evt.muted;
      if (evt.tts_engine) state.ttsEngine = String(evt.tts_engine);
      if (evt.voice) state.voice = String(evt.voice);
      emit(evt);
      return;
    }
    if (kind === 'ready') {
      state.ready = true;
      state.audioIn = evt.audio_in || state.audioIn;
      state.audioOut = evt.audio_out || state.audioOut;
      if (evt.tts_engine) state.ttsEngine = String(evt.tts_engine);
      if (evt.voice) state.voice = String(evt.voice);
      state.phase = state.muted ? 'muted' : 'listening';
      emit(evt);
      return;
    }
    if (kind === 'error') {
      state.lastError = String(evt.message || 'Voice error');
      if (evt.needs_setup) {
        state.active = false;
        state.phase = 'idle';
      }
      emit(evt);
      return;
    }
    emit(evt);
  }

  function ensureWorker() {
    if (proc && proc.exitCode === null && !proc.killed) return true;
    const py = resolvePythonBin();
    const args = process.platform === 'win32' ? ['-B', workerScript] : ['-EsB', workerScript];
    try {
      const child = spawn(py, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, TE_VOICE_HOME: homeDir },
      });
      proc = child;
      let errBuf = '';
      child.stderr.on('data', (chunk) => {
        errBuf = (errBuf + String(chunk)).slice(-600);
      });
      const rl = readline.createInterface({ input: child.stdout });
      rl.on('line', (line) => {
        const s = line.trim();
        if (!s) return;
        try {
          handleWorkerEvent(JSON.parse(s));
        } catch {}
      });
      child.on('exit', (code, signal) => {
        if (proc === child) proc = null;
        for (const [id, waiter] of pendingRpc.entries()) {
          clearTimeout(waiter.timer);
          waiter.reject(new Error(`Voice worker exited (${code ?? signal})`));
          pendingRpc.delete(id);
        }
        if (state.active) {
          state.active = false;
          state.phase = 'idle';
          state.lastError = errBuf.trim() || `Voice worker exited (${code ?? signal})`;
          emit({ event: 'worker_exit', code, signal, message: state.lastError });
        }
      });
      return true;
    } catch (err) {
      state.lastError = `Could not start voice worker: ${err.message}`;
      return false;
    }
  }

  function send(payload) {
    if (!proc || proc.exitCode !== null || !proc.stdin || proc.stdin.destroyed) return false;
    try {
      proc.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  function callRpc(payload, timeoutMs = 45_000) {
    if (!ensureWorker()) return Promise.reject(new Error(state.lastError || 'Voice worker unavailable'));
    const id = `rpc_${rpcSeq++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRpc.delete(id);
        reject(new Error(`Voice worker timed out on ${payload.cmd}`));
      }, timeoutMs);
      pendingRpc.set(id, { resolve, reject, timer });
      if (!send({ ...payload, id })) {
        clearTimeout(timer);
        pendingRpc.delete(id);
        reject(new Error('Failed to write to voice worker'));
      }
    });
  }

  function terminateWorker() {
    const child = proc;
    proc = null;
    if (!child) return;
    try {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.write(`${JSON.stringify({ cmd: 'shutdown' })}\n`);
        child.stdin.end();
      }
    } catch {}
    const killTimer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, 1200);
    killTimer.unref?.();
    child.once('exit', () => clearTimeout(killTimer));
  }

  function probeStatusSync() {
    // Fast filesystem check so /voice status never blocks the TUI event loop
    const pkgDir = path.join(homeDir, 'packages');
    const mDir = path.join(homeDir, 'models');
    const piperOk = fs.existsSync(path.join(mDir, 'piper', `${DEFAULT_PIPER_VOICE}.onnx`));
    const kokoroOk = fs.existsSync(path.join(mDir, 'kokoro-v1.0.int8.onnx'))
      && fs.existsSync(path.join(mDir, 'voices-v1.0.bin'));
    const pkgOk = fs.existsSync(path.join(pkgDir, 'faster_whisper'));
    const ready = Boolean(pkgOk && (piperOk || kokoroOk));
    state.ready = ready;
    return {
      ready,
      packagesOk: pkgOk,
      piperOk,
      kokoroOk,
      ttsEngines: [
        ...(piperOk ? ['piper'] : []),
        ...(kokoroOk ? ['kokoro'] : []),
      ],
      voiceHome: homeDir,
    };
  }

  function startSetup(sttModel = null) {
    if (state.setupRunning) {
      return { ok: true, message: state.setupNote || 'Voice setup is already running…' };
    }
    const target = String(sttModel || state.sttModel || DEFAULT_STT_MODEL);
    state.setupRunning = true;
    state.setupNote = `Installing local CPU voice (Whisper ${target} + Piper & Kokoro-82M)…`;
    const py = resolvePythonBin();
    const args = process.platform === 'win32'
      ? ['-B', workerScript, '--setup', '--stt-model', target]
      : ['-EsB', workerScript, '--setup', '--stt-model', target];
    try {
      const child = spawn(py, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, TE_VOICE_HOME: homeDir },
      });
      setupProc = child;
      const rl = readline.createInterface({ input: child.stdout });
      rl.on('line', (line) => {
        const s = line.trim();
        if (!s) return;
        try {
          const evt = JSON.parse(s);
          if (evt.event === 'setup_progress') {
            const pct = evt.percent != null ? ` (${evt.percent}%)` : '';
            state.setupNote = `Voice setup: ${evt.label || evt.message || 'downloading…'}${pct}`;
            emit(evt);
          } else if (evt.event === 'setup_done') {
            state.setupRunning = false;
            state.setupNote = '';
            state.ready = Boolean(evt.ready);
            emit(evt);
            if (evt.ready && startAfterSetup) {
              const mode = startAfterSetup;
              startAfterSetup = null;
              start(mode);
            }
          } else {
            emit(evt);
          }
        } catch {}
      });
      let errText = '';
      child.stderr.on('data', (d) => { errText = (errText + String(d)).slice(-400); });
      child.on('exit', (code) => {
        if (setupProc === child) setupProc = null;
        if (state.setupRunning) {
          state.setupRunning = false;
          state.setupNote = '';
          startAfterSetup = null;
          const msg = code === 0 ? 'Voice setup finished.' : `Voice setup failed (exit ${code})${errText ? `: ${errText.trim()}` : ''}`;
          state.lastError = code === 0 ? '' : msg;
          emit({ event: code === 0 ? 'setup_done' : 'setup_failed', ok: code === 0, ready: probeStatusSync().ready, message: msg });
        }
      });
      return { ok: true, message: state.setupNote };
    } catch (err) {
      state.setupRunning = false;
      state.setupNote = '';
      state.lastError = `Voice setup could not start: ${err.message}`;
      return { ok: false, message: state.lastError };
    }
  }

  function start(mode = 'duplex') {
    const targetMode = mode === 'dictate' ? 'dictate' : 'duplex';
    const check = probeStatusSync();
    if (!check.ready) {
      startAfterSetup = targetMode;
      return startSetup();
    }
    if (!ensureWorker()) {
      return { ok: false, message: state.lastError || 'Voice worker could not start.' };
    }
    state.mode = targetMode;
    state.active = true;
    state.muted = false;
    state.ttsEnabled = targetMode === 'duplex';
    state.phase = 'loading';
    state.lastError = '';
    persistPrefs();
    send({
      cmd: 'start',
      mode: state.mode,
      tts_engine: state.ttsEngine,
      voice: state.voice,
      speed: state.speed,
      stt_model: state.sttModel,
      tts_enabled: state.ttsEnabled,
      barge_in: state.bargeIn,
      muted: state.muted,
    });
    const msg = state.mode === 'duplex'
      ? `Starting duplex voice (Whisper ${state.sttModel} + ${state.ttsEngine} ${state.voice}, CPU)…`
      : `Starting voice dictation (Whisper ${state.sttModel}, CPU)…`;
    return { ok: true, message: msg };
  }

  function stop() {
    const wasActive = state.active;
    state.active = false;
    state.phase = 'idle';
    startAfterSetup = null;
    send({ cmd: 'stop' });
    terminateWorker();
    return { ok: true, message: wasActive ? 'Voice mode off.' : 'Voice mode is already off.' };
  }

  function speakReply(text, turnId = '') {
    if (!state.active || state.mode !== 'duplex' || !state.ttsEnabled) return false;
    const cleaned = sanitizeForSpeech(text);
    if (!cleaned) return false;
    return send({ cmd: 'speak', text: cleaned, turn_id: String(turnId || '') });
  }

  function cancelSpeech() {
    if (!state.active) return false;
    return send({ cmd: 'cancel_speech' });
  }

  function badge() {
    if (state.setupRunning) return 'VOICE SETUP';
    if (!state.active) return '';
    if (state.muted || state.phase === 'muted') return 'VOICE MUTED';
    if (state.phase === 'speaking') return 'SPEAKING';
    if (state.phase === 'speech') return 'HEARING';
    if (state.phase === 'transcribing') return 'TRANSCRIBING';
    if (state.phase === 'loading') return 'VOICE LOADING';
    return state.mode === 'dictate' ? 'VOICE DICTATE' : 'VOICE LIVE';
  }

  function statusSummary() {
    const check = probeStatusSync();
    const stateLbl = state.active ? state.phase : (state.setupRunning ? 'installing' : 'off');
    const modeLbl = state.active ? state.mode : `default=${state.mode}`;
    const ttsLbl = state.ttsEnabled ? `${state.ttsEngine} (${state.voice} @ ${state.speed.toFixed(2)}x)` : 'TTS off';
    const readyLbl = check.ready ? 'ready' : 'not installed (run /voice setup)';
    return `Voice ${stateLbl} · ${modeLbl} · STT Whisper ${state.sttModel} (CPU) · ${ttsLbl} · barge-in ${state.bargeIn ? 'on' : 'off'} · ${readyLbl}`;
  }

  function handleCommand(arg = '') {
    const parsed = parseVoiceCommand(arg);
    const act = parsed.action;
    if (act === 'error') return { ok: false, message: parsed.message };
    if (act === 'toggle') return state.active ? stop() : start('duplex');
    if (act === 'start') {
      if (state.active && state.mode === parsed.mode) {
        return { ok: true, message: `Voice ${state.mode} is already active (${state.phase}).` };
      }
      if (state.active) {
        state.mode = parsed.mode;
        state.ttsEnabled = state.mode === 'duplex';
        persistPrefs();
        send({ cmd: 'set_mode', mode: state.mode, tts_enabled: state.ttsEnabled });
        return { ok: true, message: `Voice switched to ${state.mode} mode.` };
      }
      return start(parsed.mode);
    }
    if (act === 'stop') return stop();
    if (act === 'mute') {
      state.muted = Boolean(parsed.muted);
      if (state.active) send({ cmd: 'mute', muted: state.muted });
      return { ok: true, message: state.muted ? 'Voice microphone muted.' : 'Voice microphone unmuted.' };
    }
    if (act === 'cancel_speech') {
      cancelSpeech();
      return { ok: true, message: 'Stopped speaking.' };
    }
    if (act === 'set_engine') {
      state.ttsEngine = parsed.engine;
      if (state.ttsEngine === 'kokoro' && !KNOWN_KOKORO_VOICES.includes(state.voice)) {
        state.voice = DEFAULT_KOKORO_VOICE;
      } else if (state.ttsEngine === 'piper' && !KNOWN_PIPER_VOICES.includes(state.voice)) {
        state.voice = DEFAULT_PIPER_VOICE;
      }
      persistPrefs();
      if (state.active) send({ cmd: 'set_tts', tts_engine: state.ttsEngine, voice: state.voice });
      return { ok: true, message: `TTS engine set to ${state.ttsEngine} (${state.voice}).` };
    }
    if (act === 'tts') {
      state.ttsEnabled = parsed.enabled === null ? !state.ttsEnabled : Boolean(parsed.enabled);
      persistPrefs();
      if (state.active) send({ cmd: 'set_tts', enabled: state.ttsEnabled });
      return { ok: true, message: state.ttsEnabled ? `Voice output (${state.ttsEngine} TTS) on.` : 'Voice output (TTS) off.' };
    }
    if (act === 'barge_in') {
      state.bargeIn = parsed.enabled === null ? !state.bargeIn : Boolean(parsed.enabled);
      persistPrefs();
      if (state.active) send({ cmd: 'set_tts', barge_in: state.bargeIn });
      return {
        ok: true,
        message: state.bargeIn
          ? 'Voice barge-in on (use headphones to avoid echo).'
          : 'Voice barge-in off (mic pauses while agent speaks).',
      };
    }
    if (act === 'list_voices') {
      return {
        ok: true,
        message: `Engine: ${state.ttsEngine} · voice: ${state.voice} (${state.speed.toFixed(2)}x) · Piper: ${KNOWN_PIPER_VOICES.join(', ')} · Kokoro: ${KNOWN_KOKORO_VOICES.slice(0, 8).join(', ')}…`,
      };
    }
    if (act === 'set_voice') {
      state.voice = parsed.voice;
      if (KNOWN_KOKORO_VOICES.includes(parsed.voice)) state.ttsEngine = 'kokoro';
      else if (KNOWN_PIPER_VOICES.includes(parsed.voice)) state.ttsEngine = 'piper';
      persistPrefs();
      if (state.active) send({ cmd: 'set_tts', tts_engine: state.ttsEngine, voice: state.voice });
      return { ok: true, message: `Voice set to ${state.voice} (${state.ttsEngine}).` };
    }
    if (act === 'set_speed') {
      state.speed = parsed.speed;
      persistPrefs();
      if (state.active) send({ cmd: 'set_tts', speed: state.speed });
      return { ok: true, message: `Voice speed set to ${state.speed.toFixed(2)}x.` };
    }
    if (act === 'set_model') {
      state.sttModel = parsed.sttModel;
      persistPrefs();
      if (state.active) return start(state.mode);
      return { ok: true, message: `Whisper STT model set to ${state.sttModel}.` };
    }
    if (act === 'setup') return startSetup(parsed.sttModel);
    if (act === 'status') return { ok: true, message: statusSummary() };
    return { ok: true, message: statusSummary() };
  }

  async function getStatus() {
    const quick = probeStatusSync();
    return {
      ...quick,
      active: state.active,
      phase: state.phase,
      mode: state.mode,
      muted: state.muted,
      tts: state.ttsEnabled,
      ttsEngine: state.ttsEngine,
      bargeIn: state.bargeIn,
      voice: state.voice,
      speed: state.speed,
      sttModel: state.sttModel,
      setupRunning: state.setupRunning,
      setupNote: state.setupNote,
      lastError: state.lastError,
      voices: {
        piper: [...KNOWN_PIPER_VOICES],
        kokoro: [...KNOWN_KOKORO_VOICES],
      },
      models: [...KNOWN_WHISPER_MODELS],
    };
  }

  async function transcribeWavB64(wavB64) {
    const check = probeStatusSync();
    if (!check.ready) {
      return { ok: false, needsSetup: true, error: 'Local voice is not installed yet. Run /voice setup.' };
    }
    const res = await callRpc({ cmd: 'transcribe_wav_b64', wav_b64: String(wavB64 || '') }, 60_000);
    return {
      ok: Boolean(res.ok),
      text: String(res.text || ''),
      sttMs: Number(res.stt_ms || 0),
      error: res.error || undefined,
    };
  }

  async function synthesizeWavB64(text, opts = {}) {
    const check = probeStatusSync();
    if (!check.ready) {
      return { ok: false, needsSetup: true, error: 'Local voice is not installed yet. Run /voice setup.' };
    }
    const res = await callRpc({
      cmd: 'synthesize_wav_b64',
      text: String(text || ''),
      tts_engine: opts.ttsEngine || state.ttsEngine,
      voice: opts.voice || state.voice,
      speed: opts.speed ?? state.speed,
    }, 60_000);
    return {
      ok: Boolean(res.ok),
      wavB64: String(res.wav_b64 || ''),
      sampleRate: Number(res.sample_rate || 22050),
      ttsMs: Number(res.tts_ms || 0),
      ttsEngine: String(res.tts_engine || state.ttsEngine),
      voice: String(res.voice || state.voice),
      error: res.error || undefined,
    };
  }

  function close() {
    state.active = false;
    state.phase = 'idle';
    if (setupProc) {
      try { setupProc.kill('SIGTERM'); } catch {}
      setupProc = null;
    }
    terminateWorker();
  }

  return {
    state,
    start,
    stop,
    startSetup,
    handleCommand,
    speakReply,
    cancelSpeech,
    badge,
    statusSummary,
    getStatus,
    transcribeWavB64,
    synthesizeWavB64,
    close,
  };
}
