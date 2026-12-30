// Accounts: one site can hold any number of accounts, each with its own
// session, login and one-time-code secret. An account is named by a LABEL: the
// login username/email the site shows, or the signed-in identity the site
// itself reports. Labels are identifiers, never secret values; the vault shows
// them so a caller can say which account it means, and never guesses one.
//
// Store document, schema 2:
//   { schema: 2,
//     sites: { <site>: { site, checkUrl?, marker?, accounts: [ <account> ] } },
//     exports: [ { site, account, dir, at } ],
//     ...any other top-level keys are kept as they are (serviceCredentials) }
//   <account> = { account, ref, labelFrom, siteIdentity?, sessionVerified,
//                 cookies?, login?, passkey?, totp?, marker?, createdAt,
//                 capturedAt?, refreshedAt?, source, migratedFrom? }
// labelFrom: 'saved_login' (a saved username), 'site_identity' (read from the
// site, e.g. GitHub's dotcom_user cookie), 'admin' (named by the capture call),
// 'none' (nothing identified the account; label is PLACEHOLDER).
import crypto from 'node:crypto';
import { hostMatches, registrableDomain, sameRegistrableDomain } from './names.js';

export const SCHEMA = 2;
export const PLACEHOLDER = 'unidentified';

// Printable, trimmed, 1-200 characters. Usernames and e-mail addresses fit.
export const LABEL_RE = /^[^\x00-\x1f\x7f]{1,200}$/;
export function validLabel(s) { return typeof s === 'string' && LABEL_RE.test(s) && s.trim() === s; }
export const labelKey = s => String(s).normalize('NFKC').toLowerCase();
export const sameLabel = (a, b) => typeof a === 'string' && typeof b === 'string' && labelKey(a) === labelKey(b);

export const newRef = () => crypto.randomBytes(6).toString('hex');

// Sites that report who is signed in through a cookie. Only these are trusted
// to identify a session; everywhere else the caller names the account.
// `signedIn` names a cookie whose value says whether the session is signed in.
// `usernameIsIdentity`: a saved login username that is not an e-mail address
// is the account name the site reports (GitHub signs in by handle or e-mail).
export const IDENTITY = Object.freeze({
  'github.com': { cookie: 'dotcom_user', signedIn: { cookie: 'logged_in', value: 'yes' }, usernameIsIdentity: true },
});

function detectorFor(site) {
  for (const [domain, d] of Object.entries(IDENTITY)) if (site === domain || site.endsWith('.' + domain)) return { domain, ...d };
  return null;
}

// { known:false } when the site does not expose an identity, or these cookies
// do not show it (a sub-domain capture may not carry the parent's cookies);
// { known:true, signedIn:false } when the site's own flag says signed out;
// { known:true, signedIn:true, account } when it names the signed-in account.
export function detectIdentity(site, cookies = []) {
  const d = detectorFor(site);
  if (!d) return { known: false };
  const find = name => cookies.find(c => c && c.name === name && hostMatches(c.domain, d.domain) && (!c.expiresMs || c.expiresMs > Date.now()));
  const flag = find(d.signedIn.cookie);
  if (!flag) return { known: false };
  if (flag.value !== d.signedIn.value) return { known: true, signedIn: false };
  const who = find(d.cookie);
  if (!who || !validLabel(who.value)) return { known: false };
  return { known: true, signedIn: true, account: who.value };
}

// Cookies whose value is the site's public account name, not a credential.
export function isIdentityCookie(site, cookie) {
  const d = detectorFor(site);
  return Boolean(d && cookie && cookie.name === d.cookie && hostMatches(cookie.domain, d.domain));
}

const DOMAIN_COOKIE_VALUE_RE = /^\.?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

