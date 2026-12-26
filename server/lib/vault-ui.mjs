import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createVault, TOOLS } from '../vendor/connectors/tevault/src/vault.js';
import { opaqueOAuthHandle } from '../vendor/connectors/tevault/src/oauth-connect.js';
import { isLoopbackAddress } from './worker-delegation.mjs';
import { effectiveUserHomeDir } from './state-migration.mjs';

const bundle = fileURLToPath(new URL('../vendor/connectors/tevault/bin/tevault.js', import.meta.url));
const clean = (value, max = 1024) => typeof value === 'string' && value.trim() && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
export const validHost = site => typeof site === 'string' && site.length <= 253
  && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(site);

// Normalize a user-supplied "Where (site)" value (bare domain, host/path, or https URL)
// into a lowercase hostname so logins always bind cleanly per site + account.
export function normalizeVaultSite(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1024 || /[\x00-\x1f\x7f\s]/.test(trimmed)) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return '';
      const host = parsed.hostname.toLowerCase().replace(/^\.+|\.+$/g, '');
      return validHost(host) ? host : '';
    } catch { return ''; }
  }
  if (trimmed.includes('@') || trimmed.includes('..')) return '';
  const host = trimmed.replace(/[/?#].*$/, '').replace(/:\d+$/, '').toLowerCase().replace(/^\.+|\.+$/g, '');
  return validHost(host) ? host : '';
}
const scopeEnv = vaultDir => vaultDir ? { ...process.env, TEVAULT_HOME: vaultDir, TEAA_VAULT_HOME: vaultDir, TEVAULT_DIR: vaultDir } : process.env;

export function localVaultRequest(req, host) {
  return req.headers['x-teharness-vault'] === '1' && localOperatorRequest(req, host);
}

export function localOperatorRequest(req, host) {
  const loopback = name => ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(name);
  if (!loopback(host) || !isLoopbackAddress(req.socket.remoteAddress)) return false;
  if (req.headers['x-teharness-run-token'] || req.headers.forwarded || req.headers['x-forwarded-for']
    || req.headers['x-forwarded-host'] || req.headers['x-forwarded-proto']) return false;
  try {
    const base = new URL('http://' + req.headers.host);
    return loopback(base.hostname) && (!req.headers.origin || req.headers.origin === base.origin)
      && (!req.headers['sec-fetch-site'] || req.headers['sec-fetch-site'] === 'same-origin');
  } catch { return false; }
}

// Only a final, literal hostname directive can create credential-entry UI.
export function takeVaultPrompt(text) {
  const match = /(?:^|\n)\[TEVault login: ([a-z0-9.-]{1,253})\][\t ]*$/i.exec(text.trimEnd());
  const site = match?.[1]?.toLowerCase();
  if (!site || !validHost(site)) return null;
  const prefix = text.slice(0, match.index);
  if (prefix.split('\n').filter(line => /^\s*```|^\s*~~~/.test(line)).length % 2) return null;
  return { site, text: prefix.trimEnd() };
}

const CARD_FIELD_TYPES = new Set(['text', 'secret', 'password', 'email', 'tel', 'select']);
const CARD_KINDS = new Set(['details', 'answers', 'login']);

function slugify(value, fallback = 'item', max = 48) {
  const slug = String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, max);
  return slug || fallback;
}

export function normalizeVaultCard(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!clean(raw.title, 80)) return null;
  const title = raw.title.trim();
  const kind = raw.kind === undefined ? 'details' : String(raw.kind).trim().toLowerCase();
  if (!CARD_KINDS.has(kind)) return null;
  let site = null;
  if (raw.site !== undefined && raw.site !== null && String(raw.site).trim() !== '') {
    const host = String(raw.site).trim().toLowerCase();
    if (!validHost(host)) return null;
    site = host;
  }
  let note = '';
  if (raw.note !== undefined && raw.note !== null && String(raw.note).trim() !== '') {
    if (!clean(String(raw.note), 200)) return null;
    note = String(raw.note).trim();
  }
  const rawScope = raw.scope !== undefined && raw.scope !== null && String(raw.scope).trim() !== ''
    ? String(raw.scope).trim().toLowerCase()
    : slugify(title, 'opaque-card', 64);
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(rawScope)) return null;
  if (!Array.isArray(raw.fields) || raw.fields.length < 1 || raw.fields.length > 12) return null;
  const seenKeys = new Set();
  const fields = [];
  for (let i = 0; i < raw.fields.length; i++) {
    const item = raw.fields[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const rawLabel = item.label !== undefined ? String(item.label).trim() : (item.key !== undefined ? String(item.key).trim() : '');
    if (!clean(rawLabel, 64)) return null;
    const key = item.key !== undefined && String(item.key).trim() !== ''
      ? String(item.key).trim()
      : slugify(rawLabel, `field_${i + 1}`, 48);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,47}$/.test(key) || seenKeys.has(key)) return null;
    seenKeys.add(key);
    let options = null;
    if (item.options !== undefined) {
      if (!Array.isArray(item.options) || item.options.length < 2 || item.options.length > 12) return null;
      const uniqueOpts = [];
      for (const opt of item.options) {
        const val = typeof opt === 'string' ? opt.trim() : '';
        if (!clean(val, 48) || uniqueOpts.includes(val)) return null;
        uniqueOpts.push(val);
      }
      options = uniqueOpts;
    }
    const inferredType = options ? 'select' : 'secret';
    const type = item.type === undefined ? inferredType : String(item.type).trim().toLowerCase();
    if (!CARD_FIELD_TYPES.has(type)) return null;
    if (type === 'select' && !options) return null;
    if (type !== 'select' && options) return null;
    const required = item.required !== false;
    const secret = type === 'secret' || type === 'password'
      ? true
      : (type === 'select' ? false : item.secret === true);
    let placeholder = '';
    if (item.placeholder !== undefined && item.placeholder !== null && String(item.placeholder).trim() !== '') {
      if (!clean(String(item.placeholder), 64)) return null;
      placeholder = String(item.placeholder).trim();
    }
    fields.push({
      key,
      label: rawLabel,
      type,
      secret,
      required,
      ...(placeholder ? { placeholder } : {}),
      ...(options ? { options } : {}),
    });
  }
  return {
    title,
    kind,
    scope: rawScope,
    ...(site ? { site } : {}),
    ...(note ? { note } : {}),
    fields,
  };
}

// Only a standalone final JSON directive or fenced ```tevault-card block (outside outer fences)
// can attach an opaque TEVault capture card to a chat reply.
export function takeVaultCard(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const trimmed = text.trimEnd();
  let jsonText = null;
  let cutIndex = -1;

  const fenced = /(?:^|\n)```tevault-card[ \t]*\n([\s\S]{2,8192}?)\n```[ \t]*$/i.exec(trimmed);
  if (fenced) {
    jsonText = fenced[1];
    cutIndex = fenced.index;
  } else {
    const inline = /(?:^|\n)\[TEVault card:[ \t]*(\{[^\n]{2,8192}\})\][ \t]*$/i.exec(trimmed);
    if (!inline) return null;
    jsonText = inline[1];
    cutIndex = inline.index;
  }

  const prefix = text.slice(0, cutIndex);
  if (prefix.split('\n').filter(line => /^\s*```|^\s*~~~/.test(line)).length % 2) return null;

  let parsed;
  try { parsed = JSON.parse(jsonText); } catch { return null; }
  const card = normalizeVaultCard(parsed);
  if (!card) return null;
  return { card, text: prefix.trimEnd() };
}

export function validateVaultCardSubmission(card, rawValues) {
  if (!card || !Array.isArray(card.fields) || !rawValues || typeof rawValues !== 'object' || Array.isArray(rawValues)) {
    return { ok: false, message: 'Complete the required fields.' };
  }
  const values = {};
  for (const field of card.fields) {
    const raw = rawValues[field.key];
    const strVal = raw === undefined || raw === null ? '' : String(raw);
    const trimmed = strVal.trim();
    if (!trimmed) {
      if (field.required) return { ok: false, message: `Enter a value for ${field.label}.` };
      continue;
    }
    if (strVal.length > 2048 || /[\x00-\x1f\x7f]/.test(strVal)) {
      return { ok: false, message: `Invalid value for ${field.label}.` };
    }
    if (field.type === 'select' && (!Array.isArray(field.options) || !field.options.includes(trimmed))) {
      return { ok: false, message: `Choose a valid option for ${field.label}.` };
    }
    values[field.key] = field.type === 'select' ? trimmed : strVal;
  }
  if (!Object.keys(values).length) {
    return { ok: false, message: 'Enter at least one field before saving.' };
  }
  return { ok: true, values };
}

function program() {
  const override = process.env.TEHARNESS_TEVAULT_BIN;
  if (override) {
    if (!path.isAbsolute(override)) throw new Error('invalid TEVault path');
    return [override, []];
  }
  if (existsSync(bundle)) return [process.execPath, [bundle]];
  const installed = path.join(effectiveUserHomeDir(), '.local', 'bin', 'tevault');
  if (process.platform !== 'win32' && existsSync(installed)) return [installed, []];
  return [process.execPath, [bundle]];
}

function vaultCommand(tool, args, { vaultDir = null } = {}) {
  return new Promise((resolve, reject) => {
    const [command, prefix] = program();
    const child = execFile(command, [...prefix, 'mcp'], { env: scopeEnv(vaultDir), timeout: 15000,
      maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
      if (error) return reject(new Error('TEVault unavailable'));
      try {
        const replies = stdout.trim().split(/\r?\n/).map(s => JSON.parse(s));
        if (replies.find(r => r.id === 1)?.result?.serverInfo?.name !== 'tevault') throw new Error();
        const envelope = replies.find(r => r.id === 2)?.result;
        if (tool === null) return resolve(envelope?.tools || []);
        const result = envelope?.structuredContent ?? JSON.parse(envelope.content[0].text);
        if (typeof result?.ok !== 'boolean' || (envelope?.isError && result.ok)) throw new Error();
        resolve(result);
      } catch { reject(new Error('Invalid TEVault reply')); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end([
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'TEHarness', version: '1' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      tool === null ? { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }
        : { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: args } },
    ].map(p => JSON.stringify(p)).join('\n') + '\n');
  });
}

// Hostnames with a saved account in this scope: context for the lead that decides
// the /sign-in website. Names only: no labels, kinds or secrets leave this function.
export async function savedSiteNames(scope) {
  const meta = await vaultCommand('vault_list', {}, scope);
  if (!meta.ok || meta.code !== 'VAULT_NAMES_READ' || meta.readable !== true || !Array.isArray(meta.sites))
    throw new Error('Metadata unavailable');
  return [...new Set(meta.sites.filter(row => row && row.in_scope !== false && validHost(row.site) &&
    Array.isArray(row.accounts) && row.accounts.length).map(row => row.site.toLowerCase()))].sort();
}

export const VALID_AUTH_METHODS = new Set(['session', 'passkey', 'password', 'sso']);

function siteRowAccounts(meta, site) {
  const rows = meta.sites.filter(row => row.site === site);
  if (!rows.length) return [];
  const [row] = rows;
  if (rows.length !== 1 || row.in_scope !== true || !Array.isArray(row.accounts)) throw new Error('Metadata unavailable');
  return row.accounts.map(({ label, has, pending_login, preferred_method, last_successful_method }) => {
    if (typeof label !== 'string' || !Array.isArray(has)) throw new Error('Invalid account metadata');
    return {
      label,
      hasLogin: has.includes('login') && !pending_login,
      hasSession: has.includes('session'),
      ...(has.includes('passkey') ? { hasPasskey: true } : {}),
      ...(VALID_AUTH_METHODS.has(preferred_method) ? { preferredMethod: preferred_method } : {}),
      ...(VALID_AUTH_METHODS.has(last_successful_method) ? { lastSuccessfulMethod: last_successful_method } : {}),
    };
  });
}

// Persist the winning auth method per login in TEVault (D352 Step 2). Synchronous atomic
// store transaction so subsequent reads immediately see the recorded preferred/last method.
export function recordSignInMethod({ site, account, method, preferred = false } = {}, scope = {}) {
  if (process.env.TEHARNESS_TEVAULT_BIN) return { ok: false, skipped: true };
  if (!validHost(site) || typeof account !== 'string' || !/^[\w.+@-]{1,120}$/.test(account) || account === 'unidentified') {
    return { ok: false };
  }
  if (!VALID_AUTH_METHODS.has(method)) return { ok: false };
  try {
    const vaultDir = scope?.vaultDir || null;
    const vault = createVault({ env: scopeEnv(vaultDir), home: vaultDir || undefined, osKeyCache: VAULT_UI_OS_KEY_CACHE });
    return vault.recordAuthMethod({ site, account, method, preferred });
  } catch {
    return { ok: false };
  }
}

async function siteMetadata(site, scope) {
  if (!validHost(site)) throw new Error('Invalid site');
  const meta = await vaultCommand('vault_list', { site }, scope);
  if (!meta.ok || meta.code !== 'VAULT_NAMES_READ' || meta.readable !== true ||
      meta.requested_site !== site || !Array.isArray(meta.sites)) throw new Error('Metadata unavailable');
  return meta;
}

// vault_list may also return related domains. Only project the exact site's labels and kinds.
export async function exactSiteAccounts(site, scope) {
  return siteRowAccounts(await siteMetadata(site, scope), site);
}

// The exact site's saved accounts or, when it has none, those saved under its
// www/apex spelling (the same site for sign-in). Labels and kinds only.
export async function signInSiteAccounts(site, scope) {
  const meta = await siteMetadata(site, scope);
  const rows = siteRowAccounts(meta, site);
  if (rows.length) return { site, rows };
  const variant = site.startsWith('www.') ? site.slice(4) : 'www.' + site;
  if (!validHost(variant)) return { site, rows };
  let other = [];
  try {
    const variantMeta = meta.sites.some(row => row.site === variant) ? meta : await siteMetadata(variant, scope);
    other = siteRowAccounts(variantMeta, variant);
  } catch { /* The exact site's (empty) answer stands. */ }
  return other.length ? { site: variant, rows: other } : { site, rows };
}

// Require support before requesting replacement. Older connectors may match on username or label.
export async function canSaveSignInLogin(scope) {
  try {
    const tools = await vaultCommand(null, {}, scope);
    return tools.some(t => t.name === 'vault_save_login' && t.inputSchema?.properties?.exact_account?.type === 'boolean') &&
      tools.some(t => t.name === 'vault_list');
  } catch { return false; }
}

export async function saveSignInLogin(flow, password, scope, { replace = true } = {}) {
  if (!clean(password) || !await canSaveSignInLogin(scope)) return false;
  const ack = await vaultCommand('vault_save_login', { site: flow.site, username: flow.account,
    account: flow.account, password, replace, exact_account: true }, scope);
  if (!ack.ok || ack.code !== 'OK' || ack.saved !== true || ack.readback !== true || ack.site !== flow.site || ack.label !== flow.account) return false;
  const rows = await exactSiteAccounts(flow.site, scope);
  return rows.filter(row => row.label === flow.account && row.hasLogin).length === 1;
}

// Only the scoped, pre-authorized OAuth connection can supply the provider identity.
export async function signInIdentity(flow, scope) {
  if (!scope.workspaceId || flow.workspaceId !== scope.workspaceId || flow.vaultScope !== scope.vaultScope) return false;
  const bound = scope.vaultScope === 'user' && !scope.vaultDir
    ? process.env.TEHARNESS_SIGN_IN_CONNECTOR_WORKSPACE_ID === scope.workspaceId
    : scope.vaultScope === 'workspace:' + scope.workspaceId && Boolean(scope.vaultDir);
  if (!bound || flow.site !== 'github.com' || !/^[a-z0-9][a-z0-9-]{0,38}$/i.test(flow.account)) return false;
  const profile = 'https://github.com/' + flow.account.toLowerCase();
  if (flow.url !== 'https://github.com/' && flow.url.toLowerCase() !== profile) return false;
  const origin = 'https://api.githubcopilot.com';
  const handle = opaqueOAuthHandle(origin, flow.account, ['read:user']);
  try {
    const receipt = await vaultCommand('vault_mcp_call', { handle, endpoint: origin + '/mcp/',
      tool_name: 'get_me', arguments: {}, timeout_ms: 5000 }, scope);
    if (!receipt.ok || receipt.code !== 'OK' || receipt.site !== 'api.githubcopilot.com' ||
        receipt.handle !== handle || receipt.http_status !== 200 || receipt.secret_exposed !== false) return false;
    const reply = receipt.mcp_result;
    if (!reply || reply.isError) return false;
    let user = reply.structuredContent;
    if (!user && reply.content?.length === 1 && reply.content[0]?.type === 'text') user = JSON.parse(reply.content[0].text);
    if (user?.login?.toLowerCase() !== flow.account.toLowerCase() || !Number.isSafeInteger(user.id) || user.id <= 0) return false;
    const urls = [user.html_url, user.profile_url].filter(url => url !== undefined);
    if (!urls.every(url => typeof url === 'string' && url.toLowerCase() === profile) ||
        (flow.url !== 'https://github.com/' && urls.length === 0)) return false;
    return { handle, endpoint: origin + '/mcp/' };
  } catch { return false; }
}

const errors = {
  LOGIN_ALREADY_SAVED: [409, 'A login for this account is already saved on this site. Enable "Replace existing login on this site" to update it.'],
  ARGUMENT_INVALID: [400, 'Check the submitted fields.'], INVALID_SITE: [400, 'Enter a valid website domain.'],
  GROUP_DISABLED: [403, 'Your TEVault configuration disables this operation.'],
  SITE_NOT_ALLOWED: [403, 'This site is outside the allowed TEVault scope.'],
  VAULT_OUTPUT_WITHHELD: [503, 'TEVault withheld the result.'],
};
const unavailable = saving => [503, { ok: false, message: saving ? 'Could not confirm the save. Refresh before trying again.'
  : 'Could not read TEVault on this computer. Check the local connector and try again.' }];

function publicSites(result) {
  return result.sites
    .map(({ site, accounts }) => ({ site, accounts: accounts.map(({ label, has = [], preferred_method, last_successful_method }) => ({
      label, hasLogin: has.includes('login'), hasSession: has.includes('session'), hasPasskey: has.includes('passkey'), hasTotp: has.includes('totp'),
      ...(VALID_AUTH_METHODS.has(preferred_method) ? { preferredMethod: preferred_method } : {}),
      ...(VALID_AUTH_METHODS.has(last_successful_method) ? { lastSuccessfulMethod: last_successful_method } : {}),
    })) }))
    .sort((a, b) => String(a.site || '').localeCompare(String(b.site || '')));
}

// Process-level OS credential-store key cache shared across short-lived Vault instances in vault-ui,
// avoiding synchronous Windows PowerShell DPAPI / macOS Keychain spawns on every HTTP request.
const VAULT_UI_OS_KEY_CACHE = new Map();

export function clearVaultUiKeyCache() {
  VAULT_UI_OS_KEY_CACHE.clear();
}

async function withNative(vaultDir, fn) {
  const vault = createVault({ env: scopeEnv(vaultDir), home: vaultDir || undefined, osKeyCache: VAULT_UI_OS_KEY_CACHE });
  try { return await fn(vault); } finally { await vault.closeAll(); }
}

function encryptedMetadata(vault) {
  const read = vault.store.read();
  if (!read.readable) throw Object.assign(new Error(read.code), { code: read.code });
  const doc = read.data;
  const cards = Object.entries(doc.uiCards || {}).filter(([ref]) => doc.cards?.[ref]).map(([ref, meta]) => ({ ref, ...meta }));
  const tokens = Object.entries(doc.serviceCredentials || {}).filter(([, t]) => t?.key).map(([id, t]) => ({
    id,
    site: t.site,
    label: t.label || t.name,
    scopes: Array.isArray(t.scopes) ? t.scopes : [],
    ...(t.kind ? { kind: t.kind } : {}),
    ...(t.githubLogin ? { githubLogin: t.githubLogin } : {}),
    ...(t.tokenKind ? { tokenKind: t.tokenKind } : {}),
    ...(t.verifiedRepo ? { verifiedRepo: t.verifiedRepo } : {}),
    ...(Number.isSafeInteger(t.deployKeyId) ? { deployKeyId: t.deployKeyId } : {}),
    ...(t.sourceTokenId ? { sourceTokenId: t.sourceTokenId } : {}),
    ...(t.sourceTokenLabel ? { sourceTokenLabel: t.sourceTokenLabel } : {}),
    ...(t.updatedAt ? { updatedAt: t.updatedAt } : {}),
    present: true,
  }));
  const records = Object.entries(doc.opaqueRecords || {})
    .filter(([, rec]) => rec && typeof rec === 'object' && rec.fields && Object.keys(rec.fields).length)
    .map(([ref, rec]) => ({
      ref: rec.ref || ref,
      title: rec.title || rec.scope || ref,
      scope: rec.scope || slugify(rec.title || ref, 'opaque-card', 64),
      site: rec.site || null,
      kind: rec.kind || 'details',
      fields: Object.entries(rec.fields).map(([key, f]) => ({
        key,
        label: f?.label || key,
        type: f?.type || 'secret',
        secret: Boolean(f?.secret),
        present: true,
      })),
      fieldCount: Object.keys(rec.fields).length,
      updatedAt: rec.updatedAt || null,
    }))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return { cards, tokens, records, policy: { approvalMode: 'ask', maxPerTransactionUsd: 0, dailyCapUsd: 0, ...(doc.uiPolicy || {}) } };
}
const cardBrand = number => /^4/.test(number) ? 'Visa' : /^5[1-5]/.test(number) ? 'Mastercard' : /^3[47]/.test(number) ? 'Amex' : 'Card';

async function nativeOperation(operation, body, options) {
  const vaultDir = options?.vaultDir || null;
  if (operation === 'list') {
    const listed = await vaultCommand('vault_list', {}, { vaultDir });
    if (!listed.ok || !Array.isArray(listed.sites)) return listed;
    return withNative(vaultDir, async vault => ({ ...listed, ...encryptedMetadata(vault) }));
  }
  if (operation === 'save_login') {
    const normalizedSite = normalizeVaultSite(body.site) || body.site.trim();
    return vaultCommand('vault_save_login', { site: normalizedSite, account: (body.label && String(body.label).trim()) || body.username.trim(),
      username: body.username, password: body.password, replace: body.replace === true }, { vaultDir });
  }
  if (operation === 'delete_login') return vaultCommand('vault_remove', { site: body.site, account: body.label || undefined, reason: 'no_longer_needed' }, { vaultDir });
  return withNative(vaultDir, async vault => {
    if (operation === 'save_card') {
      const card = { number: body.number, cvc: body.cvc, expiry_month: String(body.expMonth).padStart(2, '0'), expiry_year: String(body.expYear),
        cardholder: body.cardholderName, ...(body.billingZip ? { postal_code: body.billingZip } : {}) };
      const saved = await vault.saveCard({ site: '*', card });
      const meta = { label: body.label, brand: cardBrand(body.number), last4: body.number.slice(-4), expMonth: card.expiry_month, expYear: card.expiry_year };
      if (saved.ok) vault.store.transact(doc => { (doc.uiCards ||= {})[saved.ref] = meta; });
      return saved.ok ? { ...saved, card: meta } : saved;
    }
    if (operation === 'delete_card') {
      const meta = encryptedMetadata(vault).cards.find(c => c.label === body.label || c.ref === body.ref);
      if (!meta) return { ok: false, code: 'NO_RECORD' };
      const removed = await vault.removeCard({ site: '*', ref: meta.ref, reason: 'no_longer_needed' });
      if (removed.ok) vault.store.transact(doc => { if (doc.uiCards) delete doc.uiCards[meta.ref]; });
      return removed;
    }
    if (operation === 'save_token') {
      const id = `ui-${Buffer.from(`${body.site}\0${body.label}`).toString('hex').slice(0, 96)}`;
      const updatedAt = Date.now();
      vault.store.transact(doc => { (doc.serviceCredentials ||= {})[id] = { site: body.site, label: body.label, name: body.label,
        kind: 'access_token', key: body.token, scopes: Array.isArray(body.scopes) ? body.scopes : [], updatedAt }; });
      return { ok: true, token: { id, site: body.site, label: body.label, scopes: Array.isArray(body.scopes) ? body.scopes : [], updatedAt, present: true } };
    }
    if (operation === 'delete_token') {
      let removed = false;
      vault.store.transact(doc => { for (const [id, token] of Object.entries(doc.serviceCredentials || {})) {
        if (token.site === body.site && (token.label || token.name) === body.label) { delete doc.serviceCredentials[id]; removed = true; }
      } });
      return { ok: true, removed };
    }
    if (operation === 'save_record') {
      const title = String(body.title || '').trim();
      const scope = String(body.scope || slugify(title, 'opaque-card', 64)).trim().toLowerCase();
      const site = body.site ? String(body.site).trim().toLowerCase() : null;
      const kind = CARD_KINDS.has(body.kind) ? body.kind : 'details';
      const fieldDefs = Array.isArray(body.fields) ? body.fields : [];
      const values = body.values && typeof body.values === 'object' ? body.values : {};
      const fieldMap = {};
      const keys = [];
      const labels = [];
      for (const f of fieldDefs) {
        if (!f || !Object.prototype.hasOwnProperty.call(values, f.key)) continue;
        const val = String(values[f.key]);
        if (!val.trim()) continue;
        fieldMap[f.key] = {
          label: f.label || f.key,
          type: f.type || 'secret',
          secret: f.secret !== false,
          value: val,
        };
        keys.push(f.key);
        labels.push(f.label || f.key);
      }
      if (!keys.length) return { ok: false, code: 'ARGUMENT_INVALID' };
      const updatedAt = Date.now();
      let ref = null;
      vault.store.transact(doc => {
        doc.opaqueRecords ||= {};
        if (body.ref && doc.opaqueRecords[body.ref]) {
          ref = body.ref;
        } else {
          const existing = Object.entries(doc.opaqueRecords).find(([, rec]) =>
            rec && rec.scope === scope && (rec.site || null) === (site || null));
          ref = existing ? existing[0] : `ov_${randomBytes(8).toString('hex')}`;
        }
        doc.opaqueRecords[ref] = {
          ref,
          title,
          scope,
          site,
          kind,
          updatedAt,
          fields: fieldMap,
        };
      });
      return {
        ok: true,
        record: { ref, title, scope, site, kind, fieldCount: keys.length, keys, labels, updatedAt },
      };
    }
    if (operation === 'delete_record') {
      let removed = false;
      vault.store.transact(doc => {
        if (doc.opaqueRecords && body.ref && Object.prototype.hasOwnProperty.call(doc.opaqueRecords, body.ref)) {
          delete doc.opaqueRecords[body.ref];
          removed = true;
        }
      });
      return { ok: true, removed };
    }
    if (operation === 'policy') {
      if (body && Object.keys(body).length) vault.store.transact(doc => { doc.uiPolicy = { approvalMode: body.approvalMode,
        maxPerTransactionUsd: Number(body.maxPerTransactionUsd), dailyCapUsd: Number(body.dailyCapUsd) }; });
      return { ok: true, policy: encryptedMetadata(vault).policy };
    }
    return { ok: false, code: 'ARGUMENT_INVALID' };
  });
}

export async function vaultResponse(operation, body = {}, callOrOptions = {}) {
  const legacyCall = typeof callOrOptions === 'function' ? callOrOptions : null;
  const options = legacyCall ? {} : callOrOptions;
  const op = operation === 'save' ? 'save_login' : operation;
  const saving = op !== 'list';
  try {
    if (op === 'save_login') {
      const normalizedSite = normalizeVaultSite(body?.site);
      if (!normalizedSite) {
        if (!clean(body?.site, 1024)) return [400, { ok: false, message: 'Enter a site (where), account, and password.' }];
        return [400, { ok: false, message: 'Enter a valid website domain (for example example.com).' }];
      }
      if (!clean(body?.username) || !clean(body?.password)) {
        return [400, { ok: false, message: 'Enter a site (where), account, and password.' }];
      }
      body = { ...body, site: normalizedSite };
    }
    if (op === 'delete_login' && !clean(body?.site, 253)) return [400, { ok: false, message: 'Enter a site.' }];
    if (op === 'save_card' && !['label','cardholderName','number','expMonth','expYear','cvc'].every(k => clean(String(body?.[k] ?? ''), 200)))
      return [400, { ok: false, message: 'Complete the card fields.' }];
    if (op === 'save_token' && (!clean(body?.site, 253) || !clean(body?.label, 80) || !clean(body?.token, 65536)))
      return [400, { ok: false, message: 'Complete the token fields.' }];
    if (op === 'save_record') {
      const normalized = normalizeVaultCard({
        title: body?.title,
        kind: body?.kind || 'details',
        scope: body?.scope,
        site: body?.site,
        fields: body?.fields,
      });
      if (!normalized) return [400, { ok: false, message: 'Invalid TEVault capture card definition.' }];
      const checked = validateVaultCardSubmission(normalized, body?.values);
      if (!checked.ok) return [400, { ok: false, message: checked.message }];
      body = { ...body, ...normalized, values: checked.values };
    }
    if (op === 'delete_record' && !clean(body?.ref, 64)) {
      return [400, { ok: false, message: 'Enter a TEVault record reference.' }];
    }
    const result = legacyCall
      ? await legacyCall(op === 'save_login' ? 'vault_save_login' : 'vault_list', op === 'save_login'
        ? { site: body.site.trim(), username: body.username, password: body.password, replace: body.replace === true } : {})
      : await nativeOperation(op, body || {}, options);
    if (!result?.ok) {
      if (result?.code === 'LOGIN_ALREADY_SAVED') {
        const conflictSite = (typeof result.site === 'string' && result.site) || (typeof body?.site === 'string' ? body.site.trim().toLowerCase() : '');
        const existingLabel = typeof result.label === 'string' && result.label ? result.label : '';
        const msg = conflictSite
          ? `A login is already saved on ${conflictSite}${existingLabel ? ` (${existingLabel})` : ''}. Logins are stored per site + account — enable "Replace existing login on this site" to update it.`
          : errors.LOGIN_ALREADY_SAVED[1];
        return [409, { ok: false, code: 'LOGIN_ALREADY_SAVED', ...(conflictSite ? { site: conflictSite } : {}), ...(existingLabel ? { existingLabel } : {}), message: msg }];
      }
      const refusal = errors[result?.code];
      return refusal ? [refusal[0], { ok: false, message: refusal[1] }] : unavailable(saving);
    }
    if (op === 'list') {
      if (!Array.isArray(result.sites)) return unavailable(false);
      const sites = publicSites(result);
      const querySite = normalizeVaultSite(body?.site);
      const siteAccounts = querySite
        ? (sites.find(s => s.site.toLowerCase() === querySite)?.accounts || [])
        : undefined;
      return [200, { ok: true, sites, ...(querySite ? { requestedSite: querySite, siteAccounts } : {}),
        logins: sites.flatMap(s => s.accounts.map(a => ({ site: s.site, ...a }))), cards: result.cards || [],
        tokens: result.tokens || [], records: result.records || [], policy: result.policy || {}, vaultScope: options.vaultScope || 'user', toolCount: TOOLS.length }];
    }
    if (op === 'save_login') return result.saved === true ? [200, { ok: true, login: { site: result.site || body.site, label: result.label || body.label || body.username } }] : unavailable(true);
    if (op === 'save_card') return [200, { ok: true, card: result.card }];
    if (op === 'save_token') return [200, { ok: true, token: result.token }];
    if (op === 'save_record') return [200, { ok: true, record: result.record }];
    if (op === 'policy') return [200, { ok: true, policy: result.policy }];
    return [200, { ok: true, removed: result.removed !== false }];
  } catch { return unavailable(saving); }
}

// Safe metadata listing of GitHub API keys and saved github.com accounts in TEVault (zero raw secrets).
export async function listVaultGithubCredentials(scope = {}) {
  const vaultDir = scope?.vaultDir || null;
  let tokens = [];
  let accounts = [];
  try {
    const meta = await withNative(vaultDir, async (vault) => encryptedMetadata(vault));
    tokens = (meta.tokens || []).filter((t) => {
      const s = String(t?.site || '').trim().toLowerCase();
      return s === 'github.com' || s === 'api.github.com' || s.endsWith('.github.com');
    });
  } catch {}
  try {
    accounts = await exactSiteAccounts('github.com', { vaultDir });
  } catch {}
  return { ok: true, tokens, accounts };
}

// Server-internal opaque lookup for a stored GitHub API key in TEVault. Never serialize the returned
// `token` to HTTP responses, harness-state.json, SSE events, or LLM transcripts.
export async function readVaultTokenSecret({ tokenId = '', label = '', site = 'github.com' } = {}, scope = {}) {
  const vaultDir = scope?.vaultDir || null;
  const wantedId = String(tokenId || '').trim();
  const wantedLabel = String(label || '').trim();
  const wantedSite = String(site || 'github.com').trim().toLowerCase();
  if (!wantedId && !wantedLabel) return { ok: false, code: 'TOKEN_SELECTOR_REQUIRED' };
  try {
    return await withNative(vaultDir, async (vault) => {
      const read = vault.store.read();
      if (!read.readable) return { ok: false, code: read.code || 'VAULT_UNREADABLE' };
      const entries = Object.entries(read.data?.serviceCredentials || {});
      const matchSite = (t) => {
        const s = String(t?.site || '').trim().toLowerCase();
        if (!wantedSite) return true;
        if (wantedSite === 'github.com') return s === 'github.com' || s === 'api.github.com';
        return s === wantedSite;
      };
      let found = null;
      if (wantedId) {
        const pair = entries.find(([id, t]) => id === wantedId && t?.key && matchSite(t));
        if (pair) found = pair;
      }
      if (!found && wantedLabel) {
        const pair = entries.find(([, t]) => t?.key && matchSite(t)
          && (String(t.label || t.name || '').trim().toLowerCase() === wantedLabel.toLowerCase()));
        if (pair) found = pair;
      }
      if (!found) return { ok: false, code: 'TOKEN_NOT_FOUND' };
      const [id, rec] = found;
      return {
        ok: true,
        id,
        site: rec.site || 'github.com',
        label: rec.label || rec.name || id,
        kind: rec.kind || 'access_token',
        token: String(rec.key),
        scopes: Array.isArray(rec.scopes) ? rec.scopes : [],
        githubLogin: rec.githubLogin || null,
        tokenKind: rec.tokenKind || null,
        verifiedRepo: rec.verifiedRepo || null,
        deployKeyId: Number.isSafeInteger(rec.deployKeyId) ? rec.deployKeyId : null,
        sourceTokenId: rec.sourceTokenId || null,
        sourceTokenLabel: rec.sourceTokenLabel || null,
      };
    });
  } catch {
    return { ok: false, code: 'VAULT_UNAVAILABLE' };
  }
}

const DEPLOY_KEY_PEM_RE = /^-----BEGIN (?:OPENSSH )?PRIVATE KEY-----[\r\n][\s\S]+[\r\n]-----END (?:OPENSSH )?PRIVATE KEY-----$/;

export async function saveVaultGithubToken({
  label,
  token,
  scopes = [],
  kind = 'access_token',
  tokenKind = null,
  deployKeyId = null,
  verifiedRepo = null,
  githubLogin = null,
  sourceTokenId = null,
  sourceTokenLabel = null,
} = {}, scope = {}) {
  const cleanLabel = typeof label === 'string' ? label.trim() : '';
  const rawToken = typeof token === 'string' ? token.trim() : '';
  const isDeployKey = kind === 'deploy_key' || tokenKind === 'deploy-key' || DEPLOY_KEY_PEM_RE.test(rawToken);
  if (!clean(cleanLabel, 80)) {
    return { ok: false, code: 'ARGUMENT_INVALID', message: 'Enter a valid TEVault key label.' };
  }
  if (isDeployKey) {
    if (!rawToken || rawToken.length > 8192 || rawToken.includes('\0') || !DEPLOY_KEY_PEM_RE.test(rawToken)) {
      return { ok: false, code: 'ARGUMENT_INVALID', message: 'Invalid GitHub deploy key material.' };
    }
  } else if (!clean(rawToken, 512)) {
    return { ok: false, code: 'ARGUMENT_INVALID', message: 'Enter a label and valid GitHub API key.' };
  }
  const storedKey = isDeployKey ? `${rawToken.replace(/\r\n/g, '\n')}\n` : rawToken;
  const effectiveKind = isDeployKey ? 'deploy_key' : 'access_token';
  const effectiveTokenKind = isDeployKey ? 'deploy-key' : (tokenKind ? String(tokenKind) : null);
  const vaultDir = scope?.vaultDir || null;
  try {
    return await withNative(vaultDir, async (vault) => {
      const id = `ui-${Buffer.from(`github.com\0${cleanLabel}`).toString('hex').slice(0, 96)}`;
      const updatedAt = Date.now();
      vault.store.transact((doc) => {
        (doc.serviceCredentials ||= {})[id] = {
          site: 'github.com',
          label: cleanLabel,
          name: cleanLabel,
          kind: effectiveKind,
          key: storedKey,
          scopes: Array.isArray(scopes) ? scopes : [],
          ...(effectiveTokenKind ? { tokenKind: effectiveTokenKind } : {}),
          ...(Number.isSafeInteger(deployKeyId) ? { deployKeyId } : {}),
          ...(verifiedRepo ? { verifiedRepo: String(verifiedRepo) } : {}),
          ...(githubLogin ? { githubLogin: String(githubLogin) } : {}),
          ...(sourceTokenId ? { sourceTokenId: String(sourceTokenId) } : {}),
          ...(sourceTokenLabel ? { sourceTokenLabel: String(sourceTokenLabel) } : {}),
          updatedAt,
        };
      });
      return {
        ok: true,
        token: {
          id,
          site: 'github.com',
          label: cleanLabel,
          kind: effectiveKind,
          ...(effectiveTokenKind ? { tokenKind: effectiveTokenKind } : {}),
          ...(Number.isSafeInteger(deployKeyId) ? { deployKeyId } : {}),
          ...(verifiedRepo ? { verifiedRepo: String(verifiedRepo) } : {}),
          ...(githubLogin ? { githubLogin: String(githubLogin) } : {}),
          ...(sourceTokenId ? { sourceTokenId: String(sourceTokenId) } : {}),
          ...(sourceTokenLabel ? { sourceTokenLabel: String(sourceTokenLabel) } : {}),
          scopes: Array.isArray(scopes) ? scopes : [],
          updatedAt,
          present: true,
        },
      };
    });
  } catch {
    return { ok: false, code: 'VAULT_UNAVAILABLE', message: 'Could not save GitHub API key into TEVault.' };
  }
}

export async function findVaultMirrorDeployKey(repository, scope = {}) {
  const wanted = String(repository || '').trim().toLowerCase();
  if (!wanted) return { ok: false, code: 'MIRROR_REPO_REQUIRED' };
  const vaultDir = scope?.vaultDir || null;
  try {
    return await withNative(vaultDir, async (vault) => {
      const read = vault.store.read();
      if (!read.readable) return { ok: false, code: read.code || 'VAULT_UNREADABLE' };
      const entries = Object.entries(read.data?.serviceCredentials || {});
      const pair = entries.find(([, rec]) => {
        if (!rec?.key) return false;
        const s = String(rec.site || '').trim().toLowerCase();
        if (s !== 'github.com' && s !== 'api.github.com') return false;
        const isDk = rec.kind === 'deploy_key' || rec.tokenKind === 'deploy-key';
        return isDk && String(rec.verifiedRepo || '').trim().toLowerCase() === wanted;
      });
      if (!pair) return { ok: false, code: 'TOKEN_NOT_FOUND' };
      const [id, rec] = pair;
      return {
        ok: true,
        id,
        site: rec.site || 'github.com',
        label: rec.label || rec.name || id,
        kind: rec.kind || 'deploy_key',
        tokenKind: 'deploy-key',
        token: String(rec.key),
        deployKeyId: Number.isSafeInteger(rec.deployKeyId) ? rec.deployKeyId : null,
        verifiedRepo: rec.verifiedRepo || null,
        githubLogin: rec.githubLogin || null,
        sourceTokenId: rec.sourceTokenId || null,
        sourceTokenLabel: rec.sourceTokenLabel || null,
      };
    });
  } catch {
    return { ok: false, code: 'VAULT_UNAVAILABLE' };
  }
}

export async function recordVaultTokenVerification({ tokenId, githubLogin, tokenKind, verifiedRepo, deployKeyId = null } = {}, scope = {}) {
  if (!tokenId) return { ok: false };
  const vaultDir = scope?.vaultDir || null;
  try {
    return await withNative(vaultDir, async (vault) => {
      let updated = false;
      vault.store.transact((doc) => {
        const rec = doc.serviceCredentials?.[tokenId];
        if (!rec) return;
        if (githubLogin) rec.githubLogin = String(githubLogin);
        if (tokenKind) rec.tokenKind = String(tokenKind);
        if (verifiedRepo) rec.verifiedRepo = String(verifiedRepo);
        if (Number.isSafeInteger(deployKeyId)) rec.deployKeyId = deployKeyId;
        rec.verifiedAt = Date.now();
        updated = true;
      });
      return { ok: updated };
    });
  } catch {
    return { ok: false };
  }
}
