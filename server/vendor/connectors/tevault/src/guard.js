// The no-value-leak guard. Every tool result passes through guardOutput()
// before it is returned, and there is no other way out of the vault.
//
// Two fences, both structural:
//  1. SHAPE. Each tool has a fixed set of answer keys (the way 1.0.50's
//     NAME_ANSWER_KEYS pins vaultRecordNames). A key outside the set is a fault
//     in this program; the result is withheld and the surplus key is not named
//     with its content. There is no field for a value, prefix, preview or
//     length, so none can be added without editing this table on purpose.
//  2. CONTENT. Every string in the result is compared against every secret the
//     vault holds. A hit (page address that embeds a session id, a browser
//     message that echoes typed text) withholds the whole result. The check
//     names no value and no length.
//
// A withheld result is a refusal with a fixed code, never a partial answer.
//
// Account labels (0.2.0). The label fields ('label', 'labels') may show an
// account's label or the identity its site reported, and only a label that is
// actually stored and carries no credential value (Store.accountLabels). A
// username anywhere else is still withheld, as in 0.1.x.

export const OUTPUT_KEYS = Object.freeze({
  vault_signup_profile: ['ok', 'code', 'action', 'configured', 'default_email', 'fallback_emails', 'full_name', 'phone', 'credential_mode', 'standard_ready', 'next_action', 'detail'],
  vault_discover_account: ['ok', 'code', 'site', 'requested_site', 'candidate_sites', 'target_url', 'matched', 'label', 'labels', 'probed', 'state', 'session_captured', 'profile_dir', 'contains', 'next_action', 'next_call', 'detail'],
  vault_provision_login: ['ok', 'code', 'site', 'requested_site', 'label', 'verified', 'state', 'needs', 'session_captured', 'page_title', 'prompt_excerpt', 'detail', 'next_action', 'next_call'],
  vault_save_card: ['ok', 'code', 'site', 'ref', 'saved', 'submitted', 'detail', 'next_action'],
  vault_remove_card: ['ok', 'code', 'site', 'ref', 'removed', 'detail', 'next_action'],
  vault_fill_card: ['ok', 'code', 'site', 'ref', 'field', 'filled', 'submitted', 'detail', 'next_action', 'labels', 'choices'],
  vault_card_inventory: ['ok','code','detail','providerId'],
  vault_list: ['cardInventory', 'cards', 'ok', 'code', 'readable', 'detail', 'sites', 'requested_site', 'labels', 'next_action'],
  vault_login_status: ['ok', 'code', 'site', 'requested_site', 'candidate_sites', 'label', 'labels', 'choices', 'has', 'stored', 'preferred_method', 'last_successful_method', 'probe', 'page_state', 'page_title', 'prompt_excerpt', 'recovery_options', 'results', 'next_action', 'detail'],
  vault_sign_in: ['ok', 'code', 'site', 'requested_site', 'candidate_sites', 'sso_site', 'label', 'labels', 'choices', 'state', 'via', 'preferred_method', 'last_successful_method', 'auth_resolution', 'needs', 'window_opened', 'window_id', 'display', 'page', 'page_title', 'prompt_excerpt', 'recovery_options', 'passkey_pending', 'capture', 'login_captured', 'next_action', 'next_call', 'detail'],
  vault_ensure_auth: ['ok', 'code', 'site', 'requested_site', 'candidate_sites', 'sso_site', 'target_url', 'matched', 'probed', 'label', 'labels', 'choices', 'state', 'via', 'preferred_method', 'last_successful_method', 'auth_resolution', 'needs', 'has', 'session_captured', 'consent_policy_active', 'steps', 'window_opened', 'window_id', 'display', 'page', 'page_title', 'prompt_excerpt', 'recovery_options', 'passkey_pending', 'person_capture', 'capture', 'login_captured', 'profile_dir', 'contains', 'next_action', 'next_call', 'detail'],
  vault_fill: ['ok', 'code', 'site', 'requested_site', 'candidate_sites', 'label', 'labels', 'choices', 'field', 'filled', 'submitted', 'next_action', 'next_call', 'detail'],
  vault_export_profile: ['ok', 'code', 'site', 'requested_site', 'candidate_sites', 'label', 'labels', 'choices', 'state', 'auth_resolution', 'needs', 'window_opened', 'window_id', 'display', 'page_title', 'prompt_excerpt', 'recovery_options', 'passkey_pending', 'profile_dir', 'contains', 'next_action', 'detail'],
  vault_capture: ['ok', 'code', 'results', 'next_action', 'detail'],
  vault_grant: ['ok', 'code', 'site', 'principal', 'until', 'next_action', 'detail'],
  vault_revoke: ['ok', 'code', 'site', 'scope', 'sessions_closed', 'exports_deleted', 'next_action', 'detail'],
  vault_remove: ['ok', 'code', 'site', 'label', 'labels', 'choices', 'removed', 'next_action', 'detail'],
  vault_save_login: ['ok', 'code', 'site', 'label', 'saved', 'readback', 'next_action', 'detail'],
  vault_spend_policy: ['ok', 'code', 'action', 'configured', 'readable', 'policy', 'monthUtc', 'monthSpentCents', 'monthRemainingCents', 'pendingApprovals', 'recentApprovals', 'recentLedger', 'detail', 'next_action'],
  vault_spend_authorize: ['ok', 'code', 'state', 'via', 'site', 'origin', 'grant_id', 'approval_id', 'card_ref', 'amount_cents', 'scopes', 'expires_at', 'detail', 'next_action'],
  vault_oauth_connect: ['ok', 'code', 'state', 'reused', 'handle', 'pending_id', 'approval_id', 'grant_id', 'site', 'origin', 'scopes', 'mcp_endpoint', 'amount_cents', 'expires_at', 'secret_exposed', 'detail', 'next_action'],
  vault_mcp_call: ['ok', 'code', 'handle', 'site', 'http_status', 'mcp_result', 'mcp_error', 'secret_exposed', 'detail', 'next_action'],
  vault_approval_resolve: ['ok', 'code', 'decision', 'alreadyResolved', 'approval', 'detail', 'next_action'],
  vault_x402_wallet: ['ok', 'code', 'action', 'ref', 'address', 'network', 'asset', 'label', 'wallets', 'saved', 'removed', 'secret_exposed', 'detail', 'next_action'],
  vault_x402_pay: ['ok', 'code', 'state', 'site', 'origin', 'http_status', 'charged_cents', 'requested_cents', 'max_amount_cents', 'grant_id', 'approval_id', 'expires_at', 'via', 'wallet_ref', 'network', 'response_json', 'secret_exposed', 'detail', 'next_action'],
  vault_pay_checkout: ['ok', 'code', 'state', 'site', 'origin', 'card_ref', 'grant_id', 'approval_id', 'expires_at', 'via', 'expected_amount_cents', 'verified_page_cents', 'submitted', 'card_exposed', 'detail', 'next_action'],
});

