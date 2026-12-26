// Who may talk to a TEHarness HTTP listener on this computer.
//
// The local API has no sign-in, so these checks are what keeps a web page the user happens to have
// open from driving the hub: the Host header must name this computer, and a browser request must
// come from the hub's own pages.
import net from 'node:net';
import os from 'node:os';

const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '::1']);

export function requestHostName(req) {
  const hostHeader = String(req?.headers?.host || '').trim().toLowerCase();
  return hostHeader.startsWith('[')
    ? hostHeader.slice(1, hostHeader.indexOf(']'))
    : hostHeader.replace(/:\d+$/, '');
}

function thisComputerNames() {
  const name = String(os.hostname() || '').trim().toLowerCase();
  return name ? [name, `${name}.local`] : [];
}

function requestPath(req) {
  try {
    // Same parsing as the router, so /x/../api/... cannot slip past as a page.
    return new URL(String(req.url || '/'), 'http://127.0.0.1').pathname;
  } catch {
    return '/api/';
  }
}

/** The address of a hub that listens on this host name and port. */
export function formatHubUrl(host, port) {
  return `http://${net.isIPv6(host) ? `[${host}]` : host}:${port}`;
}

/** Refuse re-pointed Host names, and requests a page from another site makes. */
export function isTrustedLocalRequest(req, boundHost) {
  const hostHeader = String(req.headers.host || '').trim().toLowerCase();
  const hostName = requestHostName(req);
  const bound = String(boundHost || '').toLowerCase();
  if (!LOOPBACK_NAMES.has(hostName) && hostName !== bound) {
    // A hub that listens on every address (an explicit opt-in) is reached by an IP address or by
    // this computer's own name. Any other name could be an outside page's domain pointed here.
    const servesAnyAddress = bound === '0.0.0.0' || bound === '::';
    if (!servesAnyAddress) return false;
    if (!net.isIP(hostName) && !thisComputerNames().includes(hostName)) return false;
  }
  const crossSite = String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site';
  const origin = req.headers.origin;
  const originIsThisHub = () => {
    if (origin === undefined) return true;
    try {
      return new URL(String(origin)).host.toLowerCase() === hostHeader;
    } catch {
      return false;
    }
  };
  const method = String(req.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    // Pages and assets stay reachable from a link. API reads are different: some start local work
    // and one streams every conversation, so a page from another site may not make them.
    if (!requestPath(req).startsWith('/api/')) return true;
    return !crossSite && originIsThisHub();
  }
  return !crossSite && originIsThisHub();
}

/**
 * The Connect hub proxy serves no pages, so its only real caller is a TEHarness program on this
 * computer. A browser always marks its requests (Origin or Sec-Fetch-Site); a program does not.
 */
export function isLocalProgramRequest(req) {
  if (!LOOPBACK_NAMES.has(requestHostName(req))) return false;
  return req.headers.origin === undefined && req.headers['sec-fetch-site'] === undefined;
}
