import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { effectiveUserHomeDir } from './state-migration.mjs';

export function folderName(folder) {
  const base = String(folder || '').trim().replaceAll('\\', '/').replace(/\/+$/, '');
  return (!base || base === '~' ? 'Workspace' : path.posix.basename(base)).slice(0, 60);
}

export function newWorkspaceId() {
  return 'ws-' + randomUUID();
}

function oldFolderGroup(ws) {
  // The legacy seeder used this shape. An explicit edit could produce it too.
  if (ws.computers || !ws.path || ws.name !== folderName(ws.path)
      || !Array.isArray(ws.allowedWorkerComputers) || ws.allowedWorkerComputers.length) return false;
  const slug = ws.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'workspace';
  const base = ('ws-' + (ws.computerId === 'local' ? '' : ws.computerId + '-') + slug).slice(0, 48);
  return ws.id === base || (ws.id.slice(0, -5) === base.slice(0, 40) && /-[0-9a-f]{4}$/.test(ws.id));
}

function workerIds(computers) {
  return computers.filter(member => member.allowWorkers === true).map(member => member.computerId);
}

export function migrateWorkspaces(state, defaults, connectWorkspaceId) {
  if (state.defaultWorkspaceId) {
    restoreFolderLists(state);
    return;
  }
  const groups = state.workspaces.filter(oldFolderGroup);
  // Legacy records did not identify their creator. Keep the original catalog and
  // lead bindings so even a manually named folder group can be recovered.
  if (groups.length) {
    state.legacyWorkspaceCatalog = {
      workspaces: structuredClone(state.workspaces),
      leadWorkspaces: Object.fromEntries(state.leads.map(lead => [lead.id, lead.workspaceId ?? null])),
    };
  }
  const custom = state.workspaces.filter(ws => !groups.includes(ws));
  const preferred = typeof connectWorkspaceId === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(connectWorkspaceId) ? connectWorkspaceId : 'ws-personal';
  const defaultId = custom.some(ws => ws.id === preferred) ? newWorkspaceId() : preferred;
  const personalIds = new Set(['local', ...groups.map(ws => ws.computerId)]);
  for (const lead of state.leads) {
    if (!lead.workspaceId) {
      const prior = state.workspaces.find(ws => ws.path === lead.workspace && ws.computerId === (lead.computerId || 'local'));
      lead.workspaceId = prior?.id || defaultId;
      if (!prior) personalIds.add(lead.computerId || 'local');
    }
    if (groups.some(ws => ws.id === lead.workspaceId)) lead.workspaceId = defaultId;
  }
  // Bind retained dispatches to the same migrated workspace before startup recovery.
  const movedIds = new Set(groups.map(ws => ws.id));
  function migrateRoute(route, workspaceId) {
    if (route && (!Object.hasOwn(route, 'workspaceId') || movedIds.has(route.workspaceId)))
      route.workspaceId = workspaceId;
  }
  for (const lead of state.leads) {
    for (const item of [lead.inflight, ...(lead.queue || []), ...(lead.pendingTurns || [])]) {
      migrateRoute(item?.route, lead.workspaceId);
    }
    for (const item of lead.parkedTurns || []) migrateRoute(item, lead.workspaceId);
    for (const worker of lead.workers || []) {
      if (worker.subscriptionWait && !worker.parentRoute) worker.parentRoute = {workspaceId: lead.workspaceId};
      migrateRoute(worker.parentRoute, lead.workspaceId);
      migrateRoute(worker.restartDispatch, lead.workspaceId);
    }
  }
  for (const ws of custom) {
    if (!ws.computers) {
      const allowed = new Set(ws.allowedWorkerComputers || []);
      ws.computers = [...new Set([ws.computerId, ...allowed])].filter(Boolean)
        .map(computerId => ({ computerId, allowWorkers: allowed.has(computerId) }));
    }
    if (Array.isArray(ws.allowedWorkerComputers)) {
      for (const member of ws.computers) member.allowWorkers = member.allowWorkers === true && ws.allowedWorkerComputers.includes(member.computerId);
    }
    ws.allowedWorkerComputers = workerIds(ws.computers);
  }
  const computers = [...personalIds].filter(Boolean).map(computerId => ({ computerId, allowWorkers: true }));
  state.defaultWorkspaceId = defaultId;
  state.workspaces = [{ ...defaults, id: defaultId, name: 'Personal', computerId: 'local', path: '',
    folders: groups.map(ws => ({computerId: ws.computerId, path: ws.path})),
    computers, allowedWorkerComputers: workerIds(computers) }, ...custom];
  restoreFolderLists(state);
}

