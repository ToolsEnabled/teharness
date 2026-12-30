// TEVault Discretionary Spend Envelope, Opaque OAuth Policy & 1-Tap Approval Queue.
// Fail-closed: with no policy file, discretionary auto-spend is disabled (0 cents) and every
// spend or OAuth connection request requires explicit 1-tap owner approval bound cryptographically
// to exact (kind, origin, amountCents, scopes, cardRef).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { validCardRef } from './cards.js';

export const SPEND_POLICY_SCHEMA = 'tevault-spend-policy/1';
export const APPROVAL_STORE_SCHEMA = 'tevault-spend-approvals/1';
const MAX_POLICY_BYTES = 32768;
const MAX_APPROVALS_RETAINED = 200;
const MAX_LEDGER_RETAINED = 500;
const DEFAULT_APPROVAL_TTL_MS = 15 * 60 * 1000;

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.filter(k => value[k] !== undefined).map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

export function normalizeOrigin(raw, { allowLoopback = false } = {}) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { return null; }
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase();
  const isLoop = host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
  if (u.protocol !== 'https:' && !(allowLoopback && isLoop && u.protocol === 'http:')) return null;
  return `${u.protocol}//${u.host.toLowerCase()}`;
}

export function normalizeScopes(raw) {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw
    .filter(s => typeof s === 'string' && /^[a-zA-Z0-9_.:/-]{1,80}$/.test(s.trim()))
    .map(s => s.trim()))].sort();
}

export function monthKeyUtc(nowMs = Date.now()) {
  return new Date(nowMs).toISOString().slice(0, 7);
}

export function bindingDigest({ kind, origin, amountCents = 0, currency = 'usd', scopes = [], cardRef = null }) {
  return crypto.createHash('sha256').update(canonicalJson({
    kind,
    origin,
    amountCents: Number(amountCents || 0),
    currency: String(currency || 'usd').toLowerCase(),
    scopes: normalizeScopes(scopes),
    cardRef: cardRef || null,
  }), 'utf8').digest('hex');
}

export function spendPolicyPath(home, env = process.env) {
  return env?.TEVAULT_SPEND_POLICY || path.join(home, 'spend-policy.json');
}

export function spendApprovalsPath(home, env = process.env) {
  return env?.TEVAULT_SPEND_APPROVALS || path.join(home, 'spend-approvals.json');
}

function atomicWrite0600(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function checkPrivateFile(file, maxBytes) {
  let st;
  try { st = fs.lstatSync(file); } catch (e) {
    if (e?.code === 'ENOENT') return { exists: false };
    return { exists: true, ok: false, code: 'SPEND_POLICY_UNREADABLE' };
  }
  if (!st.isFile() || st.isSymbolicLink() || st.size > maxBytes) {
    return { exists: true, ok: false, code: 'SPEND_POLICY_REFUSED' };
  }
  if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
    return { exists: true, ok: false, code: 'SPEND_POLICY_LOOSE_MODE' };
  }
  return { exists: true, ok: true };
}

export function defaultSpendPolicy() {
  return {
    schema: SPEND_POLICY_SCHEMA,
    enabled: false,
    monthlyCapCents: 0,
    perTxnAutoApproveCents: 0,
    requireApprovalForNewOrigin: true,
    defaultCardRef: null,
    approvalWebhookUrl: process.env.TEVAULT_APPROVAL_WEBHOOK_URL || null,
    allowlistedOrigins: [],
    updatedAt: null,
  };
}

function cleanAllowlistEntry(entry, { allowLoopback = false } = {}) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const origin = normalizeOrigin(entry.origin, { allowLoopback });
  if (!origin) return null;
  const maxPerTxnCents = Number.isInteger(entry.maxPerTxnCents) && entry.maxPerTxnCents >= 0 && entry.maxPerTxnCents <= 100000
    ? entry.maxPerTxnCents : null;
  const monthlyCapCents = Number.isInteger(entry.monthlyCapCents) && entry.monthlyCapCents >= 0 && entry.monthlyCapCents <= 500000
    ? entry.monthlyCapCents : null;
  const allowedOAuthScopes = normalizeScopes(entry.allowedOAuthScopes);
  return {
    origin,
    ...(maxPerTxnCents !== null ? { maxPerTxnCents } : {}),
    ...(monthlyCapCents !== null ? { monthlyCapCents } : {}),
    allowedOAuthScopes,
  };
}

