// Observe only the disposable hub's normal window request paths, the coarse browser family, and the TUI the hub starts for it.
const { subscribe } = require('node:diagnostics_channel');
const { appendFileSync } = require('node:fs');
const { basename } = require('node:path');
const paths = new Set(['/', '/window.js', '/vt-screen.mjs']);
const receipts = new Set();
let newest = null;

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
  const agent = request.headers['user-agent'] || '';
  if (request.method !== 'GET' || !paths.has(path) || !agent.startsWith('Mozilla/')) return;
  const browser = agent.includes('Edg/') ? 'Edge' : agent.includes('Chrome/') ? 'Chromium'
    : agent.includes('Firefox/') ? 'Firefox' : agent.includes('Safari/') ? 'Safari' : null;
  receipt(newest = browser, path);
});

// The page's connection for its window makes the hub start one TUI. The page is the only browser on this hub.
subscribe('child_process', ({ process: child }) => {
  child.once('spawn', () => { if (child.spawnargs.some(arg => arg.endsWith('/window-terminal.mjs'))) receipt(newest, 'the TUI'); });
});