function invalid(code, status = 400) {
  throw Object.assign(new Error(code), { code, status });
}

// A partial edit retains the previous grant. A newly selected primary is only an attachment.
export function membership(body, existing) {
  const previous = new Map((existing?.computers || []).map(row => [row.computerId, row.allowWorkers === true]));
  let members = new Map(previous);
  const validId = id => typeof id === 'string' && id.length > 0 && id.trim() === id;
  if ('computers' in body) {
    if (!Array.isArray(body.computers)) invalid('invalid_computers');
    members = new Map();
    for (const row of body.computers) {
      if (!validId(row?.computerId) || members.has(row.computerId)
          || ('allowWorkers' in row && typeof row.allowWorkers !== 'boolean')) invalid('invalid_computers');
      members.set(row.computerId, row.allowWorkers ?? previous.get(row.computerId) ?? true);
    }
  }
  let primary = body.computerId;
  if (primary != null && !validId(primary)) invalid('invalid_computer');
  if (primary === undefined) {
    primary = existing?.computerId;
    if (!members.has(primary)) primary = members.keys().next().value ?? (!existing && !('computers' in body) ? 'local' : null);
  }
  if (primary && !members.has(primary)) {
    if ('computers' in body) invalid('primary_not_attached');
    members.set(primary, !existing);
  }
  if ('allowedWorkerComputers' in body) {
    if (!Array.isArray(body.allowedWorkerComputers) || !body.allowedWorkerComputers.every(validId)) invalid('invalid_allowed_computer');
    const allowed = new Set(body.allowedWorkerComputers);
    if ('computers' in body) {
      if ([...members].some(([id, grant]) => grant !== allowed.has(id))
          || [...allowed].some(id => !members.has(id))) invalid('conflicting_worker_grants');
    } else {
      for (const id of members.keys()) members.set(id, allowed.has(id));
      for (const id of allowed) members.set(id, true);
    }
  }
  const computers = [...members].map(([computerId, allowWorkers]) => ({ computerId, allowWorkers }));
  return { computerId: primary ?? computers[0]?.computerId ?? null, computers, allowedWorkerComputers: workerIds(computers) };
}

function restoreFolderLists(state) {
  for (const ws of state.workspaces) {
    if (scopedWorkspace(ws)) continue;
    const folders = [...(ws.folders || [])];
    const add = (computerId, value) => {
      if (value && computerId && !folders.some(row => row.path === value && row.computerId === computerId))
        folders.push({computerId, path: value});
    };
    add(ws.computerId, ws.path);
    for (const lead of state.leads) {
      if (lead.workspaceId === ws.id) add(lead.computerId || 'local', lead.workspace);
    }
    ws.folders = folders;
  }
}

export function scopedWorkspace(ws) {
  return ws?.managedBy === 'tesi' || ws?.folderScope === 'restricted';
}

function localAbsolute(value) {
  if (typeof value !== 'string' || !value.trim() || /[\r\n\0]/.test(value) || value.length > 4096) return null;
  const clean = value.trim();
  if (clean.split(process.platform === 'win32' ? /[\\/]/ : '/').includes('..')) return null;
  if (clean === '~') return effectiveUserHomeDir();
  if (clean.startsWith('~/') || (process.platform === 'win32' && clean.startsWith('~\\')))
    return path.join(effectiveUserHomeDir(), clean.slice(2));
  return path.isAbsolute(clean) ? path.normalize(clean) : null;
}

