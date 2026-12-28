// Observe only the disposable hub's normal window request paths, the coarse browser family, and the TUI the hub starts for it.
const { subscribe } = require('node:diagnostics_channel');
const { appendFileSync } = require('node:fs');
const http = require('node:http');
const { basename } = require('node:path');
const paths = new Set(['/', '/theme.js', '/api/events', '/terminal/', '/terminal/window.js', '/terminal/vt-screen.mjs']);
const receipts = new Set();
const liveTuis = new Set();
let newest = null;
let windowUpgradedBy = null;

function browserFromAgent(agent) {
  const ua = String(agent || '');
  if (!ua.startsWith('Mozilla/')) return null;
  return ua.includes('Edg/') ? 'Edge' : ua.includes('Chrome/') ? 'Chromium'
    : ua.includes('Firefox/') ? 'Firefox' : ua.includes('Safari/') ? 'Safari' : null;
}

function receipt(browser, path) {
  if (!process.env.TEHARNESS_BROWSER_RECEIPT || !browser || receipts.has(browser + path)) return;
  receipts.add(browser + path);
  appendFileSync(process.env.TEHARNESS_BROWSER_RECEIPT, JSON.stringify({ browser, path }) + '\n');
}

if (process.env.TEHARNESS_LAUNCH_RECEIPT) {
  subscribe('child_process', ({ process: child }) => {
    child.once('spawn', () => {
      const executable = basename(child.spawnfile);
      const args = child.spawnargs.slice(1);
      const isOpener = executable === 'open';
      const appWindow = args.some(arg => arg.startsWith('--app=http://127.0.0.1:'));
      if (!isOpener && !appWindow) return;
      const name = !isOpener ? executable : args[0] === '-a' ? basename(args[1]) : args[0] === '-b' ? args[1] : 'default';
      const record = (event, details) => appendFileSync(process.env.TEHARNESS_LAUNCH_RECEIPT,
        JSON.stringify({ name, event, ...details }) + '\n');
      const start = Date.now();
      record('start', { mode: appWindow ? 'app-window' : 'url' });
      child.once('exit', (code, signal) => record('exit', { code, signal, elapsedMs: Date.now() - start }));
    });
  });
}

subscribe('http.server.request.start', ({ request }) => {
  const path = request.url?.split('?')[0];
  if (request.method !== 'GET' || !paths.has(path)) return;
  const browser = browserFromAgent(request.headers['user-agent']);
  if (!browser) return;
  receipt(newest = browser, path);
});

// The hub may pre-warm window-terminal.mjs during login-code minting before the browser opens, or spawn it lazily on
// /api/window WebSocket upgrade. Record 'the TUI' once both a live window-terminal.mjs exists and a browser has upgraded.
const origServerEmit = http.Server.prototype.emit;
http.Server.prototype.emit = function observedServerEmit(event, req, socket, ...rest) {
  const result = origServerEmit.call(this, event, req, socket, ...rest);
  if (event === 'upgrade' && req && /^\/api\/window(\?|$)/.test(req.url || '') && socket && !socket.destroyed) {
    const browser = browserFromAgent(req.headers?.['user-agent']) || newest;
    if (browser) {
      windowUpgradedBy = browser;
      if (liveTuis.size > 0) receipt(windowUpgradedBy, 'the TUI');
    }
  }
  return result;
};

subscribe('child_process', ({ process: child }) => {
  child.once('spawn', () => {
    if (!child.spawnargs.some(arg => arg.endsWith('/window-terminal.mjs'))) return;
    liveTuis.add(child);
    child.once('exit', () => liveTuis.delete(child));
    if (windowUpgradedBy) receipt(windowUpgradedBy, 'the TUI');
  });
});