export function loadSpendPolicy(home, env = process.env, { allowLoopback = false } = {}) {
  const file = spendPolicyPath(home, env);
  const chk = checkPrivateFile(file, MAX_POLICY_BYTES);
  if (!chk.exists) {
    return { readable: true, configured: false, code: 'SPEND_POLICY_ABSENT', file, policy: defaultSpendPolicy() };
  }
  if (!chk.ok) {
    return { readable: false, configured: true, code: chk.code, file, policy: null };
  }
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {
    return { readable: false, configured: true, code: 'SPEND_POLICY_UNREADABLE', file, policy: null };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.schema !== SPEND_POLICY_SCHEMA) {
    return { readable: false, configured: true, code: 'SPEND_POLICY_SCHEMA_INVALID', file, policy: null };
  }
  const allowLoop = allowLoopback || env?.TEVAULT_ALLOW_LOOPBACK_ORIGINS === '1';
  const monthlyCapCents = Number.isInteger(parsed.monthlyCapCents) && parsed.monthlyCapCents >= 0 && parsed.monthlyCapCents <= 500000
    ? parsed.monthlyCapCents : 0;
  const perTxnAutoApproveCents = Number.isInteger(parsed.perTxnAutoApproveCents) && parsed.perTxnAutoApproveCents >= 0 && parsed.perTxnAutoApproveCents <= monthlyCapCents
    ? parsed.perTxnAutoApproveCents : 0;
  const defaultCardRef = validCardRef(parsed.defaultCardRef) ? parsed.defaultCardRef : null;
  let approvalWebhookUrl = null;
  if (typeof parsed.approvalWebhookUrl === 'string' && parsed.approvalWebhookUrl.trim()) {
    try {
      const u = new URL(parsed.approvalWebhookUrl.trim());
      if ((u.hostname === '127.0.0.1' || u.hostname === 'localhost') && (u.protocol === 'http:' || u.protocol === 'https:')) {
        approvalWebhookUrl = u.toString();
      }
    } catch {}
  }
  const allowlistedOrigins = Array.isArray(parsed.allowlistedOrigins)
    ? parsed.allowlistedOrigins.map(e => cleanAllowlistEntry(e, { allowLoopback: allowLoop })).filter(Boolean).slice(0, 100)
    : [];
  return {
    readable: true,
    configured: true,
    code: 'SPEND_POLICY_READ',
    file,
    policy: {
      schema: SPEND_POLICY_SCHEMA,
      enabled: parsed.enabled === true,
      monthlyCapCents,
      perTxnAutoApproveCents,
      requireApprovalForNewOrigin: parsed.requireApprovalForNewOrigin !== false,
      defaultCardRef,
      approvalWebhookUrl,
      allowlistedOrigins,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
    },
  };
}

