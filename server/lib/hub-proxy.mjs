// The way from the page of a window host (window-host.mjs) to its hub. The page signs in at the window host, on this
// computer. Its requests go on to the hub with the hub's own token, which the page never sees, and without the page's
// cookies and origin, which belong to this address.
// Distinct from createConnectHubProxy (remote-tui.mjs), which bridges encrypted Connect relay peers onto a local
// program-only port; this proxy sits in front of any resolved hub URL (local, SSH tunnel, or Connect proxy) for browsers.
import http from 'node:http';
import https from 'node:https';

const PASSED = ['accept', 'accept-encoding', 'content-type', 'content-length', 'if-none-match', 'last-event-id', 'user-agent'];
const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

/** Is this address one of the hub's own? Sign-in, tokens and the window itself stay here. */
export const isHubPath = (pathname) => (pathname.startsWith('/api/') && !/^\/api\/(operator|window)(\/|$)/.test(pathname)) || pathname === '/health';
/** The view of an agent's browser. Its address and a cookie of its own are the permission to see it (computer-card-viewer.mjs). */
export const isComputerPath = (pathname) => /^\/computer\/(open|v)\//.test(pathname);

/** `hub()` is the connection now, or null; `refused()` hears that the hub does not take its token any more. */
export function createHubProxy({ hub, ownCookie, refused = () => {} }) {
  const running = new Set();
  const httpAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 64, maxFreeSockets: 16 });
  const httpsAgent = new https.Agent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 64, maxFreeSockets: 16 });
  const via = (address) => (address.protocol === 'https:' ? https : http);
  const agentFor = (address) => (address.protocol === 'https:' ? httpsAgent : httpAgent);
  const cookies = (header) => String(header ?? '').split(/;\s*/).filter((pair) => pair && !pair.startsWith(`${ownCookie()}=`)).join('; ');

  function headersFor(req, address, target, computer) {
    const headers = { host: address.host };
    for (const name of PASSED) if (req.headers[name] !== undefined) headers[name] = req.headers[name];
    for (const [name, value] of Object.entries(req.headers)) if (name.startsWith('x-teharness-')) headers[name] = value;
    if (computer) { const kept = cookies(req.headers.cookie); if (kept) headers.cookie = kept; } else if (target.operatorToken) headers.authorization = `Bearer ${target.operatorToken}`;
    return headers;
  }

  /** Hand one request on. `url` is the parsed address, so that the hub reads the same path that was checked here. */
  function request(req, res, url) {
    const refuse = (message) => {
      if (res.headersSent) return res.destroy();
      res.writeHead(502, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'hub_unreachable', message }));
    };
    const target = hub();
    if (!target) return refuse('No connection to the hub right now.');
    req.socket?.setNoDelay?.(true);
    res.socket?.setNoDelay?.(true);
    const address = new URL(target.url), computer = isComputerPath(url.pathname);
    const ask = via(address).request(address, {
      method: req.method,
      path: url.pathname + url.search,
      headers: headersFor(req, address, target, computer),
      agent: agentFor(address),
    }, (answer) => {
      if (answer.statusCode === 401 && !computer) {
        answer.resume();
        refused();
        return refuse('The hub has a new sign-in. Connecting again…');
      }
      const headers = {};
      for (const [name, value] of Object.entries(answer.headers)) if (!HOP.has(name) && (computer || name !== 'set-cookie')) headers[name] = value;
      if (/^text\/event-stream\b/i.test(String(headers['content-type'] || ''))) {
        headers['x-accel-buffering'] = 'no';
        headers['cache-control'] = headers['cache-control'] || 'no-cache, no-transform';
      }
      res.writeHead(answer.statusCode, headers);
      res.flushHeaders();
      answer.on('error', () => res.destroy());
      answer.pipe(res);
    });
    running.add(ask);
    ask.setNoDelay(true);
    ask.on('close', () => running.delete(ask));
    ask.on('error', (error) => refuse(`The hub does not answer: ${error.code || error.message}`));
    res.on('close', () => { if (!res.writableFinished) ask.destroy(); });   // the page went away in the middle
    req.pipe(ask);
  }

  /** The web socket of an agent's browser. */
  function upgrade(req, socket, head, url) {
    const host = String(req.headers.host || '').trim().toLowerCase();
    if (!host || String(req.headers.origin || '').toLowerCase() !== `http://${host}`) return socket.destroy();   // only a page from here
    const target = hub();
    if (!target) return socket.destroy();
    const address = new URL(target.url), headers = headersFor(req, address, target, true);
    for (const [name, value] of Object.entries(req.headers)) if (name.startsWith('sec-websocket-')) headers[name] = value;
    Object.assign(headers, { connection: 'Upgrade', upgrade: 'websocket', origin: address.origin });
    const ask = via(address).request(address, { path: url.pathname + url.search, headers, agent: false });
    running.add(ask);
    ask.on('close', () => running.delete(ask));
    ask.on('error', () => socket.destroy());
    ask.on('response', () => socket.destroy());
    ask.on('upgrade', (answer, there, first) => {
      running.add(there);
      const lines = Object.entries(answer.headers).map(([name, value]) => `${name}: ${value}`);
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines.join('\r\n')}\r\n\r\n`);
      if (first.length) socket.write(first);
      if (head.length) there.write(head);
      there.pipe(socket).pipe(there);
      const end = () => { running.delete(there); there.destroy(); socket.destroy(); };
      for (const side of [there, socket]) { side.on('error', end); side.on('close', end); side.on('end', () => setTimeout(end, 1000).unref()); }   // a side that only stops writing must not hold the other for ever
    });
    ask.end();
  }

  return {
    request,
    upgrade,
    get size() { return running.size; },
    close() {
      for (const one of running) one.destroy();
      httpAgent.destroy();
      httpsAgent.destroy();
    },
  };
}
