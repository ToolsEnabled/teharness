// Opaque Agent-Initiated OAuth 2.1 PKCE + DCR & Authenticated MCP Proxy inside TEVault.
// Preserves D2157: agents can NEVER steer vault_sign_in onto an OAuth URL; instead they call
// vault_oauth_connect which pins (origin, scopes, auto_fund_cents) out-of-band through spend-policy.js
// (requiring standing allowlist OR 1-tap owner approval), keeps PKCE code_verifier, client_secret,
// access_token, and refresh_token strictly inside encrypted vault.enc, and exposes ONLY an opaque handle.
import crypto from 'node:crypto';
import http from 'node:http';
import { normalizeOrigin, normalizeScopes, authorizeSpendOrOAuth } from './spend-policy.js';

export async function startLoopbackOAuthServer({ stateNonce, timeoutMs = 120000 } = {}) {
  let resolveCode;
  let rejectCode;
  const waitForCallback = new Promise((res, rej) => { resolveCode = res; rejectCode = rej; });
  let closed = false;
  let timer = null;

  const server = http.createServer((req, res) => {
    try {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      if (u.pathname !== '/oauth/callback') {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      const err = u.searchParams.get('error');
      const code = u.searchParams.get('code');
      const state = u.searchParams.get('state');
      if (err) {
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body><h2>Authorization declined</h2><p>You may close this tab.</p></body></html>');
        closeNow();
        rejectCode(Object.assign(new Error(`oauth error: ${err}`), { code: 'OAUTH_ACCESS_DENIED' }));
        return;
      }
      if (!code || !state || state !== stateNonce) {
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body><h2>Invalid OAuth state</h2></body></html>');
        closeNow();
        rejectCode(Object.assign(new Error('oauth state mismatch'), { code: 'OAUTH_STATE_MISMATCH' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end('<!doctype html><html><body><h2>Connected to TEVault</h2><p>Tokens are sealed in your encrypted vault. You may close this tab.</p></body></html>');
      closeNow();
      resolveCode({ code, state });
    } catch (e) {
      res.writeHead(500);
      res.end('error');
      closeNow();
      rejectCode(e);
    }
  });

  function closeNow() {
    if (closed) return;
    closed = true;
    if (timer) clearTimeout(timer);
    try { server.close(); } catch {}
  }

  await new Promise((res, rej) => {
    server.once('error', rej);
    server.listen(0, '127.0.0.1', () => res());
  });
  const port = server.address().port;
  const redirectUri = `http://127.0.0.1:${port}/oauth/callback`;
  timer = setTimeout(() => {
    closeNow();
    rejectCode(Object.assign(new Error('oauth loopback callback timed out'), { code: 'OAUTH_CALLBACK_TIMEOUT' }));
  }, Math.max(1000, Math.min(timeoutMs, 300000)));
  timer.unref?.();

  return { redirectUri, port, waitForCallback, close: closeNow };
}

export function createPkcePair() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
  return { verifier, challenge, method: 'S256' };
}

export function opaqueOAuthHandle(origin, accountLabel = 'default', scopes = []) {
  const digest = crypto.createHash('sha256')
    .update(JSON.stringify([origin, String(accountLabel || 'default').toLowerCase(), normalizeScopes(scopes)]))
    .digest('hex')
    .slice(0, 24);
  return `oauth_${digest}`;
}

async function fetchJsonChecked(url, init = {}, { fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(url, { ...init, signal: controller.signal });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { ok: res.ok, status: res.status, headers: res.headers, text, json };
  } finally {
    clearTimeout(timer);
  }
}

export async function discoverOAuthMetadata(serverUrl, { fetchImpl = fetch, allowLoopback = false } = {}) {
  const origin = normalizeOrigin(serverUrl, { allowLoopback });
  if (!origin) throw Object.assign(new Error('invalid server_url'), { code: 'URL_INVALID' });

  const prm = await fetchJsonChecked(`${origin}/.well-known/oauth-protected-resource`, { method: 'GET', headers: { accept: 'application/json' } }, { fetchImpl });
  let authServerOrigin = origin;
  if (prm.ok && Array.isArray(prm.json?.authorization_servers) && prm.json.authorization_servers[0]) {
    const candidate = normalizeOrigin(prm.json.authorization_servers[0], { allowLoopback });
    if (candidate) authServerOrigin = candidate;
  }

  const asm = await fetchJsonChecked(`${authServerOrigin}/.well-known/oauth-authorization-server`, { method: 'GET', headers: { accept: 'application/json' } }, { fetchImpl });
  if (!asm.ok || !asm.json?.authorization_endpoint || !asm.json?.token_endpoint) {
    throw Object.assign(new Error('oauth discovery unavailable'), { code: 'OAUTH_DISCOVERY_FAILED' });
  }

  // Pin endpoints to validated origins (never allow open-redirect downgrade to HTTP)
  const authEpOrigin = normalizeOrigin(asm.json.authorization_endpoint, { allowLoopback });
  const tokEpOrigin = normalizeOrigin(asm.json.token_endpoint, { allowLoopback });
  if (!authEpOrigin || !tokEpOrigin) {
    throw Object.assign(new Error('oauth endpoints invalid'), { code: 'OAUTH_DISCOVERY_FAILED' });
  }

  return {
    origin,
    resourceUrl: prm.json?.resource || serverUrl,
    authorizationEndpoint: asm.json.authorization_endpoint,
    tokenEndpoint: asm.json.token_endpoint,
    registrationEndpoint: asm.json.registration_endpoint || null,
    scopesSupported: normalizeScopes(asm.json.scopes_supported || prm.json?.scopes_supported || []),
  };
}

export async function registerOAuthClient(registrationEndpoint, { clientName = 'TEVault Opaque Agent', redirectUri, fetchImpl = fetch } = {}) {
  if (!registrationEndpoint) throw Object.assign(new Error('missing registration_endpoint'), { code: 'OAUTH_REGISTRATION_UNAVAILABLE' });
  const reg = await fetchJsonChecked(registrationEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      client_name: String(clientName).slice(0, 80),
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  }, { fetchImpl });
  if (!reg.ok || typeof reg.json?.client_id !== 'string' || !reg.json.client_id) {
    throw Object.assign(new Error('oauth dynamic client registration failed'), { code: 'OAUTH_REGISTRATION_FAILED' });
  }
  return {
    clientId: reg.json.client_id,
    clientSecret: typeof reg.json.client_secret === 'string' ? reg.json.client_secret : null,
  };
}

export async function exchangeAuthorizationCode({ tokenEndpoint, clientId, clientSecret = null, code, redirectUri, codeVerifier, resourceUrl = null, fetchImpl = fetch }) {
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: clientId,
    code,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
  });
  if (clientSecret) form.set('client_secret', clientSecret);
  if (resourceUrl) form.set('resource', resourceUrl);
  const res = await fetchJsonChecked(tokenEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form.toString(),
  }, { fetchImpl });
  if (!res.ok || typeof res.json?.access_token !== 'string' || !res.json.access_token) {
    throw Object.assign(new Error('oauth token exchange failed'), { code: 'OAUTH_TOKEN_EXCHANGE_FAILED' });
  }
  const expiresIn = Number(res.json.expires_in || 3600);
  return {
    accessToken: res.json.access_token,
    refreshToken: typeof res.json.refresh_token === 'string' ? res.json.refresh_token : null,
    scope: typeof res.json.scope === 'string' ? res.json.scope : '',
    expiresAt: Date.now() + Math.max(60, Math.min(expiresIn, 86400 * 30)) * 1000,
  };
}

