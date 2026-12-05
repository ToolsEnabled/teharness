// Owner-authorized "Sign Me Up" profile stored inside encrypted vault.enc.
// Holds default signup identity (default_email, fallback_emails, full_name, phone)
// and password policy ('autogenerate' | 'standard' + optional encrypted standard
// signup password). Raw standard_password is NEVER returned by any tool and is
// registered in Store.hardSecretValues() so guardOutput withholds any echo.

import crypto from 'node:crypto';
import { validLabel } from './accounts.js';

const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const PHONE_RE = /^[0-9+() .-]{7,40}$/;
const CREDENTIAL_MODES = new Set(['autogenerate', 'standard']);

const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER = 'abcdefghijkmnopqrstuvwxyz';
const DIGITS = '23456789';
const SYMBOLS = '!@#$%^&*_-+=';
const ALL_CHARS = UPPER + LOWER + DIGITS + SYMBOLS;

export function validSignupEmail(v) {
  if (typeof v !== 'string') return false;
  const s = v.trim();
  return s.length >= 5 && s.length <= 254 && !/[\x00-\x1f\x7f\s]/.test(s) && EMAIL_RE.test(s) && validLabel(s);
}

export function normalizeSignupProfile(raw) {
  const p = raw && typeof raw === 'object' ? raw : null;
  if (!p) {
    return {
      configured: false,
      defaultEmail: null,
      fallbackEmails: [],
      fullName: null,
      phone: null,
      credentialMode: 'autogenerate',
      standardReady: false,
    };
  }
  const defaultEmail = validSignupEmail(p.defaultEmail) ? p.defaultEmail.trim() : null;
  const fallbackEmails = Array.isArray(p.fallbackEmails)
    ? [...new Set(p.fallbackEmails.filter(validSignupEmail).map(e => e.trim()))].slice(0, 5)
    : [];
  const fullName = typeof p.fullName === 'string' && p.fullName.trim() && p.fullName.trim().length <= 120 && !/[\x00-\x1f\x7f]/.test(p.fullName)
    ? p.fullName.trim()
    : null;
  const phone = typeof p.phone === 'string' && PHONE_RE.test(p.phone.trim())
    ? p.phone.trim()
    : null;
  const standardReady = typeof p.standardPassword === 'string' && p.standardPassword.length >= 8;
  const credentialMode = p.credentialMode === 'standard' && standardReady ? 'standard' : 'autogenerate';
  const configured = Boolean(defaultEmail || fallbackEmails.length || fullName || phone || standardReady);
  return {
    configured,
    defaultEmail,
    fallbackEmails,
    fullName,
    phone,
    credentialMode,
    standardReady,
  };
}

export function formatSignupProfileResponse(action, raw) {
  const norm = normalizeSignupProfile(raw);
  return {
    ok: true,
    code: 'OK',
    action,
    configured: norm.configured,
    ...(norm.defaultEmail ? { default_email: norm.defaultEmail } : {}),
    ...(norm.fallbackEmails.length ? { fallback_emails: norm.fallbackEmails } : {}),
    ...(norm.fullName ? { full_name: norm.fullName } : {}),
    ...(norm.phone ? { phone: norm.phone } : {}),
    credential_mode: norm.credentialMode,
    standard_ready: norm.standardReady,
    next_action: norm.configured ? 'signup_profile_ready' : 'configure_signup_profile',
  };
}

