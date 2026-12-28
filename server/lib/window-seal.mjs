// What a browser and a computer say to each other through the website is closed to everyone in between, the website
// included. Both ends make a key pair for this one connection, and the computer signs the two public keys with the key
// it was connected with, so the browser knows which computer answers. Every message is counted: one that was changed,
// left out, repeated or moved does not open, and the connection ends.
//
// The browser proves itself as well, with a key of its own that it cannot read out (online.js keeps it). The computer
// knows the keys its owner has allowed. For a new one both ends work out the same six digits, and the owner types on the
// computer what the browser shows. The browser fixes its key and a random number before it sees the computer's part, so
// somebody in between cannot search for a key that gives the same digits: he has one chance in a million for each time the
// owner types.
//   browser   its public key for this connection (65), the hash of what it will say about itself (32)
//   computer  its public key for this connection (65), its signature (64)
//   browser   sealed, about itself: its own public key (65), the random number (32), its signature (64)
// The website carries the matching browser-side module (web/window/seal.mjs); the two must stay equal.
const { subtle } = globalThis.crypto;
const CURVE = { name: 'ECDH', namedCurve: 'P-256' }, KEY_BYTES = 65;   // the length of a public key of this curve
const OWN = { name: 'ECDSA', namedCurve: 'P-256' }, SIGN = { name: 'ECDSA', hash: 'SHA-256' };
const utf8 = new TextEncoder(), words = new TextDecoder();

function joined(...parts) {
  const all = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) { all.set(part, at); at += part.length; }
  return all;
}
const statement = (computer, browserKey, computerKey) => joined(utf8.encode(`teharness-window-v2\n${computer}\n`), browserKey, computerKey);
const digest = async (...parts) => new Uint8Array(await subtle.digest('SHA-256', joined(...parts)));
const proven = (said) => joined(utf8.encode('teharness-browser-v1\n'), said);
async function digits(said, number) {
  const all = await digest(utf8.encode('teharness-digits-v1\n'), await digest(said), number);
  return String(new DataView(all.buffer).getBigUint64(0) % 1_000_000n).padStart(6, '0');
}
const same = (one, two) => one.length === two.length && one.every((byte, i) => byte === two[i]);
/** A key pair for a browser. Its secret half can be used by this browser, but not read or copied out by a page. */
export const newBrowserKey = () => subtle.generateKey(OWN, false, ['sign', 'verify']);
/** What comes out of a stream that packs or unpacks these bytes. */
const through = async (stream, bytes) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());

async function newKeys() {
  const pair = await subtle.generateKey(CURVE, false, ['deriveBits']);
  return { secret: pair.privateKey, open: new Uint8Array(await subtle.exportKey('raw', pair.publicKey)) };
}

/** One key for each direction, from the shared secret and everything both sides have seen. */
async function directions(secret, theirKey, said) {
  const shared = await subtle.deriveBits({ name: 'ECDH', public: await subtle.importKey('raw', theirKey, CURVE, false, []) }, secret, 256);
  const base = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']), salt = await subtle.digest('SHA-256', said);
  const key = (from) => subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: utf8.encode(from) }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  return { browser: await key('browser'), computer: await key('computer') };
}

/** Seals and opens messages in the order they were given. A message is text or bytes and comes out as what it was. */
function channel(own, theirs, { send, receive, fail, packed = true }) {
  let broken = false;
  const line = (work, done) => {
    let last = Promise.resolve(), count = 0;
    return (message) => {
      const iv = new Uint8Array(12);
      new DataView(iv.buffer).setBigUint64(4, BigInt(count++));
      last = last.then(async () => {
        const result = broken || await work(message, { name: 'AES-GCM', iv });
        if (!broken) done(result);
      }).catch((error) => { broken = true; fail(error); });
    };
  };
  // The first byte says what follows: 0 bytes, 1 text, 2 packed bytes. Packed, a moving picture is about five times smaller.
  const pack = async (data) => typeof data === 'string' ? joined([1], utf8.encode(data))
    : data.length < 500 ? joined([0], data) : joined([2], await through(new CompressionStream('deflate'), data));
  const unpack = ([kind], bytes) => kind === 1 ? words.decode(bytes) : kind === 2 ? through(new DecompressionStream('deflate'), bytes) : bytes;
  return {
    send: line(async (data, how) => subtle.encrypt(how, own, await pack(data)), send),
    open: line(async (sealed, how) => {
      const body = new Uint8Array(await subtle.decrypt(how, theirs, sealed));
      if (body[0] === 2 && !packed) throw new Error('packed_message');   // a small one could unpack to a huge one
      return unpack(body, body.subarray(1));
    }, receive),
  };
}

