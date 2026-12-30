/**
 * adapter-linux.mjs — the X11 backend for /screen-control.
 *
 * Capture: python3 + GObject-introspection (GdkX11 root-window pixbuf) — works
 * on X11 and under XWayland, no extra daemons.
 * Window list: wmctrl -lG. Window geometry/identity: xwininfo.
 * Input: xdotool (mouse move/click/drag/scroll, type, key).
 *
 * Every method is pure w.r.t. the rest of the system: it takes validated
 * input, runs short-lived child processes, and throws ScreenControlError.
 * Nothing here imports anything from TEHarness/TESolo, and nothing outside
 * this directory imports this file except adapter selection below.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { SCREEN_ERROR_CODES, screenError } from './errors.mjs';
import { windowPolicy, PROTECTED_RULE_TEXT } from './protected-window.mjs';

const execFileAsync = promisify(execFile);

const CAPTURE_SCRIPT = `
import sys, gi
gi.require_version('Gdk', '3.0')
gi.require_version('GdkPixbuf', '2.0')
from gi.repository import Gdk, GdkPixbuf
out, max_side = sys.argv[1], int(sys.argv[2])
disp = Gdk.Display.get_default()
if disp is None:
    print('NO_DISPLAY', end=''); sys.exit(2)
screen = disp.get_default_screen()
root = screen.get_root_window()
w, h = root.get_width(), root.get_height()
pix = Gdk.pixbuf_get_from_window(root, 0, 0, w, h)
if pix is None:
    print('CAPTURE_FAILED', end=''); sys.exit(3)
scale = min(1.0, max_side / float(max(w, h)))
if scale < 1.0:
    pix = pix.scale_simple(int(w * scale), int(h * scale), GdkPixbuf.InterpType.BILINEAR)
pix.savev(out, 'png', [], [])
print(f'{w}x{h}', end='')
`;

const MAX_STDOUT = 64 * 1024;

async function run(cmd, args, { timeoutMs = 10_000, env = process.env } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      timeout: timeoutMs, env, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
    });
    return { stdout: String(stdout).slice(0, MAX_STDOUT), stderr: String(stderr).slice(0, 2000) };
  } catch (err) {
    if (err.killed || err.signal) {
      throw screenError(SCREEN_ERROR_CODES.SCREEN_TIMEOUT, `${cmd} timed out after ${timeoutMs}ms`);
    }
    throw screenError(SCREEN_ERROR_CODES.SCREEN_COMMAND_FAILED, `${cmd} failed: ${String(err.message).slice(0, 300)}`);
  }
}

export function createLinuxAdapter({ display = null, allowSignIn = false, pythonBin = 'python3' } = {}) {
  const env = { ...process.env };
  if (display) env.DISPLAY = display;
  else if (!env.DISPLAY) env.DISPLAY = ':0';

  function requireTool(tool) {
    const dirs = String(env.PATH || '/usr/bin:/bin').split(':');
    for (const dir of dirs) {
      try { fs.accessSync(path.join(dir, tool), fs.constants.X_OK); return true; } catch {}
    }
    throw screenError(SCREEN_ERROR_CODES.TOOL_MISSING, `${tool} is not on PATH. Install it (e.g. sudo apt install ${tool}).`);
  }

  function supported() {
    if (process.platform !== 'linux') return { supported: false, reason: '/screen-control Linux backend requires Linux.' };
    try {
      execFileSync('xwininfo', ['-root'], { timeout: 5000, env, stdio: 'pipe' });
      return { supported: true };
    } catch {
      return { supported: false, reason: `Cannot reach X display ${env.DISPLAY}.` };
    }
  }

  async function geometry() {
    const { stdout } = await run('xdotool', ['getdisplaygeometry'], { env });
    const [width, height] = stdout.trim().split(/\s+/).map(Number);
    if (!Number.isFinite(width) || !Number.isFinite(height)) {
      throw screenError(SCREEN_ERROR_CODES.DISPLAY_UNAVAILABLE, 'Could not read display geometry.');
    }
    return { width, height };
  }

  /** List visible windows (protected rule applied). */
  async function listWindows() {
    requireTool('wmctrl');
    const { stdout } = await run('wmctrl', ['-lG'], { env });
    const windows = [];
    for (const line of stdout.split('\n')) {
      // wmctrl -lG: id desktop x y w h [x y w h] title — this build prints
      // only the absolute frame (6 numbers), so parse positionally.
      const parts = line.trim().split(/\s+/);
      if (parts.length < 8) continue;
      const [winId, desktop, x, y, width, height, ...titleParts] = parts;
      const title = titleParts.join(' ');
      if (!/^0x[0-9a-fA-F]+$/.test(winId)) continue;
      if (![desktop, x, y, width, height].every((v) => /^-?\d+$/.test(v))) continue;
      const program = await windowProgram(winId).catch(() => '');
      const policy = windowPolicy({ title, program }, { allowSignIn });
      windows.push({
        windowId: winId,
        desktop: Number(desktop),
        x: Number(x), y: Number(y), width: Number(width), height: Number(height),
        title,
        program,
        withheld: !policy.allowed,
        ...(policy.allowed ? {} : { matchedWord: policy.matchedWord }),
      });
    }
    return windows;
  }

  async function windowProgram(winId) {
    try {
      const { stdout } = await run('xdotool', ['getwindowpid', winId], { env, timeoutMs: 3000 });
      const pid = Number(stdout.trim());
      if (!Number.isFinite(pid) || pid <= 0) return '';
      return fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
    } catch {
      return '';
    }
  }

  /** Capture the whole screen to a PNG file; returns path + real/screen dims. */
  async function capture({ maxSide = 1280, outFile = null } = {}) {
    requireTool(pythonBin);
    const side = Math.min(2048, Math.max(64, Number(maxSide) || 1280));
    const dest = outFile && typeof outFile === 'string'
      ? outFile
      : path.join(os.tmpdir(), `screen-control-${Date.now()}-${Math.random().toString(36).slice(2)}.png`);
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    const { stdout, stderr } = await run(pythonBin, ['-c', CAPTURE_SCRIPT, dest, String(side)], { env, timeoutMs: 15_000 });
    if (stdout === 'NO_DISPLAY') throw screenError(SCREEN_ERROR_CODES.DISPLAY_UNAVAILABLE, `No X display ${env.DISPLAY}.`);
    if (stdout === 'CAPTURE_FAILED' || !fs.existsSync(dest)) {
      throw screenError(SCREEN_ERROR_CODES.SCREEN_COMMAND_FAILED, `Screen capture failed: ${stderr.slice(0, 200)}`);
    }
    const [realWidth, realHeight] = stdout.split('x').map(Number);
    const stat = fs.statSync(dest);
    return {
      path: dest,
      bytes: stat.size,
      screen: { width: realWidth, height: realHeight },
      image: { width: Math.round(realWidth * Math.min(1, side / Math.max(realWidth, realHeight))), height: Math.round(realHeight * Math.min(1, side / Math.max(realWidth, realHeight))) },
      scale: Math.min(1, side / Math.max(realWidth, realHeight)),
    };
  }

  async function windowGeometry(winId) {
    const { stdout } = await run('xwininfo', ['-id', winId], { env });
    const grab = (re) => { const m = re.exec(stdout); return m ? Number(m[1]) : null; };
    const x = grab(/Absolute upper-left X:\s+(\d+)/);
    const y = grab(/Absolute upper-left Y:\s+(\d+)/);
    const width = grab(/Width:\s+(\d+)/);
    const height = grab(/Height:\s+(\d+)/);
    const titleM = /Window id: \S+ \(has no name\)|"(.*)"/.exec(stdout);
    if (x === null || y === null || !width || !height) {
      throw screenError(SCREEN_ERROR_CODES.SCREEN_IDENTITY_STALE, `Window ${winId} no longer exists.`);
    }
    return { windowId: winId, x, y, width, height, title: titleM?.[1] || '' };
  }

  async function activateWindow(winId) {
    const geo = await windowGeometry(winId); // throws SCREEN_IDENTITY_STALE if gone
    const policy = windowPolicy({ title: geo.title, program: await windowProgram(winId).catch(() => '') }, { allowSignIn });
    if (!policy.allowed) throw screenError(SCREEN_ERROR_CODES.SCREEN_PROTECTED_WINDOW, policy.reason);
    await run('wmctrl', ['-i', '-a', winId], { env });
    return { activated: true, ...geo };
  }

  async function movePointer(x, y) {
    await run('xdotool', ['mousemove', String(Math.round(x)), String(Math.round(y))], { env });
  }

  async function click({ x, y, button = 'left', clicks = 1 }) {
    const btn = ['left', 'middle', 'right'].includes(button) ? button : 'left';
    await run('xdotool', ['mousemove', String(Math.round(x)), String(Math.round(y))], { env });
    await run('xdotool', ['click', '--repeat', String(Math.min(5, Math.max(1, clicks))), btn], { env });
  }

  async function drag({ fromX, fromY, toX, toY }) {
    await run('xdotool', ['mousemove', String(Math.round(fromX)), String(Math.round(fromY))], { env });
    await run('xdotool', ['mousedown', '1'], { env });
    await run('xdotool', ['mousemove', '--sync', String(Math.round(toX)), String(Math.round(toY))], { env });
    await run('xdotool', ['mouseup', '1'], { env });
  }

  async function scroll({ x, y, direction = 'down', amount = 3 }) {
    const btn = direction === 'up' ? '4' : '5';
    await run('xdotool', ['mousemove', String(Math.round(x)), String(Math.round(y))], { env });
    for (let i = 0; i < Math.min(10, Math.max(1, amount)); i += 1) {
      await run('xdotool', ['click', btn], { env, timeoutMs: 3000 });
    }
  }

  async function typeText(text) {
    const t = String(text);
    if (!t || t.length > 2000) throw screenError(SCREEN_ERROR_CODES.SCREEN_ACTION_INVALID, 'text must be 1-2000 characters.');
    // --clearmodifiers keeps the person's sticky keys intact; delay avoids dropped chars.
    await run('xdotool', ['type', '--delay', '12', '--clearmodifiers', '--', t], { env, timeoutMs: 30_000 });
  }

  async function pressKey(key) {
    const k = String(key || '').trim();
    if (!k || k.length > 40) throw screenError(SCREEN_ERROR_CODES.SCREEN_ACTION_INVALID, 'key must be a single xdotool keysym (e.g. Return, ctrl+s).');
    if (!/^[A-Za-z0-9]+(\+[A-Za-z0-9]+)*$/.test(k)) {
      throw screenError(SCREEN_ERROR_CODES.SCREEN_ACTION_INVALID, 'key must look like "Return" or "ctrl+shift+t".');
    }
    await run('xdotool', ['key', '--clearmodifiers', k], { env });
  }

  return Object.freeze({
    kind: 'linux-x11',
    supported,
    geometry,
    listWindows,
    windowGeometry,
    activateWindow,
    capture,
    movePointer,
    click,
    drag,
    scroll,
    typeText,
    pressKey,
    ruleText: PROTECTED_RULE_TEXT,
  });
}
