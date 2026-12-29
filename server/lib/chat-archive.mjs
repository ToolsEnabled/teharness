/**
 * chat-archive.mjs — Durable Archive of Closed / Resumable Chats for TEHarness (/resume).
 *
 * Persists a compact metadata index in `<stateDir>/archived-chats.json` (mode 0600 via
 * createSerializedStore) while full message transcripts & worker logs stay in
 * `<stateDir>/lead-history/<leadId>.json`.
 *
 * Every record preserves:
 *   - Chat title (`title`, `name`, `preview`, `lastUserPreview`)
 *   - Model (`provider`, `providerLabel`, `customProviderId`, `model`, `modelLabel`, `modelShort`, `effort`, `speedTier`, `accountId`, `accountLabel`)
 *   - Workspace & computer (`workspaceId`, `workspaceName`, `workspace`, `branch`, `computerId`, `computerName`)
 *   - Native CLI session pointer (`cliSession`, `cliSessionId`, `providerSessionId`, `threadId`)
 *   - Timestamps, message counts, and lead settings
 *
 * Also reconciles pre-existing orphaned `lead-history/*.json` files once on demand so
 * chats closed before archival existed can still be discovered and resumed with `/resume`.
 */
import { createSerializedStore } from './store.mjs';
import { scrubSecrets } from './safety-guard.mjs';

export const ARCHIVE_VERSION = 1;
export const MAX_ARCHIVED_CHATS = 500;
const ARCHIVE_FILENAME = 'archived-chats.json';

function cleanSnippet(text, maxLen = 160) {
  const s = scrubSecrets(String(text || '')).replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

function messageTimestamp(msg) {
  if (!msg || typeof msg !== 'object') return null;
  const raw = typeof msg.at === 'string' ? msg.at : (typeof msg.ts === 'string' ? msg.ts : null);
  return raw && Number.isFinite(Date.parse(raw)) ? raw : null;
}

function summarizeMessages(messages) {
  const list = Array.isArray(messages) ? messages : [];
  let createdAt = null;
  let lastMessageAt = null;
  let userMessageCount = 0;
  let firstUserText = '';
  let lastUserText = '';
  for (const m of list) {
    if (!m || typeof m !== 'object') continue;
    const ts = messageTimestamp(m);
    if (ts) {
      if (!createdAt) createdAt = ts;
      lastMessageAt = ts;
    }
    if (m.role === 'user' && m.kind !== 'worker-result') {
      const txt = cleanSnippet(m.text, 160);
      if (txt) {
        userMessageCount += 1;
        if (!firstUserText) firstUserText = txt;
        lastUserText = txt;
      }
    }
  }
  return {
    messageCount: list.length,
    userMessageCount,
    createdAt,
    lastMessageAt,
    preview: firstUserText,
    lastUserPreview: lastUserText && lastUserText !== firstUserText ? cleanSnippet(lastUserText, 140) : '',
  };
}

function sanitizeCliSession(cliSession) {
  if (!cliSession || typeof cliSession !== 'object' || typeof cliSession.threadId !== 'string' || !cliSession.threadId.trim()) {
    return null;
  }
  const mode = cliSession.mode === 'READ' || cliSession.mode === 'ACT' ? cliSession.mode : null;
  return {
    computerId: typeof cliSession.computerId === 'string' && cliSession.computerId.trim() ? cliSession.computerId.trim() : 'local',
    provider: typeof cliSession.provider === 'string' && cliSession.provider.trim() ? cliSession.provider.trim() : null,
    accountId: typeof cliSession.accountId === 'string' && cliSession.accountId.trim() ? cliSession.accountId.trim() : null,
    cwd: typeof cliSession.cwd === 'string' ? cliSession.cwd : null,
    threadId: cliSession.threadId.trim(),
    ...(typeof cliSession.apiOnly === 'boolean' ? { apiOnly: cliSession.apiOnly } : {}),
    ...(mode ? { mode } : {}),
    ...(cliSession.modeInvalidated === true ? { modeInvalidated: true } : {}),
  };
}

function compactWorkers(workers) {
  if (!Array.isArray(workers)) return [];
  return workers.slice(0, 32).map((w) => {
    if (!w || typeof w !== 'object') return null;
    const { logs, ...rest } = w;
    return { ...rest };
  }).filter(Boolean);
}

function sortTimestampMs(chat) {
  for (const key of ['closedAt', 'lastMessageAt', 'updatedAt', 'createdAt']) {
    if (typeof chat?.[key] === 'string') {
      const ms = Date.parse(chat[key]);
      if (Number.isFinite(ms)) return ms;
    }
  }
  return 0;
}

function sortArchivedChats(chats) {
  chats.sort((a, b) => sortTimestampMs(b) - sortTimestampMs(a));
  return chats;
}

function validateArchiveObject(parsed) {
  return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Array.isArray(parsed.chats));
}

