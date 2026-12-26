// Optional guarded TEPhoneUse / owner-phone-mcp sign-in push helper (global D38, D45, D46).
// Never exposes credentials, never defers on ownerUsing.likely (D46), and strictly
// enforces LEASE_HELD, active phone/FaceTime calls, and sensitive-app blocks.
import { assignedPhoneClient } from './phone-mcp.js';
import crypto from 'node:crypto';

function parseJson(text) {
  if (!text || typeof text !== 'string') return null;
  try { return JSON.parse(text.trim()); } catch { return null; }
}

export function isCallOrLeaseBlocking(status) {
  if (!status || typeof status !== 'object') return 'status_unreadable';
  if (status.connected === false || status.reachable === false) return 'disconnected';
  const lease = status.lease || status.sessionLease || null;
  if (lease && (lease.heldByOther || (lease.active && lease.holder && lease.holder !== 'tevault'))) return 'lease_held';
  const frontBundle = String(status.frontApp?.bundleId || status.front_app?.bundle_id || '');
  const raw = JSON.stringify(status);
  if (frontBundle === 'com.apple.InCallService' || /\bon a call\b|com\.apple\.incallservice|meeting_or_call_active/i.test(raw)) {
    return 'call_active';
  }
  return null;
}

export function createPhonePushApprover({ env = process.env, runCmd } = {}) {
  return async function approvePush({ site, label, facts } = {}) {
    if (env.TEAA_VAULT_PHONE_PUSH === '0') return { approved: false, reason: 'disabled' };
    const execCall = runCmd || assignedPhoneClient(env);
    if (!execCall) return { approved: false, reason: 'unavailable' };

    const stRes = await execCall('owner-phone-mcp', 'phone_status', {}, 25000);
    if (stRes.status !== 0) return { approved: false, reason: 'status_failed' };
    const st = parseJson(stRes.stdout);
    const block = isCallOrLeaseBlocking(st);
    if (block) return { approved: false, reason: block };

    const unlRes = await execCall('owner-phone-mcp', 'phone_unlock', { caller: 'tevault', purpose: `push sign-in for ${site}` }, 45000);
    const unl = parseJson(unlRes.stdout);
    if (unlRes.status !== 0 || !unl) return { approved: false, reason: 'unlock_failed' };
    const leaseId = unl.lease_id || unl.leaseId;
    if (!leaseId) return { approved: false, reason: 'no_lease' };

    try {
      if (facts?.pushApp === 'gmail') {
        await execCall('owner-phone-mcp', 'phone_app_launch', { lease_id: leaseId, bundle_id: 'com.google.Gmail' }, 15000);
      } else if (facts?.pushApp === 'google') {
        await execCall('owner-phone-mcp', 'phone_app_launch', { lease_id: leaseId, bundle_id: 'com.google.GoogleMobile' }, 15000);
      }
      const frontRes = await execCall('owner-phone-mcp', 'phone_app_front', {}, 10000);
      const front = parseJson(frontRes.stdout);
      if (front?.sensitive || front?.isSensitive) return { approved: false, reason: 'sensitive_app' };
      const bundleId = front?.bundle_id || front?.bundleId;
      if (!bundleId || bundleId === 'com.apple.InCallService') return { approved: false, reason: 'invalid_front_app' };

      const expectWords = [];
      if (typeof label === 'string' && label.includes('@')) expectWords.push(label);
      else expectWords.push('Trying to sign in', 'Sign in');

      const reqBase = `tevault-${crypto.randomBytes(6).toString('hex')}`;
      let tapped = false;
      for (const choice of ["Yes, it's me", 'Yes', 'Approve']) {
        const sel = await execCall('tephoneuse', 'tephone_select', {
          lease_id: leaseId,
          expect_bundle_id: bundleId,
          request_id: `${reqBase}-${choice.replace(/\W+/g, '').toLowerCase()}`,
          text: choice,
          expect: [expectWords[0]],
          target_absent: true,
        }, 20000);
        if (sel.status === 3) return { approved: false, reason: 'outcome_unknown' };
        if (sel.status === 0) { tapped = true; break; }
      }

      if (facts?.pushNumber && /^\d{1,3}$/.test(String(facts.pushNumber))) {
        const numSel = await execCall('tephoneuse', 'tephone_select', {
          lease_id: leaseId,
          expect_bundle_id: bundleId,
          request_id: `${reqBase}-num-${facts.pushNumber}`,
          text: String(facts.pushNumber),
          expect: [expectWords[0]],
          target_absent: true,
        }, 20000);
        if (numSel.status === 3) return { approved: false, reason: 'outcome_unknown' };
        if (numSel.status === 0) tapped = true;
      }

      return { approved: tapped, reason: tapped ? 'ok' : 'prompt_not_matched' };
    } finally {
      await execCall('owner-phone-mcp', 'phone_session_release', { lease_id: leaseId }, 10000);
    }
  };
}
