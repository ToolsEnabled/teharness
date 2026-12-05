/**
 * fleet-hub-log.mjs — rate-limited Fleet hub log writer.
 *
 * Shared by the TEHarness Fleet hub bridge (child lifecycle) and the independent hub supervisor
 * (fleet-hub-supervisor.mjs), so repeated transient relay lines stay throttled whichever process
 * relays the hub's output.
 */
import fs from 'node:fs';

const TRANSIENT_LOG_WINDOW_MS = 60_000;

export function createRateLimitedHubLogger(logFile, { windowMs = TRANSIENT_LOG_WINDOW_MS, now = () => Date.now() } = {}) {
  const seen = new Map();
  let logFd = null;
  let closed = false;
  let partialOut = '';
  let partialErr = '';

  function ensureFd() {
    if (closed) return null;
    if (logFd === null) {
      try {
        logFd = fs.openSync(logFile, 'a', 0o600);
      } catch {
        return null;
      }
    }
    return logFd;
  }

  function writeRaw(line) {
    const fd = ensureFd();
    if (fd === null) return;
    try { fs.writeSync(fd, `${line}\n`); } catch {}
  }

  function transientKey(line) {
    if (!line) return null;
    if (/FLEET_V5_COMPUTER_UNREACHABLE/.test(line)) {
      const comp = line.match(/"computerId"\s*:\s*"([^"]+)"/)?.[1] || 'peer';
      const op = line.match(/"op"\s*:\s*"([^"]+)"/)?.[1] || 'relay';
      return `unreachable:${op}:${comp}`;
    }
    if (/\[Fleet\]\s+routed-events.*"op"\s*:\s*"relay-(?:scan-)?failed"/.test(line)) {
      const code = line.match(/"code"\s*:\s*"([^"]+)"/)?.[1] || 'ERR';
      const comp = line.match(/"computerId"\s*:\s*"([^"]+)"/)?.[1] || 'scan';
      return `relay-failed:${code}:${comp}`;
    }
    return null;
  }

  function writeLine(line) {
    const key = transientKey(line);
    if (!key) {
      writeRaw(line);
      return;
    }
    const ts = now();
    const prev = seen.get(key);
    if (!prev || (ts - prev.lastLoggedAt) >= windowMs) {
      if (prev && prev.suppressed > 0) {
        writeRaw(`[teharness] suppressed ${prev.suppressed} repeated ${key} log line(s) over ${Math.round((ts - prev.lastLoggedAt) / 1000)}s`);
      }
      seen.set(key, { lastLoggedAt: ts, suppressed: 0 });
      writeRaw(line);
      return;
    }
    prev.suppressed += 1;
  }

  function pushChunk(which, chunk) {
    const text = (which === 'err' ? partialErr : partialOut) + String(chunk || '');
    const parts = text.split(/\r?\n/);
    const rem = parts.pop() ?? '';
    if (which === 'err') partialErr = rem;
    else partialOut = rem;
    for (const line of parts) {
      if (line.length) writeLine(line);
    }
  }

  function close() {
    if (closed) return;
    if (partialOut) { writeLine(partialOut); partialOut = ''; }
    if (partialErr) { writeLine(partialErr); partialErr = ''; }
    for (const [key, entry] of seen.entries()) {
      if (entry.suppressed > 0) {
        writeRaw(`[teharness] suppressed ${entry.suppressed} repeated ${key} log line(s) before shutdown`);
      }
    }
    seen.clear();
    closed = true;
    const fd = logFd;
    logFd = null;
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }

  return {
    writeLine,
    // closeOnExit:false lets the caller close after 'close' (all output drained) instead of 'exit'.
    attach(proc, { closeOnExit = true } = {}) {
      if (!proc) return;
      proc.stdout?.on('data', (d) => pushChunk('out', d));
      proc.stderr?.on('data', (d) => pushChunk('err', d));
      if (closeOnExit) proc.once('exit', () => close());
    },
    close,
  };
}
