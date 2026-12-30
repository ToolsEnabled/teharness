// `teharness app` with a hub on another computer. The pages are served here (tui-window.mjs), and what they ask the hub goes
// there with the hub's token (hub-proxy.mjs). A TUI in a window runs here, exactly like the TUI in a terminal, so links, files,
// the clipboard and a security key are those of the computer the person sits at. A process of its own keeps the connection to
// the hub; it ends some time after its last window. A second `teharness app` finds it and uses it again.
// The window opens at once. While the other computer does not answer, it says so in one line, and it goes on by itself.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { normalizeAppUrl } from './app-launcher.mjs';
import { createHubProxy, isComputerPath, isHubPath } from './hub-proxy.mjs';
import { isTrustedLocalRequest } from './local-request-guard.mjs';
import { createOperatorGate, OPERATOR_PROOF_PATH, readOperatorToken, verifyHubHoldsToken } from './operator-auth.mjs';
import { healthFailure, openRemoteHubTransport, probeUrlHealth } from './remote-tui.mjs';
import { resolveHarnessStateDir } from './state-folder.mjs';
import { createTuiWindows, currentTuiScript, newerWindowHost, PAGE_BUILD, sendPage, tuiEnv } from './tui-window.mjs';

const SCRIPT = fileURLToPath(import.meta.url), HOST = '127.0.0.1';
const UNUSED_MS = Number(process.env.TEHARNESS_WINDOW_UNUSED_MS) || 120_000;
const FOLLOW_MS = Number(process.env.TEHARNESS_WINDOW_FOLLOW_MS) || 15_000;
const folderFor = (hub) => path.join(resolveHarnessStateDir(), 'windows', crypto.createHash('sha256').update(JSON.stringify([hub.transport, hub.sshHost ?? hub.url ?? hub.peer, hub.remotePort])).digest('hex').slice(0, 16));
const lastPort = (folder) => { try { return Number(fs.readFileSync(path.join(folder, 'port'), 'utf8')) || 0; } catch { return 0; } };

/**
 * The address of the window host for this hub, started when there is none, and the token that signs a browser in there.
 * With `wait` it fails when the hub does not answer now.
 */
export async function openWindowHost(hub, { saveRemote = false, wait = false } = {}) {
  const folder = folderFor(hub), port = lastPort(folder), running = `http://${HOST}:${port}`;
  let token = null;
  try { token = readOperatorToken(folder); } catch { /* the first window for this hub */ }
  if (port && token && await verifyHubHoldsToken(running, token)) {
    let staleBuild = false;
    try {
      const r = await fetch(`${running}/api/window`, {
        headers: { 'x-teharness-operator': token },
        signal: AbortSignal.timeout(1000),
      });
      if (r.ok) {
        const info = await r.json();
        if (info && typeof info.page === 'string' && info.page && info.page !== PAGE_BUILD) {
          staleBuild = true;
        }
      }
    } catch { /* keep running host on transient probe issue */ }
    if (!staleBuild) return { url: running, token };
    try {
      await fetch(`${running}/api/window/replace?force=1`, {
        method: 'POST',
        headers: { 'x-teharness-operator': token },
        signal: AbortSignal.timeout(1000),
      });
    } catch { /* older release may lack /api/window/replace */ }
    for (let i = 0; i < 15; i += 1) {
      await sleep(100);
      if (!(await verifyHubHoldsToken(running, token))) break;
    }
    if (await verifyHubHoldsToken(running, token)) return { url: running, token };
  }
  // A wrong address is said at once. Only a computer that does not answer is waited for.
  if (hub.transport === 'url') {
    const address = normalizeAppUrl(hub.url);
    if (!address) throw new Error(`Not an http(s) URL: ${hub.url}`);
    const health = await probeUrlHealth(address, 1500);
    if (health.httpStatus && !health.reachable) throw new Error(healthFailure(address, health));
  }
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const log = fs.openSync(path.join(folder, 'window.log'), 'a', 0o600);
  const child = spawn(process.execPath, [SCRIPT, JSON.stringify({ hub, saveRemote, wait })], { detached: true, windowsHide: true, stdio: ['ignore', log, log, 'ipc'] });
  fs.closeSync(log);
  const answer = await new Promise((resolve) => {
    child.once('message', resolve);
    child.once('error', (error) => resolve({ error: error.message }));
    child.once('exit', () => resolve({ error: `The window did not start. Its log: ${path.join(folder, 'window.log')}` }));
  });
  if (child.connected) child.disconnect();
  child.unref();
  if (answer.error) throw new Error(answer.error);
  return { url: answer.url, token: readOperatorToken(folder) };
}

