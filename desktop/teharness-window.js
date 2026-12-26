// teharness-window.js — TEHarness in its own desktop window, for Linux desktops that have GNOME's `gjs` and WebKitGTK
// (Ubuntu, Fedora and most GNOME systems ship both). Nothing to install and nothing to build.
//
//   gjs teharness-window.js <hub-url>
//
// `teharness app` starts this when no Chromium-family browser is available for an app window. One window per
// desktop session: running it again brings the window forward (and switches it to the hub address given).
// Pages of the hub open in the window; links to other sites open in the system browser.
/* global imports, ARGV */
'use strict';

const System = imports.system;
const GLib = imports.gi.GLib;
const Gio = imports.gi.Gio;
const GIRepository = imports.gi.GIRepository;

const APP_ID = 'ai.toolsenabled.TEHarness';
const TITLE = 'TEHarness';

function hubUrlFrom(args) {
  const raw = args.find((a) => /^https?:\/\//i.test(String(a || '')));
  if (!raw) return null;
  try {
    const u = GLib.Uri.parse(raw, GLib.UriFlags.NONE);
    const scheme = String(u.get_scheme() || '').toLowerCase();
    const host = String(u.get_host() || '').trim();
    if ((scheme !== 'http' && scheme !== 'https') || !host) return null;
    if ((typeof u.get_user === 'function' && u.get_user()) || (typeof u.get_password === 'function' && u.get_password())) return null;
    return u.to_string();
  } catch (e) {
    return null;
  }
}

function originOf(uri) {
  try {
    const u = GLib.Uri.parse(String(uri), GLib.UriFlags.NONE);
    const scheme = String(u.get_scheme() || '').toLowerCase();
    const host = String(u.get_host() || '').trim().toLowerCase();
    if ((scheme !== 'http' && scheme !== 'https') || !host) return null;
    let port = u.get_port();
    if (port < 0) port = scheme === 'https' ? 443 : 80;
    return `${scheme}://${host}:${port}`;
  } catch (e) {
    return null;
  }
}

function isSameHubOrigin(uri) {
  if (!hubOrigin) return false;
  const origin = originOf(uri);
  return Boolean(origin && origin === hubOrigin);
}

// Pick the WebKitGTK API the system has without loading the wrong GTK first (GTK 3 and 4 cannot share a process).
const repo = GIRepository.Repository.get_default ? GIRepository.Repository.get_default() : new GIRepository.Repository();
function hasVersion(ns, version) {
  try {
    return repo.enumerate_versions(ns).includes(version);
  } catch (e) {
    return false;
  }
}
let api = null;
if (hasVersion('WebKit2', '4.1') && hasVersion('Gtk', '3.0')) api = { gtk: '3.0', ns: 'WebKit2', ver: '4.1' };
else if (hasVersion('WebKit', '6.0') && hasVersion('Gtk', '4.0')) api = { gtk: '4.0', ns: 'WebKit', ver: '6.0' };
else if (hasVersion('WebKit2', '4.0') && hasVersion('Gtk', '3.0')) api = { gtk: '3.0', ns: 'WebKit2', ver: '4.0' };
if (!api) {
  printerr('TEHarness window: WebKitGTK for gjs was not found (install gir1.2-webkit2-4.1 or gir1.2-webkit-6.0), or open the hub address in a browser.');
  System.exit(3);
}
imports.gi.versions.Gtk = api.gtk;
imports.gi.versions[api.ns] = api.ver;
let Gdk = null;
try {
  imports.gi.versions.Gdk = api.gtk;
  Gdk = imports.gi.Gdk;
} catch (e) {}
const Gtk = imports.gi.Gtk;
const WebKit = imports.gi[api.ns];
const GTK4 = api.gtk === '4.0';

const dataHome = GLib.getenv('XDG_DATA_HOME') || GLib.build_filenamev([GLib.get_home_dir(), '.local', 'share']);
const cacheHome = GLib.getenv('XDG_CACHE_HOME') || GLib.build_filenamev([GLib.get_home_dir(), '.cache']);
const dataDir = GLib.build_filenamev([dataHome, 'teharness', 'app-webdata']);
const cacheDir = GLib.build_filenamev([cacheHome, 'teharness', 'app-webcache']);
GLib.mkdir_with_parents(dataDir, 0o700);
GLib.mkdir_with_parents(cacheDir, 0o700);
const SCRIPT_DIR = GLib.path_get_dirname(System.programPath || System.programInvocationName || '.');
const ICON = GLib.build_filenamev([SCRIPT_DIR, '..', 'web', 'assets', 'brand-icon.svg']);
// The window's title bar follows the hub's light/dark theme. The last theme is kept here so the next window opens in it.
const THEME_FILE = GLib.build_filenamev([dataDir, 'window-theme']);

function readSavedTheme() {
  try {
    const [ok, bytes] = GLib.file_get_contents(THEME_FILE);
    let t = '';
    if (ok) t = (typeof TextDecoder === 'function' ? new TextDecoder().decode(bytes) : imports.byteArray.toString(bytes)).trim();
    return t === 'light' ? 'light' : 'dark';
  } catch (e) {
    return 'dark';
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function openInBrowser(uri) {
  const safe = String(uri || '').trim();
  if (!/^(https?|mailto):/i.test(safe)) return;
  try {
    Gio.AppInfo.launch_default_for_uri(safe, null);
  } catch (e) {
    printerr(`TEHarness window: could not open ${safe} in the browser: ${e.message}`);
  }
}

let hubUrl = null;
let hubOrigin = null;
let view = null;
let retryId = 0;
let crashRestartId = 0;
let recentCrashTimes = [];
let chromeWindow = null;
let chromeHeader = null;
let chromeTitle = null;
let chromeTheme = null;

function clearTimers() {
  if (retryId) {
    try { GLib.source_remove(retryId); } catch (e) {}
    retryId = 0;
  }
  if (crashRestartId) {
    try { GLib.source_remove(crashRestartId); } catch (e) {}
    crashRestartId = 0;
  }
}

function setChromeClass(widget, name, on) {
  if (!widget) return;
  try {
    if (typeof widget.add_css_class === 'function') {
      if (on) widget.add_css_class(name);
      else widget.remove_css_class(name);
    } else if (widget.get_style_context) {
      const ctx = widget.get_style_context();
      if (on) ctx.add_class(name);
      else ctx.remove_class(name);
    }
  } catch (e) {}
}

// Light or dark title bar, matching the page. GTK's dark preference also decides WebKit's native controls (select
// menus, scrollbars), so it follows the page too.
function applyChromeTheme(theme) {
  const next = theme === 'light' ? 'light' : 'dark';
  if (next === chromeTheme) return;
  chromeTheme = next;
  try {
    const gtkSettings = Gtk.Settings.get_default();
    if (gtkSettings) gtkSettings.gtk_application_prefer_dark_theme = next === 'dark';
  } catch (e) {}
  setChromeClass(chromeWindow, 'teharness-light', next === 'light');
  setChromeClass(chromeHeader, 'teharness-light', next === 'light');
  try { GLib.file_set_contents(THEME_FILE, next); } catch (e) {}
}

// Runs in each hub page: reports the page's data-te-theme now and whenever it changes.
const THEME_REPORTER = `(function () {
  try {
    var h = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.teharnessTheme;
    var root = document.documentElement;
    if (!h || !root) return;
    var last = null;
    var send = function () {
      var t = root.getAttribute('data-te-theme');
      if ((t === 'light' || t === 'dark') && t !== last) { last = t; h.postMessage(t); }
    };
    send();
    new MutationObserver(send).observe(root, { attributes: true, attributeFilter: ['data-te-theme'] });
  } catch (e) {}
})();`;

function wireThemeReporter(v) {
  try {
    const ucm = v.get_user_content_manager();
    if (!ucm) return;
    if (GTK4) ucm.register_script_message_handler('teharnessTheme', null);
    else ucm.register_script_message_handler('teharnessTheme');
    ucm.connect('script-message-received::teharnessTheme', (_ucm, result) => {
      try {
        if (!isSameHubOrigin(v.get_uri())) return;
        const value = result && typeof result.get_js_value === 'function' ? result.get_js_value() : result;
        const theme = value && typeof value.to_string === 'function' ? value.to_string() : String(value);
        if (theme === 'light' || theme === 'dark') applyChromeTheme(theme);
      } catch (e) {}
    });
    ucm.add_script(WebKit.UserScript.new(
      THEME_REPORTER,
      WebKit.UserContentInjectedFrames.TOP_FRAME,
      WebKit.UserScriptInjectionTime.END,
      null,
      null
    ));
  } catch (e) {
    printerr(`TEHarness window: the title bar will not follow the light theme (${e.message})`);
  }
}

// What the page asks the window for: to end, and to open an address in the system browser.
function wirePageHandlers(v) {
  const ucm = v.get_user_content_manager();
  const handle = (name, act) => {
    try {
      if (GTK4) ucm.register_script_message_handler(name, null);
      else ucm.register_script_message_handler(name);
      ucm.connect(`script-message-received::${name}`, (_ucm, result) => {
        if (!isSameHubOrigin(v.get_uri())) return;
        const value = result && typeof result.get_js_value === 'function' ? result.get_js_value() : result;
        act(value.to_string());
      });
    } catch (e) {
      printerr(`TEHarness window: ${name} does not work here (${e.message})`);
    }
  };
  handle('teharnessQuit', () => app.quit());
  handle('teharnessOpen', openInBrowser);
  // The TUI names its window, for example with the number of things that need a person.
  v.connect('notify::title', () => {
    const title = (isSameHubOrigin(v.get_uri()) && v.get_title()) || TITLE;
    if (chromeWindow) chromeWindow.set_title(title);
    if (chromeTitle) chromeTitle.set_label(title);
    else if (chromeHeader) chromeHeader.set_title(title);
  });
}

// The page says goodbye before the window goes, so that its TUI ends at once instead of waiting for it to come back.
function closeWindow(win) {
  if (!view) return false;
  const goodbye = "dispatchEvent(new Event('pagehide'))";
  try {
    if (typeof view.evaluate_javascript === 'function') view.evaluate_javascript(goodbye, -1, null, null, null, null);
    else view.run_javascript(goodbye, null, null);
  } catch (e) {}
  win.hide();
  GLib.timeout_add(GLib.PRIORITY_DEFAULT, 200, () => { win.destroy(); return GLib.SOURCE_REMOVE; });
  return true;
}

// Open the window immediately, even when the private hub is still starting.
// The signed URL is only passed over a private pipe. Keep the clean workspace
// URL for reactivation and crash recovery, never a consumed login ticket.
let tunnelLaunch = false;
let connecting = false;
let attempts = 0;
let sessionChild = null;
let connectionEpoch = 0;

function showConnection(waiting) {
  if (!view) return;
  const light = readSavedTheme() === 'light';
  const heading = waiting ? 'Waiting for your hub' : 'Connecting to your workspace';
  const detail = waiting ? 'TEHarness will reconnect automatically. Press F5 to try now.' :
    'Checking the connection and restoring your session…';
  view.load_html(`<!doctype html><meta charset="utf-8"><title>TEHarness</title>
<style>
body{margin:0;background:${light ? '#f5f6f9' : '#0b0b0d'};color:${light ? '#19191e' : '#ededf0'};display:grid;place-items:center;height:100vh;font:15px/1.55 system-ui,sans-serif}
main{max-width:28rem;padding:2rem;text-align:center}h1{font-size:21px;font-weight:550;letter-spacing:-.02em;margin:1em 0 .35em}p{margin:0;opacity:.78}
i{display:inline-block;width:28px;height:28px;border:3px solid #84848e40;border-top-color:${light ? '#007965' : '#65d9be'};border-radius:50%}
@media(prefers-reduced-motion:no-preference){i{animation:spin 1.1s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}}
</style><main role="status"><i aria-hidden="true"></i><h1>${heading}</h1><p>${detail}</p></main>`, 'about:blank');
}

function retryConnection() {
  if (!view || retryId) return;
  connecting = true;
  showConnection(true);
  retryId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, Math.min(15, 2 ** Math.min(4, ++attempts)), () => {
    retryId = 0;
    connectWindow();
    return GLib.SOURCE_REMOVE;
  });
}

function connectWindow() {
  if (!view || !hubUrl || sessionChild) return;
  clearTimers();
  if (!tunnelLaunch) { view.load_uri(hubUrl); return; }
  const epoch = ++connectionEpoch;
  connecting = true;
  if (!attempts) showConnection(false);
  const helper = GLib.build_filenamev([GLib.get_home_dir(), '.local', 'bin', 'teharness']);
  try {
    const child = Gio.Subprocess.new([helper, 'app', '--desktop-session'],
      Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
    sessionChild = child;
    child.communicate_utf8_async(null, null, (proc, result) => {
      if (epoch !== connectionEpoch || !view) return;
      sessionChild = null;
      try {
        const [, value] = proc.communicate_utf8_finish(result);
        const url = value.trim();
        if (proc.get_successful() && (url === hubUrl || url.startsWith(hubUrl + '?login=')) &&
            isSameHubOrigin(url) && !/[\x00-\x20]/.test(url)) {
          view.load_uri(url);
          return;
        }
      } catch (e) {}
      retryConnection();
    });
  } catch (e) {
    sessionChild = null;
    retryConnection();
  }
}

function endConnection() {
  ++connectionEpoch;
  sessionChild = null;
  connecting = false;
  attempts = 0;
  clearTimers();
}

function reloadWindow(hard) {
  if (!view) return;
  if (connecting || retryId) { connectWindow(); return; }
  if (hard) view.reload_bypass_cache();
  else view.reload();
}

function showUnreachable(failingUri) {
  if (tunnelLaunch) { retryConnection(); return; }
  const page = `<!doctype html><meta charset="utf-8"><title>${TITLE}</title>
<style>html{color-scheme:dark light}body{font:15px/1.5 system-ui,sans-serif;margin:0;display:grid;place-items:center;height:100vh;background:#0b0b0d;color:#e8e8ea}
main{max-width:34rem;padding:2rem}h1{font-size:1.2rem;margin:0 0 .5rem}code{background:#1c1c20;padding:.1rem .35rem;border-radius:.3rem}
p{color:#b4b4ba}</style><main><h1>Waiting for the TEHarness hub</h1>
<p>Nothing answers at <code>${escapeHtml(originOf(failingUri) || 'the hub')}</code> yet. Start it with <code>teharness serve</code> (or <code>teharness app</code>, which starts it for you).</p>
<p>This window keeps trying every few seconds.</p></main>`;
  if (!view) return;
  view.load_html(page, 'about:blank');
  if (retryId) {
    try { GLib.source_remove(retryId); } catch (e) {}
    retryId = 0;
  }
  retryId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 3, () => {
    retryId = 0;
    if (view && hubUrl) connectWindow();
    return GLib.SOURCE_REMOVE;
  });
}

function buildView() {
  let v;
  if (GTK4) {
    const session = WebKit.NetworkSession.new(dataDir, cacheDir);
    v = new WebKit.WebView({ network_session: session });
  } else {
    let manager;
    try {
      manager = new WebKit.WebsiteDataManager({ base_data_directory: dataDir, base_cache_directory: cacheDir });
    } catch (e) {
      manager = WebKit.WebsiteDataManager.new_ephemeral();
    }
    const context = new WebKit.WebContext({ website_data_manager: manager });
    v = new WebKit.WebView({ web_context: context });
  }
  const settings = v.get_settings();
  settings.enable_developer_extras = false;
  try { settings.javascript_can_access_clipboard = true; } catch (e) {}
  try { settings.javascript_can_access_clipboard_for_paste = true; } catch (e) {}
  settings.javascript_can_open_windows_automatically = false;

  v.connect('decide-policy', (_v, decision, type) => {
    if (type === WebKit.PolicyDecisionType.NAVIGATION_ACTION || type === WebKit.PolicyDecisionType.NEW_WINDOW_ACTION) {
      const action = decision.get_navigation_action();
      const uri = String(action.get_request().get_uri() || '');
      const isInternalPlaceholder = uri === 'about:blank' || (hubOrigin && uri.startsWith(`blob:${hubOrigin}/`));
      if (isInternalPlaceholder) return false;
      const sameHub = isSameHubOrigin(uri);
      if (type === WebKit.PolicyDecisionType.NEW_WINDOW_ACTION) {
        // target=_blank / window.open: the hub's own pages stay in this window, anything else goes to the browser.
        decision.ignore();
        if (sameHub) v.load_uri(uri);
        else if (/^https?:/i.test(uri)) openInBrowser(uri);
        return true;
      }
      if (!sameHub) {
        // Block ALL cross-origin, file://, data:, and script-initiated navigations off the hub origin.
        // Only explicit user clicks on http(s)/mailto links delegate to the system browser.
        decision.ignore();
        if (action.get_navigation_type() === WebKit.NavigationType.LINK_CLICKED && /^(https?|mailto):/i.test(uri)) {
          openInBrowser(uri);
        }
        return true;
      }
    }
    return false;
  });
  v.connect('load-changed', (_v, loadEvent) => {
    if (WebKit.LoadEvent && loadEvent === WebKit.LoadEvent.FINISHED && isSameHubOrigin(v.get_uri()) && !retryId) {
      connecting = false;
      attempts = 0;
      clearTimers();
    }
  });
  v.connect('load-failed', (_v, _event, failingUri, error) => {
    // A failed hub load shows a waiting page and retries; a cancelled load (a new one replaced it) is not a failure.
    if (error && error.matches && error.matches(WebKit.NetworkError, WebKit.NetworkError.CANCELLED)) return false;
    if (!isSameHubOrigin(failingUri)) return false;
    showUnreachable(failingUri);
    return true;
  });
  v.connect('web-process-terminated', () => {
    const now = Date.now();
    recentCrashTimes = recentCrashTimes.filter((ts) => now - ts < 15000);
    recentCrashTimes.push(now);
    if (crashRestartId) {
      try { GLib.source_remove(crashRestartId); } catch (e) {}
      crashRestartId = 0;
    }
    if (recentCrashTimes.length > 3) {
      if (view) {
        const msg = `<!doctype html><meta charset="utf-8"><title>${TITLE}</title><style>body{font:15px/1.5 system-ui,sans-serif;margin:0;display:grid;place-items:center;height:100vh;background:#0b0b0d;color:#e8e8ea}main{max-width:34rem;padding:2rem}p{color:#b4b4ba}</style><main><h1>TEHarness renderer paused</h1><p>The embedded web process restarted repeatedly. Press F5 to reconnect.</p></main>`;
        try { view.load_html(msg, 'about:blank'); } catch (e) {}
      }
      return;
    }
    crashRestartId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
      crashRestartId = 0;
      if (view && hubUrl) connectWindow();
      return GLib.SOURCE_REMOVE;
    });
  });
  wireThemeReporter(v);
  wirePageHandlers(v);
  return v;
}