// Cookies whose value is solely the site's or cookie's own public hostname or
// registrable parent domain (for example, domain-probe cookies whose value is
// `.example.test`). They carry no secret material and must not cause public site
// names in tool output to be falsely withheld.
export function isDomainCookie(site, cookie) {
  if (!cookie || typeof cookie.value !== 'string') return false;
  const raw = cookie.value.trim().toLowerCase();
  if (!DOMAIN_COOKIE_VALUE_RE.test(raw)) return false;
  const bare = raw.replace(/^\.+/, '');
  if (!registrableDomain(bare)) return false;
  const normSite = typeof site === 'string' ? site.trim().toLowerCase().replace(/^\.+/, '') : '';
  const normDomain = typeof cookie.domain === 'string' ? cookie.domain.trim().toLowerCase().replace(/^\.+/, '') : '';
  if (normDomain && (bare === normDomain || (sameRegistrableDomain(normDomain, bare) && hostMatches(normDomain, bare)))) return true;
  if (normSite && (bare === normSite || (sameRegistrableDomain(normSite, bare) && hostMatches(normSite, bare)))) return true;
  return false;
}

export const emptyDoc = () => ({ schema: SCHEMA, sites: {}, exports: [] });

export function findAccount(entry, label) {
  return (entry?.accounts || []).find(a => sameLabel(a.account, label)) || null;
}

// Does this account answer to `identity` (its label or the identity the site reported)?
export const answersTo = (acc, identity) => sameLabel(acc.account, identity) || sameLabel(acc.siteIdentity, identity);

// The account name the site would report for this account, when known.
export function identityOf(site, acc) {
  if (acc.siteIdentity) return acc.siteIdentity;
  if (acc.labelFrom === 'site_identity') return acc.account;
  const u = acc.login?.username;
  if (detectorFor(site)?.usernameIsIdentity && validLabel(u) && !u.includes('@')) return u;
  return null;
}

// Would storing a session the site reports as `identity` on `acc` put another
// account's session there? True when acc is known to be someone else, or when
// another stored account on the site is that identity.
export function belongsElsewhere(site, entry, acc, identity) {
  const own = identityOf(site, acc);
  if (own && !sameLabel(own, identity)) return true;
  return (entry?.accounts || []).some(a => a !== acc && (answersTo(a, identity) || sameLabel(identityOf(site, a), identity)));
}

export function validPasskey(pk) {
  return Boolean(
    pk && typeof pk === 'object' && !Array.isArray(pk)
    && typeof pk.pkcs8 === 'string' && pk.pkcs8.trim().length > 0
    && typeof pk.credentialId === 'string' && pk.credentialId.trim().length > 0
    && typeof pk.rpId === 'string' && pk.rpId.trim().length > 0,
  );
}