export function saveSpendPolicy(home, patch, env = process.env, { allowLoopback = false } = {}) {
  const allowLoop = allowLoopback || env?.TEVAULT_ALLOW_LOOPBACK_ORIGINS === '1';
  const loaded = loadSpendPolicy(home, env, { allowLoopback: allowLoop });
  const cur = loaded.readable && loaded.policy ? loaded.policy : defaultSpendPolicy();
  const nextMonthly = patch.monthlyCapCents !== undefined ? Number(patch.monthlyCapCents) : cur.monthlyCapCents;
  if (!Number.isInteger(nextMonthly) || nextMonthly < 0 || nextMonthly > 500000) {
    throw Object.assign(new Error('monthlyCapCents must be an integer 0..500000'), { code: 'ARGUMENT_INVALID' });
  }
  const nextAuto = patch.perTxnAutoApproveCents !== undefined ? Number(patch.perTxnAutoApproveCents) : Math.min(cur.perTxnAutoApproveCents, nextMonthly);
  if (!Number.isInteger(nextAuto) || nextAuto < 0 || nextAuto > nextMonthly) {
    throw Object.assign(new Error('perTxnAutoApproveCents must be an integer 0..monthlyCapCents'), { code: 'ARGUMENT_INVALID' });
  }
  let nextCardRef = cur.defaultCardRef;
  if (patch.defaultCardRef !== undefined) {
    if (patch.defaultCardRef === null || patch.defaultCardRef === '') nextCardRef = null;
    else if (validCardRef(patch.defaultCardRef)) nextCardRef = patch.defaultCardRef;
    else throw Object.assign(new Error('defaultCardRef must be a valid card_<32hex> handle or null'), { code: 'ARGUMENT_INVALID' });
  }
  let nextWebhook = cur.approvalWebhookUrl;
  if (patch.approvalWebhookUrl !== undefined) {
    if (patch.approvalWebhookUrl === null || patch.approvalWebhookUrl === '') nextWebhook = null;
    else {
      let u;
      try { u = new URL(String(patch.approvalWebhookUrl).trim()); } catch { throw Object.assign(new Error('invalid approvalWebhookUrl'), { code: 'ARGUMENT_INVALID' }); }
      if (!['127.0.0.1', 'localhost'].includes(u.hostname) || !['http:', 'https:'].includes(u.protocol)) {
        throw Object.assign(new Error('approvalWebhookUrl must be loopback only'), { code: 'ARGUMENT_INVALID' });
      }
      nextWebhook = u.toString();
    }
  }
  let nextAllow = cur.allowlistedOrigins;
  if (Array.isArray(patch.allowlistedOrigins)) {
    nextAllow = patch.allowlistedOrigins.map(e => cleanAllowlistEntry(e, { allowLoopback: allowLoop })).filter(Boolean).slice(0, 100);
  }
  const doc = {
    schema: SPEND_POLICY_SCHEMA,
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : cur.enabled,
    monthlyCapCents: nextMonthly,
    perTxnAutoApproveCents: nextAuto,
    requireApprovalForNewOrigin: patch.requireApprovalForNewOrigin !== undefined ? Boolean(patch.requireApprovalForNewOrigin) : cur.requireApprovalForNewOrigin,
    defaultCardRef: nextCardRef,
    approvalWebhookUrl: nextWebhook,
    allowlistedOrigins: nextAllow,
    updatedAt: new Date().toISOString(),
  };
  atomicWrite0600(spendPolicyPath(home, env), doc);
  return doc;
}

export function loadApprovalStore(home, env = process.env) {
  const file = spendApprovalsPath(home, env);
  const chk = checkPrivateFile(file, 262144);
  if (!chk.exists) {
    return { schema: APPROVAL_STORE_SCHEMA, approvals: [], ledger: [] };
  }
  if (!chk.ok) {
    throw Object.assign(new Error('approval store refused'), { code: chk.code });
  }
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || parsed.schema !== APPROVAL_STORE_SCHEMA) {
    throw Object.assign(new Error('approval store schema invalid'), { code: 'SPEND_POLICY_SCHEMA_INVALID' });
  }
  return {
    schema: APPROVAL_STORE_SCHEMA,
    approvals: Array.isArray(parsed.approvals) ? parsed.approvals : [],
    ledger: Array.isArray(parsed.ledger) ? parsed.ledger : [],
  };
}

function saveApprovalStore(home, data, env = process.env) {
  const trimmed = {
    schema: APPROVAL_STORE_SCHEMA,
    approvals: (data.approvals || []).slice(-MAX_APPROVALS_RETAINED),
    ledger: (data.ledger || []).slice(-MAX_LEDGER_RETAINED),
  };
  atomicWrite0600(spendApprovalsPath(home, env), trimmed);
  return trimmed;
}

export function monthlySpendSummary(storeData, origin = null, nowMs = Date.now()) {
  const month = monthKeyUtc(nowMs);
  let totalCents = 0;
  let originCents = 0;
  for (const row of storeData.ledger || []) {
    if (row.monthUtc !== month || row.status === 'released') continue;
    const amt = Number(row.amountCents || 0);
    totalCents += amt;
    if (origin && row.origin === origin) originCents += amt;
  }
  return { monthUtc: month, totalCents, originCents };
}

