'use strict';

// Fleet V5 contract records in Fleet memory. One stored memory value holds at
// most 32 KB (StateStore MAX_MEMORY_VALUE_BYTES), and a real lead contract
// with its review, worker reports and events is larger. The record keeps its
// identity and control fields in one value, the head; its review
// (review.before) is always stored apart, and then its largest other fields
// until the head fits.
//
// A part is the JSON text of one field, cut into pieces that each fit one
// value, stored in PART_NAMESPACE under
// <record key>/<field>/<head revision written>/<sha256>/<n>. The head names
// each part {sha256, pieces, at}. New SHA metadata uses validated digest words;
// v2 envelopes bind owning key/path/revision and the head binds the complete
// reconstructed typed record. Legacy raw v1 descriptors remain readable.
// Pieces are written before the head; a part
// whose content is unchanged keeps the pieces it already has. Once the head is
// saved, the pieces only the previous head named are released (overwritten
// with a small marker: the store has no single-key delete). Because keys carry
// the head revision they were written for, a released key is never named by a
// later head. A reader that finds a released piece read a head that has since
// been replaced, and reads the head again. A reader always gets the part the
// head names, so open point ids stay those of the submitted review.

const crypto = require('node:crypto');
const { assertNoPlaintextMemorySecrets } = require('./state-store');

const PART_NAMESPACE = 'fleet.v5.contract-parts';
const PART_SCHEMA = 'ai.toolsenabled/fleet-v5-contract-part/v1';
const BOUND_PART_SCHEMA = 'ai.toolsenabled/fleet-v5-contract-part/v2';
const INTEGRITY_SCHEMA = 'ai.toolsenabled/fleet-record-parts-integrity/v1';
const VALUE_LIMIT = 32 * 1024;
// A piece's text budget, leaving room for its envelope within VALUE_LIMIT.
const PIECE_BUDGET = 30 * 1024;
const ALWAYS = ['review.before'];
// Fields the head always keeps: what identifies the record and drives its state.
const INLINE = new Set(['schema', 'contractId', 'idempotencyKey', 'inputDigest', 'revision', 'status', 'operation', 'execution',
  'createdAt', 'updatedAt', 'parts', 'review']);
// review's other fields may go apart too; review.before always does.
const REVIEW_FIELDS = ['events', 'after', 'determinacy'];

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const bytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8');
function error(code, message) { throw Object.assign(new Error(message), { code }); }

function getPath(value, path) { return path.split('.').reduce((node, key) => (node && typeof node === 'object' ? node[key] : undefined), value); }
function setPath(value, path, next) {
  const keys = path.split('.');
  const parent = keys.slice(0, -1).reduce((node, key) => (node[key] && typeof node[key] === 'object' ? node[key] : (node[key] = {})), value);
  parent[keys.at(-1)] = next;
}
function deletePath(value, path) {
  const keys = path.split('.');
  const parent = keys.length === 1 ? value : getPath(value, keys.slice(0, -1).join('.'));
  if (parent && typeof parent === 'object') delete parent[keys.at(-1)];
}

// Cut text into pieces whose JSON encoding fits PIECE_BUDGET, never between
// the two halves of a surrogate pair.
function pieces(text) {
  const out = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length, start + PIECE_BUDGET);
    while (end - start > 1 && bytes(text.slice(start, end)) > PIECE_BUDGET) end = start + Math.max(1, Math.floor((end - start) * 0.9));
    const code = text.charCodeAt(end - 1);
    if (end < text.length && end - start > 1 && code >= 0xd800 && code <= 0xdbff) end -= 1;
    out.push(text.slice(start, end));
    start = end;
  }
  return out;
}

// Only this native producer encodes digests it derives from exact plaintext.
// Arbitrary logical fields/text are never passed through this codec.
function digestWords(digest) { return { __fleetPartDigestV1: digest.match(/.{16}/g) }; }
function digestText(value) {
  if (typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) return value;
  if (value && !Array.isArray(value) && Object.keys(value).length === 1
      && Array.isArray(value.__fleetPartDigestV1) && value.__fleetPartDigestV1.length === 4
      && value.__fleetPartDigestV1.every(word => typeof word === 'string' && /^[a-f0-9]{16}$/.test(word)))
    return value.__fleetPartDigestV1.join('');
  error('FLEET_V5_RECORD_PART_MISSING', 'The native part digest encoding is malformed or unsupported.');
}
const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
const safePath = path => typeof path === 'string' && path.length > 0 && path.split('.').every(key =>
  /^[A-Za-z0-9_-]+$/.test(key) && !['__proto__', 'prototype', 'constructor', 'parts', 'partsIntegrity'].includes(key));
