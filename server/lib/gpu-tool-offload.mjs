/**
 * Lets the built-in read_file and grep_search tools answer from the local GPU text service (te-gpu, protocol v1)
 * when one is configured, for the files where that saves CPU time. Every function returns null when the service is
 * not configured, not running, busy, or cannot reproduce the built-in answer exactly; the caller then does what it
 * always did. Nothing here throws, writes files, or uploads file contents: the service opens the file itself and
 * applies its own allowed-directory rules.
 *
 * The endpoint comes from the ToolsEnabled settings file (`gpu.socket`, switched off by `gpu.enabled: false`).
 * TEHARNESS_GPU=off switches this module off; TEHARNESS_GPU_READ_MIN_BYTES and TEHARNESS_GPU_GREP_MIN_BYTES move the
 * size from which a file is worth a round trip.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { effectiveUserHomeDir } from './state-migration.mjs';

const READ_MIN_BYTES = 2 * 1024 * 1024;    // below this, reading and splitting the file costs less than a round trip
const GREP_MIN_BYTES = 16 * 1024 * 1024;   // below this, ripgrep's start-up is most of its cost
const MAX_FILE_BYTES = 1024 * 1024 * 1024;
const SETTINGS_TTL_MS = 2_000;
const DEADLINE_MS = 4_000;                 // one tool call, loading the file included
const RETRY_AFTER_MS = 5_000;              // after a refused connection
const RETRY_AFTER_TIMEOUT_MS = 30_000;     // after a service that did not answer in time
const MAX_HEADER_BYTES = 64 * 1024 * 1024;
const MAX_PATTERNS = 256;
const KNOWN_FILES_LIMIT = 256;

// The service refuses such files too; this keeps their names off the wire as well.
const PRIVATE_NAME = /^(\.env(\..*)?|\.netrc|\.npmrc|\.pypirc|id_(rsa|dsa|ecdsa|ed25519).*|.*(credential|secret|passw|token).*|.*\.(pem|key|p12|pfx|kdbx|jks|keystore|asc|gpg))$/i;

let endpointCache = { checkedAt: -Infinity, file: '', stamp: '', socket: null };
const pausedUntil = new Map();             // socket -> time before which it is not tried
const withoutMultiSearch = new Set();      // `${socket}` of services that do not know search_multi
const knownFiles = new Map();              // key -> { stamp, plain, folds }

export function resetGpuOffloadState() {
  endpointCache = { checkedAt: -Infinity, file: '', stamp: '', socket: null };
  pausedUntil.clear();
  withoutMultiSearch.clear();
  knownFiles.clear();
}

function validSocket(value) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) return null;
  const socket = value.trim();
  if (process.platform === 'win32') return /^\\\\\.\\pipe\\[A-Za-z0-9._-]{1,200}$/.test(socket) ? socket : null;
  return path.isAbsolute(socket) ? path.normalize(socket) : null;
}

/** The configured service socket, or null. Costs one stat every two seconds. */
export function gpuEndpoint(env = process.env) {
  if (/^(0|off|false|no)$/i.test(String(env.TEHARNESS_GPU ?? ''))) return null;
  const file = env.TOOLSENABLED_SETTINGS
    || path.join(effectiveUserHomeDir(env), '.toolsenabled-host', 'services', 'settings.json');
  const now = Date.now();
  if (endpointCache.file === file && now - endpointCache.checkedAt < SETTINGS_TTL_MS) return endpointCache.socket;
  let stamp = '';
  let socket = null;
  try {
    const st = fs.statSync(file);
    stamp = `${st.mtimeMs}:${st.size}`;
    if (endpointCache.file === file && endpointCache.stamp === stamp) {
      socket = endpointCache.socket;
    } else {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      const settings = saved?.values && typeof saved.values === 'object' ? saved.values : saved;
      const enabled = settings?.['gpu.enabled'] ?? settings?.['tools.gpu_acceleration'];
      if (enabled !== false && !/^(false|off|no|0)$/i.test(String(enabled))) {
        socket = validSocket(settings?.['gpu.socket'] ?? settings?.['tools.gpu_socket']);
      }
    }
  } catch {
    socket = null; // no settings, or not readable: no GPU service
  }
  endpointCache = { checkedAt: now, file, stamp, socket };
  return socket;
}

