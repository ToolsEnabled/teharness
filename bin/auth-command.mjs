// `teharness auth`: operator sign-in for a hub (server/lib/operator-auth.mjs).
//
//   teharness auth status     [--url <hub> | --port <n>]   sign-in mode, transition deadline, programs still calling without a token
//   teharness auth login-url  [--url <hub> | --port <n>] [--ssh <host> --remote-port <n>]
//                                                          one-time address that signs a browser in (valid 2 minutes, once)
//   teharness auth enforce    [--url <hub> | --port <n>]   end the transition now: every /api request needs a credential
//   teharness auth token      [--url <hub> | --port <n>]   print this computer's hub token for another TEHarness program
//                                                          (used over SSH by `teharness tui --ssh`); it is a secret
import { formatHubUrl, resolveHarnessStateDir } from '../server/teharness-server.mjs';
import {
  bearer, candidateOperatorTokens, chooseOperatorToken, fetchWorkspaceAdminToken, readOperatorToken, saveHubCredential, tokenFingerprint, verifyHubHoldsToken,
} from '../server/lib/operator-auth.mjs';
import { fetchRemoteOperatorToken, validatePortNumber } from '../server/lib/remote-tui.mjs';

const USAGE = 'Usage: teharness auth <status|login-url|enforce|token> [--url <hub>] [--port <n>] [--ssh <host> --remote-port <n>] [--json]';

function parse(argv) {
  const opts = { sub: argv[0], json: false };
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) throw new Error(`${arg} needs a value. ${USAGE}`);
      i += 1;
      return next;
    };
    if (arg === '--url') opts.url = value();
    else if (arg === '--port' || arg === '-p') opts.port = validatePortNumber(value());
    else if (arg === '--ssh') opts.ssh = value();
    else if (arg === '--remote-port') opts.remotePort = validatePortNumber(value());
    else if (arg === '--json') opts.json = true;
    else throw new Error(`Unknown option ${arg}. ${USAGE}`);
  }
  return opts;
}

async function health(baseUrl) {
  try {
    const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(2000), redirect: 'manual' });
    if (!res.ok) { await res.body?.cancel(); return null; }
    const data = await res.json();
    return data?.ok === true && data.service === 'teharness' ? data : null;
  } catch {
    return null;
  }
}

/** The token for `baseUrl` that this program can read, matched by the hub's published fingerprint. */
async function localToken(baseUrl, hub, credentialKeys = []) {
  const candidates = candidateOperatorTokens(baseUrl, { stateDir: resolveHarnessStateDir(), credentialKeys });
  if (hub) return chooseOperatorToken(candidates, hub)?.token || null;
  // The hub is not answering: a registered or same-folder token is still this computer's best answer.
  return candidates.find(row => row.source === 'registry' || row.source === 'state')?.token || null;
}

