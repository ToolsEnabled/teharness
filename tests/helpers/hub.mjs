// Shared test helper for hubs that must pass the workspace-admin gate.
// The hub runs with operatorAuth: 'required', so workspace-mutating requests
// need both the operator bearer and the workspace-admin capability header.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHarnessServer } from '../../server/teharness-server.mjs';
import {
  readOperatorToken, ensureWorkspaceAdminToken, WORKSPACE_ADMIN_TOKEN_HEADER,
} from '../../server/lib/operator-auth.mjs';

/** Headers that pass the workspace-admin gate for a hub on `stateDir`. */
export function workspaceAdminHeaders(stateDir) {
  const real = fs.realpathSync(stateDir);
  return {
    authorization: `Bearer ${readOperatorToken(real)}`,
    [WORKSPACE_ADMIN_TOKEN_HEADER]: ensureWorkspaceAdminToken(real),
  };
}

/** Operator bearer only (no workspace-admin capability). */
export function operatorHeaders(stateDir) {
  return { authorization: `Bearer ${readOperatorToken(fs.realpathSync(stateDir))}` };
}

/**
 * Start a hub with operatorAuth: 'required' in a fresh temp state dir.
 * Returns { harness, base, port, stateDir, token, adminHeaders, operatorHeaders }.
 * The caller closes the harness and removes `dir`.
 */
export async function startGatedHub(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-gated-'));
  const stateDir = path.join(dir, 'state');
  const harness = createHarnessServer({
    host: '127.0.0.1', port: 0, stateDir, operatorAuth: 'required', ...options,
  });
  const { url: base } = await harness.listen();
  const real = fs.realpathSync(stateDir);
  return {
    harness, base, port: Number(new URL(base).port), dir, stateDir: real,
    token: readOperatorToken(real),
    adminHeaders: workspaceAdminHeaders(real),
    operatorHeaders: operatorHeaders(real),
  };
}
