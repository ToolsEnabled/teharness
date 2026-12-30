// CLI subcommand: `teharness workspace <list|policy|sync-knowledge>`
// Inspects and controls per-workspace sharing vs. isolation policy & scoped Knowledge sync.
import { resolveHarnessStateDir } from '../server/teharness-server.mjs';
import { fetchWorkspaceAdminToken, hubAuthHeaders, readOperatorToken } from '../server/lib/operator-auth.mjs';
import { resolveWorkspacePolicy } from '../server/lib/workspace-policy.mjs';

function printUsage() {
  console.log(`Usage:
  teharness workspace list [--url <http-url>] [--json]
  teharness workspace policy <workspace-id> [options] [--url <http-url>] [--json]
  teharness workspace sync-knowledge <workspace-id> [--url <http-url>] [--json]

Policy options:
  --preset <easy-access|balanced|strict>
  --knowledge <host|synced|isolated>
  --sync-projects <slug1,slug2,...>
  --inherit-global-rules <on|off>
  --vault <shared|workspace|off>
  --computer-cards <auto|microvm|host-isolated|off>
  --folders <open|workspace>
  --computers <shared|workspace|local>
  --board <shared|workspace>
  --host-mcps <shared|workspace>
  --passkey <inherit|on|off>`);
}

function defaultHubUrl(urlArg) {
  if (urlArg) return urlArg.replace(/\/+$/, '');
  const envUrl = process.env.TEHARNESS_HUB_URL || process.env.TEHARNESS_URL || '';
  if (envUrl) return envUrl.replace(/\/+$/, '');
  const port = process.env.TEHARNESS_PORT || '45280';
  return `http://127.0.0.1:${port}`;
}

