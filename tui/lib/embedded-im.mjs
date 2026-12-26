// Embedded Instance Manager controller for TEHarness's Instances tab.
// Runs the shared `te-instance-manager` program inside a real POSIX PTY sized to
// the Instances tab pane so TEHarness never leaves its terminal or tab chrome.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { VTScreen } from './vt-screen.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_PTY_HOST_PATH = path.join(__dirname, 'pty-host.py');

const NAMED_KEY_SEQUENCES = {
  return: '\r',
  enter: '\r',
  tab: '\t',
  escape: '\x1b',
  backspace: '\x7f',
  delete: '\x1b[3~',
  space: ' ',
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  left: '\x1b[D',
  home: '\x1b[H',
  end: '\x1b[F',
  pageup: '\x1b[5~',
  pagedown: '\x1b[6~',
  f2: '\x1bOQ',
  f3: '\x1bOR',
  f4: '\x1bOS',
  f5: '\x1b[15~',
  f6: '\x1b[17~',
  f7: '\x1b[18~',
};

export function encodeKeyToPty(str, key = {}) {
  const name = String(key?.name || '').toLowerCase();
  if (key?.ctrl && !key?.meta) {
    if (name === 'c') return '\x03';
    if (name === 'u') return '\x15';
    if (name === 'd') return '\x04';
    if (name === 'w') return '\x17';
    if (name === 'a') return '\x01';
    if (name === 'e') return '\x05';
    return '';
  }
  if (key?.meta) return '';
  if (name === 'tab' && key?.shift) return '\x1b[Z';
  if (NAMED_KEY_SEQUENCES[name]) return NAMED_KEY_SEQUENCES[name];
  if (typeof str === 'string' && str.length > 0) {
    // Allow printable characters (including space and Unicode) while blocking raw control bytes.
    const code = str.codePointAt(0);
    if (code >= 0x20 && code !== 0x7f) return str;
  }
  return '';
}

export function encodeMouseToPty(button, col, row, phase = 'down') {
  const b = Math.max(0, Number(button) | 0);
  const c = Math.max(1, Number(col) | 0);
  const r = Math.max(1, Number(row) | 0);
  return `\x1b[<${b};${c};${r}${phase === 'up' ? 'm' : 'M'}`;
}

export function findPython3(env = process.env, fsMod = fs, pathMod = path) {
  const candidates = [];
  if (env?.PYTHON3 && pathMod.isAbsolute(env.PYTHON3)) candidates.push(env.PYTHON3);
  candidates.push('/usr/bin/python3', '/usr/local/bin/python3');
  for (const dir of String(env?.PATH || '').split(pathMod.delimiter || ':')) {
    if (!dir || !pathMod.isAbsolute(dir)) continue;
    candidates.push(pathMod.join(dir, 'python3'));
  }
  for (const cand of candidates) {
    try {
      fsMod.accessSync(cand, fsMod.constants.X_OK);
      return cand;
    } catch {}
  }
  return null;
}

export function embeddedPtyAvailable({
  platform = process.platform,
  env = process.env,
  fsMod = fs,
  pathMod = path,
  ptyHostPath = DEFAULT_PTY_HOST_PATH,
} = {}) {
  if (platform === 'win32') return false;
  try { fsMod.accessSync(ptyHostPath, fsMod.constants.R_OK); } catch { return false; }
  return Boolean(findPython3(env, fsMod, pathMod));
}

function safeReadJson(fsMod, file) {
  if (!file) return null;
  try { return JSON.parse(fsMod.readFileSync(file, 'utf8')); } catch { return null; }
}

