// Authoritative per-workspace Sharing vs. Isolation Policy for TEHarness.
//
// Gives operators clear, granular control over what a workspace isolates vs. what is freely
// shared for easy access — with one-click presets (easy-access, balanced, strict) plus
// independent toggles for every resource — while preserving fail-closed isolation on
// customer/family fencedFolder workspaces.
export const KNOWLEDGE_MODES = Object.freeze(['host', 'synced', 'isolated']);
export const VAULT_SCOPES = Object.freeze(['shared', 'workspace', 'off']);
export const FOLDER_ACCESS_MODES = Object.freeze(['open', 'workspace']);
export const CROSS_COMPUTER_ACCESS_MODES = Object.freeze(['shared', 'workspace', 'local']);
export const COMPUTER_CARD_ISOLATION_MODES = Object.freeze(['auto', 'microvm', 'host-isolated', 'off']);
export const PASSKEY_SHARING_MODES = Object.freeze(['inherit', 'on', 'off']);
export const RESOURCE_SHARING_MODES = Object.freeze(['shared', 'workspace']);
export const ISOLATION_TIERS = Object.freeze(['standard', 'encrypted-folder', 'microvm-luks2']);
export const PRESET_NAMES = Object.freeze(['easy-access', 'balanced', 'strict', 'custom']);

const PROJECT_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const WORKSPACE_PRESETS = Object.freeze({
  'easy-access': Object.freeze({
    knowledgeMode: 'host',
    knowledgeInheritGlobalRules: true,
    knowledgeSyncProjects: Object.freeze([]),
    vaultScope: 'shared',
    folderAccess: 'open',
    crossComputerAccess: 'shared',
    computerCardIsolation: 'auto',
    passkeySharing: 'inherit',
    boardSharing: 'shared',
    hostMcps: 'shared',
  }),
  balanced: Object.freeze({
    knowledgeMode: 'synced',
    knowledgeInheritGlobalRules: true,
    knowledgeSyncProjects: Object.freeze([]),
    vaultScope: 'shared',
    folderAccess: 'workspace',
    crossComputerAccess: 'workspace',
    computerCardIsolation: 'auto',
    passkeySharing: 'inherit',
    boardSharing: 'shared',
    hostMcps: 'shared',
  }),
  strict: Object.freeze({
    knowledgeMode: 'isolated',
    knowledgeInheritGlobalRules: false,
    knowledgeSyncProjects: Object.freeze([]),
    vaultScope: 'workspace',
    folderAccess: 'workspace',
    crossComputerAccess: 'workspace',
    computerCardIsolation: 'microvm',
    passkeySharing: 'off',
    boardSharing: 'workspace',
    hostMcps: 'workspace',
  }),
});

export function normalizeSyncProjects(raw) {
  if (Array.isArray(raw)) {
    const out = [];
    for (const item of raw) {
      const slug = String(item || '').trim().toLowerCase();
      if (PROJECT_SLUG_RE.test(slug) && !out.includes(slug)) out.push(slug);
    }
    return out.slice(0, 64);
  }
  if (typeof raw === 'string') {
    return normalizeSyncProjects(raw.split(/[\s,]+/));
  }
  return [];
}

function pickEnum(val, allowed, fallback) {
  const s = typeof val === 'string' ? val.trim().toLowerCase() : '';
  return allowed.includes(s) ? s : fallback;
}

export function detectWorkspacePreset(policy) {
  for (const [name, tpl] of Object.entries(WORKSPACE_PRESETS)) {
    if (
      policy.knowledgeMode === tpl.knowledgeMode &&
      Boolean(policy.knowledgeInheritGlobalRules) === Boolean(tpl.knowledgeInheritGlobalRules) &&
      policy.vaultScope === tpl.vaultScope &&
      policy.folderAccess === tpl.folderAccess &&
      policy.crossComputerAccess === tpl.crossComputerAccess &&
      policy.computerCardIsolation === tpl.computerCardIsolation &&
      policy.passkeySharing === tpl.passkeySharing &&
      policy.boardSharing === tpl.boardSharing &&
      policy.hostMcps === tpl.hostMcps
    ) {
      return name;
    }
  }
  return 'custom';
}