export async function refreshOAuthRecord(store, handle, { fetchImpl = fetch } = {}) {
  const snap = store.read();
  if (!snap.readable) throw Object.assign(new Error('vault unreadable'), { code: 'STORE_UNREADABLE' });
  const rec = snap.data?.serviceCredentials?.[handle];
  if (!rec || rec.kind !== 'oauth_mcp' || !rec.refreshToken || !rec.tokenEndpoint || !rec.clientId) {
    return null;
  }
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: rec.clientId,
    refresh_token: rec.refreshToken,
  });
  if (rec.clientSecret) form.set('client_secret', rec.clientSecret);
  const res = await fetchJsonChecked(rec.tokenEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form.toString(),
  }, { fetchImpl });
  if (!res.ok || typeof res.json?.access_token !== 'string') {
    throw Object.assign(new Error('oauth token refresh failed'), { code: 'OAUTH_REFRESH_FAILED' });
  }
  const expiresIn = Number(res.json.expires_in || 3600);
  const updated = {
    accessToken: res.json.access_token,
    refreshToken: typeof res.json.refresh_token === 'string' ? res.json.refresh_token : rec.refreshToken,
    expiresAt: Date.now() + Math.max(60, Math.min(expiresIn, 86400 * 30)) * 1000,
  };
  store.transact(doc => {
    const cur = doc.serviceCredentials?.[handle];
    if (!cur) return { save: false };
    doc.serviceCredentials[handle] = {
      ...cur,
      key: updated.accessToken,
      refreshToken: updated.refreshToken,
      expiresAt: updated.expiresAt,
      updatedAt: Date.now(),
    };
  });
  return updated;
}

