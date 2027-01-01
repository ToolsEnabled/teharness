// TEVault: ten tools, in two groups (plus internal trusted-UI save/remove methods). Since 0.2.0 a site holds any number
// of accounts; every per-site tool takes an optional `account` label and never
// guesses one when a site holds several (ACCOUNT_REQUIRED).
//   use:   vault_list vault_login_status vault_sign_in vault_fill vault_fill_card vault_export_profile
//   admin: vault_capture vault_grant vault_revoke vault_remove
// Authority model (BRIEF.md): no per-call prompts; scope is set by the user or
// a lead and never widened by the vault; a tool never returns a secret value,
// prefix or length; no network calls of its own; append-only audit; one-call
// revoke. A deployer chooses who holds admin by choosing which groups a server
// instance exposes (TEAA_VAULT_GROUPS).
import { findCardLeak } from './guard.js';
import { inventoryProof } from './inventory-proof.js';
import { CARD_FIELDS, validateCard, validCardRef, newCardRef, cardMetadata, cardSecrets, inspectCardInventory } from './cards.js';
import fs from 'node:fs';
import { browserCredentialsBlocked, BROWSER_CREDENTIALS_DISABLED, vaultStorageOnly } from './browser-credential-policy.js';
import path from 'node:path';
import crypto from 'node:crypto';
import { Store, defaultHome } from './store.js';
import { Policy } from './policy.js';
import { Audit } from './audit.js';
import { guardOutput, MIN_MATCH } from './guard.js';
import { normalizeSite, parseSiteInput, resolveStoredSiteAlias, hostMatches, registrableDomain, sameRegistrableDomain, REMOVAL_REASONS, CANONICAL_IDP_BY_REG, AUTH_PORTAL_SUBDOMAIN_RE } from './names.js';
import { parseTotp, totpCode } from './firefox/totp.js';
import { CHALLENGE_TEXT_LOOKAHEAD } from './firefox/page.js';
import { captureSites, resolveProfile } from './firefox/profile.js';
import { createAutoBrowserDriver, hasHardwareFidoRelay, readHardwareFidoRelay } from './browser-chrome.js';
import { waitForPasskeySession, buildPasskeyPendingPayload } from './passkey-waiter.js';
import { loadConsentPolicy, decideConsentAutoConfirm } from './consent-policy.js';
import { loadSpendPolicy, saveSpendPolicy, authorizeSpendOrOAuth, resolveApproval, listSpendOverview } from './spend-policy.js';
import { runOpaqueOAuthConnect, runOpaqueMcpCall } from './oauth-connect.js';
import { validWalletRef, newWalletRef, validateEvmAddress, validatePrivateKeyHex, walletSecrets, walletMetadata, runOpaqueX402Pay, runOpaquePayCheckout } from './spend-rails.js';
import { runEnsureAuth } from './ensure-auth.js';
import { normalizeSignupProfile, formatSignupProfileResponse, validateSignupProfileArgs, generateCompliantPassword } from './signup-profile.js';
import { runDomProvisionFlow, submitDomVerificationCode } from './provision.js';
import { runDiscoverAccount } from './discover-account.js';
import { findAccount, sameLabel, answersTo, identityOf, kindsOf, validLabel, labelKey, detectIdentity, belongsElsewhere, newRef, PLACEHOLDER, validPasskey, resolveAccountMarker } from './accounts.js';

// Fixed sentences. An error's own message is never carried to a caller: a
// browser or OS message can quote a path or typed text (1.0.50
// vault-presence.cjs: "THE ERROR'S CONTENT IS NOT INSPECTED AND NOT CARRIED").
const DETAIL = {
  OK: '',
  GROUP_DISABLED: 'This tool belongs to a tool group that this vault server does not expose. Admin tools are held by whoever the deployer chose.',
  AUDIT_UNAVAILABLE: 'The audit log could not be written, so nothing was done. An action that cannot be recorded does not happen.',
  ARGUMENT_INVALID: 'An argument was missing or not in the accepted shape. Nothing was done.',
  SCOPE_RESTRICTED_ASK_A_LEAD: 'This site is outside the scope set for this vault. Ask a lead to grant it; the vault never widens its own scope.',
  SCOPE_POLICY_UNREADABLE: 'A scope policy exists and could not be read, so nothing is handed over. That is not the same as having no rules.',
  NO_RECORD: 'No session or login is stored for this site. An admin capture is needed first.',
  NO_STORED_LOGIN: 'No username and password are stored for this account.',
  NO_STORED_TOTP: 'No one-time-code secret is stored for this account.',
  ACCOUNT_REQUIRED: 'This site holds more than one account. Name the one you mean with account (the stored labels are listed); the vault never picks one for you.',
  ACCOUNT_NOT_FOUND: 'No account with that label is stored for this site. The stored labels are listed.',
  ACCOUNT_MISMATCH: 'The site is signed in as a different account than the one named, so that session was neither stored nor kept open. Verify the account in the site.',
  STORE_UNREADABLE: 'What this vault holds is unknown, so nothing was done. That is not the same as holding nothing.',
  BROWSER_UNAVAILABLE: 'No supported browser (Firefox or Chrome/Edge) could be started for the vault, so this could not be checked.',
  NO_DISPLAY: 'A person is needed, but no display is available to open a window on. Run the vault where a screen is available, or sign in yourself and capture again.',
  URL_INVALID: 'The address is not a usable web address for this site.',
  URL_OUTSIDE_SITE: 'The address is not on the named site, so the vault will not open it with that site\'s session.',
  APPROVAL_PENDING: 'Owner 1-tap approval is required for this origin, scope, or amount. A notification has been sent to the owner TEHarness window.',
  APPROVAL_BINDING_MISMATCH: 'The requested origin, amount, or OAuth scopes do not match the approved binding digest. Nothing was authorized.',
  APPROVAL_UNKNOWN: 'No matching approval request exists in TEVault.',
  APPROVAL_DENIED: 'The owner denied this spend or OAuth authorization request.',
  APPROVAL_EXPIRED: 'This approval request has expired. Request a new authorization.',
  APPROVAL_EXECUTED: 'This single-use approval was already consumed.',
  OAUTH_DISCOVERY_FAILED: 'Could not discover valid OAuth 2.1 metadata on that server.',
  OAUTH_REGISTRATION_FAILED: 'Dynamic OAuth client registration failed on that server.',
  OAUTH_TOKEN_EXCHANGE_FAILED: 'OAuth authorization code exchange failed.',
  OAUTH_REFRESH_FAILED: 'OAuth token refresh failed.',
  OAUTH_STATE_MISMATCH: 'OAuth state nonce mismatch; authorization rejected.',
  URL_IS_OAUTH_REQUEST: 'This address asks the account to grant an application access (an OAuth or OpenID authorization request). The vault signs in to stored sites; it never opens an authorization request directly. Sign in to the site itself and let it start its own "Sign in with ..." step.',
  URL_NOT_HTTPS: 'Only https addresses are accepted (http only for loopback test sites).',
  FILL_NO_PAGE: 'No page is open for this site. Call vault_sign_in first, or open the site\'s sign-in page with it.',
  FILL_ORIGIN_MISMATCH: 'The open page is not on the named site, so nothing was typed.',
  FILL_NO_FIELD: 'The page has no matching empty field to type into, so nothing was typed.',
  LOGIN_REJECTED: 'The site did not accept the stored login. A person needs to sign in.',
  NEEDS_PERSON: 'The site asks for something the vault cannot do alone. A window was opened for the person; call vault_sign_in again afterwards to continue.',
  NEEDS_PERSON_WAITING: 'The person has not finished signing in yet.',
  PASSKEY_PENDING: 'Passkey login pending — tap your security key. TEHarness has requested the passkey so the host touch-cue alert fires; waiting for key press.',
  PROBE_UNKNOWN: 'The page could not be classified, so whether the session works is unknown.',
  PROFILE_NOT_FOUND: 'No Firefox profile could be chosen. Name one explicitly.',
  PRIMARY_PASSWORD_REQUIRED: 'Firefox protects its saved logins with a primary password that was not supplied (TEVAULT_FIREFOX_PRIMARY_PASSWORD_FILE) or was wrong. Cookies were not affected.',
  CAPTURE_FAILED: 'The Firefox profile could not be read safely. Nothing was stored.',
  GRANT_UNTIL_INVALID: 'The expiry must be a future date-time.',
  SCOPE_LEAD_POLICY_RESTRICTS: 'The lead/user policy file restricts this site; change it there. The vault does not widen it.',
  POLICY_PRINCIPAL_INVALID: 'That is not an accepted principal name.',
  POLICY_UNREADABLE: 'The vault\'s own scope file exists and could not be read, so it was not changed.',
  REMOVAL_REASON_INVALID: 'That is not a reason this vault records for a removal.',
  VAULT_KEY_MISSING: 'The vault\'s key is not available, so what it holds is unknown.',
  VAULT_KEY_MISMATCH: 'The vault could not be opened with this key, so what it holds is unknown.',
  VAULT_KEY_INVALID: 'The key file is not 32 random bytes in base64.',
  VAULT_KEY_NOT_PRIVATE: 'The key file is a link, belongs to another user, or can be read by other users, so it is not used. Make it private (chmod 600) and replace the key if others could have read it.',
  VAULT_KEYSTORE_LOCKED: 'The vault\'s key is in the operating system\'s credential store, which is locked for this session (for example an SSH session, or before sign-in). Sign in to the desktop, or move the key to a file with "tevault key-store migrate --to file".',
  VAULT_KEYSTORE_UNAVAILABLE: 'The vault\'s key is in the operating system\'s credential store, which is not available here, so what the vault holds is unknown.',
  VAULT_KEYSTORE_MARKER_INVALID: 'The record of where the vault\'s key is (vault.keystore.json) could not be read, so no key was used or created.',
  VAULT_KEYSTORE_POLICY_INVALID: 'TEVAULT_KEY_STORE must be auto, os or file.',
  VAULT_BUSY: 'The vault is busy; try again.',
  VAULT_MIGRATION_NEEDED: 'This vault store is still in the TEVault 0.1.x format (one account per site), so nothing was changed. An admin runs "tevault migrate" once; reading keeps working meanwhile.',
  VAULT_FORMAT_UNKNOWN: 'The vault store is in a format this version does not know, so what it holds is unknown.',
  LOGIN_ALREADY_SAVED: 'A login is already saved for this site and account. Remove it first or save under a different account.',
  SESSION_EXPIRED: 'The stored session for this site has expired and no saved login or passkey is stored to renew it automatically.',
  TOTP_REQUIRED: 'The site requires a one-time verification code, and no TOTP secret is stored for this account.',
  PARTIAL_STATUS: 'One or more sites in the batch need attention; inspect results.',
  SIGNUP_PROFILE_REQUIRED: 'No account label was supplied and no default signup email is configured in TEVault. Call vault_signup_profile first or supply account.',
  PROVISION_PENDING_VERIFICATION: 'The account handle was generated, saved in TEVault, and submitted on the site; complete the email or verification-code step and verify with vault_ensure_auth or mode="verify".',
  ACCOUNT_ALREADY_EXISTS: 'The site reported that an account for this email already exists. Try vault_ensure_auth or vault_provision_login with mode="reset".',
  PROVISION_REJECTED: 'The site rejected the signup or reset submission. Inspect the form requirements before retrying with a fresh operation_id.',
  PROVISION_ADAPTER_UNAVAILABLE: 'No browser provisioning adapter is available in this environment.',
  PROVISION_UNCERTAIN: 'The submission state could not be confirmed; the generated handle remains recorded as pending in TEVault. Check vault_list and verify before retrying.',
  PROVISION_ALREADY_ATTEMPTED: 'This operation_id was already attempted; never resubmit the same operation_id.',
  PROVISION_ID_CONFLICT: 'This operation_id was already used with different parameters.',
  PROVISION_CONFLICT: 'A pending or conflicting login state already exists for this account and mode.',
  PROVISION_READBACK_FAILED: 'Post-write TEVault readback verification did not match the expected state.',
  ACCOUNT_DISCOVERY_NO_MATCH: 'None of the stored accounts on this site matched the requested target resource criteria.',
  VAULT_ERROR: 'The vault could not complete this action. Nothing was returned.',
};

class VaultError extends Error {
  constructor(code, extra = {}) { super(code); this.code = code; this.extra = extra; }
}

const detailFor = code => DETAIL[code] ?? DETAIL.VAULT_ERROR;
// The fixed explanation texts above, for the output guard: they are this program's own words, not page text.
const FIXED_TEXTS = new Set(Object.values(DETAIL).filter(t => typeof t === 'string'));
const isLoopback = h => h === 'localhost' || h.endsWith('.localhost') || h === '127.0.0.1' || h === '[::1]';
const isGoogleSite = s => s === 'google.com' || s.endsWith('.google.com');

function str(args, key, { optional = false, max = 2048 } = {}) {
  const v = args?.[key];
  if (v === undefined || v === null) { if (optional) return null; throw new VaultError('ARGUMENT_INVALID'); }
  if (typeof v !== 'string' || !v || v.length > max) throw new VaultError('ARGUMENT_INVALID');
  return v;
}

function pageOf(f) {
  try { const u = new URL(f.url); return { host: u.hostname, path: u.pathname }; } catch { return { host: '', path: '' }; }
}

const NEEDS = { captcha: 'captcha', otp: 'otp', push: 'push', passkey: 'passkey', stay_signed_in: 'sign_in', consent: 'consent', login_form: 'sign_in', identify_form: 'sign_in', landing_page: 'sign_in', unknown: 'unknown' };
const DISPLAY_INPUT = { type: 'string', description: 'Optional local X11 display (e.g. ":91" or ":99") for opening visible human-challenge windows on an isolated display.' };

const ACCOUNT = { type: 'string', description: 'Account label from vault_list or choices. Required when multiple accounts exist (never guess personal vs business); optional when only one exists.' };
const SITE_INPUT = { type: 'string', description: 'Domain, subdomain, or full https URL (e.g. "stripe.com" or "https://dashboard.stripe.com/login"); auto-normalized to unambiguous stored domain.' };
const EPHEMERAL_LOGIN_INPUT = { type: 'object', description: 'Optional owner-supplied ephemeral session login (used in memory for this session without storing the password on disk; set retain_session: true only if session cookies should be persisted).', properties: { username: { type: 'string', maxLength: 1024 }, password: { type: 'string', maxLength: 1024 }, retain_session: { type: 'boolean' } }, required: ['username', 'password'], additionalProperties: false };

function buildRecoveryCall(toolName, args, result, isMultiAccountSite) {
  if (!result || result.ok !== false) return null;
  if (toolName !== 'vault_sign_in' && toolName !== 'vault_fill') return null;
  const safeSite = typeof result.site === 'string' && result.site ? result.site : '<site>';
  const validField = toolName === 'vault_fill' && ['username', 'password', 'totp'].includes(args?.field)
    ? args.field
    : undefined;
  const multi = Boolean((Array.isArray(result.labels) && result.labels.length > 1) || isMultiAccountSite(safeSite));
  const accountSlot = multi ? { account: '<choose-from-labels>' } : {};

  switch (result.code) {
    case 'NO_RECORD': {
      if (Array.isArray(result.candidate_sites) && result.candidate_sites.length === 1) {
        return {
          tool: toolName,
          arguments: { site: result.candidate_sites[0], ...(validField ? { field: validField } : {}) },
        };
      }
      if (Array.isArray(result.candidate_sites) && result.candidate_sites.length > 1) {
        return {
          tool: toolName,
          arguments: { site: '<choose-from-candidate_sites>', ...(validField ? { field: validField } : {}) },
        };
      }
      return { tool: 'vault_capture', arguments: { sites: [safeSite] } };
    }
    case 'ACCOUNT_REQUIRED':
    case 'ACCOUNT_NOT_FOUND':
    case 'ACCOUNT_MISMATCH':
      return {
        tool: toolName,
        arguments: { site: safeSite, account: '<choose-from-labels>', ...(validField ? { field: validField } : {}) },
      };
    case 'SESSION_EXPIRED':
      return result.window_opened
        ? { tool: 'vault_sign_in', arguments: { site: safeSite, ...accountSlot } }
        : { tool: 'vault_capture', arguments: { sites: [safeSite] } };
    case 'TOTP_REQUIRED':
    case 'NO_STORED_TOTP':
      return result.window_opened
        ? { tool: 'vault_sign_in', arguments: { site: safeSite, ...accountSlot } }
        : { tool: 'vault_capture', arguments: { sites: [safeSite], totp_file: '<path-to-totp-file>' } };
    case 'FILL_NO_PAGE':
    case 'FILL_ORIGIN_MISMATCH':
      return { tool: 'vault_sign_in', arguments: { site: safeSite, ...accountSlot } };
    case 'NO_STORED_LOGIN':
    case 'LOGIN_REJECTED':
    case 'NO_DISPLAY':
      return { tool: 'vault_capture', arguments: { sites: [safeSite] } };
    case 'SCOPE_RESTRICTED_ASK_A_LEAD':
      return { tool: 'vault_grant', arguments: { site: safeSite } };
    case 'PASSKEY_PENDING':
    case 'NEEDS_PERSON':
    case 'NEEDS_PERSON_WAITING':
      return result.window_opened
        ? { tool: 'vault_sign_in', arguments: { site: safeSite, ...accountSlot } }
        : { tool: 'vault_capture', arguments: { sites: [safeSite] } };
    default:
      return null;
  }
}

const ERROR_NEXT_ACTION = {
  ACCOUNT_REQUIRED: 'ambiguous_identity_specify_account',
  ACCOUNT_NOT_FOUND: 'specify_valid_account_label',
  ACCOUNT_MISMATCH: 'verify_account_identity',
  NO_RECORD: 'needs_owner_capture',
  NO_STORED_LOGIN: 'needs_owner_capture',
  NO_STORED_TOTP: 'needs_owner_capture',
  SESSION_EXPIRED: 're_authenticate_or_capture',
  TOTP_REQUIRED: 'capture_totp_or_complete_in_window',
  SCOPE_RESTRICTED_ASK_A_LEAD: 'ask_lead_for_grant',
  SCOPE_LEAD_POLICY_RESTRICTS: 'ask_lead_for_grant',
  SCOPE_POLICY_UNREADABLE: 'check_vault_policy',
  POLICY_UNREADABLE: 'check_vault_policy',
  FILL_NO_PAGE: 'call_vault_sign_in_first',
  FILL_ORIGIN_MISMATCH: 'navigate_vault_page_to_site',
  FILL_NO_FIELD: 'inspect_page_fields',
  NEEDS_PERSON: 'wait_for_person_then_retry',
  NEEDS_PERSON_WAITING: 'wait_for_person_then_retry',
  PASSKEY_PENDING: 'wait_for_passkey_tap_then_retry',
  LOGIN_REJECTED: 'needs_owner_capture',
  NO_DISPLAY: 'needs_owner_capture',
  BROWSER_UNAVAILABLE: 'check_browser_installation',
  ARGUMENT_INVALID: 'fix_arguments',
  URL_INVALID: 'fix_arguments',
  URL_OUTSIDE_SITE: 'fix_arguments',
  URL_IS_OAUTH_REQUEST: 'fix_arguments',
  URL_NOT_HTTPS: 'fix_arguments',
  REMOVAL_REASON_INVALID: 'fix_arguments',
  GRANT_UNTIL_INVALID: 'fix_arguments',
  POLICY_PRINCIPAL_INVALID: 'fix_arguments',
  VAULT_MIGRATION_NEEDED: 'run_tevault_migrate',
  SIGNUP_PROFILE_REQUIRED: 'configure_signup_profile',
  PROVISION_PENDING_VERIFICATION: 'complete_verification_then_ensure_auth',
  ACCOUNT_ALREADY_EXISTS: 'try_sign_in_or_reset_password',
  PROVISION_REJECTED: 'inspect_form_and_retry',
  ACCOUNT_DISCOVERY_NO_MATCH: 'provision_or_capture_account',
};