function isLoopbackHubUrl(url) {
  try {
    const host = new URL(url).hostname;
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch { return false; }
}

export async function runAuthCommand(argv) {
  let opts;
  try { opts = parse(argv); } catch (err) { console.error(`[teharness auth] ${err.message}`); return 2; }
  if (!['status', 'login-url', 'enforce', 'token'].includes(opts.sub)) {
    console.error(USAGE);
    return 2;
  }
  const port = opts.port ?? Number(process.env.TEHARNESS_PORT || 45280);
  const envUrl = opts.port === undefined ? (process.env.TEHARNESS_HUB_URL || process.env.TEHARNESS_URL || '') : '';
  const baseUrl = String(opts.url || envUrl || formatHubUrl('127.0.0.1', port)).replace(/\/+$/, '');
  const hub = await health(baseUrl);

  if (opts.sub === 'token') {
    // Only local files are read: this never fetches a token from anywhere.
    const token = await localToken(baseUrl, hub);
    if (!token) {
      console.error(`[teharness auth] No operator token for the hub at ${baseUrl} is readable by this OS user.`);
      return 1;
    }
    process.stdout.write(`${token}\n`);
    return 0;
  }

  if (!hub) {
    console.error(`[teharness auth] No TEHarness hub answers at ${baseUrl}.`);
    return 1;
  }
  if (!hub.operatorAuth) {
    console.error(`[teharness auth] The hub at ${baseUrl} predates operator sign-in; nothing to do.`);
    return 1;
  }
  const credentialKeys = opts.ssh ? [`ssh:${opts.ssh}:${opts.remotePort ?? 45280}`] : [];
  let token = await localToken(baseUrl, hub, credentialKeys);
  if (!token && opts.ssh) {
    const fetched = await fetchRemoteOperatorToken({ sshHost: opts.ssh, remotePort: opts.remotePort ?? 45280 });
    if (tokenFingerprint(fetched) !== hub.operatorAuth.fingerprint) {
      console.error('[teharness auth] The token read over SSH belongs to a different hub than the one at this address.');
      return 1;
    }
    saveHubCredential(resolveHarnessStateDir(), credentialKeys[0], fetched);
    token = fetched;
  }
  if (!token && opts.sub !== 'status') {
    console.error(`[teharness auth] No operator token for ${baseUrl} is readable here. On the hub's computer run \`teharness auth ${opts.sub}\`, `
      + 'or pass --ssh <host> --remote-port <port> to read it over SSH.');
    return 1;
  }
  // Send the token only to a server that proves it already holds it (not to whatever took over the port).
  if (token && !(await verifyHubHoldsToken(baseUrl, token))) {
    console.error(`[teharness auth] The server at ${baseUrl} did not prove it holds this hub's token; nothing was sent.`);
    return 1;
  }
  const call = async (route, method = 'GET', extraHeaders = {}) => {
    // Never follow a redirect on a request carrying the workspace-admin credential:
    // a 3xx could forward the custom header to another origin.
    const res = await fetch(`${baseUrl}${route}`, { method, headers: { ...bearer(token), ...extraHeaders }, redirect: 'manual', signal: AbortSignal.timeout(8000) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) throw new Error(data.message || data.error || `HTTP ${res.status}`);
    return data;
  };
  try {
    if (opts.sub === 'login-url') {
      // Present the workspace-admin credential when available so the browser session
      // carries workspace-admin authority (global:D192); without it the session is
      // operator-only and cannot create workspaces. The credential is fetched from
      // the hub's in-memory store over an operator-token-authenticated endpoint and
      // belongs to this computer's hub, so it is sent only to a loopback hub.
      // Bind the credential to its destination: only send it when the bearer in
      // use is exactly this computer's state-folder operator token, on a loopback URL.
      const adminToken = (isLoopbackHubUrl(baseUrl) && token === readOperatorToken(resolveHarnessStateDir()))
        ? (String(process.env.TEHARNESS_WORKSPACE_ADMIN_TOKEN || '').trim()
          || await fetchWorkspaceAdminToken(baseUrl, token) || '')
        : '';
      const data = await call('/api/operator/login-code', 'POST',
        adminToken ? { 'x-teharness-workspace-admin': adminToken } : {});
      if (opts.json) console.log(JSON.stringify({ ok: true, url: data.url, expiresInSec: data.expiresInSec }));
      else console.log(data.url);
      return 0;
    }
    if (opts.sub === 'enforce') {
      const data = await call('/api/operator/enforce', 'POST');
      if (opts.json) console.log(JSON.stringify({ ok: true, operatorAuth: data.operatorAuth }));
      else console.log(`Operator sign-in is now required at ${baseUrl}.`);
      return 0;
    }
    // status
    if (!token) {
      const summary = { mode: hub.operatorAuth.mode, fingerprint: hub.operatorAuth.fingerprint, detail: 'no token readable here' };
      console.log(opts.json ? JSON.stringify({ ok: true, operatorAuth: summary }) : `Sign-in: ${summary.mode} (no operator token readable here for details)`);
      return 0;
    }
    const { operatorAuth } = await call('/api/operator/auth');
    if (opts.json) {
      console.log(JSON.stringify({ ok: true, operatorAuth }));
      return 0;
    }
    console.log(`Sign-in: ${operatorAuth.mode}${operatorAuth.transitionUntil ? ` until ${operatorAuth.transitionUntil}` : ''}`);
    console.log(`Browser sessions: ${operatorAuth.sessions}`);
    const legacy = operatorAuth.legacy || {};
    if (legacy.count) {
      console.log(`Requests without a credential since this hub started: ${legacy.count} (last ${legacy.lastSeenAt})`);
      for (const [client, n] of Object.entries(legacy.clients || {})) console.log(`  ${n}  ${client}`);
      for (const [route, n] of Object.entries(legacy.routes || {}).slice(0, 8)) console.log(`  ${n}  ${route}`);
      console.log('Restart those programs from this release, then run `teharness auth enforce`.');
    } else if (operatorAuth.mode === 'transition') {
      console.log('No program has called without a credential since this hub started. `teharness auth enforce` ends the transition.');
    }
    return 0;
  } catch (err) {
    console.error(`[teharness auth] ${err.message}`);
    return 1;
  }
}