function isLoopbackHubUrl(url) {
  try {
    const host = new URL(url).hostname;
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch { return false; }
}

async function apiJson(baseUrl, method, apiPath, body = undefined, stateDir = null) {
  const headers = await hubAuthHeaders(baseUrl, { stateDir: stateDir || resolveHarnessStateDir() });
  // Workspace mutations need the workspace-admin credential. It is sent only on the two
  // workspace-definition mutation pairs (POST /api/workspaces, PATCH /api/workspaces/:id)
  // to a verified hub, taken from the operator's environment or fetched from the hub's
  // in-memory credential over an operator-token-authenticated endpoint; agents never
  // get it. The credential belongs to this computer's hub, so it is sent only to a
  // loopback hub — never to a remote hub. Redirects are manual so the header can
  // never be forwarded to a different destination.
  const isWorkspaceMutation = (method === 'POST' && apiPath === '/api/workspaces')
    || (method === 'PATCH' && /^\/api\/workspaces\/[a-zA-Z0-9_-]+$/.test(apiPath));
  // Bind the credential to its destination: only send it when the bearer in use
  // is exactly this computer's state-folder operator token (the hub holding that
  // token is this computer's hub), on a loopback URL.
  const localToken = readOperatorToken(stateDir || resolveHarnessStateDir());
  const adminToken = (isWorkspaceMutation && isLoopbackHubUrl(baseUrl) && localToken && headers.authorization === `Bearer ${localToken}`)
    ? (String(process.env.TEHARNESS_WORKSPACE_ADMIN_TOKEN || '').trim()
      || await fetchWorkspaceAdminToken(baseUrl, localToken) || '')
    : '';
  if (adminToken && isWorkspaceMutation && headers.authorization)
    headers['x-teharness-workspace-admin'] = adminToken;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${baseUrl}${apiPath}`, {
    method,
    headers,
    redirect: 'manual',
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch {}
  if (!res.ok) {
    throw new Error(parsed?.message || parsed?.error || `HTTP ${res.status}`);
  }
  return parsed;
}

export async function runWorkspaceCommand(argv = []) {
  const sub = argv[0];
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    printUsage();
    return 0;
  }
  let urlArg = null;
  let asJson = false;
  let stateDir = process.env.TEHARNESS_STATE_DIR || resolveHarnessStateDir();
  const positional = [];
  const opts = {};

  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') asJson = true;
    else if (a === '--url' && argv[i + 1]) urlArg = argv[++i];
    else if (a === '--state-dir' && argv[i + 1]) stateDir = argv[++i];
    else if (a === '--preset' && argv[i + 1]) opts.preset = argv[++i];
    else if (a === '--knowledge' && argv[i + 1]) opts.knowledgeMode = argv[++i];
    else if (a === '--sync-projects' && argv[i + 1]) opts.knowledgeSyncProjects = argv[++i];
    else if (a === '--inherit-global-rules' && argv[i + 1]) opts.knowledgeInheritGlobalRules = ['on', 'true', '1', 'yes'].includes(argv[++i].toLowerCase());
    else if (a === '--vault' && argv[i + 1]) opts.vaultScope = argv[++i];
    else if (a === '--computer-cards' && argv[i + 1]) opts.computerCardIsolation = argv[++i];
    else if (a === '--folders' && argv[i + 1]) opts.folderAccess = argv[++i];
    else if (a === '--computers' && argv[i + 1]) opts.crossComputerAccess = argv[++i];
    else if (a === '--board' && argv[i + 1]) opts.boardSharing = argv[++i];
    else if (a === '--host-mcps' && argv[i + 1]) opts.hostMcps = argv[++i];
    else if (a === '--passkey' && argv[i + 1]) opts.passkeySharing = argv[++i];
    else if (a === '--help' || a === '-h') { printUsage(); return 0; }
    else if (!a.startsWith('-')) positional.push(a);
    else throw new Error(`Unknown option: ${a}`);
  }

  const baseUrl = defaultHubUrl(urlArg);

  if (sub === 'list') {
    const st = await apiJson(baseUrl, 'GET', '/api/state', undefined, stateDir);
    const rows = (st.workspaces || []).map((w) => ({
      id: w.id,
      name: w.name,
      computerId: w.computerId || 'local',
      isolationMode: w.isolationMode || 'standard',
      policy: resolveWorkspacePolicy(w),
    }));
    if (asJson) {
      console.log(JSON.stringify({ ok: true, workspaces: rows }, null, 2));
      return 0;
    }
    for (const r of rows) {
      const p = r.policy;
      console.log(`${r.id} (${r.name}) — preset=${p.preset} knowledge=${p.knowledgeMode} vault=${p.vaultScope} cards=${p.computerCardIsolation} folders=${p.folderAccess} computers=${p.crossComputerAccess} board=${p.boardSharing} tier=${r.isolationMode}`);
    }
    return 0;
  }

  if (sub === 'policy') {
    const wsId = positional[0];
    if (!wsId) throw new Error('Specify a workspace ID: teharness workspace policy <workspace-id> [...]');
    const st = await apiJson(baseUrl, 'GET', '/api/state', undefined, stateDir);
    const existing = (st.workspaces || []).find((w) => w.id === wsId || w.name?.toLowerCase() === wsId.toLowerCase());
    if (!existing) throw new Error(`Workspace "${wsId}" not found.`);
    if (Object.keys(opts).length === 0) {
      const pol = resolveWorkspacePolicy(existing);
      if (asJson) console.log(JSON.stringify({ ok: true, id: existing.id, name: existing.name, policy: pol }, null, 2));
      else console.log(JSON.stringify({ id: existing.id, name: existing.name, ...pol }, null, 2));
      return 0;
    }
    const updated = await apiJson(baseUrl, 'POST', '/api/workspaces', {
      action: 'upsert',
      id: existing.id,
      name: existing.name,
      ...opts,
    }, stateDir);
    if (asJson) console.log(JSON.stringify(updated, null, 2));
    else console.log(`Updated workspace ${existing.id} (${existing.name}): ${JSON.stringify(resolveWorkspacePolicy(updated.workspace || existing))}`);
    return 0;
  }

  if (sub === 'sync-knowledge') {
    const wsId = positional[0];
    if (!wsId) throw new Error('Specify a workspace ID: teharness workspace sync-knowledge <workspace-id>');
    const res = await apiJson(baseUrl, 'POST', `/api/workspaces/${encodeURIComponent(wsId)}/knowledge/sync`, {}, stateDir);
    console.log(JSON.stringify(res, null, 2));
    return 0;
  }

  throw new Error(`Unknown workspace subcommand "${sub}". Use "list", "policy", or "sync-knowledge".`);
}
