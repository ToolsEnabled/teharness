// Launch Firefox on a vault-owned profile and drive it over WebDriver BiDi.
// The vault never attaches to the person's everyday browser.
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { Bidi } from './bidi.js';
import { effectiveOsHome } from '../store.js';

const SNAP_ROOT = '/snap/firefox/current';
const SNAP_BINARY = SNAP_ROOT + '/usr/lib/firefox/firefox';

// Background services Firefox would otherwise contact on its own. The vault's
// browser should only reach the sites an agent asked to sign in to.
export const QUIET_PREFS = {
  'app.update.auto': false, 'app.update.enabled': false, 'app.normandy.enabled': false,
  'app.shield.optoutstudies.enabled': false, 'browser.discovery.enabled': false,
  'browser.newtabpage.enabled': false, 'browser.newtabpage.activity-stream.feeds.telemetry': false,
  'browser.newtabpage.activity-stream.feeds.topsites': false, 'browser.newtabpage.activity-stream.feeds.section.topstories': false,
  'browser.ping-centre.telemetry': false, 'browser.safebrowsing.malware.enabled': false,
  'browser.safebrowsing.phishing.enabled': false, 'browser.safebrowsing.downloads.enabled': false,
  'browser.safebrowsing.provider.mozilla.updateURL': '', 'browser.safebrowsing.provider.google4.updateURL': '',
  'browser.search.update': false, 'browser.startup.homepage_override.mstone': 'ignore',
  'browser.startup.page': 0, 'browser.aboutwelcome.enabled': false, 'browser.shell.checkDefaultBrowser': false,
  'datareporting.healthreport.uploadEnabled': false, 'datareporting.policy.dataSubmissionEnabled': false,
  'toolkit.telemetry.enabled': false, 'toolkit.telemetry.unified': false, 'toolkit.telemetry.server': '',
  'extensions.update.enabled': false, 'extensions.getAddons.cache.enabled': false, 'extensions.systemAddon.update.enabled': false,
  'network.captive-portal-service.enabled': false, 'network.connectivity-service.enabled': false,
  'network.prefetch-next': false, 'network.dns.disablePrefetch': true, 'network.http.speculative-parallel-limit': 0,
  'messaging-system.rsexperimentloader.enabled': false, 'services.settings.server': 'http://127.0.0.1:9/',
  'browser.sessionstore.resume_from_crash': false, 'signon.rememberSignons': false,
  'geo.enabled': false, 'media.gmp-manager.updateEnabled': false, 'dom.push.enabled': false,
  'widget.use-xdg-desktop-portal.file-picker': 0, 'widget.use-xdg-desktop-portal.mime-handler': 0,
  'widget.use-xdg-desktop-portal.open-uri': 0, 'widget.use-xdg-desktop-portal.settings': 0,
};

export function prefsText(extra = {}) {
  return Object.entries({ ...QUIET_PREFS, ...extra })
    .map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join('\n') + '\n';
}

let cachedSnapAaPrefix = null;

