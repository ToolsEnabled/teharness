'use strict';

// Joins the direct road (online-fra-direct-transport.js) to one peer leg of the relay shell.
//
// The sealed frame is the same on both roads and carries its session and sequence in the clear, so any
// frame may take either road and the receiver restores the order. What the peer has not confirmed when the
// direct road ends is sent again over the relay; the receiver ignores what it already has.
// Signals travel as sealed messages. A peer that predates them drops them, and the pair stays on the relay.

const crypto = require('node:crypto');
const { connectDirectTransport } = require('./online-fra-direct-transport');
const { signalFrame } = require('./online-fra-direct-signalling');

const MAX_UNCONFIRMED_BYTES = 512 * 1024;
const MAX_UNCONFIRMED_FRAMES = 256;
const MAX_FRAME_BYTES = 256 * 1024;
// The data channel refuses messages over 64 KiB, so a larger frame crosses in pieces. First byte of a message:
const PIECE_BYTES = 48 * 1024;
const LAST_PIECE = 0;
const MORE_PIECES = 1;
const CONFIRMATION = 2;            // the rest is the key of a frame the peer has
const STALL_MS = 8_000;
const RETRY_MIN_MS = 30_000;
const RETRY_MAX_MS = 30 * 60_000;

function loadBundledWebRtc() { return require('./werift/werift.cjs'); }

