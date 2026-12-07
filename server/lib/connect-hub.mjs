/**
 * connect-hub.mjs — the hub's side of TEHarness Connect.
 *
 *  - "Connect this computer" from the GUI/TUI: starts the same device-code claim `teharness connect` uses,
 *    returns the code and approval link, and collects the grant in the background.
 *  - When this computer is paired AND the Connect switch in Local TELogins is on, keeps relay sessions to
 *    every computer the account introduces (connect-relay.mjs) and lists them as connected computers,
 *    beside "This computer" and the SSH hosts.
 *
 * It never prints or returns the device credential, and opens no connection while the switch is off.
 */
import { connectStateDir, startClaim, waitForApproval, readGrant, deviceStatus, normalizeOrigin,
  DEFAULT_CONNECT_ORIGIN } from './connect-pairing.mjs';
import { sanitizeReverseMcpCapabilities } from './connected-computers.mjs';

/** Settings stores the self-hosted relay as an http(s) URL; the relay listens for WebSockets at /v1/rendezvous. */
export function relaySocketUrl(value) {
  if (!value) return undefined;
  const url = new URL(value);
  if (url.protocol === 'http:') url.protocol = 'ws:';
  else if (url.protocol === 'https:') url.protocol = 'wss:';
  else if (url.protocol !== 'ws:' && url.protocol !== 'wss:') throw Object.assign(new Error('relay URL must be http(s) or ws(s)'), { code: 'CONNECT_RELAY_URL_INVALID' });
  if (url.pathname === '/' || url.pathname === '') url.pathname = '/v1/rendezvous';
  return url.toString();
}