async function serve({ hub: spec, saveRemote, wait }) {
  const folder = folderFor(spec), computer = spec.sshHost ?? spec.peer ?? (spec.url ? new URL(spec.url).host : 'the other computer');
  let hub = wait ? await openRemoteHubTransport(spec, { saveRemote }) : null;
  let line = `Connecting to ${computer}…`, unused = 0, stopping = false, there = null;
  const connect = async () => {
    for (let pause = 1000; !hub && !stopping; pause = Math.min(pause * 2, 5000)) {
      try { hub = await openRemoteHubTransport(spec, { saveRemote }); } catch (error) {
        const reason = error.message.split('\n')[0];
        line = `No connection to ${computer}. Trying again… ${reason}`;
        console.error(reason);
        await sleep(pause);
      }
    }
  };
  there = connect();
  const gate = createOperatorGate({ stateDir: folder, log: console.error });
  const proxy = createHubProxy({ hub: () => hub, ownCookie: () => gate.cookieName(), refused: () => {
    const former = hub;
    hub = null;
    there = Promise.resolve(former?.close()).catch(() => {}).then(connect);
  } });
  const windows = createTuiWindows({ folder, tui: () => ({ script: currentTuiScript(), args: ['--url', hub.url], env: tuiEnv(hub), away: false }) });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${HOST}`);
    const answer = (status, body) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
    if (!isTrustedLocalRequest(req, HOST)) return answer(403, { error: 'request_refused' });
    if (gate.signIn(req, res, url) || sendPage(req, res, url.pathname)) return;
    const wait = () => answer(503, { ok: false, error: 'hub_not_connected', message: line });
    if (isComputerPath(url.pathname)) return hub ? proxy.request(req, res, url) : wait();
    if (url.pathname === OPERATOR_PROOF_PATH) return answer(200, gate.proofFor(url.searchParams.get('nonce')) ?? {});
    if (url.pathname === '/health' && req.method !== 'GET') return answer(404, { ok: false, error: 'not_found' });
    const verdict = gate.check(req, url.pathname);
    if (!verdict.ok) return answer(401, { ok: false, error: verdict.error });
    unused = 0;
    if (url.pathname === '/api/window') return answer(200, hub ? { ok: true, page: PAGE_BUILD } : { ok: false, page: PAGE_BUILD, message: line });
    if (url.pathname === '/api/window/replace' && req.method === 'POST' && verdict.via === 'token') {
      const force = url.searchParams.get('force') === '1';
      if (!force && windows.editing) return answer(409, { ok: false, error: 'window_editing' });
      answer(200, { ok: true, replacing: true, page: PAGE_BUILD });
      setImmediate(() => { void stop(); });
      return;
    }
    if (isHubPath(url.pathname)) return hub ? proxy.request(req, res, url) : wait();
    if (url.pathname === '/api/operator/login-code' && req.method === 'POST' && verdict.via === 'token') {
      return answer(200, gate.loginLink(req));
    }
    answer(404, { ok: false, error: 'not_found' });
  });
  server.on('upgrade', async (req, socket, head) => {
    socket.on('error', () => {});
    if (!hub) await Promise.race([there, sleep(2000)]);   // the page asks why when this takes longer, and comes back
    if (!hub || stopping) return socket.destroy();
    const url = new URL(req.url, `http://${HOST}`);
    if (!isComputerPath(url.pathname)) return windows.upgrade(req, socket, head, { host: HOST, gate });
    if (isTrustedLocalRequest(req, HOST)) proxy.upgrade(req, socket, head, url); else socket.destroy();
  });
  const listen = (port) => new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, HOST, resolve); });
  // The same port as last time if it is free: a browser keeps its sign-in, letter size and open window per address.
  await listen(lastPort(folder)).catch(() => listen(0));
  const { port } = server.address();
  gate.setPort(port);
  fs.writeFileSync(path.join(folder, 'port'), String(port), { mode: 0o600 });

  async function stop(next = null) {
    if (stopping) return;
    stopping = true;
    await windows.close();
    proxy.close();
    server.close();
    gate.close();
    await there;
    await hub?.close().catch(() => {});
    // The next one has the same port. The pages connect to it by themselves, load its page and get their unsent text back.
    if (next) spawn(process.execPath, [next, JSON.stringify({ hub: spec })], { detached: true, windowsHide: true, stdio: ['ignore', 'inherit', 'inherit'] }).unref();
    process.exit(0);
  }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => stop());
  // The TUI restarts itself after an update. The page and this process are of the former release until this one gives way too.
  setInterval(() => {
    const next = !stopping && hub && !windows.editing && newerWindowHost();
    if (next) { console.error(`a newer release has another page: ${next} goes on`); void stop(next); }
  }, FOLLOW_MS);
  setInterval(() => { if (windows.size || proxy.size) unused = 0; else if (++unused > 12) stop(); }, UNUSED_MS / 12);   // steps, so that a computer's sleep does not count
  console.error(`window for ${computer} on port ${port}, process ${process.pid}`);
  process.send?.({ url: `http://${HOST}:${port}` }, () => {});
}

if (process.argv[1] === SCRIPT) {
  serve(JSON.parse(process.argv[2])).catch((error) => {
    console.error(error.stack || error.message);
    if (process.connected) process.send({ error: error.message }, () => process.exit(1)); else process.exit(1);
  });
}