export function createEmbeddedInstanceManager({
  exe,
  args = [],
  mode = 'pick',
  cols = 100,
  rows = 28,
  env = process.env,
  resultFile = null,
  pickDir = null,
  spawnIntent = null,
  spawnFn = spawn,
  fsMod = fs,
  pathMod = path,
  ptyHostPath = DEFAULT_PTY_HOST_PATH,
  pythonExe = null,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  onFrame = () => {},
  onResult = () => {},
  onExit = () => {},
} = {}) {
  const width = Math.max(12, cols | 0);
  const height = Math.max(6, rows | 0);
  const screen = new VTScreen(width, height);
  const py = pythonExe || findPython3(env, fsMod, pathMod);
  const usePtyHost = Boolean(py && ptyHostPath);
  const spawnCmd = usePtyHost ? py : exe;
  const spawnArgs = usePtyHost
    ? ['-I', '-B', ptyHostPath, String(width), String(height), '--', exe, ...args]
    : args;

  let closed = false;
  let exited = false;
  let resultHandled = false;
  let released = false;
  let pollTimer = null;
  let syncFlushTimer = null;
  let resolveDone = null;
  const done = new Promise((resolve) => { resolveDone = resolve; });

  const child = spawnFn(spawnCmd, spawnArgs, {
    stdio: usePtyHost ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
    env: {
      ...env,
      TERM: env?.TERM || 'xterm-256color',
      COLORTERM: env?.COLORTERM || 'truecolor',
    },
  });

  const ctrlStream = usePtyHost && Array.isArray(child?.stdio) ? child.stdio[3] : null;
  try { child?.stdin?.on?.('error', () => {}); } catch {}
  try { ctrlStream?.on?.('error', () => {}); } catch {}

  const cleanupDir = () => {
    const dir = pickDir;
    pickDir = null;
    if (!dir) return;
    const t = setTimeoutFn(() => {
      try { fsMod.rmSync(dir, { recursive: true, force: true }); } catch {}
    }, 3000);
    t?.unref?.();
  };

  const release = () => {
    if (released) return;
    released = true;
    if (resultFile) {
      try { fsMod.writeFileSync(`${resultFile}.done`, '', { mode: 0o600 }); } catch {}
    }
    if (exited) cleanupDir();
  };

  const handleResult = (res) => {
    if (resultHandled) return;
    resultHandled = true;
    session.connecting = true;
    if (pollTimer) { clearIntervalFn(pollTimer); pollTimer = null; }
    Promise.resolve(onResult(res, release)).finally(() => {
      release();
      resolveDone?.({ ok: true, result: res });
    });
  };

  const finishExit = (code, err = null) => {
    if (exited) return;
    exited = true;
    session.alive = false;
    if (pollTimer) { clearIntervalFn(pollTimer); pollTimer = null; }
    if (syncFlushTimer) { clearTimeoutFn(syncFlushTimer); syncFlushTimer = null; }
    if (!resultHandled && resultFile) {
      const r = safeReadJson(fsMod, resultFile);
      if (r && r.ok && r.instance) {
        handleResult(r);
        return;
      }
      cleanupDir();
      onExit({ code, result: r, hadFrame: session.hadFrame, error: err, closed });
      resolveDone?.({ ok: false, code, result: r, closed });
      return;
    }
    if (released || !resultFile) cleanupDir();
    if (!resultHandled) {
      onExit({ code, result: null, hadFrame: session.hadFrame, error: err, closed });
      resolveDone?.({ ok: false, code, result: null, closed });
    }
  };

  const session = {
    mode,
    exe,
    args,
    resultFile,
    spawnIntent,
    cols: width,
    rows: height,
    screen,
    child,
    alive: true,
    hadFrame: false,
    connecting: false,
    done,
    release,
    write(data) {
      if (closed || exited || !data) return;
      try { child?.stdin?.write?.(data); } catch {}
    },
    sendKey(str, key) {
      const seq = encodeKeyToPty(str, key);
      if (!seq) return false;
      session.write(seq);
      return true;
    },
    sendMouse(button, col, row, phase = 'down') {
      const c = Math.max(1, Math.min(session.cols, col | 0));
      const r = Math.max(1, Math.min(session.rows, row | 0));
      session.write(encodeMouseToPty(button, c, r, phase));
    },
    resize(newCols, newRows) {
      const c = Math.max(12, newCols | 0);
      const r = Math.max(6, newRows | 0);
      if (c === session.cols && r === session.rows) return;
      session.cols = c;
      session.rows = r;
      screen.resize(c, r);
      if (!closed && !exited && ctrlStream?.writable) {
        try { ctrlStream.write(`R ${c} ${r}\n`); } catch {}
      }
    },
    renderLines(targetW, targetH, defaultBgAnsi = '', defaultFgAnsi = '') {
      return screen.renderLines(targetW, targetH, defaultBgAnsi, defaultFgAnsi);
    },
    close() {
      if (closed) return;
      closed = true;
      session.alive = false;
      if (pollTimer) { clearIntervalFn(pollTimer); pollTimer = null; }
      if (syncFlushTimer) { clearTimeoutFn(syncFlushTimer); syncFlushTimer = null; }
      release();
      try { if (ctrlStream?.writable) ctrlStream.end('Q\n'); } catch {}
      try { child?.stdin?.end?.(); } catch {}
      if (!exited) {
        const killTimer = setTimeoutFn(() => {
          if (!exited) {
            try { child?.kill?.('SIGTERM'); } catch {}
          }
        }, 250);
        killTimer?.unref?.();
      }
      cleanupDir();
    },
  };

  child?.stdout?.on?.('data', (chunk) => {
    const ready = screen.write(chunk);
    if (screen.hasOutput) session.hadFrame = true;
    if (ready) {
      if (syncFlushTimer) { clearTimeoutFn(syncFlushTimer); syncFlushTimer = null; }
      onFrame();
    } else if (screen.syncDepth > 0 && !syncFlushTimer) {
      syncFlushTimer = setTimeoutFn(() => {
        syncFlushTimer = null;
        if (!exited) onFrame();
      }, 60);
      syncFlushTimer?.unref?.();
    }
  });

  child?.on?.('error', (err) => finishExit(127, err));
  child?.on?.('exit', (code) => finishExit(code ?? 1, null));

  if (resultFile) {
    pollTimer = setIntervalFn(() => {
      const r = safeReadJson(fsMod, resultFile);
      if (r && r.ok && r.instance) handleResult(r);
    }, 150);
    pollTimer?.unref?.();
  }

  return session;
}