function minBytes(env, name, fallback) {
  const value = Number(env[name]);
  return env[name] !== undefined && env[name] !== '' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

export const gpuReadMinBytes = (env = process.env) => minBytes(env, 'TEHARNESS_GPU_READ_MIN_BYTES', READ_MIN_BYTES);
export const gpuGrepMinBytes = (env = process.env) => minBytes(env, 'TEHARNESS_GPU_GREP_MIN_BYTES', GREP_MIN_BYTES);

// ---- wire: u32 big-endian header length | JSON header | payload ---------------------------------------------------
class Refused extends Error {
  constructor(header) {
    super('refused');
    this.code = String(header?.code || '');
    this.status = String(header?.status || '');
  }
}

class Session {
  constructor(socket, deadline) {
    this.socket = socket;
    this.deadline = deadline;
    this.chunks = [];
    this.have = 0;
    this.waiting = null;
    this.error = null;
    socket.on('data', (chunk) => {
      this.chunks.push(chunk);
      this.have += chunk.length;
      this.deliver();
    });
    socket.on('error', (err) => this.fail(err));
    socket.on('close', () => this.fail(new Error('closed')));
  }

  static async open(socketPath, deadline) {
    for (let delay = 1; ; delay = Math.min(delay * 2, 50)) {
      try {
        return new Session(await new Promise((resolve, reject) => {
          const socket = net.createConnection({ path: socketPath });
          const timer = setTimeout(() => {
            socket.destroy();
            reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
          }, Math.max(1, deadline - Date.now()));
          socket.once('error', (err) => { clearTimeout(timer); reject(err); });
          socket.once('connect', () => {
            clearTimeout(timer);
            socket.removeAllListeners('error');
            resolve(socket);
          });
        }), deadline);
      } catch (err) {
        // A full listen backlog refuses at once instead of queueing.
        const busy = err?.code === 'EAGAIN' || err?.code === 'EWOULDBLOCK';
        if (!busy || Date.now() + delay >= deadline) throw err;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  deliver() {
    if (!this.waiting || this.have < 4) return;
    if (this.chunks.length > 1 && this.chunks[0].length < 4) this.chunks = [Buffer.concat(this.chunks)];
    const need = this.chunks[0].readUInt32BE(0);
    if (need > MAX_HEADER_BYTES) return void this.fail(new Error('oversized reply'));
    if (this.have < 4 + need) return;
    const all = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks);
    let header;
    try {
      header = JSON.parse(all.toString('utf8', 4, 4 + need));
    } catch (err) {
      return void this.fail(err);
    }
    this.chunks = all.length > 4 + need ? [all.subarray(4 + need)] : [];
    this.have = all.length - 4 - need;
    const { resolve } = this.waiting;
    this.waiting = null;
    resolve(header);
  }

  fail(err) {
    this.error ||= err;
    const waiting = this.waiting;
    this.waiting = null;
    waiting?.reject(this.error);
    this.socket.destroy();
  }

  /** One request; the ops used here never carry a payload in either direction. */
  async ask(request) {
    if (this.error) throw this.error;
    const body = Buffer.from(JSON.stringify({ protocol: 1, ...request, nbytes: 0 }), 'utf8');
    const head = Buffer.allocUnsafe(4);
    head.writeUInt32BE(body.length, 0);
    let timer;
    try {
      const header = await new Promise((resolve, reject) => {
        this.waiting = { resolve, reject };
        timer = setTimeout(
          () => this.fail(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })),
          Math.max(1, this.deadline - Date.now()),
        );
        this.socket.write(Buffer.concat([head, body]));
      });
      if (header?.ok !== true) throw new Refused(header);
      return header;
    } finally {
      clearTimeout(timer);
    }
  }

  /** A query on a file the service holds in GPU memory; it is loaded on the first miss and re-read when it changed. */
  async query(file, request) {
    try {
      return await this.ask({ ...request, key: file.key });
    } catch (err) {
      if (!(err instanceof Refused) || err.status !== 'MISS') throw err;
    }
    await this.ask({ op: 'park', key: file.key, path: file.path });
    return this.ask({ ...request, key: file.key });
  }

  close() {
    this.error ||= new Error('closed');
    this.socket.destroy();
  }
}

const stampOf = (st) => `${st.mtimeNs}:${st.ctimeNs}:${st.size}:${st.ino}:${st.dev}`;

/**
 * Runs `work(session, file)` against the service, or returns null. `file` has the open descriptor, the real path, the
 * size and the first and last bytes; an answer is dropped when the file changed while it was being made.
 */
async function withFile(target, minimum, signal, work) {
  let fd = null;
  let session = null;
  let socketPath = null;
  const abort = () => session?.fail(new Error('aborted'));
  try {
    socketPath = gpuEndpoint();
    if (!socketPath || signal?.aborted || Date.now() < (pausedUntil.get(socketPath) || 0)) return null;
    if (PRIVATE_NAME.test(path.basename(target))) return null;
    const real = fs.realpathSync(target);
    if (PRIVATE_NAME.test(path.basename(real))) return null;
    fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
    const st = fs.fstatSync(fd, { bigint: true });
    const size = Number(st.size);
    if (!st.isFile() || size === 0 || size < minimum || size > MAX_FILE_BYTES) return null;
    const head = Buffer.alloc(Math.min(size, 8192));
    const last = Buffer.alloc(1);
    if (fs.readSync(fd, head, 0, head.length, 0) !== head.length || fs.readSync(fd, last, 0, 1, size - 1) !== 1) return null;
    if (head.includes(0)) return null;
    const stamp = stampOf(st);
    const file = {
      fd, path: real, size, head, stamp, endsWithNewline: last[0] === 10,
      // The te-gpu command line names a file the same way, so both use one copy. Only files the service opened itself
      // carry such a name: it checks those for changes before every answer.
      key: `cli:${createHash('sha256').update(real).digest('hex').slice(0, 16)}`,
    };
    signal?.addEventListener('abort', abort, { once: true });
    session = await Session.open(socketPath, Date.now() + DEADLINE_MS);
    const answer = await work(session, file, socketPath);
    if (signal?.aborted || stampOf(fs.fstatSync(fd, { bigint: true })) !== stamp) return null;
    if (stampOf(fs.statSync(real, { bigint: true })) !== stamp) return null; // replaced by another file meanwhile
    return answer;
  } catch (err) {
    if (socketPath && !(err instanceof Refused) && !signal?.aborted) {
      pausedUntil.set(socketPath, Date.now() + (err?.code === 'ETIMEDOUT' ? RETRY_AFTER_TIMEOUT_MS : RETRY_AFTER_MS));
    }
    return null;
  } finally {
    signal?.removeEventListener('abort', abort);
    session?.close();
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* already closed */ }
    }
  }
}

