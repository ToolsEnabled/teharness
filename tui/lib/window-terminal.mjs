// Loaded before the TUI (`node --import`) when it runs in a window instead of a terminal. server/lib/tui-window.mjs starts
// it that way. The TUI is unchanged: this file gives it a screen size and a keyboard, and does what a terminal and a desktop
// do for it. What it tells the window goes over the process channel, so text on the screen can never imitate it.
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import * as nodeModule from 'node:module';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { DEFAULT_PTY_HOST_PATH, embeddedPtyAvailable, findPython3 } from './embedded-im.mjs';

const { stdin, stdout, env } = process;
let { size, away, drawsText } = JSON.parse(env.TEHARNESS_WINDOW);
delete env.TEHARNESS_WINDOW;
delete env.TMUX;
const tell = (message) => { if (process.connected) process.send({ window: message }, () => {}); };

// -- screen and keyboard ---------------------------------------------------------------------------------------------

Object.defineProperties(stdout, {
  isTTY: { value: true }, columns: { get: () => size[0] }, rows: { get: () => size[1] },
  drawsText: { value: drawsText === true },   // the window draws the text of the message box itself
  getWindowSize: { value: () => size }, getColorDepth: { value: () => 24 }, hasColors: { value: () => true },
});
Object.defineProperties(stdin, { isTTY: { value: true }, setRawMode: { value: () => stdin } });

// Title, bell and copied text leave the screen's bytes here, so the window may skip frames without losing them.
const write = stdout.write.bind(stdout);
stdout.write = (data, ...rest) => {
  if (typeof data !== 'string' || data.startsWith('\x1b[?2026h')) return write(data, ...rest);
  const mouse = /\x1b\[\?1000([hl])/.exec(data), extended = /\x1b\[([<>])\d*u/.exec(data);
  if (mouse) tell({ mouse: mouse[1] === 'h' });
  if (extended) tell({ extended: extended[1] === '>' });   // Shift+Enter and the like as keys of their own
  return write(data
    .replace(/\x1b\]52;[^;]*;([A-Za-z0-9+/=]*)\x07/g, (_, text) => { tell({ copy: Buffer.from(text, 'base64').toString() }); return ''; })
    .replace(/\x1b\]2;([^\x07\x1b]*)(?:\x07|\x1b\\)/g, (_, title) => { tell({ title }); return ''; })
    .replace(/\x07/g, () => { tell({ bell: true }); return ''; }), ...rest);
};

// -- messages from the window ----------------------------------------------------------------------------------------

let handOver = false;
process.on('message', (message) => {
  if (message?.size) { size = message.size; stdout.emit('resize'); }   // the TUI answers with its whole screen
  if (message?.end) process.emit('SIGTERM');
  if (message?.handOver) handOver = true;
});
process.on('disconnect', () => { setTimeout(() => process.exit(0), 2000).unref(); if (!process.emit('SIGTERM')) process.exit(0); });

// To hand over unsent text before the hub restarts, the TUI is told that a newer build of it is there: it then gives its
// session to whoever started it and ends, exactly as it does after an update.
const { statSync } = fs;
fs.statSync = (file, ...rest) => {
  const stat = statSync(file, ...rest);
  if (handOver && path.basename(String(file)) === 'teharness-tui.mjs') stat.mtimeMs = Infinity;
  return stat;
};

// -- programs the TUI starts -----------------------------------------------------------------------------------------

// An editor gets a real terminal of its own, drawn in this window. The TUI waits for it, so the window is told: it talks
// to that terminal directly (descriptor 4) until the editor ends. Windows has no such terminal; there it opens a console.
const { spawn, spawnSync } = childProcess;
childProcess.spawnSync = (file, args, options) => {
  if (options?.stdio !== 'inherit') return spawnSync(file, args, options);
  if (!embeddedPtyAvailable()) return spawnSync('cmd.exe', ['/d', '/c', 'start', '', '/wait', file, ...args], { stdio: 'ignore' });
  tell({ editor: true });
  const done = spawnSync(findPython3(), ['-I', '-B', DEFAULT_PTY_HOST_PATH, ...size.map(String), '--', file, ...args], { stdio: ['inherit', 'inherit', 'inherit', 4] });
  tell({ editor: false });
  return done;
};
// Without a shell nothing could wake the TUI again after it stops itself.
const { kill } = process;
process.kill = (pid, signal) => (/^SIGT(STP|TIN|TOU)$/.test(signal) ? true : kill.call(process, pid, signal));

// In a browser the person may sit at another computer: links and computer cards open where they look, and the clipboard is
// theirs. In a window on this computer the TUI keeps doing all of it itself.
function pretend(run = () => 0) {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), unref() {} });
  let text = '';
  child.stdin.on('data', (data) => { text += data; }).on('end', () => {
    const code = run(text);
    child.emit('exit', code);
    child.emit('close', code);
  });
  return child;
}
// Only this computer or its network knows such an address.
const local = (host) => /^(127|10|192\.168|169\.254|172\.(1[6-9]|2\d|3[01])|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7]))(\.\d+)+$|^\[(::1?\]|f[cde])|^[^.:]+$|\.(local|localhost|internal|lan)$/.test(host);
if (away) {
  delete env.SSH_CONNECTION;
  delete env.SSH_TTY;
  if (process.platform === 'linux') env.DISPLAY ||= 'window';   // else the TUI would copy a link instead of opening it
  childProcess.spawn = (file, args, options) => {
    const name = path.basename(String(file)).replace(/\.exe$/, '');
    if (/^(xdg-open|open|rundll32)$/.test(name)) {
      const child = pretend(() => {
        if (away === 'online' && local(new URL(args.at(-1)).hostname)) return 1;   // the TUI then copies the address and says so
        tell({ open: args.at(-1) });
        return 0;
      });
      child.stdin.end();
      return child;
    }
    if (/^(wl-copy|xclip|xsel|pbcopy|powershell)$/.test(name)) return pretend();
    if (path.basename(String(args?.[0])) !== 'viewer.mjs') return spawn(file, args, options);
    const child = pretend((ticket) => {
      if (away === 'online') { tell({ notice: 'Computer cards open only on this computer or in your own network.' }); return 0; }
      try {
        // Relative, because the page may live below another address than the hub's own.
        tell({ open: new URL(JSON.parse(ticket).viewerUrl).pathname.slice(1) });
        return 0;
      } catch { return 1; }
    });
    if (options.stdio === 'ignore') child.stdin.end();   // the TUI has no ticket to send
    return child;
  };
}
nodeModule.syncBuiltinESMExports();

// The TUI takes one small function from the hub's program. Loading all of that program for it takes most of the start.
const stateFolder = new URL('../../server/lib/state-folder.mjs', import.meta.url).href;   // a TUI of an older release has none
nodeModule.registerHooks?.({
  resolve: (name, from, next) => next(name === '../server/teharness-server.mjs' && from.parentURL?.endsWith('/tui/teharness-tui.mjs') ? stateFolder : name, from),
});