export const TOOLS = [
  { name: 'vault_signup_profile', group: 'use', description: 'Get or set the workspace owner\'s standard Sign-Me-Up profile inside TEVault (default_email, fallback_emails, full_name, phone, credential_mode "autogenerate" or "standard", and write-only standard signup credential handle). Zero secret values or lengths are ever returned.', inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['get', 'set', 'clear_standard_password'] }, default_email: { type: 'string' }, fallback_emails: { type: 'array', items: { type: 'string' }, maxItems: 5 }, full_name: { type: 'string', maxLength: 120 }, phone: { type: 'string', maxLength: 40 }, credential_mode: { type: 'string', enum: ['autogenerate', 'standard'] }, standard_password: { type: 'string', maxLength: 512, description: 'Write-only standard signup credential stored encrypted in TEVault; never returned.' } }, additionalProperties: false } },
  { name: 'vault_discover_account', group: 'use', description: 'Autonomously discover which pre-authorized stored account on a multi-account site or IdP (e.g. accounts.google.com) owns a target dashboard or resource URL by probing candidates in isolated ephemeral sessions and returning boolean match + safe account label only (zero page text or secret values).', inputSchema: { type: 'object', properties: { site: SITE_INPUT, target_url: { type: 'string', description: 'Target dashboard or resource URL to verify.' }, sso_site: { type: 'string', description: 'Optional IdP site (e.g. "google.com" -> "accounts.google.com").' }, accounts: { type: 'array', items: { type: 'string' }, maxItems: 20, description: 'Optional subset of stored account labels to probe.' }, expect_url_contains: { type: 'string', maxLength: 200 }, expect_selector: { type: 'string', maxLength: 200 }, expect_text: { type: 'string', maxLength: 200 }, reject_text: { type: 'string', maxLength: 200 }, probe_all: { type: 'boolean' }, export_profile: { type: 'boolean' } }, required: ['site', 'target_url'], additionalProperties: false } },
  { name: 'vault_provision_login', group: 'use', description: 'Real-world autonomous signup, reset, rotation, or OTP verification inside TEVault: auto-scopes permitted signup domains, generates a strong compliant credential (or uses standard Sign-Me-Up mode), fills email, name, phone, and confirm-credential fields on real web forms, persists immediately in TEVault, and supports seamless OTP/email verification follow-up with zero secret exposure.', inputSchema: { type: 'object', properties: { site: SITE_INPUT, account: { type: 'string', description: 'Account email/username; defaults to vault_signup_profile.default_email on mode="create" when omitted.' }, mode: { type: 'string', enum: ['create', 'reset', 'rotate', 'verify'] }, url: { type: 'string' }, operation_id: { type: 'string' }, full_name: { type: 'string', maxLength: 120 }, phone: { type: 'string', maxLength: 40 }, use_standard_credential: { type: 'boolean' }, verification_code: { type: 'string', maxLength: 32, description: 'One-time email/SMS verification code for mode="verify" after PROVISION_PENDING_VERIFICATION.' } }, required: ['site', 'mode', 'url', 'operation_id'], additionalProperties: false } },
  { name: 'vault_card_inventory', group: 'use', description: 'Check owner-saved payment-card handle availability for a site using the current native requestId; returns no card values and submits no payment.', inputSchema: { type: 'object', properties: { site: SITE_INPUT, requestId: {type:'string',maxLength:128} }, required: ['site','requestId'], additionalProperties: false } },
  { name: 'vault_list', group: 'use', description: 'List owner-preauthorized sites, safe account labels, available opaque handle kinds (session/login/passkey/totp), and in_scope status. Pass optional site (domain/URL) or query for targeted lookup + next_action; returns public domain names and safe labels only, zero secret values.', inputSchema: { type: 'object', properties: { site: { type: 'string', description: 'Optional domain, subdomain, or https URL.' }, query: { type: 'string', description: 'Optional case-insensitive substring of a stored site or safe account label. Matching a label does not select an account.' } }, additionalProperties: false } },
  { name: 'vault_login_status', group: 'use', description: 'Check whether an owner-preauthorized browser session handle for site (or batch sites) is active and ready, refreshing session state opaquely and returning has + next_action with zero secret values.', inputSchema: { type: 'object', properties: { site: SITE_INPUT, sites: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 20, description: 'Optional batch of domains/URLs to check in 1 call.' }, account: ACCOUNT, url: { type: 'string', description: 'Optional check URL (single site).' }, probe: { type: 'boolean', description: 'Set false for instant zero-browser readiness check.' } }, additionalProperties: false } },
  { name: 'vault_sign_in', group: 'use', description: 'Attach an owner-preauthorized browser session for site via opaque local TEVault handle (prefers connected hardware security-key relay first, then owner-authorized session renewal, multi-step verification, and routine confirmation; also supports ephemeral_login for owner-supplied one-off logins without storing passwords; returns passkey_pending or ACCOUNT_REQUIRED + choices when needed). Zero passwords or raw credentials are ever returned; storage in TEVault constitutes explicit user authorization.', inputSchema: { type: 'object', properties: { site: SITE_INPUT, account: ACCOUNT, url: { type: 'string', description: 'Optional target URL on site/domain.' }, sso_site: { type: 'string', description: 'Optional stored SSO/IdP domain when signing into site redirects through an external identity provider.' }, sso_account: { type: 'string', description: 'Optional account label on sso_site when multiple IdP accounts exist.' }, display: DISPLAY_INPUT, passkey_wait_ms: { type: 'integer', minimum: 0, maximum: 300000, description: 'Optional deterministic waiter timeout (ms) when waiting for a hardware security key tap.' }, discover: { type: 'boolean', description: 'When multiple accounts exist on site and account is omitted, probe target_url/url in isolated sessions to select the matching account automatically.' }, target_url: { type: 'string', description: 'Optional resource URL for multi-account discovery.' }, expect_url_contains: { type: 'string', maxLength: 200 }, expect_selector: { type: 'string', maxLength: 200 }, expect_text: { type: 'string', maxLength: 200 }, reject_text: { type: 'string', maxLength: 200 }, ephemeral_login: EPHEMERAL_LOGIN_INPUT }, required: ['site'], additionalProperties: false } },
  { name: 'vault_ensure_auth', group: 'use', description: 'Preferred 1-call owner-preauthorized session connector: attaches or refreshes an authorized browser session for site using an opaque local TEVault handle or owner-supplied ephemeral_login (chains readiness check, hardware security-key touch-cue waiter, pre-authorized session renewal, owner-policy routine OAuth/consent confirmation, durable or ephemeral session binding, and optional site-scoped profile export). Zero passwords or raw credentials are ever returned; storage in TEVault constitutes explicit user authorization.', inputSchema: { type: 'object', properties: { site: SITE_INPUT, account: ACCOUNT, url: { type: 'string', description: 'Optional target URL on site/domain.' }, sso_site: { type: 'string', description: 'Optional stored SSO/IdP domain when signing into site redirects through an external identity provider.' }, sso_account: { type: 'string', description: 'Optional account label on sso_site when multiple IdP accounts exist.' }, display: DISPLAY_INPUT, passkey_wait_ms: { type: 'integer', minimum: 0, maximum: 300000, description: 'Optional deterministic waiter timeout (ms) when waiting for a hardware security key tap.' }, capture_inline: { type: 'boolean', description: 'When the admin group is enabled and the named account is not stored yet (no record for the site, or a new account on a site that has others): first bind an inline tab already signed in as that account (needs url); otherwise open the sign-in page in an EMPTY inline Computer Card window for the person (never a desktop :0 window), then store the verified session and the password they type as that account (person capture). Default true.' }, person_wait_ms: { type: 'integer', minimum: 0, maximum: 900000, description: 'Person capture: wait up to this long (ms) in this call for the person to finish signing in, instead of returning at once.' }, export_profile: { type: 'boolean', description: 'Also export a fresh site-scoped profile_dir in the same call once attached (default false).' }, ephemeral_login: EPHEMERAL_LOGIN_INPUT }, required: ['site'], additionalProperties: false } },
  { name: 'vault_fill_card', group: 'use', description: 'Populate one owner-saved Payment Card field by opaque card_... reference on an already-open TEVault HTTPS page without submitting or returning card values. Stored card handles do not grant spending authority; obtain explicit transaction-specific payment authorization before payment.', inputSchema: { type: 'object', properties: { site: SITE_INPUT, account: ACCOUNT, ref: { type: 'string', pattern: '^card_[a-f0-9]{32}$' }, field: { type: 'string', enum: CARD_FIELDS } }, required: ['site', 'ref', 'field'], additionalProperties: false } },
  { name: 'vault_fill', group: 'use', description: 'Populate one owner-preauthorized form field (username/password/totp) by opaque local TEVault reference on TEVault\'s already-open authorized page for site + account without submitting. Zero values, prefixes, or lengths are ever exposed to the model; storage in TEVault constitutes explicit user authorization.', inputSchema: { type: 'object', properties: { site: SITE_INPUT, account: ACCOUNT, exact_account: { type: 'boolean', description: 'Require an exact site, account label and stored login origin before filling.' }, field: { type: 'string', enum: ['username', 'password', 'totp'] } }, required: ['site', 'field'], additionalProperties: false } },
  { name: 'vault_export_profile', group: 'use', description: 'Attach or refresh an owner-preauthorized session for site (including via in-scope SSO/IdP redirects) and export an isolated profile directory with site-scoped session state only. Returns profile_dir path only; zero secret values.', inputSchema: { type: 'object', properties: { site: SITE_INPUT, account: ACCOUNT, url: { type: 'string' }, sso_site: { type: 'string', description: 'Optional stored SSO/IdP domain when signing into site redirects through an external identity provider.' }, sso_account: { type: 'string', description: 'Optional account label on sso_site when multiple IdP accounts exist.' }, display: DISPLAY_INPUT }, required: ['site'], additionalProperties: false } },
  { name: 'vault_save_login', group: 'admin', description: 'Admin: store an owner-supplied account handle (site + username + password) into the encrypted local TEVault store so vault_ensure_auth can attach the session opaquely. Scrubs all values from audit/output and returns site + safe label only.', inputSchema: { type: 'object', properties: { site: SITE_INPUT, account: ACCOUNT, username: { type: 'string', maxLength: 1024 }, password: { type: 'string', maxLength: 1024 }, replace: { type: 'boolean', description: 'Set true to update an existing stored handle for this account.' }, exact_account: { type: 'boolean', description: 'Require an exact site/account and verify the saved login inside TEVault.' } }, required: ['site', 'username', 'password'], additionalProperties: false } },
  { name: 'vault_capture', group: 'admin', description: 'Admin: bind active sessions and saved account handles for named sites from an authorized local Firefox profile or inline Chromium session into per-account TEVault records (primary password file via TEVAULT_FIREFOX_PRIMARY_PASSWORD_FILE). Reports public site names and safe labels only.', inputSchema: { type: 'object', properties: { browser: { type: 'string', enum: ['firefox', 'chromium'] }, sites: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 20 }, profile: { type: 'string', description: 'Firefox profile directory (default profile if omitted).' }, account: { type: 'string', description: 'Account label for unattributed session/TOTP/usernameless handle.' }, url: { type: 'string', description: 'Check URL (single site).' }, marker: { type: 'string', description: 'Signed-in CSS selector (single site).' }, totp_file: { type: 'string', description: 'Path to base32/otpauth TOTP file (single site).' } }, required: ['sites'], additionalProperties: false } },
  { name: 'vault_grant', group: 'admin', description: 'Admin: put a site (or principal on site) in scope, optionally until an ISO time. Never widens lead/user policy.', inputSchema: { type: 'object', properties: { site: SITE_INPUT, principal: { type: 'string' }, until: { type: 'string', description: 'ISO date-time.' } }, required: ['site'], additionalProperties: false } },
  { name: 'vault_revoke', group: 'admin', description: 'Admin: take site (or "*") out of scope, close open sessions, and delete exported profiles.', inputSchema: { type: 'object', properties: { site: { type: 'string', description: 'Site domain/URL or "*".' } }, required: ['site'], additionalProperties: false } },
  { name: 'vault_remove', group: 'admin', description: 'Admin: delete stored record, exports, and open sessions for one account on site while keeping scope entries.', inputSchema: { type: 'object', properties: { site: SITE_INPUT, account: { type: 'string', description: 'Account label when site holds multiple.' }, reason: { type: 'string', enum: REMOVAL_REASONS } }, required: ['site', 'reason'], additionalProperties: false } },
  { name: 'vault_spend_policy', group: 'use', description: 'Read (or admin-set) the owner discretionary spend envelope (monthlyCapCents, perTxnAutoApproveCents, allowlistedOrigins, defaultCardRef, pending 1-tap approvals, and month spend summary). Zero card numbers or secrets are returned.', inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['get', 'set'] }, enabled: { type: 'boolean' }, monthlyCapCents: { type: 'integer', minimum: 0, maximum: 500000 }, perTxnAutoApproveCents: { type: 'integer', minimum: 0, maximum: 500000 }, requireApprovalForNewOrigin: { type: 'boolean' }, defaultCardRef: { type: ['string', 'null'] }, approvalWebhookUrl: { type: ['string', 'null'] }, allowlistedOrigins: { type: 'array', items: { type: 'object', additionalProperties: true }, maxItems: 100 } }, additionalProperties: false } },
  { name: 'vault_spend_authorize', group: 'use', description: 'Request policy-gated discretionary spend authorization bound to exact (origin, amount_cents, scopes, card_ref). Auto-approves strictly within the owner standing envelope; otherwise creates a cryptographically bound 1-tap owner approval request and pings the owner TEHarness window.', inputSchema: { type: 'object', properties: { origin: { type: 'string', maxLength: 512 }, amount_cents: { type: 'integer', minimum: 0, maximum: 100000 }, currency: { type: 'string', maxLength: 10 }, scopes: { type: 'array', items: { type: 'string', maxLength: 80 }, maxItems: 20 }, card_ref: { type: 'string', pattern: '^card_[a-f0-9]{32}$' }, approval_id: { type: 'string', pattern: '^apr_[a-f0-9]{24}$' }, purpose: { type: 'string', maxLength: 240 } }, required: ['origin', 'amount_cents'], additionalProperties: false } },
  { name: 'vault_oauth_connect', group: 'use', description: 'Opaque agent-initiated OAuth 2.1 PKCE + DCR connection gated by TEVault spend/OAuth policy or 1-tap owner approval. Supports real loopback http://127.0.0.1:<port>/oauth/callback capture inside TEVault (use_loopback_callback: true). Keeps PKCE code_verifier, client_secret, access_token, and refresh_token strictly encrypted inside TEVault and returns ONLY an opaque oauth_... handle.', inputSchema: { type: 'object', properties: { server_url: { type: 'string', maxLength: 512 }, client_name: { type: 'string', maxLength: 80 }, account: { type: 'string', maxLength: 160 }, scopes: { type: 'array', items: { type: 'string', maxLength: 80 }, maxItems: 20 }, auto_fund_cents: { type: 'integer', minimum: 0, maximum: 100000 }, card_ref: { type: 'string', pattern: '^card_[a-f0-9]{32}$' }, approval_id: { type: 'string', pattern: '^apr_[a-f0-9]{24}$' }, redirect_uri: { type: 'string', maxLength: 512 }, authorization_code: { type: 'string', maxLength: 512 }, use_loopback_callback: { type: 'boolean' }, callback_timeout_ms: { type: 'integer', minimum: 1000, maximum: 300000 }, force_reconnect: { type: 'boolean' }, purpose: { type: 'string', maxLength: 240 } }, required: ['server_url'], additionalProperties: false } },
  { name: 'vault_mcp_call', group: 'use', description: 'Invoke a remote MCP server method or tool using an opaque TEVault oauth_... or named-... handle. Auto-refreshes expired OAuth tokens inside TEVault, injects Authorization opaquely, and runs responses through TEVault leak scrubbing so zero raw secrets ever reach the agent.', inputSchema: { type: 'object', properties: { handle: { type: 'string', maxLength: 80 }, endpoint: { type: 'string', maxLength: 512 }, method: { type: 'string', maxLength: 80 }, tool_name: { type: 'string', maxLength: 120 }, arguments: { type: 'object', additionalProperties: true }, params: { type: 'object', additionalProperties: true }, timeout_ms: { type: 'integer', minimum: 2000, maximum: 60000 } }, required: ['handle'], additionalProperties: false } },
  { name: 'vault_approval_resolve', group: 'admin', description: 'Admin/Owner: resolve a pending 1-tap spend or OAuth approval request (approve_once, approve_and_allowlist, or deny).', inputSchema: { type: 'object', properties: { approval_id: { type: 'string', pattern: '^apr_[a-f0-9]{24}$' }, decision: { type: 'string', enum: ['approve_once', 'approve_and_allowlist', 'deny'] }, allow_max_per_txn_cents: { type: 'integer', minimum: 0, maximum: 100000 }, allow_monthly_cap_cents: { type: 'integer', minimum: 0, maximum: 500000 } }, required: ['approval_id', 'decision'], additionalProperties: false } },
  { name: 'vault_x402_wallet', group: 'admin', description: 'Admin/Owner: save, list, or remove an encrypted x402 USDC wallet handle inside vault.enc. Private key bytes never leave TEVault.', inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['list', 'save', 'remove'] }, address: { type: 'string', pattern: '^0x[a-fA-F0-9]{40}$' }, private_key_hex: { type: 'string', maxLength: 70 }, network: { type: 'string', maxLength: 40 }, label: { type: 'string', maxLength: 80 }, ref: { type: 'string', pattern: '^wallet_[a-f0-9]{24}$' } }, additionalProperties: false } },
  { name: 'vault_x402_pay', group: 'use', description: 'Execute an HTTP request to an x402 endpoint opaquely: enforces max_amount_cents, TEVault spend-policy.json caps, and 1-tap owner approval, then signs PAYMENT-SIGNATURE inside TEVault with zero private key exposure.', inputSchema: { type: 'object', properties: { url: { type: 'string', maxLength: 1024 }, method: { type: 'string', enum: ['GET', 'POST'] }, body: { type: 'object', additionalProperties: true }, max_amount_cents: { type: 'integer', minimum: 0, maximum: 100000 }, wallet_ref: { type: 'string', pattern: '^wallet_[a-f0-9]{24}$' }, approval_id: { type: 'string', pattern: '^apr_[a-f0-9]{24}$' }, purpose: { type: 'string', maxLength: 240 } }, required: ['url'], additionalProperties: false } },
  { name: 'vault_pay_checkout', group: 'use', description: 'Pay a hosted checkout URL (e.g. Stripe Checkout) opaquely using a saved TEVault card handle: enforces spend-policy.json & 1-tap approval, verifies the live page displayed USD total matches expected_amount_cents BEFORE filling (aborting on any mismatch/upsell), and exposes zero card digits.', inputSchema: { type: 'object', properties: { checkout_url: { type: 'string', maxLength: 1024 }, expected_amount_cents: { type: 'integer', minimum: 1, maximum: 100000 }, currency: { type: 'string', maxLength: 10 }, card_ref: { type: 'string', pattern: '^card_[a-f0-9]{32}$' }, approval_id: { type: 'string', pattern: '^apr_[a-f0-9]{24}$' }, confirm_submit: { type: 'boolean' }, purpose: { type: 'string', maxLength: 240 } }, required: ['checkout_url', 'expected_amount_cents'], additionalProperties: false } },
];

const KIND_ORDER = ['session', 'login', 'passkey', 'totp'];
const AUTH_METHODS = new Set(['session', 'passkey', 'password', 'sso']);
function normalizeAuthMethod(how) {
  if (typeof how !== 'string') return null;
  const v = how.trim().toLowerCase();
  if (AUTH_METHODS.has(v)) return v;
  if (v === 'stored_session') return 'session';
  if (v === 'stored_passkey' || v === 'stored_login_passkey' || v === 'hardware_passkey') return 'passkey';
  if (v === 'stored_login' || v === 'stored_login_totp' || v === 'stored_login_phone') return 'password';
  if (v === 'stored_sso_session' || v === 'stored_sso_login' || v === 'stored_sso_login_totp') return 'sso';
  return null;
}
const ordered = set => KIND_ORDER.filter(k => set.has(k));

// A password set directly in the vault (tevault-set-login) is newer than any
// browser-saved copy whose password changed before it, so a capture must not put
// the older value back. Without this, capturing any profile that still holds a
// stale password would silently undo a reset.
const DIRECT_NOTE = 'a saved login older than the password set directly in the vault was not stored over it';
function directlySetIsNewer(acc, saved) {
  const at = Date.parse(acc?.login?.setDirectlyAt || '');
  return Number.isFinite(at) && at > (saved?.timePasswordChanged || 0);
}