function descriptor(path, part) {
  if (!safePath(path) || !exactKeys(part, ['sha256', 'pieces', 'at'])
      || !Number.isSafeInteger(part.pieces) || part.pieces < 1
      || !Number.isSafeInteger(part.at) || part.at < 1)
    error('FLEET_V5_RECORD_PART_MISSING', 'The stored record part descriptor is malformed.');
  return digestText(part.sha256);
}
const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
const recordDigest = record => sha256(JSON.stringify(stable(record)));
const pieceKey = (recordKey, path, part, n) => {
  const digest = descriptor(path, part);
  if (typeof recordKey !== 'string' || !recordKey || !Number.isSafeInteger(n) || n < 1 || n > part.pieces)
    error('FLEET_V5_RECORD_PART_MISSING', 'The native part owning key or index is malformed.');
  return `${recordKey}/${path}/${part.at}/${digest}/${n}`;
};
const partKeys = (recordKey, parts) => Object.entries(parts && typeof parts === 'object' ? parts : {})
  .flatMap(([path, part]) => Array.from({ length: part.pieces }, (_, k) => pieceKey(recordKey, path, part, k + 1)));

/**
 * split(record, recordKey, {previous, revision}) -> {head, writes, release}.
 * previous is the head now stored (or null); revision is the head revision
 * this write creates. writes ({key, value}) go to PART_NAMESPACE before the
 * head; release lists the keys to release once the head is saved.
 * Native graph callers supply their own always/inline layout, namespace and
 * retention policy. Callers must validate the complete typed record for secrets
 * before splitting: scanning independent text pieces cannot establish safety.
 */
function split(record, recordKey, { previous = null, revision = 1, always = ALWAYS, inline = INLINE, headBudget = VALUE_LIMIT } = {}) {
  // Keep the whole typed plaintext scan before producing even the first piece.
  assertNoPlaintextMemorySecrets(record);
  if (Object.hasOwn(record, 'partsIntegrity')) error('FLEET_V5_RECORD_PART_MISSING', 'Native parts integrity is reserved storage metadata.');
  const head = JSON.parse(JSON.stringify(record));
  delete head.parts;
  const wholeDigest = recordDigest(head);
  const before = previous && typeof previous.parts === 'object' && previous.parts ? previous.parts : {};
  const parts = {};
  const writes = [];
  const spill = path => {
    const value = getPath(head, path);
    if (value === undefined) return;
    const text = JSON.stringify(value);
    const digest = sha256(text);
    deletePath(head, path);
    if (before[path] && descriptor(path, before[path]) === digest) { parts[path] = { ...before[path] }; return; }
    const cut = pieces(text);
    parts[path] = { sha256: digestWords(digest), pieces: cut.length, at: revision };
    cut.forEach((piece, n) => writes.push({ key: pieceKey(recordKey, path, parts[path], n + 1),
      value: { schema: BOUND_PART_SCHEMA, ownerDigest: digestWords(sha256(recordKey)), path, at: revision, sha256: digestWords(digest), piece: n + 1, of: cut.length, text: piece } }));
  };
  for (const path of always) spill(path);
  // Keep operation control fields inline; the retained amendment contains a complete
  // contract and exact patch, so its payload must be eligible for native parts.
  const candidates = [...Object.keys(head).filter(key => !inline.has(key)),
    ...(inline.has('operation') ? ['operation.amendment'] : []), ...REVIEW_FIELDS.map(key => `review.${key}`)]
    .map(path => ({ path, size: getPath(head, path) === undefined ? 0 : bytes(getPath(head, path)) })).filter(row => row.size > 0)
    .sort((a, b) => b.size - a.size || a.path.localeCompare(b.path));
  const integrity = { schema: INTEGRITY_SCHEMA, ownerDigest: digestWords(sha256(recordKey)), sha256: digestWords(wholeDigest) };
  for (const { path } of candidates) if (bytes({ ...head, parts, partsIntegrity: integrity }) > Math.min(VALUE_LIMIT, headBudget)) spill(path);
  if (Object.keys(parts).length) { head.parts = parts; head.partsIntegrity = integrity; }
  const kept = new Set(partKeys(recordKey, parts));
  return { head, writes, release: partKeys(recordKey, before).filter(key => !kept.has(key)) };
}

