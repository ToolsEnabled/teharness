import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { evaluateCdp, readHardwareFidoRelay } from '../server/vendor/connectors/tevault/src/browser-chrome.js';
import { waitForPasskeySession } from '../server/vendor/connectors/tevault/src/passkey-waiter.js';
import { createPasskeySharingManager, passkeyRelayStatusPath } from '../server/lib/passkey-sharing.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BROWSER_CHROME_PATH = path.resolve(__dirname, '../server/vendor/connectors/tevault/src/browser-chrome.js');

async function waitFor(predicate, timeoutMs = 2000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return predicate();
}

test('evaluateCdp sets userGesture: true only when requested and all 4 CDP adapters wire it on interactive actions', async () => {
  const calls = [];
  const fakeCdp = {
    async send(method, params) {
      calls.push({ method, params });
      return { result: { value: 'clicked' } };
    },
  };

  const readOnlyVal = await evaluateCdp(fakeCdp, '() => "ok"', []);
  assert.equal(readOnlyVal, 'clicked');
  assert.equal(calls[0].method, 'Runtime.evaluate');
  assert.equal('userGesture' in calls[0].params, false, 'read-only evaluateCdp omits userGesture');

  const interactiveVal = await evaluateCdp(fakeCdp, '() => "click"', [], { userGesture: true });
  assert.equal(interactiveVal, 'clicked');
  assert.equal(calls[1].method, 'Runtime.evaluate');
  assert.equal(calls[1].params.userGesture, true, 'interactive evaluateCdp sends userGesture: true');

  const src = fs.readFileSync(BROWSER_CHROME_PATH, 'utf8');
  for (const [label, scriptToken] of [
    ['followSignInEntry', 'CLICK_SIGN_IN_ENTRY_SCRIPT'],
    ['fillCard', 'CARD_FILL_SCRIPT'],
    ['fill', 'FILL_SCRIPT'],
    ['triggerPasskey', 'CLICK_PASSKEY_SCRIPT'],
    ['chooseAuthMethod', 'CLICK_ALT_AUTH_SCRIPT'],
    ['confirmStaySignedIn', 'CLICK_STAY_SIGNED_IN_SCRIPT'],
    ['confirmConsent', 'CLICK_CONSENT_SCRIPT'],
  ]) {
    const matches = src.match(new RegExp(`\\b${scriptToken}[^\\n]*\\{\\s*userGesture:\\s*true\\s*\\}`, 'g')) || [];
    assert.equal(matches.length, 4, `${label} (${scriptToken}) must pass { userGesture: true } in all 4 CDP adapters`);
  }
  const factsWithGesture = src.match(/FACTS_SCRIPT[^\n]*userGesture/g) || [];
  assert.equal(factsWithGesture.length, 0, 'FACTS_SCRIPT read-only polling must not set userGesture');
});

