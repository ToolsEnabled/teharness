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

export function createConnectHub({ getConnectConfig = () => ({ enabled: false }), setConnectConfig = null,
  getHubUrl = () => null, getHubAuthorization = () => null, onPeerChange = null,
  stateDir = connectStateDir(),
  origin = process.env.TEHARNESS_CONNECT_ORIGIN || DEFAULT_CONNECT_ORIGIN, fetchImpl = globalThis.fetch,
  hostFactory = null, allowInsecureLoopback = false, log = () => {}, now = () => Date.now() } = {}) {
  // Step 1: Initialize Connect hub state and relay lifecycle helpers
  origin = normalizeOrigin(origin);
  let pending = null;        // {code, approveUrl, expiresAtMs, state, deviceName}
  let host = null;
  let hostKey = '';
  let lastStartError = null;
  let peersRevision = 0;
  const probes = new Map();  // relayPairId -> probe result
  let syncing = Promise.resolve();

  function readGrantSafe() {
    try { return readGrant({ stateDir }); } catch { return null; }
  }

  function isEnabled() {
    const config = getConnectConfig() || {};
    if (config.enabled) return true;
    if (config.userDisabled === true) return false;
    return Boolean(readGrantSafe());
  }

  function relayDiagnostics() {
    const rawPeers = host && typeof host.peers === 'function' ? host.peers() : [];
    const hostStatus = host && typeof host.peerStatus === 'function' ? host.peerStatus() : null;
    const peerCount = hostStatus ? hostStatus.peerCount : (typeof host?.peerCount === 'number' ? host.peerCount : rawPeers.length);
    const connectedPeerCount = hostStatus
      ? hostStatus.connectedPeerCount
      : rawPeers.filter((p) => p && p.state === 'connected').length;
    const lastPeerError = hostStatus
      ? (hostStatus.lastPeerError ?? null)
      : (host?.lastPeerError ?? lastStartError ?? null);
    const lastPeerSyncAt = hostStatus
      ? (hostStatus.lastPeerSyncAt ?? null)
      : (host?.lastPeerSyncAt ?? null);
    return {
      lastPeerError,
      lastPeerSyncAt,
      peerCount,
      connectedPeerCount,
      peers: rawPeers.map((p) => ({
        relayPairId: p.relayPairId,
        peerDeviceId: p.peerDeviceId || null,
        state: p.state,
        path: p.path || null,
        role: p.role || null,
        lastError: p.lastError || null,
        name: probes.get(p.relayPairId)?.name || null,
      })),
    };
  }

  function snapshot() {
    const diag = relayDiagnostics();
    return {
      running: Boolean(host),
      url: host?.self?.relayUrl || null,
      peerCount: diag.peerCount,
      connectedPeerCount: diag.connectedPeerCount,
      lastPeerError: diag.lastPeerError,
      lastPeerSyncAt: diag.lastPeerSyncAt,
      peersRevision,
    };
  }

  function emitHubChange(kind, extra = {}) {
    peersRevision += 1;
    if (typeof onPeerChange !== 'function') return;
    try {
      onPeerChange({
        kind,
        ...extra,
        ...snapshot(),
      });
    } catch { /* peer-change listener error must not break hub sync */ }
  }

  function handleHostPeerChange(evt) {
    if (!evt || typeof evt !== 'object') return;
    if (evt.kind === 'peer_disconnected' || evt.kind === 'peer_removed') {
      if (evt.relayPairId) probes.delete(evt.relayPairId);
      if (Array.isArray(evt.removed)) {
        for (const id of evt.removed) probes.delete(id);
      }
    } else if (evt.kind === 'stopped') {
      probes.clear();
    }
    emitHubChange(evt.kind || 'peer_updated', {
      relayPairId: evt.relayPairId || null,
      peerDeviceId: evt.peerDeviceId || null,
      state: evt.state || null,
      error: evt.error || null,
    });
    if (evt.kind === 'peer_connected' && evt.relayPairId && host && typeof host.probe === 'function') {
      const targetHost = host;
      const pairId = evt.relayPairId;
      targetHost.probe(pairId).then((probeResult) => {
        if (host !== targetHost) return;
        probes.set(pairId, probeResult);
        emitHubChange('peer_probed', { relayPairId: pairId, name: probeResult?.name || null });
      }).catch(() => {});
    }
  }

  async function maybeAutoEnable(grant, { force = false } = {}) {
    const raw = getConnectConfig() || { enabled: false };
    if (!grant) return raw;
    if (raw.enabled) return raw;
    if (!force && raw.userDisabled === true) return raw;
    const hasCustomSelfHosted = raw.mode === 'self-hosted' && Boolean(raw.relayUrl);
    const nextMode = hasCustomSelfHosted ? 'self-hosted' : 'managed';
    if (typeof setConnectConfig === 'function') {
      try {
        const updated = await Promise.resolve(setConnectConfig({
          enabled: true,
          mode: nextMode,
          userDisabled: false,
        }));
        if (updated && typeof updated === 'object') return updated;
      } catch (err) {
        log(`connect auto-enable failed: ${err?.message || err}`);
      }
      return getConnectConfig() || { ...raw, enabled: true, mode: nextMode, userDisabled: false };
    }
    return { ...raw, enabled: true, mode: nextMode, userDisabled: false };
  }

  function publicPending() {
    if (!pending) return null;
    const expired = pending.state === 'waiting' && now() >= pending.expiresAtMs;
    const state = expired ? 'expired' : pending.state;
    return {
      code: pending.code,
      approveUrl: pending.approveUrl,
      expiresAtMs: pending.expiresAtMs,
      deviceName: pending.deviceName,
      state,
      ...(state === 'connected' ? {
        message: 'This computer is connected and TEHarness Connect relay is enabled. Run /connect status or /computers to view paired computers.',
      } : {}),
    };
  }

  async function startPairing({ name } = {}) {
    if (readGrantSafe()) return { ok: false, status: 409, error: 'already_connected', message: 'This computer is already connected. Run /connect status to check relay and peers.' };
    if (pending?.state === 'waiting' && now() < pending.expiresAtMs - 15_000) return { ok: true, pairing: publicPending() };
    let claim;
    try { claim = await startClaim({ origin, stateDir, name, fetchImpl }); }
    catch (err) { return { ok: false, status: 502, error: err.code || 'connect_claim_failed', message: err.message }; }
    const current = { code: claim.code, approveUrl: claim.approveUrl, expiresAtMs: claim.expiresAtMs,
      deviceName: claim.deviceName, state: 'waiting' };
    pending = current;
    waitForApproval(claim, { stateDir, fetchImpl, now })
      .then(async outcome => {
        if (pending !== current) return;
        if (outcome.state === 'granted') {
          const grant = readGrantSafe();
          await maybeAutoEnable(grant, { force: true });
          await sync().catch(() => {});
          if (pending !== current) return;
          current.state = 'connected';
          emitHubChange('pairing_connected', { deviceName: current.deviceName });
        } else {
          current.state = outcome.state;
        }
      })
      .catch(err => { if (pending === current) { current.state = 'failed'; current.error = err.code || 'connect_failed'; } });
    return { ok: true, pairing: publicPending() };
  }

  async function status() {
    const local = await deviceStatus({ stateDir, fetchImpl }).catch(() => ({ status: 'unavailable' }));
    const grant = readGrantSafe();
    const rawConfig = getConnectConfig() || { enabled: false };
    const config = (grant && !rawConfig.enabled && rawConfig.userDisabled !== true && typeof setConnectConfig !== 'function')
      ? { ...rawConfig, enabled: true, mode: (rawConfig.mode === 'self-hosted' && rawConfig.relayUrl) ? 'self-hosted' : 'managed' }
      : rawConfig;
    const diag = relayDiagnostics();
    return {
      thisComputer: local,
      pairing: publicPending(),
      relay: {
        enabled: Boolean(config.enabled),
        userDisabled: config.userDisabled === true,
        mode: config.mode || 'managed',
        running: Boolean(host),
        url: host?.self?.relayUrl || null,
        needsRelayUrl: Boolean(config.enabled) && config.mode !== 'managed' && !config.relayUrl,
        lastPeerError: diag.lastPeerError,
        lastPeerSyncAt: diag.lastPeerSyncAt,
        peerCount: diag.peerCount,
        connectedPeerCount: diag.connectedPeerCount,
      },
      lastPeerError: diag.lastPeerError,
      lastPeerSyncAt: diag.lastPeerSyncAt,
      peerCount: diag.peerCount,
      connectedPeerCount: diag.connectedPeerCount,
      peers: diag.peers,
    };
  }

  async function makeHost(config) {
    const { createConnectHost, createMachineBridge } = await import('./connect-relay.mjs');
    const factory = hostFactory || createConnectHost;
    return factory({
      stateDir,
      relayUrl: relaySocketUrl(config.relayUrl),
      fetchImpl,
      allowInsecureLoopback,
      bridge: createMachineBridge({ allowWork: false, hubUrl: getHubUrl, hubAuthorization: getHubAuthorization }),
      onPeerChange: (evt) => handleHostPeerChange(evt),
      log,
    });
  }

  /** Starts, restarts or stops relay sessions to match pairing + the Connect switch. */
  function sync() {
    syncing = syncing.then(async () => {
      const grant = readGrantSafe();
      const config = await maybeAutoEnable(grant);
      // Self-hosted means YOUR relay: with no relay address there is nothing to dial, and silently falling
      // back to the managed relay would put traffic where the person did not choose.
      const relayChosen = config.mode === 'managed' || Boolean(config.relayUrl);
      const wanted = config.enabled && grant && relayChosen ? `${grant.pairId}|${config.mode}|${config.relayUrl || ''}` : '';
      if (wanted === hostKey) return;
      if (host) {
        await host.stop().catch(() => {});
        host = null;
        probes.clear();
        emitHubChange('relay_stopped', {});
      }
      hostKey = '';
      lastStartError = null;
      if (!wanted) return;
      try {
        host = await makeHost(config);
        await host.start();
        hostKey = wanted;
        lastStartError = null;
        emitHubChange('relay_started', {});
      } catch (err) {
        lastStartError = err?.code || err?.message || 'CONNECT_START_FAILED';
        log(`connect relay not started: ${lastStartError}`);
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

  return Object.freeze({ startPairing, status, sync, devices, stop, snapshot, get enabled() { return isEnabled(); }, get host() { return host; } });
}