export function findFirefox(env = process.env, { probeAaExec = true } = {}) {
  if (env.TEAA_VAULT_FIREFOX) return { binary: env.TEAA_VAULT_FIREFOX, prefix: [], env: {}, kind: 'configured' };
  if (env.TEVAULT_FIREFOX) return { binary: env.TEVAULT_FIREFOX, prefix: [], env: {}, kind: 'configured' };
  if (process.platform === 'linux' && fsSync.existsSync(SNAP_BINARY)) {
    // The snap wrapper confines profiles to its own sandbox paths and fails inside
    // nested sandboxes (bwrap). Run the vendor binary under Ubuntu's firefox
    // AppArmor profile when available, or directly when already sandboxed.
    const snapEnv = {
      LD_LIBRARY_PATH: [`${SNAP_ROOT}/usr/lib/firefox`, `${SNAP_ROOT}/lib/x86_64-linux-gnu`, `${SNAP_ROOT}/usr/lib/x86_64-linux-gnu`].join(':'),
      SNAP: SNAP_ROOT, SNAP_NAME: 'firefox', SNAP_INSTANCE_NAME: 'firefox',
    };
    if (!probeAaExec) return { binary: SNAP_BINARY, prefix: [], kind: 'snap', env: snapEnv };
    if (cachedSnapAaPrefix === null) {
      const aa = ['/usr/bin/aa-exec', '/usr/sbin/aa-exec'].find(p => fsSync.existsSync(p));
      cachedSnapAaPrefix = (aa && spawnSync(aa, ['-p', 'firefox', '--', '/usr/bin/true']).status === 0)
        ? [aa, '-p', 'firefox', '--']
        : [];
    }
    return { binary: SNAP_BINARY, prefix: cachedSnapAaPrefix, kind: 'snap', env: snapEnv };
  }
  const osHome = process.platform === 'darwin' ? effectiveOsHome(env) : '';
  const candidates = {
    linux: ['/usr/lib/firefox/firefox', '/usr/lib/firefox-esr/firefox-esr', '/usr/bin/firefox-esr', '/usr/bin/firefox'],
    darwin: [
      '/Applications/Firefox.app/Contents/MacOS/firefox',
      ...(osHome ? [path.join(osHome, 'Applications', 'Firefox.app', 'Contents', 'MacOS', 'firefox')] : []),
    ],
    win32: ['C:\\Program Files\\Mozilla Firefox\\firefox.exe', 'C:\\Program Files (x86)\\Mozilla Firefox\\firefox.exe'],
  }[process.platform] || [];
  const binary = candidates.find(p => fsSync.existsSync(p));
  if (!binary) throw new Error('Firefox was not found. Install Firefox or set TEVAULT_FIREFOX.');
  return { binary, prefix: [], env: {}, kind: 'native' };
}

function x11SocketExists(display) {
  const m = /^:(\d+)(?:\.\d+)?$/.exec(String(display || '').trim());
  return Boolean(m && fsSync.existsSync(`/tmp/.X11-unix/X${m[1]}`));
}

// Discover an active local Linux graphical display when invoked over SSH or
// from a non-graphical unit without DISPLAY/WAYLAND_DISPLAY in env.
function isHeadlessOnly(env = process.env) {
  return env?.TEVAULT_HEADLESS_ONLY === '1'
    || env?.TEAA_VAULT_HEADLESS_ONLY === '1'
    || env?.MOZ_HEADLESS === '1';
}

export function discoverLocalDisplay(env = process.env) {
  if (isHeadlessOnly(env)) return null;
  if (env.TEAA_VAULT_NO_DISPLAY_DISCOVERY === '1' || env.TEVAULT_NO_DISPLAY_DISCOVERY === '1') return null;
  if (env.DISPLAY || env.WAYLAND_DISPLAY) return { display: env.DISPLAY || env.WAYLAND_DISPLAY, env: {} };
  if (process.platform !== 'linux') return null;
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (uid === null) return null;
  const runDir = env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
  const busPath = `${runDir}/bus`;
  const sysctl = ['/usr/bin/systemctl', '/bin/systemctl'].find(p => fsSync.existsSync(p));
  if (sysctl && fsSync.existsSync(busPath)) {
    const r = spawnSync(sysctl, ['--user', 'show-environment'], {
      env: { ...env, XDG_RUNTIME_DIR: runDir, DBUS_SESSION_BUS_ADDRESS: env.DBUS_SESSION_BUS_ADDRESS || `unix:path=${busPath}` },
      encoding: 'utf8', timeout: 2000,
    });
    if (r.status === 0 && r.stdout) {
      const vars = {};
      for (const line of r.stdout.split(/\r?\n/)) {
        const m = /^(DISPLAY|WAYLAND_DISPLAY|XAUTHORITY)=(.+)$/.exec(line);
        if (m) vars[m[1]] = m[2];
      }
      if (vars.DISPLAY && x11SocketExists(vars.DISPLAY)) {
        const extra = { DISPLAY: vars.DISPLAY, XDG_RUNTIME_DIR: runDir };
        if (vars.XAUTHORITY && fsSync.existsSync(vars.XAUTHORITY)) extra.XAUTHORITY = vars.XAUTHORITY;
        return { display: vars.DISPLAY, env: extra };
      }
      if (vars.WAYLAND_DISPLAY && fsSync.existsSync(path.join(runDir, vars.WAYLAND_DISPLAY))) {
        return { display: vars.WAYLAND_DISPLAY, env: { WAYLAND_DISPLAY: vars.WAYLAND_DISPLAY, XDG_RUNTIME_DIR: runDir } };
      }
    }
  }
  try {
    const st = fsSync.statSync('/tmp/.X11-unix/X0');
    if (st.uid === uid) {
      const xauth = [`${runDir}/gdm/Xauthority`, path.join(effectiveOsHome(env), '.Xauthority')].find(p => fsSync.existsSync(p));
      if (xauth) return { display: ':0', env: { DISPLAY: ':0', XAUTHORITY: xauth, XDG_RUNTIME_DIR: runDir } };
    }
  } catch { /* no X0 owned by user */ }
  return null;
}

