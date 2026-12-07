/**
 * workspace-isolation.mjs — Unified per-workspace isolation policy for TEHarness (FSL-1.1-MIT).
 *
 * Manages the four local workspace isolation controls in one coherent model:
 *   1. knowledgeMode:  "host" | "isolated"   (shared host Knowledge vs per-workspace store)
 *   2. tevaultMode:    "host" | "isolated"   (shared host TEVault vs per-workspace vault dir)
 *   3. teloginsMode:   "all"  | "workspace"  (all TELogins seats across paired computers vs workspace allowlist)
 *   4. encryptionMode: "standard" | "encrypted-folder" | "microvm-luks2"
 *                      (local auditable workspace fence / LUKS2 MicroVM tier — 1:1 with isolationMode)
 *   + optional passkeySharing ("inherit" | "on" | "off") & teloginsAccounts (allowlist when teloginsMode="workspace").
 */
import { workspaceKnowledgeMode } from './workspace-knowledge.mjs';
import { ISOLATION_MODES } from './workspace-microvm.mjs';

export const KNOWLEDGE_MODES = Object.freeze(['host', 'isolated']);
export const TEVAULT_MODES = Object.freeze(['host', 'isolated']);
export const TELOGINS_MODES = Object.freeze(['all', 'workspace']);
export const ENCRYPTION_MODES = ISOLATION_MODES; // ['standard', 'encrypted-folder', 'microvm-luks2']
export const PASSKEY_MODES = Object.freeze(['inherit', 'on', 'off']);

const ACCOUNT_ID_RE = /^[A-Za-z0-9._:@/-]{1,120}$/;
const MAX_TELOGINS_ALLOWLIST = 256;

export function workspaceTevaultMode(workspace) {
  if (!workspace || typeof workspace !== 'object') return 'host';
  if (workspace.fencedFolder) return 'isolated';
  if (workspace.tevaultMode === 'host') return 'host';
  if (workspace.tevaultMode === 'isolated') return 'isolated';
  if (workspace.isolatedVault === true) return 'isolated';
  return 'host';
}

export function workspaceTeloginsMode(workspace) {
  if (!workspace || typeof workspace !== 'object') return 'all';
  if (workspace.teloginsMode === 'all') return 'all';
  if (workspace.teloginsMode === 'workspace') return 'workspace';
  return (workspace.fencedFolder && normalizeTeloginsAccountsList(workspace.teloginsAccounts).length > 0)
    ? 'workspace'
    : 'all';
}

export function normalizeTeloginsAccountsList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (!id || !ACCOUNT_ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_TELOGINS_ALLOWLIST) break;
  }
  return out;
}

export function resolveWorkspaceIsolation(workspace) {
  const ws = workspace && typeof workspace === 'object' ? workspace : {};
  const rawEnc = typeof ws.isolationMode === 'string' ? ws.isolationMode.trim().toLowerCase()
    : (typeof ws.encryptionMode === 'string' ? ws.encryptionMode.trim().toLowerCase() : '');
  const encryptionMode = ENCRYPTION_MODES.includes(rawEnc) ? rawEnc : 'standard';
  const knowledgeMode = workspaceKnowledgeMode({ ...ws, isolationMode: encryptionMode });
  const tevaultMode = workspaceTevaultMode({ ...ws, isolationMode: encryptionMode });
  const teloginsMode = workspaceTeloginsMode(ws);
  const teloginsAccounts = normalizeTeloginsAccountsList(ws.teloginsAccounts);
  const passkeySharing = PASSKEY_MODES.includes(ws.passkeySharing) ? ws.passkeySharing : 'inherit';
  const fenced = Boolean(ws.fencedFolder);

  return {
    knowledgeMode,
    tevaultMode,
    teloginsMode,
    teloginsAccounts,
    encryptionMode,
    isolationMode: encryptionMode,
    passkeySharing,
    filesEncryptedAtRest: encryptionMode === 'microvm-luks2',
    locked: {
      knowledge: fenced,
      tevault: fenced,
      encryptionDownward: encryptionMode !== 'standard',
    },
  };
}

/**
 * Determine whether a TELogins CLI account is authorized for a workspace.
 * - teloginsMode === 'all': every account across all paired computers is authorized.
 * - teloginsMode === 'workspace': only accounts explicitly listed in `teloginsAccounts`
 *   or tagged for this workspace (`account.workspaceId` / `account.workspaceIds`) on a computer
 *   attached to the workspace (or local when no computer list is bound).
 */