/**
 * Resolve the effective sharing/isolation policy for a workspace (backward-compatible with
 * legacy workspaces that only stored flat knowledgeMode/isolatedVault/isolationMode/passkeySharing).
 *
 * Hard invariant: fencedFolder (customer/family) workspaces ALWAYS fail closed on isolation.
 * Non-fenced workspaces (including encrypted-folder and microvm-luks2) honor every operator choice.
 */
export function resolveWorkspacePolicy(workspace) {
  const ws = workspace && typeof workspace === 'object' ? workspace : {};
  const p = ws.policy && typeof ws.policy === 'object' ? ws.policy : {};
  const fencedLocked = Boolean(ws.fencedFolder);
  const isolationMode = pickEnum(ws.isolationMode, ISOLATION_TIERS, 'standard');

  // Legacy default inference ONLY when neither policy nor flat fields specify the setting
  const defaultKnowledge = ws.knowledgeMode
    ? pickEnum(ws.knowledgeMode, KNOWLEDGE_MODES, 'host')
    : (ws.isolatedKnowledge === true || isolationMode === 'microvm-luks2' || isolationMode === 'encrypted-folder' ? 'isolated' : 'host');

  const defaultVault = typeof p.vaultScope === 'string'
    ? pickEnum(p.vaultScope, VAULT_SCOPES, 'shared')
    : (typeof ws.vaultScope === 'string'
      ? pickEnum(ws.vaultScope, VAULT_SCOPES, 'shared')
      : (ws.tevaultMode === 'isolated'
        ? 'workspace'
        : (ws.tevaultMode === 'host'
          ? 'shared'
          : (ws.isolatedVault === true
            ? 'workspace'
            : (ws.isolatedVault === false
              ? 'shared'
              : (isolationMode === 'microvm-luks2' || isolationMode === 'encrypted-folder' ? 'workspace' : 'shared'))))));

  const defaultFolderAccess = typeof p.folderAccess === 'string'
    ? pickEnum(p.folderAccess, FOLDER_ACCESS_MODES, 'open')
    : (ws.folderScope === 'restricted' ? 'workspace' : 'open');

  const defaultCrossComputer = typeof p.crossComputerAccess === 'string'
    ? pickEnum(p.crossComputerAccess, CROSS_COMPUTER_ACCESS_MODES, 'workspace')
    : (typeof ws.crossComputerAccess === 'string'
      ? pickEnum(ws.crossComputerAccess, CROSS_COMPUTER_ACCESS_MODES, 'workspace')
      : 'workspace');

  const defaultCardIso = typeof p.computerCardIsolation === 'string'
    ? pickEnum(p.computerCardIsolation, COMPUTER_CARD_ISOLATION_MODES, 'auto')
    : (typeof ws.computerCardIsolation === 'string'
      ? pickEnum(ws.computerCardIsolation, COMPUTER_CARD_ISOLATION_MODES, 'auto')
      : 'auto');

  const defaultPasskey = pickEnum(p.passkeySharing ?? ws.passkeySharing, PASSKEY_SHARING_MODES, 'inherit');
  const defaultBoard = pickEnum(p.boardSharing ?? ws.boardSharing, RESOURCE_SHARING_MODES, 'shared');
  const defaultHostMcps = pickEnum(p.hostMcps ?? ws.hostMcps, RESOURCE_SHARING_MODES, 'shared');
  const inheritGlobalRules = p.knowledgeInheritGlobalRules !== undefined
    ? Boolean(p.knowledgeInheritGlobalRules)
    : (ws.knowledgeInheritGlobalRules !== undefined ? Boolean(ws.knowledgeInheritGlobalRules) : true);
  const syncProjects = normalizeSyncProjects(p.knowledgeSyncProjects ?? ws.knowledgeSyncProjects);

  if (fencedLocked) {
    const locked = {
      preset: 'strict',
      fencedLocked: true,
      isolationMode,
      knowledgeMode: 'isolated',
      knowledgeInheritGlobalRules: false,
      knowledgeSyncProjects: [],
      vaultScope: 'workspace',
      folderAccess: 'workspace',
      crossComputerAccess: 'workspace',
      computerCardIsolation: defaultCardIso === 'off' ? 'off' : defaultCardIso,
      passkeySharing: defaultPasskey === 'on' ? 'off' : defaultPasskey,
      boardSharing: 'workspace',
      hostMcps: 'workspace',
    };
    return locked;
  }

  const resolved = {
    fencedLocked: false,
    isolationMode,
    knowledgeMode: pickEnum(p.knowledgeMode ?? ws.knowledgeMode, KNOWLEDGE_MODES, defaultKnowledge),
    knowledgeInheritGlobalRules: inheritGlobalRules,
    knowledgeSyncProjects: syncProjects,
    vaultScope: defaultVault,
    folderAccess: defaultFolderAccess,
    crossComputerAccess: defaultCrossComputer,
    computerCardIsolation: defaultCardIso,
    passkeySharing: defaultPasskey,
    boardSharing: defaultBoard,
    hostMcps: defaultHostMcps,
  };
  resolved.preset = detectWorkspacePreset(resolved);
  return resolved;
}

