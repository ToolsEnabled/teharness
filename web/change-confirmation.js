const isolationLabels = {
  standard: 'Standard',
  'encrypted-folder': 'Fenced Folder + workspace key',
  'microvm-luks2': 'MicroVM + LUKS2',
};

const isolationWarnings = {
  standard: 'Future workspace work would use the host environment without workspace-level isolation or a VM boundary.',
  'encrypted-folder': 'Files stay fenced to the workspace directory with a workspace key (files are not yet encrypted on disk).',
  'microvm-luks2': 'This requires a compatible KVM host and uses a separate VM with a disk encrypted at rest. Ordinary KVM isolates guest RAM from other VMs, while the host can still read it.',
};

function settingsConfirmation(current, next) {
  const warnings = [];
  const previous = {};
  if (typeof next.microVmMode === 'boolean' && next.microVmMode !== (current.microVmMode === true)) {
    previous.microVmMode = current.microVmMode === true;
    warnings.push(next.microVmMode
      ? 'Enable MicroVM Mode. Choose each workspace’s isolation tier separately in its workspace settings.'
      : 'Disable MicroVM Mode. Review saved isolation tiers in each workspace’s settings.');
  }
  if (next.execMode === 'live-cli' && current.execMode !== 'live-cli') {
    previous.execMode = current.execMode ?? 'preview';
    warnings.push('Switch from Preview to Live CLI. Future turns can run real agent commands using your configured accounts and permissions.');
  }
  if (typeof next.actPermission === 'string' && next.actPermission.trim() === 'full' && current.actPermission !== 'full') {
    previous.actPermission = current.actPermission ?? 'accept-edits';
    warnings.push('Grant Full ACT permission. Supported providers can run commands without approval prompts.');
  }
  return warnings.length ? { title: 'Apply settings changes?', warnings, action: 'Apply changes', previous } : null;
}

function normalizedVaultScope(ws) {
  if (!ws || typeof ws !== 'object') return 'shared';
  if (typeof ws.vaultScope === 'string' && ['shared', 'workspace', 'off'].includes(ws.vaultScope)) return ws.vaultScope;
  if (typeof ws.policy?.vaultScope === 'string' && ['shared', 'workspace', 'off'].includes(ws.policy.vaultScope)) return ws.policy.vaultScope;
  if (ws.tevaultMode === 'isolated') return 'workspace';
  if (ws.tevaultMode === 'host') return 'shared';
  return ws.isolatedVault === true ? 'workspace' : 'shared';
}