// Keys whose strings are vault-owned directory paths, not caller-supplied hostnames.
const NAME_KEYS = new Set(['profile_dir', 'window_id']);
// Keys whose strings are account labels; checked against the stored labels.
// (Named label/labels: the shape fence keeps any key containing "count" out.)
export const ACCOUNT_KEYS = new Set(['label', 'labels', 'account', 'sso_account', 'default_email', 'fallback_emails']);
const PROFILE_SAFE_KEYS = new Set(['full_name', 'phone', 'target_url', 'url']);
export const SITE_KEYS = new Set(['site', 'requested_site', 'candidate_sites', 'sso_site']);

export function withheld(tool) {
  return {
    ok: false,
    code: 'VAULT_OUTPUT_WITHHELD',
    detail: 'This answer was withheld because it would have carried something stored in the vault. Nothing was changed by the guard; check the audit log.',
  };
}

function* leaves(value, key = '') {
  if (typeof value === 'string') { yield [key, value]; return; }
  if (Array.isArray(value)) { for (const v of value) yield* leaves(v, key); return; }
  if (value && typeof value === 'object') { for (const [k, v] of Object.entries(value)) yield* leaves(v, k); }
}

// Secrets shorter than this are not matched: a 3-character cookie value would
// match unrelated words. Cookie values and passwords below it are not
// protected by this fence (see COMPARISON.md, limits).
export const MIN_MATCH = 6;

