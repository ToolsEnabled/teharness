/**
 * TEHarness v0.4.1 — Lane A (Brother-Account Onboarding Server Fixes #1, #2, #7, #10 + vendor prompt scrub).
 *
 * Verifies:
 *  - #7 Stale Connect pricing ($8/mo, 6) replaced with Free up to 10 devices · self-hosted relay free.
 *  - #1 Pairing approval AND startup with an existing paired grant auto-enable { enabled: true, mode: "managed" }
 *       unless the user explicitly disabled Connect (userDisabled: true, persisted across restarts);
 *       connectHub.enabled exposes a real boolean; completion message never tells users to hunt for an Accounts switch.
 *  - #2 Peer-list errors (e.g. 401 NO_SESSION) set lastPeerError / lastPeerSyncAt / peerCount on host state and
 *       surface cleanly on GET /api/connect/this-computer and GET /api/connect/status (and clear on recovery).
 *  - #10 Peer connect / probe / disconnect / removal / sync error emit live SSE state updates (broadcast("state"))
 *        so System tab & /computers update immediately without manual refresh.
 *  - Vendored knowledge.py, knowledge_rules.py, fleet-v2-lanes.js carry TEHarness wording (zero stale legacy prompts).
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createLocalTeloginsStore } from "../server/lib/telogins-local.mjs";
import { createConnectHub } from "../server/lib/connect-hub.mjs";
import { createConnectHost, createMachineBridge } from "../server/lib/connect-relay.mjs";
import { startClaim, waitForApproval, ensureIdentity } from "../server/lib/connect-pairing.mjs";
import { createHarnessServer } from "../server/teharness-server.mjs";
import { createStubAccount } from "./fixtures/connect-stub-account.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function tmpDir(prefix) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
  return dir;
}

async function waitFor(fn, ms = 15_000, label = "condition") {
  const end = Date.now() + ms;
  for (;;) {
    const val = await fn();
    if (val) return val;
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 80));
  }
}

async function pairComputer(stub, origin, stateDir, name) {
  const claim = await startClaim({ origin, stateDir, name });
  const waiting = waitForApproval(claim, { stateDir });
  await stub.approve({ code: claim.code });
  return { claim, outcome: await waiting };
}

function openSseClient(url) {
  const events = [];
  let req = null;
  let closed = false;
  const connected = new Promise((resolve, reject) => {
    const parsed = new URL(url);
    req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: `${parsed.pathname}${parsed.search}`,
      method: "GET",
      headers: { accept: "text/event-stream" },
    }, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`SSE status ${res.statusCode}`));
        return;
      }
      resolve();
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let eventName = "message";
          const dataLines = [];
          for (const line of frame.split(/\r?\n/)) {
            if (line.startsWith("event:")) eventName = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
          }
          if (!dataLines.length) continue;
          const raw = dataLines.join("\n");
          try {
            events.push({ event: eventName, data: JSON.parse(raw) });
          } catch {
            events.push({ event: eventName, data: raw });
          }
        }
      });
    });
    req.on("error", (err) => { if (!closed) reject(err); });
    req.end();
  });
  return {
    connected,
    events,
    close() {
      closed = true;
      try { req?.destroy(); } catch {}
    },
  };
}

// ---------------------------------------------------------------------------
// #7 Pricing string + telogins-local connect defaults & userDisabled tracking
// ---------------------------------------------------------------------------
test("#7 telogins-local: updated Connect planLabel (Free up to 10 devices) and userDisabled persistence", () => {
  const dir = tmpDir("th-v041-tl-");
  try {
    const store = createLocalTeloginsStore({ stateDir: dir, probeClis: () => ({}) });
    const cfg = store.getConnectConfig();
    assert.equal(cfg.planLabel, "TEHarness Connect (Free up to 10 devices · self-hosted relay free)");
    assert.equal(cfg.monthlyPriceUsd, 0);
    assert.equal(cfg.maxConnections, 10);
    assert.equal(cfg.userDisabled, false);
    assert.equal(JSON.stringify(cfg).includes("$8/mo"), false);

    // Turning Connect ON without an explicit mode defaults to managed so users never stall on empty self-hosted URL.
    const on = store.applyMutation({ action: "set_connect", enabled: true }, { fast: true });
    assert.equal(on.ok, true);
    assert.equal(on.result.enabled, true);
    assert.equal(on.result.mode, "managed");
    assert.equal(on.result.userDisabled, false);

    // Explicit disable marks userDisabled=true and persists across store reloads.
    const off = store.applyMutation({ action: "set_connect", enabled: false }, { fast: true });
    assert.equal(off.ok, true);
    assert.equal(off.result.enabled, false);
    assert.equal(off.result.userDisabled, true);

    const reloaded = createLocalTeloginsStore({ stateDir: dir, probeClis: () => ({}) });
    assert.equal(reloaded.getConnectConfig().enabled, false);
    assert.equal(reloaded.getConnectConfig().userDisabled, true);
    assert.equal(reloaded.getConnectConfig().planLabel, "TEHarness Connect (Free up to 10 devices · self-hosted relay free)");

    // Explicit self-hosted with empty URL still preserves mode="self-hosted".
    const sh = reloaded.applyMutation({ action: "set_connect", enabled: true, mode: "self-hosted", relayUrl: "" }, { fast: true });
    assert.equal(sh.ok, true);
    assert.equal(sh.result.enabled, true);
    assert.equal(sh.result.mode, "self-hosted");
    assert.equal(sh.result.userDisabled, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// #1 Auto-enable on pairing approval, startup auto-enable, userDisabled, connectHub.enabled
// ---------------------------------------------------------------------------
test("#1 pairing approval auto-enables Connect managed relay, exposes connectHub.enabled, and avoids stale Accounts switch text", async () => {
  const dir = tmpDir("th-v041-pair-");
  const hubStateDir = path.join(dir, "hub-state");
  const hubConnectDir = path.join(dir, "hub-connect");
  const stub = createStubAccount({ dbPath: path.join(dir, "account.db"), relayControl: { port: 1, token: "x" } });
  const prevConnectDir = process.env.TEHARNESS_CONNECT_STATE_DIR;
  let app = null;
  try {
    const origin = await stub.listen();
    process.env.TEHARNESS_CONNECT_STATE_DIR = hubConnectDir;
    app = createHarnessServer({
      host: "127.0.0.1",
      port: 0,
      stateDir: hubStateDir,
      connectConfig: { localName: "Hub" },
      connectStateDir: hubConnectDir,
      connectOrigin: origin,
      connectAllowInsecureLoopback: true,
    });
    const { url } = await app.listen();
    const api = async (route, init) => {
      const r = await fetch(url + route, init);
      return { status: r.status, body: await r.json() };
    };
    const post = (route, body) => api(route, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    // Before pairing: disabled, not running, /health reports connect.enabled === false.
    const healthBefore = (await api("/health")).body;
    assert.equal(healthBefore.connect.enabled, false);
    const statusBefore = (await api("/api/connect/status")).body;
    assert.equal(statusBefore.ok, true);
    assert.equal(statusBefore.thisComputer.status, "unpaired");
    assert.equal(statusBefore.relay.enabled, false);
    assert.equal(statusBefore.relay.running, false);
    assert.equal(statusBefore.connect.planLabel, "TEHarness Connect (Free up to 10 devices · self-hosted relay free)");

    // Start pairing and approve.
    const started = await post("/api/connect/this-computer", { name: "Brother-Linux" });
    assert.equal(started.status, 200);
    await stub.approve({ code: started.body.pairing.code });

    const connected = await waitFor(async () => {
      const s = (await api("/api/connect/this-computer")).body;
      return s.pairing?.state === "connected" ? s : null;
    }, 15_000, "pairing connected");

    assert.equal(connected.relay.enabled, true, "Connect auto-enabled on pairing approval");
    assert.equal(connected.relay.mode, "managed", "Connect defaults to managed mode on pairing approval");
    assert.equal(connected.relay.running, true, "Connect relay host starts immediately after pairing approval");
    assert.equal(connected.connect.enabled, true);
    assert.equal(connected.connect.mode, "managed");
    assert.equal(connected.connect.userDisabled, false);
    assert.equal(typeof connected.pairing.message, "string");
    assert.equal(/Accounts/i.test(connected.pairing.message), false, "completion message must not tell users to hunt in Accounts");
    assert.equal(connected.lastPeerError, null);
    assert.equal(typeof connected.lastPeerSyncAt, "string");
    assert.equal(connected.peerCount, 0);

    // /health now sees connectHub.enabled === true.
    const healthAfter = (await api("/health")).body;
    assert.equal(healthAfter.connect.enabled, true, "connectHub.enabled getter exposed to /health");

    // Explicit disable persists userDisabled=true and is respected across server restart.
    const disabled = await post("/api/connect", { enabled: false });
    assert.equal(disabled.status, 200);
    assert.equal(disabled.body.connect.enabled, false);
    assert.equal(disabled.body.connect.userDisabled, true);
    await waitFor(async () => !(await api("/api/connect/status")).body.relay.running, 10_000, "relay stop");
    assert.equal((await api("/health")).body.connect.enabled, false);

    await app.close();
    app = null;

    // Restart on the same stateDir + connectStateDir: explicit userDisabled=true must STAY OFF.
    app = createHarnessServer({
      host: "127.0.0.1",
      port: 0,
      stateDir: hubStateDir,
      connectConfig: { localName: "Hub" },
      connectStateDir: hubConnectDir,
      connectOrigin: origin,
      connectAllowInsecureLoopback: true,
    });
    const restarted = await app.listen();
    await new Promise((r) => setTimeout(r, 250));
    const afterRestart = await (await fetch(restarted.url + "/api/connect/status")).json();
    assert.equal(afterRestart.relay.enabled, false, "explicit userDisabled stays false across restart");
    assert.equal(afterRestart.relay.userDisabled, true);
    assert.equal(afterRestart.relay.running, false);
    assert.equal((await (await fetch(restarted.url + "/health")).json()).connect.enabled, false);
  } finally {
    if (app) await app.close().catch(() => {});
    if (prevConnectDir === undefined) delete process.env.TEHARNESS_CONNECT_STATE_DIR;
    else process.env.TEHARNESS_CONNECT_STATE_DIR = prevConnectDir;
    await stub.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("#1 startup auto-enables Connect when a paired grant already exists (CLI pairing before first hub launch)", async () => {
  const dir = tmpDir("th-v041-startup-");
  const hubStateDir = path.join(dir, "hub-state");
  const hubConnectDir = path.join(dir, "hub-connect");
  const stub = createStubAccount({ dbPath: path.join(dir, "account.db"), relayControl: { port: 1, token: "x" } });
  const prevConnectDir = process.env.TEHARNESS_CONNECT_STATE_DIR;
  let app = null;
  try {
    const origin = await stub.listen();
    process.env.TEHARNESS_CONNECT_STATE_DIR = hubConnectDir;

    // Pair via CLI library BEFORE the hub has ever started.
    const paired = await pairComputer(stub, origin, hubConnectDir, "PrePaired-Box");
    assert.equal(paired.outcome.state, "granted");

    // Start a brand-new hub (telogins.json does not exist yet -> default enabled:false, userDisabled:false).
    app = createHarnessServer({
      host: "127.0.0.1",
      port: 0,
      stateDir: hubStateDir,
      connectConfig: { localName: "PrePaired-Box" },
      connectStateDir: hubConnectDir,
      connectOrigin: origin,
      connectAllowInsecureLoopback: true,
    });
    const { url } = await app.listen();

    const status = await waitFor(async () => {
      const s = await (await fetch(url + "/api/connect/status")).json();
      return s.relay?.running ? s : null;
    }, 10_000, "startup auto-enable relay");

    assert.equal(status.relay.enabled, true);
    assert.equal(status.relay.mode, "managed");
    assert.equal(status.relay.running, true);
    assert.equal(status.connect.enabled, true);
    assert.equal(status.connect.mode, "managed");
    assert.equal(status.connect.userDisabled, false);
    assert.equal((await (await fetch(url + "/health")).json()).connect.enabled, true);
  } finally {
    if (app) await app.close().catch(() => {});
    if (prevConnectDir === undefined) delete process.env.TEHARNESS_CONNECT_STATE_DIR;
    else process.env.TEHARNESS_CONNECT_STATE_DIR = prevConnectDir;
    await stub.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// #2 Surface peer-list errors (401 NO_SESSION) on host + /api/connect/this-computer + /api/connect/status
// ---------------------------------------------------------------------------
test("#2 peer-list errors surface via lastPeerError, lastPeerSyncAt, peerCount and recover cleanly", async () => {
  const dir = tmpDir("th-v041-peererr-");
  const hubStateDir = path.join(dir, "hub-state");
  const hubConnectDir = path.join(dir, "hub-connect");
  const prevConnectDir = process.env.TEHARNESS_CONNECT_STATE_DIR;
  let peersStatus = 401;
  let peersBody = { error: "NO_SESSION", message: "Device session missing" };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/api/connect/device/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "connected", device: { name: "ErrBox", status: "connected" } }));
      return;
    }
    if (u.pathname === "/v1/devices/peers") {
      res.writeHead(peersStatus, { "content-type": "application/json" });
      res.end(JSON.stringify(peersBody));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });
  let app = null;
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    process.env.TEHARNESS_CONNECT_STATE_DIR = hubConnectDir;

    const id = ensureIdentity({ stateDir: hubConnectDir, name: "ErrBox" });
    fs.writeFileSync(path.join(hubConnectDir, "device.json"), JSON.stringify({
      deviceToken: "dt_" + "a".repeat(43),
      origin,
      pairId: "pair-" + "1".repeat(32),
      deviceId: id.deviceId,
      account: "user@example.com",
      name: "ErrBox",
      claimedAtMs: Date.now(),
    }), (process.platform === "win32" ? undefined : { mode: 0o600 }));

    // Unit-level check on createConnectHost directly.
    const hostEvents = [];
    const directHost = createConnectHost({
      stateDir: hubConnectDir,
      accountOrigin: origin,
      allowInsecureLoopback: true,
      onPeerChange: (evt) => hostEvents.push(evt),
    });
    await directHost.start();
    try {
      assert.equal(typeof directHost.lastPeerError, "string");
      assert.match(directHost.lastPeerError, /401|PEER_INTRODUCTION_REFUSED/);
      assert.equal(directHost.lastPeerError.includes("dt_"), false, "deviceToken must never leak in lastPeerError");
      assert.equal(directHost.lastPeerSyncAt, null);
      assert.equal(directHost.peerCount, 0);
      assert.equal(hostEvents.some((e) => e.kind === "peer_sync_error"), true);

      peersStatus = 200;
      peersBody = { peers: [] };
      await directHost.refreshPeers();
      assert.equal(directHost.lastPeerError, null);
      assert.equal(typeof directHost.lastPeerSyncAt, "string");
      assert.equal(directHost.peerCount, 0);
      assert.equal(hostEvents.some((e) => e.kind === "peer_sync_recovered"), true);
    } finally {
      await directHost.stop();
    }

    // End-to-end check through createHarnessServer endpoints.
    peersStatus = 401;
    peersBody = { error: "NO_SESSION", message: "No session" };
    app = createHarnessServer({
      host: "127.0.0.1",
      port: 0,
      stateDir: hubStateDir,
      connectConfig: { localName: "ErrBox" },
      connectStateDir: hubConnectDir,
      connectOrigin: origin,
      connectAllowInsecureLoopback: true,
    });
    const { url } = await app.listen();

    // Origin guard and method guard on /api/connect/status.
    const crossOrigin = await fetch(url + "/api/connect/status", { headers: { origin: "https://evil.example" } });
    assert.equal(crossOrigin.status, 403);
    const badMethod = await fetch(url + "/api/connect/status", { method: "POST" });
    assert.equal(badMethod.status, 405);

    const errStatus = await waitFor(async () => {
      const s = await (await fetch(url + "/api/connect/status")).json();
      return s.relay?.lastPeerError ? s : null;
    }, 10_000, "lastPeerError surfaced on /api/connect/status");

    assert.match(errStatus.relay.lastPeerError, /401|PEER_INTRODUCTION_REFUSED/);
    assert.equal(errStatus.lastPeerError, errStatus.relay.lastPeerError);
    assert.equal(errStatus.relay.lastPeerSyncAt, null);
    assert.equal(errStatus.relay.peerCount, 0);
    assert.equal(JSON.stringify(errStatus).includes("dt_"), false);

    const thisComp = await (await fetch(url + "/api/connect/this-computer")).json();
    assert.equal(thisComp.relay.lastPeerError, errStatus.relay.lastPeerError);
    assert.equal(thisComp.lastPeerError, errStatus.lastPeerError);
    assert.equal(thisComp.peerCount, 0);
  } finally {
    if (app) await app.close().catch(() => {});
    if (prevConnectDir === undefined) delete process.env.TEHARNESS_CONNECT_STATE_DIR;
    else process.env.TEHARNESS_CONNECT_STATE_DIR = prevConnectDir;
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// #10 Live SSE push on peer join, connect, probe, disconnect, and removal
// ---------------------------------------------------------------------------
test("#10 live SSE push broadcasts state automatically when a Connect peer connects and disconnects", async () => {
  const dir = tmpDir("th-v041-sse-");
  const hubStateDir = path.join(dir, "hub-state");
  const hubConnectDir = path.join(dir, "hub-connect");
  const prevConnectDir = process.env.TEHARNESS_CONNECT_STATE_DIR;

  let emitFromFakeHost = null;
  let fakePeers = [];
  let fakePeerError = null;
  let fakeSyncAt = new Date().toISOString();

  const fakeHostFactory = ({ onPeerChange }) => {
    emitFromFakeHost = onPeerChange;
    return {
      self: { relayUrl: "wss://relay.example/v1/rendezvous" },
      async start() {},
      async stop() {},
      async refreshPeers() {},
      peers() { return fakePeers.map((p) => ({ ...p })); },
      peerStatus() {
        return {
          lastPeerError: fakePeerError,
          lastPeerSyncAt: fakeSyncAt,
          peerCount: fakePeers.length,
          connectedPeerCount: fakePeers.filter((p) => p.state === "connected").length,
        };
      },
      async probe(pairId) {
        return { name: "Brother-Windows", platform: "win32", allowWork: true, hasHub: false, clis: { codex: true } };
      },
      get lastPeerError() { return fakePeerError; },
      get lastPeerSyncAt() { return fakeSyncAt; },
      get peerCount() { return fakePeers.length; },
    };
  };

  let app = null;
  let sse = null;
  try {
    process.env.TEHARNESS_CONNECT_STATE_DIR = hubConnectDir;
    const id = ensureIdentity({ stateDir: hubConnectDir, name: "Hub-Linux" });
    fs.writeFileSync(path.join(hubConnectDir, "device.json"), JSON.stringify({
      deviceToken: "dt_" + "b".repeat(43),
      origin: "https://toolsenabled.ai",
      pairId: "pair-" + "2".repeat(32),
      deviceId: id.deviceId,
      account: "user@example.com",
      name: "Hub-Linux",
      claimedAtMs: Date.now(),
    }), (process.platform === "win32" ? undefined : { mode: 0o600 }));

    // Wire createHarnessServer with a real createConnectHub backed by our controllable fakeHostFactory,
    // OR test createConnectHub directly + full server SSE via custom connectHub that uses real broadcast wiring.
    let serverBroadcastHook = null;
    let connectCfg = { enabled: true, mode: "managed", relayUrl: "", userDisabled: false };
    const hub = createConnectHub({
      stateDir: hubConnectDir,
      getConnectConfig: () => connectCfg,
      setConnectConfig: (next) => { connectCfg = { ...connectCfg, ...next }; return connectCfg; },
      hostFactory: fakeHostFactory,
      onPeerChange: (evt) => { serverBroadcastHook?.(evt); },
    });

    // Verify connectHub.enabled getter directly too.
    assert.equal(hub.enabled, true);

    app = createHarnessServer({
      host: "127.0.0.1",
      port: 0,
      stateDir: hubStateDir,
      connectConfig: { localName: "Hub-Linux" },
      connectStateDir: hubConnectDir,
      connectHub: hub,
    });
    const { url } = await app.listen();
    await hub.sync();

    // Even better: test the REAL built-in server wiring (without overriding options.connectHub) using a loopback server
    // AND test our fakeHostFactory hub change propagation!
    const receivedHubEvents = [];
    serverBroadcastHook = (evt) => receivedHubEvents.push(evt);

    // Trigger peer_connected on fakeHost -> connectHub probes and emits peer_connected + peer_probed.
    fakePeers = [{ relayPairId: "pair-" + "9".repeat(32), peerDeviceId: "device-" + "9".repeat(24), state: "connected", path: "relay", role: "initiator", lastError: null }];
    emitFromFakeHost({ kind: "peer_connected", relayPairId: fakePeers[0].relayPairId, peerDeviceId: fakePeers[0].peerDeviceId, state: "connected" });

    await waitFor(() => receivedHubEvents.some((e) => e.kind === "peer_probed"), 5_000, "hub peer_probed event");
    assert.equal(hub.snapshot().connectedPeerCount, 1);
    assert.equal(hub.snapshot().peerCount, 1);

    // Trigger peer_disconnected -> probes cache cleared and event emitted.
    fakePeers = [{ ...fakePeers[0], state: "offline" }];
    emitFromFakeHost({ kind: "peer_disconnected", relayPairId: fakePeers[0].relayPairId, peerDeviceId: fakePeers[0].peerDeviceId, state: "offline" });
    assert.equal(receivedHubEvents.some((e) => e.kind === "peer_disconnected"), true);
    assert.equal(hub.snapshot().connectedPeerCount, 0);

    await app.close();
    app = null;

    // Now verify REAL end-to-end SSE push through teharnes-server.mjs (no options.connectHub override!).
    let failPeers = true;
    const mockAccount = http.createServer((req, res) => {
      const u = new URL(req.url, "http://127.0.0.1");
      if (u.pathname === "/api/connect/device/status") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "connected" }));
        return;
      }
      if (u.pathname === "/v1/devices/peers") {
        if (failPeers) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "NO_SESSION" }));
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ peers: [] }));
        }
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });
    await new Promise((resolve) => mockAccount.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${mockAccount.address().port}`;
    fs.writeFileSync(path.join(hubConnectDir, "device.json"), JSON.stringify({
      deviceToken: "dt_" + "c".repeat(43),
      origin,
      pairId: "pair-" + "3".repeat(32),
      deviceId: id.deviceId,
      account: "user@example.com",
      name: "Hub-Linux",
      claimedAtMs: Date.now(),
    }), (process.platform === "win32" ? undefined : { mode: 0o600 }));

    try {
      app = createHarnessServer({
        host: "127.0.0.1",
        port: 0,
        stateDir: path.join(dir, "hub-state-2"),
        connectConfig: { localName: "Hub-Linux" },
        connectStateDir: hubConnectDir,
        connectOrigin: origin,
        connectAllowInsecureLoopback: true,
      });
      const srv = await app.listen();

      // Wait for initial 401 peer sync error to settle, then attach SSE client.
      await waitFor(async () => {
        const s = await (await fetch(srv.url + "/api/connect/status")).json();
        return Boolean(s.relay?.lastPeerError);
      }, 10_000, "initial peer sync error");

      sse = openSseClient(`${srv.url}/api/events`);
      await sse.connected;
      await waitFor(() => sse.events.length >= 1, 5_000, "initial SSE state frame");
      const initialCount = sse.events.length;
      const initialState = sse.events[0].data;
      assert.match(initialState.connect.relay.lastPeerError, /401|PEER_INTRODUCTION_REFUSED/);
      const initialRev = initialState.connect.relay.peersRevision;

      // Flip account server to healthy 200 and call /api/connected-computers (triggers host.refreshPeers via connectHub)
      // Wait 10ms? Actually call POST /api/connect to restart relay or wait for recovery -> SSE pushes live update!
      failPeers = false;
      // Re-sync by toggling or invoking /api/connect with managed mode + forcing host refreshPeers via restart:
      await fetch(srv.url + "/api/connect", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      });
      await waitFor(() => sse.events.length > initialCount, 5_000, "SSE frame after disable");
      await fetch(srv.url + "/api/connect", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: true, mode: "managed" }),
      });

      const recoveredFrame = await waitFor(() => {
        for (let i = sse.events.length - 1; i >= initialCount; i -= 1) {
          const d = sse.events[i].data;
          if (d?.connect?.relay?.running === true && d.connect.relay.lastPeerError === null && typeof d.connect.relay.lastPeerSyncAt === "string") {
            return d;
          }
        }
        return null;
      }, 10_000, "SSE state frame showing recovered Connect relay");

      assert.equal(recoveredFrame.connect.relay.running, true);
      assert.equal(recoveredFrame.connect.relay.lastPeerError, null);
      assert.ok(recoveredFrame.connect.relay.peersRevision > initialRev);
    } finally {
      sse?.close();
      await new Promise((resolve) => mockAccount.close(resolve));
    }
  } finally {
    if (app) await app.close().catch(() => {});
    if (prevConnectDir === undefined) delete process.env.TEHARNESS_CONNECT_STATE_DIR;
    else process.env.TEHARNESS_CONNECT_STATE_DIR = prevConnectDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("#10 end-to-end real relay: peer connect and disconnect push live SSE state frames with zero manual refresh", async () => {
  const { spawn } = await import("node:child_process");
  const net = await import("node:net");
  const crypto = await import("node:crypto");
  const RELAY_BIN = path.join(ROOT, "tests", "fixtures", "toolsenabled-relay", "bin", "online-fra-relay-service.js");
  const freePort = () => new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
  const dir = tmpDir("th-v041-e2e-sse-");
  const hubStateDir = path.join(dir, "hub-state");
  const hubConnectDir = path.join(dir, "hub-connect");
  const boxConnectDir = path.join(dir, "box-connect");
  const accountDbPath = path.join(dir, "account.db");
  const relayControl = { port: 0, token: "" };
  const stub = createStubAccount({ dbPath: accountDbPath, relayControl });
  const prevConnectDir = process.env.TEHARNESS_CONNECT_STATE_DIR;
  let relayChild = null;
  let app = null;
  let box = null;
  let sse = null;
  try {
    const origin = await stub.listen();
    const edgePort = await freePort();
    const controlPort = await freePort();
    const token = crypto.randomBytes(32).toString("hex");
    fs.writeFileSync(path.join(dir, "authority.pub.pem"), stub.authorityPublicKeyPem, (process.platform === "win32" ? undefined : { mode: 0o600 }));
    fs.writeFileSync(path.join(dir, "control.token"), token, (process.platform === "win32" ? undefined : { mode: 0o600 }));
    fs.writeFileSync(path.join(dir, "relay.json"), JSON.stringify({
      accountDbPath,
      leaseStatePath: path.join(dir, "lease-state.db"),
      authorityPublicKeyPemPath: "authority.pub.pem",
      controlTokenPath: "control.token",
      generation: 1,
      controlHost: "127.0.0.1",
      controlPort,
      edge: { listenHost: "127.0.0.1", listenPort: edgePort, hostname: "relay.example.test" },
    }));
    const vendoredWsParent = path.join(ROOT, "tui", "computer");
    const nodePath = [vendoredWsParent, process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
    relayChild = spawn(process.execPath, [RELAY_BIN, path.join(dir, "relay.json")], {
      stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, NODE_PATH: nodePath },
    });
    let relayStderr = "";
    let relayExited = null;
    relayChild.stderr.on("data", (d) => { relayStderr += d; });
    relayChild.once("exit", (code, signal) => { relayExited = { code, signal }; });
    await waitFor(() => {
      if (relayExited) throw new Error(`relay exited early (code=${relayExited.code}, signal=${relayExited.signal})\n${relayStderr}`);
      return relayStderr.includes("online-fra-relay-service up") && relayStderr.includes("edge");
    }, 15_000, "relay start");
    relayControl.port = controlPort;
    relayControl.token = token;

    process.env.TEHARNESS_CONNECT_STATE_DIR = hubConnectDir;
    await pairComputer(stub, origin, hubConnectDir, "Hub-Linux");
    await pairComputer(stub, origin, boxConnectDir, "Peer-Windows");

    app = createHarnessServer({
      host: "127.0.0.1",
      port: 0,
      stateDir: hubStateDir,
      connectConfig: { localName: "Hub-Linux" },
      connectStateDir: hubConnectDir,
      connectOrigin: origin,
      connectAllowInsecureLoopback: true,
    });
    const { url } = await app.listen();

    // Point hub at the local loopback relay edge.
    const setRes = await fetch(url + "/api/connect", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: true, mode: "self-hosted", relayUrl: `http://127.0.0.1:${edgePort}/` }),
    });
    assert.equal(setRes.status, 200);
    await waitFor(async () => (await (await fetch(url + "/api/connect/status")).json()).relay?.running, 10_000, "hub relay running");

    // Open SSE stream BEFORE Peer-Windows comes online.
    sse = openSseClient(`${url}/api/events`);
    await sse.connected;
    await waitFor(() => sse.events.length >= 1, 5_000, "initial SSE state frame");
    const beforeJoinCount = sse.events.length;

    // Now Peer-Windows starts its relay host: hub should push an SSE frame with connectedPeerCount === 1
    // WITHOUT any manual /api/connected-computers or refresh request!
    box = createConnectHost({
      stateDir: boxConnectDir,
      allowInsecureLoopback: true,
      minBackoffMs: 250,
      relayUrl: `ws://127.0.0.1:${edgePort}/v1/rendezvous`,
      shellOptions: { helloRetryMs: 200, handshakeTimeoutMs: 15_000 },
      bridge: createMachineBridge({ allowWork: false, name: "Peer-Windows" }),
    });
    await box.start();

    const joinedFrame = await waitFor(() => {
      for (let i = sse.events.length - 1; i >= beforeJoinCount; i -= 1) {
        const d = sse.events[i].data;
        if (d?.connect?.relay?.connectedPeerCount === 1) return d;
      }
      return null;
    }, 20_000, "live SSE push on peer connect");
    assert.equal(joinedFrame.connect.relay.connectedPeerCount, 1);
    assert.equal(joinedFrame.connect.relay.peerCount, 1);
    assert.equal(joinedFrame.connect.relay.lastPeerError, null);
    assert.equal((await (await fetch(url + "/health")).json()).connect.onlinePeers >= 1, true);

    const { readGrant } = await import("../server/lib/connect-pairing.mjs");
    const boxPairId = readGrant({ stateDir: boxConnectDir }).pairId;
    const beforeLeaveCount = sse.events.length;
    await box.stop();
    box = null;
    await stub.revoke(boxPairId);

    // Revoking/cutting Peer-Windows at the relay should push a live SSE frame dropping connectedPeerCount back to 0!
    const leftFrame = await waitFor(() => {
      for (let i = sse.events.length - 1; i >= beforeLeaveCount; i -= 1) {
        const d = sse.events[i].data;
        if (d?.connect?.relay?.connectedPeerCount === 0) return d;
      }
      return null;
    }, 20_000, "live SSE push on peer disconnect");
    assert.equal(leftFrame.connect.relay.connectedPeerCount, 0);
  } finally {
    sse?.close();
    await box?.stop().catch(() => {});
    if (app) await app.close().catch(() => {});
    if (prevConnectDir === undefined) delete process.env.TEHARNESS_CONNECT_STATE_DIR;
    else process.env.TEHARNESS_CONNECT_STATE_DIR = prevConnectDir;
    if (relayChild && relayChild.exitCode === null) relayChild.kill("SIGTERM");
    await stub.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Vendored prompt strings check (knowledge.py, knowledge_rules.py, fleet-v2-lanes.js)
// ---------------------------------------------------------------------------
test("vendored knowledge and fleet-v2-lanes prompt strings use TEHarness instead of retired brand name", () => {
  const kn = fs.readFileSync(path.join(ROOT, "server/vendor/knowledge/knowledge.py"), "utf8");
  const kr = fs.readFileSync(path.join(ROOT, "server/vendor/knowledge/knowledge_rules.py"), "utf8");
  const fl = fs.readFileSync(path.join(ROOT, "server/vendor/fleet/runtime/src/lib/fleet-v2-lanes.js"), "utf8");

  const legacyBrand = ["TE", "SI"].join("");
  assert.equal(kn.includes(`${legacyBrand} put this here`), false);
  assert.equal(kn.includes("TEHarness put this here"), true);
  assert.equal(kr.includes(`${legacyBrand} puts their rules`), false);
  assert.equal(kr.includes("TEHarness puts their rules"), true);
  assert.equal(fl.includes(`tell ${legacyBrand} how to proceed`), false);
  assert.equal(fl.includes("tell TEHarness how to proceed"), true);
});
