import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOST_PY = path.resolve(__dirname, '../tui/computer/host.py');
const PYTHON_BIN = process.env.TEHARNESS_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const CARD_ID_RE = /^[a-f0-9]{32}$/;

export function computerRuntimeDir(cardId, opts = {}) {
  const platform = Object.hasOwn(opts, 'platform') ? opts.platform : process.platform;
  const env = Object.hasOwn(opts, 'env') ? opts.env : process.env;
  const getuid = Object.hasOwn(opts, 'getuid') ? opts.getuid : process.getuid;
  const uid = typeof getuid === 'function' ? getuid() : null;
  const fallbackSuffix = uid !== null
    ? String(uid)
    : String(env?.USERNAME || env?.USER || 'user').replace(/[^A-Za-z0-9._-]/g, '_');
  const tmpRuntime = path.join(os.tmpdir(), `teharness-runtime-${fallbackSuffix}`);
  const strictRuntime = env?.TEHARNESS_STRICT_RUNTIME_DIR === '1';
  let base = env?.XDG_RUNTIME_DIR || '';
  if (strictRuntime) {
    if (!base) {
      throw new Error('XDG_RUNTIME_DIR is required when TEHARNESS_STRICT_RUNTIME_DIR=1');
    }
  } else if (platform === 'linux') {
    try {
      if (!base || !fs.statSync(path.join(base, 'bus')).isSocket()) {
        base = uid !== null ? `/run/user/${uid}` : tmpRuntime;
      }
    } catch {
      base = uid !== null ? `/run/user/${uid}` : tmpRuntime;
    }
  } else if (!base) {
    base = tmpRuntime;
  }
  return path.join(base, 'teharness-computer', cardId);
}

function callFormSocket(cardId, payload, timeoutMs = 45000) {
  if (!CARD_ID_RE.test(cardId || '')) {
    return Promise.reject(new Error('Invalid computer card ID'));
  }
  const socketPath = path.join(computerRuntimeDir(cardId), 'form.sock');
  if (!fs.existsSync(socketPath)) {
    return Promise.reject(new Error('Form browser is not open for card ' + cardId));
  }
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(socketPath);
    let data = '';
    const timer = setTimeout(() => {
      conn.destroy();
      reject(new Error('Timed out waiting for form browser response'));
    }, timeoutMs);
    conn.setEncoding('utf8');
    conn.once('error', err => { clearTimeout(timer); reject(err); });
    conn.on('data', chunk => { data += chunk; });
    conn.once('end', () => {
      clearTimeout(timer);
      try { resolve(JSON.parse(data.trim())); }
      catch { reject(new Error('Malformed response from form browser')); }
    });
    conn.once('connect', () => {
      conn.write(JSON.stringify(payload) + '\n');
    });
  });
}

function printFormUsage() {
  console.error(
    'Usage:\n' +
    '  teharness computer prepare HTTPS_URL [--profile-name NAME | --profile-dir DIR]\n' +
    '  teharness computer close ID\n' +
    '  teharness computer form open HTTPS_URL [--from-card ID] [--profile-dir DIR]\n' +
    '  teharness computer form inspect ID\n' +
    '  teharness computer form fill ID (--json JSON | --file PATH)\n' +
    '  teharness computer form navigate ID HTTPS_URL\n' +
    '  teharness computer form screenshot ID [--out PATH | PATH]\n' +
    '  teharness computer form pdf ID [--out PATH | PATH] [--no-header-footer] [--landscape]\n' +
    '  teharness computer form close ID'
  );
}