function normRemoteFolder(value) {
  const s = String(value || '').trim().replace(/[\\/]+$/, '');
  return /^[a-zA-Z]:[\\/]/.test(s) ? s.replace(/\//g, '\\').toLowerCase() : s;
}

export function workspaceFolderAllowed(ws, computerId, folder, fallbackFolder = null) {
  if (!ws) return false;
  if (!scopedWorkspace(ws)) return true;
  const roots = (ws.folders || []).filter(row => row.computerId === computerId);
  if (computerId !== 'local') {
    if (roots.length > 0) {
      const target = normRemoteFolder(folder);
      return roots.some(row => row.path === folder || (target && normRemoteFolder(row.path) === target));
    }
    if (typeof computerId === 'string' && (computerId.startsWith('pair-') || computerId.startsWith('device-')) && fallbackFolder) {
      return !folder || normRemoteFolder(folder) === normRemoteFolder(fallbackFolder);
    }
    return false;
  }
  const target = localAbsolute(folder);
  if (!target) return false;
  const localRoots = typeof ws.fencedFolder === 'string' && ws.fencedFolder.trim()
    ? [...roots, { computerId: 'local', path: ws.fencedFolder.trim() }]
    : roots;
  return localRoots.some(row => {
    const root = localAbsolute(row.path);
    if (!root) return false;
    try {
      // Canonicalize on every operation. Replacing a saved root with a symlink
      // must never silently transfer the grant to the new destination.
      if (fs.realpathSync(root) !== root) return false;
      const real = fs.realpathSync(target);
      const relative = path.relative(root, real);
      return fs.statSync(real).isDirectory() && !path.isAbsolute(relative)
        && relative !== '..' && !relative.startsWith('..' + path.sep);
    } catch {
      return false;
    }
  });
}

export function attachLocalFolder(action) {
  if (!action || !['new','existing'].includes(action.mode)) invalid('invalid_folder_action');
  if (action.computerId !== 'local') invalid('folder_requires_local_computer');
  const input = localAbsolute(action.path);
  if (!input) invalid('absolute_folder_required');
  try {
    const canonical = action.mode === 'new'
      ? path.join(fs.realpathSync(path.dirname(input)), path.basename(input)) : fs.realpathSync(input);
    // For a new folder, creation is deferred: the caller creates it only
    // after the pending audit record is durable, so no filesystem side
    // effect can precede its audit record.
    let info = null;
    if (action.mode === 'existing') {
      info = fs.statSync(canonical);
      if (!info.isDirectory()) invalid('folder_not_directory');
    }
    return { folder: {computerId: 'local', path: canonical},
      create() {
        if (action.mode !== 'new') return;
        try { fs.mkdirSync(canonical, {mode: 0o700}); }
        catch (err) { if (err.code === 'EEXIST') invalid('folder_exists', 409); throw err; }
        info = fs.statSync(canonical);
        if (!info.isDirectory()) invalid('folder_not_directory');
      },
      rollback() {
        // Only undo an empty directory created by this exact failed transaction.
        if (action.mode !== 'new' || !info) return;
        try {
          const current = fs.lstatSync(canonical);
          if (current.isDirectory() && current.dev === info.dev && current.ino === info.ino) fs.rmdirSync(canonical);
        } catch {
          // Best-effort rollback: the directory was created empty by this
          // transaction, so a failed removal leaves only an empty dir behind.
        }
      }};
  } catch (err) {
    if (err.status) throw err;
    if (err.code === 'EEXIST') invalid('folder_exists', 409);
    if (err.code === 'ENOENT') invalid(action.mode === 'new' ? 'parent_folder_not_found' : 'folder_not_found', 404);
    invalid('folder_unavailable', 403);
  }
}
