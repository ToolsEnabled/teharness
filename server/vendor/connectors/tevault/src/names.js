// Name shapes. Ported from ToolsEnabled app 1.0.50 (MIT, see NOTICE):
// shell/vault-access-policy.cjs NAME_RE / PRINCIPAL_RE and
// shell/vault-credential-page.cjs REMOVAL_REASONS. A record key is the site's
// host name, so the same fence that the app applies to a record name applies
// to a site: a name that is legal to store is legal to rule on.

export const NAME_RE = /^[A-Za-z0-9_.-]{1,120}$/;
export const PRINCIPAL_RE = /^[A-Za-z0-9_.:-]{1,120}$/;

// Bounded reasons only; free text is not accepted (1.0.50 vault-credential-page.cjs).
export const REMOVAL_REASONS = Object.freeze(['no_longer_needed', 'provider_revoked', 'account_changed', 'legacy_cleanup']);

// Common two-label public/shared suffixes so parent-domain cookies and sibling
// check URLs never treat a public suffix itself as a registrable site.
const MULTI_PART_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'gov.uk', 'ac.uk', 'net.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'go.jp',
  'co.nz', 'org.nz', 'govt.nz',
  'com.br', 'net.br', 'org.br', 'gov.br',
  'co.in', 'net.in', 'org.in', 'gov.in', 'ac.in',
  'com.sg', 'edu.sg', 'gov.sg',
  'co.kr', 'or.kr', 'go.kr', 'ac.kr',
  'com.mx', 'gob.mx', 'edu.mx',
  'com.tw', 'org.tw', 'edu.tw', 'gov.tw',
  'com.hk', 'org.hk', 'edu.hk', 'gov.hk',
  'co.za', 'org.za', 'gov.za', 'ac.za',
  'github.io', 'gitlab.io', 'pages.dev', 'workers.dev', 'vercel.app',
  'netlify.app', 'web.app', 'firebaseapp.com', 'appspot.com',
  'cloudfront.net', 'azurewebsites.net', 'onrender.com', 'herokuapp.com', 'fly.dev',
]);

const isIpLiteral = h => /^\d+(?:\.\d+){3}$/.test(h) || h.includes(':');
const isLoopbackHost = h => h === 'localhost' || h.endsWith('.localhost') || h === '127.0.0.1' || h === '[::1]';

// Subdomains that commonly serve registrable-domain SSO/login portals.
export const AUTH_PORTAL_SUBDOMAIN_RE = /^(?:accounts?|login|auth|id|sso|signin|portal|dashboard|console|app|myaccount)\./i;

// Canonical identity-provider hosts per registrable domain. Used to bootstrap
// a sibling site (e.g. drive.google.com) from a stored IdP login
// (accounts.google.com) without the caller naming the IdP.
export const CANONICAL_IDP_BY_REG = Object.freeze({
  'google.com': ['accounts.google.com'],
  'live.com': ['login.live.com'],
  'microsoft.com': ['login.microsoft.com', 'account.microsoft.com'],
  'microsoftonline.com': ['login.microsoftonline.com'],
  'apple.com': ['appleid.apple.com'],
  'uspto.gov': ['auth.uspto.gov', 'my.uspto.gov'],
  'yahoo.com': ['login.yahoo.com'],
  'zoho.com': ['accounts.zoho.com'],
  'atlassian.com': ['id.atlassian.com'],
  'okta.com': ['login.okta.com'],
});

// Host name of a site, lower case, no scheme/port/path. Throws a fixed sentence.
export function normalizeSite(site) {
  let s = String(site ?? '').trim().toLowerCase();
  if (!s) throw new Error('Name a site.');
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(s)) {
    let u;
    try { u = new URL(s); } catch { throw new Error('Site must be a host name such as example.com.'); }
    if (!/^https?:$/.test(u.protocol) || u.username || u.password) {
      throw new Error('Site must be a host name such as example.com.');
    }
    s = u.hostname.toLowerCase();
  }
  s = s.replace(/^\.+/, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '').replace(/\.+$/, '');
  if (!NAME_RE.test(s) || s.includes('..') || !/^[a-z0-9.-]+$/.test(s)) throw new Error('Site must be a host name such as example.com.');
  return s;
}