export function isAccountAllowedInWorkspace(account, workspace) {
  if (!account || typeof account !== 'object') return false;
  if (!workspace || typeof workspace !== 'object') return true;
  const iso = resolveWorkspaceIsolation(workspace);
  if (iso.teloginsMode === 'all') return true;

  const cid = account.computerId || 'local';
  const attachedComputers = Array.isArray(workspace.computers) && workspace.computers.length > 0
    ? new Set(workspace.computers.map((c) => c?.computerId).filter(Boolean))
    : null;
  if (attachedComputers && !attachedComputers.has(cid)) return false;

  if (iso.teloginsAccounts.includes(account.id)) return true;
  if (account.workspaceId && account.workspaceId === workspace.id) return true;
  if (Array.isArray(account.workspaceIds) && account.workspaceIds.includes(workspace.id)) return true;
  return false;
}

export function filterAccountsForWorkspace(accounts, workspace) {
  const list = Array.isArray(accounts) ? accounts : [];
  if (!workspace || typeof workspace !== 'object') return list;
  const iso = resolveWorkspaceIsolation(workspace);
  if (iso.teloginsMode === 'all') return list;
  return list.filter((acc) => isAccountAllowedInWorkspace(acc, workspace));
}

export function validateWorkspaceIsolationPatch(body, existing, { stateDir = null, assertIsolationMode = null } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, status: 400, error: 'invalid_body', message: 'Request body must be a JSON object.' };
  }
  const current = resolveWorkspaceIsolation(existing);
  const patch = {};

  if (Object.hasOwn(body, 'knowledgeMode') && body.knowledgeMode !== undefined) {
    const val = typeof body.knowledgeMode === 'string' ? body.knowledgeMode.trim().toLowerCase() : '';
    if (!KNOWLEDGE_MODES.includes(val)) {
      return { ok: false, status: 400, error: 'invalid_knowledge_mode', message: `knowledgeMode must be one of: ${KNOWLEDGE_MODES.join(', ')}.` };
    }
    if (existing?.fencedFolder && val !== 'isolated') {
      return { ok: false, status: 400, error: 'fenced_workspace_isolated', message: 'Fenced workspaces must keep Knowledge isolated.' };
    }
    patch.knowledgeMode = val;
  }

  if (Object.hasOwn(body, 'tevaultMode') && body.tevaultMode !== undefined) {
    const val = typeof body.tevaultMode === 'string' ? body.tevaultMode.trim().toLowerCase() : '';
    if (!TEVAULT_MODES.includes(val)) {
      return { ok: false, status: 400, error: 'invalid_tevault_mode', message: `tevaultMode must be one of: ${TEVAULT_MODES.join(', ')}.` };
    }
    if (existing?.fencedFolder && val !== 'isolated') {
      return { ok: false, status: 400, error: 'fenced_workspace_isolated', message: 'Fenced workspaces must keep TEVault isolated.' };
    }
    patch.tevaultMode = val;
    patch.isolatedVault = val === 'isolated';
  }

  if (Object.hasOwn(body, 'teloginsMode') && body.teloginsMode !== undefined) {
    const val = typeof body.teloginsMode === 'string' ? body.teloginsMode.trim().toLowerCase() : '';
    if (!TELOGINS_MODES.includes(val)) {
      return { ok: false, status: 400, error: 'invalid_telogins_mode', message: `teloginsMode must be one of: ${TELOGINS_MODES.join(', ')}.` };
    }
    patch.teloginsMode = val;
  }

  if (Object.hasOwn(body, 'teloginsAccounts') && body.teloginsAccounts !== undefined) {
    if (!Array.isArray(body.teloginsAccounts)) {
      return { ok: false, status: 400, error: 'invalid_telogins_accounts', message: 'teloginsAccounts must be an array of account IDs.' };
    }
    if (body.teloginsAccounts.length > MAX_TELOGINS_ALLOWLIST) {
      return { ok: false, status: 400, error: 'invalid_telogins_accounts', message: `teloginsAccounts may contain at most ${MAX_TELOGINS_ALLOWLIST} entries.` };
    }
    const clean = [];
    const seen = new Set();
    for (const raw of body.teloginsAccounts) {
      if (typeof raw !== 'string' || !ACCOUNT_ID_RE.test(raw.trim())) {
        return { ok: false, status: 400, error: 'invalid_telogins_accounts', message: 'Every teloginsAccounts entry must be a valid account ID string.' };
      }
      const id = raw.trim();
      if (!seen.has(id)) {
        seen.add(id);
        clean.push(id);
      }
    }
    patch.teloginsAccounts = clean;
  }

  const hasEnc = Object.hasOwn(body, 'encryptionMode') && body.encryptionMode !== undefined;
  const hasIso = Object.hasOwn(body, 'isolationMode') && body.isolationMode !== undefined;
  if (hasEnc || hasIso) {
    const encVal = hasEnc ? (typeof body.encryptionMode === 'string' ? body.encryptionMode.trim().toLowerCase() : '') : null;
    const isoVal = hasIso ? (typeof body.isolationMode === 'string' ? body.isolationMode.trim().toLowerCase() : '') : null;
    if (hasEnc && !ENCRYPTION_MODES.includes(encVal)) {
      return { ok: false, status: 400, error: 'invalid_encryption_mode', message: `encryptionMode must be one of: ${ENCRYPTION_MODES.join(', ')}.` };
    }
    if (hasIso && !ENCRYPTION_MODES.includes(isoVal)) {
      return { ok: false, status: 400, error: 'invalid_isolation_mode', message: `isolationMode must be one of: ${ENCRYPTION_MODES.join(', ')}.` };
    }
    if (hasEnc && hasIso && encVal !== isoVal) {
      return { ok: false, status: 400, error: 'conflicting_encryption_mode', message: 'encryptionMode and isolationMode must match when both are provided.' };
    }
    const nextTier = encVal || isoVal;
    const rank = { standard: 0, 'encrypted-folder': 1, 'microvm-luks2': 2 };
    if ((rank[nextTier] ?? 0) < (rank[current.encryptionMode] ?? 0)) {
      return {
        ok: false,
        status: 409,
        error: 'ISOLATION_DOWNGRADE_REFUSED',
        message: `Workspace is bound to ${current.encryptionMode}; downgrade to "${nextTier}" is refused.`,
      };
    }
    if (typeof assertIsolationMode === 'function' && stateDir && existing?.id) {
      try {
        assertIsolationMode(stateDir, existing.id, nextTier);
      } catch (err) {
        return { ok: false, status: err.status || 409, error: err.code || 'isolation_mode_refused', message: err.message };
      }
    }
    patch.isolationMode = nextTier;
  }

  if (Object.hasOwn(body, 'passkeySharing') && body.passkeySharing !== undefined) {
    const val = typeof body.passkeySharing === 'string' ? body.passkeySharing.trim().toLowerCase() : '';
    if (!PASSKEY_MODES.includes(val)) {
      return { ok: false, status: 400, error: 'invalid_passkey_sharing', message: `passkeySharing must be one of: ${PASSKEY_MODES.join(', ')}.` };
    }
    patch.passkeySharing = val;
  }

  const merged = { ...existing, ...patch };
  // Preserve explicit prior choices so upgrading encryption tier never silently wipes user-chosen host Knowledge/TEVault.
  if (!Object.hasOwn(patch, 'knowledgeMode')) patch.knowledgeMode = current.knowledgeMode;
  if (!Object.hasOwn(patch, 'tevaultMode')) {
    patch.tevaultMode = current.tevaultMode;
    patch.isolatedVault = current.tevaultMode === 'isolated';
  }
  if (!Object.hasOwn(patch, 'teloginsMode')) patch.teloginsMode = current.teloginsMode;
  if (!Object.hasOwn(patch, 'teloginsAccounts')) patch.teloginsAccounts = current.teloginsAccounts;

  return { ok: true, patch, isolation: resolveWorkspaceIsolation({ ...merged, ...patch }) };
}

