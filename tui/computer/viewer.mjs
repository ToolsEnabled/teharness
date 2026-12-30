#!/usr/bin/env node
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdtempSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ws from './ws/index.js';
import { effectiveUserHomeDir, nonSeatXdgDir } from '../../server/lib/state-migration.mjs';

const args = process.argv.slice(2);
const check = args[0] === '--check';
const id = check ? null : args[0];
if ((!check && !/^[a-f0-9]{32}$/.test(id || '')) || args.length !== 1) {
  throw Error('Expected a computer card ID or --check');
}
const root = path.dirname(fileURLToPath(import.meta.url));
const configDir = path.join(nonSeatXdgDir(process.env.XDG_CONFIG_HOME) || path.join(effectiveUserHomeDir(), '.config'), 'teharness');
const config = path.join(configDir, 'computer-host');

// An existing SSH terminal renders on the client while its program runs on the host.
// Only a peer explicitly paired by the operator may receive a viewer launch.
if (process.env.SSH_TTY && process.env.SSH_CONNECTION) {
  const peer = process.env.SSH_CONNECTION.split(/\s+/)[0];
  const file = path.join(configDir, 'computer-viewers.json');
  const routes = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const alias = Object.hasOwn(routes, peer) ? routes[peer] : null;
  if (alias !== null && (typeof alias !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(alias))) {
    throw Error('Invalid paired viewer host');
  }
  if (alias) {
    const action = check ? '--check' : id;
    const cmd = 'if command -v teharness-view >/dev/null; then exec teharness-view ' + action
      + '; else exec "$HOME/.local/bin/teharness-view" ' + action + '; fi';
    const result = spawnSync('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
      '-o', 'ForwardAgent=no', '-o', 'ConnectTimeout=8', '-x', '-o', 'ClearAllForwardings=yes', '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=4', '--', alias, cmd], {stdio:'inherit'});
    process.exit(result.status ?? 1);
  }
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    throw Error('Pair this SSH terminal with a viewer device in computer-viewers.json');
  }
}
if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
  const result = spawnSync('systemctl', ['--user', 'show-environment'], {encoding:'utf8', timeout:3000});
  if (result.status === 0) {
    for (const line of result.stdout.split('\n')) {
      const field = /^(DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_RUNTIME_DIR)=(.+)$/.exec(line);
      if (field && !process.env[field[1]]) process.env[field[1]] = field[2];
    }
  }
}
if (check) {
  if (!(process.env.DISPLAY || process.env.WAYLAND_DISPLAY)) throw Error('No graphical session');
  const opener = spawnSync('sh', ['-c', 'command -v xdg-open || command -v google-chrome || command -v chromium || command -v chromium-browser || command -v microsoft-edge'], {stdio:'ignore'});
  if (opener.status !== 0) throw Error('No browser opener is available');
  console.log('Browser opener and graphical session ready');
  process.exit(0);
}
const VIEWER_TICKET_URL_RE = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}\/computer\/open\/[a-f0-9]{64}$/;

// The viewer opens the card in the owner's own default browser (the system opener first), never by
// naming a specific automatable browser binary; Chromium-family binaries are fallbacks only.
function browserCandidates(target) {
  if (process.platform === 'darwin') {
    return [
      { bin: 'open', args: [target] },
    ];
  }
  if (process.platform === 'win32') {
    return [
      { bin: 'cmd', args: ['/c', 'start', '', target] },
      { bin: 'msedge', args: ['--new-window', target] },
      { bin: 'chrome', args: ['--new-window', target] },
    ];
  }
  return [
    { bin: 'xdg-open', args: [target] },
    { bin: 'google-chrome', args: ['--new-window', target] },
    { bin: 'chromium', args: ['--new-window', target] },
    { bin: 'chromium-browser', args: ['--new-window', target] },
    { bin: 'microsoft-edge', args: ['--new-window', target] },
  ];
}

