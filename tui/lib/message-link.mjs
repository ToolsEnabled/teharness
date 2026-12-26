// A connection of its own for messages to a hub that is reached over SSH. The hub's updates fill the first connection, and
// over a slow link a message of a few letters waits behind all of them. Here nothing is before it.
import { spawn } from 'node:child_process';
import { openSshHubTunnel } from '../../server/lib/remote-tui.mjs';

const OPEN_MS = 60_000;
const AGAIN_MS = [2000, 5000, 15_000, 30_000];

/**
 * credentialKey: "ssh:HOST:PORT" of the hub. prove(url): true when the hub behind url is ours; nothing is sent there before.
 * Null when the hub is not reached over SSH.
 */
export function openMessageLink({ credentialKey, prove, open = openSshHubTunnel, ready = () => {} }) {
  const [, sshHost, port] = /^ssh:(.+):(\d{1,5})$/.exec(String(credentialKey || '')) ?? [];
  if (!sshHost) return null;
  let tunnel = null, proven = false, proving = null, stopped = false, failures = 0, timer = null;
  const children = new Set();   // so that none stays when the window closes while one is being opened
  const spawnChild = (...args) => { const child = spawn(...args); children.add(child); child.once('exit', () => children.delete(child)); return child; };
  const later = (fn) => { timer = setTimeout(fn, AGAIN_MS[Math.min(failures++, AGAIN_MS.length - 1)]); timer.unref?.(); };
  function check() {
    proving ??= (async () => {
      let ok = false;
      try { ok = await prove(tunnel.url) === true; } catch { /* not now */ }
      proving = null;
      if (stopped) return;
      if (ok) { proven = true; failures = 0; ready(); } else later(check);
    })();
  }
  async function start() {
    try { tunnel = await open({ sshHost, remotePort: Number(port), timeoutMs: OPEN_MS, probeMs: 10_000, ownConnection: true, spawnImpl: spawnChild }); } catch { if (!stopped) later(start); return; }
    if (stopped) return void tunnel.stop();
    check();
  }
  void start();
  return {
    /** The address to send to now; null: use the first connection. */
    get url() { return proven ? tunnel.url : null; },
    /** A try there failed: another program could have the port meanwhile, so the hub proves itself again. */
    failed() { if (!proven) return; proven = false; check(); },
    stop() { stopped = true; proven = false; clearTimeout(timer); for (const child of children) child.kill(); void tunnel?.stop(); },
  };
}
