import fs from 'node:fs';
import path from 'node:path';
import { resolveWorkspacePolicy } from './workspace-policy.mjs';

const SAFE_ID = /^[A-Za-z0-9_-]{1,120}$/;

export function resolveWorkspaceVault({ stateDir, workspaces = [], defaultWorkspaceId = null, workspaceId = null, passkeyAllowed = null } = {}) {
  const id = workspaceId || defaultWorkspaceId || null;
  const workspace = id ? workspaces.find(item => item?.id === id) : null;
  if (id && (!SAFE_ID.test(id) || !workspace)) {
    throw Object.assign(new Error('workspace_not_found'), { code: 'workspace_not_found', status: 404 });
  }
  const policy = resolveWorkspacePolicy(workspace);
  const effectivePasskey = typeof passkeyAllowed === 'boolean'
    ? passkeyAllowed
    : (policy.passkeySharing === 'off' ? false : null);

  if (workspace && policy.vaultScope === 'off') {
    return {
      workspaceId: id,
      vaultDir: null,
      vaultScope: 'off',
      disabled: true,
      passkeyAllowed: false,
    };
  }
  if (!workspace || policy.vaultScope === 'shared') {
    return {
      workspaceId: id,
      vaultDir: null,
      vaultScope: 'user',
      disabled: false,
      passkeyAllowed: effectivePasskey,
    };
  }
  if (!SAFE_ID.test(id)) throw Object.assign(new Error('invalid_workspace'), { code: 'invalid_workspace', status: 400 });
  const vaultDir = path.join(path.resolve(stateDir), 'vault', 'workspaces', id);
  fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try { fs.chmodSync(vaultDir, 0o700); } catch {}
  }
  return {
    workspaceId: id,
    vaultDir,
    vaultScope: `workspace:${id}`,
    disabled: false,
    passkeyAllowed: effectivePasskey,
  };
}

export function vaultEnvironment(scope, env = process.env) {
  const out = scope?.vaultDir
    ? { ...env, TEVAULT_HOME: scope.vaultDir, TEAA_VAULT_HOME: scope.vaultDir, TEVAULT_DIR: scope.vaultDir }
    : { ...env };
  if (scope?.passkeyAllowed === false || scope?.disabled) {
    out.TEVAULT_HARDWARE_SECURITY_KEY = '0';
  }
  return out;
}