function createDirectRoad({ role, sendSignal, sendRelay, deliver, emit = () => {}, iceServers = [], webRtc,
  stallMs = STALL_MS, retryMinMs = RETRY_MIN_MS, retryMaxMs = RETRY_MAX_MS, timeoutMs }) {
  const offers = role === 'machine-a';
  const unconfirmed = new Map(); // `${transcriptHash}|${sequence}` -> frame bytes, in sending order
  let unconfirmedBytes = 0;
  let lastProgressMs = 0;
  let attempt = null;            // { id, signalling, channel }
  let retryMs = retryMinMs;
  let retryTimer = null;
  let unavailable = false;
  let ended = false;

  const isOpen = () => Boolean(attempt && attempt.channel);

  function scheduleRetry() {
    if (!offers || ended || unavailable || retryTimer) return;
    retryTimer = setTimeout(() => { retryTimer = null; start(); }, retryMs);
    retryTimer.unref?.();
    retryMs = Math.min(retryMs * 2, retryMaxMs);
  }

  function closeAttempt(old) {
    if (!old) return;
    if (old.channel) {
      try { Promise.resolve(old.channel.close()).catch(() => {}); } catch { /* already closed */ }
    } else if (old.signalling) {
      // The transport closes its own peer connection when the attempt is abandoned.
      try { Promise.resolve(old.signalling.handleFrame(signalFrame('abandon', 'replaced'))).catch(() => {}); } catch { /* already over */ }
    }
  }

  function leaveDirect(reason) {
    const old = attempt;
    attempt = null;
    closeAttempt(old);
    const again = [...unconfirmed.values()];
    unconfirmed.clear();
    unconfirmedBytes = 0;
    for (const bytes of again) { try { sendRelay(bytes); } catch { break; } } // relay gone: the shell reports that
    if (old && old.channel && !ended) emit('online_fra_shell_direct_closed', { reason, resent: again.length });
    scheduleRetry();
  }

  function onChannelFrame(mine, bytes) {
    if (attempt !== mine) return;
    const kind = bytes[0];
    const rest = bytes.subarray(1);
    if (kind === CONFIRMATION) {
      const key = rest.toString('utf8');
      const held = unconfirmed.get(key);
      if (held) { unconfirmed.delete(key); unconfirmedBytes -= held.length; lastProgressMs = Date.now(); }
      return;
    }
    mine.partBytes += rest.length;
    if ((kind !== LAST_PIECE && kind !== MORE_PIECES) || mine.partBytes > MAX_FRAME_BYTES) { leaveDirect('frame-refused'); return; }
    mine.parts.push(rest);
    if (kind === MORE_PIECES) return;
    const frame = mine.parts.length === 1 ? rest : Buffer.concat(mine.parts);
    mine.parts = [];
    mine.partBytes = 0;
    const key = deliver(frame); // null: not taken, so not confirmed; the peer sends it again over the relay
    if (typeof key !== 'string') return;
    try { mine.channel.send(Buffer.concat([Buffer.of(CONFIRMATION), Buffer.from(key, 'utf8')])); } catch { /* the close handler reports */ }
  }

  function begin(id) {
    const mine = { id, signalling: null, channel: null, parts: [], partBytes: 0 };
    let transport;
    try {
      transport = connectDirectTransport({
        role, iceServers, webRtc: webRtc || loadBundledWebRtc(),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        sendFrame: bytes => { if (attempt === mine) sendSignal({ a: id, d: Buffer.from(bytes).toString('base64') }); },
        onFrame: bytes => onChannelFrame(mine, bytes)
      });
    } catch (error) {
      unavailable = true; // this installation cannot open a direct road; the relay carries everything
      emit('online_fra_shell_direct_unavailable', { reason: error?.code || 'load-failed' });
      return null;
    }
    mine.signalling = transport.signalling;
    attempt = mine;
    transport.opened.then(channel => {
      if (attempt !== mine || ended) { try { Promise.resolve(channel.close()).catch(() => {}); } catch { /* over */ } return; }
      mine.channel = channel;
      lastProgressMs = Date.now();
      const openedAt = Date.now();
      emit('online_fra_shell_direct_open');
      channel.closed.then(info => {
        if (attempt !== mine) return;
        if (Date.now() - openedAt > 60_000) retryMs = retryMinMs;
        leaveDirect(info?.reason || 'closed');
      });
    }, error => {
      if (attempt !== mine) return;
      attempt = null;
      if (!ended) emit('online_fra_shell_direct_failed', { reason: error?.code || 'unknown' });
      scheduleRetry();
    });
    return mine;
  }

  /** The offering side starts an attempt when the sealed session is open. */
  function start() {
    if (!offers || ended || unavailable || attempt || retryTimer) return;
    begin(crypto.randomBytes(12).toString('base64url'));
  }

  function onSignal({ a, d }) {
    if (ended || unavailable) return;
    if (!attempt || attempt.id !== a) {
      if (offers) return; // an answer to an attempt that is over
      if (attempt) leaveDirect('replaced');
      if (!begin(a)) return;
    }
    try { Promise.resolve(attempt.signalling.handleFrame(Buffer.from(d, 'base64'))).catch(() => {}); }
    catch { /* a bad signal costs only itself */ }
  }

  /** Send one sealed frame by the direct road when it is open and keeping up, by the relay otherwise. */
  function send(bytes, key) {
    if (!isOpen() || unconfirmed.size >= MAX_UNCONFIRMED_FRAMES || unconfirmedBytes + bytes.length > MAX_UNCONFIRMED_BYTES) {
      sendRelay(bytes);
      return;
    }
    if (unconfirmed.size === 0) lastProgressMs = Date.now();
    unconfirmed.set(key, bytes);
    unconfirmedBytes += bytes.length;
    try {
      const { channel } = attempt;
      for (let at = 0; at < bytes.length; at += PIECE_BYTES) {
        const kind = at + PIECE_BYTES < bytes.length ? MORE_PIECES : LAST_PIECE;
        channel.send(Buffer.concat([Buffer.of(kind), bytes.subarray(at, at + PIECE_BYTES)]));
      }
    } catch { leaveDirect('send-failed'); }
  }

  const stallTimer = setInterval(() => {
    if (isOpen() && unconfirmed.size > 0 && Date.now() - lastProgressMs > stallMs) leaveDirect('stalled');
  }, Math.min(1_000, stallMs));
  stallTimer.unref?.();

  function close() {
    if (ended) return;
    ended = true;
    clearInterval(stallTimer);
    clearTimeout(retryTimer);
    const old = attempt;
    attempt = null;
    closeAttempt(old);
    unconfirmed.clear();
  }

  return Object.freeze({ start, onSignal, send, close, isOpen });
}

module.exports = Object.freeze({ createDirectRoad });