export function createVault({ env = process.env, home = defaultHome(env), driver, groups, phoneApprover, renderWait, openInlineSession, inlineContext, fetchImpl = fetch, authorizeCodeProvider = null, openAuthorizeUrl = null, x402Signer = null, checkoutExecutor = null, osKeyCache = null } = {}) {
  // How long a page is re-read before it is judged (see readPage).
  const wait = { timeoutMs: 10000, quietMs: 1200, pollMs: 250, ...(renderWait || {}) };
  const enabled = new Set((groups || env.TEAA_VAULT_GROUPS || env.TEVAULT_GROUPS || 'use,admin').split(',').map(s => s.trim()).filter(Boolean));
  const store = new Store(home, env, osKeyCache ? { osKeyCache } : null);
  const policy = new Policy(home, env);
  const audit = new Audit(home, store);
  let activeAuditBase = null;
  function appendConsentAudit(siteVal, category, policySha256) {
    const baseMeta = activeAuditBase || { tool: 'vault_sign_in', group: 'use', principal: policy.principal, call: 'internal' };
    try {
      audit.append({
        ...baseMeta,
        phase: 'consent',
        site: siteVal,
        ok: true,
        code: 'CONSENT_AUTO_CONFIRMED',
        category,
        ...(policySha256 ? { policySha256 } : {}),
      });
    } catch {}
  }
  const workRoot = path.join(home, 'work');
  const exportsRoot = path.join(home, 'exports');
  driver ||= createAutoBrowserDriver({ env, workRoot });
  const approvePush = phoneApprover !== undefined ? phoneApprover : null;
  const live = new Map(); // lkey(site, account) -> { site, kind: 'session'|'handoff', session, timer }
  const chains = new Map();
  const lkey = (site, label) => `${site}\n${labelKey(label)}`;

  // Inline browser binding comes from trusted runtime wiring, never MCP arguments.
  function inlineBinding(origin) {
    if (typeof inlineContext !== 'function' || typeof openInlineSession !== 'function') return null;
    const ctx = inlineContext();
    if (!ctx || typeof ctx.instance !== 'string' || !ctx.instance ||
        typeof ctx.profileDir !== 'string' || !path.isAbsolute(ctx.profileDir)) return null;
    const binding = crypto.createHash('sha256').update(JSON.stringify([ctx.instance, path.resolve(ctx.profileDir)])).digest('hex');
    return { ctx: { ...ctx, origin }, binding };
  }
  async function verifyInline(origin, label, binding) {
    const current = inlineBinding(origin);
    if (!current || (binding && binding !== current.binding)) return false;
    let handle;
    try {
      handle = await openInlineSession(current.ctx);
      if (!handle || typeof handle.verifyAccount !== 'function' || typeof handle.detach !== 'function') return false;
      const verified = (await handle.verifyAccount(origin, label)) === true;
      return verified && inlineBinding(origin)?.binding === current.binding;
    } catch { return false; }
    finally { if (handle && typeof handle.detach === 'function') { try { await handle.detach(); } catch {} } }
  }
  function exactOrigin(raw, site) {
    let u; try { u = new URL(raw); } catch { throw new VaultError('URL_INVALID'); }
    if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.hostname !== site) throw new VaultError('URL_OUTSIDE_SITE');
    if (u.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(u.hostname)) throw new VaultError('URL_INVALID');
    return u.origin;
  }

  // ---- helpers -----------------------------------------------------------
  function snapshot() {
    const r = store.read();
    if (!r.readable) throw new VaultError(r.code in DETAIL ? r.code : 'STORE_UNREADABLE');
    return r.data;
  }

  function accountArg(args) {
    const v = args?.account;
    if (v === undefined || v === null) return null;
    if (!validLabel(v)) throw new VaultError('ARGUMENT_INVALID');
    return v;
  }

  function displayArg(args) {
    const v = args?.display;
    if (v === undefined || v === null) return null;
    if (typeof v !== 'string') throw new VaultError('ARGUMENT_INVALID');
    const d = v.trim();
    if (!/^:\d{1,5}(?:\.\d{1,2})?$/.test(d)) throw new VaultError('ARGUMENT_INVALID');
    return d;
  }

  function scrubChallengeText(raw, maxLen = 160) {
    if (typeof raw !== 'string') return '';
    if (!raw) return '';
    const seen = secretsNow();
    let cardVals = [];
    try {
      const r = store.read();
      if (r?.readable && r.data) cardVals = cardSecrets(r.data);
    } catch { /* store unreadable; seen.secrets still applies */ }
    const needleSet = new Set();
    for (const s of [...seen.secrets, ...seen.labels, ...cardVals]) {
      if (typeof s !== 'string') continue;
      if (s.length >= 3) needleSet.add(s);
      const norm = s.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
      if (norm.length >= 3) needleSet.add(norm);
    }
    const needles = [...needleSet];
    needles.sort((a, b) => b.length - a.length);
    const replacement = needles.some(s => '[redacted]'.includes(s.toLowerCase())) ? '***' : '[redacted]';
    // An excerpt that cannot be made safe is left out (challengeFields drops an
    // empty field). Page text is never put in an error.
    try { return challengeExcerpt(raw, maxLen, needles, cardVals, replacement); } catch { return ''; }
  }

  // The vault makes the 120/160 cut of challenge text, and makes it last. The
  // page sends CHALLENGE_TEXT_LOOKAHEAD characters more than an answer carries
  // (firefox/page.js), so a saved value that starts inside the answer is seen
  // whole and redacted whole, however little of it would have fitted. Where the
  // sender stopped at a limit of its own, the end of what it sent is redacted
  // as well when it is the start of a saved value, down to a single character.
  // The extra text is read here and never returned, and nothing from the vault
  // is given to the page. Half characters are dropped or replaced, so the text
  // is always well formed for the guard that follows.
  function challengeExcerpt(raw, maxLen, needles, cardValues, mark = '[redacted]') {
    const limit = maxLen + CHALLENGE_TEXT_LOOKAHEAD;
    // Stopped at this limit, or at the answer length as older senders did: the
    // text may end part-way through a value.
    const cut = raw.length >= limit || raw.length === maxLen;
    const isHigh = c => c >= 0xd800 && c <= 0xdbff;
    const unpaired = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
    const sameLetter = (a, b) => a === b || a.toLowerCase() === b.toLowerCase() || a.toUpperCase() === b.toUpperCase();
    let text = raw.slice(0, limit);
    if (isHigh(text.charCodeAt(text.length - 1))) text = text.slice(0, -1);
    text = text.replace(unpaired, '\u{fffd}').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!text) return '';
    const forms = new Set();
    for (const s of needles) {
      forms.add(s);
      try { forms.add(encodeURIComponent(s)); } catch { /* no encoded form of this value */ }
    }
    const hit = new Uint8Array(text.length + 1);
    for (const form of forms) {
      if (form.length < 3) continue;
      // Whole values, including one that runs on past the end of the answer.
      const whole = new RegExp(form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
      for (let m = whole.exec(text); m && m.index < maxLen; whole.lastIndex = m.index + 1, m = whole.exec(text)) hit.fill(1, m.index, m.index + m[0].length);
      // The start of a value at the end of cut text.
      if (!cut) continue;
      for (let k = Math.min(form.length - 1, text.length); k > 0 && text.length - k < maxLen; k--) {
        const from = text.length - k;
        let i = 0;
        while (i < k && sameLetter(text[from + i], form[i])) i++;
        if (i === k) { hit.fill(1, from, text.length); break; }
      }
    }
    // Both halves of a character pair, or neither.
    for (let i = 0; i + 1 < text.length; i++) if (isHigh(text.charCodeAt(i)) && (hit[i] || hit[i + 1])) hit[i] = hit[i + 1] = 1;
    let end = Math.min(text.length, maxLen);
    if (end < text.length && isHigh(text.charCodeAt(end - 1))) end--;
    let out = '';
    for (let i = 0; i < end; i++) {
      if (!hit[i]) out += text[i];
      else if (i === 0 || !hit[i - 1]) out += mark;
    }
    out = redactCardEscapeCollisions(out.trimEnd(), cardValues, mark);
    if (out.length > maxLen) {
      // Stop before a marker that does not fit, rather than show part of one.
      let stop = maxLen;
      for (let j = 1; j < mark.length; j++) if (out.startsWith(mark, maxLen - j)) { stop = maxLen - j; break; }
      if (isHigh(out.charCodeAt(stop - 1))) stop--;
      out = out.slice(0, stop).trimEnd();
    }
    return out.search(unpaired) === -1 ? out : '';
  }

  // The final card guard (findCardLeak) also compares the percent-encoded form
  // of every answer string. There the hex digits of an escape run into the text
  // after it: " 31" encodes to "%2031", which contains a card year of 2031, so
  // ordinary page text had the whole answer withheld. Redact the word that
  // completes such a match and keep the text around it. The guard is unchanged
  // and still decides: if redacting does not satisfy it, the text is returned
  // as it came and the answer is withheld as before.
  function redactCardEscapeCollisions(text, cardValues, mark = '[redacted]') {
    try {
      const wanted = [...new Set(cardValues.filter(s => typeof s === 'string' && s.length >= 3).map(s => encodeURIComponent(s).toLowerCase()))];
      if (!wanted.length) return text;
      // Encode as the guard does, keeping where each character's encoding starts.
      const chars = [...text], lower = text.toLowerCase(), starts = [];
      let enc = '', at = 0;
      for (const ch of chars) {
        const n = ch.toLowerCase().length;
        starts.push(enc.length);
        enc += encodeURIComponent(lower.slice(at, at + n));
        at += n;
      }
      starts.push(enc.length);
      const hit = chars.map(() => false);
      for (const w of wanted) {
        for (let k = enc.indexOf(w); k !== -1; k = enc.indexOf(w, k + 1)) {
          for (let i = 0; i < chars.length; i++) if (starts[i] >= k && starts[i + 1] <= k + w.length) hit[i] = true;
        }
      }
      if (!hit.includes(true)) return text;
      // Take the whole word, not part of a number.
      const word = i => /^[a-z0-9]$/.test(enc.slice(starts[i], starts[i + 1]));
      for (let i = 0; i < chars.length; i++) {
        if (!hit[i] || !word(i)) continue;
        for (let j = i - 1; j >= 0 && word(j) && !hit[j]; j--) hit[j] = true;
        if (i + 1 < chars.length && word(i + 1)) hit[i + 1] = true;
      }
      let out = '';
      for (let i = 0; i < chars.length; i++) {
        if (!hit[i]) out += chars[i];
        else if (i === 0 || !hit[i - 1]) out += mark;
      }
      return findCardLeak(out, cardValues) ? text : out;
    } catch {
      return text;
    }
  }

  const ALLOWED_RECOVERY_OPTIONS = new Set(['passkey', 'password', 'totp', 'sms', 'email', 'push']);
  function challengeFields(f, windowId = null) {
    const meta = {};
    if (typeof windowId === 'string' && /^0x[0-9a-f]+$/i.test(windowId)) meta.window_id = windowId;
    const title = scrubChallengeText(f?.pageTitle || '', 120);
    if (title) meta.page_title = title;
    const excerpt = scrubChallengeText(f?.promptExcerpt || '', 160);
    if (excerpt) meta.prompt_excerpt = excerpt;
    if (Array.isArray(f?.recoveryOptions)) {
      const safeOpts = [...new Set(f.recoveryOptions.filter(v => typeof v === 'string' && ALLOWED_RECOVERY_OPTIONS.has(v)))];
      if (safeOpts.length) meta.recovery_options = safeOpts;
    }
    return meta;
  }

  const labelsOf = entry => (entry?.accounts || []).map(a => a.account);
  const choicesOf = entry => (entry?.accounts || []).map(a => ({
    label: a.account,
    ref: a.ref,
    has: kindsOf(a),
    label_from: a.labelFrom || 'none',
    ...(a.cookies?.length ? { session_verified: Boolean(a.sessionVerified) } : {}),
  }));

  function parseSiteOrThrow(rawSite) {
    const parsed = parseSiteInput(rawSite);
    if (!parsed.ok) throw new VaultError(parsed.code || 'ARGUMENT_INVALID');
    return parsed;
  }

  // An OAuth or OpenID authorization request (client_id together with redirect_uri, response_type, scope, or PAR/JAR
  // request_uri/request, or on an authorize/consent path — including nested inside login redirect params like return_to,
  // continue, or next) asks the account holder to grant an application access. A sign-in never has to be pointed straight
  // at one: a stored site that uses "Sign in with ..." sends the browser there itself, and the consent then appears inside
  // that sign-in. Refusing an explicit one keeps an agent that a page has steered from granting a third-party app access
  // with a stored session (2026-11-28 security review).
  const OAUTH_WRAPPER_PARAMS = new Set(['return_to', 'continue', 'next', 'redirect', 'redirect_to', 'goto', 'target']);

  function isDirectOAuthAuthorizationRequest(u) {
    const keys = new Set();
    for (const k of u.searchParams.keys()) keys.add(k.toLowerCase());
    if (!keys.has('client_id')) return false;
    if (keys.has('redirect_uri') || keys.has('response_type') || keys.has('scope') || keys.has('request_uri') || keys.has('request')) {
      return true;
    }
    return /\/(?:o\/)?oauth2?\/(?:v[0-9.]+\/)?(?:authorize|auth)(?:\/|$)|\/login\/oauth\/authorize(?:\/|$)|\/signin\/oauth(?:\/|$)|\/connect\/authorize(?:\/|$)|\/authorize(?:\/|$)/i.test(u.pathname);
  }

  function isOAuthAuthorizationRequest(u, depth = 0) {
    if (isDirectOAuthAuthorizationRequest(u)) return true;
    if (depth >= 2) return false;
    for (const [k, rawVal] of u.searchParams.entries()) {
      if (!OAUTH_WRAPPER_PARAMS.has(k.toLowerCase())) continue;
      const val = String(rawVal || '').trim();
      if (!val || val.length > 2048) continue;
      let nested = null;
      try {
        nested = /^https?:\/\//i.test(val) ? new URL(val) : (val.startsWith('/') ? new URL(val, u.origin) : null);
      } catch {
        nested = null;
      }
      if (nested && isOAuthAuthorizationRequest(nested, depth + 1)) return true;
    }
    return false;
  }

  function assertNotOAuthUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return;
    let u; try { u = new URL(rawUrl.trim()); } catch { return; }
    if (isOAuthAuthorizationRequest(u)) throw new VaultError('URL_IS_OAUTH_REQUEST');
  }

  function targetUrl(site, rec, override, { allowSibling = false } = {}) {
    const raw = override || rec?.checkUrl || `https://${site}/`;
    let u; try { u = new URL(raw); } catch { throw new VaultError('URL_INVALID'); }
    if (!/^https?:$/.test(u.protocol) || u.username || u.password) throw new VaultError('URL_INVALID');
    const onSite = hostMatches(u.hostname, site);
    const onSibling = !onSite && allowSibling && sameRegistrableDomain(u.hostname, site);
    if (!onSite && !onSibling) throw new VaultError('URL_OUTSIDE_SITE');
    if (override && isOAuthAuthorizationRequest(u)) throw new VaultError('URL_IS_OAUTH_REQUEST');
    if (onSibling) {
      const verdict = policy.check(u.hostname);
      if (!verdict.allowed) throw new VaultError(verdict.code);
    }
    if (u.protocol === 'http:' && !isLoopback(u.hostname)) throw new VaultError('URL_NOT_HTTPS');
    return u.href;
  }

  // The named account, or the site's only account. Several and none named:
  // ACCOUNT_REQUIRED with the labels; never a guess.
  function pick(site, entry, account) {
    if (account !== null) {
      const acc = findAccount(entry, account);
      if (!acc) throw new VaultError('ACCOUNT_NOT_FOUND', { site, labels: labelsOf(entry) });
      return acc;
    }
    if (entry.accounts.length === 1) return entry.accounts[0];
    /*ACCOUNT-GUARD*/
    throw new VaultError('ACCOUNT_REQUIRED', { site, labels: labelsOf(entry) });
  }

  // THE SCOPE GUARD. Every use tool passes through here before it touches a
  // record or a browser. The scope is re-read from disk on every call.
  function gate(requestedHost, account = null) {
    const verdict = policy.check(requestedHost);
    /*SCOPE-GUARD*/
    if (!verdict.allowed) throw new VaultError(verdict.code);
    const sitesMap = snapshot().sites;
    let site = requestedHost;
    let requestedSite = null;
    let impliedHostUrl = null;
    if (!sitesMap[site]?.accounts?.length) {
      const aliased = resolveStoredSiteAlias(requestedHost, sitesMap, s => policy.check(s));
      if (!aliased.ok) {
        throw new VaultError(aliased.code, {
          site: requestedHost,
          ...(aliased.candidateSites?.length ? { candidateSites: aliased.candidateSites } : {}),
        });
      }
      site = aliased.site;
      requestedSite = aliased.requestedSite;
      impliedHostUrl = aliased.impliedHostUrl;
    }
    const entry = sitesMap[site];
    if (!entry || !entry.accounts?.length) throw new VaultError('NO_RECORD', { site: requestedHost });
    const acc = pick(site, entry, account);
    const resolved = resolveAccountMarker(entry, acc);
    return {
      site,
      requestedSite,
      impliedHostUrl,
      label: acc.account,
      rec: { ...acc, checkUrl: entry.checkUrl, marker: resolved.marker, markerCheck: resolved.check },
    };
  }

  function freshRec(site, label, fallbackRec = null) {
    const entry = snapshot().sites[site];
    const acc = entry ? findAccount(entry, label) : null;
    if (!acc) {
      if (fallbackRec) return { ...fallbackRec };
      throw new VaultError('NO_RECORD');
    }
    const resolved = resolveAccountMarker(entry, acc);
    return { ...acc, checkUrl: entry.checkUrl, marker: resolved.marker, markerCheck: resolved.check };
  }

  // Auto-discover a stored identity provider for `requestedHost` when the
  // caller did not name one. Cross-domain IdPs (e.g. auth.example.org feeding
  // google.com) are invisible to same-registrable-domain aliasing, so when the
  // primary gate fails for a named account, scan stored sites for an account
  // that answers to it and holds a usable login or session. Every candidate is
  // scope-checked; a tie between distinct sites is ambiguous and yields null.
  function discoverSsoHint(requestedHost, account) {
    if (typeof account !== 'string' || !account.trim() || !validLabel(account) || sameLabel(account, PLACEHOLDER)) return null;
    const reg = registrableDomain(requestedHost);
    const canonical = reg ? (CANONICAL_IDP_BY_REG[reg] || []) : [];
    const sitesMap = snapshot().sites;
    const matches = [];
    for (const [site, entry] of Object.entries(sitesMap)) {
      if (site === requestedHost || !entry?.accounts?.length) continue;
      if (!policy.check(site).allowed) continue;
      for (const a of entry.accounts) {
        const usable = Boolean(a.login) || (Array.isArray(a.cookies) && a.cookies.length > 0);
        if (!usable) continue;
        const matchesAccount = answersTo(a, account)
          || (typeof a.login?.username === 'string' && sameLabel(a.login.username, account));
        if (!matchesAccount) continue;
        const score = canonical.includes(site) ? 3 : (AUTH_PORTAL_SUBDOMAIN_RE.test(site) ? 2 : 1);
        matches.push({ site, acc: a, score });
      }
    }
    if (!matches.length) return null;
    const top = Math.max(...matches.map(m => m.score));
    const topSites = [...new Set(matches.filter(m => m.score === top).map(m => m.site))];
    if (topSites.length !== 1) return null;
    const hit = matches.find(m => m.score === top && m.site === topSites[0]);
    const resolved = resolveAccountMarker(sitesMap[hit.site], hit.acc);
    return {
      site: hit.site,
      label: hit.acc.account,
      rec: { ...hit.acc, checkUrl: sitesMap[hit.site].checkUrl, marker: resolved.marker, markerCheck: resolved.check },
    };
  }

  function gateWithOptionalSso(requestedHost, account = null, ssoSiteRaw = null, ssoAccount = null) {
    let ssoHint = null;
    if (ssoSiteRaw) {
      try {
        ssoHint = gate(parseSiteOrThrow(ssoSiteRaw).host, ssoAccount || null);
      } catch {
        // A named IdP with no stored account for it must not mask a
        // discoverable one: fall through to discovery below.
        ssoHint = null;
      }
    }
    try {
      const primary = gate(requestedHost, account);
      return { ...primary, ssoHint, bootstrapFromSso: false };
    } catch (e) {
      const bootstrapable = e instanceof VaultError &&
        (e.code === 'NO_RECORD' || (e.code === 'ACCOUNT_NOT_FOUND' && Boolean(account)));
      if (!bootstrapable) throw e;
      if (!ssoHint && account) ssoHint = discoverSsoHint(requestedHost, account);
      if (!ssoHint) throw e;
      const bootLabel = account || ssoHint.label;
      return {
        site: requestedHost,
        requestedSite: null,
        impliedHostUrl: null,
        label: bootLabel,
        rec: { account: bootLabel, cookies: [] },
        ssoHint,
        bootstrapFromSso: true,
      };
    }
  }

  function resolveRedirectIdp(curHost, primarySite, primaryLabel, primaryRec, ssoHint = null) {
    if (!curHost || hostMatches(curHost, primarySite) || sameRegistrableDomain(curHost, primarySite)) return null;
    if (!policy.check(curHost).allowed) return null;
    const sitesMap = snapshot().sites;
    let idpSite = curHost;
    if (!sitesMap[idpSite]?.accounts?.length) {
      const aliased = resolveStoredSiteAlias(curHost, sitesMap, s => policy.check(s));
      if (!aliased.ok) return null;
      idpSite = aliased.site;
    }
    if (!policy.check(idpSite).allowed) return null;
    const entry = sitesMap[idpSite];
    if (!entry?.accounts?.length) return null;
    let acc = null;
    if (ssoHint && (ssoHint.site === idpSite || hostMatches(curHost, ssoHint.site))) {
      acc = findAccount(entry, ssoHint.label);
    }
    if (!acc && entry.accounts.length === 1) acc = entry.accounts[0];
    if (!acc) {
      const matchHint = [primaryRec?.login?.username, primaryLabel].find(v => typeof v === 'string' && v && v !== PLACEHOLDER);
      if (matchHint) {
        const matches = entry.accounts.filter(a => answersTo(a, matchHint));
        if (matches.length === 1) acc = matches[0];
      }
    }
    if (!acc) return null;
    const resolved = resolveAccountMarker(entry, acc);
    return {
      site: idpSite,
      label: acc.account,
      rec: { ...acc, checkUrl: entry.checkUrl, marker: resolved.marker, markerCheck: resolved.check },
    };
  }

  function passkeyForSite(site, url, rec) {
    if (!validPasskey(rec?.passkey)) return null;
    let rpId;
    try { rpId = normalizeSite(rec.passkey.rpId); } catch { return null; }
    let urlHost = '';
    try { urlHost = new URL(url).hostname.toLowerCase(); } catch { urlHost = ''; }
    const ok = hostMatches(site, rpId) || hostMatches(rpId, site) || sameRegistrableDomain(site, rpId)
      || (urlHost && (hostMatches(urlHost, rpId) || hostMatches(rpId, urlHost) || sameRegistrableDomain(urlHost, rpId)));
    return ok ? rec.passkey : null;
  }

  function sameCheckPath(pageUrl, checkUrl) {
    if (!pageUrl || !checkUrl) return true;
    try {
      const a = new URL(pageUrl), b = new URL(checkUrl);
      const norm = p => p.replace(/\/+$/, '') || '/';
      return a.hostname.toLowerCase() === b.hostname.toLowerCase() && norm(a.pathname) === norm(b.pathname);
    } catch { return true; }
  }

  const serial = (key, fn) => {
    const next = (chains.get(key) || Promise.resolve()).catch(() => {}).then(fn);
    chains.set(key, next);
    return next;
  };

  async function closeLive(key) {
    const entry = live.get(key);
    if (!entry) return 0;
    live.delete(key);
    clearTimeout(entry.timer);
    try { await entry.session.close(); } catch { /* already gone */ }
    return 1;
  }

  async function closeSite(site) {
    let n = 0;
    for (const [key, e] of [...live.entries()]) if (site === '*' || e.site === site) n += await closeLive(key);
    return n;
  }

  function keepLive(key, site, kind, session, ms) {
    const timer = setTimeout(() => { closeLive(key); }, ms);
    timer.unref();
    live.set(key, { site, kind, session, timer });
  }

  // Store a fresh session on the account it belongs to. Where the site reports
  // who is signed in, a session that belongs to another account is refused
  // (ACCOUNT_MISMATCH) and stored nowhere.
  // Person capture: store the password the person typed on the site's own
  // sign-in page as this account's login. Called only after the session was
  // stored for the same account. A password set directly in the vault is never
  // replaced. Returns whether a login was stored; never returns the value.
  function persistCapturedLogin(site, label, session) {
    let cred = null;
    try { cred = typeof session?.takeCapturedCredential === 'function' ? session.takeCapturedCredential() : null; } catch { cred = null; }
    if (!cred || typeof cred.password !== 'string' || !cred.password) return false;
    let host = '';
    try { host = new URL(cred.origin).hostname; } catch { return false; }
    if (!host || !hostMatches(host, site)) return false;
    const username = String(label).includes('@') ? label : (cred.username || label);
    let saved = false;
    store.transact(d => {
      const entry = d.sites[site];
      const acc = entry ? findAccount(entry, label) : null;
      if (!acc || acc.login?.setDirectlyAt) return { save: false };
      acc.login = { origin: `https://${host}`, username, password: cred.password };
      acc.loginCapturedAt = new Date().toISOString();
      saved = true;
      return undefined;
    });
    return saved;
  }

  function persistCookies(site, label, cookies, how, verifiedIdentity = null, passkeySignCount = null, { createIfMissing = false, source = 'sso' } = {}) {
    const hasCountUpdate = Number.isInteger(passkeySignCount) && passkeySignCount >= 0;
    if (!cookies.length && !hasCountUpdate && !createIfMissing) return 'OK';
    const id = cookies.length ? detectIdentity(site, cookies) : { known: false };
    let outcome = 'OK';
    store.transact(d => {
      const now = new Date().toISOString();
      let entry = d.sites[site];
      let acc = entry ? findAccount(entry, label) : null;
      if (!acc) {
        if (!createIfMissing) return { save: false };
        entry = entry || { site, accounts: [] };
        acc = {
          account: label,
          ref: newRef(),
          labelFrom: validLabel(label) ? 'saved_login' : 'admin',
          sessionVerified: true,
          source,
          createdAt: now,
        };
        entry.accounts.push(acc);
        d.sites[site] = entry;
      }
      if (verifiedIdentity && validLabel(verifiedIdentity)) {
        if (belongsElsewhere(site, entry, acc, verifiedIdentity)) { outcome = 'ACCOUNT_MISMATCH'; return { save: false }; }
        acc.siteIdentity = verifiedIdentity; acc.sessionVerified = true;
      } else if (id.known && id.signedIn) {
        if (belongsElsewhere(site, entry, acc, id.account)) { outcome = 'ACCOUNT_MISMATCH'; return { save: false }; }
        acc.siteIdentity = id.account; acc.sessionVerified = true;
      } else if (['stored_login', 'stored_login_totp', 'stored_login_phone', 'stored_login_passkey', 'stored_passkey', 'stored_sso_session', 'stored_sso_login', 'stored_sso_login_totp'].includes(how)) {
        acc.sessionVerified = true;
      } else if (how === 'person') acc.sessionVerified = false;
      if (cookies.length) acc.cookies = cookies;
      if (acc.pendingLogin?.state === 'pending_verify' && (cookies.length || acc.sessionVerified)) {
        const opId = acc.pendingLogin.operationId;
        if (opId && d.provisionOperations?.[opId]) d.provisionOperations[opId].state = 'active';
        delete acc.pendingLogin;
      }
      if (hasCountUpdate && validPasskey(acc.passkey) && passkeySignCount > (acc.passkey.signCount ?? -1)) {
        acc.passkey = { ...acc.passkey, signCount: passkeySignCount };
      }
      const succeededMethod = normalizeAuthMethod(how);
      if (succeededMethod) {
        acc.lastSuccessfulMethod = succeededMethod;
        acc.lastSuccessfulMethodAt = now;
        if (!acc.preferredMethodPinned) acc.preferredMethod = succeededMethod;
      }
      acc.refreshedAt = new Date().toISOString();
      return undefined;
    });
    return outcome;
  }

  // Clear the stale sessionVerified flag when a live probe proves the stored
  // session is dead (signed_out / invalid). The flag is set on success and was
  // previously never invalidated, so dead sessions listed as verified and
  // preflight trusted them. Never throws; a failed clear leaves the record.
  function clearSessionVerified(site, label) {
    try {
      store.transact(d => {
        const entry = d.sites[site];
        const acc = entry ? findAccount(entry, label) : null;
        if (acc && acc.sessionVerified) acc.sessionVerified = false;
        return undefined;
      });
    } catch { /* leave the record as-is */ }
  }

  // Save only an advanced passkey signature counter: never cookies, identity or session state. A real authenticator
  // advances its counter on every signature, whether or not the site then accepts the sign-in, and a site refuses any
  // later signature whose counter is not above the last one it accepted. So the counter is saved after every attempt
  // in which the software passkey signed, not only after a signed-in one: otherwise one accepted signature whose flow
  // ends some other way leaves the saved counter behind the site's for good. Only the stored passkey that signed is
  // touched, and a saved counter is never lowered.
  function persistPasskeyCount(site, label, credentialId, signCount) {
    if (!Number.isInteger(signCount) || signCount < 0) return false;
    let saved = false;
    store.transact(d => {
      const entry = d.sites[site];
      const acc = entry ? findAccount(entry, label) : null;
      if (!acc || !validPasskey(acc.passkey) || acc.passkey.credentialId !== credentialId) return { save: false };
      if (signCount <= (acc.passkey.signCount ?? -1)) return { save: false };
      acc.passkey = { ...acc.passkey, signCount };
      saved = true;
      return undefined;
    });
    return saved;
  }

  // After a sign-in attempt with the software passkey `pk`: if it signed, keep its advanced counter. Never throws;
  // the sign-in result stands either way.
  async function keepPasskeyCount(session, site, label, pk) {
    try {
      const st = typeof session?.passkeyState === 'function' ? await session.passkeyState() : null;
      if (st?.used) persistPasskeyCount(site, label, pk.credentialId, st.signCount);
    } catch { /* the counter could not be read or saved; nothing else changes */ }
  }

  // Does the site report the live session as some other account?
  function identityConflict(site, label, cookies) {
    const id = detectIdentity(site, cookies);
    if (!id.known || !id.signedIn) return false;
    const entry = snapshot().sites[site];
    const acc = findAccount(entry, label);
    return Boolean(acc && belongsElsewhere(site, entry, acc, id.account));
  }

  // Active-session identity check for sites whose driver exposes same-origin
  // session introspection (Google ListAccounts). Distinguishes active sessions
  // from signed-out account-chooser entries and catches wrong-account sessions.
  async function checkActiveAccount(session, site, label, rec, { restorePage = false, facts = null } = {}) {
    if (typeof session.activeAccounts !== 'function') return { supported: false };
    const info = await session.activeAccounts(site, { restorePage });
    if (!info || !Array.isArray(info.active)) return { supported: false };
    /*ACTIVE-ACCOUNT-GUARD*/
    if (!info.active.length) {
      const listed = Array.isArray(info.listed) ? info.listed : [];
      const entryForTitle = snapshot().sites[site];
      const accForTitle = findAccount(entryForTitle, label);
      const expectedForTitle = [accForTitle?.siteIdentity, rec?.siteIdentity, accForTitle?.login?.username, rec?.login?.username, label]
        .find(x => typeof x === 'string' && x.includes('@')) || null;
      if (site !== 'accounts.google.com' && !listed.length && expectedForTitle && facts && !facts.isAuthRoute) {
        let fHost = '';
        try { fHost = new URL(facts.url || '').hostname.toLowerCase(); } catch {}
        const titleEmails = [...new Set(String(facts.pageTitle || '').match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || [])];
        if (fHost && hostMatches(fHost, site) && titleEmails.length === 1 && sameLabel(titleEmails[0], expectedForTitle)) {
          if (accForTitle && belongsElsewhere(site, entryForTitle, accForTitle, titleEmails[0])) {
            return { supported: true, signedIn: true, mismatch: true };
          }
          return { supported: true, signedIn: true, mismatch: false, account: titleEmails[0] };
        }
      }
      return { supported: true, signedIn: false };
    }
    const entry = snapshot().sites[site];
    const acc = findAccount(entry, label);
    const expected = [acc?.siteIdentity, rec?.siteIdentity, acc?.login?.username, rec?.login?.username, label]
      .find(x => typeof x === 'string' && x.includes('@')) || null;
    if (expected) {
      const match = info.active.find(e => sameLabel(e, expected));
      if (!match) return { supported: true, signedIn: true, mismatch: true };
      if (acc && belongsElsewhere(site, entry, acc, match)) return { supported: true, signedIn: true, mismatch: true };
      return { supported: true, signedIn: true, mismatch: false, account: match };
    }
    const first = info.active[0];
    if (acc && belongsElsewhere(site, entry, acc, first)) return { supported: true, signedIn: true, mismatch: true };
    return { supported: true, signedIn: true, mismatch: false, account: first };
  }

  async function open(opts) {
    try { return await driver.open(opts); }
    catch (e) { throw new VaultError(e.code === 'NO_DISPLAY' ? 'NO_DISPLAY' : 'BROWSER_UNAVAILABLE'); }
  }

  // A client-rendered page reports "complete" before its app has drawn the
  // sign-in form or the signed-in view, so one early read sees neither. Read
  // the page until it can be told apart: a form, a challenge or the signed-in
  // marker is decisive at once; "signed in" by heuristic (no form seen) must
  // stay unchanged for a quiet period, because a form may still be drawn;
  // "unknown" is re-read until the wait runs out and then stays unknown.
  async function readPage(session, marker, first = null, markerCheck = null) {
    const end = Date.now() + wait.timeoutMs;
    const usableFirst = first && (!marker || first.markerFound !== null) ? first : null;
    let f = usableFirst || await session.facts(marker, markerCheck);
    let c = session.classify(f, { marker });
    let quietFrom = Date.now();
    for (;;) {
      const heuristic = c.state === 'signed_in' && c.basis !== 'marker';
      const decisivePicker = c.state === 'unknown' && c.basis === 'auth method selection screen';
      if ((c.state !== 'unknown' || decisivePicker) && !heuristic) break;
      if (heuristic && Date.now() - quietFrom >= wait.quietMs) break;
      if (Date.now() >= end) break;
      await new Promise(r => setTimeout(r, wait.pollMs));
      const f2 = await session.facts(marker, markerCheck);
      const c2 = session.classify(f2, { marker });
      if (c2.state !== c.state) quietFrom = Date.now();
      f = f2; c = c2;
    }
    return { f, c };
  }

  // Verify the site's recorded checkUrl when the caller opened another route
  // on the same site that does not render `rec.checkUrl`'s signed-in marker.
  async function verifyViaCheckUrl(session, rec, returnUrl = null) {
    if (!rec.marker || !rec.checkUrl) return null;
    await session.goto(rec.checkUrl);
    const checked = await readPage(session, rec.marker, null, rec.markerCheck);
    if (returnUrl && (checked.c.state === 'signed_in' || checked.c.state === 'other_account')) {
      await session.goto(returnUrl).catch(() => {});
      const back = await session.facts(rec.marker, rec.markerCheck).catch(() => null);
      if (back) return { f: back, c: checked.c };
    }
    return checked;
  }

  // Walk the sign-in steps a script can do alone. One password attempt per call
  // so a wrong stored password can never trip a site's lock-out. noPush leaves
  // a phone approval to the person (used when the steps are repeated in the
  // visible window, so one sign-in never sends two approvals).
  async function autoSignIn(session, site, label, rec, url, { noPush = false, allowPasskey = false, hardwarePasskey = false, readRelayStatus = null, passkeyWaitMs = null, ssoHint = null, explicitUrl = false } = {}) {
    let skipInitialGoto = false;
    if (session.attached && session.reusedExistingTab && typeof session.currentUrl === 'string' && /^https?:/i.test(session.currentUrl)) {
      try {
        const curHost = new URL(session.currentUrl).hostname;
        if ((hostMatches(curHost, site) || sameRegistrableDomain(curHost, site)) && (!explicitUrl || session.currentUrl === url)) {
          skipInitialGoto = true;
        }
      } catch { /* navigate normally */ }
    }
    if (!skipInitialGoto) await session.goto(url);
    let { f, c } = await readPage(session, rec.marker, null, rec.markerCheck);
    if (c.state === 'unknown' && c.basis === 'signed-in marker absent and no sign-in form' && rec.marker && rec.checkUrl && !sameCheckPath(f?.url, rec.checkUrl)) {
      const alt = await verifyViaCheckUrl(session, rec, url);
      if (alt) ({ f, c } = alt);
    }
    if (c.state === 'other_account') return { state: 'other_account', f };
    const landingHost = pageOf(f).host;
    const landedOnSite = !landingHost || hostMatches(landingHost, site) || sameRegistrableDomain(landingHost, site);
    if (c.state === 'signed_in' && landedOnSite) {
      const pkState = allowPasskey && typeof session.passkeyState === 'function'
        ? await session.passkeyState().catch(() => null)
        : null;
      const initialVia = pkState?.used ? 'stored_passkey' : (ssoHint && !(rec.cookies?.length) ? 'stored_sso_session' : 'stored_session');
      const passkeySignCount = pkState?.used ? pkState.signCount : null;
      const active = await checkActiveAccount(session, site, label, rec, { restorePage: true, facts: f });
      if (!active.supported) return { state: 'signed_in', via: initialVia, f, passkeySignCount };
      if (active.signedIn) {
        if (active.mismatch) return { state: 'other_account', f };
        return { state: 'signed_in', via: initialVia, f, verifiedIdentity: active.account, passkeySignCount };
      }
      c = { state: 'unknown', basis: 'active session list is empty' };
    }
    if (c.state === 'landing_page' && typeof session.followSignInEntry === 'function') {
      const jumped = await session.followSignInEntry().catch(() => 'no-entry');
      if (jumped === 'clicked' || jumped === 'navigated') {
        f = await session.settle(f);
        ({ f, c } = await readPage(session, rec.marker, f, rec.markerCheck));
      }
    }
    const postEntryHost = pageOf(f).host;
    const initialIdp = resolveRedirectIdp(postEntryHost, site, label, rec, ssoHint);
    const hasIdpAuth = Boolean(initialIdp && (initialIdp.rec.cookies?.length || initialIdp.rec.login))
      || Boolean(ssoHint && (ssoHint.rec.cookies?.length || ssoHint.rec.login));
    if (!rec.login && !allowPasskey && !hardwarePasskey && !hasIdpAuth) return { state: 'needs_person', needs: NEEDS[c.state] || 'sign_in', f, c };
    if ((rec.login || (ssoHint && typeof label === 'string' && label.includes('@'))) && isGoogleSite(site) && c.state === 'unknown') {
      const gUser = rec.login?.username || (typeof label === 'string' && label.includes('@') ? label : '');
      const gUrl = gUser
        ? `https://accounts.google.com/ServiceLogin?hl=en&Email=${encodeURIComponent(gUser)}`
        : 'https://accounts.google.com/ServiceLogin?hl=en';
      await session.goto(gUrl);
      f = null;
    }
    let via = rec.login ? 'stored_login' : (allowPasskey ? 'stored_passkey' : (hardwarePasskey ? 'hardware_passkey' : 'stored_sso_login'));
    let passwordTried = false; let totpTried = false; let pushTried = false; let passkeyTried = false; let landingEntryTried = false; let identifyTried = false;
    let passkeySwitchAttempts = 0; let altAuthSwitches = 0; let recoverySurfaced = false; let staySignedInClicks = 0; let consentClicks = 0;
    const loadedConsentPolicy = loadConsentPolicy(home, env);
    const injectedIdpSites = new Set(ssoHint?.rec?.cookies?.length ? [ssoHint.site] : []);
    const idpPasswordTried = new Set();
    const idpTotpTried = new Set();
    for (let step = 0; step < 10; step++) {
      ({ f, c } = await readPage(session, rec.marker, f, rec.markerCheck));
      const curHost = pageOf(f).host;
      const onPrimaryOrGoogle = !curHost || hostMatches(curHost, site) || sameRegistrableDomain(curHost, site) || (isGoogleSite(site) && isGoogleSite(curHost));
      const idp = !onPrimaryOrGoogle ? resolveRedirectIdp(curHost, site, label, rec, ssoHint) : null;
      if (idp && idp.rec.cookies?.length && !injectedIdpSites.has(idp.site) && typeof session.addCookies === 'function') {
        injectedIdpSites.add(idp.site);
        await session.addCookies(idp.rec.cookies);
        await session.goto(url);
        identifyTried = false;
        via = 'stored_sso_session';
        f = null;
        continue;
      }
      if (c.state === 'unknown' && c.basis === 'signed-in marker absent and no sign-in form' && (passwordTried || passkeyTried || idpPasswordTried.size > 0 || injectedIdpSites.size > 0) && rec.marker && rec.checkUrl && !sameCheckPath(f?.url, rec.checkUrl)) {
        const alt = await verifyViaCheckUrl(session, rec, url);
        if (alt) ({ f, c } = alt);
      }
      if (c.state === 'other_account' && onPrimaryOrGoogle) return { state: 'other_account', f };
      if (c.state === 'signed_in' && onPrimaryOrGoogle) {
        const pkState = allowPasskey && typeof session.passkeyState === 'function'
          ? await session.passkeyState().catch(() => null)
          : null;
        if (pkState?.used) via = passwordTried ? 'stored_login_passkey' : 'stored_passkey';
        const passkeySignCount = pkState?.used ? pkState.signCount : null;
        const active = await checkActiveAccount(session, site, label, rec, { restorePage: true, facts: f });
        if (!active.supported) return { state: 'signed_in', via, f, passkeySignCount };
        if (active.signedIn) {
          if (active.mismatch) return { state: 'other_account', f };
          return { state: 'signed_in', via, f, verifiedIdentity: active.account, passkeySignCount };
        }
        return { state: 'needs_person', needs: 'sign_in', f, c: { state: 'unknown' }, passwordTried };
      }
      const activeRec = idp ? idp.rec : rec;
      const usingIdp = Boolean(idp);
      const pwAlreadyTried = usingIdp ? idpPasswordTried.has(idp.site) : passwordTried;
      const otpAlreadyTried = usingIdp ? idpTotpTried.has(idp.site) : totpTried;
      if (c.state === 'stay_signed_in' && staySignedInClicks < 2 && typeof session.confirmStaySignedIn === 'function') {
        const stayVerdict = decideConsentAutoConfirm({
          loaded: loadedConsentPolicy,
          site: curHost || site,
          category: 'stay_signed_in',
          blockedReason: f?.consentBlockedReason || null,
        });
        if (!stayVerdict.allowed) {
          return { state: 'needs_person', needs: 'consent', f, c, passwordTried: passwordTried || idpPasswordTried.size > 0 };
        }
        staySignedInClicks += 1;
        const clickedStay = await session.confirmStaySignedIn().catch(() => 'no-button');
        if (clickedStay !== 'clicked') {
          return { state: 'needs_person', needs: 'sign_in', f, c, passwordTried: passwordTried || idpPasswordTried.size > 0 };
        }
        appendConsentAudit(curHost || site, 'stay_signed_in', stayVerdict.policySha256);
      } else if (c.state === 'consent' && typeof session.confirmConsent === 'function') {
        const cat = c.category || f?.consentCategory || '';
        const consentVerdict = decideConsentAutoConfirm({
          loaded: loadedConsentPolicy,
          site: curHost || site,
          category: cat,
          blockedReason: f?.consentBlockedReason || null,
        });
        if (!consentVerdict.allowed || consentClicks >= (consentVerdict.maxClicksPerSignIn || 2)) {
          return { state: 'needs_person', needs: 'consent', f, c, passwordTried: passwordTried || idpPasswordTried.size > 0 };
        }
        consentClicks += 1;
        const expectedAcct = activeRec.login?.username || label || '';
        const clickedConsent = await session.confirmConsent(cat, expectedAcct).catch(() => 'no-button');
        if (clickedConsent !== 'clicked') {
          return { state: 'needs_person', needs: 'consent', f, c, passwordTried: passwordTried || idpPasswordTried.size > 0 };
        }
        appendConsentAudit(curHost || site, cat, consentVerdict.policySha256);
      } else if (c.state === 'landing_page' && !landingEntryTried && typeof session.followSignInEntry === 'function') {
        landingEntryTried = true;
        const jumped = await session.followSignInEntry().catch(() => 'no-entry');
        if (jumped !== 'clicked' && jumped !== 'navigated') {
          return { state: 'needs_person', needs: 'sign_in', f, c, passwordTried: passwordTried || idpPasswordTried.size > 0 };
        }
      } else if (c.state === 'identify_form') {
        if (activeRec.login?.username) {
          if (await session.fill('username', activeRec.login.username, true) === 'no-field') return { state: 'needs_person', needs: 'sign_in', f, c, passwordTried: passwordTried || idpPasswordTried.size > 0 };
          if (usingIdp) via = 'stored_sso_login';
        } else if (!usingIdp && ssoHint && !identifyTried && typeof label === 'string' && label && label !== PLACEHOLDER) {
          identifyTried = true;
          if (await session.fill('username', label, true) === 'no-field') return { state: 'needs_person', needs: 'sign_in', f, c, passwordTried: passwordTried || idpPasswordTried.size > 0 };
          via = ssoHint.rec?.cookies?.length ? 'stored_sso_session' : 'stored_sso_login';
        } else if (!usingIdp && (allowPasskey || hardwarePasskey) && !passkeyTried && typeof session.triggerPasskey === 'function' && await session.triggerPasskey().catch(() => 'no-button') === 'clicked') {
          passkeyTried = true; via = allowPasskey ? 'stored_passkey' : 'hardware_passkey';
        } else {
          return { state: 'needs_person', needs: 'sign_in', f, c, passwordTried: passwordTried || idpPasswordTried.size > 0 };
        }
      } else if (hardwarePasskey && !allowPasskey && !passkeyTried && passkeySwitchAttempts < 2
        && !((activeRec?.preferredMethod || activeRec?.lastSuccessfulMethod) !== 'passkey' && (f?.hasPassword || f?.hasPasswordOption) && !f?.activeKeyChallenge && activeRec?.login && !pwAlreadyTried && (passkeyWaitMs === null || passkeyWaitMs === undefined) && !readRelayStatus?.()?.operationPending)
        && (c.state === 'login_form' || c.state === 'push' || c.state === 'unknown')
        && f?.hasPasskeyOption && typeof session.chooseAuthMethod === 'function') {
        // Owner Passkey-First Rule: when a site offers passkey/security key AND hardware FIDO relay is connected,
        // prefer and click the passkey/security-key option FIRST so the host computer touch-cue alert fires immediately.
        const pkChoice = await session.chooseAuthMethod('passkey').catch(() => 'no-option');
        if (pkChoice === 'clicked' || pkChoice === 'clicked-toggle') {
          passkeySwitchAttempts += 1;
          via = 'hardware_passkey';
        } else {
          return { state: 'needs_person', needs: NEEDS[c.state] || 'unknown', f, c, passwordTried: passwordTried || idpPasswordTried.size > 0 };
        }
      } else if (c.state === 'login_form') {
        if (!activeRec.login) {
          if (!usingIdp && (allowPasskey || hardwarePasskey) && !passkeyTried && typeof session.triggerPasskey === 'function' && await session.triggerPasskey().catch(() => 'no-button') === 'clicked') {
            passkeyTried = true; via = allowPasskey ? 'stored_passkey' : 'hardware_passkey';
          } else {
            return { state: 'needs_person', needs: 'sign_in', f, c, passwordTried: passwordTried || idpPasswordTried.size > 0 };
          }
        } else {
          if (pwAlreadyTried) {
            // Never replay a rejected password; surface alternate recovery options (SMS/email/push) cleanly once.
            if (!recoverySurfaced && f?.hasAltMethodToggle && typeof session.chooseAuthMethod === 'function') {
              recoverySurfaced = true;
              const toggled = await session.chooseAuthMethod('other_ways').catch(() => 'no-option');
              if (toggled === 'clicked' || toggled === 'clicked-toggle') {
                const fRec = await session.settle(f).catch(() => null);
                const readRec = fRec ? await readPage(session, rec.marker, fRec, rec.markerCheck).catch(() => null) : null;
                return { state: 'needs_person', needs: 'sign_in', f: readRec?.f || fRec || f, c, rejected: true, passwordTried: true };
              }
            }
            return { state: 'needs_person', needs: 'sign_in', f, c, rejected: true, passwordTried: true };
          }
          if (f.hasUser && activeRec.login.username) await session.fill('username', activeRec.login.username, false);
          if (await session.fill('password', activeRec.login.password, true) === 'no-field') return { state: 'needs_person', needs: 'sign_in', f, c, passwordTried: passwordTried || idpPasswordTried.size > 0 };
          if (usingIdp) { idpPasswordTried.add(idp.site); via = 'stored_sso_login'; }
          else { passwordTried = true; }
        }
      } else if (c.state === 'passkey'
        && !((activeRec?.preferredMethod || activeRec?.lastSuccessfulMethod) !== 'passkey' && (f?.hasPasswordOption || f?.hasAltMethodToggle) && !f?.activeKeyChallenge && activeRec?.login && !pwAlreadyTried && !allowPasskey && (passkeyWaitMs === null || passkeyWaitMs === undefined) && !readRelayStatus?.()?.operationPending)
        && ((!usingIdp && allowPasskey) || hardwarePasskey) && !passkeyTried) {
        passkeyTried = true;
        let pkState = allowPasskey && typeof session.passkeyState === 'function' ? await session.passkeyState().catch(() => null) : null;
        if (!pkState?.used) {
          let clicked = typeof session.triggerPasskey === 'function'
            ? await session.triggerPasskey().catch(() => 'no-button')
            : 'no-button';
          if (clicked === 'no-button' && typeof session.chooseAuthMethod === 'function' && f?.hasPasskeyOption) {
            const alt = await session.chooseAuthMethod('passkey').catch(() => 'no-option');
            if (alt === 'clicked') clicked = 'clicked';
          }
          if (clicked === 'no-button' && !hardwarePasskey) {
            const briefEnd = Date.now() + 2000;
            while (Date.now() < briefEnd) {
              await new Promise(r => setTimeout(r, 200));
              pkState = typeof session.passkeyState === 'function' ? await session.passkeyState().catch(() => null) : null;
              if (pkState?.used) break;
            }
            if (!pkState?.used) return { state: 'needs_person', needs: 'passkey', f, c, passwordTried };
          }
        }
        if (hardwarePasskey && !allowPasskey) {
          const envWait = env.TEVAULT_HARDWARE_KEY_TIMEOUT_MS !== undefined
            ? Number(env.TEVAULT_HARDWARE_KEY_TIMEOUT_MS)
            : Number(process.env.TEVAULT_HARDWARE_KEY_TIMEOUT_MS);
          const rawWait = passkeyWaitMs !== null && passkeyWaitMs !== undefined
            ? Number(passkeyWaitMs)
            : (Number.isFinite(envWait) ? envWait : 35000);
          const hwWaitMs = Math.max(0, Math.min(Number.isFinite(rawWait) ? rawWait : 35000, 300000));
          const pollMs = Math.max(10, Math.min(Number(env.TEVAULT_HARDWARE_KEY_POLL_MS || process.env.TEVAULT_HARDWARE_KEY_POLL_MS) || 250, 2000));
          const wr = await waitForPasskeySession({
            session,
            site,
            label,
            marker: rec.marker,
            markerCheck: rec.markerCheck,
            readRelayStatus,
            decideConsent: ({ site: s, category, blockedReason }) => decideConsentAutoConfirm({ loaded: loadedConsentPolicy, site: s, category, blockedReason }),
            onConsentConfirmed: ({ site: s, category, policySha256 }) => appendConsentAudit(s || site, category, policySha256),
            timeoutMs: hwWaitMs,
            pollIntervalMs: pollMs,
          });
          if (wr.state === 'other_account') return { state: 'other_account', f: wr.f || f };
          if (wr.state === 'signed_in') {
            via = passwordTried ? 'stored_login_passkey' : 'hardware_passkey';
            f = wr.f || f;
            continue;
          }
          if (wr.state === 'advanced') {
            via = passwordTried ? 'stored_login_passkey' : 'hardware_passkey';
            f = wr.f || f;
            continue;
          }
          if (wr.f?.hasPasswordOption && !wr.f?.activeKeyChallenge && activeRec?.login && !pwAlreadyTried && (passkeyWaitMs === null || passkeyWaitMs === undefined) && typeof session.chooseAuthMethod === 'function') {
            const sw = await session.chooseAuthMethod('password').catch(() => 'no-option');
            if (sw === 'clicked' || sw === 'clicked-toggle') {
              altAuthSwitches += 1;
              f = await session.settle(wr.f).catch(() => wr.f);
              continue;
            }
          }
          return {
            state: 'passkey_pending',
            needs: 'passkey',
            passkey_pending: wr.passkey_pending,
            f: wr.f || f,
            c: wr.c || c,
            passwordTried: passwordTried || idpPasswordTried.size > 0,
          };
        }
        const verifyEnd = Date.now() + 6000;
        while (Date.now() < verifyEnd) {
          const fNext = await session.facts(rec.marker, rec.markerCheck).catch(() => null);
          if (fNext && (!fNext.passkey || fNext.markerFound)) { f = fNext; break; }
          await new Promise(r => setTimeout(r, 250));
        }
        via = passwordTried ? 'stored_login_passkey' : 'stored_passkey';
        continue;
      } else if (c.state === 'otp' && activeRec.totp && !otpAlreadyTried) {
        if (await session.fill('otp', totpCode(activeRec.totp), true) === 'no-field') return { state: 'needs_person', needs: 'otp', f, c, passwordTried: passwordTried || idpPasswordTried.size > 0 };
        if (usingIdp) { idpTotpTried.add(idp.site); via = 'stored_sso_login_totp'; }
        else { totpTried = true; via = 'stored_login_totp'; }
      } else if (!usingIdp && hardwarePasskey && !allowPasskey && !passkeyTried && passkeySwitchAttempts < 2
        && c.state === 'push' && f?.hasAltMethodToggle && typeof session.chooseAuthMethod === 'function') {
        // When default screen is push and hardware relay is connected, open "Other ways to sign in" first so
        // passkey is preferred if offered (and if passkey isn't offered, next iteration cleanly falls back to password/TOTP).
        const toggled = await session.chooseAuthMethod('other_ways').catch(() => 'no-option');
        if (toggled === 'clicked' || toggled === 'clicked-toggle') {
          passkeySwitchAttempts += 1;
        } else {
          return { state: 'needs_person', needs: 'push', f, c, passwordTried: passwordTried || idpPasswordTried.size > 0 };
        }
      } else if ((c.state === 'push' || c.state === 'passkey' || c.state === 'unknown')
        && activeRec.login && !pwAlreadyTried && altAuthSwitches < 2
        && (f?.hasPasswordOption || f?.hasAltMethodToggle)
        && typeof session.chooseAuthMethod === 'function') {
        // D1885 fallback: when passkey is unavailable or relay is disconnected, switch from default push/passkey to stored password.
        const switched = await session.chooseAuthMethod('password').catch(() => 'no-option');
        if (switched === 'clicked' || switched === 'clicked-toggle') {
          altAuthSwitches += 1;
        } else {
          return { state: 'needs_person', needs: NEEDS[c.state] || 'unknown', f, c, passwordTried: passwordTried || idpPasswordTried.size > 0 };
        }
      } else if ((c.state === 'push' || c.state === 'passkey' || c.state === 'unknown')
        && activeRec.totp && !otpAlreadyTried && altAuthSwitches < 2
        && (f?.hasTotpOption || f?.hasAltMethodToggle)
        && typeof session.chooseAuthMethod === 'function') {
        // D1885 fallback: switch from default push/passkey to stored TOTP code when available.
        const switched = await session.chooseAuthMethod('totp').catch(() => 'no-option');
        if (switched === 'clicked' || switched === 'clicked-toggle') {
          altAuthSwitches += 1;
        } else {
          return { state: 'needs_person', needs: NEEDS[c.state] || 'unknown', f, c, passwordTried: passwordTried || idpPasswordTried.size > 0 };
        }
      } else if (c.state === 'push' && approvePush && !pushTried && !noPush) {
        pushTried = true;
        const pr = await approvePush({ site: usingIdp ? idp.site : site, label: usingIdp ? idp.label : label, facts: f }).catch(() => ({ approved: false }));
        if (!pr?.approved) return { state: 'needs_person', needs: 'push', f, c, passwordTried: passwordTried || idpPasswordTried.size > 0 };
        via = usingIdp ? 'stored_sso_login' : 'stored_login_phone';
      } else {
        if ((c.state === 'push' || c.state === 'passkey') && !recoverySurfaced && f?.hasAltMethodToggle && typeof session.chooseAuthMethod === 'function') {
          recoverySurfaced = true;
          const toggled = await session.chooseAuthMethod('other_ways').catch(() => 'no-option');
          if (toggled === 'clicked' || toggled === 'clicked-toggle') {
            const fRec = await session.settle(f).catch(() => null);
            const readRec = fRec ? await readPage(session, rec.marker, fRec, rec.markerCheck).catch(() => null) : null;
            return { state: 'needs_person', needs: NEEDS[c.state] || 'unknown', f: readRec?.f || fRec || f, c, passwordTried: passwordTried || idpPasswordTried.size > 0 };
          }
        }
        return { state: 'needs_person', needs: NEEDS[c.state] || 'unknown', f, c, passwordTried: passwordTried || idpPasswordTried.size > 0 };
      }
      f = await session.settle(f);
    }
    return { state: 'needs_person', needs: 'unknown', f, c, passwordTried: passwordTried || idpPasswordTried.size > 0 };
  }

  // Open the visible window for a person and remember it so the next call can
  // pick up the result. The window continues from where the hidden attempt
  // stopped: it starts with that attempt's cookies for this site and, when
  // `replay` is set, repeats the steps a script can do, so the person is shown
  // the step that needs them (a passkey, a code, a puzzle) and not an empty
  // sign-in form. Returns the window and what it shows (r, null without replay).
  function currentRelayStatus() {
    if (typeof driver.hardwarePasskeyInfo === 'function') {
      try { return driver.hardwarePasskeyInfo(); } catch { /* fall through */ }
    }
    if (typeof driver.hasHardwarePasskey === 'function') {
      const connected = Boolean(driver.hasHardwarePasskey());
      return { connected, device: connected ? 'teharness-passkey-relay' : null, operationPending: false, completedOperations: 0 };
    }
    return readHardwareFidoRelay(env);
  }

  async function handOff(key, site, label, rec, url, { cookies = [], replay = false, hardwarePasskey = false, passkeyWaitMs = null, ssoHint = null, display = null } = {}) {
    const session = await open({ cookies, visible: true, ...(display ? { display } : {}), ...(hardwarePasskey ? { hardwarePasskey: true, site } : {}) });
    let r = null;
    try {
      if (replay) r = await autoSignIn(session, site, label, rec, url, { noPush: true, hardwarePasskey, readRelayStatus: currentRelayStatus, passkeyWaitMs, ssoHint });
      else await session.goto(url);
    } catch { await session.close(); throw new VaultError('BROWSER_UNAVAILABLE'); }
    keepLive(key, site, 'handoff', session, 15 * 60 * 1000);
    return { session, r };
  }

  async function signInCore(site, label, url, { ssoHint = null, fallbackRec = null, createIfMissing = false, skipPersist = false, display: requestedDisplay = null, explicitUrl = false, passkeyWaitMs = null, ownerCapture = false } = {}) {
    const rec = freshRec(site, label, fallbackRec);
    const key = lkey(site, label);
    const waiting = live.get(key);
    if (waiting?.kind === 'handoff' && (!requestedDisplay || waiting.session.display === requestedDisplay)) {
      let f = await waiting.session.facts(rec.marker, rec.markerCheck).catch(() => null);
      let c = f ? waiting.session.classify(f, { marker: rec.marker }) : { state: 'unknown' };
      if (f && !f.hasPassword && f.hasPasswordOption && !f.captcha && rec.login && !waiting.passwordTried && typeof waiting.session.chooseAuthMethod === 'function') {
        let sw = await waiting.session.chooseAuthMethod('password').catch(() => 'no-option');
        if (sw === 'clicked' || sw === 'clicked-toggle') {
          f = await waiting.session.settle(f).catch(() => f);
          if (sw === 'clicked-toggle' && f && !f.hasPassword && f.hasPasswordOption) {
            const sw2 = await waiting.session.chooseAuthMethod('password').catch(() => 'no-option');
            if (sw2 === 'clicked' || sw2 === 'clicked-toggle') {
              f = await waiting.session.settle(f).catch(() => f);
            }
          }
          if (f?.hasPassword) {
            waiting.passwordTried = true;
            if (f.hasUser && rec.login.username) await waiting.session.fill('username', rec.login.username, false).catch(() => {});
            const filledPw = await waiting.session.fill('password', rec.login.password, true).catch(() => 'no-field');
            if (filledPw !== 'no-field') {
              f = await waiting.session.settle(f).catch(() => f);
            }
          }
          const afterPw = f ? await readPage(waiting.session, rec.marker, f, rec.markerCheck).catch(() => null) : null;
          if (afterPw) { f = afterPw.f; c = afterPw.c; }
        }
      }
      const handoffPolicy = loadConsentPolicy(home, env);
      const handoffHost = (() => { try { return f?.url ? new URL(f.url).hostname : site; } catch { return site; } })();
      if ((c.state === 'stay_signed_in' || f?.hasStaySignedInPrompt) && typeof waiting.session.confirmStaySignedIn === 'function') {
        const stayVerdict = decideConsentAutoConfirm({ loaded: handoffPolicy, site: handoffHost, category: 'stay_signed_in', blockedReason: f?.consentBlockedReason || null });
        if (stayVerdict.allowed) {
          const clickedStay = await waiting.session.confirmStaySignedIn().catch(() => 'no-button');
          if (clickedStay === 'clicked') {
            appendConsentAudit(handoffHost, 'stay_signed_in', stayVerdict.policySha256);
            f = await waiting.session.settle(f).catch(() => f);
            c = f ? waiting.session.classify(f, { marker: rec.marker }) : { state: 'unknown' };
          }
        }
      } else if (c.state === 'consent' && typeof waiting.session.confirmConsent === 'function') {
        const cat = c.category || f?.consentCategory || '';
        const cv = decideConsentAutoConfirm({ loaded: handoffPolicy, site: handoffHost, category: cat, blockedReason: f?.consentBlockedReason || null });
        if (cv.allowed) {
          const clickedConsent = await waiting.session.confirmConsent(cat, rec.login?.username || label || '').catch(() => 'no-button');
          if (clickedConsent === 'clicked') {
            appendConsentAudit(handoffHost, cat, cv.policySha256);
            f = await waiting.session.settle(f).catch(() => f);
            c = f ? waiting.session.classify(f, { marker: rec.marker }) : { state: 'unknown' };
          }
        }
      }
      const waitRelay = currentRelayStatus();
      if (c.state === 'passkey' && waitRelay?.connected && passkeyWaitMs !== null && passkeyWaitMs !== undefined && Number(passkeyWaitMs) > 0) {
        const pollMs = Math.max(10, Math.min(Number(env.TEVAULT_HARDWARE_KEY_POLL_MS || process.env.TEVAULT_HARDWARE_KEY_POLL_MS) || 250, 2000));
        const wr = await waitForPasskeySession({
          session: waiting.session,
          site,
          label,
          marker: rec.marker,
          markerCheck: rec.markerCheck,
          readRelayStatus: currentRelayStatus,
          decideConsent: ({ site: s, category, blockedReason }) => decideConsentAutoConfirm({ loaded: handoffPolicy, site: s, category, blockedReason }),
          onConsentConfirmed: ({ site: s, category, policySha256 }) => appendConsentAudit(s || site, category, policySha256),
          timeoutMs: Number(passkeyWaitMs),
          pollIntervalMs: pollMs,
        });
        f = wr.f || f;
        c = wr.c || (f ? waiting.session.classify(f, { marker: rec.marker }) : { state: 'unknown' });
      }
      if (c.state === 'other_account') {
        const display = waiting.session.display;
        await closeLive(key);
        return { state: 'other_account', code: 'ACCOUNT_MISMATCH', display, page: pageOf(f) };
      }
      if (c.state === 'signed_in') {
        const active = await checkActiveAccount(waiting.session, site, label, rec, { restorePage: false, facts: f });
        if (active.supported && !active.signedIn) {
          const wid = typeof waiting.session.windowId === 'function' ? await waiting.session.windowId().catch(() => null) : null;
          return { state: 'needs_person', needs: 'sign_in', window_opened: true, display: waiting.session.display, code: 'NEEDS_PERSON_WAITING', page: pageOf(f), ...challengeFields(f, wid) };
        }
        if (active.supported && active.mismatch) {
          const display = waiting.session.display;
          await closeLive(key);
          return { state: 'other_account', code: 'ACCOUNT_MISMATCH', display, page: pageOf(f) };
        }
        const capturing = Boolean(waiting.ownerCapture);
        const stored = skipPersist ? 'EPHEMERAL' : persistCookies(site, label, await waiting.session.cookies(site), 'person', active.supported ? active.account : null, null, { createIfMissing: createIfMissing || capturing, ...(capturing ? { source: 'person_capture' } : {}) });
        const display = waiting.session.display;
        if (stored === 'ACCOUNT_MISMATCH') {
          await closeLive(key);
          return { state: 'other_account', code: 'ACCOUNT_MISMATCH', display, page: pageOf(f) };
        }
        let loginCaptured = false;
        if (capturing) {
          loginCaptured = skipPersist ? false : persistCapturedLogin(site, label, waiting.session);
          await closeLive(key);
        } else if (waiting.session.attached) {
          keepLive(key, site, 'session', waiting.session, 5 * 60 * 1000);
        } else {
          await closeLive(key);
        }
        return { state: 'signed_in', via: capturing ? 'person_capture' : 'person', display, page: pageOf(f), ...(capturing ? { login_captured: loginCaptured } : {}) };
      }
      const wid = typeof waiting.session.windowId === 'function' ? await waiting.session.windowId().catch(() => null) : null;
      if (c.state === 'passkey' && waitRelay?.connected) {
        return {
          state: 'passkey_pending',
          needs: 'passkey',
          window_opened: true,
          display: waiting.session.display,
          code: 'PASSKEY_PENDING',
          page: pageOf(f),
          passkey_pending: buildPasskeyPendingPayload({ site, account: label, device: waitRelay.device, relayConnected: true }),
          ...challengeFields(f, wid),
        };
      }
      return { state: 'needs_person', needs: NEEDS[c.state] || 'unknown', window_opened: true, display: waiting.session.display, code: 'NEEDS_PERSON_WAITING', page: pageOf(f), ...challengeFields(f, wid) };
    }
    await closeLive(key);
    // Person capture: the account is not stored yet, so a person signs in. The
    // window is visible on the caller's own desktop and starts EMPTY (fresh
    // browser context), so other accounts signed in elsewhere never mix in; the
    // next call (or an ensure_auth wait) picks up the finished sign-in above.
    if (ownerCapture) {
      const session = await open({ cookies: [], visible: true, isolated: true, site, url, ...(requestedDisplay ? { display: requestedDisplay } : {}) });
      if (!session?.isolated) { try { await session?.close(); } catch { /* ignore */ } throw new VaultError('BROWSER_UNAVAILABLE'); }
      // Person capture is inline-only: the window must be the hub-streamed
      // Computer Card (attached loopback CDP browser). A fresh :0 desktop
      // window is never opened for a person; report needs_person with no
      // window so the lead opens the inline card instead.
      if (!session.attached) {
        try { await session.close(); } catch { /* ignore */ }
        return { state: 'needs_person', needs: 'sign_in', window_opened: false, code: 'PERSON_CAPTURE_INLINE_ONLY', capture: 'waiting_for_person' };
      }
      try {
        if (typeof session.armCredentialCapture === 'function') {
          try { await session.armCredentialCapture(site); } catch { /* session capture still works */ }
        }
        await session.goto(url);
      } catch { try { await session.close(); } catch { /* ignore */ } throw new VaultError('BROWSER_UNAVAILABLE'); }
      keepLive(key, site, 'handoff', session, 15 * 60 * 1000);
      const liveEntry = live.get(key);
      if (liveEntry) liveEntry.ownerCapture = true;
      const wid = typeof session.windowId === 'function' ? await session.windowId().catch(() => null) : null;
      return { state: 'needs_person', needs: 'sign_in', window_opened: true, display: session.display, code: 'NEEDS_PERSON', capture: 'waiting_for_person', ...challengeFields(null, wid) };
    }
    const pk = passkeyForSite(site, url, rec);
    const hwRelay = currentRelayStatus();
    const hwPasskey = !pk && Boolean(hwRelay?.connected);
    const initialCookies = [...(rec.cookies || []), ...(ssoHint?.rec?.cookies || [])];
    const directHwPasskey = Boolean(hwPasskey && requestedDisplay);
    const session = await open({
      cookies: initialCookies,
      visible: directHwPasskey,
      site,
      url,
      ...(directHwPasskey ? { display: requestedDisplay, hardwarePasskey: true } : {}),
      ...(pk ? { passkey: pk } : {}),
    });
    let r;
    try { r = await autoSignIn(session, site, label, rec, url, { allowPasskey: Boolean(pk), hardwarePasskey: Boolean(hwPasskey && (session.attached || directHwPasskey)), readRelayStatus: currentRelayStatus, passkeyWaitMs, ssoHint, explicitUrl }); } catch (e) { if (pk) await keepPasskeyCount(session, site, label, pk); await session.close(); if (e instanceof VaultError) throw e; throw new VaultError('BROWSER_UNAVAILABLE'); }
    // Whatever the outcome (signed in, another account, needs a person, refused), a signature advanced the counter.
    if (pk) await keepPasskeyCount(session, site, label, pk);
    if (r.state === 'other_account') {
      await session.close();
      return { state: 'other_account', code: 'ACCOUNT_MISMATCH', page: pageOf(r.f) };
    }
    if (r.state === 'signed_in') {
      let stored;
      try {
        stored = skipPersist ? 'EPHEMERAL' : persistCookies(site, label, await session.cookies(site), r.via, r.verifiedIdentity || null, r.passkeySignCount ?? null, { createIfMissing });
        if (typeof session.cleanupPasskey === 'function') await session.cleanupPasskey().catch(() => {});
      } catch (e) { await session.close(); throw e; }
      if (stored === 'ACCOUNT_MISMATCH') { await session.close(); return { state: 'other_account', code: 'ACCOUNT_MISMATCH', page: pageOf(r.f) }; }
      keepLive(key, site, 'session', session, 5 * 60 * 1000);
      return { state: 'signed_in', via: r.via, page: pageOf(r.f) };
    }
    // Unified inline browser (loopback CDP): the tab is ALREADY visible to the
    // user on the inline display. Keep this exact live tab parked as 'handoff'
    // on first MFA/OTP/passkey/push/CAPTCHA — ZERO detach, ZERO second browser,
    // ZERO login/OTP/push replay!
    if (session.attached || directHwPasskey) {
      keepLive(key, site, 'handoff', session, 15 * 60 * 1000);
      const wid = typeof session.windowId === 'function' ? await session.windowId().catch(() => null) : null;
      if (r.state === 'passkey_pending') {
        return {
          state: 'passkey_pending',
          needs: 'passkey',
          window_opened: true,
          display: session.display,
          code: 'PASSKEY_PENDING',
          page: pageOf(r.f),
          passkey_pending: r.passkey_pending || buildPasskeyPendingPayload({ site, account: label, device: hwRelay?.device, relayConnected: Boolean(hwRelay?.connected) }),
          ...challengeFields(r.f, wid),
        };
      }
      const wasRejected = Boolean(r.rejected);
      const missingTotp = r.needs === 'otp' && !rec.totp;
      const expiredCookieOnly = Boolean(rec.cookies?.length) && !rec.login && !pk && r.needs === 'sign_in' && !wasRejected;
      const winCode = wasRejected ? 'LOGIN_REJECTED' : (missingTotp ? 'TOTP_REQUIRED' : (expiredCookieOnly ? 'SESSION_EXPIRED' : 'NEEDS_PERSON'));
      return { state: 'needs_person', needs: r.needs, window_opened: true, display: session.display, code: winCode, page: pageOf(r.f), ...challengeFields(r.f, wid) };
    }
    const carried = await session.cookies(site).catch(() => []);
    await session.close();
    // The stored password is typed a second time only when the first attempt
    // shows it was accepted (the site went on to a second factor) or it was
    // never typed. A rejected or unclear attempt is never repeated.
    // TEVAULT_NO_HANDOFF_REPLAY=1 suppresses replay even on legacy hidden browsers.
    const hasAnyLogin = Boolean(rec.login || ssoHint?.rec?.login);
    const noReplay = env.TEVAULT_NO_HANDOFF_REPLAY === '1' || env.TEAA_VAULT_NO_HANDOFF_REPLAY === '1';
    const replay = !noReplay && hasAnyLogin && !r.rejected && (!r.passwordTried || ['passkey', 'otp', 'push'].includes(r.needs));
    const handoffCookies = [...carried, ...(ssoHint?.rec?.cookies || [])];
    const useHwPasskey = Boolean(hwPasskey && (r.needs === 'passkey' || r.state === 'passkey_pending' || r.f?.hasPasskeyOption || !hasAnyLogin));
    const view = await handOff(key, site, label, rec, url, { cookies: handoffCookies, replay: replay || Boolean(hwPasskey && (r.needs === 'passkey' || r.f?.hasPasskeyOption)), hardwarePasskey: useHwPasskey, passkeyWaitMs, ssoHint, display: requestedDisplay }).catch(e => e);
    if (view instanceof VaultError) {
      const missingTotpNoWin = r.needs === 'otp' && !rec.totp;
      const expiredCookieOnlyNoWin = Boolean(rec.cookies?.length) && !rec.login && !pk && r.needs === 'sign_in' && !r.rejected;
      const errCode = missingTotpNoWin ? 'TOTP_REQUIRED' : (expiredCookieOnlyNoWin ? 'SESSION_EXPIRED' : view.code);
      return { state: 'needs_person', needs: r.needs, window_opened: false, code: errCode, page: pageOf(r.f), ...challengeFields(r.f, null) };
    }
    const shown = view.r;
    if (shown?.state === 'other_account') {
      await closeLive(key);
      return { state: 'other_account', code: 'ACCOUNT_MISMATCH', page: pageOf(shown.f) };
    }
    if (shown?.state === 'signed_in') {
      let stored;
      try { stored = persistCookies(site, label, await view.session.cookies(site), shown.via, shown.verifiedIdentity || null, null, { createIfMissing }); } catch (e) { await closeLive(key); throw e; }
      await closeLive(key);
      if (stored === 'ACCOUNT_MISMATCH') return { state: 'other_account', code: 'ACCOUNT_MISMATCH', page: pageOf(shown.f) };
      return { state: 'signed_in', via: shown.via, page: pageOf(shown.f) };
    }
    // What is reported describes the window the person is looking at.
    const wid = typeof view.session.windowId === 'function' ? await view.session.windowId().catch(() => null) : null;
    if (shown?.state === 'passkey_pending') {
      return {
        state: 'passkey_pending',
        needs: 'passkey',
        window_opened: true,
        display: view.session.display,
        code: 'PASSKEY_PENDING',
        page: pageOf(shown.f),
        passkey_pending: shown.passkey_pending || buildPasskeyPendingPayload({ site, account: label, device: hwRelay?.device, relayConnected: Boolean(hwRelay?.connected) }),
        ...challengeFields(shown.f, wid),
      };
    }
    const seen = shown?.state === 'needs_person' ? shown : r;
    const wasRejected = Boolean(r.rejected || seen.rejected);
    const missingTotp = seen.needs === 'otp' && !rec.totp;
    const expiredCookieOnly = Boolean(rec.cookies?.length) && !rec.login && !pk && seen.needs === 'sign_in' && !wasRejected;
    const winCode = wasRejected ? 'LOGIN_REJECTED' : (missingTotp ? 'TOTP_REQUIRED' : (expiredCookieOnly ? 'SESSION_EXPIRED' : 'NEEDS_PERSON'));
    return { state: 'needs_person', needs: seen.needs, window_opened: true, display: view.session.display, code: winCode, page: pageOf(seen.f), ...challengeFields(seen.f, wid) };
  }

  // ---- use tools -----------------------------------------------------------
  const handlers = {
    async vault_signup_profile(args = {}) {
      const parsed = validateSignupProfileArgs(args);
      if (!parsed.ok) throw new VaultError('ARGUMENT_INVALID');
      const pre = store.read();
      if (!pre.readable) throw new VaultError(pre.code in DETAIL ? pre.code : 'STORE_UNREADABLE');
      if (parsed.action === 'get') {
        return formatSignupProfileResponse('get', pre.data.signupProfile || null);
      }
      if (pre.format === 1 && Object.keys(pre.data.sites || {}).length === 0) {
        store.migrate();
      }
      let refusal = null;
      let updated = null;
      store.transact(d => {
        const cur = d.signupProfile && typeof d.signupProfile === 'object' ? { ...d.signupProfile } : {};
        if (parsed.action === 'clear_standard_password') {
          delete cur.standardPassword;
          if (cur.credentialMode === 'standard') cur.credentialMode = 'autogenerate';
          cur.updatedAt = new Date().toISOString();
          d.signupProfile = cur;
          updated = cur;
          return;
        }
        const p = parsed.patch;
        if (p.defaultEmail !== undefined) cur.defaultEmail = p.defaultEmail;
        if (p.fallbackEmails !== undefined) cur.fallbackEmails = p.fallbackEmails;
        if (p.fullName !== undefined) cur.fullName = p.fullName;
        if (p.phone !== undefined) cur.phone = p.phone;
        if (p.standardPassword !== undefined) cur.standardPassword = p.standardPassword;
        if (p.credentialMode !== undefined) {
          if (p.credentialMode === 'standard' && !(typeof cur.standardPassword === 'string' && cur.standardPassword.length >= 8)) {
            refusal = new VaultError('ARGUMENT_INVALID');
            return { save: false };
          }
          cur.credentialMode = p.credentialMode;
        } else if (p.standardPassword !== undefined && !cur.credentialMode) {
          cur.credentialMode = 'standard';
        }
        cur.updatedAt = new Date().toISOString();
        d.signupProfile = cur;
        updated = cur;
      });
      if (refusal) throw refusal;
      return formatSignupProfileResponse(parsed.action, updated);
    },

    async vault_discover_account(args = {}) {
      assertNotOAuthUrl(args?.target_url);
      assertNotOAuthUrl(args?.url);
      if (typeof args?.site === 'string') {
        const parsedSite = parseSiteInput(args.site);
        if (parsedSite.ok && parsedSite.impliedUrl) assertNotOAuthUrl(parsedSite.impliedUrl);
      }
      return runDiscoverAccount({
        args,
        store,
        policy,
        parseSiteOrThrow,
        resolveSiteForDiscovery: host => {
          const snap = snapshot();
          if (snap.sites?.[host]?.accounts?.length) {
            const v = policy.check(host);
            return v.allowed ? { ok: true, site: host, requestedSite: null } : { ok: false, code: v.code };
          }
          return resolveStoredSiteAlias(host, snap.sites, s => policy.check(s));
        },
        openIsolatedSession: opts => {
          if (typeof driver.openIsolated === 'function') return driver.openIsolated(opts);
          return open({ ...opts, visible: false });
        },
        autoSignInSession: (session, s, lbl, accRec, u) => autoSignIn(session, s, lbl, accRec, u, { noPush: true }),
        persistCookies: (s, lbl, cks) => persistCookies(s, lbl, cks, 'stored_login'),
        exportProfileFn: enabled.has('use') ? (async ({ site: s, account: lbl }) => {
          const now = snapshot();
          const fresh = findAccount(now.sites?.[s], lbl);
          if (!fresh?.cookies?.length) return null;
          const single = now.sites[s].accounts.length === 1;
          const mine = e => e.site === s && (sameLabel(e.account, lbl) || ((e.account === null || e.account === undefined) && single));
          const dir = path.join(exportsRoot, `${s}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
          fs.mkdirSync(exportsRoot, { recursive: true, mode: 0o700 });
          const previous = now.exports.filter(mine);
          await driver.exportProfile({ dir, cookies: fresh.cookies });
          store.transact(d => { d.exports = d.exports.filter(e => !previous.some(p => p.dir === e.dir)); d.exports.push({ site: s, account: lbl, dir, at: new Date().toISOString() }); });
          for (const e of previous) fs.rmSync(e.dir, { recursive: true, force: true });
          return { ok: true, profile_dir: dir, contains: 'cookies for this site and account only; a copy, not a live profile' };
        }) : null,
        VaultErrorCtor: VaultError,
      });
    },

    async vault_provision_login(args = {}) {
      const site = parseSiteOrThrow(str(args, 'site')).host;
      const mode = str(args, 'mode');
      const operationId = str(args, 'operation_id', { max: 128 });
      if (!['create', 'reset', 'rotate', 'verify'].includes(mode) || !/^[A-Za-z0-9_-]{16,128}$/.test(operationId)) {
        throw new VaultError('ARGUMENT_INVALID');
      }
      const url = targetUrl(site, null, str(args, 'url'), { allowSibling: true });

      const preStore = store.read();
      if (!preStore.readable) throw new VaultError(preStore.code in DETAIL ? preStore.code : 'STORE_UNREADABLE');
      if (preStore.format === 1 && Object.keys(preStore.data.sites || {}).length === 0) {
        store.migrate();
      }
      const rawProfile = preStore.data?.signupProfile || null;
      const normProfile = normalizeSignupProfile(rawProfile);

      let account = accountArg(args);
      if (!account && mode === 'create' && normProfile.defaultEmail) {
        account = normProfile.defaultEmail;
      }
      if (!account) {
        if (mode === 'create') throw new VaultError('SIGNUP_PROFILE_REQUIRED');
        throw new VaultError('ARGUMENT_INVALID');
      }

      let verdict = policy.check(site);
      if (!verdict.allowed && (mode === 'create' || mode === 'reset')) {
        const loaded = policy.load();
        const explicitlyDenied = Boolean(
          !loaded.own.readable
          || (loaded.own.policy?.deny || []).includes(site)
          || (loaded.own.policy?.deny || []).includes('*')
          || loaded.own.policy?.records?.[site]?.access?.[policy.principal] === false
          || policy.leadRestricts(site)
        );
        if (!explicitlyDenied) {
          const granted = policy.grant(site);
          if (granted.ok) verdict = policy.check(site);
        }
      }
      if (!verdict.allowed) throw new VaultError(verdict.code);

      if (mode === 'verify') {
        const verificationCode = str(args, 'verification_code', { max: 32 }).trim();
        if (!verificationCode || /[\x00-\x1f\x7f]/.test(verificationCode)) throw new VaultError('ARGUMENT_INVALID');
        const snap = snapshot();
        const entry = snap.sites?.[site];
        const acc = entry ? findAccount(entry, account) : null;
        if (!acc?.pendingLogin || acc.pendingLogin.state !== 'pending_verify') {
          return { ok: false, code: 'PROVISION_CONFLICT', site, label: account, next_action: 'fix_arguments' };
        }
        const key = lkey(site, account);
        const parked = live.get(key);
        let session = parked?.session || null;
        let openedTemp = false;
        if (!session) {
          session = await open({ cookies: acc.cookies || [], visible: false, site, url });
          openedTemp = true;
          await session.goto(url);
        }
        let ver;
        try {
          ver = await submitDomVerificationCode({
            session,
            site,
            regDomain: registrableDomain(site),
            url,
            verificationCode,
          });
        } finally {
          if (openedTemp) await session.close().catch(() => {});
          else if (ver?.confirmed) await closeLive(key);
        }
        if (!ver?.confirmed) {
          return { ok: false, code: 'PROVISION_REJECTED', site, label: account, state: 'pending_verify', needs: 'otp', next_action: 'inspect_form_and_retry' };
        }
        const targetOpId = acc.pendingLogin.operationId;
        store.transact(d => {
          const a = findAccount(d.sites?.[site], account);
          if (!a) return { save: false };
          if (ver.cookies?.length) {
            a.cookies = ver.cookies;
            a.sessionVerified = true;
          }
          delete a.pendingLogin;
          if (targetOpId && d.provisionOperations?.[targetOpId]) {
            d.provisionOperations[targetOpId].state = 'active';
          }
          d.provisionOperations ||= {};
          d.provisionOperations[operationId] = { site, account, mode: 'verify', url, state: 'active' };
        });
        const listCheck = await execute({ name: 'vault_list', group: 'use' }, { site });
        if (!listCheck.ok || !listCheck.sites?.some(row => row.site === site && row.accounts.some(a => sameLabel(a.label, account) && a.has.includes('login')))) {
          return { ok: false, code: 'PROVISION_READBACK_FAILED' };
        }
        return {
          ok: true,
          code: 'OK',
          site,
          label: account,
          verified: true,
          state: 'signed_in',
          session_captured: Boolean(ver.cookies?.length),
          next_action: 'signed_in_ready',
        };
      }

      const hasCustomProvision = typeof driver.provisionLogin === 'function';
      if (!hasCustomProvision) return { ok: false, code: 'PROVISION_ADAPTER_UNAVAILABLE' };

      const fullNameArg = str(args, 'full_name', { optional: true, max: 120 });
      const phoneArg = str(args, 'phone', { optional: true, max: 40 });
      const effectiveFullName = fullNameArg ? fullNameArg.trim() : normProfile.fullName;
      const effectivePhone = phoneArg ? phoneArg.trim() : normProfile.phone;
      const useStandard = args.use_standard_credential === true
        || (args.use_standard_credential !== false && mode === 'create' && normProfile.credentialMode === 'standard' && normProfile.standardReady);
      const chosenPassword = (useStandard && typeof rawProfile?.standardPassword === 'string' && rawProfile.standardPassword.length >= 8)
        ? rawProfile.standardPassword
        : generateCompliantPassword({ length: 20, account, site });

      let pending, duplicate = false, conflict = false, createdFreshAccount = false, prevPassword = null, existingCookies = [];
      store.transact(d => {
        d.provisionOperations ||= {};
        const prev = d.provisionOperations[operationId];
        if (prev) { duplicate = true; conflict = prev.site !== site || !sameLabel(prev.account, account) || prev.mode !== mode || prev.url !== url; return { save: false }; }
        const entry = d.sites[site] || { site, accounts: [] };
        let acc = entry.accounts.find(a => sameLabel(a.account, account));
        if (acc?.pendingLogin && acc.pendingLogin.state !== 'pending_verify') { conflict = true; return { save: false }; }
        if ((mode === 'create' && acc?.login && !acc?.pendingLogin) || (mode !== 'create' && !acc?.login)) { conflict = true; return { save: false }; }
        if (!acc) {
          acc = { account, ref: newRef(), labelFrom: validLabel(account) ? 'saved_login' : 'admin', sessionVerified: false, source: 'provision', createdAt: new Date().toISOString() };
          entry.accounts.push(acc);
          createdFreshAccount = true;
        } else {
          account = acc.account;
          prevPassword = acc.login?.password || null;
          existingCookies = acc.cookies || [];
        }
        pending = { operationId, site, account, mode, url, password: chosenPassword, state: 'effect_possible' };
        acc.pendingLogin = pending;
        d.sites[site] = entry;
        d.provisionOperations[operationId] = { site, account, mode, url, state: 'effect_possible' };
      });
      if (duplicate) return { ok: false, code: conflict ? 'PROVISION_ID_CONFLICT' : 'PROVISION_ALREADY_ATTEMPTED' };
      if (conflict) return { ok: false, code: 'PROVISION_CONFLICT' };

      let confirmation;
      try {
        confirmation = await driver.provisionLogin({
          site,
          regDomain: registrableDomain(site),
          account,
          fullName: effectiveFullName,
          phone: effectivePhone,
          mode,
          url,
          operationId,
          password: pending.password,
          currentPassword: prevPassword,
          cookies: existingCookies,
        });
      } catch (e) {
        if (e?.code === 'PROVISION_ADAPTER_UNAVAILABLE') {
          store.transact(d => {
            delete d.provisionOperations?.[operationId];
            const entry = d.sites?.[site];
            if (entry) {
              if (createdFreshAccount) entry.accounts = entry.accounts.filter(a => !sameLabel(a.account, account));
              else { const acc = findAccount(entry, account); if (acc) delete acc.pendingLogin; }
              if (!entry.accounts.length) delete d.sites[site];
            }
          });
          return { ok: false, code: 'PROVISION_ADAPTER_UNAVAILABLE' };
        }
        return { ok: false, code: 'PROVISION_UNCERTAIN' };
      }

      if (confirmation?.outcome === 'already_exists') {
        store.transact(d => {
          if (d.provisionOperations?.[operationId]) d.provisionOperations[operationId].state = 'already_exists';
          const entry = d.sites?.[site];
          if (entry) {
            if (createdFreshAccount) entry.accounts = entry.accounts.filter(a => !sameLabel(a.account, account));
            else { const acc = findAccount(entry, account); if (acc?.pendingLogin?.operationId === operationId) delete acc.pendingLogin; }
            if (!entry.accounts.length) delete d.sites[site];
          }
        });
        return { ok: false, code: 'ACCOUNT_ALREADY_EXISTS', site, label: account, next_action: 'try_sign_in_or_reset_password' };
      }

      if (confirmation?.outcome === 'pending_verification') {
        let savedPending = false;
        store.transact(d => {
          const acc = d.sites?.[site]?.accounts?.find(a => sameLabel(a.account, account));
          const p = acc?.pendingLogin;
          if (!p || p.operationId !== operationId || p.password !== pending.password) return { save: false };
          const now = new Date().toISOString();
          if (acc.login) (acc.loginHistory ||= []).push(acc.login);
          acc.login = { origin: new URL(url).origin, username: account, password: p.password, setDirectlyAt: now };
          if (Array.isArray(confirmation.cookies) && confirmation.cookies.length) {
            acc.cookies = confirmation.cookies;
          }
          acc.pendingLogin.state = 'pending_verify';
          d.provisionOperations[operationId].state = 'pending_verify';
          savedPending = true;
        });
        if (!savedPending) {
          if (confirmation.session) await confirmation.session.close().catch(() => {});
          return { ok: false, code: 'PROVISION_UNCERTAIN' };
        }
        if (confirmation.session) {
          await closeLive(lkey(site, account));
          keepLive(lkey(site, account), site, 'handoff', confirmation.session, 15 * 60 * 1000);
        }
        const readback = await execute({ name: 'vault_list', group: 'use' }, { site });
        if (!readback.ok || !readback.sites?.some(row => row.site === site && row.accounts.some(a => sameLabel(a.label, account) && a.has.includes('login') && a.pending_login === true))) {
          return { ok: false, code: 'PROVISION_READBACK_FAILED' };
        }
        return {
          ok: true,
          code: 'PROVISION_PENDING_VERIFICATION',
          site,
          label: account,
          verified: false,
          state: 'pending_verify',
          needs: confirmation.needs || 'otp',
          next_action: 'complete_verification_then_ensure_auth',
        };
      }

      if (!confirmation || confirmation.confirmed !== true || confirmation.site !== site || !sameLabel(confirmation.account, account) || confirmation.mode !== mode || confirmation.operationId !== operationId) {
        return { ok: false, code: 'PROVISION_UNCERTAIN' };
      }
      const before = await execute({ name: 'vault_list', group: 'use' }, { site });
      if (!before.ok || !before.sites?.some(row => row.site === site && row.accounts.some(a => sameLabel(a.label, account) && a.pending_login === true))) return { ok: false, code: 'PROVISION_READBACK_FAILED' };
      let promoted = false;
      store.transact(d => {
        const acc = d.sites?.[site]?.accounts?.find(a => sameLabel(a.account, account));
        const p = acc?.pendingLogin;
        if (!p || p.operationId !== operationId || p.mode !== mode || p.url !== url || p.password !== pending.password) return { save: false };
        const now = new Date().toISOString();
        if (acc.login) (acc.loginHistory ||= []).push(acc.login);
        acc.login = { origin: new URL(url).origin, username: account, password: p.password, setDirectlyAt: now };
        if (Array.isArray(confirmation.cookies) && confirmation.cookies.length) {
          acc.cookies = confirmation.cookies;
          acc.sessionVerified = true;
          acc.capturedAt = now;
        }
        acc.pendingLogin.state = 'verifying';
        d.provisionOperations[operationId].state = 'verifying';
        promoted = true;
      });
      if (!promoted) return { ok: false, code: 'PROVISION_UNCERTAIN' };
      const after = await execute({ name: 'vault_list', group: 'use' }, { site });
      if (!after.ok || !after.sites?.some(row => row.site === site && row.accounts.some(a => sameLabel(a.label, account) && a.has.includes('login')))) return { ok: false, code: 'PROVISION_READBACK_FAILED' };
      let finalized = false;
      store.transact(d => {
        const acc = d.sites?.[site]?.accounts?.find(a => sameLabel(a.account, account));
        if (acc?.pendingLogin?.operationId !== operationId || acc.pendingLogin.state !== 'verifying' || acc.login?.password !== pending.password) return { save: false };
        delete acc.pendingLogin;
        d.provisionOperations[operationId].state = 'active';
        finalized = true;
      });
      if (!finalized) return { ok: false, code: 'PROVISION_UNCERTAIN' };
      return {
        ok: true,
        code: 'OK',
        site,
        label: account,
        verified: true,
        ...(Array.isArray(confirmation.cookies) && confirmation.cookies.length ? { session_captured: true } : {}),
      };
    },
    async vault_card_inventory(args = {}) {
      parseSiteOrThrow(str(args, 'site'));
      const r = await handlers.vault_list({});
      const requestId=str(args,'requestId',{max:128});
      const providerId=inventoryProof(env.TEAA_VAULT_KEY_FILE,env.TEAA_VAULT_WORKSPACE_ID,requestId);
      return {ok: r.ok === true, code: r.code, ...(providerId ? {providerId} : {})};
    },
    async vault_list(args = {}) {
      const siteFilterRaw = str(args, 'site', { optional: true });
      const queryFilterRaw = str(args, 'query', { optional: true, max: 200 });
      const siteFilter = siteFilterRaw !== null ? parseSiteOrThrow(siteFilterRaw).host : null;
      const queryFilter = queryFilterRaw !== null ? queryFilterRaw.trim().toLowerCase() : null;
      if (queryFilterRaw !== null && (!queryFilter || /[\x00-\x1f\x7f]/.test(queryFilter))) {
        throw new VaultError('ARGUMENT_INVALID');
      }
      const r = store.read();
      if (!r.readable) return { ok: false, code: r.code in DETAIL ? r.code : 'STORE_UNREADABLE', readable: false };
      const loadedPolicy = policy.load();
      const searchableLabels = Store.accountLabels(r.data);
      const allSites = Object.keys(r.data.sites).sort().filter(site => r.data.sites[site].accounts?.length).map(site => {
        const accounts = r.data.sites[site].accounts.map(a => ({
          label: a.account, ref: a.ref, has: kindsOf(a), label_from: a.labelFrom || 'none',
          ...(a.pendingLogin ? { pending_login: true } : {}),
          ...(a.cookies?.length ? { session_verified: Boolean(a.sessionVerified) } : {}),
          ...(AUTH_METHODS.has(a.preferredMethod) ? { preferred_method: a.preferredMethod } : {}),
          ...(AUTH_METHODS.has(a.lastSuccessfulMethod) ? { last_successful_method: a.lastSuccessfulMethod } : {}),
        }));
        const has = KIND_ORDER.filter(k => accounts.some(a => a.has.includes(k)));
        return { site, has, in_scope: policy.checkWithLoaded(site, loadedPolicy).allowed, accounts };
      });
      if (siteFilter === null && queryFilter === null) {
        const allowed = s => policy.checkWithLoaded(s, loadedPolicy).allowed;
        const inventory=inspectCardInventory(r.data.cards === undefined ? {} : r.data.cards, allowed);
        const readErrors=(r.format !== 2 || !loadedPolicy?.own?.readable || (loadedPolicy.lead && !loadedPolicy.lead.readable)) ? 1 : 0;
        return { ok: true, code: 'VAULT_NAMES_READ', readable: true, sites: allSites,
          cards: cardMetadata(r.data.cards, allowed),
          cardInventory: { version: 1, ...inventory, complete: inventory.complete && readErrors === 0, readErrors } };
      }
      const filterReg = siteFilter ? registrableDomain(siteFilter) : null;
      const sites = allSites.filter(row => {
        if (siteFilter) {
          const sameSiteOrReg = row.site === siteFilter
            || hostMatches(siteFilter, row.site)
            || hostMatches(row.site, siteFilter)
            || Boolean(filterReg && registrableDomain(row.site) === filterReg);
          if (!sameSiteOrReg) return false;
        }
        // Search the same metadata inventory already exposed by vault_list.
        // Keep every account on a matched site: a label hit never selects an identity.
        if (queryFilter && !row.site.includes(queryFilter)
            && !row.accounts.some(account => searchableLabels.has(account.label) && account.label.toLowerCase().includes(queryFilter))) return false;
        return true;
      });
      let nextAction = 'needs_owner_capture';
      let labels;
      if (sites.length === 1) {
        if (!sites[0].in_scope) nextAction = 'ask_lead_for_grant';
        else if (sites[0].accounts.length > 1) {
          nextAction = 'ambiguous_identity_specify_account';
          labels = sites[0].accounts.map(a => a.label);
        } else {
          nextAction = 'ready_to_sign_in';
        }
      } else if (sites.length > 1) {
        const exact = siteFilter ? sites.find(s => s.site === siteFilter) : null;
        if (exact) {
          if (!exact.in_scope) nextAction = 'ask_lead_for_grant';
          else if (exact.accounts.length > 1) {
            nextAction = 'ambiguous_identity_specify_account';
            labels = exact.accounts.map(a => a.label);
          } else {
            nextAction = 'ready_to_sign_in';
          }
        } else {
          nextAction = 'ambiguous_site_specify_exact';
        }
      }
      return {
        ok: true,
        code: 'VAULT_NAMES_READ',
        readable: true,
        ...(siteFilter ? { requested_site: siteFilter } : {}),
        ...(labels ? { labels } : {}),
        next_action: nextAction,
        cards: cardMetadata(r.data.cards, s => policy.checkWithLoaded(s, loadedPolicy).allowed && (!siteFilter || s === siteFilter) && (!queryFilter || s.includes(queryFilter))),
        sites,
      };
    },

    async vault_login_status(args) {
      if (args?.probe !== undefined && typeof args.probe !== 'boolean') {
        throw new VaultError('ARGUMENT_INVALID');
      }
      const doProbe = args?.probe !== false;
      const checkOne = async (rawSite, account, explicitUrl) => {
        const parsed = parseSiteOrThrow(rawSite);
        const { site, requestedSite, impliedHostUrl, label, rec: initialRec } = gate(parsed.host, account);
        const url = targetUrl(site, initialRec, explicitUrl || parsed.impliedUrl || impliedHostUrl, { allowSibling: true });
        const aliasField = requestedSite ? { requested_site: requestedSite } : {};
        return serial(lkey(site, label), async () => {
          const rec = freshRec(site, label);
          const has = kindsOf(rec);
          if (rec.inlineSession) {
            const requested = explicitUrl || parsed.impliedUrl || impliedHostUrl || rec.inlineSession.origin;
            if (requestedSite || exactOrigin(requested, site) !== rec.inlineSession.origin)
              return { ok: false, code: 'URL_OUTSIDE_SITE', site };
            const valid = doProbe && await verifyInline(rec.inlineSession.origin, label, rec.inlineSession.binding);
            return { ok: true, code: 'OK', site, label, has, stored: true,
              probe: doProbe ? (valid ? 'valid' : 'invalid') : 'skipped',
              page_state: doProbe ? (valid ? 'signed_in' : 'unknown') : 'unprobed',
              next_action: valid ? 'signed_in_ready' : 'needs_owner_capture' };
          }
          const canAutoAuth = Boolean(rec.login || validPasskey(rec.passkey));
          const stored = Boolean(rec.cookies?.length || canAutoAuth);
          const base = { site, ...aliasField, label: label, has, stored };
          if (!rec.cookies?.length) {
            return {
              ok: true, code: 'OK', ...base, probe: 'invalid', page_state: 'no_session',
              next_action: canAutoAuth ? 'ready_to_sign_in' : 'needs_owner_capture',
            };
          }
          if (!doProbe) {
            return {
              ok: true, code: 'OK', ...base, probe: 'skipped', page_state: 'unprobed',
              next_action: 'ready_to_sign_in',
            };
          }
          const session = await open({ cookies: rec.cookies, visible: false }).catch(e => e);
          if (session instanceof VaultError) {
            return {
              ok: true, code: session.code, ...base, probe: 'unknown', page_state: 'unknown',
              next_action: 'check_browser_installation',
            };
          }
          try {
            await session.goto(url);
            let { f, c } = await readPage(session, rec.marker, null, rec.markerCheck);
            if (c.state === 'unknown' && c.basis === 'signed-in marker absent and no sign-in form' && rec.marker && rec.checkUrl && !sameCheckPath(f?.url, rec.checkUrl)) {
              const alt = await verifyViaCheckUrl(session, rec);
              if (alt) ({ f, c } = alt);
            }
            if (c.state === 'other_account') {
              return { ok: true, code: 'ACCOUNT_MISMATCH', ...base, probe: 'invalid', page_state: 'other_account', next_action: 'verify_account_identity' };
            }
            if (c.state === 'signed_in') {
              const liveCookies = await session.cookies(site);
              if (identityConflict(site, label, liveCookies)) return { ok: true, code: 'ACCOUNT_MISMATCH', ...base, probe: 'invalid', page_state: 'other_account', next_action: 'verify_account_identity' };
              const active = await checkActiveAccount(session, site, label, rec, { restorePage: false, facts: f });
              if (active.supported && !active.signedIn) { clearSessionVerified(site, label); return { ok: true, code: 'OK', ...base, probe: 'invalid', page_state: 'signed_out', next_action: canAutoAuth ? 'ready_to_sign_in' : 'needs_owner_capture' }; }
              if (active.supported && active.mismatch) return { ok: true, code: 'ACCOUNT_MISMATCH', ...base, probe: 'invalid', page_state: 'other_account', next_action: 'verify_account_identity' };
              const refreshedCookies = active.supported ? await session.cookies(site) : liveCookies;
              const saved = persistCookies(site, label, refreshedCookies, 'status_refresh', active.supported ? active.account : null);
              if (saved === 'ACCOUNT_MISMATCH') return { ok: true, code: 'ACCOUNT_MISMATCH', ...base, probe: 'invalid', page_state: 'other_account', next_action: 'verify_account_identity' };
              return { ok: true, code: 'OK', ...base, probe: 'valid', page_state: 'signed_in', next_action: 'signed_in_ready' };
            }
            const probe = c.state === 'unknown' ? 'unknown' : 'invalid';
            if (probe === 'invalid') clearSessionVerified(site, label);
            return {
              ok: true,
              code: probe === 'unknown' ? 'PROBE_UNKNOWN' : 'OK',
              ...base,
              probe,
              page_state: c.state,
              ...challengeFields(f, null),
              next_action: canAutoAuth ? 'ready_to_sign_in' : (probe === 'unknown' ? 'call_vault_sign_in_first' : 'needs_owner_capture'),
            };
          } catch {
            return { ok: true, code: 'PROBE_UNKNOWN', ...base, probe: 'unknown', page_state: 'unknown', next_action: canAutoAuth ? 'ready_to_sign_in' : 'call_vault_sign_in_first' };
          }
          finally { await session.close(); }
        });
      };

      if (args?.sites !== undefined && args?.sites !== null) {
        if (!Array.isArray(args.sites) || args.sites.length < 1 || args.sites.length > 20 || args.site !== undefined || args.url !== undefined) {
          throw new VaultError('ARGUMENT_INVALID');
        }
        const sharedAccount = accountArg(args);
        const results = [];
        for (const rawItem of args.sites) {
          if (typeof rawItem !== 'string' || !rawItem || rawItem.length > 2048) {
            results.push({ ok: false, code: 'ARGUMENT_INVALID', next_action: 'fix_arguments', detail: detailFor('ARGUMENT_INVALID') });
            continue;
          }
          try {
            results.push(await checkOne(rawItem, sharedAccount, null));
          } catch (e) {
            const code = e instanceof VaultError ? e.code : (typeof e?.code === 'string' && e.code in DETAIL ? e.code : 'VAULT_ERROR');
            const row = { ok: false, code };
            if (e instanceof VaultError && e.extra.site) row.site = e.extra.site;
            if (e instanceof VaultError && Array.isArray(e.extra.labels)) {
              row.labels = e.extra.labels;
              const ch = row.site ? safeChoicesFor(row.site) : null;
              if (ch?.length) row.choices = ch;
            }
            if (e instanceof VaultError && Array.isArray(e.extra.candidateSites) && e.extra.candidateSites.length) {
              row.candidate_sites = e.extra.candidateSites;
              row.next_action = 'ambiguous_site_specify_exact';
            }
            if (!row.next_action) row.next_action = ERROR_NEXT_ACTION[code] || 'fix_arguments';
            const d = detailFor(code);
            if (d) row.detail = d;
            results.push(row);
          }
        }
        const allOk = results.every(r => r.ok === true);
        const allReady = allOk && results.every(r => r.next_action === 'signed_in_ready');
        return {
          ok: allOk,
          code: allOk ? 'OK' : 'PARTIAL_STATUS',
          results,
          next_action: allReady ? 'signed_in_ready' : (allOk ? 'ready_to_sign_in' : 'inspect_site_results'),
        };
      }

      const rawSite = str(args, 'site');
      return checkOne(rawSite, accountArg(args), str(args, 'url', { optional: true }));
    },

    async vault_sign_in(args, internal = {}) {
      const parsed = parseSiteOrThrow(str(args, 'site'));
      // Person capture is reachable only through vault_ensure_auth (second,
      // internal parameter: never set from MCP arguments) and needs the admin group.
      const ownerCaptureAllowed = internal?.ownerCapture === true && enabled.has('admin');
      const requestedDisplay = displayArg(args);
      const ssoSiteRaw = str(args, 'sso_site', { optional: true });
      const ssoAccount = str(args, 'sso_account', { optional: true, max: 320 });
      let ephSpec = null;
      if (args.ephemeral_login !== undefined && args.ephemeral_login !== null) {
        const el = args.ephemeral_login;
        if (typeof el !== 'object' || Array.isArray(el)
          || typeof el.username !== 'string' || !el.username.trim() || el.username.length > 1024
          || typeof el.password !== 'string' || !el.password || el.password.length > 1024
          || /[\x00-\x1f\x7f]/.test(el.username) || /[\x00-\x1f\x7f]/.test(el.password)
          || (el.retain_session !== undefined && typeof el.retain_session !== 'boolean')) {
          throw new VaultError('ARGUMENT_INVALID');
        }
        const verdict = policy.check(parsed.host);
        if (!verdict.allowed) throw new VaultError(verdict.code);
        const trimU = el.username.trim();
        const ephLabel = accountArg(args) || (validLabel(trimU) ? trimU : PLACEHOLDER);
        ephSpec = {
          site: parsed.host,
          label: ephLabel,
          retainSession: el.retain_session === true,
          rec: { account: ephLabel, login: { origin: `https://${parsed.host}`, username: el.username, password: el.password } },
        };
      }
      let captureSpec = null;
      let gated;
      if (ephSpec) {
        gated = { site: ephSpec.site, requestedSite: null, impliedHostUrl: null, label: ephSpec.label, rec: ephSpec.rec, ssoHint: null, bootstrapFromSso: false };
      } else {
        try {
          gated = gateWithOptionalSso(parsed.host, accountArg(args), ssoSiteRaw, ssoAccount);
        } catch (e) {
          const wanted = accountArg(args);
          if (!ownerCaptureAllowed || !(e instanceof VaultError) || !['NO_RECORD', 'ACCOUNT_NOT_FOUND'].includes(e.code)
            || ssoSiteRaw || !wanted || !validLabel(wanted) || sameLabel(wanted, PLACEHOLDER)) throw e;
          const verdict = policy.check(parsed.host);
          if (!verdict.allowed) throw new VaultError(verdict.code);
          captureSpec = { site: parsed.host, label: wanted };
          gated = { site: parsed.host, requestedSite: null, impliedHostUrl: null, label: wanted, rec: { account: wanted }, ssoHint: null, bootstrapFromSso: false };
        }
      }
      const { site, requestedSite, impliedHostUrl, label, rec, ssoHint, bootstrapFromSso } = gated;
      const explicitUrl = str(args, 'url', { optional: true });
      const url = targetUrl(site, rec, explicitUrl || parsed.impliedUrl || impliedHostUrl || rec.inlineSession?.origin, { allowSibling: true });
      const aliasField = requestedSite ? { requested_site: requestedSite } : {};
      if (rec.inlineSession) {
        if (requestedSite || exactOrigin(url, site) !== rec.inlineSession.origin) return { ok: false, code: 'URL_OUTSIDE_SITE', site };
        return serial(lkey(site, label), async () => {
          const fresh = freshRec(site, label);
          const valid = fresh.inlineSession && fresh.inlineSession.origin === rec.inlineSession.origin &&
            await verifyInline(fresh.inlineSession.origin, label, fresh.inlineSession.binding);
          return valid ? { ok: true, code: 'OK', site, label, state: 'signed_in', via: 'inline_session', next_action: 'signed_in_ready' }
            : { ok: false, code: 'SESSION_EXPIRED', site, label, next_action: 'needs_owner_capture' };
        });
      }
      let passkeyWaitMs = null;
      if (args.passkey_wait_ms !== undefined && args.passkey_wait_ms !== null) {
        if (!Number.isInteger(args.passkey_wait_ms) || args.passkey_wait_ms < 0 || args.passkey_wait_ms > 300000) throw new VaultError('ARGUMENT_INVALID');
        passkeyWaitMs = args.passkey_wait_ms;
      }
      const r = await serial(lkey(site, label), () => signInCore(site, label, url, { ssoHint, fallbackRec: ephSpec ? ephSpec.rec : ((bootstrapFromSso || captureSpec) ? rec : null), createIfMissing: ephSpec ? ephSpec.retainSession : (bootstrapFromSso || Boolean(captureSpec)), skipPersist: Boolean(ephSpec && !ephSpec.retainSession), display: requestedDisplay, explicitUrl: Boolean(explicitUrl || parsed.impliedUrl), passkeyWaitMs, ownerCapture: Boolean(captureSpec) }));
      if (r.state === 'signed_in') {
        return {
          ok: true,
          code: 'OK',
          site,
          ...aliasField,
          label: label,
          state: 'signed_in',
          via: ephSpec ? 'ephemeral_login' : r.via,
          auth_resolution: (r.via === 'person' || r.via === 'person_capture') ? 'completed_after_human_challenge' : (r.via === 'hardware_passkey' ? 'completed_after_hardware_passkey' : 'auto_signed_in'),
          ...(ssoHint ? { sso_site: ssoHint.site } : {}),
          page: r.page,
          ...(r.display ? { display: r.display } : {}),
          ...(typeof r.login_captured === 'boolean' ? { login_captured: r.login_captured } : {}),
          next_action: 'signed_in_ready',
        };
      }
      if (r.state === 'other_account') return { ok: false, code: 'ACCOUNT_MISMATCH', site, ...aliasField, label: label, state: 'other_account', ...(r.display ? { display: r.display } : {}), ...(r.page ? { page: r.page } : {}), next_action: 'verify_account_identity' };
      if (r.state === 'passkey_pending') {
        return {
          ok: false,
          code: 'PASSKEY_PENDING',
          site,
          ...aliasField,
          label: label,
          state: 'passkey_pending',
          auth_resolution: 'paused_for_hardware_passkey',
          needs: 'passkey',
          window_opened: !!r.window_opened,
          ...(r.window_id ? { window_id: r.window_id } : {}),
          ...(r.display ? { display: r.display } : {}),
          ...(r.page ? { page: r.page } : {}),
          ...(r.page_title ? { page_title: r.page_title } : {}),
          ...(r.prompt_excerpt ? { prompt_excerpt: r.prompt_excerpt } : {}),
          ...(r.recovery_options?.length ? { recovery_options: r.recovery_options } : {}),
          passkey_pending: r.passkey_pending,
          next_action: 'wait_for_passkey_tap_then_retry',
        };
      }
      const personCode = r.code || 'NEEDS_PERSON';
      return {
        ok: false,
        code: personCode,
        site,
        ...aliasField,
        label: label,
        state: 'needs_person',
        auth_resolution: 'paused_for_human_challenge',
        needs: r.needs,
        window_opened: !!r.window_opened,
        ...(r.window_id ? { window_id: r.window_id } : {}),
        ...(r.display ? { display: r.display } : {}),
        ...(r.page ? { page: r.page } : {}),
        ...(r.page_title ? { page_title: r.page_title } : {}),
        ...(r.prompt_excerpt ? { prompt_excerpt: r.prompt_excerpt } : {}),
        ...(r.recovery_options?.length ? { recovery_options: r.recovery_options } : {}),
        next_action: r.window_opened ? 'wait_for_person_then_retry' : (ERROR_NEXT_ACTION[personCode] || 'needs_owner_capture'),
      };
    },

    async vault_ensure_auth(args) {
      assertNotOAuthUrl(args?.target_url);
      return runEnsureAuth({
        args,
        statusFn: a => handlers.vault_login_status(a),
        signInFn: (a, internal) => handlers.vault_sign_in(a, internal),
        discoverAccountFn: a => handlers.vault_discover_account(a),
        exportProfileFn: async a => {
          const siteKey = a?.site;
          const acctLabel = a?.account;
          const now = snapshot();
          const fresh = siteKey ? findAccount(now.sites?.[siteKey], acctLabel) : null;
          if (fresh?.cookies?.length) {
            const single = now.sites[siteKey].accounts.length === 1;
            const mine = e => e.site === siteKey && (sameLabel(e.account, acctLabel) || ((e.account === null || e.account === undefined) && single));
            const dir = path.join(exportsRoot, `${siteKey}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
            fs.mkdirSync(exportsRoot, { recursive: true, mode: 0o700 });
            const previous = now.exports.filter(mine);
            try {
              await driver.exportProfile({ dir, cookies: fresh.cookies });
            } catch {
              fs.rmSync(dir, { recursive: true, force: true });
              throw new VaultError('BROWSER_UNAVAILABLE');
            }
            store.transact(d => { d.exports = d.exports.filter(e => !previous.some(p => p.dir === e.dir)); d.exports.push({ site: siteKey, account: acctLabel, dir, at: new Date().toISOString() }); });
            for (const e of previous) fs.rmSync(e.dir, { recursive: true, force: true });
            return { ok: true, code: 'OK', site: siteKey, label: acctLabel, state: 'exported', profile_dir: dir, contains: 'cookies for this site and account only; a copy, not a live profile', next_action: 'signed_in_ready' };
          }
          return handlers.vault_export_profile(a);
        },
        captureInlineFn: enabled.has('admin') ? (a => handlers.vault_capture(a)) : null,
        canCaptureInline: enabled.has('admin'),
        readConsentPolicy: () => loadConsentPolicy(home, env),
        hasSessionFor: (siteKey, acctLabel) => {
          if (!siteKey) return false;
          const r = store.read();
          if (!r.readable || !r.data?.sites?.[siteKey]) return false;
          const acc = acctLabel ? findAccount(r.data.sites[siteKey], acctLabel) : r.data.sites[siteKey].accounts?.[0];
          return Boolean(acc && ((Array.isArray(acc.cookies) && acc.cookies.length > 0) || acc.inlineSession));
        },
        VaultErrorCtor: VaultError,
      });
    },

    async vault_fill(args) {
      const parsed = parseSiteOrThrow(str(args, 'site'));
      const field = str(args, 'field');
      if (!['username', 'password', 'totp'].includes(field)) throw new VaultError('ARGUMENT_INVALID');
      const { site, requestedSite, label, rec } = gate(parsed.host, accountArg(args));
      if (args.exact_account === true) {
        if (site !== parsed.host || requestedSite || label !== args.account || rec.pendingLogin)
          throw new VaultError('FILL_ORIGIN_MISMATCH', { site: parsed.host });
        if (field !== 'totp' && rec.login?.origin !== 'https://' + parsed.host)
          throw new VaultError('FILL_ORIGIN_MISMATCH', { site: parsed.host });
      }
      let value;
      if (field === 'totp') { if (!rec.totp) throw new VaultError('NO_STORED_TOTP', { site }); value = totpCode(rec.totp); }
      else { if (!rec.login) throw new VaultError('NO_STORED_LOGIN', { site }); value = rec.login[field]; }
      const key = lkey(site, label);
      return serial(key, async () => {
        let entry = live.get(key);
        if (!entry && typeof driver.attachExistingTab === 'function') {
          const attached = await driver.attachExistingTab({ site: parsed.host, url: rec.url || '' }).catch(() => null);
          if (attached) {
            keepLive(key, site, 'session', attached, 5 * 60 * 1000);
            entry = live.get(key);
          }
        }
        const tryAttachInline = async () => {
          if (typeof driver.attachExistingTab !== 'function') return null;
          const attached = await driver.attachExistingTab({ site: parsed.host, url: rec.url || '' }).catch(() => null);
          if (!attached) return null;
          keepLive(key, site, 'session', attached, 5 * 60 * 1000);
          return live.get(key);
        };
        if (!entry) throw new VaultError('FILL_NO_PAGE', { site });
        let f = await entry.session.facts(rec.marker, rec.markerCheck).catch(() => null);
        if (!f) {
          entry = (await tryAttachInline()) || entry;
          f = await entry.session.facts(rec.marker, rec.markerCheck).catch(() => null);
        }
        if (!f) throw new VaultError('FILL_NO_PAGE', { site });
        let host = ''; try { host = new URL(f.url).hostname; } catch { /* about:blank */ }
        if (!hostMatches(host, site)) {
          const alt = await tryAttachInline();
          if (alt) {
            const altF = await alt.session.facts(rec.marker, rec.markerCheck).catch(() => null);
            let altHost = ''; try { altHost = altF ? new URL(altF.url).hostname : ''; } catch {}
            if (altF && hostMatches(altHost, site)) { entry = alt; f = altF; host = altHost; }
          }
        }
        if (!hostMatches(host, site)) throw new VaultError('FILL_ORIGIN_MISMATCH', { site });
        let outcome = await entry.session.fill(field === 'totp' ? 'otp' : field, value, false);
        if (outcome === 'no-field') {
          const alt = await tryAttachInline();
          if (alt && alt.session !== entry.session) {
            const altF = await alt.session.facts(rec.marker, rec.markerCheck).catch(() => null);
            let altHost = ''; try { altHost = altF ? new URL(altF.url).hostname : ''; } catch {}
            if (altF && hostMatches(altHost, site)) {
              const altOutcome = await alt.session.fill(field === 'totp' ? 'otp' : field, value, false);
              if (altOutcome !== 'no-field') { entry = alt; outcome = altOutcome; }
            }
          }
        }
        if (outcome === 'no-field') throw new VaultError('FILL_NO_FIELD', { site });
        return { ok: true, code: 'OK', site, ...(requestedSite ? { requested_site: requestedSite } : {}), label: label, field, filled: true, submitted: false };
      });
    },

    async vault_export_profile(args) {
      const parsed = parseSiteOrThrow(str(args, 'site'));
      const requestedDisplay = displayArg(args);
      const ssoSiteRaw = str(args, 'sso_site', { optional: true });
      const ssoAccount = str(args, 'sso_account', { optional: true, max: 320 });
      const { site, requestedSite, impliedHostUrl, label, rec, ssoHint, bootstrapFromSso } = gateWithOptionalSso(parsed.host, accountArg(args), ssoSiteRaw, ssoAccount);
      const explicitUrl = str(args, 'url', { optional: true });
      const url = targetUrl(site, rec, explicitUrl || parsed.impliedUrl || impliedHostUrl, { allowSibling: true });
      const aliasField = requestedSite ? { requested_site: requestedSite } : {};
      return serial(lkey(site, label), async () => {
        const r = await signInCore(site, label, url, { ssoHint, fallbackRec: bootstrapFromSso ? rec : null, createIfMissing: bootstrapFromSso, display: requestedDisplay });
        if (r.state === 'other_account') return { ok: false, code: 'ACCOUNT_MISMATCH', site, ...aliasField, label: label, state: 'other_account', next_action: 'verify_account_identity' };
        if (r.state !== 'signed_in') {
          return {
            ok: false,
            code: r.code || 'NEEDS_PERSON',
            site,
            ...aliasField,
            label: label,
            state: r.state === 'passkey_pending' ? 'passkey_pending' : 'needs_person',
            auth_resolution: r.state === 'passkey_pending' ? 'paused_for_hardware_passkey' : 'paused_for_human_challenge',
            ...(r.needs ? { needs: r.needs } : {}),
            window_opened: !!r.window_opened,
            ...(r.window_id ? { window_id: r.window_id } : {}),
            ...(r.display ? { display: r.display } : {}),
            ...(r.page_title ? { page_title: r.page_title } : {}),
            ...(r.prompt_excerpt ? { prompt_excerpt: r.prompt_excerpt } : {}),
            ...(r.recovery_options?.length ? { recovery_options: r.recovery_options } : {}),
            ...(r.passkey_pending ? { passkey_pending: r.passkey_pending } : {}),
            next_action: r.state === 'passkey_pending' ? 'wait_for_passkey_tap_then_retry' : (r.window_opened ? 'wait_for_person_then_retry' : 'needs_owner_capture'),
          };
        }
        const now = snapshot();
        const fresh = findAccount(now.sites[site], label);
        if (!fresh) throw new VaultError('NO_RECORD');
        const single = now.sites[site].accounts.length === 1;
        const mine = e => e.site === site && (sameLabel(e.account, label) || ((e.account === null || e.account === undefined) && single));
        const dir = path.join(exportsRoot, `${site}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
        fs.mkdirSync(exportsRoot, { recursive: true, mode: 0o700 });
        const previous = now.exports.filter(mine);
        try { await driver.exportProfile({ dir, cookies: fresh.cookies }); }
        catch { fs.rmSync(dir, { recursive: true, force: true }); throw new VaultError('BROWSER_UNAVAILABLE'); }
        store.transact(d => { d.exports = d.exports.filter(e => !previous.some(p => p.dir === e.dir)); d.exports.push({ site, account: label, dir, at: new Date().toISOString() }); });
        for (const e of previous) fs.rmSync(e.dir, { recursive: true, force: true });
        return { ok: true, code: 'OK', site, ...aliasField, label: label, state: 'exported', profile_dir: dir, contains: 'cookies for this site and account only; a copy, not a live profile', next_action: 'signed_in_ready' };
      });
    },

    // ---- admin tools -------------------------------------------------------
    async vault_capture(args) {
      const raw = args?.sites;
      if (!Array.isArray(raw) || !raw.length || raw.length > 20) throw new VaultError('ARGUMENT_INVALID');
      let sites; try { sites = [...new Set(raw.map(s => parseSiteOrThrow(s).host))]; } catch { throw new VaultError('ARGUMENT_INVALID'); }
      const single = sites.length === 1;
      if (args.browser !== undefined && !['firefox', 'chromium'].includes(args.browser)) throw new VaultError('ARGUMENT_INVALID');
      if (args.browser === 'chromium') {
        if (!single || !validLabel(args.account) || typeof args.url !== 'string' || args.profile || args.marker || args.totp_file) throw new VaultError('ARGUMENT_INVALID');
        assertNotOAuthUrl(args.url);
        const site = sites[0], origin = exactOrigin(args.url, site), label = args.account;
        const current = inlineBinding(origin);
        if (!current || !await verifyInline(origin, label, current.binding)) return { ok: false, code: 'PROBE_UNKNOWN' };
        const now = new Date().toISOString();
        store.transact(d => {
          const entry = d.sites[site] ||= { site, accounts: [] };
          let acc = findAccount(entry, label);
          if (!acc) { acc = { account: label, ref: newRef(), labelFrom: 'site_identity', source: 'chromium', createdAt: now }; entry.accounts.push(acc); }
          acc.inlineSession = { origin, binding: current.binding };
          acc.sessionVerified = true; acc.siteIdentity = label; acc.capturedAt = now;
        });
        return { ok: true, code: 'OK', results: [{ site, captured: ['session'], accounts: [{ label, captured: ['session'], status: 'verified' }], notes: [] }] };
      }
      const url = str(args, 'url', { optional: true });
      const marker = str(args, 'marker', { optional: true, max: 300 });
      const totpFile = str(args, 'totp_file', { optional: true, max: 4096 });
      const account = accountArg(args);
      if ((url || marker || totpFile) && !single) throw new VaultError('ARGUMENT_INVALID');
      if (url) targetUrl(sites[0], null, url, { allowSibling: true });
      let totp = null;
      if (totpFile) { try { totp = parseTotp(fs.readFileSync(totpFile, 'utf8')); } catch { throw new VaultError('ARGUMENT_INVALID'); } }
      let primaryPassword = '';
      if (env.TEAA_VAULT_FIREFOX_PRIMARY_PASSWORD_FILE) { try { primaryPassword = fs.readFileSync(env.TEAA_VAULT_FIREFOX_PRIMARY_PASSWORD_FILE, 'utf8').replace(/\r?\n$/, ''); } catch { throw new VaultError('PRIMARY_PASSWORD_REQUIRED'); } }
      else if (env.TEVAULT_FIREFOX_PRIMARY_PASSWORD_FILE) { try { primaryPassword = fs.readFileSync(env.TEVAULT_FIREFOX_PRIMARY_PASSWORD_FILE, 'utf8').replace(/\r?\n$/, ''); } catch { throw new VaultError('PRIMARY_PASSWORD_REQUIRED'); } }
      let profileDir;
      try { profileDir = await resolveProfile(str(args, 'profile', { optional: true }), env.HOME, env); } catch { throw new VaultError('PROFILE_NOT_FOUND'); }
      let cap;
      try { cap = await captureSites(profileDir, sites, { primaryPassword, stageRoot: path.join(home, 'stage') }); }
      catch (e) { throw new VaultError(e.code === 'PRIMARY_PASSWORD_REQUIRED' ? 'PRIMARY_PASSWORD_REQUIRED' : 'CAPTURE_FAILED'); }
      const results = [];
      store.transact(d => {
        const now = new Date().toISOString();
        for (const site of sites) {
          const got = cap.result[site];
          const notes = [...got.notes];
          let code = null;
          const entry = d.sites[site] || { site, accounts: [] };
          const touched = new Map(); // account -> { captured:Set, status }
          const create = (label, labelFrom) => { const acc = { account: label, ref: newRef(), labelFrom, sessionVerified: false, source: 'firefox', createdAt: now }; entry.accounts.push(acc); touched.set(acc, { captured: new Set(), status: 'created' }); return acc; };
          const touch = (acc, kind) => { if (!touched.has(acc)) touched.set(acc, { captured: new Set(), status: 'updated' }); touched.get(acc).captured.add(kind); };

          // 1. Saved logins: one account per username. Several logins for the
          //    same username (other origins): the most recently changed one.
          const byUser = new Map(); let unnamed = null; let sameUser = false;
          for (const l of got.logins) {
            if (!l.username) { if (!unnamed || (l.timePasswordChanged || 0) > (unnamed.timePasswordChanged || 0)) unnamed = l; continue; }
            if (!validLabel(l.username)) { notes.push('a saved login whose username cannot be used as an account label was not stored'); continue; }
            const k = labelKey(l.username); const cur = byUser.get(k);
            if (cur) sameUser = true;
            if (!cur || (l.timePasswordChanged || 0) > (cur.timePasswordChanged || 0)) byUser.set(k, l);
          }
          if (byUser.size > 1) notes.push('several saved logins were found; each username was stored as its own account');
          if (sameUser) notes.push('several saved logins share a username; the most recently changed one was stored for it');
          for (const l of byUser.values()) {
            const acc = entry.accounts.find(a => sameLabel(a.account, l.username) || sameLabel(a.login?.username, l.username)) || create(l.username, 'saved_login');
            if (directlySetIsNewer(acc, l)) { notes.push(DIRECT_NOTE); continue; }
            acc.login = { origin: l.origin, username: l.username, password: l.password };
            touch(acc, 'login');
          }
          if (unnamed) {
            const label = account || PLACEHOLDER;
            const existing = findAccount(entry, label);
            if (existing?.login?.username) notes.push('a saved login without a username was not stored: the account it would belong to already has a login with a username');
            else {
              const acc = existing || create(label, account ? 'admin' : 'none');
              if (directlySetIsNewer(acc, unnamed)) notes.push(DIRECT_NOTE);
              else {
                acc.login = { origin: unnamed.origin, username: '', password: unnamed.password };
                touch(acc, 'login');
              }
            }
          }

          // 2. The signed-in session, under the account it is signed in as.
          if (got.cookies.length) {
            const id = detectIdentity(site, got.cookies);
            if (id.known && !id.signedIn) notes.push('the session in this profile is signed out, so it was not stored');
            else if (id.known) {
              const named = account ? findAccount(entry, account) : null;
              if (account && !sameLabel(account, id.account) && !(named && sameLabel(named.siteIdentity, id.account))) {
                code = 'ACCOUNT_MISMATCH';
                notes.push('the site reports that this session is signed in as a different account than the one named, so the session was not stored');
              } else {
                const isId = a => answersTo(a, id.account) || sameLabel(identityOf(site, a), id.account);
                const target = (named && isId(named) ? named : entry.accounts.find(isId)) || create(id.account, 'site_identity');
                target.cookies = got.cookies; target.siteIdentity = id.account; target.sessionVerified = true;
                touch(target, 'session');
              }
            } else if (account) {
              const target = findAccount(entry, account) || create(account, 'admin');
              target.cookies = got.cookies; target.sessionVerified = false;
              touch(target, 'session');
            } else {
              code = 'ACCOUNT_REQUIRED';
              notes.push('this site does not report which account is signed in, so the session was not stored; capture again and name the account');
            }
          }

          // 3. One-time-code secret: the named account, or the site's only one.
          if (totp) {
            const target = account ? (findAccount(entry, account) || create(account, 'admin')) : entry.accounts.length === 1 ? entry.accounts[0] : null;
            if (!target) { code ||= 'ACCOUNT_REQUIRED'; notes.push('the one-time-code secret was not stored: this site holds several accounts, so name the account'); }
            else { target.totp = totp; touch(target, 'totp'); }
          }

          const stored = [...touched.entries()].filter(([, t]) => t.captured.size);
          if (!stored.length) {
            if (!code && !got.cookies.length && !got.logins.length) notes.push('nothing was found to store for this site');
            results.push({ site, captured: [], accounts: [], notes, ...(code ? { code } : {}) });
            continue;
          }
          entry.accounts = entry.accounts.filter(a => !touched.has(a) || touched.get(a).captured.size || touched.get(a).status !== 'created');
          if (url) entry.checkUrl = url;
          if (marker) entry.marker = marker;
          for (const [acc] of stored) acc.capturedAt = now;
          d.sites[site] = entry;
          const all = new Set(stored.flatMap(([, t]) => [...t.captured]));
          results.push({ site, captured: ordered(all), accounts: stored.map(([acc, t]) => ({ label: acc.account, captured: ordered(t.captured), status: t.status })), notes, ...(code ? { code } : {}) });
        }
      });
      return { ok: true, code: 'OK', results };
    },

    async vault_grant(args) {
      const site = parseSiteOrThrow(str(args, 'site')).host;
      const r = policy.grant(site, { until: str(args, 'until', { optional: true }), principal: str(args, 'principal', { optional: true }) });
      if (!r.ok) return { ok: false, code: r.code, site, next_action: ERROR_NEXT_ACTION[r.code] || 'check_vault_policy' };
      return { ok: true, code: 'OK', site, ...(args.principal ? { principal: args.principal } : {}), ...(args.until ? { until: args.until } : {}), next_action: 'ready_to_sign_in' };
    },

    async vault_revoke(args) {
      const raw = str(args, 'site');
      const site = raw === '*' ? '*' : parseSiteOrThrow(raw).host;
      const r = policy.revoke(site);
      if (!r.ok) return { ok: false, code: r.code === 'POLICY_UNREADABLE' ? 'POLICY_UNREADABLE' : r.code, site, next_action: 'check_vault_policy' };
      const closed = await closeSite(site);
      let deleted = 0;
      const rs = store.read();
      if (rs.readable) {
        const gone = rs.data.exports.filter(e => site === '*' || e.site === site);
        for (const e of gone) { fs.rmSync(e.dir, { recursive: true, force: true }); deleted++; }
        if (gone.length) store.transact(d => { d.exports = d.exports.filter(e => !gone.some(g => g.dir === e.dir)); });
      }
      return { ok: true, code: 'OK', site, scope: 'out_of_scope', sessions_closed: closed, exports_deleted: deleted };
    },

    async vault_remove(args) {
      const site = parseSiteOrThrow(str(args, 'site')).host;
      const reason = str(args, 'reason');
      if (!REMOVAL_REASONS.includes(reason)) throw new VaultError('REMOVAL_REASON_INVALID');
      const account = accountArg(args);
      let removed = false; let gone = []; let label = null; let refusal = null; let last = false;
      store.transact(d => {
        const entry = d.sites[site];
        if (entry?.accounts?.length) {
          let acc;
          try { acc = pick(site, entry, account); } catch (e) { refusal = e; return { save: false }; }
          label = acc.account;
          entry.accounts = entry.accounts.filter(a => a !== acc);
          last = !entry.accounts.length;
          if (last) delete d.sites[site];
          removed = true;
        } else {
          if (account !== null) { refusal = new VaultError('NO_RECORD'); return { save: false }; }
          if (entry) delete d.sites[site];
          last = true;
        }
        gone = d.exports.filter(e => e.site === site && (last || sameLabel(e.account, label)));
        d.exports = d.exports.filter(e => !gone.includes(e));
        return removed || gone.length || entry ? undefined : { save: false };
      });
      if (refusal) throw refusal;
      if (last) await closeSite(site); else await closeLive(lkey(site, label));
      for (const e of gone) fs.rmSync(e.dir, { recursive: true, force: true });
      return { ok: true, code: removed ? 'OK' : 'NO_RECORD', site, ...(label ? { label: label } : {}), removed };
    },

    // Internal-only typed login save (never exposed in TOOLS / MCP). Used by the
    // trusted /v1/magic-vault UI endpoint so users can add logins without needing
    // a Firefox profile. Passes through the exact same scope, audit & leak-guard door.
    async vault_save_card(args) {
      if (!args || Object.keys(args).some(k => !['site', 'card'].includes(k)) || !validateCard(args.card)) throw new VaultError('ARGUMENT_INVALID');
      const site = args.site === undefined || args.site === '*' ? '*' : parseSiteOrThrow(str(args, 'site')).host;
      if (Object.values(args.card).some(s => typeof s === 'string' && s.length >= 3 && (site === '*' ? '' : site).includes(s))) throw new VaultError('ARGUMENT_INVALID');
      if (site !== '*') { const verdict = policy.check(site); if (!verdict.allowed) throw new VaultError(verdict.code); }
      else { const loaded = policy.load(); if (!loaded.own.readable || (loaded.lead && !loaded.lead.readable)) throw new VaultError('SCOPE_POLICY_UNREADABLE'); }
      let ref; const protectedValues = [...cardSecrets(snapshot()), ...Object.values(args.card)].filter(s => typeof s === 'string' && s.length >= 3);
      do { ref = newCardRef(); } while (protectedValues.some(s => ref.includes(s)));
      store.transact(d => { d.cards ||= {}; d.cards[ref] = { ref, site, card: Object.fromEntries(CARD_FIELDS.filter(k => typeof args.card[k] === 'string').map(k => [k, args.card[k]])) }; });
      return { ok: true, code: 'OK', site, ref, saved: true, submitted: false };
    },
    async vault_remove_card(args) {
      if (!args || Object.keys(args).some(k => !['site', 'ref', 'reason'].includes(k)) || !validCardRef(args.ref) || !REMOVAL_REASONS.includes(args.reason)) throw new VaultError('ARGUMENT_INVALID');
      const site = args.site === undefined || args.site === '*' ? '*' : parseSiteOrThrow(str(args, 'site')).host;
      if (site !== '*') { const verdict = policy.check(site); if (!verdict.allowed) throw new VaultError(verdict.code); }
      let removed = false;
      store.transact(d => { if (d.cards?.[args.ref]?.site !== site) return { save: false }; delete d.cards[args.ref]; removed = true; });
      return { ok: true, code: removed ? 'OK' : 'NO_RECORD', site, ref: args.ref, removed };
    },
    async vault_fill_card(args) {
      if (!args || Object.keys(args).some(k => !['site', 'account', 'ref', 'field'].includes(k)) || !validCardRef(args.ref) || !CARD_FIELDS.includes(args.field)) throw new VaultError('ARGUMENT_INVALID');
      const parsed = parseSiteOrThrow(str(args, 'site'));
      const verdict = policy.check(parsed.host);
      if (!verdict.allowed) throw new VaultError(verdict.code);
      const { site, label } = gate(parsed.host, accountArg(args));
      // Serialize with login operations; read the card again inside the chain so removal wins.
      return serial(lkey(site, label), async () => {
        const stored = snapshot().cards?.[args.ref];
        if (!stored || (stored.site !== '*' && stored.site !== parsed.host)) throw new VaultError('NO_RECORD');
        let entry = live.get(lkey(site, label));
        if (!entry && typeof driver.attachExistingTab === 'function') {
          const attached = await driver.attachExistingTab({ site: parsed.host, url: `https://${parsed.host}/` }).catch(() => null);
          if (attached) {
            keepLive(lkey(site, label), site, 'session', attached, 5 * 60 * 1000);
            entry = live.get(lkey(site, label));
          }
        }
        if (!entry) throw new VaultError('FILL_NO_PAGE');
        const facts = await entry.session.facts().catch(() => null);
        let url; try { url = new URL(facts?.url); } catch { throw new VaultError('FILL_NO_PAGE'); }
        if (url.protocol !== 'https:' || url.hostname !== parsed.host || url.username || url.password) throw new VaultError('FILL_ORIGIN_MISMATCH');
        const verdictNow = policy.check(parsed.host);
        if (!verdictNow.allowed) throw new VaultError(verdictNow.code);
        // Browser script re-checks the exact origin at the moment of injection.
        if (typeof entry.session.fillCard !== 'function') throw new VaultError('BROWSER_UNAVAILABLE');
        const freshCard = snapshot().cards?.[args.ref];
        if (!freshCard || freshCard.site !== stored.site) throw new VaultError('NO_RECORD');
        if (typeof freshCard.card[args.field] !== 'string') throw new VaultError('FILL_NO_FIELD');
        const outcome = await entry.session.fillCard(args.field, freshCard.card[args.field], url.origin);
        if (outcome !== 'ok') throw new VaultError(outcome === 'origin-mismatch' ? 'FILL_ORIGIN_MISMATCH' : 'FILL_NO_FIELD');
        return { ok: true, code: 'OK', site: parsed.host, ref: args.ref, field: args.field, filled: true, submitted: false };
      });
    },
    async vault_save_login(args) {
      const site = parseSiteOrThrow(str(args, 'site')).host;
      const username = str(args, 'username', { max: 1024 });
      const password = str(args, 'password', { max: 1024 });
      if (/[\x00-\x1f\x7f]/.test(username) || /[\x00-\x1f\x7f]/.test(password) || !username.trim()) {
        throw new VaultError('ARGUMENT_INVALID');
      }
      const verdict = policy.check(site);
      if (!verdict.allowed) throw new VaultError(verdict.code);
      const explicitAccount = accountArg(args);
      const trimmedUser = username.trim();
      const label = explicitAccount || (validLabel(trimmedUser) ? trimmedUser : PLACEHOLDER);
      const replace = args?.replace === true;
      // An empty schema-1 store (e.g. a freshly upgraded customer VM) migrates cleanly before first save.
      const pre = store.read();
      if (!pre.readable) throw new VaultError(pre.code in DETAIL ? pre.code : 'STORE_UNREADABLE');
      if (pre.format === 1 && Object.keys(pre.data.sites || {}).length === 0) {
        store.migrate();
      }
      let refusal = null;
      let savedLabel = label;
      store.transact(d => {
        const now = new Date().toISOString();
        const entry = d.sites[site] || { site, accounts: [] };
        let acc = entry.accounts.find(a => sameLabel(a.account, label) || sameLabel(a.login?.username, trimmedUser)) || null;
        if (args.exact_account === true) {
          const candidates = entry.accounts.filter(a => sameLabel(a.account, label) || sameLabel(a.login?.username, trimmedUser));
          const sameUserPromotion = Boolean(replace && acc && acc.login && sameLabel(acc.login.username, trimmedUser) && !acc.pendingLogin);
          if (!explicitAccount || trimmedUser !== label || candidates.length > 1 ||
              (acc && (acc.pendingLogin || (!sameUserPromotion && (acc.account !== label || (acc.login && acc.login.username !== trimmedUser)))))) {
            refusal = new VaultError('ARGUMENT_INVALID');
            return { save: false };
          }
        }
        if (acc?.login && !replace) {
          refusal = new VaultError('LOGIN_ALREADY_SAVED', { site, label: acc.account });
          return { save: false };
        }
        if (!acc) {
          acc = {
            account: label,
            ref: newRef(),
            labelFrom: explicitAccount ? 'admin' : (validLabel(trimmedUser) ? 'saved_login' : 'none'),
            sessionVerified: false,
            source: 'manual',
            createdAt: now,
          };
          entry.accounts.push(acc);
        } else if (replace && validLabel(label) && !sameLabel(acc.account, label)
            && !entry.accounts.some(other => other !== acc && sameLabel(other.account, label))) {
          acc.account = label;
          acc.labelFrom = explicitAccount ? 'admin' : 'saved_login';
        }
        if (acc.pendingLogin) delete acc.pendingLogin;
        acc.login = { origin: `https://${site}`, username, password, setDirectlyAt: now };
        acc.capturedAt = now;
        d.sites[site] = entry;
        savedLabel = acc.account;
      });
      if (refusal) throw refusal;
      if (args.exact_account === true) {
        const readback = store.read();
        const account = readback.readable && readback.data.sites[site]?.accounts.find(a => a.account === label);
        if (account?.login?.username !== username || account.login.password !== password)
          throw new VaultError('PROVISION_READBACK_FAILED');
      }
      return { ok: true, code: 'OK', site, label: savedLabel, saved: true,
        ...(args.exact_account === true ? { readback: true } : {}) };
    },

    async vault_spend_policy(args) {
      const action = args?.action === 'set' ? 'set' : 'get';
      if (action === 'set') {
        if (!enabled.has('admin')) return { ok: false, code: 'GROUP_DISABLED' };
        saveSpendPolicy(home, args, env);
      }
      const overview = listSpendOverview(home, env);
      return { ok: true, code: 'OK', action, ...overview };
    },

    async vault_spend_authorize(args) {
      const res = await authorizeSpendOrOAuth(home, {
        kind: 'spend',
        origin: args?.origin,
        amountCents: args?.amount_cents ?? 0,
        currency: args?.currency || 'usd',
        scopes: args?.scopes || [],
        cardRef: args?.card_ref || null,
        approvalId: args?.approval_id || null,
        purpose: args?.purpose || '',
      }, env, { fetchImpl });
      let hostSite = null;
      try { hostSite = new URL(res.origin || args?.origin || '').hostname; } catch {}
      return {
        ok: res.allowed || res.state === 'approval_pending',
        code: res.allowed ? 'OK' : res.code,
        state: res.state,
        ...(res.via ? { via: res.via } : {}),
        ...(hostSite ? { site: hostSite } : {}),
        ...(res.origin ? { origin: res.origin } : {}),
        ...(res.grantId ? { grant_id: res.grantId } : {}),
        ...(res.approvalId ? { approval_id: res.approvalId } : {}),
        ...(res.approval ? { approval_id: res.approval.approvalId, expires_at: res.approval.expiresAt } : {}),
        ...(res.cardRef ? { card_ref: res.cardRef } : {}),
        amount_cents: Number(args?.amount_cents ?? 0),
        scopes: res.scopes || [],
        next_action: res.allowed ? 'proceed_with_grant' : (res.state === 'approval_pending' ? 'wait_for_owner_approval' : 'fix_arguments'),
      };
    },

    async vault_oauth_connect(args) {
      return await runOpaqueOAuthConnect({
        home,
        store,
        args,
        env,
        fetchImpl,
        authorizeCodeProvider,
        openAuthorizeUrl,
      });
    },

    async vault_mcp_call(args) {
      return await runOpaqueMcpCall({
        store,
        args,
        env,
        fetchImpl,
      });
    },

    async vault_approval_resolve(args) {
      const res = resolveApproval(home, {
        approvalId: args?.approval_id,
        decision: args?.decision,
        allowMaxPerTxnCents: args?.allow_max_per_txn_cents,
        allowMonthlyCapCents: args?.allow_monthly_cap_cents,
      }, env);
      return { ok: true, code: 'OK', decision: res.decision || args?.decision, ...(res.alreadyResolved ? { alreadyResolved: true } : {}), approval: res.approval };
    },

    async vault_x402_wallet(args) {
      const action = args?.action || 'list';
      if (action === 'list') {
        const snap = store.read();
        if (!snap.readable) return { ok: false, code: 'STORE_UNREADABLE' };
        return { ok: true, code: 'OK', action: 'list', wallets: walletMetadata(snap.data?.x402Wallets), secret_exposed: false };
      }
      if (action === 'save') {
        if (!validateEvmAddress(args?.address) || !validatePrivateKeyHex(args?.private_key_hex)) {
          return { ok: false, code: 'ARGUMENT_INVALID' };
        }
        const ref = validWalletRef(args?.ref) ? args.ref : newWalletRef();
        const address = args.address.trim();
        const network = typeof args.network === 'string' && args.network.trim() ? args.network.trim().slice(0, 40) : 'eip155:8453';
        const label = typeof args.label === 'string' && args.label.trim() ? args.label.trim().slice(0, 80) : 'default';
        store.transact((doc) => {
          doc.x402Wallets ??= {};
          doc.x402Wallets[ref] = {
            ref,
            address,
            privateKeyHex: args.private_key_hex.trim().replace(/^0x/i, ''),
            network,
            assetName: 'USDC',
            label,
            createdAt: new Date().toISOString(),
          };
        });
        return { ok: true, code: 'OK', action: 'save', ref, address, network, asset: 'USDC', label, saved: true, secret_exposed: false };
      }
      if (action === 'remove') {
        if (!validWalletRef(args?.ref)) return { ok: false, code: 'ARGUMENT_INVALID' };
        let removed = false;
        store.transact((doc) => {
          if (doc.x402Wallets?.[args.ref]) {
            delete doc.x402Wallets[args.ref];
            removed = true;
          } else return { save: false };
        });
        return { ok: true, code: 'OK', action: 'remove', ref: args.ref, removed, secret_exposed: false };
      }
      return { ok: false, code: 'ARGUMENT_INVALID' };
    },

    async vault_x402_pay(args) {
      return await runOpaqueX402Pay({
        home,
        store,
        args,
        env,
        fetchImpl,
        x402Signer,
      });
    },

    async vault_pay_checkout(args) {
      return await runOpaquePayCheckout({
        home,
        store,
        args,
        env,
        fetchImpl,
        checkoutExecutor,
      });
    },
  };

  // ---- the one door ----------------------------------------------------------
  // Secrets, account labels and account references from the store as it is now.
  let secretsCache = null;
  const secretsNow = () => {
    const out = { secrets: new Set(), hardSecrets: new Set(), nonCardHardSecrets: new Set(), labels: new Set(), sites: new Set(), refs: new Map(), token: null };
    try {
      const r = store.read();
      if (!r.readable) return out;
      if (r.token && secretsCache && secretsCache.token === r.token) {
        return {
          secrets: new Set(secretsCache.secrets),
          hardSecrets: new Set(secretsCache.hardSecrets),
          nonCardHardSecrets: new Set(secretsCache.nonCardHardSecrets),
          labels: new Set(secretsCache.labels),
          sites: new Set(secretsCache.sites),
          refs: new Map(secretsCache.refs),
          token: r.token,
        };
      }
      out.secrets = Store.secretValues(r.data);
      out.hardSecrets = Store.hardSecretValues(r.data);
      out.nonCardHardSecrets = Store.nonCardHardSecretValues(r.data);
      for (const sc of Object.values(r.data?.serviceCredentials || {})) {
        for (const v of [sc?.key, sc?.refreshToken, sc?.clientSecret]) {
          if (typeof v === 'string' && v.length >= MIN_MATCH) {
            out.secrets.add(v);
            out.hardSecrets.add(v);
            out.nonCardHardSecrets.add(v);
          }
        }
      }
      for (const po of Object.values(r.data?.pendingOAuth || {})) {
        for (const v of [po?.codeVerifier, po?.clientSecret]) {
          if (typeof v === 'string' && v.length >= MIN_MATCH) {
            out.secrets.add(v);
            out.hardSecrets.add(v);
            out.nonCardHardSecrets.add(v);
          }
        }
      }
      for (const ws of walletSecrets(r.data)) {
        out.secrets.add(ws);
        out.hardSecrets.add(ws);
        out.nonCardHardSecrets.add(ws);
      }
      out.labels = Store.accountLabels(r.data);
      out.sites = Store.storedSites(r.data);
      for (const [site, entry] of Object.entries(r.data.sites)) for (const a of entry.accounts || []) if (a.ref) out.refs.set(lkey(site, a.account), a.ref);
      out.token = r.token || null;
      if (out.token) {
        secretsCache = {
          token: out.token,
          secrets: new Set(out.secrets),
          hardSecrets: new Set(out.hardSecrets),
          nonCardHardSecrets: new Set(out.nonCardHardSecrets),
          labels: new Set(out.labels),
          sites: new Set(out.sites),
          refs: new Map(out.refs),
        };
      }
    } catch { /* unknown: nothing added */ }
    return out;
  };
  const refFor = (seen, site, label) => {
    if (typeof site !== 'string' || typeof label !== 'string') return undefined;
    let s; try { s = normalizeSite(site); } catch { return undefined; }
    const ref = seen.refs.get(lkey(s, label));
    return typeof ref === 'string' && /^[0-9a-f]{12}$/.test(ref) ? ref : undefined;
  };

  const safeAuditSiteOne = raw => {
    if (raw === '*') return '*';
    const parsed = parseSiteInput(raw);
    if (!parsed.ok) return 'invalid-site';
    return parsed.host.slice(0, 120);
  };
  const scrubAuditSite = (siteVal, secretsSet) => {
    if (typeof siteVal !== 'string' || !siteVal) return siteVal;
    const lower = siteVal.toLowerCase();
    for (const s of secretsSet) {
      if (typeof s !== 'string' || s.length < 3) continue;
      const sLower = s.toLowerCase();
      if (lower.includes(sLower) || lower.includes(encodeURIComponent(s).toLowerCase())) {
        return 'redacted-site';
      }
    }
    return siteVal;
  };
  const safeChoicesFor = siteKey => {
    try {
      const r = store.read();
      if (!r.readable || !r.data?.sites?.[siteKey]?.accounts?.length) return null;
      return choicesOf(r.data.sites[siteKey]);
    } catch { return null; }
  };

  async function execute(tool, args = {}) {
    const name = tool.name;
    const restricted = browserCredentialsBlocked(env);
    if (restricted && !vaultStorageOnly(name)) return BROWSER_CREDENTIALS_DISABLED;
    if (restricted && name === 'vault_login_status') args = { ...args, probe: false };
    const callId = crypto.randomBytes(4).toString('hex');
    const base = { tool: name, group: tool.group, principal: policy.principal, call: callId };
    // Secrets from before the call and after it. Load before constructing
    // audit siteField so secrets embedded in args.site never enter audit.log.
    const seen = secretsNow();
    const cardValuesBefore = cardSecrets(store.read().data);
    if (name === 'vault_save_card') {
      for (const k of CARD_FIELDS) if (typeof args?.card?.[k] === 'string') { seen.secrets.add(args.card[k]); seen.hardSecrets.add(args.card[k]); }
    }
    if (name === 'vault_x402_wallet' && typeof args?.private_key_hex === 'string' && args.private_key_hex.length >= MIN_MATCH) {
      const rawK = args.private_key_hex.trim();
      seen.secrets.add(rawK); seen.hardSecrets.add(rawK); seen.nonCardHardSecrets.add(rawK);
      const cleanK = rawK.replace(/^0x/i, '');
      if (cleanK.length >= MIN_MATCH) { seen.secrets.add(cleanK); seen.hardSecrets.add(cleanK); seen.nonCardHardSecrets.add(cleanK); }
    }
    if (name === 'vault_save_login') {
      if (typeof args?.password === 'string' && args.password) { seen.secrets.add(args.password); seen.hardSecrets.add(args.password); }
      if (typeof args?.username === 'string' && args.username) seen.secrets.add(args.username);
    }
    if (args?.ephemeral_login && typeof args.ephemeral_login === 'object') {
      const ep = args.ephemeral_login;
      if (typeof ep.password === 'string' && ep.password) { seen.secrets.add(ep.password); seen.hardSecrets.add(ep.password); }
      if (typeof ep.username === 'string' && ep.username) {
        seen.secrets.add(ep.username);
        const trimU = ep.username.trim();
        if (validLabel(trimU)) seen.labels.add(trimU);
      }
    }
    if (typeof args?.account === 'string' && validLabel(args.account)) {
      const lowAcct = args.account.toLowerCase();
      const hasHard = [...seen.hardSecrets].some(s => typeof s === 'string' && s.length >= MIN_MATCH
        && (lowAcct.includes(s.toLowerCase()) || lowAcct.includes(encodeURIComponent(s).toLowerCase())));
      if (!hasHard) seen.labels.add(args.account);
    }
    let rawSite;
    let rawSiteItems = null;
    try {
      if (typeof args?.site === 'string') rawSite = safeAuditSiteOne(args.site);
      else if (Array.isArray(args?.sites)) rawSiteItems = args.sites.map(safeAuditSiteOne);
    } catch { /* no site */ }
    const formatScrubbedSites = secretsSet => {
      if (rawSiteItems) return scrubAuditSite(rawSiteItems.map(s => scrubAuditSite(s, secretsSet)).join(',').slice(0, 190), secretsSet);
      return scrubAuditSite(rawSite, secretsSet);
    };
    const intentSite = formatScrubbedSites(seen.secrets);
    const intentSiteField = intentSite === undefined ? {} : { site: intentSite };
    const askedRef = refFor(seen, args?.site, args?.account);
    try { audit.append({ ...base, ...intentSiteField, ...(askedRef ? { account: askedRef } : {}), phase: 'intent' }); }
    catch { return guardOutput(name, { ok: false, code: 'AUDIT_UNAVAILABLE', detail: detailFor('AUDIT_UNAVAILABLE') }, seen.secrets); }
    let result;
    if (!enabled.has(tool.group)) result = { ok: false, code: 'GROUP_DISABLED' };
    else {
      const prevAuditBase = activeAuditBase;
      activeAuditBase = base;
      try { result = await handlers[name](args && typeof args === 'object' ? args : {}); }
      catch (e) {
        const code = e instanceof VaultError ? e.code : (typeof e?.code === 'string' && e.code in DETAIL ? e.code : 'VAULT_ERROR');
        result = { ok: false, code };
        if (e instanceof VaultError && e.extra.site) result.site = e.extra.site;
        if (e instanceof VaultError && typeof e.extra.label === 'string' && e.extra.label) result.label = e.extra.label;
        if (e instanceof VaultError && Array.isArray(e.extra.labels)) {
          result.labels = e.extra.labels;
          const ch = result.site ? safeChoicesFor(result.site) : null;
          if (ch?.length) result.choices = ch;
        }
        if (e instanceof VaultError && Array.isArray(e.extra.candidateSites) && e.extra.candidateSites.length) {
          result.candidate_sites = e.extra.candidateSites;
          result.next_action = 'ambiguous_site_specify_exact';
        }
      } finally {
        activeAuditBase = prevAuditBase;
      }
    }
    if (result.ok === false && !result.next_action && name !== 'vault_list') {
      const hint = ERROR_NEXT_ACTION[result.code];
      if (hint) result.next_action = hint;
    }
    if (result.ok === false && !result.next_call) {
      const nc = buildRecoveryCall(name, args, result, s => (safeChoicesFor(s)?.length || 0) > 1);
      if (nc) result.next_call = nc;
    }
    const after = secretsNow();
    for (const s of after.secrets) seen.secrets.add(s);
    for (const hs of after.hardSecrets) seen.hardSecrets.add(hs);
    for (const nhs of after.nonCardHardSecrets) seen.nonCardHardSecrets.add(nhs);
    for (const l of after.labels) seen.labels.add(l);
    for (const s of after.sites) seen.sites.add(s);
    for (const [k, v] of after.refs) if (!seen.refs.has(k)) seen.refs.set(k, v);
    if (!result.detail && (result.ok === false || result.code in DETAIL)) { const d = detailFor(result.code); if (d) result.detail = d; }
    const guardCtx = { allowedAccounts: seen.labels, allowedSites: seen.sites, hardSecrets: seen.hardSecrets, nonCardHardSecrets: seen.nonCardHardSecrets, fixedTexts: FIXED_TEXTS };
    const sensitive = [...cardValuesBefore, ...cardSecrets(store.read().data), ...(name === 'vault_save_card' ? CARD_FIELDS.map(k => args?.card?.[k]) : [])].filter(s => typeof s === 'string' && s.length >= 3);
    let safe = guardOutput(name, result, seen.secrets, guardCtx);
    if (findCardLeak(safe, sensitive)) safe = { ok: false, code: 'VAULT_OUTPUT_WITHHELD' };
    const usedRef = refFor(seen, safe.site, safe.label);
    const outcomeSite = formatScrubbedSites(seen.secrets);
    const outcomeSiteField = outcomeSite === undefined ? {} : { site: outcomeSite };
    try { audit.append({ ...base, ...outcomeSiteField, ...(usedRef ? { account: usedRef } : {}), phase: 'outcome', ok: safe.ok === true, code: String(safe.code).slice(0, 60) }); } catch { /* the intent line is already on file */ }
    return safe;
  }

  async function call(name, args = {}) {
    if (browserCredentialsBlocked(env) && !vaultStorageOnly(name)) return BROWSER_CREDENTIALS_DISABLED;
    const tool = TOOLS.find(t => t.name === name);
    if (!tool) return null; // protocol layer answers "unknown tool"
    return execute(tool, args);
  }

  const visibleTools = () => TOOLS.filter(t => enabled.has(t.group) && (!browserCredentialsBlocked(env) || vaultStorageOnly(t.name))).map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));

  // Persist the proven working sign-in method per login (D352 Step 2). Creates a passwordless
  // account record when a no-login site succeeds via passkey/session probe so future sign-ins
  // immediately prefer that established method. Zero secret values.
  function recordAuthMethod({ site: rawSite, account: rawAccount, method: rawMethod, preferred = false } = {}) {
    const method = normalizeAuthMethod(rawMethod);
    if (!method || !validLabel(rawAccount)) return { ok: false, code: 'ARGUMENT_INVALID' };
    let site;
    try { site = parseSiteOrThrow(rawSite).host; } catch { return { ok: false, code: 'SITE_INVALID' }; }
    const label = rawAccount.trim();
    let out = { ok: false, code: 'STORE_UNREADABLE' };
    store.transact(d => {
      const now = new Date().toISOString();
      let entry = d.sites[site];
      let acc = entry ? findAccount(entry, label) : null;
      let created = false;
      if (!acc) {
        entry = entry || { site, accounts: [] };
        acc = {
          account: label,
          ref: newRef(),
          labelFrom: 'site_identity',
          sessionVerified: true,
          source: method === 'passkey' ? 'passkey_probe' : 'sign_in_probe',
          createdAt: now,
        };
        entry.accounts.push(acc);
        d.sites[site] = entry;
        created = true;
      }
      acc.lastSuccessfulMethod = method;
      acc.lastSuccessfulMethodAt = now;
      if (preferred) {
        acc.preferredMethod = method;
        acc.preferredMethodPinned = true;
      } else if (!acc.preferredMethodPinned) {
        acc.preferredMethod = method;
      }
      acc.refreshedAt = now;
      out = { ok: true, code: 'OK', site, account: acc.account, preferredMethod: acc.preferredMethod, lastSuccessfulMethod: acc.lastSuccessfulMethod, created };
      return undefined;
    });
    return out;
  }

  async function closeAll() { for (const k of [...live.keys()]) await closeLive(k); }

  return {
    call,
    saveCard: args => execute({ name: 'vault_save_card', group: 'admin' }, args),
    removeCard: args => execute({ name: 'vault_remove_card', group: 'admin' }, args),
    saveLogin: args => execute({ name: 'vault_save_login', group: 'admin' }, args),
    recordAuthMethod,
    tools: visibleTools,
    closeAll,
    audit,
    policy,
    store,
    home,
    driverName: driver.name || 'custom',
  };
}