async function runFormCommand(args) {
  const [sub, ...rest] = args;
  if (!sub || sub === '--help' || sub === '-h') {
    printFormUsage();
    return sub ? 0 : 2;
  }

  if (sub === 'open') {
    const url = rest[0];
    if (!url || url.startsWith('-')) {
      printFormUsage();
      return 2;
    }
    const prepareArgs = [HOST_PY, 'prepare', url, '--form'];
    for (let i = 1; i < rest.length; i += 2) {
      const flag = rest[i];
      const val = rest[i + 1];
      if (!['--from-card', '--profile-dir'].includes(flag) || !val) {
        printFormUsage();
        return 2;
      }
      prepareArgs.push(flag, val);
    }
    const { stdout } = await execFileAsync(PYTHON_BIN, prepareArgs, { encoding: 'utf8', timeout: 20000 });
    const cardId = /^\[TEHarness computer: ([a-f0-9]{32})\]$/.exec(stdout.trim())?.[1];
    if (!cardId) throw new Error('Could not prepare form computer card');
    await execFileAsync(PYTHON_BIN, [HOST_PY, 'open-form', cardId], { encoding: 'utf8', timeout: 75000 });
    console.log(JSON.stringify({
      ok: true,
      cardId,
      url,
      directive: `[TEHarness computer: ${cardId}]`,
    }, null, 2));
    return 0;
  }

  if (sub === 'inspect') {
    const [cardId] = rest;
    if (!CARD_ID_RE.test(cardId || '')) { printFormUsage(); return 2; }
    const reply = await callFormSocket(cardId, { action: 'inspect' });
    console.log(JSON.stringify(reply, null, 2));
    return reply?.ok ? 0 : 1;
  }

  if (sub === 'fill') {
    const cardId = rest[0];
    if (!CARD_ID_RE.test(cardId || '')) { printFormUsage(); return 2; }
    let rawJson = null;
    for (let i = 1; i < rest.length; i += 2) {
      if (rest[i] === '--json') rawJson = rest[i + 1];
      else if (rest[i] === '--file') rawJson = fs.readFileSync(rest[i + 1], 'utf8');
      else { printFormUsage(); return 2; }
    }
    if (!rawJson) { printFormUsage(); return 2; }
    const parsed = JSON.parse(rawJson);
    const steps = Array.isArray(parsed) ? parsed : parsed?.steps;
    const reply = await callFormSocket(cardId, { action: 'fill', steps });
    console.log(JSON.stringify(reply, null, 2));
    return reply?.ok ? 0 : 1;
  }

  if (sub === 'navigate') {
    const [cardId, url] = rest;
    if (!CARD_ID_RE.test(cardId || '') || !url) { printFormUsage(); return 2; }
    const reply = await callFormSocket(cardId, { action: 'navigate', url });
    console.log(JSON.stringify(reply, null, 2));
    return reply?.ok ? 0 : 1;
  }

  if (sub === 'screenshot') {
    const cardId = rest[0];
    if (!CARD_ID_RE.test(cardId || '')) { printFormUsage(); return 2; }
    let outPath = null;
    if (rest[1] === '--out' && rest[2]) outPath = rest[2];
    else if (rest[1] && !rest[1].startsWith('-')) outPath = rest[1];
    else outPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-form-')), `${cardId}.png`);
    const reply = await callFormSocket(cardId, { action: 'screenshot' });
    if (!reply?.ok || !reply.base64) {
      console.log(JSON.stringify(reply || { ok: false, error: 'screenshot_failed' }, null, 2));
      return 1;
    }
    const buf = Buffer.from(reply.base64, 'base64');
    const resolved = path.resolve(outPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, buf, { mode: 0o600 });
    console.log(JSON.stringify({ ok: true, cardId, path: resolved, bytes: buf.length }, null, 2));
    return 0;
  }

  if (sub === 'pdf') {
    const cardId = rest[0];
    if (!CARD_ID_RE.test(cardId || '')) { printFormUsage(); return 2; }
    let outPath = null;
    let displayHeaderFooter = true;
    let landscape = false;
    for (let i = 1; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === '--out' && rest[i + 1]) {
        outPath = rest[++i];
      } else if (arg === '--no-header-footer') {
        displayHeaderFooter = false;
      } else if (arg === '--landscape') {
        landscape = true;
      } else if (!arg.startsWith('-') && !outPath) {
        outPath = arg;
      } else {
        printFormUsage();
        return 2;
      }
    }
    if (!outPath) outPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-form-')), `${cardId}.pdf`);
    const reply = await callFormSocket(cardId, { action: 'pdf', displayHeaderFooter, printBackground: true, landscape }, 45000);
    if (!reply?.ok || !reply.base64) {
      console.log(JSON.stringify(reply || { ok: false, error: 'pdf_failed' }, null, 2));
      return 1;
    }
    const buf = Buffer.from(reply.base64, 'base64');
    if (buf.length < 5 || !buf.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
      console.log(JSON.stringify({ ok: false, error: 'invalid_pdf_output' }, null, 2));
      return 1;
    }
    const resolved = path.resolve(outPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, buf, { mode: 0o600 });
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    console.log(JSON.stringify({ ok: true, cardId, path: resolved, bytes: buf.length, sha256 }, null, 2));
    return 0;
  }

  if (sub === 'close') {
    const [cardId] = rest;
    if (!CARD_ID_RE.test(cardId || '')) { printFormUsage(); return 2; }
    await execFileAsync(PYTHON_BIN, [HOST_PY, 'close', cardId], { encoding: 'utf8', timeout: 20000 });
    console.log(JSON.stringify({ ok: true, cardId, closed: true }, null, 2));
    return 0;
  }

  printFormUsage();
  return 2;
}

export async function runComputerCommand(args) {
  const [action, ...rest] = args;
  if (action === 'form') {
    return runFormCommand(rest);
  }
  if (!['prepare', 'stream', 'close'].includes(action) || !rest.length) {
    printFormUsage();
    return 2;
  }
  if (action === 'stream' && process.platform !== 'linux') {
    console.error('Built-in interactive Computer stream cards require a Linux X11/Wayland host.');
    return 1;
  }
  return new Promise(resolve => {
    const child = spawn(PYTHON_BIN, [HOST_PY, action, ...rest], { stdio: 'inherit' });
    child.once('error', err => {
      console.error(err.message);
      resolve(1);
    });
    child.once('exit', code => resolve(code ?? 1));
  });
}