/**
 * Validate and apply a REST/CLI/UI workspace policy update onto an existing workspace.
 * Throws a structured 400 error if any supplied field value is invalid.
 */
export function applyWorkspacePolicyPatch(existing, body = {}, { fencedFolder = null, isolationMode = null } = {}) {
  const err400 = (code, message) => Object.assign(new Error(message), { code, status: 400 });
  const base = resolveWorkspacePolicy({
    ...(existing || {}),
    ...(fencedFolder !== null ? { fencedFolder } : {}),
    ...(isolationMode !== null ? { isolationMode } : {}),
  });

  const input = {
    ...(body?.policy && typeof body.policy === 'object' ? body.policy : {}),
    ...body,
  };

  let next = { ...base };

  // 1. Optional preset first (individual overrides below can still customize on top)
  if (input.preset !== undefined && input.preset !== null && String(input.preset).trim() !== '') {
    const presetName = String(input.preset).trim().toLowerCase();
    if (!PRESET_NAMES.includes(presetName)) {
      throw err400('invalid_policy_preset', `preset must be one of: ${PRESET_NAMES.join(', ')}.`);
    }
    if (presetName !== 'custom' && WORKSPACE_PRESETS[presetName]) {
      next = { ...next, ...WORKSPACE_PRESETS[presetName], knowledgeSyncProjects: [...next.knowledgeSyncProjects] };
    }
  }

  // 2. Granular overrides
  if (input.knowledgeMode !== undefined && input.knowledgeMode !== null) {
    const v = String(input.knowledgeMode).trim().toLowerCase();
    if (!KNOWLEDGE_MODES.includes(v)) {
      throw err400('invalid_knowledge_mode', `knowledgeMode must be one of: ${KNOWLEDGE_MODES.join(', ')}.`);
    }
    next.knowledgeMode = v;
  }
  if (input.knowledgeInheritGlobalRules !== undefined) {
    next.knowledgeInheritGlobalRules = Boolean(input.knowledgeInheritGlobalRules);
  }
  if (input.knowledgeSyncProjects !== undefined) {
    if (!Array.isArray(input.knowledgeSyncProjects) && typeof input.knowledgeSyncProjects !== 'string') {
      throw err400('invalid_sync_projects', 'knowledgeSyncProjects must be an array of project slugs or comma-separated string.');
    }
    next.knowledgeSyncProjects = normalizeSyncProjects(input.knowledgeSyncProjects);
  }
  if (input.vaultScope !== undefined && input.vaultScope !== null) {
    const v = String(input.vaultScope).trim().toLowerCase();
    if (!VAULT_SCOPES.includes(v)) {
      throw err400('invalid_vault_scope', `vaultScope must be one of: ${VAULT_SCOPES.join(', ')}.`);
    }
    next.vaultScope = v;
  } else if (typeof input.isolatedVault === 'boolean') {
    next.vaultScope = input.isolatedVault ? 'workspace' : 'shared';
  }
  if (input.folderAccess !== undefined && input.folderAccess !== null) {
    const v = String(input.folderAccess).trim().toLowerCase();
    if (!FOLDER_ACCESS_MODES.includes(v)) {
      throw err400('invalid_folder_access', `folderAccess must be one of: ${FOLDER_ACCESS_MODES.join(', ')}.`);
    }
    next.folderAccess = v;
  }
  if (input.crossComputerAccess !== undefined && input.crossComputerAccess !== null) {
    const v = String(input.crossComputerAccess).trim().toLowerCase();
    if (!CROSS_COMPUTER_ACCESS_MODES.includes(v)) {
      throw err400('invalid_cross_computer_access', `crossComputerAccess must be one of: ${CROSS_COMPUTER_ACCESS_MODES.join(', ')}.`);
    }
    next.crossComputerAccess = v;
  }
  if (input.computerCardIsolation !== undefined && input.computerCardIsolation !== null) {
    const v = String(input.computerCardIsolation).trim().toLowerCase();
    if (!COMPUTER_CARD_ISOLATION_MODES.includes(v)) {
      throw err400('invalid_computer_card_isolation', `computerCardIsolation must be one of: ${COMPUTER_CARD_ISOLATION_MODES.join(', ')}.`);
    }
    next.computerCardIsolation = v;
  }
  if (input.passkeySharing !== undefined && input.passkeySharing !== null) {
    const v = String(input.passkeySharing).trim().toLowerCase();
    if (!PASSKEY_SHARING_MODES.includes(v)) {
      throw err400('invalid_passkey_sharing', `passkeySharing must be one of: ${PASSKEY_SHARING_MODES.join(', ')}.`);
    }
    next.passkeySharing = v;
  }
  if (input.boardSharing !== undefined && input.boardSharing !== null) {
    const v = String(input.boardSharing).trim().toLowerCase();
    if (!RESOURCE_SHARING_MODES.includes(v)) {
      throw err400('invalid_board_sharing', `boardSharing must be one of: ${RESOURCE_SHARING_MODES.join(', ')}.`);
    }
    next.boardSharing = v;
  }
  if (input.hostMcps !== undefined && input.hostMcps !== null) {
    const v = String(input.hostMcps).trim().toLowerCase();
    if (!RESOURCE_SHARING_MODES.includes(v)) {
      throw err400('invalid_host_mcps', `hostMcps must be one of: ${RESOURCE_SHARING_MODES.join(', ')}.`);
    }
    next.hostMcps = v;
  }

  // Re-run through resolveWorkspacePolicy so fencedFolder fail-closed invariants always win
  const finalPolicy = resolveWorkspacePolicy({
    ...(existing || {}),
    ...(fencedFolder !== null ? { fencedFolder } : {}),
    ...(isolationMode !== null ? { isolationMode } : {}),
    policy: next,
    knowledgeMode: next.knowledgeMode,
    knowledgeInheritGlobalRules: next.knowledgeInheritGlobalRules,
    knowledgeSyncProjects: next.knowledgeSyncProjects,
    vaultScope: next.vaultScope,
    isolatedVault: next.vaultScope === 'workspace',
    folderAccess: next.folderAccess,
    crossComputerAccess: next.crossComputerAccess,
    computerCardIsolation: next.computerCardIsolation,
    passkeySharing: next.passkeySharing,
    boardSharing: next.boardSharing,
    hostMcps: next.hostMcps,
  });

  return {
    policy: finalPolicy,
    fields: {
      knowledgeMode: finalPolicy.knowledgeMode,
      knowledgeInheritGlobalRules: finalPolicy.knowledgeInheritGlobalRules,
      knowledgeSyncProjects: finalPolicy.knowledgeSyncProjects,
      vaultScope: finalPolicy.vaultScope,
      isolatedVault: finalPolicy.vaultScope === 'workspace',
      folderAccess: finalPolicy.folderAccess,
      crossComputerAccess: finalPolicy.crossComputerAccess,
      computerCardIsolation: finalPolicy.computerCardIsolation,
      passkeySharing: finalPolicy.passkeySharing,
      boardSharing: finalPolicy.boardSharing,
      hostMcps: finalPolicy.hostMcps,
      policy: finalPolicy,
    },
  };
}