test('readHardwareFidoRelay reads live external relay status and fails closed on disconnect, missing file, symlink, or path traversal', () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'th-pk-ext-'));
  const tmpRun = path.join(tmpBase, 'runtime');
  fs.mkdirSync(tmpRun, { recursive: true, mode: 0o700 });
  try {
    const thPath = path.join(tmpRun, 'teharness-passkey-relay.json');
    const extPath = path.join(tmpRun, 'host-key-relay.json');

    // 1. Live external relay connected + operation_pending + completed_operations forwarded
    fs.writeFileSync(thPath, JSON.stringify({
      enabled: true,
      disabledByUser: false,
      connected: true,
      mode: 'external',
      device: 'host-key-relay',
      operation_pending: false,
      completed_operations: 0,
    }), { mode: 0o600 });
    fs.writeFileSync(extPath, JSON.stringify({
      connected: true,
      operation_pending: true,
      completed_operations: 19,
    }), { mode: 0o600 });

    const live = readHardwareFidoRelay({ XDG_RUNTIME_DIR: tmpRun });
    assert.equal(live.connected, true);
    assert.equal(live.device, 'host-key-relay');
    assert.equal(live.operationPending, true);
    assert.equal(live.completedOperations, 19);
    assert.equal(live.source, 'teharness_passkey_relay');

    // 2. External relay disconnects while teharnes-passkey-relay.json is still stale connected: true
    fs.writeFileSync(extPath, JSON.stringify({
      connected: false,
      operation_pending: false,
      completed_operations: 19,
    }), { mode: 0o600 });

    const disc = readHardwareFidoRelay({ XDG_RUNTIME_DIR: tmpRun });
    assert.equal(disc.connected, false);
    assert.equal(disc.device, null);
    assert.equal(disc.operationPending, false);
    assert.equal(disc.completedOperations, 19);

    // 3. External relay file deleted -> fail closed (never trust stale teharnes-passkey-relay.json)
    fs.unlinkSync(extPath);
    const missing = readHardwareFidoRelay({ XDG_RUNTIME_DIR: tmpRun });
    assert.equal(missing.connected, false);
    assert.equal(missing.device, null);

    // 4. Symlink external relay file -> rejected fail closed
    const outsideTarget = path.join(tmpBase, 'outside-relay.json');
    fs.writeFileSync(outsideTarget, JSON.stringify({ connected: true, operation_pending: true, completed_operations: 99 }), { mode: 0o600 });
    fs.symlinkSync(outsideTarget, extPath);
    const sym = readHardwareFidoRelay({ XDG_RUNTIME_DIR: tmpRun });
    assert.equal(sym.connected, false);
    assert.equal(sym.device, null);
    fs.unlinkSync(extPath);

    // 5. Path traversal device names in mode: 'external' -> fail closed
    for (const badDevice of ['../outside-relay', 'sub/relay', 'host..relay', '.hidden-relay', 'teharness-passkey-relay', '']) {
      fs.writeFileSync(thPath, JSON.stringify({
        enabled: true,
        disabledByUser: false,
        connected: true,
        mode: 'external',
        device: badDevice,
      }), { mode: 0o600 });
      const res = readHardwareFidoRelay({ XDG_RUNTIME_DIR: tmpRun });
      assert.equal(res.connected, false, `unsafe device ${JSON.stringify(badDevice)} must fail closed`);
      assert.equal(res.device, null);
      assert.equal(res.completedOperations, 0);
    }

    // 6. Explicit user disable still overrides active external relay
    fs.writeFileSync(extPath, JSON.stringify({ connected: true, operation_pending: false, completed_operations: 5 }), { mode: 0o600 });
    fs.writeFileSync(thPath, JSON.stringify({
      enabled: false,
      disabledByUser: true,
      connected: false,
      mode: 'disabled',
      device: null,
    }), { mode: 0o600 });
    const off = readHardwareFidoRelay({ XDG_RUNTIME_DIR: tmpRun });
    assert.equal(off.connected, false);
    assert.equal(off.source, 'teharness_disabled');
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('passkey-sharing mirrors external operation_pending/completed_operations and writes connected: false immediately on disconnect', async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'th-pk-sync-state-'));
  const tmpRun = fs.mkdtempSync(path.join(os.tmpdir(), 'th-pk-sync-run-'));
  const extPath = path.join(tmpRun, 'external-key-relay.json');
  const env = { ...process.env, XDG_RUNTIME_DIR: tmpRun };
  const statusPath = passkeyRelayStatusPath(env);
  let spawnCalls = 0;

  try {
    fs.writeFileSync(path.join(tmpState, 'passkey-sharing.json'), JSON.stringify({
      version: 1,
      enabled: true,
      scopeMode: 'computers',
      sourceComputerId: 'auto',
      targetComputerIds: ['local'],
      targetWorkspaceIds: [],
    }), { mode: 0o600 });

    fs.writeFileSync(extPath, JSON.stringify({
      connected: true,
      operation_pending: true,
      completed_operations: 11,
    }), { mode: 0o600 });

    const mgr = createPasskeySharingManager({
      stateDir: tmpState,
      accessPath: (p) => p,
      getComputers: () => [{ id: 'local', name: 'This computer', local: true }],
      getWorkspaces: () => [{ id: 'ws-main', name: 'Main', computerId: 'local' }],
      getDefaultWorkspaceId: () => 'ws-main',
      allowExternalRelay: true,
      externalRelayPollMs: 60,
      spawnImpl: () => {
        spawnCalls += 1;
        throw new Error('unexpected managed spawn while external relay is active/reconnecting');
      },
      env,
    });

    const readStatus = () => {
      try {
        return JSON.parse(fs.readFileSync(statusPath, 'utf8'));
      } catch {
        return null;
      }
    };

    try {
      mgr.start();

      // 1. Initial external state mirrored including operation_pending & completed_operations
      const s1 = await waitFor(() => {
        const s = readStatus();
        return s && s.connected === true && s.mode === 'external' ? s : null;
      });
      assert.ok(s1, 'teharness-passkey-relay.json written in external mode');
      assert.equal(s1.device, 'external-key-relay');
      assert.equal(s1.operation_pending, true);
      assert.equal(s1.completed_operations, 11);

      // 2. Updates to operation_pending / completed_operations mirror cleanly
      fs.writeFileSync(extPath, JSON.stringify({
        connected: true,
        operation_pending: false,
        completed_operations: 12,
      }), { mode: 0o600 });
      const s2 = await waitFor(() => {
        const s = readStatus();
        return s && s.operation_pending === false && s.completed_operations === 12 ? s : null;
      });
      assert.ok(s2, 'updated operation_pending and completed_operations mirrored');
      assert.equal(s2.connected, true);

      // 3. External relay disconnects -> connected: false written immediately without spawning competing child
      fs.writeFileSync(extPath, JSON.stringify({
        connected: false,
        operation_pending: false,
        completed_operations: 12,
      }), { mode: 0o600 });
      const s3 = await waitFor(() => {
        const s = readStatus();
        return s && s.connected === false && s.mode === 'idle' ? s : null;
      });
      assert.ok(s3, 'teharness-passkey-relay.json immediately updated to connected: false on external disconnect');
      assert.equal(s3.operation_pending, false);
      assert.equal(s3.completed_operations, 0);
      assert.equal(spawnCalls, 0, 'must not spawn competing managed uhid child on external disconnect without managed source');

      // 4. External relay reconnects -> status automatically recovers to connected: true, mode: external
      fs.writeFileSync(extPath, JSON.stringify({
        connected: true,
        operation_pending: false,
        completed_operations: 13,
      }), { mode: 0o600 });
      const s4 = await waitFor(() => {
        const s = readStatus();
        return s && s.connected === true && s.mode === 'external' && s.completed_operations === 13 ? s : null;
      });
      assert.ok(s4, 'teharness-passkey-relay.json automatically recovered on external reconnect');
      assert.equal(spawnCalls, 0);
    } finally {
      await mgr.stop();
    }
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
    fs.rmSync(tmpRun, { recursive: true, force: true });
  }
});