function launchBrowserTarget(target, { onFail, onExit } = {}) {
  const candidates = browserCandidates(target);
  const tryNext = (index) => {
    if (index >= candidates.length) {
      onFail?.();
      return;
    }
    const { bin, args: bArgs } = candidates[index];
    const child = spawn(bin, bArgs, { stdio: 'ignore', windowsHide: true });
    let handled = false;
    child.once('error', () => {
      if (handled) return;
      handled = true;
      tryNext(index + 1);
    });
    child.once('exit', (code) => {
      if (handled) return;
      handled = true;
      if (code && index + 1 < candidates.length) {
        tryNext(index + 1);
        return;
      }
      onExit?.(code);
    });
  };
  tryNext(0);
}

// Fast universal path: when the TUI obtained a single-use hub viewer ticket over its existing
// local, --ssh tunnel, --url, or --connect proxy connection, open that URL directly in the local
// browser without needing direct SSH or ~/.config/teharness/computer-host.
async function readStdinViewerUrl(timeoutMs = 2500) {
  if (process.env.TEHARNESS_COMPUTER_TICKET_STDIN !== '1') return '';
  return await new Promise((resolve) => {
    let buf = '';
    let settled = false;
    const done = (value = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(t);
      process.stdin.off('data', onData);
      process.stdin.off('end', onEnd);
      process.stdin.off('error', onEnd);
      process.stdin.pause();
      resolve(value);
    };
    const parse = () => {
      try {
        const parsed = JSON.parse(buf.trim());
        return typeof parsed?.viewerUrl === 'string' ? parsed.viewerUrl.trim() : '';
      } catch {
        return '';
      }
    };
    const onData = (chunk) => {
      buf += String(chunk || '');
      if (buf.includes('\n') || buf.length > 4096) done(parse());
    };
    const onEnd = () => done(parse());
    const t = setTimeout(() => done(''), timeoutMs);
    t.unref?.();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', onData);
    process.stdin.once('end', onEnd);
    process.stdin.once('error', onEnd);
    process.stdin.resume();
  });
}

const hubViewerUrl = String(process.env.TEHARNESS_COMPUTER_VIEWER_URL || '').trim() || await readStdinViewerUrl();
if (hubViewerUrl && VIEWER_TICKET_URL_RE.test(hubViewerUrl)) {
  let done = false;
  const finish = (code = 0) => {
    if (done) return;
    done = true;
    process.exit(code);
  };
  launchBrowserTarget(hubViewerUrl, {
    onFail: () => { console.error('Could not open a local browser for the computer card'); finish(1); },
    onExit: (code) => { if (code) { console.error('Browser exited before opening the computer card'); finish(1); } else finish(0); },
  });
  setTimeout(() => finish(0), 2500).unref();
  await new Promise(() => {});
}