// Resolve the display for a visible browser window. On Linux, require an active
// X11/Wayland display (returning null so callers fail closed with NO_DISPLAY).
// On macOS and Windows, GUI browsers attach directly to the desktop session.
function discoverDisplayXauthority(display, env = process.env) {
  const m = /^:(\d+)(?:\.\d+)?$/.exec(String(display || '').trim());
  if (!m) return null;
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (uid === null) return null;
  try {
    const lockPath = `/tmp/.X${m[1]}-lock`;
    const st = fsSync.statSync(lockPath);
    if (st.uid === uid) {
      const pid = Number(fsSync.readFileSync(lockPath, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0) {
        const procDir = `/proc/${pid}`;
        if (fsSync.statSync(procDir).uid === uid) {
          const args = fsSync.readFileSync(`${procDir}/cmdline`).toString('utf8').split('\0');
          const idx = args.indexOf('-auth');
          if (idx >= 0 && args[idx + 1]) {
            const authPath = args[idx + 1];
            const ast = fsSync.lstatSync(authPath);
            if (ast.isFile() && !ast.isSymbolicLink() && ast.uid === uid) return authPath;
          }
        }
      }
    }
  } catch { /* fallback to ambient XAUTHORITY */ }
  if (env.XAUTHORITY && fsSync.existsSync(env.XAUTHORITY)) return env.XAUTHORITY;
  return null;
}

export function resolveVisibleDisplay(env = process.env, platform = process.platform, explicitDisplay = null) {
  if (isHeadlessOnly(env)) return null;
  if (explicitDisplay) {
    const d = String(explicitDisplay).trim();
    if (!/^:\d{1,5}(?:\.\d{1,2})?$/.test(d)) return null;
    if (platform === 'linux') {
      if (!x11SocketExists(d)) return null;
      const extra = { DISPLAY: d };
      const xauth = discoverDisplayXauthority(d, env);
      if (xauth) extra.XAUTHORITY = xauth;
      return { display: d, env: extra, isolated: d !== (env.DISPLAY || '') };
    }
    return { display: d, env: { DISPLAY: d }, isolated: false };
  }
  if (platform === 'linux') return discoverLocalDisplay(env);
  return { display: platform === 'win32' ? 'desktop' : 'local', env: {} };
}

export async function findX11WindowId({ pid, display, env = process.env, timeoutMs = 1800 } = {}) {
  if (process.platform !== 'linux' || !pid || !display || !/^:\d+/.test(String(display))) return null;
  const xdotool = ['/usr/bin/xdotool', '/bin/xdotool'].find(p => fsSync.existsSync(p));
  const xwininfo = ['/usr/bin/xwininfo', '/bin/xwininfo'].find(p => fsSync.existsSync(p));
  if (!xdotool && !xwininfo) return null;
  const probeEnv = { ...env, DISPLAY: String(display), PATH: '/usr/bin:/bin' };
  const xauth = discoverDisplayXauthority(display, env);
  if (xauth) probeEnv.XAUTHORITY = xauth;
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const pids = new Set([Number(pid)]);
    try {
      for (const entry of fsSync.readdirSync('/proc')) {
        if (!/^\d+$/.test(entry)) continue;
        try {
          const statText = fsSync.readFileSync(`/proc/${entry}/stat`, 'utf8');
          const rparen = statText.lastIndexOf(')');
          const tail = rparen >= 0 ? statText.slice(rparen + 1).trim().split(/\s+/) : [];
          if (tail.length > 1 && pids.has(Number(tail[1]))) pids.add(Number(entry));
        } catch {}
      }
    } catch {}
    if (xdotool) {
      for (const p of pids) {
        const r = spawnSync(xdotool, ['search', '--onlyvisible', '--pid', String(p)], { env: probeEnv, encoding: 'utf8', timeout: 1000 });
        if (r.status === 0 && r.stdout) {
          for (const line of r.stdout.split(/\r?\n/)) {
            const dec = line.trim();
            if (!/^\d+$/.test(dec)) continue;
            const hex = '0x' + Number(dec).toString(16);
            if (xwininfo) {
              const wi = spawnSync(xwininfo, ['-id', hex], { env: probeEnv, encoding: 'utf8', timeout: 800 });
              const wm = /Width:\s*(\d+)/.exec(wi.stdout || '');
              const hm = /Height:\s*(\d+)/.exec(wi.stdout || '');
              if (wi.status === 0 && /IsViewable/.test(wi.stdout || '') && wm && hm && Number(wm[1]) >= 100 && Number(hm[1]) >= 80) return hex;
            } else {
              return hex;
            }
          }
        }
      }
    }
    if (xwininfo) {
      const rt = spawnSync(xwininfo, ['-root', '-tree'], { env: probeEnv, encoding: 'utf8', timeout: 1000 });
      if (rt.status === 0 && rt.stdout) {
        for (const line of rt.stdout.split(/\r?\n/)) {
          const m = /^\s*(0x[0-9a-fA-F]+)\s+"([^"]*)"\s*:\s*\(([^)]*)\)\s+(\d+)x(\d+)\+/.exec(line);
          if (m && /firefox|navigator|chrom|google-chrome/i.test(m[3]) && Number(m[4]) >= 100 && Number(m[5]) >= 80) {
            return '0x' + parseInt(m[1], 16).toString(16);
          }
        }
      }
    }
    await new Promise(r => setTimeout(r, 120));
  }
  return null;
}

