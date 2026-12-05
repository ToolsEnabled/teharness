/**
 * A loopback stand-in for the account side of TEHarness Connect. TEST ONLY — no network beyond 127.0.0.1,
 * no paid API, no production writes.
 *
 * It answers exactly the routes the real clients call, with the shapes they validate:
 *   ToolsEnabled Connect pairing (website lib/connect.mjs):  POST /api/connect/device/claim | /poll, GET /device/status
 *   1.0.50 introduction + lease (account service):   GET /v1/devices/peers | /peer, POST /v1/relay/leases
 * and keeps the relay's admission tables (devices, relay_pairs, relay_web_sessions) in a SQLite file that
 * the REAL relay service opens read-only, registering each new pair over the relay's loopback control channel.
 *
 * Approval is a test call (POST /test/approve) standing in for a signed-in person on /connect/?code=.
 * Pairing policy under test: the first computer approved on an account is its hub; each later computer gets
 * one relay pair with the hub (hub = machine-a).
 *
 * SHARED MEMBERSHIP. The 1.0.50 relay holds every device id in at most ONE pair per instance
 * (normalizedPair/seenDevices), while fra-core lets one credential sit in several connections and leaves the
 * on-wire device id to the lease (the shell uses lease.deviceId, never credential.deviceId). So the hub takes
 * part in each relay pair through a MEMBERSHIP row: its own pair_id and relay device id, the hub's own public
 * key, no token of its own (member_of = the hub's pair_id). The relay is unchanged; the hub's one device token
 * mints a lease for any pair it is a member of, naming that membership's device id.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// The relay's own canonical signing bytes, so the stub signs exactly what the real relay verifies.
const { leaseSigningBytes } = require('./toolsenabled-relay/src/lib/online-fra-rendezvous-relay.js');

const ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ23456789';
const sha = v => crypto.createHash('sha256').update(v).digest('hex');
const b64url = n => crypto.randomBytes(n).toString('base64url');
const newCode = () => Array.from(crypto.randomBytes(8), b => ALPHABET[b % ALPHABET.length]).join('');

export function createStubAccount({ dbPath, relayControl, generation = 1, leaseTtlMs = 10 * 60_000, claimTtlMs = 600_000 }) {
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS devices (pair_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, device_id TEXT,
      tesi_device_id TEXT, name TEXT, public_key_pem TEXT, token_sha256 TEXT, is_hub INTEGER, revoked_at_ms INTEGER,
      member_of TEXT);
    CREATE TABLE IF NOT EXISTS relay_pairs (relay_pair_id TEXT PRIMARY KEY, account_id TEXT NOT NULL,
      a_pair_id TEXT NOT NULL, b_pair_id TEXT, capability_digest TEXT NOT NULL, generation INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS relay_web_sessions (relay_pair_id TEXT, web_device_id TEXT, account_id TEXT,
      expires_at_ms INTEGER, authorization_expires_at_ms INTEGER);`);
  const authority = crypto.generateKeyPairSync('ed25519');
  const claims = new Map();  // codeHash -> claim
  const byPoll = new Map();  // pollHash -> claim
  const log = [];            // every request path, for assertions
  const counters = { claims: 0, polls: 0, acks: 0, leases: 0 };
  let server = null;

  const send = (res, status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
  const readBody = req => new Promise((resolve, reject) => {
    const chunks = []; req.on('data', c => chunks.push(c));
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks)) : {}); } catch (e) { reject(e); } });
  });
  const relayDeviceId = tesi => 'device-' + /^dev-([0-9a-f]{24})$/.exec(tesi)[1];
  const spkiWire = pem => crypto.createPublicKey(pem).export({ type: 'spki', format: 'der' }).toString('base64url');
  const deviceFromAuth = req => {
    const m = /^Device (dt_[A-Za-z0-9_-]{40,60})$/.exec(req.headers.authorization || '');
    return m ? db.prepare('SELECT * FROM devices WHERE token_sha256=? AND revoked_at_ms IS NULL').get(sha(m[1])) : null;
  };
  // The caller's own rows: its primary pairing row plus every membership it holds (hub only).
  const rowsOf = me => [me, ...db.prepare('SELECT * FROM devices WHERE member_of=? AND revoked_at_ms IS NULL').all(me.pair_id)];
  const ownSide = (me, rp) => rowsOf(me).find(row => row.pair_id === rp.a_pair_id || row.pair_id === rp.b_pair_id) || null;
  const introductionFor = (me, rp) => {
    const self = ownSide(me, rp);
    if (!self) return null;
    const peerPairId = rp.a_pair_id === self.pair_id ? rp.b_pair_id : rp.a_pair_id;
    const peer = peerPairId ? db.prepare('SELECT * FROM devices WHERE pair_id=? AND revoked_at_ms IS NULL').get(peerPairId) : null;
    if (peerPairId && !peer) return null;
    return { relayPairId: rp.relay_pair_id, peerPairId: peer ? peer.pair_id : null, peerDeviceId: peer ? peer.device_id : null,
      peerEd25519PublicKey: peer ? spkiWire(peer.public_key_pem) : null, generation: rp.generation };
  };
  const pairsOf = me => {
    const ids = rowsOf(me).map(row => row.pair_id);
    const marks = ids.map(() => '?').join(',');
    return db.prepare(`SELECT * FROM relay_pairs WHERE a_pair_id IN (${marks}) OR b_pair_id IN (${marks})`).all(...ids, ...ids);
  };

  async function controlCall(action, body) {
    const response = await fetch(`http://127.0.0.1:${relayControl.port}/control/${action}`, {
      method: 'POST', headers: { authorization: `Bearer ${relayControl.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body) });
    const value = await response.json();
    if (!value.ok) throw new Error(`relay control ${action} refused: ${value.code}`);
    return value;
  }

  async function approve({ code, accountId = 'acct-1', decline = false }) {
    const claim = claims.get(sha(code));
    if (!claim || claim.state !== 'pending') return { status: 404 };
    if (decline) { claim.state = 'declined'; return { status: 200, state: 'declined' }; }
    const pairId = 'pair-' + crypto.randomBytes(16).toString('hex');
    const deviceToken = 'dt_' + b64url(32);
    const hub = db.prepare('SELECT * FROM devices WHERE account_id=? AND is_hub=1 AND revoked_at_ms IS NULL').get(accountId);
    db.prepare('INSERT INTO devices (pair_id, account_id, device_id, tesi_device_id, name, public_key_pem, token_sha256, is_hub) VALUES (?,?,?,?,?,?,?,?)')
      .run(pairId, accountId, relayDeviceId(claim.deviceId), claim.deviceId, claim.name, claim.publicKey, sha(deviceToken), hub ? 0 : 1);
    if (hub) {
      const relayPairId = 'pair-' + crypto.randomBytes(16).toString('hex');
      const capabilityDigest = sha('teharness-connect:' + relayPairId);
      const memberPairId = 'pair-' + crypto.randomBytes(16).toString('hex');
      const memberDeviceId = 'device-' + sha(`${hub.public_key_pem.trim()}|${relayPairId}`).slice(0, 24);
      db.prepare('INSERT INTO devices (pair_id, account_id, device_id, name, public_key_pem, is_hub, member_of) VALUES (?,?,?,?,?,0,?)')
        .run(memberPairId, accountId, memberDeviceId, hub.name, hub.public_key_pem, hub.pair_id);
      db.prepare('INSERT INTO relay_pairs VALUES (?,?,?,?,?,?)').run(relayPairId, accountId, memberPairId, pairId, capabilityDigest, generation);
      await controlCall('register-pair', { pairId: relayPairId, machineAId: memberDeviceId, machineBId: relayDeviceId(claim.deviceId), capabilityDigest, generation });
    }
    claim.state = 'granted';
    claim.grant = { deviceToken, account: { email: `${accountId}@example.test` }, device: { pairId, deviceId: claim.deviceId, name: claim.name } };
    return { status: 200, state: 'connected', pairId };
  }

  async function revoke(pairId) {
    const me = db.prepare('SELECT * FROM devices WHERE pair_id=?').get(pairId);
    const affected = me ? pairsOf(me) : [];
    db.prepare('UPDATE devices SET revoked_at_ms=? WHERE pair_id=? OR member_of=?').run(Date.now(), pairId, pairId);
    for (const rp of affected) {
      await controlCall('revoke-pair', { pairId: rp.relay_pair_id, generation: rp.generation }).catch(() => {});
    }
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://stub');
    log.push(`${req.method} ${url.pathname}`);
    if (req.method === 'POST' && url.pathname === '/api/connect/device/claim') {
      counters.claims += 1;
      const body = await readBody(req);
      if (typeof body.name !== 'string' || !/^dev-(?:[a-z0-9]{1,12}-)?[a-f0-9]{16,40}$/.test(body.deviceId || '')
          || crypto.createPublicKey(body.publicKey).asymmetricKeyType !== 'ed25519') return send(res, 400, { error: 'connect_claim', message: 'bad claim' });
      const code = newCode(), pollToken = 'pt_' + b64url(32);
      const claim = { state: 'pending', code, name: body.name, deviceId: body.deviceId, publicKey: body.publicKey,
        expiresAtMs: Date.now() + claimTtlMs, pollHash: sha(pollToken) };
      claims.set(sha(code), claim); byPoll.set(claim.pollHash, claim);
      return send(res, 201, { claim: { code, pollToken, expiresAtMs: claim.expiresAtMs, intervalSeconds: 1 } });
    }
    if (req.method === 'POST' && url.pathname === '/api/connect/device/poll') {
      counters.polls += 1;
      const body = await readBody(req);
      const claim = byPoll.get(sha(String(body.pollToken || '')));
      if (!claim || Date.now() >= claim.expiresAtMs) return send(res, 410, { error: 'connect_claim_gone', message: 'This connection request expired. Start again.' });
      if (body.received === true) { counters.acks += 1; byPoll.delete(claim.pollHash); return send(res, 200, { state: 'acked' }); }
      if (claim.state === 'granted') return send(res, 200, { state: 'granted', ...claim.grant });
      if (claim.state === 'declined') { byPoll.delete(claim.pollHash); return send(res, 200, { state: 'declined' }); }
      return send(res, 200, { state: 'pending', intervalSeconds: 1 });
    }
    if (req.method === 'GET' && url.pathname === '/api/connect/device/status') {
      const me = deviceFromAuth(req);
      if (!me) return send(res, 401, { active: false });
      return send(res, 200, { active: true, connected: true, paused: false });
    }
    if (req.method === 'POST' && url.pathname === '/test/approve') return (async () => { const r = await approve(await readBody(req)); send(res, r.status, r); })();
    if (req.method === 'GET' && (url.pathname === '/v1/devices/peers' || url.pathname === '/v1/devices/peer')) {
      const me = deviceFromAuth(req);
      if (!me || url.searchParams.get('pairId') !== me.pair_id) return send(res, 401, { error: { code: 'UNAUTHENTICATED' } });
      const intros = pairsOf(me).map(rp => introductionFor(me, rp)).filter(Boolean);
      if (url.pathname === '/v1/devices/peers') return send(res, 200, { peers: intros });
      const wanted = url.searchParams.get('relayPairId');
      const chosen = wanted ? intros.filter(i => i.relayPairId === wanted) : intros;
      if (chosen.length === 0) return send(res, 404, { error: { code: 'NO_PEER' } });
      if (chosen.length > 1) return send(res, 409, { error: { code: 'PEER_AMBIGUOUS' } });
      return send(res, 200, { peer: chosen[0] });
    }
    if (req.method === 'POST' && url.pathname === '/v1/relay/leases') {
      const me = deviceFromAuth(req);
      const body = await readBody(req);
      if (!me || body.devicePairId !== me.pair_id) return send(res, 401, { error: { code: 'UNAUTHENTICATED' } });
      const rp = db.prepare('SELECT * FROM relay_pairs WHERE relay_pair_id=?').get(body.relayPairId);
      const self = rp ? ownSide(me, rp) : null;
      if (!self) return send(res, 404, { error: { code: 'NO_PAIR' } });
      const isA = rp.a_pair_id === self.pair_id;
      const peer = db.prepare('SELECT * FROM devices WHERE pair_id=?').get(isA ? rp.b_pair_id : rp.a_pair_id);
      const now = Date.now();
      const lease = {
        schemaVersion: 'online-fra-lease.v1', leaseId: 'lease_' + crypto.randomBytes(12).toString('hex'),
        pairId: rp.relay_pair_id, deviceId: self.device_id, peerDeviceId: peer ? peer.device_id : null,
        endpointRole: isA ? 'machine-a' : 'machine-b',
        mtlsFingerprint: sha(crypto.createPublicKey(me.public_key_pem).export({ type: 'spki', format: 'der' })),
        generation: rp.generation, issuedAtMs: now - 1, expiresAtMs: now + leaseTtlMs, nonce: b64url(24),
        ephemeralX25519PublicKey: body.ephemeralX25519PublicKey, capabilityDigest: rp.capability_digest,
      };
      lease.signature = Buffer.alloc(64).toString('base64url');
      lease.signature = crypto.sign(null, leaseSigningBytes(lease), authority.privateKey).toString('base64url');
      counters.leases += 1;
      return send(res, 201, { lease, relay: {} });
    }
    return send(res, 404, { error: 'not_found' });
  }

  return {
    authorityPublicKeyPem: authority.publicKey.export({ type: 'spki', format: 'pem' }),
    log, counters, approve, revoke, db,
    claimByCode: code => claims.get(sha(code)),
    async listen() {
      server = http.createServer((req, res) => { handle(req, res).catch(err => send(res, 500, { error: 'stub_error', message: String(err.message) })); });
      await new Promise(r => server.listen(0, '127.0.0.1', r));
      return `http://127.0.0.1:${server.address().port}`;
    },
    async close() { if (server) { server.closeAllConnections?.(); await new Promise(r => server.close(r)); } db.close(); },
  };
}
