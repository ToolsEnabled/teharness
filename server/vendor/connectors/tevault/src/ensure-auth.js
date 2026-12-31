// Deterministic 1-call auth macro (`vault_ensure_auth` / `tevault ensure-auth`).
// Chains: preflight status/session -> optional admin-gated inline capture ->
// passkey-first + deterministic passkey-waiter -> saved login/TOTP + multi-method
// fallback -> Phase 7 owner-policy-gated consent confirmation -> verified session
// capture -> optional site-scoped profile export.
// Zero LLM calls; zero privilege widening; every result passes guardOutput().

import { CANONICAL_IDP_BY_REG, registrableDomain } from './names.js';

const PREFLIGHT_HARD_STOPS = new Set([
  'SCOPE_RESTRICTED_ASK_A_LEAD',
  'SCOPE_POLICY_UNREADABLE',
  'ACCOUNT_REQUIRED',
  'ACCOUNT_NOT_FOUND',
  'AMBIGUOUS_SITE',
  'SITE_INVALID',
  'URL_OUTSIDE_SITE',
  'ARGUMENT_INVALID',
  'VAULT_MIGRATION_NEEDED',
  'STORE_UNREADABLE',
  'GROUP_DISABLED',
]);

function cleanCallArgs(base) {
  const out = {};
  for (const [k, v] of Object.entries(base)) {
    if (v !== undefined && v !== null && v !== '') out[k] = v;
  }
  return out;
}