function workspaceConfirmation(current, next, removing) {
  const workspaceName = String(current?.name || next.name || 'this workspace');
  if (removing) {
    return {
      title: `Remove ${workspaceName}?`,
      warnings: ['This removes the saved workspace from TEHarness and detaches its leads from the workspace. Removing the entry keeps the files on disk.'],
      action: 'Remove workspace',
      previous: current ? { computerId: current.computerId, path: current.path } : null,
    };
  }

  const warnings = [];
  const previous = {};
  const currentIsolation = current?.isolationMode ?? 'standard';
  const isolation = typeof next.isolationMode === 'string' ? next.isolationMode.trim().toLowerCase() : null;
  if (Object.hasOwn(isolationLabels, isolation) && isolation !== currentIsolation) {
    previous.isolationMode = currentIsolation;
    warnings.push(`Switch isolation from ${isolationLabels[currentIsolation] ?? 'the current tier'} to ${isolationLabels[isolation]}. ${isolationWarnings[isolation]}`);
    if (isolation !== 'standard') {
      warnings.push('The workspace editor blocks isolation downgrades. Files outside the protected storage retain their existing protection.');
    }
  }
  const currentKnowledge = current?.knowledgeMode ?? (current?.fencedFolder ? 'isolated' : 'host');
  const rawKnowledge = typeof next.knowledgeMode === 'string'
    ? next.knowledgeMode
    : (typeof next.policy?.knowledgeMode === 'string' ? next.policy.knowledgeMode : null);
  const knowledge = rawKnowledge ? rawKnowledge.trim().toLowerCase() : null;
  if (knowledge && knowledge !== currentKnowledge && ['isolated', 'synced', 'host'].includes(knowledge)) {
    previous.knowledgeMode = currentKnowledge;
    if (knowledge === 'isolated') {
      warnings.push('Switch to workspace Knowledge. Agents in this workspace will use a separate Knowledge store.');
    } else if (knowledge === 'synced') {
      warnings.push('Switch to scoped synced Knowledge. Only allowlisted projects and global rules will sync into this workspace.');
    } else {
      warnings.push('Switch to shared host Knowledge. Agents in this workspace will be able to use the host Knowledge store.');
    }
  }
  const currentVault = normalizedVaultScope(current);
  const nextVaultExplicit = typeof next.vaultScope === 'string'
    ? next.vaultScope.trim().toLowerCase()
    : (typeof next.policy?.vaultScope === 'string'
      ? next.policy.vaultScope.trim().toLowerCase()
      : (typeof next.isolatedVault === 'boolean' ? (next.isolatedVault ? 'workspace' : 'shared') : null));
  if (nextVaultExplicit && ['shared', 'workspace', 'off'].includes(nextVaultExplicit) && nextVaultExplicit !== currentVault) {
    previous.vaultScope = currentVault;
    warnings.push({
      workspace: 'Switch to a separate workspace Vault. This changes which credentials workspace agents can access.',
      shared: 'Switch to the host Vault. Workspace agents can use host credentials subject to their permissions.',
      off: 'Disable Vault access for this workspace. Workspace agents will not receive Vault tools or saved credentials.',
    }[nextVaultExplicit]);
  }
  const passkeyPolicy = current?.passkeySharing ?? 'inherit';
  if (['on', 'off', 'inherit'].includes(next.passkeySharing) && next.passkeySharing !== passkeyPolicy) {
    previous.passkeySharing = passkeyPolicy;
    warnings.push({
      on: 'Allow workspace passkey sharing when the hub permits it.',
      off: 'Block passkey sharing in this workspace.',
      inherit: 'Use the hub passkey sharing policy for this workspace.',
    }[next.passkeySharing]);
  }
  if (next.folderAction?.mode && next.folderAction.mode !== 'keep') {
    previous.folders = current?.folders ?? [];
    warnings.push('Change the folders attached to this workspace. Workspace members can use the new attachment subject to their permissions.');
  }
  if (current) {
    const computer = current.computerId === undefined ? 'local' : current.computerId;
    const workers = new Set(current.allowedWorkerComputers ?? []);
    const proposedWorkers = Array.isArray(next.allowedWorkerComputers)
      ? new Set(next.allowedWorkerComputers.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()))
      : workers;
    const targetPath = next.path ?? next.folder;
    if ((typeof targetPath === 'string' && targetPath.trim() !== (current.path ?? '')) ||
        (next.computerId === null && computer !== null && Array.isArray(next.computers)) ||
        (typeof next.computerId === 'string' && next.computerId.trim() && next.computerId.trim() !== computer)) {
      previous.location = [current.path, computer];
      warnings.push('Change the workspace folder or primary computer. Future work can use a different folder or computer.');
    }
    const members = new Map(current.computers?.map(({ computerId, allowWorkers }) => [computerId, allowWorkers === true])
      ?? [...workers].map((id) => [id, true]));
    const membershipChanged = Array.isArray(next.computers) && (next.computers.length !== members.size ||
      next.computers.some((member) => !members.has(member?.computerId) ||
        (typeof member?.allowWorkers === 'boolean' && members.get(member.computerId) !== member.allowWorkers)));
    if (membershipChanged) {
      previous.computers = [...members].sort();
      warnings.push('Change which computers can access this workspace and whether they can launch workers.');
    } else if (proposedWorkers.size !== workers.size || [...proposedWorkers].some((id) => !workers.has(id))) {
      previous.allowedWorkerComputers = [...workers].sort();
      warnings.push(proposedWorkers.size
        ? 'Change worker access. Future workers can run only on the computers allowed by the new settings.'
        : 'Remove the workspace’s worker computer restriction. Future workers can use any saved computer permitted by the hub.');
    }
  }
  return warnings.length
    ? { title: `Apply changes to ${workspaceName}?`, warnings, action: 'Apply changes', previous }
    : null;
}

export function describeChangeConfirmation(pathname, method, body, snapshot) {
  if (!body) return null;
  const action = String(body.action).trim().toLowerCase();
  const removing = action === 'remove' || action === 'delete';
  if (method === 'POST' && pathname === '/api/settings') {
    return settingsConfirmation(snapshot ?? {}, body);
  }
  if (method === 'POST' && pathname === '/api/computers' && removing) {
    const computer = snapshot?.computers?.find(({ id }) => id === String(body.id ?? '').trim());
    return {
      title: `Remove ${computer?.name || 'this computer'}?`,
      warnings: ['Future work can no longer use this computer through its saved TEHarness connection.'],
      action: 'Remove computer',
      previous: computer ? { sshTarget: computer.sshTarget, host: computer.host, user: computer.user, port: computer.port } : null,
    };
  }
  const workspacePatch = method === 'PATCH' && /^\/api\/workspaces\/[^/]+$/.test(pathname);
  if (!(workspacePatch || (method === 'POST' && pathname === '/api/workspaces'))) return null;

  const id = workspacePatch ? pathname.slice('/api/workspaces/'.length) : String(body.id ?? '').trim();
  const workspaces = snapshot?.workspaces ?? [];
  const current = id ? workspaces.find((workspace) => workspace.id === id) : null;
  return workspaceConfirmation(current, body, !workspacePatch && removing);
}

export function requestChangeConfirmation(path, method, body, getSnapshot, confirm) {
  const pathname = path.split('?')[0];
  const original = describeChangeConfirmation(pathname, method, body, getSnapshot());
  if (!original) return null;
  return Promise.resolve(confirm(original)).then((accepted) => {
    if (!accepted) {
      const error = new Error('Change cancelled');
      error.code = 'change_cancelled';
      throw error;
    }
    const latest = describeChangeConfirmation(pathname, method, body, getSnapshot());
    if (JSON.stringify(latest) !== JSON.stringify(original)) {
      throw new Error('Settings or workspace access changed while confirmation was open. Review and try again.');
    }
  });
}