export async function runOpaqueOAuthConnect({
  home,
  store,
  args = {},
  env = process.env,
  fetchImpl = fetch,
  authorizeCodeProvider = null,
  openAuthorizeUrl = null,
}) {
  const allowLoopback = env?.TEVAULT_ALLOW_LOOPBACK_ORIGINS === '1' || args._allow_loopback === true;
  const serverUrl = String(args.server_url || '').trim();
  const origin = normalizeOrigin(serverUrl, { allowLoopback });
  if (!origin) throw Object.assign(new Error('invalid server_url'), { code: 'URL_INVALID' });

  const requestedScopes = normalizeScopes(args.scopes || ['mcp:tools', 'workspace:work']);
  const autoFundCents = Number.isInteger(args.auto_fund_cents) ? args.auto_fund_cents : 0;
  const accountLabel = typeof args.account === 'string' && args.account.trim() ? args.account.trim() : 'default';
  const handle = opaqueOAuthHandle(origin, accountLabel, requestedScopes);

  // Reuse an existing non-expired opaque handle if present and caller didn't force reconnect
  const snapBefore = store.read();
  const existing = snapBefore.readable ? snapBefore.data?.serviceCredentials?.[handle] : null;
  if (existing && existing.kind === 'oauth_mcp' && existing.key && existing.origin === origin && args.force_reconnect !== true) {
    if (!existing.expiresAt || existing.expiresAt > Date.now() + 60000) {
      return {
        ok: true,
        code: 'OK',
        state: 'connected',
        reused: true,
        handle,
        site: new URL(origin).hostname,
        origin,
        scopes: normalizeScopes(existing.scopes || requestedScopes),
        mcp_endpoint: existing.mcpEndpoint,
        expires_at: existing.expiresAt ? new Date(existing.expiresAt).toISOString() : null,
        secret_exposed: false,
        next_action: 'use_vault_mcp_call',
      };
    }
  }

  // Gate EVERY OAuth connect & optional spend through spend-policy.js (never bypasses D2157!).
  const authz = await authorizeSpendOrOAuth(home, {
    kind: autoFundCents > 0 ? 'spend_and_oauth' : 'oauth_connect',
    origin,
    amountCents: autoFundCents,
    currency: 'usd',
    scopes: requestedScopes,
    cardRef: args.card_ref || null,
    approvalId: args.approval_id || null,
    purpose: args.purpose || `Connect opaque OAuth MCP to ${new URL(origin).hostname}`,
  }, env, { allowLoopback, fetchImpl });

  if (!authz.allowed) {
    return {
      ok: authz.state === 'approval_pending',
      code: authz.code,
      state: authz.state,
      site: new URL(origin).hostname,
      origin,
      scopes: requestedScopes,
      amount_cents: autoFundCents,
      ...(authz.approval ? { approval_id: authz.approval.approvalId, expires_at: authz.approval.expiresAt } : {}),
      next_action: authz.state === 'approval_pending' ? 'wait_for_owner_approval' : 'fix_arguments',
    };
  }

  // Policy or 1-tap owner approval succeeded! Run RFC 9728/8414 discovery + DCR + PKCE.
  const meta = await discoverOAuthMetadata(serverUrl, { fetchImpl, allowLoopback });
  const pkce = createPkcePair();
  const stateNonce = crypto.randomBytes(16).toString('base64url');

  // Optional real loopback OAuth consent capture inside TEVault (never exposes ?code= or code_verifier to agent!)
  const useLoopback = args.use_loopback_callback === true || (!args.authorization_code && typeof openAuthorizeUrl === 'function' && !authorizeCodeProvider);
  let loopback = null;
  let redirectUri = typeof args.redirect_uri === 'string' && args.redirect_uri.trim()
    ? args.redirect_uri.trim()
    : 'http://127.0.0.1:0/oauth/callback';
  if (useLoopback) {
    loopback = await startLoopbackOAuthServer({
      stateNonce,
      timeoutMs: Number.isInteger(args.callback_timeout_ms) ? args.callback_timeout_ms : 120000,
    });
    redirectUri = loopback.redirectUri;
  }

  let reg;
  let authCode = typeof args.authorization_code === 'string' && args.authorization_code.trim() ? args.authorization_code.trim() : null;
  try {
    reg = await registerOAuthClient(meta.registrationEndpoint, {
      clientName: args.client_name || 'TEVault Opaque Agent',
      redirectUri,
      fetchImpl,
    });

    const authUrl = new URL(meta.authorizationEndpoint);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', reg.clientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('code_challenge', pkce.challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('state', stateNonce);
    if (requestedScopes.length) authUrl.searchParams.set('scope', requestedScopes.join(' '));
    if (meta.resourceUrl) authUrl.searchParams.set('resource', meta.resourceUrl);

    if (!authCode && loopback) {
      if (typeof openAuthorizeUrl === 'function') {
        await openAuthorizeUrl({ authorizeUrl: authUrl.toString(), redirectUri, origin, scopes: requestedScopes });
      }
      const cbRes = await loopback.waitForCallback;
      authCode = cbRes?.code || null;
    } else if (!authCode && typeof authorizeCodeProvider === 'function') {
      const res = await authorizeCodeProvider({
        authorizeUrl: authUrl.toString(),
        origin,
        clientId: reg.clientId,
        redirectUri,
        state: stateNonce,
        scopes: requestedScopes,
      });
      if (res?.state && res.state !== stateNonce) {
        throw Object.assign(new Error('oauth state mismatch'), { code: 'OAUTH_STATE_MISMATCH' });
      }
      authCode = res?.code || null;
    }
  } finally {
    loopback?.close();
  }

  // If no automated code exchange provider (interactive browser handoff), persist pending PKCE inside vault.enc
  // so code_verifier NEVER leaves TEVault, and return authorization_url for the owner's inline browser.
  if (!authCode) {
    const pendingId = 'opk_' + crypto.randomBytes(12).toString('hex');
    store.transact(doc => {
      doc.pendingOAuth ??= {};
      doc.pendingOAuth[pendingId] = {
        pendingId,
        handle,
        origin,
        site: new URL(origin).hostname,
        account: accountLabel,
        scopes: requestedScopes,
        mcpEndpoint: meta.resourceUrl || serverUrl,
        tokenEndpoint: meta.tokenEndpoint,
        clientId: reg.clientId,
        clientSecret: reg.clientSecret,
        redirectUri,
        codeVerifier: pkce.verifier,
        stateNonce,
        grantId: authz.grantId || null,
        createdAt: Date.now(),
        expiresAt: Date.now() + 10 * 60 * 1000,
      };
    });
    return {
      ok: true,
      code: 'OAUTH_AUTHORIZE_READY',
      state: 'authorize_pending',
      pending_id: pendingId,
      handle,
      site: new URL(origin).hostname,
      origin,
      scopes: requestedScopes,
      grant_id: authz.grantId || null,
      secret_exposed: false,
      next_action: 'complete_oauth_callback',
    };
  }

  const tokens = await exchangeAuthorizationCode({
    tokenEndpoint: meta.tokenEndpoint,
    clientId: reg.clientId,
    clientSecret: reg.clientSecret,
    code: authCode,
    redirectUri,
    codeVerifier: pkce.verifier,
    resourceUrl: meta.resourceUrl,
    fetchImpl,
  });

  store.transact(doc => {
    doc.serviceCredentials ??= {};
    doc.serviceCredentials[handle] = {
      site: new URL(origin).hostname,
      origin,
      account: accountLabel,
      name: handle,
      kind: 'oauth_mcp',
      key: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      clientId: reg.clientId,
      clientSecret: reg.clientSecret,
      tokenEndpoint: meta.tokenEndpoint,
      mcpEndpoint: meta.resourceUrl || serverUrl,
      scopes: tokens.scope ? normalizeScopes(tokens.scope.split(/\s+/)) : requestedScopes,
      expiresAt: tokens.expiresAt,
      grantId: authz.grantId || null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
  });

  return {
    ok: true,
    code: 'OK',
    state: 'connected',
    reused: false,
    handle,
    site: new URL(origin).hostname,
    origin,
    scopes: tokens.scope ? normalizeScopes(tokens.scope.split(/\s+/)) : requestedScopes,
    mcp_endpoint: meta.resourceUrl || serverUrl,
    expires_at: new Date(tokens.expiresAt).toISOString(),
    grant_id: authz.grantId || null,
    secret_exposed: false,
    next_action: 'use_vault_mcp_call',
  };
}

export async function runOpaqueMcpCall({ store, args = {}, env = process.env, fetchImpl = fetch }) {
  const handle = String(args.handle || '').trim();
  if (!/^(?:oauth_[a-f0-9]{24}|named-[a-f0-9]{64})$/.test(handle)) {
    throw Object.assign(new Error('invalid opaque handle'), { code: 'ARGUMENT_INVALID' });
  }
  const snap = store.read();
  if (!snap.readable) throw Object.assign(new Error('vault unreadable'), { code: 'STORE_UNREADABLE' });
  let rec = snap.data?.serviceCredentials?.[handle];
  if (!rec || !rec.key) throw Object.assign(new Error('opaque handle not found'), { code: 'NO_RECORD' });

  const endpoint = String(args.endpoint || rec.mcpEndpoint || '').trim();
  const allowLoopback = env?.TEVAULT_ALLOW_LOOPBACK_ORIGINS === '1' || args._allow_loopback === true;
  const epOrigin = normalizeOrigin(endpoint, { allowLoopback });
  if (!epOrigin) throw Object.assign(new Error('invalid MCP endpoint'), { code: 'URL_INVALID' });
  if (rec.origin && epOrigin !== rec.origin) {
    throw Object.assign(new Error('endpoint origin mismatch for opaque handle'), { code: 'URL_OUTSIDE_SITE' });
  }

  let accessToken = rec.key;
  if (rec.kind === 'oauth_mcp' && rec.expiresAt && rec.expiresAt <= Date.now() + 30000 && rec.refreshToken) {
    const refreshed = await refreshOAuthRecord(store, handle, { fetchImpl });
    if (refreshed?.accessToken) accessToken = refreshed.accessToken;
  }

  const rpcMethod = typeof args.method === 'string' && args.method.trim()
    ? args.method.trim()
    : 'tools/call';
  const rpcParams = rpcMethod === 'tools/call'
    ? { name: String(args.tool_name || '').trim(), arguments: (args.arguments && typeof args.arguments === 'object') ? args.arguments : {} }
    : ((args.params && typeof args.params === 'object') ? args.params : {});
  if (rpcMethod === 'tools/call' && !rpcParams.name) {
    throw Object.assign(new Error('tool_name required for tools/call'), { code: 'ARGUMENT_INVALID' });
  }

  const rpcReq = { jsonrpc: '2.0', id: args.rpc_id ?? 1, method: rpcMethod, params: rpcParams };
  let res = await fetchJsonChecked(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(rpcReq),
  }, { fetchImpl, timeoutMs: Number.isInteger(args.timeout_ms) ? Math.max(2000, Math.min(args.timeout_ms, 60000)) : 30000 });

  // One automatic opaque refresh retry on 401
  if (res.status === 401 && rec.kind === 'oauth_mcp' && rec.refreshToken) {
    const refreshed = await refreshOAuthRecord(store, handle, { fetchImpl });
    if (refreshed?.accessToken) {
      accessToken = refreshed.accessToken;
      res = await fetchJsonChecked(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify(rpcReq),
      }, { fetchImpl, timeoutMs: 30000 });
    }
  }

  return {
    ok: res.ok && !res.json?.error,
    code: res.ok ? (res.json?.error ? 'MCP_RPC_ERROR' : 'OK') : `HTTP_${res.status}`,
    handle,
    site: rec.site,
    http_status: res.status,
    mcp_result: res.json?.result ?? null,
    ...(res.json?.error ? { mcp_error: { code: res.json.error.code, message: String(res.json.error.message || '').slice(0, 300) } } : {}),
    secret_exposed: false,
  };
}
