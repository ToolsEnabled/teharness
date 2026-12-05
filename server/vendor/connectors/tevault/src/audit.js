// Append-only audit log. Ported in spirit from 1.0.50 shell/main.cjs
// recordCanonical ("intent first, then the mutation, then the outcome ... the
// outcome is recorded even when it is a refusal ... an action that could not be
// recorded is an action that did not happen"):
//  - an INTENT line is appended before any tool does work; if that append
//    fails the tool is refused and does nothing;
//  - an OUTCOME line follows, refusals included;
//  - fields are fixed names and enums; callers pass tool, group, site,
//    principal and a code, never a value, never free text from a page;
//  - `account` is the account's opaque random reference (0.2.0), never its
//    label, so a username does not enter the log;
//  - each line carries the SHA-256 of the previous line, so a removed or edited
//    line is detectable (verify()). This is tamper-EVIDENT, not tamper-proof:
//    anyone who can write the file and recompute the chain can rewrite it.
// The file is opened O_APPEND only; the vault has no code path that rewrites it.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const FIELDS = ['tool', 'group', 'site', 'account', 'principal', 'phase', 'ok', 'code', 'call', 'category', 'policySha256'];
const AUDIT_CONSENT_CATEGORIES = new Set(['stay_signed_in', 'oauth_consent', 'account_chooser', 'routine_interstitial']);
const HEX64_RE = /^[0-9a-f]{64}$/;
const ZERO = '0'.repeat(64);

const sha = text => crypto.createHash('sha256').update(text).digest('hex');

export class Audit {
  constructor(home, store) {
    this.file = path.join(home, 'audit.log');
    this.store = store; // shares the store's cross-process lock for append ordering
  }

  lastHash() {
    let fd;
    try { fd = fs.openSync(this.file, 'r'); } catch (e) { if (e.code === 'ENOENT') return ZERO; throw e; }
    try {
      const size = fs.fstatSync(fd).size;
      if (size === 0) return ZERO;
      const chunkLen = Math.min(size, 8192);
      const buf = Buffer.allocUnsafe(chunkLen);
      const readBytes = fs.readSync(fd, buf, 0, chunkLen, size - chunkLen);
      const tail = buf.subarray(0, readBytes).toString('utf8');
      const lines = tail.split('\n').filter(Boolean);
      if (lines.length >= 2 || size === chunkLen) {
        return lines.length ? sha(lines[lines.length - 1]) : ZERO;
      }
      const full = fs.readFileSync(fd, 'utf8');
      const allLines = full.split('\n').filter(Boolean);
      return allLines.length ? sha(allLines[allLines.length - 1]) : ZERO;
    } finally {
      fs.closeSync(fd);
    }
  }

  // Throws if the line could not be durably appended.
  append(entry) {
    const unlock = this.store.lock();
    try {
      const line = {};
      line.ts = new Date().toISOString();
      for (const k of FIELDS) if (entry[k] !== undefined) {
        const v = entry[k];
        if (k === 'category' && (typeof v !== 'string' || !AUDIT_CONSENT_CATEGORIES.has(v))) {
          throw new Error('invalid audit category');
        }
        if (k === 'policySha256' && (typeof v !== 'string' || !HEX64_RE.test(v))) {
          throw new Error('invalid audit policySha256');
        }
        if (typeof v === 'string' && v.length > 200) throw new Error('audit field too long');
        line[k] = v;
      }
      line.prev = this.lastHash();
      const fd = fs.openSync(this.file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT, 0o600);
      try { fs.writeSync(fd, JSON.stringify(line) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    } finally { unlock(); }
  }

  entries() {
    let text = '';
    try { text = fs.readFileSync(this.file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    return text.split('\n').filter(Boolean).map(l => JSON.parse(l));
  }

  // { ok, lines, brokenAt }
  verify() {
    let text = '';
    try { text = fs.readFileSync(this.file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return { ok: true, lines: 0, brokenAt: null }; throw e; }
    const lines = text.split('\n').filter(Boolean);
    let prev = ZERO;
    for (let i = 0; i < lines.length; i++) {
      let parsed; try { parsed = JSON.parse(lines[i]); } catch { return { ok: false, lines: lines.length, brokenAt: i + 1 }; }
      if (parsed.prev !== prev) return { ok: false, lines: lines.length, brokenAt: i + 1 };
      prev = sha(lines[i]);
    }
    return { ok: true, lines: lines.length, brokenAt: null };
  }
}
