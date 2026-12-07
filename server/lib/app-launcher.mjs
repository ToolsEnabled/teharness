// app-launcher.mjs — open the TEHarness hub in its own desktop window (`teharness app`).
//
// Order: a Chromium-family browser's app window (`--app=<url>`: no tabs or address bar, its own dock entry);
// on Linux without one, TEHarness's own WebKitGTK window through GNOME's gjs (desktop/teharness-window.js);
// otherwise the default browser. TEHARNESS_APP=chromium|webkit|browser picks one. Nothing is installed and no
// command runs through a shell: every launcher gets the address as one argument.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { effectiveUserHomeDir, isIsolatedSeatPath, nonSeatXdgDir } from './state-migration.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const WINDOW_SCRIPT = path.join(ROOT_DIR, 'desktop', 'teharness-window.js');

const LINUX_CHROMIUM = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'microsoft-edge-stable', 'brave-browser', 'vivaldi'];
const MAC_CHROMIUM = ['Google Chrome', 'Microsoft Edge', 'Brave Browser', 'Chromium', 'Vivaldi', 'Arc'];
const WIN_CHROMIUM = [
  ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
  ['Google', 'Chrome', 'Application', 'chrome.exe'],
  ['BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'],
];

/** The hub address as a clean http(s) URL, or null. */
export function normalizeAppUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    return u.href;
  } catch {
    return null;
  }
}

function findOnPath(name, env) {
  for (const dir of String(env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, name);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      if (fs.statSync(p).isFile()) return p;
    } catch {}
  }
  return null;
}

function gjsHasWebKit(gjs) {
  const probe = "const R=imports.gi.GIRepository;const r=R.Repository.get_default?R.Repository.get_default():new R.Repository();"
    + "const has=(n,v)=>{try{return r.enumerate_versions(n).includes(v)}catch(e){return false}};"
    + "print((has('WebKit2','4.1')&&has('Gtk','3.0'))||(has('WebKit','6.0')&&has('Gtk','4.0'))||(has('WebKit2','4.0')&&has('Gtk','3.0'))?'yes':'no')";
  const r = spawnSync(gjs, ['-c', probe], { encoding: 'utf8', timeout: 5000 });
  return r.status === 0 && String(r.stdout).trim().endsWith('yes');
}

/**
 * Decide how to open `url`. Pure apart from the probes passed in, so every platform can be tested anywhere.
 * probes: { platform, env, onPath(name) -> path|null, exists(path) -> bool, gjsWebKit(gjsPath) -> bool }
 * Returns { kind: 'chromium-app' | 'webkitgtk' | 'browser' | 'none', command, args, label, reason? }.
 */
export function chooseAppLauncher(url, probes) {
  const { platform, env = {}, onPath, exists, gjsWebKit } = probes;
  const want = String(env.TEHARNESS_APP || '').toLowerCase();
  const appArg = `--app=${url}`;

  const chromium = () => {
    if (platform === 'win32') {
      const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean);
      for (const parts of WIN_CHROMIUM) {
        for (const root of roots) {
          const p = path.win32.join(root, ...parts);
          if (exists(p)) return { kind: 'chromium-app', command: p, args: [appArg], label: path.win32.basename(p, '.exe') };
        }
      }
      return null;
    }
    if (platform === 'darwin') {
      const roots = ['/Applications'];
      const userHome = effectiveUserHomeDir(env);
      if (userHome) roots.push(path.posix.join(userHome, 'Applications'));
      for (const name of MAC_CHROMIUM) {
        for (const root of roots) {
          const app = path.posix.join(root, name + '.app');
          const executable = path.posix.join(app, 'Contents', 'MacOS', name);
          // Let Chromium forward --app to its existing profile process if it is already running.
          // A forced new instance through Launch Services can stall on that same profile.
          if (exists(executable)) return { kind: 'chromium-app', command: executable, args: ['--no-first-run', appArg], label: name, app };
        }
      }
      return null;
    }
    for (const name of LINUX_CHROMIUM) {
      const p = onPath(name);
      if (p) return { kind: 'chromium-app', command: p, args: [appArg], label: name };
    }
    return null;
  };
  const webkit = () => {
    if (platform === 'win32' || platform === 'darwin') return null;
    const gjs = onPath('gjs');
    if (!gjs || !gjsWebKit(gjs)) return null;
    return { kind: 'webkitgtk', command: gjs, args: [WINDOW_SCRIPT, url], label: 'TEHarness window (WebKitGTK)' };
  };
  const browser = () => {
    if (platform === 'win32') {
      const system = path.win32.join(env.SystemRoot || env.WINDIR || 'C:\\Windows', 'System32');
      return { kind: 'browser', command: path.win32.join(system, 'rundll32.exe'), args: [path.win32.join(system, 'url.dll') + ',FileProtocolHandler', url], label: 'default browser' };
    }
    if (platform === 'darwin') return { kind: 'browser', command: 'open', args: [url], label: 'default browser' };
    const opener = onPath('xdg-open');
    return opener
      ? { kind: 'browser', command: opener, args: [url], label: 'default browser' }
      : { kind: 'none', command: null, args: [], label: 'none', reason: 'no browser opener (xdg-open) found' };
  };

  if (platform !== 'win32' && platform !== 'darwin' && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
    return { kind: 'none', command: null, args: [], label: 'none', reason: 'no desktop display in this session (DISPLAY / WAYLAND_DISPLAY unset)' };
  }
  if (want === 'browser') return browser();
  if (want === 'webkit') {
    if (platform === 'darwin') return { kind: 'browser', command: 'open', args: ['-b', 'com.apple.Safari', url], label: 'Safari' };
    return webkit() || { kind: 'none', command: null, args: [], label: 'none', reason: 'gjs with WebKitGTK not found' };
  }
  if (want === 'chromium') return chromium() || { kind: 'none', command: null, args: [], label: 'none', reason: 'no Chromium-family browser found' };
  return chromium() || webkit() || browser();
}