/** The value a released piece is overwritten with. */
const RELEASED = Object.freeze({ schema: PART_SCHEMA, released: true });

/**
 * join(head, recordKey, readPiece) -> the whole record: each part the head
 * names, read with readPiece(key) -> stored piece value, checked against its
 * sha256. A head without parts (a record stored whole) is returned as it is.
 * A released piece is FLEET_V5_RECORD_PART_RELEASED (read the head again);
 * a missing or altered one FLEET_V5_RECORD_PART_MISSING.
 */
function join(head, recordKey, readPiece) {
  if (!head || typeof head !== 'object') return head;
  if (head.parts === undefined) {
    if (head.partsIntegrity !== undefined) error('FLEET_V5_RECORD_PART_MISSING', 'Native parts integrity has no parts index.');
    return head;
  }
  if (!head.parts || typeof head.parts !== 'object' || Array.isArray(head.parts))
    error('FLEET_V5_RECORD_PART_MISSING', 'The stored record parts index is malformed.');
  const record = JSON.parse(JSON.stringify(head));
  delete record.parts;
  delete record.partsIntegrity;
  const integrity = head.partsIntegrity;
  if (integrity !== undefined && (!exactKeys(integrity, ['schema', 'ownerDigest', 'sha256'])
      || integrity.schema !== INTEGRITY_SCHEMA || digestText(integrity.ownerDigest) !== sha256(recordKey)))
    error('FLEET_V5_RECORD_PART_MISSING', 'The native record integrity binding is malformed or foreign.');
  const wholeDigest = integrity === undefined ? null : digestText(integrity.sha256);
  const paths = Object.keys(head.parts);
  if (paths.some(a => paths.some(b => a !== b && b.startsWith(a + '.'))))
    error('FLEET_V5_RECORD_PART_MISSING', 'The native parts index has overlapping fields.');
  for (const [path, part] of Object.entries(head.parts)) {
    const digest = descriptor(path, part);
    const encoded = typeof part.sha256 !== 'string';
    if ((encoded && !wholeDigest) || getPath(record, path) !== undefined)
      error('FLEET_V5_RECORD_PART_MISSING', 'The native part head binding is missing or conflicts with inline content.');
    let text = '';
    for (let n = 1; n <= part.pieces; n++) {
      const piece = readPiece(pieceKey(recordKey, path, part, n));
      if (exactKeys(piece, ['schema', 'released']) && piece.schema === PART_SCHEMA && piece.released === true)
        error('FLEET_V5_RECORD_PART_RELEASED', `The stored ${path} of this contract record was replaced while it was read.`);
      const keys = encoded ? ['schema', 'ownerDigest', 'path', 'at', 'sha256', 'piece', 'of', 'text'] : ['schema', 'sha256', 'piece', 'of', 'text'];
      if (!exactKeys(piece, keys) || piece.schema !== (encoded ? BOUND_PART_SCHEMA : PART_SCHEMA)
          || (encoded && (digestText(piece.ownerDigest) !== sha256(recordKey) || piece.path !== path || piece.at !== part.at || typeof piece.sha256 === 'string'))
          || digestText(piece.sha256) !== digest || piece.piece !== n || piece.of !== part.pieces || typeof piece.text !== 'string'
          || bytes(piece) > VALUE_LIMIT)
        error('FLEET_V5_RECORD_PART_MISSING', `The stored ${path} of this contract record is missing or has a foreign piece ${n} of ${part.pieces}.`);
      text += piece.text;
    }
    if (sha256(text) !== digest) error('FLEET_V5_RECORD_PART_MISSING', `The stored ${path} of this contract record does not match its digest.`);
    let value;
    try { value = JSON.parse(text); }
    catch { error('FLEET_V5_RECORD_PART_MISSING', `The stored ${path} of this record is not valid JSON.`); }
    setPath(record, path, value);
  }
  if (wholeDigest !== null && recordDigest(record) !== wholeDigest)
    error('FLEET_V5_RECORD_PART_MISSING', 'The reconstructed native record does not match its whole-record digest.');
  assertNoPlaintextMemorySecrets(record);
  return record;
}

module.exports = Object.freeze({ PART_NAMESPACE, PART_SCHEMA, VALUE_LIMIT, RELEASED, split, join, pieces, pieceKey });