const FIXED_ENUM_SAFE_KEYS = new Set([
  'code', 'state', 'via', 'auth_resolution', 'needs', 'has', 'steps',
  'next_action', 'kind', 'label_from', 'probe', 'scope', 'contains', 'field',
  'action', 'credential_mode', 'status', 'capture',
]);
function isVaultGeneratedToken(key, value) {
  if (typeof value !== 'string') return false;
  if (key === 'ref' && (/^card_[a-f0-9]{32}$/.test(value) || /^[a-f0-9]{12}$/.test(value))) return true;
  if (key === 'providerId' && /^[a-f0-9]{64}$/.test(value)) return true;
  if (key === 'window_id' && /^0x[0-9a-f]+$/i.test(value)) return true;
  if (key === 'until' && /^\d{4}-\d{2}-\d{2}T[0-9:.+-]+Z?$/i.test(value)) return true;
  if (FIXED_ENUM_SAFE_KEYS.has(key) && /^[A-Za-z0-9_:-]{1,64}$/.test(value)) return true;
  return false;
}

export function findLeak(result, secrets, labels = new Set()) {
  /*LEAK-GUARD*/
  const list = [...secrets].filter(s => typeof s === 'string' && s.length >= MIN_MATCH);
  if (!list.length) return false;
  const allowedSites = !(labels instanceof Set) && labels?.allowedSites instanceof Set ? labels.allowedSites : new Set();
  const fixedTexts = !(labels instanceof Set) && labels?.fixedTexts instanceof Set ? labels.fixedTexts : null;
  const hardSet = !(labels instanceof Set) && labels?.hardSecrets instanceof Set ? labels.hardSecrets : null;
  const nonCardHardSet = !(labels instanceof Set) && labels?.nonCardHardSecrets instanceof Set ? labels.nonCardHardSecrets : hardSet;
  if (!(labels instanceof Set)) labels = labels?.allowedAccounts instanceof Set ? labels.allowedAccounts : new Set();
  const prepared = list.map(s => ({ lower: s.toLowerCase(), encLower: encodeURIComponent(s).toLowerCase(), isPan: /^[0-9]{12,19}$/.test(s) }));
  const panPrepared = prepared.filter(p => p.isPan);
  const hardPrepared = hardSet
    ? [...hardSet].filter(s => typeof s === 'string' && s.length >= MIN_MATCH).map(s => ({ lower: s.toLowerCase(), encLower: encodeURIComponent(s).toLowerCase() }))
    : null;
  const nonCardHardPrepared = nonCardHardSet
    ? [...nonCardHardSet].filter(s => typeof s === 'string' && s.length >= MIN_MATCH).map(s => ({ lower: s.toLowerCase(), encLower: encodeURIComponent(s).toLowerCase() }))
    : hardPrepared;
  for (const [key, text] of leaves(result)) {
    if (ACCOUNT_KEYS.has(key) && labels.has(text)) continue;
    if (SITE_KEYS.has(key)) {
      if (allowedSites.has(text)) continue;
      if (hardPrepared && typeof text === 'string' && /^[a-z0-9.-]+$/i.test(text)) {
        const lowSite = text.toLowerCase();
        if (hardPrepared.some(p => lowSite.includes(p.lower) || lowSite.includes(p.encLower))) return true;
        continue;
      }
    }
    // The page's hostname (page.host) says where the browser is, like a site field above. A login username that is
    // part of a hostname (a brand name inside its own domain: 'toolsenabled' in toolsenabled.ai) is not an echo of
    // typed text, so only real credential values withhold here. A username in the path, a title or any other text
    // still withholds.
    if (key === 'host' && hardPrepared && typeof text === 'string' && /^[a-z0-9.-]*$/i.test(text)) {
      const lowHost = text.toLowerCase();
      if (hardPrepared.some(p => lowHost.includes(p.lower) || lowHost.includes(p.encLower))) return true;
      continue;
    }
    const lower = text.toLowerCase();
    // The vault's own fixed explanation (detail) is written in this program and never taken from a page, so a login
    // username that is an ordinary word in it ('support' in "No supported browser ...") is not an echo of typed
    // text. Without this the real error code was replaced by VAULT_OUTPUT_WITHHELD. Real credentials still withhold.
    if (key === 'detail' && fixedTexts && hardPrepared && fixedTexts.has(text)) {
      if (hardPrepared.some(p => lower.includes(p.lower) || lower.includes(p.encLower))) return true;
      continue;
    }
    if (key && isVaultGeneratedToken(key, text)) {
      for (const p of panPrepared) if (lower.includes(p.lower) || lower.includes(p.encLower)) return true;
      continue;
    }
    if (PROFILE_SAFE_KEYS.has(key) && typeof text === 'string') {
      for (const p of panPrepared) if (lower.includes(p.lower) || lower.includes(p.encLower)) return true;
      if (nonCardHardPrepared && nonCardHardPrepared.some(p => lower.includes(p.lower) || lower.includes(p.encLower))) return true;
      continue;
    }
    if (NAME_KEYS.has(key) && typeof text === 'string' && /^[A-Za-z0-9_.:/-]*$/.test(text) && !prepared.some(p => p.lower === lower)) continue;
    for (const p of prepared) if (lower.includes(p.lower) || lower.includes(p.encLower)) return true;
  }
  return false;
}

