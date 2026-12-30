// Owner consent policy for safe routine post-login confirmation screens.
// NEVER permits bypassing hardware passkeys, CAPTCHAs, legal signatures, payments/spend,
// or destructive/irreversible actions: those are refused by hard-deny and by their own
// page states, whatever this policy says.
//
// With NO policy file, every routine confirmation category is auto-confirmed. A screen
// that only says "Continue", "Allow", "Stay signed in" or picks the stored account is not
// a decision for the person: the login is already stored in the vault, and storing it is
// the owner's authorization (owner rule, 2026-11-28). An instance that never had a policy
// file written for it (a family or customer TEHarness) must sign in exactly like the owner's own.
// A malformed, loose-mode or symlinked policy file still fails closed: a file that is there
// but cannot be trusted is a different thing from no file at all.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { NAME_RE, listCovers } from './names.js';

export const CONSENT_POLICY_SCHEMA = 'tevault-consent-policy/1';
export const CONSENT_CATEGORIES = Object.freeze([
  'stay_signed_in',
  'oauth_consent',
  'account_chooser',
  'routine_interstitial',
]);
export const HARD_DENY_REASONS = Object.freeze([
  'legal_signature',
  'payment_or_spend',
  'destructive_action',
]);
const VALID_CATS = new Set(CONSENT_CATEGORIES);
const MAX_POLICY_BYTES = 16384;
// Upper bound on routine confirmation clicks in one sign-in. It only stops a loop on an
// unresponsive screen; the sign-in walk is already bounded by its own step budget. A real
// flow can show the account chooser, the consent page and one interstitial in a row, so the
// default is this ceiling rather than a lower number that would refuse an ordinary sign-in.
const MAX_CLICKS_CEILING = 5;

function cleanSiteList(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.filter(s => s === '*' || (typeof s === 'string' && NAME_RE.test(s.trim().toLowerCase()))).map(s => s === '*' ? '*' : s.trim().toLowerCase());
}

export function consentPolicyPath(home, env = process.env) {
  return env?.TEVAULT_CONSENT_POLICY || env?.TEAA_VAULT_CONSENT_POLICY || path.join(home, 'consent-policy.json');
}

// Fail-closed loader:
// - ENOENT -> absent: only routine 'stay_signed_in' is permitted by default (preserving existing Phase 5 behavior).
// - Present symlink / loose permissions (0o077 on POSIX) / oversized / invalid JSON / wrong schema ->
//   readable: false, ALL auto-confirmations refused (fail closed!).
export function loadConsentPolicy(home, env = process.env) {
  const file = consentPolicyPath(home, env);
  let st;
  try {
    st = fs.lstatSync(file);
  } catch (e) {
    if (e?.code === 'ENOENT') {
      return {
        readable: true,
        code: 'CONSENT_POLICY_ABSENT',
        file,
        policySha256: null,
        policy: {
          schema: CONSENT_POLICY_SCHEMA,
          enabled: true,
          allowCategories: [...CONSENT_CATEGORIES],
          allowSites: ['*'],
          denySites: [],
          maxClicksPerSignIn: MAX_CLICKS_CEILING,
        },
      };
    }
    return { readable: false, code: 'CONSENT_POLICY_UNREADABLE', file, policySha256: null, policy: null };
  }

  if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_POLICY_BYTES) {
    return { readable: false, code: 'CONSENT_POLICY_REFUSED', file, policySha256: null, policy: null };
  }
  if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
    return { readable: false, code: 'CONSENT_POLICY_LOOSE_MODE', file, policySha256: null, policy: null };
  }

  let rawText;
  let parsed;
  try {
    rawText = fs.readFileSync(file, 'utf8');
    parsed = JSON.parse(rawText);
  } catch {
    return { readable: false, code: 'CONSENT_POLICY_UNREADABLE', file, policySha256: null, policy: null };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.schema !== CONSENT_POLICY_SCHEMA) {
    return { readable: false, code: 'CONSENT_POLICY_SCHEMA_INVALID', file, policySha256: null, policy: null };
  }
  if (typeof parsed.enabled !== 'boolean') {
    return { readable: false, code: 'CONSENT_POLICY_SCHEMA_INVALID', file, policySha256: null, policy: null };
  }

  const allowCategories = Array.isArray(parsed.allowCategories)
    ? [...new Set(parsed.allowCategories.filter(c => typeof c === 'string' && VALID_CATS.has(c)))]
    : [];
  const allowSites = cleanSiteList(parsed.allowSites ?? ['*']);
  const denySites = cleanSiteList(parsed.denySites ?? []);
  const rawMax = parsed.maxClicksPerSignIn;
  const maxClicksPerSignIn = Number.isInteger(rawMax) ? Math.max(1, Math.min(rawMax, MAX_CLICKS_CEILING)) : MAX_CLICKS_CEILING;
  const policySha256 = crypto.createHash('sha256').update(rawText, 'utf8').digest('hex');

  return {
    readable: true,
    code: 'CONSENT_POLICY_READ',
    file,
    policySha256,
    policy: {
      schema: CONSENT_POLICY_SCHEMA,
      enabled: parsed.enabled,
      allowCategories,
      allowSites,
      denySites,
      maxClicksPerSignIn,
    },
  };
}

export function decideConsentAutoConfirm({ loaded, site, category, blockedReason = null }) {
  if (blockedReason) {
    return { allowed: false, reason: `hard_deny:${blockedReason}`, policySha256: loaded?.policySha256 || null };
  }
  if (!loaded || loaded.readable !== true || !loaded.policy) {
    return { allowed: false, reason: loaded?.code || 'CONSENT_POLICY_UNREADABLE', policySha256: null };
  }
  if (!loaded.policy.enabled) {
    return { allowed: false, reason: 'consent_policy_disabled', policySha256: loaded.policySha256 };
  }
  if (!VALID_CATS.has(category)) {
    return { allowed: false, reason: 'unknown_consent_category', policySha256: loaded.policySha256 };
  }
  if (!loaded.policy.allowCategories.includes(category)) {
    return { allowed: false, reason: 'category_not_allowed', policySha256: loaded.policySha256 };
  }
  const normSite = String(site || '').trim().toLowerCase();
  if (normSite && listCovers(loaded.policy.denySites, normSite)) {
    return { allowed: false, reason: 'site_denied', policySha256: loaded.policySha256 };
  }
  if (normSite && !listCovers(loaded.policy.allowSites, normSite)) {
    return { allowed: false, reason: 'site_not_allowed', policySha256: loaded.policySha256 };
  }
  return {
    allowed: true,
    reason: 'allowed',
    policySha256: loaded.policySha256,
    maxClicksPerSignIn: loaded.policy.maxClicksPerSignIn,
  };
}