export function createConnectHub({ getConnectConfig = () => ({ enabled: false }), getHubUrl = () => null,
  getHubAuthorization = () => null,
  stateDir = connectStateDir(),
  origin = process.env.TEHARNESS_CONNECT_ORIGIN || DEFAULT_CONNECT_ORIGIN, fetchImpl = globalThis.fetch,
  hostFactory = null, allowInsecureLoopback = false, log = () => {}, now = () => Date.now() } = {}) {
  origin = normalizeOrigin(origin);
  let pending = null;        // {code, approveUrl, expiresAtMs, state, deviceName}
  let host = null;
  let hostKey = '';
  const probes = new Map();  // relayPairId -> probe result
  let syncing = Promise.resolve();

  function publicPending() {
    if (!pending) return null;
    const expired = pending.state === 'waiting' && now() >= pending.expiresAtMs;
    return { code: pending.code, approveUrl: pending.approveUrl, expiresAtMs: pending.expiresAtMs,
      deviceName: pending.deviceName, state: expired ? 'expired' : pending.state };
  }

  async function startPairing({ name } = {}) {
    if (readGrant({ stateDir })) return { ok: false, status: 409, error: 'already_connected', message: 'This computer is already connected.' };
    if (pending?.state === 'waiting' && now() < pending.expiresAtMs - 15_000) return { ok: true, pairing: publicPending() };
    let claim;
    try { claim = await startClaim({ origin, stateDir, name, fetchImpl }); }
    catch (err) { return { ok: false, status: 502, error: err.code || 'connect_claim_failed', message: err.message }; }
    const current = { code: claim.code, approveUrl: claim.approveUrl, expiresAtMs: claim.expiresAtMs,
      deviceName: claim.deviceName, state: 'waiting' };
    pending = current;
    waitForApproval(claim, { stateDir, fetchImpl, now })
      .then(outcome => {
        if (pending !== current) return;
        current.state = outcome.state === 'granted' ? 'connected' : outcome.state;
        if (outcome.state === 'granted') sync().catch(() => {});
      })
      .catch(err => { if (pending === current) { current.state = 'failed'; current.error = err.code || 'connect_failed'; } });
    return { ok: true, pairing: publicPending() };
  }

  async function status() {
    const local = await deviceStatus({ stateDir, fetchImpl }).catch(() => ({ status: 'unavailable' }));
    const config = getConnectConfig();
    return { thisComputer: local, pairing: publicPending(), relay: { enabled: Boolean(config.enabled),
      mode: config.mode || 'managed', running: Boolean(host), url: host?.self.relayUrl || null,
      needsRelayUrl: Boolean(config.enabled) && config.mode !== 'managed' && !config.relayUrl } };
  }

  async function makeHost(config) {
    const { createConnectHost, createMachineBridge } = await import('./connect-relay.mjs');
    const factory = hostFactory || createConnectHost;
    return factory({ stateDir, relayUrl: relaySocketUrl(config.relayUrl), fetchImpl, allowInsecureLoopback,
      bridge: createMachineBridge({ allowWork: false, hubUrl: getHubUrl, hubAuthorization: getHubAuthorization }), log });
  }

  /** Starts, restarts or stops relay sessions to match pairing + the Connect switch. */
  function sync() {
    syncing = syncing.then(async () => {
      const config = getConnectConfig();
      let grant = null;
      try { grant = readGrant({ stateDir }); } catch { grant = null; }
      // Self-hosted means YOUR relay: with no relay address there is nothing to dial, and silently falling
      // back to the managed relay would put traffic where the person did not choose.
      const relayChosen = config.mode === 'managed' || Boolean(config.relayUrl);
      const wanted = config.enabled && grant && relayChosen ? `${grant.pairId}|${config.mode}|${config.relayUrl || ''}` : '';
      if (wanted === hostKey) return;
      if (host) { await host.stop().catch(() => {}); host = null; probes.clear(); }
      hostKey = '';
      if (!wanted) return;
      try {
        host = await makeHost(config);
        await host.start();
        hostKey = wanted;
      } catch (err) {
        log(`connect relay not started: ${err.code || err.message}`);
        host = null;
      }
    });
    return syncing;
  }

  /** Connected computers reached through the relay, in the /api/connected-computers device shape. */
  let lastRefreshMs = 0;
  let lastProbeMs = 0;
  async function devices() {
    if (!host) return [];
    // Opening the computer list is when a person expects a just-approved computer to show up; the host's own
    // timer covers the rest. At most one account read per 5 seconds.
    if (now() - lastRefreshMs > 5_000) { lastRefreshMs = now(); await host.refreshPeers().catch(() => {}); }
    const refreshStaleProbes = (now() - lastProbeMs) > 15_000;
    if (refreshStaleProbes) lastProbeMs = now();
    const out = [];
    for (const peer of host.peers()) {
      if (peer.state === 'connected' && (!probes.has(peer.relayPairId) || refreshStaleProbes)) {
        try { probes.set(peer.relayPairId, await host.probe(peer.relayPairId)); } catch { /* listed without details */ }
      }
      const probe = probes.get(peer.relayPairId);
      const reverseMcpCapabilities = sanitizeReverseMcpCapabilities(probe?.reverseMcpCapabilities);
      const normalizedClis = Array.isArray(probe?.clis)
        ? probe.clis.map((k) => (k === 'gemini' ? 'agy' : String(k).toLowerCase()))
        : (probe?.clis && typeof probe.clis === 'object'
            ? Object.entries(probe.clis).filter(([, ok]) => ok === true).map(([k]) => (k === 'gemini' ? 'agy' : String(k).toLowerCase()))
            : null);
      out.push({ id: peer.relayPairId, deviceId: peer.peerDeviceId || null, name: probe?.name || 'Connected computer',
        status: peer.state === 'connected' ? 'connected' : 'offline', transport: 'ToolsEnabled Connect relay',
        workAllowed: peer.state === 'connected' && probe?.allowWork === true,
        hasHub: peer.state === 'connected' && probe?.hasHub === true,
        passkeyShare: peer.state === 'connected' && probe?.passkeyShare ? probe.passkeyShare : null,
        passkeyTarget: peer.state === 'connected' && probe?.passkeyTarget ? probe.passkeyTarget : null,
        ...(reverseMcpCapabilities ? { reverseMcpCapabilities } : {}),
        clis: normalizedClis,
        ...(probe?.clis && typeof probe.clis === 'object' && !Array.isArray(probe.clis) ? { clisMap: probe.clis } : {}),
        platform: probe?.platform || null });
    }
    return out;
  }

  async function stop() { await syncing.catch(() => {}); if (host) await host.stop().catch(() => {}); host = null; hostKey = ''; }

  return Object.freeze({ startPairing, status, sync, devices, stop, get host() { return host; } });
}