export async function notifyLocalApprovalUi(policy, approval, { fetchImpl = fetch } = {}) {
  const url = policy?.approvalWebhookUrl;
  if (!url) return false;
  try {
    const u = new URL(url);
    if (!['127.0.0.1', 'localhost'].includes(u.hostname)) return false;
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 1500);
    t.unref?.();
    await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        event: 'approval_pending',
        approvalId: approval.approvalId,
        kind: approval.kind,
        origin: approval.origin,
        amountCents: approval.amountCents,
        currency: approval.currency,
        scopes: approval.scopes,
        purpose: approval.purpose,
        expiresAt: approval.expiresAt,
      }),
    });
    clearTimeout(t);
    return true;
  } catch {
    return false;
  }
}

export async function authorizeSpendOrOAuth(home, req, env = process.env, { allowLoopback = false, fetchImpl = fetch } = {}) {
  const allowLoop = allowLoopback || env?.TEVAULT_ALLOW_LOOPBACK_ORIGINS === '1';
  const kind = req.kind;
  if (!['spend', 'oauth_connect', 'spend_and_oauth'].includes(kind)) {
    throw Object.assign(new Error('invalid spend/oauth kind'), { code: 'ARGUMENT_INVALID' });
  }
  const origin = normalizeOrigin(req.origin, { allowLoopback: allowLoop });
  if (!origin) {
    throw Object.assign(new Error('invalid origin'), { code: 'URL_INVALID' });
  }
  const amountCents = Number(req.amountCents || 0);
  if (!Number.isInteger(amountCents) || amountCents < 0 || amountCents > 100000) {
    throw Object.assign(new Error('amountCents must be an integer 0..100000'), { code: 'ARGUMENT_INVALID' });
  }
  const currency = String(req.currency || 'usd').toLowerCase();
  const scopes = normalizeScopes(req.scopes);
  const purpose = String(req.purpose || '').trim().slice(0, 240) || `${kind} on ${origin}`;

  const loaded = loadSpendPolicy(home, env, { allowLoopback: allowLoop });
  if (!loaded.readable || !loaded.policy) {
    return { allowed: false, state: 'policy_refused', code: loaded.code || 'SPEND_POLICY_UNREADABLE' };
  }
  const policy = loaded.policy;
  const cardRef = validCardRef(req.cardRef) ? req.cardRef : (amountCents > 0 ? policy.defaultCardRef : null);
  const digest = bindingDigest({ kind, origin, amountCents, currency, scopes, cardRef });
  const storeData = loadApprovalStore(home, env);
  const nowMs = Date.now();

  // Expire stale pending approvals
  for (const a of storeData.approvals) {
    if (a.status === 'pending' && Date.parse(a.expiresAt) <= nowMs) a.status = 'expired';
  }

  // Path 1: Caller presented an explicit approvalId (from 1-tap owner approval)
  if (typeof req.approvalId === 'string' && req.approvalId.trim()) {
    const apr = storeData.approvals.find(a => a.approvalId === req.approvalId.trim());
    if (!apr) {
      return { allowed: false, state: 'approval_unknown', code: 'APPROVAL_UNKNOWN' };
    }
    if (apr.bindingSha256 !== digest) {
      return { allowed: false, state: 'binding_mismatch', code: 'APPROVAL_BINDING_MISMATCH' };
    }
    if (apr.status === 'pending') {
      return { allowed: false, state: 'approval_pending', code: 'APPROVAL_PENDING', approval: apr };
    }
    if (apr.status === 'denied' || apr.status === 'expired' || apr.status === 'executed') {
      return { allowed: false, state: `approval_${apr.status}`, code: `APPROVAL_${apr.status.toUpperCase()}` };
    }
    if (apr.status === 'approved_once' || apr.status === 'approved_and_allowlisted') {
      const grantId = 'spg_' + crypto.randomBytes(12).toString('hex');
      apr.status = 'executed';
      apr.executedAt = new Date(nowMs).toISOString();
      apr.grantId = grantId;
      if (amountCents > 0) {
        storeData.ledger.push({
          grantId,
          approvalId: apr.approvalId,
          monthUtc: monthKeyUtc(nowMs),
          origin,
          amountCents,
          currency,
          cardRef,
          status: 'reserved',
          purpose,
          at: new Date(nowMs).toISOString(),
        });
      }
      saveApprovalStore(home, storeData, env);
      return { allowed: true, state: 'approved', via: 'owner_approval', grantId, approvalId: apr.approvalId, cardRef, origin, amountCents, scopes };
    }
  }

  // Path 2: Standing owner policy evaluation (strict allowlist + cap + scope check)
  const spent = monthlySpendSummary(storeData, origin, nowMs);
  const originRule = policy.allowlistedOrigins.find(e => e.origin === origin) || null;
  const scopesCovered = scopes.length === 0 || (
    originRule && (
      originRule.allowedOAuthScopes.includes('*')
      || scopes.every(s => originRule.allowedOAuthScopes.includes(s))
    )
  );
  const perTxnLimit = originRule?.maxPerTxnCents !== undefined
    ? Math.min(originRule.maxPerTxnCents, policy.perTxnAutoApproveCents)
    : policy.perTxnAutoApproveCents;
  const originMonthlyLimit = originRule?.monthlyCapCents !== undefined
    ? Math.min(originRule.monthlyCapCents, policy.monthlyCapCents)
    : policy.monthlyCapCents;

  const spendOk = amountCents === 0 || (
    policy.enabled
    && amountCents <= perTxnLimit
    && (spent.totalCents + amountCents) <= policy.monthlyCapCents
    && (spent.originCents + amountCents) <= originMonthlyLimit
  );
  const originOk = Boolean(originRule) || (!policy.requireApprovalForNewOrigin && policy.enabled);

  if (policy.enabled && originOk && scopesCovered && spendOk) {
    const grantId = 'spg_' + crypto.randomBytes(12).toString('hex');
    if (amountCents > 0) {
      storeData.ledger.push({
        grantId,
        approvalId: null,
        monthUtc: spent.monthUtc,
        origin,
        amountCents,
        currency,
        cardRef,
        status: 'reserved',
        purpose,
        at: new Date(nowMs).toISOString(),
      });
      saveApprovalStore(home, storeData, env);
    }
    return { allowed: true, state: 'approved', via: 'standing_policy', grantId, cardRef, origin, amountCents, scopes };
  }

  // Path 3: Create (or reuse existing active pending) 1-tap owner approval request
  const existingPending = storeData.approvals.find(a => a.status === 'pending' && a.bindingSha256 === digest && Date.parse(a.expiresAt) > nowMs);
  if (existingPending) {
    saveApprovalStore(home, storeData, env);
    return { allowed: false, state: 'approval_pending', code: 'APPROVAL_PENDING', approval: existingPending };
  }

  const approval = {
    approvalId: 'apr_' + crypto.randomBytes(12).toString('hex'),
    kind,
    origin,
    amountCents,
    currency,
    scopes,
    cardRef,
    purpose,
    bindingSha256: digest,
    status: 'pending',
    reason: !policy.enabled
      ? 'spend_policy_not_enabled'
      : !originOk
        ? 'new_origin_requires_approval'
        : !scopesCovered
          ? 'oauth_scope_requires_approval'
          : 'amount_exceeds_auto_approve_cap',
    createdAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + DEFAULT_APPROVAL_TTL_MS).toISOString(),
  };
  storeData.approvals.push(approval);
  saveApprovalStore(home, storeData, env);
  await notifyLocalApprovalUi(policy, approval, { fetchImpl });
  return { allowed: false, state: 'approval_pending', code: 'APPROVAL_PENDING', approval };
}