const app = new Gtk.Application({ application_id: APP_ID, flags: Gio.ApplicationFlags.HANDLES_COMMAND_LINE });

function addAction(name, accels, fn) {
  const a = new Gio.SimpleAction({ name });
  a.connect('activate', fn);
  app.add_action(a);
  app.set_accels_for_action(`app.${name}`, accels);
}

app.connect('startup', () => {
  // Every other key belongs to the page.
  addAction('reload', ['F5'], () => reloadWindow(false));
  addAction('reload-hard', ['<Control><Shift>r'], () => reloadWindow(true));
  addAction('quit', ['<Control>q'], () => { const win = app.get_active_window(); if (win) win.close(); else app.quit(); });
});

function applySeamlessWindowChrome(win) {
  try {
    const provider = new Gtk.CssProvider();
    const css = [
      'window.teharness-window { background-color: #0a0a0d; border: 1px solid rgba(255, 255, 255, 0.08); }',
      'headerbar.teharness-headerbar { background-color: #0a0a0d; background-image: none; color: #e8e9ee; border-bottom: 1px solid rgba(255, 255, 255, 0.08); min-height: 32px; padding: 0 8px; box-shadow: none; }',
      'headerbar.teharness-headerbar:backdrop { background-color: #0a0a0d; color: #9ea3b0; }',
      'headerbar.teharness-headerbar .title { color: #e8e9ee; font-weight: 600; font-size: 13px; }',
      'headerbar.teharness-headerbar button { color: #c7cad4; background: transparent; border: none; box-shadow: none; min-height: 24px; min-width: 24px; padding: 0 4px; }',
      'headerbar.teharness-headerbar button:hover { background-color: rgba(255, 255, 255, 0.08); color: #ffffff; border-radius: 6px; }',
      // Light theme: the same bar in the page's porcelain light colours.
      'window.teharness-window.teharness-light { background-color: #f5f6f9; border: 1px solid rgba(12, 12, 14, 0.10); }',
      'headerbar.teharness-headerbar.teharness-light { background-color: #f7f8fa; color: #0c0c0e; border-bottom: 1px solid rgba(12, 12, 14, 0.08); }',
      'headerbar.teharness-headerbar.teharness-light:backdrop { background-color: #f7f8fa; color: #666672; }',
      'headerbar.teharness-headerbar.teharness-light .title { color: #0c0c0e; }',
      'headerbar.teharness-headerbar.teharness-light button { color: #3d3d47; }',
      'headerbar.teharness-headerbar.teharness-light button:hover { background-color: rgba(12, 12, 14, 0.06); color: #0c0c0e; }',
    ].join('\n');
    if (typeof provider.load_from_string === 'function') provider.load_from_string(css);
    else provider.load_from_data(css);
    if (GTK4 && Gdk && typeof Gtk.StyleContext.add_provider_for_display === 'function') {
      const display = Gdk.Display.get_default();
      if (display) Gtk.StyleContext.add_provider_for_display(display, provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);
    } else if (Gdk && typeof Gtk.StyleContext.add_provider_for_screen === 'function') {
      const screen = Gdk.Screen.get_default();
      if (screen) Gtk.StyleContext.add_provider_for_screen(screen, provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);
    }
  } catch (e) {}
  try {
    if (typeof win.add_css_class === 'function') win.add_css_class('teharness-window');
    else if (win.get_style_context) win.get_style_context().add_class('teharness-window');
  } catch (e) {}
  try {
    const hb = new Gtk.HeaderBar();
    if (GTK4) {
      if (typeof hb.set_show_title_buttons === 'function') hb.set_show_title_buttons(true);
      try {
        const lbl = new Gtk.Label({ label: TITLE });
        if (typeof lbl.add_css_class === 'function') lbl.add_css_class('title');
        if (typeof hb.set_title_widget === 'function') hb.set_title_widget(lbl);
        chromeTitle = lbl;
      } catch (e) {}
      if (typeof hb.add_css_class === 'function') hb.add_css_class('teharness-headerbar');
    } else {
      if (typeof hb.set_title === 'function') hb.set_title(TITLE);
      if (typeof hb.set_show_close_button === 'function') hb.set_show_close_button(true);
      if (hb.get_style_context) hb.get_style_context().add_class('teharness-headerbar');
    }
    win.set_titlebar(hb);
    chromeHeader = hb;
  } catch (e) {}
  chromeWindow = win;
  applyChromeTheme(readSavedTheme());
}

