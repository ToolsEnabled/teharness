// Autonomous multi-account resource discovery for TEVault 0.3.5.
// When a site holds multiple stored accounts (e.g. 4 accounts.google.com accounts)
// and the caller needs to find which authorized account owns a target dashboard or
// resource URL (e.g. Chrome Web Store Developer Console item), probes each candidate
// in an isolated ephemeral session (NEVER clobbering :91 tabs) and returns ONLY
// boolean match status + safe stored account label (zero page text or secret leaks).

import { findAccount, sameLabel, validLabel } from './accounts.js';

function discoverMatchDom(criteriaJson) {
  const c = JSON.parse(criteriaJson || '{}');
  const href = location.href || '';
  const pathAndHost = location.hostname.toLowerCase() + location.pathname;
  const text = (document.body ? document.body.innerText : '').slice(0, 50000);
  const vis = el => {
    if (!el || el.disabled) return false;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const curHost = location.hostname.toLowerCase();
  const targetHost = typeof c.targetHost === 'string' ? c.targetHost.toLowerCase() : '';
  if (/\/(?:v3\/)?signin\/rejected\b/i.test(href) || /\b(couldn['\u2019]?t sign you in|this browser or app may not be secure)\b/i.test(text)) {
    return { signedIn: false, matched: false };
  }
  if (targetHost && curHost !== targetHost && !curHost.endsWith('.' + targetHost) && !targetHost.endsWith('.' + curHost)) {
    if (/(?:accounts\.google\.com|login\.live\.com|login\.microsoftonline\.com|appleid\.apple\.com|auth0\.com|okta\.com|auth\.|\/login|\/signin|\/oauth|\/authorize|\/challenge|\/accountchooser)/i.test(pathAndHost)) {
      return { signedIn: false, matched: false };
    }
  }
  const inputs = [...document.querySelectorAll('input')].filter(vis);
  const hasLoginForm = inputs.some(i => i.type === 'password')
    || (/(?:accounts\.google\.com|login\.live\.com|login\.microsoftonline\.com|auth\.|\/login|\/signin|\/accountchooser)/i.test(pathAndHost)
      && inputs.some(i => ['email', 'text'].includes(i.type)));

  if (hasLoginForm) {
    return { signedIn: false, matched: false };
  }
  if (c.rejectText && text.toLowerCase().includes(String(c.rejectText).toLowerCase())) {
    return { signedIn: true, matched: false };
  }
  if (c.expectUrlContains && !href.toLowerCase().includes(String(c.expectUrlContains).toLowerCase())) {
    return { signedIn: true, matched: false };
  }
  if (c.expectSelector) {
    let found = false;
    try { found = Boolean(document.querySelector(c.expectSelector)); } catch { found = false; }
    if (!found) return { signedIn: true, matched: false };
  }
  if (c.expectText && !text.toLowerCase().includes(String(c.expectText).toLowerCase())) {
    return { signedIn: true, matched: false };
  }
  return { signedIn: true, matched: true };
}
export const DISCOVER_MATCH_SCRIPT = discoverMatchDom.toString();

function safeOriginAndPath(rawUrl) {
  const u = new URL(rawUrl);
  return `${u.protocol}//${u.host}${u.pathname}`;
}

export async function runDiscoverAccount({
  args = {},
  store,
  policy,
  parseSiteOrThrow,
  resolveSiteForDiscovery,
  openIsolatedSession,
  autoSignInSession,
  persistCookies,
  exportProfileFn,
  VaultErrorCtor,
}) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new VaultErrorCtor('ARGUMENT_INVALID');
  }
  const rawSite = typeof args.site === 'string' ? args.site.trim() : '';
  const rawTargetUrl = typeof args.target_url === 'string' ? args.target_url.trim()
    : (typeof args.url === 'string' ? args.url.trim() : '');
  if (!rawSite || !rawTargetUrl || rawTargetUrl.length > 2048) {
    throw new VaultErrorCtor('ARGUMENT_INVALID');
  }

  let parsedTarget;
  try { parsedTarget = new URL(rawTargetUrl); } catch { throw new VaultErrorCtor('URL_INVALID'); }
  const isLoopback = ['127.0.0.1', 'localhost', '[::1]'].includes(parsedTarget.hostname) || parsedTarget.hostname.endsWith('.localhost');
  if ((parsedTarget.protocol !== 'https:' && !(isLoopback && parsedTarget.protocol === 'http:'))
    || parsedTarget.username || parsedTarget.password) {
    throw new VaultErrorCtor('URL_INVALID');
  }

  const expectUrlContains = typeof args.expect_url_contains === 'string' && args.expect_url_contains.trim()
    ? args.expect_url_contains.trim().slice(0, 200)
    : null;
  const expectSelector = typeof args.expect_selector === 'string' && args.expect_selector.trim()
    ? args.expect_selector.trim().slice(0, 200)
    : null;
  const expectText = typeof args.expect_text === 'string' && args.expect_text.trim()
    ? args.expect_text.trim().slice(0, 200)
    : null;
  const rejectText = typeof args.reject_text === 'string' && args.reject_text.trim()
    ? args.reject_text.trim().slice(0, 200)
    : null;
  const probeAll = args.probe_all === true;
  const wantExport = args.export_profile === true;

  const parsedSite = parseSiteOrThrow(rawSite);
  const rawSsoSite = typeof args.sso_site === 'string' && args.sso_site.trim() ? args.sso_site.trim() : null;
  const lookupHost = rawSsoSite ? parseSiteOrThrow(rawSsoSite).host : parsedSite.host;

  const resolved = resolveSiteForDiscovery(lookupHost);
  if (!resolved.ok) {
    throw new VaultErrorCtor(resolved.code, {
      ...(resolved.candidateSites?.length ? { candidateSites: resolved.candidateSites } : {}),
    });
  }
  const site = resolved.site;
  const requestedSite = resolved.requestedSite || (site !== parsedSite.host ? parsedSite.host : null);

  const verdict = policy.check(site);
  if (!verdict.allowed) throw new VaultErrorCtor(verdict.code, { site });

  const snap = store.read();
  if (!snap.readable) throw new VaultErrorCtor('STORE_UNREADABLE');
  const entry = snap.data?.sites?.[site];
  if (!entry?.accounts?.length) throw new VaultErrorCtor('NO_RECORD', { site });

  // Order candidates: sessionVerified+cookies -> cookies -> login -> rest
  const score = a => (a.sessionVerified && a.cookies?.length ? 3 : (a.cookies?.length ? 2 : (a.login ? 1 : 0)));
  let candidates = [...entry.accounts]
    .filter(a => validLabel(a.account))
    .sort((a, b) => score(b) - score(a));

  if (Array.isArray(args.accounts) && args.accounts.length > 0) {
    if (args.accounts.length > 20 || args.accounts.some(x => typeof x !== 'string' || !x.trim())) {
      throw new VaultErrorCtor('ARGUMENT_INVALID');
    }
    const requested = args.accounts.map(x => x.trim());
    candidates = requested.map(lbl => {
      const hit = findAccount(entry, lbl);
      if (!hit) throw new VaultErrorCtor('ACCOUNT_NOT_FOUND', { site, labels: entry.accounts.map(a => a.account).filter(validLabel) });
      return hit;
    });
  }

  if (!candidates.length) throw new VaultErrorCtor('NO_RECORD', { site });

  const allLabels = candidates.map(a => a.account);
  const probed = [];
  let winnerLabel = null;
  let winnerSessionCaptured = false;
  const safeTarget = safeOriginAndPath(parsedTarget.href);
  const criteriaJson = JSON.stringify({
    targetHost: parsedTarget.hostname.toLowerCase(),
    expectUrlContains,
    expectSelector,
    expectText,
    rejectText,
  });

  for (const acc of candidates) {
    const label = acc.account;
    let session = null;
    let status = 'probe_error';
    let matched = false;
    try {
      session = await openIsolatedSession({
        cookies: acc.cookies || [],
        site,
        url: parsedTarget.href,
      });
      await session.goto(parsedTarget.href);
      await new Promise(r => setTimeout(r, 150));

      let check = null;
      if (typeof session.evalRaw === 'function') {
        check = await session.evalRaw(DISCOVER_MATCH_SCRIPT, [criteriaJson]).catch(() => null);
      } else {
        const f = await session.facts(entry.marker || '', null).catch(() => null);
        const c = session.classify(f, { marker: entry.marker });
        check = { signedIn: c.state === 'signed_in', matched: c.state === 'signed_in' };
      }

      // If cookies expired or redirected to login form and we have a stored login, renew in this isolated session!
      if ((!check || !check.signedIn) && acc.login && typeof autoSignInSession === 'function') {
        const renewed = await autoSignInSession(session, site, label, acc, parsedTarget.href).catch(() => null);
        if (renewed?.state === 'signed_in') {
          await session.goto(parsedTarget.href);
          await new Promise(r => setTimeout(r, 150));
          if (typeof session.evalRaw === 'function') {
            check = await session.evalRaw(DISCOVER_MATCH_SCRIPT, [criteriaJson]).catch(() => null);
          } else {
            check = { signedIn: true, matched: true };
          }
        }
      }

      if (check?.matched) {
        matched = true;
        status = 'matched';
        const freshCookies = await session.cookies(site).catch(() => []);
        if (freshCookies.length > 0 && typeof persistCookies === 'function') {
          persistCookies(site, label, freshCookies, 'discover_probe');
          winnerSessionCaptured = true;
        } else if (acc.cookies?.length > 0) {
          winnerSessionCaptured = true;
        }
        if (!winnerLabel) winnerLabel = label;
      } else if (check?.signedIn) {
        status = 'signed_in_no_match';
      } else {
        status = 'auth_required';
      }
    } catch {
      status = 'probe_error';
    } finally {
      if (session) await session.close().catch(() => {});
    }

    probed.push({ label, status, matched });
    if (matched && !probeAll) break;
  }

  if (!winnerLabel) {
    return {
      ok: false,
      code: 'ACCOUNT_DISCOVERY_NO_MATCH',
      site,
      ...(requestedSite && sameLabel(requestedSite, site) === false ? { requested_site: requestedSite } : {}),
      target_url: safeTarget,
      matched: false,
      labels: allLabels,
      probed,
      next_action: 'provision_or_capture_account',
    };
  }

  let exportedFields = {};
  if (wantExport && typeof exportProfileFn === 'function') {
    const exp = await exportProfileFn({ site, account: winnerLabel }).catch(() => null);
    if (exp?.ok && exp.profile_dir) {
      exportedFields = {
        profile_dir: exp.profile_dir,
        ...(exp.contains ? { contains: exp.contains } : {}),
      };
    }
  }

  return {
    ok: true,
    code: 'OK',
    site,
    ...(requestedSite && sameLabel(requestedSite, site) === false ? { requested_site: requestedSite } : {}),
    target_url: safeTarget,
    matched: true,
    label: winnerLabel,
    labels: allLabels,
    probed,
    state: 'signed_in',
    session_captured: winnerSessionCaptured,
    ...exportedFields,
    next_action: 'signed_in_ready',
  };
}