export async function prepareProfile(profileDir, extraPrefs = {}) {
  await fs.mkdir(profileDir, { recursive: true, mode: 0o700 });
  await fs.chmod(profileDir, 0o700);
  await fs.writeFile(path.join(profileDir, 'user.js'), prefsText(extraPrefs), { mode: 0o600 });
}

async function waitFor(fn, timeoutMs, stepMs = 100) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) return null;
    await new Promise(r => setTimeout(r, stepMs));
  }
}

// Returns { bidi, contextId, profileDir, display, close() }.
export async function launchFirefox({ profileDir, headless = true, display, systemAccess = false, extraPrefs = {}, env = process.env, url = 'about:blank' } = {}) {
  const effectiveHeadless = Boolean(headless || isHeadlessOnly(env));
  await prepareProfile(profileDir, extraPrefs);
  const portFile = path.join(profileDir, 'WebDriverBiDiServer.json');
  await fs.rm(portFile, { force: true });
  const ff = findFirefox(env);
  const args = [...ff.prefix, ff.binary, '--no-remote', '--new-instance', '--profile', profileDir, '--remote-debugging-port', '0'];
  if (effectiveHeadless) args.push('--headless');
  if (systemAccess) args.push('--remote-allow-system-access');
  args.push(url);
  const childEnv = { ...env, ...ff.env, MOZ_CRASHREPORTER_DISABLE: '1', MOZ_REMOTE_SETTINGS_DEVTOOLS: undefined };
  delete childEnv.MOZ_REMOTE_SETTINGS_DEVTOOLS;
  if (!childEnv.HOME || !fsSync.existsSync(childEnv.HOME)) childEnv.HOME = profileDir;
  if (process.platform === 'linux') {
    childEnv.GTK_USE_PORTAL = '0';
    childEnv.GIO_USE_PORTALS = '0';
    childEnv.GDK_DEBUG = 'no-portals';
    childEnv.NO_AT_BRIDGE = '1';
    delete childEnv.AT_SPI_BUS_ADDRESS;
    delete childEnv.DBUS_STARTER_ADDRESS;
    delete childEnv.DBUS_STARTER_BUS_TYPE;
  }
  if (effectiveHeadless) {
    childEnv.MOZ_HEADLESS = '1';
    delete childEnv.DISPLAY;
    delete childEnv.WAYLAND_DISPLAY;
    if (process.platform === 'linux') childEnv.DBUS_SESSION_BUS_ADDRESS = 'disabled:';
  } else if (display) {
    childEnv.DISPLAY = display;
    delete childEnv.WAYLAND_DISPLAY;
    if (process.platform === 'linux' && display !== (process.env.DISPLAY || '')) {
      childEnv.DBUS_SESSION_BUS_ADDRESS = 'disabled:';
    }
  }
  const useProcessGroup = process.platform !== 'win32';
  const proc = spawn(args[0], args.slice(1), {
    env: childEnv,
    stdio: ['ignore', 'ignore', 'pipe'],
    detached: useProcessGroup,
    windowsHide: effectiveHeadless,
  });
  let stderrTail = '';
  proc.stderr.on('data', d => { stderrTail = (stderrTail + d).slice(-2000); });
  let exited = false;
  const killTree = (sig = 'SIGKILL') => {
    if (exited || !proc.pid) return;
    if (useProcessGroup) {
      try { process.kill(-proc.pid, sig); } catch {}
    }
    try { proc.kill(sig); } catch {}
  };
  const onParentExit = () => killTree('SIGKILL');
  process.once('exit', onParentExit);
  const markExited = () => {
    exited = true;
    process.off('exit', onParentExit);
  };
  proc.on('error', markExited);
  proc.on('exit', markExited);
  const port = await waitFor(async () => {
    if (exited) return 'exited';
    try { return JSON.parse(await fs.readFile(portFile, 'utf8')).ws_port; } catch { return null; }
  }, 45000);
  if (!port || port === 'exited') { killTree('SIGKILL'); throw new Error('Firefox did not start its automation endpoint.'); }
  let bidi;
  try {
    bidi = await Bidi.connect(`ws://127.0.0.1:${port}/session`);
    await bidi.send('session.new', { capabilities: { alwaysMatch: { acceptInsecureCerts: false, unhandledPromptBehavior: { default: 'dismiss' } } } });
  } catch (err) {
    try { bidi?.close(); } catch {}
    killTree('SIGKILL');
    throw err;
  }
  const tree = await bidi.send('browsingContext.getTree', { maxDepth: 0 });
  const contextId = tree.contexts[0].context;
  const handle = {
    bidi, proc, contextId, profileDir, headless: effectiveHeadless,
    display: effectiveHeadless ? null : (process.platform === 'linux' ? (childEnv.DISPLAY || childEnv.WAYLAND_DISPLAY || null) : (process.platform === 'win32' ? 'desktop' : 'local')),
    firefox: ff.kind,
    get exited() { return exited; },
    async close() {
      if (!exited) {
        try { await bidi.send('browser.close', {}, 4000); } catch {}
        bidi.close();
        if (!await waitFor(() => exited, 5000)) { killTree('SIGTERM'); await waitFor(() => exited, 3000); }
        if (!exited) killTree('SIGKILL');
      }
      await waitFor(() => exited, 2000);
      process.off('exit', onParentExit);
    },
  };
  return handle;
}

// Navigate and wait for the load event.
export async function navigate(h, url, timeoutMs = 30000) {
  return h.bidi.send('browsingContext.navigate', { context: h.contextId, url, wait: 'complete' }, timeoutMs);
}

// Evaluate a function in the page. Results are used internally only.
export async function evaluate(h, fnSource, args = [], { awaitPromise = true, context } = {}) {
  const r = await h.bidi.send('script.callFunction', {
    functionDeclaration: fnSource, awaitPromise, target: { context: context || h.contextId },
    arguments: args.map(a => ({ type: 'string', value: String(a) })), resultOwnership: 'none',
  });
  if (r.type === 'exception') throw new Error('Page script failed.');
  return deserialize(r.result);
}

export function deserialize(v) {
  if (!v) return v;
  switch (v.type) {
    case 'undefined': case 'null': return null;
    case 'string': case 'number': case 'boolean': return v.value;
    case 'array': return v.value.map(deserialize);
    case 'object': return Object.fromEntries(v.value.map(([k, x]) => [typeof k === 'string' ? k : deserialize(k), deserialize(x)]));
    default: return null;
  }
}
