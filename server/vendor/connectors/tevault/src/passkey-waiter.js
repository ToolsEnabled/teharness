// Deterministic zero-LLM scripted waiter for hardware FIDO2/WebAuthn passkey taps.
// Polls hardware key-relay status + page facts, auto-clicks "Stay signed in? Yes",
// and auto-captures the signed-in session immediately when the user taps their key.
import { hostMatches, sameRegistrableDomain } from './names.js';

export const PASSKEY_PENDING_BANNER = 'Passkey login pending — tap your security key';

export function safeRelayDevice(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return /^[A-Za-z0-9._:@/-]{1,64}$/.test(s) ? s : 'teharness-passkey-relay';
}

export function buildPasskeyPendingPayload({ site, account, device = 'teharness-passkey-relay', relayConnected = true } = {}) {
  return {
    site: String(site || ''),
    account: String(account || ''),
    device: safeRelayDevice(device),
    relayConnected: Boolean(relayConnected),
    inlineChatBanner: PASSKEY_PENDING_BANNER,
  };
}

function onTargetSite(url, site) {
  if (!url || !site) return true;
  try {
    const host = new URL(url).hostname;
    if (!host) return true;
    return hostMatches(host, site) || sameRegistrableDomain(host, site);
  } catch {
    return true;
  }
}