app.connect('command-line', (_app, cmdline) => {
  const next = hubUrlFrom(cmdline.get_arguments().slice(1));
  if (!next) {
    cmdline.printerr('Usage: gjs teharness-window.js <hub-url>   (an http:// or https:// address)\n');
    return 2;
  }
  let win = app.get_active_window();
  if (!win) {
    win = new Gtk.ApplicationWindow({ application: app, title: TITLE, default_width: 1320, default_height: 860 });
    applySeamlessWindowChrome(win);
    if (!GTK4 && GLib.file_test(ICON, GLib.FileTest.EXISTS)) {
      try { win.set_icon_from_file(ICON); } catch (e) { /* an icon is optional */ }
    }
    view = buildView();
    if (GTK4) win.set_child(view);
    else win.add(view);
    win.connect(GTK4 ? 'close-request' : 'delete-event', () => closeWindow(win));
    win.connect('destroy', () => {
      endConnection();
      hubUrl = null;
      view = null;
      chromeWindow = null;
      chromeHeader = null;
      chromeTitle = null;
      chromeTheme = null;
    });
  }
  const tunnel = cmdline.get_arguments().includes('--await-hub') && /^http:\/\/127\.0\.0\.1:\d+\/$/.test(next);
  if (next !== hubUrl || tunnel !== tunnelLaunch) {
    endConnection();
    tunnelLaunch = tunnel;
    hubUrl = next;
    hubOrigin = originOf(next);
    connectWindow();
  } else if (retryId) connectWindow();
  if (GTK4) win.present();
  else { win.show_all(); win.present(); }
  return 0;
});

app.connect('shutdown', () => {
  clearTimers();
});

if (typeof GLib.unix_signal_add === 'function') {
  for (const sig of [1, 2, 15]) {
    try {
      GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, sig, () => {
        clearTimers();
        app.quit();
        return GLib.SOURCE_REMOVE;
      });
    } catch (e) {}
  }
}

const code = app.run([System.programInvocationName].concat(ARGV));
System.exit(code);