const IDENTITY_ATTRS = new Set([
  'title', 'aria-label', 'alt', 'data-email', 'data-user', 'data-username',
  'data-account', 'data-login', 'data-identity', 'data-handle',
]);
const EMAIL_VALUE_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const ATTR_SELECTOR_RE = /\[(\s*[A-Za-z_][\w-]*\s*)([~|^$*]?=)\s*(["'])((?:\\.|(?!\3).)*)\3(\s*(?:[iIsS])?\s*)\]/g;

function unescapeCssString(s) {
  return String(s).replace(/\\(.)/g, '$1');
}

function escapeCssDoubleQuoted(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

// Resolve an effective signed-in CSS marker and foreign-account mismatch check
// for `acc` on `entry`. A site-level `entry.marker` is often recorded while one
// account is signed in (for example `#chat-account-button[title="userA@..."]`).
// When queried for `userB@...`, substituting `userB@...` lets `userB` match its
// own signed-in DOM while `check` catches a page actually signed in as `userA`.
export function resolveAccountMarker(entry, acc) {
  const raw = (typeof acc?.marker === 'string' && acc.marker.trim())
    ? acc.marker.trim()
    : (typeof entry?.marker === 'string' ? entry.marker.trim() : '');
  if (!raw) return { marker: '', check: null };

  const expected = [
    acc?.siteIdentity,
    validLabel(acc?.login?.username) ? acc.login.username : null,
    acc?.account && acc.account !== PLACEHOLDER ? acc.account : null,
  ].find(v => typeof v === 'string' && v.trim()) || null;
  if (!expected) return { marker: raw, check: null };

  const known = [];
  const others = new Set();
  for (const a of entry?.accounts || []) {
    const isTarget = a === acc || (acc?.account && sameLabel(a.account, acc.account));
    for (const cand of [a.siteIdentity, validLabel(a.login?.username) ? a.login.username : null, a.account !== PLACEHOLDER ? a.account : null]) {
      if (!cand) continue;
      known.push(cand);
      if (!isTarget && !sameLabel(cand, expected)) others.add(labelKey(cand));
    }
  }

  let check = null;
  let substituted = false;
  let matchIndex = -1;
  const matches = [...raw.matchAll(ATTR_SELECTOR_RE)];
  if (!matches.length) return { marker: raw, check: null };

  const rebuilt = raw.replace(ATTR_SELECTOR_RE, (full, rawAttr, op, _quote, escapedVal, flags) => {
    matchIndex++;
    const attr = rawAttr.trim().toLowerCase();
    const val = unescapeCssString(escapedVal);
    const idAttr = IDENTITY_ATTRS.has(attr);
    const exactKnown = known.find(k => sameLabel(val, k)) || null;
    const bothEmails = EMAIL_VALUE_RE.test(val.trim()) && EMAIL_VALUE_RE.test(expected.trim());
    if ((idAttr && (exactKnown || bothEmails)) || (exactKnown && val.includes('@'))) {
      substituted = true;
      if (!check && op === '=') {
        const idx = matchIndex;
        let cur = -1;
        const baseSelector = raw.replace(ATTR_SELECTOR_RE, (f2, a2) => (++cur === idx ? `[${a2.trim()}]` : f2));
        if (!sameLabel(val, expected)) others.add(labelKey(val));
        check = {
          baseSelector,
          attr: rawAttr.trim(),
          expected,
          expectEmail: EMAIL_VALUE_RE.test(expected.trim()),
          otherValues: [...others],
        };
      }
      return `[${rawAttr}${op}"${escapeCssDoubleQuoted(expected)}"${flags}]`;
    }
    if (idAttr) {
      const embedded = known
        .filter(k => k.length >= 3 && (k.includes('@') || op !== '='))
        .sort((a, b) => b.length - a.length)
        .find(k => val.toLowerCase().includes(k.toLowerCase()));
      if (embedded) {
        substituted = true;
        const pos = val.toLowerCase().indexOf(embedded.toLowerCase());
        const nextVal = val.slice(0, pos) + expected + val.slice(pos + embedded.length);
        return `[${rawAttr}${op}"${escapeCssDoubleQuoted(nextVal)}"${flags}]`;
      }
    }
    return full;
  });

  return { marker: substituted ? rebuilt : raw, check };
}

export function kindsOf(acc) {
  const has = [];
  if (acc.cookies?.length || acc.inlineSession) has.push('session');
  if (acc.login) has.push('login');
  if (validPasskey(acc.passkey)) has.push('passkey');
  if (acc.totp) has.push('totp');
  return has;
}

// ---- schema 1 -> 2 ----------------------------------------------------------
// Each schema-1 record (one per site) becomes accounts. It becomes TWO only
// when the record itself held two identities: a saved login for one user and a
// session the site says belongs to another. Every value is carried over.
export function migrateV1(doc, now = new Date().toISOString()) {
  const out = { ...doc, schema: SCHEMA, sites: {}, exports: [] };
  delete out.records;
  const report = { records: 0, accounts: 0, split: [], placeholder: [] };
  const sessionHolder = {};
  for (const [site, rec] of Object.entries(doc.records || {})) {
    report.records++;
    const entry = { site };
    if (rec.checkUrl) entry.checkUrl = rec.checkUrl;
    if (rec.marker) entry.marker = rec.marker;
    const base = { source: rec.source || 'firefox', createdAt: rec.createdAt || now, migratedFrom: 'schema1' };
    for (const k of ['capturedAt', 'refreshedAt']) if (rec[k]) base[k] = rec[k];
    const username = rec.login && validLabel(rec.login.username) ? rec.login.username : null;
    const id = rec.cookies?.length ? detectIdentity(site, rec.cookies) : { known: false };
    const seen = id.known && id.signedIn ? id.account : null;
    const accounts = [];
    if (seen && username && !sameLabel(seen, username)) {
      accounts.push({ account: username, ref: newRef(), labelFrom: 'saved_login', sessionVerified: false, ...base, login: rec.login, ...(rec.passkey ? { passkey: rec.passkey } : {}), ...(rec.totp ? { totp: rec.totp } : {}) });
      accounts.push({ account: seen, ref: newRef(), labelFrom: 'site_identity', siteIdentity: seen, sessionVerified: true, ...base, cookies: rec.cookies });
      report.split.push(site);
    } else {
      const label = username || seen || PLACEHOLDER;
      const acc = { account: label, ref: newRef(), labelFrom: username ? 'saved_login' : seen ? 'site_identity' : 'none', sessionVerified: Boolean(seen), ...base };
      if (seen) acc.siteIdentity = seen;
      if (rec.cookies) acc.cookies = rec.cookies;
      if (rec.login) acc.login = rec.login;
      if (rec.passkey) acc.passkey = rec.passkey;
      if (rec.totp) acc.totp = rec.totp;
      if (!username && !seen) report.placeholder.push(site);
      accounts.push(acc);
    }
    entry.accounts = accounts;
    out.sites[site] = entry;
    report.accounts += accounts.length;
    sessionHolder[site] = (accounts.find(a => a.cookies?.length) || accounts[0]).account;
  }
  out.exports = (doc.exports || []).map(e => ({ ...e, account: e.account ?? sessionHolder[e.site] ?? null }));
  out.migration = { from: 1, at: now, records: report.records, accounts: report.accounts };
  return { data: out, report };
}

// ---- schema 2 -> 1 (rollback to 0.1.1 only) ---------------------------------
// Schema 1 holds one login and one session per site. Accounts carried over
// from schema 1 come first, so a migrated store goes back exactly as it was;
// any further accounts on a site are dropped from the schema-1 copy and
// counted (the caller keeps the full schema-2 file as a backup).
export function downgradeToV1(doc) {
  const out = { ...doc, records: {}, exports: [] };
  for (const k of ['schema', 'sites', 'migration']) delete out[k];
  const report = { sites: 0, accountsDropped: 0, sitesWithDroppedAccounts: [] };
  for (const [site, entry] of Object.entries(doc.sites || {})) {
    const accs = [...(entry.accounts || [])].sort((a, b) => (b.migratedFrom ? 1 : 0) - (a.migratedFrom ? 1 : 0)
      || String(b.capturedAt || b.createdAt || '').localeCompare(String(a.capturedAt || a.createdAt || '')));
    if (!accs.length) continue;
    report.sites++;
    const withLogin = accs.find(a => a.login);
    const withSession = accs.find(a => a.cookies?.length);
    const used = new Set([withLogin, withSession].filter(Boolean));
    if (!used.size) used.add(accs[0]);
    const first = [...used][0];
    const rec = { site, createdAt: first.createdAt, source: first.source || 'firefox' };
    const withCookieList = withSession || [...used].find(a => Array.isArray(a.cookies));
    if (withCookieList) rec.cookies = withCookieList.cookies;
    if (withLogin) rec.login = withLogin.login;
    const withPasskey = withLogin?.passkey ? withLogin : accs.find(a => a.passkey && used.has(a));
    if (withPasskey) rec.passkey = withPasskey.passkey;
    const withTotp = withLogin?.totp ? withLogin : accs.find(a => a.totp && used.has(a));
    if (withTotp) rec.totp = withTotp.totp;
    const cap = [...used].map(a => a.capturedAt).filter(Boolean).sort().at(-1); if (cap) rec.capturedAt = cap;
    const ref = [...used].map(a => a.refreshedAt).filter(Boolean).sort().at(-1); if (ref) rec.refreshedAt = ref;
    if (entry.checkUrl) rec.checkUrl = entry.checkUrl;
    if (entry.marker) rec.marker = entry.marker;
    out.records[site] = rec;
    const dropped = accs.filter(a => !used.has(a)).length;
    if (dropped) { report.accountsDropped += dropped; report.sitesWithDroppedAccounts.push(site); }
  }
  out.exports = (doc.exports || []).map(({ account, ...e }) => e);
  return { data: out, report };
}