test('waitForPasskeySession auto-retriggers on disconnect->reconnect and completes sign-in', async () => {
  let poll = 0;
  let triggerCalls = 0;
  let signedIn = false;

  const relaySequence = [
    { connected: true, device: 'host-key-relay', operationPending: false, completedOperations: 1 },
    { connected: false, device: null, operationPending: false, completedOperations: 1 },
    { connected: false, device: null, operationPending: false, completedOperations: 1 },
    { connected: true, device: 'host-key-relay', operationPending: false, completedOperations: 1 },
    { connected: true, device: 'host-key-relay', operationPending: false, completedOperations: 2 },
  ];

  const session = {
    async facts() {
      if (signedIn) {
        return { url: 'https://example.test/dashboard', passkey: false };
      }
      return { url: 'https://example.test/login/passkey', passkey: true };
    },
    classify(f) {
      return f.passkey ? { state: 'passkey' } : { state: 'signed_in' };
    },
    async triggerPasskey() {
      triggerCalls += 1;
      signedIn = true;
      return 'clicked';
    },
    async cookies() {
      return [{ name: 'sid', value: 'ok', domain: 'example.test' }];
    },
  };

  let persisted = false;
  const res = await waitForPasskeySession({
    session,
    site: 'example.test',
    label: 'user',
    readRelayStatus: () => {
      const idx = Math.min(poll, relaySequence.length - 1);
      poll += 1;
      return relaySequence[idx];
    },
    persistSession: async () => { persisted = true; },
    timeoutMs: 1500,
    pollIntervalMs: 15,
    retriggerCooldownMs: 5000,
    maxRetriggers: 3,
  });

  assert.equal(res.state, 'signed_in');
  assert.equal(triggerCalls, 1, 're-triggered immediately once relay recovered from disconnect');
  assert.equal(res.retriggerCount, 1);
  assert.equal(persisted, true);
});

test('waitForPasskeySession retries after cooldown up to maxRetriggers cap and NEVER clicks while operationPending is true', async () => {
  // Part A: Cooldown retry bounded by maxRetriggers
  let cooldownClicks = 0;
  const resCap = await waitForPasskeySession({
    session: {
      async facts() {
        return { url: 'https://example.test/login/passkey', passkey: true };
      },
      classify() {
        return { state: 'passkey' };
      },
      async triggerPasskey() {
        cooldownClicks += 1;
        return 'clicked';
      },
    },
    site: 'example.test',
    label: 'user',
    readRelayStatus: () => ({
      connected: true,
      device: 'host-key-relay',
      operationPending: false,
      completedOperations: 0,
    }),
    timeoutMs: 360,
    pollIntervalMs: 15,
    retriggerCooldownMs: 55,
    maxRetriggers: 3,
  });

  assert.equal(resCap.state, 'passkey_pending');
  assert.equal(cooldownClicks, 3, 'cooldown retrigger must stop strictly at maxRetriggers=3');
  assert.equal(resCap.retriggerCount, 3);

  // Part B: Active FIDO ceremony (operationPending === true) must NEVER be double-clicked
  let pendingClicks = 0;
  let pendingPoll = 0;
  const resPending = await waitForPasskeySession({
    session: {
      async facts() {
        return { url: 'https://example.test/login/passkey', passkey: true };
      },
      classify() {
        return { state: 'passkey' };
      },
      async triggerPasskey() {
        pendingClicks += 1;
        return 'clicked';
      },
    },
    site: 'example.test',
    label: 'user',
    readRelayStatus: () => {
      pendingPoll += 1;
      // Even across a brief disconnect -> reconnect where operationPending is already true
      if (pendingPoll === 2) {
        return { connected: false, device: null, operationPending: false, completedOperations: 0 };
      }
      return { connected: true, device: 'host-key-relay', operationPending: true, completedOperations: 0 };
    },
    timeoutMs: 240,
    pollIntervalMs: 15,
    retriggerCooldownMs: 50,
    maxRetriggers: 3,
  });

  assert.equal(resPending.state, 'passkey_pending');
  assert.equal(pendingClicks, 0, 'must NEVER call triggerPasskey while operationPending is true');
  assert.equal(resPending.retriggerCount, 0);
});