/**
 * Parse `/isolation` slash-command arguments for TUI & Web.
 * Examples:
 *   ""                                                          -> { ok: true, action: "open" }
 *   "status"                                                    -> { ok: true, action: "status" }
 *   "knowledge=host tevault=isolated telogins=workspace"        -> { ok: true, action: "patch", patch: {...} }
 *   "encryption=microvm-luks2 accounts=acc-1,acc-2"             -> { ok: true, action: "patch", patch: {...} }
 */
export function parseIsolationCommandArgs(rawArgs = '') {
  const text = String(rawArgs || '').trim();
  if (!text) return { ok: true, action: 'open', workspaceId: null, patch: {} };
  if (/^(status|show|info)$/i.test(text)) return { ok: true, action: 'status', workspaceId: null, patch: {} };

  const tokens = text.split(/\s+/).filter(Boolean);
  const patch = {};
  let workspaceId = null;

  const USAGE = 'Usage: /isolation [status | knowledge=host|isolated tevault=host|isolated telogins=all|workspace encryption=standard|encrypted-folder|microvm-luks2 passkey=inherit|on|off accounts=id1,id2]';

  for (const tok of tokens) {
    const eq = tok.indexOf('=');
    if (eq <= 0) {
      return { ok: false, error: USAGE };
    }
    const rawKey = tok.slice(0, eq).trim().toLowerCase();
    const rawVal = tok.slice(eq + 1).trim();
    const lowVal = rawVal.toLowerCase();

    if (rawKey === 'workspace' || rawKey === 'ws') {
      if (!rawVal) return { ok: false, error: USAGE };
      workspaceId = rawVal;
    } else if (rawKey === 'knowledge' || rawKey === 'k' || rawKey === 'knowledgemode') {
      if (!KNOWLEDGE_MODES.includes(lowVal)) return { ok: false, error: `knowledge must be host or isolated. ${USAGE}` };
      patch.knowledgeMode = lowVal;
    } else if (rawKey === 'tevault' || rawKey === 'vault' || rawKey === 'v' || rawKey === 'tevaultmode') {
      if (!TEVAULT_MODES.includes(lowVal)) return { ok: false, error: `tevault must be host or isolated. ${USAGE}` };
      patch.tevaultMode = lowVal;
    } else if (rawKey === 'telogins' || rawKey === 'logins' || rawKey === 'l' || rawKey === 'teloginsmode') {
      if (!TELOGINS_MODES.includes(lowVal)) return { ok: false, error: `telogins must be all or workspace. ${USAGE}` };
      patch.teloginsMode = lowVal;
    } else if (rawKey === 'encryption' || rawKey === 'enc' || rawKey === 'e' || rawKey === 'tier' || rawKey === 'sandbox' || rawKey === 'isolation' || rawKey === 'encryptionmode' || rawKey === 'isolationmode') {
      const mapped = lowVal === 'fenced' || lowVal === 'folder' ? 'encrypted-folder'
        : (lowVal === 'microvm' || lowVal === 'luks2' ? 'microvm-luks2' : lowVal);
      if (!ENCRYPTION_MODES.includes(mapped)) return { ok: false, error: `encryption must be standard, encrypted-folder, or microvm-luks2. ${USAGE}` };
      patch.encryptionMode = mapped;
    } else if (rawKey === 'passkey' || rawKey === 'passkeys' || rawKey === 'passkeysharing') {
      if (!PASSKEY_MODES.includes(lowVal)) return { ok: false, error: `passkey must be inherit, on, or off. ${USAGE}` };
      patch.passkeySharing = lowVal;
    } else if (rawKey === 'accounts' || rawKey === 'seats' || rawKey === 'teloginsaccounts') {
      const list = lowVal === 'none' || lowVal === 'clear' || !rawVal
        ? []
        : rawVal.split(',').map((s) => s.trim()).filter(Boolean);
      if (list.some((id) => !ACCOUNT_ID_RE.test(id))) {
        return { ok: false, error: 'Invalid account ID in accounts= list.' };
      }
      patch.teloginsAccounts = list;
    } else {
      return { ok: false, error: `Unknown /isolation key "${rawKey}". ${USAGE}` };
    }
  }

  if (Object.keys(patch).length === 0) {
    return { ok: true, action: 'open', workspaceId, patch: {} };
  }
  return { ok: true, action: 'patch', workspaceId, patch };
}

