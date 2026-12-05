#!/usr/bin/env node
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdtempSync, unlinkSync, rmdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ws from './ws/index.js';

const args = process.argv.slice(2);
const check = args[0] === '--check';
const id = check ? null : args[0];
if ((!check && !/^[a-f0-9]{32}$/.test(id || '')) || args.length !== 1) {
  throw Error('Expected a computer card ID or --check');
}
const root = path.dirname(fileURLToPath(import.meta.url));
const configDir = path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config'), 'teharness');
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
  const installed = spawnSync('sh', ['-c', 'command -v firefox'], {stdio:'ignore'});
  if (installed.status !== 0) throw Error('Firefox is unavailable');
  console.log('Firefox and graphical session ready');
  process.exit(0);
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
  const snap=path.join(homedir(),'snap/firefox/common');
  dir=mkdtempSync(path.join(existsSync(snap)?snap:tmpdir(),'teharness-view-'));
  bootstrap=path.join(dir,'open.html');
  writeFileSync(bootstrap,'<!doctype html><meta name="referrer" content="no-referrer"><meta http-equiv="refresh" content="0;url='+origin+entry+'">',{mode:0o600,flag:'wx'});
  const opener=spawn('firefox',['--new-window',pathToFileURL(bootstrap).href],{stdio:'ignore'});
  opener.once('error',()=>{console.error('Could not open Firefox');process.exit(1);});
  opener.once('exit',code=>{if(code && entry){console.error('Firefox exited before opening the computer');process.exit(1);}});
  idle(120000);
});