// Parse a site argument that may be a bare domain, subdomain, host:port/path, or
// full http(s) URL. Never echoes input text in error codes.
export function parseSiteInput(rawSite) {
  if (typeof rawSite !== 'string') return { ok: false, code: 'ARGUMENT_INVALID' };
  const trimmed = rawSite.trim();
  if (!trimmed || trimmed.length > 2048 || /[\x00-\x1f\x7f\s]/.test(trimmed)) {
    return { ok: false, code: 'ARGUMENT_INVALID' };
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed) && !/^[A-Za-z0-9.-]+:\d+(?:[/?#]|$)/.test(trimmed)) {
    let u;
    try { u = new URL(trimmed); } catch { return { ok: false, code: 'URL_INVALID' }; }
    if (!/^https?:$/.test(u.protocol) || u.username || u.password) {
      return { ok: false, code: 'URL_INVALID' };
    }
    let host;
    try { host = normalizeSite(u.hostname); } catch { return { ok: false, code: 'URL_INVALID' }; }
    if (u.protocol === 'http:' && !isLoopbackHost(host)) {
      return { ok: false, code: 'URL_NOT_HTTPS' };
    }
    const hasSpecificTarget = Boolean((u.pathname && u.pathname !== '/') || u.search || u.port);
    const impliedUrl = hasSpecificTarget ? `${u.protocol}//${u.host}${u.pathname}${u.search}` : null;
    return { ok: true, host, impliedUrl };
  }
  if (trimmed.includes('@') || trimmed.includes('..')) {
    return { ok: false, code: 'ARGUMENT_INVALID' };
  }
  const withoutHash = trimmed.replace(/#.*$/, '');
  const slashIdx = withoutHash.indexOf('/');
  const qIdx = withoutHash.indexOf('?');
  const splitAt = slashIdx >= 0 && qIdx >= 0 ? Math.min(slashIdx, qIdx) : (slashIdx >= 0 ? slashIdx : qIdx);
  const hostPortPart = splitAt >= 0 ? withoutHash.slice(0, splitAt) : withoutHash;
  const pathQueryPart = splitAt >= 0 ? withoutHash.slice(splitAt) : '';
  const portMatch = /:(\d+)$/.exec(hostPortPart);
  let host;
  try { host = normalizeSite(hostPortPart); } catch { return { ok: false, code: 'ARGUMENT_INVALID' }; }
  let impliedUrl = null;
  if ((pathQueryPart && pathQueryPart !== '/') || (portMatch && isLoopbackHost(host))) {
    const scheme = isLoopbackHost(host) ? 'http' : 'https';
    const normPath = pathQueryPart ? (pathQueryPart.startsWith('/') ? pathQueryPart : `/${pathQueryPart}`) : '/';
    try {
      const u = new URL(`${scheme}://${host}${portMatch ? `:${portMatch[1]}` : ''}${normPath}`);
      impliedUrl = u.href;
    } catch {
      return { ok: false, code: 'URL_INVALID' };
    }
  }
  return { ok: true, host, impliedUrl };
}

// Resolve a normalized non-exact host against stored sites within the same
// registrable domain without ever substituting an unrelated environment or
// disclosing out-of-scope site names.
export function resolveStoredSiteAlias(requestedHost, storedSites, checkScope) {
  const sitesObj = storedSites && typeof storedSites === 'object' ? storedSites : {};
  const hasAccounts = s => Boolean(sitesObj[s]?.accounts?.length);

  // 1. www.<domain> <-> <domain>
  const bare = requestedHost.startsWith('www.') ? requestedHost.slice(4) : null;
  if (bare && hasAccounts(bare)) {
    const v = checkScope(bare);
    if (!v.allowed) return { ok: false, code: v.code };
    return { ok: true, site: bare, requestedSite: requestedHost, impliedHostUrl: null };
  }
  const withWww = !requestedHost.startsWith('www.') ? `www.${requestedHost}` : null;
  if (withWww && hasAccounts(withWww)) {
    const v = checkScope(withWww);
    if (!v.allowed) return { ok: false, code: v.code };
    return { ok: true, site: withWww, requestedSite: requestedHost, impliedHostUrl: null };
  }

  // 2. Stored parent domain within the same registrable domain (e.g. dashboard.stripe.com -> stripe.com)
  const ancestors = Object.keys(sitesObj)
    .filter(s => s !== requestedHost && hasAccounts(s) && hostMatches(requestedHost, s) && sameRegistrableDomain(requestedHost, s))
    .sort((a, b) => b.length - a.length);
  if (ancestors.length > 0) {
    const best = ancestors[0];
    const v = checkScope(best);
    if (!v.allowed) return { ok: false, code: v.code };
    return {
      ok: true,
      site: best,
      requestedSite: requestedHost,
      impliedHostUrl: isLoopbackHost(requestedHost) ? null : `https://${requestedHost}/`,
    };
  }

  // 3. Same registrable domain resolution (bare domain -> single stored subdomain, or single SSO portal subdomain)
  const reg = registrableDomain(requestedHost);
  if (reg && !isIpLiteral(reg)) {
    const allSameReg = Object.keys(sitesObj).filter(s => hasAccounts(s) && registrableDomain(s) === reg);
    const allowedSameReg = [];
    const deniedCodes = [];
    for (const s of allSameReg) {
      const v = checkScope(s);
      if (v.allowed) allowedSameReg.push(s);
      else deniedCodes.push(v.code);
    }
    if (allowedSameReg.length === 1) {
      const only = allowedSameReg[0];
      const requestedIsRoot = requestedHost === reg || requestedHost === `www.${reg}`;
      // Sibling subdomain (e.g. drive.google.com -> mail.google.com): a single
      // stored site in the same registrable domain is unambiguous, so alias to
      // it and let the sign-in chain bootstrap via the canonical IdP. This is
      // the fix for the preflight NO_RECORD that fired before any browser
      // opened when the only stored site was a non-portal sibling.
      if (requestedIsRoot || AUTH_PORTAL_SUBDOMAIN_RE.test(only) || requestedHost.endsWith(`.${reg}`)) {
        return {
          ok: true,
          site: only,
          requestedSite: requestedHost,
          impliedHostUrl: (!requestedIsRoot && !isLoopbackHost(requestedHost)) ? `https://${requestedHost}/` : null,
        };
      }
      return { ok: false, code: 'NO_RECORD', candidateSites: [only] };
    }
    if (allowedSameReg.length > 1) {
      const requestedIsRoot = requestedHost === reg || requestedHost === `www.${reg}`;
      const canonicalHit = (CANONICAL_IDP_BY_REG[reg] || []).find(c => allowedSameReg.includes(c));
      if (canonicalHit && (requestedIsRoot || AUTH_PORTAL_SUBDOMAIN_RE.test(canonicalHit))) {
        return {
          ok: true,
          site: canonicalHit,
          requestedSite: requestedHost,
          impliedHostUrl: (!requestedIsRoot && !isLoopbackHost(requestedHost)) ? `https://${requestedHost}/` : null,
        };
      }
      if (requestedIsRoot) {
        const primaryAuthHits = allowedSameReg.filter(s => /^(?:accounts?|auth|login|signin|sso|id)\./i.test(s));
        if (primaryAuthHits.length === 1) {
          return {
            ok: true,
            site: primaryAuthHits[0],
            requestedSite: requestedHost,
            impliedHostUrl: null,
          };
        }
      }
      return { ok: false, code: 'NO_RECORD', candidateSites: allowedSameReg.sort() };
    }
    if (deniedCodes.length > 0 && (requestedHost === reg || requestedHost === `www.${reg}`)) {
      return { ok: false, code: deniedCodes[0] };
    }
  }

  return { ok: false, code: 'NO_RECORD', candidateSites: [] };
}

export function hostMatches(host, site) {
  const h = String(host || '').toLowerCase().replace(/^\./, '');
  return h === site || h.endsWith('.' + site);
}

// Registrable domain (eTLD+1), or null when `host` is itself a public suffix / bare TLD.
export function registrableDomain(host) {
  const h = String(host || '').trim().toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '');
  if (!h || h.includes('..')) return null;
  if (isIpLiteral(h)) return h;
  const parts = h.split('.');
  if (parts.length < 2) return null;
  if (parts.at(-1) === 'localhost') return parts.slice(-2).join('.');
  const last2 = parts.slice(-2).join('.');
  if (MULTI_PART_SUFFIXES.has(last2)) return parts.length >= 3 ? parts.slice(-3).join('.') : null;
  return last2;
}

export function sameRegistrableDomain(hostA, hostB) {
  const a = registrableDomain(hostA);
  const b = registrableDomain(hostB);
  return Boolean(a && b && a === b);
}

// RFC 6265 cookie scope for a stored site:
//  1. Exact host or subdomain of `site` (e.g. accounts.google.com, sub.accounts.google.com).
//  2. Domain cookie (leading '.' in Firefox/BiDi, e.g. .google.com) on a parent
//     domain within the SAME registrable domain as `site` (never a public suffix,
//     never a host-only parent cookie without leading '.', never another site).
export function cookieMatchesSite(cookieDomain, site) {
  const raw = String(cookieDomain || '').trim().toLowerCase();
  const s = String(site || '').trim().toLowerCase().replace(/^\.+/, '');
  if (!raw || !s) return false;
  if (hostMatches(raw, s)) return true;
  /*COOKIE-SCOPE-GUARD*/
  if (!raw.startsWith('.')) return false;
  const ch = raw.replace(/^\.+/, '');
  if (!ch || !s.endsWith('.' + ch)) return false;
  const reg = registrableDomain(ch);
  return Boolean(reg && reg === registrableDomain(s));
}

// Does a pattern in a policy list cover this site? '*' covers everything; a
// listed domain covers itself and its sub-domains.
export function listCovers(list, site) {
  return (list || []).some(s => s === '*' || s === site || site.endsWith('.' + s));
}