// The macOS open helper acknowledges the handoff. It can stall while starting an app.
// A deadline terminates only the short-lived helper, leaving the browser and the hub alone.
function macHandoff(choice, env, timeout) {
  return new Promise((resolve, reject) => {
    const child = spawn(choice.command, choice.args, { env, timeout, killSignal: 'SIGKILL', stdio: 'ignore' });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) return resolve(choice);
      if (child.killed) return reject(new Error(`open timed out waiting for ${choice.label}`));
      reject(new Error(`open failed (${signal || 'exit ' + code})`));
    });
  });
}

async function startDesktopProcess(choice, env) {
  const child = spawn(choice.command, choice.args, { detached: true, stdio: 'ignore', env, shell: false, windowsHide: false });
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', resolve);
  });
  child.unref();
  return choice;
}

export function desktopProcessEnv(env = process.env) {
  const out = { ...env };
  if (isIsolatedSeatPath(out.HOME)) {
    const realHome = effectiveUserHomeDir(out);
    if (realHome) out.HOME = realHome;
  }
  for (const key of ['XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME']) {
    if (out[key] && !nonSeatXdgDir(out[key])) delete out[key];
  }
  return out;
}

/** Probe this machine and open the window. Returns the choice; throws if nothing could be started. */
export async function openAppWindow(rawUrl, { env = process.env, platform = process.platform, handoffTimeoutMs = 8000 } = {}) {
  const url = normalizeAppUrl(rawUrl);
  if (!url) throw new Error(`not an http(s) address: ${rawUrl}`);
  const cleanEnv = desktopProcessEnv(env);
  const choice = chooseAppLauncher(url, {
    platform,
    env: cleanEnv,
    onPath: (name) => findOnPath(name, cleanEnv),
    exists: (p) => fs.existsSync(p),
    gjsWebKit: gjsHasWebKit,
  });
  if (choice.kind === 'none') return choice;
  if (platform === 'darwin') {
    if (choice.kind !== 'chromium-app') return macHandoff(choice, cleanEnv, handoffTimeoutMs);
    try {
      return await startDesktopProcess(choice, cleanEnv);
    } catch (err) {
      const fallback = cleanEnv.TEHARNESS_APP?.toLowerCase() === 'chromium'
        ? { kind: 'browser', command: 'open', args: ['-a', choice.app, url], label: choice.label }
        : { kind: 'browser', command: 'open', args: [url], label: 'default browser' };
      try { return await macHandoff(fallback, cleanEnv, handoffTimeoutMs); }
      catch (fallbackError) { throw new Error(`${err.message}. Opening the URL in ${fallback.label} also failed: ${fallbackError.message}`); }
    }
  }
  return startDesktopProcess(choice, cleanEnv);
}