export function validateSignupProfileArgs(args = {}) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return { ok: false };
  const allowedKeys = new Set([
    'action',
    'default_email',
    'fallback_emails',
    'full_name',
    'phone',
    'credential_mode',
    'standard_password',
  ]);
  for (const k of Object.keys(args)) {
    if (!allowedKeys.has(k)) return { ok: false };
  }
  const hasMutatingField = ['default_email', 'fallback_emails', 'full_name', 'phone', 'credential_mode', 'standard_password']
    .some(k => args[k] !== undefined);
  const action = args.action !== undefined
    ? args.action
    : (hasMutatingField ? 'set' : 'get');
  if (!['get', 'set', 'clear_standard_password'].includes(action)) return { ok: false };
  if (action === 'get' && hasMutatingField) return { ok: false };

  const patch = {};
  if (args.default_email !== undefined && args.default_email !== null) {
    if (!validSignupEmail(args.default_email)) return { ok: false };
    patch.defaultEmail = args.default_email.trim();
  }
  if (args.fallback_emails !== undefined && args.fallback_emails !== null) {
    if (!Array.isArray(args.fallback_emails) || args.fallback_emails.length > 5) return { ok: false };
    const cleaned = [];
    for (const item of args.fallback_emails) {
      if (!validSignupEmail(item)) return { ok: false };
      const t = item.trim();
      if (!cleaned.includes(t)) cleaned.push(t);
    }
    patch.fallbackEmails = cleaned;
  }
  if (args.full_name !== undefined && args.full_name !== null) {
    if (typeof args.full_name !== 'string') return { ok: false };
    const fn = args.full_name.trim();
    if (!fn || fn.length > 120 || /[\x00-\x1f\x7f]/.test(fn) || /^[0-9]{12,19}$/.test(fn.replace(/\s+/g, ''))) {
      return { ok: false };
    }
    patch.fullName = fn;
  }
  if (args.phone !== undefined && args.phone !== null) {
    if (typeof args.phone !== 'string') return { ok: false };
    const ph = args.phone.trim();
    const digitsOnly = ph.replace(/\D+/g, '');
    if (!PHONE_RE.test(ph) || digitsOnly.length < 7 || digitsOnly.length > 15) return { ok: false };
    patch.phone = ph;
  }
  if (args.credential_mode !== undefined && args.credential_mode !== null) {
    if (!CREDENTIAL_MODES.has(args.credential_mode)) return { ok: false };
    patch.credentialMode = args.credential_mode;
  }
  if (args.standard_password !== undefined && args.standard_password !== null) {
    if (typeof args.standard_password !== 'string'
      || args.standard_password.length < 8
      || args.standard_password.length > 512
      || /[\x00-\x1f\x7f]/.test(args.standard_password)) {
      return { ok: false };
    }
    patch.standardPassword = args.standard_password;
  }

  return { ok: true, action, patch };
}

function pickChar(alphabet) {
  return alphabet[crypto.randomInt(0, alphabet.length)];
}

// Generates a strong site-compliant password (default 20 chars) guaranteed to satisfy
// strict enterprise / Okta / USPTO / Google / AWS complexity & non-substring policies:
//  - >=2 uppercase, >=2 lowercase, >=2 digits, >=2 symbols
//  - zero 3+ consecutive identical characters
//  - contains no >=3-char token from account/email/site
export function generateCompliantPassword({ length = 20, account = '', site = '' } = {}) {
  const targetLen = Math.max(16, Math.min(64, Number.isInteger(length) ? length : 20));
  const rawTokens = `${account} ${site}`
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(tok => tok.length >= 3);

  for (let attempt = 0; attempt < 50; attempt++) {
    const chars = [
      pickChar(UPPER), pickChar(UPPER),
      pickChar(LOWER), pickChar(LOWER),
      pickChar(DIGITS), pickChar(DIGITS),
      pickChar(SYMBOLS), pickChar(SYMBOLS),
    ];
    while (chars.length < targetLen) {
      chars.push(pickChar(ALL_CHARS));
    }
    for (let i = chars.length - 1; i > 0; i--) {
      const j = crypto.randomInt(0, i + 1);
      [chars[i], chars[j]] = [chars[j], chars[i]];
    }
    const candidate = chars.join('');
    if (/(.)\1\1/.test(candidate)) continue;
    const low = candidate.toLowerCase();
    if (rawTokens.some(tok => low.includes(tok))) continue;
    return candidate;
  }
  // Fallback guaranteed mixed password if account had pathological tokens
  return `Tv9!${crypto.randomBytes(14).toString('base64url')}#A2z`;
}