export function shapeOk(tool, result) {
  const allowed = OUTPUT_KEYS[tool];
  if (!allowed || !result || typeof result !== 'object' || Array.isArray(result)) return false;
  if (result.providerId !== undefined && (typeof result.providerId !== 'string' || !/^[a-f0-9]{64}$/.test(result.providerId))) return false;
  if (result.cardInventory !== undefined) {
    const c = result.cardInventory;
    if (!c || typeof c !== 'object' || Array.isArray(c)
      || Object.keys(c).sort().join(',') !== 'complete,dropped,filtered,malformed,readErrors,total,version'
      || c.version !== 1 || typeof c.complete !== 'boolean'
      || ['total','malformed','filtered','dropped','readErrors'].some(k => !Number.isSafeInteger(c[k]) || c[k] < 0)) return false;
  }
  if (result.cards !== undefined && (!Array.isArray(result.cards) || result.cards.some(c =>
    !c || typeof c !== 'object' || Array.isArray(c)
    || Object.keys(c).sort().join(',') !== 'kind,ref,site'
    || c.kind !== 'payment_card' || typeof c.ref !== 'string' || !/^card_[a-f0-9]{32}$/.test(c.ref)
    || (c.site !== '*' && (typeof c.site !== 'string' || !/^[a-z0-9.-]+$/.test(c.site)))))) return false;
  // Person capture fields: fixed booleans and one fixed word, never free text.
  if (result.person_capture !== undefined && typeof result.person_capture !== 'boolean') return false;
  if (result.login_captured !== undefined && typeof result.login_captured !== 'boolean') return false;
  if (result.capture !== undefined && result.capture !== 'waiting_for_person') return false;
  if (result.recovery_options !== undefined) {
    const validRecovery = new Set(['passkey', 'password', 'totp', 'sms', 'email', 'push']);
    if (!Array.isArray(result.recovery_options) || result.recovery_options.some(v => typeof v !== 'string' || !validRecovery.has(v))) return false;
  }
  const validAuthMethods = new Set(['session', 'passkey', 'password', 'sso']);
  if (result.preferred_method !== undefined && (typeof result.preferred_method !== 'string' || !validAuthMethods.has(result.preferred_method))) return false;
  if (result.last_successful_method !== undefined && (typeof result.last_successful_method !== 'string' || !validAuthMethods.has(result.last_successful_method))) return false;
  if (Array.isArray(result.sites)) {
    for (const s of result.sites) {
      if (!Array.isArray(s?.accounts)) continue;
      for (const a of s.accounts) {
        if (a?.preferred_method !== undefined && (typeof a.preferred_method !== 'string' || !validAuthMethods.has(a.preferred_method))) return false;
        if (a?.last_successful_method !== undefined && (typeof a.last_successful_method !== 'string' || !validAuthMethods.has(a.last_successful_method))) return false;
      }
    }
  }
  if (result.passkey_pending !== undefined) {
    const p = result.passkey_pending;
    if (!p || typeof p !== 'object' || Array.isArray(p)
      || Object.keys(p).sort().join(',') !== 'account,device,inlineChatBanner,relayConnected,site'
      || typeof p.site !== 'string' || typeof p.account !== 'string'
      || typeof p.device !== 'string' || typeof p.relayConnected !== 'boolean'
      || typeof p.inlineChatBanner !== 'string') return false;
  }
  if (tool === 'vault_save_login' && 'readback' in result && result.readback !== true) return false;
  return Object.keys(result).every(k => allowed.includes(k));
}

