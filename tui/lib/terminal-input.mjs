// Decode the two keyboard protocols TEHarness enables before Readline can split them.
// Ordinary terminal keys still use Node's parser. Paste text never reenters it.
import { EventEmitter } from 'node:events';
import { StringDecoder } from 'node:string_decoder';
import readline from 'node:readline';

const ESC = '\x1b', PASTE_START = '\x1b[200~', PASTE_END = '\x1b[201~';
const LATE_MOUSE_MS = 1000;
// A late wheel is at most "[<65;12345;12345M" (17 bytes). Hold nothing longer than this.
const MAX_LATE_HOLD = 24;
const scalar = n => Number.isSafeInteger(n) && n >= 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff);

export function encodedKey(sequence) {
  const mok = /^\x1b\[27;(\d+);(\d+)~$/.exec(sequence);
  const csi = /^\x1b\[(\d+)(?::\d+)*(?:;(\d+)(?::(\d+))?)?u$/.exec(sequence);
  if (!mok && !csi) return null;
  if (csi?.[3] === '3') return null;
  const code = Number(mok ? mok[2] : csi[1]);
  const modifier = Number(mok ? mok[1] : csi[2] || 1);
  if (!scalar(code) || !Number.isSafeInteger(modifier) || modifier < 1 || modifier > 256) return null;
  // Kitty's lock bits do not turn text into a shortcut. Its other modifiers do.
  const bits = modifier - 1;
  const key = { sequence, shift: !!(bits & 1), ctrl: !!(bits & 4), meta: !!(bits & 58) };
  let str;
  if (code === 13 || code === 10 || code === 57414) key.name = 'return';
  else if (code === 9) key.name = 'tab';
  else if (code === 27) key.name = 'escape';
  else if (code === 8 || code === 127) key.name = 'backspace';
  else if (code === 0) { key.name = 'space'; key.ctrl = true; }
  else if (code < 27) { key.name = String.fromCharCode(code + 96); key.ctrl = true; }
  else if (code < 32 || (code >= 0x7f && code <= 0x9f) || (code >= 57344 && code <= 63743)) return null;
  else { str = String.fromCodePoint(code); key.name = str.toLowerCase(); }
  return { str, key };
}

export function createTerminalInput({ onChunk = () => {}, onClick = () => {}, onPointer, escapeCodeTimeout = 100 } = {}) {
  const input = new EventEmitter(), legacy = new EventEmitter(), utf8 = new StringDecoder('utf8');
  let pending = '', pasting = false, discardCSI = false, timer = null, closed = false;
  // Mouse reports read before decoding (see input.write). raw: bytes not yet decoded; lateEscapeUntil: until when a wheel
  // report that lost its Escape to the Escape deadline is still taken as a report. Recovery lasts LATE_MOUSE_MS
  // (1000 ms) and consumes only a positively identified wheel. A later split, including a 1250 ms gap, is ordinary input.
  let raw = Buffer.alloc(0), lateEscapeUntil = 0;
  // This adapter owns the sole standalone-Escape deadline.
  let rewrittenSequence = null;
  readline.emitKeypressEvents(legacy, { escapeCodeTimeout: 0 });
  legacy.on('keypress', (str, key) => input.emit('keypress', str, rewrittenSequence && key ? { ...key, sequence: rewrittenSequence } : key));
  const emit = (str, key) => input.emit('keypress', str, key);
  const cancelTimer = () => { if (timer !== null) clearTimeout(timer); timer = null; };
  const paste = text => {
    for (const ch of text) {
      // Keep the existing raw Ctrl-C/D checkpoint/exit, including a missing end marker.
      if (ch === '\x03' || ch === '\x04') legacy.emit('data', ch);
      else if (ch === '\r' || ch === '\n') emit(ch, { name: ch === '\r' ? 'return' : 'enter', sequence: ch });
      else if (ch === '\t' || ch.codePointAt(0) >= 32 && !(ch.codePointAt(0) >= 127 && ch.codePointAt(0) <= 159)) {
        emit(ch, { name: ch.toLowerCase(), sequence: ch, ctrl: false, meta: false, shift: false });
      }
      // Other control bytes remain ignored; never place terminal escapes in the composer.
      if (closed) break;
    }
  };
  const drain = () => {
    while (pending && !closed) {
      if (pasting) {
        const end = pending.indexOf(PASTE_END);
        if (end >= 0) {
          const text = pending.slice(0, end); pending = pending.slice(end + PASTE_END.length);
          paste(text); if (closed) break;
          pasting = false; emit(undefined, { name: 'paste-end', sequence: PASTE_END }); continue;
        }
        let hold = 0;
        for (let n = 1; n < PASTE_END.length && n <= pending.length; n++) {
          if (PASTE_END.startsWith(pending.slice(-n))) hold = n;
        }
        const text = pending.slice(0, pending.length - hold);
        pending = pending.slice(pending.length - hold); paste(text); break;
      }
      if (discardCSI) {
        const stop = pending.search(/[\x00-\x1f\x40-\x7e]/);
        if (stop < 0) { pending = ''; break; }
        const ch = pending[stop]; pending = pending.slice(stop + (ch < ' ' ? 0 : 1));
        discardCSI = false; continue;
      }
      if (pending[0] !== ESC) {
        const at = pending.indexOf(ESC), count = at < 0 ? pending.length : at;
        const text = pending.slice(0, count); pending = pending.slice(count);
        legacy.emit('data', text); continue;
      }
      if (pending.length === 1) {
        timer = setTimeout(() => {
          timer = null;
          if (pending === ESC && !closed) { pending = ''; lateEscapeUntil = Date.now() + LATE_MOUSE_MS; emit(undefined, { name: 'escape', sequence: ESC, ctrl: false, meta: false, shift: false }); }
        }, escapeCodeTimeout);
        timer.unref?.(); break;
      }
      if (pending[1] !== '[' && pending[1] !== 'O') {
        // Ctrl-C/D straight after an unresolved Escape is that Escape followed by the raw exit key. Passed on as a pair,
        // Readline reports one unnamed Alt chord and neither key acts, so quitting would depend on input timing.
        if (pending[1] === '\x03' || pending[1] === '\x04') {
          pending = pending.slice(1); emit(undefined, { name: 'escape', sequence: ESC, ctrl: false, meta: false, shift: false }); continue;
        }
        const size = 1 + String.fromCodePoint(pending.codePointAt(1)).length;
        const text = pending.slice(0, size); pending = pending.slice(size);
        legacy.emit('data', text); continue;
      }
      // Preserve Readline's established Rxvt/PuTTY/SS3 grammar, including '$'
      // (an intermediate byte in generic CSI, but a complete legacy key here).
      const legacyFrame = /^\x1b(?:O[1-9]?[A-Za-z]|\[\[?(?:\d\d?(?:;[1-9])?[~^$]|\d{3}~|(?:(?:\d;[1-9])|\d)?[A-Za-z]))/.exec(pending);
      if (legacyFrame && !legacyFrame[0].endsWith('u') && legacyFrame[0] !== PASTE_START && legacyFrame[0] !== PASTE_END) {
        pending = pending.slice(legacyFrame[0].length); legacy.emit('data', legacyFrame[0]); continue;
      }
      // Linux-console F1..F5 use a second '[' before their final letter.
      const start = pending.startsWith('\x1b[[') ? 3 : 2;
      let end = start;
      while (end < pending.length && pending.charCodeAt(end) >= 0x20 && pending.charCodeAt(end) <= 0x3f) end++;
      if (end === pending.length) {
        if (pending.length > 128) { pending = ''; discardCSI = true; }
        break;
      }
      const final = pending.charCodeAt(end);
      if (final < 0x40 || final > 0x7e) {
        // Abort a malformed prefix, then let a raw control (especially Ctrl-C/D) work.
        pending = pending.slice(end); continue;
      }
      const sequence = pending.slice(0, end + 1); pending = pending.slice(end + 1);
      if (sequence.length > 128) continue;
      if (sequence === PASTE_START) { pasting = true; emit(undefined, { name: 'paste-start', sequence }); continue; }
      if (sequence === PASTE_END) { emit(undefined, { name: 'paste-end', sequence }); continue; }
      if (sequence.startsWith('\x1b[27;') || sequence.endsWith('u')) {
        const decoded = encodedKey(sequence);
        if (decoded) emit(decoded.str, decoded.key);
        continue;
      }
      // SGR mouse wheel: \x1b[<64;...M (scroll up) or \x1b[<65;...M (scroll down), including Shift/Meta/Ctrl bits.
      if (sequence.startsWith('\x1b[<')) {
        const m = /^\x1b\[<(\d+);(\d{1,5});(\d{1,5})([Mm])$/.exec(sequence);
        if (m) {
          const btn = Number(m[1]), col = Number(m[2]), row = Number(m[3]), base = btn & ~28;
          if (base === 0 || base === 32 || (m[4] === 'm' && base === 3)) {
            const phase = m[4] === 'm' ? 'up' : base === 32 ? 'move' : 'down';
            const handled = onPointer?.(phase, col, row, btn);
            if (!handled && phase === 'down' && btn === 0) onClick(col, row);
          }
          if (m[4] === 'M' && (base === 64 || base === 65)) emit(undefined, { name: base === 64 ? 'scroll-up' : 'scroll-down', sequence });
        }
        continue;
      }
      if (/^\x1b\[(96|97);\d{1,5};\d{1,5}M$/.test(sequence)) {
        emit(undefined, { name: sequence.startsWith('\x1b[96;') ? 'scroll-up' : 'scroll-down', sequence });
        continue;
      }
      // Readline understands legacy single-digit CSI modifiers, not Kitty lock/Super/Meta bits (>= 9) or SS3 ';'.
      const csiKey = /^\x1b(\[|O)(\[|\d{0,3})(?:;(\d{1,3}))?([A-Za-z~])$/.exec(sequence);
      if (csiKey) {
        const [, intro, first, modText, tail] = csiKey;
        if (modText !== undefined) {
          const mod = Number(modText);
          if (mod < 1 || mod > 256 || first === '[') continue;
          const bits = mod - 1;
          const norm = 1 + ((bits & 1) | ((bits & 58) ? 2 : 0) | (bits & 4));
          const normalized = norm === 1 && (!first || first === '1') && tail !== '~'
            ? (intro === 'O' ? `\x1bO${tail}` : `\x1b[${tail}`)
            : `\x1b[${first || '1'};${norm}${tail}`;
          rewrittenSequence = sequence;
          try { legacy.emit('data', normalized); } finally { rewrittenSequence = null; }
        } else if (intro === '[' || first.length <= 1) {
          legacy.emit('data', sequence);
        }
      }
    }
  };
  // X10 mouse reports are ESC [ M and three raw bytes (32 plus button, column, row). A coordinate byte of 0x80 or more is
  // not text: decoded as UTF-8 first it can join the following key (even Ctrl-C) into one character. So reports are cut
  // from the raw bytes, exactly six, before anything is decoded. Inside a paste the same bytes stay pasted text.
  const X10 = Buffer.from('\x1b[M');
  const wheel = code => code === 96 ? 'scroll-up' : code === 97 ? 'scroll-down' : null;
  // An incomplete late suffix may be held only while it can still become button 64 or 65.
  const lateWheelPrefix = /^\[$|^\[<$|^\[<6$|^\[<(?:64|65)(?:;\d{0,5}(?:;\d{0,5})?)?$/;
  const feed = bytes => { if (bytes.length && !closed) { pending += utf8.write(bytes); drain(); } };
  const LATE_X10_MS = 10;
  let lateTimer = null, lateBracketAt = 0, lateBracketWindow = 0;
  const waitLate = (ms = Math.max(0, lateEscapeUntil - Date.now()) + 1) => {   // at the end of the window, what is held is ordinary input
    if (lateTimer === null) { lateTimer = setTimeout(() => { lateTimer = null; if (Date.now() > lateEscapeUntil) lateEscapeUntil = 0; pump(); }, Math.max(1, ms)); lateTimer.unref?.(); }
    return true;
  };
  const late = () => {
    // The Escape already became a key. Within LATE_MOUSE_MS, consume only a positively identified wheel:
    // X10 button 96 or 97 with valid 1-based coordinates (>= 0x21) completed within LATE_X10_MS of '[',
    // or SGR button 64 or 65 ending in M. Everything else, including ordinary keystroke typing,
    // Ctrl-C and non-wheel reports, is released unchanged. Held input is one still-possible wheel prefix,
    // at most MAX_LATE_HOLD bytes, and only until the window ends.
    if (!lateEscapeUntil) return false;
    if (lateTimer !== null) { clearTimeout(lateTimer); lateTimer = null; }
    if (Date.now() > lateEscapeUntil || raw[0] !== 0x5b) { lateEscapeUntil = 0; lateBracketAt = 0; lateBracketWindow = 0; return false; }
    if (lateBracketWindow !== lateEscapeUntil) { lateBracketWindow = lateEscapeUntil; lateBracketAt = Date.now(); }
    if (raw.length >= 2 && raw[1] === 0x4d) {
      const x10Left = (lateBracketAt + LATE_X10_MS) - Date.now();
      if (x10Left < 0) { lateEscapeUntil = 0; lateBracketAt = 0; lateBracketWindow = 0; return false; }
      if (raw.length < 3) return waitLate(x10Left + 1);
      const name = wheel(raw[2]);
      if (!name) { lateEscapeUntil = 0; lateBracketAt = 0; lateBracketWindow = 0; return false; }
      if (raw.length >= 4 && raw[3] < 0x21) { lateEscapeUntil = 0; lateBracketAt = 0; lateBracketWindow = 0; return false; }
      if (raw.length < 5) return waitLate(x10Left + 1);
      if (raw[4] < 0x21) { lateEscapeUntil = 0; lateBracketAt = 0; lateBracketWindow = 0; return false; }
      const sequence = '\x1b' + raw.subarray(0, 5).toString('latin1'); raw = raw.subarray(5); lateEscapeUntil = 0; lateBracketAt = 0; lateBracketWindow = 0;
      emit(undefined, { name, sequence }); return false;
    }
    const text = raw.toString('latin1');
    const complete = /^\[<(\d{1,4});(\d{1,5});(\d{1,5})([Mm])/.exec(text);
    if (complete) {
      const name = complete[4] === 'M' && complete[1] === '64' ? 'scroll-up' : complete[4] === 'M' && complete[1] === '65' ? 'scroll-down' : null;
      if (!name) { lateEscapeUntil = 0; lateBracketAt = 0; lateBracketWindow = 0; return false; }
      const sequence = '\x1b' + text.slice(0, complete[0].length); raw = raw.subarray(complete[0].length); lateEscapeUntil = 0; lateBracketAt = 0; lateBracketWindow = 0;
      emit(undefined, { name, sequence }); return false;
    }
    if (raw.length <= MAX_LATE_HOLD && lateWheelPrefix.test(text)) return waitLate();
    lateEscapeUntil = 0; lateBracketAt = 0; lateBracketWindow = 0; return false;
  };
  const pump = () => {
    while (raw.length && !closed) {
      if (late()) return;
      if (!raw.length) return;
      const at = raw.indexOf(X10);
      if (at < 0) {
        // Keep a trailing ESC [ that may start a report. A lone trailing Escape is decoded now, so it keeps its deadline.
        const hold = raw.length >= 2 && raw[raw.length - 2] === 0x1b && raw[raw.length - 1] === 0x5b ? 2 : 0;
        const now = raw.subarray(0, raw.length - hold); raw = raw.subarray(raw.length - hold); feed(now); return;
      }
      feed(raw.subarray(0, at)); raw = raw.subarray(at);
      if (closed) return;
      if (pasting) { feed(raw.subarray(0, 3)); raw = raw.subarray(3); continue; }
      if (raw.length < 6) return;                                        // wait for the rest of this report
      const packet = raw.subarray(0, 6); raw = raw.subarray(6);
      const name = wheel(packet[3]); if (name) emit(undefined, { name, sequence: packet.toString('latin1') });
    }
  };
  input.write = chunk => {
    if (closed) return;
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    onChunk(bytes); cancelTimer();
    // An Escape (or Escape [) still waiting for its next byte may be the start of a report: read it again with the new bytes.
    if (!pasting && (pending === ESC || pending === ESC + '[')) { raw = Buffer.concat([Buffer.from(pending, 'latin1'), raw]); pending = ''; }
    raw = Buffer.concat([raw, bytes]); pump();
  };
  input.end = () => {
    if (closed) return;
    cancelTimer(); lateEscapeUntil = 0; if (lateTimer !== null) { clearTimeout(lateTimer); lateTimer = null; }
    if (!pasting && (pending === ESC || pending === ESC + '[')) { raw = Buffer.concat([Buffer.from(pending, 'latin1'), raw]); pending = ''; }
    const tail = raw; raw = Buffer.alloc(0);
    if (tail.length && !closed) pending += utf8.write(tail);
    pending += utf8.end();
    if (pasting) {
      drain();
      if (pasting && !closed) {
        if (pending) { paste(pending); pending = ''; }
        if (!closed) { pasting = false; emit(undefined, { name: 'paste-end', sequence: PASTE_END }); }
      }
      return;
    }
    drain();
    cancelTimer();
    if (pending === ESC && !closed) {
      pending = '';
      emit(undefined, { name: 'escape', sequence: ESC, ctrl: false, meta: false, shift: false });
    }
  };
  input.close = () => { closed = true; cancelTimer(); pending = ''; raw = Buffer.alloc(0); lateEscapeUntil = 0; if (lateTimer !== null) clearTimeout(lateTimer); legacy.removeAllListeners(); };
  return input;
}