export function formatWorkspaceIsolationSummary(wsName, isolation) {
  const iso = isolation || {};
  const encLabel = iso.encryptionMode === 'microvm-luks2'
    ? 'MicroVM+LUKS2'
    : (iso.encryptionMode === 'encrypted-folder' ? 'Fenced Folder' : 'Standard');
  const tlLabel = iso.teloginsMode === 'workspace'
    ? `workspace(${Array.isArray(iso.teloginsAccounts) ? iso.teloginsAccounts.length : 0})`
    : 'all';
  return `${wsName || 'Workspace'} · Knowledge:${iso.knowledgeMode || 'host'} · TEVault:${iso.tevaultMode || 'host'} · TELogins:${tlLabel} · Enc:${encLabel}`;
}

function accountQualityRank(acc) {
  let score = 0;
  if (acc?.enabled) score += 8;
  const health = String(acc?.health || '').toLowerCase();
  if (health === 'healthy') score += 4;
  else if (health === 'rate-limited') score += 2;
  const id = String(acc?.id || '');
  if (/^tl-/i.test(id)) score += 3;
  else if (!/^trs-/i.test(id) && !/^acc-/i.test(id)) score += 2;
  else if (/^acc-/i.test(id)) score += 1;
  if (acc?.profileDir) score += 1;
  return score;
}

