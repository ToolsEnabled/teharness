// TECI decides membership and handles file operations in the chosen workspace.
// Catalogs are private to the requesting client and never enter the hub snapshot.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const empty = () => ({ workspaces: [] });

export function localTesiProfile(directory) {
  if (directory === undefined) {
    // The standalone desktop app is retired; a TECI workspace profile is read only from an explicit directory.
    directory = process.env.TEHARNESS_TESI_PROFILE_DIR;
    if (!directory) return null;
  }
  // The private installer publishes the selected OS profile and listening port here.
  try {
    const st = fs.lstatSync(directory);
    if (!st.isDirectory() || typeof process.getuid !== 'function' ||
        st.uid !== process.getuid() || (st.mode & 0o077)) return null;
    const runtime = JSON.parse(fs.readFileSync(path.join(directory, 'runtime.json'), 'utf8'));
    if (!/^[a-z0-9_-]{1,64}$/i.test(runtime.instanceName) || !Number.isInteger(runtime.port) ||
        runtime.port < 1 || runtime.port > 65535 || runtime.host !== '127.0.0.1') return null;
    return {directory, origin: 'http://127.0.0.1:' + runtime.port, cookieName: 'tesi_local_' + runtime.instanceName};
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function projectTesiSpaces(spaces, origin) {
  if (!Array.isArray(spaces)) throw new Error('Invalid TECI workspace catalog');
  return {homeUrl: new URL('/workspaces', origin).href, workspaces: spaces.map(space => {
    if (!/^uws_[a-zA-Z0-9_-]+$/.test(space.id) || typeof space.name !== 'string' ||
        !Array.isArray(space.computers) || !Array.isArray(space.members)) throw new Error('Invalid TECI workspace');
    const computers = [], folders = [];
    if (space.includeTesiComputer) {
      const computerId = 'tesi-' + space.id;
      computers.push({computerId, name: 'TECI Computer', allowWorkers: false});
      folders.push({computerId, path: space.folderName || '/'});
    }
    for (const device of space.computers) {
      if (typeof device.id !== 'string' || !device.id.startsWith('pair-')) throw new Error('Invalid TECI computer');
      computers.push({computerId: device.id, name: device.name, allowWorkers: device.allowWorkers === true});
      if (typeof device.folder === 'string' && device.folder) folders.push({computerId: device.id, path: device.folder});
    }
    const workspaceUrl = new URL('/', origin);
    workspaceUrl.searchParams.set('space', space.id);
    return {id: space.id, name: space.name, managedBy: 'tesi', role: space.role, folderName: space.folderName,
      isDefault: space.isDefault === true, workspaceUrl: workspaceUrl.href, folders, computers,
      members: space.members.map(member => ({accountId: member.accountId, role: member.role,
        ...(member.email ? {displayName: member.email} : {})}))};
  })};
}

// Only the selected TECI session cookie is forwarded to its local origin.
export async function readBrowserTesiCatalog(profile, cookieHeader, hostname, fetchImpl = fetch) {
  if (!profile) return {status: 200, body: empty()};
  const origin = new URL(profile.origin);
  if (hostname === 'localhost') origin.hostname = 'localhost';
  const cookie = String(cookieHeader || '').split(';').map(c => c.trim())
    .find(c => c.startsWith(profile.cookieName + '=') && /^[A-Za-z0-9_-]+=[A-Za-z0-9_-]+$/.test(c));
  if (!cookie) return {status: 401, body: {error: 'tesi_sign_in_required', signInUrl: origin.href}};
  const response = await fetchImpl(new URL('/api/workspaces/spaces', profile.origin), {
    headers: {cookie}, redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    return {status: response.status === 401 || response.status === 403 ? response.status : 503,
      body: {error: 'tesi_catalog_unavailable', signInUrl: origin.href}};
  }
  return {status: 200, body: projectTesiSpaces((await response.json()).spaces, origin)};
}

// The native terminal runs as the profile owner. Use the same local registry as
// TECI's file broker, under the account bound in its private relay configuration.
export function readTerminalTesiCatalog(profile = localTesiProfile()) {
  if (!profile) return empty();
  const {accountId, instanceName} = JSON.parse(fs.readFileSync(path.join(profile.directory, 'relay-config.json'), 'utf8'));
  if (typeof accountId !== 'string' || !accountId || profile.cookieName !== 'tesi_local_' + instanceName)
    throw new Error('Invalid TECI profile');
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(profile.directory, 'local-workspaces.sqlite'), {readOnly:true});
  try {
    db.exec('BEGIN');
    const rows = db.prepare(`SELECT w.id,w.name,w.owner_account_id,w.is_default,w.folder_name,w.include_tesi_computer
      FROM user_workspaces w WHERE w.archived_at IS NULL AND (w.owner_account_id=? OR EXISTS
        (SELECT 1 FROM user_workspace_members m WHERE m.workspace_id=w.id AND m.account_id=?))
      ORDER BY w.is_default DESC,w.created_at,w.id`).all(accountId, accountId);
    const members = db.prepare('SELECT account_id AS accountId,role FROM user_workspace_members WHERE workspace_id=? ORDER BY added_at,account_id');
    const devices = db.prepare(`SELECT d.pair_id AS id,d.name,d.shared_folder AS folder,d.allow_workers
      FROM user_workspace_computers c JOIN connect_devices d ON c.pair_id=d.pair_id
      WHERE c.workspace_id=? AND d.account_id=? AND d.revoked_at IS NULL ORDER BY d.created_at`);
    return projectTesiSpaces(rows.map(row => ({...row, folderName: row.folder_name,
      role: row.owner_account_id === accountId ? 'owner' : 'member',
      isDefault: row.owner_account_id === accountId && !!row.is_default, includeTesiComputer: !!row.include_tesi_computer,
      computers: devices.all(row.id,row.owner_account_id).map(device => ({...device, allowWorkers: !!device.allow_workers})),
      members: members.all(row.id)})), profile.origin);
  } finally { db.close(); }
}