export function resolveApproval(home, { approvalId, decision, allowMaxPerTxnCents, allowMonthlyCapCents } = {}, env = process.env, { allowLoopback = false } = {}) {
  if (typeof approvalId !== 'string' || !/^apr_[a-f0-9]{24}$/.test(approvalId)) {
    throw Object.assign(new Error('invalid approvalId'), { code: 'ARGUMENT_INVALID' });
  }
  if (!['approve_once', 'approve_and_allowlist', 'deny'].includes(decision)) {
    throw Object.assign(new Error('decision must be approve_once, approve_and_allowlist, or deny'), { code: 'ARGUMENT_INVALID' });
  }
  const storeData = loadApprovalStore(home, env);
  const apr = storeData.approvals.find(a => a.approvalId === approvalId);
  if (!apr) throw Object.assign(new Error('approval not found'), { code: 'APPROVAL_UNKNOWN' });
  if (apr.status !== 'pending') {
    return { ok: true, alreadyResolved: true, approval: apr };
  }
  const nowIso = new Date().toISOString();
  if (Date.parse(apr.expiresAt) <= Date.now()) {
    apr.status = 'expired';
    saveApprovalStore(home, storeData, env);
    throw Object.assign(new Error('approval expired'), { code: 'APPROVAL_EXPIRED' });
  }

  if (decision === 'deny') {
    apr.status = 'denied';
    apr.resolvedAt = nowIso;
    saveApprovalStore(home, storeData, env);
    return { ok: true, decision, approval: apr };
  }

  apr.status = decision === 'approve_and_allowlist' ? 'approved_and_allowlisted' : 'approved_once';
  apr.resolvedAt = nowIso;
  saveApprovalStore(home, storeData, env);

  if (decision === 'approve_and_allowlist') {
    const allowLoop = allowLoopback || env?.TEVAULT_ALLOW_LOOPBACK_ORIGINS === '1';
    const loaded = loadSpendPolicy(home, env, { allowLoopback: allowLoop });
    const cur = loaded.readable && loaded.policy ? loaded.policy : defaultSpendPolicy();
    const list = [...cur.allowlistedOrigins];
    const idx = list.findIndex(e => e.origin === apr.origin);
    const mergedScopes = normalizeScopes([...(idx >= 0 ? list[idx].allowedOAuthScopes : []), ...(apr.scopes || [])]);
    const existingMonthly = idx >= 0 ? list[idx].monthlyCapCents : undefined;
    const nextEntryMonthly = Number.isInteger(allowMonthlyCapCents)
      ? allowMonthlyCapCents
      : (Number.isInteger(existingMonthly) ? Math.max(apr.amountCents || 0, existingMonthly) : (idx >= 0 ? undefined : Math.max(apr.amountCents || 0, 2000)));
    const nextEntry = {
      origin: apr.origin,
      maxPerTxnCents: Number.isInteger(allowMaxPerTxnCents) ? allowMaxPerTxnCents : Math.max(apr.amountCents || 0, idx >= 0 ? (list[idx].maxPerTxnCents || 0) : 100),
      ...(nextEntryMonthly !== undefined ? { monthlyCapCents: nextEntryMonthly } : {}),
      allowedOAuthScopes: mergedScopes,
    };
    if (idx >= 0) list[idx] = nextEntry; else list.push(nextEntry);
    const nextMonthly = Math.max(cur.monthlyCapCents, nextEntryMonthly ?? 0, apr.amountCents || 0);
    const nextAuto = Math.max(cur.perTxnAutoApproveCents, Math.min(nextEntry.maxPerTxnCents, nextMonthly));
    saveSpendPolicy(home, {
      enabled: true,
      monthlyCapCents: nextMonthly,
      perTxnAutoApproveCents: nextAuto,
      allowlistedOrigins: list,
    }, env, { allowLoopback: allowLoop });
  }

  return { ok: true, decision, approval: apr };
}

export function listSpendOverview(home, env = process.env, { allowLoopback = false } = {}) {
  const allowLoop = allowLoopback || env?.TEVAULT_ALLOW_LOOPBACK_ORIGINS === '1';
  const loaded = loadSpendPolicy(home, env, { allowLoopback: allowLoop });
  let storeData = { schema: APPROVAL_STORE_SCHEMA, approvals: [], ledger: [] };
  try { storeData = loadApprovalStore(home, env); } catch {}
  const nowMs = Date.now();
  const pending = (storeData.approvals || []).filter(a => a.status === 'pending' && Date.parse(a.expiresAt) > nowMs);
  const recent = (storeData.approvals || []).slice(-15).reverse();
  const summary = monthlySpendSummary(storeData, null, nowMs);
  return {
    readable: loaded.readable,
    configured: loaded.configured,
    policy: loaded.policy,
    monthUtc: summary.monthUtc,
    monthSpentCents: summary.totalCents,
    monthRemainingCents: loaded.policy ? Math.max(0, loaded.policy.monthlyCapCents - summary.totalCents) : 0,
    pendingApprovals: pending,
    recentApprovals: recent,
    recentLedger: (storeData.ledger || []).slice(-20).reverse(),
  };
}