/**
 * Deduplicate duplicate TELogins public account rows (specifically synced `trs-*` mirror rows
 * colliding with authoritative `tl-*` entries and same-computer duplicate label rows with
 * contradictory enabled/disabled flags). Prefers the authoritative active entry cleanly while
 * preserving ordering and all non-duplicate accounts.
 */
export function deduplicateTeloginsPublicAccounts(accounts) {
  const list = Array.isArray(accounts) ? accounts : [];
  if (list.length <= 1) return list;

  const normLabel = (a) => String(a?.label || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const normProv = (a) => String(a?.provider || '').trim().toLowerCase();
  const normComp = (a) => String(a?.computerId || 'local').trim();
  const isSyncedTrs = (a) => /^trs-[0-9a-f]/i.test(String(a?.id || ''));
  const isAuthoritativeTl = (a) => /^tl-/i.test(String(a?.id || ''));

  // Pass 1: Collapse exact tl-*/trs-* duplicates on the SAME (computerId, provider, label) for local-cli accounts
  // without collapsing intentionally distinct operator-created seats that happen to share a display label.
  const sameHostWinners = new Map();
  const droppedIndices = new Set();
  for (let i = 0; i < list.length; i += 1) {
    const acc = list[i];
    if (!acc || acc.authKind !== 'local-cli') continue;
    if (!isSyncedTrs(acc) && !isAuthoritativeTl(acc)) continue;
    const lbl = normLabel(acc);
    if (!lbl) continue;
    const key = `${normComp(acc)}|${normProv(acc)}|${lbl}`;
    if (!sameHostWinners.has(key)) {
      sameHostWinners.set(key, i);
    } else {
      const prevIdx = sameHostWinners.get(key);
      if (accountQualityRank(acc) > accountQualityRank(list[prevIdx])) {
        droppedIndices.add(prevIdx);
        sameHostWinners.set(key, i);
      } else {
        droppedIndices.add(i);
      }
    }
  }

  // Pass 2: Map authoritative tl-* entries by (provider, normalized label) so synced trs-* mirrors
  // of the exact same identity collapse into the authoritative entry cleanly instead of showing
  // contradictory enabled/disabled duplicate rows in /api/state.
  const tlByIdentity = new Map();
  for (let i = 0; i < list.length; i += 1) {
    if (droppedIndices.has(i)) continue;
    const acc = list[i];
    if (!acc || acc.authKind !== 'local-cli' || !isAuthoritativeTl(acc)) continue;
    const lbl = normLabel(acc);
    if (!lbl) continue;
    const key = `${normProv(acc)}|${lbl}`;
    if (!tlByIdentity.has(key) || accountQualityRank(acc) > accountQualityRank(list[tlByIdentity.get(key)])) {
      tlByIdentity.set(key, i);
    }
  }

  const syncedByWinnerIdx = new Map();
  for (let i = 0; i < list.length; i += 1) {
    if (droppedIndices.has(i)) continue;
    const acc = list[i];
    if (!acc || acc.authKind !== 'local-cli' || !isSyncedTrs(acc)) continue;
    const lbl = normLabel(acc);
    if (!lbl) continue;
    const key = `${normProv(acc)}|${lbl}`;
    const winnerIdx = tlByIdentity.get(key);
    if (winnerIdx === undefined) continue;
    // Prefer the authoritative active entry; if somehow the tl-* row is disabled while the trs-* mirror
    // is actively enabled+healthy, keep whichever has higher rank (still 1 canonical row!).
    const winner = list[winnerIdx];
    if (accountQualityRank(acc) > accountQualityRank(winner)) {
      droppedIndices.add(winnerIdx);
      tlByIdentity.set(key, i);
      const cids = syncedByWinnerIdx.get(i) || new Set();
      cids.add(normComp(winner));
      syncedByWinnerIdx.set(i, cids);
    } else {
      droppedIndices.add(i);
      const cids = syncedByWinnerIdx.get(winnerIdx) || new Set();
      cids.add(normComp(acc));
      syncedByWinnerIdx.set(winnerIdx, cids);
    }
  }

  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    if (droppedIndices.has(i)) continue;
    const acc = list[i];
    const extraComputers = syncedByWinnerIdx.get(i);
    const merged = extraComputers && extraComputers.size > 0
      ? { ...acc, syncedComputers: [...extraComputers].sort() }
      : acc;
    out.push({ ...merged, priority: out.length + 1 });
  }
  return out;
}