/**
 * Lines startLine..endLine (1-based, inclusive) of a large text file, as splitting the whole file at "\n" would give
 * them: `{ totalLines, lineAt(n) }`. At least `maxBytes` bytes of the range are there; lines after that are absent.
 */
export async function gpuReadLines(target, { startLine, endLine, maxBytes, signal = null }) {
  return withFile(target, gpuReadMinBytes(), signal, async (session, file) => {
    const { result } = await session.query(file, {
      op: 'query', name: 'slice', args: { ranges: [[startLine, Math.max(startLine, endLine)]], max_bytes: maxBytes },
    });
    const slice = result?.slices?.[0];
    if (!Number.isSafeInteger(result?.total_lines) || !slice) return null;
    const lines = slice.actual_start === startLine
      ? Buffer.from(String(slice.data?.b64 || ''), 'base64').toString('utf8').replace(/\r\n/g, '\n').split('\n')
      : [];
    // The service ends a slice before the last line's "\n", so a "\r" in front of that one is still there.
    const next = startLine + lines.length <= result.total_lines || file.endsWithNewline;
    if (lines.length && !slice.truncated && next && lines.at(-1).endsWith('\r')) lines[lines.length - 1] = lines.at(-1).slice(0, -1);
    return {
      totalLines: result.total_lines + (file.endsWithNewline ? 1 : 0),
      lineAt: (n) => lines[n - startLine] ?? '',
    };
  });
}

/** The literals of a pattern that is nothing but literals joined by "|"; null for anything else. */
export function literalAlternatives(pattern) {
  const out = [''];
  for (let i = 0; i < pattern.length; i += 1) {
    let ch = pattern[i];
    if (ch === '|') {
      out.push('');
      continue;
    }
    if (ch === '\\') {
      i += 1;
      ch = pattern[i];
      if (ch === undefined || !'\\.+*?()|[]{}^$/-'.includes(ch)) return null;
    } else if ('.+*?()[]{}^$\n\r\0'.includes(ch)) {
      return null;
    }
    out[out.length - 1] += ch;
  }
  return out.every(Boolean) && out.length <= MAX_PATTERNS ? [...new Set(out)] : null;
}