export async function runEnsureAuth({
  args = {},
  statusFn,
  signInFn,
  discoverAccountFn = null,
  exportProfileFn = null,
  captureInlineFn = null,
  canCaptureInline = false,
  readConsentPolicy = null,
  hasSessionFor = null,
  VaultErrorCtor = Error,
  personPollMs = 2500,
} = {}) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new VaultErrorCtor('ARGUMENT_INVALID');
  }
  if (typeof args.site !== 'string' || !args.site.trim()) {
    throw new VaultErrorCtor('ARGUMENT_INVALID');
  }
  if (args.capture_inline !== undefined && typeof args.capture_inline !== 'boolean') {
    throw new VaultErrorCtor('ARGUMENT_INVALID');
  }
  if (args.export_profile !== undefined && typeof args.export_profile !== 'boolean') {
    throw new VaultErrorCtor('ARGUMENT_INVALID');
  }
  if (args.discover !== undefined && typeof args.discover !== 'boolean') {
    throw new VaultErrorCtor('ARGUMENT_INVALID');
  }
  if (args.person_wait_ms !== undefined && args.person_wait_ms !== null) {
    if (!Number.isInteger(args.person_wait_ms) || args.person_wait_ms < 0 || args.person_wait_ms > 900000) {
      throw new VaultErrorCtor('ARGUMENT_INVALID');
    }
  }
  if (args.passkey_wait_ms !== undefined && args.passkey_wait_ms !== null) {
    if (!Number.isInteger(args.passkey_wait_ms) || args.passkey_wait_ms < 0 || args.passkey_wait_ms > 300000) {
      throw new VaultErrorCtor('ARGUMENT_INVALID');
    }
  }

  if (args.ephemeral_login !== undefined && args.ephemeral_login !== null) {
    const el = args.ephemeral_login;
    if (typeof el !== 'object' || Array.isArray(el)
      || typeof el.username !== 'string' || !el.username.trim() || el.username.length > 1024
      || typeof el.password !== 'string' || !el.password || el.password.length > 1024
      || (el.retain_session !== undefined && typeof el.retain_session !== 'boolean')) {
      throw new VaultErrorCtor('ARGUMENT_INVALID');
    }
  }
  const hasEphemeralLogin = Boolean(args.ephemeral_login);
  const captureInline = args.capture_inline !== false;
  const wantExport = args.export_profile === true;
  const steps = [];
  const personWaitMs = Number.isInteger(args.person_wait_ms) ? args.person_wait_ms : 0;
  const canPersonCapture = Boolean(captureInline && canCaptureInline && typeof args.account === 'string' && args.account.trim());
  let personCapture = false;

  let consentPolicyActive = false;
  try {
    const loaded = typeof readConsentPolicy === 'function' ? readConsentPolicy() : null;
    consentPolicyActive = Boolean(loaded?.readable && loaded?.policy?.enabled);
  } catch {
    consentPolicyActive = false;
  }

  // Stage 1: Zero-browser preflight status check (fast-fails scope, multi-account ambiguity, bad site)
  let pre = null;
  try {
    pre = await statusFn(cleanCallArgs({
      site: args.site,
      account: args.account,
      url: args.url,
      probe: false,
    }));
  } catch (e) {
    const wantDisc = Boolean(args.discover === true || args.target_url || args.expect_text || args.expect_selector || args.expect_url_contains);
    if (e && e.code === 'ACCOUNT_REQUIRED' && !args.account && wantDisc && typeof discoverAccountFn === 'function') {
      pre = { ok: false, code: 'ACCOUNT_REQUIRED', site: e.extra?.site || undefined };
    } else if (e && e.code === 'ACCOUNT_NOT_FOUND' && typeof args.account === 'string' && args.account.trim() && (Boolean(args.sso_site) || hasEphemeralLogin || canPersonCapture)) {
      // A new account on a site that already holds others: same as no record for it.
      pre = { ok: false, code: 'NO_RECORD', site: e.extra?.site || undefined };
    } else if (e && typeof e.code === 'string' && PREFLIGHT_HARD_STOPS.has(e.code)) {
      throw e;
    } else if (e && typeof e.code === 'string' && e.code === 'NO_RECORD') {
      pre = { ok: false, code: 'NO_RECORD', site: e.extra?.site || undefined };
    } else {
      throw e;
    }
  }

  // Probe-before-trust: the stored session_verified flag is set on success
  // and is only cleared by a live probe, so a session that died since its
  // last capture still lists as verified. Always re-probe live when
  // preflight reports a session; a dead session falls through to
  // stored-login/passkey renewal in Stage 2 instead of being trusted.
  if (pre && pre.ok === true && Array.isArray(pre.has) && pre.has.includes('session')) {
    try {
      const probed = await statusFn(cleanCallArgs({
        site: args.site,
        account: args.account,
        url: args.url,
        probe: true,
      }));
      if (probed && probed.ok === true && (probed.probe === 'invalid' || probed.probe === 'unknown')) {
        steps.push('preflight:session_stale');
        pre = { ...probed, has: probed.has || pre.has };
      }
    } catch {
      steps.push('preflight:probe_unavailable');
    }
  }

  let discoveryMeta = null;
  const hasDiscoveryTarget = Boolean(args.discover === true || args.target_url || args.expect_text || args.expect_selector || args.expect_url_contains);
  if (pre && pre.ok === false && pre.code === 'ACCOUNT_REQUIRED' && !args.account && hasDiscoveryTarget && typeof discoverAccountFn === 'function') {
    const disc = await discoverAccountFn(cleanCallArgs({
      site: args.site,
      target_url: args.target_url || args.url,
      sso_site: args.sso_site,
      expect_url_contains: args.expect_url_contains,
      expect_selector: args.expect_selector,
      expect_text: args.expect_text,
      reject_text: args.reject_text,
      export_profile: false,
    }));
    if (!disc?.ok || !disc.matched || !disc.label) {
      steps.push('preflight:account_required', 'discover:no_match');
      return {
        ...disc,
        consent_policy_active: consentPolicyActive,
        steps,
      };
    }
    steps.push('preflight:account_required', 'discover:matched');
    discoveryMeta = {
      target_url: disc.target_url,
      matched: true,
      probed: disc.probed,
    };
    pre = { ok: true, site: disc.site, label: disc.label, ...(disc.requested_site ? { requested_site: disc.requested_site } : {}) };
  }

  if (pre && pre.ok === false) {
    if (PREFLIGHT_HARD_STOPS.has(pre.code)) {
      steps.push(`preflight:${pre.code.toLowerCase()}`);
      return {
        ...pre,
        consent_policy_active: consentPolicyActive,
        steps,
      };
    }

    if (pre.code === 'NO_RECORD') {
      // 1) Admin-gated Chromium inline capture when the user is already signed in on the inline tab.
      let inlineOk = false;
      if (canPersonCapture && !args.sso_site && !hasEphemeralLogin && typeof captureInlineFn === 'function'
        && typeof args.url === 'string' && args.url.trim()) {
        const capSite = pre.site || args.site;
        let capRes = null;
        try {
          capRes = await captureInlineFn({
            sites: [capSite],
            browser: 'chromium',
            account: args.account,
            url: args.url,
          });
        } catch {
          capRes = { ok: false, code: 'PROBE_UNKNOWN' };
        }
        if (capRes?.ok === true) {
          steps.push('preflight:no_record', 'inline_capture:ok');
          pre = { ok: true, site: capSite, label: args.account, has: ['session'] };
          inlineOk = true;
        } else {
          steps.push('preflight:no_record', 'inline_capture:unavailable');
        }
      }
      if (inlineOk) {
        // continue below with the bound inline session
      } else if (hasEphemeralLogin) {
        steps.push('preflight:ephemeral_login');
      } else if (args.sso_site) {
        steps.push('preflight:sso_bootstrap');
      } else if (typeof args.account === 'string' && args.account.trim()) {
        // Fall through to Stage 2: the sign-in gate discovers a stored
        // identity provider (including cross-domain IdPs such as
        // auth.example.org) before any person capture is considered.
        if (!steps.includes('preflight:no_record')) steps.push('preflight:no_record');
        steps.push('preflight:sso_discovery');
      } else if (canPersonCapture) {
        // 2) Person capture: an empty inline Computer Card window; the person signs in there (never a :0 desktop window).
        personCapture = true;
        if (!steps.includes('preflight:no_record')) steps.push('preflight:no_record');
        steps.push('person_capture:window');
      } else {
        if (!steps.includes('preflight:no_record')) steps.push('preflight:no_record');
        return {
          ok: false,
          code: 'NO_RECORD',
          ...(pre.site ? { site: pre.site } : {}),
          ...(pre.requested_site ? { requested_site: pre.requested_site } : {}),
          consent_policy_active: consentPolicyActive,
          steps,
          next_action: 'needs_owner_capture',
        };
      }
    }
  } else {
    steps.push('preflight:ok');
  }

  const preHas = Array.isArray(pre?.has) ? pre.has : undefined;

  // Auto-derive the SSO/IdP site when the caller did not name one: a sibling
  // site (drive.google.com) bootstraps from the canonical IdP
  // (accounts.google.com) via the stored IdP login. Prefer a canonical IdP
  // host the preflight already surfaced as a candidate.
  let effectiveSsoSite = args.sso_site || null;
  if (!effectiveSsoSite && !hasEphemeralLogin && !personCapture) {
    try {
      const reg = registrableDomain(String(args.site).trim().toLowerCase());
      const canonical = reg ? (CANONICAL_IDP_BY_REG[reg] || []) : [];
      const candidateHit = Array.isArray(pre?.candidateSites)
        ? canonical.find(c => pre.candidateSites.includes(c))
        : null;
      if (candidateHit) {
        effectiveSsoSite = candidateHit;
        steps.push('preflight:sso_bootstrap:auto');
      } else if (canonical.length) {
        effectiveSsoSite = canonical[0];
        steps.push('preflight:sso_bootstrap:auto');
      }
    } catch { /* no auto-derivation; sign-in proceeds without an IdP hint */ }
  }

  // Stage 2: Full single-session sign-in chain
  // (stored session -> passkey-first + waiter -> password/TOTP + D1885 fallback -> consent-policy confirm -> cookie capture)
  const signInArgs = cleanCallArgs({
    site: args.site,
    account: args.account || pre?.label,
    url: args.url,
    sso_site: effectiveSsoSite,
    sso_account: args.sso_account,
    display: args.display,
    passkey_wait_ms: args.passkey_wait_ms,
    ...(hasEphemeralLogin ? { ephemeral_login: args.ephemeral_login } : {}),
  });

  let signInInternal = personCapture ? { ownerCapture: true } : undefined;
  let si;
  try {
    si = await signInFn(signInArgs, signInInternal);
  } catch (e) {
    // No stored record and no discoverable IdP: person capture is the last
    // resort, and only when the caller can capture inline. Otherwise report
    // the graceful NO_RECORD the preflight would have returned.
    if (e && (e.code === 'NO_RECORD' || e.code === 'ACCOUNT_NOT_FOUND')
      && !personCapture && canPersonCapture && typeof args.account === 'string' && args.account.trim()) {
      personCapture = true;
      signInInternal = { ownerCapture: true };
      steps.push('person_capture:window');
      si = await signInFn(signInArgs, signInInternal);
    } else if (e && (e.code === 'NO_RECORD' || e.code === 'ACCOUNT_NOT_FOUND') && !personCapture) {
      return {
        ok: false,
        code: 'NO_RECORD',
        ...(pre?.site ? { site: pre.site } : {}),
        ...(pre?.requested_site ? { requested_site: pre.requested_site } : {}),
        consent_policy_active: consentPolicyActive,
        steps,
        next_action: 'needs_owner_capture',
      };
    } else {
      throw e;
    }
  }

  // Retry budget (F3): up to 3 attempts, but ONLY when no password was tried
  // and no window was opened. A tried/rejected password is never retried
  // (one password attempt per call protects against site lock-out), and a
  // person window is never duplicated. Transient no-field races recover here
  // instead of escalating to a human.
  if (!personCapture) {
    for (let attempt = 2; attempt <= 3 && si?.state === 'needs_person' && !si.passwordTried && !si.rejected && !si.window_opened; attempt++) {
      steps.push(`sign_in:retry_${attempt}`);
      si = await signInFn(signInArgs, signInInternal);
    }
  }

  // Person capture: optionally wait here while the person signs in, so one call
  // opens the window and returns the stored, verified account.
  if (personCapture && si?.state === 'needs_person' && si.window_opened && personWaitMs > 0) {
    const deadline = Date.now() + personWaitMs;
    const pollMs = Math.max(10, Number(personPollMs) || 2500);
    while (si?.state === 'needs_person' && Date.now() + pollMs <= deadline) {
      await new Promise(r => setTimeout(r, pollMs));
      si = await signInFn(signInArgs, signInInternal);
    }
    steps.push(si?.state === 'needs_person' ? 'person_capture:still_waiting' : 'person_capture:done');
  }

  if (si.state === 'passkey_pending') {
    steps.push('sign_in:passkey_pending');
    const resumeWait = Math.min(300000, Math.max(Number(args.passkey_wait_ms) || 0, 120000));
    return {
      ...si,
      ...(preHas ? { has: preHas } : {}),
      session_captured: false,
      consent_policy_active: consentPolicyActive,
      steps,
      next_call: {
        tool: 'vault_ensure_auth',
        arguments: cleanCallArgs({
          site: si.site || args.site,
          account: si.label || args.account,
          url: args.url,
          sso_site: effectiveSsoSite,
          sso_account: args.sso_account,
          passkey_wait_ms: resumeWait,
          ...(wantExport ? { export_profile: true } : {}),
        }),
      },
    };
  }

  if (si.state === 'needs_person') {
    steps.push(`sign_in:needs_${si.needs || 'person'}`);
    return {
      ...si,
      ...(preHas ? { has: preHas } : {}),
      ...(personCapture ? { person_capture: true } : {}),
      session_captured: false,
      consent_policy_active: consentPolicyActive,
      steps,
      next_call: {
        tool: 'vault_ensure_auth',
        arguments: cleanCallArgs({
          site: si.site || args.site,
          account: si.label || args.account,
          url: args.url,
          sso_site: effectiveSsoSite,
          sso_account: args.sso_account,
          ...(personCapture ? { person_wait_ms: Math.max(personWaitMs, 120000) } : {}),
          ...(wantExport ? { export_profile: true } : {}),
        }),
      },
    };
  }

  if (si.ok !== true || si.state !== 'signed_in') {
    steps.push(`sign_in:${String(si.code || si.state || 'failed').toLowerCase()}`);
    return {
      ...si,
      ...(preHas ? { has: preHas } : {}),
      session_captured: false,
      consent_policy_active: consentPolicyActive,
      steps,
    };
  }

  steps.push(`sign_in:${si.via || 'signed_in'}`);

  // Stage 3: Verify persisted session capture in encrypted store (values-free boolean check)
  let sessionCaptured = false;
  if (typeof hasSessionFor === 'function') {
    try {
      sessionCaptured = Boolean(hasSessionFor(si.site, si.label));
    } catch {
      sessionCaptured = false;
    }
  } else {
    sessionCaptured = true;
  }
  steps.push(sessionCaptured ? 'session:captured' : 'session:active_ephemeral');

  const combined = {
    ...si,
    ...(discoveryMeta || {}),
    has: Array.isArray(preHas)
      ? (sessionCaptured && !preHas.includes('session') ? ['session', ...preHas] : preHas)
      : (sessionCaptured ? ['session'] : []),
    session_captured: sessionCaptured,
    consent_policy_active: consentPolicyActive,
    steps,
  };

  // Stage 4: Optional site-scoped profile export in the same 1-call flow
  if (wantExport && typeof exportProfileFn === 'function') {
    const exp = await exportProfileFn(cleanCallArgs({
      site: si.site || args.site,
      account: si.label || args.account,
      url: args.url,
      sso_site: effectiveSsoSite,
      sso_account: args.sso_account,
    }));
    if (exp?.ok === true && exp.profile_dir) {
      steps.push('profile:exported');
      combined.profile_dir = exp.profile_dir;
      if (Array.isArray(exp.contains)) combined.contains = exp.contains;
      combined.next_action = 'profile_ready';
    } else {
      steps.push(`profile:${String(exp?.code || 'failed').toLowerCase()}`);
      return {
        ...combined,
        ok: false,
        code: exp?.code || 'VAULT_ERROR',
        next_action: exp?.next_action || 'retry_export_profile',
      };
    }
  }

  return combined;
}