export async function waitForPasskeySession({
  session,
  site,
  label,
  marker = '',
  markerCheck = null,
  readRelayStatus = null,
  initialRelay = null,
  persistSession = null,
  timeoutMs = 35000,
  pollIntervalMs = 250,
  maxRetriggers = 3,
  retriggerCooldownMs = 8000,
  onPending = null,
  decideConsent = null,
  onConsentConfirmed = null,
  signal = null,
} = {}) {
  const startedAt = Date.now();
  const boundedTimeout = Math.max(0, Math.min(Number(timeoutMs) || 0, 300000));
  const interval = Math.max(10, Math.min(Number(pollIntervalMs) || 250, 2000));
  const maxRetries = Math.max(0, Math.min(Number.isFinite(Number(maxRetriggers)) ? Math.floor(Number(maxRetriggers)) : 3, 10));
  const cooldownMs = Math.max(50, Math.min(Number.isFinite(Number(retriggerCooldownMs)) ? Number(retriggerCooldownMs) : 8000, 60000));
  const deadline = startedAt + boundedTimeout;

  const readRelay = () => {
    try {
      const r = typeof readRelayStatus === 'function' ? readRelayStatus() : initialRelay;
      if (r && typeof r === 'object') {
        return {
          connected: Boolean(r.connected),
          device: safeRelayDevice(r.device),
          operationPending: Boolean(r.operationPending),
          completedOperations: Number.isInteger(r.completedOperations) ? r.completedOperations : 0,
        };
      }
    } catch { /* fail safe */ }
    return { connected: false, device: 'teharness-passkey-relay', operationPending: false, completedOperations: 0 };
  };

  const firstRelay = readRelay();
  const initialCompletedOps = firstRelay.completedOperations;
  let lastCompletedOps = initialCompletedOps;
  let latestRelay = firstRelay;
  let relayCompletedObserved = false;
  let staySignedInClicks = 0;
  let consentClicks = 0;
  let retriggerCount = 0;
  let lastTriggerAt = startedAt;
  let lastOperationPendingAt = firstRelay.operationPending ? startedAt : 0;
  let prevRelayConnected = firstRelay.connected;
  let pendingReconnectRetrigger = !firstRelay.connected;
  let lastFacts = null;
  let lastClass = { state: 'passkey' };

  if (typeof onPending === 'function') {
    try {
      onPending(buildPasskeyPendingPayload({
        site,
        account: label,
        device: firstRelay.device,
        relayConnected: firstRelay.connected,
      }));
    } catch { /* observer error is non-fatal */ }
  }

  const sleep = ms => new Promise(resolve => {
    if (ms <= 0) return resolve();
    setTimeout(resolve, ms);
  });

  while (true) {
    latestRelay = readRelay();
    const pollNow = Date.now();
    if (latestRelay.completedOperations > lastCompletedOps) {
      lastCompletedOps = latestRelay.completedOperations;
      relayCompletedObserved = true;
      lastOperationPendingAt = pollNow;
    }
    if (latestRelay.operationPending) {
      lastOperationPendingAt = pollNow;
    }
    if (!latestRelay.connected) {
      pendingReconnectRetrigger = true;
    }

    const f = await session.facts(marker, markerCheck).catch(() => null);
    if (f) {
      lastFacts = f;
      const c = session.classify(f, { marker });
      lastClass = c;

      let curHost = site;
      try { if (f.url) curHost = new URL(f.url).hostname || site; } catch {}

      if ((c.state === 'stay_signed_in' || f.hasStaySignedInPrompt)
        && staySignedInClicks < 2
        && typeof session.confirmStaySignedIn === 'function') {
        const verdict = typeof decideConsent === 'function'
          ? decideConsent({ site: curHost, category: 'stay_signed_in', blockedReason: f.consentBlockedReason || null })
          : { allowed: !f.consentBlockedReason, policySha256: null };
        if (verdict?.allowed) {
          staySignedInClicks += 1;
          const clicked = await session.confirmStaySignedIn().catch(() => 'no-button');
          if (clicked === 'clicked') {
            try { onConsentConfirmed?.({ site: curHost, category: 'stay_signed_in', policySha256: verdict.policySha256 || null }); } catch {}
            const settled = typeof session.settle === 'function'
              ? await session.settle(f).catch(() => null)
              : null;
            if (settled) lastFacts = settled;
            continue;
          }
        }
      }

      if (c.state === 'consent'
        && typeof decideConsent === 'function'
        && typeof session.confirmConsent === 'function') {
        const cat = c.category || f.consentCategory || '';
        const verdict = decideConsent({ site: curHost, category: cat, blockedReason: f.consentBlockedReason || null });
        if (verdict?.allowed && consentClicks < (verdict.maxClicksPerSignIn || 2)) {
          consentClicks += 1;
          const clicked = await session.confirmConsent(cat, label || '').catch(() => 'no-button');
          if (clicked === 'clicked') {
            try { onConsentConfirmed?.({ site: curHost, category: cat, policySha256: verdict.policySha256 || null }); } catch {}
            const settled = typeof session.settle === 'function'
              ? await session.settle(f).catch(() => null)
              : null;
            if (settled) lastFacts = settled;
            continue;
          }
        }
      }

      if (c.state === 'other_account') {
        return {
          state: 'other_account',
          f,
          c,
          relayCompletedObserved,
          staySignedInClicked: staySignedInClicks > 0,
          retriggerCount,
          elapsedMs: Date.now() - startedAt,
        };
      }

      if (c.state === 'signed_in' && onTargetSite(f.url, site)) {
        let captured = false;
        if (typeof persistSession === 'function' && typeof session.cookies === 'function') {
          const cookies = await session.cookies(site).catch(() => []);
          await persistSession({ cookies, f, via: 'hardware_passkey' });
          captured = true;
        }
        return {
          state: 'signed_in',
          via: 'hardware_passkey',
          f,
          c,
          captured,
          relayCompletedObserved,
          staySignedInClicked: staySignedInClicks > 0,
          retriggerCount,
          elapsedMs: Date.now() - startedAt,
        };
      }

      // If the page moved past the passkey prompt to another concrete step (e.g., OTP, CAPTCHA, login),
      // return control immediately so the caller does not sit idle waiting on a completed passkey step.
      if (!f.passkey && c.state !== 'passkey' && c.state !== 'unknown' && c.state !== 'stay_signed_in') {
        return {
          state: 'advanced',
          f,
          c,
          relayCompletedObserved,
          staySignedInClicked: staySignedInClicks > 0,
          retriggerCount,
          elapsedMs: Date.now() - startedAt,
        };
      }

      // Automatically re-trigger WebAuthn ceremony when the hardware relay recovers from a disconnect
      // or when no FIDO operation is pending after the cooldown window, while strictly avoiding any
      // duplicate click during an active ceremony (operationPending === true).
      const stillOnPasskey = Boolean(f.passkey || c.state === 'passkey');
      const relayJustReconnected = latestRelay.connected && (!prevRelayConnected || pendingReconnectRetrigger);
      if (stillOnPasskey
        && latestRelay.connected
        && !latestRelay.operationPending
        && retriggerCount < maxRetries
        && typeof session.triggerPasskey === 'function') {
        const cooldownElapsed = (pollNow - lastTriggerAt) >= cooldownMs
          && (lastOperationPendingAt === 0 || (pollNow - lastOperationPendingAt) >= cooldownMs);
        if (relayJustReconnected || cooldownElapsed) {
          const trig = await session.triggerPasskey().catch(() => 'error');
          lastTriggerAt = Date.now();
          if (trig === 'clicked') {
            retriggerCount += 1;
            pendingReconnectRetrigger = false;
          } else if (relayJustReconnected) {
            pendingReconnectRetrigger = false;
          }
        }
      }
    }

    prevRelayConnected = latestRelay.connected;

    if (signal?.aborted || Date.now() >= deadline) break;
    const remaining = deadline - Date.now();
    await sleep(Math.min(interval, Math.max(10, remaining)));
  }

  latestRelay = readRelay();
  if (latestRelay.completedOperations > initialCompletedOps) {
    relayCompletedObserved = true;
  }

  return {
    state: 'passkey_pending',
    f: lastFacts,
    c: lastClass,
    relayCompletedObserved,
    staySignedInClicked: staySignedInClicks > 0,
    retriggerCount,
    elapsedMs: Date.now() - startedAt,
    passkey_pending: buildPasskeyPendingPayload({
      site,
      account: label,
      device: latestRelay.device,
      relayConnected: latestRelay.connected,
    }),
  };
}
