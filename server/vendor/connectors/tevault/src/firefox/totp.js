// RFC 6238 TOTP. Codes are typed into the vault's own browser, never returned.
import crypto from 'node:crypto';

export function base32Decode(s) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = String(s).replace(/[\s=-]/g, '').toUpperCase();
  let bits = 0, value = 0; const out = [];
  for (const ch of clean) {
    const i = alphabet.indexOf(ch);
    if (i < 0) throw new Error('TOTP secret is not valid base32.');
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

// Accepts a bare base32 secret or an otpauth://totp/ URI.
export function parseTotp(input) {
  const text = String(input).trim();
  if (text.startsWith('otpauth://')) {
    const u = new URL(text);
    if (u.host !== 'totp') throw new Error('Only otpauth://totp is supported.');
    const p = u.searchParams;
    return normalize({ secret: p.get('secret'), digits: Number(p.get('digits') || 6), period: Number(p.get('period') || 30), algorithm: (p.get('algorithm') || 'SHA1').toUpperCase() });
  }
  return normalize({ secret: text, digits: 6, period: 30, algorithm: 'SHA1' });
}
function normalize(t) {
  if (!t.secret) throw new Error('TOTP secret missing.');
  base32Decode(t.secret);
  if (![6, 7, 8].includes(t.digits) || !(t.period > 0) || !['SHA1', 'SHA256', 'SHA512'].includes(t.algorithm)) throw new Error('Unsupported TOTP parameters.');
  return { ...t, secret: t.secret.replace(/\s/g, '').toUpperCase() };
}

export function totpCode({ secret, digits = 6, period = 30, algorithm = 'SHA1' }, timeMs = Date.now()) {
  return hotp(base32Decode(secret), Math.floor(timeMs / 1000 / period), digits, algorithm);
}
export function hotp(key, counter, digits = 6, algorithm = 'SHA1') {
  const c = Buffer.alloc(8); c.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac(algorithm.toLowerCase(), key).update(c).digest();
  const o = h[h.length - 1] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 10 ** digits).padStart(digits, '0');
}