/** The first message is the other end's part of the greeting. Everything after it is sealed. */
function heard(greeting, fail) {
  let sealed = null;
  return (message) => {
    if (sealed) return void sealed.then((channel) => channel.open(message), () => {});
    sealed = greeting(new Uint8Array(message).slice());
    sealed.catch(fail);
  };
}

/**
 * The browser's end. Hand every message that arrives to the function this returns. `publicKey` is that computer's Ed25519
 * key as PEM text, `own` this browser's key pair (newBrowserKey). `ready(send, digits)` is called once the computer has
 * proved who it is.
 */
export async function fromBrowser({ computer, publicKey, own, send, ready, receive, fail }) {
  const der = Uint8Array.from(atob(publicKey.replace(/-----[^-]+-----|\s/g, '')), (c) => c.charCodeAt(0));
  const signer = await subtle.importKey('spki', der, 'Ed25519', false, ['verify']), mine = await newKeys();
  const ownKey = new Uint8Array(await subtle.exportKey('raw', own.publicKey)), number = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const first = joined(mine.open, await digest(ownKey, number));
  send(first);
  return heard(async (answer) => {
    const theirKey = answer.slice(0, KEY_BYTES), said = statement(computer, first, theirKey);
    if (!await subtle.verify('Ed25519', signer, answer.slice(KEY_BYTES), said)) throw new Error('not_this_computer');
    const keys = await directions(mine.secret, theirKey, said), sealed = channel(keys.browser, keys.computer, { send, receive, fail });
    sealed.send(joined(ownKey, number, new Uint8Array(await subtle.sign(SIGN, own.privateKey, proven(said)))));
    ready(sealed.send, await digits(said, number));
    return sealed;
  }, fail);
}

/**
 * The computer's end. `sign` makes the Ed25519 signature of the bytes it is given. `ready(send, browser)` is called once the
 * browser has proved that it holds its key: browser is { key: the public key as text, digits }. Nothing is received before.
 */
export function fromComputer({ computer, sign, send, ready, receive, fail }) {
  return heard(async (first) => {
    if (first.length !== KEY_BYTES + 32) throw new Error('greeting_invalid');
    const theirKey = first.slice(0, KEY_BYTES), mine = await newKeys(), said = statement(computer, first, mine.open);
    const keys = await directions(mine.secret, theirKey, said);
    let before = null;               // what the browser says about itself comes first, and everything waits for it
    const about = async (bytes) => {
      if (typeof bytes === 'string' || bytes.length !== KEY_BYTES + 32 + 64) throw new Error('browser_unproven');
      const own = bytes.slice(0, KEY_BYTES), number = bytes.slice(KEY_BYTES, KEY_BYTES + 32), key = await subtle.importKey('raw', own, OWN, true, ['verify']);
      if (!same(await digest(own, number), first.slice(KEY_BYTES)) || !await subtle.verify(SIGN, key, bytes.slice(KEY_BYTES + 32), proven(said))) throw new Error('browser_unproven');
      ready(sealed.send, { key: btoa(String.fromCharCode(...own)), digits: await digits(said, number) });
    };
    const sealed = channel(keys.computer, keys.browser, { send, fail, packed: false, receive: (data) => {
      if (!before) { before = about(data); before.catch(fail); } else before.then(() => receive(data)).catch(fail);
    } });
    send(joined(mine.open, await sign(said)));
    return sealed;
  }, fail);
}