/** Whether ripgrep would treat the file as plain UTF-8 text, and whether it holds characters that fold to k or s. */
async function textFacts(session, file) {
  const known = knownFiles.get(file.key);
  if (known?.stamp === file.stamp) return known;
  const { result } = await session.query(file, {
    op: 'query', name: 'count', args: { patterns: ['\0', '\u212a', '\u017f'], icase: false },
  });
  const [nul, kelvin, longS] = result.counts;
  const facts = { stamp: file.stamp, plain: nul === 0, folds: kelvin + longS > 0 };
  knownFiles.delete(file.key);
  knownFiles.set(file.key, facts);
  if (knownFiles.size > KNOWN_FILES_LIMIT) knownFiles.delete(knownFiles.keys().next().value);
  return facts;
}

/** [line number from 0, start, end] of matching lines in file order, and whether that is all of them. */
async function matchingLines(session, file, socketPath, literals, ignoreCase, maxLines) {
  if (!withoutMultiSearch.has(socketPath)) {
    try {
      const { result } = await session.query(file, {
        op: 'query', name: 'search_multi',
        args: { patterns: literals, ignore_case: ignoreCase, context: 0, max_report: 0, max_lines: maxLines },
      });
      return { lines: result.line_no.map((no, i) => [no, result.line_start[i], result.line_end[i]]), all: !result.truncated };
    } catch (err) {
      if (!(err instanceof Refused) || err.code !== 'unknown_query') throw err;
      withoutMultiSearch.add(socketPath);
    }
  }
  const { results } = await session.query(file, {
    op: 'batch_query', name: 'search',
    items: literals.map((pattern) => ({ pattern, icase: ignoreCase, context: 0, max_report: 0, max_offsets: maxLines * 4 })),
  });
  const lines = new Map();
  let complete = Infinity; // every match on a line before this one is known
  for (const item of results) {
    if (item?.ok !== true) throw new Refused(item);
    const { line_no: no, line_start: start, line_end: end, truncated } = item.result;
    no.forEach((n, i) => lines.set(n, [n, start[i], end[i]]));
    if (truncated) complete = Math.min(complete, no.at(-1) ?? 0);
  }
  return { lines: [...lines.values()].filter(([n]) => n < complete).sort((a, b) => a[0] - b[0]), all: complete === Infinity };
}

/**
 * What `rg --no-heading --line-number --with-filename -e pattern target` prints for one large file, cut to `maxBytes`,
 * for patterns made of literals. An empty string means that no line matches.
 */
export async function gpuGrepFile(target, { pattern, caseSensitive, maxBytes, signal = null, env = process.env }) {
  const literals = literalAlternatives(pattern);
  if (!literals || env.RIPGREP_CONFIG_PATH || process.env.RIPGREP_CONFIG_PATH) return null;
  // The service folds A-Z only; ripgrep folds all of Unicode.
  if (!caseSensitive && /[^\x20-\x7e]/.test(pattern)) return null;
  return withFile(target, gpuGrepMinBytes(), signal, async (session, file, socketPath) => {
    if ([[0xef, 0xbb, 0xbf], [0xff, 0xfe], [0xfe, 0xff]].some((mark) => mark.every((byte, i) => file.head[i] === byte))) return null;
    const facts = await textFacts(session, file);
    if (!facts.plain || (facts.folds && !caseSensitive && /[ks]/i.test(pattern))) return null;
    const prefix = Buffer.byteLength(target) + 4; // path, two colons, a digit
    const found = await matchingLines(session, file, socketPath, literals, !caseSensitive, Math.ceil(maxBytes / prefix) + 1);
    const parts = [];
    let bytes = 0;
    for (const [no, start, end] of found.lines) {
      const name = Buffer.from(`${target}:${no + 1}:`);
      const line = Buffer.alloc(Math.min(end - start, maxBytes));
      if (fs.readSync(file.fd, line, 0, line.length, start) !== line.length) return null;
      parts.push(name, line, Buffer.from('\n'));
      bytes += name.length + line.length + 1;
      if (bytes >= maxBytes) break;
    }
    if (bytes < maxBytes && !found.all) return null;
    return Buffer.concat(parts).subarray(0, maxBytes).toString('utf8');
  });
}