const host = process.env.TEHARNESS_COMPUTER_HOST ?? (existsSync(config) ? readFileSync(config, 'utf8').trim() : '');
if (host && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(host)) throw Error('Invalid configured computer host');
const cookie = 'computer_' + randomBytes(12).toString('hex') + '=' + randomBytes(32).toString('hex');
const mount = '/view/' + randomBytes(24).toString('hex');
let entry = '/open/' + randomBytes(32).toString('hex');
let origin, bootstrap, dir, timer, connected = false;
const sockets = new ws.WebSocketServer({noServer:true, maxPayload:8*1024*1024});
function authenticated(req) {return (req.headers.cookie || '').split(/;\s*/).includes(cookie);}
function clean() {
  if (bootstrap && existsSync(bootstrap)) unlinkSync(bootstrap);
  if (dir && existsSync(dir)) rmdirSync(dir);
}
function idle(ms) {
  clearTimeout(timer);
  timer = setTimeout(() => { if (!sockets.clients.size) process.exit(0); }, ms);
}
process.on('exit',clean);
process.on('SIGTERM',()=>process.exit(0));
const server = http.createServer((req,res)=>{
  const end = (status,body='')=>{res.writeHead(status); res.end(body);};
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Content-Security-Policy',"frame-ancestors 'self'; object-src 'none'; base-uri 'none'");
  if ('http://'+req.headers.host!==origin) return end(403);
  if (req.method==='GET' && entry && req.url===entry) {
    entry=null; clean();
    res.setHeader('Set-Cookie',cookie+'; Path='+mount+'/; HttpOnly; SameSite=Strict');
    res.setHeader('Content-Type','text/html; charset=utf-8');
    return end(200, '<!doctype html><title>Opening computer</title><script>location.replace("'+mount+'/")</script>');
  }
  if (!req.url.startsWith(mount+'/') || !authenticated(req)) return end(403);
  const route = req.url.slice(mount.length);
  if (req.method==='POST' && route==='/ready' && req.headers.origin===origin && sockets.clients.size) {
    if (!connected) console.log('Desktop connected');
    connected=true;
    return end(204);
  }
  if (req.method!=='GET') return end(405);
  const pathname=route.split('?')[0];
  const fixed={'/':'frame.html','/frame.css':'frame.css','/frame.js':'frame.js','/novnc/view.html':'novnc/view.html'};
  const name=Object.hasOwn(fixed,pathname) ? fixed[pathname] :
    /^\/novnc\/(core|vendor)\/(?:[\w-]+\/)*[\w.-]+\.js$/.test(pathname) ? pathname.slice(1) : null;
  if (!name) return end(404);
  try {
    const bytes=readFileSync(path.join(root,name));
    res.setHeader('Content-Type',({'.html':'text/html; charset=utf-8','.css':'text/css','.js':'text/javascript'})[path.extname(name)]);
    end(200,bytes);
  } catch {end(404);}
});
server.on('upgrade',(req,socket,head)=>{
  if ('http://'+req.headers.host!==origin || req.headers.origin!==origin ||
      req.url!==mount+'/api/computer/socket' || !authenticated(req)) return socket.destroy();
  sockets.handleUpgrade(req,socket,head,client=>{
    clearTimeout(timer);
    const stream=ws.createWebSocketStream(client);
    const remoteCommand = 'if command -v teharness >/dev/null; then exec teharness computer stream ' + id +
      '; else exec "$HOME/.local/bin/teharness" computer stream ' + id + '; fi';
    const child = host
      ? spawn('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ForwardAgent=no',
          '-o', 'ConnectTimeout=8', '-x', '-o', 'ClearAllForwardings=yes', '-o', 'ServerAliveInterval=15',
          '-o', 'ServerAliveCountMax=4', '--', host, remoteCommand], {stdio:['pipe','pipe','ignore']})
      : spawn('python3', [path.join(root, 'host.py'), 'stream', id], {stdio:['pipe','pipe','ignore']});
    const stop = () => client.terminate();
    child.once('error', stop);
    child.once('exit', stop);
    child.stdin.on('error', stop);
    stream.on('error', stop);
    stream.pipe(child.stdin);
    child.stdout.pipe(stream);
    client.once('close',()=>{child.kill(); connected=false;idle(60000);});
  });
});
server.listen(0,'127.0.0.1',()=>{
  origin='http://127.0.0.1:'+server.address().port;
  const snap=path.join(effectiveUserHomeDir(),'snap/firefox/common');
  dir=mkdtempSync(path.join(existsSync(snap)?snap:tmpdir(),'teharness-view-'));
  bootstrap=path.join(dir,'open.html');
  writeFileSync(bootstrap,'<!doctype html><meta name="referrer" content="no-referrer"><meta http-equiv="refresh" content="0;url='+origin+entry+'">',{mode:0o600,flag:'wx'});
  launchBrowserTarget(pathToFileURL(bootstrap).href, {
    onFail: () => { console.error('Could not open a browser for the computer card'); process.exit(1); },
    onExit: (code) => { if (code && entry) { console.error('Browser exited before opening the computer'); process.exit(1); } },
  });
  idle(120000);
});