export function guardOutput(tool, result, secrets, labels = new Set()) {
  /*SHAPE-GUARD*/
  if (!shapeOk(tool, result)) return { ok: false, code: 'VAULT_OUTPUT_SHAPE', detail: 'The vault produced an answer outside its fixed shape, so nothing was shown. This is a fault in this program, not in your vault.' };
  if (findLeak(result, secrets, labels)) return withheld(tool);
  return result;
}

// Compare card values with scalar response values, never schema property names.
// The fixed-shape guard still executes first; planted values remain refused.
export const findCardLeakKeysHardened = true;
export function findCardLeak(result, secrets) {
  const protocolKeys = new Set([...Object.values(OUTPUT_KEYS).flat(), 'accounts', 'in_scope', 'session_verified', 'pending_login', 'preferred_method', 'last_successful_method', 'kind', 'arguments', 'tool', 'account', 'device', 'relayConnected', 'inlineChatBanner', 'ref', 'has', 'label_from', 'status', 'matched']);
  const prepared = [...secrets].filter(s => typeof s === 'string' && s.length >= 3).map(s => ({ raw: s.toLowerCase(), encoded: encodeURIComponent(s).toLowerCase(), isPan: /^[0-9]{12,19}$/.test(s) }));
  const panOnly = prepared.filter(s => s.isPan);
  const matchAny = (text, list) => list.some(s => text.includes(s.raw) || text.includes(s.encoded) || encodeURIComponent(text).includes(s.encoded));
  const visit = (value, key = '') => {
    if (typeof value === 'string' || typeof value === 'number') {
      const strVal = String(value);
      const text = strVal.toLowerCase();
      if (key && (isVaultGeneratedToken(key, strVal) || PROFILE_SAFE_KEYS.has(key))) {
        return matchAny(text, panOnly);
      }
      return matchAny(text, prepared);
    }
    if (Array.isArray(value)) return value.some(v => visit(v, key));
    return value && typeof value === 'object' ? Object.entries(value).some(([k, item]) => (!protocolKeys.has(k) && visit(k, '')) || visit(item, k)) : false;
  };
  return visit(result, '');
}
