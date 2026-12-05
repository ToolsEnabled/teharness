// Decrypt Firefox saved logins (logins.json) with the profile's key4.db.
// Written from the public NSS/PKCS#5 formats. Values stay in memory and go
// straight into the encrypted vault; nothing here prints or returns them to
// a caller outside the vault.
import crypto from 'node:crypto';

const OID = {
  PBES2: '1.2.840.113549.1.5.13', PBKDF2: '1.2.840.113549.1.5.12', HMAC_SHA256: '1.2.840.113549.2.9',
  AES256_CBC: '2.16.840.1.101.3.4.1.42', DES_EDE3_CBC: '1.2.840.113549.3.7',
  PBE_SHA1_3DES: '1.2.840.113549.1.12.5.1.3',
};
const KEY_ID = Buffer.from('f8000000000000000000000000000001', 'hex');

// Minimal DER reader: SEQUENCE, OCTET STRING, INTEGER, OID.
export function der(buf, offset = 0) {
  const tag = buf[offset];
  let len = buf[offset + 1], pos = offset + 2;
  if (len & 0x80) { const n = len & 0x7f; len = 0; for (let i = 0; i < n; i++) len = len * 256 + buf[pos++]; }
  const body = buf.subarray(pos, pos + len);
  const node = { tag, body, end: pos + len };
  if (tag === 0x30) { node.items = []; for (let p = 0; p < body.length;) { const c = der(body, p); node.items.push(c); p = c.end; } }
  else if (tag === 0x06) node.oid = oidString(body);
  else if (tag === 0x02) node.int = body.reduce((a, b) => a * 256 + b, 0);
  return node;
}
function oidString(b) {
  const out = [Math.floor(b[0] / 40), b[0] % 40];
  for (let i = 1, v = 0; i < b.length; i++) { v = v * 128 + (b[i] & 0x7f); if (!(b[i] & 0x80)) { out.push(v); v = 0; } }
  return out.join('.');
}

function unpad(buf) {
  const n = buf[buf.length - 1];
  if (n < 1 || n > 16 || n > buf.length) throw new Error('Bad padding.');
  return buf.subarray(0, buf.length - n);
}

function decipher(alg, key, iv, data) {
  const d = crypto.createDecipheriv(alg, key, iv); d.setAutoPadding(false);
  return unpad(Buffer.concat([d.update(data), d.final()]));
}

// Decrypt a key4.db protected item (PBES2/AES or legacy SHA1/3DES).
export function decryptPbe(item, globalSalt, primaryPassword = '') {
  const top = der(item);
  const algo = top.items[0], ct = top.items[1].body;
  const oid = algo.items[0].oid;
  const pw = Buffer.from(primaryPassword, 'utf8');
  if (oid === OID.PBES2) {
    const [kdf, enc] = algo.items[1].items;
    if (kdf.items[0].oid !== OID.PBKDF2) throw new Error('Unsupported key derivation.');
    const p = kdf.items[1].items;
    const salt = p[0].body, iter = p[1].int;
    const keyLen = p[2]?.tag === 0x02 ? p[2].int : 32;
    const prf = p.find(x => x.tag === 0x30)?.items[0].oid || OID.HMAC_SHA256;
    if (prf !== OID.HMAC_SHA256) throw new Error('Unsupported PRF.');
    if (enc.items[0].oid !== OID.AES256_CBC) throw new Error('Unsupported cipher.');
    const hp = crypto.createHash('sha1').update(globalSalt).update(pw).digest();
    const key = crypto.pbkdf2Sync(hp, salt, iter, keyLen, 'sha256');
    let iv = enc.items[1].body;
    if (iv.length === 14) iv = Buffer.concat([Buffer.from([0x04, 0x0e]), iv]); // NSS stores the DER header of the IV
    return decipher('aes-256-cbc', key, iv, ct);
  }
  if (oid === OID.PBE_SHA1_3DES) {
    const entrySalt = algo.items[1].items[0].body;
    const hp = crypto.createHash('sha1').update(globalSalt).update(pw).digest();
    const pes = Buffer.concat([entrySalt, Buffer.alloc(Math.max(0, 20 - entrySalt.length))]);
    const chp = crypto.createHash('sha1').update(hp).update(entrySalt).digest();
    const hmac = data => crypto.createHmac('sha1', chp).update(data).digest();
    const k1 = hmac(Buffer.concat([pes, entrySalt]));
    const tk = hmac(pes);
    const k2 = hmac(Buffer.concat([tk, entrySalt]));
    const k = Buffer.concat([k1, k2]);
    return decipher('des-ede3-cbc', k.subarray(0, 24), k.subarray(k.length - 8), ct);
  }
  throw new Error('Unsupported key4.db protection.');
}

// key4: { metaData: [{id, item1, item2}], nssPrivate: [{a11, a102}] } rows.
// Returns the logins key, or throws PRIMARY_PASSWORD_REQUIRED.
export function loginsKey(key4, primaryPassword = '') {
  const meta = key4.metaData.find(r => String(r.id) === 'password');
  if (!meta) throw new Error('key4.db has no password entry.');
  const globalSalt = Buffer.from(meta.item1);
  let check;
  try { check = decryptPbe(Buffer.from(meta.item2), globalSalt, primaryPassword); } catch { check = null; }
  if (!check || check.toString('latin1') !== 'password-check') {
    const e = new Error('Firefox primary password required or wrong.'); e.code = 'PRIMARY_PASSWORD_REQUIRED'; throw e;
  }
  for (const row of key4.nssPrivate) {
    if (!row.a102 || !KEY_ID.equals(Buffer.from(row.a102))) continue;
    return decryptPbe(Buffer.from(row.a11), globalSalt, primaryPassword);
  }
  throw new Error('key4.db has no logins key.');
}

// Decrypt one logins.json field (base64 DER).
export function decryptField(b64, key) {
  const top = der(Buffer.from(b64, 'base64'));
  const [, algo, ct] = top.items;
  const oid = algo.items[0].oid, iv = algo.items[1].body;
  if (oid === OID.AES256_CBC) return decipher('aes-256-cbc', key.subarray(0, 32), iv, ct.body).toString('utf8');
  if (oid === OID.DES_EDE3_CBC) return decipher('des-ede3-cbc', key.subarray(0, 24), iv, ct.body).toString('utf8');
  throw new Error('Unsupported login field cipher.');
}
