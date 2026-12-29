/**
 * tesolo-runtime.mjs — Unified TESolo Onboarding, Delta, & Compaction Context Builder.
 *
 * Enforces a single deduplicated `system + global + agent.md` instruction package across
 * all TEHarness execution paths (`runTesoloTurn` HTTP/SSE loop and subscription CLI drivers
 * `codex`, `claude`, `antigravity`/`gemini`, `grok`):
 *   - Hard onboarding & compaction ceiling: `MAX_ONBOARDING_BYTES = 30_000`
 *     (`MAX_ONBOARDING_TOKENS = 12_500` at conservative 2.4 bytes/token).
 *   - Workspace `<cwd>/AGENTS.override.md` or `<cwd>/AGENTS.md` capped at `12,288` bytes;
 *     ancestor `AGENTS.md` files over `65,536` bytes are treated as historical archives and skipped.
 *   - SHA-256 content-digest deduplication across `systemPrompt`, `overlayPrefix`/`globalRules`,
 *     and workspace `AGENTS.md` blocks.
 *   - Per-lead/thread lifecycle tracking:
 *       1. Startup (Turn 1): delivers the unified package once (`<= 30,000` bytes).
 *       2. Subsequent Turns: delta-only updates (changed rules/docs/board notices + user prompt;
 *          zero re-injection of unchanged onboarding blocks).
 *       3. Compaction: re-delivers active rules + concise recovery summary + verbatim operator
 *          user prompts within the `<= 30,000`-byte budget.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const MAX_ONBOARDING_TOKENS = 12_500;
export const MAX_ONBOARDING_BYTES = 30_000;
export const MAX_AGENT_DOC_BYTES = 12_288;
export const MAX_HISTORICAL_ANCESTOR_BYTES = 65_536;
export const BYTES_PER_TOKEN_ESTIMATE = 2.4;

const MAX_TRACKED_SESSIONS = 2_048;
const MAX_ANCESTOR_DEPTH = 10;

export function sha256Text(raw) {
  const norm = String(raw ?? '')
    .replace(/\r\n/g, '\n')
    .trim()
    .replace(/[ \t]+/g, ' ');
  return crypto.createHash('sha256').update(norm, 'utf8').digest('hex');
}

export function estimateOnboardingTokens(byteLength) {
  const bytes = Math.max(0, Number(byteLength) || 0);
  return Math.ceil(bytes / BYTES_PER_TOKEN_ESTIMATE);
}

export function truncateUtf8Clean(text, maxBytes, trailer = '') {
  const str = String(text ?? '');
  const limit = Math.max(0, Math.floor(Number(maxBytes) || 0));
  if (limit === 0) return '';
  if (Buffer.byteLength(str, 'utf8') <= limit) return str;
  const trailerStr = String(trailer || '');
  const trailerBytes = Buffer.byteLength(trailerStr, 'utf8');
  if (trailerBytes >= limit) {
    return Buffer.from(str, 'utf8').subarray(0, limit).toString('utf8').replace(/\uFFFD+$/, '');
  }
  const budget = limit - trailerBytes;
  let sliced = Buffer.from(str, 'utf8').subarray(0, budget).toString('utf8').replace(/\uFFFD+$/, '');
  const lastNewline = sliced.lastIndexOf('\n');
  if (lastNewline > Math.floor(sliced.length * 0.65)) {
    sliced = sliced.slice(0, lastNewline);
  }
  return `${sliced.trimEnd()}${trailerStr}`;
}

/**
 * Split an instruction document into logical sections (by markdown heading or blank-line blocks)
 * and drop any section whose normalized SHA-256 digest is already present in `seenHashes`.
 */