export function filterArchivedChats(chats, query) {
  const list = Array.isArray(chats) ? chats : [];
  const q = String(query || '').trim().toLowerCase();
  if (!q) return list;
  const tokens = q.split(/\s+/).filter(Boolean);
  return list.filter((chat) => {
    const hay = [
      chat.id,
      chat.title,
      chat.name,
      chat.provider,
      chat.provider === 'antigravity' ? 'agy gemini google' : '',
      chat.providerLabel,
      chat.customProviderLabel,
      chat.model,
      chat.modelLabel,
      chat.modelShort,
      chat.effort,
      chat.workspaceId,
      chat.workspaceName,
      chat.workspace,
      chat.branch,
      chat.computerId,
      chat.computerName,
      chat.accountLabel,
      chat.preview,
      chat.lastUserPreview,
    ].filter(Boolean).join(' ').toLowerCase();
    return tokens.every((tok) => hay.includes(tok));
  });
}

function parseSpawnBanner(text) {
  const s = String(text || '');
  const remote = s.match(/^Spawned \*\*(.+?)\*\* on \*\*(.+?)\*\* \(`([^`]+)`\) using \*\*(.+?) · (.+?)\*\*/);
  if (remote) {
    return {
      name: remote[1].trim(),
      computerName: remote[2].trim(),
      workspace: remote[3].trim(),
      providerLabel: remote[4].trim(),
      modelLabel: remote[5].trim(),
      branch: 'remote',
      isRemote: true,
    };
  }
  const local = s.match(/^Spawned \*\*(.+?)\*\* on `([^`]+)` using \*\*(.+?) · (.+?)\*\*/);
  if (local) {
    return {
      name: local[1].trim(),
      branch: local[2].trim(),
      providerLabel: local[3].trim(),
      modelLabel: local[4].trim(),
      computerName: null,
      workspace: null,
      isRemote: false,
    };
  }
  return null;
}

function parseDeletedLeadName(detail) {
  const m = String(detail || '').match(/^Deleted lead "(.+)"$/);
  return m ? m[1].trim() : null;
}

function inferProviderFromLabel(label, instanceProviders = {}) {
  const low = String(label || '').trim().toLowerCase();
  if (!low) return null;
  for (const [id, meta] of Object.entries(instanceProviders)) {
    if (id === low || String(meta?.name || '').toLowerCase() === low || String(meta?.short || '').toLowerCase() === low) {
      return id;
    }
  }
  if (low.includes('claude')) return 'claude';
  if (low.includes('codex') || low.includes('openai')) return 'codex';
  if (low === 'agy' || low.includes('antigravity') || low.includes('gemini')) return 'antigravity';
  if (low.includes('grok') || low.includes('xai')) return 'grok';
  if (low.includes('ollama')) return 'ollama';
  if (low.includes('teci')) return 'teci';
  return null;
}

function normalizeArchivedProvider(raw) {
  if (typeof raw !== 'string') return 'antigravity';
  const trimmed = raw.trim();
  if (!trimmed) return 'antigravity';
  const low = trimmed.toLowerCase();
  if (low === 'agy' || low === 'gemini' || low === 'google') return 'antigravity';
  if (low === 'openai') return 'codex';
  if (low === 'anthropic') return 'claude';
  if (low === 'xai') return 'grok';
  return low;
}

export function buildArchivedRecord(lead, {
  workspaceName = null,
  providerLabel = null,
  computerName = null,
  closedAt = new Date().toISOString(),
  recoveredFromHistory = false,
} = {}) {
  const msgSummary = summarizeMessages(lead?.messages);
  const title = cleanSnippet(lead?.title || lead?.name || lead?.id || 'Untitled chat', 120) || 'Untitled chat';
  const name = cleanSnippet(lead?.name || title, 120) || title;
  const cliSession = sanitizeCliSession(lead?.cliSession);
  const createdAt = (typeof lead?.createdAt === 'string' && lead.createdAt) || msgSummary.createdAt || closedAt;
  const lastMessageAt = msgSummary.lastMessageAt || createdAt;
  const compId = typeof lead?.computerId === 'string' && lead.computerId.trim() ? lead.computerId.trim() : 'local';
  const compName = cleanSnippet(computerName || lead?.computerName || (compId === 'local' ? 'This computer' : compId), 80);
  // A lead on the desktop's GPU or on a model server of the person's own finds it again by its address.
  const gpu = lead?.provider === 'custom' && ['desktop', 'server'].includes(lead.modelInstance?.target) ? lead.modelInstance.endpointUrl : null;

  return {
    id: String(lead.id),
    title,
    name,
    provider: normalizeArchivedProvider(lead?.provider),
    providerLabel: cleanSnippet(providerLabel || lead?.customProviderLabel || lead?.provider || 'Antigravity', 64),
    customProviderId: typeof lead?.customProviderId === 'string' && lead.customProviderId.trim() ? lead.customProviderId.trim() : null,
    customProviderLabel: typeof lead?.customProviderLabel === 'string' && lead.customProviderLabel.trim() ? lead.customProviderLabel.trim() : null,
    ...(typeof gpu === 'string' && gpu ? { modelServer: gpu } : {}),
    model: typeof lead?.model === 'string' && lead.model.trim() ? lead.model.trim() : null,
    modelLabel: cleanSnippet(lead?.modelLabel || lead?.model || '', 80) || null,
    modelShort: cleanSnippet(lead?.modelShort || lead?.modelLabel || lead?.model || '', 48) || null,
    effort: typeof lead?.effort === 'string' && lead.effort.trim() ? lead.effort.trim() : null,
    ...(lead?.te?.kind === 'orch' ? { te: { v: 1, kind: 'orch', effort: lead.te.effort || 'auto' } } : {}),
    speedTier: typeof lead?.speedTier === 'string' && lead.speedTier.trim() ? lead.speedTier.trim() : 'standard',
    accountId: typeof lead?.accountId === 'string' && lead.accountId.trim() ? lead.accountId.trim() : null,
    accountLabel: cleanSnippet(lead?.accountLabel || lead?.accountInfo?.label || '', 80) || null,
    workspaceId: typeof lead?.workspaceId === 'string' && lead.workspaceId.trim() ? lead.workspaceId.trim() : null,
    workspaceName: cleanSnippet(workspaceName || lead?.workspaceName || '', 80) || null,
    workspace: typeof lead?.workspace === 'string' ? lead.workspace.trim() : '',
    branch: typeof lead?.branch === 'string' && lead.branch.trim() ? lead.branch.trim() : (compId === 'local' ? 'main' : 'remote'),
    computerId: compId,
    computerName: compName || 'This computer',
    cliSession,
    cliSessionId: typeof lead?.cliSessionId === 'string' && lead.cliSessionId.trim() ? lead.cliSessionId.trim() : (cliSession?.threadId || null),
    providerSessionId: typeof lead?.providerSessionId === 'string' && lead.providerSessionId.trim() ? lead.providerSessionId.trim() : null,
    threadId: typeof lead?.threadId === 'string' && lead.threadId.trim() ? lead.threadId.trim() : (cliSession?.threadId || null),
    hasNativeSession: Boolean(cliSession?.threadId),
    createdAt,
    lastMessageAt,
    updatedAt: closedAt || lastMessageAt || createdAt,
    closedAt,
    messageCount: msgSummary.messageCount,
    userMessageCount: msgSummary.userMessageCount,
    preview: msgSummary.preview,
    lastUserPreview: msgSummary.lastUserPreview,
    mode: lead?.mode === 'READ' ? 'READ' : 'ACT',
    parallelism: typeof lead?.parallelism === 'string' && lead.parallelism.trim() ? lead.parallelism.trim() : 'native',
    fleetMode: typeof lead?.fleetMode === 'string' && lead.fleetMode.trim() ? lead.fleetMode.trim() : null,
    fleetModePinned: Boolean(lead?.fleetModePinned),
    fleetCustomLimit: Number.isSafeInteger(lead?.fleetCustomLimit) && lead.fleetCustomLimit > 0 ? lead.fleetCustomLimit : null,
    agents: typeof lead?.agents === 'number' && Number.isFinite(lead.agents) ? Math.round(lead.agents) : 8,
    offloadMode: lead?.offloadMode ?? null,
    txPreset: lead?.txPreset ?? null,
    txRisk: lead?.txRisk ?? null,
    tokensUsed: typeof lead?.tokensUsed === 'number' && Number.isFinite(lead.tokensUsed) ? lead.tokensUsed : 0,
    totalTurns: typeof lead?.totalTurns === 'number' && Number.isFinite(lead.totalTurns) ? lead.totalTurns : 0,
    offloadedTurns: typeof lead?.offloadedTurns === 'number' && Number.isFinite(lead.offloadedTurns) ? lead.offloadedTurns : 0,
    offloadPct: typeof lead?.offloadPct === 'number' && Number.isFinite(lead.offloadPct) ? lead.offloadPct : 0,
    tokensSavedK: typeof lead?.tokensSavedK === 'number' && Number.isFinite(lead.tokensSavedK) ? lead.tokensSavedK : 0,
    isGitRepo: Boolean(lead?.isGitRepo),
    workers: compactWorkers(lead?.workers),
    recoveredFromHistory: Boolean(recoveredFromHistory),
  };
}

export function createChatArchive({ stateDir, accessPath = (file) => file } = {}) {
  const archiveStore = createSerializedStore({
    stateDir,
    accessPath,
    stateFilename: ARCHIVE_FILENAME,
    validateState: validateArchiveObject,
  });

  const loaded = archiveStore.load(() => ({ version: ARCHIVE_VERSION, chats: [] }), validateArchiveObject);
  const archiveState = {
    version: ARCHIVE_VERSION,
    chats: Array.isArray(loaded.state?.chats) ? loaded.state.chats.filter((c) => c && typeof c.id === 'string') : [],
  };
  sortArchivedChats(archiveState.chats);

  let reconciled = false;

  function persist() {
    if (archiveState.chats.length > MAX_ARCHIVED_CHATS) {
      archiveState.chats = archiveState.chats.slice(0, MAX_ARCHIVED_CHATS);
    }
    return archiveStore.saveSync(archiveState);
  }

  function archiveLead(lead, meta = {}) {
    if (!lead || typeof lead.id !== 'string' || !lead.id.trim()) return null;
    const record = buildArchivedRecord(lead, meta);
    archiveState.chats = archiveState.chats.filter((c) => c.id !== record.id);
    archiveState.chats.unshift(record);
    sortArchivedChats(archiveState.chats);
    persist();
    return record;
  }

  function get(id) {
    if (typeof id !== 'string' || !id.trim()) return null;
    return archiveState.chats.find((c) => c.id === id.trim()) || null;
  }

  function remove(id) {
    if (typeof id !== 'string' || !id.trim()) return null;
    const target = id.trim();
    const idx = archiveState.chats.findIndex((c) => c.id === target);
    if (idx < 0) return null;
    const [removed] = archiveState.chats.splice(idx, 1);
    persist();
    return removed;
  }

  function list({ query = '', excludeIds = null, limit = 200 } = {}) {
    const excluded = excludeIds instanceof Set ? excludeIds : (Array.isArray(excludeIds) ? new Set(excludeIds) : null);
    let rows = excluded
      ? archiveState.chats.filter((c) => !excluded.has(c.id))
      : [...archiveState.chats];
    if (query) rows = filterArchivedChats(rows, query);
    const total = rows.length;
    const cap = Number.isFinite(Number(limit)) ? Math.max(1, Math.min(MAX_ARCHIVED_CHATS, Number(limit))) : 200;
    return { chats: rows.slice(0, cap), total };
  }

  function reconcileOrphanHistories({
    activeLeadIds = new Set(),
    store,
    workspaces = [],
    defaultWorkspaceId = null,
    computersStore = null,
    instanceProviders = {},
    customProviders = [],
    resolveModel = null,
    shortenModelLabel = null,
    defaultWorkspacePath = '~/workspace/teharness',
  } = {}) {
    if (reconciled || !store || typeof store.listLeadHistoryIds !== 'function') return 0;
    reconciled = true;
    const files = store.listLeadHistoryIds();
    if (!files.length) return 0;

    const existingIds = new Set(archiveState.chats.map((c) => c.id));
    const candidates = files.filter(({ fileId }) => !activeLeadIds.has(fileId) && !existingIds.has(fileId));
    if (!candidates.length) return 0;

    // Index audit events once for any pre-existing unarchived histories.
    const eventsByLead = new Map();
    try {
      const recent = typeof store.readRecentEvents === 'function'
        ? store.readRecentEvents(100_000, { includeRotated: true })
        : [];
      for (const ev of recent) {
        if (ev && typeof ev.leadId === 'string' && ev.leadId) {
          if (!eventsByLead.has(ev.leadId)) eventsByLead.set(ev.leadId, []);
          eventsByLead.get(ev.leadId).push(ev);
        }
      }
    } catch {}

    const defaultWs = workspaces.find((w) => w.id === defaultWorkspaceId) || workspaces[0] || null;
    let added = 0;

    for (const { fileId, mtimeMs } of candidates) {
      let hist = null;
      try {
        hist = store.readLeadHistory(fileId);
      } catch {
        continue;
      }
      if (!hist || !hist.leadId) continue;
      const leadId = hist.leadId;
      if (activeLeadIds.has(leadId) || existingIds.has(leadId)) continue;

      const messages = Array.isArray(hist.messages) ? hist.messages : [];
      const evs = eventsByLead.get(leadId) || [];
      const spawnEv = evs.find((e) => e.type === 'lead_spawned') || null;
      const delEv = [...evs].reverse().find((e) => e.type === 'lead_deleted') || null;
      const switchEv = [...evs].reverse().find((e) => e.type === 'lead_vendor_switched') || null;
      const banner = messages[0]?.role === 'assistant' ? parseSpawnBanner(messages[0].text) : null;
      const lastAssistant = [...messages].reverse().find((m) => m && m.role === 'assistant' && m.kind !== 'handoff') || null;

      const deletedName = parseDeletedLeadName(delEv?.detail);
      const name = deletedName || banner?.name || leadId;

      let customProviderId = lastAssistant?.customProviderId || spawnEv?.customProviderId || null;
      let provider = lastAssistant?.provider
        || (switchEv?.toProvider?.startsWith('custom:') ? 'custom' : switchEv?.toProvider)
        || delEv?.provider
        || spawnEv?.provider
        || inferProviderFromLabel(banner?.providerLabel, instanceProviders)
        || 'antigravity';
      if (switchEv?.toProvider?.startsWith('custom:')) {
        customProviderId = switchEv.toProvider.slice('custom:'.length);
      }
      provider = provider === 'custom' ? 'custom' : normalizeArchivedProvider(provider);
      if (provider !== 'custom' && !instanceProviders[provider]) {
        provider = 'antigravity';
      }

      const customObj = customProviderId ? customProviders.find((c) => c.id === customProviderId) || null : null;
      const requestedModel = lastAssistant?.modelId
        || lastAssistant?.model
        || switchEv?.model
        || spawnEv?.model
        || banner?.modelLabel
        || null;

      let providerLabel;
      let model = requestedModel;
      let modelLabel = lastAssistant?.modelLabel || banner?.modelLabel || requestedModel;
      let modelShort = lastAssistant?.modelShort || modelLabel;

      if (provider === 'custom') {
        providerLabel = customObj?.label || lastAssistant?.providerLabel || 'Custom Agent';
        model = model || customObj?.model || 'custom';
        modelLabel = modelLabel || model;
        modelShort = modelShort || (typeof shortenModelLabel === 'function' ? shortenModelLabel(model, providerLabel) : model);
      } else {
        const provMeta = instanceProviders[provider] || instanceProviders.antigravity || { name: provider };
        providerLabel = lastAssistant?.providerLabel || provMeta.name || provider;
        if (typeof resolveModel === 'function') {
          const resolved = resolveModel(provider, requestedModel || undefined);
          model = resolved.id;
          modelLabel = resolved.label;
          modelShort = resolved.short;
        }
      }

      const computerId = typeof spawnEv?.computerId === 'string' && spawnEv.computerId.trim()
        ? spawnEv.computerId.trim()
        : 'local';
      const computerName = banner?.computerName
        || (computersStore && typeof computersStore.displayName === 'function' ? computersStore.displayName(computerId) : null)
        || (computerId === 'local' ? 'This computer' : computerId);

      // Match workspace by explicit folder or computerId, falling back to default workspace.
      let matchedWs = null;
      if (banner?.workspace) {
        matchedWs = workspaces.find((w) =>
          w.path === banner.workspace
          || (Array.isArray(w.folders) && w.folders.some((f) => f.computerId === computerId && f.path === banner.workspace))
        ) || null;
      }
      if (!matchedWs) {
        matchedWs = workspaces.find((w) =>
          w.id === defaultWorkspaceId
          && (w.computerId === computerId || (Array.isArray(w.allowedWorkerComputers) && w.allowedWorkerComputers.includes(computerId)))
        ) || workspaces.find((w) =>
          w.computerId === computerId || (Array.isArray(w.allowedWorkerComputers) && w.allowedWorkerComputers.includes(computerId))
        ) || defaultWs;
      }
      const wsFolder = banner?.workspace
        || (matchedWs && matchedWs.computerId === computerId && matchedWs.path)
        || matchedWs?.folders?.find((f) => f.computerId === computerId)?.path
        || defaultWorkspacePath;

      const msgSummary = summarizeMessages(messages);
      const fallbackClosedAt = delEv?.at
        || msgSummary.lastMessageAt
        || (mtimeMs > 0 ? new Date(mtimeMs).toISOString() : new Date().toISOString());

      const syntheticLead = {
        id: leadId,
        name,
        title: name,
        provider,
        customProviderId,
        customProviderLabel: customObj?.label || null,
        model,
        modelLabel,
        modelShort,
        effort: spawnEv?.effort || null,
        speedTier: 'standard',
        accountId: spawnEv?.accountId || null,
        accountLabel: null,
        workspaceId: matchedWs?.id || defaultWorkspaceId || null,
        workspace: wsFolder,
        branch: banner?.branch || (computerId === 'local' ? 'main' : 'remote'),
        computerId,
        computerName,
        cliSession: null,
        cliSessionId: null,
        providerSessionId: null,
        threadId: null,
        createdAt: spawnEv?.at || msgSummary.createdAt || fallbackClosedAt,
        mode: 'ACT',
        parallelism: 'normal',
        agents: 8,
        isGitRepo: Boolean(spawnEv?.isGitRepo),
        messages,
        workers: [],
      };

      const record = buildArchivedRecord(syntheticLead, {
        workspaceName: matchedWs?.name || null,
        providerLabel,
        computerName,
        closedAt: fallbackClosedAt,
        recoveredFromHistory: true,
      });
      archiveState.chats.push(record);
      existingIds.add(leadId);
      added += 1;
    }

    if (added > 0) {
      sortArchivedChats(archiveState.chats);
      persist();
    }
    return added;
  }

  return {
    archiveLead,
    get,
    remove,
    list,
    reconcileOrphanHistories,
    getHealth: () => archiveStore.getHealth(),
  };
}