export function deduplicateTextSections(rawText, seenHashes = new Set()) {
  const text = String(rawText ?? '').replace(/\r\n/g, '\n').trim();
  if (!text) return { text: '', deduplicatedBlocks: 0, deduplicatedBytes: 0 };

  const wholeHash = sha256Text(text);
  if (seenHashes.has(wholeHash)) {
    return {
      text: '',
      deduplicatedBlocks: 1,
      deduplicatedBytes: Buffer.byteLength(text, 'utf8'),
    };
  }

  // Split on top/mid-level markdown headings (even after a single newline) or double-newline paragraph boundaries.
  const rawChunks = text.split(/\n{2,}|\n(?=#{1,4}\s+)/);
  const kept = [];
  let deduplicatedBlocks = 0;
  let deduplicatedBytes = 0;

  for (const chunk of rawChunks) {
    const trimmed = chunk.trim();
    if (!trimmed) continue;
    const h = sha256Text(trimmed);
    if (seenHashes.has(h)) {
      deduplicatedBlocks += 1;
      deduplicatedBytes += Buffer.byteLength(trimmed, 'utf8');
      continue;
    }
    seenHashes.add(h);
    kept.push(trimmed);
  }

  const out = kept.join('\n\n').trim();
  if (out) seenHashes.add(wholeHash);
  return { text: out, deduplicatedBlocks, deduplicatedBytes };
}

function findBoundaryRoot(startDir) {
  let cur = startDir;
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth += 1) {
    try {
      if (fs.existsSync(path.join(cur, '.git'))) return cur;
    } catch {}
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return null;
}

/**
 * Load workspace `<cwd>/AGENTS.override.md` or `<cwd>/AGENTS.md` (and non-archive ancestor
 * `AGENTS.md` files up to the repo boundary when not overridden), capping output at
 * `MAX_AGENT_DOC_BYTES` (`12,288` bytes) and skipping oversized (`> 65,536`-byte) historical
 * ancestor `AGENTS.md` archives.
 */
export function loadWorkspaceAgentDoc({
  cwd = process.cwd(),
  maxBytes = MAX_AGENT_DOC_BYTES,
  maxAncestorBytes = MAX_HISTORICAL_ANCESTOR_BYTES,
  hasGlobalRules = false,
  skipOversizedWorkspaceArchive = false,
} = {}) {
  const skippedAncestors = [];
  const loadedFiles = [];
  let resolvedCwd;
  try {
    resolvedCwd = path.resolve(cwd || process.cwd());
    if (!fs.statSync(resolvedCwd).isDirectory()) {
      return { content: '', byteLength: 0, loadedFiles, skippedAncestors, truncated: false };
    }
  } catch {
    return { content: '', byteLength: 0, loadedFiles, skippedAncestors, truncated: false };
  }

  // Collect ancestor chain from repo boundary (or up to MAX_ANCESTOR_DEPTH parents) down to resolvedCwd.
  const gitRoot = findBoundaryRoot(resolvedCwd);
  const dirs = [];
  let cursor = resolvedCwd;
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth += 1) {
    dirs.push(cursor);
    if (gitRoot && cursor === gitRoot) break;
    const parent = path.dirname(cursor);
    if (!parent || parent === cursor) break;
    cursor = parent;
    // Stop walking above filesystem root or `/tmp` / `/home` top-level container dirs.
    if (parent === path.dirname(parent)) break;
  }

  // Check `<cwd>/AGENTS.override.md` first (overrides ancestor chain when present in workspace).
  const cwdOverride = path.join(resolvedCwd, 'AGENTS.override.md');
  try {
    const st = fs.statSync(cwdOverride);
    if (st.isFile() && st.size > 0) {
      // Still record any oversized historical ancestor AGENTS.md files skipped above cwd.
      for (let i = 1; i < dirs.length; i += 1) {
        const ancFile = path.join(dirs[i], 'AGENTS.md');
        try {
          const ast = fs.statSync(ancFile);
          if (ast.isFile() && ast.size > maxAncestorBytes) {
            skippedAncestors.push({ path: ancFile, bytes: ast.size, reason: 'oversized_historical_ancestor' });
          }
        } catch {}
      }
      const raw = fs.readFileSync(cwdOverride, 'utf8');
      const capped = truncateUtf8Clean(raw, maxBytes, '\n... [AGENTS.override.md capped at 12,288 bytes]');
      loadedFiles.push(cwdOverride);
      return {
        content: capped.trim(),
        byteLength: Buffer.byteLength(capped.trim(), 'utf8'),
        loadedFiles,
        skippedAncestors,
        truncated: Buffer.byteLength(raw, 'utf8') > maxBytes,
      };
    }
  } catch {}

  // Inspect ancestor directories (excluding cwd, index >= 1) and skip oversized > 65,536-byte archives.
  const parts = [];
  // Prioritize `<cwd>/AGENTS.md` first so the workspace's own instructions claim the 12,288-byte budget first,
  // while still incorporating compact non-archive ancestor instructions if budget remains.
  const orderedDirs = [dirs[0], ...dirs.slice(1)];
  for (let idx = 0; idx < orderedDirs.length; idx += 1) {
    const dir = orderedDirs[idx];
    const isAncestor = idx > 0;
    const candidates = isAncestor
      ? ['AGENTS.override.md', 'AGENTS.md']
      : ['AGENTS.md'];
    for (const fileName of candidates) {
      const candidate = path.join(dir, fileName);
      let st;
      try {
        st = fs.statSync(candidate);
      } catch {
        continue;
      }
      if (!st.isFile() || st.size === 0) continue;
      if (isAncestor && st.size > maxAncestorBytes) {
        skippedAncestors.push({
          path: candidate,
          bytes: st.size,
          reason: 'oversized_historical_ancestor',
        });
        continue;
      }
      if (!isAncestor && skipOversizedWorkspaceArchive && hasGlobalRules && st.size > maxAncestorBytes) {
        skippedAncestors.push({
          path: candidate,
          bytes: st.size,
          reason: 'oversized_historical_archive',
        });
        continue;
      }
      try {
        const fd = fs.openSync(candidate, 'r');
        try {
          const readLen = Math.min(st.size, maxBytes * 2);
          const buf = Buffer.alloc(readLen);
          const bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
          const text = buf.subarray(0, bytesRead).toString('utf8').replace(/\uFFFD+$/, '').trim();
          if (text) {
            parts.push(text);
            loadedFiles.push(candidate);
          }
        } finally {
          fs.closeSync(fd);
        }
      } catch {}
      break;
    }
  }

  if (parts.length === 0) {
    return { content: '', byteLength: 0, loadedFiles, skippedAncestors, truncated: false };
  }
  const combined = parts.join('\n\n');
  const rawBytes = Buffer.byteLength(combined, 'utf8');
  const capped = truncateUtf8Clean(combined, maxBytes, '\n... [AGENTS.md capped at 12,288 bytes]');
  const finalContent = capped.trim();
  return {
    content: finalContent,
    byteLength: Buffer.byteLength(finalContent, 'utf8'),
    loadedFiles,
    skippedAncestors,
    truncated: rawBytes > maxBytes,
  };
}

export function createTesoloContextTracker() {
  const store = new Map();
  return {
    get(key) {
      if (!key) return null;
      return store.get(String(key)) || null;
    },
    set(key, state) {
      if (!key) return;
      const k = String(key);
      if (store.has(k)) store.delete(k);
      store.set(k, state);
      while (store.size > MAX_TRACKED_SESSIONS) {
        const oldest = store.keys().next().value;
        if (oldest === undefined) break;
        store.delete(oldest);
      }
    },
    delete(key) {
      if (!key) return false;
      return store.delete(String(key));
    },
    clear() {
      store.clear();
    },
    get size() {
      return store.size;
    },
  };
}

const defaultTracker = createTesoloContextTracker();

export function shouldRotateAntigravitySessionForMode({
  provider = '',
  saved = null,
  mode = 'ACT',
  leadMessages = null,
  recovery = false,
} = {}) {
  if (String(provider || '').trim().toLowerCase() !== 'antigravity') return false;
  if (!saved || typeof saved.threadId !== 'string' || !saved.threadId.trim()) return false;
  const targetMode = String(mode || 'ACT').trim().toUpperCase() === 'READ' ? 'READ' : 'ACT';
  const savedMode = typeof saved.mode === 'string' ? saved.mode.trim().toUpperCase() : '';
  if (savedMode === 'READ' || savedMode === 'ACT') {
    return savedMode !== targetMode;
  }
  if (saved.modeInvalidated === true) return true;
  if (recovery) return false;
  if (Array.isArray(leadMessages) && leadMessages.length > 0) {
    let startIdx = 0;
    for (let i = leadMessages.length - 1; i >= 0; i -= 1) {
      const m = leadMessages[i];
      if (!m || typeof m !== 'object') continue;
      const text = String(m.text || '');
      // Resuming a chat with its native session intact keeps the same underlying conversation,
      // so do not treat that divider as a conversation boundary.
      if (m.role === 'system' && m.kind === 'handoff' && /^Resumed\b/.test(text) && /native session/i.test(text)) {
        continue;
      }
      if (m.role === 'system' && (m.kind === 'handoff' || /^Switched lead\b/i.test(text))) {
        startIdx = i + 1;
        break;
      }
    }
    for (let i = startIdx; i < leadMessages.length; i += 1) {
      const m = leadMessages[i];
      if (!m || typeof m !== 'object' || m.role === 'assistant') continue;
      const mMode = typeof m.mode === 'string' ? m.mode.trim().toUpperCase() : '';
      if (mMode === 'READ' || mMode === 'ACT') {
        return mMode !== targetMode;
      }
    }
  }
  return false;
}

export function resetTesoloLeadContext(leadIdOrPrefix, tracker = defaultTracker) {
  if (!leadIdOrPrefix || !tracker) return;
  if (typeof tracker.delete === 'function') {
    tracker.delete(leadIdOrPrefix);
    tracker.delete(`${leadIdOrPrefix}::main`);
  }
}

function buildCompactCoreSystemHeader({
  cwd = process.cwd(),
  mode = 'ACT',
  provider = 'tesolo',
  mcpServers = [],
  apiOnly = true,
} = {}) {
  const isAct = String(mode || 'ACT').trim().toUpperCase() === 'ACT';
  const toolsList = isAct
    ? 'read_file, write_file, edit_file, list_dir, glob_files, grep_search, run_command'
    : 'read_file, list_dir, glob_files, grep_search';
  const lines = [
    `TESolo Unified Runtime (${provider || 'agent'} · mode=${isAct ? 'ACT' : 'READ'}${apiOnly ? ' · api-only' : ''})`,
    `Workspace: ${cwd}`,
    `Workspace tools: ${toolsList}.`,
  ];
  // These two CLIs reach connected tools through one wrapper tool, so name the exact call.
  if (apiOnly && provider === 'grok') {
    lines.push('Call them with use_tool as tesolo__<name>, for example tesolo__run_command.');
  } else if (apiOnly && provider === 'antigravity') {
    lines.push('Call them with call_mcp_tool, ServerName "tesolo", for example ToolName "run_command".');
  }
  if (Array.isArray(mcpServers) && mcpServers.length > 0) {
    lines.push(`Connected MCP services: ${mcpServers.join(', ')}.`);
  }
  if (!isAct) {
    lines.push('Read-only mode active: file writes, edits, and command execution are disabled.');
  }
  return lines.join('\n');
}

/**
 * Assemble the unified TESolo context package (`<= 30,000` bytes / `12,500` tokens)
 * with SHA-256 deduplication and per-lead/thread startup / delta / compaction lifecycle.
 */
export function buildUnifiedTesoloContext({
  lead = null,
  leadId = null,
  threadId = null,
  contextKey = null,
  tracker = defaultTracker,
  cwd = process.cwd(),
  mode = 'ACT',
  provider = 'tesolo',
  apiOnly = true,
  mcpServers = [],
  systemPrompt = '',
  globalRules = '',
  overlayPrefix = '',
  overlaySuffix = '',
  vaultGuidance = '',
  delegationSuffix = '',
  openShellHint = '',
  agentDocText = undefined,
  boardNotice = '',
  deltaNotices = [],
  userPrompt = '',
  prompt = '',
  isFirstTurn = undefined,
  isCompaction = false,
  recoverySummary = '',
  verbatimUserPrompts = [],
  maxBytes = MAX_ONBOARDING_BYTES,
  maxAgentDocBytes = MAX_AGENT_DOC_BYTES,
  maxAncestorBytes = MAX_HISTORICAL_ANCESTOR_BYTES,
} = {}) {
  const hardMaxBytes = Math.max(1_024, Math.min(MAX_ONBOARDING_BYTES, Math.floor(Number(maxBytes) || MAX_ONBOARDING_BYTES)));
  const effectiveUserPrompt = String(userPrompt || prompt || '');
  const effLeadId = leadId || lead?.id || null;
  const effThreadId = threadId || lead?.cliSession?.threadId || lead?.threadId || lead?.cliSessionId || 'main';
  const sessionKey = contextKey || (effLeadId ? `${effLeadId}::${effThreadId}` : null);

  const seenHashes = new Set();
  let deduplicatedBlocks = 0;
  let deduplicatedBytes = 0;

  // 1. System block (compact TESolo core operating prompt + caller systemPrompt)
  const normalizedMode = String(mode || 'ACT').trim().toUpperCase() === 'READ' ? 'READ' : 'ACT';
  const rawSystem = typeof systemPrompt === 'string' && systemPrompt.trim()
    ? systemPrompt.trim()
    : buildCompactCoreSystemHeader({ cwd, mode: normalizedMode, provider, mcpServers, apiOnly });
  const dedupSystem = deduplicateTextSections(rawSystem, seenHashes);
  deduplicatedBlocks += dedupSystem.deduplicatedBlocks;
  deduplicatedBytes += dedupSystem.deduplicatedBytes;
  const systemBlock = truncateUtf8Clean(
    dedupSystem.text,
    Math.floor(hardMaxBytes * 0.45),
    '\n... [system prompt trimmed to unified budget]',
  );

  // 2. Global block (active owner rules / runtime overlay + delegation/vault/openshell hints)
  const rawGlobalParts = [
    globalRules,
    overlayPrefix,
    vaultGuidance,
    delegationSuffix,
    openShellHint,
    overlaySuffix,
  ]
    .map((p) => (typeof p === 'string' ? p.trim() : ''))
    .filter(Boolean);
  const dedupGlobalParts = [];
  for (const part of rawGlobalParts) {
    const res = deduplicateTextSections(part, seenHashes);
    deduplicatedBlocks += res.deduplicatedBlocks;
    deduplicatedBytes += res.deduplicatedBytes;
    if (res.text) dedupGlobalParts.push(res.text);
  }
  const rawGlobalBlock = dedupGlobalParts.join('\n\n');

  // 3. Workspace AGENTS.override.md / AGENTS.md (capped at 12,288B, skipping >65,536B ancestors)
  const hasGlobalRules = Boolean(rawGlobalBlock);
  const loadedDoc = typeof agentDocText === 'string'
    ? {
        content: truncateUtf8Clean(agentDocText.trim(), maxAgentDocBytes, '\n... [AGENTS.md capped at 12,288 bytes]'),
        byteLength: Buffer.byteLength(agentDocText.trim(), 'utf8'),
        loadedFiles: [],
        skippedAncestors: [],
        truncated: Buffer.byteLength(agentDocText.trim(), 'utf8') > maxAgentDocBytes,
      }
    : loadWorkspaceAgentDoc({
        cwd,
        maxBytes: maxAgentDocBytes,
        maxAncestorBytes,
        hasGlobalRules,
      });

  const dedupAgentDoc = deduplicateTextSections(loadedDoc.content, seenHashes);
  deduplicatedBlocks += dedupAgentDoc.deduplicatedBlocks;
  deduplicatedBytes += dedupAgentDoc.deduplicatedBytes;

  // Assemble within hard <= 30,000-byte ceiling (priority: system -> global -> agent.md).
  const sepBytes = 2; // "\n\n"
  let usedBytes = Buffer.byteLength(systemBlock, 'utf8');
  let globalBlock = '';
  if (rawGlobalBlock) {
    const remForGlobal = Math.max(0, hardMaxBytes - usedBytes - (usedBytes > 0 ? sepBytes : 0));
    if (remForGlobal > 64) {
      globalBlock = truncateUtf8Clean(
        rawGlobalBlock,
        remForGlobal,
        '\n... [global rules trimmed to 30,000-byte unified budget]',
      );
      usedBytes += (usedBytes > 0 ? sepBytes : 0) + Buffer.byteLength(globalBlock, 'utf8');
    }
  }

  let agentDocBlock = '';
  if (dedupAgentDoc.text) {
    const remForAgent = Math.min(
      maxAgentDocBytes,
      Math.max(0, hardMaxBytes - usedBytes - (usedBytes > 0 ? sepBytes : 0)),
    );
    if (remForAgent > 64) {
      agentDocBlock = truncateUtf8Clean(
        dedupAgentDoc.text,
        remForAgent,
        '\n... [AGENTS.md trimmed to 30,000-byte unified budget]',
      );
      usedBytes += (usedBytes > 0 ? sepBytes : 0) + Buffer.byteLength(agentDocBlock, 'utf8');
    }
  }

  let unifiedPackage = [systemBlock, globalBlock, agentDocBlock].filter(Boolean).join('\n\n');
  if (Buffer.byteLength(unifiedPackage, 'utf8') > hardMaxBytes) {
    unifiedPackage = truncateUtf8Clean(unifiedPackage, hardMaxBytes, '');
  }

  const systemHash = sha256Text(systemBlock);
  const globalHash = sha256Text(globalBlock);
  const agentDocHash = sha256Text(agentDocBlock);
  const packageHash = sha256Text(unifiedPackage);

  const notices = [
    typeof boardNotice === 'string' ? boardNotice.trim() : '',
    ...(Array.isArray(deltaNotices) ? deltaNotices.map((n) => String(n || '').trim()) : []),
  ].filter(Boolean);

  const childEnv = {
    TESOLO_UNIFIED_CONTEXT: '1',
    ...(apiOnly ? { TEHARNESS_API_ONLY: '1' } : {}),
  };

  // Phase 3: Compaction recovery package (active rules + recovery summary + verbatim user prompts <= 30,000B)
  if (isCompaction) {
    const activeRules = [systemBlock, globalBlock, agentDocBlock].filter(Boolean).join('\n\n');
    const rulesCap = Math.floor(hardMaxBytes * 0.65);
    const rulesPart = truncateUtf8Clean(activeRules, rulesCap, '\n... [active rules trimmed for compaction budget]');
    let compBytes = Buffer.byteLength(rulesPart, 'utf8');

    const cleanSummary = typeof recoverySummary === 'string' ? recoverySummary.trim() : '';
    const summaryHeader = cleanSummary ? `[Compaction Recovery Summary]\n${cleanSummary}` : '';
    let summaryPart = '';
    if (summaryHeader) {
      const remForSummary = Math.max(0, Math.floor((hardMaxBytes - compBytes) * 0.55));
      if (remForSummary > 64) {
        summaryPart = truncateUtf8Clean(summaryHeader, remForSummary, '\n... [summary trimmed]');
        compBytes += sepBytes + Buffer.byteLength(summaryPart, 'utf8');
      }
    }

    const rawPrompts = Array.isArray(verbatimUserPrompts)
      ? verbatimUserPrompts.map((p) => String(p || '').trim()).filter(Boolean)
      : [];
    let promptsPart = '';
    if (rawPrompts.length > 0) {
      const joinedPrompts = `[Operator User Prompts (verbatim)]\n${rawPrompts.map((p, idx) => `${idx + 1}. ${p}`).join('\n')}`;
      const remForPrompts = Math.max(0, hardMaxBytes - compBytes - sepBytes);
      if (remForPrompts > 64) {
        promptsPart = truncateUtf8Clean(joinedPrompts, remForPrompts, '\n... [earlier prompts trimmed]');
      }
    }

    let compactionPackage = [rulesPart, summaryPart, promptsPart].filter(Boolean).join('\n\n');
    if (Buffer.byteLength(compactionPackage, 'utf8') > hardMaxBytes) {
      compactionPackage = truncateUtf8Clean(compactionPackage, hardMaxBytes, '');
    }
    const compByteLength = Buffer.byteLength(compactionPackage, 'utf8');

    if (sessionKey && tracker) {
      tracker.set(sessionKey, {
        packageHash,
        systemHash,
        globalHash,
        agentDocHash,
        mode: normalizedMode,
        turnCount: 1,
        updatedAt: Date.now(),
      });
    }
    if (lead && typeof lead === 'object') {
      lead.tesoloContextState = { packageHash, globalHash, agentDocHash, mode: normalizedMode, turnCount: 1 };
    }

    const promptOut = effectiveUserPrompt
      ? `${compactionPackage}\n\n${effectiveUserPrompt}`
      : compactionPackage;

    return {
      phase: 'compaction',
      isFirstTurn: false,
      isCompaction: true,
      deltaOnly: false,
      systemPrompt: compactionPackage,
      unifiedPackage: compactionPackage,
      compactionPackage,
      deltaContext: compactionPackage,
      prompt: promptOut,
      byteLength: compByteLength,
      estimatedTokens: estimateOnboardingTokens(compByteLength),
      packageHash: sha256Text(compactionPackage),
      deduplicatedBlocks,
      deduplicatedBytes,
      loadedAgentFiles: loadedDoc.loadedFiles,
      skippedAncestors: loadedDoc.skippedAncestors,
      env: childEnv,
    };
  }

  const prev = (sessionKey && tracker ? tracker.get(sessionKey) : null)
    || (lead && typeof lead === 'object' && lead.tesoloContextState ? lead.tesoloContextState : null);
  const effectiveFirstTurn = typeof isFirstTurn === 'boolean' ? isFirstTurn : !prev;

  if (effectiveFirstTurn || !prev) {
    const nextState = {
      packageHash,
      systemHash,
      globalHash,
      agentDocHash,
      mode: normalizedMode,
      lastNoticeHash: notices.length ? sha256Text(notices.join('\n')) : '',
      turnCount: 1,
      updatedAt: Date.now(),
    };
    if (sessionKey && tracker) tracker.set(sessionKey, nextState);
    if (lead && typeof lead === 'object') lead.tesoloContextState = nextState;

    const byteLength = Buffer.byteLength(unifiedPackage, 'utf8');
    const noticePrefix = notices.join('\n\n');
    const turnPrompt = [noticePrefix, effectiveUserPrompt].filter(Boolean).join('\n\n');

    return {
      phase: 'startup',
      isFirstTurn: true,
      isCompaction: false,
      deltaOnly: false,
      systemPrompt: unifiedPackage,
      unifiedPackage,
      deltaContext: '',
      prompt: turnPrompt,
      byteLength,
      deltaByteLength: Buffer.byteLength(noticePrefix, 'utf8'),
      estimatedTokens: estimateOnboardingTokens(byteLength),
      packageHash,
      deduplicatedBlocks,
      deduplicatedBytes,
      loadedAgentFiles: loadedDoc.loadedFiles,
      skippedAncestors: loadedDoc.skippedAncestors,
      env: childEnv,
    };
  }

  // Phase 2: Subsequent Turns — delta-only updates (only changed rules/docs/notices + user prompt!)
  const deltaParts = [];
  if (prev.mode && prev.mode !== normalizedMode) {
    deltaParts.push(
      normalizedMode === 'ACT'
        ? '[Updated Runtime Mode]\nThis lead is now in ACT (Work) mode: read_file, write_file, edit_file, list_dir, glob_files, grep_search, and run_command are enabled.'
        : '[Updated Runtime Mode]\nThis lead is now in READ (Ask) mode: read-only inspection only; file writes, edits, and command execution are disabled.',
    );
  }
  if (globalBlock && globalHash !== prev.globalHash) {
    deltaParts.push(`[Updated Global Rules]\n${globalBlock}`);
  }
  if (agentDocBlock && agentDocHash !== prev.agentDocHash) {
    deltaParts.push(`[Updated Workspace AGENTS.md]\n${agentDocBlock}`);
  }
  if (notices.length > 0) {
    const noticeJoined = notices.join('\n\n');
    const noticeHash = sha256Text(noticeJoined);
    if (noticeHash !== prev.lastNoticeHash) {
      deltaParts.push(noticeJoined);
    }
  }

  const deltaContext = truncateUtf8Clean(
    deltaParts.join('\n\n'),
    hardMaxBytes,
    '\n... [delta context trimmed to 30,000-byte unified budget]',
  );
  const nextState = {
    packageHash,
    systemHash,
    globalHash,
    agentDocHash,
    mode: normalizedMode,
    lastNoticeHash: notices.length ? sha256Text(notices.join('\n\n')) : prev.lastNoticeHash || '',
    turnCount: (Number(prev.turnCount) || 1) + 1,
    updatedAt: Date.now(),
  };
  if (sessionKey && tracker) tracker.set(sessionKey, nextState);
  if (lead && typeof lead === 'object') lead.tesoloContextState = nextState;

  const byteLength = Buffer.byteLength(unifiedPackage, 'utf8');
  const deltaByteLength = Buffer.byteLength(deltaContext, 'utf8');
  const turnPrompt = [deltaContext, effectiveUserPrompt].filter(Boolean).join('\n\n');

  return {
    phase: 'delta',
    isFirstTurn: false,
    isCompaction: false,
    deltaOnly: true,
    systemPrompt: unifiedPackage,
    unifiedPackage,
    deltaContext,
    prompt: turnPrompt,
    byteLength,
    deltaByteLength,
    estimatedTokens: estimateOnboardingTokens(byteLength),
    packageHash,
    deduplicatedBlocks,
    deduplicatedBytes,
    loadedAgentFiles: loadedDoc.loadedFiles,
    skippedAncestors: loadedDoc.skippedAncestors,
    env: childEnv,
  };
}
